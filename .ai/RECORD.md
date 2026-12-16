# RECORD.md

## Current state

Status: M1 Steps 1-2 done (test vault; project skeleton and tool layer with tests).
Last meaningful update: 2026-12-17
Current milestone: M1 desktop prototype (`plan-m1.md`); Step 2 done, Step 3 next.
Current blocking issue: none.

## Active goals

1. Goal: Obsidian plugin that lets the user query, open and edit vault notes by voice (S1, S3, S4 in `spec.md`).
   Acceptance condition: `spec.md` section 12 (23 cases; safety cases 100%, quality cases 2 of 3 tries).
   Evidence status: Reported

## Durable project facts

- Fact: Main vault `Robert_OB` has 2713 notes, about 12 MB of Markdown.
  Scope: sizing for keyword search latency.
  Evidence: file count on 2026-12-17.
- Fact: Daily note filename formats in `Robert_OB/Notes/DailyNotes`: `YYYY-MM-DD`, `YYYY-MM-DD title`, `YYYYMMDD - title`, `YYYY-Www`.
  Scope: date rule in `spec.md` 11.2.
  Evidence: filename census on 2026-12-17.

## Architecture and decisions

### 2026-12-17: Requirements and technology

Status: Accepted
Context: Discussed with the user question by question (Q1-Q18).
Decision: All decisions are in `spec.md`. Key points: Gemini Live over WebSocket from the plugin, no backend; keyword search (no vector index); write only after spoken confirmation, with 7-day backup and voice undo; excluded-folder list.
Reason: Privacy (only matched snippets leave the device), no index to sync to mobile, smallest implementation.
Impact: Vector search is deferred until AC-S1-1 or AC-S3-2 misses its threshold.
Verification: Not applicable (decision).

## Recent completed work

- Date: 2026-12-17
  Outcome: `test-vault/` built: 20 notes (`DailyNotes/`, `Notes/`, excluded `Private/`) plus a mapping file (now `test-vault.md`, outside the vault) mapping each note to spec 12 cases; `.gitignore` excludes `test-vault/.obsidian/plugins/*/data.json`. Spoken test questions moved to `plan-m1.md` Step 4 (outside the vault).
  Verification: script check — all 20 notes and Step 1 items 1-6 listed in README, no broken wikilinks, dummy `data.json` ignored (`git check-ignore`, 0 in `git status`).
- Date: 2026-12-17
  Outcome: M1 Step 2 by Gemini (`delegate-agy`, conversation `f38e3efc-f58c-4b41-bc75-684400b6e338`): `package.json`, `tsconfig.json`, `esbuild.config.mjs`, `manifest.json`, stub `src/main.ts`, tool layer `src/tools/{vault,search,edit}.ts` (`VaultIO`, exclusion, 11.2 dates, 4 search tools, `EditSession` propose/apply/undo, 7-day `pruneBackups`), tests `tests/tools.test.ts` with Node `fs` `VaultIO` in `tests/node-vault-io.ts`. Claude fixes: removed hard-coded root `README.md` skip by moving the mapping file to `test-vault.md`; pinned dependency versions.
  Verification: `npm test && npm run build && test -f main.js` passed (6/6). Mutation checks: disabling the confirm check fails 1 test; disabling folder exclusion fails 2 tests.
- Date: 2026-12-17
  Outcome: `spec.md` written and committed; continuity ledger installed.
  Verification: none needed (documents only).

## Constraints and conventions

- Constraint: Implementation is delegated to Gemini (`delegate-agy`); Claude plans and verifies by reading diffs and rerunning acceptance commands.
  Reason: user's global workflow rule.
- Constraint: Personal use only; not published to the community plugin store.
  Reason: user decision Q11.

## Known risks

- Fact: `npm install` fails inside the Gemini exec sandbox (E403 from registry.npmjs.org).
  Mitigation: Claude runs `npm install` outside the sandbox when dependencies change.
- Risk: Confirmation matches any transcript containing 「確認」/`confirm` after the proposal, including negated phrases such as 「不要確認」.
  Trigger: AC-S4-2/AC-S4-3 manual tests.
  Mitigation: Accepted for M1; tighten if manual tests show a false confirm.
- Risk: Undated notes take their date from mtime, which git checkout resets.
  Trigger: AC-S1-6 automated tests.
  Mitigation: tests must set mtime themselves.
- Risk: "上週" in AC-S1-6 is relative; test-vault dates assume today = 2026-12-17 (last week = 2026-W50).
  Trigger: manual tests on later dates.
  Mitigation: say the absolute range (12/7-12/13).

- Risk: Microphone capture may stop when the phone is locked.
  Trigger: mode B on mobile.
  Mitigation: Unconfirmed; test in prototype (AC-C-6).
- Risk: Keyword scan time on mobile for a 12 MB vault.
  Trigger: S1 on mobile.
  Mitigation: Unconfirmed; measure in prototype.
- Risk: AC-S1-3 and AC-S3-3 are safety cases (100%) but depend on model behavior and can only be tested manually.
  Trigger: prototype acceptance.
  Mitigation: Reclassify as quality cases if 100% proves unattainable.
- Risk: Gemini Live session length limit.
  Trigger: long conversations.
  Mitigation: Unconfirmed; check current Gemini Live API docs before implementing.

## Open TODOs

- TODO: Desktop prototype (M1).
  Priority: high.
  Next action: `plan-m1.md` Step 3. First, Claude checks current Gemini Live docs (model name, audio format, session limit, input transcription) and writes them into the brief.

## Resolved debug summaries

None.

## Handoff summary

Read first: `spec.md` (sections 3-12), then `plan-m1.md`.
Current priority: M1 desktop prototype plus test vault.
Do not repeat: the requirements discussion; every question is decided in `spec.md`.
Next action: `plan-m1.md` Step 3 (Claude checks Gemini Live docs first; Gemini implements `src/live/` and `src/main.ts`; acceptance `npm test && npm run build`, then manual AC-C-1, AC-C-2, one S1 query).
