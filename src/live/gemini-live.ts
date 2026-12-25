import { VoiceAudio } from "./audio.ts";
import { TOOL_DECLARATIONS } from "./dispatch.ts";
import type { GeminiFunctionDeclaration } from "./dispatch.ts";
import { describeClose, describeMicError } from "./errors.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { VoiceMode } from "./prompt.ts";
import { normalizePauseSeconds } from "../roles.ts";
import type { Role } from "../roles.ts";

const WS_BASE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const SILENCE_PROMPT_MS = 120_000;
// Reconnects allowed in a row without a successful setup in between, so a broken handle cannot loop.
const MAX_RECONNECT_ATTEMPTS = 2;
const WS_CONNECTING = 0;
const WS_OPEN = 1;
const SILENCE_END_MS = 10_000;
const SILENCE_REPLY_TIMEOUT_MS = 30_000;
const BACKGROUND_RECONNECT_MS = 15_000;
const MAX_PAUSE_MS = 55 * 60_000;
const SILENCE_SYSTEM_MESSAGE =
  "(System message: the user has been silent for 2 minutes. Only ask the user, in their language, whether they want to end the session.)";
const SILENCE_SYSTEM_MESSAGE_ROLE =
  "(System message: the user has been silent for 2 minutes. Only ask the user, in the language you are currently speaking, whether they want to end the session.)";

/** The parts of VoiceAudio that LiveSession uses; tests pass a fake. */
export interface SessionAudio {
  setIdleListener?(listener: (() => void) | null): void;
  preparePlayback(): void;
  startCapture(onAudioBase64: (b64: string) => void): Promise<void>;
  enqueuePcm16Base64(b64: string): void;
  stopPlayback(): void;
  /** Tries to revive audio after the app was in the background; false if it cannot capture or play. */
  recover?(): Promise<boolean>;
  cancelRecover?(): void;
  stop(): void;
}

/** What LiveSession needs from whatever runs the model's tool calls. */
export interface SessionDispatcher {
  readonly replyLanguage: string | null;
  onInputTranscription(text: string): void;
  onTurnComplete(): void;
  call(name: string, args: Record<string, unknown>): Promise<object>;
}

/** Turns a session into a single-purpose one: its own instructions and tools instead of the vault's. */
export interface SessionPurpose {
  systemPrompt: string;
  tools: readonly GeminiFunctionDeclaration[];
  pauseSeconds: number;
  /** Called when the user has said nothing for this long, instead of asking whether to end. */
  idleMs: number;
  onIdle: () => void;
}

export type ActivityKind = "listening" | "working" | "speaking";

/** What the panel says while a tool runs. */
export function toolActivityLabel(toolName: string): string {
  switch (toolName) {
    case "search_titles":
    case "search_content":
    case "read_note":
    case "get_links":
      return "Searching notes...";
    case "propose_edit":
      return "Preparing the edit...";
    case "apply_edit":
      return "Saving the edit...";
    case "undo_last_edit":
      return "Undoing...";
    case "open_note":
      return "Opening the note...";
    default:
      return "Working...";
  }
}

export interface LiveSessionOptions {
  /** Live activity for the panel: listening, a tool running, or speaking. */
  onActivity?: (kind: ActivityKind, label: string) => void;
  /** For tests: replaces the microphone and speaker. */
  audio?: SessionAudio;
  /** For tests: replaces the WebSocket constructor. */
  createWebSocket?: (url: string) => WebSocket;
  apiKey: string;
  model: string;
  initialMode: VoiceMode;
  getMode?: () => VoiceMode;
  role?: Role | null;
  dispatcher: SessionDispatcher;
  /** Also starts the microphone right away and keeps what is said while connecting. */
  purpose?: SessionPurpose;
  onStatus: (status: string) => void;
  onTranscript: (speaker: "user" | "ai", text: string) => void;
  onTurnComplete?: () => void;
  onInterrupted?: () => void;
  /** When true, reconnects defer opening a socket until `onForeground()`. */
  shouldDeferReconnect?: () => boolean;
  /** `connectionLost` is true when an established connection to Gemini was lost. */
  onEnded: (reason: string, connectionLost: boolean) => void;
}

interface GeminiFunctionCall {
  id: string;
  name: string;
  args?: Record<string, unknown>;
}

interface GeminiServerMessage {
  setupComplete?: unknown;
  goAway?: { timeLeft?: string };
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
  toolCall?: { functionCalls?: GeminiFunctionCall[] };
  toolCallCancellation?: { ids?: string[] };
  serverContent?: {
    interrupted?: boolean;
    turnComplete?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    modelTurn?: {
      parts?: Array<{
        inlineData?: { mimeType?: string; data?: string };
      }>;
    };
  };
}

function normalizeModelName(model: string): string {
  const trimmed = model.trim() || "gemini-live-1";
  return trimmed.startsWith("models/") ? trimmed : `models/${trimmed}`;
}

async function decodeWsPayload(data: unknown): Promise<string> {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof Blob) {
    return await data.text();
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  return String(data);
}

function isAudioPayload(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const rt = (payload as { realtimeInput?: unknown }).realtimeInput;
  return typeof rt === "object" && rt !== null && "audio" in rt;
}

export class LiveSession {
  private readonly options: LiveSessionOptions;
  private readonly audio: SessionAudio;
  private ws: WebSocket | null = null;
  private setupDone = false;
  private ready = false;
  private pending: unknown[] = [];
  /** Latest handle from sessionResumptionUpdate; lets a new connection continue the same conversation. */
  private resumeHandle: string | null = null;
  private reconnecting = false;
  private reconnectDeferred = false;
  private hiddenAt: number | null = null;
  /** True from goAway until the new connection is opened, while in-flight tool calls finish. */
  private awaitingHandover = false;
  private reconnectAttempts = 0;
  private stopped = false;
  private paused = false;
  private pausedAt: number | null = null;
  private captureNeeded = false;
  private silenceTimer: number | null = null;
  private silenceEndTimer: number | null = null;
  private awaitingSilenceReply = false;
  private readonly cancelledToolCallIds = new Set<string>();
  private messageQueue: Promise<void> = Promise.resolve();
  private toolQueue: Promise<void> = Promise.resolve();

  private activity: ActivityKind | null = null;

  constructor(options: LiveSessionOptions) {
    this.options = options;
    this.audio = options.audio ?? new VoiceAudio();
    this.audio.setIdleListener?.(() => {
      if (this.activity === "speaking") this.setActivity("listening");
    });
  }

  private setActivity(kind: ActivityKind, label?: string): void {
    if (this.stopped || this.paused) return;
    const text = label ?? (kind === "listening" ? "Listening" : kind === "speaking" ? "Speaking" : "Working...");
    if (this.activity === kind && kind !== "working") return;
    this.activity = kind;
    this.options.onActivity?.(kind, text);
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    this.audio.preparePlayback();
    this.options.onStatus("Connecting...");
    this.connect();
    if (this.options.purpose && !this.stopped) await this.startAudioCapture();
  }

  /** True once Gemini has accepted the session and it is not reconnecting. */
  isReady(): boolean {
    return this.ready;
  }

  /** Turns the microphone off but keeps the connection, so Gemini can finish what it already heard. */
  endInput(): void {
    if (this.stopped) return;
    this.clearSilenceTimers();
    this.audio.stop();
    this.sendJson({ realtimeInput: { audioStreamEnd: true } });
  }

  /** Ends the session if the system took the microphone or speaker away, instead of showing "Listening". */
  async checkAudio(): Promise<void> {
    if (this.stopped || this.paused || !this.audio.recover) return;
    if (!(await this.audio.recover())) this.stop("The microphone or speaker stopped working. Tap Start to talk again.");
  }

  onBackground(): void {
    if (this.stopped || this.paused) return;
    this.audio.cancelRecover?.();
    this.hiddenAt = Date.now();
  }

  onForeground(): void {
    const hiddenAt = this.hiddenAt;
    this.hiddenAt = null;
    if (this.stopped || this.paused) return;

    if (this.reconnectDeferred) {
      this.reconnectDeferred = false;
      this.reconnectAttempts++;
      this.toolQueue = this.toolQueue
        .then(() => this.reconnect())
        .catch((err) => {
          this.stop(`Could not reconnect to Gemini: ${String(err)}`, true);
        });
      return;
    }

    if (
      !this.reconnecting &&
      hiddenAt !== null &&
      Date.now() - hiddenAt >= BACKGROUND_RECONNECT_MS &&
      this.canResume()
    ) {
      this.scheduleReconnect();
    }
  }

  private connect(): void {
    this.ready = false;
    const url = `${WS_BASE_URL}?key=${encodeURIComponent(this.options.apiKey)}`;
    let ws: WebSocket;
    try {
      ws = this.options.createWebSocket ? this.options.createWebSocket(url) : new WebSocket(url);
    } catch (err) {
      this.stop(`Could not open a connection to Gemini: ${String(err)}`);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.stopped || ws !== this.ws) {
        ws.close();
        return;
      }
      const setup: Record<string, unknown> = {
        model: normalizeModelName(this.options.model),
        generationConfig: {
          responseModalities: ["AUDIO"],
        },
        systemInstruction: {
          parts: [
            {
              text:
                this.options.purpose?.systemPrompt ??
                buildSystemPrompt(
                  this.options.getMode?.() ?? this.options.initialMode,
                  undefined,
                  this.options.role,
                ),
            },
          ],
        },
        tools: [{ functionDeclarations: this.options.purpose?.tools ?? TOOL_DECLARATIONS }],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: {
          slidingWindow: {},
        },
        // An empty object asks the server for resumption handles; a handle resumes the session.
        sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
      };
      const pauseSeconds = normalizePauseSeconds(
        this.options.purpose?.pauseSeconds ?? this.options.role?.pauseSeconds,
      );
      if (pauseSeconds !== null) {
        setup.realtimeInputConfig = {
          automaticActivityDetection: {
            silenceDurationMs: Math.round(pauseSeconds * 1000),
          },
        };
      }
      ws.send(JSON.stringify({ setup }));
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (ws !== this.ws) return;
      this.messageQueue = this.messageQueue
        .then(() => this.handleMessage(ev.data))
        .catch((err) => {
          console.error("[talk-to-vault] Failed handling WS message:", err);
        });
    };

    ws.onerror = () => {
      if (!this.stopped && ws === this.ws && !this.reconnecting) {
        this.options.onStatus("WebSocket connection error");
      }
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.stopped || ws !== this.ws) return;
      // During a goAway handover the old connection may close before the tool queue drains.
      if (this.awaitingHandover) return;
      const summary = describeClose(ev.code, ev.reason ?? "", this.options.model);
      // A resumed connection that closes before setupComplete counts as a failed attempt.
      this.reconnecting = false;
      if (this.canResume()) {
        console.warn(`[talk-to-vault] ${summary}; resuming the session.`);
        this.scheduleReconnect();
        return;
      }
      const connectionLost =
        this.setupDone && (ev.code === 1001 || ev.code === 1006 || ev.code === 1012);
      this.stop(summary, connectionLost);
    };
  }

  private shouldDeferReconnect(): boolean {
    return this.options.shouldDeferReconnect?.() ?? false;
  }

  private canResume(): boolean {
    if (!this.setupDone || this.resumeHandle === null) return false;
    return this.shouldDeferReconnect() || this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS;
  }

  /**
   * Opens a new connection with the latest resumption handle once in-flight tool calls finish, so
   * the conversation, the pending edit proposal and the undo history all carry over.
   */
  private scheduleReconnect(): void {
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.awaitingHandover = true;
    this.clearSilenceTimers();
    this.awaitingSilenceReply = false;
    if (!this.shouldDeferReconnect()) {
      this.reconnectAttempts++;
    }
    this.options.onStatus("Reconnecting...");
    this.toolQueue = this.toolQueue
      .then(() => this.reconnect())
      .catch((err) => {
        this.stop(`Could not reconnect to Gemini: ${String(err)}`, true);
      });
  }

  canPause(): boolean {
    return (
      !this.stopped &&
      !this.paused &&
      this.setupDone &&
      this.resumeHandle !== null &&
      !this.reconnecting
    );
  }

  isPaused(): boolean {
    return this.paused;
  }

  pause(): void {
    if (!this.canPause()) return;
    this.paused = true;
    this.pausedAt = Date.now();
    this.clearSilenceTimers();
    this.awaitingSilenceReply = false;
    this.audio.stop();
    this.ready = false;
    this.closeSocket("client pause");
    this.options.dispatcher.onTurnComplete();
    this.options.onTurnComplete?.();
    this.activity = null;
    this.options.onStatus("Paused");
  }

  resume(): void {
    if (this.stopped || !this.paused) return;
    if (this.pausedAt !== null && Date.now() - this.pausedAt > MAX_PAUSE_MS) {
      this.stop("Paused for too long, so Gemini no longer keeps this conversation. Tap Start to talk again.");
      return;
    }
    this.paused = false;
    this.pausedAt = null;
    this.reconnecting = true;
    this.captureNeeded = true;
    this.reconnectAttempts = 0;
    this.audio.preparePlayback();
    this.options.onStatus("Reconnecting...");
    this.connect();
  }

  private closeSocket(reason: string): void {
    const old = this.ws;
    this.ws = null;
    if (!old) return;
    old.onopen = null;
    old.onmessage = null;
    old.onerror = null;
    old.onclose = null;
    if (old.readyState === WS_OPEN || old.readyState === WS_CONNECTING) {
      try {
        old.close(1000, reason);
      } catch {
        // Ignore close errors during handover.
      }
    }
  }

  private async startAudioCapture(): Promise<boolean> {
    // A reconnect can open a new socket while the microphone starts; that socket's setupComplete
    // then finishes the setup, so this one must not mark the session ready.
    const ws = this.ws;
    try {
      await this.audio.startCapture((b64) => {
        this.sendJson({
          realtimeInput: {
            audio: {
              data: b64,
              mimeType: "audio/pcm;rate=16000",
            },
          },
        });
      });
      return !this.stopped && !this.paused && this.ws === ws;
    } catch (err) {
      this.stop(describeMicError(err));
      return false;
    }
  }

  private reconnect(): void {
    if (this.stopped) return;
    if (this.shouldDeferReconnect()) {
      this.reconnectDeferred = true;
      return;
    }
    this.awaitingHandover = false;
    this.options.dispatcher.onTurnComplete();
    this.options.onTurnComplete?.();
    this.ready = false;
    this.closeSocket("client reconnect");
    this.connect();
  }

  private async handleMessage(rawData: unknown): Promise<void> {
    if (this.stopped || this.paused) return;
    const raw = await decodeWsPayload(rawData);
    let msg: GeminiServerMessage;
    try {
      msg = JSON.parse(raw) as GeminiServerMessage;
    } catch (err) {
      console.warn("[talk-to-vault] Non-JSON message from Gemini Live:", err);
      return;
    }

    if (msg.sessionResumptionUpdate) {
      const { newHandle, resumable } = msg.sessionResumptionUpdate;
      if (resumable && newHandle) {
        this.resumeHandle = newHandle;
      }
    }

    if (msg.setupComplete !== undefined && this.setupDone && this.reconnecting) {
      // Resumed connection: the microphone is still running unless returning from a pause.
      if (this.captureNeeded) {
        this.captureNeeded = false;
        if (!(await this.startAudioCapture())) return;
      }
      this.reconnecting = false;
      this.reconnectAttempts = 0;
      this.ready = true;
      this.flushPending();
      this.options.onStatus("In session");
      this.activity = null;
      this.setActivity("listening");
      this.resetSilenceTimer();
      return;
    }

    if (msg.setupComplete !== undefined && !this.setupDone) {
      this.setupDone = true;
      this.ready = true;
      this.flushPending();
      if (!this.options.purpose && !(await this.startAudioCapture())) return;
      this.options.onStatus("In session");
      this.setActivity("listening");
      this.resetSilenceTimer();
      return;
    }

    if (msg.goAway) {
      if (this.canResume()) {
        this.scheduleReconnect();
        return;
      }
      this.stop("Gemini ended the session because the connection reached its time limit. Start a new session to continue.", true);
      return;
    }

    if (msg.toolCallCancellation?.ids) {
      for (const id of msg.toolCallCancellation.ids) {
        this.cancelledToolCallIds.add(id);
      }
    }

    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted === true) {
        this.audio.stopPlayback();
        this.setActivity("listening");
        this.options.onInterrupted?.();
      }

      const inputText = sc.inputTranscription?.text;
      if (typeof inputText === "string" && inputText.length > 0) {
        if (inputText.trim().length > 0) {
          this.resetSilenceTimer();
        }
        this.options.dispatcher.onInputTranscription(inputText);
        this.options.onTranscript("user", inputText);
      }

      const outputText = sc.outputTranscription?.text;
      if (typeof outputText === "string" && outputText.length > 0) {
        this.options.onTranscript("ai", outputText);
      }

      if (sc.modelTurn?.parts) {
        for (const part of sc.modelTurn.parts) {
          const data = part.inlineData?.data;
          if (data) {
            this.audio.enqueuePcm16Base64(data);
            this.setActivity("speaking");
          }
        }
      }

      if (sc.turnComplete) {
        if (this.activity === "working") this.setActivity("listening");
        this.options.dispatcher.onTurnComplete();
        this.options.onTurnComplete?.();
        if (this.awaitingSilenceReply) {
          this.awaitingSilenceReply = false;
          if (this.silenceEndTimer !== null) {
            window.clearTimeout(this.silenceEndTimer);
            this.silenceEndTimer = null;
          }
          this.silenceEndTimer = window.setTimeout(() => {
            if (!this.stopped) {
              this.stop("Session ended after silence timeout");
            }
          }, SILENCE_END_MS);
        }
      }
    }

    if (msg.toolCall?.functionCalls && msg.toolCall.functionCalls.length > 0) {
      const calls = msg.toolCall.functionCalls;
      this.toolQueue = this.toolQueue
        .then(() => this.handleToolCalls(calls))
        .catch((err) => {
          console.error("[talk-to-vault] Failed handling tool calls:", err);
        });
    }
  }

  private async handleToolCalls(calls: GeminiFunctionCall[]): Promise<void> {
    const functionResponses: Array<{
      id: string;
      name: string;
      response: { result: object; replyLanguage?: string };
    }> = [];
    const lang = this.options.role ? null : this.options.dispatcher.replyLanguage;
    const replyLanguage = lang
      ? `The user is speaking ${lang}. Reply in ${lang}, whatever language this result is in.`
      : undefined;

    for (const fc of calls) {
      if (this.stopped) return;
      if (this.cancelledToolCallIds.has(fc.id)) {
        this.cancelledToolCallIds.delete(fc.id);
        continue;
      }

      this.setActivity("working", toolActivityLabel(fc.name));
      const result = await this.options.dispatcher.call(fc.name, fc.args ?? {});
      if (this.stopped) return;

      if (this.cancelledToolCallIds.has(fc.id)) {
        this.cancelledToolCallIds.delete(fc.id);
        continue;
      }

      functionResponses.push({
        id: fc.id,
        name: fc.name,
        response: replyLanguage ? { result, replyLanguage } : { result },
      });
    }

    if (functionResponses.length > 0 && !this.stopped) {
      this.sendJson({
        toolResponse: { functionResponses },
      });
    }
    // The model answers next; turnComplete or its speech moves the status on.
    if (this.activity === "working") this.setActivity("working", "Thinking...");
  }

  /** Tells the model about something the user did outside the conversation, such as a button press. */
  sendSystemText(text: string): void {
    this.sendJson({ realtimeInput: { text } });
  }

  private resetSilenceTimer(): void {
    this.clearSilenceTimers();
    this.awaitingSilenceReply = false;
    if (this.stopped) return;

    const purpose = this.options.purpose;
    if (purpose) {
      this.silenceTimer = window.setTimeout(() => purpose.onIdle(), purpose.idleMs);
      return;
    }

    this.silenceTimer = window.setTimeout(() => {
      if (this.stopped) return;
      this.awaitingSilenceReply = true;
      this.sendJson({
        realtimeInput: {
          text: this.options.role ? SILENCE_SYSTEM_MESSAGE_ROLE : SILENCE_SYSTEM_MESSAGE,
        },
      });
      this.silenceEndTimer = window.setTimeout(() => {
        if (!this.stopped) {
          this.stop("Gemini stopped responding. Start a new session to continue.", true);
        }
      }, SILENCE_REPLY_TIMEOUT_MS);
    }, SILENCE_PROMPT_MS);
  }

  private clearSilenceTimers(): void {
    if (this.silenceTimer !== null) {
      window.clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.silenceEndTimer !== null) {
      window.clearTimeout(this.silenceEndTimer);
      this.silenceEndTimer = null;
    }
  }

  private flushPending(): void {
    while (
      this.pending.length > 0 &&
      !this.stopped &&
      this.ready &&
      this.ws &&
      this.ws.readyState === WS_OPEN
    ) {
      const payload = this.pending.shift();
      this.ws.send(JSON.stringify(payload));
    }
  }

  private sendJson(payload: unknown): void {
    if (this.stopped) return;
    if (!this.ready || !this.ws || this.ws.readyState !== WS_OPEN) {
      if (!isAudioPayload(payload) || this.options.purpose) {
        this.pending.push(payload);
      }
      return;
    }
    this.ws.send(JSON.stringify(payload));
  }

  stop(reason = "Session ended", connectionLost = false): void {
    if (this.stopped) return;
    this.stopped = true;
    this.paused = false;
    this.pausedAt = null;
    this.captureNeeded = false;
    this.ready = false;
    this.reconnectDeferred = false;
    this.hiddenAt = null;
    this.pending = [];
    this.clearSilenceTimers();
    this.audio.stop();

    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
        try {
          ws.close(1000, "client stop");
        } catch {
          // Ignore close errors during teardown.
        }
      }
    }

    this.options.onStatus(reason);
    this.options.onEnded(reason, connectionLost);
  }
}
