/** Editor fingerprinting for transaction routing. */

export type EditorFramework =
  | "native"
  | "lexical"
  | "slate"
  | "prosemirror"
  | "twitter"
  | "draftjs"
  | "quill"
  | "ckeditor5"
  | "tinymce"
  | "gutenberg"
  | "codemirror"
  | "googledocs"
  | "contenteditable";

function hostname(): string {
  try {
    return window.location.hostname.toLowerCase();
  } catch {
    return "";
  }
}

function onHost(...domains: string[]): boolean {
  const host = hostname();
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

export function isXHost(): boolean {
  return onHost("x.com", "twitter.com");
}

export function isGoogleDocsHost(): boolean {
  return onHost("docs.google.com");
}

export function isNotionHost(): boolean {
  return onHost("notion.so", "notion.com", "notion.site");
}

/** The hidden iframe Google Docs routes every keystroke and paste through. */
export function isGoogleDocsEventTarget(element: Element | null): element is HTMLIFrameElement {
  return !!element && element.tagName === "IFRAME" &&
    element.classList.contains("docs-texteventtarget-iframe");
}

export function findGoogleDocsEventTarget(doc: Document = document): HTMLIFrameElement | null {
  const frame = doc.querySelector("iframe.docs-texteventtarget-iframe");
  return isGoogleDocsEventTarget(frame) ? frame : null;
}

/**
 * The element that really has focus: walks into open shadow roots and same-origin
 * iframes (TinyMCE / CKEditor 4 bodies, web-component composers). Cross-origin
 * frames stop at the <iframe>.
 */
export function resolveDeepActiveElement(doc: Document = document): Element | null {
  let active: Element | null = doc.activeElement;
  for (let depth = 0; active && depth < 16; depth++) {
    if (isGoogleDocsEventTarget(active)) return active;
    const shadow = (active as HTMLElement).shadowRoot;
    if (shadow?.activeElement) {
      active = shadow.activeElement;
      continue;
    }
    if (active.tagName === "IFRAME" || active.tagName === "FRAME") {
      let inner: Document | null;
      try {
        inner = (active as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      if (inner?.activeElement && inner.activeElement !== inner.body) {
        active = inner.activeElement;
        continue;
      }
      if (inner?.body?.isContentEditable) return inner.body;
      if (inner && inner.designMode === "on") return inner.body;
    }
    break;
  }
  return active;
}

/** X compose/reply: tweetTextarea_* wrapper with nested contenteditable. */
export function resolveTwitterComposeRoot(
  element: HTMLElement,
): HTMLElement | null {
  const host = element.closest(
    '[data-testid^="tweetTextarea"]',
  ) as HTMLElement | null;
  if (!host) return null;

  let editable: HTMLElement | null;
  const ce = host.getAttribute("contenteditable");
  if (host.isContentEditable || ce === "true" || ce === "") {
    editable = host;
  } else {
    const inner = host.querySelector(
      '[contenteditable="true"], [contenteditable=""]',
    ) as HTMLElement | null;
    if (inner) {
      editable = inner;
    } else {
      const textbox = host.querySelector('[role="textbox"]');
      if (textbox && (textbox as HTMLElement).isContentEditable) {
        editable = textbox as HTMLElement;
      } else {
        editable = null;
      }
    }
  }

  if (!editable) return null;

  while (
    editable.parentElement?.isContentEditable &&
    host.contains(editable.parentElement)
  ) {
    editable = editable.parentElement;
  }

  return editable;
}

export function resolveEditorRoot(element: HTMLElement): HTMLElement {
  if (isXHost()) {
    const twitterRoot = resolveTwitterComposeRoot(element);
    if (twitterRoot) return twitterRoot;
  }
  const lexical = element.closest(
    '[data-lexical-editor="true"]',
  ) as HTMLElement | null;
  if (lexical) return lexical;

  const slate = element.closest(
    "[data-slate-editor='true']",
  ) as HTMLElement | null;
  if (slate) return slate;

  const proseMirror = element.closest(
    ".ProseMirror",
  ) as HTMLElement | null;
  if (proseMirror) return proseMirror;

  const codeMirror = element.closest(".cm-content") as HTMLElement | null;
  if (codeMirror) return codeMirror;

  let node: HTMLElement | null = element.isContentEditable
    ? element
    : element.closest(
        '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
      ) as HTMLElement | null;

  if (!node) return element;

  const ce = node.getAttribute("contenteditable");
  if (ce !== "true" && ce !== "" && ce !== "plaintext-only" && !node.isContentEditable) return element;

  while (node.parentElement?.isContentEditable) {
    node = node.parentElement;
  }

  return node;
}

export function detectEditorFramework(element: HTMLElement): EditorFramework {
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea" || tag === "input") return "native";
  if (isGoogleDocsEventTarget(element) ||
      (isGoogleDocsHost() && element.ownerDocument.defaultView?.frameElement &&
        isGoogleDocsEventTarget(element.ownerDocument.defaultView.frameElement))) return "googledocs";

  if (isXHost()) {
    return "twitter";
  }

  const root = resolveEditorRoot(element);
  if (root.closest('[data-lexical-editor="true"]')) return "lexical";
  if (root.closest("[data-slate-editor='true']")) return "slate";
  if (root.closest(".DraftEditor-root") || root.querySelector(".DraftEditor-root")) return "draftjs";
  if (root.closest(".ProseMirror")) return "prosemirror";
  if (root.closest(".ql-editor")) return "quill";
  if (root.closest(".ck-editor__editable")) return "ckeditor5";
  if (root.classList.contains("mce-content-body") || root.id === "tinymce") return "tinymce";
  if (root.closest(".block-editor-rich-text__editable, .block-editor-writing-flow") ||
      root.querySelector(".block-editor-rich-text__editable")) return "gutenberg";
  if (root.closest(".cm-content")) return "codemirror";

  return "contenteditable";
}

/**
 * The element whose text proves a commit landed. Usually the editor root, but block
 * editors that give every paragraph its own contenteditable (Notion) move the tail of
 * a multi-paragraph paste into NEW sibling blocks, so the proof lives on the page.
 */
export function resolveVerificationScope(root: HTMLElement): HTMLElement {
  if (root.closest("[data-content-editable-leaf]") || isNotionHost()) {
    const page = root.closest(".notion-page-content") as HTMLElement | null;
    if (page) return page;
  }
  return root;
}

/** Realm-safe ShadowRoot check (works for shadow trees inside same-origin iframes). */
export function isShadowRoot(node: Node | null): node is ShadowRoot {
  return !!node && node.nodeType === 11 && "host" in node;
}

/**
 * Whether `element` has focus. Inside a shadow root (X chat) the document's
 * activeElement is the shadow host, so compare against the root's own activeElement.
 */
export function isDeepActiveElement(element: Element): boolean {
  const root = element.getRootNode();
  if (isShadowRoot(root)) return root.activeElement === element;
  return element.ownerDocument.activeElement === element;
}
