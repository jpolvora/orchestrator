---
id: null
slug: 00003-web-dashboard-v0-0-1-projects-list-creat
title: "Web dashboard v0.0.1: projects list create, backlog CRUD with spec markdown preview, dispatch button, run view with live WS log tail and evidence summary and retry"
source: local
type: feature
status: implemented
specDate: 2026-12-09
---
# Specification — Web Dashboard v0.0.1

## Description

Minimal SPA served by orchestrator. Dashboard with projects, workers plus per-worker slot usage and queued backlog, recent runs. Project detail with backlog CRUD plus spec markdown preview plus dispatch action. Run view with live WS log tail plus evidence summary plus retry and cancel actions.

### Design Intent

Give maintainer full loop without CLI: create task, dispatch, watch logs, confirm evidence. Keep UI thin; logic stays in core API (00001).

## Acceptance Criteria

- AC1: The system shall list projects with worker online count plus recent runs on the dashboard.
- AC2: When a maintainer creates a project, the system shall show it in the project list without reload.
- AC3: The system shall support backlog task create, edit, delete with spec markdown preview.
- AC4: When a maintainer dispatches a task, the system shall call dispatch endpoint then navigate to run view.
- AC5: While a run is active, the system shall append `run:log` WS chunks to the log tail in order.
- AC6: When a run finishes, the system shall render evidence summary with filesChanged plus exitCode.
- AC7: Where a run failed, the system shall offer retry creating a new dispatch for the same task.
- AC8: The system shall display each worker's total, busy, and available slots plus the queued dispatch count on the dashboard.
- AC9: When a maintainer cancels a queued or running dispatch, the system shall call the cancel endpoint plus render the `cancelled` state without reload.

## Notes

- Vite + TS SPA, served as static files from orchestrator, session cookie auth.
- Pages: `/`, `/projects/:id`, `/runs/:id`; slot usage comes from the worker list, queue count from the dispatch list, and cancel calls `POST /api/v1/dispatches/:id/cancel`.
- Sibling: 00001 API contract defines all payloads; 00005 defines handoff/follow-up payloads; no direct DB access from web.

## Out of Scope

| Feature | Reason |
|---------|--------|
| TUI client | Roadmap only per `PRODUCT.PRD.md` §3 |
| Rich markdown editing | Plain textarea plus preview sufficient |
| Multi-user roles | Single maintainer login in v0.0.1 |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Served statically | Orchestrator serves `web/dist` | Zero extra process on homelab | Yes |
| Live updates via WS | Fallback to 5s polling | Works when WS blocked | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter plus EARS ACs valid | Run validate_spec.cjs in authoring mode |
| Auth gate | Unauthenticated visit redirects to login | Browser smoke test |
| Dispatch flow | Create task, dispatch, see run view | Manual E2E on dev box |
| Slots + cancel | Worker slots and queue count visible; cancel updates queued/running state | Browser smoke against stub core |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Frontend logs WS reconnect count to console.
- Run view shows event latency indicator.

### Negative & Failing Test Scenarios

- Dispatch with empty spec markdown gets blocked client-side with message.
- Cancel on a terminal run is not offered; a failed cancel call surfaces the server error.
- WS disconnect shows reconnect banner instead of frozen logs.
