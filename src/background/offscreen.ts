/**
 * MV3 Offscreen Document coordinator: owns at most one terminable dedicated
 * Web Worker across all tabs — either `harper-worker.ts` or `neural-worker.ts`
 * (ELECTRA-Small INT8 + CompactSymSpell). Switching engines terminates the old
 * worker first so two engines are never resident simultaneously.
 *
 * Terminates the worker after 45s of idle time to reclaim all WASM/ONNX RAM,
 * then asks the service worker to close this document.
 */

import type { ProofreadIssue } from "../content/proofread-issues";
import { loadNeuralPackBuffers } from "./neural/model-store";

export type ProofreadEngineId = "harper" | "electra";

const IDLE_TIMEOUT_MS = 45_000;

interface WorkerReply {
  id: number;
  success: boolean;
  issues?: ProofreadIssue[];
  error?: string;
  code?: "NEEDS_INIT";
}

interface PendingCall {
  resolve: (value: WorkerReply) => void;
  reject: (reason: Error) => void;
}

type OffscreenMessage =
  | {
      target: "offscreen";
      type: "OFFSCREEN_WARMUP";
      engine?: ProofreadEngineId;
      words: string[];
      ignoredHashes: string[];
    }
  | {
      target: "offscreen";
      type: "OFFSCREEN_LINT";
      engine?: ProofreadEngineId;
      text: string;
      densityGuard: boolean;
      words?: string[];
      ignoredHashes?: string[];
    }
  | {
      target: "offscreen";
      type: "OFFSCREEN_SYNC_STATE";
      word?: string;
      hash?: string;
    }
  | {
      target: "offscreen";
      type: "OFFSCREEN_RESET_ENGINE";
    };

let worker: Worker | null = null;
let workerEngine: ProofreadEngineId | null = null;
let workerInitialized = false;
let nextRequestId = 1;
const pending = new Map<number, PendingCall>();
let inFlight = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function cancelIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function rejectAllPending(reason: string): void {
  const err = new Error(reason);
  for (const call of pending.values()) {
    call.reject(err);
  }
  pending.clear();
}

function terminateWorker(): void {
  cancelIdleTimer();
  const current = worker;
  worker = null;
  workerEngine = null;
  workerInitialized = false;
  if (current) {
    current.terminate();
  }
  rejectAllPending("Proofreading worker terminated.");
}

function scheduleIdleTeardown(): void {
  cancelIdleTimer();
  if (inFlight > 0 || !worker) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (inFlight > 0) return;
    // Free WASM/ONNX memory synchronously before requesting document close.
    terminateWorker();
    chrome.runtime.sendMessage({ type: "OFFSCREEN_IDLE_CLOSE" }).catch(() => {});
  }, IDLE_TIMEOUT_MS);
}

function ensureWorker(engine: ProofreadEngineId): Worker {
  if (worker && workerEngine === engine) return worker;
  if (worker) terminateWorker();

  const created =
    engine === "electra"
      ? new Worker(new URL("./neural-worker.ts", import.meta.url), { type: "module" })
      : new Worker(new URL("./harper-worker.ts", import.meta.url), { type: "module" });

  created.addEventListener("message", (event: MessageEvent<WorkerReply>) => {
    const reply = event.data;
    if (!reply || typeof reply.id !== "number") return;
    const call = pending.get(reply.id);
    if (!call) return;
    pending.delete(reply.id);
    call.resolve(reply);
  });
  created.addEventListener("error", (event) => {
    if (worker === created) {
      const msg = event.message || "Proofreading worker crashed.";
      terminateWorker();
      console.error(msg);
    }
  });
  created.addEventListener("messageerror", () => {
    if (worker === created) {
      terminateWorker();
    }
  });
  worker = created;
  workerEngine = engine;
  workerInitialized = false;
  return created;
}

function callWorker(
  engine: ProofreadEngineId,
  payload: Record<string, unknown>,
  transfer?: Transferable[],
): Promise<WorkerReply> {
  const instance = ensureWorker(engine);
  const id = nextRequestId++;
  return new Promise<WorkerReply>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      if (transfer && transfer.length > 0) {
        instance.postMessage({ ...payload, id }, transfer);
      } else {
        instance.postMessage({ ...payload, id });
      }
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function initWorker(
  engine: ProofreadEngineId,
  words: string[],
  ignoredHashes: string[],
): Promise<WorkerReply> {
  try {
    let reply: WorkerReply;
    if (engine === "electra") {
      const { modelBytes, vocabText, symspellBytes } = await loadNeuralPackBuffers();
      reply = await callWorker(
        "electra",
        {
          type: "INIT",
          ortBaseUrl: chrome.runtime.getURL(""),
          modelBytes,
          vocabText,
          symspellBytes,
          words,
          ignoredHashes,
        },
        [modelBytes, symspellBytes],
      );
    } else {
      const wasmUrl = chrome.runtime.getURL("harper_wasm_bg.wasm");
      reply = await callWorker("harper", { type: "INIT", wasmUrl, words, ignoredHashes });
    }

    if (reply.success) {
      workerInitialized = true;
    } else {
      terminateWorker();
    }
    return reply;
  } catch (err) {
    terminateWorker();
    return {
      id: 0,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function handleMessage(msg: OffscreenMessage): Promise<WorkerReply & { skipped?: boolean }> {
  cancelIdleTimer();
  inFlight++;
  try {
    if (msg.type === "OFFSCREEN_RESET_ENGINE") {
      terminateWorker();
      return { id: 0, success: true };
    }

    if (msg.type === "OFFSCREEN_WARMUP") {
      const targetEngine: ProofreadEngineId = msg.engine === "electra" ? "electra" : "harper";
      if (worker && workerEngine === targetEngine && workerInitialized) {
        return { id: 0, success: true };
      }
      return await initWorker(targetEngine, msg.words, msg.ignoredHashes);
    }

    if (msg.type === "OFFSCREEN_SYNC_STATE") {
      // Never spin up a worker solely to record a word or hash; storage holds
      // the authoritative state for the next INIT.
      if (!worker || !workerEngine || !workerInitialized) {
        return { id: 0, success: true, skipped: true };
      }
      const reply = await callWorker(workerEngine, {
        type: "SYNC_STATE",
        word: msg.word,
        hash: msg.hash,
      });
      if (!reply.success) {
        terminateWorker();
      }
      return reply;
    }

    if (msg.type === "OFFSCREEN_LINT") {
      const targetEngine: ProofreadEngineId = msg.engine === "electra" ? "electra" : "harper";
      if (!worker || workerEngine !== targetEngine || !workerInitialized) {
        if (!Array.isArray(msg.words) || !Array.isArray(msg.ignoredHashes)) {
          return {
            id: 0,
            success: false,
            code: "NEEDS_INIT",
            error: "Proofreading worker needs initialization.",
          };
        }
        const initReply = await initWorker(targetEngine, msg.words, msg.ignoredHashes);
        if (!initReply.success) return initReply;
      }
      const reply = await callWorker(targetEngine, {
        type: "LINT",
        text: msg.text,
        densityGuard: msg.densityGuard,
      });
      if (reply.code === "NEEDS_INIT") {
        workerInitialized = false;
      }
      return reply;
    }

    return { id: 0, success: false, error: "Unknown offscreen message." };
  } finally {
    inFlight--;
    scheduleIdleTeardown();
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Reject content scripts (which share sender.id and set sender.tab) so all
  // callers go through the service worker's validation, language gate, and queue.
  if (
    sender.id !== chrome.runtime.id ||
    sender.tab !== undefined ||
    (typeof sender.url === "string" && !sender.url.startsWith(chrome.runtime.getURL("")))
  ) {
    return false;
  }
  const msg = message as Partial<OffscreenMessage> | null;
  if (!msg || msg.target !== "offscreen") return false;

  handleMessage(msg as OffscreenMessage)
    .then((reply) => sendResponse(reply))
    .catch((err: unknown) => {
      sendResponse({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return true;
});
