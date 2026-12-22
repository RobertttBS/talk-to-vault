import assert from "node:assert/strict";
import test from "node:test";
import { ToolDispatcher } from "../src/live/dispatch.ts";
import type { EditProposalPreview, Host } from "../src/live/dispatch.ts";
import { isEndUtterance } from "../src/live/end.ts";
import { LiveSession } from "../src/live/gemini-live.ts";
import type { SessionAudio } from "../src/live/gemini-live.ts";
import type { VaultIO } from "../src/tools/vault.ts";

// These tests use an in-memory vault, so they run without the local test-vault/.

const SETTLE_MS = 5;
const wait = (ms = 30) => new Promise<void>((r) => setTimeout(r, ms));
const drain = () => new Promise<void>((r) => setImmediate(r));

class FakeSocket {
  readyState = 0;
  sent: Record<string, any>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.readyState = 3;
  }
  server(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  say(text: string): void {
    this.server({ serverContent: { inputTranscription: { text } } });
  }
  turnComplete(): void {
    this.server({ serverContent: { turnComplete: true } });
  }
  tools(...calls: [string, object][]): void {
    this.server({
      toolCall: { functionCalls: calls.map(([name, args], i) => ({ id: `${name}-${i}`, name, args })) },
    });
  }
  lastResult(): any {
    return this.sent.filter((m) => m.toolResponse).at(-1)?.toolResponse.functionResponses.at(-1).response.result;
  }
}

const audio: SessionAudio = {
  preparePlayback() {},
  async startCapture() {},
  enqueuePcm16Base64() {},
  stopPlayback() {},
  stop() {},
};

async function setup(t: { after: (fn: () => void) => void }) {
  const files = new Map<string, string>();
  const io = {
    listMarkdown: async () => [...files.keys()].map((path) => ({ path })),
    exists: async (p: string) => files.has(p),
    read: async (p: string) => files.get(p) ?? "",
    create: async (p: string, data: string) => void files.set(p, data),
    resolveFolderCase: async (p: string) => p,
  } as unknown as VaultIO;
  const ended: string[] = [];
  const prompts: boolean[] = [];
  let proposal: EditProposalPreview | null = null;
  const host: Host = {
    openNote: async () => {},
    currentNotePath: () => null,
    setMode() {},
    getMode: () => "A",
    showSources() {},
    showProposal: (p) => {
      if (p) proposal = p;
    },
    showEndPrompt: (visible) => prompts.push(visible),
    endConversation: () => session.stop("ended by user"),
  };
  const dispatcher = new ToolDispatcher(io, [], "backups", host);
  dispatcher.confirmSettleMs = SETTLE_MS;
  const socket = new FakeSocket();
  const session: LiveSession = new LiveSession({
    apiKey: "k",
    model: "m",
    initialMode: "A",
    dispatcher,
    audio,
    createWebSocket: () => socket as unknown as WebSocket,
    onStatus() {},
    onTranscript() {},
    onEnded: (reason) => ended.push(reason),
  });
  t.after(() => session.stop());
  await session.start();
  socket.readyState = 1;
  socket.onopen?.();
  socket.server({ setupComplete: {} });
  await drain();
  return { session, dispatcher, socket, files, ended, prompts, proposalId: () => proposal!.proposalId };
}

test("1. isEndUtterance accepts whole end requests and nothing else", () => {
  for (const yes of [
    "end session", "End session.", "Okay, end the session please", "End this conversation", "Goodbye!",
    "Thank you, bye", "bye bye", "結束對話", "结束对话。", "好，結束對話吧", "再見",
  ]) {
    assert.equal(isEndUtterance(yes), true, yes);
  }
  for (const no of [
    "", "confirm", "確認", "yes", "stop", "don't end the session", "不要結束對話", "結束了",
    "how do I end the session", "add goodbye to the note", "the end session was great", "結束對話嗎",
  ]) {
    assert.equal(isEndUtterance(no), false, no);
  }
});

test("2. the model calling end_conversation after a confirmed create does not end the session", async (t) => {
  const s = await setup(t);
  s.socket.tools(["propose_create", { path: "Topic", content: "hi" }]);
  await wait();
  s.socket.turnComplete();
  s.socket.say("confirm");
  s.socket.tools(["apply_edit", { proposalId: s.proposalId() }], ["end_conversation", {}]);
  await wait();
  assert.deepEqual([...s.files.keys()], ["Topic.md"]);
  assert.deepEqual(s.ended, []);
  assert.deepEqual(s.prompts, [true]);
  assert.equal(s.socket.lastResult().status, "waiting_for_user");

  // "confirm" and "yes" do not accept the prompt; "end session" does.
  s.socket.say("confirm");
  await wait();
  s.socket.turnComplete();
  s.socket.say("yes");
  await wait();
  assert.deepEqual(s.ended, []);
  s.socket.turnComplete();
  s.socket.say("end ");
  s.socket.say("session");
  await wait();
  assert.deepEqual(s.ended, ["ended by user"]);
});

test("3. words that follow the end request within the settle window take it back", async (t) => {
  const s = await setup(t);
  s.socket.say("end session");
  await drain();
  s.socket.say(" is a phrase I want in my note");
  await wait();
  assert.deepEqual(s.ended, []);
});

test("4. the prompt goes away when the user talks about something else, or presses Keep talking", async (t) => {
  const s = await setup(t);
  s.socket.tools(["end_conversation", {}]);
  await wait();
  s.socket.turnComplete();
  await drain();
  assert.deepEqual(s.prompts, [true]);
  s.socket.say("what did I write yesterday");
  s.socket.turnComplete();
  await drain();
  assert.deepEqual(s.prompts, [true, false]);

  s.socket.tools(["end_conversation", {}]);
  await wait();
  s.dispatcher.dismissEndPrompt();
  assert.deepEqual(s.prompts, [true, false, true, false]);
  assert.deepEqual(s.ended, []);
});

test("5. a button press cancels the silence countdown and restarts the 2 minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const s = await setup(t);
  t.mock.timers.tick(120_000);
  s.socket.turnComplete();
  await drain();
  t.mock.timers.tick(9_000);
  s.session.noteUserActivity();
  t.mock.timers.tick(119_000);
  assert.deepEqual(s.ended, []);

  // Still silent after that: the timeout works as before.
  t.mock.timers.tick(1_000);
  s.socket.turnComplete();
  await drain();
  t.mock.timers.tick(10_000);
  assert.deepEqual(s.ended, ["Session ended after silence timeout"]);
});

test("6. a button press while paused does not start the silence timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const s = await setup(t);
  s.socket.server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await drain();
  s.session.pause();
  assert.equal(s.session.isPaused(), true);
  s.session.noteUserActivity();
  t.mock.timers.tick(200_000);
  assert.deepEqual(s.ended, []);
});

test("7. ending logs the reason without what the user said", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => void lines.push(line));
  const s = await setup(t);
  s.socket.say("my secret plan");
  await drain();
  s.socket.onclose?.({ code: 1006, reason: "" });
  const line = lines.find((l) => l.includes("Session ended"));
  assert.match(line ?? "", /connection lost: true, last close: 1006/);
  assert.doesNotMatch(line ?? "", /secret/);
});
