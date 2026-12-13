#!/usr/bin/env node
// Smoke: first functional task end to end (in-process server + real worker
// daemon + real git against a temporary local origin). Default mode uses a
// stub custom adapter; SMOKE_REAL_CLI=<opencode|agy|cursor> runs the same
// flow with an installed, authenticated provider CLI (preflighted first).
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';
import { resolveWorkerConfig } from '../dist/worker/config.js';
import { saveIdentity } from '../dist/worker/identity.js';
import { WorkerDaemon } from '../dist/worker/loop.js';

// Adapter selection: by default a stub `custom` adapter backed by the
// generated stub shell script below; SMOKE_REAL_CLI=<opencode|agy|cursor>
// selects that real CLI adapter instead (capabilities=[cli]).
const REAL_CLI_BINS = {
  opencode: 'OPENCODE_BIN',
  agy: 'AGY_BIN',
  cursor: 'CURSOR_BIN',
};
const rawRealCli = (process.env.SMOKE_REAL_CLI ?? '').trim().toLowerCase();
if (rawRealCli && !Object.prototype.hasOwnProperty.call(REAL_CLI_BINS, rawRealCli)) {
  console.error(
    'Usage: SMOKE_REAL_CLI=<opencode|agy|cursor> node scripts/smoke-first-task.mjs',
  );
  console.error(
    'Unset SMOKE_REAL_CLI runs the stub custom adapter; set it to a provider CLI for a real run.',
  );
  process.exit(2);
}
const REAL_CLI = rawRealCli || null;
const REAL_CLI_BIN = REAL_CLI
  ? (process.env[REAL_CLI_BINS[REAL_CLI]] ?? '').trim() || REAL_CLI
  : null;
const SMOKE_ADAPTER = REAL_CLI
  ? { agentType: REAL_CLI, capabilities: REAL_CLI }
  : { agentType: 'custom', capabilities: 'custom' };

function parseTimeoutMs(raw, fallback) {
  const value = Number((raw ?? '').trim());
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// Real CLIs need far longer than the stub; SMOKE_TIMEOUT_MS overrides both.
const DISPATCH_TIMEOUT_MS = parseTimeoutMs(
  process.env.SMOKE_TIMEOUT_MS,
  REAL_CLI ? 600000 : 60000,
);

function preflightRealCli() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child;
    try {
      child = spawn(REAL_CLI_BIN, ['--version'], { stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(false);
    }, 10000);
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

const SMOKE_CONTENT = 'smoke delivered\n';
const ADMIN_PASSWORD = 'smoke-password';

// The daemon checks for SDW skills relative to the process cwd; run from the
// repo root regardless of where this script was invoked.
process.chdir(join(dirname(fileURLToPath(import.meta.url)), '..'));

let stage = 'setup';
let tmp = null;
let db = null;
let httpServer = null;
let hub = null;
let workspaces = null;
let daemon = null;
let exitCode = 0;

function stageOk(name) {
  console.log(`[smoke] ${name} ok`);
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(message);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function api(base, method, path, body, headers = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
  }
  const response = await fetch(`${base}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

async function waitFor(fn, timeoutMs, label) {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) {
      return value;
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await sleep(100);
  }
}

async function run() {
  tmp = mkdtempSync(join(tmpdir(), 'orchestrator-smoke-'));

  // --- fixture: temporary local git origin + stub adapter -----------------
  stage = 'fixture';
  const originDir = join(tmp, 'origin');
  mkdirSync(originDir, { recursive: true });
  try {
    execFileSync('git', ['init', '--initial-branch=main', originDir], {
      encoding: 'utf8',
    });
  } catch {
    execFileSync('git', ['init', originDir], { encoding: 'utf8' });
    try {
      git(originDir, ['branch', '-M', 'main']);
    } catch {
      // HEAD may already be main on this git version.
    }
  }
  git(originDir, ['config', 'user.name', 'Smoke Test']);
  git(originDir, ['config', 'user.email', 'smoke@localhost']);
  git(originDir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(originDir, 'README.md'), 'smoke origin\n');
  git(originDir, ['add', '-A']);
  git(originDir, ['commit', '-m', 'initial smoke fixture']);

  const stubPath = join(tmp, 'stub-agent.sh');
  writeFileSync(
    stubPath,
    '#!/bin/sh\n' +
      '# Stub custom adapter: ignore args (the prompt), write smoke.txt into cwd.\n' +
      '# Availability probes run `--version`; those must not write files.\n' +
      'if [ "$1" = "--version" ]; then echo "stub agent 0.0.0"; exit 0; fi\n' +
      `printf '%s' '${SMOKE_CONTENT.trimEnd()}\n' > smoke.txt\n` +
      'echo "stub agent ran"\n' +
      'exit 0\n',
  );
  chmodSync(stubPath, 0o755);
  if (!REAL_CLI) {
    process.env.CUSTOM_AGENT_BIN = stubPath;
  }
  stageOk('fixture');

  // --- server: in-process orchestrator on an ephemeral port ----------------
  stage = 'server';
  const workspaceDir = join(tmp, 'workspaces');
  db = openDatabase(join(tmp, 'smoke.db'));
  const created = createOrchestratorServer(db, {
    adminPassword: ADMIN_PASSWORD,
    workspaceDir,
  });
  httpServer = created.httpServer;
  hub = created.hub;
  workspaces = created.workspaces;
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${httpServer.address().port}`;

  const login = await api(base, 'POST', '/api/v1/auth/login', {
    password: ADMIN_PASSWORD,
  });
  assert(login.status === 200, `login failed with status ${login.status}`);
  const setCookie =
    login.headers.getSetCookie?.()?.[0] ?? login.headers.get('set-cookie');
  assert(setCookie, 'login did not return a session cookie');
  const authHeaders = { cookie: setCookie.split(';')[0] };

  const sub = await api(base, 'POST', '/api/v1/workers/subscribe', {
    name: 'smoke-worker',
    capabilities: SMOKE_ADAPTER.capabilities.split(','),
  });
  assert(sub.status === 201, `worker subscribe failed with status ${sub.status}`);
  const workerId = sub.body.id;
  const approved = await api(
    base,
    'POST',
    `/api/v1/workers/${workerId}/approve`,
    undefined,
    authHeaders,
  );
  assert(approved.status === 200, `worker approve failed with status ${approved.status}`);
  const workerKey = approved.body.key;
  assert(workerKey, 'approve response did not include the issued key');
  stageOk('server');

  // --- worker: real daemon with explicit custom capabilities ---------------
  stage = 'worker';
  const workerDataDir = join(tmp, 'worker-data');
  mkdirSync(workerDataDir, { recursive: true });
  saveIdentity(workerDataDir, {
    workerId,
    workerKey,
    name: 'smoke-worker',
  });
  const workerEnv = {
    ORCHESTRATOR_URL: base,
    WORKER_NAME: 'smoke-worker',
    WORKER_DATA_DIR: workerDataDir,
    WORKER_KEY: workerKey,
    WORKER_CAPABILITIES: SMOKE_ADAPTER.capabilities,
    WORKER_POLL_INTERVAL_MS: '100',
    WORKER_HEARTBEAT_INTERVAL_MS: '200',
  };
  if (REAL_CLI) {
    // Real mode: pass through any provider bin/model overrides present in
    // the caller's environment so the daemon resolves the same CLI.
    for (const name of [
      'OPENCODE_BIN',
      'OPENCODE_MODEL',
      'AGY_BIN',
      'AGY_MODEL',
      'CURSOR_BIN',
      'CURSOR_MODEL',
    ]) {
      if (process.env[name] !== undefined) {
        workerEnv[name] = process.env[name];
      }
    }
  } else {
    workerEnv.CUSTOM_AGENT_BIN = stubPath;
  }
  const config = resolveWorkerConfig(workerEnv);
  daemon = new WorkerDaemon({ config });
  await daemon.start();
  stageOk('worker');

  // --- project + prepare ----------------------------------------------------
  stage = 'prepare';
  const projectRes = await api(
    base,
    'POST',
    '/api/v1/projects',
    { name: 'smoke', repoUrl: originDir, branch: 'main' },
    authHeaders,
  );
  assert(projectRes.status === 201, `project create failed with status ${projectRes.status}`);
  const projectId = projectRes.body.id;

  const prepareRes = await api(
    base,
    'POST',
    `/api/v1/projects/${projectId}/prepare`,
    { workerId },
    authHeaders,
  );
  assert(prepareRes.status === 200, `prepare failed with status ${prepareRes.status}`);

  const readyAssignment = await waitFor(
    async () => {
      const res = await api(
        base,
        'GET',
        `/api/v1/projects/${projectId}/assignments`,
        undefined,
        authHeaders,
      );
      if (res.status !== 200 || !Array.isArray(res.body)) return null;
      const row = res.body.find((entry) => entry.workerId === workerId);
      if (!row) return null;
      if (row.status === 'failed') {
        throw new Error(`assignment failed: ${row.error || 'unknown error'}`);
      }
      return row.status === 'ready' ? row : null;
    },
    30000,
    'assignment ready',
  );
  assert(readyAssignment, 'assignment never became ready');
  stageOk('prepare');

  // --- task + dispatch -------------------------------------------------------
  stage = 'dispatch';
  const taskRes = await api(
    base,
    'POST',
    `/api/v1/projects/${projectId}/tasks`,
    { title: 'smoke first task', specMarkdown: '# smoke first task\n\nWrite smoke.txt.' },
    authHeaders,
  );
  assert(taskRes.status === 201, `task create failed with status ${taskRes.status}`);
  const dispatchRes = await api(
    base,
    'POST',
    `/api/v1/tasks/${taskRes.body.id}/dispatch`,
    { agentType: SMOKE_ADAPTER.agentType },
    authHeaders,
  );
  assert(dispatchRes.status === 201, `dispatch failed with status ${dispatchRes.status}`);
  const dispatchId = dispatchRes.body.id;

  await waitFor(
    async () => {
      const res = await api(base, 'GET', '/api/v1/dispatches', undefined, authHeaders);
      if (res.status !== 200 || !Array.isArray(res.body)) return null;
      const row = res.body.find((entry) => entry.id === dispatchId);
      if (!row) return null;
      if (row.status === 'failed' || row.status === 'cancelled') {
        throw new Error(`dispatch ended ${row.status}`);
      }
      return row.status === 'succeeded' ? row : null;
    },
    DISPATCH_TIMEOUT_MS,
    'dispatch succeeded',
  );
  stageOk('dispatch');

  // --- delivery: branch pushed to origin with the stub output ----------------
  stage = 'delivery';
  const deliveryBranch = `orchestrator/${dispatchId}`;
  let originSha;
  try {
    originSha = git(originDir, ['rev-parse', '--verify', deliveryBranch]);
  } catch {
    throw new Error(`origin is missing delivery branch ${deliveryBranch}`);
  }
  // smoke.txt content is a stub-mode assertion only; real CLIs may write
  // anything (or nothing) as long as the delivery branch is pushed.
  if (!REAL_CLI) {
    const shown = git(originDir, ['show', `${deliveryBranch}:smoke.txt`]);
    assert(
      shown.includes(SMOKE_CONTENT.trim()),
      'delivery branch smoke.txt does not contain the stub content',
    );
  }

  const runRow = await waitFor(
    async () => {
      const row = db
        .prepare(
          'SELECT * FROM runs WHERE dispatchId = ? ORDER BY createdAt ASC, rowid ASC LIMIT 1',
        )
        .get(dispatchId);
      if (!row?.evidenceJson) return null;
      const evidence = JSON.parse(row.evidenceJson);
      return evidence?.delivery ? evidence : null;
    },
    30000,
    'run evidence delivery',
  );
  const delivery = runRow.delivery;
  assert(delivery.pushed === true, 'run evidence delivery.pushed is not true');
  assert(
    delivery.commitSha === originSha,
    `run evidence commitSha ${delivery.commitSha} != origin branch sha ${originSha}`,
  );
  assert(
    delivery.branch === deliveryBranch,
    `run evidence branch ${delivery.branch} != ${deliveryBranch}`,
  );
  stageOk('delivery');

  // --- tracking workspace: HEAD equals the delivery sha ----------------------
  stage = 'workspace';
  const workspace = await waitFor(
    async () => {
      const res = await api(
        base,
        'GET',
        `/api/v1/projects/${projectId}/workspace`,
        undefined,
        authHeaders,
      );
      if (res.status !== 200 || !res.body) return null;
      if (res.body.status === 'failed') {
        throw new Error(`tracking workspace failed: ${res.body.error || 'unknown error'}`);
      }
      return res.body.status === 'ready' && res.body.headSha === originSha
        ? res.body
        : null;
    },
    30000,
    'tracking workspace ready at delivery sha',
  );
  assert(
    workspace.headSha === originSha,
    `tracking HEAD ${workspace.headSha} != delivery sha ${originSha}`,
  );
  if (!REAL_CLI) {
    const trackingFile = join(workspaceDir, projectId, 'clone', 'smoke.txt');
    assert(
      existsSync(trackingFile) && readFileSync(trackingFile, 'utf8').includes(SMOKE_CONTENT.trim()),
      'tracking clone is missing smoke.txt with the stub content',
    );
  }
  stageOk('workspace');

  console.log('SMOKE OK');
}

async function cleanup() {
  if (daemon) {
    try {
      await daemon.stop();
    } catch {
      // Best-effort cleanup; the stage result already stands.
    }
    daemon = null;
  }
  if (hub) {
    try {
      await new Promise((resolve) => hub.close(resolve));
    } catch {
      // Best-effort cleanup.
    }
    hub = null;
  }
  if (httpServer) {
    try {
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    } catch {
      // Best-effort cleanup.
    }
    httpServer = null;
  }
  if (workspaces) {
    try {
      await workspaces.whenIdle();
    } catch {
      // Best-effort cleanup.
    }
    workspaces = null;
  }
  if (db) {
    try {
      db.close();
    } catch {
      // Best-effort cleanup.
    }
    db = null;
  }
  if (tmp) {
    if (process.env.SMOKE_KEEP === '1') {
      console.log(`[smoke] keeping tmp dir ${tmp}`);
    } else {
      rmSync(tmp, { recursive: true, force: true });
    }
    tmp = null;
  }
}

// Real-CLI preflight runs before any server/dispatch exists: a missing or
// unauthenticated CLI must fail fast with exit 2, not strand a dispatch.
if (REAL_CLI) {
  const ok = await preflightRealCli();
  if (!ok) {
    console.error(
      `[smoke] FAILED preflight: "${REAL_CLI_BIN}" (${REAL_CLI}) --version failed; the CLI is not available or not authenticated.`,
    );
    console.error(
      `Install the ${REAL_CLI} CLI, complete its login/auth as the service user (e.g. \`${REAL_CLI} auth login\` or the provider API key env), then rerun.`,
    );
    process.exit(2);
  }
  stageOk('preflight');
}

try {
  await run();
} catch (error) {
  exitCode = 1;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[smoke] FAILED ${stage}: ${message}`);
} finally {
  await cleanup();
}
if (exitCode !== 0) {
  process.exit(1);
}
