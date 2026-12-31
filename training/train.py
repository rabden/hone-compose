#!/usr/bin/env python3
"""
T1-Plus Seq2Edit Trainer (`stage 1 | 2 | 3 | epo`).

Features:
  - Supports `--backbone` (`ettin-32m`, `ettin-17m`, `minilm-l6`, `tiny-test`),
    optional `--trimmed-model-dir` (from `trim_vocab.py`) and `--emb-dim`.
  - Cross-sentence context packing (`[prev_<=24] [SEP] [target] [SEP] [next_<=16]`,
    `MAX_SEQ_LEN=128`), masking context words and teacher 1/3 disagreements to
    `IGNORE_INDEX=-100`.
  - Supports `--fp16` / `--bf16`, `--batch-size`, `--grad-accum`, `--lr`, `--epochs`,
    `--clean-neg-oversample`, and `--hard-neg-mine`.
  - Stage `epo`: **Edit-wise Preference Optimization** (DPO-style margin on chosen
    minimal edit tags vs rejected overcorrected / false-positive edit tags, with
    higher weight on edited tokens).
  - `--smoke`: runs a fast 2-step CPU training loop with `tiny-test` + `/tmp/t1_smoke.jsonl`
    (generating a tiny synthetic smoke file if missing).
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import random
import zlib
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import torch
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from training.model import (
    WORD_FEAT_DIM,
    T1PlusSeq2Edit,
    compute_t1plus_loss,
    count_parameters,
    extract_word_feats,
)
from training.schema import (
    IGNORE_INDEX,
    MAX_NEXT_TOKENS,
    MAX_PREV_TOKENS,
    MAX_SEQ_LEN,
    OP_LABELS,
    pack_context,
)


# ---------------------------------------------------------------------------
# Lightweight Deterministic Tokenizer Fallback for `tiny-test` / Offline Smoke
# ---------------------------------------------------------------------------


class HashWordTokenizer:
    """Zero-download deterministic tokenizer mapping words to integer IDs in [4, vocab_size)."""

    def __init__(self, vocab_size: int = 512) -> None:
        self.vocab_size = vocab_size
        self.pad_token_id = 0
        self.unk_token_id = 1
        self.cls_token_id = 2
        self.sep_token_id = 3

    def tokenize_word(self, word: str) -> List[int]:
        if word == "[SEP]":
            return [self.sep_token_id]
        if word == "[CLS]":
            return [self.cls_token_id]
        # Deterministic CRC32 hash across Python processes (unlike built-in hash()).
        idx = 4 + (zlib.crc32(word.encode("utf-8")) % (self.vocab_size - 4))
        return [idx]


def _load_tokenizer(backbone: str, trimmed_model_dir: Optional[str], model_vocab_size: int):
    if backbone == "tiny-test":
        return HashWordTokenizer(vocab_size=model_vocab_size), True
    from transformers import AutoTokenizer

    from training.model import BACKBONE_SPECS

    src = trimmed_model_dir or str(BACKBONE_SPECS[backbone]["hf_name"])
    return AutoTokenizer.from_pretrained(src, use_fast=True), False


# ---------------------------------------------------------------------------
# JSONL Loading, Context Packing & Alignment
# ---------------------------------------------------------------------------


def _read_jsonl(path: Path) -> List[Dict[str, object]]:
    rows: List[Dict[str, object]] = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def _ensure_smoke_jsonl(path: Path) -> Path:
    """Create a tiny valid canonical JSONL file if `/tmp/t1_smoke.jsonl` doesn't exist."""
    if path.exists() and path.stat().st_size > 0:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    samples = [
        {
            "words": ["However", "she", "dont", "like", "apples"],
            "prev_words": ["Yesterday", "we", "talked."],
            "next_words": ["We", "bought", "oranges."],
            "ops": [2, 0, 4, 0, 0],
            "punct": [1, 0, 0, 0, 0],
            "morph": [0, 0, 0, 0, 0],
            "lex": [0, 0, 10, 0, 0],
            "phrase": [0, 0, 0, 0, 0],
            "clarity": [0, 0, 0, 0, 0],
            "category": [2, 0, 10, 0, 0],
            "detect": [1, 0, 1, 0, 0],
            "complex_span": 0,
            "source_meta": {"split": "smoke"},
        },
        {
            "words": ["Kubernetes", "runs", "containers", "reliably."],
            "prev_words": [],
            "next_words": [],
            "ops": [0, 0, 0, 0],
            "punct": [0, 0, 0, 0],
            "morph": [0, 0, 0, 0],
            "lex": [0, 0, 0, 0],
            "phrase": [0, 0, 0, 0],
            "clarity": [0, 0, 0, 0],
            "category": [0, 0, 0, 0],
            "detect": [0, 0, 0, 0],
            "complex_span": 0,
            "source_meta": {"split": "smoke_clean"},
        },
        {
            "words": ["In", "order", "to", "ship", "faster", "we", "tested", "it"],
            "prev_words": [],
            "next_words": [],
            "ops": [7, 0, 0, 0, 2, 0, 0, 2],
            "punct": [0, 0, 0, 0, 1, 0, 0, 2],
            "morph": [0, 0, 0, 0, 0, 0, 0, 0],
            "lex": [0, 0, 0, 0, 0, 0, 0, 0],
            "phrase": [0, 0, 0, 0, 0, 0, 0, 0],
            "clarity": [1, 0, 0, 0, 0, 0, 0, 0],
            "category": [11, 0, 0, 0, 2, 0, 0, 3],
            "detect": [1, 0, 0, 0, 1, 0, 0, 1],
            "complex_span": 1,
            "source_meta": {"split": "smoke_clarity"},
        },
        {
            "words": ["Their", "going", "to", "the", "store", "today."],
            "prev_words": ["Hey,"],
            "next_words": [],
            "ops": [4, 0, 0, 0, 0, 0],
            "punct": [0, 0, 0, 0, 0, 0],
            "morph": [0, 0, 0, 0, 0, 0],
            "lex": [5, 0, 0, 0, 0, 0],
            "phrase": [0, 0, 0, 0, 0, 0],
            "clarity": [0, 0, 0, 0, 0, 0],
            "category": [9, 0, 0, 0, 0, 0],
            "detect": [1, 0, 0, 0, 0, 0],
            "complex_span": 0,
            "source_meta": {"split": "smoke_homophone"},
        },
    ]
    with path.open("w", encoding="utf-8") as f:
        for row in samples:
            f.write(json.dumps(row) + "\n")
    return path


def _row_is_clean(row: Dict[str, object]) -> bool:
    det = row.get("detect", [])
    if not isinstance(det, list):
        return False
    return all((v == 0 or v == IGNORE_INDEX) for v in det)


def _encode_row(
    row: Dict[str, object],
    tokenizer,
    is_hash_tok: bool,
    max_seq_len: int = MAX_SEQ_LEN,
) -> Dict[str, object]:
    """Pack `[CLS] prev [SEP] target [SEP] next [SEP]` and align word-level labels."""
    target_words: List[str] = [str(w) for w in row["words"]]  # type: ignore[index]
    prev_words: List[str] = [str(w) for w in (row.get("prev_words") or [])]  # type: ignore[union-attr]
    next_words: List[str] = [str(w) for w in (row.get("next_words") or [])]  # type: ignore[union-attr]

    packed_words, target_mask = pack_context(
        prev_words=prev_words,
        target_words=target_words,
        next_words=next_words,
        max_prev=MAX_PREV_TOKENS,
        max_next=MAX_NEXT_TOKENS,
    )

    cls_id = getattr(tokenizer, "cls_token_id", None)
    if cls_id is None:
        cls_id = getattr(tokenizer, "bos_token_id", 0) or 0
    sep_id = getattr(tokenizer, "sep_token_id", None)
    if sep_id is None:
        sep_id = getattr(tokenizer, "eos_token_id", 0) or 0
    pad_id = getattr(tokenizer, "pad_token_id", 0) or 0
    unk_id = getattr(tokenizer, "unk_token_id", 0) or 0

    input_ids: List[int] = [int(cls_id)]
    word_first: List[int] = []
    word_last: List[int] = []
    kept_words: List[str] = []
    kept_is_target: List[bool] = []
    target_word_positions: List[int] = []
    sent_start_flags: List[bool] = []

    exit_err: List[int] = [IGNORE_INDEX]  # for [CLS]
    target_idx_cursor = 0
    target_det = row.get("detect", [0] * len(target_words))

    prev_was_sep = True
    for word, is_tgt in zip(packed_words, target_mask):
        if word == "[SEP]":
            if len(input_ids) >= max_seq_len:
                break
            input_ids.append(int(sep_id))
            exit_err.append(IGNORE_INDEX)
            prev_was_sep = True
            continue

        if is_hash_tok:
            sub_ids = tokenizer.tokenize_word(word)
        else:
            sub_ids = tokenizer.encode(word, add_special_tokens=False)
            if not sub_ids:
                sub_ids = [int(unk_id)]

        # Reserve 1 slot for trailing [SEP].
        if len(input_ids) + len(sub_ids) >= max_seq_len:
            if is_tgt:
                # Truncate target gracefully when sentence exceeds max_seq_len.
                break
            else:
                continue

        first_pos = len(input_ids)
        input_ids.extend(int(i) for i in sub_ids)
        last_pos = len(input_ids) - 1

        word_first.append(first_pos)
        word_last.append(last_pos)
        kept_words.append(word)
        kept_is_target.append(bool(is_tgt))
        sent_start_flags.append(prev_was_sep)
        prev_was_sep = False

        if is_tgt:
            target_word_positions.append(target_idx_cursor)
            det_val = int(target_det[target_idx_cursor]) if target_idx_cursor < len(target_det) else IGNORE_INDEX  # type: ignore[index]
            exit_err.extend([det_val] * len(sub_ids))
            target_idx_cursor += 1
        else:
            target_word_positions.append(-1)
            exit_err.extend([IGNORE_INDEX] * len(sub_ids))

    if len(input_ids) < max_seq_len:
        input_ids.append(int(sep_id))
        exit_err.append(IGNORE_INDEX)

    if not word_first:
        # Degenerate empty-line fallback to keep batch collation safe.
        word_first = [0]
        word_last = [0]
        kept_words = [""]
        kept_is_target = [False]
        target_word_positions = [-1]
        sent_start_flags = [True]

    def align_head(key: str, default_val: int = IGNORE_INDEX) -> List[int]:
        raw = row.get(key)
        out: List[int] = []
        for tpos in target_word_positions:
            if tpos < 0 or raw is None or not isinstance(raw, list) or tpos >= len(raw):
                out.append(default_val)
            else:
                out.append(int(raw[tpos]))
        return out

    # Map target word indices -> packed word indices so biaffine aux_dep_head stays aligned
    # even when prev_words are prepended before [SEP].
    target_to_packed = {tpos: p_idx for p_idx, tpos in enumerate(target_word_positions) if tpos >= 0}
    raw_dep_head = row.get("aux_dep_head")
    aligned_dep_head: Optional[List[int]] = None
    if isinstance(raw_dep_head, list):
        aligned_dep_head = []
        for tpos in target_word_positions:
            if tpos < 0 or tpos >= len(raw_dep_head):
                aligned_dep_head.append(IGNORE_INDEX)
            else:
                h_tgt = int(raw_dep_head[tpos])
                if h_tgt == IGNORE_INDEX or h_tgt not in target_to_packed:
                    aligned_dep_head.append(IGNORE_INDEX)
                else:
                    aligned_dep_head.append(target_to_packed[h_tgt])

    # Optional rejected targets for EPO stage.
    rej_ops = align_head("rejected_ops") if "rejected_ops" in row else None
    rej_det = align_head("rejected_detect") if "rejected_detect" in row else None

    return {
        "input_ids": input_ids,
        "pad_id": int(pad_id),
        "word_first": word_first,
        "word_last": word_last,
        "word_feats": extract_word_feats(kept_words, sent_start_flags),
        "exit_err": exit_err,
        "detect": align_head("detect"),
        "op": align_head("ops"),
        "punct": align_head("punct"),
        "morph": align_head("morph"),
        "lex": align_head("lex"),
        "phrase": align_head("phrase"),
        "clarity": align_head("clarity"),
        "category": align_head("category"),
        "complex_span": float(row.get("complex_span", 0.0)),
        "aux_upos": align_head("aux_upos") if "aux_upos" in row else None,
        "aux_deprel": align_head("aux_deprel") if "aux_deprel" in row else None,
        "aux_dep_head": aligned_dep_head,
        "rejected_op": rej_ops,
        "rejected_detect": rej_det,
        "sample_weight": float(row.get("sample_weight", 1.0)),
        "is_clean": _row_is_clean(row),
    }


class T1PlusDataset(Dataset):
    def __init__(
        self,
        rows: List[Dict[str, object]],
        tokenizer,
        is_hash_tok: bool,
        max_seq_len: int = MAX_SEQ_LEN,
        clean_neg_oversample: float = 1.0,
        seed: int = 42,
    ) -> None:
        super().__init__()
        encoded = [_encode_row(r, tokenizer, is_hash_tok, max_seq_len=max_seq_len) for r in rows]
        if clean_neg_oversample > 1.0:
            clean_items = [x for x in encoded if x["is_clean"]]
            extra_n = int(round(len(clean_items) * (clean_neg_oversample - 1.0)))
            if clean_items and extra_n > 0:
                rng = random.Random(seed)
                encoded.extend(rng.choices(clean_items, k=extra_n))
        self.items = encoded

    def __len__(self) -> int:
        return len(self.items)

    def __getitem__(self, idx: int) -> Dict[str, object]:
        return self.items[idx]


def collate_t1plus(batch: List[Dict[str, object]]) -> Dict[str, torch.Tensor]:
    b = len(batch)
    max_s = max(len(x["input_ids"]) for x in batch)  # type: ignore[arg-type]
    max_w = max(len(x["word_first"]) for x in batch)  # type: ignore[arg-type]
    pad_id = int(batch[0]["pad_id"])

    input_ids = torch.full((b, max_s), pad_id, dtype=torch.long)
    attention_mask = torch.zeros((b, max_s), dtype=torch.long)
    exit_err = torch.full((b, max_s), IGNORE_INDEX, dtype=torch.long)

    word_first = torch.zeros((b, max_w), dtype=torch.long)
    word_last = torch.zeros((b, max_w), dtype=torch.long)
    word_feats = torch.zeros((b, max_w, WORD_FEAT_DIM), dtype=torch.float32)

    head_keys = ("detect", "op", "punct", "morph", "lex", "phrase", "clarity", "category")
    head_tensors = {k: torch.full((b, max_w), IGNORE_INDEX, dtype=torch.long) for k in head_keys}
    complex_span = torch.zeros((b,), dtype=torch.float32)
    sample_weights = torch.ones((b, max_w), dtype=torch.float32)

    has_aux = any(x["aux_upos"] is not None for x in batch)
    has_rej = any(x["rejected_op"] is not None for x in batch)
    aux_upos = torch.full((b, max_w), IGNORE_INDEX, dtype=torch.long) if has_aux else None
    aux_deprel = torch.full((b, max_w), IGNORE_INDEX, dtype=torch.long) if has_aux else None
    aux_dep_head = torch.full((b, max_w), IGNORE_INDEX, dtype=torch.long) if has_aux else None
    rejected_op = torch.full((b, max_w), IGNORE_INDEX, dtype=torch.long) if has_rej else None
    rejected_detect = torch.full((b, max_w), IGNORE_INDEX, dtype=torch.long) if has_rej else None

    for i, item in enumerate(batch):
        ids = item["input_ids"]  # type: ignore[assignment]
        s = len(ids)
        input_ids[i, :s] = torch.tensor(ids, dtype=torch.long)
        attention_mask[i, :s] = 1
        exit_err[i, :s] = torch.tensor(item["exit_err"], dtype=torch.long)

        wf = item["word_first"]  # type: ignore[assignment]
        wl = item["word_last"]   # type: ignore[assignment]
        w = len(wf)
        word_first[i, :w] = torch.tensor(wf, dtype=torch.long)
        word_last[i, :w] = torch.tensor(wl, dtype=torch.long)
        word_feats[i, :w] = torch.tensor(item["word_feats"], dtype=torch.float32)
        sample_weights[i, :w] = float(item["sample_weight"])
        complex_span[i] = float(item["complex_span"])

        for k in head_keys:
            head_tensors[k][i, :w] = torch.tensor(item[k], dtype=torch.long)

        if has_aux and aux_upos is not None and item["aux_upos"] is not None:
            aux_upos[i, :w] = torch.tensor(item["aux_upos"], dtype=torch.long)
        if has_aux and aux_deprel is not None and item["aux_deprel"] is not None:
            aux_deprel[i, :w] = torch.tensor(item["aux_deprel"], dtype=torch.long)
        if has_aux and aux_dep_head is not None and item["aux_dep_head"] is not None:
            aux_dep_head[i, :w] = torch.tensor(item["aux_dep_head"], dtype=torch.long)
        if has_rej and rejected_op is not None and item["rejected_op"] is not None:
            rejected_op[i, :w] = torch.tensor(item["rejected_op"], dtype=torch.long)
        if has_rej and rejected_detect is not None and item["rejected_detect"] is not None:
            rejected_detect[i, :w] = torch.tensor(item["rejected_detect"], dtype=torch.long)

    out: Dict[str, torch.Tensor] = {
        "input_ids": input_ids,
        "attention_mask": attention_mask,
        "word_first_idx": word_first,
        "word_last_idx": word_last,
        "word_feats": word_feats,
        "exit_err": exit_err,
        "complex_span": complex_span,
        "sample_weights": sample_weights,
        **head_tensors,
    }
    if aux_upos is not None:
        out["aux_upos"] = aux_upos
    if aux_deprel is not None:
        out["aux_deprel"] = aux_deprel
    if aux_dep_head is not None:
        out["aux_dep_head"] = aux_dep_head
    if rejected_op is not None:
        out["rejected_op"] = rejected_op
    if rejected_detect is not None:
        out["rejected_detect"] = rejected_detect
    return out


# ---------------------------------------------------------------------------
# Edit-wise Preference Optimization (EPO) — DPO Margin Weighted on Edit Tokens
# ---------------------------------------------------------------------------


def compute_epo_loss(
    policy_op_logits: torch.Tensor,
    ref_op_logits: torch.Tensor,
    chosen_op: torch.Tensor,
    rejected_op: torch.Tensor,
    beta: float = 0.2,
    edit_weight: float = 2.5,
    ignore_index: int = IGNORE_INDEX,
) -> torch.Tensor:
    """
    Token-weighted Edit-wise Preference Optimization (EPO) loss inspired by
    Liang et al. (COLING 2025):

      delta_i = beta * [ (log pi(y_w) - log pi_ref(y_w))
                       - (log pi(y_l) - log pi_ref(y_l)) ]
      L_EPO = sum(w_i * (-log sigmoid(delta_i))) / sum(w_i)

    Tokens where chosen != rejected (actual edit / overcorrection decisions) get
    weight `edit_weight > 1.0`, directly suppressing false-positive overcorrections.
    """
    valid = (chosen_op != ignore_index) & (rejected_op != ignore_index)
    if not torch.any(valid):
        return policy_op_logits.sum() * 0.0

    pi_logp = F.log_softmax(policy_op_logits, dim=-1)
    ref_logp = F.log_softmax(ref_op_logits.detach(), dim=-1)

    c_safe = chosen_op.clamp(min=0)
    r_safe = rejected_op.clamp(min=0)

    pi_c = pi_logp.gather(-1, c_safe.unsqueeze(-1)).squeeze(-1)
    pi_r = pi_logp.gather(-1, r_safe.unsqueeze(-1)).squeeze(-1)
    ref_c = ref_logp.gather(-1, c_safe.unsqueeze(-1)).squeeze(-1)
    ref_r = ref_logp.gather(-1, r_safe.unsqueeze(-1)).squeeze(-1)

    margin = beta * ((pi_c - ref_c) - (pi_r - ref_r))
    pair_loss = -F.logsigmoid(margin)

    # Higher weight on tokens where chosen & rejected disagree (or either edits away from $KEEP).
    is_disagree = (chosen_op != rejected_op) | (chosen_op > 0) | (rejected_op > 0)
    weights = torch.where(is_disagree, torch.full_like(pair_loss, edit_weight), torch.ones_like(pair_loss))
    weights = weights * valid.to(dtype=pair_loss.dtype)
    return (pair_loss * weights).sum() / weights.sum().clamp(min=1e-6)


def synthesize_rejected_ops(
    policy_op_logits: torch.Tensor,
    chosen_op: torch.Tensor,
    ignore_index: int = IGNORE_INDEX,
) -> torch.Tensor:
    """
    When explicit rejected tags are absent in EPO JSONL, synthesize realistic
    hard-negative rejected tags: model's highest-scoring wrong edit (preferring
    false-positive edits on `$KEEP` tokens and overcorrections on edited tokens).
    """
    with torch.no_grad():
        preds = policy_op_logits.argmax(dim=-1)
        rejected = preds.clone()
        # Where model already agreed with chosen, pick the strongest competing edit option.
        same = (preds == chosen_op) & (chosen_op != ignore_index)
        if torch.any(same):
            masked = policy_op_logits.clone()
            idx_exp = chosen_op.clamp(min=0).unsqueeze(-1)
            masked.scatter_(-1, idx_exp, float("-inf"))
            alt = masked.argmax(dim=-1)
            rejected = torch.where(same, alt, rejected)
        rejected = torch.where(chosen_op == ignore_index, torch.full_like(rejected, ignore_index), rejected)
    return rejected


# ---------------------------------------------------------------------------
# Hard-Negative Mining Helper (Stage 3)
# ---------------------------------------------------------------------------


@torch.no_grad()
def mine_hard_negatives(
    model: T1PlusSeq2Edit,
    rows: List[Dict[str, object]],
    tokenizer,
    is_hash_tok: bool,
    device: torch.device,
    fp_threshold: float = 0.25,
    max_multiplier: int = 2,
) -> List[Dict[str, object]]:
    """Duplicate clean sentences where the model emits high false-positive `p_err`."""
    was_training = model.training
    model.eval()
    mined: List[Dict[str, object]] = []
    clean_rows = [r for r in rows if _row_is_clean(r)]
    if not clean_rows:
        return rows

    ds = T1PlusDataset(clean_rows, tokenizer, is_hash_tok)
    loader = DataLoader(ds, batch_size=16, shuffle=False, collate_fn=collate_t1plus)
    cursor = 0
    for batch in loader:
        b = batch["input_ids"].shape[0]
        input_ids = batch["input_ids"].to(device)
        attn_mask = batch["attention_mask"].to(device)
        wf = batch["word_first_idx"].to(device)
        wl = batch["word_last_idx"].to(device)
        wfeats = batch["word_feats"].to(device)
        det_tgt = batch["detect"].to(device)

        out = model.forward(input_ids, attn_mask, wf, wl, word_feats=wfeats, return_aux=False)
        probs = torch.sigmoid(out["detect"][:, :, 0])
        for i in range(b):
            valid = det_tgt[i] != IGNORE_INDEX
            if torch.any(valid):
                max_p = float(probs[i][valid].max().item())
                if max_p >= fp_threshold:
                    for _ in range(max_multiplier):
                        mined.append(clean_rows[cursor + i])
        cursor += b

    if was_training:
        model.train()
    print(f"[hard-neg-mine] flagged {len(mined)} extra hard-negative clean samples (thr={fp_threshold})")
    return rows + mined


# ---------------------------------------------------------------------------
# Validation Loop
# ---------------------------------------------------------------------------


@torch.no_grad()
def evaluate_loader(
    model: T1PlusSeq2Edit,
    loader: DataLoader,
    device: torch.device,
) -> Dict[str, float]:
    model.eval()
    tp = fp = fn = clean_total = clean_fp = 0
    total_loss = 0.0
    steps = 0
    for batch in loader:
        batch_d = {k: v.to(device) for k, v in batch.items()}
        out = model.forward(
            batch_d["input_ids"],
            batch_d["attention_mask"],
            batch_d["word_first_idx"],
            batch_d["word_last_idx"],
            word_feats=batch_d["word_feats"],
            return_aux=False,
        )
        loss_dict = compute_t1plus_loss(out, batch_d, lambda_aux=0.0)
        total_loss += float(loss_dict["total"].item())
        steps += 1

        op_preds = out["op"].argmax(dim=-1)
        det_probs = torch.sigmoid(out["detect"][:, :, 0])
        pred_edit = (op_preds > 0) & (det_probs >= 0.5)
        gold_edit = (batch_d["op"] > 0) & (batch_d["op"] != IGNORE_INDEX)
        valid = batch_d["op"] != IGNORE_INDEX

        tp += int((pred_edit & gold_edit & valid).sum().item())
        fp += int((pred_edit & ~gold_edit & valid).sum().item())
        fn += int((~pred_edit & gold_edit & valid).sum().item())

        for i in range(batch_d["op"].shape[0]):
            v = valid[i]
            if not torch.any(v):
                continue
            if not torch.any(gold_edit[i] & v):
                clean_total += 1
                if torch.any(pred_edit[i] & v):
                    clean_fp += 1

    prec = tp / max(1, tp + fp)
    rec = tp / max(1, tp + fn)
    f05 = (1.25 * prec * rec) / max(1e-9, 0.25 * prec + rec)
    return {
        "val_loss": round(total_loss / max(1, steps), 4),
        "precision": round(prec, 4),
        "recall": round(rec, 4),
        "f05": round(f05, 4),
        "clean_fp_rate": round(clean_fp / max(1, clean_total), 4),
    }


# ---------------------------------------------------------------------------
# Main Training Entrypoint
# ---------------------------------------------------------------------------


def train(args: argparse.Namespace) -> Dict[str, object]:
    random.seed(args.seed)
    torch.manual_seed(args.seed)

    if args.smoke:
        args.backbone = "tiny-test"
        args.data = str(_ensure_smoke_jsonl(Path(args.data or "/tmp/t1_smoke.jsonl")))
        args.val = args.val or args.data
        args.epochs = 1
        args.batch_size = 2
        args.grad_accum = 1
        args.output_dir = args.output_dir or "/tmp/t1_smoke_ckpt"
        args.fp16 = False
        args.bf16 = False

    if not args.data:
        raise ValueError("--data is required unless --smoke is set.")

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    device = torch.device("cuda" if (torch.cuda.is_available() and not args.smoke) else "cpu")
    use_amp = device.type == "cuda" and (args.fp16 or args.bf16)
    amp_dtype = torch.bfloat16 if args.bf16 else torch.float16

    if args.resume:
        model = T1PlusSeq2Edit.load_checkpoint(
            args.resume,
            map_location="cpu",
            model_name_or_path=args.trimmed_model_dir,
        )
    else:
        model = T1PlusSeq2Edit(
            backbone=args.backbone,
            model_name_or_path=args.trimmed_model_dir,
            exit_layer=args.exit_layer,
            aux_layer=args.aux_layer,
            emb_dim=args.emb_dim,
            dropout=args.dropout,
        )
    model.to(device)
    print(f"[train] backbone={model.backbone_key} stage={args.stage} device={device} params={count_parameters(model)}")

    tokenizer, is_hash_tok = _load_tokenizer(model.backbone_key, args.trimmed_model_dir, model.vocab_size)
    rows = _read_jsonl(Path(args.data))
    if args.hard_neg_mine and args.stage in ("3", "epo"):
        rows = mine_hard_negatives(model, rows, tokenizer, is_hash_tok, device=device)

    train_ds = T1PlusDataset(
        rows,
        tokenizer,
        is_hash_tok,
        clean_neg_oversample=args.clean_neg_oversample,
        seed=args.seed,
    )
    train_loader = DataLoader(train_ds, batch_size=args.batch_size, shuffle=True, collate_fn=collate_t1plus)

    val_loader = None
    if args.val and Path(args.val).exists():
        val_rows = _read_jsonl(Path(args.val))
        val_ds = T1PlusDataset(val_rows, tokenizer, is_hash_tok)
        val_loader = DataLoader(val_ds, batch_size=args.batch_size, shuffle=False, collate_fn=collate_t1plus)

    ref_model: Optional[T1PlusSeq2Edit] = None
    if args.stage == "epo":
        ref_model = copy.deepcopy(model).to(device)
        ref_model.eval()
        for p in ref_model.parameters():
            p.requires_grad = False

    # Stage-aware default lambda_aux: keep syntax aux active in Stages 1–2, taper in 3/epo.
    lambda_aux = args.lambda_aux
    if lambda_aux is None:
        lambda_aux = 0.25 if args.stage in ("1", "2") else 0.0

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    scaler = torch.amp.GradScaler("cuda", enabled=(use_amp and amp_dtype == torch.float16)) if device.type == "cuda" else None

    max_steps = 2 if args.smoke else 0
    global_step = 0
    history: List[Dict[str, float]] = []

    for epoch in range(1, args.epochs + 1):
        model.train()
        optimizer.zero_grad(set_to_none=True)
        running_loss = 0.0
        steps_in_epoch = 0

        for step_idx, batch in enumerate(train_loader, start=1):
            batch_d = {k: v.to(device) for k, v in batch.items()}
            return_aux = lambda_aux > 0.0 and ("aux_upos" in batch_d or "aux_deprel" in batch_d or "aux_dep_head" in batch_d)

            with torch.autocast(device_type=device.type, dtype=amp_dtype, enabled=use_amp):
                out = model.forward(
                    batch_d["input_ids"],
                    batch_d["attention_mask"],
                    batch_d["word_first_idx"],
                    batch_d["word_last_idx"],
                    word_feats=batch_d["word_feats"],
                    return_aux=return_aux,
                )
                sft_losses = compute_t1plus_loss(
                    out,
                    batch_d,
                    focal_gamma=args.focal_gamma,
                    edit_label_smoothing=args.label_smoothing,
                    lambda_aux=lambda_aux,
                    token_weights=batch_d.get("sample_weights"),
                )
                loss = sft_losses["total"]

                if args.stage == "epo" and ref_model is not None:
                    with torch.no_grad():
                        ref_out = ref_model.forward(
                            batch_d["input_ids"],
                            batch_d["attention_mask"],
                            batch_d["word_first_idx"],
                            batch_d["word_last_idx"],
                            word_feats=batch_d["word_feats"],
                            return_aux=False,
                        )
                    rejected_op = batch_d.get("rejected_op")
                    if rejected_op is None:
                        rejected_op = synthesize_rejected_ops(out["op"], batch_d["op"])
                    epo_l = compute_epo_loss(
                        policy_op_logits=out["op"],
                        ref_op_logits=ref_out["op"],
                        chosen_op=batch_d["op"],
                        rejected_op=rejected_op,
                        beta=args.epo_beta,
                        edit_weight=args.epo_edit_weight,
                    )
                    loss = epo_l + 0.25 * loss

                scaled_loss = loss / max(1, args.grad_accum)

            if scaler is not None and scaler.is_enabled():
                scaler.scale(scaled_loss).backward()
            else:
                scaled_loss.backward()

            running_loss += float(loss.item())
            steps_in_epoch += 1

            if step_idx % args.grad_accum == 0 or step_idx == len(train_loader):
                if scaler is not None and scaler.is_enabled():
                    scaler.unscale_(optimizer)
                    torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                    scaler.step(optimizer)
                    scaler.update()
                else:
                    torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                    optimizer.step()
                optimizer.zero_grad(set_to_none=True)
                global_step += 1

                if args.smoke or global_step % max(1, args.log_every) == 0:
                    print(f"[epoch {epoch} step {global_step}] loss={float(loss.item()):.4f}")

                if max_steps > 0 and global_step >= max_steps:
                    break

        rec: Dict[str, float] = {
            "epoch": float(epoch),
            "train_loss": round(running_loss / max(1, steps_in_epoch), 4),
        }
        if val_loader is not None and not args.smoke:
            metrics = evaluate_loader(model, val_loader, device)
            rec.update(metrics)
            print(f"[val epoch {epoch}] {json.dumps(metrics)}")
        history.append(rec)

        if max_steps > 0 and global_step >= max_steps:
            break

    ckpt_path = model.save_checkpoint(
        out_dir / "t1plus_best.pt",
        extra_meta={"stage": args.stage, "steps": global_step, "history": history},
    )
    meta = {
        "checkpoint": str(ckpt_path),
        "stage": args.stage,
        "backbone": model.backbone_key,
        "exit_layer": model.exit_layer,
        "aux_layer": model.aux_layer,
        "steps": global_step,
        "params": count_parameters(model),
        "history": history,
    }
    (out_dir / "training_meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(f"[done] saved checkpoint to {ckpt_path}")
    return meta


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Train T1-Plus Seq2Edit model (Stage 1/2/3/EPO).")
    p.add_argument("--backbone", default="ettin-32m", choices=["ettin-32m", "ettin-17m", "minilm-l6", "tiny-test"])
    p.add_argument("--trimmed-model-dir", default=None, help="Optional path from `trim_vocab.py`.")
    p.add_argument("--emb-dim", type=int, default=None, help="Optional SVD embedding dim (e.g. 128).")
    p.add_argument("--stage", default="1", choices=["1", "2", "3", "epo"])
    p.add_argument("--data", default=None, help="Training JSONL path.")
    p.add_argument("--val", default=None, help="Validation JSONL path.")
    p.add_argument("--output-dir", default="./artifacts/run", help="Checkpoint output directory.")
    p.add_argument("--resume", default=None, help="Resume/initialize weights from a previous .pt checkpoint.")
    p.add_argument("--exit-layer", type=int, default=None)
    p.add_argument("--aux-layer", type=int, default=None)
    p.add_argument("--lambda-aux", type=float, default=None, help="Weight on intermediate-layer aux syntax heads.")
    p.add_argument("--fp16", action="store_true")
    p.add_argument("--bf16", action="store_true")
    p.add_argument("--batch-size", type=int, default=32)
    p.add_argument("--grad-accum", type=int, default=1)
    p.add_argument("--lr", type=float, default=5e-5)
    p.add_argument("--weight-decay", type=float, default=0.01)
    p.add_argument("--dropout", type=float, default=0.1)
    p.add_argument("--epochs", type=int, default=3)
    p.add_argument("--focal-gamma", type=float, default=1.5)
    p.add_argument("--label-smoothing", type=float, default=0.03)
    p.add_argument("--clean-neg-oversample", type=float, default=1.0)
    p.add_argument("--hard-neg-mine", action="store_true")
    p.add_argument("--epo-beta", type=float, default=0.2)
    p.add_argument("--epo-edit-weight", type=float, default=2.5)
    p.add_argument("--log-every", type=int, default=50)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--smoke", action="store_true", help="Fast 2-step CPU smoke test with tiny-test + /tmp/t1_smoke.jsonl.")
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    train(args)


if __name__ == "__main__":
    main()
