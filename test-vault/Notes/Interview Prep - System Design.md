---
tags: [career, interview]
---
# Interview Prep - System Design

準備 embedded system design 面試的筆記。

## 答題框架

1. Clarify requirements：先問 throughput、latency、power budget。
2. High-level block diagram：畫出 MCU、sensor、storage、radio。
3. Deep dive：挑一個 bottleneck 深入，例如 logging 用 [[Ring Buffer 設計]]。
4. Trade-off：說明為什麼不選另一個方案。

## 常被問的題目

- Design a data logger that survives power loss.
- 如何設計 firmware OTA update，失敗時可以 rollback？
