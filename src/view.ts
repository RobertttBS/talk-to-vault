import { ItemView, WorkspaceLeaf } from "obsidian";
import type { EditProposalPreview } from "./live/dispatch.ts";
import type { VoiceMode } from "./live/prompt.ts";

export const VIEW_TYPE_VOICE = "talk-to-vault-view";

export interface TranscriptEntry {
  speaker: "user" | "ai";
  text: string;
}

export interface VoiceViewState {
  status: string;
  mode: VoiceMode;
  transcripts: TranscriptEntry[];
  openTurnSpeaker: "user" | "ai" | null;
  sources: string[];
  proposal: EditProposalPreview | null;
}

export function createInitialViewState(mode: VoiceMode): VoiceViewState {
  return {
    status: "Not connected",
    mode,
    transcripts: [],
    openTurnSpeaker: null,
    sources: [],
    proposal: null,
  };
}

export class VoiceView extends ItemView {
  private readonly state: VoiceViewState;
  private statusEl: HTMLElement | null = null;
  private modeEl: HTMLElement | null = null;
  private transcriptListEl: HTMLElement | null = null;
  private activeTranscriptTextEl: HTMLElement | null = null;
  private sourcesListEl: HTMLElement | null = null;
  private proposalEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, state: VoiceViewState) {
    super(leaf);
    this.state = state;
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
    this.modeEl = null;
    this.transcriptListEl = null;
    this.activeTranscriptTextEl = null;
    this.sourcesListEl = null;
    this.proposalEl = null;
  }

  renderAll(): void {
    const root = this.contentEl;
    root.empty();
    root.style.padding = "12px";
    root.style.display = "flex";
    root.style.flexDirection = "column";
    root.style.gap = "12px";

    const header = root.createEl("div");
    header.createEl("h4", { text: "Talk to Vault" });
    this.statusEl = header.createEl("div");
    this.modeEl = header.createEl("div");
    this.updateHeader();

    const sourcesSection = root.createEl("div");
    sourcesSection.createEl("h5", { text: "Sources" });
    this.sourcesListEl = sourcesSection.createEl("ul");
    this.renderSources();

    const proposalSection = root.createEl("div");
    proposalSection.createEl("h5", { text: "Edit proposal" });
    this.proposalEl = proposalSection.createEl("div");
    this.renderProposal();

    const transcriptSection = root.createEl("div");
    transcriptSection.createEl("h5", { text: "Transcript" });
    this.transcriptListEl = transcriptSection.createEl("div");
    this.transcriptListEl.style.display = "flex";
    this.transcriptListEl.style.flexDirection = "column";
    this.transcriptListEl.style.gap = "6px";
    this.renderTranscripts();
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
    if (!proposal) {
      this.proposalEl.createEl("div", { text: "(no pending edit proposal)" });
      return;
    }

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

    this.proposalEl.createEl("div", { text: "New content:" });
    const newPre = this.proposalEl.createEl("pre", { text: proposal.newContent });
    newPre.style.whiteSpace = "pre-wrap";
    newPre.style.padding = "8px";
    newPre.style.border = "1px solid var(--background-modifier-border)";
    newPre.style.borderRadius = "4px";

    this.proposalEl.createEl("div", { text: "Old content:" });
    const oldPre = this.proposalEl.createEl("pre", { text: proposal.oldContent });
    oldPre.style.whiteSpace = "pre-wrap";
    oldPre.style.padding = "8px";
    oldPre.style.border = "1px solid var(--background-modifier-border)";
    oldPre.style.borderRadius = "4px";
    oldPre.style.opacity = "0.8";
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
      const row = this.createTranscriptRow(entry.speaker, entry.text);
      if (
        idx === this.state.transcripts.length - 1 &&
        this.state.openTurnSpeaker === entry.speaker
      ) {
        this.activeTranscriptTextEl = row.textEl;
      }
    });
  }

  private createTranscriptRow(
    speaker: "user" | "ai",
    text: string,
  ): { rowEl: HTMLElement; textEl: HTMLElement } {
    const container = this.transcriptListEl!;
    const rowEl = container.createEl("div");
    const label = speaker === "user" ? "You: " : "AI: ";
    rowEl.createEl("strong", { text: label });
    const textEl = rowEl.createEl("span", { text });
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
    if (
      this.state.openTurnSpeaker === speaker &&
      this.state.transcripts.length > 0
    ) {
      const last = this.state.transcripts[this.state.transcripts.length - 1];
      last.text += chunk;
      if (this.activeTranscriptTextEl) {
        this.activeTranscriptTextEl.setText(last.text);
      } else {
        this.renderTranscripts();
      }
      return;
    }

    if (this.state.transcripts.length === 0 && this.transcriptListEl) {
      this.transcriptListEl.empty();
    }

    this.state.transcripts.push({ speaker, text: chunk });
    this.state.openTurnSpeaker = speaker;
    if (this.transcriptListEl) {
      const row = this.createTranscriptRow(speaker, chunk);
      this.activeTranscriptTextEl = row.textEl;
    }
  }

  breakTranscriptTurn(): void {
    this.state.openTurnSpeaker = null;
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

  resetForNewSession(mode: VoiceMode): void {
    this.state.status = "Connecting...";
    this.state.mode = mode;
    this.state.transcripts = [];
    this.state.openTurnSpeaker = null;
    this.state.sources = [];
    this.state.proposal = null;
    this.renderAll();
  }
}
