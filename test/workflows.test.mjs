import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import WebSocket from 'ws';
import { resolveRole } from '../dist/config.js';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

const ADMIN_PASSWORD = 'test-maintainer-password';
const INDEX_PATH = fileURLToPath(new URL('../dist/index.js', import.meta.url));

async function startHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-workflows-'));
  const db = openDatabase(join(dir, 'test.db'));
  const { httpServer, hub } = createOrchestratorServer(db, {
    adminPassword: ADMIN_PASSWORD,
  });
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

async function login(harness, password = ADMIN_PASSWORD) {
  return api(harness.base, 'POST', '/api/v1/auth/login', { password });
}

async function loginSession(harness) {
  const response = await login(harness);
  assert.equal(response.status, 200);
  const setCookie =
    response.headers.getSetCookie()?.[0] ?? response.headers.get('set-cookie');
  assert.ok(setCookie, 'login must set a session cookie');
  return {
    token: response.body.token,
    cookie: setCookie.split(';')[0],
    setCookie,
  };
}

async function subscribeWorker(harness, name) {
  const response = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
    name,
    capabilities: ['opencode'],
    orchestratorUrl: 'http://worker.invalid',
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}

function approveWorker(harness, workerId, cookie) {
  return api(
    harness.base,
    'POST',
    `/api/v1/workers/${workerId}/approve`,
    undefined,
    { cookie },
  );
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

async function setupWorker(harness, cookie, name) {
  const worker = await subscribeWorker(harness, name);
  const approved = await approveWorker(harness, worker.id, cookie);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return { worker, key: approved.body.key };
}

async function createProject(harness, cookie, name = 'homelab') {
  const response = await api(
    harness.base,
    'POST',
    '/api/v1/projects',
    { name },
    { cookie },
  );
  assert.equal(response.status, 201);
  return response.body;
}

async function createTask(harness, cookie, projectId, title = 'task') {
  const response = await api(
    harness.base,
    'POST',
    `/api/v1/projects/${projectId}/tasks`,
    { title, specMarkdown: `# ${title}` },
    { cookie },
  );
  assert.equal(response.status, 201);
  return response.body;
}

async function dispatchTask(harness, cookie, taskId) {
  const response = await api(
    harness.base,
    'POST',
    `/api/v1/tasks/${taskId}/dispatch`,
    {},
    { cookie },
  );
  assert.equal(response.status, 201);
  return response.body;
}

function connectWs(harness, token) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `${harness.wsBase}/ws?token=${encodeURIComponent(token)}`,
    );
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('WS open timed out'));
    }, 3000);
    socket.once('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitForEvent(messages, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const match = messages.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for WS event'));
      }
    }, 10);
  });
}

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
      finish(
        new Error(`Child exited with ${code} before expected log; ${stderr}`),
      );
    };
    const timer = setTimeout(() => {
      finish(
        new Error(`Timed out waiting for child log; stderr: ${stderr}`),
      );
    }, timeoutMs);
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('exit', onExit);
  });
}

function waitForExit(child) {
  if (child.exitCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve) => child.once('exit', resolve));
}

async function stopChild(child) {
  child.kill('SIGTERM');
  await Promise.race([
    waitForExit(child),
    new Promise((resolve) => {
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
    }),
  ]);
}

test('AC7 authenticates web requests via login session and workers via issued key', async () => {
  const harness = await startHarness();
  try {
    const anonymous = await api(harness.base, 'POST', '/api/v1/projects', {
      name: 'blocked',
    });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error, 'unauthenticated');

    const wrong = await login(harness, 'wrong-password');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error, 'invalid_credentials');

    const session = await loginSession(harness);
    assert.ok(session.token);
    assert.match(
      String(session.setCookie),
      /orch_session=/i,
      'login must set the orch_session cookie',
    );
    assert.match(String(session.setCookie), /HttpOnly/i);

    const created = await api(
      harness.base,
      'POST',
      '/api/v1/projects',
      { name: 'secure' },
      { cookie: session.cookie },
    );
    assert.equal(created.status, 201);

    const noKey = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
    );
    assert.equal(noKey.status, 401);

    const worker = await subscribeWorker(harness, 'worker-auth');
    const approved = await approveWorker(harness, worker.id, session.cookie);
    assert.equal(approved.status, 200);
    const workerKey = approved.body.key;

    const withKey = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      { authorization: `Bearer ${workerKey}` },
    );
    assert.equal(withKey.status, 204);

    const sessionAsWorker = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      { authorization: `Bearer ${session.token}` },
    );
    assert.equal(sessionAsWorker.status, 401);

    const workerOnWeb = await api(
      harness.base,
      'POST',
      '/api/v1/projects',
      { name: 'nope' },
      { authorization: `Bearer ${workerKey}` },
    );
    assert.equal(workerOnWeb.status, 401);

    const logout = await api(
      harness.base,
      'POST',
      '/api/v1/auth/logout',
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(logout.status, 200);
    const afterLogout = await api(
      harness.base,
      'POST',
      '/api/v1/projects',
      { name: 'gone' },
      { cookie: session.cookie },
    );
    assert.equal(afterLogout.status, 401);
  } finally {
    await harness.stop();
  }
});

test('AC8 pushes run:status, run:log, worker:heartbeat over authenticated WS', async () => {
  const harness = await startHarness();
  let socket;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupWorker(
      harness,
      session.cookie,
      'worker-ws',
    );

    const rejected = await new Promise((resolve) => {
      const bad = new WebSocket(`${harness.wsBase}/ws?token=invalid-token`);
      let settled = false;
      const finish = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        bad.removeAllListeners();
        bad.on('error', () => {});
        bad.terminate();
        resolve(value);
      };
      bad.on('unexpected-response', (_req, response) =>
        finish(response.statusCode),
      );
      bad.on('open', () => finish('open'));
      bad.on('error', () => finish('error'));
    });
    assert.notEqual(rejected, 'open', 'invalid WS token must be rejected');
    assert.equal(rejected, 401, 'invalid WS token must fail the handshake');

    const messages = [];
    socket = await connectWs(harness, session.token);
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    const project = await createProject(harness, session.cookie);
    markProjectReady(harness, worker.id, project.id);
    const task = await createTask(harness, session.cookie, project.id);
    const dispatch = await dispatchTask(harness, session.cookie, task.id);
    await waitForEvent(
      messages,
      (event) =>
        event.type === 'dispatch:created' && event.payload.id === dispatch.id,
    );

    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
      { authorization: `Bearer ${key}` },
    );
    assert.equal(claim.status, 200);
    const run = claim.body.run;
    const running = await waitForEvent(
      messages,
      (event) =>
        event.type === 'run:status' &&
        event.payload.run.id === run.id &&
        event.payload.run.status === 'running',
    );
    assert.equal(running.payload.dispatch.id, dispatch.id);

    const log = await api(
      harness.base,
      'POST',
      `/api/v1/runs/${run.id}/logs`,
      { chunk: 'worker stdout line' },
      { authorization: `Bearer ${key}` },
    );
    assert.equal(log.status, 201);
    const logEvent = await waitForEvent(
      messages,
      (event) =>
        event.type === 'run:log' && event.payload.runId === run.id,
    );
    assert.equal(logEvent.payload.chunk, 'worker stdout line');

    const heartbeat = await api(
      harness.base,
      'POST',
      '/api/v1/workers/heartbeat',
      {},
      { authorization: `Bearer ${key}` },
    );
    assert.equal(heartbeat.status, 200);
    await waitForEvent(
      messages,
      (event) =>
        event.type === 'worker:heartbeat' &&
        event.payload.workerId === worker.id,
    );

    const finish = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/finish`,
      { summary: 'done', filesChanged: [], exitCode: 0 },
      { authorization: `Bearer ${key}` },
    );
    assert.equal(finish.status, 200);
    await waitForEvent(
      messages,
      (event) =>
        event.type === 'run:status' &&
        event.payload.run.id === run.id &&
        event.payload.run.status === 'succeeded',
    );

    const logs = await api(
      harness.base,
      'GET',
      `/api/v1/runs/${run.id}/logs`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(logs.status, 200);
    assert.equal(logs.body.logs.length, 1);
    assert.equal(logs.body.logs[0].chunk, 'worker stdout line');

    const health = await api(harness.base, 'GET', '/api/v1/health');
    for (const type of ['run:status', 'run:log', 'worker:heartbeat']) {
      assert.ok(
        health.body.wsEventCounts[type] >= 1,
        `missing ${type} counter`,
      );
    }
  } finally {
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
    await harness.stop();
  }
});

test('AC9 orchestrator owns spec lifecycle and workers hold no dispatch state', async () => {
  const harness = await startHarness();
  try {
    const session = await loginSession(harness);
    const workerA = await setupWorker(harness, session.cookie, 'worker-a');
    const workerB = await setupWorker(harness, session.cookie, 'worker-b');

    const project = await createProject(harness, session.cookie);
    markProjectReady(harness, workerA.worker.id, project.id);
    const task = await createTask(harness, session.cookie, project.id, 'authored');
    assert.equal(task.status, 'backlog');
    assert.equal(task.specMarkdown, '# authored');
    assert.equal(
      harness.db
        .prepare('SELECT specMarkdown FROM tasks WHERE id = ?')
        .get(task.id).specMarkdown,
      '# authored',
    );

    const dispatch = await dispatchTask(harness, session.cookie, task.id);
    assert.equal(dispatch.status, 'queued');
    assert.equal(
      harness.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id)
        .status,
      'dispatched',
    );

    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      { workerId: 'ignored-client-state', status: 'failed', exitCode: 99 },
      { authorization: `Bearer ${workerA.key}` },
    );
    assert.equal(claim.status, 200);
    assert.equal(claim.body.dispatch.status, 'claimed');
    assert.equal(claim.body.dispatch.workerId, workerA.worker.id);
    assert.equal(claim.body.run.status, 'running');
    assert.equal(claim.body.task.status, 'running');
    const runId = claim.body.run.id;

    const storedTask = harness.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(task.id);
    assert.equal(storedTask.status, 'running');
    assert.equal(storedTask.specMarkdown, '# authored');

    const foreignFinish = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/finish`,
      { summary: 'stolen', filesChanged: [], exitCode: 0 },
      { authorization: `Bearer ${workerB.key}` },
    );
    assert.equal(foreignFinish.status, 403);
    assert.equal(foreignFinish.body.error, 'worker_mismatch');

    const finished = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/finish`,
      {
        summary: 'implemented',
        filesChanged: ['src/server.ts'],
        exitCode: 0,
        status: 'failed',
        taskStatus: 'failed',
      },
      { authorization: `Bearer ${workerA.key}` },
    );
    assert.equal(finished.status, 200);
    assert.equal(finished.body.dispatch.status, 'succeeded');
    assert.equal(finished.body.task.status, 'done');
    assert.equal(finished.body.run.status, 'succeeded');
    assert.equal(finished.body.task.specMarkdown, '# authored');
    assert.equal(
      harness.db.prepare('SELECT COUNT(*) AS count FROM runs WHERE dispatchId = ?').get(dispatch.id)
        .count,
      1,
    );
    assert.equal(
      harness.db.prepare('SELECT status FROM runs WHERE id = ?').get(runId)
        .status,
      'succeeded',
    );
  } finally {
    await harness.stop();
  }
});

test('AC10 resolves role from config and starts the selected mode', async () => {
  assert.equal(resolveRole({ argv: [], env: {} }), 'orchestrator');
  assert.equal(resolveRole({ argv: ['--role=worker'], env: {} }), 'worker');
  assert.equal(resolveRole({ argv: ['--role', 'worker'], env: {} }), 'worker');
  assert.equal(
    resolveRole({ argv: [], env: { ORCH_ROLE: 'worker' } }),
    'worker',
  );
  assert.equal(
    resolveRole({
      argv: ['--role=orchestrator'],
      env: { ORCH_ROLE: 'worker' },
    }),
    'orchestrator',
    '--role must win over ORCH_ROLE',
  );
  assert.throws(
    () => resolveRole({ argv: ['--role=tasks'], env: {} }),
    /Invalid role/,
  );
  assert.throws(
    () => resolveRole({ argv: ['--role'], env: {} }),
    /requires a value/,
  );

  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-role-'));
  const orchestrator = spawn(
    process.execPath,
    [INDEX_PATH, '--role=orchestrator'],
    {
      env: {
        ...process.env,
        ORCH_ROLE: '',
        ORCH_PORT: '0',
        ORCH_DB_PATH: join(dir, 'index.db'),
        ORCHESTRATOR_ADMIN_PASSWORD: ADMIN_PASSWORD,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let workerChild;
  try {
    const listening = await waitForJsonLine(
      orchestrator,
      (entry) => entry.event === 'listening',
    );
    assert.equal(listening.role, 'orchestrator');
    assert.ok(listening.port > 0);
    const health = await api(
      `http://127.0.0.1:${listening.port}`,
      'GET',
      '/api/v1/health',
    );
    assert.equal(health.status, 200);
    assert.equal(health.body.authEnabled, true);
    await stopChild(orchestrator);

    workerChild = spawn(process.execPath, [INDEX_PATH, '--role=worker'], {
      env: {
        ...process.env,
        ORCH_ROLE: '',
        ORCHESTRATOR_URL: 'http://127.0.0.1:1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const workerStarted = await waitForJsonLine(
      workerChild,
      (entry) => entry.event === 'worker_mode_started',
    );
    assert.equal(workerStarted.role, 'worker');
    assert.equal(workerStarted.orchestratorUrl, 'http://127.0.0.1:1');
    await stopChild(workerChild);
  } finally {
    if (orchestrator.exitCode === null) {
      await stopChild(orchestrator);
    }
    if (workerChild && workerChild.exitCode === null) {
      await stopChild(workerChild);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC11 worker subscribe creates a pending worker awaiting approval', async () => {
  const harness = await startHarness();
  try {
    const response = await api(
      harness.base,
      'POST',
      '/api/v1/workers/subscribe',
      {
        name: 'pending-worker',
        capabilities: ['opencode', 'agy'],
        orchestratorUrl: 'http://worker.invalid',
      },
    );
    assert.equal(response.status, 201);
    const worker = response.body;
    assert.equal(worker.status, 'pending');
    assert.deepEqual(worker.capabilities, ['opencode', 'agy']);
    assert.equal(worker.keyHash, undefined);
    assert.equal(worker.approvedAt, null);

    const stored = harness.db
      .prepare('SELECT * FROM workers WHERE id = ?')
      .get(worker.id);
    assert.equal(stored.status, 'pending');
    assert.equal(stored.keyHash, null);
    assert.equal(stored.approvedAt, null);
    assert.deepEqual(JSON.parse(stored.capabilities), ['opencode', 'agy']);
  } finally {
    await harness.stop();
  }
});

test('AC12 approval generates the key once and stores only its hash', async () => {
  const harness = await startHarness();
  try {
    const session = await loginSession(harness);
    const worker = await subscribeWorker(harness, 'approve-me');

    const noSession = await api(
      harness.base,
      'POST',
      `/api/v1/workers/${worker.id}/approve`,
    );
    assert.equal(noSession.status, 401);

    const approved = await approveWorker(harness, worker.id, session.cookie);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.worker.status, 'approved');
    assert.equal(approved.body.worker.keyHash, undefined);
    assert.ok(approved.body.worker.approvedAt);
    assert.equal(typeof approved.body.key, 'string');
    assert.ok(approved.body.key.length > 20);

    const stored = harness.db
      .prepare('SELECT * FROM workers WHERE id = ?')
      .get(worker.id);
    assert.equal(
      stored.keyHash,
      createHash('sha256').update(approved.body.key).digest('hex'),
    );
    assert.notEqual(stored.keyHash, approved.body.key);

    const again = await approveWorker(harness, worker.id, session.cookie);
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'worker_not_pending');
    assert.equal(again.body.key, undefined);

    const authorized = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      { authorization: `Bearer ${approved.body.key}` },
    );
    assert.equal(authorized.status, 204);

    const deniedWorker = await subscribeWorker(harness, 'deny-me');
    const denied = await api(
      harness.base,
      'POST',
      `/api/v1/workers/${deniedWorker.id}/deny`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(denied.status, 200);
    assert.equal(denied.body.worker.status, 'denied');
    const storedDenied = harness.db
      .prepare('SELECT * FROM workers WHERE id = ?')
      .get(deniedWorker.id);
    assert.equal(storedDenied.status, 'denied');
    assert.equal(storedDenied.keyHash, null);
  } finally {
    await harness.stop();
  }
});

test('AC13 worker slot capacity gates next and claim, releasing oldest first', async () => {
  const harness = await startHarness();
  try {
    const session = await loginSession(harness);

    const defaulted = await subscribeWorker(harness, 'slots-default');
    assert.equal(defaulted.slotsTotal, 2);
    assert.equal(defaulted.slotsBusy, 0);
    assert.equal(defaulted.slotsAvailable, 2);

    const single = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
      name: 'slots-single',
      capabilities: ['opencode'],
      slots: 1,
    });
    assert.equal(single.status, 201);
    assert.equal(single.body.slotsTotal, 1);
    assert.equal(single.body.slotsAvailable, 1);

    const invalid = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
      name: 'slots-bad',
      slots: -1,
    });
    assert.equal(invalid.status, 400);

    const { worker, key } = await setupWorker(
      harness,
      session.cookie,
      'worker-slots',
    );
    const auth = { authorization: `Bearer ${key}` };

    const project = await createProject(harness, session.cookie);
    markProjectReady(harness, worker.id, project.id);
    const ids = [];
    for (const title of ['one', 'two', 'three', 'four']) {
      const task = await createTask(harness, session.cookie, project.id, title);
      ids.push((await dispatchTask(harness, session.cookie, task.id)).id);
    }
    const [first, second, third, fourth] = ids;

    assert.equal(
      (await api(harness.base, 'POST', `/api/v1/dispatches/${first}/claim`, {}, auth)).status,
      200,
    );
    assert.equal(
      (await api(harness.base, 'POST', `/api/v1/dispatches/${second}/claim`, {}, auth)).status,
      200,
    );

    const workers = await api(harness.base, 'GET', '/api/v1/workers', undefined, {
      cookie: session.cookie,
    });
    const record = workers.body.find((entry) => entry.id === worker.id);
    assert.equal(record.slotsBusy, 2);
    assert.equal(record.slotsAvailable, 0);

    const full = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      auth,
    );
    assert.equal(full.status, 204);
    assert.equal(
      harness.db.prepare('SELECT status FROM dispatches WHERE id = ?').get(third).status,
      'queued',
    );

    const exhausted = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${third}/claim`,
      {},
      auth,
    );
    assert.equal(exhausted.status, 409);
    assert.equal(exhausted.body.error, 'slots_exhausted');

    const heartbeat = await api(
      harness.base,
      'POST',
      '/api/v1/workers/heartbeat',
      { slots: { total: 2, busy: 2, available: 0 } },
      auth,
    );
    assert.equal(heartbeat.status, 200);
    assert.equal(heartbeat.body.slotsBusy, 2);
    assert.equal(heartbeat.body.slotsAvailable, 0);

    const finished = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${first}/finish`,
      { summary: 'done', filesChanged: [], exitCode: 0 },
      auth,
    );
    assert.equal(finished.status, 200);

    const released = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      auth,
    );
    assert.equal(released.status, 200);
    assert.equal(released.body.id, third);

    assert.equal(
      (await api(harness.base, 'POST', `/api/v1/dispatches/${third}/claim`, {}, auth)).status,
      200,
    );
    const stillFull = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      auth,
    );
    assert.equal(stillFull.status, 204);

    const finishedSecond = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${second}/finish`,
      { summary: 'done', filesChanged: [], exitCode: 0 },
      auth,
    );
    assert.equal(finishedSecond.status, 200);
    const fourthNext = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      auth,
    );
    assert.equal(fourthNext.status, 200);
    assert.equal(fourthNext.body.id, fourth);
  } finally {
    await harness.stop();
  }
});

test('AC14 maintainer cancel dequeues queued work and stops running work', async () => {
  const harness = await startHarness();
  let socket;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupWorker(
      harness,
      session.cookie,
      'worker-cancel',
    );
    const auth = { authorization: `Bearer ${key}` };

    const messages = [];
    socket = await connectWs(harness, session.token);
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    const project = await createProject(harness, session.cookie);
    markProjectReady(harness, worker.id, project.id);
    const queuedTask = await createTask(harness, session.cookie, project.id, 'queued');
    const queued = await dispatchTask(harness, session.cookie, queuedTask.id);

    const anonCancel = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${queued.id}/cancel`,
    );
    assert.equal(anonCancel.status, 401);

    const cancelQueued = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${queued.id}/cancel`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(cancelQueued.status, 200);
    assert.equal(cancelQueued.body.dispatch.status, 'cancelled');
    assert.equal(cancelQueued.body.task.status, 'cancelled');
    assert.equal(cancelQueued.body.run, null);
    await waitForEvent(
      messages,
      (event) => event.type === 'dispatch:cancel' && event.payload.dispatchId === queued.id,
    );

    const skipped = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      auth,
    );
    assert.equal(skipped.status, 204);

    const runningTask = await createTask(harness, session.cookie, project.id, 'running');
    const running = await dispatchTask(harness, session.cookie, runningTask.id);
    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${running.id}/claim`,
      {},
      auth,
    );
    assert.equal(claim.status, 200);
    const runId = claim.body.run.id;

    const cancelRunning = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${running.id}/cancel`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(cancelRunning.status, 200);
    assert.equal(cancelRunning.body.dispatch.status, 'cancelled');
    assert.equal(cancelRunning.body.task.status, 'cancelled');
    assert.equal(cancelRunning.body.run.status, 'cancelled');
    await waitForEvent(
      messages,
      (event) =>
        event.type === 'run:status' &&
        event.payload.run.id === runId &&
        event.payload.run.status === 'cancelled',
    );
    await waitForEvent(
      messages,
      (event) => event.type === 'dispatch:cancel' && event.payload.dispatchId === running.id,
    );

    assert.equal(
      harness.db.prepare('SELECT slotsBusy FROM workers WHERE id = ?').get(worker.id).slotsBusy,
      0,
    );
    const followTask = await createTask(harness, session.cookie, project.id, 'follow');
    const follow = await dispatchTask(harness, session.cookie, followTask.id);
    const followNext = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      auth,
    );
    assert.equal(followNext.status, 200);
    assert.equal(followNext.body.id, follow.id);

    const secondCancel = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${running.id}/cancel`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(secondCancel.status, 409);
    const terminalFinish = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${running.id}/finish`,
      { summary: 'late', filesChanged: [], exitCode: 0 },
      auth,
    );
    assert.equal(terminalFinish.status, 409);
  } finally {
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
    await harness.stop();
  }
});

test('GET projects, workers and dispatches are maintainer-gated without keyHash leak', async () => {
  const harness = await startHarness();
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupWorker(
      harness,
      session.cookie,
      'worker-listed',
    );
    const project = await createProject(harness, session.cookie, 'listed');
    const task = await createTask(harness, session.cookie, project.id, 'listed-task');
    const dispatch = await dispatchTask(harness, session.cookie, task.id);

    for (const path of ['/api/v1/projects', '/api/v1/workers', '/api/v1/dispatches']) {
      const anon = await api(harness.base, 'GET', path);
      assert.equal(anon.status, 401, path);
      const asWorker = await api(harness.base, 'GET', path, undefined, {
        authorization: `Bearer ${key}`,
      });
      assert.equal(asWorker.status, 401, path);
    }

    const projects = await api(harness.base, 'GET', '/api/v1/projects', undefined, {
      cookie: session.cookie,
    });
    assert.equal(projects.status, 200);
    assert.ok(projects.body.some((entry) => entry.id === project.id));

    const workers = await api(harness.base, 'GET', '/api/v1/workers', undefined, {
      cookie: session.cookie,
    });
    assert.equal(workers.status, 200);
    const listed = workers.body.find((entry) => entry.id === worker.id);
    assert.ok(listed);
    assert.ok(!('keyHash' in listed));
    assert.deepEqual(listed.capabilities, ['opencode']);
    assert.equal(listed.slotsTotal, 2);

    const dispatches = await api(harness.base, 'GET', '/api/v1/dispatches', undefined, {
      cookie: session.cookie,
    });
    assert.equal(dispatches.status, 200);
    assert.ok(dispatches.body.some((entry) => entry.id === dispatch.id));
  } finally {
    await harness.stop();
  }
});
