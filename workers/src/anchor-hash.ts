/**
 * Compact anchor index: a sorted 32-bit polynomial-hash array plus the
 * distinct UTF-16 anchor lengths. The 1.29 MB automaton and its fail links are
 * only needed for substring search; 99 KB of hashes answer the same question
 * when false positives are harmless (a hit whose text is not an anchor finds
 * no row group). The cold path reads this instead of the automaton.
 */

const BASE = 0x01000193;
const VERSION = 1;
const HEADER = 16;
/** 2^19 bits (64 KB) keeps a 5,000-char scan near 2 ms; binary search alone is ~9 ms. */
const FILTER_BITS = 19;
const FILTER_WORDS = (1 << FILTER_BITS) / 32;
/**
 * First-two-unit bitmap. Anchors of length 2+ can only match where the
 * message pair is one an anchor starts with; on common CJK text that rejects
 * ~95% of positions, so the length loop runs far fewer times. The trailer is
 * appended after the version-1 payload, which old readers ignore.
 */
const PAIR_BITS = 18;
const PAIR_WORDS = (1 << PAIR_BITS) / 32;
const TRAILER_MAGIC = 0x32425250;
const TRAILER_BYTES = 8 + PAIR_WORDS * 4;
const POW: number[] = [1];

export interface AnchorHashIndex {
  hashes: Uint32Array;
  lengths: Uint16Array;
  filter: Uint32Array;
  /** Null for a version-1 blob written before the pair trailer existed. */
  pairs: Uint32Array | null;
  maxLength: number;
}

export interface AnchorHashBuild {
  anchors: readonly string[];
  hashes: Uint32Array;
  lengths: Set<number>;
  filter: Uint32Array;
  pairs: Uint32Array;
  at: number;
  sorted: boolean;
}

export function startAnchorHashBuild(anchors: readonly string[]): AnchorHashBuild {
  return {
    anchors,
    hashes: new Uint32Array(anchors.length),
    lengths: new Set(),
    filter: new Uint32Array(FILTER_WORDS),
    pairs: new Uint32Array(PAIR_WORDS),
    at: 0,
    sorted: false,
  };
}

export function stepAnchorHashBuild(build: AnchorHashBuild, budgetMs: number): boolean {
  const start = performance.now();
  while (build.at < build.anchors.length && performance.now() - start < budgetMs) {
    const anchor = build.anchors[build.at] ?? "";
    const hash = hashText(anchor);
    build.hashes[build.at] = hash;
    const bit = hash & ((1 << FILTER_BITS) - 1);
    build.filter[bit >>> 5] = (build.filter[bit >>> 5] ?? 0) | (1 << (bit & 31));
    if (anchor.length >= 2) {
      const pairBit = pairKey(anchor.charCodeAt(0), anchor.charCodeAt(1));
      build.pairs[pairBit >>> 5] = (build.pairs[pairBit >>> 5] ?? 0) | (1 << (pairBit & 31));
    }
    build.lengths.add(anchor.length);
    build.at += 1;
  }
  if (build.at < build.anchors.length) return false;
  if (!build.sorted) {
    // shortcut: one numeric sort per rebuild; ~2-4 ms at 24k anchors. Split or
    // radix-sort if the anchor set grows past a few hundred thousand.
    build.hashes.sort();
    build.sorted = true;
  }
  return true;
}

export function encodeAnchorHash(build: AnchorHashBuild): Uint8Array {
  const lengths = Uint16Array.from([...build.lengths].sort((left, right) => left - right));
  const filter = new Uint8Array(build.filter.buffer, build.filter.byteOffset, build.filter.byteLength);
  const hashes = new Uint8Array(build.hashes.buffer, build.hashes.byteOffset, build.hashes.byteLength);
  const baseLength = HEADER + filter.byteLength + hashes.byteLength + lengths.byteLength;
  const trailerAt = (baseLength + 3) & ~3;
  const bytes = new Uint8Array(trailerAt + TRAILER_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, VERSION, true);
  view.setUint32(4, build.hashes.length, true);
  view.setUint32(8, lengths.length, true);
  view.setUint32(12, build.filter.length, true);
  bytes.set(filter, HEADER);
  bytes.set(hashes, HEADER + filter.byteLength);
  bytes.set(new Uint8Array(lengths.buffer, lengths.byteOffset, lengths.byteLength), HEADER + filter.byteLength + hashes.byteLength);
  view.setUint32(trailerAt, TRAILER_MAGIC, true);
  view.setUint32(trailerAt + 4, PAIR_WORDS, true);
  const pairs = new Uint8Array(build.pairs.buffer, build.pairs.byteOffset, build.pairs.byteLength);
  bytes.set(pairs, trailerAt + 8);
  return bytes;
}

function pairKey(first: number, second: number): number {
  return (Math.imul(first, 0x9e3779b1) ^ Math.imul(second, 0x85ebca6b)) >>> (32 - PAIR_BITS);
}

export function decodeAnchorHash(bytes: Uint8Array): AnchorHashIndex {
  if (bytes.byteLength < HEADER) throw new TypeError("anchor hash blob is short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== VERSION) throw new TypeError("anchor hash blob version");
  const count = view.getUint32(4, true);
  const lengthCount = view.getUint32(8, true);
  const filterWords = view.getUint32(12, true);
  if (count > 4_000_000 || lengthCount > 1024 || filterWords !== FILTER_WORDS) {
    throw new TypeError("anchor hash blob size");
  }
  const filterAt = bytes.byteOffset + HEADER;
  const hashAt = filterAt + filterWords * 4;
  const lengthAt = hashAt + count * 4;
  if (lengthAt + lengthCount * 2 > bytes.byteOffset + bytes.byteLength) {
    throw new TypeError("anchor hash blob was truncated");
  }
  if (hashAt % 4 !== 0) throw new TypeError("anchor hash blob was misaligned");
  const filter = new Uint32Array(bytes.buffer, filterAt, filterWords);
  const hashes = new Uint32Array(bytes.buffer, hashAt, count);
  const lengths = new Uint16Array(bytes.buffer, lengthAt, lengthCount);
  const trailerAt = (lengthAt + lengthCount * 2 + 3) & ~3;
  let pairs: Uint32Array | null = null;
  if (trailerAt + TRAILER_BYTES <= bytes.byteOffset + bytes.byteLength
    && view.getUint32(trailerAt, true) === TRAILER_MAGIC
    && view.getUint32(trailerAt + 4, true) === PAIR_WORDS) {
    pairs = new Uint32Array(bytes.buffer, trailerAt + 8, PAIR_WORDS);
  }
  let maxLength = 0;
  for (let i = 0; i < lengths.length; i += 1) {
    const length = lengths[i] ?? 0;
    if (length > maxLength) maxLength = length;
  }
  return { hashes, lengths, filter, pairs, maxLength };
}

export function hashText(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (Math.imul(hash, BASE) + text.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/**
 * Every anchor that occurs in `message`, as message slices (the same strings
 * ahoHits returns). A hash collision can add a slice that is not an anchor;
 * that extra hit finds no row group and is dropped later.
 */
export function anchorHashHits(index: AnchorHashIndex, message: string): string[] {
  if (index.pairs === null) return legacyAnchorHashHits(index, message);
  const hits = [""];
  const n = message.length;
  if (n === 0 || index.hashes.length === 0) return hits;
  const maxLength = Math.min(index.maxLength, n);
  for (let length = POW.length; length <= maxLength; length += 1) {
    POW.push(Math.imul(POW[length - 1] ?? 1, BASE) >>> 0);
  }
  const prefix = new Uint32Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    prefix[i + 1] = (Math.imul(prefix[i] ?? 0, BASE) + message.charCodeAt(i)) >>> 0;
  }
  const lengths = index.lengths;
  const pairs = index.pairs;
  const found = new Set<string>();
  // Length 1 has no pair to filter on.
  let at = 0;
  if (lengths[0] === 1) {
    const power = POW[1] ?? BASE;
    for (let i = 0; i < n; i += 1) {
      const hash = ((prefix[i + 1] ?? 0) - Math.imul(prefix[i] ?? 0, power)) >>> 0;
      const bit = hash & ((1 << FILTER_BITS) - 1);
      if (((index.filter[bit >>> 5] ?? 0) & (1 << (bit & 31))) === 0) continue;
      if (!contains(index.hashes, hash)) continue;
      found.add(message[i] ?? "");
    }
    at = 1;
  }
  for (let i = 0; i + 1 < n; i += 1) {
    const pairBit = pairKey(message.charCodeAt(i), message.charCodeAt(i + 1));
    if (((pairs[pairBit >>> 5] ?? 0) & (1 << (pairBit & 31))) === 0) continue;
    const remaining = n - i;
    for (let k = at; k < lengths.length; k += 1) {
      const length = lengths[k] ?? 0;
      if (length < 2) continue;
      if (length > remaining) break;
      const hash = ((prefix[i + length] ?? 0) - Math.imul(prefix[i] ?? 0, POW[length] ?? 1)) >>> 0;
      const bit = hash & ((1 << FILTER_BITS) - 1);
      if (((index.filter[bit >>> 5] ?? 0) & (1 << (bit & 31))) === 0) continue;
      if (!contains(index.hashes, hash)) continue;
      found.add(message.slice(i, i + length));
    }
  }
  for (const hit of found) hits.push(hit);
  return hits;
}

/** Version-1 blobs (no pair trailer): keep the pre-filter loop unchanged. */
function legacyAnchorHashHits(index: AnchorHashIndex, message: string): string[] {
  const hits = [""];
  const n = message.length;
  if (n === 0 || index.hashes.length === 0) return hits;
  const maxLength = Math.min(index.maxLength, n);
  for (let length = POW.length; length <= maxLength; length += 1) {
    POW.push(Math.imul(POW[length - 1] ?? 1, BASE) >>> 0);
  }
  const prefix = new Uint32Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    prefix[i + 1] = (Math.imul(prefix[i] ?? 0, BASE) + message.charCodeAt(i)) >>> 0;
  }
  const found = new Set<string>();
  for (let at = 0; at < index.lengths.length; at += 1) {
    const length = index.lengths[at] ?? 0;
    if (length === 0 || length > maxLength) continue;
    const power = POW[length] ?? 1;
    const end = n - length;
    for (let i = 0; i <= end; i += 1) {
      const hash = ((prefix[i + length] ?? 0) - Math.imul(prefix[i] ?? 0, power)) >>> 0;
      const bit = hash & ((1 << FILTER_BITS) - 1);
      if (((index.filter[bit >>> 5] ?? 0) & (1 << (bit & 31))) === 0) continue;
      if (!contains(index.hashes, hash)) continue;
      found.add(message.slice(i, i + length));
    }
  }
  for (const hit of found) hits.push(hit);
  return hits;
}

function contains(sorted: Uint32Array, hash: number): boolean {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const value = sorted[mid] ?? 0;
    if (value < hash) low = mid + 1;
    else high = mid;
  }
  return low < sorted.length && sorted[low] === hash;
}
