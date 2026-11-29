import { describe, expect, it } from "vitest";
import { ahoHits, buildAho } from "../src/aho";
import {
  anchorHashHits,
  decodeAnchorHash,
  encodeAnchorHash,
  startAnchorHashBuild,
  stepAnchorHashBuild,
} from "../src/anchor-hash";

function build(anchors: string[]) {
  const job = startAnchorHashBuild(anchors);
  while (!stepAnchorHashBuild(job, 1e9)) {
    // one full pass
  }
  return decodeAnchorHash(encodeAnchorHash(job));
}

describe("anchor hash index", () => {
  it("round-trips hashes and lengths", () => {
    const index = build(["a", "ab", "你好", "😀", "a"]);
    expect(index.hashes.length).toBe(5);
    expect([...index.lengths]).toEqual([1, 2]);
    expect(index.maxLength).toBe(2);
  });

  it("finds exactly the anchors the automaton finds", () => {
    const anchors = [
      "a", "ab", "abc", "b", "bc", "你好", "你好嗎", "好", "😀", "😀x", "x😀",
      "抽", "抽卡", "卡", "★", "★☆", "longer-anchor", "longer", "αβγ", "βγ",
    ];
    const anchorSet = new Set(anchors);
    const index = build(anchors);
    const machine = buildAho(anchors);
    const messages = [
      "",
      "a",
      "zabcabcz",
      "你好嗎你好",
      "😀x😀",
      "抽卡抽卡",
      "★☆★",
      "xxlonger-anchorxx",
      "αβγδε",
      "zzzzzzzz",
      "abcabcabcabc",
    ];
    for (const message of messages) {
      const expected = new Set(ahoHits(machine, message).filter((hit) => anchorSet.has(hit)));
      const hits = anchorHashHits(index, message);
      expect(hits[0]).toBe("");
      for (const hit of hits.slice(1)) {
        expect(message.includes(hit)).toBe(true);
      }
      expect(new Set(hits.filter((hit) => anchorSet.has(hit)))).toEqual(expected);
    }
  });

  it("stays exact on a long dense message", () => {
    const anchors = ["你", "你好", "好", "嗎", "你好嗎", "天氣", "今天", "天", "氣", "如何"];
    const anchorSet = new Set(anchors);
    const index = build(anchors);
    const machine = buildAho(anchors);
    const message = "你好嗎今天天氣如何".repeat(400);
    const expected = new Set(ahoHits(machine, message).filter((hit) => anchorSet.has(hit)));
    const hits = anchorHashHits(index, message).filter((hit) => anchorSet.has(hit));
    expect(new Set(hits)).toEqual(expected);
  });

  it("ignores an empty anchor set", () => {
    const index = build([]);
    expect(anchorHashHits(index, "anything")).toEqual([""]);
    expect(anchorHashHits(index, "")).toEqual([""]);
  });
});
