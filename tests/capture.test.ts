// These tests build their own small vault, so they run without the local test-vault/.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CAPTURE_TOOLS, QuickCapture, buildCapturePrompt, chineseScript } from "../src/live/capture.ts";
import { ToolDispatcher } from "../src/live/dispatch.ts";
import type { Host } from "../src/live/dispatch.ts";
import type { SessionAudio } from "../src/live/gemini-live.ts";
import { DailyNoteWriter } from "../src/tools/daily.ts";
import { NodeVaultIO } from "./node-vault-io.ts";

const CONFIG = ".obsidian";
const BACKUPS = ".obsidian/plugins/talk-to-vault/backups";
const TODAY = "Daily/2026-12-25.md";
const OLD = "# Friday\n\n- existing line\n";

/** Stands in for moment: only the tokens these tests use. */
const formatNow = (format: string) =>
  format.replace(/YYYY|MM|DD|HH|mm/g, (t) => ({ YYYY: "2026", MM: "12", DD: "25", HH: "14", mm: "05" })[t] ?? t);

type T = { after: (fn: () => void) => void };

function makeVault(t: T, files: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ttv-capture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const io = new NodeVaultIO(dir);
  const all = { [`${CONFIG}/daily-notes.json`]: JSON.stringify({ folder: "Daily" }), "Notes/Other.md": "other\n", ...files };
  for (const [rel, data] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  }
  const read = (rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
  const notes = async () => (await io.listMarkdown()).map((f) => f.path).sort();
  return { dir, io, read, notes };
}

const writer = (io: NodeVaultIO, excluded: readonly string[] = []) =>
  new DailyNoteWriter(io, CONFIG, excluded, BACKUPS, formatNow);

class FakeSocket {
  readyState = 0;
  sent: Record<string, any>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  server(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function startCapture(t: T, io: NodeVaultIO, excluded: readonly string[] = [], connect = true) {
  const sockets: FakeSocket[] = [];
  const log = { added: [] as string[], undone: [] as string[], notSaved: [] as string[], ended: [] as (string | null)[] };
  let mic: ((b64: string) => void) | null = null;
  const audio: SessionAudio = {
    preparePlayback() {},
    async startCapture(onAudio) {
      mic = onAudio;
    },
    enqueuePcm16Base64() {},
    stopPlayback() {},
    stop() {
      mic = null;
    },
  };
  const note = writer(io, excluded);
  const capture = new QuickCapture({
    apiKey: "k",
    model: "m",
    note,
    languages: ["zh-TW"],
    audio,
    createWebSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    events: {
      onAdded: (e) => log.added.push(e.line),
      onUndone: (e) => log.undone.push(e.line),
      onNotSaved: (text) => log.notSaved.push(text),
    },
    onStatus() {},
    onEnded: (problem) => log.ended.push(problem),
  });
  capture.finishTimeoutMs = 200;
  capture.finishQuietMs = 60;
  capture.dispatcher.speechWaitMs = 40;
  t.after(() => capture.finishNow());
  await capture.start();
  const ws = sockets[0];
  if (connect) {
    ws.open();
    ws.server({ setupComplete: {} });
    await wait();
  }
  const say = (text: string) => ws.server({ serverContent: { inputTranscription: { text } } });
  const turnComplete = () => ws.server({ serverContent: { turnComplete: true } });
  let callId = 0;
  const tool = async (name: string, args: object = {}) => {
    ws.server({ toolCall: { functionCalls: [{ id: `c${++callId}`, name, args }] } });
    await wait(80);
    return ws.sent.at(-1)?.toolResponse.functionResponses[0].response.result;
  };
  return { capture, note, ws, log, say, turnComplete, tool, mic: () => mic };
}

test("1. a thought is appended to today's note: old text is untouched and backed up", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const result = await writer(io).add("  call Amy\n# not a heading ");
  assert.ok("ok" in result);
  assert.equal(read(TODAY), `${OLD}- 14:05 call Amy # not a heading\n`);
  const backups = (await io.listDir(BACKUPS)).filter((f) => f.endsWith(".bak"));
  assert.equal(backups.length, 1);
  assert.equal(read(backups[0]), OLD);
});

test("2. undo restores the note byte for byte, also without a final newline", async (t) => {
  for (const old of [OLD, "no newline at end", "", "crlf\r\n"]) {
    const { io, read } = makeVault(t, { [TODAY]: old });
    const w = writer(io);
    await w.add("one");
    await w.add("two");
    assert.ok(read(TODAY).startsWith(old));
    assert.ok("ok" in (await w.undo()));
    assert.ok("ok" in (await w.undo()));
    assert.equal(read(TODAY), old);
    assert.deepEqual(await w.undo(), { error: "nothing_to_undo" });
  }
});

test("3. undo keeps later edits, and leaves a line the user changed alone", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const w = writer(io);
  await w.add("keep me");
  await w.add("remove me");
  await io.process(TODAY, (s) => `top\n${s}later\n`);
  assert.ok("ok" in (await w.undo()));
  assert.equal(read(TODAY), `top\n${OLD}- 14:05 keep me\nlater\n`);

  await io.process(TODAY, (s) => s.replace("keep me", "keep me, edited"));
  const before = read(TODAY);
  assert.deepEqual(await w.undo(), { error: "content_changed" });
  assert.equal(read(TODAY), before);
});

test("4. undo of a given entry removes that one, not the latest", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const w = writer(io);
  const first = await w.add("first");
  await w.add("second");
  assert.ok("ok" in first);
  assert.ok("ok" in (await w.undo(first.entry)));
  assert.equal(read(TODAY), `${OLD}- 14:05 second\n`);
  assert.deepEqual(await w.undo(first.entry), { error: "nothing_to_undo" });
});

test("5. follows the user's folder, format with subfolders, and template", async (t) => {
  const { io, read, notes } = makeVault(t, {
    [`${CONFIG}/daily-notes.json`]: JSON.stringify({ folder: "/Journal/", format: "YYYY/MM/YYYYMMDD", template: "Templates/Day" }),
    "Templates/Day.md": "# {{title}}\n{{date}} {{ time }} {{date:YYYY/MM}} $&\n## Log",
  });
  const w = writer(io);
  await w.add("hello $& $1");
  assert.equal(read("Journal/2026/12/20261225.md"), "# 20261225\n2026-12-25 14:05 2026/12 $&\n## Log\n- 14:05 hello $& $1\n");
  assert.deepEqual(await notes(), ["Journal/2026/12/20261225.md", "Notes/Other.md", "Templates/Day.md"]);

  // Undoing the thought that created the note keeps the note.
  await w.undo();
  assert.equal(read("Journal/2026/12/20261225.md"), "# 20261225\n2026-12-25 14:05 2026/12 $&\n## Log");
});

test("6. Periodic Notes settings win only when that plugin is on and handles daily notes", async (t) => {
  const periodic = (enabled: boolean) => JSON.stringify({ daily: { enabled, folder: "Periodic", format: "" } });
  const data = `${CONFIG}/plugins/periodic-notes/data.json`;
  const list = `${CONFIG}/community-plugins.json`;
  const target = async (files: Record<string, string>) => await writer(makeVault(t, files).io).target();
  assert.deepEqual(await target({ [data]: periodic(true), [list]: '["periodic-notes"]' }), { path: "Periodic/2026-12-25.md" });
  assert.deepEqual(await target({ [data]: periodic(false), [list]: '["periodic-notes"]' }), { path: TODAY });
  assert.deepEqual(await target({ [data]: periodic(true), [list]: "[]" }), { path: TODAY });
});

test("7. without settings it uses Obsidian's defaults; broken settings stop it instead of guessing", async (t) => {
  const none = makeVault(t);
  fs.rmSync(path.join(none.dir, CONFIG, "daily-notes.json"));
  assert.deepEqual(await writer(none.io).target(), { path: "2026-12-25.md" });
  const broken = makeVault(t, { [`${CONFIG}/daily-notes.json`]: "{" });
  await assert.rejects(writer(broken.io).add("x"), /daily-notes\.json/);
  assert.deepEqual(await broken.notes(), ["Notes/Other.md"]);
});

test("8. a daily note in an excluded folder is never written", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const w = writer(io, ["daily"]);
  assert.deepEqual(await w.target(), { error: "excluded" });
  assert.deepEqual(await w.add("x"), { error: "excluded" });
  assert.equal(read(TODAY), OLD);
});

test("9. the model gets two tools, neither takes a path, and every other tool is refused", async (t) => {
  const { io, read, notes } = makeVault(t, { [TODAY]: OLD });
  const { ws, say, tool } = await startCapture(t, io);
  const declared = ws.sent[0].setup.tools[0].functionDeclarations;
  assert.deepEqual(declared.map((d: { name: string }) => d.name), ["add_thought", "undo_last_thought"]);
  assert.deepEqual(CAPTURE_TOOLS.map((d) => Object.keys(d.parameters.properties as object)), [["text"], []]);

  say("confirm");
  for (const name of [
    "propose_edit", "propose_create", "propose_rename", "apply_edit", "undo_last_edit",
    "read_note", "search_content", "open_note", "end_conversation",
  ]) {
    assert.deepEqual(await tool(name, { path: "Notes/Other.md", newContent: "x", content: "x", newName: "x" }), { error: "unknown_tool" });
  }
  // A path in the arguments is ignored.
  assert.deepEqual(await tool("add_thought", { text: "idea", path: "Notes/Other.md" }), { ok: true });
  assert.equal(read(TODAY), `${OLD}- 14:05 idea\n`);
  assert.equal(read("Notes/Other.md"), "other\n");
  assert.deepEqual(await notes(), [TODAY, "Notes/Other.md"]);
  // Nothing about the vault goes to Gemini.
  assert.equal(JSON.stringify(ws.sent).includes("existing line"), false);
  assert.equal(JSON.stringify(ws.sent).includes("Daily"), false);
});

test("10. a normal voice session has no capture tool and still needs the confirmation", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const host: Host = {
    openNote: async () => {},
    currentNotePath: () => TODAY,
    setMode() {},
    getMode: () => "B",
    showSources() {},
    showProposal() {},
    endConversation() {},
  };
  const d = new ToolDispatcher(io, [], BACKUPS, host);
  d.confirmSettleMs = 5;
  assert.deepEqual(await d.call("add_thought", { text: "x" }), { error: "unknown_tool" });
  const proposal = (await d.call("propose_edit", { path: TODAY, newContent: `${OLD}- x\n` })) as { proposalId: string };
  d.onInputTranscription("add this to my daily note");
  assert.deepEqual(await d.call("apply_edit", { proposalId: proposal.proposalId }), { error: "not_confirmed" });
  assert.equal(read(TODAY), OLD);
});

test("11. done: the model's version is saved once and the late transcript is not added again", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const { capture, ws, log, say, turnComplete, tool, mic } = await startCapture(t, io);
  say("嗯 我想 买牛奶");
  assert.deepEqual(await tool("add_thought", { text: "我想買牛奶。" }), { ok: true });
  say("买牛奶");
  turnComplete();
  await wait();
  await capture.finish();
  await wait();
  assert.equal(mic(), null);
  assert.ok(ws.sent.some((m) => m.realtimeInput?.audioStreamEnd === true));
  assert.equal(read(TODAY), `${OLD}- 14:05 我想買牛奶。\n`);
  assert.deepEqual(log.ended, [null]);
});

test("12. words the model never saved are added as heard when the capture ends", async (t) => {
  const endings: ((c: Awaited<ReturnType<typeof startCapture>>) => unknown)[] = [
    (c) => c.capture.finish(),
    (c) => c.capture.onBackground(),
    (c) => c.ws.onclose?.({ code: 1006, reason: "" }),
  ];
  for (const end of endings) {
    const { io, read } = makeVault(t, { [TODAY]: OLD });
    const c = await startCapture(t, io);
    c.say("first idea ");
    c.say("continues");
    await wait();
    await end(c);
    await wait(60);
    assert.equal(read(TODAY), `${OLD}- 14:05 first idea continues\n`);
    assert.equal(c.log.ended.length, 1);
  }
});

test("13. saying only that you are done adds nothing", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const { capture, log, say } = await startCapture(t, io);
  say("好了，謝謝。");
  await wait();
  await capture.finish();
  await wait();
  assert.equal(read(TODAY), OLD);
  assert.deepEqual([log.added, log.ended], [[], [null]]);
});

test("14. undo by voice only reaches lines from this session, and only after the user speaks", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const { note, say, turnComplete, tool, log } = await startCapture(t, io);
  await note.add("from earlier");
  const earlier = `${OLD}- 14:05 from earlier\n`;
  say("undo");
  assert.deepEqual(await tool("undo_last_thought"), { error: "nothing_to_undo" });
  say("new idea");
  await tool("add_thought", { text: "new idea" });
  turnComplete();
  assert.deepEqual(await tool("undo_last_thought"), { error: "nothing_said" });
  assert.equal(read(TODAY), `${earlier}- 14:05 new idea\n`);
  say("復原");
  assert.deepEqual(await tool("undo_last_thought"), { ok: true });
  assert.equal(read(TODAY), earlier);
  assert.deepEqual(log.undone, ["- 14:05 new idea"]);
});

test("15. speaking over the reply starts a new thought that is not dropped", async (t) => {
  const { io, read } = makeVault(t, { [TODAY]: OLD });
  const { capture, ws, say, turnComplete, tool } = await startCapture(t, io);
  say("one");
  await tool("add_thought", { text: "one" });
  ws.server({ serverContent: { interrupted: true } });
  say("two");
  turnComplete();
  await wait();
  await capture.finish();
  await wait();
  assert.equal(read(TODAY), `${OLD}- 14:05 one\n- 14:05 two\n`);
});

test("16. a failed write hands the words back instead of losing them", async (t) => {
  const { io } = makeVault(t, { [TODAY]: OLD });
  const { say, tool, log } = await startCapture(t, io);
  io.process = async () => {
    throw new Error("disk full");
  };
  say("precious");
  assert.deepEqual(await tool("add_thought", { text: "precious" }), { error: "not_saved" });
  assert.deepEqual(log.notSaved, ["precious"]);
  assert.deepEqual(log.added, []);
});

test("17. speech during connecting is kept and sent once Gemini is ready", async (t) => {
  const { io } = makeVault(t);
  const { ws, mic } = await startCapture(t, io, [], false);
  mic()?.("QUJD");
  ws.open();
  assert.equal(ws.sent.length, 1); // setup only
  ws.server({ setupComplete: {} });
  await wait();
  assert.equal(ws.sent[1].realtimeInput.audio.data, "QUJD");
  assert.equal(ws.sent[0].setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 2000);
});

test("18. the microphone stays off when no connection could be opened", async (t) => {
  const { io } = makeVault(t);
  let micStarted = false;
  const ended: (string | null)[] = [];
  const capture = new QuickCapture({
    apiKey: "k",
    model: "m",
    note: writer(io),
    languages: [],
    audio: { preparePlayback() {}, async startCapture() { micStarted = true; }, enqueuePcm16Base64() {}, stopPlayback() {}, stop() {} },
    createWebSocket: () => {
      throw new Error("offline");
    },
    events: { onAdded() {}, onUndone() {}, onNotSaved() {} },
    onStatus() {},
    onEnded: (problem) => ended.push(problem),
  });
  await capture.start();
  await wait();
  assert.equal(micStarted, false);
  assert.match(ended[0] ?? "", /offline/);
});

test("19. Chinese is written in the script of the user's devices, Traditional if unknown", () => {
  assert.equal(chineseScript(["en", "zh-TW"]), "Traditional");
  assert.equal(chineseScript(["zh", "en"]), "Simplified");
  assert.equal(chineseScript(["zh-Hant-HK"]), "Traditional");
  assert.equal(chineseScript(["en-US"]), "Traditional");
  assert.match(buildCapturePrompt(["zh-CN"]), /Simplified Chinese/);
});
