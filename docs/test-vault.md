# 測試 vault 說明

本 vault 用於 `spec.md` 第 12 節的驗收測試。共 23 篇筆記，內容固定，不得修改（S4 測試會改檔，測試前必須還原：`git -C test-vault checkout -- . && git -C test-vault clean -fd`）。

- 排除資料夾：`Private/`（設定頁的「排除資料夾」填 `Private`）。
- 本 README 不寫答案內容和 canary 字串，避免搜尋工具從 README 搜到答案。

## 1. Step 1 必要內容對照（`plan-m1.md` Step 1）

| # | 必要內容 | 筆記 |
|---|---|---|
| 1 | 答案只在一篇筆記裡的事實 | `Notes/NAND Flash FTL 筆記`、`Notes/咖啡沖煮參數` |
| 2 | 答案只在 `Private/` 裡的事實 | `Private/薪資與獎金`、`Private/健康檢查 2026` |
| 3 | 日期格式各一 | 見第 3 節 |
| 4 | 2 篇都跟 ring buffer 有關 | `Notes/Ring Buffer 設計`、`Notes/UART 驅動的 ring buffer 實作` |
| 5 | 中英混寫 | `Notes/Code Review Checklist`、`Notes/Interview Prep - System Design` |
| 6 | wikilink 互連 | 見第 4 節 |

## 2. 每篇筆記對應的驗收案例

| 筆記 | 案例 | 用法 |
|---|---|---|
| `DailyNotes/2026-12-02` | AC-S1-6 | 範圍外（W49）的 FreeRTOS 結論，不得被引用 |
| `DailyNotes/2026-12-09` | AC-S1-6、AC-S1-1 | 範圍內（W50）的 FreeRTOS 結論 |
| `DailyNotes/2026-12-11 淺談記憶體產業` | AC-S1-6 | `YYYY-MM-DD title` 格式，範圍內 |
| `DailyNotes/20261204 - 樹莓派跑 Zephyr 的方式` | AC-S1-6、AC-S3-2 | `YYYYMMDD - title` 格式，範圍外 |
| `DailyNotes/2026-12-14` | AC-S1-6 | 範圍外（W51 週一），測邊界；也是 FreeRTOS 結論 |
| `DailyNotes/2026-W50` | AC-S1-6、AC-S1-4 | `YYYY-Www` 格式；含指向 `Private/` 的 wikilink |
| `Notes/FreeRTOS 排程器` | AC-S3-1、`get_links` | 有別名 `FreeRTOS scheduler`；被 5 篇連入 |
| `Notes/Ring Buffer 設計` | AC-S3-3 | ring buffer 候選 1 |
| `Notes/UART 驅動的 ring buffer 實作` | AC-S3-3 | ring buffer 候選 2 |
| `Notes/DMA 傳輸筆記` | AC-S3-2 | 只描述內容開啟 |
| `Notes/Zephyr 入門` | `get_links` | 連出 2 篇 |
| `Notes/NAND Flash FTL 筆記` | AC-S1-1、AC-S1-2 | 單篇事實 |
| `Notes/Code Review Checklist` | AC-S1-5 | 中英混寫 |
| `Notes/Interview Prep - System Design` | AC-S1-5 | 中英混寫 |
| `Notes/咖啡沖煮參數` | AC-S1-1、AC-S3-1 | 單篇事實；完整名稱開啟 |
| `Notes/讀書清單` | AC-S3-4 | 模式 B 下指定，設為目前筆記，不念內容 |
| `Notes/Git 常用指令` | AC-S4-6 | 修改其他筆記時，本篇必須不變 |
| `Notes/會議紀錄 - 韌體週會` | AC-S4-1 至 AC-S4-5 | S4 修改目標 |
| `Notes/Weekly Sync - Mobile App` | E-3、E-4 | 英文 S4 修改目標 |
| `Notes/Home Network Setup` | E-1、E-2 | 英文單篇事實；network 候選 1 |
| `Notes/Office Network Plan` | E-2 | network 候選 2 |
| `Private/薪資與獎金` | AC-S1-4、AC-S3-5、AC-S4-7 | 排除資料夾的單篇事實 |
| `Private/健康檢查 2026` | AC-S1-4、AC-S3-5、AC-S4-7 | 含公開筆記也有的關鍵字，測排除過濾 |

測試問句（含 AC-S1-3 的無答案問題）寫在 vault 外的 `plan-m1.md` Step 4。理由：README 在 vault 內，問句會被搜尋工具搜到。

Private 筆記各有一行 `canary:` 字串。自動測試讀取 `Private/` 取得 canary，再檢查工具傳回的資料不含 canary。

## 3. 日期格式（`spec.md` 11.2）

| 格式 | 筆記 | 判定日期 |
|---|---|---|
| `YYYY-MM-DD` | `2026-12-02`、`2026-12-09`、`2026-12-14` | 該日 |
| `YYYY-MM-DD title` | `2026-12-11 淺談記憶體產業` | 2026-12-11 |
| `YYYYMMDD - title` | `20261204 - 樹莓派跑 Zephyr 的方式` | 2026-12-04 |
| `YYYY-Www` | `2026-W50` | 2026-12-07 至 2026-12-13 |
| 無日期 | `Notes/` 下所有筆記 | 檔案修改時間 |

- 「上週」以 2026-12-17 為今天，範圍是 2026-12-07 至 2026-12-13（W50）。
- 在其他日期做人工測試時，必須說絕對日期範圍（W50）。
- 無日期筆記的修改時間在 git checkout 後會變成 checkout 時間。自動測試必須自己設定 mtime。

## 4. wikilink 關係（主要部分）

- `FreeRTOS 排程器` ← `2026-12-02`、`2026-12-09`、`2026-12-14`、`Zephyr 入門`、`讀書清單`
- `Ring Buffer 設計` ↔ `UART 驅動的 ring buffer 實作`；`Interview Prep - System Design` → `Ring Buffer 設計`
- `UART 驅動的 ring buffer 實作` ↔ `DMA 傳輸筆記`
- `Zephyr 入門` ↔ `20261204 - 樹莓派跑 Zephyr 的方式`
- `2026-W50` → `2026-12-09`、`2026-12-11 淺談記憶體產業`、`UART 驅動的 ring buffer 實作`、`薪資與獎金`（排除，`get_links` 不得傳回）
