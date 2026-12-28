export interface TextTransaction {
  beforeText: string;
  start: number;
  end: number;
  replacement: string;
  expectedSlice: string;
}

function validSpan(text: string, start: number, end: number): boolean {
  return Number.isInteger(start) && Number.isInteger(end) &&
    start >= 0 && end >= start && end <= text.length;
}

export function normalizeReplacementText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Length-preserving canonical form: every space-like character becomes a plain
 * space. Editors routinely swap NBSP and space (Chrome's own editing code does it
 * to keep whitespace visible), so offsets stay valid while comparisons ignore it.
 */
export function canonicalizeSpaces(text: string): string {
  return text.replace(/[\u00a0\u2007\u202f\u3000]/g, " ");
}

/**
 * Comparison form for "did the edit land": length-changing normalizations an editor
 * may apply without changing what the user reads. Zero-width characters vanish,
 * line-ending spaces are dropped (a trailing space before a break is invisible), and
 * CRLF/CR become LF.
 */
export function comparableText(text: string): string {
  return canonicalizeSpaces(text.replace(/\r\n?/g, "\n"))
    .replace(/\u200b|\u200c|\u200d|\u2060|\ufeff/g, "")
    .replace(/ +(?=\n|$)/g, "");
}

/** Split text into non-newline segments and the lengths of newline runs between them. */
function splitNewlineRuns(text: string): { texts: string[]; breaks: number[] } {
  const texts: string[] = [];
  const breaks: number[] = [];
  let buf = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      texts.push(buf);
      buf = "";
      let count = 1;
      while (i + 1 < text.length && text[i + 1] === "\n") {
        count++;
        i++;
      }
      breaks.push(count);
    } else {
      buf += text[i];
    }
  }
  texts.push(buf);
  return { texts, breaks };
}

export function locateTextSpan(
  currentText: string,
  start: number,
  end: number,
  expectedText?: string,
  fieldSnapshot?: string,
): { start: number; end: number } | null {
  const source = fieldSnapshot ?? currentText;
  if (!validSpan(source, start, end)) return null;
  const target = expectedText ?? source.slice(start, end);
  if (canonicalizeSpaces(source.slice(start, end)) !== canonicalizeSpaces(target)) return null;
  if (source === currentText) return { start, end };
  // NBSP <-> space swaps keep every offset valid.
  if (canonicalizeSpaces(source) === canonicalizeSpaces(currentText)) return { start, end };

  // Without the original context, a different occurrence could be an edited target.
  if (fieldSnapshot === undefined || target.length === 0) return null;
  const src = canonicalizeSpaces(source);
  const cur = canonicalizeSpaces(currentText);
  const prefix = src.slice(Math.max(0, start - 32), start);
  const suffix = src.slice(end, end + 32);
  const context = prefix + canonicalizeSpaces(target) + suffix;
  const original = start - prefix.length;
  if (src.indexOf(context) !== original ||
      src.indexOf(context, original + 1) !== -1) return null;

  const match = cur.indexOf(context);
  if (match === -1 || cur.indexOf(context, match + 1) !== -1) return null;
  const relocatedStart = match + prefix.length;
  const relocatedEnd = relocatedStart + target.length;
  if ((start === 0 && relocatedStart !== 0) ||
      (end === source.length && relocatedEnd !== currentText.length)) return null;
  return { start: relocatedStart, end: relocatedEnd };
}

/**
 * Keep the user's surrounding whitespace when the model drops it. AI output is
 * trimmed, but a triple-click or a sloppy drag selects the trailing paragraph break
 * (and sometimes the leading one); replacing those would merge paragraphs. The
 * span shrinks to exclude edge whitespace the replacement does not itself carry.
 */
export function preserveEdgeWhitespace(
  text: string,
  start: number,
  end: number,
  replacement: string,
): { start: number; end: number } {
  let s = start;
  let e = end;
  const slice = text.slice(s, e);
  if (!slice.trim()) return { start, end };
  if (!/\s$/.test(replacement)) {
    const trailing = /\s+$/.exec(slice);
    if (trailing) e -= trailing[0].length;
  }
  if (!/^\s/.test(replacement)) {
    const leading = /^\s+/.exec(slice);
    if (leading) s += leading[0].length;
  }
  return { start: s, end: e };
}

export function isValidTextTransaction(tx: TextTransaction): boolean {
  return validSpan(tx.beforeText, tx.start, tx.end) &&
    tx.beforeText.slice(tx.start, tx.end) === tx.expectedSlice &&
    tx.replacement !== tx.expectedSlice;
}

export function isCurrentTextTransaction(tx: TextTransaction, text: string): boolean {
  return isValidTextTransaction(tx) && text === tx.beforeText;
}

/** Same as isCurrentTextTransaction, but NBSP/space swaps do not count as edits. */
export function isUnchangedForTransaction(tx: TextTransaction, text: string): boolean {
  return isValidTextTransaction(tx) &&
    canonicalizeSpaces(text) === canonicalizeSpaces(tx.beforeText);
}

export function expectedTextAfterReplace(tx: TextTransaction): string {
  return tx.beforeText.slice(0, tx.start) + tx.replacement + tx.beforeText.slice(tx.end);
}

export function verifyTextReplacement(tx: TextTransaction, text: string): boolean {
  return isValidTextTransaction(tx) && text !== tx.beforeText &&
    text === expectedTextAfterReplace(tx);
}

/**
 * How a field's text relates to a transaction after a commit attempt.
 * - exact:      byte-identical to the expected text
 * - equivalent: identical once benign editor normalization is ignored (NBSP, zero-width
 *               characters, invisible line-ending spaces)
 * - reflowed:   same text segments and untouched content outside the span, with blank
 *               lines collapsed or layout edge newlines added/dropped. Rejects merged
 *               paragraphs, extra blank lines, and partial whitespace deletions.
 * - unchanged:  nothing happened (safe to try another strategy)
 * - diverged:   something else happened (partial or foreign edit; never retry blindly)
 */
export type LandingState = "exact" | "equivalent" | "reflowed" | "unchanged" | "diverged";

export function assessReplacement(tx: TextTransaction, text: string): LandingState {
  if (!isValidTextTransaction(tx)) return "diverged";
  const expected = expectedTextAfterReplace(tx);
  if (text === expected) return "exact";
  if (comparableText(text) === comparableText(expected)) return "equivalent";
  if (comparableText(text) === comparableText(tx.beforeText)) return "unchanged";
  if (reflowed(tx, text)) return "reflowed";
  return "diverged";
}

export function landed(state: LandingState): boolean {
  return state === "exact" || state === "equivalent" || state === "reflowed";
}

/**
 * Accepts benign block-editor reflows only: blank-line runs may collapse (never
 * grow or disappear into a merged paragraph), and field-edge empty paragraphs
 * (leading/trailing newlines) may be added or dropped. Pure whitespace edits
 * must match exactly or equivalently.
 */
function reflowed(tx: TextTransaction, text: string): boolean {
  if (!tx.expectedSlice.trim() && !tx.replacement.trim()) return false;
  const expected = comparableText(expectedTextAfterReplace(tx)).replace(/^\n+|\n+$/g, "");
  const cur = comparableText(text).replace(/^\n+|\n+$/g, "");
  const e = splitNewlineRuns(expected);
  const a = splitNewlineRuns(cur);
  if (a.texts.length !== e.texts.length) return false;
  if (!a.texts.every((segment, i) => segment === e.texts[i])) return false;
  for (let i = 0; i < a.breaks.length; i++) {
    if (a.breaks[i] < 1 || a.breaks[i] > e.breaks[i]) return false;
  }
  return true;
}
