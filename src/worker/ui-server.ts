import { createServer, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackHost, type WorkerConfig } from './config.js';
import type { JobJournal, JobJournalRecord } from './journal.js';

/** Structural journal reader the history endpoints need (00011 AC10/AC11). */
export interface WorkerUiJournalLike {
  list?(limit?: number): JobJournalRecord[] | unknown[];
  get?(runId: string): JobJournalRecord | null | unknown;
  getByRunId?(runId: string): JobJournalRecord | null | unknown;
  readAll?(): JobJournalRecord[] | unknown[];
}

export type WorkerUiLog = (
  level: 'info' | 'warn' | 'error',
  event: string,
  fields?: Record<string, unknown>,
) => void;

/** Structural slice of WorkerConfig the redacted config endpoint needs. */
export interface WorkerUiConfigLike {
  orchestratorUrl?: unknown;
  dataDir?: unknown;
  pollIntervalMs?: unknown;
  heartbeatIntervalMs?: unknown;
  slotsTotal?: unknown;
  slots?: unknown;
  capabilities?: unknown;
  uiHost?: unknown;
  uiPort?: unknown;
  workerKey?: unknown;
  workerKeySet?: unknown;
  [key: string]: unknown;
}

/** Whitelisted effective config served by GET /api/config (00011 AC12). */
export interface WorkerUiRedactedConfig {
  orchestratorUrl: string | null;
  dataDir: string | null;
  pollIntervalMs: number | null;
  heartbeatIntervalMs: number | null;
  slotsTotal: number | null;
  capabilities: string[];
  uiHost: string;
  uiPort: number;
  workerKey: 'masked' | 'unset';
  workerKeySet: boolean;
}

function configString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function configNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function configKeySet(source: Record<string, unknown>): boolean {
  if (typeof source['workerKeySet'] === 'boolean') {
    return source['workerKeySet'] as boolean;
  }
  for (const field of ['workerKey', 'WORKER_KEY']) {
    const value = source[field];
    if (typeof value === 'string' && value.trim()) {
      if (value.trim() === 'unset') {
        return false;
      }
      return true;
    }
  }
  return false;
}

/**
 * Build the redacted effective config from a WorkerConfig, a getConfig
 * result, or a daemon snapshot. Only whitelisted fields are copied, so the
 * worker key is reported masked/unset and the UI token is never included
 * (00011 AC12). Never throws.
 */
export function redactedWorkerConfig(
  source: unknown,
  fallback: { host: string; port: number },
): WorkerUiRedactedConfig {
  const obj: Record<string, unknown> =
    typeof source === 'object' && source !== null
      ? (source as Record<string, unknown>)
      : {};
  const rawCapabilities =
    obj['capabilities'] !== undefined ? obj['capabilities'] : obj['WORKER_CAPABILITIES'];
  const capabilities = Array.isArray(rawCapabilities)
    ? rawCapabilities.filter((entry): entry is string => typeof entry === 'string')
    : typeof rawCapabilities === 'string'
      ? rawCapabilities.split(',').map((entry) => entry.trim()).filter(Boolean)
      : [];
  const slots =
    obj['slots'] !== null && typeof obj['slots'] === 'object'
      ? (obj['slots'] as Record<string, unknown>)['total']
      : obj['slots'];
  const workerKeySet = configKeySet(obj);
  return {
    orchestratorUrl:
      configString(obj['orchestratorUrl']) ?? configString(obj['ORCHESTRATOR_URL']),
    dataDir: configString(obj['dataDir']) ?? configString(obj['WORKER_DATA_DIR']),
    pollIntervalMs:
      configNumber(obj['pollIntervalMs']) ?? configNumber(obj['WORKER_POLL_INTERVAL_MS']),
    heartbeatIntervalMs:
      configNumber(obj['heartbeatIntervalMs']) ??
      configNumber(obj['WORKER_HEARTBEAT_INTERVAL_MS']),
    slotsTotal: configNumber(obj['slotsTotal']) ?? configNumber(slots),
    capabilities,
    uiHost:
      configString(obj['uiHost']) ??
      configString(obj['WORKER_UI_HOST']) ??
      fallback.host,
    uiPort:
      configNumber(obj['uiPort']) ??
      configNumber(obj['WORKER_UI_PORT']) ??
      fallback.port,
    workerKey: workerKeySet ? 'masked' : 'unset',
    workerKeySet,
  };
}

export interface WorkerUiServerOptions {
  host: string;
  port: number;
  /** When set (non-empty), every /api/* request needs this Bearer token. */
  token?: string | null;
  staticDir?: string;
  stylesPath?: string;
  getSnapshot?: () => unknown;
  /** Local job journal for /api/history (00011 AC9–AC11); absent = empty. */
  journal?: WorkerUiJournalLike | JobJournal | JobJournalRecord[] | null;
  /** Effective worker config for /api/config (AC12); redacted before serving. */
  config?: WorkerConfig | WorkerUiConfigLike | null;
  /** Live config provider for /api/config; wins over `config` when set. */
  getConfig?: () => unknown;
  log?: WorkerUiLog;
}

export interface WorkerUiHandle {
  server: Server;
  host: string;
  port: number;
  close(): Promise<void>;
}

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATIC_DIR = join(here, '..', '..', 'web-worker');
const DEFAULT_STYLES_PATH = join(here, '..', '..', 'web', 'styles.css');

function defaultLog(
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function serveFile(
  res: ServerResponse,
  path: string,
  contentType: string,
): void {
  try {
    const body = readFileSync(path);
    res.writeHead(200, { 'content-type': contentType });
    res.end(body);
  } catch {
    sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
  }
}

/**
 * Build (but do not listen) the read-only worker monitoring UI server.
 * Token-gated /api/* routes return 401 without the Bearer token; /health
 * (liveness only) and the static shell stay reachable so the UI can prompt.
 */
export function createWorkerUiServer(options: WorkerUiServerOptions): Server {
  const staticDir = options.staticDir ?? DEFAULT_STATIC_DIR;
  const stylesPath = options.stylesPath ?? DEFAULT_STYLES_PATH;
  const token = options.token?.trim() ? options.token.trim() : null;
  const journal = options.journal ?? null;

  const historyLimit = (url: URL): number => {
    const raw = url.searchParams.get('limit');
    if (raw === null) {
      return 50;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) {
      return 50;
    }
    return Math.min(200, Math.max(1, parsed));
  };

  const readHistory = (limit: number): unknown[] => {
    if (!journal) {
      return [];
    }
    try {
      let records: unknown[] = [];
      if (Array.isArray(journal)) {
        records = [...journal].reverse().slice(0, limit);
        return records;
      }
      const like = journal as WorkerUiJournalLike;
      if (typeof like.list === 'function') {
        const listed = like.list(limit);
        records = Array.isArray(listed) ? listed : [];
      } else if (typeof like.readAll === 'function') {
        const all = like.readAll();
        records = Array.isArray(all) ? [...all].reverse() : [];
      }
      return records.slice(0, limit);
    } catch {
      return [];
    }
  };

  const readHistoryRecord = (runId: string): unknown | null => {
    if (!journal || !runId) {
      return null;
    }
    try {
      if (Array.isArray(journal)) {
        const found = [...journal]
          .reverse()
          .find((entry) => (entry as JobJournalRecord)?.runId === runId);
        return found ?? null;
      }
      const like = journal as WorkerUiJournalLike;
      if (typeof like.get === 'function') {
        return like.get(runId) ?? null;
      }
      if (typeof like.getByRunId === 'function') {
        return like.getByRunId(runId) ?? null;
      }
      const found = readHistory(200).find(
        (entry) => (entry as JobJournalRecord)?.runId === runId,
      );
      return found ?? null;
    } catch {
      return null;
    }
  };

  // Redacted effective config (AC12/AC13): provider failures fall back to
  // the injected config/snapshot and finally to host/port defaults, so a
  // broken provider can never crash the UI or stall the daemon loop.
  const readConfig = (): WorkerUiRedactedConfig => {
    let source: unknown = null;
    try {
      if (typeof options.getConfig === 'function') {
        source = options.getConfig();
      }
    } catch {
      source = null;
    }
    if (source === null || source === undefined) {
      try {
        source = options.config ?? null;
      } catch {
        source = null;
      }
    }
    if (source === null || source === undefined) {
      try {
        source = options.getSnapshot?.() ?? null;
      } catch {
        source = null;
      }
    }
    return redactedWorkerConfig(source, {
      host: options.host,
      port: options.port,
    });
  };

  return createServer((req, res) => {
    let pathname: string;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      pathname = parsedUrl.pathname;
    } catch {
      sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
      return;
    }
    const method = req.method ?? 'GET';

    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, { status: 'ok', ui: 'worker' });
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        res.setHeader('www-authenticate', 'Bearer');
        sendJson(res, 401, { error: 'unauthorized', message: 'UI token required' });
        return;
      }
      if (method !== 'GET') {
        sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
        return;
      }
      if (pathname === '/api/status') {
        let snapshot: unknown = { status: 'ok' };
        try {
          snapshot = options.getSnapshot?.() ?? snapshot;
        } catch {
          snapshot = { status: 'ok' };
        }
        sendJson(res, 200, snapshot);
        return;
      }
      if (pathname === '/api/jobs') {
        let jobs: unknown[] = [];
        try {
          const snapshot = options.getSnapshot?.() as
            | { activeJobs?: unknown }
            | undefined;
          if (Array.isArray(snapshot?.activeJobs)) {
            jobs = snapshot.activeJobs;
          }
        } catch {
          jobs = [];
        }
        sendJson(res, 200, jobs);
        return;
      }
      if (pathname === '/api/history') {
        sendJson(res, 200, readHistory(historyLimit(parsedUrl)));
        return;
      }
      if (pathname.startsWith('/api/history/')) {
        const rawRunId = pathname.slice('/api/history/'.length).split('/')[0] ?? '';
        let runId = rawRunId;
        try {
          runId = decodeURIComponent(rawRunId);
        } catch {
          runId = rawRunId;
        }
        const record = runId ? readHistoryRecord(runId) : null;
        if (!record) {
          sendJson(res, 404, {
            error: 'not_found',
            message: `No journal record for run ${runId || '(missing)'}`,
          });
          return;
        }
        sendJson(res, 200, record);
        return;
      }
      if (pathname === '/api/config') {
        sendJson(res, 200, readConfig());
        return;
      }
      sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
      return;
    }

    if (method !== 'GET') {
      sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      serveFile(res, join(staticDir, 'index.html'), 'text/html; charset=utf-8');
      return;
    }
    if (pathname === '/app.js') {
      serveFile(res, join(staticDir, 'app.js'), 'text/javascript; charset=utf-8');
      return;
    }
    if (pathname === '/styles.css') {
      serveFile(res, stylesPath, 'text/css; charset=utf-8');
      return;
    }
    sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
  });
}

/**
 * Start the monitoring UI if configured to listen. Never throws: invalid
 * config, a non-loopback bind without a token, a disabled port (0), and
 * bind failures all log and return null so the worker loop runs unaffected
 * (00011 AC1–AC3).
 */
export async function startWorkerUiServer(
  options: WorkerUiServerOptions & { portInvalid?: boolean },
): Promise<WorkerUiHandle | null> {
  const log = options.log ?? defaultLog;
  const { host, port } = options;
  const token = options.token?.trim() ? options.token.trim() : null;
  try {
    if (options.portInvalid) {
      log('error', 'worker_ui_config_invalid', {
        host,
        port,
        reason: 'invalid_port',
        message: `WORKER_UI_PORT is invalid; worker monitoring UI disabled`,
      });
      return null;
    }
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      log('error', 'worker_ui_config_invalid', {
        host,
        port,
        reason: 'invalid_port',
        message: `WORKER_UI_PORT is invalid; worker monitoring UI disabled`,
      });
      return null;
    }
    if (port === 0) {
      log('info', 'worker_ui_disabled', {
        host,
        port,
        message: 'WORKER_UI_PORT is 0; worker monitoring UI disabled',
      });
      return null;
    }
    if (!isLoopbackHost(host) && !token) {
      log('error', 'worker_ui_config_invalid', {
        host,
        port,
        reason: 'non_loopback_without_token',
        refused: true,
        message:
          'Refusing to listen on non-loopback WORKER_UI_HOST without WORKER_UI_TOKEN; worker monitoring UI disabled',
      });
      return null;
    }

    const server = createWorkerUiServer({ ...options, token });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        // After a successful bind, swallow late errors instead of crashing.
        server.on('error', () => {});
        resolve();
      });
    });

    const address = server.address();
    const boundPort =
      typeof address === 'object' && address ? address.port : port;
    log('info', 'worker_ui_listening', { host, port: boundPort });
    return {
      server,
      host,
      port: boundPort,
      close(): Promise<void> {
        return new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      },
    };
  } catch (error) {
    log('error', 'worker_ui_listen_failed', {
      host,
      port,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Start the UI from resolved worker config (used by the worker entrypoint). */
export async function startWorkerUiFromConfig(
  config: WorkerConfig,
  deps: Partial<WorkerUiServerOptions> = {},
): Promise<WorkerUiHandle | null> {
  return startWorkerUiServer({
    ...deps,
    host: deps.host ?? config.uiHost,
    port: deps.port ?? config.uiPort,
    token: deps.token !== undefined ? deps.token : config.uiToken,
    config: deps.config !== undefined ? deps.config : config,
    portInvalid: config.uiPortInvalid,
  });
}
