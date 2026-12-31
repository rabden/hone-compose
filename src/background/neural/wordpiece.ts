/**
 * Zero-dependency uncased WordPiece tokenizer compatible with ELECTRA/BERT
 * `vocab.txt` files, tracking exact UTF-16 code-unit offsets into JS strings.
 */

const CLS_TOKEN = "[CLS]";
const SEP_TOKEN = "[SEP]";
const UNK_TOKEN = "[UNK]";
const MAX_INPUT_CHARS_PER_WORD = 100;

export interface WordPieceEncoding {
  inputIds: BigInt64Array;
  attentionMask: BigInt64Array;
  tokenTypeIds: BigInt64Array;
  /** UTF-16 [start, end) ranges in the original string (0,0 for [CLS]/[SEP]). */
  offsetStarts: Int32Array;
  offsetEnds: Int32Array;
  truncated: boolean;
}

function isControl(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  return (code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
}

function isBertPunctuation(code: number): boolean {
  if (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  ) {
    return true;
  }
  return (
    code === 0x2018 || code === 0x2019 || // ‘ ’
    code === 0x201c || code === 0x201d || // “ ”
    code === 0x2014 || code === 0x2013 || // — –
    code === 0x2026 || // …
    code === 0x00ab || code === 0x00bb || // « »
    code === 0x00b7 || code === 0x2022    // · •
  );
}

function isWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

function normalizeUncased(raw: string): string {
  // Fast path: pure ASCII
  let pureAscii = true;
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) > 0x7f) {
      pureAscii = false;
      break;
    }
  }
  if (pureAscii) return raw.toLowerCase();
  return raw
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export class WordPieceTokenizer {
  private readonly vocab: Map<string, number>;
  private readonly clsId: number;
  private readonly sepId: number;
  private readonly unkId: number;
  private readonly maxLen: number;

  constructor(vocabText: string, maxLen = 512) {
    const vocab = new Map<string, number>();
    const lines = vocabText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const tok = lines[i];
      if (tok) vocab.set(tok, i);
    }
    this.vocab = vocab;
    this.clsId = vocab.get(CLS_TOKEN) ?? 101;
    this.sepId = vocab.get(SEP_TOKEN) ?? 102;
    this.unkId = vocab.get(UNK_TOKEN) ?? 100;
    this.maxLen = maxLen;
  }

  encode(text: string): WordPieceEncoding {
    const ids: number[] = [this.clsId];
    const starts: number[] = [0];
    const ends: number[] = [0];
    const limit = Math.max(2, this.maxLen - 1);

    let truncated = false;
    let wordStart = -1;
    const flushSpan = (s: number, e: number) => {
      if (e <= s) return;
      const norm = normalizeUncased(text.slice(s, e));
      if (!norm) return;
      if (ids.length >= limit) {
        truncated = true;
        return;
      }
      if (norm.length > MAX_INPUT_CHARS_PER_WORD) {
        ids.push(this.unkId);
        starts.push(s);
        ends.push(e);
        return;
      }

      const subIds: number[] = [];
      let isBad = false;
      let start = 0;
      while (start < norm.length) {
        let end = norm.length;
        let found: number | undefined;
        while (start < end) {
          const piece = start > 0 ? "##" + norm.slice(start, end) : norm.slice(start, end);
          const id = this.vocab.get(piece);
          if (id !== undefined) {
            found = id;
            break;
          }
          end--;
        }
        if (found === undefined) {
          isBad = true;
          break;
        }
        subIds.push(found);
        start = end;
      }

      if (isBad) {
        ids.push(this.unkId);
        starts.push(s);
        ends.push(e);
      } else {
        for (const id of subIds) {
          if (ids.length >= limit) {
            truncated = true;
            break;
          }
          ids.push(id);
          starts.push(s);
          ends.push(e);
        }
      }
    };

    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      const ch = text.slice(i, i + step);
      if (isWhitespace(ch) || isControl(cp)) {
        if (wordStart >= 0) {
          flushSpan(wordStart, i);
          wordStart = -1;
        }
      } else if (isBertPunctuation(cp)) {
        if (wordStart >= 0) {
          flushSpan(wordStart, i);
          wordStart = -1;
        }
        flushSpan(i, i + step);
      } else {
        if (ids.length >= limit) {
          truncated = true;
          break;
        }
        if (wordStart < 0) wordStart = i;
      }
      i += step;
    }
    if (wordStart >= 0) {
      flushSpan(wordStart, text.length);
    }

    ids.push(this.sepId);
    starts.push(0);
    ends.push(0);

    const n = ids.length;
    const inputIds = new BigInt64Array(n);
    const attentionMask = new BigInt64Array(n);
    const tokenTypeIds = new BigInt64Array(n);
    const offsetStarts = new Int32Array(n);
    const offsetEnds = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      inputIds[i] = BigInt(ids[i]);
      attentionMask[i] = 1n;
      offsetStarts[i] = starts[i];
      offsetEnds[i] = ends[i];
    }

    return { inputIds, attentionMask, tokenTypeIds, offsetStarts, offsetEnds, truncated };
  }
}
