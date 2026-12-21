# Area — web-dashboard
<!-- sdw-constitution:managed area:web-dashboard -->
<!-- sdw-constitution:agent-state area:web-dashboard -->
<!-- synthesized-through: 11 -->
## Current state

A dependency-free static SPA served by the orchestrator at `GET /`, with hash routes `#/` for the projects list and creation, `#/projects/:id` for backlog CRUD with spec-markdown preview and dispatch, and `#/runs/:dispatchId` for the run view. All reads are API-gated by the session cookie. The maintainer flow is completable from the UI without curl: the dashboard lists pending workers with Approve and Deny actions and shows the one-time issued key exactly once after approval (with the instruction to store it as `WORKER_KEY` on the worker host, never re-rendered on refresh), the project creation form collects name, `repoUrl` (required in the UI), and optional `branch` (both shown on the project detail view), and the project detail view offers a Prepare control selecting an approved worker, lists the project's `worker_projects` assignments with status/`headSha`/error (backed by `GET /api/v1/projects/:id/assignments`), and shows the orchestrator tracking workspace status with a Pull tracking action. The run view tails logs live over WS `run:log` with a 5-second polling fallback, and surfaces the run's evidence/handoff so a failed run can be retried as a follow-up dispatch. Presentation is the 00010 issue-tracker redesign: a persistent left-sidebar app shell (brand, Dashboard, Projects and Workers lists with slot usage, WS indicator) using token-driven dense styling, the project page as a read-only `backlog|dispatched|running|done|failed|cancelled` board (cards never drag; status follows server lifecycle only) with Prepare/assignments/tracking-workspace in a side rail and task creation behind a New task toggle — with routes, APIs, auth, pairing, lifecycle, and WS events unchanged. Approve/Deny buttons re-enable with an error shown when the post-action worker-list refresh fails (non-200), matching the POST-failure path; a successful refresh replaces the list as before.

## Requirements

- Serve a dependency-free static SPA from the orchestrator at `GET /` with hash routes `#/`, `#/projects/:id`, and `#/runs/:dispatchId`.
- Gate all reads behind the maintainer session cookie, with a standalone login view.
- List projects and workers with slot usage and queue counts, and create projects with name, `repoUrl` (required in the UI), and optional branch.
- Provide backlog task create, edit, and delete with spec-markdown preview, dispatch, and a run link on the project page.
- Expose pending-worker Approve and Deny with the one-time issued key shown exactly once.
- Offer Prepare (approved-worker select), the assignments list, and tracking-workspace Pull on the project page.
- Tail run logs live over WS with a 5s polling fallback, render evidence, and offer Cancel and Retry.
- Share the issue-tracker shell with a sidebar and token-driven dense styling across the authenticated views.
- Keep the project board read-only with lifecycle columns; cards change columns only through server state.

## Acceptance criteria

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

## Architecture & stack

- Keep the hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`, the same-origin REST calls with the session cookie, and WS `run:log` plus the 5s polling fallback as the binding interface.
- Keep the existing DOM anchors (`#worker-list`, `#project-list`, `#issued-worker-key`, `#queued-count`, `#worker-action-error`, task form ids) and `data-action` hooks as the binding markup contract so behaviors survive restyling.
- Treat vanilla HTML/CSS/JS with no build step and no external fonts or images as the current replaceable stack; the CSS custom properties in `web/styles.css` are the design-token layer.
- Change presentation only: no route, API, auth, pairing, lifecycle, or WS event changes.
- Share design tokens with the worker monitoring UI while keeping the two surfaces separately hosted.

## Business rules

- Cards never drag: a task's status changes only through dispatch, claim, finish, or cancel on the server.
- The issued key is rendered exactly once and stored on the worker host, not in the browser.
- Pending workers can be approved or denied, and denied workers stay unauthorized.
- The create form requires `repoUrl` at the UI level even though the API keeps it optional.
- No optimistic status invention: the UI re-renders from server responses.
- If the refresh after a successful action fails, buttons re-enable and an error shows; on success the list is replaced.
- The view guard prevents worker-list DOM mutation when the dashboard is no longer active.
- Status is conveyed by column headers and card text, never by color alone.

## Features / behavior

- Dashboard: project list and creation, worker list with slots, queued count, approve and deny with a one-time key panel, Prepare and assignments, tracking workspace with Pull.
- Project detail: task CRUD with live preview, dispatch, the `backlog|dispatched|running|done|failed|cancelled` board, and View run links when the latest dispatch is known.
- Run view: status, live log tail, evidence and handoff summary, Cancel and Retry.
- App shell: sidebar with brand, Dashboard, Projects, Workers, WS indicator, `aria-current` active state, and the degraded-connection banner.
- Responsive and accessible behavior: collapse at about 900px, visible focus styles, accessible names, semantic landmarks.

## Data & state

- No client-side database: every view is rendered from fetched API data, and view state is in memory.
- Worker entries carry name, status, and slots total, busy, and available; project rows carry name, `repoUrl`, and branch.
- Board columns derive from task status with live counts; a best-effort task-to-latest-dispatch map supplies View run links.
- The issued-key panel is transient DOM state, cleared on navigation or refresh.
- The one-time key is stored server-side only as a hash.

## Configuration

- Static serving only: `web/index.html`, `web/styles.css`, and `web/app.js`, with no build step and no external assets.
- Maintainer session-cookie auth with login at `POST /api/v1/auth/login`; no frontend secret is configured.
- Live updates subscribe to WS `run:log` with a 5s polling fallback.
- The smoke entry point is npm run smoke, backed by `scripts/smoke-first-task.mjs`; `SMOKE_REAL_CLI` optionally selects a real adapter.
- Design tokens are CSS custom properties in `web/styles.css`, with dark-scheme values under `prefers-color-scheme`.

## Interfaces

- Hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`.
- REST calls `GET /api/v1/projects`, `GET /api/v1/workers`, `GET /api/v1/projects/:id/tasks`, `GET /api/v1/projects/:id/assignments`, `GET /api/v1/projects/:id/workspace`, `POST /api/v1/projects/:id/workspace/pull`, `GET /api/v1/runs`, `POST /api/v1/dispatches/:id/cancel`, `POST /api/v1/workers/:id/approve`, `POST /api/v1/workers/:id/deny`.
- WS `/ws` with the `run:log` event.
- DOM hooks `#worker-list`, `#project-list`, `#issued-worker-key`, `#queued-count`, `#worker-action-error`, `#task-title`, `#task-spec`, `#task-preview`, `#task-error`, and `data-action` values for edit, dispatch, delete, save, cancel-edit, approve, and deny.

## Constraints

- Dependency-free: no framework, bundler, external fonts, images, or stylesheets, and no build step.
- Anti-slop visual ban: no gradients, glassmorphism or backdrop blur, glow or colored shadows, emoji chrome, hero or marketing layout, or radii above 8px.
- The redesign touches only `web/index.html`, `web/styles.css`, and `web/app.js`.
- The dashboard is desktop-operated; narrow support is non-lossy rather than native.
- No new routes or views such as search, settings, notifications, or a global runs page.
- No drag-and-drop cards, status PATCH, column reordering, or sort-order field.
- Single maintainer and LAN trust; no multi-user roles.

## Vocabulary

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

## Target files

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
<!-- /sdw-constitution:agent-state -->

## Delivered features

| Prefix | Feature |
|---|---|
| 00003 | Web dashboard v0.0.1: projects list create, backlog CRUD with spec markdown preview, dispatch button, run view with live WS log tail and evidence summary and retry |
| 00008 | MVP first functional working version v0.0.1: make a real two-host homelab run execute its first tasks end to end. Web dashboard completes the maintainer flow without curl: pending workers show Approve/Deny with the one-time issued key displayed once plus storage instruction, project creation collects name repoUrl and optional branch, project detail gains Prepare control (approved-worker select) showing worker_projects assignments and orchestrator tracking workspace status with Pull tracking action, backed by new maintainer GET /api/v1/projects/:id/assignments. Worker startup auto-detects installed adapter CLIs (opencode agy cursor) when WORKER_CAPABILITIES is unset and advertises only detected adapters, explicit env overrides, none detected means no claiming. Add scripts/smoke-first-task.mjs plus npm run smoke: real HTTP server and worker daemon over a tmp local git origin with a stub custom adapter by default, optional SMOKE_REAL_CLI mode using an installed provider CLI, asserting prepare-ready dispatch delivery branch pushed to origin and orchestrator tracking HEAD equals delivery sha. Document the homelab install and first-task runbook with troubleshooting in README, update PRD/AGENTS, run smoke in CI. |
| 00010 | Dashboard redesign v0.0.1: issue-tracker shell, sidebar and task board |
| 00012 | Approve/Deny buttons stay disabled when post-action worker-list refresh fails |
<!-- /sdw-constitution:managed -->
