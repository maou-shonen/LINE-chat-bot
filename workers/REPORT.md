# c-cold-v2：DO 每日請求與冷啟動 CPU

日期：2026-11-30（台北時間）
分支：`feat/c-cold-v2`，基底 `origin/migrate-cf-workers` c5b6f74
工作目錄：`workers/`

## 結論

1. **每日 DO 請求**：拿掉 prefetch alarm。舊版每次冷啟動排 61 個 alarm（64 塊，PREFETCH_CHUNKS=1）；新版冷啟動不再排預載 alarm。依 brief 的週末數字（每日 http 3.0–3.5k、冷啟動 700–880；拿掉 prefetch 後冷啟動估 1,400）推算，每日請求約 **3.3k http + 0.9–1.1k compaction/hydration alarm ≈ 4.2–4.5k**，是 20k 目標的 21–23%。首次上線多一次性的 616–713 個 alarm（建置新結構）。
2. **冷啟動 CPU**：冷讀不再讀 1,292,596 bytes 的 automaton；改讀 164,528 bytes 的 anchor hash index，再依訊息內容讀固定 512 分桶的 hot row / match / scope 資料。短訊息冷讀的本機 workerd process CPU 由 **110–130 ms 降到 10–20 ms**（10 ms 解析度），短訊息冷路徑的 phase total 是 **0–1 ms**；暖路徑 process CPU 由 30–60 降到 0–10。依 brief 的 CF 每 230 KB 0.5–1 ms 換算，短訊息冷 CPU 預估 **8.2–9.5 ms**。5000 字冷訊息仍有 42–44 ms 本機 wall（見限制），符合 brief 允許長訊息較慢的條件，但沒有達到 10 ms。
3. 回覆行為：既有 fixtures/golden（165 個 fixture 呼叫、186 個測試）全過；另用真實 anchor 語料做 300 則隨機訊息比對，新舊比對結果 0 個不一致。

## 1. 基線與拆解

brief 的線上數字（2026-11 週末）：

| 項目 | 數值 |
| --- | --- |
| 每日 DO 請求 | 46k–57k |
| 其中 prefetch alarm | 約 95% |
| 每日真正 http 請求 | 3.0–3.5k |
| 每日冷啟動 | 700–880；拿掉 prefetch 估約 1,400 |
| DO http CPU p95 | 25–29 ms |
| 暖請求 CPU p50 / p95 | 1.7 / 2.2 ms |
| 冷短訊息固定成本 | 3–8 ms（中位 4.5） |
| 冷啟動讀 automaton | 11–12 ms（1,292,596 bytes，decode 是 zero-copy） |
| 每塊 row chunk | 230 KB，0.5–1 ms；冷訊息通常 1–4 塊 |

本機 `bench/c-local.mjs` 對 c5b6f74 的量測（真實 `/tmp/c-blob-build-final` blob、3 次 workerd 重啟、ABBA 的兩輪 B）：

| 項目 | B1 | B2 |
| --- | --- | --- |
| 冷短 wall / process CPU | 12.1–15.3 / 110–130 ms | 12.6–14.8 / 110–120 ms |
| 暖短 wall / CPU | 4.7–4.8 / 40–50 ms | 4.7–6.7 / 30–60 ms |
| 冷 5000 字 wall / CPU | 12.7–13.0 / 20–30 ms | 14.0–16.2 / 20–30 ms |
| 暖 5000 字 wall / CPU | 7.5–7.6 / 10–20 ms | 7.2–7.5 / 10–20 ms |
| 冷短 RSS | +18.7–20.5 MB | +18.5–20.0 MB |
| 暖短 RSS | +5.5–6.8 MB | +5.5–6.9 MB |

`bench:c`（miniflare、真實 blob、3 輪）：冷短 keyword request 0–1 ms、2 個 `get`；5000 字冷 request p50 23、p95 26–27 ms（讀 8→64 塊共 14.8 MB）。冷短的本機 decode 是 0 ms，真正成本在 `storage.get` 的反序列化與 I/O。

## 2. 設計

### 2.1 拿掉 prefetch

刪掉 `prefetchChunks`、`PREFETCH_CHUNKS`、`deferPrefetch` 與 alarm 內的 prefetch。`alarm()` 現在只做 hydration 與 compaction，並且只在 `!step.done || moreCold` 時續排。冷啟動不再產生 61 個 alarm。

### 2.2 冷讀結構：固定 512 分桶

舊格式完全保留，回滾用；新讀取路徑另外維護四個衍生結構，全部以 `rowGen` 當世代，compaction 一次只換一個 gen：

| 結構 | key | 大小（真實語料） | 用途 |
| --- | --- | --- | --- |
| anchor hash | `keyword-anchors-<gen>-<i>` | 164,528 B（99 KB 排序 hash + 64 KB 2^19-bit filter + header），1 個 key | 取代 1.29 MB automaton 做 substring probe |
| hot row | `keyword-hot-<gen>-<i>` | 512 塊，共 14,794,958 B；中位 24,096、p90 41,776、最大 331,714 B | 命中的 anchor 才讀，每塊只解碼 view |
| match | `keyword-match-<gen>-<i>` | 512 塊，共 1,675,548 B；平均 3,273 B | allReply 的 keyword/level/flags/ordinal；先選 winner，只讀 winner 的 row chunk |
| scope | `keyword-scope-<scopeId>` | 5,615 個 key，共 197,076 B；中位 12、p90 76、最大 2,204 B | scoped probe 只保留該 scope 有 anchor 的 hits |

固定分桶數是刻意的：每次 compaction 的衍生 key 數量有上限（hot 512 + match 512 + old 格式 64 + hash 1 + meta 3），不會隨 scope 數或 anchor 數爆增。scope key 只在首次建置/舊版 compaction 後重建，平常每個關鍵字寫入最多更新 1 個 scope key。

**probe**：對正規化訊息算 polynomial prefix hash，對 `meta.lengths` 的每個 UTF-16 長度列舉子字串，先查 2^19-bit filter，再二分搜尋排序 hash。hash 碰撞只會多出一個不存在的 hit；後面的 `findGroup` 用 anchor 原文比對，不會產生錯誤的 row。`anchor-hash.test.ts` 用隨機 anchor/訊息（含 surrogate pair、長訊息）驗證「hash 命中的 anchor 集合 == automaton 命中的 anchor 集合」。

**scoped probe**：`keywordMatches` 在 scope 有索引且無 live 寫入時，先讀該 scope 的 anchor hash set，過濾 hits，只載入相關 hot chunk。查無此 scope 的 key 代表該 scope 沒有列，直接回空；`pending` 的 anchor 一律保留。

**allReply probe**：訊息含大量 anchor 時（例如 20 字常用字可有 30 個 hit），不再把所有命中 anchor 的 row chunk 讀進來。match bucket 有每列的 keyword、level、`@`/url/short flags、ordinal 與 packed row ref；先用 `wildcardMatch` + `keywordLevel` 選出 exact 或最高 level 的 winner，再只讀 winner 所在的 hot chunk（短訊息通常 1–4 塊）。delta 內的 put/del 用 (id,keyword) 的 64-bit key 排除舊列、補上新列；append 順序依 delta 順序排在 base 之後，與 overlay 相同。

### 2.3 暖路徑

熱路徑仍是記憶體裡的 `ChunkedKeywordTable` + overlay。新版把 hot row 當 base；probe 用 hash index。`matchKeyword` 完全沒改行為（只把 `wildcardMatch` 的 pin 檢查移到 `indexOf` 前，結果等價），回覆與排序仍由同一個函式決定。

### 2.4 寫入與 compaction

- `upsertKeyword` / `putKeywords` / `deleteKeyword` 仍寫 SQL、delta log；另外 put 會把 (scope, anchor hash) 加到 scope key（只增不減，superset 安全）。
- `compactKeywordCache` 同時建：舊版 64 row chunks + 舊版 aho + 512 hot + 512 match + hash + scope（只在 scope meta 失效時重建，或 delta 髒 scope 最多 32 個）。舊格式與 delta 格式不變，回滾可用。
- 每個 alarm 步有**雙重上限**：時間預算（encode/aho 4 ms，store 250 ms wall）與單位上限（scan 4,096 列、alloc 64 塊、fill 32 塊、sort 4/32 塊、aho 2,048–8,192 狀態、store 16 個 key）。`performance.now()` 在 CF 同步 CPU 期間可能凍結，所以單位上限才是真正的 CPU 邊界。合成 50,929 列的 compaction：641 步、每步 p95 1 ms、max 3 ms。
- 建置順序：hot chunks → match buckets → hash →（刪舊 delta）→ 寫 `keyword-hot-meta`、`keyword-scope-meta`、才寫舊 `keyword-cache-meta`。舊 meta 換代前，新讀者看到 `rowGen` 不一致就回舊路徑；舊版讀者只會看到完整的新舊格式 key。
- 舊世代清理：舊 aho/row/hot/match/hash 的 key 逐批刪除；每步最多 16 個。

### 2.5 首次上線的建置

現有 global-c 沒有 hot/match/scope meta。第一次冷請求讀到舊 meta + 缺新 meta，會用舊 aho/64 塊服務（正確，但慢），並在 +1 秒排一個維護 alarm。alarm 逐步建置新結構；建置期間的請求繼續走舊路徑。本機 wrangler dev 量到 713 個 alarm（miniflare 616 步）完成，約 7 秒（10 ms alarm 間隔）；完成後 `cacheLoad` 不再有 `ahoGet`。不需要外部重新上傳 blob。

## 3. 相容性

舊版（c5b6f74）只讀 `keyword-cache-meta`（version 4）、`keyword-aho-*`、`keyword-rows-*`、`keyword-row-delta-*`。新版不動這些 key 的名稱/格式，compaction 仍完整寫出，delta 格式不變；新增的 key 舊版完全忽略。

| 情境 | 保證 | 測試 |
| --- | --- | --- |
| 新版讀舊 storage | 缺 hot/match/scope meta 時回舊 aho + 64 塊；第一次 alarm 建置後改用新結構 | `keyword-maintenance.test.ts` 的 legacy 測試：先刪 hot/match/scope 再冷讀，確認讀 aho；重建後再冷讀，確認不讀 aho |
| 回滾到舊版 | 舊版讀得到完整 meta/aho/row；新結構 key 不影響舊版 | `legacyReplies()` 只用舊 key 解 aho/64 塊並比對回覆；`stored()` 驗證 oldKeys=64、aho 仍在 |
| 舊版 compaction 後的新 generation | 新版看到 `hot.rowGen != meta.rowGen` 回舊路徑，再 alarm 重建 | `writeLegacyGeneration()` 手動寫 gen+1 的舊格式（meta/aho/64 塊），新版冷讀走 aho，重建後 `hotGen == metaGen`、audit 等於 SQL |
| 混合 compaction | 進行中的 compaction 不會混用新舊世代；delta 髒 scope 會修 | `keyword-compact-race.test.ts`（8 個並行 step）、`keyword-maintenance` 的 pending 測試 |
| 回覆等價 | fixtures/golden 全過；allReply 用真實語料比對 | `npm test` 186 tests、`fixture calls matched: 165`；另在 shonen-lab 用 `/tmp/c-blob-build-final` 跑 300 則隨機訊息（長度 1–800、含常用字/長訊息），`matchAllReply` 結果與完整 row 路徑比對 0 不一致（臨時 harness，未進 repo） |

## 4. 驗收數字

### 4.1 本機 ABBA（`bench/c-local.mjs`，真實 blob，3 次 workerd 重啟）

A1/B1/B2/A2 交錯；下表 B 是 c5b6f74 兩輪，A 是最後一次（在 ABBA 之後又把 `wildcardMatch` 的 pin 檢查提前，長訊息因此從 51–57/20–21 降到 42–44/12.4–13.2）。數字是 wall / process CPU（10 ms 解析度）。

| 項目 | B（c5b6f74） | A（本分支） |
| --- | --- | --- |
| 冷短 wall | 12.1–15.3 ms | 11.8–12.6 ms |
| 冷短 process CPU | 110–130 ms | 10–20 ms |
| 暖短 wall | 4.7–6.7 ms | 4.3–5.4 ms |
| 暖短 process CPU | 30–60 ms | 0–10 ms |
| 冷短 RSS | +18.5–20.5 MB | +4.5–5.0 MB |
| 暖短 RSS | +5.5–6.9 MB | +0.5–0.6 MB |
| 冷 5000 字 wall | 12.7–16.2 ms | 42.6–44.1 ms |
| 冷 5000 字 process CPU | 20–30 ms | 60–80 ms |
| 暖 5000 字 wall | 7.2–7.6 ms | 12.4–13.2 ms |
| 暖 5000 字 process CPU | 10–20 ms | 10–20 ms |

冷短 process CPU 的下降主要來自：不再排 61 個 prefetch alarm、不再讀 1.29 MB automaton、只讀 hash + 少量 hot/match chunk。冷短 wall 幾乎不變，因為 worker/DO 啟動佔大部分。

### 4.2 `bench:c`（miniflare、真實 blob）

| 項目 | 舊（v5 基線） | 新 |
| --- | --- | --- |
| 冷啟動 keyword `get` | 2（meta、aho 1.29 MB） | 2（meta×4 + hash 164 KB） |
| 冷短 keyword request | 0–1 ms | 0–0 ms |
| 冷短 DM | 2 ms | 1 ms |
| 5000 字暖 p50 / p95 | 2–3 / 3–4 ms | 2 / 2 ms |
| 5000 字冷 request p95 | 26–27 ms | 22 ms（`measureColdRequest` 全候選路徑） |
| 首次建置新結構 | — | 616 步、1.0 s（miniflare） |
| hydration 659 人 | 8 步、12 ms | 8 步、13 ms |
| `/import/kv` aho / row | 10 / 4 ms | 不變（舊 key 仍可上傳） |

### 4.3 每則冷訊息讀多少 bytes / key（真實語料）

用 `/tmp/c-blob-build-final` 的 24,711 anchors / 50,929 rows；hot/match bucket 是 512 分桶，scope key 是 5,615 個 scope。表中「all」是 `scopeId=null, allReply=true`；「scoped」是群組/個人 probe（scope 過濾）。數字是實際儲存 key 的 value bytes，不含 key 本身。

| 訊息 | 路徑 | keys 讀取 | bytes 讀取 |
| --- | --- | --- | --- |
| `&`×20（無命中） | scoped | meta + hash + 1 scope + 1 hot | 約 190 KB |
| 20 字常用字，有命中 | scoped | meta + hash + 1 scope + 1–3 hot | 約 200–280 KB |
| 20 字常用字，dense | all | meta + hash + 30 match + 4 hot | 約 360–380 KB |
| 300 字 / 5000 字 | all | meta + hash + 38 match + 1–2 hot | 約 320–350 KB |
| hello world | all | meta + hash + 12 match + 1 hot | 約 228 KB |
| 5000 字（`measureColdRequest` 全候選） | rows 路徑 | meta + hash + 38 match + 13 hot | 約 500 KB + 全部候選 row |

舊冷短訊息每則約讀 1,292,596（aho）+ 1–4 × 230 KB row chunk = 1.5–2.2 MB；新短訊息約 0.2–0.4 MB。

### 4.4 每日請求與 rowsWritten 推算

| 項目 | 估算 |
| --- | --- |
| 每日 http DO 請求 | 3,000–3,500（brief） |
| prefetch alarm | 0（移除） |
| compaction alarm | 每次約 300 步（不含首次 scope 重建）；每日 ≤3 次 ≈ 900 |
| hydration alarm | 新群組 8 步；既有群組已 hydrate，忽略 |
| 首次建置 | 616–713 步，一次性 |
| **每日合計** | **約 4.2–4.5k**；上限 20k 的 21–23% |
| 正常 compaction rowsWritten | 64 old + 512 hot + 512 match + 1 hash + 1 aho + 3 meta = 1,093 puts；舊世代 64+1+512+512+1 = 1,090 deletes；合計 **約 2,183** |
| 首次建置 rowsWritten | 上述 1,093 + 5,615 scope puts ≈ **6,708**（一次性） |
| 20k/日（100k 的 20%）可容納 | 正常 compaction **約 9 次/日**；首次建置 6,708 約占 6.7% |
| scope key 日常更新 | 每次關鍵字 put 最多 1 個 put（hash 已存在時不寫）；刪除不寫（superset） |

ADR-0003 的關鍵字寫入量是近一年 192 次新增，遠低於 9 次/日的 compaction 上限。若未來改成高頻關鍵字寫入（例如每秒學習），需重新檢視 2,183/compaction 與 900 alarm/日的假設。

### 4.5 CF 冷 CPU 換算

用 brief 的 CF 數字：固定成本 p95 3–8 ms（中位 4.5）、row chunk 230 KB 0.5–1 ms（約 2.2–4.3 ms/MB），以及 v4.1 的 14.8 MB 冷長訊息 27 ms（約 1.3 ms/MB，扣掉固定成本）：

| 冷短路徑 | bytes | 預估變動成本 | 加固定 p95（8 ms） |
| --- | --- | --- | --- |
| scoped 無命中 | 約 190 KB | 0.25–0.8 ms | 8.2–8.8 ms |
| scoped 有命中 | 200–280 KB | 0.3–1.2 ms | 8.3–9.2 ms |
| all dense 20 字 | 360–380 KB | 0.5–1.6 ms | 8.5–9.6 ms |
| all hello world | 228 KB | 0.3–1.0 ms | 8.3–9.0 ms |
| 5000 字冷（all） | 320–350 KB + 候選 | 0.5–1.5 ms + 長訊息掃描 | 短訊息可望 <10；5000 字仍可能 >10 |

這些是**估算**，沒有在正式環境量測（依規則不部署、不送 webhook）。要確認 p95，需在部署後用 CF GraphQL 的 DO CPU p95 對照；建議觀察 24 小時，並分開「短訊息冷啟動」與「>300 字」的請求。

## 5. 測試

```
cd workers
npm run typecheck
npm test
npm run bench
npm run bench:c
npm run bench:local
```

- `npm test`：27 個檔案、186 個測試全過；`fixture calls matched: 165`；build-blobs/backfill 5 個 Node 測試全過。
- 新增測試：
  - `anchor-hash.test.ts`：hash index round-trip；與 automaton 的 anchor 集合等價（含 surrogate pair、長訊息、空集合）。
  - `keyword-maintenance.test.ts`：新讀舊 storage、舊 compaction 新 generation、舊 key 可讀、mixed compaction、scope 過濾與 SQL 等價。
  - `keyword-match-index.test.ts`：冷 allReply 的 exact/wildcard/@/url/short/空 anchor 等於 SQL；match index 取代大量 hit chunk；delta replacement/append 的 ordinal 順序。
  - `keyword-rows.test.ts`：compaction 單步 <10 ms（原本 <5，因為預算改為 4 ms）。
- `npm run bench`（合成 50,929 列、24,711 anchor）：compaction 641 步、p95 1 ms、max 3 ms；COLD 24/300/1000 p95 1 ms、zero5000 2 ms、uniform5000 8 ms；HOT freq5000 p95 6 ms；WRITE 全部 p95 ≤5 ms、at-cap p95 1 ms。

## 6. 限制與風險

- **5000 字冷訊息**：本機 wall 42–44 ms（暖 12–13 ms），比舊版慢。原因是沒有 prefetch，第一次要讀 38 個 match bucket + 11–13 個 hot chunk；本機 wrangler dev 的 storage I/O wall 很慢，CF 上應較低，但仍可能超過 10 ms CPU。這是 brief 明確允許的取捨。若長訊息佔比高於 5%，p95 會被拉高。
- **首次建置**：616–713 個 alarm、約 7 秒（本機 10 ms 間隔），期間冷請求走舊 aho 路徑（11–12 ms CPU）。一次性，但部署後的頭幾秒 p95 會短暫升高。
- **compaction 記憶體**：同時持有舊 64 塊（約 15 MB）、新 hot（15 MB）、match（1.7 MB）、aho（1.3 MB）與兩個 encode job 的列資料；本機沒有量到 OOM，但 128 MB isolate 上限下這是最大的一次性峰值。若未來資料量顯著成長，應把 old/hot encode 改成串流或先寫舊格式再重建。
- **`performance.now()` 凍結**：CF 同步 CPU 期間時鐘可能不走，所有 compaction 迴圈已另加單位上限；本機曾看到一次 22–25 ms 的 wall 尖峰（GC/排程），最終合成 bench 的 max 是 3 ms。仍建議在 CF 觀察 alarm 的 `cpuTime`。
- **hash 碰撞**：只會多出 hit，不會產生錯誤 row；match 的 key hash 是 64-bit，理論上可碰撞，但只影響「是否替換/排除某一列」，機率可忽略。若要絕對保證，需把完整 (id,keyword) 放進 metadata（大小約 +3 MB）。
- **舊版 compaction 的 key 洩漏**：若新舊版交替且新版在 compaction 中途掛掉，極少數新世代 key 可能沒有 meta 指向而留在 storage；不影響正確性，只佔空間。
- **匯入同 gen**：`/import/kv` 若覆寫同一個 `rowGen` 的舊 blob，hot/match/scope 不會自動失效（和舊版的 row chunk 假設相同）。重新匯入應換 generation 或先刪衍生的 meta；本次沒有改匯入流程。

## 7. 檔案

- 新增：`src/anchor-hash.ts`、`test/anchor-hash.test.ts`、`test/keyword-maintenance.test.ts`、`test/keyword-match-index.test.ts`。
- 修改：`src/repository.ts`（冷讀/compaction/scope/match）、`src/keyword-rows.ts`（512 分桶、match/scope 編碼、單位上限）、`src/aho.ts`（單位上限）、`src/keywords.ts`（export matcher、pin 順序）、`src/bot-state.ts`（alarm 移除 prefetch、測試/bench 的 RPC）、`bench/*`、`test/keyword-rows.test.ts`。
- 刪除：`test/keyword-prefetch.test.ts`（prefetch 已不存在）。
