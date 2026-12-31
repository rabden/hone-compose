# T1-Plus TypeScript & Worker Runtime Integration Contract

This contract specifies the exact drop-in integration for replacing or upgrading
the baseline `ELECTRA-Small INT8` pack in `hone-compose` with an exported
**T1-Plus Seq2Edit** pack (default hero: `Ettin-32m-Trim20k-E128 + T1-Plus`,
split-graph early-exit `L4 → L10`, `QInt8` `MatMulInteger` WASM).

All existing MV3 CWS invariants remain unchanged:
- **0 MB** of ONNX weights or dictionaries bundled in `dist/`.
- ORT JS/WASM binaries (`onnxruntime-web/wasm`) remain local inside `dist/`.
- Zero `chrome.*` APIs inside `src/background/neural-worker.ts`; `offscreen.ts`
  reads cached buffers from Cache API and transfers them via `postMessage`
  transferables (zero copy).
- **INT8 only (`MatMulInteger` / `QInt8`)** — **never** use INT4 `MatMulNBits`
  in WASM.

---

## 1. Cache API Pack Keys & SHA-256 Manifest (`src/background/neural/model-store.ts`)

Use a versioned Cache API store so the legacy `hone-neural-v1` pack can coexist
or migrate cleanly without partial-state corruption.

- **Cache name:** `hone-t1plus-v1`
- **Synthetic origin:** `https://hone-neural.local` (same convention as
  `model-store.ts`; never fetched over the network).

| Cache Key | Content-Type | Description |
|---|---|---|
| `/__hone_t1plus__/enc_L1_4_ee.onnx` | `application/octet-stream` | Prefix graph (Layers `1..exit_layer` + `exit_detect_head`), INT8 `QInt8`. Approx. ~7.0 MB for `Ettin-32m-Trim20k-E128`. |
| `/__hone_t1plus__/enc_L5_10_heads.onnx` | `application/octet-stream` | Tail graph (Layers `exit_layer+1..L` + `F+L` pooling + 8 factored heads), INT8 `QInt8`. Approx. ~10.5 MB. |
| `/__hone_t1plus__/t1plus_full_int8.onnx` | `application/octet-stream` | Optional single-graph fallback (not required when split pair is installed). |
| `/__hone_t1plus__/schema.json` | `application/json` | Canonical `T1PlusSchema` (labels, `PHRASE_RULES`, `CLARITY_RULES`, `LEX_VOCAB`, `EXPLANATION_TEMPLATES`). |
| `/__hone_t1plus__/tokenizer.json` | `application/json` | Trimmed tokenizer config/vocab (WordPiece or ModernBERT BPE) + special token IDs (`cls_id`, `sep_id`, `pad_id`, `unk_id`). |
| `/__hone_t1plus__/symspell-en.bin` | `application/octet-stream` | Existing Stage-0 binary SymSpell pack (reused from `hone-neural-v1` if already present, else compiled from pinned SymSpell lists). |
| `/__hone_t1plus__/manifest.json` | `application/json` | **Written last** (atomic readiness commit). |

### Manifest Schema (`manifest.json`)

```ts
export interface T1PlusManifest {
  version: 2;
  packId: string;              // e.g. "ettin-32m-trim20k-e128-t1plus-v1"
  backbone: string;            // "ettin-32m" | "ettin-17m" | "minilm-l6" | "tiny-test"
  cased: boolean;              // true for Ettin; false for MiniLM
  useWordFeats: boolean;       // true when uncased (6-dim orthographic features)
  maxSeqLen: number;           // 128
  numLayers: number;           // 10 (ettin-32m), 7 (ettin-17m), 6 (minilm-l6)
  exitLayer: number;           // 4 (ettin-32m), 3 (ettin-17m / minilm-l6)
  hiddenSize: number;          // 384 (ettin-32m / minilm-l6)
  embDim: number | null;       // 128 when SVD-factorized, else null
  quantization: "qint8_dynamic";
  defaultTauExit: number;      // e.g. 0.25 (early-exit threshold on max sigmoid(exit_err_logit))
  defaultTauDetect: number;    // e.g. 0.50 (detect err threshold)
  defaultTauKeepBias: number;  // e.g. 0.0  (calibration kc additive bias on $KEEP)
  defaultTauMep: number;       // e.g. 0.55 (minimum edit probability mep)
  defaultTauTier2: number;     // e.g. 0.65 (complex_span escalation threshold)
  files: {
    prefix: { key: string; url: string; sha256: string; bytes: number };
    tail: { key: string; url: string; sha256: string; bytes: number };
    full?: { key: string; url: string; sha256: string; bytes: number };
    schema: { key: string; url: string; sha256: string; bytes: number };
    tokenizer: { key: string; url: string; sha256: string; bytes: number };
    symspell: { key: string; url: string; sha256: string; bytes: number };
  };
  totalBytes: number;
  installedAt: number;
}
```

### Verification & Readiness Rules
1. Fetch every artifact and compute `crypto.subtle.digest("SHA-256", buf)`.
   Abort immediately on any mismatch; do **not** write `manifest.json`.
2. Reuse `symspell-en.bin` from `hone-neural-v1` only if its SHA-256 matches
   the pinned source dictionary hashes.
3. Commit all blob entries via `Promise.all(cache.put(...))`, then write
   `manifest.json` last. `getT1PlusPackStatus()` considers the pack ready only
   if `manifest.json` AND `prefix`, `tail`, `schema`, `tokenizer`, `symspell`
   all exist in Cache API.

---

## 2. ONNX Tensor Signatures & Split-Graph Early-Exit Loop (`src/background/neural-worker.ts`)

Dynamic ONNX `If` nodes hurt WASM fusion and arena reuse. Export **two static
INT8 graphs** and perform the branch in JavaScript.

### Graph A: Prefix (`enc_L1_4_ee.onnx`)

- **Inputs:**
  - `input_ids`: `int64 [1, S]` (`S <= 128`, cross-sentence packed)
  - `attention_mask`: `int64 [1, S]` (`1` for real tokens, `0` for padding)
- **Outputs:**
  - `hidden_state`: `float32 [1, S, H]` (max `1 * 128 * 384 * 4 = 192 KiB`)
  - `exit_err_logit`: `float32 [1, S]` (raw logit per subword token)

### Graph B: Tail + Factored Heads (`enc_L5_10_heads.onnx`)

- **Inputs:**
  - `hidden_state`: `float32 [1, S, H]` (direct output from Graph A)
  - `attention_mask`: `int64 [1, S]`
  - `word_first_idx`: `int64 [1, W]` (`W` = total packed words in `S`)
  - `word_last_idx`: `int64 [1, W]`
  - `word_feats`: `float32 [1, W, 6]` (required when `manifest.useWordFeats === true`; may be zeros otherwise if graph expects it)
- **Outputs (8 factored heads — NO aux syntax heads exist in exported graphs):**
  - `detect_logits`: `float32 [1, W, 2]` → `[err_logit, complex_span_logit]`
  - `op_logits`: `float32 [1, W, 8]`
  - `punct_logits`: `float32 [1, W, 16]`
  - `morph_logits`: `float32 [1, W, 80]`
  - `lex_logits`: `float32 [1, W, 1500]`
  - `phrase_logits`: `float32 [1, W, 500]`
  - `clarity_logits`: `float32 [1, W, 60]`
  - `category_logits`: `float32 [1, W, 12]`

### Context Packing (`MAX_SEQ_LEN = 128`)

```
[CLS] prev_tail (<=24 tokens) [SEP] target_sentence [SEP] next_head (<=16 tokens) [SEP]
```

Maintain `targetWordStart` and `targetWordEnd` indices into the packed word
array `[0, W)`. Context words (`prev_tail`, `next_head`) provide tense,
pronoun, and capitalization signal inside the same forward pass, **but are
never emitted as issues**.

### 6-Dim Orthographic Features (`word_feats`, `[1, W, 6]`)

Computed identically to `training/model.py:extract_word_feats`:

```ts
[
  isLower ? 1 : 0,       // all cased letters lowercase
  isTitle ? 1 : 0,       // first char upper, remaining cased chars lower
  isUpper ? 1 : 0,       // alpha.length >= 1 and all cased letters uppercase (matches schema.py)
  isMixed ? 1 : 0,       // contains both upper and lower, not Title (e.g. camelCase, iPhone)
  isSentStart ? 1 : 0,   // first word of target (or prev/next) sentence
  hasApostrophe ? 1 : 0, // contains ' or \u2019
]
```

### Worker Inference Loop

```ts
// 1. Always keep ORT WASM single-threaded + SIMD inside extension worker.
ort.env.wasm.numThreads = 1;
ort.env.wasm.simd = true;
ort.env.wasm.proxy = false;

const prefixSession = await ort.InferenceSession.create(new Uint8Array(prefixBytes), {
  executionProviders: ["wasm"],
  graphOptimizationLevel: "all",
});
const tailSession = await ort.InferenceSession.create(new Uint8Array(tailBytes), {
  executionProviders: ["wasm"],
  graphOptimizationLevel: "all",
});

// 2. Per-sentence check:
async function inferSentence(packed: PackedSentence, opts: InferOptions) {
  const inputIds = new ort.Tensor("int64", packed.inputIds, [1, packed.seqLen]);
  const attnMask = new ort.Tensor("int64", packed.attentionMask, [1, packed.seqLen]);

  // Stage A: Prefix L1..exitLayer (~6-12 ms on clean sentence)
  const prefixOut = await prefixSession.run({
    input_ids: inputIds,
    attention_mask: attnMask,
  });
  const exitLogits = prefixOut.exit_err_logit.data as Float32Array;

  // Check ONLY target-sentence subword positions (ignore padding & context).
  let maxExitProb = 0;
  for (let i = packed.targetTokStart; i < packed.targetTokEnd; i++) {
    const p = 1 / (1 + Math.exp(-exitLogits[i]));
    if (p > maxExitProb) maxExitProb = p;
  }

  // Early-exit: clean prose skips L5..L10 completely (~2.5x speedup!).
  if (maxExitProb < opts.tauExit && !opts.forceFull) {
    prefixOut.hidden_state.dispose?.();
    prefixOut.exit_err_logit.dispose?.();
    return { exitedEarly: true, maxExitProb, issues: [], complexSpanScore: 0 };
  }

  // Stage B: Tail L5..L10 + 8 factored heads
  const tailFeeds: Record<string, ort.Tensor> = {
    hidden_state: prefixOut.hidden_state,
    attention_mask: attnMask,
    word_first_idx: new ort.Tensor("int64", packed.wordFirstIdx, [1, packed.numWords]),
    word_last_idx: new ort.Tensor("int64", packed.wordLastIdx, [1, packed.numWords]),
  };
  if (manifest.useWordFeats) {
    tailFeeds.word_feats = new ort.Tensor("float32", packed.wordFeats, [1, packed.numWords, 6]);
  }
  const tailOut = await tailSession.run(tailFeeds);

  // Dispose intermediate tensors promptly to keep worker PSS flat (~110-125 MB).
  prefixOut.hidden_state.dispose?.();
  prefixOut.exit_err_logit.dispose?.();

  const decoded = decodeHeadsToIssues(packed, tailOut, schema, symspell, opts);
  for (const t of Object.values(tailOut)) t.dispose?.();
  return { exitedEarly: false, maxExitProb, ...decoded };
}
```

### Worker Message Extensions (`neural-worker.ts`)

Add an optional `"INIT_T1PLUS"` message carrying `prefixBytes`, `tailBytes`,
`schemaJson`, `tokenizerJson`, `symspellBytes`, `manifestJson`, `words`,
`ignoredHashes` (all `ArrayBuffer` fields transferred zero-copy). Keep the
existing `"INIT"` path intact so legacy `ELECTRA-Small` users are unaffected.

Add optional fields to `"LINT"` response:
- `exitedEarlyCount?: number`
- `tier2Candidates?: Tier2Candidate[]` (only when `complex_span_score > tau_t2`)

---

## 3. Decoding 8 Factored Heads → `ProofreadIssue[]` (Guaranteeing `fixes.length >= 1`)

Hone Compose's UI expects `ProofreadIssue` from `src/content/proofread-issues.ts`:

```ts
export interface ProofreadIssue {
  start: number;          // UTF-16 char offset in checked text [start, end)
  end: number;
  kind: "spelling" | "grammar"; // red underline vs blue underline
  category: string;       // "Spelling" | "Grammar" | "Punctuation" | "Word choice" | "Clarity" | ...
  message: string;        // crisp 1-line explanation (from EXPLANATION_TEMPLATES)
  fixes: ProofreadFix[];  // INVARIANT: fixes.length >= 1 for every T1-Plus issue!
  contextHash?: string;   // stable FNV-1a hash for persistent "Ignore"
}
```

### Step 1: Calibration & Gate (per target word `w` in `[targetWordStart, targetWordEnd)`)

1. `pErr = sigmoid(detect_logits[w, 0])`
2. `pComplex = sigmoid(detect_logits[w, 1])` (track `maxComplexSpan` for Tier 2 routing)
3. Compute `opProbs = softmax(op_logits[w] with keep bias: op_logits[w, 0] += kc)`
4. `opId = argmax(opProbs)`
5. Suppress emission (treat as `$KEEP`) when ANY holds:
   - `opId === 0` (`$KEEP`)
   - `pErr < tauDetect`
   - `1 - opProbs[0] < mep` (minimum edit probability guard)
   - `opId === 7` (`$CLARITY`) AND user has `clarityEnabled === false`
   - Word matches protected span guard (URL, email, code identifier, ALL-CAPS acronym for `a/an`, user dictionary word)

### Step 2: Materialize Concrete Replacement per `OP_LABEL`

| `opId` | `OP_LABEL` | Sub-Head Read | Replacement / `fixes` Construction | `kind` |
|---|---|---|---|---|
| 0 | `$KEEP` | — | No issue emitted. | — |
| 1 | `$DELETE` | — | `[{ label: \`Remove "${word}"\`, replacement: "" }]` (expand span to eat duplicate leading space cleanly). | `"grammar"` |
| 2 | `$PUNCT` | `argmax(punct_logits[w])` (skip idx 0) | `$APPEND_x` → `replacement: word + x`; `$REPLACE_x` → replace trailing punct with `x`; `$DELETE_PUNCT` → strip trailing punct. | `"grammar"` |
| 3 | `$TRANSFORM` | `argmax(morph_logits[w])` (skip idx 0) | Apply deterministic morphology/casing transform (`$CASE_CAPITAL`, `$CASE_LOWER`, `$CASE_TITLE`, `$VERB_*`, `$NOUN_*`, `$CONTRACT_SPLIT`, `$MERGE_NEXT`). **If transform is a no-op or identical to `word`, drop the issue!** | `"grammar"` |
| 4 | `$REPLACE_LEX` | `topK(lex_logits[w], k=3)` (skip idx 0) | Map ID → `schema.lex_vocab[id]`, match original casing (`matchCase`). If word is OOV per `symspell`, prepend/merge `symspell.suggestFastContextual(word, prevWord, nextWord).fixes`. Drop candidates equal to `word`. | `"spelling"` if `category === "SPELLING"` or OOV; else `"grammar"` |
| 5 | `$APPEND_LEX` | `argmax(lex_logits[w])` (skip idx 0) | Insert `lex_vocab[id]` after `word`: `replacement: \`${word} ${tok}\``. | `"grammar"` |
| 6 | `$PHRASE_SPAN` | `argmax(phrase_logits[w])` (skip idx 0) | Look up `rule = schema.phrase_rules[id]` (`"src->tgt"` string via `parse_rule`). Match `src` words starting at `w` (or within `±1` offset) and expand `[start, end)` to the full phrase span. **If source text doesn't match `src`, drop the issue!** | `"grammar"` |
| 7 | `$CLARITY` | `argmax(clarity_logits[w])` (skip idx 0) | Look up `rule = schema.clarity_rules[id]` (`"src->tgt"` string via `parse_rule`). Expand span to full matched wordy phrase; emit only when `clarityEnabled === true`. | `"grammar"` |

### Step 3: Mandatory Zero-Actionless-Flag Guarantee

```ts
// NEVER emit a flag with empty fixes or no-op replacement.
const validFixes = fixes.filter(
  (f) => f && f.label.length > 0 && f.replacement !== originalSpanText,
);
if (validFixes.length === 0) {
  // Fallback ONLY for OOV spelling errors: ask Stage-0 CompactSymSpell.
  if (isSpellingCandidate && !symspell.hasWord(word)) {
    const fallback = symspell.suggestFastContextual(word, prevWord, nextWord, 3).fixes;
    if (fallback.length > 0) {
      validFixes.push(...fallback);
    }
  }
}
if (validFixes.length === 0) {
  continue; // Hard drop — guarantees fixes.length >= 1 in ProofreadIssue[]!
}
```

### Step 4: Explanation Mapping (`EXPLANATION_TEMPLATES`, 0 Extra Params)

1. Read `catId = argmax(category_logits[w])`, `catKey = schema.category_labels[catId]`.
2. Render `message = schema.explanation_templates[catKey]` with placeholders
   `{orig}` and `{fix}` filled from the original span text and
   `validFixes[0].replacement` (matching `training.schema.format_explanation`).
3. Map `catKey` → Hone Compose display `category`:
   - `SPELLING` → `"Spelling"` (`kind: "spelling"`)
   - `MISSING_INTRO_COMMA`, `PUNCTUATION`, `COMMA_SPLICE` → `"Punctuation"`
   - `SUBJECT_VERB`, `VERB_TENSE`, `NOUN_NUMBER`, `ARTICLE_PREP` → `"Grammar"`
   - `HOMOPHONE` → `"Word choice"`
   - `CONTRACTION_CASE` → `"Capitalization"`
   - `WORDY_PHRASE` → `"Clarity"` (opt-in pill, visually distinct from errors)
4. Compute `contextHash = stableContextHash("t1_" + catKey, text, start, end)`.
   Skip if `opts.isIgnoredHash(contextHash)`.

### Overlap Resolution
1. Stage-0 / `SPELLING` red issues beat `GRAMMAR` blue issues.
2. Longer multi-word `$PHRASE_SPAN` / `$CLARITY` spans beat single-word blue overlaps inside them.
3. Never emit two overlapping `ProofreadIssue` ranges.

---

## 4. Optional Tier-2 Routing (`complex_span_score > tau_t2`)

Tier 2 **never** runs on every keystroke and imposes **0 MB / 0 ms** overhead
on WASM-only laptops.

### Escalation Trigger

Emit a `Tier2Candidate` ONLY when:
1. User explicitly invokes **Rewrite / Tone / Deep Check**, **OR**
2. Idle debounce (`>= 1500 ms` with no typing) **AND** Tier 1 reported
   `maxComplexSpan > tau_t2` (default `0.65`) on a sentence/clause (e.g. comma
   splice, dangling modifier, low-confidence grammar error, >20-word run-on).

```ts
export interface Tier2Candidate {
  start: number;          // sentence/span UTF-16 start
  end: number;            // sentence/span UTF-16 end
  text: string;           // original text of flagged span/sentence
  intent: "FLUENCY" | "CLARITY" | "COHERENCE" | "TONE" | "GRAMMAR";
  complexSpanScore: number;
  tier1IssueCount: number;
}
```

### Provider Precedence (Feature-Detected at Runtime)

1. **Chrome Built-in AI (zero extension download when eligible):**
   - Feature-detect before calling:
     - `Proofreader`: `typeof self.Proofreader !== "undefined"` (verify `availability()` — note: `Proofreader`/`Rewriter`/`Writer` may remain Origin Trial on some channels; fall back cleanly!)
     - `Rewriter`: `typeof self.Rewriter !== "undefined"` (for `CLARITY` / concise / tone shifts)
     - `LanguageModel` (Prompt API, stable on Chrome extensions 138+): `typeof self.LanguageModel !== "undefined"` and `await self.LanguageModel.availability() === "available"` (or `"downloadable"` with explicit user click).
   - Guard against user-cancel and quota/disk eviction (Chrome evicts unused Gemini Nano weights after 45d or `<10 GB` free disk).
2. **Opt-in Self-Hosted WebGPU SLM (`q4f16` — user must opt into Pro Mode download):**
   - Gate on `navigator.gpu` + `adapter.features.has("shader-f16")`.
   - Supported bases (Apache-2.0):
     - **`Qwen/Qwen3-0.6B`** (`q4f16_1`, ~335–400 MB dl / ~1.4 GB VRAM) — strongest rewrite/tone/fluency.
     - **`HuggingFaceTB/SmolLM2-360M-Instruct`** (`q4f16_1`, ~204–273 MB dl / ~376 MB VRAM) — lightweight cross-browser option.
     - **`altslate/english-grammar-corrector-base`** (`flan-t5-base` 250M, ~160–200 MB est.) — dual-mode `Fix grammar:` / `Make fluent:`.
   - **Recommended decoder acceleration:** Enable **`PAN-SD` prompt-based
     speculative decoding** (`arXiv:2612.01605v1`): because GEC/clarity copies
     85–95% of input tokens verbatim, position-aware n-gram drafting from the
     prompt delivers lossless exact outputs at dramatically lower batch-1
     latency.
3. **Graceful fallback:** If neither Chrome Built-in AI nor WebGPU is available
   (or user declined Tier 2), silently return Tier 1's `ProofreadIssue[]` with
   zero error banner.
