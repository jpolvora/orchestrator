import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';
import { ensureOriginalIdea, runSpecDrafter, stripOriginalIdeaSection } from '../dist/spec-drafter.js';

const ADMIN_PASSWORD = 'test-spec-draft-password';

async function startHarness({ auth = false, serverOptions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-specdrafts-'));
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
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, timeoutMs = 10000, intervalMs = 25) {
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting');
    await sleep(intervalMs);
  }
}

// stub runner factory helpers
function makeStubRunner(envelope) {
  return {
    agentType: 'opencode',
    async checkAvailable() {},
    async run(prompt, workdir, onLog) {
      onLog(typeof envelope === 'function' ? JSON.stringify(envelope(prompt)) : JSON.stringify(envelope));
      return { exitCode: 0, summary: '' };
    },
  };
}

test('AC questions loop: submit -> needs_answers, answer -> ready', async () => {
  let round = 0;
  const stub = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run(prompt, workdir, onLog) {
      round += 1;
      if (round === 1) {
        onLog(JSON.stringify({ title: 'T', specMarkdown: '## Description\nfoo', questions: [{ id: 'q1', text: 'what color?' }] }));
      } else {
        onLog(JSON.stringify({ title: 'T', specMarkdown: '## Description\nfoo blue', questions: [] }));
      }
      return { exitCode: 0, summary: '' };
    },
  };
  const harness = await startHarness({ serverOptions: { specDrafter: { agentType: 'opencode', model: null, maxRounds: 5 }, createSpecDrafterRunner: () => stub } });
  try {
    const project = (await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })).body;
    const draft = (await api(harness.base, 'POST', `/api/v1/projects/${project.id}/spec-drafts`, { rawIdea: 'add dark mode' })).body;
    assert.equal(draft.status, 'generating');
    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'needs_answers' ? d : null;
    });
    const d1 = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
    assert.equal(d1.questions.length, 1);
    assert.equal(d1.questions[0].id, 'q1');

    const ans = await api(harness.base, 'POST', `/api/v1/spec-drafts/${draft.id}/answers`, { answers: [{ questionId: 'q1', text: 'blue' }] });
    assert.equal(ans.status, 202);
    assert.equal(ans.body.status, 'generating');

    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'ready' ? d : null;
    });
    const d2 = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
    assert.equal(d2.status, 'ready');
    assert.match(d2.generatedSpec, /blue/);
  } finally {
    await harness.stop();
  }
});

test('AC round cap: final pass ready after cap', async () => {
  const stub = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run(prompt, workdir, onLog) {
      // always asks a question
      onLog(JSON.stringify({ title: 'T', specMarkdown: '## Description\nx', questions: [{ id: 'q1', text: 'gap?' }] }));
      return { exitCode: 0, summary: '' };
    },
  };
  const harness = await startHarness({ serverOptions: { specDrafter: { agentType: 'opencode', model: null, maxRounds: 2 }, createSpecDrafterRunner: () => stub } });
  try {
    const project = (await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })).body;
    const draft = (await api(harness.base, 'POST', `/api/v1/projects/${project.id}/spec-drafts`, { rawIdea: 'idea' })).body;
    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'needs_answers' ? d : null;
    });
    // round 1
    await api(harness.base, 'POST', `/api/v1/spec-drafts/${draft.id}/answers`, { answers: [{ questionId: 'q1', text: 'a1' }] });
    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'needs_answers' ? d : null;
    });
    // round 2 (cap)
    await api(harness.base, 'POST', `/api/v1/spec-drafts/${draft.id}/answers`, { answers: [{ questionId: 'q1', text: 'a2' }] });
    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'ready' ? d : null;
    });
    const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
    assert.equal(d.status, 'ready');
    assert.equal(d.rounds, 2);
    assert.match(d.generatedSpec, /Assumptions & Open Questions/);
    assert.match(d.generatedSpec, /gap\?/);
  } finally {
    await harness.stop();
  }
});

test('AC unparseable output -> failed, no partial spec', async () => {
  const stub = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run(prompt, workdir, onLog) {
      onLog('this is not json at all');
      return { exitCode: 0, summary: '' };
    },
  };
  const harness = await startHarness({ serverOptions: { specDrafter: { agentType: 'opencode', model: null, maxRounds: 5 }, createSpecDrafterRunner: () => stub } });
  try {
    const project = (await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })).body;
    const draft = (await api(harness.base, 'POST', `/api/v1/projects/${project.id}/spec-drafts`, { rawIdea: 'idea' })).body;
    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'failed' ? d : null;
    });
    const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
    assert.equal(d.status, 'failed');
    assert.equal(d.generatedSpec, null);
    assert.ok(d.error);
  } finally {
    await harness.stop();
  }
});

test('AC runner-unavailable submit -> 503, no draft', async () => {
  const stub = {
    agentType: 'opencode',
    async checkAvailable() { throw new Error('no binary'); },
    async run() { return { exitCode: 0, summary: '' }; },
  };
  const harness = await startHarness({ serverOptions: { specDrafter: { agentType: 'opencode', model: null, maxRounds: 5 }, createSpecDrafterRunner: () => stub } });
  try {
    const project = (await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })).body;
    const r = await api(harness.base, 'POST', `/api/v1/projects/${project.id}/spec-drafts`, { rawIdea: 'idea' });
    assert.equal(r.status, 503);
    const list = await api(harness.base, 'GET', `/api/v1/projects/${project.id}/spec-drafts`);
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 0);
  } finally {
    await harness.stop();
  }
});

test('AC acceptance original-idea guarantee + double-accept rejection', async () => {
  const stub = makeStubRunner({ title: 'T', specMarkdown: '## Description\nfoo', questions: [] });
  const harness = await startHarness({ serverOptions: { specDrafter: { agentType: 'opencode', model: null, maxRounds: 5 }, createSpecDrafterRunner: () => stub } });
  try {
    const project = (await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })).body;
    const draft = (await api(harness.base, 'POST', `/api/v1/projects/${project.id}/spec-drafts`, { rawIdea: 'raw idea text' })).body;
    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'ready' ? d : null;
    });
    // accept without Original idea in submitted spec
    const accept = await api(harness.base, 'POST', `/api/v1/spec-drafts/${draft.id}/accept`, { title: 'My Task', specMarkdown: '## Description\nfoo' });
    assert.equal(accept.status, 201);
    const task = accept.body;
    assert.match(task.specMarkdown, /^## Original idea\n\nraw idea text/);
    // double accept
    const second = await api(harness.base, 'POST', `/api/v1/spec-drafts/${draft.id}/accept`, { title: 'My Task2', specMarkdown: '## Description\nbar' });
    assert.equal(second.status, 409);
    // no second task
    const tasks = await api(harness.base, 'GET', `/api/v1/projects/${project.id}/tasks`);
    assert.equal(tasks.body.length, 1);
  } finally {
    await harness.stop();
  }
});

test('AC concurrent accept creates no second task', async () => {
  const stub = makeStubRunner({ title: 'T', specMarkdown: '## Description\nfoo', questions: [] });
  const harness = await startHarness({ serverOptions: { specDrafter: { agentType: 'opencode', model: null, maxRounds: 5 }, createSpecDrafterRunner: () => stub } });
  try {
    const project = (await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })).body;
    const draft = (await api(harness.base, 'POST', `/api/v1/projects/${project.id}/spec-drafts`, { rawIdea: 'raw idea text' })).body;
    await waitFor(async () => {
      const d = (await api(harness.base, 'GET', `/api/v1/spec-drafts/${draft.id}`)).body;
      return d.status === 'ready' ? d : null;
    });
    const [a, b] = await Promise.all([
      api(harness.base, 'POST', `/api/v1/spec-drafts/${draft.id}/accept`, { title: 'T1', specMarkdown: '## Description\nfoo' }),
      api(harness.base, 'POST', `/api/v1/spec-drafts/${draft.id}/accept`, { title: 'T2', specMarkdown: '## Description\nbar' }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const tasks = await api(harness.base, 'GET', `/api/v1/projects/${project.id}/tasks`);
    assert.equal(tasks.body.length, 1);
  } finally {
    await harness.stop();
  }
});

test('AC authentication: endpoints 401 without session', async () => {
  const harness = await startHarness({ auth: true, serverOptions: { specDrafter: { agentType: 'opencode', model: null, maxRounds: 5 }, createSpecDrafterRunner: () => makeStubRunner({ title: 'T', specMarkdown: 'x', questions: [] }) } });
  try {
    // project creation itself requires auth -> 401 without cookie
    assert.equal((await api(harness.base, 'POST', '/api/v1/projects', { name: 'p' })).status, 401);
    let r = await api(harness.base, 'POST', '/api/v1/projects/p1/spec-drafts', { rawIdea: 'idea' });
    assert.equal(r.status, 401);
    r = await api(harness.base, 'GET', '/api/v1/spec-drafts/abc');
    assert.equal(r.status, 401);
    r = await api(harness.base, 'GET', '/api/v1/projects/p1/spec-drafts');
    assert.equal(r.status, 401);
    r = await api(harness.base, 'POST', '/api/v1/spec-drafts/abc/answers', { answers: [] });
    assert.equal(r.status, 401);
    r = await api(harness.base, 'POST', '/api/v1/spec-drafts/abc/accept', { title: 't', specMarkdown: 's' });
    assert.equal(r.status, 401);
  } finally {
    await harness.stop();
  }
});

test('runSpecDrafter accepts deps object (no normalizeRunArgs aliases)', async () => {
  const runner = makeStubRunner({ title: 'T', specMarkdown: '## Description\nx', questions: [] });
  const envelope = await runSpecDrafter(
    { rawIdea: 'idea' },
    { config: { agentType: 'opencode', model: null, maxRounds: 5 }, runnerFactory: () => runner },
  );
  assert.equal(envelope.title, 'T');
  assert.match(envelope.specMarkdown, /## Description/);
});

test('safeUpdate logs on db error (CR-005)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-specdrafts-'));
  const db = openDatabase(join(dir, 'test.db'));
  db.exec('DROP TABLE spec_drafts');
  const runner = makeStubRunner({ title: 'T', specMarkdown: '## Description\nx', questions: [] });
  const logs = [];
  const orig = console.log;
  console.log = (x) => { logs.push(String(x)); };
  try {
    await runSpecDrafter(
      { rawIdea: 'idea', draftId: 'draft-1' },
      { db, config: { agentType: 'opencode', model: null, maxRounds: 5 }, runnerFactory: () => runner },
    );
  } finally {
    console.log = orig;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(logs.some((l) => l.includes('spec_draft_update_failed')));
});

test('helpers: ensureOriginalIdea / stripOriginalIdeaSection', () => {
  const raw = 'raw idea';
  const spec = '## Description\nfoo\n\n## Original idea\n\nold\n\n## Acceptance Criteria\nbar';
  const out = ensureOriginalIdea(spec, raw);
  assert.match(out, /^## Original idea\n\nraw idea/);
  assert.match(out, /## Description/);
  assert.doesNotMatch(out, /old/);
  // last section case
  const spec2 = '## Description\nfoo\n\n## Original idea\n\nold';
  const out2 = ensureOriginalIdea(spec2, raw);
  assert.match(out2, /^## Original idea\n\nraw idea/);
  assert.match(out2, /## Description/);
  assert.doesNotMatch(out2, /old/);
  assert.equal(stripOriginalIdeaSection('## Original idea\n\nx\n\n## A\ny'), '## A\ny');
});
