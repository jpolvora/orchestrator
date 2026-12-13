import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveWorkerConfig } from '../dist/worker/config.js';
import { WorkerDaemon } from '../dist/worker/loop.js';
import { openDatabase } from '../dist/db.js';
import { isValidBranch, runGit } from '../dist/git.js';
import { createOrchestratorServer } from '../dist/server.js';

const ADMIN_PASSWORD = 'test-provisioning-password';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createOrigin(parentDir, fileName = 'a.txt', content = 'hello\n') {
  const origin = join(parentDir, 'origin');
  mkdirSync(origin, { recursive: true });
  git(parentDir, ['init', '-b', 'main', origin]);
  writeFileSync(join(origin, fileName), content);
  git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'add', '-A']);
  git(origin, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@localhost',
    'commit',
    '-m',
    'initial',
  ]);
  return { origin, sha: git(origin, ['rev-parse', 'HEAD']) };
}

async function startHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-provisioning-'));
  const db = openDatabase(join(dir, 'test.db'));
  const workspaceDir = join(dir, 'workspaces');
  const { httpServer, hub, workspaces } = createOrchestratorServer(db, {
    adminPassword: ADMIN_PASSWORD,
    workspaceDir,
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    db,
    hub,
    dir,
    workspaceDir,
    base: `http://127.0.0.1:${port}`,
    async stop() {
      await new Promise((resolve) => hub.close(resolve));
      await new Promise((resolve) => {
        httpServer.close(resolve);
        httpServer.closeAllConnections();
      });
      // Tracking-clone git ops are async (prepare-ensure/pull): settle them
      // before db.close()/rmSync or the clone races the directory removal.
      await workspaces.whenIdle();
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

async function createProject(harness, session, { name, repoUrl, branch }) {
  const response = await api(
    harness.base,
    'POST',
    '/api/v1/projects',
    { name, repoUrl, branch },
    { cookie: session.cookie },
  );
  assert.equal(response.status, 201);
  return response.body;
}

async function createTaskAndDispatch(harness, session, projectId, title) {
  const taskRes = await api(
    harness.base,
    'POST',
    `/api/v1/projects/${projectId}/tasks`,
    { title, specMarkdown: `# ${title}` },
    { cookie: session.cookie },
  );
  assert.equal(taskRes.status, 201);
  const dispatchRes = await api(
    harness.base,
    'POST',
    `/api/v1/tasks/${taskRes.body.id}/dispatch`,
    {},
    { cookie: session.cookie },
  );
  assert.equal(dispatchRes.status, 201);
  return { task: taskRes.body, dispatch: dispatchRes.body };
}

async function waitFor(fn, timeoutMs = 30000, intervalMs = 100) {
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

function assignmentRow(harness, workerId, projectId) {
  return harness.db
    .prepare('SELECT * FROM worker_projects WHERE workerId = ? AND projectId = ?')
    .get(workerId, projectId);
}

function dispatchRow(harness, dispatchId) {
  return harness.db
    .prepare('SELECT * FROM dispatches WHERE id = ?')
    .get(dispatchId);
}

function runEvidence(harness, dispatchId) {
  const run = harness.db
    .prepare('SELECT * FROM runs WHERE dispatchId = ? ORDER BY createdAt ASC, rowid ASC LIMIT 1')
    .get(dispatchId);
  return { run, evidence: run?.evidenceJson ? JSON.parse(run.evidenceJson) : null };
}

function makeConfig(harness, { dataDir, key, name = 'provision-worker', slotsTotal }) {
  const base = resolveWorkerConfig({
    ORCHESTRATOR_URL: harness.base,
    WORKER_NAME: name,
    WORKER_DATA_DIR: dataDir,
    WORKER_CAPABILITIES: 'opencode',
    WORKER_KEY: key,
  });
  return {
    ...base,
    pollIntervalMs: 150,
    heartbeatIntervalMs: 300,
    ...(slotsTotal ? { slotsTotal } : {}),
  };
}

function setupWorkerData(dataDir, worker, key, name) {
  writeFileSync(
    join(dataDir, 'identity.json'),
    JSON.stringify({ workerId: worker.id, workerKey: key, name }),
  );
}

async function prepareAndWaitReady(harness, session, project, worker) {
  const prepared = await api(
    harness.base,
    'POST',
    `/api/v1/projects/${project.id}/prepare`,
    { workerId: worker.id },
    { cookie: session.cookie },
  );
  assert.equal(prepared.status, 200);
  return prepared.body;
}

test('E2E delivery push + tracking workspace pull (AC13a/AC8/AC14)', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-provisioning-worker-'));
  let daemon;
  try {
    const { origin, sha: mainSha } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'prov-worker-a');
    setupWorkerData(dataDir, worker, key, 'prov-worker-a');
    const project = await createProject(harness, session, {
      name: 'prov-a',
      repoUrl: origin,
      branch: 'main',
    });
    await prepareAndWaitReady(harness, session, project, worker);

    const record = { workdir: null, invoked: 0 };
    const runner = {
      agentType: 'opencode',
      async checkAvailable() {},
      async run(_prompt, workdir) {
        record.invoked += 1;
        record.workdir = workdir;
        writeFileSync(join(workdir, 'b.txt'), 'delivered\n');
        // Self-report must be ignored; git porcelain is the truth.
        return { exitCode: 0, summary: 'wrote b', filesChanged: ['bogus-self-report.txt'] };
      },
    };
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key }),
      runnerFactory: () => runner,
    });
    await daemon.start();

    await waitFor(() => {
      const row = assignmentRow(harness, worker.id, project.id);
      return row?.status === 'ready' ? row : null;
    });
    const readyRow = assignmentRow(harness, worker.id, project.id);
    assert.equal(readyRow.headSha, mainSha);

    const { dispatch } = await createTaskAndDispatch(
      harness,
      session,
      project.id,
      'deliver-b',
    );
    await waitFor(() => dispatchRow(harness, dispatch.id)?.status === 'succeeded');

    const { run, evidence } = runEvidence(harness, dispatch.id);
    assert.equal(evidence.delivery.pushed, true);
    assert.equal(evidence.delivery.branch, `orchestrator/${dispatch.id}`);
    assert.ok(evidence.filesChanged.includes('b.txt'), JSON.stringify(evidence));
    assert.ok(!evidence.filesChanged.includes('bogus-self-report.txt'));
    const deliverySha = git(origin, ['rev-parse', `refs/heads/orchestrator/${dispatch.id}`]);
    assert.equal(evidence.delivery.commitSha, deliverySha);
    assert.equal(git(origin, ['show', `orchestrator/${dispatch.id}:b.txt`]), 'delivered');
    assert.ok(run?.id);
    // Removal runs asynchronously after finish posts success; wait for it.
    await waitFor(() => !existsSync(record.workdir));
    await waitFor(
      () => !existsSync(join(dataDir, 'projects', project.id, 'worktrees', run.id)),
    );

    const workspace = await waitFor(async () => {
      const res = await api(
        harness.base,
        'GET',
        `/api/v1/projects/${project.id}/workspace`,
        undefined,
        { cookie: session.cookie },
      );
      assert.equal(res.status, 200);
      return res.body?.status === 'ready' && res.body?.headSha === deliverySha
        ? res.body
        : null;
    });
    assert.equal(workspace.deliveryBranch, `orchestrator/${dispatch.id}`);
    const trackingFile = join(workspaceDirClone(harness, project.id), 'b.txt');
    assert.equal(readFileSync(trackingFile, 'utf8'), 'delivered\n');
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

function workspaceDirClone(harness, projectId) {
  return join(harness.workspaceDir, projectId, 'clone');
}

test('next/claim readiness gating (AC13b/AC10)', async () => {
  const harness = await startHarness();
  try {
    const { origin, sha } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'gate-worker');
    const project = await createProject(harness, session, {
      name: 'prov-gate',
      repoUrl: origin,
      branch: 'main',
    });
    const { dispatch } = await createTaskAndDispatch(
      harness,
      session,
      project.id,
      'gated-task',
    );
    await prepareAndWaitReady(harness, session, project, worker);

    const workerHeaders = { authorization: `Bearer ${key}` };
    const nextPending = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      workerHeaders,
    );
    assert.equal(nextPending.status, 204);

    const claimPending = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
      workerHeaders,
    );
    assert.equal(claimPending.status, 409);
    assert.equal(claimPending.body.error, 'project_not_ready');

    const statusRes = await api(
      harness.base,
      'POST',
      `/api/v1/workers/me/project-assignments/${project.id}/status`,
      { status: 'ready', headSha: sha },
      workerHeaders,
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.status, 'ready');

    const nextReady = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      workerHeaders,
    );
    assert.equal(nextReady.status, 200);
    assert.deepEqual(nextReady.body.project, {
      id: project.id,
      name: 'prov-gate',
      repoUrl: origin,
      branch: 'main',
    });

    const claimReady = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
      workerHeaders,
    );
    assert.equal(claimReady.status, 200);
    assert.deepEqual(claimReady.body.project, {
      id: project.id,
      name: 'prov-gate',
      repoUrl: origin,
      branch: 'main',
    });
  } finally {
    await harness.stop();
  }
});

test('pre-run sync + clean delivery (AC13c/AC6/AC8)', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-provisioning-worker-'));
  let daemon;
  try {
    const { origin, sha: firstSha } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'sync-worker');
    setupWorkerData(dataDir, worker, key, 'sync-worker');
    const project = await createProject(harness, session, {
      name: 'prov-sync',
      repoUrl: origin,
      branch: 'main',
    });
    await prepareAndWaitReady(harness, session, project, worker);

    const seenListings = [];
    const runner = {
      agentType: 'opencode',
      async checkAvailable() {},
      async run(_prompt, workdir) {
        seenListings.push(readdirSync(workdir).sort());
        return { exitCode: 0, summary: 'clean', filesChanged: ['nope.txt'] };
      },
    };
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key }),
      runnerFactory: () => runner,
    });
    await daemon.start();
    await waitFor(() => assignmentRow(harness, worker.id, project.id)?.status === 'ready');

    const first = await createTaskAndDispatch(harness, session, project.id, 'clean-1');
    await waitFor(() => dispatchRow(harness, first.dispatch.id)?.status === 'succeeded');
    const firstEvidence = runEvidence(harness, first.dispatch.id).evidence;
    assert.equal(firstEvidence.delivery.pushed, false);
    assert.equal(firstEvidence.delivery.branch, null);
    assert.equal(firstEvidence.delivery.commitSha, firstSha);
    assert.deepEqual(firstEvidence.filesChanged, []);

    // Advance origin main with a new commit.
    writeFileSync(join(origin, 'c.txt'), 'see\n');
    git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'add', '-A']);
    git(origin, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@localhost',
      'commit',
      '-m',
      'add c',
    ]);
    const newSha = git(origin, ['rev-parse', 'HEAD']);
    assert.notEqual(newSha, firstSha);

    const second = await createTaskAndDispatch(harness, session, project.id, 'clean-2');
    await waitFor(() => dispatchRow(harness, second.dispatch.id)?.status === 'succeeded');
    assert.ok(seenListings.length >= 2);
    assert.ok(
      seenListings[seenListings.length - 1].includes('c.txt'),
      `expected c.txt in workdir, got ${JSON.stringify(seenListings)}`,
    );
    const secondEvidence = runEvidence(harness, second.dispatch.id).evidence;
    assert.equal(secondEvidence.delivery.pushed, false);
    assert.equal(secondEvidence.delivery.commitSha, newSha);
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('concurrent same-project isolation (AC13d/AC6)', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-provisioning-worker-'));
  let daemon;
  try {
    const { origin } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'conc-worker');
    setupWorkerData(dataDir, worker, key, 'conc-worker');
    const project = await createProject(harness, session, {
      name: 'prov-conc',
      repoUrl: origin,
      branch: 'main',
    });
    await prepareAndWaitReady(harness, session, project, worker);

    let active = 0;
    let maxActive = 0;
    const runner = {
      agentType: 'opencode',
      async checkAvailable() {},
      async run(prompt, workdir) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await sleep(500);
          const content = prompt.includes('conc-a') ? 'content-a\n' : 'content-b\n';
          writeFileSync(join(workdir, 'shared.txt'), content);
          return { exitCode: 0, summary: 'wrote shared', filesChanged: [] };
        } finally {
          active -= 1;
        }
      },
    };
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key, slotsTotal: 2 }),
      runnerFactory: () => runner,
    });
    await daemon.start();
    await waitFor(() => assignmentRow(harness, worker.id, project.id)?.status === 'ready');

    const a = await createTaskAndDispatch(harness, session, project.id, 'conc-a');
    const b = await createTaskAndDispatch(harness, session, project.id, 'conc-b');
    await waitFor(() => dispatchRow(harness, a.dispatch.id)?.status === 'succeeded');
    await waitFor(() => dispatchRow(harness, b.dispatch.id)?.status === 'succeeded');
    assert.equal(maxActive, 2, 'both runs were in flight concurrently');

    const contentA = git(origin, ['show', `orchestrator/${a.dispatch.id}:shared.txt`]);
    const contentB = git(origin, ['show', `orchestrator/${b.dispatch.id}:shared.txt`]);
    assert.equal(contentA, 'content-a');
    assert.equal(contentB, 'content-b');
    assert.notEqual(contentA, contentB);
    for (const { dispatch } of [a, b]) {
      const { evidence } = runEvidence(harness, dispatch.id);
      assert.equal(evidence.delivery.pushed, true);
      assert.ok(evidence.filesChanged.includes('shared.txt'));
    }
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('git failure persists assignment failed and never runs adapter (AC13e/AC9)', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-provisioning-worker-'));
  let daemon;
  try {
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'fail-worker');
    setupWorkerData(dataDir, worker, key, 'fail-worker');
    const missing = join(harness.dir, 'does-not-exist-repo');
    const project = await createProject(harness, session, {
      name: 'prov-fail',
      repoUrl: missing,
      branch: 'main',
    });
    await prepareAndWaitReady(harness, session, project, worker);
    const { dispatch } = await createTaskAndDispatch(
      harness,
      session,
      project.id,
      'never-runs',
    );

    let invoked = 0;
    const runner = {
      agentType: 'opencode',
      async checkAvailable() {},
      async run() {
        invoked += 1;
        return { exitCode: 0, summary: 'should not happen', filesChanged: [] };
      },
    };
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key }),
      runnerFactory: () => runner,
    });
    await daemon.start();

    const failed = await waitFor(() => {
      const row = assignmentRow(harness, worker.id, project.id);
      return row?.status === 'failed' ? row : null;
    });
    assert.ok(failed.error && failed.error.length > 0, JSON.stringify(failed));
    assert.equal(invoked, 0);

    const next = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
      undefined,
      { authorization: `Bearer ${key}` },
    );
    assert.equal(next.status, 204);
    assert.equal(dispatchRow(harness, dispatch.id)?.status, 'queued');
    assert.equal(invoked, 0);
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('workspace endpoints absent + pull (AC13f/AC14)', async () => {
  const harness = await startHarness();
  try {
    const { origin, sha } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const project = await createProject(harness, session, {
      name: 'prov-ws',
      repoUrl: origin,
      branch: 'main',
    });

    const absentRes = await api(
      harness.base,
      'GET',
      `/api/v1/projects/${project.id}/workspace`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(absentRes.status, 200);
    assert.deepEqual(absentRes.body, {
      projectId: project.id,
      status: 'absent',
      headSha: null,
      branch: 'main',
      deliveryBranch: null,
      error: null,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    });

    const unknownRes = await api(
      harness.base,
      'GET',
      '/api/v1/projects/nope-id/workspace',
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(unknownRes.status, 404);

    const pullRes = await api(
      harness.base,
      'POST',
      `/api/v1/projects/${project.id}/workspace/pull`,
      {},
      { cookie: session.cookie },
    );
    assert.equal(pullRes.status, 200, JSON.stringify(pullRes.body));
    assert.equal(pullRes.body.status, 'ready');
    assert.equal(pullRes.body.headSha, sha);
    assert.equal(pullRes.body.branch, 'main');

    const afterRes = await api(
      harness.base,
      'GET',
      `/api/v1/projects/${project.id}/workspace`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(afterRes.status, 200);
    assert.equal(afterRes.body.status, 'ready');
    assert.equal(afterRes.body.headSha, sha);
  } finally {
    await harness.stop();
  }
});

test('stuck preparing assignment with healthy clone reconciles to ready (CR-001)', async () => {
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-provisioning-worker-'));
  let daemon;
  try {
    const { origin, sha: mainSha } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const { worker, key } = await setupApprovedWorker(harness, session, 'reconcile-worker');
    setupWorkerData(dataDir, worker, key, 'reconcile-worker');
    const project = await createProject(harness, session, {
      name: 'prov-reconcile',
      repoUrl: origin,
      branch: 'main',
    });
    await prepareAndWaitReady(harness, session, project, worker);

    const runner = {
      agentType: 'opencode',
      async checkAvailable() {},
      async run() {
        return { exitCode: 0, summary: 'unused', filesChanged: [] };
      },
    };
    daemon = new WorkerDaemon({
      config: makeConfig(harness, { dataDir, key }),
      runnerFactory: () => runner,
    });
    await daemon.start();
    await waitFor(() => assignmentRow(harness, worker.id, project.id)?.status === 'ready');

    // Simulate a lost `ready` report / daemon restart in that window: the
    // server says `preparing` forever while the local clone is healthy.
    harness.db
      .prepare('UPDATE worker_projects SET status = ? WHERE workerId = ? AND projectId = ?')
      .run('preparing', worker.id, project.id);
    assert.equal(assignmentRow(harness, worker.id, project.id)?.status, 'preparing');

    const recovered = await waitFor(() => {
      const row = assignmentRow(harness, worker.id, project.id);
      return row?.status === 'ready' ? row : null;
    });
    assert.equal(recovered.headSha, mainSha);
    assert.ok(
      existsSync(join(dataDir, 'projects', project.id, 'clone', '.git')),
      'healthy clone still present',
    );
  } finally {
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('runGit rejects on timeout and isValidBranch guards refs (CR-002/CR-005)', async () => {
  assert.equal(isValidBranch('main'), true);
  assert.equal(isValidBranch('orchestrator/abc-123'), true);
  assert.equal(isValidBranch('-evil'), false);
  assert.equal(isValidBranch('--upload-pack=touch'), false);
  assert.equal(isValidBranch('a..b'), false);
  assert.equal(isValidBranch('a/'), false);
  assert.equal(isValidBranch('a.'), false);
  assert.equal(isValidBranch(''), false);

  // Deterministic hang: a fake `git` (via PATH) that sleeps forever-ish;
  // `exec` makes the shell itself the sleep process so SIGKILL reaches it.
  const fakeBin = mkdtempSync(join(tmpdir(), 'orchestrator-fake-git-'));
  const originalPath = process.env.PATH ?? '';
  try {
    writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\nexec sleep 10\n');
    chmodSync(join(fakeBin, 'git'), 0o755);
    process.env.PATH = `${fakeBin}:${originalPath}`;
    const startedAt = Date.now();
    await assert.rejects(
      runGit(['fetch', 'origin'], { timeoutMs: 100 }),
      /git fetch origin timed out after 100ms/,
    );
    assert.ok(Date.now() - startedAt < 5000, 'timeout must kill promptly');
  } finally {
    process.env.PATH = originalPath;
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

test('invalid branches rejected at create/pull/finish boundaries (CR-005)', async () => {
  const harness = await startHarness();
  try {
    const { origin } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const { key } = await setupApprovedWorker(harness, session, 'branch-worker');

    const badCreate = await api(
      harness.base,
      'POST',
      '/api/v1/projects',
      { name: 'prov-bad-branch', repoUrl: origin, branch: '-evil' },
      { cookie: session.cookie },
    );
    assert.equal(badCreate.status, 400, JSON.stringify(badCreate.body));
    assert.equal(badCreate.body.error, 'invalid_branch');

    const project = await createProject(harness, session, {
      name: 'prov-branch',
      repoUrl: origin,
      branch: 'main',
    });

    const badPull = await api(
      harness.base,
      'POST',
      `/api/v1/projects/${project.id}/workspace/pull`,
      { branch: 'bad..branch' },
      { cookie: session.cookie },
    );
    assert.equal(badPull.status, 400, JSON.stringify(badPull.body));
    assert.equal(badPull.body.error, 'invalid_branch');

    const badFinish = await api(
      harness.base,
      'POST',
      '/api/v1/dispatches/nonexistent-dispatch/finish',
      {
        summary: 'x',
        filesChanged: [],
        exitCode: 0,
        delivery: { branch: '-evil', commitSha: 'abc', pushed: true },
      },
      { authorization: `Bearer ${key}` },
    );
    assert.equal(badFinish.status, 422, JSON.stringify(badFinish.body));
    assert.equal(badFinish.body.error, 'invalid_evidence');
    assert.ok(
      badFinish.body.errors?.some((entry) =>
        entry.includes('delivery.branch must be a valid branch name'),
      ),
      JSON.stringify(badFinish.body),
    );
  } finally {
    await harness.stop();
  }
});

test('maintainer assignments endpoint joins worker name/status in creation order, 404 unknown (AC4)', async () => {
  const harness = await startHarness();
  try {
    const { origin } = createOrigin(harness.dir);
    const session = await loginSession(harness);
    const first = await setupApprovedWorker(harness, session, 'assign-a');
    const second = await setupApprovedWorker(harness, session, 'assign-b');
    const project = await createProject(harness, session, {
      name: 'prov-assignments',
      repoUrl: origin,
      branch: 'main',
    });

    await prepareAndWaitReady(harness, session, project, first.worker);
    await prepareAndWaitReady(harness, session, project, second.worker);

    const listed = await api(
      harness.base,
      'GET',
      `/api/v1/projects/${project.id}/assignments`,
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.length, 2);
    assert.deepEqual(
      listed.body.map((row) => row.workerId),
      [first.worker.id, second.worker.id],
      'rows ordered by creation',
    );
    assert.deepEqual(
      listed.body.map((row) => row.workerName),
      ['assign-a', 'assign-b'],
    );
    assert.ok(listed.body.every((row) => row.workerStatus === 'approved'));
    assert.ok(listed.body.every((row) => row.projectId === project.id));
    assert.ok(listed.body.every((row) => row.status === 'pending'));

    const missing = await api(
      harness.base,
      'GET',
      '/api/v1/projects/nope-id/assignments',
      undefined,
      { cookie: session.cookie },
    );
    assert.equal(missing.status, 404);
  } finally {
    await harness.stop();
  }
});
