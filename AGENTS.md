# AGENTS.md — Orchestrator

> Homelab orchestrator (v0.0.1): single-package Node+TS, `role: orchestrator|worker`,
> REST+WS, SQLite, systemd. Worker = agent (`AgentRunner`: Opencode now, Agy later),
> SDW skills on every runner. MCP/TUI deferred.

This document provides architectural context, API contracts, security rules, and
development guidelines for AI coding agents operating on this repository.
It is updated as specs are run/finished — keeping it aligned with `README.md`,
`PRODUCT.PRD.md`, and `.sdw/specs/`, along with related files.

## 1. Current phase

Specs phase. Source of truth order:

1. `DRAFT-SPEC.MD` — raw idea (frozen).
2. `PRODUCT.PRD.md` — grilled product requirements (authoritative for scope).
3. `.sdw/specs/*.md` — small implementable specs sliced from PRD (via `sdw-spec`).

Do not implement from `DRAFT-SPEC.MD` directly. Implement only from `.sdw/specs/`
with explicit maintainer order (`implement <spec>`).

## 2. Mandatory skills (autoload every session)

- **`sdw-rules`** (`.agents/skills/sdw-rules/SKILL.md`) — non-negotiable principles:
  plan before unsolicited change; explicit authorization; think & ask before acting;
  YAGNI simplicity; surgical scope; empirical verification; memory-first via `sdw-memory`.
- **`sdw-router`** (`.agents/skills/sdw-router/SKILL.md`) — always-autoloaded dispatcher:
  config/environment → `sdw-config`; spec authoring/grilling/validation → `sdw-spec`;
  spec implementation/orchestration → `sdw-run`; multi-spec queue → `sdw-batch`;
  deep review → `sdw-code-review`; secrets gate → `sdw-security-checks`;
  anything else → pass through without interception.
- **`sdw-spec`** — spec lifecycle: `new`, `validate`, `status`, `sync`, `list`, `archive`.
- **`sdw-config`** — workspace: `init`, `check`, `parse`.
- **`sdw-doctor`** — installation + workspace health: `check`.

Local installs (`.agents/skills/`) take priority over global (`~/.agents/skills`).
Verify with `sdw-router scan`. Never hand-edit shipped skill files — raise fixes
upstream in `jpolvora/spec-driven-workflow` and re-run the update.

## 3. Core commands

```bash
# health (local + CI)
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
node .agents/skills/sdw-router/scripts/sdw_router.cjs scan
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check

# specs
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs list
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs new "<requirements>" --type feature
node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/<spec>.md
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs status <slug> awaiting-approval
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs sync

# implementation prep (plan only until explicit implement order)
node .agents/skills/sdw-run/scripts/sdw_run.cjs run .sdw/specs/<spec>.md --dry-run
node .agents/skills/sdw-run/scripts/sdw_run.cjs status
```

Runtime commands (00001 core API landed; `worker/` + `web/` land via 00002–00003; `npm test` E2E stays homelab-only, like wzp):

```bash
npm ci && npm run build && npm test
npm run smoke   # first-task flow vs tmp origin (stub adapter; SMOKE_REAL_CLI=opencode|agy|cursor for a real CLI)
# orchestrator:  ORCHESTRATOR_ADMIN_PASSWORD=$ORCH_ADMIN_PASSWORD ORCH_ROLE=orchestrator npm start
# worker/agent:  ORCH_ROLE=worker ORCHESTRATOR_URL=$ORCH_URL WORKER_SLOTS=2 npm start
```

## 4. Workflow

1. Grill in rounds (scope → behaviour → evidence), record in `Assumptions & Open Questions`.
2. Update `PRODUCT.PRD.md` first for scope changes.
3. Slice one feature per spec (<15 ACs, EARS format). Cross-reference siblings in `Notes`.
4. `sdw-spec validate` must PASS before `awaiting-approval`. Only maintainer moves to `ready-to-implement`.
5. No code without explicit `implement <spec>` order (per `sdw-rules`).
6. Defect specifications are created with `node .agents/skills/sdw-spec/scripts/sdw_spec.cjs new "<requirements>" --type bugfix`.
7. Imported tracker issues use `sdw-spec import` and keep their provider coordinates so the delivered PR closes the source issue.
8. After every delivery, update docs per §9 in the same PR.

## 5. Repo conventions (v0.0.1)

- Single package, `config.role: orchestrator | worker`. Same binary, `--role` flag.
- Orchestrator owns specs + dispatches + runs (spec → implement → ship). Workers own
  agent execution only; worker = agent (one daemon + one `AgentRunner` pool per host).
- Worker slots: each worker runs up to `WORKER_SLOTS` concurrent jobs (default 2,
  manually sized to CPU/host/memory) and reports `slotsTotal`/`slotsBusy`/`slotsAvailable`.
  Matching dispatches stay queued while every worker is full and release oldest-first
  as slots free.
- Cancellation: `POST /api/v1/dispatches/:id/cancel` dequeues a queued dispatch or
  signals the owning worker to stop a claimed/running one; claimed/running cancels
  mark dispatch/task/run `cancelled` and free the slot for the next queued dispatch.
  Terminal dispatches reject a second cancel with 409.
- `AgentRunner` interface (`run(prompt, workdir)`) with a configurable adapter registry
  (`opencode`, `agy`, `cursor`, `custom`); selection via `Dispatch.agentType`.
  SDW skills required on every worker.
- Handoffs: finish carries a structured handoff; non-success creates a linked follow-up
  Task (`originHandoffId`), and follow-up dispatches carry the prior handoff + evidence.
- Coordinator agent: optional orchestrator-side agent using the same adapters to
  summarize handoffs + author follow-ups; never executes project tasks.
- Pairing: worker subscribes → pending → maintainer approves/denies → issued key
  (hash-only server-side). Denied workers get 401 on poll until approved. The
  dashboard lists pending workers with Approve/Deny and shows the one-time key
  exactly once after approval with the `WORKER_KEY` storage instruction (never
  re-rendered on refresh).
- Capability detection: when `WORKER_CAPABILITIES` is unset the worker probes
  `opencode`/`agy`/`cursor` at startup (each adapter's `checkAvailable()`,
  respecting `*_BIN`), logs `worker_capabilities_detected`, and advertises only
  detected adapters; explicit env overrides verbatim without probing, and none
  detected logs `worker_no_adapters_detected` and claims nothing. `custom` is
  never auto-detected.
- Project provisioning (00007): maintainer assigns via
  `POST /api/v1/projects/:id/prepare {workerId}` (upserts `worker_projects`
  `pending`, broadcasts WS `project:configure`); maintainers read assignments via
  `GET /api/v1/projects/:id/assignments` (worker name/status joined, ordered by
  creation, 404 for unknown projects). Workers pull
  `GET /api/v1/workers/me/project-assignments` each tick and report
  `preparing|ready|failed` (`POST .../:projectId/status`), cloning/syncing the
  canonical clone at `$WORKER_DATA_DIR/projects/{projectId}/clone` and running
  each adapter in a detached per-run worktree
  (`.../worktrees/{runId}`, removed on every outcome). Dispatches are offered
  and claimable only when the assignment is `ready`; `next`/`claim` carry
  `project {id, name, repoUrl, branch}`. On success a dirty worktree is
  committed to `orchestrator/{dispatchId}` and pushed to origin
  (`evidence.delivery`); `filesChanged` comes from `git status --porcelain -z`
  (runner self-report ignored), a clean tree reports `pushed: false`, and
  failed/cancelled runs never commit or push. Git credentials stay
  worker-local (`GIT_TERMINAL_PROMPT=0`); the orchestrator never sees them.
- Orchestrator tracking workspace (00007 AC14): per-project clone at
  `$ORCH_WORKSPACE_DIR/{projectId}/clone` (env `ORCH_WORKSPACE_DIR`, default
  beside the SQLite DB) with `project_workspaces` metadata, ensured
  asynchronously on `prepare` and pulled to the delivery branch
  asynchronously after a pushed finish. Endpoints:
  `GET /api/v1/projects/:id/workspace`,
  `POST /api/v1/projects/:id/workspace/pull`.
- SQLite (`better-sqlite3`, WAL), REST `/api/v1/*` + WS `/ws`
  (`dispatch:cancel`, `project:configure`), systemd units.
- `web/`: dependency-free static SPA served by the orchestrator (`GET /` shell,
  hash routes `#/` + `#/projects/:id` + `#/runs/:dispatchId`); session cookie
  auth, API-gated reads, `run:log` WS tail with 5s polling fallback. The
  maintainer flow needs no curl: worker Approve/Deny + one-time key panel,
  project form collecting name + `repoUrl` (required) + optional `branch`
  (shown on project detail), and project Prepare (approved-worker select),
  assignments, and tracking-workspace panels with Pull tracking.
- Surgical diffs, portable relative paths, no secrets/DBs in repo, tokens per §6.
- **No backward/legacy compatibility:** this is a new project with no released
  consumers to protect. Specs and implementations must always choose the best
  current design — replace old behavior outright instead of adding shims, dual
  paths, migrations for pre-release databases, or deprecation layers. Breaking
  API/schema/behavior changes are expected; update tests, docs (§9), and specs
  in the same delivery, and recreate early databases/worker state from scratch
  when needed. If a design choice exists only to preserve an old behavior,
  delete the old behavior instead.

## 6. Deployment topology & placeholder tokens

Docs and specs never hardcode LAN addresses, ports, URLs, or credentials:

| Token | Meaning |
|---|---|
| `$ORCH_HOST` / `$ORCH_PORT` | Orchestrator host / HTTP port |
| `$ORCH_URL` | Orchestrator base URL (`http://$ORCH_HOST:$ORCH_PORT`) |
| `$WORKER_NAME` | Worker/agent display name for subscribe |
| `$WORKER_KEY` | Issued key from one-time approval (worker-side only, never committed) |
| `$WORKER_SLOTS` | Worker concurrent-job slots (default 2, operator-tuned) |
| `$ORCH_ADMIN_PASSWORD` | Maintainer admin password for orchestrator mode (via `ORCHESTRATOR_ADMIN_PASSWORD`, never committed) |
| `$ORCH_WORKSPACE_DIR` | Orchestrator tracking-workspace root (via `ORCH_WORKSPACE_DIR`; default beside the SQLite DB) |
| `$WORKER_DATA_DIR` | Worker data root (via `WORKER_DATA_DIR`; holds `projects/{projectId}/clone` + per-run worktrees) |

Real values live in local `.env` / systemd environment only (see `.env.example` when it lands).

## 7. CI/CD & agentic code review

- `master` is the only long-lived branch and the only PR target (plus `main` alias).
  Any branch may PR into `master`. Merging requires `review` + `test` checks plus
  conversation resolution.
- `.github/workflows/agentic-code-review.yml` (job `review`): runs
  `jpolvora/agentic-code-reviewers` (`--stack Custom`, policy in
  `.github/agentic-code-reviewers-prompt.md`), publishes threads, fails while any
  thread is unresolved. Draft PRs skipped. Based on `wzp`.
- `.github/workflows/ci.yml` (job `test`): validates every `.sdw/specs/0*.md` +
  `sdw-doctor` + the workspace configuration check (`sdw-config check`), then runs
  `npm ci`, `npm run build`, `npm test`, and `npm run smoke` (runtime source landed in `src/` + `test/`).
- Config: `ORCH_CODE_REVIEW_*` variables; `OPENCODE_API_KEY` / `CURSOR_API_KEY`
  secrets (fork-safe skip when missing). Full details: `.github/README.md`.
- When conventions change, update `.github/agentic-code-reviewers-prompt.md` in the same PR.

## 8. Updating skills from upstream

Canonical source: `jpolvora/spec-driven-workflow`. Requires Node.js 22.20+.

```bash
npx skills list
npx skills update -p -y
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
```

Rules: `update` overwrites `.agents/skills/` — review `git diff` after; commit the
refreshed tree with `skills-lock.json`; never commit `.env` or secrets.

## 9. Documentation maintenance (mandatory after every spec run)

`AGENTS.md` and `README.md` are part of the delivered product. Update them in the
same commit/PR whenever the change alters any of:

| Change | Minimum documentation update |
|---|---|
| Architecture, pairing, AgentRunner, file layout | `AGENTS.md` §5 + tree; `README.md` architecture |
| npm scripts or test commands | `AGENTS.md` §3; `README.md` commands |
| REST routes, WS events, pairing endpoints | `AGENTS.md` §5; `README.md` API notes |
| SQLite schema, worker states, stored settings | `AGENTS.md` §5; `README.md` persistence notes |
| Web UI routes or views | `AGENTS.md` §5; `README.md` dashboard section |
| CI workflows, review gates, branch model | `AGENTS.md` §7; `README.md` CI/CD + `.github/README.md` |
| Security rules (keys, secrets, data deletion) | `AGENTS.md` §5–§6 + matching README warning |

Done means: no stale statements, no orphan sections, commands executed as written,
no deployment values (tokens per §6 only), spec registry synced via `sdw-spec`.
