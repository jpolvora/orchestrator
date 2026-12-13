import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

const repoRoot = join(import.meta.dirname, '..');
const smokeScript = join(repoRoot, 'scripts', 'smoke-first-task.mjs');

function runSmoke(envOverrides = {}) {
  const env = { ...process.env };
  delete env.SMOKE_REAL_CLI;
  delete env.SMOKE_KEEP;
  Object.assign(env, envOverrides);
  const result = spawnSync(process.execPath, [smokeScript], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
  };
}

test('smoke subprocess stub mode exits 0 with SMOKE OK (AC7/AC13)', () => {
  const run = runSmoke();
  assert.equal(run.status, 0, run.output.slice(-2000));
  assert.match(run.stdout, /SMOKE OK/);
});

test('smoke subprocess real-CLI preflight exits 2 with install/auth instructions (AC8/AC13)', () => {
  const run = runSmoke({
    SMOKE_REAL_CLI: 'opencode',
    OPENCODE_BIN: '/nonexistent/opencode-smoke-bin',
  });
  assert.equal(run.status, 2, run.output);
  assert.match(run.output, /install|auth/i);
});

test('smoke subprocess invalid SMOKE_REAL_CLI exits 2 with usage before any run', () => {
  const run = runSmoke({ SMOKE_REAL_CLI: 'bogus' });
  assert.equal(run.status, 2, run.output);
  assert.match(run.output, /Usage: SMOKE_REAL_CLI=<opencode\|agy\|cursor>/);
  assert.doesNotMatch(run.output, /SMOKE OK/);
});
