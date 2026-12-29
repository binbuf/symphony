# Stage 4 · Runtime evidence and the human decision

[Implementation patch](../runs/stage-4.patch) follows the revised Stage 3 tree `d533f9fa3c847926e44e51ba1b2959e2e5e4482e`. A separate Git index reproduced `c1cc14cfbaac558f6edf4f167b8472c9d35662d1` with whitespace checks. 32 files, +713 / −57. Review pending.

## What the browser found

The [paired local example](../runs/stage-4-example-tPfaFP/manifest.json) uses two self-contained HTML products with an embedded synthetic interface cue. The compact browser run used the same 360 × 720 viewport and reduced motion setting. FFmpeg measured both 0.5 s mono 48 kHz sources at −30.412 LUFS and −12.47 dBTP. Both screenshots of the offline state have SHA-256 `70ad5073dc99d23194b4ebfcbc7d07ea7ee6db428df85f4f701fa71f492c84ea`. The success images also match.

| Outcome | Offline shown | First playback | Saved shown | Check |
|---|---:|---:|---:|---|
| [Reference](../runs/stage-4-example-tPfaFP/reference/captures/observation.json) | 232.4 ms | 928.6 ms | 923.5 ms | 0, passed |
| [False success cue](../runs/stage-4-example-tPfaFP/false-cue/captures/observation.json) | 220.3 ms | 233.7 ms | 913.5 ms | 7, failure cue and extra playback |

The mobile timing check distinguishes these products even though the still images, exported audio and technical levels match. The recorded video is silent. Timing uses browser playback events, so this cannot certify the sound reaching a device or the quality of a mix. The test verifies persistence across page reload in a browser context. The local example files are excluded from Git.

## Verification and changes

- The first built CLI capture hit a Windows path-length error. The controller now uses a short, per-run temporary browser directory, copies declared outputs with digest checks to durable staging, and cleans up only when shutdown is confirmed. The next three targeted tests passed in 69.41 seconds. The main integration run also exercised the isolated worker's stdin handling.
- The capture adapter checks focus, keyboard input, offline retry, mute, motion, page errors, horizontal overflow, serious or critical axe violations and decoding. Missing tools or a malformed recording leave the check inconclusive. Only the registered confirmation adapter can dispatch the browser.
- Model support and actual native delivery are separate checks. Required audio failed on an image-only route. A PDF-capable fake model initially passed doctor despite the absence of PDF capture. Doctor now fails that configuration. A second regression initially accepted a confirmation contract without human inspection. That contract is now rejected. The matching positive CLI fixture has a named blocking owner.
- SQLite v16 records the producing session, attachment manifest, prompt digest and observations. Missing, swapped, stale, below-floor and out-of-range observations cannot pass. The fixture returns synthetic observations after validating bytes. No live provider or independent aesthetic judgment was tested.
- The pilot auditor must return a countercheck and observation for every ratified scenario. Invalid approval leaves an audit due, including on restart. A changed inspection receipt prevented approval. Restoring the correct receipt allowed completion with four sessions total. The non-media partial approval kept its digest, required zero extra sessions and left the second decision outstanding. Rejection retired the candidate. Operator signatures include the decision purpose. The signed Windows pilot passed.
- Recheck approval with `status` and the current digest. A stale saved binding prevents finalization. Do not transfer signatures or legacy receipts to a new package. Standard projects retain the established control format and sequence.

## Boundaries for sign-off

Only the trusted local profile supports this specific browser journey. The AppContainer profile has no browser. Media inspection uses fake fixture transport. Human evaluation remains mandatory for this scenario. Additional product adapters, real provider delivery, independent artistic calibration, synchronized device recordings and adversarial browser containment remain outside this demonstration. Versions exercised on Windows were Node 24.22.1, playwright-core 1.66.1, axe-core 4.14.1 and FFmpeg 7.0.2. See [runtime setup](../README.md#runtime-and-media-checks).
