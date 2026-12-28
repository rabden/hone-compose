// Writes one HTML page per fixture.
import { writeFileSync } from "node:fs";
const CSS = `body{font:16px/1.5 system-ui;margin:24px}[contenteditable],textarea,input{border:1px solid #999;padding:8px;min-height:120px;width:640px;display:block}p{margin:0}`;
const pages = {
  textarea: `<textarea id="ta" rows="10"></textarea>`,
  input: `<input id="inp">`,
  "react-textarea": `<div id="app"></div>`,
  "ce-plain": `<div id="ce" contenteditable="true" role="textbox"></div>`,
  gmail: `<div class="M9"><div id=":r1" class="Am aiL Al editable LW-avf tS-tW" hidefocus="true" aria-label="Message Body" g_editable="true" role="textbox" aria-multiline="true" contenteditable="true" tabindex="1" spellcheck="false"></div></div>`,
  outlook: `<div id="editorParent_1"><div contenteditable="true" role="textbox" aria-label="Message body" aria-multiline="true" class="elementToProof"></div></div>`,
  medium: `<div id="medium" contenteditable="true" role="textbox" data-medium-editor-element="true"></div>`,
  "shadow-ce": `<reddit-composer id="host"></reddit-composer>`,
  "iframe-ce": `<iframe id="frame" style="width:660px;height:200px;border:1px solid #999"></iframe>`,
  "placeholder-ce": `<div id="ce" contenteditable="true" role="textbox"></div>`,
  "async-ce": `<div id="ce" contenteditable="true" role="textbox"></div>`,
  lexical: `<div id="ed" contenteditable="true" role="textbox" style="white-space:pre-wrap"></div>`,
  slate: `<div id="app"></div>`,
  prosemirror: `<div id="ed"></div>`,
  tiptap: `<div id="ed"></div>`,
  quill2: `<div id="ed" style="width:640px;min-height:120px;border:1px solid #999"></div>`,
  quill1: `<div class="p-rich_text_input"><div id="ed" style="width:640px;min-height:120px;border:1px solid #999"></div></div>`,
  draft: `<div id="app"></div>`,
  codemirror: `<div id="ed" style="width:640px;border:1px solid #999"></div>`,
  notion: `<main class="notion-frame"><div class="notion-page-content" style="width:640px"></div></main>`,
  gdocs: `<div class="kix-appview-editor" style="position:relative"><canvas class="kix-canvas-tile-content" width="700" height="400" style="border:1px solid #999"></canvas><div class="kix-canvas-tile-selection"></div><div class="kix-cursor"><div class="kix-cursor-caret"></div></div></div><iframe class="docs-texteventtarget-iframe" tabindex="-1" style="position:absolute;top:-10000px;left:-10000px;width:1px;height:1px"></iframe>`,
};
const scripts = { "react-textarea": "react-textarea.tsx", slate: "slate.tsx", draft: "draft.tsx" };
for (const [name, body] of Object.entries(pages)) {
  const script = scripts[name] ?? `${name}.ts`;
  writeFileSync(new URL(`./fixtures/${name}.html`, import.meta.url),
    `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title><style>${CSS}</style></head><body>${body}<script type="module" src="./${script}"></script></body></html>\n`);
}
console.log(Object.keys(pages).length, "pages");
