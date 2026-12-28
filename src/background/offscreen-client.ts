/**
 * Service-worker client for the single shared proofreading offscreen document.
 * Supports switching between `electra` (Markview Gen 2, cached on-demand) and
 * `harper` (bundled rule-based fallback). Intentionally imports ZERO bytes of
 * harper.js or onnxruntime-web so background.js stays tiny and avoids MV3's
 * forbidden dynamic import() in ServiceWorkerGlobalScope.
 */

import {
  addDictionaryWord,
  addIgnoredLintHash,
  getDictionaryWords,
  getIgnoredLintHashes,
  loadProofreadState,
} from "../content/proofread-dictionary";
import type { ProofreadIssue } from "../content/proofread-issues";

export type ProofreadEngineId = "harper" | "electra";

const OFFSCREEN_URL = "offscreen.html";
const OFFSCREEN_IDLE_GUARD_MS = 40_000;
const ENGINE_STORAGE_KEY = "proofreadEngine";
const PACK_REVISION_STORAGE_KEY = "neuralPackRevision";
const NEURAL_CACHE_NAME = "hone-neural-v1";
const NEURAL_MANIFEST_URL = "https://hone-neural.local/__hone_neural__/manifest.json";

interface OffscreenReply {
  success?: boolean;
  issues?: ProofreadIssue[];
  error?: string;
  code?: string;
  skipped?: boolean;
}

type LanguageVerdict = "english" | "non-english" | "unknown";

let queue: Promise<void> = Promise.resolve();
let creatingDoc: Promise<void> | null = null;
let offscreenWarm = false;
let warmEngine: ProofreadEngineId | null = null;
let activeWork = 0;
let lastActivityAt = 0;
let cachedEnginePref: ProofreadEngineId | null = null;
let storageListenerAttached = false;

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof chrome === "undefined" || !chrome.storage?.onChanged) return;
  storageListenerAttached = true;
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    const engineChanged = ENGINE_STORAGE_KEY in changes;
    const packChanged = PACK_REVISION_STORAGE_KEY in changes;
    if (!engineChanged && !packChanged) return;

    if (engineChanged) {
      const next = changes[ENGINE_STORAGE_KEY]?.newValue;
      cachedEnginePref = next === "electra" ? "electra" : "harper";
    }
    // Serialize reset behind active queue work so an in-flight lint check finishes cleanly
    // rather than having its worker terminated mid-request.
    void enqueue(async () => {
      offscreenWarm = false;
      warmEngine = null;
      if (await hasOffscreenDocument()) {
        await sendToOffscreen({ type: "OFFSCREEN_RESET_ENGINE" }).catch(() => {});
      }
    });
  });
}

async function isNeuralPackCached(): Promise<boolean> {
  if (typeof caches === "undefined") return false;
  try {
    const cache = await caches.open(NEURAL_CACHE_NAME);
    const manifest = await cache.match(NEURAL_MANIFEST_URL);
    return !!manifest;
  } catch {
    return false;
  }
}

async function resolveActiveEngine(): Promise<ProofreadEngineId> {
  ensureStorageListener();
  if (cachedEnginePref === null) {
    try {
      const res = await chrome.storage.local.get(ENGINE_STORAGE_KEY);
      cachedEnginePref = res[ENGINE_STORAGE_KEY] === "electra" ? "electra" : "harper";
    } catch {
      cachedEnginePref = "harper";
    }
  }
  if (cachedEnginePref === "electra" && (await isNeuralPackCached())) {
    return "electra";
  }
  return "harper";
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function hasOffscreenDocument(): Promise<boolean> {
  if (typeof chrome.runtime.getContexts === "function") {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType?.OFFSCREEN_DOCUMENT ?? ("OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType)],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  }
  const offscreen = chrome.offscreen as unknown as { hasDocument?: () => Promise<boolean> };
  if (typeof offscreen?.hasDocument === "function") {
    return offscreen.hasDocument();
  }
  return false;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) return;
  if (creatingDoc) return creatingDoc;

  creatingDoc = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: [chrome.offscreen.Reason?.WORKERS ?? ("WORKERS" as chrome.offscreen.Reason)],
        justification:
          "Run local proofreading (ELECTRA-Small or Harper) in a terminable Web Worker so setup never blocks the service worker and WASM memory is freed when idle.",
      });
      offscreenWarm = false;
      warmEngine = null;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/single offscreen/i.test(msg)) throw error;
    }
  })().finally(() => {
    creatingDoc = null;
  });

  await creatingDoc;
}

async function closeOffscreenDocument(): Promise<void> {
  offscreenWarm = false;
  warmEngine = null;
  if (!(await hasOffscreenDocument())) return;
  await chrome.offscreen.closeDocument().catch(() => {});
}

function sendToOffscreen(message: Record<string, unknown>): Promise<OffscreenReply> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ target: "offscreen", ...message }, (response: OffscreenReply) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message || "Offscreen grammar worker unavailable."));
        return;
      }
      resolve(response ?? { success: false, error: "Empty response from offscreen grammar worker." });
    });
  });
}

function isMissingReceiverError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /receiving end does not exist|could not establish connection/i.test(msg);
}

async function detectTextLanguage(text: string): Promise<LanguageVerdict> {
  if (!text || text.trim().length < 5) return "english";

  return new Promise((resolve, reject) => {
    chrome.i18n.detectLanguage(text, (result) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message || "Language detection failed."));
        return;
      }
      if (!result || !result.isReliable) {
        resolve("unknown");
        return;
      }
      resolve(result.languages[0]?.language === "en" ? "english" : "non-english");
    });
  });
}

async function sendInitLint(
  engine: ProofreadEngineId,
  text: string,
  densityGuard: boolean,
): Promise<OffscreenReply> {
  await loadProofreadState();
  return sendToOffscreen({
    type: "OFFSCREEN_LINT",
    engine,
    text,
    densityGuard,
    words: getDictionaryWords(),
    ignoredHashes: getIgnoredLintHashes(),
  });
}

async function runEngineWarmup(engine: ProofreadEngineId): Promise<void> {
  await loadProofreadState();
  await ensureOffscreenDocument();
  const reply = await sendToOffscreen({
    type: "OFFSCREEN_WARMUP",
    engine,
    words: getDictionaryWords(),
    ignoredHashes: getIgnoredLintHashes(),
  });
  if (reply.success !== true) {
    throw new Error(reply.error || "Offscreen linter warmup failed.");
  }
  offscreenWarm = true;
  warmEngine = engine;
}

async function runEngineLint(
  engine: ProofreadEngineId,
  text: string,
  densityGuard: boolean,
): Promise<ProofreadIssue[]> {
  await ensureOffscreenDocument();

  const needInit = !offscreenWarm || warmEngine !== engine;
  let reply: OffscreenReply;
  try {
    reply = needInit
      ? await sendInitLint(engine, text, densityGuard)
      : await sendToOffscreen({ type: "OFFSCREEN_LINT", engine, text, densityGuard });
  } catch (err) {
    if (!isMissingReceiverError(err)) throw err;
    offscreenWarm = false;
    warmEngine = null;
    await ensureOffscreenDocument();
    reply = await sendInitLint(engine, text, densityGuard);
  }

  if (reply.code === "NEEDS_INIT") {
    offscreenWarm = false;
    warmEngine = null;
    reply = await sendInitLint(engine, text, densityGuard);
  }

  if (reply.success !== true || !Array.isArray(reply.issues)) {
    throw new Error(reply.error || "Offscreen proofreading failed.");
  }
  offscreenWarm = true;
  warmEngine = engine;
  return reply.issues;
}

export async function warmupLinter(): Promise<void> {
  return enqueue(async () => {
    activeWork++;
    lastActivityAt = Date.now();
    try {
      const engine = await resolveActiveEngine();
      try {
        await runEngineWarmup(engine);
      } catch (err) {
        if (engine !== "electra") throw err;
        offscreenWarm = false;
        warmEngine = null;
        console.warn("Neural warmup failed; falling back to Harper:", err);
        await runEngineWarmup("harper");
      }
    } finally {
      lastActivityAt = Date.now();
      activeWork--;
    }
  });
}

export async function lintForIssues(text: string): Promise<ProofreadIssue[]> {
  return enqueue(async () => {
    if (!text || !text.trim()) return [];
    const verdict = await detectTextLanguage(text);
    // Non-English typing never wakes the offscreen doc or loads WASM/ONNX.
    if (verdict === "non-english") return [];

    activeWork++;
    lastActivityAt = Date.now();
    try {
      const engine = await resolveActiveEngine();
      const densityGuard = verdict === "unknown";
      try {
        return await runEngineLint(engine, text, densityGuard);
      } catch (err) {
        if (engine !== "electra") throw err;
        offscreenWarm = false;
        warmEngine = null;
        console.warn("Neural proofreading failed; falling back to Harper:", err);
        return await runEngineLint("harper", text, densityGuard);
      }
    } finally {
      lastActivityAt = Date.now();
      activeWork--;
    }
  });
}

/** Persist state as the sole writer; only notify the offscreen worker if it is
 *  already alive, avoiding a worker spin-up just to store a word/hash. */
export async function syncProofreadState(added: {
  word?: string;
  hash?: string;
}): Promise<void> {
  return enqueue(async () => {
    let wordToImport: string | undefined;
    if (added.word) {
      const isNewWord = await addDictionaryWord(added.word);
      if (isNewWord) wordToImport = added.word.trim();
    }
    if (added.hash) {
      await addIgnoredLintHash(added.hash);
    }

    if (!wordToImport && !added.hash) return;
    if (!(await hasOffscreenDocument())) return;

    activeWork++;
    lastActivityAt = Date.now();
    try {
      const reply = await sendToOffscreen({
        type: "OFFSCREEN_SYNC_STATE",
        word: wordToImport,
        hash: added.hash,
      });
      if (reply.success !== true) {
        await closeOffscreenDocument();
        throw new Error(reply.error || "Failed to update live proofreading state.");
      }
    } catch (error) {
      if (isMissingReceiverError(error)) {
        offscreenWarm = false;
        warmEngine = null;
        return;
      }
      await closeOffscreenDocument();
      throw error;
    } finally {
      lastActivityAt = Date.now();
      activeWork--;
    }
  });
}

/** Close the idle offscreen document inside the serialized queue so a lint
 *  arriving at the exact timeout boundary cannot race with closeDocument(). */
export async function handleOffscreenIdleClose(): Promise<void> {
  return enqueue(async () => {
    if (activeWork > 0) return;
    if (lastActivityAt > 0 && Date.now() - lastActivityAt < OFFSCREEN_IDLE_GUARD_MS) {
      return;
    }
    await closeOffscreenDocument();
  });
}
