import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  assessReplacement,
  canonicalizeSpaces,
  comparableText,
  isUnchangedForTransaction,
  landed,
  locateTextSpan,
  preserveEdgeWhitespace,
  type TextTransaction,
} from "../src/content/transaction-text.ts";

function tx(beforeText: string, start: number, end: number, replacement: string): TextTransaction {
  return { beforeText, start, end, replacement, expectedSlice: beforeText.slice(start, end) };
}

test("canonicalizeSpaces is length preserving and maps NBSP-like spaces", () => {
  const s = "a\u00a0b\u202fc\u2007d\u3000e";
  assert.equal(canonicalizeSpaces(s), "a b c d e");
  assert.equal(canonicalizeSpaces(s).length, s.length);
});

test("comparableText ignores zero-width chars, CRLF and line-ending spaces", () => {
  assert.equal(comparableText("a\u200b b \r\nc\ufeff  "), "a b\nc");
});

test("locateTextSpan tolerates NBSP swaps between capture and commit", () => {
  assert.deepEqual(locateTextSpan("hello\u00a0 world", 0, 12, "hello  world", "hello  world"), { start: 0, end: 12 });
  // Relocation after an unrelated edit far before the span, with NBSP in the live text.
  const head = "A header line that is long enough to stay out of the context window. ";
  const snap = head + "The quick brown fox jumps.";
  const live = "NEW " + head + "The quick\u00a0brown fox jumps.";
  const start = head.length;
  const r = locateTextSpan(live, start, start + 19, "The quick brown fox", snap);
  assert.deepEqual(r, { start: start + 4, end: start + 23 });
});

test("preserveEdgeWhitespace keeps a triple-click's trailing paragraph break", () => {
  const text = "first para\nsecond para\nthird";
  assert.deepEqual(preserveEdgeWhitespace(text, 11, 23, "Second paragraph"), { start: 11, end: 22 });
  assert.deepEqual(preserveEdgeWhitespace(text, 10, 22, "Second paragraph"), { start: 11, end: 22 });
  // A replacement that carries its own edge whitespace keeps the original span.
  assert.deepEqual(preserveEdgeWhitespace(text, 11, 23, "Second\n"), { start: 11, end: 23 });
  // Whitespace-only selection is left alone.
  assert.deepEqual(preserveEdgeWhitespace(text, 10, 11, "x"), { start: 10, end: 11 });
});

test("assessReplacement classifies landings", () => {
  const t = tx("one\ntwo\nthree", 4, 7, "TWO\n\nTWO-B");
  assert.equal(assessReplacement(t, "one\nTWO\n\nTWO-B\nthree"), "exact");
  assert.equal(assessReplacement(t, "one\nTWO\n\nTWO-B \nthree\u200b"), "equivalent");
  assert.equal(assessReplacement(t, "one\nTWO\nTWO-B\nthree\n"), "reflowed");
  assert.equal(assessReplacement(t, "one\ntwo\nthree"), "unchanged");
  assert.equal(assessReplacement(t, "one\u00a0\ntwo\nthree"), "unchanged");
  assert.equal(assessReplacement(t, "one\nTWO\nthree"), "diverged");
  assert.equal(assessReplacement(t, "one\nTWO\n\nTWO-B"), "diverged");
  assert.equal(landed("exact") && landed("equivalent") && landed("reflowed"), true);
  assert.equal(landed("unchanged") || landed("diverged"), false);
});

test("double spaces encoded as NBSP still count as an exact-equivalent landing", () => {
  const t = tx("a b", 0, 3, "x  y");
  assert.equal(assessReplacement(t, "x \u00a0y"), "equivalent");
});

test("isUnchangedForTransaction ignores NBSP swaps only", () => {
  const t = tx("a b c", 2, 3, "B");
  assert.equal(isUnchangedForTransaction(t, "a\u00a0b c"), true);
  assert.equal(isUnchangedForTransaction(t, "a B c"), false);
});
