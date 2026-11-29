import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ahoHits, buildAho, decodeAho, encodeAho } from "../src/aho";
import { decodeAnchorHash } from "../src/anchor-hash";
import type { BotState } from "../src/bot-state";
import {
  KEYWORD_CACHE_META_KEY,
  ahoChunkKey,
  rowChunkKey,
} from "../src/blob-store";
import {
  decodeKeywordTable,
  encodeKeywordRows,
  keywordChunk,
  registerChunk,
  rowsForHits,
  type ChunkedKeywordTable,
} from "../src/keyword-rows";
import { anchorOf, selectKeywordReplies, type KeywordSelect } from "../src/keywords";
import { HOT_CHUNK_COUNT } from "../src/repository";

type GetBox = { calls: string[][] };
type Globals = { __maintGets: GetBox };

const HOT_META_KEY = "keyword-hot-meta";

function query(message: string, scopeId: string | null): KeywordSelect {
  return { message, scopeId, allReply: false, excludeUrl: false, stripName: false, rng: [] };
}

function rows(prefix: string, count: number): Array<{ id: string; author: string; keyword: string; reply: string }> {
  const made = [];
  for (let i = 0; i < count; i += 1) {
    made.push({ id: "g", author: "U", keyword: `${prefix}${i}anchor`, reply: `${prefix}${i}` });
  }
  return made;
}

async function finish(state: DurableObjectStub<BotState>): Promise<void> {
  for (let round = 0; round < 4000; round += 1) {
    const step = await state.compactKeywordCache();
    if (step.done) return;
  }
  throw new Error("compaction did not finish");
}

async function spyGets(stub: DurableObjectStub<BotState>): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    const box: GetBox = { calls: [] };
    (globalThis as unknown as Globals).__maintGets = box;
    const get = state.storage.get.bind(state.storage);
    state.storage.get = (async (key: string | string[]) => {
      box.calls.push(Array.isArray(key) ? [...key] : [key]);
      return (get as (key: string | string[]) => Promise<unknown>)(key);
    }) as typeof state.storage.get;
  });
}

async function readGets(stub: DurableObjectStub<BotState>): Promise<{ calls: string[][]; keys: string[] }> {
  return await runInDurableObject(stub, (_instance, state) => {
    const calls = (globalThis as unknown as Globals).__maintGets.calls.map((call) => [...call]);
    return { calls, keys: calls.flat() };
  });
}

interface StoredMeta {
  rowGen: number;
  rowChunks: number;
  ahoGen: number;
  ahoChunks: number;
}

async function stored(stub: DurableObjectStub<BotState>): Promise<{
  meta: StoredMeta | undefined;
  hot: { rowGen: number; rowChunks: number; hashChunks: number } | undefined;
  oldKeys: number;
  hotKeys: number;
  hashKeys: number;
  scopeKeys: number;
}> {
  return await runInDurableObject(stub, async (_instance, state) => {
    const meta = await state.storage.get(KEYWORD_CACHE_META_KEY) as StoredMeta | undefined;
    const hot = await state.storage.get(HOT_META_KEY) as
      | { rowGen: number; rowChunks: number; hashChunks: number }
      | undefined;
    const oldKeys = meta === undefined
      ? 0
      : (await state.storage.list({ prefix: `keyword-rows-${meta.rowGen}-` })).size;
    const hotKeys = hot === undefined
      ? 0
      : (await state.storage.list({ prefix: `keyword-hot-${hot.rowGen}-` })).size;
    const hashKeys = hot === undefined
      ? 0
      : (await state.storage.list({ prefix: `keyword-anchors-${hot.rowGen}-` })).size;
    const scopes = await state.storage.list({ prefix: "keyword-scope-" });
    return { meta, hot, oldKeys, hotKeys, hashKeys, scopeKeys: scopes.size - (scopes.has("keyword-scope-meta") ? 1 : 0) };
  });
}

async function dropHot(stub: DurableObjectStub<BotState>): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const hotKeys = await state.storage.list({ prefix: "keyword-hot-" });
    for (const key of hotKeys.keys()) await state.storage.delete(key);
    const hashKeys = await state.storage.list({ prefix: "keyword-anchors-" });
    for (const key of hashKeys.keys()) await state.storage.delete(key);
    await state.storage.delete(HOT_META_KEY);
    await state.storage.deleteAlarm();
  });
}

async function rebuild(stub: DurableObjectStub<BotState>): Promise<void> {
  await runInDurableObject(stub, async (instance: BotState, state) => {
    const phases: string[] = [];
    for (let step = 0; step < 4000; step += 1) {
      const meta = await state.storage.get(KEYWORD_CACHE_META_KEY) as StoredMeta | undefined;
      const hot = await state.storage.get(HOT_META_KEY) as { rowGen: number } | undefined;
      if (meta !== undefined && hot !== undefined && hot.rowGen === meta.rowGen) return;
      const result = await instance.compactKeywordCache();
      if (phases[phases.length - 1] !== result.phase) phases.push(result.phase);
    }
    throw new Error(`hot rebuild did not finish ${phases.slice(-8).join(",")}`);
  });
}

async function expectAuditMatches(state: DurableObjectStub<BotState>, message: string): Promise<void> {
  const audit = await state.auditKeywordSelect(query(message, "g"));
  expect(audit.memory.length).toBeGreaterThan(0);
  expect(audit.memory).toEqual(audit.sql);
  expect(audit.replies).toEqual(audit.sqlReplies);
}

/** Reads the cache using only the old version's keys, as c5b6f74 would. */
async function legacyReplies(stub: DurableObjectStub<BotState>, select: KeywordSelect): Promise<string[] | null> {
  return await runInDurableObject(stub, async (_instance, state) => {
    const meta = await state.storage.get(KEYWORD_CACHE_META_KEY) as StoredMeta & {
      ahoBytes: number;
      rowCount: number;
      emptyAnchor: boolean;
      lengths: number[];
    };
    const ahoParts: Uint8Array[] = [];
    for (let index = 0; index < meta.ahoChunks; index += 1) {
      const part = await state.storage.get(ahoChunkKey(meta.ahoGen, index));
      if (!(part instanceof ArrayBuffer)) throw new Error("aho chunk missing");
      ahoParts.push(new Uint8Array(part));
    }
    const aho = new Uint8Array(meta.ahoBytes);
    let at = 0;
    for (const part of ahoParts) {
      aho.set(part, at);
      at += part.byteLength;
    }
    const machine = decodeAho(aho);
    const base: ChunkedKeywordTable = {
      kind: "chunked",
      store: "row",
      gen: meta.rowGen,
      rowCount: meta.rowCount,
      chunkCount: meta.rowChunks,
      emptyAnchor: meta.emptyAnchor,
      lengths: meta.lengths,
      loaded: new Map(),
      rowIndex: new Map(),
    };
    for (let id = 0; id < meta.rowChunks; id += 1) {
      const raw = await state.storage.get(rowChunkKey(meta.rowGen, id));
      if (!(raw instanceof ArrayBuffer)) throw new Error("row chunk missing");
      registerChunk(base, id, decodeKeywordTable(new Uint8Array(raw)));
    }
    const hits = ahoHits(machine, select.message);
    const selected = rowsForHits(base, select.message, select, hits);
    return selectKeywordReplies(selected, select).replies;
  });
}

/** Writes a new old-format generation as c5b6f74's compaction would, leaving hot meta stale. */
async function writeLegacyGeneration(stub: DurableObjectStub<BotState>): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const current = await state.storage.get(KEYWORD_CACHE_META_KEY) as StoredMeta & { lengths: number[] };
    const gen = current.rowGen + 1;
    const ahoGen = current.ahoGen + 1;
    const stored = state.storage.sql
      .exec("SELECT id, keyword, reply FROM user_keyword ORDER BY _id")
      .toArray()
      .map((row) => {
        const keyword = String(row.keyword);
        return {
          id: typeof row.id === "string" ? row.id : null,
          keyword,
          reply: String(row.reply),
          anchor: anchorOf(keyword),
          author: null,
        };
      });
    const anchors = stored.map((row) => row.anchor);
    const aho = encodeAho(buildAho(anchors));
    const slots = Array.from({ length: 64 }, () => ({
      rows: [] as typeof stored,
      ordinals: [] as number[],
    }));
    stored.forEach((row, ordinal) => {
      const slot = slots[keywordChunk(row.anchor)];
      if (slot === undefined) throw new Error("chunk out of range");
      slot.rows.push(row);
      slot.ordinals.push(ordinal);
    });
    const parts = slots.map((slot) => encodeKeywordRows(slot.rows, slot.ordinals));
    await state.storage.put(ahoChunkKey(ahoGen, 0), aho.buffer);
    for (let index = 0; index < parts.length; index += 1) {
      await state.storage.put(rowChunkKey(gen, index), (parts[index] as Uint8Array).buffer);
    }
    await state.storage.put(KEYWORD_CACHE_META_KEY, {
      version: 4,
      ahoGen,
      ahoChunks: 1,
      ahoBytes: aho.byteLength,
      rowGen: gen,
      rowChunks: 64,
      rowBytes: parts.reduce((sum, part) => sum + part.byteLength, 0),
      rowCount: stored.length,
      anchors: new Set(anchors).size,
      emptyAnchor: false,
      lengths: [...new Set(anchors.map((anchor) => anchor.length))].sort((left, right) => left - right),
    });
  });
}

describe("keyword cold maintenance", () => {
  it("serves a cold start from the hash index without the automaton or a prefetch alarm", async () => {
    const state: DurableObjectStub<BotState> = env.BOT_STATE.get(
      env.BOT_STATE.idFromName(`maint-hash-${crypto.randomUUID()}`),
    );
    await state.putKeywords(rows("ha", 48));
    await finish(state);
    await runInDurableObject(state, (_instance, ctx) => ctx.storage.deleteAlarm());
    await spyGets(state);
    await state.measureColdRequest(query("", null), 1);
    const { keys } = await readGets(state);
    expect(keys.some((key) => key.startsWith("keyword-aho-"))).toBe(false);
    expect(keys.some((key) => key.startsWith("keyword-anchors-"))).toBe(true);
    expect(keys.filter((key) => /^keyword-hot-\d+-/.test(key))).toEqual([]);
    const alarm = await runInDurableObject(state, (_instance, ctx) => ctx.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("rebuilds a legacy cache and then reads it without the automaton", async () => {
    const prefix = "hb";
    const state: DurableObjectStub<BotState> = env.BOT_STATE.get(
      env.BOT_STATE.idFromName(`maint-legacy-${crypto.randomUUID()}`),
    );
    await state.putKeywords(rows(prefix, 48));
    await finish(state);
    await dropHot(state);
    await spyGets(state);
    await state.measureColdRequest(query(`zz${prefix}7anchorzz`, "g"), 1);
    const fallback = await readGets(state);
    expect(fallback.keys.some((key) => key.startsWith("keyword-aho-"))).toBe(true);
    expect(fallback.keys.some((key) => key.startsWith("keyword-hot-"))).toBe(true);

    await rebuild(state);
    await spyGets(state);
    await state.measureColdRequest(query(`zz${prefix}7anchorzz`, "g"), 1);
    const hot = await readGets(state);
    expect(hot.keys.some((key) => key.startsWith("keyword-aho-"))).toBe(false);
    expect(hot.keys.some((key) => key.startsWith("keyword-anchors-"))).toBe(true);
    expect(hot.keys.some((key) => key.startsWith("keyword-hot-"))).toBe(true);
    expect(hot.keys.length).toBeLessThan(10);
    await expectAuditMatches(state, `zz${prefix}7anchorzz`);
  });

  it("keeps every old-format key readable after a hot rebuild", async () => {
    const prefix = "hc";
    const state: DurableObjectStub<BotState> = env.BOT_STATE.get(
      env.BOT_STATE.idFromName(`maint-rollback-${crypto.randomUUID()}`),
    );
    await state.putKeywords(rows(prefix, 48));
    await finish(state);
    const meta = await stored(state);
    expect(meta.hot?.rowChunks).toBe(HOT_CHUNK_COUNT);
    expect(meta.hotKeys).toBe(HOT_CHUNK_COUNT);
    expect(meta.hashKeys).toBeGreaterThan(0);
    expect(meta.oldKeys).toBe(64);
    expect(meta.hot?.rowGen).toBe(meta.meta?.rowGen);

    const select = query(`${prefix}7anchor`, "g");
    expect(await legacyReplies(state, select)).toEqual([`${prefix}7`]);
    expect((await state.selectKeywordReplies(select)).replies).toEqual([`${prefix}7`]);
  });

  it("falls back when an old-version compaction leaves a new generation and then rebuilds", async () => {
    const prefix = "hd";
    const state: DurableObjectStub<BotState> = env.BOT_STATE.get(
      env.BOT_STATE.idFromName(`maint-oldgen-${crypto.randomUUID()}`),
    );
    await state.putKeywords(rows(prefix, 48));
    await finish(state);
    const before = await stored(state);
    await writeLegacyGeneration(state);
    const after = await stored(state);
    expect(after.meta?.rowGen).toBe((before.meta?.rowGen ?? 0) + 1);
    expect(after.hot?.rowGen).not.toBe(after.meta?.rowGen);

    await spyGets(state);
    await state.measureColdRequest(query(`zz${prefix}7anchorzz`, "g"), 1);
    const fallback = await readGets(state);
    expect(fallback.keys.some((key) => key.startsWith("keyword-aho-"))).toBe(true);
    expect((await state.selectKeywordReplies(query(`${prefix}7anchor`, "g"))).replies).toEqual([`${prefix}7`]);

    await rebuild(state);
    const rebuilt = await stored(state);
    expect(rebuilt.hot?.rowGen).toBe(rebuilt.meta?.rowGen);
    expect(rebuilt.oldKeys).toBe(64);
    expect(rebuilt.hotKeys).toBe(HOT_CHUNK_COUNT);
    expect(rebuilt.hashKeys).toBeGreaterThan(0);
    expect(rebuilt.scopeKeys).toBe(1);
    const audit = await state.auditKeywordSelect(query(`zz${prefix}7anchorzz`, "g"));
    expect(audit.memory).toEqual(audit.sql);
  });

  it("keeps scoped matches while filtering other scopes", async () => {
    const state: DurableObjectStub<BotState> = env.BOT_STATE.get(
      env.BOT_STATE.idFromName(`maint-scope-${crypto.randomUUID()}`),
    );
    await state.putKeywords([
      { id: "g", author: "U", keyword: "共同字", reply: "group-reply" },
      { id: "g", author: "U", keyword: "只有這裡", reply: "group-only" },
      { id: "h", author: "U", keyword: "共同字", reply: "other-reply" },
      { id: "h", author: "U", keyword: "**共同**字**", reply: "other-wild" },
    ]);
    await finish(state);
    const scoped = query("共同字", "g");
    const scopedAudit = await state.auditKeywordSelect(scoped);
    const scopedMatch = await state.keywordMatches(scoped);
    expect(selectKeywordReplies(scopedMatch.rows, scoped).replies).toEqual(scopedAudit.replies);
    expect(scopedAudit.replies).toEqual(["group-reply"]);

    const all: KeywordSelect = {
      ...scoped,
      scopeId: null,
      allReply: true,
      rng: [{ op: "choice", index: 0 }],
    };
    const allAudit = await state.auditKeywordSelect(all);
    const allMatch = await state.keywordMatches(all);
    expect(selectKeywordReplies(allMatch.rows, {
      ...all,
      rng: [{ op: "choice", index: 0 }],
    }).replies).toEqual(allAudit.replies);
    expect(allAudit.replies).not.toBeNull();

    const missing = await state.keywordMatches(query("只有這裡", "h"));
    expect(selectKeywordReplies(missing.rows, query("只有這裡", "h")).replies).toBeNull();
  });

  it("keeps hot and old keys whole across a compaction with pending writes", async () => {
    const prefix = "he";
    const state: DurableObjectStub<BotState> = env.BOT_STATE.get(
      env.BOT_STATE.idFromName(`maint-mixed-${crypto.randomUUID()}`),
    );
    const base = rows(prefix, 48);
    await state.putKeywords(base);
    await finish(state);
    await state.putKeywords(base.slice(8));
    await state.measureColdRequest(query("", null), 1);
    await runInDurableObject(state, async (instance: BotState) => {
      for (let round = 0; round < 200; round += 1) {
        await Promise.all([instance.alarm(), instance.compactKeywordCache()]);
      }
    });
    await finish(state);
    const meta = await stored(state);
    expect(meta.hot?.rowGen).toBe(meta.meta?.rowGen);
    expect(meta.hotKeys).toBe(HOT_CHUNK_COUNT);
    expect(meta.hashKeys).toBeGreaterThan(0);
    expect(meta.oldKeys).toBe(64);
    await expectAuditMatches(state, `zz${prefix}47anchorzz`);
  });
});
