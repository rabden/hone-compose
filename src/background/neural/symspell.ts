/**
 * Compact zero-object binary English SymSpell + phonetic skeleton + hashed bigram
 * dictionary, ported from Markview's `spell/symspell.rs`.
 *
 * Uses a single ArrayBuffer of TypedArray open-addressing tables (~8-10 MiB total)
 * instead of JS Map<string, number> (~36+ MiB in V8).
 */

export interface SymSpellFix {
  label: string;
  replacement: string;
}

const MAGIC = 0x4d595348; // "HSYM" LE
const VERSION = 1;
const HEADER_BYTES = 48;
const INDEXED_WORDS = 40_000;
const MAX_PHON_BUCKET = 24;
const MAX_DEL_BUCKET = 65_535;
const FNV_OFFSET_HI = 0xcbf29ce4;
const FNV_OFFSET_LO = 0x84222325;
const BIGRAM_SCALE = 20; // log10(freq + 1) * 20 -> 0..255

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function fnv1a32Bytes(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function fnv1a32Ascii(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 64-bit FNV-1a split into (hi, lo) uint32s — avoids BigInt allocations on hot paths. */
function fnv1a64Bigram(w1: string, w2: string): [number, number] {
  // Use BigInt only for exact 64-bit multiply; ~240k calls at build time, rare at runtime.
  let h = (BigInt(FNV_OFFSET_HI) << 32n) | BigInt(FNV_OFFSET_LO);
  const prime = 0x00000100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < w1.length; i++) {
    const c = w1.charCodeAt(i);
    h ^= BigInt(c >= 65 && c <= 90 ? c + 32 : c) & 0xffn;
    h = (h * prime) & mask;
  }
  h ^= 0x20n; // space separator
  h = (h * prime) & mask;
  for (let i = 0; i < w2.length; i++) {
    const c = w2.charCodeAt(i);
    h ^= BigInt(c >= 65 && c <= 90 ? c + 32 : c) & 0xffn;
    h = (h * prime) & mask;
  }
  const hi = Number((h >> 32n) & 0xffffffffn) >>> 0;
  const lo = Number(h & 0xffffffffn) >>> 0;
  return [hi === 0 && lo === 0 ? 1 : hi, lo];
}

function quantizeLogFreq(freq: number): number {
  if (!(freq > 0)) return 0;
  return Math.min(255, Math.max(1, Math.round(Math.log10(freq + 1) * BIGRAM_SCALE)));
}

/** Simple English phonetic skeleton matching Markview's common transposition/sound groups. */
export function phoneticKey(word: string): string {
  const s = word.toLowerCase();
  if (s.length < 2) return s;
  const norm = s
    .replace(/ph/g, "f")
    .replace(/ght/g, "t")
    .replace(/gh/g, "")
    .replace(/kn/g, "n")
    .replace(/wr/g, "r")
    .replace(/ck/g, "k")
    .replace(/qu/g, "kw")
    .replace(/x/g, "ks")
    .replace(/c([eiy])/g, "s$1")
    .replace(/c/g, "k")
    .replace(/z/g, "s")
    .replace(/v/g, "f")
    .replace(/j/g, "g");

  if (!norm) return "";
  let out = norm[0];
  let prev = norm[0];
  for (let i = 1; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === prev) continue;
    prev = ch;
    if (ch === "a" || ch === "e" || ch === "i" || ch === "o" || ch === "u" || ch === "y" || ch === "h" || ch === "w") {
      continue;
    }
    out += ch;
  }
  return out;
}

const QWERTY_POS: Record<string, [number, number]> = {
  q: [0, 0], w: [1, 0], e: [2, 0], r: [3, 0], t: [4, 0], y: [5, 0], u: [6, 0], i: [7, 0], o: [8, 0], p: [9, 0],
  a: [0.3, 1], s: [1.3, 1], d: [2.3, 1], f: [3.3, 1], g: [4.3, 1], h: [5.3, 1], j: [6.3, 1], k: [7.3, 1], l: [8.3, 1],
  z: [0.8, 2], x: [1.8, 2], c: [2.8, 2], v: [3.8, 2], b: [4.8, 2], n: [5.8, 2], m: [6.8, 2],
};

function keySubCost(a: string, b: string): number {
  if (a === b) return 0;
  const pa = QWERTY_POS[a];
  const pb = QWERTY_POS[b];
  if (!pa || !pb) return 1;
  const dist = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
  if (dist <= 1.25) return 0.7;
  if (dist <= 2.1) return 0.9;
  return 1;
}

/** Optimal string alignment (Damerau-Levenshtein) with QWERTY substitution weighting. */
export function qwertyEditDistance(a: string, b: string, maxDist = 2.6): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev2 = new Float32Array(n + 1);
  let prev1 = new Float32Array(n + 1);
  let curr = new Float32Array(n + 1);
  for (let j = 0; j <= n; j++) prev1[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cb = b[j - 1];
      const cost = keySubCost(ca, cb);
      let d = Math.min(prev1[j] + 1, curr[j - 1] + 1, prev1[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b[j - 2] && a[i - 2] === cb) {
        d = Math.min(d, prev2[j - 2] + 0.65); // transposition (e.g. "teh" -> "the")
      }
      curr[j] = d;
    }
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }
  return prev1[n];
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

function buildCsrTable(
  pairs: { key: number; id: number }[],
  maxBucket: number,
): {
  cap: number;
  keys: Uint32Array;
  offsets: Uint32Array;
  lens: Uint16Array;
  ids: Uint32Array;
} {
  const buckets = new Map<number, number[]>();
  for (const p of pairs) {
    let arr = buckets.get(p.key);
    if (!arr) {
      arr = [];
      buckets.set(p.key, arr);
    }
    if (arr.length < maxBucket) {
      // Avoid duplicate id right at tail
      if (arr[arr.length - 1] !== p.id) arr.push(p.id);
    }
  }
  const cap = nextPow2(Math.ceil((buckets.size + 16) * 1.35));
  const mask = cap - 1;
  const keys = new Uint32Array(cap);
  const offsets = new Uint32Array(cap);
  const lens = new Uint16Array(cap);
  let totalIds = 0;
  for (const arr of buckets.values()) totalIds += arr.length;
  const ids = new Uint32Array(totalIds);

  let cursor = 0;
  for (const [rawKey, arr] of buckets) {
    const key = rawKey === 0 ? 1 : rawKey;
    let slot = key & mask;
    while (lens[slot] !== 0) slot = (slot + 1) & mask;
    keys[slot] = key;
    offsets[slot] = cursor;
    lens[slot] = arr.length;
    for (let i = 0; i < arr.length; i++) ids[cursor++] = arr[i];
  }
  return { cap, keys, offsets, lens, ids };
}

/**
 * Compile Wolfgarbe SymSpell frequency + bigram text files into a single compact
 * binary `ArrayBuffer` (`HSYM` v1). Run once at download time or offline.
 */
export function buildSymSpellBinary(freqText: string, bigramText?: string): ArrayBuffer {
  const seen = new Set<string>();
  const words: string[] = [];
  const wordLogFreqs: number[] = [];
  const delPairs: { key: number; id: number }[] = [];
  const phonPairs: { key: number; id: number }[] = [];

  let totalBytes = 0;
  for (const rawLine of freqText.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line) continue;
    const sp = line.search(/\s/);
    const term = (sp < 0 ? line : line.slice(0, sp)).toLowerCase();
    if (!term || seen.has(term)) continue;
    const freq = sp < 0 ? 1 : Number(line.slice(sp).trim()) || 1;
    const id = words.length;
    seen.add(term);
    words.push(term);
    wordLogFreqs.push(quantizeLogFreq(freq));
    totalBytes += textEncoder.encode(term).length;

    if (id < INDEXED_WORDS && term.length >= 2 && /^[a-z]+$/.test(term)) {
      for (let i = 0; i < term.length; i++) {
        const del = term.slice(0, i) + term.slice(i + 1);
        delPairs.push({ key: fnv1a32Ascii(del), id });
      }
      const pk = phoneticKey(term);
      if (pk) phonPairs.push({ key: fnv1a32Ascii(pk), id });
    }
  }

  const wordCount = words.length;
  const wordBytes = new Uint8Array(totalBytes);
  const wordOffsets = new Uint32Array(wordCount + 1);
  const wordFreqArr = new Uint8Array(wordCount);
  const exactCap = nextPow2(Math.ceil((wordCount + 16) * 1.45));
  const exactMask = exactCap - 1;
  const exactSlots = new Uint32Array(exactCap);

  let off = 0;
  for (let i = 0; i < wordCount; i++) {
    const enc = textEncoder.encode(words[i]);
    wordOffsets[i] = off;
    wordBytes.set(enc, off);
    const h = fnv1a32Bytes(enc);
    let slot = h & exactMask;
    while (exactSlots[slot] !== 0) slot = (slot + 1) & exactMask;
    exactSlots[slot] = i + 1;
    off += enc.length;
    wordFreqArr[i] = wordLogFreqs[i];
  }
  wordOffsets[wordCount] = off;
  seen.clear();
  words.length = 0;

  const delCsr = buildCsrTable(delPairs, MAX_DEL_BUCKET);
  delPairs.length = 0;
  const phonCsr = buildCsrTable(phonPairs, MAX_PHON_BUCKET);
  phonPairs.length = 0;

  // Bigram hash table
  const bgLines = bigramText ? bigramText.split(/\r?\n/) : [];
  const bgCap = bgLines.length > 0 ? nextPow2(Math.ceil((bgLines.length + 32) * 1.35)) : 16;
  const bgMask = bgCap - 1;
  const bgHi = new Uint32Array(bgCap);
  const bgLo = new Uint32Array(bgCap);
  const bgVal = new Uint8Array(bgCap);
  for (const rawLine of bgLines) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const freq = Number(parts[2]);
    if (!(freq > 0)) continue;
    const [hi, lo] = fnv1a64Bigram(parts[0], parts[1]);
    let slot = lo & bgMask;
    while (bgVal[slot] !== 0) {
      if (bgHi[slot] === hi && bgLo[slot] === lo) break;
      slot = (slot + 1) & bgMask;
    }
    bgHi[slot] = hi;
    bgLo[slot] = lo;
    const q = quantizeLogFreq(freq);
    if (q > bgVal[slot]) bgVal[slot] = q;
  }

  // Compute aligned byte layout
  const pWordBytes = HEADER_BYTES;
  const pWordOffsets = align4(pWordBytes + wordBytes.byteLength);
  const pWordFreq = pWordOffsets + wordOffsets.byteLength;
  const pExact = align4(pWordFreq + wordFreqArr.byteLength);
  const pDelKeys = pExact + exactSlots.byteLength;
  const pDelOff = pDelKeys + delCsr.keys.byteLength;
  const pDelLen = pDelOff + delCsr.offsets.byteLength;
  const pDelIds = align4(pDelLen + delCsr.lens.byteLength);
  const pPhonKeys = pDelIds + delCsr.ids.byteLength;
  const pPhonOff = pPhonKeys + phonCsr.keys.byteLength;
  const pPhonLen = pPhonOff + phonCsr.offsets.byteLength;
  const pPhonIds = align4(pPhonLen + phonCsr.lens.byteLength);
  const pBgHi = pPhonIds + phonCsr.ids.byteLength;
  const pBgLo = pBgHi + bgHi.byteLength;
  const pBgVal = pBgLo + bgLo.byteLength;
  const totalBufBytes = align4(pBgVal + bgVal.byteLength);

  const out = new ArrayBuffer(totalBufBytes);
  const hdr = new Uint32Array(out, 0, 12);
  hdr[0] = MAGIC;
  hdr[1] = VERSION;
  hdr[2] = wordCount;
  hdr[3] = wordBytes.byteLength;
  hdr[4] = exactCap;
  hdr[5] = delCsr.cap;
  hdr[6] = delCsr.ids.byteLength >>> 2;
  hdr[7] = phonCsr.cap;
  hdr[8] = phonCsr.ids.byteLength >>> 2;
  hdr[9] = bgCap;
  hdr[10] = totalBufBytes;
  hdr[11] = 0;

  new Uint8Array(out, pWordBytes, wordBytes.byteLength).set(wordBytes);
  new Uint32Array(out, pWordOffsets, wordOffsets.length).set(wordOffsets);
  new Uint8Array(out, pWordFreq, wordFreqArr.byteLength).set(wordFreqArr);
  new Uint32Array(out, pExact, exactSlots.length).set(exactSlots);
  new Uint32Array(out, pDelKeys, delCsr.keys.length).set(delCsr.keys);
  new Uint32Array(out, pDelOff, delCsr.offsets.length).set(delCsr.offsets);
  new Uint16Array(out, pDelLen, delCsr.lens.length).set(delCsr.lens);
  new Uint32Array(out, pDelIds, delCsr.ids.length).set(delCsr.ids);
  new Uint32Array(out, pPhonKeys, phonCsr.keys.length).set(phonCsr.keys);
  new Uint32Array(out, pPhonOff, phonCsr.offsets.length).set(phonCsr.offsets);
  new Uint16Array(out, pPhonLen, phonCsr.lens.length).set(phonCsr.lens);
  new Uint32Array(out, pPhonIds, phonCsr.ids.length).set(phonCsr.ids);
  new Uint32Array(out, pBgHi, bgHi.length).set(bgHi);
  new Uint32Array(out, pBgLo, bgLo.length).set(bgLo);
  new Uint8Array(out, pBgVal, bgVal.length).set(bgVal);

  return out;
}

const KNOWN_CONTRACTIONS = new Set([
  "don't", "doesn't", "didn't", "won't", "wouldn't", "can't", "couldn't",
  "shouldn't", "isn't", "aren't", "wasn't", "weren't", "hasn't", "haven't",
  "hadn't", "mustn't", "ain't", "let's", "y'all", "o'clock",
]);

export class CompactSymSpell {
  private readonly wordBytes: Uint8Array;
  private readonly wordOffsets: Uint32Array;
  private readonly wordLogFreq: Uint8Array;
  private readonly exactSlots: Uint32Array;
  private readonly exactMask: number;
  private readonly delKeys: Uint32Array;
  private readonly delOffsets: Uint32Array;
  private readonly delLens: Uint16Array;
  private readonly delIds: Uint32Array;
  private readonly delMask: number;
  private readonly phonKeys: Uint32Array;
  private readonly phonOffsets: Uint32Array;
  private readonly phonLens: Uint16Array;
  private readonly phonIds: Uint32Array;
  private readonly phonMask: number;
  private readonly bgHi: Uint32Array;
  private readonly bgLo: Uint32Array;
  private readonly bgVal: Uint8Array;
  private readonly bgMask: number;
  private readonly userWords = new Set<string>();

  constructor(buffer: ArrayBuffer) {
    if (buffer.byteLength < HEADER_BYTES) {
      throw new Error("Invalid SymSpell binary: truncated header.");
    }
    const hdr = new Uint32Array(buffer, 0, 12);
    if (hdr[0] !== MAGIC || hdr[1] !== VERSION) {
      throw new Error("Invalid SymSpell binary: bad magic or version.");
    }
    const wordCount = hdr[2];
    const wordBytesLen = hdr[3];
    const exactCap = hdr[4];
    const delCap = hdr[5];
    const delIdsLen = hdr[6];
    const phonCap = hdr[7];
    const phonIdsLen = hdr[8];
    const bgCap = hdr[9];
    const expectedLen = hdr[10];
    if (buffer.byteLength < expectedLen) {
      throw new Error("Invalid SymSpell binary: truncated payload.");
    }

    const pWordBytes = HEADER_BYTES;
    const pWordOffsets = align4(pWordBytes + wordBytesLen);
    const pWordFreq = pWordOffsets + (wordCount + 1) * 4;
    const pExact = align4(pWordFreq + wordCount);
    const pDelKeys = pExact + exactCap * 4;
    const pDelOff = pDelKeys + delCap * 4;
    const pDelLen = pDelOff + delCap * 4;
    const pDelIds = align4(pDelLen + delCap * 2);
    const pPhonKeys = pDelIds + delIdsLen * 4;
    const pPhonOff = pPhonKeys + phonCap * 4;
    const pPhonLen = pPhonOff + phonCap * 4;
    const pPhonIds = align4(pPhonLen + phonCap * 2);
    const pBgHi = pPhonIds + phonIdsLen * 4;
    const pBgLo = pBgHi + bgCap * 4;
    const pBgVal = pBgLo + bgCap * 4;

    this.wordBytes = new Uint8Array(buffer, pWordBytes, wordBytesLen);
    this.wordOffsets = new Uint32Array(buffer, pWordOffsets, wordCount + 1);
    this.wordLogFreq = new Uint8Array(buffer, pWordFreq, wordCount);
    this.exactSlots = new Uint32Array(buffer, pExact, exactCap);
    this.exactMask = exactCap - 1;
    this.delKeys = new Uint32Array(buffer, pDelKeys, delCap);
    this.delOffsets = new Uint32Array(buffer, pDelOff, delCap);
    this.delLens = new Uint16Array(buffer, pDelLen, delCap);
    this.delIds = new Uint32Array(buffer, pDelIds, delIdsLen);
    this.delMask = delCap - 1;
    this.phonKeys = new Uint32Array(buffer, pPhonKeys, phonCap);
    this.phonOffsets = new Uint32Array(buffer, pPhonOff, phonCap);
    this.phonLens = new Uint16Array(buffer, pPhonLen, phonCap);
    this.phonIds = new Uint32Array(buffer, pPhonIds, phonIdsLen);
    this.phonMask = phonCap - 1;
    this.bgHi = new Uint32Array(buffer, pBgHi, bgCap);
    this.bgLo = new Uint32Array(buffer, pBgLo, bgCap);
    this.bgVal = new Uint8Array(buffer, pBgVal, bgCap);
    this.bgMask = bgCap - 1;
  }

  addWord(word: string): void {
    const norm = word.trim().replace(/\u2019/g, "'").toLowerCase();
    if (norm) this.userWords.add(norm);
  }

  isUserWord(word: string): boolean {
    const normalized = word.replace(/\u2019/g, "'").toLowerCase();
    if (this.userWords.has(normalized)) return true;
    if (normalized.endsWith("'s")) {
      const stem = normalized.slice(0, -2);
      if (stem && this.userWords.has(stem)) return true;
    } else if (normalized.endsWith("'")) {
      const stem = normalized.slice(0, -1);
      if (stem && this.userWords.has(stem)) return true;
    }
    return false;
  }

  private getWord(id: number): string {
    return textDecoder.decode(this.wordBytes.subarray(this.wordOffsets[id], this.wordOffsets[id + 1]));
  }

  private exactId(lower: string): number {
    const len = lower.length;
    if (len === 0) return -1;
    let h = 0x811c9dc5;
    for (let i = 0; i < len; i++) {
      const c = lower.charCodeAt(i);
      if (c > 0x7f) {
        const enc = textEncoder.encode(lower);
        const uh = fnv1a32Bytes(enc);
        let slot = uh & this.exactMask;
        while (true) {
          const v = this.exactSlots[slot];
          if (v === 0) return -1;
          const id = v - 1;
          const s = this.wordOffsets[id];
          const e = this.wordOffsets[id + 1];
          if (e - s === enc.length) {
            let ok = true;
            for (let k = 0; k < enc.length; k++) {
              if (this.wordBytes[s + k] !== enc[k]) {
                ok = false;
                break;
              }
            }
            if (ok) return id;
          }
          slot = (slot + 1) & this.exactMask;
        }
      }
      h ^= c;
      h = Math.imul(h, 0x01000193);
    }
    h >>>= 0;
    let slot = h & this.exactMask;
    while (true) {
      const v = this.exactSlots[slot];
      if (v === 0) return -1;
      const id = v - 1;
      const s = this.wordOffsets[id];
      const e = this.wordOffsets[id + 1];
      if (e - s === len) {
        let ok = true;
        for (let k = 0; k < len; k++) {
          if (this.wordBytes[s + k] !== lower.charCodeAt(k)) {
            ok = false;
            break;
          }
        }
        if (ok) return id;
      }
      slot = (slot + 1) & this.exactMask;
    }
  }

  private hasExact(lower: string): boolean {
    return this.userWords.has(lower) || this.exactId(lower) >= 0;
  }

  contains(word: string): boolean {
    const normalized = word.replace(/\u2019/g, "'").toLowerCase();
    if (this.hasExact(normalized)) return true;
    if (normalized.endsWith("'s")) {
      const stem = normalized.slice(0, -2);
      if (stem && this.hasExact(stem)) return true;
    } else if (normalized.endsWith("'")) {
      const stem = normalized.slice(0, -1);
      if (stem && this.hasExact(stem)) return true;
    }
    const ap = normalized.indexOf("'");
    if (ap > 0) {
      const left = normalized.slice(0, ap);
      const right = normalized.slice(ap + 1);
      if (
        (right === "t" || right === "re" || right === "ve" || right === "ll" || right === "d" || right === "m" || right === "s") &&
        (this.hasExact(left) || KNOWN_CONTRACTIONS.has(normalized))
      ) {
        return true;
      }
    }
    return false;
  }

  private bigramScore(w1: string, w2: string): number {
    const [hi, lo] = fnv1a64Bigram(w1, w2);
    let slot = lo & this.bgMask;
    while (true) {
      const v = this.bgVal[slot];
      if (v === 0) return 0;
      if (this.bgHi[slot] === hi && this.bgLo[slot] === lo) return v / BIGRAM_SCALE;
      slot = (slot + 1) & this.bgMask;
    }
  }

  private pushDelBucket(key: number, seen: Set<number>): void {
    const k = key === 0 ? 1 : key;
    let slot = k & this.delMask;
    while (true) {
      const len = this.delLens[slot];
      if (len === 0) return;
      if (this.delKeys[slot] === k) {
        const off = this.delOffsets[slot];
        for (let i = 0; i < len; i++) seen.add(this.delIds[off + i]);
        return;
      }
      slot = (slot + 1) & this.delMask;
    }
  }

  private pushPhonBucket(key: number, seen: Set<number>): void {
    const k = key === 0 ? 1 : key;
    let slot = k & this.phonMask;
    while (true) {
      const len = this.phonLens[slot];
      if (len === 0) return;
      if (this.phonKeys[slot] === k) {
        const off = this.phonOffsets[slot];
        for (let i = 0; i < len; i++) seen.add(this.phonIds[off + i]);
        return;
      }
      slot = (slot + 1) & this.phonMask;
    }
  }

  private collectCandidates(lower: string, includeEdit2: boolean): Set<number> {
    const seen = new Set<number>();
    if (!/^[a-z]+$/.test(lower) || lower.length > 28) return seen;

    // 1. Direct lookup if the query itself is a 1-delete of a known word (insert missing char)
    this.pushDelBucket(fnv1a32Ascii(lower), seen);

    // 2. Single deletes of query (handles 1-char deletion, substitution, transposition)
    for (let i = 0; i < lower.length; i++) {
      const del = lower.slice(0, i) + lower.slice(i + 1);
      if (del.length >= 1) {
        const id = this.exactId(del);
        if (id >= 0) seen.add(id);
        this.pushDelBucket(fnv1a32Ascii(del), seen);
      }
    }

    // 3. Phonetic skeleton bucket (catches 2-edit phonetic typos in O(1))
    const pk = phoneticKey(lower);
    if (pk) this.pushPhonBucket(fnv1a32Ascii(pk), seen);

    // 4. Lazy edit-2 only when edit-1 + phonetic yielded fewer than 3 candidates
    if (includeEdit2 && seen.size < 3 && lower.length >= 4 && lower.length <= 16) {
      const limit = 250;
      outer: for (let i = 0; i < lower.length; i++) {
        const d1 = lower.slice(0, i) + lower.slice(i + 1);
        for (let j = i; j < d1.length; j++) {
          const d2 = d1.slice(0, j) + d1.slice(j + 1);
          if (d2.length < 2) continue;
          const id = this.exactId(d2);
          if (id >= 0) seen.add(id);
          this.pushDelBucket(fnv1a32Ascii(d2), seen);
          if (seen.size >= limit) break outer;
        }
      }
    }
    return seen;
  }

  private matchCase(orig: string, candidate: string): string {
    if (!orig || !candidate) return candidate;
    if (orig.length >= 2 && orig === orig.toUpperCase() && /[A-Z]/.test(orig)) {
      return candidate.toUpperCase();
    }
    const first = orig[0];
    if (first >= "A" && first <= "Z") {
      return candidate[0].toUpperCase() + candidate.slice(1);
    }
    return candidate;
  }

  /**
   * Return top contextual spelling/real-word suggestions plus `isCloseTie`
   * (triggers selective Stage-2 batched ELECTRA reranking).
   */
  suggestFastContextual(
    word: string,
    prevWord?: string,
    nextWord?: string,
    maxResults = 5,
  ): { fixes: SymSpellFix[]; isCloseTie: boolean } {
    const lower = word.replace(/\u2019/g, "'").toLowerCase();
    const candidates = this.collectCandidates(lower, true);
    const prevLower = prevWord?.replace(/\u2019/g, "'").toLowerCase();
    const nextLower = nextWord?.replace(/\u2019/g, "'").toLowerCase();
    const maxDist = lower.length <= 4 ? 1.8 : 2.5;

    const scored: { word: string; score: number }[] = [];
    for (const id of candidates) {
      const cand = this.getWord(id);
      if (cand === lower) continue;
      const dist = qwertyEditDistance(lower, cand, maxDist);
      if (dist > maxDist) continue;
      const uniLog = this.wordLogFreq[id] / BIGRAM_SCALE; // ~0..11
      const bgPrev = prevLower ? this.bigramScore(prevLower, cand) : 0;
      const bgNext = nextLower ? this.bigramScore(cand, nextLower) : 0;
      // Lower score is better: distance dominates, unigram & bigram break ties.
      const score = dist * 3.1 - uniLog * 0.24 - (bgPrev + bgNext) * 0.28;
      scored.push({ word: cand, score });
    }

    scored.sort((a, b) => a.score - b.score);
    const top = scored.slice(0, maxResults);
    const isCloseTie = top.length >= 2 && top[1].score - top[0].score < 1.35;
    const fixes = top.map((item) => {
      const rep = this.matchCase(word, item.word);
      return { label: rep, replacement: rep };
    });
    return { fixes, isCloseTie };
  }
}
