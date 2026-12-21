# Orchestrator — homelab spec-driven agent coordination

One package, two roles, same binary:

- **Orchestrator** — the brain. Serves the dashboard + REST/WS API, owns specs,
  projects, tasks and dispatches, and keeps one tracking git clone per project.
- **Worker** — the hands. Runs on each agent host, polls the orchestrator, and
  executes claimed work locally through an agent CLI (`opencode`, `agy`,
  `cursor`, or a custom command) in a throwaway git worktree.

```text
┌──────────────────────────────┐        poll / heartbeat / claim        ┌──────────────────────────────┐
│  ORCHESTRATOR host           │  ◄───────────────────────────────────  │  WORKER host(s)              │
│                              │     worker always connects first       │                              │
│  • web dashboard  (GET /)    │                                        │  • agent CLI(s) + SDW skills │
│  • REST /api/v1/*  +  WS /ws │                                        │  • clone + per-run worktree  │
│  • SQLite (all state)        │                                        │  • push orchestrator/{id}    │
│  • tracking clone / project  │ ── delivery branch pulled here ─────►  │    branch to project origin  │
└──────────────────────────────┘                                        └──────────────────────────────┘
```

> **New here?** Start with [Quick start](#quick-start) (5 minutes, one machine),
> then read [Orchestrator](#1-orchestrator) and [Worker](#2-worker) to run it
> properly. Agents: the machine-checked contract lives in `AGENTS.md` (§3, §6).

> Status: v0.0.1. `src/` (orchestrator core), `src/worker/` (worker daemon) and
> `web/` (dashboard) are implemented. Source of truth: `DRAFT-SPEC.MD` (frozen)
> → `PRODUCT.PRD.md` (authoritative) → `.sdw/specs/*.md` (implementable slices).

## How it works

```text
maintainer ──► dashboard ──► creates project + task ──► dispatch (queued)
                                                              │
worker poll (5s) ──► claim ──► clone/worktree ──► agent CLI runs ──► handoff + evidence
                                                              │                    │
                       heartbeat (15s, slots) ◄───────────────┘                    ▼
                              orchestrator/{dispatchId} pushed ──► tracking clone pulled
```

| | Orchestrator | Worker |
|---|---|---|
| Runs | REST + WS, dashboard, SQLite | poll/claim/run loop, local read-only monitoring UI + job journal |
| Needs | admin password, DB path | orchestrator URL, agent CLI, git push key |
| Stores | DB file, tracking clones (`$ORCH_WORKSPACE_DIR`) | identity + clones + worktrees + job history (`$WORKER_DATA_DIR`) |
| Ever dials out to… | project git origins (fetch) | orchestrator (`$ORCH_URL`) + project origins (push) |

One host can run **both** roles (two systemd units, or two terminals). Multiple
workers are fine: each runs up to `WORKER_SLOTS` jobs at once (default 2);
dispatches stay queued while every worker is full and release oldest-first.

## Quick start

> Try it on one machine first. No systemd, no root. You only need Node 26 LTS,
> `git`, and one authenticated agent CLI if you want a real run to finish
> (`npm run smoke`, below, works with a stub instead).

**1 — build once**

```bash
npm ci && npm run build
```

**2 — terminal A: start the orchestrator**

```bash
ORCHESTRATOR_ADMIN_PASSWORD=<choose-a-password> ORCH_PORT=3000 npm start
# (role defaults to orchestrator; add --role=orchestrator or ORCH_ROLE=orchestrator to be explicit)
```

Check it: `curl http://localhost:3000/api/v1/health` → `{"status":"ok",...}`.
Database is created at `./data/orchestrator.db` (details in
[Orchestrator config](#orchestrator-configuration)).

**3 — terminal B: start a worker (first run, no key yet)**

```bash
ORCH_ROLE=worker ORCHESTRATOR_URL=http://localhost:3000 WORKER_NAME=my-worker \
WORKER_DATA_DIR=./data/worker npm start
# WORKER_DATA_DIR here is a writable local folder; the systemd default is /var/lib/orchestrator-worker
```

The worker subscribes and shows up as **pending** in the dashboard
(`http://localhost:3000`, sign in with the password from step 2), and its log
says `worker_awaiting_approval`. That is expected — a human must approve it.

**4 — approve it, then give the worker its key**

In the dashboard, click **Approve** on the pending worker and copy the key from
the panel. **The key is shown exactly once** — paste it now, you cannot see it
again. Stop terminal B (`Ctrl-C`) and restart it with the key added:

```bash
ORCH_ROLE=worker ORCHESTRATOR_URL=http://localhost:3000 WORKER_NAME=my-worker \
WORKER_KEY=<key-from-dashboard> WORKER_DATA_DIR=./data/worker npm start
```

The worker now comes online with free slots. Keep the same `WORKER_DATA_DIR`:
identity persists there across restarts.

**5 — deliver the first task**

Follow [First delivered task](#3-first-delivered-task) — create a project,
**Prepare** it on the worker, dispatch a task, watch the live run, and verify
the `orchestrator/{dispatchId}` branch on the project origin.

Prefer no real CLI yet? `npm run smoke` drives the whole packaged flow
(server + worker + git) against a temporary origin with a stub adapter.

## Run it properly (systemd, per host)

Docs never hardcode LAN addresses or credentials — `$TOKENS` below are replaced
by your real values in `/etc/orchestrator/*.env` on each host (never committed).

### Prerequisites (per host)

| Need | Orchestrator host | Worker host |
|---|---|---|
| Node.js ≥ 26 LTS, `git`, `bash` | ✓ | ✓ |
| Full repo checkout + SDW skills (`.agents/skills/`) | ✓ | ✓ |
| Agent CLI (`opencode` / `agy` / `cursor`) installed **and authenticated as the `orchestrator` service user** | only for the optional coordinator | ✓ |
| SSH deploy key with **push** access to each project origin, in `known_hosts` (`GIT_TERMINAL_PROMPT=0`; never prompts) | — | ✓ |
| SSH key with **fetch** access to each project origin, in `known_hosts` | ✓ | — |

### Install (each host)

```bash
# 1. Service user + full repo checkout at /opt/orchestrator
sudo useradd --system --home /opt/orchestrator --shell /usr/sbin/nologin orchestrator
sudo git clone <full-repo-url> /opt/orchestrator
cd /opt/orchestrator && npm ci && npm run build

# 2. Env files from the examples; replace every $TOKEN, keep them secret (chmod 600)
sudo install -d /etc/orchestrator
sudo cp systemd/orchestrator.env.example /etc/orchestrator/orchestrator.env   # orchestrator host
sudo cp systemd/worker.env.example       /etc/orchestrator/worker.env          # worker host
sudo chmod 600 /etc/orchestrator/*.env

# 3. Units: orchestrator.service on the orchestrator host,
#    orchestrator-worker.service on the worker host (both on a combined host)
sudo cp systemd/orchestrator.service systemd/orchestrator-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now orchestrator.service          # orchestrator host
sudo systemctl enable --now orchestrator-worker.service   # worker host / combined host
```

> The shipped units hardcode the checkout (`/opt/orchestrator`), `node`
> (`/usr/bin/node` — check with `which node`), the `orchestrator` user and
> `WorkingDirectory`. If your layout differs, edit the unit copies in
> `/etc/systemd/system/` consistently; the repo copies stay canonical.

Then configure each role:

## 1. Orchestrator

Starts first — workers cannot subscribe until it answers
(`GET /api/v1/health`). It serves the dashboard at `GET /`, the REST API under
`/api/v1/*`, WS at `/ws`, and the SQLite store.

### Orchestrator configuration

Same binary as the worker. Role resolution: `--role` flag > `ORCH_ROLE` env >
`orchestrator` (default). The systemd unit passes `--role=orchestrator`.

| Variable | Required | Default | What it means |
|---|---|---|---|
| `ORCHESTRATOR_ADMIN_PASSWORD` | **yes** | — (exits `config_invalid`) | Maintainer password for the dashboard/API (`$ORCH_ADMIN_PASSWORD`) |
| `ORCH_PORT` (fallback `PORT`) | no | `3000` | HTTP/WS listen port (`$ORCH_PORT`) |
| `ORCH_DB_PATH` | no | `data/orchestrator.db` (relative to `WorkingDirectory`) | SQLite file (WAL); parent dir is auto-created |
| `ORCH_WORKSPACE_DIR` | no | `workspaces/` beside the DB file | Root of tracking clones: `{dir}/{projectId}/clone` |

Systemd example (`/etc/orchestrator/orchestrator.env`, from
`systemd/orchestrator.env.example`):

```bash
ORCH_PORT=$ORCH_PORT
ORCH_DB_PATH=/var/lib/orchestrator/orchestrator.db   # must stay under the unit's StateDirectory
ORCHESTRATOR_ADMIN_PASSWORD=$ORCH_ADMIN_PASSWORD
# ORCH_WORKSPACE_DIR=/var/lib/orchestrator/workspaces   # optional; defaults beside the DB
```

### Start / check / operate

```bash
sudo systemctl enable --now orchestrator.service     # start (+ at boot)
sudo systemctl restart orchestrator.service          # after env or code changes
sudo systemctl stop orchestrator.service             # stop
journalctl -u orchestrator.service -f                # logs (expect {"event":"listening",...})
curl http://$ORCH_HOST:$ORCH_PORT/api/v1/health      # expect {"status":"ok",...}
```

Open `$ORCH_URL` and sign in with the admin password. **Data** that must
survive restarts: the SQLite file at `ORCH_DB_PATH` and the tracking clones
under `ORCH_WORKSPACE_DIR` — point both at disk you back up.

### Optional: coordinator agent

Off by default. Set `COORDINATOR_ENABLED=1` (also `true|yes|on`) plus
optional `COORDINATOR_AGENT_TYPE` (default `opencode`) and
`COORDINATOR_MODEL` in `orchestrator.env`, and install/authenticate that CLI
**on the orchestrator host**. It only summarizes handoffs and authors
follow-ups — it never executes project tasks. Restart the service after
changing it.

### AI-assisted task authoring (spec drafts)

On the project page a maintainer can submit a raw human idea instead of
hand-writing spec markdown. An orchestrator-side agent (same adapter
registry as the coordinator) rewrites it into SDW-shaped spec markdown with
EARS acceptance criteria and recorded assumptions, or asks grilling
questions that the maintainer answers iteratively (cap `SPEC_DRAFT_MAX_ROUNDS`,
default 5). Generation is a persisted async draft (`spec_drafts`) with live
status; nothing becomes a task until the maintainer accepts, which creates a
task with the accepted markdown as `specMarkdown`.

Configuration (orchestrator host, in `orchestrator.env`):

| Variable | Default | What it means |
|---|---|---|
| `SPEC_DRAFT_AGENT_TYPE` | `opencode` | Adapter used for drafting |
| `SPEC_DRAFT_MODEL` | unset | Optional model override (same per-adapter overlay as coordinator) |
| `SPEC_DRAFT_MAX_ROUNDS` | `5` | Grilling round cap; final pass records unanswered gaps as open questions |

If the configured runner is unavailable at submit time, the endpoint returns
`503` and no draft is created; manual task creation stays available. No enable
flag is required. Restart the service after changing these.

## 2. Worker

One worker daemon per agent host. It subscribes once, waits for approval,
then loops: poll (5s) → claim → run agent CLI in a per-run worktree →
heartbeat (15s) → finish with evidence. On success a dirty worktree is
committed to `orchestrator/{dispatchId}` and pushed to the project origin;
failed/cancelled runs never commit or push. Git credentials live only on the
worker host — the orchestrator never sees them. The worker also serves a
local **read-only monitoring UI** on its own host (see
[Local monitoring UI](#local-monitoring-ui-read-only)) and keeps a capped
local job journal, so prompts/results/timings are browsable where they ran;
UI or journal trouble never changes a job's outcome.

### Worker configuration

| Variable | Required | Default | What it means |
|---|---|---|---|
| `--role=worker` / `ORCH_ROLE=worker` | **yes** (to be a worker) | — | Selects worker mode; needs `ORCHESTRATOR_URL` |
| `ORCHESTRATOR_URL` | **yes** | — (exits `config_invalid`) | Base URL (`$ORCH_URL`); reached from this host over REST+WS |
| `WORKER_NAME` | no | machine hostname | Display name shown at subscribe (`$WORKER_NAME`) |
| `WORKER_KEY` | after approval | empty → worker stays **pending** | Issued key from dashboard approval (`$WORKER_KEY`); shown once, stored only here |
| `WORKER_DATA_DIR` | no | `/var/lib/orchestrator-worker` | Identity (`identity.json`), project clones, per-run worktrees |
| `WORKER_SLOTS` | no | `2` | Concurrent jobs on this host; size it to CPU/RAM (`$WORKER_SLOTS`) |
| `WORKER_CAPABILITIES` | no | auto-detect (see below) | Comma list, e.g. `opencode,agy`; set only to override detection |
| `SDW_SKILLS_DIR` | no | `./.agents/skills`, then `./skills` (from `WorkingDirectory`) | Where required SDW skills are verified before a run |
| `WORKER_UI_HOST` | no | `127.0.0.1` | Monitoring UI bind host; loopback (`127.0.0.1`/`::1`/`localhost`) by default — non-loopback requires a token (below) |
| `WORKER_UI_PORT` | no | `3100`; `0` disables the UI | Monitoring UI port; invalid values log `worker_ui_config_invalid` and serve no UI (daemon unaffected) |
| `WORKER_UI_TOKEN` | no (required for non-loopback) | unset | Bearer token the UI API requires (`401` otherwise); the page prompts once per browser session. Never shown by the UI (`$WORKER_UI_TOKEN`) |

Timing knobs (rarely needed): `WORKER_POLL_INTERVAL_MS` (default `5000`),
`WORKER_HEARTBEAT_INTERVAL_MS` (default `15000`); invalid values fall back
to the defaults.

Systemd example (`/etc/orchestrator/worker.env`, from
`systemd/worker.env.example`):

```bash
ORCHESTRATOR_URL=http://$ORCH_HOST:$ORCH_PORT
WORKER_NAME=$WORKER_NAME
WORKER_KEY=                                   # ← fill in AFTER dashboard approval, then restart
WORKER_DATA_DIR=/var/lib/orchestrator-worker  # must match the unit's StateDirectory
WORKER_SLOTS=2
# WORKER_CAPABILITIES=                         # leave unset to auto-detect installed CLIs
# WORKER_UI_HOST=127.0.0.1                     # monitoring UI (default loopback; 0.0.0.0 needs a token)
# WORKER_UI_PORT=3100                          # 0 disables the UI entirely
# WORKER_UI_TOKEN=                             # set to gate the UI API; required for non-loopback binds
```

### Local monitoring UI (read-only)

Unless disabled, the worker serves a read-only monitoring page from its own
host at `http://$WORKER_UI_HOST:$WORKER_UI_PORT` (defaults
`http://127.0.0.1:3100` — open it **on the worker host**, e.g. over your usual
host-access path). Views: **Overview** (identity, orchestrator URL,
connection/approval, capabilities, slots, uptime, last poll/heartbeat),
**Jobs** (running jobs + elapsed), **History** + **Job detail** (finished
jobs from the local journal: prompt as sent, result summary, exit code,
`filesChanged`, delivery branch/pushed, log tail, timings), **Schedules**
(poll/heartbeat cadence, slot capacity, recent job durations), and **Config**
(effective config with the worker key masked/unset and the UI token never
shown). It has **no controls** — dispatch/cancel/approval/config changes stay
on the orchestrator dashboard.

- **Disable:** set `WORKER_UI_PORT=0` and restart (`worker_ui_disabled`).
- **Wider than loopback:** set `WORKER_UI_HOST` plus `WORKER_UI_TOKEN`; every
  API request then needs that Bearer token (the page prompts once and keeps
  it for the browser session). A non-loopback host **without** a token
  refuses to listen. An invalid port or a bind conflict logs
  `worker_ui_config_invalid` / `worker_ui_listen_failed` and serves no UI —
  the poll/claim/run loop keeps working either way.
- **History source:** `{WORKER_DATA_DIR}/job-history.jsonl` (mode `0600`),
  appended on every finished job, keeping only the newest 200 records
  (prompt ≤256k chars, log tail ≤4000 chars). A journal write failure logs
  `journal_append_failed` and never changes the job's outcome.
- **Check:** `curl http://127.0.0.1:3100/health` on the worker host →
  `{"status":"ok","ui":"worker"}` (liveness only, no data, no auth).

### Agent CLIs (adapters)

Which CLI runs a dispatch is chosen per dispatch (`agentType`); the worker
must advertise that capability. Selection env per adapter:

| `agentType` | Binary env (default) | Model env | Runs as |
|---|---|---|---|
| `opencode` | `OPENCODE_BIN` (`opencode`) | `OPENCODE_MODEL` | `opencode run [--model M] "<prompt>"` |
| `agy` | `AGY_BIN` (`agy`) | `AGY_MODEL` | `agy run [--model M] "<prompt>"` |
| `cursor` | `CURSOR_BIN` (`cursor`) | `CURSOR_MODEL` | `cursor run [--model M] "<prompt>"` |
| `custom` | `CUSTOM_AGENT_BIN` (**required**, no default) | `CUSTOM_AGENT_MODEL` | `$CUSTOM_AGENT_BIN <args> [--model M] "<prompt>"`, args from `CUSTOM_AGENT_ARGS` (space-split) |

Capability detection:

- `WORKER_CAPABILITIES` **unset/blank** → at startup the worker probes
  `opencode`/`agy`/`cursor` (`--version`, respecting `*_BIN`), logs
  `worker_capabilities_detected`, and advertises only what it found. `custom`
  is never auto-detected. Nothing found → `worker_no_adapters_detected` and
  the worker claims nothing — install + authenticate a CLI as the service
  user, then restart.
- `WORKER_CAPABILITIES` **set** → used verbatim, no probing.

Every adapter also requires the SDW skills (`sdw-rules`, `sdw-router`,
`sdw-spec`) under `.agents/skills/` of the working directory — a full repo
checkout provides them; otherwise point `SDW_SKILLS_DIR` at a skills root.

### Start / approve / check

```bash
sudo systemctl enable --now orchestrator-worker.service   # first start: subscribes as pending
journalctl -u orchestrator-worker.service -f
# expect: worker_subscribed → worker_awaiting_approval (+ worker_capabilities_detected)

# 1. Dashboard → Approve the pending worker → copy the one-time key
sudo nano /etc/orchestrator/worker.env                    # set WORKER_KEY=<copied key>
sudo systemctl restart orchestrator-worker.service
# expect: worker_loop_started and no more worker_awaiting_approval;
# dashboard shows the worker approved, slots free
```

> **Approval is per worker.** Remove/replace a worker by denying/rotating in
> the dashboard and restarting it with the new key; denied workers get `401`
> on poll until approved again. Never commit `WORKER_KEY` or copy it into
> chat/tickets.

### Operate

```bash
sudo systemctl restart orchestrator-worker.service   # after env, key, CLI or code changes
sudo systemctl stop orchestrator-worker.service      # stop; running jobs are interrupted
journalctl -u orchestrator-worker.service -f         # project_prepare_* / agent_unavailable_before_claim on trouble
```

**Update a host:** `cd /opt/orchestrator && git pull && npm ci && npm run build`,
then restart its unit(s). Env files in `/etc/orchestrator/` are untouched by
updates. **Combined host:** enable both units; they share the checkout and
service user but keep separate env files and state directories.

## 3. First delivered task

After the orchestrator is up and at least one worker is approved + online:

1. Open the dashboard at `$ORCH_URL` and sign in with the maintainer password.
2. **Create project** with a name, the `repoUrl` (required in the UI), and an
   optional branch.
3. On the project detail page, select the approved worker in the **Prepare**
   panel and click **Prepare**. Wait until **Assignments** shows `ready`
   (the worker clones/syncs into `$WORKER_DATA_DIR/projects/{projectId}/clone`;
   only `ready` assignments are claimable).
4. Open **New task** on the project page, create a task (it lands in the
   **Backlog** column of the read-only board), click **Dispatch**, and follow
   the run view (status + live log tail; a slot must be free, otherwise it
   stays queued in the **Dispatched** column).
5. Verify delivery: branch `orchestrator/{dispatchId}` exists on the origin,
   and the project panel's **Tracking workspace** shows `ready` with its head
   at the delivery commit (use **Pull tracking** to refresh on demand).

Packaged-flow check without real hosts: `npm run smoke` drives a real server +
worker daemon + git against a temporary origin with a stub adapter by default;
`SMOKE_REAL_CLI=opencode npm run smoke` uses the installed real CLI instead
(exits 2 with install/auth instructions when the CLI is absent).

### Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| Process exits immediately, `config_invalid` | Startup log | Orchestrator: set `ORCHESTRATOR_ADMIN_PASSWORD`. Worker: set `ORCH_ROLE=worker`/`--role=worker` and `ORCHESTRATOR_URL` |
| Worker stuck pending / `401` awaiting approval (`worker_awaiting_approval`) | Dashboard worker status; `WORKER_KEY` in `worker.env` | Approve in the dashboard, copy the one-time key into `WORKER_KEY`, restart the worker |
| `worker_no_adapters_detected` / adapter unavailable at claim | Worker journal (`agent_unavailable_before_claim`); as the `orchestrator` user: `<cli> --version`, `PATH`, `*_BIN`, `WORKER_CAPABILITIES` | Install + authenticate the CLI **as the service user** (or set `WORKER_CAPABILITIES` / `*_BIN`), restart |
| `Required SDW skills missing` before claim | `.agents/skills/` contains `sdw-rules`, `sdw-router`, `sdw-spec` (`SKILL.md` each); service `WorkingDirectory` | Re-clone/update the full repo at the working directory, or set `SDW_SKILLS_DIR`; restart |
| Assignment `failed` with a git error (auth / host-key) | Assignments panel error; worker journal `project_prepare_failed`; as the `orchestrator` user: `git ls-remote <repoUrl>`, `ssh -T <origin-host>` | Install the worker SSH deploy key (push access), accept the origin host key into `known_hosts`, Prepare again |
| Dispatch stays queued, assignment not `ready` | Assignments status (`pending`/`preparing`/`failed`); worker online?; all slots busy? | Wait for `ready` / a free slot, or fix the prepare failure above |
| Tracking workspace `failed` / Pull tracking errors | Tracking panel error; orchestrator journal; as the `orchestrator` user: fetch from origin; `ORCH_WORKSPACE_DIR` writable | Fix orchestrator fetch key / `known_hosts`, then **Pull tracking** again |
| Worker cannot reach orchestrator | From worker host: `curl $ORCH_URL/api/v1/health`; firewall between hosts | Allow the worker host → `$ORCH_HOST:$ORCH_PORT` (REST+WS); check `ORCHESTRATOR_URL` |
| Monitoring UI missing / `worker_ui_config_invalid` / `worker_ui_listen_failed` | Worker journal; `WORKER_UI_HOST`/`WORKER_UI_PORT`/`WORKER_UI_TOKEN` in `worker.env`; is `3100` already in use on this host? | Fix the port (integer `0`–`65535`; `0` disables), use a free port, and set `WORKER_UI_TOKEN` for non-loopback binds; restart. The worker loop runs regardless — only the UI is absent |
| Monitoring UI asks for a token / `401` | `WORKER_UI_TOKEN` set in `worker.env` | Enter the configured token when prompted (kept for the browser session); `/health` needs no token |
| History missing a finished job / `journal_append_failed` | `$WORKER_DATA_DIR/job-history.jsonl` writability; worker journal | Fix data-dir permissions/capacity and restart; the job itself still finished/reported normally — only its local history record is missing |

## Architecture & layout

```text
orchestrator/
├── .github/                  # CI + agentic code review (gitflow gates on develop/master)
├── .agents/skills/           # SDW skills (pinned in skills-lock.json)
├── .sdw/
│   ├── config.json           # SDW workspace config (scmProvider: github, role-aware)
│   └── specs/                # PRD slices: core API, worker/agent, web UI, deploy, …
├── src/                      # orchestrator core (server, db, auth, events, config, role entrypoint)
│   └── worker/               # worker daemon (loop, client, project delivery, agent runners, job journal + monitoring UI server)
├── web/                      # dependency-free dashboard SPA (served by the orchestrator)
├── web-worker/               # dependency-free read-only monitoring SPA (served by each worker on its own port)
├── systemd/                  # orchestrator.service + orchestrator-worker.service + *.env.example
├── scripts/                  # smoke-first-task.mjs (packaged first-task flow)
├── test/                     # integration suites (core API + workflows)
├── package.json              # build/test/start/smoke scripts
├── PRODUCT.PRD.md            # Grilled product requirements (v0.0.1)
└── DRAFT-SPEC.MD             # Raw idea (frozen)
```

- Orchestrator mode: REST `/api/v1/*`, WS `/ws`, SQLite (`better-sqlite3`, WAL),
  session login (web) + issued worker keys (one-time approval, hash-only
  server-side). Projects: `POST /api/v1/projects/:id/prepare {workerId}`,
  `GET /api/v1/projects/:id/assignments`, tracking workspace at
  `GET /api/v1/projects/:id/workspace` + `POST …/workspace/pull`.
- Dashboard (00010, presentation-only — no route/API/auth/lifecycle/WS change;
  product code only in `web/index.html`, `web/styles.css`, `web/app.js`):
  authenticated views (`#/`, `#/projects/:id`, `#/runs/:dispatchId`) share an
  app shell with a left sidebar (brand, Dashboard, Projects, Workers
  status/slots, WS indicator; `aria-current="page"` on the current
  dashboard/project; login stays standalone). The project page shows a
  read-only board (`backlog`→`dispatched`→`running`→`done`→`failed`→
  `cancelled`, label + count headers, cards never drag) with Prepare,
  assignments, and tracking workspace in a secondary rail, and task creation
  behind a **New task** toggle. Below ~900px the sidebar collapses to a
  horizontal top strip, the rail stacks below the board, and board columns
  scroll horizontally. Landmarks (`nav`/`aside`/`main`), accessible names +
  visible focus on every control, and status-by-text (never color alone) are
  asserted by `test/web-dashboard-redesign.test.mjs`.
- Worker mode: subscribes once (identity persisted in `$WORKER_DATA_DIR`),
  polls `GET /api/v1/dispatches/next?capabilities=…` for an offer, then claims
  it via `POST /api/v1/dispatches/:id/claim` (double-claim → `409` back-off),
  executes `AgentRunner.run(prompt, workdir)` in a detached per-run worktree
  (`$WORKER_DATA_DIR/projects/{projectId}/worktrees/{runId}`, removed on every
  outcome), streams `run:log`, heartbeats with `slotsTotal/slotsBusy/
  slotsAvailable`, posts finish evidence `{summary, filesChanged, exitCode,
  delivery?}`. `filesChanged` comes from `git status --porcelain -z` (runner
  self-report is ignored); a clean tree reports `pushed: false`. Each worker
  also appends every terminal outcome to its local journal
  (`$WORKER_DATA_DIR/job-history.jsonl`, newest 200 kept) and serves the
  read-only monitoring UI (`web-worker/`, loopback `127.0.0.1:3100` by
  default, `WORKER_UI_PORT=0` disables, optional `WORKER_UI_TOKEN` Bearer
  gate, non-loopback without a token refuses to listen): Overview, Jobs,
  History/Job detail, Schedules, and a redacted Config view via GET-only
  `/api/status|jobs|history|history/:runId|config` + `/health`. UI/journal
  failures degrade to "no UI / no local record" — never a failed or delayed job.
- Handoffs & adapters: finish carries a structured handoff; non-success
  creates a linked follow-up Task (`originHandoffId`) carrying prior handoff +
  evidence. Optional coordinator (see above) uses the same adapter registry.
- Cancellation: `POST /api/v1/dispatches/:id/cancel` dequeues queued work or
  stops a claimed/running agent and frees its slot; terminal dispatches
  reject a second cancel with `409`.
- Deferred: MCP server (v0.0.2), TUI (roadmap), DAG/scoring/auto-PR (delivery
  branches are pushed and pulled into the tracking clone in v0.0.1; merging
  them into the project branch / auto-PR stays deferred).

## Development commands

| Command | Scope | Notes |
|---|---|---|
| `sdw-spec list / validate / sync` | local + CI | CI validates every `.sdw/specs/0*.md` in authoring mode |
| `sdw-doctor check` | local + CI | Workspace health gate |
| `npm run build` / `npm test` | local (homelab E2E needs 2 hosts) | Wired into SDW verification gates; `npm test` E2E stays homelab-only, like wzp |
| `npm run smoke` | local + CI after `npm test` | Packaged first-task flow (tmp origin, stub adapter); `SMOKE_REAL_CLI=opencode\|agy\|cursor` runs it with a real CLI |
| `npm start [-- --role=orchestrator\|worker]` | local | Foreground run; env per §1–§2 above |

Spec-workflow health checks (local + CI):

```bash
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs list
```

## Deployment tokens

Placeholder names used in docs/examples — real values live only in
`/etc/orchestrator/*.env` / local `.env` on each host, never in the repo:

| Token | Meaning |
|---|---|
| `$ORCH_HOST` / `$ORCH_PORT` | Orchestrator host / HTTP port |
| `$ORCH_URL` | Orchestrator base URL (`http://$ORCH_HOST:$ORCH_PORT`) |
| `$WORKER_NAME` | Worker/agent display name for subscribe |
| `$WORKER_KEY` | Issued key from one-time approval (worker-side only, never committed) |
| `$WORKER_SLOTS` | Worker concurrent-job slots (default 2, operator-tuned) |
| `$ORCH_ADMIN_PASSWORD` | Maintainer admin password (via `ORCHESTRATOR_ADMIN_PASSWORD`, never committed) |
| `$ORCH_WORKSPACE_DIR` | Orchestrator tracking-workspace root (via `ORCH_WORKSPACE_DIR`; default beside the SQLite DB) |
| `$WORKER_DATA_DIR` | Worker data root (via `WORKER_DATA_DIR`; holds `projects/{projectId}/clone` + per-run worktrees + `job-history.jsonl`) |
| `$WORKER_UI_TOKEN` | Optional Bearer token for the worker monitoring UI API (via `WORKER_UI_TOKEN`, worker-side only; never committed, never shown by the UI) |

## Branching model (gitflow) & CI/CD

Two long-lived branches; everything else is short-lived and deleted on merge.

| Branch | Purpose | PR target |
|---|---|---|
| `develop` | Integration lane, GitHub **default branch** | `feature/*`, `bugfix/*`, `chore/*`, `refactor/*` PRs target it |
| `master` | Release lane (last shipped state) | only `release/<version>` / `hotfix/<version>` PRs target it |

```bash
git switch develop && git pull --ff-only
git switch -c feature/my-change        # work here, PR into develop
# release:
git switch -c release/0.0.2 develop    # freeze scope, PR into master
# after the release PR merges: back-merge master into develop
git switch develop && git merge --no-ff origin/master && git push
# hotfix: branch hotfix/<version> from master, PR into master, then back-merge
```

- Merge commits are the only allowed merge method (squash/rebase disabled), and
  merged branches are deleted automatically.
- `develop` requires `review` (agentic review) + `test` (CI) plus conversation
  resolution. `master` additionally requires `gitflow-guard`, which fails any PR
  whose head is not `release/*` or `hotfix/*`.
- The `test` job runs the workspace configuration check (`sdw-config check`) in addition to
  the spec validation, `sdw-doctor`, build, test, and `npm run smoke` gates.
- Reviewer: `github.com/jpolvora/agentic-code-reviewers` (`--stack Custom`,
  policy in `.github/agentic-code-reviewers-prompt.md`), same model as `wzp`.
- Config: `ORCH_CODE_REVIEW_*` variables, `OPENCODE_API_KEY` secret (fork-safe skip).
- Full details: [`.github/AUTOMATION.md`](.github/AUTOMATION.md) (workflow inventory, variables, secrets,
  branch-protection payload). It is not named `README.md` on purpose — GitHub would render it
  instead of this page.

## SDW workflow

1. Grill in rounds (scope → behaviour → evidence), record in spec assumptions.
2. Change scope in `PRODUCT.PRD.md` first, then re-slice specs.
3. One feature per spec (<15 ACs, EARS). `validate` PASS before `awaiting-approval`.
4. No code without explicit `implement <spec>` order.
5. After every delivery: update `AGENTS.md` + `README.md` in the same PR (see `AGENTS.md`).

## Roadmap

- v0.0.1: 00001 core API + pairing, 00002 worker/agent + `AgentRunner`, 00003 web UI, 00004 parallel + systemd E2E.
- v0.0.2: MCP server, full evidence gate, DAG tasks per spec.
- v0.0.3: TUI, scoring/review hooks, GitHub PR integration.
