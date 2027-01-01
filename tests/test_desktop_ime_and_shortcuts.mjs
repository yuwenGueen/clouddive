import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createControlHub } from "../runtime/control-hub.mjs";
import { copyTextWithHttpFallback } from "../runtime/viewer-drawer.mjs";
import {
  createDesktopImeBridge,
  mapTouchDragToDesktopScroll,
  resolveDesktopPaste,
  resolveDesktopShortcut,
} from "../runtime/viewer-math.mjs";
import { createX11InputBridge, normalizeKeyChord } from "../runtime/x11-input.mjs";

const viewer = readFileSync(new URL("../runtime/viewer.html", import.meta.url), "utf8");
const hotkey = (keys) => ({ action: "hotkey", keys });
const type = (text) => ({ action: "type", text });

test("shortcut allowlist, local selections, browser and system shortcuts", () => {
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    for (const letter of "acvxzyfl") {
      const expected = letter === "v" ? { action: "paste" } : hotkey("ctrl+" + letter);
      if (letter === "c") expected.copySyncHint = true;
      for (const key of [letter, letter.toUpperCase()]) {
        assert.deepEqual(resolveDesktopShortcut({ ...modifier, key }), expected);
        const code = "Key" + letter.toUpperCase();
        assert.deepEqual(resolveDesktopShortcut({ ...modifier, code, key: "中" }), expected);
      }
    }
    const copy = { ...modifier, code: "KeyC" };
    assert.equal(resolveDesktopShortcut(copy, { hasLocalSelection: true }), null);
    assert.deepEqual(resolveDesktopShortcut({ ...modifier, code: "KeyZ", shiftKey: true }), hotkey("ctrl+shift+z"));
    for (const code of ["KeyC", "KeyJ", "KeyI", "KeyR", "KeyV"]) {
      assert.equal(resolveDesktopShortcut({ ...modifier, shiftKey: true, code }), null);
    }
    for (const code of ["KeyR", "KeyT", "KeyW", "KeyQ", "KeyN", "F12", "Tab"]) {
      assert.equal(resolveDesktopShortcut({ ...modifier, code }), null);
    }
    assert.equal(resolveDesktopShortcut({ ...modifier, altKey: true, code: "KeyI" }), null);
    assert.equal(resolveDesktopShortcut({ ...copy, isComposing: true }), null);
  }
  assert.deepEqual(resolveDesktopShortcut({ key: "Insert", shiftKey: true }), { action: "paste" });
  assert.equal(resolveDesktopShortcut({ code: "KeyR", altKey: true, shiftKey: true }), null);
  for (const space of [{ code: "Space" }, { key: " " }]) {
    assert.deepEqual(resolveDesktopShortcut({ ctrlKey: true, ...space }), hotkey("ctrl+space"));
    for (const extra of [{ ctrlKey: false }, { shiftKey: true }, { altKey: true }, { metaKey: true }]) {
      assert.equal(resolveDesktopShortcut({ ...space, ctrlKey: true, ...extra }), null);
    }
    assert.equal(resolveDesktopShortcut({ ...space, metaKey: true }), null);
  }
});

test("IME cancellation, stale preedit, repeat commits and an independent identical input", () => {
  const ime = createDesktopImeBridge();
  ime.onCompositionStart();
  assert.equal(ime.onInput({ isComposing: false }, "ni"), "");
  assert.equal(ime.onCompositionEnd({ data: "" }, "ni"), "");
  for (const timeStamp of [100, 101]) {
    ime.onCompositionStart();
    assert.equal(ime.onCompositionEnd({ data: "你", timeStamp }, "ni"), "你");
    assert.equal(ime.onInput({ timeStamp: timeStamp + 1 }, "你"), "");
  }
  ime.onCompositionStart();
  assert.equal(ime.onCompositionEnd({ timeStamp: 105 }, "a"), "a");
  ime.onKeyDown();
  assert.equal(ime.onInput({ timeStamp: 110 }, "a"), "a");
  ime.onCompositionStart();
  assert.equal(ime.onCompositionEnd({ timeStamp: 120 }, "a"), "a");
  assert.equal(ime.onInput({ timeStamp: 320 }, "a"), "a");
  ime.onCompositionStart();
  ime.reset();
  assert.equal(ime.onCompositionEnd({ data: "aborted" }, ""), "");
});

// Run the actual inline listeners with a tiny DOM, controllable clock and timers.
// No display server, cloud instance or access to the system clipboard is needed.
function viewerHarness({
  useRealSubmit = false,
  control = true,
  directTakeover = true,
  zoom = 1,
} = {}) {
  let clockNow = 1000;
  const sent = [], enqueued = [], composing = [], controls = [], timers = new Set();
  const docListeners = new Map();
  const document = {
    activeElement: null,
    hidden: false,
    querySelector: () => null,
    addEventListener(name, handler) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(handler);
    },
    fire(name, props = {}) {
      const evt = { target: document, ...props };
      for (const fn of docListeners.get(name) || []) fn(evt);
      return evt;
    },
  };
  function element() {
    const listeners = new Map();
    return {
      style: {},
      innerHeight: 600,
      setPointerCapture() {},
      addEventListener(name, handler) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(handler);
      },
      fire(name, props = {}) {
        const evt = { target: this, preventDefault() { this.defaultPrevented = true; }, ...props };
        for (const fn of listeners.get(name) || []) fn(evt);
        return evt;
      },
      focus(options) {
        assert.equal(options.preventScroll, true);
        document.activeElement = this;
      },
      blur() {
        document.activeElement = null;
        this.fire("blur");
      },
    };
  }
  const window = element(), mobileInput = element(), touch = element();
  let nextTimerId = 1;
  const timerMap = new Map();
  const ctx = {
    window, document, mobileInput, touch,
    performance: { now: () => clockNow },
    createDesktopImeBridge, resolveDesktopShortcut, resolveDesktopPaste,
    mapTouchDragToDesktopScroll,
    lifecyclePhase: "running",
    control,
    directTakeover,
    takeoverInFlight: null,
    zoom,
    panX: 0,
    panY: 0,
    viewportWidth: 800,
    viewportOverride: null,
    landscapeFill: false,
    currentLayout: { width: 800, height: 600 },
    lastEscAt: -Infinity,
    chatCtrl: null,
    imeComposer: element(),
    hudDragCtrl: null,
    voiceStripDragCtrl: null,
    toolDrawerCtrl: {
      isOpen: () => Boolean(ctx.drawerOpen),
      setOpen(v) { ctx.drawerOpen = Boolean(v); },
      isPreviewOpen: () => Boolean(ctx.previewOpen),
      closePreviewModal() { ctx.previewOpen = false; },
      containsTarget: (node) => Boolean(node?.drawer),
      showCopySyncHint() { ctx.hint = true; },
      syncDockLayout() {},
    },
    getViewportSize: () => ({ vw: 800, vh: 600, offsetLeft: 0, offsetTop: 0 }),
    getStageMetrics: () => ({ left: 0, top: 0, width: 800, height: 600, vw: 800, vh: 600 }),
    readSafeAreaInsets: () => ({ left: 0, top: 0, right: 0, bottom: 0 }),
    mapClientToDesktop: (x, y) => (x >= 0 && x <= 800 && y >= 0 && y <= 600 ? { x: Math.round(x), y: Math.round(y) } : null),
    mapWheelToDesktopScroll: (dx, dy) => ({ dx, dy }),
    fitCanvas() {},
    updateHud() {},
    applyViewportTransform() {},
    requestCrispStill() {},
    report() {},
    notifyStreamActivity() {},
    isAutoTakeoverBlocked: () => false,
    inputTransport: {
      setComposing: (value) => composing.push(value),
      enqueue: (action) => enqueued.push({ ...action }),
    },
    setBrowserControl: (value, opts) => {
      controls.push(value);
      return ctx._onSetBrowserControl ? ctx._onSetBrowserControl(value, opts) : Promise.resolve(true);
    },
    setTimeout(fn, ms = 0) {
      const id = nextTimerId++;
      const entry = { id, fn, ms };
      timers.add(fn);
      timerMap.set(id, entry);
      return id;
    },
    clearTimeout(id) {
      const entry = timerMap.get(id);
      if (entry) {
        timers.delete(entry.fn);
        timerMap.delete(id);
      } else {
        timers.delete(id);
      }
    },
  };
  if (!useRealSubmit) {
    ctx.pendingTakeoverInputs = [];
    ctx.submitDesktopInput = (msg) => sent.push({ ...msg });
  }
  const parts = [];
  if (useRealSubmit) {
    parts.push(viewer.slice(
      viewer.indexOf("let pendingTakeoverInputs = [];"),
      viewer.indexOf("async function setBrowserControl("),
    ));
    parts.push(viewer.slice(
      viewer.indexOf("function submitDesktopInput("),
      viewer.indexOf("// Viewport resize & pointer gesture controller"),
    ));
  }
  parts.push(viewer.slice(
    viewer.indexOf("const DESKTOP_MOVE_THROTTLE_MS = 32;"),
    viewer.indexOf("// Inline Chinese IME"),
  ));
  runInNewContext(parts.join("\n"), ctx);

  function flushTimers() {
    const entries = [...timerMap.values()];
    timerMap.clear();
    timers.clear();
    for (const entry of entries) entry.fn();
  }
  function advanceTime(ms) {
    clockNow += ms;
  }
  function click(pointerType = "mouse") {
    touch.fire("pointerdown", { pointerId: 1, pointerType, button: 0, clientX: 799, clientY: 599 });
    touch.fire("pointerup", { pointerId: 1, pointerType, button: 0, clientX: 799, clientY: 599 });
    if (pointerType === "touch") {
      assert.equal(sent.pop().action, "click");
    } else {
      assert.equal(sent.pop().action, "mouse_up");
      assert.equal(sent.pop().action, "mouse_down");
    }
  }
  const key = (key, props) => window.fire("keydown", { key, target: document.activeElement, ...props });
  const input = (value, props) => {
    mobileInput.value = value;
    mobileInput.fire("input", props);
  };
  return {
    ctx, window, touch, mobileInput, document,
    sent, enqueued, composing, controls, timers,
    click, key, input, flushTimers, advanceTime,
  };
}

test("Chrome and Safari event orders commit once and keep candidate keys local", () => {
  const { click, mobileInput, input, key, sent, composing } = viewerHarness();
  click();
  for (const before of [true, false]) {
    mobileInput.fire("compositionstart");
    mobileInput.fire("compositionupdate", { data: "nihao" });
    input("nihao", { isComposing: true });
    for (const k of ["Enter", "Escape", "Backspace", "ArrowDown", " "]) assert.ok(!key(k).defaultPrevented);
    if (before) input("你好", { isComposing: false });
    assert.deepEqual(sent, []);
    mobileInput.fire("compositionend", { data: "你好", timeStamp: 100 });
    if (!before) input("你好", { isComposing: false, timeStamp: 101 });
    assert.deepEqual(sent.splice(0), [type("你好")]);
    assert.equal(mobileInput.value, "");
    assert.ok(!key("Enter", { keyCode: 229 }).defaultPrevented);
  }
  assert.deepEqual(composing, [true, false, true, false]);
});

test("printable input has a single path, special keys and takeover shortcuts still work", () => {
  const { click, key, input, sent, ctx, controls } = viewerHarness();
  click();
  for (const char of "aA7 !，") {
    assert.ok(!key(char).defaultPrevented);
    input(char);
    assert.deepEqual(sent.splice(0), [type(char)]);
  }
  for (const [name, mapped] of Object.entries({
    Enter: "Return", Backspace: "BackSpace", ArrowUp: "Up", ArrowDown: "Down",
    ArrowRight: "Right", ArrowLeft: "Left", PageUp: "Page_Up", PageDown: "Page_Down",
    Home: "Home", End: "End", Tab: "Tab", Escape: "Escape", Delete: "Delete", F5: "F5",
  })) {
    assert.ok(key(name).defaultPrevented);
    assert.deepEqual(sent.splice(0), [{ action: "key", key: mapped }]);
  }
  key(" ", { ctrlKey: true });
  key("c", { metaKey: true });
  key("Tab", { shiftKey: true });
  assert.deepEqual(sent.splice(0), [hotkey("ctrl+space"), hotkey("ctrl+c"), hotkey("shift+Tab")]);
  assert.ok(ctx.hint);
  for (const k of ["i", "r", "w", "q", "t", "n"]) assert.ok(!key(k, { metaKey: true }).defaultPrevented);
  assert.ok(!key("F12").defaultPrevented);
  assert.ok(!key("F5", { shiftKey: true }).defaultPrevented);
  key("R", { altKey: true, shiftKey: true, code: "KeyR" });
  ctx.control = false;
  ctx.directTakeover = false;
  ctx.lastEscAt = -Infinity;
  key("Escape");
  key("Escape");
  assert.deepEqual(controls, [false, true]);
  assert.deepEqual(sent, []);
});

test("paste consumes plain text once, empty and keyboard-only paste use cloud clipboard", () => {
  const { click, mobileInput, window, sent, key, timers } = viewerHarness();
  click();
  for (const text of ["中文\nsecond line", " ", ""]) {
    assert.ok(!key("v", { metaKey: true }).defaultPrevented);
    assert.equal(timers.size, 1);
    const evt = mobileInput.fire("paste", { clipboardData: { getData(format) {
      assert.equal(format, "text/plain");
      return text;
    } } });
    assert.ok(evt.defaultPrevented);
    window.fire("paste", evt);
    assert.equal(timers.size, 0);
    assert.deepEqual(sent.splice(0), [text ? type(text) : hotkey("ctrl+v")]);
  }
  key("Insert", { shiftKey: true });
  for (const fn of timers) fn();
  assert.deepEqual(sent.splice(0), [hotkey("ctrl+v")]);
  mobileInput.blur();
  window.fire("paste", { clipboardData: { getData: () => "直接粘贴" } });
  assert.deepEqual(sent, [type("直接粘贴")]);
});

test("touch and local controls keep focus, keystrokes and clipboard private", () => {
  const { click, mobileInput, document, key, window, ctx, timers, sent, controls } = viewerHarness();
  click("touch");
  assert.equal(document.activeElement, null);
  click();
  assert.equal(document.activeElement, mobileInput);
  assert.equal(mobileInput.style.top, "576px");
  key("v", { ctrlKey: true });
  window.fire("pointerdown", { target: { drawer: true } });
  assert.equal(document.activeElement, null);
  assert.equal(timers.size, 0);
  for (const target of [{ drawer: true }, { matches: () => true }, { isContentEditable: true }]) {
    document.activeElement = target;
    ctx.focusDesktopInput();
    assert.equal(document.activeElement, target);
    for (const k of ["Enter", "Escape", "Backspace", "a", "v"]) {
      assert.ok(!key(k).defaultPrevented);
      assert.ok(!key(k, { ctrlKey: true }).defaultPrevented);
    }
    assert.ok(!window.fire("paste", { target }).defaultPrevented);
    key("R", { altKey: true, shiftKey: true, code: "KeyR" });
  }
  document.activeElement = null;
  ctx.imeComposer.style.display = "flex";
  ctx.focusDesktopInput();
  assert.equal(document.activeElement, null);
  ctx.imeComposer.style.display = "none";
  ctx.drawerOpen = true;
  document.activeElement = { drawer: true };
  assert.ok(key("Escape").defaultPrevented);
  assert.equal(ctx.drawerOpen, false);
  ctx.previewOpen = true;
  assert.ok(key("Escape").defaultPrevented);
  assert.equal(ctx.previewOpen, false);
  document.activeElement = null;
  ctx.control = false;
  assert.ok(!window.fire("paste").defaultPrevented);
  assert.equal(timers.size, 0);
  assert.deepEqual(sent, []);
  assert.deepEqual(controls, []);
});

test("X11 normalizes shortcuts and serializes UTF-8 clipboard writes through the settle period", async () => {
  for (const suffix of ["space", "shift+z", ..."acvxzyfl"]) {
    assert.equal(normalizeKeyChord("ctrl+" + suffix), "ctrl+" + suffix);
  }
  const events = [];
  const bridge = createX11InputBridge({
    clipboardRunner(text) { events.push({ name: text, at: performance.now() }); },
    execRunner(_bin, args) {
      if (args[0] === "getactivewindow") return events.length === 1 ? "chrome" : "xfce4-terminal";
      events.push({ name: args.join(" "), at: performance.now() });
      return "";
    },
  });
  await Promise.all(["中文", "输入"].map((text) => bridge.performAction(type(text))));
  assert.deepEqual(events.map((evt) => evt.name), [
    "中文", "key --clearmodifiers ctrl+v", "输入", "key --clearmodifiers ctrl+shift+v",
  ]);
  assert.ok(events[2].at - events[1].at >= 55, "next clipboard write must wait for the first paste");
  assert.ok(performance.now() - events[3].at >= 55, "terminal paste must settle too");
});

test("settle option clamps and applies only to clipboard-backed input", async (t) => {
  const waits = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { waits.push(ms); fn(); });
  for (const clipboardPasteSettleMs of [0, -1, 14, 800, NaN]) {
    const bridge = createX11InputBridge({
      clipboardPasteSettleMs, clipboardRunner() {}, execRunner() { return ""; },
    });
    await bridge.performAction(type("abc"));
    await bridge.performAction(type("中文"));
  }
  assert.deepEqual(waits, [14, 500, 60]);
});

test("Viewer keeps native focus, desktop/mobile separation and safe DOM updates", () => {
  assert.ok(!viewer.includes("inner" + "HTML"));
  assert.match(viewer, /mobileInput\.focus\(\{ preventScroll: true \}\)/);
  assert.match(viewer, /const isTouch = evt\.pointerType === "touch"/);
  assert.match(viewer, /if \(!control && !touchClick\) focusDesktopInput\(\)/);
  assert.match(viewer, /if \(!wantUser\) \{\s*releaseActiveDesktopPointer\(\{ sendUp: true \}\);\s*discardPendingTakeoverInputs\(\);\s*releaseDesktopInput\(\);/);
  assert.match(viewer, /if \(!control\) \{\s*discardPendingTakeoverInputs\(\);\s*releaseActiveDesktopPointer\(\{ sendUp: false \}\);\s*releaseDesktopInput\(\);/);
  assert.match(viewer, /mobileBarOpen && \(control \|\| directTakeover\)/);
  assert.match(viewer, /mobileInput\.addEventListener\("blur"/);
});

function buildMaskedWsTextFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function createFakeWsSocket() {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.written = [];
  sock.setNoDelay = () => {};
  sock.write = (buf) => {
    sock.written.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
    return true;
  };
  sock.destroy = () => {
    if (sock.destroyed) return;
    sock.destroyed = true;
    sock.emit("close");
  };
  return sock;
}

test("X11 supports atomic mouse_down/mouse_up and releases held buttons on WS disconnect or agent return", async () => {
  const calls = [];
  const controlHub = createControlHub({ autoReturnMs: 0 });
  controlHub.setOwner("user");
  const bridge = createX11InputBridge({
    controlHub,
    execRunner(_bin, args) {
      calls.push(args.join(" "));
      return "";
    },
  });

  // Direct mouse_down / mouse_up for left, middle, right (with and without coords)
  await bridge.performAction({ action: "mouse_down", x: 120, y: 80, button: "left" });
  await bridge.performAction({ action: "mouse_up", x: 300, y: 80, button: "left" });
  await bridge.performAction({ action: "mouse_down", x: 10, y: 20, button: "middle" });
  await bridge.performAction({ action: "mouse_up", button: "middle" });
  await bridge.performAction({ action: "mouse_down", button: "right" });
  await bridge.performAction({ action: "mouse_up", x: 50, y: 60, button: "right" });

  assert.deepEqual(calls.splice(0), [
    "mousemove 120 80 mousedown 1",
    "mousemove 300 80 mouseup 1",
    "mousemove 10 20 mousedown 2",
    "mouseup 2",
    "mousedown 3",
    "mousemove 50 60 mouseup 3",
  ]);

  // WS disconnect auto-releases held buttons (left + right), but NOT already-released middle
  const wsKey = createHash("sha1").update("test-key").digest("base64");
  const sock1 = createFakeWsSocket();
  await bridge.handleWebSocketUpgrade({ headers: { "sec-websocket-key": wsKey } }, sock1, Buffer.alloc(0));
  sock1.emit("data", buildMaskedWsTextFrame({ id: 1, action: "mouse_down", x: 40, y: 50, button: "left" }));
  sock1.emit("data", buildMaskedWsTextFrame({ id: 2, action: "mouse_down", x: 40, y: 50, button: "right" }));
  sock1.emit("data", buildMaskedWsTextFrame({ id: 3, action: "mouse_down", x: 40, y: 50, button: "middle" }));
  sock1.emit("data", buildMaskedWsTextFrame({ id: 4, action: "mouse_up", x: 45, y: 50, button: "middle" }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.splice(0), [
    "mousemove 40 50 mousedown 1",
    "mousemove 40 50 mousedown 3",
    "mousemove 40 50 mousedown 2",
    "mousemove 45 50 mouseup 2",
  ]);

  sock1.destroy();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.splice(0).sort(), ["mouseup 1", "mouseup 3"]);

  // Control returning to Agent auto-releases held buttons on active WS connections
  const sock2 = createFakeWsSocket();
  await bridge.handleWebSocketUpgrade({ headers: { "sec-websocket-key": wsKey } }, sock2, Buffer.alloc(0));
  sock2.emit("data", buildMaskedWsTextFrame({ id: 5, action: "mouse_down", x: 100, y: 200, button: "left" }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.splice(0), ["mousemove 100 200 mousedown 1"]);

  controlHub.setOwner("agent");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.splice(0), ["mouseup 1"]);

  // Disconnecting after already released should NOT emit duplicate mouseup
  sock2.destroy();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, []);
  controlHub.close();
});

test("desktop mouse drag sends mouse_down -> throttled move -> mouse_up without scroll, focuses input, and disables long-press right-click", () => {
  const { touch, document, mobileInput, sent, flushTimers, advanceTime } = viewerHarness();

  // Left-button drag across address bar: immediate mouse_down, coalesced move, exact mouse_up
  touch.fire("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 50 });
  assert.deepEqual(sent.splice(0), [{ action: "mouse_down", x: 100, y: 50, button: "left" }]);

  // First move fires immediately; rapid moves within 32ms coalesce to latest point
  touch.fire("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 130, clientY: 50 });
  advanceTime(5);
  touch.fire("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 160, clientY: 50 });
  advanceTime(5);
  touch.fire("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 220, clientY: 50 });
  assert.deepEqual(sent.splice(0), [{ action: "move", x: 130, y: 50 }]);

  advanceTime(25);
  flushTimers();
  assert.deepEqual(sent.splice(0), [{ action: "move", x: 220, y: 50 }]);

  // Queue one more move and release before throttle timer fires: timer is cancelled and mouse_up carries final point
  advanceTime(5);
  touch.fire("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 250, clientY: 50 });
  touch.fire("pointerup", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 280, clientY: 50 });
  flushTimers();
  assert.deepEqual(sent.splice(0), [{ action: "mouse_up", x: 280, y: 50, button: "left" }]);
  assert.equal(document.activeElement, mobileInput, "left drag release must focus mobileInput for Cmd/Ctrl+C");

  // Desktop left long-press (>500ms) MUST stay left mouse_down/mouse_up, never right_click
  document.activeElement = null;
  touch.fire("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 200, clientY: 120 });
  advanceTime(700);
  touch.fire("pointerup", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 200, clientY: 120 });
  assert.deepEqual(sent.splice(0), [
    { action: "mouse_down", x: 200, y: 120, button: "left" },
    { action: "mouse_up", x: 200, y: 120, button: "left" },
  ]);
  assert.equal(document.activeElement, mobileInput);

  // Desktop right-click and middle-click use native mouse_down/mouse_up and do not steal focus
  document.activeElement = null;
  touch.fire("pointerdown", { pointerId: 3, pointerType: "mouse", button: 2, clientX: 300, clientY: 150 });
  touch.fire("pointerup", { pointerId: 3, pointerType: "mouse", button: 2, clientX: 300, clientY: 150 });
  touch.fire("pointerdown", { pointerId: 4, pointerType: "mouse", button: 1, clientX: 310, clientY: 160 });
  touch.fire("pointerup", { pointerId: 4, pointerType: "mouse", button: 1, clientX: 310, clientY: 160 });
  assert.deepEqual(sent.splice(0), [
    { action: "mouse_down", x: 300, y: 150, button: "right" },
    { action: "mouse_up", x: 300, y: 150, button: "right" },
    { action: "mouse_down", x: 310, y: 160, button: "middle" },
    { action: "mouse_up", x: 310, y: 160, button: "middle" },
  ]);
  assert.equal(document.activeElement, null);
});

test("touch preserves scroll-on-drag and long-press right-click; zoomed desktop keeps canvas pan", () => {
  const { touch, document, sent, advanceTime } = viewerHarness();

  // Touch drag emits scroll, never mouse_down/mouse_up, and never focuses mobileInput
  touch.fire("pointerdown", { pointerId: 10, pointerType: "touch", clientX: 200, clientY: 300 });
  touch.fire("pointermove", { pointerId: 10, pointerType: "touch", clientX: 200, clientY: 220 });
  touch.fire("pointerup", { pointerId: 10, pointerType: "touch", clientX: 200, clientY: 220 });
  assert.ok(sent.length >= 1 && sent.every((item) => item.action === "scroll"));
  assert.equal(document.activeElement, null);
  sent.length = 0;

  // Touch long-press (>500ms) emits right_click
  touch.fire("pointerdown", { pointerId: 11, pointerType: "touch", clientX: 150, clientY: 180 });
  advanceTime(650);
  touch.fire("pointerup", { pointerId: 11, pointerType: "touch", clientX: 150, clientY: 180 });
  assert.deepEqual(sent.splice(0), [{ action: "right_click", x: 150, y: 180 }]);
  assert.equal(document.activeElement, null);

  // Desktop zoom > 1.05 keeps canvas pan and does not send mouse_down/mouse_up
  const zoomed = viewerHarness({ zoom: 1.5 });
  zoomed.touch.fire("pointerdown", { pointerId: 12, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 });
  zoomed.touch.fire("pointermove", { pointerId: 12, pointerType: "mouse", clientX: 140, clientY: 130 });
  zoomed.touch.fire("pointerup", { pointerId: 12, pointerType: "mouse", button: 0, clientX: 140, clientY: 130 });
  assert.deepEqual(zoomed.sent, []);
  assert.equal(zoomed.ctx.panX, 40);
  assert.equal(zoomed.ctx.panY, 30);
});

test("pointercancel, window blur and visibilitychange hidden release held desktop button", () => {
  const { touch, window, document, sent } = viewerHarness();

  // pointercancel
  touch.fire("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 80, clientY: 90 });
  touch.fire("pointercancel", { pointerId: 1, pointerType: "mouse" });
  assert.deepEqual(sent.splice(0), [
    { action: "mouse_down", x: 80, y: 90, button: "left" },
    { action: "mouse_up", x: 80, y: 90, button: "left" },
  ]);

  // window blur
  touch.fire("pointerdown", { pointerId: 2, pointerType: "mouse", button: 2, clientX: 90, clientY: 100 });
  window.fire("blur");
  assert.deepEqual(sent.splice(0), [
    { action: "mouse_down", x: 90, y: 100, button: "right" },
    { action: "mouse_up", x: 90, y: 100, button: "right" },
  ]);

  // visibilitychange (hidden)
  touch.fire("pointerdown", { pointerId: 3, pointerType: "mouse", button: 0, clientX: 110, clientY: 120 });
  document.hidden = true;
  document.fire("visibilitychange");
  assert.deepEqual(sent.splice(0), [
    { action: "mouse_down", x: 110, y: 120, button: "left" },
    { action: "mouse_up", x: 110, y: 120, button: "left" },
  ]);
});

test("direct takeover buffers first drag in strict FIFO order and flushes mouse_down -> move -> mouse_up", async () => {
  const { ctx, touch, enqueued, controls } = viewerHarness({
    useRealSubmit: true,
    control: false,
    directTakeover: true,
  });
  let resolveTakeover;
  ctx._onSetBrowserControl = (wantUser) => {
    if (!wantUser) return Promise.resolve(true);
    const p = new Promise((res) => {
      resolveTakeover = () => {
        ctx.control = true;
        ctx.takeoverInFlight = null;
        ctx.flushPendingTakeoverInputs();
        res(true);
      };
    });
    ctx.takeoverInFlight = p;
    return p;
  };

  // User starts and finishes a drag while /control auto-takeover is still in flight
  touch.fire("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 50, clientY: 60 });
  touch.fire("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 150, clientY: 60 });
  touch.fire("pointerup", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 250, clientY: 60 });

  assert.deepEqual(controls, [true]);
  assert.deepEqual(enqueued, [], "nothing should be sent before /control completes");

  resolveTakeover();
  assert.deepEqual(enqueued, [
    { action: "mouse_down", x: 50, y: 60, button: "left" },
    { action: "move", x: 150, y: 60 },
    { action: "mouse_up", x: 250, y: 60, button: "left" },
  ]);
});

test("ViewerInputTransport coalesces in-flight move frames and discards stale pending move on mouse_up", async () => {
  const sentFrames = [];
  let wsInstance = null;
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = FakeWebSocket.OPEN;
      this.listeners = new Map();
      wsInstance = this;
    }
    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, []);
      this.listeners.get(name).push(fn);
    }
    emit(name, evt = {}) {
      for (const fn of this.listeners.get(name) || []) fn(evt);
    }
    send(raw) {
      sentFrames.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
  }
  const classCode = viewer.slice(
    viewer.indexOf("class ViewerInputTransport {"),
    viewer.indexOf("const inputTransport = new ViewerInputTransport("),
  );
  const vmCtx = {
    WebSocket: FakeWebSocket,
    performance,
    setTimeout,
    clearTimeout,
    Blob,
    ArrayBuffer,
    TextDecoder,
  };
  runInNewContext(`${classCode}\nthis.ViewerInputTransport = ViewerInputTransport;`, vmCtx);

  const transport = new vmCtx.ViewerInputTransport({
    buildUrl: () => "ws://localhost/viewer/input",
    shouldReconnect: () => true,
  });
  transport.open();

  // Four moves while first is in flight: only #1 goes out; #2 and #3 get overwritten by #4
  transport.enqueue({ action: "move", x: 10, y: 10 });
  transport.enqueue({ action: "move", x: 20, y: 10 });
  transport.enqueue({ action: "move", x: 30, y: 10 });
  transport.enqueue({ action: "move", x: 40, y: 10 });
  assert.equal(sentFrames.length, 1);
  assert.deepEqual({ action: sentFrames[0].action, x: sentFrames[0].x }, { action: "move", x: 10 });

  // Ack #1 -> #4 is dispatched next
  wsInstance.emit("message", { data: JSON.stringify({ id: sentFrames[0].id, ok: true }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sentFrames.length, 2);
  assert.deepEqual({ action: sentFrames[1].action, x: sentFrames[1].x }, { action: "move", x: 40 });

  // Queue move(50) while move(40) is in flight, then mouse_up(60) -> mouse_up goes immediately and cancels pending move(50)
  transport.enqueue({ action: "move", x: 50, y: 10 });
  transport.enqueue({ action: "mouse_up", x: 60, y: 10, button: "left" });
  assert.equal(sentFrames.length, 3);
  assert.equal(sentFrames[2].action, "mouse_up");
  assert.equal(sentFrames[2].x, 60);

  wsInstance.emit("message", { data: JSON.stringify({ id: sentFrames[1].id, ok: true }) });
  wsInstance.emit("message", { data: JSON.stringify({ id: sentFrames[2].id, ok: true }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sentFrames.length, 3, "stale pending move(50) must never fire after mouse_up");
  transport.shutdown();
});

test("copyTextWithHttpFallback uses temporary offscreen textarea execCommand when navigator.clipboard is unavailable or throws", async () => {
  for (const navigatorObj of [
    {},
    { clipboard: { writeText: async () => { throw new Error("NotAllowedError: insecure context"); } } },
  ]) {
    let copiedText = "";
    let removed = false;
    let restoredPrevFocus = false;
    const prevActive = {
      focus(opts) {
        assert.equal(opts.preventScroll, true);
        restoredPrevFocus = true;
      },
    };
    const appended = [];
    let createdTa = null;
    const documentObj = {
      activeElement: prevActive,
      body: {
        appendChild(el) {
          appended.push(el);
        },
        removeChild(el) {
          if (el === createdTa) removed = true;
        },
      },
      createElement(tag) {
        assert.equal(tag, "textarea");
        createdTa = {
          value: "",
          readOnly: false,
          style: {},
          attrs: {},
          selected: false,
          setAttribute(k, v) { this.attrs[k] = v; },
          focus() { documentObj.activeElement = this; },
          select() { this.selected = true; },
          setSelectionRange(a, b) { this.range = [a, b]; },
          remove() { removed = true; },
        };
        return createdTa;
      },
      execCommand(cmd) {
        assert.equal(cmd, "copy");
        assert.ok(createdTa && createdTa.selected);
        copiedText = createdTa.value;
        return true;
      },
    };

    const ok = await copyTextWithHttpFallback("https://example.com/copied-on-http", {
      navigatorObj,
      documentObj,
      visibleTextarea: null,
    });
    assert.equal(ok, true);
    assert.equal(copiedText, "https://example.com/copied-on-http");
    assert.equal(appended.length, 1);
    assert.equal(createdTa.readOnly, true);
    assert.equal(createdTa.style.position, "fixed");
    assert.equal(createdTa.style.left, "-9999px");
    assert.equal(createdTa.style.opacity, "0");
    assert.equal(removed, true);
    assert.equal(restoredPrevFocus, true);
  }
});
