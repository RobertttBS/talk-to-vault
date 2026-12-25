# Talk to Vault

Talk to your notes in a live voice conversation. Ask questions about your vault, open notes by name, edit the current note, and create or rename notes. Every change to a note is shown or summarized first, and nothing is written until you say "confirm". The one exception is a quick thought, which only adds a line to today's daily note.

Powered by the Gemini Live API. It requires a Google account and your own Gemini API key, which has a free tier. The plugin itself has no backend and no account of its own.

![Talk to Vault side panel answering a question about a meeting note and proposing an edit](assets/screenshot.png)

> Status: early prototype. Built for desktop. Mobile support is experimental.

## What it does

- **Answers from your notes.** Ask "What OP ratio did we set for the project?" It searches your vault, reads the matching notes, and answers with the note names it used. If nothing matches, it says so instead of guessing.
- **Understands dates.** "What did I write last week?" is turned into a date range for the search.
- **Opens notes by voice.** "Open my meeting notes" opens the note. If several notes match, it reads the candidates and asks which one you mean.
- **Edits the current note.** "Put three key points at the top of this note" creates an edit proposal. The note changes only after you say "confirm". Say "undo" to restore the previous version.
- **Works away from the screen.** Two modes:
  - **Mode A (at screen):** sources and edit proposals are shown in the side panel.
  - **Mode B (away from screen):** it only says note names, and it reads a short summary of an edit instead of the full text.
  - Say "I'm leaving the screen" to switch to mode B, and "I'm back" to switch to mode A, or press the mode icon at the top right of the side panel.
- **Creates and renames notes.** "Make a note called Trip ideas" or "Rename this note to Weekly Sync 2.4" creates a proposal, handled like an edit: nothing changes until you say "confirm". A rename keeps the note in its folder. Before it writes an `[[internal link]]`, it checks that the note exists.
- **Adds quick thoughts to your daily note.** One tap, speak, done. See [Quick thoughts](#quick-thoughts).
- **Saves the conversation as a note.** Press the save button at the top right of the side panel, or run **Talk to Vault: Save conversation as note**. It works during a session and after it ends, until the next session starts.
- **Keeps private folders private.** Notes in excluded folders are never searched, read, edited, or sent.
- **Handles mixed languages.** It answers in the language you speak, including Chinese mixed with English. Note names and terms are kept as written.

## Roles

Use the **Role** menu at the top of the side panel to choose who you are talking to before starting a session (the selector is locked while a session is running):

- **Vault assistant** (default): answers strictly from your vault in the language you speak.
- **English Coach** (built-in read-only template): conversational English coach that speaks English, corrects key mistakes, hides AI subtitles by default (with a per-row **Show** button), and uses a 2-second pause timeout.
- **Custom roles**: add, copy from templates, edit, or delete roles under **Settings → Talk to Vault → Roles**. Each role configures **Name**, **Icon**, **Rules**, **Show subtitles**, and **Pause seconds** (leave empty for Gemini's default). Edit safety (requiring `"confirm"` / 「確認」) and excluded folders apply to all roles.

## Quick thoughts

For ideas you have while walking. Run **Talk to Vault: Add a quick thought to daily note**, press **Quick thought** in the side panel, or click the calendar icon in the ribbon, and speak. You don't say "confirm".

- Each thought becomes one new line at the end of today's daily note, such as `- 14:05 Call Amy about the trip`. You can say several, one after another.
- **To finish:** tap the notice on the screen, press the same button again, or stay silent for a minute. On a phone, switching to another app also finishes it. Words that Gemini has not saved by then are added as they were heard.
- **To undo:** say "undo", press **Undo** in the notice, or run **Talk to Vault: Undo last quick thought**. Only that line is removed. If you changed the line, it is left alone. After Obsidian restarts, use **Restore a note from a backup** instead.
- **Which note:** the folder, date format, and template from Obsidian's **Daily notes** settings, or from the Periodic Notes plugin if it handles your daily notes. If today's note does not exist yet, it is created.
- **What it can't do:** in this mode the assistant can only add a line to that note and take back a line it added. It cannot read, change, or create other notes. If your daily notes are in an excluded folder, quick thoughts are refused.

On a phone, you can put the command one tap away: add it to the navigation bar, or set it as the **Pull-down command**, both under **Settings → Interface**.

## Edit safety

This section is about voice sessions. [Quick thoughts](#quick-thoughts) are the only writes without a confirmation.

- An edit, a new note, or a rename is a proposal first. In mode A the side panel shows it as a diff: added lines in green, removed lines in red and struck through, and unchanged parts folded. The whole new note is one click away.
- You can also press **Confirm and save** (or **Confirm and create**, **Confirm and rename**) or **Cancel** under the proposal instead of speaking. Cancel withdraws the proposal, so a later "confirm" cannot apply it.
- Each proposal counts the lines it removes. The assistant says the number in both modes, and an edit that deletes a large part of the note is flagged with a warning before you confirm.
- The note is written only after you say "confirm" (確認 or 确认 also work) on its own. A sentence that only contains the word, such as "don't confirm" or 「我想確認一下」, does not count, and neither does saying it before the proposal exists.
- Each proposal can be applied once.
- If the note changed since the proposal was made, the edit is refused.
- Before each write, the old version is saved in the plugin folder (`.obsidian/plugins/talk-to-vault/backups/`). Backups are kept for 7 days.
- "Undo" restores the last edit made in the current session. If the note was changed after that edit, undo is refused so your later changes are not overwritten.
- After a session has ended, run **Talk to Vault: Restore a note from a backup** from the command palette. Pick a backup, check the diff, and press Restore. The note's current content is backed up first, so a restore can be reversed the same way.

## Requirements

- Obsidian 1.11.4 or later, on desktop. Mobile is experimental.
- A Google account and a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey). Google has a free tier with usage limits. Paid usage is billed to your Google account under Google's terms.
- A microphone, and permission for Obsidian to use it.

## Installation

1. In Obsidian, open **Settings → Community plugins** and select **Browse**.
2. Search for **Talk to Vault**, then select **Install**.
3. Select **Enable**.

## Setup

Open **Settings → Talk to Vault**. If you have never used an API key, follow the steps under **New to API keys?**:

1. Get a key from [Google AI Studio](https://aistudio.google.com/apikey).
2. Paste it into **Gemini API key** and click **Save and test**.

On Google's free tier, Google may use what you say and the notes the assistant reads to improve its products. On the paid tier, it does not.

| Setting | What it does |
|---|---|
| **Gemini API key** | Paste your key. Obsidian keeps it in its secret storage. |
| **Advanced → Use an existing secret** | Pick a secret that already holds your key. |
| **Advanced → Model** | The Gemini Live model. Default: `gemini-live-1`. |
| **Excluded folders** | One folder path per line, not case-sensitive. Type in **Add folder…** to pick a folder from your vault. Notes in these folders are never searched, read, or edited. Changes apply right away, also during a voice session. |
| **Save conversation → Body style** | **Callout** or **Plain**. The note is named `Voice chat YYYY-MM-DD HHmm` and goes to the folder set in **Files and links → Default location for new notes**. |
| **Save conversation → Frontmatter template** | Leave empty for no frontmatter. Variables: `{{date}}`, `{{time}}`, `{{role}}`, `{{mode}}`, `{{sources}}`. |

## Usage

1. Press **Start** in the side panel, click the microphone icon in the left ribbon, or run **Talk to Vault: Start or stop voice session** from the command palette.
2. Talk. The side panel and the status bar show what it is doing right now ("Listening", "Searching notes...", "Thinking...", "Speaking"), and the mic icon is coloured while the microphone is on. The panel also shows the mode, the sources, any edit proposal, and the transcript.
3. To stop, press the stop button, click the icon again, run the command again, or say goodbye.
4. To pause and resume the same conversation, press the pause/play button in the side panel or run **Talk to Vault: Pause or resume voice session** (pauses longer than 1 hour cannot be resumed).

Gemini closes each connection after about 10 minutes. The plugin then reconnects and resumes the same conversation, so a pending edit proposal and the undo history are kept. The panel shows "Reconnecting..." for a moment.

If you are silent for 2 minutes, it asks whether you want to end the session. If you are still silent 10 seconds after it finishes asking, the session ends.

## Network use and privacy

This plugin uses one remote service: **the Google Gemini API** (`generativelanguage.googleapis.com`). It is needed because the voice conversation is generated by Gemini.

During a voice session, the plugin sends:

- Your microphone audio.
- The assistant's instructions, including today's date and the current mode.
- Results of the tools the assistant calls: note names, paths and search snippets, the **full text of notes it reads**, the path of the current note, and the full new and old content of any edit proposal.

A quick thought sends only your microphone audio and a short instruction. No note names or note content are sent.

The plugin does not send:

- Notes in excluded folders.
- Your vault as a whole. Only the notes and snippets the assistant needs are sent.
- Anything when no session or quick thought is running. The microphone is used only during one.

Other details:

- **API key:** kept in Obsidian's secret storage and sent only to Google. The plugin's `data.json` stores only the secret's name, not the key.
- **No telemetry.** The plugin has no backend and collects no data. Nothing is sent to the plugin author.
- Google's handling of the data sent to the Gemini API is described in the [Gemini API terms](https://ai.google.dev/gemini-api/terms).

## Limitations

- Search is by keyword, not by meaning. A question with words that do not appear in the note may not find it.
- Speech recognition can mishear names and terms.
- The model decides what to search and what to write. Check edit proposals before you confirm them.
- Mobile is experimental and not fully tested. Keep Obsidian in the foreground during a session: the system can cut the microphone or the connection when the app is in the background.

## Development

```bash
npm install
npm test        # node --test on tests/*.test.ts
npm run build   # type check and bundle src/ into main.js
npm run link    # symlink main.js, manifest.json, and styles.css into test-vault/
```

Most tests and `npm run link` use a local `test-vault/`, which is not included in the repository. `tests/capture.test.ts` runs without it. [`docs/acceptance-m1.md`](docs/acceptance-m1.md) lists the manual acceptance cases.

## License

[MIT](LICENSE)
