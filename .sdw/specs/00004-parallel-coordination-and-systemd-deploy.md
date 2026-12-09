---
id: null
slug: 00004-parallel-coordination-and-systemd-deploy
title: "Parallel coordination and systemd deploy v0.0.1: multiple workers concurrent runs, single-flight per run reject double claim, systemd units orchestrator and worker, SQLite persistence across restart, E2E verify build test dispatch claim logs finish"
source: local
type: feature
status: draft
specDate: 2026-12-09
---

# Specification — Parallel Coordination plus Systemd Deploy v0.0.1

## Description

Cross-cutting delivery gate for v0.0.1. Proves parallel coordination across workers plus homelab systemd operation plus SQLite durability. Depends on 00001 core, 00002 worker, 00003 web UI.

### Design Intent

Adapt `sdw-run` sequential single-flight guarantee to network parallelism: sequential per run, parallel across runs. Verify homelab reality (restart, concurrency, log durability) before v0.0.2 MCP work.

## Acceptance Criteria

- AC1: The system shall run two dispatches concurrently on two workers without cross-talk in logs.
- AC2: While a dispatch is running, the system shall reject a competing claim with HTTP 409.
- AC3: The system shall provide systemd units for orchestrator plus worker with restart on failure.
- AC4: When the orchestrator restarts, the system shall recover queued plus running dispatch states from SQLite.
- AC5: The system shall pass `npm run build` plus `npm test` from repo root.
- AC6: When E2E runs create project, task, dispatch, claim, logs, finish, the system shall mark the task done with evidence stored.
- AC7: When install uses role orchestrator plus role worker, the system shall complete subscribe, approve, poll, claim, finish.

## Notes

- Units from single package: `orchestrator.service --role=orchestrator`, `orchestrator-worker.service --role=worker ORCHESTRATOR_URL=...`. Data dir `/var/lib/orchestrator/`.
- Concurrency test uses stub agent command (`sleep` plus echo) to avoid opencode cost.
- Sibling specs: 00001, 00002, 00003 must be implemented before this gate passes.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Auto-scaling workers | Manual systemd provisioning sufficient |
| Postgres migration | SQLite durability covers v0.0.1 scale |
| TLS termination | LAN trust; reverse proxy deferred |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Two test workers | Second process on same host | Simulates tvbox parallelism cheaply | Yes |
| Stub agent for E2E | `AGENT_COMMAND=true` override | Avoids LLM cost in CI | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter plus EARS ACs valid | Run validate_spec.cjs in authoring mode |
| Concurrency | Two concurrent runs isolated | Integration test report |
| Restart recovery | State survives `systemctl restart` | Manual homelab checklist |

## Validation & Observation Notes

### Telemetry & Observable Signals

- E2E report lists runIds, exit codes, claim rejections.
- Systemd journal includes orchestrator health on start.

### Negative & Failing Test Scenarios

- Double claim during active run returns HTTP 409 and is logged.
- Orchestrator kill mid-run leaves dispatch in running state then worker finish reconciles on restart.
