---
id: null
slug: 00005-handoffs-follow-ups-and-agent-adapters-v
title: "Handoffs, follow-ups and agent adapters v0.0.1: structured handoff, linked follow-up tasks, orchestrator coordinator agent, configurable AgentRunner adapters opencode agy cursor custom"
source: local
type: feature
status: implemented
specDate: 2026-12-09
---
# Specification — Handoffs, Follow-ups and Agent Adapters v0.0.1

## Description

Structured handoff/follow-up protocol between workers and the orchestrator plus configurable `AgentRunner` adapters. Every finish carries a handoff (`status`, `summary`, `filesChanged`, `tests`, `blockers`, `nextSteps`, `artifacts`). A non-success handoff creates a linked follow-up Task so the origin → follow-up chain stays queryable. The orchestrator may run a coordinator agent through the same adapter registry to summarize handoffs and author follow-ups. Adapters cover `opencode`, `agy`, `cursor` CLI, and `custom` command templates.

### Design Intent

Keep consistency and awareness across agent types and retries: no handoff is lost in logs, the next agent inherits the previous agent's blockers and next steps, and the orchestrator can coordinate follow-ups without running project tasks itself. Reuse `Dispatch.agentType` for adapter selection so workers, the coordinator, and future runners share one protocol.

## Acceptance Criteria

- AC1: The system shall persist a Handoff record linked to Dispatch, Run, and Task with `{status, summary, filesChanged, tests, blockers, nextSteps, artifacts, createdAt}`.
- AC2: When a worker posts finish with a handoff, the system shall validate the handoff schema plus store it alongside evidence and broadcast `handoff:created` over WS.
- AC3: When a stored handoff status is `partial`, `failed`, or `blocked`, the system shall create a follow-up Task in the same project with `originHandoffId` plus broadcast `followup:created`.
- AC4: The system shall expose `GET /api/v1/tasks/:id/handoffs` plus `POST /api/v1/handoffs/:id/follow-up` for querying the chain and creating or retrying a follow-up explicitly.
- AC5: Where a follow-up Task is dispatched, the system shall include the origin handoff summary, blockers, nextSteps, plus prior evidence in the dispatch context returned to the worker.
- AC6: The system shall resolve `AgentRunner` adapters by `agentType` from a configurable registry: `opencode`, `agy`, `cursor`, plus `custom` command template.
- AC7: When a worker claims a Dispatch, the system shall return `agentType`, `agentTemplate`, plus model config so the worker selects the matching adapter.
- AC8: If the worker lacks the adapter named by `agentType` or its command is missing from PATH, then the system shall fail fast with a clear error before claiming.
- AC9: Where the orchestrator coordinator agent is enabled, the system shall run it through the adapter registry to summarize handoffs plus author follow-up tasks or spec markdown.
- AC10: The system shall expose adapter capability reporting so workers advertise supported `agentType` values plus the orchestrator dispatches only matching work.
- AC11: The system shall keep the handoff/follow-up chain queryable so origin dispatch, run, handoff, and follow-up Task can be reconstructed.

## Notes

- Handoff v0.0.1 schema: `{status: success|partial|failed|blocked, summary: string, filesChanged: string[], tests: [{name, command, status, result}], blockers: string[], nextSteps: string[], artifacts: string[]}`. A finish without a handoff falls back to evidence-only and creates no automatic follow-up.
- Endpoints: `GET /api/v1/tasks/:id/handoffs`, `POST /api/v1/handoffs/:id/follow-up`. Auto-creation is idempotent per handoff: a second request returns the existing follow-up instead of duplicating it.
- WS events: `handoff:created`, `followup:created`.
- Adapter registry: environment/config keyed by `agentType`; `opencode` default (`opencode run --model <model> "<prompt>"`), `agy`, `cursor` CLI, `custom` operator template. Unknown adapter fails before claim with a clear error.
- Coordinator agent: disabled by default; enabled via config with an adapter + model. It reads handoffs/run evidence to summarize and may author follow-up tasks or spec markdown, but never executes project tasks.
- Sibling specs: 00001 persists dispatches/runs and owns storage, 00002 executes through `AgentRunner`, 00003 surfaces the chain, 00004 verifies handoff/follow-up plus adapters end to end.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Full DAG task graph beyond origin → follow-up | v0.0.1 keeps one follow-up link per handoff |
| Automatic PR creation or merge | Deferred per `PRODUCT.PRD.md` §3 |
| MCP handoff endpoints | v0.0.2 |
| Coordinator agent executing project tasks | Coordinator writes handoffs/follow-ups only; workers execute |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Handoff optional | Evidence-only finish allowed, no auto follow-up | Avoid breaking workers that only send evidence | Yes |
| Adapter commands | Env/config templates, no new runtime dependency | Keeps worker portable | Yes |
| Coordinator default | Disabled unless configured | Avoid unexpected agent cost on the orchestrator | Yes |
| Follow-up idempotency | One follow-up per handoff | Prevents duplicate retries | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter plus EARS ACs valid | Run validate_spec.cjs in authoring mode |
| Handoff schema | Finish accepts plus validates handoff, evidence still stored | Integration test with valid plus malformed handoff |
| Adapter registry | opencode, agy, cursor, custom resolve by agentType | Stub-command integration test |
| Follow-up chain | Non-success handoff creates one linked follow-up; chain query returns both | Integration test plus duplicate-request check |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Structured logs carry `dispatchId`, `runId`, `handoffId`, `followUpTaskId`, `agentType`.
- `GET /api/v1/tasks/:id/handoffs` returns the chain in reverse chronological order.
- WS counters for `handoff:created` and `followup:created` are exposed at `GET /api/v1/health`.

### Negative & Failing Test Scenarios

- Finish with malformed handoff returns HTTP 422 while the run/evidence remains unchanged.
- Unknown `agentType` or missing adapter command fails fast before claim with a descriptive error.
- Duplicate follow-up request for the same handoff returns the existing Task, not a second one.
- Coordinator agent failure is recorded without blocking the worker finish or follow-up auto-creation.
