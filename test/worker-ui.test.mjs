import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
