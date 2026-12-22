import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ToolDispatcher } from "../src/live/dispatch.ts";
import type { Host } from "../src/live/dispatch.ts";
import { LiveSession } from "../src/live/gemini-live.ts";
import type { LiveSessionOptions, SessionAudio } from "../src/live/gemini-live.ts";
import { VoiceAudio } from "../src/live/audio.ts";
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
  showEndPrompt() {},
};

const flush = () => new Promise((r) => setTimeout(r, 20));

function setup(t: { after: (fn: () => void) => void }, overrides: Partial<LiveSessionOptions> = {}) {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  const sockets: FakeSocket[] = [];
  const ended: string[] = [];
  const lost: boolean[] = [];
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
    onEnded: (r, connectionLost) => {
      ended.push(r);
      lost.push(connectionLost);
    },
    ...overrides,
  });
  t.after(() => {
    session.stop();
    cleanup();
  });
  return { session, sockets, ended, lost, statuses, vaultDir };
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

test("3b. checkAudio ends the session only when audio cannot be recovered", async (t) => {
  t.after(() => {
    delete fakeAudio.recover;
  });
  const { session, ended } = setup(t);
  fakeAudio.recover = async () => true;
  await session.checkAudio();
  assert.deepEqual(ended, []);
  fakeAudio.recover = async () => false;
  await session.checkAudio();
  assert.equal(ended.length, 1);
  assert.match(ended[0], /microphone or speaker stopped/);
});

test("3c. recover waits for an interruption to lift, and fails on a mic that stays muted", async (t) => {
  const g = globalThis as any;
  const oldDocument = g.document;
  g.document = { hidden: false };
  t.after(() => {
    g.document = oldDocument;
  });
  const track = { readyState: "live", muted: false };
  let calls = 0;
  const ctx = {
    state: "interrupted",
    async resume() {
      if (++calls < 3) throw new Error("interrupted");
      this.state = "running";
    },
  };
  const audio = new VoiceAudio() as any;
  audio.stream = { getAudioTracks: () => [track] };
  audio.captureCtx = ctx;
  assert.equal(await audio.recover(), true);
  track.muted = true;
  assert.equal(await audio.recover(), false);
});

test("3d. connectionLost is reported only for a connection that had been established", async (t) => {
  const early = setup(t);
  await early.session.start();
  early.sockets[0].open();
  early.sockets[0].drop(1008);
  assert.deepEqual(early.lost, [false]);

  const late = setup(t);
  await late.session.start();
  late.sockets[0].open();
  late.sockets[0].server({ setupComplete: {} });
  await flush();
  late.sockets[0].drop(1006);
  assert.deepEqual(late.lost, [true]);
});

test("3e. established connection closed with 1008 and no handle reports connectionLost false; 1006 reports true", async (t) => {
  const policy = setup(t);
  await policy.session.start();
  policy.sockets[0].open();
  policy.sockets[0].server({ setupComplete: {} });
  await flush();
  policy.sockets[0].drop(1008);
  assert.deepEqual(policy.lost, [false]);

  const dropped = setup(t);
  await dropped.session.start();
  dropped.sockets[0].open();
  dropped.sockets[0].server({ setupComplete: {} });
  await flush();
  dropped.sockets[0].drop(1006);
  assert.deepEqual(dropped.lost, [true]);
});

test("3f. recover superseded by cancelRecover during sleep returns true even after deadline", async (t) => {
  const g = globalThis as any;
  const oldDocument = g.document;
  g.document = { hidden: false };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => {
    t.mock.timers.reset();
    g.document = oldDocument;
  });

  const track = { readyState: "live", muted: false };
  const ctx = {
    state: "interrupted",
    resume: () => Promise.reject(new Error("interrupted")),
  };
  const audio = new VoiceAudio() as any;
  audio.stream = { getAudioTracks: () => [track] };
  audio.captureCtx = ctx;

  const recoverPromise = audio.recover();
  audio.cancelRecover();
  t.mock.timers.tick(5000);
  assert.equal(await recoverPromise, true);
});

test("3g. preparePlayback resumes a context in state interrupted", () => {
  let resumed = 0;
  const audio = new VoiceAudio() as any;
  audio.playCtx = {
    state: "interrupted",
    resume: () => {
      resumed++;
      return Promise.reject(new Error("interrupted"));
    },
  };
  audio.preparePlayback();
  assert.equal(resumed, 1);

  audio.playCtx.state = "running";
  audio.preparePlayback();
  assert.equal(resumed, 1);

  audio.playCtx.state = "closed";
  audio.preparePlayback();
  assert.equal(resumed, 1);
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

test("9. deferred reconnect: drops while hidden open no socket and do not end session; onForeground opens one socket with handle", async (t) => {
  let hidden = false;
  const { session, sockets, ended } = setup(t, {
    shouldDeferReconnect: () => hidden,
  });

  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await flush();

  hidden = true;
  session.onBackground();
  sockets[0].drop(1006);
  await flush();
  assert.equal(sockets.length, 1);
  assert.deepEqual(ended, []);

  // A subsequent close/goAway while awaiting handover in background also opens no socket.
  sockets[0].drop(1006);
  await flush();
  assert.equal(sockets.length, 1);
  assert.deepEqual(ended, []);

  hidden = false;
  session.onForeground();
  await flush();
  assert.equal(sockets.length, 2);
  assert.deepEqual(ended, []);

  sockets[1].open();
  assert.deepEqual(sockets[1].sent[0].setup.sessionResumption, { handle: "h1" });
});

test("10. onForeground after >=15 s hidden reconnects; after a short hide does not", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.after(() => t.mock.timers.reset());

  const { session, sockets, ended } = setup(t);
  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await flush();

  // Short hide (< 15 s): no reconnect.
  session.onBackground();
  t.mock.timers.tick(5000);
  session.onForeground();
  await flush();
  assert.equal(sockets.length, 1);

  // Long hide (>= 15 s): schedules reconnect and closes the old socket.
  session.onBackground();
  t.mock.timers.tick(15_000);
  session.onForeground();
  await flush();
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(ended, []);
  sockets[1].open();
  assert.deepEqual(sockets[1].sent[0].setup.sessionResumption, { handle: "h1" });

  // Recorded hide time was cleared, so another onForeground does not reconnect again.
  sockets[1].server({ setupComplete: {} });
  await flush();
  t.mock.timers.tick(20_000);
  session.onForeground();
  await flush();
  assert.equal(sockets.length, 2);
});

test("11. silence prompt with no turnComplete ends session after 30 s; with turnComplete ends via 10 s path", async (t) => {
  const drainMicrotasks = () => new Promise<void>((r) => setImmediate(r));
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const noReply = setup(t);
  t.after(() => {
    noReply.session.stop();
    t.mock.timers.reset();
  });
  await noReply.session.start();
  noReply.sockets[0].open();
  noReply.sockets[0].server({ setupComplete: {} });
  await drainMicrotasks();

  // 120 s silence triggers the prompt and arms the 30 s hard timeout.
  t.mock.timers.tick(120_000);
  assert.equal(noReply.ended.length, 0);
  assert.ok(noReply.sockets[0].sent.some((m) => typeof m.realtimeInput?.text === "string"));

  t.mock.timers.tick(29_999);
  assert.equal(noReply.ended.length, 0);
  t.mock.timers.tick(1);
  assert.equal(noReply.ended.length, 1);
  assert.deepEqual(noReply.lost, [true]);
  assert.match(noReply.ended[0], /stopped responding/);

  // Case 2: turnComplete arrives after silence prompt -> clears 30 s timer and ends after 10 s.
  const withReply = setup(t);
  t.after(() => withReply.session.stop());
  await withReply.session.start();
  withReply.sockets[0].open();
  withReply.sockets[0].server({ setupComplete: {} });
  await drainMicrotasks();

  t.mock.timers.tick(120_000);
  withReply.sockets[0].server({ serverContent: { turnComplete: true } });
  await drainMicrotasks();

  t.mock.timers.tick(9_999);
  assert.equal(withReply.ended.length, 0);
  t.mock.timers.tick(1);
  assert.equal(withReply.ended.length, 1);
  assert.deepEqual(withReply.lost, [false]);
  assert.match(withReply.ended[0], /silence timeout/);
});

test("12. pause closes the socket and stops audio; resume reconnects with the handle and restarts capture; queued system text is delivered", async (t) => {
  let stopCalls = 0;
  let startCaptureCalls = 0;
  let preparePlaybackCalls = 0;
  const audio: SessionAudio = {
    ...fakeAudio,
    preparePlayback() {
      preparePlaybackCalls++;
    },
    async startCapture() {
      startCaptureCalls++;
    },
    stop() {
      stopCalls++;
    },
  };
  const { session, sockets, ended, statuses } = setup(t, { audio });

  await session.start();
  sockets[0].open();
  sockets[0].server({ setupComplete: {} });
  sockets[0].server({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  await flush();
  assert.equal(startCaptureCalls, 1);
  assert.equal(session.canPause(), true);

  session.pause();
  assert.equal(session.isPaused(), true);
  assert.equal(sockets[0].closed, true);
  assert.equal(stopCalls, 1);
  assert.equal(statuses.at(-1), "Paused");
  assert.equal(sockets.length, 1);

  session.sendSystemText("x");
  assert.equal(sockets[0].sent.some((m) => m.realtimeInput?.text === "x"), false);

  session.resume();
  assert.equal(session.isPaused(), false);
  assert.equal(preparePlaybackCalls, 2);
  assert.equal(sockets.length, 2);
  assert.equal(statuses.at(-1), "Reconnecting...");

  sockets[1].open();
  assert.deepEqual(sockets[1].sent[0].setup.sessionResumption, { handle: "h1" });
  assert.equal(sockets[1].sent.length, 1);

  sockets[1].server({ setupComplete: {} });
  await flush();
  assert.equal(startCaptureCalls, 2);
  assert.deepEqual(sockets[1].sent[1], { realtimeInput: { text: "x" } });
  assert.equal(statuses.at(-1), "In session");
  assert.deepEqual(ended, []);

  sockets[1].server({ sessionResumptionUpdate: { newHandle: "h2", resumable: true } });
  await flush();
  session.pause();
  assert.equal(session.isPaused(), true);
  (session as any).pausedAt = Date.now() - 56 * 60_000;
  session.resume();
  assert.equal(ended.length, 1);
  assert.match(ended[0], /Paused for too long/);
  assert.equal(sockets.length, 2);
});
