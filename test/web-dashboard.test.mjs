import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

async function startHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-web-'));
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
  const contentType = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    contentType,
    text,
    body: contentType.includes('application/json') && text ? JSON.parse(text) : null,
  };
}

async function createProject(harness, name = 'web') {
  const response = await api(harness.base, 'POST', '/api/v1/projects', { name });
  assert.equal(response.status, 201);
  return response.body;
}

async function createTask(harness, projectId, title = 'task', specMarkdown = '# spec') {
  const response = await api(
    harness.base,
    'POST',
    `/api/v1/projects/${projectId}/tasks`,
    { title, specMarkdown },
  );
  assert.equal(response.status, 201);
  return response.body;
}

test('dashboard static SPA serves shell, assets and client-route fallback', async () => {
  const harness = await startHarness();
  try {
    const root = await api(harness.base, 'GET', '/');
    assert.equal(root.status, 200);
    assert.match(root.contentType, /text\/html/);
    assert.match(root.text, /\/app\.js/);

    const js = await api(harness.base, 'GET', '/app.js');
    assert.equal(js.status, 200);
    assert.match(js.contentType, /javascript/);

    const css = await api(harness.base, 'GET', '/styles.css');
    assert.equal(css.status, 200);
    assert.match(css.contentType, /css/);

    // Client-side routes resolve to the SPA shell without reload support.
    const deep = await api(harness.base, 'GET', '/projects/some-id');
    assert.equal(deep.status, 200);
    assert.match(deep.contentType, /text\/html/);

    // Missing versioned assets stay 404; unknown API routes stay JSON 404.
    const missing = await api(harness.base, 'GET', '/missing-asset.js');
    assert.equal(missing.status, 404);
    const unknownApi = await api(harness.base, 'GET', '/api/v1/nope');
    assert.equal(unknownApi.status, 404);
    assert.equal(unknownApi.body.error, 'not_found');
  } finally {
    await harness.stop();
  }
});

test('project tasks list plus task get, patch and delete', async () => {
  const harness = await startHarness();
  try {
    const project = await createProject(harness);
    const missingList = await api(
      harness.base,
      'GET',
      '/api/v1/projects/missing/tasks',
    );
    assert.equal(missingList.status, 404);

    const empty = await api(
      harness.base,
      'GET',
      `/api/v1/projects/${project.id}/tasks`,
    );
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, []);

    const task = await createTask(harness, project.id, 'first');
    const listed = await api(
      harness.base,
      'GET',
      `/api/v1/projects/${project.id}/tasks`,
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 1);
    assert.equal(listed.body[0].specMarkdown, '# spec');

    const fetched = await api(harness.base, 'GET', `/api/v1/tasks/${task.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.title, 'first');

    const patched = await api(harness.base, 'PATCH', `/api/v1/tasks/${task.id}`, {
      title: 'renamed',
      specMarkdown: '## updated',
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.title, 'renamed');
    assert.equal(patched.body.specMarkdown, '## updated');

    const emptyTitle = await api(harness.base, 'PATCH', `/api/v1/tasks/${task.id}`, {
      title: '   ',
    });
    assert.equal(emptyTitle.status, 400);

    const noChanges = await api(harness.base, 'PATCH', `/api/v1/tasks/${task.id}`, {});
    assert.equal(noChanges.status, 400);

    const missingPatch = await api(harness.base, 'PATCH', '/api/v1/tasks/missing', {
      title: 'x',
    });
    assert.equal(missingPatch.status, 404);

    const deleted = await api(harness.base, 'DELETE', `/api/v1/tasks/${task.id}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { deleted: true, id: task.id });
    assert.equal((await api(harness.base, 'GET', `/api/v1/tasks/${task.id}`)).status, 404);
  } finally {
    await harness.stop();
  }
});

test('dispatched tasks cannot be deleted and runs resolve by dispatch', async () => {
  const harness = await startHarness();
  try {
    const project = await createProject(harness);
    const task = await createTask(harness, project.id);
    const dispatchResponse = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task.id}/dispatch`,
      {},
    );
    assert.equal(dispatchResponse.status, 201);
    const dispatch = dispatchResponse.body;

    const blocked = await api(harness.base, 'DELETE', `/api/v1/tasks/${task.id}`);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'task_dispatched');

    const fetched = await api(
      harness.base,
      'GET',
      `/api/v1/dispatches/${dispatch.id}`,
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.id, dispatch.id);
    assert.equal(fetched.body.task.id, task.id);

    const pendingRun = await api(
      harness.base,
      'GET',
      `/api/v1/runs/by-dispatch/${dispatch.id}`,
    );
    assert.equal(pendingRun.status, 404);
    assert.equal(pendingRun.body.error, 'run_not_found');

    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
    );
    assert.equal(claim.status, 200);
    const runId = claim.body.run.id;

    const resolved = await api(
      harness.base,
      'GET',
      `/api/v1/runs/by-dispatch/${dispatch.id}`,
    );
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.id, runId);

    const log = await api(harness.base, 'POST', `/api/v1/runs/${runId}/logs`, {
      chunk: 'hello',
    });
    assert.equal(log.status, 201);

    const runs = await api(harness.base, 'GET', '/api/v1/runs?limit=10');
    assert.equal(runs.status, 200);
    assert.ok(runs.body.some((entry) => entry.id === runId));

    const badLimit = await api(harness.base, 'GET', '/api/v1/runs?limit=0');
    assert.equal(badLimit.status, 400);

    const missingDispatch = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/missing',
    );
    assert.equal(missingDispatch.status, 404);
  } finally {
    await harness.stop();
  }
});

test('single project fetch supports the project detail view', async () => {
  const harness = await startHarness();
  try {
    const project = await createProject(harness, 'detail');
    const fetched = await api(
      harness.base,
      'GET',
      `/api/v1/projects/${project.id}`,
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.name, 'detail');
    const missing = await api(harness.base, 'GET', '/api/v1/projects/missing');
    assert.equal(missing.status, 404);
  } finally {
    await harness.stop();
  }
});
