---
id: "11"
slug: 00013-us-11-constitution-ledger-reassign-0000
title: "Constitution ledger: reassign 00007/00008 areas and refresh synthesized prose"
source: github
sourceIssue: 11
sourceRepo: jpolvora/orchestrator
sourceUrl: https://github.com/jpolvora/orchestrator/issues/11
type: task
status: ready-to-implement
specDate: 2026-12-13
---
# Specification — Constitution ledger: reassign 00007/00008 areas and refresh synthesized prose

## Description

Retro candidate CONSUMER-002 from the 00008 retro (constitution fold cleanup).

**Observed:** The mechanically generated constitution (`.sdw/specs/constitution.md`) assigns spec 00007 to area `sdw-security-checks` and spec 00008 to `packaging` (keyword inference over long titles — see upstream issue filed alongside). Current-state areas therefore misdescribe delivered work.

**Expected:** Reassign via the ledger `Area` column (00007 → `worker-agents` with refreshed agent prose and `synthesized-through: 7`; 00008 → its correct coarse area), then verify `sdw-project check` is clean.

**Evidence:** constitution.md ledger rows 7-8 and area sections at lines 43+; retro candidates validated 2026-12-13.


### Design Intent

Establish deterministic architectural standards, test criteria, and automated verification boundaries for Constitution ledger: reassign 00007/00008 areas and refresh synthesized prose.

### Prior Work Sweep

Reviewed existing workspace implementations and tracker references prior to specification formulation.

## Acceptance Criteria

- AC1: The constitution ledger shall assign spec 00007 to area `worker-agents` and spec 00008 to area `web-dashboard`.
- AC2: The `worker-agents` current-state prose shall describe delivered worker project provisioning from spec 00007 as today's truth and shall record `synthesized-through: 7`.
- AC3: The `web-dashboard` current-state prose shall describe the completed maintainer flow delivered by spec 00008 as today's truth and shall record `synthesized-through: 8`.
- AC4: The constitution shall contain no area sections for areas with no assigned implemented specs (`sdw-security-checks` and `packaging` removed), and its header area count and project summary shall match the areas actually present.
- AC5: When `sdw_project.cjs check` runs after the reassignment, the system shall report no stale-prose or orphan diagnostics.
- AC6: The implemented-specs ledger rows for specs 00001 through 00006 shall keep their existing area assignments unchanged.

## Invariants & Edge Cases

- Producers: `sdw-project` `update`/`bootstrap` regenerate the managed constitution sections from ledger assignments; the host agent edits the ledger `Area` cells and the agent-state prose blocks in `.sdw/specs/constitution.md`.
- Consumers: `sdw-project check` (stale-prose and orphan diagnostics) and future executions that read the constitution as current-state product truth.
- Ordering keys: ledger order is registry order; each area's `synthesized-through` marker must equal the highest ledger order folded into that area (`7` for `worker-agents`, `8` for `web-dashboard`).
- Legacy data: the current misassignments (00007 → `sdw-security-checks`, 00008 → `packaging`) are replaced by this change; no specification files are modified.
- Multi-attempt and failure-after-success sequences: n/a because constitution regeneration is idempotent; re-running `update` with an unchanged ledger writes nothing and reports `skipped: unchanged`.

## Notes

- Imported from github as item #11.
- All helper scripts and tooling anchors must use Node.js CommonJS (.cjs) using standard library modules only.
- Adhere strictly to the 3-Tier skill authoring standard and EARS acceptance criteria conventions.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Unrelated architecture refactoring | Scope is strictly bounded to the requirements of 00013-us-11-constitution-ledger-reassign-0000 |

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
