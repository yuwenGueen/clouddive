import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  createDesktopImeBridge,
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

// Run the actual inline listeners with a tiny DOM and a controllable paste timer.
// No display server, cloud instance or access to the system clipboard is needed.
function viewerHarness() {
  const sent = [], composing = [], controls = [], timers = new Set();
  const document = { activeElement: null, querySelector: () => null };
  function element() {
    const listeners = new Map();
    return {
      style: {},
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
  const ctx = {
    window, document, mobileInput, touch, performance, createDesktopImeBridge,
    resolveDesktopShortcut, resolveDesktopPaste,
    lifecyclePhase: "running", control: true, directTakeover: true, takeoverInFlight: null,
    activeDrag: null, activePinch: null, activePointers: new Map(), lastEscAt: -Infinity,
    chatCtrl: null, imeComposer: element(),
    toolDrawerCtrl: {
      isOpen: () => Boolean(ctx.drawerOpen),
      setOpen(v) { ctx.drawerOpen = Boolean(v); },
      isPreviewOpen: () => Boolean(ctx.previewOpen),
      closePreviewModal() { ctx.previewOpen = false; },
      containsTarget: (node) => Boolean(node?.drawer),
      showCopySyncHint() { ctx.hint = true; },
    },
    getViewportSize: () => ({ vw: 800, vh: 600, offsetLeft: 0, offsetTop: 0 }),
    readSafeAreaInsets: () => ({ left: 0, top: 0, right: 0, bottom: 0 }),
    inputTransport: { setComposing: (value) => composing.push(value) },
    submitDesktopInput: (msg) => sent.push({ ...msg }),
    setBrowserControl: (value) => controls.push(value),
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  runInNewContext(viewer.slice(viewer.indexOf('touch.addEventListener("pointerup"'),
    viewer.indexOf("// Inline Chinese IME")), ctx);
  function click(pointerType = "mouse") {
    ctx.activeDrag = { pointerId: 1, pressedAt: performance.now(), originDesktop: { x: 10, y: 20 } };
    touch.fire("pointerup", { pointerId: 1, pointerType, clientX: 799, clientY: 599 });
    assert.equal(sent.pop().action, "click");
  }
  const key = (key, props) => window.fire("keydown", { key, target: document.activeElement, ...props });
  const input = (value, props) => {
    mobileInput.value = value;
    mobileInput.fire("input", props);
  };
  return { ctx, window, mobileInput, document, sent, composing, controls, timers, click, key, input };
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
  assert.match(viewer, /evt\.pointerType !== "touch"/);
  assert.match(viewer, /if \(!control && !touchClick\) focusDesktopInput\(\)/);
  assert.match(viewer, /if \(!wantUser\) releaseDesktopInput\(\)/);
  assert.match(viewer, /if \(!control\) releaseDesktopInput\(\)/);
  assert.match(viewer, /mobileBarOpen && \(control \|\| directTakeover\)/);
  assert.match(viewer, /mobileInput\.addEventListener\("blur"/);
});
