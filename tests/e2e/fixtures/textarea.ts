import { register } from "./common";
const ta = document.getElementById("ta") as HTMLTextAreaElement;
register({ name: "textarea", target: () => ta, reset: (t) => { ta.value = t; }, modelText: () => ta.value });
