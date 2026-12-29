# Stage 2B · Windows isolated fixture pilot

Pending advisor review. Apply ignored `runs/stage-2b.patch` after Slice 6 tree `4b4ebeca344967f38d81c8f8f219cb81f9872440`. Whitespace check and a separate-index apply reproduced `b5eec6a1702a6e5fba94f852f257acb57d5e9eb9` (26 files, +845 / −36). The Git staging area is unchanged.

## Tested boundary

- AppContainer with no declared capabilities and a kill-on-close Job Object for both fixture workers and each staged Node invocation. The launcher checks the token before starting the child. An unavailable launcher, unsupported command, invalid output or failed shutdown cannot deliver passing evidence.
- External Ed25519 public registry pinned in the contract. Signed target, expiry, unique nonce and decision are verified and recorded inside the same transaction. Version 14 adds consumed proofs. See the README for the signer wire format and the approved inputs.
- The two extra regressions first failed because the Git precondition was missing and the test could not reach the built fixture driver. After the changes, custom hooks/configuration are refused. An allowed edit landed, a timed-out edit did not, and protected paths, parent traversal and read-only edits were rejected.
- Independent host TCP control succeeded, isolated loopback access failed, no child process was allowed, and the holdout and approval paths stayed unchanged. Isolated CSV good and mutant controls, signed greet check, unsigned and stale approval refusal, key replacement, transaction rollback, replay protection and no-session resume passed.

## Verification

Windows x64, Node 24.22.1. Build and typecheck passed. 132 passed, 0 failed, 0 skipped in 136.49 s with `node --import tsx --test --test-concurrency=4 --test-timeout=180000` on windows-isolation, hardened-pilot, operator-decision, pilot-e2e, goal-contract, pilot-evidence, acceptance, goals-unit, pilot-workspace, daemon, git, pilot-budget, flex, session, config, doctor, store and cli. This is a targeted run. No paid calls or external publication.

## Limits

The controller, host account, installed tools, Git configuration, reviewed baseline, external registry and fixture inputs must be trusted. No live provider, arbitrary shell, browser, package management, visual adapter, separate disk quota or cross-platform backend. Tests cover specific denials on this machine. Independent security review remains necessary before expanding the untrusted workload or treating this as production containment. A passing check does not certify that an arbitrary program is truthful. Retain manual review of the private branch and the evidence.
