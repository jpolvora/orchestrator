---
id: "00004"
slug: "00004-web-dashboard"
title: "web-dashboard reverse specification"
source: "local"
status: "draft"
specDate: "2026-12-19"
type: "feature"
---
# web-dashboard reverse specification

A dependency-free static SPA served by the orchestrator at `GET /`, with hash routes `#/` for the projects list and creation, `#/projects/:id` for backlog CRUD with spec-markdown preview and dispatch, and `#/runs/:dispatchId` for the run view. All reads are API-gated by the session cookie. The maintainer flow is completable from the UI without curl: the dashboard lists pending workers with Approve and Deny actions and shows the one-time issued key exactly once after approval (with the instruction to store it as `WORKER_KEY` on the worker host, never re-rendered on refresh), the project creation form collects name, `repoUrl` (required in the UI), and optional `branch` (both shown on the project detail view), and the project detail view offers a Prepare control selecting an approved worker, lists the project's `worker_projects` assignments with status/`headSha`/error (backed by `GET /api/v1/projects/:id/assignments`), and shows the orchestrator tracking workspace status with a Pull tracking action. The run view tails logs live over WS `run:log` with a 5-second polling fallback, and surfaces the run's evidence/handoff so a failed run can be retried as a follow-up dispatch. Presentation is the 00010 issue-tracker redesign: a persistent left-sidebar app shell (brand, Dashboard, Projects and Workers lists with slot usage, WS indicator) using token-driven dense styling, the project page as a read-only `backlog|dispatched|running|done|failed|cancelled` board (cards never drag; status follows server lifecycle only) with Prepare/assignments/tracking-workspace in a side rail and task creation behind a New task toggle — with routes, APIs, auth, pairing, lifecycle, and WS events unchanged. Approve/Deny buttons re-enable with an error shown when the post-action worker-list refresh fails (non-200), matching the POST-failure path; a successful refresh replaces the list as before.

Goal: A dependency-free static SPA served by the orchestrator at `GET /`, with hash routes `#/` for the projects list and creation, `#/projects/:id` for backlog CRUD with spec-markdown preview and dispatch, and `#/runs/:dispatchId` for the run view. All reads are API-gated by the session cookie. The maintainer flow is completable from the UI without curl: the dashboard lists pending workers with Approve and Deny actions and shows the one-time issued key exactly once after approval (with the instruction to store it as `WORKER_KEY` on the worker host, never re-rendered on refresh), the project creation form collects name, `repoUrl` (required in the UI), and optional `branch` (both shown on the project detail view), and the project detail view offers a Prepare control selecting an approved worker, lists the project's `worker_projects` assignments with status/`headSha`/error (backed by `GET /api/v1/projects/:id/assignments`), and shows the orchestrator tracking workspace status with a Pull tracking action. The run view tails logs live over WS `run:log` with a 5-second polling fallback, and surfaces the run's evidence/handoff so a failed run can be retried as a follow-up dispatch. Presentation is the 00010 issue-tracker redesign: a persistent left-sidebar app shell (brand, Dashboard, Projects and Workers lists with slot usage, WS indicator) using token-driven dense styling, the project page as a read-only `backlog|dispatched|running|done|failed|cancelled` board (cards never drag; status follows server lifecycle only) with Prepare/assignments/tracking-workspace in a side rail and task creation behind a New task toggle — with routes, APIs, auth, pairing, lifecycle, and WS events unchanged. Approve/Deny buttons re-enable with an error shown when the post-action worker-list refresh fails (non-200), matching the POST-failure path; a successful refresh replaces the list as before.

Why: The Product Constitution records the current behavior of web-dashboard.

User-visible change: A dependency-free static SPA served by the orchestrator at `GET /`, with hash routes `#/` for the projects list and creation, `#/projects/:id` for backlog CRUD with spec-markdown preview and dispatch, and `#/runs/:dispatchId` for the run view. All reads are API-gated by the session cookie. The maintainer flow is completable from the UI without curl: the dashboard lists pending workers with Approve and Deny actions and shows the one-time issued key exactly once after approval (with the instruction to store it as `WORKER_KEY` on the worker host, never re-rendered on refresh), the project creation form collects name, `repoUrl` (required in the UI), and optional `branch` (both shown on the project detail view), and the project detail view offers a Prepare control selecting an approved worker, lists the project's `worker_projects` assignments with status/`headSha`/error (backed by `GET /api/v1/projects/:id/assignments`), and shows the orchestrator tracking workspace status with a Pull tracking action. The run view tails logs live over WS `run:log` with a 5-second polling fallback, and surfaces the run's evidence/handoff so a failed run can be retried as a follow-up dispatch. Presentation is the 00010 issue-tracker redesign: a persistent left-sidebar app shell (brand, Dashboard, Projects and Workers lists with slot usage, WS indicator) using token-driven dense styling, the project page as a read-only `backlog|dispatched|running|done|failed|cancelled` board (cards never drag; status follows server lifecycle only) with Prepare/assignments/tracking-workspace in a side rail and task creation behind a New task toggle — with routes, APIs, auth, pairing, lifecycle, and WS events unchanged. Approve/Deny buttons re-enable with an error shown when the post-action worker-list refresh fails (non-200), matching the POST-failure path; a successful refresh replaces the list as before.

Scope: Current-state behavior recorded in the Product Constitution for web-dashboard.

Out of scope: Superseded behavior, history, and implementation details not recorded in the Product Constitution.

Human-owned decisions: The Product Constitution for web-dashboard is the current-state source of truth.

## Implementation Plan

Provenance: experimentally generated from the Product Constitution.

### Design Intent

Establish a self-contained current-state specification for web-dashboard that a builder can use without the original material.

### Steps

1. Preserve the current-state behavior recorded in this specification as the acceptance target for a builder.
   Done when: the delivered behavior matches the current-state description and acceptance criteria.
2. Have a builder produce the recorded behavior as a separate deliverable, keeping this specification's acceptance criteria satisfied.
   Done when: the acceptance criteria and negative scenarios pass.
3. Keep the generated specification authoring-valid through validation.
   Done when: `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>` reports PASS.

Exact files and symbols:
- `web/index.html`
- `web/styles.css`
- `web/app.js`
- `src/server.ts`
- `scripts/smoke-first-task.mjs`
- `.github/workflows/ci.yml`
- `README.md`
- `test/web-dashboard.test.mjs`
- `test/web-dashboard-redesign.test.mjs`
- `test/smoke-first-task.test.mjs`

### Requirements

- Serve a dependency-free static SPA from the orchestrator at `GET /` with hash routes `#/`, `#/projects/:id`, and `#/runs/:dispatchId`.
- Gate all reads behind the maintainer session cookie, with a standalone login view.
- List projects and workers with slot usage and queue counts, and create projects with name, `repoUrl` (required in the UI), and optional branch.
- Provide backlog task create, edit, and delete with spec-markdown preview, dispatch, and a run link on the project page.
- Expose pending-worker Approve and Deny with the one-time issued key shown exactly once.
- Offer Prepare (approved-worker select), the assignments list, and tracking-workspace Pull on the project page.
- Tail run logs live over WS with a 5s polling fallback, render evidence, and offer Cancel and Retry.
- Share the issue-tracker shell with a sidebar and token-driven dense styling across the authenticated views.
- Keep the project board read-only with lifecycle columns; cards change columns only through server state.

### Acceptance criteria

- When a project is created, the UI shall show it in the project list without a reload.
- When a task is dispatched, the UI shall call the dispatch endpoint and navigate to the run view.
- While a run is active, the UI shall append `run:log` chunks to the log tail in order.
- When a run finishes, the UI shall render the evidence summary with `filesChanged` and `exitCode`.
- Where a run failed, the UI shall offer retry, creating a new dispatch for the same task.
- When a maintainer cancels a queued or running dispatch, the UI shall call the cancel endpoint and render the `cancelled` state without a reload.
- When approval succeeds, the UI shall render the issued key once, and a refresh shall not resurrect it.
- When the post-action worker-list refresh resolves non-200, the UI shall re-enable that worker's Approve and Deny buttons and show an error in the worker action error element.
- When the refresh resolves 200 with an array body, the UI shall replace the worker list with the returned workers.
- Where the viewport is below about 900px, the UI shall collapse the sidebar to a top strip, stack the rail below the board, and scroll board columns horizontally without losing any action.
- The redesign shall change no route, API, auth or session behavior, pairing semantics, lifecycle transition, or WS event.
- The stylesheet shall avoid gradients, backdrop blur, decorative shadows, emoji chrome, external fonts or images, and radii above 8px.

### Architecture & stack

- Keep the hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`, the same-origin REST calls with the session cookie, and WS `run:log` plus the 5s polling fallback as the binding interface.
- Keep the existing DOM anchors (`#worker-list`, `#project-list`, `#issued-worker-key`, `#queued-count`, `#worker-action-error`, task form ids) and `data-action` hooks as the binding markup contract so behaviors survive restyling.
- Treat vanilla HTML/CSS/JS with no build step and no external fonts or images as the current replaceable stack; the CSS custom properties in `web/styles.css` are the design-token layer.
- Change presentation only: no route, API, auth, pairing, lifecycle, or WS event changes.
- Share design tokens with the worker monitoring UI while keeping the two surfaces separately hosted.

### Business rules

- Cards never drag: a task's status changes only through dispatch, claim, finish, or cancel on the server.
- The issued key is rendered exactly once and stored on the worker host, not in the browser.
- Pending workers can be approved or denied, and denied workers stay unauthorized.
- The create form requires `repoUrl` at the UI level even though the API keeps it optional.
- No optimistic status invention: the UI re-renders from server responses.
- If the refresh after a successful action fails, buttons re-enable and an error shows; on success the list is replaced.
- The view guard prevents worker-list DOM mutation when the dashboard is no longer active.
- Status is conveyed by column headers and card text, never by color alone.

### Features / behavior

- Dashboard: project list and creation, worker list with slots, queued count, approve and deny with a one-time key panel, Prepare and assignments, tracking workspace with Pull.
- Project detail: task CRUD with live preview, dispatch, the `backlog|dispatched|running|done|failed|cancelled` board, and View run links when the latest dispatch is known.
- Run view: status, live log tail, evidence and handoff summary, Cancel and Retry.
- App shell: sidebar with brand, Dashboard, Projects, Workers, WS indicator, `aria-current` active state, and the degraded-connection banner.
- Responsive and accessible behavior: collapse at about 900px, visible focus styles, accessible names, semantic landmarks.

### Data & state

- No client-side database: every view is rendered from fetched API data, and view state is in memory.
- Worker entries carry name, status, and slots total, busy, and available; project rows carry name, `repoUrl`, and branch.
- Board columns derive from task status with live counts; a best-effort task-to-latest-dispatch map supplies View run links.
- The issued-key panel is transient DOM state, cleared on navigation or refresh.
- The one-time key is stored server-side only as a hash.

### Configuration

- Static serving only: `web/index.html`, `web/styles.css`, and `web/app.js`, with no build step and no external assets.
- Maintainer session-cookie auth with login at `POST /api/v1/auth/login`; no frontend secret is configured.
- Live updates subscribe to WS `run:log` with a 5s polling fallback.
- The smoke entry point is npm run smoke, backed by `scripts/smoke-first-task.mjs`; `SMOKE_REAL_CLI` optionally selects a real adapter.
- Design tokens are CSS custom properties in `web/styles.css`, with dark-scheme values under `prefers-color-scheme`.

### Interfaces

- Hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`.
- REST calls `GET /api/v1/projects`, `GET /api/v1/workers`, `GET /api/v1/projects/:id/tasks`, `GET /api/v1/projects/:id/assignments`, `GET /api/v1/projects/:id/workspace`, `POST /api/v1/projects/:id/workspace/pull`, `GET /api/v1/runs`, `POST /api/v1/dispatches/:id/cancel`, `POST /api/v1/workers/:id/approve`, `POST /api/v1/workers/:id/deny`.
- WS `/ws` with the `run:log` event.
- DOM hooks `#worker-list`, `#project-list`, `#issued-worker-key`, `#queued-count`, `#worker-action-error`, `#task-title`, `#task-spec`, `#task-preview`, `#task-error`, and `data-action` values for edit, dispatch, delete, save, cancel-edit, approve, and deny.

### Constraints

- Dependency-free: no framework, bundler, external fonts, images, or stylesheets, and no build step.
- Anti-slop visual ban: no gradients, glassmorphism or backdrop blur, glow or colored shadows, emoji chrome, hero or marketing layout, or radii above 8px.
- The redesign touches only `web/index.html`, `web/styles.css`, and `web/app.js`.
- The dashboard is desktop-operated; narrow support is non-lossy rather than native.
- No new routes or views such as search, settings, notifications, or a global runs page.
- No drag-and-drop cards, status PATCH, column reordering, or sort-order field.
- Single maintainer and LAN trust; no multi-user roles.

### Vocabulary

- Shell.
- Sidebar.
- Rail.
- Board.
- Column.
- Card.
- Design token.
- One-time key.
- Assignment.
- Tracking workspace.
- Run view.
- WS indicator and degraded banner.
- `aria-current`.

### Target files

- `web/index.html`
- `web/styles.css`
- `web/app.js`
- `src/server.ts`
- `scripts/smoke-first-task.mjs`
- `.github/workflows/ci.yml`
- `README.md`
- `test/web-dashboard.test.mjs`
- `test/web-dashboard-redesign.test.mjs`
- `test/smoke-first-task.test.mjs`

### Acceptance Criteria

- AC1: The web-dashboard system shall serve a dependency-free static SPA from the orchestrator at `GET /` with hash routes `#/`, `#/projects/:id`, and `#/runs/:dispatchId`.
- AC2: The web-dashboard system shall gate all reads behind the maintainer session cookie, with a standalone login view.
- AC3: The web-dashboard system shall list projects and workers with slot usage and queue counts, and create projects with name, `repoUrl` (required in the UI), and optional branch.
- AC4: The web-dashboard system shall provide backlog task create, edit, and delete with spec-markdown preview, dispatch, and a run link on the project page.
- AC5: The web-dashboard system shall expose pending-worker Approve and Deny with the one-time issued key shown exactly once.
- AC6: The web-dashboard system shall offer Prepare (approved-worker select), the assignments list, and tracking-workspace Pull on the project page.
- AC7: The web-dashboard system shall tail run logs live over WS with a 5s polling fallback, render evidence, and offer Cancel and Retry.
- AC8: The web-dashboard system shall share the issue-tracker shell with a sidebar and token-driven dense styling across the authenticated views.
- AC9: The web-dashboard system shall keep the project board read-only with lifecycle columns; cards change columns only through server state.
- AC10: When a project is created, the UI shall show it in the project list without a reload.
- AC11: When a task is dispatched, the UI shall call the dispatch endpoint and navigate to the run view.
- AC12: While a run is active, the UI shall append `run:log` chunks to the log tail in order.
- AC13: When a run finishes, the UI shall render the evidence summary with `filesChanged` and `exitCode`.
- AC14: Where a run failed, the UI shall offer retry, creating a new dispatch for the same task.
- AC15: When a maintainer cancels a queued or running dispatch, the UI shall call the cancel endpoint and render the `cancelled` state without a reload.
- AC16: When approval succeeds, the UI shall render the issued key once, and a refresh shall not resurrect it.
- AC17: When the post-action worker-list refresh resolves non-200, the UI shall re-enable that worker's Approve and Deny buttons and show an error in the worker action error element.
- AC18: When the refresh resolves 200 with an array body, the UI shall replace the worker list with the returned workers.
- AC19: Where the viewport is below about 900px, the UI shall collapse the sidebar to a top strip, stack the rail below the board, and scroll board columns horizontally without losing any action.
- AC20: The redesign shall change no route, API, auth or session behavior, pairing semantics, lifecycle transition, or WS event.
- AC21: The stylesheet shall avoid gradients, backdrop blur, decorative shadows, emoji chrome, external fonts or images, and radii above 8px.
- AC22: The web-dashboard system shall cards never drag: a task's status changes only through dispatch, claim, finish, or cancel on the server.
- AC23: The web-dashboard system shall the issued key is rendered exactly once and stored on the worker host, not in the browser.
- AC24: The web-dashboard system shall pending workers can be approved or denied, and denied workers stay unauthorized.
- AC25: The web-dashboard system shall the create form requires `repoUrl` at the UI level even though the API keeps it optional.
- AC26: The web-dashboard system shall no optimistic status invention: the UI re-renders from server responses.
- AC27: The web-dashboard system shall if the refresh after a successful action fails, buttons re-enable and an error shows; on success the list is replaced.
- AC28: The web-dashboard system shall the view guard prevents worker-list DOM mutation when the dashboard is no longer active.
- AC29: The web-dashboard system shall status is conveyed by column headers and card text, never by color alone.
- AC30: The web-dashboard system shall dashboard: project list and creation, worker list with slots, queued count, approve and deny with a one-time key panel, Prepare and assignments, tracking workspace with Pull.
- AC31: The web-dashboard system shall project detail: task CRUD with live preview, dispatch, the `backlog|dispatched|running|done|failed|cancelled` board, and View run links when the latest dispatch is known.
- AC32: The web-dashboard system shall run view: status, live log tail, evidence and handoff summary, Cancel and Retry.
- AC33: The web-dashboard system shall app shell: sidebar with brand, Dashboard, Projects, Workers, WS indicator, `aria-current` active state, and the degraded-connection banner.
- AC34: The web-dashboard system shall responsive and accessible behavior: collapse at about 900px, visible focus styles, accessible names, semantic landmarks.
- AC35: The web-dashboard system shall no client-side database: every view is rendered from fetched API data, and view state is in memory.
- AC36: The web-dashboard system shall worker entries carry name, status, and slots total, busy, and available; project rows carry name, `repoUrl`, and branch.
- AC37: The web-dashboard system shall board columns derive from task status with live counts; a best-effort task-to-latest-dispatch map supplies View run links.
- AC38: The web-dashboard system shall the issued-key panel is transient DOM state, cleared on navigation or refresh.
- AC39: The web-dashboard system shall the one-time key is stored server-side only as a hash.
- AC40: The web-dashboard system shall static serving only: `web/index.html`, `web/styles.css`, and `web/app.js`, with no build step and no external assets.
- AC41: The web-dashboard system shall maintainer session-cookie auth with login at `POST /api/v1/auth/login`; no frontend secret is configured.
- AC42: The web-dashboard system shall live updates subscribe to WS `run:log` with a 5s polling fallback.
- AC43: The web-dashboard system shall the smoke entry point is npm run smoke, backed by `scripts/smoke-first-task.mjs`; `SMOKE_REAL_CLI` optionally selects a real adapter.
- AC44: The web-dashboard system shall design tokens are CSS custom properties in `web/styles.css`, with dark-scheme values under `prefers-color-scheme`.
- AC45: The web-dashboard system shall hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`.
- AC46: The web-dashboard system shall rEST calls `GET /api/v1/projects`, `GET /api/v1/workers`, `GET /api/v1/projects/:id/tasks`, `GET /api/v1/projects/:id/assignments`, `GET /api/v1/projects/:id/workspace`, `POST /api/v1/projects/:id/workspace/pull`, `GET /api/v1/runs`, `POST /api/v1/dispatches/:id/cancel`, `POST /api/v1/workers/:id/approve`, `POST /api/v1/workers/:id/deny`.
- AC47: The web-dashboard system shall wS `/ws` with the `run:log` event.
- AC48: The web-dashboard system shall dOM hooks `#worker-list`, `#project-list`, `#issued-worker-key`, `#queued-count`, `#worker-action-error`, `#task-title`, `#task-spec`, `#task-preview`, `#task-error`, and `data-action` values for edit, dispatch, delete, save, cancel-edit, approve, and deny.
- AC49: The web-dashboard system shall dependency-free: no framework, bundler, external fonts, images, or stylesheets, and no build step.
- AC50: The web-dashboard system shall anti-slop visual ban: no gradients, glassmorphism or backdrop blur, glow or colored shadows, emoji chrome, hero or marketing layout, or radii above 8px.
- AC51: The web-dashboard system shall the redesign touches only `web/index.html`, `web/styles.css`, and `web/app.js`.
- AC52: The web-dashboard system shall the dashboard is desktop-operated; narrow support is non-lossy rather than native.
- AC53: The web-dashboard system shall no new routes or views such as search, settings, notifications, or a global runs page.
- AC54: The web-dashboard system shall no drag-and-drop cards, status PATCH, column reordering, or sort-order field.
- AC55: The web-dashboard system shall single maintainer and LAN trust; no multi-user roles.
- AC56: The web-dashboard system shall shell.
- AC57: The web-dashboard system shall sidebar.
- AC58: The web-dashboard system shall rail.
- AC59: The web-dashboard system shall board.
- AC60: The web-dashboard system shall column.
- AC61: The web-dashboard system shall card.
- AC62: The web-dashboard system shall design token.
- AC63: The web-dashboard system shall one-time key.
- AC64: The web-dashboard system shall assignment.
- AC65: The web-dashboard system shall tracking workspace.
- AC66: The web-dashboard system shall run view.
- AC67: The web-dashboard system shall wS indicator and degraded banner.
- AC68: The web-dashboard system shall `aria-current`.
- AC69: The web-dashboard system shall keep the hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`, the same-origin REST calls with the session cookie, and WS `run:log` plus the 5s polling fallback as the binding interface.
- AC70: The web-dashboard system shall keep the existing DOM anchors (`#worker-list`, `#project-list`, `#issued-worker-key`, `#queued-count`, `#worker-action-error`, task form ids) and `data-action` hooks as the binding markup contract so behaviors survive restyling.
- AC71: The web-dashboard system shall treat vanilla HTML/CSS/JS with no build step and no external fonts or images as the current replaceable stack; the CSS custom properties in `web/styles.css` are the design-token layer.
- AC72: The web-dashboard system shall change presentation only: no route, API, auth, pairing, lifecycle, or WS event changes.
- AC73: The web-dashboard system shall share design tokens with the worker monitoring UI while keeping the two surfaces separately hosted.

### Invariants & Edge Cases

- Producers: the reverse-specs command generates this file from the Product Constitution bundle alone.
- Consumers: human experimenters reading the generated specifications.
- Ordering keys: router area order determines local numbering, with the project architecture specification first when present.
- Legacy data: summary-only constitution bundles still convert, with missing detail marked as gaps.
- Multi-attempt sequences: a repeated run without the force flag refuses untouched, and forced regeneration swaps only after successful generation.

### Negative scenarios

- A broken constitution link is reported as a gap and conversion continues from the readable remainder.
- A non-empty output directory without the force flag is refused untouched.
- A generated specification that fails authoring validation aborts before the output directory swap.

### Validation commands

- `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>`
