import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  clampFloatingPanelPosition,
  computeTopCalloutTop,
  computeViewportLayout,
  projectFloatingPanelAnchor,
} from "../runtime/viewer-math.mjs";

const viewerPath = new URL("../runtime/viewer.html", import.meta.url);
const viewerHtml = readFileSync(viewerPath, "utf8");

test("clampFloatingPanelPosition clamps within container and safe insets", () => {
  const inside = clampFloatingPanelPosition({
    x: 120,
    y: 40,
    containerWidth: 1000,
    containerHeight: 700,
    panelWidth: 320,
    panelHeight: 44,
    margin: 8,
  });
  assert.equal(inside.left, 120);
  assert.equal(inside.top, 40);
  assert.equal(inside.minLeft, 8);
  assert.equal(inside.maxLeft, 672);
  assert.equal(inside.minTop, 8);
  assert.equal(inside.maxTop, 648);
  assert.ok(inside.rx > 0 && inside.rx < 1);
  assert.ok(inside.ry > 0 && inside.ry < 1);

  const overflow = clampFloatingPanelPosition({
    x: 5000,
    y: -50,
    containerWidth: 800,
    containerHeight: 600,
    panelWidth: 300,
    panelHeight: 50,
    safeInsets: { top: 44, right: 12, bottom: 20, left: 10 },
    margin: 8,
  });
  assert.equal(overflow.left, 800 - 300 - 12 - 8);
  assert.equal(overflow.top, 44 + 8);
  assert.equal(overflow.rx, 1);
  assert.equal(overflow.ry, 0);

  // Panel wider than container stays pinned to minLeft without negative coordinates
  const cramped = clampFloatingPanelPosition({
    x: 200,
    y: 200,
    containerWidth: 260,
    containerHeight: 100,
    panelWidth: 320,
    panelHeight: 140,
    margin: 8,
  });
  assert.equal(cramped.left, 8);
  assert.equal(cramped.top, 8);
  assert.equal(cramped.rx, 0);
  assert.equal(cramped.ry, 0);
});

test("projectFloatingPanelAnchor preserves corner/edge anchor across resize and collapse", () => {
  // User drags HUD to bottom-right (rx=1, ry=1)
  const saved = clampFloatingPanelPosition({
    x: 9999,
    y: 9999,
    containerWidth: 1200,
    containerHeight: 800,
    panelWidth: 520,
    panelHeight: 46,
  });
  assert.equal(saved.rx, 1);
  assert.equal(saved.ry, 1);

  // Window shrinks and HUD collapses to narrow pill: stays pinned neatly at bottom-right
  const collapsed = projectFloatingPanelAnchor({
    rx: saved.rx,
    ry: saved.ry,
    containerWidth: 760,
    containerHeight: 620,
    panelWidth: 210,
    panelHeight: 38,
  });
  assert.equal(collapsed.left, 760 - 210 - 8);
  assert.equal(collapsed.top, 620 - 38 - 8);

  // Center-bottom anchor stays centered when HUD expands
  const centered = projectFloatingPanelAnchor({
    rx: 0.5,
    ry: 1,
    containerWidth: 1000,
    containerHeight: 700,
    panelWidth: 400,
    panelHeight: 40,
  });
  assert.equal(centered.left, Math.round(8 + 0.5 * (1000 - 400 - 16)));
  assert.equal(centered.top, 700 - 40 - 8);
});

test("computeTopCalloutTop ignores HUD once dragged down away from the top banner band", () => {
  const layout = computeViewportLayout({ vw: 1280, vh: 800 });
  const topOverlap = computeTopCalloutTop({
    layout,
    hudRect: { left: 260, right: 1020, top: 8, bottom: 54, width: 760, height: 46 },
  });
  assert.ok(topOverlap >= 64, `top-anchored HUD should push callout down, got ${topOverlap}`);

  const draggedToBottom = computeTopCalloutTop({
    layout,
    hudRect: { left: 260, right: 1020, top: 730, bottom: 776, width: 760, height: 46 },
  });
  assert.equal(draggedToBottom, 14, "bottom-dragged HUD must not push top callout down");
});

function createDragHarness() {
  const storage = new Map();
  const toasts = [];
  let calloutSyncCount = 0;

  function makeElement(rect) {
    const listeners = new Map();
    const classes = new Set();
    const el = {
      rect: { ...rect },
      style: { left: "", top: "" },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (name) => classes.has(name),
      },
      getBoundingClientRect: () => ({ ...el.rect }),
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
      },
      fire(name, props = {}) {
        const evt = {
          target: el,
          button: 0,
          pointerId: 1,
          pointerType: "mouse",
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          ...props,
        };
        for (const fn of listeners.get(name) || []) fn(evt);
        return evt;
      },
      contains: (node) => node === el || node?.parent === el,
      closest: () => null,
      setPointerCapture(id) { el.capturedPointer = id; },
      releasePointerCapture() { el.capturedPointer = null; },
    };
    return el;
  }

  const container = makeElement({ left: 320, top: 0, right: 1280, bottom: 800, width: 960, height: 800 });
  const hud = makeElement({ left: 520, top: 8, right: 1080, bottom: 52, width: 560, height: 44 });
  const handle = { parent: hud, closest: () => null };
  const button = { parent: hud, closest: (sel) => (sel.includes("button") ? button : null) };

  const startIdx = viewerHtml.indexOf("function attachFloatingDrag(");
  const endIdx = viewerHtml.indexOf("hudDragCtrl = attachFloatingDrag(");
  assert.ok(startIdx > 0 && endIdx > startIdx, "viewer.html must define attachFloatingDrag");

  const ctx = {
    clampFloatingPanelPosition,
    projectFloatingPanelAnchor,
    readSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
    getViewportSize: () => ({ vw: 1280, vh: 800, offsetLeft: 0, offsetTop: 0 }),
    getComputedStyle: () => ({ display: "flex" }),
    showToast: (msg) => toasts.push(msg),
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    setTimeout: (fn) => { fn(); return 0; },
  };
  runInNewContext(viewerHtml.slice(startIdx, endIdx), ctx);

  const ctrl = ctx.attachFloatingDrag({
    el: hud,
    container,
    handleEl: handle,
    dragRegionEl: hud,
    storageKey: "clouddive.hud.pos.v1",
    label: "控制栏",
    onPositionChange: () => { calloutSyncCount += 1; },
  });

  return { container, hud, handle, button, ctrl, storage, toasts, getCalloutSyncCount: () => calloutSyncCount };
}

test("attachFloatingDrag moves HUD smoothly, ignores button clicks, persists anchor, reflows, and resets on dblclick", () => {
  const { container, hud, handle, button, ctrl, storage, toasts, getCalloutSyncCount } = createDragHarness();

  // Clicking a button inside HUD must not initiate a drag
  hud.fire("pointerdown", { target: button, clientX: 600, clientY: 20 });
  hud.fire("pointermove", { target: button, clientX: 700, clientY: 300 });
  assert.equal(ctrl.isDragging(), false);
  assert.equal(hud.classList.contains("is-dragged"), false);

  // Small jitter (<4px) on grip does not trigger drag
  hud.fire("pointerdown", { target: handle, clientX: 530, clientY: 20 });
  hud.fire("pointermove", { target: handle, clientX: 532, clientY: 21 });
  assert.equal(ctrl.isDragging(), false);

  // Dragging down to bottom-right moves smoothly and clamps inside container
  hud.fire("pointermove", { target: handle, clientX: 1400, clientY: 950 });
  assert.equal(ctrl.isDragging(), true);
  assert.equal(hud.classList.contains("is-dragged"), true);
  assert.equal(hud.classList.contains("is-dragging"), true);
  assert.equal(hud.style.left, `${960 - 560 - 8}px`);
  assert.equal(hud.style.top, `${800 - 44 - 8}px`);
  assert.ok(getCalloutSyncCount() >= 1);

  hud.fire("pointerup", { target: handle, clientX: 1400, clientY: 950 });
  assert.equal(ctrl.isDragging(), false);
  assert.equal(hud.classList.contains("is-dragging"), false);
  assert.equal(ctrl.hasCustomPosition(), true);
  const saved = JSON.parse(storage.get("clouddive.hud.pos.v1"));
  assert.equal(saved.rx, 1);
  assert.equal(saved.ry, 1);

  // Reflow keeps HUD inside a narrower container after collapse/resize
  container.rect = { left: 320, top: 0, right: 1020, bottom: 600, width: 700, height: 600 };
  hud.rect = { left: 0, top: 0, right: 240, bottom: 38, width: 240, height: 38 };
  ctrl.reflow();
  assert.equal(hud.style.left, `${700 - 240 - 8}px`);
  assert.equal(hud.style.top, `${600 - 38 - 8}px`);

  // Double-clicking grip resets cleanly to default CSS position and clears storage
  const dbl = hud.fire("dblclick", { target: handle });
  assert.equal(dbl.defaultPrevented, true);
  assert.equal(hud.classList.contains("is-dragged"), false);
  assert.equal(hud.style.left, "");
  assert.equal(hud.style.top, "");
  assert.equal(storage.has("clouddive.hud.pos.v1"), false);
  assert.ok(toasts.some((msg) => msg.includes("默认位置")));
});

test("viewer.html exposes drag handles and keeps zero innerHTML", () => {
  assert.ok(viewerHtml.includes('id="hudDragHandle"'));
  assert.ok(viewerHtml.includes('id="voiceDragHandle"'));
  assert.ok(viewerHtml.includes("clouddive.hud.pos.v1"));
  assert.ok(viewerHtml.includes("clouddive.voiceStrip.pos.v1"));
  assert.equal(viewerHtml.includes("innerHTML"), false);
});
