import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { guessNotePaths, listBackups, restoreBackup } from "../src/tools/backups.ts";
import { EditSession } from "../src/tools/edit.ts";
import { createTempVaultCopy } from "./node-vault-io.ts";

const BACKUP_DIR = ".obsidian/plugins/talk-to-vault/backups";

test("1. a backup from a past session can be restored, and the restore is itself backed up", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);
  const targetRel = "Notes/會議紀錄 - 韌體週會.md";
  const targetAbs = path.join(vaultDir, targetRel);
  const original = fs.readFileSync(targetAbs, "utf8");

  // One session edits the note and ends; its undo history is gone with it.
  const session = new EditSession(io, [], BACKUP_DIR);
  const proposed = (await session.propose_edit({ path: targetRel, newContent: "AI edit\n" })) as {
    proposalId: string;
  };
  assert.equal(session.confirmProposal(proposed.proposalId), true);
  const applied = await session.apply_edit({ proposalId: proposed.proposalId });
  assert.ok("ok" in applied && applied.ok);
  fs.writeFileSync(targetAbs, "AI edit\nplus my own line\n");

  const backups = await listBackups(io, BACKUP_DIR);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].notePath, targetRel);

  const restored = await restoreBackup(io, BACKUP_DIR, backups[0], targetRel);
  assert.ok("ok" in restored && restored.ok);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), original);
  assert.ok(restored.safetyBackupPath);

  // The content before the restore is now the newest backup, so the restore can be undone.
  const after = await listBackups(io, BACKUP_DIR);
  assert.equal(after.length, 2);
  assert.equal(after[0].backupPath, restored.safetyBackupPath);
  await restoreBackup(io, BACKUP_DIR, after[0], targetRel);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "AI edit\nplus my own line\n");
});

test("2. old backups without a sidecar are matched to notes by name", async (t) => {
  const { io, vaultDir, cleanup } = createTempVaultCopy();
  t.after(cleanup);
  const legacy = `${BACKUP_DIR}/1700000000000-1--會議紀錄 - 韌體週會.bak`;
  fs.mkdirSync(path.join(vaultDir, BACKUP_DIR), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, legacy), "old text\n");
  fs.writeFileSync(path.join(vaultDir, BACKUP_DIR, "not-a-backup.txt"), "x");

  const backups = await listBackups(io, BACKUP_DIR);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].notePath, null);
  assert.equal(backups[0].name, "會議紀錄 - 韌體週會");
  assert.deepEqual(await guessNotePaths(io, backups[0]), ["Notes/會議紀錄 - 韌體週會.md"]);

  // A deleted note is recreated.
  const restored = await restoreBackup(io, BACKUP_DIR, backups[0], "Notes/Restored.md");
  assert.ok("ok" in restored && restored.ok && restored.safetyBackupPath === null);
  assert.equal(fs.readFileSync(path.join(vaultDir, "Notes/Restored.md"), "utf8"), "old text\n");
});
