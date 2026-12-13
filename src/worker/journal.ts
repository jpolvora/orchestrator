import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const JOB_HISTORY_FILENAME = 'job-history.jsonl';
export const MAX_JOURNAL_RECORDS = 200;
export const MAX_PROMPT_CHARS = 256_000;
export const MAX_LOG_TAIL_CHARS = 4_000;

export type JobOutcomeStatus = 'succeeded' | 'failed' | 'cancelled';

export interface JobRecordDelivery {
  branch: string | null;
  pushed: boolean;
}

/** One terminal job outcome as persisted in the local journal (00011 AC9). */
export interface JobJournalRecord {
  runId: string;
  dispatchId: string;
  taskId: string;
  taskTitle: string;
  projectId: string;
  projectName: string;
  agentType: string;
  status: JobOutcomeStatus;
  exitCode: number;
  summary: string;
  filesChanged: string[];
  prompt: string;
  logTail: string;
  delivery: JobRecordDelivery;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  error?: string;
}

/** Input accepted by append: same shape, capped fields normalized on write. */
export type JobRecordInput = JobJournalRecord;

export type JobRecord = JobJournalRecord;

export interface JobJournal {
  append(record: JobRecordInput): void;
  /** Newest-first records, capped at `limit` (default 50, max 200). */
  list(limit?: number): JobJournalRecord[];
  get(runId: string): JobJournalRecord | null;
  getByRunId(runId: string): JobJournalRecord | null;
}

function capTail(value: string, max: number): string {
  return value.length <= max ? value : value.slice(value.length - max);
}

function normalizeRecord(record: JobRecordInput): JobJournalRecord {
  const startedMs = Date.parse(record.startedAt);
  const finishedMs = Date.parse(record.finishedAt);
  const computedDuration =
    Number.isFinite(startedMs) && Number.isFinite(finishedMs)
      ? Math.max(finishedMs - startedMs, 0)
      : 0;
  const durationMs =
    typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
      ? Math.max(record.durationMs, 0)
      : computedDuration;
  const normalized: JobJournalRecord = {
    runId: record.runId,
    dispatchId: record.dispatchId,
    taskId: record.taskId,
    taskTitle: record.taskTitle ?? '',
    projectId: record.projectId,
    projectName: record.projectName ?? '',
    agentType: record.agentType,
    status: record.status,
    exitCode:
      typeof record.exitCode === 'number' && Number.isFinite(record.exitCode)
        ? record.exitCode
        : 1,
    summary: record.summary ?? '',
    filesChanged: Array.isArray(record.filesChanged) ? [...record.filesChanged] : [],
    prompt: capTail(record.prompt ?? '', MAX_PROMPT_CHARS),
    logTail: capTail(record.logTail ?? '', MAX_LOG_TAIL_CHARS),
    delivery: {
      branch: record.delivery?.branch ?? null,
      pushed: record.delivery?.pushed === true,
    },
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs,
  };
  if (record.error) {
    normalized.error = record.error;
  }
  return normalized;
}

function isRecord(value: unknown): value is JobJournalRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['runId'] === 'string' &&
    typeof candidate['dispatchId'] === 'string' &&
    typeof candidate['taskId'] === 'string' &&
    typeof candidate['status'] === 'string'
  );
}

/**
 * Append-only JSONL journal at `{dataDir}/job-history.jsonl` (mode 0600),
 * retention-capped to the most recent 200 records. Reads skip corrupt
 * lines; a missing file reads as empty history. Append failures throw so
 * the caller (the daemon loop) can log and swallow them (best-effort).
 */
export class FileJobJournal implements JobJournal {
  readonly filePath: string;

  constructor(dataDirOrFilePath: string) {
    this.filePath = dataDirOrFilePath.endsWith('.jsonl')
      ? dataDirOrFilePath
      : join(dataDirOrFilePath, JOB_HISTORY_FILENAME);
  }

  append(record: JobRecordInput): void {
    const normalized = normalizeRecord(record);
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const existing = this.readAllChronological();
    appendFileSync(this.filePath, `${JSON.stringify(normalized)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Mode is best-effort on filesystems that ignore chmod.
    }
    if (existing.length + 1 > MAX_JOURNAL_RECORDS) {
      const kept = [...existing.slice(-(MAX_JOURNAL_RECORDS - 1)), normalized];
      const tmpPath = `${this.filePath}.tmp-${process.pid}`;
      writeFileSync(
        tmpPath,
        kept.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(tmpPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Best-effort, as above.
      }
    }
  }

  /** All valid records in append (chronological) order. */
  readAll(): JobJournalRecord[] {
    return this.readAllChronological();
  }

  list(limit = 50): JobJournalRecord[] {
    const capped =
      Number.isFinite(limit) && limit > 0
        ? Math.floor(Math.min(limit, MAX_JOURNAL_RECORDS))
        : 50;
    return this.readAllChronological().reverse().slice(0, capped);
  }

  get(runId: string): JobJournalRecord | null {
    const all = this.readAllChronological();
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (all[index]?.runId === runId) {
        return all[index] ?? null;
      }
    }
    return null;
  }

  getByRunId(runId: string): JobJournalRecord | null {
    return this.get(runId);
  }

  private readAllChronological(): JobJournalRecord[] {
    let raw: string;
    try {
      if (!existsSync(this.filePath)) {
        return [];
      }
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return [];
    }
    const records: JobJournalRecord[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          records.push(parsed);
        }
      } catch {
        // Skip corrupt lines; valid records around them still read back.
      }
    }
    return records;
  }
}

export function createFileJobJournal(dataDir: string): FileJobJournal {
  return new FileJobJournal(dataDir);
}

/** Append one normalized record to the journal for a data dir (or a journal). */
export function appendJobRecord(
  target: string | JobJournal,
  record: JobRecordInput,
): void {
  const journal = typeof target === 'string' ? new FileJobJournal(target) : target;
  journal.append(record);
}

/** Convenience: journal rooted at a worker data dir. */
export function jobJournalForDataDir(dataDir: string): FileJobJournal {
  return new FileJobJournal(dataDir);
}
