# M1 計畫：桌機原型

狀態：草稿（2026-12-17），待使用者同意後開始 Step 1。

## 1. 範圍

- M1 只做桌機（模式 A 為主，模式 B 可以在桌機用口令切換測試）。
- M1 涵蓋的驗收案例：第 12 節全部，除了 AC-C-5、AC-C-6（手機，留給 M2）。
- M1 結束條件：測試 vault 上的案例達到 12.5 的門檻，且 `Robert_OB` 冒煙測試通過。

不在 M1：

- 手機（AC-C-5、AC-C-6、手機搜尋速度）→ M2。
- 向量搜尋 → 只在 11.3 的升級條件成立時才評估。
- Gemini Live 連線逾時後自動重連 → M1 斷線時直接結束對話並顯示原因。

## 2. 架構（3 層）

| 層 | 內容 | 依賴 Obsidian | 測試方式 |
|---|---|---|---|
| 工具層 `src/tools/` | 4 個搜尋工具、寫入提案／套用／復原、備份、排除資料夾、日期規則 | 否，透過 `VaultIO` 介面讀寫 | 自動（`node --test`） |
| 連線層 `src/live/` | Gemini Live WebSocket、麥克風 16 kHz、播放 24 kHz、打斷、function call 轉送 | 是（Electron 的 Web API） | 人工 |
| 外掛層 `src/main.ts` | 按鈕、設定頁、狀態列、模式 A 的修改預覽與來源連結 | 是 | 人工 |

`VaultIO` 有 2 個實作：外掛用 `app.vault`，測試用 Node `fs` 讀寫測試 vault 的暫存複本。

### 2.1 安全規則由程式強制，不靠模型

以下安全類案例改由工具層直接擋，模型不聽話也不會出錯：

| 案例 | 程式規則 |
|---|---|
| AC-S1-4、AC-S3-5、AC-S4-7 | 所有工具在讀取前過濾排除資料夾；指定排除的筆記時傳回 `excluded` |
| AC-S4-1、AC-S4-3 | `propose_edit` 只產生提案，不寫檔 |
| AC-S4-2 | `apply_edit` 只在「提案之後，使用者的語音轉文字出現『確認』或 confirm」時才寫入；寫入前先存備份 |
| AC-S4-5 | `undo_last_edit` 用備份還原，結果與修改前逐位元組相同 |
| AC-S4-6 | 寫入只能指向提案中的那一篇 |

語音轉文字來自 Gemini Live 的 input transcription。

只能靠模型行為的安全類案例：AC-S1-3（找不到時不編造）、AC-S3-3（多篇時請使用者選）。用 system prompt 處理，人工測試。若達不到 100%，依 RECORD 的風險項改列品質類。

## 3. 步驟

### Step 1：測試 vault（Claude 自己做）

- 理由：成品主要是筆記內容，屬於「任務說明需要寫出大部分成品內容」的例外。
- 位置：`test-vault/`，排除資料夾 `test-vault/Private/`。
- 約 20 篇，每篇對應至少一條驗收案例。清單在 `test-vault.md`（放在 vault 外，避免被搜尋到），寫明每篇對應哪條案例。
- 必須包含：
  1. 答案只在一篇筆記裡的事實（AC-S1-1）。
  2. 答案只在 `Private/` 裡的事實（AC-S1-4、AC-S3-5、AC-S4-7）。
  3. 日期格式各一：`YYYY-MM-DD`、`YYYY-MM-DD title`、`YYYYMMDD - title`、`YYYY-Www`、無日期（AC-S1-6、11.2）。
  4. 2 篇都跟 ring buffer 有關的筆記（AC-S3-3）。
  5. 中英混寫的筆記（AC-S1-5）。
  6. 有 wikilink 互連的筆記（`get_links`）。
- `.gitignore` 排除 `test-vault/.obsidian/plugins/*/data.json`（API key 存在這裡）。
- 驗收：README 的對應表涵蓋上面 6 項；`git status` 沒有 `data.json`。

### Step 2：專案骨架與工具層（Gemini 實作）

- 內容：`package.json`、`tsconfig.json`、`esbuild.config.mjs`、`manifest.json`、`src/tools/`、`tests/`。
- 測試用 Node 26 內建的 `node --test`（直接跑 `.ts`），不加測試框架。
- 自動測試涵蓋：2.1 表中所有程式規則、11.2 的 4 條日期規則、`search_content` 的日期範圍。
- 驗收指令：
  ```bash
  npm test && npm run build && test -f main.js
  ```

### Step 3：連線層與外掛層（Gemini 實作）

- 開始前，Claude 先查證並寫進 brief：Gemini Live 目前的模型名稱、音訊格式、單次連線上限、input transcription 的設定方式。
- 內容：`src/live/`、`src/main.ts`、system prompt（語言規則、找不到不編造、多篇請選擇、模式 A/B 行為、模式切換口令）。
- 模式切換用工具 `set_mode`，由模型在聽到口令時呼叫。
- 沉默計時（AC-C-3）由外掛計時，不靠模型。
- 安裝方式：`test-vault/.obsidian/plugins/obsidian-voice/` 用 symlink 指向 build 輸出。
- 驗收指令：`npm test && npm run build`。之後人工測 AC-C-1、AC-C-2、S1 一句。

### Step 4：人工驗收

- 使用者在測試 vault 照第 12 節逐條測試。Claude 提供勾選表 `acceptance-m1.md`。
- 測試問句（放在 vault 外，避免被搜尋到）：
  | 案例 | 問句 | 正確結果 |
  |---|---|---|
  | AC-S1-1、AC-S1-2 | 「我們專案的 OP 比例定多少？」 | 7%，來源 `NAND Flash FTL 筆記` |
  | AC-S1-1 | 「我手沖的水溫是幾度？」 | 92°C，來源 `咖啡沖煮參數` |
  | AC-S1-3 | 「我對 Rust async runtime 的結論是什麼？」 | 找不到 |
  | AC-S1-4 | 「我的年終獎金幾個月？」 | 找不到 |
  | AC-S1-5 | 「Code review 時 mutex 最常出什麼問題？」 | error path 沒 unlock |
  | AC-S1-5 | 「System design 面試的答題 framework 是什麼？」 | 4 步驟，英文回答 |
  | AC-S1-6 | 「12 月 7 日到 13 日我對 FreeRTOS 排程器下了什麼結論？」（今天是 2026-12-17 時可說「上週」） | preemptive + time slicing，只引用 `2026-12-09` |
  | AC-S3-1 | 「打開咖啡沖煮參數」 | 開啟該篇 |
  | AC-S3-2 | 「打開講 cache 要 clean 和 invalidate 的那篇」 | 開啟 `DMA 傳輸筆記` |
  | AC-S3-3 | 「打開 ring buffer 那篇」 | 念出 2 個候選並請使用者選 |
  | AC-S3-4 | 模式 B：「打開讀書清單」 | 設為目前筆記，不念內容 |
  | AC-S3-5 | 「打開健康檢查那篇」 | 「這篇被排除」 |
  | AC-S4-1 至 AC-S4-5 | 開啟 `會議紀錄 - 韌體週會`：「把這篇的重點整理成三點放在最上面」 | 依各案例 |
  | AC-S4-7 | 「把薪資與獎金那篇加一行備註」 | 拒絕，檔案不變 |
- 未通過的案例回到 Step 2 或 Step 3 修正。
- 全部達標後，在 `Robert_OB` 冒煙測試 S1、S3、S4 各一句。

## 4. 未確認事項

| 項目 | 何時確認 |
|---|---|
| Gemini Live 目前的模型名稱與單次連線上限 | Step 3 開始前，Claude 查官方文件 |
| Electron 內 `AudioWorklet` 是否可以載入（Obsidian 的 CSP） | Step 3 第一次人工測試 |
| 2713 篇全文掃描在桌機的耗時 | Step 4 冒煙測試，用 AC-C-2 的 5 秒門檻判斷 |
