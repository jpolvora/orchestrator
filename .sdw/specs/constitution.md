# Product Constitution — orchestrator
<!-- sdw-constitution:managed -->
- Updated: 2026-12-13 · Specs folded: 9 · Areas: 7

## Project summary

The product is currently delivered by 9 implemented specification(s) across 7 area(s): orchestrator-core, worker-agents, web-dashboard, development-workflow, sdw-security-checks, packaging, general.

## Areas

### orchestrator-core

<!-- sdw-constitution:agent-state area:orchestrator-core -->
<!-- synthesized-through: 4 -->
Single-package Node/TypeScript service running in exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator). The orchestrator owns all state in SQLite (WAL) — projects, tasks, dispatches, runs, workers, handoffs — and exposes REST `/api/v1/*` (session-cookie maintainer auth, bearer worker keys) plus WS `/ws`, serving the web dashboard from the same process. It enforces single-flight claim (a second claim on a claimed dispatch is rejected) and worker slot capacity (`WORKER_SLOTS`, default 2): matching dispatches stay queued while every worker is full and release oldest-first as slots free. Cancelling a queued dispatch dequeues it forever; cancelling a claimed/running one signals the owning worker over WS, marks dispatch/task/run `cancelled`, and frees the slot. Worker pairing is subscribe → maintainer approve/deny → issued key (hash-only server-side); unapproved workers receive 401. Deployment is the same binary under two systemd units (orchestrator and worker), and SQLite state survives restarts.
<!-- /sdw-constitution:agent-state -->


### worker-agents

<!-- sdw-constitution:agent-state area:worker-agents -->
<!-- synthesized-through: 7 -->
Each worker is one daemon (`role=worker`) that subscribes once, persists its identity and key locally, prepares the projects the maintainer has assigned to it, and loops: poll `dispatches/next` (5s, only with a free slot, matching capabilities, and a `ready` assignment for the dispatch's project) → resolve the adapter and verify it before claim → claim → execute via `AgentRunner.run(prompt, workdir)` → heartbeat (15s, with slot counts) and `run:log` streaming → finish with evidence plus a structured handoff. Project provisioning is explicit and durable: `POST /api/v1/projects/:id/prepare {workerId}` upserts a `worker_projects` assignment (`pending|preparing|ready|failed`, with `headSha` and `error`), broadcasts WS `project:configure`, and each worker also pulls `GET /api/v1/workers/me/project-assignments` every tick, reconciling asynchronously (single-flight per project, never occupying a dispatch slot) by cloning or syncing the project's `repoUrl` (with its optional `branch`) into `$WORKER_DATA_DIR/projects/{projectId}/clone` via the external `git` CLI with `GIT_TERMINAL_PROMPT=0` and worker-local credentials the orchestrator never sees, then reporting `preparing` and finally `ready` or `failed`; dispatches are offered and claimable only when that assignment is `ready`. Before each run the worker re-syncs the canonical clone, reports the resulting `headSha` as `ready`, and creates a detached git worktree at `projects/{projectId}/worktrees/{runId}` at `HEAD` as the adapter working directory, so concurrent runs of the same project are isolated; on a successful dirty run it commits the worktree changes to `orchestrator/{dispatchId}` and pushes that branch to origin (a clean tree reports `pushed: false`), captures `filesChanged` from `git status --porcelain -z` in the worktree (runner self-report ignored), and removes the worktree on every outcome, while git or prepare failures finish the run `failed` without running the adapter and the orchestrator pulls pushed delivery branches into its per-project tracking clone at `$ORCH_WORKSPACE_DIR/{projectId}/clone`. Adapters are thin wrappers around external CLIs selected by `Dispatch.agentType`: `opencode`, `agy`, `cursor`, and `custom` command templates; an unknown adapter, a missing CLI binary, or missing SDW skills fails fast before claim so work never leaves the queue for an unrunnable adapter. A non-success handoff auto-creates a linked follow-up task (`originHandoffId`) whose dispatch carries the prior handoff and evidence to the next agent. Workers own agent execution only — no SQLite, no dispatch state — while the optional orchestrator-side coordinator reuses the same adapter registry to summarize handoffs and author follow-ups, never executing project tasks. SDW skills (`sdw-rules`, `sdw-router`, `sdw-spec`) are required on every worker host and apply identically to every adapter.
<!-- /sdw-constitution:agent-state -->


### web-dashboard

<!-- sdw-constitution:agent-state area:web-dashboard -->
<!-- synthesized-through: 8 -->
A dependency-free static SPA served by the orchestrator at `GET /`, with hash routes `#/` for the projects list and creation, `#/projects/:id` for backlog CRUD with spec-markdown preview and dispatch, and `#/runs/:dispatchId` for the run view. All reads are API-gated by the session cookie. The maintainer flow is completable from the UI without curl: the dashboard lists pending workers with Approve and Deny actions and shows the one-time issued key exactly once after approval (with the instruction to store it as `WORKER_KEY` on the worker host, never re-rendered on refresh), the project creation form collects name, `repoUrl` (required in the UI), and optional `branch` (both shown on the project detail view), and the project detail view offers a Prepare control selecting an approved worker, lists the project's `worker_projects` assignments with status/`headSha`/error (backed by `GET /api/v1/projects/:id/assignments`), and shows the orchestrator tracking workspace status with a Pull tracking action. The run view tails logs live over WS `run:log` with a 5-second polling fallback, and surfaces the run's evidence/handoff so a failed run can be retried as a follow-up dispatch.
<!-- /sdw-constitution:agent-state -->


### development-workflow

<!-- sdw-constitution:agent-state area:development-workflow -->
<!-- synthesized-through: 6 -->
The repository develops itself through SDW: specifications live in `.sdw/specs/` (features, `bugfix` defect specs, and imported tracker issues carrying provider coordinates so the delivered PR closes the source issue), validate before approval, and reach `ready-to-implement` only by explicit maintainer order. CI validates every spec, runs `sdw-doctor` and `sdw-config check` (with `GH_TOKEN` so canonical model, schema, sandbox, and SCM checks run on every pull request), then build and tests; a separate agentic code-review job blocks merge while any review thread is unresolved, and `master` is the only PR target. `.sdw/config.json` enables automatic retrospectives (`retro.enabled` with `followUp: record`), and its schema is kept in sync with the canonical SDW reference in the same delivery that changes configuration.
<!-- /sdw-constitution:agent-state -->


### sdw-security-checks

Worker project provisioning v0.0.1: maintainer assigns a project to a worker (POST /api/v1/projects/:id/prepare with workerId), durable worker_projects assignment pending/preparing/ready/failed with headSha and error, targeted WS project:configure wake-up plus worker pull GET /api/v1/workers/me/project-assignments reconciled each tick, worker clones/syncs the project repo (repoUrl plus optional branch) into WORKER_DATA_DIR/projects/{projectId}/clone via external git CLI with credentials kept worker-local, reports status ready/failed, dispatches offered only when assignment ready, before each run worker re-syncs canonical clone and creates isolated git worktree projects/{projectId}/worktrees/{runId} detached at HEAD for the AgentRunner adapter, filesChanged captured from git status porcelain in the worktree (runner self-report ignored), worktree removed after capture on success/failure/cancel, git/prepare failures finish the run failed without running the adapter, no backward/legacy compatibility: runs/{runId} empty workdir removed, pre-release DB schema defined directly with no migration shims


### packaging

MVP first functional working version v0.0.1: make a real two-host homelab run execute its first tasks end to end. Web dashboard completes the maintainer flow without curl: pending workers show Approve/Deny with the one-time issued key displayed once plus storage instruction, project creation collects name repoUrl and optional branch, project detail gains Prepare control (approved-worker select) showing worker_projects assignments and orchestrator tracking workspace status with Pull tracking action, backed by new maintainer GET /api/v1/projects/:id/assignments. Worker startup auto-detects installed adapter CLIs (opencode agy cursor) when WORKER_CAPABILITIES is unset and advertises only detected adapters, explicit env overrides, none detected means no claiming. Add scripts/smoke-first-task.mjs plus npm run smoke: real HTTP server and worker daemon over a tmp local git origin with a stub custom adapter by default, optional SMOKE_REAL_CLI mode using an installed provider CLI, asserting prepare-ready dispatch delivery branch pushed to origin and orchestrator tracking HEAD equals delivery sha. Document the homelab install and first-task runbook with troubleshooting in README, update PRD/AGENTS, run smoke in CI.


### general

Approve/Deny buttons stay disabled when post-action worker-list refresh fails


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
| 9 | 00012 | 00012-us-10-approve-deny-buttons-stay-disable | Approve/Deny buttons stay disabled when post-action worker-list refresh fails | general |
<!-- /sdw-constitution:managed -->
