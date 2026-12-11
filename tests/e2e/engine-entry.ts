/**
 * Runs in an ISOLATED world (like the real content script). Drives the real adapter
 * code path the app uses: createAdapter(active element) -> computeInferenceOptions ->
 * replaceRange(span, text, { expectedText, fieldSnapshot }).
 */
import * as adapters from "@engine/adapters";

type Span = { text: string; start: number; end: number; level: string };
type AnyAdapters = typeof adapters & {
  resolveDeepActiveElement?: () => Element | null;
};
const api = adapters as AnyAdapters;
let state: { adapter: adapters.EditableAdapter; span: Span; snapshot: string } | null = null;

function activeElement(): Element | null {
  if (api.resolveDeepActiveElement) return api.resolveDeepActiveElement();
  return document.activeElement;
}

(globalThis as unknown as { __hone: unknown }).__hone = {
  capture() {
    const el = activeElement();
    const adapter = api.createAdapter(el);
    if (!adapter) return { ok: false, reason: `no adapter for ${el?.tagName}` };
    const opts = api.computeInferenceOptions(adapter);
    const best = opts.best;
    state = { adapter, span: { text: best.text, start: best.start, end: best.end, level: best.level }, snapshot: adapter.getText() };
    return { ok: true, adapter: adapter.constructor.name, span: state.span, snapshot: state.snapshot };
  },
  async apply(text: string) {
    if (!state) return { ok: false, reason: "not captured" };
    const t0 = performance.now();
    let raw: unknown;
    let error: string | undefined;
    try {
      raw = await state.adapter.replaceRange(state.span.start, state.span.end, text, {
        expectedText: state.span.text, fieldSnapshot: state.snapshot,
      });
    } catch (e) {
      error = String(e);
    }
    const result = typeof raw === "boolean"
      ? { committed: raw, suggestClipboardPaste: false, confidence: raw ? 1 : 0 }
      : (raw as { committed: boolean; suggestClipboardPaste: boolean; confidence: number } | undefined);
    let caret = -1;
    try { caret = state.adapter.getCaretIndex(); } catch { /* ignore */ }
    return {
      ok: true, error, result, ms: Math.round(performance.now() - t0),
      after: state.adapter.getText(), caret, expectedCaret: state.span.start + text.length,
    };
  },
};
