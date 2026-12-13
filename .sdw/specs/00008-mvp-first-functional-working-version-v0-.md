---
id: null
slug: 00008-mvp-first-functional-working-version-v0-
title: "MVP first functional working version v0.0.1: make a real two-host homelab run execute its first tasks end to end. Web dashboard completes the maintainer flow without curl: pending workers show Approve/Deny with the one-time issued key displayed once plus storage instruction, project creation collects name repoUrl and optional branch, project detail gains Prepare control (approved-worker select) showing worker_projects assignments and orchestrator tracking workspace status with Pull tracking action, backed by new maintainer GET /api/v1/projects/:id/assignments. Worker startup auto-detects installed adapter CLIs (opencode agy cursor) when WORKER_CAPABILITIES is unset and advertises only detected adapters, explicit env overrides, none detected means no claiming. Add scripts/smoke-first-task.mjs plus npm run smoke: real HTTP server and worker daemon over a tmp local git origin with a stub custom adapter by default, optional SMOKE_REAL_CLI mode using an installed provider CLI, asserting prepare-ready dispatch delivery branch pushed to origin and orchestrator tracking HEAD equals delivery sha. Document the homelab install and first-task runbook with troubleshooting in README, update PRD/AGENTS, run smoke in CI."
source: local
type: feature
status: ready-to-implement
specDate: 2026-12-13
---
# Specification — MVP First Functional Working Version v0.0.1

## Description

Specs 00001–00007 deliver the full protocol (pairing, provisioning, worktree execution, delivery-branch push, tracking workspace), but a maintainer cannot yet complete a first real run from the product surface alone: the dashboard creates projects with only a name (no `repoUrl`/`branch`, so they can never be prepared), lists workers read-only (no approve/deny, the one-time key is never surfaced in the UI), and has no prepare or workspace controls; workers advertise env-manual capabilities defaulting to `opencode` whether or not that binary exists; and there is no install runbook or scripted first-task verification. This spec closes exactly those gaps so the first functional working version runs end to end on a homelab: two hosts (orchestrator + worker), systemd units, UI-driven pairing/provisioning/dispatch, a real adapter executing a first task in a prepared worktree, the delivery branch pushed to origin, and the orchestrator tracking clone updated — with `npm run smoke` proving the packaged flow automatically.

### Design Intent

The MVP is a maintainer-completable loop, not new protocol: every API needed already exists except the maintainer assignments view. Capabilities must tell the truth about the host (a worker advertising a missing CLI strands dispatches in logs nobody reads at first run). The smoke script is the executable definition of "first functional": it drives the real server, daemon, git, and adapter subprocess over HTTP against a temporary local origin, so regressions in the deployed path fail loudly in CI instead of on the homelab at midnight. Documentation is part of the deliverable: install and first-task steps must be copy-pasteable with placeholder tokens only.

## Acceptance Criteria

- AC1: The web dashboard shall list pending workers with Approve and Deny actions, display the one-time issued key exactly once after approval with the instruction to store it as `WORKER_KEY` on the worker host, and refresh worker status after deny.
- AC2: The web dashboard shall collect name, `repoUrl`, and optional `branch` in the project creation form (`repoUrl` required in the UI) and shall show `repoUrl` and `branch` on the project detail view.
- AC3: The project detail view shall offer a Prepare control selecting an approved worker, list that project's assignments with status/`headSha`/error, and show tracking workspace status with a Pull tracking action calling the workspace pull endpoint.
- AC4: The system shall expose `GET /api/v1/projects/:id/assignments` for maintainers returning assignments ordered by creation with worker name and status joined, responding 404 for an unknown project.
- AC5: When `WORKER_CAPABILITIES` is unset, the worker shall probe `opencode`, `agy`, and `cursor` CLIs at startup through the adapter registry (respecting `*_BIN` env), advertise only detected adapters, and log the detected set before subscribing.
- AC6: When `WORKER_CAPABILITIES` is set, the worker shall advertise exactly the configured adapters without probing, and when no adapter is detected the worker shall log an error and claim no dispatches.
- AC7: The system shall provide `npm run smoke` running `scripts/smoke-first-task.mjs` against a temporary local git origin with a stub custom adapter, asserting assignment ready, dispatch success, delivery branch on origin, and tracking HEAD equal to the delivery sha.
- AC8: When `SMOKE_REAL_CLI` names `opencode`, `agy`, or `cursor`, the smoke script shall preflight that CLI with `--version` and exit 2 with install/auth instructions when absent, otherwise run the same first-task flow with the real CLI adapter.
- AC9: The CI test job shall run `npm run smoke` after `npm test` so the packaged first-task flow is verified on every pull request.
- AC10: The README shall document the first functional run end to end: per-host prerequisites, install steps for orchestrator and worker hosts using the systemd units and env examples, and the UI walkthrough from worker approval to a delivered first task.
- AC11: The README shall include a troubleshooting table mapping first-run symptoms (awaiting approval, assignment git failure, missing adapter, missing SDW skills, queued-not-ready) to their checks and fixes using placeholder tokens only.
- AC12: The delivered change shall update `PRODUCT.PRD.md` first for MVP scope, then `AGENTS.md` and `README.md` conventions for pairing UI, provisioning UI, capability detection, smoke, and CI per `AGENTS.md` §9.
- AC13: The system shall deliver committed tests covering dashboard pairing/project/prepare controls, the assignments endpoint, capability auto-detection with explicit-env override and none-detected claiming nothing, and a subprocess run of the smoke script, with the pre-existing suite passing.

## Notes

- Pairing UI uses the existing approve/deny APIs; the issued key is returned once by approve and shown once — never stored server-side beyond its hash, never re-rendered on refresh, and the worker list keeps showing status only.
- Assignments endpoint shape: rows of `worker_projects` joined with worker `name`/`status`, ordered by `createdAt`, for the dashboard Prepare panel (the worker-authed pull endpoint from 00007 now has a maintainer counterpart).
- Capability probing must be injectable for tests (a `WorkerDaemon` option, mirroring `runnerFactory`); production probing reuses each adapter's `checkAvailable()` so `*_BIN` overrides apply. `custom` is never auto-detected (it needs an operator template/bin).
- Smoke script (stdlib only, run after build): in-process orchestrator server on an ephemeral port + real `WorkerDaemon` + real git against a tmp origin repo; default stub adapter is a tiny shell script committed by the fixture that writes `smoke.txt`. Stages print `[smoke] <stage> ok` and finish with `SMOKE OK`; any failed assertion exits nonzero naming the stage; tmp dir removed unless `SMOKE_KEEP=1`. `npm run smoke` = build + script.
- Runbook install shape: full repo checkout at `/opt/orchestrator` on both hosts (`npm ci`, `npm run build`), `orchestrator` system user, env files copied from `systemd/*.env.example` (completed: workspace/capabilities notes), `systemctl daemon-reload` + enable/start; worker host additionally needs the chosen agent CLI installed and authenticated as the service user plus worker-local SSH deploy key trusted by the origin, orchestrator host needs a fetch-capable key for the tracking clone.
- Sibling specs: 00003 owns the dashboard surface, 00004 owns systemd deployment, 00002 owns worker startup/capabilities, 00007 owns provisioning/delivery/tracking semantics this spec exposes and verifies.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Host-mutating install script (users, systemd enablement) | Runbook only; first install stays operator-reviewed |
| Credential/key provisioning on either host | Operator setup (SSH deploy keys, provider CLI auth); docs only |
| Merging delivery branches or auto-PR | Still deferred; tracking pull only (00007) |
| MCP/TUI clients | v0.0.2 / roadmap |
| Auto-detection of the `custom` adapter | Needs operator bin/template; explicit env stays required |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Capability discovery | Auto-detect when env unset; explicit env overrides verbatim | First-run honesty: never advertise a missing CLI | Yes |
| Smoke in CI | `npm run smoke` (stub mode) runs in the CI test job | Packaged flow verified per PR | Yes |
| UI `repoUrl` | Required in the create form (API stays optional) | UI-created projects must be preparable | Yes |
| Install delivery | README runbook, no host-mutating script | Safety and reviewability on real hosts | Yes |
| No legacy paths | Deleted outright per `AGENTS.md` §5 | New project, best current design | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | Run validate_spec.cjs in authoring mode |
| Gap evidence | Each AC traces to a verified absence in the current tree | Code/UI inspection recorded in Description |
| Maintainer approval | Defaults above confirmed or amended | Move to `ready-to-implement` by maintainer only |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Worker startup log `worker_capabilities_detected {capabilities}` (or `worker_no_adapters_detected` error) before `worker_subscribed`.
- Smoke stages `[smoke] <stage> ok` … `SMOKE OK`; failures name the stage and exit nonzero (`SMOKE_REAL_CLI` absent binary exits 2).

### Negative & Failing Test Scenarios

- Approved key is visible in the approve response render only — reloading the dashboard does not show it again.
- Worker with no detected adapters subscribes but claims nothing even while a matching dispatch is queued.
- `SMOKE_REAL_CLI=opencode` on a host without `opencode` exits 2 with install/auth instructions and creates no dispatch.
- Prepare from the UI for a project whose worker assignment fails git clone shows `failed` with the git error in the assignments list (no silent queueing).
