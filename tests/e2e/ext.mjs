// Loads the built, unpacked extension (dist/) into Chromium and drives a real live-proofread
// fix end to end on public editor pages: type a typo, hover the underline, click the fix.
// That path ends in the same replacement engine as the AI actions, with no API key needed.
import { chromium } from "playwright";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const ext = process.env.HONE_DIST ?? resolve(here, "../../dist");
const SITES = [
  { name: "prosemirror-basic", url: "https://prosemirror.net/examples/basic/", sel: ".ProseMirror" },
  { name: "lexical-playground", url: "https://playground.lexical.dev/", sel: "div[contenteditable=true]" },
  { name: "codemirror-try", url: "https://codemirror.net/try/", sel: ".cm-content" },
  { name: "quill-home", url: "https://quilljs.com/", sel: ".ql-editor" },
  { name: "ckeditor5-classic", url: "https://ckeditor.com/docs/ckeditor5/latest/examples/builds/classic-editor.html", sel: ".ck-editor__editable" },
];
const ctx = await chromium.launchPersistentContext(mkdtempSync(resolve(tmpdir(), "hone-ext-")), {
  channel: "chromium", headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent("serviceworker", { timeout: 15000 });
console.log("service worker:", sw.url());
for (const site of SITES.filter((s) => !process.argv[2] || process.argv[2].split(",").includes(s.name))) {
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 160)));
  const row = { site: site.name };
  try {
    await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3500);
    row.contentScript = await page.evaluate(() => !!document.getElementById("ai-assistant-root-container")?.shadowRoot);
    const ed = await page.waitForSelector(site.sel, { timeout: 15000 }).catch(() => null);
    if (!ed) { row.status = "EDITOR-NOT-FOUND"; console.log(JSON.stringify(row)); continue; }
    await ed.click({ timeout: 3000 }).catch(() => ed.evaluate((el) => el.focus()));
    await ed.evaluate((el) => { el.focus(); el.ownerDocument.getSelection().selectAllChildren(el); });
    await page.keyboard.press("Delete");
    await page.keyboard.type("This is teh first paragraph of the note.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("A second paragraph stays exactly the same.");
    await page.waitForTimeout(4000);
    // Hover the typo; the card is rendered in the extension's shadow root.
    const box = await ed.evaluate((el) => {
      const w = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const i = n.data.indexOf("teh");
        if (i < 0) continue;
        const r = el.ownerDocument.createRange(); r.setStart(n, i); r.setEnd(n, i + 3);
        const b = r.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      }
      return null;
    });
    await page.mouse.move(box.x, box.y);
    await page.waitForTimeout(150);
    await page.mouse.move(box.x + 1, box.y);
    const card = await page.waitForFunction(() => {
      const root = document.getElementById("ai-assistant-root-container")?.shadowRoot;
      const c = root?.querySelector('[aria-label^="Suggestions for"]');
      return c ? [...c.querySelectorAll("button")].map((b) => b.textContent) : null;
    }, null, { timeout: 8000 }).then((h) => h.jsonValue()).catch(() => null);
    row.card = card;
    if (!card) {
      row.text = (await ed.evaluate((el) => el.innerText)).slice(0, 200);
      row.box = box;
      row.highlights = await page.evaluate(() => [...(CSS.highlights?.keys() ?? [])].map((k) => `${k}:${CSS.highlights.get(k).size}`));
      row.active = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName}.${a.className}`.slice(0, 80) : null; });
      row.elAtPoint = await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e ? `${e.tagName}.${e.className}`.slice(0, 80) : null; }, [box.x, box.y]);
      row.shadowKids = await page.evaluate(() => document.getElementById("ai-assistant-root-container")?.shadowRoot?.innerHTML.length);
    }
    if (!card) { row.status = "NO-CARD"; console.log(JSON.stringify(row)); await page.close(); continue; }
    await page.evaluate(() => {
      const c = document.getElementById("ai-assistant-root-container").shadowRoot.querySelector('[aria-label^="Suggestions for"]');
      const btn = c.querySelector("button");
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      btn.click();
    });
    await page.waitForTimeout(1200);
    const text = await ed.evaluate((el) => el.innerText);
    row.after = text;
    row.status = /This is the first paragraph of the note\.\s*\n+\s*A second paragraph stays exactly the same\./.test(text) ? "PASS" : "FAIL";
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(400);
    row.undo = (await ed.evaluate((el) => el.innerText)).includes("teh") ? 1 : "FAIL";
  } catch (e) {
    row.status = "ERROR"; row.error = String(e).slice(0, 200);
  }
  if (errors.length) row.pageErrors = errors.slice(0, 2);
  console.log(JSON.stringify(row));
  await page.close();
}
await ctx.close();
