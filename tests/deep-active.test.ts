/**
 * Regression tests for shadow-DOM focus detection (X chat renders its composer
 * inside an open shadow root, where document.activeElement is the shadow host).
 * Run: npm test
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";

class FakeShadowRoot {
  nodeType = 11;
  host = {};
  activeElement: unknown = null;
}
(globalThis as Record<string, unknown>).ShadowRoot = FakeShadowRoot;
(globalThis as Record<string, unknown>).window = { location: { hostname: "x.com" } };

const { isDeepActiveElement } = await import("../src/content/editor-detection.ts");

function fakeElement(root: unknown, ownerActive: unknown) {
  return {
    getRootNode: () => root,
    ownerDocument: { activeElement: ownerActive },
  } as unknown as Element;
}

test("light DOM: compares against document.activeElement", () => {
  const doc = { activeElement: null as unknown };
  const el = { getRootNode: () => doc, ownerDocument: doc } as unknown as Element;
  doc.activeElement = el;
  assert.equal(isDeepActiveElement(el), true);
  doc.activeElement = {};
  assert.equal(isDeepActiveElement(el), false);
});

test("shadow DOM: compares against the shadow root's activeElement", () => {
  const shadow = new FakeShadowRoot();
  const host = {};
  const el = fakeElement(shadow, host);
  shadow.activeElement = el;
  // The document reports the shadow host as active; the field is still focused.
  assert.equal(isDeepActiveElement(el), true);
  shadow.activeElement = null;
  assert.equal(isDeepActiveElement(el), false);
});

test("cross-realm shadow DOM: uses nodeType/host instead of instanceof ShadowRoot", () => {
  const foreignShadow = { nodeType: 11, host: {}, activeElement: null as unknown };
  const el = fakeElement(foreignShadow, foreignShadow.host);
  foreignShadow.activeElement = el;
  assert.equal(foreignShadow instanceof FakeShadowRoot, false);
  assert.equal(isDeepActiveElement(el), true);
  foreignShadow.activeElement = null;
  assert.equal(isDeepActiveElement(el), false);
});
