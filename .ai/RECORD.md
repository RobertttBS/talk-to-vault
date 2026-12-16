# RECORD.md

## Current state

Status: M1 Steps 1-3 code done (test vault; tool layer; Gemini Live connection and plugin layer). Step 3 manual tests not run.
Last meaningful update: 2026-12-17
Current milestone: M1 desktop prototype (`plan-m1.md`); Step 3 code done, Step 3 manual tests (AC-C-1, AC-C-2, one S1 query) next.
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
  Outcome: Step 3 review fixes by Gemini (conversation `611a8443-c2a2-470c-a1f5-9c5759cbd974`): `open_note` uses `getMostRecentLeaf(rootSplit)` (not the side panel); "current note" tracked by `file-open` event, dispatcher cache removed; backup name `<ts>-<seq>--<basename ≤40 chars>.bak` (was full encoded path, >255 bytes for long Chinese paths); tool calls run on a separate `toolQueue`; start/stop race guards; 10 s silence end timer starts at the `turnComplete` after the 「要結束了嗎」 prompt; status 「對話中」 after mic capture starts; `show_sources` resolves names and drops excluded; empty `from`/`to` ignored; proposal panel cleared after `apply_edit`.
  Verification: 16/16 tests, build OK. Mutations: old backup name fails T9; old `show_sources` filter fails T8. Obsidian leaf behavior, race fixes and silence timing are not verified (manual only).
  Open: search latency on `Robert_OB` (2,713 notes, sequential reads) against the AC-C-2 5 s limit, to measure in Step 4.

- Date: 2026-12-17
  Outcome: M1 Step 3 by Gemini (conversation `0b650b3e-8ea8-41e6-971d-e8548296f777`): `src/live/dispatch.ts` (12 tool declarations, `ToolDispatcher`, `Host` interface, transcript buffer cleared on `turnComplete` and on each new proposal), `src/live/audio.ts` (16 kHz capture via AudioWorklet with ScriptProcessor fallback, 24 kHz playback, `stopPlayback` on interrupt), `src/live/gemini-live.ts` (`LiveSession`, no reconnect; 120 s + 10 s silence timer), `src/live/prompt.ts`, `src/view.ts` (right-side panel), `src/main.ts` (settings, ribbon, status bar, Obsidian `VaultIO`, backups in `<plugin dir>/backups`). `npm run link` symlinks the build into `test-vault/.obsidian/plugins/obsidian-voice/`; `.gitignore` now ignores all of `test-vault/.obsidian/`.
  Verification: `npm test && npm run build` plus link checks passed (12/12). Mutation: removing the transcript-buffer clear on proposal fails 1 test. Audio, WebSocket and UI are not verified (manual only).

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
- Fact: Gemini Live (docs read 2026-12-17): model `gemini-4-live` (Live API is preview); input 16-bit PCM 16 kHz, output 24 kHz; one WebSocket connection lasts about 10 min; audio-only session 15 min without `contextWindowCompression` (enabled). M1 ends the conversation on `goAway` or close.
  Mitigation: add `sessionResumption` reconnect if 10 min proves too short.
- Risk: Unverified Live API details: `behavior: "BLOCKING"` on declarations; `inputTranscription` arriving before the `toolCall` for 「確認」 (otherwise `apply_edit` returns `not_confirmed` once).
  Trigger: first manual test.
  Mitigation: If setup is rejected, remove `behavior`; check the panel transcript order.
- Risk: Speaker output picked up by the microphone may interrupt the AI by itself.
  Trigger: AC-C-1 without headphones.
  Mitigation: `echoCancellation` is on; use headphones if self-interruption occurs.

## Open TODOs

- TODO: Desktop prototype (M1).
  Priority: high.
  Next action: Step 3 manual tests: `npm run build && npm run link`, open `test-vault` in Obsidian, enable community plugins, set API key and excluded folder `Private`, then test AC-C-1, AC-C-2 and one S1 query. Then Step 4.

## Resolved debug summaries

None.

## Handoff summary

Read first: `spec.md` (sections 3-12), then `plan-m1.md`.
Current priority: M1 desktop prototype plus test vault.
Do not repeat: the requirements discussion; every question is decided in `spec.md`.
Next action: Step 3 manual tests (AC-C-1, AC-C-2, one S1 query) in Obsidian on `test-vault`; check the console for the AudioWorklet fallback warning (CSP open question in `plan-m1.md` section 4).
