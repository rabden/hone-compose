import React from "react18";
import { createRoot } from "react-dom18/client";
import { flushSync } from "react-dom18";
import { ContentState, Editor, EditorState } from "draft-js";
import { register } from "./common";
// X/Twitter's composer is Draft.js (React 18 — Draft is incompatible with React 19).
let state = EditorState.createEmpty();
let setState: (s: EditorState) => void = () => {};
function App() {
  const [s, set] = React.useState(state);
  state = s;
  setState = set;
  return <div data-testid="tweetTextarea_0_label" style={{ border: "1px solid #999", minHeight: 120, width: 640 }}>
    <Editor editorState={s} onChange={set} ariaLabel="Post text" webDriverTestID="tweetTextarea_0" />
  </div>;
}
flushSync(() => createRoot(document.getElementById("app")!).render(<App />));
register({
  name: "draftjs",
  target: () => document.querySelector<HTMLElement>(".public-DraftEditor-content")!,
  reset: async (t) => { flushSync(() => setState(EditorState.createWithContent(ContentState.createFromText(t)))); await new Promise((r) => setTimeout(r, 20)); },
  modelText: () => state.getCurrentContent().getPlainText("\n"),
});
