import 'dotenv/config';
import { createApp } from './app.js';
import { createProducerReceiver } from './producerReceiver.js';
import { initDatabase } from './database/db.js';
import { getConfig } from './config/env.js';

const config = getConfig();
const db = initDatabase(config.dbPath);
const app = createApp({ ...config, db });

const server = app.listen(config.port, () => {
  console.log(`AmploPay Payment Gateway em http://localhost:${config.port}`);
  console.log(`GET /health em http://localhost:${config.port}/health`);
  console.log(`Banco SQLite: ${config.dbPath}`);
});

const producerApp = createProducerReceiver({ db, config });
const producerServer = producerApp.listen(config.producerPort, () => {
  console.log(`Receptor do produtor em http://localhost:${config.producerPort} (POST /hook; POST /admin/mode; GET /logs)`);
});

function shutdown() {
  server.close(() => {
    producerServer.close(() => {
      try {
        db.close();
      } catch {
        // Banco já fechado.
      }
      process.exit(0);
    });
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
