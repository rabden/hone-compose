// Live-site pass: injects the real engine (isolated world) + main-world bridge into public
// editor demo pages, types a known multi-paragraph draft with trusted key events, then runs
// capture/apply exactly like the extension does. Usage: node live.mjs [--only name,name] [--json out]
import { chromium } from "playwright";
import { build } from "vite";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, ".out");
mkdirSync(out, { recursive: true });
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i === -1 ? null : argv[i + 1]; };
const only = opt("--only")?.split(",");
const engineDir = process.env.HONE_ENGINE ?? resolve(here, "../../src/content");
const define = { "process.env.NODE_ENV": '"production"', global: "globalThis" };

async function bundles() {
  const target = resolve(out, `engine-live-${process.env.HONE_ENGINE ? "ref" : "head"}`);
  await build({ logLevel: "error", configFile: false, define, resolve: { alias: { "@engine": engineDir } },
    build: { outDir: target, emptyOutDir: true, minify: false, lib: { entry: resolve(here, "engine-entry.ts"), formats: ["iife"], name: "honeEngine", fileName: () => "content.js" } } });
  await build({ logLevel: "error", configFile: false, define,
    build: { outDir: target, emptyOutDir: false, minify: false, lib: { entry: resolve(engineDir, "main-world-bridge.ts"), formats: ["iife"], name: "honeBridge", fileName: () => "bridge.js" } } });
  return { content: readFileSync(resolve(target, "content.js"), "utf8"), bridge: readFileSync(resolve(target, "bridge.js"), "utf8") };
}

const SITES = [
  { name: "lexical-playground", url: "https://playground.lexical.dev/", sel: "div[contenteditable=true]" },
  { name: "prosemirror-basic", url: "https://prosemirror.net/examples/basic/", sel: ".ProseMirror" },
  { name: "slate-richtext", url: "https://www.slatejs.org/examples/richtext", sel: "[data-slate-editor]" },
  { name: "quill-home", url: "https://quilljs.com/", sel: ".ql-editor" },
  { name: "draftjs-home", url: "https://draftjs.org/", sel: ".public-DraftEditor-content" },
  { name: "codemirror-home", url: "https://codemirror.net/try/", sel: ".cm-content" },
  // tiptap.dev embeds its demos in a cross-origin iframe; load the embed directly.
  { name: "tiptap-default", url: "https://embed.tiptap.dev/preview/Examples/Default", sel: ".tiptap" },
  { name: "ckeditor5-classic", url: "https://ckeditor.com/docs/ckeditor5/latest/examples/builds/classic-editor.html", sel: ".ck-editor__editable" },
  // Block editor like Notion: every paragraph is its own contenteditable inside a blob: iframe.
  { name: "gutenberg-blocks", url: "https://wordpress.org/gutenberg/", sel: "p.block-editor-rich-text__editable", block: true, container: ".is-root-container", wait: 9000 },
  { name: "tinymce-iframe", url: "https://www.tiny.cloud/docs/tinymce/latest/basic-example/", sel: "iframe.tox-edit-area__iframe", iframeBody: true },
];

const DRAFT = ["The quick brown fox jumps over the lazy dog.", "Second paragraph has a few words to rewrite.", "Final line wraps it up."];
const CASES = [
  { id: "field-multi", whole: true, replacement: "A brand new opening paragraph.\n\nA second paragraph, rewritten.\n\nAnd a closing line." },
  { id: "sel-inline", select: "quick brown fox", replacement: "swift auburn fox" },
  { id: "sel-cross", select: ["Second paragraph", "wraps it up."], replacement: "Second, tighter.\n\nIts own closing paragraph." },
];
const flat = (s) => s.replace(/[\u00a0\u200b\ufeff]/g, " ").replace(/\s+/g, " ").trim();

async function findEditor(page, site) {
  for (const f of page.frames()) {
    const h = await f.$(site.sel).catch(() => null);
    if (!h) continue;
    if (site.iframeBody) {
      const inner = await h.contentFrame();
      return { frame: inner, handle: await inner.$("body") };
    }
    return { frame: f, handle: h };
  }
  return null;
}

async function typeDraft(page, ed, site) {
  await ed.handle.click({ timeout: 3000 }).catch(() => ed.handle.evaluate((el) => el.focus()));
  // Select the whole editor through the DOM (keyboard Ctrl+A is hijacked by some demos).
  for (let i = 0; i < 3; i++) {
    await selectAll(ed);
    await page.keyboard.press("Delete");
    await page.waitForTimeout(100);
    if (!(await ed.handle.evaluate((el) => el.innerText.trim()))) break;
  }
  const lines = site.block ? [DRAFT[0]] : DRAFT;
  for (let i = 0; i < lines.length; i++) {
    if (i) await page.keyboard.press("Enter");
    await page.keyboard.type(DRAFT[i]); // trusted key events, so editors record undo levels like for a human
  }
  await page.waitForTimeout(200);
}

async function selectAll(ed) {
  await ed.handle.evaluate((el) => {
    el.focus();
    const sel = el.ownerDocument.getSelection();
    sel.selectAllChildren(el);
  });
}

async function selectText(ed, a, b) {
  return ed.frame.evaluate(([el, a, b]) => {
    const doc = el.ownerDocument;
    const w = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let s = null, e = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!s) { const i = n.data.indexOf(a); if (i >= 0) s = [n, i]; }
      if (s) { const j = n.data.indexOf(b); if (j >= 0 && (n !== s[0] || j >= s[1])) { e = [n, j + b.length]; break; } }
    }
    if (!s || !e) return false;
    doc.getSelection().setBaseAndExtent(s[0], s[1], e[0], e[1]);
    return true;
  }, [ed.handle, a, b]);
}

async function runCase(browser, b, site, c) {
  const page = await browser.newPage();
  await page.addInitScript({ content: b.bridge });
  const row = { site: site.name, scenario: c.id };
  try {
    await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(site.wait ?? 3500);
    const ed = await findEditor(page, site);
    if (!ed) { row.status = "EDITOR-NOT-FOUND"; return row; }
    if (site.block && c.id === "sel-cross") { row.status = "N/A"; return row; }
    await typeDraft(page, ed, site);
    // Real use has seconds between typing and an AI result; let editors close their undo group.
    await page.waitForTimeout(1200);
    const view = site.container ? await ed.handle.evaluateHandle((el, c) => el.closest(c), site.container) : ed.handle;
    const viewText = () => view.evaluate((el) => el.innerText);
    const before = await viewText();
    if (!flat(before).includes(flat((site.block ? [DRAFT[0]] : DRAFT).join(" ")))) { row.status = "SETUP-FAILED"; row.before = before.slice(0, 200); return row; }
    if (c.whole) await selectAll(ed);
    else if (Array.isArray(c.select)) { if (!(await selectText(ed, c.select[0], c.select[1]))) { row.status = "SETUP-FAILED"; return row; } }
    else if (!(await selectText(ed, c.select, c.select))) { row.status = "SETUP-FAILED"; return row; }
    await page.waitForTimeout(150);
    const cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "hone-content", grantUniveralAccess: true });
    await cdp.send("Runtime.evaluate", { expression: b.content, contextId: executionContextId });
    const ev = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", { expression, contextId: executionContextId, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    if (process.env.LIVE_DEBUG) console.log("html-before:", (await ed.handle.evaluate((el) => el.outerHTML)).slice(0, 600));
    const cap = await ev("__hone.capture()");
    row.adapter = cap.adapter;
    if (!cap.ok) { row.status = "NO-ADAPTER"; row.reason = cap.reason; return row; }
    const res = await ev(`__hone.apply(${JSON.stringify(c.replacement)})`);
    if (process.env.LIVE_DEBUG) {
      console.log("span:", JSON.stringify(cap.span).slice(0, 300), "snapLen", cap.snapshot.length);
      console.log("engine-after:", JSON.stringify(res.after).slice(-300), JSON.stringify(res.result));
      console.log("html-after:", (await ed.handle.evaluate((el) => el.outerHTML)).slice(0, 900));
      for (const t of [0, 50, 100, 200, 400]) { await page.waitForTimeout(t ? 50 : 0); console.log(t, JSON.stringify(await ed.handle.evaluate((el) => el.innerText)).slice(0, 120)); }
    }
    await page.waitForTimeout(300);
    const after = await viewText();
    let expected;
    if (c.whole && site.block) expected = before.replace(DRAFT[0], c.replacement);
    else if (c.whole) expected = c.replacement;
    else {
      const [a, z] = Array.isArray(c.select) ? c.select : [c.select, c.select];
      const s = before.indexOf(a), e = before.indexOf(z, s) + z.length;
      expected = before.slice(0, s) + c.replacement + before.slice(e);
    }
    const landed = flat(after) === flat(expected);
    const r = res.result ?? {};
    row.committed = !!r.committed; row.clipboard = !r.committed && !!r.suggestClipboardPaste; row.strategy = r.strategy; row.ms = res.ms;
    row.status = landed && row.committed ? "PASS" : landed && row.clipboard ? "LANDED+CLIPBOARD" : landed ? "LANDED-UNREPORTED"
      : flat(after) !== flat(before) ? (row.committed ? "WRONG-TEXT(committed)" : "CORRUPT") : row.clipboard ? "CLIPBOARD" : "NOOP";
    // Paragraph structure (not only words) must match for multi-paragraph replacements.
    if (landed && /\n/.test(c.replacement)) {
      const paras = (s) => s.split(/\n+/).map((x) => x.trim()).filter(Boolean).length;
      row.paragraphsOk = paras(after) === paras(expected);
      if (!row.paragraphsOk) row.status = "PARAGRAPHS-MERGED";
    }
    if (!landed) { row.after = after.slice(0, 300); row.expected = expected.slice(0, 300); }
    if (landed) {
      for (let i = 0; i < 3 && flat(await viewText()) !== flat(before); i++) {
        await page.keyboard.press("Control+z"); await page.waitForTimeout(200);
        row.undo = i + 1;
        if (process.env.LIVE_DEBUG) console.log("undo", i + 1, JSON.stringify(await viewText()).slice(0, 160));
      }
      if (flat(await viewText()) !== flat(before)) {
        row.undo = "FAIL";
        row.afterUndo = (await viewText()).slice(0, 200);
      }
    }
  } catch (e) {
    row.status = "ERROR"; row.error = String(e).slice(0, 300);
  } finally {
    await page.close();
  }
  return row;
}

const b = await bundles();
const browser = await chromium.launch({ headless: true });
const rows = [];
for (const site of SITES.filter((s) => !only || only.includes(s.name))) {
  for (const c of CASES) {
    const row = await runCase(browser, b, site, c);
    rows.push(row);
    if (process.env.LIVE_DEBUG && row.afterUndo !== undefined) console.log("afterUndo:", JSON.stringify(row.afterUndo));
    console.log(`${site.name.padEnd(20)} ${c.id.padEnd(12)} ${row.status}${row.undo !== undefined ? ` undo=${row.undo}` : ""} ${row.strategy ?? ""} ${row.adapter ?? ""} ${row.error ?? row.reason ?? ""}`);
  }
}
await browser.close();
console.log(`\nlive: ${rows.filter((r) => r.status === "PASS").length}/${rows.length} PASS`);
if (opt("--json")) writeFileSync(opt("--json"), JSON.stringify(rows, null, 2));
