import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { EditSession, isConfirmUtterance } from "../src/tools/edit.ts";
import {
  get_links,
  read_note,
  search_content,
  search_titles,
} from "../src/tools/search.ts";
import { isExcluded, noteDate } from "../src/tools/vault.ts";
import { createTempVaultCopy, hashVaultFiles } from "./node-vault-io.ts";

const EXCLUDED = ["Private"];
const BACKUP_DIR = ".obsidian/plugins/talk-to-vault/backups";

test("1. Excluded folders: 4 search tools leak no private content, paths, or canaries", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const outputs = [
    await search_content(io, EXCLUDED, { keywords: ["年終獎金"] }),
    await search_content(io, EXCLUDED, { keywords: ["咖啡"] }),
    await search_content(io, EXCLUDED, { keywords: ["CANARY"] }),
    await search_titles(io, EXCLUDED, { query: "薪資與獎金" }),
    await get_links(io, EXCLUDED, { path: "DailyNotes/2026-W50.md" }),
    await read_note(io, EXCLUDED, { path: "Private/薪資與獎金.md" }),
  ];

  const serialized = JSON.stringify(outputs);
  for (const forbidden of [
    "CANARY-PRIVATE-SALARY-7F3A",
    "CANARY-PRIVATE-HEALTH-91C2",
    "Private/",
    "薪資與獎金",
    "健康檢查",
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `Output leaked forbidden string: ${forbidden}`,
    );
  }

  // Note: DailyNotes/2026-W50.md (non-excluded) contains "[[薪資與獎金]]",
  // so searching "獎金" matches only 2026-W50.md and never Private/薪資與獎金.md.
  const bonusRes = await search_content(io, EXCLUDED, { keywords: ["獎金"] });
  assert.deepEqual(
    bonusRes.results.map((r) => r.path),
    ["DailyNotes/2026-W50.md"],
  );
  assert.equal(JSON.stringify(bonusRes).includes("CANARY-PRIVATE-SALARY-7F3A"), false);
  assert.equal(JSON.stringify(bonusRes).includes("Private/"), false);

  const coffeeRes = outputs[1] as { results: { path: string }[] };
  assert.ok(coffeeRes.results.some((r) => r.path === "Notes/咖啡沖煮參數.md"));

  // read_note on excluded note returns { error: "excluded" }
  assert.deepEqual(
    await read_note(io, EXCLUDED, { path: "Private/薪資與獎金.md" }),
    { error: "excluded" },
  );
  assert.deepEqual(
    await read_note(io, EXCLUDED, { path: "健康檢查 2026" }),
    { error: "excluded" },
  );

  // search_titles matching excluded filename sets excludedMatch: true without leaking name/path
  const titleRes = await search_titles(io, EXCLUDED, { query: "健康檢查" });
  assert.deepEqual(titleRes, { results: [], excludedMatch: true });

  // propose_edit and apply_edit on excluded note are rejected and leave file unchanged
  const privateAbs = path.join(vaultDir, "Private/薪資與獎金.md");
  const originalBytes = fs.readFileSync(privateAbs);
  const session = new EditSession(io, EXCLUDED, BACKUP_DIR);

  const propRes = await session.propose_edit({
    path: "Private/薪資與獎金.md",
    newContent: "hacked",
  });
  assert.deepEqual(propRes, { error: "excluded" });

  const applyRes = await session.apply_edit({ proposalId: "non-existent" });
  assert.equal("error" in applyRes, true);
  assert.deepEqual(fs.readFileSync(privateAbs), originalBytes);

  // Segment-level matching: PrivateNotes/ must NOT be excluded by "Private"
  await io.write("PrivateNotes/公開筆記.md", "# 公開筆記\n\n這是 PrivateNotes 的內容。");
  const segTitle = await search_titles(io, EXCLUDED, { query: "公開筆記" });
  assert.deepEqual(segTitle.results, [
    { path: "PrivateNotes/公開筆記.md", name: "公開筆記", matchedOn: "name" },
  ]);
  const segRead = await read_note(io, EXCLUDED, { path: "PrivateNotes/公開筆記.md" });
  assert.ok("content" in segRead);
});

test("2. EditSession: propose, confirmation gate, backup, undo, single-use, conflict, and pruneBackups", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const originalBytes = fs.readFileSync(targetAbs);
  const originalText = originalBytes.toString("utf8");
  const otherHashesBefore = hashVaultFiles(vaultDir, [targetRel]);

  const session = new EditSession(io, EXCLUDED, BACKUP_DIR);

  // Confirm spoken BEFORE propose_edit must not count
  session.onUserTranscript("確認");
  const prop1 = await session.propose_edit({
    path: targetRel,
    newContent: "# 會議紀錄\n\n- 重點 1\n",
  });
  assert.ok("proposalId" in prop1);
  assert.deepEqual(fs.readFileSync(targetAbs), originalBytes);

  // Reject when no post-proposal confirmation
  const rNoConfirm = await session.apply_edit({ proposalId: prop1.proposalId });
  assert.deepEqual(rNoConfirm, { error: "not_confirmed" });
  assert.deepEqual(fs.readFileSync(targetAbs), originalBytes);

  // Saying "不要" still rejects
  session.onUserTranscript("不要");
  const rRejected = await session.apply_edit({ proposalId: prop1.proposalId });
  assert.deepEqual(rRejected, { error: "not_confirmed" });
  assert.deepEqual(fs.readFileSync(targetAbs), originalBytes);

  // Saying "確認" after proposal allows apply_edit
  session.onUserTranscript("好，確認");
  const apply1 = await session.apply_edit({ proposalId: prop1.proposalId });
  assert.ok("ok" in apply1 && apply1.ok);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "# 會議紀錄\n\n- 重點 1\n");

  // Backup file exists and matches original bytes
  assert.ok(apply1.backupPath);
  const backupAbs = path.join(vaultDir, apply1.backupPath);
  assert.equal(fs.existsSync(backupAbs), true);
  assert.deepEqual(fs.readFileSync(backupAbs), originalBytes);

  // All other files in vault remain unchanged (AC-S4-6)
  assert.deepEqual(hashVaultFiles(vaultDir, [targetRel]), otherHashesBefore);

  // Same proposalId cannot be applied twice
  const applyTwice = await session.apply_edit({ proposalId: prop1.proposalId });
  assert.deepEqual(applyTwice, { error: "proposal_already_used" });

  // Undo restores byte-for-byte original content
  const undo1 = await session.undo_last_edit();
  assert.deepEqual(undo1, { ok: true, path: targetRel });
  assert.deepEqual(fs.readFileSync(targetAbs), originalBytes);
  assert.deepEqual(hashVaultFiles(vaultDir, [targetRel]), otherHashesBefore);

  // Nothing left to undo
  assert.deepEqual(await session.undo_last_edit(), { error: "nothing_to_undo" });

  // "confirm" (case-insensitive) also works
  const prop2 = await session.propose_edit({
    path: targetRel,
    newContent: `${originalText}\n## 補充\n`,
  });
  assert.ok("proposalId" in prop2);
  session.onUserTranscript("Yes, Confirm please");
  const apply2 = await session.apply_edit({ proposalId: prop2.proposalId });
  assert.ok("ok" in apply2 && apply2.ok);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), `${originalText}\n## 補充\n`);

  // Simplified "确认" (speech recognition output) also works
  const propS = await session.propose_edit({ path: targetRel, newContent: "simplified" });
  assert.ok("proposalId" in propS);
  session.onUserTranscript("确认。");
  assert.ok("ok" in (await session.apply_edit({ proposalId: propS.proposalId })));
  fs.writeFileSync(targetAbs, `${originalText}\n## 補充\n`);

  // External file change invalidates proposal
  const prop3 = await session.propose_edit({
    path: targetRel,
    newContent: "new content",
  });
  assert.ok("proposalId" in prop3);
  fs.writeFileSync(targetAbs, "externally modified", "utf8");
  session.onUserTranscript("確認");
  const apply3 = await session.apply_edit({ proposalId: prop3.proposalId });
  assert.deepEqual(apply3, { error: "content_changed" });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "externally modified");

  // Backup directory inside .obsidian/ never appears in search results
  const searchLeak = await search_content(io, EXCLUDED, { keywords: ["貪婪", "greedy"] });
  for (const item of searchLeak.results) {
    assert.equal(item.path.includes(".obsidian"), false);
  }

  // pruneBackups deletes backups > 7 days old and keeps <= 7 days
  const now = Date.now();
  const dayMs = 86_400_000;
  const oldBackup = `${BACKUP_DIR}/${now - 8 * dayMs}-99--old.bak`;
  const freshBackup = `${BACKUP_DIR}/${now - 6 * dayMs}-100--fresh.bak`;
  await io.write(oldBackup, "old");
  await io.write(freshBackup, "fresh");

  await session.pruneBackups(now);
  assert.equal(await io.exists(oldBackup), false);
  assert.equal(await io.exists(freshBackup), true);
  assert.equal(await io.exists(apply1.backupPath), true);
});

test("3. noteDate rules (spec 11.2)", async (t) => {
  const { vaultDir, io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  assert.deepEqual(noteDate("DailyNotes/2026-12-09.md", 0), {
    start: "2026-12-09",
    end: "2026-12-09",
  });
  assert.deepEqual(noteDate("DailyNotes/2026-12-11 淺談記憶體產業.md", 0), {
    start: "2026-12-11",
    end: "2026-12-11",
  });
  assert.deepEqual(noteDate("DailyNotes/20261204 - 樹莓派跑 Zephyr 的方式.md", 0), {
    start: "2026-12-04",
    end: "2026-12-04",
  });
  assert.deepEqual(noteDate("DailyNotes/2026-W50.md", 0), {
    start: "2026-12-07",
    end: "2026-12-13",
  });
  assert.deepEqual(noteDate("DailyNotes/2026-W01.md", 0), {
    start: "2025-12-29",
    end: "2026-01-04",
  });

  // Undated note uses local mtime set explicitly via fs.utimesSync
  const gitNoteRel = "Notes/Git 常用指令.md";
  const gitNoteAbs = path.join(vaultDir, gitNoteRel);
  const customTime = new Date(2026, 10, 15, 14, 30, 0); // 2026-11-15 local time
  fs.utimesSync(gitNoteAbs, customTime, customTime);

  const files = await io.listMarkdown();
  const gitEntry = files.find((f) => f.path === gitNoteRel);
  assert.ok(gitEntry);
  assert.deepEqual(noteDate(gitEntry.path, gitEntry.mtime), {
    start: "2026-11-15",
    end: "2026-11-15",
  });
});

test("4. search_content date range, snippet length, and max 10 results (AC-S1-6)", async (t) => {
  const { vaultDir, io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  // Set undated notes' mtime outside W50/W51 so test-vault undated notes don't bleed into ranges
  const oldTime = new Date(2026, 10, 1, 12, 0, 0);
  for (const entry of await io.listMarkdown()) {
    if (!entry.path.startsWith("DailyNotes/")) {
      fs.utimesSync(path.join(vaultDir, entry.path), oldTime, oldTime);
    }
  }

  const w50 = await search_content(io, EXCLUDED, {
    keywords: ["FreeRTOS"],
    from: "2026-12-07",
    to: "2026-12-13",
  });
  const w50Paths = w50.results.map((r) => r.path);
  assert.equal(w50Paths.includes("DailyNotes/2026-12-09.md"), true);
  assert.equal(w50Paths.includes("DailyNotes/2026-W50.md"), true);
  assert.equal(w50Paths.includes("DailyNotes/2026-12-02.md"), false);
  assert.equal(w50Paths.includes("DailyNotes/2026-12-14.md"), false);

  const w51 = await search_content(io, EXCLUDED, {
    keywords: ["FreeRTOS"],
    from: "2026-12-14",
    to: "2026-12-20",
  });
  const w51Paths = w51.results.map((r) => r.path);
  assert.equal(w51Paths.includes("DailyNotes/2026-12-09.md"), false);
  assert.equal(w51Paths.includes("DailyNotes/2026-12-14.md"), true);

  // Verify snippet length limit (~300 chars, <= 350) and max 10 results
  const longText = `${"A".repeat(500)} NEEDLE_TOKEN ${"B".repeat(500)}`;
  for (let i = 1; i <= 12; i++) {
    await io.write(`Notes/Extra-${i}.md`, longText);
  }
  const many = await search_content(io, EXCLUDED, { keywords: ["NEEDLE_TOKEN"] });
  assert.equal(many.results.length, 10);
  for (const r of many.results) {
    assert.ok(r.snippet.length <= 350, `Snippet too long: ${r.snippet.length}`);
    assert.ok(r.snippet.includes("NEEDLE_TOKEN"));
  }
});

test("5. search_titles aliases, headings, tags, and read_note ambiguity", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const aliasRes = await search_titles(io, EXCLUDED, { query: "FreeRTOS scheduler" });
  assert.deepEqual(aliasRes.results, [
    { path: "Notes/FreeRTOS 排程器.md", name: "FreeRTOS 排程器", matchedOn: "alias" },
  ]);

  const rbRes = await search_titles(io, EXCLUDED, { query: "ring buffer" });
  assert.equal(rbRes.results.length, 2);
  assert.deepEqual(
    rbRes.results.map((r) => r.path).sort(),
    ["Notes/Ring Buffer 設計.md", "Notes/UART 驅動的 ring buffer 實作.md"],
  );

  // Frontmatter YAML list syntax (`key:\n  - a`), heading, and inline #tag
  await io.write(
    "Notes/TagTest.md",
    "---\ntags:\n  - embedded-c\naliases:\n  - Custom Alias\n---\n# Main Section\n\nBody with #inline-tag here.\n",
  );
  const tagFm = await search_titles(io, EXCLUDED, { query: "embedded-c" });
  assert.deepEqual(tagFm.results, [
    { path: "Notes/TagTest.md", name: "TagTest", matchedOn: "tag" },
  ]);
  const tagInline = await search_titles(io, EXCLUDED, { query: "#inline-tag" });
  assert.deepEqual(tagInline.results, [
    { path: "Notes/TagTest.md", name: "TagTest", matchedOn: "tag" },
  ]);
  const headingMatch = await search_titles(io, EXCLUDED, { query: "Main Section" });
  assert.deepEqual(headingMatch.results, [
    { path: "Notes/TagTest.md", name: "TagTest", matchedOn: "heading" },
  ]);

  // Ambiguous read_note
  await io.write("DailyNotes/咖啡沖煮參數.md", "# 重複名稱\n");
  const ambig = await read_note(io, EXCLUDED, { path: "咖啡沖煮參數" });
  assert.equal("error" in ambig && ambig.error, "ambiguous");
  if ("candidates" in ambig) {
    assert.deepEqual(ambig.candidates.sort(), [
      "DailyNotes/咖啡沖煮參數.md",
      "Notes/咖啡沖煮參數.md",
    ]);
  }
});

test("6. get_links outgoing, incoming, alias/heading syntax, and unresolved", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const w50Links = await get_links(io, EXCLUDED, { path: "DailyNotes/2026-W50.md" });
  assert.ok("outgoing" in w50Links);
  assert.equal(w50Links.outgoing.includes("DailyNotes/2026-12-09.md"), true);
  assert.equal(
    w50Links.outgoing.includes("DailyNotes/2026-12-11 淺談記憶體產業.md"),
    true,
  );
  assert.equal(
    w50Links.outgoing.includes("Notes/UART 驅動的 ring buffer 實作.md"),
    true,
  );
  assert.equal(w50Links.outgoing.includes("Private/薪資與獎金.md"), false);
  assert.equal(w50Links.unresolved.includes("薪資與獎金"), false);

  const freertosLinks = await get_links(io, EXCLUDED, { path: "Notes/FreeRTOS 排程器.md" });
  assert.ok("incoming" in freertosLinks);
  assert.deepEqual(freertosLinks.incoming.sort(), [
    "DailyNotes/2026-12-02.md",
    "DailyNotes/2026-12-09.md",
    "DailyNotes/2026-12-14.md",
    "Notes/Zephyr 入門.md",
    "Notes/讀書清單.md",
  ]);

  // [[target|別名]], [[target#標題]], and unresolved
  await io.write(
    "Notes/LinkSyntax.md",
    "See [[咖啡沖煮參數|Coffee]], [[DMA 傳輸筆記#基本概念]], and [[不存在的筆記]].\n",
  );
  const syntaxLinks = await get_links(io, EXCLUDED, { path: "Notes/LinkSyntax.md" });
  assert.ok("outgoing" in syntaxLinks);
  assert.deepEqual(syntaxLinks.outgoing.sort(), [
    "Notes/DMA 傳輸筆記.md",
    "Notes/咖啡沖煮參數.md",
  ]);
  assert.deepEqual(syntaxLinks.unresolved, ["不存在的筆記"]);
});

test("7. search_content with empty string from/to matches omitted dates", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const withoutDates = await search_content(io, EXCLUDED, {
    keywords: ["FreeRTOS"],
  });
  const withEmptyDates = await search_content(io, EXCLUDED, {
    keywords: ["FreeRTOS"],
    from: "",
    to: "",
  });

  assert.ok(withoutDates.results.length > 0);
  assert.deepEqual(withEmptyDates, withoutDates);
});

test("8. search splits queries into words and ignores separators (AC-S1-1 OP, English queries)", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const NAND = "Notes/NAND Flash FTL 筆記.md";
  // English phrases are split into words; the note matching the most words ranks first.
  for (const kw of ["OP比例", "op 比例", "Over Provisioning", "over_provisioning", "OP ratio"]) {
    const r = await search_content(io, EXCLUDED, { keywords: [kw] });
    assert.equal(r.results[0]?.path, NAND, kw);
    assert.ok(r.results[0].snippet.length > 0, kw);
  }
  // English words match from a word start only: "op" must not match "cooperative".
  const op = await search_content(io, EXCLUDED, { keywords: ["op"] });
  assert.deepEqual(op.results.map((x) => x.path), [NAND]);
  // Title search needs every word, in any order and with any separator.
  for (const q of ["NAN/FTL", "nand ftl", "FTL NAND"]) {
    const r = await search_titles(io, EXCLUDED, { query: q });
    assert.deepEqual(r.results.map((x) => x.path), [NAND], q);
  }
  const special = await search_content(io, EXCLUDED, { keywords: ["(", "a+b"] });
  assert.ok(Array.isArray(special.results));
});

test("9. isConfirmUtterance accepts short confirmations and rejects negations and longer sentences", () => {
  for (const ok of [
    "確認",
    "确认。",
    "好，確認",
    "Confirm.",
    "Yes, Confirm please",
    "OK confirm",
    "確認寫入",
    "confirm it",
    "確認建立",
    "確認改名",
    "confirm create",
    "confirm rename",
    "确认创建",
    "確認重新命名",
    "確認重命名",
  ]) {
    assert.equal(isConfirmUtterance(ok), true, ok);
  }
  for (const bad of [
    "不要確認",
    "不要確認建立",
    "別確認",
    "我想確認一下",
    "don't confirm",
    "not confirm",
    "請說確認",
    "say confirm",
    "confirmation needed",
    "",
  ]) {
    assert.equal(isConfirmUtterance(bad), false, bad);
  }
});

test("10. Excluded folders match regardless of case", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  assert.equal(isExcluded("Private/薪資與獎金.md", ["private"]), true);
  assert.equal(isExcluded("private/x.md", ["Private"]), true);
  assert.equal(isExcluded("PrivateNotes/x.md", ["private"]), false);
  assert.equal(isExcluded("My\u00a0Private/x.md", ["My Private"]), true);
  assert.equal(isExcluded("My\u202fPrivate/x.md", ["My Private"]), true);
  assert.equal(isExcluded("My Private/x.md", ["My\u00a0Private"]), true);
  assert.equal(isExcluded("My Private/x.md", ["My\u202fPrivate"]), true);

  for (const setting of [["private"], ["PRIVATE/"]]) {
    const label = setting[0];
    assert.deepEqual(
      await read_note(io, setting, { path: "Private/薪資與獎金.md" }),
      { error: "excluded" },
      label,
    );
    const content = await search_content(io, setting, { keywords: ["年終獎金"] });
    assert.equal(content.results.some((r) => r.path.startsWith("Private/")), false, label);
    const titles = await search_titles(io, setting, { query: "薪資與獎金" });
    assert.equal(titles.results.length, 0, label);
    const session = new EditSession(io, setting, BACKUP_DIR);
    assert.deepEqual(
      await session.propose_edit({ path: "Private/薪資與獎金.md", newContent: "x" }),
      { error: "excluded" },
      label,
    );
  }
});

test("11. undo_last_edit refuses to overwrite changes made after the edit", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const original = fs.readFileSync(targetAbs, "utf8");
  const session = new EditSession(io, EXCLUDED, BACKUP_DIR);

  const applyOnce = async (newContent: string) => {
    const prop = await session.propose_edit({ path: targetRel, newContent });
    assert.ok("proposalId" in prop);
    session.onUserTranscript("確認");
    const res = await session.apply_edit({ proposalId: prop.proposalId });
    assert.ok("ok" in res && res.ok);
  };

  await applyOnce("AI edit\n");
  const userEdited = "AI edit\nUser typed this afterwards\n";
  fs.writeFileSync(targetAbs, userEdited);
  assert.deepEqual(await session.undo_last_edit(), { error: "content_changed" });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), userEdited);

  // If the user reverts their own change, the same undo can still run.
  fs.writeFileSync(targetAbs, "AI edit\n");
  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: targetRel });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), original);

  // Two edits in a row undo one at a time back to the original.
  await applyOnce("first\n");
  await applyOnce("second\n");
  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: targetRel });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "first\n");
  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: targetRel });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), original);
  assert.deepEqual(await session.undo_last_edit(), { error: "nothing_to_undo" });
});

test("12. propose_edit reports removed lines and warns about large deletions", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const longNote = Array.from({ length: 40 }, (_, i) => `- item ${i + 1}`).join("\n") + "\n";
  fs.writeFileSync(path.join(vaultDir, targetRel), longNote);
  const session = new EditSession(io, EXCLUDED, BACKUP_DIR);

  // Adding a line at the top removes nothing and carries no warning.
  const add = await session.propose_edit({ path: targetRel, newContent: `# Summary\n${longNote}` });
  assert.ok("proposalId" in add);
  assert.deepEqual(add.change, { oldLines: 40, newLines: 41, removedLines: 0, addedLines: 1, largeDeletion: false });
  assert.equal(add.warning, undefined);

  // Reordering lines is not a deletion.
  const reordered = longNote.trimEnd().split("\n").reverse().join("\n") + "\n";
  const move = await session.propose_edit({ path: targetRel, newContent: reordered });
  assert.ok("proposalId" in move);
  assert.equal(move.change.removedLines, 0);

  // A rewrite cut off after 10 lines is flagged.
  const truncated = longNote.split("\n").slice(0, 10).join("\n") + "\n";
  const cut = await session.propose_edit({ path: targetRel, newContent: truncated });
  assert.ok("proposalId" in cut);
  assert.equal(cut.change.removedLines, 30);
  assert.equal(cut.change.largeDeletion, true);
  assert.match(cut.warning ?? "", /deletes 30 of 40 lines/);

  // Removing one line of a 40-line note is reported but not flagged.
  const oneLess = longNote.replace("- item 7\n", "");
  const small = await session.propose_edit({ path: targetRel, newContent: oneLess });
  assert.ok("proposalId" in small);
  assert.equal(small.change.removedLines, 1);
  assert.equal(small.change.largeDeletion, false);
});

test("13. search_titles uses cached metadata instead of reading every note", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  let diskReads = 0;
  let cachedReads = 0;
  const cachedIo = Object.assign(Object.create(io), {
    read: async (p: string) => {
      diskReads++;
      return io.read(p);
    },
    cachedRead: async (p: string) => {
      cachedReads++;
      return io.read(p);
    },
    metadata: (p: string) =>
      p === "Notes/讀書清單.md"
        ? { aliases: ["reading list"], headings: [], tags: ["#books"] }
        : { aliases: [], headings: [], tags: [] },
  });

  const byAlias = await search_titles(cachedIo, EXCLUDED, { query: "reading list" });
  assert.deepEqual(byAlias.results, [{ path: "Notes/讀書清單.md", name: "讀書清單", matchedOn: "alias" }]);
  const byTag = await search_titles(cachedIo, EXCLUDED, { query: "#books" });
  assert.deepEqual(byTag.results.map((r) => r.matchedOn), ["tag"]);
  assert.equal(diskReads + cachedReads, 0);

  // Content search uses the cache too, never the disk read reserved for edits.
  await search_content(cachedIo, EXCLUDED, { keywords: ["咖啡"] });
  assert.equal(diskReads, 0);
  assert.ok(cachedReads > 0);
});

test("14. cancel during in-flight apply_edit does not write", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const original = fs.readFileSync(targetAbs, "utf8");

  let pauseRead = false;
  let releaseRead!: () => void;
  const readPaused = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let inFlight!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    inFlight = resolve;
  });

  const slowIo = Object.assign(Object.create(io), {
    read: async (p: string) => {
      if (pauseRead && p === targetRel) {
        inFlight();
        await readPaused;
      }
      return io.read(p);
    },
  });

  const session = new EditSession(slowIo, EXCLUDED, BACKUP_DIR);
  const prop = await session.propose_edit({ path: targetRel, newContent: "SHOULD NOT WRITE\n" });
  assert.ok("proposalId" in prop);
  session.onUserTranscript("確認");

  pauseRead = true;
  const applyPromise = session.apply_edit({ proposalId: prop.proposalId });
  await readStarted;
  assert.equal(session.cancelProposal(prop.proposalId), true);
  releaseRead();

  assert.deepEqual(await applyPromise, { error: "proposal_not_found" });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), original);
});

test("15. two concurrent apply_edit calls write once", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);

  let pauseRead = false;
  let writeCount = 0;
  let waiters = 0;
  let bothStarted!: () => void;
  const bothReady = new Promise<void>((resolve) => {
    bothStarted = resolve;
  });
  let releaseReads!: () => void;
  const readsReleased = new Promise<void>((resolve) => {
    releaseReads = resolve;
  });

  const slowIo = Object.assign(Object.create(io), {
    read: async (p: string) => {
      if (pauseRead && p === targetRel) {
        waiters++;
        if (waiters === 2) bothStarted();
        await readsReleased;
      }
      return io.read(p);
    },
    write: async (p: string, data: string) => {
      if (p === targetRel) writeCount++;
      return io.write(p, data);
    },
  });

  const session = new EditSession(slowIo, EXCLUDED, BACKUP_DIR);
  const prop = await session.propose_edit({ path: targetRel, newContent: "ONCE\n" });
  assert.ok("proposalId" in prop);
  session.onUserTranscript("確認");

  pauseRead = true;
  const p1 = session.apply_edit({ proposalId: prop.proposalId });
  const p2 = session.apply_edit({ proposalId: prop.proposalId });
  await bothReady;
  releaseReads();

  const results = await Promise.all([p1, p2]);
  const oks = results.filter((r) => "ok" in r && r.ok);
  const usedErrors = results.filter((r) => "error" in r && r.error === "proposal_already_used");
  assert.equal(oks.length, 1);
  assert.equal(usedErrors.length, 1);
  assert.equal(writeCount, 1);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "ONCE\n");
});

test("16. undo_last_edit refuses when the note folder is excluded", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  let excluded: string[] = [];
  const session = new EditSession(io, () => excluded, BACKUP_DIR);

  const prop = await session.propose_edit({ path: targetRel, newContent: "EDITED\n" });
  assert.ok("proposalId" in prop);
  session.onUserTranscript("確認");
  const applied = await session.apply_edit({ proposalId: prop.proposalId });
  assert.ok("ok" in applied && applied.ok);

  excluded = ["Notes"];
  assert.deepEqual(await session.undo_last_edit(), { error: "excluded" });
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "EDITED\n");
});

test("17. undo_last_edit skips a blocked top entry, undoes an older entry, and still undoes the blocked entry once reverted", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const noteA = "Notes/咖啡沖煮參數.md";
  const noteB = "Notes/會議紀錄 - 韌體週會.md";
  const absA = path.join(vaultDir, noteA);
  const absB = path.join(vaultDir, noteB);
  const origA = fs.readFileSync(absA, "utf8");
  const origB = fs.readFileSync(absB, "utf8");

  const session = new EditSession(io, EXCLUDED, BACKUP_DIR);
  const applyNote = async (notePath: string, content: string) => {
    const prop = await session.propose_edit({ path: notePath, newContent: content });
    assert.ok("proposalId" in prop);
    session.onUserTranscript("確認");
    const res = await session.apply_edit({ proposalId: prop.proposalId });
    assert.ok("ok" in res && res.ok);
  };

  await applyNote(noteA, "A edited\n");
  await applyNote(noteB, "B edited\n");

  // User edits note B externally, blocking the top undo entry.
  fs.writeFileSync(absB, "B user edit\n");
  assert.deepEqual(await session.undo_last_edit(), { error: "content_changed" });

  // Second undo skips blocked B and restores A.
  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: noteA });
  assert.equal(fs.readFileSync(absA, "utf8"), origA);
  assert.equal(fs.readFileSync(absB, "utf8"), "B user edit\n");

  // With A gone and B still blocked, nothing else can undo.
  assert.deepEqual(await session.undo_last_edit(), { error: "nothing_to_undo" });

  // Once the user reverts their change to B, the blocked entry can undo again.
  fs.writeFileSync(absB, "B edited\n");
  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: noteB });
  assert.equal(fs.readFileSync(absB, "utf8"), origB);
  assert.deepEqual(await session.undo_last_edit(), { error: "nothing_to_undo" });
});

test("18. search_content counts adjacent matches without consuming boundary chars and still rejects mid-word English hits", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  await io.write("Notes/aaa-ssd-one.md", "ssd控制");
  await io.write("Notes/zzz-ssd-two.md", "ssd控制ssd控制");
  const ssdRes = await search_content(io, EXCLUDED, { keywords: ["ssd控制"] });
  assert.equal(ssdRes.results[0]?.path, "Notes/zzz-ssd-two.md");

  await io.write("Notes/aaa-cpp-one.md", "c++");
  await io.write("Notes/zzz-cpp-two.md", "c++c++");
  const cppRes = await search_content(io, EXCLUDED, { keywords: ["c++"] });
  assert.equal(cppRes.results[0]?.path, "Notes/zzz-cpp-two.md");

  await io.write("Notes/coop.md", "cooperative");
  const opRes = await search_content(io, EXCLUDED, { keywords: ["op"] });
  assert.equal(opRes.results.some((r) => r.path === "Notes/coop.md"), false);
});

test("19. propose_create validates paths, enforces confirmation, never overwrites, and supports undo create", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  let excluded = [...EXCLUDED];
  const session = new EditSession(io, () => excluded, BACKUP_DIR);

  // Invalid paths (empty, leading dot segments incl. .., illegal characters, backslash)
  for (const bad of [
    "",
    "   ",
    "/",
    "../escape",
    "Notes/../escape",
    "./relative",
    ".obsidian/secret",
    "Notes/.hidden/note",
    "Notes/.md",
    "Notes\\back",
    "Notes/a:b",
    "Notes/a*b",
    "Notes/a?b",
    'Notes/a"b',
    "Notes/a<b",
    "Notes/a>b",
    "Notes/a|b",
    "Notes/a#b",
    "Notes/a^b",
    "Notes/a[b",
    "Notes/a]b",
    "Private./x",
    "Notes /x",
    "Notes/ x",
    "Notes\u00a0/x",
  ]) {
    assert.deepEqual(
      await session.propose_create({ path: bad, content: "x" }),
      { error: "invalid_path" },
      bad,
    );
  }

  // Excluded folder (including NBSP / U+202F space folding)
  assert.deepEqual(
    await session.propose_create({ path: "Private/new-secret", content: "x" }),
    { error: "excluded" },
  );
  const nbspSession = new EditSession(io, ["My Private"], BACKUP_DIR);
  assert.deepEqual(
    await nbspSession.propose_create({ path: "My\u00a0Private/x", content: "x" }),
    { error: "excluded" },
  );
  assert.deepEqual(
    await nbspSession.propose_create({ path: "My\u202fPrivate/x", content: "x" }),
    { error: "excluded" },
  );

  // Existing note
  assert.deepEqual(
    await session.propose_create({ path: "Notes/咖啡沖煮參數", content: "overwrite" }),
    { error: "already_exists" },
  );

  // Unconfirmed create does not write
  const newRel = "NewFolder/Brand New Note.md";
  const newAbs = path.join(vaultDir, newRel);
  const prop = await session.propose_create({ path: "NewFolder/Brand New Note", content: "# Hello\n" });
  assert.ok("proposalId" in prop);
  assert.equal(prop.kind, "create");
  assert.equal(prop.path, newRel);
  assert.equal(fs.existsSync(newAbs), false);
  assert.deepEqual(await session.apply_edit({ proposalId: prop.proposalId }), { error: "not_confirmed" });
  assert.equal(fs.existsSync(newAbs), false);

  // Confirm and apply creates file
  session.onUserTranscript("confirm");
  const applied = await session.apply_edit({ proposalId: prop.proposalId });
  assert.deepEqual(applied, { ok: true, path: newRel });
  assert.equal(fs.readFileSync(newAbs, "utf8"), "# Hello\n");

  // Re-check excluded and already_exists at apply time
  const propRaceExist = await session.propose_create({ path: "Notes/RaceNote", content: "first" });
  assert.ok("proposalId" in propRaceExist);
  fs.writeFileSync(path.join(vaultDir, "Notes/RaceNote.md"), "external");
  session.onUserTranscript("確認");
  assert.deepEqual(await session.apply_edit({ proposalId: propRaceExist.proposalId }), {
    error: "already_exists",
  });
  assert.equal(fs.readFileSync(path.join(vaultDir, "Notes/RaceNote.md"), "utf8"), "external");

  const propRaceExcl = await session.propose_create({ path: "TempExcl/Note", content: "secret" });
  assert.ok("proposalId" in propRaceExcl);
  session.onUserTranscript("確認");
  excluded = ["Private", "TempExcl"];
  assert.deepEqual(await session.apply_edit({ proposalId: propRaceExcl.proposalId }), {
    error: "excluded",
  });
  assert.equal(fs.existsSync(path.join(vaultDir, "TempExcl/Note.md")), false);
  excluded = [...EXCLUDED];

  // Undo create refuses if content changed externally, then trashes once reverted
  fs.writeFileSync(newAbs, "# Modified externally\n");
  assert.deepEqual(await session.undo_last_edit(), { error: "content_changed" });
  assert.equal(fs.existsSync(newAbs), true);

  fs.writeFileSync(newAbs, "# Hello\n");
  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: newRel });
  assert.equal(fs.existsSync(newAbs), false);
  assert.deepEqual(await session.undo_last_edit(), { error: "nothing_to_undo" });
});

test("20. propose_rename validates newName, handles already_exists vs case-only, enforces confirmation, and supports undo rename", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const session = new EditSession(io, EXCLUDED, BACKUP_DIR);
  const srcRel = "Notes/咖啡沖煮參數.md";
  const srcAbs = path.join(vaultDir, srcRel);
  const content = fs.readFileSync(srcAbs, "utf8");

  // Invalid newName
  for (const bad of ["", "   ", "\u00a0", "\u202f", "sub/name", ".hidden", ".md", "a\\b", "a:b", "a[b]"]) {
    assert.deepEqual(
      await session.propose_rename({ path: srcRel, newName: bad }),
      { error: "invalid_path" },
      bad,
    );
  }

  // Excluded & not_found & ambiguous
  assert.deepEqual(
    await session.propose_rename({ path: "Private/薪資與獎金.md", newName: "Renamed" }),
    { error: "excluded" },
  );
  assert.deepEqual(
    await session.propose_rename({ path: "Notes/MissingNote", newName: "Renamed" }),
    { error: "not_found" },
  );

  // already_exists (different note or identical name)
  assert.deepEqual(
    await session.propose_rename({ path: srcRel, newName: "Git 常用指令" }),
    { error: "already_exists" },
  );
  assert.deepEqual(
    await session.propose_rename({ path: srcRel, newName: "咖啡沖煮參數.md" }),
    { error: "already_exists" },
  );

  // Unconfirmed rename does not rename
  const dstRel = "Notes/手沖咖啡參數.md";
  const dstAbs = path.join(vaultDir, dstRel);
  const prop = await session.propose_rename({ path: "咖啡沖煮參數", newName: "手沖咖啡參數" });
  assert.ok("proposalId" in prop);
  assert.equal(prop.kind, "rename");
  assert.equal(prop.path, srcRel);
  assert.equal(prop.newPath, dstRel);
  assert.deepEqual(await session.apply_edit({ proposalId: prop.proposalId }), { error: "not_confirmed" });
  assert.equal(fs.existsSync(srcAbs), true);
  assert.equal(fs.existsSync(dstAbs), false);

  // Confirm and apply renames in same folder
  session.onUserTranscript("確認");
  const applied = await session.apply_edit({ proposalId: prop.proposalId });
  assert.deepEqual(applied, { ok: true, path: srcRel, newPath: dstRel });
  assert.equal(fs.existsSync(dstAbs), true);
  assert.equal(fs.readFileSync(dstAbs, "utf8"), content);
  assert.equal(fs.readdirSync(path.join(vaultDir, "Notes")).includes("咖啡沖煮參數.md"), false);

  // Undo rename blocked if old path is occupied, succeeds once freed
  fs.writeFileSync(srcAbs, "occupied");
  assert.deepEqual(await session.undo_last_edit(), { error: "already_exists" });
  fs.unlinkSync(srcAbs);
  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: srcRel });
  assert.equal(fs.readdirSync(path.join(vaultDir, "Notes")).includes("咖啡沖煮參數.md"), true);
  assert.equal(fs.readdirSync(path.join(vaultDir, "Notes")).includes("手沖咖啡參數.md"), false);

  // Case-only rename is allowed and can be undone
  await io.write("Notes/case-note.md", "case test\n");
  const caseProp = await session.propose_rename({ path: "Notes/case-note.md", newName: "Case-Note.md" });
  assert.ok("proposalId" in caseProp);
  assert.equal(caseProp.newPath, "Notes/Case-Note.md");
  session.onUserTranscript("confirm");
  const caseApplied = await session.apply_edit({ proposalId: caseProp.proposalId });
  assert.deepEqual(caseApplied, { ok: true, path: "Notes/case-note.md", newPath: "Notes/Case-Note.md" });
  assert.equal(fs.readdirSync(path.join(vaultDir, "Notes")).includes("Case-Note.md"), true);

  assert.deepEqual(await session.undo_last_edit(), { ok: true, path: "Notes/case-note.md" });
  assert.equal(fs.readdirSync(path.join(vaultDir, "Notes")).includes("case-note.md"), true);
});

test("21. propose_create resolves existing parent folder case", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const session = new EditSession(io, EXCLUDED, BACKUP_DIR);
  const prop = await session.propose_create({ path: "notes/Folder Case Note", content: "# Case\n" });
  assert.ok("proposalId" in prop);
  assert.equal(prop.path.startsWith("Notes/"), true);
  assert.equal(prop.path, "Notes/Folder Case Note.md");

  const nested = await session.propose_create({ path: "notes/NewSub/Nested", content: "# Nested\n" });
  assert.ok("proposalId" in nested);
  assert.equal(nested.path, "Notes/NewSub/Nested.md");
});

test("22. rename awaitingUser includes notice on apply_edit and undo_last_edit", async (t) => {
  const { io, cleanup } = createTempVaultCopy();
  t.after(cleanup);

  const awaitingIo = Object.assign(Object.create(io), {
    rename: async (from: string, to: string) => {
      await io.rename(from, to);
      return { awaitingUser: true };
    },
  });

  const session = new EditSession(awaitingIo, EXCLUDED, BACKUP_DIR);
  const prop = await session.propose_rename({ path: "Notes/咖啡沖煮參數.md", newName: "手沖參數" });
  assert.ok("proposalId" in prop);
  session.onUserTranscript("確認改名");

  const expectedNotice =
    "Obsidian is showing a dialog on screen asking whether to update links to this note. Tell the user to answer it.";
  const applied = await session.apply_edit({ proposalId: prop.proposalId });
  assert.deepEqual(applied, {
    ok: true,
    path: "Notes/咖啡沖煮參數.md",
    newPath: "Notes/手沖參數.md",
    notice: expectedNotice,
  });

  const undone = await session.undo_last_edit();
  assert.deepEqual(undone, {
    ok: true,
    path: "Notes/咖啡沖煮參數.md",
    notice: expectedNotice,
  });
});
