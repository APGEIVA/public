import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { tableFromIPC } from 'apache-arrow';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const packageDefinition = protoLoader.loadSync(path.join(__dirname, 'Flight.proto'), {
  keepCase: true,
  longs: String,
  enums: Number,
  defaults: false,
  oneofs: true,
});

const flightProto = grpc.loadPackageDefinition(packageDefinition).arrow.flight.protocol;

// Manually encode protobuf messages to match Arrow Flight SQL protocol
function encodeVarint(value) {
  const bytes = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value & 0x7f);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNumber, data) {
  const tag = encodeVarint((fieldNumber << 3) | 2); // wire type 2 = length-delimited
  const len = encodeVarint(data.length);
  return Buffer.concat([tag, len, data]);
}

function encodeCommandStatementQuery(sql) {
  // CommandStatementQuery { query: string } — field 1
  const queryBytes = Buffer.from(sql, 'utf8');
  const cmdMsg = encodeLengthDelimited(1, queryBytes);

  // google.protobuf.Any { type_url: string, value: bytes }
  const typeUrl = Buffer.from('type.googleapis.com/arrow.flight.protocol.sql.CommandStatementQuery', 'utf8');
  const anyMsg = Buffer.concat([
    encodeLengthDelimited(1, typeUrl),  // field 1 = type_url
    encodeLengthDelimited(2, cmdMsg),   // field 2 = value
  ]);
  return anyMsg;
}

function flightPlugin() {
  return {
    name: 'flight-grpc-proxy',
    configureServer(server) {
      server.middlewares.use('/api/polygons', async (req, res) => {
        console.log('[Flight] /api/polygons endpoint hit');
        const FLIGHT_HOST = 'localhost:50051';
        const SQL = 'SELECT rings FROM surge.graphs.polygon_z_output_values';

        const client = new flightProto.FlightService(
          FLIGHT_HOST,
          grpc.credentials.createInsecure()
        );

        try {
          const cmd = encodeCommandStatementQuery(SQL);
          const descriptor = { type: 2, cmd: cmd };

          console.log('[Flight] Calling GetFlightInfo with cmd bytes:', cmd.length);
          const flightInfo = await new Promise((resolve, reject) => {
            client.GetFlightInfo(descriptor, (err, response) => {
              if (err) reject(err);
              else resolve(response);
            });
          });
          console.log('[Flight] GetFlightInfo returned, endpoints:', flightInfo.endpoint?.length);

          // Collect Flight IPC stream chunks
          const ipcChunks = [];

          for (const endpoint of flightInfo.endpoint) {
            console.log('[Flight] Calling DoGet on ticket...');
            const stream = client.DoGet(endpoint.ticket);

            await new Promise((resolve, reject) => {
              stream.on('data', (flightData) => {
                // Reconstruct Arrow IPC stream message:
                // continuation (4 bytes) + metadata_size (4 bytes) + metadata + padding + body
                const header = flightData.data_header;
                if (!header || header.length === 0) return;

                // Pad header to 8-byte boundary
                const headerPadding = (8 - (header.length % 8)) % 8;
                const paddedHeaderLen = header.length + headerPadding;

                const body = flightData.data_body || Buffer.alloc(0);

                const msg = Buffer.alloc(8 + paddedHeaderLen + body.length);
                // Continuation token
                msg.writeUInt32LE(0xFFFFFFFF, 0);
                // Metadata size (padded)
                msg.writeUInt32LE(paddedHeaderLen, 4);
                // Metadata (header)
                header.copy(msg, 8);
                // Body
                if (body.length > 0) {
                  body.copy(msg, 8 + paddedHeaderLen);
                }
                ipcChunks.push(msg);
              });
              stream.on('end', () => resolve());
              stream.on('error', (err) => reject(err));
            });
          }

          // Parse Arrow IPC stream using apache-arrow
          const ipcBuffer = Buffer.concat(ipcChunks);
          console.log('[Flight] Total IPC buffer:', ipcBuffer.length, 'bytes from', ipcChunks.length, 'chunks');

          const table = tableFromIPC(ipcBuffer);
          console.log('[Flight] Table schema:', table.schema.toString());
          console.log('[Flight] Table rows:', table.numRows);

          // Navigate nested structure: rings (List) -> LinearRingZ (Struct) -> vertices (List) -> Coord_Z (Struct) -> x,y,z
          const coordinates = [];
          const ringsCol = table.getChildAt(0); // List<Struct<{vertices:List<Struct<{x,y,z}>>}>>

          for (let row = 0; row < ringsCol.length; row++) {
            const ringsList = ringsCol.get(row); // Vector/list of LinearRingZ structs
            if (!ringsList) continue;
            console.log('[Flight] Row', row, 'ringsList length:', ringsList.length, 'type:', typeof ringsList.get);

            for (let r = 0; r < ringsList.length; r++) {
              const ring = ringsList.get ? ringsList.get(r) : ringsList[r]; // LinearRingZ struct
              console.log('[Flight] Ring', r, ':', typeof ring, ring);
              if (!ring) continue;

              // Access vertices field from struct
              const vertices = ring.vertices ?? (ring.get ? ring.get('vertices') ?? ring.get(0) : null);
              console.log('[Flight] Vertices:', typeof vertices, 'length:', vertices?.length);
              if (!vertices) continue;

              for (let v = 0; v < vertices.length; v++) {
                const coord = vertices.get ? vertices.get(v) : vertices[v];
                if (!coord) continue;
                const x = coord.x ?? (coord.get ? coord.get('x') ?? coord.get(0) : null);
                const y = coord.y ?? (coord.get ? coord.get('y') ?? coord.get(1) : null);
                const z = coord.z ?? (coord.get ? coord.get('z') ?? coord.get(2) : null);
                if (x != null && y != null && z != null) {
                  coordinates.push([x, y, z]);
                }
              }
            }
          }

          console.log('[Flight] Sending', coordinates.length, 'coordinates');
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(coordinates));
        } catch (err) {
          console.error('[Flight] ERROR:', err.message);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: err.message }));
        } finally {
          grpc.closeClient(client);
        }
      });
    }
  };
}

export default {
  plugins: [flightPlugin()]
};
