import {
  basenameNoExt,
  extractWikilinks,
  noteDate,
  parseNoteMetadata,
  partitionNotes,
  readForSearch,
  resolveNote,
} from "./vault.ts";
import type { DateRange, VaultIO } from "./vault.ts";

export type TitleMatchKind = "name" | "alias" | "heading" | "tag";

export interface TitleSearchResultItem {
  path: string;
  name: string;
  matchedOn: TitleMatchKind;
}

export interface SearchTitlesResult {
  results: TitleSearchResultItem[];
  excludedMatch?: true;
}

export interface ContentSearchResultItem {
  path: string;
  name: string;
  date: DateRange;
  snippet: string;
}

export interface SearchContentResult {
  results: ContentSearchResultItem[];
}

export type ReadNoteResult =
  | {
      path: string;
      name: string;
      date: DateRange;
      content: string;
    }
  | { error: "excluded" | "not_found" }
  | { error: "ambiguous"; candidates: string[] };

export type GetLinksResult =
  | {
      path: string;
      name: string;
      outgoing: string[];
      incoming: string[];
      unresolved: string[];
    }
  | { error: "excluded" | "not_found" }
  | { error: "ambiguous"; candidates: string[] };

const SNIPPET_RADIUS = 150;
const SNIPPET_LEN = 300;
const MAX_CONTENT_RESULTS = 10;
// Word separators for queries: whitespace, slash, and common punctuation.
const SPLIT_RE = /[\s/\\,.;:!?()[\]{}"'`|]+/;

function buildSnippet(content: string, hitIndex: number): string {
  if (content.length <= SNIPPET_LEN) {
    return content;
  }
  let start = Math.max(0, hitIndex - SNIPPET_RADIUS);
  let end = Math.min(content.length, start + SNIPPET_LEN);
  if (end === content.length) {
    start = Math.max(0, end - SNIPPET_LEN);
  }
  const prefix = start > 0 ? "..." : "";
  const suffix = end < content.length ? "..." : "";
  return `${prefix}${content.slice(start, end)}${suffix}`;
}

export async function search_titles(
  io: VaultIO,
  excludedFolders: readonly string[],
  params: { query: string },
): Promise<SearchTitlesResult> {
  const query = params.query.trim();
  if (!query) {
    return { results: [] };
  }

  const allFiles = await io.listMarkdown();
  const { allowed, excluded } = partitionNotes(allFiles, excludedFolders);
  const qLower = query.toLowerCase();
  const qTagLower = qLower.startsWith("#") ? qLower.slice(1) : qLower;
  // Every word must appear, in any order: "NAN/FTL" and "NAND FTL" match "NAND Flash FTL 筆記".
  const words = qLower.split(SPLIT_RE).filter(Boolean);
  const hasAll = (text: string) => {
    const t = text.toLowerCase();
    return words.length > 0 && words.every((w) => t.includes(w));
  };

  // Match excluded notes strictly by filename without reading their contents.
  const excludedMatch = excluded.some((f) => hasAll(basenameNoExt(f.path)));

  const results: TitleSearchResultItem[] = [];
  for (const file of allowed) {
    const name = basenameNoExt(file.path);
    if (hasAll(name)) {
      results.push({ path: file.path, name, matchedOn: "name" });
      continue;
    }

    // Use the app's parsed metadata when it has it, so a title search does not read every note.
    const meta = io.metadata?.(file.path) ?? parseNoteMetadata(await readForSearch(io, file.path));

    if (meta.aliases.some(hasAll)) {
      results.push({ path: file.path, name, matchedOn: "alias" });
    } else if (meta.headings.some(hasAll)) {
      results.push({ path: file.path, name, matchedOn: "heading" });
    } else if (
      qTagLower &&
      meta.tags.some((t) => {
        const clean = t.startsWith("#") ? t.slice(1) : t;
        return clean.toLowerCase().includes(qTagLower);
      })
    ) {
      results.push({ path: file.path, name, matchedOn: "tag" });
    }
  }

  return excludedMatch ? { results, excludedMatch: true } : { results };
}

export async function search_content(
  io: VaultIO,
  excludedFolders: readonly string[],
  params: { keywords: string[]; from?: string; to?: string },
): Promise<SearchContentResult> {
  // Split keywords into words ("OP ratio" -> "op", "ratio"); within a word ignore spaces, hyphens and
  // underscores ("OP比例" matches "OP 比例"). Rank by distinct words matched, then by total hits.
  const keywords = [
    ...new Set(params.keywords.flatMap((k) => k.toLowerCase().split(SPLIT_RE)).filter(Boolean)),
  ].flatMap((w) => {
    const chars = Array.from(w.replace(/[_-]+/g, ""));
    if (chars.length === 0) return [];
    const body = chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s_-]*");
    // English words match from a word start only: "op" matches "OP 比例", not "cooperative".
    // No lookbehind: WebKit before iOS 16.4 rejects it. Preceding char is checked in the exec loop.
    return [{
      re: new RegExp(body, "g"),
      needWordStart: /^[a-z0-9]/.test(w),
    }];
  });
  if (keywords.length === 0) {
    return { results: [] };
  }

  const from = params.from || "0000-01-01";
  const to = params.to || "9999-12-31";

  const allFiles = await io.listMarkdown();
  const { allowed } = partitionNotes(allFiles, excludedFolders);

  const scored: {
    path: string;
    name: string;
    date: DateRange;
    snippet: string;
    hits: number;
    words: number;
  }[] = [];

  for (const file of allowed) {
    const date = noteDate(file.path, file.mtime);
    if (date.start > to || date.end < from) {
      continue;
    }

    const content = await readForSearch(io, file.path);
    const lower = content.toLowerCase();

    let hits = 0;
    let words = 0;
    let firstHitIndex = -1;

    for (const kw of keywords) {
      const before = hits;
      kw.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = kw.re.exec(lower)) !== null) {
        if (kw.needWordStart && m.index > 0 && /[a-z0-9]/.test(lower[m.index - 1])) {
          kw.re.lastIndex = m.index + 1;
          continue;
        }
        hits++;
        if (firstHitIndex === -1 || m.index < firstHitIndex) {
          firstHitIndex = m.index;
        }
      }
      if (hits > before) words++;
    }

    if (hits > 0) {
      scored.push({
        path: file.path,
        name: basenameNoExt(file.path),
        date,
        snippet: buildSnippet(content, firstHitIndex),
        hits,
        words,
      });
    }
  }

  scored.sort((a, b) => b.words - a.words || b.hits - a.hits || a.path.localeCompare(b.path));

  return {
    results: scored.slice(0, MAX_CONTENT_RESULTS).map(({ path, name, date, snippet }) => ({
      path,
      name,
      date,
      snippet,
    })),
  };
}

export async function read_note(
  io: VaultIO,
  excludedFolders: readonly string[],
  params: { path: string },
): Promise<ReadNoteResult> {
  const allFiles = await io.listMarkdown();
  const { allowed, excluded } = partitionNotes(allFiles, excludedFolders);
  const resolved = resolveNote(params.path, allowed, excluded);

  if (resolved.status !== "found") {
    return resolved.status === "ambiguous"
      ? { error: "ambiguous", candidates: resolved.candidates }
      : { error: resolved.status };
  }

  const content = await readForSearch(io, resolved.file.path);
  return {
    path: resolved.file.path,
    name: basenameNoExt(resolved.file.path),
    date: noteDate(resolved.file.path, resolved.file.mtime),
    content,
  };
}

export async function get_links(
  io: VaultIO,
  excludedFolders: readonly string[],
  params: { path: string },
): Promise<GetLinksResult> {
  const allFiles = await io.listMarkdown();
  const { allowed, excluded } = partitionNotes(allFiles, excludedFolders);
  const resolved = resolveNote(params.path, allowed, excluded);

  if (resolved.status !== "found") {
    return resolved.status === "ambiguous"
      ? { error: "ambiguous", candidates: resolved.candidates }
      : { error: resolved.status };
  }

  const target = resolved.file;
  const targetContent = await readForSearch(io, target.path);

  const outgoingSet = new Set<string>();
  const unresolvedSet = new Set<string>();

  for (const linkTarget of extractWikilinks(targetContent)) {
    const linkResolved = resolveNote(linkTarget, allowed, excluded);
    if (linkResolved.status === "excluded") {
      // Excluded targets must never appear in outgoing or unresolved.
      continue;
    }
    if (linkResolved.status === "found") {
      outgoingSet.add(linkResolved.file.path);
    } else {
      unresolvedSet.add(linkTarget);
    }
  }

  const incomingSet = new Set<string>();
  for (const file of allowed) {
    if (file.path === target.path) continue;
    const content = await readForSearch(io, file.path);
    for (const linkTarget of extractWikilinks(content)) {
      const linkResolved = resolveNote(linkTarget, allowed, excluded);
      if (linkResolved.status === "found" && linkResolved.file.path === target.path) {
        incomingSet.add(file.path);
        break;
      }
    }
  }

  return {
    path: target.path,
    name: basenameNoExt(target.path),
    outgoing: Array.from(outgoingSet),
    incoming: Array.from(incomingSet),
    unresolved: Array.from(unresolvedSet),
  };
}
