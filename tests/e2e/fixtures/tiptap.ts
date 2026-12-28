import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { register } from "./common";
const mount = document.getElementById("ed")!;
const html = (t: string) => t.split("\n").map((l) => `<p>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`).join("");
let editor = new Editor({ element: mount, extensions: [StarterKit], content: "<p></p>" });
register({
  name: "tiptap",
  target: () => editor.view.dom as HTMLElement,
  // Recreate so the initial content is not an undoable step.
  reset: (t) => { editor.destroy(); mount.replaceChildren(); editor = new Editor({ element: mount, extensions: [StarterKit], content: html(t) }); },
  modelText: () => { const out: string[] = []; editor.state.doc.forEach((b) => out.push(b.textBetween(0, b.content.size, "\n", "\n"))); return out.join("\n"); },
});
