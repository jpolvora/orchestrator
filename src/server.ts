import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type Database from 'better-sqlite3';
import { createEventHub, type EventHub } from './events.js';
import type {
  Dispatch,
  Evidence,
  Project,
  Run,
  Task,
  WorkerRecord,
} from './types.js';

const MAX_BODY_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface OrchestratorServer {
  httpServer: Server;
  hub: EventHub;
}

export function createOrchestratorServer(
  db: Database.Database,
): OrchestratorServer {
  const httpServer = createServer();
  const hub = createEventHub(httpServer);
  httpServer.on('request', (req, res) => {
    void handleRequest(db, hub, req, res);
  });
  return { httpServer, hub };
}

async function handleRequest(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    await route(db, hub, req, res);
  } catch (error) {
    if (error instanceof HttpError) {
      json(res, error.status, {
        error: error.code,
        message: error.message,
        ...error.details,
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'request_failed',
        method: req.method,
        url: req.url,
        message,
      }),
    );
    json(res, 500, { error: 'internal_error', message: 'Internal server error' });
  }
}

async function route(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  const method = req.method ?? 'GET';

  if (method === 'GET' && path === '/api/v1/health') {
    json(res, 200, { status: 'ok', wsEventCounts: hub.counts });
    return;
  }
  if (method === 'POST' && path === '/api/v1/projects') {
    await createProject(db, req, res);
    return;
  }
  const projectTasks = /^\/api\/v1\/projects\/([^/]+)\/tasks$/.exec(path);
  if (method === 'POST' && projectTasks) {
    await createTask(db, req, res, decodeURIComponent(projectTasks[1]!));
    return;
  }
  const taskDispatch = /^\/api\/v1\/tasks\/([^/]+)\/dispatch$/.exec(path);
  if (method === 'POST' && taskDispatch) {
    await dispatchTask(db, hub, req, res, decodeURIComponent(taskDispatch[1]!));
    return;
  }
  if (method === 'GET' && path === '/api/v1/dispatches/next') {
    nextDispatch(db, res, url.searchParams.get('capabilities'));
    return;
  }
  const claim = /^\/api\/v1\/dispatches\/([^/]+)\/claim$/.exec(path);
  if (method === 'POST' && claim) {
    await claimDispatch(db, req, res, decodeURIComponent(claim[1]!));
    return;
  }
  const finish = /^\/api\/v1\/dispatches\/([^/]+)\/finish$/.exec(path);
  if (method === 'POST' && finish) {
    await finishDispatch(db, req, res, decodeURIComponent(finish[1]!));
    return;
  }

  json(res, 404, { error: 'not_found', message: 'Route not found' });
}

async function createProject(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  const name = requireString(body, 'name');
  const repoUrl = optionalString(body, 'repoUrl');
  const id = randomUUID();
  const ts = now();
  db.prepare(
    'INSERT INTO projects (id, name, repoUrl, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
  ).run(id, name, repoUrl, ts, ts);
  const project: Project = {
    id,
    name,
    repoUrl,
    createdAt: ts,
    updatedAt: ts,
  };
  json(res, 201, project);
}

async function createTask(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
  projectId: string,
): Promise<void> {
  if (!getProject(db, projectId)) {
    throw new HttpError(404, 'project_not_found', `Project ${projectId} not found`);
  }
  const body = await readJsonBody(req);
  const title = requireString(body, 'title');
  const specMarkdown = optionalString(body, 'specMarkdown') ?? '';
  const id = randomUUID();
  const ts = now();
  db.prepare(
    `INSERT INTO tasks (id, projectId, title, specMarkdown, status, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'backlog', ?, ?)`,
  ).run(id, projectId, title, specMarkdown, ts, ts);
  const task: Task = {
    id,
    projectId,
    title,
    specMarkdown,
    status: 'backlog',
    createdAt: ts,
    updatedAt: ts,
  };
  json(res, 201, task);
}

async function dispatchTask(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  taskId: string,
): Promise<void> {
  if (!getTask(db, taskId)) {
    throw new HttpError(404, 'task_not_found', `Task ${taskId} not found`);
  }
  const body = await readJsonBody(req);
  const agentType = optionalString(body, 'agentType') ?? 'opencode';
  const agentTemplate = optionalString(body, 'agentTemplate');
  const id = randomUUID();
  const ts = now();
  const dispatch: Dispatch = {
    id,
    taskId,
    workerId: null,
    status: 'queued',
    agentType,
    agentTemplate,
    createdAt: ts,
    updatedAt: ts,
    claimedAt: null,
    finishedAt: null,
  };
  db.transaction(() => {
    db.prepare(
      `INSERT INTO dispatches
         (id, taskId, workerId, status, agentType, agentTemplate, createdAt, updatedAt)
       VALUES (?, ?, NULL, 'queued', ?, ?, ?, ?)`,
    ).run(id, taskId, agentType, agentTemplate, ts, ts);
    db.prepare(
      'UPDATE tasks SET status = ?, updatedAt = ? WHERE id = ?',
    ).run('dispatched', ts, taskId);
  })();
  hub.broadcast('dispatch:created', dispatch);
  json(res, 201, dispatch);
}

function nextDispatch(
  db: Database.Database,
  res: ServerResponse,
  capabilitiesParam: string | null,
): void {
  const capabilities = (capabilitiesParam ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  let dispatch: Dispatch | undefined;
  if (capabilities.length === 0) {
    dispatch = db
      .prepare(
        `SELECT * FROM dispatches
         WHERE status = 'queued'
         ORDER BY createdAt ASC, rowid ASC
         LIMIT 1`,
      )
      .get() as Dispatch | undefined;
  } else {
    const placeholders = capabilities.map(() => '?').join(', ');
    dispatch = db
      .prepare(
        `SELECT * FROM dispatches
         WHERE status = 'queued' AND agentType IN (${placeholders})
         ORDER BY createdAt ASC, rowid ASC
         LIMIT 1`,
      )
      .get(...capabilities) as Dispatch | undefined;
  }

  if (!dispatch) {
    res.writeHead(204).end();
    return;
  }
  json(res, 200, { ...dispatch, task: getTask(db, dispatch.taskId) });
}

async function claimDispatch(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
  dispatchId: string,
): Promise<void> {
  const body = await readJsonBody(req);
  const workerId = optionalString(body, 'workerId');
  if (workerId && !getWorker(db, workerId)) {
    throw new HttpError(400, 'worker_not_found', `Worker ${workerId} not found`);
  }

  const ts = now();
  const claimed = db.transaction((): { dispatch: Dispatch; run: Run } | null => {
    const result = db
      .prepare(
        `UPDATE dispatches
         SET status = 'claimed', workerId = COALESCE(?, workerId), claimedAt = ?, updatedAt = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(workerId, ts, ts, dispatchId);
    if (result.changes === 0) {
      return null;
    }
    const dispatch = getDispatch(db, dispatchId);
    if (!dispatch) {
      throw new HttpError(404, 'dispatch_not_found', `Dispatch ${dispatchId} not found`);
    }
    const runId = randomUUID();
    db.prepare(
      `INSERT INTO runs
         (id, dispatchId, taskId, status, startedAt, createdAt, updatedAt)
       VALUES (?, ?, ?, 'running', ?, ?, ?)`,
    ).run(runId, dispatchId, dispatch.taskId, ts, ts, ts);
    db.prepare(
      'UPDATE tasks SET status = ?, updatedAt = ? WHERE id = ?',
    ).run('running', ts, dispatch.taskId);
    return { dispatch, run: getRun(db, runId)! };
  })();

  if (!claimed) {
    const existing = getDispatch(db, dispatchId);
    if (!existing) {
      throw new HttpError(404, 'dispatch_not_found', `Dispatch ${dispatchId} not found`);
    }
    throw new HttpError(
      409,
      'claim_conflict',
      `Dispatch ${dispatchId} is already ${existing.status}`,
      { dispatchId, status: existing.status },
    );
  }
  json(res, 200, {
    dispatch: claimed.dispatch,
    run: claimed.run,
    task: getTask(db, claimed.dispatch.taskId),
  });
}

async function finishDispatch(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
  dispatchId: string,
): Promise<void> {
  const body = await readJsonBody(req);
  const validation = validateEvidence(body);
  if (!validation.evidence) {
    throw new HttpError(
      422,
      'invalid_evidence',
      'Evidence schema validation failed',
      { errors: validation.errors },
    );
  }
  const evidence = validation.evidence;

  const existing = getDispatch(db, dispatchId);
  if (!existing) {
    throw new HttpError(404, 'dispatch_not_found', `Dispatch ${dispatchId} not found`);
  }
  if (existing.status === 'queued') {
    throw new HttpError(
      409,
      'dispatch_not_claimed',
      `Dispatch ${dispatchId} has not been claimed`,
      { dispatchId, status: existing.status },
    );
  }
  if (existing.status === 'succeeded' || existing.status === 'failed') {
    throw new HttpError(
      409,
      'dispatch_already_finished',
      `Dispatch ${dispatchId} is already ${existing.status}`,
      { dispatchId, status: existing.status },
    );
  }

  const succeeded = evidence.exitCode === 0;
  const dispatchStatus = succeeded ? 'succeeded' : 'failed';
  const taskStatus = succeeded ? 'done' : 'failed';
  const ts = now();

  const run = db.transaction((): Run => {
    db.prepare(
      'UPDATE dispatches SET status = ?, finishedAt = ?, updatedAt = ? WHERE id = ?',
    ).run(dispatchStatus, ts, ts, dispatchId);
    let current = db
      .prepare(
        `SELECT * FROM runs WHERE dispatchId = ?
         ORDER BY createdAt ASC, rowid ASC LIMIT 1`,
      )
      .get(dispatchId) as Run | undefined;
    if (current) {
      db.prepare(
        `UPDATE runs
         SET status = ?, evidenceJson = ?, exitCode = ?, finishedAt = ?, updatedAt = ?
         WHERE id = ?`,
      ).run(
        dispatchStatus,
        JSON.stringify(evidence),
        evidence.exitCode,
        ts,
        ts,
        current.id,
      );
      current = getRun(db, current.id)!;
    } else {
      const runId = randomUUID();
      db.prepare(
        `INSERT INTO runs
           (id, dispatchId, taskId, status, evidenceJson, exitCode, startedAt, finishedAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        runId,
        dispatchId,
        existing.taskId,
        dispatchStatus,
        JSON.stringify(evidence),
        evidence.exitCode,
        ts,
        ts,
        ts,
        ts,
      );
      current = getRun(db, runId)!;
    }
    db.prepare(
      'UPDATE tasks SET status = ?, updatedAt = ? WHERE id = ?',
    ).run(taskStatus, ts, existing.taskId);
    return current;
  })();

  json(res, 200, {
    dispatch: getDispatch(db, dispatchId),
    task: getTask(db, existing.taskId),
    run: serializeRun(run),
  });
}

function validateEvidence(input: Record<string, unknown>): {
  evidence?: Evidence;
  errors: string[];
} {
  const errors: string[] = [];
  const { summary, filesChanged, exitCode } = input;
  if (typeof summary !== 'string') {
    errors.push('summary must be a string');
  }
  if (
    !Array.isArray(filesChanged) ||
    filesChanged.some((entry) => typeof entry !== 'string')
  ) {
    errors.push('filesChanged must be an array of strings');
  }
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode)) {
    errors.push('exitCode must be an integer');
  }
  if (errors.length > 0) {
    return { errors };
  }
  return {
    evidence: {
      summary: summary as string,
      filesChanged: filesChanged as string[],
      exitCode: exitCode as number,
    },
    errors,
  };
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'payload_too_large', 'Request body exceeds 1MB');
    }
    chunks.push(buffer);
  }
  if (size === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_body', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(
      400,
      'validation_failed',
      `"${field}" must be a non-empty string`,
    );
  }
  return value.trim();
}

function optionalString(
  body: Record<string, unknown>,
  field: string,
): string | null {
  const value = body[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'validation_failed', `"${field}" must be a string`);
  }
  return value;
}

function serializeRun(
  run: Run,
): Omit<Run, 'evidenceJson'> & { evidence: Evidence | null } {
  const { evidenceJson, ...rest } = run;
  let evidence: Evidence | null = null;
  if (evidenceJson) {
    try {
      evidence = JSON.parse(evidenceJson) as Evidence;
    } catch {
      evidence = null;
    }
  }
  return { ...rest, evidence };
}

function now(): string {
  return new Date().toISOString();
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(payload);
}

function getProject(db: Database.Database, id: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
    | Project
    | undefined;
}

function getTask(db: Database.Database, id: string): Task | undefined {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
    | Task
    | undefined;
}

function getWorker(
  db: Database.Database,
  id: string,
): WorkerRecord | undefined {
  return db.prepare('SELECT * FROM workers WHERE id = ?').get(id) as
    | WorkerRecord
    | undefined;
}

function getDispatch(
  db: Database.Database,
  id: string,
): Dispatch | undefined {
  return db.prepare('SELECT * FROM dispatches WHERE id = ?').get(id) as
    | Dispatch
    | undefined;
}

function getRun(db: Database.Database, id: string): Run | undefined {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as
    | Run
    | undefined;
}
