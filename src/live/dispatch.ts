import { EditSession } from "../tools/edit.ts";
import type { ProposeEditResult } from "../tools/edit.ts";
import {
  get_links,
  read_note,
  search_content,
  search_titles,
} from "../tools/search.ts";
import {
  basenameNoExt,
  isExcluded,
  partitionNotes,
  resolveNote,
} from "../tools/vault.ts";
import type { VaultIO } from "../tools/vault.ts";
import type { VoiceMode } from "./prompt.ts";

export type EditProposalPreview = Extract<ProposeEditResult, { proposalId: string }>;

export interface Host {
  openNote(path: string): Promise<void>;
  currentNotePath(): string | null;
  setMode(mode: VoiceMode): void;
  getMode(): VoiceMode;
  showSources(paths: string[]): void;
  showProposal(proposal: EditProposalPreview | null): void;
  endConversation(): void;
}

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  behavior: "BLOCKING";
}

export const TOOL_DECLARATIONS: readonly GeminiFunctionDeclaration[] = [
  {
    name: "search_titles",
    description: "比對筆記名稱、別名（aliases）、標題（headings）與標籤（tags）。",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "搜尋關鍵字或標籤名稱。",
        },
      },
      required: ["query"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "search_content",
    description: "全文關鍵字搜尋，回傳前 10 個相關片段，可指定日期範圍。",
    parameters: {
      type: "OBJECT",
      properties: {
        keywords: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "搜尋關鍵字列表，建議同時包含中英文同義詞。",
        },
        from: {
          type: "STRING",
          description: "起始日期（含），格式 YYYY-MM-DD。",
        },
        to: {
          type: "STRING",
          description: "結束日期（含），格式 YYYY-MM-DD。",
        },
      },
      required: ["keywords"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "read_note",
    description: "讀取指定筆記的完整內容。",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "筆記路徑或名稱。",
        },
      },
      required: ["path"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "get_links",
    description: "列出指定筆記的連出（outgoing）與連入（incoming）筆記連結。",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "筆記路徑或名稱。",
        },
      },
      required: ["path"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "propose_edit",
    description: "提出筆記修改提案（只建立提案，不會直接寫入檔案）。",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "目標筆記路徑或名稱。",
        },
        newContent: {
          type: "STRING",
          description: "修改後的完整筆記內容。",
        },
      },
      required: ["path", "newContent"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "apply_edit",
    description: "套用已建立的修改提案（必須在使用者說出確認之後才可成功寫入）。",
    parameters: {
      type: "OBJECT",
      properties: {
        proposalId: {
          type: "STRING",
          description: "propose_edit 回傳的 proposalId。",
        },
      },
      required: ["proposalId"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "undo_last_edit",
    description: "還原本次對話中的最後一次筆記修改。",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
    behavior: "BLOCKING",
  },
  {
    name: "open_note",
    description: "開啟指定的筆記並將其設為目前筆記。",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "目標筆記路徑或名稱。",
        },
      },
      required: ["path"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "get_current_note",
    description: "取得目前筆記的路徑與名稱。",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
    behavior: "BLOCKING",
  },
  {
    name: "set_mode",
    description: "切換使用模式：A（螢幕前）或 B（離開螢幕）。",
    parameters: {
      type: "OBJECT",
      properties: {
        mode: {
          type: "STRING",
          enum: ["A", "B"],
          description: "目標模式：A 或 B。",
        },
      },
      required: ["mode"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "show_sources",
    description: "在模式 A 的面板上顯示回答所引用的來源筆記連結。",
    parameters: {
      type: "OBJECT",
      properties: {
        paths: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "來源筆記的 vault 相對路徑清單。",
        },
      },
      required: ["paths"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "end_conversation",
    description: "結束目前的語音對話。",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
    behavior: "BLOCKING",
  },
];

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid or missing string parameter: ${field}`);
  }
  return value;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Invalid or missing string[] parameter: ${field}`);
  }
  return value;
}

export class ToolDispatcher {
  private readonly io: VaultIO;
  private readonly excludedFolders: readonly string[];
  private readonly host: Host;
  private readonly editSession: EditSession;
  private transcriptBuffer = "";

  constructor(
    io: VaultIO,
    excludedFolders: readonly string[],
    backupDir: string,
    host: Host,
  ) {
    this.io = io;
    this.excludedFolders = excludedFolders;
    this.host = host;
    this.editSession = new EditSession(io, excludedFolders, backupDir);
  }

  onInputTranscription(chunk: string): void {
    this.transcriptBuffer += chunk;
    this.editSession.onUserTranscript(this.transcriptBuffer);
  }

  onTurnComplete(): void {
    this.transcriptBuffer = "";
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<object> {
    try {
      switch (name) {
        case "search_titles":
          return await search_titles(this.io, this.excludedFolders, {
            query: asString(args.query, "query"),
          });

        case "search_content":
          return await search_content(this.io, this.excludedFolders, {
            keywords: asStringArray(args.keywords, "keywords"),
            from: asOptionalString(args.from),
            to: asOptionalString(args.to),
          });

        case "read_note":
          return await read_note(this.io, this.excludedFolders, {
            path: asString(args.path, "path"),
          });

        case "get_links":
          return await get_links(this.io, this.excludedFolders, {
            path: asString(args.path, "path"),
          });

        case "propose_edit": {
          const result = await this.editSession.propose_edit({
            path: asString(args.path, "path"),
            newContent: asString(args.newContent, "newContent"),
          });
          if ("proposalId" in result) {
            // Clear buffered speech from before the proposal so earlier "確認" cannot confirm it.
            this.transcriptBuffer = "";
            this.host.showProposal(result);
          }
          return result;
        }

        case "apply_edit": {
          const result = await this.editSession.apply_edit({
            proposalId: asString(args.proposalId, "proposalId"),
          });
          if ("ok" in result && result.ok) {
            this.host.showProposal(null);
          }
          return result;
        }

        case "undo_last_edit":
          return await this.editSession.undo_last_edit();

        case "open_note": {
          const target = asString(args.path, "path");
          const allFiles = await this.io.listMarkdown();
          const { allowed, excluded } = partitionNotes(allFiles, this.excludedFolders);
          const resolved = resolveNote(target, allowed, excluded);

          if (resolved.status !== "found") {
            return resolved.status === "ambiguous"
              ? { error: "ambiguous", candidates: resolved.candidates }
              : { error: resolved.status };
          }

          await this.host.openNote(resolved.file.path);
          return {
            ok: true,
            path: resolved.file.path,
            name: basenameNoExt(resolved.file.path),
            mode: this.host.getMode(),
          };
        }

        case "get_current_note": {
          const path = this.host.currentNotePath();
          if (!path) {
            return { error: "none" };
          }
          if (isExcluded(path, this.excludedFolders)) {
            return { error: "excluded" };
          }
          return {
            path,
            name: basenameNoExt(path),
          };
        }

        case "set_mode": {
          const mode = asString(args.mode, "mode");
          if (mode !== "A" && mode !== "B") {
            return { error: "invalid_mode" };
          }
          this.host.setMode(mode);
          return {
            ok: true,
            mode,
            instruction:
              mode === "A"
                ? "已切換到模式 A（螢幕前）：回答筆記庫問題前呼叫 show_sources；修改筆記時顯示內容並請使用者說確認。"
                : "已切換到模式 B（離開螢幕）：呼叫 open_note 後只說筆記名稱，不念內容；修改筆記時只念修改摘要，不念全文，等待使用者說確認。",
          };
        }

        case "show_sources": {
          const paths = asStringArray(args.paths, "paths");
          const allFiles = await this.io.listMarkdown();
          const { allowed, excluded } = partitionNotes(allFiles, this.excludedFolders);
          const filtered: string[] = [];
          for (const p of paths) {
            const resolved = resolveNote(p, allowed, excluded);
            if (resolved.status === "found") {
              filtered.push(resolved.file.path);
            }
          }
          this.host.showSources(filtered);
          return { ok: true, paths: filtered };
        }

        case "end_conversation":
          this.host.endConversation();
          return { ok: true };

        default:
          return { error: "unknown_tool" };
      }
    } catch (e) {
      return { error: String(e) };
    }
  }
}
