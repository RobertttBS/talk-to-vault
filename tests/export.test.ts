import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_FRONTMATTER_TEMPLATE,
  buildConversationNote,
  conversationFileName,
} from "../src/export.ts";

const FIXED_NOW = new Date(2026, 11, 19, 9, 5);

test("1. callout body formats frontmatter, user/ai turns, and omits Sources when empty", () => {
  const note = buildConversationNote({
    transcripts: [
      { speaker: "user", text: "  Hello there  " },
      { speaker: "ai", text: "Hi! How can I help?" },
    ],
    role: { name: "Vault assistant", emoji: "🗂️" },
    mode: "A",
    sources: [],
    now: FIXED_NOW,
    bodyStyle: "callout",
    frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
  });

  assert.equal(
    note,
    [
      "---",
      "created: 2026-12-19 09:05",
      'role: "Vault assistant"',
      "mode: A",
      "tags: [voice-chat]",
      "---",
      "",
      "> [!question] Me",
      "> Hello there",
      "",
      "> [!quote] 🗂️ Vault assistant",
      "> Hi! How can I help?",
      "",
    ].join("\n"),
  );
});

test("2. plain body uses bold speaker labels and includes Sources when non-empty", () => {
  const note = buildConversationNote({
    transcripts: [
      { speaker: "user", text: "What did I write?" },
      { speaker: "ai", text: "You wrote a plan." },
    ],
    role: { name: "English Coach", emoji: "🎓" },
    mode: "B",
    sources: ["Notes/Plan.md", "Inbox.md"],
    now: FIXED_NOW,
    bodyStyle: "plain",
    frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
  });

  assert.equal(
    note,
    [
      "---",
      "created: 2026-12-19 09:05",
      'role: "English Coach"',
      "mode: B",
      "tags: [voice-chat]",
      "---",
      "",
      "**Me**: What did I write?",
      "",
      "**English Coach**: You wrote a plan.",
      "",
      "## Sources",
      "",
      "- [[Notes/Plan]]",
      "- [[Inbox]]",
      "",
    ].join("\n"),
  );
});

test("3. multi-line text in callout prefixes each line and keeps blank lines as >", () => {
  const note = buildConversationNote({
    transcripts: [
      { speaker: "user", text: "Line one\n\nLine three" },
      { speaker: "ai", text: "First\nSecond" },
    ],
    role: { name: "Vault assistant", emoji: "🗂️" },
    mode: "A",
    sources: [],
    now: FIXED_NOW,
    bodyStyle: "callout",
    frontmatterTemplate: "",
  });

  assert.equal(
    note,
    [
      "> [!question] Me",
      "> Line one",
      ">",
      "> Line three",
      "",
      "> [!quote] 🗂️ Vault assistant",
      "> First",
      "> Second",
      "",
    ].join("\n"),
  );
});

test("4. empty or whitespace frontmatter template omits frontmatter", () => {
  const empty = buildConversationNote({
    transcripts: [{ speaker: "user", text: "Hi" }],
    role: { name: "Vault assistant", emoji: "🗂️" },
    mode: "A",
    sources: [],
    now: FIXED_NOW,
    bodyStyle: "plain",
    frontmatterTemplate: "",
  });
  const whitespace = buildConversationNote({
    transcripts: [{ speaker: "user", text: "Hi" }],
    role: { name: "Vault assistant", emoji: "🗂️" },
    mode: "A",
    sources: [],
    now: FIXED_NOW,
    bodyStyle: "plain",
    frontmatterTemplate: "  \n  ",
  });

  assert.equal(empty, "**Me**: Hi\n");
  assert.equal(whitespace, "**Me**: Hi\n");
});

test("5. role name with colon is double-quoted and all {{sources}} occurrences are replaced", () => {
  const note = buildConversationNote({
    transcripts: [{ speaker: "ai", text: "Ready." }],
    role: { name: "Coach: Part 1", emoji: "🎓" },
    mode: "A",
    sources: ["Notes/A.md", "B.md"],
    now: FIXED_NOW,
    bodyStyle: "plain",
    frontmatterTemplate:
      "role: {{role}}\nlabel: {{role}}\nsources: {{sources}}\nagain: {{sources}}\ndate: {{date}} {{date}}",
  });

  assert.equal(
    note,
    [
      "---",
      'role: "Coach: Part 1"',
      'label: "Coach: Part 1"',
      'sources: ["[[Notes/A]]", "[[B]]"]',
      'again: ["[[Notes/A]]", "[[B]]"]',
      "date: 2026-12-19 2026-12-19",
      "---",
      "",
      "**Coach: Part 1**: Ready.",
      "",
      "## Sources",
      "",
      "- [[Notes/A]]",
      "- [[B]]",
      "",
    ].join("\n"),
  );
});

test("6. {{sources}} renders [] when there are no sources", () => {
  const note = buildConversationNote({
    transcripts: [{ speaker: "user", text: "Ping" }],
    role: { name: "Vault assistant", emoji: "🗂️" },
    mode: "A",
    sources: [],
    now: FIXED_NOW,
    bodyStyle: "plain",
    frontmatterTemplate: "sources: {{sources}}",
  });

  assert.equal(note, "---\nsources: []\n---\n\n**Me**: Ping\n");
});

test("7. empty or whitespace-only turns are skipped", () => {
  const note = buildConversationNote({
    transcripts: [
      { speaker: "user", text: "   " },
      { speaker: "ai", text: "\n\t\n" },
      { speaker: "user", text: "Actual message" },
      { speaker: "ai", text: "" },
    ],
    role: { name: "Vault assistant", emoji: "🗂️" },
    mode: "A",
    sources: [],
    now: FIXED_NOW,
    bodyStyle: "plain",
    frontmatterTemplate: "",
  });

  assert.equal(note, "**Me**: Actual message\n");
});

test("8. conversationFileName formats local timestamp and increments suffix on collision", () => {
  const checked: string[] = [];
  const first = conversationFileName(FIXED_NOW, (name) => {
    checked.push(name);
    return false;
  });
  assert.equal(first, "Voice chat 2026-12-19 0905.md");
  assert.deepEqual(checked, ["Voice chat 2026-12-19 0905.md"]);

  const existing = new Set([
    "Voice chat 2026-12-19 0905.md",
    "Voice chat 2026-12-19 0905 1.md",
  ]);
  const collided = conversationFileName(FIXED_NOW, (name) => existing.has(name));
  assert.equal(collided, "Voice chat 2026-12-19 0905 2.md");
});
