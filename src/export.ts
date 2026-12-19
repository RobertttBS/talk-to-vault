export type BodyStyle = "callout" | "plain";

export const DEFAULT_FRONTMATTER_TEMPLATE =
  "created: {{date}} {{time}}\nrole: {{role}}\nmode: {{mode}}\ntags: [voice-chat]";

export interface ConversationNoteInput {
  transcripts: { speaker: "user" | "ai"; text: string }[];
  role: { name: string; emoji: string };
  mode: string;
  sources: string[];
  now: Date;
  bodyStyle: BodyStyle;
  frontmatterTemplate: string;
}

function formatDate(now: Date): string {
  const yyyy = String(now.getFullYear()).padStart(4, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function formatTime(now: Date): string {
  const hh = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  return `${hh}:${min}`;
}

function sourceWikiLink(path: string): string {
  const target = path.endsWith(".md") ? path.slice(0, -3) : path;
  return `[[${target}]]`;
}

export function buildConversationNote(input: ConversationNoteInput): string {
  const { transcripts, role, mode, sources, now, bodyStyle, frontmatterTemplate } = input;

  let frontmatterBlock = "";
  if (frontmatterTemplate.trim().length > 0) {
    const vars: Record<string, string> = {
      date: formatDate(now),
      time: formatTime(now),
      role: JSON.stringify(role.name),
      mode,
      sources: `[${sources.map((s) => JSON.stringify(sourceWikiLink(s))).join(", ")}]`,
    };
    const rendered = frontmatterTemplate.replace(
      /\{\{(date|time|role|mode|sources)\}\}/g,
      (match, key: string) => vars[key] ?? match,
    );
    frontmatterBlock = `---\n${rendered}\n---`;
  }

  const turns: string[] = [];
  for (const entry of transcripts) {
    const text = entry.text.trim();
    if (!text) continue;
    if (bodyStyle === "plain") {
      const speakerLabel = entry.speaker === "user" ? "Me" : role.name;
      turns.push(`**${speakerLabel}**: ${text}`);
    } else {
      const header =
        entry.speaker === "user"
          ? "> [!question] Me"
          : `> [!quote] ${[role.emoji, role.name].filter(Boolean).join(" ")}`;
      const lines = text.split(/\r?\n/).map((line) => (line === "" ? ">" : `> ${line}`));
      turns.push([header, ...lines].join("\n"));
    }
  }

  const sourcesBlock =
    sources.length > 0
      ? `## Sources\n\n${sources.map((s) => `- ${sourceWikiLink(s)}`).join("\n")}`
      : "";

  const sections = [frontmatterBlock, turns.join("\n\n"), sourcesBlock].filter(Boolean);
  return sections.length > 0 ? `${sections.join("\n\n")}\n` : "\n";
}

export function conversationFileName(now: Date, exists: (name: string) => boolean): string {
  const date = formatDate(now);
  const hh = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  const base = `Voice chat ${date} ${hh}${min}`;
  const first = `${base}.md`;
  if (!exists(first)) return first;
  let i = 1;
  while (true) {
    const candidate = `${base} ${i}.md`;
    if (!exists(candidate)) return candidate;
    i += 1;
  }
}
