import { domModelText, htmlParagraphs, register } from "./common";
const el = document.getElementById("ce")!;
const tag = new URLSearchParams(location.search).get("tag") ?? "div";
register({ name: `ce-${tag}`, target: () => el, reset: (t) => { el.innerHTML = htmlParagraphs(t, tag); }, modelText: () => domModelText(el) });
