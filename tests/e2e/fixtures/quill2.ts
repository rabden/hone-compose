import Quill from "quill";
import { register } from "./common";
const q = new Quill("#ed", { theme: undefined, modules: { history: { delay: 0, userOnly: false } } });
register({
  name: "quill2",
  target: () => q.root,
  reset: (t) => { q.setText(t + "\n", "silent"); q.history.clear(); },
  modelText: () => q.getText().replace(/\n$/, ""),
});
