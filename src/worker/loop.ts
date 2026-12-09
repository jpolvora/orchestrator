import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildPrompt,
  createRunner,
  type AgentRunner,
} from './agent-runner.js';
import {
  realWorkerClient,
  WorkerApiError,
  type ClaimedJob,
  type WorkerClient,
} from './client.js';
import type { WorkerConfig } from './config.js';
import { loadIdentity, saveIdentity, type WorkerIdentity } from './identity.js';

/** Local record of the most recent job outcome (survives as last-run.json). */
export interface LocalRunRecord {
  dispatchId: string;
  runId: string;
  status: 'succeeded' | 'failed';
  exitCode: number;
  finishedAt: string;
}

export interface DaemonOptions {
  config: WorkerConfig;
  client?: WorkerClient;
  runnerFactory?: (agentType: string) => AgentRunner;
}

const LOG_CHUNK_CHARS = 16000;
/** AC6: three consecutive heartbeat failures terminate the agent process. */
const HEARTBEAT_KILL_THRESHOLD = 3;

function logEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({
    level,
    event,
    ...fields,
    at: new Date().toISOString(),
  });
  if (level === 'info') {
    console.log(line);
  } else {
    console.error(line);
  }
}

function splitChunk(chunk: string, size: number = LOG_CHUNK_CHARS): string[] {
  if (chunk.length <= size) {
    return [chunk];
  }
  const pieces: string[] = [];
  for (let index = 0; index < chunk.length; index += size) {
    pieces.push(chunk.slice(index, index + size));
  }
  return pieces;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Single-flight worker daemon (AC1-AC7).
 * Poll 5s (bearer + capability) -> claim before execution -> run via
 * AgentRunner -> heartbeat 15s + run:log streaming -> finish with evidence.
 * The server fans heartbeat/log REST calls out over WS to dashboard clients.
 */
export class WorkerDaemon {
  /**
   * v0.0.1 executes one job at a time. This constant is the extension point
   * for the WORKER_SLOTS pool (task-2) without changing the poll/claim
   * protocol implemented here.
   */
  readonly maxConcurrentJobs = 1;

  lastRun: LocalRunRecord | null = null;
  consecutiveHeartbeatFailures = 0;

  private readonly config: WorkerConfig;
  private readonly client: WorkerClient;
  private readonly runnerFactory: (agentType: string) => AgentRunner;
  private identity: WorkerIdentity | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private activeJob: Promise<void> | null = null;
  private activeAbort: AbortController | null = null;

  constructor(options: DaemonOptions) {
    this.config = options.config;
    this.client = options.client ?? realWorkerClient;
    this.runnerFactory = options.runnerFactory ?? createRunner;
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    await this.ensureIdentity();
    logEvent('info', 'worker_loop_started', {
      workerName: this.config.workerName,
      workerId: this.identity?.workerId ?? null,
      pollIntervalMs: this.config.pollIntervalMs,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
    });
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.pollIntervalMs);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.activeAbort?.abort();
    const job = this.activeJob;
    if (job) {
      await job.catch(() => {});
    }
  }

  private effectiveKey(): string | null {
    return this.identity?.workerKey ?? this.config.workerKey;
  }

  /** Subscribe once when no identity is persisted; reuse it on restarts. */
  private async ensureIdentity(): Promise<void> {
    const fromFile = loadIdentity(this.config.dataDir);
    if (fromFile) {
      this.identity = {
        workerId: fromFile.workerId,
        workerKey: fromFile.workerKey ?? this.config.workerKey,
        name: fromFile.name,
      };
      return;
    }
    try {
      const created = await this.client.subscribeWorker(
        this.config.orchestratorUrl,
        this.config.workerName,
        this.config.capabilities,
      );
      this.identity = {
        workerId: created.id,
        workerKey: this.config.workerKey,
        name: this.config.workerName,
      };
      try {
        saveIdentity(this.config.dataDir, this.identity);
      } catch (error) {
        logEvent('warn', 'identity_persist_failed', {
          message: messageOf(error),
        });
      }
      logEvent('info', 'worker_subscribed', { workerId: created.id });
    } catch (error) {
      this.identity = null;
      logEvent('warn', 'worker_subscribe_failed', {
        message: messageOf(error),
      });
    }
  }

  private async tick(): Promise<void> {
    if (!this.running || this.activeJob) {
      return;
    }
    // Adopt an operator-provided key dropped into identity.json after
    // approval, without requiring a daemon restart.
    const refreshed = loadIdentity(this.config.dataDir);
    if (
      refreshed?.workerKey &&
      refreshed.workerKey !== this.identity?.workerKey
    ) {
      this.identity = refreshed;
      logEvent('info', 'worker_key_loaded', { workerId: refreshed.workerId });
    }
    if (!this.identity?.workerId) {
      await this.ensureIdentity();
      if (!this.identity?.workerId) {
        return;
      }
    }
    const job = this.pollAndRun().catch((error: unknown) => {
      logEvent('warn', 'poll_tick_failed', { message: messageOf(error) });
    });
    this.activeJob = job;
    try {
      await job;
    } finally {
      if (this.activeJob === job) {
        this.activeJob = null;
      }
    }
  }

  private async pollAndRun(): Promise<void> {
    const startedAt = Date.now();
    let next;
    try {
      next = await this.client.pollNext(
        this.config.orchestratorUrl,
        this.effectiveKey(),
        this.config.capabilities,
      );
    } catch (error) {
      if (
        error instanceof WorkerApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        logEvent('info', 'worker_awaiting_approval', {
          status: error.status,
          code: error.code,
          message: error.message,
        });
        return;
      }
      logEvent('warn', 'poll_failed', { message: messageOf(error) });
      return;
    }
    if (!next) {
      return;
    }
    const pollLatencyMs = Date.now() - startedAt;
    // Resolve the runner BEFORE claim so unknown/missing adapters (and a
    // missing agent binary) never take work off the queue.
    let runner: AgentRunner;
    try {
      runner = this.runnerFactory(next.dispatch.agentType);
      await runner.checkAvailable();
    } catch (error) {
      logEvent('warn', 'agent_unavailable_before_claim', {
        dispatchId: next.dispatch.id,
        agentType: next.dispatch.agentType,
        message: messageOf(error),
      });
      return;
    }
    let claimed: ClaimedJob;
    try {
      claimed = await this.client.claimDispatch(
        this.config.orchestratorUrl,
        this.effectiveKey(),
        next.dispatch.id,
        this.identity?.workerId ?? null,
      );
    } catch (error) {
      if (error instanceof WorkerApiError && error.status === 409) {
        logEvent('info', 'claim_conflict_backoff', {
          dispatchId: next.dispatch.id,
          message: error.message,
        });
        return;
      }
      logEvent('warn', 'claim_failed', {
        dispatchId: next.dispatch.id,
        message: messageOf(error),
      });
      return;
    }
    logEvent('info', 'dispatch_claimed', {
      dispatchId: claimed.dispatch.id,
      runId: claimed.run.id,
      pollLatencyMs,
    });
    await this.executeJob(claimed, runner);
  }

  private async executeJob(
    claimed: ClaimedJob,
    runner: AgentRunner,
  ): Promise<void> {
    const { dispatch, run, task } = claimed;
    mkdirSync(join(this.config.runsDir, run.id), { recursive: true });
    const workdir = join(this.config.runsDir, run.id);
    const prompt = buildPrompt({
      title: task.title,
      specMarkdown: task.specMarkdown,
      agentTemplate: dispatch.agentTemplate,
    });
    const controller = new AbortController();
    this.activeAbort = controller;
    this.consecutiveHeartbeatFailures = 0;
    let killedByHeartbeat = false;
    const baseUrl = this.config.orchestratorUrl;
    const key = this.effectiveKey();
    const heartbeatTimer = setInterval(() => {
      void this.client.postHeartbeat(baseUrl, key).then(
        () => {
          this.consecutiveHeartbeatFailures = 0;
        },
        (error: unknown) => {
          this.consecutiveHeartbeatFailures += 1;
          logEvent('warn', 'heartbeat_failed', {
            dispatchId: dispatch.id,
            runId: run.id,
            consecutiveFailures: this.consecutiveHeartbeatFailures,
            message: messageOf(error),
          });
          if (this.consecutiveHeartbeatFailures >= HEARTBEAT_KILL_THRESHOLD) {
            killedByHeartbeat = true;
            logEvent('error', 'heartbeat_kill_switch', {
              dispatchId: dispatch.id,
              runId: run.id,
            });
            controller.abort();
          }
        },
      );
    }, this.config.heartbeatIntervalMs);
    let logChain: Promise<void> = Promise.resolve();
    const onChunk = (chunk: string): void => {
      for (const piece of splitChunk(chunk)) {
        logChain = logChain.then(() =>
          this.client.postRunLog(baseUrl, key, run.id, piece).catch(
            (error: unknown) => {
              logEvent('warn', 'log_stream_failed', {
                dispatchId: dispatch.id,
                runId: run.id,
                message: messageOf(error),
              });
            },
          ),
        );
      }
    };
    logEvent('info', 'run_started', {
      dispatchId: dispatch.id,
      runId: run.id,
      agentType: dispatch.agentType,
    });
    try {
      const result = await runner.run(prompt, workdir, onChunk, controller.signal);
      await logChain;
      if (killedByHeartbeat || controller.signal.aborted) {
        await this.finishFailed(
          claimed,
          'heartbeat failed three times in a row; agent process terminated',
        );
        return;
      }
      const status = result.exitCode === 0 ? 'succeeded' : 'failed';
      try {
        await this.client.finishDispatch(baseUrl, key, dispatch.id, {
          summary: result.summary,
          filesChanged: result.filesChanged,
          exitCode: result.exitCode,
        });
      } catch (error) {
        logEvent('warn', 'finish_failed', {
          dispatchId: dispatch.id,
          runId: run.id,
          message: messageOf(error),
        });
      }
      this.recordLocal({
        dispatchId: dispatch.id,
        runId: run.id,
        status,
        exitCode: result.exitCode,
      });
      logEvent('info', 'run_finished', {
        dispatchId: dispatch.id,
        runId: run.id,
        exitCode: result.exitCode,
      });
    } catch (error) {
      await logChain;
      if (killedByHeartbeat || controller.signal.aborted) {
        await this.finishFailed(
          claimed,
          'heartbeat failed three times in a row; agent process terminated',
        );
        return;
      }
      logEvent('warn', 'agent_run_failed', {
        dispatchId: dispatch.id,
        runId: run.id,
        message: messageOf(error),
      });
      await this.finishFailed(
        claimed,
        `agent runner failed: ${messageOf(error)}`,
      );
    } finally {
      clearInterval(heartbeatTimer);
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  private async finishFailed(
    claimed: ClaimedJob,
    summary: string,
  ): Promise<void> {
    const baseUrl = this.config.orchestratorUrl;
    const key = this.effectiveKey();
    try {
      await this.client.finishDispatch(baseUrl, key, claimed.dispatch.id, {
        summary,
        filesChanged: [],
        exitCode: 1,
      });
    } catch (error) {
      logEvent('warn', 'finish_failed', {
        dispatchId: claimed.dispatch.id,
        runId: claimed.run.id,
        message: messageOf(error),
      });
    }
    this.recordLocal({
      dispatchId: claimed.dispatch.id,
      runId: claimed.run.id,
      status: 'failed',
      exitCode: 1,
    });
    logEvent('info', 'run_finished', {
      dispatchId: claimed.dispatch.id,
      runId: claimed.run.id,
      exitCode: 1,
    });
  }

  private recordLocal(record: Omit<LocalRunRecord, 'finishedAt'>): void {
    const full: LocalRunRecord = {
      ...record,
      finishedAt: new Date().toISOString(),
    };
    this.lastRun = full;
    try {
      mkdirSync(this.config.dataDir, { recursive: true });
      writeFileSync(
        join(this.config.dataDir, 'last-run.json'),
        `${JSON.stringify(full, null, 2)}\n`,
      );
    } catch (error) {
      logEvent('warn', 'last_run_persist_failed', {
        message: messageOf(error),
      });
    }
  }
}
