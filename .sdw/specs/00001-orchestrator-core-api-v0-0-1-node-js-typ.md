---
id: null
slug: 00001-orchestrator-core-api-v0-0-1-node-js-typ
title: "Orchestrator core API v0.0.1: Node.js TypeScript REST /api/v1 plus WebSocket /ws, SQLite schema Project Task Dispatch Run Worker, login session for web plus bearer token for workers, single-flight claim reject second claim, WS events run:status run:log worker:heartbeat dispatch:created"
source: local
type: feature
status: draft
specDate: 2026-12-09
---

# Specification — Orchestrator Core API v0.0.1

## Description

Central homelab service. Single package with role config. Node.js + TypeScript. REST `/api/v1` plus WebSocket `/ws`. SQLite persistence. Login session for web UI. Issued key auth for workers with one-time approval. Single-flight dispatch claim. Basis for worker (00002), web UI (00003), parallel deploy (00004). See `PRODUCT.PRD.md` §5.

### Design Intent

Establish deterministic core with minimal moving parts for homelab single-node operation. Borrow `sdw-run` run-state concepts (runId, dispatch, evidence) as server records without full DAG/scoring in v0.0.1. Follow router lifecycle spec then implement then ship: orchestrator owns specs plus dispatches plus runs. Workers own agent execution only.

## Acceptance Criteria

- AC1: The system shall persist Project, Task, Dispatch, Run, Worker records in SQLite with foreign-key integrity.
- AC2: When a maintainer creates a project, the system shall return a project identifier plus timestamps.
- AC3: When a maintainer dispatches a task, the system shall create a queued Dispatch plus emit `dispatch:created` over WS.
- AC4: When a worker requests next dispatch with capability `opencode`, the system shall return the oldest queued matching Dispatch or HTTP 204.
- AC5: While a Dispatch is claimed or running, the system shall reject a second claim with HTTP 409.
- AC6: When a worker posts finish with evidence, the system shall validate evidence schema then mark Task done or failed.
- AC7: The system shall authenticate web requests via login session plus authenticate worker requests via issued key.
- AC8: Where WS is connected with valid credentials, the system shall push `run:status`, `run:log`, `worker:heartbeat` events.
- AC9: The system shall own spec lifecycle from authoring through dispatch through finish with workers holding no dispatch state.
- AC10: The system shall start in the mode selected by config role using shared package code.
- AC11: When a worker subscribes, the system shall create a pending worker record awaiting approval.
- AC12: When a maintainer approves a worker, the system shall generate an auth key once plus store only its hash.

## Notes

- Stack: Node 22, TypeScript, `better-sqlite3`, REST JSON, WS native.
- Pairing endpoints: `POST /api/v1/workers/subscribe`, `POST /api/v1/workers/:id/approve`, `POST /api/v1/workers/:id/deny`.
- Worker record: `status[pending|approved|denied]`, `keyHash`, `capabilities`, `orchestratorUrl`.
- Endpoints: `POST /api/v1/projects`, `POST /api/v1/projects/:id/tasks`, `POST /api/v1/tasks/:id/dispatch`, `GET /api/v1/dispatches/next`, `POST /api/v1/dispatches/:id/claim`, `POST /api/v1/dispatches/:id/finish`, `GET /api/v1/runs/:id/logs`.
- Evidence v0.0.1 schema: `{ summary: string, filesChanged: string[], exitCode: number }`.
- Dispatch carries `agentType` default `opencode` for runner selection.
- Sibling specs: 00002 worker with AgentRunner abstraction, 00003 web UI, 00004 parallel deploy.
- Auth env: `ORCHESTRATOR_ADMIN_PASSWORD`, `WORKER_TOKEN`.

## Out of Scope

| Feature | Reason |
|---------|--------|
| MCP server endpoints | Deferred to v0.0.2 per `PRODUCT.PRD.md` §3 |
| DAG decomposition plus LLM scoring | Deferred; v0.0.1 dispatch equals single task |
| Postgres scale-out | Single-node SQLite sufficient for homelab |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Single maintainer user | Env password, session cookie | Homelab LAN trust, minimal auth | Yes |
| Worker token shared | One long-lived bearer, hashed in DB | Simple provisioning for tvboxes | Yes |
| Poll model | Worker polls every 5s | Avoid inbound ports behind NAT | Yes |
| Spec storage | `Task.specMarkdown` text column | No separate Spec table in v0.0.1 | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter plus EARS ACs valid | Run validate_spec.cjs in authoring mode |
| Migration | SQLite tables created from schema file | Inspect sqlite master plus insert smoke row |
| Auth | Web 401 without session, worker 401 without token | curl negative tests |
| Single-flight | Second claim returns 409 | Integration test with two workers |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Structured JSON logs with `runId`, `dispatchId`, `workerId`.
- WS event counters exposed at `GET /api/v1/health`.

### Negative & Failing Test Scenarios

- Finish with missing evidence summary fails schema validation with HTTP 422.
- Claim on already claimed dispatch returns HTTP 409 with dispatch identifier.
- WS connect with invalid token gets rejected during handshake.
