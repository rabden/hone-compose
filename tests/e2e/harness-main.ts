/** MAIN-world helpers for the runner (selection by text, focus). Not part of the product. */
declare global { interface Window { fixture: { target(): HTMLElement } } }
function textNodes(root: Node): Text[] {
  const out: Text[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 3) out.push(n as Text);
    n.childNodes.forEach(walk);
  };
  walk(root);
  return out;
}
function focusTarget() {
  const t = window.fixture.target();
  t.focus();
  return t;
}
(window as unknown as { __harness: unknown }).__harness = {
  focusEnd() {
    const t = focusTarget();
    if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) {
      t.setSelectionRange(t.value.length, t.value.length);
      return true;
    }
    const doc = t.ownerDocument;
    const r = doc.createRange();
    r.selectNodeContents(t);
    r.collapse(false);
    const s = doc.getSelection()!;
    s.removeAllRanges();
    s.addRange(r);
    return true;
  },
  /** Select from the first char of `from` to the last char of `to` (inclusive). */
  selectText(from: string, to: string) {
    const t = focusTarget();
    if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) {
      const s = t.value.indexOf(from);
      const e = t.value.indexOf(to, s) + to.length;
      t.setSelectionRange(s, e);
      return s >= 0;
    }
    const gd = (window as unknown as { gdocsSelect?: (s: number, e: number) => void }).gdocsSelect;
    if (gd) {
      const model = (window as unknown as { fixture: { modelText(): string } }).fixture.modelText();
      const s = model.indexOf(from);
      gd(s, model.indexOf(to, s) + to.length);
      return true;
    }
    const nodes = textNodes(t.closest(".notion-page-content") ?? t);
    const a = nodes.find((n) => n.data.includes(from));
    const b = nodes.find((n) => n.data.includes(to) && (a === n || (a!.compareDocumentPosition(n) & 4)));
    if (!a || !b) return false;
    (a.parentElement?.closest("[contenteditable]") as HTMLElement | null)?.focus();
    const doc = t.ownerDocument;
    const r = doc.createRange();
    r.setStart(a, a.data.indexOf(from));
    r.setEnd(b, b.data.indexOf(to) + to.length);
    const s = doc.getSelection()!;
    s.removeAllRanges();
    s.addRange(r);
    return true;
  },
};
export {};
