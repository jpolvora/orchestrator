import { resolveWorkerConfig } from './config.js';
import { WorkerDaemon } from './loop.js';

/**
 * role=worker entrypoint: subscribe once (persist identity), then run the
 * poll/claim/execute/heartbeat/finish loop until SIGINT/SIGTERM.
 */
export async function startWorker(): Promise<void> {
  const config = resolveWorkerConfig();
  const daemon = new WorkerDaemon({ config });
  const shutdown = (): void => {
    void daemon
      .stop()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await daemon.start();
}
