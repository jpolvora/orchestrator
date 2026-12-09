---
id: null
slug: 00002-worker-pull-agent-v0-0-1-poll-get-dispat
title: "Worker pull agent v0.0.1: poll GET dispatches next every 5s, claim, run generic opencode command template, heartbeat 15s, stream logs via WS run:log, finish with evidence summary filesChanged exitCode, systemd unit"
source: local
type: feature
status: implemented
specDate: 2026-12-09
---
# Specification — Worker = Agent v0.0.1

## Description

Worker equals agent. Lightweight Linux daemon for tvboxes plus old PCs. Pull/poll loop against orchestrator core (00001). Executes up to a manually configured number of concurrent jobs (`WORKER_SLOTS`, default 2), one per slot, through the `AgentRunner` abstraction with `OpencodeRunner` in v0.0.1. Advertises total/busy/available slots so the orchestrator queues work while the worker is full and releases it as slots free. Carries SDW skills for consistent principles across runners. Streams logs over WS. Posts evidence on finish. Runs under systemd. Orchestrator owns specs plus dispatches. Worker/agent owns execution only.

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
- AC8: The system shall provide `OpencodeRunner` as the default `AgentRunner` plus resolve the configured adapter (`opencode`, `agy`, `cursor`, `custom`) through the 00005 registry.
- AC9: The system shall load SDW skills (`sdw-rules`, `sdw-router`, `sdw-spec`) before execution with identical principles across runners.
- AC10: Where role equals worker, the system shall read orchestrator URL from config for all requests.
- AC11: When subscription approval returns a key, the system shall store the issued key for bearer auth on later calls.
- AC12: The system shall read a manually configured slot count (`WORKER_SLOTS`, default 2) and execute up to that many claimed dispatches concurrently on one worker.
- AC13: While executing, the system shall report `slots {total, busy, available}` in every heartbeat plus poll for work only while a free slot exists; when a job finishes, it shall free its slot plus claim the next queued matching dispatch without a daemon restart.
- AC14: When the orchestrator sends `dispatch:cancel` for an owned run, the system shall terminate the agent process, free the slot, and report the cancellation upstream.

## Notes

- Same repo as orchestrator, `worker/` package, Node+TS, no extra runtime.
- `agent/AgentRunner` interface: `run(prompt, workdir): AsyncResult`. `OpencodeRunner` shells `opencode run`. Selection via `Dispatch.agentType`.
- Worker equals agent: one daemon plus one runner per host in v0.0.1, with up to `WORKER_SLOTS` concurrent jobs (default 2).
- Slots are operator-tuned to CPU/host/memory; the orchestrator queues matching dispatches while the worker reports zero available slots and releases the oldest one when a job finishes.
- Cancellation: queued dispatches are cancelled by the orchestrator before assignment; for a running dispatch the worker receives `dispatch:cancel` over WS, terminates the local agent process group, frees that slot, and reports the run as cancelled.
- SDW skills required on every worker/agent: `.agents/skills/` with `sdw-rules`, `sdw-router`, `sdw-spec`. Prompt references `sdw-rules` explicitly for consistency.
- Default template: `opencode run --model <model> "<prompt>"`; the 00005 adapter registry supplies `agy`, `cursor`, and `custom` templates.
- Sibling: 00001 core API contract owns dispatch state and assigns workers through poll responses, 00004 parallel E2E, 00005 handoffs/follow-ups plus adapter registry.
- Dispatch terms: orchestrator Dispatch equals assignment. Worker real-task dispatch equals local `AgentRunner.run`. Orchestrator never runs agents.
- Workdir per dispatch: `/var/lib/orchestrator-worker/runs/{runId}`.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Push delivery to workers | Pull model covers NATed tvboxes in v0.0.1 |
| More concurrent jobs than configured slots | Bounded by `WORKER_SLOTS` (default 2); operator sizes it to host capacity |
| DAG task chains | Single task per dispatch; chains deferred |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Worker slots | `WORKER_SLOTS` env, default 2, manual per host | Operator sizes CPU/memory; extra dispatches wait in the orchestrator queue | Yes |
| opencode preinstalled | PATH lookup at worker start | Operator images include CLI | Yes |
| Agent abstraction | `AgentRunner` interface plus configurable adapter registry (`opencode`, `agy`, `cursor`, `custom`) | Same protocol across runners; no worker rewrite later | Yes |
| SDW consistency | Skills installed plus `sdw-rules` autoloaded | Identical principles across opencode, agy, future runners | Yes |
| Log retention | Tail 200KB in memory, full file on disk | Bounds RAM on old PCs | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter plus EARS ACs valid | Run validate_spec.cjs in authoring mode |
| Claim flow | Poll, claim, run `opencode --version`, finish | Integration test against stub core |
| Heartbeat | 15s interval observed on WS plus slots total/busy/available | WS capture test |
| Slot concurrency | `WORKER_SLOTS=2` runs two jobs; a third stays queued then starts when one finishes | Integration test against stub core |
| Cancellation | `dispatch:cancel` stops the agent, frees the slot, and reports cancelled | Integration test with a long-running stub agent |
| Systemd unit | Unit file starts daemon after reboot | `systemctl status` on test box |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Worker logs include `dispatchId`, `runId`, `exitCode`, poll latency.
- Heartbeat lag exposed in orchestrator worker list.

### Negative & Failing Test Scenarios

- Claim on already claimed dispatch receives HTTP 409 then worker backs off to polling.
- With both slots busy, the worker does not claim and the third dispatch stays queued; finishing one job frees a slot and the next claim succeeds.
- `dispatch:cancel` for a running job terminates the agent process, emits a cancelled finish, and frees the slot; the next queued dispatch is claimed.
- Agent command missing from PATH fails fast with clear error before claim.
- WS drop mid-run triggers reconnect with resume of log stream.
