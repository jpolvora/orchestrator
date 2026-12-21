import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type Database from 'better-sqlite3';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAuth,
  generateWorkerKey,
  hashWorkerKey,
  type AuthService,
} from './auth.js';
import {
  createCoordinatorRunner,
  resolveCoordinatorConfig,
  runCoordinator,
  type CoordinatorConfig,
} from './coordinator.js';
import {
  buildSpecDrafterPrompt,
  createSpecDrafterRunner,
  ensureOriginalIdea,
  parseSpecDraftEnvelope,
  resolveSpecDrafterConfig,
  runSpecDrafter,
  type SpecDrafterConfig,
} from './spec-drafter.js';
import { createEventHub, type EventHub } from './events.js';
import { isValidBranch } from './git.js';
import type { AgentRunner } from './worker/agent-runner.js';
import type {
  AgentDescriptor,
  DeliveryInfo,
  Dispatch,
  Evidence,
  FollowUpContext,
  Handoff,
  HandoffStatus,
  HandoffTestEntry,
  Project,
  ProjectSummary,
  ProjectWorkspace,
  SpecDraft,
  SpecDraftQuestion,
  SpecDraftAnswer,
  Run,
  RunLog,
  Task,
  WorkerProjectAssignment,
  WorkerProjectStatus,
  WorkerRecord,
} from './types.js';
import {
  OrchestratorWorkspaces,
  resolveWorkspaceDir,
} from './workspace.js';

export { resolveWorkspaceDir };

const MAX_BODY_BYTES = 1024 * 1024;

/** Static dashboard files live in `<repo>/web` next to `<repo>/dist`. */
const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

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
  /** Tracking-workspace manager; await `whenIdle()` before closing the DB. */
  workspaces: OrchestratorWorkspaces;
}

export interface OrchestratorOptions {
  /** Maintainer password from `ORCHESTRATOR_ADMIN_PASSWORD`; auth is disabled when omitted. */
  adminPassword?: string;
  sessionTtlMs?: number;
  /**
   * Coordinator agent config (00005 AC9). When omitted, `COORDINATOR_*` env
   * applies; the coordinator stays disabled unless explicitly enabled.
   */
  coordinator?: CoordinatorConfig | null;
  /** Override the coordinator runner (tests/stubs). Defaults to the adapter registry. */
  createCoordinatorRunner?: (
    agentType: string,
    model: string | null,
  ) => AgentRunner;
  /**
   * Orchestrator tracking-workspace root (`ORCH_WORKSPACE_DIR`, 00007 AC14).
   * Defaults beside the SQLite DB (tmpdir for `:memory:` databases).
   */
  workspaceDir?: string;
  /**
   * Spec drafter config (00009). When omitted, `SPEC_DRAFT_*` env applies.
   */
  specDrafter?: SpecDrafterConfig | null;
  /** Override the spec drafter runner (tests/stubs). */
  createSpecDrafterRunner?: (
    agentType: string,
    model: string | null,
  ) => AgentRunner;
}

export function createOrchestratorServer(
  db: Database.Database,
  options: OrchestratorOptions = {},
): OrchestratorServer {
  const auth = createAuth(options);
  const workspaces = new OrchestratorWorkspaces(
    db,
    resolveWorkspaceDir(db, options.workspaceDir),
  );
  const httpServer = createServer();
  const hub = createEventHub(httpServer, {
    authorize: auth.enabled ? (req) => auth.isWsAuthorized(db, req) : undefined,
  });
  httpServer.on('request', (req, res) => {
    void handleRequest(db, hub, auth, options, workspaces, req, res);
  });
  return { httpServer, hub, workspaces };
}

async function handleRequest(
  db: Database.Database,
  hub: EventHub,
  auth: AuthService,
  options: OrchestratorOptions,
  workspaces: OrchestratorWorkspaces,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    await route(db, hub, auth, options, workspaces, req, res);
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
  auth: AuthService,
  options: OrchestratorOptions,
  workspaces: OrchestratorWorkspaces,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  const method = req.method ?? 'GET';

  if (method === 'GET' && path === '/api/v1/health') {
    json(res, 200, {
      status: 'ok',
      authEnabled: auth.enabled,
      wsEventCounts: hub.counts,
    });
    return;
  }
  if (method === 'POST' && path === '/api/v1/auth/login') {
    await login(auth, req, res);
    return;
  }
  if (method === 'POST' && path === '/api/v1/auth/logout') {
    auth.logout(req);
    res.setHeader('set-cookie', auth.clearedSessionCookie());
    json(res, 200, { authenticated: false });
    return;
  }
  if (method === 'GET' && path === '/api/v1/auth/session') {
    requireMaintainer(auth, req);
    json(res, 200, { authenticated: true, authEnabled: auth.enabled });
    return;
  }
  if (method === 'POST' && path === '/api/v1/workers/subscribe') {
    await subscribeWorker(db, req, res);
    return;
  }
  if (method === 'POST' && path === '/api/v1/workers/heartbeat') {
    const worker = requireWorker(auth, db, req);
    await heartbeatWorker(db, hub, req, res, worker);
    return;
  }
  if (method === 'GET' && path === '/api/v1/workers/me/project-assignments') {
    const worker = requireWorker(auth, db, req);
    listMyProjectAssignments(db, res, worker);
    return;
  }
  const myAssignmentStatus =
    /^\/api\/v1\/workers\/me\/project-assignments\/([^/]+)\/status$/.exec(path);
  if (method === 'POST' && myAssignmentStatus) {
    const worker = requireWorker(auth, db, req);
    await reportMyProjectStatus(
      db,
      req,
      res,
      decodeURIComponent(myAssignmentStatus[1]!),
      worker,
    );
    return;
  }
  const approve = /^\/api\/v1\/workers\/([^/]+)\/approve$/.exec(path);
  if (method === 'POST' && approve) {
    requireMaintainer(auth, req);
    approveWorker(db, res, decodeURIComponent(approve[1]!));
    return;
  }
  const deny = /^\/api\/v1\/workers\/([^/]+)\/deny$/.exec(path);
  if (method === 'POST' && deny) {
    requireMaintainer(auth, req);
    denyWorker(db, res, decodeURIComponent(deny[1]!));
    return;
  }
  if (method === 'POST' && path === '/api/v1/projects') {
    requireMaintainer(auth, req);
    await createProject(db, req, res);
    return;
  }
  const projectPrepare = /^\/api\/v1\/projects\/([^/]+)\/prepare$/.exec(path);
  if (method === 'POST' && projectPrepare) {
    requireMaintainer(auth, req);
    await prepareProject(
      db,
      hub,
      workspaces,
      req,
      res,
      decodeURIComponent(projectPrepare[1]!),
    );
    return;
  }
  const projectAssignments =
    /^\/api\/v1\/projects\/([^/]+)\/assignments$/.exec(path);
  if (method === 'GET' && projectAssignments) {
    requireMaintainer(auth, req);
    listProjectAssignments(
      db,
      res,
      decodeURIComponent(projectAssignments[1]!),
    );
    return;
  }
  const projectWorkspace =
    /^\/api\/v1\/projects\/([^/]+)\/workspace$/.exec(path);
  if (method === 'GET' && projectWorkspace) {
    requireMaintainer(auth, req);
    getProjectWorkspace(
      db,
      workspaces,
      res,
      decodeURIComponent(projectWorkspace[1]!),
    );
    return;
  }
  const projectWorkspacePull =
    /^\/api\/v1\/projects\/([^/]+)\/workspace\/pull$/.exec(path);
  if (method === 'POST' && projectWorkspacePull) {
    requireMaintainer(auth, req);
    await pullProjectWorkspace(
      db,
      workspaces,
      req,
      res,
      decodeURIComponent(projectWorkspacePull[1]!),
    );
    return;
  }
  const projectTasks = /^\/api\/v1\/projects\/([^/]+)\/tasks$/.exec(path);
  if (method === 'POST' && projectTasks) {
    requireMaintainer(auth, req);
    await createTask(db, req, res, decodeURIComponent(projectTasks[1]!));
    return;
  }
  const projectSpecDrafts = /^\/api\/v1\/projects\/([^/]+)\/spec-drafts$/.exec(path);
  if (method === 'POST' && projectSpecDrafts) {
    requireMaintainer(auth, req);
    await createSpecDraft(db, hub, req, res, decodeURIComponent(projectSpecDrafts[1]!), options);
    return;
  }
  const taskDispatch = /^\/api\/v1\/tasks\/([^/]+)\/dispatch$/.exec(path);
  if (method === 'POST' && taskDispatch) {
    requireMaintainer(auth, req);
    await dispatchTask(db, hub, req, res, decodeURIComponent(taskDispatch[1]!));
    return;
  }
  if (method === 'GET' && path === '/api/v1/dispatches/next') {
    const worker = requireWorker(auth, db, req);
    nextDispatch(db, res, url.searchParams.get('capabilities'), worker);
    return;
  }
  const claim = /^\/api\/v1\/dispatches\/([^/]+)\/claim$/.exec(path);
  if (method === 'POST' && claim) {
    const worker = requireWorker(auth, db, req);
    await claimDispatch(
      db,
      hub,
      req,
      res,
      decodeURIComponent(claim[1]!),
      worker,
    );
    return;
  }
  const cancel = /^\/api\/v1\/dispatches\/([^/]+)\/cancel$/.exec(path);
  if (method === 'POST' && cancel) {
    requireMaintainer(auth, req);
    cancelDispatch(db, hub, res, decodeURIComponent(cancel[1]!));
    return;
  }
  const finish = /^\/api\/v1\/dispatches\/([^/]+)\/finish$/.exec(path);
  if (method === 'POST' && finish) {
    const worker = requireWorker(auth, db, req);
    await finishDispatch(
      db,
      hub,
      req,
      res,
      decodeURIComponent(finish[1]!),
      worker,
      options,
      workspaces,
    );
    return;
  }
  const runLogs = /^\/api\/v1\/runs\/([^/]+)\/logs$/.exec(path);
  if (method === 'POST' && runLogs) {
    const worker = requireWorker(auth, db, req);
    await appendRunLog(
      db,
      hub,
      req,
      res,
      decodeURIComponent(runLogs[1]!),
      worker,
    );
    return;
  }
  if (method === 'GET' && runLogs) {
    const actor = requireMaintainerOrWorker(auth, db, req);
    getRunLogs(db, res, decodeURIComponent(runLogs[1]!), actor);
    return;
  }

  if (method === 'GET' && path === '/api/v1/projects') {
    requireMaintainer(auth, req);
    json(
      res,
      200,
      db
        .prepare('SELECT * FROM projects ORDER BY createdAt ASC, rowid ASC')
        .all(),
    );
    return;
  }
  if (method === 'GET' && path === '/api/v1/workers') {
    requireMaintainer(auth, req);
    const workers = db
      .prepare('SELECT * FROM workers ORDER BY createdAt ASC, rowid ASC')
      .all() as WorkerRecord[];
    json(
      res,
      200,
      workers.map((worker) => workerView(worker)),
    );
    return;
  }
  if (method === 'GET' && path === '/api/v1/dispatches') {
    requireMaintainer(auth, req);
    json(
      res,
      200,
      db
        .prepare('SELECT * FROM dispatches ORDER BY createdAt ASC, rowid ASC')
        .all(),
    );
    return;
  }

  const projectById = /^\/api\/v1\/projects\/([^/]+)$/.exec(path);
  if (method === 'GET' && projectById) {
    requireMaintainer(auth, req);
    getProjectById(db, res, decodeURIComponent(projectById[1]!));
    return;
  }
  const projectTasksList = /^\/api\/v1\/projects\/([^/]+)\/tasks$/.exec(path);
  if (method === 'GET' && projectTasksList) {
    requireMaintainer(auth, req);
    listProjectTasks(db, res, decodeURIComponent(projectTasksList[1]!));
    return;
  }
  if (method === 'GET' && projectSpecDrafts) {
    requireMaintainer(auth, req);
    listProjectSpecDrafts(db, res, decodeURIComponent(projectSpecDrafts[1]!));
    return;
  }
  const taskById = /^\/api\/v1\/tasks\/([^/]+)$/.exec(path);
  if (method === 'GET' && taskById) {
    requireMaintainer(auth, req);
    getTaskById(db, res, decodeURIComponent(taskById[1]!));
    return;
  }
  if (method === 'PATCH' && taskById) {
    requireMaintainer(auth, req);
    await updateTask(db, req, res, decodeURIComponent(taskById[1]!));
    return;
  }
  if (method === 'DELETE' && taskById) {
    requireMaintainer(auth, req);
    deleteTask(db, res, decodeURIComponent(taskById[1]!));
    return;
  }
  const specDraftById = /^\/api\/v1\/spec-drafts\/([^/]+)$/.exec(path);
  if (method === 'GET' && specDraftById) {
    requireMaintainer(auth, req);
    getSpecDraft(db, res, decodeURIComponent(specDraftById[1]!));
    return;
  }
  const specDraftAnswers = /^\/api\/v1\/spec-drafts\/([^/]+)\/answers$/.exec(path);
  if (method === 'POST' && specDraftAnswers) {
    requireMaintainer(auth, req);
    await answerSpecDraft(db, hub, req, res, decodeURIComponent(specDraftAnswers[1]!), options);
    return;
  }
  const specDraftAccept = /^\/api\/v1\/spec-drafts\/([^/]+)\/accept$/.exec(path);
  if (method === 'POST' && specDraftAccept) {
    requireMaintainer(auth, req);
    await acceptSpecDraft(db, hub, req, res, decodeURIComponent(specDraftAccept[1]!), options);
    return;
  }

  const dispatchById = /^\/api\/v1\/dispatches\/([^/]+)$/.exec(path);
  if (method === 'GET' && dispatchById) {
    requireMaintainer(auth, req);
    getDispatchById(db, res, decodeURIComponent(dispatchById[1]!));
    return;
  }
  const runByDispatch = /^\/api\/v1\/runs\/by-dispatch\/([^/]+)$/.exec(path);
  if (method === 'GET' && runByDispatch) {
    requireMaintainer(auth, req);
    getRunByDispatch(db, res, decodeURIComponent(runByDispatch[1]!));
    return;
  }
  if (method === 'GET' && path === '/api/v1/runs') {
    requireMaintainer(auth, req);
    listRuns(db, res, url.searchParams.get('limit'));
    return;
  }
  const taskHandoffs = /^\/api\/v1\/tasks\/([^/]+)\/handoffs$/.exec(path);
  if (method === 'GET' && taskHandoffs) {
    requireMaintainer(auth, req);
    listTaskHandoffs(db, res, decodeURIComponent(taskHandoffs[1]!));
    return;
  }
  const handoffChain = /^\/api\/v1\/handoffs\/([^/]+)\/chain$/.exec(path);
  if (method === 'GET' && handoffChain) {
    requireMaintainer(auth, req);
    getHandoffChain(db, res, decodeURIComponent(handoffChain[1]!));
    return;
  }
  const handoffSummarize = /^\/api\/v1\/handoffs\/([^/]+)\/summarize$/.exec(path);
  if (method === 'POST' && handoffSummarize) {
    requireMaintainer(auth, req);
    await summarizeHandoffEndpoint(
      db,
      hub,
      res,
      decodeURIComponent(handoffSummarize[1]!),
      options,
    );
    return;
  }
  const handoffFollowUp = /^\/api\/v1\/handoffs\/([^/]+)\/follow-up$/.exec(path);
  if (method === 'POST' && handoffFollowUp) {
    requireMaintainer(auth, req);
    createFollowUpEndpoint(
      db,
      hub,
      res,
      decodeURIComponent(handoffFollowUp[1]!),
    );
    return;
  }

  if (method === 'GET' && !path.startsWith('/api/')) {
    serveStatic(res, path);
    return;
  }

  json(res, 404, { error: 'not_found', message: 'Route not found' });
}

type Actor = { kind: 'maintainer' } | { kind: 'worker'; worker: WorkerRecord };

function requireMaintainer(auth: AuthService, req: IncomingMessage): void {
  if (!auth.enabled) {
    return;
  }
  if (!auth.hasSession(req)) {
    throw new HttpError(401, 'unauthenticated', 'Maintainer session required');
  }
}

function requireWorker(
  auth: AuthService,
  db: Database.Database,
  req: IncomingMessage,
): WorkerRecord | null {
  if (!auth.enabled) {
    return null;
  }
  const worker = auth.workerFromRequest(db, req);
  if (!worker) {
    throw new HttpError(401, 'unauthenticated', 'Valid worker key required');
  }
  if (worker.status !== 'approved') {
    throw new HttpError(
      403,
      'worker_not_approved',
      `Worker ${worker.id} is ${worker.status}`,
      { workerId: worker.id, status: worker.status },
    );
  }
  return worker;
}

function requireMaintainerOrWorker(
  auth: AuthService,
  db: Database.Database,
  req: IncomingMessage,
): Actor {
  if (!auth.enabled || auth.hasSession(req)) {
    return { kind: 'maintainer' };
  }
  const worker = auth.workerFromRequest(db, req);
  if (!worker || worker.status !== 'approved') {
    throw new HttpError(
      401,
      'unauthenticated',
      'Maintainer session or worker key required',
    );
  }
  return { kind: 'worker', worker };
}

async function login(
  auth: AuthService,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!auth.enabled) {
    throw new HttpError(
      400,
      'auth_disabled',
      'ORCHESTRATOR_ADMIN_PASSWORD is not configured',
    );
  }
  const body = await readJsonBody(req);
  const password = requireString(body, 'password');
  const session = auth.login(password);
  if (!session) {
    throw new HttpError(401, 'invalid_credentials', 'Invalid maintainer password');
  }
  res.setHeader('set-cookie', auth.sessionCookie(session.token));
  json(res, 200, {
    authenticated: true,
    token: session.token,
    expiresAt: session.expiresAt,
  });
}

async function subscribeWorker(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  const name = requireString(body, 'name');
  const capabilities = optionalStringArray(body, 'capabilities');
  const slotsTotal = optionalSlotCount(body.slots, 'slots', 2);
  const orchestratorUrl = optionalString(body, 'orchestratorUrl');
  const id = randomUUID();
  const ts = now();
  db.prepare(
    `INSERT INTO workers
       (id, name, status, keyHash, capabilities, slotsTotal, slotsBusy, slotsAvailable, orchestratorUrl, createdAt, updatedAt)
     VALUES (?, ?, 'pending', NULL, ?, ?, 0, ?, ?, ?, ?)`,
  ).run(
    id,
    name,
    JSON.stringify(capabilities),
    slotsTotal,
    slotsTotal,
    orchestratorUrl,
    ts,
    ts,
  );
  json(res, 201, workerView(getWorker(db, id)!));
}

function approveWorker(
  db: Database.Database,
  res: ServerResponse,
  workerId: string,
): void {
  const existing = getWorker(db, workerId);
  if (!existing) {
    throw new HttpError(404, 'worker_not_found', `Worker ${workerId} not found`);
  }
  if (existing.status !== 'pending') {
    throw new HttpError(
      409,
      'worker_not_pending',
      `Worker ${workerId} is already ${existing.status}`,
      { workerId, status: existing.status },
    );
  }
  const key = generateWorkerKey();
  const ts = now();
  const result = db
    .prepare(
      `UPDATE workers
       SET status = 'approved', keyHash = ?, approvedAt = ?, updatedAt = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(hashWorkerKey(key), ts, ts, workerId);
  if (result.changes === 0) {
    throw new HttpError(
      409,
      'worker_not_pending',
      `Worker ${workerId} is no longer pending`,
      { workerId },
    );
  }
  json(res, 200, {
    worker: workerView(getWorker(db, workerId)!),
    key,
  });
}

function denyWorker(
  db: Database.Database,
  res: ServerResponse,
  workerId: string,
): void {
  const existing = getWorker(db, workerId);
  if (!existing) {
    throw new HttpError(404, 'worker_not_found', `Worker ${workerId} not found`);
  }
  if (existing.status !== 'pending') {
    throw new HttpError(
      409,
      'worker_not_pending',
      `Worker ${workerId} is already ${existing.status}`,
      { workerId, status: existing.status },
    );
  }
  const ts = now();
  db.prepare(
    "UPDATE workers SET status = 'denied', updatedAt = ? WHERE id = ?",
  ).run(ts, workerId);
  json(res, 200, { worker: workerView(getWorker(db, workerId)!) });
}

async function heartbeatWorker(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  worker: WorkerRecord | null,
): Promise<void> {
  if (!worker) {
    throw new HttpError(
      401,
      'unauthenticated',
      'Heartbeat requires an issued worker key',
    );
  }
  const body = await readJsonBody(req);
  const slots = parseHeartbeatSlots(body.slots);
  // Capability re-advertisement (00005 AC10): workers keep their supported
  // `agentType` values current; dispatch matching reads this column.
  let capabilities: string[] | null = null;
  if (body.capabilities !== undefined) {
    capabilities = optionalStringArray(body, 'capabilities');
    if (capabilities.length === 0) {
      throw new HttpError(
        400,
        'validation_failed',
        '"capabilities" must be a non-empty array of strings',
      );
    }
  }
  const ts = now();
  db.prepare(
    `UPDATE workers
     SET lastHeartbeat = ?,
         slotsTotal = COALESCE(?, slotsTotal),
         slotsBusy = COALESCE(?, slotsBusy),
         slotsAvailable = COALESCE(?, slotsAvailable),
         capabilities = COALESCE(?, capabilities),
         updatedAt = ?
     WHERE id = ?`,
  ).run(
    ts,
    slots?.total ?? null,
    slots?.busy ?? null,
    slots?.available ?? null,
    capabilities ? JSON.stringify(capabilities) : null,
    ts,
    worker.id,
  );
  const updated = getWorker(db, worker.id)!;
  hub.broadcast('worker:heartbeat', {
    workerId: updated.id,
    name: updated.name,
    lastHeartbeat: ts,
    slotsTotal: updated.slotsTotal,
    slotsBusy: updated.slotsBusy,
    slotsAvailable: updated.slotsAvailable,
  });
  json(res, 200, workerView(updated));
}

async function createProject(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  const name = requireString(body, 'name');
  const repoUrl = optionalString(body, 'repoUrl');
  const branch = optionalString(body, 'branch')?.trim() || null;
  if (branch !== null && !isValidBranch(branch)) {
    throw new HttpError(
      400,
      'invalid_branch',
      '"branch" must be a valid branch name',
      { branch },
    );
  }
  const id = randomUUID();
  const ts = now();
  db.prepare(
    'INSERT INTO projects (id, name, repoUrl, branch, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, name, repoUrl, branch, ts, ts);
  const project: Project = {
    id,
    name,
    repoUrl,
    branch,
    createdAt: ts,
    updatedAt: ts,
  };
  json(res, 201, project);
}

async function prepareProject(
  db: Database.Database,
  hub: EventHub,
  workspaces: OrchestratorWorkspaces,
  req: IncomingMessage,
  res: ServerResponse,
  projectId: string,
): Promise<void> {
  const project = getProject(db, projectId);
  if (!project) {
    throw new HttpError(404, 'project_not_found', `Project ${projectId} not found`);
  }
  const body = await readJsonBody(req);
  const workerId = requireString(body, 'workerId');
  if (!getWorker(db, workerId)) {
    throw new HttpError(404, 'worker_not_found', `Worker ${workerId} not found`);
  }
  if (!project.repoUrl || !project.repoUrl.trim()) {
    throw new HttpError(
      422,
      'project_without_repo_url',
      `Project ${projectId} has no repoUrl to prepare`,
      { projectId },
    );
  }
  const ts = now();
  db.prepare(
    `INSERT INTO worker_projects
       (workerId, projectId, status, headSha, error, createdAt, updatedAt)
     VALUES (?, ?, 'pending', NULL, NULL, ?, ?)
     ON CONFLICT(workerId, projectId) DO UPDATE SET
       status = 'pending', headSha = NULL, error = NULL, updatedAt = excluded.updatedAt`,
  ).run(workerId, projectId, ts, ts);
  const assignment = getWorkerProjectAssignment(db, workerId, projectId)!;
  const summary = projectView(project);
  hub.broadcast('project:configure', {
    workerId,
    projectId,
    project: summary,
  });
  void workspaces.ensure(project).catch(() => {});
  json(res, 200, { ...assignment, project: summary });
}

function listProjectAssignments(
  db: Database.Database,
  res: ServerResponse,
  projectId: string,
): void {
  if (!getProject(db, projectId)) {
    throw new HttpError(404, 'project_not_found', `Project ${projectId} not found`);
  }
  const rows = db
    .prepare(
      `SELECT wp.workerId AS workerId,
              w.name AS workerName,
              w.status AS workerStatus,
              wp.projectId AS projectId,
              wp.status AS status,
              wp.headSha AS headSha,
              wp.error AS error,
              wp.createdAt AS createdAt,
              wp.updatedAt AS updatedAt
       FROM worker_projects wp
       JOIN workers w ON w.id = wp.workerId
       WHERE wp.projectId = ?
       ORDER BY wp.createdAt ASC, wp.rowid ASC`,
    )
    .all(projectId);
  json(res, 200, rows);
}

function getProjectWorkspace(
  db: Database.Database,
  workspaces: OrchestratorWorkspaces,
  res: ServerResponse,
  projectId: string,
): void {
  const project = getProject(db, projectId);
  if (!project) {
    throw new HttpError(404, 'project_not_found', `Project ${projectId} not found`);
  }
  const row = workspaces.get(projectId);
  if (row) {
    json(res, 200, row);
    return;
  }
  const absent: ProjectWorkspace = {
    projectId,
    status: 'absent',
    headSha: null,
    branch: project.branch ?? null,
    deliveryBranch: null,
    error: null,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
  json(res, 200, absent);
}

async function pullProjectWorkspace(
  db: Database.Database,
  workspaces: OrchestratorWorkspaces,
  req: IncomingMessage,
  res: ServerResponse,
  projectId: string,
): Promise<void> {
  const project = getProject(db, projectId);
  if (!project) {
    throw new HttpError(404, 'project_not_found', `Project ${projectId} not found`);
  }
  const body = await readJsonBody(req);
  const branchRaw = optionalString(body, 'branch');
  const branch = branchRaw?.trim() ? branchRaw.trim() : null;
  if (branch !== null && !isValidBranch(branch)) {
    throw new HttpError(
      400,
      'invalid_branch',
      '"branch" must be a valid branch name',
      { branch },
    );
  }
  try {
    const workspace = await workspaces.pullBranch(project, branch, {
      delivery: false,
    });
    json(res, 200, workspace);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    json(res, 502, {
      error: 'workspace_pull_failed',
      message,
      workspace: workspaces.get(projectId),
    });
  }
}

function listMyProjectAssignments(
  db: Database.Database,
  res: ServerResponse,
  worker: WorkerRecord | null,
): void {
  if (!worker) {
    json(res, 200, []);
    return;
  }
  const rows = db
    .prepare(
      `SELECT * FROM worker_projects WHERE workerId = ?
       ORDER BY createdAt ASC, rowid ASC`,
    )
    .all(worker.id) as WorkerProjectAssignment[];
  json(
    res,
    200,
    rows.map((row) => assignmentView(db, row)),
  );
}

async function reportMyProjectStatus(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
  projectId: string,
  worker: WorkerRecord | null,
): Promise<void> {
  if (!worker) {
    throw new HttpError(
      404,
      'assignment_not_found',
      `No project assignment for project ${projectId}`,
      { projectId },
    );
  }
  const body = await readJsonBody(req);
  const statusValue = requireString(body, 'status') as WorkerProjectStatus;
  if (
    statusValue !== 'preparing' &&
    statusValue !== 'ready' &&
    statusValue !== 'failed'
  ) {
    throw new HttpError(
      400,
      'validation_failed',
      '"status" must be one of preparing|ready|failed',
    );
  }
  const hasHeadSha = body.headSha !== undefined;
  const headSha = hasHeadSha ? optionalString(body, 'headSha') : undefined;
  const hasError = body.error !== undefined;
  const errorValue = hasError ? optionalString(body, 'error') : undefined;
  const existing = getWorkerProjectAssignment(db, worker.id, projectId);
  if (!existing) {
    throw new HttpError(
      404,
      'assignment_not_found',
      `No project assignment for project ${projectId} on worker ${worker.id}`,
      { projectId, workerId: worker.id },
    );
  }
  const ts = now();
  const sets = ['status = ?', 'updatedAt = ?'];
  const values: unknown[] = [statusValue, ts];
  if (hasHeadSha) {
    sets.push('headSha = ?');
    values.push(headSha);
  }
  if (hasError) {
    sets.push('error = ?');
    values.push(errorValue);
  }
  values.push(worker.id, projectId);
  db.prepare(
    `UPDATE worker_projects SET ${sets.join(', ')} WHERE workerId = ? AND projectId = ?`,
  ).run(...values);
  json(
    res,
    200,
    assignmentView(db, getWorkerProjectAssignment(db, worker.id, projectId)!),
  );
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
    originHandoffId: null,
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
  const agentType = optionalString(body, 'agentType')?.trim() || 'opencode';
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
  worker: WorkerRecord | null,
): void {
  if (worker && worker.slotsBusy >= worker.slotsTotal) {
    res.writeHead(204).end();
    return;
  }
  const capabilities = (capabilitiesParam ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  // Authenticated workers only see projects they have prepared (ready).
  const readyJoin = worker
    ? `JOIN tasks ON tasks.id = dispatches.taskId
       JOIN worker_projects wp
         ON wp.projectId = tasks.projectId AND wp.workerId = ? AND wp.status = 'ready'`
    : '';
  let dispatch: Dispatch | undefined;
  if (capabilities.length === 0) {
    dispatch = db
      .prepare(
        `SELECT dispatches.* FROM dispatches ${readyJoin}
         WHERE dispatches.status = 'queued'
         ORDER BY dispatches.createdAt ASC, dispatches.rowid ASC
         LIMIT 1`,
      )
      .get(...(worker ? [worker.id] : [])) as Dispatch | undefined;
  } else {
    const placeholders = capabilities.map(() => '?').join(', ');
    dispatch = db
      .prepare(
        `SELECT dispatches.* FROM dispatches ${readyJoin}
         WHERE dispatches.status = 'queued' AND dispatches.agentType IN (${placeholders})
         ORDER BY dispatches.createdAt ASC, dispatches.rowid ASC
         LIMIT 1`,
      )
      .get(...(worker ? [worker.id] : []), ...capabilities) as Dispatch | undefined;
  }

  if (!dispatch) {
    res.writeHead(204).end();
    return;
  }
  const task = getTask(db, dispatch.taskId);
  const followUpContext = task ? getFollowUpContext(db, task) : null;
  json(res, 200, {
    ...dispatch,
    task,
    project: projectViewForTask(db, task),
    ...(followUpContext ? { followUpContext } : {}),
    agent: agentForDispatch(dispatch),
  });
}

async function claimDispatch(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  dispatchId: string,
  authWorker: WorkerRecord | null,
): Promise<void> {
  const body = await readJsonBody(req);
  const bodyWorkerId = optionalString(body, 'workerId');
  if (!authWorker && bodyWorkerId && !getWorker(db, bodyWorkerId)) {
    throw new HttpError(400, 'worker_not_found', `Worker ${bodyWorkerId} not found`);
  }
  const workerId = authWorker?.id ?? bodyWorkerId;

  const ts = now();
  const claimed = db.transaction((): { dispatch: Dispatch; run: Run } | null => {
    if (workerId) {
      const current = getWorker(db, workerId);
      if (current && current.slotsBusy >= current.slotsTotal) {
        throw new HttpError(
          409,
          'slots_exhausted',
          `Worker ${workerId} has no free slots`,
          {
            workerId,
            slotsTotal: current.slotsTotal,
            slotsBusy: current.slotsBusy,
          },
        );
      }
      const existingDispatch = getDispatch(db, dispatchId);
      if (existingDispatch) {
        const existingTask = getTask(db, existingDispatch.taskId);
        if (existingTask) {
          const assignment = getWorkerProjectAssignment(
            db,
            workerId,
            existingTask.projectId,
          );
          if (!assignment || assignment.status !== 'ready') {
            throw new HttpError(
              409,
              'project_not_ready',
              `Worker ${workerId} has no ready assignment for project ${existingTask.projectId}`,
              {
                dispatchId,
                workerId,
                projectId: existingTask.projectId,
              },
            );
          }
        }
      }
    }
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
    if (workerId) {
      db.prepare(
        `UPDATE workers
         SET slotsBusy = MIN(slotsBusy + 1, slotsTotal),
             slotsAvailable = MAX(slotsTotal - MIN(slotsBusy + 1, slotsTotal), 0),
             updatedAt = ?
         WHERE id = ?`,
      ).run(ts, workerId);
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
  hub.broadcast('run:status', {
    dispatch: claimed.dispatch,
    run: serializeRun(claimed.run),
    taskId: claimed.dispatch.taskId,
  });
  const claimedTask = getTask(db, claimed.dispatch.taskId);
  const followUpContext = claimedTask
    ? getFollowUpContext(db, claimedTask)
    : null;
  json(res, 200, {
    dispatch: claimed.dispatch,
    run: claimed.run,
    task: claimedTask,
    project: projectViewForTask(db, claimedTask),
    ...(followUpContext ? { followUpContext } : {}),
    agent: agentForDispatch(claimed.dispatch),
  });
}

async function finishDispatch(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  dispatchId: string,
  authWorker: WorkerRecord | null,
  options: OrchestratorOptions,
  workspaces: OrchestratorWorkspaces,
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

  const handoffValidation = validateHandoff(body.handoff);
  if (!handoffValidation.ok) {
    throw new HttpError(422, 'invalid_handoff', 'Handoff schema validation failed', {
      errors: handoffValidation.errors,
    });
  }
  const handoffInput = handoffValidation.handoff;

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
  if (
    existing.status === 'succeeded' ||
    existing.status === 'failed' ||
    existing.status === 'cancelled'
  ) {
    throw new HttpError(
      409,
      'dispatch_already_finished',
      `Dispatch ${dispatchId} is already ${existing.status}`,
      { dispatchId, status: existing.status },
    );
  }
  if (authWorker && existing.workerId && existing.workerId !== authWorker.id) {
    throw new HttpError(
      403,
      'worker_mismatch',
      `Dispatch ${dispatchId} belongs to worker ${existing.workerId}`,
      { dispatchId, workerId: existing.workerId },
    );
  }

  const succeeded = evidence.exitCode === 0;
  const dispatchStatus = succeeded ? 'succeeded' : 'failed';
  const taskStatus = succeeded ? 'done' : 'failed';
  const ts = now();

  const finished = db.transaction((): {
    run: Run;
    handoff: Handoff | null;
    followUpTask: Task | null;
  } => {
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
    if (existing.workerId) {
      releaseWorkerSlot(db, existing.workerId, ts);
    }

    let handoff: Handoff | null = null;
    let followUpTask: Task | null = null;
    if (handoffInput) {
      const handoffId = randomUUID();
      db.prepare(
        `INSERT INTO handoffs
           (id, dispatchId, runId, taskId, status, summary, filesChangedJson, testsJson, blockersJson, nextStepsJson, artifactsJson, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        handoffId,
        dispatchId,
        current.id,
        existing.taskId,
        handoffInput.status,
        handoffInput.summary,
        JSON.stringify(handoffInput.filesChanged),
        JSON.stringify(handoffInput.tests),
        JSON.stringify(handoffInput.blockers),
        JSON.stringify(handoffInput.nextSteps),
        JSON.stringify(handoffInput.artifacts),
        ts,
      );
      handoff = getHandoff(db, handoffId)!;
      if (
        handoff.status === 'partial' ||
        handoff.status === 'failed' ||
        handoff.status === 'blocked'
      ) {
        followUpTask = insertFollowUpTask(db, handoff, evidence, ts);
      }
    }
    return { run: current, handoff, followUpTask };
  })();

  const run = finished.run;
  const handoff = finished.handoff;
  const followUpTask = finished.followUpTask;

  const dispatch = getDispatch(db, dispatchId)!;
  hub.broadcast('run:status', {
    dispatch,
    run: serializeRun(run),
    taskId: existing.taskId,
  });
  if (handoff) {
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'handoff:created',
        dispatchId,
        runId: run.id,
        handoffId: handoff.id,
        agentType: dispatch.agentType,
      }),
    );
    hub.broadcast('handoff:created', { handoff });
  }
  if (followUpTask && handoff) {
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'followup:created',
        dispatchId,
        runId: run.id,
        handoffId: handoff.id,
        followUpTaskId: followUpTask.id,
        agentType: dispatch.agentType,
      }),
    );
    hub.broadcast('followup:created', {
      task: followUpTask,
      originHandoffId: handoff.id,
    });
  }
  json(res, 200, {
    dispatch,
    task: getTask(db, existing.taskId),
    run: serializeRun(run),
    ...(handoff ? { handoff } : {}),
    ...(followUpTask ? { followUpTask } : {}),
  });
  if (
    evidence.delivery?.pushed === true &&
    evidence.delivery.branch === `orchestrator/${dispatchId}`
  ) {
    const taskForDelivery = getTask(db, existing.taskId);
    const projectForDelivery = taskForDelivery
      ? getProject(db, taskForDelivery.projectId)
      : undefined;
    if (projectForDelivery) {
      void workspaces
        .pullBranch(projectForDelivery, evidence.delivery.branch, {
          delivery: true,
        })
        .catch(() => {});
    }
  }
  if (handoff) {
    triggerCoordinatorBestEffort(db, hub, handoff, followUpTask, options);
  }
}

function cancelDispatch(
  db: Database.Database,
  hub: EventHub,
  res: ServerResponse,
  dispatchId: string,
): void {
  const existing = getDispatch(db, dispatchId);
  if (!existing) {
    throw new HttpError(404, 'dispatch_not_found', `Dispatch ${dispatchId} not found`);
  }
  if (
    existing.status === 'succeeded' ||
    existing.status === 'failed' ||
    existing.status === 'cancelled'
  ) {
    throw new HttpError(
      409,
      'dispatch_already_finished',
      `Dispatch ${dispatchId} is already ${existing.status}`,
      { dispatchId, status: existing.status },
    );
  }

  const ts = now();
  const cancelled = db.transaction((): { dispatch: Dispatch; run: Run | null } => {
    const result = db
      .prepare(
        `UPDATE dispatches
         SET status = 'cancelled', finishedAt = ?, updatedAt = ?
         WHERE id = ? AND status IN ('queued', 'claimed', 'running')`,
      )
      .run(ts, ts, dispatchId);
    if (result.changes === 0) {
      const current = getDispatch(db, dispatchId);
      throw new HttpError(
        409,
        'dispatch_already_finished',
        `Dispatch ${dispatchId} is already ${current?.status ?? 'terminal'}`,
        { dispatchId, status: current?.status ?? null },
      );
    }

    let run: Run | null = null;
    db.prepare(
      "UPDATE tasks SET status = 'cancelled', updatedAt = ? WHERE id = ?",
    ).run(ts, existing.taskId);
    if (existing.status !== 'queued') {
      const current = db
        .prepare(
          `SELECT * FROM runs WHERE dispatchId = ?
           ORDER BY createdAt ASC, rowid ASC LIMIT 1`,
        )
        .get(dispatchId) as Run | undefined;
      if (current) {
        db.prepare(
          "UPDATE runs SET status = 'cancelled', finishedAt = ?, updatedAt = ? WHERE id = ?",
        ).run(ts, ts, current.id);
        run = getRun(db, current.id)!;
      }
      if (existing.workerId) {
        releaseWorkerSlot(db, existing.workerId, ts);
      }
    }

    return { dispatch: getDispatch(db, dispatchId)!, run };
  })();

  if (cancelled.run) {
    hub.broadcast('run:status', {
      dispatch: cancelled.dispatch,
      run: serializeRun(cancelled.run),
      taskId: existing.taskId,
    });
  }
  hub.broadcast('dispatch:cancel', {
    dispatch: cancelled.dispatch,
    dispatchId,
    taskId: existing.taskId,
    workerId: existing.workerId,
  });
  json(res, 200, {
    dispatch: cancelled.dispatch,
    task: getTask(db, existing.taskId),
    run: cancelled.run ? serializeRun(cancelled.run) : null,
  });
}

async function appendRunLog(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  runId: string,
  authWorker: WorkerRecord | null,
): Promise<void> {
  const run = getRun(db, runId);
  if (!run) {
    throw new HttpError(404, 'run_not_found', `Run ${runId} not found`);
  }
  if (authWorker) {
    const dispatch = getDispatch(db, run.dispatchId);
    if (!dispatch || dispatch.workerId !== authWorker.id) {
      throw new HttpError(
        403,
        'worker_mismatch',
        `Run ${runId} belongs to another worker`,
        { runId, workerId: dispatch?.workerId ?? null },
      );
    }
  }
  const body = await readJsonBody(req);
  const chunk = body.chunk;
  if (typeof chunk !== 'string' || chunk.length === 0) {
    throw new HttpError(
      400,
      'validation_failed',
      '"chunk" must be a non-empty string',
    );
  }
  const id = randomUUID();
  const ts = now();
  db.prepare(
    'INSERT INTO run_logs (id, runId, chunk, createdAt) VALUES (?, ?, ?, ?)',
  ).run(id, runId, chunk, ts);
  const entry: RunLog = { id, runId, chunk, createdAt: ts };
  hub.broadcast('run:log', {
    ...entry,
    dispatchId: run.dispatchId,
  });
  json(res, 201, entry);
}

function getRunLogs(
  db: Database.Database,
  res: ServerResponse,
  runId: string,
  actor: Actor,
): void {
  const run = getRun(db, runId);
  if (!run) {
    throw new HttpError(404, 'run_not_found', `Run ${runId} not found`);
  }
  if (actor.kind === 'worker') {
    const dispatch = getDispatch(db, run.dispatchId);
    if (!dispatch || dispatch.workerId !== actor.worker.id) {
      throw new HttpError(
        403,
        'worker_mismatch',
        `Run ${runId} belongs to another worker`,
        { runId },
      );
    }
  }
  const logs = db
    .prepare(
      'SELECT * FROM run_logs WHERE runId = ? ORDER BY createdAt ASC, rowid ASC',
    )
    .all(runId) as RunLog[];
  json(res, 200, { run: serializeRun(run), logs });
}

function getProjectById(
  db: Database.Database,
  res: ServerResponse,
  projectId: string,
): void {
  const project = getProject(db, projectId);
  if (!project) {
    throw new HttpError(
      404,
      'project_not_found',
      `Project ${projectId} not found`,
    );
  }
  json(res, 200, project);
}

function listProjectTasks(
  db: Database.Database,
  res: ServerResponse,
  projectId: string,
): void {
  if (!getProject(db, projectId)) {
    throw new HttpError(
      404,
      'project_not_found',
      `Project ${projectId} not found`,
    );
  }
  json(
    res,
    200,
    db
      .prepare(
        'SELECT * FROM tasks WHERE projectId = ? ORDER BY createdAt ASC, rowid ASC',
      )
      .all(projectId),
  );
}

function getTaskById(
  db: Database.Database,
  res: ServerResponse,
  taskId: string,
): void {
  const task = getTask(db, taskId);
  if (!task) {
    throw new HttpError(404, 'task_not_found', `Task ${taskId} not found`);
  }
  json(res, 200, task);
}

async function updateTask(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
  taskId: string,
): Promise<void> {
  if (!getTask(db, taskId)) {
    throw new HttpError(404, 'task_not_found', `Task ${taskId} not found`);
  }
  const body = await readJsonBody(req);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (body.title !== undefined) {
    sets.push('title = ?');
    values.push(requireString(body, 'title'));
  }
  if (body.specMarkdown !== undefined) {
    if (typeof body.specMarkdown !== 'string') {
      throw new HttpError(
        400,
        'validation_failed',
        '"specMarkdown" must be a string',
      );
    }
    sets.push('specMarkdown = ?');
    values.push(body.specMarkdown);
  }
  if (sets.length === 0) {
    throw new HttpError(
      400,
      'validation_failed',
      'Nothing to update: provide title and/or specMarkdown',
    );
  }
  const ts = now();
  db.prepare(`UPDATE tasks SET ${sets.join(', ')}, updatedAt = ? WHERE id = ?`).run(
    ...values,
    ts,
    taskId,
  );
  json(res, 200, getTask(db, taskId));
}

function deleteTask(
  db: Database.Database,
  res: ServerResponse,
  taskId: string,
): void {
  if (!getTask(db, taskId)) {
    throw new HttpError(404, 'task_not_found', `Task ${taskId} not found`);
  }
  const refs = db
    .prepare('SELECT COUNT(*) AS count FROM dispatches WHERE taskId = ?')
    .get(taskId) as { count: number };
  if (refs.count > 0) {
    throw new HttpError(
      409,
      'task_dispatched',
      `Task ${taskId} already has dispatches and cannot be deleted`,
      { taskId },
    );
  }
  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
  json(res, 200, { deleted: true, id: taskId });
}

function getDispatchById(
  db: Database.Database,
  res: ServerResponse,
  dispatchId: string,
): void {
  const dispatch = getDispatch(db, dispatchId);
  if (!dispatch) {
    throw new HttpError(
      404,
      'dispatch_not_found',
      `Dispatch ${dispatchId} not found`,
    );
  }
  const task = getTask(db, dispatch.taskId);
  const followUpContext = task ? getFollowUpContext(db, task) : null;
  json(res, 200, {
    ...dispatch,
    task,
    ...(followUpContext ? { followUpContext } : {}),
    agent: agentForDispatch(dispatch),
  });
}

function getRunByDispatch(
  db: Database.Database,
  res: ServerResponse,
  dispatchId: string,
): void {
  if (!getDispatch(db, dispatchId)) {
    throw new HttpError(
      404,
      'dispatch_not_found',
      `Dispatch ${dispatchId} not found`,
    );
  }
  const run = db
    .prepare(
      `SELECT * FROM runs WHERE dispatchId = ?
       ORDER BY createdAt ASC, rowid ASC LIMIT 1`,
    )
    .get(dispatchId) as Run | undefined;
  if (!run) {
    throw new HttpError(
      404,
      'run_not_found',
      `No run for dispatch ${dispatchId} yet`,
      { dispatchId },
    );
  }
  json(res, 200, serializeRun(run));
}

function listRuns(
  db: Database.Database,
  res: ServerResponse,
  limitParam: string | null,
): void {
  let limit = 20;
  if (limitParam !== null) {
    limit = Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new HttpError(
        400,
        'validation_failed',
        '"limit" must be an integer between 1 and 100',
      );
    }
  }
  const runs = db
    .prepare('SELECT * FROM runs ORDER BY createdAt DESC, rowid DESC LIMIT ?')
    .all(limit) as Run[];
  json(res, 200, runs.map(serializeRun));
}

const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** Serve the dashboard SPA. Extensionless paths fall back to index.html. */
function serveStatic(res: ServerResponse, path: string): void {
  const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
  const file = normalize(join(WEB_DIR, rel));
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + sep)) {
    json(res, 404, { error: 'not_found', message: 'Route not found' });
    return;
  }
  let target = file;
  try {
    if (statSync(target).isDirectory()) {
      target = join(target, 'index.html');
    }
  } catch {
    // Missing path: handled by the read attempt below.
  }
  try {
    const body = readFileSync(target);
    res.writeHead(200, {
      'content-type':
        STATIC_CONTENT_TYPES[extname(target).toLowerCase()] ??
        'application/octet-stream',
    });
    res.end(body);
    return;
  } catch {
    // Fall through to the SPA fallback or 404.
  }
  if (!existsSync(WEB_DIR) || extname(target)) {
    json(res, 404, { error: 'not_found', message: 'Route not found' });
    return;
  }
  try {
    const fallback = readFileSync(join(WEB_DIR, 'index.html'));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fallback);
  } catch {
    json(res, 404, { error: 'not_found', message: 'Route not found' });
  }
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
  let delivery: DeliveryInfo | undefined;
  if (input.delivery !== undefined) {
    const rawDelivery = input.delivery;
    if (
      typeof rawDelivery !== 'object' ||
      rawDelivery === null ||
      Array.isArray(rawDelivery)
    ) {
      errors.push('delivery must be an object');
    } else {
      const candidate = rawDelivery as Record<string, unknown>;
      const branchOk =
        candidate.branch === null || typeof candidate.branch === 'string';
      const commitShaOk =
        candidate.commitSha === null || typeof candidate.commitSha === 'string';
      const pushedOk = typeof candidate.pushed === 'boolean';
      if (!branchOk) {
        errors.push('delivery.branch must be a string or null');
      } else if (
        candidate.branch !== null &&
        !isValidBranch(candidate.branch as string)
      ) {
        errors.push('delivery.branch must be a valid branch name');
      }
      if (!commitShaOk) {
        errors.push('delivery.commitSha must be a string or null');
      }
      if (!pushedOk) {
        errors.push('delivery.pushed must be a boolean');
      }
      if (
        branchOk &&
        (candidate.branch === null ||
          isValidBranch(candidate.branch as string)) &&
        commitShaOk &&
        pushedOk
      ) {
        delivery = {
          branch: candidate.branch as string | null,
          commitSha: candidate.commitSha as string | null,
          pushed: candidate.pushed as boolean,
        };
      }
    }
  }
  if (errors.length > 0) {
    return { errors };
  }
  return {
    evidence: {
      summary: summary as string,
      filesChanged: filesChanged as string[],
      exitCode: exitCode as number,
      ...(delivery ? { delivery } : {}),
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

function optionalStringArray(
  body: Record<string, unknown>,
  field: string,
): string[] {
  const value = body[field];
  if (value === undefined || value === null) {
    return [];
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new HttpError(
      400,
      'validation_failed',
      `"${field}" must be a string or array of strings`,
    );
  }
  return value.map((entry) => entry.trim()).filter(Boolean);
}

function optionalSlotCount(
  value: unknown,
  field: string,
  fallback: number,
): number {
  return slotField(value, field) ?? fallback;
}

function slotField(value: unknown, field: string): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new HttpError(
      400,
      'validation_failed',
      `"${field}" must be a non-negative integer`,
    );
  }
  return value;
}

function parseHeartbeatSlots(
  value: unknown,
): { total: number | null; busy: number | null; available: number | null } | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(
      400,
      'validation_failed',
      '"slots" must be an object with total, busy and available',
    );
  }
  const slots = value as Record<string, unknown>;
  const total = slotField(slots.total, 'slots.total');
  const busy = slotField(slots.busy, 'slots.busy');
  const available =
    slotField(slots.available, 'slots.available') ??
    (total !== null && busy !== null ? Math.max(total - busy, 0) : null);
  return { total, busy, available };
}

function releaseWorkerSlot(
  db: Database.Database,
  workerId: string,
  ts: string,
): void {
  db.prepare(
    `UPDATE workers
     SET slotsBusy = MAX(slotsBusy - 1, 0),
         slotsAvailable = MAX(slotsTotal - MAX(slotsBusy - 1, 0), 0),
         updatedAt = ?
     WHERE id = ?`,
  ).run(ts, workerId);
}

function workerView(worker: WorkerRecord): Omit<WorkerRecord, 'keyHash' | 'capabilities'> & {
  capabilities: string[];
} {
  const { keyHash: _keyHash, capabilities, ...rest } = worker;
  let parsed: unknown = [];
  try {
    parsed = JSON.parse(capabilities);
  } catch {
    parsed = [];
  }
  return {
    ...rest,
    capabilities: Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [],
  };
}

function serializeRun(
  run: Run,
): Omit<Run, 'evidenceJson'> & { evidence: Evidence | null } {
  const { evidenceJson, ...rest } = run;
  return { ...rest, evidence: parseEvidenceJson(evidenceJson) };
}

function parseEvidenceJson(evidenceJson: string | null): Evidence | null {
  if (!evidenceJson) {
    return null;
  }
  try {
    return JSON.parse(evidenceJson) as Evidence;
  } catch {
    return null;
  }
}

const HANDOFF_STATUSES: HandoffStatus[] = [
  'success',
  'partial',
  'failed',
  'blocked',
];

interface HandoffInput {
  status: HandoffStatus;
  summary: string;
  filesChanged: string[];
  tests: HandoffTestEntry[];
  blockers: string[];
  nextSteps: string[];
  artifacts: string[];
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

/**
 * Validate the optional handoff envelope on finish.
 * Absent handoff is evidence-only (no follow-up); a present handoff
 * must match the v0.0.1 schema or the finish is rejected with 422
 * before any run/evidence mutation.
 */
function validateHandoff(input: unknown): {
  ok: boolean;
  handoff: HandoffInput | null;
  errors: string[];
} {
  if (input === undefined || input === null) {
    return { ok: true, handoff: null, errors: [] };
  }
  const errors: string[] = [];
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, handoff: null, errors: ['handoff must be an object'] };
  }
  const body = input as Record<string, unknown>;

  const status = body.status;
  if (typeof status !== 'string' || !HANDOFF_STATUSES.includes(status as HandoffStatus)) {
    errors.push('handoff.status must be one of success|partial|failed|blocked');
  }
  const summary = body.summary;
  if (typeof summary !== 'string' || summary.trim() === '') {
    errors.push('handoff.summary must be a non-empty string');
  }
  if (!isStringArray(body.filesChanged)) {
    errors.push('handoff.filesChanged must be an array of strings');
  }
  if (!isStringArray(body.blockers)) {
    errors.push('handoff.blockers must be an array of strings');
  }
  if (!isStringArray(body.nextSteps)) {
    errors.push('handoff.nextSteps must be an array of strings');
  }
  if (!isStringArray(body.artifacts)) {
    errors.push('handoff.artifacts must be an array of strings');
  }
  let tests: HandoffTestEntry[] = [];
  if (!Array.isArray(body.tests)) {
    errors.push('handoff.tests must be an array');
  } else {
    tests = [];
    for (let index = 0; index < body.tests.length; index++) {
      const entry = body.tests[index] as Record<string, unknown>;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        errors.push(`handoff.tests[${index}] must be an object`);
        continue;
      }
      const name = entry.name;
      const testStatus = entry.status;
      const command = entry.command;
      const result = entry.result;
      if (typeof name !== 'string' || name.trim() === '') {
        errors.push(`handoff.tests[${index}].name must be a non-empty string`);
        continue;
      }
      if (typeof testStatus !== 'string' || testStatus.trim() === '') {
        errors.push(`handoff.tests[${index}].status must be a non-empty string`);
        continue;
      }
      if (command !== undefined && command !== null && typeof command !== 'string') {
        errors.push(`handoff.tests[${index}].command must be a string`);
        continue;
      }
      if (result !== undefined && result !== null && typeof result !== 'string') {
        errors.push(`handoff.tests[${index}].result must be a string`);
        continue;
      }
      tests.push({
        name: name.trim(),
        command:
          typeof command === 'string' ? command : null,
        status: (testStatus as string).trim(),
        result: typeof result === 'string' ? result : null,
      });
    }
  }
  if (errors.length > 0) {
    return { ok: false, handoff: null, errors };
  }
  return {
    ok: true,
    handoff: {
      status: body.status as HandoffStatus,
      summary: (body.summary as string).trim(),
      filesChanged: body.filesChanged as string[],
      tests,
      blockers: body.blockers as string[],
      nextSteps: body.nextSteps as string[],
      artifacts: body.artifacts as string[],
    },
    errors,
  };
}

function parseJsonStringArray(value: unknown): string[] {
  if (typeof value !== 'string' || !value) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseJsonTests(value: unknown): HandoffTestEntry[] {
  if (typeof value !== 'string' || !value) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (entry): entry is HandoffTestEntry =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as HandoffTestEntry).name === 'string' &&
        typeof (entry as HandoffTestEntry).status === 'string',
    );
  } catch {
    return [];
  }
}

function serializeHandoff(row: Record<string, unknown>): Handoff {
  return {
    id: row.id as string,
    dispatchId: row.dispatchId as string,
    runId: row.runId as string,
    taskId: row.taskId as string,
    status: row.status as HandoffStatus,
    summary: (row.summary as string) ?? '',
    filesChanged: parseJsonStringArray(row.filesChangedJson),
    tests: parseJsonTests(row.testsJson),
    blockers: parseJsonStringArray(row.blockersJson),
    nextSteps: parseJsonStringArray(row.nextStepsJson),
    artifacts: parseJsonStringArray(row.artifactsJson),
    createdAt: row.createdAt as string,
  };
}

function getHandoff(
  db: Database.Database,
  id: string,
): Handoff | undefined {
  const row = db.prepare('SELECT * FROM handoffs WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? serializeHandoff(row) : undefined;
}

/** Handoffs for one task, newest first (AC4 chain query). */
function listTaskHandoffs(
  db: Database.Database,
  res: ServerResponse,
  taskId: string,
): void {
  if (!getTask(db, taskId)) {
    throw new HttpError(404, 'task_not_found', `Task ${taskId} not found`);
  }
  const rows = db
    .prepare(
      'SELECT * FROM handoffs WHERE taskId = ? ORDER BY createdAt DESC, rowid DESC',
    )
    .all(taskId) as Array<Record<string, unknown>>;
  json(res, 200, rows.map(serializeHandoff));
}

function findFollowUpTask(
  db: Database.Database,
  handoffId: string,
): Task | undefined {
  return db
    .prepare('SELECT * FROM tasks WHERE originHandoffId = ? LIMIT 1')
    .get(handoffId) as Task | undefined;
}

function buildFollowUpSpec(input: {
  originTitle: string;
  handoff: Handoff;
  priorEvidence: Evidence | null;
}): string {
  const lines = [
    `Follow-up for task "${input.originTitle}" (handoff ${input.handoff.id}, status ${input.handoff.status}).`,
    '',
    '## Origin summary',
    input.handoff.summary,
    '',
    '## Blockers',
    ...(input.handoff.blockers.length > 0
      ? input.handoff.blockers.map((entry) => `- ${entry}`)
      : ['- none recorded']),
    '',
    '## Next steps',
    ...(input.handoff.nextSteps.length > 0
      ? input.handoff.nextSteps.map((entry) => `- ${entry}`)
      : ['- none recorded']),
  ];
  if (input.priorEvidence) {
    lines.push(
      '',
      '## Prior evidence',
      `${input.priorEvidence.summary} (exitCode ${input.priorEvidence.exitCode})`,
    );
  }
  return lines.join('\n');
}

/**
 * Create the follow-up task for a handoff (idempotent per handoff:
 * returns the existing task when one already references the handoff).
 */
function insertFollowUpTask(
  db: Database.Database,
  handoff: Handoff,
  priorEvidence: Evidence | null,
  ts: string,
): Task {
  const existing = findFollowUpTask(db, handoff.id);
  if (existing) {
    return existing;
  }
  const originTask = getTask(db, handoff.taskId);
  if (!originTask) {
    throw new HttpError(404, 'task_not_found', `Task ${handoff.taskId} not found`);
  }
  const id = randomUUID();
  const title = `Follow-up: ${originTask.title}`;
  const specMarkdown = buildFollowUpSpec({
    originTitle: originTask.title,
    handoff,
    priorEvidence,
  });
  db.prepare(
    `INSERT INTO tasks (id, projectId, title, specMarkdown, status, originHandoffId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'backlog', ?, ?, ?)`,
  ).run(id, originTask.projectId, title, specMarkdown, handoff.id, ts, ts);
  return getTask(db, id)!;
}

/** POST /api/v1/handoffs/:id/follow-up: create (201) or return existing (200). */
function createFollowUpEndpoint(
  db: Database.Database,
  hub: EventHub,
  res: ServerResponse,
  handoffId: string,
): void {
  const handoff = getHandoff(db, handoffId);
  if (!handoff) {
    throw new HttpError(404, 'handoff_not_found', `Handoff ${handoffId} not found`);
  }
  const existing = findFollowUpTask(db, handoffId);
  if (existing) {
    json(res, 200, existing);
    return;
  }
  const run = getRun(db, handoff.runId);
  const followUp = insertFollowUpTask(
    db,
    handoff,
    parseEvidenceJson(run?.evidenceJson ?? null),
    now(),
  );
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'followup:created',
      handoffId,
      followUpTaskId: followUp.id,
    }),
  );
  hub.broadcast('followup:created', {
    task: followUp,
    originHandoffId: handoffId,
  });
  json(res, 201, followUp);
}

/** Follow-up context for dispatches of follow-up tasks (AC5). */
function getFollowUpContext(
  db: Database.Database,
  task: Task,
): FollowUpContext | null {
  const originHandoffId = task.originHandoffId ?? null;
  if (!originHandoffId) {
    return null;
  }
  const originHandoff = getHandoff(db, originHandoffId);
  if (!originHandoff) {
    return null;
  }
  const run = getRun(db, originHandoff.runId);
  return {
    originHandoffId,
    originHandoff,
    priorEvidence: parseEvidenceJson(run?.evidenceJson ?? null),
  };
}

/** Model configured for an adapter type (same env names workers use). */
function adapterModelFor(
  agentType: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const name =
    agentType === 'opencode'
      ? 'OPENCODE_MODEL'
      : agentType === 'agy'
        ? 'AGY_MODEL'
        : agentType === 'cursor'
          ? 'CURSOR_MODEL'
          : agentType === 'custom'
            ? 'CUSTOM_AGENT_MODEL'
            : null;
  if (!name) {
    return null;
  }
  return (env[name] ?? '').trim() || null;
}

/** Adapter descriptor returned on claim/next so the worker selects the matching adapter (00005 AC7). */
function agentForDispatch(dispatch: Dispatch): AgentDescriptor {
  return {
    agentType: dispatch.agentType,
    agentTemplate: dispatch.agentTemplate,
    model: adapterModelFor(dispatch.agentType),
  };
}

/** Full origin → follow-up chain for one handoff (00005 AC11). */
function getHandoffChain(
  db: Database.Database,
  res: ServerResponse,
  handoffId: string,
): void {
  const handoff = getHandoff(db, handoffId);
  if (!handoff) {
    throw new HttpError(404, 'handoff_not_found', `Handoff ${handoffId} not found`);
  }
  const run = getRun(db, handoff.runId);
  json(res, 200, {
    handoff,
    originTask: getTask(db, handoff.taskId) ?? null,
    originDispatch: getDispatch(db, handoff.dispatchId) ?? null,
    originRun: run ? serializeRun(run) : null,
    followUpTask: findFollowUpTask(db, handoffId) ?? null,
  });
}

/**
 * Run the coordinator for one handoff on demand (00005 AC9). Creates the
 * follow-up task for a non-success handoff when it does not exist yet, then
 * runs the adapter-registry runner and appends the summary to that task.
 */
async function summarizeHandoffEndpoint(
  db: Database.Database,
  hub: EventHub,
  res: ServerResponse,
  handoffId: string,
  options: OrchestratorOptions,
): Promise<void> {
  const config = options.coordinator ?? resolveCoordinatorConfig();
  if (!config) {
    throw new HttpError(
      409,
      'coordinator_disabled',
      'Coordinator agent is not enabled; set COORDINATOR_ENABLED=1 with COORDINATOR_AGENT_TYPE and COORDINATOR_MODEL',
    );
  }
  const handoff = getHandoff(db, handoffId);
  if (!handoff) {
    throw new HttpError(404, 'handoff_not_found', `Handoff ${handoffId} not found`);
  }
  const originTask = getTask(db, handoff.taskId);
  const run = getRun(db, handoff.runId);
  let followUpTask: Task | null = findFollowUpTask(db, handoffId) ?? null;
  if (!followUpTask && handoff.status !== 'success') {
    followUpTask = insertFollowUpTask(
      db,
      handoff,
      parseEvidenceJson(run?.evidenceJson ?? null),
      now(),
    );
  }
  const factory =
    options.createCoordinatorRunner ??
    ((agentType: string, model: string | null): AgentRunner =>
      createCoordinatorRunner({ agentType, model }));
  let result: { summary: string; followUpTaskId: string | null };
  try {
    result = await runCoordinator(
      {
        handoff,
        originTitle: originTask?.title ?? handoff.taskId,
        priorEvidence: parseEvidenceJson(run?.evidenceJson ?? null),
        followUpTask,
      },
      db,
      config,
      factory,
    );
  } catch (error) {
    throw new HttpError(
      502,
      'coordinator_failed',
      `Coordinator agent failed: ${messageOf(error)}`,
      { handoffId },
    );
  }
  hub.broadcast('coordinator:summarized', {
    handoffId,
    summary: result.summary,
    followUpTaskId: result.followUpTaskId,
  });
  json(res, 200, {
    handoffId,
    summary: result.summary,
    followUpTask: result.followUpTaskId
      ? getTask(db, result.followUpTaskId)
      : null,
  });
}

/**
 * Best-effort coordinator run after a worker finish (00005 AC9). Runs after
 * the response is sent and never throws: a coordinator failure is logged
 * without blocking the finish or the automatic follow-up.
 */
function triggerCoordinatorBestEffort(
  db: Database.Database,
  hub: EventHub,
  handoff: Handoff,
  followUpTask: Task | null,
  options: OrchestratorOptions,
): void {
  const config = options.coordinator ?? resolveCoordinatorConfig();
  if (!config) {
    return;
  }
  const originTask = getTask(db, handoff.taskId);
  const run = getRun(db, handoff.runId);
  const factory =
    options.createCoordinatorRunner ??
    ((agentType: string, model: string | null): AgentRunner =>
      createCoordinatorRunner({ agentType, model }));
  void runCoordinator(
    {
      handoff,
      originTitle: originTask?.title ?? handoff.taskId,
      priorEvidence: parseEvidenceJson(run?.evidenceJson ?? null),
      followUpTask,
    },
    db,
    config,
    factory,
  ).then(
    (result) => {
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'coordinator:summarized',
          handoffId: handoff.id,
          followUpTaskId: result.followUpTaskId,
        }),
      );
      hub.broadcast('coordinator:summarized', {
        handoffId: handoff.id,
        summary: result.summary,
        followUpTaskId: result.followUpTaskId,
      });
    },
    (error: unknown) => {
      console.log(
        JSON.stringify({
          level: 'warn',
          event: 'coordinator:failed',
          handoffId: handoff.id,
          message: messageOf(error),
        }),
      );
    },
  );
}


function specDraftView(row: any): SpecDraft {
  let questions: SpecDraftQuestion[] = [];
  let answers: SpecDraftAnswer[] = [];
  try {
    questions = row.questions ? JSON.parse(row.questions) : [];
  } catch {
    questions = [];
  }
  try {
    answers = row.answers ? JSON.parse(row.answers) : [];
  } catch {
    answers = [];
  }
  return {
    id: row.id,
    projectId: row.projectId,
    rawIdea: row.rawIdea,
    title: row.title ?? null,
    generatedSpec: row.generatedSpec ?? null,
    questions,
    answers,
    status: row.status,
    agentType: row.agentType,
    model: row.model ?? null,
    rounds: row.rounds ?? 0,
    error: row.error ?? null,
    acceptedTaskId: row.acceptedTaskId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function getSpecDraftRow(db: Database.Database, id: string): SpecDraft | undefined {
  const row = db.prepare('SELECT * FROM spec_drafts WHERE id = ?').get(id);
  return row ? specDraftView(row) : undefined;
}

async function createSpecDraft(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  projectId: string,
  options: OrchestratorOptions,
): Promise<void> {
  const project = getProject(db, projectId);
  if (!project) {
    throw new HttpError(404, 'project_not_found', `Project ${projectId} not found`);
  }
  const body = await readJsonBody(req);
  const rawIdeaValue = body.rawIdea;
  if (typeof rawIdeaValue !== 'string' || rawIdeaValue.trim() === '') {
    throw new HttpError(400, 'validation_failed', '"rawIdea" must be a non-empty string');
  }
  const rawIdea = rawIdeaValue;
  const titleRaw = optionalString(body, 'title');
  const title = titleRaw === null ? null : titleRaw.trim() || null;

  const config = options.specDrafter ?? resolveSpecDrafterConfig();
  const factory =
    options.createSpecDrafterRunner ??
    ((agentType: string, model: string | null) =>
      createSpecDrafterRunner({ agentType, model, maxRounds: config.maxRounds }));
  // Preflight availability before creating row (AC5).
  let runner: AgentRunner;
  try {
    runner = factory(config.agentType, config.model);
    await runner.checkAvailable();
  } catch (error) {
    throw new HttpError(503, 'agent_unavailable', `Generation runner unavailable: ${messageOf(error)}`);
  }

  const id = randomUUID();
  const ts = now();
  db.prepare(
    `INSERT INTO spec_drafts (id, projectId, rawIdea, title, status, agentType, model, rounds, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'generating', ?, ?, 0, ?, ?)`,
  ).run(id, projectId, rawIdea, title, config.agentType, config.model, ts, ts);
  const draft = getSpecDraftRow(db, id)!;

  // Detached run (AC1).
  void runSpecDrafter(
    { rawIdea, title, draftId: id },
    {
      db,
      config,
      runnerFactory: (agentType: string, model: string | null) =>
        factory(agentType, model),
    },
  )
    .then((envelope) => {
      const updated = getSpecDraftRow(db, id);
      const status = updated ? updated.status : (envelope.questions.length > 0 ? 'needs_answers' : 'ready');
      console.log(
        JSON.stringify({
          level: 'info',
          event: status === 'needs_answers' ? 'spec_draft_needs_answers' : 'spec_draft_ready',
          draftId: id,
          round: 0,
          questions: envelope.questions.length,
        }),
      );
      hub.broadcast('spec_draft:updated', { draftId: id, projectId, status });
    })
    .catch((error: unknown) => {
      console.log(
        JSON.stringify({
          level: 'warn',
          event: 'spec_draft_failed',
          draftId: id,
          error: messageOf(error),
        }),
      );
      safeUpdateSpecDraft(db, id, 'failed', messageOf(error));
      hub.broadcast('spec_draft:updated', { draftId: id, projectId, status: 'failed' });
    });

  hub.broadcast('spec_draft:updated', { draftId: id, projectId, status: 'generating' });
  json(res, 201, draft);
}

function safeUpdateSpecDraft(db: Database.Database, id: string, status: string, error: string | null): void {
  try {
    db.prepare('UPDATE spec_drafts SET status = ?, error = ?, updatedAt = ? WHERE id = ?').run(
      status,
      error,
      now(),
      id,
    );
  } catch (err) {
    console.log(
      JSON.stringify({
        level: 'warn',
        event: 'spec_draft_update_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

function listProjectSpecDrafts(
  db: Database.Database,
  res: ServerResponse,
  projectId: string,
): void {
  if (!getProject(db, projectId)) {
    throw new HttpError(404, 'project_not_found', `Project ${projectId} not found`);
  }
  const rows = db
    .prepare('SELECT * FROM spec_drafts WHERE projectId = ? ORDER BY createdAt DESC, rowid DESC')
    .all(projectId) as any[];
  json(res, 200, rows.map(specDraftView));
}

function getSpecDraft(db: Database.Database, res: ServerResponse, id: string): void {
  const draft = getSpecDraftRow(db, id);
  if (!draft) {
    throw new HttpError(404, 'spec_draft_not_found', `Spec draft ${id} not found`);
  }
  json(res, 200, draft);
}



async function answerSpecDraft(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  options: OrchestratorOptions,
): Promise<void> {
  const draft = getSpecDraftRow(db, id);
  if (!draft) {
    throw new HttpError(404, 'spec_draft_not_found', `Spec draft ${id} not found`);
  }
  if (draft.status !== 'needs_answers') {
    throw new HttpError(409, 'spec_draft_not_answerable', `Draft ${id} is not awaiting answers`);
  }
  const body = await readJsonBody(req);
  const answersRaw = body.answers;
  if (!Array.isArray(answersRaw)) {
    throw new HttpError(400, 'validation_failed', '"answers" must be an array');
  }
  const answers: SpecDraftAnswer[] = answersRaw.map((a: any, idx: number) => {
    if (!a || typeof a !== 'object') {
      throw new HttpError(400, 'validation_failed', `answers[${idx}] must be an object`);
    }
    const questionId = typeof a.questionId === 'string' ? a.questionId.trim() : '';
    const text = typeof a.text === 'string' ? a.text.trim() : '';
    if (!questionId || !text) {
      throw new HttpError(400, 'validation_failed', `answers[${idx}] requires questionId and text`);
    }
    return { questionId, text };
  });

  const config = options.specDrafter ?? resolveSpecDrafterConfig();
  // maxRounds from config
  const newRound = draft.rounds + 1;

  // Persist answers and transition to generating.
  const mergedAnswers = [...draft.answers, ...answers.map((a) => ({ ...a, round: newRound }))];
  const ts = now();
  const claim = db.prepare(
    `UPDATE spec_drafts SET answers = ?, rounds = ?, status = 'generating', error = NULL, updatedAt = ? WHERE id = ? AND status = 'needs_answers'`,
  ).run(JSON.stringify(mergedAnswers), newRound, ts, id);
  if (claim.changes !== 1) {
    throw new HttpError(409, 'spec_draft_not_answerable', `Draft ${id} is not awaiting answers`);
  }

  const factory =
    options.createSpecDrafterRunner ??
    ((agentType: string, model: string | null) =>
      createSpecDrafterRunner({ agentType, model, maxRounds: config.maxRounds }));

  // Determine prior draft: prefer generatedSpec if present, else null.
  const priorDraft = draft.generatedSpec ?? null;

  void runSpecDrafter(
    {
      rawIdea: draft.rawIdea,
      title: draft.title,
      priorDraft,
      questions: draft.questions,
      answers: mergedAnswers,
      round: newRound,
      maxRounds: config.maxRounds,
      draftId: id,
    },
    {
      db,
      config,
      runnerFactory: (agentType: string, model: string | null) => factory(agentType, model),
    },
  )
    .then((envelope) => {
      const updated = getSpecDraftRow(db, id);
      const status = updated ? updated.status : (envelope.questions.length > 0 ? 'needs_answers' : 'ready');
      console.log(
        JSON.stringify({
          level: 'info',
          event: status === 'needs_answers' ? 'spec_draft_needs_answers' : 'spec_draft_ready',
          draftId: id,
          round: newRound,
          questions: envelope.questions.length,
        }),
      );
      hub.broadcast('spec_draft:updated', { draftId: id, projectId: draft.projectId, status });
    })
    .catch((error: unknown) => {
      console.log(
        JSON.stringify({
          level: 'warn',
          event: 'spec_draft_failed',
          draftId: id,
          error: messageOf(error),
        }),
      );
      safeUpdateSpecDraft(db, id, 'failed', messageOf(error));
      hub.broadcast('spec_draft:updated', { draftId: id, projectId: draft.projectId, status: 'failed' });
    });

  hub.broadcast('spec_draft:updated', { draftId: id, projectId: draft.projectId, status: 'generating' });
  const updated = getSpecDraftRow(db, id)!;
  json(res, 202, updated);
}

async function acceptSpecDraft(
  db: Database.Database,
  hub: EventHub,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  options: OrchestratorOptions,
): Promise<void> {
  const draft = getSpecDraftRow(db, id);
  if (!draft) {
    throw new HttpError(404, 'spec_draft_not_found', `Spec draft ${id} not found`);
  }
  if (draft.status === 'accepted') {
    throw new HttpError(409, 'spec_draft_already_accepted', `Draft ${id} already accepted`);
  }
  if (draft.status === 'generating' || draft.status === 'failed') {
    throw new HttpError(409, 'spec_draft_not_acceptable', `Draft ${id} is not ready to accept`);
  }
  const body = await readJsonBody(req);
  const title = requireString(body, 'title');
  const specMarkdownRaw = requireString(body, 'specMarkdown');

  // Ensure original idea guarantee (AC12).
  const specMarkdown = ensureOriginalIdea(specMarkdownRaw, draft.rawIdea);

  // Create task (reuse existing task creation path) and transition draft atomically.
  const taskId = randomUUID();
  const ts = now();
  const acceptTx = db.transaction(() => {
    db.prepare(
      `INSERT INTO tasks (id, projectId, title, specMarkdown, status, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, 'backlog', ?, ?)`,
    ).run(taskId, draft.projectId, title, specMarkdown, ts, ts);
    const guard = db.prepare(
      `UPDATE spec_drafts SET status = 'accepted', acceptedTaskId = ?, title = ?, generatedSpec = COALESCE(generatedSpec, ?), updatedAt = ? WHERE id = ? AND status IN ('needs_answers', 'ready')`,
    ).run(taskId, title, specMarkdown, ts, id);
    if (guard.changes !== 1) {
      throw new HttpError(409, 'spec_draft_not_acceptable', `Draft ${id} is not acceptable`);
    }
  });
  acceptTx();
  const task = getTask(db, taskId)!;

  console.log(
    JSON.stringify({
      level: 'info',
      event: 'spec_draft_accepted',
      draftId: id,
      taskId,
    }),
  );
  hub.broadcast('spec_draft:updated', { draftId: id, projectId: draft.projectId, status: 'accepted' });
  json(res, 201, task);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function projectView(project: Project): ProjectSummary {
  return {
    id: project.id,
    name: project.name,
    repoUrl: project.repoUrl ?? null,
    branch: project.branch ?? null,
  };
}

function projectViewForTask(
  db: Database.Database,
  task: Task | null | undefined,
): ProjectSummary | null {
  if (!task) {
    return null;
  }
  const project = getProject(db, task.projectId);
  return project ? projectView(project) : null;
}

function getWorkerProjectAssignment(
  db: Database.Database,
  workerId: string,
  projectId: string,
): WorkerProjectAssignment | undefined {
  return db
    .prepare('SELECT * FROM worker_projects WHERE workerId = ? AND projectId = ?')
    .get(workerId, projectId) as WorkerProjectAssignment | undefined;
}

function assignmentView(
  db: Database.Database,
  assignment: WorkerProjectAssignment,
): WorkerProjectAssignment & { project: ProjectSummary | null } {
  const project = getProject(db, assignment.projectId);
  return {
    ...assignment,
    project: project ? projectView(project) : null,
  };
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
