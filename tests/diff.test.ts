import assert from "node:assert/strict";
import test from "node:test";
import { compactDiff, lineDiff } from "../src/tools/diff.ts";

test("1. lineDiff marks added, removed and kept lines", () => {
  const diff = lineDiff("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n");
  assert.deepEqual(diff, [
    { type: "same", text: "a" },
    { type: "del", text: "b" },
    { type: "add", text: "B" },
    { type: "same", text: "c" },
    { type: "same", text: "d" },
    { type: "add", text: "e" },
  ]);
  assert.deepEqual(lineDiff("x\n", "x\n"), [{ type: "same", text: "x" }]);
  assert.deepEqual(lineDiff("", "new"), [{ type: "add", text: "new" }]);
});

test("2. compactDiff shows only changes with context and folds the rest", () => {
  const old = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  const changed = old.replace("line 15", "LINE 15");
  const rows = compactDiff(lineDiff(old, changed), 2);
  assert.deepEqual(rows, [
    { type: "gap", count: 13 },
    { type: "same", text: "line 13" },
    { type: "same", text: "line 14" },
    { type: "del", text: "line 15" },
    { type: "add", text: "LINE 15" },
    { type: "same", text: "line 16" },
    { type: "same", text: "line 17" },
    { type: "gap", count: 12 },
  ]);
});

test("3. very large rewrites fall back without hanging", () => {
  const big = (p: string) => Array.from({ length: 3000 }, (_, i) => `${p}${i}`).join("\n");
  const started = Date.now();
  const diff = lineDiff(big("a"), big("b"));
  assert.equal(diff.filter((d) => d.type === "del").length, 3000);
  assert.equal(diff.filter((d) => d.type === "add").length, 3000);
  assert.ok(Date.now() - started < 2000);
});
