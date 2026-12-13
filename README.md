# Orchestrator — homelab spec-driven agent coordination

Single-package Node.js + TypeScript service that coordinates spec-driven work across
homelab machines. The **orchestrator** owns specs + dispatches + runs
(spec → implement → ship); **workers = agents** poll, claim, execute locally via an
`AgentRunner` abstraction (`OpencodeRunner` now, `AgyRunner` later), and report
evidence. All agents carry SDW skills so every runner follows identical principles.

```text
client (web / MCP / TUI) <—REST+WS—> orchestrator (homelab core) <—REST+WS poll—> worker/agent -> AgentRunner -> result handoff
```

> Status: v0.0.1 implementation. Source of truth: `DRAFT-SPEC.MD` (frozen) →
> `PRODUCT.PRD.md` (authoritative) → `.sdw/specs/*.md` (implementable slices).
> 00001 core API is implemented in `src/`; the worker agent loop and `web/`
> dashboard land via specs 00002–00003.

## Architecture & layout

```text
orchestrator/
├── .github/                  # CI + agentic code review (required on PRs to master)
├── .agents/skills/           # SDW skills (pinned in skills-lock.json)
├── .sdw/
│   ├── config.json           # SDW workspace config (scmProvider: github, role-aware)
│   └── specs/                # 00001 core API, 00002 worker/agent, 00003 web UI, 00004 deploy gate
├── src/                      # core API (server, db, auth, events, config, role entrypoint)
├── test/                     # integration suites (core API + workflows)
├── PRODUCT.PRD.md            # Grilled product requirements (v0.0.1)
├── DRAFT-SPEC.MD             # Raw idea (frozen)
├── package.json              # build/test/start scripts
└── README.md                 # This file
```

- `orchestrator/` mode (`config.role: orchestrator`): REST `/api/v1/*`, WS `/ws`,
  SQLite, session login (web) + issued worker keys (one-time approval).
- `worker/` = agent mode (`config.role: worker`): points at `ORCHESTRATOR_URL`,
  subscribes once, waits for approval, stores the issued key, then polls (5s),
  claims (single-flight, 409 on double-claim), runs `AgentRunner`, heartbeats (15s,
  including `slots`), streams `run:log`, posts finish with evidence
  `{summary, filesChanged, exitCode, delivery?}`. Each worker runs up to `WORKER_SLOTS`
  concurrent jobs (default 2); dispatches stay queued while every worker is full
  and release oldest-first as slots free. `POST /api/v1/dispatches/:id/cancel`
  dequeues queued work or stops a running agent and frees its slot.
- Project provisioning & delivery (00007): a maintainer assigns a project to a
  worker with `POST /api/v1/projects/:id/prepare {workerId}` (durable
  `worker_projects` assignment, WS `project:configure` wake-up; workers also
  pull `GET /api/v1/workers/me/project-assignments` every tick and report
  `preparing|ready|failed`). Workers clone/sync into
  `$WORKER_DATA_DIR/projects/{projectId}/clone` and run each adapter in a
  per-run worktree; dispatches are offered/claimable only when ready, and
  `next`/`claim` carry `project {id, name, repoUrl, branch}`. `filesChanged`
  is captured from git porcelain, and a successful dirty run is committed to
  `orchestrator/{dispatchId}` and pushed to origin (clean trees report
  `pushed: false`; failed/cancelled runs never push). The orchestrator keeps a
  tracking clone per project (`$ORCH_WORKSPACE_DIR/{projectId}/clone`,
  `project_workspaces` metadata; ensured on `prepare`, pulled to delivery
  branches after pushed finishes) exposed via
  `GET /api/v1/projects/:id/workspace` and
  `POST /api/v1/projects/:id/workspace/pull`. Persistence: assignments and
  tracking-workspace metadata live in SQLite (`worker_projects`,
  `project_workspaces`); clones/worktrees live on the worker/orchestrator
  hosts per the paths above.
- Handoffs & adapters: finish carries a structured handoff; non-success creates a
  linked follow-up Task that inherits the prior handoff + evidence. `AgentRunner`
  adapters (`opencode`, `agy`, `cursor`, `custom`) are selected by `agentType`;
  the orchestrator can run an optional coordinator agent through the same registry.
- `web/`: minimal dashboard (projects, backlog + spec preview, dispatch, live run view), served as static files by the orchestrator (`GET /` SPA shell, hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`; session cookie auth, API under `/api/v1/*`, live events on `/ws`). The dashboard completes the maintainer flow without curl: pending workers get Approve/Deny (the one-time issued key is shown once with the `WORKER_KEY` instruction), project creation collects `repoUrl`/`branch`, and the project detail offers Prepare + assignments + tracking-workspace panels (`GET /api/v1/projects/:id/assignments`). Workers auto-detect installed adapter CLIs when `WORKER_CAPABILITIES` is unset (explicit env overrides; no detected adapter means no claiming).
- Deferred: MCP server (v0.0.2), TUI (roadmap), DAG/scoring/auto-PR (worker
  delivery branches are pushed and pulled into the orchestrator tracking clone
  in v0.0.1; merging them into the project branch / auto-PR stays deferred).

## Prerequisites

- Node.js 22, `gh` CLI (authenticated), `bash`.
- SDW skills installed (already vendored in `.agents/skills/`).

## Quickstart (specs phase)

```bash
# health
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check

# specs
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs list
node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/<spec>.md
```

Runtime quickstart:

```bash
npm ci && npm run build && npm test
# orchestrator:  ORCHESTRATOR_ADMIN_PASSWORD=$ORCH_ADMIN_PASSWORD ORCH_ROLE=orchestrator npm start
# worker/agent:  ORCH_ROLE=worker ORCHESTRATOR_URL=$ORCH_URL WORKER_SLOTS=2 npm start
```

## First functional run (MVP)

Two hosts run the same package: the **orchestrator** host serves the API + dashboard and
keeps the tracking clones; the **worker** host executes agent CLIs in per-run worktrees
and pushes delivery branches. A combined host runs both systemd units. Placeholders
only — real values live in `/etc/orchestrator/*.env` on each host.

### Prerequisites (per host)

| Need | Orchestrator host | Worker host |
|---|---|---|
| Node.js ≥ 22, `git`, `bash` | ✓ | ✓ |
| Full repo checkout + SDW skills (`.agents/skills/`) | ✓ | ✓ |
| Chosen agent CLI (`opencode` / `agy` / `cursor`) installed **and authenticated as the `orchestrator` service user** (e.g. `opencode auth login`, or the provider API key in the env file) | — | ✓ |
| SSH deploy key with **push** access to each project origin, trusted by the origin and present in `known_hosts` (`GIT_TERMINAL_PROMPT=0`; no interactive prompts) | — | ✓ |
| SSH key with **fetch** access to each project origin, trusted by the origin and in `known_hosts` (tracking clone) | ✓ | — |

### Install (each host)

```bash
# 1. Service user + full repo checkout at /opt/orchestrator
sudo useradd --system --home /opt/orchestrator --shell /usr/sbin/nologin orchestrator
sudo git clone <full-repo-url> /opt/orchestrator
cd /opt/orchestrator && npm ci && npm run build

# 2. Env files from the examples; replace every $TOKEN (never commit real values)
sudo install -d /etc/orchestrator
sudo cp systemd/orchestrator.env.example /etc/orchestrator/orchestrator.env   # orchestrator host
sudo cp systemd/worker.env.example       /etc/orchestrator/worker.env          # worker host
sudo chmod 600 /etc/orchestrator/*.env
# orchestrator.env: ORCH_PORT, ORCHESTRATOR_ADMIN_PASSWORD=$ORCH_ADMIN_PASSWORD,
#   ORCH_DB_PATH, optional ORCH_WORKSPACE_DIR (defaults beside the DB)
# worker.env: ORCHESTRATOR_URL=$ORCH_URL, WORKER_NAME=$WORKER_NAME,
#   WORKER_KEY (filled in after approval, below), WORKER_SLOTS, optional
#   WORKER_CAPABILITIES (leave unset to auto-detect installed CLIs)

# 3. Units: orchestrator.service on the orchestrator host,
#    orchestrator-worker.service on the worker host (both on a combined host)
sudo cp systemd/orchestrator.service systemd/orchestrator-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now orchestrator.service          # orchestrator host
sudo systemctl enable --now orchestrator-worker.service   # worker host / combined host

# 4. Verify
journalctl -u orchestrator.service -n 50 --no-pager
curl http://$ORCH_HOST:$ORCH_PORT/api/v1/health
journalctl -u orchestrator-worker.service -n 50 --no-pager   # expect worker_subscribed / detected capabilities
```

### UI walkthrough: approval → first delivered task

1. Open the dashboard at `$ORCH_URL` and sign in with the maintainer password.
2. The new worker shows as **pending** — click **Approve** and copy the one-time issued
   key from the panel (it is shown exactly once; it is never stored beyond its hash).
3. On the worker host, store it as `WORKER_KEY` in `/etc/orchestrator/worker.env` and run
   `sudo systemctl restart orchestrator-worker.service`. The worker comes online
   (dashboard shows it approved with free slots).
4. **Create project** with a name, the `repoUrl` (required in the UI), and an optional
   branch.
5. On the project detail page, select the approved worker in the **Prepare** panel and
   click **Prepare**. Wait until the **Assignments** list shows that worker as `ready`.
6. Create a task, click **Dispatch**, and follow the run view (status + live log tail).
7. Verify delivery: the `orchestrator/{dispatchId}` branch exists on the origin, and the
   project panel's **Tracking workspace** shows `ready` with its head at the delivery
   commit (use **Pull tracking** to refresh it on demand).

Packaged-flow check without real hosts: `npm run smoke` drives a real server + worker
daemon + git against a temporary origin with a stub adapter by default;
`SMOKE_REAL_CLI=opencode npm run smoke` uses the installed real CLI instead (exits 2 with
install/auth instructions when the CLI is absent).

### Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| Worker stuck pending / `401` awaiting approval (`worker_awaiting_approval`) | Dashboard worker status; worker journal for subscribe/approval errors; `WORKER_KEY` in `worker.env` | Approve the pending worker in the dashboard, copy the one-time key into `WORKER_KEY`, restart the worker service |
| Assignment `failed` with a git error (auth / host-key) | Assignments panel error text; worker journal `project_prepare_failed`; as the `orchestrator` user: `git ls-remote <repoUrl>`, `ssh -T <origin-host>` | Install the worker SSH deploy key trusted by the origin (push access), accept the origin host key into `known_hosts`, then Prepare again |
| Adapter unavailable at claim / `worker_no_adapters_detected` | Worker journal (`agent_unavailable_before_claim`); as the `orchestrator` user: `<cli> --version` (e.g. `opencode --version`), `PATH`, `*_BIN`, `WORKER_CAPABILITIES` | Install + authenticate the chosen CLI as the service user (or set `WORKER_CAPABILITIES` / `*_BIN` in `worker.env`), restart the worker |
| `Required SDW skills missing` before claim | `/opt/orchestrator/.agents/skills/` contains `sdw-rules`, `sdw-router`, `sdw-spec` (`SKILL.md` each); service `WorkingDirectory=/opt/orchestrator` | Re-clone/update the full repo at `/opt/orchestrator` (skills are vendored), restart the worker |
| Dispatch stays queued, assignment not `ready` | Assignments panel status (`pending`/`preparing`/`failed`); worker online?; worker journal prepare logs | Wait for `ready`, or fix the prepare failure above and Prepare again — only `ready` assignments are claimable |
| Tracking workspace `failed` / Pull tracking errors | Tracking workspace panel error; orchestrator journal; as the `orchestrator` user: fetch from the origin; `ORCH_WORKSPACE_DIR` writable | Fix the orchestrator fetch key / `known_hosts` entry, then click **Pull tracking** again |

## Development commands

| Command | Scope | Notes |
|---|---|---|
| `sdw-spec list / validate / sync` | local + CI | CI validates every `.sdw/specs/0*.md` in authoring mode |
| `sdw-doctor check` | local + CI | Workspace health gate |
| `npm run build` / `npm test` | local (homelab E2E needs 2 hosts) | Wired into SDW verification gates; `npm test` E2E stays homelab-only, like wzp |
| `npm run smoke` | local + CI after `npm test` | Packaged first-task flow (tmp origin, stub adapter); `SMOKE_REAL_CLI=opencode\|agy\|cursor` runs it with a real CLI |
| `npm run code-review:dry` (planned) | local | Mirrors CI reviewer flags before pushing |

## Deployment topology & placeholder tokens

Docs and specs never hardcode LAN addresses, ports, URLs, or credentials. Tokens:

| Token | Meaning |
|---|---|
| `$ORCH_HOST` / `$ORCH_PORT` | Orchestrator host / HTTP port |
| `$ORCH_URL` | Orchestrator base URL (`http://$ORCH_HOST:$ORCH_PORT`) |
| `$WORKER_NAME` | Worker/agent display name for subscribe |
| `$WORKER_KEY` | Issued key from one-time approval (stored on worker, never committed) |
| `$WORKER_SLOTS` | Concurrent jobs per worker (default 2, manually sized) |
| `$ORCH_ADMIN_PASSWORD` | Maintainer admin password for orchestrator mode (via `ORCHESTRATOR_ADMIN_PASSWORD`, never committed) |
| `$ORCH_WORKSPACE_DIR` | Orchestrator tracking-workspace root (via `ORCH_WORKSPACE_DIR`; default beside the SQLite DB) |
| `$WORKER_DATA_DIR` | Worker data root (via `WORKER_DATA_DIR`; holds `projects/{projectId}/clone` + per-run worktrees) |

Real values live in the local `.env` / systemd environment only.

## CI/CD & code review

- `master` is the only long-lived branch; any branch may PR into `master`.
- Merging requires `review` (agentic review) + `test` (CI) checks plus conversation resolution.
- The `test` job runs the workspace configuration check (`sdw-config check`) in addition to
  the spec validation, `sdw-doctor`, build, test, and `npm run smoke` gates.
- Reviewer: `github.com/jpolvora/agentic-code-reviewers` (`--stack Custom`,
  policy in `.github/agentic-code-reviewers-prompt.md`), same model as `wzp`.
- Config: `ORCH_CODE_REVIEW_*` variables, `OPENCODE_API_KEY` secret (fork-safe skip).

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
