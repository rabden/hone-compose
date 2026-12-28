/**
 * Same-origin iframe support for Hone's UI.
 *
 * Focus, keyboard, pointer and scroll events fired inside a child frame never
 * reach the parent document, and a content script without "all_frames" does not
 * run inside the child frame at all. LinkedIn renders its messaging UI (the chat
 * bubbles and the /messaging page) inside a same-origin
 * `iframe[data-testid="interop-iframe"]`, so focusing its composer never told
 * Hone about the field: no trigger dot, no options menu, no live underlines.
 *
 * Running the content script in every frame would mount a second overlay inside
 * each editor iframe (TinyMCE, CKEditor 4), and an overlay mounted inside a
 * small iframe is clipped by that iframe's viewport. Instead the top frame's
 * overlay stays the only one, and it listens to the documents of same-origin
 * descendant frames directly (including frames inside open shadow roots and
 * nested frames).
 */

type Listener = (event: Event) => void;

interface Registration {
  type: string;
  listener: Listener;
  options?: boolean | AddEventListenerOptions;
}

interface FrameRecord {
  frame: HTMLIFrameElement;
  doc: Document | null;
  onLoad: () => void;
}

const registrations = new Set<Registration>();
const frames = new Map<HTMLIFrameElement, FrameRecord>();
const observedRoots = new Map<Document | ShadowRoot, MutationObserver>();
let discoveryActive = false;
let discoveryScheduled = false;

/** The frame's document when it is same-origin and accessible, else null. */
export function sameOriginFrameDocument(frame: Element): Document | null {
  if (frame.tagName !== "IFRAME" && frame.tagName !== "FRAME") return null;
  try {
    const doc = (frame as HTMLIFrameElement).contentDocument;
    // Accessing the documentElement of a cross-origin frame throws.
    if (doc) void doc.documentElement;
    return doc;
  } catch {
    return null;
  }
}

function addTo(target: EventTarget, reg: Registration): void {
  target.addEventListener(reg.type, reg.listener, reg.options);
}

function removeFrom(target: EventTarget, reg: Registration): void {
  target.removeEventListener(reg.type, reg.listener, reg.options);
}

function deepActiveInDocument(doc: Document): Element | null {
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

function attachDocument(doc: Document, adoptFocused = false, frameEl?: HTMLIFrameElement): void {
  const win = doc.defaultView;
  if (!win) return;
  for (const reg of registrations) addTo(win, reg);
  if (!adoptFocused) return;

  const active = deepActiveInDocument(doc);
  const frameFocused =
    doc.hasFocus() ||
    (!!frameEl && frameEl.ownerDocument.activeElement === frameEl);
  if (frameFocused && active && active !== doc.body) {
    const syntheticEvent = {
      type: "focusin",
      target: active,
      currentTarget: win,
      composedPath: () => [active],
    } as unknown as FocusEvent;
    for (const reg of registrations) {
      if (reg.type === "focusin") reg.listener(syntheticEvent);
    }
  }
}

function detachDocument(doc: Document | null): void {
  const win = doc?.defaultView;
  if (!win) return;
  for (const reg of registrations) {
    try {
      removeFrom(win, reg);
    } catch {
      /* frame already gone */
    }
  }
}

function releaseDocumentRoots(doc: Document | null): void {
  if (!doc) return;
  // Untrack any nested frames that lived inside the replaced/removed document.
  for (const [childFrame, childRecord] of Array.from(frames)) {
    if (childRecord.frame.ownerDocument === doc) {
      untrackFrame(childFrame);
    }
  }
  const docObserver = observedRoots.get(doc);
  if (docObserver) {
    docObserver.disconnect();
    observedRoots.delete(doc);
  }
  for (const [root, obs] of Array.from(observedRoots)) {
    if ("host" in root && root.ownerDocument === doc) {
      obs.disconnect();
      observedRoots.delete(root);
    }
  }
}

function pruneInactiveRoots(): void {
  const activeDocs = new Set<Document>([document]);
  for (const record of frames.values()) {
    if (record.frame.isConnected && record.doc) {
      activeDocs.add(record.doc);
    }
  }
  for (const [root, obs] of Array.from(observedRoots)) {
    if ("host" in root) {
      if (!root.host.isConnected || !activeDocs.has(root.ownerDocument)) {
        obs.disconnect();
        observedRoots.delete(root);
      }
    } else if (!activeDocs.has(root)) {
      obs.disconnect();
      observedRoots.delete(root);
    }
  }
}

function trackFrame(frame: HTMLIFrameElement): void {
  if (frames.has(frame)) {
    refreshFrame(frame);
    return;
  }
  const record: FrameRecord = { frame, doc: null, onLoad: () => refreshFrame(frame) };
  frames.set(frame, record);
  frame.addEventListener("load", record.onLoad, true);
  refreshFrame(frame);
}

function refreshFrame(frame: HTMLIFrameElement): void {
  const record = frames.get(frame);
  if (!record) return;
  const doc = sameOriginFrameDocument(frame);
  if (doc === record.doc) {
    // Same document, but registrations added after the frame was first seen
    // still need attaching. addEventListener ignores an identical duplicate.
    if (doc) {
      attachDocument(doc);
      discover(doc);
    }
    return;
  }
  const prevDoc = record.doc;
  detachDocument(prevDoc);
  releaseDocumentRoots(prevDoc);
  record.doc = doc;
  if (doc) {
    attachDocument(doc, true, frame);
    discover(doc);
  }
}

function untrackFrame(frame: HTMLIFrameElement): void {
  const record = frames.get(frame);
  if (!record) return;
  frame.removeEventListener("load", record.onLoad, true);
  detachDocument(record.doc);
  frames.delete(frame);
  releaseDocumentRoots(record.doc);
}

function scheduleDiscovery(): void {
  if (discoveryScheduled || !discoveryActive) return;
  discoveryScheduled = true;
  setTimeout(() => {
    discoveryScheduled = false;
    if (!discoveryActive) return;
    discover(document);
    for (const [frame, record] of Array.from(frames)) {
      if (!frame.isConnected) untrackFrame(frame);
      else if (record.doc) discover(record.doc);
    }
    pruneInactiveRoots();
  }, 0);
}

function discover(root: Document | ShadowRoot): void {
  if (!discoveryActive) return;
  if (!observedRoots.has(root)) {
    const observer = new MutationObserver(() => scheduleDiscovery());
    observer.observe(root, { childList: true, subtree: true });
    observedRoots.set(root, observer);
  }
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
      trackFrame(el as HTMLIFrameElement);
    }
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) discover(shadow);
  }
}

function ensureObserver(): void {
  if (discoveryActive) return;
  discoveryActive = true;
  discover(document);
}

/**
 * Like `window.addEventListener`, but the listener also receives events from
 * every accessible same-origin descendant frame, including frames added later.
 * Listeners run on the frame's window in the capture phase when requested, so
 * `event.target` is the real element inside the frame.
 */
export function addDeepEventListener(
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions,
): () => void {
  const fn: Listener = typeof listener === "function"
    ? listener
    : (event) => listener.handleEvent(event);
  const reg: Registration = { type, listener: fn, options };
  registrations.add(reg);
  addTo(window, reg);
  ensureObserver();
  discover(document);
  for (const record of frames.values()) {
    // A frame may have navigated since it was last seen.
    // refreshFrame attaches every registration when the frame's document changed.
    refreshFrame(record.frame);
  }
  return () => {
    registrations.delete(reg);
    removeFrom(window, reg);
    for (const record of frames.values()) {
      const win = record.doc?.defaultView;
      if (!win) continue;
      try {
        removeFrom(win, reg);
      } catch {
        /* frame gone */
      }
    }
  };
}

/** Documents of accessible same-origin descendant frames (nested included). */
export function descendantFrameDocuments(): Document[] {
  ensureObserver();
  discover(document);
  const docs: Document[] = [];
  for (const record of frames.values()) {
    if (record.frame.isConnected && record.doc) docs.push(record.doc);
  }
  return docs;
}

/**
 * The deepest element with focus across shadow roots and same-origin frames,
 * even when focus sits in a frame whose <iframe> is not the active element of
 * its parent (e.g. focus moved there programmatically).
 */
export function findDeepActiveEditable(isEditable: (el: Element) => boolean): Element | null {
  const docs = [document, ...descendantFrameDocuments()];
  for (const doc of docs) {
    const active = deepActiveInDocument(doc);
    if (active && active !== doc.body && isEditable(active)) {
      // Only trust it when the frame itself is focused or the document has focus.
      const win = doc.defaultView;
      if (doc === document || win?.document.hasFocus()) return active;
    }
  }
  return null;
}

function collectShadowRoots(root: Document | ShadowRoot, out: ShadowRoot[] = []): ShadowRoot[] {
  for (const el of Array.from(root.querySelectorAll("*"))) {
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) {
      out.push(shadow);
      collectShadowRoots(shadow, out);
    }
  }
  return out;
}

/**
 * Observe childList mutations in the top document, accessible open shadow roots,
 * and every accessible same-origin descendant frame, including frames/shadows added later.
 * Mutations inside a child frame or shadow root are invisible to an observer on the parent.
 */
export function observeDeepMutations(callback: () => void): () => void {
  ensureObserver();
  discover(document);
  const observers = new Map<Node, MutationObserver>();
  let scheduled = false;
  let syncTimer: number | null = null;
  let disposed = false;

  const scheduleSync = () => {
    if (scheduled || disposed) return;
    scheduled = true;
    syncTimer = window.setTimeout(() => {
      syncTimer = null;
      scheduled = false;
      if (!disposed) sync();
    }, 0);
  };

  function sync() {
    if (disposed) return;
    const docs = [document, ...descendantFrameDocuments()];
    const targets = new Set<Node>();
    for (const doc of docs) {
      if (doc.documentElement) targets.add(doc.documentElement);
      for (const shadow of collectShadowRoots(doc)) {
        targets.add(shadow);
      }
    }
    for (const target of targets) {
      if (observers.has(target)) continue;
      const observer = new MutationObserver(() => {
        if (disposed) return;
        callback();
        scheduleSync();
      });
      observer.observe(target, { childList: true, subtree: true });
      observers.set(target, observer);
    }
    for (const [target, observer] of Array.from(observers)) {
      if (!targets.has(target)) {
        observer.disconnect();
        observers.delete(target);
      }
    }
  }
  // Frame discovery itself is async (setTimeout 0); poll lightly for new frames.
  const interval = window.setInterval(sync, 1000);
  sync();
  return () => {
    disposed = true;
    window.clearInterval(interval);
    if (syncTimer !== null) {
      window.clearTimeout(syncTimer);
      syncTimer = null;
    }
    scheduled = false;
    for (const observer of observers.values()) observer.disconnect();
    observers.clear();
  };
}
