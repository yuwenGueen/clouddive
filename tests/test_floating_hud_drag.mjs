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
  const layout = computeViewportLayout({ vw: 1920, vh: 1080 });
  const topOverlap = computeTopCalloutTop({
    layout,
    hudRect: { left: 580, right: 1340, top: 8, bottom: 54, width: 760, height: 46 },
  });
  assert.ok(topOverlap >= 64, `top-anchored HUD should push callout down, got ${topOverlap}`);

  const draggedToBottom = computeTopCalloutTop({
    layout,
    hudRect: { left: 580, right: 1340, top: 1010, bottom: 1056, width: 760, height: 46 },
  });
  assert.equal(draggedToBottom, 14, "bottom-dragged HUD must not push top callout down");
});

function createDragHarness(anchor = null) {
  const storage = new Map();
  if (anchor) storage.set("clouddive.hud.pos.v1", JSON.stringify(anchor));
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
          type: name,
          target: el,
          button: 0,
          pointerId: 1,
          pointerType: "mouse",
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          ...props,
        };
        el.ownerDocument?.fire(name, evt);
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
  hud.ownerDocument = makeElement({});
  const handle = { parent: hud, closest: () => null };
  const button = { parent: hud, closest: (sel) => (sel.includes("button") ? button : null) };
  const select = { parent: hud, closest: (sel) => (sel.includes("select") ? select : null) };

  function touch(name, timeStamp, clientX = 530, clientY = 20, target = handle) {
    return hud.fire(name, { target, timeStamp, clientX, clientY, pointerType: "touch" });
  }
  function tap(time, x, y, target) {
    touch("pointerdown", time, x, y, target);
    return touch("pointerup", time + 30, x, y, target);
  }

  const startIdx = viewerHtml.indexOf("function attachFloatingDrag(");
  const endIdx = viewerHtml.indexOf("hudDragCtrl = attachFloatingDrag(");
  assert.ok(startIdx > 0 && endIdx > startIdx, "viewer.html must define attachFloatingDrag");

  const ctx = {
    mobileBarOpen: false,
    mobileDock: makeElement({ top: 730 }),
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

  return {
    container, hud, handle, button, select, ctrl, storage, toasts, touch, tap, ctx,
    getCalloutSyncCount: () => calloutSyncCount,
  };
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

test("touch drag follows the finger, clamps to the stage and persists only on release", () => {
  const { touch, hud, ctrl, storage } = createDragHarness();
  touch("pointerdown", 0, 530, 20, hud);
  touch("pointermove", 10, 532, 21, hud);
  assert.equal(ctrl.isDragging(), false);
  const move = touch("pointermove", 20, 550, 70, hud);
  assert.equal(move.defaultPrevented, true);
  assert.equal(hud.capturedPointer, 1);
  assert.equal(hud.style.left, "220px");
  assert.equal(hud.style.top, "58px");
  touch("pointermove", 30, -5, -20, hud);
  assert.equal(hud.style.left, "8px");
  assert.equal(hud.style.top, "8px");
  touch("pointermove", 40, 1500, 1000, hud);
  assert.equal(hud.style.left, "392px");
  assert.equal(hud.style.top, "748px");
  assert.equal(storage.size, 0);
  touch("pointerup", 50, 1500, 1000, hud);
  assert.equal(hud.capturedPointer, null);
  assert.equal(ctrl.isDragging(), false);
  assert.deepEqual(JSON.parse(storage.get("clouddive.hud.pos.v1")), { rx: 1, ry: 1 });
});

test("two nearby touch taps reset once, including at 360 ms, on grip or blank space", () => {
  for (const onGrip of [true, false]) {
    const { hud, handle, tap, ctrl, storage, toasts } = createDragHarness({ rx: 0, ry: 1 });
    ctrl.reflow();
    const target = onGrip ? handle : hud;
    tap(0, 530, 20, target);
    assert.equal(ctrl.hasCustomPosition(), true);
    tap(360, 549, 21, target);
    assert.equal(ctrl.hasCustomPosition(), false);
    assert.equal(hud.style.left, "");
    assert.equal(hud.style.top, "");
    assert.equal(storage.size, 0);
    assert.equal(toasts.length, 1);
    hud.fire("dblclick", { target });
    assert.equal(toasts.length, 1);
    assert.equal(tap(500).defaultPrevented, undefined);
    assert.equal(tap(620).defaultPrevented, undefined);
    assert.equal(hud.fire("click", { target }).defaultPrevented, undefined);
    assert.equal(toasts.length, 1);
  }
});

test("touch reset rejects slow, distant, cancelled and interrupted taps, even with a synthetic dblclick", () => {
  const cases = {
    timeout: ({ tap }) => tap(361),
    distance: ({ tap }) => tap(200, 542, 36), // 12,16 => 20px
    cancel: ({ touch, tap }) => {
      touch("pointerdown", 90);
      touch("pointercancel", 100);
      tap(200);
    },
    drag: ({ touch, tap }) => {
      touch("pointerdown", 90);
      touch("pointermove", 100, 538);
      touch("pointerup", 110, 538);
      tap(200, 538);
    },
    outside: ({ hud, tap }) => {
      hud.ownerDocument.fire("pointerdown");
      tap(200);
    },
    button: ({ button, tap }) => {
      assert.equal(tap(90, 530, 20, button).defaultPrevented, undefined);
      tap(200);
    },
    select: ({ select, tap }) => {
      tap(90, 530, 20, select);
      tap(200, 530, 20, select);
      tap(300);
    },
  };
  for (const [name, act] of Object.entries(cases)) {
    const h = createDragHarness({ rx: 0.5, ry: 0 });
    h.tap(0);
    act(h);
    h.hud.fire("dblclick", { target: h.handle });
    assert.equal(h.ctrl.hasCustomPosition(), true, name);
    assert.equal(h.storage.size, 1, name);
    assert.equal(h.toasts.length, 0, name);
    // A real mouse remains usable on hybrid devices.
    h.hud.fire("pointerdown", { target: h.handle, clientX: 530, clientY: 20 });
    h.hud.fire("pointerup", { target: h.handle });
    h.hud.fire("dblclick", { target: h.handle });
    assert.equal(h.toasts.length, 1, name);
  }
});

test("mobile dock and landscape changes reflow both panels without rewriting their anchors", () => {
  const { hud, ctrl, ctx, storage, container } = createDragHarness({ rx: 1, ry: 1 });
  let voiceReflows = 0;
  const noop = () => {};
  Object.assign(ctx, {
    hudDragCtrl: ctrl,
    voiceStripDragCtrl: { reflow: () => { voiceReflows++; } },
    imeComposer: { style: {} },
    updateHud: noop, positionToast: noop, positionHandoffBar: noop,
    autoCollapseHudIfMobile: noop, applyViewportTransform: noop, requestCrispStill: noop,
  });
  const start = viewerHtml.indexOf("function setLandscapeFill(");
  const end = viewerHtml.indexOf("function notifyStreamActivity(", start);
  runInNewContext(viewerHtml.slice(start, end), ctx);
  ctx.setMobileBarOpen(true);
  assert.equal(hud.style.top, "678px"); // dock top 730 - HUD height 44 - margin 8
  ctx.mobileDock.rect.top = 680;
  ctrl.reflow();
  assert.equal(hud.style.top, "628px");
  ctx.setMobileBarOpen(false);
  assert.equal(hud.style.top, "748px");
  container.rect.height = container.rect.bottom = 400;
  ctx.setLandscapeFill(true);
  assert.equal(hud.style.top, "348px");
  assert.equal(voiceReflows, 3);
  assert.deepEqual(JSON.parse(storage.get("clouddive.hud.pos.v1")), { rx: 1, ry: 1 });
  ctrl.reset({ silent: true });
  ctx.setMobileBarOpen(true);
  assert.equal(hud.style.top, "");
});

test("mobile CSS reserves finger-sized grips and a stable expanded voice strip width", () => {
  assert.match(viewerHtml, /#hud\s*\{[^}]*touch-action:\s*none/);
  assert.match(viewerHtml, /@media \(pointer: coarse\)[^{]*\{\s*\.drag-grip\s*\{[^}]*min-width: 28px;[^}]*min-height: 28px;/);
  assert.match(viewerHtml, /#voiceStrip\.is-dragged:not\(\.collapsed\)\s*\{[^}]*width: min\(370px, calc\(100% - 16px - var\(--cd-sal\) - var\(--cd-sar\)\)\);/);
});

test("drag and restore both clamp using the width after the mobile strip changes style", () => {
  for (const restore of [true, false]) {
    const { container, hud, ctrl, touch } = createDragHarness(restore ? { rx: 1, ry: 0 } : null);
    container.rect = { left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400 };
    hud.getBoundingClientRect = () => ({
      left: 10, top: 50, width: hud.classList.contains("is-dragged") ? 370 : 580, height: 160,
    });
    if (restore) {
      ctrl.reflow();
    } else {
      touch("pointerdown", 0, 20, 60);
      touch("pointermove", 20, 550, 60);
      touch("pointerup", 40, 550, 60);
    }
    assert.equal(hud.style.left, "222px");
  }
});

test("viewer.html exposes drag handles and keeps zero innerHTML", () => {
  assert.ok(viewerHtml.includes('id="hudDragHandle"'));
  assert.ok(viewerHtml.includes('id="voiceDragHandle"'));
  assert.ok(viewerHtml.includes("clouddive.hud.pos.v1"));
  assert.ok(viewerHtml.includes("clouddive.voiceStrip.pos.v1"));
  assert.equal(viewerHtml.includes("innerHTML"), false);
});
