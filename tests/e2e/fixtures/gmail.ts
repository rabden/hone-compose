import { domModelText, escapeHtml, register } from "./common";
// Gmail compose body: first line is a bare text node, the rest are <div> lines, blank lines are <div><br></div>.
const el = document.querySelector<HTMLElement>('[g_editable="true"]')!;
register({
  name: "gmail",
  target: () => el,
  reset: (t) => {
    const [first, ...rest] = t.split("\n");
    el.innerHTML = `<div dir="ltr">${escapeHtml(first)}${rest.map((l) => `<div>${l ? escapeHtml(l) : "<br>"}</div>`).join("")}</div>`;
  },
  modelText: () => domModelText(el),
});
