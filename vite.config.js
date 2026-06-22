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

// Shared helper: runs a Flight SQL query and returns a parsed Arrow Table
async function flightQuery(sql) {
  const FLIGHT_HOST = 'localhost:50051';
  const client = new flightProto.FlightService(
    FLIGHT_HOST,
    grpc.credentials.createInsecure()
  );

  try {
    const cmd = encodeCommandStatementQuery(sql);
    const descriptor = { type: 2, cmd: cmd };

    const flightInfo = await new Promise((resolve, reject) => {
      client.GetFlightInfo(descriptor, (err, response) => {
        if (err) reject(err);
        else resolve(response);
      });
    });

    const ipcChunks = [];
    for (const endpoint of flightInfo.endpoint) {
      const stream = client.DoGet(endpoint.ticket);
      await new Promise((resolve, reject) => {
        stream.on('data', (flightData) => {
          const header = flightData.data_header;
          if (!header || header.length === 0) return;
          const headerPadding = (8 - (header.length % 8)) % 8;
          const paddedHeaderLen = header.length + headerPadding;
          const body = flightData.data_body || Buffer.alloc(0);
          const msg = Buffer.alloc(8 + paddedHeaderLen + body.length);
          msg.writeUInt32LE(0xFFFFFFFF, 0);
          msg.writeUInt32LE(paddedHeaderLen, 4);
          header.copy(msg, 8);
          if (body.length > 0) body.copy(msg, 8 + paddedHeaderLen);
          ipcChunks.push(msg);
        });
        stream.on('end', () => resolve());
        stream.on('error', (err) => reject(err));
      });
    }

    const ipcBuffer = Buffer.concat(ipcChunks);
    return tableFromIPC(ipcBuffer);
  } finally {
    grpc.closeClient(client);
  }
}

function flightPlugin() {
  return {
    name: 'flight-grpc-proxy',
    configureServer(server) {
      // Endpoint: polygon coordinates (nested List<Struct> schema)
      server.middlewares.use('/api/polygons', async (req, res) => {
        console.log('[Flight] /api/polygons endpoint hit');
        try {
          const table = await flightQuery('SELECT rings FROM surge.graphs.polygon_z_output_values');
          console.log('[Flight polygons] Schema:', table.schema.toString(), 'Rows:', table.numRows);

          const coordinates = [];
          const ringsCol = table.getChildAt(0);

          for (let row = 0; row < ringsCol.length; row++) {
            const ringsList = ringsCol.get(row);
            if (!ringsList) continue;

            for (let r = 0; r < ringsList.length; r++) {
              const ring = ringsList.get ? ringsList.get(r) : ringsList[r];
              if (!ring) continue;
              const vertices = ring.vertices ?? (ring.get ? ring.get('vertices') ?? ring.get(0) : null);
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

          console.log('[Flight polygons] Sending', coordinates.length, 'coordinates');
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(coordinates));
        } catch (err) {
          console.error('[Flight polygons] ERROR:', err.message);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      // Endpoint: sensor points (Port0 struct with Coord_Z nested inside)
      server.middlewares.use('/api/points', async (req, res) => {
        console.log('[Flight] /api/points endpoint hit');
        try {
          const table = await flightQuery('SELECT * FROM surge.graphs.georeferenced_position_output_values');
          console.log('[Flight points] Schema:', table.schema.toString(), 'Rows:', table.numRows);

          // Port0 { horizontal_crs(0), vertical_crs(1), coors(2) }
          // coors is Coord_Z { x(0), y(1), z(2) }
          const coors = table.getChildAt(2);  // Coord_Z struct column
          const xs = coors.getChildAt(0);     // Float64 x
          const ys = coors.getChildAt(1);     // Float64 y
          const zs = coors.getChildAt(2);     // Float64 z
          const points = [];
          for (let i = 0; i < table.numRows; i++) {
            points.push({
              coordinates: [xs.get(i), ys.get(i), 0],
              name: `Point ${i}`
            });
          }

          console.log('[Flight points] Sending', points.length, 'points');
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(points));
        } catch (err) {
          console.error('[Flight points] ERROR:', err.message);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    }
  };
}

export default {
  plugins: [flightPlugin()]
};
