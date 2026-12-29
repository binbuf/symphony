# Stage 2A · Slice 2 review

[Workspace routing](stage-2a-plan-dec-28.md#implementation-order-and-regression-gates) follows approved Slice 1 commit `d4ee390`. The [implementation patch](../runs/stage-2a-slice-2.patch) reproduces tree `5fd8762f25bb151d396ad195bb8c7262efaac85c` from that commit. The isolated index replay passed with whitespace checks. This report is separate.

On Windows with Node 24.22.1, build and typecheck passed. Seven test files passed 65/65 in 31.9 seconds, including the new workspace tests, config, CLI, daemon, doctor, Git and store. The owner fixtures were in C: temp and the durable directories were on D: under the ignored runs directory. No Linux test was run.

- The initial six regressions failed. Five depended on the new workspace module. The sixth showed that companion protection was missing.
- Under the controller lock the pilot records preparation and frozen input metadata, creates a private locked branch and validates the registration and pinned tip. A restart after creation intent or after Git registration resumes the same identity. Ambiguous or moved directories stop recovery. Partial projection requires inspection.
- Git checkpoints use private ref namespaces. The owner retained its staged, unstaged and untracked planning edits. The private commit retained baseline planning blobs and excluded the untracked companion. Controller DB, lock, stop and audit locations remained on the owner side.
- A dead run recovered its own index lock and checkpoint after another set took over. The owner file, index and branch stayed unchanged. Pre-ref recovery returned to review. The exact recorded commit reconciled once. A different commit with an identical tree was refused.
- A seventh test ran six fixture sessions through the goal loop. The worker produced a real private commit. Advisor and code review ran in the private worktree with controller-side logs.
- The test uncovered a controller stop path entering the assessment pathspec and a leading status column lost by trimming NUL-delimited Git output. Both were corrected. Early fixture cleanup ran before SQLite closed. Automatic approval review blocked deletion of the 26 residual test directories under the home and temp folders. The corrected tests close SQLite before cleanup.

The CLI remains inspection-only at this checkpoint. Runtime checks against clean snapshots, durable accounting, ratification and final stop checks belong to subsequent slices. The pilot assumes trusted local code and shared Git metadata.
