/**
 * Commits AI text into any editor as a verified transaction.
 *
 * Pipeline: locate span -> select it -> try strategies in the order the editor family
 * accepts -> after each attempt let the editor settle and ASSESS the text:
 *   landed    -> done (exact, equivalent after benign normalization, or reflowed)
 *   unchanged -> safe to try the next strategy
 *   diverged  -> try to revert our own attempt; if that is impossible, stop and report
 *                (never fall back to the clipboard on top of a half-applied edit)
 * The clipboard is only suggested when nothing in the editor changed at all.
 */

import {
  detectEditorFramework,
  isXHost,
  resolveDeepActiveElement,
  resolveEditorRoot,
  resolveTwitterComposeRoot,
  resolveVerificationScope,
  type EditorFramework,
} from "./editor-detection";
import {
  extractPlainText,
  getEditorSelection,
  getPlainTextMap,
  readEditorRange,
  setDomSelectionByOffsets,
} from "./plain-text-dom";
import {
  assessReplacement,
  canonicalizeSpaces,
  isUnchangedForTransaction,
  landed,
  type LandingState,
  type TextTransaction,
} from "./transaction-text";

export interface TransactionContext extends TextTransaction {
  root: HTMLElement;
  framework: EditorFramework;
}

export interface TransactionResult {
  committed: boolean;
  /** 0–1: 0.95 exact/equivalent, 0.8 when the editor reflowed line breaks */
  confidence: number;
  /** Only true when the editor is provably untouched: copying is then safe */
  suggestClipboardPaste: boolean;
  /** The editor changed, but not into the expected text, and it could not be reverted */
  diverged?: boolean;
  /** Which strategy landed (diagnostics) */
  strategy?: string;
  landing?: LandingState;
}

type Attempt = { state: LandingState; claimed: boolean; native: boolean };
type Strategy = { name: string; run: (ctx: Ctx) => Promise<Attempt> };

interface Ctx extends TransactionContext {
  doc: Document;
  win: Window & typeof globalThis;
  scope: HTMLElement;
  scopeTx: TextTransaction | null;
}

const activeRoots = new WeakSet<HTMLElement>();

// ── timing ────────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextFrame(win: Window): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    // rAF does not fire in background tabs; the timeout keeps us moving.
    win.requestAnimationFrame(() => setTimeout(finish, 0));
    setTimeout(finish, 50);
  });
}

// ── reading & assessing ───────────────────────────────────────────────────────

function readState(ctx: Ctx): LandingState {
  if (!ctx.root.isConnected && !ctx.scope.isConnected) return "diverged";
  const own = ctx.root.isConnected ? assessReplacement(ctx, extractPlainText(ctx.root)) : "diverged";
  if (landed(own) || own === "unchanged" || !ctx.scopeTx) return own;
  // Block editors move pasted paragraphs into new sibling blocks.
  return assessReplacement(ctx.scopeTx, extractPlainText(ctx.scope));
}

/**
 * Wait for the editor to finish reacting. Editors re-render asynchronously and in
 * several steps (delete, then insert, then normalize), so the first change seen is
 * often an intermediate state. Returns once the text has landed and stayed put, or
 * stopped changing for `quietMs`, or `maxMs` elapsed.
 */
async function settle(ctx: Ctx, maxMs: number, quietMs = 120): Promise<LandingState> {
  const startedAt = performance.now();
  let lastText = "";
  let lastChange = startedAt;
  let state: LandingState;
  for (;;) {
    await nextFrame(ctx.win);
    const text = ctx.root.isConnected ? extractPlainText(ctx.root) : "";
    const scopeText = ctx.scopeTx ? extractPlainText(ctx.scope) : "";
    const snapshot = text + "\u0000" + scopeText;
    const now = performance.now();
    if (snapshot !== lastText) {
      lastText = snapshot;
      lastChange = now;
    }
    state = readState(ctx);
    const quiet = now - lastChange >= quietMs;
    if (landed(state) && quiet) return state;
    if (state !== "unchanged" && !landed(state) && now - lastChange >= quietMs * 3) return state;
    if (state === "unchanged" && now - startedAt >= maxMs) return state;
    if (now - startedAt >= maxMs + quietMs * 3) return state;
  }
}

// ── selection ─────────────────────────────────────────────────────────────────

function selectionOffsets(ctx: Ctx): { start: number; end: number } | null {
  const range = readEditorRange(ctx.root);
  if (!range || !ctx.root.contains(range.startContainer) || !ctx.root.contains(range.endContainer)) return null;
  try {
    const map = getPlainTextMap(ctx.root);
    const a = map.offsetAt(range.startContainer, range.startOffset);
    const b = map.offsetAt(range.endContainer, range.endOffset);
    return { start: Math.min(a, b), end: Math.max(a, b) };
  } catch {
    return null;
  }
}

function selectionMatches(ctx: Ctx): boolean {
  const got = selectionOffsets(ctx);
  if (!got) return false;
  if (got.start === ctx.start && got.end === ctx.end) return true;
  // Editors canonicalize boundary points (end of one block vs start of the next).
  // Accept any selection that covers exactly the same characters.
  const text = extractPlainText(ctx.root);
  return canonicalizeSpaces(text.slice(got.start, got.end)).trim() === canonicalizeSpaces(ctx.expectedSlice).trim() &&
    Math.abs(got.start - ctx.start) <= 1 && Math.abs(got.end - ctx.end) <= 1 && ctx.expectedSlice.trim().length > 0;
}

function focusRoot(ctx: Ctx): void {
  const frame = ctx.win.frameElement as HTMLElement | null;
  try {
    if (frame && frame.ownerDocument.activeElement !== frame) frame.focus({ preventScroll: true });
  } catch {
    // cross-origin parents are not ours to focus
  }
  const active = resolveDeepActiveElement(ctx.doc);
  if (!active || (active !== ctx.root && !ctx.root.contains(active))) {
    ctx.root.focus({ preventScroll: true });
  }
}

async function selectSpan(ctx: Ctx): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!ctx.root.isConnected || !isUnchangedForTransaction(ctx, extractPlainText(ctx.root))) return false;
    focusRoot(ctx);
    // Focus handlers may re-render; map offsets against the DOM as it is now.
    if (!setDomSelectionByOffsets(ctx.root, ctx.start, ctx.end, { focus: false })) return false;
    ctx.doc.dispatchEvent(new Event("selectionchange"));
    // Framework editors import the DOM selection on the async selectionchange.
    await nextFrame(ctx.win);
    await nextFrame(ctx.win);
    if (selectionMatches(ctx)) return true;
  }
  return false;
}

/** Leave the caret after the inserted text, like a paste would. */
function placeCaretAfter(ctx: Ctx): void {
  const caret = ctx.start + ctx.replacement.length;
  const got = selectionOffsets(ctx);
  if (got && got.start === got.end && got.start === caret) return;
  const text = extractPlainText(ctx.root);
  if (caret > text.length) return;
  setDomSelectionByOffsets(ctx.root, caret, caret, { focus: false });
}

// ── whitespace encoding for collapsing editors ────────────────────────────────

function collapsesWhitespace(ctx: Ctx): boolean {
  try {
    const ws = ctx.win.getComputedStyle(ctx.root).whiteSpace;
    return ws === "normal" || ws === "nowrap";
  } catch {
    return false;
  }
}

/**
 * Chrome's insertText keeps runs of plain spaces, which then render as one. Encode
 * the runs the way the browser does when typing: alternate space / NBSP.
 */
function encodeSpacesForDom(text: string): string {
  return text.replace(/ {2,}/g, (run) => Array.from(run, (_, i) => (i % 2 === 0 ? " " : "\u00a0")).join(""));
}

// ── strategies ────────────────────────────────────────────────────────────────

const unchangedAttempt: Attempt = { state: "unchanged", claimed: false, native: false };

/** One `beforeinput` replacing the selection: the path editors that own input take. */
const beforeInputReplace: Strategy = {
  name: "beforeinput",
  async run(ctx) {
    if (!(await selectSpan(ctx))) return unchangedAttempt;
    const removing = ctx.replacement.length === 0;
    const event = new ctx.win.InputEvent("beforeinput", removing
      ? { bubbles: true, cancelable: true, composed: true, inputType: "deleteContentBackward" }
      : { bubbles: true, cancelable: true, composed: true, inputType: "insertReplacementText", data: ctx.replacement });
    editingHost(ctx).dispatchEvent(event);
    const claimed = event.defaultPrevented;
    // A synthetic beforeinput has no default action: if nobody claimed it and nothing
    // moved within a couple of frames, the editor ignores it.
    const state = await settle(ctx, claimed ? 900 : 60, claimed ? 120 : 40);
    return { state, claimed, native: false };
  },
};

/**
 * The same edit typed as discrete steps (delete, text, paragraph, text ...). This is
 * what Lexical, Slate, CKEditor 5 and other beforeinput-driven editors see from a
 * real keyboard, so it maps "\n" to real paragraphs instead of literal newlines.
 */
const beforeInputSequence: Strategy = {
  name: "beforeinput-sequence",
  async run(ctx) {
    if (!(await selectSpan(ctx))) return unchangedAttempt;
    const fire = (inputType: string, data?: string) => {
      const ev = new ctx.win.InputEvent("beforeinput", {
        bubbles: true, cancelable: true, composed: true, inputType, ...(data !== undefined ? { data } : {}),
      });
      editingHost(ctx).dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    let claimed = true;
    if (ctx.end > ctx.start) claimed = fire("deleteContentBackward");
    const lines = ctx.replacement.split("\n");
    for (let i = 0; claimed && i < lines.length; i++) {
      if (i > 0) claimed = fire("insertParagraph");
      if (claimed && lines[i]) {
        // Let the editor apply the previous step to its model first.
        await sleep(0);
        claimed = fire("insertText", lines[i]);
      }
    }
    const state = await settle(ctx, claimed ? 900 : 60);
    return { state, claimed, native: false };
  },
};

/**
 * Where the browser itself would fire input/clipboard events: the innermost editing
 * host around the selection start. Block editors (Gutenberg, some Notion-likes) nest a
 * contenteditable per block inside a contenteditable canvas and listen on the block.
 */
function editingHost(ctx: Ctx): HTMLElement {
  try {
    const range = readEditorRange(ctx.root);
    let node: Node | null = range?.startContainer ?? null;
    if (node && node.nodeType !== 1) node = node.parentNode;
    const el = node as HTMLElement | null;
    const host = el?.closest?.('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]') as HTMLElement | null;
    if (host && host !== ctx.root && ctx.root.contains(host)) return host;
  } catch {
    // fall through
  }
  return ctx.root;
}

/** Native editing command: trusted DOM edit + native undo stack (Ctrl+Z works). */
const execInsert: Strategy = {
  name: "execCommand",
  async run(ctx) {
    if (!(await selectSpan(ctx))) return unchangedAttempt;
    let ok: boolean;
    try {
      if (ctx.replacement.length > 0) {
        const text = collapsesWhitespace(ctx) ? encodeSpacesForDom(ctx.replacement) : ctx.replacement;
        ok = ctx.doc.execCommand("insertText", false, text);
      } else {
        ok = ctx.doc.execCommand("delete", false);
      }
    } catch {
      ok = false;
    }
    const state = await settle(ctx, ok ? 400 : 60);
    return { state, claimed: ok, native: true };
  },
};

/** Synthetic paste: editors that rebuild the DOM from a model nearly all handle paste. */
const pasteEvent: Strategy = {
  name: "paste",
  async run(ctx) {
    if (ctx.replacement.length === 0) return unchangedAttempt;
    if (!(await selectSpan(ctx))) return unchangedAttempt;
    const dt = new ctx.win.DataTransfer();
    dt.setData("text/plain", ctx.replacement);
    const event = new ctx.win.ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
    editingHost(ctx).dispatchEvent(event);
    const claimed = event.defaultPrevented;
    const state = await settle(ctx, claimed ? 900 : 60);
    return { state, claimed, native: false };
  },
};

function mainWorldStrategy(type: string): Strategy {
  return {
    name: `main-world:${type}`,
    async run(ctx) {
      if (!(await selectSpan(ctx))) return unchangedAttempt;
      const targetId = markTarget(ctx.root);
      const requestId = crypto.randomUUID();
      const reply = await new Promise<{ success: boolean; changed: boolean } | null>((resolve) => {
        const finish = (value: { success: boolean; changed: boolean } | null) => {
          clearTimeout(timeout);
          window.removeEventListener("message", handleResult);
          resolve(value);
        };
        const handleResult = (event: MessageEvent) => {
          const data = event.data;
          if (event.source !== window || data?.type !== "HONE_TRANSACTION_RESULT" ||
              data.requestId !== requestId || data.targetId !== targetId) return;
          finish({ success: data.success === true, changed: data.changed === true });
        };
        const timeout = setTimeout(() => finish(null), 2000);
        window.addEventListener("message", handleResult);
        window.postMessage({
          type, requestId, targetId,
          replacement: ctx.replacement, start: ctx.start, end: ctx.end,
          beforeText: ctx.beforeText, expectedSlice: ctx.expectedSlice,
        }, "*");
      });
      // The bridge's own verdict is advisory; the DOM is the source of truth.
      const state = await settle(ctx, reply?.changed || reply === null ? 900 : 60);
      return { state, claimed: reply?.success ?? false, native: false };
    },
  };
}

/** Ask the page's editor (TinyMCE) to close its undo level; no-op elsewhere. */
async function undoCheckpoint(ctx: Ctx): Promise<void> {
  const targetId = markTarget(ctx.root);
  const requestId = crypto.randomUUID();
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      window.removeEventListener("message", onResult);
      resolve();
    };
    const onResult = (event: MessageEvent) => {
      if (event.source === window && event.data?.type === "HONE_UNDO_CHECKPOINT_RESULT" &&
          event.data.requestId === requestId) finish();
    };
    const timeout = setTimeout(finish, 300);
    window.addEventListener("message", onResult);
    window.postMessage({ type: "HONE_UNDO_CHECKPOINT", requestId, targetId }, "*");
  });
}

/** Stable handle the main-world bridge can find, even inside shadow roots / iframes. */
function markTarget(root: HTMLElement): string {
  let id = root.getAttribute("data-hone-target");
  if (!id) {
    id = `hone-${crypto.randomUUID()}`;
    root.setAttribute("data-hone-target", id);
  }
  return id;
}

/**
 * Undo our own diverged attempt so the next strategy starts clean. Native edits sit
 * on the browser undo stack; editors that own their history listen for historyUndo.
 */
async function revert(ctx: Ctx, attempt: Attempt): Promise<boolean> {
  focusRoot(ctx);
  const text = () => (ctx.root.isConnected ? extractPlainText(ctx.root) : "");
  // Editors that own their history (Quill, ProseMirror, Lexical, Slate) reconcile native
  // DOM edits into their model, so the browser's undo stack is not the right one. Try
  // the most specific mechanism first and stop as soon as one of them moves the text:
  // a mechanism that changed something but did not restore the original is not
  // followed by another, so we never undo the user's own earlier work.
  const mechanisms: Array<() => void> = [
    () => {
      const ev = new ctx.win.InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "historyUndo" });
      editingHost(ctx).dispatchEvent(ev);
    },
    () => {
      const mac = /Mac|iPhone|iPad/.test(navigator.platform);
      editingHost(ctx).dispatchEvent(new ctx.win.KeyboardEvent("keydown", {
        key: "z", code: "KeyZ", keyCode: 90, which: 90, bubbles: true, cancelable: true,
        ctrlKey: !mac, metaKey: mac,
      } as KeyboardEventInit));
    },
  ];
  if (attempt.native) mechanisms.push(() => { try { ctx.doc.execCommand("undo", false); } catch { /* ignore */ } });
  for (const run of mechanisms) {
    const before = text();
    run();
    const state = await settle(ctx, 300, 60);
    if (state === "unchanged") return true;
    if (text() !== before) return false;
  }
  return false;
}

// ── routing ───────────────────────────────────────────────────────────────────

function strategiesFor(ctx: Ctx): Strategy[] {
  const multiline = ctx.replacement.includes("\n");
  const typed = multiline ? beforeInputSequence : beforeInputReplace;
  switch (ctx.framework) {
    case "slate":
      return [mainWorldStrategy("HONE_RUN_SLATE_TRANSACTION"), pasteEvent, typed];
    case "lexical":
      return [mainWorldStrategy("HONE_RUN_LEXICAL_TRANSACTION"), multiline ? pasteEvent : beforeInputReplace, typed];
    case "twitter":
    case "draftjs":
      return [mainWorldStrategy("HONE_RUN_TWITTER_TRANSACTION"), pasteEvent];
    case "ckeditor5":
      // CKEditor's clipboard pipeline turns a multi-paragraph paste into one undo step;
      // a typed beforeinput sequence would cost one Ctrl+Z per paragraph.
      return multiline ? [pasteEvent, typed] : [beforeInputReplace, typed, pasteEvent];
    case "quill":
    case "gutenberg":
      // Quill reconciles native multi-block edits poorly (headings, lists) and
      // Gutenberg turns a native multi-line insert into several undo steps; both apply a
      // plain-text paste as one model change and one undo step.
      return multiline
        ? [pasteEvent, beforeInputReplace, execInsert]
        : ctx.replacement.length > 0 ? [beforeInputReplace, execInsert, pasteEvent] : [execInsert, beforeInputReplace];
    case "prosemirror":
    case "codemirror":
    case "contenteditable":
    default:
      // A synthetic beforeinput costs ~2 frames when ignored, and is the only safe
      // first move for editors that revert foreign DOM edits. Deletions skip it: the
      // native delete is the reliable primitive for those.
      return ctx.replacement.length > 0
        ? [beforeInputReplace, execInsert, pasteEvent]
        : [execInsert, beforeInputReplace];
  }
}

function buildCtx(input: TransactionContext): Ctx {
  const doc = input.root.ownerDocument;
  const win = doc.defaultView as Window & typeof globalThis;
  const scope = resolveVerificationScope(input.root);
  let scopeTx: TextTransaction | null = null;
  if (scope !== input.root) {
    try {
      const scopeText = extractPlainText(scope);
      const offset = getPlainTextMap(scope).offsetAt(input.root, 0);
      if (scopeText.slice(offset, offset + input.beforeText.length) === input.beforeText) {
        scopeTx = {
          beforeText: scopeText,
          start: offset + input.start,
          end: offset + input.end,
          replacement: input.replacement,
          expectedSlice: input.expectedSlice,
        };
      }
    } catch {
      scopeTx = null;
    }
  }
  return { ...input, doc, win, scope, scopeTx };
}

export async function applyEditorTransaction(input: TransactionContext): Promise<TransactionResult> {
  const untouched: TransactionResult = { committed: false, confidence: 0, suggestClipboardPaste: true };
  if (activeRoots.has(input.root) || !input.root.isConnected ||
      !isUnchangedForTransaction(input, extractPlainText(input.root))) {
    return untouched;
  }
  const ctx = buildCtx(input);
  activeRoots.add(ctx.root);
  const checkpoint = ctx.framework === "tinymce";
  if (checkpoint) await undoCheckpoint(ctx);
  try {
    for (const strategy of strategiesFor(ctx)) {
      const before = readState(ctx);
      if (before !== "unchanged") {
        return landed(before)
          ? { committed: true, confidence: 0.8, suggestClipboardPaste: false, strategy: "late", landing: before }
          : { committed: false, confidence: 0, suggestClipboardPaste: false, diverged: true, landing: before };
      }
      let attempt: Attempt;
      try {
        attempt = await strategy.run(ctx);
      } catch {
        attempt = { state: readState(ctx), claimed: false, native: false };
      }
      if (landed(attempt.state)) {
        placeCaretAfter(ctx);
        return {
          committed: true,
          confidence: attempt.state === "reflowed" ? 0.8 : 0.95,
          suggestClipboardPaste: false,
          strategy: strategy.name,
          landing: attempt.state,
        };
      }
      if (attempt.state === "diverged" && !(await revert(ctx, attempt))) {
        return { committed: false, confidence: 0, suggestClipboardPaste: false, diverged: true, strategy: strategy.name, landing: "diverged" };
      }
    }
    // Last look: a slow editor may have applied an earlier attempt after all.
    const final = await settle(ctx, 200);
    if (landed(final)) {
      return { committed: true, confidence: 0.8, suggestClipboardPaste: false, strategy: "late", landing: final };
    }
    return final === "unchanged"
      ? untouched
      : { committed: false, confidence: 0, suggestClipboardPaste: false, diverged: true, landing: final };
  } finally {
    if (checkpoint) await undoCheckpoint(ctx);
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
  const root =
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
  };
}

export { getEditorSelection };
