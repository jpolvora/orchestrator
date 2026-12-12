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
- `web/`: minimal dashboard (projects, backlog + spec preview, dispatch, live run view), served as static files by the orchestrator (`GET /` SPA shell, hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`; session cookie auth, API under `/api/v1/*`, live events on `/ws`).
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

## Development commands

| Command | Scope | Notes |
|---|---|---|
| `sdw-spec list / validate / sync` | local + CI | CI validates every `.sdw/specs/0*.md` in authoring mode |
| `sdw-doctor check` | local + CI | Workspace health gate |
| `npm run build` / `npm test` | local (homelab E2E needs 2 hosts) | Wired into SDW verification gates; `npm test` E2E stays homelab-only, like wzp |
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
  the spec validation, `sdw-doctor`, build, and test gates.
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
