import { register } from "./common";
const el = document.getElementById("inp") as HTMLInputElement;
register({ name: "input", target: () => el, reset: (t) => { el.value = t; }, modelText: () => el.value });
