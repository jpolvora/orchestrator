# Area — development-workflow
<!-- sdw-constitution:managed area:development-workflow -->
<!-- sdw-constitution:agent-state area:development-workflow -->
<!-- synthesized-through: 12 -->
## Current state

The repository develops itself through SDW: specifications live in `.sdw/specs/` (features, `bugfix` defect specs, and imported tracker issues carrying provider coordinates so the delivered PR closes the source issue), validate before approval, and reach `ready-to-implement` only by explicit maintainer order. CI validates every spec, runs `sdw-doctor` and `sdw-config check` (with `GH_TOKEN` so canonical model, schema, sandbox, and SCM checks run on every pull request), then build and tests; a separate agentic code-review job blocks merge while any review thread is unresolved. `.sdw/config.json` enables automatic retrospectives (`retro.enabled` with `followUp: record`), and its schema is kept in sync with the canonical SDW reference in the same delivery that changes configuration. The Product Constitution (this document) is maintained from implemented specs alone through a ledger whose `Area` column assigns each spec to its coarse area; area prose is refreshed by supersession (with `synthesized-through` markers recording the highest folded order per area) as specs fold in, keeping this document the current-state reading surface.

## Requirements

- Run the SDW workspace configuration check in CI for pull requests and pushes to the long-lived branches, exposing `GH_TOKEN` to the step.
- Keep `.sdw/config.schema.json` aligned with the shipped SDW reference schema, with retired retro candidate keys absent.
- Enable retrospectives with follow-up policy record.
- Document the CI configuration gate and the bugfix and tracker-import conventions in `AGENTS.md`, `README.md`, and `.github/README.md`.
- Keep the Product Constitution as the current-state reading surface, maintained from implemented specs through the ledger Area column and `synthesized-through` markers.
- Enforce gitflow: work branches from develop, pull requests into develop, and promotion-only pull requests into master.
- Run spec validation, `sdw-doctor`, `sdw-config check`, build, tests, and smoke in CI.
- Block merge in the agentic review workflow while any review thread is unresolved.

## Acceptance criteria

- When a pull request targets develop, master, or main, the CI test job shall run the workspace configuration check with `GH_TOKEN`.
- If `.sdw/config.json` declares a non-current model absent from the resolved catalog, then `sdw-config check` shall exit non-zero naming the role and offending model.
- The repository configuration shall omit `retro.candidateMode`, `retro.candidateModel`, and `retro.candidateEffort`, and shall enable retrospectives with follow-up record.
- When `sdw-config check` runs against the repository root, the command shall exit 0.
- The documentation shall state the configuration gate in the CI sections and the bugfix and import conventions in the agent instructions.
- When the constitution is checked, the ledger shall list every implemented specification exactly once and each area marker shall be at least the highest folded order for that area.
- When a pull request into master comes from a branch other than a release or hotfix branch, the gitflow guard shall fail.
- While any review thread is unresolved, the review job shall fail and block merge.

## Architecture & stack

- Keep the `.sdw/` workspace layout, the `index.specs.md` registry, `.sdw/config.schema.json`, and the constitution bundle as the binding workspace contract.
- Keep the CI gates as the binding delivery contract: spec validation, `sdw-doctor`, `sdw-config check` with `GH_TOKEN`, build, tests, smoke, and agentic review with unresolved-thread blocking.
- Keep gitflow as the binding branching model: work branches from develop, promotion-only pull requests into master, and merge commits only.
- Treat GitHub Actions, the agentic-code-reviewers tooling, and the Node-based SDW skill scripts as the current replaceable stack.
- Treat the vendored `.agents/skills/` tree as deployment artifacts updated from upstream and never hand-edited.

## Business rules

- No code without an explicit implement order, and only the maintainer moves a specification to ready-to-implement.
- Never commit or push directly on develop or master; work happens on a lane branch and lands through a pull request.
- Merge commits only, with release and hotfix merges back-merged into develop.
- Documentation is part of the product: update `AGENTS.md` and `README.md` in the same delivery whenever behavior changes.
- The ledger Area column is the persistent assignment register; editing it reassigns a specification on the next update.
- Retrospectives record follow-ups instead of queueing draft specifications.
- Imported tracker issues keep their provider coordinates so the delivered pull request closes the source issue.
- The constitution supersedes specifications for reading; specifications stay immutable history.

## Features / behavior

- CI validation of every `.sdw/specs/0*.md`, `sdw-doctor`, the workspace configuration check, build, tests, and smoke.
- Agentic code review with the Custom policy prompt, published threads, and merge blocked while threads are unresolved.
- Gitflow guard enforcement for promotion pull requests into master.
- Retrospectives producing a friction report and improvement candidates.
- Product Constitution maintenance: fold implemented specs, ledger assignment, `synthesized-through` markers, drift checks, and experimental reverse-spec generation.
- Skills update flow from the upstream SDW project through the Skills CLI.

## Data & state

- Workspace configuration `.sdw/config.json` plus `.sdw/config.schema.json` (the shipped schema reference is canonical for defaults).
- Specification registry `.sdw/specs/index.specs.md` with status, source, spec date, and validation per specification.
- Constitution router `.sdw/specs/constitution.md`, the `constitution/` areas directory, and the reverse-specs output under `constitution/reverse-specs`.
- Run state under `.sdw/state/` (JSON state, batch plans, retrospective artifacts).
- `skills-lock.json` pins the installed upstream skills per skill.
- Branch protection on develop and master: required test and review checks, conversation resolution, and the gitflow guard on master.

## Configuration

- `GH_TOKEN` is exposed to the configuration check step from the GitHub token.
- The `retro` block sets enabled true with follow-up record.
- The `constitution` block enables the constitution with its file, areas directory, and 300-line split threshold.
- The branching block selects gitflow with develop as work and integration branch.
- `ORCH_CODE_REVIEW_ENGINE`, `ORCH_CODE_REVIEW_MODEL`, `ORCH_CODE_REVIEW_VARIANT`, and `ORCH_CODE_REVIEW_MAX_ROUNDS` repository variables configure the reviewer.
- `OPENCODE_API_KEY` and `CURSOR_API_KEY` secrets gate the review engine, with a fork-safe skip when missing.
- Environment and workspace configuration are read per invocation; CI has no persistent state between jobs.

## Interfaces

- `node .agents/skills/sdw-config/scripts/sdw_config.cjs check`.
- `node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check`.
- `node .agents/skills/sdw-project/scripts/sdw_project.cjs check`.
- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs`.
- `npm run build`, `npm test`, and `npm run smoke`.
- CI jobs `gitflow-guard`, `test`, and `review` as required status checks on the protected branches.
- Gitflow branches `develop` and `master`, with release and hotfix promotion lanes.
- `sdw-config check` exits 0 on success and non-zero on any failure.

## Constraints

- Vendored skills under `.agents/skills/` are immutable deployment artifacts; raise fixes upstream instead of hand-editing them.
- Node.js 26 LTS is pinned by `package.json` engines and `.nvmrc`; the upstream SDW minimum is older.
- No direct commits to develop or master; merge commits only; branch protection is enforced by GitHub.
- LAN and homelab scope only; no SaaS, multi-tenant, or billing concerns.
- The Skills CLI owns installation and update of `.agents/skills/`.
- Specifications are immutable history; the constitution is the reading surface, and reverse-specs are experimental and never run by a delivery hook.
- CI must stay green: test and review are required checks.

## Vocabulary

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

## Target files

- `.github/workflows/ci.yml`
- `.github/workflows/agentic-code-review.yml`
- `.github/agentic-code-reviewers-prompt.md`
- `.github/AUTOMATION.md`
- `.sdw/config.json`
- `.sdw/config.schema.json`
- `.sdw/specs/constitution.md`
- `.sdw/specs/index.specs.md`
- `AGENTS.md`
- `README.md`
<!-- /sdw-constitution:agent-state -->

## Delivered features

| Prefix | Feature |
|---|---|
| 00006 | Adopt SDW v0.6.0 Configuration and Review-Loop Features |
| 00013 | Constitution ledger: reassign 00007/00008 areas and refresh synthesized prose |
<!-- /sdw-constitution:managed -->
