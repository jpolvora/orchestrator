import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import {
  buildPrompt,
  createRunner,
  verifySdwSkillsPresent,
  type AgentRunner,
} from './agent-runner.js';
import {
  realWorkerClient,
  WorkerApiError,
  type ClaimedJob,
  type SlotReport,
  type WorkerClient,
} from './client.js';
import type { WorkerConfig } from './config.js';
import { loadIdentity, saveIdentity, type WorkerIdentity } from './identity.js';
import {
  FileJobJournal,
  MAX_LOG_TAIL_CHARS,
  type JobJournal,
  type JobOutcomeStatus,
} from './journal.js';
import { GitProjectManager, type ProjectManager } from './project.js';
import type { DeliveryInfo, ProjectSummary } from '../types.js';

/** Local record of the most recent job outcome (survives as last-run.json). */
export interface LocalRunRecord {
  dispatchId: string;
  runId: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  exitCode: number;
  finishedAt: string;
}

export interface DaemonOptions {
  config: WorkerConfig;
  client?: WorkerClient;
  runnerFactory?: (agentType: string) => AgentRunner;
  capabilityProbe?: (agentType: string) => Promise<boolean>;
  projectManager?: ProjectManager;
  /** Local terminal-job journal (00011 AC9); defaults to the data-dir file. */
  journal?: JobJournal;
}

export type WorkerDaemonOptions = DaemonOptions;

const AUTO_CAPABILITY_TYPES = ['opencode', 'agy', 'cursor'] as const;

const NO_DELIVERY: DeliveryInfo = {
  branch: null,
  commitSha: null,
  pushed: false,
};

const LOG_CHUNK_CHARS = 16000;
/** AC6: three consecutive heartbeat failures terminate the agent process. */
const HEARTBEAT_KILL_THRESHOLD = 3;
/** Delay before retrying a dropped orchestrator WS connection. */
const WS_RECONNECT_DELAY_MS = 2000;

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

interface ActiveJobEntry {
  dispatchId: string;
  runId: string;
  taskId: string;
  taskTitle: string;
  agentType: string;
  startedAt: string;
  controller: AbortController;
  promise: Promise<void>;
  /** Set when dispatch:cancel arrives over WS for this dispatch. */
  cancelled: boolean;
  heartbeatFailures: number;
}

/** One currently running job, as exposed by the daemon status snapshot. */
export interface ActiveJobSnapshot {
  dispatchId: string;
  runId: string;
  taskId: string;
  title: string;
  agentType: string;
  startedAt: string;
}

/** Daemon snapshot served to the local monitoring UI (00011 Notes). */
export interface WorkerStatusSnapshot {
  workerId: string | null;
  workerName: string;
  orchestratorUrl: string;
  connected: boolean;
  awaitingApproval: boolean;
  capabilities: string[];
  slotsTotal: number;
  slotsBusy: number;
  slotsAvailable: number;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  startedAt: string;
  uptimeMs: number;
  lastPollAt: string | null;
  lastHeartbeatAt: string | null;
  activeJobs: ActiveJobSnapshot[];
}

/**
 * Slot-pooled worker daemon (AC1-AC14).
 * Poll 5s (bearer + capability, only while a slot is free) -> claim before
 * execution -> run via AgentRunner -> heartbeat 15s (with slots) + run:log
 * streaming -> finish with evidence. Freed slots claim the next queued
 * dispatch without a daemon restart. The server fans heartbeat/log REST
 * calls out over WS to dashboard clients; the worker listens on WS for
 * dispatch:cancel.
 */
export class WorkerDaemon {
  /**
   * Concurrent-job capacity, manually sized per host via WORKER_SLOTS
   * (default 2). Kept as a getter so the poll/claim protocol always
   * follows the configured slot count.
   */
  get maxConcurrentJobs(): number {
    return this.config.slotsTotal;
  }

  lastRun: LocalRunRecord | null = null;
  consecutiveHeartbeatFailures = 0;
  readonly journal: JobJournal;

  private readonly config: WorkerConfig;
  private readonly client: WorkerClient;
  private readonly runnerFactory: (agentType: string) => AgentRunner;
  private readonly capabilityProbe: (agentType: string) => Promise<boolean>;
  private noAdaptersLogged = false;
  private readonly projectManager: ProjectManager;
  private readonly preparingProjects = new Map<string, Promise<void>>();
  private identity: WorkerIdentity | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly activeJobs = new Map<string, ActiveJobEntry>();
  private pollInFlight = false;
  private ws: WebSocket | null = null;
  private wsKey: string | null = null;
  private wsClosed = false;
  private wsReconnectTimer: NodeJS.Timeout | null = null;
  private readonly startedAtMs = Date.now();
  private lastPollAtMs: number | null = null;
  private lastHeartbeatAtMs: number | null = null;
  private awaitingApproval = false;

  constructor(options: DaemonOptions) {
    this.config = options.config;
    this.client = options.client ?? realWorkerClient;
    this.runnerFactory = options.runnerFactory ?? createRunner;
    this.capabilityProbe =
      options.capabilityProbe ??
      (async (agentType: string): Promise<boolean> => {
        try {
          await this.runnerFactory(agentType).checkAvailable();
          return true;
        } catch {
          return false;
        }
      });
    this.projectManager =
      options.projectManager ??
      new GitProjectManager(options.config.projectsDir);
    this.journal = options.journal ?? new FileJobJournal(options.config.dataDir);
  }

  /** Current slot occupancy for heartbeats, logs, and tests. */
  slotStatus(): SlotReport {
    const total = this.config.slotsTotal;
    const busy = this.activeJobs.size;
    return { total, busy, available: Math.max(total - busy, 0) };
  }

  /** Dispatch ids currently owned by this worker (for tests/logs). */
  activeDispatchIds(): string[] {
    return [...this.activeJobs.keys()];
  }

  /** Live snapshot for the local monitoring UI; never throws. */
  status(): WorkerStatusSnapshot {
    const slots = this.slotStatus();
    const iso = (ms: number | null): string | null =>
      ms === null ? null : new Date(ms).toISOString();
    return {
      workerId: this.identity?.workerId ?? null,
      workerName: this.config.workerName,
      orchestratorUrl: this.config.orchestratorUrl,
      connected: this.ws?.readyState === WebSocket.OPEN,
      awaitingApproval: this.awaitingApproval,
      capabilities: [...this.config.capabilities],
      slotsTotal: slots.total,
      slotsBusy: slots.busy,
      slotsAvailable: slots.available,
      pollIntervalMs: this.config.pollIntervalMs,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      startedAt: new Date(this.startedAtMs).toISOString(),
      uptimeMs: Date.now() - this.startedAtMs,
      lastPollAt: iso(this.lastPollAtMs),
      lastHeartbeatAt: iso(this.lastHeartbeatAtMs),
      activeJobs: [...this.activeJobs.values()].map((entry) => ({
        dispatchId: entry.dispatchId,
        runId: entry.runId,
        taskId: entry.taskId,
        title: entry.taskTitle,
        agentType: entry.agentType,
        startedAt: entry.startedAt,
      })),
    };
  }

  /** Whether an approved worker key is in effect, without exposing it (AC12). */
  hasEffectiveWorkerKey(): boolean {
    return Boolean(this.effectiveKey());
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.wsClosed = false;
    if (this.config.capabilitiesAuto) {
      this.noAdaptersLogged = false;
      const detected: string[] = [];
      for (const agentType of AUTO_CAPABILITY_TYPES) {
        try {
          if (await this.capabilityProbe(agentType)) {
            detected.push(agentType);
          }
        } catch {
          // A throwing probe counts as "not detected" for that adapter.
        }
      }
      this.config.capabilities = detected;
      if (detected.length > 0) {
        logEvent('info', 'worker_capabilities_detected', {
          capabilities: detected,
        });
      } else {
        this.noAdaptersLogged = true;
        logEvent('error', 'worker_no_adapters_detected', {
          capabilities: detected,
        });
      }
    }
    await this.ensureIdentity();
    // Re-advertise current capabilities/slots after a persisted-identity
    // restart (detection above ran before ensureIdentity, so the config is
    // current); syncSlots no-ops without an effective key.
    await this.syncSlots();
    this.connectWs();
    logEvent('info', 'worker_loop_started', {
      workerName: this.config.workerName,
      workerId: this.identity?.workerId ?? null,
      pollIntervalMs: this.config.pollIntervalMs,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      slotsTotal: this.config.slotsTotal,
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
    this.wsClosed = true;
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.ws = null;
    }
    for (const entry of this.activeJobs.values()) {
      entry.controller.abort();
    }
    const jobs = [...this.activeJobs.values()].map((entry) => entry.promise);
    if (jobs.length > 0) {
      await Promise.allSettled(jobs);
    }
  }

  private effectiveKey(): string | null {
    return this.identity?.workerKey ?? this.config.workerKey;
  }

  /** Subscribe once when no identity is persisted; reuse it on restarts. */
  private async ensureIdentity(): Promise<void> {
    const fromFile = loadIdentity(this.config.dataDir);
    if (fromFile) {
      const key = fromFile.workerKey ?? this.config.workerKey;
      this.identity = {
        workerId: fromFile.workerId,
        workerKey: key,
        name: fromFile.name,
      };
      if (!fromFile.workerKey && this.config.workerKey) {
        try {
          saveIdentity(this.config.dataDir, this.identity);
        } catch (error) {
          logEvent('warn', 'identity_persist_failed', {
            message: messageOf(error),
          });
        }
      }
      return;
    }
    try {
      const created = await this.client.subscribeWorker(
        this.config.orchestratorUrl,
        this.config.workerName,
        this.config.capabilities,
        {
          slotsTotal: this.config.slotsTotal,
          orchestratorUrl: this.config.orchestratorUrl,
        },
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
    if (!this.running || this.pollInFlight) {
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
      this.reconnectWs();
    }
    if (!this.identity?.workerId) {
      await this.ensureIdentity();
      if (!this.identity?.workerId) {
        return;
      }
    }
    try {
      await this.reconcileProjects();
    } catch (error) {
      logEvent('warn', 'project_reconcile_failed', {
        message: messageOf(error),
      });
    }
    if (this.config.capabilities.length === 0) {
      if (!this.noAdaptersLogged) {
        this.noAdaptersLogged = true;
        logEvent('error', 'worker_no_adapters_detected', {
          capabilities: [],
        });
      }
      return;
    }
    if (this.activeJobs.size >= this.config.slotsTotal) {
      return;
    }
    this.pollInFlight = true;
    try {
      for (;;) {
        if (!this.running) {
          break;
        }
        if (this.activeJobs.size >= this.config.slotsTotal) {
          break;
        }
        let next: { claimed: ClaimedJob; runner: AgentRunner } | null;
        try {
          next = await this.pollAndClaimOnce();
        } catch (error: unknown) {
          logEvent('warn', 'poll_tick_failed', { message: messageOf(error) });
          break;
        }
        if (!next) {
          break;
        }
        this.launch(next.claimed, next.runner);
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  /**
   * Pull assignments and launch preparation for pending ones, ones stuck
   * at `preparing` (e.g. a transient `ready` report failure or a daemon
   * restart in that window; `launchPrepare`'s in-flight guard prevents
   * duplicate prepares while one is already running in this process),
   * and ones whose local clone vanished, without occupying a dispatch
   * slot or blocking the poll loop (00007 AC3). Failed assignments are
   * only retried after a maintainer re-`prepare` resets them to `pending`.
   */
  private async reconcileProjects(): Promise<void> {
    if (!this.identity?.workerId) {
      return;
    }
    let assignments;
    try {
      assignments = await this.client.listProjectAssignments(
        this.config.orchestratorUrl,
        this.effectiveKey(),
      );
    } catch (error) {
      logEvent('warn', 'project_assignments_failed', {
        message: messageOf(error),
      });
      return;
    }
    if (!Array.isArray(assignments)) {
      return;
    }
    for (const assignment of assignments) {
      const project = assignment?.project;
      if (!project?.id) {
        continue;
      }
      let hasClone = false;
      try {
        hasClone = this.projectManager.hasClone(project);
      } catch {
        hasClone = false;
      }
      const needsPrepare =
        assignment.status === 'pending' ||
        assignment.status === 'preparing' ||
        (assignment.status !== 'failed' && !hasClone);
      if (needsPrepare) {
        this.launchPrepare(project);
      }
    }
  }

  private launchPrepare(project: ProjectSummary): void {
    if (this.preparingProjects.has(project.id)) {
      return;
    }
    const job = this.prepareProject(project);
    this.preparingProjects.set(project.id, job);
    void job
      .catch(() => {})
      .finally(() => {
        if (this.preparingProjects.get(project.id) === job) {
          this.preparingProjects.delete(project.id);
        }
      });
  }

  private async prepareProject(project: ProjectSummary): Promise<void> {
    logEvent('info', 'project_prepare_started', {
      projectId: project.id,
      workerId: this.identity?.workerId ?? null,
    });
    try {
      try {
        await this.client.reportProjectStatus(
          this.config.orchestratorUrl,
          this.effectiveKey(),
          project.id,
          'preparing',
        );
      } catch (error) {
        logEvent('warn', 'project_status_report_failed', {
          projectId: project.id,
          status: 'preparing',
          message: messageOf(error),
        });
      }
      const { headSha } = await this.projectManager.prepareProject(project);
      try {
        await this.client.reportProjectStatus(
          this.config.orchestratorUrl,
          this.effectiveKey(),
          project.id,
          'ready',
          { headSha },
        );
      } catch (error) {
        logEvent('warn', 'project_status_report_failed', {
          projectId: project.id,
          status: 'ready',
          message: messageOf(error),
        });
      }
      logEvent('info', 'project_prepared', {
        projectId: project.id,
        headSha,
      });
    } catch (error) {
      const message = messageOf(error);
      try {
        await this.client.reportProjectStatus(
          this.config.orchestratorUrl,
          this.effectiveKey(),
          project.id,
          'failed',
          { error: message },
        );
      } catch {
        // Best-effort status report; the failure is logged below.
      }
      logEvent('warn', 'project_prepare_failed', {
        projectId: project.id,
        message,
      });
    }
  }

  private async pollAndClaimOnce(): Promise<{
    claimed: ClaimedJob;
    runner: AgentRunner;
  } | null> {
    const startedAt = Date.now();
    this.lastPollAtMs = startedAt;
    let next;
    try {
      next = await this.client.pollNext(
        this.config.orchestratorUrl,
        this.effectiveKey(),
        this.config.capabilities,
      );
      this.awaitingApproval = false;
    } catch (error) {
      if (
        error instanceof WorkerApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        this.awaitingApproval = true;
        logEvent('info', 'worker_awaiting_approval', {
          status: error.status,
          code: error.code,
          message: error.message,
        });
        return null;
      }
      logEvent('warn', 'poll_failed', { message: messageOf(error) });
      return null;
    }
    if (!next) {
      return null;
    }
    const pollLatencyMs = Date.now() - startedAt;
    // Resolve the runner AND the SDW skills BEFORE claim so unknown/missing
    // adapters (and a missing agent binary or skill set) never take work
    // off the queue. Same rule set for every adapter.
    let runner: AgentRunner;
    try {
      runner = this.runnerFactory(next.dispatch.agentType);
      await runner.checkAvailable();
      verifySdwSkillsPresent();
    } catch (error) {
      logEvent('warn', 'agent_unavailable_before_claim', {
        dispatchId: next.dispatch.id,
        agentType: next.dispatch.agentType,
        message: messageOf(error),
      });
      return null;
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
        return null;
      }
      logEvent('warn', 'claim_failed', {
        dispatchId: next.dispatch.id,
        message: messageOf(error),
      });
      return null;
    }
    logEvent('info', 'dispatch_claimed', {
      dispatchId: claimed.dispatch.id,
      runId: claimed.run.id,
      pollLatencyMs,
    });
    return { claimed, runner };
  }

  /** Register a claimed job in a free slot and run it in the background. */
  private launch(claimed: ClaimedJob, runner: AgentRunner): void {
    const controller = new AbortController();
    const entry: ActiveJobEntry = {
      dispatchId: claimed.dispatch.id,
      runId: claimed.run.id,
      taskId: claimed.task.id,
      taskTitle: claimed.task.title,
      agentType: claimed.dispatch.agentType,
      startedAt: new Date().toISOString(),
      controller,
      promise: Promise.resolve(),
      cancelled: false,
      heartbeatFailures: 0,
    };
    const job = this.executeJob(claimed, runner, entry);
    entry.promise = job;
    this.activeJobs.set(claimed.dispatch.id, entry);
    void job
      .catch(() => {})
      .finally(() => {
        this.activeJobs.delete(claimed.dispatch.id);
        // Report the freed slot, then immediately backfill it with the
        // next queued dispatch (no daemon restart).
        void this.syncSlots().finally(() => {
          if (this.running) {
            void this.tick();
          }
        });
      });
  }

  private async executeJob(
    claimed: ClaimedJob,
    runner: AgentRunner,
    entry: ActiveJobEntry,
  ): Promise<void> {
    const { dispatch, run, task } = claimed;
    const project: ProjectSummary = claimed.project ?? {
      id: task.projectId,
      name: task.projectId,
      repoUrl: null,
      branch: null,
    };
    const prompt = buildPrompt({
      title: task.title,
      specMarkdown: task.specMarkdown,
      agentTemplate: dispatch.agentTemplate,
    });
    const controller = entry.controller;
    entry.heartbeatFailures = 0;
    let killedByHeartbeat = false;
    const baseUrl = this.config.orchestratorUrl;
    const key = this.effectiveKey();
    const heartbeatTimer = setInterval(() => {
      void this.client
        .postHeartbeat(baseUrl, key, this.slotStatus(), this.config.capabilities)
        .then(
          () => {
            entry.heartbeatFailures = 0;
            this.lastHeartbeatAtMs = Date.now();
            this.refreshGlobalHeartbeatFailures();
          },
          (error: unknown) => {
            entry.heartbeatFailures += 1;
            this.refreshGlobalHeartbeatFailures();
            logEvent('warn', 'heartbeat_failed', {
              dispatchId: dispatch.id,
              runId: run.id,
              consecutiveFailures: entry.heartbeatFailures,
              message: messageOf(error),
            });
            if (entry.heartbeatFailures >= HEARTBEAT_KILL_THRESHOLD) {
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
    let logTail = '';
    let journalWritten = false;
    // Single terminal-journal helper (00011 AC9): every outcome path in
    // executeJob funnels through here exactly once, best-effort — a journal
    // failure is logged and swallowed, never altering the job (AC13).
    const appendJournal = (
      status: JobOutcomeStatus,
      exitCode: number,
      summary: string,
      changed: string[],
      delivery: DeliveryInfo,
      error?: string,
    ): void => {
      if (journalWritten) {
        return;
      }
      journalWritten = true;
      const finishedAt = new Date().toISOString();
      const startedMs = Date.parse(entry.startedAt);
      try {
        this.journal.append({
          runId: run.id,
          dispatchId: dispatch.id,
          taskId: task.id,
          taskTitle: task.title,
          projectId: project.id,
          projectName: project.name,
          agentType: dispatch.agentType,
          status,
          exitCode,
          summary,
          filesChanged: [...changed],
          prompt,
          logTail,
          delivery: { branch: delivery.branch ?? null, pushed: delivery.pushed === true },
          startedAt: entry.startedAt,
          finishedAt,
          durationMs: Number.isFinite(startedMs)
            ? Math.max(Date.parse(finishedAt) - startedMs, 0)
            : 0,
          ...(error ? { error } : {}),
        });
      } catch (journalError) {
        logEvent('warn', 'journal_append_failed', {
          dispatchId: dispatch.id,
          runId: run.id,
          message: messageOf(journalError),
        });
      }
    };
    const onChunk = (chunk: string): void => {
      logTail = (logTail + chunk).slice(-MAX_LOG_TAIL_CHARS);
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
    let workdir: string | null = null;
    let baseSha: string | null = null;
    let prepareAttempted = false;
    try {
      let prepared: { workdir: string; headSha: string };
      try {
        prepareAttempted = true;
        prepared = await this.projectManager.prepareRunWorktree(project, run.id);
      } catch (error) {
        const summary = `git preparation failed: ${messageOf(error)}`;
        await this.finishFailed(claimed, summary, [], NO_DELIVERY);
        appendJournal('failed', 1, summary, [], NO_DELIVERY, summary);
        return;
      }
      workdir = prepared.workdir;
      baseSha = prepared.headSha ?? null;
      logEvent('info', 'run_worktree_created', {
        dispatchId: dispatch.id,
        runId: run.id,
        projectId: project.id,
        workdir,
        headSha: baseSha,
      });
      if (baseSha) {
        try {
          await this.client.reportProjectStatus(baseUrl, key, project.id, 'ready', {
            headSha: baseSha,
          });
        } catch (error) {
          logEvent('warn', 'project_status_report_failed', {
            projectId: project.id,
            status: 'ready',
            message: messageOf(error),
          });
        }
      }
      let result: Awaited<ReturnType<AgentRunner['run']>> | null = null;
      let runError: unknown = null;
      try {
        result = await runner.run(prompt, workdir, onChunk, controller.signal);
        await logChain;
      } catch (error) {
        runError = error;
        await logChain;
      }
      let filesChanged: string[] = [];
      try {
        filesChanged = await this.projectManager.captureFilesChanged(workdir);
      } catch (error) {
        logEvent('warn', 'files_changed_capture_failed', {
          dispatchId: dispatch.id,
          runId: run.id,
          message: messageOf(error),
        });
        filesChanged = [];
      }
      if (entry.cancelled) {
        this.recordLocal({
          dispatchId: dispatch.id,
          runId: run.id,
          status: 'cancelled',
          exitCode: result?.exitCode ?? 1,
        });
        appendJournal(
          'cancelled',
          result?.exitCode ?? 1,
          result?.summary?.trim() ? result.summary : 'cancelled',
          filesChanged,
          NO_DELIVERY,
        );
        logEvent('info', 'run_cancelled', {
          dispatchId: dispatch.id,
          runId: run.id,
          exitCode: result?.exitCode ?? 1,
        });
        return;
      }
      if (killedByHeartbeat || controller.signal.aborted) {
        const summary =
          'heartbeat failed three times in a row; agent process terminated';
        await this.finishFailed(claimed, summary, filesChanged, NO_DELIVERY);
        appendJournal('failed', 1, summary, filesChanged, NO_DELIVERY, summary);
        return;
      }
      if (runError !== null || result === null) {
        logEvent('warn', 'agent_run_failed', {
          dispatchId: dispatch.id,
          runId: run.id,
          message: messageOf(runError),
        });
        const summary = `agent runner failed: ${messageOf(runError)}`;
        await this.finishFailed(claimed, summary, filesChanged, NO_DELIVERY);
        appendJournal('failed', 1, summary, filesChanged, NO_DELIVERY, summary);
        return;
      }
      let terminalDelivery: DeliveryInfo = {
        branch: null,
        commitSha: baseSha,
        pushed: false,
      };
      if (result.exitCode === 0) {
        let delivery: DeliveryInfo;
        try {
          delivery = await this.projectManager.deliverWorktree(project, {
            dispatchId: dispatch.id,
            workdir,
            baseSha,
            message: result.summary?.trim() || task.title,
          });
        } catch (error) {
          const summary = `git delivery failed: ${messageOf(error)}`;
          await this.finishFailed(claimed, summary, filesChanged, NO_DELIVERY);
          appendJournal('failed', 1, summary, filesChanged, NO_DELIVERY, summary);
          return;
        }
        try {
          await this.client.finishDispatch(baseUrl, key, dispatch.id, {
            summary: result.summary,
            filesChanged,
            exitCode: result.exitCode,
            delivery,
          });
          terminalDelivery = delivery;
        } catch (error) {
          logEvent('warn', 'finish_failed', {
            dispatchId: dispatch.id,
            runId: run.id,
            message: messageOf(error),
          });
          terminalDelivery = delivery;
        }
      } else {
        try {
          await this.client.finishDispatch(baseUrl, key, dispatch.id, {
            summary: result.summary,
            filesChanged,
            exitCode: result.exitCode,
            delivery: { branch: null, commitSha: baseSha, pushed: false },
          });
        } catch (error) {
          logEvent('warn', 'finish_failed', {
            dispatchId: dispatch.id,
            runId: run.id,
            message: messageOf(error),
          });
        }
      }
      this.recordLocal({
        dispatchId: dispatch.id,
        runId: run.id,
        status: result.exitCode === 0 ? 'succeeded' : 'failed',
        exitCode: result.exitCode,
      });
      appendJournal(
        result.exitCode === 0 ? 'succeeded' : 'failed',
        result.exitCode,
        result.summary ?? '',
        filesChanged,
        terminalDelivery,
      );
      logEvent('info', 'run_finished', {
        dispatchId: dispatch.id,
        runId: run.id,
        exitCode: result.exitCode,
      });
    } finally {
      clearInterval(heartbeatTimer);
      if (workdir !== null || prepareAttempted) {
        try {
          await this.projectManager.removeWorktree(project, run.id);
          logEvent('info', 'run_worktree_removed', {
            dispatchId: dispatch.id,
            runId: run.id,
            projectId: project.id,
            workdir,
          });
        } catch (error) {
          logEvent('warn', 'run_worktree_remove_failed', {
            dispatchId: dispatch.id,
            runId: run.id,
            message: messageOf(error),
          });
        }
      }
    }
  }

  /** Best-effort slot sync so the orchestrator sees freed capacity at once. */
  private async syncSlots(): Promise<void> {
    if (!this.identity?.workerId || !this.effectiveKey()) {
      return;
    }
    try {
      await this.client.postHeartbeat(
        this.config.orchestratorUrl,
        this.effectiveKey(),
        this.slotStatus(),
        this.config.capabilities,
      );
      this.lastHeartbeatAtMs = Date.now();
    } catch (error) {
      logEvent('warn', 'slots_sync_failed', {
        message: messageOf(error),
        slots: this.slotStatus(),
      });
    }
  }

  private refreshGlobalHeartbeatFailures(): void {
    let peak = 0;
    for (const entry of this.activeJobs.values()) {
      if (entry.heartbeatFailures > peak) {
        peak = entry.heartbeatFailures;
      }
    }
    this.consecutiveHeartbeatFailures = peak;
  }

  private async finishFailed(
    claimed: ClaimedJob,
    summary: string,
    filesChanged: string[] = [],
    delivery: DeliveryInfo = NO_DELIVERY,
  ): Promise<void> {
    const baseUrl = this.config.orchestratorUrl;
    const key = this.effectiveKey();
    try {
      await this.client.finishDispatch(baseUrl, key, claimed.dispatch.id, {
        summary,
        filesChanged,
        exitCode: 1,
        delivery,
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

  // ---- dispatch:cancel over WS (AC14) ----

  private connectWs(): void {
    if (!this.running || this.wsClosed) {
      return;
    }
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    const key = this.effectiveKey();
    const wsBase = this.config.orchestratorUrl
      .replace(/\/+$/, '')
      .replace(/^http(s?):/, 'ws$1:');
    const url = key
      ? `${wsBase}/ws?token=${encodeURIComponent(key)}`
      : `${wsBase}/ws`;
    this.wsKey = key;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      logEvent('warn', 'worker_ws_connect_failed', {
        message: messageOf(error),
      });
      this.scheduleWsReconnect();
      return;
    }
    this.ws = socket;
    socket.on('open', () => {
      logEvent('info', 'worker_ws_connected', {
        workerId: this.identity?.workerId ?? null,
      });
    });
    socket.on('message', (raw) => {
      this.handleWsMessage(raw);
    });
    socket.on('close', () => {
      if (this.ws === socket) {
        this.ws = null;
      }
      this.scheduleWsReconnect();
    });
    socket.on('error', () => {
      try {
        socket.close();
      } catch {
        // The close handler schedules the reconnect.
      }
    });
  }

  private reconnectWs(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore; connectWs opens a fresh socket.
      }
      this.ws = null;
    }
    this.connectWs();
  }

  private scheduleWsReconnect(): void {
    if (!this.running || this.wsClosed || this.wsReconnectTimer) {
      return;
    }
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this.connectWs();
    }, WS_RECONNECT_DELAY_MS);
    this.wsReconnectTimer.unref?.();
  }

  private handleWsMessage(raw: unknown): void {
    let event: { type?: unknown; payload?: Record<string, unknown> | null };
    try {
      event = JSON.parse(String(raw)) as {
        type?: unknown;
        payload?: Record<string, unknown> | null;
      };
    } catch {
      return;
    }
    if (event.type === 'project:configure') {
      const configurePayload = event.payload ?? {};
      if (configurePayload['workerId'] === this.identity?.workerId) {
        void this.reconcileProjects().catch((error: unknown) => {
          logEvent('warn', 'project_reconcile_failed', {
            message: messageOf(error),
          });
        });
      }
      return;
    }
    if (event.type !== 'dispatch:cancel') {
      return;
    }
    const payload = event.payload ?? {};
    const nested = payload['dispatch'];
    const dispatchId =
      payload['dispatchId'] ??
      (typeof nested === 'object' && nested !== null
        ? (nested as Record<string, unknown>)['id']
        : undefined);
    if (typeof dispatchId !== 'string' || !dispatchId) {
      return;
    }
    const entry = this.activeJobs.get(dispatchId);
    if (!entry || entry.cancelled) {
      return;
    }
    entry.cancelled = true;
    logEvent('info', 'dispatch_cancel_received', {
      dispatchId,
      runId: entry.runId,
    });
    entry.controller.abort();
  }
}
