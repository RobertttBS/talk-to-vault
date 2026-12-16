---
aliases: [FreeRTOS scheduler]
tags: [rtos, freertos]
---
# FreeRTOS 排程器

## 主要設定

| 設定 | 作用 |
|---|---|
| `configUSE_PREEMPTION` | 1 = preemptive，0 = cooperative |
| `configUSE_TIME_SLICING` | 同優先權 task 是否輪流執行 |
| `configUSE_TICKLESS_IDLE` | idle 時停掉 tick 以省電 |

## 規則

- 永遠執行 ready 狀態中優先權最高的 task。
- 同優先權的 task 只有在 time slicing 開啟時才會輪流。

實驗紀錄：[[2026-12-02]]、[[2026-12-09]]、[[2026-12-14]]
