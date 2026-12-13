---
id: null
slug: 00010-dashboard-redesign-v0-0-1-restyle-the-we
title: "Dashboard redesign v0.0.1: issue-tracker shell, sidebar and task board"
source: local
type: feature
status: ready-to-implement
specDate: 2026-12-13
---
# Specification — Dashboard Redesign: Issue-Tracker Shell, Sidebar and Task Board

## Description

The dashboard works (00003, completed end-to-end in 00008) but reads as bare scaffolding: `web/index.html` is a single header link over a centered column, `web/styles.css` is 23 lines with no design tokens, leaving the current page is the only way to reach another project, and project tasks render as one flat list where lifecycle state is a muted text word. A maintainer scanning a homelab with several projects, workers, and in-flight runs has to reconstruct state by reading-wise. This spec redesigns the presentation after a conventional SaaS SCM issue tracker (GitHub Issues/Projects, Linear class) — persistent left navigation, dense scannable lists, and a task board — without changing a single route, API, or behaviour.

The authenticated views (dashboard `#/`, project `#/projects/:id`, run `#/runs/:dispatchId`) gain a shared app shell: a fixed left sidebar with brand, Dashboard entry, a **Projects** navigation list, a **Workers** status list (name, status, slot usage), and the WS connection indicator in its footer, beside a main content area with a slim context header. The dashboard presents projects as scannable rows (name, repository URL, branch) and workers with status and slot usage, preserving the pending Approve/Deny flow and the exactly-once issued-key panel. The project page replaces the flat task list with a **read-only board**: columns in lifecycle order — `backlog`, `dispatched`, `running`, `done`, `failed`, `cancelled` — each headed by its status label and live count; cards carry the title, a spec excerpt, today's actions (Edit expanding the inline editor with live preview, Dispatch, Delete), and a run-view link when a dispatch is known. Cards never drag: a task's column changes only when the server lifecycle changes it (dispatch, claim, finish, cancel actions), so the board can never display a state the worker evidence did not earn. Prepare/assignments and the tracking-workspace panel move to a secondary rail beside the board; task creation collapses behind a "New task" toggle instead of permanently occupying the page. The run view keeps its dark log tail, evidence, Cancel action, WS live tail with 5s polling fallback — inside the same shell and tokens. The login view stays standalone and unchanged in behaviour.

### Design Intent

Issue trackers are tools people scan under load; the design target is therefore density, hierarchy, and predictability — the Linear/GitHub register — not the decorative register an LLM reaches for unprompted. Concretely, this redesign is token-driven (CSS custom properties in the existing dependency-free `styles.css`), neutral zinc surfaces separated by hairline borders instead of shadowed floating cards, one restrained accent, semantic color reserved for status, 13px system-ui text with tabular scanning rhythm, and small radii. Explicitly banned as slop: gradients, glassmorphism/backdrop blur, glow or colored shadows, purple-blue accent washes, emoji in UI chrome, hero/marketing sections, oversized pill radii, decorative blobs/illustrations, external fonts or images, and everything-centered card soup. Restraint is also why the board is read-only and the routes/APIs are frozen: the redesign's whole job is presentation, and any behaviour change smuggled into a restyle (fake drag-to-done, new endpoints, framework migration) would be scope theft against 00003/00008 flows that are already proven.

## Acceptance Criteria

- AC1: The authenticated dashboard, project, and run views shall share a persistent app shell with a left sidebar containing the brand, a Dashboard navigation entry, a Projects navigation list, a Workers status list, and a WS connection indicator, while the login view shall remain standalone without the sidebar.
- AC2: The sidebar shall mark the current dashboard or project with `aria-current="page"` and shall link each project to its existing `#/projects/:id` hash route.
- AC3: The stylesheet shall define the design as CSS custom-property tokens (neutral surfaces, borders, text, muted text, one accent, danger, and per-status colors; spacing scale; radii; font sizes) with dense 13px system-ui base typography shared by all views, including token values for the dark scheme via `prefers-color-scheme`.
- AC4: The dashboard shall not use gradients, glassmorphism or backdrop blur, decorative or colored-glow shadows, emoji in UI chrome, hero or marketing layout, border radii above 8px, or externally loaded fonts, images, or stylesheets.
- AC5: The dashboard shall present projects as scannable rows showing name, repository URL, and branch when set, and workers with status label, slots total/busy/available, and online/queued counts, preserving pending-worker Approve/Deny and the exactly-once one-time key panel.
- AC6: The project page shall group task cards into `backlog`, `dispatched`, `running`, `done`, `failed`, and `cancelled` columns in that order, each column header showing the status label and task count and each empty column showing a muted placeholder.
- AC7: The web dashboard shall show on each task card the task title and a spec excerpt, preserve today's actions (Edit expanding the inline title/spec editor with live preview, Dispatch, Delete), and add a run-view link when the task's latest dispatch is known.
- AC8: The project page shall place the Prepare control, assignments list, and tracking-workspace panel (with Pull tracking) in a secondary rail beside the board on wide viewports and stacked below the board on narrow viewports, with all data and controls unchanged.
- AC9: The project page shall place task creation behind a "New task" toggle opening the existing title plus spec-markdown form with live preview, and submitting shall clear the form and collapse the panel as today.
- AC10: The run view shall present its log tail, evidence, and Cancel action inside the same shell and tokens, preserving the WS live tail with the 5s polling fallback.
- AC11: Where the viewport is below the layout breakpoint (about 900px), the system shall collapse the sidebar to a horizontal top strip, stack the rail below the board, and scroll the board columns horizontally without losing access to any action.
- AC12: The redesign shall use semantic landmarks (`nav`/`aside`/`main`), give every interactive control an accessible name and a visible focus style, and convey task status by column header text and card metadata, never by color alone.
- AC13: The redesign shall not change any route, API endpoint, auth/session behaviour, pairing or one-time-key semantics, lifecycle transition, or WS event, and shall be delivered only in `web/index.html`, `web/styles.css`, and `web/app.js` with no new dependency, font, or build step.
- AC14: The delivered change shall include committed tests asserting the shell, sidebar active state, board columns/cards, and design-token/anti-slop constraints plus regression coverage of the preserved flows (approve-once key panel, dispatch, prepare, pull tracking, run cancel/log), with the pre-existing suite passing and `PRODUCT.PRD.md`, `README.md`, and `AGENTS.md` updated per `AGENTS.md` §9.

## Notes

- Tokens (light): surface `#ffffff`, sidebar `#fafafa`, border `#e4e4e7`, text `#18181b`, muted `#71717a`, accent `#2563eb`, danger `#dc2626`, success `#16a34a`, warning `#b45309`; status dots/labels — backlog zinc, dispatched amber, running blue, done green, failed red, cancelled muted zinc. Dark scheme swaps the same token names under `@media (prefers-color-scheme: dark)` (current `:root` already declares `color-scheme: light dark`): surface `#09090b`, sidebar `#101012`, border `#27272a`, text `#fafafa`, muted `#a1a1aa`. Mono (`ui-monospace`, 12px) only for repository URLs, SHAs, ids, and the log tail. Radii: 6px controls, 8px panels maximum; shadows: none (no overlay/dialog surface exists in v1). Spacing scale 4/8/12/16/24px; headings 15–20px semibold, body 13px.
- Shell data comes only from existing endpoints: `GET /api/v1/projects` and `GET /api/v1/workers` populate sidebar Projects/Workers on every authenticated route render (the dashboard already fetches both); sidebar Workers entries are informational (status + slots; click-through goes to `#/` where the approve panel lives). The existing `#ws-banner` degraded-connection logic relocates to the sidebar footer as a status dot + text, visible only when not connected.
- Board data comes from the existing `GET /api/v1/projects/:id/tasks` (createdAt ASC preserved within each column). Cards drop today's always-visible full spec preview for a short plain-text excerpt (escaped, truncated, no markdown rendering in the excerpt); the full rendered preview remains inside the existing expandable Edit form. A best-effort `GET /api/v1/runs` fetch may map `taskId → latest dispatchId` for "View run" links on dispatched/running/done/failed cards; when unknown, no link renders. There are deliberately no drag handlers and no status writes from the board.
- DOM/behaviour anchors preserved for the existing suite (`test/web-dashboard.test.mjs`): `data-action` hooks (`edit`, `dispatch`, `delete`, `save`, `cancel-edit`, `approve`, `deny`), `#issued-worker-key`, `#worker-list`, `#project-list`, task form ids (`task-title`, `task-spec`, `task-preview`, `task-error`), `#queued-count`, prepare/workspace panel ids, and all endpoint paths/payloads. Tests may be updated only where markup moved; asserted behaviours must not weaken (AGENTS.md §9 / sdw-rules: never modify assertions to force a pass).
- Implementation shape: static shell markup in `web/index.html` (`<div class="shell"><aside class="sidebar">…</aside><main id="app">`), `app.js` toggling a body/view class so the login view hides the sidebar; per-view renderers keep their current fetch/handlers and only change produced markup/classes. No framework, no templating build, no web fonts.
- Coordination with sibling spec 00009 (AI-assisted task authoring): whichever lands second integrates the other's surface — 00009's draft panel belongs in the New-task creation area/rail defined here, and 00010's shell must not omit it if already present. Functional contracts of each spec are unchanged by the other.
- Sibling specs: 00003 owns the dashboard surface and flows being restyled; 00008 owns maintainer-flow completeness (approve panel, prepare, workspace) whose behaviours this spec preserves verbatim.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Backend, API, schema, or lifecycle changes | Presentation-only redesign; status columns must reflect server truth (transitions stay dispatch/claim/finish/cancel) |
| Drag-and-drop cards, status PATCH, column reordering, sort-order field | Dragging to done/running would fake states only worker evidence can set; backlog ordering is createdAt today |
| New routes or views (search, settings, notifications, global runs page) | Existing three hash routes are the product surface for v0.0.1 |
| Dark-mode toggle UI, theme picker, component library, CSS framework | `prefers-color-scheme` token swap only; dependency-free constraint stands |
| Mobile app redesign beyond sidebar collapse + board scroll | The homelab dashboard is desktop-operated; narrow support is non-lossy, not native |
| Any 00009 spec-drafting behaviour | Sibling spec owns drafting; this spec only reserves its placement |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Visual direction | Dense neutral Linear/GitHub register: 13px system-ui, zinc surfaces, hairline borders, 6–8px radii, single accent, explicit anti-slop ban list (AC4) | User-stated target: SaaS SCM issue tracker, well-designed, no AI slop | Yes |
| Board interaction | Read-only columns grouped by real task status; movement only via existing server actions (Dispatch/Cancel/finish) | Drag-to-done/running would display states no evidence earned | Yes |
| Spec scope | One spec: tokens + shell + board + restyle of all views, capped at 15 ACs | Single coherent redesign; behaviours already proven by 00003/00008 | Yes |
| Dark scheme | Token swap via `prefers-color-scheme`, no toggle UI in v1 | Preserves today's `color-scheme: light dark` support at zero UI cost | No |
| Sidebar Workers list | Informational status/slots entries (click → dashboard), not a new route | Routes are frozen (AC13); approval actions already live on the dashboard | No |
| Card run links | Best-effort "View run" via existing `GET /runs` mapping task→latest dispatch; omitted when unknown | Adds tracker-grade navigation without API changes | No |
| Breakpoint | ~900px: sidebar to top strip, rail stacks, board scrolls horizontally | Non-lossy narrow support for a desktop-operated tool | No |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter, section hierarchy, and EARS acceptance criteria valid | Run `validate_spec.cjs --mode=authoring` on this file (exit 0, PASS) |
| Gap evidence | Each AC traces to the verified current UI (23-line stylesheet, header-only shell, flat task list) recorded in Description | Code/UI inspection of `web/` in the current tree |
| Maintainer approval | Grilled defaults above confirmed or amended; spec moved to `ready-to-implement` by maintainer only | `sdw_spec.cjs status <slug> ready-to-implement` by maintainer |

## Validation & Observation Notes

### Telemetry & Observable Signals

- No new server signals; UI observability is the contract: sidebar active state matches the hash route, board column counts equal the API task-status counts for the project, WS indicator reflects live/degraded connection, degraded banner text still appears on WS failure.
- Manual/visual pass at desktop and ~800px widths: sidebar present on all authenticated views, absent on login, board columns aligned to lifecycle order, no horizontal page overflow outside the board scroll region.

### Negative & Failing Test Scenarios

- Approving a pending worker still renders the one-time key panel exactly once (refresh does not resurrect it) after the restyle.
- Dispatching a backlog card moves it to the Dispatched column on re-render via server state — not via any client-side optimistic status invention.
- Editing a card's spec inline, deleting a task, Prepare, and Pull tracking behave identically to the pre-redesign UI (same endpoints, same error text paths).
- Narrow viewport: no action (Dispatch/Edit/Delete/Approve/Pull) becomes unreachable behind the collapsed sidebar or off-canvas rail.
- Stylesheet contains no gradient/glass/glow/emoji-chrome constructs and no external font/image references (asserted in tests); status is readable with color removed (column headers + text labels).
