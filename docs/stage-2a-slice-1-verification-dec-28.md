# Stage 2A · Slice 1 implementation review

**Scope** — [Profile and identity](stage-2a-plan-dec-28.md#implementation-order-and-regression-gates). The approved plan is commit `e5064ee`. The implementation is pending advisor review. No pilot can execute in this slice.

The [implementation diff](../runs/stage-2a-slice-1.patch) covers 16 files, 773 insertions and 24 deletions. It includes both new modules under `src/pilot/`. The patch stays in ignored `runs/`. This report is separate. Replaying the patch against `e5064ee` in an isolated Git index with whitespace checking produced the same code and test tree, `df17ddd78fdaa3ccda2a3c43a253d201fb78e193`.

## What the owner can do

Keep the default `execution.profile: standard` for existing work. For pilot inspection use the [example configuration](../symphony.config.example.yaml), a committed repository and a fresh named goals set. Run `symphony doctor --set pilot` or `symphony run --dry-run --set pilot`. Both use offline checks. Success means the Slice 1 checks passed. It grants no execution or spending authority.

| Area | Result |
|---|---|
| Identity | The canonical common Git directory determines the repository hash. Two linked checkouts shared that hash and retained different owner roots. Nested checkout roots, overlapping paths, temporary storage and junction ancestors were rejected. |
| Set selection | Both `taskSets[].docs` and `taskSets[].paths.docs` select the planning package in the pilot. Conflicting values are rejected. State remains anchored to the operator checkout. The durable root inherits from `paths.workspacesDir` unless the set supplies its own. |
| Admission | The pilot requires goals mode, ref checkpoints, finite positive session, active-time and flex limits, verification at startup and stop, Advisor stop approval, every-task code review and enabled art review. Hooks, baseline overrides and replanning are refused. Text-only projects retain the art independence and media capability warning. |
| Routes | The preview resolves worker and auxiliary roles with CLI and environment overrides. It checks read-only support and arguments, shows the weakest USD guarantee and distinguishes simulated fake caps, Claude caps, reporting-only overshoot and unmetered routes. Strict mode rejects uncapped providers. Each unmetered acknowledgement matches provider, model and variant, including any enabled flex fallback. |
| Database | Migration 8 adds workspace creation intent and nullable run ownership. Existing v7 verification, approvals and runs survive. Old runs have no workspace. A transaction refuses prior history or a second binding. SQLite rejects wrong-set, missing and roadmap bindings and changing a bound run to roadmap. |
| Execution lock | CLI, launch preflight and daemon entry reject pilot execution. Switching to standard cannot reopen a bound set. Legacy commands that would open a writable store, including status and memory readers, stay unavailable through this profile. |

## Node 24 verification

Windows, Node 24.22.1, npm 10.9.2, Git 2.52.0.windows.1. Local fixtures only. No paid sessions or live Slack messages.

| Check | Result |
|---|---|
| Initial regressions against the approved baseline | 5 failed as expected |
| Final targeted pilot tests across config, CLI, doctor and store | 8 passed |
| `npm run build` and `npm run typecheck` | Passed |
| First full concurrent suite, before follow-up cases | 285 passed, 0 failed, 1 skipped in 420.8 s |
| Final `npm test` with four concurrent test files | 288 passed, 0 failed, 1 skipped in 427.7 s |
| Patch replay and whitespace check | Passed |

Both runs skipped only the opt-in live Slack send. The follow-up regressions exercised an unacknowledged flex fallback, a junction in a custom runs path, writable legacy readers, an invalid expiry, SQLite sidecar creation and an ignored task-set docs shorthand. A linked worktree provided a positive control for repository identity. The example YAML loaded with the standard profile, no calendar expiry and no unmetered acknowledgements.

## Independent local probes

- The built CLI ran against a disposable fixture with an edited goals file and a custom config. Doctor and the reporting-only dry run exited 0. An unacknowledged Codex dry run, start, foreground run, direct daemon entry and reset exited 4. After each command the owner HEAD remained `1e0d53d71fb976e233dccd4366f8b2bfc8c12b9f`. The index digest, working status, branch, refs and registered worktrees were unchanged. There was no controller directory, pilot directory or provider canary.
- A closed v7 WAL database with only an approval for the selected set was refused by both built inspection commands. Its bytes and directory listing stayed identical. A normal read-only SQLite connection had created two sidecar files in an earlier probe. The fix reads a quiet preview without creating those files, checks for concurrent changes and uses a live SQLite read transaction when WAL files are present. The binding transaction always checks history again.
- Two Node processes tried to prepare the same set simultaneously using different workspace IDs. One succeeded, the other received an already-bound error. Reopening showed one `preparing` row and zero runs.

## Review boundary

This is Windows evidence for the identity layer. No product checkout, candidate commit, contract ratification, verification snapshot, budget reservation or human approval was produced. Provider policies are previews based on adapter metadata. Authentication, catalogs and actual spend enforcement were not exercised. Slice 2 must revalidate paths under lock and handle dirty product files, protected planning inputs and recovery. Slice 3 must apply the same route policy at dispatch, including watch and timeout sessions. POSIX and physical cross-volume behavior remain unverified.

**Requested verdict** — `AGREE & COMMIT` for Slice 1 or `REVISE` with a counterexample.
