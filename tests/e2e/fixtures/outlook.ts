import { domModelText, escapeHtml, register } from "./common";
// Outlook web (roosterjs): <div> per line with inline <span style> wrappers, blank line = <div><br></div>.
const el = document.querySelector<HTMLElement>('[aria-label="Message body"]')!;
register({
  name: "outlook",
  target: () => el,
  reset: (t) => {
    el.innerHTML = t.split("\n").map((l) => `<div style="font-family:Aptos;font-size:12pt">${l ? `<span>${escapeHtml(l)}</span>` : "<br>"}</div>`).join("");
  },
  modelText: () => domModelText(el),
});
