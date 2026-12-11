import { domModelText, htmlParagraphs, register } from "./common";
// An editor that re-renders a decoration on focus/selection (very common: placeholders,
// mention/emoji decorators, Grammarly-like overlays). Mutates the subtree but not the text.
const el = document.getElementById("ce")!;
let tick = 0;
const decorate = () => {
  el.querySelectorAll("span[data-deco]").forEach((n) => n.remove());
  const s = document.createElement("span");
  s.dataset.deco = String(++tick);
  s.setAttribute("hidden", "");
  el.firstElementChild?.appendChild(s);
};
el.addEventListener("focus", decorate);
let last = 0;
document.addEventListener("selectionchange", () => {
  if (document.activeElement !== el || performance.now() - last < 40) return;
  last = performance.now();
  decorate();
});
register({ name: "placeholder-ce", target: () => el, reset: (t) => { el.innerHTML = htmlParagraphs(t, "p"); }, modelText: () => domModelText(el) });
