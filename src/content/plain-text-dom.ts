/** One newline-aware offset model for editor text, selections and highlights. */

export type DomPoint = { node: Node; offset: number };
export type PointAffinity = "start" | "end";
type TextRun = { start: number; end: number; from: DomPoint; to: DomPoint; text: boolean };

const BLOCK_TAGS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "DL", "DT", "DD",
  "FIGCAPTION", "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6",
  "HEADER", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "UL",
]);

const VOID_NON_TEXT_TAGS = new Set([
  "AUDIO", "CANVAS", "EMBED", "HR", "IFRAME", "IMG", "INPUT",
  "OBJECT", "SELECT", "SVG", "TEXTAREA", "VIDEO",
]);

/** Realm-safe: nodes inside iframes are not `instanceof` the top window's Element. */
function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}

export function getPlainTextMap(root: HTMLElement) {
  const chunks: string[] = [];
  const runs: TextRun[] = [];
  const offsets = new Map<Node, number[]>();
  let length = 0;
  let lastChar = "";

  function append(value: string, from: DomPoint, to: DomPoint, text = false) {
    if (!value) return;
    chunks.push(value);
    runs.push({ start: length, end: length + value.length, from, to, text });
    length += value.length;
    lastChar = value.at(-1)!;
  }

  function ignored(node: Node): boolean {
    return isElement(node) && (
      ["SCRIPT", "STYLE", "TEMPLATE"].includes(node.tagName) ||
      node.hasAttribute("hidden") ||
      node.hasAttribute("data-slate-zero-width") ||
      node.hasAttribute("data-slate-placeholder")
    );
  }

  function isIgnorableTrailing(node: Node): boolean {
    if (node.nodeType === Node.COMMENT_NODE || ignored(node)) return true;
    if (node.nodeType === Node.TEXT_NODE) return !node.textContent;
    if (!isElement(node)) return false;
    if (BLOCK_TAGS.has(node.tagName) || node.tagName === "BR" || VOID_NON_TEXT_TAGS.has(node.tagName)) {
      return false;
    }
    return Array.from(node.childNodes).every(isIgnorableTrailing);
  }

  function nextIsBlock(siblings: Node[], index: number): boolean {
    for (let j = index + 1; j < siblings.length; j++) {
      const next = siblings[j];
      if (next.nodeType === Node.COMMENT_NODE || ignored(next)) continue;
      if (next.nodeType === Node.TEXT_NODE && !next.textContent) continue;
      return isElement(next) && BLOCK_TAGS.has(next.tagName);
    }
    return false;
  }

  function pinOffsets(node: Node, pos: number): void {
    if (node.nodeType === Node.TEXT_NODE) {
      offsets.set(node, [pos]);
      return;
    }
    const childCount = node.childNodes.length;
    offsets.set(node, new Array(childCount + 1).fill(pos));
    for (let i = 0; i < childCount; i++) {
      pinOffsets(node.childNodes[i], pos);
    }
  }

  function walk(node: Node, trailingInBlock: boolean): Node | null {
    if (node.nodeType === Node.TEXT_NODE) {
      offsets.set(node, [length]);
      const value = node.textContent ?? "";
      append(value, { node, offset: 0 }, { node, offset: value.length }, true);
      return null;
    }
    const children = Array.from(node.childNodes);
    const boundaries: number[] = [];
    offsets.set(node, boundaries);
    let lastMeaningful = children.length - 1;
    while (lastMeaningful >= 0 && isIgnorableTrailing(children[lastMeaningful])) {
      lastMeaningful--;
    }
    let previous: Node | null = null;
    let previousBlock = false;
    let previousEmptyNode: Node | null = null;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      boundaries[i] = length;
      if (ignored(child) || child.nodeType === Node.COMMENT_NODE) {
        pinOffsets(child, length);
        continue;
      }
      const block = isElement(child) && BLOCK_TAGS.has(child.tagName);
      if (previous && (block || previousBlock) && (lastChar !== "\n" || previousEmptyNode !== null)) {
        const from = previousEmptyNode
          ? { node: previousEmptyNode, offset: 0 }
          : runs.at(-1)!.to;
        append("\n", from, { node: child, offset: 0 });
      }
      boundaries[i] = length;
      const before = length;
      let childEmptyNode: Node | null = null;
      if (isElement(child) && child.tagName === "BR") {
        // Editors keep a final BR inside a block (even wrapped in inline spans) as a caret placeholder.
        // A BR directly followed by a block ends a line that the block would end anyway: it
        // renders no extra line (Chrome leaves exactly this behind in Gmail-style markup).
        // On an otherwise empty line the BR is what makes that blank line visible, so it counts.
        const lineHasContent = length > 0 && lastChar !== "\n";
        const placeholder = (trailingInBlock && i === lastMeaningful) ||
          (lineHasContent && nextIsBlock(children, i));
        offsets.set(child, [length]);
        if (!placeholder) append("\n", { node, offset: i }, { node, offset: i + 1 });
      } else {
        const isTrailing = trailingInBlock && i === lastMeaningful;
        childEmptyNode = walk(child, block ? true : isTrailing);
      }
      if (block) {
        previous = child;
        previousBlock = true;
        previousEmptyNode = length === before ? (childEmptyNode ?? child) : childEmptyNode;
      } else if (length > before) {
        previous = child;
        previousBlock = false;
        previousEmptyNode = childEmptyNode;
      }
    }
    boundaries[children.length] = length;
    return previousEmptyNode;
  }
  walk(root, true);

  function pointAt(index: number, affinity?: PointAffinity): DomPoint {
    if (runs.length === 0) return { node: root, offset: 0 };
    const target = Math.max(0, Math.min(index, length));
    if (target === length) return runs.at(-1)!.to;

    let lo = 0;
    let hi = runs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (runs[mid].end <= target) lo = mid + 1;
      else hi = mid - 1;
    }
    const run = runs[lo];
    if (!run) return runs.at(-1)!.to;

    if (target > 0 && run.start === target && (
      affinity === "end" ||
      (affinity === undefined && runs[lo - 1].text && !run.text)
    )) {
      return runs[lo - 1].to;
    }

    if (run.text) return { node: run.from.node, offset: target - run.start };
    return run.from;
  }

  function rangePoints(start: number, end: number): { from: DomPoint; to: DomPoint } {
    const s = Math.max(0, Math.min(start, length));
    const e = Math.max(s, Math.min(end, length));
    if (e === s) {
      const point = pointAt(s);
      return { from: point, to: point };
    }
    return { from: pointAt(s, "start"), to: pointAt(e, "end") };
  }

  function offsetAt(node: Node, offset: number): number {
    const values = offsets.get(node);
    if (!values) throw new Error("Point is outside the editor text");
    if (node.nodeType === Node.TEXT_NODE) {
      return values[0] + Math.max(0, Math.min(offset, node.textContent?.length ?? 0));
    }
    return values[Math.max(0, Math.min(offset, values.length - 1))] ?? 0;
  }

  return { text: chunks.join(""), pointAt, rangePoints, offsetAt };
}

export function extractPlainText(root: HTMLElement): string {
  return getPlainTextMap(root).text;
}

export function offsetFromDomPoint(root: HTMLElement, node: Node, offset: number): number {
  return getPlainTextMap(root).offsetAt(node, offset);
}

export function domPointFromOffset(
  root: HTMLElement,
  charIndex: number,
  affinity?: PointAffinity,
): DomPoint {
  return getPlainTextMap(root).pointAt(charIndex, affinity);
}

export function domRangePoints(
  root: HTMLElement,
  start: number,
  end: number,
): { from: DomPoint; to: DomPoint } {
  return getPlainTextMap(root).rangePoints(start, end);
}

export function setDomSelectionByOffsets(
  root: HTMLElement,
  start: number,
  end: number,
  options?: { focus?: boolean },
): boolean {
  const map = getPlainTextMap(root);
  if (start < 0 || end < start || end > map.text.length) return false;
  const { from, to } = map.rangePoints(start, end);
  try {
    if (options?.focus !== false) root.focus({ preventScroll: true });
    const selection = getEditorSelection(root);
    if (!selection) return false;
    // setBaseAndExtent is the one call that reliably lands inside shadow trees.
    selection.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
    return true;
  } catch {
    return false;
  }
}

/** The Selection object that governs `root` (its own iframe document, not the top one). */
export function getEditorSelection(root: Node): Selection | null {
  const doc = root.ownerDocument ?? (root as Document);
  return doc.defaultView?.getSelection() ?? doc.getSelection?.() ?? null;
}

type ComposedSelection = Selection & {
  getComposedRanges?: (options?: { shadowRoots: ShadowRoot[] } | ShadowRoot) => StaticRange[];
};

/**
 * The live selection range as seen from inside `root`. A plain getRangeAt() is
 * retargeted to the shadow host when the editor lives in a shadow tree, so shadow
 * editors go through getComposedRanges (or Chrome's ShadowRoot.getSelection).
 */
export function readEditorRange(root: Node): { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number } | null {
  const rootNode = root.getRootNode();
  const selection = getEditorSelection(root) as ComposedSelection | null;
  if (!selection || selection.rangeCount === 0) return null;
  if (rootNode.nodeType === 11 && "host" in rootNode) {
    try {
      if (typeof selection.getComposedRanges === "function") {
        let ranges: StaticRange[];
        try {
          ranges = selection.getComposedRanges({ shadowRoots: [rootNode as ShadowRoot] });
        } catch {
          ranges = selection.getComposedRanges(rootNode as ShadowRoot);
        }
        if (ranges[0]) return ranges[0];
      }
      const legacy = (rootNode as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.();
      if (legacy && legacy.rangeCount > 0) return legacy.getRangeAt(0);
    } catch {
      // fall through to the document selection
    }
  }
  return selection.getRangeAt(0);
}

export function selectPlainTextRange(
  root: HTMLElement,
  start: number,
  end: number,
  expectedSlice: string,
  options?: { focus?: boolean },
): boolean {
  const slice = extractPlainText(root).slice(start, end);
  if (slice !== expectedSlice && slice.replace(/\u00a0/g, " ") !== expectedSlice.replace(/\u00a0/g, " ")) return false;
  return setDomSelectionByOffsets(root, start, end, options);
}

export function plainTextContains(root: HTMLElement, fragment: string): boolean {
  return extractPlainText(root).includes(fragment);
}
