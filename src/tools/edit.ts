import {
  basenameNoExt,
  isExcluded,
  normalizePath,
  partitionNotes,
  resolveExcludedFolders,
  resolveNote,
} from "./vault.ts";
import type { ExcludedFoldersSource, VaultIO } from "./vault.ts";
import { writeBackup } from "./backups.ts";

const BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type EditProposal =
  | {
      kind: "edit";
      proposalId: string;
      path: string;
      name: string;
      oldContent: string;
      newContent: string;
      used: boolean;
      confirmed: boolean;
    }
  | {
      kind: "create";
      proposalId: string;
      path: string;
      name: string;
      content: string;
      used: boolean;
      confirmed: boolean;
    }
  | {
      kind: "rename";
      proposalId: string;
      path: string;
      name: string;
      newPath: string;
      used: boolean;
      confirmed: boolean;
    };

type UndoEntry =
  | {
      kind: "edit";
      path: string;
      backupPath: string;
      /** What apply_edit wrote; undo only proceeds while the note still holds exactly this. */
      appliedContent: string;
      blocked?: boolean;
    }
  | {
      kind: "create";
      path: string;
      /** What apply_edit wrote; undo only trashes the note while it still holds exactly this. */
      appliedContent: string;
      blocked?: boolean;
    }
  | {
      kind: "rename";
      fromPath: string;
      toPath: string;
      blocked?: boolean;
    };

const INVALID_PATH_CHARS_RE = /[\\:*?"<>|#^\[\]]/;

function validateCreatePath(rawPath: string): string | null {
  const mapped = rawPath.replace(/[\u00a0\u202f]/g, " ");
  if (INVALID_PATH_CHARS_RE.test(mapped)) return null;
  const norm = normalizePath(mapped.trim());
  if (!norm) return null;
  const segments = norm.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg !== seg.trim() || seg.startsWith(".")) return null;
    if (i < segments.length - 1 && seg.endsWith(".")) return null;
  }
  return norm.endsWith(".md") ? norm : `${norm}.md`;
}

function validateRenameFilename(rawName: string): string | null {
  const mapped = rawName.replace(/[\u00a0\u202f]/g, " ");
  if (mapped.includes("/") || INVALID_PATH_CHARS_RE.test(mapped)) return null;
  const trimmed = mapped.trim();
  if (!trimmed || trimmed.startsWith(".")) return null;
  return trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
}

export interface EditChange {
  oldLines: number;
  newLines: number;
  /** Lines of the old note that no longer appear in the new content. */
  removedLines: number;
  /** Lines of the new content that were not in the old note. */
  addedLines: number;
  /** True when the edit drops a large part of the note, which often means the rewrite was truncated. */
  largeDeletion: boolean;
}

// A rewrite that drops at least this share of the old lines (and at least MIN lines) is flagged.
const LARGE_DELETION_RATIO = 0.2;
const LARGE_DELETION_MIN_LINES = 3;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Counts removed and added lines without regard to order (a moved line counts as kept), so a
 * reordering is not reported as a deletion, but any line that disappears is.
 */
export function summarizeChange(oldContent: string, newContent: string): EditChange {
  const oldLines = splitLines(oldContent);
  const newLines = splitLines(newContent);
  const remaining = new Map<string, number>();
  for (const line of newLines) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let removedLines = 0;
  for (const line of oldLines) {
    const n = remaining.get(line) ?? 0;
    if (n > 0) remaining.set(line, n - 1);
    else removedLines++;
  }
  let addedLines = 0;
  for (const n of remaining.values()) addedLines += n;
  const largeDeletion =
    removedLines >= LARGE_DELETION_MIN_LINES &&
    removedLines >= oldLines.length * LARGE_DELETION_RATIO;
  return {
    oldLines: oldLines.length,
    newLines: newLines.length,
    removedLines,
    addedLines,
    largeDeletion,
  };
}

export type ProposeEditResult =
  | {
      kind: "edit";
      proposalId: string;
      path: string;
      name: string;
      oldContent: string;
      newContent: string;
      change: EditChange;
      warning?: string;
    }
  | { error: "excluded" | "not_found" }
  | { error: "ambiguous"; candidates: string[] };

export type ProposeCreateResult =
  | {
      kind: "create";
      proposalId: string;
      path: string;
      name: string;
      content: string;
    }
  | { error: "invalid_path" | "excluded" | "already_exists" };

export type ProposeRenameResult =
  | {
      kind: "rename";
      proposalId: string;
      path: string;
      name: string;
      newPath: string;
    }
  | { error: "invalid_path" | "excluded" | "not_found" | "already_exists" }
  | { error: "ambiguous"; candidates: string[] };

export type ApplyEditResult =
  | { ok: true; path: string; backupPath?: string; newPath?: string; notice?: string }
  | {
      error:
        | "proposal_not_found"
        | "proposal_already_used"
        | "not_confirmed"
        | "excluded"
        | "file_not_found"
        | "content_changed"
        | "already_exists";
    };

export type UndoEditResult =
  | { ok: true; path: string; notice?: string }
  | {
      error:
        | "nothing_to_undo"
        | "excluded"
        | "backup_missing"
        | "file_not_found"
        | "content_changed"
        | "already_exists";
    };

const RENAME_DIALOG_NOTICE =
  "Obsidian is showing a dialog on screen asking whether to update links to this note. Tell the user to answer it.";

// The whole utterance must be a confirmation, optionally with a short "yes"/"好" before it or
// "please"/"寫入" after it. A substring match would accept "不要確認", "我想確認一下" or "don't confirm",
// and the assistant's own "請說確認" picked up by the microphone.
// Speech recognition may output Simplified "确认" even for Traditional speakers.
const CONFIRM_UTTERANCE_RE =
  /^(?:好的?|對|对|是的?|嗯|ok(?:ay)?|yes|yeah|yep)?(?:我)?(?:確認|确认|confirm)(?:寫入|写入|修改|送出|建立|创建|改名|重新命名|重命名|it|edit|theedit|create|rename|please)?(?:吧|了|喔|哦|啊)?$/;

export function isConfirmUtterance(text: string): boolean {
  const compact = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  return CONFIRM_UTTERANCE_RE.test(compact);
}

export class EditSession {
  private readonly io: VaultIO;
  private readonly excludedSource: ExcludedFoldersSource;
  private readonly backupDir: string;
  private proposalCounter = 0;
  private activeProposal: EditProposal | null = null;
  private undoStack: UndoEntry[] = [];

  constructor(io: VaultIO, excludedFolders: ExcludedFoldersSource, backupDir: string) {
    this.io = io;
    this.excludedSource = excludedFolders;
    this.backupDir = normalizePath(backupDir);
  }

  private get excludedFolders(): readonly string[] {
    return resolveExcludedFolders(this.excludedSource);
  }

  onUserTranscript(text: string): void {
    if (!this.activeProposal || this.activeProposal.used) {
      return;
    }
    // The latest utterance decides: "確認" confirms, and anything said after it in the same turn
    // (for example "確認...不對，不要") takes the confirmation back.
    this.activeProposal.confirmed = isConfirmUtterance(text);
  }

  /** A press of Confirm in the panel: the same as saying "confirm" for this proposal. */
  confirmProposal(proposalId: string): boolean {
    const p = this.activeProposal;
    if (!p || p.used || p.proposalId !== proposalId) return false;
    p.confirmed = true;
    return true;
  }

  /** A press of Cancel in the panel: the proposal can no longer be applied. */
  cancelProposal(proposalId: string): boolean {
    const p = this.activeProposal;
    if (!p || p.used || p.proposalId !== proposalId) return false;
    this.activeProposal = null;
    return true;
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
      kind: "edit",
      proposalId,
      path: file.path,
      name,
      oldContent,
      newContent: params.newContent,
      used: false,
      confirmed: false,
    };

    const change = summarizeChange(oldContent, params.newContent);
    return {
      kind: "edit",
      proposalId,
      path: file.path,
      name,
      oldContent,
      newContent: params.newContent,
      change,
      ...(change.largeDeletion
        ? {
            warning: `This proposal deletes ${change.removedLines} of ${change.oldLines} lines. Before asking for "confirm", tell the user exactly how many lines it removes. If the user did not ask to delete that much, propose again with the full content.`,
          }
        : {}),
    };
  }

  async propose_create(params: {
    path: string;
    content: string;
  }): Promise<ProposeCreateResult> {
    this.activeProposal = null;

    const validatedPath = validateCreatePath(params.path);
    if (!validatedPath) {
      return { error: "invalid_path" };
    }
    const targetPath = await this.io.resolveFolderCase(validatedPath);
    if (isExcluded(targetPath, this.excludedFolders)) {
      return { error: "excluded" };
    }
    if (await this.io.exists(targetPath)) {
      return { error: "already_exists" };
    }

    const name = basenameNoExt(targetPath);
    const proposalId = `prop-${++this.proposalCounter}-${Date.now()}`;

    this.activeProposal = {
      kind: "create",
      proposalId,
      path: targetPath,
      name,
      content: params.content,
      used: false,
      confirmed: false,
    };

    return {
      kind: "create",
      proposalId,
      path: targetPath,
      name,
      content: params.content,
    };
  }

  async propose_rename(params: {
    path: string;
    newName: string;
  }): Promise<ProposeRenameResult> {
    this.activeProposal = null;

    const filename = validateRenameFilename(params.newName);
    if (!filename) {
      return { error: "invalid_path" };
    }

    const allFiles = await this.io.listMarkdown();
    const { allowed, excluded } = partitionNotes(allFiles, this.excludedFolders);
    const resolved = resolveNote(params.path, allowed, excluded);

    if (resolved.status !== "found") {
      return resolved.status === "ambiguous"
        ? { error: "ambiguous", candidates: resolved.candidates }
        : { error: resolved.status };
    }

    const oldPath = resolved.file.path;
    const slash = oldPath.lastIndexOf("/");
    const dir = slash >= 0 ? oldPath.slice(0, slash + 1) : "";
    const newPath = `${dir}${filename}`;

    if (isExcluded(newPath, this.excludedFolders)) {
      return { error: "excluded" };
    }
    if (await this.isRenameTargetOccupied(oldPath, newPath, allFiles)) {
      return { error: "already_exists" };
    }

    const name = basenameNoExt(oldPath);
    const proposalId = `prop-${++this.proposalCounter}-${Date.now()}`;

    this.activeProposal = {
      kind: "rename",
      proposalId,
      path: oldPath,
      name,
      newPath,
      used: false,
      confirmed: false,
    };

    return {
      kind: "rename",
      proposalId,
      path: oldPath,
      name,
      newPath,
    };
  }

  private async isRenameTargetOccupied(
    fromPath: string,
    toPath: string,
    knownFiles?: readonly { path: string }[],
  ): Promise<boolean> {
    if (toPath === fromPath) return true;
    const isCaseOnly = toPath.toLowerCase() === fromPath.toLowerCase();
    if (!isCaseOnly) {
      return await this.io.exists(toPath);
    }
    // On case-insensitive filesystems, exists(toPath) hits the source file itself; check exact paths.
    const files = knownFiles ?? (await this.io.listMarkdown());
    return files.some((f) => f.path === toPath);
  }

  private async validateProposalBeforeApply(
    proposal: EditProposal,
  ): Promise<"excluded" | "file_not_found" | "content_changed" | "already_exists" | null> {
    if (proposal.kind === "edit") {
      if (isExcluded(proposal.path, this.excludedFolders)) return "excluded";
      if (!(await this.io.exists(proposal.path))) return "file_not_found";
      const currentContent = await this.io.read(proposal.path);
      return currentContent !== proposal.oldContent ? "content_changed" : null;
    }

    if (proposal.kind === "create") {
      if (isExcluded(proposal.path, this.excludedFolders)) return "excluded";
      if (await this.io.exists(proposal.path)) return "already_exists";
      return null;
    }

    if (
      isExcluded(proposal.path, this.excludedFolders) ||
      isExcluded(proposal.newPath, this.excludedFolders)
    ) {
      return "excluded";
    }
    if (!(await this.io.exists(proposal.path))) return "file_not_found";
    if (await this.isRenameTargetOccupied(proposal.path, proposal.newPath)) {
      return "already_exists";
    }
    return null;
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

    const validationError = await this.validateProposalBeforeApply(proposal);
    if (validationError) {
      return { error: validationError };
    }

    if (this.activeProposal !== proposal) {
      return { error: "proposal_not_found" };
    }
    if (proposal.used) {
      return { error: "proposal_already_used" };
    }
    if (!proposal.confirmed) {
      return { error: "not_confirmed" };
    }

    proposal.used = true;

    if (proposal.kind === "edit") {
      const backupPath = await writeBackup(this.io, this.backupDir, proposal.path, proposal.oldContent);
      await this.io.write(proposal.path, proposal.newContent);

      this.undoStack.push({
        kind: "edit",
        path: proposal.path,
        backupPath,
        appliedContent: proposal.newContent,
      });

      return { ok: true, path: proposal.path, backupPath };
    }

    if (proposal.kind === "create") {
      await this.io.create(proposal.path, proposal.content);

      this.undoStack.push({
        kind: "create",
        path: proposal.path,
        appliedContent: proposal.content,
      });

      return { ok: true, path: proposal.path };
    }

    const { awaitingUser } = await this.io.rename(proposal.path, proposal.newPath);

    this.undoStack.push({
      kind: "rename",
      fromPath: proposal.path,
      toPath: proposal.newPath,
    });

    return {
      ok: true,
      path: proposal.path,
      newPath: proposal.newPath,
      ...(awaitingUser ? { notice: RENAME_DIALOG_NOTICE } : {}),
    };
  }

  async undo_last_edit(): Promise<UndoEditResult> {
    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const entry = this.undoStack[i];
      let failure:
        | "excluded"
        | "backup_missing"
        | "file_not_found"
        | "content_changed"
        | "already_exists"
        | null = null;

      if (entry.kind === "edit") {
        if (isExcluded(entry.path, this.excludedFolders)) {
          failure = "excluded";
        } else if (!(await this.io.exists(entry.backupPath))) {
          failure = "backup_missing";
        } else if (!(await this.io.exists(entry.path))) {
          failure = "file_not_found";
        } else {
          // Restoring the backup over a note the user edited after the AI edit would silently drop
          // their changes, so refuse unless the note is still exactly what apply_edit wrote.
          const currentContent = await this.io.read(entry.path);
          if (currentContent !== entry.appliedContent) {
            failure = "content_changed";
          }
        }
      } else if (entry.kind === "create") {
        if (isExcluded(entry.path, this.excludedFolders)) {
          failure = "excluded";
        } else if (!(await this.io.exists(entry.path))) {
          failure = "file_not_found";
        } else {
          const currentContent = await this.io.read(entry.path);
          if (currentContent !== entry.appliedContent) {
            failure = "content_changed";
          }
        }
      } else {
        if (
          isExcluded(entry.fromPath, this.excludedFolders) ||
          isExcluded(entry.toPath, this.excludedFolders)
        ) {
          failure = "excluded";
        } else if (entry.fromPath.toLowerCase() === entry.toPath.toLowerCase()) {
          const files = await this.io.listMarkdown();
          if (!files.some((f) => f.path === entry.toPath)) {
            failure = "file_not_found";
          } else if (files.some((f) => f.path === entry.fromPath)) {
            failure = "already_exists";
          }
        } else if (!(await this.io.exists(entry.toPath))) {
          failure = "file_not_found";
        } else if (await this.io.exists(entry.fromPath)) {
          failure = "already_exists";
        }
      }

      if (failure !== null) {
        if (!entry.blocked) {
          entry.blocked = true;
          return { error: failure };
        }
        continue;
      }

      if (entry.kind === "edit") {
        const backupContent = await this.io.read(entry.backupPath);
        await this.io.write(entry.path, backupContent);
        this.undoStack.splice(i, 1);
        return { ok: true, path: entry.path };
      }

      if (entry.kind === "create") {
        await this.io.trash(entry.path);
        this.undoStack.splice(i, 1);
        return { ok: true, path: entry.path };
      }

      const { awaitingUser } = await this.io.rename(entry.toPath, entry.fromPath);
      this.undoStack.splice(i, 1);
      return {
        ok: true,
        path: entry.fromPath,
        ...(awaitingUser ? { notice: RENAME_DIALOG_NOTICE } : {}),
      };
    }
    return { error: "nothing_to_undo" };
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
