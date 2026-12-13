import { hostname } from 'node:os';
import { join } from 'node:path';

export interface WorkerConfig {
  orchestratorUrl: string;
  workerName: string;
  dataDir: string;
  projectsDir: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  capabilities: string[];
  /** True when WORKER_CAPABILITIES was unset/blank: probe adapters at startup. */
  capabilitiesAuto: boolean;
  workerKey: string | null;
  /** Manually configured concurrent-job capacity (WORKER_SLOTS, default 2). */
  slotsTotal: number;
  /** Worker monitoring UI bind host (WORKER_UI_HOST, default 127.0.0.1). */
  uiHost: string;
  /**
   * Worker monitoring UI port (WORKER_UI_PORT, default 3100; 0 disables).
   * Flags invalid values instead of throwing so the daemon can log and
   * continue without a UI (00011 AC2).
   */
  uiPort: number;
  uiPortInvalid: boolean;
  /** Optional Bearer token for the monitoring UI API (WORKER_UI_TOKEN). */
  uiToken: string | null;
}

export const DEFAULT_WORKER_UI_HOST = '127.0.0.1';
export const DEFAULT_WORKER_UI_PORT = 3100;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** Loopback = 127.0.0.1, ::1, or localhost (case-insensitive). */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function parseUiPort(raw: string | undefined): { port: number; invalid: boolean } {
  if (!raw || !raw.trim()) {
    return { port: DEFAULT_WORKER_UI_PORT, invalid: false };
  }
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { port: 0, invalid: true };
  }
  const value = Number.parseInt(trimmed, 10);
  if (value < 0 || value > 65535) {
    return { port: 0, invalid: true };
  }
  return { port: value, invalid: false };
}

export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15000;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) {
    return fallback;
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function parseCapabilities(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Resolve worker runtime config. ORCHESTRATOR_URL is required (same rule as
 * the role entrypoint); intervals are overridable for tests but default to
 * the spec values (poll 5s, heartbeat 15s).
 */
export function resolveWorkerConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkerConfig {
  const orchestratorUrl = (env.ORCHESTRATOR_URL ?? '').trim().replace(/\/+$/, '');
  if (!orchestratorUrl) {
    throw new Error('ORCHESTRATOR_URL is required when role=worker');
  }
  const dataDir =
    (env.WORKER_DATA_DIR ?? '').trim() || '/var/lib/orchestrator-worker';
  const uiPort = parseUiPort(env.WORKER_UI_PORT);
  return {
    orchestratorUrl,
    workerName: (env.WORKER_NAME ?? '').trim() || hostname(),
    dataDir,
    projectsDir: join(dataDir, 'projects'),
    pollIntervalMs: parsePositiveInt(
      env.WORKER_POLL_INTERVAL_MS,
      DEFAULT_POLL_INTERVAL_MS,
    ),
    heartbeatIntervalMs: parsePositiveInt(
      env.WORKER_HEARTBEAT_INTERVAL_MS,
      DEFAULT_HEARTBEAT_INTERVAL_MS,
    ),
    capabilities: parseCapabilities(env.WORKER_CAPABILITIES),
    capabilitiesAuto: !env.WORKER_CAPABILITIES || !env.WORKER_CAPABILITIES.trim(),
    workerKey: (env.WORKER_KEY ?? '').trim() || null,
    slotsTotal: parsePositiveInt(env.WORKER_SLOTS, 2),
    uiHost: (env.WORKER_UI_HOST ?? '').trim() || DEFAULT_WORKER_UI_HOST,
    uiPort: uiPort.port,
    uiPortInvalid: uiPort.invalid,
    uiToken: (env.WORKER_UI_TOKEN ?? '').trim() || null,
  };
}
