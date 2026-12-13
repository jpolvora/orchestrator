import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveWorkerConfig } from '../dist/worker/config.js';
import { WorkerDaemon } from '../dist/worker/loop.js';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

const ADMIN_PASSWORD = 'test-gate-00004-password';
const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const INDEX_PATH = join(TEST_DIR, '..', 'dist', 'index.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-gate-'));
  const dbPath = join(dir, 'test.db');
  const db = openDatabase(dbPath);
  const { httpServer, hub, workspaces } = createOrchestratorServer(db, {
    adminPassword: ADMIN_PASSWORD,
  });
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
      await workspaces.whenIdle();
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

async function setupApprovedWorker(harness, session, name, slots = 2) {
  const sub = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
    name,
    capabilities: ['opencode'],
    slots,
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
      { name: 'gate-00004' },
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

async function dispatchStatus(harness, session, dispatchId) {
  const response = await api(harness.base, 'GET', '/api/v1/dispatches', undefined, {
    cookie: session.cookie,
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

function makeConfig(harness, { dataDir, key = null, name = 'gate-worker', slots = '2', poll = 50, heartbeat = 100 }) {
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

function runLogs(db, runId) {
  return db
    .prepare('SELECT chunk FROM run_logs WHERE runId = ? ORDER BY createdAt ASC, rowid ASC')
    .all(runId)
    .map((row) => row.chunk)
    .join('');
}

test('00004-AC6 E2E project/task/dispatch/claim/logs/finish marks task done with evidence', async () => {
  const harness = await startHarness();
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'e2e-worker');
    const auth = { authorization: `Bearer ${key}` };
    const { task, dispatch } = await createProjectTaskDispatch(harness, session, 'e2e-docs');
    markProjectReady(harness, worker.id, harness.project.id);

    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
      auth,
    );
    assert.equal(claim.status, 200);
    assert.equal(claim.body.dispatch.status, 'claimed');
    const runId = claim.body.run.id;

    for (const chunk of ['e2e-chunk-one', 'e2e-chunk-two']) {
      const logged = await api(
        harness.base,
        'POST',
        `/api/v1/runs/${runId}/logs`,
        { chunk },
        auth,
      );
      assert.equal(logged.status, 201);
    }

    const finish = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/finish`,
      { summary: 'e2e complete', filesChanged: ['src/e2e.ts'], exitCode: 0 },
      auth,
    );
    assert.equal(finish.status, 200);
    assert.equal(finish.body.dispatch.status, 'succeeded');
    assert.equal(finish.body.task.status, 'done');
    assert.equal(finish.body.run.status, 'succeeded');

    const storedTask = await api(harness.base, 'GET', `/api/v1/tasks/${task.id}`, undefined, {
      cookie: session.cookie,
    });
    assert.equal(storedTask.status, 200);
    assert.equal(storedTask.body.status, 'done');

    const storedRun = await api(harness.base, 'GET', `/api/v1/runs/by-dispatch/${dispatch.id}`, undefined, {
      cookie: session.cookie,
    });
    assert.equal(storedRun.status, 200);
    assert.equal(storedRun.body.status, 'succeeded');
    assert.deepEqual(storedRun.body.evidence, {
      summary: 'e2e complete',
      filesChanged: ['src/e2e.ts'],
      exitCode: 0,
    });

    const logs = await api(harness.base, 'GET', `/api/v1/runs/${runId}/logs`, undefined, {
      cookie: session.cookie,
    });
    assert.equal(logs.status, 200);
    assert.deepEqual(
      logs.body.logs.map((entry) => entry.chunk),
      ['e2e-chunk-one', 'e2e-chunk-two'],
    );
    assert.ok(harness.db.prepare('SELECT * FROM workers WHERE id = ?').get(worker.id));
  } finally {
    await harness.stop();
  }
});

function waitForJsonLine(child, predicate, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('exit', onExit);
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    const onStdout = (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (predicate(parsed)) {
            finish(null, parsed);
            return;
          }
        } catch {
          // Ignore non-JSON output.
        }
      }
    };
    const onStderr = (chunk) => {
      stderr += chunk.toString();
    };
    const onExit = (code) => {
      finish(new Error(`Child exited with ${code} before expected log; ${stderr}`));
    };
    const timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for child log; stderr: ${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('exit', onExit);
  });
}

async function stopChild(child) {
  child.kill('SIGTERM');
  if (child.exitCode !== null) {
    return;
  }
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    sleep(3000).then(() => child.kill('SIGKILL')),
  ]);
}

test('00004-AC7 role orchestrator plus role worker completes subscribe/approve/poll/claim/finish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-gate-install-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-gate-worker-'));
  const orchestrator = spawn(process.execPath, [INDEX_PATH, '--role=orchestrator'], {
    env: {
      ...process.env,
      ORCH_ROLE: '',
      ORCH_PORT: '0',
      ORCH_DB_PATH: join(dir, 'install.db'),
      ORCHESTRATOR_ADMIN_PASSWORD: ADMIN_PASSWORD,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemon;
  try {
    const listening = await waitForJsonLine(
      orchestrator,
      (entry) => entry.event === 'listening',
    );
    assert.equal(listening.role, 'orchestrator');
    assert.ok(listening.port > 0);
    const base = `http://127.0.0.1:${listening.port}`;

    const login = await api(base, 'POST', '/api/v1/auth/login', {
      password: ADMIN_PASSWORD,
    });
    assert.equal(login.status, 200);
    const cookie = login.headers
      .getSetCookie?.()[0]
      ?.split(';')[0] ?? login.headers.get('set-cookie').split(';')[0];

    const sub = await api(base, 'POST', '/api/v1/workers/subscribe', {
      name: 'install-worker',
      capabilities: ['opencode'],
    });
    assert.equal(sub.status, 201);
    assert.equal(sub.body.status, 'pending');

    const approved = await api(base, 'POST', `/api/v1/workers/${sub.body.id}/approve`, undefined, {
      cookie,
    });
    assert.equal(approved.status, 200);
    const key = approved.body.key;
    assert.ok(typeof key === 'string' && key.length > 20);

    const emptyPoll = await api(base, 'GET', '/api/v1/dispatches/next?capabilities=opencode', undefined, {
      authorization: `Bearer ${key}`,
    });
    assert.equal(emptyPoll.status, 204);

    const project = await api(base, 'POST', '/api/v1/projects', { name: 'install', repoUrl: 'https://example.invalid/install.git' }, { cookie });
    assert.equal(project.status, 201);
    const prepared = await api(
      base,
      'POST',
      `/api/v1/projects/${project.body.id}/prepare`,
      { workerId: sub.body.id },
      { cookie },
    );
    assert.equal(prepared.status, 200);
    const task = await api(
      base,
      'POST',
      `/api/v1/projects/${project.body.id}/tasks`,
      { title: 'install-work', specMarkdown: '# install-work spec' },
      { cookie },
    );
    assert.equal(task.status, 201);
    const dispatch = await api(base, 'POST', `/api/v1/tasks/${task.body.id}/dispatch`, {}, { cookie });
    assert.equal(dispatch.status, 201);

    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: sub.body.id, workerKey: key, name: 'install-worker' }),
    );
    const config = resolveWorkerConfig({
      ORCHESTRATOR_URL: base,
      WORKER_NAME: 'install-worker',
      WORKER_DATA_DIR: dataDir,
      WORKER_CAPABILITIES: 'opencode',
      WORKER_SLOTS: '2',
      WORKER_KEY: key,
    });
    daemon = new WorkerDaemon({
      config: { ...config, pollIntervalMs: 50, heartbeatIntervalMs: 100 },
      projectManager: makeFakeProjectManager(dataDir),
      runnerFactory: () => ({
        agentType: 'opencode',
        async checkAvailable() {},
        async run(_prompt, _workdir, onChunk) {
          onChunk('install-marker');
          return { exitCode: 0, summary: 'installed', filesChanged: [] };
        },
      }),
    });
    await daemon.start();

    await waitFor(async () => {
      const current = await api(base, 'GET', '/api/v1/dispatches', undefined, { cookie });
      return current.body.find((entry) => entry.id === dispatch.body.id)?.status === 'succeeded'
        ? true
        : null;
    });
    assert.equal(daemon.lastRun?.status, 'succeeded');
    assert.equal(daemon.lastRun?.dispatchId, dispatch.body.id);
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    if (orchestrator.exitCode === null) {
      await stopChild(orchestrator);
    }
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

const gateOverlap = { active: 0, peak: 0 };

class TitleMarkerRunner {
  agentType = 'opencode';
  workdirs = new Map();
  async checkAvailable() {}
  async run(prompt, workdir, onChunk) {
    gateOverlap.active += 1;
    gateOverlap.peak = Math.max(gateOverlap.peak, gateOverlap.active);
    try {
      const marker = prompt.includes('gate-alpha') ? 'GATE-ALPHA-00004' : 'GATE-BETA-00004';
      this.workdirs.set(marker, workdir);
      onChunk(marker);
      await sleep(600);
      return { exitCode: 0, summary: marker, filesChanged: [] };
    } finally {
      gateOverlap.active -= 1;
    }
  }
}

test('00004-AC8 one worker with 2 slots runs two dispatches concurrently with isolated logs and workdirs', async () => {
  gateOverlap.active = 0;
  gateOverlap.peak = 0;
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-gate-slots-'));
  let daemon;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'two-slot-worker', 2);
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: worker.id, workerKey: key, name: 'two-slot-worker' }),
    );

    const first = await createProjectTaskDispatch(harness, session, 'gate-alpha');
    const second = await createProjectTaskDispatch(harness, session, 'gate-beta');
    markProjectReady(harness, worker.id, harness.project.id);

    const runner = new TitleMarkerRunner();
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key, name: 'two-slot-worker', slots: '2' }),
      runnerFactory: () => runner,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await daemon.start();

    await waitFor(async () =>
      (await dispatchStatus(harness, session, first.dispatch.id)) === 'succeeded' &&
      (await dispatchStatus(harness, session, second.dispatch.id)) === 'succeeded'
        ? true
        : null,
    );

    assert.equal(gateOverlap.peak, 2, `both slots must run at once, peak was ${gateOverlap.peak}`);

    const runA = harness.db.prepare('SELECT * FROM runs WHERE dispatchId = ?').get(first.dispatch.id);
    const runB = harness.db.prepare('SELECT * FROM runs WHERE dispatchId = ?').get(second.dispatch.id);
    assert.ok(runA && runB);
    assert.notEqual(runA.id, runB.id);

    const logsA = runLogs(harness.db, runA.id);
    const logsB = runLogs(harness.db, runB.id);
    assert.ok(logsA.includes('GATE-ALPHA-00004'), `run A logs must carry its own marker, got ${JSON.stringify(logsA)}`);
    assert.ok(!logsA.includes('GATE-BETA-00004'), `run A logs must not contain the other run output, got ${JSON.stringify(logsA)}`);
    assert.ok(logsB.includes('GATE-BETA-00004'), `run B logs must carry its own marker, got ${JSON.stringify(logsB)}`);
    assert.ok(!logsB.includes('GATE-ALPHA-00004'), `run B logs must not contain the other run output, got ${JSON.stringify(logsB)}`);

    const dirA = runner.workdirs.get('GATE-ALPHA-00004');
    const dirB = runner.workdirs.get('GATE-BETA-00004');
    assert.ok(dirA && dirB);
    assert.notEqual(dirA, dirB);
    assert.ok(dirA.endsWith(runA.id), `workdir must be isolated per run, got ${dirA}`);
    assert.ok(dirB.endsWith(runB.id), `workdir must be isolated per run, got ${dirB}`);
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((value) => {
    resolve = value;
  });
  return { promise, resolve };
}

const QUEUE_TITLES = ['q-one', 'q-two', 'q-three', 'q-four'];

class GatedRunner {
  agentType = 'opencode';
  started = [];
  constructor(gates) {
    this.gates = gates;
  }
  async checkAvailable() {}
  async run(prompt, _workdir, onChunk, signal) {
    const name = QUEUE_TITLES.find((title) => prompt.includes(title)) ?? 'unknown';
    this.started.push(name);
    onChunk(name);
    const gate = this.gates.get(name);
    if (!gate) {
      await sleep(50);
      return { exitCode: 0, summary: name, filesChanged: [] };
    }
    await Promise.race([
      gate.promise,
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    ]);
    return { exitCode: 0, summary: name, filesChanged: [] };
  }
}

test('00004-AC9 full slots keep extra dispatches queued and start the oldest on release', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-gate-queue-'));
  let daemon;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'queue-worker', 2);
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: worker.id, workerKey: key, name: 'queue-worker' }),
    );
    const auth = { authorization: `Bearer ${key}` };

    const dispatches = [];
    for (const title of QUEUE_TITLES) {
      dispatches.push((await createProjectTaskDispatch(harness, session, title)).dispatch);
    }
    const [one, two, three, four] = dispatches;
    markProjectReady(harness, worker.id, harness.project.id);

    const gates = new Map(QUEUE_TITLES.map((title) => [title, deferred()]));
    const runner = new GatedRunner(gates);
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key, name: 'queue-worker', slots: '2' }),
      runnerFactory: () => runner,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await daemon.start();

    await waitFor(() => (runner.started.length >= 2 ? true : null));
    assert.deepEqual(new Set(runner.started), new Set(['q-one', 'q-two']));
    assert.equal(await dispatchStatus(harness, session, three.id), 'queued');
    assert.equal(await dispatchStatus(harness, session, four.id), 'queued');

    const full = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      auth,
    );
    assert.equal(full.status, 204);

    gates.get('q-one').resolve();
    await waitFor(() => (runner.started.includes('q-three') ? true : null));
    assert.equal(await dispatchStatus(harness, session, four.id), 'queued');

    gates.get('q-two').resolve();
    gates.get('q-three').resolve();
    gates.get('q-four').resolve();
    await waitFor(async () => {
      const statuses = await Promise.all(dispatches.map((entry) => dispatchStatus(harness, session, entry.id)));
      return statuses.every((status) => status === 'succeeded') ? true : null;
    });

    assert.ok(
      runner.started.indexOf('q-three') < runner.started.indexOf('q-four'),
      `oldest queued dispatch must start first, got ${JSON.stringify(runner.started)}`,
    );
    assert.ok(runner.started.indexOf('q-three') > runner.started.indexOf('q-one'));
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('00004-AC10 cancel of queued dispatch never runs; cancel of running dispatch frees the slot for the next', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-gate-cancel-'));
  let daemon;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'gate-cancel-worker', 2);
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: worker.id, workerKey: key, name: 'gate-cancel-worker' }),
    );

    const longA = await createProjectTaskDispatch(harness, session, 'k-long-a');
    const longB = await createProjectTaskDispatch(harness, session, 'k-long-b');
    const next = await createProjectTaskDispatch(harness, session, 'k-next');
    const queued = await createProjectTaskDispatch(harness, session, 'k-never');
    markProjectReady(harness, worker.id, harness.project.id);

    let abortedLongA = false;
    const gates = new Map([['k-long-b', deferred()]]);
    const runner = {
      agentType: 'opencode',
      started: [],
      async checkAvailable() {},
      async run(prompt, _workdir, onChunk, signal) {
        const name = ['k-long-a', 'k-long-b', 'k-next', 'k-never'].find((title) =>
          prompt.includes(title),
        ) ?? 'unknown';
        this.started.push(name);
        onChunk(name);
        if (name === 'k-long-a') {
          await new Promise((resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                abortedLongA = true;
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
          return { exitCode: 0, summary: name, filesChanged: [] };
        }
        const gate = gates.get(name);
        if (gate) {
          await gate.promise;
        } else {
          await sleep(50);
        }
        return { exitCode: 0, summary: name, filesChanged: [] };
      },
    };
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key, name: 'gate-cancel-worker', slots: '2' }),
      runnerFactory: () => runner,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await daemon.start();

    await waitFor(() =>
      runner.started.includes('k-long-a') && runner.started.includes('k-long-b') ? true : null,
    );

    const cancelQueued = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${queued.dispatch.id}/cancel`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(cancelQueued.status, 200);
    assert.equal(cancelQueued.body.dispatch.status, 'cancelled');

    const cancelRunning = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${longA.dispatch.id}/cancel`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(cancelRunning.status, 200);
    assert.equal(cancelRunning.body.dispatch.status, 'cancelled');
    assert.equal(cancelRunning.body.run.status, 'cancelled');

    await waitFor(() => (abortedLongA ? true : null));
    await waitFor(() => (runner.started.includes('k-next') ? true : null));
    await waitFor(() => (daemon.activeDispatchIds().length <= 1 ? true : null));
    assert.equal(await dispatchStatus(harness, session, queued.dispatch.id), 'cancelled');

    gates.get('k-long-b').resolve();
    await waitFor(async () =>
      (await dispatchStatus(harness, session, longB.dispatch.id)) === 'succeeded' &&
      (await dispatchStatus(harness, session, next.dispatch.id)) === 'succeeded'
        ? true
        : null,
    );

    assert.ok(!runner.started.includes('k-never'), `cancelled queued dispatch must never run, got ${JSON.stringify(runner.started)}`);
    assert.equal(
      harness.db.prepare('SELECT COUNT(*) AS count FROM runs WHERE dispatchId = ?').get(queued.dispatch.id).count,
      0,
    );
    assert.equal(await dispatchStatus(harness, session, longA.dispatch.id), 'cancelled');
    assert.equal(
      harness.db.prepare('SELECT status FROM runs WHERE dispatchId = ?').get(longA.dispatch.id).status,
      'cancelled',
    );
    assert.equal(daemon.slotStatus().busy, 0);
    assert.equal(daemon.lastRun?.status, 'succeeded');

    const secondCancel = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${longA.dispatch.id}/cancel`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(secondCancel.status, 409);
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});
