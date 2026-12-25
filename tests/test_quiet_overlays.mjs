#!/usr/bin/env node
// Unit & integration tests for CloudDive Plan B Phase 2 (3-layer auto-overlay quiet controls):
//   1. Container env CLOUDDIVE_AUTO_OVERLAY=0/off/none disables emitAutoActionOverlay & emitBrowserResultOverlay
//      while preserving explicit POST /overlay and handoff warning callouts; exposes autoOverlay in /status & /viewer/state.
//   2. GET/POST /viewer/preferences (viewerAuthorized protected) toggles autoOverlay at runtime, clears active auto overlays
//      without disturbing manual/handoff overlays, and broadcasts SSE `preferences`.
//   3. Per-call quiet: true and no_overlay: true (both top-level and inside args) on POST /browser & POST /desktop
//      suppress auto callout/cursor/target-box without forwarding quiet/no_overlay to downstream RPCs.
//   4. Ticket redirect /viewer?ticket=...&overlay=0 preserves overlay=0/1 cleanly and strips invalid values.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_SCRIPT = fileURLToPath(new URL("../runtime/server.mjs", import.meta.url));
const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-quiet-test-"));

async function findFreePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function startTestGateway({ autoOverlayEnv }) {
  const tag = Math.random().toString(16).slice(2, 8);
  const stateDir = join(tmpRoot, `st-${tag}`);
  const runDir = join(tmpRoot, `rn-${tag}`);
  const workDir = join(tmpRoot, `wk-${tag}`);
  const binDir = join(tmpRoot, `bin-${tag}`);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");
  writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));

  const fakeXdotool = join(binDir, "fake-xdotool.sh");
  writeFileSync(fakeXdotool, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(fakeXdotool, 0o755);

  const browserCalls = [];
  const autoSock = join(runDir, "automation.sock");
  const autoSrv = createNetServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        let result;
        if (req.method === "system.ping") {
          result = { ok: true };
        } else if (req.method === "browser.execute") {
          browserCalls.push(req.params?.args || {});
          result = {
            exitCode: 0,
            result: { ok: true, action: req.params?.args?.action },
            _overlay: { x: 400, y: 300, box: { x: 350, y: 280, width: 100, height: 40 } },
          };
        } else {
          result = { exitCode: 0, result: { ok: true } };
        }
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
      }
    });
  });
  await new Promise((r) => autoSrv.listen(autoSock, r));

  const port = await findFreePort();
  const apiToken = "quiet-test-token-0123456789abcdef";
  const env = {
    ...process.env,
    CLOUDDIVE_HOST: "127.0.0.1",
    CLOUDDIVE_PORT: String(port),
    CLOUDDIVE_STATE_DIR: stateDir,
    CLOUDDIVE_RUN_DIR: runDir,
    CLOUDDIVE_CWD: workDir,
    CLOUDDIVE_XDOTOOL_BIN: fakeXdotool,
    CLOUDDIVE_API_TOKEN: apiToken,
    CLOUDDIVE_EPHEMERAL: "1",
    CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
  };
  if (autoOverlayEnv !== undefined) {
    env.CLOUDDIVE_AUTO_OVERLAY = autoOverlayEnv;
  } else {
    delete env.CLOUDDIVE_AUTO_OVERLAY;
  }

  const child = spawn(process.execPath, [SERVER_SCRIPT], { env, stdio: ["ignore", "pipe", "pipe"] });
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  return {
    port,
    apiToken,
    auth: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    browserCalls,
    close() {
      child.kill("SIGKILL");
      try { autoSrv.close(); } catch {}
    },
  };
}

try {
  // -------------------------------------------------------------------------
  // Part A: Container env CLOUDDIVE_AUTO_OVERLAY=0 disables auto overlays
  //         while preserving explicit POST /overlay & handoff warning banners,
  //         and POST /viewer/preferences toggles runtime behavior cleanly.
  // -------------------------------------------------------------------------
  const gwOff = await startTestGateway({ autoOverlayEnv: "0" });
  try {
    const base = `http://127.0.0.1:${gwOff.port}`;
    const auth = gwOff.auth;

    // 1. Unauthenticated /viewer/preferences must return 401
    assert.equal((await fetch(`${base}/viewer/preferences`)).status, 401);
    assert.equal(
      (await fetch(`${base}/viewer/preferences`, { method: "POST", body: '{"autoOverlay":true}' })).status,
      401,
    );

    // 2. /status, /viewer/state, /viewer/preferences all report autoOverlay: false & default autoReturnMs: 60000
    const st = await fetch(`${base}/status`, { headers: auth }).then((r) => r.json());
    assert.equal(st.autoOverlay, false);
    assert.equal(st.autoReturnMs, 60000);
    assert.equal(st.autoReturnEnabled, true);
    assert.equal(st.control.autoReturnMs, 60000);
    const vs = await fetch(`${base}/viewer/state`, { headers: auth }).then((r) => r.json());
    assert.equal(vs.autoOverlay, false);
    assert.equal(vs.autoReturnMs, 60000);
    assert.equal(vs.autoReturnEnabled, true);
    const pr = await fetch(`${base}/viewer/preferences`, { headers: auth }).then((r) => r.json());
    assert.equal(typeof pr.runtimeMode?.modeBootId, "string");
    assert.ok(pr.runtimeMode.modeBootId.length > 0);
    assert.equal(pr.runtimeMode?.modeEpoch, 0);
    assert.deepEqual(pr, {
      ok: true,
      autoOverlay: false,
      autoReturnMs: 60000,
      autoReturnEnabled: true,
      runtimeMode: {
        hostMode: "cloud",
        embeddedChat: "visible",
        compactBar: false,
        chatPersistPolicy: "default",
        hostCapabilities: { modelInject: false, nativeNotify: false },
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeBootId: pr.runtimeMode.modeBootId,
        modeEpoch: 0,
      },
    });

    // 3. Browser & desktop actions emit ZERO auto overlays when CLOUDDIVE_AUTO_OVERLAY=0
    const b1 = await fetch(`${base}/browser`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ args: { action: "click", ref: 5, intent: "Should be quiet" } }),
    });
    assert.equal(b1.status, 200);
    const d1 = await fetch(`${base}/desktop`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ args: { action: "click", x: 100, y: 120, intent: "Desktop quiet" } }),
    });
    assert.equal(d1.status, 200);
    let ov = await fetch(`${base}/overlay`, { headers: auth }).then((r) => r.json());
    assert.equal(ov.count, 0, `Expected 0 auto overlays when CLOUDDIVE_AUTO_OVERLAY=0, got ${JSON.stringify(ov.items)}`);

    // 4. Explicit POST /overlay and handoff warning banner STILL work
    const manualRes = await fetch(`${base}/overlay`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        items: [
          { id: "handoff-callout", type: "callout", tone: "warning", text: "Please scan QR", ttlMs: 0 },
          { id: "manual-box", type: "box", x: 20, y: 20, width: 100, height: 50, ttlMs: 0 },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(manualRes.ok, true);
    assert.equal(manualRes.count, 2);
    assert.equal(manualRes.items.every((it) => it.auto === false), true);

    // 5. Connect SSE and verify initial preferences event + live toggle via POST /viewer/preferences
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${base}/viewer/events`, {
      headers: { authorization: `Bearer ${gwOff.apiToken}` },
      signal: sseAbort.signal,
    });
    const sseEvents = [];
    const reader = sseResp.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = "";
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += dec.decode(value, { stream: true });
          let sep;
          while ((sep = sseBuf.indexOf("\n\n")) >= 0) {
            const blk = sseBuf.slice(0, sep);
            sseBuf = sseBuf.slice(sep + 2);
            const ev = blk.split("\n").find((l) => l.startsWith("event: "));
            const dt = blk.split("\n").find((l) => l.startsWith("data: "));
            if (ev && dt) sseEvents.push({ event: ev.slice(7), data: JSON.parse(dt.slice(6)) });
          }
        }
      } catch {}
    })();
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(sseEvents.some((e) => e.event === "preferences" && e.data.autoOverlay === false));

    // Invalid payload returns 400
    const badPref = await fetch(`${base}/viewer/preferences`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ autoOverlay: "maybe" }),
    });
    assert.equal(badPref.status, 400);
    const badAutoRet = await fetch(`${base}/viewer/preferences`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ autoReturnMs: "not-a-number" }),
    });
    assert.equal(badAutoRet.status, 400);

    // Hot-update autoReturnEnabled & autoReturnMs via POST /viewer/preferences + SSE broadcast
    const retOff = await fetch(`${base}/viewer/preferences`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ autoReturnEnabled: false }),
    }).then((r) => r.json());
    assert.equal(retOff.ok, true);
    assert.equal(retOff.autoReturnMs, 0);
    assert.equal(retOff.autoReturnEnabled, false);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(sseEvents.some((e) => e.event === "preferences" && e.data.autoReturnMs === 0 && e.data.autoReturnEnabled === false));

    const retCustom = await fetch(`${base}/viewer/preferences`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ autoReturnMs: 12000 }),
    }).then((r) => r.json());
    assert.equal(retCustom.ok, true);
    assert.equal(retCustom.autoReturnMs, 12000);
    assert.equal(retCustom.autoReturnEnabled, true);

    const retClamped = await fetch(`${base}/viewer/preferences`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ autoReturnMs: 1000 }),
    }).then((r) => r.json());
    assert.equal(retClamped.autoReturnMs, 5000);

    // Enable autoOverlay via POST /viewer/preferences
    const prefOn = await fetch(`${base}/viewer/preferences`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ autoOverlay: true }),
    }).then((r) => r.json());
    assert.equal(prefOn.ok, true);
    assert.equal(prefOn.autoOverlay, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(sseEvents.some((e) => e.event === "preferences" && e.data.autoOverlay === true));

    // Remove handoff-callout, then verify browser action now emits auto overlays tagged auto: true
    await fetch(`${base}/overlay?id=handoff-callout`, { method: "DELETE", headers: auth });
    await fetch(`${base}/browser`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ args: { action: "click", ref: 9, intent: "Now visible" } }),
    });
    ov = await fetch(`${base}/overlay`, { headers: auth }).then((r) => r.json());
    assert.ok(ov.items.some((it) => it.id === "ai-callout" && it.auto === true));
    assert.ok(ov.items.some((it) => it.id === "ai-cursor" && it.auto === true));
    assert.ok(ov.items.some((it) => it.id === "ai-target-box" && it.auto === true));
    assert.ok(ov.items.some((it) => it.id === "manual-box" && it.auto === false));

    // Toggle autoOverlay back OFF -> clears auto overlays immediately while keeping manual-box intact!
    const prefOff = await fetch(`${base}/viewer/preferences`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ autoOverlay: false }),
    }).then((r) => r.json());
    assert.equal(prefOff.ok, true);
    assert.equal(prefOff.autoOverlay, false);
    assert.ok(prefOff.clearedAutoOverlays >= 3);
    ov = await fetch(`${base}/overlay`, { headers: auth }).then((r) => r.json());
    assert.equal(ov.count, 1);
    assert.equal(ov.items[0].id, "manual-box");

    sseAbort.abort();
    await pump;
  } finally {
    gwOff.close();
  }

  // -------------------------------------------------------------------------
  // Part B: Default CLOUDDIVE_AUTO_OVERLAY (on) + per-call quiet / no_overlay
  //         + ticket redirect ?overlay=0 preservation
  // -------------------------------------------------------------------------
  const gwOn = await startTestGateway({ autoOverlayEnv: undefined });
  try {
    const base = `http://127.0.0.1:${gwOn.port}`;
    const auth = gwOn.auth;

    const st = await fetch(`${base}/status`, { headers: auth }).then((r) => r.json());
    assert.equal(st.autoOverlay, true);

    // Per-call quiet: true inside args on /browser
    await fetch(`${base}/browser`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ args: { action: "click", ref: 1, intent: "Suppressed", quiet: true } }),
    });
    let ov = await fetch(`${base}/overlay`, { headers: auth }).then((r) => r.json());
    assert.equal(ov.count, 0, "browser args.quiet=true must skip auto overlays");
    assert.equal("quiet" in gwOn.browserCalls[gwOn.browserCalls.length - 1], false, "quiet must be stripped before RPC");

    // Per-call no_overlay: true at top-level on /browser
    await fetch(`${base}/browser`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ no_overlay: true, args: { action: "open", url: "https://example.com" } }),
    });
    ov = await fetch(`${base}/overlay`, { headers: auth }).then((r) => r.json());
    assert.equal(ov.count, 0, "browser top-level no_overlay=true must skip auto overlays");

    // Per-call quiet: true and no_overlay: true on /desktop
    await fetch(`${base}/desktop`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ args: { action: "click", x: 100, y: 200, quiet: true } }),
    });
    await fetch(`${base}/desktop`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ no_overlay: true, args: { action: "type", value: "abc" } }),
    });
    ov = await fetch(`${base}/overlay`, { headers: auth }).then((r) => r.json());
    assert.equal(ov.count, 0, "desktop quiet/no_overlay must skip auto overlays");

    // Subsequent normal call STILL emits auto overlays
    await fetch(`${base}/desktop`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ args: { action: "click", x: 250, y: 180 } }),
    });
    ov = await fetch(`${base}/overlay`, { headers: auth }).then((r) => r.json());
    assert.ok(ov.items.some((it) => it.type === "cursor" && it.x === 250 && it.y === 180));

    // Ticket redirect preserves ?overlay=0 / ?overlay=1 and drops bogus values
    const tData = await fetch(`${base}/viewer-ticket`, { method: "POST", headers: auth }).then((r) => r.json());
    const r0 = await fetch(`${base}/viewer?ticket=${encodeURIComponent(tData.ticket)}&overlay=0`, { redirect: "manual" });
    assert.equal(r0.status, 302);
    assert.equal(r0.headers.get("location"), "/viewer/index.html?overlay=0");

    const r1 = await fetch(`${base}/viewer?ticket=${encodeURIComponent(tData.ticket)}&overlay=true&quality=ultra`, { redirect: "manual" });
    assert.equal(r1.status, 302);
    assert.equal(r1.headers.get("location"), "/viewer/index.html?quality=ultra&overlay=1");

    const rBad = await fetch(`${base}/viewer?ticket=${encodeURIComponent(tData.ticket)}&overlay=bogus`, { redirect: "manual" });
    assert.equal(rBad.status, 302);
    assert.equal(rBad.headers.get("location"), "/viewer/index.html");
  } finally {
    gwOn.close();
  }

  console.log("PASS test_quiet_overlays.mjs (CLOUDDIVE_AUTO_OVERLAY=0, /viewer/preferences auth+SSE+auto-clear, per-call quiet/no_overlay, ?overlay=0 redirect preservation)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
