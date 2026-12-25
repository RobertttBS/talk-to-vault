// Adding a spoken thought to today's daily note. This is the only write that skips the spoken
// "confirm", so it is kept narrow here, in code: the note path comes from the user's own daily note
// settings (never from the model), text is only added at the end, and undo only removes that text.

import { basenameNoExt, isExcluded, normalizePath, resolveExcludedFolders } from "./vault.ts";
import type { ExcludedFoldersSource, VaultIO } from "./vault.ts";
import { writeBackup } from "./backups.ts";

export interface DailyNoteSettings {
  folder: string;
  /** A moment.js format; it may contain "/" for subfolders. */
  format: string;
  template: string;
}

/** Formats the current time with a moment.js format. */
export type FormatNow = (format: string) => string;

export interface DailyEntry {
  path: string;
  /** The added line, without line breaks. */
  line: string;
}

interface UndoableEntry extends DailyEntry {
  /** Exactly what was appended, including line breaks. */
  block: string;
}

export type AddThoughtResult = { ok: true; entry: DailyEntry } | { error: "empty" | "excluded" };
export type UndoThoughtResult =
  | { ok: true; entry: DailyEntry }
  | { error: "nothing_to_undo" | "excluded" | "file_not_found" | "content_changed" };

const DEFAULT_FORMAT = "YYYY-MM-DD";

async function readJson(io: VaultIO, path: string): Promise<unknown> {
  if (!(await io.exists(path))) return null;
  try {
    return JSON.parse(await io.read(path));
  } catch (err) {
    throw new Error(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function toSettings(raw: unknown): DailyNoteSettings {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    folder: text(o.folder),
    format: text(o.format) || DEFAULT_FORMAT,
    template: text(o.template),
  };
}

/**
 * The user's daily note settings: from the Periodic Notes plugin when it is on and handles daily
 * notes, else from Obsidian's own Daily notes. Without either file, Obsidian's defaults apply.
 */
export async function readDailyNoteSettings(
  io: VaultIO,
  configDir: string,
): Promise<DailyNoteSettings> {
  const enabledPlugins = await readJson(io, `${configDir}/community-plugins.json`);
  if (Array.isArray(enabledPlugins) && enabledPlugins.includes("periodic-notes")) {
    const periodic = (await readJson(io, `${configDir}/plugins/periodic-notes/data.json`)) as {
      daily?: { enabled?: boolean };
    } | null;
    if (periodic?.daily?.enabled) return toSettings(periodic.daily);
  }
  return toSettings(await readJson(io, `${configDir}/daily-notes.json`));
}

function withMd(path: string): string {
  return path.toLowerCase().endsWith(".md") ? path : `${path}.md`;
}

function fillTemplate(template: string, title: string, formatNow: FormatNow): string {
  return template
    .replace(/\{\{\s*title\s*\}\}/gi, () => title)
    .replace(/\{\{\s*(date|time)\s*(?::([^}]+))?\}\}/gi, (_m, kind: string, format?: string) =>
      formatNow(format?.trim() || (kind.toLowerCase() === "date" ? DEFAULT_FORMAT : "HH:mm")),
    );
}

export class DailyNoteWriter {
  private readonly io: VaultIO;
  private readonly configDir: string;
  private readonly excludedSource: ExcludedFoldersSource;
  private readonly backupDir: string;
  private readonly formatNow: FormatNow;
  private readonly added: UndoableEntry[] = [];

  constructor(
    io: VaultIO,
    configDir: string,
    excludedFolders: ExcludedFoldersSource,
    backupDir: string,
    formatNow: FormatNow,
  ) {
    this.io = io;
    this.configDir = configDir;
    this.excludedSource = excludedFolders;
    this.backupDir = backupDir;
    this.formatNow = formatNow;
  }

  private excluded(path: string): boolean {
    return isExcluded(path, resolveExcludedFolders(this.excludedSource));
  }

  private async pathFor(settings: DailyNoteSettings): Promise<string> {
    return await this.io.resolveFolderCase(
      withMd(normalizePath(`${settings.folder}/${this.formatNow(settings.format)}`)),
    );
  }

  /** Where the next thought would go, checked before the microphone starts. */
  async target(): Promise<{ path: string } | { error: "excluded" }> {
    const path = await this.pathFor(await readDailyNoteSettings(this.io, this.configDir));
    return this.excluded(path) ? { error: "excluded" } : { path };
  }

  async add(text: string): Promise<AddThoughtResult> {
    // One line, so spoken text can't add headings, properties or other structure to the note.
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return { error: "empty" };

    const settings = await readDailyNoteSettings(this.io, this.configDir);
    const path = await this.pathFor(settings);
    if (this.excluded(path)) return { error: "excluded" };

    const line = `- ${this.formatNow("HH:mm")} ${clean}`;
    let block = "";
    const append = (old: string): string => {
      block = `${old === "" || old.endsWith("\n") ? "" : "\n"}${line}\n`;
      return old + block;
    };

    if (await this.io.exists(path)) {
      await writeBackup(this.io, this.backupDir, path, await this.io.read(path));
      await this.io.process(path, append);
    } else {
      // Created in one write, template included, so plugins that react to new notes see all of it.
      await this.io.create(path, append(await this.newNoteContent(settings, path)));
    }
    const entry: UndoableEntry = { path, line, block };
    this.added.push(entry);
    return { ok: true, entry };
  }

  private async newNoteContent(settings: DailyNoteSettings, notePath: string): Promise<string> {
    if (!settings.template) return "";
    const templatePath = withMd(normalizePath(settings.template));
    if (!(await this.io.exists(templatePath))) return "";
    return fillTemplate(await this.io.read(templatePath), basenameNoExt(notePath), this.formatNow);
  }

  /** Takes back one added line (the latest by default) and leaves the rest of the note as it is now. */
  async undo(target?: DailyEntry): Promise<UndoThoughtResult> {
    const index = target ? this.added.findIndex((e) => e === target) : this.added.length - 1;
    const entry = this.added[index];
    if (!entry) return { error: "nothing_to_undo" };
    const { path, line, block } = entry;
    if (this.excluded(path)) return { error: "excluded" };
    // An entry that can't be undone is dropped too, so the next undo reaches the one before it.
    this.added.splice(index, 1);
    if (!(await this.io.exists(path))) return { error: "file_not_found" };

    let removed = false;
    await this.io.process(path, (now) => {
      removed = false;
      if (now.endsWith(block) && (block.startsWith("\n") || /(^|\n)$/.test(now.slice(0, -block.length)))) {
        removed = true;
        return now.slice(0, -block.length);
      }
      const lines = now.split("\n");
      const at = lines.map((l) => l.replace(/\r$/, "")).lastIndexOf(line);
      if (at < 0) return now; // edited or removed since: leave the note alone
      removed = true;
      lines.splice(at, 1);
      return lines.join("\n");
    });
    return removed ? { ok: true, entry } : { error: "content_changed" };
  }
}
