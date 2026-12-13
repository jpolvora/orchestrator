---
name: sdw-run
description: End-to-end workflow orchestrator that coordinates spec execution, subagent dispatch, review loops, and delivery.
invocation_names:
  - sdw-run
  - sdw-run run
  - sdw-run implement
  - sdw-run resume
  - sdw-run status
---
# sdw-run

> When this skill is loaded, output "sdw-run loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Orchestrates spec execution from input requirement to delivery commit, automated code review, and pull request.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before running. A specification is a document, not an implementation order.

## Subcommands

- `run <specPath>`: Executes the full 8-step workflow pipeline for one specification.
- `run <specPath> --dry-run`: Validates the specification and prints the execution plan; executes nothing and writes no state.
- `run <specPath> --second-pass` (alias `--refine`): Refines an already implemented specification: audits how it was delivered, fills acceptance criteria that are missing or drifted from the spec, then applies clear simplification or quality gains. Writes a `{slug}-refine.md` report, commits only when the pass changed code, and runs Step 8 only when that commit exists. Producing no change is valid only when every criterion already holds and no drift remains.
- `run <specPath> --sandbox`: Executes the whole pipeline against an isolated local clone of `HEAD`; never pushes or opens a pull request.
- `sandbox list`: Lists isolated sandboxes with status, branch, and age.
- `sandbox report --run-id <runId>`: Regenerates and prints the sandbox report.
- `sandbox clean --run-id <runId>`: Deletes the sandbox clone and keeps its metadata and report.
- `sandbox promote --run-id <runId> [--run-id <runId> ...] [--run-ids <id1,id2,...>] [--dry-run] [--interactive]`: Merges an eligible completed sandbox run into its feature branch, re-runs gates/judge/review on the merged result, and records `ship-ready` or `pending-eval` in sandbox metadata/report; never pushes or opens a pull request. A conflicting merge aborts and restores the original branch; a failed post-merge evaluation leaves the merge pending. When a run records `ship-ready` (per run in multi-promote), an interactive promote (`--interactive` or a TTY stdin, never with `--unattended`) asks `Remove the sandbox clone for run "<runId>" now? [y/N] (default: no)`; only `y`/`yes` removes the clone like `sandbox clean` (metadata/report retained), any other answer keeps it and prints the exact `sandbox clean --run-id <runId>` follow-up. Non-interactive promotes never prompt, keep the clone, and print that follow-up. A refused, conflicted, or `pending-eval` promotion never offers removal. Multi-promote (repeated `--run-id` or one `--run-ids` list) promotes several finished sandboxes sequentially in the order given, reusing the single-sandbox eligibility and post-merge evaluation per run; it stops at the first refusal, conflict, or failed (`pending-eval`) evaluation, earlier promotions remain in place, later runs are not attempted, and the command exits non-zero. Ship only after multi-promote records `ship-ready`, via `sdw-ship-pr` (Step 8).
- `task next [--run-id <runId>] [--json]`: Dispatches the next ready DAG task and emits its dispatch envelope (subagent mode).
- `task finish --run-id <runId> --task <taskId> --evidence <evidencePath>`: Validates the dispatched task's evidence, accepts it, then saves it with one scoped checkpoint commit plus the tag `sdw-checkpoint-{runId}-{taskId}` (opt out: `--no-task-checkpoint`; second-pass runs keep their single `refine(...)` commit; an explicit `noChange` completion instead records `HEAD` with no commit, tag, or worktree integration).
- `task abandon --run-id <runId> --task <taskId> --reason <text>`: Returns the dispatched task to the queue after a lost or failed worker.
- `score submit --run-id <runId> --verdict <path>`: Submits the Step 5 judge verdict and applies the conformance score.
- `resume`: Resumes an interrupted or paused run from its last recorded step in `.sdw/state/{runId}.state.json`. A run whose steps all resolved but whose Step 8 delivery is still pending (`shipStatus: review_pending`/`awaiting_merge`, or a merge recorded `ok: false` after a refusal or an unobserved merge) re-drives Step 8 (push, review convergence, merge) for the existing pull request; a delivered run stays a no-op, including one whose merge was requested but never applied (`merge.ok: null`).
- `status`: Displays current execution progress, conformance score, and step status. When every step is completed/skipped it reconciles the terminal status to `completed`, clears superseded step errors (a tagged `stepFailure` recorded after the step `completedAt` is not superseded) and `blockedGate`, records `retroCommand`, and persists that state without changing `updatedAt` or the file mtime.
- `dag preview --spec <path> [--json]`: Prints the DAG plan for a specification without side effects (no run state, artifacts, or dispatches); `--json` emits pure JSON with task ids, dependencies, and file lists.

## Standalone Tools

- `fault-injection [--root <dir>] [--faults <catalog.json>] [--json] [--timeout-ms <ms>]`: Standalone fault-injection gate proving tests can fail for the right reason. This is not a `sdw_run.cjs` subcommand; invoke it directly as `node skills/sdw-run/scripts/fault_injection.cjs [--root <dir>] [--faults <catalog.json>] [--json]` (the catalog flag is `--faults`, no `--catalog` alias exists, default `<root>/.sdw/faults.json`). Each fault (`id`, project-relative `file`, exact `anchor`, `replacement`, `testCommand`, optional `expectTest`/`timeoutMs`/`requirement`) is applied only in an isolated copy of `--root` and restored byte-identically (SHA-256 pre/post hash check, `restored: true` in the `--json` report); the original working tree, including dirty or untracked files, is never mutated. Exit codes: `0` = all faults detected, `1` = at least one fault undetected, `2` = invalid fault or isolation failure (fail closed, no mutations). This repo's dogfood catalog at `.sdw/faults.json` seeds faults in its own critical gates, each proven detected by the existing suite. Not revived from spec 00018: the verifier agent, the scratch-worktree lifecycle, the `audit` command, and ship-blocking verdicts; 00116 is a lean successor (**not** a revival), because 00018 was excluded from the lean baseline as the Step 5 verdict plus Step 7 review already cover that ground, leaving only the hole that neither proves the tests themselves can fail. Standalone-first: not a default `sdw-run` gate in this delivery.

## One Specification Per Run

`sdw-run` executes exactly one specification. A queue of specifications belongs to [`sdw-batch`](../sdw-batch/SKILL.md), which delegates each item to `sdw-run run <spec>` and waits for it to finish. `sdw-batch` never refines: it skips specs already recorded as delivered, and refinement is always an explicit single-spec `sdw-run run <spec> --second-pass` call.

## Second Pass (`--second-pass`)

- Requires an already delivered spec (registry `completed`/`archived`, or a completed run with a delivery commit); otherwise it refuses with exit `1`.
- Steps 2 and 3 are skipped in favor of one `task-refine` task, and `task finish` accepts an empty `filesChanged` for it.
- Gap closure is the first mandate: each acceptance criterion is audited against the delivered code, tests, configuration, and docs, and missing, partial, or drifted behavior is implemented. Simplification and quality passes follow, inside the same specification scope.
- No code change: Steps 5-8 are `skipped`, the refinement report is written, and the command exits `0` with `refineOutcome: "no-change"`. This is honest only when every criterion already holds and no drift remains.
- Code change: scoring, review, and shipping run normally. The commit is `refine({slug}): second pass refinement`, and shipping runs only because that commit exists.
- Model selection: Honor the resolved model passed in the dispatch envelope, or default to `current`; this instruction is harness-agnostic and applies to every harness adapter without hardcoding model names.

## Dry Run vs Sandbox

- `--dry-run` is plan-only on `run`: validate the spec, print the plan, create nothing. Mutually exclusive with `--sandbox`.
- `--sandbox` clones the committed `HEAD` to `{sandboxDir}/{runId}/repo` (default `.sdw/sandbox`) on branch `sdw-sandbox/{runId}` using a shallow single-branch clone (`--depth 1 --single-branch`), removes the clone's `origin`, and runs every step against that clone. Uncommitted changes are excluded and recorded (`baselineDirty`).
- Sandbox delivery is forced off: no push, `scmProvider: none`, and `sdw-ship-pr --dry-run`. The source checkout and `.sdw/state` are never touched.
- Follow-up commands print absolute sandbox paths and `--root <clonePath>`. After every invocation the report at `.sdw/sandbox/{runId}/report.md` is refreshed and the `sandbox clean` command is proposed; nothing is deleted automatically, except a clone removed after an explicitly confirmed `y`/`yes` at the `ship-ready` promote prompt (see `sandbox promote` above).
- Sandbox dispatch prompts (task, judge, reviewer, fixer, and envelopes) open with a fence naming the absolute clone root as the exclusive write directory and working directory; writes to the source workspace, OS locations, or through the linked `node_modules` junction are prohibited, and sandbox evidence recording an escaping `filesChanged` path is rejected before any checkpoint commit.
- Coordinator workflow for parallel features: run each specification in its own parallel sandbox session (`run <specPath> --sandbox`, one separate agent session per sandbox, isolated clone and branch), discover finished runs with `sandbox list` and `sandbox report --run-id <runId>`, then multi-promote with repeated `--run-id` or one `--run-ids` list sequentially in the order given; multi-promote stops at the first refusal, conflict, or failed post-merge evaluation (`pending-eval`), earlier promotions are kept in place and no later promotion is attempted, then ship after promote once every run is `ship-ready`, via `sdw-ship-pr`.

## Steps

1. **Spec Ingestion & Derivation**
   Resolve project root and create isolated run state in `.sdw/state/{runId}.state.json`. If `useFeatureBranches: true`, activate feature branch (`feature/{specSlug}`); dirty trees are allowed and never block execution. If the spec is human-friendly, derive an agentic spec; if already formatted, skip derivation.
   - Run: `node skills/sdw-run/scripts/sdw_run.cjs run <specPath> [options]`
   - Done when: Run state exists on disk, branch is active, and derivation status recorded.

2. **Conduct Refinement Round**
   Walk decision tree paths for input bounds, failure recovery, and concurrency, producing a technical blueprint. In single-spec mode, query user via `ask_question` if ambiguous gaps remain. In batch mode, auto-resolve gaps using recommended defaults.
   - Done when: Decision gaps resolved, blueprint generated, and refinement artifact `{slug}-step-2.md` persisted.

3. **Decompose into DAG Tasks**
   Analyze complexity and emit DAG execution units with context prompts and dependency graphs. Classifier thresholds: low is 4 or fewer criteria (one unit), standard is between 5 and 10 criteria (two units), complex is more than ten criteria (>10, three to five units) or 3 touchpoints with 7 or more criteria; the cap is 5 units, and needing more than the cap refuses with `split-required tasks-needed=<n> cap=5` plus a split proposal naming two focused specifications (`<slug>-a` and `<slug>-b` with criteria and file partitions). Every plan records `execMode: sequential` with wave `levels` and per-task `parallelizable` flags (record-only; dispatch stays one task at a time), and run state records complexity, task count, dependencies, and execMode.
   - Done when: DAG tasks generated, and DAG artifact `{slug}-step-3.md` persisted.

4. **Implementation Execution (Sequential Subagent Dispatch)**
   In `subagent` mode (default), dispatch exactly one ready DAG task and pause with exit code 4. Each brief carries the `sdw-rules` simplicity constraints (minimum code, surgical scope, no unrequested features). For each envelope: spawn one subagent that reads the prompt file and executes it as written, wait for its report, then submit `task finish`. If the worker reports a non-`success` status or never returns, run `task abandon --reason` and dispatch again. In `command` mode, execute the configured subprocess in topological DAG order. Worktrees are command-mode only; subagent mode uses the primary tree with dispatch-baseline corroboration. Every accepted `task finish` immediately saves the task as one scoped commit of its `filesChanged` (message `task({specSlug}): {taskId}`) plus the checkpoint tag `sdw-checkpoint-{runId}-{taskId}`, so a crash or reset between tasks loses nothing; an explicit no-change completion (`noChange: true` with `noChangeReason`, a named passing test, and `status: "success"`, `filesChanged: []`) is accepted without a commit, tag, or worktree integration; `--no-task-checkpoint` opts out and `--second-pass` keeps its single `refine(...)` delivery commit. Once every task is accepted, run build and test verification gates.
   - Run: `node skills/sdw-run/scripts/sdw_run.cjs task next --run-id <runId>`
   - Done when: Every DAG task has accepted evidence, corroborated against its dispatch baseline and saved as a checkpoint commit plus tag (an explicit no-change completion is accepted without edits, commit, or tag), and build/test gates pass.
   - Exit codes: `4` dispatch pause (normal), `1` failure.

5. **Evaluate Conformance Score (LLM judge)**
   Score conformance with an LLM judge fenced to the acceptance criteria plus the generated diff — never transcripts. Per-criterion verdicts drive the score (`round(verified / total * 10)`); `scoring.judgeCriticity` sets strictness. `scoring.judgeMode` supports `"subagent"` (default), `"command"`, and `"host"`. In `"subagent"` mode, Step 5 emits a fresh-context judge envelope citing `sdw-rules` harness and qualitative dimensions, writes `step-5-judge.prompt.md`, pauses with exit code 5, and accepts structured verdict JSON through `score submit`. Zero criteria, an unavailable judge, or a malformed verdict fails closed at 0/10. Below `scoreMin` (default 9/10) triggers the re-implementation loop (exit code 2).
   - Run: `node skills/sdw-run/scripts/sdw_run.cjs score submit --run-id <runId> --verdict <path>`
   - Done when: The judge verdict covers every criterion and the derived score meets the threshold, with the scoring artifact `{slug}-step-5.md` persisted.

6. **Delivery Commit & Security Gate**
   Refuse delivery commit if Step 4 is incomplete, any task unaccepted, or any gate failed. Run pre-commit secret leak scan (`sdw-security-checks`) when enabled. Stage and commit only tracked spec files (accepted evidence `filesChanged` + `index.specs.md`); unrelated worktree changes are never staged. Per-task checkpoint commits already cover accepted files, so Step 6 commits what remains and records `HEAD` when nothing is left.
   - Done when: Step 4 quality guards pass, pre-commit security check passes, and scoped delivery commit exists.

7. **Delegated Code Review via sdw-code-review**
   Dispatch subagent or CLI runner for `sdw-code-review`; inspect generated report to advance to Step 8 or trigger fix iteration.
   - Run: `node skills/sdw-code-review/scripts/sdw_code_review.cjs run --target <root> [--base <ref>] --report <artifact> [--fix] [--json]`
   - `sdw-code-review` is the sole code review authority; no duplicated internal review instructions.
   - When remediation is required, delegate the findings batch to `sdw-fixer` through a subagent brief carrying the findings file and report path (`node skills/sdw-fixer/scripts/sdw_fixer.cjs run --findings <path> --report <path>`); reviewer and fixer stay separate, never self-approve. Every fixer brief requires a post-fix re-audit of the producers and consumers of every changed field/behavior, scoped to the fix delta, regression tests per finding, and an evidence summary stating which neighboring writers/consumers were re-checked. The same brief also requires a bounded same-class sweep of the same function/area for other shapes of the same defect class: fix any in-fence gap with a regression test, note out-of-fence suspicions in the summary only (not fixed), and list shapes-considered in the evidence summary.
   - Exhaustion recovery: when a submit at the iteration ceiling records `review_failed`, recover with `resume --run-id <id> --review-max-iterations <higher>` to re-dispatch a fresh reviewer at the same round; see [`references/orchestrator_protocol.md`](references/orchestrator_protocol.md) Step 7 for the full sequence and raise-vs-waiver guidance.
   - Done when: Report shows 0 blocking findings (`critical`/`warning`) or fix ceiling reached with residual recorded.

8. **PR Preparation, Delivery & Review Convergence**
   Delegate pull request preparation, pre-PR verification gates, remote publishing, SCM submission, and post-PR review convergence to `sdw-ship-pr`. Pass active run ID, specification slug, and CLI options (`--push`, `--poll-pr`, `--dry-run`). Shipping through `sdw-ship-pr` includes the constitution hook: when `constitution.enabled` is true, it runs `sdw-project update --spec <slug>` in the pre-PR gates and includes the changed constitution files in the delivery commit.
   - Run: `node skills/sdw-ship-pr/scripts/sdw_ship_pr.cjs --run-id <runId> --spec <specSlug> [options]`
   - Done when: `sdw-ship-pr` completes with exit code 0, delivery outcome is recorded in `.sdw/state/{runId}.state.json`, and specification is marked completed in index.

## References

- Architecture, batch protocol, and step artifacts persistence: [`references/orchestrator_protocol.md`](references/orchestrator_protocol.md)

