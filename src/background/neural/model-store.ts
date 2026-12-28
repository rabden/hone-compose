/**
 * On-demand model pack storage in Cache API (`hone-neural-v1`).
 * Keeps 0 MB of neural weights or dictionaries inside the extension zip.
 *
 * All executable code (ORT JS/WASM) stays local inside `dist/` for MV3 CWS compliance;
 * only data files (ONNX weights, vocab.txt, MIT SymSpell text -> compact binary)
 * are downloaded when the user enables the neural engine.
 */

import { buildSymSpellBinary } from "./symspell";

export const NEURAL_CACHE_NAME = "hone-neural-v1";
const KEY_MODEL = "/__hone_neural__/electra.onnx";
const KEY_VOCAB = "/__hone_neural__/vocab.txt";
const KEY_SYMSPELL = "/__hone_neural__/symspell-en.bin";
const KEY_MANIFEST = "/__hone_neural__/manifest.json";

const MODEL_URL = "https://huggingface.co/manasrpandya/gec-detector-onnx/resolve/main/onnx/model_quantized.onnx";
const MODEL_SHA256 = "b5a8994c2ee9db12be7756e9ff343ce7d59a74802b8e2f8c62e4fce11aa08ca2";

const VOCAB_URL = "https://huggingface.co/manasrpandya/gec-detector-onnx/resolve/main/vocab.txt";
const VOCAB_SHA256 = "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3";

const SYMSPELL_COMMIT = "91fe939e9c1259813ee817e95239629c5badf8ec";
const FREQ_URL = `https://raw.githubusercontent.com/wolfgarbe/SymSpell/${SYMSPELL_COMMIT}/SymSpell/frequency_dictionary_en_82_765.txt`;
const FREQ_SHA256 = "c604e1121e398ae7c7fbf777f11e0a0f2fa66eda932cb9fba1321466cf3acd7b";

const BIGRAM_URL = `https://raw.githubusercontent.com/wolfgarbe/SymSpell/${SYMSPELL_COMMIT}/SymSpell/frequency_bigramdictionary_en_243_342.txt`;
const BIGRAM_SHA256 = "fd892a160184101dd7ae807ac5a302d01fcea1c47304181a8ed7ed9c94545bcd";

export interface NeuralPackStatus {
  ready: boolean;
  totalBytes: number;
  installedAt?: number;
}

export interface NeuralDownloadProgress {
  stage: "model" | "vocab" | "dictionary" | "compiling" | "saving" | "done";
  percent: number;
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function fetchWithProgress(
  url: string,
  onChunk?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) for ${url}`);
  }
  const contentLength = Number(res.headers.get("content-length")) || 0;
  if (!res.body || !onChunk) {
    return await res.arrayBuffer();
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onChunk(loaded, contentLength);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

// Cache API only accepts http/https keys (these URLs are synthetic local keys, never fetched).
const CACHE_KEY_ORIGIN = "https://hone-neural.local";

function cacheUrl(path: string): string {
  return `${CACHE_KEY_ORIGIN}${path}`;
}

export async function getNeuralPackStatus(): Promise<NeuralPackStatus> {
  try {
    const cache = await caches.open(NEURAL_CACHE_NAME);
    const manifestRes = await cache.match(cacheUrl(KEY_MANIFEST));
    if (!manifestRes) return { ready: false, totalBytes: 0 };
    const [modelRes, vocabRes, symRes] = await Promise.all([
      cache.match(cacheUrl(KEY_MODEL)),
      cache.match(cacheUrl(KEY_VOCAB)),
      cache.match(cacheUrl(KEY_SYMSPELL)),
    ]);
    if (!modelRes || !vocabRes || !symRes) return { ready: false, totalBytes: 0 };
    const manifest = (await manifestRes.json()) as { totalBytes?: number; installedAt?: number };
    return {
      ready: true,
      totalBytes: typeof manifest.totalBytes === "number" ? manifest.totalBytes : 0,
      installedAt: manifest.installedAt,
    };
  } catch {
    return { ready: false, totalBytes: 0 };
  }
}

export async function downloadNeuralPack(
  onProgress?: (progress: NeuralDownloadProgress) => void,
): Promise<NeuralPackStatus> {
  // 1. Download ELECTRA-Small INT8 ONNX model (~13.3 MiB) + verify SHA-256
  onProgress?.({ stage: "model", percent: 2 });
  const modelBuf = await fetchWithProgress(MODEL_URL, (loaded, total) => {
    const frac = total > 0 ? Math.min(1, loaded / total) : Math.min(1, loaded / 14_000_000);
    onProgress?.({ stage: "model", percent: Math.round(2 + frac * 55) });
  });
  const modelHash = await sha256Hex(modelBuf);
  if (modelHash !== MODEL_SHA256) {
    throw new Error("Model checksum verification failed.");
  }

  // 2. Download WordPiece vocab.txt (~227 KB) + verify SHA-256
  onProgress?.({ stage: "vocab", percent: 60 });
  const vocabBuf = await fetchWithProgress(VOCAB_URL);
  const vocabHash = await sha256Hex(vocabBuf);
  if (vocabHash !== VOCAB_SHA256) {
    throw new Error("Vocabulary checksum verification failed.");
  }

  // 3. Download pinned SymSpell English word & bigram lists (~6.2 MiB text) + verify SHA-256
  onProgress?.({ stage: "dictionary", percent: 65 });
  const [freqBuf, bigramBuf] = await Promise.all([
    fetchWithProgress(FREQ_URL),
    fetchWithProgress(BIGRAM_URL),
  ]);
  const [freqHash, bigramHash] = await Promise.all([
    sha256Hex(freqBuf),
    sha256Hex(bigramBuf),
  ]);
  if (freqHash !== FREQ_SHA256 || bigramHash !== BIGRAM_SHA256) {
    throw new Error("Dictionary checksum verification failed.");
  }

  // 4. Compile into a single compact binary TypedArray pack (`symspell-en.bin`)
  onProgress?.({ stage: "compiling", percent: 82 });
  const decoder = new TextDecoder();
  const symspellBin = buildSymSpellBinary(decoder.decode(freqBuf), decoder.decode(bigramBuf));

  // 5. Commit atomically to Cache API (manifest last so partial writes never count as ready)
  onProgress?.({ stage: "saving", percent: 94 });
  const cache = await caches.open(NEURAL_CACHE_NAME);
  const totalBytes = modelBuf.byteLength + vocabBuf.byteLength + symspellBin.byteLength;
  const installedAt = Date.now();
  await Promise.all([
    cache.put(cacheUrl(KEY_MODEL), new Response(modelBuf, { headers: { "content-type": "application/octet-stream" } })),
    cache.put(cacheUrl(KEY_VOCAB), new Response(vocabBuf, { headers: { "content-type": "text/plain; charset=utf-8" } })),
    cache.put(cacheUrl(KEY_SYMSPELL), new Response(symspellBin, { headers: { "content-type": "application/octet-stream" } })),
  ]);
  await cache.put(
    cacheUrl(KEY_MANIFEST),
    new Response(
      JSON.stringify({ version: 1, totalBytes, installedAt, modelHash, vocabHash, freqHash, bigramHash }),
      { headers: { "content-type": "application/json" } },
    ),
  );

  onProgress?.({ stage: "done", percent: 100 });
  return { ready: true, totalBytes, installedAt };
}

export async function loadNeuralPackBuffers(): Promise<{
  modelBytes: ArrayBuffer;
  vocabText: string;
  symspellBytes: ArrayBuffer;
}> {
  const cache = await caches.open(NEURAL_CACHE_NAME);
  const [modelRes, vocabRes, symRes] = await Promise.all([
    cache.match(cacheUrl(KEY_MODEL)),
    cache.match(cacheUrl(KEY_VOCAB)),
    cache.match(cacheUrl(KEY_SYMSPELL)),
  ]);
  if (!modelRes || !vocabRes || !symRes) {
    throw new Error("Neural proofreading model is not downloaded yet.");
  }
  const [modelBytes, vocabText, symspellBytes] = await Promise.all([
    modelRes.arrayBuffer(),
    vocabRes.text(),
    symRes.arrayBuffer(),
  ]);
  return { modelBytes, vocabText, symspellBytes };
}

export async function deleteNeuralPack(): Promise<void> {
  await caches.delete(NEURAL_CACHE_NAME);
}
