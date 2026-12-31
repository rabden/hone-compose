"""Apache-2.0 3-teacher consensus distillation pipeline for T1-Plus.

Teachers (all Apache-2.0 licensed, loaded via optional ``vllm``):
  1. Qwen/Qwen3-14B
  2. Qwen/Qwen3-8B
  3. Qwen/Qwen2.5-7B-Instruct

Key precision safeguards:
  - Minimal-edit few-shot prompt anchored to the ERRANT taxonomy.
  - >= 2/3 span-level majority voting across teachers.
  - 1/3 teacher disagreements are MASKED with ``IGNORE_INDEX (-100)`` instead
    of being forced to ``$KEEP``, preventing false-negative label noise.
  - Copy-vs-edit logprob margin check (when logprobs are supplied).
  - Proper-noun / acronym preservation guard and ``±2 tokens / 15% edit ratio``
    runaway-rewrite guard.
  - Optional ``spaCy`` extraction for training-only intermediate-layer syntax
    heads (``upos``, ``deprel``, ``dep_head``).
  - Optional CAD-style (Context-Aware Distractor) acceptability filter hook.

Run ``python3 -m training.data.distill_teachers --dry-run`` to verify voting,
masking, and edit guards with zero GPU or third-party dependencies.
"""

from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple

from training.schema import (
    CATEGORY2ID,
    CLARITY2ID,
    CLARITY_RULES,
    DEPREL2ID,
    DETECT2ID,
    IGNORE_INDEX,
    LEX2ID,
    MORPH2ID,
    OP2ID,
    PHRASE2ID,
    PHRASE_RULES,
    PUNCT2ID,
    UPOS2ID,
    apply_morph,
    default_schema,
    parse_rule,
    validate_row_alignment,
)

DEFAULT_TEACHERS: Tuple[str, ...] = (
    "Qwen/Qwen3-14B",
    "Qwen/Qwen3-8B",
    "Qwen/Qwen2.5-7B-Instruct",
)

TEACHER_SYSTEM_PROMPT = """You are a strict minimal-edit English proofreader following the ERRANT taxonomy.
Rules:
1. Make ONLY objective grammar, spelling, punctuation, homophone, contraction, capitalization, or unambiguous agreement corrections.
2. Preserve meaning, register, slang fragments, technical terms, proper nouns, URLs, and ALL-CAPS acronyms.
3. If the sentence is already acceptable, return it verbatim with zero changes.
4. Never paraphrase or rewrite for style. Change at most 15% of tokens and stay within ±2 tokens of the input length.
5. Output ONLY the corrected sentence on a single line with no commentary."""

FEW_SHOT_EXAMPLES: Tuple[Tuple[str, str], ...] = (
    (
        "However the Kubernetes cluster ran fine on PostgreSQL.",
        "However, the Kubernetes cluster ran fine on PostgreSQL.",
    ),
    (
        "Their going to check whether its an API issue.",
        "They're going to check whether it's an API issue.",
    ),
    (
        "Looks great! Shipping v2.4 once CI is green.",
        "Looks great! Shipping v2.4 once CI is green.",
    ),
    (
        "We should of tested the async/await timeout before release.",
        "We should have tested the async/await timeout before release.",
    ),
    (
        "The team work hard and dont skip code review.",
        "The team works hard and don't skip code review.",
    ),
)

ACRONYM_OR_TECH_RE = re.compile(
    r"^(https?://|www\.|[A-Z0-9]{2,}s?$|[a-zA-Z]+/[a-zA-Z]+|[A-Za-z]+[A-Z][A-Za-z0-9]*$)"
)

# Pre-build lowercase lookup maps for phrase and clarity rules.
_PHRASE_SRC_TO_ID: Dict[str, Tuple[int, str]] = {}
for _pid, _prule in enumerate(PHRASE_RULES):
    _parsed = parse_rule(_prule)
    if _parsed is not None:
        _PHRASE_SRC_TO_ID[_parsed[0].lower()] = (_pid, _parsed[1])

_CLARITY_SRC_TO_ID: Dict[str, Tuple[int, str]] = {}
for _cid, _crule in enumerate(CLARITY_RULES):
    _parsed = parse_rule(_crule)
    if _parsed is not None:
        _CLARITY_SRC_TO_ID[_parsed[0].lower()] = (_cid, _parsed[1])


@dataclass(frozen=True)
class SpanEdit:
    """Minimal token-span edit ``src[start:end] -> replacement``."""

    start: int
    end: int
    replacement: Tuple[str, ...]
    errant_tag: str = "OTHER"

    @property
    def repl_text(self) -> str:
        return " ".join(self.replacement)


@dataclass
class TeacherCandidate:
    teacher: str
    output_text: str
    edit_logprob_margin: Optional[float] = None


def build_teacher_prompt(
    sentence: str,
    prev_context: str = "",
    next_context: str = "",
) -> str:
    """Build minimal-edit ERRANT-aligned few-shot prompt for teacher models."""
    lines = [TEACHER_SYSTEM_PROMPT, "", "Examples:"]
    for src, tgt in FEW_SHOT_EXAMPLES:
        lines.append(f"Input: {src}")
        lines.append(f"Output: {tgt}")
        lines.append("")
    if prev_context:
        lines.append(f"Prev context (do NOT edit): {prev_context}")
    if next_context:
        lines.append(f"Next context (do NOT edit): {next_context}")
    lines.append(f"Input: {sentence}")
    lines.append("Output:")
    return "\n".join(lines)


def _strip_trail_punct(word: str) -> Tuple[str, str]:
    m = re.search(r"([.,!?;:]+)$", word)
    if not m:
        return word, ""
    return word[: m.start()], m.group(1)


def _looks_proper_or_acronym(word: str, idx: int) -> bool:
    core, _p = _strip_trail_punct(word)
    if not core:
        return False
    if ACRONYM_OR_TECH_RE.match(core):
        return True
    if idx > 0 and core[:1].isupper() and core[1:].islower() and len(core) > 1:
        return True
    return False


# ---------------------------------------------------------------------------
# Guardrails & Edit Extraction
# ---------------------------------------------------------------------------


def passes_rewrite_guards(
    src_words: Sequence[str],
    tgt_words: Sequence[str],
    max_len_delta: int = 2,
    max_edit_ratio: float = 0.15,
    strict_proper_guard: bool = True,
) -> Tuple[bool, str]:
    """Reject runaway rewrites and destructive proper-noun / acronym mutations."""
    if not src_words:
        return False, "empty_source"
    if abs(len(tgt_words) - len(src_words)) > max_len_delta:
        return False, f"len_delta>{max_len_delta}"

    sm = difflib.SequenceMatcher(a=list(src_words), b=list(tgt_words), autojunk=False)
    changed_tokens = 0
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        changed_tokens += max(i2 - i1, j2 - j1)
        if strict_proper_guard:
            # Guard against replacing or deleting acronyms/URLs/mid-sentence proper nouns
            # unless the change is strictly trailing punctuation or identical lowercase form.
            for idx in range(i1, i2):
                src_w = src_words[idx]
                if _looks_proper_or_acronym(src_w, idx):
                    src_core, _sp = _strip_trail_punct(src_w)
                    # Check if the core survives unchanged in replacement slice
                    repl_cores = [_strip_trail_punct(w)[0] for w in tgt_words[j1:j2]]
                    if src_core not in repl_cores:
                        return False, f"protected_token_mutated:{src_core}"

    edit_ratio = changed_tokens / max(1, len(src_words))
    # Enforce 15% on normal/long sentences; allow up to 2 single-token edits on short sentences (<=13 words).
    effective_cap = max(max_edit_ratio, 2.0 / len(src_words)) if len(src_words) <= 13 else max_edit_ratio
    if edit_ratio > effective_cap + 1e-9:
        return False, f"edit_ratio={edit_ratio:.2f}>{effective_cap:.2f}"
    return True, "ok"


def extract_span_edits(src_words: Sequence[str], tgt_words: Sequence[str]) -> List[SpanEdit]:
    """Extract minimal word-span edits using ``SequenceMatcher``."""
    sm = difflib.SequenceMatcher(a=list(src_words), b=list(tgt_words), autojunk=False)
    edits: List[SpanEdit] = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        repl = tuple(tgt_words[j1:j2])
        edits.append(SpanEdit(start=i1, end=i2, replacement=repl))
    return edits


def compute_span_consensus(
    src_words: Sequence[str],
    candidates: Sequence[TeacherCandidate],
    min_votes: int = 2,
    copy_margin: float = 0.0,
    max_len_delta: int = 2,
    max_edit_ratio: float = 0.15,
) -> Dict[str, object]:
    """Aggregate teacher outputs via >=2/3 span-level majority voting.

    Returns:
        - ``accepted``: list of ``SpanEdit`` with ``votes >= min_votes``
        - ``masked_indices``: set of token indices receiving ``IGNORE_INDEX (-100)``
          due to 1/3 disagreements (never silently coerced to ``$KEEP``!)
        - ``rejected_teachers``: reasons for guarded/margin-rejected teacher outputs
        - ``vote_counts``: detailed span vote mapping for auditing
    """
    valid_outputs: List[TeacherCandidate] = []
    rejected: List[Dict[str, str]] = []

    for cand in candidates:
        tgt_words = cand.output_text.strip().split()
        # Copy-vs-edit margin check: if teacher barely prefers editing over copying, treat as copy.
        if (
            cand.edit_logprob_margin is not None
            and tgt_words != list(src_words)
            and cand.edit_logprob_margin < copy_margin
        ):
            rejected.append({"teacher": cand.teacher, "reason": f"copy_margin={cand.edit_logprob_margin:.3f}<{copy_margin:.3f}"})
            continue

        ok, reason = passes_rewrite_guards(
            src_words,
            tgt_words,
            max_len_delta=max_len_delta,
            max_edit_ratio=max_edit_ratio,
        )
        if not ok:
            rejected.append({"teacher": cand.teacher, "reason": reason})
            continue
        valid_outputs.append(cand)

    span_votes: Counter = Counter()
    for cand in valid_outputs:
        tgt_words = cand.output_text.strip().split()
        for edit in extract_span_edits(src_words, tgt_words):
            span_votes[edit] += 1

    accepted: List[SpanEdit] = []
    masked_indices: set[int] = set()

    # Sort accepted edits deterministically by highest votes, then start index.
    for edit, count in sorted(span_votes.items(), key=lambda kv: (-kv[1], kv[0].start, kv[0].end)):
        if count >= min_votes:
            # Ensure non-overlapping accepted spans.
            covered = set(range(edit.start, max(edit.end, edit.start + 1)))
            if any(
                (i >= a.start and i < max(a.end, a.start + 1))
                for a in accepted
                for i in covered
            ):
                masked_indices.update(covered)
                continue
            accepted.append(edit)
        else:
            # 1/3 disagreement -> MASK with -100 instead of forcing $KEEP!
            start = max(0, min(edit.start, len(src_words) - 1))
            end = max(start + 1, min(edit.end, len(src_words)))
            masked_indices.update(range(start, end))

    # Avoid masking tokens that already belong to a >=2/3 accepted span unless overlapping.
    for a in accepted:
        for i in range(a.start, max(a.end, a.start + 1)):
            if i < len(src_words):
                masked_indices.discard(i)

    accepted.sort(key=lambda e: (e.start, e.end))
    return {
        "accepted": accepted,
        "masked_indices": sorted(masked_indices),
        "valid_teacher_count": len(valid_outputs),
        "rejected_teachers": rejected,
        "vote_counts": [
            {"start": e.start, "end": e.end, "repl": list(e.replacement), "votes": v}
            for e, v in sorted(span_votes.items(), key=lambda kv: (kv[0].start, -kv[1]))
        ],
    }


# ---------------------------------------------------------------------------
# Mapping Accepted Spans -> Canonical T1-Plus Factored Targets
# ---------------------------------------------------------------------------


def _map_single_token_edit(
    src_word: str,
    tgt_word: str,
) -> Tuple[int, int, int, int, int, int, int]:
    """Return ``(op, punct, morph, lex, phrase, clarity, category)`` for 1->1 edit."""
    sc, sp = _strip_trail_punct(src_word)
    tc, tp = _strip_trail_punct(tgt_word)

    # Pure punctuation edit
    if sc == tc and sp != tp:
        if tp == "" and sp:
            return OP2ID["$PUNCT"], PUNCT2ID["$DELETE_PUNCT"], 0, 0, 0, 0, CATEGORY2ID["PUNCTUATION"]
        if sp == "" and f"$APPEND_{tp}" in PUNCT2ID:
            cat = CATEGORY2ID["MISSING_INTRO_COMMA"] if tp == "," else CATEGORY2ID["PUNCTUATION"]
            return OP2ID["$PUNCT"], PUNCT2ID[f"$APPEND_{tp}"], 0, 0, 0, 0, cat
        if sp and f"$REPLACE_{tp}" in PUNCT2ID:
            cat = CATEGORY2ID["COMMA_SPLICE"] if (sp == "," and tp == ";") else CATEGORY2ID["PUNCTUATION"]
            return OP2ID["$PUNCT"], PUNCT2ID[f"$REPLACE_{tp}"], 0, 0, 0, 0, cat

    # Pure casing transform
    if sc.lower() == tc.lower() and sc != tc:
        if tc == sc.capitalize():
            return OP2ID["$TRANSFORM"], 0, MORPH2ID["$CASE_CAPITAL"], 0, 0, 0, CATEGORY2ID["CONTRACTION_CASE"]
        if tc == sc.lower():
            return OP2ID["$TRANSFORM"], 0, MORPH2ID["$CASE_LOWER"], 0, 0, 0, CATEGORY2ID["CONTRACTION_CASE"]
        if tc == sc.upper():
            return OP2ID["$TRANSFORM"], 0, MORPH2ID["$CASE_UPPER"], 0, 0, 0, CATEGORY2ID["CONTRACTION_CASE"]
        if tc == sc.title():
            return OP2ID["$TRANSFORM"], 0, MORPH2ID["$CASE_TITLE"], 0, 0, 0, CATEGORY2ID["CONTRACTION_CASE"]

    # Check lexical replacement table (homophones, contractions, SVA, articles, spelling)
    lex_key = tc if tc in LEX2ID else (tc.lower() if tc.lower() in LEX2ID else None)
    if lex_key is not None:
        cat = CATEGORY2ID["SPELLING"]
        if "'" in tc and "'" not in sc:
            cat = CATEGORY2ID["CONTRACTION_CASE"]
        elif tc.lower() in {"a", "an", "the", "in", "on", "at", "to", "for", "of", "from"}:
            cat = CATEGORY2ID["ARTICLE_PREP"]
        elif tc.lower() in {"their", "there", "they're", "your", "you're", "its", "it's", "then", "than", "affect", "effect", "weather", "whether", "lose", "loose", "quiet", "quite", "passed", "past", "whose", "who's"}:
            cat = CATEGORY2ID["HOMOPHONE"]
        elif tc.lower() in {"is", "are", "was", "were", "has", "have", "does", "do", "doesn't", "don't"}:
            cat = CATEGORY2ID["SUBJECT_VERB"]
        return OP2ID["$REPLACE_LEX"], 0, 0, LEX2ID[lex_key], 0, 0, cat

    # Try deterministic morphological rule
    for mid, mlabel in enumerate(default_schema().morph_labels):
        if mid == 0 or mlabel.startswith("$MORPH_RESERVED_"):
            continue
        if apply_morph(sc, mlabel) == tc:
            cat = CATEGORY2ID["VERB_TENSE"] if mlabel.startswith("$VERB_") else (
                CATEGORY2ID["NOUN_NUMBER"] if mlabel.startswith("$NOUN_") else CATEGORY2ID["SPELLING"]
            )
            return OP2ID["$TRANSFORM"], 0, mid, 0, 0, 0, cat

    # Unrepresentable in closed T1-Plus factored head -> mask rather than lie.
    return IGNORE_INDEX, IGNORE_INDEX, IGNORE_INDEX, IGNORE_INDEX, IGNORE_INDEX, IGNORE_INDEX, IGNORE_INDEX


def build_distilled_row(
    src_words: List[str],
    candidates: Sequence[TeacherCandidate],
    prev_words: Optional[List[str]] = None,
    next_words: Optional[List[str]] = None,
    min_votes: int = 2,
    copy_margin: float = 0.0,
    source_name: str = "distill",
    spacy_nlp: object = None,
    cad_filter_fn: Optional[Callable[[str, str], bool]] = None,
) -> Dict[str, object]:
    """Build a single canonical T1-Plus training row from 3 teacher candidates."""
    n = len(src_words)
    ops = [OP2ID["$KEEP"]] * n
    punct = [PUNCT2ID["NONE"]] * n
    morph = [MORPH2ID["NONE"]] * n
    lex = [0] * n
    phrase = [0] * n
    clarity = [0] * n
    category = [CATEGORY2ID["NONE"]] * n
    detect = [DETECT2ID["OK"]] * n

    consensus = compute_span_consensus(
        src_words=src_words,
        candidates=candidates,
        min_votes=min_votes,
        copy_margin=copy_margin,
    )

    accepted: List[SpanEdit] = consensus["accepted"]  # type: ignore[assignment]
    masked_indices: List[int] = consensus["masked_indices"]  # type: ignore[assignment]

    # Apply optional CAD-style acceptability filter on accepted edit summary.
    src_text = " ".join(src_words)
    if cad_filter_fn is not None and accepted:
        kept: List[SpanEdit] = []
        for edit in accepted:
            preview = " ".join(list(src_words[: edit.start]) + list(edit.replacement) + list(src_words[edit.end :]))
            if cad_filter_fn(src_text, preview):
                kept.append(edit)
            else:
                for i in range(edit.start, min(max(edit.end, edit.start + 1), n)):
                    masked_indices.append(i)
        accepted = kept

    for edit in accepted:
        span_src = " ".join(_strip_trail_punct(w)[0] for w in src_words[edit.start : edit.end]).lower()
        span_tgt = " ".join(_strip_trail_punct(w)[0] for w in edit.replacement).lower()

        # Check phrase / clarity tables first (including 1-token left/right expansion
        # because SequenceMatcher strips shared boundary words like "should" in "should of->should have").
        matched_rule = False
        for l_pad in (0, 1):
            for r_pad in (0, 1):
                s0 = edit.start - l_pad
                s1 = edit.end + r_pad
                if s0 < 0 or s1 > n:
                    continue
                cand_src = " ".join(_strip_trail_punct(w)[0] for w in src_words[s0:s1]).lower()
                cand_tgt_words = (
                    list(src_words[s0 : edit.start])
                    + list(edit.replacement)
                    + list(src_words[edit.end : s1])
                )
                cand_tgt = " ".join(_strip_trail_punct(w)[0] for w in cand_tgt_words).lower()
                if cand_src in _CLARITY_SRC_TO_ID and _CLARITY_SRC_TO_ID[cand_src][1].lower() == cand_tgt:
                    cid, _ = _CLARITY_SRC_TO_ID[cand_src]
                    ops[s0] = OP2ID["$CLARITY"]
                    clarity[s0] = cid
                    category[s0] = CATEGORY2ID["WORDY_PHRASE"]
                    detect[s0] = DETECT2ID["ERR"]
                    for k in range(s0 + 1, s1):
                        ops[k] = OP2ID["$DELETE"]
                        category[k] = CATEGORY2ID["WORDY_PHRASE"]
                        detect[k] = DETECT2ID["ERR"]
                    matched_rule = True
                    break
                if cand_src in _PHRASE_SRC_TO_ID and _PHRASE_SRC_TO_ID[cand_src][1].lower() == cand_tgt:
                    pid, _ = _PHRASE_SRC_TO_ID[cand_src]
                    ops[s0] = OP2ID["$PHRASE_SPAN"]
                    phrase[s0] = pid
                    category[s0] = CATEGORY2ID["WORDY_PHRASE"]
                    detect[s0] = DETECT2ID["ERR"]
                    for k in range(s0 + 1, s1):
                        ops[k] = OP2ID["$DELETE"]
                        category[k] = CATEGORY2ID["WORDY_PHRASE"]
                        detect[k] = DETECT2ID["ERR"]
                    matched_rule = True
                    break
            if matched_rule:
                break

        if matched_rule:
            continue
        if edit.end - edit.start == 1 and len(edit.replacement) == 1:
            op_id, pu_id, mo_id, lx_id, ph_id, cl_id, cat_id = _map_single_token_edit(
                src_words[edit.start], edit.replacement[0]
            )
            ops[edit.start] = op_id
            punct[edit.start] = pu_id
            morph[edit.start] = mo_id
            lex[edit.start] = lx_id
            phrase[edit.start] = ph_id
            clarity[edit.start] = cl_id
            category[edit.start] = cat_id
            detect[edit.start] = IGNORE_INDEX if op_id == IGNORE_INDEX else DETECT2ID["ERR"]
        elif edit.end > edit.start and len(edit.replacement) == 0:
            for k in range(edit.start, edit.end):
                ops[k] = OP2ID["$DELETE"]
                category[k] = CATEGORY2ID["PUNCTUATION"]
                detect[k] = DETECT2ID["ERR"]
        elif edit.end == edit.start and len(edit.replacement) == 1 and edit.start > 0:
            tok = _strip_trail_punct(edit.replacement[0])[0]
            anchor = edit.start - 1
            if tok in LEX2ID:
                ops[anchor] = OP2ID["$APPEND_LEX"]
                lex[anchor] = LEX2ID[tok]
                category[anchor] = CATEGORY2ID["ARTICLE_PREP"]
                detect[anchor] = DETECT2ID["ERR"]
            else:
                masked_indices.append(anchor)
        else:
            for k in range(max(0, edit.start), min(n, max(edit.end, edit.start + 1))):
                masked_indices.append(k)

    # Mask 1/3 disagreements with IGNORE_INDEX (-100) across ALL heads.
    for idx in sorted(set(masked_indices)):
        if 0 <= idx < n:
            ops[idx] = IGNORE_INDEX
            punct[idx] = IGNORE_INDEX
            morph[idx] = IGNORE_INDEX
            lex[idx] = IGNORE_INDEX
            phrase[idx] = IGNORE_INDEX
            clarity[idx] = IGNORE_INDEX
            category[idx] = IGNORE_INDEX
            detect[idx] = IGNORE_INDEX

    row: Dict[str, object] = {
        "words": src_words,
        "prev_words": (prev_words or [])[-24:],
        "next_words": (next_words or [])[:16],
        "ops": ops,
        "punct": punct,
        "morph": morph,
        "lex": lex,
        "phrase": phrase,
        "clarity": clarity,
        "category": category,
        "detect": detect,
        "complex_span": 1.0 if len(accepted) >= 2 else 0.0,
        "source_meta": {
            "source": source_name,
            "accepted_edits": len(accepted),
            "masked_tokens": len(set(masked_indices)),
            "rejected_teachers": consensus["rejected_teachers"],
            "valid_teacher_count": consensus["valid_teacher_count"],
        },
    }

    if spacy_nlp is not None:
        aux = extract_aux_syntax(src_words, spacy_nlp)
        if aux is not None:
            row["aux_upos"] = aux["upos"]
            row["aux_deprel"] = aux["deprel"]
            row["aux_dep_head"] = aux["dep_head"]

    return row


def extract_aux_syntax(words: Sequence[str], spacy_nlp: object) -> Optional[Dict[str, List[int]]]:
    """Optional spaCy helper extracting intermediate-layer UPOS/DepRel/DepHead tags."""
    try:
        from spacy.tokens import Doc  # type: ignore

        doc = Doc(spacy_nlp.vocab, words=list(words))  # type: ignore[attr-defined]
        for _name, proc in spacy_nlp.pipeline:  # type: ignore[attr-defined]
            doc = proc(doc)
        upos = [UPOS2ID.get(tok.pos_, UPOS2ID["X"]) for tok in doc]
        deprel = [DEPREL2ID.get(tok.dep_.lower(), DEPREL2ID["dep"]) for tok in doc]
        dep_head = [tok.head.i for tok in doc]
        return {"upos": upos, "deprel": deprel, "dep_head": dep_head}
    except Exception:
        return None


def cad_acceptability_filter(src_text: str, edited_text: str) -> bool:
    """Stub/hook for CAD-style acceptability filtering.

    Replace with a lightweight acceptability scorer (e.g., perplexity ratio or
    small NLI/cola classifier) during large GPU runs to reject awkward edits.
    """
    if not edited_text.strip():
        return False
    return src_text.strip() != ""


# ---------------------------------------------------------------------------
# vLLM Multi-Teacher Runner (Optional Dependency)
# ---------------------------------------------------------------------------


def run_vllm_teachers(
    sentences: Sequence[str],
    teachers: Sequence[str],
    tensor_parallel_size: int = 1,
    max_tokens: int = 128,
) -> List[List[TeacherCandidate]]:
    """Generate minimal-edit candidates from Apache-2.0 teachers via ``vllm``."""
    try:
        from vllm import LLM, SamplingParams  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "Optional dependency `vllm` is not installed. "
            "Install `pip install vllm` on a CUDA GPU host or run with `--dry-run`."
        ) from exc

    all_candidates: List[List[TeacherCandidate]] = [[] for _ in sentences]
    prompts = [build_teacher_prompt(s) for s in sentences]
    sampling = SamplingParams(temperature=0.0, max_tokens=max_tokens, logprobs=1)

    for model_name in teachers:
        llm = LLM(model=model_name, tensor_parallel_size=tensor_parallel_size, dtype="bfloat16")
        outputs = llm.generate(prompts, sampling)
        for idx, out in enumerate(outputs):
            text = out.outputs[0].text.strip().splitlines()[0].strip() if out.outputs and out.outputs[0].text.strip() else sentences[idx]
            margin: Optional[float] = None
            all_candidates[idx].append(TeacherCandidate(teacher=model_name, output_text=text, edit_logprob_margin=margin))
        del llm
    return all_candidates


# ---------------------------------------------------------------------------
# Built-in Dry-Run Verification Suite
# ---------------------------------------------------------------------------


def run_dry_run(out_path: Optional[Path] = None, copy_margin: float = 0.05) -> Dict[str, object]:
    """Exercise 2/3 voting, 1/3 masking, copy-margin, and proper/ratio guards offline."""
    schema = default_schema()
    samples = [
        {
            "desc": "2/3 homophone + contraction consensus (3rd teacher over-edits/disagrees)",
            "words": "Their going to check whether its working.".split(),
            "cands": [
                TeacherCandidate(DEFAULT_TEACHERS[0], "They're going to check whether it's working.", 0.42),
                TeacherCandidate(DEFAULT_TEACHERS[1], "They're going to check whether it's working.", 0.31),
                TeacherCandidate(DEFAULT_TEACHERS[2], "They're going to verify whether it's working properly now.", 0.25),
            ],
        },
        {
            "desc": "1/3 optional intro comma disagreement -> MUST MASK (-100), not force $KEEP",
            "words": "Naturally we checked the latency numbers.".split(),
            "cands": [
                TeacherCandidate(DEFAULT_TEACHERS[0], "Naturally, we checked the latency numbers.", 0.18),
                TeacherCandidate(DEFAULT_TEACHERS[1], "Naturally we checked the latency numbers.", 0.00),
                TeacherCandidate(DEFAULT_TEACHERS[2], "Naturally we checked the latency numbers.", 0.00),
            ],
        },
        {
            "desc": "Proper noun / acronym guard rejects destructive rewrite of Kubernetes/API",
            "words": "The Kubernetes API handles gRPC traffic smoothly.".split(),
            "cands": [
                TeacherCandidate(DEFAULT_TEACHERS[0], "The Kubernetes API handles gRPC traffic smoothly.", 0.00),
                TeacherCandidate(DEFAULT_TEACHERS[1], "The cluster service handles RPC traffic smoothly.", 0.20),
                TeacherCandidate(DEFAULT_TEACHERS[2], "The Kubernetes API handles gRPC traffic smoothly.", 0.00),
            ],
        },
        {
            "desc": "Copy-vs-edit margin rejects speculative edit below threshold",
            "words": "The deployment finished before lunch.".split(),
            "cands": [
                TeacherCandidate(DEFAULT_TEACHERS[0], "The deployment finished prior to lunch.", 0.01),
                TeacherCandidate(DEFAULT_TEACHERS[1], "The deployment finished prior to lunch.", 0.02),
                TeacherCandidate(DEFAULT_TEACHERS[2], "The deployment finished before lunch.", 0.00),
            ],
        },
        {
            "desc": "2/3 phrase rule consensus: should of -> should have",
            "words": "We should of checked the logs.".split(),
            "cands": [
                TeacherCandidate(DEFAULT_TEACHERS[0], "We should have checked the logs.", 0.55),
                TeacherCandidate(DEFAULT_TEACHERS[1], "We should have checked the logs.", 0.48),
                TeacherCandidate(DEFAULT_TEACHERS[2], "We should of checked the logs.", 0.00),
            ],
        },
    ]

    emitted_rows: List[Dict[str, object]] = []
    report: List[Dict[str, object]] = []
    for item in samples:
        row = build_distilled_row(
            src_words=list(item["words"]),  # type: ignore[arg-type]
            candidates=item["cands"],  # type: ignore[arg-type]
            min_votes=2,
            copy_margin=copy_margin,
            source_name="dry_run",
            cad_filter_fn=cad_acceptability_filter,
        )
        errs = validate_row_alignment(row, schema)
        if errs:
            raise ValueError(f"Dry-run schema error on '{item['desc']}': {errs}")
        emitted_rows.append(row)
        report.append(
            {
                "desc": item["desc"],
                "ops": row["ops"],
                "detect": row["detect"],
                "meta": row["source_meta"],
            }
        )

    # Sanity assertions validating consensus + masking guarantees.
    assert emitted_rows[0]["detect"][0] == DETECT2ID["ERR"], "Expected 2/3 consensus ERR on 'Their'"  # type: ignore[index]
    assert emitted_rows[1]["detect"][0] == IGNORE_INDEX, "Expected 1/3 disagreement masked as -100"  # type: ignore[index]
    assert emitted_rows[2]["source_meta"]["rejected_teachers"], "Expected acronym/proper-noun guard rejection"  # type: ignore[index]
    assert emitted_rows[3]["detect"].count(DETECT2ID["ERR"]) == 0, "Expected low-margin edit rejected"  # type: ignore[index]
    assert emitted_rows[4]["ops"][1] == OP2ID["$PHRASE_SPAN"], "Expected phrase rule consensus on 'should of'"  # type: ignore[index]

    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with out_path.open("w", encoding="utf-8") as fh:
            for row in emitted_rows:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")

    return {
        "mode": "dry_run",
        "teachers": list(DEFAULT_TEACHERS),
        "samples_checked": len(emitted_rows),
        "assertions_passed": True,
        "results": report,
    }


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Apache-2.0 3-teacher consensus distillation for T1-Plus.")
    p.add_argument("--input", default=None, help="Input JSONL with {'text': ...} or {'words': ...}.")
    p.add_argument("--out", default=None, help="Output distilled JSONL path.")
    p.add_argument("--teachers", nargs="+", default=list(DEFAULT_TEACHERS), help="Teacher model IDs.")
    p.add_argument("--min-votes", type=int, default=2, help="Minimum teacher agreement (default 2 of 3).")
    p.add_argument("--copy-margin", type=float, default=0.05, help="Minimum edit-vs-copy logprob margin.")
    p.add_argument("--spacy-model", default=None, help="Optional spaCy model (e.g., en_core_web_sm) for aux syntax heads.")
    p.add_argument("--tp", type=int, default=1, help="vLLM tensor parallel size.")
    p.add_argument("--dry-run", action="store_true", help="Run offline consensus/masking/guard tests.")
    return p.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    if args.dry_run:
        res = run_dry_run(out_path=Path(args.out) if args.out else None, copy_margin=args.copy_margin)
        print(json.dumps(res, indent=2))
        return 0

    if not args.input or not args.out:
        raise SystemExit("Pass --input and --out, or use --dry-run.")

    spacy_nlp = None
    if args.spacy_model:
        import spacy  # type: ignore

        spacy_nlp = spacy.load(args.spacy_model)

    rows_in: List[Dict[str, object]] = []
    with Path(args.input).open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                rows_in.append(json.loads(line))

    sentences = [
        " ".join(r["words"]) if "words" in r else str(r.get("text", "")).strip()  # type: ignore[arg-type]
        for r in rows_in
    ]
    cand_lists = run_vllm_teachers(sentences, args.teachers, tensor_parallel_size=args.tp)

    schema = default_schema()
    out_p = Path(args.out)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    written = 0
    with out_p.open("w", encoding="utf-8") as fh:
        for src_sent, cands, raw in zip(sentences, cand_lists, rows_in):
            src_words = list(raw["words"]) if "words" in raw else src_sent.split()  # type: ignore[arg-type]
            if not src_words:
                continue
            row = build_distilled_row(
                src_words=src_words,
                candidates=cands,
                prev_words=raw.get("prev_words"),  # type: ignore[arg-type]
                next_words=raw.get("next_words"),  # type: ignore[arg-type]
                min_votes=args.min_votes,
                copy_margin=args.copy_margin,
                source_name="vllm_3teacher",
                spacy_nlp=spacy_nlp,
                cad_filter_fn=cad_acceptability_filter,
            )
            errs = validate_row_alignment(row, schema)
            if errs:
                raise ValueError(f"Row schema validation failed: {errs}")
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            written += 1

    print(json.dumps({"written": written, "out": str(out_p)}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
