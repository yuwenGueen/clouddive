import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  detectClientPlatform,
  formatPlatformShortcut,
  normalizeClipboardTextForCloud,
  resolveDesktopPaste,
  resolveDesktopShortcut,
} from "../runtime/viewer-math.mjs";
import {
  createClipboardWatcher,
  hashBuffer,
  hashClipboardText,
  normalizeClipboardLineEndings,
  parseX11TargetsList,
} from "../runtime/viewer-tools.mjs";
import { normalizeKeyChord } from "../runtime/x11-input.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

test("Windows vs macOS platform detection, line-ending normalization, and OS-aware shortcut mapping", () => {
  assert.equal(detectClientPlatform({ platform: "MacIntel" }), "mac");
  assert.equal(detectClientPlatform({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" }), "mac");
  assert.equal(detectClientPlatform({ platform: "Win32" }), "win");
  assert.equal(detectClientPlatform({ userAgentData: { platform: "Windows" } }), "win");
  assert.equal(detectClientPlatform({ platform: "Linux x86_64" }), "linux");

  assert.equal(formatPlatformShortcut("mac", "C"), "⌘+C");
  assert.equal(formatPlatformShortcut("win", "C"), "Ctrl+C");
  assert.equal(formatPlatformShortcut("linux", "V"), "Ctrl+V");

  // Windows CRLF -> Unix LF normalization for lossless Linux terminal/editor pasting
  assert.equal(normalizeClipboardTextForCloud("echo 1\r\necho 2\r\n"), "echo 1\necho 2\n");
  assert.equal(normalizeClipboardLineEndings("a\rb\r\nc"), "a\nb\nc");
  assert.deepEqual(resolveDesktopPaste("line1\r\nline2"), { action: "type", text: "line1\nline2" });
  assert.deepEqual(resolveDesktopPaste(""), { action: "hotkey", keys: "ctrl+v" });

  // Windows: OS Win key (metaKey) is NEVER hijacked as Ctrl; Ctrl editing & Ctrl+Insert work
  for (const key of ["c", "v", "l", "w", "a"]) {
    assert.equal(resolveDesktopShortcut({ metaKey: true, key }, { platform: "win" }), null);
  }
  assert.deepEqual(
    resolveDesktopShortcut({ ctrlKey: true, key: "Insert", code: "Insert" }, { platform: "win" }),
    { action: "hotkey", keys: "ctrl+Insert", copySyncHint: true },
  );
  const winCases = [
    [{ ctrlKey: true, key: "Backspace", code: "Backspace" }, "ctrl+BackSpace"],
    [{ ctrlKey: true, key: "Delete", code: "Delete" }, "ctrl+Delete"],
    [{ ctrlKey: true, key: "ArrowLeft", code: "ArrowLeft" }, "ctrl+Left"],
    [{ ctrlKey: true, shiftKey: true, key: "ArrowRight", code: "ArrowRight" }, "ctrl+shift+Right"],
    [{ ctrlKey: true, key: "Home", code: "Home" }, "ctrl+Home"],
    [{ ctrlKey: true, shiftKey: true, key: "End", code: "End" }, "ctrl+shift+End"],
  ];
  for (const [evt, expected] of winCases) {
    const out = resolveDesktopShortcut(evt, { platform: "win" });
    assert.deepEqual(out, { action: "hotkey", keys: expected });
    assert.equal(normalizeKeyChord(out.keys), expected);
  }

  // macOS: Option word editing & Cmd line/doc navigation map naturally to Linux X11
  const macCases = [
    [{ altKey: true, key: "Backspace", code: "Backspace" }, "ctrl+BackSpace"],
    [{ altKey: true, key: "Delete", code: "Delete" }, "ctrl+Delete"],
    [{ altKey: true, key: "ArrowLeft", code: "ArrowLeft" }, "ctrl+Left"],
    [{ altKey: true, shiftKey: true, key: "ArrowRight", code: "ArrowRight" }, "ctrl+shift+Right"],
    [{ metaKey: true, key: "ArrowLeft", code: "ArrowLeft" }, "Home"],
    [{ metaKey: true, shiftKey: true, key: "ArrowRight", code: "ArrowRight" }, "shift+End"],
    [{ metaKey: true, key: "ArrowUp", code: "ArrowUp" }, "ctrl+Home"],
    [{ metaKey: true, shiftKey: true, key: "ArrowDown", code: "ArrowDown" }, "ctrl+shift+End"],
  ];
  for (const [evt, expected] of macCases) {
    const out = resolveDesktopShortcut(evt, { platform: "mac" });
    assert.deepEqual(out, { action: "hotkey", keys: expected });
    assert.equal(normalizeKeyChord(out.keys), expected);
  }
});

test("createClipboardWatcher seeds silently, emits real cloud changes, and suppresses self-write echoes", async () => {
  let currentText = "stale-before-connect";
  const emitted = [];
  const watcher = createClipboardWatcher({
    intervalMs: 0, // deterministic manual polling
    readClipboard: async () => ({
      ok: true,
      text: currentText,
      bytes: Buffer.byteLength(currentText, "utf8"),
      truncated: false,
    }),
    onChange: (ev) => emitted.push(ev),
  });

  // Activate -> seeds initial clipboard without firing spurious toast
  watcher.setActive(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(emitted.length, 0);

  // Cloud app copies Chinese text -> emits once
  currentText = "云端复制的内容 123";
  await watcher.pollNow();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].text, "云端复制的内容 123");
  assert.equal(emitted[0].hash, hashClipboardText("云端复制的内容 123"));

  // Polling again with unchanged clipboard -> no duplicate event
  await watcher.pollNow();
  assert.equal(emitted.length, 1);

  // Self-write (e.g. local paste or Chinese IME typing via xclip) -> suppressed, zero echo!
  watcher.noteWritten("中文输入法上屏");
  currentText = "中文输入法上屏";
  await watcher.pollNow();
  assert.equal(emitted.length, 1);

  // Subsequent genuine cloud copy -> emits again
  currentText = "再次从云端复制";
  await watcher.pollNow();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].text, "再次从云端复制");

  watcher.close();
  assert.equal(watcher.isActive(), false);
});

test("parseX11TargetsList and createClipboardWatcher detect cloud image copies via TARGETS+TIMESTAMP with echo suppression", async () => {
  const chromeTargets = parseX11TargetsList("TIMESTAMP\nTARGETS\nimage/png\ntext/html\n");
  assert.ok(chromeTargets?.has("image/png"));
  assert.equal(parseX11TargetsList("hello world this is plain text"), null);

  let mode = "empty";
  let ts = "1001";
  let imgBuf = VALID_PNG;
  let readImageCalls = 0;
  const emitted = [];

  const watcher = createClipboardWatcher({
    intervalMs: 0,
    readClipboard: async () => ({ ok: true, text: "", bytes: 0, truncated: false }),
    readTargets: async () =>
      mode === "image"
        ? { ok: true, targets: new Set(["TIMESTAMP", "TARGETS", "image/png", "text/html"]) }
        : { ok: true, targets: new Set(["TARGETS", "UTF8_STRING"]) },
    readTimestamp: async () => ts,
    readImage: async () => {
      readImageCalls += 1;
      return {
        ok: true,
        empty: false,
        buffer: imgBuf,
        mime: "image/png",
        bytes: imgBuf.length,
        hash: hashBuffer(imgBuf),
      };
    },
    onChange: (ev) => emitted.push(ev),
  });

  watcher.setActive(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(emitted.length, 0);

  // Cloud Chrome "Copy Image" -> emits lightweight image event
  mode = "image";
  await watcher.pollNow();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, "image");
  assert.equal(emitted[0].mime, "image/png");
  assert.equal(emitted[0].hash, hashBuffer(VALID_PNG));
  assert.equal(readImageCalls, 1);

  // Unchanged X11 TIMESTAMP -> skips re-reading image bytes completely!
  await watcher.pollNow();
  assert.equal(readImageCalls, 1);
  assert.equal(emitted.length, 1);

  // Self-write from local screenshot paste -> suppressed, zero echo!
  const pastedPng = Buffer.concat([VALID_PNG, Buffer.from([1, 2, 3, 4])]);
  watcher.noteBinaryWrite(pastedPng);
  imgBuf = pastedPng;
  ts = "1002";
  await watcher.pollNow();
  assert.equal(emitted.length, 1);

  // Next genuine cloud image copy -> emits!
  const newCloudPng = Buffer.concat([VALID_PNG, Buffer.from([9, 8, 7, 6])]);
  imgBuf = newCloudPng;
  ts = "1003";
  await watcher.pollNow();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].hash, hashBuffer(newCloudPng));

  watcher.close();
});

async function findFreePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

test("server.mjs SSE broadcasts real-time clipboard updates, normalizes CRLF without echo, and supports /viewer/clipboard/image", async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-rt-clip-"));
  const stateDir = join(tmpRoot, "state");
  const runDir = join(tmpRoot, "run");
  const workDir = join(tmpRoot, "workspace");
  const binDir = join(tmpRoot, "bin");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");
  writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));

  const clipStore = join(tmpRoot, "clip.bin");
  const clipTargetsFile = join(tmpRoot, "clip-targets.txt");
  const clipTsFile = join(tmpRoot, "clip-ts.txt");
  const clipArgsLog = join(tmpRoot, "xclip-args.log");
  const xdotoolLog = join(tmpRoot, "xdotool.log");

  const fakeSession = join(tmpRoot, "fake-session.sh");
  writeFileSync(fakeSession, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(fakeSession, 0o755);

  const mockXclip = join(binDir, "mock-xclip.sh");
  writeFileSync(
    mockXclip,
    `#!/usr/bin/env bash
set -euo pipefail
printf "%s\\n" "$*" >> "${clipArgsLog}"
mode=""
target=""
prev=""
for a in "$@"; do
  if [ "$a" = "-o" ]; then mode="out"; fi
  if [ "$a" = "-i" ]; then mode="in"; fi
  if [ "$prev" = "-t" ]; then target="$a"; fi
  prev="$a"
done
if [ "$mode" = "in" ]; then
  cat > "${clipStore}"
  if [ -n "$target" ]; then
    printf "TIMESTAMP\\nTARGETS\\n%s\\n" "$target" > "${clipTargetsFile}"
  else
    printf "TIMESTAMP\\nTARGETS\\nUTF8_STRING\\n" > "${clipTargetsFile}"
  fi
  date +%s%N > "${clipTsFile}"
  exit 0
fi
if [ "$mode" = "out" ]; then
  if [ "$target" = "TARGETS" ]; then
    if [ -f "${clipTargetsFile}" ]; then cat "${clipTargetsFile}"; exit 0; fi
    exit 1
  fi
  if [ "$target" = "TIMESTAMP" ]; then
    if [ -f "${clipTsFile}" ]; then cat "${clipTsFile}"; exit 0; fi
    exit 1
  fi
  if [ ! -f "${clipStore}" ]; then
    echo "Error: target STRING not available" >&2
    exit 1
  fi
  cat "${clipStore}"
  exit 0
fi
exit 2
`,
    "utf8",
  );
  chmodSync(mockXclip, 0o755);

  const mockXdotool = join(binDir, "mock-xdotool.sh");
  writeFileSync(
    mockXdotool,
    `#!/usr/bin/env bash
printf "%s\\n" "$*" >> "${xdotoolLog}"
if [ "$1" = "getactivewindow" ]; then
  echo "Google-chrome"
fi
exit 0
`,
    "utf8",
  );
  chmodSync(mockXdotool, 0o755);

  const port = await findFreePort();
  const apiToken = "rt-clip-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_WORKSPACE: workDir,
      CLOUDDIVE_SESSION_SCRIPT: fakeSession,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_XCLIP_BIN: mockXclip,
      CLOUDDIVE_XDOTOOL_BIN: mockXdotool,
      CLOUDDIVE_CLIPBOARD_WATCH_MS: "150",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const base = `http://127.0.0.1:${port}`;
  const sseAbort = new AbortController();
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    const { ticket } = await (
      await fetch(`${base}/viewer-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}` },
      })
    ).json();
    assert.ok(ticket);

    // 1. Open SSE stream and collect clipboard events
    const sseClipEvents = [];
    const sseRes = await fetch(`${base}/viewer/events?ticket=${encodeURIComponent(ticket)}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const pumpSse = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const blocks = sseBuf.split("\n\n");
          sseBuf = blocks.pop() || "";
          for (const b of blocks) {
            const evMatch = /^event:\s*(\S+)/m.exec(b);
            const dataMatch = /^data:\s*(.+)$/m.exec(b);
            if (evMatch?.[1] === "clipboard" && dataMatch?.[1]) {
              sseClipEvents.push(JSON.parse(dataMatch[1]));
            }
          }
        }
      } catch {}
    })();

    // Wait until watcher completes its initial seed read before mutating X11 clipboard
    const seedDeadline = Date.now() + 3000;
    while (!existsSync(clipArgsLog) && Date.now() < seedDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sseClipEvents.length, 0);

    // 2. Simulate cloud app copying text directly to X11 clipboard -> SSE emits clipboard event!
    writeFileSync(clipStore, "来自云端Chrome的复制", "utf8");
    writeFileSync(clipTargetsFile, "TIMESTAMP\nTARGETS\nUTF8_STRING\n", "utf8");
    writeFileSync(clipTsFile, "10001\n", "utf8");
    const waitClipDeadline = Date.now() + 3000;
    while (sseClipEvents.length === 0 && Date.now() < waitClipDeadline) {
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(sseClipEvents.length, 1);
    assert.equal(sseClipEvents[0].kind, "text");
    assert.equal(sseClipEvents[0].text, "来自云端Chrome的复制");
    assert.equal(sseClipEvents[0].hash, hashClipboardText("来自云端Chrome的复制"));

    // 3. POST /viewer/clipboard with Windows CRLF + normalizeLineEndings:true -> stores LF and does NOT echo over SSE!
    const postRes = await fetch(`${base}/viewer/clipboard?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "win1\r\nwin2\r\n", paste: false, normalizeLineEndings: true }),
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.equal(readFileSync(clipStore, "utf8"), "win1\nwin2\n");
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(sseClipEvents.length, 1, "self-write via /viewer/clipboard must not bounce back over SSE");

    // 4. POST /viewer/clipboard/image auth, validation, PNG paste, and zero echo
    const unauthImg = await fetch(`${base}/viewer/clipboard/image`, { method: "POST", body: VALID_PNG });
    assert.equal(unauthImg.status, 401);
    const unauthGetImg = await fetch(`${base}/viewer/clipboard/image`);
    assert.equal(unauthGetImg.status, 401);

    const svgImg = await fetch(`${base}/viewer/clipboard/image?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "image/svg+xml" },
      body: "<svg><script>alert(1)</script></svg>",
    });
    assert.equal(svgImg.status, 415);

    const okImg = await fetch(`${base}/viewer/clipboard/image?ticket=${encodeURIComponent(ticket)}&paste=1`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: VALID_PNG,
    });
    assert.equal(okImg.status, 200);
    const okImgJson = await okImg.json();
    assert.equal(okImgJson.ok, true);
    assert.equal(okImgJson.mime, "image/png");
    assert.equal(okImgJson.pasted, true);
    assert.equal(okImgJson.pasteChord, "ctrl+v");
    assert.deepEqual(readFileSync(clipStore), VALID_PNG);
    assert.match(readFileSync(clipArgsLog, "utf8"), /-t image\/png/);
    assert.match(readFileSync(xdotoolLog, "utf8"), /key --clearmodifiers ctrl\+v/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(sseClipEvents.length, 1, "local image paste must not bounce back over SSE");

    // 5. Simulate cloud Chrome "Copy Image" -> SSE emits lightweight kind=image & GET /viewer/clipboard/image serves exact PNG!
    const cloudCopiedPng = Buffer.concat([VALID_PNG, Buffer.from([7, 7, 7, 7])]);
    writeFileSync(clipStore, cloudCopiedPng);
    writeFileSync(clipTargetsFile, "TIMESTAMP\nTARGETS\nimage/png\ntext/html\n", "utf8");
    writeFileSync(clipTsFile, "20002\n", "utf8");
    const waitImgDeadline = Date.now() + 3000;
    while (sseClipEvents.length < 2 && Date.now() < waitImgDeadline) {
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(sseClipEvents.length, 2);
    assert.equal(sseClipEvents[1].kind, "image");
    assert.equal(sseClipEvents[1].mime, "image/png");
    assert.equal(sseClipEvents[1].bytes, cloudCopiedPng.length);
    assert.equal(sseClipEvents[1].hash, hashBuffer(cloudCopiedPng));
    assert.equal("buffer" in sseClipEvents[1], false, "SSE payload must never carry raw binary buffer");

    const fetchedImg = await fetch(
      `${base}/viewer/clipboard/image?ticket=${encodeURIComponent(ticket)}&hash=${encodeURIComponent(sseClipEvents[1].hash)}`,
    );
    assert.equal(fetchedImg.status, 200);
    assert.equal(fetchedImg.headers.get("content-type"), "image/png");
    assert.equal(fetchedImg.headers.get("x-content-type-options"), "nosniff");
    assert.equal(fetchedImg.headers.get("content-security-policy"), "default-src 'none'");
    assert.equal(fetchedImg.headers.get("x-clipboard-hash"), sseClipEvents[1].hash);
    assert.deepEqual(Buffer.from(await fetchedImg.arrayBuffer()), cloudCopiedPng);

    sseAbort.abort();
    await pumpSse;
  } finally {
    sseAbort.abort();
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("viewer.html and viewer-drawer.mjs wire real-time clipboard sync with zero innerHTML", () => {
  const html = readFileSync(join(ROOT, "runtime", "viewer.html"), "utf8");
  const drawer = readFileSync(join(ROOT, "runtime", "viewer-drawer.mjs"), "utf8");
  assert.equal(html.includes("innerHTML"), false);
  assert.equal(drawer.includes("innerHTML"), false);
  assert.match(html, /addEventListener\("clipboard"/);
  assert.match(html, /\.\/clipboard\/image\?paste=1/);
  assert.match(html, /mirrorLocalTextToCloud/);
  assert.match(html, /flushPendingCloudClipboard/);
  assert.match(html, /syncLocalClipboardToCloudOnFocus/);
  assert.match(html, /id="drawerClipAutoSyncToggle"/);
  assert.match(html, /id="drawerClipAutoPushToggle"/);
  assert.match(html, /id="drawerClipImageCard"/);
  assert.match(html, /id="drawerClipCopyImgBtn"/);
  assert.match(drawer, /new ClipboardItem/);
});
