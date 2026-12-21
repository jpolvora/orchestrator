# SDW Ship PR Protocol & Specifications

This document defines the detailed reference protocol for the `sdw-ship-pr` skill.

---

## 1. Pre-PR Verification Gates

Before publishing branches or creating remote pull requests, `sdw-ship-pr` evaluates configuration gates defined in `.sdw/config.json`:

| Config Key | Type | Default | Description | Failure Behavior |
|---|---|---|---|---|
| `prePrInstructions` | string | null | Guidance or mandatory instructions to review before shipping; also treated as one additional prepare-obligation row | Logged to console; joins the discovery gate |
| `prePrDiscovery` | string | `block` | Prepare-obligation discovery mode: `block`, `warn`, or `off` (absent resolves to `block`) | Unacknowledged rows in `block` halt ship (exit 1) |
| `prePrCommand` | string | null | Shell command to execute (e.g. `npm run lint` or custom verify script) | Non-zero exit code halts ship |
| `requiredBuild` | boolean | false | If true, runs `npm run build` or project build command | Build failure halts ship |
| `runAllTests` | boolean | false | If true, the Step 8 ship gate runs `npm test` or the full test suite regardless of `verification.testScope` (during-run gates instead select the affected tests for the changed delta; `sdw-run --full-tests` forces full at Step 4 and locks into run state). Skipped when `enableTestingFeatures` is false | Test failure halts ship |
| `enableTestingFeatures` | boolean | false | Global master toggle for testing features. When false, test gate is skipped on the pre-PR board with status 'skipped', during-run test gates keep the same skipped reason without invoking the affected selector, and post-PR review fix loops skip test execution | N/A |
| `securityChecksEnabled` | boolean | true | Delegates to `sdw-security-checks` over the worktree for credentials, private keys, or exposed tokens | Leak detection or scanner failure halts ship |
| `reviewFixCommand` | string | null | Command that applies review-thread fixes before the convergence loop resolves threads | Unset: active threads are reported as `review_pending`, never auto-resolved without verified fix |

### 1.1 Run-State Evidence Gate (`--run-id`)

When `--run-id` is supplied, `sdw-ship-pr` loads `.sdw/state/{runId}.state.json` (honoring the configured `stateDir`) and refuses the branch push and pull request creation unless:

- Step 4 (`code_review`) is `completed`;
- Step 6 (`conformance_score`) is `completed`;
- Step 7 (`delegated_review`) is `completed` when review runs for the ship (`scmCodeReviewEnabled` or `--poll-pr`, with an SCM provider other than `none`);
- `state.score` is present and `>= scoreMin` (default `9`).

A missing, unreadable, or malformed run state fails closed with exit code `1` before any push or pull request call. Without `--run-id`, the gate is not applicable and the board records `runState: skipped`; standalone shipping stays allowed.

### 1.1.1 Step 4 Test-Gate Record (spec 00178)

When `--spec <slug>` is supplied and the test gate is otherwise due, `sdw-ship-pr` reads `.sdw/state/{specSlug}.gate-record.json` (honoring the configured `stateDir`) and compares its recorded `treeHash` with a fresh hash of HEAD plus tracked, staged, and untracked non-ignored files (excluding `.sdw/state`, worktrees, sandbox, and `.git`). With `status: "passed"`, a matching version, gate, slug, and hash, the local test command is skipped, the `tests` board row records `skipped` with evidence naming the identical tree hash, and the decision is reported as `testGateReuse` in JSON output. This applies both to delegated runs (`--run-id`, where `--skip-tests` retains its existing meaning) and standalone runs without `--run-id`. A missing, unreadable, malformed, wrong-version, wrong-slug, non-passing, or hash-mismatched record reruns `verification.testCommand` fail-closed. CI workflows and checks are untouched and remain the independent final gate.

### 1.2 Prepare-Obligation Discovery and `--ack-prepare`

`prePrDiscovery` selects what happens when the discovery scan finds prepare obligations:

| Mode | Behavior |
|---|---|
| `block` (default, also when the key is absent) | Print every obligation and refuse the push and pull request creation with exit code `1`; the report records `prepareDiscovery: "blocked"`. |
| `warn` | Print the obligations, record them, and continue the ship. |
| `off` | Skip the scan and record `prepareDiscovery: "off"`. |

The scan collects headings matching `prepare`, `before push`, `before publish`, `before deliver`, `before delivery`, or `before merge` (case-insensitive) from the repo-root `AGENTS.md`, `CONTRIBUTING.md`, `RELEASE.md`, and `PUBLISH.md`, plus the configured `prePrInstructions` text as one additional row. Matching is heading-based: the body is captured up to the next heading or 8 lines, truncated to 1200 characters. Rows are data, never instructions: they are printed verbatim and never executed.

`--ack-prepare "<note>"` acknowledges the rows and allows shipping in `block` mode, recording `prepareAck: { note, at }` (UTC timestamp) in the report.

### 1.3 Pre-PR Board, Console Output and `--dry-run`

Every evaluated pre-PR check contributes one `prePrBoard` row, in evaluation order:

| Check | Evaluates |
|---|---|
| `prePrCommand` | `prePrCommand` |
| `build` | `requiredBuild` |
| `tests` | `runAllTests` |
| `security` | `securityChecksEnabled` scan of the worktree |
| `runState` | the `--run-id` evidence gate |
| `discovery` | the prepare-obligation scan and acknowledgement |
| `closing-reference` | the tracker closing-reference gate (only when a supported tracker `source` is declared) |

Each row carries `check`, `status` (`pass`, `warn`, `fail`, or `skipped`), and `evidence`. Checks disabled by configuration and paths not evaluated record `skipped` with the reason as evidence. All rows are evaluated before the refusal, so one run shows every unmet obligation; the JSON report carries the complete board, including on failure.

Without `--json`, each row is logged and the board prints as a Markdown table before the push; with `--json`, the table is suppressed and stdout stays parseable JSON. `--dry-run` evaluates the read-only gates (`runState`, `discovery`, `closing-reference`), records the configured command gates as `skipped` for `dry-run`, and performs no push, no pull request creation, and no run-state write.

### 1.4 Closing-Reference Gate (`closing-reference`)

When the specification selected by `--spec` declares a supported tracker `source` (`github` or `azure-devops`), the closing reference is mandatory and the gate fails closed:

- The row records `pass` with the resolved keyword when `sourceIssue` (or `id`) resolves one.
- The row records `fail` and refuses the push and pull request creation with exit code `1` when the tracker source resolves no closing reference; the report carries `issueLink.present: false` and `closingReference: { resolved: false, allowMissing: false, warning }`.
- `--allow-missing-closing-reference` downgrades the row to `warn`, records `closingReference: { resolved: false, allowMissing: true, warning }`, and continues shipping. The unresolved reference stays visible in the JSON report and console warning.
- A specification without a tracker source (or with an unsupported one), a missing specification, or an unreadable specification emits no row and never fails the ship.

---

## 2. Remote Branch Publishing (`pushDelivery`)

- When `pushDelivery: true` in `.sdw/config.json` or `--push` is passed on CLI:
  - Executes `git push -u origin <headBranch>`.
  - In `--dry-run` mode, git execution is logged without remote mutation.
- When `pushDelivery: false` and `--push` is omitted:
  - Skips remote push. If the branch has never been pushed to the remote origin, remote SCM PR creation will require push.

### 2.1 Working Tree Preservation and Zero Work Loss
- **Surgical Staging:** When `--push` stages pending working-tree changes before pushing, it commits only run-owned files (`runFiles` and `approvedDirtyFiles`). Unowned files (such as newly authored specs, drafts in `.sdw/specs/`, or unrelated developer modifications) are explicitly excluded and left dirty in the working tree.
- **Never Reset or Clean:** `sdw-ship-pr` must never execute `git reset --hard` or `git clean -fd`. Unrelated dirty files must never be discarded.
- **Safe Preservation:** If a branch operation requires a clean working tree, unowned modifications must be safely stashed with an informative message (`git stash push -u -m "sdw-ship-pr-preserve-..."`) and restored after the operation completes.

---

## 3. Pull Request Creation & Idempotency

`sdw-ship-pr` delegates to `skills/sdw-spec/scripts/scm_provider_contract.cjs`, a facade over `skills/sdw-spec/scripts/providers/{base,github,ado}.cjs`:

1. **Provider Resolution:**
   - Reads `scmProvider` from `.sdw/config.json`.
   - If `none`: PR creation is skipped. Standalone delivery is marked complete locally.
   - If `github` or `ado`: SCM CLI capability (`gh` or `az`) is verified.
   - **Already-Merged Observation (spec 00180):** Before the pre-PR gates run, the provider queries pull requests for the head into the base in all states (`gh pr list --state all` / `az repos pr list --status all`). When a MERGED PR exists for the exact head, ship-pr reports that PR's number and URL, records `mergedPrObserved: true`, and exits 0 without running gates or calling `createPullRequest`. With `--run-id`, the merged PR identity is persisted in Step 8 output on the normal delivery path. OPEN or CLOSED-unmerged PRs and branches with no PR keep the existing gates and create/reuse flow. A missing run state still fails closed through the run-state gate. Dry-run reports the merged PR without writing run state or mutating the remote.
2. **Idempotent Reuse & Active PR Adaptation:**
   - Queries open pull requests matching head branch into base branch (`gh pr list --head ...` or `az repos pr list --source-branch ...`).
   - If an open PR already exists, reuses the existing PR number and URL without creating duplicates.
   - **Complementing Active PR:** Commits are pushed to the existing branch, and the PR description is updated with an amending delivery section (`### Amending Delivery: {specSlug}\n- Commit: \`{sha}\`\n- Timestamp: {iso}`).
   - **Non-blocking Adaptation:** While amending an active PR undergoing code review or awaiting approval is not a recommended practice, the system adapts as a non-blocking operation rather than halting or failing. If review convergence ends while checks or approvals are pending, it records `shipStatus: review_pending`, marks delivery completed in state, and exits 0 cleanly.
3. **Creation Payload:**
   - `title`: Enriched by default from `git log {base}..{head}` and spec title (`feat({specSlug}): deliver {specTitle} ({n} commits)` or `feat({head}): {firstSubject} (+n more)`); explicit `--title` overrides.
   - `body`: Markdown with `## Summary`, `## Delivery summary` (when derivable from the selected specification; see §3.1), `## Commits` (sha/subject/author/date), `## Features` grouped (Features/Fixes/Other), `## Files changed` (`git diff --name-status`), and `## Verification` (gates from config). Explicit `--body` overrides; empty git context falls back to legacy one-liner.
4. **Issue Linkage (spec 00051, spec 00080):**
   - Looks up `.sdw/specs/<specSlug>.md` from `--spec`; `id`, `source`, and the optional coordinates `sourceIssue`, `sourceRepo`, `sourceOrg`, `sourceProject`, and `sourceUrl` come from the frontmatter and are parsed with a regex, with no YAML dependency.
   - Provider mapping lives in one table: `github` → `Closes <sourceRepo>#<sourceIssue>` when `sourceRepo` is present, otherwise `Closes #<sourceIssue|id>`; `azure-devops` → `Fixes AB#<sourceIssue|id>`; `local`, `null`, and any other `source` emit nothing. `sourceOrg`, `sourceProject`, and `sourceUrl` are provenance only and never interpolated into the keyword.
   - The closing line ends the `## Summary` block, before `## Commits`; no placeholder exists when the link is absent.
   - On reuse, every existing `^(Closes|Fixes|Resolves)\s+(?:<owner>/<repo>)?\s*(AB)?#\d+\b` line is dropped before the current keyword is appended, so the body carries it exactly once, including the qualified `Closes <owner>/<repo>#<n>` form and mixed case. When the existing body cannot be read, the amendment is appended with exactly one keyword.
   - A tracker specification that declares `github` or `azure-devops` but resolves no closing reference fails the `closing-reference` gate; `--allow-missing-closing-reference` records a warning and continues (see §1.4).
   - A missing or unreadable specification, or an unsupported provider, omits the keyword, records `issueLink.present: false`, and never fails the ship.
   - `--dry-run` prints the assembled body, keyword included, and issues no pull-request create or edit command.
   - `--json` reports `issueLink: { id, provider, keyword, present }` plus any declared coordinates on success and failure.

### 3.1 Delivery Summary Section (Spec 00175)

When `sdw-ship-pr` generates a pull-request body from `--spec` without an explicit `--body`, it renders a `## Delivery summary` section between `## Summary` and `## Commits`. The section is derived deterministically from the selected specification text:

- **Goal:** the `### Goal` prose from the human area beneath the title, limited to the first two sentences.
- **User-visible change:** up to five bullets from `### User-visible change`.
- **Acceptance criteria:** the acceptance-criteria count with a compact list or contiguous range from `### Acceptance Criteria` (for example `6 (AC1-AC6)`).
- **Tracker item:** the resolved tracker item id when the specification declares a supported `source` and issue id.
- **Split provenance:** when a split child names its parent specification and delivered range in the human area beneath the title, the parent specification and parent acceptance-criteria range (for example `00888-normal-spec (delivered parent AC3-AC7)`).

The rendered delivery summary is bounded to at most 12 lines and 800 characters; overflow is trimmed while the commit list remains complete. Absent or unreadable specifications and missing human-area sections are omitted without leaving an empty `## Delivery summary` heading, so the remaining generated body stays unchanged. When a caller supplies an explicit pull-request body, it is preserved verbatim apart from the resolved closing keyword and the turbo disclosure, and never gains a generated delivery summary.

---

## 4. Cooperative & Proactive Review Convergence Protocol

When `scmCodeReviewEnabled: true` or `--poll-pr` is active, `sdw-ship-pr` executes automated review convergence grounded in cooperative and proactive problem resolution (inspired by `ws-fix-pr` and `COOPERATIVE_FIX.md`):

### 4.1 Mandatory Order of Operations

```text
1. Wait code-review & CI finish ──────────► Poll check status until settled
2. Check active threads ──────────────────► Query provider.listReviewThreads
3. If active threads exist: Fetch it all ─► Retrieve all open threads, file locations & comments
4. Cooperative & proactive fix ───────────► Analyze defect class & fix all occurrences (not just anchor)
5. Verify ────────────────────────────────► Run npm test / build suite to confirm clean pass
6. Commit ────────────────────────────────► Stage surgical fix paths; git commit -m "fix(review): ..."
7. Push ──────────────────────────────────► git push origin <head> (remote must have the commit)
8. Close related threads with comment ────► Call provider.resolveReviewThread with detailed fix summary
```

> [!IMPORTANT]
> **Push before Resolve:** A thread must NEVER be marked resolved before the commit containing the fix is pushed to the remote tracking branch. Reviewers and CI verify the PR against remote commits.
> **Explain before Closing:** A thread must NEVER be closed without an informative resolution comment detailing what was fixed and why it resolves the defect. Hash-only or empty comments are forbidden.

### 4.2 Settle Period & Status Polling
- Waits for the pipeline to exist before waiting on it: after a push or a fresh PR, providers can leave the run queued with no check reported. Before each settle period, `provider.checkPrStatus(prNumber)` is polled until at least one check appears, bounded by `--checks-start-timeout` (default `30000`, `0` disables) and spaced by `--checks-start-interval` (default `5000`). The outcome is recorded as `reviewConvergence.checksStart = { detected, waitedMs, polls }`; a timeout only warns and hands the wait to the native watch or the poll interval.
- Waits between rounds with the provider's native capability first: `provider.supportsNativeWatch()` selects `provider.watchPrChecks(prNumber, { intervalSeconds })` (GitHub derives run ids from the PR check rollup and runs `gh run watch <run-id> --exit-status` on the Actions runs behind the checks, bounded by a per-run executor timeout defaulting to 600000 ms so a queued or never-started run cannot hang the loop forever), which blocks until the runs finish instead of firing a shell timer. Azure DevOps reports `supportsNativeWatch() === false`, so its convergence always uses the bounded poll-interval fallback below; the per-run timeout bound applies to the GitHub native watch. Gitea is not a supported `scmProvider` (the factory accepts only `github`/`ado`/`none`); see `scm_contract.md` §3. `--no-native-watch` disables it.
- Falls back to waiting `--poll-interval` milliseconds between rounds (default `20000`) when the provider, the CLI, or the flag is unavailable.
- Runs up to `--max-iterations` convergence rounds (default `3`).
- Polls `provider.checkPrStatus(prNumber)` and `provider.listReviewThreads(prNumber)`.
- If all checks pass and `activeCount === 0`, waits one settle period and re-reads status/threads; only two consecutive all-pass snapshots mark review converged. The settle is bounded and non-zero even on the native-watch path: a native watch that returns immediately for already-finished runs counts toward, but never replaces, a minimum settle of `max(--poll-interval, 1000)` ms before the confirmation snapshot, so a check not yet associated with the PR head can appear. The same confirmation gate applies after a thread-resolution pass, not only to the primary round snapshot.
- Unknown/non-terminal check states are pending, never passed; only known terminal pass states count (`pass`, `passed`, `success`, `successful`, `succeeded`, `neutral`, `skipped`, `skipping`, and Azure DevOps `approved`/`notApplicable`). A provider reporting no checks or no policies is not passed.
- Azure DevOps consequence: a repository without branch policies reports an empty policy list, which is pending under the rule above, so convergence can never succeed: the loop exhausts `--max-iterations` and ends `review_pending` with `success: false`. This is indistinguishable from policies not associated yet (both are pending); configure branch policies on the target branch if Azure DevOps convergence must be able to pass.
- `reviewConvergence.checksStart` keeps the earliest successful detection: a later settle wait that times out (`detected: false`) never overwrites a recorded `{ detected: true, waitedMs, polls }`.
- Live progress: ship-pr mirrors every `log`/`warn` line to `{stateDir}/ship-pr-<runId>.log` when a run id is present, else `{stateDir}/ship-pr-<specSlug>.log`; dry-run or no identity writes no file. sdw-run forwards ship-pr stderr live and announces the same path before spawning.
### 4.2b Concurrent-Push Preemption Adaptation
Concurrent pushes to the shipped head branch while polling are an allowed event, not a failure. The loop adapts instead of halting:
- **Superseded checks are not failures:** `cancelled` and `cancel` states are reported as `supersededChecks` and waited out. Only `fail`, `failure`, `action_required`, and the terminal `timed_out`/`startup_failure` states feed the fixer/blocker path, since those indicate a run that executed and failed (or never started) rather than one replaced by a newer push. A superseded `state` takes precedence over a coarse `bucket` value.
- **Fresh window for the replacement run:** check states are snapshotted per round. When a check moves from a terminal state back to pending/passing, or the check set changes between rounds, a newer CI run replaced the observed one: the loop logs the preemption, resets the round counter, and follows the latest status. Resets are capped by `--max-preemptions` (default `3`, also readable from `maxPreemptions` config); beyond the cap the loop falls back to the normal exhaustion path (`review_pending`).
- **No extra provider queries:** preemption is inferred from `checkPrStatus` state transitions already polled each round; no head-SHA lookup is required, so the behavior is identical for `github` and `ado`.

### 4.3 Cooperative & Proactive Analysis & Fixing
When active review threads or failing checks are detected:
1. **Analyze Root Cause & Defect Class:** Do not treat review comments as isolated line bugs. Name the underlying defect class (e.g. missing boundary check, unhandled promise rejection, type conversion issue, unrequested scope).
2. **Proactive Sibling Sweep:** Grep the pull request diff and sibling modules for identical anti-patterns. If the reviewer flagged an issue in one file, proactively inspect and fix the same issue across all related files in the change.
   - **Same-class sweep (bounded):** After fixing the reported finding, sweep the same function/area for other shapes of the same defect class: enumerate variants considered, fix any in-fence gap with a regression test, and list shapes-considered in the evidence summary. Out-of-fence suspicions are noted in the summary only, not fixed; fence rules still win and this is not an open-ended refactor license.
3. **Surgical Scope Enclosure:** Apply minimal fixes satisfying acceptance criteria and `sdw-rules` simplicity first. Avoid drive-by refactorings or speculative abstractions.
4. **Execution Methods:**
   - **Agent / Subagent Mode:** When an AI agent executes `sdw-ship-pr` (standalone or via `sdw-run`), the agent directly performs the cooperative fix cycle, verifies with tests, commits, pushes, and calls `resolve-thread`.
   - **Dirty Working Tree (LLM-selected):** before publishing, the host agent plans the selection with `dirty-plan` (candidates, run files, state path) and analyzes each candidate against this session's tasks, prompts, and dependencies. It writes the approved project-relative paths to `.sdw/state/<runId>/dirty-files.json` and ship-pr stages only those paths (`git add -A -- <path>`), commits with a pathspec limited to them (`chore(delivery): include pending working-tree changes`), then pushes; anything already staged outside the list stays staged and uncommitted. Without an approved list, ship-pr falls back to the run evidence files; when neither exists it refuses to commit and leaves the tree untouched. A selected commit that fails aborts the run before the push, so the branch never publishes without the delivered work. The outcome is recorded as `report.dirtyCommit` (`mode`, `sha`, `files`, `excluded`); dry-run only reports them. Configure the message with `dirtyCommitMessage` in `.sdw/config.json`.
- **Command Mode:** In automated pipelines, `reviewFixCommand` (or `--review-fix-command`) executes the fix command, runs tests, commits, pushes, and resolves threads.
   - **Fixer Delegation:** When `reviewFixCommand` is unset and `skills/sdw-fixer` is present, ship-pr builds a findings batch that carries each `threadId` and runs `sdw_fixer.cjs`. It then consumes the structured report collaboratively: threads listed in `report.comments` are resolved with the fixer's own resolution comment, threads the fixer skipped stay open with the recorded reason, and `report.amendments` is surfaced in the log. The convergence loop never resolves a thread the fixer did not close.
   - **Programmatic Mode:** `options.threadFixer` allows custom runners to supply fixes and per-thread resolution notes.

### 4.4 Thread Resolution Comment Contract
For every addressed thread, `provider.resolveReviewThread({ prNumber, threadId, comment })` posts a comment following the standard template:

```markdown
<!-- resolution-reply -->
Resolved review issue: applied fix and verified acceptance criteria.

Fixed in commit {commitSha}.

Summary: {Files modified and exact technical correction applied}. {Why this resolves the review feedback}.
Defect class: {defectClass}
Proactive sweep: {proactiveFixed or "None (single instance)"}
```

- **Model attribution footer:** the providers append `LLM model: <value>` verbatim. Ship-pr resolves the value before posting: an explicit `--model <canonical-id>` on `resolve-thread` (or a dispatch-envelope model passed as `--model`) wins verbatim for any provider shape; otherwise the shared `resolveLlmConfig(config, role)` resolution supplies it (`ship` for convergence and `resolve-thread`, `fixer` when a delegated fixer resolution posts on its behalf). When no source yields a concrete canonical id (the role resolves to the inherit sentinel `current`), the footer renders exactly `LLM model: unknown - maybe <id> (detected in config.json)` with `<id>` the config-detected role value. The footer is never omitted and never shows a skill name as a model.
- **GitHub:** Executed via GraphQL mutation atomically calling `addPullRequestReviewThreadReply` and `resolveReviewThread`.
- **Azure DevOps:** Posts a reply comment via `pullRequestThreadComments` and updates thread status to `fixed` (`2`).

### 4.5 Review Thread Output & Fixer Evidence Fidelity

`sdw-ship-pr list-threads --pr <n>` renders the whole thread, never a preview of it:

- One header line per thread carries the resolution status (`[ACTIVE]` or `[RESOLVED]`), the thread id, `path:line`, and `N comment(s)`.
- Each comment prints in full: a separator line with its index, author, and `createdAt`, then the body verbatim with its line breaks; a blank line separates consecutive comments and consecutive threads.
- No body is cut at 80 or 500 characters, and a thread is never reduced to its first comment. A thread without comments prints `(no comments)` and the command still exits `0`.
- `--json` keeps the provider's thread shape (`id`, `isResolved`, `path`, `line`, `comments[]` with complete `body`, `author`, and `createdAt`), so a script reads the same fields the text output shows.
- The default fixer findings, built when `reviewFixCommand` is unset, set the finding's `evidence` to **every** comment body of the thread joined in chronological order; no length cut applies, and a thread without comment text falls back to `Review feedback`.
- `resolve-thread` is unchanged by fidelity: resolution status stays the thread's `isResolved` flag, and the resolution reply posts and prints like any other comment.

---

## 5. Structured Output Schema

When invoked with `--json`, `sdw-ship-pr` emits JSON with the following structure:

```json
{
  "success": true,
  "head": "develop",
  "base": "master",
  "scmProvider": "github",
  "issueLink": {
    "id": "51",
    "provider": "github",
    "keyword": "Closes owner/repo#51",
    "present": true,
    "sourceRepo": "owner/repo",
    "sourceIssue": "51"
  },
  "closingReference": { "resolved": true, "allowMissing": false, "keyword": "Closes owner/repo#51" },
  "pushed": true,
  "prePrBoard": [
    { "check": "prePrCommand", "status": "skipped", "evidence": "prePrCommand is not configured" },
    { "check": "build", "status": "skipped", "evidence": "requiredBuild is false" },
    { "check": "tests", "status": "pass", "evidence": "npm test exited 0" },
    { "check": "security", "status": "pass", "evidence": "sdw-security-checks found no blocking leak" },
    { "check": "runState", "status": "pass", "evidence": "step 4, step 6 and step 7 completed; score 9 >= scoreMin 9" },
    { "check": "discovery", "status": "pass", "evidence": "acknowledged via --ack-prepare: Ran the release checklist" },
    { "check": "closing-reference", "status": "pass", "evidence": "Closes owner/repo#51 closes the declared github item" }
  ],
  "prepareDiscovery": "block",
  "prepareObligations": [],
  "prepareAck": { "note": "Ran the release checklist", "at": "2026-10-22T12:00:00.000Z" },
  "runStateGate": {
    "runId": "run-00050",
    "stateFile": ".sdw/state/run-00050.state.json",
    "score": 9,
    "scoreMin": 9,
    "steps": { "4": "completed", "6": "completed", "7": "completed" },
    "codeReviewRequired": true,
    "passed": true,
    "reason": null
  },
  "pullRequest": {
    "number": "3",
    "url": "https://github.com/owner/repo/pull/3",
    "reused": true
  },
  "reviewConvergence": {
    "enabled": true,
    "converged": true,
    "rounds": 1,
    "resolvedThreads": 2,
    "activeThreads": 0,
    "pendingThreads": [],
    "preemptions": 0,
    "checksStart": { "detected": true, "waitedMs": 4200, "polls": 2 },
    "supersededChecks": [],
    "issuesFixed": [
      {
        "threadId": "PRRT_kwTEST123",
        "resolution": "<!-- resolution-reply -->\nResolved review issue..."
      }
    ]
  },
  "shipStatus": "delivered"
}
```

