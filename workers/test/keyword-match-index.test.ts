import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { COLD_BOT_STATE } from "../src/blob-store";
import type { BotState } from "../src/bot-state";
import {
  selectKeywordRepliesOpen,
  type KeywordSelect,
} from "../src/keywords";

const ROWS = [
  { id: "g", author: "U", keyword: "共同字", reply: "g-exact" },
  { id: "h", author: "U", keyword: "共同字", reply: "h-exact" },
  { id: "g", author: "U", keyword: "**共同**", reply: "wild" },
  { id: "h", author: "U", keyword: "@隱藏", reply: "at-reply" },
  { id: "g", author: "U", keyword: "http://x", reply: "see https://x" },
  { id: "h", author: "U", keyword: "短文", reply: "x" },
  { id: "g", author: "U", keyword: "長一點的關鍵字", reply: "long" },
  { id: "h", author: "U", keyword: "你好", reply: "hello" },
  { id: "h", author: "U", keyword: "**你好嗎**", reply: "how" },
];

const MESSAGES = ["共同字", "zzz共同zzz", "共同", "@隱藏", "http://x", "短文", "長一點的關鍵字", "你好", "你好嗎", "zzz"];

function query(message: string, excludeUrl = false): KeywordSelect {
  return {
    message,
    scopeId: null,
    allReply: true,
    excludeUrl,
    stripName: false,
    rng: [{ op: "choice", index: 0 }, { op: "choice", index: 0 }],
  };
}

async function finish(state: DurableObjectStub<BotState>): Promise<void> {
  for (let round = 0; round < 4000; round += 1) {
    const step = await state.compactKeywordCache();
    if (step.done) return;
  }
  throw new Error("compaction did not finish");
}

describe("cold all-reply match index", () => {
  const stub = env.BOT_STATE.get(env.BOT_STATE.idFromName(COLD_BOT_STATE));

  beforeEach(async () => {
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAll();
      await instance.migrate();
    });
    await stub.measureColdRequest({ ...query(""), allReply: false, rng: [] }, 1);
    const fillers = Array.from({ length: 40 }, (_, i) => ({
      id: "f",
      author: "U",
      keyword: `fill${i}anchor`,
      reply: `f${i}`,
    }));
    await stub.putKeywords([...ROWS, ...fillers]);
    await stub.upsertKeyword({
      scopeId: null,
      author: "U",
      keyword: "",
      reply: "empty",
      plus: false,
      now: "2024-01-01 00:00:00",
    });
    await finish(stub);
    await stub.measureColdRequest({
      ...query("&&&&"),
      allReply: false,
      rng: [{ op: "choice", index: 0 }],
    }, 1);
  });

  it("matches the sql rows for exact, wildcard, and filtered replies", async () => {
    for (const excludeUrl of [false, true]) {
      for (const message of MESSAGES) {
        const q = query(message, excludeUrl);
        const audit = await stub.auditKeywordSelect({ ...q, rng: [...q.rng] });
        const matched = await stub.keywordMatches({ ...q, rng: [...q.rng] });
        const fast = selectKeywordRepliesOpen(matched.rows, { ...q, rng: [...q.rng] }).replies;
        expect(fast).toEqual(audit.sqlReplies);
      }
    }
  });

  it("keeps appended delta rows after base rows and replacements in place", async () => {
    const now = "2024-01-01 00:00:00";
    await stub.upsertKeyword({
      scopeId: "g",
      author: "U",
      keyword: "共同字",
      reply: "g-replaced",
      plus: false,
      now,
    });
    await stub.upsertKeyword({
      scopeId: "z",
      author: "U",
      keyword: "共同字",
      reply: "z-new",
      plus: false,
      now,
    });
    await stub.measureColdRequest({
      ...query("&&&&"),
      allReply: false,
      rng: [{ op: "choice", index: 0 }],
    }, 1);
    const base = query("共同字");
    const exactCount = (await stub.keywordRows(base)).filter((row) => row.keyword === "共同字").length;
    expect(exactCount).toBeGreaterThan(1);
    const chosen = { ...base, rng: [{ op: "choice" as const, index: exactCount - 1 }] };
    const audit = await stub.auditKeywordSelect({ ...chosen, rng: [...chosen.rng] });
    const matched = await stub.keywordMatches({ ...chosen, rng: [...chosen.rng] });
    expect(selectKeywordRepliesOpen(matched.rows, { ...chosen, rng: [...chosen.rng] }).replies)
      .toEqual(audit.sqlReplies);
    expect(audit.sqlReplies).toEqual(["z-new"]);
  });

  it("uses hit groups for few hits", async () => {
    const seen: string[][] = [];
    await spy(stub, seen);
    const matched = await stub.keywordMatches(query("zzz共同zzz"));
    expect(matched.rows.length).toBeGreaterThan(0);
    const flat = seen.flat();
    expect(flat.some((key) => key.startsWith("keyword-match-"))).toBe(false);
    expect(flat.filter((key) => key.startsWith("keyword-hot-")).length).toBeGreaterThan(0);
  });

  it("uses the match index for many hits and loads only the winner chunk", async () => {
    const chars = Array.from({ length: 70 }, (_, i) => String.fromCharCode(0x4e00 + i));
    const rows = [
      ...chars.map((text, i) => ({ id: "m", author: "U", keyword: text, reply: `r${i}` })),
      { id: "m", author: "U", keyword: "甲乙", reply: "ab" },
      { id: "m", author: "U", keyword: "乙丙", reply: "bc" },
      { id: "m", author: "U", keyword: "甲乙丙", reply: "abc" },
    ];
    await stub.putKeywords(rows);
    await finish(stub);
    await stub.measureColdRequest({
      ...query("&&&&"),
      allReply: false,
      rng: [{ op: "choice", index: 0 }],
    }, 1);
    const seen: string[][] = [];
    await spy(stub, seen);
    const message = `甲乙丙${chars.join("")}`;
    const matched = await stub.keywordMatches(query(message));
    expect(matched.rows.length).toBeGreaterThan(0);
    const flat = seen.flat();
    expect(flat.some((key) => key.startsWith("keyword-match-"))).toBe(true);
    expect(flat.filter((key) => key.startsWith("keyword-hot-"))).toHaveLength(1);
  });
});

async function spy(stub: DurableObjectStub<BotState>, seen: string[][]): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    const get = state.storage.get.bind(state.storage);
    state.storage.get = (async (key: string | string[]) => {
      seen.push(Array.isArray(key) ? [...key] : [key]);
      return (get as (key: string | string[]) => Promise<unknown>)(key);
    }) as typeof state.storage.get;
  });
}
