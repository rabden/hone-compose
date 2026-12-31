# T1-Plus Training & Distillation Runbook

Commercial-safe, browser-native Seq2Edit training pipeline for **Hone Compose**.
Produces a compact INT8 (`QInt8` `MatMulInteger`, **never INT4**) ONNX pack with optional L4 split-graph early-exit and zero actionless flags.

## License & Commercial-Safety Checklist

| Component | Source | License | Notes |
| --- | --- | --- | --- |
| Backbone (primary) | `jhu-clsp/ettin-encoder-32m` | MIT / Apache-2.0 (verify model card) | Trim vocab 50.4k → 20k–24k (+ optional SVD `E=128`) |
| Backbone (light) | `jhu-clsp/ettin-encoder-17m` | MIT / Apache-2.0 (verify model card) | Trim vocab → 24k |
| Backbone (baseline) | `nreimers/MiniLM-L6-H384-uncased` | Apache-2.0 | Uses 6-dim orthographic casing features |
| Corpus (prose) | `HuggingFaceFW/fineweb-edu` | ODC-By | Attribution required; commercial-safe |
| Corpus (casual) | `webis/tldr-17` | CC-BY-4.0 / verify dataset card | Forum/casual writing style |
| Corpus (synthetic) | `google-research-datasets/C4_200M` | ODC-By / C4-derived | Commercial-safe synthetic GEC pairs |
| Teachers (3-vote) | `Qwen/Qwen3-14B`, `Qwen/Qwen3-8B`, `Qwen/Qwen2.5-7B-Instruct` | Apache-2.0 | >=2/3 span voting; 1/3 disagreements masked `-100` |

Avoid non-commercial GEC corpora (`BEA-2019` dev/test, `CoNLL-2014`, `JFLEG`, `FCE`, `Lang-8`) for commercial training weights — use only commercial-safe corpora above (and keep public benchmarks strictly for internal read-only checks if licensing permits).

---

## 1. Local Offline Smoke Verification (Zero GPU / Zero Downloads)

Run from the repository root (`/home/antigravity/rabden/hone-compose`):

```bash
python3 -m py_compile training/schema.py training/data/build_synthetic.py training/data/distill_teachers.py training/eval.py
python3 -m training.data.build_synthetic --smoke --out /tmp/t1_smoke.jsonl --schema-out /tmp/t1_schema.json
python3 -m training.data.distill_teachers --dry-run
python3 -m training.eval --selftest --calibrate
```

---

## 2. Pilot Shootout on Kaggle / Colab Free GPU (T4 / L4, ~1–2 hrs)

Use `training/colab_kaggle_pilot.ipynb` to benchmark `ettin-32m`, `ettin-17m`, and `minilm-l6` side-by-side on the same data slice:

```bash
pip install -r training/requirements.txt

# Build 100k pilot synthetic rows (40% clean/hard-neg)
python3 -m training.data.build_synthetic \
  --source fineweb-edu \
  --limit 100000 \
  --clean-ratio 0.40 \
  --seed 42 \
  --out data/pilot_train.jsonl \
  --schema-out data/schema.json

# Trim vocab + optional SVD embedding factorization
python3 -m training.trim_vocab \
  --preset ettin-32m \
  --target-vocab 20000 \
  --emb-dim 128 \
  --output-dir artifacts/ettin32m_trim20k

# Train Stage 1 (synthetic)
python3 -m training.train \
  --backbone ettin-32m \
  --trimmed-model-dir artifacts/ettin32m_trim20k \
  --emb-dim 128 \
  --stage 1 \
  --data data/pilot_train.jsonl \
  --val data/pilot_val.jsonl \
  --epochs 2 \
  --batch-size 64 \
  --fp16 \
  --output-dir runs/pilot_ettin32m

# Export single-graph + split-graph early-exit INT8 ONNX
python3 -m training.export_onnx \
  --checkpoint runs/pilot_ettin32m/t1plus_best.pt \
  --tokenizer-dir artifacts/ettin32m_trim20k \
  --output-dir exports/pilot_ettin32m

# Evaluate & calibrate (kc, mep) — INT8 split graphs use canonical filenames (no _int8 suffix)
python3 -m training.eval \
  --onnx-prefix exports/pilot_ettin32m/enc_L1_4_ee.onnx \
  --onnx-tail exports/pilot_ettin32m/enc_L5_10_heads.onnx \
  --tokenizer artifacts/ettin32m_trim20k \
  --schema exports/pilot_ettin32m/schema.json \
  --calibrate \
  --out exports/pilot_ettin32m/eval_report.json
```

---

## 3. Full Commercial-Safe Rented GPU Plan (\$10–\$27 Total)

Recommended hardware (RunPod / Vast.ai spot or on-demand):
- **Distillation (3-teacher vLLM)**: 1× A100 80GB or H100 80GB (~3–5 hrs, ~\$5–\$14)
- **Student Training (Stages 1 → 2 → 3 → EPO)**: 1× RTX 4090 or A100 40GB (~6–10 hrs, ~\$5–\$13)

```bash
# 0. Install core + optional distillation backend
pip install -r training/requirements.txt
pip install "vllm>=0.6.4,<0.9.0"
python3 -m spacy download en_core_web_sm

# 1. Stage-1 synthetic corpus (2M–5M rows, 40% clean/hard negatives)
python3 -m training.data.build_synthetic --source fineweb-edu --limit 3000000 --clean-ratio 0.40 --out data/stage1_fw.jsonl --schema-out data/schema.json
python3 -m training.data.build_synthetic --source tldr-17     --limit 1000000 --clean-ratio 0.40 --out data/stage1_tldr.jsonl

# 2. Apache-2.0 3-teacher consensus distillation (with -100 masking on 1/3 disagreements)
python3 -m training.data.distill_teachers \
  --input data/raw_casual_500k.jsonl \
  --out data/stage2_distilled.jsonl \
  --spacy-model en_core_web_sm \
  --min-votes 2 \
  --copy-margin 0.05 \
  --tp 1

# 3. Student curriculum
python3 -m training.train --backbone ettin-32m --stage 1   --data data/stage1_fw.jsonl        --bf16 --output-dir runs/s1
python3 -m training.train --backbone ettin-32m --stage 2   --data data/stage2_distilled.jsonl --bf16 --resume runs/s1/t1plus_best.pt --output-dir runs/s2
python3 -m training.train --backbone ettin-32m --stage 3   --data data/stage3_hard_neg.jsonl  --bf16 --resume runs/s2/t1plus_best.pt --clean-neg-oversample 2.0 --output-dir runs/s3
python3 -m training.train --backbone ettin-32m --stage epo --data data/epo_pairs.jsonl        --bf16 --resume runs/s3/t1plus_best.pt --output-dir runs/epo

# 4. Export QInt8 ONNX (single + L4 early-exit split graph) + evaluate
python3 -m training.export_onnx --checkpoint runs/epo/t1plus_best.pt --output-dir exports/t1plus_v1
python3 -m training.eval \
  --onnx-prefix exports/t1plus_v1/enc_L1_4_ee.onnx \
  --onnx-tail   exports/t1plus_v1/enc_L5_10_heads.onnx \
  --schema      exports/t1plus_v1/schema.json \
  --reddit      /tmp/reddit_100.jsonl \
  --calibrate \
  --out exports/t1plus_v1/eval_report.json
```

---

## 4. Release Gates (Must Pass Before Dropping Pack into `hone-compose`)

- **Actionless flags**: `0` (strictly asserted by `training/eval.py`!)
- **Stress-30 Clean-10 FP rate**: `0.00` (zero false alarms on clean tech/URL/acronym sentences)
- **Stress-30 F0.5**: `>= 0.80` (Stage-1 pilot target: `>= 0.60`; full Stage 1→EPO target: `>= 0.82`)
- **Quantization format**: `QInt8` `MatMulInteger` ONLY (never INT4 `MatMulNBits`)
- **Single-threaded CPU latency**: `p50 <= 45 ms`, `p95 <= 90 ms` (with L4 early-exit skipping >=50% of clean paragraphs)
- **Runtime integration**: See `training/RUNTIME_CONTRACT.md` for Cache API keys, SHA-256 manifest, and `ProofreadIssue[]` mapping.
