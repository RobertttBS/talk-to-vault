---
tags: [driver, uart, c]
---
# UART 驅動的 ring buffer 實作

依照 [[Ring Buffer 設計]] 實作 UART 接收緩衝區。

- RX ISR 是生產者，把收到的 byte 寫入 ring buffer。
- UART task 是消費者，每 5 ms 取出資料。
- 緩衝區大小 256 bytes。

## 問題

115200 baud 下，若 UART task 超過 22 ms 沒執行，256 bytes 就會滿。這是 [[2026-12-09]] 掉資料的原因。

## 待辦

改用 DMA 接收，見 [[DMA 傳輸筆記]]。
