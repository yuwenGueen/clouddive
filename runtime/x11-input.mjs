#!/usr/bin/env node
// Clean-room pure Node.js X11 input bridge for CloudDive.
// Encapsulates xdotool & xclip directly inside the Node gateway to drive BOTH:
//   1. WSS /viewer/input (human browser/mobile interactive input with per-message ACKs)
//   2. POST /desktop pointer & keyboard actions (click, double_click, right_click, move, drag, scroll, type, key, hotkey)

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { buildPrivilegeDropCommand } from "./desktop-env.mjs";
import { decodeWsFrames, encodeWsFrame } from "./stream.mjs";

const execFileAsync = promisify(execFile);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const KEYSYM_ALIASES = Object.freeze({
  enter: "Return",
  return: "Return",
  backspace: "BackSpace",
  bs: "BackSpace",
  tab: "Tab",
  esc: "Escape",
  escape: "Escape",
  space: "space",
  " ": "space",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  page_up: "Page_Up",
  pgup: "Page_Up",
  pagedown: "Page_Down",
  page_down: "Page_Down",
  pgdn: "Page_Down",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
  meta: "super",
  cmd: "super",
  command: "super",
  super: "super",
  win: "super",
  plus: "plus",
  minus: "minus",
});

const SAFE_KEYSYM_RE = /^[A-Za-z0-9_]{1,40}$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;
const MOUSE_BUTTON_CODES = Object.freeze({ left: "1", middle: "2", right: "3" });

export function normalizeKeyToken(raw) {
  const token = String(raw ?? "").trim();
  if (!token) throw new Error("Empty key token.");
  const lower = token.toLowerCase();
  if (KEYSYM_ALIASES[lower]) return KEYSYM_ALIASES[lower];
  if (/^f([1-9]|1[0-2])$/i.test(token)) return token.toUpperCase();
  if (token.length === 1 && /^[a-zA-Z0-9]$/.test(token)) return token;
  if (SAFE_KEYSYM_RE.test(token)) return token;
  throw new Error(`Unsupported X11 key token: '${token}'`);
}

export function normalizeKeyChord(raw) {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("Key chord cannot be empty.");
  const parts = text.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 5) {
    throw new Error(`Invalid key chord: '${text}'`);
  }
  return parts.map(normalizeKeyToken).join("+");
}

export function clampPoint(x, y, width = 1920, height = 1080) {
  const nx = Math.round(Number(x));
  const ny = Math.round(Number(y));
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
    throw new Error("Coordinates x and y must be finite numbers.");
  }
  return {
    x: Math.max(0, Math.min(width - 1, nx)),
    y: Math.max(0, Math.min(height - 1, ny)),
  };
}

export function computeWheelPlan({ dx = 0, dy = 0, direction = null, amount = null } = {}) {
  const ops = [];
  if (direction) {
    const ticks = Math.max(1, Math.min(25, Math.round(Number(amount) || 5)));
    const dir = String(direction).toLowerCase();
    if (dir === "up") ops.push({ button: "4", ticks });
    else if (dir === "down") ops.push({ button: "5", ticks });
    else if (dir === "left") ops.push({ button: "6", ticks });
    else if (dir === "right") ops.push({ button: "7", ticks });
    else throw new Error(`Unknown scroll direction '${direction}'.`);
    return ops;
  }

  const numDy = Number(dy) || 0;
  const numDx = Number(dx) || 0;
  if (Math.abs(numDy) > 0) {
    const ticks = Math.max(1, Math.min(18, Math.round(Math.abs(numDy) / 40)));
    ops.push({ button: numDy > 0 ? "5" : "4", ticks });
  }
  if (Math.abs(numDx) > 0) {
    const ticks = Math.max(1, Math.min(18, Math.round(Math.abs(numDx) / 40)));
    ops.push({ button: numDx > 0 ? "7" : "6", ticks });
  }
  return ops;
}

export const X11_INPUT_ACTIONS = Object.freeze(
  new Set([
    "click",
    "double_click",
    "right_click",
    "mouse_down",
    "mouse_up",
    "move",
    "drag",
    "scroll",
    "type",
    "key",
    "hotkey",
  ]),
);

export function createX11InputBridge({
  display = process.env.DISPLAY || ":99",
  env = process.env,
  width = 1920,
  height = 1080,
  xdotoolBin = process.env.CLOUDDIVE_XDOTOOL_BIN || "xdotool",
  xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
  privilegeDrop = null,
  controlHub = null,
  onActivity = null,
  onClipboardWrite = null,
  ensureDisplayReady = null,
  execRunner = null,
  clipboardRunner = null,
  clipboardPasteSettleMs = 60,
  humanPacing = false,
} = {}) {
  const settleMs = Number.isFinite(clipboardPasteSettleMs)
    ? Math.max(0, Math.min(500, clipboardPasteSettleMs)) : 60;
  const activeSockets = new Set();
  const socketHeldButtons = new Map();
  const baseEnv = { ...env, DISPLAY: display };
  let curWidth = Math.max(1, Math.round(Number(width) || 1920));
  let curHeight = Math.max(1, Math.round(Number(height) || 1080));
  let serialQueue = Promise.resolve();

  function normalizeMouseButtonName(raw) {
    const name = String(raw || "left").trim().toLowerCase();
    return Object.hasOwn(MOUSE_BUTTON_CODES, name) ? name : "left";
  }

  const runXdotool = async (args) => {
    const wrapped = buildPrivilegeDropCommand(xdotoolBin, args, privilegeDrop);
    const runEnv = { ...baseEnv, ...wrapped.envOverrides };
    if (execRunner) {
      return execRunner(wrapped.command, wrapped.args, { env: runEnv, timeout: 10_000 });
    }
    const { stdout } = await execFileAsync(wrapped.command, wrapped.args, {
      env: runEnv,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    return stdout || "";
  };

  const writeClipboard = async (text) => {
    try { onClipboardWrite?.(text); } catch {}
    const wrapped = buildPrivilegeDropCommand(xclipBin, ["-selection", "clipboard", "-in"], privilegeDrop);
    const runEnv = { ...baseEnv, ...wrapped.envOverrides };
    if (clipboardRunner) {
      await clipboardRunner(text, { env: runEnv });
      return;
    }
    await new Promise((resolve, reject) => {
      const child = spawn(wrapped.command, wrapped.args, {
        env: runEnv,
        stdio: ["pipe", "ignore", "pipe"],
      });
      let errText = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error("xclip timed out"));
      }, 3000);
      child.stderr.on("data", (d) => { errText += d.toString(); });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdin.on("error", () => {}); // A failed xclip can close stdin early.
      // The forked selection owner may keep stderr open long after xclip exits.
      child.on("exit", (code) => {
        clearTimeout(timer);
        child.stderr.destroy();
        if (code === 0) resolve();
        else reject(new Error(errText.trim() || `xclip exited ${code}`));
      });
      child.stdin.end(Buffer.from(text, "utf8"));
    });
  };

  const detectTerminalFocus = async () => {
    try {
      const out = await runXdotool(["getactivewindow", "getwindowclassname"]);
      return /terminal|xterm|urxvt|alacritty|kitty|konsole/i.test(String(out || ""));
    } catch {
      return false;
    }
  };

  const typeUtf8Text = async (text) => {
    if (!text) return;
    const keyDelay = humanPacing ? "18" : "4";
    if (PRINTABLE_ASCII_RE.test(text) && text.length <= 240) {
      await runXdotool(["type", "--clearmodifiers", "--delay", keyDelay, "--", text]);
      return;
    }
    // Non-ASCII (e.g., Chinese IME) or multiline text: paste via X11 clipboard for lossless UTF-8 delivery.
    try {
      await writeClipboard(text);
      const isTerm = await detectTerminalFocus();
      const pasteChord = isTerm ? "ctrl+shift+v" : "ctrl+v";
      await runXdotool(["key", "--clearmodifiers", pasteChord]);
      // X11 delivers selection requests asynchronously. Keep the serial queue
      // occupied until the target has had time to fetch this clipboard value.
      if (settleMs) await new Promise((resolve) => setTimeout(resolve, settleMs));
    } catch {
      await runXdotool(["type", "--clearmodifiers", "--delay", "10", "--", text]);
    }
  };

  const executeUnlocked = async (payload) => {
    const action = String(payload?.action || "").trim().toLowerCase();
    if (!X11_INPUT_ACTIONS.has(action)) {
      throw new Error(`Unsupported X11 input action '${action}'.`);
    }

    if (action === "click" || action === "double_click" || action === "right_click") {
      const pt = clampPoint(payload.x, payload.y, curWidth, curHeight);
      const btn =
        action === "right_click"
          ? "3"
          : MOUSE_BUTTON_CODES[normalizeMouseButtonName(payload.button)] || "1";
      if (action === "double_click") {
        await runXdotool(["mousemove", String(pt.x), String(pt.y), "click", "--repeat", "2", "--delay", "60", btn]);
      } else {
        await runXdotool(["mousemove", String(pt.x), String(pt.y), "click", btn]);
      }
      return { ok: true, action, x: pt.x, y: pt.y };
    }

    if (action === "mouse_down" || action === "mouse_up") {
      const btnName = normalizeMouseButtonName(payload.button);
      const btn = MOUSE_BUTTON_CODES[btnName] || "1";
      const hasCoord =
        payload.x !== undefined &&
        payload.x !== null &&
        payload.y !== undefined &&
        payload.y !== null;
      const pt = hasCoord ? clampPoint(payload.x, payload.y, curWidth, curHeight) : null;
      const op = action === "mouse_down" ? "mousedown" : "mouseup";
      const argv = pt ? ["mousemove", String(pt.x), String(pt.y), op, btn] : [op, btn];
      await runXdotool(argv);
      return { ok: true, action, button: btnName, ...(pt || {}) };
    }

    if (action === "move") {
      const pt = clampPoint(payload.x, payload.y, curWidth, curHeight);
      await runXdotool(["mousemove", String(pt.x), String(pt.y)]);
      return { ok: true, action, x: pt.x, y: pt.y };
    }

    if (action === "drag") {
      const start = clampPoint(
        payload.from_x ?? payload.fromX ?? payload.x,
        payload.from_y ?? payload.fromY ?? payload.y,
        curWidth,
        curHeight,
      );
      const end = clampPoint(payload.to_x ?? payload.toX, payload.to_y ?? payload.toY, curWidth, curHeight);
      const btn = MOUSE_BUTTON_CODES[String(payload.button || "left").toLowerCase()] || "1";
      await runXdotool([
        "mousemove", String(start.x), String(start.y),
        "mousedown", btn,
        "mousemove", String(end.x), String(end.y),
        "mouseup", btn,
      ]);
      return { ok: true, action, from: start, to: end };
    }

    if (action === "scroll") {
      const hasCoord = payload.x !== undefined && payload.y !== undefined;
      const pt = hasCoord ? clampPoint(payload.x, payload.y, curWidth, curHeight) : null;
      const plan = computeWheelPlan({
        dx: payload.dx,
        dy: payload.dy,
        direction: payload.direction,
        amount: payload.amount,
      });
      const argv = [];
      if (pt) {
        argv.push("mousemove", String(pt.x), String(pt.y));
      }
      for (const step of plan) {
        argv.push("click", "--repeat", String(step.ticks), "--delay", "12", step.button);
      }
      if (argv.length > 0) {
        await runXdotool(argv);
      }
      return { ok: true, action, ...(pt || {}), steps: plan.length };
    }

    if (action === "key" || action === "hotkey") {
      const rawKey = payload.keys ?? payload.key;
      const chord = normalizeKeyChord(rawKey);
      await runXdotool(["key", "--clearmodifiers", chord]);
      return { ok: true, action, keys: chord };
    }

    // type
    const text = String(payload.value ?? payload.content ?? payload.text ?? "");
    if (text.length > 0) {
      await typeUtf8Text(text);
    }
    if (payload.submit === true) {
      await runXdotool(["key", "--clearmodifiers", "Return"]);
    }
    return { ok: true, action: "type", length: text.length, submitted: Boolean(payload.submit) };
  };

  function runBeforeExecute(beforeExecute) {
    if (typeof beforeExecute !== "function") return;
    const gate = beforeExecute();
    if (gate && gate.allowed === false) {
      const err = new Error(gate.error || "Desktop action interrupted by human takeover.");
      err.handoff = true;
      err.exitCode = gate.exitCode || 125;
      err.httpStatus = gate.status || 409;
      throw err;
    }
  }

  function performAction(payload, { beforeExecute = null } = {}) {
    const task = serialQueue.then(() => {
      runBeforeExecute(beforeExecute);
      return executeUnlocked(payload);
    });
    serialQueue = task.catch(() => {});
    return task;
  }

  function pasteFromClipboard({ beforeExecute = null } = {}) {
    const task = serialQueue.then(async () => {
      runBeforeExecute(beforeExecute);
      const isTerm = await detectTerminalFocus();
      const pasteChord = isTerm ? "ctrl+shift+v" : "ctrl+v";
      await runXdotool(["key", "--clearmodifiers", pasteChord]);
      return { ok: true, pasteChord };
    });
    serialQueue = task.catch(() => {});
    return task;
  }

  function releaseHeldButtons(heldSet) {
    if (!heldSet || heldSet.size === 0) return Promise.resolve();
    const buttons = [...heldSet];
    heldSet.clear();
    const tasks = buttons.map((button) =>
      performAction({ action: "mouse_up", button }).catch(() => {}),
    );
    return Promise.all(tasks).then(() => {});
  }

  function releaseAllHeldButtons() {
    const tasks = [];
    for (const heldSet of socketHeldButtons.values()) {
      if (heldSet.size > 0) {
        tasks.push(releaseHeldButtons(heldSet));
      }
    }
    return Promise.all(tasks).then(() => {});
  }

  if (controlHub && typeof controlHub.on === "function") {
    controlHub.on("control", (payload) => {
      if (payload && payload.userControl === false) {
        void releaseAllHeldButtons();
      }
    });
  }

  async function handleWebSocketUpgrade(req, socket, head) {
    const wsKey = req.headers["sec-websocket-key"];
    if (!wsKey) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }

    if (typeof ensureDisplayReady === "function") {
      try {
        await ensureDisplayReady();
      } catch {
        socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        return;
      }
    }

    const accept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);

    let closed = false;
    let rxBuf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    const heldButtons = new Set();

    const sendAck = (obj) => {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), "utf8")));
      } catch {
        teardown();
      }
    };

    const teardown = () => {
      if (closed) return;
      closed = true;
      activeSockets.delete(socket);
      socketHeldButtons.delete(socket);
      void releaseHeldButtons(heldButtons);
      try { socket.destroy(); } catch {}
    };

    activeSockets.add(socket);
    socketHeldButtons.set(socket, heldButtons);

    const handleFramePayload = async (buf) => {
      let msg;
      try {
        msg = JSON.parse(buf.toString("utf8"));
      } catch {
        sendAck({ id: null, ok: false, error: "invalid_json" });
        return;
      }

      const id = msg.id ?? null;
      if (controlHub && !controlHub.isUserControl()) {
        sendAck({ id, ok: false, error: "control_not_owned_by_user" });
        return;
      }

      controlHub?.touchUserInput?.();
      controlHub?.touchActivity?.();
      onActivity?.();

      const act = String(msg?.action || "").trim().toLowerCase();
      const btnName = normalizeMouseButtonName(msg?.button);
      if (act === "mouse_down") {
        heldButtons.add(btnName);
      } else if (act === "mouse_up") {
        heldButtons.delete(btnName);
      }

      try {
        await performAction(msg);
        sendAck({ id, ok: true });
      } catch (err) {
        if (act === "mouse_down" && !closed) {
          heldButtons.delete(btnName);
        }
        sendAck({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    };

    const drainFrames = () => {
      if (!rxBuf.length) return;
      const { frames, remaining } = decodeWsFrames(rxBuf);
      rxBuf = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x08) {
          teardown();
          return;
        }
        if (frame.opcode === 0x09) {
          try { socket.write(encodeWsFrame(0x0a, frame.payload)); } catch { teardown(); }
          continue;
        }
        if (frame.opcode === 0x01 || frame.opcode === 0x02) {
          void handleFramePayload(frame.payload);
        }
      }
    };

    drainFrames();
    socket.on("data", (chunk) => {
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
      drainFrames();
    });
    socket.on("close", teardown);
    socket.on("error", teardown);
  }

  function close() {
    void releaseAllHeldButtons();
    for (const sock of [...activeSockets]) {
      try { sock.destroy(); } catch {}
    }
    activeSockets.clear();
    socketHeldButtons.clear();
  }

  function setResolution(nextWidth, nextHeight) {
    const nw = Math.round(Number(nextWidth));
    const nh = Math.round(Number(nextHeight));
    if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw < 1 || nh < 1) return;
    curWidth = nw;
    curHeight = nh;
  }

  function getResolution() {
    return { width: curWidth, height: curHeight };
  }

  return {
    performAction,
    pasteFromClipboard,
    releaseAllHeldButtons,
    handleWebSocketUpgrade,
    activeConnections: () => activeSockets.size,
    setResolution,
    getResolution,
    close,
  };
}
