# Stage 3 · Continuity implementation review

Apply ignored `runs/stage-3.patch` to Stage 2B tree `b5eec6a1702a6e5fba94f852f257acb57d5e9eb9`. Independent-index apply and whitespace checks reproduced `d533f9fa3c847926e44e51ba1b2959e2e5e4482e` (26 files, +1015 / −250). Pending review.

## Changes and evidence

- Migration 15 adds immutable task handoffs, roadmap imports, steering duration and memory scope, lifecycle and provenance. A failing SQLite insert left no selected task or assessment and all guidance pending. A failure immediately after commit preserved the selected task, exact suggested checks, scoped steering, follow-up option and producing session through a real database reopen. Pre-v15 tasks retain legacy recovery with no fabricated handoff.
- Planning rechecks inputs, validates declared prerequisites, carries up to three options and remembers prior attempts by goal, criterion or finding. Review pivots record rollback and route goal work through selection. Roadmap strategy changes pause for reconciliation. Existing repair, escalation floor and active-parent rules remain. Three initially failing regressions now cover mandatory regressions masked by net gains, 201 high-priority distractors and incomplete global blocks.
- Recorded gate sets separate failed, pending, stale, unknown and verified criteria. The TUI shows stored observations. Standard status checks tree and requirements when available. Historical approvals never count as a fresh release authorization.
- Roadmap regression first failed on a missing checkbox reconciliation. It now covers prior acceptance history, reopening dependent work, dependency removal and refusing a conflicting pivot. Scoped active note retrieval, explicit sharing, response provenance, opt-in file expiry and token masking have positive controls.

## Verification

Node 24.22.1 on Windows. Build and typecheck passed. The initial eight-suite run passed 105/105 in 684.78 s. After refinement the targeted run passed 88/88 in 138.56 s (continuity, Ralph, session, goals-unit, store, CLI, pilot-e2e, advisor, wiring). Three focused runs from goals-e2e passed in 96.20 s (forced interruption, multi-cycle and escalation). Counts overlap. The first full integration run found three legacy roadmap regressions outside those suites. Dry-run had returned before seeding a fresh graph, which broke persisted pivots and forward references. The merged graph validator also classified an existing SQLite dependency deadlock as malformed input (4). The revised patch restores preview seeding, rolls back previews of edited contracts, and returns 2 for stored dependency deadlocks. Invalid human graphs still fail preflight. The three failing cases plus an edited-task preview and subsequent live revalidation passed 4/4 in 3.53 s. See the final offline report for the integrated rerun.

## Review constraints

Suggested checks remain advisory. Legacy task proposals can omit explicit hypothesis fields. Anti-repeat keys are stable IDs but distinct natural-language strategies still require judgment. Retention is disabled by default. Only completed session files in the expected directory are eligible. Pattern masking cannot guarantee removal of arbitrary secrets. Pilot evidence remains retained for audit and must be managed by the operator. No paid comparisons or Linux runs.
