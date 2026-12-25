// Quick thought: one tap, speak, and the words go into today's daily note without a "confirm".
// The model has two tools here, both limited in code to that note (see tools/daily.ts). It cannot
// search, read, edit, create or rename notes, and no note content is sent to Gemini.

import type { DailyEntry, DailyNoteWriter } from "../tools/daily.ts";
import type { GeminiFunctionDeclaration } from "./dispatch.ts";
import { LiveSession } from "./gemini-live.ts";
import type { LiveSessionOptions, SessionDispatcher } from "./gemini-live.ts";

const PAUSE_SECONDS = 2; // people pause while thinking out loud
// Long enough for one long thought: some models send the transcript only after the speech ends.
const IDLE_MS = 60_000;

export const CAPTURE_TOOLS: readonly GeminiFunctionDeclaration[] = [
  {
    name: "add_thought",
    description: "Add what the user just said to today's daily note as one new line. Saves right away.",
    parameters: {
      type: "OBJECT",
      properties: {
        text: { type: "STRING", description: "The user's words, without a time or a bullet." },
      },
      required: ["text"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "undo_last_thought",
    description: "Take back the last line added in this session. Only when the user asks to undo.",
    parameters: { type: "OBJECT", properties: {} },
    behavior: "BLOCKING",
  },
];

/** Speech recognition may answer in either script, so say which one this user's devices use. */
export function chineseScript(languages: readonly string[]): "Traditional" | "Simplified" {
  const zh = languages.find((l) => /^zh/i.test(l));
  return zh && !/^zh.*(tw|hk|mo|hant)/i.test(zh) ? "Simplified" : "Traditional";
}

export function buildCapturePrompt(languages: readonly string[]): string {
  return [
    "You take dictation. The user says a thought out loud, often while walking, and you save it to their daily note.",
    "1. When the user finishes a thought, call add_thought with their own words. Drop filler words, false starts and repeats, fix obvious speech recognition slips, and add punctuation. Never summarize, shorten, answer, translate, or add anything they did not say.",
    `2. Keep the language they speak, including Chinese mixed with English terms. Write Chinese in ${chineseScript(languages)} Chinese.`,
    "3. A question or a request in the speech (for example \"remind me to call Amy\") is still a thought: save the words, don't act on them or answer.",
    "4. After add_thought returns ok, say only one or two words in the user's language, such as \"Saved\" or 「記下了」. Never say it is saved before that. If it returns an error, say it was not saved.",
    "5. If the user asks to undo (\"undo\", 「復原」, 「刪掉剛剛那句」), call undo_last_thought and say what happened in a few words.",
    "6. If they only say they are done or thank you, save nothing.",
  ].join("\n");
}

// Said to the assistant, not a thought. Matched against everything still unsaved, as a whole.
const NOT_A_THOUGHT_RE =
  /^(?:嗯|啊|呃|um|uh|hmm|好的?|好了|ok(?:ay)?|就這樣|就这样|沒了|没了|完成|結束|结束|謝謝你?|谢谢你?|thanks|thankyou|done|thatsall|thatsit|bye|undo|復原|复原|取消)+$/;

function isThought(text: string): boolean {
  const compact = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  return compact !== "" && !NOT_A_THOUGHT_RE.test(compact);
}

export interface CaptureEvents {
  onAdded(entry: DailyEntry): void;
  onUndone(entry: DailyEntry): void;
  /** The words could not be written, so show them to the user instead of losing them. */
  onNotSaved(text: string, reason: string): void;
}

/** Runs the two capture tools, and keeps the user's words until they are in the note. */
export class CaptureDispatcher implements SessionDispatcher {
  readonly replyLanguage = null;
  /** The transcript can arrive a little after the tool call that uses it. */
  speechWaitMs = 1500;
  lastEventAt = Date.now();

  private readonly note: DailyNoteWriter;
  private readonly events: CaptureEvents;
  /** Transcript not yet covered by a line in the note. */
  private unsaved = "";
  private heardSinceLastCall = false;
  private handledThisTurn = false;
  /** Lines added in this session: the only ones the user can undo by voice. */
  private readonly entries: DailyEntry[] = [];
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(note: DailyNoteWriter, events: CaptureEvents) {
    this.note = note;
    this.events = events;
  }

  get hasUnsaved(): boolean {
    return isThought(this.unsaved);
  }

  onInputTranscription(text: string): void {
    this.unsaved += text;
    if (text.trim()) this.heardSinceLastCall = true;
    this.lastEventAt = Date.now();
  }

  onTurnComplete(): void {
    // Late transcript of words the model already saved in this turn.
    if (this.handledThisTurn) this.unsaved = "";
    this.handledThisTurn = false;
  }

  /** The user spoke over the reply: what follows is a new thought. */
  onInterrupted(): void {
    this.handledThisTurn = false;
  }

  /** Nothing to stop here. PR 1 makes LiveSession call this on every dispatcher. */
  dispose(): void {}

  async call(name: string, args: Record<string, unknown> = {}): Promise<object> {
    if (name !== "add_thought" && name !== "undo_last_thought") return { error: "unknown_tool" };
    return await this.enqueue(async () => {
      await this.waitForSpeech();
      if (this.closed) return { error: "session_ended" };
      const heard = this.heardSinceLastCall;
      this.heardSinceLastCall = false;
      try {
        if (name === "add_thought") {
          return await this.add(typeof args.text === "string" ? args.text : "");
        }
        // Undo removes text, so the model can't do it unless the user has just said something.
        return heard ? await this.undo() : { error: "nothing_said" };
      } finally {
        this.lastEventAt = Date.now();
      }
    });
  }

  /** Writes what the user said but the model never saved, word for word. Nothing is written after this. */
  async flush(): Promise<void> {
    await this.enqueue(async () => {
      this.closed = true;
      if (this.hasUnsaved) await this.add(this.unsaved);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async waitForSpeech(): Promise<void> {
    const deadline = Date.now() + this.speechWaitMs;
    while (!this.heardSinceLastCall && Date.now() < deadline) {
      await new Promise((r) => window.setTimeout(r, 50));
    }
  }

  // Results sent to the model say only whether it worked, not where the note is or what is in it.
  private async add(text: string): Promise<{ ok: true } | { error: string }> {
    if (!text.trim()) return { error: "empty" };
    const covered = this.unsaved.length;
    this.handledThisTurn = true;
    const result = await this.note.add(text).catch(toError);
    // Words that came in during the write belong to the next thought.
    this.unsaved = this.unsaved.slice(covered);
    if ("error" in result) {
      this.events.onNotSaved(text, result.error);
      return { error: "not_saved" };
    }
    this.entries.push(result.entry);
    this.events.onAdded(result.entry);
    return { ok: true };
  }

  private async undo(): Promise<{ ok: true } | { error: string }> {
    const covered = this.unsaved.length;
    this.handledThisTurn = true;
    const entry = this.entries.pop();
    const result = entry
      ? await this.note.undo(entry).catch(toError)
      : ({ error: "nothing_to_undo" } as const);
    this.unsaved = this.unsaved.slice(covered);
    if ("error" in result) return { error: result.error };
    this.events.onUndone(result.entry);
    return { ok: true };
  }
}

function toError(err: unknown): { error: string } {
  return { error: err instanceof Error ? err.message : String(err) };
}

export interface QuickCaptureOptions
  extends Pick<LiveSessionOptions, "apiKey" | "model" | "audio" | "createWebSocket"> {
  note: DailyNoteWriter;
  languages: readonly string[];
  events: CaptureEvents;
  onStatus(status: string): void;
  /** Everything is written. `problem` is set when it ended for a reason other than the user finishing. */
  onEnded(problem: string | null): void;
}

export class QuickCapture {
  /** After "done": how long to wait for Gemini, and how long without news means it has nothing left. */
  finishTimeoutMs = 12_000;
  finishQuietMs = 4000;
  readonly dispatcher: CaptureDispatcher;

  private readonly session: LiveSession;
  private readonly options: QuickCaptureOptions;
  private finishing = false;

  constructor(options: QuickCaptureOptions) {
    this.options = options;
    this.dispatcher = new CaptureDispatcher(options.note, options.events);
    this.session = new LiveSession({
      apiKey: options.apiKey,
      model: options.model,
      audio: options.audio,
      createWebSocket: options.createWebSocket,
      initialMode: "B",
      dispatcher: this.dispatcher,
      purpose: {
        systemPrompt: buildCapturePrompt(options.languages),
        tools: CAPTURE_TOOLS,
        pauseSeconds: PAUSE_SECONDS,
        idleMs: IDLE_MS,
        onIdle: () => void this.finish(),
      },
      onStatus: (status) => this.showStatus(status),
      onActivity: (kind, label) => this.showStatus(kind === "working" ? "Saving..." : label),
      onTranscript: () => {},
      onInterrupted: () => this.dispatcher.onInterrupted(),
      onEnded: (reason) => void this.ended(this.finishing ? null : reason),
    });
  }

  async start(): Promise<void> {
    await this.session.start();
  }

  /** The user is done: turn the microphone off, let Gemini save the last words, then end. */
  async finish(): Promise<void> {
    if (this.finishing) return;
    this.finishing = true;
    this.options.onStatus("Saving...");
    this.session.endInput();
    const start = Date.now();
    this.dispatcher.lastEventAt = start;
    while (Date.now() - start < this.finishTimeoutMs) {
      const quiet = Date.now() - this.dispatcher.lastEventAt >= this.finishQuietMs;
      if (quiet && !this.dispatcher.hasUnsaved && this.session.isReady()) break;
      await new Promise((r) => window.setTimeout(r, 50));
    }
    this.session.stop("Finished");
  }

  /** The app may be suspended any moment, so save what was heard while there is time. */
  onBackground(): void {
    // Before the first connection, the system's microphone prompt can also hide the app.
    if (this.session.isReady()) this.finishNow();
  }

  /** Ends at once and saves the words heard so far. */
  finishNow(): void {
    this.finishing = true;
    this.session.stop("Finished");
  }

  private showStatus(status: string): void {
    if (!this.finishing) this.options.onStatus(status);
  }

  private async ended(problem: string | null): Promise<void> {
    await this.dispatcher.flush();
    this.options.onEnded(problem);
  }
}
