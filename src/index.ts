import { openDatabase } from './db.js';
import { createOrchestratorServer } from './server.js';

const port = Number(process.env.ORCH_PORT ?? process.env.PORT ?? 3000);
const dbPath = process.env.ORCH_DB_PATH ?? 'data/orchestrator.db';

const db = openDatabase(dbPath);
const { httpServer } = createOrchestratorServer(db);

httpServer.listen(port, () => {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'listening',
      port,
      dbPath,
      at: new Date().toISOString(),
    }),
  );
});

function shutdown(): void {
  httpServer.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
