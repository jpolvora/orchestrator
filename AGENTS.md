# AGENTS.md — Orchestrator

> Homelab orchestrator (v0.0.1): single-package Node+TS, `role: orchestrator|worker`,
> REST+WS, SQLite, systemd. Worker = agent (`AgentRunner`: Opencode now, Agy later),
> SDW skills on every runner. MCP/TUI deferred.

This document provides architectural context, API contracts, security rules, and
development guidelines for AI coding agents operating on this repository.
It is updated as specs are run/finished — keeping it aligned with `README.md`,
`PRODUCT.PRD.md`, and `.sdw/specs/`, along with related files.

**Documentation audiences (keep both in sync, §9):** `README.md` is the human
entry point (visual topology, quick start, step-by-step start/config per role);
this file is the agent contract (dense tables of exact env/flag semantics,
defaults, failure modes, and persistence constraints in §3 + §6). When start/config
behavior changes, update the README walkthrough *and* the §6 tables in the same PR;
§6 is authoritative for values, README for sequencing.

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

**Alias / command route — `sdw` / `sdw-skills`:** In developer prompts in this repo,
bare `sdw` and `sdw-skills` (also `sdw skills`, `/sdw`, `update sdw-skills`, …) always
refer to the upstream **sdw-skills** project —
[`github.com/jpolvora/spec-driven-workflow`](https://github.com/jpolvora/spec-driven-workflow) —
whose skills are installed locally in `.agents/skills/` with the Skills CLI
(`npx skills …`, pinned per-skill in `skills-lock.json`). They do **not** mean this
orchestrator codebase, and they do not override an explicit `sdw-<name>` skill
invocation (`sdw-spec`, `sdw-run`, …), which keeps the routing above. Route:

| Developer says | Agent action |
|---|---|
| `update sdw` / `update sdw-skills` / `update sdw to latest version` / `sdw update` | Check installed state vs `skills-lock.json` (`npx skills list`), then install/update to latest upstream per §8 (`npx skills update -p -y`; `npx skills add jpolvora/spec-driven-workflow -y` if missing/not installed), review `git diff` + refreshed `skills-lock.json`, run `sdw-doctor check` + `sdw-config check`, report before/after |
| `install sdw` / `install sdw-skills` / `add sdw-skills` | Fresh install per §8 (`npx skills add jpolvora/spec-driven-workflow -y`, or `npx skills install` to restore exactly from `skills-lock.json`), then same verification |
| `sdw` / `sdw-skills` (status / version / check only) | Report only: `npx skills list`, `skills-lock.json` sources/commits, `sdw-doctor check`; do not update unless asked |

Local installs (`.agents/skills/`) take priority over global (`~/.agents/skills`).
Verify with `sdw-router scan`. Never hand-edit shipped skill files — raise fixes
upstream in `jpolvora/spec-driven-workflow` (file an issue there) and re-run the
update; the installed copy is read-only.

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

Runtime commands (core API `src/`, worker daemon `src/worker/`, dashboard `web/`
all landed; `npm test` E2E stays homelab-only, like wzp). One binary
(`dist/index.js`, `npm start`); exact env/flag semantics + defaults: §6.
Human sequencing (foreground trial → systemd → approval → first task): `README.md`.

```bash
npm ci && npm run build && npm test
npm run smoke   # first-task flow vs tmp origin (stub adapter; SMOKE_REAL_CLI=opencode|agy|cursor for a real CLI)

# foreground / dev (role: --role flag > ORCH_ROLE > default orchestrator; equivalent forms)
ORCHESTRATOR_ADMIN_PASSWORD=$ORCH_ADMIN_PASSWORD ORCH_PORT=3000 npm start -- --role=orchestrator
ORCHESTRATOR_ADMIN_PASSWORD=$ORCH_ADMIN_PASSWORD ORCH_ROLE=orchestrator npm start
ORCH_ROLE=worker ORCHESTRATOR_URL=$ORCH_URL WORKER_NAME=$WORKER_NAME WORKER_DATA_DIR=./data/worker WORKER_SLOTS=2 npm start -- --role=worker

# systemd (install/configure per README §1–§2; canonical units/env in systemd/)
sudo systemctl enable --now orchestrator.service          # orchestrator host; ExecStart …/dist/index.js --role=orchestrator
sudo systemctl enable --now orchestrator-worker.service   # worker host / combined host; --role=worker
sudo systemctl restart orchestrator.service orchestrator-worker.service   # env is read at startup only
journalctl -u orchestrator.service -n 50 --no-pager       # expect {"event":"listening",...}
journalctl -u orchestrator-worker.service -n 50 --no-pager # expect worker_subscribed → worker_awaiting_approval (first run); after approval+key: worker_loop_started, no awaiting log
curl http://$ORCH_HOST:$ORCH_PORT/api/v1/health           # {"status":"ok","authEnabled":…,"wsEventCounts":…}
curl http://127.0.0.1:3100/health                         # worker host, when UI enabled (default): {"status":"ok","ui":"worker"}
```

Startup hard-fails (`process.exit(1)`, JSON `config_invalid` on stderr) when
orchestrator lacks `ORCHESTRATOR_ADMIN_PASSWORD` or worker lacks
`ORCHESTRATOR_URL`; an invalid `--role`/`ORCH_ROLE` throws before either mode
starts. See §6.7.

## 4. Workflow

1. Grill in rounds (scope → behaviour → evidence), record in `Assumptions & Open Questions`.
2. Update `PRODUCT.PRD.md` first for scope changes.
3. Slice one feature per spec (<15 ACs, EARS format). Cross-reference siblings in `Notes`.
4. `sdw-spec validate` must PASS before `awaiting-approval`. Only maintainer moves to `ready-to-implement`.
5. No code without explicit `implement <spec>` order (per `sdw-rules`).
6. Defect specifications are created with `node .agents/skills/sdw-spec/scripts/sdw_spec.cjs new "<requirements>" --type bugfix`.
7. Imported tracker issues use `sdw-spec import` and keep their provider coordinates so the delivered PR closes the source issue.
8. **Branch → commit → push → PR → converge → merge — honor the active branching model.** Active model: gitflow (§7; `.sdw/config.json` `branching.strategy`). For every fix/chore/prompt/config/update: branch off the integration branch (`develop`) as `chore/<slug>`/`feature/<slug>`/…, commit + save there, push, PR into `develop`, converge required checks (`test` + `review`) + resolve all review threads, then merge (merge commit only, §7). Never commit/push directly on `develop`/`master` (branch protection rejects it, GH006); work already committed locally on a lane is moved onto a work branch and PR'd instead.
9. After every delivery, update docs per §9 in the same PR.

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
- AI-assisted task authoring (00009): maintainer submits a raw idea on the
  project page; an orchestrator-side agent (same adapter registry, not a worker
  dispatch) rewrites it into SDW-shaped spec markdown or grilling questions;
  persisted as `spec_drafts` (status
  `generating|needs_answers|ready|failed|accepted`). Endpoints:
  `POST /api/v1/projects/:id/spec-drafts`,
  `GET /api/v1/projects/:id/spec-drafts`,
  `GET /api/v1/spec-drafts/:id`,
  `POST /api/v1/spec-drafts/:id/answers`,
  `POST /api/v1/spec-drafts/:id/accept`. WS event `spec_draft:updated`.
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
  (`dispatch:cancel`, `project:configure`, `spec_draft:updated`), systemd units.
- `spec_drafts` schema: `id`, `projectId` (FK projects), `rawIdea`,
  `title` (nullable), `generatedSpec` (nullable), `questions` JSON
  `[{id,text}]` default `[]`, `answers` JSON `[{questionId,text,round}]`
  default `[]`, `status` CHECK `generating|needs_answers|ready|failed|accepted`,
  `agentType`, `model` (nullable), `rounds` INTEGER default 0, `error`
  (nullable), `acceptedTaskId` (nullable FK tasks), `createdAt`,
  `updatedAt`.
- `web/`: dependency-free static SPA served by the orchestrator (`GET /` shell,
  hash routes `#/` + `#/projects/:id` + `#/runs/:dispatchId`); session cookie
  auth, API-gated reads, `run:log` WS tail with 5s polling fallback. The
  maintainer flow needs no curl: worker Approve/Deny + one-time key panel,
  project form collecting name + `repoUrl` (required) + optional `branch`
  (shown on project detail), and project Prepare (approved-worker select),
  assignments, and tracking-workspace panels with Pull tracking.
  Redesign (00010, presentation-only in `web/index.html`/`styles.css`/`app.js`;
  no route/API/auth/session/pairing/lifecycle/WS change, no new dependency,
  font, or build step): authenticated views share an app shell — left sidebar
  (`aside` + labelled `nav`, brand/Dashboard/Projects/Workers/WS indicator,
  `aria-current="page"` active state, `#/projects/:id` links) beside `main`;
  login stays standalone. Token-driven CSS (custom properties, dark scheme via
  `prefers-color-scheme`, 13px system-ui, radii ≤8px, no gradients/backdrop
  blur/glow shadows/emoji chrome/external assets). Project page: read-only
  `backlog|dispatched|running|done|failed|cancelled` board (label+count
  headers, muted empty placeholders, cards never drag, Edit/Dispatch/Delete +
  View-run when known), task creation behind a **New task** toggle, and
  Prepare/assignments/tracking-workspace in a secondary `aside` rail beside
  the board; run view in the same shell/tokens. Below ~900px the sidebar
  collapses to a horizontal top strip, the rail stacks below the board, and
  board columns scroll horizontally with no action lost. Every interactive
  control has an accessible name and a visible `:focus-visible` style; status
  is conveyed by header/card text, never color alone. Regression coverage:
  `test/web-dashboard-redesign.test.mjs` (shell/active state/board/tokens/
  anti-slop/responsive/a11y + approve-once, dispatch, prepare, pull tracking,
  run cancel/log flows) alongside `test/web-dashboard.test.mjs`.
- Worker monitoring UI (00011): the worker process itself serves a strictly
  read-only UI (`web-worker/index.html` + `web-worker/app.js`, shared
  `web/styles.css` tokens, sidebar shell; hash routes `#/` overview,
  `#/jobs`, `#/history`, `#/history/:runId`, `#/schedules`, `#/config`) from
  `src/worker/ui-server.ts` on loopback by default (`WORKER_UI_HOST=127.0.0.1`,
  `WORKER_UI_PORT=3100`, `0` disables; §6.3). Local API (stdlib `node:http`,
  GET-only): `/api/status` (daemon snapshot), `/api/jobs`, `/api/history`
  (newest-first, default limit 50, max 200), `/api/history/:runId` (404
  unknown), `/api/config` (redacted effective config: orchestrator URL, data
  dir, intervals, slots, capabilities, UI host/port; worker key only
  masked/unset, UI token never included), `/health` (no auth, liveness only).
  Optional `WORKER_UI_TOKEN` Bearer gates every `/api/*` (401 otherwise; the
  SPA prompts once and keeps it in `sessionStorage`); a non-loopback bind
  without a token refuses to listen. History comes from the best-effort local
  journal `{WORKER_DATA_DIR}/job-history.jsonl` (mode `0600`, retention
  newest 200, prompt ≤256k chars, log tail ≤4000 chars, corrupt lines skipped
  on read), appended once per terminal outcome (succeeded/failed/cancelled,
  incl. git-preparation/delivery failures, runner errors, heartbeat kill)
  through a single guarded helper: journal and UI failures are logged and
  swallowed and never fail, delay, or alter a job (AC13). No dispatch,
  cancel, approve, restart, or config-write endpoint or control exists in
  any view. Regression coverage: `test/worker-ui.test.mjs` (enable/disable,
  invalid config, bind-failure resilience, non-loopback refusal, token
  gating, journal append/cap/corrupt-line tolerance, history/detail APIs,
  secret redaction) with injected snapshot/journal/static-dir options and a
  stub daemon.
- Surgical diffs, portable relative paths, no secrets/DBs in repo, tokens per §6.
- **No backward/legacy compatibility:** this is a new project with no released
  consumers to protect. Specs and implementations must always choose the best
  current design — replace old behavior outright instead of adding shims, dual
  paths, migrations for pre-release databases, or deprecation layers. Breaking
  API/schema/behavior changes are expected; update tests, docs (§9), and specs
  in the same delivery, and recreate early databases/worker state from scratch
  when needed. If a design choice exists only to preserve an old behavior,
  delete the old behavior instead.
- **Installed SDW skills are read-only:** never hand-edit files under
  `.agents/skills/`. They are vendored from the upstream
  `jpolvora/spec-driven-workflow` repository and must always be updated from
  there (`npx skills update -p -y`, or `npx skills add`/`install`). If a skill
  misbehaves or a fix is needed, file an issue against the upstream repo and
  re-run the update after it lands — do not patch the local copy. Verify with
  `sdw-router scan` and `sdw-doctor check` after any update.

## 6. Runtime configuration reference (authoritative for values)

Canonical env templates: `systemd/orchestrator.env.example`,
`systemd/worker.env.example` (copied to `/etc/orchestrator/{orchestrator,worker}.env`,
mode `600`). There is **no** root `.env.example`; foreground runs take the same
vars inline (README quick start). Env is read once at startup — every change
needs process/service restart. Blank/whitespace-only values count as unset
(`.trim()` then fallback) everywhere below.

### 6.1 Role selection (`src/config.ts: resolveRole`, `src/index.ts`)

Precedence: `--role <v>` / `--role=<v>` argv > `ORCH_ROLE` env > default
`orchestrator`. Values trimmed + lower-cased; anything outside
`orchestrator|worker` throws (`Invalid role …`) before any mode starts.
Systemd units always pass the flag (`--role=orchestrator` /
`--role=worker`), so env role is foreground-only in practice. Both roles run
the same `dist/index.js`.

### 6.2 Orchestrator env (`src/index.ts: startOrchestratorMode`)

| Var | Required | Default / fallback | Notes |
|---|---|---|---|
| `ORCHESTRATOR_ADMIN_PASSWORD` | **yes** | — | Blank → JSON `config_invalid` (`level:error`) + exit 1. Maintainer session login (`POST /api/v1/auth/login`). |
| `ORCH_PORT` | no | `PORT`, else `3000` (`Number(ORCH_PORT ?? PORT ?? 3000)`) | Listen port for REST + WS + `GET /` dashboard. |
| `ORCH_DB_PATH` | no | `data/orchestrator.db` (rel. to `WorkingDirectory`) | Parent dir auto-created (`db.ts`); WAL SQLite, all durable state. |
| `ORCH_WORKSPACE_DIR` | no | `<dirname(ORCH_DB_PATH)>/workspaces` (`:memory:` DB → `$TMPDIR/orchestrator-workspaces`; `workspace.ts: resolveWorkspaceDir`) | Tracking clones at `{dir}/{projectId}/clone`. |
| `COORDINATOR_ENABLED` | no (off) | off unless `1\|true\|yes\|on` (trimmed, lower-cased) | §6.5. |
| `SPEC_DRAFT_AGENT_TYPE` | no | `opencode` | §6.5b. |
| `SPEC_DRAFT_MODEL` | no | unset | §6.5b. |
| `SPEC_DRAFT_MAX_ROUNDS` | no | `5` | §6.5b. |

### 6.3 Worker env (`src/worker/config.ts: resolveWorkerConfig`)

| Var | Required | Default / fallback | Notes |
|---|---|---|---|
| `ORCHESTRATOR_URL` | **yes** | — | Blank → `config_invalid` + exit 1 (checked in `index.ts` *and* `resolveWorkerConfig`). Trailing slashes stripped. Only outbound REST/WS target besides git origins. |
| `WORKER_NAME` | no | `os.hostname()` | Subscribe display name (unless persisted identity name wins on re-subscribe). |
| `WORKER_KEY` | after approval | `null` (pending) | Bearer key; first run subscribes `pending`, dashboard shows one-time key, maintainer writes it into env (+ restart) or identity file (below). Denied/unknown key → 401 on poll/heartbeat; claimed work requires approved. Never commit/log. |
| `WORKER_DATA_DIR` | no | `/var/lib/orchestrator-worker` | `projectsDir = {dataDir}/projects`; clones `{projectsDir}/{id}/clone`, worktrees `{projectsDir}/{id}/worktrees/{runId}`. Directory auto-created on identity save. |
| `WORKER_SLOTS` | no | `2` | `parsePositiveInt`: non-integer/≤0/blank → 2. Advertised as `slotsTotal`; heartbeat reports `slotsBusy/slotsAvailable`. |
| `WORKER_CAPABILITIES` | no | unset/blank → auto-detect (§6.4) | Set → comma-split, trimmed, verbatim, **no probing**. |
| `WORKER_POLL_INTERVAL_MS` | no | `5000` | `parsePositiveInt` fallback as above. Advanced/test tuning only. |
| `WORKER_HEARTBEAT_INTERVAL_MS` | no | `15000` | Same parsing; heartbeat carries capabilities + slots. |
| `SDW_SKILLS_DIR` | no | candidates: `$SDW_SKILLS_DIR`, `{cwd}/.agents/skills`, `{cwd}/skills` | `verifySdwSkillsPresent` requires `sdw-rules`+`sdw-router`+`sdw-spec` (`SKILL.md` each) in *some* candidate root; throws before claim when missing. |
| `WORKER_UI_HOST` | no | `127.0.0.1` | Worker monitoring UI bind host (§5). Blank → loopback default. Loopback = `127.0.0.1`, `::1`, `localhost` (case-insensitive); non-loopback without a token refuses to listen (below). |
| `WORKER_UI_PORT` | no | `3100`; `0` disables the UI | Port must be an integer `0`–`65535`; non-integer/out-of-range sets `uiPortInvalid` → `worker_ui_config_invalid` logged, no UI, daemon continues (§6.7). |
| `WORKER_UI_TOKEN` | no (required for non-loopback) | unset (`null`) | Bearer token gate for every UI `/api/*` request (401 otherwise; `/health` + static shell stay open so the SPA can prompt). Blank = unset. Non-loopback `WORKER_UI_HOST` without it refuses to listen. Never displayed by `GET /api/config`; never commit/log. |

Worker identity persistence (`src/worker/identity.ts`): `{WORKER_DATA_DIR}/identity.json`,
mode `0600`, holds `{workerId, workerKey, name}` — survives restarts; corrupt/
absent file → re-subscribe. Key resolution (`loop.ts: ensureIdentity/effectiveKey/tick`):
persisted `identity.json` key wins; a `WORKER_KEY` env value fills it in when the
file has none (merged + persisted at startup) and `effectiveKey()` falls back to
env — the env-in-`worker.env` + restart flow in README is the supported systemd
path. A key written into `identity.json` while running is adopted live next tick
(`worker_key_loaded`, no restart, not seen on the env-restart path).

### 6.4 Adapter envs (`src/worker/agent-runner.ts: createRunner`)

Registry order `opencode, agy, cursor, custom` (`SUPPORTED_AGENT_TYPES`);
selected per dispatch by `Dispatch.agentType`. All `_BIN`/`_MODEL` values are
trimmed; blank = default. `custom` is **never** auto-detected.

| agentType | Binary var (default) | Model var | argv shape | `checkAvailable()` |
|---|---|---|---|---|
| `opencode` | `OPENCODE_BIN` (`opencode`) | `OPENCODE_MODEL` | `run [--model M] <prompt>` | `<bin> --version`, 10s timeout |
| `agy` | `AGY_BIN` (`agy`) | `AGY_MODEL` | `run [--model M] <prompt>` | same |
| `cursor` | `CURSOR_BIN` (`cursor`) | `CURSOR_MODEL` | `run [--model M] <prompt>` | same |
| `custom` | `CUSTOM_AGENT_BIN` (**required**, else fail-before-claim) | `CUSTOM_AGENT_MODEL` | `[…CUSTOM_AGENT_ARGS] [--model M] <prompt>`; args = whitespace-split | same |

Auto-detection (only when `WORKER_CAPABILITIES` unset/blank): probes
`opencode|agy|cursor` via `checkAvailable()` respecting `*_BIN` at startup;
success → `worker_capabilities_detected` (advertised list), zero successes →
`worker_no_adapters_detected` (error log; tick still reconciles projects but
polls/claims nothing until a restart with a working CLI). Runner output is capped (256k-char tail retained);
abort = SIGTERM then SIGKILL after 5s. Runner-reported `filesChanged` is
ignored — git porcelain in the worktree is authoritative (§5).

### 6.5 Coordinator env (`src/coordinator.ts: resolveCoordinatorConfig`)

Orchestrator-side only, disabled by default. `COORDINATOR_ENABLED` ∈
`{1,true,yes,on}` enables; `COORDINATOR_AGENT_TYPE` default `opencode`;
`COORDINATOR_MODEL` default unset. `createCoordinatorRunner` overlays the
model onto the per-adapter var (`*_MODEL` / `CUSTOM_AGENT_MODEL`) and reuses
`createRunner` — so the same `*_BIN` vars and §6.4 rules apply **on the
orchestrator host**. Failure never blocks worker finish/follow-up creation.

### 6.5b Spec drafter env (`src/spec-drafter.ts: resolveSpecDrafterConfig`)

Orchestrator-side only; no enable flag (submit-time preflight surfaces `503`
when the runner is unavailable). `SPEC_DRAFT_AGENT_TYPE` default `opencode`;
`SPEC_DRAFT_MODEL` optional (same per-adapter overlay as coordinator);
`SPEC_DRAFT_MAX_ROUNDS` default `5` (positive-integer parsing with fallback).
`createSpecDrafterRunner` overlays the model onto the per-adapter var and
reuses `createRunner` — same `*_BIN` vars and §6.4 rules apply **on the
orchestrator host**. Failure transitions the draft to `failed` with the error
stored.

### 6.6 systemd constraints (`systemd/*.service`, README install steps)

- Units hardcode: `User/Group=orchestrator`, `WorkingDirectory=/opt/orchestrator`,
  `ExecStart=/usr/bin/node /opt/orchestrator/dist/index.js --role=…`,
  `EnvironmentFile=/etc/orchestrator/{orchestrator,worker}.env`,
  `Restart=on-failure`, `RestartSec=5`. Non-default checkout/node/user ⇒ edit
  the installed unit copy consistently (`which node` for the interpreter path).
- `StateDirectory=orchestrator` (orchestrator unit) ⇒ `/var/lib/orchestrator`:
  `ORCH_DB_PATH` **must** point under it (example:
  `/var/lib/orchestrator/orchestrator.db`) or restarts/state resets break.
- `StateDirectory=orchestrator-worker` ⇒ `/var/lib/orchestrator-worker`:
  `WORKER_DATA_DIR` must equal it in `worker.env` (code default happens to match).
- Combined host: install **both** units + **both** env files; shared checkout
  and service user, separate env/state. Update flow: `git pull && npm ci &&
  npm run build` in the checkout, then restart unit(s); `/etc/orchestrator/*.env`
  is never overwritten by updates.

### 6.7 Startup failures & verification probes

| Symptom (journal/stderr) | Root cause | Fix |
|---|---|---|
| `config_invalid … ORCHESTRATOR_ADMIN_PASSWORD is required` + exit 1 | §6.2 blank password | Set it in env file; restart |
| `config_invalid … ORCHESTRATOR_URL is required` + exit 1 | §6.3 blank URL | Set `ORCHESTRATOR_URL`; restart |
| `Invalid role "…"` throw | bad `--role`/`ORCH_ROLE` | `orchestrator\|worker` only (§6.1) |
| `worker_awaiting_approval` (info; poll got 401/403) | token not approved: no key yet, still `pending`, or `denied` | Dashboard Approve → copy one-time key → `WORKER_KEY` → restart (§5 pairing) |
| `worker_no_adapters_detected` | no CLI passed `--version` probe | Install/auth as service user, fix `*_BIN`, restart |
| `agent_unavailable_before_claim` (warn) | dispatch `agentType` runner missing at claim (incl. `custom` w/o `CUSTOM_AGENT_BIN`) | Same as above; dispatch stays queued |
| `Required SDW skills missing: …` | §6.3 candidate roots lack a `SKILL.md` | Fix checkout `WorkingDirectory` or set `SDW_SKILLS_DIR`; restart |
| `worker_ui_config_invalid` / `worker_ui_listen_failed` (error; no UI, daemon continues) | Invalid `WORKER_UI_PORT`, non-loopback `WORKER_UI_HOST` without `WORKER_UI_TOKEN`, or port already bound | Fix port/host, set a token for non-loopback binds (or stay loopback), free the port; restart. Use `WORKER_UI_PORT=0` to disable deliberately (`worker_ui_disabled`) |
| `journal_append_failed` (warn; job outcome unaffected) | Local journal write failed (data dir unwritable/full) | Fix `WORKER_DATA_DIR` writability/capacity; restart. The finished job still reports upstream normally — history for that run is simply missing locally |

Probes: orchestrator `GET /api/v1/health` → `{status:"ok",authEnabled,wsEventCounts}`;
startup JSON `listening` (bound port + `dbPath`); worker `worker_loop_started`,
`worker_subscribed`, `worker_ws_connected`. Approval state is authoritative in
the dashboard/`workers.status`, not in env. Worker UI (when enabled):
`worker_ui_listening {host, port}` at startup and `GET /health` on the UI
port → `{status:"ok",ui:"worker"}` (no auth, no data); `worker_ui_disabled`
when `WORKER_UI_PORT=0`.

### 6.8 Deployment topology & placeholder tokens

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
| `$WORKER_UI_TOKEN` | Optional Bearer token for the worker monitoring UI API (via `WORKER_UI_TOKEN`; worker-side only, never committed, never shown by the UI) |

Real values live in `/etc/orchestrator/*.env` (systemd) or the shell env
(foreground) only. Full env tables: §6.2–§6.5 above; human walkthrough:
`README.md` (§§1–2). Smoke harness (`scripts/smoke-first-task.mjs`) sets its
own throwaway values (`WORKER_POLL_INTERVAL_MS=100`, heartbeat `200`, stub
`CUSTOM_AGENT_BIN`) — never copy those to a real host.

## 7. Branching (gitflow), CI/CD & agentic code review

Gitflow is the repository branch model; it is enforced by GitHub branch
protection plus the `gitflow-guard` CI job, not by convention alone.

| Branch | Role | Opened from | PR target | Protection / rules |
|---|---|---|---|---|
| `master` | Release lane; always the last shipped state | — | — | required checks `test` + `review` + `gitflow-guard`, conversation resolution, no direct push, no force-push/delete |
| `develop` | Integration lane; GitHub **default branch** | `master` (bootstrap only) | — | required checks `test` + `review`, conversation resolution, no direct push, no force-push/delete |
| `feature/<slug>`, `bugfix/<slug>`, `chore/<slug>`, `refactor/<slug>` | One unit of work | `develop` | `develop` | auto-deleted after merge |
| `release/<version>` | Freeze + stabilize a release; only fixes land here | `develop` | `master` | after merge, back-merge `master` → `develop` |
| `hotfix/<version>` | Urgent production fix | `master` | `master` | after merge, back-merge `master` → `develop` |

- Merge method: **merge commits only** (squash and rebase are disabled repo-wide)
  so release merges and back-merges keep their history; merged branches are
  deleted automatically.
- `gitflow-guard` (job in `ci.yml`) fails any PR into `master` whose head is not
  `release/*` or `hotfix/*`; it passes immediately for `develop` PRs and push runs.
  `main` remains accepted as an alias of the release lane.
- `.sdw/config.json` mirrors the model: `branching.strategy: gitflow` with
  `workBranch`/`integrationBranch` = `develop`, so SDW feature branches start on
  `develop` and delivery PRs target it.
- `.github/workflows/agentic-code-review.yml` (job `review`): runs
  `jpolvora/agentic-code-reviewers` (`--stack Custom`, policy in
  `.github/agentic-code-reviewers-prompt.md`) on PRs into `develop` and `master`,
  publishes threads, fails while any thread is unresolved. Draft PRs skipped.
  Based on `wzp`.
- `.github/workflows/ci.yml` (job `test`): validates every `.sdw/specs/0*.md` +
  `sdw-doctor` + the workspace configuration check (`sdw-config check`), then runs
  `npm ci`, `npm run build`, `npm test`, and `npm run smoke` (runtime source landed in `src/` + `test/`).
- Config: `ORCH_CODE_REVIEW_*` variables; `OPENCODE_API_KEY` / `CURSOR_API_KEY`
  secrets (fork-safe skip when missing). Full details: `.github/AUTOMATION.md`.
- When conventions change, update `.github/agentic-code-reviewers-prompt.md` in the same PR.

## 8. Updating skills from upstream

This project uses the **sdw-skills** project (aliases: `sdw`, `sdw-skills`; §2 route
table). Canonical source: [`github.com/jpolvora/spec-driven-workflow`](https://github.com/jpolvora/spec-driven-workflow)
(package `spec-driven-workflow`). Skills are installed into `.agents/skills/` with the
Skills CLI (`npx skills …`) and pinned per skill in `skills-lock.json`
(`source: jpolvora/spec-driven-workflow`, `sourceType: github`). Requires Node.js
26 LTS (this project's pin: `package.json` engines + `.nvmrc`; upstream minimum is 22.20+).

```bash
# fresh install / reinstall (add), or restore exactly what's locked (install)
npx skills add jpolvora/spec-driven-workflow -y
npx skills install            # restore from skills-lock.json (--dry-run = preview only)

# update sdw / sdw-skills to latest (check first, then update)
npx skills list               # what is installed, from which source
npx skills update -p -y       # project skills only, non-interactive
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
```

Rules: `add`/`install`/`update` overwrite `.agents/skills/` — review `git diff` after; commit the
refreshed tree with `skills-lock.json`; never commit `.env` or secrets. On an update
route (§2), report the `skills-lock.json` commits before/after.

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
| CI workflows, review gates, branch model | `AGENTS.md` §7; `README.md` CI/CD + `.github/AUTOMATION.md` |
| Security rules (keys, secrets, data deletion) | `AGENTS.md` §5–§6 + matching README warning |
| Start/config instructions (roles, env, systemd, adapters) | `README.md` human walkthrough (§§1–3) **and** `AGENTS.md` §3+§6 tables, same PR; verify values against `src/config.ts`, `src/index.ts`, `src/worker/config.ts`, `src/worker/agent-runner.ts`, `src/coordinator.ts`, `systemd/*.env.example` |

Done means: no stale statements, no orphan sections, commands executed as written,
no deployment values (tokens per §6 only), spec registry synced via `sdw-spec`.
