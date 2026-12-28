// @ts-expect-error quill 1 has no bundled types
import Quill from "quill1";
import { register } from "./common";
// Slack's and LinkedIn's composers are Quill-1 descendants (.ql-editor).
const q = new Quill("#ed", { modules: { history: { delay: 0, userOnly: false } } });
register({
  name: "quill1",
  target: () => q.root as HTMLElement,
  reset: (t: string) => { q.setText(t + "\n", "silent"); q.history.clear(); },
  modelText: () => (q.getText() as string).replace(/\n$/, ""),
});
