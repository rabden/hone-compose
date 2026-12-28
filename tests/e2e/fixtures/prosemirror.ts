import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { schema } from "prosemirror-schema-basic";
import { history, undo, redo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap } from "prosemirror-commands";
import type { Node as PMNode } from "prosemirror-model";
import { register } from "./common";
// ProseMirror core is behind Tiptap, Atlassian, the NYT, Notion-likes, GitLab...
const mount = document.getElementById("ed")!;
const heading = new URLSearchParams(location.search).has("heading");
const docFrom = (t: string) => schema.node("doc", null, t.split("\n").map((l, i) =>
  heading && i === 0 && l ? schema.node("heading", { level: 1 }, [schema.text(l)]) : schema.node("paragraph", null, l ? [schema.text(l)] : [])));
const mk = (t: string) => EditorState.create({ doc: docFrom(t), plugins: [history(), keymap({ "Mod-z": undo, "Mod-y": redo, "Shift-Mod-z": redo }), keymap(baseKeymap)] });
const view = new EditorView(mount, { state: mk("") });
const blockText = (b: PMNode) => b.textBetween(0, b.content.size, "\n", "\n");
register({
  name: "prosemirror",
  target: () => view.dom as HTMLElement,
  reset: (t) => { view.updateState(mk(t)); },
  modelText: () => { const out: string[] = []; view.state.doc.forEach((b) => out.push(blockText(b))); return out.join("\n"); },
});
