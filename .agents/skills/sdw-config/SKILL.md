---
name: sdw-config
description: Manage .sdw project configuration and directory structure. Trigger when initializing .sdw in a project, verifying .sdw structure, or parsing .sdw/config.json.
invocation_names:
  - sdw-config
  - sdw-config init
  - sdw-config sync
  - sdw-config check
  - sdw-config parse
  - sdw-config autoload-plan
  - sdw-config autoload-apply
---
# sdw-config

> When this skill is loaded, output "sdw-config loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Manages `.sdw/` workspace configuration and directory structure for consumer projects.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before changing configuration or files.

## Subcommands

- `init`: Scaffolds `.sdw/`, `.sdw/specs/`, `config.json`, and `directory-structure.md`. Never creates or modifies a harness instruction file; prints the optional autoload hint only when no candidate already references `sdw-router`.
- `sync`: Adds every absent schema-defaulted key to `config.json` without overwriting existing values.
- `check`: Verifies `.sdw/` existence, JSON validity, required keys, directory conformance, and canonical model names.
- `parse`: Resolves path tokens (such as `{projectRoot}`) in `config.json` and outputs effective configuration.
- `autoload-plan`: Read-only scan of candidate harness instruction files; reports the resolved skills root and mode, the topology-rendered snippet, and per-candidate existence plus `alreadyConfigured` state. Writes nothing.
- `autoload-apply`: Gated writer for a confirmed clean file; inserts the marker block after the first H1 (or at top), creates a missing file minimally, or replaces only the marker block body on rerun, and prints file, action (`created` | `inserted` | `updated`), and snippet paths used.

The active skills directory is resolved from `--skills-root`, then `SDW_SKILLS_ROOT`, then `config.json` `skillsRoot`, then auto-detection (canonical, consumer, global `$HOME/.agents/skills`), and reported as `skillsRoot` + `skillsMode` in `check`/`parse` JSON output.

## Model Catalog Validation

`check` validates every configured model ID against a canonical catalog, resolved in this order:

1. `--models <path>`: a text file with one model ID per line; blank lines and `#` comments are ignored.
2. `availableModels`: an array of model ID strings in `.sdw/config.json`.
3. `opencode models`: the host command, read once and matched exactly.
4. No catalog: an absent automatic catalog (no `--models`, no `availableModels`, missing or empty host command) skips the check with a warning and an unchanged exit code. An explicitly passed `--models` file that is missing or unreadable fails the check.

`current` is the default for every `llmConfig` role: it inherits the host agent's model and is never looked up in the catalog.

## Autoload Placement (Optional Session-Start Routing)

`init` stays free of instruction-file writes. To route skills at session start, run the read-only plan, then the placement conversation:

- Run `node skills/sdw-config/scripts/sdw_config.cjs autoload-plan --root <path> [--json]`; it writes nothing and reports per candidate: path, exists, `alreadyConfigured` (`marker` | `semantic` | `none`), and matching line numbers, plus the duplicate-across-files warning.
- If any candidate reports `marker` or `semantic`, report that file as already configured in `<path>` and propose no second block; when duplicates span files, name one primary file and note the others as manual mirrors.
- Otherwise present ranked placement options with evidence-based reasons (an existing file beats a to-be-created one, root beats nested, current-harness evidence such as `.claude/` config or a `.cursor/` rules directory beats generic candidates), state one recommendation with its reasons, and offer `apply-here`, `apply-elsewhere`, or `skip`.
- Write nothing before explicit user confirmation of the exact file and position; confirmation covers that file and position only, and a changed mind re-runs placement. Recommended position for a clean file is after the first H1/intro, not appended at EOF.
- After confirmation of a clean file only, run `node skills/sdw-config/scripts/sdw_config.cjs autoload-apply --file <projectRelativePath> --root <path>`; a rerun replaces only the marker block body and stays byte-identical.
- On skip or decline, exit without writes and name the manual fallback in one line: `consumer_agents_setup.md`.
- Case notes: conflicting root instruction files recommend the current-harness match and note the other as a manual mirror; with no candidate present, suggest the root instructions file (or the user-named harness file); `--root` governs monorepo targets.
- After an approved apply, verify by re-running `autoload-plan`, running `sdw-router doctor`, and one `route` probe; print all three results and report incomplete results as unverified, not success.

## Configuration Defaults

`.sdw/config.schema.json` is the only source of configuration defaults. `init` writes every schema-defaulted property recursively; `sync` adds absent defaulted keys and preserves every present value; `check` warns about absent defaulted keys and never writes the file.

## Steps

1. **Identify Subcommand and Target Root**
   Determine the target consumer project root (`--root <path>`, default: current working directory) and the required operation:
   - To scaffold a project: select `init`.
   - To add absent schema-defaulted keys without overwriting values: select `sync`.
   - To audit or validate configuration integrity: select `check`.
   - To read effective resolved paths: select `parse`.
   - To plan optional session-start autoload placement without writing: select `autoload-plan`.
   - To apply a confirmed autoload placement to one clean file: select `autoload-apply`.
   - Done when: Target project root and subcommand are established.

2. **Execute Deterministic Tool Helper**
   Invoke `sdw_config.cjs` using an explicit `node` launcher:
   - For `init`:
     ```bash
     node skills/sdw-config/scripts/sdw_config.cjs init [--root <path>] [--force] [--json]
     ```
   - For `check`:
     ```bash
     node skills/sdw-config/scripts/sdw_config.cjs check [--root <path>] [--models <catalogFile>] [--json]
     ```
   - For `sync`:
     ```bash
     node skills/sdw-config/scripts/sdw_config.cjs sync [--root <path>] [--json]
     ```
   - For `parse`:
     ```bash
     node skills/sdw-config/scripts/sdw_config.cjs parse [--root <path>] [--key <keyName>] [--json]
     ```
   - For `autoload-plan`:
     ```bash
     node skills/sdw-config/scripts/sdw_config.cjs autoload-plan [--root <path>] [--json]
     ```
   - For `autoload-apply`:
     ```bash
     node skills/sdw-config/scripts/sdw_config.cjs autoload-apply --file <projectRelativePath> [--root <path>] [--json]
     ```
   - Done when: Helper exits with code 0 on success, or non-zero on failure with reported diagnostics.

3. **Handle Results and Remediation**
   Evaluate output:
   - On `init`: Confirm created paths (`.sdw/specs/`, `.sdw/config.json`, `.sdw/directory-structure.md`).
   - On `check` failure (exit 1): Present failed checks and report remediation (e.g., execute `init` if `.sdw/` is missing, or fix syntax error in `.sdw/config.json`).
   - On `parse`: Provide resolved paths to caller or downstream skills.
   - On `autoload-plan`: Run the Autoload Placement conversation above (already configured, or ranked options with one recommendation), write nothing before explicit confirmation of file and position, and after any approved apply print the three verification results with partial results reported as unverified.
   - On `autoload-apply`: Report the file, action, and snippet paths printed by the helper, then run the three post-apply verification results above.
   - Done when: Results are displayed and any required remediation step is communicated.

## Reference

- Schema specifications and path token definitions: [`references/config_spec.md`](references/config_spec.md)
- `llmConfig` migration note (before → after, strong/cheap recipes): [`references/llm_config_migration.md`](references/llm_config_migration.md)
