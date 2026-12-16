import { VoiceAudio } from "./audio.ts";
import { TOOL_DECLARATIONS } from "./dispatch.ts";
import type { ToolDispatcher } from "./dispatch.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { VoiceMode } from "./prompt.ts";

const WS_BASE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const SILENCE_PROMPT_MS = 120_000;
const SILENCE_END_MS = 10_000;
const SILENCE_SYSTEM_MESSAGE =
  "(System message: the user has been silent for 2 minutes. Only ask the user, in their language, whether they want to end the session.)";

export interface LiveSessionOptions {
  apiKey: string;
  model: string;
  initialMode: VoiceMode;
  dispatcher: ToolDispatcher;
  onStatus: (status: string) => void;
  onTranscript: (speaker: "user" | "ai", text: string) => void;
  onTurnComplete?: () => void;
  onInterrupted?: () => void;
  onEnded: (reason: string) => void;
}

interface GeminiFunctionCall {
  id: string;
  name: string;
  args?: Record<string, unknown>;
}

interface GeminiServerMessage {
  setupComplete?: unknown;
  goAway?: { timeLeft?: string };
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
  const trimmed = model.trim() || "gemini-4-live";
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

export class LiveSession {
  private readonly options: LiveSessionOptions;
  private readonly audio = new VoiceAudio();
  private ws: WebSocket | null = null;
  private setupDone = false;
  private stopped = false;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceEndTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingSilenceReply = false;
  private readonly cancelledToolCallIds = new Set<string>();
  private messageQueue: Promise<void> = Promise.resolve();
  private toolQueue: Promise<void> = Promise.resolve();

  constructor(options: LiveSessionOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    this.audio.preparePlayback();
    this.options.onStatus("Connecting...");

    const url = `${WS_BASE_URL}?key=${encodeURIComponent(this.options.apiKey)}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.stop(`WebSocket failed to open: ${String(err)}`);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.stopped) {
        ws.close();
        return;
      }
      const setupPayload = {
        setup: {
          model: normalizeModelName(this.options.model),
          generationConfig: {
            responseModalities: ["AUDIO"],
          },
          systemInstruction: {
            parts: [{ text: buildSystemPrompt(this.options.initialMode) }],
          },
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          contextWindowCompression: {
            slidingWindow: {},
          },
        },
      };
      ws.send(JSON.stringify(setupPayload));
    };

    ws.onmessage = (ev: MessageEvent) => {
      this.messageQueue = this.messageQueue
        .then(() => this.handleMessage(ev.data))
        .catch((err) => {
          console.error("[talk-to-vault] Failed handling WS message:", err);
        });
    };

    ws.onerror = () => {
      if (!this.stopped) {
        this.options.onStatus("WebSocket connection error");
      }
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.stopped) return;
      const reasonText = ev.reason ? ` (${ev.reason})` : "";
      const summary = `Connection closed: code=${ev.code}${reasonText}`;
      this.stop(summary);
    };
  }

  private async handleMessage(rawData: unknown): Promise<void> {
    if (this.stopped) return;
    const raw = await decodeWsPayload(rawData);
    let msg: GeminiServerMessage;
    try {
      msg = JSON.parse(raw) as GeminiServerMessage;
    } catch (err) {
      console.warn("[talk-to-vault] Non-JSON message from Gemini Live:", err);
      return;
    }

    if (msg.setupComplete !== undefined && !this.setupDone) {
      this.setupDone = true;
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
        if (this.stopped) return;
        this.options.onStatus("In session");
        this.resetSilenceTimer();
      } catch (err) {
        this.stop(`Microphone failed to start: ${String(err)}`);
      }
      return;
    }

    if (msg.goAway) {
      const timeLeft = msg.goAway.timeLeft
        ? ` (timeLeft=${msg.goAway.timeLeft})`
        : "";
      this.stop(`Server ended the session: goAway${timeLeft}`);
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
          }
        }
      }

      if (sc.turnComplete) {
        this.options.dispatcher.onTurnComplete();
        this.options.onTurnComplete?.();
        if (this.awaitingSilenceReply) {
          this.awaitingSilenceReply = false;
          this.silenceEndTimer = setTimeout(() => {
            if (!this.stopped) {
              this.stop("Session ended after silence timeout");
            }
          }, SILENCE_END_MS);
        }
      }
    }

    if (msg.toolCall?.functionCalls && msg.toolCall.functionCalls.length > 0) {
      const calls = msg.toolCall.functionCalls;
      for (const fc of calls) console.log("[talk-to-vault] tool call:", fc.name, JSON.stringify(fc.args));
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
    const lang = this.options.dispatcher.replyLanguage;
    const replyLanguage = lang
      ? `The user is speaking ${lang}. Reply in ${lang}, whatever language this result is in.`
      : undefined;

    for (const fc of calls) {
      if (this.stopped) return;
      if (this.cancelledToolCallIds.has(fc.id)) {
        this.cancelledToolCallIds.delete(fc.id);
        continue;
      }

      const result = await this.options.dispatcher.call(fc.name, fc.args ?? {});
      if (this.stopped) return;

      if (this.cancelledToolCallIds.has(fc.id)) {
        this.cancelledToolCallIds.delete(fc.id);
        continue;
      }

      functionResponses.push({
        id: fc.id,
        name: fc.name,
        response: { result, replyLanguage },
      });
    }

    if (functionResponses.length > 0 && !this.stopped) {
      this.sendJson({
        toolResponse: { functionResponses },
      });
    }
  }

  private resetSilenceTimer(): void {
    this.clearSilenceTimers();
    this.awaitingSilenceReply = false;
    if (this.stopped) return;

    this.silenceTimer = setTimeout(() => {
      if (this.stopped) return;
      this.awaitingSilenceReply = true;
      this.sendJson({
        realtimeInput: {
          text: SILENCE_SYSTEM_MESSAGE,
        },
      });
    }, SILENCE_PROMPT_MS);
  }

  private clearSilenceTimers(): void {
    if (this.silenceTimer !== null) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.silenceEndTimer !== null) {
      clearTimeout(this.silenceEndTimer);
      this.silenceEndTimer = null;
    }
  }

  private sendJson(payload: unknown): void {
    if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    this.ws.send(JSON.stringify(payload));
  }

  stop(reason = "Session ended"): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearSilenceTimers();
    this.audio.stop();

    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        try {
          ws.close(1000, "client stop");
        } catch {
          // Ignore close errors during teardown.
        }
      }
    }

    this.options.onStatus(reason);
    this.options.onEnded(reason);
  }
}
