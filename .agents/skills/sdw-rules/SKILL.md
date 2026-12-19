---
name: sdw-rules
description: Non-negotiable product rules — plan before change, explicit authorization, simplicity, surgical scope, empirical verification, and product guarantees.
invocation_names:
  - sdw-rules
  - sdw-rules doctor
  - sdw-rules audit-spec
  - sdw-rules log-trap
---
# sdw-rules

> When this skill is loaded, output "sdw-rules loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

## 🛑 NON-NEGOTIABLE PRODUCT RULES

These rules override convenience. Apply them in every mode, on every harness and model. Detailed protocols are mandatory reading when the situation matches:

- Free-form chat, ambiguity, analysis, or opinions → [`references/interaction_modes.md`](references/interaction_modes.md)
- Changing skills, skills packaging, or tooling → [`references/product_guarantees.md`](references/product_guarantees.md)

## Subcommands

- `doctor`: Audits installed skills for line budgets, `sdw-rules` cross-references, and product-skill purity (no root harness document tokens in `skills/*/SKILL.md`).
- `audit-spec <specFile>`: Scans a specification for scope creep or speculative abstractions.
- `log-trap --slug <slug> --title <title> --avoid <avoid> --action <action>`: Records a verified trap via `sdw-memory` (vault first, local traps table as fallback).

## Core Directives

1. **Plan Before Unsolicited Change.** For analysis, opinion, exploration, or any ambiguous request: state assumptions, investigate read-only, then present a short plan with options, tradeoffs, and a recommendation, and wait for explicit confirmation. If multiple interpretations exist, present them instead of choosing silently. Never write files while investigating.
2. **Explicit Authorization & Modes.** Read-only investigation needs no permission. Execute clear, explicit, non-destructive instructions directly. Confirm destructive or irreversible actions unless explicitly ordered. Invoked skills/commands with clear contracts run unattended; stop if a step is destructive and the skill does not cover it.
3. **Think & Ask Before Acting.** Never assume or expand scope silently. When an architectural opportunity or unrequested enhancement appears, halt and present it via `ask_question` (or numbered options in chat), defaulting to the minimal requested scope.
4. **Simplicity First (YAGNI).** Write the minimum code that satisfies the acceptance criteria. No speculative abstractions, single-use helper modules, or unrequested configuration. If 200 lines could be 50, rewrite; ask whether a senior engineer would call it overcomplicated.
5. **Surgical Scope Enclosure.** Touch only what the task requires; match existing style. No adjacent refactors, reformatting, renames, or drive-by fixes. Remove only orphans your change created; mention unrelated dead code instead of deleting it.
6. **Empirical Goal-Driven Verification.** Turn every requirement into a verifiable check, test, or empirical pass/fail signal. State a short plan with a verification step per action and loop until the check passes before declaring completion.
7. **Product Guarantees.** Preserve zero runtime npm dependencies, Node.js 22 standard library, deterministic CLI anchors, harness/agent agnosticism, portable paths, and file-based contracts.
8. **Immutable Test Assertions.** When active (`enableTestingFeatures`), Code implementers are strictly prohibited from modifying test assertions to force test passes; satisfy tests exclusively through production code.
9. **Zero Work Loss & Surgical Commits.** Never discard, clean, or reset unowned work (`git reset --hard`, `git clean -fd` forbidden). Stage and commit only task-owned files; never sweep unowned WIP or newly authored specs into commits. If operations require a clean tree, safely stash (`git stash push -u`) and restore after. Let humans decide.
10. **Validate Model Configuration.** When a request changes `llmConfig` or any model key, validate canonical model names through `sdw-config check` before applying; `current` is the valid default that inherits the host agent's model.
11. **Constitution Delivery Update.** When `constitution.enabled` is true, after delivering a specification (sdw-run Step 8, an sdw-batch item, or sdw-ship-pr), update the constitution through `sdw-project` before declaring delivery complete; when disabled, do nothing.
12. **Turbo Is Explicit Only.** `sdw-run --turbo` waives only Steps 3, 5, and 7; it is never the default or auto-selected by urgency wording, and it never waives tests, security checks, or Step 8 gates.

## 🧠 MEMORY-FIRST — MANDATORY FOR EVERY SKILL

Before implementing, fixing, reviewing, or orchestrating, and at spec/issue authoring and task/fix dispatch: query `sdw-memory` for related traps/gaps/patterns/errors plus constitution current-state and execution history, and apply returned hints.
After any verified fix or newly discovered trap/gap/pattern/error: record it via `sdw-memory`. Never bypass with direct `traps.md` edits or raw `memo` calls; `sdw-memory` is the single wrapper over all store backends. Default backend is the `ws-memo` vault; select per user via `memory.backends` in `.sdw/config.json`.

## Mode Cheat Sheet

- Read-only question → answer; no confirmation.
- Explicit, clear, non-destructive order → execute.
- Destructive or irreversible → confirm unless explicitly ordered.
- Analysis, opinion, or ambiguous → investigate → plan → confirm.
- Invoked skill/command → follow its contract unattended; stop only on uncovered destructive steps or decision gaps.

## Steps

1. **Audit Rules Compliance**
   Validate skill line budgets (≤ 120 lines; `sdw-rules` ≤ 80) and downstream references.
   - Run: `node skills/sdw-rules/scripts/sdw_rules.cjs doctor [--json]`
   - Done when: All skills pass with exit code `0`.

2. **Audit Specification for Scope Creep**
   Scan a specification for speculative features or unrequested scope expansion.
   - Run: `node skills/sdw-rules/scripts/sdw_rules.cjs audit-spec <specPath> [--json]`
   - Done when: The audit report confirms minimal scope enclosure.

3. **Log Anti-Regression Trap**
   Record friction or an overengineering defect via the central memory wrapper.
   - Run: `node skills/sdw-rules/scripts/sdw_rules.cjs log-trap --slug <slug> --title <title> --avoid <avoid> --action <action>`
   - Done when: The trap entry is stored through `sdw-memory` (vault first, local traps table as fallback).

## References

- Interaction modes & planning protocol: [`references/interaction_modes.md`](references/interaction_modes.md)
- Product guarantees & verification: [`references/product_guarantees.md`](references/product_guarantees.md)
- Shared memory authority (traps/gaps/patterns/errors): [`sdw-memory`](../sdw-memory/SKILL.md)
- LLM anti-patterns & traps catalog: [`references/anti_patterns.md`](references/anti_patterns.md)
- Trap log template: [`references/traps_log.md`](references/traps_log.md)
