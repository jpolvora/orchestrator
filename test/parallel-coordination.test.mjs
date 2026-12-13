import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveWorkerConfig } from '../dist/worker/config.js';
import { WorkerDaemon } from '../dist/worker/loop.js';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

const ADMIN_PASSWORD = 'test-parallel-password';
const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startHarness({ auth = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-parallel-'));
  const dbPath = join(dir, 'test.db');
  const db = openDatabase(dbPath);
  const { httpServer, hub } = createOrchestratorServer(
    db,
    auth ? { adminPassword: ADMIN_PASSWORD } : {},
  );
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    db,
    dbPath,
    hub,
    dir,
    httpServer,
    port,
    base: `http://127.0.0.1:${port}`,
    async stop({ keepDir = false } = {}) {
      await new Promise((resolve) => hub.close(resolve));
      await new Promise((resolve) => {
        httpServer.close(resolve);
        httpServer.closeAllConnections();
      });
      db.close();
      if (!keepDir) {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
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

async function loginSession(harness) {
  const response = await api(harness.base, 'POST', '/api/v1/auth/login', {
    password: ADMIN_PASSWORD,
  });
  assert.equal(response.status, 200);
  const setCookie =
    response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie');
  return { token: response.body.token, cookie: setCookie.split(';')[0] };
}

async function setupApprovedWorker(harness, session, name) {
  const sub = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
    name,
    capabilities: ['opencode'],
  });
  assert.equal(sub.status, 201);
  const approved = await api(
    harness.base,
    'POST',
    `/api/v1/workers/${sub.body.id}/approve`,
    undefined,
    { cookie: session.cookie },
  );
  assert.equal(approved.status, 200);
  return { worker: approved.body.worker, key: approved.body.key };
}

async function createProjectTaskDispatch(harness, session, title) {
  if (!harness.project) {
    const project = await api(
      harness.base,
      'POST',
      '/api/v1/projects',
      { name: 'parallel' },
      { cookie: session.cookie },
    );
    assert.equal(project.status, 201);
    harness.project = project.body;
  }
  const task = await api(
    harness.base,
    'POST',
    `/api/v1/projects/${harness.project.id}/tasks`,
    { title, specMarkdown: `# ${title} spec` },
    { cookie: session.cookie },
  );
  assert.equal(task.status, 201);
  const dispatch = await api(
    harness.base,
    'POST',
    `/api/v1/tasks/${task.body.id}/dispatch`,
    {},
    { cookie: session.cookie },
  );
  assert.equal(dispatch.status, 201);
  return { task: task.body, dispatch: dispatch.body };
}

async function waitFor(fn, timeoutMs = 20000, intervalMs = 50) {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) {
      return value;
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await sleep(intervalMs);
  }
}

async function dispatchStatus(harness, session, dispatchId, headers = {}) {
  const response = await api(harness.base, 'GET', '/api/v1/dispatches', undefined, {
    cookie: session.cookie,
    ...headers,
  });
  assert.equal(response.status, 200);
  return response.body.find((entry) => entry.id === dispatchId)?.status ?? null;
}

function markProjectReady(harness, workerId, projectId) {
  const ts = new Date().toISOString();
  harness.db
    .prepare(
      `INSERT INTO worker_projects (workerId, projectId, status, headSha, error, createdAt, updatedAt)
       VALUES (?, ?, 'ready', 'fake-head-sha', NULL, ?, ?)
       ON CONFLICT(workerId, projectId) DO UPDATE SET status = 'ready', headSha = 'fake-head-sha', updatedAt = excluded.updatedAt`,
    )
    .run(workerId, projectId, ts, ts);
}

function makeFakeProjectManager(dataDir) {
  return {
    async prepareProject() {
      return { headSha: 'fake-head-sha' };
    },
    hasClone() {
      return true;
    },
    async prepareRunWorktree(project, runId) {
      const workdir = join(dataDir, 'projects', project.id, 'worktrees', runId);
      mkdirSync(workdir, { recursive: true });
      return { workdir, headSha: 'fake-head-sha' };
    },
    async captureFilesChanged() {
      return [];
    },
    async deliverWorktree(_project, { baseSha }) {
      return { branch: null, commitSha: baseSha, pushed: false };
    },
    async removeWorktree(project, runId) {
      rmSync(join(dataDir, 'projects', project.id, 'worktrees', runId), {
        recursive: true,
        force: true,
      });
    },
  };
}

function makeConfig(harness, { dataDir, key = null, name = 'test-worker', slots = '1', poll = 50, heartbeat = 100 }) {
  const base = resolveWorkerConfig({
    ORCHESTRATOR_URL: harness.base,
    WORKER_NAME: name,
    WORKER_DATA_DIR: dataDir,
    WORKER_CAPABILITIES: 'opencode',
    WORKER_SLOTS: slots,
    ...(key ? { WORKER_KEY: key } : {}),
  });
  return { ...base, pollIntervalMs: poll, heartbeatIntervalMs: heartbeat };
}

const overlap = { active: 0, peak: 0 };

class MarkerRunner {
  agentType = 'opencode';
  constructor(marker) {
    this.marker = marker;
  }
  async checkAvailable() {}
  async run(_prompt, _workdir, onChunk) {
    overlap.active += 1;
    overlap.peak = Math.max(overlap.peak, overlap.active);
    try {
      onChunk(this.marker);
      await sleep(800);
      return { exitCode: 0, summary: this.marker, filesChanged: [] };
    } finally {
      overlap.active -= 1;
    }
  }
}

function runLogs(db, runId) {
  return db
    .prepare('SELECT chunk FROM run_logs WHERE runId = ? ORDER BY createdAt ASC, rowid ASC')
    .all(runId)
    .map((row) => row.chunk)
    .join('');
}

test('AC1 two dispatches run concurrently on two workers without log cross-talk', async () => {
  overlap.active = 0;
  overlap.peak = 0;
  const harness = await startHarness();
  const dataDirA = mkdtempSync(join(tmpdir(), 'orchestrator-parallel-a-'));
  const dataDirB = mkdtempSync(join(tmpdir(), 'orchestrator-parallel-b-'));
  let daemonA;
  let daemonB;
  try {
    const session = await loginSession(harness);
    const workerA = await setupApprovedWorker(harness, session, 'parallel-a');
    const workerB = await setupApprovedWorker(harness, session, 'parallel-b');
    writeFileSync(
      join(dataDirA, 'identity.json'),
      JSON.stringify({ workerId: workerA.worker.id, workerKey: workerA.key, name: 'parallel-a' }),
    );
    writeFileSync(
      join(dataDirB, 'identity.json'),
      JSON.stringify({ workerId: workerB.worker.id, workerKey: workerB.key, name: 'parallel-b' }),
    );

    const first = await createProjectTaskDispatch(harness, session, 'parallel-one');
    const second = await createProjectTaskDispatch(harness, session, 'parallel-two');
    markProjectReady(harness, workerA.worker.id, harness.project.id);
    markProjectReady(harness, workerB.worker.id, harness.project.id);

    daemonA = new WorkerDaemon({
      config: makeConfig(harness, { dataDir: dataDirA, key: workerA.key, name: 'parallel-a' }),
      runnerFactory: () => new MarkerRunner('CONCURRENT-ALPHA-00004'),
      projectManager: makeFakeProjectManager(dataDirA),
    });
    daemonB = new WorkerDaemon({
      config: makeConfig(harness, { dataDir: dataDirB, key: workerB.key, name: 'parallel-b' }),
      runnerFactory: () => new MarkerRunner('CONCURRENT-BETA-00004'),
      projectManager: makeFakeProjectManager(dataDirB),
    });
    await daemonA.start();
    await daemonB.start();

    await waitFor(async () =>
      (await dispatchStatus(harness, session, first.dispatch.id)) === 'succeeded' &&
      (await dispatchStatus(harness, session, second.dispatch.id)) === 'succeeded'
        ? true
        : null,
    );

    assert.equal(overlap.peak, 2, `both workers must run at once, peak was ${overlap.peak}`);

    const runA = harness.db
      .prepare('SELECT * FROM runs WHERE dispatchId = ?')
      .get(first.dispatch.id);
    const runB = harness.db
      .prepare('SELECT * FROM runs WHERE dispatchId = ?')
      .get(second.dispatch.id);
    assert.ok(runA && runB);
    assert.notEqual(runA.id, runB.id);
    assert.equal(runA.status, 'succeeded');
    assert.equal(runB.status, 'succeeded');

    const logsA = runLogs(harness.db, runA.id);
    const logsB = runLogs(harness.db, runB.id);
    assert.ok(logsA.includes('CONCURRENT-ALPHA-00004'), `run A logs must carry its own marker, got ${JSON.stringify(logsA)}`);
    assert.ok(!logsA.includes('CONCURRENT-BETA-00004'), `run A logs must not contain worker B output, got ${JSON.stringify(logsA)}`);
    assert.ok(logsB.includes('CONCURRENT-BETA-00004'), `run B logs must carry its own marker, got ${JSON.stringify(logsB)}`);
    assert.ok(!logsB.includes('CONCURRENT-ALPHA-00004'), `run B logs must not contain worker A output, got ${JSON.stringify(logsB)}`);
  } finally {
    if (daemonA) {
      await daemonA.stop();
    }
    if (daemonB) {
      await daemonB.stop();
    }
    rmSync(dataDirA, { recursive: true, force: true });
    rmSync(dataDirB, { recursive: true, force: true });
    await harness.stop();
  }
});

test('AC2 a competing claim on a running dispatch returns HTTP 409', async () => {
  const harness = await startHarness();
  try {
    const session = await loginSession(harness);
    const workerA = await setupApprovedWorker(harness, session, 'claim-a');
    const workerB = await setupApprovedWorker(harness, session, 'claim-b');
    const { dispatch } = await createProjectTaskDispatch(harness, session, 'contended');
    markProjectReady(harness, workerA.worker.id, harness.project.id);
    markProjectReady(harness, workerB.worker.id, harness.project.id);

    const first = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
      { authorization: `Bearer ${workerA.key}` },
    );
    assert.equal(first.status, 200);
    assert.equal(first.body.dispatch.status, 'claimed');

    const competing = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
      { authorization: `Bearer ${workerB.key}` },
    );
    assert.equal(competing.status, 409);
    assert.equal(competing.body.error, 'claim_conflict');
    assert.equal(competing.body.dispatchId, dispatch.id);

    const repeat = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
      { authorization: `Bearer ${workerA.key}` },
    );
    assert.equal(repeat.status, 409);
    assert.equal(repeat.body.error, 'claim_conflict');
  } finally {
    await harness.stop();
  }
});

test('AC4 orchestrator restart recovers queued plus running dispatch states from SQLite', async () => {
  const harness = await startHarness();
  try {
    const session = await loginSession(harness);
    const worker = await setupApprovedWorker(harness, session, 'restart-worker');
    const auth = { authorization: `Bearer ${worker.key}` };

    const running = await createProjectTaskDispatch(harness, session, 'survives-restart');
    const queued = await createProjectTaskDispatch(harness, session, 'stays-queued');
    markProjectReady(harness, worker.worker.id, harness.project.id);

    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${running.dispatch.id}/claim`,
      {},
      auth,
    );
    assert.equal(claim.status, 200);
    const runId = claim.body.run.id;

    const log = await api(
      harness.base,
      'POST',
      `/api/v1/runs/${runId}/logs`,
      { chunk: 'restart-durable-chunk' },
      auth,
    );
    assert.equal(log.status, 201);

    const dbPath = harness.dbPath;
    const runningId = running.dispatch.id;
    const queuedId = queued.dispatch.id;
    await harness.stop({ keepDir: true });

    // Simulate `systemctl restart`: reopen the same SQLite file in a new process.
    const reopened = openDatabase(dbPath);
    try {
      assert.equal(
        reopened.pragma('journal_mode', { simple: true }),
        'wal',
        'SQLite must stay in WAL mode for restart durability',
      );
      assert.equal(
        reopened.prepare('SELECT status FROM dispatches WHERE id = ?').get(runningId).status,
        'claimed',
      );
      assert.equal(
        reopened.prepare('SELECT status FROM dispatches WHERE id = ?').get(queuedId).status,
        'queued',
      );
      assert.equal(
        reopened.prepare('SELECT status FROM runs WHERE dispatchId = ?').get(runningId).status,
        'running',
      );
      assert.ok(
        reopened
          .prepare('SELECT chunk FROM run_logs WHERE runId = ?')
          .all(runId)
          .some((row) => row.chunk === 'restart-durable-chunk'),
        'run logs must survive restart',
      );

      const { httpServer, hub } = createOrchestratorServer(reopened);
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const { port } = httpServer.address();
      const base = `http://127.0.0.1:${port}`;
      try {
        const recoveredRunning = await api(base, 'GET', `/api/v1/dispatches/${runningId}`);
        assert.equal(recoveredRunning.status, 200);
        assert.equal(recoveredRunning.body.status, 'claimed');

        const recoveredQueued = await api(base, 'GET', `/api/v1/dispatches/${queuedId}`);
        assert.equal(recoveredQueued.status, 200);
        assert.equal(recoveredQueued.body.status, 'queued');

        const recoveredRun = await api(base, 'GET', `/api/v1/runs/by-dispatch/${runningId}`);
        assert.equal(recoveredRun.status, 200);
        assert.equal(recoveredRun.body.status, 'running');

        const recoveredLogs = await api(base, 'GET', `/api/v1/runs/${runId}/logs`);
        assert.equal(recoveredLogs.status, 200);
        assert.ok(
          recoveredLogs.body.logs.some((entry) => entry.chunk === 'restart-durable-chunk'),
        );

        // The queued dispatch is still actionable after restart.
        const reclaim = await api(base, 'POST', `/api/v1/dispatches/${queuedId}/claim`, {});
        assert.equal(reclaim.status, 200);
        assert.equal(reclaim.body.dispatch.status, 'claimed');
      } finally {
        await new Promise((resolve) => hub.close(resolve));
        await new Promise((resolve) => {
          httpServer.close(resolve);
          httpServer.closeAllConnections();
        });
      }
    } finally {
      reopened.close();
    }
    rmSync(harness.dir, { recursive: true, force: true });
  } catch (error) {
    try {
      rmSync(harness.dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup after a mid-test failure.
    }
    throw error;
  }
});

test('AC3 systemd units exist for orchestrator plus worker with restart on failure', () => {
  const systemdDir = join(TEST_DIR, '..', 'systemd');
  const orchestratorUnit = readFileSync(join(systemdDir, 'orchestrator.service'), 'utf8');
  const workerUnit = readFileSync(join(systemdDir, 'orchestrator-worker.service'), 'utf8');
  const orchestratorEnv = readFileSync(join(systemdDir, 'orchestrator.env.example'), 'utf8');
  const workerEnv = readFileSync(join(systemdDir, 'worker.env.example'), 'utf8');

  assert.match(orchestratorUnit, /--role=orchestrator/);
  assert.match(orchestratorUnit, /Restart=on-failure/);
  assert.match(orchestratorUnit, /RestartSec=\d+/);
  assert.match(workerUnit, /--role=worker/);
  assert.match(workerUnit, /Restart=on-failure/);
  assert.match(workerUnit, /RestartSec=\d+/);

  assert.ok(orchestratorEnv.includes('ORCH_DB_PATH=/var/lib/orchestrator/'));
  assert.ok(workerEnv.includes('WORKER_SLOTS='));
});
