---
id: null
slug: 00002-worker-pull-agent-v0-0-1-poll-get-dispat
title: "Worker pull agent v0.0.1: poll GET dispatches next every 5s, claim, run generic opencode command template, heartbeat 15s, stream logs via WS run:log, finish with evidence summary filesChanged exitCode, systemd unit"
source: local
type: feature
status: draft
specDate: 2026-12-09
---

# Specification — Worker = Agent v0.0.1

## Description

Worker equals agent. Lightweight Linux daemon for tvboxes plus old PCs. Pull/poll loop against orchestrator core (00001). Executes work through `AgentRunner` abstraction with `OpencodeRunner` in v0.0.1. Carries SDW skills for consistent principles across runners. Streams logs over WS. Posts evidence on finish. Runs under systemd. Orchestrator owns specs plus dispatches. Worker/agent owns execution only.

### Design Intent

Support NATed hosts with no inbound ports. Mirror `sdw-run` Step 4 single-flight dispatch: one active task per run, explicit claim, heartbeat liveness, evidence report. Isolate harness differences behind `AgentRunner` interface so `AgyRunner` plugs in later without changing dispatch protocol.

## Acceptance Criteria

- AC1: The system shall poll `GET /api/v1/dispatches/next` every 5s using bearer token plus capability `opencode`.
- AC2: When poll returns a dispatch, the system shall claim it via `POST /api/v1/dispatches/:id/claim` before execution.
- AC3: When claim succeeds, the system shall dispatch the real agent task locally through `AgentRunner` selected by `agentType`.
- AC4: While running, the system shall send `worker:heartbeat` every 15s plus stream stdout chunks as `run:log` over WS.
- AC5: When the agent process exits, the system shall post finish with evidence containing summary, filesChanged, exitCode.
- AC6: If heartbeat fails three times consecutively, then the system shall terminate the agent process plus mark the run as failed locally.
- AC7: The system shall run under systemd with restart on failure plus persist worker identity across restarts.
- AC8: The system shall provide `OpencodeRunner` as the default `AgentRunner` with `AgyRunner` reserved as future provider.
- AC9: The system shall load SDW skills (`sdw-rules`, `sdw-router`, `sdw-spec`) before execution with identical principles across runners.
- AC10: Where role equals worker, the system shall read orchestrator URL from config for all requests.
- AC11: When subscription approval returns a key, the system shall store the issued key for bearer auth on later calls.

## Notes

- Same repo as orchestrator, `worker/` package, Node+TS, no extra runtime.
- `agent/AgentRunner` interface: `run(prompt, workdir): AsyncResult`. `OpencodeRunner` shells `opencode run`. Selection via `Dispatch.agentType`.
- Worker equals agent: one daemon plus one runner per host in v0.0.1.
- SDW skills required on every worker/agent: `.agents/skills/` with `sdw-rules`, `sdw-router`, `sdw-spec`. Prompt references `sdw-rules` explicitly for consistency.
- Default template: `opencode run --model <model> "<prompt>"`, overridable via config for future `agy` support.
- Sibling: 00001 core API contract owns dispatch state and assigns workers through poll responses, 00004 parallel E2E.
- Dispatch terms: orchestrator Dispatch equals assignment. Worker real-task dispatch equals local `AgentRunner.run`. Orchestrator never runs agents.
- Workdir per dispatch: `/var/lib/orchestrator-worker/runs/{runId}`.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Push delivery to workers | Pull model covers NATed tvboxes in v0.0.1 |
| Multi-agent parallel on one host | One dispatch per worker process in v0.0.1 |
| DAG task chains | Single task per dispatch; chains deferred |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| opencode preinstalled | PATH lookup at worker start | Operator images include CLI | Yes |
| Agent abstraction | `AgentRunner` interface with `OpencodeRunner` default | Allows `AgyRunner` later without protocol change | Yes |
| SDW consistency | Skills installed plus `sdw-rules` autoloaded | Identical principles across opencode, agy, future runners | Yes |
| Log retention | Tail 200KB in memory, full file on disk | Bounds RAM on old PCs | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter plus EARS ACs valid | Run validate_spec.cjs in authoring mode |
| Claim flow | Poll, claim, run `opencode --version`, finish | Integration test against stub core |
| Heartbeat | 15s interval observed on WS | WS capture test |
| Systemd unit | Unit file starts daemon after reboot | `systemctl status` on test box |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Worker logs include `dispatchId`, `runId`, `exitCode`, poll latency.
- Heartbeat lag exposed in orchestrator worker list.

### Negative & Failing Test Scenarios

- Claim on already claimed dispatch receives HTTP 409 then worker backs off to polling.
- Agent command missing from PATH fails fast with clear error before claim.
- WS drop mid-run triggers reconnect with resume of log stream.
