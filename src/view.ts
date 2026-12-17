import { ItemView, WorkspaceLeaf } from "obsidian";
import type { EditProposalPreview } from "./live/dispatch.ts";
import type { VoiceMode } from "./live/prompt.ts";
import { TEMPLATE_ROLES, VAULT_ROLE_ID } from "./roles.ts";
import type { Role } from "./roles.ts";
import { compactDiff, lineDiff } from "./tools/diff.ts";

/** What the panel's buttons ask the plugin to do. */
export interface VoiceViewActions {
  confirmEdit(proposalId: string): void;
  cancelEdit(proposalId: string): void;
  toggleMode(): void;
  selectRole(roleId: string): void;
}

/** Shows what changes between two versions of a note: added, removed, and folded unchanged lines. */
export function renderDiff(parent: HTMLElement, oldContent: string, newContent: string): void {
  const rows = compactDiff(lineDiff(oldContent, newContent));
  const box = parent.createEl("div");
  box.style.fontFamily = "var(--font-monospace)";
  box.style.fontSize = "var(--font-smaller)";
  box.style.border = "1px solid var(--background-modifier-border)";
  box.style.borderRadius = "4px";
  box.style.padding = "4px 0";
  if (rows.length === 0) {
    box.createEl("div", { text: "(no changes)" }).style.padding = "0 8px";
    return;
  }
  for (const row of rows) {
    const line = box.createEl("div");
    line.style.whiteSpace = "pre-wrap";
    line.style.wordBreak = "break-word";
    line.style.padding = "0 8px";
    if (row.type === "gap") {
      line.setText(`… ${row.count} unchanged line${row.count === 1 ? "" : "s"}`);
      line.style.color = "var(--text-muted)";
      continue;
    }
    if (row.type === "add") {
      line.setText(`+ ${row.text}`);
      line.style.color = "var(--text-success)";
      line.style.background = "rgba(var(--color-green-rgb), 0.1)";
    } else if (row.type === "del") {
      line.setText(`− ${row.text}`);
      line.style.color = "var(--text-error)";
      line.style.background = "rgba(var(--color-red-rgb), 0.1)";
      line.style.textDecoration = "line-through";
    } else {
      line.setText(`  ${row.text}`);
      line.style.color = "var(--text-muted)";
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
  sessionRole: { id: string; name: string } | null;
  hideAiSubtitles: boolean;
  aiTurnRevealed: boolean;
  transcripts: TranscriptEntry[];
  openTurnSpeaker: "user" | "ai" | null;
  sources: string[];
  proposal: EditProposalPreview | null;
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
    sessionRole: null,
    hideAiSubtitles: false,
    aiTurnRevealed: false,
    transcripts: [],
    openTurnSpeaker: null,
    sources: [],
    proposal: null,
  };
}

export class VoiceView extends ItemView {
  private readonly state: VoiceViewState;
  private statusEl: HTMLElement | null = null;
  private roleSelectEl: HTMLSelectElement | null = null;
  private modeEl: HTMLElement | null = null;
  private transcriptListEl: HTMLElement | null = null;
  private activeTranscriptTextEl: HTMLElement | null = null;
  private sourcesListEl: HTMLElement | null = null;
  private proposalSectionEl: HTMLElement | null = null;
  private proposalEl: HTMLElement | null = null;
  private readonly actions: VoiceViewActions;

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
    this.statusEl = null;
    this.roleSelectEl = null;
    this.modeEl = null;
    this.transcriptListEl = null;
    this.activeTranscriptTextEl = null;
    this.sourcesListEl = null;
    this.proposalSectionEl = null;
    this.proposalEl = null;
  }

  renderAll(): void {
    const root = this.contentEl;
    root.empty();
    root.style.padding = "12px";
    root.style.display = "flex";
    root.style.flexDirection = "column";
    root.style.gap = "12px";
    root.style.height = "100%";
    root.style.overflow = "hidden";

    const header = root.createEl("div");
    header.style.flex = "0 0 auto";
    header.createEl("h4", { text: "Talk to Vault" });
    this.statusEl = header.createEl("div");
    const roleRow = header.createEl("div");
    roleRow.style.display = "flex";
    roleRow.style.alignItems = "center";
    roleRow.style.gap = "8px";
    roleRow.style.margin = "4px 0";
    roleRow.createEl("span", { text: "Role:" });
    this.roleSelectEl = roleRow.createEl("select");
    this.roleSelectEl.setAttribute("aria-label", "Role");
    this.roleSelectEl.addEventListener("change", () => {
      if (!this.roleSelectEl) return;
      if (this.state.sessionActive) {
        this.roleSelectEl.value = this.state.sessionRole?.id ?? this.state.selectedRoleId;
        return;
      }
      this.actions.selectRole(this.roleSelectEl.value);
    });
    this.renderRoleSelect();

    const modeRow = header.createEl("div");
    modeRow.style.display = "flex";
    modeRow.style.alignItems = "center";
    modeRow.style.gap = "8px";
    this.modeEl = modeRow.createEl("span");
    const modeButton = modeRow.createEl("button", { text: "Switch mode" });
    modeButton.setAttribute("aria-label", "Switch between at screen and away from screen");
    modeButton.addEventListener("click", () => this.actions.toggleMode());
    this.updateHeader();

    // The proposal sits at the top, and only while there is one, so it is never missed.
    this.proposalSectionEl = root.createEl("div");
    this.proposalSectionEl.style.flex = "0 1 auto";
    this.proposalSectionEl.style.overflowY = "auto";
    this.proposalSectionEl.style.maxHeight = "50%";
    this.proposalSectionEl.style.border = "1px solid var(--background-modifier-border)";
    this.proposalSectionEl.style.borderRadius = "6px";
    this.proposalSectionEl.style.padding = "8px";
    this.proposalSectionEl.createEl("h5", { text: "Edit proposal" }).style.marginTop = "0";
    this.proposalEl = this.proposalSectionEl.createEl("div");
    this.renderProposal();

    const sourcesSection = root.createEl("details");
    sourcesSection.style.flex = "0 0 auto";
    sourcesSection.open = true;
    sourcesSection.createEl("summary", { text: "Sources" });
    this.sourcesListEl = sourcesSection.createEl("ul");
    this.renderSources();

    const transcriptSection = root.createEl("div");
    transcriptSection.style.flex = "1 1 auto";
    transcriptSection.style.minHeight = "0";
    transcriptSection.style.display = "flex";
    transcriptSection.style.flexDirection = "column";
    transcriptSection.createEl("h5", { text: "Transcript" }).style.margin = "0 0 6px";
    this.transcriptListEl = transcriptSection.createEl("div");
    this.transcriptListEl.style.flex = "1 1 auto";
    this.transcriptListEl.style.minHeight = "0";
    this.transcriptListEl.style.overflowY = "auto";
    this.transcriptListEl.style.display = "flex";
    this.transcriptListEl.style.flexDirection = "column";
    this.transcriptListEl.style.gap = "6px";
    this.renderTranscripts();
  }

  /** Keeps the newest line in view, unless the user has scrolled up to read. */
  private scrollTranscript(wasAtBottom: boolean): void {
    const el = this.transcriptListEl;
    if (el && wasAtBottom) el.scrollTop = el.scrollHeight;
  }

  private isTranscriptAtBottom(): boolean {
    const el = this.transcriptListEl;
    if (!el) return false;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }

  private renderRoleSelect(): void {
    if (!this.roleSelectEl) return;
    this.roleSelectEl.empty();

    const activeRole = this.state.sessionActive ? this.state.sessionRole : null;
    const optionIds = new Set<string>();
    const addOption = (id: string, label: string) => {
      optionIds.add(id);
      this.roleSelectEl!.createEl("option", { value: id, text: label });
    };

    addOption(VAULT_ROLE_ID, "Vault assistant");
    for (const tmpl of TEMPLATE_ROLES) {
      addOption(tmpl.id, tmpl.name);
    }
    for (const role of this.state.customRoles) {
      const label =
        activeRole && activeRole.id === role.id
          ? activeRole.name
          : role.name.trim() || "Untitled role";
      addOption(role.id, label);
    }
    if (activeRole && !optionIds.has(activeRole.id)) {
      addOption(activeRole.id, activeRole.name);
    }

    const targetId = activeRole ? activeRole.id : this.state.selectedRoleId;
    this.roleSelectEl.value = optionIds.has(targetId) ? targetId : VAULT_ROLE_ID;
    this.roleSelectEl.disabled = this.state.sessionActive;
  }

  refreshRoles(): void {
    this.renderRoleSelect();
  }

  setSessionActive(active: boolean): void {
    this.state.sessionActive = active;
    if (!active) {
      this.state.sessionRole = null;
    }
    this.renderRoleSelect();
  }

  private updateHeader(): void {
    if (this.statusEl) {
      this.statusEl.setText(`Status: ${this.state.status}`);
    }
    if (this.modeEl) {
      const modeLabel =
        this.state.mode === "A" ? "Mode A (at screen)" : "Mode B (away from screen)";
      this.modeEl.setText(`Mode: ${modeLabel}`);
    }
  }

  private renderSources(): void {
    if (!this.sourcesListEl) return;
    this.sourcesListEl.empty();
    if (this.state.sources.length === 0) {
      this.sourcesListEl.createEl("li", { text: "(none)" });
      return;
    }
    for (const notePath of this.state.sources) {
      const li = this.sourcesListEl.createEl("li");
      const link = li.createEl("a", {
        text: notePath,
        href: "#",
      });
      link.addEventListener("click", (evt) => {
        evt.preventDefault();
        void this.app.workspace.openLinkText(notePath, "", false);
      });
    }
  }

  private renderProposal(): void {
    if (!this.proposalEl) return;
    this.proposalEl.empty();
    const proposal = this.state.proposal;
    if (this.proposalSectionEl) {
      this.proposalSectionEl.style.display = proposal ? "" : "none";
    }
    if (!proposal) return;

    this.proposalEl.createEl("div", {
      text: `Note: ${proposal.name} (${proposal.path})`,
    });

    const { change } = proposal;
    const changeEl = this.proposalEl.createEl("div", {
      text: `Removes ${change.removedLines} of ${change.oldLines} lines, adds ${change.addedLines}.`,
    });
    if (change.largeDeletion) {
      changeEl.style.color = "var(--text-error)";
      changeEl.style.fontWeight = "bold";
      changeEl.setText(`Warning: this edit deletes ${change.removedLines} of ${change.oldLines} lines. Check it before you confirm.`);
    }

    const buttons = this.proposalEl.createEl("div");
    buttons.style.display = "flex";
    buttons.style.gap = "8px";
    buttons.style.margin = "8px 0";
    const confirmButton = buttons.createEl("button", { text: "Confirm and save", cls: "mod-cta" });
    const cancelButton = buttons.createEl("button", { text: "Cancel" });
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

    renderDiff(this.proposalEl, proposal.oldContent, proposal.newContent);

    const full = this.proposalEl.createEl("details");
    full.createEl("summary", { text: "Show the whole new note" });
    const newPre = full.createEl("pre", { text: proposal.newContent });
    newPre.style.whiteSpace = "pre-wrap";
    newPre.style.padding = "8px";
    newPre.style.border = "1px solid var(--background-modifier-border)";
    newPre.style.borderRadius = "4px";
  }

  private renderTranscripts(): void {
    if (!this.transcriptListEl) return;
    this.transcriptListEl.empty();
    this.activeTranscriptTextEl = null;

    if (this.state.transcripts.length === 0) {
      this.transcriptListEl.createEl("div", { text: "(no conversation yet)" });
      return;
    }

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

  private createTranscriptRow(
    entry: TranscriptEntry,
  ): { rowEl: HTMLElement; textEl: HTMLElement } {
    const container = this.transcriptListEl!;
    const rowEl = container.createEl("div");
    const label = entry.speaker === "user" ? "You: " : "AI: ";
    rowEl.createEl("strong", { text: label });
    const hidden =
      entry.speaker === "ai" && this.state.hideAiSubtitles && !entry.revealed;
    const textEl = rowEl.createEl("span", {
      text: hidden ? "(subtitle hidden)" : entry.text,
    });
    if (hidden) {
      textEl.style.color = "var(--text-muted)";
      const showBtn = rowEl.createEl("button", { text: "Show" });
      showBtn.style.marginLeft = "8px";
      showBtn.addEventListener("click", () => {
        entry.revealed = true;
        this.state.aiTurnRevealed = true;
        textEl.setText(entry.text);
        textEl.style.color = "";
        showBtn.remove();
      });
    }
    return { rowEl, textEl };
  }

  setStatus(status: string): void {
    this.state.status = status;
    this.updateHeader();
  }

  setMode(mode: VoiceMode): void {
    this.state.mode = mode;
    this.updateHeader();
  }

  appendTranscript(speaker: "user" | "ai", chunk: string): void {
    if (!chunk) return;
    const wasAtBottom = this.isTranscriptAtBottom();
    this.appendTranscriptText(speaker, chunk);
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
      this.activeTranscriptTextEl = row.textEl;
    }
  }

  breakTranscriptTurn(): void {
    this.state.openTurnSpeaker = null;
    this.state.aiTurnRevealed = false;
    this.activeTranscriptTextEl = null;
  }

  setSources(paths: string[]): void {
    this.state.sources = [...paths];
    this.renderSources();
  }

  setProposal(proposal: EditProposalPreview | null): void {
    this.state.proposal = proposal;
    this.renderProposal();
  }

  resetForNewSession(mode: VoiceMode, hideAiSubtitles = false): void {
    this.state.status = "Connecting...";
    this.state.mode = mode;
    this.state.sessionActive = true;
    this.state.hideAiSubtitles = hideAiSubtitles;
    this.state.aiTurnRevealed = false;
    this.state.transcripts = [];
    this.state.openTurnSpeaker = null;
    this.state.sources = [];
    this.state.proposal = null;
    this.renderAll();
  }
}
