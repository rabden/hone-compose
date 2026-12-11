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

function normalizeEditorChars(text: string): string {
  return normalizeReplacementText(text).replace(/\u00a0/g, " ");
}

/** Editors disagree on blank lines and a trailing caret newline — not on words. */
export function normalizeEditorText(text: string): string {
  return normalizeEditorChars(text)
    .replace(/\n{2,}/g, "\n")
    .replace(/\n+$/g, "");
}

/** Split into text segments and the newline-run lengths between them. */
export function splitNewlineRuns(text: string): { texts: string[]; breaks: number[] } {
  const texts: string[] = [];
  const breaks: number[] = [];
  let buf = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      texts.push(buf);
      buf = "";
      let n = 1;
      while (i + 1 < text.length && text[i + 1] === "\n") {
        n++;
        i++;
      }
      breaks.push(n);
    } else {
      buf += text[i];
    }
  }
  texts.push(buf);
  return { texts, breaks };
}

/**
 * Actual may collapse blank lines (fewer newlines) but must not invent extra ones
 * or change paragraph text.
 */
export function newlineRunsLanded(actual: string, expected: string): boolean {
  const a = splitNewlineRuns(normalizeEditorChars(actual).replace(/\n+$/g, ""));
  const e = splitNewlineRuns(normalizeEditorChars(expected).replace(/\n+$/g, ""));
  if (a.texts.length !== e.texts.length) return false;
  if (!a.texts.every((part, i) => part === e.texts[i])) return false;
  for (let i = 0; i < a.breaks.length; i++) {
    if (a.breaks[i] < 1 || a.breaks[i] > e.breaks[i]) return false;
  }
  return true;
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
  if (source.slice(start, end) !== target) return null;
  if (source === currentText) return { start, end };

  // Without the original context, a different occurrence could be an edited target.
  if (fieldSnapshot === undefined || target.length === 0) return null;
  const prefix = source.slice(Math.max(0, start - 32), start);
  const suffix = source.slice(end, end + 32);
  const context = prefix + target + suffix;
  const original = start - prefix.length;
  if (source.indexOf(context) !== original ||
      source.indexOf(context, original + 1) !== -1) return null;

  const match = currentText.indexOf(context);
  if (match === -1 || currentText.indexOf(context, match + 1) !== -1) return null;
  const relocatedStart = match + prefix.length;
  const relocatedEnd = relocatedStart + target.length;
  if ((start === 0 && relocatedStart !== 0) ||
      (end === source.length && relocatedEnd !== currentText.length)) return null;
  return { start: relocatedStart, end: relocatedEnd };
}

export function isValidTextTransaction(tx: TextTransaction): boolean {
  return validSpan(tx.beforeText, tx.start, tx.end) &&
    tx.beforeText.slice(tx.start, tx.end) === tx.expectedSlice &&
    tx.replacement !== tx.expectedSlice;
}

export function isCurrentTextTransaction(tx: TextTransaction, text: string): boolean {
  return isValidTextTransaction(tx) && text === tx.beforeText;
}

export function expectedTextAfterReplace(tx: TextTransaction): string {
  return tx.beforeText.slice(0, tx.start) + tx.replacement + tx.beforeText.slice(tx.end);
}

export function verifyTextReplacement(tx: TextTransaction, text: string): boolean {
  return isValidTextTransaction(tx) && text !== tx.beforeText &&
    text === expectedTextAfterReplace(tx);
}

/**
 * The splice landed, including when the editor collapsed blank lines or dropped a
 * trailing caret newline. Extra blank lines and partial newline deletions fail.
 */
export function replacementLanded(tx: TextTransaction, text: string): boolean {
  if (!isValidTextTransaction(tx) || text === tx.beforeText) return false;
  const expected = expectedTextAfterReplace(tx);
  if (text === expected) return true;
  return newlineRunsLanded(text, expected);
}

/** Probe used when the host rewrites newlines but keeps the prose. */
export function replacementLooksApplied(tx: TextTransaction, text: string): boolean {
  if (replacementLanded(tx, text)) return true;
  if (!isValidTextTransaction(tx) || text === tx.beforeText) return false;
  const probe = tx.replacement.trim().slice(0, Math.min(48, tx.replacement.trim().length));
  if (!probe) return text.length < tx.beforeText.length;
  const old = tx.expectedSlice.trim();
  return text.includes(probe) && (!old || old === probe || !text.includes(old));
}
