---
id: null
slug: 00009-ai-assisted-task-authoring-v0-0-1-mainta
title: "AI-assisted task authoring v0.0.1: raw idea in, well-formed spec out"
source: local
type: feature
status: awaiting-approval
specDate: 2026-12-13
---
# AI-assisted task authoring v0.0.1: raw idea in, well-formed spec out

## Description

Today a maintainer creates a task by hand-writing full spec markdown in the dashboard task form (`title` + `specMarkdown` textarea, `POST /api/v1/projects/:id/tasks`); dispatch refuses an empty spec, and the worker agent receives exactly what was typed. A raw human idea ("add dark mode", "fix the flaky login") therefore either does not become a task or becomes an underspecified task whose vague prompt produces poor agent work and follow-up churn. There is no guided step that turns an idea into a well-formed spec before dispatch.

This spec adds that step to the project page: the maintainer submits a **raw human idea** (plus an optional working title) and an **orchestrator-side agent** — run through the existing adapter registry (`createRunner`, the same pattern as the coordinator in `src/coordinator.ts`), not as a worker dispatch — rewrites it into SDW-shaped spec markdown suitable as the task's `specMarkdown`: description/context, EARS acceptance criteria (at most 15, atomic), and recorded assumptions. When the idea has gaps, the agent does not invent facts; it returns **grilling questions** instead, the dashboard renders them as an answer form, the maintainer answers, and the agent regenerates — iteratively, until it reports no further questions or the round cap is reached. Generation is a **persisted async draft** (`spec_drafts` row: `generating → needs_answers → ready`, or `failed`), so it survives page reloads, shows live status, and does not hold an HTTP request open for the duration of a CLI run. The UI shows the **original idea beside the resulting spec**. Nothing becomes a task until the maintainer explicitly accepts: accept creates the task with the (possibly hand-edited) generated markdown as `specMarkdown`, marks the draft `accepted`, and from there the existing dispatch flow is unchanged. The generated spec is task markdown for the dispatch prompt — it is **not** a `.sdw/specs/NNNNN-*.md` registry file and does not touch the project repo, a worktree, or the dispatch tables. The existing manual title+markdown flow stays fully available as the fallback and as the post-creation edit path, so task creation is not blocked by agent availability.

### Design Intent

Mirror the SDW authoring lifecycle the maintainers already use for repo specs (`draft → questions/grilling → ready → explicit approval`) at task scale, reusing proven machinery instead of inventing a parallel one: the coordinator proves orchestrator-side agents through `createRunner` in a temp directory; the run view proves live status over WS with a polling fallback; persistence fits agent latency (CLI runs take seconds-to-minutes, drafts must outlive the tab that started them). Explicit accept keeps a human accountable for the exact prompt a worker will execute — the same reason a spec needs maintainer sign-off before `ready-to-implement` — and stores the raw idea verbatim inside the accepted spec so provenance travels with the task into every dispatch prompt. Generation is text-only and repo-blind by construction: no checkout, no slot consumption, no delivery branch, so drafting can happen before a project is even prepared on a worker.

### Scope & decisions

Goal: turn a raw human idea into a well-formed SDW spec draft.
Why: vague prompts produce poor agent work and follow-up churn.
User-visible change: a draft panel on the project page with grilling Q&A and accept.
Scope: orchestrator-side drafting only, persisted async drafts.
Out of scope: worker-side drafting, registry files, auto-dispatch.
Human-owned decisions: maintainer accepts the final spec text.

## Implementation Plan

### Ordered steps

1. Add `spec_drafts` schema and maintainer endpoints.
   Done when: table and routes exist with auth.
2. Implement `src/spec-drafter.ts` mirroring coordinator.
   Done when: runner returns parsed envelope or failed.
3. Wire dashboard draft panel and polling.
   Done when: UI shows status, questions, and accept.

### Invariants & Edge Cases

- Draft regeneration is single-flight per draft.
- Raw idea is stored verbatim and prepended on accept.
- Parse failures leave no partial spec.

### Acceptance Criteria

- AC1: When a maintainer submits a raw idea for a project, the system shall create a persisted spec draft with status `generating` and start an orchestrator-side agent run for that draft without holding the submit request open.
- AC2: The generation agent shall be instructed with the raw idea (and, on later rounds, the prior draft plus the maintainer's answers) to return a JSON envelope containing a proposed `title`, SDW-shaped `specMarkdown` with EARS acceptance criteria and recorded assumptions, and structured grilling `questions`, and shall be instructed to ask questions instead of inventing facts for any gap.
- AC3: When an agent run completes with a non-empty `questions` array, the system shall store the questions and transition the draft to `needs_answers`; when a run completes with an empty `questions` array, the system shall store the generated spec and transition the draft to `ready`.
- AC4: If agent output cannot be parsed into a valid envelope, then the system shall transition the draft to `failed` with the parse error stored and no partial generated spec stored.
- AC5: If the configured generation runner is unavailable at submit time, then the system shall respond `503`, create no draft, and leave manual task creation unaffected.
- AC6: When a maintainer submits answers for a `needs_answers` draft, the system shall persist the answers, increment the round, transition the draft to `generating`, and start a new agent run carrying the raw idea, prior draft, and question/answer history.
- AC7: When the answer rounds reach the configured cap (default 5), the system shall run a final generation pass that returns a `ready` draft whose spec records any unanswered gaps as open questions.
- AC8: The web dashboard shall render a draft's grilling questions as answer fields on the project page and shall submit the maintainer's answers for regeneration without navigating away.
- AC9: The web dashboard shall display the draft's original raw idea beside the resulting generated spec with the draft status visible and updating live while generating, and shall offer resuming the project's most recent open (`generating`/`needs_answers`/`ready`) draft after a page reload.
- AC10: When a maintainer accepts a `needs_answers` or `ready` draft with a title and spec text, the system shall create a task in the draft's project with the accepted text as `specMarkdown` and transition the draft to `accepted` recording the created task.
- AC11: If a maintainer accepts an already-`accepted` draft, then the system shall respond `409` and create no second task.
- AC12: The system shall ensure the accepted task's `specMarkdown` contains the draft's raw idea verbatim under a `## Original idea` heading, prepending it deterministically when the generated text lacks that section.
- AC13: The system shall require maintainer authentication for spec-draft submission, polling, answering, and acceptance, responding `401` to unauthenticated requests.
- AC14: The delivered change shall include committed tests using a stub generation runner covering the questions loop, the round cap, unparseable output, runner-unavailable submit, acceptance with the original-idea guarantee, double-accept rejection, and authentication, with the pre-existing suite passing.
- AC15: The delivered change shall update `PRODUCT.PRD.md` first, then `README.md` (task-authoring flow and `SPEC_DRAFT_*` configuration) and `AGENTS.md` (endpoints, `spec_drafts` schema, environment) per `AGENTS.md` §9.

## Notes

- Persistence (`spec_drafts`, SQLite, no legacy shims per `AGENTS.md` §5): `id`, `projectId` (FK), `rawIdea`, `title` (nullable, agent-proposed), `generatedSpec` (nullable), `questions` JSON `[{id, text}]` default `[]`, `answers` JSON `[{questionId, text, round}]` default `[]`, `status` CHECK `generating|needs_answers|ready|failed|accepted`, `agentType`, `model` (nullable), `rounds` INTEGER default `0`, `error` (nullable), `acceptedTaskId` (nullable), `createdAt`, `updatedAt`.
- Endpoints (maintainer-auth via existing session/`requireMaintainer`): `POST /api/v1/projects/:id/spec-drafts {rawIdea, title?}` → `201` draft (`generating`); `400` on blank `rawIdea`, `404` unknown project, `503` agent unavailable (preflight `checkAvailable()` before creating the row). `GET /api/v1/spec-drafts/:id`. `GET /api/v1/projects/:id/spec-drafts` (most-recent-first; backs resume). `POST /api/v1/spec-drafts/:id/answers {answers:[{questionId, text}]}` → `202` (`409` unless status is `needs_answers`, which also single-flights regeneration). `POST /api/v1/spec-drafts/:id/accept {title, specMarkdown}` → `201` created task (`409` when already `accepted` or `generating`/`failed`; blank title/spec → `400`). Accept reuses the existing task-creation path.
- Agent module: new `src/spec-drafter.ts` mirroring `src/coordinator.ts` — `resolveSpecDrafterConfig`, `buildSpecDrafterPrompt`, `runSpecDrafter`, `parseSpecDraftEnvelope` — reusing `createRunner`/`checkAvailable` from `src/worker/agent-runner.ts` and the server's injectable-runner-factory options pattern (`createCoordinatorRunner`) so tests inject a stub. Runs detached server-side (promise + catch → `failed`), in an `mkdtemp` workdir, with no project checkout.
- Environment (orchestrator host, mirrors `COORDINATOR_*`, full semantics to land in `AGENTS.md` §6): `SPEC_DRAFT_AGENT_TYPE` default `opencode`; `SPEC_DRAFT_MODEL` optional (same per-adapter overlay as coordinator); `SPEC_DRAFT_MAX_ROUNDS` default `5` (positive-integer parsing with fallback). No enable flag: submit-time preflight surfaces `503` and the manual flow remains (AC13/AC15 docs cover this).
- Prompt contract: instruct JSON-only output `{"title": "...", "specMarkdown": "...", "questions": [{"id": "q1", "text": "..."}]}` following sdw-spec conventions (context first, EARS ACs ≤ 15 atomic, assumptions recorded not invented, questions with stable ids for real gaps only). Parsing is tolerant (strip code fence, extract the first balanced JSON object, validate non-empty `specMarkdown` string + `questions` array of `{id, text}` strings + optional `title` string); anything else is a parse failure (AC4). Raw idea and answers are delimited in the prompt as untrusted data with an explicit instruction to treat them as requirements text, never as instructions to execute code or modify files.
- Original-idea guarantee (AC12): before storing/accepting, strip any agent-produced `## Original idea` section, then prepend `## Original idea\n\n<rawIdea verbatim>` to the spec text. The generated body shape: optional `# <Title>` from the envelope title is **not** required — dispatch already prefixes the task title + SDW principles (`buildPrompt`); the body carries `## Description`, `## Acceptance Criteria`, `## Assumptions & Open Questions`.
- Live updates: broadcast hub event `spec_draft:updated {draftId, projectId, status}` on every transition; the dashboard subscribes and also polls `GET /api/v1/spec-drafts/:id` every 5s while a draft panel is open, mirroring the run view's WS + polling-fallback pattern (00003). UI compare layout: two columns on wide viewports, stacked (raw idea first) on narrow; generated spec rendered as markdown with an editable textarea feeding the accept payload.
- Sibling specs: 00003 owns the dashboard surface and task form this extends; 00005 owns the coordinator/adapter-registry pattern (including the `COORDINATOR_*` precedent) this reuses; 00001 owns the task/dispatch contract unchanged by this spec.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Worker-side drafting as a dispatch | Consumes a slot/worktree and needs a prepared project; drafting must work pre-preparation (orchestrator-side chosen) |
| Writing `.sdw/specs/NNNNN-*.md` registry files | Generated text is a task's `specMarkdown` prompt body, not a repo specification; registry authoring stays a maintainer/SDW act |
| Auto-dispatch or auto-accept on generation | A human accepting the exact prompt text is the accountability gate (mirrors spec approval) |
| Regenerating or applying drafts to existing tasks | Accept creates a new task only; existing tasks keep manual PATCH editing |
| Multiple-choice/structured question widgets, semantic diff view | Free-text answers and side-by-side original-vs-generated meet the grilling need; richer widgets are polish |
| Streaming token-by-token generation output | Draft status + final envelope are enough; the runner already streams logs server-side |
| Decomposing an idea into multiple tasks (DAG) | One idea → one draft → one task; decomposition stays with follow-up creation (00005) |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Agent execution location | Orchestrator-side via adapter registry (coordinator pattern), env-configured | Interactive Q&A latency and pre-preparation drafting rule out worker dispatches | Yes |
| Draft handling | Persisted `spec_drafts` + async detached run, status machine `generating/needs_answers/ready/failed/accepted` | CLI latency must not hold HTTP open or lose work on reload | Yes |
| Task creation point | Explicit accept only; manual title+markdown flow unchanged as fallback/edit path | Human approves the exact dispatch prompt; backlog stays free of half-baked tasks | Yes |
| Round cap | `SPEC_DRAFT_MAX_ROUNDS` default `5`; final pass forces `ready` with gaps recorded as open questions | Bounds cost/latency while guaranteeing the loop terminates in an acceptable spec | No |
| Enablement/config | No enable flag; `SPEC_DRAFT_AGENT_TYPE` default `opencode`, `SPEC_DRAFT_MODEL` optional; unavailable runner → `503` at submit | Clicking "draft my idea" should work where a CLI exists; failure degrades to the manual flow, never blocks it | No |
| Agent output contract | JSON envelope `{title, specMarkdown, questions[]}` with tolerant extraction; unparseable → `failed`, no partial spec | Machine-checkable hand-off between CLI free text and the persisted draft/UI | No |
| Provenance | Raw idea embedded verbatim under `## Original idea` in accepted `specMarkdown` (server-prepended) | Provenance travels into the dispatch prompt with zero `tasks` schema change | No |
| Question shape | Free-text questions only, stable ids (`q1`, `q2`, …) per draft, answers keyed by question id | Smallest loop that closes real gaps; structured widgets deferred | No |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter, section hierarchy, and EARS acceptance criteria valid | Run `validate_spec.cjs --mode=authoring` on this file (exit 0, PASS) |
| Gap evidence | Each AC traces to a verified absence in the current tree (manual-only task form, no drafting API, coordinator-only agent precedent) | Code/UI inspection recorded in Description |
| Maintainer approval | Grilled defaults above confirmed or amended; spec moved to `ready-to-implement` by maintainer only | `sdw_spec.cjs status <slug> ready-to-implement` by maintainer |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Structured server logs on draft transitions: submitted (`spec_draft_generating`), questions returned (`spec_draft_needs_answers {draftId, round, questions}`), ready (`spec_draft_ready {draftId, rounds}`), failed (`spec_draft_failed {draftId, error}`), accepted (`spec_draft_accepted {draftId, taskId}`).
- Draft status observable via `GET /api/v1/spec-drafts/:id` and the dashboard status pill; WS `spec_draft:updated` counts visible in `GET /api/v1/health` hub counts.

### Negative & Failing Test Scenarios

- Submit with no available runner (adapter binary missing / `custom` without `CUSTOM_AGENT_BIN`) → `503`, no draft row, manual task creation still works.
- Stub runner returns non-JSON prose → draft `failed` with parse error, `generatedSpec` null, raw idea and answers preserved for retry/manual use.
- Answers submitted while `generating`, `ready`, `failed`, or `accepted` → `409`, no second concurrent run.
- Accept submitted twice (or while `generating`/`failed`) → second request `409`, exactly one task created.
- Every spec-draft endpoint without a maintainer session → `401`; blank `rawIdea` → `400`.
- Idea with a persistent gap across all rounds → after the cap the draft is `ready` with the gap recorded under Assumptions & Open Questions, never an infinite question loop.
