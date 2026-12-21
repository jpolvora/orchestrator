---
id: "00003"
slug: "00003-worker-agents"
title: "worker-agents reverse specification"
source: "local"
status: "draft"
specDate: "2026-12-19"
type: "feature"
---
# worker-agents reverse specification

Each worker is one daemon (`role=worker`) that subscribes once, persists its identity and key locally, prepares the projects the maintainer has assigned to it, and loops: poll `dispatches/next` (5s, only with a free slot, matching capabilities, and a `ready` assignment for the dispatch's project) → resolve the adapter and verify it before claim → claim → execute via `AgentRunner.run(prompt, workdir)` → heartbeat (15s, with slot counts) and `run:log` streaming → finish with evidence plus a structured handoff. Project provisioning is explicit and durable: `POST /api/v1/projects/:id/prepare {workerId}` upserts a `worker_projects` assignment (`pending|preparing|ready|failed`, with `headSha` and `error`), broadcasts WS `project:configure`, and each worker also pulls `GET /api/v1/workers/me/project-assignments` every tick, reconciling asynchronously (single-flight per project, without occupying a dispatch slot) by cloning or syncing the project's `repoUrl` (with its optional `branch`) into `$WORKER_DATA_DIR/projects/{projectId}/clone` via the external `git` CLI with `GIT_TERMINAL_PROMPT=0` and worker-local credentials the orchestrator cannot see, then reporting `preparing` and finally `ready` or `failed`; dispatches are offered and claimable only when that assignment is `ready`. Before each run the worker re-syncs the canonical clone, reports the resulting `headSha` as `ready`, and creates a detached git worktree at `projects/{projectId}/worktrees/{runId}` at `HEAD` as the adapter working directory, so concurrent runs of the same project are isolated; on a successful dirty run it commits the worktree changes to `orchestrator/{dispatchId}` and pushes that branch to origin (a clean tree reports `pushed: false`), captures `filesChanged` from `git status --porcelain -z` in the worktree (runner self-report ignored), and removes the worktree on every outcome, while git or prepare failures finish the run `failed` without running the adapter and the orchestrator pulls pushed delivery branches into its per-project tracking clone at `$ORCH_WORKSPACE_DIR/{projectId}/clone`. Adapters are thin wrappers around external CLIs selected by `Dispatch.agentType`: `opencode`, `agy`, `cursor`, and `custom` command templates; an unknown adapter, a missing CLI binary, or missing SDW skills fails fast before claim so work stays queued for an unrunnable adapter. When `WORKER_CAPABILITIES` is unset, worker startup instead auto-detects the installed `opencode`/`agy`/`cursor` CLIs (honoring `*_BIN`), advertises only detected adapters, and claims nothing when none pass detection; explicit capabilities override verbatim without probing. A non-success handoff auto-creates a linked follow-up task (`originHandoffId`) whose dispatch carries the prior handoff and evidence to the next agent. Workers own agent execution only — no SQLite, no dispatch state — while the optional orchestrator-side coordinator reuses the same adapter registry to summarize handoffs and author follow-ups, without executing project tasks. Each worker also optionally serves a strictly read-only monitoring UI from its own host (loopback `127.0.0.1:3100` by default, port `0` disables, optional Bearer token, and a non-loopback bind without a token refuses to listen) with Overview/Jobs/History/Job-detail/Schedules/Config views fed by a daemon snapshot and a capped local job journal (`{WORKER_DATA_DIR}/job-history.jsonl`, appended best-effort on every terminal outcome); it exposes no control actions, and UI or journal failures degrade to no UI without delaying or altering any job. SDW skills (`sdw-rules`, `sdw-router`, `sdw-spec`) are required on every worker host and apply identically to every adapter.

Goal: Each worker is one daemon (`role=worker`) that subscribes once, persists its identity and key locally, prepares the projects the maintainer has assigned to it, and loops: poll `dispatches/next` (5s, only with a free slot, matching capabilities, and a `ready` assignment for the dispatch's project) → resolve the adapter and verify it before claim → claim → execute via `AgentRunner.run(prompt, workdir)` → heartbeat (15s, with slot counts) and `run:log` streaming → finish with evidence plus a structured handoff. Project provisioning is explicit and durable: `POST /api/v1/projects/:id/prepare {workerId}` upserts a `worker_projects` assignment (`pending|preparing|ready|failed`, with `headSha` and `error`), broadcasts WS `project:configure`, and each worker also pulls `GET /api/v1/workers/me/project-assignments` every tick, reconciling asynchronously (single-flight per project, without occupying a dispatch slot) by cloning or syncing the project's `repoUrl` (with its optional `branch`) into `$WORKER_DATA_DIR/projects/{projectId}/clone` via the external `git` CLI with `GIT_TERMINAL_PROMPT=0` and worker-local credentials the orchestrator cannot see, then reporting `preparing` and finally `ready` or `failed`; dispatches are offered and claimable only when that assignment is `ready`. Before each run the worker re-syncs the canonical clone, reports the resulting `headSha` as `ready`, and creates a detached git worktree at `projects/{projectId}/worktrees/{runId}` at `HEAD` as the adapter working directory, so concurrent runs of the same project are isolated; on a successful dirty run it commits the worktree changes to `orchestrator/{dispatchId}` and pushes that branch to origin (a clean tree reports `pushed: false`), captures `filesChanged` from `git status --porcelain -z` in the worktree (runner self-report ignored), and removes the worktree on every outcome, while git or prepare failures finish the run `failed` without running the adapter and the orchestrator pulls pushed delivery branches into its per-project tracking clone at `$ORCH_WORKSPACE_DIR/{projectId}/clone`. Adapters are thin wrappers around external CLIs selected by `Dispatch.agentType`: `opencode`, `agy`, `cursor`, and `custom` command templates; an unknown adapter, a missing CLI binary, or missing SDW skills fails fast before claim so work stays queued for an unrunnable adapter. When `WORKER_CAPABILITIES` is unset, worker startup instead auto-detects the installed `opencode`/`agy`/`cursor` CLIs (honoring `*_BIN`), advertises only detected adapters, and claims nothing when none pass detection; explicit capabilities override verbatim without probing. A non-success handoff auto-creates a linked follow-up task (`originHandoffId`) whose dispatch carries the prior handoff and evidence to the next agent. Workers own agent execution only — no SQLite, no dispatch state — while the optional orchestrator-side coordinator reuses the same adapter registry to summarize handoffs and author follow-ups, without executing project tasks. Each worker also optionally serves a strictly read-only monitoring UI from its own host (loopback `127.0.0.1:3100` by default, port `0` disables, optional Bearer token, and a non-loopback bind without a token refuses to listen) with Overview/Jobs/History/Job-detail/Schedules/Config views fed by a daemon snapshot and a capped local job journal (`{WORKER_DATA_DIR}/job-history.jsonl`, appended best-effort on every terminal outcome); it exposes no control actions, and UI or journal failures degrade to no UI without delaying or altering any job. SDW skills (`sdw-rules`, `sdw-router`, `sdw-spec`) are required on every worker host and apply identically to every adapter.

Why: The Product Constitution records the current behavior of worker-agents.

User-visible change: Each worker is one daemon (`role=worker`) that subscribes once, persists its identity and key locally, prepares the projects the maintainer has assigned to it, and loops: poll `dispatches/next` (5s, only with a free slot, matching capabilities, and a `ready` assignment for the dispatch's project) → resolve the adapter and verify it before claim → claim → execute via `AgentRunner.run(prompt, workdir)` → heartbeat (15s, with slot counts) and `run:log` streaming → finish with evidence plus a structured handoff. Project provisioning is explicit and durable: `POST /api/v1/projects/:id/prepare {workerId}` upserts a `worker_projects` assignment (`pending|preparing|ready|failed`, with `headSha` and `error`), broadcasts WS `project:configure`, and each worker also pulls `GET /api/v1/workers/me/project-assignments` every tick, reconciling asynchronously (single-flight per project, without occupying a dispatch slot) by cloning or syncing the project's `repoUrl` (with its optional `branch`) into `$WORKER_DATA_DIR/projects/{projectId}/clone` via the external `git` CLI with `GIT_TERMINAL_PROMPT=0` and worker-local credentials the orchestrator cannot see, then reporting `preparing` and finally `ready` or `failed`; dispatches are offered and claimable only when that assignment is `ready`. Before each run the worker re-syncs the canonical clone, reports the resulting `headSha` as `ready`, and creates a detached git worktree at `projects/{projectId}/worktrees/{runId}` at `HEAD` as the adapter working directory, so concurrent runs of the same project are isolated; on a successful dirty run it commits the worktree changes to `orchestrator/{dispatchId}` and pushes that branch to origin (a clean tree reports `pushed: false`), captures `filesChanged` from `git status --porcelain -z` in the worktree (runner self-report ignored), and removes the worktree on every outcome, while git or prepare failures finish the run `failed` without running the adapter and the orchestrator pulls pushed delivery branches into its per-project tracking clone at `$ORCH_WORKSPACE_DIR/{projectId}/clone`. Adapters are thin wrappers around external CLIs selected by `Dispatch.agentType`: `opencode`, `agy`, `cursor`, and `custom` command templates; an unknown adapter, a missing CLI binary, or missing SDW skills fails fast before claim so work stays queued for an unrunnable adapter. When `WORKER_CAPABILITIES` is unset, worker startup instead auto-detects the installed `opencode`/`agy`/`cursor` CLIs (honoring `*_BIN`), advertises only detected adapters, and claims nothing when none pass detection; explicit capabilities override verbatim without probing. A non-success handoff auto-creates a linked follow-up task (`originHandoffId`) whose dispatch carries the prior handoff and evidence to the next agent. Workers own agent execution only — no SQLite, no dispatch state — while the optional orchestrator-side coordinator reuses the same adapter registry to summarize handoffs and author follow-ups, without executing project tasks. Each worker also optionally serves a strictly read-only monitoring UI from its own host (loopback `127.0.0.1:3100` by default, port `0` disables, optional Bearer token, and a non-loopback bind without a token refuses to listen) with Overview/Jobs/History/Job-detail/Schedules/Config views fed by a daemon snapshot and a capped local job journal (`{WORKER_DATA_DIR}/job-history.jsonl`, appended best-effort on every terminal outcome); it exposes no control actions, and UI or journal failures degrade to no UI without delaying or altering any job. SDW skills (`sdw-rules`, `sdw-router`, `sdw-spec`) are required on every worker host and apply identically to every adapter.

Scope: Current-state behavior recorded in the Product Constitution for worker-agents.

Out of scope: Superseded behavior, history, and implementation details not recorded in the Product Constitution.

Human-owned decisions: The Product Constitution for worker-agents is the current-state source of truth.

## Implementation Plan

Provenance: experimentally generated from the Product Constitution.

### Design Intent

Establish a self-contained current-state specification for worker-agents that a builder can use without the original material.

### Steps

1. Preserve the current-state behavior recorded in this specification as the acceptance target for a builder.
   Done when: the delivered behavior matches the current-state description and acceptance criteria.
2. Have a builder produce the recorded behavior as a separate deliverable, keeping this specification's acceptance criteria satisfied.
   Done when: the acceptance criteria and negative scenarios pass.
3. Keep the generated specification authoring-valid through validation.
   Done when: `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>` reports PASS.

Exact files and symbols:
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

### Requirements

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

### Acceptance criteria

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

### Architecture & stack

- Keep the pull protocol as the binding contract: the worker initiates every connection to `ORCHESTRATOR_URL` and opens no inbound port for orchestration.
- Keep the `AgentRunner.run(prompt, workdir)` abstraction and the `opencode|agy|cursor|custom` adapter registry as the binding execution interface.
- Keep the canonical clone plus per-run worktree layout under `WORKER_DATA_DIR` as the binding on-disk contract; the canonical clone is never an adapter working directory.
- Keep the journal JSONL at `{WORKER_DATA_DIR}/job-history.jsonl` and the local read-only UI API as the binding monitoring contract.
- Treat Node.js, TypeScript, the `ws` client, and `node:http` for the UI as the current replaceable stack; any equivalent runtime must preserve the dispatch protocol and file layout.
- Run every repository git operation through the external `git` CLI with `GIT_TERMINAL_PROMPT=0`, keeping credentials worker-local.
- Keep the coordinator orchestrator-side, reusing the adapter registry without executing project tasks.

### Business rules

- One worker is one daemon plus one `AgentRunner` pool; the worker owns execution only and holds no dispatch state or SQLite.
- A dispatch is claimable only when capability, free slot, and a ready project assignment all hold.
- The canonical clone is sync-only: fetch and prune, check out the branch, then reset hard to origin; adapters run only in per-run worktrees.
- Runner self-reported `filesChanged` is ignored; git porcelain in the worktree is authoritative.
- Failed or cancelled runs are never committed or pushed, and a clean successful run reports `pushed: false` with the base commit.
- A failed git or prepare step finishes the affected run failed with exit code 1 and does not start the adapter.
- Failed assignments are retried only after a re-prepare; re-preparing a ready assignment resets it to pending.
- The worker UI is strictly read-only, loopback-first, token-gated for non-loopback binds, and its failures never delay or alter a job.
- The worker key is persisted in `identity.json` with mode 0600, and a `WORKER_KEY` env value fills it in when the file has none.

### Features / behavior

- Poll, claim, run, heartbeat, stream, and finish loop with up to `WORKER_SLOTS` concurrent jobs per worker.
- Adapter selection per dispatch plus startup capability detection and probing.
- Cancellation handling, slot release, and heartbeat-kill of a stuck agent.
- Project provisioning reconcile on every tick and on `project:configure`, canonical clone sync, per-run worktrees, delivery-branch push, and worktree cleanup.
- Handoff persistence, follow-up task creation, and queryable origin-to-follow-up chains.
- Optional coordinator agent that summarizes handoffs and authors follow-ups.
- Read-only worker monitoring UI (Overview, Jobs, History, Job detail, Schedules, Config) backed by a daemon snapshot and a capped journal.
- Worker startup logs (`worker_capabilities_detected`, `worker_no_adapters_detected`, `worker_ui_listening`, `worker_ui_disabled`, `worker_ui_config_invalid`, `worker_ui_listen_failed`, `journal_append_failed`) describe runtime state.

### Data & state

- Worker identity at `{WORKER_DATA_DIR}/identity.json`, mode 0600, holding worker id, key, and name.
- Projects root `{WORKER_DATA_DIR}/projects`, canonical clone `{projectId}/clone`, and per-run worktrees `{projectId}/worktrees/{runId}` removed after every outcome.
- Journal `{WORKER_DATA_DIR}/job-history.jsonl`, mode 0600, newest 200 records, prompt up to 256k characters, log tail up to 4000 characters, corrupt lines skipped on read.
- Orchestrator-side durable assignment `worker_projects(workerId, projectId, status, headSha, error, timestamps)` and `project_workspaces` tracking metadata.
- In-memory daemon state: active jobs (dispatch, run, task, title, agent type, start time), last poll and heartbeat timestamps, connection and approval flags, and slot counters.
- Delivery evidence `{branch, commitSha, pushed}` on the run.
- Handoff records linked to dispatch, run, and task, with follow-up tasks referencing `originHandoffId`.

### Configuration

- `ORCHESTRATOR_URL` is required; a blank value fails startup with `config_invalid`.
- `WORKER_NAME` defaults to the hostname, `WORKER_KEY` stays optional until approval, and `WORKER_DATA_DIR` defaults to `/var/lib/orchestrator-worker`.
- `WORKER_SLOTS` defaults to 2, and `WORKER_CAPABILITIES` unset means auto-detection.
- `WORKER_POLL_INTERVAL_MS` defaults to 5000 and `WORKER_HEARTBEAT_INTERVAL_MS` defaults to 15000.
- `SDW_SKILLS_DIR` optionally overrides the SDW skills root.
- `WORKER_UI_HOST` defaults to 127.0.0.1, `WORKER_UI_PORT` defaults to 3100 (0 disables), and `WORKER_UI_TOKEN` is an optional Bearer gate required for non-loopback binds.
- Adapter variables: `OPENCODE_BIN`/`OPENCODE_MODEL`, `AGY_BIN`/`AGY_MODEL`, `CURSOR_BIN`/`CURSOR_MODEL`, and `CUSTOM_AGENT_BIN` (required for custom)/`CUSTOM_AGENT_MODEL`/`CUSTOM_AGENT_ARGS`.
- Coordinator variables: `COORDINATOR_ENABLED`, `COORDINATOR_AGENT_TYPE` (default opencode), and `COORDINATOR_MODEL`.
- Blank or whitespace-only values count as unset, and environment is read once at startup.

### Interfaces

- Worker HTTP: `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `POST /api/v1/runs/:id/logs`, `POST /api/v1/workers/heartbeat`, `GET /api/v1/workers/me/project-assignments`, `POST /api/v1/workers/me/project-assignments/:projectId/status`.
- WS events consumed by the worker: `dispatch:cancel` and `project:configure`; WS events emitted upstream: `run:log`.
- Adapter argv shape: `run [--model M] <prompt>`.
- Availability probe: `<bin> --version` with a 10s timeout.
- Worktree inspection: `git status --porcelain -z` in the run worktree.
- Worker UI API: `GET /api/status`, `GET /api/jobs`, `GET /api/history?limit=`, `GET /api/history/:runId`, `GET /api/config`, and `GET /health` returning `{status:"ok", ui:"worker"}`.
- Every UI API request requires the configured Bearer token when one is set; otherwise the server answers 401.
- Git failure finish carries exit code 1.

### Constraints

- Pull model only: workers make all connections and need no inbound orchestration port.
- No DAG chains beyond origin to follow-up in this release.
- Delivery branches are pushed and pulled into the tracking clone only; merging into the project branch and automatic PR creation remain maintainer actions.
- No backward or legacy compatibility: the empty `runs/{runId}` workdir and migration shims were deleted outright.
- The worker UI has no control actions; the orchestrator remains the control plane.
- Git credentials never transit the orchestrator, and `GIT_TERMINAL_PROMPT=0` is always set.
- Adapter output is capped with a 256k-character tail; abort sends SIGTERM then SIGKILL after 5s.
- SDW skills are required on every worker host.
- The worker journal is best-effort local history; the orchestrator remains the system of record.

### Vocabulary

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

### Target files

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

### Acceptance Criteria

- AC1: The worker-agents system shall poll the orchestrator for work with the bearer key and advertised capabilities, claim before executing, and run the adapter selected by `agentType`.
- AC2: The worker-agents system shall run up to `WORKER_SLOTS` jobs concurrently, report slots total, busy, and available on every heartbeat, and claim only while a slot is free.
- AC3: The worker-agents system shall stream adapter output as `run:log` over WS and finish with evidence `{summary, filesChanged, exitCode}` plus an optional structured handoff.
- AC4: The worker-agents system shall stop the agent and free the slot on `dispatch:cancel`, and mark the run failed locally after three consecutive heartbeat failures.
- AC5: The worker-agents system shall require the SDW skills before claiming and fail fast on an unknown adapter or missing CLI binary.
- AC6: The worker-agents system shall prepare maintainer-assigned projects before receiving their dispatches: clone or sync the canonical clone, report preparing, ready, or failed, and reconcile every tick plus on `project:configure`.
- AC7: The worker-agents system shall execute each run in a detached per-run worktree at HEAD after re-syncing the canonical clone and reporting the resulting head SHA.
- AC8: The worker-agents system shall on a successful dirty run, commit to `orchestrator/{dispatchId}`, push to origin, and report delivery; capture `filesChanged` from git porcelain and remove the worktree on every outcome.
- AC9: The worker-agents system shall auto-detect adapter CLIs when `WORKER_CAPABILITIES` is unset, advertising only detected adapters, and use explicit capabilities verbatim when set.
- AC10: The worker-agents system shall serve an optional read-only monitoring UI and append terminal job outcomes to a capped local journal without affecting job execution.
- AC11: When a dispatch is offered, the worker shall claim it before execution and run nothing unclaimed.
- AC12: While a job runs, the worker shall heartbeat every 15s with slot counts and stream log chunks to the orchestrator.
- AC13: If three heartbeats fail consecutively, then the worker shall terminate the agent and mark the run failed locally.
- AC14: When the orchestrator sends `dispatch:cancel` for an owned run, the worker shall stop the agent, free the slot, and report the cancellation.
- AC15: When an assignment is pending, or the local clone is missing, the worker shall prepare asynchronously without occupying a dispatch slot and report ready or failed.
- AC16: While a project assignment is not ready, the worker shall not claim that project's dispatches, and a claim attempt shall be rejected with 409 `project_not_ready`.
- AC17: The worker-agents system shall before each run, the worker shall sync the canonical clone and create an isolated worktree for that run.
- AC18: When an adapter run succeeds with a dirty worktree, the worker shall push the delivery branch and report its commit SHA; a clean tree shall report `pushed: false` with the base SHA.
- AC19: When a run finishes, the worker shall remove its worktree and append one journal record best-effort.
- AC20: If git preparation, sync, worktree creation, commit, or push fails, then the run shall finish failed with exit code 1 and the adapter shall not run after a pre-run failure.
- AC21: If the UI port is invalid or the bind fails, then the worker shall log the error and continue its poll, claim, and run loop unaffected.
- AC22: If the UI host is non-loopback and no token is set, then the worker shall refuse to listen while the daemon keeps running.
- AC23: When a handoff is partial, failed, or blocked, the orchestrator shall create one linked follow-up task, and follow-up dispatches shall carry the prior handoff and evidence.
- AC24: The worker-agents system shall one worker is one daemon plus one `AgentRunner` pool; the worker owns execution only and holds no dispatch state or SQLite.
- AC25: The worker-agents system shall a dispatch is claimable only when capability, free slot, and a ready project assignment all hold.
- AC26: The worker-agents system shall the canonical clone is sync-only: fetch and prune, check out the branch, then reset hard to origin; adapters run only in per-run worktrees.
- AC27: The worker-agents system shall runner self-reported `filesChanged` is ignored; git porcelain in the worktree is authoritative.
- AC28: The worker-agents system shall failed or cancelled runs are never committed or pushed, and a clean successful run reports `pushed: false` with the base commit.
- AC29: The worker-agents system shall a failed git or prepare step finishes the affected run failed with exit code 1 and does not start the adapter.
- AC30: The worker-agents system shall failed assignments are retried only after a re-prepare; re-preparing a ready assignment resets it to pending.
- AC31: The worker-agents system shall the worker UI is strictly read-only, loopback-first, token-gated for non-loopback binds, and its failures never delay or alter a job.
- AC32: The worker-agents system shall the worker key is persisted in `identity.json` with mode 0600, and a `WORKER_KEY` env value fills it in when the file has none.
- AC33: The worker-agents system shall poll, claim, run, heartbeat, stream, and finish loop with up to `WORKER_SLOTS` concurrent jobs per worker.
- AC34: The worker-agents system shall adapter selection per dispatch plus startup capability detection and probing.
- AC35: The worker-agents system shall cancellation handling, slot release, and heartbeat-kill of a stuck agent.
- AC36: The worker-agents system shall project provisioning reconcile on every tick and on `project:configure`, canonical clone sync, per-run worktrees, delivery-branch push, and worktree cleanup.
- AC37: The worker-agents system shall handoff persistence, follow-up task creation, and queryable origin-to-follow-up chains.
- AC38: The worker-agents system shall optional coordinator agent that summarizes handoffs and authors follow-ups.
- AC39: The worker-agents system shall read-only worker monitoring UI (Overview, Jobs, History, Job detail, Schedules, Config) backed by a daemon snapshot and a capped journal.
- AC40: The worker-agents system shall worker startup logs (`worker_capabilities_detected`, `worker_no_adapters_detected`, `worker_ui_listening`, `worker_ui_disabled`, `worker_ui_config_invalid`, `worker_ui_listen_failed`, `journal_append_failed`) describe runtime state.
- AC41: The worker-agents system shall worker identity at `{WORKER_DATA_DIR}/identity.json`, mode 0600, holding worker id, key, and name.
- AC42: The worker-agents system shall projects root `{WORKER_DATA_DIR}/projects`, canonical clone `{projectId}/clone`, and per-run worktrees `{projectId}/worktrees/{runId}` removed after every outcome.
- AC43: The worker-agents system shall journal `{WORKER_DATA_DIR}/job-history.jsonl`, mode 0600, newest 200 records, prompt up to 256k characters, log tail up to 4000 characters, corrupt lines skipped on read.
- AC44: The worker-agents system shall orchestrator-side durable assignment `worker_projects(workerId, projectId, status, headSha, error, timestamps)` and `project_workspaces` tracking metadata.
- AC45: The worker-agents system shall in-memory daemon state: active jobs (dispatch, run, task, title, agent type, start time), last poll and heartbeat timestamps, connection and approval flags, and slot counters.
- AC46: The worker-agents system shall delivery evidence `{branch, commitSha, pushed}` on the run.
- AC47: The worker-agents system shall handoff records linked to dispatch, run, and task, with follow-up tasks referencing `originHandoffId`.
- AC48: The worker-agents system shall `ORCHESTRATOR_URL` is required; a blank value fails startup with `config_invalid`.
- AC49: The worker-agents system shall `WORKER_NAME` defaults to the hostname, `WORKER_KEY` stays optional until approval, and `WORKER_DATA_DIR` defaults to `/var/lib/orchestrator-worker`.
- AC50: The worker-agents system shall `WORKER_SLOTS` defaults to 2, and `WORKER_CAPABILITIES` unset means auto-detection.
- AC51: The worker-agents system shall `WORKER_POLL_INTERVAL_MS` defaults to 5000 and `WORKER_HEARTBEAT_INTERVAL_MS` defaults to 15000.
- AC52: The worker-agents system shall `SDW_SKILLS_DIR` optionally overrides the SDW skills root.
- AC53: The worker-agents system shall `WORKER_UI_HOST` defaults to 127.0.0.1, `WORKER_UI_PORT` defaults to 3100 (0 disables), and `WORKER_UI_TOKEN` is an optional Bearer gate required for non-loopback binds.
- AC54: The worker-agents system shall adapter variables: `OPENCODE_BIN`/`OPENCODE_MODEL`, `AGY_BIN`/`AGY_MODEL`, `CURSOR_BIN`/`CURSOR_MODEL`, and `CUSTOM_AGENT_BIN` (required for custom)/`CUSTOM_AGENT_MODEL`/`CUSTOM_AGENT_ARGS`.
- AC55: The worker-agents system shall coordinator variables: `COORDINATOR_ENABLED`, `COORDINATOR_AGENT_TYPE` (default opencode), and `COORDINATOR_MODEL`.
- AC56: The worker-agents system shall blank or whitespace-only values count as unset, and environment is read once at startup.
- AC57: The worker-agents system shall worker HTTP: `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `POST /api/v1/runs/:id/logs`, `POST /api/v1/workers/heartbeat`, `GET /api/v1/workers/me/project-assignments`, `POST /api/v1/workers/me/project-assignments/:projectId/status`.
- AC58: The worker-agents system shall wS events consumed by the worker: `dispatch:cancel` and `project:configure`; WS events emitted upstream: `run:log`.
- AC59: The worker-agents system shall adapter argv shape: `run [--model M] <prompt>`.
- AC60: The worker-agents system shall availability probe: `<bin> --version` with a 10s timeout.
- AC61: The worker-agents system shall worktree inspection: `git status --porcelain -z` in the run worktree.
- AC62: The worker-agents system shall worker UI API: `GET /api/status`, `GET /api/jobs`, `GET /api/history?limit=`, `GET /api/history/:runId`, `GET /api/config`, and `GET /health` returning `{status:"ok", ui:"worker"}`.
- AC63: The worker-agents system shall every UI API request requires the configured Bearer token when one is set; otherwise the server answers 401.
- AC64: The worker-agents system shall git failure finish carries exit code 1.
- AC65: The worker-agents system shall pull model only: workers make all connections and need no inbound orchestration port.
- AC66: The worker-agents system shall no DAG chains beyond origin to follow-up in this release.
- AC67: The worker-agents system shall delivery branches are pushed and pulled into the tracking clone only; merging into the project branch and automatic PR creation remain maintainer actions.
- AC68: The worker-agents system shall no backward or legacy compatibility: the empty `runs/{runId}` workdir and migration shims were deleted outright.
- AC69: The worker-agents system shall the worker UI has no control actions; the orchestrator remains the control plane.
- AC70: The worker-agents system shall git credentials never transit the orchestrator, and `GIT_TERMINAL_PROMPT=0` is always set.
- AC71: The worker-agents system shall adapter output is capped with a 256k-character tail; abort sends SIGTERM then SIGKILL after 5s.
- AC72: The worker-agents system shall sDW skills are required on every worker host.
- AC73: The worker-agents system shall the worker journal is best-effort local history; the orchestrator remains the system of record.
- AC74: The worker-agents system shall worker = agent.
- AC75: The worker-agents system shall slot.
- AC76: The worker-agents system shall canonical clone.
- AC77: The worker-agents system shall worktree.
- AC78: The worker-agents system shall delivery branch: `orchestrator/{dispatchId}`.
- AC79: The worker-agents system shall head SHA.
- AC80: The worker-agents system shall handoff.
- AC81: The worker-agents system shall follow-up task and `originHandoffId`.
- AC82: The worker-agents system shall adapter and `agentType`.
- AC83: The worker-agents system shall capability.
- AC84: The worker-agents system shall coordinator.
- AC85: The worker-agents system shall assignment.
- AC86: The worker-agents system shall tracking workspace.
- AC87: The worker-agents system shall journal.
- AC88: The worker-agents system shall keep the pull protocol as the binding contract: the worker initiates every connection to `ORCHESTRATOR_URL` and opens no inbound port for orchestration.
- AC89: The worker-agents system shall keep the `AgentRunner.run(prompt, workdir)` abstraction and the `opencode|agy|cursor|custom` adapter registry as the binding execution interface.
- AC90: The worker-agents system shall keep the canonical clone plus per-run worktree layout under `WORKER_DATA_DIR` as the binding on-disk contract; the canonical clone is never an adapter working directory.
- AC91: The worker-agents system shall keep the journal JSONL at `{WORKER_DATA_DIR}/job-history.jsonl` and the local read-only UI API as the binding monitoring contract.
- AC92: The worker-agents system shall treat Node.js, TypeScript, the `ws` client, and `node:http` for the UI as the current replaceable stack; any equivalent runtime must preserve the dispatch protocol and file layout.
- AC93: The worker-agents system shall run every repository git operation through the external `git` CLI with `GIT_TERMINAL_PROMPT=0`, keeping credentials worker-local.
- AC94: The worker-agents system shall keep the coordinator orchestrator-side, reusing the adapter registry without executing project tasks.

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
