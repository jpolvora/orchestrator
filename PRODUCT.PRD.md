# PRODUCT.PRD — Orchestrator v0.0.1 (Homelab Service Infrastructure)

> Source: `DRAFT-SPEC.MD` (grilled R1+R2). Stack decisions confirmed by maintainer.
> Status: draft for implementation planning. Next: split into `.sdw/specs/` via `sdw-spec`.

## 1. Vision

Build a homelab service infrastructure that lets clients (web UI, agents via MCP, future TUI) manage projects and backlog (specs), dispatch parallel implementations, and collect results — coordinated by a central core, executed by lightweight workers on any Linux box (tvboxes, old PCs).

Flow:

```text
client (web / MCP / TUI) <—REST+WS—> orchestrator (homelab core) <—REST+WS poll—> worker/agent (linux) -> AgentRunner -> result handoff
```

Terminology: worker = agent. No separate harness process. Each worker/agent box runs the daemon plus `AgentRunner` plus SDW skills.

Inspired by `sdw-run` 8-step workflow (spec → DAG → dispatch → evidence → scoring → delivery commit → review → PR), adapted from single-machine subagents to network workers. Lifecycle mapping follows `sdw-router`: `sdw-spec` then `sdw-run` then `sdw-ship-pr`:

- `sdw-spec` concept (author spec, EARS, validate, sync) becomes orchestrator-owned `Spec` (stored as `Task.specMarkdown` in v0.0.1).
- `sdw-run` concept `run state (.sdw/state/{runId}.state.json)` becomes a server-side `Run` record owned by orchestrator.
- `sdw-run` `task next / task finish + evidence gate + baseline corroboration` becomes worker `claim / heartbeat / logs / finish + evidence` protocol. Orchestrator owns dispatches. Workers own agent execution only.
- `sdw-ship-pr` concept (pre-PR gates, delivery) is deferred in v0.0.1; v0.0.1 ship equals marked done with evidence stored.
- `sdw-run` DAG + scoring + delivery commit are v0.0.1 simplifications (single-task dispatch, no auto-merge); full DAG/scoring deferred.

## 2. v0.0.1 Goals (must-have)

1. Orchestrator core (Node.js + TypeScript, single package with role config): REST + WebSocket, SQLite persistence, systemd deploy, login auth for web + issued key auth for workers. Config `role: orchestrator | worker` selects runtime mode.
2. Worker agent (same package, `role: worker`): points to orchestrator URL, subscribes once, waits for one-time approval, stores issued key, then pull/poll loop, claim dispatch, run via `AgentRunner` abstraction (`OpencodeRunner` in v0.0.1), stream logs via WS, post evidence/result. Agents carry SDW skills for consistent principles.
3. Web UI (minimal dashboard): list/create projects, backlog CRUD, attach spec markdown, dispatch to workers, approve/deny workers, live run status + logs.
4. Parallel coordination: multiple approved workers, multiple concurrent runs; per-run single-flight (one active dispatch per run, like `sdw-run` Step 4).
5. Observable + verifiable: every dispatch has runId, status transitions, log tail, evidence payload.

## 3. Non-goals (v0.0.1 out of scope)

- MCP server for external agents (`opencode/agy/cursor/grok`) — v0.0.2.
- TUI client — roadmap only.
- Full DAG decomposition, LLM-judge scoring, auto PR creation — deferred; v0.0.1 dispatch = one task = one worker run.
- Multi-tenant SaaS, billing, Postgres scale-out — homelab single-node only.

## 4. Actors

| Actor | Description |
|---|---|
| Maintainer | Homelab owner, manages projects via web UI |
| Worker = Agent | Any Linux machine (tvbox/old PC) running worker daemon via systemd plus `AgentRunner` (`OpencodeRunner` now, `AgyRunner` later). Carries SDW skills (`sdw-rules`, `sdw-spec`, `sdw-run`) for consistent principles |
| Future MCP client | External agent querying tasks/dispatches (v0.0.2) |

## 5. Architecture

### 5.1 Components (single package, role via config)

- Single npm package with `config.role: orchestrator | worker`. Install-time config selects mode. Same binary plus systemd unit argument `--role`.
- `orchestrator/` mode: REST API (`/api/v1/*`), WS hub (`/ws`), SQLite via better-sqlite3/drizzle, auth (session login for web, issued worker keys for workers), static web UI serving. Owns specs plus dispatches plus runs (spec → implement → ship lifecycle). Owns worker approval plus key issuance.
- `worker/ = agent/` mode: points to orchestrator URL (`ORCHESTRATOR_URL`), subscribes once (`POST /api/v1/workers/subscribe`), waits for one-time approval, stores issued key, then daemon with poll interval (default 5s), `GET /api/v1/dispatches/next?capabilities=opencode`, `POST claim`, execution via `AgentRunner` abstraction, WS `run:log`, `POST finish`. Owns agent execution only, never owns dispatch state. Includes `agent/AgentRunner` interface (`run(prompt, workdir): AsyncResult`). v0.0.1 provides `OpencodeRunner`. Later providers (`AgyRunner`, etc) plug in without changing dispatch protocol. Selection via `agentType` field on Dispatch, matched against worker capabilities. Every worker/agent installs SDW skills from `github.com/jpolvora/spec-driven-workflow` (`sdw-rules`, `sdw-router`, `sdw-spec`) plus autoloads `sdw-rules` for plan-before-change, YAGNI, surgical scope.
- `web/`: SPA (Vite + TS, minimal, no heavy framework lock-in for v0.0.1) — dashboard, project detail, run view.

### 5.6 Agent consistency (SDW skills)

- All workers/agents ship `.agents/skills/` (or global `~/.agents/skills`) with at least `sdw-rules`, `sdw-router`, `sdw-spec`.
- Agent prompts reference `sdw-rules` explicitly so opencode, agy, future runners follow identical principles.
- Orchestrator dispatch prompt includes `skillsRoot` plus required skill list. Worker/agent verifies skills present before claim.

### 5.2 Data model (SQLite)

Inspired by `sdw-run` run state §1:

- `Project(id, name, repoUrl, createdAt)`
- `Task(id, projectId, title, status[backlog|ready|dispatched|running|done|failed], specMarkdown, createdAt)`
- `Spec` = `Task.specMarkdown` for v0.0.1 (no separate table; file parity with `.sdw/specs/` when present).
- `Dispatch(id, taskId, workerId, status[queued|claimed|running|succeeded|failed], agentType[opencode], agentTemplate, createdAt)`
- `Run(id, dispatchId, status, logTailPath, evidenceJson, exitCode, startedAt, finishedAt)` — server-side equivalent of `sdw-run` state steps 4-6. Owned exclusively by orchestrator.
- `Worker(id, name, status[pending|approved|denied], keyHash, capabilities, orchestratorUrl, lastHeartbeat, approvedAt)`

Status transitions mirror `sdw-run` Step 4 single-flight: only the claimed worker may finish its dispatch; second claim rejected.

### 5.3 Protocol

REST:

- `POST /api/v1/projects`, `GET /api/v1/projects`, `POST /api/v1/projects/:id/tasks`, `POST /api/v1/tasks/:id/dispatch`, `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `GET /api/v1/runs/:id/logs`
- Pairing: `POST /api/v1/workers/subscribe {name, capabilities}` → pending worker. `POST /api/v1/workers/:id/approve` → returns generated key once. `POST /api/v1/workers/:id/deny` → denied. All later worker calls use issued key as bearer.

WS (`/ws`, auth token query):

- `run:status`, `run:log` (append chunks), `worker:heartbeat`, `dispatch:created`

Worker loop: `poll next → claim → AgentRunner.run(prompt, workdir) → heartbeat 15s → stream logs → finish{status, evidence{filesChanged, summary}, exitCode}`. v0.0.1 `AgentRunner` equals `OpencodeRunner`. `agentType` defaults to `opencode`. Future `AgyRunner` reuses same loop. Clarification: orchestrator creates the Dispatch (assignment). The worker/agent dispatches the real agent task locally via `AgentRunner`. Orchestrator never runs agents itself; it assigns workers through poll responses.

Evidence minimal v0.0.1: `{ summary, filesChanged[], exitCode }`. Full `sdw-run` evidence gate (acIds, baseline hash corroboration, tests) deferred to v0.0.2.

### 5.4 Web UI (v0.0.1 pages)

1. Dashboard: projects, workers online, recent runs.
2. Project detail: backlog table (create/edit/dispatch), spec preview.
3. Run view: status timeline, live log tail (WS), evidence summary, retry button.

### 5.5 Security / deploy

- Systemd units from single package: `orchestrator.service --role=orchestrator`, `orchestrator-worker.service --role=worker ORCHESTRATOR_URL=https://homelab:4000`. SQLite file volume `/var/lib/orchestrator/orchestrator.db`, logs dir.
- Auth: web session login (single maintainer user, env `ORCHESTRATOR_ADMIN_PASSWORD`), workers use orchestrator-issued key from one-time approval (hashed in DB, stored at `/var/lib/orchestrator-worker/worker-key`). No static shared token.
- LAN trust; no public exposure for v0.0.1. Secrets via env file, never committed.

## 6. Functional requirements (EARS-style, for spec slicing)

- The system shall store projects, tasks with spec markdown, dispatches, runs, and workers in SQLite.
- When a maintainer dispatches a task, the system shall create a queued dispatch and notify via WS.
- When a worker polls, the system shall return the oldest queued dispatch matching `opencode` capability, or 204.
- While a dispatch is claimed/running, the system shall reject a second claim.
- When a worker finishes, the system shall validate evidence, mark task done/failed, and persist logs.
- The system shall authenticate web via login session and workers via orchestrator-issued key.
- Where WS is connected, the system shall push run status and log chunks.
- The system shall require SDW skills on every worker with identical rule sets for all agent types.
- The system shall run in the mode selected by config role with shared code.
- When a worker subscribes, the system shall create a pending worker awaiting approval.
- When a maintainer approves a worker, the system shall generate a key once plus store only its hash.

## 7. Verification (v0.0.1 DoD)

- `npm run build`, `npm test` pass (repo root).
- Manual E2E on homelab: install same package twice with `role=orchestrator` plus `role=worker ORCHESTRATOR_URL=...` → subscribe → approve in web → key stored → create project → task → dispatch → worker claims → `opencode --version` smoke template → logs stream in web → finish marks done.
- Pairing denial: denied worker receives 403 on poll with clear message.
- Parallel: 2 workers, 2 dispatches run concurrently; same dispatch cannot be double-claimed.
- Systemd restart preserves SQLite state.

## 8. Roadmap

- v0.0.2: MCP server (`tasks.list`, `dispatch.claim`, `run.finish`), full evidence gate (acIds + baseline), DAG tasks per spec.
- v0.0.3: TUI client, scoring/review hooks, GitHub PR integration.
