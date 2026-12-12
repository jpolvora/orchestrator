---
id: null
slug: 00007-worker-project-provisioning-v0-0-1-maint
title: "Worker project provisioning v0.0.1: maintainer assigns a project to a worker (POST /api/v1/projects/:id/prepare with workerId), durable worker_projects assignment pending/preparing/ready/failed with headSha and error, targeted WS project:configure wake-up plus worker pull GET /api/v1/workers/me/project-assignments reconciled each tick, worker clones/syncs the project repo (repoUrl plus optional branch) into WORKER_DATA_DIR/projects/{projectId}/clone via external git CLI with credentials kept worker-local, reports status ready/failed, dispatches offered only when assignment ready, before each run worker re-syncs canonical clone and creates isolated git worktree projects/{projectId}/worktrees/{runId} detached at HEAD for the AgentRunner adapter, filesChanged captured from git status porcelain in the worktree (runner self-report ignored), worktree removed after capture on success/failure/cancel, git/prepare failures finish the run failed without running the adapter, no backward/legacy compatibility: runs/{runId} empty workdir removed, pre-release DB schema defined directly with no migration shims"
source: local
type: feature
status: ready-to-implement
specDate: 2026-12-12
---
# Specification — Worker Project Provisioning v0.0.1

## Description

Workers are lightweight managers around external agent CLIs: they prepare project checkouts before receiving tasks, then run the selected adapter inside an isolated worktree of that checkout. The maintainer explicitly assigns a project to a worker; the assignment is durable orchestrator state (`worker_projects`: `pending|preparing|ready|failed`, `headSha`, `error`, timestamps). The orchestrator wakes the worker over WS (`project:configure`) and the worker also pulls its assignments every tick (`GET /api/v1/workers/me/project-assignments`), so provisioning survives offline periods and restarts. The worker clones/syncs `repoUrl` (optional `branch`) into `$WORKER_DATA_DIR/projects/{projectId}/clone` with the external `git` CLI and reports status back. Dispatches are offered only to workers whose assignment for the task's project is `ready`. Before each run the worker re-syncs the canonical clone and creates a detached worktree at `projects/{projectId}/worktrees/{runId}` for the adapter. On success the worker commits the worktree changes (when dirty) to a per-dispatch delivery branch `orchestrator/{dispatchId}` and pushes it to the repo origin, capturing `filesChanged` from `git status` first; the worktree is then removed. The orchestrator owns a tracking workspace per project — a clone at `$ORCH_WORKSPACE_DIR/{projectId}/clone` plus `project_workspaces` metadata — and pulls the delivery branch into that tracking clone after finish, so its local tracking repo reflects the delivered work without merging it anywhere.

Per `AGENTS.md` §5 there is **no backward/legacy compatibility**: this delivery deletes the empty `runs/{runId}` workdir behavior and the pre-release DB migration shim outright.

### Design Intent

Agents must execute against real project code, not an empty scratch directory. Preparation is explicit, durable, and reported — a worker is eligible for a project's tasks only after it proves a synced clone exists. Per-run worktrees keep concurrent slots (including two tasks for the same project) isolated, and git — not the runner's self-report — is the source of truth for `filesChanged`. Credentials never transit the orchestrator: repos are cloned with worker-host-local git credentials (e.g. per-worker SSH deploy key installed by the operator), and git runs with `GIT_TERMINAL_PROMPT=0` so it can never block on a prompt.

## Acceptance Criteria

- AC1: The system shall expose `POST /api/v1/projects/:id/prepare {workerId}` (maintainer session) that upserts a `worker_projects` assignment reset to `pending`, returns it with the project `{id, name, repoUrl, branch}`, broadcasts WS `project:configure` carrying `workerId`, and rejects unknown project/worker with 404 plus a project without `repoUrl` with 422.
- AC2: The system shall expose `GET /api/v1/workers/me/project-assignments` (approved worker bearer only) returning that worker's assignments with their projects, plus `POST /api/v1/workers/me/project-assignments/:projectId/status {status, headSha?, error?}` that persists `preparing|ready|failed` with `headSha`/`error`/timestamps for the authenticated worker only.
- AC3: When a worker tick or a `project:configure` WS event naming its worker id arrives, the worker shall reconcile assignments: for each `pending` assignment or assignment whose local clone is missing, it shall prepare asynchronously (single-flight per project, not occupying a dispatch slot, not blocking the poll loop) and report `preparing` then `ready`/`failed`.
- AC4: The worker shall prepare by cloning `repoUrl` into `$WORKER_DATA_DIR/projects/{projectId}/clone` (with `--branch` when the project sets `branch`) or, when the clone exists, syncing the canonical clone (`fetch --prune origin`, checkout the branch, `reset --hard origin/<branch>`), using the external `git` CLI with `GIT_TERMINAL_PROMPT=0`.
- AC5: When an authenticated worker polls `GET /api/v1/dispatches/next`, the system shall offer only dispatches whose project has a `ready` assignment for that worker (in addition to capability and free-slot rules), and shall reject a claim by an identified worker without a `ready` assignment for the project with 409 `project_not_ready`.
- AC6: When a worker starts a claimed dispatch, the worker shall re-sync the canonical clone before running the adapter and report the resulting `headSha` as `ready` and create a detached worktree at `projects/{projectId}/worktrees/{runId}` at `HEAD` as the adapter working directory, so concurrent runs of the same project never share a working tree.
- AC7: When an adapter run succeeds with a dirty worktree, the worker shall commit all changes on branch `orchestrator/{dispatchId}` with deterministic orchestrator-worker author identity, push it to origin, delete the local delivery branch, and report `evidence.delivery {branch, commitSha, pushed: true}`.
- AC8: When a run finishes, the worker shall capture `filesChanged` from `git status --porcelain -z` (sorted, de-duplicated, rename reports the new path; runner self-report ignored), report clean-tree delivery as `pushed: false` with the base `commitSha`, never commit or push failed or cancelled runs, and remove the worktree on every outcome.
- AC9: If git preparation, sync, worktree creation, commit, or push fails, then the worker shall finish any affected run `failed` with `exitCode` 1 naming the git failure, persist reconcile failures as assignment `failed` with the git error, and never run the adapter after a pre-run git failure.
- AC10: The system shall include `project {id, name, repoUrl, branch}` in every `next` and `claim` dispatch payload returned to workers, and project creation shall accept an optional `branch` (omitted means the repository default branch resolved at clone/sync time).
- AC11: The system shall have no legacy paths: the `runs/{runId}` empty workdir and `runsDir` config are removed, the SQLite schema defines all columns/tables directly with no migration shim, and no payload or behavior preserves the pre-00007 empty-directory execution.
- AC12: The delivered change shall update `AGENTS.md` §5, `PRODUCT.PRD.md`, and `README.md` (architecture/persistence/API notes) in the same delivery, per `AGENTS.md` §9.
- AC13: The system shall deliver committed integration tests covering clone→ready reporting, `next` readiness gating, pre-run sync, worktree isolation, git-captured `filesChanged` with cleanup, delivery-branch push, tracking-clone pull, and git-failure handling against a local git fixture, with the pre-existing suite passing updated to the new protocol.
- AC14: The system shall maintain a tracking workspace per project at `$ORCH_WORKSPACE_DIR/{projectId}/clone` with `project_workspaces` metadata (`status`, `headSha`, `branch`, `deliveryBranch`, `error`, timestamps), ensure it asynchronously on `prepare`, pull delivery branches into it asynchronously after pushed finishes, and expose `GET /api/v1/projects/:id/workspace` plus `POST /api/v1/projects/:id/workspace/pull`.

## Notes

- Endpoints: `POST /api/v1/projects/:id/prepare`, `GET /api/v1/workers/me/project-assignments`, `POST /api/v1/workers/me/project-assignments/:projectId/status`. WS event: `project:configure` (payload carries `workerId`; DB assignment state is the durable truth, the event is only a wake-up).
- Worker layout: `$WORKER_DATA_DIR/projects/{projectId}/clone` (canonical, never an adapter working directory) and `$WORKER_DATA_DIR/projects/{projectId}/worktrees/{runId}` (per-run, removed after capture). `projectId` is the server-generated id, never a user-supplied name, so paths cannot traverse.
- Delivery: branch `orchestrator/{dispatchId}` per successful dirty run, pushed to origin by the worker (worker-local credentials), local branch deleted after push; `evidence.delivery {branch, commitSha, pushed}` records the outcome. Orchestrator tracking clone (`$ORCH_WORKSPACE_DIR/{projectId}/clone`, env `ORCH_WORKSPACE_DIR`, default beside the SQLite DB) is pulled to the delivery branch after finish — HEAD there means "latest delivered commit", not a merge result. Endpoints: `GET /api/v1/projects/:id/workspace`, `POST /api/v1/projects/:id/workspace/pull`.
- Sync semantics: canonical clone only — `reset --hard` there is safe because adapters never run in it. A dirty/diverged canonical clone fails the sync (AC8) instead of being silently destroyed beyond the reset-to-branch contract.
- Re-`prepare` of a `ready` assignment resets it to `pending` (re-sync on next reconcile); `failed` assignments are retried only after a re-`prepare`, never in an automatic loop.
- Sibling specs: 00001 owns projects/storage, 00002 owns the worker loop/adapters, 00004 owns slots/parallelism, 00005 owns handoffs/adapters. This spec changes the worker execution directory contract only.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Auto-assignment or broadcast provisioning to all workers | Maintainer explicitly assigns per worker (AC1) |
| Unassign/delete-clone endpoint | YAGNI until an operator need exists; local clones are inert |
| Credential provisioning/distribution | Worker-host-local git credentials are operator setup; orchestrator never sees secrets |
| Merging delivery branches into the project branch or auto-PR | Delivery branches are pushed by workers and pulled into the orchestrator tracking clone only; integration/merge stays a maintainer/coordinator action (PRD defers auto-PR) |
| MCP provisioning endpoints | v0.0.2 |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Assignment trigger | Explicit maintainer `prepare` per worker | Durable desired state; no surprise clones | Yes |
| Transport | WS wake-up + pull reconcile, DB is truth | Survives offline workers and restarts | Yes |
| Isolation | Canonical clone + per-run git worktree | Concurrent same-project slots cannot corrupt each other | Yes |
| Sync timing | Clone/sync at prepare + re-sync before every run | Ready state never goes stale against a moved branch | Yes |
| Credentials | Worker-local (operator-installed), `GIT_TERMINAL_PROMPT=0` | Orchestrator/DB never hold repo secrets | Yes |
| Legacy behavior | Deleted outright (empty runs dir, DB migration shim) | `AGENTS.md` §5 no-backward-compatibility rule | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | Run validate_spec.cjs in authoring mode |
| Grilled defaults | All Round-2 defaults confirmed by maintainer | This spec's Assumptions table |
| Implementation order | Explicit maintainer order given | `implement 00007` instruction in session |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Worker structured logs: `project_prepare_started`, `project_prepared`, `project_prepare_failed`, `run_worktree_created`, `run_worktree_removed`.
- Assignment state queryable via `GET /api/v1/workers/me/project-assignments` (worker) and the `prepare` response (maintainer).

### Negative & Failing Test Scenarios

- Prepare unknown project/worker → 404; prepare project without `repoUrl` → 422.
- `next` for a worker without a `ready` assignment → 204 with the dispatch still queued.
- Claim by a worker whose assignment is `pending`/`failed` → 409 `project_not_ready`.
- Clone from a nonexistent repository → assignment `failed` with the git error; no adapter run; re-`prepare` after fixing `repoUrl` recovers to `ready`.
- Two concurrent same-project runs modify the same file in their own worktrees without interfering; both worktrees removed afterwards.
