import { domModelText, htmlParagraphs, register } from "./common";
// TinyMCE/CKEditor4-style: same-origin iframe whose body is contenteditable.
const frame = document.getElementById("frame") as HTMLIFrameElement;
const doc = frame.contentDocument!;
doc.open();
doc.write('<!doctype html><html><head><style>p{margin:0}</style></head><body contenteditable="true" id="tinymce" class="mce-content-body"></body></html>');
doc.close();
const el = doc.body;
register({ name: "iframe-ce", target: () => el, reset: (t) => { el.innerHTML = htmlParagraphs(t, "p"); }, modelText: () => domModelText(el) });
