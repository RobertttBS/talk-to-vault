export interface VaultIO {
  listMarkdown(): Promise<{ path: string; mtime: number }[]>; // vault-relative, '/'-separated, excludes .obsidian/
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  create(path: string, data: string): Promise<void>;
  /** Changes a note based on what it holds at that moment, with no other write in between. */
  process(path: string, change: (data: string) => string): Promise<void>;
  rename(from: string, to: string): Promise<{ awaitingUser?: boolean }>;
  resolveFolderCase(path: string): Promise<string>;
  trash(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  listDir(dir: string): Promise<string[]>; // for the backup folder
  remove(path: string): Promise<void>; // for deleting expired backups
  /**
   * Optional fast path for searches: content from the app's cache. Edits always use read(), which
   * goes to disk, so a proposal is checked against what is really there.
   */
  cachedRead?(path: string): Promise<string>;
  /** Optional fast path for search_titles: aliases, headings and tags the app has already parsed. */
  metadata?(path: string): NoteMetadata | null;
}

export interface NoteMetadata {
  aliases: string[];
  headings: string[];
  /** Tags with or without a leading "#". */
  tags: string[];
}

export function readForSearch(io: VaultIO, path: string): Promise<string> {
  return io.cachedRead ? io.cachedRead(path) : io.read(path);
}

/** A fixed list, or a getter read on every use so settings changes apply mid-session. */
export type ExcludedFoldersSource = readonly string[] | (() => readonly string[]);

export function resolveExcludedFolders(source: ExcludedFoldersSource): readonly string[] {
  return typeof source === "function" ? source() : source;
}

export interface NoteEntry {
  path: string;
  mtime: number;
}

export interface DateRange {
  start: string;
  end: string;
}

export type ResolveResult =
  | { status: "found"; file: NoteEntry }
  | { status: "excluded" }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "not_found" };

export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

export function basenameNoExt(p: string): string {
  const norm = normalizePath(p);
  const slash = norm.lastIndexOf("/");
  const base = slash >= 0 ? norm.slice(slash + 1) : norm;
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

// Compare folder paths case-insensitively: on macOS and Windows "private" and "Private" are the
// same folder, and a setting typed in the wrong case must not leak the notes it was meant to hide.
function foldPath(p: string): string {
  return normalizePath(p.replace(/[\u00a0\u202f]/g, " ")).normalize("NFC").toLowerCase();
}

export function isExcluded(path: string, excludedFolders: readonly string[]): boolean {
  const normPath = foldPath(path);
  for (const rawFolder of excludedFolders) {
    const folder = foldPath(rawFolder);
    if (!folder) continue;
    if (normPath === folder || normPath.startsWith(`${folder}/`)) {
      return true;
    }
  }
  return false;
}

export function partitionNotes(
  files: readonly NoteEntry[],
  excludedFolders: readonly string[],
): { allowed: NoteEntry[]; excluded: NoteEntry[] } {
  const allowed: NoteEntry[] = [];
  const excluded: NoteEntry[] = [];
  for (const file of files) {
    if (isExcluded(file.path, excludedFolders)) {
      excluded.push(file);
    } else {
      allowed.push(file);
    }
  }
  return { allowed, excluded };
}

export function resolveNote(
  target: string,
  allowed: readonly NoteEntry[],
  excluded: readonly NoteEntry[],
): ResolveResult {
  const q = normalizePath(target);
  if (!q) return { status: "not_found" };

  const exactMatch = (f: NoteEntry): boolean =>
    f.path === q || (!q.endsWith(".md") && f.path === `${q}.md`);

  if (excluded.some(exactMatch)) {
    return { status: "excluded" };
  }

  const allowedExact = allowed.find(exactMatch);
  if (allowedExact) {
    return { status: "found", file: allowedExact };
  }

  // Only fall back to filename lookup when caller did not specify a directory path.
  if (!q.includes("/")) {
    const qBase = q.endsWith(".md") ? q.slice(0, -3) : q;
    const qLower = qBase.toLowerCase();

    let allowedMatches = allowed.filter((f) => basenameNoExt(f.path) === qBase);
    if (allowedMatches.length === 0) {
      allowedMatches = allowed.filter(
        (f) => basenameNoExt(f.path).toLowerCase() === qLower,
      );
    }

    if (allowedMatches.length === 1) {
      return { status: "found", file: allowedMatches[0] };
    }
    if (allowedMatches.length > 1) {
      return {
        status: "ambiguous",
        candidates: allowedMatches.map((f) => f.path),
      };
    }

    const excludedMatch = excluded.some(
      (f) => basenameNoExt(f.path) === qBase || basenameNoExt(f.path).toLowerCase() === qLower,
    );
    if (excludedMatch) {
      return { status: "excluded" };
    }
  }

  return { status: "not_found" };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function formatUtcDate(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function isoWeek1MondayUtc(year: number): number {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dayOfWeek = jan4.getUTCDay() || 7; // Mon=1 .. Sun=7
  return Date.UTC(year, 0, 4 - (dayOfWeek - 1));
}

export function noteDate(path: string, mtime: number): DateRange {
  const base = basenameNoExt(path);

  const dashMatch = /^(\d{4})-(\d{2})-(\d{2})(?:$|\s)/.exec(base);
  if (dashMatch) {
    const y = Number(dashMatch[1]);
    const m = Number(dashMatch[2]);
    const d = Number(dashMatch[3]);
    if (isValidYmd(y, m, d)) {
      const ymd = `${dashMatch[1]}-${dashMatch[2]}-${dashMatch[3]}`;
      return { start: ymd, end: ymd };
    }
  }

  const compactMatch = /^(\d{4})(\d{2})(\d{2})(?:$|\s)/.exec(base);
  if (compactMatch) {
    const y = Number(compactMatch[1]);
    const m = Number(compactMatch[2]);
    const d = Number(compactMatch[3]);
    if (isValidYmd(y, m, d)) {
      const ymd = `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
      return { start: ymd, end: ymd };
    }
  }

  const weekMatch = /^(\d{4})-W(\d{2})$/.exec(base);
  if (weekMatch) {
    const year = Number(weekMatch[1]);
    const week = Number(weekMatch[2]);
    if (week >= 1 && week <= 53) {
      const msPerDay = 86_400_000;
      const mondayMs = isoWeek1MondayUtc(year) + (week - 1) * 7 * msPerDay;
      const nextYearMondayMs = isoWeek1MondayUtc(year + 1);
      if (mondayMs < nextYearMondayMs) {
        const start = formatUtcDate(new Date(mondayMs));
        const end = formatUtcDate(new Date(mondayMs + 6 * msPerDay));
        return { start, end };
      }
    }
  }

  const local = new Date(mtime);
  const ymd = `${local.getFullYear()}-${pad2(local.getMonth() + 1)}-${pad2(local.getDate())}`;
  return { start: ymd, end: ymd };
}

function stripQuotes(s: string): string {
  const trimmed = s.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export interface ParsedNoteMetadata {
  aliases: string[];
  tags: string[];
  headings: string[];
}

export function parseNoteMetadata(content: string): ParsedNoteMetadata {
  let body = content;
  const aliases: string[] = [];
  const tags: string[] = [];

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (fmMatch) {
    body = content.slice(fmMatch[0].length);
    const lines = fmMatch[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const keyMatch = /^(aliases|tags)\s*:\s*(.*)$/.exec(line);
      if (!keyMatch) continue;

      const key = keyMatch[1];
      const rest = keyMatch[2].trim();
      const target = key === "aliases" ? aliases : tags;

      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1).trim();
        if (inner) {
          for (const item of inner.split(",")) {
            const val = stripQuotes(item);
            if (val) target.push(val);
          }
        }
      } else if (rest === "") {
        while (i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          const itemMatch = /^\s+-\s+(.*)$/.exec(nextLine);
          if (itemMatch) {
            const val = stripQuotes(itemMatch[1]);
            if (val) target.push(val);
            i++;
          } else if (nextLine.trim() === "") {
            i++;
          } else {
            break;
          }
        }
      } else {
        const val = stripQuotes(rest);
        if (val) target.push(val);
      }
    }
  }

  const headings: string[] = [];
  const headingRe = /^#{1,6}\s+(.+?)\s*$/gm;
  let hm: RegExpExecArray | null;
  while ((hm = headingRe.exec(body)) !== null) {
    headings.push(hm[1].trim());
  }

  const inlineTagRe = /(?:^|[\s])#([^\s#]+)/g;
  let tm: RegExpExecArray | null;
  while ((tm = inlineTagRe.exec(body)) !== null) {
    tags.push(tm[1]);
  }

  return { aliases, tags, headings };
}

export function extractWikilinks(content: string): string[] {
  const links: string[] = [];
  const re = /\[\[([^\]|#\r\n]+)(?:#[^\]|\r\n]*)?(?:\|[^\]\r\n]*)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m.index > 0 && content[m.index - 1] === "!") {
      continue;
    }
    const target = m[1].trim();
    if (target) {
      links.push(target);
    }
  }
  return links;
}
