import { domModelText, htmlParagraphs, register } from "./common";
// Editor inside an open shadow root (web-component composers, e.g. Reddit's shreddit shells).
const host = document.getElementById("host")!;
const shadow = host.attachShadow({ mode: "open" });
shadow.innerHTML = `<style>p{margin:0}</style><div contenteditable="true" role="textbox" style="border:1px solid #999;min-height:100px;width:600px"></div>`;
const el = shadow.querySelector<HTMLElement>("[contenteditable]")!;
register({ name: "shadow-ce", target: () => el, reset: (t) => { el.innerHTML = htmlParagraphs(t, "p"); }, modelText: () => domModelText(el) });
