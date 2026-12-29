# Stage 2A, Slice 6 — stop, approval and restart

Pending advisor review. The implementation-only patch `runs/stage-2a-slice-6.patch` replays from Slice 5 tree `0df388b99e5abb56d8d725740beffc8fe5c32116` to `4b4ebeca344967f38d81c8f8f219cb81f9872440` (18 files, +609 / −25). The report and ignored patches are separate. Slices 2–6 remain uncommitted.

## Windows results

Build and typecheck passed on Node 24.22.1. Full concurrent `npm test` finished in 658.6 seconds with 314 passes, zero failures and one opt-in live Slack skip. The CLI help text, example comments and a provider window visibility change landed after this build and need inclusion in the next full verification. The full suite includes legacy goal and roadmap behavior, SQLite migrations, session controls and the following built CLI cases.

| Case | Observed result |
|---|---|
| Before Slice 6 | Both CLI cases stopped at the inspection lock. |
| Green baseline, importer appends duplicates | The public csv.import-once check failed, exit 2, no approved tree. The false success was stopped before final review. |
| Correct committed fixture | Six public and held-out CSV checks plus stop baseline passed. G01/signoff required one named human decision. A gap assessment, code review and audit used exactly three simulated sessions. No paid provider calls. |
| Decision and restart | Owner HEAD, wrong name, companion byte edit and replay were rejected. Restoring exact companion bytes and approving the displayed digest allowed completion without another session. Owner README edits remained intact. |
| Interrupted audit | Two invalid replies left audit_due. Approval failed. Resume invoked only the missing audit. Existing scenario attempts and single planner call were preserved. New steering invalidated the decision target. |
| Separate routing test | A worker commit in the private branch preserved the owner's branch, index and working files. The already-correct CSV run itself needed no product edit. |

The first detached wait timed out at 110 s, and a subsequent 240 s wait also timed out. Both detached processes reached a real human pause. After hiding Windows Git helper windows the full suite's detached test passed in 59.6 s. This is a diagnostic observation, not a controlled speed comparison. The earlier test run used owner and private commit `551bce9def7a8f4acd4dd906a37ab78998709e27`, workspace `5b39ab311aecc78835570f7d65655aeb`, and candidate digest `294afa697c08e4289a3fab5dc009ec71be490f19e9a987d2c5779330958dd5b9`. A fixture approval followed by a separate foreground run produced done with three total sessions, $0 simulated spend, 182,275 ms active time before pause and no calendar expiry. There were no uncovered required fixture IDs.

## Limits

The local profile restricts execution to fake routes. Human attribution is local. The mandatory audit runs before a provisional human pause. Expired authority or stale inputs block instead of automatically carrying approvals to changed work. Status currently requires a free controller lock. No Linux validation, external integration, live trial or deployment occurred.

The two timed-out detached tests left temporary owners `symphony-pilot-e2e-OnkWLs` and `symphony-pilot-e2e-XmmyHp` and corresponding ignored durable roots `symphony-pilot-e2e-VKprXp` and `symphony-pilot-e2e-qB4Nj6`. Automatic approval review blocked recursive cleanup. Earlier routing fixture leftovers are recorded separately. New tests retain a live controller's directories instead of deleting its files on timeout.
