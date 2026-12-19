---
id: "00005"
slug: "00005-development-workflow"
title: "development-workflow reverse specification"
source: "local"
status: "draft"
specDate: "2026-12-19"
type: "feature"
---
# development-workflow reverse specification

The repository develops itself through SDW: specifications live in `.sdw/specs/` (features, `bugfix` defect specs, and imported tracker issues carrying provider coordinates so the delivered PR closes the source issue), validate before approval, and reach `ready-to-implement` only by explicit maintainer order. CI validates every spec, runs `sdw-doctor` and `sdw-config check` (with `GH_TOKEN` so canonical model, schema, sandbox, and SCM checks run on every pull request), then build and tests; a separate agentic code-review job blocks merge while any review thread is unresolved. `.sdw/config.json` enables automatic retrospectives (`retro.enabled` with `followUp: record`), and its schema is kept in sync with the canonical SDW reference in the same delivery that changes configuration. The Product Constitution (this document) is maintained from implemented specs alone through a ledger whose `Area` column assigns each spec to its coarse area; area prose is refreshed by supersession (with `synthesized-through` markers recording the highest folded order per area) as specs fold in, keeping this document the current-state reading surface.

Goal: The repository develops itself through SDW: specifications live in `.sdw/specs/` (features, `bugfix` defect specs, and imported tracker issues carrying provider coordinates so the delivered PR closes the source issue), validate before approval, and reach `ready-to-implement` only by explicit maintainer order. CI validates every spec, runs `sdw-doctor` and `sdw-config check` (with `GH_TOKEN` so canonical model, schema, sandbox, and SCM checks run on every pull request), then build and tests; a separate agentic code-review job blocks merge while any review thread is unresolved. `.sdw/config.json` enables automatic retrospectives (`retro.enabled` with `followUp: record`), and its schema is kept in sync with the canonical SDW reference in the same delivery that changes configuration. The Product Constitution (this document) is maintained from implemented specs alone through a ledger whose `Area` column assigns each spec to its coarse area; area prose is refreshed by supersession (with `synthesized-through` markers recording the highest folded order per area) as specs fold in, keeping this document the current-state reading surface.

Why: The Product Constitution records the current behavior of development-workflow.

User-visible change: The repository develops itself through SDW: specifications live in `.sdw/specs/` (features, `bugfix` defect specs, and imported tracker issues carrying provider coordinates so the delivered PR closes the source issue), validate before approval, and reach `ready-to-implement` only by explicit maintainer order. CI validates every spec, runs `sdw-doctor` and `sdw-config check` (with `GH_TOKEN` so canonical model, schema, sandbox, and SCM checks run on every pull request), then build and tests; a separate agentic code-review job blocks merge while any review thread is unresolved. `.sdw/config.json` enables automatic retrospectives (`retro.enabled` with `followUp: record`), and its schema is kept in sync with the canonical SDW reference in the same delivery that changes configuration. The Product Constitution (this document) is maintained from implemented specs alone through a ledger whose `Area` column assigns each spec to its coarse area; area prose is refreshed by supersession (with `synthesized-through` markers recording the highest folded order per area) as specs fold in, keeping this document the current-state reading surface.

Scope: Current-state behavior recorded in the Product Constitution for development-workflow.

Out of scope: Superseded behavior, history, and implementation details not recorded in the Product Constitution.

Human-owned decisions: The Product Constitution for development-workflow is the current-state source of truth.

## Implementation Plan

Provenance: experimentally generated from the Product Constitution.

### Design Intent

Establish a self-contained current-state specification for development-workflow that a builder can use without the original material.

### Steps

1. Preserve the current-state behavior recorded in this specification as the acceptance target for a builder.
   Done when: the delivered behavior matches the current-state description and acceptance criteria.
2. Have a builder produce the recorded behavior as a separate deliverable, keeping this specification's acceptance criteria satisfied.
   Done when: the acceptance criteria and negative scenarios pass.
3. Keep the generated specification authoring-valid through validation.
   Done when: `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>` reports PASS.

Exact files and symbols:
- `.github/workflows/ci.yml`
- `.github/workflows/agentic-code-review.yml`
- `.github/agentic-code-reviewers-prompt.md`
- `.github/AUTOMATION.md`
- `.sdw/config.json`
- `.sdw/config.schema.json`
- `.sdw/specs/constitution.md`
- `.sdw/specs/`
- `AGENTS.md`
- `README.md`

### Requirements

- Run the SDW workspace configuration check in CI for pull requests and pushes to the long-lived branches, exposing `GH_TOKEN` to the step.
- Keep `.sdw/config.schema.json` aligned with the shipped SDW reference schema, with retired retro candidate keys absent.
- Enable retrospectives with follow-up policy record.
- Document the CI configuration gate and the bugfix and tracker-import conventions in `AGENTS.md`, `README.md`, and `.github/README.md`.
- Keep the Product Constitution as the current-state reading surface, maintained from implemented specs through the ledger Area column and `synthesized-through` markers.
- Enforce gitflow: work branches from develop, pull requests into develop, and promotion-only pull requests into master.
- Run spec validation, `sdw-doctor`, `sdw-config check`, build, tests, and smoke in CI.
- Block merge in the agentic review workflow while any review thread is unresolved.

### Acceptance criteria

- When a pull request targets develop, master, or main, the CI test job shall run the workspace configuration check with `GH_TOKEN`.
- If `.sdw/config.json` declares a non-current model absent from the resolved catalog, then `sdw-config check` shall exit non-zero naming the role and offending model.
- The repository configuration shall omit `retro.candidateMode`, `retro.candidateModel`, and `retro.candidateEffort`, and shall enable retrospectives with follow-up record.
- When `sdw-config check` runs against the repository root, the command shall exit 0.
- The documentation shall state the configuration gate in the CI sections and the bugfix and import conventions in the agent instructions.
- When the constitution is checked, the ledger shall list every implemented specification exactly once and each area marker shall be at least the highest folded order for that area.
- When a pull request into master comes from a branch other than a release or hotfix branch, the gitflow guard shall fail.
- While any review thread is unresolved, the review job shall fail and block merge.

### Architecture & stack

- Keep the `.sdw/` workspace layout, the `` registry, `.sdw/config.schema.json`, and the constitution bundle as the binding workspace contract.
- Keep the CI gates as the binding delivery contract: spec validation, `sdw-doctor`, `sdw-config check` with `GH_TOKEN`, build, tests, smoke, and agentic review with unresolved-thread blocking.
- Keep gitflow as the binding branching model: work branches from develop, promotion-only pull requests into master, and merge commits only.
- Treat GitHub Actions, the agentic-code-reviewers tooling, and the Node-based SDW skill scripts as the current replaceable stack.
- Treat the vendored `.agents/skills/` tree as deployment artifacts updated from upstream and never hand-edited.

### Business rules

- No code without an explicit implement order, and only the maintainer moves a specification to ready-to-implement.
- Never commit or push directly on develop or master; work happens on a lane branch and lands through a pull request.
- Merge commits only, with release and hotfix merges back-merged into develop.
- Documentation is part of the product: update `AGENTS.md` and `README.md` in the same delivery whenever behavior changes.
- The ledger Area column is the persistent assignment register; editing it reassigns a specification on the next update.
- Retrospectives record follow-ups instead of queueing draft specifications.
- Imported tracker issues keep their provider coordinates so the delivered pull request closes the source issue.
- The constitution supersedes specifications for reading; specifications stay immutable history.

### Features / behavior

- CI validation of every `.sdw/specs/0*.md`, `sdw-doctor`, the workspace configuration check, build, tests, and smoke.
- Agentic code review with the Custom policy prompt, published threads, and merge blocked while threads are unresolved.
- Gitflow guard enforcement for promotion pull requests into master.
- Retrospectives producing a friction report and improvement candidates.
- Product Constitution maintenance: fold implemented specs, ledger assignment, `synthesized-through` markers, drift checks, and experimental reverse-spec generation.
- Skills update flow from the upstream SDW project through the Skills CLI.

### Data & state

- Workspace configuration `.sdw/config.json` plus `.sdw/config.schema.json` (the shipped schema reference is canonical for defaults).
- Specification registry `.sdw/specs/` with status, source, spec date, and validation per specification.
- Constitution router `.sdw/specs/constitution.md`, the `constitution/` areas directory, and the reverse-specs output under `constitution/reverse-specs`.
- Run state under `.sdw/state/` (JSON state, batch plans, retrospective artifacts).
- `skills-lock.json` pins the installed upstream skills per skill.
- Branch protection on develop and master: required test and review checks, conversation resolution, and the gitflow guard on master.

### Configuration

- `GH_TOKEN` is exposed to the configuration check step from the GitHub token.
- The `retro` block sets enabled true with follow-up record.
- The `constitution` block enables the constitution with its file, areas directory, and 300-line split threshold.
- The branching block selects gitflow with develop as work and integration branch.
- `ORCH_CODE_REVIEW_ENGINE`, `ORCH_CODE_REVIEW_MODEL`, `ORCH_CODE_REVIEW_VARIANT`, and `ORCH_CODE_REVIEW_MAX_ROUNDS` repository variables configure the reviewer.
- `OPENCODE_API_KEY` and `CURSOR_API_KEY` secrets gate the review engine, with a fork-safe skip when missing.
- Environment and workspace configuration are read per invocation; CI has no persistent state between jobs.

### Interfaces

- `node.agents/skills/sdw-config/scripts/sdw_config.cjs check`.
- `node.agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check`.
- `node.agents/skills/sdw-project/scripts/sdw_project.cjs check`.
- `node.agents/skills/sdw-spec/scripts/validate_spec.cjs`.
- `npm run build`, `npm test`, and `npm run smoke`.
- CI jobs `gitflow-guard`, `test`, and `review` as required status checks on the protected branches.
- Gitflow branches `develop` and `master`, with release and hotfix promotion lanes.
- `sdw-config check` exits 0 on success and non-zero on any failure.

### Constraints

- Vendored skills under `.agents/skills/` are immutable deployment artifacts; raise fixes upstream instead of hand-editing them.
- Node.js 26 LTS is pinned by `package.json` engines and `.nvmrc`; the upstream SDW minimum is older.
- No direct commits to develop or master; merge commits only; branch protection is enforced by GitHub.
- LAN and homelab scope only; no SaaS, multi-tenant, or billing concerns.
- The Skills CLI owns installation and update of `.agents/skills/`.
- Specifications are immutable history; the constitution is the reading surface, and reverse-specs are experimental and never run by a delivery hook.
- CI must stay green: test and review are required checks.

### Vocabulary

- SDW.
- Specification.
- Registry.
- Constitution.
- Area.
- Ledger.
- `synthesized-through`.
- Fold.
- Agent-state block.
- Drift and warning.
- Reverse-spec.
- Gitflow lanes: develop, master, release, hotfix.
- Maintainer.
- Retrospective.

### Target files

- `.github/workflows/ci.yml`
- `.github/workflows/agentic-code-review.yml`
- `.github/agentic-code-reviewers-prompt.md`
- `.github/AUTOMATION.md`
- `.sdw/config.json`
- `.sdw/config.schema.json`
- `.sdw/specs/constitution.md`
- `.sdw/specs/`
- `AGENTS.md`
- `README.md`

### Acceptance Criteria

- AC1: The development-workflow system shall run the SDW workspace configuration check in CI for pull requests and pushes to the long-lived branches, exposing `GH_TOKEN` to the step.
- AC2: The development-workflow system shall keep `.sdw/config.schema.json` aligned with the shipped SDW reference schema, with retired retro candidate keys absent.
- AC3: The development-workflow system shall enable retrospectives with follow-up policy record.
- AC4: The development-workflow system shall document the CI configuration gate and the bugfix and tracker-import conventions in `AGENTS.md`, `README.md`, and `.github/README.md`.
- AC5: The development-workflow system shall keep the Product Constitution as the current-state reading surface, maintained from implemented specs through the ledger Area column and `synthesized-through` markers.
- AC6: The development-workflow system shall enforce gitflow: work branches from develop, pull requests into develop, and promotion-only pull requests into master.
- AC7: The development-workflow system shall run spec validation, `sdw-doctor`, `sdw-config check`, build, tests, and smoke in CI.
- AC8: The development-workflow system shall block merge in the agentic review workflow while any review thread is unresolved.
- AC9: When a pull request targets develop, master, or main, the CI test job shall run the workspace configuration check with `GH_TOKEN`.
- AC10: The development-workflow system shall if `.sdw/config.json` declares a non-current model absent from the resolved catalog, then `sdw-config check` shall exit non-zero naming the role and offending model.
- AC11: The repository configuration shall omit `retro.candidateMode`, `retro.candidateModel`, and `retro.candidateEffort`, and shall enable retrospectives with follow-up record.
- AC12: When `sdw-config check` runs against the repository root, the command shall exit 0.
- AC13: The documentation shall state the configuration gate in the CI sections and the bugfix and import conventions in the agent instructions.
- AC14: When the constitution is checked, the ledger shall list every implemented specification exactly once and each area marker shall be at least the highest folded order for that area.
- AC15: When a pull request into master comes from a branch other than a release or hotfix branch, the gitflow guard shall fail.
- AC16: While any review thread is unresolved, the review job shall fail and block merge.
- AC17: The development-workflow system shall no code without an explicit implement order, and only the maintainer moves a specification to ready-to-implement.
- AC18: The development-workflow system shall never commit or push directly on develop or master; work happens on a lane branch and lands through a pull request.
- AC19: The development-workflow system shall merge commits only, with release and hotfix merges back-merged into develop.
- AC20: The development-workflow system shall documentation is part of the product: update `AGENTS.md` and `README.md` in the same delivery whenever behavior changes.
- AC21: The development-workflow system shall the ledger Area column is the persistent assignment register; editing it reassigns a specification on the next update.
- AC22: The development-workflow system shall retrospectives record follow-ups instead of queueing draft specifications.
- AC23: The development-workflow system shall imported tracker issues keep their provider coordinates so the delivered pull request closes the source issue.
- AC24: The development-workflow system shall the constitution supersedes specifications for reading; specifications stay immutable history.
- AC25: The development-workflow system shall cI validation of every `.sdw/specs/0*.md`, `sdw-doctor`, the workspace configuration check, build, tests, and smoke.
- AC26: The development-workflow system shall agentic code review with the Custom policy prompt, published threads, and merge blocked while threads are unresolved.
- AC27: The development-workflow system shall gitflow guard enforcement for promotion pull requests into master.
- AC28: The development-workflow system shall retrospectives producing a friction report and improvement candidates.
- AC29: The development-workflow system shall product Constitution maintenance: fold implemented specs, ledger assignment, `synthesized-through` markers, drift checks, and experimental reverse-spec generation.
- AC30: The development-workflow system shall skills update flow from the upstream SDW project through the Skills CLI.
- AC31: The development-workflow system shall workspace configuration `.sdw/config.json` plus `.sdw/config.schema.json` (the shipped schema reference is canonical for defaults).
- AC32: The development-workflow system shall specification registry `.sdw/specs/` with status, source, spec date, and validation per specification.
- AC33: The development-workflow system shall constitution router `.sdw/specs/constitution.md`, the `constitution/` areas directory, and the reverse-specs output under `constitution/reverse-specs`.
- AC34: The development-workflow system shall run state under `.sdw/state/` (JSON state, batch plans, retrospective artifacts).
- AC35: The development-workflow system shall `skills-lock.json` pins the installed upstream skills per skill.
- AC36: The development-workflow system shall branch protection on develop and master: required test and review checks, conversation resolution, and the gitflow guard on master.
- AC37: The development-workflow system shall `GH_TOKEN` is exposed to the configuration check step from the GitHub token.
- AC38: The development-workflow system shall the `retro` block sets enabled true with follow-up record.
- AC39: The development-workflow system shall the `constitution` block enables the constitution with its file, areas directory, and 300-line split threshold.
- AC40: The development-workflow system shall the branching block selects gitflow with develop as work and integration branch.
- AC41: The development-workflow system shall `ORCH_CODE_REVIEW_ENGINE`, `ORCH_CODE_REVIEW_MODEL`, `ORCH_CODE_REVIEW_VARIANT`, and `ORCH_CODE_REVIEW_MAX_ROUNDS` repository variables configure the reviewer.
- AC42: The development-workflow system shall `OPENCODE_API_KEY` and `CURSOR_API_KEY` secrets gate the review engine, with a fork-safe skip when missing.
- AC43: The development-workflow system shall environment and workspace configuration are read per invocation; CI has no persistent state between jobs.
- AC44: The development-workflow system shall `node.agents/skills/sdw-config/scripts/sdw_config.cjs check`.
- AC45: The development-workflow system shall `node.agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check`.
- AC46: The development-workflow system shall `node.agents/skills/sdw-project/scripts/sdw_project.cjs check`.
- AC47: The development-workflow system shall `node.agents/skills/sdw-spec/scripts/validate_spec.cjs`.
- AC48: The development-workflow system shall `npm run build`, `npm test`, and `npm run smoke`.
- AC49: The development-workflow system shall cI jobs `gitflow-guard`, `test`, and `review` as required status checks on the protected branches.
- AC50: The development-workflow system shall gitflow branches `develop` and `master`, with release and hotfix promotion lanes.
- AC51: The development-workflow system shall `sdw-config check` exits 0 on success and non-zero on any failure.
- AC52: The development-workflow system shall vendored skills under `.agents/skills/` are immutable deployment artifacts; raise fixes upstream instead of hand-editing them.
- AC53: The development-workflow system shall node.js 26 LTS is pinned by `package.json` engines and `.nvmrc`; the upstream SDW minimum is older.
- AC54: The development-workflow system shall no direct commits to develop or master; merge commits only; branch protection is enforced by GitHub.
- AC55: The development-workflow system shall lAN and homelab scope only; no SaaS, multi-tenant, or billing concerns.
- AC56: The development-workflow system shall the Skills CLI owns installation and update of `.agents/skills/`.
- AC57: The development-workflow system shall specifications are immutable history; the constitution is the reading surface, and reverse-specs are experimental and never run by a delivery hook.
- AC58: The development-workflow system shall cI must stay green: test and review are required checks.
- AC59: The development-workflow system shall sDW.
- AC60: The development-workflow system shall specification.
- AC61: The development-workflow system shall registry.
- AC62: The development-workflow system shall constitution.
- AC63: The development-workflow system shall area.
- AC64: The development-workflow system shall ledger.
- AC65: The development-workflow system shall `synthesized-through`.
- AC66: The development-workflow system shall fold.
- AC67: The development-workflow system shall agent-state block.
- AC68: The development-workflow system shall drift and warning.
- AC69: The development-workflow system shall reverse-spec.
- AC70: The development-workflow system shall gitflow lanes: develop, master, release, hotfix.
- AC71: The development-workflow system shall maintainer.
- AC72: The development-workflow system shall retrospective.
- AC73: The development-workflow system shall keep the `.sdw/` workspace layout, the `` registry, `.sdw/config.schema.json`, and the constitution bundle as the binding workspace contract.
- AC74: The development-workflow system shall keep the CI gates as the binding delivery contract: spec validation, `sdw-doctor`, `sdw-config check` with `GH_TOKEN`, build, tests, smoke, and agentic review with unresolved-thread blocking.
- AC75: The development-workflow system shall keep gitflow as the binding branching model: work branches from develop, promotion-only pull requests into master, and merge commits only.
- AC76: The development-workflow system shall treat GitHub Actions, the agentic-code-reviewers tooling, and the Node-based SDW skill scripts as the current replaceable stack.
- AC77: The development-workflow system shall treat the vendored `.agents/skills/` tree as deployment artifacts updated from upstream and never hand-edited.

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
