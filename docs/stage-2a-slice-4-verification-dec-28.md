# Stage 2A, Slice 4 — clean checks and durable evidence

Pending advisor review. Apply `runs/stage-2a-slice-4.patch` after Slice 3. Git replay verified from tree `667d69220b3791c1c4c5c8df13bbdc00902e8f8b` to `4413bef840f55df352a7cf69a9c364e008c3256c`. 13 files, +540 / −17. This report is separate.

## Observed behavior

- The first three tests failed on missing snapshot and evidence modules. The acceptance integration then reproduced three fallbacks to a live-checkout runner. The recovery test demonstrated an interrupted check with a live PID could be ignored.
- Startup, verify steps, repair replays and stop checks now use one dispatcher. It pins the two Git trees, reads the assessed Git blobs directly and checks the declared inputs before and after execution. Each invocation has a separate product, output, home and temporary directory. The ignored marker, ambient canary and prior outputs were absent. A product exit of 1 stayed a failure. A timeout and modified assertion were inconclusive.
- A warmup, two metric samples, capture, compare and verify used six distinct attempts. The comparison received the admitted capture by digest. A missing image or log invalidated evidence. These tests check file transport with dummy bytes. Media decoding belongs to Stage 4.
- Cross-drive admission from the C: fixture to D: evidence succeeded. Escape, junction, oversize, injected EXDEV, corrupted target and injected interruption before receipt did not produce usable evidence. A live process with ambiguous ownership blocked recovery. The dead attempt became inconclusive before checkpoint recovery.
- Windows Node 24.22.1 build and typecheck passed. 119/119 tests passed in 53.2 s across the Slice 3 suites plus pilot-evidence, acceptance and goals-unit at concurrency four.

## Limits and remaining proof

The fixture profile accepts regular Git files up to 32 MiB each and a 128 MiB aggregate Git batch. Scratch directories and pinned refs remain for diagnostics. This is operational isolation under one user. Reconciliation deliberately stops on a still-live check PID. The daemon lifecycle, ratified toolchain, actual post-repair and stop replay, calendar exhaustion, external decisions and full built CLI suite still require the remaining pilot work. No paid provider, Linux run or benchmark was used.
