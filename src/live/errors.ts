// Turns connection and microphone failures into messages a user can act on.

export function describeClose(code: number, reason: string, model?: string): string {
  const r = reason.toLowerCase();
  if (r.includes("api key") || r.includes("api_key")) {
    return "Gemini rejected your API key. Check it in Settings → Talk to Vault.";
  }
  if (r.includes("quota") || r.includes("resource_exhausted") || r.includes("rate limit")) {
    return "Your Gemini quota is used up. Try again later, or check your plan in Google AI Studio.";
  }
  if (r.includes("not found") || r.includes("not supported") || r.includes("unknown model")) {
    const name = model ? `"${model}"` : "The model";
    return `${name} isn't available for live voice. Check the model name in Settings → Talk to Vault.`;
  }
  if (r.includes("permission") || r.includes("denied")) {
    return "Your API key doesn't have access to the Gemini Live API. Check the key's project in Google AI Studio.";
  }
  if (code === 1006 && !reason) {
    return "Lost the connection to Gemini. Check your internet connection and try again.";
  }
  return `The connection to Gemini closed (code ${code}${reason ? `: ${reason}` : ""}).`;
}

export function describeMicError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name ?? "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Obsidian isn't allowed to use the microphone. Allow it in your system's privacy settings, then try again.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No microphone was found. Connect one and try again.";
    case "NotReadableError":
      return "The microphone is busy or unavailable. Close other apps that use it and try again.";
    default:
      return `The microphone failed to start: ${String(err)}`;
  }
}

export type ConnectionTestResult = { ok: true } | { ok: false; message: string };

const WS_BASE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Opens a session with the key and model, waits for setupComplete, and closes it. No audio is sent. */
export function testConnection(params: {
  apiKey: string;
  model: string;
  createWebSocket?: (url: string) => WebSocket;
  timeoutMs?: number;
}): Promise<ConnectionTestResult> {
  return new Promise((resolve) => {
    const url = `${WS_BASE_URL}?key=${encodeURIComponent(params.apiKey)}`;
    let ws: WebSocket;
    try {
      ws = params.createWebSocket ? params.createWebSocket(url) : new WebSocket(url);
    } catch (err) {
      resolve({ ok: false, message: `Could not open a connection to Gemini: ${String(err)}` });
      return;
    }
    let done = false;
    const finish = (result: ConnectionTestResult) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000, "connection test done");
      } catch {
        // Ignore close errors.
      }
      resolve(result);
    };
    const timer = window.setTimeout(
      () => finish({ ok: false, message: "Gemini did not answer. Check your internet connection and try again." }),
      params.timeoutMs ?? 10_000,
    );
    const model = params.model.trim() || "gemini-4-live";
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          setup: {
            model: model.startsWith("models/") ? model : `models/${model}`,
            generationConfig: { responseModalities: ["AUDIO"] },
          },
        }),
      );
    };
    ws.onmessage = async (ev: MessageEvent) => {
      const raw = typeof ev.data === "string" ? ev.data : await new Response(ev.data as Blob).text();
      try {
        if ((JSON.parse(raw) as { setupComplete?: unknown }).setupComplete !== undefined) finish({ ok: true });
      } catch {
        // Ignore non-JSON frames.
      }
    };
    ws.onclose = (ev: CloseEvent) => {
      finish({ ok: false, message: describeClose(ev.code, ev.reason ?? "", params.model) });
    };
  });
}
