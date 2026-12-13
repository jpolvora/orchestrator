import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildPrompt,
  CommandRunner,
  createRunner,
  OpencodeRunner,
  UnknownAgentTypeError,
  verifySdwSkillsPresent,
} from '../dist/worker/agent-runner.js';
import { resolveWorkerConfig } from '../dist/worker/config.js';
import { loadIdentity, saveIdentity } from '../dist/worker/identity.js';
import { WorkerDaemon } from '../dist/worker/loop.js';
import { realWorkerClient } from '../dist/worker/client.js';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

const ADMIN_PASSWORD = 'test-slots-password';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-slots-'));
  const db = openDatabase(join(dir, 'test.db'));
  const { httpServer, hub } = createOrchestratorServer(db, {
    adminPassword: ADMIN_PASSWORD,
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    db,
    hub,
    dir,
    base: `http://127.0.0.1:${port}`,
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

function makeConfig(harness, { dataDir, key = null, name = 'test-worker', poll = 50, heartbeat = 100, extraEnv = {} }) {
  const base = resolveWorkerConfig({
    ORCHESTRATOR_URL: harness.base,
    WORKER_NAME: name,
    WORKER_DATA_DIR: dataDir,
    WORKER_CAPABILITIES: 'opencode',
    WORKER_SLOTS: '2',
    ...extraEnv,
    ...(key ? { WORKER_KEY: key } : {}),
  });
  return { ...base, pollIntervalMs: poll, heartbeatIntervalMs: heartbeat };
}

class ConcurrencyRunner {
  agentType = 'opencode';
  active = 0;
  peak = 0;
  constructor(stayAliveMs = 800) {
    this.stayAliveMs = stayAliveMs;
  }
  async checkAvailable() {}
  async run(_prompt, _workdir, onChunk) {
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    onChunk('working');
    await sleep(this.stayAliveMs);
    this.active -= 1;
    return { exitCode: 0, summary: 'slot job done', filesChanged: [] };
  }
}

test('WORKER_SLOTS=2 runs two jobs at once, queues the third, releases on finish', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-slots-data-'));
  let daemon;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'slots-worker');
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: worker.id, workerKey: key, name: 'slots-worker' }),
    );

    const seenSlots = [];
    const spyClient = {
      ...realWorkerClient,
      async postHeartbeat(base, heartbeatKey, slots) {
        seenSlots.push(slots ?? null);
        return realWorkerClient.postHeartbeat(base, heartbeatKey, slots);
      },
    };

    const project = await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' }, { cookie: session.cookie });
    assert.equal(project.status, 201);
    markProjectReady(harness, worker.id, project.body.id);
    const ids = [];
    for (const title of ['slot-a', 'slot-b', 'slot-c']) {
      const task = await api(
        harness.base,
        'POST',
        `/api/v1/projects/${project.body.id}/tasks`,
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
      ids.push(dispatch.body.id);
    }

    const runner = new ConcurrencyRunner(800);
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key }),
      client: spyClient,
      runnerFactory: () => runner,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await daemon.start();

    // Two jobs claim while the third stays queued (slots are full).
    await waitFor(async () => {
      const statuses = await Promise.all(ids.map((id) => dispatchStatus(harness, session, id)));
      return statuses.filter((status) => status !== 'queued').length >= 2 ? statuses : null;
    });
    const mid = await Promise.all(ids.map((id) => dispatchStatus(harness, session, id)));
    assert.ok(mid.filter((status) => status === 'queued').length >= 1, `expected a queued dispatch while slots are full, got ${JSON.stringify(mid)}`);
    assert.equal(runner.peak, 2, 'both slots must run concurrently');

    // All three finish on the same daemon without a restart.
    await waitFor(async () => {
      const statuses = await Promise.all(ids.map((id) => dispatchStatus(harness, session, id)));
      return statuses.every((status) => status === 'succeeded') ? statuses : null;
    });
    assert.ok(runner.peak <= 2, `must never exceed WORKER_SLOTS, peak was ${runner.peak}`);

    // Heartbeats carried slots {total,busy,available} on the wire.
    const withSlots = seenSlots.filter(Boolean);
    assert.ok(withSlots.length > 0, 'expected heartbeats carrying slots');
    for (const slots of withSlots) {
      assert.equal(slots.total, 2);
      assert.equal(slots.available, Math.max(2 - slots.busy, 0));
    }

    // Server-side worker row reflects the advertised capacity and drains to idle.
    await waitFor(() => {
      const row = harness.db.prepare('SELECT * FROM workers WHERE id = ?').get(worker.id);
      return row && row.slotsTotal === 2 && row.slotsBusy === 0 && row.lastHeartbeat ? row : null;
    });
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('dispatch:cancel terminates the agent, frees the slot, keeps server cancelled', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-cancel-data-'));
  let daemon;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'cancel-worker');
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: worker.id, workerKey: key, name: 'cancel-worker' }),
    );

    const project = await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' }, { cookie: session.cookie });
    markProjectReady(harness, worker.id, project.body.id);
    const task = await api(
      harness.base,
      'POST',
      `/api/v1/projects/${project.body.id}/tasks`,
      { title: 'long-job', specMarkdown: '# long-job spec' },
      { cookie: session.cookie },
    );
    const dispatch = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task.body.id}/dispatch`,
      {},
      { cookie: session.cookie },
    );
    assert.equal(dispatch.status, 201);

    let aborted = false;
    const longRunner = {
      agentType: 'opencode',
      async checkAvailable() {},
      async run(_prompt, _workdir, _onChunk, signal) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 30000);
          timer.unref?.();
          signal?.addEventListener('abort', () => {
            aborted = true;
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
        return { exitCode: 0, summary: 'never', filesChanged: [] };
      },
    };
    let current = longRunner;
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key, name: 'cancel-worker' }),
      runnerFactory: () => current,
      projectManager: makeFakeProjectManager(dataDir),
    });
    await daemon.start();

    await waitFor(async () => {
      const status = await dispatchStatus(harness, session, dispatch.body.id);
      return status === 'claimed' || status === 'running' ? status : null;
    });
    // The daemon owns the run and its WS is listening; cancelling must kill it.
    const cancelled = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.body.id}/cancel`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.dispatch.status, 'cancelled');

    await waitFor(() => (aborted ? true : null));
    await waitFor(() => (daemon.activeDispatchIds().length === 0 ? true : null));
    assert.equal(daemon.slotStatus().busy, 0);
    assert.equal(daemon.lastRun?.status, 'cancelled');
    assert.equal(daemon.lastRun?.dispatchId, dispatch.body.id);
    assert.equal(await dispatchStatus(harness, session, dispatch.body.id), 'cancelled');
    const runRow = harness.db
      .prepare('SELECT * FROM runs WHERE dispatchId = ?')
      .get(dispatch.body.id);
    assert.equal(runRow.status, 'cancelled');

    // The freed slot claims the next queued dispatch without a restart.
    const task2 = await api(
      harness.base,
      'POST',
      `/api/v1/projects/${project.body.id}/tasks`,
      { title: 'after-cancel', specMarkdown: '# after-cancel spec' },
      { cookie: session.cookie },
    );
    const dispatch2 = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task2.body.id}/dispatch`,
      {},
      { cookie: session.cookie },
    );
    current = new ConcurrencyRunner(50);
    await waitFor(async () =>
      (await dispatchStatus(harness, session, dispatch2.body.id)) === 'succeeded' ? true : null,
    );
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('adapter registry resolves opencode/agy/cursor/custom and fails fast otherwise', async () => {
  assert.equal(createRunner('opencode').agentType, 'opencode');
  assert.ok(createRunner('opencode') instanceof OpencodeRunner);
  assert.equal(createRunner('agy', { AGY_BIN: 'agy' }).agentType, 'agy');
  assert.equal(createRunner('cursor', { CURSOR_BIN: 'cursor' }).agentType, 'cursor');
  const custom = createRunner('custom', { CUSTOM_AGENT_BIN: '/bin/echo', CUSTOM_AGENT_ARGS: '--prefix' });
  assert.equal(custom.agentType, 'custom');
  assert.ok(custom instanceof CommandRunner);
  assert.throws(() => createRunner('nope'), UnknownAgentTypeError);
  assert.throws(() => createRunner('custom', {}), /CUSTOM_AGENT_BIN/);

  // Missing agent commands fail fast before claim.
  await assert.rejects(
    createRunner('agy', { AGY_BIN: '/nonexistent/agy-xyz' }).checkAvailable(),
    /agy.*not available/,
  );
  await assert.rejects(
    createRunner('cursor', { CURSOR_BIN: '/nonexistent/cursor-xyz' }).checkAvailable(),
    /cursor.*not available/,
  );

  // The built prompt references sdw-rules for every adapter.
  const prompt = buildPrompt({ title: 't', specMarkdown: '# t spec', agentTemplate: null });
  assert.match(prompt, /sdw-rules/);
  assert.match(prompt, /# t/);

  // Required skills resolve in this repo but not in an empty directory.
  verifySdwSkillsPresent();
  const empty = mkdtempSync(join(tmpdir(), 'orchestrator-no-skills-'));
  try {
    assert.throws(() => verifySdwSkillsPresent(empty), /SDW skills missing/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('worker config reads ORCHESTRATOR_URL/WORKER_SLOTS and stores the issued key 0600', async () => {
  assert.equal(
    resolveWorkerConfig({ ORCHESTRATOR_URL: 'http://127.0.0.1:9/', WORKER_SLOTS: '3' }).slotsTotal,
    3,
  );
  assert.equal(
    resolveWorkerConfig({ ORCHESTRATOR_URL: 'http://127.0.0.1:9' }).slotsTotal,
    2,
  );
  assert.equal(
    resolveWorkerConfig({ ORCHESTRATOR_URL: 'http://127.0.0.1:9', WORKER_SLOTS: 'bogus' }).slotsTotal,
    2,
  );
  assert.throws(
    () => resolveWorkerConfig({ ORCHESTRATOR_URL: '   ' }),
    /ORCHESTRATOR_URL is required/,
  );

  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-identity-key-'));
  try {
    saveIdentity(dataDir, { workerId: 'w-1', workerKey: 'issued-key', name: 'w' });
    const mode = statSync(join(dataDir, 'identity.json')).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal(loadIdentity(dataDir)?.workerKey, 'issued-key');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
