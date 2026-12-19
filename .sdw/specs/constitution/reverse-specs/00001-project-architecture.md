---
id: "00001"
slug: "00001-project-architecture"
title: "Project architecture reverse specification"
source: "local"
status: "draft"
specDate: "2026-12-19"
type: "feature"
---
# Project architecture reverse specification

Run one npm package as exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator): the orchestrator owns REST `/api/v1/*`, WS `/ws`, SQLite state, and the static dashboard; the worker owns the pull loop, adapter execution, project preparation, and its local read-only UI.
Keep the REST resource shapes, status lifecycles, WS event names, SQLite-backed durable state, worker project layout (canonical clone plus per-run worktrees), and the systemd/env configuration surface as the binding observable contracts.
Treat `better-sqlite3`, native `ws`, plain `node:http`, the vanilla static web UI, the external agent CLIs (`opencode`, `agy`, `cursor`, `custom`), and GitHub Actions as the current replaceable stack; an equivalent stack must preserve the same protocols, file layouts, and exit behavior.
Keep workers execution-only: the orchestrator owns dispatch and run state plus per-project tracking clones, and the optional coordinator is orchestrator-side and never executes project tasks.
Use git as the delivery backbone: workers push `orchestrator/{dispatchId}` delivery branches, the orchestrator pulls them into tracking clones, and merging or opening PRs stays a maintainer action.

Goal: Run one npm package as exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator): the orchestrator owns REST `/api/v1/*`, WS `/ws`, SQLite state, and the static dashboard; the worker owns the pull loop, adapter execution, project preparation, and its local read-only UI.

Why: The Product Constitution records the current behavior of the project architecture.

User-visible change: Run one npm package as exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator): the orchestrator owns REST `/api/v1/*`, WS `/ws`, SQLite state, and the static dashboard; the worker owns the pull loop, adapter execution, project preparation, and its local read-only UI.

Scope: Current-state behavior recorded in the Product Constitution for the project architecture.

Out of scope: Superseded behavior, history, and implementation details not recorded in the Product Constitution.

Human-owned decisions: The Product Constitution for the project architecture is the current-state source of truth.

## Implementation Plan

Provenance: experimentally generated from the Product Constitution.

### Design Intent

Establish a self-contained current-state specification for the project architecture that a builder can use without the original material.

### Steps

1. Preserve the current-state behavior recorded in this specification as the acceptance target for a builder.
   Done when: the delivered behavior matches the current-state description and acceptance criteria.
2. Have a builder produce the recorded behavior as a separate deliverable, keeping this specification's acceptance criteria satisfied.
   Done when: the acceptance criteria and negative scenarios pass.
3. Keep the generated specification authoring-valid through validation.
   Done when: `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>` reports PASS.

Exact files and symbols:
- `skills/sdw-spec/scripts/validate_spec.cjs`

### Architecture & stack

- Run one npm package as exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator): the orchestrator owns REST `/api/v1/*`, WS `/ws`, SQLite state, and the static dashboard; the worker owns the pull loop, adapter execution, project preparation, and its local read-only UI.
- Keep the REST resource shapes, status lifecycles, WS event names, SQLite-backed durable state, worker project layout (canonical clone plus per-run worktrees), and the systemd/env configuration surface as the binding observable contracts.
- Treat `better-sqlite3`, native `ws`, plain `node:http`, the vanilla static web UI, the external agent CLIs (`opencode`, `agy`, `cursor`, `custom`), and GitHub Actions as the current replaceable stack; an equivalent stack must preserve the same protocols, file layouts, and exit behavior.
- Keep workers execution-only: the orchestrator owns dispatch and run state plus per-project tracking clones, and the optional coordinator is orchestrator-side and never executes project tasks.
- Use git as the delivery backbone: workers push `orchestrator/{dispatchId}` delivery branches, the orchestrator pulls them into tracking clones, and merging or opening PRs stays a maintainer action.

### Acceptance Criteria

- AC1: The system shall run one npm package as exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator): the orchestrator owns REST `/api/v1/*`, WS `/ws`, SQLite state, and the static dashboard; the worker owns the pull loop, adapter execution, project preparation, and its local read-only UI.
- AC2: The system shall keep the REST resource shapes, status lifecycles, WS event names, SQLite-backed durable state, worker project layout (canonical clone plus per-run worktrees), and the systemd/env configuration surface as the binding observable contracts.
- AC3: The system shall treat `better-sqlite3`, native `ws`, plain `node:http`, the vanilla static web UI, the external agent CLIs (`opencode`, `agy`, `cursor`, `custom`), and GitHub Actions as the current replaceable stack; an equivalent stack must preserve the same protocols, file layouts, and exit behavior.
- AC4: The system shall keep workers execution-only: the orchestrator owns dispatch and run state plus per-project tracking clones, and the optional coordinator is orchestrator-side and never executes project tasks.
- AC5: The system shall use git as the delivery backbone: workers push `orchestrator/{dispatchId}` delivery branches, the orchestrator pulls them into tracking clones, and merging or opening PRs stays a maintainer action.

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
