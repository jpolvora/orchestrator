---
name: sdw-project
description: Maintain the optional auto-generated Product Constitution, a current-state rollup derived only from implemented specifications.
invocation_names:
  - sdw-project
  - sdw-project update
  - sdw-project bootstrap
  - sdw-project check
---
# sdw-project

> When this skill is loaded, output "sdw-project loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Maintains the Product Constitution: a mutable, always-current rollup of the product, generated from the implemented specifications alone. Specifications stay immutable history; the constitution is the reading surface that supersedes them.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before changing project files.

## Configuration

Resolved from `.sdw/config.json` `constitution.*` (see [`sdw-config`](../sdw-config/SKILL.md)): `enabled` (default `false`), `file` (default `{specsDir}/constitution.md`), `areasDir` (default `{fileDir}/constitution`), `splitLines` (default `300`). While `enabled` is not `true`, every subcommand exits `0` writing nothing.

## Steps

1. **Fold one specification after delivery**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs update --spec <slug> [--root <path>] [--json]
   ```

   Appends the spec to the ledger and rewrites only its coarse area; agent-state prose in every area is preserved verbatim, and the spec folds mechanically when no agent prose exists. Unknown or non-implemented slug: exit `1`, write nothing.
   - Done when: the command exits `0` and the area section and ledger entry record the spec.

2. **Rebuild the complete constitution**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs bootstrap [--force] [--root <path>] [--json]
   ```

   Processes every implemented specification in registry order (`index.specs.md` completed rows; fallback `specDate`, then prefix) and produces the complete constitution from those specifications alone. Non-force `bootstrap` preserves agent-state prose and ledger `Area` assignments and prunes superseded area files; `--force` overwrites existing managed files even when identical, discards agent-state prose and ledger assignments, and regenerates the purely mechanical draft.
   - Done when: the router ledger lists every implemented spec in processing order.

3. **Report drift**

   ```bash
   node skills/sdw-project/scripts/sdw_project.cjs check [--root <path>] [--json]
   ```

   Reports implemented specs missing from the ledger, ledger entries without a specification file, orphan area files, and `stale area prose: <area>` when a `synthesized-through` marker is lower than the highest ledger order folded into that area (a missing marker or unmarked draft prose never flags). Exit `1` on drift or invalid config, `0` when clean or disabled.
   - Done when: the exit code reflects the drift state.

## Agent synthesis (Current state)

- Fold specifications one by one in registry order, merge or reassign areas through the ledger `Area` column, synthesize each area's current state inside agent-state markers with a `synthesized-through` line, and verify with `check` until clean; a final non-force `bootstrap` prunes superseded area files.
- Area prose lives in `<!-- sdw-constitution:agent-state area:<slug> -->` ... `<!-- /sdw-constitution:agent-state -->` (optionally starting with `<!-- synthesized-through: <order> -->`) inside the area subfile or inline router section. The script preserves that block verbatim across `update` and non-force `bootstrap`; unmarked prose is script-owned draft regenerated from the newest spec's Summary lead only.
- Synthesis is incremental supersession: write only today's truth. Worked example: spec A delivers a save button in popup XYZ labeled "Gravar" that submits on click; spec B renames the label to "Armazenar" with click behavior unchanged. After both fold into the same coarse area, Current state states only "save button labeled Armazenar; clicking it submits"; the superseded "Gravar" wording is rewritten out, never appended as history. History survives only in the *Delivered features* table and ledger rows, and preserved agent prose must be emitted verbatim so the script never resurrects superseded wording from earlier spec summaries.
- When an agent folds a spec into an area carrying agent prose, refresh that prose and its `synthesized-through` marker in the same delivery; `check` flags the area as stale until then.

## Format and area model

- Router and area templates, managed markers, ledger and ordering rules: [`references/constitution_format.md`](references/constitution_format.md).
- Each spec belongs to exactly one coarse area by precedence: existing ledger assignment, then Notes `- Area: <slug>` hint, then subsystem directory, then `sdw-*` token alias resolution over slug and title, then ordered keyword families over the exact tokens of the leading slug/title phrase (incidental trailing-clause or in-token substrings do not count), then `general`; the slug suffix is never used as an area. Area slugs are kebab-case and stable.
- Each area serializes as a *Current state* section followed by a *Delivered features* table of prefix and spec title; the router area table shows the spec count per area and the ledger retains prefix, slug, title, processing order, and area for every folded spec.
- Content derives only from implemented specification files; code-only or prose-only features stay absent.
- Above `constitution.splitLines` the router keeps only summaries, counts, and relative links; full area content lives in `{areasDir}/area-<slug>.md` subfiles.
- Writes are atomic (temp file plus rename), standard library only; identical output writes nothing and reports `skipped: unchanged`.
