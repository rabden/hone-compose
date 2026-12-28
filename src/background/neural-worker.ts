/**
 * Dedicated Web Worker hosting Markview Gen 2 (`ELECTRA-Small INT8` + compact
 * binary SymSpell + deterministic grammar + selective batched reranking).
 *
 * Zero `chrome.*` APIs are accessed here (extension Web Workers do not expose
 * `chrome.runtime`). `offscreen.ts` loads the cached model/vocab/symspell buffers
 * from Cache API and transfers them in via `postMessage` transferables (zero copy).
 */

import * as ort from "onnxruntime-web/wasm";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { ElectraEngine } from "./neural/electra-engine";
import { CompactSymSpell } from "./neural/symspell";
import { WordPieceTokenizer } from "./neural/wordpiece";
import type { ProofreadIssue } from "../content/proofread-issues";

type WorkerRequest =
  | {
      id: number;
      type: "INIT";
      ortBaseUrl: string;
      modelBytes: ArrayBuffer;
      vocabText: string;
      symspellBytes: ArrayBuffer;
      words: string[];
      ignoredHashes: string[];
    }
  | {
      id: number;
      type: "LINT";
      text: string;
      densityGuard: boolean;
    }
  | {
      id: number;
      type: "SYNC_STATE";
      word?: string;
      hash?: string;
    };

type WorkerResponse = {
  id: number;
  success: boolean;
  issues?: ProofreadIssue[];
  error?: string;
  code?: "NEEDS_INIT";
};

const scope = self as unknown as {
  postMessage: (msg: WorkerResponse) => void;
  addEventListener: (type: "message", handler: (event: MessageEvent<WorkerRequest>) => void) => void;
};

let engine: ElectraEngine | null = null;
const ignoredHashes = new Set<string>();
let queue: Promise<void> = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function initEngine(msg: Extract<WorkerRequest, { type: "INIT" }>): Promise<void> {
  if (engine) {
    await engine.dispose();
    engine = null;
  }
  ignoredHashes.clear();
  for (const h of msg.ignoredHashes) {
    if (h) ignoredHashes.add(h);
  }

  // Point ORT exclusively at local extension assets (MV3 CWS safe, zero remote code).
  ort.env.wasm.wasmPaths = {
    wasm: new URL(ortWasmUrl, msg.ortBaseUrl).href,
    mjs: `${msg.ortBaseUrl}ort-wasm-simd-threaded.mjs`,
  };
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;
  ort.env.wasm.proxy = false;

  const session = await ort.InferenceSession.create(new Uint8Array(msg.modelBytes), {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });

  const tokenizer = new WordPieceTokenizer(msg.vocabText, 512);
  const symspell = new CompactSymSpell(msg.symspellBytes);
  for (const w of msg.words) {
    if (w) symspell.addWord(w);
  }

  engine = new ElectraEngine(
    {
      run: async (feeds) => {
        const out = await session.run(feeds as Record<string, ort.Tensor>);
        return out as Record<string, { dims: readonly number[]; data: ArrayLike<number> | Float32Array; dispose?: () => void }>;
      },
      release: () => session.release(),
    },
    {
      createTensor: (type, data, dims) => new ort.Tensor(type, data, dims),
    },
    tokenizer,
    symspell,
  );
}

scope.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg.id !== "number") return;

  enqueue(async (): Promise<WorkerResponse> => {
    switch (msg.type) {
      case "INIT":
        await initEngine(msg);
        return { id: msg.id, success: true };

      case "LINT": {
        if (!engine) {
          return {
            id: msg.id,
            success: false,
            code: "NEEDS_INIT",
            error: "Neural proofreading worker is not initialized.",
          };
        }
        const issues = await engine.check(msg.text, {
          densityGuard: msg.densityGuard,
          isIgnoredHash: (hash) => !!hash && ignoredHashes.has(hash),
        });
        return { id: msg.id, success: true, issues };
      }

      case "SYNC_STATE": {
        if (msg.hash) ignoredHashes.add(msg.hash);
        if (msg.word && engine) engine.addWord(msg.word);
        return { id: msg.id, success: true };
      }
    }
  })
    .then((reply) => scope.postMessage(reply))
    .catch((error: unknown) => {
      scope.postMessage({
        id: msg.id,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
});
