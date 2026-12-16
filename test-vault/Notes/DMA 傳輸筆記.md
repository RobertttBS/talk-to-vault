---
tags: [dma, driver]
---
# DMA 傳輸筆記

## 基本概念

DMA controller 在周邊與記憶體之間搬資料，CPU 不需要逐 byte 參與。

## 搬資料前後要做的事

- 傳出前：clean data cache，讓 DMA 讀到最新資料。
- 收進後：invalidate data cache，讓 CPU 不讀到舊資料。
- buffer 位址要對齊 cache line（32 bytes）。

## 用在 UART

circular 模式加 half-transfer 中斷，可以取代 [[UART 驅動的 ring buffer 實作]] 的逐 byte ISR。
