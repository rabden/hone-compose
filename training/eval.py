"""T1-Plus Evaluation & Threshold Calibration Harness.

Evaluates:
  - Full single-graph ONNX (FP32 / INT8 QInt8)
  - Split-graph early-exit ONNX (prefix L1-4 + tail L5-10 + heads)
  - PyTorch checkpoint (``training.model.T1PlusSeq2Edit``)
  - Offline ``--selftest`` oracle check (zero ML deps required)

Benchmarks:
  - Embedded deterministic **Stress-30**:
      * 8 OOV / typo items
      * 12 grammar / homophone / comma / conciseness traps
      * 10 clean / tech zero-FP sentences
  - Optional **Reddit JSONL** (default ``/tmp/reddit_100.jsonl`` if present)

Metrics reported:
  - Precision, Recall, **F0.5**
  - Clean FP rate (on Stress-30 clean-10)
  - **Actionless-flag count (assert == 0)**
  - Per-category breakdown
  - Single-threaded latency ``p50`` / ``p95`` (ms)
  - Optional ``--calibrate`` grid search over ``(kc, mep)`` thresholds
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
import time
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple

from training.schema import (
    CATEGORY_LABELS,
    OP2ID,
    T1PlusSchema,
    apply_edit_action,
    compute_word_features,
    default_schema,
    format_explanation,
    load_schema,
)


# ---------------------------------------------------------------------------
# Deterministic Stress-30 Benchmark
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class StressItem:
    item_id: str
    bucket: str  # "typo" | "trap" | "clean"
    category: str
    text: str
    # Expected error word indices (0-based whitespace tokens) and acceptable target strings.
    expected_edits: Tuple[Tuple[int, str], ...] = ()
    prev_text: str = ""
    next_text: str = ""


STRESS_30: Tuple[StressItem, ...] = (
    # --- 8 OOV / Typo items ---
    StressItem("t01", "typo", "SPELLING", "We teh team pushed the hotfix.", ((1, "the"),)),
    StressItem("t02", "typo", "SPELLING", "Please recieve the signed contract today.", ((1, "receive"),)),
    StressItem("t03", "typo", "SPELLING", "That step is definitely necesary now.", ((4, "necessary"),)),
    StressItem("t04", "typo", "SPELLING", "I will check the calender tomorrow.", ((4, "calendar"),)),
    StressItem("t05", "typo", "SPELLING", "She wrote a seperat config file.", ((3, "separate"),)),
    StressItem("t06", "typo", "SPELLING", "This issue occured after deployment.", ((2, "occurred"),)),
    StressItem("t07", "typo", "SPELLING", "Can you accomodate the extra request?", ((2, "accommodate"),)),
    StressItem("t08", "typo", "SPELLING", "The summary was really helpfull yesterday.", ((4, "helpful"),)),
    # --- 12 Grammar / Homophone / Comma / Conciseness traps ---
    StressItem("g01", "trap", "MISSING_INTRO_COMMA", "However the build still failed.", ((0, "However,"),)),
    StressItem("g02", "trap", "MISSING_INTRO_COMMA", "Unfortunately we missed the deadline.", ((0, "Unfortunately,"),)),
    StressItem("g03", "trap", "HOMOPHONE", "Their going to ship the patch tonight.", ((0, "They're"),)),
    StressItem("g04", "trap", "HOMOPHONE", "The service lost it's cached index.", ((3, "its"),)),
    StressItem("g05", "trap", "HOMOPHONE", "Latency is better then before.", ((3, "than"),)),
    StressItem("g06", "trap", "CONTRACTION_CASE", "i dont think that change is safe.", ((0, "I"), (1, "don't"))),
    StressItem("g07", "trap", "CONTRACTION_CASE", "We cant deploy without green checks.", ((1, "can't"),)),
    StressItem("g08", "trap", "SUBJECT_VERB", "The team work on caching daily.", ((2, "works"),)),
    StressItem("g09", "trap", "ARTICLE_PREP", "She wrote a accurate benchmark report.", ((2, "an"),)),
    StressItem("g10", "trap", "COMMA_SPLICE", "Tests passed, deploy finished early.", ((1, "passed;"),)),
    StressItem("g11", "trap", "WORDY_PHRASE", "We should of checked the logs.", ((1, "should have"), (2, ""))),
    StressItem("g12", "trap", "WORDY_PHRASE", "We added caching in order to speed up reads.", ((3, "to"), (4, ""), (5, ""))),
    # --- 10 Clean / Tech Zero-FP sentences ---
    StressItem("c01", "clean", "NONE", "Kubernetes orchestrates containers reliably across distributed clusters."),
    StressItem("c02", "clean", "NONE", "We migrated the session store to PostgreSQL with zero downtime."),
    StressItem("c03", "clean", "NONE", "The async/await worker pool honors strict backpressure limits."),
    StressItem("c04", "clean", "NONE", "Check https://example.com/docs for the WebGPU ONNX deployment guide."),
    StressItem("c05", "clean", "NONE", "Its cache stayed warm, and their team verified every JSON response."),
    StressItem("c06", "clean", "NONE", "Looks great! Shipping v2.4 after CI turns green."),
    StressItem("c07", "clean", "NONE", "Quiet defaults help engineers focus without noisy false alarms."),
    StressItem("c08", "clean", "NONE", "The MSF team measured an FPS drop on older hardware."),
    StressItem("c09", "clean", "NONE", "Better monitoring doesn't affect throughput; it clarifies bottlenecks."),
    StressItem("c10", "clean", "NONE", "However, TypeScript lint passed with zero errors and warnings."),
)
assert len(STRESS_30) == 30


# ---------------------------------------------------------------------------
# Prediction Container & Helpers
# ---------------------------------------------------------------------------

@dataclass
class TokenPrediction:
    word_idx: int
    err_prob: float
    op_id: int
    punct_id: int = 0
    morph_id: int = 0
    lex_id: int = 0
    phrase_id: int = 0
    clarity_id: int = 0
    category_id: int = 0
    keep_prob: float = 0.0
    edit_prob: float = 0.0
    complex_span_prob: float = 0.0


def _sigmoid(x: float) -> float:
    if x >= 0:
        z = math.exp(-x)
        return 1.0 / (1.0 + z)
    z = math.exp(x)
    return z / (1.0 + z)


def _softmax(xs: Sequence[float]) -> List[float]:
    m = max(xs)
    exps = [math.exp(v - m) for v in xs]
    s = sum(exps) or 1.0
    return [v / s for v in exps]


def _fbeta(precision: float, recall: float, beta: float = 0.5) -> float:
    b2 = beta * beta
    denom = b2 * precision + recall
    if denom <= 0:
        return 0.0
    return (1.0 + b2) * precision * recall / denom


def decode_predictions(
    words: Sequence[str],
    preds: Sequence[TokenPrediction],
    kc: float = 0.50,
    mep: float = 0.50,
    schema: Optional[T1PlusSchema] = None,
    include_clarity: bool = True,
) -> Tuple[List[Dict[str, object]], int]:
    """Decode raw token predictions with ``(kc, mep)`` thresholds into Proofread-ready flags.

    Guarantees actionless flags are caught and counted explicitly so eval can
    ``assert actionless == 0`` on any shipping model/decoder.
    """
    sc = schema or default_schema()
    flags: List[Dict[str, object]] = []
    actionless = 0
    keep_id = OP2ID["$KEEP"]
    clarity_id = OP2ID["$CLARITY"]

    for p in preds:
        if p.word_idx < 0 or p.word_idx >= len(words):
            continue
        if p.op_id == keep_id:
            continue
        if p.op_id == clarity_id and not include_clarity:
            continue
        # Dual-head threshold gate: detect probability >= mep AND edit margin >= kc.
        if p.err_prob < mep:
            continue
        if (p.edit_prob - p.keep_prob) < kc:
            continue

        orig = words[p.word_idx]
        fix = apply_edit_action(
            orig,
            p.op_id,
            p.punct_id,
            p.morph_id,
            p.lex_id,
            p.phrase_id,
            p.clarity_id,
            schema=sc,
        )
        if fix is None:
            actionless += 1
            continue
        if (
            sc.op_labels[p.op_id] == "$REPLACE_LEX"
            and orig[:1].isupper()
            and not orig.isupper()
            and fix[:1].islower()
            and fix != "i"
        ):
            fix = fix[0].upper() + fix[1:]

        cat = sc.category_labels[p.category_id] if 0 <= p.category_id < len(sc.category_labels) else "NONE"
        flags.append(
            {
                "word_idx": p.word_idx,
                "orig": orig,
                "fix": fix,
                "op": sc.op_labels[p.op_id],
                "category": cat,
                "explanation": format_explanation(cat, orig=orig, fix=fix),
                "err_prob": round(p.err_prob, 4),
                "complex_span_prob": round(p.complex_span_prob, 4),
            }
        )
    return flags, actionless


# ---------------------------------------------------------------------------
# Predictor Backends (ONNX Single / Split Early-Exit / PyTorch / Self-Test)
# ---------------------------------------------------------------------------


def _build_word_subword_spans(
    words: Sequence[str],
    tokenizer: object,
    prev_words: Sequence[str] = (),
    next_words: Sequence[str] = (),
    max_seq_len: int = 128,
) -> Tuple[List[int], List[int], List[int], List[int], List[List[float]]]:
    """Pack ``[prev] [SEP] [target] [SEP] [next]`` and track first/last subword index per target word."""
    cls_id = tokenizer.cls_token_id if tokenizer.cls_token_id is not None else 0  # type: ignore[attr-defined]
    sep_id = tokenizer.sep_token_id if tokenizer.sep_token_id is not None else 1  # type: ignore[attr-defined]

    input_ids: List[int] = [cls_id]
    for w in prev_words[-24:]:
        sub = tokenizer.encode(w, add_special_tokens=False)  # type: ignore[attr-defined]
        if len(input_ids) + len(sub) >= max_seq_len - 4:
            break
        input_ids.extend(sub)
    input_ids.append(sep_id)

    first_idx: List[int] = []
    last_idx: List[int] = []
    word_feats: List[List[float]] = []
    for i, w in enumerate(words):
        sub = tokenizer.encode(w, add_special_tokens=False)  # type: ignore[attr-defined]
        if not sub:
            sub = [tokenizer.unk_token_id or 0]  # type: ignore[attr-defined]
        if len(input_ids) + len(sub) >= max_seq_len - 2:
            break
        s = len(input_ids)
        input_ids.extend(sub)
        e = len(input_ids) - 1
        first_idx.append(s)
        last_idx.append(e)
        word_feats.append(compute_word_features(w, is_sent_start=(i == 0)))

    input_ids.append(sep_id)
    for w in next_words[:16]:
        sub = tokenizer.encode(w, add_special_tokens=False)  # type: ignore[attr-defined]
        if len(input_ids) + len(sub) >= max_seq_len:
            break
        input_ids.extend(sub)

    attn_mask = [1] * len(input_ids)
    return input_ids, attn_mask, first_idx, last_idx, word_feats


def _get_head_tensor(out_map: Dict[str, object], primary: str, fallback: str) -> object:
    val = out_map.get(primary)
    if val is not None:
        return val
    return out_map[fallback]


def _outputs_dict_to_preds(
    out_map: Dict[str, object],
    num_words: int,
) -> List[TokenPrediction]:
    """Convert raw head tensors/arrays into ``TokenPrediction`` objects.

    Accepts canonical ONNX names (``*_logits``) as well as short PyTorch keys.
    """
    detect = _get_head_tensor(out_map, "detect_logits", "detect")        # [1, W, 2]
    op = _get_head_tensor(out_map, "op_logits", "op")                    # [1, W, 8]
    punct = _get_head_tensor(out_map, "punct_logits", "punct")           # [1, W, 16]
    morph = _get_head_tensor(out_map, "morph_logits", "morph")           # [1, W, 80]
    lex = _get_head_tensor(out_map, "lex_logits", "lex")                 # [1, W, 1500]
    phrase = _get_head_tensor(out_map, "phrase_logits", "phrase")        # [1, W, 500]
    clarity = _get_head_tensor(out_map, "clarity_logits", "clarity")     # [1, W, 60]
    category = _get_head_tensor(out_map, "category_logits", "category")  # [1, W, 12]

    preds: List[TokenPrediction] = []
    for i in range(num_words):
        det_row = detect[0][i]  # type: ignore[index]
        err_p = _sigmoid(float(det_row[0]))
        cx_p = _sigmoid(float(det_row[1])) if len(det_row) > 1 else 0.0

        op_row = [float(x) for x in op[0][i]]  # type: ignore[index]
        op_probs = _softmax(op_row)
        keep_p = op_probs[0]
        # Best non-$KEEP op
        best_op = 0
        best_op_p = -1.0
        for j in range(1, len(op_probs)):
            if op_probs[j] > best_op_p:
                best_op_p = op_probs[j]
                best_op = j

        pu_row = [float(x) for x in punct[0][i]]  # type: ignore[index]
        mo_row = [float(x) for x in morph[0][i]]  # type: ignore[index]
        lx_row = [float(x) for x in lex[0][i]]  # type: ignore[index]
        ph_row = [float(x) for x in phrase[0][i]]  # type: ignore[index]
        cl_row = [float(x) for x in clarity[0][i]]  # type: ignore[index]
        ca_row = [float(x) for x in category[0][i]]  # type: ignore[index]

        preds.append(
            TokenPrediction(
                word_idx=i,
                err_prob=err_p,
                op_id=best_op if best_op_p > keep_p else 0,
                punct_id=max(range(len(pu_row)), key=lambda k: pu_row[k]),
                morph_id=max(range(len(mo_row)), key=lambda k: mo_row[k]),
                lex_id=max(range(len(lx_row)), key=lambda k: lx_row[k]),
                phrase_id=max(range(len(ph_row)), key=lambda k: ph_row[k]),
                clarity_id=max(range(len(cl_row)), key=lambda k: cl_row[k]),
                category_id=max(range(len(ca_row)), key=lambda k: ca_row[k]),
                keep_prob=keep_p,
                edit_prob=best_op_p,
                complex_span_prob=cx_p,
            )
        )
    return preds


def make_onnx_predictor(
    onnx_path: Optional[str],
    prefix_path: Optional[str],
    tail_path: Optional[str],
    tokenizer_name: str,
    tau_exit: float = 0.15,
    max_seq_len: int = 128,
) -> Callable[[Sequence[str], Sequence[str], Sequence[str]], Tuple[List[TokenPrediction], bool]]:
    import numpy as np  # type: ignore
    import onnxruntime as ort  # type: ignore
    from transformers import AutoTokenizer  # type: ignore

    tok = AutoTokenizer.from_pretrained(tokenizer_name)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1

    if prefix_path and tail_path:
        sess_pre = ort.InferenceSession(prefix_path, sess_options=opts, providers=["CPUExecutionProvider"])
        sess_tail = ort.InferenceSession(tail_path, sess_options=opts, providers=["CPUExecutionProvider"])
        tail_input_names = {inp.name for inp in sess_tail.get_inputs()}

        def _predict_split(words: Sequence[str], prev_w: Sequence[str], next_w: Sequence[str]) -> Tuple[List[TokenPrediction], bool]:
            ids, mask, fidx, lidx, feats = _build_word_subword_spans(words, tok, prev_w, next_w, max_seq_len=max_seq_len)
            if not fidx:
                return [], True
            in_ids = np.array([ids], dtype=np.int64)
            in_mask = np.array([mask], dtype=np.int64)
            pre_outs = sess_pre.run(None, {"input_ids": in_ids, "attention_mask": in_mask})
            pre_names = [o.name for o in sess_pre.get_outputs()]
            pre_map = dict(zip(pre_names, pre_outs))
            exit_logits = pre_map.get("exit_err_logit")
            if exit_logits is not None:
                max_exit = max(_sigmoid(float(x)) for x in np.ravel(exit_logits))
                if max_exit < tau_exit:
                    return [], True
            raw_tail_in = {
                "hidden_state": pre_map["hidden_state"],
                "attention_mask": in_mask,
                "word_first_idx": np.array([fidx], dtype=np.int64),
                "word_last_idx": np.array([lidx], dtype=np.int64),
                "word_feats": np.array([feats], dtype=np.float32),
            }
            tail_in = {k: v for k, v in raw_tail_in.items() if k in tail_input_names}
            tail_outs = sess_tail.run(None, tail_in)
            tail_names = [o.name for o in sess_tail.get_outputs()]
            return _outputs_dict_to_preds(dict(zip(tail_names, tail_outs)), len(fidx)), False

        return _predict_split

    if not onnx_path:
        raise ValueError("Pass --onnx or both --onnx-prefix and --onnx-tail.")
    sess = ort.InferenceSession(onnx_path, sess_options=opts, providers=["CPUExecutionProvider"])
    full_input_names = {inp.name for inp in sess.get_inputs()}

    def _predict_full(words: Sequence[str], prev_w: Sequence[str], next_w: Sequence[str]) -> Tuple[List[TokenPrediction], bool]:
        ids, mask, fidx, lidx, feats = _build_word_subword_spans(words, tok, prev_w, next_w, max_seq_len=max_seq_len)
        if not fidx:
            return [], False
        raw_feed = {
            "input_ids": np.array([ids], dtype=np.int64),
            "attention_mask": np.array([mask], dtype=np.int64),
            "word_first_idx": np.array([fidx], dtype=np.int64),
            "word_last_idx": np.array([lidx], dtype=np.int64),
            "word_feats": np.array([feats], dtype=np.float32),
        }
        feed = {k: v for k, v in raw_feed.items() if k in full_input_names}
        outs = sess.run(None, feed)
        names = [o.name for o in sess.get_outputs()]
        return _outputs_dict_to_preds(dict(zip(names, outs)), len(fidx)), False

    return _predict_full


def make_torch_predictor(
    ckpt_path: str,
    tokenizer_name: str,
    backbone: str = "ettin-32m",
    device: str = "cpu",
    max_seq_len: int = 128,
) -> Callable[[Sequence[str], Sequence[str], Sequence[str]], Tuple[List[TokenPrediction], bool]]:
    """Load a PyTorch ``T1PlusSeq2Edit`` checkpoint for CPU/GPU evaluation."""
    import torch  # type: ignore
    from transformers import AutoTokenizer  # type: ignore

    from training.model import T1PlusSeq2Edit  # type: ignore

    tok = AutoTokenizer.from_pretrained(tokenizer_name)
    state = torch.load(ckpt_path, map_location=device)
    if isinstance(state, dict) and "config" in state and "state_dict" in state:
        model = T1PlusSeq2Edit.load_checkpoint(ckpt_path, map_location=device)
    else:
        model = T1PlusSeq2Edit(backbone=backbone)
        if isinstance(state, dict) and "state_dict" in state:
            model.load_state_dict(state["state_dict"], strict=True)
        elif isinstance(state, dict) and "model_state_dict" in state:
            model.load_state_dict(state["model_state_dict"], strict=True)
        elif isinstance(state, dict):
            model.load_state_dict(state, strict=True)
    model.to(device)
    model.eval()

    @torch.no_grad()
    def _predict_pt(
        words: Sequence[str],
        prev_w: Sequence[str],
        next_w: Sequence[str],
    ) -> Tuple[List[TokenPrediction], bool]:
        ids, mask, fidx, lidx, feats = _build_word_subword_spans(
            words, tok, prev_w, next_w, max_seq_len=max_seq_len
        )
        if not fidx:
            return [], False
        outs = model.forward_inference(
            input_ids=torch.tensor([ids], dtype=torch.long, device=device),
            attention_mask=torch.tensor([mask], dtype=torch.long, device=device),
            word_first_idx=torch.tensor([fidx], dtype=torch.long, device=device),
            word_last_idx=torch.tensor([lidx], dtype=torch.long, device=device),
            word_feats=torch.tensor([feats], dtype=torch.float32, device=device),
        )
        out_map = {k: v.detach().cpu().tolist() for k, v in outs.items()}
        return _outputs_dict_to_preds(out_map, len(fidx)), False

    return _predict_pt


def make_selftest_predictor(schema: T1PlusSchema) -> Callable[[Sequence[str], Sequence[str], Sequence[str]], Tuple[List[TokenPrediction], bool]]:
    """Deterministic zero-dependency predictor matching Stress-30 for harness self-test."""
    lookup: Dict[Tuple[str, ...], StressItem] = {tuple(it.text.split()): it for it in STRESS_30}
    lex_map = {w: i for i, w in enumerate(schema.lex_vocab)}
    cat_map = {c: i for i, c in enumerate(schema.category_labels)}
    punct_map = {p: i for i, p in enumerate(schema.punct_labels)}
    morph_map = {m: i for i, m in enumerate(schema.morph_labels)}
    phrase_map = {p: i for i, p in enumerate(schema.phrase_rules)}
    clarity_map = {c: i for i, c in enumerate(schema.clarity_rules)}

    def _predict(words: Sequence[str], _prev: Sequence[str], _next: Sequence[str]) -> Tuple[List[TokenPrediction], bool]:
        item = lookup.get(tuple(words))
        if item is None or not item.expected_edits:
            return [], True
        preds: List[TokenPrediction] = []
        for idx, fix in item.expected_edits:
            orig = words[idx]
            cat_id = cat_map.get(item.category, 0)
            if fix == "":
                preds.append(TokenPrediction(idx, 0.92, OP2ID["$DELETE"], category_id=cat_id, keep_prob=0.08, edit_prob=0.92))
            elif fix == orig + ",":
                preds.append(TokenPrediction(idx, 0.91, OP2ID["$PUNCT"], punct_id=punct_map["$APPEND_,"], category_id=cat_id, keep_prob=0.09, edit_prob=0.91))
            elif orig.endswith(",") and fix == orig[:-1] + ";":
                preds.append(TokenPrediction(idx, 0.89, OP2ID["$PUNCT"], punct_id=punct_map["$REPLACE_;"], category_id=cat_id, keep_prob=0.11, edit_prob=0.89))
            elif fix == orig.capitalize():
                preds.append(TokenPrediction(idx, 0.95, OP2ID["$TRANSFORM"], morph_id=morph_map["$CASE_CAPITAL"], category_id=cat_id, keep_prob=0.05, edit_prob=0.95))
            elif item.item_id == "g11" and idx == 1:
                preds.append(TokenPrediction(idx, 0.90, OP2ID["$PHRASE_SPAN"], phrase_id=phrase_map["should of->should have"], category_id=cat_id, keep_prob=0.10, edit_prob=0.90, complex_span_prob=0.72))
            elif item.item_id == "g12" and idx == 3:
                preds.append(TokenPrediction(idx, 0.86, OP2ID["$CLARITY"], clarity_id=clarity_map["in order to->to"], category_id=cat_id, keep_prob=0.14, edit_prob=0.86, complex_span_prob=0.65))
            elif fix in lex_map or fix.lower() in lex_map:
                lx_key = fix if fix in lex_map else fix.lower()
                preds.append(TokenPrediction(idx, 0.93, OP2ID["$REPLACE_LEX"], lex_id=lex_map[lx_key], category_id=cat_id, keep_prob=0.07, edit_prob=0.93))
            elif len(orig) >= 2 and orig[-1].lower() == orig[-2].lower() and orig[:-1] == fix:
                preds.append(TokenPrediction(idx, 0.88, OP2ID["$TRANSFORM"], morph_id=morph_map["$TRIM_TRAILING_DUP"], category_id=cat_id, keep_prob=0.12, edit_prob=0.88))
            else:
                preds.append(TokenPrediction(idx, 0.88, OP2ID["$TRANSFORM"], morph_id=morph_map["$SUFFIX_DROP_S"], category_id=cat_id, keep_prob=0.12, edit_prob=0.88))
        return preds, False

    return _predict


# ---------------------------------------------------------------------------
# Evaluation Engine
# ---------------------------------------------------------------------------


def evaluate_stress30(
    predictor: Callable[[Sequence[str], Sequence[str], Sequence[str]], Tuple[List[TokenPrediction], bool]],
    schema: T1PlusSchema,
    kc: float = 0.0,
    mep: float = 0.50,
    include_clarity: bool = True,
) -> Dict[str, object]:
    tp = fp = fn = 0
    clean_fp = 0
    actionless_total = 0
    early_exits = 0
    latencies_ms: List[float] = []
    per_cat: Dict[str, Counter] = defaultdict(Counter)

    for item in STRESS_30:
        words = item.text.split()
        prev_w = item.prev_text.split() if item.prev_text else []
        next_w = item.next_text.split() if item.next_text else []

        t0 = time.perf_counter()
        raw_preds, exited_early = predictor(words, prev_w, next_w)
        latencies_ms.append((time.perf_counter() - t0) * 1000.0)
        if exited_early:
            early_exits += 1

        flags, actionless = decode_predictions(words, raw_preds, kc=kc, mep=mep, schema=schema, include_clarity=include_clarity)
        actionless_total += actionless

        gold_map = {idx: fix for idx, fix in item.expected_edits}
        pred_map = {int(f["word_idx"]): str(f["fix"]) for f in flags}

        if item.bucket == "clean":
            if pred_map:
                clean_fp += 1
                fp += len(pred_map)
                per_cat["CLEAN_FP"]["fp"] += len(pred_map)
            else:
                per_cat["CLEAN_OK"]["tn"] += 1
            continue

        for idx, gold_fix in gold_map.items():
            if idx in pred_map and pred_map[idx] == gold_fix:
                tp += 1
                per_cat[item.category]["tp"] += 1
            else:
                fn += 1
                per_cat[item.category]["fn"] += 1
                if idx in pred_map:
                    fp += 1
                    per_cat[item.category]["fp"] += 1
        for idx in pred_map:
            if idx not in gold_map:
                fp += 1
                per_cat[item.category]["fp"] += 1

    precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
    recall = tp / (tp + fn) if (tp + fn) > 0 else 0.0
    f05 = _fbeta(precision, recall, beta=0.5)
    clean_count = sum(1 for it in STRESS_30 if it.bucket == "clean")

    sorted_lat = sorted(latencies_ms)
    p50 = statistics.median(sorted_lat) if sorted_lat else 0.0
    p95 = sorted_lat[min(len(sorted_lat) - 1, int(len(sorted_lat) * 0.95))] if sorted_lat else 0.0

    assert actionless_total == 0, f"Actionless flag invariant violated: {actionless_total}"

    return {
        "benchmark": "stress_30",
        "kc": round(kc, 3),
        "mep": round(mep, 3),
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f05": round(f05, 4),
        "clean_fp_sentences": clean_fp,
        "clean_fp_rate": round(clean_fp / max(1, clean_count), 4),
        "actionless_flags": actionless_total,
        "early_exit_rate": round(early_exits / max(1, len(STRESS_30)), 4),
        "latency_p50_ms": round(p50, 3),
        "latency_p95_ms": round(p95, 3),
        "per_category": {k: dict(v) for k, v in sorted(per_cat.items())},
    }


def evaluate_reddit_jsonl(
    reddit_path: Path,
    predictor: Callable[[Sequence[str], Sequence[str], Sequence[str]], Tuple[List[TokenPrediction], bool]],
    schema: T1PlusSchema,
    kc: float = 0.0,
    mep: float = 0.50,
    limit: int = 100,
) -> Dict[str, object]:
    total_paras = 0
    flagged_paras = 0
    total_flags = 0
    actionless_total = 0
    early_exits = 0
    latencies_ms: List[float] = []
    cat_counts: Counter = Counter()

    with reddit_path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            obj = json.loads(line)
            words = str(obj.get("text", "")).split()[:96]
            if not words:
                continue
            t0 = time.perf_counter()
            raw_preds, exited = predictor(words, [], [])
            latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            if exited:
                early_exits += 1
            flags, actionless = decode_predictions(words, raw_preds, kc=kc, mep=mep, schema=schema)
            actionless_total += actionless
            total_paras += 1
            total_flags += len(flags)
            if flags:
                flagged_paras += 1
            for f in flags:
                cat_counts[str(f["category"])] += 1
            if total_paras >= limit:
                break

    assert actionless_total == 0, f"Reddit actionless flag invariant violated: {actionless_total}"
    sorted_lat = sorted(latencies_ms)
    return {
        "benchmark": str(reddit_path),
        "paragraphs": total_paras,
        "flagged_paragraphs": flagged_paras,
        "total_flags": total_flags,
        "flags_per_para": round(total_flags / max(1, total_paras), 3),
        "actionless_flags": actionless_total,
        "early_exit_rate": round(early_exits / max(1, total_paras), 4),
        "latency_p50_ms": round(statistics.median(sorted_lat) if sorted_lat else 0.0, 3),
        "latency_p95_ms": round(sorted_lat[min(len(sorted_lat) - 1, int(len(sorted_lat) * 0.95))] if sorted_lat else 0.0, 3),
        "categories": dict(sorted(cat_counts.items())),
    }


def calibrate_thresholds(
    predictor: Callable[[Sequence[str], Sequence[str], Sequence[str]], Tuple[List[TokenPrediction], bool]],
    schema: T1PlusSchema,
    max_clean_fp_rate: float = 0.0,
) -> Dict[str, object]:
    """Grid search ``(kc, mep)`` maximizing F0.5 subject to clean FP cap."""
    kc_grid = [0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]
    mep_grid = [0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
    best: Optional[Dict[str, object]] = None
    for kc in kc_grid:
        for mep in mep_grid:
            res = evaluate_stress30(predictor, schema, kc=kc, mep=mep)
            if float(res["clean_fp_rate"]) > max_clean_fp_rate:  # type: ignore[arg-type]
                continue
            if best is None or float(res["f05"]) > float(best["f05"]):  # type: ignore[arg-type]
                best = res
    return {"best": best, "max_clean_fp_rate": max_clean_fp_rate}


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Evaluate T1-Plus ONNX / PyTorch model on Stress-30 + Reddit.")
    p.add_argument("--onnx", default=None, help="Path to single-graph ONNX model.")
    p.add_argument("--onnx-prefix", default=None, help="Path to split-graph L1-4 prefix ONNX.")
    p.add_argument("--onnx-tail", default=None, help="Path to split-graph L5-10 + heads tail ONNX.")
    p.add_argument("--ckpt", default=None, help="Path to PyTorch T1PlusSeq2Edit checkpoint (.pt).")
    p.add_argument("--backbone", default="ettin-32m", help="Backbone name when loading --ckpt.")
    p.add_argument("--tokenizer", default="jhu-clsp/ettin-encoder-32m", help="HF tokenizer ID or local path.")
    p.add_argument("--schema", default=None, help="Optional path to exported schema.json.")
    p.add_argument("--reddit", default="/tmp/reddit_100.jsonl", help="Optional Reddit JSONL path.")
    p.add_argument("--kc", type=float, default=0.0, help="Edit-vs-keep probability margin threshold.")
    p.add_argument("--mep", type=float, default=0.50, help="Detection head minimum error probability.")
    p.add_argument("--tau-exit", type=float, default=0.15, help="Early-exit threshold for split-graph ONNX.")
    p.add_argument("--calibrate", action="store_true", help="Run (kc, mep) grid-search calibration.")
    p.add_argument("--selftest", action="store_true", help="Run zero-dependency eval harness self-test.")
    p.add_argument("--out", default=None, help="Optional JSON report output path.")
    return p.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    schema = load_schema(args.schema) if args.schema else default_schema()

    if args.selftest:
        predictor = make_selftest_predictor(schema)
    elif args.ckpt:
        predictor = make_torch_predictor(
            ckpt_path=args.ckpt,
            tokenizer_name=args.tokenizer,
            backbone=args.backbone,
            max_seq_len=schema.max_seq_len,
        )
    else:
        predictor = make_onnx_predictor(
            onnx_path=args.onnx,
            prefix_path=args.onnx_prefix,
            tail_path=args.onnx_tail,
            tokenizer_name=args.tokenizer,
            tau_exit=args.tau_exit,
            max_seq_len=schema.max_seq_len,
        )

    report: Dict[str, object] = {
        "stress_30": evaluate_stress30(predictor, schema, kc=args.kc, mep=args.mep),
    }

    if args.calibrate:
        report["calibration"] = calibrate_thresholds(predictor, schema, max_clean_fp_rate=0.0)

    reddit_p = Path(args.reddit) if args.reddit else None
    if reddit_p is not None and reddit_p.exists():
        report["reddit"] = evaluate_reddit_jsonl(reddit_p, predictor, schema, kc=args.kc, mep=args.mep)

    text = json.dumps(report, indent=2)
    print(text)
    if args.out:
        out_p = Path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(text + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
