/**
 * EditableAdapter: Abstraction layer for different types of rich text editors
 * Supports: input/textarea, contenteditable, Monaco, CodeMirror, ProseMirror, Lexical, etc.
 */

import {
  extractPlainText,
  getEditorSelection,
  offsetFromDomPoint,
  readEditorRange,
  setDomSelectionByOffsets,
} from "./plain-text-dom";
import {
  isDeepActiveElement,
  isGoogleDocsEventTarget,
  isXHost,
  resolveDeepActiveElement,
  resolveEditorRoot,
} from "./editor-detection";
import { GoogleDocsAdapter } from "./google-docs";

export { resolveDeepActiveElement };

/** Map a rect from an element's own (i)frame viewport into the top window's viewport. */
export function toTopViewport(element: Element, rect: DOMRect): DOMRect {
  let x = rect.left;
  let y = rect.top;
  let width = rect.width;
  let height = rect.height;
  let win = element.ownerDocument.defaultView;
  try {
    while (win && win !== window && win.frameElement) {
      const frame = win.frameElement as HTMLElement;
      const fr = frame.getBoundingClientRect();
      const sx = frame.offsetWidth > 0 ? fr.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight > 0 ? fr.height / frame.offsetHeight : 1;
      x = fr.left + (x + frame.clientLeft) * sx;
      y = fr.top + (y + frame.clientTop) * sy;
      width *= sx;
      height *= sy;
      win = frame.ownerDocument.defaultView;
    }
  } catch {
    // cross-origin ancestor: best effort
  }
  return new DOMRect(x, y, width, height);
}

/**
 * Hosts that only forward focus: an <iframe> (TinyMCE, CKEditor 4, Google Docs'
 * input proxy) or a shadow host. Resolve them to the element that really edits.
 */
function resolveFocusHost(element: Element): Element {
  if (isGoogleDocsEventTarget(element)) return element;
  let current: Element = element;
  for (let depth = 0; depth < 8; depth++) {
    const shadow = (current as HTMLElement).shadowRoot;
    if (shadow?.activeElement) {
      current = shadow.activeElement;
      continue;
    }
    if (current.tagName === "IFRAME" || current.tagName === "FRAME") {
      let doc: Document | null;
      try {
        doc = (current as HTMLIFrameElement).contentDocument;
      } catch {
        doc = null;
      }
      if (!doc) break;
      const inner = resolveDeepActiveElement(doc);
      if (inner && inner !== doc.body) {
        current = inner;
        continue;
      }
      if (doc.body?.isContentEditable || doc.designMode === "on") return doc.body;
    }
    break;
  }
  return current;
}
import { isSensitiveField } from "./sensitive-fields";
import {
  notifyEditorChange,
  replaceInContentEditable,
} from "./rich-editor-replace";
import type { TransactionResult } from "./rich-editor-replace";
import {
  assessReplacement,
  expectedTextAfterReplace,
  isCurrentTextTransaction,
  isUnchangedForTransaction,
  landed,
  locateTextSpan,
  normalizeReplacementText,
  preserveEdgeWhitespace,
  type LandingState,
  type TextTransaction,
} from "./transaction-text";

export interface SelectionInfo {
  text: string;
  start: number;
  end: number;
  isSelection: boolean;
}

export interface ReplaceRangeOptions {
  /** Original text at [start, end); used to re-locate the span if indices drifted */
  expectedText?: string;
  /** Full field text when the AI action started */
  fieldSnapshot?: string;
}

export type InferredSelection = {
  text: string;
  start: number;
  end: number;
  isSelection: boolean;
  level: 'selection' | 'sentence' | 'paragraph' | 'field';
};

export interface EditableAdapter {
  /**
   * Get the DOM element this adapter wraps
   */
  getElement(): HTMLElement;

  /**
   * Get all text in the editor (selected or full content)
   */
  getText(): string;

  /**
   * Get current selection info (selected text, range, whether selection exists)
   */
  getSelection(): SelectionInfo;

  /**
   * Replace selected text or full content if no selection
   * @param text - The new text to insert
   * @param selectAll - If true, replace entire content instead of selection
   */
  replaceSelection(text: string, selectAll?: boolean): void | Promise<void>;

  /**
   * Find-and-replace style edit: splice `replacement` into [start, end) only.
   * Returns false if the target span could not be applied safely.
   */
  replaceRange(
    start: number,
    end: number,
    replacement: string,
    options?: ReplaceRangeOptions,
  ): Promise<boolean | TransactionResult>;

  /**
   * Get the bounding rect of the selected text or cursor position
   */
  getCaretRect(): DOMRect;

  /**
   * Focus the editor
   */
  focus(): void;

  /**
   * Notify the editor that content changed (triggers change/input events)
   */
  notifyChange(): void;

  /**
   * Get caret/index position (character offset) within the full text of the editor
   * For inputs/textarea this is selectionStart, for contenteditable this computes
   * the character offset from the start of the element to the caret.
   */
  getCaretIndex(): number;

  /**
   * Programmatically select a character range within the editor (start/end are
   * character offsets within the adapter.getText() string).
   */
  selectRange(start: number, end: number): void;

  /**
   * Snapshot the current selection so it can be restored later.
   * Critical for async operations where DOM may mutate before replacement.
   */
  saveSelection(): unknown;

  /**
   * Restore a previously saved selection snapshot.
   */
  restoreSelection(snapshot: unknown): void;

  /**
   * Clean up any listeners or resources held by this adapter.
   */
  destroy(): void;
}

/**
 * NativeInputAdapter: Handles <input type="text"> and <textarea>
 */
export class NativeInputAdapter implements EditableAdapter {
  private element: HTMLInputElement | HTMLTextAreaElement;

  constructor(element: HTMLInputElement | HTMLTextAreaElement) {
    this.element = element;
  }

  getElement(): HTMLElement {
    return this.element as HTMLElement;
  }

  getText(): string {
    return this.element.value;
  }

  getSelection(): SelectionInfo {
    const start = this.element.selectionStart ?? 0;
    const end = this.element.selectionEnd ?? 0;
    const selectedText = this.element.value.substring(start, end);
    const isSelection = end > start;
    return {
      text: isSelection ? selectedText : this.element.value,
      start,
      end,
      isSelection,
    };
  }

  private selectionMatches(tx: TextTransaction): boolean {
    return this.element.isConnected && isDeepActiveElement(this.element) &&
      isUnchangedForTransaction(tx, this.element.value) &&
      this.element.selectionStart === tx.start && this.element.selectionEnd === tx.end;
  }

  /** Poll until the value landed and stayed, or stopped changing. */
  private async settle(tx: TextTransaction, maxMs = 400): Promise<LandingState> {
    const startedAt = performance.now();
    let last = this.element.value;
    let lastChange = startedAt;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 16));
      const now = performance.now();
      if (this.element.value !== last) {
        last = this.element.value;
        lastChange = now;
      }
      const state = assessReplacement(tx, last);
      const quiet = now - lastChange >= 48;
      if (landed(state) && quiet) return state;
      if (state === "unchanged" && now - startedAt >= maxMs) return state;
      if (state === "diverged" && now - lastChange >= 200) return state;
      if (now - startedAt >= maxMs + 400) return state;
    }
  }

  private async commitViaMainWorld(tx: TextTransaction): Promise<boolean> {
    if (!this.selectionMatches(tx)) return false;
    if (!this.element.id) this.element.id = `hone-input-${crypto.randomUUID()}`;
    this.element.setAttribute("data-hone-target", this.element.id);
    const targetId = this.element.id;
    const requestId = crypto.randomUUID();
    const acknowledged = await new Promise<boolean>((resolve) => {
      const finish = (success: boolean) => {
        clearTimeout(timeout);
        window.removeEventListener("message", handleResult);
        resolve(success);
      };
      const handleResult = (event: MessageEvent) => {
        const data = event.data;
        if (event.source !== window || data?.type !== "HONE_TRANSACTION_RESULT" ||
            data.requestId !== requestId || data.targetId !== targetId) return;
        finish(data.success === true);
      };
      const timeout = setTimeout(() => finish(false), 1500);
      window.addEventListener("message", handleResult);
      window.postMessage({
        type: "HONE_RUN_REACT_INPUT_TRANSACTION", requestId, targetId, ...tx,
      }, "*");
    });
    return acknowledged || landed(await this.settle(tx, 200));
  }

  /** Native value setter + input event, from this world (React's tracker lives in the page world). */
  private commitViaSetter(tx: TextTransaction): void {
    const win = (this.element.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    const proto = this.element.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (!setter || !isUnchangedForTransaction(tx, this.element.value)) return;
    setter.call(this.element, expectedTextAfterReplace(tx));
    const caret = tx.start + tx.replacement.length;
    this.element.setSelectionRange(caret, caret);
    this.element.dispatchEvent(new InputEvent("input", {
      bubbles: true, inputType: "insertReplacementText", data: tx.replacement,
    }));
  }

  async replaceSelection(text: string, selectAll?: boolean): Promise<void> {
    const full = this.element.value;
    const start = selectAll ? 0 : this.element.selectionStart ?? 0;
    const end = selectAll ? full.length : this.element.selectionEnd ?? start;
    await this.replaceRange(start, end, text, {
      expectedText: full.slice(start, end),
      fieldSnapshot: full,
    });
  }

  async replaceRange(
    start: number,
    end: number,
    replacement: string,
    options?: ReplaceRangeOptions,
  ): Promise<TransactionResult> {
    const untouched: TransactionResult = { committed: false, confidence: 0, suggestClipboardPaste: true };
    if (activeNativeInputs.has(this.element)) return untouched;
    replacement = normalizeReplacementText(replacement);
    // A single-line input cannot hold a paragraph break: join paragraphs with a space.
    if (this.element.tagName === "INPUT") replacement = replacement.replace(/[ \t]*\n+[ \t]*/g, " ");
    const full = this.element.value;
    const located = locateTextSpan(full, start, end, options?.expectedText, options?.fieldSnapshot);
    if (!located) return untouched;
    const span = preserveEdgeWhitespace(full, located.start, located.end, replacement);
    const tx: TextTransaction = {
      beforeText: full,
      ...span,
      replacement,
      expectedSlice: full.slice(span.start, span.end),
    };
    if (tx.expectedSlice === replacement) {
      return { committed: true, confidence: 1, suggestClipboardPaste: false, strategy: "noop", landing: "exact" };
    }
    if (!isCurrentTextTransaction(tx, full)) return untouched;

    activeNativeInputs.add(this.element);
    const done = (state: LandingState, strategy: string): TransactionResult => {
      this.element.dispatchEvent(new Event("change", { bubbles: true }));
      return { committed: true, confidence: state === "reflowed" ? 0.8 : 0.95, suggestClipboardPaste: false, strategy, landing: state };
    };
    try {
      this.element.focus({ preventScroll: true });
      this.element.setSelectionRange(tx.start, tx.end);
      if (!this.selectionMatches(tx)) return untouched;

      // 1. Native editing command: keeps the browser undo stack (Ctrl+Z restores).
      let ok = false;
      try {
        ok = replacement.length > 0
          ? this.element.ownerDocument.execCommand("insertText", false, replacement)
          : this.element.ownerDocument.execCommand("delete", false);
      } catch {
        ok = false;
      }
      let state = await this.settle(tx, ok ? 400 : 32);
      if (landed(state)) return done(state, "execCommand");
      if (state === "diverged") {
        // The page rewrote our edit (mask, maxlength, formatter). Roll back and use the setter.
        try { this.element.ownerDocument.execCommand("undo", false); } catch { /* ignore */ }
        state = await this.settle(tx, 150);
        if (state !== "unchanged") {
          return { committed: false, confidence: 0, suggestClipboardPaste: false, diverged: true, strategy: "execCommand", landing: state };
        }
      }

      // 2. React/Vue-controlled fields that ignored the command: page-world setter
      //    (resets React's value tracker), then this-world setter.
      this.element.focus({ preventScroll: true });
      this.element.setSelectionRange(tx.start, tx.end);
      if (this.selectionMatches(tx) && await this.commitViaMainWorld(tx)) {
        state = await this.settle(tx, 200);
        if (landed(state)) return done(state, "main-world-setter");
      }
      if (isUnchangedForTransaction(tx, this.element.value)) {
        this.commitViaSetter(tx);
        state = await this.settle(tx, 300);
        if (landed(state)) return done(state, "setter");
      }
      state = assessReplacement(tx, this.element.value);
      return state === "unchanged"
        ? untouched
        : { committed: false, confidence: 0, suggestClipboardPaste: false, diverged: true, landing: state };
    } catch {
      return assessReplacement(tx, this.element.value) === "unchanged"
        ? untouched
        : { committed: false, confidence: 0, suggestClipboardPaste: false, diverged: true };
    } finally {
      activeNativeInputs.delete(this.element);
    }
  }

  getCaretRect(): DOMRect {
    const elRect = this.element.getBoundingClientRect();
    const idx = this.element.selectionStart ?? 0;
    const cs = getComputedStyle(this.element);
    const padLeft = parseFloat(cs.paddingLeft) || 0;
    const padTop = parseFloat(cs.paddingTop) || 0;

    if (idx === 0) {
      return toTopViewport(
        this.element,
        new DOMRect(
          elRect.left + padLeft - this.element.scrollLeft,
          elRect.top + padTop - this.element.scrollTop,
          0,
          parseFloat(cs.lineHeight) || elRect.height,
        ),
      );
    }

    let mirror = _inputCaretMirror;
    if (!mirror) {
      mirror = document.createElement('div');
      mirror.style.cssText = 'position:fixed;top:-9999px;left:-9999px;overflow:hidden;visibility:hidden';
      _inputCaretMirror = mirror;
      document.body.appendChild(mirror);
    }

    const isTextarea = this.element.tagName === "TEXTAREA";
    mirror.style.font = cs.font;
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize = cs.fontSize;
    mirror.style.fontWeight = cs.fontWeight;
    mirror.style.fontStyle = cs.fontStyle;
    mirror.style.fontVariant = cs.fontVariant;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.wordSpacing = cs.wordSpacing;
    mirror.style.width = isTextarea ? `${elRect.width - padLeft - (parseFloat(cs.paddingRight) || 0)}px` : 'auto';
    mirror.style.whiteSpace = isTextarea ? 'pre-wrap' : 'pre';

    const textBefore = this.element.value.slice(0, idx);
    mirror.textContent = textBefore;

    if (isTextarea) {
      mirror.style.position = 'fixed';
      mirror.style.top = `${elRect.top}px`;
      mirror.style.left = `${elRect.left}px`;
      mirror.style.height = 'auto';
      const lineHeight = parseFloat(cs.lineHeight) || 16;
      const lines = textBefore.split('\n');
      const y = elRect.top + padTop + (lines.length - 1) * lineHeight - this.element.scrollTop;

      const lastLine = lines[lines.length - 1] || '';
      const span = document.createElement('span');
      span.textContent = lastLine;
      mirror.textContent = '';
      mirror.appendChild(span);
      const x = elRect.left + padLeft + span.offsetWidth - this.element.scrollLeft;

      return toTopViewport(this.element, new DOMRect(x, y, 0, lineHeight));
    }

    const x = elRect.left + padLeft + mirror.offsetWidth - this.element.scrollLeft;
    return toTopViewport(
      this.element,
      new DOMRect(x, elRect.top + padTop - this.element.scrollTop, 0, parseFloat(cs.lineHeight) || elRect.height),
    );
  }

  focus(): void {
    this.element.focus();
  }

  notifyChange(): void {
    this.element.dispatchEvent(new Event('input', { bubbles: true }));
    this.element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  getCaretIndex(): number {
    return this.element.selectionStart ?? 0;
  }

  selectRange(start: number, end: number): void {
    this.element.setSelectionRange(start, end);
    this.element.focus();
  }

  saveSelection(): { start: number; end: number } {
    return {
      start: this.element.selectionStart ?? 0,
      end: this.element.selectionEnd ?? 0,
    };
  }

  restoreSelection(snapshot: unknown): void {
    const { start, end } = snapshot as { start: number; end: number };
    this.element.setSelectionRange(start, end);
  }

  destroy(): void {
    // Nothing to clean up for native inputs
  }
}

const activeNativeInputs = new WeakSet<HTMLElement>();
let _inputCaretMirror: HTMLDivElement | null = null;

/**
 * ContentEditableAdapter: Handles contenteditable divs and elements
 * Works with: Gmail, Notion, Twitter, Discord, Slack, LinkedIn, etc.
 */
export class ContentEditableAdapter implements EditableAdapter {
  private element: HTMLElement;

  constructor(element: HTMLElement) {
    this.element = element;
  }

  getElement(): HTMLElement {
    return this.element;
  }

  getText(): string {
    return extractPlainText(this.element);
  }

  getSelection(): SelectionInfo {
    const fullText = this.getText();
    const range = readEditorRange(this.element);
    if (range) {
      if (this.element.contains(range.startContainer) && this.element.contains(range.endContainer)) {
        const start = this.getOffsetAtPoint(range.startContainer, range.startOffset);
        const end = this.getOffsetAtPoint(range.endContainer, range.endOffset);
        const s = Math.min(start, end);
        const e = Math.max(start, end);
        return {
          text: e > s ? fullText.slice(s, e) : fullText,
          start: s,
          end: e,
          isSelection: e > s,
        };
      }
    }

    const caret = this.getCaretIndex();
    return {
      text: fullText,
      start: caret,
      end: caret,
      isSelection: false,
    };
  }

  private getOffsetAtPoint(node: Node, offset: number): number {
    return offsetFromDomPoint(this.element, node, offset);
  }

  replaceSelection(text: string, selectAll?: boolean): void {
    const full = this.getText();

    if (selectAll) {
      replaceInContentEditable(this.element, 0, full.length, text);
      return;
    }

    const sel = this.getSelection();
    if (sel.end > sel.start) {
      replaceInContentEditable(
        this.element,
        sel.start,
        sel.end,
        text,
        { expectedText: sel.text },
      );
      return;
    }

    const caret = this.getCaretIndex();
    replaceInContentEditable(this.element, caret, caret, text);
  }

  async replaceRange(
    start: number,
    end: number,
    replacement: string,
    options?: ReplaceRangeOptions,
  ): Promise<TransactionResult> {
    return await replaceInContentEditable(this.element, start, end, replacement, {
      expectedText: options?.expectedText,
      fieldSnapshot: options?.fieldSnapshot,
    });
  }

  getCaretRect(): DOMRect {
    const live = readEditorRange(this.element);
    if (live && this.element.contains(live.startContainer)) {
      const range = this.element.ownerDocument.createRange();
      try {
        range.setStart(live.startContainer, live.startOffset);
        range.setEnd(live.endContainer, live.endOffset);
        const rects = range.getClientRects();
        if (rects.length > 0) {
          const rect = rects[0];
          // Accept rects with valid position even if dimensions are zero
          if (rect.left !== 0 || rect.top !== 0 || rect.width !== 0 || rect.height !== 0) {
            return toTopViewport(this.element, rect);
          }
        }
      } catch {
        // fall through
      }
    }

    // Fallback to element's bounding rect
    return toTopViewport(this.element, this.element.getBoundingClientRect());
  }

  focus(): void {
    this.element.focus();
  }

  notifyChange(): void {
    notifyEditorChange(this.element);
  }

  getCaretIndex(): number {
    const range = readEditorRange(this.element);
    if (!range || !this.element.contains(range.startContainer)) {
      return 0;
    }

    return offsetFromDomPoint(
      this.element,
      range.startContainer,
      range.startOffset,
    );
  }

  selectRange(startIndex: number, endIndex: number): void {
    setDomSelectionByOffsets(
      this.element,
      Math.max(0, startIndex),
      Math.max(0, endIndex),
    );
  }

  saveSelection(): { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number } | null {
    const range = readEditorRange(this.element);
    if (!range) return null;
    return {
      startContainer: range.startContainer,
      startOffset: range.startOffset,
      endContainer: range.endContainer,
      endOffset: range.endOffset,
    };
  }

  restoreSelection(snapshot: unknown): void {
    const range = snapshot as { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number } | null;
    if (!range) return;
    const sel = getEditorSelection(this.element);
    if (!sel) return;
    try {
      sel.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset);
    } catch {
      // nodes were re-rendered away
    }
  }

  destroy(): void {
    // Nothing to clean up for contenteditable adapters
  }
}

// --- Selection inference helpers ---

/**
 * Resolve the exact character span to send to AI and replace afterward.
 */
export function resolveReplacementSpan(
  adapter: EditableAdapter,
  override?: Pick<InferredSelection, 'text' | 'start' | 'end' | 'level'>,
): InferredSelection {
  if (override) {
    const start = override.start;
    const end = override.end;
    const fullText = adapter.getText();
    const text =
      end > start ? fullText.substring(start, end) : override.text;
    return {
      text,
      start,
      end,
      isSelection: override.level === 'selection',
      level: override.level,
    };
  }

  const selection = adapter.getSelection();
  const fullText = adapter.getText();

  if (selection.isSelection && selection.end > selection.start) {
    return {
      text: fullText.substring(selection.start, selection.end),
      start: selection.start,
      end: selection.end,
      isSelection: true,
      level: 'selection',
    };
  }

  if (selection.isSelection && selection.text.length > 0) {
    const idx = fullText.indexOf(selection.text);
    if (idx !== -1) {
      return {
        text: selection.text,
        start: idx,
        end: idx + selection.text.length,
        isSelection: true,
        level: 'selection',
      };
    }
  }

  return inferSelection(adapter);
}

function findSentenceBoundaries(text: string, index: number): { start: number; end: number } {
  // Split into sentences using a simple regex; preserves punctuation
  const regex = /[^.!?]+[.!?]*/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const s = match.index;
    const e = match.index + match[0].length;
    if (index >= s && index <= e) {
      return { start: s, end: e };
    }
  }

  // Fallback: use the current line (split by newline)
  const before = text.lastIndexOf('\n', Math.max(0, index - 1));
  const after = text.indexOf('\n', index);
  return { start: before === -1 ? 0 : before + 1, end: after === -1 ? text.length : after };
}

function findParagraphBoundaries(text: string, index: number): { start: number; end: number } {
  const lines = text.split('\n');
  let pos = 0;
  let lineIndex: number;
  for (lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const start = pos;
    const end = pos + line.length;
    if (index >= start && index <= end) break;
    pos = end + 1; // account for newline
  }

  if (lineIndex >= lines.length) {
    return { start: 0, end: text.length };
  }

  let startLine = lineIndex;
  while (startLine > 0 && lines[startLine - 1].trim() !== '') startLine--;
  let endLine = lineIndex;
  while (endLine < lines.length - 1 && lines[endLine + 1].trim() !== '') endLine++;

  let startIdx = 0;
  for (let i = 0; i < startLine; i++) startIdx += lines[i].length + 1;
  let endIdx = startIdx;
  for (let i = startLine; i <= endLine; i++) {
    endIdx += lines[i].length;
    if (i < endLine) endIdx += 1;
  }

  return { start: startIdx, end: endIdx };
}

export function inferSelection(adapter: EditableAdapter): InferredSelection {
  const current = adapter.getSelection();
  const fullText = adapter.getText() || '';

  if (current.isSelection && current.text.trim().length > 0) {
    if (current.end > current.start) {
      return {
        text: fullText.substring(current.start, current.end),
        start: current.start,
        end: current.end,
        isSelection: true,
        level: 'selection',
      };
    }
    const idx = fullText.indexOf(current.text);
    if (idx !== -1) {
      return {
        text: current.text,
        start: idx,
        end: idx + current.text.length,
        isSelection: true,
        level: 'selection',
      };
    }
  }

  const caret = adapter.getCaretIndex() ?? 0;

  // Try sentence
  const sentence = findSentenceBoundaries(fullText, caret);
  const sentenceText = fullText.substring(sentence.start, sentence.end);
  if (sentenceText.trim().length > 0 && sentenceText.trim().length < fullText.trim().length) {
    return { text: sentenceText, start: sentence.start, end: sentence.end, isSelection: false, level: 'sentence' };
  }

  // Try paragraph
  const paragraph = findParagraphBoundaries(fullText, caret);
  const paragraphText = fullText.substring(paragraph.start, paragraph.end);
  if (paragraphText.trim().length > 0 && paragraphText.trim().length < fullText.trim().length) {
    return { text: paragraphText, start: paragraph.start, end: paragraph.end, isSelection: false, level: 'paragraph' };
  }

  // Fallback to whole field
  return { text: fullText, start: 0, end: fullText.length, isSelection: false, level: 'field' };
}

/**
 * Compute inference options for different levels (selection, sentence, paragraph, field)
 * Returns an object containing each option and a chosen "best" option
 */
export function computeInferenceOptions(adapter: EditableAdapter) {
  const fullText = adapter.getText() || '';
  const current = adapter.getSelection();
  const caret = adapter.getCaretIndex() ?? 0;

  const selectionOpt =
    current.isSelection && current.end > current.start
      ? {
          text: fullText.substring(current.start, current.end),
          start: current.start,
          end: current.end,
          isSelection: true,
          level: 'selection' as const,
        }
      : current.isSelection && current.text.trim().length > 0
        ? (() => {
            const idx = fullText.indexOf(current.text);
            if (idx === -1) return undefined;
            return {
              text: current.text,
              start: idx,
              end: idx + current.text.length,
              isSelection: true,
              level: 'selection' as const,
            };
          })()
        : undefined;

  const paragraphBounds = findParagraphBoundaries(fullText, caret);
  const paragraphOpt = {
    text: fullText.substring(paragraphBounds.start, paragraphBounds.end),
    start: paragraphBounds.start,
    end: paragraphBounds.end,
    isSelection: false,
    level: 'paragraph' as const,
  };

  const fieldOpt = {
    text: fullText,
    start: 0,
    end: fullText.length,
    isSelection: false,
    level: 'field' as const,
  };

  // Choose best: prefer explicit selection, else the whole field.
  // Paragraph remains available through the scope switcher, but defaulting to it
  // silently sends/applies only part of multi-paragraph input.
  let best: InferredSelection = fieldOpt;
  if (selectionOpt) best = selectionOpt;

  return {
    selection: selectionOpt,
    paragraph: paragraphOpt,
    field: fieldOpt,
    best,
  };
}

/**
 * Resolve the editor root for Lexical/Slate/nested contenteditables.
 */
export function resolveContentEditableRoot(
  element: HTMLElement,
): HTMLElement | null {
  const lexical = element.closest(
    '[data-lexical-editor="true"]',
  ) as HTMLElement | null;
  if (lexical) return lexical;

  const slate = element.closest(
    '[data-slate-editor="true"]',
  ) as HTMLElement | null;
  if (slate) return slate;

  let node: HTMLElement | null = element.isContentEditable
    ? element
    : element.closest(
        '[contenteditable="true"], [contenteditable=""]',
      ) as HTMLElement | null;

  if (!node) return null;

  const ce = node.getAttribute("contenteditable");
  if (ce !== "true" && ce !== "") return null;

  while (node.parentElement?.isContentEditable) {
    node = node.parentElement;
  }

  return node;
}

/**
 * SlateAdapter: Handles Slate.js editors
 */
export class SlateAdapter extends ContentEditableAdapter {}

/**
 * LexicalAdapter: Handles Lexical editors
 */
export class LexicalAdapter extends ContentEditableAdapter {}

/**
 * ProseMirrorAdapter: Handles ProseMirror editors
 */
export class ProseMirrorAdapter extends ContentEditableAdapter {}

/**
 * TwitterAdapter: Handles Twitter/X's custom editor
 */
export class TwitterAdapter extends ContentEditableAdapter {}

/**
 * DraftJSAdapter: Handles general Facebook Draft.js editors
 */
export class DraftJSAdapter extends ContentEditableAdapter {}

/**
 * Detect and create the appropriate adapter for an element
 * @param element - The element to adapt
 * @returns An EditableAdapter instance, or null if not adaptable
 */
export function createAdapter(element: Element | null): EditableAdapter | null {
  if (!element) return null;
  if (isGoogleDocsEventTarget(element)) return GoogleDocsAdapter.create(element);
  element = resolveFocusHost(element);
  if (isGoogleDocsEventTarget(element)) return GoogleDocsAdapter.create(element);

  // Secrets never leave the page: Hone must not adapt password, payment,
  // or one-time-code fields (dot, menu, and shortcuts stay fully disabled).
  if (isSensitiveField(element)) return null;

  // Native input/textarea
  const tag = element.tagName.toLowerCase();
  if (tag === 'textarea') {
    return new NativeInputAdapter(element as HTMLTextAreaElement);
  }
  if (tag === 'input') {
    const type = (element as HTMLInputElement).type?.toLowerCase() || 'text';
    if (['text', 'search', 'url', 'tel', 'email'].includes(type)) {
      return new NativeInputAdapter(element as HTMLInputElement);
    }
  }

  const el = element as HTMLElement;
  const root = resolveEditorRoot(el);

  if (
    isXHost() &&
    (el.isContentEditable ||
      el.closest('[contenteditable="true"], [contenteditable=""]') ||
      el.closest('[data-testid^="tweetTextarea"]'))
  ) {
    return new TwitterAdapter(root);
  }

  // Detect Draft.js editors globally
  if (root.closest('.DraftEditor-root') || root.querySelector('.DraftEditor-root')) {
    return new DraftJSAdapter(root);
  }

  if (root.closest('[data-lexical-editor="true"]')) {
    return new LexicalAdapter(root);
  }
  if (root.closest('[data-slate-editor="true"]')) {
    return new SlateAdapter(root);
  }
  if (root.closest('.ProseMirror')) {
    return new ProseMirrorAdapter(root);
  }

  if (
    el.isContentEditable ||
    el.closest('[contenteditable="true"], [contenteditable=""]')
  ) {
    return new ContentEditableAdapter(root);
  }

  return null;
}

/**
 * Check if an element is editable (can create an adapter for it)
 */
export function isEditableElement(element: Element | null): boolean {
  return createAdapter(element) !== null;
}

// ── Active Context Resolver ──

export interface ActiveContext {
  /** Distinguishes a raw text selection vs a focused editable input */
  type: 'input' | 'selection';
  /** Adapter when inside an editable element; null for read-only selections */
  adapter: EditableAdapter | null;
  /** The text (selection text for 'selection' type, selected/full text for 'input') */
  text: string;
  /** Bounding rect to anchor the menu near (caret, selection, or input) */
  rect: DOMRect;
}

/**
 * Resolve the current editing context from the page state.
 *
 * Priority:
 *  1. Text selection anywhere (even outside editables)
 *  2. Focused editable element (input, textarea, contenteditable)
 *
 * Returns null when nothing useful is active.
 */
export function resolveActiveContext(): ActiveContext | null {
  const sel = window.getSelection();

  // 1 — Text selection anywhere on the page
  if (sel && sel.rangeCount > 0 && sel.toString().trim()) {
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect() || range.getClientRects()?.[0];
    if (rect && rect.width > 0 && rect.height > 0) {
      // Check whether the selection lives inside an editable element
      const container = range.commonAncestorContainer;
      const editableEl = container?.nodeType === Node.ELEMENT_NODE
        ? (container as Element).closest('textarea, input, [contenteditable], [contenteditable=""]')
        : container?.parentElement?.closest('textarea, input, [contenteditable], [contenteditable=""]');

      // Secrets never leave the page: ignore selections inside sensitive inputs
      if (editableEl && isSensitiveField(editableEl)) return null;

      const adapter = editableEl ? createAdapter(editableEl) : null;

      return {
        type: 'selection',
        adapter,
        text: sel.toString(),
        rect,
      };
    }
  }

  // 2 — Focused editable element (through shadow roots and same-origin iframes)
  const active = resolveDeepActiveElement();
  if (active && isEditableElement(active)) {
    const adapter = createAdapter(active);
    if (adapter) {
      const selection = adapter.getSelection();
      return {
        type: 'input',
        adapter,
        text: selection.text || adapter.getText(),
        rect: adapter.getCaretRect(),
      };
    }
  }

  return null;
}
