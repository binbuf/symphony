# Stage 2A, Slice 3 — child policy and reservations

Pending advisor review. Apply `runs/stage-2a-slice-3.patch` after Slice 2. Git replay verified from tree `5fd8762f25bb151d396ad195bb8c7262efaac85c` to `667d69220b3791c1c4c5c8df13bbdc00902e8f8b`. 13 implementation and test files, +468 / −32. The patch excludes this report.

## Regression evidence

- The first five budget tests failed before implementation. A subsequent partial-reservation test reproduced a further bug. With a $5 ceiling and a $1 hold, a missing cost report still allowed a new metered call. SQLite now retains the hold and rejects metered dispatch until settlement. Recovery marks every interrupted metered call unresolved. An over-cap settlement records actual spend and blocks further metered calls even with nominal room left.
- Two contenders for one slot yielded one reservation. Reporting-only calls reserve the balance, can overshoot and record the full amount. Strict mode rejected that route. Unknown costs remain separate from zero.
- Two overlapping sessions used 40 active minutes. A ten-hour clean pause left 80 of 120 minutes. An unclosed interval charged six minutes once across two recovery calls. Rollback blocked recovery. Calendar expiry independently shortened the deadline. Expiry during a flex wait stopped continuation.
- Real fixture processes exercised Windows environment case handling, long prompt delivery, private home/temp, canary removal and termination on abort. The pilot refuses live providers without a credential-isolated route. No paid sessions ran.

## Verification

Windows, Node 24.22.1. Build and typecheck passed. 86/86 tests passed in 39.1 seconds at concurrency four across pilot-budget, pilot-workspace, daemon, git, flex, session, config, doctor, store and cli. The durable fixture parent was the ignored runs directory.

The CLI execution lock remains in force. Check timeouts and snapshot integration follow in Slice 4. Daemon heartbeat, pause and full restart lifecycle still need end-to-end proof in Slice 6. These tests establish operational safeguards for trusted local fixtures only.
