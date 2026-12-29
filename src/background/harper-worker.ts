/**
 * Dedicated Web Worker hosting the single shared Harper LocalLinter instance.
 * Runs inside the MV3 offscreen document so:
 *  - linter.setup() (~0.9-1.0s) never freezes the service worker or page UI;
 *  - worker.terminate() immediately reclaims all ~146 MB WASM linear memory on idle.
 *
 * Uses LocalLinter directly (not harper.js's WorkerLinter, whose Serializer
 * double-loads WASM on the caller thread) and never touches chrome.* APIs.
 */

import { LocalLinter, Dialect, createBinaryModuleFromUrl } from "harper.js";
import { ensureProofreadRules, runHarperLint } from "../content/harper-lint";
import type { ProofreadIssue } from "../content/proofread-issues";

type WorkerRequest =
  | {
      id: number;
      type: "INIT";
      wasmUrl: string;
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

type WorkerResponse =
  | { id: number; success: true; issues?: ProofreadIssue[] }
  | { id: number; success: false; error: string; code?: "NEEDS_INIT" };

interface WorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<WorkerRequest>) => void,
  ): void;
  postMessage(message: WorkerResponse): void;
}

const workerScope = self as unknown as WorkerScope;

let linterInstance: LocalLinter | null = null;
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

async function initLinter(
  wasmUrl: string,
  words: string[],
  hashes: string[],
): Promise<void> {
  ignoredHashes.clear();
  for (const hash of hashes) {
    if (hash) ignoredHashes.add(hash);
  }
  if (linterInstance) {
    if (words.length > 0) {
      await linterInstance.importWords(words);
    }
    return;
  }

  let binary = createBinaryModuleFromUrl(wasmUrl);
  try {
    await binary.setup();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 200));
    binary = createBinaryModuleFromUrl(wasmUrl);
    await binary.setup();
  }

  const linter = new LocalLinter({ binary, dialect: Dialect.American });
  try {
    await linter.setup();
    await ensureProofreadRules(linter);
    if (words.length > 0) {
      await linter.importWords(words);
    }
    linterInstance = linter;
  } catch (error) {
    await linter.dispose().catch(() => {});
    throw error;
  }
}

workerScope.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg.id !== "number") return;

  enqueue(async (): Promise<WorkerResponse> => {
    switch (msg.type) {
      case "INIT": {
        await initLinter(msg.wasmUrl, msg.words, msg.ignoredHashes);
        return { id: msg.id, success: true };
      }
      case "LINT": {
        if (!linterInstance) {
          return {
            id: msg.id,
            success: false,
            code: "NEEDS_INIT",
            error: "Harper worker is not initialized.",
          };
        }
        const issues = await runHarperLint(linterInstance, msg.text, {
          densityGuard: msg.densityGuard,
          isIgnoredHash: (hash) => !!hash && ignoredHashes.has(hash),
          skipLoadState: true,
        });
        return { id: msg.id, success: true, issues };
      }
      case "SYNC_STATE": {
        if (msg.hash) {
          ignoredHashes.add(msg.hash);
        }
        if (msg.word && linterInstance) {
          try {
            await linterInstance.importWords([msg.word]);
          } catch (error) {
            const failed = linterInstance;
            linterInstance = null;
            await failed.dispose().catch(() => {});
            throw error;
          }
        }
        return { id: msg.id, success: true };
      }
    }
  })
    .then((response) => workerScope.postMessage(response))
    .catch((err: unknown) => {
      workerScope.postMessage({
        id: msg.id,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
});
