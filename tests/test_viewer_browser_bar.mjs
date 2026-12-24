import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  activateCdpTab,
  closeCdpTab,
  fetchCdpBrowserState,
  normalizeAddressBarUrl,
  parseCdpTabs,
  parseViewerBrowserNavRequest,
} from "../runtime/viewer-browser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out waiting for server /health");
}

test("viewer-browser helpers normalize URLs, reject unsafe schemes, and filter Chrome CDP targets", () => {
  // Bare domains auto-upgrade to https://, localhost to http://
  assert.deepEqual(normalizeAddressBarUrl("github.com/org/repo"), { ok: true, url: "https://github.com/org/repo" });
  assert.deepEqual(normalizeAddressBarUrl("localhost:3000/app"), { ok: true, url: "http://localhost:3000/app" });
  assert.deepEqual(normalizeAddressBarUrl("https://example.com/a?x=1"), { ok: true, url: "https://example.com/a?x=1" });

  // Unsafe schemes & bad inputs rejected
  for (const bad of ["", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "chrome://settings", "not a url"]) {
    assert.equal(normalizeAddressBarUrl(bad).ok, false, `Expected rejection for: ${bad}`);
  }

  // parseCdpTabs filters devtools/extensions and preserves MRU active tab
  const parsed = parseCdpTabs([
    { id: "dev-1", type: "page", title: "DevTools", url: "devtools://devtools/bundled/inspector.html" },
    { id: "bg-1", type: "service_worker", title: "SW", url: "https://example.com/sw.js" },
    { id: "TAB_ACTIVE_01", type: "page", title: "GitHub", url: "https://github.com/" },
    { id: "TAB_SECOND_02", type: "page", title: "Example", url: "https://example.com/" },
  ]);
  assert.equal(parsed.tabs.length, 2);
  assert.equal(parsed.activeIndex, 0);
  assert.equal(parsed.activeId, "TAB_ACTIVE_01");
  assert.equal(parsed.url, "https://github.com/");
  assert.equal(parsed.tabs[0].active, true);
  assert.equal(parsed.tabs[1].active, false);

  // parseViewerBrowserNavRequest validation
  assert.deepEqual(parseViewerBrowserNavRequest({ action: "goto", url: "example.com" }), {
    ok: true,
    action: "open",
    url: "https://example.com/",
  });
  assert.deepEqual(parseViewerBrowserNavRequest({ action: "back" }), { ok: true, action: "back" });
  assert.deepEqual(parseViewerBrowserNavRequest({ action: "new_tab" }), { ok: true, action: "new_tab", url: "" });
  assert.equal(parseViewerBrowserNavRequest({ action: "eval", script: "1+1" }).ok, false);
  assert.equal(parseViewerBrowserNavRequest({ action: "switch_tab", id: "../evil" }).ok, false);
});

test("server.mjs exposes GET /viewer/browser/state, POST /viewer/browser/nav, and backend in /viewer/state", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-browser-bar-"));
  const runDir = path.join(tmpDir, "run");
  const stateDir = path.join(tmpDir, "state");
  const wsDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "ready"), "");
  fs.writeFileSync(path.join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));
  const fakeSessionScript = path.join(tmpDir, "fake-session.sh");
  fs.writeFileSync(fakeSessionScript, "#!/bin/sh\nexit 0\n", "utf8");
  fs.chmodSync(fakeSessionScript, 0o755);

  const apiToken = "test-browser-bar-token-0123456789abcdef";
  const serverPort = await getFreePort();
  const cdpPort = await getFreePort();
  const autoSock = path.join(runDir, "automation.sock");

  // Fake Chrome CDP HTTP server (/json/list, /json/activate/<id>, /json/close/<id>)
  const cdpTabs = [
    { id: "TAB_AAA_1111", type: "page", title: "Home", url: "https://example.com/" },
    { id: "TAB_BBB_2222", type: "page", title: "Docs", url: "https://docs.example.com/" },
  ];
  const activatedIds = [];
  const cdpServer = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(cdpTabs));
      return;
    }
    if (req.url?.startsWith("/json/activate/")) {
      const id = decodeURIComponent(req.url.slice("/json/activate/".length));
      activatedIds.push(id);
      const idx = cdpTabs.findIndex((t) => t.id === id);
      if (idx > 0) {
        const [item] = cdpTabs.splice(idx, 1);
        cdpTabs.unshift(item);
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Target activated");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => cdpServer.listen(cdpPort, "127.0.0.1", resolve));

  // Fake automation UDS server
  const browserCalls = [];
  const udsServer = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        if (req.method === "system.ping") {
          sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, chromeConnected: true } })}\n`);
          continue;
        }
        if (req.method === "browser.execute") {
          browserCalls.push(req.params);
          const act = req.params?.args?.action;
          if (act === "open" && req.params.args.url) {
            cdpTabs[0] = { ...cdpTabs[0], url: req.params.args.url, title: "Navigated Page" };
          } else if (act === "new_tab") {
            cdpTabs.unshift({ id: "TAB_NEW_3333", type: "page", title: "New Tab", url: req.params.args.url || "about:blank" });
          } else if (act === "back") {
            cdpTabs[0] = { ...cdpTabs[0], url: "https://example.com/", title: "Home" };
          }
          sock.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                exitCode: 0,
                result: { ok: true, action: act, url: cdpTabs[0].url, title: cdpTabs[0].title },
              },
            })}\n`,
          );
          continue;
        }
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } })}\n`);
      }
    });
  });
  await new Promise((resolve) => udsServer.listen(autoSock, resolve));

  const proc = spawn(process.execPath, [path.join(REPO_ROOT, "runtime", "server.mjs")], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(serverPort),
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "github",
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_SESSION_SCRIPT: fakeSessionScript,
      CLOUDDIVE_AUTOMATION_SOCK: autoSock,
      CLOUDDIVE_CDP_PORT: String(cdpPort),
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const base = `http://127.0.0.1:${serverPort}`;
  try {
    await waitForHealth(base);

    // Mint viewer ticket
    const tkRes = await fetch(`${base}/viewer-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: "{}",
    });
    const tkData = await tkRes.json();
    const ticket = tkData.ticket;
    assert.ok(ticket);

    // 1. Unauthenticated /viewer/browser/state -> 401
    const unauth = await fetch(`${base}/viewer/browser/state`);
    assert.equal(unauth.status, 401);

    // 2. /viewer/state includes backend="github"
    const stRes = await fetch(`${base}/viewer/state?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(stRes.status, 200);
    const stData = await stRes.json();
    assert.equal(stData.backend, "github");

    // 3. GET /viewer/browser/state returns active tab & tabs list from CDP
    const bsRes = await fetch(`${base}/viewer/browser/state?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(bsRes.status, 200);
    const bsData = await bsRes.json();
    assert.equal(bsData.ok, true);
    assert.equal(bsData.available, true);
    assert.equal(bsData.backend, "github");
    assert.equal(bsData.url, "https://example.com/");
    assert.equal(bsData.tabs.length, 2);

    // 4. Switch to USER control (human takeover) and verify POST /viewer/browser/nav still works!
    const ctrlRes = await fetch(`${base}/viewer/control?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ control: "user" }),
    });
    assert.equal(ctrlRes.status, 200);

    // 5. Reject unsafe scheme via POST /viewer/browser/nav
    const badNav = await fetch(`${base}/viewer/browser/nav?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "goto", url: "javascript:alert(1)" }),
    });
    assert.equal(badNav.status, 400);

    // 6. Valid goto (bare domain) -> navigates with userInitiated: true
    const gotoRes = await fetch(`${base}/viewer/browser/nav?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "goto", url: "news.ycombinator.com" }),
    });
    assert.equal(gotoRes.status, 200);
    const gotoData = await gotoRes.json();
    assert.equal(gotoData.ok, true);
    assert.equal(gotoData.url, "https://news.ycombinator.com/");
    assert.equal(browserCalls[0].userInitiated, true);
    assert.equal(browserCalls[0].args.action, "open");

    // 7. Back + Reload + New Tab
    const backRes = await fetch(`${base}/viewer/browser/nav?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "back" }),
    });
    assert.equal(backRes.status, 200);
    assert.equal((await backRes.json()).url, "https://example.com/");

    const ntRes = await fetch(`${base}/viewer/browser/nav?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "new_tab" }),
    });
    assert.equal(ntRes.status, 200);
    assert.equal((await ntRes.json()).browserState.tabs.length, 3);

    // 8. Switch tab by targetId uses CDP /json/activate/<id>
    const swRes = await fetch(`${base}/viewer/browser/nav?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "switch_tab", id: "TAB_BBB_2222" }),
    });
    assert.equal(swRes.status, 200);
    const swData = await swRes.json();
    assert.equal(swData.ok, true);
    assert.equal(swData.url, "https://docs.example.com/");
    assert.ok(activatedIds.includes("TAB_BBB_2222"));

    // 9. Verify helper direct calls against mock CDP
    const directState = await fetchCdpBrowserState({ cdpPort });
    assert.equal(directState.activeId, "TAB_BBB_2222");
    assert.equal(await activateCdpTab({ cdpPort, targetId: "TAB_AAA_1111" }), true);
    assert.equal(await closeCdpTab({ cdpPort, targetId: "../bad" }), false);
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r));
    cdpServer.close();
    udsServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("viewer.html ships built-in remote browser bar with full controls and responsive layout", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer.html"), "utf8");
  for (const id of [
    "browserBar",
    "browserBarToggleBtn",
    "browserBarCloseBtn",
    "browserBackBtn",
    "browserForwardBtn",
    "browserReloadBtn",
    "browserNewTabBtn",
    "browserUrlForm",
    "browserUrlInput",
    "browserTabSelect",
    "browserBackendBadge",
    "browserResSelect",
    "browserControlBtn",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `viewer.html missing #${id}`);
  }
  assert.ok(html.includes("./browser/state"), "viewer.html must poll ./browser/state");
  assert.ok(html.includes("./browser/nav"), "viewer.html must post to ./browser/nav");
  assert.ok(html.includes('es.addEventListener("browser_state"'), "viewer.html must listen for SSE browser_state");
  assert.ok(html.includes("#stageWrap.browser-bar-open #stage"), "viewer.html must offset #stage when browser bar is open");

  // Regression guard: browser bar state variables must be declared BEFORE updateHud() / createToolDrawerController()
  // so synchronous syncDockLayout() -> updateHud() -> syncBrowserBarHud() never hits TDZ ReferenceError (black screen).
  const idxUpdateHud = html.indexOf("function updateHud(");
  const idxDrawerInit = html.indexOf("createToolDrawerController(");
  assert.ok(idxUpdateHud > 0 && idxDrawerInit > idxUpdateHud, "expected updateHud before createToolDrawerController");
  for (const decl of [
    "const BROWSER_BAR_STORAGE_KEY =",
    "let runtimeBackend =",
    "let browserBarOpen =",
    "let browserBarBusy =",
    "let browserBarPollTimer =",
    "let browserBarLastTabs =",
  ]) {
    const pos = html.indexOf(decl);
    assert.ok(pos > 0 && pos < idxUpdateHud, `${decl} must be declared before updateHud() to avoid TDZ black screen`);
  }
});
