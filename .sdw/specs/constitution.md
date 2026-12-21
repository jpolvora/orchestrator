# Product Constitution — orchestrator
<!-- sdw-constitution:managed -->
- Updated: 2026-12-21 · Specs folded: 13 · Areas: 5

## Project summary

The product is currently delivered by 13 implemented specification(s) across 5 area(s): orchestrator-core, worker-agents, web-dashboard, development-workflow, general.

## Project architecture

- Keep the single-binary, single-package shape as the binding contract: the same build runs as orchestrator or worker selected by role, and the systemd units pass the role explicitly.
- Keep REST JSON under `/api/v1/*`, the WebSocket hub at `/ws`, and the SQLite database at `ORCH_DB_PATH` as binding observable contracts; the wire shapes and status enums are the interface.
- Treat Node.js with TypeScript, `better-sqlite3` as the synchronous SQLite driver, the native `ws` WebSocket server, and the plain `node:http` server as the current replaceable stack; an equivalent stack must preserve the same REST, WS, and SQLite behavior.
- Keep the orchestrator as the single writer of dispatch and run state, with workers holding no dispatch state.
- Serve the dependency-free static dashboard from `web/` on the same listener as the API.
- Keep systemd deployment with `StateDirectory` for SQLite data, so `ORCH_DB_PATH` must stay under the state directory.
- Keep the pull protocol as the binding contract: the worker initiates every connection to `ORCHESTRATOR_URL` and opens no inbound port for orchestration.
- Keep the `AgentRunner.run(prompt, workdir)` abstraction and the `opencode|agy|cursor|custom` adapter registry as the binding execution interface.
- Keep the canonical clone plus per-run worktree layout under `WORKER_DATA_DIR` as the binding on-disk contract; the canonical clone is never an adapter working directory.
- Keep the journal JSONL at `{WORKER_DATA_DIR}/job-history.jsonl` and the local read-only UI API as the binding monitoring contract.
- Treat Node.js, TypeScript, the `ws` client, and `node:http` for the UI as the current replaceable stack; any equivalent runtime must preserve the dispatch protocol and file layout.
- Run every repository git operation through the external `git` CLI with `GIT_TERMINAL_PROMPT=0`, keeping credentials worker-local.
- Keep the coordinator orchestrator-side, reusing the adapter registry without executing project tasks.
- Keep the hash routes `#/`, `#/projects/:id`, `#/runs/:dispatchId`, the same-origin REST calls with the session cookie, and WS `run:log` plus the 5s polling fallback as the binding interface.
- Keep the existing DOM anchors (`#worker-list`, `#project-list`, `#issued-worker-key`, `#queued-count`, `#worker-action-error`, task form ids) and `data-action` hooks as the binding markup contract so behaviors survive restyling.
- Treat vanilla HTML/CSS/JS with no build step and no external fonts or images as the current replaceable stack; the CSS custom properties in `web/styles.css` are the design-token layer.
- Change presentation only: no route, API, auth, pairing, lifecycle, or WS event changes.
- Share design tokens with the worker monitoring UI while keeping the two surfaces separately hosted.
- Keep the `.sdw/` workspace layout, the `` registry, `.sdw/config.schema.json`, and the constitution bundle as the binding workspace contract.
- Keep the CI gates as the binding delivery contract: spec validation, `sdw-doctor`, `sdw-config check` with `GH_TOKEN`, build, tests, smoke, and agentic review with unresolved-thread blocking.
- Keep gitflow as the binding branching model: work branches from develop, promotion-only pull requests into master, and merge commits only.
- Treat GitHub Actions, the agentic-code-reviewers tooling, and the Node-based SDW skill scripts as the current replaceable stack.
- Treat the vendored `.agents/skills/` tree as deployment artifacts updated from upstream and never hand-edited.

## Areas

| Area | Summary | Specs | Details |
|---|---|---|---|
| orchestrator-core | Single-package Node/TypeScript service running in exactly one role per process (`--role`/`ORCH_ROLE`, default orchestrator). The orchestrator owns all state ... | 2 | [area-orchestrator-core.md](constitution/area-orchestrator-core.md) |
| worker-agents | Each worker is one daemon (`role=worker`) that subscribes once, persists its identity and key locally, prepares the projects the maintainer has assigned to i... | 4 | [area-worker-agents.md](constitution/area-worker-agents.md) |
| web-dashboard | A dependency-free static SPA served by the orchestrator at `GET /`, with hash routes `#/` for the projects list and creation, `#/projects/:id` for backlog CR... | 4 | [area-web-dashboard.md](constitution/area-web-dashboard.md) |
| development-workflow | The repository develops itself through SDW: specifications live in `.sdw/specs/` (features, `bugfix` defect specs, and imported tracker issues carrying provi... | 2 | [area-development-workflow.md](constitution/area-development-workflow.md) |
| general |  | 1 | [area-general.md](constitution/area-general.md) |

## Implemented specs

| Order | Prefix | Slug | Title | Area |
|---|---|---|---|---|
| 1 | 00001 | 00001-orchestrator-core-api-v0-0-1-node-js-typ | Orchestrator core API v0.0.1: Node.js TypeScript REST /api/v1 plus WebSocket /ws, SQLite schema Project Task Dispatch Run Worker, login session for web plus bearer token for workers, single-flight claim reject second claim, WS events run:status run:log worker:heartbeat dispatch:created | orchestrator-core |
| 2 | 00002 | 00002-worker-pull-agent-v0-0-1-poll-get-dispat | Worker pull agent v0.0.1: poll GET dispatches next every 5s, claim, run generic opencode command template, heartbeat 15s, stream logs via WS run:log, finish with evidence summary filesChanged exitCode, systemd unit | worker-agents |
| 3 | 00003 | 00003-web-dashboard-v0-0-1-projects-list-creat | Web dashboard v0.0.1: projects list create, backlog CRUD with spec markdown preview, dispatch button, run view with live WS log tail and evidence summary and retry | web-dashboard |
| 4 | 00004 | 00004-parallel-coordination-and-systemd-deploy | Parallel coordination and systemd deploy v0.0.1: multiple workers concurrent runs, single-flight per run reject double claim, systemd units orchestrator and worker, SQLite persistence across restart, E2E verify build test dispatch claim logs finish | orchestrator-core |
| 5 | 00005 | 00005-handoffs-follow-ups-and-agent-adapters-v | Handoffs, follow-ups and agent adapters v0.0.1: structured handoff, linked follow-up tasks, orchestrator coordinator agent, configurable AgentRunner adapters opencode agy cursor custom | worker-agents |
| 6 | 00006 | 00006-adopt-sdw-v0-6-0-configuration-and-revie | Adopt SDW v0.6.0 Configuration and Review-Loop Features | development-workflow |
| 7 | 00007 | 00007-worker-project-provisioning-v0-0-1-maint | Worker project provisioning v0.0.1: maintainer assigns a project to a worker (POST /api/v1/projects/:id/prepare with workerId), durable worker_projects assignment pending/preparing/ready/failed with headSha and error, targeted WS project:configure wake-up plus worker pull GET /api/v1/workers/me/project-assignments reconciled each tick, worker clones/syncs the project repo (repoUrl plus optional branch) into WORKER_DATA_DIR/projects/{projectId}/clone via external git CLI with credentials kept worker-local, reports status ready/failed, dispatches offered only when assignment ready, before each run worker re-syncs canonical clone and creates isolated git worktree projects/{projectId}/worktrees/{runId} detached at HEAD for the AgentRunner adapter, filesChanged captured from git status porcelain in the worktree (runner self-report ignored), worktree removed after capture on success/failure/cancel, git/prepare failures finish the run failed without running the adapter, no backward/legacy compatibility: runs/{runId} empty workdir removed, pre-release DB schema defined directly with no migration shims | worker-agents |
| 8 | 00008 | 00008-mvp-first-functional-working-version-v0- | MVP first functional working version v0.0.1: make a real two-host homelab run execute its first tasks end to end. Web dashboard completes the maintainer flow without curl: pending workers show Approve/Deny with the one-time issued key displayed once plus storage instruction, project creation collects name repoUrl and optional branch, project detail gains Prepare control (approved-worker select) showing worker_projects assignments and orchestrator tracking workspace status with Pull tracking action, backed by new maintainer GET /api/v1/projects/:id/assignments. Worker startup auto-detects installed adapter CLIs (opencode agy cursor) when WORKER_CAPABILITIES is unset and advertises only detected adapters, explicit env overrides, none detected means no claiming. Add scripts/smoke-first-task.mjs plus npm run smoke: real HTTP server and worker daemon over a tmp local git origin with a stub custom adapter by default, optional SMOKE_REAL_CLI mode using an installed provider CLI, asserting prepare-ready dispatch delivery branch pushed to origin and orchestrator tracking HEAD equals delivery sha. Document the homelab install and first-task runbook with troubleshooting in README, update PRD/AGENTS, run smoke in CI. | web-dashboard |
| 9 | 00010 | 00010-dashboard-redesign-v0-0-1-restyle-the-we | Dashboard redesign v0.0.1: issue-tracker shell, sidebar and task board | web-dashboard |
| 10 | 00011 | 00011-worker-monitoring-ui-v0-0-1-the-worker-r | Worker monitoring UI v0.0.1: local read-only dashboard on a configurable port | worker-agents |
| 11 | 00012 | 00012-us-10-approve-deny-buttons-stay-disable | Approve/Deny buttons stay disabled when post-action worker-list refresh fails | web-dashboard |
| 12 | 00013 | 00013-us-11-constitution-ledger-reassign-0000 | Constitution ledger: reassign 00007/00008 areas and refresh synthesized prose | development-workflow |
| 13 | 00009 | 00009-ai-assisted-task-authoring-v0-0-1-mainta | AI-assisted task authoring v0.0.1: raw idea in, well-formed spec out | general |

## Delivered features

| Slug | Prefix | Feature |
|---|---|---|
| 00001-orchestrator-core-api-v0-0-1-node-js-typ | 00001 | Orchestrator core API v0.0.1: Node.js TypeScript REST /api/v1 plus WebSocket /ws, SQLite schema Project Task Dispatch Run Worker, login session for web plus bearer token for workers, single-flight claim reject second claim, WS events run:status run:log worker:heartbeat dispatch:created |
| 00002-worker-pull-agent-v0-0-1-poll-get-dispat | 00002 | Worker pull agent v0.0.1: poll GET dispatches next every 5s, claim, run generic opencode command template, heartbeat 15s, stream logs via WS run:log, finish with evidence summary filesChanged exitCode, systemd unit |
| 00003-web-dashboard-v0-0-1-projects-list-creat | 00003 | Web dashboard v0.0.1: projects list create, backlog CRUD with spec markdown preview, dispatch button, run view with live WS log tail and evidence summary and retry |
| 00004-parallel-coordination-and-systemd-deploy | 00004 | Parallel coordination and systemd deploy v0.0.1: multiple workers concurrent runs, single-flight per run reject double claim, systemd units orchestrator and worker, SQLite persistence across restart, E2E verify build test dispatch claim logs finish |
| 00005-handoffs-follow-ups-and-agent-adapters-v | 00005 | Handoffs, follow-ups and agent adapters v0.0.1: structured handoff, linked follow-up tasks, orchestrator coordinator agent, configurable AgentRunner adapters opencode agy cursor custom |
| 00006-adopt-sdw-v0-6-0-configuration-and-revie | 00006 | Adopt SDW v0.6.0 Configuration and Review-Loop Features |
| 00007-worker-project-provisioning-v0-0-1-maint | 00007 | Worker project provisioning v0.0.1: maintainer assigns a project to a worker (POST /api/v1/projects/:id/prepare with workerId), durable worker_projects assignment pending/preparing/ready/failed with headSha and error, targeted WS project:configure wake-up plus worker pull GET /api/v1/workers/me/project-assignments reconciled each tick, worker clones/syncs the project repo (repoUrl plus optional branch) into WORKER_DATA_DIR/projects/{projectId}/clone via external git CLI with credentials kept worker-local, reports status ready/failed, dispatches offered only when assignment ready, before each run worker re-syncs canonical clone and creates isolated git worktree projects/{projectId}/worktrees/{runId} detached at HEAD for the AgentRunner adapter, filesChanged captured from git status porcelain in the worktree (runner self-report ignored), worktree removed after capture on success/failure/cancel, git/prepare failures finish the run failed without running the adapter, no backward/legacy compatibility: runs/{runId} empty workdir removed, pre-release DB schema defined directly with no migration shims |
| 00008-mvp-first-functional-working-version-v0- | 00008 | MVP first functional working version v0.0.1: make a real two-host homelab run execute its first tasks end to end. Web dashboard completes the maintainer flow without curl: pending workers show Approve/Deny with the one-time issued key displayed once plus storage instruction, project creation collects name repoUrl and optional branch, project detail gains Prepare control (approved-worker select) showing worker_projects assignments and orchestrator tracking workspace status with Pull tracking action, backed by new maintainer GET /api/v1/projects/:id/assignments. Worker startup auto-detects installed adapter CLIs (opencode agy cursor) when WORKER_CAPABILITIES is unset and advertises only detected adapters, explicit env overrides, none detected means no claiming. Add scripts/smoke-first-task.mjs plus npm run smoke: real HTTP server and worker daemon over a tmp local git origin with a stub custom adapter by default, optional SMOKE_REAL_CLI mode using an installed provider CLI, asserting prepare-ready dispatch delivery branch pushed to origin and orchestrator tracking HEAD equals delivery sha. Document the homelab install and first-task runbook with troubleshooting in README, update PRD/AGENTS, run smoke in CI. |
| 00010-dashboard-redesign-v0-0-1-restyle-the-we | 00010 | Dashboard redesign v0.0.1: issue-tracker shell, sidebar and task board |
| 00011-worker-monitoring-ui-v0-0-1-the-worker-r | 00011 | Worker monitoring UI v0.0.1: local read-only dashboard on a configurable port |
| 00012-us-10-approve-deny-buttons-stay-disable | 00012 | Approve/Deny buttons stay disabled when post-action worker-list refresh fails |
| 00013-us-11-constitution-ledger-reassign-0000 | 00013 | Constitution ledger: reassign 00007/00008 areas and refresh synthesized prose |
| 00009-ai-assisted-task-authoring-v0-0-1-mainta | 00009 | AI-assisted task authoring v0.0.1: raw idea in, well-formed spec out |
<!-- /sdw-constitution:managed -->
