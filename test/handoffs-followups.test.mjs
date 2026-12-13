import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';
import {
  buildCoordinatorPrompt,
  resolveCoordinatorConfig,
} from '../dist/coordinator.js';
import {
  createRunner,
  OpencodeRunner,
  UnknownAgentTypeError,
} from '../dist/worker/agent-runner.js';
import { WorkerDaemon } from '../dist/worker/loop.js';
import { resolveWorkerConfig } from '../dist/worker/config.js';

const ADMIN_PASSWORD = 'test-handoff-password';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startHarness({ auth = false, serverOptions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-handoffs-'));
  const db = openDatabase(join(dir, 'test.db'));
  const { httpServer, hub } = createOrchestratorServer(
    db,
    auth ? { adminPassword: ADMIN_PASSWORD, ...serverOptions } : serverOptions,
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

function handoffPayload(status = 'failed', extra = {}) {
  return {
    status,
    summary: `${status} work summary`,
    filesChanged: ['src/a.ts'],
    tests: [{ name: 'unit', command: 'npm test', status: 'passed', result: 'ok' }],
    blockers: ['blocked on x'],
    nextSteps: ['do y'],
    artifacts: [],
    ...extra,
  };
}

async function setupChain(harness) {
  const project = (
    await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })
  ).body;
  const task = (
    await api(harness.base, 'POST', `/api/v1/projects/${project.id}/tasks`, {
      title: 'work',
      specMarkdown: '# work',
    })
  ).body;
  const dispatch = (
    await api(harness.base, 'POST', `/api/v1/tasks/${task.id}/dispatch`, {})
  ).body;
  const claim = (
    await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
    )
  ).body;
  return { project, task, dispatch, run: claim.run };
}

async function finish(
  harness,
  dispatchId,
  { handoff = undefined, exitCode = 1 } = {},
) {
  return api(harness.base, 'POST', `/api/v1/dispatches/${dispatchId}/finish`, {
    summary: 'finished work',
    filesChanged: ['src/a.ts'],
    exitCode,
    ...(handoff === undefined ? {} : { handoff }),
  });
}

async function waitFor(fn, timeoutMs = 5000, intervalMs = 25) {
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

test('AC1 finish persists a handoff linked to dispatch, run and task', async () => {
  const harness = await startHarness();
  try {
    const { task, dispatch, run } = await setupChain(harness);
    const done = await finish(harness, dispatch.id, {
      handoff: handoffPayload('failed'),
      exitCode: 1,
    });
    assert.equal(done.status, 200);
    assert.equal(done.body.handoff.status, 'failed');
    assert.equal(done.body.handoff.summary, 'failed work summary');
    assert.equal(done.body.handoff.dispatchId, dispatch.id);
    assert.equal(done.body.handoff.runId, run.id);
    assert.equal(done.body.handoff.taskId, task.id);

    const stored = harness.db
      .prepare('SELECT * FROM handoffs WHERE id = ?')
      .get(done.body.handoff.id);
    assert.equal(stored.dispatchId, dispatch.id);
    assert.equal(stored.runId, run.id);
    assert.equal(stored.taskId, task.id);
    assert.equal(stored.status, 'failed');
  } finally {
    await harness.stop();
  }
});

test('AC2 malformed handoff is rejected with 422 and changes nothing', async () => {
  const harness = await startHarness();
  let socket;
  try {
    const { dispatch } = await setupChain(harness);
    const messages = [];
    socket = new WebSocket(`${harness.wsBase}/ws`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS timeout')), 3000);
      socket.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    const bad = await finish(harness, dispatch.id, {
      handoff: handoffPayload('bogus'),
    });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error, 'invalid_handoff');

    const runRow = harness.db
      .prepare('SELECT * FROM runs WHERE dispatchId = ?')
      .get(dispatch.id);
    assert.equal(runRow.status, 'running');
    assert.equal(runRow.evidenceJson, null);
    assert.equal(
      harness.db.prepare('SELECT COUNT(*) AS n FROM handoffs').get().n,
      0,
    );

    const good = await finish(harness, dispatch.id, {
      handoff: handoffPayload('partial'),
    });
    assert.equal(good.status, 200);
    await waitFor(
      () =>
        messages.find(
          (event) =>
            event.type === 'handoff:created' &&
            event.payload.handoff.id === good.body.handoff.id,
        ) ?? null,
    );
  } finally {
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
    await harness.stop();
  }
});

test('AC3 non-success handoff creates one linked follow-up task', async () => {
  const harness = await startHarness();
  let socket;
  try {
    const { task, dispatch } = await setupChain(harness);
    const messages = [];
    socket = new WebSocket(`${harness.wsBase}/ws`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS timeout')), 3000);
      socket.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    const done = await finish(harness, dispatch.id, {
      handoff: handoffPayload('blocked'),
    });
    assert.equal(done.status, 200);
    assert.equal(done.body.followUpTask.originHandoffId, done.body.handoff.id);
    assert.match(done.body.followUpTask.title, /Follow-up/);
    assert.equal(done.body.followUpTask.projectId, task.projectId);

    await waitFor(
      () =>
        messages.find(
          (event) =>
            event.type === 'followup:created' &&
            event.payload.originHandoffId === done.body.handoff.id,
        ) ?? null,
    );

    // Idempotent retry returns the existing task instead of duplicating.
    const retry = await api(
      harness.base,
      'POST',
      `/api/v1/handoffs/${done.body.handoff.id}/follow-up`,
    );
    assert.equal(retry.status, 200);
    assert.equal(retry.body.id, done.body.followUpTask.id);
    assert.equal(
      harness.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,
      2,
    );

    // Success handoffs terminate the chain with no follow-up.
    const second = await setupChain(harness);
    const ok = await finish(harness, second.dispatch.id, {
      handoff: handoffPayload('success'),
      exitCode: 0,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.followUpTask, undefined);
  } finally {
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
    await harness.stop();
  }
});

test('AC4 task handoffs list newest first', async () => {
  const harness = await startHarness();
  try {
    const { task, dispatch } = await setupChain(harness);
    const first = await finish(harness, dispatch.id, {
      handoff: handoffPayload('success'),
      exitCode: 0,
    });
    assert.equal(first.status, 200);

    const redispatch = (
      await api(harness.base, 'POST', `/api/v1/tasks/${task.id}/dispatch`, {})
    ).body;
    await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${redispatch.id}/claim`,
      {},
    );
    const second = await finish(harness, redispatch.id, {
      handoff: handoffPayload('failed'),
    });
    assert.equal(second.status, 200);

    const listed = await api(
      harness.base,
      'GET',
      `/api/v1/tasks/${task.id}/handoffs`,
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 2);
    assert.equal(listed.body[0].dispatchId, redispatch.id);
    assert.equal(listed.body[1].dispatchId, dispatch.id);
  } finally {
    await harness.stop();
  }
});

test('AC5 follow-up dispatch carries origin handoff context', async () => {
  const harness = await startHarness();
  try {
    const { dispatch } = await setupChain(harness);
    const done = await finish(harness, dispatch.id, {
      handoff: handoffPayload('failed'),
    });
    const followUp = done.body.followUpTask;

    const followDispatch = (
      await api(
        harness.base,
        'POST',
        `/api/v1/tasks/${followUp.id}/dispatch`,
        {},
      )
    ).body;

    const next = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=opencode',
    );
    assert.equal(next.status, 200);
    assert.equal(next.body.id, followDispatch.id);
    assert.equal(
      next.body.followUpContext.originHandoffId,
      done.body.handoff.id,
    );
    assert.equal(
      next.body.followUpContext.originHandoff.summary,
      'failed work summary',
    );
    assert.deepEqual(next.body.followUpContext.originHandoff.blockers, [
      'blocked on x',
    ]);
    assert.deepEqual(next.body.followUpContext.originHandoff.nextSteps, [
      'do y',
    ]);
    assert.equal(next.body.followUpContext.priorEvidence.summary, 'finished work');

    const claimed = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${followDispatch.id}/claim`,
      {},
    );
    assert.equal(claimed.status, 200);
    assert.equal(
      claimed.body.followUpContext.originHandoffId,
      done.body.handoff.id,
    );

    const fetched = await api(
      harness.base,
      'GET',
      `/api/v1/dispatches/${followDispatch.id}`,
    );
    assert.equal(fetched.status, 200);
    assert.equal(
      fetched.body.followUpContext.originHandoff.summary,
      'failed work summary',
    );
  } finally {
    await harness.stop();
  }
});

test('evidence-only finish stores no handoff and spawns no follow-up', async () => {
  const harness = await startHarness();
  try {
    const { task, dispatch } = await setupChain(harness);
    const done = await finish(harness, dispatch.id, { exitCode: 0 });
    assert.equal(done.status, 200);
    assert.equal(done.body.handoff, undefined);
    assert.equal(done.body.followUpTask, undefined);
    const listed = await api(
      harness.base,
      'GET',
      `/api/v1/tasks/${task.id}/handoffs`,
    );
    assert.deepEqual(listed.body, []);
  } finally {
    await harness.stop();
  }
});

test('AC7 claim and next return agentType, agentTemplate and model', async () => {
  const previous = process.env.AGY_MODEL;
  process.env.AGY_MODEL = 'test-model-7';
  const harness = await startHarness();
  try {
    const project = (
      await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })
    ).body;
    const task = (
      await api(harness.base, 'POST', `/api/v1/projects/${project.id}/tasks`, {
        title: 'agy work',
        specMarkdown: '# agy',
      })
    ).body;
    const dispatch = (
      await api(harness.base, 'POST', `/api/v1/tasks/${task.id}/dispatch`, {
        agentType: 'agy',
        agentTemplate: 'custom template',
      })
    ).body;

    const next = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=agy',
    );
    assert.equal(next.status, 200);
    assert.deepEqual(next.body.agent, {
      agentType: 'agy',
      agentTemplate: 'custom template',
      model: 'test-model-7',
    });

    const claimed = await api(
      harness.base,
      'POST',
      `/api/v1/dispatches/${dispatch.id}/claim`,
      {},
    );
    assert.equal(claimed.status, 200);
    assert.deepEqual(claimed.body.agent, {
      agentType: 'agy',
      agentTemplate: 'custom template',
      model: 'test-model-7',
    });
    assert.equal(claimed.body.dispatch.agentType, 'agy');

    const fetched = await api(
      harness.base,
      'GET',
      `/api/v1/dispatches/${dispatch.id}`,
    );
    assert.deepEqual(fetched.body.agent, {
      agentType: 'agy',
      agentTemplate: 'custom template',
      model: 'test-model-7',
    });
  } finally {
    if (previous === undefined) {
      delete process.env.AGY_MODEL;
    } else {
      process.env.AGY_MODEL = previous;
    }
    await harness.stop();
  }
});

test('AC8 unknown adapter and missing command fail fast with a clear error', async () => {
  assert.throws(() => createRunner('nope'), UnknownAgentTypeError);
  assert.throws(
    () => createRunner('nope'),
    /Unknown agentType "nope"/,
  );
  const savedCustom = process.env.CUSTOM_AGENT_BIN;
  delete process.env.CUSTOM_AGENT_BIN;
  try {
    assert.throws(() => createRunner('custom'), /CUSTOM_AGENT_BIN/);
  } finally {
    if (savedCustom !== undefined) {
      process.env.CUSTOM_AGENT_BIN = savedCustom;
    }
  }
  const missing = new OpencodeRunner('definitely-missing-binary-xyz');
  await assert.rejects(missing.checkAvailable(), /not available in PATH/);

  // The daemon resolves the runner before claim, so unknown adapters never
  // take work off the queue.
  const harness = await startHarness();
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-ac8-'));
  let daemon;
  try {
    writeFileSync(
      join(dataDir, 'identity.json'),
      JSON.stringify({ workerId: 'w-ac8', workerKey: 'k-ac8', name: 'ac8' }),
    );
    const calls = { claim: 0, poll: 0 };
    const fakeDispatch = {
      id: 'd-ac8',
      taskId: 't-ac8',
      workerId: null,
      status: 'queued',
      agentType: 'nope',
      agentTemplate: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      claimedAt: null,
      finishedAt: null,
    };
    const fakeTask = {
      id: 't-ac8',
      projectId: 'p-ac8',
      title: 'ac8',
      specMarkdown: '# ac8',
      status: 'dispatched',
      originHandoffId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const client = {
      async subscribeWorker() {
        throw new Error('must not subscribe when identity exists');
      },
      async pollNext() {
        calls.poll += 1;
        return { dispatch: fakeDispatch, task: fakeTask };
      },
      async claimDispatch() {
        calls.claim += 1;
        throw new Error('must not claim an unrunnable adapter');
      },
      async postHeartbeat() {},
      async postRunLog() {},
      async finishDispatch() {},
      async listProjectAssignments() {
        return [];
      },
      async reportProjectStatus() {},
    };
    const base = resolveWorkerConfig({
      ORCHESTRATOR_URL: harness.base,
      WORKER_NAME: 'ac8',
      WORKER_DATA_DIR: dataDir,
      WORKER_CAPABILITIES: 'opencode',
      WORKER_KEY: 'k-ac8',
    });
    daemon = new WorkerDaemon({
      config: { ...base, pollIntervalMs: 50, heartbeatIntervalMs: 200 },
      client,
    });
    await daemon.start();
    await waitFor(async () => (calls.poll > 2 ? true : null));
    assert.equal(calls.claim, 0);
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  }
});

test('AC9 coordinator is disabled by default and runs through the registry when enabled', async () => {
  assert.equal(
    resolveCoordinatorConfig({ COORDINATOR_ENABLED: '' }),
    null,
  );
  assert.deepEqual(
    resolveCoordinatorConfig({
      COORDINATOR_ENABLED: '1',
      COORDINATOR_AGENT_TYPE: 'agy',
      COORDINATOR_MODEL: 'm',
    }),
    { agentType: 'agy', model: 'm' },
  );
  const prompt = buildCoordinatorPrompt({
    handoff: {
      ...handoffPayload('failed'),
      id: 'h-1',
      dispatchId: 'd-1',
      runId: 'r-1',
      taskId: 't-1',
      createdAt: new Date().toISOString(),
    },
    originTitle: 'origin',
    priorEvidence: { summary: 'ev', filesChanged: [], exitCode: 1 },
  });
  assert.match(prompt, /coordinator agent/);
  assert.match(prompt, /blocked on x/);

  // Disabled: explicit summarize is rejected.
  const off = await startHarness();
  try {
    const { dispatch } = await setupChain(off);
    const done = await finish(off, dispatch.id, {
      handoff: handoffPayload('failed'),
    });
    const rejected = await api(
      off.base,
      'POST',
      `/api/v1/handoffs/${done.body.handoff.id}/summarize`,
    );
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.error, 'coordinator_disabled');
  } finally {
    await off.stop();
  }

  // Enabled: summarize appends to the follow-up task spec.
  const stub = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run() {
      return { exitCode: 0, summary: 'coord: retry with y', filesChanged: [] };
    },
  };
  const on = await startHarness({
    serverOptions: {
      coordinator: { agentType: 'opencode', model: 'test-model' },
      createCoordinatorRunner: () => stub,
    },
  });
  try {
    const { dispatch } = await setupChain(on);
    const done = await finish(on, dispatch.id, {
      handoff: handoffPayload('failed'),
    });
    const summarized = await api(
      on.base,
      'POST',
      `/api/v1/handoffs/${done.body.handoff.id}/summarize`,
    );
    assert.equal(summarized.status, 200);
    assert.equal(summarized.body.summary, 'coord: retry with y');
    assert.equal(summarized.body.followUpTask.id, done.body.followUpTask.id);
    assert.match(
      summarized.body.followUpTask.specMarkdown,
      /Coordinator summary/,
    );
    assert.match(
      summarized.body.followUpTask.specMarkdown,
      /coord: retry with y/,
    );
  } finally {
    await on.stop();
  }
});

test('AC9 coordinator failure never blocks finish or auto follow-up', async () => {
  const failing = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run() {
      throw new Error('adapter boom');
    },
  };
  const harness = await startHarness({
    serverOptions: {
      coordinator: { agentType: 'opencode', model: null },
      createCoordinatorRunner: () => failing,
    },
  });
  try {
    const { dispatch } = await setupChain(harness);
    const done = await finish(harness, dispatch.id, {
      handoff: handoffPayload('failed'),
    });
    assert.equal(done.status, 200);
    assert.ok(done.body.handoff);
    assert.ok(done.body.followUpTask);
    assert.equal(
      done.body.followUpTask.originHandoffId,
      done.body.handoff.id,
    );
    const onDemand = await api(
      harness.base,
      'POST',
      `/api/v1/handoffs/${done.body.handoff.id}/summarize`,
    );
    assert.equal(onDemand.status, 502);
    assert.equal(onDemand.body.error, 'coordinator_failed');
  } finally {
    await harness.stop();
  }
});

test('AC10 heartbeat re-advertises capabilities and next matches only those', async () => {
  const harness = await startHarness({ auth: true });
  try {
    const login = await api(harness.base, 'POST', '/api/v1/auth/login', {
      password: ADMIN_PASSWORD,
    });
    assert.equal(login.status, 200);
    const cookie = login.headers
      .getSetCookie()[0]
      .split(';')[0];
    const keyOf = async (name, capabilities) => {
      const sub = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
        name,
        capabilities,
      });
      assert.equal(sub.status, 201);
      const approved = await api(
        harness.base,
        'POST',
        `/api/v1/workers/${sub.body.id}/approve`,
        undefined,
        { cookie },
      );
      return { worker: approved.body.worker, key: approved.body.key };
    };
    const agy = await keyOf('cap-agy', ['agy']);

    const project = (
      await api(
        harness.base,
        'POST',
        '/api/v1/projects',
        { name: 'p' },
        { cookie },
      )
    ).body;
    markProjectReady(harness, agy.worker.id, project.id);
    const mkTask = async (title, agentType) => {
      const task = (
        await api(
          harness.base,
          'POST',
          `/api/v1/projects/${project.id}/tasks`,
          { title, specMarkdown: `# ${title}` },
          { cookie },
        )
      ).body;
      return api(
        harness.base,
        'POST',
        `/api/v1/tasks/${task.id}/dispatch`,
        { agentType },
        { cookie },
      );
    };
    const opencodeDispatch = (await mkTask('plain', 'opencode')).body;
    const agyDispatch = (await mkTask('agy work', 'agy')).body;

    // The agy-only worker never sees the opencode dispatch.
    const match = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=agy',
      undefined,
      { authorization: `Bearer ${agy.key}` },
    );
    assert.equal(match.status, 200);
    assert.equal(match.body.id, agyDispatch.id);
    const noMatch = await api(
      harness.base,
      'GET',
      '/api/v1/dispatches/next?capabilities=cursor',
      undefined,
      { authorization: `Bearer ${agy.key}` },
    );
    assert.equal(noMatch.status, 204);

    // Heartbeat re-advertisement is persisted and exposed.
    const beat = await api(
      harness.base,
      'POST',
      '/api/v1/workers/heartbeat',
      { capabilities: ['agy', 'cursor'] },
      { authorization: `Bearer ${agy.key}` },
    );
    assert.equal(beat.status, 200);
    assert.deepEqual(beat.body.capabilities, ['agy', 'cursor']);

    const workers = await api(harness.base, 'GET', '/api/v1/workers', undefined, {
      cookie,
    });
    const listed = workers.body.find((entry) => entry.id === agy.worker.id);
    assert.deepEqual(listed.capabilities, ['agy', 'cursor']);

    const invalid = await api(
      harness.base,
      'POST',
      '/api/v1/workers/heartbeat',
      { capabilities: [] },
      { authorization: `Bearer ${agy.key}` },
    );
    assert.equal(invalid.status, 400);

    assert.equal(opencodeDispatch.agentType, 'opencode');
  } finally {
    await harness.stop();
  }
});

test('AC11 handoff chain reconstructs origin dispatch, run, handoff and follow-up', async () => {
  const harness = await startHarness();
  try {
    const { task, dispatch, run } = await setupChain(harness);
    const done = await finish(harness, dispatch.id, {
      handoff: handoffPayload('failed'),
    });
    const handoffId = done.body.handoff.id;

    const chain = await api(harness.base, 'GET', `/api/v1/handoffs/${handoffId}/chain`);
    assert.equal(chain.status, 200);
    assert.equal(chain.body.handoff.id, handoffId);
    assert.equal(chain.body.handoff.dispatchId, dispatch.id);
    assert.equal(chain.body.originTask.id, task.id);
    assert.equal(chain.body.originDispatch.id, dispatch.id);
    assert.equal(chain.body.originRun.id, run.id);
    assert.equal(chain.body.originRun.dispatchId, dispatch.id);
    assert.equal(chain.body.originRun.evidence.summary, 'finished work');
    assert.equal(chain.body.followUpTask.id, done.body.followUpTask.id);
    assert.equal(chain.body.followUpTask.originHandoffId, handoffId);

    const missing = await api(harness.base, 'GET', '/api/v1/handoffs/nope/chain');
    assert.equal(missing.status, 404);
  } finally {
    await harness.stop();
  }
});
