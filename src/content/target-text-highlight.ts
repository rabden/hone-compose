/**
 * Highlights the active AI target span on the actual text (not overlay boxes).
 * - contenteditable: CSS Custom Highlight API (::highlight)
 * - input/textarea: native selection + per-field ::selection CSS
 * Loading shimmer is handled separately in highlight-shimmer.tsx
 */

import { domRangePoints } from "./plain-text-dom";
import { getAdaptiveHighlightColors } from "./span-geometry";
import type { EditableAdapter } from "./adapters";

export type TargetHighlightMode = "idle" | "loading";

const STYLE_ID = "hone-text-highlight-styles";
const HIGHLIGHT_NAME = "hone-target";
const FIELD_ATTR = "data-hone-highlight-field";

let fieldCounter = 0;
let activeFieldId: string | null = null;
let activeNativeEl: HTMLInputElement | HTMLTextAreaElement | null = null;

function supportsCssHighlights(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS;
}

function injectGlobalStyles(doc: Document = document) {
  if (doc.getElementById(STYLE_ID)) return;

  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    ::highlight(${HIGHLIGHT_NAME}) {
      background-color: var(--hone-hl-bg, rgba(253, 224, 71, 0.78));
      color: inherit;
    }
  `;
  (doc.head ?? doc.documentElement).appendChild(style);
}

let cssVarDoc: Document = document;

function setHighlightCssVar(element: HTMLElement) {
  const { idle } = getAdaptiveHighlightColors(element);
  cssVarDoc = element.ownerDocument;
  cssVarDoc.documentElement.style.setProperty("--hone-hl-bg", idle);
}

function clearHighlightCssVar() {
  cssVarDoc.documentElement.style.removeProperty("--hone-hl-bg");
}

function createRange(root: HTMLElement, start: number, end: number): Range | null {
  try {
    const { from, to } = domRangePoints(root, Math.max(0, start), Math.max(0, end));
    const range = root.ownerDocument.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    return range;
  } catch {
    return null;
  }
}

function applyCssHighlight(
  root: HTMLElement,
  start: number,
  end: number,
): boolean {
  if (!supportsCssHighlights()) return false;

  const range = createRange(root, start, end);
  if (!range || range.collapsed) return false;

  const view = (root.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
  view.CSS.highlights.set(HIGHLIGHT_NAME, new view.Highlight(range));
  highlightedDoc = root.ownerDocument;
  return true;
}

let highlightedDoc: Document | null = null;

function clearCssHighlights() {
  if (!supportsCssHighlights()) return;
  CSS.highlights.delete(HIGHLIGHT_NAME);
  const view = highlightedDoc?.defaultView;
  if (view && highlightedDoc !== document) view.CSS.highlights.delete(HIGHLIGHT_NAME);
  highlightedDoc = null;
}

function tagNativeField(
  el: HTMLInputElement | HTMLTextAreaElement,
): string {
  let id = el.getAttribute(FIELD_ATTR);
  if (!id) {
    id = `hone-hl-${++fieldCounter}`;
    el.setAttribute(FIELD_ATTR, id);
  }
  return id;
}

function injectFieldSelectionStyles(
  doc: Document,
  fieldId: string,
  idle: string,
) {
  const fieldStyleId = `${STYLE_ID}-${fieldId}`;
  let style = doc.getElementById(fieldStyleId) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement("style");
    style.id = fieldStyleId;
    (doc.head ?? doc.documentElement).appendChild(style);
  }

  style.textContent = `
    [${FIELD_ATTR}="${fieldId}"]::selection {
      background-color: var(--hone-hl-bg, ${idle}) !important;
      color: inherit;
    }
  `;
}

function removeFieldSelectionStyles(doc: Document | null, fieldId: string | null) {
  if (!doc || !fieldId) return;
  doc.getElementById(`${STYLE_ID}-${fieldId}`)?.remove();
}

let activeNativeDoc: Document | null = null;

function applyNativeSelectionHighlight(
  el: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
) {
  const fieldId = tagNativeField(el);
  activeFieldId = fieldId;
  activeNativeEl = el;
  activeNativeDoc = el.ownerDocument;

  const { idle } = getAdaptiveHighlightColors(el);
  injectFieldSelectionStyles(el.ownerDocument, fieldId, idle);

  el.classList.remove("hone-hl-loading");
  el.focus({ preventScroll: true });
  el.setSelectionRange(start, end);
}

function clearNativeSelectionHighlight() {
  if (activeNativeEl) {
    activeNativeEl.classList.remove("hone-hl-loading");
  }
  removeFieldSelectionStyles(activeNativeDoc, activeFieldId);
  activeFieldId = null;
  activeNativeEl = null;
  activeNativeDoc = null;
}

export function clearTargetTextHighlight() {
  clearHighlightCssVar();
  clearCssHighlights();
  clearNativeSelectionHighlight();
}

export function applyTargetTextHighlight(
  adapter: EditableAdapter,
  start: number,
  end: number,
  _mode: TargetHighlightMode = "idle",
): void {
  void _mode;
  clearTargetTextHighlight();

  const s = Math.max(0, Math.min(start, end));
  const e = Math.max(s, end);
  if (e <= s) return;

  const el = adapter.getElement();
  injectGlobalStyles(el.ownerDocument);
  setHighlightCssVar(el);

  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    applyNativeSelectionHighlight(el as HTMLInputElement | HTMLTextAreaElement, s, e);
    return;
  }

  if (applyCssHighlight(el, s, e)) {
    return;
  }

  try {
    adapter.selectRange(s, e);
  } catch {
    /* ignore */
  }
}

export function getHighlightFieldTheme(
  adapter: EditableAdapter,
): boolean {
  return getAdaptiveHighlightColors(adapter.getElement()).onDarkField;
}
