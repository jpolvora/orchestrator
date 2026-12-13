import { createServer, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackHost, type WorkerConfig } from './config.js';

export type WorkerUiLog = (
  level: 'info' | 'warn' | 'error',
  event: string,
  fields?: Record<string, unknown>,
) => void;

export interface WorkerUiServerOptions {
  host: string;
  port: number;
  /** When set (non-empty), every /api/* request needs this Bearer token. */
  token?: string | null;
  staticDir?: string;
  stylesPath?: string;
  getSnapshot?: () => unknown;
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
  return createServer((req, res) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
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
    portInvalid: config.uiPortInvalid,
  });
}
