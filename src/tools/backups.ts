// Backups that apply_edit writes before changing a note, and restoring them after the session.
// Each backup "<time>-<n>--<name>.bak" has a sidecar "<same>.json" that records which note it came from.

import { basenameNoExt, normalizePath } from "./vault.ts";
import type { VaultIO } from "./vault.ts";

export interface BackupEntry {
  backupPath: string;
  /** The note the backup came from, or null for backups made before sidecars existed. */
  notePath: string | null;
  /** The note name stored in the file name (cut to 40 characters). */
  name: string;
  createdAt: number;
}

interface BackupMeta {
  path: string;
  createdAt: number;
}

const BACKUP_NAME_RE = /^(\d+)(?:-\d+)?--(.*)\.bak$/;

let counter = 0;

/** Writes the old content of a note to the backup folder, with a sidecar naming the note. */
export async function writeBackup(
  io: VaultIO,
  backupDir: string,
  notePath: string,
  content: string,
  now: number = Date.now(),
): Promise<string> {
  const dir = normalizePath(backupDir);
  const name = Array.from(basenameNoExt(notePath)).slice(0, 40).join("");
  const backupPath = `${dir}/${now}-${++counter}--${name}.bak`;
  await io.write(backupPath, content);
  const meta: BackupMeta = { path: normalizePath(notePath), createdAt: now };
  await io.write(`${backupPath}.json`, JSON.stringify(meta));
  return backupPath;
}

/** Lists backups, newest first. */
export async function listBackups(io: VaultIO, backupDir: string): Promise<BackupEntry[]> {
  const dir = normalizePath(backupDir);
  const files = (await io.listDir(dir)).map((f) => normalizePath(f));
  const fileSet = new Set(files.map((f) => f.slice(f.lastIndexOf("/") + 1)));
  const entries: BackupEntry[] = [];

  for (const file of files) {
    const filename = file.slice(file.lastIndexOf("/") + 1);
    const match = BACKUP_NAME_RE.exec(filename);
    if (!match) continue;
    const backupPath = `${dir}/${filename}`;
    let notePath: string | null = null;
    if (fileSet.has(`${filename}.json`)) {
      try {
        const meta = JSON.parse(await io.read(`${backupPath}.json`)) as Partial<BackupMeta>;
        if (typeof meta.path === "string" && meta.path.length > 0) notePath = normalizePath(meta.path);
      } catch {
        // A broken sidecar is treated like a missing one.
      }
    }
    entries.push({ backupPath, notePath, name: match[2], createdAt: Number(match[1]) });
  }

  entries.sort((a, b) => b.createdAt - a.createdAt || b.backupPath.localeCompare(a.backupPath));
  return entries;
}

/** For a backup without a sidecar: the notes whose name matches the one in the backup's file name. */
export async function guessNotePaths(io: VaultIO, entry: BackupEntry): Promise<string[]> {
  if (entry.notePath) return [entry.notePath];
  const truncated = Array.from(entry.name).length >= 40;
  const notes = await io.listMarkdown();
  return notes
    .map((n) => n.path)
    .filter((p) => {
      const base = basenameNoExt(p);
      return truncated ? base.startsWith(entry.name) : base === entry.name;
    })
    .sort();
}

export type RestoreResult =
  | { ok: true; path: string; safetyBackupPath: string | null }
  | { error: "backup_missing" };

/**
 * Puts a backup back into a note. The note's current content is backed up first,
 * so a restore can itself be undone with another restore.
 */
export async function restoreBackup(
  io: VaultIO,
  backupDir: string,
  entry: BackupEntry,
  notePath: string,
  now: number = Date.now(),
): Promise<RestoreResult> {
  if (!(await io.exists(entry.backupPath))) {
    return { error: "backup_missing" };
  }
  const target = normalizePath(notePath);
  const backupContent = await io.read(entry.backupPath);
  let safetyBackupPath: string | null = null;
  if (await io.exists(target)) {
    const current = await io.read(target);
    if (current === backupContent) {
      return { ok: true, path: target, safetyBackupPath: null };
    }
    safetyBackupPath = await writeBackup(io, backupDir, target, current, now);
  }
  await io.write(target, backupContent);
  return { ok: true, path: target, safetyBackupPath };
}
