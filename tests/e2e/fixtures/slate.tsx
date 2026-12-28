import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createEditor, Editor, Node, Transforms, type Descendant } from "slate";
import { Editable, Slate, withReact } from "slate-react";
import { withHistory, HistoryEditor } from "slate-history";
import { register } from "./common";
// Discord's composer is Slate.
let editorRef: Editor | null = null;
function App() {
  const editor = useMemo(() => withHistory(withReact(createEditor())), []);
  editorRef = editor;
  const [initial] = useState<Descendant[]>([{ type: "paragraph", children: [{ text: "" }] } as Descendant]);
  return <Slate editor={editor} initialValue={initial}>
    <Editable id="ed" role="textbox" data-testid="slate" style={{ border: "1px solid #999", minHeight: 120, width: 640, padding: 8 }} />
  </Slate>;
}
flushSync(() => createRoot(document.getElementById("app")!).render(<App />));
register({
  name: "slate",
  target: () => document.querySelector<HTMLElement>('[data-slate-editor="true"]')!,
  reset: async (t) => {
    const editor = editorRef!;
    HistoryEditor.withoutSaving(editor, () => {
      Transforms.deselect(editor);
      while (editor.children.length) Transforms.removeNodes(editor, { at: [0] });
      Transforms.insertNodes(editor, t.split("\n").map((line) => ({ type: "paragraph", children: [{ text: line }] }) as Descendant), { at: [0] });
    });
    editor.history.undos = [];
    await new Promise((r) => setTimeout(r, 30));
  },
  modelText: () => editorRef!.children.map((n) => Node.string(n)).join("\n"),
});
