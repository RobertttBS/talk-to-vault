---
tags: [data-structure, c]
---
# Ring Buffer 設計

通用的 ring buffer（環形緩衝區）設計筆記。

## 設計重點

- 容量取 2 的次方，index 用 `& (size - 1)` 取代 `%`。
- head 和 tail 各自只由一方寫入，單一生產者、單一消費者時不需要 lock。
- 判斷滿：`head - tail == size`；判斷空：`head == tail`。head 和 tail 用不歸零的 unsigned 計數器。

## 常見錯誤

- 多個生產者共用時忘記加 lock。
- 在 ARM 上沒加 memory barrier，消費者讀到舊資料。

實作範例見 [[UART 驅動的 ring buffer 實作]]。
