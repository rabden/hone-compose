import { ALL_PROVIDER_IDS, ALL_STORAGE_KEYS, getProviderLabel, isProviderConfigured } from '../providers';
import type { ProviderId } from '../providers';
import { ActionRegistry } from '../content/actions';
import type { PromptPayload } from '../content/actions';
import {
  lintForIssues,
  warmupLinter,
  syncProofreadState,
  handleOffscreenIdleClose,
} from './offscreen-client';

import { addHistoryEntry, saveActionConfig } from '../content/storage';
import type { CustomAction } from '../content/storage';
import { getAnthropicMaxTokens } from './provider-limits';

interface HistoryItem {
  id: string;
  timestamp: number;
  url: string;
  action: string;
  originalText: string;
  rewrittenText: string;
  provider: string;
  model: string;
}

function cleanAiResponse(text: string): string {
  if (!text) return "";
  return text
    .replace(/<\/?(assistant|assitant|system|user|thought)>/gi, "")
    .trim();
}

async function saveToHistory(item: Omit<HistoryItem, 'id' | 'timestamp'>) {
  try {
    await addHistoryEntry({
      ...item,
      rewrittenText: cleanAiResponse(item.rewrittenText),
    });
    chrome.runtime.sendMessage({ type: 'HISTORY_UPDATED' }).catch(() => {});
  } catch (err) {
    console.error('Failed to save history:', err);
  }
}

// Prompt building via ActionRegistry
let _registry: ActionRegistry | null = null;

async function getRegistry(): Promise<ActionRegistry> {
  if (!_registry) {
    _registry = new ActionRegistry();
    await _registry.loadActions();
  }
  return _registry;
}

function buildSystemPrompt(payload: PromptPayload): { system?: string; user: string } {
  if (payload.system) {
    return {
      system: payload.system,
      user: payload.user,
    };
  }
  return { user: payload.user };
}

let activeAIAbort: AbortController | null = null;

function createTimeoutSignal(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (external?.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }

  const abort = () => controller.abort();
  const timeoutId = setTimeout(abort, timeoutMs);
  external?.addEventListener('abort', abort, { once: true });

  const cleanup = () => {
    clearTimeout(timeoutId);
    external?.removeEventListener('abort', abort);
  };
  controller.signal.addEventListener('abort', cleanup, { once: true });
  return { signal: controller.signal, cleanup };
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = 12000,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);
  try {
    return await fetch(url, { ...options, signal });
  } catch (err) {
    cleanup();
    throw err;
  }
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

async function readJsonOrThrow(res: Response, providerLabel: string): Promise<Record<string, unknown>> {
  const raw = await res.text();
  let data: Record<string, unknown> | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const errField = data?.error;
    const nestedMsg =
      errField && typeof errField === 'object'
        ? (errField as Record<string, unknown>).message
        : typeof errField === 'string'
          ? errField
          : undefined;
    const msg =
      (typeof nestedMsg === 'string' && nestedMsg) ||
      (typeof data?.message === 'string' && data.message) ||
      (raw && raw.slice(0, 200)) ||
      res.statusText ||
      `HTTP ${res.status}`;
    throw new Error(`${providerLabel} API error (${res.status}): ${msg}`);
  }
  return data ?? {};
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return '';
        const p = part as Record<string, unknown>;
        return p.type === 'text' && typeof p.text === 'string' ? p.text : '';
      })
      .join('');
  }
  return '';
}

async function postChatCompletion(
  url: string,
  apiKey: string,
  modelId: string,
  prompt: string,
  system: string | undefined,
  label: string,
  signal: AbortSignal,
): Promise<{ text: string; model: string }> {
  const messages: Array<{ role: string; content: string }> = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: modelId, messages, temperature: 0.7 }),
    signal,
  });
  const data = await readJsonOrThrow(res, label);
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const message = first?.message as Record<string, unknown> | undefined;
  const text = extractTextContent(message?.content).trim();
  if (!text) throw new Error(`Empty response received from ${label}.`);
  return { text, model: modelId };
}

async function runProviderModel(
  providerId: string,
  settings: Record<string, string | undefined>,
  prompt: string,
  system: string | undefined,
  signal?: AbortSignal,
): Promise<{ text: string; model: string }> {
  const { signal: abortSignal, cleanup } = createTimeoutSignal(20000, signal);

  try {
    switch (providerId) {
      case 'openai_compatible': {
        const apiKey = settings.openaiCompatibleKey;
        const modelId = settings.openaiCompatibleModel || 'gpt-5-mini';
        const baseURL = stripTrailingSlashes(settings.openaiCompatibleBaseUrl || 'https://api.openai.com/v1');
        if (!apiKey) throw new Error('OpenAI Compatible API Key is missing.');
        return await postChatCompletion(
          `${baseURL}/chat/completions`, apiKey, modelId, prompt, system, 'OpenAI Compatible', abortSignal,
        );
      }
      case 'anthropic_shape': {
        const apiKey = settings.anthropicShapeKey;
        const modelId = settings.anthropicShapeModel || 'claude-sonnet-4-6';
        if (!apiKey) throw new Error('Anthropic Shape API Key is missing.');
        let baseURL = stripTrailingSlashes(settings.anthropicShapeBaseUrl || 'https://api.anthropic.com/v1');
        if (baseURL === 'https://api.anthropic.com') baseURL = 'https://api.anthropic.com/v1';
        const body: Record<string, unknown> = {
          model: modelId,
          max_tokens: getAnthropicMaxTokens(modelId),
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.7,
        };
        if (system) body.system = system;
        const res = await fetch(`${baseURL}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: abortSignal,
        });
        const data = await readJsonOrThrow(res, 'Anthropic Shape');
        const text = extractTextContent(data.content).trim();
        if (!text) throw new Error('Empty response received from Anthropic Shape.');
        return { text, model: modelId };
      }
      case 'google_ai_studio': {
        const apiKey = settings.googleAiStudioKey;
        const modelId = settings.googleAiStudioModel || 'gemma-4-26b-a4b-it';
        if (!apiKey) throw new Error('Google AI Studio API Key is missing.');
        const modelPath = modelId.includes('/') ? modelId : `models/${modelId}`;
        // Gemma endpoints reject systemInstruction; mirror @ai-sdk/google by folding system into the user prompt.
        const isGemma = modelPath.toLowerCase().startsWith('models/gemma-');
        const userText = isGemma && system ? `${system}\n\n${prompt}` : prompt;
        const body: Record<string, unknown> = {
          contents: [{ role: 'user', parts: [{ text: userText }] }],
          generationConfig: {
            temperature: 0.7,
            thinkingConfig: { thinkingLevel: 'minimal' },
          },
        };
        if (!isGemma && system) {
          body.systemInstruction = { parts: [{ text: system }] };
        }
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/${modelPath}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify(body),
            signal: abortSignal,
          },
        );
        const data = await readJsonOrThrow(res, 'Google AI Studio');
        const candidates = Array.isArray(data.candidates) ? data.candidates : [];
        const first = candidates[0] as Record<string, unknown> | undefined;
        const content = first?.content as Record<string, unknown> | undefined;
        const parts = Array.isArray(content?.parts) ? content.parts : [];
        const text = parts
          .map((part) => {
            if (!part || typeof part !== 'object') return '';
            const p = part as Record<string, unknown>;
            if (p.thought === true) return '';
            return typeof p.text === 'string' ? p.text : '';
          })
          .join('')
          .trim();
        if (!text) throw new Error('Empty response received from Google AI Studio.');
        return { text, model: modelId };
      }
      case 'groq': {
        const apiKey = settings.groqKey;
        const modelId = settings.groqModel || 'groq/compound-mini';
        if (!apiKey) throw new Error('Groq API Key is missing.');
        return await postChatCompletion(
          'https://api.groq.com/openai/v1/chat/completions', apiKey, modelId, prompt, system, 'Groq', abortSignal,
        );
      }
      case 'deepseek': {
        const apiKey = settings.deepseekKey;
        const modelId = settings.deepseekModel || 'deepseek-chat';
        if (!apiKey) throw new Error('DeepSeek API Key is missing.');
        return await postChatCompletion(
          'https://api.deepseek.com/chat/completions', apiKey, modelId, prompt, system, 'DeepSeek', abortSignal,
        );
      }
      case 'openrouter': {
        const apiKey = settings.openrouterKey;
        const modelId = settings.openrouterModel || 'anthropic/claude-sonnet-4-6';
        if (!apiKey) throw new Error('OpenRouter API Key is missing.');
        return await postChatCompletion(
          'https://openrouter.ai/api/v1/chat/completions', apiKey, modelId, prompt, system, 'OpenRouter', abortSignal,
        );
      }
      default:
        throw new Error(`Unknown provider: ${providerId}`);
    }
  } finally {
    cleanup();
  }
}

// Helper to make API calls
async function callAIProvider(
  actionId: string,
  text: string,
  url: string,
  signal?: AbortSignal,
  extraParams?: Record<string, string>,
): Promise<{ text: string; fallbackUsed?: string }> {
  const result = await callAIProviderRaw(actionId, text, url, signal, extraParams);
  return {
    text: cleanAiResponse(result.text),
    fallbackUsed: result.fallbackUsed,
  };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ── Message sender verification ──
// Only our own extension contexts (content script, popup, options page) may
// talk to the service worker. Web pages cannot pass this check — the manifest
// declares no `externally_connectable`, so other origins have no way in.
function isTrustedSender(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id;
}

// Marketplace and other privileged operations must originate from one of our
// own extension pages (chrome-extension://<id>/…), never from a content
// script running inside a website.
function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  return (
    isTrustedSender(sender) &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(chrome.runtime.getURL(''))
  );
}

function respondUnauthorized(sendResponse: (response?: unknown) => void): boolean {
  sendResponse({ success: false, error: 'Unauthorized message sender.' });
  return false;
}

async function callAIProviderRaw(
  actionId: string,
  text: string,
  url: string,
  signal?: AbortSignal,
  extraParams?: Record<string, string>,
): Promise<{ text: string; provider: string; model: string; fallbackUsed?: string }> {
  const rawSettings = await chrome.storage.local.get([
    'activeProvider',
    'enableProviderFallback',
    ...ALL_STORAGE_KEYS,
  ]);
  const settings = rawSettings as Record<string, string | undefined>;
  // Boolean flag, read separately so the provider settings stay string-typed
  const providerFallbackEnabled =
    (rawSettings as Record<string, unknown>).enableProviderFallback !== false;
  const registry = await getRegistry();

  const primaryProvider = (settings.activeProvider as ProviderId) || 'openrouter';
  const { system, user: rawPrompt } = buildSystemPrompt(registry.buildPrompt(actionId, text));

  let prompt = rawPrompt;
  if (extraParams) {
    for (const [key, val] of Object.entries(extraParams)) {
      prompt = prompt.replaceAll(`{{${key}}}`, val);
    }
  }

  // 1. Try the primary provider
  try {
    const res = await runProviderModel(primaryProvider, settings, prompt, system, signal);
    await saveToHistory({ originalText: text, rewrittenText: res.text, action: actionId, url, provider: primaryProvider, model: res.model });
    return { text: res.text, provider: primaryProvider, model: res.model };
  } catch (primaryErr: unknown) {
    if (signal?.aborted) throw primaryErr;
    console.warn(`Primary provider ${primaryProvider} failed:`, errMsg(primaryErr));

    // User opt-out: keep all text strictly with the active provider
    if (!providerFallbackEnabled) throw primaryErr;

    const altProviders = ALL_PROVIDER_IDS
      .filter(p => p !== primaryProvider)
      .filter(p => isProviderConfigured(p, settings));

    if (altProviders.length === 0) throw primaryErr;

    console.log(`Smart Fallback: Trying alternative configured providers in order:`, altProviders);

    let lastError: unknown = primaryErr;
    for (const altProvider of altProviders) {
      try {
        console.log(`Smart Fallback: Attempting alternate provider: ${altProvider}`);
        const res = await runProviderModel(altProvider, settings, prompt, system, signal);
        console.log(`Smart Fallback: Successfully fell back to: ${getProviderLabel(altProvider)}`);
        await saveToHistory({ originalText: text, rewrittenText: res.text, action: actionId, url, provider: altProvider, model: res.model });
        return { text: res.text, provider: altProvider, model: res.model, fallbackUsed: altProvider };
      } catch (altErr: unknown) {
        if (signal?.aborted) throw altErr;
        console.warn(`Fallback provider ${altProvider} failed:`, errMsg(altErr));
        lastError = altErr;
      }
    }

    throw new Error(`Primary provider (${primaryProvider}) failed: ${errMsg(primaryErr)}. All alternatives also failed. Last error: ${errMsg(lastError)}`, { cause: primaryErr });
  }
}

// ── Marketplace constants ──
const REGISTRY_URL = 'https://raw.githubusercontent.com/rabden/Hone-Actions-Registry/main/registry.json';
const REGISTRY_BASE_URL = 'https://raw.githubusercontent.com/rabden/Hone-Actions-Registry/main/';
const REGISTRY_CACHE_KEY = 'marketplaceRegistryCache';
const REGISTRY_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const VALID_ACTION_PATH_RE = /^actions\/[a-z0-9-]+\.json$/;

interface RegistryAction {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  version: string;
  author: string;
  tags: string[];
  path: string;
}

interface Registry {
  schemaVersion: number;
  actions: RegistryAction[];
}

interface RegistryCache {
  registry: Registry;
  fetchedAt: number;
}

// ── Marketplace handlers ──
async function handleFetchRegistry(forceRefresh: boolean): Promise<{ success: boolean; registry?: Registry; error?: string }> {
  try {
    // Check cache first
    if (!forceRefresh) {
      const stored = await chrome.storage.local.get(REGISTRY_CACHE_KEY);
      const cached = stored[REGISTRY_CACHE_KEY] as RegistryCache | undefined;
      if (cached && Date.now() - cached.fetchedAt < REGISTRY_CACHE_TTL_MS) {
        return { success: true, registry: cached.registry };
      }
    }

    const res = await fetchWithTimeout(REGISTRY_URL, { method: 'GET' }, 12000);
    if (!res.ok) {
      throw new Error(`Registry fetch failed: ${res.statusText}`);
    }
    const registry = await res.json() as Registry;
    if (!registry || typeof registry.schemaVersion !== 'number' || !Array.isArray(registry.actions)) {
      throw new Error('Invalid registry format');
    }

    const cache: RegistryCache = { registry, fetchedAt: Date.now() };
    await chrome.storage.local.set({ [REGISTRY_CACHE_KEY]: cache });

    return { success: true, registry };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function handleInstallAction(sourceId: string, path: string): Promise<{ success: boolean; error?: string }> {
  try {
    // Validate path strictly before fetching
    if (!VALID_ACTION_PATH_RE.test(path)) {
      return { success: false, error: 'Invalid action path format.' };
    }

    const url = REGISTRY_BASE_URL + path;
    const res = await fetchWithTimeout(url, { method: 'GET' }, 12000);
    if (!res.ok) {
      throw new Error(`Action fetch failed: ${res.statusText}`);
    }

    const raw = await res.json() as Record<string, unknown>;

    // Strict field validation — never blind-spread fetched JSON
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const promptTemplate = typeof raw.promptTemplate === 'string' ? raw.promptTemplate : '';
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const icon = typeof raw.icon === 'string' ? raw.icon.trim() : 'Sparkles';
    const color = typeof raw.color === 'string' ? raw.color.trim() : '#8B5CF6';
    const systemPrompt = typeof raw.systemPrompt === 'string' ? raw.systemPrompt : undefined;
    const version = typeof raw.version === 'string' ? raw.version.trim() : '1.0.0';
    const author = typeof raw.author === 'string' ? raw.author.trim() : '';
    const tags = Array.isArray(raw.tags) ? (raw.tags as unknown[]).filter((t): t is string => typeof t === 'string') : [];

    // Validation rules
    if (!name || name.length > 80) {
      return { success: false, error: 'Action name is missing or too long (max 80 chars).' };
    }
    if (!promptTemplate) {
      return { success: false, error: 'Action is missing a prompt template.' };
    }
    if (!promptTemplate.includes('{{input}}')) {
      return { success: false, error: 'Prompt template must contain {{input}} placeholder.' };
    }
    if (promptTemplate.length > 4000) {
      return { success: false, error: 'Prompt template exceeds 4000 characters.' };
    }

    // Construct the action with only whitelisted fields
    const action: CustomAction = {
      id: sourceId,
      name,
      description: description || undefined,
      icon,
      color,
      promptTemplate,
      systemPrompt,
      // Store with category 'custom' so the floating action menu renders it:
      // app.tsx and floating-action-menu.tsx group strictly by
      // primary/custom/tone/length. Marketplace identity is tracked via type/sourceId.
      category: 'custom',
      type: 'marketplace',
      sourceId,
      version,
      author: author || undefined,
      tags: tags.length > 0 ? tags : undefined,
      installedAt: Date.now(),
      enabled: true,
      replaceMode: 'replace',
      createdAt: Date.now(),
    };

    await saveActionConfig(action);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Trigger onboarding tab on extension install; migrate old storage keys on update
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') });
  }

  // ponytail: one-shot migration — old provider keys → new schema. Runs on every install/update.
  const MIGRATION_KEY = 'providersMigratedV2';
  const { [MIGRATION_KEY]: already } = await chrome.storage.local.get(MIGRATION_KEY);
  if (already) return;

  const old = await chrome.storage.local.get([
    'activeProvider', 'openaiKey', 'openaiModel', 'openaiEndpoint',
    'anthropicKey', 'anthropicModel',
    'openrouterKey', 'openrouterModel',
    'openrouterPaidKey', 'openrouterPaidModel',
    'geminiKey', 'geminiModel',
  ]) as Record<string, string | undefined>;

  const updates: Record<string, string> = {};
  const toDelete: string[] = [];

  // Provider ID migration
  if (typeof old.activeProvider === 'string') {
    const idMap: Record<string, string> = {
      openai: 'openai_compatible',
      anthropic: 'anthropic_shape',
      openrouter_paid: 'openrouter',
      gemini: 'openrouter', // orphaned legacy provider → fallback to openrouter
    };
    updates.activeProvider = idMap[old.activeProvider] || old.activeProvider;
  }

  // openai → openai_compatible
  if (old.openaiKey) { updates.openaiCompatibleKey = old.openaiKey; toDelete.push('openaiKey'); }
  if (old.openaiModel) { updates.openaiCompatibleModel = old.openaiModel; toDelete.push('openaiModel'); }
  if (old.openaiEndpoint) { updates.openaiCompatibleBaseUrl = old.openaiEndpoint; toDelete.push('openaiEndpoint'); }

  // anthropic → anthropic_shape
  if (old.anthropicKey) { updates.anthropicShapeKey = old.anthropicKey; toDelete.push('anthropicKey'); }
  if (old.anthropicModel) { updates.anthropicShapeModel = old.anthropicModel; toDelete.push('anthropicModel'); }

  // openrouter_paid → openrouter (overwrite old free-tier keys)
  if (old.openrouterPaidKey) { updates.openrouterKey = old.openrouterPaidKey; toDelete.push('openrouterPaidKey'); }
  if (old.openrouterPaidModel) { updates.openrouterModel = old.openrouterPaidModel; toDelete.push('openrouterPaidModel'); }

  // Delete legacy gemini keys
  if (old.geminiKey) toDelete.push('geminiKey');
  if (old.geminiModel) toDelete.push('geminiModel');

  if (Object.keys(updates).length > 0 || toDelete.length > 0) {
    updates[MIGRATION_KEY] = '1';
    await chrome.storage.local.set(updates);
    if (toDelete.length > 0) await chrome.storage.local.remove(toDelete);
    console.log('Provider storage migrated:', { updates: Object.keys(updates), deleted: toDelete });
  } else {
    await chrome.storage.local.set({ [MIGRATION_KEY]: '1' });
  }
});

// Listen for keyboard shortcuts from Chrome manifest.json commands
// These are more reliable than content script keyboard listeners
// Works even when websites intercept keys (Gmail, Notion, etc.)
chrome.commands.onCommand.addListener((command: string) => {
  // Map manifest commands to content script actions
  const actionMap: Record<string, string> = {
    'toggle-menu': 'toggle_menu',
    'improve-writing': 'improve',
    'fix-spelling': 'fix_spelling',
    'paraphrase': 'paraphrase',
  };

  const action = actionMap[command];
  if (!action) return;

  // Send command to active tab's content script
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]?.id) {
      chrome.tabs.sendMessage(tabs[0].id, {
        type: 'COMMAND_TRIGGERED',
        action,
      }).catch((err) => {
        // Content script might not be loaded on this tab
        console.debug(`Command '${command}' sent to tab ${tabs[0].id}, but no response:`, err.message);
      });
    }
  });
});

// Listen for messages from content scripts
chrome.runtime.onMessage.addListener((message: Record<string, unknown>, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
  // Gate all handling: only accept messages from our own extension.
  if (!isTrustedSender(sender)) return false;
  // Never intercept messages directed to the offscreen document.
  if (message.target === 'offscreen') return false;

  if (message.type === 'OFFSCREEN_IDLE_CLOSE') {
    if (!isExtensionPageSender(sender)) return respondUnauthorized(sendResponse);
    handleOffscreenIdleClose().then(() => sendResponse({ success: true }));
    return true;
  }

  if (message.type === 'ABORT_PROCESS_TEXT') {
    activeAIAbort?.abort();
    activeAIAbort = null;
    sendResponse({ success: true });
    return false;
  }

  if (message.type === 'MARKETPLACE_FETCH_REGISTRY') {
    if (!isExtensionPageSender(sender)) return respondUnauthorized(sendResponse);
    const forceRefresh = message.forceRefresh === true;
    handleFetchRegistry(forceRefresh).then(sendResponse);
    return true;
  }

  if (message.type === 'MARKETPLACE_INSTALL_ACTION') {
    if (!isExtensionPageSender(sender)) return respondUnauthorized(sendResponse);
    const sourceId = message.sourceId as string;
    const path = message.path as string;
    if (!sourceId || !path) {
      sendResponse({ success: false, error: 'Missing sourceId or path.' });
      return false;
    }
    handleInstallAction(sourceId, path).then(sendResponse);
    return true;
  }

  if (message.type === 'PROCESS_TEXT') {
    const { action, text, requestId, extraParams } = message;
    const url = sender.tab?.url || 'unknown webpage';

    activeAIAbort?.abort();
    const controller = new AbortController();
    activeAIAbort = controller;

    callAIProvider(action as string, text as string, url, controller.signal, extraParams as Record<string, string>)
      .then((res) => {
        sendResponse({ success: true, text: res.text, fallbackUsed: res.fallbackUsed, requestId });
      })
      .catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        const aborted =
          err.name === 'AbortError' || controller.signal.aborted;
        if (!aborted) {
          console.error('AI processing error:', err);
        }
        sendResponse({
          success: false,
          aborted,
          error: aborted ? undefined : err.message,
          requestId,
        });
      })
      .finally(() => {
        if (activeAIAbort === controller) {
          activeAIAbort = null;
        }
      });

    return true;
  }

  if (message.type === 'LINT_TEXT') {
    const text = message.text;
    if (typeof text !== 'string' || text.length > 8000) {
      sendResponse({ success: false, error: 'Proofreading text must be a string of at most 8000 characters.' });
      return false;
    }
    lintForIssues(text)
      .then((issues) => {
        sendResponse({ success: true, issues });
      })
      .catch((err) => {
        console.error("Grammar check failed in background:", err);
        sendResponse({ success: false, error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  if (message.type === 'WARMUP_LINTER') {
    warmupLinter()
      .then(() => sendResponse({ success: true }))
      .catch((err) => {
        // Warmup is best-effort; the next real check re-initializes the linter.
        console.warn("Linter warmup deferred; will retry on next check:", err);
        sendResponse({ success: false, error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  // The background owns persistence and linter updates for every tab.
  if (message.type === 'PROOFREAD_STATE_ADDED') {
    const { word, hash } = message;
    if (
      (word !== undefined && (typeof word !== 'string' || !word.trim())) ||
      (hash !== undefined && (typeof hash !== 'string' || !hash)) ||
      (word === undefined && hash === undefined)
    ) {
      sendResponse({ success: false, error: 'Expected a nonempty dictionary word or lint hash.' });
      return false;
    }
    syncProofreadState({ word: word as string | undefined, hash: hash as string | undefined })
      .then(() => sendResponse({ success: true }))
      .catch((err) => {
        sendResponse({ success: false, error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }
});
