/** Editor fingerprinting for transaction routing. */

export type EditorFramework =
  | "native"
  | "lexical"
  | "slate"
  | "prosemirror"
  | "twitter"
  | "draftjs"
  | "googledocs"
  | "contenteditable";

export type EditorHostHint =
  | "generic"
  | "gmail"
  | "googledocs"
  | "slack"
  | "notion"
  | "linkedin"
  | "discord"
  | "whatsapp"
  | "facebook"
  | "reddit"
  | "github"
  | "twitter";

function hostname(): string {
  try {
    return window.location.hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isXHost(): boolean {
  const host = hostname();
  return (
    host === "x.com" ||
    host.endsWith(".x.com") ||
    host === "twitter.com" ||
    host.endsWith(".twitter.com")
  );
}

export function isGoogleDocsHost(): boolean {
  const host = hostname();
  return host === "docs.google.com" || host.endsWith(".docs.google.com");
}

export function isGmailHost(): boolean {
  const host = hostname();
  return host === "mail.google.com" || host.endsWith(".mail.google.com");
}

export function isSlackHost(): boolean {
  const host = hostname();
  return host === "app.slack.com" || host.endsWith(".slack.com");
}

export function isNotionHost(): boolean {
  const host = hostname();
  return host === "www.notion.so" || host === "notion.so" || host.endsWith(".notion.so") ||
    host === "www.notion.com" || host.endsWith(".notion.com");
}

export function isLinkedInHost(): boolean {
  const host = hostname();
  return host === "www.linkedin.com" || host.endsWith(".linkedin.com");
}

export function isDiscordHost(): boolean {
  const host = hostname();
  return host === "discord.com" || host.endsWith(".discord.com") ||
    host === "discordapp.com" || host.endsWith(".discordapp.com");
}

export function isWhatsAppHost(): boolean {
  const host = hostname();
  return host === "web.whatsapp.com" || host.endsWith(".whatsapp.com");
}

export function isFacebookHost(): boolean {
  const host = hostname();
  return host === "www.facebook.com" || host.endsWith(".facebook.com") ||
    host === "messenger.com" || host.endsWith(".messenger.com");
}

export function detectEditorHost(): EditorHostHint {
  if (isXHost()) return "twitter";
  if (isGoogleDocsHost()) return "googledocs";
  if (isGmailHost()) return "gmail";
  if (isSlackHost()) return "slack";
  if (isNotionHost()) return "notion";
  if (isLinkedInHost()) return "linkedin";
  if (isDiscordHost()) return "discord";
  if (isWhatsAppHost()) return "whatsapp";
  if (isFacebookHost()) return "facebook";
  const host = hostname();
  if (host === "www.reddit.com" || host.endsWith(".reddit.com")) return "reddit";
  if (host === "github.com" || host.endsWith(".github.com")) return "github";
  return "generic";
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
      if (textbox instanceof HTMLElement && textbox.isContentEditable) {
        editable = textbox;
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

/** Gmail message body: g_editable / aria message body. */
export function resolveGmailComposeRoot(element: HTMLElement): HTMLElement | null {
  const host =
    (element.closest('[g_editable="true"]') as HTMLElement | null) ??
    (element.closest('[aria-label="Message Body"], [aria-label="Message body"]') as HTMLElement | null) ??
    (element.closest('div[contenteditable="true"][role="textbox"]') as HTMLElement | null);
  if (!host || !host.isContentEditable) return null;
  return host;
}

/**
 * Google Docs keyboard target lives in `.docs-texteventtarget-iframe`.
 * The canvas is visual-only — edits must go through this iframe body.
 */
export function resolveGoogleDocsEventTarget(): HTMLElement | null {
  if (!isGoogleDocsHost()) return null;
  const iframe = document.querySelector(
    "iframe.docs-texteventtarget-iframe",
  ) as HTMLIFrameElement | null;
  if (!iframe) return null;
  try {
    const doc = iframe.contentDocument;
    const body = doc?.body;
    if (!body) return null;
    return body;
  } catch {
    return null;
  }
}

export function isGoogleDocsEventTargetIframe(element: Element | null): boolean {
  return !!element && element.tagName === "IFRAME" &&
    element.classList.contains("docs-texteventtarget-iframe");
}

export function resolveSlackMessageRoot(element: HTMLElement): HTMLElement | null {
  const host =
    (element.closest('[data-qa="message_input"]') as HTMLElement | null) ??
    (element.closest('[data-qa="message_input_text"]') as HTMLElement | null) ??
    (element.closest(".ql-editor[contenteditable=\"true\"]") as HTMLElement | null);
  if (!host) return null;
  if (host.isContentEditable) return host;
  const inner = host.querySelector('[contenteditable="true"], [contenteditable=""]') as HTMLElement | null;
  return inner?.isContentEditable ? inner : null;
}

export function resolveNotionRoot(element: HTMLElement): HTMLElement | null {
  const leaf = element.closest(
    '[contenteditable="true"][data-content-editable-leaf="true"], [contenteditable="true"].notion-selectable',
  ) as HTMLElement | null;
  if (leaf?.isContentEditable) return leaf;
  const page = element.closest('[contenteditable="true"][role="textbox"]') as HTMLElement | null;
  return page?.isContentEditable ? page : null;
}

export function resolveLinkedInRoot(element: HTMLElement): HTMLElement | null {
  const host =
    (element.closest(".ql-editor[contenteditable=\"true\"]") as HTMLElement | null) ??
    (element.closest('[role="textbox"][contenteditable="true"]') as HTMLElement | null);
  return host?.isContentEditable ? host : null;
}

export function resolveEditorRoot(element: HTMLElement): HTMLElement {
  if (isGoogleDocsHost()) {
    const docs = resolveGoogleDocsEventTarget();
    if (docs) return docs;
  }

  if (isXHost()) {
    const twitterRoot = resolveTwitterComposeRoot(element);
    if (twitterRoot) return twitterRoot;
  }

  if (isGmailHost()) {
    const gmail = resolveGmailComposeRoot(element);
    if (gmail) return gmail;
  }

  if (isSlackHost()) {
    const slack = resolveSlackMessageRoot(element);
    if (slack) return slack;
  }

  if (isNotionHost()) {
    const notion = resolveNotionRoot(element);
    if (notion) return notion;
  }

  if (isLinkedInHost()) {
    const linkedin = resolveLinkedInRoot(element);
    if (linkedin) return linkedin;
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

  const draft = element.closest(".DraftEditor-root") as HTMLElement | null;
  if (draft) {
    const inner = draft.querySelector(
      '[contenteditable="true"], [contenteditable=""]',
    ) as HTMLElement | null;
    if (inner) return inner;
  }

  let node: HTMLElement | null = element.isContentEditable
    ? element
    : element.closest(
        '[contenteditable="true"], [contenteditable=""]',
      ) as HTMLElement | null;

  if (!node) return element;

  const ce = node.getAttribute("contenteditable");
  if (ce !== "true" && ce !== "") return element;

  while (node.parentElement?.isContentEditable) {
    node = node.parentElement;
  }

  return node;
}

export function detectEditorFramework(element: HTMLElement): EditorFramework {
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea" || tag === "input") return "native";

  const frameEl = element.ownerDocument?.defaultView?.frameElement;
  if (
    isGoogleDocsHost() ||
    isGoogleDocsEventTargetIframe(element) ||
    (frameEl instanceof HTMLIFrameElement && isGoogleDocsEventTargetIframe(frameEl))
  ) {
    return "googledocs";
  }

  if (isXHost()) {
    return "twitter";
  }

  const root = resolveEditorRoot(element);
  if (root.closest('[data-lexical-editor="true"]') ||
      root.matches?.('[data-lexical-editor="true"]')) return "lexical";
  if (root.closest("[data-slate-editor='true']") ||
      root.matches?.("[data-slate-editor='true']")) return "slate";
  if (root.closest(".ProseMirror") || root.matches?.(".ProseMirror")) return "prosemirror";
  if (
    root.closest(".DraftEditor-root") ||
    root.parentElement?.closest(".DraftEditor-root") ||
    root.closest('[data-contents="true"]')?.closest(".DraftEditor-root")
  ) {
    return "draftjs";
  }

  return "contenteditable";
}
