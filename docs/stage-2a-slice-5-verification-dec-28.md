# Stage 2A, Slice 5 — coverage and authorization

Pending advisor review. Apply `runs/stage-2a-slice-5.patch` after Slice 4. Alternate-index replay verified tree `4413bef840f55df352a7cf69a9c364e008c3256c` to `0df388b99e5abb56d8d725740beffc8fe5c32116`. 11 files, +515 / −7. Report excluded.

## Verification

The three initial tests failed before the contract module, adapter registry and commands existed. On Windows Node 24.22.1, build and typecheck passed. 123/123 tests passed in 61.0 s at concurrency four across the 13 Slice 4 suites and goal-contract. A built CLI probe generated the pilot brief, checked the local contract, rejected an absent digest, accepted the checked digest and rejected reuse after a whitespace edit.

| Public assertion | Positive | Negative |
|---|---|---|
| Import twice and reopen, rows / keys / cents | 12 / 12 / 123750 | 24 / 12 / 247500 |
| Malformed line and persisted state | 4 / unchanged | 4 / changed |
| Reopen after failure | 12 / 12 / 123750 | 0 / 0 / 0 |

Controls run in separate clean directories with a 15 second per-process timeout. A generic failure, timeout, incorrect assertion ID or unchanged observation cannot qualify. Tests rejected stale goal bytes, unsupported registry entries, missing mappings, a changed binary reference and a different spending policy. Ratification created one controller record and no workspace or provider sessions.

## Review boundaries

The schema validates structure and exact source quotations. The owner must still check that mappings represent the intended behavior. The shipped adapters target dependency-free Node fixtures. The CSV adapter expects `node import.cjs input.csv state.json` and `node import.cjs --list state.json`, returning an array of id and integer cents pairs, or exit 4 and a JSON line number on malformed input. The separate greet control expects a synchronous greet.cjs export returning 42. Local ratification does not authenticate the OS user or approve the product. Candidate and holdout execution and final human approval are Slice 6 work.
