import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { buildPrompt, createRunner, UnknownAgentTypeError } from '../dist/worker/agent-runner.js';
import { resolveWorkerConfig } from '../dist/worker/config.js';
import { loadIdentity } from '../dist/worker/identity.js';
import { WorkerDaemon } from '../dist/worker/loop.js';
import { realWorkerClient } from '../dist/worker/client.js';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

const ADMIN_PASSWORD = 'test-worker-password';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startHarness({ auth = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-worker-'));
  const db = openDatabase(join(dir, 'test.db'));
  const { httpServer, hub } = createOrchestratorServer(
    db,
    auth ? { adminPassword: ADMIN_PASSWORD } : {},
  );
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    db,
    hub,
    port,
    dir,
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    async stop() {
      await new Promise((resolve) => hub.close(resolve));
      await new Promise((resolve) => {
        httpServer.close(resolve);
        httpServer.closeAllConnections();
      });
      db.close();
      rmSync(dir, { recursive: true, force: true });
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
    response.headers.getSetCookie?.()?.[0] ?? response.headers.get('set-cookie');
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

async function createProject(harness, session, name = 'homelab') {
  const response = await api(
    harness.base,
    'POST',
    '/api/v1/projects',
    { name },
    { cookie: session.cookie },
  );
  assert.equal(response.status, 201);
  return response.body;
}

async function createTask(harness, session, projectId, title = 'task') {
  const response = await api(
    harness.base,
    'POST',
    `/api/v1/projects/${projectId}/tasks`,
    { title, specMarkdown: `# ${title} spec` },
    { cookie: session.cookie },
  );
  assert.equal(response.status, 201);
  return response.body;
}

async function dispatchTask(harness, session, taskId, extraBody = {}) {
  const response = await api(
    harness.base,
    'POST',
    `/api/v1/tasks/${taskId}/dispatch`,
    { ...extraBody },
    { cookie: session.cookie },
  );
  assert.equal(response.status, 201);
  return response.body;
}

async function waitFor(fn, timeoutMs = 15000, intervalMs = 50) {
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

function makeConfig(harness, { dataDir, key = null, name = 'test-worker', poll = 150, heartbeat = 200 }) {
  const base = resolveWorkerConfig({
    ORCHESTRATOR_URL: harness.base,
    WORKER_NAME: name,
    WORKER_DATA_DIR: dataDir,
    WORKER_CAPABILITIES: 'opencode',
    ...(key ? { WORKER_KEY: key } : {}),
  });
  return { ...base, pollIntervalMs: poll, heartbeatIntervalMs: heartbeat };
}

class FakeSuccessRunner {
  agentType = 'opencode';
  record = {};
  constructor(stayAliveMs = 700) {
    this.stayAliveMs = stayAliveMs;
  }
  async checkAvailable() {}
  async run(prompt, workdir, onChunk) {
    this.record.prompt = prompt;
    this.record.workdir = workdir;
    onChunk('hello ');
    await sleep(50);
    onChunk('world');
    await sleep(this.stayAliveMs);
    onChunk('done');
    return { exitCode: 0, summary: 'did the thing', filesChanged: ['src/a.ts'] };
  }
}

test('worker poll/claim/runner-handoff/heartbeat/log/finish against the real server', async () => {
  const harness = await startHarness({ auth: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-worker-data-'));
  let daemon;
  let socket;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'pull-worker');
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: worker.id, workerKey: key, name: 'pull-worker' }),
    );

    const messages = [];
    socket = new WebSocket(`${harness.wsBase}/ws?token=${encodeURIComponent(session.token)}`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS open timed out')), 3000);
      socket.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    const project = await createProject(harness, session);
    markProjectReady(harness, worker.id, project.id);
    const agyTask = await createTask(harness, session, project.id, 'agy-work');
    const agyDispatch = await dispatchTask(harness, session, agyTask.id, { agentType: 'agy' });
    const task = await createTask(harness, session, project.id, 'opencode-work');
    const dispatch = await dispatchTask(harness, session, task.id);

    const runner = new FakeSuccessRunner(700);
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key }),
      runnerFactory: () => runner,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await daemon.start();

    await waitFor(async () => (await dispatchStatus(harness, session, dispatch.id)) === 'succeeded');
    const finalStatus = await dispatchStatus(harness, session, dispatch.id);
    assert.equal(finalStatus, 'succeeded');
    // Capability filter: the agy dispatch must stay queued untouched.
    assert.equal(await dispatchStatus(harness, session, agyDispatch.id), 'queued');

    const runRow = harness.db
      .prepare('SELECT * FROM runs WHERE dispatchId = ?')
      .get(dispatch.id);
    assert.equal(runRow.status, 'succeeded');
    assert.equal(runRow.exitCode, 0);
    // Runner self-reported filesChanged is ignored; the (empty) git capture wins.
    assert.deepEqual(JSON.parse(runRow.evidenceJson), {
      summary: 'did the thing',
      filesChanged: [],
      exitCode: 0,
      delivery: { branch: null, commitSha: 'fake-head-sha', pushed: false },
    });

    // Runner handoff: prompt carries task title/spec, workdir is the per-run worktree.
    assert.match(runner.record.prompt, /opencode-work/);
    assert.match(runner.record.prompt, /# opencode-work spec/);
    assert.ok(
      runner.record.workdir.startsWith(
        join(dataDir, 'projects', project.id, 'worktrees'),
      ),
    );
    assert.ok(runner.record.workdir.endsWith(runRow.id));

    // Log streaming persisted server-side.
    const logs = harness.db
      .prepare('SELECT chunk FROM run_logs WHERE runId = ? ORDER BY createdAt ASC, rowid ASC')
      .all(runRow.id)
      .map((row) => row.chunk)
      .join('');
    assert.ok(logs.includes('hello '), `expected streamed chunks, got ${JSON.stringify(logs)}`);
    assert.ok(logs.includes('world'));

    // Heartbeat + log observed over WS (server fans out REST calls).
    await waitFor(
      () =>
        messages.find(
          (event) => event.type === 'run:log' && event.payload.runId === runRow.id,
        ) ?? null,
    );
    await waitFor(
      () =>
        messages.find(
          (event) =>
            event.type === 'worker:heartbeat' && event.payload.workerId === worker.id,
        ) ?? null,
    );

    // Local record marked succeeded.
    assert.equal(daemon.lastRun?.status, 'succeeded');
    assert.equal(daemon.lastRun?.exitCode, 0);
    assert.equal(daemon.lastRun?.dispatchId, dispatch.id);
  } finally {
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('heartbeat failing three times terminates the agent and marks the run failed', async () => {
  const harness = await startHarness({ auth: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-worker-kill-'));
  let daemon;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'kill-worker');
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: worker.id, workerKey: key, name: 'kill-worker' }),
    );
    const project = await createProject(harness, session);
    markProjectReady(harness, worker.id, project.id);
    const task = await createTask(harness, session, project.id, 'doomed');
    const dispatch = await dispatchTask(harness, session, task.id);

    const flakyClient = {
      ...realWorkerClient,
      async postHeartbeat() {
        throw new Error('heartbeat boom');
      },
    };
    let aborted = false;
    const slowRunner = {
      agentType: 'opencode',
      async checkAvailable() {},
      async run(_prompt, _workdir, _onChunk, signal) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 10000);
          timer.unref?.();
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              clearTimeout(timer);
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
        return { exitCode: 0, summary: 'never', filesChanged: [] };
      },
    };
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key, poll: 100, heartbeat: 100 }),
      client: flakyClient,
      runnerFactory: () => slowRunner,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await daemon.start();

    await waitFor(() => daemon.lastRun?.status === 'failed' ? daemon.lastRun : null);
    assert.equal(aborted, true);
    assert.ok(daemon.consecutiveHeartbeatFailures >= 3);
    assert.equal(daemon.lastRun?.exitCode, 1);

    // Best-effort finish still reached the server (only heartbeat was stubbed).
    await waitFor(async () => (await dispatchStatus(harness, session, dispatch.id)) === 'failed');
    const runRow = harness.db
      .prepare('SELECT * FROM runs WHERE dispatchId = ?')
      .get(dispatch.id);
    const evidence = JSON.parse(runRow.evidenceJson);
    assert.equal(evidence.exitCode, 1);
    assert.match(evidence.summary, /heartbeat failed three times/);

    // Local failure record persisted.
    const persisted = JSON.parse(readFileSync(join(dataDir, 'last-run.json'), 'utf8'));
    assert.equal(persisted.status, 'failed');
    assert.equal(persisted.dispatchId, dispatch.id);
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('worker identity persists across restarts without duplicate subscribe', async () => {
  const harness = await startHarness({ auth: false });
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-worker-id-'));
  let first;
  let second;
  let third;
  try {
    first = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, name: 'reuse-worker', poll: 150, heartbeat: 200 }),
      runnerFactory: () => {
        throw new Error('must not run without work');
      },
    });
    await first.start();
    await waitFor(() => loadIdentity(dataDir));
    const identity = loadIdentity(dataDir);
    assert.ok(identity?.workerId);
    await first.stop();
    first = null;

    const countWorkers = async () => {
      const response = await api(harness.base, 'GET', '/api/v1/workers');
      assert.equal(response.status, 200);
      return response.body;
    };
    assert.equal((await countWorkers()).length, 1);

    second = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, name: 'reuse-worker', poll: 150, heartbeat: 200 }),
      runnerFactory: () => {
        throw new Error('must not run without work');
      },
    });
    await second.start();
    await sleep(400);
    await second.stop();
    second = null;
    const workers = await countWorkers();
    assert.equal(workers.length, 1);
    assert.equal(workers[0].id, identity.workerId);

    // The persisted identity still claims and finishes work after restart.
    const project = await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' });
    assert.equal(project.status, 201);
    const task = await api(harness.base, 'POST', `/api/v1/projects/${project.body.id}/tasks`, {
      title: 'after-restart',
      specMarkdown: '# after-restart spec',
    });
    assert.equal(task.status, 201);
    const dispatch = await api(harness.base, 'POST', `/api/v1/tasks/${task.body.id}/dispatch`, {});
    assert.equal(dispatch.status, 201);
    markProjectReady(harness, identity.workerId, project.body.id);

    const runner = new FakeSuccessRunner(0);
    third = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, name: 'reuse-worker', poll: 100, heartbeat: 200 }),
      runnerFactory: () => runner,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await third.start();
    await waitFor(async () => {
      const current = harness.db
        .prepare('SELECT status FROM dispatches WHERE id = ?')
        .get(dispatch.body.id);
      return current?.status === 'succeeded' ? current : null;
    });
    assert.equal(third.lastRun?.status, 'succeeded');
  } finally {
    if (first) {
      await first.stop();
    }
    if (second) {
      await second.stop();
    }
    if (third) {
      await third.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('unknown agentType fails fast without claiming', () => {
  assert.throws(() => createRunner('nope'), UnknownAgentTypeError);
  assert.equal(createRunner('opencode').agentType, 'opencode');
  const prompt = buildPrompt({ title: 't', specMarkdown: '# t spec', agentTemplate: null });
  assert.match(prompt, /# t/);
  assert.match(prompt, /# t spec/);
});

test('capability config: unset auto-detects, explicit env overrides verbatim (AC5/AC6)', () => {
  const unset = resolveWorkerConfig({ ORCHESTRATOR_URL: 'http://127.0.0.1:1' });
  assert.equal(unset.capabilitiesAuto, true);
  assert.deepEqual(unset.capabilities, []);

  const blank = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:1',
    WORKER_CAPABILITIES: '   ',
  });
  assert.equal(blank.capabilitiesAuto, true);
  assert.deepEqual(blank.capabilities, []);

  const explicit = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:1',
    WORKER_CAPABILITIES: 'opencode, agy,,cursor ',
  });
  assert.equal(explicit.capabilitiesAuto, false);
  assert.deepEqual(explicit.capabilities, ['opencode', 'agy', 'cursor']);
});

function makeFakeClient(calls) {
  return {
    async subscribeWorker(_baseUrl, _name, capabilities) {
      calls.subscribeCaps = [...capabilities];
      return { id: calls.workerId };
    },
    async pollNext() {
      calls.poll += 1;
      return calls.queued
        ? {
            dispatch: {
              id: 'd-cap',
              taskId: 't-cap',
              workerId: null,
              status: 'queued',
              agentType: 'opencode',
              agentTemplate: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              claimedAt: null,
              finishedAt: null,
            },
            task: {
              id: 't-cap',
              projectId: 'p-cap',
              title: 'cap',
              specMarkdown: '# cap',
              status: 'dispatched',
              originHandoffId: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          }
        : null;
    },
    async claimDispatch() {
      calls.claim += 1;
      throw new Error('must not claim');
    },
    async postHeartbeat() {},
    async postRunLog() {},
    async finishDispatch() {},
    async listProjectAssignments() {
      return [];
    },
    async reportProjectStatus() {},
  };
}

test('auto-detection advertises only the detected subset at subscribe (AC5)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-cap-subset-'));
  let daemon;
  try {
    const calls = {
      workerId: 'w-cap-subset',
      subscribeCaps: null,
      poll: 0,
      claim: 0,
      queued: false,
    };
    const base = resolveWorkerConfig({
      ORCHESTRATOR_URL: 'http://127.0.0.1:1',
      WORKER_NAME: 'cap-subset',
      WORKER_DATA_DIR: dataDir,
    });
    assert.equal(base.capabilitiesAuto, true);
    daemon = new WorkerDaemon({
      config: { ...base, pollIntervalMs: 50, heartbeatIntervalMs: 200 },
      client: makeFakeClient(calls),
      capabilityProbe: async (agentType) => agentType === 'agy',
    });
    await daemon.start();
    await waitFor(() => calls.subscribeCaps !== null);
    assert.deepEqual(calls.subscribeCaps, ['agy']);
    assert.equal(calls.claim, 0);
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('no detected adapters: subscribes empty and never polls/claims queued work (AC6)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-cap-none-'));
  let daemon;
  try {
    const calls = {
      workerId: 'w-cap-none',
      subscribeCaps: null,
      poll: 0,
      claim: 0,
      queued: true,
    };
    const base = resolveWorkerConfig({
      ORCHESTRATOR_URL: 'http://127.0.0.1:1',
      WORKER_NAME: 'cap-none',
      WORKER_DATA_DIR: dataDir,
    });
    daemon = new WorkerDaemon({
      config: { ...base, pollIntervalMs: 50, heartbeatIntervalMs: 200 },
      client: makeFakeClient(calls),
      capabilityProbe: async () => false,
    });
    await daemon.start();
    await waitFor(() => calls.subscribeCaps !== null);
    assert.deepEqual(calls.subscribeCaps, []);
    // Give several poll ticks a chance to (incorrectly) claim the queued dispatch.
    await sleep(300);
    assert.equal(calls.poll, 0);
    assert.equal(calls.claim, 0);
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('persisted identity re-advertises detected capabilities on first heartbeat (CR-002)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-cap-restart-'));
  let daemon;
  try {
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: 'w-persisted', workerKey: 'persisted-key', name: 'persisted-worker' }),
    );
    const calls = {
      workerId: 'w-persisted',
      subscribeCaps: null,
      poll: 0,
      claim: 0,
      queued: false,
      heartbeats: [],
    };
    const base = resolveWorkerConfig({
      ORCHESTRATOR_URL: 'http://127.0.0.1:1',
      WORKER_NAME: 'persisted-worker',
      WORKER_DATA_DIR: dataDir,
    });
    assert.equal(base.capabilitiesAuto, true);
    const client = {
      ...makeFakeClient(calls),
      async postHeartbeat(_baseUrl, _key, slots, capabilities) {
        calls.heartbeats.push({
          slots,
          capabilities: capabilities ? [...capabilities] : capabilities,
        });
      },
    };
    daemon = new WorkerDaemon({
      config: { ...base, pollIntervalMs: 50, heartbeatIntervalMs: 200 },
      client,
      capabilityProbe: async (agentType) => agentType === 'agy',
    });
    await daemon.start();
    await waitFor(() => (calls.heartbeats.length > 0 ? calls.heartbeats : null));
    // Detection ran before ensureIdentity, so the first heartbeat after a
    // persisted-identity restart already carries the freshly detected set,
    // and no fresh subscribe happened.
    assert.equal(calls.subscribeCaps, null);
    assert.deepEqual(calls.heartbeats[0].capabilities, ['agy']);
    assert.equal(calls.heartbeats[0].slots.total, base.slotsTotal);
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('real heartbeat client advertises capabilities and never sends an empty array (CR-002)', async () => {
  const harness = await startHarness({ auth: true });
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'heartbeat-caps');
    const workerCaps = async () => {
      const response = await api(harness.base, 'GET', '/api/v1/workers', undefined, {
        cookie: session.cookie,
      });
      assert.equal(response.status, 200);
      return response.body.find((entry) => entry.id === worker.id)?.capabilities;
    };
    assert.deepEqual(await workerCaps(), ['opencode']);

    await realWorkerClient.postHeartbeat(harness.base, key, undefined, ['agy', 'cursor']);
    assert.deepEqual(await workerCaps(), ['agy', 'cursor']);

    // Empty/omitted capabilities must be omitted from the payload (the
    // server rejects []) and leave the stored advertisement unchanged.
    await realWorkerClient.postHeartbeat(
      harness.base,
      key,
      { total: 2, busy: 0, available: 2 },
      [],
    );
    await realWorkerClient.postHeartbeat(harness.base, key, undefined, undefined);
    assert.deepEqual(await workerCaps(), ['agy', 'cursor']);

    // Slots and capabilities travel together.
    await realWorkerClient.postHeartbeat(
      harness.base,
      key,
      { total: 3, busy: 1, available: 2 },
      ['opencode'],
    );
    assert.deepEqual(await workerCaps(), ['opencode']);
  } finally {
    await harness.stop();
  }
});
