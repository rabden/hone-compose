/** Shared fixture contract. Every page registers `window.fixture` in the MAIN world. */
export interface Fixture {
  name: string;
  /** The editable element a user would focus. */
  target(): HTMLElement;
  /** Replace the editor content through the editor's own API ("\n" = paragraph break). */
  reset(text: string): Promise<void> | void;
  /** The editor MODEL's text, independent of the DOM ("\n" between paragraphs). */
  modelText(): string;
  /** Model range a whole-field action covers (default: everything). */
  fieldRange?(): [number, number];
  /** Scenario ids that cannot happen in this editor. */
  skip?: string[];
}

declare global {
  interface Window { fixture: Fixture; fixtureReady: boolean }
}

export function register(fixture: Fixture): void {
  window.fixture = fixture;
  window.fixtureReady = true;
}

export const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

export function htmlParagraphs(text: string, tag = "p"): string {
  return text.split("\n").map((line) =>
    `<${tag}>${line ? escapeHtml(line) : "<br>"}</${tag}>`).join("");
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Visual line model for DOM-is-the-model editors (Gmail, Outlook, Medium...): block elements
 * start lines, <br> breaks a line, a block's trailing <br> is only a caret placeholder, and
 * collapsible whitespace collapses like the browser renders it. Independent of the engine's
 * own plain-text mapper on purpose.
 */
const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DIV|DL|DT|DD|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|LI|MAIN|NAV|OL|P|PRE|SECTION|UL|BODY)$/;
export function domModelText(root: HTMLElement): string {
  const lines: string[] = [];
  let line = "";
  let open = false; // current line has been started (by text or a <br>)
  const view = root.ownerDocument.defaultView!;
  const endLine = () => { lines.push(line); line = ""; open = false; };
  function walk(node: Node, inPre: boolean) {
    if (node.nodeType === 3) {
      let t = (node as Text).data;
      if (!inPre) t = t.replace(/[ \t\n\r]+/g, " ");
      if (t) { line += t; open = true; }
      return;
    }
    if (!(node instanceof view.Element)) return;
    if (node.hasAttribute("hidden") || /^(SCRIPT|STYLE|TEMPLATE)$/.test(node.tagName)) return;
    if (node.tagName === "BR") {
      // A <br> that ends its block is a placeholder: it never adds a visual line.
      let next = node.nextSibling;
      while (next && next.nodeType === 3 && !(next as Text).data) next = next.nextSibling;
      if (next instanceof view.Element && BLOCK.test(next.tagName)) { open = true; return; }
      let n: Node | null = node;
      let trailing = true;
      while (n && n !== root && trailing) {
        let sib = n.nextSibling;
        while (sib && sib.nodeType === 3 && !(sib as Text).data) sib = sib.nextSibling;
        if (sib) trailing = false;
        n = n.parentNode;
        if (n instanceof view.Element && BLOCK.test(n.tagName)) break;
      }
      if (trailing) { open = true; return; }
      endLine();
      open = true;
      return;
    }
    const block = BLOCK.test(node.tagName) && node !== root;
    const pre = inPre || /pre/.test(view.getComputedStyle(node).whiteSpace);
    if (block && (open || line)) endLine();
    node.childNodes.forEach((c) => walk(c, pre));
    if (block && (open || line)) endLine();
  }
  walk(root, /pre/.test(view.getComputedStyle(root).whiteSpace));
  if (open || line) endLine();
  // collapse leading/trailing collapsible spaces per line like the renderer does
  return lines.map((l) => l.replace(/^ +| +$/g, (m) => (m.includes("\u00a0") ? m : ""))).join("\n");
}

export function page(title: string, body: string, script: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px/1.5 system-ui;margin:24px} [contenteditable],textarea,input,.editor{border:1px solid #999;padding:8px;min-height:120px;width:640px} p{margin:0}</style>
</head><body>${body}<script type="module" src="./${script}"></script></body></html>`;
}
