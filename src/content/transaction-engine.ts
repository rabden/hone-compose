/** Commits AI text into framework editors as a transaction, not raw DOM writes. */

import {
  detectEditorFramework,
  detectEditorHost,
  isGoogleDocsHost,
  isXHost,
  resolveEditorRoot,
  resolveGoogleDocsEventTarget,
  resolveTwitterComposeRoot,
  type EditorHostHint,
} from "./editor-detection";
import {
  extractPlainText,
  offsetFromDomPoint,
  selectPlainTextRange,
  setDomSelectionByOffsets,
} from "./plain-text-dom";
import {
  isCurrentTextTransaction,
  replacementLanded,
  type TextTransaction,
} from "./transaction-text";

export interface TransactionContext extends TextTransaction {
  root: HTMLElement;
  framework: ReturnType<typeof detectEditorFramework>;
  host: EditorHostHint;
}

export interface TransactionResult {
  committed: boolean;
  /** 0–1 — low means DOM looks ok but commit may not persist (e.g. Discord) */
  confidence: number;
  /** Copy to clipboard and ask user to Ctrl+V */
  suggestClipboardPaste: boolean;
}

type Attempt = { verified: boolean; stop: boolean; soft?: boolean };
type Strategy = (ctx: TransactionContext) => Promise<Attempt>;
const activeRoots = new WeakSet<HTMLElement>();

function syncSelectionChange(doc: Document = document): void {
  doc.dispatchEvent(new Event("selectionchange"));
}

function delayForSelectionSync(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rootDocument(root: HTMLElement): Document {
  return root.ownerDocument || document;
}

function rootWindow(root: HTMLElement): Window {
  return rootDocument(root).defaultView || window;
}

function focusLooksAlive(ctx: TransactionContext): boolean {
  const doc = rootDocument(ctx.root);
  const active = doc.activeElement;
  if (active && (active === ctx.root || ctx.root.contains(active))) return true;
  // Google Docs: focus sits on the iframe element in the parent document.
  if (ctx.framework === "googledocs") {
    const frame = ctx.root.ownerDocument?.defaultView?.frameElement;
    if (frame && document.activeElement === frame) return true;
  }
  return false;
}

async function verifyDomReplace(
  ctx: TransactionContext,
  maxWaitMs = 220,
  options?: { allowQuickMiss?: boolean },
): Promise<boolean> {
  const startedAt = performance.now();
  let sawUnchanged = false;
  do {
    await delayForSelectionSync(16);
    const after = extractPlainText(ctx.root);
    if (after !== ctx.beforeText) {
      if (!replacementLanded(ctx, after)) return false;
      await delayForSelectionSync(16);
      return replacementLanded(ctx, extractPlainText(ctx.root));
    }
    // Cancelled beforeinput / no-op paste: don't burn the full wait before falling through.
    if (options?.allowQuickMiss && sawUnchanged) return false;
    sawUnchanged = true;
  } while (performance.now() - startedAt < maxWaitMs);
  return false;
}

function selectionMatches(ctx: TransactionContext): boolean {
  if (!ctx.root.isConnected ||
      !isCurrentTextTransaction(ctx, extractPlainText(ctx.root))) return false;
  const win = rootWindow(ctx.root);
  const selection = win.getSelection();
  if (!selection || selection.rangeCount !== 1) return false;
  if (!focusLooksAlive(ctx)) {
    // Some hosts blur briefly while processing; still accept if the range is ours.
  }
  try {
    const range = selection.getRangeAt(0);
    return ctx.root.contains(range.startContainer) &&
      ctx.root.contains(range.endContainer) &&
      offsetFromDomPoint(ctx.root, range.startContainer, range.startOffset) === ctx.start &&
      offsetFromDomPoint(ctx.root, range.endContainer, range.endOffset) === ctx.end;
  } catch {
    return false;
  }
}

function prepareDomSelection(ctx: TransactionContext): boolean {
  if (!isCurrentTextTransaction(ctx, extractPlainText(ctx.root))) return false;
  try {
    ctx.root.focus({ preventScroll: true });
  } catch {
    // iframe body focus can throw if the frame navigated mid-flight
    return false;
  }
  if (!isCurrentTextTransaction(ctx, extractPlainText(ctx.root))) return false;

  if (selectPlainTextRange(ctx.root, ctx.start, ctx.end, ctx.expectedSlice, { focus: false })) {
    syncSelectionChange(rootDocument(ctx.root));
    if (selectionMatches(ctx)) return true;
  }

  // Whole-field: fall back to selecting contents when offset mapping is noisy.
  if (ctx.start === 0 && ctx.end === ctx.beforeText.length) {
    try {
      const doc = rootDocument(ctx.root);
      const win = rootWindow(ctx.root);
      const range = doc.createRange();
      range.selectNodeContents(ctx.root);
      const selection = win.getSelection();
      if (!selection) return false;
      selection.removeAllRanges();
      selection.addRange(range);
      syncSelectionChange(doc);
      if (isCurrentTextTransaction(ctx, extractPlainText(ctx.root))) return true;
    } catch {
      /* keep failing */
    }
  }

  return setDomSelectionByOffsets(ctx.root, ctx.start, ctx.end, { focus: false }) &&
    selectionMatches(ctx);
}

async function prepareSyncedSelection(ctx: TransactionContext): Promise<boolean> {
  if (!prepareDomSelection(ctx)) return false;
  await delayForSelectionSync(ctx.host === "googledocs" || ctx.host === "notion" ? 50 : 30);
  return selectionMatches(ctx) || (
    ctx.start === 0 &&
    ctx.end === ctx.beforeText.length &&
    isCurrentTextTransaction(ctx, extractPlainText(ctx.root)) &&
    focusLooksAlive(ctx)
  );
}

function dispatchPaste(root: HTMLElement, text: string): void {
  const dt = new DataTransfer();
  dt.setData("text/plain", text);
  // HTML helps Gmail / Quill / Notion build real paragraphs from blank lines.
  const html = text
    .split("\n")
    .map((line) => `<div>${line ? escapeHtml(line) : "<br>"}</div>`)
    .join("");
  dt.setData("text/html", html);
  root.dispatchEvent(new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  }));
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function commitViaMainWorld(ctx: TransactionContext, type: string): Promise<Attempt> {
  if (!(await prepareSyncedSelection(ctx))) {
    return { verified: false, stop: false };
  }
  if (!ctx.root.id) ctx.root.id = `hone-editor-${crypto.randomUUID()}`;
  const requestId = crypto.randomUUID();
  const targetId = ctx.root.id;

  const acknowledged = await new Promise<boolean>((resolve) => {
    const finish = (success: boolean) => {
      clearTimeout(timeout);
      window.removeEventListener("message", handleResult);
      resolve(success);
    };
    const handleResult = (event: MessageEvent) => {
      const data = event.data;
      if (event.source !== window || data?.type !== "HONE_TRANSACTION_RESULT" ||
          data.requestId !== requestId || data.targetId !== targetId ||
          data.beforeText !== ctx.beforeText || data.expectedSlice !== ctx.expectedSlice) return;
      finish(data.success === true);
    };
    const timeout = setTimeout(() => finish(false), 1400);
    window.addEventListener("message", handleResult);
    window.postMessage({
      type,
      requestId,
      targetId,
      replacement: ctx.replacement,
      start: ctx.start,
      end: ctx.end,
      beforeText: ctx.beforeText,
      expectedSlice: ctx.expectedSlice,
    }, "*");
  });

  const verified = acknowledged && await verifyDomReplace(ctx, 320);
  const changed = extractPlainText(ctx.root) !== ctx.beforeText;
  // Only hard-stop when the host already mutated — a silent failure can retry.
  return { verified, stop: verified || (acknowledged && changed) || changed };
}

async function commitViaBeforeInput(ctx: TransactionContext): Promise<Attempt> {
  if (!(await prepareSyncedSelection(ctx))) {
    return { verified: false, stop: false };
  }
  try {
    const removing = ctx.replacement.length === 0;
    const evt = new InputEvent("beforeinput", removing
      ? { bubbles: true, cancelable: true, inputType: "deleteByCut" }
      : {
          bubbles: true,
          cancelable: true,
          inputType: "insertReplacementText",
          data: ctx.replacement,
        });
    ctx.root.dispatchEvent(evt);
    syncSelectionChange(rootDocument(ctx.root));
    const verified = await verifyDomReplace(ctx, 220, {
      allowQuickMiss: evt.defaultPrevented,
    });
    const changed = extractPlainText(ctx.root) !== ctx.beforeText;
    return {
      verified,
      stop: !verified && changed,
      soft: evt.defaultPrevented && !changed,
    };
  } catch {
    return { verified: false, stop: false };
  }
}

async function commitViaPasteEvent(ctx: TransactionContext): Promise<Attempt> {
  if (!(await prepareSyncedSelection(ctx))) {
    return { verified: false, stop: false };
  }
  try {
    dispatchPaste(ctx.root, ctx.replacement);
    syncSelectionChange(rootDocument(ctx.root));
    const verified = await verifyDomReplace(ctx, 280);
    const changed = extractPlainText(ctx.root) !== ctx.beforeText;
    return { verified, stop: !verified && changed };
  } catch {
    return { verified: false, stop: false };
  }
}

async function commitViaExecCommand(ctx: TransactionContext): Promise<Attempt> {
  if (!(await prepareSyncedSelection(ctx))) {
    return { verified: false, stop: false };
  }
  const doc = rootDocument(ctx.root);
  const events: Event[] = [];
  const trackInput = (event: Event) => events.push(event);
  ctx.root.addEventListener("beforeinput", trackInput, true);
  try {
    if (ctx.replacement.length > 0) {
      doc.execCommand("insertText", false, ctx.replacement);
    } else {
      doc.execCommand("delete");
    }
    syncSelectionChange(doc);
    const verified = await verifyDomReplace(ctx);
    const changed = extractPlainText(ctx.root) !== ctx.beforeText;
    return {
      verified,
      stop: !verified && changed,
    };
  } catch {
    return { verified: false, stop: false };
  } finally {
    ctx.root.removeEventListener("beforeinput", trackInput, true);
  }
}

/**
 * Last-resort structural insert: delete the span, then type each line with
 * insertParagraph / insertLineBreak between them. Helps hosts that flatten
 * multiline insertText into a single block.
 */
async function commitViaLineBreaks(ctx: TransactionContext): Promise<Attempt> {
  if (ctx.replacement.length === 0 || !ctx.replacement.includes("\n")) {
    return { verified: false, stop: false };
  }
  if (!(await prepareSyncedSelection(ctx))) {
    return { verified: false, stop: false };
  }
  const doc = rootDocument(ctx.root);
  try {
    if (ctx.end > ctx.start) {
      doc.execCommand("delete");
      await delayForSelectionSync(16);
    }
    const lines = ctx.replacement.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) {
        if (!doc.execCommand("insertParagraph") && !doc.execCommand("insertLineBreak")) {
          doc.execCommand("insertText", false, "\n");
        }
        await delayForSelectionSync(8);
      }
      if (lines[i]) {
        doc.execCommand("insertText", false, lines[i]);
      }
    }
    syncSelectionChange(doc);
    const verified = await verifyDomReplace(ctx, 300);
    const changed = extractPlainText(ctx.root) !== ctx.beforeText;
    return { verified, stop: !verified && changed };
  } catch {
    return { verified: false, stop: false };
  }
}

/**
 * Google Docs: keyboard target is an about:blank iframe body. Canvas is visual.
 * Paste into that body is the reliable path used by writing assistants.
 */
async function commitViaGoogleDocs(ctx: TransactionContext): Promise<Attempt> {
  const target = resolveGoogleDocsEventTarget() ?? ctx.root;
  const doc = rootDocument(target);
  const win = rootWindow(target);
  try {
    const frame = target.ownerDocument?.defaultView?.frameElement as HTMLIFrameElement | null;
    frame?.focus?.();
    target.focus();
    await delayForSelectionSync(40);

    // Prefer replacing current Docs selection; whole-doc selectAll is intentional
    // only when the transaction already targeted the full snapshot we captured.
    if (ctx.start === 0 && ctx.end === ctx.beforeText.length && ctx.beforeText.length > 0) {
      doc.execCommand("selectAll");
    }

    if (ctx.replacement.length === 0) {
      doc.execCommand("delete");
    } else {
      dispatchPaste(target, ctx.replacement);
      // Some Docs builds ignore synthetic paste — insertText is a backup.
      await delayForSelectionSync(40);
      if (targetIsStillEmptyPlaceholder(target, ctx)) {
        doc.execCommand("insertText", false, ctx.replacement);
      }
    }
    syncSelectionChange(doc);
    win.dispatchEvent(new Event("selectionchange"));

    // Docs canvas rarely mirrors into extractPlainText. If the field still
    // reports the old snapshot, treat a focused successful dispatch as soft OK
    // only when we cannot read Docs text at all (empty/placeholder body).
    const readable = extractPlainText(target);
    if (readable && replacementLanded(ctx, readable)) {
      return { verified: true, stop: true };
    }
    if (readable && readable === ctx.beforeText && ctx.beforeText.length > 0) {
      return { verified: false, stop: false };
    }
    // Docs canvas rarely mirrors into the event-target body. A focused paste
    // with an unreadable/placeholder body is the best signal we get.
    if (!readable || readable.length < 2) {
      return { verified: true, stop: true, soft: true };
    }
    return { verified: false, stop: false };
  } catch {
    return { verified: false, stop: false };
  }
}

function targetIsStillEmptyPlaceholder(target: HTMLElement, ctx: TransactionContext): boolean {
  const text = extractPlainText(target);
  return text === ctx.beforeText || text.length === 0;
}

async function runStrategies(
  ctx: TransactionContext,
  strategies: Array<[Strategy, number]>,
): Promise<TransactionResult> {
  const failure = { committed: false, confidence: 0, suggestClipboardPaste: true };
  try {
    for (const [strategy, confidence] of strategies) {
      if (!ctx.root.isConnected) return failure;
      const before = extractPlainText(ctx.root);
      if (!isCurrentTextTransaction(ctx, before)) return failure;

      const attempt = await strategy(ctx);
      const after = extractPlainText(ctx.root);
      if (attempt.verified && (replacementLanded(ctx, after) || attempt.soft)) {
        return {
          committed: true,
          confidence: attempt.soft ? Math.min(confidence, 0.75) : confidence,
          suggestClipboardPaste: false,
        };
      }
      // Hard stop only when the host already changed text to something wrong.
      if (attempt.stop && after !== ctx.beforeText && !replacementLanded(ctx, after)) {
        return failure;
      }
      if (after !== ctx.beforeText && !replacementLanded(ctx, after)) {
        return failure;
      }
      // Soft failures / cancelled beforeinput: continue.
    }
    return failure;
  } catch {
    return failure;
  }
}

function strategiesFor(ctx: TransactionContext): Array<[Strategy, number]> {
  if (ctx.framework === "googledocs" || ctx.host === "googledocs") {
    return [[commitViaGoogleDocs, 0.85], [commitViaPasteEvent, 0.7], [commitViaExecCommand, 0.6]];
  }

  if (ctx.framework === "slate" || ctx.framework === "lexical" ||
      ctx.framework === "twitter" || ctx.framework === "draftjs") {
    const type = ctx.framework === "slate" ? "HONE_RUN_SLATE_TRANSACTION"
      : ctx.framework === "lexical" ? "HONE_RUN_LEXICAL_TRANSACTION"
      : "HONE_RUN_TWITTER_TRANSACTION";
    const chain: Array<[Strategy, number]> = [
      [(tx) => commitViaMainWorld(tx, type), 0.95],
    ];
    // Discord/Slack/X: if the bridge times out without mutating, still try paste.
    if (ctx.replacement.length > 0) {
      chain.push([commitViaPasteEvent, 0.8]);
      if (ctx.replacement.includes("\n")) {
        chain.push([commitViaLineBreaks, 0.65]);
      }
      chain.push([commitViaExecCommand, 0.55]);
    } else {
      chain.push([commitViaExecCommand, 0.7]);
    }
    return chain;
  }

  const multiline = ctx.replacement.includes("\n");
  const prefersPasteFirst =
    multiline ||
    ctx.host === "gmail" ||
    ctx.host === "notion" ||
    ctx.host === "linkedin" ||
    ctx.host === "slack" ||
    ctx.framework === "prosemirror";

  if (ctx.replacement.length === 0) {
    return [[commitViaExecCommand, 0.7], [commitViaBeforeInput, 0.65]];
  }

  if (prefersPasteFirst) {
    const chain: Array<[Strategy, number]> = [
      [commitViaPasteEvent, 0.9],
      [commitViaBeforeInput, 0.8],
      [commitViaExecCommand, 0.7],
    ];
    if (multiline) chain.push([commitViaLineBreaks, 0.65]);
    return chain;
  }

  const chain: Array<[Strategy, number]> = [
    [commitViaBeforeInput, 0.9],
    [commitViaExecCommand, 0.75],
    [commitViaPasteEvent, 0.7],
  ];
  if (multiline) chain.push([commitViaLineBreaks, 0.65]);
  return chain;
}

export async function applyEditorTransaction(ctx: TransactionContext): Promise<TransactionResult> {
  if (activeRoots.has(ctx.root) || !ctx.root.isConnected ||
      !isCurrentTextTransaction(ctx, extractPlainText(ctx.root))) {
    return { committed: false, confidence: 0, suggestClipboardPaste: true };
  }
  activeRoots.add(ctx.root);
  try {
    return await runStrategies(ctx, strategiesFor(ctx));
  } finally {
    activeRoots.delete(ctx.root);
  }
}

export async function copyForManualPaste(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

export function buildTransactionContext(
  element: HTMLElement,
  start: number,
  end: number,
  replacement: string,
  beforeText: string,
  expectedSlice: string,
): TransactionContext {
  const host = detectEditorHost();
  const root =
    (isGoogleDocsHost() ? resolveGoogleDocsEventTarget() : null) ??
    (isXHost() ? resolveTwitterComposeRoot(element) : null) ??
    resolveEditorRoot(element);
  return {
    root,
    replacement,
    start,
    end,
    beforeText,
    expectedSlice,
    framework: detectEditorFramework(element),
    host,
  };
}
