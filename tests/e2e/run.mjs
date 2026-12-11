// Usage: node run.mjs [--engine label=dir ...] [--ref label=gitref ...] [--only fixture,fixture] [--scenario id,id] [--json out.json]
import { build } from "vite";
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SCENARIOS, expectedFor } from "./scenarios.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const out = resolve(here, ".out");
const args = process.argv.slice(2);
const opt = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const engines = {};
for (const e of opt("--engine")) { const [k, v] = e.split("="); engines[k] = resolve(v); }
for (const r of opt("--ref")) {
  const [k, ref] = r.split("=");
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "--short", ref]).toString().trim();
  const dir = resolve(repo, "..", "hone-worktrees", `ref-${sha}`);
  if (!existsSync(dir)) execFileSync("git", ["-C", repo, "worktree", "add", "--detach", "-f", dir, sha], { stdio: "ignore" });
  engines[k] = resolve(dir, "src/content");
}
if (!Object.keys(engines).length) engines.head = resolve(repo, "src/content");
const only = opt("--only")[0]?.split(",");
const onlySc = opt("--scenario")[0]?.split(",");
const quiet = { logLevel: "error" };
const define = { "process.env.NODE_ENV": '"production"', global: "globalThis" };

async function buildFixtures() {
  const dir = resolve(here, "fixtures");
  const input = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".html")).map((f) => [f.replace(".html", ""), resolve(dir, f)]));
  const { draft, ...rest } = input;
  await build({ ...quiet, configFile: false, root: dir, base: "./", define, build: { outDir: resolve(out, "fixtures"), emptyOutDir: true, rollupOptions: { input: rest }, minify: false } });
  // Draft.js needs React 18 (it relies on internals React 19 removed).
  const nm = resolve(here, "node_modules");
  await build({ ...quiet, configFile: false, root: dir, base: "./", define,
    resolve: { alias: [
      { find: /^react$/, replacement: resolve(nm, "react18") },
      { find: /^react\/(.*)$/, replacement: resolve(nm, "react18") + "/$1" },
      { find: /^react-dom$/, replacement: resolve(nm, "react-dom18") },
      { find: /^react-dom\/(.*)$/, replacement: resolve(nm, "react-dom18") + "/$1" },
      { find: /^react18$/, replacement: resolve(nm, "react18") },
      { find: /^react-dom18(.*)$/, replacement: resolve(nm, "react-dom18") + "$1" },
    ] },
    build: { outDir: resolve(out, "fixtures"), emptyOutDir: false, rollupOptions: { input: { draft } }, minify: false } });
}
async function buildEngine(label, dir) {
  const target = resolve(out, `engine-${label}`);
  await build({ ...quiet, configFile: false, define, resolve: { alias: { "@engine": dir } },
    build: { outDir: target, emptyOutDir: true, minify: false, lib: { entry: resolve(here, "engine-entry.ts"), formats: ["iife"], name: "honeEngine", fileName: () => "content.js" } } });
  await build({ ...quiet, configFile: false, define,
    build: { outDir: target, emptyOutDir: false, minify: false, lib: { entry: resolve(dir, "main-world-bridge.ts"), formats: ["iife"], name: "honeBridge", fileName: () => "bridge.js" } } });
  await build({ ...quiet, configFile: false, define,
    build: { outDir: target, emptyOutDir: false, minify: false, lib: { entry: resolve(here, "harness-main.ts"), formats: ["iife"], name: "honeHarness", fileName: () => "harness.js" } } });
  return { content: readFileSync(resolve(target, "content.js"), "utf8"), bridge: readFileSync(resolve(target, "bridge.js"), "utf8"), harness: readFileSync(resolve(target, "harness.js"), "utf8") };
}

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
function serve(root) {
  return new Promise((ok) => {
    const server = createServer((req, res) => {
      const path = resolve(root, "." + decodeURIComponent(new URL(req.url, "http://x").pathname));
      if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": MIME[extname(path)] ?? "application/octet-stream" }).end(readFileSync(path));
    }).listen(0, "127.0.0.1", () => ok(server));
  });
}

const FIXTURES = ["textarea", "input", "react-textarea", "ce-plain", "ce-plain?tag=div", "gmail", "outlook", "medium",
  "shadow-ce", "iframe-ce", "placeholder-ce", "async-ce", "lexical", "lexical?mode=plain", "slate", "prosemirror", "prosemirror?heading=1", "tiptap", "quill2", "quill2?heading=1", "quill1", "draft",
  "codemirror", "notion", "gdocs"];
/** A real triple-click (trusted mouse events) on the line containing `needle`. */
async function tripleClick(page, needle) {
  const box = await page.evaluate((n) => {
    const t = window.fixture.target();
    if (t.tagName === "TEXTAREA" || t.tagName === "INPUT") return null;
    const frame = t.ownerDocument.defaultView.frameElement;
    const fr = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
    const walker = t.ownerDocument.createTreeWalker(t, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const i = node.data.indexOf(n);
      if (i < 0) continue;
      const r = t.ownerDocument.createRange();
      r.setStart(node, i);
      r.setEnd(node, i + 1);
      const b = r.getBoundingClientRect();
      return { x: fr.left + (frame?.clientLeft ?? 0) + b.left + 2, y: fr.top + (frame?.clientTop ?? 0) + b.top + b.height / 2 };
    }
    return null;
  }, needle);
  if (box) {
    await page.mouse.click(box.x, box.y, { clickCount: 3 });
    return;
  }
  // Native fields / canvas editors: select the line plus its break, like a triple-click does.
  const ok = await page.evaluate((n) => {
    const model = window.fixture.modelText();
    const s = model.lastIndexOf("\n", model.indexOf(n)) + 1;
    const nl = model.indexOf("\n", s);
    const e = nl === -1 ? model.length : nl + 1;
    const t = window.fixture.target();
    t.focus();
    if (window.gdocsSelect) { window.gdocsSelect(s, e); return true; }
    if ("setSelectionRange" in t) { t.setSelectionRange(s, e); return true; }
    return false;
  }, needle);
  if (!ok) throw new Error("triple-click target not found");
}

const norm = (s) => s.replace(/\u00a0/g, " ").replace(/ +(?=\n|$)/g, "");

async function isolatedEval(page, cdp, worldCache, expression) {
  let ctx = worldCache.id;
  if (!ctx) {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    ({ executionContextId: ctx } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "hone-content", grantUniveralAccess: true }));
    worldCache.id = ctx;
    await cdp.send("Runtime.evaluate", { expression: worldCache.bundle, contextId: ctx });
  }
  const r = await cdp.send("Runtime.evaluate", { expression, contextId: ctx, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}

async function runCase(browser, base, bundles, fixture, sc) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript({ content: bundles.bridge });
  await page.addInitScript({ content: bundles.harness });
  const [file, query] = fixture.split("?");
  await page.goto(`${base}/${file}.html${query ? "?" + query : ""}`);
  try {
    await page.waitForFunction(() => window.fixtureReady === true, null, { timeout: 10000 });
  } catch {
    await page.close();
    return { fixture, scenario: sc.id, status: "FIXTURE-BROKEN", error: errors.join(" | ").slice(0, 300) };
  }
  const skip = await page.evaluate(() => window.fixture.skip ?? []);
  if (skip.includes(sc.id)) { await page.close(); return { fixture, scenario: sc.id, status: "N/A" }; }
  await page.evaluate((t) => window.fixture.reset(t), sc.before);
  await page.waitForTimeout(30);
  const modelBefore = await page.evaluate(() => window.fixture.modelText());
  const fieldRange = await page.evaluate(() => window.fixture.fieldRange?.() ?? null);
  const isDocs = fixture.startsWith("gdocs");
  if (sc.triple) await tripleClick(page, sc.triple);
  else if (sc.select) await page.evaluate(([a, b]) => window.__harness.selectText(a, b), sc.select);
  else if (isDocs) await page.evaluate(() => { window.fixture.target().focus(); window.gdocsSelect(0, window.fixture.modelText().length); });
  else if (sc.selectAll) {
    await page.evaluate(() => window.__harness.focusEnd());
    await page.keyboard.press("Control+a");
  }
  else await page.evaluate(() => window.__harness.focusEnd());
  await page.waitForTimeout(60);
  const cdp = await page.context().newCDPSession(page);
  const world = { bundle: bundles.content };
  const row = { fixture, scenario: sc.id };
  try {
    const cap = await isolatedEval(page, cdp, world, "__hone.capture()");
    row.capture = cap;
    if (!cap.ok) { row.status = "NO-ADAPTER"; return row; }
    const res = await isolatedEval(page, cdp, world, `__hone.apply(${JSON.stringify(sc.replacement)})`);
    await page.waitForTimeout(250);
    const model = await page.evaluate(() => window.fixture.modelText());
    const expected = expectedFor(fixture.split("?")[0], sc, modelBefore, fieldRange);
    const landed = norm(model) === norm(expected);
    const changed = model !== modelBefore;
    const r = res.result ?? { committed: false, suggestClipboardPaste: false };
    row.committed = !!r.committed;
    row.clipboard = !r.committed && !!r.suggestClipboardPaste;
    row.landed = landed;
    row.ms = res.ms;
    row.caretOk = res.caret === res.expectedCaret;
    row.strategy = r.strategy;
    if (res.error) row.error = res.error;
    if (!landed) { row.model = model; row.expected = expected; }
    row.status = landed && row.committed ? "PASS"
      : landed && row.clipboard ? "LANDED+CLIPBOARD"
      : landed ? "LANDED-UNREPORTED"
      : changed ? (row.committed ? "WRONG-TEXT(committed)" : "CORRUPT") : row.clipboard ? "CLIPBOARD" : "NOOP";
    if (sc.undo && landed) {
      let presses = 0;
      for (; presses < 3; presses++) {
        if (norm(await page.evaluate(() => window.fixture.modelText())) === norm(modelBefore)) break;
        await page.keyboard.press("Control+z");
        await page.waitForTimeout(120);
      }
      const undone = norm(await page.evaluate(() => window.fixture.modelText())) === norm(modelBefore);
      row.undo = undone ? presses : "FAIL";
    }
  } catch (e) {
    row.status = "ERROR";
    row.error = String(e).slice(0, 300);
  } finally {
    if (errors.length) row.pageErrors = errors.slice(0, 3);
    await page.close();
  }
  return row;
}

await buildFixtures();
const server = await serve(resolve(out, "fixtures"));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const all = {};
try {
  for (const [label, dir] of Object.entries(engines)) {
    const bundles = await buildEngine(label, dir);
    const rows = [];
    for (const fixture of FIXTURES.filter((f) => !only || only.includes(f.split("?")[0]) || only.includes(f))) {
      for (const sc of SCENARIOS.filter((s) => !onlySc || onlySc.includes(s.id))) {
        const row = await runCase(browser, base, bundles, fixture, sc);
        rows.push(row);
        process.stdout.write(`${label.padEnd(8)} ${fixture.padEnd(18)} ${sc.id.padEnd(15)} ${row.status}${row.undo !== undefined ? ` undo=${row.undo}` : ""}${row.status !== "PASS" && row.error ? "  " + row.error.slice(0, 160) : ""}\n`);
        if (args.includes("--diff") && row.expected !== undefined) process.stdout.write(`    got: ${JSON.stringify(row.model)}\n    exp: ${JSON.stringify(row.expected)}\n`);
      }
    }
    all[label] = rows;
  }
} finally {
  await browser.close();
  server.close();
}
const json = opt("--json")[0];
if (json) { mkdirSync(dirname(resolve(json)), { recursive: true }); writeFileSync(resolve(json), JSON.stringify(all, null, 2)); }
for (const [label, rows] of Object.entries(all)) {
  const pass = rows.filter((r) => r.status === "PASS").length;
  console.log(`\n${label}: ${pass}/${rows.length} PASS`);
}
if (args.includes("--strict") && Object.values(all).some((rows) => rows.some((r) => r.status !== "PASS"))) process.exit(1);
