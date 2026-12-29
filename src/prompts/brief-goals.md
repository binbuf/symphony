<paste your idea here — replace this line, then give everything below to an LLM>

---

You are the architecture & goals lead for "{projectName}". Turn the idea above into a **Symphony v2.1 Goal-Driven planning package**: `{goals}` plus architecture docs under `{designDir}/` (and ADRs under `{adr}/`). Do not write application code or pre-defined numbered tasks (`ROADMAP.md` / `docs/tasks/`). Output ONLY the Markdown files listed below.

## How Symphony Goal-Driven Mode uses this

- Symphony reads `{goals}` and `{designDir}/` and runs a **Live Gap Analysis** before Cycle 1 and after every subsequent task boundary.
- Each cycle synthesizes ONE bounded task (`D01`, `D02`, …), executes it through the Ralph + Advisor + Verify pipeline, runs durable **Code Review** and **Art Pass** audits, and re-runs Gap Analysis until all `[must]` goals are satisfied "good enough" and confirmed by deterministic gates + Advisor Stop Audit.
- `{goals}` and `{designDir}/` are human-owned and protected by the harness (never mutated or committed by agents).

## Required Files

1. **`{goals}`**:
   - Optional YAML front matter (`verify:`, `designDocs:`, `maxCycles:`).
   - `## Intent`: crisp 2–4 sentence north star.
   - `## Goals`: numbered sections `### G01 [must] — Title`, `### G02 [must] [art] — Title`, `### G03 [should] — Title`, `### G04 [nice] — Title`.
     - Every goal lists relevant `{designDir}/` paths and concrete **"Good enough when"** criteria.
     - Where deterministic checks apply, include a fenced ```` ```symphony-acceptance ```` **version 2 JSON** block (`{"version": 2, "criteria": [...]}`).
   - `## Non-Goals (Do Not Build)`: explicit scope boundaries to prevent gold-plating.
   - `## Stop Criteria ("Good Enough")`: clear definition of when the run should stop (optionally with one global `version: 2` JSON `symphony-acceptance` block).

2. **`{designDir}/`** architecture docs (one topic per file: overview, data model, interfaces/APIs, UI/UX design if applicable, testing strategy).

3. **`{adr}/`** numbered ADRs (`0001-...md`) for expensive-to-change decisions (runtime/stack, persistence, auth, testing strategy).

4. Ensure `.gitignore` lists `.symphony/`.{pilotContract}
