---
id: "00002"
slug: "00002-orchestrator-core"
title: "orchestrator-core reverse specification"
source: "local"
status: "draft"
specDate: "2026-12-19"
type: "feature"
---
# orchestrator-core reverse specification

Single-package Node/TypeScript service running in exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator). The orchestrator owns all state in SQLite (WAL) — projects, tasks, dispatches, runs, workers, handoffs — and exposes REST `/api/v1/*` (session-cookie maintainer auth, bearer worker keys) plus WS `/ws`, serving the web dashboard from the same process. It enforces single-flight claim (a second claim on a claimed dispatch is rejected) and worker slot capacity (`WORKER_SLOTS`, default 2): matching dispatches stay queued while every worker is full and release oldest-first as slots free. Cancelling a queued dispatch dequeues it forever; cancelling a claimed/running one signals the owning worker over WS, marks dispatch/task/run `cancelled`, and frees the slot. Worker pairing is subscribe → maintainer approve/deny → issued key (hash-only server-side); unapproved workers receive 401. Deployment is the same binary under two systemd units (orchestrator and worker), and SQLite state survives restarts.

Goal: Single-package Node/TypeScript service running in exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator). The orchestrator owns all state in SQLite (WAL) — projects, tasks, dispatches, runs, workers, handoffs — and exposes REST `/api/v1/*` (session-cookie maintainer auth, bearer worker keys) plus WS `/ws`, serving the web dashboard from the same process. It enforces single-flight claim (a second claim on a claimed dispatch is rejected) and worker slot capacity (`WORKER_SLOTS`, default 2): matching dispatches stay queued while every worker is full and release oldest-first as slots free. Cancelling a queued dispatch dequeues it forever; cancelling a claimed/running one signals the owning worker over WS, marks dispatch/task/run `cancelled`, and frees the slot. Worker pairing is subscribe → maintainer approve/deny → issued key (hash-only server-side); unapproved workers receive 401. Deployment is the same binary under two systemd units (orchestrator and worker), and SQLite state survives restarts.

Why: The Product Constitution records the current behavior of orchestrator-core.

User-visible change: Single-package Node/TypeScript service running in exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator). The orchestrator owns all state in SQLite (WAL) — projects, tasks, dispatches, runs, workers, handoffs — and exposes REST `/api/v1/*` (session-cookie maintainer auth, bearer worker keys) plus WS `/ws`, serving the web dashboard from the same process. It enforces single-flight claim (a second claim on a claimed dispatch is rejected) and worker slot capacity (`WORKER_SLOTS`, default 2): matching dispatches stay queued while every worker is full and release oldest-first as slots free. Cancelling a queued dispatch dequeues it forever; cancelling a claimed/running one signals the owning worker over WS, marks dispatch/task/run `cancelled`, and frees the slot. Worker pairing is subscribe → maintainer approve/deny → issued key (hash-only server-side); unapproved workers receive 401. Deployment is the same binary under two systemd units (orchestrator and worker), and SQLite state survives restarts.

Scope: Current-state behavior recorded in the Product Constitution for orchestrator-core.

Out of scope: Superseded behavior, history, and implementation details not recorded in the Product Constitution.

Human-owned decisions: The Product Constitution for orchestrator-core is the current-state source of truth.

## Implementation Plan

Provenance: experimentally generated from the Product Constitution.

### Design Intent

Establish a self-contained current-state specification for orchestrator-core that a builder can use without the original material.

### Steps

1. Preserve the current-state behavior recorded in this specification as the acceptance target for a builder.
   Done when: the delivered behavior matches the current-state description and acceptance criteria.
2. Have a builder produce the recorded behavior as a separate deliverable, keeping this specification's acceptance criteria satisfied.
   Done when: the acceptance criteria and negative scenarios pass.
3. Keep the generated specification authoring-valid through validation.
   Done when: `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>` reports PASS.

Exact files and symbols:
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

### Requirements

- Run one process in exactly one role, orchestrator or worker, resolved from the `--role` argument, then `ORCH_ROLE`, then the orchestrator default, over one shared codebase.
- Own all durable orchestration state (projects, tasks, dispatches, runs, workers, handoffs, worker project assignments, project tracking workspaces) in SQLite with WAL journaling and foreign-key integrity.
- Expose REST under `/api/v1/*` for the maintainer (session cookie) and for workers (issued bearer key), plus a WebSocket hub at `/ws` that fans out live events.
- Serve the static web dashboard from the same process and port as the API.
- Pair workers through subscribe, pending state, maintainer approve or deny, and a one-time issued key whose hash alone is stored server-side.
- Enforce single-flight per dispatch: only the claiming worker may finish it, and a second claim is rejected.
- Track per-worker slot capacity and keep matching dispatches queued while every worker is full, releasing them oldest-first.
- Support cancellation of queued and claimed or running dispatches with a terminal `cancelled` state for dispatch, task, and run.
- Survive orchestrator restarts with SQLite state intact, and run under systemd with restart-on-failure.

### Acceptance criteria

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

### Architecture & stack

- Keep the single-binary, single-package shape as the binding contract: the same build runs as orchestrator or worker selected by role, and the systemd units pass the role explicitly.
- Keep REST JSON under `/api/v1/*`, the WebSocket hub at `/ws`, and the SQLite database at `ORCH_DB_PATH` as binding observable contracts; the wire shapes and status enums are the interface.
- Treat Node.js with TypeScript, `better-sqlite3` as the synchronous SQLite driver, the native `ws` WebSocket server, and the plain `node:http` server as the current replaceable stack; an equivalent stack must preserve the same REST, WS, and SQLite behavior.
- Keep the orchestrator as the single writer of dispatch and run state, with workers holding no dispatch state.
- Serve the dependency-free static dashboard from `web/` on the same listener as the API.
- Keep systemd deployment with `StateDirectory` for SQLite data, so `ORCH_DB_PATH` must stay under the state directory.

### Business rules

- The orchestrator never assigns work beyond a worker's advertised free slots, and it never drops work: dispatches wait queued and release in `createdAt` order.
- A dispatch is offered only when capability, free slot, and a `ready` project assignment all hold.
- Cancellation is terminal: a queued dispatch leaves the queue, a running one is stopped and its slot freed, and a second cancel of a terminal dispatch is rejected.
- There is one maintainer identity; workers authenticate only with approved issued keys.
- Only the claimed worker may append logs or finish its own dispatch.
- Keys are displayed once and stored hash-only; denied workers stay unauthorized until approved.
- Evidence schema is validated before a task is marked done or failed.

### Features / behavior

- Role-based startup with shared code, health reporting, and session login/logout for the maintainer.
- Worker pairing with approve and deny, plus bearer-key authentication on every worker call.
- Project and task CRUD, dispatch creation, claim, finish with evidence, and cancel.
- Capacity-aware `next` plus heartbeat slot accounting, with oldest-first queue release.
- Live WS fan-out (`run:status`, `run:log`, `worker:heartbeat`, `dispatch:created`, `dispatch:cancel`) with per-event counters exposed on the health endpoint.
- Run log retrieval and static dashboard serving from the same process.
- Deployment as two systemd units with restart-on-failure and durable SQLite state.

### Data & state

- SQLite tables `projects`, `tasks`, `dispatches`, `runs`, `workers`, `handoffs`, `worker_projects`, and `project_workspaces`.
- Task statuses `backlog|ready|dispatched|running|done|failed|cancelled`; dispatch statuses `queued|claimed|running|succeeded|failed|cancelled`; run statuses `running|succeeded|failed|cancelled`; worker statuses `pending|approved|denied`.
- WAL journaling keeps state durable across restarts; the database file is the system of record.
- The maintainer session cookie carries web auth, and worker bearer keys are stored hash-only.
- Per-worker slot counters (`slotsTotal`, `slotsBusy`, `slotsAvailable`) persist and are refreshed by heartbeat.
- Dispatch timestamps (`createdAt`, `cancelledAt`) order the queue and record terminal transitions.

### Configuration

- `ORCHESTRATOR_ADMIN_PASSWORD` is required; a missing or blank value fails startup with `config_invalid` and exit 1.
- `ORCH_PORT` sets the listener, falling back to `PORT` and then `3000`.
- `ORCH_DB_PATH` defaults to `data/orchestrator.db` relative to the working directory, and the parent directory is created automatically.
- `ORCH_WORKSPACE_DIR` overrides the tracking-workspace root, defaulting beside the SQLite database.
- Role precedence is the `--role` flag, then `ORCH_ROLE`, then orchestrator.
- Environment is read once at startup, so every change needs a process or service restart.

### Interfaces

- Maintainer auth: `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/session`.
- Liveness: `GET /api/v1/health` returns status, authEnabled, and wsEventCounts.
- Pairing and capacity: `POST /api/v1/workers/subscribe`, `POST /api/v1/workers/:id/approve`, `POST /api/v1/workers/:id/deny`, `POST /api/v1/workers/heartbeat`.
- Projects and tasks: `POST /api/v1/projects`, `GET /api/v1/projects`, `GET /api/v1/projects/:id`, `POST /api/v1/projects/:id/tasks`, `GET /api/v1/projects/:id/tasks`, `GET|PATCH|DELETE /api/v1/tasks/:id`, `POST /api/v1/tasks/:id/dispatch`.
- Dispatch lifecycle: `GET /api/v1/dispatches`, `GET /api/v1/dispatches/:id`, `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `POST /api/v1/dispatches/:id/cancel`.
- Runs: `POST|GET /api/v1/runs/:id/logs`, `GET /api/v1/runs`, `GET /api/v1/runs/by-dispatch/:dispatchId`.
- WS `/ws` events `run:status`, `run:log`, `worker:heartbeat`, `dispatch:created`, `dispatch:cancel`.
- CLI `--role=orchestrator|worker`; startup failure exits 1 with JSON `config_invalid` on stderr.

### Constraints

- Homelab LAN trust only: no public exposure and no TLS termination in this release.
- Deferred: MCP server, TUI client, DAG decomposition, LLM scoring, automatic PR creation or merge, Postgres scale-out, multi-tenant SaaS.
- No backward or legacy compatibility: pre-release schema and behavior are replaced outright instead of shimmed.
- The orchestrator never runs project agents itself; the optional coordinator is orchestrator-side and only summarizes handoffs or authors follow-ups.
- One maintainer user; no multi-user roles.
- Secrets live in environment files only, never in the repository.
- Node.js is pinned by `package.json` engines and `.nvmrc`, with CI on Node.js 26.

### Vocabulary

- Dispatch: the orchestrator's assignment record of a task to a worker, moving queued → claimed → running → terminal.
- Claim: the worker's atomic take of a dispatch, enforcing single-flight.
- Slot: one unit of concurrent job capacity on a worker, with `WORKER_SLOTS` total.
- Maintainer: the single homelab owner authenticated by session login.
- Worker = agent: one daemon plus `AgentRunner` on a Linux host.
- Run: the server-side execution record for a dispatch, carrying logs, evidence, and exit code.
- Handoff: the structured worker-to-orchestrator completion report.
- Pairing: subscribe, then approve or deny, then one-time key issuance.
- Single-flight: at most one active claim per dispatch or run.

### Target files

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

### Acceptance Criteria

- AC1: The orchestrator-core system shall run one process in exactly one role, orchestrator or worker, resolved from the `--role` argument, then `ORCH_ROLE`, then the orchestrator default, over one shared codebase.
- AC2: The orchestrator-core system shall own all durable orchestration state (projects, tasks, dispatches, runs, workers, handoffs, worker project assignments, project tracking workspaces) in SQLite with WAL journaling and foreign-key integrity.
- AC3: The orchestrator-core system shall expose REST under `/api/v1/*` for the maintainer (session cookie) and for workers (issued bearer key), plus a WebSocket hub at `/ws` that fans out live events.
- AC4: The orchestrator-core system shall serve the static web dashboard from the same process and port as the API.
- AC5: The orchestrator-core system shall pair workers through subscribe, pending state, maintainer approve or deny, and a one-time issued key whose hash alone is stored server-side.
- AC6: The orchestrator-core system shall enforce single-flight per dispatch: only the claiming worker may finish it, and a second claim is rejected.
- AC7: The orchestrator-core system shall track per-worker slot capacity and keep matching dispatches queued while every worker is full, releasing them oldest-first.
- AC8: The orchestrator-core system shall support cancellation of queued and claimed or running dispatches with a terminal `cancelled` state for dispatch, task, and run.
- AC9: The orchestrator-core system shall survive orchestrator restarts with SQLite state intact, and run under systemd with restart-on-failure.
- AC10: When a maintainer dispatches a task, the system shall create a queued dispatch and broadcast `dispatch:created` over WS.
- AC11: When a worker polls with a matching capability and a free slot, the system shall return the oldest eligible queued dispatch, or HTTP 204 with no work.
- AC12: While a dispatch is claimed or running, the system shall reject a competing claim with HTTP 409.
- AC13: When every matching worker is at capacity, the system shall answer next with HTTP 204, reject claim with HTTP 409, and leave the dispatch queued.
- AC14: When a worker finishes a job, the system shall free its slot and make the oldest matching queued dispatch eligible again.
- AC15: When a maintainer cancels a queued dispatch, the system shall mark it `cancelled` and keep it out of every later poll response.
- AC16: When a maintainer cancels a claimed or running dispatch, the system shall mark dispatch, task, and run `cancelled`, free the worker slot, and send `dispatch:cancel` to the owning worker.
- AC17: If a dispatch is already terminal, then the system shall reject a second cancel with HTTP 409.
- AC18: When a worker subscribes, the system shall create a pending record; approval shall return the key once and persist only its hash, while denied or unknown keys receive 401.
- AC19: When the orchestrator restarts, the system shall recover queued and running dispatch state from SQLite.
- AC20: If the admin password is missing, then the process shall print a JSON `config_invalid` line and exit 1.
- AC21: The orchestrator-core system shall the orchestrator never assigns work beyond a worker's advertised free slots, and it never drops work: dispatches wait queued and release in `createdAt` order.
- AC22: The orchestrator-core system shall a dispatch is offered only when capability, free slot, and a `ready` project assignment all hold.
- AC23: The orchestrator-core system shall cancellation is terminal: a queued dispatch leaves the queue, a running one is stopped and its slot freed, and a second cancel of a terminal dispatch is rejected.
- AC24: The orchestrator-core system shall there is one maintainer identity; workers authenticate only with approved issued keys.
- AC25: The orchestrator-core system shall only the claimed worker may append logs or finish its own dispatch.
- AC26: The orchestrator-core system shall keys are displayed once and stored hash-only; denied workers stay unauthorized until approved.
- AC27: The orchestrator-core system shall evidence schema is validated before a task is marked done or failed.
- AC28: The orchestrator-core system shall role-based startup with shared code, health reporting, and session login/logout for the maintainer.
- AC29: The orchestrator-core system shall worker pairing with approve and deny, plus bearer-key authentication on every worker call.
- AC30: The orchestrator-core system shall project and task CRUD, dispatch creation, claim, finish with evidence, and cancel.
- AC31: The orchestrator-core system shall capacity-aware `next` plus heartbeat slot accounting, with oldest-first queue release.
- AC32: The orchestrator-core system shall live WS fan-out (`run:status`, `run:log`, `worker:heartbeat`, `dispatch:created`, `dispatch:cancel`) with per-event counters exposed on the health endpoint.
- AC33: The orchestrator-core system shall run log retrieval and static dashboard serving from the same process.
- AC34: The orchestrator-core system shall deployment as two systemd units with restart-on-failure and durable SQLite state.
- AC35: The orchestrator-core system shall sQLite tables `projects`, `tasks`, `dispatches`, `runs`, `workers`, `handoffs`, `worker_projects`, and `project_workspaces`.
- AC36: The orchestrator-core system shall task statuses `backlog|ready|dispatched|running|done|failed|cancelled`; dispatch statuses `queued|claimed|running|succeeded|failed|cancelled`; run statuses `running|succeeded|failed|cancelled`; worker statuses `pending|approved|denied`.
- AC37: The orchestrator-core system shall wAL journaling keeps state durable across restarts; the database file is the system of record.
- AC38: The orchestrator-core system shall the maintainer session cookie carries web auth, and worker bearer keys are stored hash-only.
- AC39: The orchestrator-core system shall per-worker slot counters (`slotsTotal`, `slotsBusy`, `slotsAvailable`) persist and are refreshed by heartbeat.
- AC40: The orchestrator-core system shall dispatch timestamps (`createdAt`, `cancelledAt`) order the queue and record terminal transitions.
- AC41: The orchestrator-core system shall `ORCHESTRATOR_ADMIN_PASSWORD` is required; a missing or blank value fails startup with `config_invalid` and exit 1.
- AC42: The orchestrator-core system shall `ORCH_PORT` sets the listener, falling back to `PORT` and then `3000`.
- AC43: The orchestrator-core system shall `ORCH_DB_PATH` defaults to `data/orchestrator.db` relative to the working directory, and the parent directory is created automatically.
- AC44: The orchestrator-core system shall `ORCH_WORKSPACE_DIR` overrides the tracking-workspace root, defaulting beside the SQLite database.
- AC45: The orchestrator-core system shall role precedence is the `--role` flag, then `ORCH_ROLE`, then orchestrator.
- AC46: The orchestrator-core system shall environment is read once at startup, so every change needs a process or service restart.
- AC47: The orchestrator-core system shall maintainer auth: `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/session`.
- AC48: The orchestrator-core system shall liveness: `GET /api/v1/health` returns status, authEnabled, and wsEventCounts.
- AC49: The orchestrator-core system shall pairing and capacity: `POST /api/v1/workers/subscribe`, `POST /api/v1/workers/:id/approve`, `POST /api/v1/workers/:id/deny`, `POST /api/v1/workers/heartbeat`.
- AC50: The orchestrator-core system shall projects and tasks: `POST /api/v1/projects`, `GET /api/v1/projects`, `GET /api/v1/projects/:id`, `POST /api/v1/projects/:id/tasks`, `GET /api/v1/projects/:id/tasks`, `GET|PATCH|DELETE /api/v1/tasks/:id`, `POST /api/v1/tasks/:id/dispatch`.
- AC51: The orchestrator-core system shall dispatch lifecycle: `GET /api/v1/dispatches`, `GET /api/v1/dispatches/:id`, `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `POST /api/v1/dispatches/:id/cancel`.
- AC52: The orchestrator-core system shall runs: `POST|GET /api/v1/runs/:id/logs`, `GET /api/v1/runs`, `GET /api/v1/runs/by-dispatch/:dispatchId`.
- AC53: The orchestrator-core system shall wS `/ws` events `run:status`, `run:log`, `worker:heartbeat`, `dispatch:created`, `dispatch:cancel`.
- AC54: The orchestrator-core system shall cLI `--role=orchestrator|worker`; startup failure exits 1 with JSON `config_invalid` on stderr.
- AC55: The orchestrator-core system shall homelab LAN trust only: no public exposure and no TLS termination in this release.
- AC56: The orchestrator-core system shall deferred: MCP server, TUI client, DAG decomposition, LLM scoring, automatic PR creation or merge, Postgres scale-out, multi-tenant SaaS.
- AC57: The orchestrator-core system shall no backward or legacy compatibility: pre-release schema and behavior are replaced outright instead of shimmed.
- AC58: The orchestrator-core system shall the orchestrator never runs project agents itself; the optional coordinator is orchestrator-side and only summarizes handoffs or authors follow-ups.
- AC59: The orchestrator-core system shall one maintainer user; no multi-user roles.
- AC60: The orchestrator-core system shall secrets live in environment files only, never in the repository.
- AC61: The orchestrator-core system shall node.js is pinned by `package.json` engines and `.nvmrc`, with CI on Node.js 26.
- AC62: The orchestrator-core system shall dispatch: the orchestrator's assignment record of a task to a worker, moving queued → claimed → running → terminal.
- AC63: The orchestrator-core system shall claim: the worker's atomic take of a dispatch, enforcing single-flight.
- AC64: The orchestrator-core system shall slot: one unit of concurrent job capacity on a worker, with `WORKER_SLOTS` total.
- AC65: The orchestrator-core system shall maintainer: the single homelab owner authenticated by session login.
- AC66: The orchestrator-core system shall worker = agent: one daemon plus `AgentRunner` on a Linux host.
- AC67: The orchestrator-core system shall run: the server-side execution record for a dispatch, carrying logs, evidence, and exit code.
- AC68: The orchestrator-core system shall handoff: the structured worker-to-orchestrator completion report.
- AC69: The orchestrator-core system shall pairing: subscribe, then approve or deny, then one-time key issuance.
- AC70: The orchestrator-core system shall single-flight: at most one active claim per dispatch or run.
- AC71: The orchestrator-core system shall keep the single-binary, single-package shape as the binding contract: the same build runs as orchestrator or worker selected by role, and the systemd units pass the role explicitly.
- AC72: The orchestrator-core system shall keep REST JSON under `/api/v1/*`, the WebSocket hub at `/ws`, and the SQLite database at `ORCH_DB_PATH` as binding observable contracts; the wire shapes and status enums are the interface.
- AC73: The orchestrator-core system shall treat Node.js with TypeScript, `better-sqlite3` as the synchronous SQLite driver, the native `ws` WebSocket server, and the plain `node:http` server as the current replaceable stack; an equivalent stack must preserve the same REST, WS, and SQLite behavior.
- AC74: The orchestrator-core system shall keep the orchestrator as the single writer of dispatch and run state, with workers holding no dispatch state.
- AC75: The orchestrator-core system shall serve the dependency-free static dashboard from `web/` on the same listener as the API.
- AC76: The orchestrator-core system shall keep systemd deployment with `StateDirectory` for SQLite data, so `ORCH_DB_PATH` must stay under the state directory.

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
