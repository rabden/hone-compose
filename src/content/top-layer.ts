/**
 * Top-layer handling for Hone's overlay host.
 *
 * Modal <dialog>s (showModal) and open popovers render in the browser's "top
 * layer", above every normal element regardless of z-index. Hone's overlay host
 * is appended to <html>, so inside a modal (LinkedIn's post composer, X chat
 * dialogs, ...) the trigger dot, the options menu and the spell-correction card
 * were painted underneath the modal and could not be seen or clicked.
 *
 * Two steps fix that:
 *
 * 1. The host becomes a manual popover, which puts it in the top layer, and it
 *    is re-shown whenever the page opens another top-layer element so it stays
 *    the top-most one.
 * 2. A modal dialog also makes everything outside it inert. A popover that is
 *    not a descendant of the modal is visible but inert: pointer events pass
 *    straight through it (https://github.com/whatwg/html/issues/10811). So while
 *    a modal dialog is open, the host is moved inside the top-most modal dialog.
 *    Descendants of the modal are not inert, and as a popover the host still
 *    renders in the top layer, so the dialog's overflow cannot clip it.
 *    When the modal closes, the host moves back to <html>.
 */

const HOST_ID = "ai-assistant-root-container";

const POPOVER_RESET: Partial<CSSStyleDeclaration> = {
  // Undo the UA stylesheet for [popover] (inset:0, margin:auto, border, padding,
  // background, overflow:auto, fit-content size, color).
  inset: "auto",
  margin: "0",
  border: "0",
  padding: "0",
  background: "transparent",
  color: "inherit",
  overflow: "visible",
  width: "0",
  height: "0",
  position: "fixed",
  top: "0",
  left: "0",
};

type PopoverElement = HTMLElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

export function supportsPopover(el: HTMLElement): boolean {
  return typeof (el as PopoverElement).showPopover === "function" &&
    typeof HTMLElement !== "undefined" &&
    Object.prototype.hasOwnProperty.call(HTMLElement.prototype, "popover");
}

function isPopoverOpen(el: HTMLElement): boolean {
  try {
    return el.matches(":popover-open");
  } catch {
    return false;
  }
}

function isModalDialog(el: Element): boolean {
  if (el.tagName !== "DIALOG") return false;
  try {
    return el.matches(":modal");
  } catch {
    return false;
  }
}

function isOpenPopover(el: Element): boolean {
  if (el.id === HOST_ID || !el.hasAttribute("popover")) return false;
  try {
    return el.matches(":popover-open");
  } catch {
    return false;
  }
}

/**
 * Top-layer containers Hone's host must live in while they are open:
 * - modal <dialog>s, which make everything outside them inert (a popover outside
 *   the modal is visible but ignores pointer events);
 * - open popovers, which light-dismiss on a pointerup outside themselves (a click
 *   on Hone's card would close the page's popover before the click lands).
 * Includes elements inside open shadow roots.
 */
function collectTopLayerContainers(root: Document | ShadowRoot, out: Element[]): void {
  for (const el of Array.from(root.querySelectorAll("dialog, [popover]"))) {
    if (isModalDialog(el) || isOpenPopover(el)) out.push(el);
  }
  for (const el of Array.from(root.querySelectorAll("*"))) {
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) collectTopLayerContainers(shadow, out);
  }
}

function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  for (let depth = 0; active && depth < 16; depth++) {
    const shadow = (active as HTMLElement).shadowRoot;
    if (shadow?.activeElement) {
      active = shadow.activeElement;
      continue;
    }
    break;
  }
  return active;
}

function isShadowRoot(node: Node | null): node is ShadowRoot {
  return !!node && node.nodeType === 11 && "host" in node;
}

function containsDeep(container: Element, node: Element): boolean {
  let current: Node | null = node;
  for (let depth = 0; current && depth < 32; depth++) {
    if (current === container) return true;
    if (current.parentNode) {
      current = current.parentNode;
      continue;
    }
    const root = current.getRootNode();
    current = isShadowRoot(root) ? root.host : null;
  }
  return false;
}

/**
 * The top-layer container the user is working in: the innermost modal dialog or
 * open popover that contains focus (or Hone's host, when focus moved into it).
 * With no focus inside any of them, the last modal dialog in tree order.
 */
export function findActiveModalDialog(doc: Document = document, host?: HTMLElement): HTMLElement | null {
  const containers: Element[] = [];
  collectTopLayerContainers(doc, containers);
  if (containers.length === 0) return null;
  const active = deepActiveElement(doc);
  const focusInHost = !!host && !!active && containsDeep(host, active);
  const probe = focusInHost ? host! : active;
  if (probe) {
    const owning = containers.filter((c) => containsDeep(c, probe) && c !== probe);
    if (owning.length) {
      // Innermost: the one contained by all others.
      const inner = owning.find((c) => owning.every((o) => o === c || containsDeep(o, c)));
      return (inner ?? owning[owning.length - 1]) as HTMLElement;
    }
  }
  const modals = containers.filter((c) => isModalDialog(c));
  return modals.length ? (modals[modals.length - 1] as HTMLElement) : null;
}

/** Show (or re-show) the host so it becomes the top-most top-layer element. */
export function promoteToTopLayer(host: HTMLElement): void {
  const el = host as PopoverElement;
  if (!supportsPopover(host) || !host.isConnected) return;
  try {
    if (isPopoverOpen(host)) el.hidePopover?.();
    el.showPopover?.();
  } catch {
    // Not connected or not a popover: leave it as a normal overlay.
  }
}

/**
 * Put the host where it can be seen and clicked: inside the active modal dialog
 * when there is one, otherwise directly under <html>. Re-promote to the top of
 * the top layer when moved, closed, or when another top-layer element opened.
 */
export function placeOverlayHost(host: HTMLElement, forcePromote = false): void {
  const modal = findActiveModalDialog(host.ownerDocument, host);
  const parent: Node = modal ?? host.ownerDocument.documentElement;
  let moved = false;
  if (host.parentNode !== parent) {
    parent.appendChild(host);
    moved = true;
  } else if (!host.isConnected) {
    host.ownerDocument.documentElement.appendChild(host);
    moved = true;
  }
  if (supportsPopover(host) && (moved || !isPopoverOpen(host) || forcePromote)) {
    promoteToTopLayer(host);
  }
}

/**
 * Turn the overlay host into a manual popover and keep it visible and
 * interactive above modal dialogs and popovers. Returns a cleanup function.
 */
export function keepInTopLayer(host: HTMLElement): () => void {
  const popover = supportsPopover(host);
  if (popover) {
    host.setAttribute("popover", "manual");
    Object.assign(host.style, POPOVER_RESET);
  }

  let scheduled = 0;
  let pendingPromote = false;
  let placing = false;

  const observerOptions: MutationObserverInit = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["open"],
  };

  // Dialog/popover "toggle" and "close" events are not composed, and mutations
  // inside a shadow tree are invisible to a document observer. X chat renders its
  // composer (and dialogs) in an open shadow root, so watch every open shadow
  // root too; otherwise closing or removing such a dialog leaves Hone's host
  // inside the hidden or detached dialog until the next focus change.
  const observedShadows = new Set<ShadowRoot>();

  const onToggle = (e: Event) => {
    if (e.target === host) return;
    const t = e.target as Element | null;
    if (t && (t.tagName === "DIALOG" || t.hasAttribute?.("popover"))) {
      schedule(isModalDialog(t) || isOpenPopover(t));
    }
  };
  const onClose = () => schedule(false);
  const onFocusIn = () => schedule(false);
  const onFullscreen = () => schedule(true);
  const onHostToggle = () => {
    if (popover && !isPopoverOpen(host)) schedule(true);
  };

  const nodeTouchesTopLayer = (node: Node): boolean => {
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    if (el === host) return true;
    if (el.tagName === "DIALOG" || el.hasAttribute("popover")) return true;
    if ((el as HTMLElement).shadowRoot) return true;
    if (el.contains(host)) return true;
    return el.querySelector("dialog, [popover]") !== null;
  };

  const observer = new MutationObserver((records) => {
    if (placing) return;
    if (!host.isConnected) {
      schedule(false);
      return;
    }
    for (const record of records) {
      if (record.type === "attributes") {
        if ((record.target as Element).tagName === "DIALOG") {
          schedule(true);
          return;
        }
        continue;
      }
      for (const node of record.addedNodes) {
        if (nodeTouchesTopLayer(node)) {
          schedule(false);
          return;
        }
      }
      for (const node of record.removedNodes) {
        if (nodeTouchesTopLayer(node)) {
          schedule(false);
          return;
        }
      }
    }
  });

  const watchShadowRoots = (root: Document | ShadowRoot) => {
    let pruned = false;
    if (root === document) {
      for (const shadow of Array.from(observedShadows)) {
        if (!shadow.host.isConnected) {
          shadow.removeEventListener("toggle", onToggle, true);
          shadow.removeEventListener("close", onClose, true);
          observedShadows.delete(shadow);
          pruned = true;
        }
      }
      if (pruned) {
        observer.disconnect();
        observer.observe(document, observerOptions);
        for (const shadow of observedShadows) {
          observer.observe(shadow, observerOptions);
        }
      }
    }
    for (const el of Array.from(root.querySelectorAll("*"))) {
      const shadow = (el as HTMLElement).shadowRoot;
      if (!shadow) continue;
      if (!observedShadows.has(shadow)) {
        observedShadows.add(shadow);
        observer.observe(shadow, observerOptions);
        shadow.addEventListener("toggle", onToggle, true);
        shadow.addEventListener("close", onClose, true);
      }
      watchShadowRoots(shadow);
    }
  };

  const place = (forcePromote: boolean) => {
    watchShadowRoots(document);
    placing = true;
    try {
      placeOverlayHost(host, forcePromote);
    } finally {
      // Let the mutations caused by the move itself be ignored.
      setTimeout(() => {
        placing = false;
      }, 0);
    }
  };

  const schedule = (forcePromote: boolean) => {
    pendingPromote ||= forcePromote;
    if (scheduled) return;
    scheduled = requestAnimationFrame(() => {
      const promote = pendingPromote;
      pendingPromote = false;
      scheduled = 0;
      place(promote);
    });
  };

  // <dialog> and [popover] fire "toggle" when they open or close. It does not
  // bubble, so listen in the capture phase. Our own hide/show must not loop.
  document.addEventListener("toggle", onToggle, true);
  document.addEventListener("close", onClose, true);
  document.addEventListener("fullscreenchange", onFullscreen, true);
  document.addEventListener("focusin", onFocusIn, true);
  host.addEventListener("toggle", onHostToggle);

  observer.observe(document, observerOptions);
  // Initial placement, after every observer and listener it relies on exists.
  place(true);

  return () => {
    if (scheduled) cancelAnimationFrame(scheduled);
    observer.disconnect();
    for (const shadow of observedShadows) {
      shadow.removeEventListener("toggle", onToggle, true);
      shadow.removeEventListener("close", onClose, true);
    }
    observedShadows.clear();
    document.removeEventListener("toggle", onToggle, true);
    document.removeEventListener("close", onClose, true);
    document.removeEventListener("fullscreenchange", onFullscreen, true);
    document.removeEventListener("focusin", onFocusIn, true);
    host.removeEventListener("toggle", onHostToggle);
  };
}

export { HOST_ID };
