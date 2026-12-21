# Product Constitution format

The constitution is wholly managed between markers; manual edits inside managed sections may be overwritten by the next update, except agent-state blocks (below), which `update` and non-force `bootstrap` preserve verbatim. The host agent reads each implemented specification as one artifact and authors the area's agent-state block from its own understanding. The script keeps only bookkeeping, layout, managed markers, ledger, drift checks, and reverse-specs generation; it never parses a specification body for constitution prose. Delivered code named by the constitution only confirms the constitution's own declared concrete surfaces and never originates features.

## Router file

Written at `constitution.file` (default `{specsDir}/constitution.md`), wholly managed:

```markdown
# Product Constitution — <project name from the project root folder>
<!-- sdw-constitution:managed -->
- Updated: YYYY-MM-DD · Specs folded: N · Areas: M
## Project summary
<2–5 lines: what the product is today>
## Project architecture
- <architecture/stack bullets projected from the agent-state blocks' architecture sections; empty until the agent authors them>
## Areas
| Area | Summary | Specs | Details |
|---|---|---|---|
| <area> | <one-line agent-authored summary, blank when no block exists> | <specification count, e.g. 12> | [area-<slug>.md](constitution/area-<slug>.md) |
## Implemented specs
| Order | Prefix | Slug | Title | Area |
|---|---|---|---|---|
| 1 | 00001 | 00001-... | ... | <area> |
<!-- /sdw-constitution:managed -->
```

Below `constitution.splitLines` the router carries the full area sections inline (`### <area>` followed by its agent-state block) instead of the split table, and no area subfiles exist.

## Area subfiles

Written at `{areasDir}/area-<slug>.md` (default `{fileDir}/constitution/area-<slug>.md`) when the unsplit router would exceed `constitution.splitLines` lines:

```markdown
# Area — <name>
<!-- sdw-constitution:managed area:<slug> -->
<!-- sdw-constitution:agent-state area:<slug> -->
<!-- synthesized-through: 12 -->
## Current state
<synthesized prose written by the agent from whole-specification reading>
## Requirements
- <requirement bullets>
## Acceptance criteria
- <acceptance bullets, including invariants and failure cases>
## Architecture & stack
- <architecture/stack bullets; binding observable contracts distinguished from the current replaceable stack choice>
## Business rules
- <business-rule bullets>
## Features / behavior
- <feature/behavior bullets>
## Data & state
- <data/state bullets>
## Configuration
- <concrete config-key bullets>
## Interfaces
- <concrete interface, CLI, and exit-code bullets>
## Constraints
- <constraint bullets>
## Vocabulary
- <vocabulary bullets>
## Target files
- `<concrete target file path declared by the constitution>`
<!-- /sdw-constitution:agent-state -->

## Delivered features
| Prefix | Feature |
|---|---|
| 00001 | <specification title> |
<!-- /sdw-constitution:managed -->
```

The agent-state block spans the whole area body (Current state plus the reconstructive sections) between the managed frame and the script-written *Delivered features* table. The script never regenerates sections the agent owns. When split, the router keeps only the one-line area summary, the specification count per area, and a relative, resolvable link to each subfile.

## Agent-state blocks and synthesis

- Area prose lives in a marked block inside the area subfile or inline router section: `<!-- sdw-constitution:agent-state area:<slug> -->` ... `<!-- /sdw-constitution:agent-state -->`. The block may carry a first line `<!-- synthesized-through: <order> -->` recording the highest ledger order folded into the prose when it was written.
- Preservation: `update` and non-force `bootstrap` extract existing agent blocks per area and re-emit them verbatim, markers included. The script fills nothing from a specification body. When a target area has no agent-state block, `update --spec` records the ledger row, writes no derived prose, and reports `current-state-missing: <area>`; `check` reports that as drift. `bootstrap --force` discards agent prose and ledger assignments, resets blocks to empty blocks, and reports `current-state-missing: <area>` until the agent authors them.
- Pre-change wrapping: non-force `bootstrap` on a constitution written before this format wraps each existing area body's text verbatim inside a new agent-state block, so unchanged areas keep their content without re-authoring.
- Synthesis is incremental supersession. Worked example: spec A delivers a save button in popup XYZ labeled "Gravar" that submits on click; spec B renames the label to "Armazenar" with click behavior unchanged. After both fold into the same coarse area, Current state states only today's truth ("button labeled Armazenar; clicking submits"), with the superseded "Gravar" wording rewritten out, never appended as history. History survives only in *Delivered features* / ledger rows. Preserved agent prose is emitted verbatim.
- The host agent folds specifications one by one in registry order, merges or reassigns areas through the ledger `Area` column, refreshes an area's block and `synthesized-through` marker in the same delivery that folds a new spec into it, and verifies with `check`.

## Reconstructive sections and code evidence

- The agent authors the reconstructive sections inside the area's agent-state block from its understanding of the implemented specifications as whole artifacts. The format is independent of the specification body shape: the script never reads or classifies specification body headings, paragraphs, or bullets.
- Architecture/stack content (per area, and projected into the router's *Project architecture* section from the areas' agent-state architecture sections) distinguishes binding observable contracts (CLI surface, configuration schema, interfaces, file formats, exit codes) from the current stack choice, which is recorded as replaceable by an equivalent stack.
- Completeness gate: `check` reads the bundle on disk and emits `warning:` lines naming the area (or the project-level architecture) and the section when a reconstructive section (architecture/stack, business rules, features/behavior, data/state, interfaces, configuration, constraints, vocabulary) is missing or placeholder-only (empty or `TBD`/`TODO`/`placeholder`-style body). A missing agent-state block is drift (`current-state-missing: <area>`). Warnings do not fail a default `check` (exit stays `0` unless drift is present); `check --strict` fails on warnings.
- Code evidence (constitution-declared surfaces): only concrete surfaces the constitution itself declares in its area bodies are checked, and only target files the constitution names are read. A declared config key, interface, or exit code is confirmed only when it appears in the constitution's declared target files; a declared target file is confirmed only when it exists inside the project root. Unconfirmed surfaces are reported by `check` as `spec-vs-code discrepancy:` drift lines naming the surface; undeclared code is never flagged and the script never parses a specification body for surfaces.
- A failed fold writes nothing: `update --spec` with no slug value (or an empty `--spec=`/`--root` value) is rejected with a descriptive `--spec requires a slug value` style error before any constitution file is written.

## Ledger and ordering

- The `Implemented specs` ledger records processing order, prefix, slug, title, and area for every folded specification. Its `Area` column is the persistent, agent-editable assignment register (precedence level 1): editing a ledger `Area` cell reassigns that specification on the next `update`/`bootstrap` without modifying the specification file.
- `bootstrap` processes every implemented specification in `index.specs.md` row order restricted to `completed` rows; without a registry it falls back to `specDate` ascending, then prefix ascending.
- `update --spec <slug>` keeps prior ledger entries and appends the folded specification; `update` without `--spec` folds every implemented specification missing from the ledger in registry order.
- Unknown or non-implemented slugs, and a `--spec` flag with no slug value, are rejected: exit `1`, write nothing.
- Identical output writes nothing and reports `skipped: unchanged`; writes are atomic (temp file plus rename).
- `check` also emits an advisory `spec-validation: <slug> FAIL` warning for each implemented specification that fails `sdw-spec` authoring validation; folding never calls the validator and never parses a body.

## Area model

## Reverse-specs (experimental)

`sdw-project reverse-specs [--force] [--root <path>] [--json]` converts the constitution bundle back into specifications under the experiment fence; it is never invoked by any delivery hook and is a no-op exit `0` while `constitution.enabled` is not `true`.

- **Bundle-only reading:** input is the router file (`constitution.file`) plus files its relative links resolve to inside `constitution.areasDir` (split area subfiles, and related files linked from the router or an area inside that directory); inline bundles read the router's own area sections. Links escaping the constitution directory, and links into the output directory itself, are not followed and are reported. Original specification files, `index.specs.md`, and product code are never read.
- **Output fence:** files are written only under `{areasDir}/reverse-specs` (default `{specsDir}/constitution/reverse-specs`) as `00001-<slug>.md`, `00002-<slug>.md`, … with no index file; original specifications and the registry are never written. A non-empty output directory refuses without `--force` (every existing file untouched); `--force` replaces the whole directory generate-then-swap through a staging sibling after every generated file passes `validate_spec.cjs --mode=authoring` inside staging, so any validation or generation failure exits `1` and leaves the previous directory intact. No new config key: the directory derives from `areasDir`.
- **Granularity and order:** one reverse-spec per constitution area in router order, plus one project architecture specification first (`00001-project-architecture.md`) when project-level architecture content exists in the router. Numbering is a pure function of bundle content, so identical bundles produce identical numbering. `sdw-spec` scanning only reads the specifications root, so `reverse-specs/` output is never mistaken for real specifications.
- **Content:** each generated specification is a self-contained current-state rewrite in the canonical format: the full title as the first H1, human prose directly below it, and `## Implementation Plan` above generated steps with `Done when:` gates, exact files the constitution names, EARS acceptance criteria, invariants, negative scenarios, and the `validate_spec.cjs --mode=authoring` command. Generated steps are builder-scoped instructions that carry no area-name tokens, so a prohibition-bearing Area 1 line is preserved as an acceptance target rather than contradicted by a plan step. It carries no references to original specification files and only neutral constitution provenance ("experimentally generated from the Product Constitution"). Binding behavior and observable contracts are expressed as requirements; the current stack recorded by the architecture content is expressed as the replaceable choice. Superseded behavior and history surfaces (ledger, Delivered features) are not carried over.
- **Gaps:** a broken constitution link or missing detail is reported (console and JSON `gaps`), marked in the generated specification under `### Gaps and assumptions`, and conversion continues from the readable remainder; summary-only pre-enrichment bundles still convert with such gaps. A missing or unreadable router file fails non-zero and writes nothing.

Each implemented specification belongs to exactly one coarse area. Assignment precedence, highest first:

1. **Existing ledger assignment**: the `Area` cell for the specification's slug in the current constitution ledger.
2. **Notes hint**: `- Area: <slug>` in the specification.
3. **Subsystem directory**: `Subsystem directory: <name>` in the specification.
4. **Skill token**: the first recognized `sdw-<name>` token in slug, then title, mapped through a small alias table to its current skill name or shared area (the legacy orchestrator alias and `sdw-implement` resolve to `sdw-run`; `sdw-router`, `sdw-rules` and `sdw-doctor` resolve to the shared `agent-entrypoints` area; `sdw-code-review` resolves to `review-quality`; other known `sdw-*` tokens keep their name).
5. **Keyword family**: ordered word families over the leading slug/title domain phrase (stopping at a trailing clause introduced by `with`/`for`/`and`/`while`/`via`/`using`/`when`), matching exact tokenized words only (`retro`, then `batch`, then `changelog`, then `security|secret|credentials`, then `packaging|install|hybrid`, then `scm|github|azure|tracker`, then `memory|memo|vault`), so a word inside a larger token (e.g. `secretary`) or only in a trailing clause does not assign the family area.
6. **`general`**: nothing matched. The slug suffix is never used as an area.

Area slugs are kebab-case and stable once created. A later specification touching an area preserves the agent-authored block verbatim until the agent refreshes it; the *Delivered features* table and the router ledger retain the full history. `update` never renames or deletes an area; `check` reports orphan area files, `current-state-missing: <area>` for a missing or empty agent-state block, and `stale area prose: <area>` when a block's `synthesized-through` is lower than the highest ledger order folded into that area (a missing marker never flags). A non-force `bootstrap` prunes superseded managed `area-*.md` files after agent-side area merges.
