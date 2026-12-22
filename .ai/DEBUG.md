# DEBUG.md

Keep each `Current snapshot` current in place. Preserve `Experiments` and
`Corrections and superseded claims` as chronological evidence history. A
trivial investigation may omit sections that add no useful state or evidence.

## Active investigations

### 2026-12-22: Voice session stops after confirming a new note

#### Current snapshot

Status: Active
Root-cause status: Provisional hypothesis
Last updated: 2026-12-22
Earliest confirmed discrepancy: `end_conversation` stopped the session on the model's word alone.
Current best model: the model called `end_conversation` right after `apply_edit`.
Unproven bridge: no log or panel text from the failing session; the user could not reproduce it on a second try.
Strongest alternative: Gemini closed the connection after the tool response and it could not be resumed (no handle, or two failed attempts).
Next decisive test: if it happens again, read the text above the Start button or the `Session ended` console line (last close, last tool).

#### Observation ledger

- O1 — Fact: the note was created, then the session stopped; a later identical try did not stop.
  Classification: user-confirmed
- O2 — Fact: with a fake socket, `apply_edit` alone keeps the session open; `apply_edit` followed by `end_conversation` creates the note and stops it.
  Classification: runtime (simulation)
- O3 — Fact: panel Confirm during the 10 s silence countdown did not cancel it, so the session ended.
  Classification: runtime (simulation)

#### Resolution and fix gate

Fix status: Defensive (removes the O2 and O3 paths; does not address a lost connection)

### YYYY-MM-DD: Short issue title

#### Current snapshot

Status: Active | Blocked | Deferred | Resolved
Root-cause status: Open | Provisional hypothesis | Confirmed
Last updated:
Scope:
Earliest confirmed discrepancy:
Current best model:
Coverage:
Unproven bridge:
Strongest alternative:
Next decisive test:

#### Problem statement

Reported:
Verified:
Expected:
Observed:
Reproduction:
Evidence boundary (capture/version, timing, lifetime/reuse, supported scope):

#### Observation ledger

- O1 — Fact:
  Evidence (locator and capture/version; inherited or checked this session):
  Classification: source | log | dump | runtime | user-confirmed

- O2 — Fact:
  Evidence:
  Classification:

#### State model and invariants

Relevant states:

- State/symbol:
  Owner/domain:
  Updated by:
  Persisted/restored by:

Normal invariant:
Observed contradiction:

#### Writer and transition audit

- State/symbol:
  Increment/update writers:
  Clear/reset writers:
  Restore/load writers:
  Flush/persistence boundaries:
  Audit completeness: Complete | Partial

#### Hypotheses

##### H1: Short name

Status: Active | Weakened | Rejected | Superseded | Confirmed
Explains: O1, O2
Does not explain:
Required assumptions:
Evidence for:
Evidence against:
Kill check:
Cheapest next test:

#### Experiments

##### E1: Short purpose

Date:
Question:
Command or method:
Result:
Interpretation:
Hypothesis impact:

#### Corrections and superseded claims

- C1:
  Previous claim:
  Correction:
  Evidence:
  Impact:

#### Resolution and fix gate

Root-cause status:
Root cause or provisional mechanism:
Remaining unproven assumptions:

Fix status: None | Diagnostic | Defensive | Candidate | Verified
Violated invariant:
Proposed fix:
Why it restores the invariant:
Observations it should change:
Acceptance check:
Verification actually run:
Remaining validation:

#### Follow-up

New evidence or eliminated hypotheses:
Existing-evidence checks and remaining limits:
Missing observation (why current evidence cannot supply it):
Next decisive test (which explanations it distinguishes):
Required capture:
Owner:
