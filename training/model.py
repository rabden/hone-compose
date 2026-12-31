#!/usr/bin/env python3
"""
T1-Plus Seq2Edit PyTorch architecture (`T1PlusSeq2Edit`).

Supports:
  - Backbones:
      * `ettin-32m` (`jhu-clsp/ettin-encoder-32m`, cased ModernBERT, L=10, H=384)
      * `ettin-17m` (`jhu-clsp/ettin-encoder-17m`, cased ModernBERT)
      * `minilm-l6` (`nreimers/MiniLM-L6-H384-uncased`, uncased BERT, L=6, H=384)
      * `tiny-test` (6-layer, H=64 pure-PyTorch Transformer for zero-download CPU smoke tests)
  - Optional SVD-factorized token embeddings (`E -> H` via `emb_proj`) matching `trim_vocab.py`.
  - Learned scalar `F+L` word pooling:
        h_word = sigmoid(alpha) * h_first + (1 - sigmoid(alpha)) * h_last
  - Optional 6-dim orthographic casing feature concatenation before heads when uncased
    (reuses `training.schema.compute_word_features` layout).
  - 8 factored inference heads:
      `detect` (2: [err_logit, complex_span_logit]),
      `op` (8), `punct` (16), `morph` (80), `lex` (1500),
      `phrase` (500), `clarity` (60), `category` (12).
  - Training-only auxiliary syntax heads attached at intermediate layer `L-2` (or `L-3`)
    per `STAGEET` (arXiv:2608.28614) to avoid final-layer negative gradient conflict:
      `upos` (18), `deprel` (40), biaffine `dep_head`.
    STRICTLY excluded from `forward_prefix()`, `forward_tail()`, `forward_inference()`,
    and ONNX export.
  - Static split-graph early-exit methods for WASM-friendly ONNX export:
      * `forward_prefix(input_ids, attention_mask)` -> `(hidden_state, exit_err_logit)`
      * `forward_tail(hidden_state, attention_mask, word_first_idx, word_last_idx, word_feats)` -> 8 head tuples
  - Loss (`compute_t1plus_loss`): dual-head + factored CE with mild focal loss
    (`gamma=1.5`) or edit-tag label smoothing (`0.03`, `0.0` on `$KEEP`/`NONE` index 0),
    `ignore_index=-100` for masked teacher disagreements and context tokens, plus
    optional intermediate-layer `aux_loss` weight `lambda_aux`.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import torch
import torch.nn as nn
import torch.nn.functional as F

from training.schema import (
    AUX_DEPREL_LABELS,
    AUX_UPOS_LABELS,
    CATEGORY_LABELS,
    CLARITY_SIZE,
    DETECT_LABELS,
    IGNORE_INDEX,
    LEX_SIZE,
    MAX_SEQ_LEN,
    MORPH_LABELS,
    OP_LABELS,
    PHRASE_SIZE,
    PUNCT_LABELS,
    compute_word_features,
)

# Canonical backbone registry.
BACKBONE_SPECS: Dict[str, Dict[str, object]] = {
    "ettin-32m": {
        "hf_name": "jhu-clsp/ettin-encoder-32m",
        "cased": True,
        "default_exit_layer": 4,
        "default_aux_offset": 2,  # L-2
    },
    "ettin-17m": {
        "hf_name": "jhu-clsp/ettin-encoder-17m",
        "cased": True,
        "default_exit_layer": 3,
        "default_aux_offset": 2,
    },
    "minilm-l6": {
        "hf_name": "nreimers/MiniLM-L6-H384-uncased",
        "cased": False,
        "default_exit_layer": 3,
        "default_aux_offset": 2,
    },
    "tiny-test": {
        "hf_name": None,
        "cased": True,
        "default_exit_layer": 2,
        "default_aux_offset": 2,
        "num_layers": 6,
        "hidden_size": 64,
        "num_heads": 4,
        "intermediate_size": 128,
        "vocab_size": 512,
        "max_position_embeddings": MAX_SEQ_LEN,
    },
}

WORD_FEAT_DIM = 6


def extract_word_feats(
    words: Sequence[str],
    is_sent_start: Optional[Sequence[bool]] = None,
) -> List[List[float]]:
    """Build `[W, 6]` orthographic casing features matching `training.schema`."""
    feats: List[List[float]] = []
    for i, w in enumerate(words):
        sent_start = bool(is_sent_start[i]) if is_sent_start is not None else (i == 0)
        feats.append(compute_word_features(w, is_sent_start=sent_start))
    return feats


# ---------------------------------------------------------------------------
# Pure-PyTorch Tiny-Test Backbone (6L, H=64, zero downloads, ONNX-friendly)
# ---------------------------------------------------------------------------


class _TinySelfAttention(nn.Module):
    def __init__(self, hidden_size: int, num_heads: int, dropout: float = 0.0) -> None:
        super().__init__()
        assert hidden_size % num_heads == 0
        self.hidden_size = hidden_size
        self.num_heads = num_heads
        self.head_dim = hidden_size // num_heads
        self.qkv = nn.Linear(hidden_size, 3 * hidden_size)
        self.out_proj = nn.Linear(hidden_size, hidden_size)
        self.dropout = dropout

    def forward(self, x: torch.Tensor, attn_mask_4d: torch.Tensor) -> torch.Tensor:
        b, s, h = x.shape
        qkv = self.qkv(x).view(b, s, 3, self.num_heads, self.head_dim)
        q, k, v = qkv[:, :, 0].transpose(1, 2), qkv[:, :, 1].transpose(1, 2), qkv[:, :, 2].transpose(1, 2)
        scores = torch.matmul(q, k.transpose(-2, -1)) * (self.head_dim ** -0.5)
        scores = scores + attn_mask_4d
        probs = torch.softmax(scores, dim=-1)
        if self.training and self.dropout > 0.0:
            probs = F.dropout(probs, p=self.dropout, training=True)
        ctx = torch.matmul(probs, v).transpose(1, 2).contiguous().view(b, s, h)
        return self.out_proj(ctx)


class _TinyEncoderLayer(nn.Module):
    def __init__(
        self,
        hidden_size: int,
        num_heads: int,
        intermediate_size: int,
        dropout: float = 0.0,
    ) -> None:
        super().__init__()
        self.norm1 = nn.LayerNorm(hidden_size)
        self.attn = _TinySelfAttention(hidden_size, num_heads, dropout=dropout)
        self.norm2 = nn.LayerNorm(hidden_size)
        self.ff1 = nn.Linear(hidden_size, intermediate_size)
        self.ff2 = nn.Linear(intermediate_size, hidden_size)
        self.dropout = nn.Dropout(dropout)

    def forward(self, x: torch.Tensor, attn_mask_4d: torch.Tensor) -> torch.Tensor:
        x = x + self.dropout(self.attn(self.norm1(x), attn_mask_4d))
        x = x + self.dropout(self.ff2(F.gelu(self.ff1(self.norm2(x)))))
        return x


class TinyTestEncoder(nn.Module):
    """Lightweight 6-layer H=64 Pre-LN Transformer for offline CPU smoke tests."""

    def __init__(
        self,
        vocab_size: int = 512,
        hidden_size: int = 64,
        num_layers: int = 6,
        num_heads: int = 4,
        intermediate_size: int = 128,
        max_position_embeddings: int = MAX_SEQ_LEN,
        emb_dim: Optional[int] = None,
        dropout: float = 0.0,
    ) -> None:
        super().__init__()
        self.vocab_size = vocab_size
        self.hidden_size = hidden_size
        self.num_layers = num_layers
        self.emb_dim = emb_dim if (emb_dim is not None and emb_dim < hidden_size) else None

        in_dim = self.emb_dim if self.emb_dim is not None else hidden_size
        self.word_embeddings = nn.Embedding(vocab_size, in_dim, padding_idx=0)
        self.emb_proj: Optional[nn.Linear] = (
            nn.Linear(self.emb_dim, hidden_size, bias=False) if self.emb_dim is not None else None
        )
        self.pos_embeddings = nn.Embedding(max_position_embeddings, hidden_size)
        self.emb_norm = nn.LayerNorm(hidden_size)
        self.layers = nn.ModuleList(
            [
                _TinyEncoderLayer(hidden_size, num_heads, intermediate_size, dropout=dropout)
                for _ in range(num_layers)
            ]
        )
        self.final_norm = nn.LayerNorm(hidden_size)

    def embed(self, input_ids: torch.Tensor) -> torch.Tensor:
        b, s = input_ids.shape
        x = self.word_embeddings(input_ids)
        if self.emb_proj is not None:
            x = self.emb_proj(x)
        pos_ids = torch.arange(s, device=input_ids.device, dtype=torch.long).unsqueeze(0).expand(b, s)
        x = x + self.pos_embeddings(pos_ids)
        return self.emb_norm(x)

    def build_mask(self, attention_mask: torch.Tensor, dtype: torch.dtype) -> torch.Tensor:
        # [B, 1, 1, S]: 0.0 for valid tokens, -1e4 for padding (ONNX FP32/FP16 safe)
        inv = (1.0 - attention_mask.to(dtype=dtype)) * -10000.0
        return inv.unsqueeze(1).unsqueeze(2)

    def run_layer(self, layer_idx: int, x: torch.Tensor, attn_mask_4d: torch.Tensor) -> torch.Tensor:
        return self.layers[layer_idx](x, attn_mask_4d)


# ---------------------------------------------------------------------------
# Biaffine Dependency Arc Scorer (Training-Only Auxiliary Head)
# ---------------------------------------------------------------------------


class BiaffineDepHead(nn.Module):
    """Training-only Dozat & Manning style biaffine arc scorer (`[B, W, W]`)."""

    def __init__(self, in_dim: int, arc_dim: int = 128, dropout: float = 0.1) -> None:
        super().__init__()
        dim = min(arc_dim, in_dim)
        self.mlp_dep = nn.Sequential(nn.Linear(in_dim, dim), nn.GELU(), nn.Dropout(dropout))
        self.mlp_head = nn.Sequential(nn.Linear(in_dim, dim), nn.GELU(), nn.Dropout(dropout))
        self.bilinear_w = nn.Parameter(torch.empty(dim + 1, dim))
        nn.init.xavier_uniform_(self.bilinear_w)

    def forward(self, word_h: torch.Tensor) -> torch.Tensor:
        # word_h: [B, W, D] -> arc_logits: [B, W, W] (dep index i -> head index j)
        dep = self.mlp_dep(word_h)
        head = self.mlp_head(word_h)
        ones = torch.ones(dep.shape[0], dep.shape[1], 1, device=dep.device, dtype=dep.dtype)
        dep_bias = torch.cat([dep, ones], dim=-1)
        return torch.matmul(torch.matmul(dep_bias, self.bilinear_w), head.transpose(-2, -1))


# ---------------------------------------------------------------------------
# Unified Backbone Adapter (TinyTest / ModernBERT / BERT)
# ---------------------------------------------------------------------------


class _BackboneAdapter(nn.Module):
    """Normalizes embedding, layer-sliced execution, and final norm across backbones."""

    def __init__(
        self,
        backbone_key: str,
        model_name_or_path: Optional[str] = None,
        emb_dim: Optional[int] = None,
        target_vocab_size: Optional[int] = None,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        if backbone_key not in BACKBONE_SPECS:
            raise ValueError(f"Unknown backbone '{backbone_key}'. Expected one of {sorted(BACKBONE_SPECS)}")
        spec = BACKBONE_SPECS[backbone_key]
        self.backbone_key = backbone_key
        self.cased = bool(spec["cased"])
        self.model_name_or_path = model_name_or_path
        self.factorized_emb_proj: Optional[nn.Linear] = None
        self.factorized_emb_table: Optional[nn.Embedding] = None

        if backbone_key == "tiny-test":
            self.kind = "tiny"
            self.core = TinyTestEncoder(
                vocab_size=int(spec["vocab_size"]),
                hidden_size=int(spec["hidden_size"]),
                num_layers=int(spec["num_layers"]),
                num_heads=int(spec["num_heads"]),
                intermediate_size=int(spec["intermediate_size"]),
                max_position_embeddings=int(spec["max_position_embeddings"]),
                emb_dim=emb_dim,
                dropout=dropout,
            )
            self.hidden_size = int(spec["hidden_size"])
            self.num_layers = int(spec["num_layers"])
            self.vocab_size = int(spec["vocab_size"])
            self.emb_dim = self.core.emb_dim
            return

        from transformers import AutoModel

        src = model_name_or_path or str(spec["hf_name"])
        self.core = AutoModel.from_pretrained(src)
        self.hidden_size = int(self.core.config.hidden_size)
        self.num_layers = int(self.core.config.num_hidden_layers)
        self.vocab_size = int(self.core.config.vocab_size)
        self.emb_dim = None

        # Detect architecture family cleanly.
        model_type = str(getattr(self.core.config, "model_type", "")).lower()
        if model_type == "modernbert" or (hasattr(self.core, "layers") and hasattr(self.core, "embeddings")):
            self.kind = "modernbert"
        elif hasattr(self.core, "encoder") and hasattr(self.core.encoder, "layer"):
            self.kind = "bert"
        else:
            raise ValueError(f"Unsupported encoder architecture '{model_type}' for {src}")

        # Resize core input embeddings when reloading a trimmed checkpoint against a base HF model.
        if target_vocab_size is not None and int(target_vocab_size) != self.vocab_size:
            self._resize_core_embeddings(int(target_vocab_size))

        # Optional SVD-factorized embedding layer loaded from `trim_vocab.py` output.
        fac_path = Path(src) / "factorized_embeddings.pt" if Path(src).is_dir() else None
        if fac_path is not None and fac_path.exists():
            payload = torch.load(str(fac_path), map_location="cpu")
            emb_small = payload["word_embeddings"]
            emb_proj = payload["emb_proj"]
            v, e = emb_small.shape
            h, e2 = emb_proj.shape
            assert e == e2 and h == self.hidden_size, "Factorized embedding shape mismatch"
            if target_vocab_size is not None and v != int(target_vocab_size):
                v = int(target_vocab_size)
                emb_small = torch.zeros((v, e), dtype=emb_small.dtype)
            self.factorized_emb_table = nn.Embedding(v, e, padding_idx=getattr(self.core.config, "pad_token_id", 0))
            self.factorized_emb_table.weight.data.copy_(emb_small)
            self.factorized_emb_proj = nn.Linear(e, h, bias=False)
            self.factorized_emb_proj.weight.data.copy_(emb_proj)
            self.emb_dim = int(e)
            self.vocab_size = int(v)
        elif emb_dim is not None and emb_dim < self.hidden_size:
            # Initialize SVD factorization on the fly when requested without pre-saved file.
            w = self.core.get_input_embeddings().weight.detach().to(dtype=torch.float32)
            u, s, vh = torch.linalg.svd(w, full_matrices=False)
            r = min(emb_dim, s.shape[0])
            s_sqrt = torch.sqrt(torch.clamp(s[:r], min=1e-12))
            self.factorized_emb_table = nn.Embedding(
                w.shape[0], r, padding_idx=getattr(self.core.config, "pad_token_id", 0)
            )
            self.factorized_emb_table.weight.data.copy_(u[:, :r] * s_sqrt.unsqueeze(0))
            self.factorized_emb_proj = nn.Linear(r, self.hidden_size, bias=False)
            self.factorized_emb_proj.weight.data.copy_((vh[:r, :] * s_sqrt.unsqueeze(1)).T)
            self.emb_dim = int(r)

        if self.factorized_emb_table is not None:
            # Drop redundant dense token embedding gradients so checkpoints stay clean.
            orig_emb = self.core.get_input_embeddings()
            if orig_emb is not None:
                orig_emb.weight.requires_grad = False

    def _resize_core_embeddings(self, new_vocab_size: int) -> None:
        old_emb = self.core.get_input_embeddings()
        if old_emb is None:
            return
        new_emb = nn.Embedding(new_vocab_size, old_emb.embedding_dim, padding_idx=old_emb.padding_idx)
        keep_n = min(new_vocab_size, old_emb.num_embeddings)
        new_emb.weight.data[:keep_n].copy_(old_emb.weight.data[:keep_n])
        self.core.set_input_embeddings(new_emb)
        self.core.config.vocab_size = int(new_vocab_size)
        self.vocab_size = int(new_vocab_size)

    def embed(self, input_ids: torch.Tensor) -> torch.Tensor:
        if self.kind == "tiny":
            return self.core.embed(input_ids)

        if self.kind == "modernbert":
            if self.factorized_emb_table is not None and self.factorized_emb_proj is not None:
                h = self.factorized_emb_proj(self.factorized_emb_table(input_ids))
                return self.core.embeddings.drop(self.core.embeddings.norm(h))
            return self.core.embeddings(input_ids)

        # BERT / MiniLM family
        if self.factorized_emb_table is not None and self.factorized_emb_proj is not None:
            b, s = input_ids.shape
            inputs_embeds = self.factorized_emb_proj(self.factorized_emb_table(input_ids))
            pos_ids = torch.arange(s, device=input_ids.device, dtype=torch.long).unsqueeze(0).expand(b, s)
            tok_type_ids = torch.zeros_like(input_ids)
            return self.core.embeddings(
                inputs_embeds=inputs_embeds,
                position_ids=pos_ids,
                token_type_ids=tok_type_ids,
            )
        return self.core.embeddings(input_ids=input_ids)

    def _build_masks(
        self,
        attention_mask: torch.Tensor,
        dtype: torch.dtype,
    ) -> Tuple[torch.Tensor, Optional[torch.Tensor]]:
        b, s = attention_mask.shape
        if self.kind == "tiny":
            return self.core.build_mask(attention_mask, dtype=dtype), None

        if self.kind == "modernbert":
            # Full attention mask for S <= 128 (avoids sliding-window ONNX mask complexity).
            valid = attention_mask.to(dtype=torch.bool)
            # 4D additive mask: 0 for allowed, min_val for masked key positions.
            min_val = torch.finfo(dtype).min if dtype.is_floating_point else -10000.0
            full_mask = torch.zeros((b, 1, s, s), device=attention_mask.device, dtype=dtype)
            full_mask = full_mask.masked_fill(~valid.unsqueeze(1).unsqueeze(2), min_val)
            pos_ids = torch.arange(s, device=attention_mask.device, dtype=torch.long).unsqueeze(0).expand(b, s)
            return full_mask, pos_ids

        # BERT / MiniLM extended additive mask [B, 1, 1, S]
        ext = (1.0 - attention_mask.to(dtype=dtype)) * -10000.0
        return ext.unsqueeze(1).unsqueeze(2), None

    def run_layers(
        self,
        hidden_states: torch.Tensor,
        attention_mask: torch.Tensor,
        start_layer: int,
        end_layer: int,
        capture_layer: Optional[int] = None,
    ) -> Tuple[torch.Tensor, Optional[torch.Tensor]]:
        """Run transformer blocks `[start_layer, end_layer)` with optional aux capture."""
        mask_4d, pos_ids = self._build_masks(attention_mask, dtype=hidden_states.dtype)
        captured: Optional[torch.Tensor] = None

        for idx in range(start_layer, end_layer):
            if self.kind == "tiny":
                hidden_states = self.core.run_layer(idx, hidden_states, mask_4d)
            elif self.kind == "modernbert":
                layer = self.core.layers[idx]
                try:
                    out = layer(
                        hidden_states,
                        attention_mask=mask_4d,
                        sliding_window_mask=mask_4d,
                        position_ids=pos_ids,
                    )
                except TypeError:
                    out = layer(hidden_states, attention_mask=mask_4d, position_ids=pos_ids)
                hidden_states = out[0] if isinstance(out, tuple) else out
            else:
                out = self.core.encoder.layer[idx](hidden_states, attention_mask=mask_4d)
                hidden_states = out[0] if isinstance(out, tuple) else out

            if capture_layer is not None and (idx + 1) == capture_layer:
                captured = hidden_states

        return hidden_states, captured

    def apply_final_norm(self, hidden_states: torch.Tensor) -> torch.Tensor:
        if self.kind in ("tiny", "modernbert") and hasattr(self.core, "final_norm"):
            return self.core.final_norm(hidden_states)
        return hidden_states


# ---------------------------------------------------------------------------
# Main T1-Plus Seq2Edit Model
# ---------------------------------------------------------------------------


class T1PlusSeq2Edit(nn.Module):
    """Factored Seq2Edit encoder with `F+L` pooling, early exit, and training-only aux syntax heads."""

    def __init__(
        self,
        backbone: str = "ettin-32m",
        model_name_or_path: Optional[str] = None,
        exit_layer: Optional[int] = None,
        aux_layer: Optional[int] = None,
        emb_dim: Optional[int] = None,
        target_vocab_size: Optional[int] = None,
        use_word_feats: Optional[bool] = None,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        if backbone not in BACKBONE_SPECS:
            raise ValueError(f"Unknown backbone '{backbone}'. Options: {sorted(BACKBONE_SPECS)}")

        spec = BACKBONE_SPECS[backbone]
        self.backbone_key = backbone
        self.model_name_or_path = model_name_or_path
        self.adapter = _BackboneAdapter(
            backbone_key=backbone,
            model_name_or_path=model_name_or_path,
            emb_dim=emb_dim,
            target_vocab_size=target_vocab_size,
            dropout=dropout,
        )
        self.hidden_size = self.adapter.hidden_size
        self.num_layers = self.adapter.num_layers
        self.vocab_size = self.adapter.vocab_size
        self.emb_dim = self.adapter.emb_dim
        self.cased = self.adapter.cased

        # Default: enable 6-dim orthographic features automatically on uncased backbones (MiniLM).
        self.use_word_feats = (not self.cased) if use_word_feats is None else bool(use_word_feats)

        default_exit = int(spec["default_exit_layer"])
        self.exit_layer = int(exit_layer) if exit_layer is not None else min(default_exit, self.num_layers - 1)
        if not (1 <= self.exit_layer < self.num_layers):
            raise ValueError(f"exit_layer must be in [1, {self.num_layers - 1}], got {self.exit_layer}")

        aux_offset = int(spec["default_aux_offset"])
        default_aux = max(1, self.num_layers - aux_offset)
        self.aux_layer = int(aux_layer) if aux_layer is not None else default_aux
        self.aux_layer = max(1, min(self.aux_layer, self.num_layers - 1))

        # Learned scalar `F+L` subword -> word pooling weight.
        self.pool_alpha = nn.Parameter(torch.tensor(0.0))  # sigmoid(0) = 0.5 initial balance

        # Early-exit binary error logit at prefix layer `exit_layer`.
        self.exit_detect_head = nn.Linear(self.hidden_size, 1)

        head_in = self.hidden_size + (WORD_FEAT_DIM if self.use_word_feats else 0)
        self.head_dropout = nn.Dropout(dropout)

        # 8 factored inference heads (exact schema dimensions).
        self.detect_head = nn.Linear(head_in, len(DETECT_LABELS))  # [err_logit, complex_span_logit]
        self.op_head = nn.Linear(head_in, len(OP_LABELS))          # 8
        self.punct_head = nn.Linear(head_in, len(PUNCT_LABELS))    # 16
        self.morph_head = nn.Linear(head_in, len(MORPH_LABELS))    # 80
        self.lex_head = nn.Linear(head_in, LEX_SIZE)               # 1500
        self.phrase_head = nn.Linear(head_in, PHRASE_SIZE)         # 500
        self.clarity_head = nn.Linear(head_in, CLARITY_SIZE)       # 60
        self.category_head = nn.Linear(head_in, len(CATEGORY_LABELS))  # 12

        # Training-only auxiliary syntax heads attached at intermediate layer (L-2 / L-3).
        # STRICTLY excluded from forward_prefix, forward_tail, forward_inference, and ONNX export.
        self.aux_upos_head = nn.Linear(head_in, len(AUX_UPOS_LABELS))      # 18
        self.aux_deprel_head = nn.Linear(head_in, len(AUX_DEPREL_LABELS))  # 40
        self.aux_dep_head = BiaffineDepHead(head_in, arc_dim=min(128, head_in), dropout=dropout)

    def _pool_words(
        self,
        hidden_state: torch.Tensor,
        word_first_idx: torch.Tensor,
        word_last_idx: torch.Tensor,
        word_feats: Optional[torch.Tensor] = None,
    ) -> torch.Tensor:
        """
        Learned scalar `F+L` pooling:
            h_word = sigmoid(alpha) * h_first + (1 - sigmoid(alpha)) * h_last
        """
        b, s, h = hidden_state.shape
        first_clamped = torch.clamp(word_first_idx.to(dtype=torch.long), min=0, max=s - 1)
        last_clamped = torch.clamp(word_last_idx.to(dtype=torch.long), min=0, max=s - 1)
        first_exp = first_clamped.unsqueeze(-1).expand(b, first_clamped.shape[1], h)
        last_exp = last_clamped.unsqueeze(-1).expand(b, last_clamped.shape[1], h)

        h_first = torch.gather(hidden_state, dim=1, index=first_exp)
        h_last = torch.gather(hidden_state, dim=1, index=last_exp)
        w = torch.sigmoid(self.pool_alpha)
        word_h = w * h_first + (1.0 - w) * h_last

        if self.use_word_feats:
            if word_feats is None:
                word_feats = torch.zeros(
                    (b, word_h.shape[1], WORD_FEAT_DIM),
                    device=word_h.device,
                    dtype=word_h.dtype,
                )
            word_h = torch.cat([word_h, word_feats.to(dtype=word_h.dtype)], dim=-1)
        return word_h

    def _apply_factored_heads(
        self,
        word_h: torch.Tensor,
    ) -> Tuple[
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
    ]:
        z = self.head_dropout(word_h)
        return (
            self.detect_head(z),
            self.op_head(z),
            self.punct_head(z),
            self.morph_head(z),
            self.lex_head(z),
            self.phrase_head(z),
            self.clarity_head(z),
            self.category_head(z),
        )

    # ------------------------------------------------------------------
    # Static Split-Graph Early-Exit Interface (exported as 2 ONNX graphs)
    # ------------------------------------------------------------------

    def forward_prefix(
        self,
        input_ids: torch.Tensor,
        attention_mask: torch.Tensor,
    ) -> Tuple[torch.Tensor, torch.Tensor]:
        """Layers `1..exit_layer` returning `(hidden_state [B,S,H], exit_err_logit [B,S])`."""
        x = self.adapter.embed(input_ids)
        hidden, _ = self.adapter.run_layers(x, attention_mask, start_layer=0, end_layer=self.exit_layer)
        exit_err_logit = self.exit_detect_head(hidden).squeeze(-1)
        return hidden, exit_err_logit

    def forward_tail(
        self,
        hidden_state: torch.Tensor,
        attention_mask: torch.Tensor,
        word_first_idx: torch.Tensor,
        word_last_idx: torch.Tensor,
        word_feats: Optional[torch.Tensor] = None,
    ) -> Tuple[
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
    ]:
        """Layers `exit_layer+1..L` + `F+L` pooling + 8 factored inference heads."""
        hidden, _ = self.adapter.run_layers(
            hidden_state, attention_mask, start_layer=self.exit_layer, end_layer=self.num_layers
        )
        hidden = self.adapter.apply_final_norm(hidden)
        word_h = self._pool_words(hidden, word_first_idx, word_last_idx, word_feats=word_feats)
        return self._apply_factored_heads(word_h)

    def forward_inference(
        self,
        input_ids: torch.Tensor,
        attention_mask: torch.Tensor,
        word_first_idx: torch.Tensor,
        word_last_idx: torch.Tensor,
        word_feats: Optional[torch.Tensor] = None,
    ) -> Tuple[
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
        torch.Tensor,
    ]:
        """
        Full single-graph inference (numerically identical to `forward_prefix` + `forward_tail`).
        Returns `(detect, op, punct, morph, lex, phrase, clarity, category, exit_err_logit)`.
        """
        hidden, exit_err_logit = self.forward_prefix(input_ids, attention_mask)
        heads = self.forward_tail(hidden, attention_mask, word_first_idx, word_last_idx, word_feats=word_feats)
        return (*heads, exit_err_logit)

    # ------------------------------------------------------------------
    # Training Forward (includes intermediate-layer aux syntax heads)
    # ------------------------------------------------------------------

    def forward(
        self,
        input_ids: torch.Tensor,
        attention_mask: torch.Tensor,
        word_first_idx: torch.Tensor,
        word_last_idx: torch.Tensor,
        word_feats: Optional[torch.Tensor] = None,
        return_aux: bool = False,
    ) -> Dict[str, torch.Tensor]:
        x = self.adapter.embed(input_ids)
        capture_in_prefix = self.aux_layer <= self.exit_layer
        prefix_hidden, aux_hidden_prefix = self.adapter.run_layers(
            x,
            attention_mask,
            start_layer=0,
            end_layer=self.exit_layer,
            capture_layer=self.aux_layer if (return_aux and capture_in_prefix) else None,
        )
        exit_err_logit = self.exit_detect_head(prefix_hidden).squeeze(-1)

        tail_hidden, aux_hidden_tail = self.adapter.run_layers(
            prefix_hidden,
            attention_mask,
            start_layer=self.exit_layer,
            end_layer=self.num_layers,
            capture_layer=self.aux_layer if (return_aux and not capture_in_prefix) else None,
        )
        final_hidden = self.adapter.apply_final_norm(tail_hidden)
        word_h = self._pool_words(final_hidden, word_first_idx, word_last_idx, word_feats=word_feats)
        detect, op, punct, morph, lex, phrase, clarity, category = self._apply_factored_heads(word_h)

        out: Dict[str, torch.Tensor] = {
            "exit_err_logit": exit_err_logit,
            "detect": detect,
            "op": op,
            "punct": punct,
            "morph": morph,
            "lex": lex,
            "phrase": phrase,
            "clarity": clarity,
            "category": category,
        }

        if return_aux:
            aux_hidden = aux_hidden_prefix if capture_in_prefix else aux_hidden_tail
            if aux_hidden is None:
                aux_hidden = final_hidden
            aux_word_h = self.head_dropout(
                self._pool_words(aux_hidden, word_first_idx, word_last_idx, word_feats=word_feats)
            )
            out["aux_upos"] = self.aux_upos_head(aux_word_h)
            out["aux_deprel"] = self.aux_deprel_head(aux_word_h)
            out["aux_dep_head"] = self.aux_dep_head(aux_word_h)
        return out

    def config_dict(self) -> Dict[str, object]:
        return {
            "backbone": self.backbone_key,
            "model_name_or_path": self.model_name_or_path,
            "hidden_size": self.hidden_size,
            "num_layers": self.num_layers,
            "vocab_size": self.vocab_size,
            "emb_dim": self.emb_dim,
            "cased": self.cased,
            "use_word_feats": self.use_word_feats,
            "exit_layer": self.exit_layer,
            "aux_layer": self.aux_layer,
            "max_seq_len": MAX_SEQ_LEN,
            "pool_alpha": float(torch.sigmoid(self.pool_alpha).item()),
        }

    def save_checkpoint(self, path: str | Path, extra_meta: Optional[Dict[str, object]] = None) -> Path:
        out_path = Path(path)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        payload: Dict[str, object] = {
            "config": self.config_dict(),
            "state_dict": self.state_dict(),
        }
        if extra_meta:
            payload["meta"] = extra_meta
        torch.save(payload, str(out_path))
        return out_path

    @classmethod
    def load_checkpoint(
        cls,
        path: str | Path,
        map_location: str = "cpu",
        model_name_or_path: Optional[str] = None,
    ) -> "T1PlusSeq2Edit":
        payload = torch.load(str(path), map_location=map_location)
        cfg = payload["config"]
        state_dict = payload["state_dict"]

        # Resolve model source dir: explicit arg > saved path (if it holds a HF model config) > base HF backbone.
        resolved_src: Optional[str] = None
        for candidate in (model_name_or_path, cfg.get("model_name_or_path")):
            if candidate:
                cand_path = Path(str(candidate))
                if cand_path.is_dir() and (cand_path / "config.json").exists():
                    resolved_src = str(cand_path)
                    break

        # Recover exact trimmed vocab_size & emb_dim from config or state_dict so strict load never mismatches.
        saved_vocab = cfg.get("vocab_size")
        saved_emb_dim = cfg.get("emb_dim")
        if "adapter.factorized_emb_table.weight" in state_dict:
            fac_w = state_dict["adapter.factorized_emb_table.weight"]
            saved_vocab = int(fac_w.shape[0])
            saved_emb_dim = int(fac_w.shape[1])

        model = cls(
            backbone=str(cfg["backbone"]),
            model_name_or_path=resolved_src,
            exit_layer=int(cfg["exit_layer"]),
            aux_layer=int(cfg["aux_layer"]),
            emb_dim=int(saved_emb_dim) if saved_emb_dim is not None else None,
            target_vocab_size=int(saved_vocab) if saved_vocab is not None else None,
            use_word_feats=bool(cfg.get("use_word_feats", False)),
        )
        # Ensure frozen core embedding table matches checkpoint shape when factorized embeddings were saved.
        core_emb_key = None
        for k in ("adapter.core.embeddings.tok_embeddings.weight", "adapter.core.embeddings.word_embeddings.weight"):
            if k in state_dict:
                core_emb_key = k
                break
        if core_emb_key is not None and model.adapter.kind in ("modernbert", "bert"):
            expected_v = int(state_dict[core_emb_key].shape[0])
            curr_emb = model.adapter.core.get_input_embeddings()
            if curr_emb is not None and curr_emb.num_embeddings != expected_v:
                model.adapter._resize_core_embeddings(expected_v)

        model.load_state_dict(state_dict, strict=True)
        return model


# ---------------------------------------------------------------------------
# Losses: Mild Focal + Edit-Tag Label Smoothing + Aux Syntax + Optional KD
# ---------------------------------------------------------------------------


def _ce_with_focal_or_edit_smoothing(
    logits: torch.Tensor,
    targets: torch.Tensor,
    ignore_index: int = IGNORE_INDEX,
    focal_gamma: float = 0.0,
    edit_label_smoothing: float = 0.0,
    token_weights: Optional[torch.Tensor] = None,
) -> torch.Tensor:
    """
    Token-level Cross-Entropy supporting:
      - `ignore_index=-100` for masked 1/3 teacher disagreements & context words
      - optional mild focal modulation `(1 - p_t)^gamma` (e.g. `gamma=1.5`)
      - optional edit-tag label smoothing (`0.03` on edits `target > 0`, `0.0` on `$KEEP`/`NONE` `target == 0`)
      - optional per-token sample weight (e.g. multi-teacher consensus vote fraction)
    """
    c = logits.shape[-1]
    flat_logits = logits.reshape(-1, c)
    flat_targets = targets.reshape(-1)
    valid = flat_targets != ignore_index
    if not torch.any(valid):
        return logits.sum() * 0.0

    v_logits = flat_logits[valid]
    v_targets = flat_targets[valid]
    log_probs = F.log_softmax(v_logits, dim=-1)
    nll = -log_probs.gather(dim=-1, index=v_targets.unsqueeze(-1)).squeeze(-1)

    if edit_label_smoothing > 0.0:
        # Apply smoothing strictly to edit tags (target > 0); keep $KEEP/NONE crisp (0.0).
        is_edit = (v_targets > 0).to(dtype=log_probs.dtype)
        smooth_loss = -log_probs.mean(dim=-1)
        per_tok = (1.0 - is_edit * edit_label_smoothing) * nll + (is_edit * edit_label_smoothing) * smooth_loss
    else:
        per_tok = nll

    if focal_gamma > 0.0:
        pt = torch.exp(-nll).clamp(min=1e-6, max=1.0)
        per_tok = ((1.0 - pt) ** focal_gamma) * per_tok

    if token_weights is not None:
        w = token_weights.reshape(-1)[valid].to(dtype=per_tok.dtype)
        return (per_tok * w).sum() / w.sum().clamp(min=1e-6)
    return per_tok.mean()


def compute_t1plus_loss(
    outputs: Dict[str, torch.Tensor],
    targets: Dict[str, torch.Tensor],
    focal_gamma: float = 1.5,
    edit_label_smoothing: float = 0.03,
    lambda_detect: float = 1.0,
    lambda_complex: float = 0.3,
    lambda_exit: float = 0.4,
    lambda_aux: float = 0.25,
    ignore_index: int = IGNORE_INDEX,
    token_weights: Optional[torch.Tensor] = None,
    head_weights: Optional[Dict[str, float]] = None,
) -> Dict[str, torch.Tensor]:
    """Compute combined T1-Plus dual-head, factored edit, early-exit, and aux syntax loss."""
    hw = head_weights or {
        "op": 1.0,
        "punct": 0.7,
        "morph": 0.7,
        "lex": 0.8,
        "phrase": 0.9,
        "clarity": 0.5,
        "category": 0.6,
    }
    losses: Dict[str, torch.Tensor] = {}
    zero = outputs["op"].sum() * 0.0

    # 1. Dual detect head: [err_logit, complex_span_logit]
    detect_logits = outputs["detect"]  # [B, W, 2]
    detect_tgt = targets["detect"]     # [B, W] in {0, 1, -100}
    valid_det = detect_tgt != ignore_index
    if torch.any(valid_det):
        det_loss = F.binary_cross_entropy_with_logits(
            detect_logits[:, :, 0][valid_det],
            detect_tgt[valid_det].to(dtype=detect_logits.dtype),
        )
    else:
        det_loss = zero
    losses["detect"] = det_loss

    # Complex-span escalation head (sentence or word level).
    if "complex_span" in targets:
        cs_tgt = targets["complex_span"]
        if cs_tgt.ndim == 1:
            # Broadcast sentence-level binary flag onto valid target words, taking max logit per row.
            cs_valid = cs_tgt != ignore_index
            if torch.any(cs_valid):
                sent_logit = detect_logits[:, :, 1].max(dim=1).values
                cs_loss = F.binary_cross_entropy_with_logits(
                    sent_logit[cs_valid],
                    cs_tgt[cs_valid].to(dtype=detect_logits.dtype),
                )
            else:
                cs_loss = zero
        else:
            cs_valid = cs_tgt != ignore_index
            if torch.any(cs_valid):
                cs_loss = F.binary_cross_entropy_with_logits(
                    detect_logits[:, :, 1][cs_valid],
                    cs_tgt[cs_valid].to(dtype=detect_logits.dtype),
                )
            else:
                cs_loss = zero
    else:
        cs_loss = zero
    losses["complex_span"] = cs_loss

    # 2. Early-exit prefix binary error head (word-level max logit or token-aligned target).
    if "exit_err" in targets and "exit_err_logit" in outputs:
        ex_tgt = targets["exit_err"]
        ex_valid = ex_tgt != ignore_index
        if torch.any(ex_valid):
            ex_loss = F.binary_cross_entropy_with_logits(
                outputs["exit_err_logit"][ex_valid],
                ex_tgt[ex_valid].to(dtype=outputs["exit_err_logit"].dtype),
            )
        else:
            ex_loss = zero
    else:
        ex_loss = zero
    losses["exit_err"] = ex_loss

    # 3. 7 categorical edit heads (masked ignore_index=-100 + focal / edit smoothing).
    cat_total = zero
    for name, w in hw.items():
        if name not in outputs or name not in targets:
            continue
        loss_h = _ce_with_focal_or_edit_smoothing(
            outputs[name],
            targets[name],
            ignore_index=ignore_index,
            focal_gamma=focal_gamma,
            edit_label_smoothing=edit_label_smoothing,
            token_weights=token_weights,
        )
        losses[name] = loss_h
        cat_total = cat_total + w * loss_h

    # 4. Training-only intermediate-layer auxiliary syntax losses (STAGEET).
    aux_total = zero
    if lambda_aux > 0.0:
        for aux_name in ("aux_upos", "aux_deprel"):
            if aux_name in outputs and aux_name in targets:
                l_aux = _ce_with_focal_or_edit_smoothing(
                    outputs[aux_name],
                    targets[aux_name],
                    ignore_index=ignore_index,
                    focal_gamma=0.0,
                    edit_label_smoothing=0.0,
                )
                losses[aux_name] = l_aux
                aux_total = aux_total + l_aux
        if "aux_dep_head" in outputs and "aux_dep_head" in targets:
            l_dep = _ce_with_focal_or_edit_smoothing(
                outputs["aux_dep_head"],
                targets["aux_dep_head"],
                ignore_index=ignore_index,
                focal_gamma=0.0,
                edit_label_smoothing=0.0,
            )
            losses["aux_dep_head"] = l_dep
            aux_total = aux_total + l_dep
    losses["aux"] = aux_total

    total = (
        cat_total
        + lambda_detect * det_loss
        + lambda_complex * cs_loss
        + lambda_exit * ex_loss
        + lambda_aux * aux_total
    )
    losses["total"] = total
    return losses


def count_parameters(model: nn.Module) -> Dict[str, int]:
    """Return exact parameter counts split by inference vs training-only aux heads."""
    total = sum(p.numel() for p in model.parameters())
    aux = 0
    for name, p in model.named_parameters():
        if name.startswith("aux_"):
            aux += p.numel()
    return {
        "total": int(total),
        "inference": int(total - aux),
        "aux_only_dropped_at_export": int(aux),
    }


def main() -> None:
    """Quick standalone CPU sanity check on `tiny-test`."""
    torch.manual_seed(42)
    model = T1PlusSeq2Edit(backbone="tiny-test", emb_dim=32, use_word_feats=True)
    counts = count_parameters(model)
    print(f"T1PlusSeq2Edit(tiny-test) params: {json.dumps(counts)}")
    model.eval()

    b, s, w = 2, 16, 6
    input_ids = torch.randint(1, 200, (b, s))
    attn_mask = torch.ones((b, s), dtype=torch.long)
    word_first = torch.tensor([[1, 3, 5, 7, 9, 11], [1, 2, 4, 6, 8, 10]], dtype=torch.long)
    word_last = torch.tensor([[2, 4, 6, 8, 10, 12], [1, 3, 5, 7, 9, 12]], dtype=torch.long)
    word_feats = torch.zeros((b, w, WORD_FEAT_DIM))

    with torch.no_grad():
        h_mid, exit_l = model.forward_prefix(input_ids, attn_mask)
        split_heads = model.forward_tail(h_mid, attn_mask, word_first, word_last, word_feats)
        full_out = model.forward_inference(input_ids, attn_mask, word_first, word_last, word_feats)

    max_diff = max(float((a - c).abs().max().item()) for a, c in zip(split_heads, full_out[:-1]))
    print(f"Split vs full max |diff|: {max_diff:.3e}")
    assert max_diff < 1e-5, f"Parity check failed: {max_diff}"
    print("OK")


if __name__ == "__main__":
    main()
