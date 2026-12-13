# Product Constitution format

The constitution is wholly managed between markers; manual edits inside managed sections may be overwritten by the next update, except agent-state blocks (below), which `update` and non-force `bootstrap` preserve verbatim. Content derives only from implemented specification files.

## Router file

Written at `constitution.file` (default `{specsDir}/constitution.md`), wholly managed:

```markdown
# Product Constitution — <project name from the project root folder>
<!-- sdw-constitution:managed -->
- Updated: YYYY-MM-DD · Specs folded: N · Areas: M
## Project summary
<2–5 lines: what the product is today, synthesized from the areas>
## Areas
| Area | Summary | Specs | Details |
|---|---|---|---|
| <area> | <one-line current summary> | <specification count, e.g. 12> | [area-<slug>.md](constitution/area-<slug>.md) |
## Implemented specs
| Order | Prefix | Slug | Title | Area |
|---|---|---|---|---|
| 1 | 00001 | 00001-... | ... | <area> |
<!-- /sdw-constitution:managed -->
```

Below `constitution.splitLines` the router carries the full area sections inline (`### <area>` followed by its current-state prose or agent-state block) instead of the split table, and no area subfiles exist.

## Area subfiles

Written at `{areasDir}/area-<slug>.md` (default `{fileDir}/constitution/area-<slug>.md`) when the unsplit router would exceed `constitution.splitLines` lines:

```markdown
# Area — <name>
<!-- sdw-constitution:managed area:<slug> -->
## Current state
<!-- sdw-constitution:agent-state area:<slug> -->
<!-- synthesized-through: 12 -->
<synthesized prose>
<!-- /sdw-constitution:agent-state -->
## Delivered features
| Prefix | Feature |
|---|---|
| 00001 | <specification title> |
<!-- /sdw-constitution:managed -->
```

When split, the router keeps only the one-line area summary, the specification count per area, and a relative, resolvable link to each subfile.

## Agent-state blocks and synthesis

- Area prose may live in a marked block inside *Current state*, in area subfiles and in inline router sections alike: `<!-- sdw-constitution:agent-state area:<slug> -->` ... `<!-- /sdw-constitution:agent-state -->`. The block may carry a first line `<!-- synthesized-through: <order> -->` recording the highest ledger order folded into the prose when it was written.
- Preservation: `update` and non-force `bootstrap` extract existing agent blocks per area and re-emit them verbatim, markers included; unmarked prose is script-owned draft text and is regenerated. `bootstrap --force` discards agent prose and ledger assignments and resets to the mechanical draft.
- Fallback prose (no agent block): a capped lead paragraph from the newest specification in the area, derived from its Summary lead text only, never its full Description section verbatim. Earlier specifications remain visible through the *Delivered features* table and the ledger.
- Synthesis is incremental supersession. Worked example: spec A delivers a save button in popup XYZ labeled "Gravar" that submits on click; spec B renames the label to "Armazenar" with click behavior unchanged. After both fold into the same coarse area, *Current state* prose states only today's truth ("button labeled Armazenar; clicking submits"), with the superseded "Gravar" wording rewritten out, never appended as history. History survives only in *Delivered features* / ledger rows. Preserved agent prose is emitted verbatim, so the script never resurrects superseded wording from earlier spec summaries.
- The host agent folds specifications one by one in registry order, merges or reassigns areas through the ledger `Area` column, refreshes an area's prose and its `synthesized-through` marker in the same delivery that folds a new spec into it, and verifies with `check`.

## Ledger and ordering

- The `Implemented specs` ledger records processing order, prefix, slug, title, and area for every folded specification. Its `Area` column is the persistent, agent-editable assignment register (precedence level 1): editing a ledger `Area` cell reassigns that specification on the next `update`/`bootstrap` without modifying the specification file.
- `bootstrap` processes every implemented specification in `index.specs.md` row order restricted to `completed` rows; without a registry it falls back to `specDate` ascending, then prefix ascending.
- `update --spec <slug>` keeps prior ledger entries and appends the folded specification; `update` without `--spec` folds every implemented specification missing from the ledger in registry order.
- Unknown or non-implemented slugs are rejected: exit `1`, write nothing.
- Identical output writes nothing and reports `skipped: unchanged`; writes are atomic (temp file plus rename).

## Area model

Each implemented specification belongs to exactly one coarse area. Assignment precedence, highest first:

1. **Existing ledger assignment**: the `Area` cell for the specification's slug in the current constitution ledger.
2. **Notes hint**: `- Area: <slug>` in the specification.
3. **Subsystem directory**: `Subsystem directory: <name>` in the specification.
4. **Skill token**: the first recognized `sdw-<name>` token in slug, then title, mapped through a small alias table to its current skill name or shared area (the legacy orchestrator alias and `sdw-implement` resolve to `sdw-run`; `sdw-router`, `sdw-rules` and `sdw-doctor` resolve to the shared `agent-entrypoints` area; `sdw-code-review` resolves to `review-quality`; other known `sdw-*` tokens keep their name).
5. **Keyword family**: ordered word families over the leading slug/title domain phrase (stopping at a trailing clause introduced by `with`/`for`/`and`/`while`/`via`/`using`/`when`), matching exact tokenized words only (`retro`, then `batch`, then `changelog`, then `security|secret|credentials`, then `packaging|install|hybrid`, then `scm|github|azure|tracker`, then `memory|memo|vault`), so a word inside a larger token (e.g. `secretary`) or only in a trailing clause does not assign the family area.
6. **`general`**: nothing matched. The slug suffix is never used as an area.

Area slugs are kebab-case and stable once created. A later specification touching an area rewrites its *Current state* (agent prose refreshed by the agent, or unmarked draft regenerated from the newest spec); the *Delivered features* table and the router ledger retain the full history. `update` never renames or deletes an area; `check` reports orphan area files and `stale area prose: <area>` when a block's `synthesized-through` is lower than the highest ledger order folded into that area (a missing marker or unmarked draft prose never flags). A non-force `bootstrap` prunes superseded managed `area-*.md` files after agent-side area merges.
