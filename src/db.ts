import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repoUrl TEXT,
  branch TEXT,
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
  originHandoffId TEXT REFERENCES handoffs(id),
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

CREATE TABLE IF NOT EXISTS worker_projects (
  workerId TEXT NOT NULL REFERENCES workers(id),
  projectId TEXT NOT NULL REFERENCES projects(id),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'preparing', 'ready', 'failed')),
  headSha TEXT,
  error TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  PRIMARY KEY (workerId, projectId)
);

CREATE TABLE IF NOT EXISTS project_workspaces (
  projectId TEXT PRIMARY KEY REFERENCES projects(id),
  status TEXT NOT NULL DEFAULT 'absent'
    CHECK (status IN ('absent', 'syncing', 'ready', 'failed')),
  headSha TEXT,
  branch TEXT,
  deliveryBranch TEXT,
  error TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worker_projects_workerId ON worker_projects(workerId);
CREATE INDEX IF NOT EXISTS idx_tasks_projectId ON tasks(projectId);
CREATE INDEX IF NOT EXISTS idx_dispatches_status_createdAt ON dispatches(status, createdAt);
CREATE INDEX IF NOT EXISTS idx_runs_dispatchId ON runs(dispatchId);
CREATE INDEX IF NOT EXISTS idx_run_logs_runId_createdAt ON run_logs(runId, createdAt);
CREATE INDEX IF NOT EXISTS idx_handoffs_taskId_createdAt ON handoffs(taskId, createdAt);
CREATE INDEX IF NOT EXISTS idx_handoffs_dispatchId ON handoffs(dispatchId);

CREATE TABLE IF NOT EXISTS spec_drafts (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES projects(id),
  rawIdea TEXT NOT NULL,
  title TEXT,
  generatedSpec TEXT,
  questions TEXT NOT NULL DEFAULT '[]',
  answers TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'generating'
    CHECK (status IN ('generating', 'needs_answers', 'ready', 'failed', 'accepted')),
  agentType TEXT NOT NULL DEFAULT 'opencode',
  model TEXT,
  rounds INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  acceptedTaskId TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spec_drafts_projectId_createdAt ON spec_drafts(projectId, createdAt);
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
  return db;
}
