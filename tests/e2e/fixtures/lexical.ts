import {
  $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, $isElementNode,
  $isLineBreakNode, createEditor, type LexicalNode,
} from "lexical";
import { registerRichText } from "@lexical/rich-text";
import { registerPlainText } from "@lexical/plain-text";
import { createEmptyHistoryState, registerHistory } from "@lexical/history";
import { register } from "./common";
// WhatsApp Web, Facebook/Messenger, Reddit, Instagram all ship Lexical.
const el = document.getElementById("ed")!;
const editor = createEditor({ namespace: "fixture", onError: (e) => { throw e; } });
editor.setRootElement(el);
// WhatsApp Web runs Lexical in plain-text mode (one paragraph, <br> line breaks).
const plain = new URLSearchParams(location.search).get("mode") === "plain";
if (plain) registerPlainText(editor);
else registerRichText(editor);
registerHistory(editor, createEmptyHistoryState(), 0);
function nodeText(node: LexicalNode): string {
  if ($isLineBreakNode(node)) return "\n";
  if ($isElementNode(node)) return node.getChildren().map(nodeText).join("");
  return node.getTextContent();
}
let model = "";
editor.registerUpdateListener(({ editorState }) => {
  editorState.read(() => { model = $getRoot().getChildren().map(nodeText).join("\n"); });
});
register({
  name: plain ? "lexical-plain" : "lexical",
  target: () => el,
  reset: (t) => new Promise<void>((resolve) => {
    editor.update(() => {
      const root = $getRoot();
      root.clear();
      if (plain) {
        const p = $createParagraphNode();
        t.split("\n").forEach((line, i) => {
          if (i > 0) p.append($createLineBreakNode());
          if (line) p.append($createTextNode(line));
        });
        root.append(p);
      } else {
        for (const line of t.split("\n")) {
          const p = $createParagraphNode();
          if (line) p.append($createTextNode(line));
          root.append(p);
        }
      }
    }, { onUpdate: resolve, tag: "historic" });
  }),
  modelText: () => model,
});
