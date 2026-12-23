#!/usr/bin/env node
// Unit & integration tests for Wave 1 backend features:
//   1. Bidirectional clipboard sync: GET/POST /viewer/clipboard & Bearer GET/POST /clipboard
//      (viewerAuthorized + Bearer auth, env-policy secret stripping, empty/no-owner -> {ok:true,text:"",bytes:0},
//       UTF-8 roundtrip, activity renewal, paste:true xdotool ctrl+v, 413 size limit, UTF-8 safe truncation,
//       xsel fallback on xclip ENOENT, short timeout -> 504)
//   2. Sandboxed Web File Manager actions:
//      POST /viewer/files/mkdir, POST /viewer/files/rename, DELETE /viewer/files, GET /viewer/files/preview
//      (strict realpath sandbox, workspace root & .clouddive protection, symlink escape 403,
//       text 256 KiB UTF-8 truncation, raster image streaming + nosniff/no-store/CSP, SVG/HTML XSS protection)

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { readX11Clipboard, truncateUtf8Buffer, writeX11Clipboard } from "../runtime/viewer-tools.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-clip-files-"));
const stateDir = join(tmpRoot, "state");
const runDir = join(tmpRoot, "run");
const workDir = join(tmpRoot, "workspace");
const outsideDir = join(tmpRoot, "outside");
const binDir = join(tmpRoot, "bin");

mkdirSync(stateDir, { recursive: true });
mkdirSync(runDir, { recursive: true });
mkdirSync(join(workDir, "downloads"), { recursive: true });
mkdirSync(join(workDir, "docs"), { recursive: true });
mkdirSync(join(workDir, ".clouddive", "config"), { recursive: true });
mkdirSync(outsideDir, { recursive: true });
mkdirSync(binDir, { recursive: true });

writeFileSync(join(stateDir, "ready"), "");
writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));
writeFileSync(join(workDir, "docs", "note.md"), "# Hello\nLine 2\n", "utf8");
writeFileSync(join(workDir, ".clouddive", "packages.txt"), "apt:jq\n", "utf8");
writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE-SECRET-DATA", "utf8");

symlinkSync(outsideDir, join(workDir, "escape-dir-link"));
symlinkSync(join(outsideDir, "secret.txt"), join(workDir, "downloads", "escape-file-link.txt"));
symlinkSync(join(workDir, "docs", "note.md"), join(workDir, "downloads", "safe-internal-link.md"));

// Valid minimal PNG, JPEG, GIF, WebP headers + spoofed PNG + XSS SVG + binary blob
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const VALID_WEBP = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "binary");

writeFileSync(join(workDir, "docs", "sample.png"), VALID_PNG);
writeFileSync(join(workDir, "docs", "sample.jpg"), VALID_JPEG);
writeFileSync(join(workDir, "docs", "sample.gif"), VALID_GIF);
writeFileSync(join(workDir, "docs", "sample.webp"), VALID_WEBP);
writeFileSync(join(workDir, "docs", "xss.svg"), '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>', "utf8");
writeFileSync(join(workDir, "docs", "page.html"), "<html><body><script>alert(1)</script></body></html>", "utf8");
writeFileSync(join(workDir, "docs", "spoofed.png"), "<html><script>alert('not-a-png')</script></html>", "utf8");
writeFileSync(join(workDir, "docs", "raw.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0x00, 0x09]));
// Large UTF-8 file (> 256 KiB) made of 3-byte CJK chars to test clean boundary truncation
writeFileSync(join(workDir, "docs", "large-utf8.txt"), "中".repeat(100_000), "utf8");

// Mock clipboard storage & env/command audit files
const clipStore = join(tmpRoot, "clip-store.bin");
const clipEnvLog = join(tmpRoot, "clip-env.log");
const xdotoolLog = join(tmpRoot, "xdotool.log");

const mockXclip = join(binDir, "mock-xclip.sh");
writeFileSync(
  mockXclip,
  `#!/usr/bin/env bash
set -euo pipefail
printf "DISPLAY=%s|API=%s|CNB=%s|GH=%s|OAI=%s|QWEN=%s\\n" \
  "\${DISPLAY:-}" "\${CLOUDDIVE_API_TOKEN:-}" "\${CNB_TOKEN:-}" "\${GITHUB_TOKEN:-}" \
  "\${OPENAI_API_KEY:-}" "\${DASHSCOPE_API_KEY:-}" >> "${clipEnvLog}"
mode=""
for a in "$@"; do
  if [ "$a" = "-o" ]; then mode="out"; fi
  if [ "$a" = "-i" ]; then mode="in"; fi
done
if [ "$mode" = "in" ]; then
  cat > "${clipStore}"
  exit 0
fi
if [ "$mode" = "out" ]; then
  if [ ! -f "${clipStore}" ]; then
    echo "Error: target STRING not available" >&2
    exit 1
  fi
  cat "${clipStore}"
  exit 0
fi
echo "unknown args" >&2
exit 2
`,
  "utf8",
);
chmodSync(mockXclip, 0o755);

const mockXsel = join(binDir, "mock-xsel.sh");
writeFileSync(
  mockXsel,
  `#!/usr/bin/env bash
set -euo pipefail
for a in "$@"; do
  if [ "$a" = "--input" ]; then
    cat > "${clipStore}"
    exit 0
  fi
  if [ "$a" = "--output" ]; then
    if [ ! -f "${clipStore}" ]; then
      exit 1
    fi
    cat "${clipStore}"
    exit 0
  fi
done
exit 2
`,
  "utf8",
);
chmodSync(mockXsel, 0o755);

const mockSlowXclip = join(binDir, "mock-slow-xclip.sh");
writeFileSync(mockSlowXclip, "#!/usr/bin/env bash\nsleep 5\n", "utf8");
chmodSync(mockSlowXclip, 0o755);

const mockXdotool = join(binDir, "mock-xdotool.sh");
writeFileSync(
  mockXdotool,
  `#!/usr/bin/env bash
printf "%s\\n" "$*" >> "${xdotoolLog}"
if [ "\${1:-}" = "getactivewindow" ]; then
  echo "Google-chrome"
fi
exit 0
`,
  "utf8",
);
chmodSync(mockXdotool, 0o755);

const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));

const apiToken = "wave1-clip-files-token-0123456789abcd";
const child = spawn(process.execPath, [SERVER_SCRIPT], {
  env: {
    ...process.env,
    DISPLAY: ":99",
    CLOUDDIVE_HOST: "127.0.0.1",
    CLOUDDIVE_PORT: String(port),
    CLOUDDIVE_STATE_DIR: stateDir,
    CLOUDDIVE_RUN_DIR: runDir,
    CLOUDDIVE_CWD: workDir,
    CLOUDDIVE_SESSION_SCRIPT: join(tmpRoot, "no-session.sh"),
    CLOUDDIVE_API_TOKEN: apiToken,
    CNB_TOKEN: "cnb-secret-strip-clip",
    GITHUB_TOKEN: "gh-secret-strip-clip",
    OPENAI_API_KEY: "oai-secret-strip-clip",
    DASHSCOPE_API_KEY: "qwen-secret-strip-clip",
    CLOUDDIVE_XCLIP_BIN: mockXclip,
    CLOUDDIVE_XSEL_BIN: mockXsel,
    CLOUDDIVE_XDOTOOL_BIN: mockXdotool,
    CLOUDDIVE_CLIPBOARD_MAX_BYTES: "4096",
    CLOUDDIVE_EPHEMERAL: "1",
    CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

const base = `http://127.0.0.1:${port}`;
const bearerHeaders = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

try {
  // 0. Pure UTF-8 boundary truncation unit check
  const trunc = truncateUtf8Buffer(Buffer.from("中a😀文", "utf8"), 5);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.text, "中a");
  assert.equal(trunc.text.includes("\uFFFD"), false);

  // Pure xsel fallback + timeout checks
  rmSync(clipStore, { force: true });
  const emptyXsel = await readX11Clipboard({
    env: { PATH: process.env.PATH },
    display: ":99",
    xclipBin: join(binDir, "nonexistent-xclip"),
    xselBin: mockXsel,
  });
  assert.deepEqual(emptyXsel, { ok: true, text: "", bytes: 0, truncated: false });
  await writeX11Clipboard("xsel-fallback-你好", {
    env: { PATH: process.env.PATH },
    display: ":99",
    xclipBin: join(binDir, "nonexistent-xclip"),
    xselBin: mockXsel,
  });
  const readXsel = await readX11Clipboard({
    env: { PATH: process.env.PATH },
    display: ":99",
    xclipBin: join(binDir, "nonexistent-xclip"),
    xselBin: mockXsel,
  });
  assert.equal(readXsel.ok, true);
  assert.equal(readXsel.text, "xsel-fallback-你好");
  await assert.rejects(
    () =>
      readX11Clipboard({
        env: { PATH: process.env.PATH },
        display: ":99",
        timeoutMs: 300,
        xclipBin: mockSlowXclip,
        xselBin: mockXsel,
      }),
    (err) => err?.statusCode === 504,
  );
  rmSync(clipStore, { force: true });

  // Wait for gateway readiness
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }

  // -------------------------------------------------------------------------
  // 1. Strict 401 when unauthenticated on all new endpoints
  // -------------------------------------------------------------------------
  assert.equal((await fetch(`${base}/viewer/clipboard`)).status, 401);
  assert.equal((await fetch(`${base}/viewer/clipboard`, { method: "POST", body: '{"text":"a"}' })).status, 401);
  assert.equal((await fetch(`${base}/clipboard`)).status, 401);
  assert.equal((await fetch(`${base}/clipboard`, { method: "POST", body: '{"text":"a"}' })).status, 401);
  assert.equal((await fetch(`${base}/viewer/files/mkdir`, { method: "POST", body: '{"name":"x"}' })).status, 401);
  assert.equal((await fetch(`${base}/viewer/files/rename`, { method: "POST", body: '{"path":"docs/note.md","newName":"a.md"}' })).status, 401);
  assert.equal((await fetch(`${base}/viewer/files?path=docs/note.md`, { method: "DELETE" })).status, 401);
  assert.equal((await fetch(`${base}/viewer/files/preview?path=docs/note.md`)).status, 401);

  // Mint HMAC viewer cookie
  const ticketResp = await fetch(`${base}/viewer-ticket`, { method: "POST", headers: bearerHeaders }).then((r) => r.json());
  const redir = await fetch(`${base}/viewer?ticket=${encodeURIComponent(ticketResp.ticket)}`, { redirect: "manual" });
  const cookiePair = (redir.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookiePair.startsWith("clouddive_viewer="));
  const viewerCookie = { cookie: cookiePair };
  const viewerJsonHeaders = { ...viewerCookie, "content-type": "application/json" };

  // /clipboard is Bearer-only (viewer cookie must NOT unlock Bearer routes)
  assert.equal((await fetch(`${base}/clipboard`, { headers: viewerCookie })).status, 401);

  // -------------------------------------------------------------------------
  // 2. Bidirectional Clipboard Sync (/viewer/clipboard & /clipboard)
  // -------------------------------------------------------------------------
  // Empty / no owner returns 200 { ok: true, text: "", bytes: 0 }, NOT 500
  const clipEmpty = await fetch(`${base}/viewer/clipboard`, { headers: viewerCookie });
  assert.equal(clipEmpty.status, 200);
  assert.deepEqual(await clipEmpty.json(), { ok: true, text: "", bytes: 0, truncated: false });

  // Wait briefly, then write clipboard and verify activity renewal + UTF-8 roundtrip
  await new Promise((r) => setTimeout(r, 300));
  const beforeClipState = await fetch(`${base}/viewer/state`, { headers: viewerCookie }).then((r) => r.json());
  assert.ok(beforeClipState.idleMs >= 200);

  const sampleText = "CloudDive 剪贴板同步 🚀\n第二行测试";
  const clipWrite = await fetch(`${base}/viewer/clipboard`, {
    method: "POST",
    headers: viewerJsonHeaders,
    body: JSON.stringify({ text: sampleText }),
  });
  assert.equal(clipWrite.status, 200);
  const clipWriteJson = await clipWrite.json();
  assert.equal(clipWriteJson.ok, true);
  assert.equal(clipWriteJson.bytes, Buffer.byteLength(sampleText, "utf8"));
  assert.equal(clipWriteJson.pasted, false);

  const afterClipState = await fetch(`${base}/viewer/state`, { headers: viewerCookie }).then((r) => r.json());
  assert.ok(afterClipState.idleMs < beforeClipState.idleMs, "Clipboard write must renew idle activity");

  const clipRead = await fetch(`${base}/viewer/clipboard`, { headers: viewerCookie }).then((r) => r.json());
  assert.equal(clipRead.ok, true);
  assert.equal(clipRead.text, sampleText);
  assert.equal(clipRead.bytes, Buffer.byteLength(sampleText, "utf8"));
  assert.equal(clipRead.truncated, false);

  // Verify write + paste: true triggers xdotool ctrl+v
  const clipPaste = await fetch(`${base}/viewer/clipboard`, {
    method: "POST",
    headers: viewerJsonHeaders,
    body: JSON.stringify({ text: "paste-me", paste: true }),
  }).then((r) => r.json());
  assert.equal(clipPaste.ok, true);
  assert.equal(clipPaste.pasted, true);
  assert.equal(clipPaste.pasteChord, "ctrl+v");
  assert.ok(readFileSync(xdotoolLog, "utf8").includes("key --clearmodifiers ctrl+v"));

  // Bearer /clipboard works for automation AND respects control handoff when paste:true
  const bearerGet = await fetch(`${base}/clipboard`, { headers: bearerHeaders }).then((r) => r.json());
  assert.equal(bearerGet.text, "paste-me");
  await fetch(`${base}/control`, {
    method: "POST",
    headers: bearerHeaders,
    body: JSON.stringify({ control: "user" }),
  });
  const bearerPasteBlocked = await fetch(`${base}/clipboard`, {
    method: "POST",
    headers: bearerHeaders,
    body: JSON.stringify({ text: "blocked", paste: true }),
  });
  assert.equal(bearerPasteBlocked.status, 409);
  await fetch(`${base}/control`, {
    method: "POST",
    headers: bearerHeaders,
    body: JSON.stringify({ control: "agent" }),
  });

  // Oversized write (> 4096 bytes in test) -> 413
  const clipTooBig = await fetch(`${base}/viewer/clipboard`, {
    method: "POST",
    headers: viewerJsonHeaders,
    body: JSON.stringify({ text: "x".repeat(5000) }),
  });
  assert.equal(clipTooBig.status, 413);

  // Oversized clipboard read truncates cleanly at UTF-8 boundary
  writeFileSync(clipStore, "汉".repeat(2000), "utf8"); // 6000 bytes > 4096
  const clipTrunc = await fetch(`${base}/viewer/clipboard`, { headers: viewerCookie }).then((r) => r.json());
  assert.equal(clipTrunc.ok, true);
  assert.equal(clipTrunc.truncated, true);
  assert.ok(clipTrunc.bytes <= 4096 && clipTrunc.bytes >= 4092);
  assert.equal(clipTrunc.text.includes("\uFFFD"), false);

  // Verify env-policy stripped all secrets from xclip child process & preserved DISPLAY=:99
  const envLogLines = readFileSync(clipEnvLog, "utf8").trim().split("\n");
  assert.ok(envLogLines.length >= 4);
  for (const line of envLogLines) {
    assert.equal(line, "DISPLAY=:99|API=|CNB=|GH=|OAI=|QWEN=", `Secret leaked to xclip env: ${line}`);
  }

  // -------------------------------------------------------------------------
  // 3. POST /viewer/files/mkdir
  // -------------------------------------------------------------------------
  const mkOk = await fetch(`${base}/viewer/files/mkdir`, {
    method: "POST",
    headers: viewerJsonHeaders,
    body: JSON.stringify({ dir: "docs", name: "新建目录" }),
  });
  assert.equal(mkOk.status, 200);
  const mkJson = await mkOk.json();
  assert.equal(mkJson.ok, true);
  assert.equal(mkJson.relPath, "docs/新建目录");
  assert.equal(existsSync(join(workDir, "docs", "新建目录")), true);

  // Duplicate -> 409
  assert.equal(
    (
      await fetch(`${base}/viewer/files/mkdir`, {
        method: "POST",
        headers: viewerJsonHeaders,
        body: JSON.stringify({ dir: "docs", name: "新建目录" }),
      })
    ).status,
    409,
  );
  // Illegal names -> 400; escaping parent -> 403; .clouddive -> 403
  for (const badName of ["..", ".", "a/b", "a\\b", ""]) {
    const r = await fetch(`${base}/viewer/files/mkdir`, {
      method: "POST",
      headers: viewerJsonHeaders,
      body: JSON.stringify({ dir: "docs", name: badName }),
    });
    assert.equal(r.status, 400, `Expected 400 for mkdir name='${badName}', got ${r.status}`);
  }
  for (const badDir of ["../outside", "escape-dir-link", ".clouddive"]) {
    const r = await fetch(`${base}/viewer/files/mkdir`, {
      method: "POST",
      headers: viewerJsonHeaders,
      body: JSON.stringify({ dir: badDir, name: "sub" }),
    });
    assert.equal(r.status, 403, `Expected 403 for mkdir dir='${badDir}', got ${r.status}`);
  }

  // -------------------------------------------------------------------------
  // 4. POST /viewer/files/rename
  // -------------------------------------------------------------------------
  const ren1 = await fetch(`${base}/viewer/files/rename`, {
    method: "POST",
    headers: viewerJsonHeaders,
    body: JSON.stringify({ path: "docs/note.md", newName: "note-v2.md" }),
  });
  assert.equal(ren1.status, 200);
  assert.equal(existsSync(join(workDir, "docs", "note-v2.md")), true);

  // Move into subdir
  const ren2 = await fetch(`${base}/viewer/files/rename`, {
    method: "POST",
    headers: viewerJsonHeaders,
    body: JSON.stringify({ from: "docs/note-v2.md", to: "docs/新建目录/note-moved.md" }),
  });
  assert.equal(ren2.status, 200);
  assert.equal(existsSync(join(workDir, "docs", "新建目录", "note-moved.md")), true);

  // Protected root & .clouddive & escaping symlinks blocked with 403
  for (const payload of [
    { path: workDir, newName: "hijack" },
    { path: ".", newName: "hijack" },
    { path: ".clouddive", newName: "clouddive-bak" },
    { path: ".clouddive/packages.txt", newName: "p.txt" },
    { from: "docs/新建目录/note-moved.md", to: ".clouddive/evil.md" },
    { path: "escape-dir-link", newName: "renamed-escape" },
    { path: "downloads/escape-file-link.txt", newName: "renamed-file-escape" },
    { from: "docs/新建目录/note-moved.md", to: "escape-dir-link/pwn.md" },
  ]) {
    const r = await fetch(`${base}/viewer/files/rename`, {
      method: "POST",
      headers: viewerJsonHeaders,
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 403, `Expected 403 for rename ${JSON.stringify(payload)}, got ${r.status}`);
  }

  // Moving dir into itself -> 400
  assert.equal(
    (
      await fetch(`${base}/viewer/files/rename`, {
        method: "POST",
        headers: viewerJsonHeaders,
        body: JSON.stringify({ from: "docs", to: "docs/新建目录/docs-inside" }),
      })
    ).status,
    400,
  );

  // -------------------------------------------------------------------------
  // 5. GET /viewer/files/preview (text, truncation, raster images, SVG/HTML XSS protection)
  // -------------------------------------------------------------------------
  const prevText = await fetch(`${base}/viewer/files/preview?path=${encodeURIComponent("docs/新建目录/note-moved.md")}`, {
    headers: viewerCookie,
  });
  assert.equal(prevText.status, 200);
  assert.equal(prevText.headers.get("x-content-type-options"), "nosniff");
  assert.equal(prevText.headers.get("cache-control"), "no-store");
  assert.equal(prevText.headers.get("content-security-policy"), "default-src 'none'");
  const prevTextJson = await prevText.json();
  assert.equal(prevTextJson.ok, true);
  assert.equal(prevTextJson.kind, "text");
  assert.equal(prevTextJson.truncated, false);
  assert.equal(prevTextJson.content, "# Hello\nLine 2\n");

  // Large UTF-8 text truncated cleanly at <= 256 KiB
  const prevLarge = await fetch(`${base}/viewer/files/preview?path=docs/large-utf8.txt`, { headers: viewerCookie }).then((r) => r.json());
  assert.equal(prevLarge.ok, true);
  assert.equal(prevLarge.kind, "text");
  assert.equal(prevLarge.truncated, true);
  assert.ok(prevLarge.bytes <= 256 * 1024 && prevLarge.bytes >= 256 * 1024 - 3);
  assert.equal(prevLarge.content.includes("\uFFFD"), false);

  // SVG & HTML MUST be returned as JSON text, NEVER executable image/svg+xml or text/html!
  for (const xssFile of ["docs/xss.svg", "docs/page.html", "docs/spoofed.png"]) {
    const r = await fetch(`${base}/viewer/files/preview?path=${encodeURIComponent(xssFile)}`, { headers: viewerCookie });
    assert.equal(r.status, 200, xssFile);
    assert.ok((r.headers.get("content-type") || "").startsWith("application/json"), `${xssFile} must return JSON, got ${r.headers.get("content-type")}`);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'");
    const body = await r.json();
    assert.equal(body.kind, "text");
    assert.equal(body.mime, "text/plain; charset=utf-8");
    assert.ok(body.content.includes("<script>"));
  }

  // Safe raster images (PNG/JPEG/GIF/WebP) return binary streams with strict security headers
  writeFileSync(join(workDir, "docs", "jpeg-named.png"), VALID_JPEG);
  for (const [imgFile, expectedMime, expectedBuf] of [
    ["docs/sample.png", "image/png", VALID_PNG],
    ["docs/sample.jpg", "image/jpeg", VALID_JPEG],
    ["docs/sample.gif", "image/gif", VALID_GIF],
    ["docs/sample.webp", "image/webp", VALID_WEBP],
    ["docs/jpeg-named.png", "image/jpeg", VALID_JPEG],
  ]) {
    const r = await fetch(`${base}/viewer/files/preview?path=${encodeURIComponent(imgFile)}`, { headers: viewerCookie });
    assert.equal(r.status, 200, imgFile);
    assert.equal(r.headers.get("content-type"), expectedMime);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'");
    const ab = Buffer.from(await r.arrayBuffer());
    assert.deepEqual(ab, expectedBuf);
  }

  // Desktop file manager MIME associations & clickable Viewer file rows audit
  const mimeApps = readFileSync(join(ROOT, "docker", "desktop-defaults", "mimeapps.list"), "utf8");
  for (const mime of ["image/png=clouddive-chrome.desktop", "image/jpeg=clouddive-chrome.desktop", "image/webp=clouddive-chrome.desktop", "application/pdf=clouddive-chrome.desktop", "text/plain=org.xfce.mousepad.desktop"]) {
    assert.ok(mimeApps.includes(mime), `mimeapps.list must include ${mime}`);
  }
  const dockerfileSrc = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  assert.ok(dockerfileSrc.includes("Exec=/usr/local/bin/clouddive-chrome %%U"));
  assert.ok(dockerfileSrc.includes("s|Exec=/usr/bin/google-chrome-stable|Exec=/usr/local/bin/clouddive-chrome|g"));
  const drawerSrc = readFileSync(join(ROOT, "runtime", "viewer-drawer.mjs"), "utf8");
  assert.ok(drawerSrc.includes('main.addEventListener("click", () => void openFilePreview(item))'));
  assert.equal(drawerSrc.includes("innerHTML"), false);

  // Binary non-image -> 415; traversal/symlink -> 403
  assert.equal((await fetch(`${base}/viewer/files/preview?path=docs/raw.bin`, { headers: viewerCookie })).status, 415);
  assert.equal((await fetch(`${base}/viewer/files/preview?path=../outside/secret.txt`, { headers: viewerCookie })).status, 403);
  assert.equal((await fetch(`${base}/viewer/files/preview?path=downloads/escape-file-link.txt`, { headers: viewerCookie })).status, 403);

  // -------------------------------------------------------------------------
  // 6. DELETE /viewer/files?path=...
  // -------------------------------------------------------------------------
  // Protected paths & escaping symlinks MUST be rejected with 403
  for (const protectedPath of [
    workDir,
    ".",
    "/",
    ".clouddive",
    ".clouddive/packages.txt",
    "../outside/secret.txt",
    "escape-dir-link",
    "escape-dir-link/secret.txt",
    "downloads/escape-file-link.txt",
  ]) {
    const r = await fetch(`${base}/viewer/files?path=${encodeURIComponent(protectedPath)}`, {
      method: "DELETE",
      headers: viewerCookie,
    });
    assert.equal(r.status, 403, `Expected 403 deleting '${protectedPath}', got ${r.status}`);
  }
  assert.equal(readFileSync(join(outsideDir, "secret.txt"), "utf8"), "OUTSIDE-SECRET-DATA");
  assert.equal(existsSync(join(workDir, ".clouddive", "packages.txt")), true);

  // Delete regular file and directory safely
  const delFile = await fetch(`${base}/viewer/files?path=docs/raw.bin`, { method: "DELETE", headers: viewerCookie });
  assert.equal(delFile.status, 200);
  assert.equal((await delFile.json()).type, "file");
  assert.equal(existsSync(join(workDir, "docs", "raw.bin")), false);

  const delDir = await fetch(`${base}/viewer/files?path=${encodeURIComponent("docs/新建目录")}`, {
    method: "DELETE",
    headers: viewerCookie,
  });
  assert.equal(delDir.status, 200);
  assert.equal((await delDir.json()).type, "dir");
  assert.equal(existsSync(join(workDir, "docs", "新建目录")), false);

  // Deleting safe internal symlink removes only the link, not the target
  writeFileSync(join(workDir, "docs", "keep.txt"), "keep-me", "utf8");
  symlinkSync(join(workDir, "docs", "keep.txt"), join(workDir, "downloads", "keep-link.txt"));
  const delSym = await fetch(`${base}/viewer/files?path=downloads/keep-link.txt`, { method: "DELETE", headers: viewerCookie });
  assert.equal(delSym.status, 200);
  assert.equal((await delSym.json()).type, "symlink");
  assert.equal(existsSync(join(workDir, "downloads", "keep-link.txt")), false);
  assert.equal(readFileSync(join(workDir, "docs", "keep.txt"), "utf8"), "keep-me");

  console.log("PASS test_clipboard_and_files.mjs (clipboard auth/scrub/empty/paste/xsel/timeout/413/truncation + mkdir/rename/delete/preview/XSS+symlink guards)");
} finally {
  child.kill("SIGKILL");
  rmSync(tmpRoot, { recursive: true, force: true });
}
