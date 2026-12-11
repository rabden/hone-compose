import { EditorView, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { register } from "./common";
const mk = (t: string) => EditorState.create({ doc: t, extensions: [history(), keymap.of([...defaultKeymap, ...historyKeymap])] });
const view = new EditorView({ parent: document.getElementById("ed")!, state: mk("") });
register({
  name: "codemirror",
  target: () => view.contentDOM,
  reset: (t) => { view.setState(mk(t)); },
  modelText: () => view.state.doc.toString(),
});
