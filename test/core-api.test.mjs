import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

async function startHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-test-'));
  const db = openDatabase(join(dir, 'test.db'));
  const { httpServer, hub } = createOrchestratorServer(db);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    db,
    hub,
    port,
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

async function api(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function createProject(harness, name = 'homelab') {
  const response = await api(harness.base, 'POST', '/api/v1/projects', { name });
  assert.equal(response.status, 201);
  return response.body;
}

async function createTask(harness, projectId, title = 'task') {
  const response = await api(
    harness.base,
    'POST',
    `/api/v1/projects/${projectId}/tasks`,
    { title, specMarkdown: `# ${title}` },
  );
  assert.equal(response.status, 201);
  return response.body;
}

async function dispatchTask(harness, taskId) {
  const response = await api(
    harness.base,
    'POST',
    `/api/v1/tasks/${taskId}/dispatch`,
    {},
  );
  assert.equal(response.status, 201);
  return response.body;
}

test('AC1 persists Project, Task, Dispatch, Run, Worker records with foreign-key integrity', async () => {
  const harness = await startHarness();
  try {
    assert.equal(harness.db.pragma('foreign_keys', { simple: true }), 1);
    const tables = harness.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    for (const table of ['projects', 'tasks', 'workers', 'dispatches', 'runs']) {
      assert.ok(tables.includes(table), `missing table ${table}`);
    }

    const ts = new Date().toISOString();
    harness.db
      .prepare('INSERT INTO projects (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
      .run('p1', 'project', ts, ts);
    harness.db
      .prepare('INSERT INTO workers (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
      .run('w1', 'worker', ts, ts);
    harness.db
      .prepare('INSERT INTO tasks (id, projectId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .run('t1', 'p1', 'task', ts, ts);
    harness.db
      .prepare('INSERT INTO dispatches (id, taskId, workerId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .run('d1', 't1', 'w1', ts, ts);
    harness.db
      .prepare('INSERT INTO runs (id, dispatchId, taskId, startedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run('r1', 'd1', 't1', ts, ts, ts);

    assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM dispatches').get().count, 1);
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS count FROM runs').get().count, 1);

    // A second connection sees the committed rows (file-backed persistence).
    const reopened = openDatabase(join(harness.dir, 'test.db'));
    try {
      assert.equal(reopened.prepare('SELECT COUNT(*) AS count FROM projects').get().count, 1);
      assert.equal(reopened.prepare('SELECT COUNT(*) AS count FROM runs').get().count, 1);
    } finally {
      reopened.close();
    }

    assert.throws(
      () =>
        harness.db
          .prepare('INSERT INTO tasks (id, projectId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
          .run('t2', 'missing-project', 'task', ts, ts),
      /FOREIGN KEY/,
    );
    assert.throws(
      () =>
        harness.db
          .prepare('INSERT INTO dispatches (id, taskId, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
          .run('d2', 'missing-task', ts, ts),
      /FOREIGN KEY/,
    );
    assert.throws(
      () =>
        harness.db
          .prepare('INSERT INTO runs (id, dispatchId, taskId, startedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
          .run('r2', 'missing-dispatch', 't1', ts, ts, ts),
      /FOREIGN KEY/,
    );
  } finally {
    await harness.stop();
  }
});

test('AC2 creating a project returns identifier plus timestamps', async () => {
  const harness = await startHarness();
  try {
    const response = await api(harness.base, 'POST', '/api/v1/projects', {
      name: 'homelab',
      repoUrl: 'https://example.invalid/homelab.git',
    });
    assert.equal(response.status, 201);
    const project = response.body;
    assert.match(project.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(project.name, 'homelab');
    assert.equal(project.repoUrl, 'https://example.invalid/homelab.git');
    assert.ok(!Number.isNaN(Date.parse(project.createdAt)));
    assert.ok(!Number.isNaN(Date.parse(project.updatedAt)));

    const stored = harness.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(project.id);
    assert.equal(stored.name, 'homelab');
    assert.equal(stored.createdAt, project.createdAt);
    assert.equal(stored.updatedAt, project.updatedAt);
  } finally {
    await harness.stop();
  }
});

test('AC3 dispatching a task creates a queued Dispatch and emits dispatch:created over WS', async () => {
  const harness = await startHarness();
  const socket = new WebSocket(`ws://127.0.0.1:${harness.port}/ws`);
  const openPromise =
    socket.readyState === WebSocket.OPEN
      ? Promise.resolve()
      : once(socket, 'open');
  try {
    const project = await createProject(harness);
    const task = await createTask(harness, project.id);
    await openPromise;
    const eventPromise = once(socket, 'message').then(([raw]) =>
      JSON.parse(raw.toString()),
    );

    const dispatch = await dispatchTask(harness, task.id);
    const event = await eventPromise;
    assert.equal(event.type, 'dispatch:created');
    assert.equal(event.payload.id, dispatch.id);
    assert.equal(event.payload.status, 'queued');

    assert.equal(dispatch.status, 'queued');
    assert.equal(dispatch.agentType, 'opencode');
    const stored = harness.db
      .prepare('SELECT * FROM dispatches WHERE id = ?')
      .get(dispatch.id);
    assert.equal(stored.status, 'queued');
    const storedTask = harness.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(task.id);
    assert.equal(storedTask.status, 'dispatched');

    const health = await api(harness.base, 'GET', '/api/v1/health');
    assert.equal(health.status, 200);
    assert.ok(health.body.wsEventCounts['dispatch:created'] >= 1);
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
    await harness.stop();
  }
});

test('AC4 next dispatch returns oldest queued capability match or 204', async () => {
  const harness = await startHarness();
  try {
    const project = await createProject(harness);
    const firstTask = await createTask(harness, project.id, 'first');
    const secondTask = await createTask(harness, project.id, 'second');
    const firstDispatch = await dispatchTask(harness, firstTask.id);
    const secondDispatch = await dispatchTask(harness, secondTask.id);

    const noMatch = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=agy',
    );
    assert.equal(noMatch.status, 204);

    const oldest = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
    );
    assert.equal(oldest.status, 200);
    assert.equal(oldest.body.id, firstDispatch.id);
    assert.equal(oldest.body.task.id, firstTask.id);
    assert.equal(oldest.body.task.specMarkdown, '# first');

    const firstClaim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${firstDispatch.id}/claim`,
      {},
    );
    assert.equal(firstClaim.status, 200);

    const next = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
    );
    assert.equal(next.status, 200);
    assert.equal(next.body.id, secondDispatch.id);

    await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${secondDispatch.id}/claim`,
      {},
    );
    const empty = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
    );
    assert.equal(empty.status, 204);
  } finally {
    await harness.stop();
  }
});

test('AC5 claimed or running Dispatch rejects a second claim with 409', async () => {
  const harness = await startHarness();
  try {
    const project = await createProject(harness);
    const task = await createTask(harness, project.id);
    const dispatch = await dispatchTask(harness, task.id);

    const first = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
    );
    assert.equal(first.status, 200);
    assert.equal(first.body.dispatch.status, 'claimed');
    assert.equal(first.body.run.status, 'running');

    const second = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
    );
    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'claim_conflict');
    assert.equal(second.body.dispatchId, dispatch.id);

    const runningTask = await createTask(harness, project.id, 'running-state');
    const runningDispatch = await dispatchTask(harness, runningTask.id);
    harness.db
      .prepare("UPDATE dispatches SET status = 'running' WHERE id = ?")
      .run(runningDispatch.id);
    const runningClaim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${runningDispatch.id}/claim`,
      {},
    );
    assert.equal(runningClaim.status, 409);
    assert.equal(runningClaim.body.dispatchId, runningDispatch.id);
  } finally {
    await harness.stop();
  }
});

test('AC6 finish validates evidence then marks Task done or failed', async () => {
  const harness = await startHarness();
  try {
    const project = await createProject(harness);
    const task = await createTask(harness, project.id);
    const dispatch = await dispatchTask(harness, task.id);
    await api(harness.base, 'POST', `/api/v1/dispatches/${dispatch.id}/claim`, {});

    const missingSummary = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/finish`,
      { filesChanged: [], exitCode: 0 },
    );
    assert.equal(missingSummary.status, 422);
    assert.equal(missingSummary.body.error, 'invalid_evidence');
    assert.ok(missingSummary.body.errors.includes('summary must be a string'));
    assert.equal(
      harness.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id).status,
      'running',
    );

    const badFiles = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/finish`,
      { summary: 'ok', filesChanged: 'not-an-array', exitCode: 0 },
    );
    assert.equal(badFiles.status, 422);

    const evidence = {
      summary: 'implemented core',
      filesChanged: ['src/db.ts', 'src/server.ts'],
      exitCode: 0,
    };
    const succeeded = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/finish`,
      evidence,
    );
    assert.equal(succeeded.status, 200);
    assert.equal(succeeded.body.dispatch.status, 'succeeded');
    assert.equal(succeeded.body.task.status, 'done');
    assert.equal(succeeded.body.run.status, 'succeeded');
    assert.deepEqual(succeeded.body.run.evidence, evidence);

    const storedRun = harness.db
      .prepare('SELECT * FROM runs WHERE dispatchId = ?')
      .get(dispatch.id);
    assert.equal(storedRun.exitCode, 0);
    assert.deepEqual(JSON.parse(storedRun.evidenceJson), evidence);

    const failingTask = await createTask(harness, project.id, 'failing');
    const failingDispatch = await dispatchTask(harness, failingTask.id);
    await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${failingDispatch.id}/claim`,
      {},
    );
    const failed = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${failingDispatch.id}/finish`,
      { summary: 'broke build', filesChanged: [], exitCode: 2 },
    );
    assert.equal(failed.status, 200);
    assert.equal(failed.body.dispatch.status, 'failed');
    assert.equal(failed.body.task.status, 'failed');
    assert.equal(failed.body.run.status, 'failed');
  } finally {
    await harness.stop();
  }
});
