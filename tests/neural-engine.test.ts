import { test } from "node:test";
import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";

const sourceRoot = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith(sourceRoot)) {
      const url = new URL(specifier, context.parentURL);
      if (!/\.[a-z]+$/i.test(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { buildSymSpellBinary, CompactSymSpell, qwertyEditDistance } = await import("../src/background/neural/symspell.ts");
const { WordPieceTokenizer } = await import("../src/background/neural/wordpiece.ts");
const { ElectraEngine, deterministicGrammarFix } = await import("../src/background/neural/electra-engine.ts");
const { getAnthropicMaxTokens } = await import("../src/background/provider-limits.ts");

const SAMPLE_FREQ = [
  "the 23135851162",
  "of 13151942776",
  "and 12997637966",
  "to 12136980858",
  "receive 50000000",
  "relieve 10000000",
  "definitely 40000000",
  "separate 35000000",
  "accommodate 20000000",
  "apple 30000000",
  "cat 25000000",
  "dog 24000000",
  "hello 15000000",
  "their 90000000",
  "there 95000000",
  "save 45000000",
  "safe 40000000",
  "do 80000000",
  "an 1000000000",
].join("\n");

const SAMPLE_BIGRAM = [
  "to save 5000000",
  "the safe 2000000",
].join("\n");

test("CompactSymSpell round-trips binary pack, contractions, user words, and typos", () => {
  const bin = buildSymSpellBinary(SAMPLE_FREQ, SAMPLE_BIGRAM);
  const dict = new CompactSymSpell(bin);

  assert.equal(dict.contains("the"), true);
  assert.equal(dict.contains("Hello"), true);
  assert.equal(dict.contains("apple's"), true);
  assert.equal(dict.contains("don't"), true);
  assert.equal(dict.contains("don\u2019t"), true);
  assert.equal(dict.contains("mybrandname"), false);
  dict.addWord("MyBrandName");
  assert.equal(dict.contains("mybrandname"), true);

  assert.equal(dict.suggestFastContextual("teh").fixes[0]?.replacement, "the");
  assert.equal(dict.suggestFastContextual("Teh").fixes[0]?.replacement, "The");
  assert.equal(dict.suggestFastContextual("recieve").fixes[0]?.replacement, "receive");
  assert.equal(dict.suggestFastContextual("definately").fixes[0]?.replacement, "definitely");
  assert.equal(dict.suggestFastContextual("seperate").fixes[0]?.replacement, "separate");
  assert.equal(dict.suggestFastContextual("accomodate").fixes[0]?.replacement, "accommodate");
});

test("WordPieceTokenizer tracks exact UTF-16 offsets across emoji and punctuation", () => {
  const vocab = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "hello", "world", "!", "a", "##b", "cafe"].join("\n");
  const tok = new WordPieceTokenizer(vocab, 64);
  const text = "😀 Café! ab hello";
  const enc = tok.encode(text);

  assert.equal(enc.inputIds[0], 2n); // [CLS]
  assert.equal(enc.inputIds[enc.inputIds.length - 1], 3n); // [SEP]
  // Find "hello" token and verify exact UTF-16 slice
  const helloId = 4n;
  const idx = Array.from(enc.inputIds).indexOf(helloId);
  assert.ok(idx > 0);
  assert.equal(text.slice(enc.offsetStarts[idx], enc.offsetEnds[idx]), "hello");
  // Accent stripping maps "Café" -> "cafe"
  const cafeIdx = Array.from(enc.inputIds).indexOf(9n);
  assert.ok(cafeIdx > 0);
  assert.equal(text.slice(enc.offsetStarts[cafeIdx], enc.offsetEnds[cafeIdx]), "Café");
});

test("WordPieceTokenizer normalizes curly apostrophes and smart quotes with exact UTF-16 offsets", () => {
  const vocab = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "'", "\"", "don", "t", "hello", "world"].join("\n");
  const tok = new WordPieceTokenizer(vocab, 64);
  const text = "\u201Chello\u201D don\u2019t \u2018world\u2019";
  const enc = tok.encode(text);
  const ids = Array.from(enc.inputIds);

  // [CLS], ", hello, ", don, ', t, ', world, ', [SEP]
  assert.deepEqual(ids, [2n, 5n, 8n, 5n, 6n, 4n, 7n, 4n, 9n, 4n, 3n]);
  assert.equal(text.slice(enc.offsetStarts[1], enc.offsetEnds[1]), "\u201C");
  assert.equal(text.slice(enc.offsetStarts[2], enc.offsetEnds[2]), "hello");
  assert.equal(text.slice(enc.offsetStarts[3], enc.offsetEnds[3]), "\u201D");
  assert.equal(text.slice(enc.offsetStarts[5], enc.offsetEnds[5]), "\u2019");
  assert.equal(text.slice(enc.offsetStarts[7], enc.offsetEnds[7]), "\u2018");
  assert.equal(text.slice(enc.offsetStarts[8], enc.offsetEnds[8]), "world");
  assert.equal(text.slice(enc.offsetStarts[9], enc.offsetEnds[9]), "\u2019");
});

test("deterministicGrammarFix handles a/an exceptions, acronyms, labels, and repeated words", () => {
  assert.equal(deterministicGrammarFix("a", undefined, "apple")?.fixes[0]?.replacement, "an");
  assert.equal(deterministicGrammarFix("A", undefined, "apple")?.fixes[0]?.replacement, "An");
  assert.equal(deterministicGrammarFix("an", undefined, "cat")?.fixes[0]?.replacement, "a");
  assert.equal(deterministicGrammarFix("an", undefined, "hour"), null);
  assert.equal(deterministicGrammarFix("a", undefined, "university"), null);
  assert.equal(deterministicGrammarFix("an", undefined, "MSF"), null);
  assert.equal(deterministicGrammarFix("an", undefined, "FPS"), null);
  assert.equal(deterministicGrammarFix("an", undefined, "API's"), null);
  assert.equal(deterministicGrammarFix("A", "person", "on"), null);
  assert.equal(deterministicGrammarFix("A", "asks", "about"), null);
  assert.equal(deterministicGrammarFix("the", "the", "dog")?.fixes[0]?.replacement, "");
  assert.equal(deterministicGrammarFix("that", "that", "works"), null);
});

test("ElectraEngine suppresses generic neural grammar flags while preserving spelling, deterministic grammar, ignores, and tensor disposal", async () => {
  const bin = buildSymSpellBinary(SAMPLE_FREQ, SAMPLE_BIGRAM);
  const symspell = new CompactSymSpell(bin);
  const vocab = [
    "[PAD]", "[UNK]", "[CLS]", "[SEP]",
    "i", "want", "to", "safe", "save", "teh", "cat", "the", "a", "apple",
  ].join("\n");
  const tokenizer = new WordPieceTokenizer(vocab, 64);

  let disposed = 0;
  let runs = 0;
  const fakeSession = {
    async run(feeds: Record<string, { dims: readonly number[]; data: ArrayLike<number> | Float32Array }>) {
      runs++;
      const [batch, seqLen] = feeds.input_ids.dims;
      const logits = new Float32Array(batch * seqLen * 2);
      const ids = feeds.input_ids.data as BigInt64Array;
      for (let b = 0; b < batch; b++) {
        for (let i = 0; i < seqLen; i++) {
          const id = Number(ids[b * seqLen + i]);
          // Flag "i" (id=4, no neighbor) and "safe" (id=7, neighbor "save") with high error prob (~0.92).
          const isBad = id === 4 || id === 7;
          logits[(b * seqLen + i) * 2] = isBad ? -1.2 : 2.0;
          logits[(b * seqLen + i) * 2 + 1] = isBad ? 1.2 : -2.0;
        }
      }
      return {
        logits: {
          dims: [batch, seqLen, 2],
          data: logits,
          dispose() {
            disposed++;
          },
        },
      };
    },
  };

  const engine = new ElectraEngine(
    fakeSession,
    {
      createTensor: (_type, data, dims) => ({
        dims,
        data,
        dispose() {
          disposed++;
        },
      }),
    },
    tokenizer,
    symspell,
  );

  const text = "I want to safe teh a apple.";
  const issues = await engine.check(text);
  assert.equal(runs, 1, "Expected single base pass with no blind grammar reranking on known words");
  assert.ok(disposed > 0, "Expected tensors to be disposed");

  // Neither high-probability known word emits an actionless or SymSpell-guessed blue underline.
  assert.equal(issues.some((i) => text.slice(i.start, i.end) === "I"), false);
  assert.equal(issues.some((i) => text.slice(i.start, i.end) === "safe"), false);
  assert.equal(issues.some((i) => i.kind === "grammar" && i.fixes.length === 0), false);

  const tehIssue = issues.find((i) => text.slice(i.start, i.end) === "teh");
  assert.ok(tehIssue, "Expected spelling flag on 'teh'");
  assert.equal(tehIssue.kind, "spelling");
  assert.equal(tehIssue.fixes[0]?.replacement, "the");

  const aIssue = issues.find((i) => text.slice(i.start, i.end) === "a");
  assert.ok(aIssue, "Expected deterministic a/an flag on 'a'");
  assert.equal(aIssue.kind, "grammar");
  assert.equal(aIssue.fixes[0]?.replacement, "an");

  // Persistent ignore hash filters the ignored issue cleanly.
  const ignored = await engine.check(text, {
    isIgnoredHash: (h) => h === tehIssue.contextHash,
  });
  assert.equal(ignored.some((i) => text.slice(i.start, i.end) === "teh"), false);
});

test("qwertyEditDistance preserves discounted transpositions without premature pruning", () => {
  const d = qwertyEditDistance("kta", "cat", 1.8);
  assert.ok(d < 1.8, `Expected qwertyEditDistance("kta", "cat", 1.8) < 1.8, got ${d}`);
  const bin = buildSymSpellBinary(SAMPLE_FREQ, SAMPLE_BIGRAM);
  const dict = new CompactSymSpell(bin);
  const res = dict.suggestFastContextual("kta");
  assert.ok(res.fixes.some((f) => f.replacement === "cat"), "Expected 'cat' suggestion for 'kta'");
});

test("ElectraEngine separates ignore hashes, honors punctuation boundaries, excludes user words, and chunks >510 tokens", async () => {
  const bin = buildSymSpellBinary(SAMPLE_FREQ, SAMPLE_BIGRAM);
  const symspell = new CompactSymSpell(bin);
  const vocab = [
    "[PAD]", "[UNK]", "[CLS]", "[SEP]",
    "what", "is", "it", "a", "an", "apple", "cat", "acme", "safe", "save", "hello", "the",
  ].join("\n");
  const tokenizer = new WordPieceTokenizer(vocab, 512);

  const fakeSession = {
    async run(feeds: Record<string, { dims: readonly number[]; data: ArrayLike<number> | Float32Array }>) {
      const [batch, seqLen] = feeds.input_ids.dims;
      const logits = new Float32Array(batch * seqLen * 2);
      const ids = feeds.input_ids.data as BigInt64Array;
      for (let b = 0; b < batch; b++) {
        for (let i = 0; i < seqLen; i++) {
          const id = Number(ids[b * seqLen + i]);
          // High error score on "acme" (11) and "safe" (12)
          const isBad = id === 11 || id === 12;
          logits[(b * seqLen + i) * 2] = isBad ? -1.2 : 2.0;
          logits[(b * seqLen + i) * 2 + 1] = isBad ? 1.2 : -2.0;
        }
      }
      return {
        logits: { dims: [batch, seqLen, 2], data: logits },
      };
    },
  };

  const engine = new ElectraEngine(
    fakeSession,
    { createTensor: (_t, data, dims) => ({ dims, data }) },
    tokenizer,
    symspell,
  );

  // 1. Distinct ignore hashes for "a apple an cat"
  const pairText = "a apple an cat";
  const pairIssues = await engine.check(pairText);
  assert.equal(pairIssues.length, 2);
  assert.notEqual(pairIssues[0].contextHash, pairIssues[1].contextHash);
  const afterIgnoreOne = await engine.check(pairText, {
    isIgnoredHash: (h) => h === pairIssues[0].contextHash,
  });
  assert.equal(afterIgnoreOne.length, 1);
  assert.equal(pairText.slice(afterIgnoreOne[0].start, afterIgnoreOne[0].end), "an");

  // 2. Punctuation boundary blocks cross-sentence repeat false positives
  const crossSentence = "What is it? It is a cat.";
  assert.equal((await engine.check(crossSentence)).length, 0);
  const realRepeat = "hello hello";
  const repeatIssues = await engine.check(realRepeat);
  assert.equal(repeatIssues.length, 1);
  assert.equal(repeatIssues[0].fixes[0]?.replacement, "");

  // 3. Text beyond 510 WordPiece tokens still scores and maps capitalized unknown "Acme" past token 511
  const prefix = "hello ".repeat(530); // >530 tokens
  const longText = `${prefix}Acme.`;
  const longIssues = await engine.check(longText);
  const tailIssue = longIssues.find((i) => longText.slice(i.start, i.end) === "Acme");
  assert.ok(tailIssue, "Expected error past token 510 to be scored and mapped");
  assert.equal(tailIssue.kind, "spelling");
  assert.equal(tailIssue.start, prefix.length);
  assert.equal(tailIssue.end, prefix.length + 4);

  // 4. Adding "Acme" clears its underline completely instead of flipping to grammar
  const acmeText = "Acme works.";
  assert.equal((await engine.check(acmeText))[0]?.kind, "spelling");
  engine.addWord("Acme");
  assert.equal((await engine.check(acmeText)).length, 0);

  // 5. Long unbroken token runs in linear time (no O(n^2) backward scans)
  const t0 = performance.now();
  await engine.check("q".repeat(8000));
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `Expected linear-time chunking on 8000-char token, took ${elapsedMs}ms`);

  // 6. All-caps acronyms and mid-sentence label "A" produce zero grammar issues end-to-end.
  for (const phrase of ["an MSF server", "an FPS drop", "person A on the phone", "asks A about it"]) {
    const grammarIssues = (await engine.check(phrase)).filter((i) => i.kind === "grammar");
    assert.equal(grammarIssues.length, 0, `Expected 0 grammar issues for "${phrase}"`);
  }
  for (const [phrase, expected] of [
    ["a apple", "an"],
    ["an cat", "a"],
    ["A apple", "An"],
    ["hello\n\nA apple.", "An"],
    ["hello\nA apple.", "An"],
    ["hello hello", ""],
  ] as const) {
    const grammarIssues = (await engine.check(phrase)).filter((i) => i.kind === "grammar");
    assert.equal(grammarIssues.length, 1, `Expected 1 grammar issue for "${phrase}"`);
    assert.equal(grammarIssues[0].fixes[0]?.replacement, expected);
  }
});

test("getAnthropicMaxTokens preserves model-specific output ceilings", () => {
  assert.equal(getAnthropicMaxTokens("claude-sonnet-4-6"), 128_000);
  assert.equal(getAnthropicMaxTokens("claude-opus-4-6"), 128_000);
  assert.equal(getAnthropicMaxTokens("claude-sonnet-4-5-20250929"), 64_000);
  assert.equal(getAnthropicMaxTokens("claude-opus-4-1"), 32_000);
  assert.equal(getAnthropicMaxTokens("claude-3-haiku-20240307"), 4096);
  assert.equal(getAnthropicMaxTokens("custom-unknown-model"), 4096);
});

