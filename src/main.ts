import {
  AbstractInputSuggest,
  App,
  FuzzySuggestModal,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  SecretComponent,
  Setting,
  TFile,
  TFolder,
  getAllTags,
  getLanguage,
  moment,
  parseFrontMatterAliases,
  requireApiVersion,
} from "obsidian";
import type {
  SettingDefinitionGroup,
  SettingDefinitionItem,
  SettingDefinitionPage,
  SettingDefinitionRender,
} from "obsidian";
import { ToolDispatcher, modeInstruction } from "./live/dispatch.ts";
import type { EditProposalPreview, Host } from "./live/dispatch.ts";
import {
  DEFAULT_FRONTMATTER_TEMPLATE,
  buildConversationNote,
  conversationFileName,
} from "./export.ts";
import type { BodyStyle } from "./export.ts";
import { QuickCapture } from "./live/capture.ts";
import { testConnection } from "./live/errors.ts";
import { LiveSession } from "./live/gemini-live.ts";
import type { VoiceMode } from "./live/prompt.ts";
import {
  DEFAULT_ROLE_EMOJI,
  MAX_PAUSE_SECONDS,
  TEMPLATE_ROLES,
  VAULT_ROLE_EMOJI,
  VAULT_ROLE_ID,
  findRole,
  normalizePauseSeconds,
  roleDisplayEmoji,
  sanitizeRoles,
} from "./roles.ts";
import type { Role } from "./roles.ts";
import { guessNotePaths, listBackups, restoreBackup } from "./tools/backups.ts";
import type { BackupEntry } from "./tools/backups.ts";
import { DailyNoteWriter } from "./tools/daily.ts";
import type { DailyEntry, UndoThoughtResult } from "./tools/daily.ts";
import { EditSession } from "./tools/edit.ts";
import { isExcluded, normalizePath } from "./tools/vault.ts";
import type { NoteMetadata, VaultIO } from "./tools/vault.ts";
import {
  VIEW_TYPE_VOICE,
  VoiceView,
  createInitialViewState,
  renderDiff,
} from "./view.ts";
import type { VoiceViewActions, VoiceViewState } from "./view.ts";

interface ObsidianVoiceSettings {
  // ID of the secret in app.secretStorage, not the key itself.
  apiKeySecret: string;
  model: string;
  excludedFolders: string[];
  roles: Role[];
  selectedRoleId: string;
  bodyStyle: BodyStyle;
  frontmatterTemplate: string;
}

const DEFAULT_SETTINGS: ObsidianVoiceSettings = {
  apiKeySecret: "",
  model: "gemini-live-1",
  excludedFolders: [],
  roles: [],
  selectedRoleId: VAULT_ROLE_ID,
  bodyStyle: "callout",
  frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
};

class ObsidianVaultIO implements VaultIO {
  private readonly app: App;

  constructor(app: App) {
    this.app = app;
  }

  async listMarkdown(): Promise<{ path: string; mtime: number }[]> {
    return this.app.vault.getMarkdownFiles().map((file) => ({
      path: file.path,
      mtime: file.stat.mtime,
    }));
  }

  async read(path: string): Promise<string> {
    const norm = normalizePath(path);
    const abstract = this.app.vault.getAbstractFileByPath(norm);
    if (abstract instanceof TFile) {
      return await this.app.vault.read(abstract);
    }
    return await this.app.vault.adapter.read(norm);
  }

  async cachedRead(path: string): Promise<string> {
    const abstract = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (abstract instanceof TFile) {
      return await this.app.vault.cachedRead(abstract);
    }
    return await this.read(path);
  }

  metadata(path: string): NoteMetadata | null {
    const abstract = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(abstract instanceof TFile)) return null;
    const cache = this.app.metadataCache.getFileCache(abstract);
    if (!cache) return null; // not indexed yet: the caller parses the file instead
    return {
      aliases: parseFrontMatterAliases(cache.frontmatter) ?? [],
      headings: (cache.headings ?? []).map((h) => h.heading),
      tags: getAllTags(cache) ?? [],
    };
  }

  async write(path: string, data: string): Promise<void> {
    const norm = normalizePath(path);
    const abstract = this.app.vault.getAbstractFileByPath(norm);
    if (abstract instanceof TFile) {
      await this.app.vault.modify(abstract, data);
      return;
    }
    await this.ensureParentDir(norm);
    await this.app.vault.adapter.write(norm, data);
  }

  async create(path: string, data: string): Promise<void> {
    const norm = normalizePath(path);
    await this.ensureParentFolder(norm);
    await this.app.vault.create(norm, data);
  }

  async process(path: string, change: (data: string) => string): Promise<void> {
    const norm = normalizePath(path);
    const abstract = this.app.vault.getAbstractFileByPath(norm);
    if (!(abstract instanceof TFile)) {
      throw new Error(`Note not found: ${norm}`);
    }
    await this.app.vault.process(abstract, change);
  }

  async rename(from: string, to: string): Promise<{ awaitingUser?: boolean }> {
    const normFrom = normalizePath(from);
    const normTo = normalizePath(to);
    const abstract = this.app.vault.getAbstractFileByPath(normFrom);
    if (!(abstract instanceof TFile)) {
      throw new Error(`Note not found: ${normFrom}`);
    }
    const renamePromise = this.app.fileManager.renameFile(abstract, normTo);
    let timer: number | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = window.setTimeout(() => resolve("timeout"), 1500);
    });
    try {
      const winner = await Promise.race([
        renamePromise.then(() => "done" as const),
        timeoutPromise,
      ]);
      if (winner === "timeout" && abstract.path === normTo) {
        void renamePromise.catch((err) => {
          console.error("[talk-to-vault] renameFile failed:", err);
        });
        return { awaitingUser: true };
      }
      if (winner === "timeout") {
        await renamePromise;
      }
      return {};
    } finally {
      window.clearTimeout(timer);
    }
  }

  async resolveFolderCase(path: string): Promise<string> {
    const norm = normalizePath(path);
    const parts = norm.split("/");
    if (parts.length <= 1) return norm;
    const filename = parts.pop()!;
    const resolved: string[] = [];
    let folder: TFolder | null = this.app.vault.getRoot();
    for (const seg of parts) {
      if (!folder) {
        resolved.push(seg);
        continue;
      }
      const segFolded = seg.normalize("NFC").toLowerCase();
      const folders: TFolder[] = folder.children.filter((c): c is TFolder => c instanceof TFolder);
      const match: TFolder | undefined =
        folders.find((c) => c.name === seg) ??
        folders.find((c) => c.name.normalize("NFC").toLowerCase() === segFolded);
      if (match) {
        resolved.push(match.name);
        folder = match;
      } else {
        resolved.push(seg);
        folder = null;
      }
    }
    resolved.push(filename);
    return resolved.join("/");
  }

  async trash(path: string): Promise<void> {
    const norm = normalizePath(path);
    const abstract = this.app.vault.getAbstractFileByPath(norm);
    if (!(abstract instanceof TFile)) {
      throw new Error(`Note not found: ${norm}`);
    }
    await this.app.fileManager.trashFile(abstract);
  }

  async exists(path: string): Promise<boolean> {
    return await this.app.vault.adapter.exists(normalizePath(path));
  }

  async listDir(dir: string): Promise<string[]> {
    const norm = normalizePath(dir);
    if (!(await this.app.vault.adapter.exists(norm))) {
      return [];
    }
    const listed = await this.app.vault.adapter.list(norm);
    return listed.files;
  }

  async remove(path: string): Promise<void> {
    const norm = normalizePath(path);
    if (await this.app.vault.adapter.exists(norm)) {
      await this.app.vault.adapter.remove(norm);
    }
  }

  private async ensureParentFolder(normFilePath: string): Promise<void> {
    const parts = normFilePath.split("/");
    parts.pop();
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(prefix) && !(await this.app.vault.adapter.exists(prefix))) {
        await this.app.vault.createFolder(prefix);
      }
    }
  }

  private async ensureParentDir(normFilePath: string): Promise<void> {
    const parts = normFilePath.split("/");
    parts.pop();
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (!(await this.app.vault.adapter.exists(prefix))) {
        await this.app.vault.adapter.mkdir(prefix);
      }
    }
  }
}

function formatBackupTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

class BackupSuggestModal extends FuzzySuggestModal<BackupEntry> {
  private readonly backups: BackupEntry[];
  private readonly onPick: (entry: BackupEntry) => void;

  constructor(
    app: App,
    backups: BackupEntry[],
    onPick: (entry: BackupEntry) => void,
  ) {
    super(app);
    this.backups = backups;
    this.onPick = onPick;
    this.setPlaceholder("Pick a backup to restore (newest first)");
  }

  getItems(): BackupEntry[] {
    return this.backups;
  }

  getItemText(entry: BackupEntry): string {
    const where = entry.notePath ?? `${entry.name} (note path not recorded)`;
    return `${where} · ${formatBackupTime(entry.createdAt)}`;
  }

  onChooseItem(entry: BackupEntry): void {
    this.onPick(entry);
  }
}

class FolderInputSuggest extends AbstractInputSuggest<string> {
  private readonly onPick: (path: string) => void;

  constructor(app: App, inputEl: HTMLInputElement, onPick: (path: string) => void) {
    super(app, inputEl);
    this.onPick = onPick;
  }

  protected getSuggestions(query: string): string[] {
    const q = query.toLowerCase();
    return this.app.vault.getAllFolders(false).map((f) => f.path)
      .filter((p) => p.toLowerCase().includes(q))
      .sort((a, b) => a.localeCompare(b));
  }

  renderSuggestion(path: string, el: HTMLElement): void {
    el.setText(path);
  }

  selectSuggestion(path: string): void {
    this.onPick(path);
    this.setValue("");
    this.close();
  }
}

class NotePathSuggestModal extends FuzzySuggestModal<string> {
  private readonly paths: string[];
  private readonly onPick: (path: string) => void;

  constructor(
    app: App,
    paths: string[],
    onPick: (path: string) => void,
  ) {
    super(app);
    this.paths = paths;
    this.onPick = onPick;
    this.setPlaceholder("Several notes match this backup. Pick the one to restore.");
  }

  getItems(): string[] {
    return this.paths;
  }

  getItemText(path: string): string {
    return path;
  }

  onChooseItem(path: string): void {
    this.onPick(path);
  }
}

class RestoreConfirmModal extends Modal {
  private readonly notePath: string;
  private readonly backupTime: number;
  private readonly currentContent: string | null;
  private readonly backupContent: string;
  private readonly onConfirm: () => void;

  constructor(
    app: App,
    notePath: string,
    backupTime: number,
    currentContent: string | null,
    backupContent: string,
    onConfirm: () => void,
  ) {
    super(app);
    this.notePath = notePath;
    this.backupTime = backupTime;
    this.currentContent = currentContent;
    this.backupContent = backupContent;
    this.onConfirm = onConfirm;
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText("Restore from backup?");
    contentEl.createEl("p", {
      text:
        this.currentContent === null
          ? `${this.notePath} no longer exists. Restoring creates it again with the version from ${formatBackupTime(this.backupTime)}.`
          : `This replaces ${this.notePath} with the version from ${formatBackupTime(this.backupTime)}. The current content is backed up first, so you can restore it again from this command.`,
    });
    const diffBox = contentEl.createDiv({ cls: "ttv-restore-diff" });
    renderDiff(diffBox, this.currentContent ?? "", this.backupContent);
    const buttons = contentEl.createDiv({ cls: "ttv-restore-actions" });
    buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    buttons
      .createEl("button", { text: "Restore", cls: "mod-cta" })
      .addEventListener("click", () => {
        this.close();
        this.onConfirm();
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

const API_KEY_SECRET_ID = "talk-to-vault-gemini-api-key";

type LocalRenderItem = Omit<SettingDefinitionRender, "render"> & {
  render: (setting: Setting) => void | (() => void);
};
type LocalGroupItem = LocalRenderItem | LocalPageItem;
type LocalGroup = Omit<SettingDefinitionGroup, "items"> & {
  items?: LocalGroupItem[];
};
type LocalPageItem = Omit<SettingDefinitionPage, "items"> & {
  items?: LocalSettingItem[];
};
type LocalSettingItem = LocalRenderItem | LocalGroup | LocalPageItem;

// Obsidian 1.13+ renders getSettingDefinitions() itself, so styling hooks go on each row.
function tagRows<T extends LocalSettingItem>(items: readonly T[]): T[] {
  return items.map((item) => {
    if ("type" in item) return { ...item, items: item.items && tagRows(item.items) };
    const render = item.render;
    return {
      ...item,
      render: (setting: Setting) => {
        setting.settingEl.addClass("ttv-setting");
        return render(setting);
      },
    };
  }) as T[];
}

class ObsidianVoiceSettingTab extends PluginSettingTab {
  private readonly plugin: ObsidianVoicePlugin;
  private excludedEl: HTMLTextAreaElement | null = null;
  private pastedKey = ""; // unsaved key input; survives re-renders
  private excludedDirty = false;
  private pauseInputs = new Map<string, { inputEl: HTMLInputElement; dirty: boolean }>();
  private keySetting: Setting | null = null;
  private keyInput: HTMLInputElement | null = null;
  private testSetting: Setting | null = null;

  constructor(app: App, plugin: ObsidianVoicePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return tagRows(this.buildSettingDefinitions());
  }

  display(): void {
    this.renderLegacy();
  }

  private rerender(): void {
    void this.commitExcludedFolders(); // a re-render must not drop unsaved exclusions
    void this.commitPendingPauseSeconds();
    if (requireApiVersion("1.13.0")) {
      this.update();
    } else {
      this.renderLegacy();
    }
  }

  private renderLegacy(): void {
    const { containerEl } = this;
    void this.commitExcludedFolders(); // a re-render must not drop unsaved exclusions
    void this.commitPendingPauseSeconds();
    containerEl.empty();
    this.excludedEl = null;
    this.excludedDirty = false;
    this.pauseInputs.clear();
    this.keySetting = null;
    this.keyInput = null;
    this.testSetting = null;

    this.renderLegacyItems(containerEl, tagRows(this.buildSettingDefinitions()));
  }

  private renderLegacyItems(parent: HTMLElement, items: readonly LocalSettingItem[]): void {
    for (const item of items) {
      if ("type" in item) {
        if (item.type === "page") {
          const details = parent.createEl("details", { cls: "ttv-advanced" });
          details.createEl("summary", { text: item.name });
          if (item.items) {
            this.renderLegacyItems(details, item.items);
          }
          continue;
        }
        const container = item.cls ? parent.createDiv({ cls: item.cls }) : parent;
        if (item.heading) {
          new Setting(container).setName(item.heading).setHeading();
        }
        if (item.items) {
          this.renderLegacyItems(container, item.items);
        }
        continue;
      }
      const setting = new Setting(parent);
      if (item.name) setting.setName(item.name);
      if (item.desc !== undefined) setting.setDesc(item.desc);
      item.render(setting);
    }
  }

  private async runConnectionTest(): Promise<void> {
    const pasted = this.pastedKey;
    const apiKey = pasted || this.plugin.getApiKey();
    if (!apiKey) {
      this.testSetting?.setDesc("Paste your key above first, then click Save and test.");
      return;
    }
    this.testSetting?.setDesc("Testing...");
    const result = await testConnection({ apiKey, model: this.plugin.settings.model });
    // A failing key must not replace a working one; with no key yet, save anyway (may be offline).
    if (pasted && (result.ok || !this.plugin.getApiKey())) {
      this.app.secretStorage.setSecret(API_KEY_SECRET_ID, pasted);
      this.plugin.settings.apiKeySecret = API_KEY_SECRET_ID;
      await this.plugin.saveSettings();
      this.pastedKey = "";
      if (this.keyInput) this.keyInput.value = "";
      this.keySetting?.setDesc("A key is saved. To replace it, paste a new one.");
    }
    this.testSetting?.setDesc(
      result.ok
        ? "Connected. You are ready to talk."
        : pasted && this.pastedKey
          ? `${result.message} The new key was not saved.`
          : result.message,
    );
  }

  private buildSettingDefinitions(): LocalSettingItem[] {
    const hasKey = this.plugin.getApiKey() !== "";

    return [
      {
        name: "New to API keys? Get one in 2 minutes",
        render: (setting) => {
          setting.settingEl.empty();
          setting.settingEl.removeClass("setting-item");
          const guide = setting.settingEl.createEl("details", { cls: "ttv-key-guide" });
          guide.open = this.plugin.getApiKey() === "";
          guide.createEl("summary", { text: "New to API keys? Get one in 2 minutes" });
          guide.createEl("p", {
            text: "An API key is like a password. It lets this plugin talk to Google's AI (Gemini) for you. All you need is a Google account.",
          });
          const steps = guide.createEl("ol");
          const first = steps.createEl("li", { text: "Open " });
          first.createEl("a", { text: "Google AI Studio", href: "https://aistudio.google.com/apikey" });
          first.appendText(" and sign in with your Google account.");
          steps.createEl("li", { text: "Accept the terms if Google asks. Google then creates your first key for you." });
          steps.createEl("li", { text: "Copy the key from the list. If the list is empty, click Create API key first." });
          steps.createEl("li", { text: "Come back here, paste the key below, and click Save and test." });
          steps.createEl("li", { text: "When you see Connected, you are done. Click the microphone icon on the left and start talking." });
          guide.createEl("p", {
            text: "Cost: Google has a free tier with usage limits. Privacy: on the free tier, Google may use what you say and the notes the assistant reads to improve its products. On the paid tier, it does not. Keep sensitive notes out with Excluded folders below.",
          });
        },
      },
      {
        name: "Gemini API key",
        desc: hasKey
          ? "A key is saved. To replace it, paste a new one."
          : "Paste your key here. It is kept in Obsidian's secret storage. Don't share it with anyone.",
        render: (setting) => {
          const liveHasKey = this.plugin.getApiKey() !== "";
          setting.setDesc(
            liveHasKey
              ? "A key is saved. To replace it, paste a new one."
              : "Paste your key here. It is kept in Obsidian's secret storage. Don't share it with anyone.",
          );
          this.keySetting = setting;
          let inputEl: HTMLInputElement | null = null;
          setting
            .addText((text) => {
              inputEl = text.inputEl;
              this.keyInput = text.inputEl;
              text.inputEl.type = "password";
              text
                .setPlaceholder(liveHasKey ? "••••••••" : "Paste your key")
                .setValue(this.pastedKey)
                .onChange((value) => {
                  this.pastedKey = value.trim();
                });
            })
            .addButton((button) =>
              button
                .setButtonText("Save and test")
                .setCta()
                .onClick(async () => {
                  button.setDisabled(true);
                  await this.runConnectionTest();
                  button.setDisabled(false);
                }),
            );
          return () => {
            if (this.keySetting === setting) this.keySetting = null;
            if (this.keyInput === inputEl) this.keyInput = null;
          };
        },
      },
      {
        name: "Connection",
        desc: "Checks that your key works. No audio is sent.",
        render: (setting) => {
          this.testSetting = setting;
          return () => {
            if (this.testSetting === setting) this.testSetting = null;
          };
        },
      },
      {
        type: "page",
        name: "Advanced",
        items: [
          {
            name: "Use an existing secret",
            desc: "Only if your Gemini API key is already in Obsidian's secret storage.",
            render: (setting) => {
              setting.addComponent((el) =>
                new SecretComponent(this.app, el)
                  .setValue(this.plugin.settings.apiKeySecret)
                  .onChange(async (value) => {
                    this.plugin.settings.apiKeySecret = value ?? "";
                    await this.plugin.saveSettings();
                  }),
              );
            },
          },
          {
            name: "Model",
            desc: "Gemini Live model name. Leave it as is unless you know you need another one.",
            render: (setting) => {
              setting.addText((text) =>
                text
                  .setPlaceholder("gemini-live-1")
                  .setValue(this.plugin.settings.model)
                  .onChange(async (value) => {
                    this.plugin.settings.model = value.trim() || "gemini-live-1";
                    await this.plugin.saveSettings();
                  }),
              );
            },
          },
        ],
      },
      {
        name: "Excluded folders",
        desc: "One folder path per line. Notes in these folders are never searched, read, or edited.",
        render: (setting) => {
          let areaEl: HTMLTextAreaElement | null = null;
          let suggest: FolderInputSuggest | null = null;
          setting.addTextArea((area) => {
            area
              .setPlaceholder("Private\nJournal/Secret")
              .setValue(this.plugin.settings.excludedFolders.join("\n"))
              .onChange(() => {
                this.excludedDirty = true;
              });
            areaEl = area.inputEl;
            this.excludedEl = area.inputEl;
            area.inputEl.addEventListener("change", () => {
              if (this.excludedEl !== area.inputEl) return;
              void this.commitExcludedFolders();
            });
          });
          setting.addText((text) => {
            text.setPlaceholder("Add folder…");
            suggest = new FolderInputSuggest(this.app, text.inputEl, (path) => {
              if (!areaEl || this.excludedEl !== areaEl) return;
              const lines = areaEl.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
              if (isExcluded(path, lines)) return; // already covered, matched like the real filter
              areaEl.value = [...lines, path].join("\n");
              this.excludedDirty = true;
              void this.commitExcludedFolders();
            });
          });
          return () => {
            suggest?.close();
            if (this.excludedEl === areaEl) {
              void this.commitExcludedFolders();
              this.excludedEl = null;
            }
          };
        },
      },
      {
        type: "group",
        heading: "Save conversation",
        items: [
          {
            name: "Body style",
            desc: "Format of notes made by Save conversation as note. The note goes to the folder set in Obsidian's Files and links → Default location for new notes.",
            render: (setting) => {
              setting.addDropdown((dropdown) =>
                dropdown
                  .addOption("callout", "Callout")
                  .addOption("plain", "Plain")
                  .setValue(this.plugin.settings.bodyStyle)
                  .onChange(async (value) => {
                    this.plugin.settings.bodyStyle = value === "plain" ? "plain" : "callout";
                    await this.plugin.saveSettings();
                  }),
              );
            },
          },
          {
            name: "Frontmatter template",
            desc: "Leave empty for no frontmatter. Variables: {{date}} {{time}} {{role}} {{mode}} {{sources}}",
            render: (setting) => {
              setting.addTextArea((area) => {
                area
                  .setPlaceholder("Empty = no frontmatter")
                  .setValue(this.plugin.settings.frontmatterTemplate)
                  .onChange(async (value) => {
                    this.plugin.settings.frontmatterTemplate = value;
                    await this.plugin.saveSettings();
                  });
                area.inputEl.rows = 4;
              });
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Roles",
        items: [
          ...TEMPLATE_ROLES.map((tmpl): LocalRenderItem => ({
            name: tmpl.name,
            desc: "Built-in template (read-only).",
            render: (setting) => {
              setting.addButton((button) =>
                button.setButtonText("Copy as new role").onClick(async () => {
                  this.plugin.settings.roles.push({
                    id: crypto.randomUUID(),
                    name: `${tmpl.name} (copy)`,
                    emoji: tmpl.emoji,
                    rules: tmpl.rules,
                    showSubtitles: tmpl.showSubtitles,
                    pauseSeconds: tmpl.pauseSeconds,
                  });
                  await this.plugin.onRolesChanged();
                  this.rerender();
                }),
              );
              // Re-renders reuse the row, and Setting.clear() only empties controlEl.
              setting.infoEl.querySelector(".ttv-template-details")?.remove();
              const details = setting.infoEl.createEl("details", { cls: "ttv-template-details" });
              details.createEl("summary", { text: "View template fields" });
              const info = details.createDiv({ cls: "ttv-template-info" });
              info.createDiv({ text: `Name: ${tmpl.name}` });
              info.createDiv({ text: `Icon: ${roleDisplayEmoji(tmpl.emoji)}` });
              info.createDiv({ text: `Show subtitles: ${tmpl.showSubtitles ? "On" : "Off"}` });
              info.createDiv({
                text: `Pause seconds: ${tmpl.pauseSeconds === null ? "Gemini default" : String(tmpl.pauseSeconds)}`,
              });
              info.createDiv({ text: "Rules:" });
              info.createEl("pre", { text: tmpl.rules, cls: "ttv-template-rules" });
            },
          })),
          {
            name: "Custom roles",
            desc: "Create or edit custom roles. Changes do not affect a running session.",
            render: (setting) => {
              setting.addButton((button) =>
                button.setButtonText("New role").onClick(async () => {
                  this.plugin.settings.roles.push({
                    id: crypto.randomUUID(),
                    name: "",
                    emoji: "",
                    rules: "",
                    showSubtitles: true,
                    pauseSeconds: null,
                  });
                  await this.plugin.onRolesChanged();
                  this.rerender();
                }),
              );
            },
          },
        ],
      },
      ...this.plugin.settings.roles.map((role): LocalGroup => ({
        type: "group",
        id: role.id,
        cls: "ttv-role-card",
        // Every role has the same row names, so search results would be indistinguishable.
        items: ([
          {
            name: "Name",
            render: (setting) => {
              setting.addText((text) =>
                text
                  .setPlaceholder("Untitled role")
                  .setValue(role.name)
                  .onChange(async (value) => {
                    role.name = value;
                    await this.plugin.onRolesChanged();
                  }),
              );
            },
          },
          {
            name: "Icon",
            desc: "An emoji shown in the panel.",
            render: (setting) => {
              setting.addText((text) =>
                text
                  .setPlaceholder(DEFAULT_ROLE_EMOJI)
                  .setValue(role.emoji)
                  .onChange(async (value) => {
                    role.emoji = value;
                    await this.plugin.onRolesChanged();
                  }),
              );
            },
          },
          {
            name: "Rules",
            render: (setting) => {
              setting.addTextArea((area) => {
                area
                  .setPlaceholder("Persona and conversation rules")
                  .setValue(role.rules)
                  .onChange(async (value) => {
                    role.rules = value;
                    await this.plugin.onRolesChanged();
                  });
                area.inputEl.rows = 5;
                area.inputEl.addClass("ttv-role-rules");
              });
            },
          },
          {
            name: "Show subtitles",
            render: (setting) => {
              setting.addToggle((toggle) =>
                toggle.setValue(role.showSubtitles).onChange(async (value) => {
                  role.showSubtitles = value;
                  await this.plugin.onRolesChanged();
                }),
              );
            },
          },
          {
            name: "Pause seconds",
            desc: `Silence before the AI responds (max ${MAX_PAUSE_SECONDS} seconds). Leave empty for Gemini default.`,
            render: (setting) => {
              let inputElRef: HTMLInputElement | null = null;
              setting.addText((text) => {
                text
                  .setPlaceholder("Gemini default")
                  .setValue(role.pauseSeconds === null ? "" : String(role.pauseSeconds))
                  .onChange(() => {
                    const entry = this.pauseInputs.get(role.id);
                    if (entry && entry.inputEl === text.inputEl) entry.dirty = true;
                  });
                inputElRef = text.inputEl;
                this.pauseInputs.set(role.id, { inputEl: text.inputEl, dirty: false });
                text.inputEl.addEventListener("change", () => {
                  if (this.pauseInputs.get(role.id)?.inputEl !== text.inputEl) return;
                  void this.commitPauseSeconds(role.id);
                });
              });
              return () => {
                const current = this.pauseInputs.get(role.id);
                if (current && current.inputEl === inputElRef) {
                  if (current.dirty) {
                    void this.commitPauseSeconds(role.id);
                  }
                  this.pauseInputs.delete(role.id);
                }
              };
            },
          },
          {
            name: "",
            searchable: false,
            render: (setting) => {
              setting.addButton((button) => {
                button.setButtonText("Delete");
                if (requireApiVersion("1.13.0")) {
                  button.setDestructive();
                } else {
                  button.buttonEl.addClass("mod-warning");
                }
                button.onClick(async () => {
                  this.plugin.settings.roles = this.plugin.settings.roles.filter((r) => r.id !== role.id);
                  if (this.plugin.settings.selectedRoleId === role.id) {
                    this.plugin.settings.selectedRoleId = VAULT_ROLE_ID;
                  }
                  await this.plugin.onRolesChanged();
                  this.rerender();
                });
              });
            },
          },
        ] as LocalRenderItem[]).map((item) => ({ ...item, searchable: false })),
      })),
    ];
  }

  hide(): void {
    void this.commitExcludedFolders();
    void this.commitPendingPauseSeconds();
    super.hide();
  }

  private applyPauseSecondsCommit(roleId: string): boolean {
    const entry = this.pauseInputs.get(roleId);
    if (!entry) return false;
    entry.dirty = false;
    const role = this.plugin.settings.roles.find((r) => r.id === roleId);
    if (!role) return false;

    const trimmed = entry.inputEl.value.trim();
    if (trimmed === "") {
      entry.inputEl.value = "";
      if (role.pauseSeconds === null) return false;
      role.pauseSeconds = null;
      return true;
    }

    const normalized = normalizePauseSeconds(Number(trimmed));
    if (normalized === null) {
      new Notice(
        `Pause seconds must be a positive number (max ${MAX_PAUSE_SECONDS}). Kept previous value.`,
      );
      entry.inputEl.value = role.pauseSeconds === null ? "" : String(role.pauseSeconds);
      return false;
    }

    entry.inputEl.value = String(normalized);
    if (role.pauseSeconds === normalized) return false;
    role.pauseSeconds = normalized;
    return true;
  }

  private async commitPauseSeconds(roleId: string): Promise<void> {
    if (this.applyPauseSecondsCommit(roleId)) {
      await this.plugin.onRolesChanged();
    }
  }

  private async commitPendingPauseSeconds(): Promise<void> {
    let changed = false;
    for (const [roleId, entry] of this.pauseInputs) {
      if (!entry.dirty) continue;
      if (this.applyPauseSecondsCommit(roleId)) {
        changed = true;
      }
    }
    if (changed) {
      await this.plugin.onRolesChanged();
    }
  }

  private async commitExcludedFolders(): Promise<void> {
    if (!this.excludedDirty || !this.excludedEl) return;
    this.excludedDirty = false;
    this.plugin.settings.excludedFolders = this.excludedEl.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    await this.plugin.saveSettings();
  }
}

const QUICK_THOUGHT_LABEL = "Add a quick thought to daily note";

export default class ObsidianVoicePlugin extends Plugin {
  settings: ObsidianVoiceSettings = { ...DEFAULT_SETTINGS };
  private io!: ObsidianVaultIO;
  private mode: VoiceMode = "A";
  private viewState: VoiceViewState = createInitialViewState("A");
  private session: LiveSession | null = null;
  private dispatcher: ToolDispatcher | null = null;
  private statusBarEl: HTMLElement | null = null;
  private ribbonEl: HTMLElement | null = null;
  private activityLabel: string | null = null;
  private lastOpenedNotePath: string | null = null;
  private lastSessionRole: { name: string; emoji: string } | null = null;
  private lastSessionMode: VoiceMode | null = null;
  private transcriptRevision = 0;
  private savingConversation = false;
  private wakeLock: WakeLockSentinel | null = null;
  private dailyNote!: DailyNoteWriter;
  private capture: QuickCapture | null = null;
  private captureStarting = false;
  private captureRibbonEl: HTMLElement | null = null;
  private returnedToForegroundAt = 0;
  /** The session that was running when the app was last hidden. */
  private backgroundedSession: LiveSession | null = null;

  private get backupDir(): string {
    const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return normalizePath(`${dir}/backups`);
  }

  async onload(): Promise<void> {
    await this.loadSettings();
    this.mode = Platform.isMobile ? "B" : "A";
    this.viewState = createInitialViewState(
      this.mode,
      this.settings.roles.map((r) => ({ ...r })),
      this.settings.selectedRoleId,
    );
    this.io = new ObsidianVaultIO(this.app);
    this.dailyNote = new DailyNoteWriter(
      this.io,
      this.app.vault.configDir,
      () => this.settings.excludedFolders,
      this.backupDir,
      (format) => moment.unix(Date.now() / 1000).format(format),
    );

    const pruneSession = new EditSession(
      this.io,
      this.settings.excludedFolders,
      this.backupDir,
    );
    void pruneSession.pruneBackups().catch((err) => {
      console.warn("[talk-to-vault] pruneBackups failed:", err);
    });

    this.registerView(
      VIEW_TYPE_VOICE,
      (leaf) => new VoiceView(leaf, this.viewState, this.viewActions),
    );

    this.ribbonEl = this.addRibbonIcon("mic", "Start voice session", () => {
      void this.toggleSession();
    });

    this.captureRibbonEl = this.addRibbonIcon("calendar-plus", QUICK_THOUGHT_LABEL, () => {
      void this.toggleQuickThought();
    });

    this.addCommand({
      id: "quick-thought",
      name: QUICK_THOUGHT_LABEL,
      callback: () => {
        void this.toggleQuickThought();
      },
    });

    this.addCommand({
      id: "undo-quick-thought",
      name: "Undo last quick thought",
      callback: () => {
        void this.undoQuickThought();
      },
    });

    this.addCommand({
      id: "toggle-voice-session",
      name: "Start or stop voice session",
      callback: () => {
        void this.toggleSession();
      },
    });

    this.addCommand({
      id: "toggle-pause-voice-session",
      name: "Pause or resume voice session",
      callback: () => {
        this.togglePause();
      },
    });

    this.addCommand({
      id: "restore-from-backup",
      name: "Restore a note from a backup",
      callback: () => {
        void this.openRestorePicker();
      },
    });

    this.addCommand({
      id: "save-conversation",
      name: "Save conversation as note",
      callback: () => {
        void this.saveConversation();
      },
    });

    this.statusBarEl = this.addStatusBarItem();
    this.updateStatusBar();

    this.registerEvent(
      this.app.workspace.on("file-open", (f) => {
        if (f) this.lastOpenedNotePath = f.path;
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (this.lastOpenedNotePath === oldPath) {
          this.lastOpenedNotePath = file.path;
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (this.lastOpenedNotePath === file.path) {
          this.lastOpenedNotePath = null;
        }
      }),
    );

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.hidden) {
        this.backgroundedSession = this.session;
        if (Platform.isMobile) {
          this.session?.onBackground();
          this.capture?.onBackground();
        }
        return;
      }
      this.returnedToForegroundAt = Date.now();
      if (Platform.isMobile) {
        this.session?.onForeground();
        void this.session?.checkAudio();
      }
      // The system drops the wake lock whenever the app is hidden.
      void this.syncWakeLock();
    });

    this.addSettingTab(new ObsidianVoiceSettingTab(this.app, this));
  }

  /** Keeps a phone's screen on while a session is running. */
  private async syncWakeLock(): Promise<void> {
    if (!Platform.isMobile || !("wakeLock" in navigator)) return;
    if (!this.needsScreenOn()) {
      void this.wakeLock?.release().catch(() => {});
      this.wakeLock = null;
      return;
    }
    if (document.hidden || (this.wakeLock && !this.wakeLock.released)) return;
    try {
      const lock = await navigator.wakeLock.request("screen");
      // While the request was pending, the session may have ended or another request may have won.
      if (!this.needsScreenOn() || (this.wakeLock && !this.wakeLock.released)) {
        void lock.release().catch(() => {});
        return;
      }
      this.wakeLock = lock;
    } catch (err) {
      console.warn("[talk-to-vault] wake lock request failed:", err);
    }
  }

  private needsScreenOn(): boolean {
    return (
      this.capture !== null || (this.viewState.sessionActive && !this.viewState.sessionPaused)
    );
  }

  onunload(): void {
    this.capture?.finishNow();
    this.stopSession("Plugin unloaded", false);
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<ObsidianVoiceSettings> | null;
    const roles = sanitizeRoles(loaded?.roles);
    const rawSelected =
      typeof loaded?.selectedRoleId === "string" ? loaded.selectedRoleId : VAULT_ROLE_ID;
    const selectedRoleId =
      rawSelected === VAULT_ROLE_ID || findRole(rawSelected, roles) !== null
        ? rawSelected
        : VAULT_ROLE_ID;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(loaded ?? {}),
      excludedFolders: Array.isArray(loaded?.excludedFolders)
        ? loaded.excludedFolders
        : [],
      roles,
      selectedRoleId,
      bodyStyle: loaded?.bodyStyle === "plain" ? "plain" : "callout",
      frontmatterTemplate:
        typeof loaded?.frontmatterTemplate === "string"
          ? loaded.frontmatterTemplate
          : DEFAULT_FRONTMATTER_TEMPLATE,
    };
    // Retired default model: move to the new default (a custom model is kept).
    if (this.settings.model === "gemini-4-live") {
      this.settings.model = DEFAULT_SETTINGS.model;
      await this.saveSettings();
    }
    // Move a plain-text key from earlier builds into secret storage.
    const legacy = (loaded as { apiKey?: string } | null)?.apiKey?.trim();
    delete (this.settings as { apiKey?: string }).apiKey;
    if (legacy) {
      this.app.secretStorage.setSecret(API_KEY_SECRET_ID, legacy);
      this.settings.apiKeySecret = API_KEY_SECRET_ID;
      await this.saveSettings();
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async onRolesChanged(): Promise<void> {
    await this.saveSettings();
    this.viewState.customRoles = this.settings.roles.map((r) => ({ ...r }));
    this.viewState.selectedRoleId = this.settings.selectedRoleId;
    for (const view of this.getOpenViews()) {
      view.refreshRoles();
    }
  }

  private getOpenViews(): VoiceView[] {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_VOICE);
    const views: VoiceView[] = [];
    for (const leaf of leaves) {
      if (leaf.view instanceof VoiceView) {
        views.push(leaf.view);
      }
    }
    return views;
  }

  private async ensureViewOpen(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_VOICE);
    if (existing.length > 0) {
      await this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const rightLeaf = this.app.workspace.getRightLeaf(false);
    if (rightLeaf) {
      await rightLeaf.setViewState({ type: VIEW_TYPE_VOICE, active: true });
      await this.app.workspace.revealLeaf(rightLeaf);
    }
  }

  private updateStatusBar(): void {
    const active = this.session !== null;
    if (this.ribbonEl) {
      // Colour the mic while a session runs, so it is clear the microphone is on; a pause turns it off.
      const micOn = active && !this.viewState.sessionPaused;
      this.ribbonEl.toggleClass("is-active", micOn);
      this.ribbonEl.toggleClass("ttv-ribbon-active", micOn);
      this.ribbonEl.setAttribute("aria-label", active ? "Stop voice session" : "Start voice session");
    }
    if (!this.statusBarEl) return;
    if (!active) {
      this.statusBarEl.setText("Talk to Vault: not connected");
      return;
    }
    const activity = this.activityLabel ? ` · ${this.activityLabel}` : "";
    this.statusBarEl.setText(`Talk to Vault: mode ${this.mode}${activity}`);
  }

  private setStatus(status: string): void {
    this.viewState.status = status;
    for (const view of this.getOpenViews()) {
      view.setStatus(status);
    }
  }

  private setMode(mode: VoiceMode): void {
    this.mode = mode;
    this.viewState.mode = mode;
    if (this.session) this.lastSessionMode = mode;
    for (const view of this.getOpenViews()) {
      view.setMode(mode);
    }
    this.updateStatusBar();
  }

  private appendTranscript(speaker: "user" | "ai", text: string): void {
    // Empty/whitespace chunks don't change the saved note (export skips them).
    if (text.trim()) {
      this.transcriptRevision++;
      this.viewState.transcriptSaved = false;
    }
    const views = this.getOpenViews();
    if (views.length > 0) {
      views[0].appendTranscript(speaker, text);
      for (let i = 1; i < views.length; i++) {
        views[i].renderAll();
      }
      return;
    }
    if (
      this.viewState.openTurnSpeaker === speaker &&
      this.viewState.transcripts.length > 0
    ) {
      this.viewState.transcripts[this.viewState.transcripts.length - 1].text +=
        text;
    } else {
      this.viewState.transcripts.push({
        speaker,
        text,
        ...(speaker === "ai" && this.viewState.aiTurnRevealed ? { revealed: true } : {}),
      });
      this.viewState.openTurnSpeaker = speaker;
    }
  }

  private breakTranscriptTurn(): void {
    this.viewState.openTurnSpeaker = null;
    this.viewState.aiTurnRevealed = false;
    for (const view of this.getOpenViews()) {
      view.breakTranscriptTurn();
    }
  }

  private showSources(paths: string[]): void {
    this.viewState.sources = [...paths];
    for (const view of this.getOpenViews()) {
      view.setSources(paths);
    }
  }

  private showProposal(proposal: EditProposalPreview | null): void {
    this.viewState.proposal = proposal;
    for (const view of this.getOpenViews()) {
      view.setProposal(proposal);
    }
  }

  private readonly viewActions: VoiceViewActions = {
    confirmEdit: (proposalId) => void this.confirmEditFromPanel(proposalId),
    cancelEdit: (proposalId) => this.cancelEditFromPanel(proposalId),
    toggleMode: () => this.toggleModeFromPanel(),
    selectRole: (roleId) => void this.selectRoleFromPanel(roleId),
    manageRoles: () => this.openSettings(),
    toggleQuickThought: () => void this.toggleQuickThought(),
    toggleSession: () => void this.toggleSession(),
    togglePause: () => this.togglePause(),
    saveConversation: () => void this.saveConversation(),
  };

  private setSessionActive(active: boolean): void {
    this.viewState.sessionActive = active;
    void this.syncWakeLock();
    if (!active) {
      this.viewState.sessionRole = null;
      this.viewState.sessionPaused = false;
    }
    for (const view of this.getOpenViews()) {
      view.setSessionActive(active);
    }
  }

  private setSessionPaused(paused: boolean): void {
    this.viewState.sessionPaused = paused;
    void this.syncWakeLock();
    for (const view of this.getOpenViews()) {
      view.setSessionPaused(paused);
    }
  }

  private async selectRoleFromPanel(roleId: string): Promise<void> {
    if (this.session) {
      for (const view of this.getOpenViews()) {
        view.refreshRoles();
      }
      return;
    }
    const validId =
      roleId === VAULT_ROLE_ID || findRole(roleId, this.settings.roles) !== null
        ? roleId
        : VAULT_ROLE_ID;
    this.settings.selectedRoleId = validId;
    this.viewState.selectedRoleId = validId;
    for (const view of this.getOpenViews()) {
      view.refreshRoles();
    }
    await this.saveSettings();
  }

  private async confirmEditFromPanel(proposalId: string): Promise<void> {
    const dispatcher = this.dispatcher;
    const session = this.session;
    if (!dispatcher || !session) {
      new Notice("The voice session has ended, so this change can no longer be applied.");
      this.showProposal(null);
      return;
    }
    const result = (await dispatcher.confirmFromPanel(proposalId)) as {
      ok?: boolean;
      error?: string;
      path?: string;
      newPath?: string;
      notice?: string;
    };
    if (result.ok) {
      const target = result.newPath
        ? `${result.path ?? "the note"} → ${result.newPath}`
        : (result.path ?? "the note");
      const noticeSuffix = result.notice ? ` ${result.notice}` : "";
      new Notice(`Applied changes for ${target}.${noticeSuffix}`);
      session.sendSystemText(
        `(System message: the user pressed Confirm in the panel and the change for ${target} was applied. Tell them briefly that it is done. Do not call apply_edit for it.${noticeSuffix})`,
      );
      return;
    }
    if (result.error === "proposal_already_used") {
      return;
    }
    const reason = result.error ?? "unknown";
    new Notice(`The change was not applied (${reason}).`);
    session.sendSystemText(
      `(System message: the user pressed Confirm in the panel, but applying failed with "${reason}" and the proposal was withdrawn. Tell them briefly.)`,
    );
  }

  private cancelEditFromPanel(proposalId: string): void {
    const cancelled = this.dispatcher?.cancelFromPanel(proposalId) ?? false;
    if (!cancelled) {
      this.showProposal(null);
      return;
    }
    this.session?.sendSystemText(
      "(System message: the user pressed Cancel in the panel. The proposal is withdrawn and was not applied. Acknowledge briefly and do not apply it.)",
    );
  }

  private toggleModeFromPanel(): void {
    const mode: VoiceMode = this.mode === "A" ? "B" : "A";
    this.setMode(mode);
    this.session?.sendSystemText(`(System message: the user switched modes in the panel. ${modeInstruction(mode)})`);
  }

  private async openRestorePicker(): Promise<void> {
    const backups = await listBackups(this.io, this.backupDir);
    if (backups.length === 0) {
      new Notice("There are no backups yet. A backup is made each time an AI edit is saved, and kept for 7 days.");
      return;
    }
    new BackupSuggestModal(this.app, backups, (entry) => {
      void this.pickRestoreTarget(entry);
    }).open();
  }

  private async pickRestoreTarget(entry: BackupEntry): Promise<void> {
    const candidates = await guessNotePaths(this.io, entry);
    if (candidates.length === 1) {
      await this.confirmRestore(entry, candidates[0]);
    } else if (candidates.length === 0) {
      new Notice(`No note named "${entry.name}" was found, so this backup can't be matched to a note.`);
    } else {
      new NotePathSuggestModal(this.app, candidates, (path) => {
        void this.confirmRestore(entry, path);
      }).open();
    }
  }

  private async confirmRestore(entry: BackupEntry, notePath: string): Promise<void> {
    if (!(await this.io.exists(entry.backupPath))) {
      new Notice("This backup file is gone.");
      return;
    }
    const backupContent = await this.io.read(entry.backupPath);
    const currentContent = (await this.io.exists(notePath)) ? await this.io.read(notePath) : null;
    if (currentContent === backupContent) {
      new Notice(`${notePath} already matches this backup.`);
      return;
    }
    new RestoreConfirmModal(this.app, notePath, entry.createdAt, currentContent, backupContent, () => {
      void (async () => {
        const result = await restoreBackup(this.io, this.backupDir, entry, notePath);
        if ("ok" in result) {
          new Notice(`Restored ${result.path}.`);
        } else {
          new Notice("This backup file is gone.");
        }
      })();
    }).open();
  }

  private async toggleSession(): Promise<void> {
    if (this.session) {
      this.stopSession("Session stopped", false);
      return;
    }
    if (this.capture || this.captureStarting) {
      new Notice("Finish the quick thought first.");
      return;
    }
    await this.startSession();
  }

  private togglePause(): void {
    const session = this.session;
    if (!session) return;
    if (session.isPaused()) {
      session.resume();
    } else if (session.canPause()) {
      session.pause();
    } else {
      new Notice("Can't pause yet. Wait until the conversation is connected.");
    }
    this.setSessionPaused(session.isPaused());
    this.updateStatusBar();
  }

  getApiKey(): string {
    const id = this.settings.apiKeySecret;
    return (id && this.app.secretStorage.getSecret(id))?.trim() ?? "";
  }

  openSettings(): void {
    // app.setting is not in the public typings, but it is how plugins open their own settings tab.
    const setting = (this.app as unknown as {
      setting?: { open(): void; openTabById(id: string): void };
    }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  /** The saved key, or null after telling the user how to add one. */
  private requireApiKey(): string | null {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      const fragment = createFragment((f) => {
        f.createDiv({ text: "Talk to Vault needs a Gemini API key before you can start." });
        const button = f.createEl("button", { text: "Open settings" });
        button.addEventListener("click", () => this.openSettings());
      });
      new Notice(fragment, 10_000);
      return null;
    }
    return apiKey;
  }

  private async toggleQuickThought(): Promise<void> {
    if (this.capture) {
      void this.capture.finish();
      return;
    }
    if (this.captureStarting) return;
    if (this.session) {
      new Notice("Stop the voice session before you add a quick thought.");
      return;
    }
    const apiKey = this.requireApiKey();
    if (!apiKey) return;

    this.captureStarting = true;
    try {
      const target = await this.dailyNote.target();
      if ("error" in target) {
        new Notice("Today's daily note is in an excluded folder, so quick thoughts can't be added to it.");
        return;
      }
    } catch (err) {
      new Notice(`Could not find today's daily note. ${err instanceof Error ? err.message : String(err)}`);
      return;
    } finally {
      this.captureStarting = false;
    }
    await this.startQuickThought(apiKey);
  }

  private async startQuickThought(apiKey: string): Promise<void> {
    let shown = false; // the user already saw what became of their words
    let status = new Notice("", 0);
    // Tapping a notice closes it, so the whole notice is the "done" button. A new one shows the saving.
    status.containerEl.addEventListener("click", () => {
      if (this.capture !== capture) return;
      status = new Notice("Quick thought: Saving...", 0);
      void capture.finish();
    });

    const capture = new QuickCapture({
      apiKey,
      model: this.settings.model,
      note: this.dailyNote,
      languages: [getLanguage(), ...navigator.languages],
      events: {
        onAdded: (entry) => {
          shown = true;
          this.showAddedThought(entry);
        },
        onUndone: (entry) => {
          shown = true;
          new Notice(`Removed: ${entry.line}`);
        },
        onNotSaved: (text, reason) => {
          shown = true;
          console.warn("[talk-to-vault] quick thought not saved:", reason);
          // Stays until tapped: this is the only copy of what they said.
          new Notice(
            `Not saved: ${reason === "excluded" ? "today's daily note is in an excluded folder" : reason}\n\n${text}`,
            0,
          );
        },
      },
      onStatus: (text) => {
        const hint = text === "Saving..." ? "" : "\nTap here when you are done.";
        status.setMessage(`Quick thought: ${text}${hint}`);
      },
      onEnded: (problem) => {
        this.capture = null;
        status.hide();
        this.updateCaptureButtons();
        void this.syncWakeLock();
        if (problem) new Notice(problem);
        else if (!shown) new Notice("Nothing was saved: no words were heard.");
      },
    });

    this.capture = capture;
    this.updateCaptureButtons();
    void this.syncWakeLock();
    await capture.start();
  }

  private updateCaptureButtons(): void {
    const active = this.capture !== null;
    this.captureRibbonEl?.toggleClass("is-active", active);
    this.captureRibbonEl?.toggleClass("ttv-ribbon-active", active);
    this.captureRibbonEl?.setAttribute("aria-label", active ? "Finish quick thought" : QUICK_THOUGHT_LABEL);
    this.viewState.captureActive = active;
    for (const view of this.getOpenViews()) {
      view.setCaptureActive(active);
    }
  }

  private showAddedThought(entry: DailyEntry): void {
    const fragment = createFragment((f) => {
      f.createDiv({ text: `Added to ${entry.path}` });
      f.createDiv({ text: entry.line });
      const button = f.createEl("button", { text: "Undo" });
      button.addEventListener("click", () => void this.undoQuickThought(entry));
    });
    new Notice(fragment, 10_000);
  }

  private async undoQuickThought(entry?: DailyEntry): Promise<void> {
    let result: UndoThoughtResult;
    try {
      result = await this.dailyNote.undo(entry);
    } catch (err) {
      new Notice(`Could not undo: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if ("ok" in result) {
      new Notice(`Removed: ${result.entry.line}`);
      return;
    }
    const why = {
      nothing_to_undo:
        "There is no quick thought to undo. Obsidian only remembers the ones added since it was opened.",
      excluded: "That daily note is in an excluded folder now, so it was not changed.",
      file_not_found: "That daily note no longer exists.",
      content_changed: "That line was changed after it was added, so it was left as it is.",
    };
    new Notice(why[result.error]);
  }

  private async startSession(): Promise<void> {
    const apiKey = this.requireApiKey();
    if (!apiKey) return;

    const matchedRole = findRole(this.settings.selectedRoleId, this.settings.roles);
    const sessionRole: Role | null = matchedRole ? { ...matchedRole } : null;
    const hideAiSubtitles = sessionRole ? !sessionRole.showSubtitles : false;

    this.viewState.status = "Connecting...";
    this.viewState.mode = this.mode;
    this.viewState.sessionActive = true;
    this.viewState.sessionPaused = false;
    this.viewState.sessionRole = sessionRole
      ? {
          id: sessionRole.id,
          name: sessionRole.name.trim() || "Untitled role",
          emoji: roleDisplayEmoji(sessionRole.emoji),
        }
      : { id: VAULT_ROLE_ID, name: "Vault assistant", emoji: VAULT_ROLE_EMOJI };
    this.lastSessionRole = {
      name: this.viewState.sessionRole.name,
      emoji: this.viewState.sessionRole.emoji,
    };
    this.lastSessionMode = this.mode;
    this.transcriptRevision++;
    this.viewState.hideAiSubtitles = hideAiSubtitles;
    this.viewState.aiTurnRevealed = false;
    this.viewState.transcripts = [];
    this.viewState.transcriptSaved = false;
    this.viewState.openTurnSpeaker = null;
    this.viewState.sources = [];
    this.viewState.proposal = null;

    const host: Host = {
      openNote: async (notePath: string) => {
        const file = this.app.vault.getAbstractFileByPath(normalizePath(notePath));
        if (!(file instanceof TFile)) {
          throw new Error(`Note not found: ${notePath}`);
        }
        const ws = this.app.workspace;
        const leaf = ws.getMostRecentLeaf(ws.rootSplit) ?? ws.getLeaf("tab");
        await leaf.openFile(file);
        this.lastOpenedNotePath = file.path;
      },
      currentNotePath: () =>
        this.lastOpenedNotePath ?? this.app.workspace.getActiveFile()?.path ?? null,
      setMode: (mode: VoiceMode) => this.setMode(mode),
      getMode: () => this.mode,
      showSources: (paths: string[]) => this.showSources(paths),
      showProposal: (proposal: EditProposalPreview | null) => this.showProposal(proposal),
      endConversation: () => {
        this.stopSession("Session ended", false);
      },
    };

    const dispatcher = new ToolDispatcher(
      this.io,
      // A getter, so a folder added in settings during a session is excluded right away.
      () => this.settings.excludedFolders,
      this.backupDir,
      host,
    );

    this.dispatcher = dispatcher;
    let sessionRef: LiveSession | null = null;
    const session = new LiveSession({
      apiKey,
      model: this.settings.model,
      initialMode: this.mode,
      getMode: () => this.mode,
      role: sessionRole,
      dispatcher,
      shouldDeferReconnect: () => Platform.isMobile && document.hidden,
      onStatus: (status) => {
        if (this.session !== sessionRef) return;
        this.activityLabel = null;
        this.setStatus(status);
        this.updateStatusBar();
      },
      onActivity: (_kind, label) => {
        if (this.session !== sessionRef) return;
        this.activityLabel = label;
        this.setStatus(label);
        this.updateStatusBar();
      },
      onTranscript: (speaker, text) => {
        if (this.session !== sessionRef) return;
        this.appendTranscript(speaker, text);
      },
      onTurnComplete: () => {
        if (this.session !== sessionRef) return;
        this.breakTranscriptTurn();
      },
      onInterrupted: () => {
        if (this.session !== sessionRef) return;
        this.breakTranscriptTurn();
      },
      onEnded: (reason, connectionLost) => {
        if (this.session !== sessionRef) return;
        if (
          connectionLost &&
          Platform.isMobile &&
          this.backgroundedSession === sessionRef &&
          (document.hidden || Date.now() - this.returnedToForegroundAt < 15_000)
        ) {
          reason = `Disconnected while Obsidian was in the background. Tap Start to talk again. (${reason})`;
        }
        this.session = null;
        this.dispatcher = null;
        this.setSessionActive(false);
        this.setStatus(reason);
        this.updateStatusBar();
        new Notice(reason);
      },
    });

    sessionRef = session;
    this.session = session;
    this.setSessionActive(true);
    this.updateStatusBar();

    await this.ensureViewOpen();
    if (this.session !== sessionRef) return;
    for (const view of this.getOpenViews()) {
      view.resetForNewSession(this.mode, hideAiSubtitles);
    }

    await session.start();
  }

  private stopSession(reason: string, notify = true): void {
    const active = this.session;
    if (!active) return;
    this.session = null;
    this.dispatcher = null;
    active.stop(reason);
    this.setSessionActive(false);
    this.setStatus(reason);
    this.updateStatusBar();
    if (notify) {
      new Notice(reason);
    }
  }

  async saveConversation(): Promise<void> {
    if (this.viewState.transcriptSaved || this.savingConversation) return;
    const hasText = this.viewState.transcripts.some((t) => t.text.trim().length > 0);
    if (!hasText) {
      new Notice("Nothing to save yet.");
      return;
    }
    const role = this.viewState.sessionRole ??
      this.lastSessionRole ?? { name: "Vault assistant", emoji: VAULT_ROLE_EMOJI };
    const now = new Date();
    const content = buildConversationNote({
      transcripts: this.viewState.transcripts,
      role,
      mode: this.session ? this.mode : (this.lastSessionMode ?? this.mode),
      sources: this.viewState.sources,
      now,
      bodyStyle: this.settings.bodyStyle,
      frontmatterTemplate: this.settings.frontmatterTemplate,
    });
    const parent = this.app.fileManager.getNewFileParent(
      this.app.workspace.getActiveFile()?.path ?? "",
    );
    const joinPath = (name: string) =>
      normalizePath(parent.path === "/" ? name : `${parent.path}/${name}`);
    const name = conversationFileName(
      now,
      (n) => !!this.app.vault.getAbstractFileByPath(joinPath(n)),
    );
    const path = joinPath(name);
    const revision = this.transcriptRevision;
    this.savingConversation = true;
    let file;
    try {
      file = await this.app.vault.create(path, content);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      new Notice(`Failed to save conversation: ${message}`);
      console.warn("[talk-to-vault] saveConversation failed:", err);
      return;
    } finally {
      this.savingConversation = false;
    }
    // New text that arrived during create() is not in the note, so keep Save enabled.
    if (revision === this.transcriptRevision) {
      this.viewState.transcriptSaved = true;
      for (const view of this.getOpenViews()) {
        view.refreshSaveState();
      }
    }
    new Notice("Saved conversation to " + path);
    try {
      await this.app.workspace.getLeaf("tab").openFile(file);
    } catch (err) {
      console.warn("[talk-to-vault] opening saved conversation failed:", err);
    }
  }
}
