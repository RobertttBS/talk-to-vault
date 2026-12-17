import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ToolDispatcher } from "../src/live/dispatch.ts";
import type { Host } from "../src/live/dispatch.ts";
import { LiveSession } from "../src/live/gemini-live.ts";
import type { SessionAudio } from "../src/live/gemini-live.ts";
import { buildSystemPrompt } from "../src/live/prompt.ts";
import type { VoiceMode } from "../src/live/prompt.ts";
import { createTempVaultCopy } from "./node-vault-io.ts";

const BACKUP_DIR = ".obsidian/plugins/talk-to-vault/backups";

class FakeSocket {
  readyState = 0;
  sent: Record<string, any>[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  server(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop(code = 1011): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
}

const fakeAudio: SessionAudio = {
  preparePlayback() {},
  async startCapture() {},
  enqueuePcm16Base64() {},
  stopPlayback() {},
  stop() {},
};

const host: Host = {
  openNote: async () => {},
  currentNotePath: () => null,
  setMode() {},
  getMode: () => "A",
  showSources() {},
  showProposal() {},
  endConversation() {},
};

const flush = () => new Promise((r) => setTimeout(r, 20));

function setup(t: { after: (fn: () => void) => void }) {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  const sockets: FakeSocket[] = [];
  const ended: string[] = [];
  const statuses: string[] = [];
  const dispatcher = new ToolDispatcher(io, [], BACKUP_DIR, host);
  dispatcher.confirmSettleMs = 5;
  const session = new LiveSession({
    apiKey: "k",
    model: "m",
    initialMode: "A",
    dispatcher,
    audio: fakeAudio,
    createWebSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    onStatus: (s) => statuses.push(s),
    onTranscript: () => {},
    onEnded: (r) => ended.push(r),
  });
  t.after(() => {
    session.stop();
    cleanup();
  });
  return { session, sockets, ended, statuses, vaultDir };
}

test("1. goAway resumes on a new connection and keeps the pending edit proposal", async (t) => {
  const { session, sockets, ended, statuses, vaultDir } = setup(t);
  const targetRel = "Notes/會議紀錄 - 韌體週會.md";

  await session.start();
  sockets[0].open();
  assert.deepEqual(sockets[0].sent[0].setup.sessionResumption, {});
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  sockets[0].server({
    toolCall: { functionCalls: [{ id: "c1", name: "propose_edit", args: { path: targetRel, newContent: "NEW\n" } }] },
  });
  await flush();
  const proposalId = sockets[0].sent.at(-1)?.toolResponse.functionResponses[0].response.result.proposalId;
  assert.ok(proposalId);

  sockets[0].server({ goAway: { timeLeft: "5s" } });
  await flush();
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(ended, []);

  sockets[1].open();
  assert.deepEqual(sockets[1].sent[0].setup.sessionResumption, { handle: "h1" });
  sockets[1].server({ setupComplete: {} });
  await flush();
  assert.equal(statuses.at(-1), "In session");

  // The same proposal is still pending on the resumed connection.
  sockets[1].server({ serverContent: { inputTranscription: { text: "確認" } } });
  sockets[1].server({ toolCall: { functionCalls: [{ id: "c2", name: "apply_edit", args: { proposalId } }] } });
  await flush();
  assert.equal(sockets[1].sent.at(-1)?.toolResponse.functionResponses[0].response.result.ok, true);
  assert.equal(fs.readFileSync(path.join(vaultDir, targetRel), "utf8"), "NEW\n");
  assert.deepEqual(ended, []);
});

test("2. an unexpected close resumes too, and gives up after repeated failures", async (t) => {
  const { session, sockets, ended } = setup(t);
  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await flush();

  sockets[0].drop();
  await flush();
  assert.equal(sockets.length, 2);
  sockets[1].open();
  sockets[1].drop(1007); // resumed connection fails before setupComplete
  await flush();
  assert.equal(sockets.length, 3);
  sockets[2].open();
  sockets[2].drop(1007);
  await flush();
  assert.equal(sockets.length, 3);
  assert.equal(ended.length, 1);
  assert.match(ended[0], /code 1007/);
});

test("3. without a resumption handle, goAway still ends the session", async (t) => {
  const { session, sockets, ended } = setup(t);
  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ goAway: { timeLeft: "5s" } });
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(ended.length, 1);
  assert.match(ended[0], /time limit/);
});

test("4. activity goes listening -> searching -> thinking -> speaking -> listening", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);
  let idle: (() => void) | null = null;
  const audio: SessionAudio = {
    ...fakeAudio,
    setIdleListener(l) {
      idle = l;
    },
  };
  const sockets: FakeSocket[] = [];
  const labels: string[] = [];
  const session = new LiveSession({
    apiKey: "k",
    model: "m",
    initialMode: "A",
    dispatcher: new ToolDispatcher(io, [], BACKUP_DIR, host),
    audio,
    createWebSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    onStatus: () => {},
    onActivity: (_k, label) => labels.push(label),
    onTranscript: () => {},
    onEnded: () => {},
  });
  t.after(() => session.stop());

  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  await flush();
  sockets[0].server({ toolCall: { functionCalls: [{ id: "c1", name: "search_content", args: { keywords: ["咖啡"] } }] } });
  await flush();
  sockets[0].server({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } } });
  await flush();
  (idle as unknown as () => void)();
  assert.deepEqual(labels, ["Listening", "Searching notes...", "Thinking...", "Speaking", "Listening"]);
});

test("5. tool result and system text produced while socket is down are queued and delivered after resumed setupComplete", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/咖啡沖煮參數.md";
  let pauseRead = false;
  let readStarted!: () => void;
  const startedPromise = new Promise<void>((r) => {
    readStarted = r;
  });
  let releaseRead!: () => void;
  const releasedPromise = new Promise<void>((r) => {
    releaseRead = r;
  });

  const slowIo = Object.assign(Object.create(io), {
    read: async (p: string) => {
      if (pauseRead && p === targetRel) {
        readStarted();
        await releasedPromise;
      }
      return io.read(p);
    },
  });

  const sockets: FakeSocket[] = [];
  const dispatcher = new ToolDispatcher(slowIo, [], BACKUP_DIR, host);
  const session = new LiveSession({
    apiKey: "k",
    model: "m",
    initialMode: "A",
    dispatcher,
    audio: fakeAudio,
    createWebSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    onStatus: () => {},
    onTranscript: () => {},
    onEnded: () => {},
  });
  t.after(() => session.stop());

  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await flush();

  pauseRead = true;
  sockets[0].server({
    toolCall: { functionCalls: [{ id: "c1", name: "read_note", args: { path: targetRel } }] },
  });
  await startedPromise;

  // Socket drops while tool call is in flight; system text is also sent while down.
  sockets[0].drop();
  session.sendSystemText("panel event while down");
  releaseRead();
  await flush();

  assert.equal(sockets[0].sent.some((m) => m.toolResponse || m.realtimeInput?.text), false);
  assert.equal(sockets.length, 2);

  // Open without setupComplete yet: queued messages must wait for setupComplete.
  sockets[1].open();
  assert.equal(sockets[1].sent.length, 1);

  sockets[1].server({ setupComplete: {} });
  await flush();

  assert.equal(sockets[1].sent.length, 3);
  assert.deepEqual(sockets[1].sent[1], { realtimeInput: { text: "panel event while down" } });
  assert.equal(sockets[1].sent[2].toolResponse?.functionResponses[0].id, "c1");

  // After stop(), nothing is sent or queued.
  session.stop();
  session.sendSystemText("after stop");
  assert.equal(sockets[1].sent.length, 3);
});

test("6. audio frames are dropped before resumed setupComplete", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  let sendAudio: ((b64: string) => void) | null = null;
  const audio: SessionAudio = {
    ...fakeAudio,
    async startCapture(cb) {
      sendAudio = cb;
    },
  };
  const sockets: FakeSocket[] = [];
  const session = new LiveSession({
    apiKey: "k",
    model: "m",
    initialMode: "A",
    dispatcher: new ToolDispatcher(io, [], BACKUP_DIR, host),
    audio,
    createWebSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    onStatus: () => {},
    onTranscript: () => {},
    onEnded: () => {},
  });
  t.after(() => session.stop());

  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await flush();

  sockets[0].server({ goAway: { timeLeft: "5s" } });
  await flush();
  assert.equal(sockets.length, 2);

  sockets[1].open();
  assert.ok(sendAudio);
  (sendAudio as (b64: string) => void)("BEFORE_READY");
  assert.equal(sockets[1].sent.length, 1);

  sockets[1].server({ setupComplete: {} });
  await flush();
  (sendAudio as (b64: string) => void)("AFTER_READY");
  assert.equal(sockets[1].sent.length, 2);
  assert.equal(sockets[1].sent[1].realtimeInput?.audio?.data, "AFTER_READY");
});

test("7. resumed setup uses getMode() instead of stale initialMode", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  let mode: VoiceMode = "A";
  const sockets: FakeSocket[] = [];
  const session = new LiveSession({
    apiKey: "k",
    model: "m",
    initialMode: "A",
    getMode: () => mode,
    dispatcher: new ToolDispatcher(io, [], BACKUP_DIR, host),
    audio: fakeAudio,
    createWebSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    onStatus: () => {},
    onTranscript: () => {},
    onEnded: () => {},
  });
  t.after(() => session.stop());

  await session.start();
  sockets[0].open();
  assert.equal(sockets[0].sent[0].setup.systemInstruction.parts[0].text, buildSystemPrompt("A"));
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await flush();

  mode = "B";
  sockets[0].server({ goAway: { timeLeft: "5s" } });
  await flush();
  sockets[1].open();
  assert.equal(sockets[1].sent[0].setup.systemInstruction.parts[0].text, buildSystemPrompt("B"));
});

test("8. reconnect closes unfinished turn so prior transcript does not concatenate with next confirm", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const sockets: FakeSocket[] = [];
  let turnCompletes = 0;
  const dispatcher = new ToolDispatcher(io, [], BACKUP_DIR, host);
  dispatcher.confirmSettleMs = 5;

  const session = new LiveSession({
    apiKey: "k",
    model: "m",
    initialMode: "A",
    dispatcher,
    audio: fakeAudio,
    createWebSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    onStatus: () => {},
    onTranscript: () => {},
    onTurnComplete: () => {
      turnCompletes++;
    },
    onEnded: () => {},
  });
  t.after(() => session.stop());

  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  sockets[0].server({
    toolCall: { functionCalls: [{ id: "c1", name: "propose_edit", args: { path: targetRel, newContent: "OK\n" } }] },
  });
  await flush();
  const proposalId = sockets[0].sent.at(-1)?.toolResponse.functionResponses[0].response.result.proposalId;
  assert.ok(proposalId);

  // Unfinished turn before goAway.
  sockets[0].server({ serverContent: { inputTranscription: { text: "先看一下" } } });
  sockets[0].server({ goAway: { timeLeft: "5s" } });
  await flush();
  assert.equal(turnCompletes, 1);

  sockets[1].open();
  sockets[1].server({ setupComplete: {} });
  await flush();

  // Next turn's "確認" must not be concatenated with "先看一下".
  sockets[1].server({ serverContent: { inputTranscription: { text: "確認" } } });
  sockets[1].server({ toolCall: { functionCalls: [{ id: "c2", name: "apply_edit", args: { proposalId } }] } });
  await flush();
  assert.equal(sockets[1].sent.at(-1)?.toolResponse.functionResponses[0].response.result.ok, true);
});
