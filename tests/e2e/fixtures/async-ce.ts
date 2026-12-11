import { escapeHtml, register } from "./common";
/**
 * A model-driven editor that owns all input (the pattern of Lexical, Slate, CKEditor 5,
 * Notion, Medium-style React editors) and is SLOW: it handles beforeinput/paste with
 * preventDefault, then re-renders in two phases (delete, then insert) after a delay
 * well beyond one frame. Foreign DOM edits (execCommand) are reverted from the model.
 */
const el = document.getElementById("ce")!;
const DELAY = Number(new URLSearchParams(location.search).get("delay") ?? 250);
let lines: string[] = [""];
const undo: string[][] = [];
const text = () => lines.join("\n");
function render() {
  el.innerHTML = lines.map((l) => `<p>${l ? escapeHtml(l) : "<br>"}</p>`).join("");
}
function offsets(): [number, number] {
  const sel = getSelection()!;
  if (!sel.rangeCount) return [0, 0];
  const r = sel.getRangeAt(0);
  const at = (node: Node, off: number) => {
    let pos = 0;
    const ps = Array.from(el.children);
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      if (p === node || p.contains(node)) {
        const pre = document.createRange();
        pre.selectNodeContents(p);
        pre.setEnd(node, off);
        return pos + pre.toString().length;
      }
      pos += (p.textContent ?? "").length + 1;
    }
    return node === el ? (off === 0 ? 0 : text().length) : 0;
  };
  return [at(r.startContainer, r.startOffset), at(r.endContainer, r.endOffset)];
}
function placeCaret(pos: number) {
  let rest = pos;
  for (const p of Array.from(el.children)) {
    const len = (p.textContent ?? "").length;
    if (rest <= len) {
      const r = document.createRange();
      if (p.firstChild && p.firstChild.nodeType === 3) r.setStart(p.firstChild, rest);
      else r.setStart(p, 0);
      r.collapse(true);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      return;
    }
    rest -= len + 1;
  }
}
let pending = Promise.resolve();
function apply(insert: string, [s, e]: [number, number]) {
  undo.push([...lines]);
  const before = text();
  pending = pending.then(async () => {
    await new Promise((r) => setTimeout(r, DELAY));
    lines = (before.slice(0, s) + before.slice(e)).split("\n");
    render(); // phase 1: deletion only
    await new Promise((r) => setTimeout(r, 40));
    lines = (before.slice(0, s) + insert + before.slice(e)).split("\n");
    render(); // phase 2: insertion
    placeCaret(s + insert.length);
  });
}
el.addEventListener("beforeinput", (e) => {
  const ev = e as InputEvent;
  const range = offsets();
  if (ev.inputType === "insertText" || ev.inputType === "insertReplacementText") { e.preventDefault(); apply(ev.data ?? "", range); }
  else if (ev.inputType === "insertParagraph") { e.preventDefault(); apply("\n", range); }
  else if (ev.inputType.startsWith("delete")) { e.preventDefault(); apply("", range); }
  else if (ev.inputType === "historyUndo") { e.preventDefault(); const u = undo.pop(); if (u) { lines = u; render(); } }
});
el.addEventListener("paste", (e) => {
  e.preventDefault();
  apply((e.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n"), offsets());
});
// Foreign DOM edits are reverted, like Lexical's mutation reconciler does.
el.addEventListener("input", () => render());
el.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "z") { e.preventDefault(); const u = undo.pop(); if (u) { lines = u; render(); } }
});
register({ name: "async-ce", target: () => el, reset: (t) => { lines = t.split("\n"); undo.length = 0; render(); }, modelText: text });
