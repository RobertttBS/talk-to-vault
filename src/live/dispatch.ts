import { EditSession } from "../tools/edit.ts";
import type {
  ApplyEditResult,
  ProposeCreateResult,
  ProposeEditResult,
  ProposeRenameResult,
} from "../tools/edit.ts";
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
  resolveExcludedFolders,
  resolveNote,
} from "../tools/vault.ts";
import type { ExcludedFoldersSource, VaultIO } from "../tools/vault.ts";
import { END_NEEDS_USER, isEndUtterance } from "./end.ts";
import type { VoiceMode } from "./prompt.ts";

export type EditProposalPreview =
  | Extract<ProposeEditResult, { proposalId: string }>
  | Extract<ProposeCreateResult, { proposalId: string }>
  | Extract<ProposeRenameResult, { proposalId: string }>;

export interface Host {
  openNote(path: string): Promise<void>;
  currentNotePath(): string | null;
  setMode(mode: VoiceMode): void;
  getMode(): VoiceMode;
  showSources(paths: string[]): void;
  showProposal(proposal: EditProposalPreview | null): void;
  /** Ends the session because the user said so. Never called on the model's word alone. */
  endConversation(): void;
  /** Shows or hides the "End session?" prompt in the panel. */
  showEndPrompt(visible: boolean): void;
}

/** What the model should do differently in each mode. Also sent when the user switches mode in the panel. */
export function modeInstruction(mode: VoiceMode): string {
  return mode === "A"
    ? "Switched to mode A (at screen): call show_sources before answering vault questions; when editing, show the content and ask the user to say \"confirm\"."
    : "Switched to mode B (away from screen): after open_note, only say the note name, never the content; when editing, read only a summary of the change, never the full text, and wait for the user to say \"confirm\".";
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
    description: "Match note names, aliases, headings, and tags.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "Search keyword or tag name.",
        },
      },
      required: ["query"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "search_content",
    description: "Full-text keyword search. Returns the top 10 matching snippets. Accepts an optional date range.",
    parameters: {
      type: "OBJECT",
      properties: {
        keywords: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "List of search keywords. Include both English and Chinese synonyms.",
        },
        from: {
          type: "STRING",
          description: "Start date, inclusive, as YYYY-MM-DD.",
        },
        to: {
          type: "STRING",
          description: "End date, inclusive, as YYYY-MM-DD.",
        },
      },
      required: ["keywords"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "read_note",
    description: "Read the full content of a note.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Note path or name.",
        },
      },
      required: ["path"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "get_links",
    description: "List the outgoing and incoming links of a note.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Note path or name.",
        },
      },
      required: ["path"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "propose_edit",
    description: "Propose an edit to a note. Only creates a proposal; does not write the file.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Target note path or name.",
        },
        newContent: {
          type: "STRING",
          description: "The full note content after the edit.",
        },
      },
      required: ["path", "newContent"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "propose_create",
    description: "Propose creating a new note. Only creates a proposal; does not create the file.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Vault-relative path for the new note (for example \"Notes/My Note.md\" or \"My Note\").",
        },
        content: {
          type: "STRING",
          description: "The full content of the new note.",
        },
      },
      required: ["path", "content"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "propose_rename",
    description: "Propose renaming a note within its current folder. Only creates a proposal; does not rename the file.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Target note path or name.",
        },
        newName: {
          type: "STRING",
          description: "The new filename (with or without .md; no folder path).",
        },
      },
      required: ["path", "newName"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "apply_edit",
    description: "Apply an edit, create, or rename proposal. Succeeds only after the user has said \"confirm\" (or 確認).",
    parameters: {
      type: "OBJECT",
      properties: {
        proposalId: {
          type: "STRING",
          description: "The proposalId returned by propose_edit, propose_create, or propose_rename.",
        },
      },
      required: ["proposalId"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "undo_last_edit",
    description: "Undo the last edit, create (moves the new note to trash), or rename (restores the old name) made in this session.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
    behavior: "BLOCKING",
  },
  {
    name: "open_note",
    description: "Open a note and make it the current note.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Target note path or name.",
        },
      },
      required: ["path"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "get_current_note",
    description: "Get the path and name of the current note.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
    behavior: "BLOCKING",
  },
  {
    name: "set_mode",
    description: "Switch mode: A (at screen) or B (away from screen).",
    parameters: {
      type: "OBJECT",
      properties: {
        mode: {
          type: "STRING",
          enum: ["A", "B"],
          description: "Target mode: A or B.",
        },
      },
      required: ["mode"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "show_sources",
    description: "In mode A, show links to the source notes of the answer in the panel.",
    parameters: {
      type: "OBJECT",
      properties: {
        paths: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Vault-relative paths of the source notes.",
        },
      },
      required: ["paths"],
    },
    behavior: "BLOCKING",
  },
  {
    name: "end_conversation",
    description: "Ask the user whether to end the voice session. Does not end it: only the user can, by saying \"end session\" (or 結束對話) or pressing a button. Call it only when the user asks to end the conversation, never because a task is finished.",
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
  return value as string[];
}

export class ToolDispatcher {
  private readonly io: VaultIO;
  private readonly excludedSource: ExcludedFoldersSource;
  private readonly host: Host;
  private readonly editSession: EditSession;
  private transcriptBuffer = "";
  private lastTranscriptAt = 0;
  private endTimer: number | null = null;
  private endPromptOpen = false;
  private spokeSinceEndPrompt = false;
  /** Quiet window after the last input transcription chunk before a spoken "confirm" or "end session" is used. */
  confirmSettleMs = 700;
  /** Language of the user's latest speech; sent with every tool result so Chinese notes don't switch the reply language. */
  replyLanguage: "English" | "Chinese" | null = null;

  constructor(
    io: VaultIO,
    excludedFolders: ExcludedFoldersSource,
    backupDir: string,
    host: Host,
  ) {
    this.io = io;
    this.excludedSource = excludedFolders;
    this.host = host;
    this.editSession = new EditSession(io, excludedFolders, backupDir);
  }

  /** Read on every tool call, so a folder excluded mid-session is hidden from the next call on. */
  private get excludedFolders(): readonly string[] {
    return resolveExcludedFolders(this.excludedSource);
  }

  onInputTranscription(chunk: string): void {
    this.lastTranscriptAt = Date.now();
    this.transcriptBuffer += chunk;
    this.editSession.onUserTranscript(this.transcriptBuffer);
    if (chunk.trim()) {
      if (this.endPromptOpen) this.spokeSinceEndPrompt = true;
      this.scheduleSpokenEnd();
    }
    // ponytail: any CJK character means Chinese (mixed speech included); otherwise Latin letters mean English.
    if (/[\u3400-\u9fff]/.test(this.transcriptBuffer)) this.replyLanguage = "Chinese";
    else if (/[a-z]/i.test(this.transcriptBuffer)) this.replyLanguage = "English";
  }

  /** Ends the session once the user's whole utterance is an end request and nothing follows it. */
  private scheduleSpokenEnd(): void {
    this.cancelSpokenEnd();
    if (!isEndUtterance(this.transcriptBuffer)) return;
    this.endTimer = window.setTimeout(() => {
      this.endTimer = null;
      this.host.endConversation();
    }, this.confirmSettleMs);
  }

  private cancelSpokenEnd(): void {
    if (this.endTimer !== null) {
      window.clearTimeout(this.endTimer);
      this.endTimer = null;
    }
  }

  /** The session is over, so an end request still settling must not fire. */
  dispose(): void {
    this.cancelSpokenEnd();
  }

  private setEndPrompt(visible: boolean): void {
    this.endPromptOpen = visible;
    this.spokeSinceEndPrompt = false;
    this.host.showEndPrompt(visible);
  }

  /** "Keep talking" button in the panel. */
  dismissEndPrompt(): void {
    this.setEndPrompt(false);
  }

  private async waitForConfirmSettle(): Promise<void> {
    while (this.lastTranscriptAt > 0) {
      const remaining = this.confirmSettleMs - (Date.now() - this.lastTranscriptAt);
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => window.setTimeout(resolve, remaining));
    }
  }

  private async runProposal<T extends ProposeEditResult | ProposeCreateResult | ProposeRenameResult>(
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await fn();
      if ("proposalId" in result) {
        // Clear buffered speech from before the proposal so earlier "確認" cannot confirm it.
        this.transcriptBuffer = "";
        this.host.showProposal(result);
      } else {
        this.host.showProposal(null);
      }
      return result;
    } catch (err) {
      this.host.showProposal(null);
      throw err;
    }
  }

  private async runApplyEdit(proposalId: string): Promise<ApplyEditResult | { error: string }> {
    try {
      const result = await this.editSession.apply_edit({ proposalId });
      if ("ok" in result && result.ok) {
        this.host.showProposal(null);
      }
      return result;
    } catch (err) {
      this.host.showProposal(null);
      const message = err instanceof Error && err.message ? err.message : String(err);
      return { error: message };
    }
  }

  /** Confirm button in the panel: marks the proposal confirmed and applies it right away. */
  async confirmFromPanel(proposalId: string): Promise<object> {
    if (!this.editSession.confirmProposal(proposalId)) {
      return { error: "proposal_not_found" };
    }
    const result = await this.runApplyEdit(proposalId);
    if (!("ok" in result && result.ok)) {
      if (!("error" in result && result.error === "proposal_already_used")) {
        // A failed save withdraws the proposal, so it cannot be applied later without a new confirmation.
        this.editSession.cancelProposal(proposalId);
        this.host.showProposal(null);
      }
    }
    return result;
  }

  /** Cancel button in the panel. */
  cancelFromPanel(proposalId: string): boolean {
    const cancelled = this.editSession.cancelProposal(proposalId);
    if (cancelled) this.host.showProposal(null);
    return cancelled;
  }

  onTurnComplete(): void {
    this.transcriptBuffer = "";
    // The user went on talking about something else, so the prompt no longer applies.
    if (this.endPromptOpen && this.spokeSinceEndPrompt) this.setEndPrompt(false);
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
          const path = asString(args.path, "path");
          const newContent = asString(args.newContent, "newContent");
          return await this.runProposal(() => this.editSession.propose_edit({ path, newContent }));
        }

        case "propose_create": {
          const path = asString(args.path, "path");
          const content = asString(args.content, "content");
          return await this.runProposal(() => this.editSession.propose_create({ path, content }));
        }

        case "propose_rename": {
          const path = asString(args.path, "path");
          const newName = asString(args.newName, "newName");
          return await this.runProposal(() => this.editSession.propose_rename({ path, newName }));
        }

        case "apply_edit": {
          const proposalId = asString(args.proposalId, "proposalId");
          await this.waitForConfirmSettle();
          return await this.runApplyEdit(proposalId);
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
            instruction: modeInstruction(mode),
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
          // A spoken end request ends the session by itself, before or after this call.
          this.setEndPrompt(true);
          return END_NEEDS_USER;

        default:
          return { error: "unknown_tool" };
      }
    } catch (e) {
      return { error: String(e) };
    }
  }
}
