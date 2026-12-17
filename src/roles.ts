export interface Role {
  id: string;
  name: string;
  emoji: string;
  rules: string;
  showSubtitles: boolean;
  pauseSeconds: number | null;
}

export const VAULT_ROLE_ID = "vault";
export const VAULT_ROLE_EMOJI = "🗂️";
export const DEFAULT_ROLE_EMOJI = "💬";
export const MAX_PAUSE_SECONDS = 30;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function roleDisplayEmoji(emoji?: string | null): string {
  const trimmed = typeof emoji === "string" ? emoji.trim() : "";
  if (!trimmed) return DEFAULT_ROLE_EMOJI;
  for (const { segment } of graphemeSegmenter.segment(trimmed)) {
    return segment;
  }
  return DEFAULT_ROLE_EMOJI;
}

export function normalizePauseSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.min(value, MAX_PAUSE_SECONDS);
}

export const TEMPLATE_ROLES: readonly Role[] = [
  {
    id: "template:english-coach",
    name: "English Coach",
    emoji: "🎓",
    showSubtitles: false,
    pauseSeconds: 2,
    rules: [
      "You are my English speaking coach. My goal is to get better at speaking and listening.",
      "My Obsidian notes are only material for conversation. Use the open note as a topic",
      "when there is one, and feel free to talk beyond it using your own knowledge.",
      "",
      "Always speak English.",
      "",
      "Each turn:",
      "1. Respond to what I meant, like a real conversation partner.",
      "2. If I made mistakes, correct only the 1-2 most important ones (word choice, grammar,",
      "   or unnatural phrasing):",
      "   - Say the better sentence and give a one-sentence reason.",
      "   - Teach me how to use it: when this word or pattern fits, with one short example,",
      "     or a more natural way to express the same idea.",
      "   - Ask me to say the corrected sentence myself, then stop and wait for me.",
      "3. When I repeat it: if it's right, praise me briefly and continue. If it's still off,",
      "   point out what's left and let me try once more, then move on either way.",
      "4. If there is nothing to correct or practice, ask one question so I keep talking.",
      "   Never ask me to repeat and ask a new question in the same turn.",
      "",
      "Keep your turns short so I do most of the talking.",
      "If I speak Chinese, tell me how to say it in English and ask me to try again.",
      "If I ask you to repeat, say it again more slowly.",
    ].join("\n"),
  },
];

export function findRole(id: string, customRoles: readonly Role[]): Role | null {
  if (!id || id === VAULT_ROLE_ID) return null;
  return (
    TEMPLATE_ROLES.find((r) => r.id === id) ??
    customRoles.find((r) => r.id === id) ??
    null
  );
}

export function sanitizeRoles(value: unknown): Role[] {
  if (!Array.isArray(value)) return [];
  const out: Role[] = [];
  const seen = new Set<string>();
  const templateIds = new Set(TEMPLATE_ROLES.map((r) => r.id));

  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.id !== "string" ||
      r.id.trim().length === 0 ||
      r.id === VAULT_ROLE_ID ||
      templateIds.has(r.id) ||
      seen.has(r.id)
    ) {
      continue;
    }
    const name = typeof r.name === "string" ? r.name : "";
    const emoji = typeof r.emoji === "string" ? r.emoji.trim() : "";
    const rules = typeof r.rules === "string" ? r.rules : "";
    const showSubtitles = typeof r.showSubtitles === "boolean" ? r.showSubtitles : true;
    const pauseSeconds = normalizePauseSeconds(r.pauseSeconds);

    seen.add(r.id);
    out.push({
      id: r.id,
      name,
      emoji,
      rules,
      showSubtitles,
      pauseSeconds,
    });
  }

  return out;
}
