/**
 * Google Docs adapter.
 *
 * Docs paints the document on a <canvas>: the text is not in the DOM and Docs ignores
 * DOM edits. All input goes through a hidden same-origin `iframe.docs-texteventtarget-iframe`
 * holding a contenteditable "input proxy". Mature integrations (Zotero's Docs plugin,
 * several published writing extensions) drive Docs exactly there:
 *   - read:  a synthetic `copy` on the proxy; Docs' copy handler serializes the current
 *            selection into event.clipboardData (our own DataTransfer — the system
 *            clipboard is never touched)
 *   - write: a synthetic `paste` carrying text/plain; Docs inserts it at the selection,
 *            turning "\n" into real paragraphs, as one undo step
 *   - never execCommand: Docs swallows proxy DOM edits (returns true, changes nothing)
 * Only the current selection is addressable, so the adapter is selection-scoped.
 */

import type { EditableAdapter, ReplaceRangeOptions, SelectionInfo } from "./adapters";
import type { TransactionResult } from "./transaction-engine";
import { canonicalizeSpaces, normalizeReplacementText } from "./transaction-text";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GoogleDocsAdapter implements EditableAdapter {
  private frame: HTMLIFrameElement;

  private constructor(frame: HTMLIFrameElement) {
    this.frame = frame;
  }

  static create(frame: HTMLIFrameElement): GoogleDocsAdapter | null {
    try {
      return frame.contentDocument ? new GoogleDocsAdapter(frame) : null;
    } catch {
      return null;
    }
  }

  /** Where Docs listens: the proxy contenteditable (body's first child), else body. */
  private target(): HTMLElement | null {
    const doc = this.frame.contentDocument;
    if (!doc) return null;
    return doc.querySelector<HTMLElement>('[contenteditable="true"], [contenteditable=""]') ??
      (doc.body?.firstElementChild as HTMLElement | null) ?? doc.body;
  }

  private win(): Window & typeof globalThis {
    return (this.frame.contentWindow ?? window) as Window & typeof globalThis;
  }

  /** Current Docs selection as plain text ("" when the selection is collapsed). */
  readSelectedText(): string {
    const target = this.target();
    if (!target) return "";
    const win = this.win();
    try {
      const dt = new win.DataTransfer();
      const event = new win.ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: dt });
      target.dispatchEvent(event);
      const text = dt.getData("text/plain");
      if (text) return normalizeReplacementText(text).replace(/\u200b/g, "");
    } catch {
      // fall through
    }
    // Older Docs builds mirror the selection into the proxy for accessibility.
    return normalizeReplacementText(target.innerText ?? "").replace(/\u200b/g, "");
  }

  getElement(): HTMLElement {
    return this.frame;
  }

  getText(): string {
    return this.readSelectedText();
  }

  getSelection(): SelectionInfo {
    const text = this.readSelectedText();
    return { text, start: 0, end: text.length, isSelection: text.length > 0 };
  }

  replaceSelection(text: string): Promise<void> {
    const current = this.readSelectedText();
    return this.replaceRange(0, current.length, text, { expectedText: current, fieldSnapshot: current }).then(() => undefined);
  }

  private caretSignature(): string {
    const doc = this.frame.ownerDocument;
    const caret = doc.querySelector(".kix-cursor-caret");
    const r = caret?.getBoundingClientRect();
    const selections = doc.querySelectorAll(".kix-canvas-tile-selection rect, .kix-canvas-tile-selection > *").length;
    return r ? `${Math.round(r.left)}:${Math.round(r.top)}:${selections}` : `none:${selections}`;
  }

  async replaceRange(
    start: number,
    end: number,
    replacement: string,
    options?: ReplaceRangeOptions,
  ): Promise<TransactionResult> {
    const untouched: TransactionResult = { committed: false, confidence: 0, suggestClipboardPaste: true };
    const target = this.target();
    if (!target) return untouched;
    const snapshot = options?.fieldSnapshot ?? "";
    let text = normalizeReplacementText(replacement);
    // Docs can only replace its whole live selection.
    const current = this.readSelectedText();
    if (!current || canonicalizeSpaces(current) !== canonicalizeSpaces(snapshot)) return untouched;
    const head = snapshot.slice(0, start);
    const tail = snapshot.slice(end);
    // Keep the paragraph break a triple-click selected; trimmed AI output would merge paragraphs.
    const lead = /^\s*/.exec(snapshot.slice(start, end))?.[0] ?? "";
    const trail = /\s*$/.exec(snapshot.slice(start, end))?.[0] ?? "";
    if (snapshot.slice(start, end).trim()) {
      if (!/^\s/.test(text)) text = lead + text;
      if (!/\s$/.test(text)) text = text + trail;
    }
    text = head + text + tail;
    if (canonicalizeSpaces(text) === canonicalizeSpaces(current)) {
      return { committed: true, confidence: 1, suggestClipboardPaste: false, strategy: "noop" };
    }

    const before = this.caretSignature();
    target.focus({ preventScroll: true });
    const win = this.win();
    const dt = new win.DataTransfer();
    dt.setData("text/plain", text);
    const event = new win.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
    target.dispatchEvent(event);

    // Docs applies the paste on a later tick. Evidence it landed: the selection is gone
    // (a copy now yields nothing) and the painted caret moved.
    for (let waited = 0; waited < 1500; waited += 50) {
      await sleep(50);
      const selected = this.readSelectedText();
      const moved = this.caretSignature() !== before;
      if (!selected && (moved || event.defaultPrevented)) {
        return { committed: true, confidence: moved ? 0.85 : 0.6, suggestClipboardPaste: false, strategy: "gdocs-paste", landing: "equivalent" };
      }
    }
    // Selection still intact: Docs ignored the paste, so a manual Ctrl+V is safe.
    return canonicalizeSpaces(this.readSelectedText()) === canonicalizeSpaces(current)
      ? untouched
      : { committed: false, confidence: 0, suggestClipboardPaste: false, diverged: true };
  }

  getCaretRect(): DOMRect {
    const doc = this.frame.ownerDocument;
    const rects = Array.from(doc.querySelectorAll(".kix-canvas-tile-selection rect, .kix-canvas-tile-selection > *"))
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0);
    if (rects.length) {
      const left = Math.min(...rects.map((r) => r.left));
      const top = Math.min(...rects.map((r) => r.top));
      const right = Math.max(...rects.map((r) => r.right));
      const bottom = Math.max(...rects.map((r) => r.bottom));
      return new DOMRect(left, top, right - left, bottom - top);
    }
    const caret = doc.querySelector(".kix-cursor-caret")?.getBoundingClientRect();
    if (caret && (caret.width || caret.height)) return caret;
    const editor = doc.querySelector(".kix-appview-editor")?.getBoundingClientRect();
    return editor ?? this.frame.getBoundingClientRect();
  }

  focus(): void {
    this.target()?.focus({ preventScroll: true });
  }

  notifyChange(): void {}

  getCaretIndex(): number {
    return 0;
  }

  selectRange(): void {}

  saveSelection(): null {
    return null;
  }

  restoreSelection(): void {
    this.focus();
  }

  destroy(): void {}
}
