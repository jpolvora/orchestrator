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

test('AC6 finished run exposes evidence summary with filesChanged plus exitCode', async () => {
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
    const dispatchId = dispatchResponse.body.id;
    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatchId}/claim`,
      {},
    );
    assert.equal(claim.status, 200);
    const runId = claim.body.run.id;
    const evidence = {
      summary: 'done',
      filesChanged: ['web/app.js', 'src/server.ts'],
      exitCode: 0,
    };
    const finish = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatchId}/finish`,
      evidence,
    );
    assert.equal(finish.status, 200);
    assert.deepEqual(finish.body.run.evidence, evidence);

    const byDispatch = await api(
      harness.base,
      'GET',
      `/api/v1/runs/by-dispatch/${dispatchId}`,
    );
    assert.equal(byDispatch.status, 200);
    assert.equal(byDispatch.body.evidence.exitCode, 0);
    assert.deepEqual(byDispatch.body.evidence.filesChanged, evidence.filesChanged);

    const logs = await api(harness.base, 'GET', `/api/v1/runs/${runId}/logs`);
    assert.equal(logs.status, 200);
    assert.equal(logs.body.run.evidence.exitCode, 0);
    assert.deepEqual(logs.body.run.evidence.filesChanged, evidence.filesChanged);
  } finally {
    await harness.stop();
  }
});

test('AC7 failed run can be retried with a new dispatch for the same task', async () => {
  const harness = await startHarness();
  try {
    const project = await createProject(harness);
    const task = await createTask(harness, project.id);
    const first = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task.id}/dispatch`,
      {},
    );
    assert.equal(first.status, 201);
    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${first.body.id}/claim`,
      {},
    );
    assert.equal(claim.status, 200);
    const finish = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${first.body.id}/finish`,
      { summary: 'boom', filesChanged: [], exitCode: 1 },
    );
    assert.equal(finish.status, 200);
    assert.equal(finish.body.dispatch.status, 'failed');

    const retry = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task.id}/dispatch`,
      {},
    );
    assert.equal(retry.status, 201);
    assert.notEqual(retry.body.id, first.body.id);
    assert.equal(retry.body.taskId, task.id);
    assert.equal(retry.body.status, 'queued');
  } finally {
    await harness.stop();
  }
});

test('AC8 workers expose slots and queued dispatch count for the dashboard', async () => {
  const { readFileSync } = await import('node:fs');
  const harness = await startHarness();
  try {
    const sub = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
      name: 'slots-web',
      capabilities: ['opencode'],
      slots: 2,
    });
    assert.equal(sub.status, 201);
    assert.equal(sub.body.slotsTotal, 2);
    assert.equal(sub.body.slotsBusy, 0);
    assert.equal(sub.body.slotsAvailable, 2);

    const workers = await api(harness.base, 'GET', '/api/v1/workers');
    assert.equal(workers.status, 200);
    const row = workers.body.find((entry) => entry.id === sub.body.id);
    assert.ok(row);
    assert.equal(row.slotsTotal, 2);
    assert.equal(row.slotsBusy, 0);
    assert.equal(row.slotsAvailable, 2);

    const project = await createProject(harness);
    const task = await createTask(harness, project.id);
    const dispatch = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task.id}/dispatch`,
      {},
    );
    assert.equal(dispatch.status, 201);
    const all = await api(harness.base, 'GET', '/api/v1/dispatches');
    assert.equal(all.status, 200);
    const queued = all.body.filter((entry) => entry.status === 'queued');
    assert.ok(queued.some((entry) => entry.id === dispatch.body.id));

    // Dashboard SPA renders per-worker slots plus the queued count.
    const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    assert.match(appJs, /Queued dispatches/);
    assert.match(appJs, /slots total/);
    assert.match(appJs, /\/api\/v1\/dispatches/);
  } finally {
    await harness.stop();
  }
});

test('AC9 cancel renders cancelled without reload, terminal cancel rejected', async () => {
  const { readFileSync } = await import('node:fs');
  const harness = await startHarness();
  try {
    const project = await createProject(harness);
    const task = await createTask(harness, project.id);
    const queued = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task.id}/dispatch`,
      {},
    );
    assert.equal(queued.status, 201);
    const cancelledQueued = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${queued.body.id}/cancel`,
      {},
    );
    assert.equal(cancelledQueued.status, 200);
    assert.equal(cancelledQueued.body.dispatch.status, 'cancelled');

    const task2 = await createTask(harness, project.id, 'running');
    const second = await api(
      harness.base,
      'POST',
      `/api/v1/tasks/${task2.id}/dispatch`,
      {},
    );
    assert.equal(second.status, 201);
    const claim = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${second.body.id}/claim`,
      {},
    );
    assert.equal(claim.status, 200);
    const cancelledRunning = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${second.body.id}/cancel`,
      {},
    );
    assert.equal(cancelledRunning.status, 200);
    assert.equal(cancelledRunning.body.dispatch.status, 'cancelled');

    // Terminal dispatches reject a second cancel; missing ids 404.
    const terminal = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${second.body.id}/cancel`,
      {},
    );
    assert.equal(terminal.status, 409);
    assert.ok(terminal.body.message);
    const missing = await api(
      harness.base,
      'POST',
      '/api/v1/dispatches/missing/cancel',
      {},
    );
    assert.equal(missing.status, 404);
    assert.ok(missing.body.message);

    // Run view wires the cancel endpoint, hides terminal cancel, surfaces errors.
    const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    assert.match(appJs, /\/dispatches\/.+\/cancel/);
    assert.match(appJs, /cancel-run/);
    assert.match(appJs, /retry-run/);
    assert.match(appJs, /run-evidence/);
    assert.match(appJs, /isTerminalDispatch/);
  } finally {
    await harness.stop();
  }
});

test('dashboard pairing, project form and prepare/workspace panels (AC1-AC3)', async () => {
  const { readFileSync } = await import('node:fs');
  const harness = await startHarness();
  try {
    // Static wiring: approve/deny controls, one-time key panel, project form
    // with required repoUrl + optional branch, prepare/workspace panels.
    const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    assert.match(appJs, /data-action="approve"/);
    assert.match(appJs, /data-action="deny"/);
    assert.match(appJs, />Approve</);
    assert.match(appJs, />Deny</);
    assert.match(appJs, /issued-worker-key/);
    assert.match(appJs, /Copy this key now/);
    assert.match(appJs, /will not be shown again/);
    assert.match(appJs, /WORKER_KEY/);
    assert.match(appJs, /id="project-repo-url"[^>]*required/);
    assert.match(appJs, /id="project-branch"/);
    assert.match(appJs, /project\.repoUrl/);
    assert.match(appJs, /project\.branch/);
    assert.match(appJs, /id="prepare-worker"/);
    assert.match(appJs, /id="prepare-project"[^>]*>Prepare</);
    assert.match(appJs, /id="project-assignments"/);
    assert.match(appJs, /id="project-workspace"/);
    assert.match(appJs, /id="pull-workspace"[^>]*>Pull tracking</);
    assert.match(appJs, /\/assignments/);
    assert.match(appJs, /\/prepare/);
    assert.match(appJs, /\/workspace\/pull/);

    // CR-003: project view auto-refreshes assignments + workspace every 5s.
    assert.match(
      appJs,
      /timers\.push\(setInterval\(function \(\) \{[\s\S]*?viewState\.name === 'project'[\s\S]*?refreshAssignments\(\)[\s\S]*?refreshWorkspace\(\)[\s\S]*?\}, 5000\)\)/,
    );

    // CR-004: approve/deny disable both buttons for the worker while the
    // POST is in flight, and a failed request surfaces an error + re-enables.
    assert.match(appJs, /candidate\.getAttribute\('data-worker-id'\) === workerId/);
    assert.match(appJs, /candidate\.disabled = disabled/);
    assert.match(appJs, /setActionButtonsDisabled\(true\)/);
    assert.match(appJs, /setActionButtonsDisabled\(false\)/);
    assert.match(appJs, /\.catch\(function \(\) \{/);
    assert.ok((appJs.match(/Approve failed\./g) || []).length >= 2);
    assert.ok((appJs.match(/Deny failed\./g) || []).length >= 2);

    // API flow behind the panels: approve returns the key once, deny flips
    // status, and a project created with repoUrl/branch round-trips both.
    const sub = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
      name: 'pair-web',
      capabilities: ['opencode'],
    });
    assert.equal(sub.status, 201);
    const approved = await api(
      harness.base,
      'POST',
      `/api/v1/workers/${sub.body.id}/approve`,
      {},
    );
    assert.equal(approved.status, 200);
    assert.ok(approved.body.key, 'approve returns the one-time key');
    assert.equal(approved.body.worker.status, 'approved');

    const sub2 = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
      name: 'deny-web',
      capabilities: ['opencode'],
    });
    assert.equal(sub2.status, 201);
    const denied = await api(
      harness.base,
      'POST',
      `/api/v1/workers/${sub2.body.id}/deny`,
      {},
    );
    assert.equal(denied.status, 200);
    assert.equal(denied.body.worker.status, 'denied');

    const created = await api(harness.base, 'POST', '/api/v1/projects', {
      name: 'repo-web',
      repoUrl: 'https://example.invalid/repo.git',
      branch: 'main',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.repoUrl, 'https://example.invalid/repo.git');
    assert.equal(created.body.branch, 'main');

    const fetched = await api(
      harness.base,
      'GET',
      `/api/v1/projects/${created.body.id}`,
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.repoUrl, 'https://example.invalid/repo.git');
    assert.equal(fetched.body.branch, 'main');
  } finally {
    await harness.stop();
  }
});
