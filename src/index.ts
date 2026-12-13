import { resolveRole } from './config.js';
import { openDatabase } from './db.js';
import { createOrchestratorServer } from './server.js';
import { startWorker } from './worker/index.js';

const role = resolveRole();

if (role === 'worker') {
  startWorkerMode();
} else {
  startOrchestratorMode();
}

function startOrchestratorMode(): void {
  const port = Number(process.env.ORCH_PORT ?? process.env.PORT ?? 3000);
  const dbPath = process.env.ORCH_DB_PATH ?? 'data/orchestrator.db';
  const adminPassword = process.env.ORCHESTRATOR_ADMIN_PASSWORD?.trim();

  if (!adminPassword) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'config_invalid',
        role,
        message: 'ORCHESTRATOR_ADMIN_PASSWORD is required when role=orchestrator',
      }),
    );
    process.exit(1);
  }

  const db = openDatabase(dbPath);
  const workspaceDir = process.env.ORCH_WORKSPACE_DIR?.trim() || undefined;
  const { httpServer, hub, workspaces } = createOrchestratorServer(db, {
    adminPassword,
    ...(workspaceDir ? { workspaceDir } : {}),
  });

  httpServer.listen(port, () => {
    const address = httpServer.address();
    const boundPort =
      typeof address === 'object' && address ? address.port : port;
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'listening',
        role,
        port: boundPort,
        dbPath,
        at: new Date().toISOString(),
      }),
    );
  });

  let shuttingDown = false;
  function shutdown(): void {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const forceExit = setTimeout(() => {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'shutdown_timeout',
          message: 'Forcing exit after 5s shutdown timeout',
        }),
      );
      process.exit(1);
    }, 5000);
    forceExit.unref();
    hub.close(() => {
      void workspaces.whenIdle().catch(() => {}).finally(() => {
        httpServer.close(() => {
          db.close();
          process.exit(0);
        });
        httpServer.closeAllConnections();
      });
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function startWorkerMode(): void {
  const orchestratorUrl = process.env.ORCHESTRATOR_URL?.trim();
  if (!orchestratorUrl) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'config_invalid',
        role,
        message: 'ORCHESTRATOR_URL is required when role=worker',
      }),
    );
    process.exit(1);
  }

  console.log(
    JSON.stringify({
      level: 'info',
      event: 'worker_mode_started',
      role,
      orchestratorUrl,
      at: new Date().toISOString(),
    }),
  );

  // The poll/claim/AgentRunner loop is delivered by the 00002 worker spec.
  void startWorker().catch((error: unknown) => {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'worker_start_failed',
        role,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  });
}
