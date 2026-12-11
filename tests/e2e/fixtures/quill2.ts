import Quill from "quill";
import { register } from "./common";
const q = new Quill("#ed", { theme: undefined, modules: { history: { delay: 0, userOnly: false } } });
register({
  name: "quill2",
  target: () => q.root,
  // ?heading=1: first line is an <h1>, like most real documents (mixed block types).
  reset: (t) => {
    q.setText(t + "\n", "silent");
    if (new URLSearchParams(location.search).has("heading")) q.formatLine(0, 1, { header: 1 }, "silent");
    q.history.clear();
  },
  modelText: () => q.getText().replace(/\n$/, ""),
});
