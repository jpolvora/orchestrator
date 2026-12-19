---
name: sdw-project
description: Maintain the optional Product Constitution, a current-state rollup whose area bodies are agent-authored and whose bookkeeping, layout, markers, ledger, and drift checks are script-owned.
invocation_names:
  - sdw-project
  - sdw-project init
  - sdw-project update
  - sdw-project bootstrap
  - sdw-project check
  - sdw-project reverse-specs
---
# sdw-project

> When this skill is loaded, output "sdw-project loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Maintains the Product Constitution: a mutable, always-current rollup of the product. The host agent reads each implemented specification as one artifact and writes the area's agent-state block from its own understanding; the script owns only bookkeeping, layout, managed markers, agent-state preservation, the ledger, drift checks, and reverse-specs generation. Specifications stay immutable history; the constitution is the reading surface that supersedes them, and the script never parses a specification body for constitution prose.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before changing project files.

## Configuration

Resolved from `.sdw/config.json` `constitution.*` (see [`sdw-config`](../sdw-config/SKILL.md)): `enabled` (default `false`), `file` (default `{specsDir}/constitution.md`), `areasDir` (default `{fileDir}/constitution`), `splitLines` (default `300`). While `enabled` is not `true`, every subcommand except `init` exits `0` writing nothing; `init` scaffolds a new project and flips only `constitution.enabled` to `true`.

## Steps

1. **Fold one specification after delivery**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs update --spec <slug> [--root <path>] [--json]
   ```

   Records the spec's ledger row and rewrites only its coarse area layout; every existing agent-state block is preserved verbatim, and no prose is derived from the specification body. The script reads only frontmatter metadata (`id`, `title`, `status`, `specDate`), the slug, and area hints (`- Area:`, subsystem directory, skill tokens, keyword families). When the target area carries no agent-state block, the command writes no invented prose and reports `current-state-missing: <area>`. Unknown or non-implemented slug, or a `--spec` with no slug value: exit `1`, write nothing.
   - Done when: the command exits `0`, the ledger row records the spec, and an unauthored target area reports `current-state-missing: <area>`.

2. **Rebuild the complete constitution**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs bootstrap [--force] [--root <path>] [--json]
   ```

   Processes every implemented specification in registry order (`index.specs.md` completed rows; fallback `specDate`, then prefix) and rebuilds the complete constitution layout. Non-force `bootstrap` preserves every existing agent-state block and ledger `Area` assignment, wraps each existing pre-change area body's text verbatim inside a new agent-state block, and prunes superseded area files. `--force` overwrites existing managed files even when identical, discards agent-state prose and ledger assignments, and resets agent-state blocks to empty blocks, reporting `current-state-missing: <area>` until the agent authors them.
   - Done when: the router ledger lists every implemented spec in processing order and pre-change area bodies survive verbatim inside agent-state blocks.

3. **Report drift**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs check [--root <path>] [--strict] [--json]
   ```

   Reports implemented specs missing from the ledger, ledger entries without a specification file, orphan area files, a missing or empty agent-state block as drift (`current-state-missing: <area>`), `stale area prose: <area>` when a `synthesized-through` marker is lower than the highest ledger order folded into that area (a missing marker never flags), and `spec-vs-code discrepancy:` lines for surfaces the constitution itself declares (interfaces, config keys, target files, exit codes) that the delivered code named by the constitution's target files does not confirm; a specification body never originates a check. It also emits `warning:` lines when an area (or the project-level architecture) is missing a reconstructive section (architecture/stack, business rules, features/behavior, data/state, interfaces, configuration, constraints, vocabulary) or carries it placeholder-only, and an advisory `spec-validation: <slug> FAIL` warning for each implemented specification that fails `sdw-spec` authoring validation; warnings do not fail a default check, while `--strict` fails on them. Exit `1` on drift, invalid config, or (`--strict` with) warnings, `0` when clean or disabled.
   - Done when: the exit code reflects the drift state and advisory warnings are reported without gating folding.

4. **Generate experimental reverse-specs from the constitution only**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs reverse-specs [--force] [--root <path>] [--json]
   ```

   Experimental, explicit manual invocation only: no delivery hook ever runs it. Reads only the constitution bundle (the router file plus files its links resolve to inside `constitution.areasDir`, in split or inline mode); it never reads original specification files, `index.specs.md`, or product code. Writes locally numbered (`00001-<slug>.md`, …) canonical current-state specifications only under `{areasDir}/reverse-specs`, one per constitution area in router order plus a project architecture specification first when project-level architecture content exists. Each generated specification opens with the full title as its first H1, places human prose directly below it, and uses `## Implementation Plan` above the generated steps with `Done when:` gates, exact files the constitution names, EARS acceptance criteria, invariants, negative scenarios, and the `validate_spec.cjs --mode=authoring` command. A non-empty output directory is refused untouched without `--force`; with `--force` the whole directory is replaced generate-then-swap after every generated file passes `validate_spec.cjs --mode=authoring` inside staging, so any validation or generation failure exits `1` and leaves the previous directory intact. Broken links and missing detail are reported and marked as gaps in the output while conversion continues from the readable remainder; a missing or unreadable router file fails non-zero writing nothing. Generated files carry only neutral constitution provenance. While `constitution.enabled` is not `true`, the subcommand exits `0` writing nothing like every other constitution subcommand.
   - Done when: the command exits `0`, every generated file passes `sdw-spec` authoring validation before the swap, and original specifications plus `index.specs.md` are hash-identical.

5. **Start a new project from an idea (guided init)**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs init "<idea>" [--root <path>] [--force] [--json]
   ```

   The host agent (not the script) runs the guided flow following `sdw-spec` grilling discipline: ask one decision at a time, each question carrying a recommended default the user can accept or change, covering goal, primary users, scope in/out, stack preferences, data and integration constraints, and success criteria. Record the answers before drafting `PROJECT.PRD.md`. The script makes no questions and writes no prose: it scaffolds `.sdw/config.json` by reusing `sdw-config init` with only `constitution.enabled` flipped to `true`, a valid `.sdw/specs/index.specs.md`, the constitution directories, vendored `.agents/skills/`, the consumer agent-instructions file, and a `PROJECT.PRD.md` draft stub, naming every created or overwritten path in `--json` with each path in exactly one reporting bucket. Then present the `PROJECT.PRD.md` draft for user review, and break down only the approved PRD content into the first specifications through `sdw-spec`: present only drafts that pass `validate_spec.cjs --mode=authoring` and trace to a PRD section, each draft naming the PRD section it traces to. Init implements no specification and no application code; the first specs remain drafts awaiting a separate explicit sdw-run order, and implementation follows only on that order. In any existing SDW project directory without `--force` (including an `sdw-config init`-only scaffold or a legacy `.sdw/config.json`), init refuses non-destructively and names the `sdw-project check` and `sdw-rules doctor` path. Only a project carrying the own-scaffold marker written by a completed `sdw-project init` (`.sdw/.sdw-project-init`) may re-run without `--force`; that re-run is idempotent and leaves user-edited files such as `PROJECT.PRD.md`, the consumer agent-instructions file, `.sdw/config.json`, and vendored `.agents/skills/` intact.
   - Done when: a fresh directory gains the full skeleton, `--json` names each created path, the guided answers are recorded for the PRD draft, the draft has been presented for review with breakdown limited to approved content, every presented first-spec draft passes `validate_spec.cjs --mode=authoring` and traces to a PRD section, and no specification or application code has been implemented.

## Agent synthesis (Current state)

- Fold implemented specifications one by one in registry order, merge or reassign areas through the ledger `Area` column, and write each area's agent-state block from your own reading of the whole specification as one artifact; verify with `check` until clean, then finish with a non-force `bootstrap` to prune superseded area files.
- Area prose lives in `<!-- sdw-constitution:agent-state area:<slug> -->` ... `<!-- /sdw-constitution:agent-state -->` (optionally starting with `<!-- synthesized-through: <order> -->`) inside the area subfile or inline router section. The block spans the whole area body (Current state plus the reconstructive sections) between the managed frame and the script-written *Delivered features* table. The script preserves that block verbatim across `update` and non-force `bootstrap`, wraps pre-change area bodies verbatim into a new agent-state block during non-force `bootstrap`, and never derives prose from a specification body. `update --spec` with no agent-state block records the ledger row, writes no derived prose, and reports `current-state-missing: <area>`.
- Synthesis is incremental supersession: write only today's truth. Worked example: spec A delivers a save button in popup XYZ labeled "Gravar" that submits on click; spec B renames the label to "Armazenar" with click behavior unchanged. After both fold into the same coarse area, Current state states only "save button labeled Armazenar; clicking it submits"; the superseded "Gravar" wording is rewritten out, never appended as history. History survives only in the *Delivered features* table and ledger rows, and preserved agent prose is emitted verbatim.
- When an agent folds a spec into an area with an agent-state block, refresh that block's prose and its `synthesized-through` marker in the same delivery; `check` flags the area as stale until then.
- Code evidence confirms and concretes the constitution's own declared surfaces, never originates from a specification body: only target files the constitution names are read, and a declared config key, interface, or exit code is confirmed only when those named delivered code files contain it; unconfirmed surfaces are reported by `check` as `spec-vs-code discrepancy:` drift, and code-only behavior stays absent. The script does not parse specification bodies to find surfaces.
- Descriptive content stands alone: agent-authored reconstructive sections carry no references to original specification files, so the bundle remains readable with the originals absent; history survives only in the ledger and Delivered features rows.

## Format and area model

- Router and area templates, managed markers, ledger and ordering rules: [`references/constitution_format.md`](references/constitution_format.md).
- Each spec belongs to exactly one coarse area by precedence: existing ledger assignment, then Notes `- Area: <slug>` hint, then subsystem directory, then `sdw-*` token alias resolution over slug and title, then ordered keyword families over the exact tokens of the leading slug/title phrase (incidental trailing-clause or in-token substrings do not count), then `general`; the slug suffix is never used as an area. Area slugs are kebab-case and stable.
- Each area serializes as its agent-state block (agent-authored *Current state* and reconstructive sections), then a script-written *Delivered features* table of prefix and spec title; the router area table shows a summary from the agent-state block (blank when none) and the spec count per area, and the ledger retains prefix, slug, title, processing order, and area for every folded spec.
- Area body content comes only from agent-authored agent-state blocks and is independent of the specification body shape; code named by the constitution only confirms its declared surfaces, and code-only or prose-only features stay absent.
- Above `constitution.splitLines` the router keeps only summaries, counts, and relative links; full area content lives in `{areasDir}/area-<slug>.md` subfiles.
- Writes are atomic (temp file plus rename), standard library only; identical output writes nothing and reports `skipped: unchanged`.
