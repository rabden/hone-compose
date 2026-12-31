#!/usr/bin/env python3
"""
Vocabulary trimmer & optional SVD embedding factorizer for T1-Plus encoders.

Supports:
  - `jhu-clsp/ettin-encoder-32m` (ModernBERT BPE, 50,368 -> 20,000-24,000)
  - `jhu-clsp/ettin-encoder-17m` (ModernBERT BPE, 50,368 -> 24,000)
  - `nreimers/MiniLM-L6-H384-uncased` (BERT WordPiece, 30,522 -> 20,000)

Features:
  1. Keeps all special tokens (PAD/UNK/CLS/SEP/MASK/BOS/EOS + added tokens),
     single-byte / single-ASCII tokens so fallback tokenization never breaks,
     and top English web tokens ranked by corpus frequency.
  2. Cleanly remaps encoder `word_embeddings` rows to the new compact vocab.
  3. Rewrites tokenizer vocab (`vocab.txt` for WordPiece, `tokenizer.json`
     vocab + filtered merges for BPE) so IDs match the trimmed embedding matrix.
  4. Optional **SVD embedding factorization** (`E=128 -> H=384`) producing
     `emb_proj.weight` (`[H, E]`) so `Ettin-32m-Trim20k-E128` drops from
     `50,368 * 384 = 19.34M` embedding params down to
     `20,000 * 128 + 128 * 384 = 2.61M` (~7.4x smaller!).

Usage examples:
  # Pure-Python size report (zero downloads, zero torch required)
  python3 -m training.trim_vocab --dry-run

  # Trim Ettin-32m to 20k vocab + SVD E=128 on local corpus JSONL
  python3 -m training.trim_vocab \
      --model-name jhu-clsp/ettin-encoder-32m \
      --target-vocab 20000 \
      --emb-dim 128 \
      --corpus /path/to/web_corpus.jsonl \
      --output-dir ./artifacts/ettin-32m-trim20k-e128
"""

from __future__ import annotations

import argparse
import json
import math
from collections import Counter
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple

PRESETS: Dict[str, Dict[str, object]] = {
    "ettin-32m": {
        "model_name": "jhu-clsp/ettin-encoder-32m",
        "orig_vocab": 50368,
        "hidden_size": 384,
        "default_target_vocab": 20000,
        "default_emb_dim": 128,
        "tokenizer_type": "bpe",
    },
    "ettin-17m": {
        "model_name": "jhu-clsp/ettin-encoder-17m",
        "orig_vocab": 50368,
        "hidden_size": 256,
        "default_target_vocab": 24000,
        "default_emb_dim": None,
        "tokenizer_type": "bpe",
    },
    "minilm-l6": {
        "model_name": "nreimers/MiniLM-L6-H384-uncased",
        "orig_vocab": 30522,
        "hidden_size": 384,
        "default_target_vocab": 20000,
        "default_emb_dim": None,
        "tokenizer_type": "wordpiece",
    },
}


def compute_embedding_param_stats(
    orig_vocab: int,
    target_vocab: int,
    hidden_size: int,
    emb_dim: Optional[int] = None,
) -> Dict[str, float]:
    """Compute exact parameter reduction for trimming + optional SVD factorization."""
    orig_params = orig_vocab * hidden_size
    if emb_dim is None or emb_dim >= hidden_size:
        new_params = target_vocab * hidden_size
        factorized_emb_params = new_params
        proj_params = 0
    else:
        factorized_emb_params = target_vocab * emb_dim
        proj_params = emb_dim * hidden_size
        new_params = factorized_emb_params + proj_params
    ratio = orig_params / max(1, new_params)
    return {
        "orig_params": orig_params,
        "new_params": new_params,
        "factorized_emb_params": factorized_emb_params,
        "proj_params": proj_params,
        "reduction_ratio": round(ratio, 3),
        "orig_millions": round(orig_params / 1e6, 2),
        "new_millions": round(new_params / 1e6, 2),
        "int8_orig_mb": round(orig_params / (1024 * 1024), 2),
        "int8_new_mb": round(new_params / (1024 * 1024), 2),
    }


def _iter_corpus_texts(
    corpus_path: Optional[str],
    hf_dataset: Optional[str],
    hf_split: str,
    max_docs: int,
) -> Iterable[str]:
    """Yield text lines from a local file (.txt/.jsonl) or optional HF dataset."""
    yielded = 0
    if corpus_path:
        p = Path(corpus_path)
        if not p.exists():
            raise FileNotFoundError(f"Corpus file not found: {corpus_path}")
        with p.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                if p.suffix.lower() == ".jsonl":
                    row = json.loads(line)
                    if "words" in row and isinstance(row["words"], list):
                        text = " ".join(row["words"])
                    else:
                        text = str(row.get("text", "") or row.get("src", ""))
                else:
                    text = line
                if text:
                    yield text
                    yielded += 1
                    if max_docs > 0 and yielded >= max_docs:
                        return

    if hf_dataset and (max_docs <= 0 or yielded < max_docs):
        from datasets import load_dataset  # optional dependency

        ds = load_dataset(hf_dataset, split=hf_split, streaming=True)
        for row in ds:
            text = str(row.get("text", "") or row.get("content", "") or row.get("summary", ""))
            if text:
                yield text
                yielded += 1
                if max_docs > 0 and yielded >= max_docs:
                    return


def _is_essential_ascii_or_byte_token(token: str) -> bool:
    """Keep single printable ASCII / byte-level fallback tokens to minimize UNK/breakage."""
    if not token:
        return False
    # WordPiece continuation single ASCII char (e.g. "##a")
    if len(token) == 3 and token.startswith("##") and ord(token[2]) < 128:
        return True
    stripped = token.lstrip("Ġ▁")
    if len(token) == 1 and ord(token) < 128:
        return True
    if len(stripped) == 1 and ord(stripped) < 128 and len(token) <= 2:
        return True
    return False


def _is_english_web_friendly(token: str) -> bool:
    """Prefer ASCII/Latin English web tokens over non-Latin scripts during tie-breaks."""
    cleaned = token.replace("Ġ", "").replace("▁", "").replace("##", "")
    if not cleaned:
        return True
    ascii_count = sum(1 for ch in cleaned if ord(ch) < 128)
    return (ascii_count / len(cleaned)) >= 0.75


def select_kept_token_ids(
    vocab: Dict[str, int],
    special_ids: Set[int],
    token_counts: Counter,
    target_vocab: int,
    prefer_english: bool = True,
) -> List[int]:
    """
    Choose exact token IDs to retain in deterministic order.

    Priority order:
      1. Special tokens (always preserved in original relative order).
      2. Essential single-char ASCII / byte-fallback tokens.
      3. Remaining tokens ranked by `(freq_desc, is_english_web, orig_id_asc)`.
    """
    if target_vocab >= len(vocab):
        return sorted(vocab.values())

    id_to_tok = {idx: tok for tok, idx in vocab.items()}
    kept: Set[int] = set(idx for idx in special_ids if idx in id_to_tok)

    for idx, tok in sorted(id_to_tok.items()):
        if idx in kept:
            continue
        if _is_essential_ascii_or_byte_token(tok):
            kept.add(idx)

    if len(kept) > target_vocab:
        # Never drop special tokens; trim excess fallback tokens by lowest frequency.
        non_special = sorted(
            [idx for idx in kept if idx not in special_ids],
            key=lambda i: (-token_counts.get(i, 0), i),
        )
        keep_count = max(0, target_vocab - len(special_ids))
        kept = set(idx for idx in special_ids if idx in id_to_tok)
        kept.update(non_special[:keep_count])
        return sorted(kept)

    remaining = [idx for idx in id_to_tok if idx not in kept]
    remaining.sort(
        key=lambda i: (
            -token_counts.get(i, 0),
            0 if (not prefer_english or _is_english_web_friendly(id_to_tok[i])) else 1,
            i,
        )
    )
    need = target_vocab - len(kept)
    kept.update(remaining[:need])
    return sorted(kept)


def factorize_embeddings_svd(emb_matrix, emb_dim: int):
    """
    Truncated SVD factorization of embedding matrix `W` (`[V, H]`):
        W ≈ U_r @ S_r @ V_r^T  =  (U_r @ sqrt(S_r)) @ (sqrt(S_r) @ V_r^T)
    Returns:
      - `emb_small`: `[V, E]` float32 tensor (new word_embeddings.weight)
      - `emb_proj`: `[H, E]` float32 tensor (nn.Linear(E, H, bias=False).weight)
      - `explained_var`: fraction of variance retained (float in [0, 1])
    """
    import torch

    w = emb_matrix.detach().to(dtype=torch.float32)
    u, s, vh = torch.linalg.svd(w, full_matrices=False)
    r = min(emb_dim, s.shape[0])
    s_sqrt = torch.sqrt(torch.clamp(s[:r], min=1e-12))
    emb_small = u[:, :r] * s_sqrt.unsqueeze(0)          # [V, E]
    emb_proj = (vh[:r, :] * s_sqrt.unsqueeze(1)).T      # [H, E] for F.linear(x, emb_proj)
    total_energy = float(torch.sum(s * s).item())
    kept_energy = float(torch.sum(s[:r] * s[:r]).item())
    explained_var = kept_energy / max(total_energy, 1e-12)
    return emb_small.contiguous(), emb_proj.contiguous(), explained_var


def _rewrite_wordpiece_tokenizer(
    tokenizer,
    kept_old_ids: Sequence[int],
    output_dir: Path,
) -> None:
    """Write remapped `vocab.txt` + updated HuggingFace fast tokenizer JSON if present."""
    orig_vocab = tokenizer.get_vocab()
    id_to_tok = {idx: tok for tok, idx in orig_vocab.items()}
    new_tokens = [id_to_tok[old_id] for old_id in kept_old_ids]

    vocab_path = output_dir / "vocab.txt"
    vocab_path.write_text("\n".join(new_tokens) + "\n", encoding="utf-8")

    # Save base tokenizer files first, then patch tokenizer.json vocab mapping cleanly.
    tokenizer.save_pretrained(str(output_dir))
    tok_json_path = output_dir / "tokenizer.json"
    if tok_json_path.exists():
        data = json.loads(tok_json_path.read_text(encoding="utf-8"))
        new_vocab_map = {tok: new_id for new_id, tok in enumerate(new_tokens)}
        if "model" in data and isinstance(data["model"], dict) and "vocab" in data["model"]:
            data["model"]["vocab"] = new_vocab_map
        if "added_tokens" in data and isinstance(data["added_tokens"], list):
            updated_added = []
            for entry in data["added_tokens"]:
                tok = entry.get("content")
                if tok in new_vocab_map:
                    entry = dict(entry)
                    entry["id"] = new_vocab_map[tok]
                    updated_added.append(entry)
            data["added_tokens"] = updated_added
        tok_json_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _rewrite_bpe_tokenizer(
    tokenizer,
    kept_old_ids: Sequence[int],
    output_dir: Path,
) -> None:
    """
    Remap BPE `tokenizer.json` (ModernBERT / Ettin) keeping only merges whose
    input pieces and merged result all remain in the trimmed vocabulary.
    """
    tokenizer.save_pretrained(str(output_dir))
    tok_json_path = output_dir / "tokenizer.json"
    if not tok_json_path.exists():
        raise RuntimeError(
            "Expected fast tokenizer.json for BPE remapping; install `tokenizers`."
        )

    orig_vocab = tokenizer.get_vocab()
    id_to_tok = {idx: tok for tok, idx in orig_vocab.items()}
    new_tokens = [id_to_tok[old_id] for old_id in kept_old_ids]
    new_vocab_map = {tok: new_id for new_id, tok in enumerate(new_tokens)}

    data = json.loads(tok_json_path.read_text(encoding="utf-8"))
    model_section = data.get("model", {})
    if isinstance(model_section, dict):
        if isinstance(model_section.get("vocab"), dict):
            model_section["vocab"] = new_vocab_map
        merges = model_section.get("merges")
        if isinstance(merges, list):
            filtered_merges = []
            for merge in merges:
                if isinstance(merge, str):
                    parts = merge.split(" ", 1)
                    if len(parts) != 2:
                        continue
                    a, b = parts
                    merged_tok = a + b
                elif isinstance(merge, list) and len(merge) == 2:
                    a, b = merge
                    merged_tok = a + b
                else:
                    continue
                if a in new_vocab_map and b in new_vocab_map and merged_tok in new_vocab_map:
                    filtered_merges.append(merge)
            model_section["merges"] = filtered_merges
        data["model"] = model_section

    if "added_tokens" in data and isinstance(data["added_tokens"], list):
        updated_added = []
        for entry in data["added_tokens"]:
            tok = entry.get("content")
            if tok in new_vocab_map:
                entry = dict(entry)
                entry["id"] = new_vocab_map[tok]
                updated_added.append(entry)
        data["added_tokens"] = updated_added

    tok_json_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    # Also write a compact vocab.txt snapshot for diagnostics/inspection.
    (output_dir / "vocab.txt").write_text("\n".join(new_tokens) + "\n", encoding="utf-8")


def _get_word_embedding_weight(model):
    """Locate the input token embedding tensor across ModernBERT/Ettin & BERT/MiniLM."""
    if hasattr(model, "get_input_embeddings") and model.get_input_embeddings() is not None:
        return model.get_input_embeddings().weight
    if hasattr(model, "embeddings") and hasattr(model.embeddings, "word_embeddings"):
        return model.embeddings.word_embeddings.weight
    if hasattr(model, "embeddings") and hasattr(model.embeddings, "tok_embeddings"):
        return model.embeddings.tok_embeddings.weight
    raise ValueError(f"Could not locate input token embeddings on {type(model).__name__}")


def _set_word_embedding_weight(model, new_weight) -> None:
    """Replace input token embedding layer weight cleanly after trimming."""
    import torch.nn as nn

    old_emb = model.get_input_embeddings()
    new_v, new_d = new_weight.shape
    new_emb = nn.Embedding(new_v, new_d, padding_idx=old_emb.padding_idx)
    new_emb.weight.data.copy_(new_weight)
    model.set_input_embeddings(new_emb)
    if hasattr(model, "config"):
        model.config.vocab_size = int(new_v)


def _detect_special_token_ids(tokenizer, vocab: Dict[str, int]) -> Set[int]:
    specials: Set[int] = set()
    for attr_val in getattr(tokenizer, "all_special_ids", []) or []:
        if isinstance(attr_val, int) and attr_val >= 0:
            specials.add(attr_val)
    for tok in getattr(tokenizer, "all_special_tokens", []) or []:
        if tok in vocab:
            specials.add(vocab[tok])
    # Always guard common control tokens if present.
    for fallback_tok in ("[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]", "<pad>", "<unk>", "<s>", "</s>"):
        if fallback_tok in vocab:
            specials.add(vocab[fallback_tok])
    return specials


def trim_and_factorize(
    model_name: str,
    target_vocab: int,
    output_dir: str,
    emb_dim: Optional[int] = None,
    corpus_path: Optional[str] = None,
    hf_dataset: Optional[str] = None,
    hf_split: str = "train",
    max_docs: int = 50000,
    prefer_english: bool = True,
) -> Dict[str, object]:
    """Run full HuggingFace vocab trimming + optional SVD embedding factorization."""
    import torch
    from transformers import AutoModel, AutoTokenizer

    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)

    tokenizer = AutoTokenizer.from_pretrained(model_name, use_fast=True)
    model = AutoModel.from_pretrained(model_name)
    model.eval()

    vocab = tokenizer.get_vocab()
    orig_vocab = len(vocab)
    special_ids = _detect_special_token_ids(tokenizer, vocab)

    # 1. Rank tokens by corpus frequency when a corpus source is given.
    token_counts: Counter = Counter()
    docs_seen = 0
    for text in _iter_corpus_texts(corpus_path, hf_dataset, hf_split, max_docs):
        enc = tokenizer(text, add_special_tokens=False, truncation=True, max_length=512)
        token_counts.update(enc["input_ids"])
        docs_seen += 1

    kept_old_ids = select_kept_token_ids(
        vocab=vocab,
        special_ids=special_ids,
        token_counts=token_counts,
        target_vocab=target_vocab,
        prefer_english=prefer_english,
    )
    old_to_new = {old_id: new_id for new_id, old_id in enumerate(kept_old_ids)}

    # 2. Slice embedding matrix cleanly.
    emb_weight = _get_word_embedding_weight(model).detach().cpu()
    hidden_size = int(emb_weight.shape[1])
    idx_tensor = torch.tensor(kept_old_ids, dtype=torch.long)
    trimmed_weight = emb_weight.index_select(0, idx_tensor).contiguous()

    # 3. Optional SVD factorization (E -> H) so `Ettin-32m-Trim20k-E128` drops 19.3M -> 2.6M.
    explained_var: Optional[float] = None
    emb_proj_path: Optional[str] = None
    if emb_dim is not None and emb_dim < hidden_size:
        emb_small, emb_proj, explained_var = factorize_embeddings_svd(trimmed_weight, emb_dim)
        torch.save(
            {
                "word_embeddings": emb_small,
                "emb_proj": emb_proj,
                "orig_hidden_size": hidden_size,
                "emb_dim": int(emb_dim),
                "explained_variance": explained_var,
            },
            out / "factorized_embeddings.pt",
        )
        emb_proj_path = str(out / "factorized_embeddings.pt")
        # Save dense trimmed model checkpoint for compatibility while storing factorized pair separately.
        reconstructed = torch.matmul(emb_small, emb_proj.T)
        _set_word_embedding_weight(model, reconstructed)
    else:
        _set_word_embedding_weight(model, trimmed_weight)

    # 4. Update special token IDs in model config.
    if hasattr(model, "config"):
        for field in ("pad_token_id", "cls_token_id", "sep_token_id", "bos_token_id", "eos_token_id", "mask_token_id"):
            val = getattr(model.config, field, None)
            if isinstance(val, int) and val in old_to_new:
                setattr(model.config, field, old_to_new[val])

    # 5. Save trimmed backbone + remapped tokenizer.
    model.save_pretrained(str(out))
    tok_is_bpe = False
    if hasattr(tokenizer, "backend_tokenizer"):
        tok_is_bpe = tokenizer.backend_tokenizer.model.__class__.__name__.upper() == "BPE"
    if tok_is_bpe:
        _rewrite_bpe_tokenizer(tokenizer, kept_old_ids, out)
    else:
        _rewrite_wordpiece_tokenizer(tokenizer, kept_old_ids, out)

    stats = compute_embedding_param_stats(
        orig_vocab=orig_vocab,
        target_vocab=len(kept_old_ids),
        hidden_size=hidden_size,
        emb_dim=emb_dim,
    )
    meta: Dict[str, object] = {
        "source_model": model_name,
        "orig_vocab_size": orig_vocab,
        "new_vocab_size": len(kept_old_ids),
        "hidden_size": hidden_size,
        "emb_dim": emb_dim,
        "explained_variance": round(explained_var, 5) if explained_var is not None else None,
        "factorized_embeddings_path": emb_proj_path,
        "docs_counted": docs_seen,
        "tokenizer_type": "bpe" if tok_is_bpe else "wordpiece",
        "stats": stats,
        "kept_old_ids": kept_old_ids,
    }
    (out / "trim_meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta


def _print_dry_run_report() -> None:
    print("T1-Plus Vocabulary Trimming & SVD Factorization Report (--dry-run)")
    print("-" * 74)
    for key, cfg in PRESETS.items():
        stats = compute_embedding_param_stats(
            orig_vocab=int(cfg["orig_vocab"]),
            target_vocab=int(cfg["default_target_vocab"]),
            hidden_size=int(cfg["hidden_size"]),
            emb_dim=cfg["default_emb_dim"] if isinstance(cfg["default_emb_dim"], int) else None,
        )
        emb_label = f"E={cfg['default_emb_dim']}->{cfg['hidden_size']}" if cfg["default_emb_dim"] else f"H={cfg['hidden_size']}"
        print(
            f"{key:10s} | {cfg['orig_vocab']:5d} -> {cfg['default_target_vocab']:5d} | {emb_label:10s} | "
            f"{stats['orig_millions']:5.2f}M -> {stats['new_millions']:4.2f}M params "
            f"({stats['reduction_ratio']:.2f}x smaller, ~{stats['int8_new_mb']:.2f} MiB INT8 emb)"
        )
    # Quick pure-Python self-test of selection logic.
    fake_vocab = {"[PAD]": 0, "[UNK]": 1, "[CLS]": 2, "[SEP]": 3, "the": 4, "hello": 5, "漢字": 6, "a": 7, "world": 8}
    kept = select_kept_token_ids(
        vocab=fake_vocab,
        special_ids={0, 1, 2, 3},
        token_counts=Counter({4: 100, 8: 50, 5: 20, 6: 5}),
        target_vocab=7,
    )
    print(f"Selection sanity check (target=7): kept_ids={kept} (specials preserved: {set([0,1,2,3]).issubset(kept)})")


def main() -> None:
    parser = argparse.ArgumentParser(description="Trim encoder vocab and optionally apply SVD embedding factorization.")
    parser.add_argument("--preset", choices=sorted(PRESETS.keys()), help="Shortcut preset for model/vocab/emb_dim.")
    parser.add_argument("--model-name", type=str, default=None, help="HuggingFace model ID or local path.")
    parser.add_argument("--target-vocab", type=int, default=20000, help="Target vocabulary size (e.g. 20000 or 24000).")
    parser.add_argument("--emb-dim", type=int, default=None, help="Optional SVD embedding dim (e.g. 128 for H=384).")
    parser.add_argument("--corpus", type=str, default=None, help="Local .txt or .jsonl corpus for token frequency ranking.")
    parser.add_argument("--hf-dataset", type=str, default=None, help="Optional HuggingFace streaming dataset (e.g. HuggingFaceFW/fineweb-edu).")
    parser.add_argument("--hf-split", type=str, default="train", help="Dataset split name.")
    parser.add_argument("--max-docs", type=int, default=50000, help="Max docs to scan for frequency counts.")
    parser.add_argument("--output-dir", type=str, default=None, help="Directory to write trimmed model + tokenizer + meta.")
    parser.add_argument("--no-english-bias", action="store_true", help="Disable ASCII/English tie-break preference.")
    parser.add_argument("--dry-run", action="store_true", help="Print parameter reduction stats and run pure-Python self-test.")
    args = parser.parse_args()

    if args.dry_run:
        _print_dry_run_report()
        return

    if args.preset:
        cfg = PRESETS[args.preset]
        model_name = args.model_name or str(cfg["model_name"])
        target_vocab = args.target_vocab if args.target_vocab != 20000 else int(cfg["default_target_vocab"])
        emb_dim = args.emb_dim if args.emb_dim is not None else cfg["default_emb_dim"]
    else:
        if not args.model_name:
            parser.error("Either --preset or --model-name is required (or pass --dry-run).")
        model_name = args.model_name
        target_vocab = args.target_vocab
        emb_dim = args.emb_dim

    if not args.output_dir:
        parser.error("--output-dir is required unless --dry-run is set.")

    meta = trim_and_factorize(
        model_name=model_name,
        target_vocab=target_vocab,
        output_dir=args.output_dir,
        emb_dim=int(emb_dim) if emb_dim is not None else None,
        corpus_path=args.corpus,
        hf_dataset=args.hf_dataset,
        hf_split=args.hf_split,
        max_docs=args.max_docs,
        prefer_english=not args.no_english_bias,
    )
    print(json.dumps({k: v for k, v in meta.items() if k != "kept_old_ids"}, indent=2))


if __name__ == "__main__":
    main()
