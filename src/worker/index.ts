import { resolveWorkerConfig } from './config.js';
import { FileJobJournal } from './journal.js';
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
  const journal = new FileJobJournal(config.dataDir);
  const daemon = new WorkerDaemon({ config, journal });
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
    getSnapshot: () => daemon.status(),
    journal,
    // Live effective config for the Config view (AC12): the spread reads
    // the daemon-resolved capabilities, and workerKeySet reflects the
    // identity-file/env key actually in effect; the UI server whitelists
    // and redacts this before serving, so secrets never reach the wire.
    getConfig: () => ({
      ...config,
      workerKeySet: daemon.hasEffectiveWorkerKey(),
    }),
  });
}
