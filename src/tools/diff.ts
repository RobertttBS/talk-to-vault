// Line diff for the edit proposal panel: shows what an edit adds and removes, not the whole note.

export type DiffLine =
  | { type: "same"; text: string }
  | { type: "add"; text: string }
  | { type: "del"; text: string };

export type DiffRow = DiffLine | { type: "gap"; count: number };

// Above this many cells the LCS table gets slow; fall back to "replace the middle".
const MAX_LCS_CELLS = 2_000_000;

function toLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const a = toLines(oldText);
  const b = toLines(newText);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out: DiffLine[] = a.slice(0, start).map((text) => ({ type: "same", text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    for (const text of midA) out.push({ type: "del", text });
    for (const text of midB) out.push({ type: "add", text });
  } else {
    // lcs[i][j] = length of the LCS of midA[i..] and midB[j..]
    const n = midA.length;
    const m = midB.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i][j] = midA[i] === midB[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        out.push({ type: "same", text: midA[i] });
        i++;
        j++;
      } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
        out.push({ type: "del", text: midA[i++] });
      } else {
        out.push({ type: "add", text: midB[j++] });
      }
    }
    while (i < n) out.push({ type: "del", text: midA[i++] });
    while (j < m) out.push({ type: "add", text: midB[j++] });
  }

  for (const text of a.slice(endA)) out.push({ type: "same", text });
  return out;
}

/** Keeps `context` unchanged lines around each change and folds the rest into gap rows. */
export function compactDiff(lines: readonly DiffLine[], context = 2): DiffRow[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, i) => {
    if (line.type === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const rows: DiffRow[] = [];
  let gap = 0;
  lines.forEach((line, i) => {
    if (keep[i]) {
      if (gap > 0) rows.push({ type: "gap", count: gap });
      gap = 0;
      rows.push(line);
    } else {
      gap++;
    }
  });
  if (gap > 0) rows.push({ type: "gap", count: gap });
  return rows;
}
