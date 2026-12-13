# sdw-run Orchestrator Protocol & Architecture Reference

This reference details the internal lifecycle and contracts of the `sdw-run` orchestrator.

## 1. Run State Lifecycle (`.sdw/state/{runId}.state.json`)

Each execution session is completely isolated within a dedicated JSON state file.

```json
{
  "orchestrator": "sdw-run",
  "runId": "run-1729300000-feature",
  "specSlug": "feature",
  "specPath": ".sdw/specs/feature.spec.md",
  "projectRoot": "L:/source/project",
  "status": "in_progress",
  "currentStep": 1,
  "totalSteps": 8,
  "createdAt": "2026-10-18T23:00:00.000Z",
  "updatedAt": "2026-10-18T23:05:00.000Z",
  "baseCommit": "38a7c1...",
  "deliveryCommit": null,
  "branch": "feature/00040-example",
  "baseBranch": "master",
  "branchReused": false,
  "branching": {
    "strategy": "gitflow",
    "source": "config",
    "featurePrefix": "feature/",
    "featureBranch": "feature/00040-example",
    "workBranch": "develop",
    "integrationBranch": "develop",
    "updateWorkBranch": true,
    "syncWorkBranchAfterMerge": true,
    "pushSyncedWorkBranch": false
  },
  "branchingSync": null,
  "score": 9,
  "scoreIteration": 1,
  "reviewIteration": 1,
  "dagTasks": [],
  "steps": {
    "1": { "name": "derivation", "status": "completed", "output": {} },
    "2": { "name": "grilling", "status": "completed", "output": {} },
    "3": { "name": "dag_generation", "status": "completed", "output": {} },
    "4": {
      "name": "implementation",
      "status": "completed",
      "output": {},
      "dispatch": { "activeTaskId": null, "sequence": 2, "dispatchedAt": null, "baseline": { "dirty": [], "hashes": {} }, "abandonments": [] },
      "tasks": {
        "task-1": { "status": "completed", "filesChanged": ["src/a.ts"], "acIds": ["AC1"], "summary": "...", "commitSha": "9f2c41...", "checkpointTag": "sdw-checkpoint-run-1729300000-feature-task-1" }
      },
      "gates": { "build": { "status": "passed", "exitCode": 0 }, "test": { "status": "passed", "exitCode": 0 } }
    },
    "5": { "name": "scoring", "status": "completed", "output": {} },
    "6": { "name": "delivery_commit", "status": "completed", "output": {} },
    "7": { "name": "code_review", "status": "completed", "output": {} },
    "8": { "name": "pr_preparation", "status": "completed", "output": {} }
  },
  "errors": []   // entries: { step, timestamp, error, stepFailure?, warning? }; a completed/skipped step supersedes only its own step failures recorded at or before its completedAt
}
```

Completion reconcile: when every step is `completed`/`skipped`, `reconcileCompletedState` and `updateStepState` set the terminal `status` to `completed`, clear `blockedGate`, and drop superseded step errors (pinned step errors, and `stepFailure` entries whose `timestamp` is at or before the step `completedAt`). A tagged `stepFailure` recorded after `completedAt` is not superseded; `sdw-ship-pr` records such a later failed attempt by downgrading `steps[8].status` and the run `status` to `failed`, so the entry stays visible. `status` persists this reconcile without changing `updatedAt` or the file mtime. Warning entries are preserved. `resume` is the exception to the no-re-execution reconcile: when every step resolved but Step 8 delivery is still pending (`shipStatus: review_pending`/`awaiting_merge` at top level or in `steps[8].output`, or a merge recorded `ok: false` after a refusal or an unobserved merge), `resume` re-drives Step 8 (push, review convergence, merge) for the existing pull request instead of declaring the workflow complete; a delivered run stays a no-op, including one whose merge was requested but never applied (`merge.ok: null`: review convergence disabled, no pull request, SCM provider disabled) and legacy records carrying neither marker.

## 2. 8-Step State Machine

1. **Derivation:** Identifies whether the spec is already agent-ready (EARS ACs, DoR, YAML frontmatter). Skips derivation if ready; otherwise reformulates human stories.
2. **Grilling:** Walks the decision tree covering input bounds, failure scenarios, and concurrency. Auto-resolves known gaps or prompts user via `ask_question` with recommended defaults. When `enableTestingFeatures` is false, test plan requirements and test target files are omitted from the generated blueprint.
3. **DAG Generation:** Analyzes complexity (AC count, touchpoints, blueprint files) and decomposes requirements into execution units. Classifier thresholds: low is 4 or fewer criteria (one unit), standard is between 5 and 10 criteria (two units), complex is more than ten criteria (>10, three to five units) or 3 touchpoints with 7 or more criteria; the cap is 5 units, and exceeding it refuses with `split-required tasks-needed=<n> cap=5` plus a split proposal naming two focused specifications. Every plan records `execMode: sequential` with wave `levels` and per-task `parallelizable` flags; `parallelizable` is record-only and never admits concurrent dispatch. When `enableTestingFeatures` is false (default), test author tasks and test segregation are omitted, generating direct implementation tasks only.
4. **Implementation Dispatch:** Sequentially dispatches one DAG task at a time to a single worker, with a complete brief (criteria, scope fence, prohibitions, evidence contract) instead of the orchestrator's transcript. When `enableTestingFeatures` is false, test suite execution gates are skipped and recorded as skipped in the run state. Every accepted task is checkpointed immediately: one scoped commit of its `filesChanged` plus the tag `sdw-checkpoint-{runId}-{taskId}`.
5. **Conformance Scoring:** An LLM judge fences the criteria plus the generated diff, emits a 0-10 score with per-criterion verdicts. If the score is below threshold (default 9/10), feedback triggers the re-implementation loop.
6. **Delivery Commit:** Creates an atomic, structured git commit for verified code. It remains the delivery commit after the per-task checkpoints and aggregates whatever they did not already commit.
7. **Delegated Code Review via sdw-code-review:** Dispatches subagent or CLI runner for `sdw-code-review`; inspects the generated JSON report (`passed`, `errorCount`, `warningCount`, `suggestionCount`, `findings`) to advance to Step 8, iterate surgical fixes (up to 3 attempts with security gate and scoped fix commits), or pause on residual blocking findings. `sdw-code-review` is the sole review authority.
8. **PR Preparation, Delivery & Code Review Convergence:** Assembles pull request metadata, marks the spec completed, pushes the active branch to remote origin (when `--push` or `pushDelivery` enabled), opens or reuses the pull request via the SCM provider contract, and executes the post-delivery review convergence loop (monitoring CI checks and automated code reviews to fix comments until green).

## 3. Batch Execution Lives in sdw-batch

`sdw-run` executes exactly one specification per run. Specification queues are owned by [`sdw-batch`](../../sdw-batch/SKILL.md), which creates `.sdw/state/batch-{batchId}.json`, invokes `sdw-run run <spec>` for each item, waits for the exit code, and advances. Manifest schema, pause/resume continuity, and failure policy: [`sdw-batch/references/batch_protocol.md`](../../sdw-batch/references/batch_protocol.md).

Harness reload record: when `sdw-batch` delegates an item after the harness surface changed, it passes `harnessReload` (`{ previousSlug, changedFiles, atHead }`) to the run; `sdw-run` records it verbatim in run state (`state.harnessReload`) and renders it in the Step 2 artifact, and a resume preserves the stored record; in host-driven mode the host must re-read the changed skill files listed in `harnessReload.changedFiles` (reload them into context) before dispatching the next item's first task, while in unattended command mode the record suffices because workers are fresh subprocesses.

## 4. Branch & Worktree Strategy Protocol

Configurable feature branch activation and per-task isolated git worktrees:

### Feature Branch Lifecycle (`useFeatureBranches: true`)
- **Activation:** No working-tree cleanliness gate. Execution proceeds independently of git state; dirty trees never block, refuse, or halt a run.
- **Naming:** `branching.featurePrefix` + `specSlug` (default `feature/<specSlug>`).
- **Start Lane:** From `branching.workBranch` when it is a non-empty branch distinct from `branching.integrationBranch`; a null work lane, or one equal to the integration lane, starts from the checked-out branch (trunk behavior). With `branching.updateWorkBranch`, the work lane is fetched and fast-forwarded first.
- **Switch/Reuse:** If the feature branch already exists, switches to it and marks `branchReused: true`. Otherwise, creates and switches to it from the start lane. Resuming on the feature branch reuses it in place without checkout, fetch, or fast-forward.
- **Metadata:** Records `branch`, `baseBranch`, `branchReused`, and `branching` (strategy, source, prefix, feature branch, lanes, flags) in state. The Step 8 PR payload includes `head: branch` and `base` resolved by `sdw-ship-pr` from `branching.integrationBranch` (falling back to the detected base branch).
- **Configuration:** Presets (`trunk`, `github`, `develop`, `gitflow`, `gitlab`) and explicit overrides are documented in [`sdw-config/references/config_spec.md`](../../sdw-config/references/config_spec.md).

### Per-Task Worktree Lifecycle (`useWorktrees: true`)
- **Preconditions:** Verifies git availability, repository initialization, and writability of `.sdw/worktrees/`.
- **Trivial Skip Rule:** If the plan is a single unit (one task, or one test/implementation pair) or complexity is `low` or `simple`, skips worktree creation (`reason: "single low-complexity task"`); standard and complex multi-unit plans create worktrees.
- **Creation:** For each DAG task, creates an exclusive worktree:
  `git worktree add .sdw/worktrees/{runId}/{taskId} -b task/{runId}/{taskId} HEAD`
- **Execution & Integration:** Subagent implements in the worktree. Changes are committed inside the worktree (`task({specSlug}): {taskId}`) and integrated into the primary working tree via `git cherry-pick <commitSha>`. The integration commit is tagged `sdw-checkpoint-{runId}-{taskId}`; no second checkpoint commit is created.
- **Conflict Handling:** Cherry-pick conflicts halt execution with exit code 1; the conflicted worktree is preserved for operator inspection.
- **Clean Removal:** Once integrated, removes worktree via `git worktree remove` and deletes task branch via `git branch -d`.
- **Overrides:** `--no-worktrees` and `--no-feature-branch` flags override configuration for the current run.

### Working Tree Preservation & Zero Work Loss
- **No Resets:** Never run `git reset --hard` or `git clean -fd` to clear dirty working-tree state. Dirty trees never block or refuse execution.
- **Surgical Staging:** Checkpoint commits (Step 4), delivery commits (Step 6), and fixer commits (Step 7/8) stage only task-owned files (`filesChanged` from evidence). Unowned files, including newly created specifications in `.sdw/specs/` or WIP edits authored by humans or other agents, must remain untouched in the working tree.
- **Safe Stash and Restore:** When switching branches or checking out refs where git requires a clean working tree, unowned modifications must be stashed (`git stash push -u -m "sdw-run-preserve-..."`) or saved to a temporary backup branch and restored immediately upon completion.

## 5. Step Artifacts Persistence Protocol

Intermediate outputs of human-auditable steps (2, 3, 5) are persisted as human-readable Markdown files:

### Directory Layout & Filename Convention
- **Directory:** `{stateDir}/{slug}/{runId}/` (e.g. `.sdw/state/00014-sdw-run-step-artifacts-persistence/run-1792400000000-00014-sdw-run-step-artifacts-pe/`)
- **Naming:** `{slug}-step-{N}.md` (e.g. `00014-sdw-run-step-artifacts-persistence-step-2.md`, `...-step-3.md`, `...-step-5.md`)
- **State Linkage:** Run state records `state.artifactsDir` and `state.steps[N].artifact` with forward slashes relative to project root.

### Scope & In-Scope Steps
- **Step 2 (Refinement):** `{slug}-step-2.md` contains metadata header, `## Decision Gaps & Resolutions` table, `## Decision Tree Walk` summary, and `## Refined Spec Snapshot`.
- **Step 3 (DAG Generation):** `{slug}-step-3.md` contains metadata header, `## Complexity Analysis`, `## Task Decomposition` table, and `## Task Context Prompts` blocks.
- **Step 5 (Conformance Scoring):** `{slug}-step-5.md` contains metadata header, `## Implementation Summary`, `## Conformance Score` evaluation, `## Verified Acceptance Criteria`, `## Failing Acceptance Criteria`, and `## Feedback`.
- **Step 7 (Delegated Code Review):** `{slug}-step-7.md` is the `sdw-code-review` Markdown fix-plan report (header, findings table, detailed findings, fix plan) written via `--report`.
- **Excluded Steps:** Steps 1, 4, 6, and 8 do not emit step artifacts.

### Resumption & Overwrite Policy
- **Resumed Runs:** Reuses the existing `artifactsDir` from run state.
- **Step Re-execution:** Rewrites the existing step artifact deterministically within the same run.
- **Failure Policy:** Persistence is best-effort. Failures log a warning, record an error prefixed `Artifact persistence warning:` in `state.errors`, and continue workflow execution without changing run status.

## 6. Sequential Subagent Dispatch & Evidence Gate (Spec 028, supersedes Spec 015 handoff)

Step 4 turns each DAG task into a dispatched worker. Exactly one task is in flight at a time; the CLI is the sequencer and never spawns agents itself.

### Modes of Execution
- **Subagent Mode (`implementation.mode: "subagent"`, Default):**
  - `task next` renders `task-{taskId}.prompt.md`, records the dispatch, and returns one envelope.
  - Step 4 sets the run to `paused`, Step 4 to `awaiting_implementation`, and exits with code `4` (normal pause, not an error).
  - The host agent spawns exactly one worker for the envelope, waits for it, and submits `task finish`.
  - `task abandon --reason` releases a lost worker's task back to `pending`.
- **Command Mode (`implementation.mode: "command"`):**
  - Executes configured subprocess `implementation.command` sequentially in topological DAG order.
  - Substitutes tokens: `{taskId}`, `{promptFile}`, `{evidenceFile}`, `{workingDir}`, `{targetRoot}`, `{cwd}`, `{slug}`.
  - Sanitizes environment using allowlist (`PATH`, `HOME`, `USERPROFILE`, `SYSTEMROOT`, `TEMP`, `TMP`, etc.) and injects `SDW_*` variables.
  - Corroborates task changes and evidence on zero exit status; creates no dispatch state.

### Target-File Resolution (Step 3)
- Resolution order: the Step 2 blueprint `targetFiles`, an explicit `targetFiles` option, the paths the specification names in backticks plus its `New files` declaration, then a known real-file bucket named by the skill it describes (`run`, `config`, `router`, `spec`).
- The resolved set is then unioned with every slash path an acceptance criterion names in backticks and with a repo-root `*.md` file an acceptance criterion names (root docs must already exist), when the governing clause does not prohibit updating the file, so an explicitly named production or documentation file is never missing from the fence. Slash paths named only outside acceptance criteria (Evidence, examples, fenced blocks) do not seed this union.
- Documentation targets join the same production-file budget, so a documentation-heavy specification can reach the five-unit cap and be refused with a split proposal.
- A bucket is accepted only when every file it names exists in the target repository. A missing bucket file refuses the plan: `DAG plan refused (missing-target-file)` names the rule and the missing paths, Step 3 records `failed`, and no task is dispatched.
- No target path is ever synthesized from the slug. A specification that names no path and declares no new file plans no file fence and records the warning instead.

### Dispatch Commands
- **DAG Preview:** `node skills/sdw-run/scripts/sdw_run.cjs dag preview --spec <path> [--json]` prints the plan (complexity, `execMode: sequential`, tasks with dependencies, levels, parallelizable flags, and file lists) without side effects: no run state, artifacts, branches, or dispatches. `--json` emits pure JSON on stdout. A missing specification exits non-zero naming the path; an over-cap plan prints the split proposal.
- **Dispatch:** `node skills/sdw-run/scripts/sdw_run.cjs task next --run-id <runId> [--json]`
  - Rejects a second dispatch while one is in flight, naming the active task.
  - Rejects dispatch when every pending task is blocked, naming the missing dependency.
  - Reports exhaustion (and prints the `resume` command) once every task is `completed`.
- **Envelope:** `runId`, `specSlug`, `taskId`, `title`, `status`, `sequence`, `promptFile`, `promptBytes`, `evidenceFile`, `specPath`, `workingDir`, `acIds`, `dependencies`, `harness` (adapter, resolved model, resolved effort), `subagentBrief`, `finishCommand`.
- **Abandon:** `node skills/sdw-run/scripts/sdw_run.cjs task abandon --run-id <runId> --task <taskId> --reason "<why>"`
  - Returns the task to `pending`, appends to `steps["4"].dispatch.abandonments`, clears the active dispatch.

### Task Finish Subcommand
- **Command:** `node skills/sdw-run/scripts/sdw_run.cjs task finish --run-id <runId> --task <taskId> --evidence <evidencePath>`
- **Dispatch Gate:** Only the dispatched task may be finished; anything else is rejected with code 1 naming the active task.
- **Validation Rules:**
  - `taskId`: Must match target DAG task.
  - `status`: Required; `success`, `partial`, `failed`, or `blocked`. Only `success` is accepted.
  - `acIds`: Non-empty subset of the dispatched task's assigned ACs; evidence claiming criteria assigned to any other task (pending or completed) is rejected and the task stays dispatched.
  - `filesChanged`: Array of project-relative paths (no absolute paths, no `..` traversal, no `.git/`), files must exist on disk or be git-tracked deletions. Non-empty normally; it may be `[]` only when the evidence sets `noChange: true` with a non-empty `noChangeReason`, at least one named passing test, and an explicit `status: "success"` (a missing or null `status` is rejected); such a completion creates no checkpoint commit, tag, or worktree integration.
  - `tests`: Optional or empty array `[]` for non-testable tasks (e.g. docs, configs). Each entry is `{ name, status, command, result }`; `name` must be a non-empty string and `status` must be one of `passed`, `failed`, `skipped`.
  - `summary`: Non-empty string.
- **Change Corroboration:** Dispatch records a baseline of the already-dirty paths with a SHA-256 of each. In the primary tree, at least one `filesChanged` path must be dirty now and either clean at dispatch or with different content, so edits inherited from an earlier task never corroborate. Non-git workspaces fall back to existence. Empty worktrees in worktree mode are rejected with code 1, except an explicit `noChange` completion (validated per the `filesChanged` rule above): it is accepted without corroboration and its task worktree and branch are removed (or recorded under `state.worktrees` for pruning when git refuses).
- **DAG Dependency Gate:** Rejects completion if upstream DAG dependencies are not yet completed.

### Per-Task Checkpoint Save
- After acceptance, the orchestrator immediately saves the task in the primary tree instead of waiting for Step 6: one scoped commit of the corroborated `filesChanged`, message `task({specSlug}): {taskId}`.
- Scope is the Step 6 set: the same `isScopedExcluded` rules apply, so `.sdw/state/`, `.sdw/worktrees/`, `.sdw/sandbox/`, `.git/`, absolute paths, and `..` traversal are never committed. Unrelated dirty files stay uncommitted.
- The commit is tagged `sdw-checkpoint-{runId}-{taskId}` (`git tag -f`). The tag is the crash and reset recovery pointer: `git show <tag>:<path>` recovers accepted file content, and `git tag --list "sdw-checkpoint-*"` matches completed tasks in state.
- `steps[4].tasks[taskId]` records `commitSha` and `checkpointTag`. A task that accepted no file change (second-pass no-change, or an explicit `noChange` completion per the Task Finish Subcommand rules) records `HEAD`, gets no tag, and creates no worktree integration; in worktree mode its worktree and branch are removed (or recorded for pruning) either way.
- Worktree mode tags the cherry-picked integration commit (`HEAD` after integration) rather than creating a second commit, so the tag points into the accepted primary-branch history instead of the pre-integration worktree SHA; that worktree SHA stays recorded under `state.worktrees`.
- **Second pass excluded:** `--second-pass` runs keep a single `refine({slug}): second pass refinement` Step 6 commit, so `deliveryCommitCreated` still describes the refinement save.
- **Opt out:** `--no-task-checkpoint` skips the checkpoint commit and tag; the Step 6 delivery commit then remains the only save and `commitSha` records `HEAD` at acceptance.
- **Fail closed on the commit, warn on the tag:** a git failure creating the checkpoint commit rejects the task (`task finish` exits `1` with the git error) and leaves it dispatched for retry, because the work is still uncommitted and a retry can corroborate it. Once the commit exists (or, in worktree mode, the cherry-pick landed), committed work can never be re-corroborated, so a tag that cannot be written only warns: the task is accepted with its commit SHA recorded and `checkpointTag: null`.
- **Security gate first:** the same pre-commit secret scan as Step 6 runs before worktree integration and before the checkpoint commit when `securityChecksEnabled` is on (and `--skip-security` is absent), scanning the task worktree when worktrees are in use and the primary tree otherwise. A finding rejects the task with the scanner's exit code, creates no commit, cherry-pick, or tag, records `steps[4].securityGate`, and leaves the task dispatched so the worker can remove the secret.
- Worker prompts still forbid git mutation: the orchestrator owns this save, as it owns Step 6.

### Dispatch Prompt Contract
Sections in order: `## Task Context`, `## Worker Environment Determinism`, `## Description`, `## Assigned Acceptance Criteria`, `## Remaining Acceptance Criteria (do not regress)`, `## Target Files`, `## Scope Fence`, `## Dependency Context`, `## Prior Partial Progress`, `## Implementation Rules (sdw-rules)`, `## Test Discipline`, `## Prohibited Actions`, `## Evidence Schema`, `## Report Contract`, `## Finish Command`. Dependency context and prior progress are omitted when empty.

Every prompt opens its rules section by requiring the worker to load the shared `sdw-rules` skill (installed under `.agents/skills/sdw-rules/` or `skills/sdw-rules/`); the bullets that follow are a summary, never a replacement.

Prohibitions carried by every prompt: no `git commit`/`push`/`branch`/`checkout`/`worktree`/`tag`; no subagent spawning; no edits outside the scope fence; no edits to run state, prompt files, or the specification; no unexecuted test claims; no `status: "success"` while a criterion is unmet.

**Worker environment determinism (RETRO-104, Spec 00122):** every generated worker prompt (task test-author and implementation roles via `renderTaskPrompt`, judge via `buildJudgePrompt`, reviewer via `buildReviewerPrompt`, fixer via `buildFixerPrompt`) carries the shared `## Worker Environment Determinism` block from `worker_environment.cjs`: run commands on the repo-pinned Node 22 by sourcing nvm and running `nvm use` (via `.nvmrc`, `NVM_DIR`/`nvm.sh` where present), never the newest installed Node; for nested test invocations, strip the inherited `NODE_TEST_CONTEXT` (unset it) so an outer `node --test` runner cannot corrupt nested runs; and if `memo` is absent (missing or not on PATH), record a skip for the memo step instead of silently skipping it. Host briefs must not need to re-inject these three corrections per dispatch, and where the harness supports explicit environment specification, set them deterministically instead of relying on the prompt text.

### Sequential Worktree Integration
- Task worktrees are created in `command` mode only; subagent mode records `worktreeSkipReason` and uses the primary tree.
- In worktree mode, task worktrees branch sequentially from latest primary tree `HEAD`.
- Task changes are committed inside the worktree (`task({specSlug}): {taskId}`).
- The commit is cherry-picked into the primary tree.
- On success, the worktree and branch are removed (`git worktree remove` and `git branch -D`).
- On conflict, execution halts with code 1 and preserves the worktree for inspection.

### Build & Test Verification Gates
- **Focused first, full last:** while iterating, a worker runs only the focused check for the files it touched (the covering test file, a single case, or `node --check` for syntax); it escalates to the full suite only for shared helpers, multi-task areas, or gate fixes outside task scope, recording the run and reason in evidence `tests`, and it runs the full suite once before reporting. The orchestrator runs the full suite once at the gates below.
- Once all DAG tasks complete, verification gates execute:
  - `verification.buildCommand` (default `npm run build`), enabled by `requiredBuild`.
  - `verification.testCommand` (default `npm test`), enabled by `runAllTests`.
- Supports automated surgical fix loop (up to 3 attempts) with pre-commit secret leak scan.
- Gate failures halt execution and record failed gate status in `state.steps[4].gates`.

#### Fault Injection Gate (standalone-first, spec 00116)
- **Anchor:** `node skills/sdw-run/scripts/fault_injection.cjs [--root <dir>] [--faults <catalog.json>] [--json] [--timeout-ms <ms>]` (catalog flag is `--faults`, default `<root>/.sdw/faults.json`; no `--catalog` alias). This repo's dogfood catalog at `.sdw/faults.json` seeds 4 faults in its own critical gates (score gate, AWS secret pattern, `scoreMin` range, doctor line budget), each proven `detected` by its named `testCommand`.
- **Integration order:** standalone command first. Fault injection is **not** a default `sdw-run` gate in this delivery (no Step 4/5 wiring); wiring it after Step 4 evidence acceptance and before Step 5 scoring is a follow-up decision after the standalone anchor proves itself on this repo's own suite.
- **Detection rule:** a fault is `detected` only when its `testCommand` exits non-zero **and** at least one named test failure is recorded (optional per-fault `expectTest` must additionally appear among the failures). Exit `0`, or a non-zero exit with no named test failure (for example a syntax error in the fault itself), is `undetected`: the gate exits `1` and names the requirement as unverified in the report/console. A module-resolution failure (`Cannot find module` / `ERR_MODULE_NOT_FOUND` / `MODULE_NOT_FOUND`) is never a named test failure: it proves the isolated copy is incomplete and is `undetected`, even though the runner names the test file that failed to load.
- **Isolation exclusions:** the isolated copy of `--root` excludes `.git`, `node_modules`, and `.sdw/state` / `.sdw/sandbox`. A consumer test that loads an installed dependency therefore fails to load in the copy; see the detection rule above, such a load failure is `undetected`, never proof of detection.
- **Fail-closed edges:** a missing or ambiguous anchor (0 or 2+ occurrences), a missing target file, a malformed fault/catalog/option (unknown arguments or options, including `audit`/`--audit`, are rejected), or an isolation/copy failure is reported `invalid` and exits `2` with zero mutations to the original working tree; no scoring or shipping proceeds on a skipped fault. Every applied fault is restored in its isolated copy with a SHA-256 hash check (`restored: true`); the original tree is never written.
- **Exit codes:** `0` = all faults detected, `1` = at least one fault undetected, `2` = invalid fault or isolation failure (fail closed, no mutations). The `--json` report carries per fault `{ id, file, anchor, replacement, testCommand, exitCode, failingTests, detected, restored, durationMs }` (plus hash fields) and a detected/undetected/invalid summary.

### LLM-Judge Conformance Scoring (Step 5, Spec 027 & Spec 00075)
- The static evidence-count formula is gone. Scoring is delegated to an LLM judge invoked with a fenced context: the acceptance criteria plus the generated diff, never transcripts.
- **Judge execution mode:** `scoring.judgeMode` in `.sdw/config.json` supports values `"subagent"` (default), `"command"`, and `"host"`.
  - **Subagent judge (`judgeMode: "subagent"`):** Step 5 emits a structured subagent dispatch envelope (`type: "judge"`, `role: "conformance_judge"`) referencing the active skills harness root (`skillsRoot`) and `sdw-rules` (`skills/sdw-rules/SKILL.md` and `references/anti_patterns.md`). The prompt includes acceptance criteria, diff, touched files list, and explicit qualitative evaluation dimensions (code quality, soundness, best practices, performance, redundancy, simplicity/YAGNI). The fresh-context judge returns structured verdict JSON with per-criterion verdicts, overall score, and `qualitativeFindings`. Step 5 pauses with exit code `5` awaiting verdict submission via `sdw-run score submit`.
  - **Command mode (`judgeMode: "command"`):** Executes `scoring.judgeCommand` (or env `SDW_JUDGE_COMMAND`) as an external subprocess.
  - **Host mode (`judgeMode: "host"`):** Preserves legacy behavior where Step 5 pauses for the host agent itself to review `step-5-judge.prompt.md` and submit the verdict.
- **Verdict contract:** integer `score` 0–10 plus a `verdicts` array covering every criterion exactly once with `verified`/`failed` and non-empty `evidence`, plus `qualitativeFindings` (required for fresh-context subagent judges, optional for external judge commands and test stubs). The score is derived from the per-criterion verdicts (`round(verified / total * 10)`); a divergent reported score is recorded as `judge.scoreMismatch`.
- **Criticity:** `scoring.judgeCriticity` = `permissive` | `strict` | `perfectionist` (default `strict`), quoted in the judge prompt with its rubric.
- **Fail closed:** 0 criteria scores 0/10 without invoking the judge; an unavailable judge command, a missing verdict file, or a malformed verdict scores 0/10 with an actionable error and exit code 2.
- Diff context is capped at 120000 bytes with an explicit truncation marker.
- **Split-judge completion for truncated diffs (`diffTruncated: true`, Spec 00119):**
  - When `diffTruncated` is true, the host may dispatch supplementary fresh-context judge(s) fenced to disjoint criterion subsets, each supplementary judge receiving only its subset diff. The primary Step 5 judge is not one of those subset judges (see the disjointness bullet below).
  - **Disjointness with the primary Step 5 judge:** the primary Step 5 prompt (`step-5-judge.prompt.md`) covers every criterion, so its verdict covers every criterion too (criteria beyond the truncation point come back `failed` from the visible diff alone) and a full-coverage primary verdict is never merged as-is beside a supplementary part: the merge rejects every criterion the supplementary part also judged. Make the primary part disjoint before merging by exactly one of: (a) **slice the primary verdict deterministically** with `node skills/sdw-run/scripts/score_evaluator.cjs slice --in <step-5-judge.verdict.json> --ids <ids the primary part keeps> --out step-5-judge-subset-primary.verdict.json` (exported `scoreEvaluator.sliceVerdictToIds(verdict, ids)`; exits `0` on success, `1` when an id is unknown, duplicated, or absent from the verdict, `2` on usage or unreadable/malformed input, and removes a stale `--out` on failure), then merge the sliced primary file; slicing only drops entries and never edits a verdict value or its evidence, and the sliced part's `notes` and `qualitativeFindings` carry through the merge; or (b) **re-emit the head subset as its own labelled part**: discard the full-coverage primary verdict, emit the head subset with the subset emitter (`--label primary --ids <visible ids> --files <visible files>`), dispatch a fresh judge from its `step-5-judge-subset-primary.prompt.md`, and merge the `step-5-judge-subset-primary.verdict.json` it writes. In option (a), the `--diffs` entry for the sliced primary part is the capped `step-5-judge.diff.txt` that the primary judge actually saw (never the uncapped full diff: its truncation provenance is what the guard checks), and in option (b) it is the emitted head-subset diff file `step-5-judge-subset-primary.diff.txt`. The ids the primary part keeps must be exactly the complement of every criterion supplied to any supplementary part. Slicing fixes only primary-versus-supplementary duplication: a criterion supplied to two supplementary parts (partial overlap between supplementary subsets) is still rejected, as is any other duplicate. Part order affects neither coverage nor the derived score (supplementary-first is valid), but `--diffs` must list each part's visible diff in the same order as `--parts`, and `notes`/`qualitativeFindings` joins follow part order.
  - Merge the subset verdicts mechanically before `score submit` with `scoreEvaluator.mergeSplitVerdicts(parts, { acs })` (supplying `visibleDiffs`, and `uncappedDiffText` when available, for the coverage-by-provenance guard below), deriving the score from the merged per-criterion verdicts instead of trusting any subset score.
  - Each criterion is judged exactly once by a fresh judge across the disjoint subsets, and the merge rejects overlaps, missing coverage, unknown ids, and malformed entries with `data: null`.
  - No criterion may be host-judged: the host must not host-judge any criterion, including criteria whose hunks sit beyond the truncation point.
  - Record the split in the merged verdict `notes` (the split note must record the split in `notes`), and submit the merged verdict through the normal `score submit` contract so `validateVerdict`/`applyVerdict` remain the only scoring derivation.
  - **Subset-diff convention (supplementary judges):** the written `step-5-judge.diff.txt` is capped at 120000 bytes and is never a carve source. When `diffTruncated` is true Step 5 also emits the full uncapped diff as `step-5-judge-uncapped.diff.txt` beside it (recorded as `judgeUncappedDiffPath` in the Step 5 output) at capture time; carve each subset from that uncapped artifact, or, if it is absent, from the full diff regenerated with `git diff <state.baseCommit>` captured at carve time (the same source `collectDiff` uses, frozen at Step 5 in the emitted artifact so a later regeneration cannot drift with `HEAD` or the worktree). Never reuse the capped `step-5-judge.diff.txt` as a subset diff, and never include another subset's criteria or hunks. That prohibition scopes to carving supplementary subset diffs only, not to attesting the primary part's own visible provenance: passing the capped `step-5-judge.diff.txt` as the sliced primary part's `--diffs` entry (option (a) above) is required, because it is the exact diff the primary judge saw. The recorded `judgeUncappedDiffPath` always names the artifact written by the Step 5 capture that produced the judged verdict: a later non-truncated Step 5 iteration deletes any stale `step-5-judge-uncapped.diff.txt` left by an earlier truncated iteration in the same run directory and records no `judgeUncappedDiffPath`, while a truncated iteration (re)writes the artifact at capture time and records that fresh path (a verdict reused from an earlier capture keeps that capture's recorded path, never a later capture's).
  - **Deterministic subset emitter:** emit each supplementary subset in the run directory beside `step-5-judge.prompt.md` with `node skills/sdw-run/scripts/score_evaluator.cjs subset --spec <specFile> --uncapped <step-5-judge-uncapped.diff.txt> --label <label> --ids <AC1,AC5> --files <file1,file2> --out-dir <runDir>` (omit `--files` only when the subset judge is supplied the whole uncapped diff; repeat per subset). It writes `step-5-judge-subset-<label>.criteria.txt` (only that subset's criteria), `step-5-judge-subset-<label>.diff.txt` (only that subset's hunks carved deterministically from the uncapped diff, in diff order), and `step-5-judge-subset-<label>.prompt.md`, exiting `0` on success, `1` when the subset is rejected (unknown or duplicate ids, unsafe label, requested file absent from the uncapped diff), and `2` on usage or unreadable input; on failure any stale artifacts for that label in `--out-dir` are removed. The emitted subset diff is itself capped at 120000 bytes with the explicit `... [diff truncated at 120000 bytes]` marker when the carve exceeds the cap (one oversized file section, or many files whose sections sum past the cap); the emitted prompt then carries the `TRUNCATED` header flag, its touched-files list names only files visible in the capped text, and `buildSplitSubsetArtifacts` data records `diffTruncated`/`diffBytes` for the capped carve. On failure the removal includes a previous iteration's `step-5-judge-subset-<label>.verdict.json`, and a successful (re-)emit likewise removes that previous verdict file, so only a verdict written for the fresh prompt can merge. `<label>` is a stable host-chosen slug per subset, e.g. `supp-a` (use `primary` for the head-subset part in the disjointness bullet above); the exported equivalent is `scoreEvaluator.buildSplitSubsetArtifacts(...)`. An optional `--skills-root <dir>` is forwarded to the subset prompt's `sdw-rules` citation (default `skills`, matching the primary prompt when no harness root is resolved).
  - **Supplementary dispatch prompt:** dispatch the supplementary fresh-context judge fenced to its subset criteria and subset diff files as its only data files (no other subset's criteria or hunks), have it write `step-5-judge-subset-<label>.verdict.json`, and use the emitter-written `step-5-judge-subset-<label>.prompt.md` (equivalently `scoreEvaluator.buildSupplementaryJudgePrompt(...)`) as the dispatch prompt: it restates the verdict output contract (one entry per supplied criterion, non-empty evidence, `qualitativeFindings`, and the subset note in `notes` naming the label), the criticity rubric (`scoring.judgeCriticity`), and the qualitative evaluation instructions (the `## Qualitative evaluation instructions (sdw-rules harness)` section: load and apply `sdw-rules` and its anti-patterns reference from the resolved skills root, and assess quality/correctness, best practices, performance, redundancy, simplicity/YAGNI, and file organization for the subset only), while the two data files carry criteria and hunks only. A hand-written supplementary dispatch prompt must restate that same contract, rubric, and qualitative instructions verbatim in substance; the primary Step 5 prompt guidance alone never reaches a supplementary judge.
  - **Deterministic merge anchor:** merge with `node skills/sdw-run/scripts/score_evaluator.cjs merge --spec <specFile> --parts <subset-verdict-a.json>,<subset-verdict-b.json> --diffs <subset-diff-a.txt>,<subset-diff-b.txt> --uncapped-diff <step-5-judge-uncapped.diff.txt> --out <merged-verdict.json>` (repeat `--parts` for more subsets; `--diffs` supplies exactly one visible diff file per part in `--parts` order and is required for a split-judge completion merge, and `--uncapped-diff` requires `--diffs`). It exits `0` after writing the merged verdict, `1` when the merge is rejected (descriptive errors on stderr), and `2` on usage, unreadable-input, malformed-JSON, or `--diffs` count errors. On any failure (`1` or `2`) a pre-existing `--out` file is removed so a stale merged verdict never survives a rejected merge; always gate submission on the exit code, never on file existence. When `--parts` keeps the primary judge's head verdicts it lists the sliced `step-5-judge-subset-primary.verdict.json` produced by the disjointness bullet above, never the unsliced full-coverage primary verdict file, and its `--diffs` entry is the capped `step-5-judge.diff.txt` the primary judge saw (option (a)) or the re-emitted `step-5-judge-subset-primary.diff.txt` (option (b)). Submit the written file with `sdw-run score submit --verdict <merged-verdict.json>`; the host never hand-merges verdicts or improvises an ad-hoc `node -e` merge. The same mechanical merge is exported as `scoreEvaluator.mergeSplitVerdicts(parts, { acs })` for programmatic hosts, with `visibleDiffs` for the provenance guard.
  - **Coverage-by-provenance guard:** with `--diffs`/`visibleDiffs` supplied, coverage is enforced by criterion id and by provenance: a part verdict counts only for a criterion that part was supplied (`criterionIds`, when attested programmatically, must match that part's verdict ids exactly), a `verified` verdict whose evidence cites no file visible in that part's diff (or cites no file at all when that diff is truncated or empty, or cites a line outside the visible hunks of a truncated diff) is rejected (visible hunks are the new-side lines actually present in that part's capped diff text, so a line past the truncation cut inside a partially shown hunk, or a line in a file whose hunks never became visible, is beyond truncation), and a `failed` verdict based solely on hunks beyond truncation in that part's visible diff is rejected instead of silently counting an invisibility failure. Omitting `--diffs` keeps the legacy id-only merge for non-split callers; a split-judge completion merge for a truncated diff must not omit it.
  - **Merged-field carry-through:** part `score` values are ignored (the merged score is derived from the merged verdicts), non-empty part `notes` are trimmed and joined after the split marker, and per-criterion `evidence` is trimmed and emitted in criterion order. `qualitativeFindings` merge per dimension over the union of dimension names across parts: differing non-empty string assessments for one dimension join in part order with ` | `, exact duplicates collapse to one, empty-string/null/missing dimensions contribute nothing, unknown dimensions are preserved, and no non-empty findings anywhere yields `qualitativeFindings: null`. A non-string dimension value fails the merge closed with `data: null`.


### Delivery Commit Guard (Step 6)
- Delivery commit is refused if Step 4 is not `completed`, any DAG task is unaccepted, or any verification gate is not `passed`.
- **Scoped commits only:** never run `git add -A`. Stage exactly the tracked spec files: accepted evidence `filesChanged` plus `index.specs.md`. Unrelated worktree changes are left uncommitted.
- Per-task checkpoint commits already cover accepted `filesChanged`, so Step 6 commits only what remains (for example a registry update) and records the current `HEAD` when nothing is left; the delivery state stays authoritative.
- Fixer, pre-PR, and review-fix commits stage only their own delta (`diffSinceSnapshot`) or fixer-touched files, never the whole tree.

## 7. PR Delivery & Review Convergence Delegation (Step 8)

Step 8 delegates all final PR verification gates, remote publishing, SCM submission, and post-PR review convergence to the dedicated `sdw-ship-pr` skill.

### Delegation Contract
- **Invocation:** Dispatches `sdw-ship-pr` via CLI or programmatic runner:
  `node skills/sdw-ship-pr/scripts/sdw_ship_pr.cjs --run-id <runId> --spec <slug> --root <targetRoot> [options]`
- **Responsibilities Delegated to `sdw-ship-pr`:**
  - Evaluation of pre-PR instructions and lifecycle commands (`prePrCommand`, `prePrInstructions`).
  - Constitution hook (when `constitution.enabled` is true): runs `sdw-project update --spec <slug>` in the pre-PR gates and includes the changed constitution files in the delivery commit before push; a failed update is recorded on the board and delivery continues.
  - Pre-PR build and test verification gates (`requiredBuild`, `runAllTests`).
  - Remote branch pushing (`pushDelivery` or `--push`).
  - Pull request creation and idempotent reuse across SCM providers (`github`, `ado`, `none`). The PR base is `branching.integrationBranch`; an explicit `--base` and the legacy fallbacks keep lower priority.
  - Post-PR review convergence loop, remote CI polling, cooperative defect class fixing, and thread resolution.
  - Opt-in merge after convergence (`--merge` / `--allow-merge`): settle-gated (provider checks terminal within the bound), GitHub `--auto` preferred, success only on observed MERGED. The outcome is recorded in `steps[8].output.merge`; a refused, unsettled, or unobserved merge records `awaiting_merge` (`shipStatus: "awaiting_merge"`, `success: false`) instead of an unqualified delivered verdict.
  - Post-merge synchronization when the pull request reaches `MERGED` and `branching.syncWorkBranchAfterMerge` is `true`: switch to the work lane, fast-forward it to the integration lane, then push it when `branching.pushSyncedWorkBranch` is `true`. A dirty tree or a non-fast-forward leaves every local branch untouched and records `branchingSync.status: "blocked"` with the reason; the delivery still succeeds.
- **Orchestrator Lifecycle Finalization:**
  - Consumes structured JSON report from `sdw-ship-pr`.
  - Records delivery outcome (`pullRequest`, `shipStatus`, `pushedBranch`, `reviewConvergence`, `branchingSync`) into `.sdw/state/{runId}.state.json`.
  - Transitions specification status to `completed` in `.sdw/specs/index.specs.md`.

## 8. Delegated Code Review via sdw-code-review & Fresh-Context Subagents (Step 7)

Step 7 evaluates code quality, standards compliance, and defect classes following delivery commit (Step 6) and prior to PR preparation (Step 8).

### Execution Modes (`codeReview.mode`)
- **Subagent mode (`codeReview.mode: "subagent"`, default):**
  - **Fresh Context Reviewer:** Dispatches an isolated reviewer subagent session without prior conversation transcripts.
  - **Read-Only Access:** Reviewer brief strictly enforces read-only access (zero file mutations permitted, no git commits or pushes).
  - **Context Fencing:** Prompt inlines repository instructions (`AGENTS.md`), active memory traps from `sdw-memory`, `sdw-rules` simplicity directives, specification acceptance criteria, touched files list, and git diff against `baseCommit`.
  - **Defect-Class Aggregation:** Reviewer aggregates duplicate occurrences of the same underlying defect class into a single finding thread (max 6 findings per round), identifying primary `file:line` coordinates, concrete failing evidence, minimal suggested fix diff, and secondary `otherLocations`.
  - **Remediation Loop:** When blocking findings are reported, dispatches a distinct fresh-context fixer subagent with write access scoped strictly to target files (`finding.file` and `otherLocations`). Fixes are verified, committed with `fix(<slug>): address code review findings (round <N>)`, and re-evaluated by a clean reviewer subagent up to `codeReview.maxIterations` (default 5, overridable via `--review-max-iterations`).
  - **Post-fix re-audit:** The fixer brief (`buildFixerPrompt`) requires a post-fix re-audit (re-check) of the producers and consumers of every changed field/behavior, scoped to the fix delta, plus regression tests per finding (at least one regression test per finding). The fixer evidence `summary` must state which neighboring writers/consumers were re-checked.
  - **Same-class sweep:** The fixer brief also requires sweeping the same function/area for other shapes of the same defect class after the reported fix: fix in-fence gaps with regression tests, list shapes-considered in the evidence summary, and note out-of-fence suspicions in the summary only (not fixed). The sweep is bounded to the changed function/area and the same defect class, is not an open-ended refactor license, and fence rules still win. The reviewer brief (`buildReviewerPrompt`) instructs naming the defect class and sibling shapes probed per finding, so the fixer sweep starts from that map.
  - **Outcome:** Zero blocking findings advances to Step 8; reaching `maxIterations` with open blocking findings records `review_failed` and halts execution.
- **CLI mode (`codeReview.mode: "cli"`):** Executes legacy deterministic review checks using `sdw_code_review.cjs` against `baseCommit`.
- **Command mode (`codeReview.mode: "command"`):** Executes custom external runner defined in `codeReview.command`.

### Review-loop exhaustion recovery

When a submitted report reaches `maxIterations` with blocking findings, that exhaustion halts Step 7 before any fixer envelope is dispatched. The recovery sequence is:

1. Submit the capped report (`review submit`); at the ceiling this submit records `review_failed`.
2. Resume with a raised ceiling: `node skills/sdw-run/scripts/sdw_run.cjs resume --run-id <id> --review-max-iterations <higher>` (for example `7` when the default ceiling `5` was exhausted). The raised value overwrites the recorded `maxIterations` at dispatch.
3. Resume re-dispatches a fresh-context reviewer at the same round (the round is not advanced). The fixer loop resumes when that fresh reviewer reports blocking findings under the raised ceiling; zero blocking findings advances to Step 8 as usual.

When to raise the ceiling: raising it is appropriate when residual findings are still being reduced each round and another fresh review-fix cycle is likely to clear them. When residual findings are not converging, or represent accepted risk or false positives, do not raise by default: leave the run at `review_failed` and seek a maintainer waiver decision on the residual findings instead (the maintainer decides whether to waive, fix manually outside the loop, or authorize a raised ceiling).

### Delegation Contract
- **Invocation:** `node skills/sdw-code-review/scripts/sdw_code_review.cjs run --target <root> [--base <ref>] --report <artifactsDir>/<slug>-step-7.md [--fix] [--json]`
  (or inline in the host agent with the same CLI contract).
- **Base Resolution:** Explicit `--base` (run `baseCommit`) when available; otherwise `sdw-code-review` resolves `branching.integrationBranch` first, then auto-detects via config `baseBranch`, tracking remotes, local branches, merge-base, or initial commit.
- **Report Consumption:** Parses JSON (`passed`, `errorCount`/`criticalCount`, `warningCount`, `suggestionCount`, `blockingCount`, `findings` with `id`, `severity`, `path`, `rule`, `fix`, `status`).
- **Fix Iteration:** While blocking findings remain and fixable findings exist (up to 3 iterations): run with `--fix`, gate via `sdw-security-checks`, commit only fixer-touched files (`fix(<slug>): apply automated review fixes (iteration N)`), re-verify without `--fix`.
- **Outcome:** `passed` advances to Step 8; residual blocking records `review_failed` and halts; artifact path recorded in `state.steps[7].artifact`.

## 9. Second Pass / Refinement Mode (`--second-pass`, alias `--refine`)

Re-executes an already delivered specification in refinement mode instead of implementing it again.

- **Eligibility:** the registry must record the slug as `completed`/`archived`, or a completed run must carry a `deliveryCommit`. Otherwise the run refuses with exit `1` and writes no state.
- **Mode persistence:** `state.refineMode = true`, so `resume` continues as a second pass; `state.deliveryCommitCreated` records whether the pass produced a commit.
- **Steps 2-3:** decision-gap grilling and complexity DAG generation are replaced by one `task-refine` task whose `coveredAcs` are the specification's criteria, treated as the gap checklist and as must-keep-holding constraints.
- **Step 4:** the dispatch prompt gains a `## Second Pass (Refinement) Mode` section: audit each criterion against the delivered code and tests, implement what is missing, partial, or drifted (including stale docs, config, schema, and tests), then simplify inside the same specification scope. Empty change is allowed only when every criterion already holds and no drift remains; the summary must list gaps, drift, and opportunities considered. `task finish` accepts `filesChanged: []` in this mode.
- **Gap closure:** a second pass is not simplification-only. A delivered feature that does not fully satisfy its specification is repaired here, without adding behavior the specification does not require.
- **No change:** Steps 5-8 are marked `skipped`, the report is written, `status: completed`, exit `0`, and `options._runResult.refineOutcome = "no-change"`.
- **Changed:** Step 5 scoring and Step 7 review run normally against `state.baseCommit` (the prior delivery commit when discoverable, so the judge sees the delivered implementation, not only the delta). Step 6 commits as `refine({slug}): second pass refinement`, never rewrites `index.specs.md`, and Step 8 runs only when `state.deliveryCommitCreated === true`.
- **Report:** `{slug}-refine.md` in the run artifacts directory, always written, with outcome, base commit, files changed, score, summary, and criteria. Path stored in `state.refineReport`.
- **Boundary:** `sdw-batch` never refines; it skips delivered specs and requires a manual single-spec call for a second pass.

## 10. Dry Run & Sandbox Isolation (Spec 029)

`--dry-run` and `--sandbox` answer two different questions and are mutually exclusive.

### Plan-Only Dry Run (`--dry-run`)
- `run <specPath> --dry-run` validates the specification in authoring mode and prints the plan: spec path and slug, target root, scoring/delivery/branch settings, the resolved branch plan, the eight step names, and `No steps executed (--dry-run).`
- The branch plan prints `Strategy: <preset>`, `Start lane: <branch> (update: yes|no)`, `Feature branch: <prefix><slug>`, `Pull request target: <integration branch>`, and `After merge: <actions>`, all resolved from configuration without executing git commands.
- It creates no run state, no artifacts, no branches, no worktrees, and no clones. Exit code `0` when the spec validates, `1` when it does not.

### Sandbox Execution (`--sandbox`)
- **Layout:** `{sandboxDir}/{runId}/repo` (clone), `sandbox.json` (metadata), `report.md` (report). `sandboxDir` comes from `.sdw/config.json` (default `{projectRoot}/.sdw/sandbox`, tokens `{projectRoot}`, `{skillsRoot}`, `{temp}`); a custom value must resolve outside the project root and is validated by `sdw-config check`. The clone contains `.sdw/sandbox/.sandbox-marker.json` pointing back to the source root.
- **Creation:** `git clone --no-local --depth 1 --single-branch --branch <sourceBranch> <sourceRoot> <clone>` from committed `HEAD`, `git switch -c sdw-sandbox/{runId}`, `git remote remove origin`, then an optional `node_modules` junction and a copy of the target specification when it is not committed (`specCopied: true`). `--no-local` is required because git ignores `--depth` for local clones; a shallow single-branch clone is enough because the sandbox only walks forward from `HEAD`. Detached `HEAD` clones without `--branch`, and a mismatch falls back to a full local clone checked out at the exact commit (`clone.fallback: true`).
- **Execution:** every step runs with the clone as project root. Run state and artifacts live in the clone, so the source `.sdw/state` is untouched and `status`/`resume` on the source never see sandbox runs.
- **Delivery isolation:** `pushDelivery` and `scmProvider` are forced off in memory, Step 8 invokes `sdw-ship-pr --dry-run` without `--push`, and the removed `origin` blocks accidental pushes. Real verification comes from the Step 4 gates; `sdw-ship-pr` simulates its own pre-PR command/build/test gates under `--dry-run`.
- **Dirty source:** the clone is cut from the commit, so uncommitted work is excluded; the CLI warns and records `baselineDirty: true`.
- **Paths:** dispatch envelopes and task prompts print absolute sandbox paths, the working directory is the clone root, and every follow-up command (`task finish`, `resume`, `score submit`, `review submit`, `review fix-finish`) carries `--root <clonePath>`.
- **Lifecycle:** `sandbox list`, `sandbox report --run-id`, `sandbox clean --run-id`. The report is refreshed after `run`, `resume`, and `task finish`; cleanup is proposed, never automatic, and keeps `sandbox.json` plus `report.md`, except that a confirmed `y`/`yes` at the `ship-ready` promote prompt removes the clone the same way (see **Promote** below). Creation halts when the resolved target directory already exists, naming the `sandbox clean --run-id` command; `sandbox clean` also removes an orphaned target left by an interrupted creation (no metadata).
- **Promote:** `sandbox promote --run-id <id>` (add `--dry-run` for the plan only) fails closed on unknown/cleaned runs, incomplete clone verdicts, dirty or detached real trees, non-ancestor bases, excluded paths, and divergent local `sdw-sandbox/{runId}` branches. Eligible runs fetch `sdw-sandbox/{runId}` from the clone and merge it into `<featurePrefix><slug>` (created from the local work lane or `HEAD` when absent); conflicts abort, restore the original branch, and keep the clone. A clean merge is recorded `pending-eval` before configured gates, the Step 5 judge, and Step 7 review re-evaluate the merged delta; only all-pass records `ship-ready` (`status: promoted`) in `sandbox.json` and a `## Promotion` report section. Re-promoting `ship-ready` reports the existing promotion; re-promoting `pending-eval` resumes evaluation without re-merging. Promotion never pushes, opens a pull request, or copies clone run state. Non-command judge and review modes pause with exit 5 and write `promote-judge.envelope.json` / `promote-review.envelope.json` under the run's `promote-eval` directory, naming the expected `promote-judge.verdict.json` / `promote-review.report.json` paths; writing those artifacts and re-running `sandbox promote` resumes evaluation on the same tip, while a moved tip invalidates the verdict/report bound to the previous tip (the stale artifacts are discarded and a fresh verdict/report for the new tip is required). When a run records `ship-ready`, promote asks that run's developer interactively whether to remove its clone: `Remove the sandbox clone for run "<runId>" now? [y/N] (default: no)`. The prompt appears only in an interactive context (`--interactive` or a TTY stdin, and never with `--unattended`); only `y`/`yes` removes the clone, equivalent to `sandbox clean --run-id <runId>` (clone deleted, `sandbox.json`/`report.md` retained), and any other answer (including empty/EOF) keeps the clone and prints the exact `sandbox clean --run-id <runId>` follow-up. Non-interactive promotes never block on the prompt: the clone is kept and the same follow-up is printed. A refused, conflicted, or `pending-eval` promotion never offers removal; the clone remains the evidence/recovery path.
- **Coordinator workflow (parallel sandbox sessions, discovery, multi-promote, then ship):** to implement several unrelated features concurrently, run each specification in its own parallel sandbox session (`run <specPath> --sandbox`, one separate agent session per sandbox, with an isolated clone on its `sdw-sandbox/{runId}` branch; parallel sessions never share a clone or run state). The coordinator detects completion by polling `sandbox list` (status, branch, age for every sandbox) and `sandbox report --run-id <runId>` for the run under consideration; no watcher is built in, so the operator or host agent owns the polling loop and the decision that a run is finished. The coordinator then collects the finished sandboxes in one multi-promote (below), and only after multi-promote records `ship-ready` for every promoted run does it ship (Step 8 via `sdw-ship-pr`, which pushes and opens the pull request); `sandbox promote` itself never pushes or opens a pull request. Per-run `sandbox clean --run-id <runId>` lifecycle is unchanged outside the `ship-ready` promote prompt: a confirmed removal is equivalent to it, and the prompt is never automatic.
- **Multi-promote (`--run-ids` / repeated `--run-id`):** `sandbox promote` accepts repeated `--run-id` flags, one `--run-ids <id1,id2,...>` list, or a mix of both (mixed forms keep argv order). Multi-promote reuses the single-sandbox promotion above for every run (same eligibility checks, merge into `<featurePrefix><slug>`, post-merge gates/judge/review, `ship-ready`/`pending-eval` recording) without duplicating promotion logic, and runs sequentially in the order given on the command line. The `ship-ready` removal prompt is per run: as each run reaches `ship-ready` in the sequence, promote asks about that run's clone before moving to the next run; a stopped sequence offers no removal for the refused, conflicted, or `pending-eval` run (and none for runs not attempted). The sequence stops (halts) at the first refusal, conflict, or failed post-merge evaluation (`pending-eval`): the command exits non-zero, prints a promotion outcome line per run attempted (feature branch and `refused`/`pending-eval` status), and prints `not-attempted` for every later run. Earlier promotions are kept: already promoted runs remain in place (merged and evaluated on their feature branches), no later promotion is attempted after the stop, and no rollback is performed. To resume, the operator resolves the stopped run (fixes the conflict, or writes the pending-eval judge/review artifacts and re-runs promote for that run), then re-runs multi-promote for the remaining runs. A duplicated run id promotes once in a real multi-promote (the repeat reports the existing `ship-ready` promotion and the sequence continues); under `--dry-run`, multi-promote prints the promotion plan for every given run (one plan per given occurrence, including duplicates) and merges nothing. `--dry-run` is the exception to the stop rule: it merges nothing, so it does not stop at a refused run; each refused given run prints a refused outcome with its refusal reason, every later given run is still attempted for its plan, and the command exits non-zero if any given run was refused.
- **Fence:** every sandbox-mode dispatch prompt and envelope names the absolute clone root (`--root`) as the exclusive write directory and working directory, prohibiting writes to the source workspace, OS/home locations, or through the linked `node_modules` junction. Sandbox evidence whose `filesChanged` resolves outside that fence (absolute-outside, `..` traversal, or junction escape) is rejected at `task finish` before any checkpoint commit.
- **Limits:** a clone is a filesystem and git boundary, not a security sandbox. Worker commands still run with the host credentials and network.

## 11. Harness Adapter Layer & Multi-Harness Dispatch Protocol (Spec 00078)

The Harness Adapter Layer (`skills/sdw-run/scripts/harness_adapters.cjs`) abstracts environment-specific subagent dispatch mechanics, model/effort flags, and user confirmation modalities while preserving core SDW agnosticism.

- **Auto-Detection (`adapter: "auto"`):** Evaluates environment markers:
  - `antigravity`: `ANTIGRAVITY_APP` or `AGY_SESSION_ID`
  - `dsh`: `DSH_USER_AGENT_SUFFIX` starting with `dsh-profile/` (env-only; no filesystem fallback)
  - `claude-code`: `CLAUDE_CODE` or `CLAUDE_PROJECT_DIR`
  - `opencode`: `OPENCODE_API_KEY` or `OPENCODE_RUN`
  - `cursor`: `CURSOR_PROJECT_DIR`
  - `generic`: Default fallback when no specific markers match
- **Dispatch Formatting:** CLI adapters embed the shared prompt instruction text (shell-escaped) and omit model flags for the `current` sentinel:
  - `antigravity`: Emits `agy -p "<promptText>" [--model <model>] [--effort <effort>]` CLI execution command.
  - `dsh`: Emits `dsh headless "<promptText>"` CLI execution command; model/effort stay envelope metadata.
  - `opencode`: Emits `opencode run [-m <model>] [--variant <effort>] "<promptText>"` CLI execution command.
  - `claude-code`: Emits `claude -p "<promptText>" [--model <model>]` CLI execution command.
  - `cursor`: Emits `agent -p --trust --force [--model <model>] "<promptText>"` CLI execution command.
  - `generic`: Emits generic child process execution instruction.
- **Model & Effort Precedence:**
  1. Specification frontmatter overrides (`model: ...`, `effort: ...`).
  2. Project configuration defaults (`harness.subagent.defaultModel`, `harness.subagent.defaultEffort`).
  3. Built-in defaults (`model: "flash"`, `effort: "low"`).
- **Confirmation Modality:** Maps to `ask_question` in Antigravity and interactive `readline` in generic/terminal environments (including `dsh`, `claude-code`, `opencode`, and `cursor`).




