import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { floatToPcm16Base64, pcm16Base64ToFloat } from "../src/live/audio.ts";
import { TOOL_DECLARATIONS, ToolDispatcher } from "../src/live/dispatch.ts";
import type { EditProposalPreview, Host } from "../src/live/dispatch.ts";
import { buildSystemPrompt } from "../src/live/prompt.ts";
import type { VoiceMode } from "../src/live/prompt.ts";
import { TEMPLATE_ROLES } from "../src/roles.ts";
import { createTempVaultCopy } from "./node-vault-io.ts";

const EXCLUDED = ["Private"];
const BACKUP_DIR = ".obsidian/plugins/talk-to-vault/backups";

interface FakeHostState {
  host: Host;
  openedNotes: string[];
  shownSources: string[][];
  proposals: (EditProposalPreview | null)[];
  currentNote: string | null;
  mode: VoiceMode;
  endedCount: number;
}

function createFakeHost(initialMode: VoiceMode = "A"): FakeHostState {
  const state: FakeHostState = {
    openedNotes: [],
    shownSources: [],
    proposals: [],
    currentNote: null,
    mode: initialMode,
    endedCount: 0,
    host: {
      openNote: async (notePath: string) => {
        state.openedNotes.push(notePath);
        state.currentNote = notePath;
      },
      currentNotePath: () => state.currentNote,
      setMode: (mode: VoiceMode) => {
        state.mode = mode;
      },
      getMode: () => state.mode,
      showSources: (paths: string[]) => {
        state.shownSources.push(paths);
      },
      showProposal: (proposal: EditProposalPreview | null) => {
        state.proposals.push(proposal);
      },
      endConversation: () => {
        state.endedCount++;
      },
      showEndPrompt: () => {},
    },
  };
  return state;
}

test("1. open_note on excluded note returns excluded and does not call host.openNote", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  const resByPath = await dispatcher.call("open_note", {
    path: "Private/薪資與獎金.md",
  });
  assert.deepEqual(resByPath, { error: "excluded" });

  const resByName = await dispatcher.call("open_note", {
    path: "健康檢查 2026",
  });
  assert.deepEqual(resByName, { error: "excluded" });
  assert.equal(fake.openedNotes.length, 0);
});

test("2. open_note on ambiguous name returns ambiguous with 2 candidates and does not call host.openNote", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  await io.write("Notes/ring buffer.md", "# Ring Buffer 1\n");
  await io.write("DailyNotes/ring buffer.md", "# Ring Buffer 2\n");

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  const res = (await dispatcher.call("open_note", {
    path: "ring buffer",
  })) as { error?: string; candidates?: string[] };

  assert.equal(res.error, "ambiguous");
  assert.ok(Array.isArray(res.candidates));
  assert.equal(res.candidates.length, 2);
  assert.deepEqual([...res.candidates].sort(), [
    "DailyNotes/ring buffer.md",
    "Notes/ring buffer.md",
  ]);
  assert.equal(fake.openedNotes.length, 0);
});

test("3. propose_edit -> apply_edit requires post-proposal split-chunk confirmation", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const newContent = "# 會議紀錄\n\n- 重點 A\n- 重點 B\n";

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  const proposed = (await dispatcher.call("propose_edit", {
    path: targetRel,
    newContent,
  })) as { proposalId?: string };
  assert.ok(proposed.proposalId);
  assert.equal(fake.proposals.length, 1);

  const beforeConfirm = await dispatcher.call("apply_edit", {
    proposalId: proposed.proposalId,
  });
  assert.deepEqual(beforeConfirm, { error: "not_confirmed" });

  dispatcher.onInputTranscription("確");
  dispatcher.onInputTranscription("認");

  const afterConfirm = await dispatcher.call("apply_edit", {
    proposalId: proposed.proposalId,
  });
  assert.ok("ok" in afterConfirm && afterConfirm.ok);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), newContent);
});

test("4. confirmation spoken before propose_edit does not count", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  dispatcher.onInputTranscription("先確認一下");

  const proposed = (await dispatcher.call("propose_edit", {
    path: "Notes/會議紀錄 - 韌體週會.md",
    newContent: "# Updated\n",
  })) as { proposalId?: string };
  assert.ok(proposed.proposalId);

  dispatcher.onInputTranscription("好");

  const applyRes = await dispatcher.call("apply_edit", {
    proposalId: proposed.proposalId,
  });
  assert.deepEqual(applyRes, { error: "not_confirmed" });
});

test("5. floatToPcm16Base64 and pcm16Base64ToFloat round-trip within tolerance without overflow", () => {
  const input = new Float32Array([
    -1.0,
    -0.75,
    -0.12345,
    0.0,
    0.12345,
    0.5,
    1.0,
  ]);
  const b64 = floatToPcm16Base64(input);
  const output = pcm16Base64ToFloat(b64);

  assert.equal(output.length, input.length);
  const maxErr = 2 / 32768;
  for (let i = 0; i < input.length; i++) {
    const err = Math.abs(output[i] - input[i]);
    assert.ok(
      err < maxErr,
      `Sample ${i} error ${err} >= ${maxErr} (in=${input[i]}, out=${output[i]})`,
    );
  }
  assert.ok(output[0] < -0.999 && output[0] >= -1.0);
  assert.ok(output[input.length - 1] > 0.999 && output[input.length - 1] <= 1.0);
});

test("6. unknown tool name returns { error: 'unknown_tool' }", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  const res = await dispatcher.call("non_existent_tool", { foo: "bar" });
  assert.deepEqual(res, { error: "unknown_tool" });
});

test("7. get_current_note reflects host.currentNotePath after open_note and manual switch", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  await dispatcher.call("open_note", { path: "Notes/FreeRTOS 排程器.md" });
  fake.currentNote = "Notes/咖啡沖煮參數.md";

  const cur = await dispatcher.call("get_current_note", {});
  assert.deepEqual(cur, {
    path: "Notes/咖啡沖煮參數.md",
    name: "咖啡沖煮參數",
  });
});

test("8. show_sources resolves note names and drops excluded notes", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  const res = await dispatcher.call("show_sources", {
    paths: ["薪資與獎金", "咖啡沖煮參數"],
  });
  assert.deepEqual(res, {
    ok: true,
    paths: ["Notes/咖啡沖煮參數.md"],
  });
  assert.deepEqual(fake.shownSources, [["Notes/咖啡沖煮參數.md"]]);
});

test("9. long Chinese path backup filename stays <= 255 UTF-8 bytes and apply_edit clears proposal panel", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const longTitle = "測".repeat(60);
  const targetRel = `深/${longTitle}.md`;
  const targetAbs = path.join(vaultDir, targetRel);
  const newContent = "# 長路徑筆記\n\n已更新內容\n";
  await io.write(targetRel, "# 長路徑筆記\n\n原始內容\n");

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  const proposed = (await dispatcher.call("propose_edit", {
    path: targetRel,
    newContent,
  })) as { proposalId?: string };
  assert.ok(proposed.proposalId);

  dispatcher.onInputTranscription("確");
  dispatcher.onInputTranscription("認");

  const applied = (await dispatcher.call("apply_edit", {
    proposalId: proposed.proposalId,
  })) as { ok?: boolean; backupPath?: string };
  assert.equal(applied.ok, true);
  assert.ok(applied.backupPath);
  const backupFilename = path.posix.basename(applied.backupPath);
  assert.ok(
    Buffer.byteLength(backupFilename, "utf8") <= 255,
    `Backup filename too long: ${Buffer.byteLength(backupFilename, "utf8")} bytes`,
  );
  assert.equal(fake.proposals[fake.proposals.length - 1], null);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), newContent);
});

test("10. replyLanguage follows the user's latest speech", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, createFakeHost().host);
  assert.equal(dispatcher.replyLanguage, null);
  dispatcher.onInputTranscription("Put three key points ");
  dispatcher.onInputTranscription("at the top.");
  assert.equal(dispatcher.replyLanguage, "English");
  dispatcher.onTurnComplete();
  dispatcher.onInputTranscription("把這篇的 OP 比例改成 8%");
  assert.equal(dispatcher.replyLanguage, "Chinese");
  dispatcher.onTurnComplete();
  dispatcher.onInputTranscription("Undo it.");
  assert.equal(dispatcher.replyLanguage, "English");
});

test("11. only a standalone confirmation unlocks apply_edit (no substring match)", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const original = fs.readFileSync(targetAbs, "utf8");

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  const rejected = [
    "不要確認",
    "先不要確認",
    "我想確認一下第二段",
    "don't confirm yet",
    "I can't confirm that",
    "請說「確認」",
    "Please say confirm.",
    "確認……不對，不要",
  ];
  for (const phrase of rejected) {
    const proposed = (await dispatcher.call("propose_edit", {
      path: targetRel,
      newContent: "WIPED\n",
    })) as { proposalId?: string };
    assert.ok(proposed.proposalId);
    dispatcher.onInputTranscription(phrase);
    const res = await dispatcher.call("apply_edit", { proposalId: proposed.proposalId });
    assert.deepEqual(res, { error: "not_confirmed" }, phrase);
    dispatcher.onTurnComplete();
    assert.equal(fs.readFileSync(targetAbs, "utf8"), original, phrase);
  }

  const proposed = (await dispatcher.call("propose_edit", {
    path: targetRel,
    newContent: "APPLIED\n",
  })) as { proposalId?: string };
  dispatcher.onInputTranscription(" 確認。");
  const res = await dispatcher.call("apply_edit", { proposalId: proposed.proposalId });
  assert.ok("ok" in res && res.ok);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "APPLIED\n");
});

test("12. excluded folders changed mid-session apply to the next tool call", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const settings = { excludedFolders: [] as string[] };
  const dispatcher = new ToolDispatcher(io, () => settings.excludedFolders, BACKUP_DIR, createFakeHost().host);
  const targetRel = "Notes/會議紀錄 - 韌體週會.md";

  const before = (await dispatcher.call("read_note", { path: targetRel })) as { content?: string };
  assert.ok(before.content);
  const proposed = (await dispatcher.call("propose_edit", { path: targetRel, newContent: "x\n" })) as {
    proposalId?: string;
  };
  assert.ok(proposed.proposalId);

  // The settings tab replaces the array, as main.ts does.
  settings.excludedFolders = ["notes"];

  assert.deepEqual(await dispatcher.call("read_note", { path: targetRel }), { error: "excluded" });
  const search = (await dispatcher.call("search_content", { keywords: ["會議"] })) as {
    results: { path: string }[];
  };
  assert.equal(search.results.some((r) => r.path.startsWith("Notes/")), false);

  // A proposal made before the change can no longer be applied.
  dispatcher.onInputTranscription("確認");
  assert.deepEqual(await dispatcher.call("apply_edit", { proposalId: proposed.proposalId }), { error: "excluded" });
});

test("13. Confirm and Cancel buttons in the panel save or withdraw the proposal", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const original = fs.readFileSync(targetAbs, "utf8");
  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);

  // Cancel: the proposal is gone, the panel is cleared, and a later spoken "確認" cannot apply it.
  const first = (await dispatcher.call("propose_edit", { path: targetRel, newContent: "cancelled\n" })) as {
    proposalId: string;
  };
  assert.equal(dispatcher.cancelFromPanel("wrong-id"), false);
  assert.equal(dispatcher.cancelFromPanel(first.proposalId), true);
  assert.equal(fake.proposals.at(-1), null);
  dispatcher.onInputTranscription("確認");
  assert.deepEqual(await dispatcher.call("apply_edit", { proposalId: first.proposalId }), {
    error: "proposal_not_found",
  });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), original);

  // Confirm: saves at once, without a spoken confirmation, and clears the panel.
  const second = (await dispatcher.call("propose_edit", { path: targetRel, newContent: "saved\n" })) as {
    proposalId: string;
  };
  const saved = (await dispatcher.confirmFromPanel(second.proposalId)) as { ok?: boolean };
  assert.equal(saved.ok, true);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "saved\n");
  assert.equal(fake.proposals.at(-1), null);
  // A second press does nothing.
  assert.deepEqual(await dispatcher.confirmFromPanel(second.proposalId), { error: "proposal_not_found" });

  // A failed save withdraws the proposal, so it cannot be applied later.
  const third = (await dispatcher.call("propose_edit", { path: targetRel, newContent: "third\n" })) as {
    proposalId: string;
  };
  fs.writeFileSync(targetAbs, "changed elsewhere\n");
  assert.deepEqual(await dispatcher.confirmFromPanel(third.proposalId), { error: "content_changed" });
  assert.deepEqual(await dispatcher.call("apply_edit", { proposalId: third.proposalId }), {
    error: "proposal_not_found",
  });
});

test("14. apply_edit waits for confirmSettleMs so trailing transcription cancels partial Confirm; confirmFromPanel does not wait", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const original = fs.readFileSync(targetAbs, "utf8");
  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);
  dispatcher.confirmSettleMs = 80;

  const proposed = (await dispatcher.call("propose_edit", {
    path: targetRel,
    newContent: "OVERRIDDEN\n",
  })) as { proposalId: string };

  dispatcher.onInputTranscription("Confirm");
  const applyPromise = dispatcher.call("apply_edit", { proposalId: proposed.proposalId });
  await new Promise((r) => setTimeout(r, 15));
  dispatcher.onInputTranscription(" that the date is right");

  assert.deepEqual(await applyPromise, { error: "not_confirmed" });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), original);

  // Panel Confirm does not wait for confirmSettleMs.
  dispatcher.confirmSettleMs = 5_000;
  dispatcher.onInputTranscription("hmm");
  const t0 = Date.now();
  const panelRes = (await dispatcher.confirmFromPanel(proposed.proposalId)) as { ok?: boolean };
  const elapsed = Date.now() - t0;
  assert.equal(panelRes.ok, true);
  assert.ok(elapsed < 500, `confirmFromPanel waited ${elapsed}ms`);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "OVERRIDDEN\n");
});

test("15. failed or throwing propose_edit clears the panel proposal", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  let shouldThrow = false;
  const wrappedIo = Object.assign(Object.create(io), {
    read: async (p: string) => {
      if (shouldThrow) throw new Error("disk error");
      return io.read(p);
    },
  });

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(wrappedIo, EXCLUDED, BACKUP_DIR, fake.host);

  const p1 = (await dispatcher.call("propose_edit", {
    path: "Notes/會議紀錄 - 韌體週會.md",
    newContent: "v1\n",
  })) as { proposalId?: string };
  assert.ok(p1.proposalId);
  assert.ok(fake.proposals.at(-1) !== null);

  const notFound = await dispatcher.call("propose_edit", {
    path: "Notes/DoesNotExist.md",
    newContent: "v2\n",
  });
  assert.deepEqual(notFound, { error: "not_found" });
  assert.equal(fake.proposals.at(-1), null);

  const p2 = (await dispatcher.call("propose_edit", {
    path: "Notes/會議紀錄 - 韌體週會.md",
    newContent: "v3\n",
  })) as { proposalId?: string };
  assert.ok(p2.proposalId);
  assert.ok(fake.proposals.at(-1) !== null);

  shouldThrow = true;
  const threw = (await dispatcher.call("propose_edit", {
    path: "Notes/會議紀錄 - 韌體週會.md",
    newContent: "v4\n",
  })) as { error?: string };
  assert.match(threw.error ?? "", /disk error/);
  assert.equal(fake.proposals.at(-1), null);
});

test("16. confirmFromPanel does not clear the panel again on proposal_already_used", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  let pauseRead = false;
  let waiters = 0;
  let firstStarted!: () => void;
  const firstPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  let bothReady!: () => void;
  const readyPromise = new Promise<void>((r) => {
    bothReady = r;
  });
  let releaseReads!: () => void;
  const released = new Promise<void>((r) => {
    releaseReads = r;
  });

  const slowIo = Object.assign(Object.create(io), {
    read: async (p: string) => {
      if (pauseRead && p === targetRel) {
        waiters++;
        if (waiters === 1) firstStarted();
        if (waiters === 2) bothReady();
        await released;
      }
      return io.read(p);
    },
  });

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(slowIo, EXCLUDED, BACKUP_DIR, fake.host);
  dispatcher.confirmSettleMs = 0;

  const proposed = (await dispatcher.call("propose_edit", {
    path: targetRel,
    newContent: "RACED\n",
  })) as { proposalId: string };
  dispatcher.onInputTranscription("Confirm");

  pauseRead = true;
  const voiceApply = dispatcher.call("apply_edit", { proposalId: proposed.proposalId });
  await firstPromise;
  const panelConfirm = dispatcher.confirmFromPanel(proposed.proposalId);
  await readyPromise;
  releaseReads();

  const [voiceRes, panelRes] = await Promise.all([voiceApply, panelConfirm]);
  assert.ok("ok" in voiceRes && voiceRes.ok);
  assert.deepEqual(panelRes, { error: "proposal_already_used" });
  // Only one null from the winning apply_edit, not a second clear from confirmFromPanel.
  assert.equal(fake.proposals.filter((p) => p === null).length, 1);
});

test("17. dispatch routes propose_create and propose_rename with buffer clearing, showProposal, and panel confirm/cancel", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const toolNames = TOOL_DECLARATIONS.map((d) => d.name);
  assert.equal(toolNames.includes("propose_create"), true);
  assert.equal(toolNames.includes("propose_rename"), true);

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(io, EXCLUDED, BACKUP_DIR, fake.host);
  dispatcher.confirmSettleMs = 0;

  // Earlier "確認" cannot confirm a subsequent propose_create.
  dispatcher.onInputTranscription("確認");
  const created = (await dispatcher.call("propose_create", {
    path: "Notes/Dispatched Note",
    content: "# Dispatched\n",
  })) as { proposalId: string; kind: string; path: string };
  assert.equal(created.kind, "create");
  assert.equal(created.path, "Notes/Dispatched Note.md");
  assert.equal(fake.proposals.at(-1)?.kind, "create");

  assert.deepEqual(await dispatcher.call("apply_edit", { proposalId: created.proposalId }), {
    error: "not_confirmed",
  });
  dispatcher.onInputTranscription("confirm");
  const appliedCreate = (await dispatcher.call("apply_edit", { proposalId: created.proposalId })) as {
    ok?: boolean;
  };
  assert.equal(appliedCreate.ok, true);
  assert.equal(fs.readFileSync(path.join(vaultDir, "Notes/Dispatched Note.md"), "utf8"), "# Dispatched\n");
  assert.equal(fake.proposals.at(-1), null);

  // propose_rename works with panel confirm and failure clears panel proposal.
  const badRename = await dispatcher.call("propose_rename", {
    path: "Notes/Dispatched Note.md",
    newName: "bad/name",
  });
  assert.deepEqual(badRename, { error: "invalid_path" });
  assert.equal(fake.proposals.at(-1), null);

  const renamed = (await dispatcher.call("propose_rename", {
    path: "Notes/Dispatched Note.md",
    newName: "Renamed Note",
  })) as { proposalId: string; kind: string; newPath: string };
  assert.equal(renamed.kind, "rename");
  assert.equal(renamed.newPath, "Notes/Renamed Note.md");
  assert.equal(fake.proposals.at(-1)?.kind, "rename");

  const panelConfirm = (await dispatcher.confirmFromPanel(renamed.proposalId)) as { ok?: boolean };
  assert.equal(panelConfirm.ok, true);
  assert.equal(fs.existsSync(path.join(vaultDir, "Notes/Renamed Note.md")), true);
  assert.equal(fs.existsSync(path.join(vaultDir, "Notes/Dispatched Note.md")), false);
  assert.equal(fake.proposals.at(-1), null);
});

test("18. system prompt includes propose_create, propose_rename, undo/notice, and search_titles internal link rules in default and role modes", () => {
  const undoDecl = TOOL_DECLARATIONS.find((d) => d.name === "undo_last_edit");
  assert.match(undoDecl?.description ?? "", /create.*rename/i);

  for (const prompt of [
    buildSystemPrompt("A", "2026-12-18"),
    buildSystemPrompt("B", "2026-12-18", TEMPLATE_ROLES[0]),
  ]) {
    assert.match(prompt, /propose_create/);
    assert.match(prompt, /propose_rename/);
    assert.match(prompt, /\[\[internal link\]\].*search_titles/i);
    assert.match(prompt, /already_exists/);
    assert.match(prompt, /notice/);
  }
});

test("19. thrown create error on confirmFromPanel and apply_edit resolves to { error } and clears panel", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const throwingIo = Object.assign(Object.create(io), {
    create: async () => {
      throw new Error("disk full");
    },
  });

  const fake = createFakeHost();
  const dispatcher = new ToolDispatcher(throwingIo, EXCLUDED, BACKUP_DIR, fake.host);
  dispatcher.confirmSettleMs = 0;

  const p1 = (await dispatcher.call("propose_create", {
    path: "Notes/WillFail1",
    content: "hello",
  })) as { proposalId: string };
  assert.ok(fake.proposals.at(-1) !== null);

  const panelRes = (await dispatcher.confirmFromPanel(p1.proposalId)) as { error?: string };
  assert.deepEqual(panelRes, { error: "disk full" });
  assert.equal(fake.proposals.at(-1), null);

  const p2 = (await dispatcher.call("propose_create", {
    path: "Notes/WillFail2",
    content: "hello",
  })) as { proposalId: string };
  assert.ok(fake.proposals.at(-1) !== null);
  dispatcher.onInputTranscription("確認建立");
  const voiceRes = (await dispatcher.call("apply_edit", { proposalId: p2.proposalId })) as {
    error?: string;
  };
  assert.deepEqual(voiceRes, { error: "disk full" });
  assert.equal(fake.proposals.at(-1), null);
});
