# Product Constitution — orchestrator
<!-- sdw-constitution:managed -->
- Updated: 2026-12-19 · Specs folded: 12 · Areas: 4

## Project summary

The product is currently delivered by 12 implemented specification(s) across 4 area(s): orchestrator-core, worker-agents, web-dashboard, development-workflow.

## Project architecture

- Run one npm package as exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator): the orchestrator owns REST `/api/v1/*`, WS `/ws`, SQLite state, and the static dashboard; the worker owns the pull loop, adapter execution, project preparation, and its local read-only UI.
- Keep the REST resource shapes, status lifecycles, WS event names, SQLite-backed durable state, worker project layout (canonical clone plus per-run worktrees), and the systemd/env configuration surface as the binding observable contracts.
- Treat `better-sqlite3`, native `ws`, plain `node:http`, the vanilla static web UI, the external agent CLIs (`opencode`, `agy`, `cursor`, `custom`), and GitHub Actions as the current replaceable stack; an equivalent stack must preserve the same protocols, file layouts, and exit behavior.
- Keep workers execution-only: the orchestrator owns dispatch and run state plus per-project tracking clones, and the optional coordinator is orchestrator-side and never executes project tasks.
- Use git as the delivery backbone: workers push `orchestrator/{dispatchId}` delivery branches, the orchestrator pulls them into tracking clones, and merging or opening PRs stays a maintainer action.

## Areas

### orchestrator-core

<!-- sdw-constitution:agent-state area:orchestrator-core -->
<!-- synthesized-through: 4 -->
## Current state

Single-package Node/TypeScript service running in exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator). The orchestrator owns all state in SQLite (WAL) — projects, tasks, dispatches, runs, workers, handoffs — and exposes REST `/api/v1/*` (session-cookie maintainer auth, bearer worker keys) plus WS `/ws`, serving the web dashboard from the same process. It enforces single-flight claim (a second claim on a claimed dispatch is rejected) and worker slot capacity (`WORKER_SLOTS`, default 2): matching dispatches stay queued while every worker is full and release oldest-first as slots free. Cancelling a queued dispatch dequeues it forever; cancelling a claimed/running one signals the owning worker over WS, marks dispatch/task/run `cancelled`, and frees the slot. Worker pairing is subscribe → maintainer approve/deny → issued key (hash-only server-side); unapproved workers receive 401. Deployment is the same binary under two systemd units (orchestrator and worker), and SQLite state survives restarts.

## Requirements

- Run one process in exactly one role, orchestrator or worker, resolved from the `--role` argument, then `ORCH_ROLE`, then the orchestrator default, over one shared codebase.
- Own all durable orchestration state (projects, tasks, dispatches, runs, workers, handoffs, worker project assignments, project tracking workspaces) in SQLite with WAL journaling and foreign-key integrity.
- Expose REST under `/api/v1/*` for the maintainer (session cookie) and for workers (issued bearer key), plus a WebSocket hub at `/ws` that fans out live events.
- Serve the static web dashboard from the same process and port as the API.
- Pair workers through subscribe, pending state, maintainer approve or deny, and a one-time issued key whose hash alone is stored server-side.
- Enforce single-flight per dispatch: only the claiming worker may finish it, and a second claim is rejected.
- Track per-worker slot capacity and keep matching dispatches queued while every worker is full, releasing them oldest-first.
- Support cancellation of queued and claimed or running dispatches with a terminal `cancelled` state for dispatch, task, and run.
- Survive orchestrator restarts with SQLite state intact, and run under systemd with restart-on-failure.

## Acceptance criteria

- When a maintainer dispatches a task, the system shall create a queued dispatch and broadcast `dispatch:created` over WS.
- When a worker polls with a matching capability and a free slot, the system shall return the oldest eligible queued dispatch, or HTTP 204 with no work.
- While a dispatch is claimed or running, the system shall reject a competing claim with HTTP 409.
- When every matching worker is at capacity, the system shall answer next with HTTP 204, reject claim with HTTP 409, and leave the dispatch queued.
- When a worker finishes a job, the system shall free its slot and make the oldest matching queued dispatch eligible again.
- When a maintainer cancels a queued dispatch, the system shall mark it `cancelled` and keep it out of every later poll response.
- When a maintainer cancels a claimed or running dispatch, the system shall mark dispatch, task, and run `cancelled`, free the worker slot, and send `dispatch:cancel` to the owning worker.
- If a dispatch is already terminal, then the system shall reject a second cancel with HTTP 409.
- When a worker subscribes, the system shall create a pending record; approval shall return the key once and persist only its hash, while denied or unknown keys receive 401.
- When the orchestrator restarts, the system shall recover queued and running dispatch state from SQLite.
- If the admin password is missing, then the process shall print a JSON `config_invalid` line and exit 1.

## Architecture & stack

- Keep the single-binary, single-package shape as the binding contract: the same build runs as orchestrator or worker selected by role, and the systemd units pass the role explicitly.
- Keep REST JSON under `/api/v1/*`, the WebSocket hub at `/ws`, and the SQLite database at `ORCH_DB_PATH` as binding observable contracts; the wire shapes and status enums are the interface.
- Treat Node.js with TypeScript, `better-sqlite3` as the synchronous SQLite driver, the native `ws` WebSocket server, and the plain `node:http` server as the current replaceable stack; an equivalent stack must preserve the same REST, WS, and SQLite behavior.
- Keep the orchestrator as the single writer of dispatch and run state, with workers holding no dispatch state.
- Serve the dependency-free static dashboard from `web/` on the same listener as the API.
- Keep systemd deployment with `StateDirectory` for SQLite data, so `ORCH_DB_PATH` must stay under the state directory.

## Business rules

- The orchestrator never assigns work beyond a worker's advertised free slots, and it never drops work: dispatches wait queued and release in `createdAt` order.
- A dispatch is offered only when capability, free slot, and a `ready` project assignment all hold.
- Cancellation is terminal: a queued dispatch leaves the queue, a running one is stopped and its slot freed, and a second cancel of a terminal dispatch is rejected.
- There is one maintainer identity; workers authenticate only with approved issued keys.
- Only the claimed worker may append logs or finish its own dispatch.
- Keys are displayed once and stored hash-only; denied workers stay unauthorized until approved.
- Evidence schema is validated before a task is marked done or failed.

## Features / behavior

- Role-based startup with shared code, health reporting, and session login/logout for the maintainer.
- Worker pairing with approve and deny, plus bearer-key authentication on every worker call.
- Project and task CRUD, dispatch creation, claim, finish with evidence, and cancel.
- Capacity-aware `next` plus heartbeat slot accounting, with oldest-first queue release.
- Live WS fan-out (`run:status`, `run:log`, `worker:heartbeat`, `dispatch:created`, `dispatch:cancel`) with per-event counters exposed on the health endpoint.
- Run log retrieval and static dashboard serving from the same process.
- Deployment as two systemd units with restart-on-failure and durable SQLite state.

## Data & state

- SQLite tables `projects`, `tasks`, `dispatches`, `runs`, `workers`, `handoffs`, `worker_projects`, and `project_workspaces`.
- Task statuses `backlog|ready|dispatched|running|done|failed|cancelled`; dispatch statuses `queued|claimed|running|succeeded|failed|cancelled`; run statuses `running|succeeded|failed|cancelled`; worker statuses `pending|approved|denied`.
- WAL journaling keeps state durable across restarts; the database file is the system of record.
- The maintainer session cookie carries web auth, and worker bearer keys are stored hash-only.
- Per-worker slot counters (`slotsTotal`, `slotsBusy`, `slotsAvailable`) persist and are refreshed by heartbeat.
- Dispatch timestamps (`createdAt`, `cancelledAt`) order the queue and record terminal transitions.

## Configuration

- `ORCHESTRATOR_ADMIN_PASSWORD` is required; a missing or blank value fails startup with `config_invalid` and exit 1.
- `ORCH_PORT` sets the listener, falling back to `PORT` and then `3000`.
- `ORCH_DB_PATH` defaults to `data/orchestrator.db` relative to the working directory, and the parent directory is created automatically.
- `ORCH_WORKSPACE_DIR` overrides the tracking-workspace root, defaulting beside the SQLite database.
- Role precedence is the `--role` flag, then `ORCH_ROLE`, then orchestrator.
- Environment is read once at startup, so every change needs a process or service restart.

## Interfaces

- Maintainer auth: `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/session`.
- Liveness: `GET /api/v1/health` returns status, authEnabled, and wsEventCounts.
- Pairing and capacity: `POST /api/v1/workers/subscribe`, `POST /api/v1/workers/:id/approve`, `POST /api/v1/workers/:id/deny`, `POST /api/v1/workers/heartbeat`.
- Projects and tasks: `POST /api/v1/projects`, `GET /api/v1/projects`, `GET /api/v1/projects/:id`, `POST /api/v1/projects/:id/tasks`, `GET /api/v1/projects/:id/tasks`, `GET|PATCH|DELETE /api/v1/tasks/:id`, `POST /api/v1/tasks/:id/dispatch`.
- Dispatch lifecycle: `GET /api/v1/dispatches`, `GET /api/v1/dispatches/:id`, `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `POST /api/v1/dispatches/:id/cancel`.
- Runs: `POST|GET /api/v1/runs/:id/logs`, `GET /api/v1/runs`, `GET /api/v1/runs/by-dispatch/:dispatchId`.
- WS `/ws` events `run:status`, `run:log`, `worker:heartbeat`, `dispatch:created`, `dispatch:cancel`.
- CLI `--role=orchestrator|worker`; startup failure exits 1 with JSON `config_invalid` on stderr.

## Constraints

- Homelab LAN trust only: no public exposure and no TLS termination in this release.
- Deferred: MCP server, TUI client, DAG decomposition, LLM scoring, automatic PR creation or merge, Postgres scale-out, multi-tenant SaaS.
- No backward or legacy compatibility: pre-release schema and behavior are replaced outright instead of shimmed.
- The orchestrator never runs project agents itself; the optional coordinator is orchestrator-side and only summarizes handoffs or authors follow-ups.
- One maintainer user; no multi-user roles.
- Secrets live in environment files only, never in the repository.
- Node.js is pinned by `package.json` engines and `.nvmrc`, with CI on Node.js 26.

## Vocabulary

- Dispatch: the orchestrator's assignment record of a task to a worker, moving queued → claimed → running → terminal.
- Claim: the worker's atomic take of a dispatch, enforcing single-flight.
- Slot: one unit of concurrent job capacity on a worker, with `WORKER_SLOTS` total.
- Maintainer: the single homelab owner authenticated by session login.
- Worker = agent: one daemon plus `AgentRunner` on a Linux host.
- Run: the server-side execution record for a dispatch, carrying logs, evidence, and exit code.
- Handoff: the structured worker-to-orchestrator completion report.
- Pairing: subscribe, then approve or deny, then one-time key issuance.
- Single-flight: at most one active claim per dispatch or run.

## Target files

- `src/index.ts`
- `src/server.ts`
- `src/db.ts`
- `src/events.ts`
- `src/auth.ts`
- `src/config.ts`
- `src/types.ts`
- `systemd/orchestrator.service`
- `test/core-api.test.mjs`
- `test/parallel-coordination.test.mjs`
- `test/parallel-gate.test.mjs`
<!-- /sdw-constitution:agent-state -->


### worker-agents

<!-- sdw-constitution:agent-state area:worker-agents -->
<!-- synthesized-through: 10 -->
## Current state

Each worker is one daemon (`role=worker`) that subscribes once, persists its identity and key locally, prepares the projects the maintainer has assigned to it, and loops: poll `dispatches/next` (5s, only with a free slot, matching capabilities, and a `ready` assignment for the dispatch's project) → resolve the adapter and verify it before claim → claim → execute via `AgentRunner.run(prompt, workdir)` → heartbeat (15s, with slot counts) and `run:log` streaming → finish with evidence plus a structured handoff. Project provisioning is explicit and durable: `POST /api/v1/projects/:id/prepare {workerId}` upserts a `worker_projects` assignment (`pending|preparing|ready|failed`, with `headSha` and `error`), broadcasts WS `project:configure`, and each worker also pulls `GET /api/v1/workers/me/project-assignments` every tick, reconciling asynchronously (single-flight per project, without occupying a dispatch slot) by cloning or syncing the project's `repoUrl` (with its optional `branch`) into `$WORKER_DATA_DIR/projects/{projectId}/clone` via the external `git` CLI with `GIT_TERMINAL_PROMPT=0` and worker-local credentials the orchestrator cannot see, then reporting `preparing` and finally `ready` or `failed`; dispatches are offered and claimable only when that assignment is `ready`. Before each run the worker re-syncs the canonical clone, reports the resulting `headSha` as `ready`, and creates a detached git worktree at `projects/{projectId}/worktrees/{runId}` at `HEAD` as the adapter working directory, so concurrent runs of the same project are isolated; on a successful dirty run it commits the worktree changes to `orchestrator/{dispatchId}` and pushes that branch to origin (a clean tree reports `pushed: false`), captures `filesChanged` from `git status --porcelain -z` in the worktree (runner self-report ignored), and removes the worktree on every outcome, while git or prepare failures finish the run `failed` without running the adapter and the orchestrator pulls pushed delivery branches into its per-project tracking clone at `$ORCH_WORKSPACE_DIR/{projectId}/clone`. Adapters are thin wrappers around external CLIs selected by `Dispatch.agentType`: `opencode`, `agy`, `cursor`, and `custom` command templates; an unknown adapter, a missing CLI binary, or missing SDW skills fails fast before claim so work stays queued for an unrunnable adapter. When `WORKER_CAPABILITIES` is unset, worker startup instead auto-detects the installed `opencode`/`agy`/`cursor` CLIs (honoring `*_BIN`), advertises only detected adapters, and claims nothing when none pass detection; explicit capabilities override verbatim without probing. A non-success handoff auto-creates a linked follow-up task (`originHandoffId`) whose dispatch carries the prior handoff and evidence to the next agent. Workers own agent execution only — no SQLite, no dispatch state — while the optional orchestrator-side coordinator reuses the same adapter registry to summarize handoffs and author follow-ups, without executing project tasks. Each worker also optionally serves a strictly read-only monitoring UI from its own host (loopback `127.0.0.1:3100` by default, port `0` disables, optional Bearer token, and a non-loopback bind without a token refuses to listen) with Overview/Jobs/History/Job-detail/Schedules/Config views fed by a daemon snapshot and a capped local job journal (`{WORKER_DATA_DIR}/job-history.jsonl`, appended best-effort on every terminal outcome); it exposes no control actions, and UI or journal failures degrade to no UI without delaying or altering any job. SDW skills (`sdw-rules`, `sdw-router`, `sdw-spec`) are required on every worker host and apply identically to every adapter.

## Requirements

- Poll the orchestrator for work with the bearer key and advertised capabilities, claim before executing, and run the adapter selected by `agentType`.
- Run up to `WORKER_SLOTS` jobs concurrently, report slots total, busy, and available on every heartbeat, and claim only while a slot is free.
- Stream adapter output as `run:log` over WS and finish with evidence `{summary, filesChanged, exitCode}` plus an optional structured handoff.
- Stop the agent and free the slot on `dispatch:cancel`, and mark the run failed locally after three consecutive heartbeat failures.
- Require the SDW skills before claiming and fail fast on an unknown adapter or missing CLI binary.
- Prepare maintainer-assigned projects before receiving their dispatches: clone or sync the canonical clone, report preparing, ready, or failed, and reconcile every tick plus on `project:configure`.
- Execute each run in a detached per-run worktree at HEAD after re-syncing the canonical clone and reporting the resulting head SHA.
- On a successful dirty run, commit to `orchestrator/{dispatchId}`, push to origin, and report delivery; capture `filesChanged` from git porcelain and remove the worktree on every outcome.
- Auto-detect adapter CLIs when `WORKER_CAPABILITIES` is unset, advertising only detected adapters, and use explicit capabilities verbatim when set.
- Serve an optional read-only monitoring UI and append terminal job outcomes to a capped local journal without affecting job execution.

## Acceptance criteria

- When a dispatch is offered, the worker shall claim it before execution and run nothing unclaimed.
- While a job runs, the worker shall heartbeat every 15s with slot counts and stream log chunks to the orchestrator.
- If three heartbeats fail consecutively, then the worker shall terminate the agent and mark the run failed locally.
- When the orchestrator sends `dispatch:cancel` for an owned run, the worker shall stop the agent, free the slot, and report the cancellation.
- When an assignment is pending, or the local clone is missing, the worker shall prepare asynchronously without occupying a dispatch slot and report ready or failed.
- While a project assignment is not ready, the worker shall not claim that project's dispatches, and a claim attempt shall be rejected with 409 `project_not_ready`.
- Before each run, the worker shall sync the canonical clone and create an isolated worktree for that run.
- When an adapter run succeeds with a dirty worktree, the worker shall push the delivery branch and report its commit SHA; a clean tree shall report `pushed: false` with the base SHA.
- When a run finishes, the worker shall remove its worktree and append one journal record best-effort.
- If git preparation, sync, worktree creation, commit, or push fails, then the run shall finish failed with exit code 1 and the adapter shall not run after a pre-run failure.
- If the UI port is invalid or the bind fails, then the worker shall log the error and continue its poll, claim, and run loop unaffected.
- If the UI host is non-loopback and no token is set, then the worker shall refuse to listen while the daemon keeps running.
- When a handoff is partial, failed, or blocked, the orchestrator shall create one linked follow-up task, and follow-up dispatches shall carry the prior handoff and evidence.

## Architecture & stack

- Keep the pull protocol as the binding contract: the worker initiates every connection to `ORCHESTRATOR_URL` and opens no inbound port for orchestration.
- Keep the `AgentRunner.run(prompt, workdir)` abstraction and the `opencode|agy|cursor|custom` adapter registry as the binding execution interface.
- Keep the canonical clone plus per-run worktree layout under `WORKER_DATA_DIR` as the binding on-disk contract; the canonical clone is never an adapter working directory.
- Keep the journal JSONL at `{WORKER_DATA_DIR}/job-history.jsonl` and the local read-only UI API as the binding monitoring contract.
- Treat Node.js, TypeScript, the `ws` client, and `node:http` for the UI as the current replaceable stack; any equivalent runtime must preserve the dispatch protocol and file layout.
- Run every repository git operation through the external `git` CLI with `GIT_TERMINAL_PROMPT=0`, keeping credentials worker-local.
- Keep the coordinator orchestrator-side, reusing the adapter registry without executing project tasks.

## Business rules

- One worker is one daemon plus one `AgentRunner` pool; the worker owns execution only and holds no dispatch state or SQLite.
- A dispatch is claimable only when capability, free slot, and a ready project assignment all hold.
- The canonical clone is sync-only: fetch and prune, check out the branch, then reset hard to origin; adapters run only in per-run worktrees.
- Runner self-reported `filesChanged` is ignored; git porcelain in the worktree is authoritative.
- Failed or cancelled runs are never committed or pushed, and a clean successful run reports `pushed: false` with the base commit.
- A failed git or prepare step finishes the affected run failed with exit code 1 and does not start the adapter.
- Failed assignments are retried only after a re-prepare; re-preparing a ready assignment resets it to pending.
- The worker UI is strictly read-only, loopback-first, token-gated for non-loopback binds, and its failures never delay or alter a job.
- The worker key is persisted in `identity.json` with mode 0600, and a `WORKER_KEY` env value fills it in when the file has none.

## Features / behavior

- Poll, claim, run, heartbeat, stream, and finish loop with up to `WORKER_SLOTS` concurrent jobs per worker.
- Adapter selection per dispatch plus startup capability detection and probing.
- Cancellation handling, slot release, and heartbeat-kill of a stuck agent.
- Project provisioning reconcile on every tick and on `project:configure`, canonical clone sync, per-run worktrees, delivery-branch push, and worktree cleanup.
- Handoff persistence, follow-up task creation, and queryable origin-to-follow-up chains.
- Optional coordinator agent that summarizes handoffs and authors follow-ups.
- Read-only worker monitoring UI (Overview, Jobs, History, Job detail, Schedules, Config) backed by a daemon snapshot and a capped journal.
- Worker startup logs (`worker_capabilities_detected`, `worker_no_adapters_detected`, `worker_ui_listening`, `worker_ui_disabled`, `worker_ui_config_invalid`, `worker_ui_listen_failed`, `journal_append_failed`) describe runtime state.

## Data & state

- Worker identity at `{WORKER_DATA_DIR}/identity.json`, mode 0600, holding worker id, key, and name.
- Projects root `{WORKER_DATA_DIR}/projects`, canonical clone `{projectId}/clone`, and per-run worktrees `{projectId}/worktrees/{runId}` removed after every outcome.
- Journal `{WORKER_DATA_DIR}/job-history.jsonl`, mode 0600, newest 200 records, prompt up to 256k characters, log tail up to 4000 characters, corrupt lines skipped on read.
- Orchestrator-side durable assignment `worker_projects(workerId, projectId, status, headSha, error, timestamps)` and `project_workspaces` tracking metadata.
- In-memory daemon state: active jobs (dispatch, run, task, title, agent type, start time), last poll and heartbeat timestamps, connection and approval flags, and slot counters.
- Delivery evidence `{branch, commitSha, pushed}` on the run.
- Handoff records linked to dispatch, run, and task, with follow-up tasks referencing `originHandoffId`.

## Configuration

- `ORCHESTRATOR_URL` is required; a blank value fails startup with `config_invalid`.
- `WORKER_NAME` defaults to the hostname, `WORKER_KEY` stays optional until approval, and `WORKER_DATA_DIR` defaults to `/var/lib/orchestrator-worker`.
- `WORKER_SLOTS` defaults to 2, and `WORKER_CAPABILITIES` unset means auto-detection.
- `WORKER_POLL_INTERVAL_MS` defaults to 5000 and `WORKER_HEARTBEAT_INTERVAL_MS` defaults to 15000.
- `SDW_SKILLS_DIR` optionally overrides the SDW skills root.
- `WORKER_UI_HOST` defaults to 127.0.0.1, `WORKER_UI_PORT` defaults to 3100 (0 disables), and `WORKER_UI_TOKEN` is an optional Bearer gate required for non-loopback binds.
- Adapter variables: `OPENCODE_BIN`/`OPENCODE_MODEL`, `AGY_BIN`/`AGY_MODEL`, `CURSOR_BIN`/`CURSOR_MODEL`, and `CUSTOM_AGENT_BIN` (required for custom)/`CUSTOM_AGENT_MODEL`/`CUSTOM_AGENT_ARGS`.
- Coordinator variables: `COORDINATOR_ENABLED`, `COORDINATOR_AGENT_TYPE` (default opencode), and `COORDINATOR_MODEL`.
- Blank or whitespace-only values count as unset, and environment is read once at startup.

## Interfaces

- Worker HTTP: `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `POST /api/v1/runs/:id/logs`, `POST /api/v1/workers/heartbeat`, `GET /api/v1/workers/me/project-assignments`, `POST /api/v1/workers/me/project-assignments/:projectId/status`.
- WS events consumed by the worker: `dispatch:cancel` and `project:configure`; WS events emitted upstream: `run:log`.
- Adapter argv shape: `run [--model M] <prompt>`.
- Availability probe: `<bin> --version` with a 10s timeout.
- Worktree inspection: `git status --porcelain -z` in the run worktree.
- Worker UI API: `GET /api/status`, `GET /api/jobs`, `GET /api/history?limit=`, `GET /api/history/:runId`, `GET /api/config`, and `GET /health` returning `{status:"ok", ui:"worker"}`.
- Every UI API request requires the configured Bearer token when one is set; otherwise the server answers 401.
- Git failure finish carries exit code 1.

## Constraints

- Pull model only: workers make all connections and need no inbound orchestration port.
- No DAG chains beyond origin to follow-up in this release.
- Delivery branches are pushed and pulled into the tracking clone only; merging into the project branch and automatic PR creation remain maintainer actions.
- No backward or legacy compatibility: the empty `runs/{runId}` workdir and migration shims were deleted outright.
- The worker UI has no control actions; the orchestrator remains the control plane.
- Git credentials never transit the orchestrator, and `GIT_TERMINAL_PROMPT=0` is always set.
- Adapter output is capped with a 256k-character tail; abort sends SIGTERM then SIGKILL after 5s.
- SDW skills are required on every worker host.
- The worker journal is best-effort local history; the orchestrator remains the system of record.

## Vocabulary

- Worker = agent.
- Slot.
- Canonical clone.
- Worktree.
- Delivery branch: `orchestrator/{dispatchId}`.
- Head SHA.
- Handoff.
- Follow-up task and `originHandoffId`.
- Adapter and `agentType`.
- Capability.
- Coordinator.
- Assignment.
- Tracking workspace.
- Journal.

## Target files

- `src/worker/index.ts`
- `src/worker/loop.ts`
- `src/worker/agent-runner.ts`
- `src/worker/config.ts`
- `src/worker/client.ts`
- `src/worker/identity.ts`
- `src/worker/journal.ts`
- `src/worker/project.ts`
- `src/worker/ui-server.ts`
- `src/coordinator.ts`
- `web-worker/index.html`
- `web-worker/app.js`
- `systemd/orchestrator-worker.service`
- `systemd/worker.env.example`
- `test/worker-pull.test.mjs`
- `test/handoffs-followups.test.mjs`
- `test/project-provisioning.test.mjs`
- `test/worker-ui.test.mjs`
<!-- /sdw-constitution:agent-state -->


### web-dashboard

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


### development-workflow

<!-- sdw-constitution:agent-state area:development-workflow -->
<!-- synthesized-through: 12 -->
## Current state

The repository develops itself through SDW: specifications live in `.sdw/specs/` (features, `bugfix` defect specs, and imported tracker issues carrying provider coordinates so the delivered PR closes the source issue), validate before approval, and reach `ready-to-implement` only by explicit maintainer order. CI validates every spec, runs `sdw-doctor` and `sdw-config check` (with `GH_TOKEN` so canonical model, schema, sandbox, and SCM checks run on every pull request), then build and tests; a separate agentic code-review job blocks merge while any review thread is unresolved. `.sdw/config.json` enables automatic retrospectives (`retro.enabled` with `followUp: record`), and its schema is kept in sync with the canonical SDW reference in the same delivery that changes configuration. The Product Constitution (this document) is maintained from implemented specs alone through a ledger whose `Area` column assigns each spec to its coarse area; area prose is refreshed by supersession (with `synthesized-through` markers recording the highest folded order per area) as specs fold in, keeping this document the current-state reading surface.

## Requirements

- Run the SDW workspace configuration check in CI for pull requests and pushes to the long-lived branches, exposing `GH_TOKEN` to the step.
- Keep `.sdw/config.schema.json` aligned with the shipped SDW reference schema, with retired retro candidate keys absent.
- Enable retrospectives with follow-up policy record.
- Document the CI configuration gate and the bugfix and tracker-import conventions in `AGENTS.md`, `README.md`, and `.github/README.md`.
- Keep the Product Constitution as the current-state reading surface, maintained from implemented specs through the ledger Area column and `synthesized-through` markers.
- Enforce gitflow: work branches from develop, pull requests into develop, and promotion-only pull requests into master.
- Run spec validation, `sdw-doctor`, `sdw-config check`, build, tests, and smoke in CI.
- Block merge in the agentic review workflow while any review thread is unresolved.

## Acceptance criteria

- When a pull request targets develop, master, or main, the CI test job shall run the workspace configuration check with `GH_TOKEN`.
- If `.sdw/config.json` declares a non-current model absent from the resolved catalog, then `sdw-config check` shall exit non-zero naming the role and offending model.
- The repository configuration shall omit `retro.candidateMode`, `retro.candidateModel`, and `retro.candidateEffort`, and shall enable retrospectives with follow-up record.
- When `sdw-config check` runs against the repository root, the command shall exit 0.
- The documentation shall state the configuration gate in the CI sections and the bugfix and import conventions in the agent instructions.
- When the constitution is checked, the ledger shall list every implemented specification exactly once and each area marker shall be at least the highest folded order for that area.
- When a pull request into master comes from a branch other than a release or hotfix branch, the gitflow guard shall fail.
- While any review thread is unresolved, the review job shall fail and block merge.

## Architecture & stack

- Keep the `.sdw/` workspace layout, the `index.specs.md` registry, `.sdw/config.schema.json`, and the constitution bundle as the binding workspace contract.
- Keep the CI gates as the binding delivery contract: spec validation, `sdw-doctor`, `sdw-config check` with `GH_TOKEN`, build, tests, smoke, and agentic review with unresolved-thread blocking.
- Keep gitflow as the binding branching model: work branches from develop, promotion-only pull requests into master, and merge commits only.
- Treat GitHub Actions, the agentic-code-reviewers tooling, and the Node-based SDW skill scripts as the current replaceable stack.
- Treat the vendored `.agents/skills/` tree as deployment artifacts updated from upstream and never hand-edited.

## Business rules

- No code without an explicit implement order, and only the maintainer moves a specification to ready-to-implement.
- Never commit or push directly on develop or master; work happens on a lane branch and lands through a pull request.
- Merge commits only, with release and hotfix merges back-merged into develop.
- Documentation is part of the product: update `AGENTS.md` and `README.md` in the same delivery whenever behavior changes.
- The ledger Area column is the persistent assignment register; editing it reassigns a specification on the next update.
- Retrospectives record follow-ups instead of queueing draft specifications.
- Imported tracker issues keep their provider coordinates so the delivered pull request closes the source issue.
- The constitution supersedes specifications for reading; specifications stay immutable history.

## Features / behavior

- CI validation of every `.sdw/specs/0*.md`, `sdw-doctor`, the workspace configuration check, build, tests, and smoke.
- Agentic code review with the Custom policy prompt, published threads, and merge blocked while threads are unresolved.
- Gitflow guard enforcement for promotion pull requests into master.
- Retrospectives producing a friction report and improvement candidates.
- Product Constitution maintenance: fold implemented specs, ledger assignment, `synthesized-through` markers, drift checks, and experimental reverse-spec generation.
- Skills update flow from the upstream SDW project through the Skills CLI.

## Data & state

- Workspace configuration `.sdw/config.json` plus `.sdw/config.schema.json` (the shipped schema reference is canonical for defaults).
- Specification registry `.sdw/specs/index.specs.md` with status, source, spec date, and validation per specification.
- Constitution router `.sdw/specs/constitution.md`, the `constitution/` areas directory, and the reverse-specs output under `constitution/reverse-specs`.
- Run state under `.sdw/state/` (JSON state, batch plans, retrospective artifacts).
- `skills-lock.json` pins the installed upstream skills per skill.
- Branch protection on develop and master: required test and review checks, conversation resolution, and the gitflow guard on master.

## Configuration

- `GH_TOKEN` is exposed to the configuration check step from the GitHub token.
- The `retro` block sets enabled true with follow-up record.
- The `constitution` block enables the constitution with its file, areas directory, and 300-line split threshold.
- The branching block selects gitflow with develop as work and integration branch.
- `ORCH_CODE_REVIEW_ENGINE`, `ORCH_CODE_REVIEW_MODEL`, `ORCH_CODE_REVIEW_VARIANT`, and `ORCH_CODE_REVIEW_MAX_ROUNDS` repository variables configure the reviewer.
- `OPENCODE_API_KEY` and `CURSOR_API_KEY` secrets gate the review engine, with a fork-safe skip when missing.
- Environment and workspace configuration are read per invocation; CI has no persistent state between jobs.

## Interfaces

- `node .agents/skills/sdw-config/scripts/sdw_config.cjs check`.
- `node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check`.
- `node .agents/skills/sdw-project/scripts/sdw_project.cjs check`.
- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs`.
- `npm run build`, `npm test`, and `npm run smoke`.
- CI jobs `gitflow-guard`, `test`, and `review` as required status checks on the protected branches.
- Gitflow branches `develop` and `master`, with release and hotfix promotion lanes.
- `sdw-config check` exits 0 on success and non-zero on any failure.

## Constraints

- Vendored skills under `.agents/skills/` are immutable deployment artifacts; raise fixes upstream instead of hand-editing them.
- Node.js 26 LTS is pinned by `package.json` engines and `.nvmrc`; the upstream SDW minimum is older.
- No direct commits to develop or master; merge commits only; branch protection is enforced by GitHub.
- LAN and homelab scope only; no SaaS, multi-tenant, or billing concerns.
- The Skills CLI owns installation and update of `.agents/skills/`.
- Specifications are immutable history; the constitution is the reading surface, and reverse-specs are experimental and never run by a delivery hook.
- CI must stay green: test and review are required checks.

## Vocabulary

- SDW.
- Specification.
- Registry.
- Constitution.
- Area.
- Ledger.
- `synthesized-through`.
- Fold.
- Agent-state block.
- Drift and warning.
- Reverse-spec.
- Gitflow lanes: develop, master, release, hotfix.
- Maintainer.
- Retrospective.

## Target files

- `.github/workflows/ci.yml`
- `.github/workflows/agentic-code-review.yml`
- `.github/agentic-code-reviewers-prompt.md`
- `.github/AUTOMATION.md`
- `.sdw/config.json`
- `.sdw/config.schema.json`
- `.sdw/specs/constitution.md`
- `.sdw/specs/index.specs.md`
- `AGENTS.md`
- `README.md`
<!-- /sdw-constitution:agent-state -->


## Implemented specs

| Order | Prefix | Slug | Title | Area |
|---|---|---|---|---|
| 1 | 00001 | 00001-orchestrator-core-api-v0-0-1-node-js-typ | Orchestrator core API v0.0.1: Node.js TypeScript REST /api/v1 plus WebSocket /ws, SQLite schema Project Task Dispatch Run Worker, login session for web plus bearer token for workers, single-flight claim reject second claim, WS events run:status run:log worker:heartbeat dispatch:created | orchestrator-core |
| 2 | 00002 | 00002-worker-pull-agent-v0-0-1-poll-get-dispat | Worker pull agent v0.0.1: poll GET dispatches next every 5s, claim, run generic opencode command template, heartbeat 15s, stream logs via WS run:log, finish with evidence summary filesChanged exitCode, systemd unit | worker-agents |
| 3 | 00003 | 00003-web-dashboard-v0-0-1-projects-list-creat | Web dashboard v0.0.1: projects list create, backlog CRUD with spec markdown preview, dispatch button, run view with live WS log tail and evidence summary and retry | web-dashboard |
| 4 | 00004 | 00004-parallel-coordination-and-systemd-deploy | Parallel coordination and systemd deploy v0.0.1: multiple workers concurrent runs, single-flight per run reject double claim, systemd units orchestrator and worker, SQLite persistence across restart, E2E verify build test dispatch claim logs finish | orchestrator-core |
| 5 | 00005 | 00005-handoffs-follow-ups-and-agent-adapters-v | Handoffs, follow-ups and agent adapters v0.0.1: structured handoff, linked follow-up tasks, orchestrator coordinator agent, configurable AgentRunner adapters opencode agy cursor custom | worker-agents |
| 6 | 00006 | 00006-adopt-sdw-v0-6-0-configuration-and-revie | Adopt SDW v0.6.0 Configuration and Review-Loop Features | development-workflow |
| 7 | 00007 | 00007-worker-project-provisioning-v0-0-1-maint | Worker project provisioning v0.0.1: maintainer assigns a project to a worker (POST /api/v1/projects/:id/prepare with workerId), durable worker_projects assignment pending/preparing/ready/failed with headSha and error, targeted WS project:configure wake-up plus worker pull GET /api/v1/workers/me/project-assignments reconciled each tick, worker clones/syncs the project repo (repoUrl plus optional branch) into WORKER_DATA_DIR/projects/{projectId}/clone via external git CLI with credentials kept worker-local, reports status ready/failed, dispatches offered only when assignment ready, before each run worker re-syncs canonical clone and creates isolated git worktree projects/{projectId}/worktrees/{runId} detached at HEAD for the AgentRunner adapter, filesChanged captured from git status porcelain in the worktree (runner self-report ignored), worktree removed after capture on success/failure/cancel, git/prepare failures finish the run failed without running the adapter, no backward/legacy compatibility: runs/{runId} empty workdir removed, pre-release DB schema defined directly with no migration shims | worker-agents |
| 8 | 00008 | 00008-mvp-first-functional-working-version-v0- | MVP first functional working version v0.0.1: make a real two-host homelab run execute its first tasks end to end. Web dashboard completes the maintainer flow without curl: pending workers show Approve/Deny with the one-time issued key displayed once plus storage instruction, project creation collects name repoUrl and optional branch, project detail gains Prepare control (approved-worker select) showing worker_projects assignments and orchestrator tracking workspace status with Pull tracking action, backed by new maintainer GET /api/v1/projects/:id/assignments. Worker startup auto-detects installed adapter CLIs (opencode agy cursor) when WORKER_CAPABILITIES is unset and advertises only detected adapters, explicit env overrides, none detected means no claiming. Add scripts/smoke-first-task.mjs plus npm run smoke: real HTTP server and worker daemon over a tmp local git origin with a stub custom adapter by default, optional SMOKE_REAL_CLI mode using an installed provider CLI, asserting prepare-ready dispatch delivery branch pushed to origin and orchestrator tracking HEAD equals delivery sha. Document the homelab install and first-task runbook with troubleshooting in README, update PRD/AGENTS, run smoke in CI. | web-dashboard |
| 9 | 00010 | 00010-dashboard-redesign-v0-0-1-restyle-the-we | Dashboard redesign v0.0.1: issue-tracker shell, sidebar and task board | web-dashboard |
| 10 | 00011 | 00011-worker-monitoring-ui-v0-0-1-the-worker-r | Worker monitoring UI v0.0.1: local read-only dashboard on a configurable port | worker-agents |
| 11 | 00012 | 00012-us-10-approve-deny-buttons-stay-disable | Approve/Deny buttons stay disabled when post-action worker-list refresh fails | web-dashboard |
| 12 | 00013 | 00013-us-11-constitution-ledger-reassign-0000 | Constitution ledger: reassign 00007/00008 areas and refresh synthesized prose | development-workflow |
<!-- /sdw-constitution:managed -->
