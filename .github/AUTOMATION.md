# GitHub Actions: CI & Agentic Code Review

> Filename note: this document is deliberately **not** `.github/README.md`.
> GitHub renders `.github/README.md` instead of the repository root `README.md`
> on the repository landing page, so the automation guide lives here and the
> root `README.md` stays the public entry point.

Automation for **orchestrator** is deliberately small and gitflow-shaped: integration work
lands on `develop` through a pull request, releases and hotfixes land on `master` through a
pull request, and each pull request is gated by an automated code review plus a lightweight
CI check.

> **Branch model (gitflow):** two long-lived branches — `develop` (integration, GitHub
> default branch) and `master` (release lane, `main` accepted as an alias if it is ever
> renamed). `feature/*`, `bugfix/*`, `chore/*` and `refactor/*` branches open PRs into
> `develop`. Only `release/<version>` and `hotfix/<version>` branches may open a PR into
> `master`; that promotion rule is enforced by the `gitflow-guard` job. Merge commits are
> the only allowed merge method (squash/rebase are disabled), so release and back-merge
> history survives, and merged branches are deleted automatically.

---

## 1. Workflow Inventory

| Workflow | Triggers | What it does | Permissions |
|---|---|---|---|
| [`workflows/agentic-code-review.yml`](workflows/agentic-code-review.yml) | `pull_request` into `develop`/`master`/`main` (`opened`, `synchronize`, `reopened`, `ready_for_review`)<br>`workflow_dispatch` with `pr_number` | Runs [`agentic-code-reviewers`](https://github.com/jpolvora/agentic-code-reviewers) over the PR diff, applies the orchestrator policy in [`agentic-code-reviewers-prompt.md`](agentic-code-reviewers-prompt.md), publishes review threads, and fails the job while any thread is unresolved | `contents: read`<br>`pull-requests: write` |
| [`workflows/ci.yml`](workflows/ci.yml) job `test` | `pull_request` into `develop`/`master`/`main`<br>`push` to `develop`/`master`/`main` | Validates every `.sdw/specs/*.md` in authoring mode, runs the SDW workspace health check (`sdw-doctor`) and the workspace configuration check (`sdw-config check`), then runs `npm ci` / `build` / `test` / `smoke` (runtime source landed in `src/` + `test/`) | `contents: read` |
| [`workflows/ci.yml`](workflows/ci.yml) job `gitflow-guard` | `pull_request` into `develop`/`master`/`main`<br>`push` to the same lanes | Fails a PR into `master` unless its head is `release/*` or `hotfix/*`; passes immediately for `develop` PRs and push runs so the required check never stays pending | `contents: read` |

Draft pull requests are skipped by the reviewer until they are marked ready for review.

---

## 2. Repository Variables

Settings → Secrets and variables → Actions → **Variables**. All are optional; the
defaults below are used when a variable is absent.

| Variable | Default | Purpose |
|---|---|---|
| `ORCH_CODE_REVIEW_ENGINE` | `opencode-v2` | Review engine: `opencode-v2`, `opencode` or `cursor-sdk` |
| `ORCH_CODE_REVIEW_MODEL` | `opencode-go/beam-contributor` | Reviewer model identifier (subscription provider) |
| `ORCH_CODE_REVIEW_VARIANT` | `low` | Review intensity: `low`, `medium`, `high` |
| `ORCH_CODE_REVIEW_MAX_ROUNDS` | `20` | Review rounds before the reviewer escalates to a human |
| `ORCH_CODE_REVIEWERS_REF` | `release` | Branch/tag of the reviewer repo that is cloned and run |
| `ORCH_CODE_REVIEWERS_SHA256` | *(empty)* | Optional SHA-256 pin for the cloned `run.sh` (verified when set) |

---

## 3. Required Secrets

Settings → Secrets and variables → Actions → **Secrets**.

| Secret | Required by | Purpose |
|---|---|---|
| `OPENCODE_API_KEY` | `opencode` / `opencode-v2` engines | Model credentials |
| `CURSOR_API_KEY` | `cursor-sdk` engine | Model credentials |
| `AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN` *(optional)* | reviewer | PAT with **Pull requests: Read and write**. Needed only for the reviewer to resolve its own threads; `GITHUB_TOKEN` can publish reviews but cannot call `resolveReviewThread` |

### Fork safety

GitHub does not expose repository secrets to `pull_request` runs from forks. When the
credential for the selected engine is missing, the workflow emits a notice and exits
successfully. The check stays green instead of failing on a PR the reviewer cannot
authenticate for.

---

## 4. Review Policy

[`agentic-code-reviewers-prompt.md`](agentic-code-reviewers-prompt.md) is the
`--stack Custom` prompt. It limits the reviewer to findings that change behavior:

1. Runtime defects (dispatch queueing, single-flight claim, poll loop, `AgentRunner`, heartbeat, WS logs, evidence).
2. Violations of `PRODUCT.PRD.md` / `AGENTS.md` / approved specs (ownership, `agentType`, role config).
3. Pairing/auth regressions (pending/approve/deny, key hash-only, 401 for denied).
4. Secret exposure (keys, `.env`, committed databases).
5. Unguarded destructive operations or restart state loss.
6. Unjustified dependencies or harness coupling outside `AgentRunner`.
7. Unauthorized automation commits/pushes.
8. Missing SDW skills consistency on new agent paths.

---

## 5. Branch protection (gitflow, required)

Both long-lived branches require a pull request, conversation resolution, and green
status checks; direct pushes, force-pushes, and deletion are blocked.

| Branch | Required status checks | Notes |
|---|---|---|
| `develop` | `test`, `review` | Integration lane, GitHub default branch |
| `master` | `test`, `review`, `gitflow-guard` | Release lane; only `release/*` and `hotfix/*` heads pass `gitflow-guard` |

Repository merge settings: merge commits enabled, squash and rebase disabled,
`delete_branch_on_merge` on. Applying them (maintainer, `gh` authenticated with `repo`
admin scope):

```bash
gh repo edit --default-branch develop \
  --enable-merge-commit --enable-squash-merge=false --enable-rebase-merge=false \
  --delete-branch-on-merge

gh api -X PUT repos/:owner/:repo/branches/develop/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "contexts": ["test", "review"] },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 0
  },
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON
# repeat against /branches/master/protection with contexts
# ["test", "review", "gitflow-guard"]
```

`required_approving_review_count` stays `0` because the agentic review supplies the
review; a self-approval requirement would deadlock a single maintainer.
