#!/usr/bin/env node
// Unit & integration tests for CloudDive Plan B Phase 3:
//   1. All new /viewer/* endpoints require viewerAuthorized(req) (401 when unauth; cookie & ticket auth work)
//   2. GET /viewer/files: metadata, `..` traversal 403, symlink escape 403 & omission from listing
//   3. POST /viewer/files/upload: raw stream + multipart/form-data + filename sanitization + size limit 413 + symlink guard
//   4. GET /viewer/files/download: attachment + nosniff headers + UTF-8 filename + traversal/symlink 403
//   5. POST /viewer/exec: env-policy secret stripping, bounded timeout, escaping cwd 403, activity renewal
//   6. GET /viewer/state: redacted metadata + health + zero API token / proxy secret leakage
//   7. runtime/viewer.html: extracted <script type="module"> passes node --check + drawer/overlay structural audit

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const VIEWER_HTML_PATH = join(ROOT, "runtime", "viewer.html");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-viewer-tools-"));
const stateDir = join(tmpRoot, "state");
const runDir = join(tmpRoot, "run");
const workDir = join(tmpRoot, "workspace");
const outsideDir = join(tmpRoot, "outside");
mkdirSync(stateDir, { recursive: true });
mkdirSync(runDir, { recursive: true });
mkdirSync(join(workDir, "downloads"), { recursive: true });
mkdirSync(join(workDir, "docs"), { recursive: true });
mkdirSync(outsideDir, { recursive: true });

writeFileSync(join(stateDir, "ready"), "");
writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));
writeFileSync(join(workDir, "downloads", "hello.txt"), "hello-clouddive-content", "utf8");
writeFileSync(join(workDir, "docs", "note.md"), "# Note\n", "utf8");
writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE-SECRET-DATA", "utf8");

// Symlinks for escape testing & internal symlink testing
symlinkSync(outsideDir, join(workDir, "escape-dir-link"));
symlinkSync(join(outsideDir, "secret.txt"), join(workDir, "downloads", "escape-file-link.txt"));
symlinkSync(join(workDir, "docs", "note.md"), join(workDir, "downloads", "safe-internal-link.md"));

const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));

const apiToken = "viewer-tools-api-token-0123456789ab";
const proxyPass = "ViewerToolsProxySecret99";

const child = spawn(process.execPath, [SERVER_SCRIPT], {
  env: {
    ...process.env,
    CLOUDDIVE_HOST: "127.0.0.1",
    CLOUDDIVE_PORT: String(port),
    CLOUDDIVE_STATE_DIR: stateDir,
    CLOUDDIVE_RUN_DIR: runDir,
    CLOUDDIVE_CWD: workDir,
    CLOUDDIVE_SESSION_SCRIPT: join(tmpRoot, "no-session.sh"),
    CLOUDDIVE_API_TOKEN: apiToken,
    CLOUDDIVE_ARCHIVE_KEY: "archive-secret-should-strip-0123456789",
    CNB_TOKEN: "cnb-secret-should-strip",
    GITHUB_TOKEN: "ghp-secret-should-strip",
    DASHSCOPE_API_KEY: "dummy-qwen-key-strip",
    OPENAI_API_KEY: "dummy-oai-key-strip",
    CLOUDDIVE_CHAT_API_KEY: "dummy-chat-key-strip-9900",
    CLOUDDIVE_CHAT_BASE_URL: "https://chat.internal.test/v1",
    CLOUDDIVE_CHAT_MODEL: "qwen-plus",
    CLOUDDIVE_CHAT_SECRETS_REPO: "acme/secrets",
    CLOUDDIVE_CHAT_SECRETS_FILE: "chat.yml",
    CLOUDDIVE_EPHEMERAL: "1",
    CLOUDDIVE_HIDE_DOCK: "1",
    CLOUDDIVE_TZ: "Asia/Shanghai",
    CLOUDDIVE_LANG: "zh_CN.UTF-8",
    CLOUDDIVE_PROXY: `http://proxyuser:${proxyPass}@proxy.example.com:8080`,
    CLOUDDIVE_VIEWER_UPLOAD_MAX_BYTES: "4096",
    CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let srvLogs = "";
child.stdout.on("data", (d) => (srvLogs += d.toString()));
child.stderr.on("data", (d) => (srvLogs += d.toString()));

const base = `http://127.0.0.1:${port}`;
const bearerAuth = { authorization: `Bearer ${apiToken}` };

try {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }

  // -------------------------------------------------------------------------
  // 1. Strict 401 on ALL new /viewer/* endpoints when unauthenticated
  // -------------------------------------------------------------------------
  assert.equal((await fetch(`${base}/viewer/files`)).status, 401);
  assert.equal((await fetch(`${base}/viewer/files/download?path=downloads/hello.txt`)).status, 401);
  assert.equal(
    (await fetch(`${base}/viewer/files/upload?name=a.txt`, { method: "POST", body: "abc" })).status,
    401,
  );
  assert.equal(
    (await fetch(`${base}/viewer/exec`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"command":"pwd"}' })).status,
    401,
  );

  // Obtain a real HMAC viewer cookie via /viewer-ticket -> /viewer?ticket=... (no API token needed by viewer!)
  const ticketResp = await fetch(`${base}/viewer-ticket`, { method: "POST", headers: bearerAuth }).then((r) => r.json());
  assert.ok(ticketResp.ticket);
  const redir = await fetch(`${base}/viewer?ticket=${encodeURIComponent(ticketResp.ticket)}`, { redirect: "manual" });
  assert.equal(redir.status, 302);
  const setCookie = redir.headers.get("set-cookie") || "";
  const cookiePair = setCookie.split(";")[0];
  assert.ok(cookiePair.startsWith("clouddive_viewer="), setCookie);
  const viewerCookieHeaders = { cookie: cookiePair };

  // -------------------------------------------------------------------------
  // 2. GET /viewer/state metadata + strict secret redaction
  // -------------------------------------------------------------------------
  const stateResp = await fetch(`${base}/viewer/state`, { headers: viewerCookieHeaders });
  assert.equal(stateResp.status, 200);
  const stateRaw = await stateResp.text();
  for (const secret of [apiToken, proxyPass, "proxyuser", "cnb-secret-should-strip", "ghp-secret-should-strip", "dummy-qwen-key-strip", "dummy-chat-key-strip-9900"]) {
    assert.equal(stateRaw.includes(secret), false, `Secret leaked in /viewer/state: ${secret}`);
  }
  const stateJson = JSON.parse(stateRaw);
  assert.equal(stateJson.ephemeral, true);
  assert.equal(stateJson.autoOverlay, true);
  assert.equal(stateJson.hideDock, true);
  assert.equal(stateJson.timezone, "Asia/Shanghai");
  assert.equal(stateJson.lang, "zh_CN.UTF-8");
  assert.equal(stateJson.proxyConfigured, true);
  assert.equal(stateJson.proxyRedacted, "http://***@proxy.example.com:8080");
  assert.equal(stateJson.health.ready, true);
  assert.equal(typeof stateJson.idleTimeoutMs, "number");

  // -------------------------------------------------------------------------
  // 3. GET /viewer/files: listing, metadata, traversal & symlink escape blocks
  // -------------------------------------------------------------------------
  const rootList = await fetch(`${base}/viewer/files`, { headers: viewerCookieHeaders }).then((r) => r.json());
  assert.equal(rootList.ok, true);
  assert.equal(rootList.relDir, "");
  assert.equal(rootList.parent, null);
  const names = rootList.entries.map((e) => e.name);
  assert.ok(names.includes("downloads") && names.includes("docs"), JSON.stringify(names));
  assert.equal(names.includes("escape-dir-link"), false, "Escaping symlink dir must be hidden from listing");

  const dlList = await fetch(`${base}/viewer/files?dir=downloads`, { headers: viewerCookieHeaders }).then((r) => r.json());
  assert.equal(dlList.ok, true);
  assert.equal(dlList.relDir, "downloads");
  const dlNames = dlList.entries.map((e) => e.name);
  assert.ok(dlNames.includes("hello.txt"));
  assert.ok(dlNames.includes("safe-internal-link.md"), "Safe internal symlink should be visible");
  assert.equal(dlNames.includes("escape-file-link.txt"), false, "Escaping symlink file must be hidden from listing");
  const helloEntry = dlList.entries.find((e) => e.name === "hello.txt");
  assert.equal(helloEntry.type, "file");
  assert.equal(helloEntry.size, Buffer.byteLength("hello-clouddive-content"));
  assert.ok(helloEntry.mtime);

  for (const badDir of ["..", "../outside", "downloads/../../outside", "/etc", "escape-dir-link", "escape-dir-link/."]) {
    const r = await fetch(`${base}/viewer/files?dir=${encodeURIComponent(badDir)}`, { headers: viewerCookieHeaders });
    assert.equal(r.status, 403, `Expected 403 for dir=${badDir}, got ${r.status}`);
  }

  // -------------------------------------------------------------------------
  // 4. POST /viewer/files/upload: raw stream, multipart, UTF-8, sanitization, 413, symlink protection
  // -------------------------------------------------------------------------
  // (a) Raw binary upload with UTF-8 Chinese filename
  const up1 = await fetch(
    `${base}/viewer/files/upload?dir=downloads&name=${encodeURIComponent("测试报告.txt")}`,
    {
      method: "POST",
      headers: { ...viewerCookieHeaders, "content-type": "application/octet-stream" },
      body: "中文上传内容-123",
    },
  );
  assert.equal(up1.status, 200);
  const up1Json = await up1.json();
  assert.equal(up1Json.ok, true);
  assert.equal(up1Json.name, "测试报告.txt");
  assert.equal(readFileSync(join(workDir, "downloads", "测试报告.txt"), "utf8"), "中文上传内容-123");

  // (b) Multipart form-data upload with binary bytes
  const boundary = "----CloudDiveTestBoundary7890";
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0xfe]);
  const mpBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="dir"\r\n\r\ndocs\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    binBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const upMp = await fetch(`${base}/viewer/files/upload`, {
    method: "POST",
    headers: { ...viewerCookieHeaders, "content-type": `multipart/form-data; boundary=${boundary}` },
    body: mpBody,
  });
  assert.equal(upMp.status, 200);
  const upMpJson = await upMp.json();
  assert.equal(upMpJson.ok, true);
  assert.equal(upMpJson.relPath, "docs/clip.bin");
  assert.deepEqual(readFileSync(join(workDir, "docs", "clip.bin")), binBytes);

  // (c) Filename traversal sanitization: ../../evil.txt stays strictly inside downloads/evil.txt
  const upSan = await fetch(
    `${base}/viewer/files/upload?dir=downloads&name=${encodeURIComponent("../../evil.txt")}`,
    {
      method: "POST",
      headers: { ...viewerCookieHeaders, "content-type": "application/octet-stream" },
      body: "sanitized-ok",
    },
  );
  assert.equal(upSan.status, 200);
  const upSanJson = await upSan.json();
  assert.equal(upSanJson.name, "evil.txt");
  assert.equal(upSanJson.relPath, "downloads/evil.txt");
  assert.equal(existsSync(join(tmpRoot, "evil.txt")), false, "Traversal must NEVER write outside workspace");

  // Reject pure dot/dotdot/empty filenames
  for (const badName of ["..", ".", ""]) {
    const r = await fetch(`${base}/viewer/files/upload?dir=downloads&name=${encodeURIComponent(badName)}`, {
      method: "POST",
      headers: viewerCookieHeaders,
      body: "x",
    });
    assert.equal(r.status, 400, `Expected 400 for bad name '${badName}', got ${r.status}`);
  }

  // (d) Reject uploading into escaping symlink dir or overwriting a symlink
  const upEscDir = await fetch(`${base}/viewer/files/upload?dir=escape-dir-link&name=pwn.txt`, {
    method: "POST",
    headers: viewerCookieHeaders,
    body: "nope",
  });
  assert.equal(upEscDir.status, 403);
  assert.equal(existsSync(join(outsideDir, "pwn.txt")), false);

  const upSymlinkTarget = await fetch(`${base}/viewer/files/upload?dir=downloads&name=escape-file-link.txt`, {
    method: "POST",
    headers: viewerCookieHeaders,
    body: "overwrite-attempt",
  });
  assert.equal(upSymlinkTarget.status, 403);
  assert.equal(readFileSync(join(outsideDir, "secret.txt"), "utf8"), "OUTSIDE-SECRET-DATA");

  // (e) Enforce upload size limit (4096 bytes in test) -> 413 and zero leftover .tmp files
  const bigBuf = Buffer.alloc(5000, 0x41);
  const upTooBig = await fetch(`${base}/viewer/files/upload?dir=downloads&name=big.bin`, {
    method: "POST",
    headers: { ...viewerCookieHeaders, "content-type": "application/octet-stream" },
    body: bigBuf,
  });
  assert.equal(upTooBig.status, 413);
  const strayTmp = readdirSync(join(workDir, "downloads")).filter((n) => n.startsWith(".clouddive-up-"));
  assert.deepEqual(strayTmp, [], `Stray temp upload files left behind: ${strayTmp}`);

  // -------------------------------------------------------------------------
  // 5. GET /viewer/files/download: safe headers, UTF-8 filename, traversal/symlink 403
  // -------------------------------------------------------------------------
  const dlResp = await fetch(`${base}/viewer/files/download?path=${encodeURIComponent("downloads/测试报告.txt")}`, {
    headers: viewerCookieHeaders,
  });
  assert.equal(dlResp.status, 200);
  assert.equal(dlResp.headers.get("x-content-type-options"), "nosniff");
  assert.equal(dlResp.headers.get("cache-control"), "no-store");
  const disp = dlResp.headers.get("content-disposition") || "";
  assert.ok(disp.startsWith("attachment;"), disp);
  assert.ok(disp.includes("filename*=UTF-8''"), disp);
  assert.equal(await dlResp.text(), "中文上传内容-123");

  for (const badPath of ["../outside/secret.txt", "/etc/passwd", "downloads/escape-file-link.txt", "escape-dir-link/secret.txt"]) {
    const r = await fetch(`${base}/viewer/files/download?path=${encodeURIComponent(badPath)}`, {
      headers: viewerCookieHeaders,
    });
    assert.equal(r.status, 403, `Expected 403 downloading ${badPath}, got ${r.status}`);
  }
  assert.equal(
    (await fetch(`${base}/viewer/files/download?path=downloads`, { headers: viewerCookieHeaders })).status,
    400,
    "Downloading a directory must return 400",
  );
  assert.equal(
    (await fetch(`${base}/viewer/files/download?path=downloads/nonexistent.txt`, { headers: viewerCookieHeaders })).status,
    404,
  );

  // -------------------------------------------------------------------------
  // 6. POST /viewer/exec: secret stripping, bounded timeout, escaping cwd 403, activity renewal
  // -------------------------------------------------------------------------
  await new Promise((r) => setTimeout(r, 350));
  const beforeExecState = await fetch(`${base}/viewer/state`, { headers: viewerCookieHeaders }).then((r) => r.json());
  assert.ok(beforeExecState.idleMs >= 250);

  const execOk = await fetch(`${base}/viewer/exec`, {
    method: "POST",
    headers: { ...viewerCookieHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      command:
        'printf "CNB=%s|GH=%s|API=%s|ARCH=%s|QWEN=%s|OAI=%s|CHAT=%s|CHREPO=%s|CPROXY=%s|TZ=%s" ' +
        '"${CNB_TOKEN:-}" "${GITHUB_TOKEN:-}" "${CLOUDDIVE_API_TOKEN:-}" "${CLOUDDIVE_ARCHIVE_KEY:-}" ' +
        '"${DASHSCOPE_API_KEY:-}" "${OPENAI_API_KEY:-}" "${CLOUDDIVE_CHAT_API_KEY:-}" "${CLOUDDIVE_CHAT_SECRETS_REPO:-}" "${CLOUDDIVE_PROXY:-}" "${TZ:-}"',
    }),
  });
  assert.equal(execOk.status, 200);
  const execJson = await execOk.json();
  assert.equal(execJson.ok, true);
  assert.equal(execJson.exitCode, 0);
  assert.equal(execJson.stdout, "CNB=|GH=|API=|ARCH=|QWEN=|OAI=|CHAT=|CHREPO=|CPROXY=|TZ=Asia/Shanghai");
  assert.equal(typeof execJson.durationMs, "number");

  // Activity should have been renewed right after /viewer/exec
  const afterExecState = await fetch(`${base}/viewer/state`, { headers: viewerCookieHeaders }).then((r) => r.json());
  assert.ok(afterExecState.idleMs < beforeExecState.idleMs, `Expected idleMs to reset (${beforeExecState.idleMs} -> ${afterExecState.idleMs})`);

  // Bounded timeout works
  const execTimeout = await fetch(`${base}/viewer/exec`, {
    method: "POST",
    headers: { ...viewerCookieHeaders, "content-type": "application/json" },
    body: JSON.stringify({ command: "sleep 10", timeoutMs: 1000 }),
  }).then((r) => r.json());
  assert.equal(execTimeout.ok, false);
  assert.equal(execTimeout.exitCode, 124);
  assert.equal(execTimeout.timedOut, true);

  // Escaping cwd rejected with 403
  const execBadCwd = await fetch(`${base}/viewer/exec`, {
    method: "POST",
    headers: { ...viewerCookieHeaders, "content-type": "application/json" },
    body: JSON.stringify({ command: "pwd", cwd: "../outside" }),
  });
  assert.equal(execBadCwd.status, 403);

  // -------------------------------------------------------------------------
  // 7. Modular Viewer audit: viewer.html + viewer-drawer.mjs + viewer-overlay.mjs
  // -------------------------------------------------------------------------
  const viewerHtml = readFileSync(VIEWER_HTML_PATH, "utf8");
  const drawerModPath = join(ROOT, "runtime", "viewer-drawer.mjs");
  const overlayModPath = join(ROOT, "runtime", "viewer-overlay.mjs");
  const chatModPath = join(ROOT, "runtime", "viewer-chat.mjs");
  const drawerModSrc = readFileSync(drawerModPath, "utf8");
  const overlayModSrc = readFileSync(overlayModPath, "utf8");
  const chatModSrc = readFileSync(chatModPath, "utf8");

  const scriptMatch = viewerHtml.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Missing <script type=\"module\"> in runtime/viewer.html");
  const extractedScript = join(tmpRoot, "viewer-inline.mjs");
  writeFileSync(extractedScript, scriptMatch[1], "utf8");
  for (const modFile of [extractedScript, drawerModPath, overlayModPath, chatModPath]) {
    const syntaxCheck = spawnSync(process.execPath, ["--check", modFile], { encoding: "utf8" });
    assert.equal(syntaxCheck.status, 0, `${modFile} failed node --check:\n${syntaxCheck.stderr}`);
  }

  // Verify static serving of modular viewer assets & non-exposure of server-side modules
  assert.equal((await fetch(`${base}/viewer/viewer-drawer.mjs`)).status, 200);
  assert.equal((await fetch(`${base}/viewer/viewer-overlay.mjs`)).status, 200);
  assert.equal((await fetch(`${base}/viewer/viewer-chat.mjs`)).status, 200);
  assert.notEqual((await fetch(`${base}/viewer/viewer-tools.mjs`)).status, 200);
  assert.notEqual((await fetch(`${base}/viewer/chat-agent.mjs`)).status, 200);
  assert.notEqual((await fetch(`${base}/viewer/chat-secrets.mjs`)).status, 200);
  assert.notEqual((await fetch(`${base}/viewer/chat-agent.mjs`, { headers: bearerAuth })).status, 200);
  assert.notEqual((await fetch(`${base}/viewer/chat-secrets.mjs`, { headers: bearerAuth })).status, 200);

  // Import and unit-test pure helpers exported by viewer-overlay.mjs & viewer-drawer.mjs
  const overlayMod = await import("../runtime/viewer-overlay.mjs");
  const drawerMod = await import("../runtime/viewer-drawer.mjs");
  assert.equal(overlayMod.isProtectedOverlayItem({ id: "handoff-callout", type: "callout", tone: "info" }), true);
  assert.equal(overlayMod.isProtectedOverlayItem({ id: "w1", type: "callout", tone: "warning" }), true);
  assert.equal(overlayMod.isProtectedOverlayItem({ id: "ai-cursor", type: "cursor" }), false);
  assert.equal(
    overlayMod.filterVisibleOverlays(
      [{ id: "ai-cursor", type: "cursor" }, { id: "handoff-callout", type: "callout", tone: "warning" }],
      false,
    ).length,
    1,
  );
  assert.equal(drawerMod.formatShortSha("abcdef1234567890abcdef1234567890abcdef12"), "abcdef12");
  assert.equal(drawerMod.formatBytesHuman(2048), "2.0 KB");

  // Structural & security guards across viewer.html + extracted ES modules
  for (const [label, src] of [
    ["viewer.html", viewerHtml],
    ["viewer-drawer.mjs", drawerModSrc],
    ["viewer-overlay.mjs", overlayModSrc],
    ["viewer-chat.mjs", chatModSrc],
  ]) {
    assert.equal(src.includes("CLOUDDIVE_API_TOKEN"), false, `${label} must never reference CLOUDDIVE_API_TOKEN`);
  }
  assert.equal(chatModSrc.includes("innerHTML"), false, "viewer-chat.mjs must never use innerHTML");
  assert.ok(viewerHtml.includes('id="chatBtn"') && viewerHtml.includes('data-tab="chat"'), "Missing #chatBtn or chat tab");
  assert.ok(viewerHtml.includes("./viewer-chat.mjs"), "viewer.html must import ./viewer-chat.mjs");
  assert.ok(viewerHtml.includes('id="toolsBtn"'), "Missing #toolsBtn in HUD");
  assert.ok(viewerHtml.includes('id="toolDrawer"') && viewerHtml.includes('aria-hidden="true"'), "Drawer must default hidden");
  assert.ok(viewerHtml.includes("let toolDrawerOpen = false;"), "Drawer state must default closed");
  assert.ok(viewerHtml.includes("./viewer-drawer.mjs") && viewerHtml.includes("./viewer-overlay.mjs"));
  assert.ok(overlayModSrc.includes("clouddive_viewer_overlay_visible"), "Missing localStorage persistence for overlay toggle");
  assert.ok(overlayModSrc.includes('params?.get?.("overlay")'), "Missing ?overlay=0 URL param support");
  assert.ok(overlayModSrc.includes("export function isProtectedOverlayItem("), "Missing handoff warning protection when hiding auto overlays");
  assert.ok(viewerHtml.includes('id="drawerOverlayLocalToggle"') && viewerHtml.includes('id="drawerAutoOverlayServerToggle"'));
  const viewerI18nSrc = readFileSync(join(ROOT, "runtime", "viewer-i18n.mjs"), "utf8");
  assert.ok(
    viewerHtml.includes('id="drawerAutoReturnToggle"') &&
      viewerHtml.includes('t("toast.autoTakeover")') &&
      viewerHtml.includes('t("toast.autoReturn")') &&
      viewerI18nSrc.includes("已自动接管控制权执行指令") &&
      viewerI18nSrc.includes("空闲未操作，已自动交还控制权给 AI"),
  );
  assert.ok(drawerModSrc.includes("drawerAutoReturnToggle") && drawerModSrc.includes("autoReturnEnabled"));
  assert.ok(
    chatModSrc.includes("buildInterleavedRenderItems") &&
      chatModSrc.includes('t("chat.disconnectSyncing")') &&
      viewerI18nSrc.includes("流连接中断，正在同步最新状态…"),
  );
  assert.ok(viewerHtml.includes('data-tab="clipboard"') && viewerHtml.includes('id="drawerClipText"'));
  assert.ok(viewerHtml.includes('id="drawerNewFolderBtn"') && viewerHtml.includes('id="drawerPreviewBackdrop"'));
  assert.ok(viewerHtml.includes('id="clipSyncHint"') && viewerHtml.includes("showCopySyncHint()"));
  assert.ok(drawerModSrc.includes('withTicket(`./files/upload?') && drawerModSrc.includes('withTicket(`./files/download?path='));
  assert.ok(drawerModSrc.includes('withTicket("./files/mkdir")') && drawerModSrc.includes('withTicket("./files/rename")'));
  assert.ok(drawerModSrc.includes('withTicket(`./files?path=') && drawerModSrc.includes('withTicket(`./files/preview?path='));
  assert.ok(
    drawerModSrc.includes('withTicket("./clipboard")') &&
      drawerModSrc.includes('t("settings.stateVersion")') &&
      drawerModSrc.includes('t("settings.stateSha")') &&
      drawerModSrc.includes('t("settings.stateBuiltAt")') &&
      viewerI18nSrc.includes("镜像版本") &&
      viewerI18nSrc.includes("镜像 SHA") &&
      viewerI18nSrc.includes("构建时间"),
  );
  assert.ok(drawerModSrc.includes('withTicket("./exec")') && drawerModSrc.includes('withTicket("./preferences")'));
  assert.ok(drawerModSrc.includes("evt.stopPropagation();"), "Drawer must stop pointer/key event propagation to X11 canvas");

  assert.equal(srvLogs.includes(proxyPass), false, "Server logs must never leak proxy password");

  console.log("PASS test_viewer_tools.mjs (401 auth, cookie auth, /viewer/files traversal+symlink guard, raw+multipart upload+413, download headers, /viewer/exec scrubbing+timeout+activity, modular viewer.html+drawer+overlay audit)");
} finally {
  child.kill("SIGKILL");
  rmSync(tmpRoot, { recursive: true, force: true });
}
