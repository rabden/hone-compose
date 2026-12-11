import { domModelText, escapeHtml, register } from "./common";
// Medium-like: <p class="graf"> paragraphs and an <ul> list inside a section.
const el = document.getElementById("medium")!;
register({
  name: "medium-list",
  target: () => el,
  reset: (t) => {
    const lines = t.split("\n");
    el.innerHTML = `<section>${lines.map((l) => l.startsWith("- ")
      ? `<ul><li class="graf">${escapeHtml(l.slice(2))}</li></ul>`
      : `<p class="graf">${l ? escapeHtml(l) : "<br>"}</p>`).join("")}</section>`;
  },
  modelText: () => domModelText(el),
});
