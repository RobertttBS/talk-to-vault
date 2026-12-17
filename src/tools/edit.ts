import {
  basenameNoExt,
  isExcluded,
  normalizePath,
  partitionNotes,
  resolveNote,
} from "./vault.ts";
import type { VaultIO } from "./vault.ts";

const BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

interface EditProposal {
  proposalId: string;
  path: string;
  name: string;
  oldContent: string;
  newContent: string;
  used: boolean;
  confirmed: boolean;
}

interface UndoEntry {
  path: string;
  backupPath: string;
  /** What apply_edit wrote; undo only proceeds while the note still holds exactly this. */
  appliedContent: string;
}

export type ProposeEditResult =
  | {
      proposalId: string;
      path: string;
      name: string;
      oldContent: string;
      newContent: string;
    }
  | { error: "excluded" | "not_found" }
  | { error: "ambiguous"; candidates: string[] };

export type ApplyEditResult =
  | { ok: true; path: string; backupPath: string }
  | {
      error:
        | "proposal_not_found"
        | "proposal_already_used"
        | "not_confirmed"
        | "excluded"
        | "file_not_found"
        | "content_changed";
    };

export type UndoEditResult =
  | { ok: true; path: string }
  | { error: "nothing_to_undo" | "backup_missing" | "file_not_found" | "content_changed" };

// The whole utterance must be a confirmation, optionally with a short "yes"/"好" before it or
// "please"/"寫入" after it. A substring match would accept "不要確認", "我想確認一下" or "don't confirm",
// and the assistant's own "請說確認" picked up by the microphone.
// Speech recognition may output Simplified "确认" even for Traditional speakers.
const CONFIRM_UTTERANCE_RE =
  /^(?:好的?|對|对|是的?|嗯|ok(?:ay)?|yes|yeah|yep)?(?:我)?(?:確認|确认|confirm)(?:寫入|写入|修改|送出|it|edit|theedit|please)?(?:吧|了|喔|哦|啊)?$/;

export function isConfirmUtterance(text: string): boolean {
  const compact = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  return CONFIRM_UTTERANCE_RE.test(compact);
}

export class EditSession {
  private readonly io: VaultIO;
  private readonly excludedFolders: readonly string[];
  private readonly backupDir: string;
  private proposalCounter = 0;
  private backupCounter = 0;
  private activeProposal: EditProposal | null = null;
  private undoStack: UndoEntry[] = [];

  constructor(io: VaultIO, excludedFolders: readonly string[], backupDir: string) {
    this.io = io;
    this.excludedFolders = excludedFolders;
    this.backupDir = normalizePath(backupDir);
  }

  onUserTranscript(text: string): void {
    if (!this.activeProposal || this.activeProposal.used) {
      return;
    }
    // The latest utterance decides: "確認" confirms, and anything said after it in the same turn
    // (for example "確認...不對，不要") takes the confirmation back.
    this.activeProposal.confirmed = isConfirmUtterance(text);
  }

  async propose_edit(params: {
    path: string;
    newContent: string;
  }): Promise<ProposeEditResult> {
    // New proposal supersedes any prior active proposal immediately.
    this.activeProposal = null;

    const allFiles = await this.io.listMarkdown();
    const { allowed, excluded } = partitionNotes(allFiles, this.excludedFolders);
    const resolved = resolveNote(params.path, allowed, excluded);

    if (resolved.status !== "found") {
      return resolved.status === "ambiguous"
        ? { error: "ambiguous", candidates: resolved.candidates }
        : { error: resolved.status };
    }

    const file = resolved.file;
    const oldContent = await this.io.read(file.path);
    const name = basenameNoExt(file.path);
    const proposalId = `prop-${++this.proposalCounter}-${Date.now()}`;

    this.activeProposal = {
      proposalId,
      path: file.path,
      name,
      oldContent,
      newContent: params.newContent,
      used: false,
      confirmed: false,
    };

    return {
      proposalId,
      path: file.path,
      name,
      oldContent,
      newContent: params.newContent,
    };
  }

  async apply_edit(params: { proposalId: string }): Promise<ApplyEditResult> {
    const proposal = this.activeProposal;
    if (!proposal || proposal.proposalId !== params.proposalId) {
      return { error: "proposal_not_found" };
    }
    if (proposal.used) {
      return { error: "proposal_already_used" };
    }
    if (!proposal.confirmed) {
      return { error: "not_confirmed" };
    }
    if (isExcluded(proposal.path, this.excludedFolders)) {
      return { error: "excluded" };
    }
    if (!(await this.io.exists(proposal.path))) {
      return { error: "file_not_found" };
    }

    const currentContent = await this.io.read(proposal.path);
    if (currentContent !== proposal.oldContent) {
      return { error: "content_changed" };
    }

    proposal.used = true;

    const timestamp = Date.now();
    const seq = ++this.backupCounter;
    const name = Array.from(basenameNoExt(proposal.path)).slice(0, 40).join("");
    const backupPath = `${this.backupDir}/${timestamp}-${seq}--${name}.bak`;

    await this.io.write(backupPath, proposal.oldContent);
    await this.io.write(proposal.path, proposal.newContent);

    this.undoStack.push({
      path: proposal.path,
      backupPath,
      appliedContent: proposal.newContent,
    });

    return { ok: true, path: proposal.path, backupPath };
  }

  async undo_last_edit(): Promise<UndoEditResult> {
    const entry = this.undoStack.at(-1);
    if (!entry) {
      return { error: "nothing_to_undo" };
    }
    if (!(await this.io.exists(entry.backupPath))) {
      return { error: "backup_missing" };
    }
    if (!(await this.io.exists(entry.path))) {
      return { error: "file_not_found" };
    }
    // Restoring the backup over a note the user edited after the AI edit would silently drop
    // their changes, so refuse unless the note is still exactly what apply_edit wrote.
    const currentContent = await this.io.read(entry.path);
    if (currentContent !== entry.appliedContent) {
      return { error: "content_changed" };
    }
    const backupContent = await this.io.read(entry.backupPath);
    await this.io.write(entry.path, backupContent);
    this.undoStack.pop();
    return { ok: true, path: entry.path };
  }

  async pruneBackups(now: number | Date = Date.now()): Promise<string[]> {
    const nowMs = typeof now === "number" ? now : now.getTime();
    const entries = await this.io.listDir(this.backupDir);
    const removed: string[] = [];

    for (const entry of entries) {
      const normEntry = normalizePath(entry);
      const slash = normEntry.lastIndexOf("/");
      const filename = slash >= 0 ? normEntry.slice(slash + 1) : normEntry;
      const fullPath = normEntry.startsWith(`${this.backupDir}/`)
        ? normEntry
        : `${this.backupDir}/${filename}`;

      const tsMatch = /^(\d+)(?:-\d+)?--/.exec(filename);
      if (!tsMatch) continue;

      const createdMs = Number(tsMatch[1]);
      if (nowMs - createdMs > BACKUP_RETENTION_MS) {
        await this.io.remove(fullPath);
        removed.push(fullPath);
      }
    }

    return removed;
  }
}
