import {
  basenameNoExt,
  extractWikilinks,
  noteDate,
  parseNoteMetadata,
  partitionNotes,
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

  // Match excluded notes strictly by filename without reading their contents.
  const excludedMatch = excluded.some((f) =>
    basenameNoExt(f.path).toLowerCase().includes(qLower),
  );

  const results: TitleSearchResultItem[] = [];
  for (const file of allowed) {
    const name = basenameNoExt(file.path);
    if (name.toLowerCase().includes(qLower)) {
      results.push({ path: file.path, name, matchedOn: "name" });
      continue;
    }

    const content = await io.read(file.path);
    const meta = parseNoteMetadata(content);

    if (meta.aliases.some((a) => a.toLowerCase().includes(qLower))) {
      results.push({ path: file.path, name, matchedOn: "alias" });
    } else if (meta.headings.some((h) => h.toLowerCase().includes(qLower))) {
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
  // Ignore spaces, hyphens and underscores: "OP比例" matches "OP 比例", "over provisioning" matches "Over-provisioning".
  const keywords = params.keywords
    .map((k) => Array.from(k.toLowerCase().replace(/[\s_-]+/g, "")))
    .filter((chars) => chars.length > 0)
    .map((chars) => new RegExp(chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s_-]*"), "g"));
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
  }[] = [];

  for (const file of allowed) {
    const date = noteDate(file.path, file.mtime);
    if (date.start > to || date.end < from) {
      continue;
    }

    const content = await io.read(file.path);
    const lower = content.toLowerCase();

    let hits = 0;
    let firstHitIndex = -1;

    for (const kw of keywords) {
      for (const m of lower.matchAll(kw)) {
        hits++;
        if (firstHitIndex === -1 || m.index < firstHitIndex) {
          firstHitIndex = m.index;
        }
      }
    }

    if (hits > 0) {
      scored.push({
        path: file.path,
        name: basenameNoExt(file.path),
        date,
        snippet: buildSnippet(content, firstHitIndex),
        hits,
      });
    }
  }

  scored.sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path));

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

  const content = await io.read(resolved.file.path);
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
  const targetContent = await io.read(target.path);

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
    const content = await io.read(file.path);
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
