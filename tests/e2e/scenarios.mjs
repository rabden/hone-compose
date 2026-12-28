// Plain-text model: "\n" separates paragraphs, "" is an empty paragraph (blank line).
export const BEFORE = [
  "The quick brown fox jumps over the lazy dog near the riverbank.",
  "",
  "Second paragraph has a few more words to rewrite.",
  "It continues on a soft new line.",
  "",
  "Final paragraph wraps things up.",
].join("\n");

const LONG = Array.from({ length: 10 }, (_, i) =>
  `Paragraph ${i + 1} of a long draft. ` + "This sentence exists to make the text realistically long. ".repeat(6).trim()).join("\n\n");

export const SCENARIOS = [
  {
    id: "field-multi",
    desc: "whole field, multi-paragraph -> multi-paragraph",
    before: BEFORE,
    select: null,
    replacement: "A brand new opening paragraph that reads better.\n\nA second paragraph, rewritten by the AI.\nWith a soft break.\n\nAnd a closing line.",
    undo: true,
  },
  {
    id: "sel-cross",
    desc: "partial selection across paragraphs -> text with paragraph break",
    before: BEFORE,
    select: ["Second paragraph", "soft new line."],
    replacement: "Second paragraph, now tighter.\n\nIt flows into its own paragraph.",
    undo: true,
  },
  {
    id: "sel-inline",
    desc: "partial selection inside one line -> single line",
    before: BEFORE,
    select: ["quick brown fox", "quick brown fox"],
    replacement: "swift auburn fox",
    undo: true,
  },
  {
    id: "select-all",
    desc: "Ctrl+A then multi-paragraph replacement (selection anchored on element boundaries)",
    before: BEFORE,
    select: null,
    selectAll: true,
    replacement: "A brand new opening paragraph that reads better.\n\nA second paragraph, rewritten by the AI.\nWith a soft break.\n\nAnd a closing line.",
    undo: true,
  },
  {
    id: "field-collapse",
    desc: "whole field, multi-paragraph -> one line",
    before: BEFORE,
    select: null,
    replacement: "Everything now fits on one line.",
  },
  {
    id: "sel-to-multi",
    desc: "one-line selection -> three paragraphs",
    before: BEFORE,
    select: ["Final paragraph", "things up."],
    replacement: "Closing one.\n\nClosing two.\n\nClosing three.",
  },
  {
    id: "triple-click",
    desc: "triple-click a paragraph (selection includes its line break) -> rewritten paragraph",
    before: BEFORE,
    triple: "quick brown",
    tripleEnd: "riverbank.",
    replacement: "A swift auburn fox leaps over the sleepy dog by the river.",
    undo: true,
  },
  {
    id: "long",
    desc: "long multi-paragraph field (~4k chars)",
    before: LONG,
    select: null,
    replacement: LONG.replace(/realistically/g, "genuinely").replace(/Paragraph/g, "Section"),
  },
  {
    id: "whitespace",
    desc: "double spaces, blank lines, trailing space",
    before: BEFORE,
    select: null,
    replacement: "Two  spaces inside.\n\n\nTwo blank lines above. \nEnd.",
  },
];

/**
 * Expected editor model after the replace, computed from the model before it.
 * Single-line inputs cannot hold newlines: the engine must join paragraphs with a space.
 */
export function expectedFor(fixture, sc, before, fieldRange) {
  let [start, end] = fieldRange ?? [0, before.length];
  const sel = sc.select;
  if (sc.triple) {
    // A triple-clicked line is replaced; its line break must survive.
    start = before.lastIndexOf("\n", before.indexOf(sc.triple)) + 1;
    const nl = before.indexOf("\n", start);
    end = nl === -1 ? before.length : nl;
  } else if (sel) {
    start = before.indexOf(sel[0]);
    end = before.indexOf(sel[1], start) + sel[1].length;
  }
  let repl = sc.replacement;
  if (fixture === "input") repl = repl.replace(/[ \t]*\n+[ \t]*/g, " ");
  return before.slice(0, start) + repl + before.slice(end);
}
