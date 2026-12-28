/**
 * Markview Gen 2 (`ELECTRA-Small INT8` + compact binary SymSpell + deterministic
 * grammar rules + selective batched ELECTRA reranking), outputting Hone Compose's
 * standard `ProofreadIssue[]` with UTF-16 spans.
 */

import { hasConsecutiveSpellingErrors, type ProofreadFix, type ProofreadIssue } from "../../content/proofread-issues";
import { CompactSymSpell } from "./symspell";
import { WordPieceTokenizer } from "./wordpiece";

/** Calibrated on W&I+LOCNESS in Markview (`neural.rs`): 76.2% precision, 53.9% F0.5. */
const GRAMMAR_THRESHOLD = 0.7;
const PROPER_NOUN_SPELL_THRESHOLD = 0.55;
const LOWER_SPELL_THRESHOLD = 0.25;
const MAX_RERANK_BUDGET = 2;
const MAX_RERANK_SENT_LEN = 280;
const DENSITY_MIN_WORDS = 6;
const DENSITY_THRESHOLD = 0.6;

/** Minimal surface of an `onnxruntime-web` InferenceSession & Tensor module. */
export interface OrtTensorLike {
  readonly dims: readonly number[];
  readonly data: ArrayLike<number> | Float32Array | BigInt64Array;
  dispose?: () => void;
}

export interface OrtSessionLike {
  run(feeds: Record<string, OrtTensorLike>): Promise<Record<string, OrtTensorLike>>;
  release?: () => Promise<void>;
}

export interface OrtRuntimeLike {
  createTensor(type: "int64", data: BigInt64Array, dims: [number, number]): OrtTensorLike;
}

interface WordSpan {
  start: number;
  end: number;
  text: string;
}

/** Word spans matching English words (ASCII/Unicode letters and internal apostrophes). */
export function extractWordSpans(text: string): WordSpan[] {
  const re = /[\p{L}]+(?:['\u2019][\p{L}]+)*/gu;
  const out: WordSpan[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  return out;
}

function stableContextHash(
  ruleId: string,
  text: string,
  start: number,
  end: number,
): string {
  const ctxStart = Math.max(0, start - 16);
  const ctxEnd = Math.min(text.length, end + 16);
  const relStart = start - ctxStart;
  const relEnd = end - ctxStart;
  const flagged = text.slice(start, end).toLowerCase();
  const key = `${ruleId}:${relStart}-${relEnd}:${flagged}:${text.slice(ctxStart, ctxEnd).toLowerCase()}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `el_${(h >>> 0).toString(16)}`;
}

const SILENT_H_WORDS = new Set([
  "hour", "hours", "hourly", "honest", "honesty", "honor", "honour", "heir", "herb",
]);

function startsWithConsonantU(lower: string): boolean {
  return (
    lower.startsWith("uni") ||
    lower.startsWith("use") ||
    lower.startsWith("usu") ||
    lower.startsWith("eu") ||
    lower.startsWith("one") ||
    lower.startsWith("once")
  );
}

function isVowel(ch: string): boolean {
  return ch === "a" || ch === "e" || ch === "i" || ch === "o" || ch === "u";
}

/** High-precision deterministic rules (a/an mismatch + immediate repeated words). */
export function deterministicGrammarFix(
  word: string,
  prevWord?: string,
  nextWord?: string,
): { message: string; fixes: ProofreadFix[] } | null {
  const lower = word.toLowerCase();
  if (prevWord) {
    if (prevWord.toLowerCase() === lower && lower.length >= 2 && lower !== "that" && lower !== "had") {
      return {
        message: `Repeated word \u201C${word}\u201D.`,
        fixes: [{ label: `Remove \u201C${word}\u201D`, replacement: "" }],
      };
    }
  }
  if (nextWord) {
    const nextLower = nextWord.toLowerCase();
    const first = nextLower[0] ?? "";
    const isAsciiLetter = first >= "a" && first <= "z";
    if (lower === "an" && isAsciiLetter && !isVowel(first) && !SILENT_H_WORDS.has(nextLower)) {
      const rep = word[0] === "A" ? "A" : "a";
      return {
        message: `Use \u201C${rep}\u201D instead of \u201C${word}\u201D before \u201C${nextWord}\u201D.`,
        fixes: [{ label: rep, replacement: rep }],
      };
    }
    if (lower === "a" && isVowel(first) && !startsWithConsonantU(nextLower)) {
      const rep = word[0] === "A" ? "An" : "an";
      return {
        message: `Use \u201C${rep}\u201D instead of \u201C${word}\u201D before \u201C${nextWord}\u201D.`,
        fixes: [{ label: rep, replacement: rep }],
      };
    }
  }
  return null;
}

function shouldSkipWord(word: string, text: string, start: number, end: number): boolean {
  // Skip URL-like / code-like adjacent tokens
  const prevChar = start > 0 ? text[start - 1] : "";
  const nextChar = end < text.length ? text[end] : "";
  if (prevChar === "@" || prevChar === "#" || prevChar === "/" || nextChar === "@") return true;
  if (/\d/.test(word)) return true;

  let letterCount = 0;
  let upperCount = 0;
  let nonInitialUpper = false;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (/\p{L}/u.test(ch)) {
      letterCount++;
      const isUp = ch === ch.toUpperCase() && ch !== ch.toLowerCase();
      if (isUp) {
        upperCount++;
        if (i > 0) nonInitialUpper = true;
      }
    }
  }
  if (letterCount === 0) return true;
  if (letterCount >= 2 && upperCount === letterCount) return true; // acronyms
  if (nonInitialUpper) return true; // camelCase / brand names
  return false;
}

function isSpellDensityExcessive(issues: ProofreadIssue[], text: string): boolean {
  const words = text.match(/[\p{L}\p{N}]+/gu);
  if (!words || words.length < DENSITY_MIN_WORDS) return false;
  const spellCount = issues.filter((i) => i.kind === "spelling").length;
  return spellCount / words.length > DENSITY_THRESHOLD;
}

export class ElectraEngine {
  private readonly session: OrtSessionLike;
  private readonly ort: OrtRuntimeLike;
  private readonly tokenizer: WordPieceTokenizer;
  private readonly symspell: CompactSymSpell;

  constructor(
    session: OrtSessionLike,
    ort: OrtRuntimeLike,
    tokenizer: WordPieceTokenizer,
    symspell: CompactSymSpell,
  ) {
    this.session = session;
    this.ort = ort;
    this.tokenizer = tokenizer;
    this.symspell = symspell;
  }

  addWord(word: string): void {
    this.symspell.addWord(word);
  }

  private async runBatch(
    batch: number,
    seqLen: number,
    ids: BigInt64Array,
    mask: BigInt64Array,
    types: BigInt64Array,
  ): Promise<Float32Array | null> {
    const idsT = this.ort.createTensor("int64", ids, [batch, seqLen]);
    const maskT = this.ort.createTensor("int64", mask, [batch, seqLen]);
    const typesT = this.ort.createTensor("int64", types, [batch, seqLen]);
    let outputs: Record<string, OrtTensorLike> | null = null;
    try {
      outputs = await this.session.run({
        input_ids: idsT,
        attention_mask: maskT,
        token_type_ids: typesT,
      });
      const firstKey = Object.keys(outputs)[0];
      if (!firstKey) return null;
      const out = outputs[firstKey];
      const data = out.data;
      const total = batch * seqLen;
      if (data.length < total * 2) return null;
      const probs = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const l0 = Number(data[i * 2]);
        const l1 = Number(data[i * 2 + 1]);
        const m = l0 > l1 ? l0 : l1;
        const e0 = Math.exp(l0 - m);
        const e1 = Math.exp(l1 - m);
        probs[i] = e1 / (e0 + e1);
      }
      return probs;
    } finally {
      idsT.dispose?.();
      maskT.dispose?.();
      typesT.dispose?.();
      if (outputs) {
        for (const t of Object.values(outputs)) t.dispose?.();
      }
    }
  }

  private async rerankCandidates(
    text: string,
    spanStart: number,
    spanEnd: number,
    candidates: ProofreadFix[],
    maxAcceptProb?: number,
  ): Promise<ProofreadFix[]> {
    if (candidates.length === 0) return candidates;
    // Slice enclosing sentence so batched reranking stays tiny and fast.
    let sentStart = 0;
    for (let i = spanStart - 1; i >= 0; i--) {
      const c = text[i];
      if (c === "\n" || c === "." || c === "!" || c === "?") {
        sentStart = i + 1;
        break;
      }
    }
    while (sentStart < spanStart && /\s/.test(text[sentStart])) sentStart++;
    let sentEnd = text.length;
    for (let i = spanEnd; i < text.length; i++) {
      const c = text[i];
      if (c === "\n" || c === "." || c === "!" || c === "?") {
        sentEnd = i + 1;
        break;
      }
    }
    const sent = text.slice(sentStart, sentEnd);
    const relStart = spanStart - sentStart;
    const relEnd = spanEnd - sentStart;
    if (sent.length > MAX_RERANK_SENT_LEN || relEnd > sent.length) {
      return maxAcceptProb !== undefined ? [] : candidates;
    }

    const encs = candidates.map((fix) =>
      this.tokenizer.encode(sent.slice(0, relStart) + fix.replacement + sent.slice(relEnd)),
    );
    let maxLen = 0;
    for (const enc of encs) {
      if (enc.inputIds.length > maxLen) maxLen = enc.inputIds.length;
    }
    if (maxLen <= 2) return candidates;

    const batch = candidates.length;
    const flatIds = new BigInt64Array(batch * maxLen);
    const flatMask = new BigInt64Array(batch * maxLen);
    const flatTypes = new BigInt64Array(batch * maxLen);
    for (let b = 0; b < batch; b++) {
      const off = b * maxLen;
      flatIds.set(encs[b].inputIds, off);
      flatMask.set(encs[b].attentionMask, off);
      flatTypes.set(encs[b].tokenTypeIds, off);
    }

    const probsFlat = await this.runBatch(batch, maxLen, flatIds, flatMask, flatTypes);
    if (!probsFlat) return maxAcceptProb !== undefined ? [] : candidates;

    const scored: { combined: number; localMax: number; fix: ProofreadFix }[] = [];
    for (let b = 0; b < batch; b++) {
      const base = b * maxLen;
      const enc = encs[b];
      const candEnd = relStart + candidates[b].replacement.length;
      let localMax = 0;
      let sumP = 0;
      let cnt = 0;
      for (let ti = 0; ti < enc.offsetStarts.length; ti++) {
        const s = enc.offsetStarts[ti];
        const e = enc.offsetEnds[ti];
        if (s >= e) continue;
        const p = probsFlat[base + ti];
        sumP += p;
        cnt++;
        if (s < candEnd + 6 && e > Math.max(0, relStart - 6)) {
          if (p > localMax) localMax = p;
        }
      }
      const meanP = cnt > 0 ? sumP / cnt : 0.5;
      const combined = localMax * 0.7 + meanP * 0.25 + b * 0.04;
      scored.push({ combined, localMax, fix: candidates[b] });
    }
    scored.sort((a, b) => a.combined - b.combined);

    if (maxAcceptProb !== undefined) {
      const cap = Math.min(maxAcceptProb, 0.35);
      return scored
        .filter((s) => s.localMax < cap)
        .slice(0, 3)
        .map((s) => s.fix);
    }
    return scored.map((s) => s.fix);
  }

  private scoreChunkRanges(text: string): { start: number; end: number; enc: ReturnType<WordPieceTokenizer["encode"]> }[] {
    const out: { start: number; end: number; enc: ReturnType<WordPieceTokenizer["encode"]> }[] = [];

    const pushRange = (start: number, end: number) => {
      while (start < end && /\s/.test(text[start])) start++;
      while (end > start && /\s/.test(text[end - 1])) end--;
      if (end <= start) return;

      const enc = this.tokenizer.encode(text.slice(start, end));
      if (!enc.truncated) {
        out.push({ start, end, enc });
        return;
      }

      // Find the last clean whitespace split before the midpoint (or before truncation)
      const mid = start + Math.floor((end - start) / 2);
      let splitAt = -1;
      for (let i = mid; i > start; i--) {
        if (/\s/.test(text[i])) {
          splitAt = i;
          break;
        }
      }
      if (splitAt < 0) {
        for (let i = mid + 1; i < end; i++) {
          if (/\s/.test(text[i])) {
            splitAt = i;
            break;
          }
        }
      }
      if (splitAt > start && splitAt < end) {
        pushRange(start, splitAt);
        pushRange(splitAt + 1, end);
        return;
      }

      // Single unbroken token >510 subwords: split roughly in half so we never loop infinitely.
      if (end - start > 1) {
        pushRange(start, mid);
        pushRange(mid, end);
      } else {
        out.push({ start, end, enc });
      }
    };

    // Pre-split on sentence/paragraph breaks around ~1,500 chars so chunks stay well below 512 tokens.
    let chunkStart = 0;
    let lastBoundary = -1;
    let lastWhitespace = -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (/\s/.test(ch)) {
        lastWhitespace = i;
      }
      if (ch === "\n" || ((ch === "." || ch === "!" || ch === "?") && (i + 1 >= text.length || /\s/.test(text[i + 1])))) {
        lastBoundary = i + 1;
      }
      if (i - chunkStart >= 1500) {
        const split =
          lastBoundary > chunkStart
            ? lastBoundary
            : lastWhitespace > chunkStart
              ? lastWhitespace + 1
              : -1;
        if (split > chunkStart) {
          pushRange(chunkStart, split);
          chunkStart = split;
          lastBoundary = -1;
          lastWhitespace = -1;
        }
      }
    }
    if (chunkStart < text.length) {
      pushRange(chunkStart, text.length);
    }
    return out;
  }

  async check(
    text: string,
    opts?: { densityGuard?: boolean; isIgnoredHash?: (hash: string | undefined) => boolean },
  ): Promise<ProofreadIssue[]> {
    if (!text || !text.trim()) return [];
    const chunks = this.scoreChunkRanges(text);
    if (chunks.length === 0) return [];

    const wordSpans = extractWordSpans(text);
    if (wordSpans.length === 0) return [];

    // Compute max error probability for every word span across its enclosing chunk.
    const wordProbs = new Float32Array(wordSpans.length);
    let wordCursor = 0;
    for (const chunk of chunks) {
      const seqLen = chunk.enc.inputIds.length;
      if (seqLen <= 2) continue;
      const probs = await this.runBatch(
        1,
        seqLen,
        chunk.enc.inputIds,
        chunk.enc.attentionMask,
        chunk.enc.tokenTypeIds,
      );
      if (!probs) return [];

      while (wordCursor < wordSpans.length && wordSpans[wordCursor].end <= chunk.start) {
        wordCursor++;
      }
      let wi = wordCursor;
      while (wi < wordSpans.length && wordSpans[wi].start < chunk.end) {
        const span = wordSpans[wi];
        let maxProb = wordProbs[wi];
        for (let ti = 0; ti < chunk.enc.offsetStarts.length; ti++) {
          const s = chunk.enc.offsetStarts[ti];
          const e = chunk.enc.offsetEnds[ti];
          if (s < e) {
            const absS = chunk.start + s;
            const absE = chunk.start + e;
            if (absS < span.end && span.start < absE) {
              const p = probs[ti];
              if (p > maxProb) maxProb = p;
            }
          }
        }
        wordProbs[wi] = maxProb;
        wi++;
      }
    }

    const isIgnored = opts?.isIgnoredHash ?? (() => false);
    const issues: ProofreadIssue[] = [];
    let rerankBudget = MAX_RERANK_BUDGET;

    for (let wi = 0; wi < wordSpans.length; wi++) {
      const span = wordSpans[wi];
      if (shouldSkipWord(span.text, text, span.start, span.end)) continue;

      const maxProb = wordProbs[wi];
      const prevSpan = wi > 0 ? wordSpans[wi - 1] : undefined;
      const nextSpan = wi + 1 < wordSpans.length ? wordSpans[wi + 1] : undefined;
      const prevGapOk = !!prevSpan && /^\s+$/.test(text.slice(prevSpan.end, span.start));
      const nextGapOk = !!nextSpan && /^\s+$/.test(text.slice(span.end, nextSpan.start));
      const prevWord = prevGapOk ? prevSpan.text : undefined;
      const nextWord = nextGapOk ? nextSpan.text : undefined;

      const isUserWord = this.symspell.isUserWord(span.text);
      const isKnown = isUserWord || this.symspell.contains(span.text);
      const isCapitalized =
        span.text[0] === span.text[0].toUpperCase() && span.text[0] !== span.text[0].toLowerCase();

      if (!isKnown && span.text.length >= 2) {
        const hash = stableContextHash("spell", text, span.start, span.end);
        if (isIgnored(hash)) continue;
        const suggested = this.symspell.suggestFastContextual(
          span.text,
          prevSpan?.text,
          nextSpan?.text,
          5,
        );
        let fixes = suggested.fixes;
        const isCloseTie = suggested.isCloseTie;
        const threshold = isCapitalized ? PROPER_NOUN_SPELL_THRESHOLD : LOWER_SPELL_THRESHOLD;
        const clearTypo = !isCapitalized && fixes.length > 0;
        if (maxProb >= threshold || clearTypo) {
          if (isCloseTie && fixes.length >= 2 && rerankBudget > 0) {
            rerankBudget--;
            fixes = await this.rerankCandidates(text, span.start, span.end, fixes);
          }
          issues.push({
            start: span.start,
            end: span.end,
            kind: "spelling",
            category: "Spelling",
            message: `\u201C${span.text}\u201D may be misspelled.`,
            fixes,
            contextHash: hash,
          });
        }
      } else {
        const det = deterministicGrammarFix(span.text, prevWord, nextWord);
        if (det) {
          const isDeleteRepeat = det.fixes[0]?.replacement === "";
          const ruleId = isDeleteRepeat ? "det:repeat" : "det:a_an";
          const start = isDeleteRepeat && prevSpan && prevGapOk ? prevSpan.end : span.start;
          const hash = stableContextHash(ruleId, text, start, span.end);
          if (isIgnored(hash)) continue;
          issues.push({
            start,
            end: span.end,
            kind: "grammar",
            category: "Grammar",
            message: det.message,
            fixes: det.fixes,
            contextHash: hash,
          });
        } else if (
          !isUserWord &&
          maxProb >= GRAMMAR_THRESHOLD &&
          !(nextWord && nextWord.toLowerCase() === span.text.toLowerCase() && span.text.length >= 2)
        ) {
          const hash = stableContextHash("neural:grammar", text, span.start, span.end);
          if (isIgnored(hash)) continue;
          let fixes: ProofreadFix[] = [];
          if (rerankBudget > 0 && span.text.length >= 2) {
            const { fixes: cands } = this.symspell.suggestFastContextual(
              span.text,
              prevSpan?.text,
              nextSpan?.text,
              4,
            );
            if (cands.length > 0) {
              rerankBudget--;
              fixes = await this.rerankCandidates(text, span.start, span.end, cands, 0.35);
            }
          }
          issues.push({
            start: span.start,
            end: span.end,
            kind: "grammar",
            category: "Grammar",
            message: `Check \u201C${span.text}\u201D in this context.`,
            fixes,
            contextHash: hash,
          });
        }
      }
    }

    if (hasConsecutiveSpellingErrors(issues, text)) return [];
    if (opts?.densityGuard !== false && isSpellDensityExcessive(issues, text)) return [];
    return issues;
  }

  async dispose(): Promise<void> {
    await this.session.release?.().catch(() => {});
  }
}
