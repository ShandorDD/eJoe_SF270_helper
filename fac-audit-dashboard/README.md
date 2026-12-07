# Federal Audit Clearinghouse — Department of State Audit Review

**Live page:** <https://shandordd.github.io/eJoe_SF270_helper/fac-audit-dashboard/>

An independent review of the audits the Department of State (and its grantees)
files with the Federal Audit Clearinghouse (FAC), fiscal years 2025–2026.
This is **not an official Department of State product**.

---

## What is on the page

| Tile | Meaning |
|---|---|
| Audits reviewed | Department-of-State Single Audits pulled from the FAC API and reviewed locally |
| Distinct findings | De-duplicated findings (the raw API expands one finding into one row per award) |
| State-line findings | Findings whose award line is a Department of State award (`federal_agency_prefix = 19`) |
| Orgs w/ State findings | Distinct auditees carrying at least one State-line finding |
| Audits w/ State findings | Reports carrying at least one State-line finding |
| Direct vs pass-through | Whether the State is the direct awarding agency or the money passed through another entity |

Every card carries the **verbatim finding language** and the auditee's **own
corrective action plan**, pulled from the FAC API — not summarised or rewritten.

## "Check for new audits" button

The Clearinghouse is updated weekly, so the page can drift behind the source.
The button asks the FAC API — **from your own browser** — for Department of
State audits filed since this page was built, and shows anything that is not
yet in the reviewed set.

How it behaves:

- **4 API calls per check** (discovery, metadata, State award lines, finding
  flags). The full finding text and the corrective action plan load **only when
  you expand a card**.
- Results are **cached in your browser**, so a second check costs nothing and
  a re-expanded card never re-fetches.
- It uses the public `DEMO_KEY`, which the Clearinghouse rate-limits to about
  **10 requests per hour per IP address**. If you hit that ceiling the page
  says so plainly and tries nothing further.
- A new audit is shown with a **"New"** badge and the note *pending local
  review* — it has API facts but no language-model review yet. The nightly
  refresh folds it into the reviewed set.

## Data sources

Everything comes from the public FAC API (`api.fac.gov`):

| Endpoint | What it provides |
|---|---|
| `federal_awards` | Which audits exist, their fiscal year, acceptance date, and the awarding agency (prefix `19` = Department of State) |
| `general` | Auditee name, state, fiscal year, amounts, opinion |
| `findings` | Per-finding flags: material weakness, questioned cost, repeat finding |
| `findings_text` | The finding language exactly as the auditors wrote it |
| `corrective_action_plans` | The auditee's own response and planned action |

The **State line is computed from the API's award table**, never inferred from a
program name or a language model's guess.

## How the review works

The score for each finding is assigned by a **local language model** running on
this machine — no document leaves the ship, and nothing is sent to a cloud
provider. The model's judgement is always shown next to the verbatim source
text, so every score can be checked against the original.

The page is regenerated from the JSON corpus by a builder script; it is never
hand-edited. A verifier recomputes every number on the page from the source
JSON and fails the build if anything disagrees.

## Nightly refresh

A scheduled job runs at **04:00** and:

1. asks the FAC API for Department-of-State audits that are not yet reviewed;
2. downloads each new audit's PDF (checking the magic bytes);
3. reviews it with the local model;
4. pulls the verbatim finding text and corrective action plans from the API;
5. rebuilds the dashboard and **verifies every number**;
6. pushes the result to this repository.

If nothing new was filed, nothing is published and the live page is untouched.

## Files

```
index.html              the page (generated - do not edit)
assets/fonts.css        self-hosted EB Garamond + Open Sans
assets/fac-check.css    styling for the check button and the new-audit cards
assets/fac-check.js     the client-side "check for new audits" logic
```

## Source

Federal Audit Clearinghouse — <https://fac.gov>
Brand reference: <https://brand.state.gov/document/558258#/-/visual-styles>
