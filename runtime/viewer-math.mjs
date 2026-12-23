#!/usr/bin/env node
// Pure viewport geometry and input helpers for CloudDive Live Viewer.
// Shared directly between runtime/viewer.html (browser) and tests/test_skydive.mjs (Node).

export const DEFAULT_DESK_W = 1920;
export const DEFAULT_DESK_H = 1080;
export const MIN_DESK_W = 640;
export const MAX_DESK_W = 3840;
export const MIN_DESK_H = 480;
export const MAX_DESK_H = 2160;
export const DOCK_MIN_VIEWPORT_WIDTH = 1024;
export const DOCK_MIN_WIDTH = 300;
export const DOCK_MAX_WIDTH = 540;
export const DOCK_RESIZER_WIDTH = 5;

// Allowlist only. Leave browser refresh, tab/window management and devtools alone.
export const KEYBOARD_LOCK_CODES = Object.freeze([
  "Escape",
  "KeyW",
  "KeyT",
  "KeyN",
  "KeyR",
  "KeyL",
  "Tab",
  "F4",
]);

export const REMOTE_SHORTCUT_PRESETS = Object.freeze([
  { id: "close_tab", name: "关标签", label: "Ctrl+W", keys: "ctrl+w", hint: "关闭云端浏览器当前标签页" },
  { id: "new_tab", name: "新标签", label: "Ctrl+T", keys: "ctrl+t", hint: "在云端浏览器新建标签页" },
  { id: "reopen_tab", name: "恢复标签", label: "Ctrl+⇧+T", keys: "ctrl+shift+t", hint: "恢复刚才误关的云端标签页" },
  { id: "reload_tab", name: "刷新", label: "Ctrl+R", keys: "ctrl+r", hint: "刷新云端当前网页" },
  { id: "next_tab", name: "切标签", label: "Ctrl+Tab", keys: "ctrl+Tab", hint: "切换到下一个云端标签页" },
  { id: "switch_win", name: "切窗口", label: "Alt+Tab", keys: "alt+Tab", hint: "切换云端桌面上的应用窗口" },
  { id: "close_win", name: "关窗口", label: "Alt+F4", keys: "alt+F4", hint: "关闭当前云端应用窗口" },
  { id: "open_term", name: "开终端", label: "Ctrl+Alt+T", keys: "ctrl+alt+t", hint: "打开云端命令行终端" },
  { id: "focus_url", name: "地址栏", label: "Ctrl+L", keys: "ctrl+l", hint: "快速选中云端浏览器地址栏" },
  { id: "super_key", name: "桌面菜单", label: "Win", key: "super", hint: "打开云端桌面系统菜单（Super/Win 键）" },
  { id: "cad", name: "系统中断", label: "Ctrl+Alt+Del", keys: "ctrl+alt+Delete", hint: "发送系统级 Ctrl+Alt+Del 组合键" },
]);

export function shouldGuardPageUnload({
  enabled = true,
  lifecyclePhase = "running",
  userControl = false,
  chatBusy = false,
  voiceActive = false,
  keyboardLocked = false,
} = {}) {
  if (!enabled || lifecyclePhase !== "running") return false;
  return Boolean(userControl || chatBusy || voiceActive || keyboardLocked);
}

export function shouldHoldKeyboardLock({
  enabled = true,
  isFullscreen = false,
  lifecyclePhase = "running",
  desktopKeyboardFocused = false,
  userControl = false,
  drawerOpen = false,
  drawerDocked = false,
  localUiFocused = false,
  hasKeyboardLockApi = false,
} = {}) {
  if (!enabled || !hasKeyboardLockApi || !isFullscreen || lifecyclePhase !== "running") return false;
  if (!userControl || localUiFocused) return false;
  if (drawerOpen && !drawerDocked) return false;
  return Boolean(desktopKeyboardFocused);
}

const STICKY_MODIFIER_ORDER = Object.freeze(["ctrl", "alt", "shift", "super"]);
const STICKY_KEY_MAP = Object.freeze({
  Enter: "Return",
  Backspace: "BackSpace",
  Tab: "Tab",
  Escape: "Escape",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  " ": "space",
  "+": "plus",
  "=": "plus",
  "-": "minus",
});

export function createStickyModifiers() {
  const state = { ctrl: false, alt: false, shift: false, super: false };
  return {
    getState: () => ({ ...state }),
    isAnyActive: () => STICKY_MODIFIER_ORDER.some((m) => state[m]),
    activeList: () => STICKY_MODIFIER_ORDER.filter((m) => state[m]),
    toggle(mod) {
      if (!(mod in state)) return false;
      state[mod] = !state[mod];
      return state[mod];
    },
    set(mod, value) {
      if (!(mod in state)) return false;
      state[mod] = Boolean(value);
      return state[mod];
    },
    clear() {
      let changed = false;
      for (const m of STICKY_MODIFIER_ORDER) {
        if (state[m]) {
          state[m] = false;
          changed = true;
        }
      }
      return changed;
    },
    formatLabel() {
      const labels = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", super: "Super" };
      return STICKY_MODIFIER_ORDER.filter((m) => state[m]).map((m) => labels[m]).join("+");
    },
  };
}

function resolveStickyKeyToken(evt) {
  if (!evt) return null;
  const code = String(evt.code || "");
  const key = String(evt.key || "");
  if (["Control", "Shift", "Alt", "Meta"].includes(key)) return "__modifier__";
  if (/^Key([A-Z])$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(key)) return key;
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  if (code === "Space") return "space";
  if (STICKY_KEY_MAP[key]) return STICKY_KEY_MAP[key];
  if (key.length === 1 && /^[a-zA-Z0-9]$/.test(key)) return key.toLowerCase();
  return null;
}

export function resolveStickyKeyChord(evt, stickyState) {
  if (!evt || !stickyState || evt.isComposing || evt.keyCode === 229) return null;
  const activeMods = STICKY_MODIFIER_ORDER.filter((m) => Boolean(stickyState[m]));
  if (activeMods.length === 0) return null;
  const token = resolveStickyKeyToken(evt);
  if (token === "__modifier__") return { ignore: true };
  if (!token) return null;
  const mods = [...activeMods];
  if (evt.shiftKey && !mods.includes("shift")) {
    const altIdx = mods.indexOf("alt");
    const ctrlIdx = mods.indexOf("ctrl");
    const insertAt = Math.max(ctrlIdx, altIdx) + 1;
    mods.splice(insertAt, 0, "shift");
  }
  return {
    action: "hotkey",
    keys: `${mods.join("+")}+${token}`,
    ...(mods.length === 1 && mods[0] === "ctrl" && token === "c" ? { copySyncHint: true } : {}),
  };
}

export function detectClientPlatform(nav = typeof navigator !== "undefined" ? navigator : null) {
  const raw = String(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "").toLowerCase();
  if (/mac|iphone|ipad|ipod/.test(raw)) return "mac";
  if (/win/.test(raw)) return "win";
  return "linux";
}

export function formatPlatformShortcut(platform, key) {
  const k = String(key || "");
  return platform === "mac" ? `⌘+${k}` : `Ctrl+${k}`;
}

export function normalizeClipboardTextForCloud(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function resolveDesktopShortcut(
  evt,
  { hasLocalSelection = false, passthroughLocked = false, platform = "auto" } = {},
) {
  if (evt.isComposing || evt.keyCode === 229 || (evt.ctrlKey && evt.metaKey)) return null;

  // On Windows, Meta is the OS Win key (Win+L locks PC, Win+D shows desktop) — never hijack it as Ctrl.
  if (platform === "win" && evt.metaKey) return null;

  // macOS Option-based word editing -> Linux Ctrl-based word editing
  if (platform === "mac" && evt.altKey && !evt.ctrlKey && !evt.metaKey) {
    if (!evt.shiftKey && (evt.key === "Backspace" || evt.code === "Backspace")) {
      return { action: "hotkey", keys: "ctrl+BackSpace" };
    }
    if (!evt.shiftKey && (evt.key === "Delete" || evt.code === "Delete")) {
      return { action: "hotkey", keys: "ctrl+Delete" };
    }
    if (evt.key === "ArrowLeft" || evt.code === "ArrowLeft") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+Left" : "ctrl+Left" };
    }
    if (evt.key === "ArrowRight" || evt.code === "ArrowRight") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+Right" : "ctrl+Right" };
    }
  }

  // Fullscreen Keyboard Lock passthrough: forward browser-reserved Alt chords to remote desktop.
  if (passthroughLocked && evt.altKey && !evt.ctrlKey && !evt.metaKey) {
    if (evt.key === "Tab" || evt.code === "Tab") {
      return { action: "hotkey", keys: evt.shiftKey ? "alt+shift+Tab" : "alt+Tab" };
    }
    if (!evt.shiftKey && (evt.key === "F4" || evt.code === "F4")) {
      return { action: "hotkey", keys: "alt+F4" };
    }
    if (!evt.shiftKey && (evt.key === "ArrowLeft" || evt.code === "ArrowLeft")) {
      return { action: "hotkey", keys: "alt+Left" };
    }
    if (!evt.shiftKey && (evt.key === "ArrowRight" || evt.code === "ArrowRight")) {
      return { action: "hotkey", keys: "alt+Right" };
    }
    return null;
  }

  if (evt.altKey) return null;
  if (!evt.ctrlKey && !evt.metaKey) {
    return evt.shiftKey && (evt.key === "Insert" || evt.code === "Insert") ? { action: "paste" } : null;
  }
  if (evt.ctrlKey && !evt.shiftKey && (evt.code === "Space" || evt.key === " ")) {
    return { action: "hotkey", keys: "ctrl+space" };
  }
  // Windows/Linux classic terminal copy: Ctrl+Insert
  if (evt.ctrlKey && !evt.metaKey && !evt.shiftKey && (evt.key === "Insert" || evt.code === "Insert")) {
    return { action: "hotkey", keys: "ctrl+Insert", copySyncHint: true };
  }
  // macOS Cmd+Arrow line/document navigation -> Linux Home/End / Ctrl+Home/End
  if (platform === "mac" && evt.metaKey && !evt.ctrlKey) {
    if (evt.key === "ArrowLeft" || evt.code === "ArrowLeft") {
      return { action: "hotkey", keys: evt.shiftKey ? "shift+Home" : "Home" };
    }
    if (evt.key === "ArrowRight" || evt.code === "ArrowRight") {
      return { action: "hotkey", keys: evt.shiftKey ? "shift+End" : "End" };
    }
    if (evt.key === "ArrowUp" || evt.code === "ArrowUp") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+Home" : "ctrl+Home" };
    }
    if (evt.key === "ArrowDown" || evt.code === "ArrowDown") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+End" : "ctrl+End" };
    }
  }
  // Windows/Linux Ctrl+Backspace / Ctrl+Delete / Ctrl+Arrow / Ctrl+Home/End
  if (evt.ctrlKey && !evt.metaKey) {
    if (!evt.shiftKey && (evt.key === "Backspace" || evt.code === "Backspace")) {
      return { action: "hotkey", keys: "ctrl+BackSpace" };
    }
    if (!evt.shiftKey && (evt.key === "Delete" || evt.code === "Delete")) {
      return { action: "hotkey", keys: "ctrl+Delete" };
    }
    if (evt.key === "ArrowLeft" || evt.code === "ArrowLeft") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+Left" : "ctrl+Left" };
    }
    if (evt.key === "ArrowRight" || evt.code === "ArrowRight") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+Right" : "ctrl+Right" };
    }
    if (evt.key === "Home" || evt.code === "Home") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+Home" : "ctrl+Home" };
    }
    if (evt.key === "End" || evt.code === "End") {
      return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+End" : "ctrl+End" };
    }
  }

  if (passthroughLocked && (evt.key === "Tab" || evt.code === "Tab")) {
    return { action: "hotkey", keys: evt.shiftKey ? "ctrl+shift+Tab" : "ctrl+Tab" };
  }
  if (passthroughLocked && !evt.shiftKey && /^Digit([1-9])$/.test(String(evt.code || ""))) {
    return { action: "hotkey", keys: `ctrl+${evt.code.slice(5)}` };
  }
  if (passthroughLocked && !evt.shiftKey && (evt.code === "Equal" || evt.key === "+" || evt.key === "=")) {
    return { action: "hotkey", keys: "ctrl+plus" };
  }
  if (passthroughLocked && !evt.shiftKey && (evt.code === "Minus" || evt.key === "-")) {
    return { action: "hotkey", keys: "ctrl+minus" };
  }
  if (passthroughLocked && !evt.shiftKey && (evt.code === "Digit0" || evt.key === "0")) {
    return { action: "hotkey", keys: "ctrl+0" };
  }
  if (passthroughLocked && !evt.shiftKey && (evt.code === "BracketLeft" || evt.key === "[")) {
    return { action: "hotkey", keys: "alt+Left" };
  }
  if (passthroughLocked && !evt.shiftKey && (evt.code === "BracketRight" || evt.key === "]")) {
    return { action: "hotkey", keys: "alt+Right" };
  }

  const letter = (/^Key[A-Z]$/.test(evt.code) ? evt.code.slice(3) : evt.key)?.toLowerCase();
  if (evt.shiftKey) {
    if (letter === "z") return { action: "hotkey", keys: "ctrl+shift+z" };
    if (passthroughLocked && ["t", "r", "n"].includes(letter)) {
      return { action: "hotkey", keys: `ctrl+shift+${letter}` };
    }
    return null;
  }
  if (letter === "v") return { action: "paste" };
  if (letter === "c") {
    return hasLocalSelection ? null : { action: "hotkey", keys: "ctrl+c", copySyncHint: true };
  }
  if (passthroughLocked && ["w", "t", "r", "n"].includes(letter)) {
    return { action: "hotkey", keys: `ctrl+${letter}` };
  }
  if (!["a", "x", "z", "y", "f", "l"].includes(letter)) return null;
  if (letter === "x" && hasLocalSelection) return null;
  return { action: "hotkey", keys: `ctrl+${letter}` };
}

export function resolveDesktopPaste(text) {
  const normalized = normalizeClipboardTextForCloud(text);
  return normalized ? { action: "type", text: normalized } : { action: "hotkey", keys: "ctrl+v" };
}

// The native input owns printable text. Commit composition only at compositionend,
// whether the browser dispatches its final input before or after that event.
export function createDesktopImeBridge() {
  let composing = false;
  let commit = null;
  return {
    isComposing: () => composing,
    reset() {
      composing = false;
      commit = null;
    },
    onKeyDown() {
      commit = null;
    },
    onCompositionStart() {
      composing = true;
      commit = null;
    },
    onCompositionEnd(evt, value) {
      if (!composing) return "";
      composing = false;
      // An explicitly empty commit cancels preedit, even if the field is stale.
      const text = evt.data ?? value;
      commit = text ? { text, timeStamp: evt.timeStamp } : null;
      return text;
    },
    onInput(evt, value) {
      if (composing || evt.isComposing) return "";
      const previous = commit;
      commit = null;
      // Only suppress an immediate echo. A new key or composition always wins.
      if (!previous || value !== previous.text) return value;
      const immediate = evt.timeStamp - previous.timeStamp <= 100;
      return immediate || evt.inputType === "insertFromComposition" ? "" : value;
    },
  };
}

export function normalizeDockMode(raw) {
  const norm = String(raw || "").trim().toLowerCase();
  if (norm === "left" || norm === "right" || norm === "overlay") return norm;
  return "right";
}

export function clampDockWidth(rawWidth, viewportWidth = 1440) {
  const vw = Math.max(320, Number(viewportWidth) || 1440);
  const maxAllowed = Math.max(DOCK_MIN_WIDTH, Math.min(DOCK_MAX_WIDTH, Math.floor(vw * 0.48)));
  const fallback = Math.round(Math.max(320, Math.min(420, vw * 0.28)));
  const n = Number(rawWidth);
  if (!Number.isFinite(n) || n <= 0) return Math.min(maxAllowed, fallback);
  return Math.max(DOCK_MIN_WIDTH, Math.min(maxAllowed, Math.round(n)));
}

export function resolveEffectiveDockMode({
  requestedMode = "right",
  viewportWidth = 1440,
  drawerOpen = false,
  isEmbed = false,
  isWebView = false,
  minDesktopWidth = DOCK_MIN_VIEWPORT_WIDTH,
} = {}) {
  if (!drawerOpen || isEmbed || isWebView) return "closed";
  const vw = Number(viewportWidth) || 0;
  if (vw < minDesktopWidth) return "overlay";
  return normalizeDockMode(requestedMode);
}

export function computeDockedStageRect({
  vw,
  vh,
  dockMode = "right",
  dockWidth = null,
  resizerWidth = DOCK_RESIZER_WIDTH,
  drawerOpen = false,
  isEmbed = false,
  isWebView = false,
  minDesktopWidth = DOCK_MIN_VIEWPORT_WIDTH,
} = {}) {
  const safeVw = Math.max(1, Number(vw) || 1);
  const safeVh = Math.max(1, Number(vh) || 1);
  const effectiveMode = resolveEffectiveDockMode({
    requestedMode: dockMode,
    viewportWidth: safeVw,
    drawerOpen,
    isEmbed,
    isWebView,
    minDesktopWidth,
  });
  const clampedDockW = clampDockWidth(dockWidth, safeVw);
  const dividerW = Math.max(0, Number(resizerWidth) || 0);
  if (effectiveMode === "left") {
    const used = Math.min(Math.max(0, safeVw - 1), clampedDockW + dividerW);
    return {
      effectiveMode,
      docked: true,
      dockWidth: clampedDockW,
      stageRect: { left: used, top: 0, width: Math.max(1, safeVw - used), height: safeVh },
    };
  }
  if (effectiveMode === "right") {
    const used = Math.min(Math.max(0, safeVw - 1), clampedDockW + dividerW);
    return {
      effectiveMode,
      docked: true,
      dockWidth: clampedDockW,
      stageRect: { left: 0, top: 0, width: Math.max(1, safeVw - used), height: safeVh },
    };
  }
  return {
    effectiveMode,
    docked: false,
    dockWidth: clampedDockW,
    stageRect: { left: 0, top: 0, width: safeVw, height: safeVh },
  };
}

/**
 * Compute a valid even desktop resolution matching the current browser viewport
 * (swapping width/height when 90deg landscape fill is active), clamped to
 * [640..3840] x [480..2160].
 */
export function computeFitResolution(vw, vh, { rotated = false } = {}) {
  const rawW = rotated ? Number(vh) : Number(vw);
  const rawH = rotated ? Number(vw) : Number(vh);
  const clampedW = Math.max(MIN_DESK_W, Math.min(MAX_DESK_W, Number.isFinite(rawW) ? rawW : DEFAULT_DESK_W));
  const clampedH = Math.max(MIN_DESK_H, Math.min(MAX_DESK_H, Number.isFinite(rawH) ? rawH : DEFAULT_DESK_H));
  const width = Math.max(MIN_DESK_W, Math.floor(clampedW / 2) * 2);
  const height = Math.max(MIN_DESK_H, Math.floor(clampedH / 2) * 2);
  return { width, height, resolution: `${width}x${height}` };
}

/**
 * Compute exact screen layout, scale, clamped pan, and CSS transform for a desktop (deskW x deskH,
 * default 1920x1080) inside a viewport (vw x vh), supporting both normal orientation and forced 90deg
 * clockwise landscape fill with arbitrary zoom >= 1 and pan.
 */
export function computeViewportLayout({
  vw,
  vh,
  deskW = DEFAULT_DESK_W,
  deskH = DEFAULT_DESK_H,
  rotated = false,
  zoom = 1,
  panX = 0,
  panY = 0,
  originX = 0,
  originY = 0,
  topOffset = 0,
  leftOffset = 0,
  availW = null,
  availH = null,
  safeInsets = null,
}) {
  const safeVw = Math.max(1, Number(vw) || 1);
  const safeVh = Math.max(1, Number(vh) || 1);
  const safeOriginX = Number.isFinite(Number(originX)) ? Number(originX) : 0;
  const safeOriginY = Number.isFinite(Number(originY)) ? Number(originY) : 0;
  const insetTop = Math.max(0, Number(safeInsets?.top) || 0);
  const insetBottom = Math.max(0, Number(safeInsets?.bottom) || 0);
  const insetLeft = Math.max(0, Number(safeInsets?.left) || 0);
  const insetRight = Math.max(0, Number(safeInsets?.right) || 0);

  const safeTop = topOffset !== null && topOffset !== undefined && Number(topOffset) > 0
    ? Number(topOffset)
    : insetTop;
  const safeLeft = leftOffset !== null && leftOffset !== undefined && Number(leftOffset) > 0
    ? Number(leftOffset)
    : insetLeft;
  const safeAvailW = Math.max(
    1,
    availW !== null && availW !== undefined ? Number(availW) : safeVw - insetLeft - insetRight,
  );
  const safeAvailH = Math.max(
    1,
    availH !== null && availH !== undefined ? Number(availH) : safeVh - insetTop - insetBottom,
  );
  const safeZoom = Math.max(1, Math.min(4, Number(zoom) || 1));

  const baseScale = rotated
    ? Math.min(safeAvailH / deskW, safeAvailW / deskH)
    : Math.min(safeAvailW / deskW, safeAvailH / deskH);
  const scale = baseScale * safeZoom;

  const screenW = (rotated ? deskH : deskW) * scale;
  const screenH = (rotated ? deskW : deskH) * scale;

  const maxPanX = Math.max(0, (screenW - safeAvailW) / 2);
  const maxPanY = Math.max(0, (screenH - safeAvailH) / 2);
  const clampedPanX = Math.max(-maxPanX, Math.min(maxPanX, Number(panX) || 0));
  const clampedPanY = Math.max(-maxPanY, Math.min(maxPanY, Number(panY) || 0));

  const cx = safeLeft + safeAvailW / 2 + clampedPanX;
  const cy = safeTop + safeAvailH / 2 + clampedPanY;
  const localCx = cx - safeOriginX;
  const localCy = cy - safeOriginY;

  const left = cx - screenW / 2;
  const top = cy - screenH / 2;
  const right = cx + screenW / 2;
  const bottom = cy + screenH / 2;

  const cssTransform = rotated
    ? `translate(${cx}px, ${cy}px) rotate(90deg) scale(${scale}) translate(${-deskW / 2}px, ${-deskH / 2}px)`
    : `translate(${cx}px, ${cy}px) scale(${scale}) translate(${-deskW / 2}px, ${-deskH / 2}px)`;

  const stageCssTransform = rotated
    ? `translate(${localCx}px, ${localCy}px) rotate(90deg) scale(${scale}) translate(${-deskW / 2}px, ${-deskH / 2}px)`
    : `translate(${localCx}px, ${localCy}px) scale(${scale}) translate(${-deskW / 2}px, ${-deskH / 2}px)`;

  return {
    deskW,
    deskH,
    rotated: Boolean(rotated),
    baseScale,
    zoom: safeZoom,
    scale,
    screenW,
    screenH,
    panX: clampedPanX,
    panY: clampedPanY,
    maxPanX,
    maxPanY,
    originX: safeOriginX,
    originY: safeOriginY,
    cx,
    cy,
    localCx,
    localCy,
    safeArea: {
      top: insetTop,
      right: insetRight,
      bottom: insetBottom,
      left: insetLeft,
      availW: safeAvailW,
      availH: safeAvailH,
    },
    rect: { left, top, right, bottom, width: screenW, height: screenH },
    cssTransform,
    stageCssTransform,
  };
}

/**
 * Forward map desktop point (u, v) -> screen pixel (x, y).
 */
export function mapDesktopToClient(u, v, layout) {
  const du = u - layout.deskW / 2;
  const dv = v - layout.deskH / 2;
  if (layout.rotated) {
    return {
      x: layout.cx - dv * layout.scale,
      y: layout.cy + du * layout.scale,
    };
  }
  return {
    x: layout.cx + du * layout.scale,
    y: layout.cy + dv * layout.scale,
  };
}

/**
 * Inverse map screen pixel (clientX, clientY) -> clamped desktop integer coordinate { x, y },
 * or null if outside the rendered desktop canvas bounds.
 */
export function mapClientToDesktop(clientX, clientY, layout, { tolerancePx = 2 } = {}) {
  const { rect, cx, cy, scale, deskW, deskH, rotated } = layout;
  if (rect.width < 10 || rect.height < 10 || scale <= 0) return null;
  if (
    clientX < rect.left - tolerancePx ||
    clientY < rect.top - tolerancePx ||
    clientX > rect.right + tolerancePx ||
    clientY > rect.bottom + tolerancePx
  ) {
    return null;
  }
  let u;
  let v;
  if (rotated) {
    // Inverse of: x = cx - (v - H/2)*S, y = cy + (u - W/2)*S
    u = (clientY - cy) / scale + deskW / 2;
    v = -(clientX - cx) / scale + deskH / 2;
  } else {
    u = (clientX - cx) / scale + deskW / 2;
    v = (clientY - cy) / scale + deskH / 2;
  }
  return {
    x: Math.min(deskW - 1, Math.max(0, Math.round(u))),
    y: Math.min(deskH - 1, Math.max(0, Math.round(v))),
  };
}

const nz = (v) => (v === 0 ? 0 : v);

/**
 * Map a touch drag delta on screen (dsx = curX - lastX, dsy = curY - lastY) into desktop
 * content-following scroll delta { dx, dy } (positive dy scrolls webpage down).
 */
export function mapTouchDragToDesktopScroll(dsx, dsy, { rotated = false, multiplier = 2 } = {}) {
  if (rotated) {
    // Visual UP on 90deg CW rotated page is +x (right on phone), so dragging finger +x scrolls DOWN (+dy).
    // Visual LEFT on rotated page is -y (up on phone), so dragging finger -y scrolls RIGHT (+dx).
    return {
      dx: nz(-dsy * multiplier),
      dy: nz(dsx * multiplier),
    };
  }
  return {
    dx: nz(-dsx * multiplier),
    dy: nz(-dsy * multiplier),
  };
}

/**
 * Map a mouse wheel delta (deltaX, deltaY) in screen coords into desktop scroll delta.
 */
export function mapWheelToDesktopScroll(deltaX, deltaY, { rotated = false } = {}) {
  const clamp = (n) => nz(Math.max(-2000, Math.min(2000, n)));
  if (rotated) {
    return {
      dx: clamp(deltaY),
      dy: clamp(-deltaX),
    };
  }
  return {
    dx: clamp(deltaX),
    dy: clamp(deltaY),
  };
}

/**
 * Compute desktop-coordinate `top` offset (px inside #overlayCallouts) for centered top callouts
 * (`.skydive-callout.top`, including warning/handoff banners) so they avoid overlapping the fixed
 * `#hud` bar (expanded, wrapped, or collapsed) and top safe-area inset across viewports, letterbox
 * offsets, and zoom levels, while staying inside the desktop frame.
 */
export function computeTopCalloutTop({
  layout,
  hudRect = null,
  safeTop = 0,
  defaultTop = 14,
  gapPx = 10,
  maxCalloutWidth = 720,
  maxCalloutWidthRatio = 0.86,
} = {}) {
  const deskW = Math.max(1, Number(layout?.deskW) || DEFAULT_DESK_W);
  const deskH = Math.max(1, Number(layout?.deskH) || DEFAULT_DESK_H);
  const scale = Number(layout?.scale) || 0;
  const rectTop = Number(layout?.rect?.top) || 0;
  const baseTop = Math.max(0, Number(defaultTop) || 0);
  const gap = Math.max(0, Number(gapPx) || 0);
  const insetTop = Math.max(0, Number(safeTop) || 0);
  const maxTop = Math.max(baseTop, Math.round(deskH - 120));

  if (!layout || scale <= 0) {
    return Math.round(Math.min(maxTop, Math.max(baseTop, 60)));
  }
  if (layout.rotated) {
    // In 90deg CW landscape fill, the desktop top edge sits along the right viewport edge and the
    // callout is centered vertically along the long phone axis, clear of the top-right HUD.
    return Math.round(Math.min(maxTop, baseTop));
  }

  let minViewportTop = insetTop > 0 ? insetTop + gap : 0;
  const hudW = Number(hudRect?.width) || 0;
  const hudH = Number(hudRect?.height) || 0;
  if (hudRect && hudW > 0 && hudH > 0) {
    const hudLeft = Number(hudRect.left) || 0;
    const hudRight = Number(hudRect.right ?? hudLeft + hudW);
    const hudBottom = Number(hudRect.bottom ?? (Number(hudRect.top) || 0) + hudH);
    const hudTop = Number(hudRect.top ?? hudBottom - hudH);
    const calloutDesktopW = Math.min(deskW * maxCalloutWidthRatio, maxCalloutWidth);
    const halfScreenW = (calloutDesktopW * scale) / 2;
    const calloutLeft = layout.cx - halfScreenW;
    const calloutRight = layout.cx + halfScreenW;
    const calloutDefaultTop = Math.max(minViewportTop, rectTop + baseTop * scale);
    const calloutDefaultBottom = calloutDefaultTop + Math.max(36, 56 * scale);
    if (
      calloutRight + gap > hudLeft &&
      calloutLeft - gap < hudRight &&
      hudTop < calloutDefaultBottom + gap &&
      hudBottom + gap > calloutDefaultTop
    ) {
      minViewportTop = Math.max(minViewportTop, hudBottom + gap);
    }
  }

  const neededDesktopTop = minViewportTop > 0 ? Math.ceil((minViewportTop - rectTop) / scale) : baseTop;
  return Math.round(Math.max(baseTop, Math.min(maxTop, neededDesktopTop)));
}

/**
 * Clamp a floating panel (such as #hud or #voiceStrip) strictly inside its container bounds
 * while respecting safe-area insets and returning normalized [0..1] ratios for resize/collapse stability.
 */
export function clampFloatingPanelPosition({
  x = 0,
  y = 0,
  containerWidth = 0,
  containerHeight = 0,
  panelWidth = 0,
  panelHeight = 0,
  safeInsets = null,
  margin = 8,
} = {}) {
  const safeW = Math.max(0, Number(containerWidth) || 0);
  const safeH = Math.max(0, Number(containerHeight) || 0);
  const pW = Math.max(0, Number(panelWidth) || 0);
  const pH = Math.max(0, Number(panelHeight) || 0);
  const m = Math.max(0, Number(margin) || 0);
  const insetLeft = Math.max(0, Number(safeInsets?.left) || 0);
  const insetRight = Math.max(0, Number(safeInsets?.right) || 0);
  const insetTop = Math.max(0, Number(safeInsets?.top) || 0);
  const insetBottom = Math.max(0, Number(safeInsets?.bottom) || 0);

  const minLeft = insetLeft + m;
  const maxLeft = Math.max(minLeft, safeW - pW - insetRight - m);
  const minTop = insetTop + m;
  const maxTop = Math.max(minTop, safeH - pH - insetBottom - m);

  const rawX = Number.isFinite(Number(x)) ? Number(x) : minLeft;
  const rawY = Number.isFinite(Number(y)) ? Number(y) : minTop;
  const left = Math.round(Math.max(minLeft, Math.min(maxLeft, rawX)));
  const top = Math.round(Math.max(minTop, Math.min(maxTop, rawY)));
  const spanX = maxLeft - minLeft;
  const spanY = maxTop - minTop;
  const rx = spanX > 0 ? Math.max(0, Math.min(1, (left - minLeft) / spanX)) : 0;
  const ry = spanY > 0 ? Math.max(0, Math.min(1, (top - minTop) / spanY)) : 0;

  return { left, top, minLeft, maxLeft, minTop, maxTop, rx, ry };
}

/**
 * Project a saved normalized [0..1] floating panel anchor back into clamped container pixel coordinates.
 */
export function projectFloatingPanelAnchor({
  rx = 0,
  ry = 0,
  containerWidth = 0,
  containerHeight = 0,
  panelWidth = 0,
  panelHeight = 0,
  safeInsets = null,
  margin = 8,
} = {}) {
  const base = clampFloatingPanelPosition({
    x: 0,
    y: 0,
    containerWidth,
    containerHeight,
    panelWidth,
    panelHeight,
    safeInsets,
    margin,
  });
  const clampedRx = Math.max(0, Math.min(1, Number.isFinite(Number(rx)) ? Number(rx) : 0));
  const clampedRy = Math.max(0, Math.min(1, Number.isFinite(Number(ry)) ? Number(ry) : 0));
  return clampFloatingPanelPosition({
    x: base.minLeft + clampedRx * (base.maxLeft - base.minLeft),
    y: base.minTop + clampedRy * (base.maxTop - base.minTop),
    containerWidth,
    containerHeight,
    panelWidth,
    panelHeight,
    safeInsets,
    margin,
  });
}

/**
 * Detect MIME type of a 0x03 crisp still payload by magic bytes (PNG vs JPEG).
 */
export function detectStillMime(bytes) {
  if (
    bytes &&
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  return "image/jpeg";
}

/**
 * Race-free still-frame lock state machine shared by runtime/viewer.html and Node unit tests.
 * Keeps WebCodecs H.264 decoding continuously fed while skipping redundant yuv420p canvas draws
 * once a crisp still (PNG or 4:4:4 JPEG) for the current motion epoch has been painted, and uses
 * monotonic epochs + generations to prevent stale async createImageBitmap/VideoFrame callbacks
 * from overwriting newer live motion frames or vice versa.
 */
export function createStillLockState({ maxTrackedChunks = 128 } = {}) {
  let enabled = false;
  let motionEpoch = 0;
  let lockedEpoch = -1;
  let generation = 0;
  let format = "";
  let pendingMeta = null;
  let nextChunkToken = 0;
  const chunkEpochs = new Map();

  function clearLock() {
    lockedEpoch = -1;
    format = "";
    pendingMeta = null;
    generation += 1;
  }

  return {
    reset({ nextEnabled = false, nextMotionEpoch = 0 } = {}) {
      enabled = Boolean(nextEnabled);
      motionEpoch = Math.max(0, Number(nextMotionEpoch) || 0);
      nextChunkToken = 0;
      chunkEpochs.clear();
      clearLock();
    },
    onHello({ stillProtocol = 0, motionEpoch: srvEpoch, resetLock = false } = {}) {
      if (Number(stillProtocol) >= 2 || typeof srvEpoch === "number") {
        enabled = true;
      }
      const parsedEpoch = Math.max(0, Number(srvEpoch) || 0);
      if (resetLock) {
        motionEpoch = parsedEpoch;
        chunkEpochs.clear();
        clearLock();
      } else if (parsedEpoch > motionEpoch) {
        motionEpoch = parsedEpoch;
        if (lockedEpoch > 0 && lockedEpoch < motionEpoch) {
          clearLock();
        }
      }
    },
    onMotion(srvEpoch) {
      enabled = true;
      const parsedEpoch = Math.max(0, Number(srvEpoch) || 0);
      if (parsedEpoch > motionEpoch) {
        motionEpoch = parsedEpoch;
        clearLock();
        return true;
      }
      return false;
    },
    onLocalUnlock() {
      clearLock();
    },
    onStillMeta(meta) {
      enabled = true;
      const parsedEpoch = Math.max(0, Number(meta?.epoch) || 0);
      if (parsedEpoch > motionEpoch) {
        motionEpoch = parsedEpoch;
      }
      pendingMeta = {
        epoch: parsedEpoch || motionEpoch,
        format: String(meta?.format || ""),
      };
    },
    beginH264Chunk() {
      const token = ++nextChunkToken;
      chunkEpochs.set(token, motionEpoch);
      if (chunkEpochs.size > maxTrackedChunks) {
        const oldest = chunkEpochs.keys().next().value;
        chunkEpochs.delete(oldest);
      }
      return token;
    },
    shouldDrawVideoFrame(timestamp) {
      const frameEpoch = chunkEpochs.get(timestamp);
      chunkEpochs.delete(timestamp);
      if (!enabled || lockedEpoch <= 0 || typeof frameEpoch !== "number") {
        return true;
      }
      return frameEpoch > lockedEpoch;
    },
    shouldAcceptMjpeg() {
      return !enabled || lockedEpoch <= 0 || motionEpoch > lockedEpoch;
    },
    beginStillDecode(bytes) {
      const meta = pendingMeta;
      pendingMeta = null;
      const mime = detectStillMime(bytes);
      const epoch = meta?.epoch || motionEpoch;
      if (enabled && epoch > 0 && epoch < motionEpoch) {
        return null;
      }
      return {
        epoch,
        gen: generation,
        mime,
        format: mime === "image/png" ? "png" : "jpeg",
      };
    },
    commitStillDecode(ticket) {
      if (!ticket || ticket.gen !== generation) return false;
      if (enabled && ticket.epoch > 0 && ticket.epoch < motionEpoch) return false;
      format = ticket.format;
      if (enabled && ticket.epoch > 0) {
        lockedEpoch = ticket.epoch;
      }
      return true;
    },
    isLocked: () => enabled && lockedEpoch > 0 && lockedEpoch >= motionEpoch,
    isEnabled: () => enabled,
    getFormat: () => format,
    getGeneration: () => generation,
    getMotionEpoch: () => motionEpoch,
    getLockedEpoch: () => lockedEpoch,
  };
}
