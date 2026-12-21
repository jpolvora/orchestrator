---
name: sdw-router
description: Always-autoloaded router that dispatches user prompts and intents across all SDW skills.
invocation_names:
  - sdw-router
  - sdw-router scan
  - sdw-router route
  - sdw-router doctor
  - router
---
# sdw-router

> When this skill is loaded, output "sdw-router loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Always-autoloaded entrypoint and traffic controller routing agent tasks across all available Spec-Driven Workflow (SDW) skills.

## Subcommands

- `scan`: Discovers all installed SDW skills across canonical, consumer, and global (`$HOME/.agents/skills`) locations.
- `route <prompt>`: Evaluates prompt intent, checks explicit invocations, and routes to the target skill.
- `doctor`: Validates router health, skill directory integrity, and reports missing or broken skill paths.

## Routing Matrix

| Intent / Keywords | Routed Skill | Description |
|---|---|---|
| Project configuration, environment check, `.sdw/config.json`, dry-run | `sdw-config` | Workspace initialization and settings management |
| Spec authoring, bugfix specs, grilling, EARS formatting, PRD index, validation, sync, archiving | `sdw-spec` | Specification lifecycle, bugfix/feature authoring, and quality gates |
| Installation health, missing skill, hybrid/global install check, workspace doctor | `sdw-doctor` | Read-only installation and workspace audit |
| Spec implementation, orchestration, DAG tasks, scoring, review, PR | `sdw-run` | End-to-end implementation and delivery pipeline for one specification |
| Explicit turbo wording (`--turbo`, turbo run, short path) | `sdw-run` | Same pipeline on the explicit turbo short path (Steps 3, 5, 7 skipped); urgency wording alone never selects turbo |
| Multiple specifications, spec queue, batch, sequential delivery | `sdw-batch` | Loops a specification list through single `sdw-run` runs |
| Behavioral rules, simplicity, YAGNI, anti-overengineering, trap log | `sdw-rules` | Shared engineering principles, simplicity, and traps |
| Product constitution, current-state document, project rollup, constitution check, experimental reverse-specs | `sdw-project` | Optional auto-maintained current-state rollup: update, bootstrap, drift check, and experimental bundle-only reverse-specs generation |
| Project creation, new project, create a new project | `sdw-project` | Guided new-project init: `sdw-project init` scaffolds the skeleton from a one-line idea (init subcommand) |
| Secret scanning, credentials leak check, pre-commit leak gate | `sdw-security-checks` | Pre-commit secrets and credentials leak scanner |
| Deep working-tree code review, review fix planning, code-review | `sdw-code-review` | Standalone review, executable fix plans, and `sdw-run` Step 7 delegation |
| Unrecognized or general coding / conversation | *(Pass-through)* | Allows standard agent execution without intercepting |

**Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) — planning, authorization, and scope — before routing or dispatching anything.

## SCM Routing Contract

- **Inactive (no active sdw-run or sdw-batch):** routing is unchanged. Spec wording routes to the local sdw-spec specification path; issue wording keeps the shared two-layer issue body format when it reaches SCM, and the router applies no active-run default, creates no remote issue, and starts no login.
- **Active sdw-run or sdw-batch with SCM configured and authenticated:** new spec/issue authoring defaults to the remote SCM issue with the two-layer issue body; the route reports the issue URL and writes no local specification, registry row, or branch change (git status stays byte-identical).
- **Active sdw-run or sdw-batch with SCM unavailable:** when the provider is unconfigured/disabled (`none`), unsupported, CLI-missing, or unauthenticated, authoring falls back to a local sdw-spec specification and carries a one-line `notice` naming the reason (for example `SCM provider is disabled (none); falling back to local sdw-spec.`). Capability probing is non-interactive: no login flow starts mid-run.
- **Remote create failure with available SCM:** surfaces the provider error and writes no local specification; fallback applies only to the unavailable-SCM cases above.

## Steps

1. **Scan Available Skills**
   Discover skills installed under `{projectRoot}/skills/` (canonical), `{projectRoot}/.agents/skills/` (consumer), and `$HOME/.agents/skills/` (global/hybrid).
   - Run: `node skills/sdw-router/scripts/sdw_router.cjs scan [--json]`
   - Done when: Discovered skills list is returned with presence and readability status.

2. **Evaluate Prompt Intent & Resolve Target Skill**
   Analyze user input against explicit invocations (`/sdw-*`, `@sdw-*`), keyword intents, and tied-confidence ambiguity.
   - Run: `node skills/sdw-router/scripts/sdw_router.cjs route "<prompt>" [--json]`
   - If prompt asks to create a spec for a bug or defect: routes to `sdw-spec` with `type: bugfix`.
   - If explicit invocation: Direct execution honored immediately.
   - If tied confidence: Query user via `ask_question` with candidate options and recommended default.
   - If target skill directory missing on disk: Report actionable error naming the missing directory.
   - If no recognized skill intent: Pass through cleanly without hijacking.
   - Done when: Target skill is determined or pass-through signal is returned.

3. **Dispatch Target Skill**
   Load and invoke the selected skill (`sdw-config`, `sdw-spec`, `sdw-run`, or `sdw-code-review`) with the user's intent.
   - Done when: Target skill execution is initiated.

## References

- Detailed intent dispatch table and ambiguity handling: [`references/routing_table.md`](references/routing_table.md)
- Consumer autoload configuration (wiring the router into a repository's agent instructions): [`references/consumer_agents_setup.md`](references/consumer_agents_setup.md)
