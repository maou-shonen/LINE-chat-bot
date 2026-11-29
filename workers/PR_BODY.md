## 目標

- DO 每日請求 < 20,000。
- `POST /callback` 的 DO CPU p95 < 10 ms（含冷啟動）。

完整量測、估算與設計理由見 `workers/REPORT.md`。

## 變更

1. **移除 prefetch alarm**。舊版每次冷啟動排 61 個 alarm 預載 64 個 row chunk；新版不再預載，alarm 只做 hydration/compaction。
2. **冷讀不再讀 1.29 MB automaton**。新增 `keyword-anchors-<gen>-<i>`（99 KB 排序 hash + 64 KB filter，共 164,528 B），用訊息子字串的 polynomial hash 查 anchor；hash 碰撞只會多出 hit，不會產生錯誤 row。
3. **固定 512 分桶的新讀取層**（只給新程式讀，舊版忽略）：
   - `keyword-hot-<gen>-<i>`：row 資料，中位 24 KB/塊。
   - `keyword-match-<gen>-<i>`：allReply 的 keyword/level/flags/ordinal，先選 winner 再讀 winner 的 hot chunk。
   - `keyword-scope-<id>`：scoped probe 先過濾 hits，只載入該 scope 有的 anchor。
   - `keyword-hot-meta` / `keyword-scope-meta` 用 `rowGen` 當世代。
4. **compaction 同時寫舊格式**（meta version 4、aho、64 row chunks、delta）讓 c5b6f74 可回滾；新結構在舊 meta 翻代前寫好，`rowGen` 不一致時回舊 aho/row 路徑。
5. 每個 compaction alarm 步加上時間與**單位**上限（scan 4,096 列、alloc 64 塊、fill 32 塊、sort 4/32 塊、aho 2,048–8,192 狀態、store 16 key）。合成 50,929 列 compaction：641 步、p95 1 ms、max 3 ms。
6. `wildcardMatch` 的 pin 檢查移到 `indexOf` 前（等價），降低長訊息 match 掃描成本。
7. `BotState` 新增 `keywordMatches` / `keywordRows` RPC 供測試與 bench 使用；`prefetchChunks` 移除。

## 數字

本機 `bench/c-local.mjs`（真實 `/tmp/c-blob-build-final` blob、ABBA 交錯、3 次 workerd 重啟）：

| 項目 | c5b6f74 | 本 PR |
| --- | --- | --- |
| 冷短 wall | 12.1–15.3 ms | 11.8–12.6 ms |
| 冷短 process CPU（10 ms 解析度） | 110–130 ms | 10–20 ms |
| 暖短 process CPU | 30–60 ms | 0–10 ms |
| 冷短 RSS | +18.5–20.5 MB | +4.5–5.0 MB |
| 冷 5000 字 wall | 12.7–16.2 ms | 42.6–44.1 ms |
| 暖 5000 字 wall | 7.2–7.6 ms | 12.4–13.2 ms |

`bench:c`（miniflare、真實 blob）：冷短 keyword `get` 2 次（meta + 164 KB hash）、request 0 ms；首次建置 616 步、1.0 s；5000 字冷 request p95 22 ms。

每日推算：http 3.0–3.5k + compaction/hydration alarm 約 1k + 首次建置 616–713（一次性）＝ **約 4.2–4.5k/日**，是 20k 的 21–23%。

rowsWritten：正常 compaction 約 2,183（1,093 puts + 1,090 deletes），20k/日的 20% 可容納約 9 次/日；首次建置 6,708（含 5,615 個 scope key），一次性 6.7%。

CF 冷 CPU 估算（固定 p95 8 ms + brief 的 chunk 成本）：scoped 短訊息 8.2–9.2 ms、allReply dense 20 字 8.5–9.6 ms。**沒有在 Cloudflare 量測**（依規則不部署、不送 webhook）；需部署後用 GraphQL 對照。

## 相容性

- 新版缺 hot/match/scope meta 時先用舊 aho/64 塊，+1 s alarm 建置；不需要外部重新上傳。
- 舊版 compaction 產生新 generation 後，新版看 `rowGen` 不一致回舊路徑再重建。
- 舊 key/delta 格式未改；`legacyReplies()` 測試只用舊 key 解回覆。
- `npm test`：27 檔案、186 測試全過；fixtures 165 個呼叫全過。真實語料 300 則隨機訊息的新舊結果 0 不一致。

## 風險

- 5000 字冷訊息變慢（本機 42–44 ms wall）；依 brief 允許，但若長訊息 >5% 會拉高 p95。
- 首次建置是 616–713 個 alarm、約 7 秒，期間冷請求走舊 aho 路徑。
- compaction 一次性記憶體峰值約 45–60 MB（舊 + 新 + aho + 列資料），在 128 MB 內但需觀察。
- 本 PR 不部署；部署後應觀察 DO CPU p95、每日請求、rowsWritten，必要時回滾（舊格式仍完整）。
