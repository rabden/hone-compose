/**
 * Background Harper lint pipeline: computes context hashes, drops persistently
 * ignored lints, and converts the rest to serializable issues for the page.
 */

import type { Linter } from "harper.js";
import {
  harperLintsToIssues,
  hasConsecutiveSpellingErrors,
  looksLikeNonEnglish,
  type ProofreadIssue,
  type RawLint,
} from "./proofread-issues";
import {
  getDictionaryWords,
  isIgnoredHash,
  loadProofreadState,
} from "./proofread-dictionary";

const configuredLinters = new WeakSet<Linter>();

// Harper 2.0.0 builds a Levenshtein distance-4 automaton for unknown words;
// a single 30+ char token permanently spikes WASM linear memory by +96–296 MB
// and stalls for 1.5s+. Replace >28-char letter/apostrophe runs with equal-length
// spaces so UTF-16 offsets stay 1:1 while preserving real words up to
// "antidisestablishmentarianism" (28 chars).
const LONG_WORD_RE = /[\p{L}']{29,}/gu;

export function maskLongWordsWithRanges(text: string): {
  text: string;
  maskedRanges: { start: number; end: number }[];
} {
  const maskedRanges: { start: number; end: number }[] = [];
  const masked = text.replace(LONG_WORD_RE, (match, offset: number) => {
    maskedRanges.push({ start: offset, end: offset + match.length });
    return " ".repeat(match.length);
  });
  return { text: masked, maskedRanges };
}

export function maskLongWords(text: string): string {
  return maskLongWordsWithRanges(text).text;
}

export async function ensureProofreadRules(linter: Linter): Promise<void> {
  if (configuredLinters.has(linter)) return;
  if (typeof linter.getLintConfig === "function" && typeof linter.setLintConfig === "function") {
    const config = await linter.getLintConfig();
    if (config && config.LongSentences !== false) {
      // Disable Harper's built-in LongSentences rule at lint time so its
      // whole-sentence Readability span cannot wipe out inner spelling/grammar lints.
      await linter.setLintConfig({ ...config, LongSentences: false });
    }
  }
  configuredLinters.add(linter);
}

/** Lint text into positioned issues, honoring the personal dictionary and
 *  the persistent ignore list. The density guard is a fallback for text whose
 *  language could not be confidently detected; confident English skips it. */
export async function runHarperLint(
  linter: Linter,
  text: string,
  options?: {
    densityGuard?: boolean;
    isIgnoredHash?: (hash: string | undefined) => boolean;
    skipLoadState?: boolean;
  },
): Promise<ProofreadIssue[]> {
  await ensureProofreadRules(linter);
  if (!options?.skipLoadState) {
    await loadProofreadState();
  }
  const checkIgnored = options?.isIgnoredHash ?? isIgnoredHash;
  const { text: lintText, maskedRanges } = maskLongWordsWithRanges(text);

  const lints = await linter.lint(lintText, { language: "plaintext" });
  if (!lints || lints.length === 0) return [];

  const raw: RawLint[] = [];
  for (const lint of lints) {
    try {
      // Harper already exposes UTF-16 spans, including after astral/ZWJ characters.
      const span = lint.span();
      let offsets: { start: number; end: number };
      try {
        offsets = { start: span.start, end: span.end };
      } finally {
        if (typeof span.free === "function") span.free();
      }
      // Drop artificial whitespace/formatting lints induced by masking >28-char tokens.
      if (maskedRanges.some((r) => r.start < offsets.end && offsets.start < r.end)) {
        continue;
      }

      let contextHash: string | undefined;
      try {
        contextHash = String(await linter.contextHash(text, lint));
      } catch {
        contextHash = undefined;
      }
      if (checkIgnored(contextHash)) continue;

      const suggestions = lint.suggestions().map((s) => {
        try {
          return {
            kind: s.kind() as number,
            replacementText: s.get_replacement_text(),
          };
        } finally {
          if (typeof s.free === "function") s.free();
        }
      });
      raw.push({
        span: offsets,
        lintKind: lint.lint_kind(),
        message: lint.message(),
        problemText: lint.get_problem_text(),
        suggestions,
        ...(contextHash ? { contextHash } : {}),
      });
    } finally {
      if (typeof lint.free === "function") lint.free();
    }
  }

  const issues = harperLintsToIssues(raw, text);
  // A run of consecutive misspellings is never English, whatever the
  // script-based language detector guesses for Latin characters.
  if (hasConsecutiveSpellingErrors(issues, text)) return [];
  if (options?.densityGuard !== false && looksLikeNonEnglish(issues, text)) return [];
  return issues;
}

/** Feed the persisted personal dictionary and rule tuning into a freshly set-up linter. */
export async function primeLinterState(linter: Linter): Promise<void> {
  await ensureProofreadRules(linter);
  await loadProofreadState();
  const words = getDictionaryWords();
  if (words.length === 0) return;
  await linter.importWords(words);
}
