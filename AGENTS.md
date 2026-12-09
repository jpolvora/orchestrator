# AGENTS.md — Orchestrator

> Homelab orchestrator (v0.0.1): Node+TS core (REST+WS, SQLite, systemd) + pull workers (`opencode` template) + minimal web UI. MCP/TUI deferred.

## 1. Current phase

Draft spec phase. Source of truth order:

1. `DRAFT-SPEC.MD` — raw idea (frozen).
2. `PRODUCT.PRD.md` — grilled product requirements (authoritative for scope).
3. `.sdw/specs/*.md` — small implementable specs sliced from PRD (via `sdw-spec`).

Do not implement from `DRAFT-SPEC.MD` directly. Implement only from `.sdw/specs/` with explicit maintainer order.

## 2. Mandatory skills (autoload every session)

- `sdw-router` — entrypoint: `node .agents/skills/sdw-router/scripts/sdw_router.cjs route "<prompt>"` / `scan`.
- `sdw-rules` — plan before change, explicit auth, YAGNI, surgical scope, empirical verification.
- `sdw-spec` — spec lifecycle: `new`, `validate`, `status`, `sync`, `list`.
- `sdw-config` — workspace: `init`, `check`, `parse`.
- `sdw-doctor` — health: `check`.

Local installs take priority over global (`~/.agents/skills`). Verify with `sdw-router scan`.

## 3. Core commands

```bash
# health
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
node .agents/skills/sdw-router/scripts/sdw_router.cjs scan
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check

# specs
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs list
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs new "<requirements>" --type feature
node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/<spec>.md
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs status <slug> awaiting-approval
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs sync

# future implementation (explicit order only)
# node .agents/skills/sdw-run/scripts/sdw_run.cjs run .sdw/specs/<spec>.md --dry-run
```

## 4. Workflow

1. Grill in rounds (scope → behaviour → evidence), record in `Assumptions & Open Questions`.
2. Update `PRODUCT.PRD.md` first for scope changes.
3. Slice one feature per spec (<15 ACs, EARS format). Cross-reference siblings in `Notes`.
4. `sdw-spec validate` must PASS before `awaiting-approval`. Only maintainer moves to `ready-to-implement`.
5. No code without explicit `implement <spec>` order (per `sdw-rules`).

## 5. Repo conventions (v0.0.1)

- `orchestrator/` Node+TS, `worker/` same repo, `web/` Vite+TS, SQLite, REST `/api/v1/*` + WS `/ws`.
- Workers pull/poll (5s), single-flight per run, bearer token; web login session.
- Surgical diffs, portable relative paths, no secrets in repo, `npm test` before done.

## 6. Install reference

Skills from `github.com/jpolvora/spec-driven-workflow` via `npx skills`:

```bash
npx skills add jpolvora/spec-driven-workflow --all -y
node .agents/skills/sdw-config/scripts/sdw_config.cjs init
```
