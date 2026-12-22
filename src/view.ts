import { ItemView, Menu, WorkspaceLeaf, setIcon } from "obsidian";
import type { EditProposalPreview } from "./live/dispatch.ts";
import type { VoiceMode } from "./live/prompt.ts";
import {
  TEMPLATE_ROLES,
  VAULT_ROLE_EMOJI,
  VAULT_ROLE_ID,
  findRole,
  roleDisplayEmoji,
} from "./roles.ts";
import type { Role } from "./roles.ts";
import { compactDiff, lineDiff } from "./tools/diff.ts";
import { basenameNoExt } from "./tools/vault.ts";

/** What the panel's buttons ask the plugin to do. */
export interface VoiceViewActions {
  confirmEdit(proposalId: string): void;
  cancelEdit(proposalId: string): void;
  toggleMode(): void;
  selectRole(roleId: string): void;
  manageRoles(): void;
  toggleSession(): void;
  /** The user accepted the "End session?" prompt. */
  endSession(): void;
  /** The user declined it. */
  keepTalking(): void;
  togglePause(): void;
  saveConversation(): void;
}

/** Shows what changes between two versions of a note: added, removed, and folded unchanged lines. */
export function renderDiff(parent: HTMLElement, oldContent: string, newContent: string): void {
  const rows = compactDiff(lineDiff(oldContent, newContent));
  const box = parent.createDiv({ cls: "ttv-diff" });
  if (rows.length === 0) {
    box.createDiv({ text: "(no changes)", cls: "ttv-diff-empty" });
    return;
  }
  for (const row of rows) {
    const line = box.createDiv({ cls: "ttv-diff-line" });
    if (row.type === "gap") {
      line.setText(`… ${row.count} unchanged line${row.count === 1 ? "" : "s"}`);
      line.addClass("ttv-diff-gap");
      continue;
    }
    if (row.type === "add") {
      line.setText(`+ ${row.text}`);
      line.addClass("ttv-diff-add");
    } else if (row.type === "del") {
      line.setText(`− ${row.text}`);
      line.addClass("ttv-diff-del");
    } else {
      line.setText(`  ${row.text}`);
      line.addClass("ttv-diff-same");
    }
  }
}

export const VIEW_TYPE_VOICE = "talk-to-vault-view";

export interface TranscriptEntry {
  speaker: "user" | "ai";
  text: string;
  revealed?: boolean;
}

export interface VoiceViewState {
  status: string;
  mode: VoiceMode;
  customRoles: Role[];
  selectedRoleId: string;
  sessionActive: boolean;
  sessionPaused: boolean;
  sessionRole: { id: string; name: string; emoji: string } | null;
  hideAiSubtitles: boolean;
  aiTurnRevealed: boolean;
  transcripts: TranscriptEntry[];
  transcriptSaved: boolean;
  openTurnSpeaker: "user" | "ai" | null;
  sources: string[];
  proposal: EditProposalPreview | null;
  /** The assistant asked to end the session; only the user can accept. */
  endPrompt: boolean;
}

export function createInitialViewState(
  mode: VoiceMode,
  customRoles: Role[] = [],
  selectedRoleId: string = VAULT_ROLE_ID,
): VoiceViewState {
  return {
    status: "Not connected",
    mode,
    customRoles,
    selectedRoleId,
    sessionActive: false,
    sessionPaused: false,
    sessionRole: null,
    hideAiSubtitles: false,
    aiTurnRevealed: false,
    transcripts: [],
    transcriptSaved: false,
    openTurnSpeaker: null,
    sources: [],
    proposal: null,
    endPrompt: false,
  };
}

export class VoiceView extends ItemView {
  private readonly state: VoiceViewState;
  private readonly actions: VoiceViewActions;

  private roleBtnEl: HTMLButtonElement | null = null;
  private roleAvatarEl: HTMLElement | null = null;
  private roleNameEl: HTMLElement | null = null;
  private roleChevronEl: HTMLElement | null = null;
  private modeBtnEl: HTMLButtonElement | null = null;
  private saveBtnEl: HTMLButtonElement | null = null;

  private bodyEl: HTMLElement | null = null;
  private transcriptListEl: HTMLElement | null = null;
  private activeTranscriptTextEl: HTMLElement | null = null;
  private sourcesListEl: HTMLElement | null = null;

  private proposalSectionEl: HTMLElement | null = null;
  private proposalEl: HTMLElement | null = null;

  private endPromptEl: HTMLElement | null = null;

  private dockNoteEl: HTMLElement | null = null;
  private startBtnEl: HTMLButtonElement | null = null;
  private dockSaveBtnEl: HTMLButtonElement | null = null;
  private dockSaveIconEl: HTMLElement | null = null;
  private dockSaveTextEl: HTMLElement | null = null;
  private activeRowEl: HTMLElement | null = null;
  private dockStatusEl: HTMLElement | null = null;
  private pauseBtnEl: HTMLButtonElement | null = null;
  private lastStartClickAt = 0;

  constructor(leaf: WorkspaceLeaf, state: VoiceViewState, actions: VoiceViewActions) {
    super(leaf);
    this.state = state;
    this.actions = actions;
  }

  getViewType(): string {
    return VIEW_TYPE_VOICE;
  }

  getDisplayText(): string {
    return "Talk to Vault";
  }

  getIcon(): string {
    return "mic";
  }

  async onOpen(): Promise<void> {
    this.renderAll();
  }

  async onClose(): Promise<void> {
    this.roleBtnEl = null;
    this.roleAvatarEl = null;
    this.roleNameEl = null;
    this.roleChevronEl = null;
    this.modeBtnEl = null;
    this.saveBtnEl = null;
    this.bodyEl = null;
    this.transcriptListEl = null;
    this.activeTranscriptTextEl = null;
    this.sourcesListEl = null;
    this.proposalSectionEl = null;
    this.proposalEl = null;
    this.endPromptEl = null;
    this.dockNoteEl = null;
    this.startBtnEl = null;
    this.dockSaveBtnEl = null;
    this.dockSaveIconEl = null;
    this.dockSaveTextEl = null;
    this.activeRowEl = null;
    this.dockStatusEl = null;
    this.pauseBtnEl = null;
  }

  renderAll(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("ttv-root");

    // 1. Top bar
    const topbar = root.createDiv({ cls: "ttv-topbar" });
    this.roleBtnEl = topbar.createEl("button", {
      cls: "ttv-role-pill",
      attr: { type: "button", "aria-haspopup": "menu" },
    });
    this.roleAvatarEl = this.roleBtnEl.createSpan({
      cls: "ttv-role-avatar",
      attr: { "aria-hidden": "true" },
    });
    this.roleNameEl = this.roleBtnEl.createSpan({ cls: "ttv-role-name" });
    this.roleChevronEl = this.roleBtnEl.createSpan({
      cls: "ttv-role-chevron",
      attr: { "aria-hidden": "true" },
    });
    setIcon(this.roleChevronEl, "chevron-down");
    this.roleBtnEl.addEventListener("click", () => this.openRoleMenu());

    this.modeBtnEl = topbar.createEl("button", {
      cls: "ttv-mode-btn",
      attr: { type: "button" },
    });
    this.modeBtnEl.addEventListener("click", () => this.actions.toggleMode());

    this.saveBtnEl = topbar.createEl("button", {
      cls: "ttv-save-btn",
      attr: {
        type: "button",
        "aria-label": "Save conversation as note",
        title: "Save conversation as note",
      },
    });
    setIcon(this.saveBtnEl, "download");
    this.saveBtnEl.addEventListener("click", () => this.actions.saveConversation());

    this.renderRolePill();
    this.updateModeButton();
    this.updateSaveButton();

    // 2. Scrollable body
    this.bodyEl = root.createDiv({ cls: "ttv-body" });
    this.transcriptListEl = this.bodyEl.createDiv({ cls: "ttv-transcripts" });
    this.sourcesListEl = this.bodyEl.createDiv({ cls: "ttv-sources" });
    this.renderTranscripts();
    this.renderSources();

    // 3. Proposal slot
    this.proposalSectionEl = root.createDiv({ cls: "ttv-proposal-card" });
    this.proposalEl = this.proposalSectionEl.createDiv({ cls: "ttv-proposal-inner" });
    this.renderProposal();

    // 4. "End session?" prompt
    this.endPromptEl = root.createDiv({ cls: "ttv-proposal-card ttv-end-prompt" });
    this.endPromptEl.createDiv({ text: "End session?", cls: "ttv-proposal-name" });
    this.endPromptEl.createDiv({
      text: "Say \"end session\" or 「結束對話」, or press a button.",
      cls: "ttv-proposal-summary",
    });
    const endActions = this.endPromptEl.createDiv({ cls: "ttv-proposal-actions" });
    endActions
      .createEl("button", { text: "Keep talking", cls: "ttv-btn-cancel", attr: { type: "button" } })
      .addEventListener("click", () => this.actions.keepTalking());
    endActions
      .createEl("button", { text: "End session", cls: "ttv-btn-confirm", attr: { type: "button" } })
      .addEventListener("click", () => this.actions.endSession());
    this.endPromptEl.hidden = !this.state.endPrompt;

    // 5. Dock
    const dockWrap = root.createDiv({ cls: "ttv-dock-wrap" });
    this.dockNoteEl = dockWrap.createDiv({ cls: "ttv-dock-note" });
    const dockPill = dockWrap.createDiv({ cls: "ttv-dock-pill" });

    this.startBtnEl = dockPill.createEl("button", {
      cls: "ttv-start-btn",
      attr: { type: "button" },
    });
    const startIcon = this.startBtnEl.createSpan({
      cls: "ttv-start-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(startIcon, "mic");
    this.startBtnEl.createSpan({ text: "Start" });
    this.startBtnEl.addEventListener("click", () => {
      this.lastStartClickAt = Date.now();
      this.actions.toggleSession();
    });

    this.dockSaveBtnEl = dockPill.createEl("button", {
      cls: "ttv-dock-save-btn",
      attr: { type: "button" },
    });
    this.dockSaveIconEl = this.dockSaveBtnEl.createSpan({
      cls: "ttv-dock-save-icon",
      attr: { "aria-hidden": "true" },
    });
    this.dockSaveTextEl = this.dockSaveBtnEl.createSpan();
    this.dockSaveBtnEl.addEventListener("click", () => this.actions.saveConversation());

    this.activeRowEl = dockPill.createDiv({ cls: "ttv-dock-active" });
    const statusWrap = this.activeRowEl.createDiv({ cls: "ttv-dock-status-wrap" });
    statusWrap.createSpan({ cls: "ttv-dot", attr: { "aria-hidden": "true" } });
    this.dockStatusEl = statusWrap.createSpan({ cls: "ttv-dock-status" });
    this.pauseBtnEl = this.activeRowEl.createEl("button", {
      cls: "ttv-pause-btn",
      attr: {
        type: "button",
        "aria-label": "Pause voice session",
        title: "Pause voice session",
      },
    });
    setIcon(this.pauseBtnEl, "pause");
    this.pauseBtnEl.addEventListener("click", () => {
      this.actions.togglePause();
    });
    const stopBtn = this.activeRowEl.createEl("button", {
      cls: "ttv-stop-btn",
      attr: {
        type: "button",
        "aria-label": "Stop voice session",
        title: "Stop voice session",
      },
    });
    setIcon(stopBtn, "square");
    stopBtn.addEventListener("click", () => {
      if (Date.now() - this.lastStartClickAt < 500) return;
      this.actions.toggleSession();
    });

    this.updateDock();
    this.scrollTranscript(true);
  }

  private getDisplayedRole(): { id: string; name: string; emoji: string } {
    if (this.state.sessionActive && this.state.sessionRole) {
      return this.state.sessionRole;
    }
    const matched = findRole(this.state.selectedRoleId, this.state.customRoles);
    if (matched) {
      return {
        id: matched.id,
        name: matched.name.trim() || "Untitled role",
        emoji: roleDisplayEmoji(matched.emoji),
      };
    }
    return {
      id: VAULT_ROLE_ID,
      name: "Vault assistant",
      emoji: VAULT_ROLE_EMOJI,
    };
  }

  private openRoleMenu(): void {
    if (this.state.sessionActive || !this.roleBtnEl) return;
    const menu = new Menu();
    if (typeof menu.setUseNativeMenu === "function") {
      menu.setUseNativeMenu(false);
    }
    const selectedId = this.getDisplayedRole().id;

    menu.addItem((item) =>
      item
        .setTitle(`${VAULT_ROLE_EMOJI}  Vault assistant`)
        .setChecked(selectedId === VAULT_ROLE_ID)
        .onClick(() => this.actions.selectRole(VAULT_ROLE_ID)),
    );

    for (const tmpl of TEMPLATE_ROLES) {
      menu.addItem((item) =>
        item
          .setTitle(`${roleDisplayEmoji(tmpl.emoji)}  ${tmpl.name}`)
          .setChecked(selectedId === tmpl.id)
          .onClick(() => this.actions.selectRole(tmpl.id)),
      );
    }

    for (const role of this.state.customRoles) {
      const name = role.name.trim() || "Untitled role";
      menu.addItem((item) =>
        item
          .setTitle(`${roleDisplayEmoji(role.emoji)}  ${name}`)
          .setChecked(selectedId === role.id)
          .onClick(() => this.actions.selectRole(role.id)),
      );
    }

    menu.addSeparator();
    menu.addItem((item) =>
      item.setTitle("Manage roles…").onClick(() => this.actions.manageRoles()),
    );

    const rect = this.roleBtnEl.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, this.roleBtnEl.ownerDocument);
  }

  private renderRolePill(): void {
    const role = this.getDisplayedRole();
    if (this.roleAvatarEl) {
      this.roleAvatarEl.setText(role.emoji);
    }
    if (this.roleNameEl) {
      this.roleNameEl.setText(role.name);
    }
    if (this.roleBtnEl) {
      this.roleBtnEl.disabled = this.state.sessionActive;
      this.roleBtnEl.setAttribute("title", role.name);
      this.roleBtnEl.setAttribute("aria-label", `Role: ${role.name}`);
    }
    if (this.roleChevronEl) {
      this.roleChevronEl.hidden = this.state.sessionActive;
    }
  }

  private updateModeButton(): void {
    if (!this.modeBtnEl) return;
    const isA = this.state.mode === "A";
    this.modeBtnEl.empty();
    setIcon(this.modeBtnEl, isA ? "monitor" : "headphones");
    const label = isA
      ? "Mode A (at screen) — click to switch to Mode B"
      : "Mode B (away from screen) — click to switch to Mode A";
    this.modeBtnEl.setAttribute("aria-label", label);
    this.modeBtnEl.setAttribute("title", label);
  }

  private hasTranscriptText(): boolean {
    return this.state.transcripts.some((t) => t.text.trim().length > 0);
  }

  private updateSaveButton(): void {
    if (this.saveBtnEl) {
      const saved = this.state.transcriptSaved;
      this.saveBtnEl.disabled = !this.hasTranscriptText() || saved;
      const label = saved ? "Conversation saved" : "Save conversation as note";
      this.saveBtnEl.setAttribute("aria-label", label);
      this.saveBtnEl.setAttribute("title", label);
    }
    this.updateDockSaveButton();
  }

  private updateDockSaveButton(): void {
    if (!this.dockSaveBtnEl) return;
    const active = this.state.sessionActive;
    const hasText = this.hasTranscriptText();
    this.dockSaveBtnEl.hidden = active || !hasText;
    const saved = this.state.transcriptSaved;
    this.dockSaveBtnEl.disabled = saved;
    if (this.dockSaveBtnEl.dataset.saved !== String(saved)) {
      this.dockSaveBtnEl.dataset.saved = String(saved);
      if (this.dockSaveIconEl) {
        this.dockSaveIconEl.empty();
        setIcon(this.dockSaveIconEl, saved ? "check" : "download");
      }
      if (this.dockSaveTextEl) {
        this.dockSaveTextEl.setText(saved ? "Saved" : "Save");
      }
    }
  }

  refreshSaveState(): void {
    this.updateSaveButton();
    this.updateDock();
  }

  private updateDock(): void {
    const wasAtBottom = this.isTranscriptAtBottom();
    const active = this.state.sessionActive;
    const trimmed = this.state.status.trim();
    if (this.dockNoteEl) {
      const showNote = !active && trimmed.length > 0 && trimmed !== "Not connected";
      this.dockNoteEl.hidden = !showNote;
      this.dockNoteEl.setText(showNote ? trimmed : "");
    }
    if (this.startBtnEl) {
      this.startBtnEl.hidden = active;
    }
    this.updateDockSaveButton();
    if (this.activeRowEl) {
      this.activeRowEl.hidden = !active;
    }
    if (this.dockStatusEl) {
      this.dockStatusEl.setText(this.state.status);
      this.dockStatusEl.setAttribute("title", this.state.status);
    }
    if (this.pauseBtnEl) {
      const paused = this.state.sessionPaused;
      if (this.pauseBtnEl.dataset.paused !== String(paused)) {
        this.pauseBtnEl.dataset.paused = String(paused);
        const label = paused ? "Resume voice session" : "Pause voice session";
        this.pauseBtnEl.empty();
        setIcon(this.pauseBtnEl, paused ? "play" : "pause");
        this.pauseBtnEl.setAttribute("aria-label", label);
        this.pauseBtnEl.setAttribute("title", label);
      }
    }
    this.scrollTranscript(wasAtBottom);
  }

  /** Keeps the newest line in view, unless the user has scrolled up to read. */
  private scrollTranscript(wasAtBottom: boolean): void {
    const el = this.bodyEl;
    if (el && wasAtBottom) el.scrollTop = el.scrollHeight;
  }

  private isTranscriptAtBottom(): boolean {
    const el = this.bodyEl;
    if (!el) return false;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }

  refreshRoles(): void {
    this.renderRolePill();
    if (this.state.transcripts.length === 0) {
      this.renderTranscripts();
    }
  }

  setSessionActive(active: boolean): void {
    this.state.sessionActive = active;
    if (!active) {
      this.state.sessionRole = null;
      this.state.sessionPaused = false;
    }
    this.renderRolePill();
    if (this.state.transcripts.length === 0) {
      this.renderTranscripts();
    }
    this.updateDock();
  }

  setSessionPaused(paused: boolean): void {
    this.state.sessionPaused = paused;
    this.updateDock();
  }

  private renderSources(): void {
    if (!this.sourcesListEl) return;
    this.sourcesListEl.empty();
    const hasSources = this.state.sources.length > 0;
    this.sourcesListEl.hidden = !hasSources;
    if (!hasSources) return;

    const baseCounts = new Map<string, number>();
    for (const notePath of this.state.sources) {
      const base = basenameNoExt(notePath);
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    }

    for (const notePath of this.state.sources) {
      const base = basenameNoExt(notePath);
      const label =
        (baseCounts.get(base) ?? 0) > 1
          ? (notePath.endsWith(".md") ? notePath.slice(0, -3) : notePath)
          : base;
      const chip = this.sourcesListEl.createEl("button", {
        cls: "ttv-source-chip",
        attr: { type: "button", title: notePath },
      });
      const iconEl = chip.createSpan({
        cls: "ttv-source-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(iconEl, "file-text");
      chip.createSpan({
        text: label,
        cls: "ttv-source-label",
      });
      chip.addEventListener("click", () => {
        void this.app.workspace.openLinkText(notePath, "", false);
      });
    }
  }

  private renderProposal(): void {
    if (!this.proposalEl || !this.proposalSectionEl) return;
    this.proposalEl.empty();
    const proposal = this.state.proposal;
    this.proposalSectionEl.hidden = !proposal;
    if (!proposal) return;

    const headerEl = this.proposalEl.createDiv({ cls: "ttv-proposal-header" });
    headerEl.createDiv({ text: proposal.name, cls: "ttv-proposal-name" });
    headerEl.createDiv({
      text: proposal.kind === "rename" ? `${proposal.path} → ${proposal.newPath}` : proposal.path,
      cls: "ttv-proposal-path",
    });

    if (proposal.kind === "edit") {
      const { change } = proposal;
      this.proposalEl.createDiv({
        cls: change.largeDeletion
          ? "ttv-proposal-summary ttv-proposal-warning"
          : "ttv-proposal-summary",
        text: change.largeDeletion
          ? `Warning: this edit deletes ${change.removedLines} of ${change.oldLines} lines. Check it before you confirm.`
          : `Removes ${change.removedLines} of ${change.oldLines} lines, adds ${change.addedLines}.`,
      });

      const diffWrap = this.proposalEl.createDiv({ cls: "ttv-proposal-diff" });
      renderDiff(diffWrap, proposal.oldContent, proposal.newContent);

      const full = this.proposalEl.createEl("details", { cls: "ttv-proposal-details" });
      full.createEl("summary", { text: "Show the whole new note" });
      full.createEl("pre", { text: proposal.newContent, cls: "ttv-proposal-full" });
    } else if (proposal.kind === "create") {
      this.proposalEl.createDiv({
        cls: "ttv-proposal-summary",
        text: "New note",
      });
      this.proposalEl.createEl("pre", { text: proposal.content, cls: "ttv-proposal-full" });
    } else {
      this.proposalEl.createDiv({
        cls: "ttv-proposal-summary",
        text: "Rename note",
      });
    }

    const actionsEl = this.proposalEl.createDiv({ cls: "ttv-proposal-actions" });
    const cancelButton = actionsEl.createEl("button", {
      text: "Cancel",
      cls: "ttv-btn-cancel",
      attr: { type: "button" },
    });
    const confirmLabel =
      proposal.kind === "create"
        ? "Confirm and create"
        : proposal.kind === "rename"
          ? "Confirm and rename"
          : "Confirm and save";
    const confirmButton = actionsEl.createEl("button", {
      text: confirmLabel,
      cls: "ttv-btn-confirm",
      attr: { type: "button" },
    });
    const id = proposal.proposalId;
    confirmButton.addEventListener("click", () => {
      confirmButton.disabled = true;
      cancelButton.disabled = true;
      this.actions.confirmEdit(id);
    });
    cancelButton.addEventListener("click", () => {
      confirmButton.disabled = true;
      cancelButton.disabled = true;
      this.actions.cancelEdit(id);
    });
  }

  private renderTranscripts(): void {
    if (!this.transcriptListEl) return;
    this.transcriptListEl.empty();
    this.activeTranscriptTextEl = null;

    if (this.state.transcripts.length === 0) {
      this.transcriptListEl.addClass("ttv-is-empty");
      const role = this.getDisplayedRole();
      const emptyEl = this.transcriptListEl.createDiv({ cls: "ttv-empty" });
      emptyEl.createDiv({
        text: role.emoji,
        cls: "ttv-empty-avatar",
        attr: { "aria-hidden": "true" },
      });
      emptyEl.createDiv({ text: role.name, cls: "ttv-empty-name" });
      emptyEl.createDiv({
        text: role.id === VAULT_ROLE_ID ? "Ask me anything in your notes" : "Ready when you are",
        cls: "ttv-empty-tagline",
      });
    } else {
      this.transcriptListEl.removeClass("ttv-is-empty");
      this.state.transcripts.forEach((entry, idx) => {
        const row = this.createTranscriptRow(entry);
        if (
          idx === this.state.transcripts.length - 1 &&
          this.state.openTurnSpeaker === entry.speaker
        ) {
          this.activeTranscriptTextEl = row.textEl;
        }
      });
      this.scrollTranscript(true);
    }
    this.updateSaveButton();
  }

  private createTranscriptRow(
    entry: TranscriptEntry,
  ): { rowEl: HTMLElement; textEl: HTMLElement } {
    const container = this.transcriptListEl!;
    const rowEl = container.createDiv({
      cls: `ttv-bubble ${entry.speaker === "user" ? "ttv-bubble-user" : "ttv-bubble-ai"}`,
    });
    rowEl.createSpan({
      cls: "ttv-sr-only",
      text: entry.speaker === "user" ? "You: " : "AI: ",
    });
    const hidden =
      entry.speaker === "ai" && this.state.hideAiSubtitles && !entry.revealed;
    const textEl = rowEl.createSpan({
      text: hidden ? "Subtitle hidden" : entry.text,
    });
    if (hidden) {
      textEl.addClass("ttv-subtitle-hidden");
      const showBtn = rowEl.createEl("button", {
        text: "Show",
        cls: "ttv-show-btn",
        attr: { type: "button" },
      });
      showBtn.addEventListener("click", () => {
        entry.revealed = true;
        this.state.aiTurnRevealed = true;
        textEl.setText(entry.text);
        textEl.removeClass("ttv-subtitle-hidden");
        showBtn.remove();
      });
    }
    return { rowEl, textEl };
  }

  setStatus(status: string): void {
    this.state.status = status;
    this.updateDock();
  }

  setMode(mode: VoiceMode): void {
    this.state.mode = mode;
    this.updateModeButton();
  }

  appendTranscript(speaker: "user" | "ai", chunk: string): void {
    if (!chunk) return;
    const wasAtBottom = this.isTranscriptAtBottom();
    this.appendTranscriptText(speaker, chunk);
    this.updateSaveButton();
    this.scrollTranscript(wasAtBottom);
  }

  private appendTranscriptText(speaker: "user" | "ai", chunk: string): void {
    if (
      this.state.openTurnSpeaker === speaker &&
      this.state.transcripts.length > 0
    ) {
      const last = this.state.transcripts[this.state.transcripts.length - 1];
      last.text += chunk;
      if (this.activeTranscriptTextEl) {
        if (!(speaker === "ai" && this.state.hideAiSubtitles && !last.revealed)) {
          this.activeTranscriptTextEl.setText(last.text);
        }
      } else {
        this.renderTranscripts();
      }
      return;
    }

    if (this.state.transcripts.length === 0 && this.transcriptListEl) {
      this.transcriptListEl.empty();
      this.transcriptListEl.removeClass("ttv-is-empty");
    }

    const entry: TranscriptEntry = {
      speaker,
      text: chunk,
      ...(speaker === "ai" && this.state.aiTurnRevealed ? { revealed: true } : {}),
    };
    this.state.transcripts.push(entry);
    this.state.openTurnSpeaker = speaker;
    if (this.transcriptListEl) {
      const row = this.createTranscriptRow(entry);
      row.rowEl.addClass("ttv-bubble-enter");
      this.activeTranscriptTextEl = row.textEl;
    }
  }

  breakTranscriptTurn(): void {
    this.state.openTurnSpeaker = null;
    this.state.aiTurnRevealed = false;
    this.activeTranscriptTextEl = null;
  }

  setSources(paths: string[]): void {
    const wasAtBottom = this.isTranscriptAtBottom();
    this.state.sources = [...paths];
    this.renderSources();
    this.scrollTranscript(wasAtBottom);
  }

  setProposal(proposal: EditProposalPreview | null): void {
    const wasAtBottom = this.isTranscriptAtBottom();
    this.state.proposal = proposal;
    this.renderProposal();
    this.scrollTranscript(wasAtBottom);
  }

  setEndPrompt(visible: boolean): void {
    const wasAtBottom = this.isTranscriptAtBottom();
    this.state.endPrompt = visible;
    if (this.endPromptEl) this.endPromptEl.hidden = !visible;
    this.scrollTranscript(wasAtBottom);
  }

  resetForNewSession(mode: VoiceMode, hideAiSubtitles = false): void {
    this.state.status = "Connecting...";
    this.state.mode = mode;
    this.state.sessionActive = true;
    this.state.sessionPaused = false;
    this.state.hideAiSubtitles = hideAiSubtitles;
    this.state.aiTurnRevealed = false;
    this.state.transcripts = [];
    this.state.transcriptSaved = false;
    this.state.openTurnSpeaker = null;
    this.state.sources = [];
    this.state.proposal = null;
    this.state.endPrompt = false;
    this.renderAll();
  }
}
