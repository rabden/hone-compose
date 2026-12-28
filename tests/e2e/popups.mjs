// Popup e2e: loads the built, unpacked extension and checks that BOTH Hone popups
// (the options menu opened from the trigger dot, and the spell-correction card opened
// by hovering an underline) open, are visible and clickable, and work — including in
// modal <dialog>s (LinkedIn post composer), popovers, and open shadow roots (X chat).
//
// Usage: node popups.mjs            (builds nothing; run `npm run build` first)
//        HONE_DIST=/path/to/dist node popups.mjs
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ext = process.env.HONE_DIST ?? resolve(here, "../../dist");
const fixtures = resolve(here, "popup-fixtures");

const server = await new Promise((ok) => {
  const s = createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\//, "");
    try {
      const body = readFileSync(resolve(fixtures, name));
      res.writeHead(200, { "content-type": extname(name) === ".html" ? "text/html" : "text/plain" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(0, "127.0.0.1", () => ok(s));
});
const base = `http://127.0.0.1:${server.address().port}/`;

const ctx = await chromium.launchPersistentContext(mkdtempSync(resolve(tmpdir(), "hone-popups-")), {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});

const SCENARIOS = [
  { name: "plain-contenteditable", page: "plain.html", kind: "ce" },
  { name: "linkedin-post-composer-dialog", page: "linkedin-composer.html", kind: "ce", open: "#start" },
  { name: "linkedin-composer-prefocused-dialog", page: "linkedin-composer-prefocused.html", kind: "ce" },
  { name: "popover-composer", page: "popover-composer.html", kind: "ce", open: "#open" },
  { name: "xchat-shadow-textarea", page: "xchat-shadow.html", kind: "textarea", shadow: true },
  { name: "xchat-shadow-dialog-textarea", page: "xchat-shadow-dialog.html", kind: "textarea", shadow: true },
];

// Runs in the page. Finds Hone's host even when it was moved into a shadow root.
const HELPERS = `
  const honeHost = () => document.getElementById("ai-assistant-root-container") ??
    window.__sr?.getElementById("ai-assistant-root-container") ?? null;
  const honeRoot = () => honeHost()?.shadowRoot ?? null;
  const field = () => (window.__sr ?? document).getElementById("ed");
  const fieldText = () => { const f = field(); return f.value ?? f.innerText; };
  const deepHit = (x, y) => {
    let e = document.elementFromPoint(x, y);
    for (let i = 0; e && e.shadowRoot && i < 8; i++) {
      const inner = e.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === e) break;
      e = inner;
    }
    return e;
  };
  // Visible = has a box, and the pixel at its centre lands on Hone's own UI.
  const uiState = (el) => {
    if (!el) return { present: false };
    const r = el.getBoundingClientRect();
    const hit = deepHit(r.left + r.width / 2, r.top + r.height / 2);
    const host = honeHost();
    return {
      present: true,
      sized: r.width > 0 && r.height > 0,
      reachable: !!hit && (hit === host || host.contains(hit) || host.shadowRoot.contains(hit)),
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
    };
  };
  const dotEl = () => honeRoot()?.querySelector('button[aria-label^="Open Hone"]') ?? null;
  const menuEl = () => honeRoot()?.querySelector('[role="menu"][aria-label="Hone actions"]') ??
    [...(honeRoot()?.querySelectorAll('[role="menu"]') ?? [])].find((m) => !(m.getAttribute("aria-label") || "").startsWith("Suggestions for")) ?? null;
  const cardEl = () => honeRoot()?.querySelector('[aria-label^="Suggestions for"]') ?? null;
`;
const inPage = (fn, arg) => `(() => { ${HELPERS} const __arg = ${arg === undefined ? "undefined" : JSON.stringify(arg)}; return (${fn.toString()})(__arg); })()`;

async function evaluate(page, fn, arg) {
  return page.evaluate(inPage(fn, arg));
}

async function hoverTypo(page, kind) {
  const box = await evaluate(page, (kind) => {
    if (kind === "textarea") {
      const s = honeRoot()?.querySelector(".hone-squiggle");
      if (!s) return null;
      const r = s.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top - 6 };
    }
    const el = field();
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const i = n.data.indexOf("teh");
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + 3);
      const b = r.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }
    return null;
  }, kind);
  if (!box) return false;
  await page.mouse.move(box.x - 40, box.y + 50);
  await page.mouse.move(box.x, box.y);
  await page.waitForTimeout(200);
  await page.mouse.move(box.x + 1, box.y);
  await page.waitForTimeout(1000);
  return true;
}

async function centerOf(page, which, childButtonText) {
  return evaluate(page, ([which, text]) => {
    const el = which === "dot" ? dotEl() : which === "menu" ? menuEl() : cardEl();
    if (!el) return null;
    let target = el;
    if (text) {
      target = [...el.querySelectorAll("button")].find((b) => b.textContent.trim() === text) ?? null;
      if (!target) return null;
    }
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, [which, childButtonText ?? null]);
}

let failures = 0;
const results = [];
for (const sc of SCENARIOS) {
  const page = await ctx.newPage();
  const checks = {};
  const check = (name, ok, detail) => {
    checks[name] = ok ? "PASS" : `FAIL${detail !== undefined ? " " + JSON.stringify(detail) : ""}`;
    if (!ok) failures++;
  };
  try {
    await page.goto(base + sc.page);
    await page.waitForTimeout(800);
    if (sc.open) {
      await page.click(sc.open);
      await page.waitForTimeout(500);
    }
    if (sc.shadow) await evaluate(page, () => field().focus());
    else await page.locator("#ed").click();
    await page.keyboard.type("This is teh first sentence here.");
    await page.waitForTimeout(2500);

    const dot = await evaluate(page, () => uiState(dotEl()));
    check("dot-visible", dot.present && dot.sized && dot.reachable, dot);

    // Spell-correction card: hover the underline.
    await hoverTypo(page, sc.kind);
    const card = await evaluate(page, () => uiState(cardEl()));
    check("spell-card-opens", card.present && card.sized && card.reachable, card);
    await page.waitForTimeout(600);
    const cardStays = await evaluate(page, () => uiState(cardEl()));
    check("spell-card-stays-open", cardStays.present && cardStays.reachable, cardStays);
    const fix = await centerOf(page, "card", "the");
    if (fix) {
      await page.mouse.move(fix.x, fix.y);
      await page.mouse.down();
      await page.mouse.up();
      await page.waitForTimeout(1200);
    }
    const fixed = await evaluate(page, () => fieldText());
    check("spell-card-applies-fix", /This is the first sentence here\./.test(fixed), fixed);

    // Options menu: click the trigger dot.
    if (!sc.shadow) await page.locator("#ed").click();
    else await evaluate(page, () => field().focus());
    await page.waitForTimeout(300);
    const dotPos = await centerOf(page, "dot");
    if (dotPos) {
      await page.mouse.click(dotPos.x, dotPos.y);
      await page.waitForTimeout(700);
    }
    const menu = await evaluate(page, () => uiState(menuEl()));
    check("options-menu-opens", menu.present && menu.sized && menu.reachable, menu);
    await page.waitForTimeout(800);
    const menuStays = await evaluate(page, () => uiState(menuEl()));
    check("options-menu-stays-open", menuStays.present && menuStays.reachable, menuStays);
    const dialogStillOpen = await evaluate(page, () => {
      const d = document.querySelector("dialog") ?? window.__sr?.querySelector("dialog");
      return d ? d.open : true;
    });
    check("host-dialog-still-open", dialogStillOpen);

    // Keyboard navigation inside the menu still works (menu owns the keys).
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const closed = await evaluate(page, () => !menuEl());
    check("options-menu-closes-on-escape", closed);

    // Shortcut also opens the menu.
    if (!sc.shadow) await page.locator("#ed").click();
    await page.keyboard.press("Alt+Shift+D");
    await page.waitForTimeout(700);
    const shortcutMenu = await evaluate(page, () => uiState(menuEl()));
    check("options-menu-opens-via-shortcut", shortcutMenu.present && shortcutMenu.reachable, shortcutMenu);
  } catch (e) {
    check("error", false, String(e).slice(0, 200));
  }
  results.push({ scenario: sc.name, ...checks });
  console.log(JSON.stringify({ scenario: sc.name, ...checks }));
  await page.close();
}

// LinkedIn composer closed and reopened: the host must follow the modal both ways.
{
  const page = await ctx.newPage();
  const checks = {};
  const check = (name, ok, detail) => {
    checks[name] = ok ? "PASS" : `FAIL${detail !== undefined ? " " + JSON.stringify(detail) : ""}`;
    if (!ok) failures++;
  };
  try {
    await page.goto(base + "linkedin-composer.html");
    await page.waitForTimeout(800);
    for (let round = 1; round <= 2; round++) {
      await page.click("#start");
      await page.waitForTimeout(500);
      await page.locator("#ed").click();
      await page.keyboard.type("Round teh text");
      await page.waitForTimeout(2200);
      const dotPos = await centerOf(page, "dot");
      if (dotPos) await page.mouse.click(dotPos.x, dotPos.y);
      await page.waitForTimeout(700);
      const menu = await evaluate(page, () => uiState(menuEl()));
      check(`reopen-${round}-options-menu`, menu.present && menu.reachable, menu);
      await page.keyboard.press("Escape");
      await page.click("#close");
      await page.waitForTimeout(400);
      const hostBack = await evaluate(page, () => honeHost()?.parentNode === document.documentElement);
      check(`close-${round}-host-back-on-html`, hostBack);
    }
    // After the modal is gone, a plain field still works.
    await page.evaluate(() => {
      const d = document.createElement("textarea");
      d.id = "plain";
      document.body.appendChild(d);
    });
    await page.click("#plain");
    await page.waitForTimeout(400);
    const dot = await evaluate(page, () => uiState(dotEl()));
    check("after-modal-plain-field-dot", dot.present && dot.reachable, dot);
  } catch (e) {
    check("error", false, String(e).slice(0, 200));
  }
  results.push({ scenario: "linkedin-composer-close-reopen", ...checks });
  console.log(JSON.stringify({ scenario: "linkedin-composer-close-reopen", ...checks }));
  await page.close();
}

// X chat dialogs live in a shadow root. "toggle"/"close" events there are not
// composed and shadow mutations are invisible to a document observer, so check
// that closing or removing such a dialog still moves Hone's host back to <html>.
for (const mode of ["close", "remove"]) {
  const page = await ctx.newPage();
  const checks = {};
  const check = (name, ok, detail) => {
    checks[name] = ok ? "PASS" : `FAIL ${JSON.stringify(detail)}`;
    if (!ok) failures++;
  };
  const hostParent = () => evaluate(page, () => {
    const host = honeHost();
    if (!host) return "missing";
    if (!host.isConnected) return "detached";
    return host.parentNode === document.documentElement ? "html" : "other";
  });
  try {
    await page.goto(base + "xchat-shadow-dialog.html");
    await page.waitForTimeout(800);
    await evaluate(page, () => field().focus());
    await page.keyboard.type("hello teh world");
    await page.waitForTimeout(1500);
    const inDialog = await evaluate(page, () => honeHost()?.parentNode === window.__sr.getElementById("d"));
    check("host-inside-shadow-dialog", inDialog, inDialog);
    await evaluate(page, (mode) => {
      const d = window.__sr.getElementById("d");
      if (mode === "close") d.close();
      else d.remove();
    }, mode);
    await page.waitForTimeout(600);
    const after = await hostParent();
    check(`host-back-on-html-after-${mode}`, after === "html", after);
  } catch (e) {
    check("error", false, String(e).slice(0, 200));
  }
  results.push({ scenario: `xchat-shadow-dialog-${mode}`, ...checks });
  console.log(JSON.stringify({ scenario: `xchat-shadow-dialog-${mode}`, ...checks }));
  await page.close();
}

// LinkedIn chat / messaging composer. LinkedIn renders messaging (the bottom-right
// chat bubbles and the /messaging page) inside a same-origin
// iframe[data-testid="interop-iframe"], sometimes nested in the #interop-outlet
// shadow root; other sessions mount the bubble in that shadow root directly.
// Events inside a child frame never reach the top document, so Hone listens to
// same-origin frame documents itself and keeps its single overlay in the top frame.
{
  const chatField = async (page) => {
    for (const f of page.frames()) {
      const has = await f.evaluate(() => !!(document.getElementById("ed") || window.__sr?.getElementById("ed"))).catch(() => false);
      if (has) return f;
    }
    return null;
  };
  const chatText = (frame) => frame.evaluate(() => (document.getElementById("ed") || window.__sr.getElementById("ed")).innerText);
  const focusChat = (frame) => frame.evaluate(() => (document.getElementById("ed") || window.__sr.getElementById("ed")).focus());
  const hoverChatTypo = async (page, frame) => {
    const box = await frame.evaluate(() => {
      const el = document.getElementById("ed") || window.__sr.getElementById("ed");
      const w = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const i = n.data.indexOf("teh");
        if (i < 0) continue;
        const r = el.ownerDocument.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + 3);
        const b = r.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      }
      return null;
    });
    if (!box) return false;
    const fe = frame === page.mainFrame() ? null : await frame.frameElement();
    const fo = fe ? await fe.boundingBox() : { x: 0, y: 0 };
    await page.mouse.move(fo.x + box.x - 40, fo.y + box.y + 50);
    await page.mouse.move(fo.x + box.x, fo.y + box.y);
    await page.waitForTimeout(200);
    await page.mouse.move(fo.x + box.x + 1, fo.y + box.y);
    await page.waitForTimeout(1000);
    return true;
  };
  // Dot sits inside the field's bottom-right corner, in top-viewport coordinates.
  const dotPlacement = async (page, frame) => {
    const field = await frame.evaluate(() => {
      const r = (document.getElementById("ed") || window.__sr.getElementById("ed")).getBoundingClientRect();
      return { right: r.right, bottom: r.bottom, left: r.left, top: r.top };
    });
    const fe = frame === page.mainFrame() ? null : await frame.frameElement();
    const fo = fe ? await fe.boundingBox() : { x: 0, y: 0 };
    const dot = await evaluate(page, () => {
      const d = dotEl();
      if (!d) return null;
      const r = d.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
    if (!dot) return { ok: false, dot };
    const right = fo.x + field.right;
    const bottom = fo.y + field.bottom;
    const ok = dot.right <= right + 2 && dot.right >= right - 32 && dot.bottom <= bottom + 2 && dot.bottom >= bottom - 32;
    return { ok, dot, fieldRight: right, fieldBottom: bottom };
  };
  const hostCount = async (page) => {
    let n = 0;
    for (const f of page.frames()) {
      n += await f.evaluate(() => {
        let c = document.querySelectorAll("#ai-assistant-root-container").length;
        for (const el of document.querySelectorAll("*")) if (el.shadowRoot && el.id !== "ai-assistant-root-container") c += el.shadowRoot.querySelectorAll("#ai-assistant-root-container").length;
        return c;
      }).catch(() => 0);
    }
    return n;
  };

  const CHAT = [
    { name: "linkedin-chat-iframe", page: "linkedin-chat-iframe.html" },
    { name: "linkedin-chat-shadow", page: "linkedin-chat-shadow.html" },
    { name: "linkedin-chat-shadow-iframe", page: "linkedin-chat-shadow-iframe.html" },
    { name: "linkedin-chat-late-offset-iframe", page: "linkedin-chat-late-iframe.html", open: "#open" },
    { name: "shadow-contenteditable", page: "shadow-contenteditable.html" },
  ];
  for (const sc of CHAT) {
    const page = await ctx.newPage();
    const checks = {};
    const check = (name, ok, detail) => {
      checks[name] = ok ? "PASS" : `FAIL${detail !== undefined ? " " + JSON.stringify(detail) : ""}`;
      if (!ok) failures++;
    };
    try {
      await page.goto(base + sc.page);
      await page.waitForTimeout(800);
      if (sc.open) {
        await page.click(sc.open);
        await page.waitForTimeout(1200);
      }
      const frame = await chatField(page);
      if (!frame) throw new Error("chat composer not found");
      await focusChat(frame);
      await page.keyboard.type("This is teh first sentence here.");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("A second paragraph stays the same.");
      await page.waitForTimeout(2500);

      const dot = await evaluate(page, () => uiState(dotEl()));
      check("dot-visible", dot.present && dot.sized && dot.reachable, dot);
      const placed = await dotPlacement(page, frame);
      check("dot-positioned-in-field", placed.ok, placed);
      const hosts = await hostCount(page);
      check("single-overlay", hosts === 1, hosts);

      await hoverChatTypo(page, frame);
      const card = await evaluate(page, () => uiState(cardEl()));
      check("spell-card-opens", card.present && card.sized && card.reachable, card);
      await page.waitForTimeout(600);
      const cardStays = await evaluate(page, () => uiState(cardEl()));
      check("spell-card-stays-open", cardStays.present && cardStays.reachable, cardStays);
      const beforeFix = await chatText(frame);
      const fix = await centerOf(page, "card", "the");
      if (fix) {
        await page.mouse.move(fix.x, fix.y);
        await page.mouse.down();
        await page.mouse.up();
        await page.waitForTimeout(1200);
      }
      const fixed = await chatText(frame);
      const expectedFixed = beforeFix.replace("teh", "the");
      check(
        "spell-card-applies-fix",
        beforeFix.includes("teh") && fixed === expectedFixed && /This is the first sentence here\./.test(fixed) && /A second paragraph stays the same\./.test(fixed),
        { beforeFix, fixed },
      );

      await focusChat(frame);
      await page.waitForTimeout(300);
      const dotPos = await centerOf(page, "dot");
      if (dotPos) {
        await page.mouse.click(dotPos.x, dotPos.y);
        await page.waitForTimeout(700);
      }
      const menu = await evaluate(page, () => uiState(menuEl()));
      check("options-menu-opens", menu.present && menu.sized && menu.reachable, menu);
      await page.waitForTimeout(800);
      const menuStays = await evaluate(page, () => uiState(menuEl()));
      check("options-menu-stays-open", menuStays.present && menuStays.reachable, menuStays);

      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      check("options-menu-closes-on-escape", await evaluate(page, () => !menuEl()));

      await focusChat(frame);
      await page.keyboard.press("Alt+Shift+D");
      await page.waitForTimeout(700);
      const shortcutMenu = await evaluate(page, () => uiState(menuEl()));
      check("options-menu-opens-via-shortcut", shortcutMenu.present && shortcutMenu.reachable, shortcutMenu);
    } catch (e) {
      check("error", false, String(e).slice(0, 200));
    }
    results.push({ scenario: sc.name, ...checks });
    console.log(JSON.stringify({ scenario: sc.name, ...checks }));
    await page.close();
  }
}

await ctx.close();
server.close();
const total = results.flatMap((r) => Object.values(r).slice(1)).length;
console.log(`popups: ${total - failures}/${total} PASS`);
process.exit(failures ? 1 : 0);
