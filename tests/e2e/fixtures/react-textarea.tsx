import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { register } from "./common";
// Model = React state, not the DOM value. A DOM-only write that React does not see is a failure.
let model = "";
let setExternal: (v: string) => void = () => {};
function Field() {
  const [value, setValue] = useState("");
  model = value;
  setExternal = setValue;
  return <textarea id="ta" value={value} onChange={(e) => setValue(e.target.value)} />;
}
const root = createRoot(document.getElementById("app")!);
flushSync(() => root.render(<Field />));
register({
  name: "react-textarea",
  target: () => document.getElementById("ta")!,
  reset: (t) => { flushSync(() => setExternal(t)); },
  modelText: () => model,
});
