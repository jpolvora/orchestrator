# Review Policy: orchestrator (homelab spec-driven coordination service)

Report only findings that change behavior. Maximum 6 findings per review.

`orchestrator` is a small, production-critical homelab service: a single Node.js +
TypeScript package runs in `role: orchestrator` (REST `/api/v1`, WS `/ws`, SQLite)
or `role: worker` (pull/poll, claim, `AgentRunner`, WS logs, finish with evidence).
The orchestrator owns specs + dispatches + runs (spec → implement → ship). Workers
are agents: they dispatch the real agent task locally via `AgentRunner`
(`OpencodeRunner` now, `AgyRunner` later) and carry SDW skills for consistent
principles. A silent failure here loses dispatches, double-runs work, or exposes a
LAN service, so the review focuses on dispatch correctness, pairing auth, and the
worker protocol.

## Report only if ONE of these is true

1. **Runtime defect:** wrong behavior, crash, unhandled `null`/`undefined`, broken
   path resolution, race condition, or a state machine that reports success when the
   work failed. Applies to dispatch queueing (`POST /tasks/:id/dispatch`), single-flight
   claim (`POST /dispatches/:id/claim` 409 handling), worker poll loop, `AgentRunner`
   execution, heartbeat/timeout, WS `run:log` streaming, evidence validation, and run
   state transitions.
2. **Contract violation:** the diff contradicts `PRODUCT.PRD.md`, `AGENTS.md`, or an
   approved `.sdw/specs/*.md`. Concrete examples: orchestrator runs agents itself
   instead of assigning workers; worker holds dispatch state; `agentType` selection
   bypassed; spec → implement → ship ownership inverted; role config ignored.
3. **Pairing/auth regression:** subscription without pending state, approval without
   one-time key issuance, key stored in plaintext instead of hash-only, denied worker
   still able to poll/claim (not 403), static shared token reintroduced, or an
   unauthenticated route that mutates projects, tasks, dispatches, or worker approvals.
4. **Secret exposure:** a credential, token, API key, private key, issued worker key,
   committed `.env`, or a committed `*.db`/`*.sqlite` database is added.
5. **Data loss:** a destructive SQLite/filesystem operation (`DELETE`, `DROP`,
   `fs.rm`/`unlink` on data dirs) executed without an explicit guard or confirmation,
   or a restart that drops queued/running dispatch state.
6. **Unrequested dependency or harness coupling:** a new runtime dependency that the
   diff does not justify, or code that only works under one agent harness/vendor API
   instead of the `AgentRunner` abstraction.
7. **Unrequested version control mutation:** `git commit` or `git push` performed by
   automation outside an authorized workflow.
8. **Missing SDW consistency:** new worker/agent execution path without SDW skills
   (`sdw-rules` reference) or a dispatch prompt without `skillsRoot`, breaking
   identical principles across opencode/agy runners.

## Do not report

- Documentation wording, typos, comment phrasing, template consistency, or README/AGENTS
  drift that does not correspond to a shipped change in this diff.
- Style, naming, dead code, or "could also be hardened" speculation.
- The same defect at other locations: collect every `file:line` into ONE thread.
- Code that is already correct at the reviewed head, or a finding already resolved in
  this PR.
- Missing tests.
- The documented placeholder tokens (`$HOST`, `$URL`, `$PORT`) used as defaults or examples.

## Thread shape

- One thread per defect class, anchored at the first occurrence.
- Never populate `relatedOccurrences` (each entry is published as its own thread).
  List every other affected location inside the comment body instead.
- Body, in this order: one-line defect -> `Evidence:` the concrete failing scenario
  with `file:line` -> `Fix:` the minimal diff -> `Other locations:` the remaining
  `file:line` anchors, or `none`.
- No analysis section, no score rationale, no restating the file contents.
