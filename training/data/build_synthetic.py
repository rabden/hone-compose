"""Commercial-safe corpus loader and realistic browser-typing corruption generator.

Supports streaming HuggingFace corpora (``HuggingFaceFW/fineweb-edu``,
``webis/tldr-17``, ``google-research-datasets/C4_200M``), local JSONL files,
and a fully offline ``--smoke`` mode requiring zero network or ML dependencies.

Output JSONL schema matches ``training.schema`` strictly:
    {
      "words": [...],
      "prev_words": [...],
      "next_words": [...],
      "ops": [...],
      "punct": [...],
      "morph": [...],
      "lex": [...],
      "phrase": [...],
      "clarity": [...],
      "category": [...],
      "detect": [...],
      "complex_span": 0.0 | 1.0,
      "source_meta": {...}
    }
"""

from __future__ import annotations

import argparse
import json
import random
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Dict, Iterator, List, Optional, Sequence, Tuple

from training.schema import (
    CATEGORY2ID,
    CLARITY2ID,
    CLARITY_RULES,
    CORE_CONTRACTIONS_MAP,
    DEFAULT_LEX_VOCAB,
    DETECT2ID,
    LEX2ID,
    MAX_NEXT_TOKENS,
    MAX_PREV_TOKENS,
    MORPH2ID,
    OP2ID,
    PHRASE2ID,
    PHRASE_RULES,
    PUNCT2ID,
    apply_edit_action,
    default_schema,
    parse_rule,
    save_schema,
    validate_row_alignment,
)

# ---------------------------------------------------------------------------
# Constants & Corruption Tables
# ---------------------------------------------------------------------------

QWERTY_NEIGHBORS: Dict[str, str] = {
    "a": "qwsz", "b": "vghn", "c": "xdfv", "d": "erfcxs", "e": "wsdr",
    "f": "rtgvcd", "g": "tyhbvf", "h": "yujnbg", "i": "ujko", "j": "uikmnh",
    "k": "iolmj", "l": "opk", "m": "njk", "n": "bhjm", "o": "iklp",
    "p": "ol", "q": "wa", "r": "edft", "s": "wedxza", "t": "rfgy",
    "u": "yhji", "v": "cfgb", "w": "qase", "x": "zsdc", "y": "tghu",
    "z": "asx",
}

HOMOPHONE_SWAPS: Dict[str, List[str]] = {
    "their": ["there", "they're"],
    "there": ["their", "they're"],
    "they're": ["their", "there"],
    "your": ["you're"],
    "you're": ["your"],
    "its": ["it's"],
    "it's": ["its"],
    "affect": ["effect"],
    "effect": ["affect"],
    "then": ["than"],
    "than": ["then"],
    "lose": ["loose"],
    "loose": ["lose"],
    "weather": ["whether"],
    "whether": ["weather"],
    "accept": ["except"],
    "except": ["accept"],
    "advice": ["advise"],
    "advise": ["advice"],
    "quiet": ["quite"],
    "quite": ["quiet"],
    "passed": ["past"],
    "past": ["passed"],
    "who's": ["whose"],
    "whose": ["who's"],
    "to": ["too"],
    "too": ["to"],
}

# Build inverse contraction map (proper -> stripped casual form), excluding ambiguous keys.
CONTRACTION_CORRUPTIONS: Dict[str, str] = {}
for _bad, _good in CORE_CONTRACTIONS_MAP.items():
    if _bad in ("its", "well", "ill", "id", "wed", "aint"):
        # Avoid ambiguous plain-word collisions during blind corruption.
        continue
    CONTRACTION_CORRUPTIONS[_good.lower()] = _bad

INTRO_ADVERBS = {
    "however", "unfortunately", "fortunately", "meanwhile", "therefore",
    "furthermore", "moreover", "consequently", "additionally", "honestly",
    "actually", "basically", "generally", "obviously", "surprisingly",
    "finally", "instead", "otherwise", "recently", "initially", "overall",
}

SVA_SWAPS: Dict[str, Tuple[str, str]] = {
    # correct -> (corrupted, category)
    "is": ("are", "SUBJECT_VERB"),
    "are": ("is", "SUBJECT_VERB"),
    "was": ("were", "SUBJECT_VERB"),
    "were": ("was", "SUBJECT_VERB"),
    "has": ("have", "SUBJECT_VERB"),
    "have": ("has", "SUBJECT_VERB"),
    "does": ("do", "SUBJECT_VERB"),
    "do": ("does", "SUBJECT_VERB"),
    "doesn't": ("don't", "SUBJECT_VERB"),
    "don't": ("doesn't", "SUBJECT_VERB"),
    "goes": ("go", "SUBJECT_VERB"),
    "go": ("goes", "VERB_TENSE"),
    "makes": ("make", "SUBJECT_VERB"),
    "needs": ("need", "SUBJECT_VERB"),
    "seems": ("seem", "SUBJECT_VERB"),
    "works": ("work", "SUBJECT_VERB"),
    "runs": ("run", "SUBJECT_VERB"),
    "uses": ("use", "SUBJECT_VERB"),
    "shows": ("show", "SUBJECT_VERB"),
}

DROPPABLE_SHORT_WORDS = {"the", "a", "an", "to", "in", "of", "for", "on", "at", "by", "with"}

TECH_PROTECT_RE = re.compile(
    r"^(https?://|www\.|[A-Z0-9]{2,}s?$|[a-zA-Z]+_[a-zA-Z0-9_]+|[a-zA-Z]+/[a-zA-Z]+|[A-Za-z]+[A-Z][A-Za-z0-9]*$)"
)

SENT_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")

# Pre-index curated phrase and clarity rules by target replacement text so we can
# inject wordy/idiomatic corruptions into matching clean text OR append realistic examples.
PHRASE_INJECT_PAIRS: List[Tuple[str, str, int, bool]] = []
for _idx, _rule in enumerate(PHRASE_RULES):
    _parsed = parse_rule(_rule)
    if _parsed is None:
        continue
    _bad, _good = _parsed
    # Only keep clean multi-token or single-word idioms where bad != good.
    if _bad.lower() != _good.lower() and _idx < 220:
        PHRASE_INJECT_PAIRS.append((_bad, _good, _idx, False))

CLARITY_INJECT_PAIRS: List[Tuple[str, str, int, bool]] = []
for _idx, _rule in enumerate(CLARITY_RULES):
    _parsed = parse_rule(_rule)
    if _parsed is None:
        continue
    _bad, _good = _parsed
    if _bad.lower() != _good.lower():
        CLARITY_INJECT_PAIRS.append((_bad, _good, _idx, True))

# Built-in offline smoke corpus: clean prose, conversational text, tech docs, fragments,
# and valid homophone uses (hard negatives).
OFFLINE_SMOKE_DOCS: List[Tuple[str, str]] = [
    (
        "smoke:tech_docs",
        "Kubernetes orchestrates containers across distributed clusters with minimal manual work. "
        "We migrated the session store to PostgreSQL because it handles concurrent transactions reliably. "
        "However, the async/await worker pool still needs careful backpressure limits under burst traffic. "
        "Check https://example.com/docs/onnx-runtime for the WebGPU deployment guide and benchmark notes.",
    ),
    (
        "smoke:email_casual",
        "Thanks for sending the updated schedule before the meeting started yesterday. "
        "I'm going to review the design notes tonight, and I'll share feedback tomorrow morning. "
        "Unfortunately, we didn't catch the regression until the staging release was already live. "
        "Can you check whether their team has finished testing the new API endpoints?",
    ),
    (
        "smoke:homophone_clean",
        "The service kept its own cache warm so latency stayed under ten milliseconds. "
        "Their engineers deployed the patch over there after they're done with code review. "
        "It's faster than the previous build, and then we measured a clear effect on throughput. "
        "Good monitoring doesn't affect user requests, and strict timeouts prevent loose retry loops.",
    ),
    (
        "smoke:fragment_hard_neg",
        "Looks great! Shipping v2.4 to production after CI turns green. "
        "Quick update: GraphQL schema checks pass, TypeScript lint is clean, and gRPC health checks report OK. "
        "No blockers on our side. Ready whenever you are.",
    ),
    (
        "smoke:clarity_context",
        "We updated the parser to reduce memory allocations during batch indexing. "
        "Because the timeout was too short, several requests failed before the worker responded. "
        "Now the queue drains evenly, so we can revert the temporary retry multiplier and keep our plans simple.",
    ),
    (
        "smoke:grammar_base",
        "Everyone on the engineering team works carefully to verify each pull request. "
        "She didn't forget the release checklist, and we haven't seen any crashes since Tuesday. "
        "If the user uploads an invalid CSV file, the server returns a clear error message immediately. "
        "Therefore, developers should accept constructive feedback and advise reviewers on edge cases.",
    ),
    (
        "smoke:multi_sentence",
        "Building fast browser extensions requires keeping the WASM payload small and predictable. "
        "When the model runs inside a dedicated worker, typing latency remains smooth even on older laptops. "
        "Don't allocate large temporary arrays on every keystroke because garbage collection pauses are noticeable. "
        "Instead, reuse preallocated buffers and cache tokenized word spans across unchanged paragraphs.",
    ),
    (
        "smoke:product_note",
        "Our goal is to catch common grammar mistakes without nagging writers with false alarms. "
        "Quiet defaults help users stay focused, and quite a few testers preferred minimal inline highlights. "
        "Two weeks have passed since the beta launch, and past reports confirm the accuracy jump. "
        "Whose branch introduced the new rule table, and who's reviewing the latency regression?",
    ),
    (
        "smoke:short_clean",
        "The server is running normally after the restart. "
        "They have already verified the backup checksums. "
        "All integration tests are green on Linux and macOS. "
        "We will publish the changelog once the tag is pushed.",
    ),
    (
        "smoke:intro_phrases",
        "Actually, the simpler tokenizer performed better on casual forum posts. "
        "Moreover, keeping orthographic casing features preserved acronyms like JSON, HTTP, and RAM. "
        "Consequently, precision improved without adding extra layers to the encoder. "
        "Overall, the trade-off makes sense for an offline-first browser proofreader.",
    ),
    (
        "smoke:verbs_articles",
        "A developer needs an accurate profiler to spot hot loops quickly. "
        "The worker makes an HTTP request only when the local cache misses. "
        "It goes through each paragraph and checks whether a word looks misspelled. "
        "After the build completes, the script writes a compact manifest to disk.",
    ),
    (
        "smoke:more_clean",
        "I have written a concise summary so stakeholders can scan the metrics fast. "
        "You're welcome to leave comments directly on the architecture document before Friday. "
        "We wouldn't ship an uncalibrated threshold to users because false positives erode trust. "
        "Remember to verify both precision and recall on clean technical writing.",
    ),
]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def split_sentences(text: str) -> List[str]:
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return []
    parts = [p.strip() for p in SENT_SPLIT_RE.split(text) if p.strip()]
    return parts if parts else [text]


def tokenize_words(sentence: str) -> List[str]:
    # Keep whitespace-delimited words with attached trailing punctuation so
    # $APPEND_, / $REPLACE_. / $DELETE_PUNCT map cleanly onto real tokens.
    return [tok for tok in sentence.strip().split() if tok]


def is_protected_token(word: str) -> bool:
    stripped = word.strip(".,!?;:\"'()")
    if not stripped:
        return True
    if any(ch.isdigit() for ch in stripped):
        return True
    if TECH_PROTECT_RE.match(stripped):
        return True
    # Protect likely proper nouns inside a sentence handled by caller.
    return False


def strip_trailing_punct(word: str) -> Tuple[str, str]:
    m = re.search(r"([.,!?;:]+)$", word)
    if not m:
        return word, ""
    return word[: m.start()], m.group(1)


def _blank_targets(n: int) -> Dict[str, List[int]]:
    return {
        "ops": [OP2ID["$KEEP"]] * n,
        "punct": [PUNCT2ID["NONE"]] * n,
        "morph": [MORPH2ID["NONE"]] * n,
        "lex": [0] * n,
        "phrase": [0] * n,
        "clarity": [0] * n,
        "category": [CATEGORY2ID["NONE"]] * n,
        "detect": [DETECT2ID["OK"]] * n,
    }


def _make_row(
    words: List[str],
    prev_words: List[str],
    next_words: List[str],
    targets: Dict[str, List[int]],
    complex_span: float,
    source_meta: Dict[str, object],
) -> Dict[str, object]:
    return {
        "words": words,
        "prev_words": prev_words[-MAX_PREV_TOKENS:],
        "next_words": next_words[:MAX_NEXT_TOKENS],
        "ops": targets["ops"],
        "punct": targets["punct"],
        "morph": targets["morph"],
        "lex": targets["lex"],
        "phrase": targets["phrase"],
        "clarity": targets["clarity"],
        "category": targets["category"],
        "detect": targets["detect"],
        "complex_span": float(complex_span),
        "source_meta": source_meta,
    }


def _typo_corrupt_word(word: str, rng: random.Random) -> Optional[str]:
    core, punct = strip_trailing_punct(word)
    if len(core) < 4 or not core.isalpha() or is_protected_token(core):
        return None
    low = core.lower()
    choice = rng.choice(["transpose", "qwerty", "omit", "double"])
    if choice == "transpose" and len(low) >= 4:
        pos = rng.randint(1, len(low) - 2)
        if low[pos] == low[pos + 1]:
            return None
        mut = low[:pos] + low[pos + 1] + low[pos] + low[pos + 2 :]
    elif choice == "qwerty":
        pos = rng.randint(1, len(low) - 1)
        neigh = QWERTY_NEIGHBORS.get(low[pos], "")
        if not neigh:
            return None
        mut = low[:pos] + rng.choice(neigh) + low[pos + 1 :]
    elif choice == "omit":
        pos = rng.randint(1, len(low) - 2)
        mut = low[:pos] + low[pos + 1 :]
    else:
        pos = rng.randint(1, len(low) - 2)
        mut = low[:pos] + low[pos] + low[pos:]

    if mut == low:
        return None
    if core[0].isupper():
        mut = mut.capitalize()
    return mut + punct


def _match_case(src: str, ref: str) -> str:
    if ref.isupper() and len(ref) > 1:
        return src.upper()
    if ref[:1].isupper():
        return src[:1].upper() + src[1:]
    return src


# ---------------------------------------------------------------------------
# Corruption Bucket Implementations
# ---------------------------------------------------------------------------


def _corrupt_punct(words: List[str], rng: random.Random) -> Optional[Tuple[List[str], Dict[str, List[int]], str]]:
    n = len(words)
    if n < 2:
        return None
    candidates: List[Tuple[str, int]] = []
    # Intro adverb comma drop
    core0, p0 = strip_trailing_punct(words[0])
    if core0.lower() in INTRO_ADVERBS and p0 == ",":
        candidates.append(("intro_comma", 0))
    # Any trailing comma / period / question mark
    for i, w in enumerate(words):
        _c, p = strip_trailing_punct(w)
        if p == "," and i < n - 1:
            candidates.append(("drop_comma", i))
        elif p == "." and i == n - 1:
            candidates.append(("drop_period", i))
        elif p == "?" and i == n - 1:
            candidates.append(("drop_question", i))
        elif p == ";" and i < n - 1:
            candidates.append(("comma_splice", i))
    if not candidates:
        return None

    kind, idx = rng.choice(candidates)
    out = list(words)
    t = _blank_targets(n)
    core, _p = strip_trailing_punct(out[idx])
    if kind == "intro_comma":
        out[idx] = core
        t["ops"][idx] = OP2ID["$PUNCT"]
        t["punct"][idx] = PUNCT2ID["$APPEND_,"]
        t["category"][idx] = CATEGORY2ID["MISSING_INTRO_COMMA"]
        t["detect"][idx] = DETECT2ID["ERR"]
    elif kind == "drop_comma":
        out[idx] = core
        t["ops"][idx] = OP2ID["$PUNCT"]
        t["punct"][idx] = PUNCT2ID["$APPEND_,"]
        t["category"][idx] = CATEGORY2ID["PUNCTUATION"]
        t["detect"][idx] = DETECT2ID["ERR"]
    elif kind == "drop_period":
        out[idx] = core
        t["ops"][idx] = OP2ID["$PUNCT"]
        t["punct"][idx] = PUNCT2ID["$APPEND_."]
        t["category"][idx] = CATEGORY2ID["PUNCTUATION"]
        t["detect"][idx] = DETECT2ID["ERR"]
    elif kind == "drop_question":
        out[idx] = core
        t["ops"][idx] = OP2ID["$PUNCT"]
        t["punct"][idx] = PUNCT2ID["$APPEND_?"]
        t["category"][idx] = CATEGORY2ID["PUNCTUATION"]
        t["detect"][idx] = DETECT2ID["ERR"]
    elif kind == "comma_splice":
        out[idx] = core + ","
        t["ops"][idx] = OP2ID["$PUNCT"]
        t["punct"][idx] = PUNCT2ID["$REPLACE_;"]
        t["category"][idx] = CATEGORY2ID["COMMA_SPLICE"]
        t["detect"][idx] = DETECT2ID["ERR"]
    return out, t, kind


def _corrupt_contraction_case(words: List[str], rng: random.Random) -> Optional[Tuple[List[str], Dict[str, List[int]], str]]:
    n = len(words)
    candidates: List[Tuple[str, int, str]] = []
    for i, w in enumerate(words):
        core, p = strip_trailing_punct(w)
        low = core.lower()
        if low in CONTRACTION_CORRUPTIONS:
            candidates.append(("contraction", i, CONTRACTION_CORRUPTIONS[low] + p))
        elif core == "I":
            candidates.append(("pronoun_i", i, "i" + p))
        elif i == 0 and core[:1].isupper() and core[1:].islower() and len(core) > 1 and not is_protected_token(core):
            candidates.append(("sent_case", i, core.lower() + p))
    if not candidates:
        return None

    kind, idx, bad_tok = rng.choice(candidates)
    out = list(words)
    orig = words[idx]
    out[idx] = bad_tok
    t = _blank_targets(n)
    t["detect"][idx] = DETECT2ID["ERR"]
    t["category"][idx] = CATEGORY2ID["CONTRACTION_CASE"]
    if kind in ("pronoun_i", "sent_case"):
        t["ops"][idx] = OP2ID["$TRANSFORM"]
        t["morph"][idx] = MORPH2ID["$CASE_CAPITAL"]
    else:
        orig_core, _p = strip_trailing_punct(orig)
        if orig_core in LEX2ID:
            t["ops"][idx] = OP2ID["$REPLACE_LEX"]
            t["lex"][idx] = LEX2ID[orig_core]
        elif orig_core.endswith("n't"):
            t["ops"][idx] = OP2ID["$TRANSFORM"]
            t["morph"][idx] = MORPH2ID["$CONTRACT_ADD_APOS_T"]
        elif orig_core.endswith("'re"):
            t["ops"][idx] = OP2ID["$TRANSFORM"]
            t["morph"][idx] = MORPH2ID["$CONTRACT_ADD_APOS_RE"]
        elif orig_core.endswith("'ve"):
            t["ops"][idx] = OP2ID["$TRANSFORM"]
            t["morph"][idx] = MORPH2ID["$CONTRACT_ADD_APOS_VE"]
        elif orig_core.endswith("'ll"):
            t["ops"][idx] = OP2ID["$TRANSFORM"]
            t["morph"][idx] = MORPH2ID["$CONTRACT_ADD_APOS_LL"]
        elif orig_core.endswith("'s"):
            t["ops"][idx] = OP2ID["$TRANSFORM"]
            t["morph"][idx] = MORPH2ID["$CONTRACT_ADD_APOS_S"]
        else:
            return None
    return out, t, kind


def _corrupt_homophone(words: List[str], rng: random.Random) -> Optional[Tuple[List[str], Dict[str, List[int]], str]]:
    n = len(words)
    candidates: List[int] = []
    for i, w in enumerate(words):
        core, _p = strip_trailing_punct(w)
        if core.lower() in HOMOPHONE_SWAPS and core in LEX2ID:
            candidates.append(i)
    if not candidates:
        return None
    idx = rng.choice(candidates)
    core, p = strip_trailing_punct(words[idx])
    swaps = HOMOPHONE_SWAPS[core.lower()]
    bad = _match_case(rng.choice(swaps), core) + p
    out = list(words)
    out[idx] = bad
    t = _blank_targets(n)
    t["ops"][idx] = OP2ID["$REPLACE_LEX"]
    t["lex"][idx] = LEX2ID[core]
    t["category"][idx] = CATEGORY2ID["HOMOPHONE"]
    t["detect"][idx] = DETECT2ID["ERR"]
    return out, t, "homophone"


def _corrupt_typo(words: List[str], rng: random.Random) -> Optional[Tuple[List[str], Dict[str, List[int]], str]]:
    n = len(words)
    # Prefer words that exist in LEX2ID so the lexical head can emit an exact fix,
    # otherwise fall back to any alphabetic word for detection + spell-category training.
    lex_candidates = []
    other_candidates = []
    for i, w in enumerate(words):
        core, _p = strip_trailing_punct(w)
        if len(core) >= 4 and core.isalpha() and not is_protected_token(core):
            if core in LEX2ID:
                lex_candidates.append(i)
            elif core.lower() in LEX2ID:
                lex_candidates.append(i)
            elif i > 0 and not core[0].isupper():
                other_candidates.append(i)
    pool = lex_candidates if lex_candidates else other_candidates
    if not pool:
        return None
    idx = rng.choice(pool)
    bad = _typo_corrupt_word(words[idx], rng)
    if bad is None:
        return None
    core, _p = strip_trailing_punct(words[idx])
    out = list(words)
    out[idx] = bad
    t = _blank_targets(n)
    t["detect"][idx] = DETECT2ID["ERR"]
    t["category"][idx] = CATEGORY2ID["SPELLING"]
    if core in LEX2ID:
        t["ops"][idx] = OP2ID["$REPLACE_LEX"]
        t["lex"][idx] = LEX2ID[core]
    elif core.lower() in LEX2ID:
        t["ops"][idx] = OP2ID["$REPLACE_LEX"]
        t["lex"][idx] = LEX2ID[core.lower()]
    else:
        # Check whether a deterministic ie/ei swap recovers it.
        bad_core, _bp = strip_trailing_punct(bad)
        if "ei" in bad_core and bad_core.replace("ei", "ie", 1) == core:
            t["ops"][idx] = OP2ID["$TRANSFORM"]
            t["morph"][idx] = MORPH2ID["$SWAP_EI_IE"]
        elif "ie" in bad_core and bad_core.replace("ie", "ei", 1) == core:
            t["ops"][idx] = OP2ID["$TRANSFORM"]
            t["morph"][idx] = MORPH2ID["$SWAP_IE_EI"]
        else:
            # Leave as detection-only spelling error? Avoid actionless flags in eval:
            # retry with lex-backed candidates only.
            return None
    return out, t, "typo"


def _corrupt_grammar(words: List[str], rng: random.Random) -> Optional[Tuple[List[str], Dict[str, List[int]], str]]:
    n = len(words)
    if n < 3:
        return None
    options: List[Tuple[str, int]] = []
    for i, w in enumerate(words):
        core, _p = strip_trailing_punct(w)
        low = core.lower()
        if low in SVA_SWAPS and core in LEX2ID:
            options.append(("sva", i))
        if low in ("a", "an") and i < n - 1 and core in LEX2ID:
            options.append(("article", i))
        if low in DROPPABLE_SHORT_WORDS and 0 < i < n - 1 and core in LEX2ID:
            options.append(("drop_short", i))
        if 0 < i < n - 1 and not is_protected_token(w) and core.isalpha() and len(core) <= 8:
            options.append(("repeat", i))
    if not options:
        return None

    kind, idx = rng.choice(options)
    if kind == "sva":
        core, p = strip_trailing_punct(words[idx])
        bad_low, cat = SVA_SWAPS[core.lower()]
        out = list(words)
        out[idx] = _match_case(bad_low, core) + p
        t = _blank_targets(n)
        t["ops"][idx] = OP2ID["$REPLACE_LEX"]
        t["lex"][idx] = LEX2ID[core]
        t["category"][idx] = CATEGORY2ID[cat]
        t["detect"][idx] = DETECT2ID["ERR"]
        return out, t, "sva"

    if kind == "article":
        core, p = strip_trailing_punct(words[idx])
        bad_low = "an" if core.lower() == "a" else "a"
        out = list(words)
        out[idx] = _match_case(bad_low, core) + p
        t = _blank_targets(n)
        t["ops"][idx] = OP2ID["$REPLACE_LEX"]
        t["lex"][idx] = LEX2ID[core]
        t["category"][idx] = CATEGORY2ID["ARTICLE_PREP"]
        t["detect"][idx] = DETECT2ID["ERR"]
        return out, t, "article"

    if kind == "repeat":
        out = list(words[: idx + 1]) + [words[idx]] + list(words[idx + 1 :])
        t = _blank_targets(len(out))
        t["ops"][idx + 1] = OP2ID["$DELETE"]
        t["category"][idx + 1] = CATEGORY2ID["PUNCTUATION"]
        t["detect"][idx + 1] = DETECT2ID["ERR"]
        return out, t, "repeat"

    if kind == "drop_short":
        dropped_core, _p = strip_trailing_punct(words[idx])
        out = list(words[:idx]) + list(words[idx + 1 :])
        t = _blank_targets(len(out))
        anchor = idx - 1
        t["ops"][anchor] = OP2ID["$APPEND_LEX"]
        t["lex"][anchor] = LEX2ID[dropped_core]
        t["category"][anchor] = CATEGORY2ID["ARTICLE_PREP"]
        t["detect"][anchor] = DETECT2ID["ERR"]
        return out, t, "drop_short"

    return None


def _corrupt_phrase_or_clarity(words: List[str], rng: random.Random) -> Optional[Tuple[List[str], Dict[str, List[int]], str]]:
    """Inject a phrase-span or clarity rule by replacing its matching target span."""
    low_words = [strip_trailing_punct(w)[0].lower() for w in words]
    pool = CLARITY_INJECT_PAIRS if rng.random() < 0.45 else PHRASE_INJECT_PAIRS
    matches: List[Tuple[int, int, str, str, int, bool]] = []
    for bad, good, rule_id, is_clarity in pool:
        good_toks = good.lower().split()
        k = len(good_toks)
        if k == 0 or k > len(low_words):
            continue
        for i in range(len(low_words) - k + 1):
            if low_words[i : i + k] == good_toks:
                matches.append((i, k, bad, good, rule_id, is_clarity))
    if not matches:
        return None
    start, good_len, bad, _good, rule_id, is_clarity = rng.choice(matches)
    bad_toks = bad.split()
    _c, trail_punct = strip_trailing_punct(words[start + good_len - 1])
    if trail_punct:
        bad_toks[-1] = bad_toks[-1] + trail_punct
    if words[start][:1].isupper():
        bad_toks[0] = bad_toks[0].capitalize()

    out = list(words[:start]) + bad_toks + list(words[start + good_len :])
    t = _blank_targets(len(out))
    op_key = "$CLARITY" if is_clarity else "$PHRASE_SPAN"
    t["ops"][start] = OP2ID[op_key]
    if is_clarity:
        t["clarity"][start] = rule_id
    else:
        t["phrase"][start] = rule_id
    t["category"][start] = CATEGORY2ID["WORDY_PHRASE"]
    t["detect"][start] = DETECT2ID["ERR"]
    for j in range(start + 1, start + len(bad_toks)):
        t["ops"][j] = OP2ID["$DELETE"]
        t["category"][j] = CATEGORY2ID["WORDY_PHRASE"]
        t["detect"][j] = DETECT2ID["ERR"]
    return out, t, ("clarity" if is_clarity else "phrase")


def apply_realistic_corruption(
    words: List[str],
    rng: random.Random,
) -> Optional[Tuple[List[str], Dict[str, List[int]], str, float]]:
    """Apply the target browser-typing corruption mix:

      25% punct / intro commas
      20% contractions & i->I / casing
      15% homophones
      15% QWERTY / transposition typos
      20% SVA / tense / a/an / repeat / dropped short word
       5% phrase-span / clarity rules
    """
    r = rng.random()
    if r < 0.25:
        order = [_corrupt_punct, _corrupt_contraction_case, _corrupt_homophone, _corrupt_typo, _corrupt_grammar]
    elif r < 0.45:
        order = [_corrupt_contraction_case, _corrupt_homophone, _corrupt_punct, _corrupt_typo, _corrupt_grammar]
    elif r < 0.60:
        order = [_corrupt_homophone, _corrupt_contraction_case, _corrupt_grammar, _corrupt_punct, _corrupt_typo]
    elif r < 0.75:
        order = [_corrupt_typo, _corrupt_grammar, _corrupt_contraction_case, _corrupt_punct, _corrupt_homophone]
    elif r < 0.95:
        order = [_corrupt_grammar, _corrupt_typo, _corrupt_punct, _corrupt_contraction_case, _corrupt_homophone]
    else:
        order = [_corrupt_phrase_or_clarity, _corrupt_punct, _corrupt_grammar, _corrupt_typo]

    for fn in order:
        res = fn(words, rng)
        if res is not None:
            out_words, targets, tag = res
            complex_span = 1.0 if tag in ("comma_splice", "phrase", "clarity") else 0.0
            return out_words, targets, tag, complex_span
    return None


def _build_guaranteed_rule_rows(rng: random.Random) -> List[Dict[str, object]]:
    """Generate a tiny set of deterministic phrase/clarity rows for smoke coverage."""
    templates = [
        (["We", "should", "of", "checked", "the", "logs."], 1, 2, "should of->should have", False),
        (["In", "regards", "to", "your", "note,", "looks", "good."], 0, 3, "in regards to->regarding", False),
        (["We", "added", "caching", "in", "order", "to", "reduce", "latency."], 3, 6, "in order to->to", True),
        (["Due", "to", "the", "fact", "that", "it", "timed", "out,", "we", "retried."], 0, 5, "due to the fact that->because", True),
        (["Please", "revert", "back", "to", "the", "previous", "tag."], 1, 3, "revert back->revert", True),
        (["At", "this", "point", "in", "time,", "all", "checks", "pass."], 0, 5, "at this point in time->now", True),
    ]
    rows: List[Dict[str, object]] = []
    for words, start, end, rule, is_clarity in templates:
        t = _blank_targets(len(words))
        if is_clarity:
            rid = CLARITY2ID.get(rule, 0)
            if rid == 0:
                continue
            t["ops"][start] = OP2ID["$CLARITY"]
            t["clarity"][start] = rid
        else:
            rid = PHRASE2ID.get(rule, 0)
            if rid == 0:
                continue
            t["ops"][start] = OP2ID["$PHRASE_SPAN"]
            t["phrase"][start] = rid
        t["category"][start] = CATEGORY2ID["WORDY_PHRASE"]
        t["detect"][start] = DETECT2ID["ERR"]
        for j in range(start + 1, end):
            t["ops"][j] = OP2ID["$DELETE"]
            t["category"][j] = CATEGORY2ID["WORDY_PHRASE"]
            t["detect"][j] = DETECT2ID["ERR"]
        rows.append(
            _make_row(
                words=words,
                prev_words=[],
                next_words=[],
                targets=t,
                complex_span=1.0,
                source_meta={"source": "curated_rule_seed", "corruption": "clarity" if is_clarity else "phrase", "seed": rng.randint(0, 9999)},
            )
        )
    return rows


# ---------------------------------------------------------------------------
# Streaming Sources
# ---------------------------------------------------------------------------


def iter_documents(
    source: str,
    local_jsonl: Optional[str] = None,
    limit: int = 5000,
    seed: int = 42,
) -> Iterator[Tuple[str, str]]:
    """Yield ``(source_name, document_text)`` pairs from offline or HF corpora."""
    if source == "smoke":
        docs = list(OFFLINE_SMOKE_DOCS)
        rng = random.Random(seed)
        rng.shuffle(docs)
        for name, text in docs:
            yield name, text
        return

    if source == "local":
        if not local_jsonl:
            raise ValueError("--local-jsonl is required when --source=local")
        path = Path(local_jsonl)
        count = 0
        with path.open("r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                obj = json.loads(line)
                text = obj.get("text") or obj.get("content") or obj.get("summary") or ""
                if text:
                    yield f"local:{path.name}", str(text)
                    count += 1
                    if count >= limit:
                        break
        return

    try:
        from datasets import load_dataset  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "HuggingFace `datasets` package is required for streaming corpora. "
            "Install `pip install -r training/requirements.txt` or pass `--smoke` / `--source local`."
        ) from exc

    if source == "fineweb-edu":
        ds = load_dataset("HuggingFaceFW/fineweb-edu", name="sample-10BT", split="train", streaming=True)
        field = "text"
        tag = "hf:fineweb-edu"
    elif source == "tldr-17":
        ds = load_dataset("webis/tldr-17", split="train", streaming=True)
        field = "content"
        tag = "hf:tldr-17"
    elif source == "c4-200m":
        ds = load_dataset("google-research-datasets/C4_200M", split="train", streaming=True)
        field = "input"
        tag = "hf:c4-200m"
    else:
        raise ValueError(f"Unsupported source: {source}")

    count = 0
    for item in ds:
        text = item.get(field) or item.get("text") or ""
        if isinstance(text, str) and len(text.strip()) >= 20:
            yield tag, text
            count += 1
            if count >= limit:
                break


# ---------------------------------------------------------------------------
# Dataset Builder
# ---------------------------------------------------------------------------


def build_dataset(
    source: str,
    out_path: Path,
    limit: int = 200,
    clean_ratio: float = 0.40,
    seed: int = 42,
    local_jsonl: Optional[str] = None,
    schema_out: Optional[Path] = None,
) -> Dict[str, object]:
    rng = random.Random(seed)
    schema = default_schema()
    rows: List[Dict[str, object]] = []
    stats: Counter = Counter()

    for doc_src, doc_text in iter_documents(source=source, local_jsonl=local_jsonl, limit=limit, seed=seed):
        sents = split_sentences(doc_text)
        if not sents:
            continue
        sent_tokens = [tokenize_words(s) for s in sents]
        for idx, words in enumerate(sent_tokens):
            if len(words) < 3 or len(words) > 64:
                continue
            prev_words: List[str] = []
            if idx > 0:
                prev_words = sent_tokens[idx - 1][-MAX_PREV_TOKENS:]
            next_words: List[str] = []
            if idx + 1 < len(sent_tokens):
                next_words = sent_tokens[idx + 1][:MAX_NEXT_TOKENS]

            is_clean = rng.random() < clean_ratio
            if is_clean:
                row = _make_row(
                    words=words,
                    prev_words=prev_words,
                    next_words=next_words,
                    targets=_blank_targets(len(words)),
                    complex_span=0.0,
                    source_meta={"source": doc_src, "corruption": "clean", "hard_neg": True},
                )
                stats["clean"] += 1
                rows.append(row)
            else:
                res = apply_realistic_corruption(words, rng)
                if res is None:
                    row = _make_row(
                        words=words,
                        prev_words=prev_words,
                        next_words=next_words,
                        targets=_blank_targets(len(words)),
                        complex_span=0.0,
                        source_meta={"source": doc_src, "corruption": "clean_fallback"},
                    )
                    stats["clean"] += 1
                    rows.append(row)
                else:
                    bad_words, targets, tag, complex_span = res
                    row = _make_row(
                        words=bad_words,
                        prev_words=prev_words,
                        next_words=next_words,
                        targets=targets,
                        complex_span=complex_span,
                        source_meta={"source": doc_src, "corruption": tag},
                    )
                    stats[tag] += 1
                    rows.append(row)

            if len(rows) >= limit:
                break
        if len(rows) >= limit:
            break

    if source == "smoke":
        for r in _build_guaranteed_rule_rows(rng):
            rows.append(r)
            stats[str(r["source_meta"]["corruption"])] += 1  # type: ignore[index]

    # Strict validation: schema alignment + zero actionless non-$KEEP flags.
    actionless = 0
    invalid = 0
    for row in rows:
        errs = validate_row_alignment(row, schema)
        if errs:
            invalid += 1
            raise ValueError(f"Schema validation failed: {errs}")
        words_r: Sequence[str] = row["words"]  # type: ignore[assignment]
        ops_r: Sequence[int] = row["ops"]  # type: ignore[assignment]
        punct_r: Sequence[int] = row["punct"]  # type: ignore[assignment]
        morph_r: Sequence[int] = row["morph"]  # type: ignore[assignment]
        lex_r: Sequence[int] = row["lex"]  # type: ignore[assignment]
        phrase_r: Sequence[int] = row["phrase"]  # type: ignore[assignment]
        clarity_r: Sequence[int] = row["clarity"]  # type: ignore[assignment]
        for i, op_id in enumerate(ops_r):
            if op_id == OP2ID["$KEEP"]:
                continue
            applied = apply_edit_action(
                words_r[i],
                op_id,
                punct_r[i],
                morph_r[i],
                lex_r[i],
                phrase_r[i],
                clarity_r[i],
                schema=schema,
            )
            if applied is None:
                actionless += 1

    if actionless > 0:
        raise ValueError(f"Generated {actionless} actionless edit targets!")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")

    if schema_out is not None:
        save_schema(schema, schema_out)

    return {
        "rows": len(rows),
        "out": str(out_path),
        "invalid": invalid,
        "actionless": actionless,
        "breakdown": dict(sorted(stats.items())),
        "clean_fraction": round(stats["clean"] / max(1, len(rows)), 4),
    }


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Build commercial-safe T1-Plus synthetic training JSONL.")
    p.add_argument(
        "--source",
        choices=["smoke", "local", "fineweb-edu", "tldr-17", "c4-200m"],
        default="fineweb-edu",
        help="Input corpus source.",
    )
    p.add_argument("--local-jsonl", default=None, help="Path to local JSONL when --source=local.")
    p.add_argument("--out", required=True, help="Output JSONL file path.")
    p.add_argument("--schema-out", default=None, help="Optional path to dump canonical schema.json.")
    p.add_argument("--limit", type=int, default=1000, help="Maximum number of target rows to emit.")
    p.add_argument("--clean-ratio", type=float, default=0.40, help="Target ratio of clean/hard-negative rows.")
    p.add_argument("--seed", type=int, default=42, help="Deterministic RNG seed.")
    p.add_argument("--smoke", action="store_true", help="Run offline built-in smoke corpus (overrides --source).")
    return p.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    source = "smoke" if args.smoke else args.source
    limit = min(args.limit, 120) if args.smoke and args.limit == 1000 else args.limit
    summary = build_dataset(
        source=source,
        out_path=Path(args.out),
        limit=limit,
        clean_ratio=args.clean_ratio,
        seed=args.seed,
        local_jsonl=args.local_jsonl,
        schema_out=Path(args.schema_out) if args.schema_out else None,
    )
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
