# Specification Index

Central repository index tracking specification lifecycle states, metadata, and validation health.

## Status Definitions

- `pending`: Specification is authored and awaiting execution or currently in progress.
- `completed`: Implementation, verification, and pull request preparation are complete.
- `archived`: Specification lifecycle is finished and retired from active development.

## Specifications

| Prefix | Slug | Title | Status | Priority | Source | Spec Date | Validation | Archival Date |
|---|---|---|---|---|---|---|---|---|
| 00001 | 00001-orchestrator-core-api-v0-0-1-node-js-typ | Orchestrator core API v0.0.1: Node.js TypeScript REST /api/v1 plus WebSocket /ws, SQLite schema Project Task Dispatch Run Worker, login session for web plus bearer token for workers, single-flight claim reject second claim, WS events run:status run:log worker:heartbeat dispatch:created | completed | medium | local | 2026-12-09 | PASS | - |
| 00002 | 00002-worker-pull-agent-v0-0-1-poll-get-dispat | Worker pull agent v0.0.1: poll GET dispatches next every 5s, claim, run generic opencode command template, heartbeat 15s, stream logs via WS run:log, finish with evidence summary filesChanged exitCode, systemd unit | completed | medium | local | 2026-12-09 | PASS | - |
| 00003 | 00003-web-dashboard-v0-0-1-projects-list-creat | Web dashboard v0.0.1: projects list create, backlog CRUD with spec markdown preview, dispatch button, run view with live WS log tail and evidence summary and retry | completed | medium | local | 2026-12-09 | PASS | - |
| 00004 | 00004-parallel-coordination-and-systemd-deploy | Parallel coordination and systemd deploy v0.0.1: multiple workers concurrent runs, single-flight per run reject double claim, systemd units orchestrator and worker, SQLite persistence across restart, E2E verify build test dispatch claim logs finish | completed | medium | local | 2026-12-09 | PASS | - |
| 00005 | 00005-handoffs-follow-ups-and-agent-adapters-v | Handoffs, follow-ups and agent adapters v0.0.1: structured handoff, linked follow-up tasks, orchestrator coordinator agent, configurable AgentRunner adapters opencode agy cursor custom | completed | medium | local | 2026-12-09 | PASS | - |
| 00006 | 00006-adopt-sdw-v0-6-0-configuration-and-revie | Adopt SDW v0.6.0 configuration and review-loop features. Add a sdw-config check CI step with GH_TOKEN so canonical model, schema, sandbox, and SCM checks run on every pull request. Refresh .sdw/config.schema.json from the v0.6.0 reference and remove the retired retro.candidateMode, retro.candidateModel, and retro.candidateEffort keys from .sdw/config.json. Enable automatic retrospectives with retro.enabled true and retro.followUp record. Document that defect specifications use sdw-spec new --type bugfix and imported tracker issues use sdw-spec import with provider coordinates so the pull request closes the source issue. Update AGENTS.md and README.md for the CI and configuration changes in the same delivery. | completed | medium | local | 2026-12-10 | PASS | - |
