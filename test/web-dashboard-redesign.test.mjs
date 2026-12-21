import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../dist/db.js';
import { createOrchestratorServer } from '../dist/server.js';

const ADMIN_PASSWORD = 'test-redesign-password';
const indexHtml = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const stylesCss = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
const appJs = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

async function api(base, method, path, body, headers = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    contentType,
    text,
    body: contentType.includes('application/json') && text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

async function startHarness({ authenticated = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-redesign-'));
  const db = openDatabase(join(dir, 'test.db'));
  const options = authenticated
    ? { adminPassword: ADMIN_PASSWORD, workspaceDir: join(dir, 'workspaces') }
    : {};
  const { httpServer, hub, workspaces } = createOrchestratorServer(db, options);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    db,
    dir,
    base: `http://127.0.0.1:${port}`,
    async stop() {
      await new Promise((resolve) => hub.close(resolve));
      await new Promise((resolve) => {
        httpServer.close(resolve);
        httpServer.closeAllConnections();
      });
      if (workspaces) await workspaces.whenIdle();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createOrigin(parentDir) {
  const origin = join(parentDir, 'origin');
  mkdirSync(origin, { recursive: true });
  git(parentDir, ['init', '-b', 'main', origin]);
  writeFileSync(join(origin, 'a.txt'), 'hello\n');
  git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'add', '-A']);
  git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'initial']);
  return { origin, sha: git(origin, ['rev-parse', 'HEAD']) };
}

test('AC1/AC2/AC12 shell landmarks and sidebar active state', () => {
  // Landmarks: aside sidebar + labelled nav + main content (AC12).
  assert.match(indexHtml, /<aside[^>]*class="sidebar"[^>]*aria-label="Sidebar"/);
  assert.match(indexHtml, /<nav[^>]*aria-label="Primary"/);
  assert.match(indexHtml, /<main[^>]*id="app"/);
  assert.match(indexHtml, /id="sidebar-project-list"/);
  assert.match(indexHtml, /id="sidebar-worker-list"/);
  assert.match(indexHtml, /id="ws-indicator"/);
  assert.match(indexHtml, /id="ws-indicator-text"/);
  assert.match(indexHtml, /id="nav-dashboard"[^>]*href="#\/"/);
  assert.match(indexHtml, /<a href="#\/">Orchestrator<\/a>/);

  // Sidebar lists come from the existing projects/workers endpoints and
  // link each project to its existing hash route.
  assert.match(appJs, /api\('GET', '\/api\/v1\/projects'\)/);
  assert.match(appJs, /api\('GET', '\/api\/v1\/workers'\)/);
  assert.match(appJs, /href="#\/projects\/' \+ encodeURIComponent\(p\.id\)/);
  assert.match(appJs, /data-project-id="' \+ escapeHtml\(p\.id\)/);
  assert.match(appJs, /slots total/);

  // Active state: aria-current="page" on dashboard + current project,
  // styled in CSS; login stays standalone without the sidebar.
  assert.match(appJs, /navDashboard\.setAttribute\('aria-current', 'page'\)/);
  assert.match(appJs, /link\.setAttribute\('aria-current', 'page'\)/);
  assert.match(appJs, /' aria-current="page"'/);
  assert.match(stylesCss, /\.nav-link\[aria-current="page"\]/);
  assert.match(stylesCss, /\.sidebar-list a\[aria-current="page"\]/);
  assert.match(stylesCss, /body\.is-login \.sidebar \{ display: none; \}/);
  assert.match(appJs, /function setShell\(viewName/);
  assert.match(appJs, /viewName === 'login'/);

  // Project rail is a labelled aside landmark beside the board.
  assert.match(appJs, /<aside class="project-rail" aria-label="Project setup">/);
  assert.match(appJs, /aria-label="Task board"/);
});

test('AC3/AC4 design tokens and anti-slop constraints', () => {
  for (const token of [
    '--color-surface:', '--color-sidebar:', '--color-border:', '--color-text:',
    '--color-muted:', '--color-accent:', '--color-danger:', '--color-success:',
    '--color-warning:', '--status-backlog:', '--status-dispatched:',
    '--status-running:', '--status-done:', '--status-failed:',
    '--status-cancelled:', '--space-1:', '--space-5:', '--radius-sm:',
    '--radius-md:', '--font-size-base:', '--font-size-sm:',
    '--font-size-md:', '--font-size-lg:',
  ]) {
    assert.ok(stylesCss.includes(token), `missing token ${token}`);
  }
  assert.ok(stylesCss.includes('--font-size-base: 13px'));
  assert.match(stylesCss, /system-ui/);
  assert.match(stylesCss, /@media \(prefers-color-scheme: dark\)/);
  assert.match(stylesCss, /--color-surface: #09090b/);

  // Radii: every px radius (tokens and declarations) is at most 8px.
  const radii = [
    ...stylesCss.matchAll(/--radius-[a-z]+:\s*(\d+)px/g),
    ...stylesCss.matchAll(/border-radius:\s*(\d+)px/g),
  ].map((m) => Number(m[1]));
  assert.ok(radii.length > 0);
  assert.ok(radii.every((n) => n <= 8), `radius above 8px in ${radii}`);

  // Banned slop constructs anywhere in the three web files.
  const all = `${indexHtml}\n${stylesCss}\n${appJs}`;
  for (const banned of [
    'linear-gradient', 'radial-gradient', 'conic-gradient',
    'backdrop-filter', 'blur(', 'box-shadow', '@import', '@font-face',
    'fonts.googleapis', 'fonts.gstatic', '<img',
  ]) {
    assert.ok(!all.includes(banned), `banned construct present: ${banned}`);
  }
  assert.doesNotMatch(all, /url\(\s*['"]?https?:\/\//i);
  assert.doesNotMatch(indexHtml, /<(link|script)[^>]*(href|src)="https?:\/\//i);
  // No emoji in UI chrome (arrows/dashes/ellipses in existing copy are fine).
  assert.doesNotMatch(all, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test('AC6/AC7 board columns, cards, counts and placeholders', () => {
  const statusesMatch = /var BOARD_STATUSES = \[([^\]]+)\];/.exec(appJs);
  assert.ok(statusesMatch, 'BOARD_STATUSES declaration missing');
  const statuses = [...statusesMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(statuses, [
    'backlog', 'dispatched', 'running', 'done', 'failed', 'cancelled',
  ]);
  for (const label of ['Backlog', 'Dispatched', 'Running', 'Done', 'Failed', 'Cancelled']) {
    assert.ok(appJs.includes(`'${label}'`) || appJs.includes(`${label}:`) || appJs.includes(`: '${label}'`), `missing label ${label}`);
  }

  // Column header carries the text label plus the live count; status is
  // never conveyed by color alone (header text + card status text, AC12).
  assert.match(appJs, /board-column-label status status-' \+ status \+ '">' \+ label \+ '<\/span>/);
  assert.match(appJs, /<span class="column-count">' \+ columnTasks\.length \+ '<\/span>/);
  assert.match(appJs, /data-status="' \+ status \+ '"/);
  assert.match(appJs, /No ' \+ label\.toLowerCase\(\) \+ ' tasks yet\./);
  assert.match(appJs, /refreshBoardColumn/);

  // Cards: escaped title, status text, escaped truncated excerpt, the
  // preserved actions, and a View-run link only when a dispatch is known.
  assert.match(appJs, /escapeHtml\(task\.title\)/);
  assert.match(appJs, /<span class="status status-' \+ status \+ '">' \+ status \+ '<\/span>/);
  assert.match(appJs, /escapeHtml\(specExcerpt\(task\)/);
  assert.match(appJs, /text\.length > 160/);
  assert.match(appJs, /slice\(0, 157\)/);
  assert.match(appJs, /data-action="edit"/);
  assert.match(appJs, /data-action="dispatch"/);
  assert.match(appJs, /data-action="delete"/);
  assert.match(appJs, /data-action="save"/);
  assert.match(appJs, /data-action="cancel-edit"/);
  assert.match(appJs, /latestDispatchId\s*\n?\s*\? ' <a class="task-run-link/);
  assert.match(appJs, /href="#\/runs\/' \+\s*encodeURIComponent\(latestDispatchId\)/);
  // Read-only board: no drag handlers smuggled into a restyle.
  assert.doesNotMatch(appJs, /dragstart|dragover|draggable/i);
});

test('AC9/AC8 new-task toggle and secondary rail placement', () => {
  assert.match(appJs, /id="new-task-toggle"[^>]*aria-expanded="false" aria-controls="new-task-panel">New task<\/button>/);
  assert.match(appJs, /id="new-task-panel"/);
  assert.match(appJs, /id="task-title"/);
  assert.match(appJs, /id="task-spec"/);
  assert.match(appJs, /id="task-preview"/);
  assert.match(appJs, /setNewTaskOpen\(false\)/);
  assert.match(appJs, /id="prepare-worker"/);
  assert.match(appJs, /id="prepare-project"[^>]*>Prepare<\/button>/);
  assert.match(appJs, /id="project-assignments"/);
  assert.match(appJs, /id="project-workspace"/);
  assert.match(appJs, /id="pull-workspace"[^>]*>Pull tracking<\/button>/);
  assert.match(stylesCss, /\.project-layout \{ display: flex;/);
  assert.match(stylesCss, /\.project-rail \{ flex: 0 0 300px;/);
});

test('AC11 narrow viewport: sidebar strip, stacked rail, scrolling board', () => {
  const mediaAt = stylesCss.indexOf('@media (max-width: 900px)');
  assert.ok(mediaAt >= 0, '900px layout breakpoint missing');
  const narrow = stylesCss.slice(mediaAt);
  assert.match(narrow, /\.shell \{ flex-direction: column; \}/);
  assert.match(narrow, /\.sidebar \{[^}]*flex-direction: row; flex-wrap: wrap;/);
  assert.match(narrow, /\.sidebar-nav \{[^}]*flex-direction: row; flex-wrap: wrap;/);
  assert.match(narrow, /\.project-layout \{ flex-direction: column; \}/);
  assert.match(narrow, /\.project-rail \{ width: 100%; flex: none; \}/);
  assert.match(narrow, /\.board \{ overflow-x: auto;/);
  // Board scrolls horizontally at every width; columns keep fixed width.
  assert.match(stylesCss, /\.board \{ display: flex;[^}]*overflow-x: auto;/);
  assert.match(stylesCss, /\.board-column \{ flex: 0 0 180px;/);
  // Nothing is hidden at narrow widths except the login standalone rule.
  assert.doesNotMatch(narrow, /display:\s*none/);
});

test('AC12 accessible names and visible focus on every control', () => {
  // Visible focus style for all interactive elements.
  assert.match(stylesCss, /:focus-visible \{ outline: 2px solid var\(--color-accent\);/);

  // Form controls that previously relied on placeholder text alone now
  // carry explicit accessible names; label-wrapped controls keep labels.
  for (const [id, name] of [
    ['project-name', 'New project name'],
    ['project-repo-url', 'Repository URL'],
    ['project-branch', 'Branch (defaults to repo default branch)'],
    ['login-password', 'Maintainer password'],
    ['task-title', 'Title'],
  ]) {
    const at = appJs.indexOf(`id="${id}"`);
    assert.ok(at >= 0, `control #${id} missing`);
    const windowText = appJs.slice(at, at + 220);
    assert.ok(windowText.includes(`aria-label="${name}"`), `#${id} lacks aria-label "${name}"`);
    assert.ok(windowText.includes('<label>') || appJs.slice(Math.max(0, at - 200), at).includes('<label>') || id.startsWith('project-'), `#${id} should be label-associated`);
  }
  assert.match(appJs, /<textarea class="edit-spec" aria-label="Spec markdown">/);
  assert.match(appJs, /<textarea id="task-spec" aria-label="Spec markdown">/);
  assert.match(appJs, /<select id="prepare-worker" aria-label="Worker">/);
  assert.match(appJs, /<input class="edit-title"[^>]*aria-label="Title"/);

  // Repeated generic buttons are distinguished by task/worker/run context
  // while keeping their visible text.
  for (const needle of [
    'aria-label="Approve worker ', 'aria-label="Deny worker ',
    'aria-label="Edit task ', 'aria-label="Dispatch task ',
    'aria-label="Delete task ', 'aria-label="View run for task ',
    'aria-label="Save task ', 'aria-label="Cancel editing task ',
    'aria-label="Cancel run"', 'aria-label="Retry run"',
  ]) {
    assert.ok(appJs.includes(needle), `missing accessible name: ${needle}`);
  }
  for (const text of ['>Sign in<', '>Approve<', '>Deny<', '>Edit<', '>Dispatch<', '>Delete<', '>Save<', '>Cancel<', '>Prepare<', '>Pull tracking<', '>View run<']) {
    assert.ok(appJs.includes(text), `visible button/link text missing: ${text}`);
  }

  // Status is text, not color alone: card + column + worker/run labels.
  assert.match(appJs, /<span class="status status-' \+ escapeHtml\(String\(w\.status/);
  assert.match(appJs, /id="run-status"/);
});

test('AC13 presentation-only: no new dependency, route, endpoint or build step', () => {
  // Dependency/build surface is exactly the pre-redesign package surface.
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['better-sqlite3', 'ws']);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), [
    '@types/better-sqlite3', '@types/node', '@types/ws', 'typescript',
  ]);
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ['build', 'smoke', 'start', 'test']);
  assert.equal(pkg.scripts.build, 'tsc -p tsconfig.json');
  assert.doesNotMatch(indexHtml, /<link[^>]*href="(?!\/styles\.css")[^>]*>/);
  assert.match(indexHtml, /<link rel="stylesheet" href="\/styles\.css" \/>/);
  assert.match(indexHtml, /<script src="\/app\.js" defer><\/script>/);

  // Hash routes are unchanged.
  assert.match(appJs, /#\\\/projects\\\/\(\[\^\/\]\+\)\$/);
  assert.match(appJs, /#\\\/runs\\\/\(\[\^\/\]\+\)\$/);
  assert.match(appJs, /href="#\/"/);

  // Every endpoint the preserved flows call is still called the same way.
  for (const needle of [
    '/api/v1/auth/login', '/api/v1/auth/session',
    '/api/v1/projects', '/api/v1/workers', '/api/v1/runs?limit=10',
    '/api/v1/dispatches', '/api/v1/tasks/', '/dispatch',
    '/approve', '/deny', '/prepare', '/assignments',
    '/api/v1/projects/', '/tasks', '/workspace/pull',
    '/cancel', '/runs/by-dispatch/', '/logs',
  ]) {
    assert.ok(appJs.includes(needle), `endpoint wiring missing: ${needle}`);
  }
  // Approve-once panel copy and storage instruction are preserved.
  assert.match(appJs, /id = 'issued-worker-key'/);
  assert.match(appJs, /Copy this key now — it will not be shown again\./);
  assert.match(appJs, /Store it as <code>WORKER_KEY<\/code>/);

  // WS events and the 5s polling fallback are preserved.
  assert.match(appJs, /new WebSocket\(protocol \+ '\/\/' \+ location\.host \+ '\/ws'\)/);
  assert.match(appJs, /msg\.type === 'run:log'/);
  assert.match(appJs, /msg\.type === 'run:status'/);
  assert.match(appJs, /msg\.type === 'dispatch:cancel'/);
  assert.match(appJs, /\}, 5000\)\);/);
  assert.match(appJs, /id="cancel-run"/);
  assert.match(appJs, /\/dispatches\/' \+ encodeURIComponent\(dispatchId\) \+ '\/cancel'/);
});

test('AC14 regression: approve-once key, dispatch, run log and cancel', async () => {
  const harness = await startHarness();
  try {
    // Served shell carries the redesign landmarks/assets.
    const root = await api(harness.base, 'GET', '/');
    assert.equal(root.status, 200);
    assert.match(root.text, /<aside[^>]*id="sidebar"/);
    assert.match(root.text, /<main[^>]*id="app"/);
    const css = await api(harness.base, 'GET', '/styles.css');
    assert.equal(css.status, 200);
    assert.match(css.text, /--color-accent:/);
    assert.match(css.text, /@media \(max-width: 900px\)/);
    const js = await api(harness.base, 'GET', '/app.js');
    assert.equal(js.status, 200);
    assert.match(js.text, /BOARD_STATUSES/);
    assert.match(js.text, /issued-worker-key/);

    // Approve-once: first approve returns the key, second approve is 409
    // with no key, and the workers list never exposes key material.
    const sub = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
      name: 'redesign-worker', capabilities: ['opencode'], slots: 2,
    });
    assert.equal(sub.status, 201);
    assert.equal(sub.body.status, 'pending');
    const approved = await api(harness.base, 'POST', `/api/v1/workers/${sub.body.id}/approve`, {});
    assert.equal(approved.status, 200);
    assert.equal(approved.body.worker.status, 'approved');
    assert.equal(typeof approved.body.key, 'string');
    assert.ok(approved.body.key.length > 20);
    const secondApprove = await api(harness.base, 'POST', `/api/v1/workers/${sub.body.id}/approve`, {});
    assert.equal(secondApprove.status, 409);
    assert.equal(secondApprove.body.error, 'worker_not_pending');
    assert.equal(secondApprove.body.key, undefined);
    const workers = await api(harness.base, 'GET', '/api/v1/workers');
    const row = workers.body.find((w) => w.id === sub.body.id);
    assert.ok(row);
    assert.equal(row.key, undefined);
    assert.equal(row.keyHash, undefined);

    // Dispatch: backlog task -> queued dispatch -> claimed run with logs.
    const project = await api(harness.base, 'POST', '/api/v1/projects', {
      name: 'redesign-project', repoUrl: 'https://example.invalid/repo.git', branch: 'main',
    });
    assert.equal(project.status, 201);
    const task = await api(harness.base, 'POST', `/api/v1/projects/${project.body.id}/tasks`, {
      title: 'redesign task', specMarkdown: '# redesign spec',
    });
    assert.equal(task.status, 201);
    const dispatch = await api(harness.base, 'POST', `/api/v1/tasks/${task.body.id}/dispatch`, {});
    assert.equal(dispatch.status, 201);
    assert.equal(dispatch.body.status, 'queued');
    const listed = await api(harness.base, 'GET', `/api/v1/projects/${project.body.id}/tasks`);
    assert.equal(listed.body[0].status, 'dispatched');

    const claim = await api(harness.base, 'POST', `/api/v1/dispatches/${dispatch.body.id}/claim`, {});
    assert.equal(claim.status, 200);
    const runId = claim.body.run.id;
    const logPost = await api(harness.base, 'POST', `/api/v1/runs/${runId}/logs`, {
      chunk: 'redesign-log-line\n',
    });
    assert.equal(logPost.status, 201);
    const logs = await api(harness.base, 'GET', `/api/v1/runs/${runId}/logs`);
    assert.equal(logs.status, 200);
    assert.ok(logs.body.logs.some((entry) => entry.chunk.includes('redesign-log-line')));

    // Run cancel: first cancel wins, terminal re-cancel is rejected.
    const cancelled = await api(harness.base, 'POST', `/api/v1/dispatches/${dispatch.body.id}/cancel`, {});
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.dispatch.status, 'cancelled');
    const recancel = await api(harness.base, 'POST', `/api/v1/dispatches/${dispatch.body.id}/cancel`, {});
    assert.equal(recancel.status, 409);
  } finally {
    await harness.stop();
  }
});

test('AC14 regression: prepare assignment and pull tracking', async () => {
  const harness = await startHarness({ authenticated: true });
  try {
    const { origin, sha } = createOrigin(harness.dir);
    const login = await api(harness.base, 'POST', '/api/v1/auth/login', {
      password: ADMIN_PASSWORD,
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.getSetCookie?.()?.[0] ?? login.headers.get('set-cookie');
    const session = { cookie: setCookie.split(';')[0] };

    const sub = await api(harness.base, 'POST', '/api/v1/workers/subscribe', {
      name: 'redesign-prepare-worker', capabilities: ['opencode'],
    }, session);
    assert.equal(sub.status, 201);
    const approved = await api(harness.base, 'POST', `/api/v1/workers/${sub.body.id}/approve`, {}, session);
    assert.equal(approved.status, 200);
    assert.ok(approved.body.key);

    const project = await api(harness.base, 'POST', '/api/v1/projects', {
      name: 'redesign-prepare', repoUrl: origin, branch: 'main',
    }, session);
    assert.equal(project.status, 201);

    const prepared = await api(
      harness.base, 'POST', `/api/v1/projects/${project.body.id}/prepare`,
      { workerId: sub.body.id }, session,
    );
    assert.equal(prepared.status, 200);
    assert.equal(prepared.body.workerId, sub.body.id);
    assert.equal(prepared.body.projectId, project.body.id);
    assert.equal(prepared.body.status, 'pending');

    const assignments = await api(
      harness.base, 'GET', `/api/v1/projects/${project.body.id}/assignments`, undefined, session,
    );
    assert.equal(assignments.status, 200);
    assert.equal(assignments.body.length, 1);
    assert.equal(assignments.body[0].workerName, 'redesign-prepare-worker');
    assert.equal(assignments.body[0].status, 'pending');

    const pulled = await api(
      harness.base, 'POST', `/api/v1/projects/${project.body.id}/workspace/pull`, {}, session,
    );
    assert.equal(pulled.status, 200, JSON.stringify(pulled.body));
    assert.equal(pulled.body.status, 'ready');
    assert.equal(pulled.body.headSha, sha);
    assert.equal(pulled.body.branch, 'main');

    const workspace = await api(
      harness.base, 'GET', `/api/v1/projects/${project.body.id}/workspace`, undefined, session,
    );
    assert.equal(workspace.status, 200);
    assert.equal(workspace.body.status, 'ready');
    assert.equal(workspace.body.headSha, sha);
  } finally {
    await harness.stop();
  }
});

test('spec draft polling gated on generating status (CR-001)', () => {
  assert.match(appJs, /currentDraftId && draftStatus === 'generating'/);
  assert.match(appJs, /result\.body\.updatedAt !== lastRenderedUpdatedAt/);
});
