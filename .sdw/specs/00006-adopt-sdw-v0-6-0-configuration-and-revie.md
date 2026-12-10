---
id: null
slug: 00006-adopt-sdw-v0-6-0-configuration-and-revie
title: "Adopt SDW v0.6.0 Configuration and Review-Loop Features"
source: local
type: feature
status: implemented
specDate: 2026-12-10
---
# Specification — Adopt SDW v0.6.0 Configuration and Review-Loop Features

## Description

The repository vendors SDW v0.6.0 under `.agents/skills/`, but its workspace configuration and CI still reflect the v0.5.6 baseline. The shipped v0.6.0 schema adds `availableModels`, retires the `retro.candidate*` keys, and makes `.sdw/config.schema.json` the single source of configuration defaults. The workspace `sdw-config check` gate — which validates canonical model identifiers, schema defaults, sandbox placement, and SCM CLI readiness — currently runs only on developer machines, never in CI. Retrospectives are disabled, so completed `sdw-run` deliveries produce no friction report or improvement candidates.

This change adopts the v0.6.0 configuration surface in this consumer repository: run the workspace config check in CI, align `.sdw/config.schema.json` with the shipped v0.6.0 reference, remove retired retro keys, opt into automatic retrospectives with recorded follow-ups, and document the bugfix-specification and tracker-import conventions. Vendored skills remain immutable deployment artifacts and are not edited.

### Design Intent

Fail at configuration time rather than at dispatch time: a wrong model ID or schema drift should fail the pull request, not a later run. Keep one source of defaults (the shipped schema) and one source of delivery evidence (the retrospective report). Document the bugfix and import conventions where maintainers and agents plan work, so defects and imported issues stay connected to the specifications and pull requests that close them.

## Acceptance Criteria

- AC1: The CI workflow shall run `node .agents/skills/sdw-config/scripts/sdw_config.cjs check` for pull requests and pushes targeting `master` or `main`.
- AC2: When the CI config check runs, the workflow shall expose `GH_TOKEN` from `${{ github.token }}` to the step.
- AC3: The repository `.sdw/config.schema.json` shall match the SDW v0.6.0 reference at `.agents/skills/sdw-config/references/config.schema.json`.
- AC4: The repository `.sdw/config.json` shall not contain the `retro.candidateMode` key.
- AC5: The repository `.sdw/config.json` shall not contain the `retro.candidateModel` key.
- AC6: The repository `.sdw/config.json` shall not contain the `retro.candidateEffort` key.
- AC7: The repository `.sdw/config.json` shall set `retro.enabled` to `true`.
- AC8: The repository `.sdw/config.json` shall set `retro.followUp` to `record`.
- AC9: When `sdw-config check` executes against the repository root, the command shall exit `0`.
- AC10: The `AGENTS.md` CI section shall state that the workspace configuration check runs as a CI gate.
- AC11: The `README.md` CI/CD section shall state that the workspace configuration check runs as a CI gate.
- AC12: The `.github/README.md` `test` job description shall state that the workspace configuration check runs as a CI gate.
- AC13: The `AGENTS.md` workflow section shall state that defect specifications are created with `sdw-spec new --type bugfix`.
- AC14: The `AGENTS.md` workflow section shall state that imported tracker issues use `sdw-spec import` so the delivered pull request closes the source item.

## Notes

- Reference schema source: `.agents/skills/sdw-config/references/config.schema.json` (shipped with the vendored v0.6.0 skill). Copy it to `.sdw/config.schema.json`; no local schema extensions exist to preserve.
- `sdw-config sync` is expected to add no keys because `.sdw/config.json` already carries every schema-defaulted key; run it after the schema refresh to confirm.
- `verification.buildCommand` and `verification.testCommand` are explicit in `.sdw/config.json`, so the v0.6.0 `null` schema defaults do not disable the build or test gates.
- `retro.followUp: "record"` writes a follow-up report instead of queueing draft specifications through `sdw-batch`, keeping candidate promotion an explicit operator decision.
- Do not edit anything under `.agents/skills/`; those files are vendored deployment artifacts.
- Documentation updates: `AGENTS.md` §3/§4/§7, `README.md` CI/CD notes, and `.github/README.md` job description, per `AGENTS.md` §9.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Changing per-role model assignments or `availableModels` catalogs | The workspace intentionally keeps every role on `current` |
| Editing vendored SDW skills under `.agents/skills/` | Deployment artifacts are immutable in consumer repositories |
| Auto-queueing retrospective candidates as draft specs | `record` keeps promotion a maintainer decision |
| Importing or creating tracker issues | No open issues exist in this repository |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Retrospective follow-up policy | `record` | Writes evidence without appending unapproved specs to a batch queue | y |
| Schema refresh source | Vendored v0.6.0 reference | Single canonical reference shipped with the installed skill | y |
| CI token for SCM checks | `${{ github.token }}` via `GH_TOKEN` | `sdw-config check` verifies `gh` authentication | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00006-adopt-sdw-v0-6-0-configuration-and-revie.md` |
| Reference schema available | Vendored v0.6.0 schema exists and is valid JSON | `node -e "JSON.parse(require('fs').readFileSync('.agents/skills/sdw-config/references/config.schema.json','utf8'))"` |
| CI workflow editable | `.github/workflows/ci.yml` exists and is writable | File system check |
| Documentation targets exist | `AGENTS.md`, `README.md`, and `.github/README.md` exist | File system check |

## Validation & Observation Notes

### Telemetry & Observable Signals

- `sdw-config check` prints one PASS/FAIL line per check and exits `0` on success, non-zero on any failure.
- The CI `test` job logs the workspace configuration check step and fails the job when the command exits non-zero.
- `sdw-config sync` reports either added keys or `No absent defaulted keys; configuration unchanged.`
- The retrospective configuration is visible in `.sdw/config.json` as `retro.enabled: true` and `retro.followUp: "record"`.

### Negative & Failing Test Scenarios

- If `.sdw/config.json` declares a non-`current` model absent from the resolved catalog, then `sdw-config check` shall exit non-zero and name the role and offending model.
- If `.sdw/config.schema.json` is missing or invalid JSON, then `sdw-config check` shall fail with a descriptive finding.
- If the CI config check step runs without `GH_TOKEN` on a provider-authenticated project, then the SCM authentication check shall fail the job.
