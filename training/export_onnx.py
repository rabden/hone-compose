#!/usr/bin/env python3
"""
T1-Plus ONNX Exporter (Full Single-Graph + Split-Graph Early-Exit INT8).

Exports BOTH:
  1. **Full single-graph ONNX**:
       - `t1plus_full.onnx` (FP32)
       - `t1plus_full_int8.onnx` (`quantize_dynamic(weight_type=QuantType.QInt8)`)
  2. **Split-graph early-exit ONNX** (static WASM-friendly pair; zero dynamic `If` ops!):
       - `enc_L1_4_ee.onnx` + `enc_L1_4_ee_int8.onnx` (uses exact exit layer in metadata;
         writes canonical `enc_L1_4_ee.onnx` / `enc_L5_10_heads.onnx` names for hero
         `L4->L10` or matching `enc_L1_{exit}_ee.onnx` / `enc_L{exit+1}_{L}_heads.onnx`)
       - **INT8 `QInt8` `MatMulInteger` ONLY — explicitly verifies zero `MatMulNBits` INT4 nodes!**
  3. **`schema.json`** (via `training.schema.save_schema`), **`tokenizer` vocab/config**,
     and **`manifest.json`** (SHA-256 hashes, tensor signatures, thresholds).
  4. **Numerical parity check**:
       - PyTorch FP32 vs ORT FP32 vs ORT INT8 (`max |fp32 - onnx|`)
       - Full vs Split-graph early-exit parity
       - Single-threaded CPU latency benchmark (clean early-exit vs full path).

Optional QAT helper:
  - `--qat-prep`: inserts PyTorch quantization-aware training (fake-quant) observers
    on `nn.Linear` layers (saving a prepared checkpoint for the last ~5k QAT steps).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import time
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import torch
import torch.nn as nn

from training.model import WORD_FEAT_DIM, T1PlusSeq2Edit
from training.schema import MAX_SEQ_LEN, default_schema, load_schema, save_schema


# ---------------------------------------------------------------------------
# Export Wrappers (Strictly Exclude Training-Only Aux Syntax Heads!)
# ---------------------------------------------------------------------------


class _FullInferenceWrapper(nn.Module):
    def __init__(self, model: T1PlusSeq2Edit, use_word_feats: bool) -> None:
        super().__init__()
        self.model = model
        self.use_word_feats = use_word_feats

    def forward(
        self,
        input_ids: torch.Tensor,
        attention_mask: torch.Tensor,
        word_first_idx: torch.Tensor,
        word_last_idx: torch.Tensor,
        word_feats: Optional[torch.Tensor] = None,
    ):
        wf = word_feats if self.use_word_feats else None
        return self.model.forward_inference(input_ids, attention_mask, word_first_idx, word_last_idx, word_feats=wf)


class _PrefixWrapper(nn.Module):
    def __init__(self, model: T1PlusSeq2Edit) -> None:
        super().__init__()
        self.model = model

    def forward(self, input_ids: torch.Tensor, attention_mask: torch.Tensor):
        return self.model.forward_prefix(input_ids, attention_mask)


class _TailWrapper(nn.Module):
    def __init__(self, model: T1PlusSeq2Edit, use_word_feats: bool) -> None:
        super().__init__()
        self.model = model
        self.use_word_feats = use_word_feats

    def forward(
        self,
        hidden_state: torch.Tensor,
        attention_mask: torch.Tensor,
        word_first_idx: torch.Tensor,
        word_last_idx: torch.Tensor,
        word_feats: Optional[torch.Tensor] = None,
    ):
        wf = word_feats if self.use_word_feats else None
        return self.model.forward_tail(hidden_state, attention_mask, word_first_idx, word_last_idx, word_feats=wf)


HEAD_OUTPUT_NAMES = [
    "detect_logits",
    "op_logits",
    "punct_logits",
    "morph_logits",
    "lex_logits",
    "phrase_logits",
    "clarity_logits",
    "category_logits",
]


# ---------------------------------------------------------------------------
# Optional QAT Preparation Helper
# ---------------------------------------------------------------------------


def prepare_model_for_qat(model: T1PlusSeq2Edit) -> T1PlusSeq2Edit:
    """
    Placeholder/helper attaching fake-quant dynamic/static QAT observers to
    `nn.Linear` layers for optional last-5k-step quantization-aware fine-tuning.

    Note: Embeddings & LayerNorms stay FP32 for stability; export still runs
    dynamic QInt8 quantization (`MatMulInteger`) so WASM runtime stays identical.
    """
    try:
        import torch.ao.quantization as tq

        model.train()
        qconfig = tq.get_default_qat_qconfig("fbgemm")
        for _, module in model.named_modules():
            if isinstance(module, nn.Linear):
                module.qconfig = qconfig
        tq.prepare_qat(model, inplace=True)
        print("[qat-prep] attached fbgemm QAT fake-quant observers to nn.Linear layers.")
    except Exception as exc:
        print(f"[qat-prep] skipped PyTorch QAT observer insertion ({exc}); checkpoint kept FP32.")
    return model


# ---------------------------------------------------------------------------
# SHA-256 & ONNX Graph Safety Helpers
# ---------------------------------------------------------------------------


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def assert_no_int4_matmul_nbits(onnx_path: Path) -> Dict[str, int]:
    """Verify exported ONNX contains NO `MatMulNBits` (INT4) and summarize quantized ops."""
    import onnx

    graph = onnx.load(str(onnx_path)).graph
    counts: Dict[str, int] = {}
    for node in graph.node:
        op = node.op_type
        if op in ("MatMulNBits", "MatMulInteger", "DynamicQuantizeLinear", "QLinearMatMul"):
            counts[op] = counts.get(op, 0) + 1
    if counts.get("MatMulNBits", 0) > 0:
        raise RuntimeError(
            f"Forbidden INT4 op MatMulNBits detected in {onnx_path}! "
            "Hone Compose WASM runtime strictly requires INT8 QInt8 MatMulInteger."
        )
    # Also ensure zero training-only aux syntax heads leaked into the exported graph.
    leaked_aux = [
        out.name for out in graph.output if "aux_" in out.name.lower()
    ]
    if leaked_aux:
        raise RuntimeError(f"Training-only aux head(s) leaked into ONNX output: {leaked_aux}")
    return counts


def _quantize_qint8(fp32_path: Path, int8_path: Path) -> Dict[str, int]:
    from onnxruntime.quantization import QuantType, quantize_dynamic

    quantize_dynamic(
        model_input=str(fp32_path),
        model_output=str(int8_path),
        weight_type=QuantType.QInt8,
        extra_options={"MatMulConstBOnly": True},
    )
    return assert_no_int4_matmul_nbits(int8_path)


# ---------------------------------------------------------------------------
# Parity Verification & Single-Threaded Latency Benchmark
# ---------------------------------------------------------------------------


def _run_parity_and_bench(
    model: T1PlusSeq2Edit,
    full_fp32_path: Path,
    full_int8_path: Path,
    prefix_fp32_path: Path,
    tail_fp32_path: Path,
    prefix_int8_path: Path,
    tail_int8_path: Path,
    bench_iters: int = 20,
) -> Dict[str, object]:
    import numpy as np
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.intra_op_num_threads = 1
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

    sess_full_fp32 = ort.InferenceSession(str(full_fp32_path), sess_options=so, providers=["CPUExecutionProvider"])
    sess_full_int8 = ort.InferenceSession(str(full_int8_path), sess_options=so, providers=["CPUExecutionProvider"])
    sess_pref_fp32 = ort.InferenceSession(str(prefix_fp32_path), sess_options=so, providers=["CPUExecutionProvider"])
    sess_tail_fp32 = ort.InferenceSession(str(tail_fp32_path), sess_options=so, providers=["CPUExecutionProvider"])
    sess_pref_int8 = ort.InferenceSession(str(prefix_int8_path), sess_options=so, providers=["CPUExecutionProvider"])
    sess_tail_int8 = ort.InferenceSession(str(tail_int8_path), sess_options=so, providers=["CPUExecutionProvider"])

    torch.manual_seed(0)
    b, s, w = 1, 24, 10
    input_ids = torch.randint(1, min(200, model.vocab_size), (b, s), dtype=torch.long)
    attn_mask = torch.ones((b, s), dtype=torch.long)
    wf_idx = torch.arange(1, 1 + w, dtype=torch.long).unsqueeze(0)
    wl_idx = wf_idx.clone()
    wfeats = torch.zeros((b, w, WORD_FEAT_DIM), dtype=torch.float32)

    model.eval()
    with torch.no_grad():
        pt_full = model.forward_inference(
            input_ids, attn_mask, wf_idx, wl_idx, word_feats=wfeats if model.use_word_feats else None
        )
        pt_h, pt_exit = model.forward_prefix(input_ids, attn_mask)
        pt_tail = model.forward_tail(
            pt_h, attn_mask, wf_idx, wl_idx, word_feats=wfeats if model.use_word_feats else None
        )

    base_feeds = {
        "input_ids": input_ids.numpy(),
        "attention_mask": attn_mask.numpy(),
        "word_first_idx": wf_idx.numpy(),
        "word_last_idx": wl_idx.numpy(),
    }
    if model.use_word_feats:
        base_feeds["word_feats"] = wfeats.numpy()

    ort_full_fp32 = sess_full_fp32.run(None, base_feeds)
    ort_full_int8 = sess_full_int8.run(None, base_feeds)

    pref_feeds = {"input_ids": input_ids.numpy(), "attention_mask": attn_mask.numpy()}
    ort_h_fp32, ort_exit_fp32 = sess_pref_fp32.run(None, pref_feeds)
    tail_feeds_fp32 = {
        "hidden_state": ort_h_fp32,
        "attention_mask": attn_mask.numpy(),
        "word_first_idx": wf_idx.numpy(),
        "word_last_idx": wl_idx.numpy(),
    }
    if model.use_word_feats:
        tail_feeds_fp32["word_feats"] = wfeats.numpy()
    ort_tail_fp32 = sess_tail_fp32.run(None, tail_feeds_fp32)

    ort_h_int8, ort_exit_int8 = sess_pref_int8.run(None, pref_feeds)
    tail_feeds_int8 = {**tail_feeds_fp32, "hidden_state": ort_h_int8}
    ort_tail_int8 = sess_tail_int8.run(None, tail_feeds_int8)

    def max_abs_diff(a_list, b_list) -> float:
        return max(float(np.max(np.abs(a - b))) for a, b in zip(a_list, b_list))

    pt_full_np = [t.numpy() for t in pt_full]
    pt_tail_np = [t.numpy() for t in pt_tail]

    parity = {
        "full_pt_vs_onnx_fp32": max_abs_diff(pt_full_np, ort_full_fp32),
        "full_pt_vs_onnx_int8": max_abs_diff(pt_full_np, ort_full_int8),
        "prefix_hidden_pt_vs_onnx_fp32": float(np.max(np.abs(pt_h.numpy() - ort_h_fp32))),
        "prefix_exit_pt_vs_onnx_fp32": float(np.max(np.abs(pt_exit.numpy() - ort_exit_fp32))),
        "split_tail_pt_vs_onnx_fp32": max_abs_diff(pt_tail_np, ort_tail_fp32),
        "split_tail_pt_vs_onnx_int8": max_abs_diff(pt_tail_np, ort_tail_int8),
        "full_vs_split_onnx_fp32": max_abs_diff(ort_full_fp32[:-1], ort_tail_fp32),
    }

    # Single-threaded CPU latency benchmark (clean L4 early-exit vs full L10).
    for _ in range(3):
        sess_pref_int8.run(None, pref_feeds)
        sess_tail_int8.run(None, tail_feeds_int8)

    ee_ms: List[float] = []
    full_split_ms: List[float] = []
    full_single_ms: List[float] = []
    for _ in range(bench_iters):
        t0 = time.perf_counter()
        h, _ = sess_pref_int8.run(None, pref_feeds)
        t1 = time.perf_counter()
        ee_ms.append((t1 - t0) * 1000.0)
        sess_tail_int8.run(None, {**tail_feeds_int8, "hidden_state": h})
        t2 = time.perf_counter()
        full_split_ms.append((t2 - t0) * 1000.0)

        t3 = time.perf_counter()
        sess_full_int8.run(None, base_feeds)
        full_single_ms.append((time.perf_counter() - t3) * 1000.0)

    def pct(vals: List[float], q: float) -> float:
        return round(float(np.percentile(np.array(vals), q)), 3)

    return {
        "parity_max_abs_diff": {k: round(v, 6) for k, v in parity.items()},
        "latency_cpu_1t_ms": {
            "seq_len": s,
            "num_words": w,
            "early_exit_prefix_int8_p50": pct(ee_ms, 50),
            "early_exit_prefix_int8_p95": pct(ee_ms, 95),
            "split_full_int8_p50": pct(full_split_ms, 50),
            "split_full_int8_p95": pct(full_split_ms, 95),
            "single_full_int8_p50": pct(full_single_ms, 50),
            "single_full_int8_p95": pct(full_single_ms, 95),
        },
    }


# ---------------------------------------------------------------------------
# Main Export Pipeline
# ---------------------------------------------------------------------------


def export_pack(
    model: T1PlusSeq2Edit,
    output_dir: str | Path,
    schema_path: Optional[str] = None,
    tokenizer_dir: Optional[str] = None,
    opset: int = 17,
    skip_bench: bool = False,
) -> Dict[str, object]:
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    model.eval()
    model.cpu()

    exit_l = model.exit_layer
    total_l = model.num_layers
    prefix_stem = f"enc_L1_{exit_l}_ee"
    tail_stem = f"enc_L{exit_l + 1}_{total_l}_heads"

    full_fp32 = out / "t1plus_full.onnx"
    full_int8 = out / "t1plus_full_int8.onnx"
    prefix_fp32 = out / f"{prefix_stem}_fp32.onnx"
    prefix_int8 = out / f"{prefix_stem}.onnx"
    tail_fp32 = out / f"{tail_stem}_fp32.onnx"
    tail_int8 = out / f"{tail_stem}.onnx"

    # Dummy tensors for static tracing with dynamic B/S/W axes.
    b, s, w = 1, 16, 8
    dummy_ids = torch.ones((b, s), dtype=torch.long)
    dummy_mask = torch.ones((b, s), dtype=torch.long)
    dummy_wf = torch.arange(1, 1 + w, dtype=torch.long).unsqueeze(0)
    dummy_wl = dummy_wf.clone()
    dummy_feats = torch.zeros((b, w, WORD_FEAT_DIM), dtype=torch.float32)

    with torch.no_grad():
        dummy_h, _ = model.forward_prefix(dummy_ids, dummy_mask)

    # 1. Export FULL single-graph ONNX.
    full_wrapper = _FullInferenceWrapper(model, use_word_feats=model.use_word_feats)
    full_inputs = (
        (dummy_ids, dummy_mask, dummy_wf, dummy_wl, dummy_feats)
        if model.use_word_feats
        else (dummy_ids, dummy_mask, dummy_wf, dummy_wl)
    )
    full_in_names = ["input_ids", "attention_mask", "word_first_idx", "word_last_idx"]
    if model.use_word_feats:
        full_in_names.append("word_feats")
    full_out_names = HEAD_OUTPUT_NAMES + ["exit_err_logit"]
    full_dyn = {
        "input_ids": {0: "batch", 1: "seq"},
        "attention_mask": {0: "batch", 1: "seq"},
        "word_first_idx": {0: "batch", 1: "words"},
        "word_last_idx": {0: "batch", 1: "words"},
        "exit_err_logit": {0: "batch", 1: "seq"},
        **{name: {0: "batch", 1: "words"} for name in HEAD_OUTPUT_NAMES},
    }
    if model.use_word_feats:
        full_dyn["word_feats"] = {0: "batch", 1: "words"}

    torch.onnx.export(
        full_wrapper,
        full_inputs,
        str(full_fp32),
        input_names=full_in_names,
        output_names=full_out_names,
        dynamic_axes=full_dyn,
        opset_version=opset,
        do_constant_folding=True,
    )

    # 2. Export SPLIT prefix graph (Layers 1..exit_layer + exit_err_logit).
    torch.onnx.export(
        _PrefixWrapper(model),
        (dummy_ids, dummy_mask),
        str(prefix_fp32),
        input_names=["input_ids", "attention_mask"],
        output_names=["hidden_state", "exit_err_logit"],
        dynamic_axes={
            "input_ids": {0: "batch", 1: "seq"},
            "attention_mask": {0: "batch", 1: "seq"},
            "hidden_state": {0: "batch", 1: "seq"},
            "exit_err_logit": {0: "batch", 1: "seq"},
        },
        opset_version=opset,
        do_constant_folding=True,
    )

    # 3. Export SPLIT tail graph (Layers exit_layer+1..L + F+L pooling + 8 factored heads).
    tail_wrapper = _TailWrapper(model, use_word_feats=model.use_word_feats)
    tail_inputs = (
        (dummy_h, dummy_mask, dummy_wf, dummy_wl, dummy_feats)
        if model.use_word_feats
        else (dummy_h, dummy_mask, dummy_wf, dummy_wl)
    )
    tail_in_names = ["hidden_state", "attention_mask", "word_first_idx", "word_last_idx"]
    if model.use_word_feats:
        tail_in_names.append("word_feats")
    tail_dyn = {
        "hidden_state": {0: "batch", 1: "seq"},
        "attention_mask": {0: "batch", 1: "seq"},
        "word_first_idx": {0: "batch", 1: "words"},
        "word_last_idx": {0: "batch", 1: "words"},
        **{name: {0: "batch", 1: "words"} for name in HEAD_OUTPUT_NAMES},
    }
    if model.use_word_feats:
        tail_dyn["word_feats"] = {0: "batch", 1: "words"}

    torch.onnx.export(
        tail_wrapper,
        tail_inputs,
        str(tail_fp32),
        input_names=tail_in_names,
        output_names=HEAD_OUTPUT_NAMES,
        dynamic_axes=tail_dyn,
        opset_version=opset,
        do_constant_folding=True,
    )

    # 4. Quantize all graphs with dynamic INT8 (`QInt8` `MatMulInteger`; NEVER INT4).
    ops_full = _quantize_qint8(full_fp32, full_int8)
    ops_prefix = _quantize_qint8(prefix_fp32, prefix_int8)
    ops_tail = _quantize_qint8(tail_fp32, tail_int8)

    # 5. Export canonical `schema.json`.
    sc = load_schema(schema_path) if schema_path else default_schema()
    save_schema(sc, out / "schema.json")

    # 6. Copy tokenizer files when supplied; otherwise write minimal metadata config.
    tok_files: List[str] = []
    if tokenizer_dir and Path(tokenizer_dir).is_dir():
        for fname in ("tokenizer.json", "tokenizer_config.json", "vocab.txt", "special_tokens_map.json", "trim_meta.json"):
            src = Path(tokenizer_dir) / fname
            if src.exists():
                shutil.copy2(src, out / fname)
                tok_files.append(fname)
    if "tokenizer.json" not in tok_files:
        minimal_tok = {
            "backbone": model.backbone_key,
            "vocab_size": model.vocab_size,
            "cased": model.cased,
            "note": "Copy HuggingFace tokenizer.json / vocab.txt here or pass --tokenizer-dir.",
        }
        (out / "tokenizer_config.json").write_text(json.dumps(minimal_tok, indent=2), encoding="utf-8")
        tok_files.append("tokenizer_config.json")

    # 7. Parity & latency check.
    bench_report: Dict[str, object] = {}
    if not skip_bench:
        bench_report = _run_parity_and_bench(
            model,
            full_fp32,
            full_int8,
            prefix_fp32,
            tail_fp32,
            prefix_int8,
            tail_int8,
        )

    def file_entry(p: Path) -> Dict[str, object]:
        return {
            "filename": p.name,
            "bytes": p.stat().st_size,
            "sha256": _sha256_file(p),
        }

    manifest: Dict[str, object] = {
        "version": 2,
        "backbone": model.backbone_key,
        "cased": model.cased,
        "useWordFeats": model.use_word_feats,
        "maxSeqLen": MAX_SEQ_LEN,
        "numLayers": total_l,
        "exitLayer": exit_l,
        "hiddenSize": model.hidden_size,
        "embDim": model.emb_dim,
        "quantization": "qint8_dynamic",
        "defaultTauExit": 0.25,
        "defaultTauDetect": 0.50,
        "defaultTauKeepBias": 0.0,
        "defaultTauMep": 0.55,
        "defaultTauTier2": 0.65,
        "quantizedOpCounts": {
            "full_int8": ops_full,
            "prefix_int8": ops_prefix,
            "tail_int8": ops_tail,
        },
        "files": {
            "prefix_int8": file_entry(prefix_int8),
            "tail_int8": file_entry(tail_int8),
            "full_int8": file_entry(full_int8),
            "full_fp32": file_entry(full_fp32),
            "prefix_fp32": file_entry(prefix_fp32),
            "tail_fp32": file_entry(tail_fp32),
            "schema": file_entry(out / "schema.json"),
        },
        "tokenizer_files": tok_files,
        **bench_report,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Export T1-Plus full & split-graph early-exit INT8 ONNX.")
    p.add_argument("--checkpoint", type=str, default=None, help="Path to trained `.pt` checkpoint.")
    p.add_argument("--output-dir", type=str, default="./artifacts/onnx", help="Export directory.")
    p.add_argument("--schema", type=str, default=None, help="Optional custom schema.json path.")
    p.add_argument("--tokenizer-dir", type=str, default=None, help="Directory containing tokenizer.json / vocab.txt.")
    p.add_argument("--opset", type=int, default=17, help="ONNX opset version.")
    p.add_argument("--qat-prep", action="store_true", help="Run QAT fake-quant observer prep helper and save prepared ckpt.")
    p.add_argument("--skip-bench", action="store_true", help="Skip parity/latency verification.")
    p.add_argument("--smoke", action="store_true", help="Export a fresh tiny-test model to verify end-to-end pipeline.")
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    if args.smoke:
        model = T1PlusSeq2Edit(backbone="tiny-test", emb_dim=32, use_word_feats=True)
    elif args.checkpoint:
        model = T1PlusSeq2Edit.load_checkpoint(
            args.checkpoint,
            map_location="cpu",
            model_name_or_path=args.tokenizer_dir,
        )
    else:
        raise SystemExit("Either --checkpoint or --smoke is required.")

    if args.qat_prep:
        model = prepare_model_for_qat(model)
        out_ckpt = Path(args.output_dir) / "t1plus_qat_prepared.pt"
        model.save_checkpoint(out_ckpt)
        print(f"[qat-prep] saved prepared checkpoint to {out_ckpt}")
        if not args.smoke:
            return

    manifest = export_pack(
        model=model,
        output_dir=args.output_dir,
        schema_path=args.schema,
        tokenizer_dir=args.tokenizer_dir,
        opset=args.opset,
        skip_bench=args.skip_bench,
    )
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
