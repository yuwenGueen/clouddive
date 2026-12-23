import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  KEYBOARD_LOCK_CODES,
  REMOTE_SHORTCUT_PRESETS,
  createStickyModifiers,
  resolveDesktopShortcut,
  resolveStickyKeyChord,
  shouldGuardPageUnload,
  shouldHoldKeyboardLock,
} from "../runtime/viewer-math.mjs";
import { normalizeKeyChord, normalizeKeyToken } from "../runtime/x11-input.mjs";

const viewerHtml = readFileSync(new URL("../runtime/viewer.html", import.meta.url), "utf8");
const drawerSrc = readFileSync(new URL("../runtime/viewer-drawer.mjs", import.meta.url), "utf8");
const mathSrc = readFileSync(new URL("../runtime/viewer-math.mjs", import.meta.url), "utf8");

test("shouldGuardPageUnload protects active control/chat/voice/lock sessions without nagging idle viewers", () => {
  // Active sessions are protected when enabled
  assert.equal(shouldGuardPageUnload({ enabled: true, lifecyclePhase: "running", userControl: true }), true);
  assert.equal(shouldGuardPageUnload({ enabled: true, lifecyclePhase: "running", chatBusy: true }), true);
  assert.equal(shouldGuardPageUnload({ enabled: true, lifecyclePhase: "running", voiceActive: true }), true);
  assert.equal(shouldGuardPageUnload({ enabled: true, lifecyclePhase: "running", keyboardLocked: true }), true);

  // Idle view-only tab closes cleanly without prompt
  assert.equal(shouldGuardPageUnload({ enabled: true, lifecyclePhase: "running" }), false);

  // Disabled or shutting down/offline never blocks unload
  assert.equal(shouldGuardPageUnload({ enabled: false, lifecyclePhase: "running", userControl: true }), false);
  assert.equal(shouldGuardPageUnload({ enabled: true, lifecyclePhase: "shutting_down", userControl: true }), false);
  assert.equal(shouldGuardPageUnload({ enabled: true, lifecyclePhase: "offline", userControl: true }), false);
});

test("shouldHoldKeyboardLock activates only for fullscreen user control on focused desktop", () => {
  const base = {
    enabled: true,
    isFullscreen: true,
    lifecyclePhase: "running",
    desktopKeyboardFocused: true,
    userControl: true,
    drawerOpen: false,
    drawerDocked: false,
    localUiFocused: false,
    hasKeyboardLockApi: true,
  };
  assert.equal(shouldHoldKeyboardLock(base), true);
  // Docked side-by-side drawer still allows lock when focus is on desktop
  assert.equal(shouldHoldKeyboardLock({ ...base, drawerOpen: true, drawerDocked: true }), true);
  // Overlay drawer covering desktop releases lock
  assert.equal(shouldHoldKeyboardLock({ ...base, drawerOpen: true, drawerDocked: false }), false);
  // Missing any single prerequisite releases lock
  assert.equal(shouldHoldKeyboardLock({ ...base, enabled: false }), false);
  assert.equal(shouldHoldKeyboardLock({ ...base, hasKeyboardLockApi: false }), false);
  assert.equal(shouldHoldKeyboardLock({ ...base, isFullscreen: false }), false);
  assert.equal(shouldHoldKeyboardLock({ ...base, lifecyclePhase: "offline" }), false);
  assert.equal(shouldHoldKeyboardLock({ ...base, userControl: false }), false);
  assert.equal(shouldHoldKeyboardLock({ ...base, desktopKeyboardFocused: false }), false);
  assert.equal(shouldHoldKeyboardLock({ ...base, localUiFocused: true }), false);

  assert.ok(KEYBOARD_LOCK_CODES.includes("KeyW"));
  assert.ok(KEYBOARD_LOCK_CODES.includes("KeyT"));
  assert.ok(KEYBOARD_LOCK_CODES.includes("KeyR"));
  assert.ok(KEYBOARD_LOCK_CODES.includes("Escape"));
});

test("resolveDesktopShortcut forwards browser-reserved chords ONLY when fullscreen passthroughLocked is true", () => {
  // Outside keyboard lock: browser-reserved chords stay local
  for (const evt of [
    { metaKey: true, code: "KeyW", key: "w" },
    { ctrlKey: true, code: "KeyT", key: "t" },
    { metaKey: true, code: "KeyR", key: "r" },
    { ctrlKey: true, code: "KeyN", key: "n" },
    { metaKey: true, shiftKey: true, code: "KeyT", key: "T" },
    { ctrlKey: true, code: "Tab", key: "Tab" },
    { altKey: true, code: "Tab", key: "Tab" },
    { altKey: true, code: "F4", key: "F4" },
  ]) {
    assert.equal(resolveDesktopShortcut(evt, { passthroughLocked: false }), null);
  }

  // Inside fullscreen keyboard lock: remote desktop receives browser-reserved chords
  const lockedCases = [
    [{ metaKey: true, code: "KeyW", key: "w" }, "ctrl+w"],
    [{ ctrlKey: true, code: "KeyT", key: "t" }, "ctrl+t"],
    [{ metaKey: true, code: "KeyR", key: "r" }, "ctrl+r"],
    [{ ctrlKey: true, code: "KeyN", key: "n" }, "ctrl+n"],
    [{ metaKey: true, shiftKey: true, code: "KeyT", key: "T" }, "ctrl+shift+t"],
    [{ ctrlKey: true, shiftKey: true, code: "KeyR", key: "R" }, "ctrl+shift+r"],
    [{ ctrlKey: true, shiftKey: true, code: "KeyN", key: "N" }, "ctrl+shift+n"],
    [{ ctrlKey: true, code: "Tab", key: "Tab" }, "ctrl+Tab"],
    [{ ctrlKey: true, shiftKey: true, code: "Tab", key: "Tab" }, "ctrl+shift+Tab"],
    [{ metaKey: true, code: "Digit3", key: "3" }, "ctrl+3"],
    [{ metaKey: true, code: "Equal", key: "=" }, "ctrl+plus"],
    [{ metaKey: true, code: "Minus", key: "-" }, "ctrl+minus"],
    [{ metaKey: true, code: "Digit0", key: "0" }, "ctrl+0"],
    [{ metaKey: true, code: "BracketLeft", key: "[" }, "alt+Left"],
    [{ metaKey: true, code: "BracketRight", key: "]" }, "alt+Right"],
    [{ altKey: true, code: "Tab", key: "Tab" }, "alt+Tab"],
    [{ altKey: true, shiftKey: true, code: "Tab", key: "Tab" }, "alt+shift+Tab"],
    [{ altKey: true, code: "F4", key: "F4" }, "alt+F4"],
    [{ altKey: true, code: "ArrowLeft", key: "ArrowLeft" }, "alt+Left"],
    [{ altKey: true, code: "ArrowRight", key: "ArrowRight" }, "alt+Right"],
  ];
  for (const [evt, expectedKeys] of lockedCases) {
    const out = resolveDesktopShortcut(evt, { passthroughLocked: true });
    assert.deepEqual(out, { action: "hotkey", keys: expectedKeys });
    assert.equal(normalizeKeyChord(out.keys), expectedKeys);
  }

  // Cmd/Ctrl+Q and Alt+Shift+R (Viewer Return to Agent) are NEVER swallowed into desktop hotkeys
  assert.equal(resolveDesktopShortcut({ metaKey: true, code: "KeyQ", key: "q" }, { passthroughLocked: true }), null);
  assert.equal(resolveDesktopShortcut({ altKey: true, shiftKey: true, code: "KeyR", key: "R" }, { passthroughLocked: true }), null);
});

test("createStickyModifiers and resolveStickyKeyChord send JumpServer-style combos safely without local shortcuts", () => {
  const sticky = createStickyModifiers();
  assert.equal(sticky.isAnyActive(), false);
  assert.equal(sticky.formatLabel(), "");

  sticky.toggle("ctrl");
  assert.equal(sticky.isAnyActive(), true);
  assert.equal(sticky.formatLabel(), "Ctrl");

  // Pressing bare modifier key does not trigger or clear
  assert.deepEqual(resolveStickyKeyChord({ key: "Shift", code: "ShiftLeft" }, sticky.getState()), { ignore: true });
  // Pressing physical W (even under Chinese IME label) sends ctrl+w
  assert.deepEqual(
    resolveStickyKeyChord({ code: "KeyW", key: "中" }, sticky.getState()),
    { action: "hotkey", keys: "ctrl+w" },
  );
  // Pressing C sets copySyncHint
  assert.deepEqual(
    resolveStickyKeyChord({ code: "KeyC", key: "c" }, sticky.getState()),
    { action: "hotkey", keys: "ctrl+c", copySyncHint: true },
  );
  // IME composing is ignored
  assert.equal(resolveStickyKeyChord({ code: "KeyW", key: "w", isComposing: true }, sticky.getState()), null);

  // Multi-modifier combos: Ctrl+Alt+Delete, Alt+F4, Ctrl+Shift+T
  sticky.toggle("alt");
  assert.equal(sticky.formatLabel(), "Ctrl+Alt");
  const cad = resolveStickyKeyChord({ key: "Delete", code: "Delete" }, sticky.getState());
  assert.deepEqual(cad, { action: "hotkey", keys: "ctrl+alt+Delete" });
  assert.equal(normalizeKeyChord(cad.keys), "ctrl+alt+Delete");

  sticky.clear();
  assert.equal(sticky.isAnyActive(), false);
  sticky.toggle("alt");
  assert.deepEqual(resolveStickyKeyChord({ key: "F4", code: "F4" }, sticky.getState()), {
    action: "hotkey",
    keys: "alt+F4",
  });
  assert.deepEqual(resolveStickyKeyChord({ key: "Tab", code: "Tab", shiftKey: true }, sticky.getState()), {
    action: "hotkey",
    keys: "alt+shift+Tab",
  });
});

test("REMOTE_SHORTCUT_PRESETS all map to valid X11 keysyms and viewer wires guards with zero innerHTML", () => {
  assert.ok(REMOTE_SHORTCUT_PRESETS.length >= 10);
  for (const preset of REMOTE_SHORTCUT_PRESETS) {
    assert.ok(preset.id && preset.name && preset.label && preset.hint);
    if (preset.keys) {
      assert.ok(normalizeKeyChord(preset.keys));
    } else {
      assert.ok(normalizeKeyToken(preset.key));
    }
  }

  for (const [name, src] of [
    ["viewer.html", viewerHtml],
    ["viewer-drawer.mjs", drawerSrc],
    ["viewer-math.mjs", mathSrc],
  ]) {
    assert.equal(src.includes("innerHTML"), false, `${name} must never use innerHTML`);
  }

  assert.match(viewerHtml, /addEventListener\("beforeunload"/);
  assert.match(viewerHtml, /navigator\.keyboard\.lock\(KEYBOARD_LOCK_CODES\)/);
  assert.match(viewerHtml, /navigator\.keyboard\.unlock\(\)/);
  assert.match(viewerHtml, /id="shortcutPad"/);
  assert.match(viewerHtml, /id="kbdLockBadge"/);
  assert.match(viewerHtml, /id="drawerUnloadGuardToggle"/);
  assert.match(viewerHtml, /id="drawerKeyboardLockToggle"/);
  assert.match(viewerHtml, /id="drawerOpenKeysBtn"/);
  assert.match(drawerSrc, /drawerUnloadGuardToggle/);
  assert.match(drawerSrc, /drawerKeyboardLockToggle/);
  assert.match(drawerSrc, /drawerOpenKeysBtn/);
});
