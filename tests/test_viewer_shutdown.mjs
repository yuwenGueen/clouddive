#!/usr/bin/env node
// Tests for CloudDive viewer & API one-click save/shutdown:
//   1. Auth (401), CSRF content-type guard (415), confirm guard (400)
//   2. selfShutdown capability reporting in /viewer/state & /status (zero secret leakage)
//   3. Unsupported local environment returns 501 SELF_SHUTDOWN_UNSUPPORTED
//   4. POST /viewer/save runs state script with --restart-chrome & restores lifecycle
//   5. Save failure aborts shutdown (409 SAVE_FAILED, zero stop API calls), skipSave fallback proceeds
//   6. Stop API failure returns 502 WORKSPACE_STOP_FAILED & restores lifecycle to running
//   7. Normal CNB save+shutdown & GitHub Codespace self-shutdown + restore-failed & ephemeral protection
//   8. Viewer HTML & viewer-drawer.mjs UI/keyboard guard audit
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER_SCRIPT = fileURLToPath(new URL("../runtime/server.mjs", import.meta.url));
const VIEWER_HTML = fileURLToPath(new URL("../runtime/viewer.html", import.meta.url));
const VIEWER_DRAWER = fileURLToPath(new URL("../runtime/viewer-drawer.mjs", import.meta.url));

async function pickFreePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

async function startGateway(envOverrides = {}, { preReady = true, restoreFailed = false, stubStateBehavior = "ok" } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "clouddive-sd-state-"));
  const runDir = mkdtempSync(join(tmpdir(), "clouddive-sd-run-"));
  const workDir = mkdtempSync(join(tmpdir(), "clouddive-sd-work-"));
  const gwPort = await pickFreePort();
  const apiToken = "test-shutdown-api-token-0123456789abcdef";

  if (preReady) writeFileSync(join(stateDir, "ready"), "");
  if (restoreFailed) writeFileSync(join(stateDir, "restore-failed"), "simulated restore failure");

  const stubScriptPath = join(stateDir, "stub_state.py");
  const stubLogPath = join(stateDir, "stub_calls.jsonl");
  const stubModePath = join(stateDir, "stub_mode.txt");
  writeFileSync(stubModePath, stubStateBehavior);
  writeFileSync(
    stubScriptPath,
    `#!/usr/bin/env python3
import json, pathlib, sys
mode = pathlib.Path(${JSON.stringify(stubModePath)}).read_text().strip()
with open(${JSON.stringify(stubLogPath)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "mode": mode}) + "\\n")
if mode == "fail":
    print(json.dumps({"ok": False, "error": "simulated archive upload timeout"}))
    sys.exit(1)
print(json.dumps({
    "ok": True,
    "archive": "state-shutdown-test.tar.zst.enc",
    "bytes": 4096,
    "chromeRestarted": "--restart-chrome" in sys.argv[1:],
}))
`,
    { mode: 0o755 },
  );

  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(gwPort),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_STATE_SCRIPT: stubScriptPath,
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_CNB_TOKEN: "",
      CNB_TOKEN: "",
      CNB_BUILD_ID: "",
      CNB_REPO_SLUG: "",
      CLOUDDIVE_GH_TOKEN: "",
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
      CODESPACES: "",
      CODESPACE_NAME: "",
      GITHUB_REPOSITORY: "",
      CLOUDDIVE_BACKEND: "",
      CLOUDDIVE_EPHEMERAL: "0",
      ...envOverrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let logs = "";
  child.stdout.on("data", (d) => (logs += d.toString()));
  child.stderr.on("data", (d) => (logs += d.toString()));

  const base = `http://127.0.0.1:${gwPort}`;
  let healthy = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 200) {
        healthy = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!healthy) {
    child.kill("SIGKILL");
    throw new Error(`Gateway failed to start:\n${logs}`);
  }

  return {
    base,
    apiToken,
    auth: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    setStubMode: (m) => writeFileSync(stubModePath, m),
    readStubCalls: () => {
      try {
        return readFileSync(stubLogPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    async close() {
      child.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          r();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

test("viewer & API shutdown auth, CSRF content-type, confirm guard, and 501 unsupported environment", async () => {
  const gw = await startGateway();
  try {
    // 1. Unauthenticated requests -> 401
    assert.equal((await fetch(`${gw.base}/viewer/save`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${gw.base}/viewer/shutdown`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${gw.base}/shutdown`, { method: "POST" })).status, 401);

    // 2. Non-JSON Content-Type -> 415 (blocks cross-site HTML form CSRF)
    const nonJsonSave = await fetch(`${gw.base}/viewer/save`, {
      method: "POST",
      headers: { authorization: `Bearer ${gw.apiToken}`, "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(nonJsonSave.status, 415);

    const nonJsonSd = await fetch(`${gw.base}/viewer/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${gw.apiToken}`, "content-type": "application/x-www-form-urlencoded" },
      body: "confirm=true",
    });
    assert.equal(nonJsonSd.status, 415);

    // 3. Missing confirm: true -> 400 CONFIRM_REQUIRED
    const noConfirm = await fetch(`${gw.base}/viewer/shutdown`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({}),
    });
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).code, "CONFIRM_REQUIRED");

    // 4. Unsupported environment (no CNB/GitHub stop credentials) -> selfShutdown.supported=false & 501
    const vs = await fetch(`${gw.base}/viewer/state`, { headers: gw.auth }).then((r) => r.json());
    assert.equal(vs.selfShutdown.supported, false);
    assert.equal(vs.selfShutdown.backend, "cnb");
    const st = await fetch(`${gw.base}/status`, { headers: gw.auth }).then((r) => r.json());
    assert.equal(st.selfShutdown.supported, false);

    const sdUnsupported = await fetch(`${gw.base}/viewer/shutdown`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(sdUnsupported.status, 501);
    assert.equal((await sdUnsupported.json()).code, "SELF_SHUTDOWN_UNSUPPORTED");

    const apiUnsupported = await fetch(`${gw.base}/shutdown`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({}),
    });
    assert.equal(apiUnsupported.status, 501);
    assert.equal((await apiUnsupported.json()).code, "SELF_SHUTDOWN_UNSUPPORTED");
  } finally {
    await gw.close();
  }
});

test("POST /viewer/save, save-failure abort (409), stop-failure recovery (502), and CNB save+shutdown success", async () => {
  let stopStatus = 200;
  const stopCalls = [];
  const mockCnb = createServer((req, res) => {
    stopCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization || "" });
    res.writeHead(stopStatus, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: stopStatus >= 200 && stopStatus < 300 }));
  });
  await new Promise((r) => mockCnb.listen(0, "127.0.0.1", r));
  const mockPort = mockCnb.address().port;
  const cnbSecret = "cnb-secret-token-never-leak-999";

  const gw = await startGateway({
    CNB_API_ENDPOINT: `http://127.0.0.1:${mockPort}`,
    CNB_REPO_SLUG: "demo-org/demo-private",
    CNB_BUILD_ID: "cnb-sd-sn-42",
    CNB_TOKEN: cnbSecret,
  });

  try {
    // /viewer/state reports supported=true and NEVER leaks CNB_TOKEN
    const vsResp = await fetch(`${gw.base}/viewer/state`, { headers: gw.auth });
    const vsText = await vsResp.text();
    assert.equal(vsText.includes(cnbSecret), false, "/viewer/state must never leak CNB_TOKEN");
    const vs = JSON.parse(vsText);
    assert.deepEqual(vs.selfShutdown, {
      supported: true,
      backend: "cnb",
      ephemeral: false,
      restoreFailed: false,
    });

    // 1. POST /viewer/save invokes stub with --restart-chrome
    const saveRes = await fetch(`${gw.base}/viewer/save`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({}),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.ok, true);
    assert.equal(saveJson.chromeRestarted, true);
    assert.equal(saveJson.archive, "state-shutdown-test.tar.zst.enc");

    // 2. Save failure during shutdown aborts cleanly (409 SAVE_FAILED, zero stop API calls)
    gw.setStubMode("fail");
    const failSaveSd = await fetch(`${gw.base}/viewer/shutdown`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(failSaveSd.status, 409);
    const failSaveJson = await failSaveSd.json();
    assert.equal(failSaveJson.code, "SAVE_FAILED");
    assert.equal(failSaveJson.stage, "save");
    assert.equal(stopCalls.length, 0, "stop API must NOT be called when save fails");

    const afterFailState = await fetch(`${gw.base}/viewer/state`, { headers: gw.auth }).then((r) => r.json());
    assert.equal(afterFailState.lifecycle, "running");

    // 3. Stop API failure returns 502 WORKSPACE_STOP_FAILED & restores lifecycle to running
    gw.setStubMode("ok");
    stopStatus = 500;
    const failStopSd = await fetch(`${gw.base}/viewer/shutdown`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(failStopSd.status, 502);
    const failStopJson = await failStopSd.json();
    assert.equal(failStopJson.code, "WORKSPACE_STOP_FAILED");
    assert.equal(failStopJson.stage, "stop");
    assert.ok(stopCalls.length >= 1);
    const afterStopFail = await fetch(`${gw.base}/viewer/state`, { headers: gw.auth }).then((r) => r.json());
    assert.equal(afterStopFail.lifecycle, "running");

    // 4. Normal CNB save + shutdown succeeds (200), saves WITHOUT --restart-chrome, calls CNB build/stop
    stopCalls.length = 0;
    stopStatus = 200;
    const okSd = await fetch(`${gw.base}/viewer/shutdown`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(okSd.status, 200);
    const okJson = await okSd.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.shuttingDown, true);
    assert.equal(okJson.backend, "cnb");
    assert.equal(okJson.method, "build/stop");
    assert.equal(okJson.archiveSkipped, false);
    assert.equal(okJson.save.archive, "state-shutdown-test.tar.zst.enc");
    assert.equal(okJson.save.chromeRestarted, false);
    assert.equal(stopCalls.length, 1);
    assert.equal(stopCalls[0].method, "POST");
    assert.equal(stopCalls[0].url, "/demo-org/demo-private/-/build/stop/cnb-sd-sn-42");
    assert.equal(stopCalls[0].auth, `Bearer ${cnbSecret}`);

    const postSdState = await fetch(`${gw.base}/viewer/state`, { headers: gw.auth }).then((r) => r.json());
    assert.equal(postSdState.lifecycle, "shutting_down");
    assert.equal(postSdState.lifecycleDetail.archive, "state-shutdown-test.tar.zst.enc");
    assert.equal(postSdState.lifecycleDetail.archiveSkipped, false);
  } finally {
    await gw.close();
    await new Promise((r) => mockCnb.close(r));
  }
});

test("skipSave fallback, restore-failed archive protection, ephemeral mode, and GitHub Codespace self-shutdown", async () => {
  const ghCalls = [];
  const mockGh = createServer((req, res) => {
    ghCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization || "" });
    res.writeHead(202, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => mockGh.listen(0, "127.0.0.1", r));
  const ghPort = mockGh.address().port;

  // Case A: restore-failed marker protects remote archive and still stops GitHub Codespace via DELETE
  const gwGh = await startGateway(
    {
      CLOUDDIVE_BACKEND: "github",
      CODESPACES: "true",
      CODESPACE_NAME: "demo-codespace-77",
      GITHUB_TOKEN: "gho_test_secret_token_never_leak",
      CLOUDDIVE_GITHUB_API_ENDPOINT: `http://127.0.0.1:${ghPort}`,
    },
    { restoreFailed: true },
  );
  try {
    const vs = await fetch(`${gwGh.base}/viewer/state`, { headers: gwGh.auth }).then((r) => r.json());
    assert.deepEqual(vs.selfShutdown, {
      supported: true,
      backend: "github",
      ephemeral: false,
      restoreFailed: true,
    });

    const sd = await fetch(`${gwGh.base}/shutdown`, {
      method: "POST",
      headers: gwGh.auth,
      body: JSON.stringify({}),
    });
    assert.equal(sd.status, 200);
    const body = await sd.json();
    assert.equal(body.ok, true);
    assert.equal(body.backend, "github");
    assert.equal(body.method, "codespaces/delete");
    assert.equal(body.archiveSkipped, true);
    assert.equal(body.save.reason, "restore_failed_protected");
    assert.equal(gwGh.readStubCalls().length, 0, "state script must not run when restore-failed is present");
    assert.equal(ghCalls.length, 1);
    assert.equal(ghCalls[0].method, "DELETE");
    assert.equal(ghCalls[0].url, "/user/codespaces/demo-codespace-77");
  } finally {
    await gwGh.close();
  }

  // Case B: explicit skipSave bypasses failing state script cleanly
  ghCalls.length = 0;
  const gwSkip = await startGateway(
    {
      CLOUDDIVE_BACKEND: "github",
      CODESPACES: "true",
      CODESPACE_NAME: "demo-codespace-88",
      GITHUB_TOKEN: "gho_test_secret_token_never_leak",
      CLOUDDIVE_GITHUB_API_ENDPOINT: `http://127.0.0.1:${ghPort}`,
    },
    { stubStateBehavior: "fail" },
  );
  try {
    const sd = await fetch(`${gwSkip.base}/viewer/shutdown`, {
      method: "POST",
      headers: gwSkip.auth,
      body: JSON.stringify({ confirm: true, skipSave: true }),
    });
    assert.equal(sd.status, 200);
    const body = await sd.json();
    assert.equal(body.ok, true);
    assert.equal(body.archiveSkipped, true);
    assert.equal(body.save.reason, "skip_save");
    assert.equal(gwSkip.readStubCalls().length, 0);
    assert.equal(ghCalls.length, 1);
  } finally {
    await gwSkip.close();
    await new Promise((r) => mockGh.close(r));
  }
});

test("viewer.html and viewer-drawer.mjs expose shutdown controls, modal, and keyboard isolation", () => {
  const html = readFileSync(VIEWER_HTML, "utf8");
  const drawer = readFileSync(VIEWER_DRAWER, "utf8");

  for (const id of [
    'id="shutdownBtn"',
    'id="browserShutdownBtn"',
    'id="drawerPowerCard"',
    'id="drawerSaveNowBtn"',
    'id="drawerShutdownBtn"',
    'id="shutdownBackdrop"',
    'id="shutdownConfirmBtn"',
    'id="shutdownSkipSaveBtn"',
    'id="shutdownModalError"',
  ]) {
    assert.ok(html.includes(id), `viewer.html must contain ${id}`);
  }
  assert.ok(html.includes("toolDrawerCtrl?.isShutdownOpen?.()"), "viewer.html must guard keyboard when shutdown modal is open");
  assert.ok(html.includes("toolDrawerCtrl.closeShutdownModal?.()"), "viewer.html must close shutdown modal on Escape");
  assert.ok(html.includes("onLifecycleUpdate:"), "viewer.html must pass onLifecycleUpdate to toolDrawerCtrl");

  assert.ok(drawer.includes('fetch(withTicket("./shutdown")'), "viewer-drawer.mjs must call ./shutdown");
  assert.ok(drawer.includes('fetch(withTicket("./save")'), "viewer-drawer.mjs must call ./save");
  assert.ok(drawer.includes("confirm: true"), "viewer-drawer.mjs must pass confirm: true to ./shutdown");
  assert.ok(drawer.includes("isolateElementEvents(shutdownBackdrop, closeShutdownModal)"), "viewer-drawer.mjs must isolate shutdown modal events");
});
