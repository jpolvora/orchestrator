import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveWorkerConfig, isLoopbackHost } from '../dist/worker/config.js';
import {
  createWorkerUiServer,
  startWorkerUiServer,
  startWorkerUiFromConfig,
} from '../dist/worker/ui-server.js';
import { WorkerDaemon } from '../dist/worker/loop.js';
import { WorkerApiError } from '../dist/worker/client.js';
import { FileJobJournal } from '../dist/worker/journal.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logCapture() {
  const entries = [];
  return {
    entries,
    log(level, event, fields = {}) {
      entries.push({ level, event, ...fields });
    },
  };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function listenEphemeral(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

test('worker UI config defaults and env parsing (AC1)', () => {
  const defaults = resolveWorkerConfig({ ORCHESTRATOR_URL: 'http://127.0.0.1:9' });
  assert.equal(defaults.uiHost, '127.0.0.1');
  assert.equal(defaults.uiPort, 3100);
  assert.equal(defaults.uiPortInvalid, false);
  assert.equal(defaults.uiToken, null);

  const explicit = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_UI_HOST: ' 0.0.0.0 ',
    WORKER_UI_PORT: ' 4100 ',
    WORKER_UI_TOKEN: '  secret-token ',
  });
  assert.equal(explicit.uiHost, '0.0.0.0');
  assert.equal(explicit.uiPort, 4100);
  assert.equal(explicit.uiToken, 'secret-token');

  const blank = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_UI_HOST: '   ',
    WORKER_UI_PORT: '   ',
    WORKER_UI_TOKEN: '   ',
  });
  assert.equal(blank.uiHost, '127.0.0.1');
  assert.equal(blank.uiPort, 3100);
  assert.equal(blank.uiToken, null);

  const disabled = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_UI_PORT: '0',
  });
  assert.equal(disabled.uiPort, 0);
  assert.equal(disabled.uiPortInvalid, false);
});

test('worker UI config invalid ports are flagged, not thrown (AC2)', () => {
  for (const raw of ['not-a-port', '3100.5', '-1', '65536', '70000']) {
    const config = resolveWorkerConfig({
      ORCHESTRATOR_URL: 'http://127.0.0.1:9',
      WORKER_UI_PORT: raw,
    });
    assert.equal(config.uiPortInvalid, true, `port ${raw} should be invalid`);
  }
});

test('loopback host detection (AC3)', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('LOCALHOST'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('192.168.0.10'), false);
  assert.equal(isLoopbackHost(''), false);
});

test('UI starter listens on configured host/port and serves shell (AC1)', async () => {
  const port = await freePort();
  const { entries, log } = logCapture();
  const handle = await startWorkerUiServer({
    host: '127.0.0.1',
    port,
    token: null,
    log,
    getSnapshot: () => ({ workerName: 'ui-test-worker' }),
  });
  try {
    assert.ok(handle, 'expected a listening UI handle');
    assert.equal(handle.port, port);
    assert.ok(entries.some((entry) => entry.event === 'worker_ui_listening'));

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok', ui: 'worker' });

    const shell = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await shell.text(), /Worker monitoring/);

    const appJs = await fetch(`http://127.0.0.1:${port}/app.js`);
    assert.equal(appJs.status, 200);
    assert.match(await appJs.text(), /sessionStorage/);

    const styles = await fetch(`http://127.0.0.1:${port}/styles.css`);
    assert.equal(styles.status, 200);
    assert.match(await styles.text(), /--color-surface/);

    const status = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { workerName: 'ui-test-worker' });
  } finally {
    await handle?.close();
  }
});

test('UI starter does not listen when port is 0 (AC1)', async () => {
  const { entries, log } = logCapture();
  const config = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_UI_PORT: '0',
  });
  const handle = await startWorkerUiFromConfig(config, { log });
  assert.equal(handle, null);
  assert.ok(entries.some((entry) => entry.event === 'worker_ui_disabled'));
});

test('UI starter logs invalid config and serves nothing (AC2)', async () => {
  const { entries, log } = logCapture();
  const config = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_UI_PORT: 'bogus',
  });
  const handle = await startWorkerUiFromConfig(config, { log });
  assert.equal(handle, null);
  const entry = entries.find((candidate) => candidate.event === 'worker_ui_config_invalid');
  assert.ok(entry, 'expected worker_ui_config_invalid log');
  assert.equal(entry.level, 'error');
});

test('UI starter logs bind failure and returns no UI (AC2)', async () => {
  const blocker = createServer();
  const port = await listenEphemeral(blocker);
  const { entries, log } = logCapture();
  try {
    const handle = await startWorkerUiServer({
      host: '127.0.0.1',
      port,
      token: null,
      log,
    });
    assert.equal(handle, null);
    assert.ok(entries.some((entry) => entry.event === 'worker_ui_listen_failed'));
  } finally {
    await closeServer(blocker);
  }
});

test('daemon poll loop continues unaffected by a UI bind failure (AC2)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-ui-daemon-'));
  const blocker = createServer();
  const takenPort = await listenEphemeral(blocker);
  const calls = { poll: 0 };
  const fakeClient = {
    async subscribeWorker() {
      return { id: 'worker-ui-test' };
    },
    async pollNext() {
      calls.poll += 1;
      return null;
    },
    async claimDispatch() {
      throw new Error('unreachable in this test');
    },
    async postHeartbeat() {},
    async postRunLog() {},
    async finishDispatch() {},
    async listProjectAssignments() {
      return [];
    },
    async reportProjectStatus() {
      return {};
    },
  };
  const base = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_DATA_DIR: dataDir,
    WORKER_CAPABILITIES: 'opencode',
  });
  const daemon = new WorkerDaemon({
    config: { ...base, pollIntervalMs: 40, heartbeatIntervalMs: 1000 },
    client: fakeClient,
    capabilityProbe: async () => true,
  });
  try {
    await daemon.start();
    // Wait for at least one poll, then fail a UI bind on the taken port.
    for (let attempt = 0; attempt < 50 && calls.poll === 0; attempt += 1) {
      await sleep(20);
    }
    assert.ok(calls.poll > 0, 'expected the daemon to poll before the UI failure');
    const { log } = logCapture();
    const handle = await startWorkerUiServer({
      host: '127.0.0.1',
      port: takenPort,
      token: null,
      log,
    });
    assert.equal(handle, null);
    const pollsAtFailure = calls.poll;
    await sleep(160);
    assert.ok(
      calls.poll > pollsAtFailure,
      `expected polling to continue after UI bind failure (was ${pollsAtFailure}, now ${calls.poll})`,
    );
  } finally {
    await daemon.stop();
    await closeServer(blocker);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('non-loopback UI without token refuses to listen (AC3)', async () => {
  const { entries, log } = logCapture();
  const port = await freePort();
  const handle = await startWorkerUiServer({
    host: '0.0.0.0',
    port,
    token: null,
    log,
  });
  assert.equal(handle, null);
  const entry = entries.find((candidate) =>
    ['worker_ui_config_invalid', 'worker_ui_listen_failed'].includes(candidate.event),
  );
  assert.ok(entry, 'expected a refusal/error log entry');
  assert.equal(entry.level, 'error');
  assert.match(JSON.stringify(entry), /non-loopback|without.*token|refus/i);
  // Nothing should be listening on the requested port.
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
});

test('non-loopback UI with token does listen (AC3 positive branch)', async () => {
  const port = await freePort();
  const { log } = logCapture();
  const handle = await startWorkerUiServer({
    host: '0.0.0.0',
    port,
    token: 'secret-token',
    log,
    getSnapshot: () => ({ workerName: 'wide-worker' }),
  });
  try {
    assert.ok(handle, 'expected UI to listen when a token is set');
    const unauthorized = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(unauthorized.status, 401);
  } finally {
    await handle?.close();
  }
});

test('token gates every UI API request with Bearer auth (AC4)', async () => {
  const server = createWorkerUiServer({
    host: '127.0.0.1',
    port: 0,
    token: 'secret-token',
    getSnapshot: () => ({ workerName: 'gated-worker' }),
  });
  const port = await listenEphemeral(server);
  try {
    const noAuth = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(noAuth.status, 401);

    const wrong = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrong.status, 401);

    const correct = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    assert.equal(correct.status, 200);
    assert.deepEqual(await correct.json(), { workerName: 'gated-worker' });

    // Unknown API routes are gated too, not just /api/status.
    const unknownNoAuth = await fetch(`http://127.0.0.1:${port}/api/nope`);
    assert.equal(unknownNoAuth.status, 401);

    // Liveness and the static shell stay reachable so the UI can prompt.
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    const shell = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(shell.status, 200);
  } finally {
    await closeServer(server);
  }
});

async function startStubOrchestrator() {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const json = (body) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && pathname === '/api/v1/workers/subscribe') return json({ id: 'worker-ui-e2e' });
    if (pathname === '/api/v1/workers/me/project-assignments') return json([]);
    if (pathname === '/api/v1/workers/heartbeat') return json({});
    if (pathname === '/api/v1/dispatches/next') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'not_found' }));
  });
  const port = await listenEphemeral(server);
  return { server, base: `http://127.0.0.1:${port}` };
}

function spawnWorkerProcess(envOverrides) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-ui-e2e-'));
  let output = '';
  const child = spawn(
    process.execPath,
    [join(repoRoot, 'dist', 'index.js'), '--role=worker'],
    {
      env: {
        ...process.env,
        WORKER_DATA_DIR: dir,
        WORKER_CAPABILITIES: 'opencode',
        WORKER_POLL_INTERVAL_MS: '200',
        ...envOverrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return {
    child,
    dir,
    output: () => output,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([
          new Promise((resolve) => child.once('exit', resolve)),
          sleep(5000).then(() => child.kill('SIGKILL')),
        ]).catch(() => {});
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitUntil(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(100);
  }
  return false;
}

test('worker process listens on WORKER_UI_HOST:WORKER_UI_PORT at startup (AC1)', async () => {
  const stub = await startStubOrchestrator();
  const uiPort = await freePort();
  const worker = spawnWorkerProcess({
    ORCHESTRATOR_URL: stub.base,
    WORKER_UI_HOST: '127.0.0.1',
    WORKER_UI_PORT: String(uiPort),
  });
  try {
    const up = await waitUntil(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${uiPort}/health`);
        return res.ok;
      } catch {
        return false;
      }
    });
    assert.ok(up, `UI health never came up; worker output:\n${worker.output()}`);
    assert.match(worker.output(), /worker_ui_listening/);
    assert.match(worker.output(), /worker_loop_started/);
  } finally {
    await worker.stop();
    await closeServer(stub.server);
  }
});

test('worker process logs invalid UI port and still starts its loop (AC2)', async () => {
  const stub = await startStubOrchestrator();
  const worker = spawnWorkerProcess({
    ORCHESTRATOR_URL: stub.base,
    WORKER_UI_HOST: '127.0.0.1',
    WORKER_UI_PORT: 'bogus',
  });
  try {
    const logged = await waitUntil(async () =>
      /worker_ui_config_invalid/.test(worker.output()) &&
      /worker_loop_started/.test(worker.output()),
    );
    assert.ok(logged, `expected refusal + loop logs; worker output:\n${worker.output()}`);
  } finally {
    await worker.stop();
    await closeServer(stub.server);
  }
});

test('worker UI client prompts once and keeps the token in sessionStorage (AC4)', () => {
  const appJs = readFileSync(join(repoRoot, 'web-worker', 'app.js'), 'utf8');
  assert.match(appJs, /sessionStorage\.getItem/);
  assert.match(appJs, /sessionStorage\.setItem/);
  assert.match(appJs, /prompt\(/);
  assert.match(appJs, /Bearer/);
});

test('worker UI exposes no mutating endpoint or control (AC5)', async () => {
  const server = createWorkerUiServer({
    host: '127.0.0.1',
    port: 0,
    token: null,
    getSnapshot: () => ({ workerName: 'readonly-worker', activeJobs: [] }),
  });
  const port = await listenEphemeral(server);
  try {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of ['/api/status', '/api/jobs']) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
        assert.equal(res.status, 404, `${method} ${path} must not exist`);
      }
    }
  } finally {
    await closeServer(server);
  }
  const html = readFileSync(join(repoRoot, 'web-worker', 'index.html'), 'utf8');
  const appJs = readFileSync(join(repoRoot, 'web-worker', 'app.js'), 'utf8');
  for (const source of [html, appJs]) {
    assert.doesNotMatch(source, /<button[\s>]/i);
    assert.doesNotMatch(source, /<form[\s>]/i);
    assert.doesNotMatch(source, /<input[\s>]/i);
    assert.doesNotMatch(source, /<select[\s>]/i);
    assert.doesNotMatch(source, /<textarea[\s>]/i);
  }
  assert.doesNotMatch(appJs, /method\s*:/);
});

test('worker UI shell uses the sidebar design system without banned styling (AC6)', () => {
  const html = readFileSync(join(repoRoot, 'web-worker', 'index.html'), 'utf8');
  const appJs = readFileSync(join(repoRoot, 'web-worker', 'app.js'), 'utf8');
  assert.match(html, /class="shell"/);
  assert.match(html, /class="sidebar"/);
  assert.match(html, /href="\/styles\.css"/);
  for (const nav of [
    ['Overview', '#/'],
    ['Jobs', '#/jobs'],
    ['History', '#/history'],
    ['Schedules', '#/schedules'],
    ['Config', '#/config'],
  ]) {
    assert.ok(html.includes(`href="${nav[1]}"`), `missing ${nav[0]} nav link`);
    assert.ok(html.includes(`>${nav[0]}<`), `missing ${nav[0]} nav label`);
  }
  assert.match(appJs, /aria-current/);
  assert.match(appJs, /status-/);
  assert.match(appJs, /class="card"/);
  const banned = /gradient|backdrop-filter|fonts\.googleapis|@import|url\(\s*['"]?https?:/i;
  assert.doesNotMatch(html, banned);
  assert.doesNotMatch(appJs, banned);
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.doesNotMatch(html, emoji);
  assert.doesNotMatch(appJs, emoji);
  const styles = readFileSync(join(repoRoot, 'web', 'styles.css'), 'utf8');
  assert.match(styles, /--font-size-base:\s*13px/);
  assert.match(styles, /--font-sans:\s*system-ui/);
  assert.doesNotMatch(styles, banned);
  for (const match of styles.matchAll(/border-radius:\s*(\d+)px/g)) {
    assert.ok(Number(match[1]) <= 8, `radius ${match[1]}px exceeds 8px`);
  }
});

test('worker UI renders overview fields and jobs empty state (AC7/AC8 static)', () => {
  const appJs = readFileSync(join(repoRoot, 'web-worker', 'app.js'), 'utf8');
  for (const key of [
    'workerName',
    'workerId',
    'orchestratorUrl',
    'connected',
    'awaitingApproval',
    'capabilities',
    'slotsBusy',
    'slotsTotal',
    'slotsAvailable',
    'uptimeMs',
    'startedAt',
    'lastPollAt',
    'lastHeartbeatAt',
    '/api/status',
  ]) {
    assert.ok(appJs.includes(key), `overview rendering must use ${key}`);
  }
  for (const key of ['/api/jobs', 'taskId', 'agentType', 'elapsedSince', 'No jobs running.']) {
    assert.ok(appJs.includes(key), `jobs rendering must use ${key}`);
  }
  assert.match(appJs, /setInterval/);
  assert.match(appJs, /5000/);
});

function fakeDaemonClient(overrides = {}) {
  return {
    async subscribeWorker() {
      return { id: 'worker-status-test' };
    },
    async pollNext() {
      return null;
    },
    async claimDispatch() {
      throw new Error('unreachable in this test');
    },
    async postHeartbeat() {},
    async postRunLog() {},
    async finishDispatch() {},
    async listProjectAssignments() {
      return [];
    },
    async reportProjectStatus() {
      return {};
    },
    ...overrides,
  };
}

function statusDaemonConfig(dataDir, extraEnv = {}) {
  const base = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_NAME: 'status-worker',
    WORKER_DATA_DIR: dataDir,
    WORKER_CAPABILITIES: 'opencode',
    WORKER_KEY: 'status-test-key',
    ...extraEnv,
  });
  return { ...base, pollIntervalMs: 30, heartbeatIntervalMs: 1000 };
}

test('daemon status snapshot exposes the overview fields (AC7)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-ui-status-'));
  const daemon = new WorkerDaemon({
    config: statusDaemonConfig(dataDir),
    client: fakeDaemonClient(),
    capabilityProbe: async () => true,
  });
  try {
    await daemon.start();
    const ready = await waitUntil(async () => {
      const snapshot = daemon.status();
      return snapshot.lastPollAt !== null && snapshot.lastHeartbeatAt !== null;
    });
    assert.ok(ready, 'expected lastPollAt and lastHeartbeatAt to be recorded');
    const snapshot = daemon.status();
    assert.equal(snapshot.workerId, 'worker-status-test');
    assert.equal(snapshot.workerName, 'status-worker');
    assert.equal(snapshot.orchestratorUrl, 'http://127.0.0.1:9');
    assert.equal(typeof snapshot.connected, 'boolean');
    assert.equal(snapshot.awaitingApproval, false);
    assert.deepEqual(snapshot.capabilities, ['opencode']);
    assert.equal(snapshot.slotsTotal, 2);
    assert.equal(snapshot.slotsBusy, 0);
    assert.equal(snapshot.slotsAvailable, 2);
    assert.ok(Number(snapshot.uptimeMs) >= 0);
    assert.ok(!Number.isNaN(Date.parse(snapshot.startedAt)));
    assert.ok(!Number.isNaN(Date.parse(snapshot.lastPollAt)));
    assert.ok(!Number.isNaN(Date.parse(snapshot.lastHeartbeatAt)));
    assert.deepEqual(snapshot.activeJobs, []);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon status flags awaiting approval after a 401 poll (AC7)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-ui-awaiting-'));
  const daemon = new WorkerDaemon({
    config: statusDaemonConfig(dataDir),
    client: fakeDaemonClient({
      async pollNext() {
        throw new WorkerApiError(401, 'unauthorized', 'worker not approved');
      },
    }),
    capabilityProbe: async () => true,
  });
  try {
    await daemon.start();
    const flagged = await waitUntil(async () => daemon.status().awaitingApproval);
    assert.ok(flagged, 'expected awaitingApproval after a 401 poll');
    assert.notEqual(daemon.status().lastPollAt, null);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('running job appears in daemon status and GET /api/jobs (AC8)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-ui-job-'));
  const task = {
    id: 'task-1',
    projectId: 'proj-1',
    title: 'Snapshot job title',
    specMarkdown: '# Snapshot job spec',
  };
  const dispatch = { id: 'dispatch-1', taskId: 'task-1', agentType: 'opencode', agentTemplate: null };
  const run = { id: 'run-1', dispatchId: 'dispatch-1', taskId: 'task-1' };
  const project = { id: 'proj-1', name: 'Proj', repoUrl: null, branch: null };
  let polls = 0;
  const blockingRunner = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run(_prompt, _workdir, _onChunk, signal) {
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { exitCode: 1, summary: 'stopped', filesChanged: [] };
    },
  };
  const fakeProjects = {
    async prepareProject() {
      return { headSha: 'fake-head-sha' };
    },
    hasClone() {
      return true;
    },
    async prepareRunWorktree(proj, runId) {
      const workdir = join(dataDir, 'projects', proj.id, 'worktrees', runId);
      mkdirSync(workdir, { recursive: true });
      return { workdir, headSha: 'fake-head-sha' };
    },
    async captureFilesChanged() {
      return [];
    },
    async deliverWorktree(_proj, { baseSha }) {
      return { branch: null, commitSha: baseSha, pushed: false };
    },
    async removeWorktree(proj, runId) {
      rmSync(join(dataDir, 'projects', proj.id, 'worktrees', runId), {
        recursive: true,
        force: true,
      });
    },
  };
  const daemon = new WorkerDaemon({
    config: statusDaemonConfig(dataDir),
    client: fakeDaemonClient({
      async pollNext() {
        polls += 1;
        return polls === 1 ? { dispatch, task, project } : null;
      },
      async claimDispatch() {
        return { dispatch, run, task, project };
      },
    }),
    runnerFactory: () => blockingRunner,
    capabilityProbe: async () => true,
    projectManager: fakeProjects,
  });
  let ui = null;
  try {
    await daemon.start();
    const running = await waitUntil(async () => daemon.status().activeJobs.length === 1);
    assert.ok(running, 'expected one active job in the daemon snapshot');
    const [job] = daemon.status().activeJobs;
    assert.equal(job.dispatchId, 'dispatch-1');
    assert.equal(job.runId, 'run-1');
    assert.equal(job.taskId, 'task-1');
    assert.equal(job.title, 'Snapshot job title');
    assert.equal(job.agentType, 'opencode');
    assert.ok(!Number.isNaN(Date.parse(job.startedAt)));
    assert.equal(daemon.status().slotsBusy, 1);

    const { log } = logCapture();
    ui = await startWorkerUiServer({
      host: '127.0.0.1',
      port: await freePort(),
      token: null,
      log,
      getSnapshot: () => daemon.status(),
    });
    assert.ok(ui, 'expected the UI server to listen');
    const res = await fetch(`http://127.0.0.1:${ui.port}/api/jobs`);
    assert.equal(res.status, 200);
    const jobs = await res.json();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].taskId, 'task-1');
    assert.equal(jobs[0].title, 'Snapshot job title');
    assert.equal(jobs[0].agentType, 'opencode');
  } finally {
    await ui?.close();
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---- 00011 task-3: journal (AC9), history/detail APIs (AC10), schedules (AC11) ----

function journalRecord(i, over = {}) {
  const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  const finishedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i) + 1500).toISOString();
  return {
    runId: `run-${i}`,
    dispatchId: `dispatch-${i}`,
    taskId: `task-${i}`,
    taskTitle: `Title ${i}`,
    projectId: 'proj-1',
    projectName: 'Proj',
    agentType: 'opencode',
    status: 'succeeded',
    exitCode: 0,
    summary: `summary ${i}`,
    filesChanged: ['src/a.ts'],
    prompt: `prompt ${i}`,
    logTail: `log ${i}`,
    delivery: { branch: `orchestrator/dispatch-${i}`, pushed: true },
    startedAt,
    finishedAt,
    durationMs: 1500,
    ...over,
  };
}

test('journal appends newest-first, caps fields, retains 200, skips corrupt lines (AC9)', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-journal-'));
  try {
    const journal = new FileJobJournal(dataDir);
    assert.deepEqual(journal.list(), []);
    assert.equal(journal.get('missing'), null);
    for (let i = 1; i <= 201; i += 1) {
      journal.append(journalRecord(i));
    }
    const all = journal.list(200);
    assert.equal(all.length, 200);
    assert.equal(all[0].runId, 'run-201');
    assert.equal(all[199].runId, 'run-2', 'oldest record dropped by retention cap');
    assert.equal(journal.get('run-1'), null);
    assert.equal(journal.list().length, 50, 'default history limit is 50');
    assert.equal(statSync(journal.filePath).mode & 0o777, 0o600);

    journal.append(
      journalRecord(999, { prompt: 'x'.repeat(300_000), logTail: 'y'.repeat(9_000) }),
    );
    const capped = journal.get('run-999');
    assert.equal(capped.prompt.length, 256_000);
    assert.equal(capped.logTail.length, 4_000);

    const lines = readFileSync(journal.filePath, 'utf8').split('\n');
    lines.splice(5, 0, '{corrupt');
    writeFileSync(journal.filePath, lines.join('\n'));
    const reread = new FileJobJournal(dataDir);
    assert.equal(reread.list(200).length, 200, 'corrupt line skipped, valid records intact');
    assert.equal(reread.get('run-999').runId, 'run-999');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('history API is newest-first with limit; detail 404s unknown runs (AC10)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-journal-api-'));
  const journal = new FileJobJournal(dataDir);
  journal.append(journalRecord(1));
  journal.append(journalRecord(2, { status: 'failed', exitCode: 3 }));
  journal.append(journalRecord(3, { status: 'cancelled', exitCode: 1 }));
  const { log } = logCapture();
  const handle = await startWorkerUiServer({
    host: '127.0.0.1',
    port: await freePort(),
    token: null,
    log,
    journal,
    getSnapshot: () => ({ workerName: 'history-worker', activeJobs: [] }),
  });
  try {
    assert.ok(handle, 'expected the UI server to listen');
    const history = await (await fetch(`http://127.0.0.1:${handle.port}/api/history`)).json();
    assert.deepEqual(history.map((r) => r.runId), ['run-3', 'run-2', 'run-1']);
    const limited = await (
      await fetch(`http://127.0.0.1:${handle.port}/api/history?limit=2`)
    ).json();
    assert.deepEqual(limited.map((r) => r.runId), ['run-3', 'run-2']);

    const detailRes = await fetch(`http://127.0.0.1:${handle.port}/api/history/run-2`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.status, 'failed');
    assert.equal(detail.exitCode, 3);
    assert.equal(detail.prompt, 'prompt 2');
    assert.deepEqual(detail.filesChanged, ['src/a.ts']);
    assert.equal(detail.delivery.branch, 'orchestrator/dispatch-2');
    assert.equal(detail.delivery.pushed, true);

    const missing = await fetch(`http://127.0.0.1:${handle.port}/api/history/run-nope`);
    assert.equal(missing.status, 404);
    const post = await fetch(`http://127.0.0.1:${handle.port}/api/history`, { method: 'POST' });
    assert.equal(post.status, 404, 'history stays read-only');
  } finally {
    await handle?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function journalDaemonScenario(dataDir, { runner, projectOver = {}, journal = null }) {
  const task = {
    id: 'task-1',
    projectId: 'proj-1',
    title: 'Journal job title',
    specMarkdown: '# Journal spec body',
  };
  const dispatch = { id: 'dispatch-1', taskId: 'task-1', agentType: 'opencode', agentTemplate: null };
  const run = { id: 'run-1', dispatchId: 'dispatch-1', taskId: 'task-1' };
  const project = { id: 'proj-1', name: 'Proj One', repoUrl: 'https://example.invalid/repo.git', branch: 'main' };
  let polls = 0;
  const finishes = [];
  const client = fakeDaemonClient({
    async pollNext() {
      polls += 1;
      return polls === 1 ? { dispatch, task, project } : null;
    },
    async claimDispatch() {
      return { dispatch, run, task, project };
    },
    async finishDispatch(_url, _key, _id, body) {
      finishes.push(body);
    },
  });
  const projects = {
    async prepareProject() {
      return { headSha: 'fake-head-sha' };
    },
    hasClone() {
      return true;
    },
    async prepareRunWorktree(proj, runId) {
      const workdir = join(dataDir, 'projects', proj.id, 'worktrees', runId);
      mkdirSync(workdir, { recursive: true });
      return { workdir, headSha: 'fake-head-sha' };
    },
    async captureFilesChanged() {
      return ['src/changed.ts'];
    },
    async deliverWorktree() {
      return { branch: 'orchestrator/dispatch-1', commitSha: 'abc123', pushed: true };
    },
    async removeWorktree(proj, runId) {
      rmSync(join(dataDir, 'projects', proj.id, 'worktrees', runId), {
        recursive: true,
        force: true,
      });
    },
    ...projectOver,
  };
  const daemon = new WorkerDaemon({
    config: statusDaemonConfig(dataDir),
    client,
    runnerFactory: () => runner,
    capabilityProbe: async () => true,
    projectManager: projects,
    ...(journal ? { journal } : {}),
  });
  return { daemon, finishes };
}

test('daemon journals a succeeded job with prompt, delivery and log tail (AC9)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-journal-job-'));
  const runner = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run(_prompt, _workdir, onChunk) {
      onChunk('hello log line\nsecond tail');
      return { exitCode: 0, summary: 'did the thing', filesChanged: ['runner-lie.ts'] };
    },
  };
  const { daemon, finishes } = journalDaemonScenario(dataDir, { runner });
  try {
    await daemon.start();
    const journaled = await waitUntil(async () =>
      new FileJobJournal(dataDir).list(10).length === 1,
    );
    assert.ok(journaled, 'expected one journal record after the job finished');
    const [record] = new FileJobJournal(dataDir).list(10);
    assert.equal(record.runId, 'run-1');
    assert.equal(record.dispatchId, 'dispatch-1');
    assert.equal(record.taskId, 'task-1');
    assert.equal(record.taskTitle, 'Journal job title');
    assert.equal(record.projectId, 'proj-1');
    assert.equal(record.projectName, 'Proj One');
    assert.equal(record.agentType, 'opencode');
    assert.equal(record.status, 'succeeded');
    assert.equal(record.exitCode, 0);
    assert.equal(record.summary, 'did the thing');
    assert.deepEqual(record.filesChanged, ['src/changed.ts']);
    assert.equal(record.delivery.branch, 'orchestrator/dispatch-1');
    assert.equal(record.delivery.pushed, true);
    assert.match(record.prompt, /Journal job title/);
    assert.match(record.prompt, /Journal spec body/);
    assert.match(record.logTail, /hello log line/);
    assert.match(record.logTail, /second tail/);
    assert.ok(!Number.isNaN(Date.parse(record.startedAt)));
    assert.ok(!Number.isNaN(Date.parse(record.finishedAt)));
    assert.ok(record.durationMs >= 0);
    assert.equal(finishes.length, 1);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon journals a git-preparation failure job (AC9)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-journal-gitfail-'));
  const runner = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run() {
      throw new Error('runner should not run after a preparation failure');
    },
  };
  const { daemon } = journalDaemonScenario(dataDir, {
    runner,
    projectOver: {
      async prepareRunWorktree() {
        throw new Error('clone exploded');
      },
    },
  });
  try {
    await daemon.start();
    const journaled = await waitUntil(async () =>
      new FileJobJournal(dataDir).list(10).length === 1,
    );
    assert.ok(journaled, 'expected a journal record for the preparation failure');
    const [record] = new FileJobJournal(dataDir).list(10);
    assert.equal(record.status, 'failed');
    assert.equal(record.exitCode, 1);
    assert.match(record.summary, /git preparation failed: clone exploded/);
    assert.equal(record.delivery.branch, null);
    assert.equal(record.delivery.pushed, false);
    assert.match(record.prompt, /Journal spec body/);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon journals a cancelled job (AC9)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-journal-cancel-'));
  const runner = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run(_prompt, _workdir, onChunk, signal) {
      onChunk('partial output before cancel');
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { exitCode: 1, summary: 'stopped early', filesChanged: [] };
    },
  };
  const { daemon } = journalDaemonScenario(dataDir, { runner });
  try {
    await daemon.start();
    const running = await waitUntil(async () => daemon.status().activeJobs.length === 1);
    assert.ok(running, 'expected the job to be running');
    const entry = daemon.activeJobs.get('dispatch-1');
    assert.ok(entry, 'expected an active job entry');
    entry.cancelled = true;
    entry.controller.abort();
    const journaled = await waitUntil(async () =>
      new FileJobJournal(dataDir).list(10).length === 1,
    );
    assert.ok(journaled, 'expected a journal record for the cancelled job');
    const [record] = new FileJobJournal(dataDir).list(10);
    assert.equal(record.status, 'cancelled');
    assert.match(record.logTail, /partial output before cancel/);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon journals a runner failure job (AC9)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-journal-runfail-'));
  const runner = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run() {
      throw new Error('agent exploded');
    },
  };
  const { daemon, finishes } = journalDaemonScenario(dataDir, { runner });
  try {
    await daemon.start();
    const journaled = await waitUntil(async () =>
      new FileJobJournal(dataDir).list(10).length === 1,
    );
    assert.ok(journaled, 'expected a journal record for the runner failure');
    const [record] = new FileJobJournal(dataDir).list(10);
    assert.equal(record.status, 'failed');
    assert.equal(record.exitCode, 1);
    assert.match(record.summary, /agent runner failed: agent exploded/);
    assert.equal(finishes.length, 1);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('worker UI history, job detail and schedules views use journal and snapshot fields (AC10/AC11)', () => {
  const appJs = readFileSync(join(repoRoot, 'web-worker', 'app.js'), 'utf8');
  for (const key of [
    '/api/history',
    '/api/history/',
    'record.prompt',
    'record.summary',
    'record.exitCode',
    'record.filesChanged',
    'record.delivery',
    'record.logTail',
    'record.startedAt',
    'record.finishedAt',
    'record.durationMs',
    'record.agentType',
    'encodeURIComponent(record.runId',
    'Back to history',
  ]) {
    assert.ok(appJs.includes(key), `history/detail rendering must use ${key}`);
  }
  for (const key of [
    'pollIntervalMs',
    'heartbeatIntervalMs',
    'slotsTotal',
    'lastPollAt',
    'lastHeartbeatAt',
    '/api/history?limit=10',
    'Recent job durations',
  ]) {
    assert.ok(appJs.includes(key), `schedules rendering must use ${key}`);
  }
});

// ---- 00011 task-4: config view (AC12), resilience (AC13), secret redaction (AC14) ----

test('GET /api/config shows effective config and never leaks secrets (AC12/AC14)', async () => {
  const port = await freePort();
  const config = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://orch.example:3000/',
    WORKER_NAME: 'config-worker',
    WORKER_DATA_DIR: '/tmp/worker-config-test-data',
    WORKER_KEY: 'worker-secret-key-123',
    WORKER_UI_HOST: '127.0.0.1',
    WORKER_UI_PORT: String(port),
    WORKER_UI_TOKEN: 'ui-secret-token-456',
    WORKER_SLOTS: '3',
    WORKER_CAPABILITIES: 'opencode,agy',
    WORKER_POLL_INTERVAL_MS: '1234',
    WORKER_HEARTBEAT_INTERVAL_MS: '5678',
  });
  const { log } = logCapture();
  const handle = await startWorkerUiFromConfig(config, {
    log,
    getSnapshot: () => ({ workerName: 'config-worker' }),
  });
  try {
    assert.ok(handle, 'expected the UI server to listen');
    const noAuth = await fetch(`http://127.0.0.1:${port}/api/config`);
    assert.equal(noAuth.status, 401, 'config endpoint is token-gated like every API');
    const wrong = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { authorization: 'Bearer nope' },
    });
    assert.equal(wrong.status, 401);

    const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { authorization: 'Bearer ui-secret-token-456' },
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('worker-secret-key-123'), 'config must not contain WORKER_KEY');
    assert.ok(!text.includes('ui-secret-token-456'), 'config must not contain WORKER_UI_TOKEN');
    const body = JSON.parse(text);
    assert.equal(body.orchestratorUrl, 'http://orch.example:3000');
    assert.equal(body.dataDir, '/tmp/worker-config-test-data');
    assert.equal(body.pollIntervalMs, 1234);
    assert.equal(body.heartbeatIntervalMs, 5678);
    assert.equal(body.slotsTotal, 3);
    assert.deepEqual(body.capabilities, ['opencode', 'agy']);
    assert.equal(body.uiHost, '127.0.0.1');
    assert.equal(body.uiPort, port);
    assert.equal(body.workerKey, 'masked');
    assert.equal(body.workerKeySet, true);
    assert.equal(body.uiToken, undefined);

    const post = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: 'POST',
      headers: { authorization: 'Bearer ui-secret-token-456' },
    });
    assert.equal(post.status, 404, 'config stays read-only');
  } finally {
    await handle?.close();
  }
});

test('GET /api/config shows the worker key as unset when none is configured (AC12)', async () => {
  const config = resolveWorkerConfig({
    ORCHESTRATOR_URL: 'http://127.0.0.1:9',
    WORKER_UI_PORT: '3100',
  });
  const server = createWorkerUiServer({
    host: '127.0.0.1',
    port: 0,
    token: null,
    config,
    getSnapshot: () => ({}),
  });
  const port = await listenEphemeral(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/config`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.workerKey, 'unset');
    assert.equal(body.workerKeySet, false);
    assert.equal(body.orchestratorUrl, 'http://127.0.0.1:9');
    assert.equal(body.uiHost, '127.0.0.1');
    assert.equal(body.uiPort, 3100);
  } finally {
    await closeServer(server);
  }
});

test('worker UI config view renders the redacted config fields (AC12)', () => {
  const appJs = readFileSync(join(repoRoot, 'web-worker', 'app.js'), 'utf8');
  for (const key of [
    '/api/config',
    'renderConfig',
    'orchestratorUrl',
    'dataDir',
    'pollIntervalMs',
    'heartbeatIntervalMs',
    'slotsTotal',
    'capabilities',
    'uiHost',
    'uiPort',
    'workerKeySet',
  ]) {
    assert.ok(appJs.includes(key), `config rendering must use ${key}`);
  }
  assert.match(appJs, /Masked/);
  assert.match(appJs, /Unset/);
  assert.doesNotMatch(appJs, /config\.uiToken/);
  assert.doesNotMatch(appJs, /No configuration to show yet/);
});

test('journal write failure is logged and swallowed; the job still finishes (AC13)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-journal-fail-'));
  const runner = {
    agentType: 'opencode',
    async checkAvailable() {},
    async run() {
      return { exitCode: 0, summary: 'did the thing despite journal', filesChanged: [] };
    },
  };
  const throwingJournal = {
    append() {
      throw new Error('disk full');
    },
    list() {
      return [];
    },
    get() {
      return null;
    },
    getByRunId() {
      return null;
    },
  };
  const { daemon, finishes } = journalDaemonScenario(dataDir, {
    runner,
    journal: throwingJournal,
  });
  const captured = [];
  const originalError = console.error;
  console.error = (...args) => {
    captured.push(args.join(' '));
  };
  try {
    await daemon.start();
    const finished = await waitUntil(async () => finishes.length === 1);
    assert.ok(finished, 'expected the job to finish despite the journal failure');
    assert.equal(finishes[0].exitCode, 0);
    assert.equal(finishes[0].summary, 'did the thing despite journal');
    const logged = await waitUntil(async () =>
      captured.some((line) => line.includes('journal_append_failed')),
    );
    assert.ok(logged, `expected journal_append_failed to be logged; captured: ${captured.join('\n')}`);
    const idle = await waitUntil(async () => daemon.status().activeJobs.length === 0);
    assert.ok(idle, 'expected the slot to be freed after the journal failure');
  } finally {
    console.error = originalError;
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('UI read failures never block the daemon poll loop (AC13)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestrator-ui-readfail-'));
  let polls = 0;
  const daemon = new WorkerDaemon({
    config: statusDaemonConfig(dataDir),
    client: fakeDaemonClient({
      async pollNext() {
        polls += 1;
        return null;
      },
    }),
    capabilityProbe: async () => true,
  });
  const { log } = logCapture();
  let ui = null;
  try {
    await daemon.start();
    ui = await startWorkerUiServer({
      host: '127.0.0.1',
      port: await freePort(),
      token: null,
      log,
      getSnapshot: () => {
        throw new Error('snapshot exploded');
      },
      getConfig: () => {
        throw new Error('config exploded');
      },
      journal: {
        list() {
          throw new Error('journal exploded');
        },
        get() {
          throw new Error('journal exploded');
        },
        getByRunId() {
          throw new Error('journal exploded');
        },
      },
    });
    assert.ok(ui, 'expected the UI server to listen despite throwing providers');

    const status = await fetch(`http://127.0.0.1:${ui.port}/api/status`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { status: 'ok' });

    const jobs = await fetch(`http://127.0.0.1:${ui.port}/api/jobs`);
    assert.equal(jobs.status, 200);
    assert.deepEqual(await jobs.json(), []);

    const history = await fetch(`http://127.0.0.1:${ui.port}/api/history`);
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), []);

    const detail = await fetch(`http://127.0.0.1:${ui.port}/api/history/run-1`);
    assert.equal(detail.status, 404);

    const configRes = await fetch(`http://127.0.0.1:${ui.port}/api/config`);
    assert.equal(configRes.status, 200);
    const configBody = await configRes.json();
    assert.equal(configBody.workerKey, 'unset');
    assert.equal(configBody.workerKeySet, false);
    assert.equal(configBody.uiHost, '127.0.0.1');
    assert.equal(configBody.uiPort, ui.port);

    const pollsAtReads = polls;
    await sleep(160);
    assert.ok(
      polls > pollsAtReads,
      `expected polling to continue after UI read failures (was ${pollsAtReads}, now ${polls})`,
    );

    const health = await fetch(`http://127.0.0.1:${ui.port}/health`);
    assert.equal(health.status, 200, 'UI server stays responsive after provider failures');
  } finally {
    await ui?.close();
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
