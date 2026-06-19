import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { tableFromIPC, RecordBatch } from 'apache-arrow';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load the Flight proto definition
const packageDefinition = protoLoader.loadSync(path.join(__dirname, 'Flight.proto'), {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});

const flightProto = grpc.loadPackageDefinition(packageDefinition).arrow.flight.protocol;

/**
 * Runs a SQL query against an Arrow Flight server and returns record batches.
 * Equivalent to C#: RunQueryAsync(client, sql)
 */
async function runQuery(client, sql) {
  // Step 1: GetFlightInfo with the SQL command as descriptor (like C# FlightDescriptor.CreateCommandDescriptor)
  const descriptor = {
    type: 'CMD',
    cmd: Buffer.from(sql, 'utf8'),
  };

  const flightInfo = await new Promise((resolve, reject) => {
    client.GetFlightInfo(descriptor, (err, response) => {
      if (err) reject(err);
      else resolve(response);
    });
  });

  console.log(`Query returned ${flightInfo.total_records} total records`);

  // Step 2: DoGet on each endpoint's ticket to retrieve the record batches
  const batches = [];

  for (const endpoint of flightInfo.endpoint) {
    const stream = client.DoGet(endpoint.ticket);

    const chunks = await new Promise((resolve, reject) => {
      const dataChunks = [];
      stream.on('data', (flightData) => {
        // data_header contains the IPC message header, data_body contains the actual data
        if (flightData.data_header && flightData.data_header.length > 0) {
          dataChunks.push(flightData);
        }
      });
      stream.on('end', () => resolve(dataChunks));
      stream.on('error', (err) => reject(err));
    });

    // Reassemble Arrow IPC messages into record batches
    for (const chunk of chunks) {
      // Combine header and body into a single IPC message buffer
      const header = chunk.data_header;
      const body = chunk.data_body || Buffer.alloc(0);

      // Build Arrow IPC stream format: continuation token + metadata length + metadata + body
      const metadataLen = Buffer.alloc(4);
      metadataLen.writeInt32LE(header.length, 0);
      const continuation = Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]);

      const ipcMessage = Buffer.concat([continuation, metadataLen, header, body]);
      batches.push(ipcMessage);
    }
  }

  return batches;
}

// --- Main ---
const FLIGHT_HOST = 'localhost:50051';
const SQL = 'SELECT rings FROM surge.graphs.polygon_z_output_values';

const client = new flightProto.FlightService(
  FLIGHT_HOST,
  grpc.credentials.createInsecure()
);

console.log(`Connecting to Flight server at ${FLIGHT_HOST}...`);
console.log(`Executing: ${SQL}`);

try {
  const batches = await runQuery(client, SQL);
  console.log(`Received ${batches.length} record batch(es)`);

  // Parse the batches using Apache Arrow JS
  if (batches.length > 0) {
    // You can process individual batches or combine them
    for (let i = 0; i < batches.length; i++) {
      console.log(`Batch ${i}: ${batches[i].length} bytes`);
    }
  }
} catch (err) {
  console.error('Flight query failed:', err.message);
} finally {
  grpc.closeClient(client);
}
