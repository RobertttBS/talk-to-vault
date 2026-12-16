---
tags: [nand, ftl, firmware]
---
# NAND Flash FTL 筆記

## Mapping table

- 採 page-level mapping，以 4 KB 為一個 mapping 單位。
- 每個 entry 4 bytes，所以 1 TB 的 SSD 需要 1 GB 的 mapping table。

## Over-provisioning

我們專案的 OP 比例定為 7%。理由：在客戶的寫入量下，7% 已經讓 write amplification 低於 2.5。

## Garbage collection

選 valid page 最少的 block 當 victim（greedy 策略）。
