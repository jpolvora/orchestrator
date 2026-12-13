---
id: null
slug: 00011-worker-monitoring-ui-v0-0-1-the-worker-r
title: "Worker monitoring UI v0.0.1: local read-only dashboard on a configurable port"
source: local
type: feature
status: ready-to-implement
specDate: 2026-12-13
---
# Specification — Worker Monitoring UI: Local Read-Only Dashboard on a Configurable Port

## Description

A worker is currently headless and opaque from its own host: `role=worker` opens no listener, so answering "what is it running right now, what prompt did it send, what came back, how long did jobs take, is it still polling the orchestrator?" means reading `journalctl` JSON lines on the worker host or inferring from the orchestrator dashboard's one-line worker summary (name, slot counts, Approve/Deny for pending). Prompts as actually sent, per-job results, and timing history exist nowhere browsable — the worker computes the prompt and evidence in `executeJob` and forwards them, retaining nothing locally. This spec gives the worker its own **read-only monitoring UI**, served by the worker process itself on a **separate configurable port**, styled with the 00010 dashboard redesign (same design tokens, sidebar shell, dense neutral register, anti-slop ban list) so the two UIs feel like one product.

The UI has five views: **Overview** (worker name/id, orchestrator URL, connection and awaiting-approval state, capabilities, slot occupancy, uptime, last poll/heartbeat), **Jobs** (currently running jobs with elapsed time), **History** (newest-first journal of finished jobs), **Job detail** (the full prompt as sent, result summary, exit code, `filesChanged`, delivery branch/pushed flag, log tail, timestamps and duration), **Schedules** (poll/heartbeat cadence, slot capacity, and per-job duration history — there is no scheduler in v0.0.1, so this view monitors the cadence that exists rather than inventing cron), and **Config** (effective configuration with secrets redacted). Live data comes from a daemon status snapshot; history comes from a new **local job journal** the daemon appends to on every terminal job outcome (`{WORKER_DATA_DIR}/job-history.jsonl`, mode `0600`, retention-capped), capturing exactly what the worker sent and received without any new orchestrator API. The server is loopback-first and config-guarded: `WORKER_UI_HOST` defaults to `127.0.0.1`, `WORKER_UI_PORT` to `3100` (`0` disables the UI entirely), an optional `WORKER_UI_TOKEN` gates the API, and a non-loopback bind without a token refuses to listen. The UI is strictly read-only — no dispatch, cancel, approve, restart, or config-write actions — and any UI failure (bad config, port conflict, journal error) degrades to "no UI" while the poll/claim/run loop continues unaffected.

### Design Intent

Monitoring belongs next to the machine it monitors: the worker host is where the prompt was assembled, the worktree lived, and the evidence was captured, so a local journal is both the most truthful source for prompts/results and the cheapest — zero new orchestrator endpoints, zero coupling of the execution path to whoever is watching. Loopback-by-default with an explicit token for anything wider keeps the homelab convenience of opening a browser on the agent box from becoming a LAN-wide leak of dispatch prompts (which routinely contain full task specs). Read-only is a security posture, not a missing feature: a monitoring port that can also cancel jobs or write config would need a real auth story, and v0.0.1's control plane already exists — the orchestrator — with session auth and audited endpoints. Reusing 00010's tokens and shell verbatim (shared `styles.css` once landed) keeps one visual language across orchestrator and worker surfaces, and capping the journal (200 records, bounded prompt/log fields) keeps local history useful without turning `WORKER_DATA_DIR` into an unbounded log archive; the orchestrator remains the system of record for runs, logs, and handoffs.

## Acceptance Criteria

- AC1: When a worker starts and the UI is not disabled, the system shall listen on `WORKER_UI_HOST`:`WORKER_UI_PORT` (defaults `127.0.0.1:3100`) serving the monitoring UI, and shall not listen when the port is `0`.
- AC2: If the UI port configuration is invalid or the bind fails, then the system shall log the error, serve no UI, and continue the worker poll/claim/run loop unaffected.
- AC3: If `WORKER_UI_HOST` is non-loopback and `WORKER_UI_TOKEN` is unset, then the system shall refuse to listen and log the refusal, while the worker daemon continues running.
- AC4: Where `WORKER_UI_TOKEN` is set, the system shall require it as a Bearer token for every UI API request (responding `401` otherwise), and the UI shall prompt for the token once, keep it in `sessionStorage`, and send it on subsequent requests.
- AC5: The worker UI shall expose no mutating capability — no dispatch, cancel, approve/deny, restart, or configuration-write endpoint or control — in any view.
- AC6: The worker UI shall use the 00010 design system (shared neutral tokens, sidebar shell with Overview/Jobs/History/Schedules/Config navigation, dense 13px system-ui typography, status chips) and shall not use gradients, glassmorphism, decorative shadows, emoji chrome, external fonts, or radii above 8px.
- AC7: The Overview view shall show the worker name and id, orchestrator URL, connection and awaiting-approval state, capabilities, slot occupancy, uptime, and last poll and heartbeat timestamps from the daemon snapshot.
- AC8: The Jobs view shall list each currently running job with task title and id, agent type, start time and elapsed duration, and shall show a muted empty state when no job is running.
- AC9: When a job reaches a terminal outcome (succeeded, failed, or cancelled, including git-preparation failure), the daemon shall append a journal record for that job (best-effort) containing the prompt as sent, task/project/agent identifiers, status, exit code, result summary, `filesChanged`, delivery branch and pushed flag, log tail, and start/finish timestamps, with retention capped so only the most recent records survive.
- AC10: The History view shall list journal records newest-first with status, agent type, finish time, and duration, and the Job detail view shall show the selected record's full prompt, result summary, exit code, `filesChanged`, delivery, log tail, and timestamps, responding `404` for an unknown run id.
- AC11: The Schedules view shall show the configured poll interval, heartbeat interval, and slot capacity, the last poll and heartbeat times, and recent per-job durations from the journal.
- AC12: The Config view shall show the effective worker configuration (orchestrator URL, data dir, intervals, slots, capabilities, UI host/port) with the worker key masked or shown unset and the UI token never displayed.
- AC13: The system shall never fail, delay, or alter a job because of UI or journal behaviour — journal write errors shall be logged and swallowed, and UI reads shall not block the daemon loop.
- AC14: The delivered change shall include committed tests (using injected snapshot/journal/static-dir options and a stub daemon) covering enable/disable, invalid config, bind-failure resilience, non-loopback refusal, token gating, journal append/cap/corrupt-line tolerance, history/detail APIs, and secret redaction, with the pre-existing suite passing and `PRODUCT.PRD.md`, `README.md`, and `AGENTS.md` updated per `AGENTS.md` §9.

## Notes

- New env (`src/worker/config.ts`, semantics to land in `AGENTS.md` §6): `WORKER_UI_HOST` default `127.0.0.1`; `WORKER_UI_PORT` default `3100`, `0` disables, non-integer/out-of-range (`<0` or `>65535`) is invalid → AC2 path; `WORKER_UI_TOKEN` optional (trimmed, blank = unset). Env-only configuration, consistent with every other worker setting (`.sdw/config.json` is workspace tooling config, not runtime config — no new config-file loader). Loopback = `127.0.0.1`, `::1`, or `localhost`.
- Local API (node:http stdlib only, JSON): `GET /api/status` → daemon snapshot; `GET /api/jobs` → live jobs; `GET /api/history?limit=` → journal newest-first (default 50, max 200); `GET /api/history/:runId` → one record or `404`; `GET /api/config` → redacted effective config; `GET /health` → `{status:"ok", ui:"worker"}`, no auth (liveness only, no data). Static: `GET /` shell, `/app.js`, `/styles.css` (served from the shared `web/styles.css` so 00010 tokens are the single source once landed; the worker UI ships `web-worker/index.html` + `web-worker/app.js` following 00010's token values verbatim if it lands first). Hash routes: `#/` overview, `#/jobs`, `#/history`, `#/history/:runId`, `#/schedules`, `#/config`. The UI polls APIs every 5s while visible (run-view fallback pattern from 00003); no WS server in v1.
- Daemon snapshot (`WorkerDaemon.status()`): `{workerId, workerName, orchestratorUrl, connected (WS), awaitingApproval, capabilities, slotsTotal/Busy/Available, pollIntervalMs, heartbeatIntervalMs, startedAt, uptimeMs, lastPollAt, lastHeartbeatAt, activeJobs:[{dispatchId, runId, taskId, title, agentType, startedAt}]}`. Requires small loop additions: `startedAt` per `ActiveJobEntry` at launch, `lastPollAt` on each tick poll attempt, `lastHeartbeatAt` on successful `syncSlots`/heartbeat, `awaitingApproval` from the 401/403 poll path.
- Journal (`src/worker/journal.ts`): append-only JSONL at `{WORKER_DATA_DIR}/job-history.jsonl` (mode `0600`); one `appendJobRecord` call per terminal path in `executeJob` (success, runner error, cancelled, heartbeat-kill, git-preparation failure) via a single helper so no outcome skips the journal. Record: `{runId, dispatchId, taskId, taskTitle, projectId, projectName, agentType, status, exitCode, summary, filesChanged, prompt, logTail, delivery:{branch, pushed}, startedAt, finishedAt, durationMs, error?}`. Caps: `prompt` ≤ 256k chars (runner tail convention), `logTail` = last 4000 chars of streamed output accumulated per job, retention = last 200 records (rewrite via temp-file + rename when exceeded). Reads skip corrupt lines; missing file reads as empty history.
- UI server (`src/worker/ui-server.ts`): options `{getSnapshot, journal, staticDir, stylesPath, token, host, port}` injected like the orchestrator server's factory options, so tests run it on ephemeral ports with stub snapshot/journal. Lifecycle in `src/worker/index.ts`: start after daemon identity/capabilities resolve, stop with the daemon on SIGINT/SIGTERM; log events `worker_ui_listening {host, port}`, `worker_ui_disabled`, `worker_ui_config_invalid`, `worker_ui_listen_failed`, `journal_append_failed`. Static file resolution relative to the package root (`dist/worker/` → `../../web-worker`, `../../web/styles.css`).
- Coordination with sibling spec 00010: token values, sidebar shell, status-chip semantics, and the anti-slop ban list come from 00010 verbatim; whichever lands second reuses the other's `styles.css` instead of duplicating values. 00010's preservation clause (routes/APIs frozen) covers the orchestrator UI only and is not violated by this separate worker-hosted surface.
- Sibling specs: 00002 owns the worker loop this instruments; 00003/00010 own the design language; 00005 owns the adapter registry whose `agentType` values populate job/history views unchanged.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Control actions from the worker UI (dispatch, cancel, approve, restart, config edits) | Read-only monitoring only; control stays on the authenticated orchestrator |
| New orchestrator read APIs or history-from-server | Local journal is the worker UI's source; orchestrator remains system of record for its own views |
| Cron/recurring job scheduling | No scheduler exists in v0.0.1; Schedules view monitors poll/heartbeat cadence and durations only |
| Fleet/multi-worker aggregation UI | Each worker UI monitors its own host; a fleet view would be an orchestrator-side feature |
| Live log streaming in the worker UI | History carries a bounded log tail; live WS tail already exists on the orchestrator run view |
| User accounts/roles for the worker UI | Single shared token or loopback trust matches the homelab single-maintainer model |
| Serving the worker UI through the orchestrator (reverse proxy) | The point is a worker-local surface on its own port, reachable even when only the worker host is browsed |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Data source | Local journal (`job-history.jsonl`) + in-memory daemon snapshot; no new orchestrator endpoints | Prompts/results are truthfully captured where they occur; zero backend coupling | Yes |
| Exposure & auth | Loopback default (`127.0.0.1:3100`), optional `WORKER_UI_TOKEN` Bearer gate, non-loopback without token refuses to listen | Local browsing convenience without LAN-wide prompt leakage | Yes |
| "Schedules" meaning | Cadence & timing view (poll/heartbeat intervals, last-seen times, per-job durations); no cron feature | Monitors the scheduling that exists; real scheduling is separate backend scope | Yes |
| Configuration mechanism | Env only (`WORKER_UI_HOST`/`_PORT`/`_TOKEN`), documented in `worker.env.example`; `0` port disables | Consistent with all existing worker runtime config; no new config-file loader | No |
| Default state | Enabled on loopback by default (port 3100), disable with `WORKER_UI_PORT=0` | Discoverable on the agent box, harmless when unpublished; UI failure never blocks the daemon | No |
| Retention | Last 200 journal records; prompt ≤256k chars, log tail ≤4000 chars per record | Bounded local history; full logs remain on the orchestrator | No |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter, section hierarchy, and EARS acceptance criteria valid | Run `validate_spec.cjs --mode=authoring` on this file (exit 0, PASS) |
| Gap evidence | Each AC traces to a verified absence (no worker listener, no local prompt/result retention, headless observability) recorded in Description | Code inspection of `src/worker/` in the current tree |
| Maintainer approval | Grilled defaults above confirmed or amended; spec moved to `ready-to-implement` by maintainer only | `sdw_spec.cjs status <slug> ready-to-implement` by maintainer |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Startup logs: `worker_ui_listening {host, port}` on success; `worker_ui_disabled` when port is `0`; `worker_ui_config_invalid` / `worker_ui_listen_failed` errors with the daemon log continuing (`worker_loop_started` still emitted).
- `GET /health` on the UI port returns `{status:"ok", ui:"worker"}`; journal file appears under `WORKER_DATA_DIR` after the first finished job; `journal_append_failed` warnings never coincide with a failed job caused by the journal.
- Overview shows live `lastPollAt` advancing every poll interval and `awaitingApproval` flipping off after key approval, matching `journalctl` on the worker host.

### Negative & Failing Test Scenarios

- Port already bound by another process → `worker_ui_listen_failed` logged, worker still claims and executes a dispatched job to completion.
- `WORKER_UI_HOST=0.0.0.0` without token → no listener on any port; with token → API returns `401` without/with wrong Bearer, `200` with correct token; static shell prompts for the token.
- Journal contains a truncated/corrupt middle line → history endpoint still returns the valid records; retention trim keeps exactly the newest 200 after the 201st append.
- Job cancelled mid-run and git-preparation-failure job both appear in history with their terminal status (no outcome path skips the journal).
- Config endpoint never contains the full `WORKER_KEY` or `WORKER_UI_TOKEN` values (asserted by string search over responses).
