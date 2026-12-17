import assert from "node:assert/strict";
import test from "node:test";
import { describeClose, describeMicError, testConnection } from "../src/live/errors.ts";

test("1. describeClose turns Gemini close reasons into plain messages", () => {
  assert.match(describeClose(1007, "API key not valid. Please pass a valid API key."), /rejected your API key/);
  assert.match(describeClose(1011, "You exceeded your current quota (RESOURCE_EXHAUSTED)"), /quota is used up/);
  assert.match(
    describeClose(1008, "models/gemini-x is not found for API version v1beta, or is not supported for bidiGenerateContent", "gemini-x"),
    /"gemini-x" isn't available/,
  );
  assert.match(describeClose(1006, ""), /Lost the connection/);
  assert.equal(describeClose(1011, "Internal error"), "The connection to Gemini closed (code 1011: Internal error).");
});

test("2. describeMicError explains permission and device problems", () => {
  assert.match(describeMicError({ name: "NotAllowedError" }), /isn't allowed to use the microphone/);
  assert.match(describeMicError({ name: "NotFoundError" }), /No microphone/);
  assert.match(describeMicError({ name: "NotReadableError" }), /busy/);
});

class FakeSocket {
  readyState = 0;
  sent: any[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.closed = true;
  }
}

test("3. testConnection reports success on setupComplete and a plain error on close", async () => {
  let socket!: FakeSocket;
  const make = () => {
    socket = new FakeSocket();
    return socket as unknown as WebSocket;
  };

  const okPromise = testConnection({ apiKey: "k", model: "m", createWebSocket: make });
  socket.onopen?.();
  assert.equal(socket.sent[0].setup.model, "models/m");
  socket.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
  assert.deepEqual(await okPromise, { ok: true });
  assert.equal(socket.closed, true);

  const badPromise = testConnection({ apiKey: "bad", model: "m", createWebSocket: make });
  socket.onopen?.();
  socket.onclose?.({ code: 1007, reason: "API key not valid." });
  const bad = await badPromise;
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? "" : bad.message, /rejected your API key/);

  const slow = await testConnection({ apiKey: "k", model: "m", createWebSocket: make, timeoutMs: 20 });
  assert.equal(slow.ok, false);
});
