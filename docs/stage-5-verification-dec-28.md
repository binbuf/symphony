# Stage 5 · Offline evaluation review

The user deferred live experiments pending advisor sign-off. The [implementation patch](../runs/stage-5.patch) applies to the Stage 4 tree `c1cc14cfbaac558f6edf4f167b8472c9d35662d1`. An alternate Git index reproduced `10077219795539e9ae559fb93e7e1235afc95c8b` with whitespace checks. Eight files, +595. The [evaluation guide](evaluation.md) describes the CLI and record formats. No default cadence, review requirement, live model routing or production cache changed.

## What was measured

The [controller replay](../runs/stage-5-offline/replay.json) exercised 24 deterministic cases through production predicates on Node 24.22.1. The [fixture set](../src/eval/replay.ts) has digest `61b6f29706612667e4d0dc64b96969b7af1034bb497a791625e73ad4cb664f9f`. Cases are public, constructed and correlated. The controller results do not estimate performance on unfamiliar projects.

| Probe | Observed outcome | Interpretation |
|---|---|---|
| Five behavior probes reporting successful exits with incorrect observations | All five rejected | A zero exit alone was insufficient |
| Two audit defects, open critical finding, two incorrect goal claims, unsupported audio and out-of-range observation | All seven rejected | Coverage, review, gap and media predicates fired |
| Twelve clean controls | All passed | No false blocks in this development set |
| Repeated evidence removed from synthetic envelopes | 8,228 to 5,206 UTF-8 bytes, all 24 inputs and decisions preserved | Only duplicate bytes were eliminated. Provider tokens and spend remain unknown |
| Synthetic reviewer always approves | Both packet variants returned 24 valid responses, 12 missed faults | The scorer distinguishes response format from correct judgment |

The [full](../runs/stage-5-offline/full.json) and [compact](../runs/stage-5-offline/compact.json) packets expose evidence and policy without case labels. The separate synthetic score files test the scorer. Empty response templates contain no model output. No independent unsupported-claim labels were supplied.

## Schedule experiments

The [four-row synthetic trace](../runs/stage-5-offline/synthetic-trace.json) represents three eligible slices and a fourth ineligible one. It deliberately includes a critical catch on a review the periodic schedule would skip. These are [calculated counts](../runs/stage-5-offline/shadow.json) under a fixed call model.

| Independent scenario | Calls | Checks | Holistic reviews | Consequence |
|---|---:|---:|---:|---|
| Reference | 31 | 4 | 1 | Includes every task review |
| Review every third task | 28 | 4 | 1 | Skips one unique critical catch. Reject this change on that trace |
| Reuse eligible planning boundaries | 25 | 4 | 1 | Savings depend on eligibility assumptions and need paired trials |
| Reuse identical stateless checks | 31 | 3 | 1 | Changed binding and stateful work still ran in the count model |

## Prepared trial boundary

[Unapproved spec](../runs/stage-5-offline/unapproved-spec.json) has blank authority, seed and policy digests, with no numeric limit. The CLI refused it. The [ledger](../runs/stage-5-offline/project-seeds/ledger/import.cjs) and [confirmation](../runs/stage-5-offline/project-seeds/confirm/confirmation.html) seeds use the good importer and a deliberately faulty interface. The template binds their single-file SHA-256 values. Re-pin any new project snapshot. Both are development examples, unsuitable as secret holdouts.

Using temporary synthetic data, the CLI generated the same 12 slots twice, generated distinct forward and reverse grading packets, preserved 12 simulated failed starts, reported unknown cost and absent agreement, then refused a missing slot. Unit controls also generated the 72-slot expansion and refused underfunding, stale plans, duplicate results, missing scores, duplicate votes, lost critical catches and false completion. Opposite presentation orders yielded consistent votes after normalization. An impossible completion was excluded from ties and assessed separately.

## Advisor decision

Review the offline implementation independently of any live authorization. Retain `every_task`. No reduction in human effort, spending, or model calls has been demonstrated in actual use. The offline planner checks the shape of an approval reference, not its authenticity. It cannot launch or authorize trials. Before any live comparison, approve the two project snapshots, held-out behavior checks, rubric, independent raters, provider and data handling, spending limits and one experimental change. The strict profiles still accept only fake workers. Expanding to real workers requires a reviewed dispatch path. Keep deployment and external distribution separate.
