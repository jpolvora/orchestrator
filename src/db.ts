import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repoUrl TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  specMarkdown TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog'
    CHECK (status IN ('backlog', 'ready', 'dispatched', 'running', 'done', 'failed', 'cancelled')),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied')),
  keyHash TEXT,
  capabilities TEXT NOT NULL DEFAULT '[]',
  slotsTotal INTEGER NOT NULL DEFAULT 2,
  slotsBusy INTEGER NOT NULL DEFAULT 0,
  slotsAvailable INTEGER NOT NULL DEFAULT 2,
  orchestratorUrl TEXT,
  lastHeartbeat TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  approvedAt TEXT
);

CREATE TABLE IF NOT EXISTS dispatches (
  id TEXT PRIMARY KEY,
  taskId TEXT NOT NULL REFERENCES tasks(id),
  workerId TEXT REFERENCES workers(id),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled')),
  agentType TEXT NOT NULL DEFAULT 'opencode',
  agentTemplate TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  claimedAt TEXT,
  finishedAt TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  dispatchId TEXT NOT NULL REFERENCES dispatches(id),
  taskId TEXT NOT NULL REFERENCES tasks(id),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled')),
  evidenceJson TEXT,
  exitCode INTEGER,
  startedAt TEXT NOT NULL,
  finishedAt TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_logs (
  id TEXT PRIMARY KEY,
  runId TEXT NOT NULL REFERENCES runs(id),
  chunk TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  dispatchId TEXT NOT NULL REFERENCES dispatches(id),
  runId TEXT NOT NULL REFERENCES runs(id),
  taskId TEXT NOT NULL REFERENCES tasks(id),
  status TEXT NOT NULL
    CHECK (status IN ('success', 'partial', 'failed', 'blocked')),
  summary TEXT NOT NULL,
  filesChangedJson TEXT NOT NULL DEFAULT '[]',
  testsJson TEXT NOT NULL DEFAULT '[]',
  blockersJson TEXT NOT NULL DEFAULT '[]',
  nextStepsJson TEXT NOT NULL DEFAULT '[]',
  artifactsJson TEXT NOT NULL DEFAULT '[]',
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_projectId ON tasks(projectId);
CREATE INDEX IF NOT EXISTS idx_dispatches_status_createdAt ON dispatches(status, createdAt);
CREATE INDEX IF NOT EXISTS idx_runs_dispatchId ON runs(dispatchId);
CREATE INDEX IF NOT EXISTS idx_run_logs_runId_createdAt ON run_logs(runId, createdAt);
CREATE INDEX IF NOT EXISTS idx_handoffs_taskId_createdAt ON handoffs(taskId, createdAt);
CREATE INDEX IF NOT EXISTS idx_handoffs_dispatchId ON handoffs(dispatchId);
`;

/**
 * Open (creating when missing) the orchestrator SQLite database.
 * Foreign-key enforcement and WAL are enabled per connection.
 */
export function openDatabase(filename: string): Database.Database {
  if (filename !== ':memory:') {
    mkdirSync(dirname(filename), { recursive: true });
  }
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  ensureHandoffColumns(db);
  return db;
}

/**
 * Lightweight migration for databases created before 00005:
 * adds `tasks.originHandoffId` when the column is missing.
 */
function ensureHandoffColumns(db: Database.Database): void {
  const columns = db
    .prepare('PRAGMA table_info(tasks)')
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'originHandoffId')) {
    db.exec('ALTER TABLE tasks ADD COLUMN originHandoffId TEXT REFERENCES handoffs(id)');
  }
}
