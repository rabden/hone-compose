import { register } from "./common";
/**
 * Google Docs mock (kix). The document is painted on a <canvas>; its text is NOT in the DOM.
 * Input arrives through a hidden same-origin `iframe.docs-texteventtarget-iframe` holding a
 * contenteditable "input proxy". Behaviour modelled on public reports from extensions that
 * integrate with live Docs (Zotero, Segue, Paste Typer):
 *   - synthetic `paste` (text/plain) on the proxy inserts at the selection, "\n" = new paragraph
 *   - `document.execCommand('insertText')` does nothing to the document (text typed into the
 *     proxy is swallowed and the proxy cleared)
 *   - `copy` on the proxy fills event.clipboardData with the selected text
 *   - keydown on the proxy drives navigation (Ctrl+A, Ctrl+Z, Backspace)
 *   - the caret is a DOM element `.kix-cursor-caret`, selection rects are `.kix-canvas-tile-selection`
 */
let paras: string[] = [""];
let sel = { start: 0, end: 0 };
const undo: Array<{ paras: string[]; sel: typeof sel }> = [];
const text = () => paras.join("\n");
const canvas = document.querySelector<HTMLCanvasElement>("canvas.kix-canvas-tile-content")!;
const caretEl = document.querySelector<HTMLElement>(".kix-cursor-caret")!;
const selLayer = document.querySelector<HTMLElement>(".kix-canvas-tile-selection")!;
const frame = document.querySelector<HTMLIFrameElement>("iframe.docs-texteventtarget-iframe")!;
const fdoc = frame.contentDocument!;
fdoc.open();
fdoc.write('<!doctype html><html><body><div contenteditable="true" role="textbox" aria-label="Document content" aria-multiline="true"></div></body></html>');
fdoc.close();
const proxy = fdoc.querySelector<HTMLElement>("[contenteditable]")!;
const LINE = 22;

function xy(offset: number) {
  const before = text().slice(0, offset).split("\n");
  const ctx = canvas.getContext("2d")!;
  ctx.font = "15px Arial";
  return { x: 10 + ctx.measureText(before[before.length - 1]).width, y: 10 + (before.length - 1) * LINE };
}
function paint() {
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = "15px Arial";
  ctx.fillStyle = "#000";
  paras.forEach((p, i) => ctx.fillText(p, 10, 26 + i * LINE));
  const r = canvas.getBoundingClientRect();
  const c = xy(sel.end);
  caretEl.style.cssText = `position:fixed;left:${r.left + c.x}px;top:${r.top + c.y}px;width:2px;height:${LINE}px;background:#000`;
  selLayer.replaceChildren();
  if (sel.end > sel.start) {
    const a = xy(sel.start);
    const box = document.createElement("div");
    box.style.cssText = `position:fixed;left:${r.left + a.x}px;top:${r.top + a.y}px;width:${Math.max(4, c.x - a.x)}px;height:${c.y - a.y + LINE}px;background:rgba(66,133,244,.3)`;
    selLayer.append(box);
  }
}
function edit(insert: string) {
  undo.push({ paras: [...paras], sel: { ...sel } });
  const t = text();
  const next = t.slice(0, sel.start) + insert + t.slice(sel.end);
  paras = next.split("\n");
  sel = { start: sel.start + insert.length, end: sel.start + insert.length };
  paint();
}
proxy.addEventListener("paste", (e) => {
  e.preventDefault();
  const data = (e as ClipboardEvent).clipboardData?.getData("text/plain");
  if (data) edit(data.replace(/\r\n?/g, "\n"));
});
proxy.addEventListener("copy", (e) => {
  e.preventDefault();
  (e as ClipboardEvent).clipboardData?.setData("text/plain", text().slice(sel.start, sel.end));
});
// The proxy is only an input sink: whatever lands in it is swallowed.
proxy.addEventListener("input", () => { proxy.textContent = ""; });
proxy.addEventListener("keydown", (e) => {
  const ke = e as KeyboardEvent;
  const mod = ke.ctrlKey || ke.metaKey;
  if (mod && ke.key.toLowerCase() === "a") { sel = { start: 0, end: text().length }; }
  else if (mod && ke.key.toLowerCase() === "z") { const u = undo.pop(); if (u) { paras = u.paras; sel = u.sel; } }
  else if (ke.key === "Backspace") { if (sel.end > sel.start) edit(""); }
  else return;
  ke.preventDefault();
  paint();
});
// Test hook only: the real Docs gives no programmatic selection API.
(window as unknown as { gdocsSelect: (s: number, e: number) => void }).gdocsSelect = (s, e) => { sel = { start: s, end: e }; paint(); };
register({
  name: "gdocs",
  target: () => proxy,
  reset: (t) => { paras = t.split("\n"); sel = { start: 0, end: 0 }; undo.length = 0; paint(); },
  modelText: () => text(),
});
