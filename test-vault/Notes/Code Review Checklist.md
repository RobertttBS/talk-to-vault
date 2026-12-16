---
tags: [process]
---
# Code Review Checklist

Review C code 時我會照這個 list 檢查：

1. **Error path**：每個 `return` 前有沒有 release lock、free memory？
2. **Concurrency**：ISR 和 task 共用的變數有沒有加 `volatile` 或用 critical section 保護？
3. **Integer overflow**：`uint32_t` 相乘前有沒有先轉成 `uint64_t`？
4. **Naming**：function name 要看得出 side effect，例如 `flush_and_reset()` 不要只叫 `reset()`。

最常被我抓到的問題是第 1 點，尤其是 mutex 在 error path 沒 unlock。
