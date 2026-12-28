import { domModelText, register } from "./common";
/**
 * Notion-like block editor: one contenteditable leaf per block, a model that is the
 * source of truth, re-rendered React-style after every DOM input. Paste is intercepted
 * and split into new blocks, like Notion does. Model text joins blocks with "\n".
 */
const pageEl = document.querySelector<HTMLElement>(".notion-page-content")!;
let blocks: string[] = [""];
const undo: string[][] = [];

function leafOf(i: number) { return pageEl.querySelectorAll<HTMLElement>("[data-content-editable-leaf]")[i]; }
function caretOffset(leaf: HTMLElement): [number, number] {
  const sel = getSelection()!;
  if (!sel.rangeCount || !leaf.contains(sel.anchorNode)) return [0, 0];
  const r = sel.getRangeAt(0);
  const pre = document.createRange();
  pre.selectNodeContents(leaf);
  pre.setEnd(r.startContainer, r.startOffset);
  const s = pre.toString().length;
  return [s, s + r.toString().length];
}
function placeCaret(leaf: HTMLElement, offset: number) {
  const t = leaf.firstChild ?? leaf;
  const r = document.createRange();
  r.setStart(t, Math.min(offset, t.textContent?.length ?? 0));
  r.collapse(true);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(r);
}
function render(focusBlock?: number, caret?: number) {
  pageEl.replaceChildren(...blocks.map((text, i) => {
    const block = document.createElement("div");
    block.dataset.blockId = `b${i}`;
    block.className = "notion-selectable notion-text-block";
    const inner = document.createElement("div");
    const leaf = document.createElement("div");
    leaf.contentEditable = "true";
    leaf.dataset.contentEditableLeaf = "true";
    leaf.setAttribute("spellcheck", "true");
    leaf.style.whiteSpace = "pre-wrap";
    leaf.textContent = text;
    inner.append(leaf);
    block.append(inner);
    return block;
  }));
  if (focusBlock !== undefined) {
    const leaf = leafOf(focusBlock);
    leaf.focus();
    placeCaret(leaf, caret ?? 0);
  }
}
pageEl.addEventListener("input", (e) => {
  const leaf = (e.target as HTMLElement).closest<HTMLElement>("[data-content-editable-leaf]");
  if (!leaf) return;
  const i = [...pageEl.querySelectorAll("[data-content-editable-leaf]")].indexOf(leaf);
  undo.push([...blocks]);
  const [caret] = caretOffset(leaf);
  blocks[i] = domModelText(leaf);
  render(i, caret);
});
pageEl.addEventListener("paste", (e) => {
  const leaf = (e.target as HTMLElement).closest<HTMLElement>("[data-content-editable-leaf]");
  if (!leaf) return;
  e.preventDefault();
  const i = [...pageEl.querySelectorAll("[data-content-editable-leaf]")].indexOf(leaf);
  const [s, en] = caretOffset(leaf);
  const lines = (e.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n").split("\n");
  undo.push([...blocks]);
  const text = blocks[i];
  const after = text.slice(en);
  const next = [text.slice(0, s) + lines[0], ...lines.slice(1)];
  const caretBlock = i + next.length - 1;
  const caret = next[next.length - 1].length;
  next[next.length - 1] += after;
  blocks.splice(i, 1, ...next);
  render(caretBlock, caret);
});
pageEl.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "z") {
    e.preventDefault();
    const prev = undo.pop();
    if (prev) { blocks = prev; render(0, 0); }
  }
});
register({
  name: "notion",
  target: () => leafOf(0),
  reset: (t) => { blocks = t.split("\n"); undo.length = 0; render(); },
  modelText: () => blocks.join("\n"),
  // A Notion "field" is the focused block; selections never span two blocks' text.
  fieldRange: () => [0, blocks[0].length],
  skip: ["sel-cross"],
});
