import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Persisted worker identity: survives daemon restarts (AC7). */
export interface WorkerIdentity {
  workerId: string;
  workerKey: string | null;
  name: string;
}

export function identityFilePath(dataDir: string): string {
  return join(dataDir, 'identity.json');
}

/** Load persisted identity; null when absent or corrupt (caller re-subscribes). */
export function loadIdentity(dataDir: string): WorkerIdentity | null {
  let raw: string;
  try {
    raw = readFileSync(identityFilePath(dataDir), 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.workerId !== 'string' || !record.workerId) {
    return null;
  }
  return {
    workerId: record.workerId,
    workerKey:
      typeof record.workerKey === 'string' && record.workerKey
        ? record.workerKey
        : null,
    name: typeof record.name === 'string' ? record.name : 'worker',
  };
}

/** Persist identity with owner-only permissions (holds the bearer key). */
export function saveIdentity(dataDir: string, identity: WorkerIdentity): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(identityFilePath(dataDir), `${JSON.stringify(identity, null, 2)}\n`, {
    mode: 0o600,
  });
}
