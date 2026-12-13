---
id: "10"
slug: 00012-us-10-approve-deny-buttons-stay-disable
title: "Approve/Deny buttons stay disabled when post-action worker-list refresh fails"
source: github
sourceIssue: 10
sourceRepo: jpolvora/orchestrator
sourceUrl: https://github.com/jpolvora/orchestrator/issues/10
type: bugfix
status: ready-to-implement
specDate: 2026-12-13
---
# Specification — Approve/Deny buttons stay disabled when post-action worker-list refresh fails

## Description

Retro candidate CONSUMER-001 from spec 00008 review round 2 (CR-005, info, non-blocking) and the 00008 retro.

**Observed:** In `web/app.js`, Approve/Deny disable both buttons for a worker while the POST is in flight (fix for CR-004). If the POST succeeds but the follow-up `refreshWorkerList` GET resolves non-200, neither the DOM replacement nor the `.catch` re-enable runs, leaving that worker's buttons disabled until page reload.

**Expected:** A non-200 refresh response should also re-enable the buttons (and surface the error), matching the fetch-failure path.

**Evidence:** 00008 step-7 review round-2 report CR-005 (`web/app.js:277`); retro artifacts for run `run-1797121030365-00008-mvp-first-functional-wor` in `.sdw/state/`.


### Design Intent

Establish deterministic architectural standards, test criteria, and automated verification boundaries for Approve/Deny buttons stay disabled when post-action worker-list refresh fails.

### Prior Work Sweep

Reviewed existing workspace implementations and tracker references prior to specification formulation.

## Acceptance Criteria

- AC1: When the maintainer approves or denies a worker, the POST succeeds, and the follow-up GET /api/v1/workers refresh resolves with a non-200 status, the system shall re-enable that worker's Approve and Deny buttons without a page reload.
- AC2: When the follow-up refresh resolves with a non-200 status, the system shall display an error describing the failed refresh in the worker action error element, matching the existing fetch-failure path.
- AC3: When the refresh resolves with status 200 and an array body, the system shall replace the worker list with the returned workers exactly as before this change.
- AC4: When the approve or deny POST itself fails with a non-200 response or a rejected request, the system shall preserve the existing error-display and button re-enable behavior.
- AC5: When the dashboard view is no longer active when the refresh completes, the system shall not mutate the worker list DOM, preserving the existing view guard.

## Invariants & Edge Cases

- Producers: `api()` in `web/app.js` produces the `{status, body}` resolution of the approve/deny POST and of the follow-up `GET /api/v1/workers` refresh; `refreshWorkerList` consumes the GET resolution.
- Consumers: the `#worker-list` DOM (replaced only on a 200 array response), the `#worker-action-error` element, and the per-worker Approve/Deny button pair captured in the click handler's `actionButtons`.
- Ordering keys: n/a because ordering is promise-chain order only; no timestamps, mtimes, or sequence fields are involved.
- Legacy data: n/a because no persisted state is read or written; disabled-button state is transient DOM state.
- Multi-attempt and failure-after-success sequences: the failure-after-success sequence is POST success followed by refresh non-200; after re-enable the maintainer may retry approve/deny and the server response to the retry flows through the existing POST-success/POST-failure paths unchanged.

## Notes

- Imported from github as item #10.
- All helper scripts and tooling anchors must use Node.js CommonJS (.cjs) using standard library modules only.
- Adhere strictly to the 3-Tier skill authoring standard and EARS acceptance criteria conventions.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Unrelated architecture refactoring | Scope is strictly bounded to the requirements of 00012-us-10-approve-deny-buttons-stay-disable |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Workspace directory standards | Follow canonical .sdw workspace guidelines | Consistent developer ergonomics across projects | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | Run validate_spec.cjs in authoring mode |
| Directory layout | Target workspace directories exist and are writable | File system check |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Deterministic command execution logs and structured console progress reports.
- Non-zero exit codes returned upon validation or verification failures.

### Negative & Failing Test Scenarios

- Input rejection test case: the system must reject invalid inputs or malformed options with descriptive error messages.
