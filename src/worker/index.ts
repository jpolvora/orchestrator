import { resolveWorkerConfig } from './config.js';
import { WorkerDaemon } from './loop.js';
import {
  startWorkerUiFromConfig,
  type WorkerUiHandle,
} from './ui-server.js';

/**
 * role=worker entrypoint: subscribe once (persist identity), then run the
 * poll/claim/execute/heartbeat/finish loop until SIGINT/SIGTERM. The local
 * monitoring UI starts after the daemon (identity/capabilities resolved)
 * and never blocks or breaks the loop: any UI failure is logged and the
 * daemon continues without a UI (00011 AC1–AC3).
 */
export async function startWorker(): Promise<void> {
  const config = resolveWorkerConfig();
  const daemon = new WorkerDaemon({ config });
  let ui: WorkerUiHandle | null = null;
  const shutdown = (): void => {
    void (async () => {
      try {
        await ui?.close();
      } catch {
        // Ignore UI close errors during shutdown.
      }
      await daemon.stop();
    })()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await daemon.start();
  ui = await startWorkerUiFromConfig(config, {
    getSnapshot: () => ({
      workerName: config.workerName,
      orchestratorUrl: config.orchestratorUrl,
      capabilities: config.capabilities,
      ...daemon.slotStatus(),
    }),
  });
}
