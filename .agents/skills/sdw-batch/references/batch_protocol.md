# sdw-batch Protocol Reference

`sdw-batch` is a queue around `sdw-run`. It owns ordering, pause bookkeeping, and reporting; it owns no implementation step.

## 1. Delegation Contract

For each queue item, `sdw-batch` runs one of:

```bash
node skills/sdw-run/scripts/sdw_run.cjs run <specPath> --run-id <runId> --unattended --batch-delegated --root <projectRoot>
node skills/sdw-run/scripts/sdw_run.cjs resume --run-id <runId> --root <projectRoot>
```

The child process inherits stdio and is awaited. Its exit code is the queue decision:

| Exit | Meaning | Batch action |
|---|---|---|
| `0` | Single-spec pipeline completed | Mark item completed, record delivery commit, sync index, next item |
| `4` | Dispatch pause (`awaiting_implementation`) | Record item + `runId`, manifest `paused`, exit `4` |
| `5` | Judge pause (`awaiting_judgment`) | Record item + `runId`, manifest `paused`, exit `5` |
| `6` | Run-level already-implemented outcome (registry `completed` or prior delivery for the same slug or frontmatter `id`+`source` while the registry still says pending) | Mark item `already_implemented` with a `skipReason` naming the delivering specification/run, persist, and continue with the next item in the same invocation (no pause, halt, or `--continue-on-error` needed) |
| other | Failure | Halt (default) or record and advance (`--continue-on-error`) |

Exit `3` (`--abort-on-gaps` grilling cancellation) is not a batch pause: the queue delegates unattended and never requests that flag, so a `3` is handled as a failure.

With `automation.autoMerge` enabled (or `--auto-merge`), exit `0` completes an item only when its pull request is already observed `MERGED`. An open pull request instead records the item as `awaiting_merge` (with `pullRequest`, `prNumber`, and `prState` copied from the run state), pauses the manifest, exits `1`, and does not delegate the next spec. `resume` reconciles each `awaiting_merge` item against the observed pull-request state before delegating anything: the live state comes from the synchronous `options.observePullRequest(context)` seam when a caller injects one, otherwise from a synchronous query to the configured SCM provider (`gh pr view <n> --json number,state,mergedAt,url` for `scmProvider: github`, `az repos pr show --id <n> --output json` for `scmProvider: ado`), falling back to the recorded run-state pull request when that query is unavailable or fails; the observed state is recorded on the item (`prState`/`prMerged`) so summary and `status` render it. `MERGED` clears the item without re-executing its run, fast-forwards the work branch (`branching.workBranch`) to the synchronized integration tip (`branching.integrationBranch`, or the recorded `branchingSync` branches), and only then delegates the next spec, whose feature branch therefore starts from a base containing every merged queue item. Failing required checks, unresolved blocking review threads, a refused merge (`state.merge.ok === false`), a closed pull request, or an unrecognized observed state keep the item `awaiting_merge` with the manifest `paused`, naming the pull request and the blocking reason in `error`/`blockingReason` and in the output; a work branch that cannot fast-forward pauses the same way naming the divergent branch. There is no busy-wait inside one invocation: an operator or CI event merges, then `sdw-batch resume` observes `MERGED` and advances. With autoMerge disabled the queue advances on run completion as before, recording the pull request number and observed state on the item: the state is observed live through the same seam/SCM query when the recorded pull request carries no state (`sdw-ship-pr` records no state), falling back to `MERGED` when the recorded merge outcome is `ok`, otherwise `OPEN`.

The host agent owns the paused single run: `task next`, `task finish`, `score submit`, then `sdw-batch resume`.

Harness reload: at each delegation `sdw-batch` records a `harnessDigest` of the harness surface (`skills/`, `.agents/skills/`, `AGENTS.md`) at HEAD in the manifest item; when that surface changed since the previous completed item's delegation, it prints `[sdw-batch] Harness changed by <slug>: reload before next delegation: <files>` and records `harnessReload` (`{ previousSlug, changedFiles, atHead }`) on the next manifest item, passing it to that item's `sdw-run` delegation so the run state and Step 2 artifact carry it; in host-driven mode the host must re-read the listed skill files (reload them into context) before the next delegation, while in unattended command mode the notice and record suffice because workers are fresh subprocesses reading generated prompts.

### 1.1 Zero Work Loss in Batch Queues
- **Preserve Unowned Work:** While a batch is running, developers or concurrent agents may author new specifications in `.sdw/specs/` or edit files in the workspace. `sdw-batch` and its delegated runs must never reset, clean, or discard unowned working-tree files.
- **Surgical Isolation:** Each delegated run commits only its own task-owned changes. Unowned files must never be swept into a batch item's delivery commit.
- **Stash on Switch:** If a switch between feature branches requires a clean working tree, `sdw-batch` or the orchestrator must stash unowned modifications (`git stash push -u -m "sdw-batch-preserve-..."`) and restore them after branch checkout.

## 2. Manifest

Path: `.sdw/state/batch-{batchId}.json` (gitignored run state).

```json
{
  "batchId": "batch-1792580000000",
  "createdAt": "2026-10-21T12:00:00.000Z",
  "startedAt": "2026-10-21T12:00:00.000Z",
  "endedAt": null,
  "updatedAt": "2026-10-21T12:10:00.000Z",
  "status": "paused",
  "policy": { "continueOnError": false, "syncIndex": true },
  "total": 3,
  "currentIndex": 0,
  "queue": [
    {
      "index": 0,
      "spec": ".sdw/specs/00036-example.md",
      "slug": "00036-example",
      "status": "completed",
      "skipReason": null,
      "runId": "run-1792580000000-00036-example",
      "deliveryCommit": "0dc5ce6...",
      "branch": "develop",
      "startedAt": "2026-10-21T12:00:01.000Z",
      "endedAt": "2026-10-21T12:02:00.400Z",
      "durationMs": 119400,
      "error": null,
      "retroFollowUp": {
        "status": "queued",
        "candidates": 2,
        "bySeverity": { "high": 1, "low": 1 },
        "reportPath": ".sdw/state/00036-example/run-1792580000000-00036-example/run-1792580000000-00036-example.retro.json",
        "queued": [
          { "candidateId": "RETRO-001", "spec": ".sdw/specs/00047-example-fix.md", "slug": "00047-example-fix" }
        ],
        "failures": []
      }
    },
    {
      "index": 1,
      "spec": ".sdw/specs/00047-example-fix.md",
      "slug": "00047-example-fix",
      "status": "pending",
      "followUpDepth": 1,
      "origin": { "candidateId": "RETRO-001", "runId": "run-1792580000000-00036-example" }
    }
  ]
}
```

Statuses: `pending`, `already_implemented`, `in_progress`, `awaiting_implementation`, `awaiting_judgment`, `awaiting_merge`, `completed`, `failed`.
Manifest statuses: `in_progress`, `paused`, `halted`, `completed`, `completed_with_errors`.
Item fields: `retroFollowUp` records the follow-up outcome of a completed item; `followUpDepth: 1` and `origin` mark a queued follow-up item. An `awaiting_merge` item also carries `pullRequest`, `prNumber`/`pullRequestNumber`, `prState`/`pullRequestState`/`observedPrState` and `prMerged`, plus `blockingReason` (mirrored in `error`) while it waits and `workBranchSync`/`syncedWorkBranchTip` after the post-merge sync.

Timing fields: manifest `startedAt` equals `createdAt` at creation and manifest `endedAt` is stamped once when the manifest becomes `completed` or `completed_with_errors`; `paused` and `halted` are non-terminal and keep counting elapsed. Each item carries `startedAt` and `endedAt`: `startedAt` is stamped once at first delegation and preserved across pause/resume (a legacy item gets it on its first delegation after upgrade), `endedAt` is cleared when an item is re-delegated and stamped at terminal item transitions (`completed`, `failed`, `already_implemented`, and an `awaiting_merge` item reconciled to `completed`) only when `startedAt` exists, so an item never has an end without a start. `durationMs` remains the active-segment accumulator and is used as the elapsed display fallback for legacy items without timestamps; rendering is pure and never writes the manifest.

### Already-implemented skip

Before an item is delegated, `sdw-batch` reads the specification registry (`{specsDir}/index.specs.md`) and skips every spec recorded as `completed` or `archived` that has no open recorded run, recording the queue item as `already_implemented` with a `skipReason`. An item whose recorded `runId` state is `paused`, `in_progress`, `completed`, or `failed` is not skipped: a `completed` run reconciles, and a `paused`, `in_progress`, or `failed` run is delegated again with that runId (see section 4), because Step 6 writes the registry row to `completed` before Step 8 delivers, so skipping would lose delivery or mask a failure as implemented. The check runs when the manifest is created and again per item before delegation, so a spec completed since the batch started (or during a resume) is never implemented twice. A registry that cannot be read warns and never blocks the queue.

Run-level backstop: the delegated `sdw-run` itself checks the registry and prior completed run deliveries at startup. When it detects a registry `completed` row or a prior delivery for the same slug or frontmatter `id`+`source` while the registry still says `pending`, a batch-delegated run exits `6` with a structured already-implemented outcome naming the delivering specification and run instead of starting implementation. `sdw-batch` maps exit `6` to `already_implemented` (skip reason `already implemented by <deliveringSlug> (run <runId>)`), persists the manifest, and continues with the next queue item in the same invocation; it never pauses, halts, or requires `--continue-on-error`, and a re-resume skips the recorded item without re-delegating it. A normal non-batch `sdw-run` instead refuses with exit `1` naming `--second-pass` and `--force` as the remedies; `--force` proceeds and records the forced reason in run state, `--second-pass` keeps its refinement eligibility, and archived specifications keep their existing refusal/override behavior.

A batch never refines a delivered specification. Refinement is an explicit single-spec call: `sdw-run run <specPath> --second-pass` (alias `--refine`).

## 3. Retro Follow-Up

After an item completes, `sdw-batch` reads that item's run state and consumes `state.retro`. It never re-derives candidates; the retrospective owns them.

| `retro.followUp` | Action |
|---|---|
| `queue` (default) | For every `critical` or `high` candidate, create one draft specification through `sdw-spec new <text> --title <title> --root <root> --json`, then append `{ index, spec, slug, status: "pending", followUpDepth: 1, origin: { candidateId, runId } }` after the last queue item and update `total`. |
| `record` | Write `.sdw/state/batch-{batchId}.followups.md` listing every candidate (severity, title, evidence, proposedChange) and create no specification. |
| `none` | Read no retro report; record `retroFollowUp: { status: "skipped" }`. |

`retroFollowUp` shape: `{ status, candidates, bySeverity, reportPath, queued, failures }`. `candidates` is the candidate count, `bySeverity` counts the severities present in the report, `queued` lists the created specifications, and `failures` records creation errors. A `skipped` record carries only `status`, because the report is never opened.

| Status | Meaning |
|---|---|
| `queued` / `recorded` | The report was consumed; `queued` appended specs (possibly none), `recorded` wrote the report file. |
| `unavailable` | No run state, no `state.retro`, or no report file. |
| `failed` | The retrospective itself failed; its report is not trusted. |
| `invalid` | The report is not JSON or has no `candidates` array. |
| `skipped` | `retro.followUp` is `none`; the report is never read. |
| `depth-exceeded` | The item is itself a follow-up (`followUpDepth >= 1`) under `queue`; its report is read and summarized, but no specification is queued. |

A follow-up item is still fully summarized: `candidates` and `bySeverity` stay visible, `queued` and `failures` stay empty, and no queue entry is appended. Under `record` a follow-up item records normally (`recorded`) and its candidates enter the follow-up report; only the `queue` policy has something to suppress.

A failed specification creation is recorded as `{ candidateId, error }` in `failures`; the remaining candidates are still processed, the item stays `completed`, and the queue status does not change. Queued specifications and failures appear in the summary. The stage never prompts and never halts the queue; only the delegated run outcome halts or pauses it.

## 4. Resume Rules

- Resume skips items that are `completed`, and `already_implemented` items with no open recorded run; an `already_implemented` item whose recorded run is `paused`, `in_progress`, or `failed` is delegated again with that runId, and one whose run is already `completed` is reconciled, never skipped past delivery.
- Resume reconciles `awaiting_merge` items first (see §1): observed `MERGED` clears the item without re-executing its run and syncs the work branch before the next delegation; any other observed state keeps the item `awaiting_merge`, pauses the manifest, and exits `1` without delegating.
- Resume starts at the first item that is not `completed`.
- If the item records a `runId` whose state is `paused` or `in_progress`, delegate `sdw-run resume` with that exact id (never a new run).
- If the recorded state is already `completed`, reconcile the item (copy delivery commit and branch) and advance without re-executing.
- If the recorded state is `failed`, delegate again with that recorded runId instead of applying the registry skip, so a failure after Step 6 is not masked as `already_implemented`. A failed turbo run (`mode: turbo`) delegates via `sdw-run resume --run-id <recordedId>` with its recorded turbo flags, so it re-drives the failed step under the turbo lock; a failed full-mode run keeps the existing fresh `run` re-delegation with the recorded runId.
- If the state file is missing, delegate a fresh `run` with a new run id.
- The manifest policy (`continueOnError`, `syncIndex`) is preserved unless the resuming invocation overrides it.

## 5. Failure Policy

- Default: the item is marked `failed`, the manifest becomes `halted`, remaining items stay `pending`, and the command exits `1`.
- `--continue-on-error`: the failure is recorded and the queue advances; the final manifest becomes `completed_with_errors` and the command exits `1`.
- Batch exit codes are `0` (completed), `1` (failure, finished with errors, or paused on `awaiting_merge`), `4`/`5` (propagated pauses), `6` (reserved delegated run outcome: item marked `already_implemented` and the queue continues; never a pause or failure). A delegated failure code is recorded in `error`, never re-emitted, so no caller can mistake a failure for a pause.
- Resuming a batch whose manifest is `completed_with_errors` returns `1` and leaves the manifest unchanged; it never re-labels the batch as `completed`.
- Review-loop exhaustion: when a delegated run halts at `review_failed` (a capped submit at the iteration ceiling), exhaustion recovery is `sdw-run resume --run-id <id> --review-max-iterations <higher>`, which re-dispatches a fresh reviewer at the same round under the raised ceiling (see `orchestrator_protocol.md` Step 7 for the full sequence and raise-vs-waiver guidance). The queue item stays halted until that single-run resume completes; then resume the batch with `sdw-batch resume`.

## 6. Summary

`sdw-batch status` (the default human path) prints the shared `formatStatus` queue table, header `# | Spec | Status | Step | Mode | PR | Elapsed`, preceded by the queue timing line after `Status:`: terminal queues render `Started: <stamp>   Ended: <stamp>   Elapsed: <duration>`, and non-terminal queues render `Started: <stamp>   Elapsed: <duration>   (queue running|paused|halted)` (start falls back to `createdAt` for legacy manifests). Timestamps render as `YYYY-MM-DD HH:MMZ` (UTC, minute precision) and durations as `Ns` under a minute, `NmNNs` under an hour, and `NhNNm` from an hour up; an item without `startedAt` falls back to `durationMs` for Elapsed (a pending item shows `-`), while an unresolved item with a start shows live elapsed computed from the injected `now` (`options.now ?? Date.now()`) and a terminal item shows its fixed start-to-end total; rendering is pure and never mutates the manifest. For a non-terminal item with a recorded run, the Step column shows `N/8 <step-abbreviation>` (implementation→`impl`, code_review→`review`, pr_preparation→`pr_prep`, derivation→`derive`, refinement→`refine`, dag_generation→`dag`, delivery_commit→`delivery`, scoring unchanged) naming the step being executed (the first step not completed/skipped in its run state; `-` when no run state is readable). It is followed by a plain header sentence naming the current state and next action. The same table appears automatically when a batch starts and whenever an item changes state during `run` and `resume`, and it is the closing summary after completion, halt, or pause; a follow-up section below the table lists the queued specifications and every creation failure with its candidate id. With no batch manifest and no `batchId`, `status` prints `No batch running` plus `Start one with: sdw-batch run <specPath...>` and exits with exit 0. `--json` is the machine path: it prints the raw manifest unchanged as JSON (including the persisted `startedAt`/`endedAt` fields) instead of the table. Per-spec artifacts and state remain in the single run's directory.

## 7. Boundaries

- No parallel execution: one delegated run at a time.
- No direct calls to individual `sdw-run` steps; the CLI is the only interface.
- No worker dispatch: the host agent spawns subagents for dispatched tasks.
- No duplicated review, scoring, or commit logic.
- No direct specification authoring: follow-up drafts go through `sdw-spec`, and no follow-up is created from a follow-up item.

## 8. Turbo Batch Selection (Spec 00142)

- **Config:** top-level `turboBatch` in `.sdw/config.json` (`auto` | `on` | `off`, validated by `sdw-config check` naming the key on invalid values; a missing key reads as `off`). The turbo guardrail limits are the top-level config keys `turboGuardrailMaxAcs` (default 15) and `turboGuardrailMaxTargetFiles` (default 6), resolved through the shared `sdw-config` resolver; invalid values fail closed at batch start naming the key. The batch `--turbo` switch overrides the config for that batch. Precedence: CLI switch over config snapshot over absent-key default.
- **Snapshot:** the config value, its presence, the CLI switch, and the resolved guardrail limits are snapshotted into the manifest `policy` (`turboBatch`, `turboBatchPresent`, `turboCli`, `acLimit`, `targetFileLimit`) at creation. Resume uses the snapshot: config edits mid-batch (including limit edits) apply to the next batch only, legacy manifests without the limit fields resume on the 15 / 6 defaults without rewriting the policy, and legacy manifests without the turbo fields resume as full.
- **Per-item decision:** at delegation each item records `modeDecision` (`mode`, `basis`, `forced`, `acCount`, `targetFileCount`, `acLimit`, `targetFileLimit`) computed from spec-text counts (AC lines; declared target files from the shared `dagPlanner.resolveDeclaredTargetFiles` resolver: acceptance-criterion targets, Exact-file declarations, ordered-step deliverables, and declared new files, which count before they exist, while validation-command arguments, regeneration scripts, and the spec file count only when declared) and the snapshotted limits. Bases: `cli-forced`, `config-on`, `config-auto`, `auto-fallback`, `config-off`, `config-absent`. `auto` delegates turbo only when both counts fit the snapshotted limits (defaults: at most 15 ACs, at most 6 files) and forwards `--turbo-auto`; a Step 3 exceedance after Step 2 finalizes the decision to `auto-fallback` full inside the same run, retaining the applied limits (never a refusal that halts the queue). `on` and the CLI switch forward `--turbo-forced` for every item with guardrail counts recorded as bypassed warnings. Single-run explicit `--turbo` refusal semantics are unchanged.
- **Visibility:** the delegation line, queue summary, and `status` output show per-item mode with basis and counts. Eval fixtures for auto-mixed, auto-fallback, on-forced, cli-forces-all, cli-beats-auto, config-absent, config-off, invalid-value, and resume-snapshot live in `skills/sdw-batch/evals/evals.json`.
