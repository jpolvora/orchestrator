---
id: null
slug: 00014-migrate-all-legacy-non-canonical-sdw-spe
title: "Migrate all legacy (non-canonical) .sdw specs to the dual-layer canonical format so CI validation and sdw-doctor no longer need to skip them; each spec gets H1 matching frontmatter title and a single ## Implementation Plan section with goal/why/user-visible change/scope/out of scope/human-owned decisions in area 1 and ordered steps with Done when gates, exact files, EARS ACs, invariants, negative scenarios, and validation commands in area 2."
source: local
type: task
status: draft
specDate: 2026-12-21
---

# Migrate all legacy (non-canonical) .sdw specs to the dual-layer canonical format so CI validation and sdw-doctor no longer need to skip them; each spec gets H1 matching frontmatter title and a single ## Implementation Plan section with goal/why/user-visible change/scope/out of scope/human-owned decisions in area 1 and ordered steps with Done when gates, exact files, EARS ACs, invariants, negative scenarios, and validation commands in area 2.

Goal: Deliver Migrate all legacy (non-canonical) .sdw specs to the dual-layer canonical format so CI validation and sdw-doctor no longer need to skip them; each spec gets H1 matching frontmatter title and a single ## Implementation Plan section with goal/why/user-visible change/scope/out of scope/human-owned decisions in area 1 and ordered steps with Done when gates, exact files, EARS ACs, invariants, negative scenarios, and validation commands in area 2. as described in this specification.
Why: Migrate all legacy (non-canonical) .sdw specs to the dual-layer canonical format so CI validation and sdw-doctor no longer need to skip them; each spec gets H1 matching frontmatter title and a single ## Implementation Plan section with goal/why/user-visible change/scope/out of scope/human-owned decisions in area 1 and ordered steps with Done when gates, exact files, EARS ACs, invariants, negative scenarios, and validation commands in area 2. needs a clear specification that a reviewer can decide on quickly.
User-visible change: Reviewers read the human prose first; implementers follow the Implementation Plan below.
Scope: The work described in ## Description and the Implementation Plan steps below.
Out of scope: Unrelated work outside 00014-migrate-all-legacy-non-canonical-sdw-spe is excluded.
Human-owned decisions: Confirm the scope boundaries and any open questions marked for a human decision below.

## Description

Migrate all legacy (non-canonical) .sdw specs to the dual-layer canonical format so CI validation and sdw-doctor no longer need to skip them; each spec gets H1 matching frontmatter title and a single ## Implementation Plan section with goal/why/user-visible change/scope/out of scope/human-owned decisions in area 1 and ordered steps with Done when gates, exact files, EARS ACs, invariants, negative scenarios, and validation commands in area 2.

### Design Intent

Establish deterministic architectural standards, test criteria, and automated verification boundaries for Migrate all legacy (non-canonical) .sdw specs to the dual-layer canonical format so CI validation and sdw-doctor no longer need to skip them; each spec gets H1 matching frontmatter title and a single ## Implementation Plan section with goal/why/user-visible change/scope/out of scope/human-owned decisions in area 1 and ordered steps with Done when gates, exact files, EARS ACs, invariants, negative scenarios, and validation commands in area 2..

## Implementation Plan

### Steps

1. Author the Area 1 prose and Area 2 brief from the Acceptance sketch below, keeping normative criteria only in Area 2.
   Done when: `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>` passes after refine authoring.
2. Replace the Acceptance sketch with EARS criteria under ## Acceptance Criteria.
   Done when: authoring validation passes with the authored criteria in place.

Exact files and symbols: skills/sdw-spec/scripts/validate_spec.cjs `validate()`, skills/sdw-spec/scripts/spec_creator.cjs `synthesizeCanonicalSpec()`, skills/sdw-spec/references/spec_standard.md section 3.

Invariants & Edge Cases: cover producers, consumers, ordering keys, legacy data, and multi-attempt sequences in the sections below, or state n/a because <reason> where a topic does not apply.
Negative scenarios: cover failing and rejected cases under ## Validation & Observation Notes below.
Validation commands:

- `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>`

## Acceptance sketch

- Migrate all legacy (non-canonical) .sdw specs to the dual-layer canonical format so CI validation and sdw-doctor no longer need to skip them; each spec gets H1 matching frontmatter title and a single ## Implementation Plan section with goal/why/user-visible change/scope/out of scope/human-owned decisions in area 1 and ordered steps with Done when gates, exact files, EARS ACs, invariants, negative scenarios, and validation commands in area 2.

## Acceptance Criteria

## Notes

- All helper scripts and tooling anchors must use Node.js CommonJS (.cjs) using standard library modules only.
- Adhere strictly to the 3-Tier skill authoring standard and EARS acceptance criteria conventions.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Unrelated architecture refactoring | Scope is strictly bounded to the requirements of 00014-migrate-all-legacy-non-canonical-sdw-spe |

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

## Memory Reconciliation

- Consulted: name the memory traps consulted while authoring this specification, or state `n/a because <reason>` when none applies.
- Fixed by this spec: name each consulted trap this specification fixes and will forget at delivery on run evidence, or state `n/a because <reason>` when none applies.
- Not fixed: name each consulted trap this specification does not fix, or state `n/a because <reason>` when none applies.
