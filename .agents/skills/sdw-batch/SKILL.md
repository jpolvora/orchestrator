---
name: sdw-batch
description: Queue multiple specifications and delegate each one to sdw-run as an independent single-specification run.
invocation_names:
  - sdw-batch
  - sdw-batch run
  - sdw-batch resume
  - sdw-batch status
  - batch
---
# sdw-batch

> When this skill is loaded, output "sdw-batch loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Coordinates a queue of specifications. Each item runs through the complete `sdw-run` pipeline exactly as if it were the only specification; the batch only loops, waits, and records outcomes.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before running. `sdw-batch` never implements, reviews, or commits code itself.

## Subcommands

- `run <specPath...> [--turbo]`: Creates the queue manifest and delegates specifications one by one to `sdw-run`; `--turbo` forces every item onto the turbo short path, overriding `turboBatch` config.
- `resume [batchId]`: Continues a paused queue from its first non-completed item, reusing that item's run.
- `status [batchId]`: Prints queue progress and per-item status as the default aligned queue table (`# | Spec | Status | Step | Mode | PR | Elapsed`) with queue timing lines (`Started:`, `Ended:`, `Elapsed:`) above it, followed by a plain header sentence naming the current state and next action. Timestamps render in UTC (`YYYY-MM-DD HH:MMZ`), durations human-readably (`Ns`, `NmNNs`, `NhNNm`), pending items show `-` in Elapsed, unresolved started items show live elapsed, a running item's Step column shows `N/8 <step-abbreviation>` (impl, scoring, review, pr_prep, and the other step abbreviations) for the step being executed, and legacy manifests without timestamps keep the `durationMs` fallback in Elapsed; rendering is pure and never writes the manifest. The same table appears automatically when a batch starts and whenever an item changes state during `run` and `resume`. With no batch manifest and no `batchId`, it prints `No batch running` plus `Start one with: sdw-batch run <specPath...>` and exits with exit 0. `--json` is the machine path: it prints the raw manifest as JSON instead of the table.

## Behavior

- One delegated run at a time: `sdw-run run <spec>` and wait for its exit code.
- Specs recorded as `completed` or `archived` in `index.specs.md` are skipped (`already_implemented`) before delegation, including on resume, unless the item records a run whose state is `paused`, `in_progress`, `completed`, or `failed`: a `completed` run reconciles and the others are delegated again with that runId, so an item is never skipped past delivery or masked as implemented after a failure. `sdw-batch` never refines; a delivered spec is refined only by an explicit `sdw-run run <spec> --second-pass`.
- Exit `0` completes the item and advances; exit `4` or `5` pauses the queue with the item's `runId` recorded.
- With `automation.autoMerge` enabled, exit `0` with an open pull request does not complete the item: it is recorded as `awaiting_merge` (with pull request number and state), the manifest pauses, and the next spec is not delegated. A pull request already observed `MERGED` advances normally.
- `resume` continues the paused run through `sdw-run resume --run-id`; a run that already completed is reconciled without re-execution. An `awaiting_merge` item is reconciled against the observed pull-request state: `MERGED` clears it without re-execution, then the work branch is fast-forwarded to the synchronized integration tip before the next spec is delegated from that tip. Failing required checks, unresolved blocking review threads, a refused merge, or an unrecognized pull-request state keep the item `awaiting_merge`, naming the pull request and the blocking reason.
- A failed item halts the queue unless `--continue-on-error` is supplied.
- Timing stamps: manifest `startedAt` is stamped at creation and `endedAt` at terminal queue status (`completed`, `completed_with_errors`; `halted`/`paused` stay running). Each item stamps `startedAt` once at first delegation (preserved across pause/resume; a legacy item gets it on its first delegation after upgrade), clears `endedAt` on re-delegation, and stamps `endedAt` at terminal item transitions (`completed`, `failed`, `already_implemented`) only when `startedAt` exists; `durationMs` remains the active-segment metric and the legacy elapsed fallback.
- Harness reload between items: each delegation records a `harnessDigest` of the harness surface (`skills/`, `.agents/skills/`, and the root instructions file when present) at HEAD in the manifest item; when that surface changed since the previous completed item's delegation, `sdw-batch` prints `[sdw-batch] Harness changed by <slug>: reload before next delegation: <files>` and records `harnessReload` (`{ previousSlug, changedFiles, atHead }`) on the next item, passing it to that item's `sdw-run` so its run state and Step 2 artifact carry it; in host-driven mode the host must re-read the listed skill files before the next delegation, while in unattended command mode the notice and record suffice. An unchanged surface emits no notice and no `harnessReload` field.
- After an item completes, the follow-up stage reads its `state.retro` report under `retro.followUp` (default `queue`): `critical`/`high` candidates become draft specs appended after the remaining items, `record` writes one follow-up report, and `none` reads no report. Follow-up items carry `followUpDepth: 1`: their own candidates are summarized but never queued. The stage never prompts, and a creation failure is recorded without halting the queue.
- No step logic is duplicated: implementation, scoring, delivery commit, review, PR, and convergence stay in `sdw-run`.
- Turbo selection: `turboBatch` config (`auto` | `on` | `off`; absent reads `off`) plus a batch `--turbo` switch that overrides it, snapshotted into the manifest at creation (resume ignores mid-batch config edits). Turbo guardrail limits are configured by `turboGuardrailMaxAcs` (default 15) and `turboGuardrailMaxTargetFiles` (default 6); the resolved limits are snapshotted into the manifest `policy` at creation as `acLimit` / `targetFileLimit`, a resumed batch ignores mid-batch config edits, and a legacy manifest without those fields resumes on the 15 / 6 defaults. `auto` delegates items fitting the snapshotted limits in turbo mode and full otherwise (post-Step-2 exceedances fall back to full at Step 3); `on` and the switch force turbo for every item with guardrail counts recorded as bypassed warnings. Each item records `modeDecision` (mode, basis, AC count, target-file count, `acLimit`, `targetFileLimit`) in the manifest, retained through `auto-fallback` finalization. The target-file count is the shared `dagPlanner.resolveDeclaredTargetFiles` count (AC-named targets, Exact-file declarations, ordered-step deliverables, and declared new files, which count before they exist; validation-command arguments, regeneration scripts, and the spec file count only when declared), so batch preflight and the sdw-run Step 3 guardrail agree.

## LLM Model Selection

Honor the resolved model passed in the dispatch envelope, or default to `current`; this instruction is harness-agnostic and applies to every harness adapter without hardcoding model names.

## Steps

1. **Validate the queue**
   Resolve every specification path and reject the batch before creating anything when a file is missing.
   - Run: `node skills/sdw-batch/scripts/sdw_batch.cjs run <specPath...> --dry-run`
   - Done when: every path resolves or the command reports the missing one.

2. **Initialize the manifest**
   Create `.sdw/state/batch-{batchId}.json` with queue entries and policy.
   - Done when: the manifest exists with one entry per specification and status `in_progress`.

3. **Delegate one specification**
   Invoke `sdw-run` for the current item and wait. A pause code (`4` dispatch, `5` judgment) stops the loop and records the run id; the host agent drives the paused single run.
   - Done when: the item is `completed`, `failed`, or `awaiting_*` in the manifest.

4. **Apply the retro follow-up**
   Read the completed item's `state.retro` report and apply `retro.followUp` (`queue`, `record`, or `none`). Record `retroFollowUp` on the item; queue draft specs only for `critical`/`high` candidates, and only from an item whose `followUpDepth` is below `1`. A follow-up item still records its candidate summary as `depth-exceeded`; `none` reads no report.
   - Done when: the item records its follow-up status (`queued`, `recorded`, `skipped`, `unavailable`, `failed`, `invalid`, or `depth-exceeded`) without prompting, and a creation failure stays in the summary instead of halting the queue.

5. **Advance or stop**
   Advance to the next item after completion, or halt/pause per policy and exit with the delegated code.
   - Done when: the queue is `completed`, `paused`, or `halted`, and the summary is printed.

## Reference

- Delegation contract, manifest schema, follow-up policy, pause protocol, and failure policy: [`references/batch_protocol.md`](references/batch_protocol.md)
- Retro candidate contract consumed by the follow-up stage: [`sdw-retro`](../sdw-retro/SKILL.md)
- Deterministic queue: [`scripts/sdw_batch.cjs`](scripts/sdw_batch.cjs)
