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
3. Web UI (minimal dashboard): list/create projects (`repoUrl` required in the UI, optional `branch`), backlog CRUD, attach spec markdown, dispatch to workers, approve/deny workers (one-time issued key shown once in the UI, never re-rendered), prepare projects on approved workers with assignments + tracking-workspace panels, live run status + logs — the maintainer completes the first functional run from the dashboard alone, without curl. Presentation (00010): the authenticated views share an issue-tracker app shell (left sidebar with brand/Dashboard/Projects/Workers/WS indicator, `aria-current="page"` active state; login standalone), the project page shows tasks on a read-only `backlog|dispatched|running|done|failed|cancelled` board with Prepare/assignments/tracking-workspace in a secondary rail and creation behind a "New task" toggle, and the run view sits in the same shell/tokens — with no route, API, auth/session, pairing, lifecycle, or WS change, delivered only in `web/index.html`, `web/styles.css`, and `web/app.js` (no new dependency, font, or build step).
4. Parallel coordination: multiple approved workers, each with a configurable slot pool (default 2 concurrent jobs), multiple concurrent runs; per-run single-flight (one active dispatch per run, like `sdw-run` Step 4).
5. Capacity-aware dispatch: each worker advertises total, busy, and available slots; the orchestrator assigns work only while the worker has a free slot. Dispatches that cannot be assigned because every matching worker is at capacity stay queued and are released in order as slots free; work is never dropped.
6. Cancellation: a maintainer can cancel a queued dispatch (it is dequeued and never runs) or a running dispatch (the worker stops the agent, the run is marked cancelled, and its slot is freed so the next queued dispatch starts).
7. Observable + verifiable: every dispatch has runId, status transitions, log tail, evidence payload, and the worker's slot usage plus the queued backlog are visible.
8. Handoffs & follow-ups: every finish carries a structured handoff (status, summary, filesChanged, tests, blockers, nextSteps, artifacts); a non-success handoff creates a linked follow-up task, and the origin → follow-up chain stays queryable so the next agent inherits context.
9. Agent adapters: `AgentRunner` is a configurable adapter registry (`opencode`, `agy`, `cursor` CLI, `custom`) selected by `Dispatch.agentType`; the orchestrator may also run a coordinator agent through the same adapters to summarize handoffs and author follow-ups. When `WORKER_CAPABILITIES` is unset the worker auto-detects installed `opencode`/`agy`/`cursor` CLIs at startup (respecting `*_BIN`) and advertises only detected adapters; explicit env overrides verbatim, and no detected adapter means the worker claims nothing. `custom` is never auto-detected.
10. MVP first functional version (00008): a real two-host homelab run — systemd install from the env examples, UI-driven pairing/provisioning/dispatch, a real adapter executing a first task in a prepared worktree, the delivery branch pushed to origin, and the orchestrator tracking clone updated — proven automatically by `npm run smoke` (stub adapter by default; `SMOKE_REAL_CLI` mode against an installed provider CLI).
11. Worker monitoring UI (00011): each worker serves a strictly read-only local dashboard on its own host (`WORKER_UI_HOST`/`WORKER_UI_PORT`, default loopback `127.0.0.1:3100`, `0` disables, optional `WORKER_UI_TOKEN` Bearer gate, non-loopback without a token refuses to listen), sharing the 00010 design system, with Overview/Jobs/History/Job-detail/Schedules/Config views fed by a daemon status snapshot plus a capped local job journal (`{WORKER_DATA_DIR}/job-history.jsonl`, newest 200) capturing prompt-as-sent/results/timings; the Config view shows effective configuration redacted (worker key masked/unset, UI token never displayed), and UI/journal failures degrade to "no UI" without ever failing, delaying, or altering a job.
12. AI-assisted task authoring (00009): a maintainer submits a raw human idea on the project page; an orchestrator-side agent (same adapter registry, not a worker dispatch) rewrites it into SDW-shaped spec markdown with EARS acceptance criteria and recorded assumptions, or asks grilling questions answered iteratively up to `SPEC_DRAFT_MAX_ROUNDS` (default 5); generation persists as an async `spec_drafts` row with live status and survives reloads; nothing becomes a task until the maintainer explicitly accepts, which creates a task whose `specMarkdown` contains the raw idea verbatim under `## Original idea`. Manual title+markdown task creation remains available as fallback.

## 3. Non-goals (v0.0.1 out of scope)

- MCP server for external agents (`opencode/agy/cursor/grok`) — v0.0.2.
- TUI client — roadmap only.
- Full DAG decomposition, LLM-judge scoring, auto PR creation — deferred; v0.0.1 dispatch = one task = one worker run. Delivery-branch push by workers and the orchestrator tracking-clone pull landed in v0.0.1 scope (00007); merging delivery branches into the project branch and auto-PR remain deferred.
- Multi-tenant SaaS, billing, Postgres scale-out — homelab single-node only.

## 4. Actors

| Actor | Description |
|---|---|
| Maintainer | Homelab owner, manages projects via web UI |
| Worker = Agent | Any Linux machine (tvbox/old PC) running worker daemon via systemd plus `AgentRunner` (`OpencodeRunner` now, `AgyRunner` later). Carries SDW skills (`sdw-rules`, `sdw-spec`, `sdw-run`) for consistent principles |
| Coordinator agent | Orchestrator-side agent (same adapter registry) that reads handoffs plus writes follow-up tasks/spec drafts; never executes project tasks |
| Future MCP client | External agent querying tasks/dispatches (v0.0.2) |

## 5. Architecture

### 5.1 Components (single package, role via config)

- Single npm package with `config.role: orchestrator | worker`. Install-time config selects mode. Same binary plus systemd unit argument `--role`.
- `orchestrator/` mode: REST API (`/api/v1/*`), WS hub (`/ws`), SQLite via better-sqlite3/drizzle, auth (session login for web, issued worker keys for workers), static web UI serving. Owns specs plus dispatches plus runs (spec → implement → ship lifecycle). Owns worker approval plus key issuance plus cancellation: queued dispatches are dequeued on cancel, running dispatches are marked cancelled and their owning worker is signalled to stop. Owns the handoff store plus follow-up chain and may run a coordinator agent (same adapter registry) that summarizes handoffs and authors follow-up tasks/spec drafts; it never executes project tasks itself. It also maintains a per-project tracking workspace clone (`$ORCH_WORKSPACE_DIR/{projectId}/clone`, `project_workspaces` metadata), ensured asynchronously on `prepare` and pulled to delivery branches after pushed finishes.
- `worker/ = agent/` mode: points to orchestrator URL (`ORCHESTRATOR_URL`), subscribes once (`POST /api/v1/workers/subscribe`), waits for one-time approval, stores issued key, then daemon with poll interval (default 5s), `GET /api/v1/dispatches/next?capabilities=opencode`, `POST claim`, execution via `AgentRunner` abstraction, WS `run:log`, `POST finish`. A worker runs up to its configured slot count (`WORKER_SLOTS`, default 2) concurrently, one `AgentRunner` invocation per claimed dispatch, so one remote node can serve 2+ tasks. Slot count is operator-tuned to CPU/host/memory. When all slots are busy, matching dispatches remain queued and the worker claims the next one as soon as a running job finishes and frees a slot. On `dispatch:cancel` for an owned run, the worker terminates the agent process, frees that slot, and reports the cancellation upstream. On finish it posts a structured handoff plus evidence. Owns agent execution only, never owns dispatch state. Includes `agent/AgentRunner` interface (`run(prompt, workdir): AsyncResult`) with a configurable adapter registry: `opencode`, `agy`, `cursor` CLI, and `custom` command templates. Selection via `agentType` on Dispatch, matched against worker-reported capabilities. The orchestrator uses the same registry for its coordinator agent. Every worker/agent installs SDW skills from `github.com/jpolvora/spec-driven-workflow` (`sdw-rules`, `sdw-router`, `sdw-spec`) plus autoloads `sdw-rules` for plan-before-change, YAGNI, surgical scope. Project provisioning (00007): the maintainer assigns a project to a worker with `POST /api/v1/projects/:id/prepare` before that worker is eligible for its tasks; the worker clones/syncs the repo into `$WORKER_DATA_DIR/projects/{projectId}/clone`, reports `ready`, re-syncs the canonical clone before each run, and executes the adapter in an isolated per-run worktree. On success with a dirty worktree it commits to `orchestrator/{dispatchId}` and pushes that delivery branch to origin (clean trees report `pushed: false`; failed/cancelled runs never push), with `filesChanged` captured from git. The orchestrator maintains a tracking clone per project at `$ORCH_WORKSPACE_DIR/{projectId}/clone` and pulls delivery branches into it after pushed finishes. Monitoring (00011): the worker also serves a read-only local UI on a configurable loopback-first port and appends terminal job outcomes to a capped local journal; its Config view is redacted and UI/journal failures never affect job execution.
- `web/`: dependency-free static SPA (no build step; `index.html` + `styles.css` + `app.js`, token-driven CSS) — dashboard, project detail, run view inside the shared shell (00010).

### 5.6 Agent consistency (SDW skills)

- All workers/agents ship `.agents/skills/` (or global `~/.agents/skills`) with at least `sdw-rules`, `sdw-router`, `sdw-spec`.
- Agent prompts reference `sdw-rules` explicitly so opencode, agy, cursor, future runners follow identical principles.
- Orchestrator dispatch prompt includes `skillsRoot` plus required skill list. Worker/agent verifies skills present before claim.
- Adapter registry maps `agentType` to a command template plus model config: `opencode` (`opencode run --model …`), `agy`, `cursor` CLI, and `custom` (operator-supplied template). The orchestrator coordinator agent uses the same registry.

### 5.2 Data model (SQLite)

Inspired by `sdw-run` run state §1:

- `Project(id, name, repoUrl, branch, createdAt)` — `branch` is optional; omitted means the repository default branch resolved at clone/sync time.
- `Task(id, projectId, title, status[backlog|ready|dispatched|running|done|failed|cancelled], specMarkdown, originHandoffId, createdAt)`
- `Spec` = `Task.specMarkdown` for v0.0.1 (no separate table; file parity with `.sdw/specs/` when present).
- `Dispatch(id, taskId, workerId, status[queued|claimed|running|succeeded|failed|cancelled], agentType[opencode], agentTemplate, createdAt, cancelledAt)`
- `Run(id, dispatchId, status[running|succeeded|failed|cancelled], logTailPath, evidenceJson, exitCode, startedAt, finishedAt)` — server-side equivalent of `sdw-run` state steps 4-6. Owned exclusively by orchestrator.
- `Handoff(id, dispatchId, runId, taskId, status[success|partial|failed|blocked], summary, filesChanged, tests, blockers, nextSteps, artifacts, createdAt)` — structured worker → orchestrator handoff; follow-up Tasks reference `originHandoffId` so the chain is queryable.
- `Worker(id, name, status[pending|approved|denied], keyHash, capabilities, slotsTotal DEFAULT 2, slotsBusy DEFAULT 0, slotsAvailable DEFAULT 2, orchestratorUrl, lastHeartbeat, approvedAt)`
- `WorkerProjectAssignment(workerId, projectId, status[pending|preparing|ready|failed], headSha, error, createdAt, updatedAt)` — durable per-worker project provisioning state; dispatches are offered only when `ready`.
- `ProjectWorkspace(projectId, status[absent|syncing|ready|failed], headSha, branch, deliveryBranch, error, createdAt, updatedAt)` — orchestrator tracking-workspace metadata for the clone at `$ORCH_WORKSPACE_DIR/{projectId}/clone`.
- `SpecDraft(id, projectId, rawIdea, title, generatedSpec, questions JSON, answers JSON, status[generating|needs_answers|ready|failed|accepted], agentType, model, rounds, error, acceptedTaskId, createdAt, updatedAt)` — persisted async AI-assisted task authoring draft; accepts into a Task.

Status transitions mirror `sdw-run` Step 4 single-flight: only the claimed worker may finish its dispatch; second claim rejected. Each worker has a slot pool (`slotsTotal`, default 2) reported as `slotsBusy`/`slotsAvailable`; a worker may hold up to `slotsTotal` active dispatches, and dispatches that find every matching worker at capacity stay `queued` until a slot frees. Cancellation is terminal: a queued dispatch becomes `cancelled` and leaves the queue; a claimed/running dispatch becomes `cancelled`, its run becomes `cancelled`, its slot frees, and the owning worker is told to stop. Cancelling an already terminal dispatch is rejected with 409.

### 5.3 Protocol

REST:

- `POST /api/v1/projects`, `GET /api/v1/projects`, `POST /api/v1/projects/:id/tasks`, `POST /api/v1/tasks/:id/dispatch`, `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `POST /api/v1/dispatches/:id/cancel`, `GET /api/v1/runs/:id/logs`, `GET /api/v1/tasks/:id/handoffs`, `POST /api/v1/handoffs/:id/follow-up`
- Provisioning (00007): `POST /api/v1/projects/:id/prepare {workerId}` (maintainer; upserts the worker assignment `pending` and broadcasts `project:configure`), `GET /api/v1/workers/me/project-assignments`, `POST /api/v1/workers/me/project-assignments/:projectId/status {status, headSha?, error?}`, `GET /api/v1/projects/:id/workspace`, `POST /api/v1/projects/:id/workspace/pull`.
- Pairing: `POST /api/v1/workers/subscribe {name, capabilities, slots}` → pending worker; `slots` is the configured total (default 2). `POST /api/v1/workers/:id/approve` → returns generated key once. `POST /api/v1/workers/:id/deny` → denied. All later worker calls use issued key as bearer.
- Capacity: `POST /api/v1/workers/heartbeat {slots: {total, busy, available}}` updates live slot usage. `GET /api/v1/dispatches/next` returns work only when the calling worker has a free slot; otherwise HTTP 204 with the dispatch still queued. `POST /api/v1/dispatches/:id/claim` returns HTTP 409 when the worker's slots are exhausted. When a job finishes, its slot frees and the next matching queued dispatch becomes eligible in `createdAt` order.
- Cancel: `POST /api/v1/dispatches/:id/cancel` (maintainer session) marks a queued dispatch `cancelled` and it never appears in `next`; for a claimed/running dispatch it marks dispatch, task, and run `cancelled`, frees the worker slot, broadcasts `run:status`, and sends `dispatch:cancel` to the owning worker. Cancelling a terminal dispatch returns HTTP 409.
- Handoff: finish accepts `handoff {status, summary, filesChanged, tests, blockers, nextSteps, artifacts}` and persists it against the dispatch/run/task. `GET /api/v1/tasks/:id/handoffs` returns the chain; `POST /api/v1/handoffs/:id/follow-up` creates a linked follow-up Task. A `partial`/`failed`/`blocked` handoff auto-creates the follow-up.
- Adapters: `GET /api/v1/dispatches/next` and claim responses carry `agentType`, `agentTemplate`, and model config; the worker selects the matching adapter. Unknown adapter types fail fast before claim. Follow-up dispatches include the originating handoff summary plus prior evidence as context.

WS (`/ws`, auth token query):

- `run:status`, `run:log` (append chunks), `worker:heartbeat`, `dispatch:created`, `dispatch:cancel` (worker-directed stop), `handoff:created`, `followup:created`, `project:configure` (provisioning wake-up carrying `workerId`)

Worker loop: `poll next → claim → AgentRunner.run(prompt, workdir) → heartbeat 15s {slots} → stream logs → finish{status, evidence{filesChanged, summary}, handoff, exitCode}`. The loop keeps up to `WORKER_SLOTS` jobs in flight; when all slots are busy it stops claiming, and a finish frees a slot so the next poll picks up queued work. `AgentRunner` resolves through the configured adapter for `agentType` (`opencode`, `agy`, `cursor`, `custom`). `agentType` defaults to `opencode`. Future `AgyRunner` reuses same loop. Clarification: orchestrator creates the Dispatch (assignment). The worker/agent dispatches the real agent task locally via `AgentRunner`. Orchestrator never runs agents itself; it assigns workers through poll responses.

Evidence minimal v0.0.1: `{ summary, filesChanged[], exitCode, delivery?{branch, commitSha, pushed} }`. Full `sdw-run` evidence gate (acIds, baseline hash corroboration, tests) deferred to v0.0.2.

### 5.4 Web UI (v0.0.1 pages)

1. Dashboard: projects (create collects name + `repoUrl` + optional `branch`), workers online, recent runs; pending workers show Approve/Deny with the one-time issued key displayed once plus the `WORKER_KEY` storage instruction. Authenticated views (dashboard, project, run) share a persistent left sidebar (brand, Dashboard entry, Projects list, Workers status/slots list, WS indicator in the footer; current page marked `aria-current="page"`, projects linking to `#/projects/:id`); the login view stays standalone without the sidebar.
2. Project detail: repoUrl/branch, a read-only task board grouping cards into `backlog`, `dispatched`, `running`, `done`, `failed`, `cancelled` columns in that order (each header shows the status label and live count, empty columns show a muted placeholder; cards move only via server lifecycle actions, never by dragging) with title, escaped spec excerpt, Edit/Dispatch/Delete, and a View-run link when the latest dispatch is known; task creation behind a "New task" toggle (existing title + spec-markdown form with live preview, clearing and collapsing on submit); Prepare control (approved-worker select), assignments list (worker name/status/headSha/error from `GET /api/v1/projects/:id/assignments`), and tracking workspace status with Pull tracking action in a secondary rail beside the board.
3. Run view: status timeline, live log tail (WS) with 5s polling fallback, evidence summary, Cancel/Retry actions — inside the same shell and design tokens.
4. Responsive/accessibility (00010): below the ~900px breakpoint the sidebar collapses to a horizontal top strip, the rail stacks below the board, and board columns scroll horizontally without losing any action; views use `nav`/`aside`/`main` landmarks, every interactive control has an accessible name and a visible (`:focus-visible`) focus style, and task status is conveyed by column-header/card text, never by color alone. The stylesheet is CSS-custom-property tokens (dark scheme via `prefers-color-scheme`, dense 13px system-ui, radii ≤8px, no gradients/glass/glow shadows/emoji chrome/external fonts or images).

### 5.5 Security / deploy

- Systemd units from single package: `orchestrator.service --role=orchestrator`, `orchestrator-worker.service --role=worker ORCHESTRATOR_URL=https://homelab:4000 WORKER_SLOTS=2`. SQLite file volume `/var/lib/orchestrator/orchestrator.db`, logs dir. `WORKER_SLOTS` defaults to 2 and is manually sized to the host's CPU/memory.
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
- The system shall let each worker advertise a manually configured slot count (default 2) and report total, busy, and available slots.
- While a worker has free slots, the system shall allow it to claim and run multiple dispatches concurrently up to that count.
- While every matching worker is at capacity, the system shall keep dispatches queued and release the oldest matching one when a slot frees.
- When a maintainer cancels a queued dispatch, the system shall mark it cancelled and remove it from the queue.
- When a maintainer cancels a claimed or running dispatch, the system shall mark dispatch, task, and run cancelled, signal the owning worker to stop, and free its slot for the next queued dispatch.
- When a worker finishes, the system shall persist a structured handoff plus broadcast `handoff:created`.
- When a handoff is partial, failed, or blocked, the system shall create a linked follow-up task plus broadcast `followup:created`.
- The system shall select the `AgentRunner` adapter from `agentType` with opencode, agy, cursor, and custom options.
- The system shall pass the originating handoff plus prior evidence into follow-up dispatch context.
- Where the orchestrator coordinator agent is enabled, the system shall let it summarize handoffs plus author follow-up tasks/spec drafts through the same adapter registry.
- When a maintainer submits a raw idea for a project, the system shall create a persisted spec draft with status `generating`, run an orchestrator-side drafting agent, and never hold the submit request open; the agent shall return a JSON envelope `{title, specMarkdown, questions}` or fail with a stored parse error; answers shall regenerate the draft up to `SPEC_DRAFT_MAX_ROUNDS` rounds, after which a final ready draft records unanswered gaps as open questions; accepting a draft shall create a task with the accepted markdown as `specMarkdown`, embed the raw idea verbatim under `## Original idea`, and mark the draft `accepted` (a second accept returns `409`).

## 7. Verification (v0.0.1 DoD)

- `npm run build`, `npm test` pass (repo root).
- Manual E2E on homelab: install same package twice with `role=orchestrator` plus `role=worker ORCHESTRATOR_URL=...` → subscribe → approve in web → key stored → create project → task → dispatch → worker claims → `opencode --version` smoke template → logs stream in web → finish marks done.
- Pairing denial: denied worker receives 401 on poll until approved, with a clear message.
- Parallel: 2 workers, 2 dispatches run concurrently; same dispatch cannot be double-claimed.
- Slots: one worker with `WORKER_SLOTS=2` runs 2 dispatches concurrently; a 3rd matching dispatch stays queued and starts when a slot frees; logs stay isolated per run.
- Cancel: queued cancel never runs; running cancel stops the agent, frees the slot, and the next queued dispatch starts; both surface `cancelled` over REST/WS.
- Handoff/follow-up: a failed run creates a follow-up with `originHandoffId`; the follow-up dispatch prompt contains the prior handoff summary plus evidence; the chain is queryable.
- Adapters: stub `opencode`, `agy`, and `cursor` commands select correctly via `agentType`; an unknown adapter fails fast before claim.
- Capability detection: with `WORKER_CAPABILITIES` unset the worker advertises only CLIs whose `--version` probe succeeds (`*_BIN` respected); explicit env advertises exactly the configured set; none detected logs an error and claims nothing.
- Smoke: `npm run smoke` (stub mode against a tmp origin) passes in CI after `npm test`, asserting assignment ready, dispatch success, delivery branch on origin, and tracking HEAD equal to the delivery sha; `SMOKE_REAL_CLI=opencode|agy|cursor` preflights the CLI with `--version` and exits 2 with install/auth instructions when absent, otherwise runs the same flow with the real adapter.
- Systemd restart preserves SQLite state.

## 8. Roadmap

- v0.0.2: MCP server (`tasks.list`, `dispatch.claim`, `run.finish`), full evidence gate (acIds + baseline), DAG tasks per spec.
- v0.0.3: TUI client, scoring/review hooks, GitHub PR integration.
