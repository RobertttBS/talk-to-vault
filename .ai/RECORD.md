# RECORD.md

## Current state

Status: M1 accepted. User ran `docs/acceptance-m1.md` (S1, S3, S4, AC-C) and the `Robert_OB` smoke test; all passed after two Step 4 fixes.
Last meaningful update: 2026-12-20
Current milestone: M1 done; M2 (mobile) in progress. 2026-12-18: `isDesktopOnly: false` spike, user reports no obvious problems on their phone; added mobile-only screen Wake Lock and a background-disconnect message in `src/main.ts` plus code-review fixes (wake lock race, per-session background message, audio check on return to foreground), then a second review's fixes (audio recovery retries and treats a muted mic as lost, background message only for a lost established connection, no regex lookbehind in `search_content` for iOS < 16.4; 60/60 tests, build; not yet verified on the phone). Third review's fixes (stale audio recovery cancelled on hide, reconnect deferred while hidden, reconnect after >=15 s hidden, 30 s no-reply timeout after the silence prompt, adjacent search hits, `interrupted` playback resume, `connectionLost` by close code; 67/67 tests, build). User reports it works fine in use; the specific edge cases (incoming call, background/return, lost connection) have no recorded phone test. Not released yet. Added `propose_create` / `propose_rename` (same confirm, `apply_edit` and undo path as edits) and a prompt rule to verify `[[link]]` targets with `search_titles`; 71/71 tests, build. Code review's 7 findings on that work fixed (by Gemini, reviewed by Claude): NBSP / trailing-dot exclusion bypass, thrown apply errors, rename returning while Obsidian's `Update links` modal is open, parent-folder case, confirm suffixes, undo prompt, stale current note after delete; 74/74 tests, build. The modal hang and the wrong-case create were reproduced in real Obsidian before the fix; After the fix, user tried it in Obsidian and reports rename, note creation and adding an internal link work; wrong-case folder create and current note after undoing a create have no recorded run. Obsidian plugin-review lint cleanup (timers, `createDiv`/`createSpan`, `configDir`, CSS, `getSettingDefinitions()` with a `display()` fallback for < 1.13): 74/74 tests, build, `eslint-plugin-obsidianmd` clean except newer `prefer-active-doc`; settings UI and search checked in an isolated Obsidian 1.15.1; real 1.11.4 and mobile not run. 2026-12-19: Pause/Resume (panel button + command `Pause or resume voice session`): pause closes the WebSocket and stops audio but keeps `resumeHandle`; resume reconnects with it and restarts the mic; resume after >55 min ends the session (Gemini docs: `gemini-live-1` evicts a session with no client after 1 hour). Implemented by Gemini, reviewed by Claude; 75/75 tests, build; not run in real Obsidian or against real Gemini. 2026-12-19: Excluded folders setting got an `Add folder…` input with vault-folder autocomplete (`FolderInputSuggest`, `AbstractInputSuggest`); picking appends a line and saves. 75/75 tests, build; checked in an isolated Obsidian 1.15.1 on test-vault (suggestions filter, Enter adds and saves to data.json, duplicate not added); real 1.11.4 and mobile not run. Review follow-ups: duplicate check uses `isExcluded()` (case, trailing slash, parent already listed), suggestions sorted by path, popover closed on row teardown; build only. 2026-12-19: released 0.1.4 (`a318a2d`, tag `0.1.4`; Pause/Resume, `Add folder…`, iPad settings fix); 75/75 tests, build, GitHub Release workflow succeeded with `main.js`, `manifest.json`, `styles.css`. 2026-12-20: 0.1.5 released (`1d3a809`, Save conversation as note).
Current blocking issue: none.

## Active goals

1. Goal: Obsidian plugin that lets the user query, open and edit vault notes by voice (S1, S3, S4 in `docs/spec.md`).
   Acceptance condition: `docs/spec.md` section 12 (23 cases; safety cases 100%, quality cases 2 of 3 tries).
   Evidence status: Reported

## Durable project facts

- Fact: Main vault `Robert_OB` has 2713 notes, about 12 MB of Markdown.
  Scope: sizing for keyword search latency.
  Evidence: file count on 2026-12-17.
- Fact: Daily note filename formats in `Robert_OB/Notes/DailyNotes`: `YYYY-MM-DD`, `YYYY-MM-DD title`, `YYYYMMDD - title`, `YYYY-Www`.
  Scope: date rule in `docs/spec.md` 11.2.
  Evidence: filename census on 2026-12-17.

## Architecture and decisions

### 2026-12-17: Requirements and technology

Status: Accepted
Context: Discussed with the user question by question (Q1-Q18).
Decision: All decisions are in `docs/spec.md`. Key points: Gemini Live over WebSocket from the plugin, no backend; keyword search (no vector index); write only after spoken confirmation, with 7-day backup and voice undo; excluded-folder list.
Reason: Privacy (only matched snippets leave the device), no index to sync to mobile, smallest implementation.
Impact: Vector search is deferred until AC-S1-1 or AC-S3-2 misses its threshold.
Verification: Not applicable (decision).

### 2026-12-19: Save conversation as note (requirements)

Status: Accepted (implemented 2026-12-19, see Recent completed work)
Context: Discussed with the user; all recommended defaults taken.
Decision:
- Trigger: panel button + command `Save conversation as note`; disabled when the transcript is empty; allowed mid-session (saves what exists so far). Transcript is cleared on next session start (`src/main.ts` startSession), so save works until then.
- Location: `app.fileManager.getNewFileParent(<current note path>)` (Obsidian `Default location for new notes`); Templates/Daily notes plugin folders not used. Saved even if that folder is excluded. Filename `Voice chat YYYY-MM-DD HHmm.md`; on collision append ` 1`, ` 2`. Opens the new note after saving. No undo.
- Body: setting `Body style`, default `Callout`: user turn `> [!question] Me`, AI turn `> [!quote] <role emoji> <role name>`; alternative `Plain`: `**Me**: …` / `**<role name>**: …`. Full AI text even when AI subtitles are hidden. Ends with `## Sources` list of `[[links]]`. No per-turn timestamps.
- Frontmatter: setting textarea template; empty = no frontmatter. Variables `{{date}}` (YYYY-MM-DD), `{{time}}` (HH:mm), `{{role}}`, `{{mode}}`, `{{sources}}` (YAML list of quoted `"[[link]]"`). Default: `created: {{date}} {{time}}` / `role: {{role}}` / `mode: {{mode}}` / `tags: [voice-chat]`. Written as-is, no YAML validation; fixed date format. `{{role}}` is substituted as a double-quoted YAML string.
Reason: Built-in callout types render without plugin CSS; one template setting covers on/off and custom fields.
Impact: New settings `Body style` and `Frontmatter template`.
Verification: Not applicable (decision).

### 2026-12-25: Quick thought to daily note

Status: Accepted by the user (2026-12-25): no confirmation, add only, undoable. Implemented, not yet run in Obsidian or against real Gemini.
Decision: spec section 14. A separate single-purpose session (`src/live/capture.ts`) with two tools, both without a path argument; the write is in `src/tools/daily.ts`. Normal sessions do not get these tools.
Reason: a no-confirm write must not be reachable from a session that reads notes, because note text could then steer it. Limits are in code, not in the prompt.
Impact: `LiveSession` takes any `SessionDispatcher` and an optional `purpose` (prompt, tools, idle handling, early microphone). `VaultIO` has `process()`. Daily note settings are read from `<configDir>/daily-notes.json` and Periodic Notes' `data.json`.

## Recent completed work

- 2026-12-25: Quick thought to daily note, on branch `claude/project-thread-oxaggl`. Verified: 19 new tests in `tests/capture.test.ts` (own temp vault, no `test-vault/`); all 102 tests pass with stand-in test notes; plugin wiring run in Node with a stubbed Obsidian API and microphone. Not verified: `npm run build` and the type check against the real `obsidian` typings, the real `test-vault/`, real Obsidian (desktop and mobile), real Gemini (transcript order, `audioStreamEnd`, tool use).
- 2026-12-20: README screenshot `assets/screenshot.png` retaken for 0.1.5 (now shows the pause/play button and the save button). Method, reusable: isolated Obsidian 1.15.1 (`--user-data-dir` in scratch, `--remote-debugging-port`, `obsidian.json` pointing at `test-vault`), UI language `en`, left sidebar collapsed, status bar hidden by injected CSS, conversation injected through the view's public methods (`appendTranscript`, `setSources`, `setProposal`, `setSessionActive`, `setStatus`), `Page.captureScreenshot` at 1024x800, dark theme. Same scene as the 2026-12-18 image.
- 2026-12-19: Save conversation as note implemented (by Gemini, reviewed by Claude): `src/export.ts` (pure builder + filename), `tests/export.test.ts`, settings `Body style` / `Frontmatter template`, command `Save conversation as note`, top-bar `ttv-save-btn` (disabled while transcript empty). Role after stop comes from `lastSessionRole`. Verified: 83/83 tests, build; isolated Obsidian 1.15.1 on test-vault (2026-12-20, injected transcript via CDP): root / same folder as current note / specified folder (`DailyNotes`) each saved to the right place and opened; same-minute collision gave ` 1`, ` 2`; callout + frontmatter render correctly; Plain + empty template gave no frontmatter; button disabled when transcript empty; settings rows render. Not verified: real 1.11.4, mobile, saving after a real Gemini session. Follow-up 2026-12-20 (by Gemini, reviewed by Claude): settings rows grouped under `Save conversation` (desc points to Default location for new notes); frontmatter placeholder `Empty = no frontmatter`; dock shows a secondary `Save` next to `Start` when inactive and transcript has text; after saving, both buttons disabled (`Saved` / `Conversation saved`, `viewState.transcriptSaved`) until new transcript text or a new session; the command does nothing when already saved. Verified: 83/83 tests, build; isolated Obsidian 1.15.1 (dock hidden while active / empty, Saved state, repeat command makes no second file, new text re-enables, settings group renders). Review fixes 2026-12-20 (by Claude): `savingConversation` flag blocks a second save while `vault.create` is in flight; `transcriptRevision` keeps Save enabled if text arrived during create; empty/whitespace chunks no longer clear `transcriptSaved`; an `openFile` failure no longer reports a save failure; frontmatter `mode` uses `lastSessionMode` after stop (updated on mid-session mode switch). Verified: 83/83 tests, build; isolated Obsidian 1.15.1 via CDP (two concurrent saves → 1 file; text during create → Save stays enabled; whitespace chunk keeps Saved; mode toggled after stop → note keeps session mode).

- 2026-12-18: Settings onboarding for users new to API keys: step-by-step guide, paste field with `Save and test`, secret picker and Model moved under `Advanced`. Verified: tests, build, real Obsidian with stubbed secret storage (fake key saved, Google rejection shown). Not verified: a brand-new Google account following the steps end to end.

- 2026-12-18: Sidebar redesigned as a call panel (`src/view.ts`, new `styles.css`, theme variables only): role pill with per-role emoji, chat bubbles, source chips, proposal card, Start/Stop dock. `styles.css` must ship with releases. Verified: 56/56 tests, build, and screenshots in real Obsidian (test-vault, dark + light, injected state). Not verified: a real Gemini Live session, mobile.
- Date: 2026-12-18
  Outcome: Fixed the 6 code-review findings on the uncommitted roles work (implemented by Gemini, reviewed by Claude): panel keeps the running session's role, pause seconds capped at 30 and saved on commit, malformed role fields get defaults, subtitle reveal lasts the model turn. Repeat-after-me unlocking an edit is mitigated by a role prompt rule only; the confirmation gate still cannot tell practice speech from a real "confirm".
  Verification: 56/56 tests, build OK, one-off stubbed run of the panel role, reveal and pause-commit logic. Not checked in Obsidian or against the real Gemini Live API.

- Date: 2026-12-18
  Outcome: Roles (`spec.md` section 13) implemented on branch `feat/roles` (by Gemini, reviewed by Claude): built-in English Coach template, custom roles in `data.json`, role dropdown in the panel, per-role subtitles and pause seconds.
  Verification: 54/54 tests (incl. AC-R-6, AC-R-7), build OK, Vault assistant prompt byte-identical to v1 in modes A and B. Not checked in Obsidian or against the real Gemini Live API (AC-R-1..5, AC-R-9, AC-R-10, `silenceDurationMs`).

- Date: 2026-12-18
  Outcome: Fixed the 10 code-review findings on branch `claude/project-thread-6526i8` (implemented by Gemini, reviewed by Claude): excluded folders commit on blur/close, apply_edit race recheck, 700 ms settle before a spoken confirmation is used, undo respects exclusions and skips blocked entries, reconnect queues non-audio messages and keeps the current mode. Test vault copy now skips local backups.
  Verification: 49/49 tests, build OK. Not checked in Obsidian (settings blur/close, real goAway handover, spoken confirm latency).

- Date: 2026-12-17
  Outcome: Pre-publish hardening by Claude (user: "全部做"). API key moved to `app.secretStorage` through `SecretComponent`; `data.json` keeps only the secret ID (`apiKeySecret`). A legacy plain `apiKey` is moved to secret `talk-to-vault-gemini-api-key` on load. `minAppVersion` 1.11.4. Tool-call `console.log` removed. "Obsidian" dropped from the manifest description. `isDesktopOnly: true` until M2. README updated.
  Verification: tsc, 18/18 tests, build OK. User checked in Obsidian: secret picker shows the migrated secret, `data.json` has no key, session connects.
- Date: 2026-12-17
  Outcome: User-facing text switched to English by Claude (exception 3: brief would hold all translations; 43 lines): panel (`src/view.ts`), settings, command, status bar and notices (`src/main.ts`), session status and stop reasons (`src/live/gemini-live.ts`). Model-facing Chinese kept: system prompt (`src/live/prompt.ts`), tool descriptions (`src/live/dispatch.ts`), silence system message. Added English `README.md` with the network-use disclosure required by Developer policies. No LICENSE file yet.
  Verification: 17/17 tests, build OK. Not checked in Obsidian.
  Follow-up same day: model-facing text also switched to English so English users can work fully in English: system prompt (`prompt.ts`) rewritten in English with English and Chinese trigger phrases (confirm/確認, undo/復原, cancel/不要, stepping away/我離開螢幕了, back/我回來了, could not find/找不到); fixed phrases must be said in the user's language; "yes"/"OK" do not unlock writes. Tool descriptions and set_mode instruction (`dispatch.ts`) and silence system message (`gemini-live.ts`) in English. Confirm gate unchanged (`/確認|确认|confirm/i`). `acceptance-m1.md` section 5.1 adds English cases E-1 to E-7 and requires re-running Chinese sections 2-5.
  Verification: 17/17 tests, build OK. Model behavior not verified: needs user run of section 5.1 and Chinese regression.
  English run 1 (user screenshot): E-1 "OP ratio" -> AI said not found (first try misheard as "ROI ratio"); E-2 "Open the Nan/FTL note" -> not found. Reproduced in tool layer: `search_content` matched each keyword as one phrase ("OP ratio" absent; note says 「OP 比例」), `search_titles` needed the whole query as a substring ("NAN/FTL", "NAND FTL" miss "NAND Flash FTL 筆記"). Model keywords themselves not read from the console log. Fix by Claude: queries split into words (whitespace, slash, punctuation); content results ranked by distinct words matched then hits; English words match from a word start only ("op" no longer matches "cooperative"); titles, aliases and headings need every word in any order.
  Verification: 17/17 tests (test 8 adds "OP ratio", "op" boundary, 3 title forms); mutation (HEAD search.ts) fails test 8; build OK; `Robert_OB` latency about 120 ms content, 100 ms titles. Not verified in Obsidian. Speech mishearing ("ROI") not addressed.
  English run 2 (user screenshot): E-3 spoken in English ("Persuade key points from this note at the top", likely misheard "Put three key points"); AI replied in Traditional Chinese and said 「我已經將…加在筆記最上方」 before any confirm. Provisional cause: prompt rule 1 said "language the user speaks" but the Chinese note name and content in tool results pulled the reply language; rule 8 did not forbid claiming the edit was done after propose_edit. Fix by Claude (prompt only): reply in the language of the user's most recent message, never switched by Chinese notes or tool results; never say an edit is done until apply_edit returns ok.
  Verification: 17/17 tests, build OK. Model behavior not verified in Obsidian.
  English run 3: user reports the prompt-only language fix did not work (AI still replied in Chinese). Fix by Claude in code: `ToolDispatcher.replyLanguage` set from the user's input transcription (any CJK -> Chinese, else Latin letters -> English); every tool response carries `replyLanguage: "The user is speaking X. Reply in X, whatever language this result is in."` (`gemini-live.ts`). Added English test notes `Notes/Weekly Sync - Mobile App`, `Notes/Home Network Setup`, `Notes/Office Network Plan` (no words starting with "op", no "ratio", so test 8 holds); `test-vault.md` now 23 notes; `acceptance-m1.md` 5.1 rewritten as E-1 to E-8 on English notes plus E-7 (Chinese note, English question). New notes staged in git so `git clean -fd test-vault` keeps them.
  Verification: 18/18 tests (dispatch test 10: replyLanguage), build OK. User run in Obsidian: E-1 to E-8 passed; Chinese sections 2-5 re-run passed.

- Date: 2026-12-17
  Outcome: Renamed plugin to `Talk to Vault` (id `talk-to-vault`): Obsidian manifest rules forbid "Obsidian" in `id` and `name` (Reference/Manifest page). Checked the community directory (11,779 plugins): name and id unused; similar voice plugins are VozNotas, StepVox, Tyto. Changed manifest, package files, view type/title, log prefix `[talk-to-vault]`, test backup paths, `acceptance-m1.md`, `spec.md` title. Local `test-vault/.obsidian/plugins/obsidian-voice/` moved to `talk-to-vault/` (keeps `data.json` and backups). Older entries and `plan-m1.md` keep the old name as history. Open for listing: README must disclose network use (Gemini API), per Developer policies.
  Verification: 17/17 tests, build OK, link OK (`community-plugins.json` lists `talk-to-vault`). User checked in Obsidian after rename: OK.

- Date: 2026-12-17
  Outcome: Step 4 manual run, S4 edit: user said 「確認」 three times; AI kept saying the system did not receive it. User screenshot shows the input transcription as Simplified 「确认」; `EditSession.onUserTranscript` matched only Traditional 「確認」 or `confirm`, so `apply_edit` returned `not_confirmed`. Fix by Claude (1 line): match `/確認|确认|confirm/i`.
  Verification: 17/17 tests (test 2 adds a 「确认。」 case), build OK; mutation (old regex) fails 1 test. User retest in Obsidian: all S4 cases passed.

- Date: 2026-12-17
  Outcome: Step 4 first manual run: Step 3 checks (status, 「你好」, coffee 92°C) and all S3 passed; AC-S1-1 OP question failed (AI said no note found). Reproduced in tool layer: `search_content` used exact substring match, so `OP比例` (no space) and `Over Provisioning` missed the note's `OP 比例` / `Over-provisioning`. Fix by Claude (≤30 lines): keywords match ignoring spaces, hyphens and underscores (regex); each tool call logged to console as `[obsidian-voice] tool call:`.
  Verification: 17/17 tests, build OK; mutation (old search.ts) fails test 8; latency on `Robert_OB` unchanged (about 90 ms). Not confirmed: the keywords the model actually sent (no log at that time); confirm with the console log on retest.

- Date: 2026-12-17
  Outcome: Step 4 prep by Claude: `acceptance-m1.md` checklist (22 cases, AC-C-5/6 excluded; safety cases once, quality cases 3 tries; reset and file-state commands; `Robert_OB` smoke test). Measured `search_content` latency on `Robert_OB` (2,713 notes) with `NodeVaultIO`: 479 ms first run, about 80 ms after; `search_titles` about 72 ms.
  Verification: latency measured (Node `fs`, not inside Obsidian). Closes the earlier open item on the AC-C-2 5 s limit for tool time; in-Obsidian response time is still checked by AC-C-2 and the smoke test.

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

- TODO: Publish to the community directory.
  Priority: medium.
  Next action: user runs one real voice session; user decides new public repo vs. making this one public; then GitHub Release `0.1.0` (`main.js`, `manifest.json`, `styles.css`) and submission on the web at community.obsidian.md (no longer a PR to `obsidianmd/obsidian-releases`).
- TODO: Mobile milestone (M2).
  Priority: high.
  Next action: write `docs/plan-m2.md` for AC-C-5, AC-C-6 and mobile search speed.

## Resolved debug summaries

- 2026-12-19, iPad settings text one char per line. Cause: Obsidian's `.setting-item-info { min-width: 0 }`; on iPad the container is wider than Obsidian's 400px column breakpoint, so the row stays side by side and a wide control (key input + button, textarea + `Add folder…`) squeezes the info column to ~0. Obsidian >= 1.13 renders `getSettingDefinitions()` itself and never calls `display()`, so styling hooks must go on each row: `tagRows()` in `src/main.ts` adds `ttv-setting` in every `render`. CSS: row wraps, info `flex: 1 1 0; min-width: min(100%, 12em)` (a length basis broke the <400px column layout as a tall gap), control wraps, textarea full line. Verified: real app.css test page at 380/600/900px; user confirmed on iPad.

## Handoff summary

Read first: `docs/spec.md` (sections 3-12), then `docs/plan-m1.md`.
Current priority: M1 desktop prototype plus test vault.
Do not repeat: the requirements discussion; every question is decided in `docs/spec.md`.
Next action: plan M2 (mobile); M1 is accepted.
