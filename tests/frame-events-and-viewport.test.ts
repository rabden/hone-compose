import { test } from "node:test";
import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";

const sourceRoot = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith(sourceRoot)) {
      const url = new URL(specifier, context.parentURL);
      if (!/\.[a-z]+$/i.test(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
});

class FakeDOMRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.left = x;
    this.top = y;
    this.width = width;
    this.height = height;
    this.right = x + width;
    this.bottom = y + height;
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  observed: Array<{ target: unknown; opts: unknown }> = [];
  disconnected = false;
  cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
    FakeMutationObserver.instances.push(this);
  }
  observe(target: unknown, opts: unknown) {
    this.disconnected = false;
    this.observed.push({ target, opts });
  }
  disconnect() {
    this.disconnected = true;
  }
}

(globalThis as Record<string, unknown>).DOMRect = FakeDOMRect;
(globalThis as Record<string, unknown>).MutationObserver = FakeMutationObserver;
(globalThis as Record<string, unknown>).window = {
  location: { hostname: "example.com" },
  addEventListener() {},
  removeEventListener() {},
  setInterval: globalThis.setInterval.bind(globalThis),
  clearInterval: globalThis.clearInterval.bind(globalThis),
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
};
(globalThis as Record<string, unknown>).document = {
  documentElement: {
    querySelectorAll: () => [],
  },
  querySelectorAll: () => [],
  activeElement: null,
  body: null,
  hasFocus: () => true,
  defaultView: (globalThis as Record<string, unknown>).window,
};

const { toTopViewport } = await import("../src/content/adapters.ts");
const { observeDeepMutations } = await import("../src/content/frame-events.ts");

test("toTopViewport translates and scales rectangles across single and nested iframes", () => {
  const topWin = (globalThis as Record<string, unknown>).window;

  const makeFrame = (
    ownerWin: unknown,
    fr: { left: number; top: number; width: number; height: number },
    offsetWidth: number,
    offsetHeight: number,
    clientLeft = 0,
    clientTop = 0,
  ) => {
    const childWin: Record<string, unknown> = {};
    const frameEl = {
      tagName: "IFRAME",
      isConnected: true,
      clientLeft,
      clientTop,
      offsetWidth,
      offsetHeight,
      getBoundingClientRect: () => new FakeDOMRect(fr.left, fr.top, fr.width, fr.height),
      ownerDocument: { defaultView: ownerWin },
    };
    childWin.frameElement = frameEl;
    return { childWin, frameEl };
  };

  // Unscaled translation + 1px border
  const unscaled = makeFrame(topWin, { left: 120, top: 60, width: 402, height: 302 }, 402, 302, 1, 1);
  const el1 = { ownerDocument: { defaultView: unscaled.childWin } } as unknown as Element;
  const r1 = toTopViewport(el1, new FakeDOMRect(20, 30, 100, 20) as unknown as DOMRect);
  assert.equal(r1.left, 141);
  assert.equal(r1.top, 91);
  assert.equal(r1.width, 100);
  assert.equal(r1.height, 20);

  // Uniform scale(0.5): frame at left 100, local left 200, width 300 -> left 200, width 150
  const uniform = makeFrame(topWin, { left: 100, top: 40, width: 200, height: 150 }, 400, 300, 0, 0);
  const el2 = { ownerDocument: { defaultView: uniform.childWin } } as unknown as Element;
  const r2 = toTopViewport(el2, new FakeDOMRect(200, 80, 300, 40) as unknown as DOMRect);
  assert.equal(r2.left, 200);
  assert.equal(r2.top, 80);
  assert.equal(r2.width, 150);
  assert.equal(r2.height, 20);

  // Nonuniform scaleX(0.5), scaleY(0.25) with border
  const nonuniform = makeFrame(topWin, { left: 50, top: 20, width: 202, height: 102 }, 404, 408, 2, 4);
  const el3 = { ownerDocument: { defaultView: nonuniform.childWin } } as unknown as Element;
  const r3 = toTopViewport(el3, new FakeDOMRect(10, 20, 80, 40) as unknown as DOMRect);
  assert.equal(r3.left, 50 + (10 + 2) * 0.5);
  assert.equal(r3.top, 20 + (20 + 4) * 0.25);
  assert.equal(r3.width, 40);
  assert.equal(r3.height, 10);

  // Nested frames: inner (scale 0.5) inside outer (scale 0.5)
  const outer = makeFrame(topWin, { left: 100, top: 100, width: 200, height: 200 }, 400, 400, 0, 0);
  const inner = makeFrame(outer.childWin, { left: 40, top: 20, width: 100, height: 100 }, 200, 200, 0, 0);
  const el4 = { ownerDocument: { defaultView: inner.childWin } } as unknown as Element;
  const r4 = toTopViewport(el4, new FakeDOMRect(20, 40, 80, 40) as unknown as DOMRect);
  // After inner: x = 40 + 20*0.5 = 50, w = 40; after outer: x = 100 + 50*0.5 = 125, w = 20
  assert.equal(r4.left, 125);
  assert.equal(r4.top, 120);
  assert.equal(r4.width, 20);
  assert.equal(r4.height, 10);
});

test("observeDeepMutations observes open shadow roots and cancels queued sync on dispose", async () => {
  const shadowChildObserverTargets: unknown[] = [];
  const fakeShadow = {
    nodeType: 11,
    host: { isConnected: true },
    querySelectorAll: () => [],
  };
  const docObj = (globalThis as Record<string, unknown>).document as Record<string, unknown>;
  const origQSA = docObj.querySelectorAll;
  docObj.querySelectorAll = () => [{ tagName: "DIV", shadowRoot: fakeShadow }];

  FakeMutationObserver.instances = [];
  const stop = observeDeepMutations(() => {});
  const afterStart = FakeMutationObserver.instances.filter((o) => !o.disconnected);
  for (const o of afterStart) {
    for (const entry of o.observed) shadowChildObserverTargets.push(entry.target);
  }
  assert.ok(shadowChildObserverTargets.includes(fakeShadow));

  // Trigger a mutation that schedules sync(), then immediately dispose before timer fires.
  const consumerObserversBefore = FakeMutationObserver.instances.slice();
  const lastObs = consumerObserversBefore[consumerObserversBefore.length - 1];
  lastObs.cb();
  stop();

  await new Promise((r) => setTimeout(r, 10));
  const newlyCreatedAfterDispose = FakeMutationObserver.instances.length - consumerObserversBefore.length;
  assert.equal(newlyCreatedAfterDispose, 0);
  docObj.querySelectorAll = origQSA;
});
