#!/usr/bin/env node
// Comprehensive Wave 2 unit & integration tests:
//   1. Viewer Side-by-Side Dock Mode (viewer-math.mjs + viewer-drawer.mjs + viewer.html):
//      - normalizeDockMode, clampDockWidth, resolveEffectiveDockMode (>=1024px vs <1024px overlay fallback, embed/closed)
//      - computeDockedStageRect + computeViewportLayout + mapDesktopToClient/mapClientToDesktop <=1px round-trip
//        across left dock, right dock, overlay, and zoomed+panned states
//      - localStorage dockMode & dockWidth persistence helpers
//      - viewer.html & viewer-drawer.mjs structural checks (ResizeObserver, #appShell, #dockResizer, #drawerDockControls,
//        #hud inside #stageWrap, CLIENT_VIEWER_MODULES frontend-only audit)
//   2. Smooth Cursor Glide + Edge-Clamped Micro Pill + Soft Blue Click Halo + Restrained Auto-Overlay:
//      - easeInOutCubic, computeCursorGlideDuration, sampleCursorGlidePoint (endpoints, smooth arc, reducedMotion)
//      - computeCursorPillPlacement (normal bottom-right + right/bottom/corner edge clamping)
//      - server.mjs E2E verifying routine browser click/fill/type/hover/select/scroll & batch steps without --intent
//        emit ONLY lightweight cursor with 3-12 char label (NO top callout / target-box), while --intent, open/new_tab,
//        explicit POST /overlay, and handoff warning remain preserved, and CLOUDDIVE_AUTO_OVERLAY=0 / quiet still work
//   3. Compact Live Running Timer Pill & Collapsible Steps in AI Chat (viewer-chat.mjs + chat-agent.mjs + viewer.html):
//      - formatElapsedTimer & formatLiveRunPillText (thinking, streaming, browser batch 4/12 stepLabel, web_search, exec, desktop)
//      - chat-agent.mjs tool_progress SSE event forwarding stepLabel during browser batch
//      - viewer-chat.mjs strict zero-innerHTML XSS audit + #chatRunPill structure
//   4. Wave 2 Browser Primitives Wiring (server.mjs + live-providers.mjs + live-tasks.mjs + chat-agent.mjs):
//      - batch accepts dialog, fetch, and state-based wait (state=hidden, url, ref, role, timeout_seconds up to 30s)
//      - batch rejects invalid wait state and missing fetch url with 400
//      - live-providers.mjs declarations, normalizeCopilotToolCall, live-tasks.mjs receipt(), chat-agent.mjs summaries/prompts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildChatSystemPrompt, createChatAgent, summarizeToolArgs, summarizeToolResult } from "../runtime/chat-agent.mjs";
import { createChatSecretsManager } from "../runtime/chat-secrets.mjs";
import {
  COPILOT_FUNCTION_DECLARATIONS,
  buildDefaultSystemInstruction,
  normalizeCopilotToolCall,
} from "../runtime/live-providers.mjs";
import { receipt } from "../runtime/live-tasks.mjs";
import { formatElapsedTimer, formatLiveRunPillText } from "../runtime/viewer-chat.mjs";
import {
  DOCK_MODE_STORAGE_KEY,
  DOCK_WIDTH_STORAGE_KEY,
  loadInitialDockMode,
  loadInitialDockWidth,
  saveDockMode,
  saveDockWidth,
} from "../runtime/viewer-drawer.mjs";
import {
  DOCK_MIN_VIEWPORT_WIDTH,
  clampDockWidth,
  computeDockedStageRect,
  computeViewportLayout,
  mapClientToDesktop,
  mapDesktopToClient,
  normalizeDockMode,
  resolveEffectiveDockMode,
} from "../runtime/viewer-math.mjs";
import {
  CURSOR_GLIDE_MAX_MS,
  CURSOR_GLIDE_MIN_MS,
  computeCursorGlideDuration,
  computeCursorPillPlacement,
  easeInOutCubic,
  sampleCursorGlidePoint,
} from "../runtime/viewer-overlay.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const VIEWER_HTML_PATH = join(ROOT, "runtime", "viewer.html");
const VIEWER_DRAWER_PATH = join(ROOT, "runtime", "viewer-drawer.mjs");
const VIEWER_OVERLAY_PATH = join(ROOT, "runtime", "viewer-overlay.mjs");
const VIEWER_CHAT_PATH = join(ROOT, "runtime", "viewer-chat.mjs");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-wave2-"));

async function findFreePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(String(k)); },
    _map: map,
  };
}

async function startWave2Gateway({ extraEnv = {}, onBrowserExecute = null } = {}) {
  const tag = Math.random().toString(16).slice(2, 8);
  const stateDir = join(tmpRoot, `st-${tag}`);
  const runDir = join(tmpRoot, `rn-${tag}`);
  const workDir = join(tmpRoot, `wk-${tag}`);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");
  writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));

  const browserCalls = [];
  const autoSock = join(runDir, "automation.sock");
  const autoSrv = createNetServer((sock) => {
    sock.on("error", () => {});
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
        (async () => {
          let result;
          if (req.method === "system.ping") {
            result = { ok: true };
          } else if (req.method === "browser.detach") {
            result = { ok: true, detached: true };
          } else if (req.method === "browser.execute") {
            const args = req.params?.args || {};
            browserCalls.push({ args, revision: req.params?.revision });
            if (onBrowserExecute) {
              result = await onBrowserExecute(args, req.params, browserCalls.length);
            } else {
              result = {
                exitCode: 0,
                result: {
                  ok: true,
                  action: args.action,
                  url: args.url || "https://example.test/home",
                  title: "Example Home",
                },
                _overlay: { x: 420, y: 260, box: { x: 380, y: 240, width: 90, height: 36 } },
              };
            }
          } else {
            result = { exitCode: 0, result: { ok: true } };
          }
          if (!sock.destroyed) {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
          }
        })().catch(() => {});
      }
    });
  });
  await new Promise((r) => autoSrv.listen(autoSock, r));

  const port = await findFreePort();
  const apiToken = "wave2-test-token-0123456789abcdef";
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
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_CDP_IDLE_DETACH_MS: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${base}/health`)).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }

  return {
    base,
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
  // =========================================================================
  // 1. Viewer Side-by-Side Dock Mode & Coordinate Precision
  // =========================================================================
  {
    assert.equal(DOCK_MIN_VIEWPORT_WIDTH, 1024);
    assert.equal(normalizeDockMode("left"), "left");
    assert.equal(normalizeDockMode("RIGHT"), "right");
    assert.equal(normalizeDockMode("overlay"), "overlay");
    assert.equal(normalizeDockMode("bogus"), "right");

    assert.equal(clampDockWidth(null, 1440), 403);
    assert.equal(clampDockWidth(100, 1440), 300);
    assert.equal(clampDockWidth(900, 1440), 540);
    assert.equal(clampDockWidth(500, 1024), 491); // 48% cap on narrower desktop

    // >= 1024px defaults to side-by-side dock; < 1024px falls back to overlay; closed/embed stays closed
    assert.equal(resolveEffectiveDockMode({ requestedMode: "left", viewportWidth: 1440, drawerOpen: true }), "left");
    assert.equal(resolveEffectiveDockMode({ requestedMode: "right", viewportWidth: 1024, drawerOpen: true }), "right");
    assert.equal(resolveEffectiveDockMode({ requestedMode: "overlay", viewportWidth: 1440, drawerOpen: true }), "overlay");
    assert.equal(resolveEffectiveDockMode({ requestedMode: "left", viewportWidth: 1023, drawerOpen: true }), "overlay");
    assert.equal(resolveEffectiveDockMode({ requestedMode: "right", viewportWidth: 768, drawerOpen: true }), "overlay");
    assert.equal(resolveEffectiveDockMode({ requestedMode: "left", viewportWidth: 1440, drawerOpen: false }), "closed");
    assert.equal(resolveEffectiveDockMode({ requestedMode: "left", viewportWidth: 1440, drawerOpen: true, isEmbed: true }), "closed");
    assert.equal(resolveEffectiveDockMode({ requestedMode: "left", viewportWidth: 1440, drawerOpen: true, isWebView: true }), "closed");

    // Persistence helpers
    const st = createMemoryStorage();
    assert.equal(loadInitialDockMode(st), "right");
    assert.equal(saveDockMode("left", st), "left");
    assert.equal(st.getItem(DOCK_MODE_STORAGE_KEY), "left");
    assert.equal(loadInitialDockMode(st), "left");
    assert.equal(saveDockMode("right", st), "right");
    assert.equal(st.getItem(DOCK_MODE_STORAGE_KEY), "right");
    assert.equal(loadInitialDockMode(st), "right");
    assert.equal(saveDockMode("overlay", st), "overlay");
    assert.equal(loadInitialDockMode(st), "overlay");
    assert.equal(loadInitialDockWidth(st), null);
    saveDockWidth(388, st);
    assert.equal(st.getItem(DOCK_WIDTH_STORAGE_KEY), "388");
    assert.equal(loadInitialDockWidth(st), 388);
    saveDockWidth(null, st);
    assert.equal(loadInitialDockWidth(st), null);

    // Exact pointer round-trip across left dock, right dock, overlay, and zoomed+panned states
    const testPoints = [
      [0, 0],
      [640, 400],
      [1279, 799],
      [317, 612],
      [1020, 145],
    ];
    for (const cfg of [
      { dockMode: "left", vw: 1440, vh: 900, dockWidth: 380, zoom: 1, panX: 0, panY: 0 },
      { dockMode: "right", vw: 1440, vh: 900, dockWidth: 360, zoom: 1, panX: 0, panY: 0 },
      { dockMode: "overlay", vw: 1440, vh: 900, dockWidth: 380, zoom: 1, panX: 0, panY: 0 },
      { dockMode: "left", vw: 900, vh: 700, dockWidth: 380, zoom: 1, panX: 0, panY: 0 }, // <1024 -> overlay
      { dockMode: "left", vw: 1600, vh: 960, dockWidth: 400, zoom: 2, panX: 120, panY: -80 },
      { dockMode: "right", vw: 1920, vh: 1080, dockWidth: 420, zoom: 1.75, panX: -95, panY: 60 },
    ]) {
      const dock = computeDockedStageRect({
        vw: cfg.vw,
        vh: cfg.vh,
        dockMode: cfg.dockMode,
        dockWidth: cfg.dockWidth,
        drawerOpen: true,
      });
      if (cfg.vw < 1024) {
        assert.equal(dock.effectiveMode, "overlay");
        assert.equal(dock.docked, false);
        assert.equal(dock.stageRect.left, 0);
        assert.equal(dock.stageRect.width, cfg.vw);
      } else if (cfg.dockMode === "left") {
        assert.equal(dock.docked, true);
        assert.equal(dock.stageRect.left, dock.dockWidth + 5);
        assert.equal(dock.stageRect.width, cfg.vw - dock.dockWidth - 5);
      } else if (cfg.dockMode === "right") {
        assert.equal(dock.docked, true);
        assert.equal(dock.stageRect.left, 0);
        assert.equal(dock.stageRect.width, cfg.vw - dock.dockWidth - 5);
      }

      const layout = computeViewportLayout({
        vw: dock.stageRect.width,
        vh: dock.stageRect.height,
        deskW: 1280,
        deskH: 800,
        originX: dock.stageRect.left,
        originY: dock.stageRect.top,
        leftOffset: dock.stageRect.left,
        topOffset: dock.stageRect.top,
        availW: dock.stageRect.width,
        availH: dock.stageRect.height,
        zoom: cfg.zoom,
        panX: cfg.panX,
        panY: cfg.panY,
      });
      assert.equal(layout.originX, dock.stageRect.left);
      assert.ok(layout.stageCssTransform.includes(`translate(${layout.localCx}px, ${layout.localCy}px)`));
      assert.ok(layout.rect.left >= dock.stageRect.left - Math.abs(cfg.panX) - 1000);

      for (const [dx, dy] of testPoints) {
        const clientPt = mapDesktopToClient(dx, dy, layout);
        const back = mapClientToDesktop(clientPt.x, clientPt.y, layout);
        assert.ok(Math.abs(back.x - dx) <= 1, `X drift >1px for ${JSON.stringify(cfg)} (${dx} -> ${back.x})`);
        assert.ok(Math.abs(back.y - dy) <= 1, `Y drift >1px for ${JSON.stringify(cfg)} (${dy} -> ${back.y})`);
      }
    }

    // Structural & security checks in viewer.html, viewer-drawer.mjs, and server.mjs
    const html = readFileSync(VIEWER_HTML_PATH, "utf8");
    const drawerSrc = readFileSync(VIEWER_DRAWER_PATH, "utf8");
    const serverSrc = readFileSync(SERVER_SCRIPT, "utf8");
    assert.ok(html.includes('id="appShell"'), "viewer.html must define #appShell");
    assert.ok(html.includes('id="stageWrap"'), "viewer.html must define #stageWrap");
    assert.ok(html.includes('id="dockResizer"'), "viewer.html must define #dockResizer");
    assert.ok(html.includes('id="drawerDockControls"'), "viewer.html must define #drawerDockControls");
    assert.ok(html.includes("new ResizeObserver"), "viewer.html must mount ResizeObserver on stageWrap");
    assert.ok(html.indexOf('id="stageWrap"') < html.indexOf('id="hud"'), "#hud must live inside #stageWrap to center over canvas in docked mode");
    assert.ok(drawerSrc.includes("syncDockLayout") && drawerSrc.includes("setDockMode"));
    // CLIENT_VIEWER_MODULES stays strictly frontend-only
    const modMatch = serverSrc.match(/const CLIENT_VIEWER_MODULES = new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(modMatch, "CLIENT_VIEWER_MODULES not found");
    for (const forbidden of ["viewer-tools.mjs", "chat-agent.mjs", "chat-secrets.mjs", "live-providers.mjs", "server.mjs"]) {
      assert.ok(!modMatch[1].includes(forbidden), `Server module ${forbidden} leaked into CLIENT_VIEWER_MODULES`);
    }
  }

  // =========================================================================
  // 2. Smooth Cursor Glide + Micro Pill + Soft Blue Click Halo + Restrained Auto-Overlay
  // =========================================================================
  {
    assert.equal(easeInOutCubic(0), 0);
    assert.equal(easeInOutCubic(0.5), 0.5);
    assert.equal(easeInOutCubic(1), 1);
    assert.ok(easeInOutCubic(0.25) < 0.25 && easeInOutCubic(0.75) > 0.75);

    assert.equal(computeCursorGlideDuration(0, 0), 0);
    assert.equal(computeCursorGlideDuration(1, 1), 0);
    const dShort = computeCursorGlideDuration(30, 0);
    const dLong = computeCursorGlideDuration(900, 300);
    assert.ok(dShort >= CURSOR_GLIDE_MIN_MS && dShort <= CURSOR_GLIDE_MAX_MS, `short=${dShort}`);
    assert.equal(dLong, CURSOR_GLIDE_MAX_MS);
    assert.ok(dLong > dShort);

    const p0 = sampleCursorGlidePoint({ x: 100, y: 120 }, { x: 700, y: 520 }, 0);
    const pMid = sampleCursorGlidePoint({ x: 100, y: 120 }, { x: 700, y: 520 }, 0.5);
    const p1 = sampleCursorGlidePoint({ x: 100, y: 120 }, { x: 700, y: 520 }, 1);
    assert.deepEqual(p0, { x: 100, y: 120 });
    assert.deepEqual(p1, { x: 700, y: 520 });
    // Midpoint stays near linear midpoint (400, 320) with subtle natural micro-arc (> 2px perpendicular offset, <= 20px)
    const linDist = Math.hypot(pMid.x - 400, pMid.y - 320);
    assert.ok(linDist > 2 && linDist <= 20.1, `Expected subtle arc offset, got ${linDist}`);
    // Reduced motion jumps straight to target
    const pRed = sampleCursorGlidePoint({ x: 100, y: 120 }, { x: 700, y: 520 }, 0.25, { reducedMotion: true });
    assert.deepEqual(pRed, { x: 700, y: 520 });

    // Edge clamping for cursor micro pill
    const normalPill = computeCursorPillPlacement(300, 240, 1280, 800, { pillWidth: 160, pillHeight: 24 });
    assert.equal(normalPill.flipX, false);
    assert.equal(normalPill.flipY, false);
    assert.equal(normalPill.transform, "");

    const rightEdgePill = computeCursorPillPlacement(1250, 240, 1280, 800, { pillWidth: 160, pillHeight: 24 });
    assert.equal(rightEdgePill.flipX, true);
    assert.equal(rightEdgePill.transform, "translateX(-100%)");
    assert.ok(1250 + rightEdgePill.left <= 1280);
    assert.ok(1250 + rightEdgePill.left - 160 >= 8);

    const bottomRightPill = computeCursorPillPlacement(1265, 790, 1280, 800, { pillWidth: 160, pillHeight: 24 });
    assert.equal(bottomRightPill.flipX, true);
    assert.equal(bottomRightPill.flipY, true);
    assert.ok(790 + bottomRightPill.top >= 8);
    assert.ok(790 + bottomRightPill.top + 24 <= 792);

    const overlaySrc = readFileSync(VIEWER_OVERLAY_PATH, "utf8");
    const html = readFileSync(VIEWER_HTML_PATH, "utf8");
    assert.ok(overlaySrc.includes("skydive-click-halo"), "viewer-overlay.mjs must render soft blue click halo");
    assert.ok(overlaySrc.includes("skydive-cursor-label"), "viewer-overlay.mjs must render cursor pill label");
    assert.ok(!overlaySrc.includes("cursorEl.innerHTML") && !overlaySrc.includes("overlayCallouts.innerHTML"), "cursor/callouts must use pure DOM");
    assert.ok(html.includes(".skydive-click-halo") && html.includes("rgba(56, 189, 248"));
    assert.ok(html.includes("prefers-reduced-motion"));

    // Live server E2E: restrained auto-overlay policy
    const gw = await startWave2Gateway();
    try {
      // (a) Routine click without --intent -> ONLY cursor with compact label, NO callout and NO target-box
      for (const routineArgs of [
        { action: "click", text: "美食" },
        { action: "fill", ref: 2, value: "super-secret-password" },
        { action: "type", ref: 3, value: "another-secret" },
        { action: "hover", ref: 4 },
        { action: "select", ref: 5, value: "cn" },
        { action: "scroll", direction: "down" },
      ]) {
        await fetch(`${gw.base}/overlay`, { method: "DELETE", headers: gw.auth });
        const r = await fetch(`${gw.base}/browser`, {
          method: "POST",
          headers: gw.auth,
          body: JSON.stringify({ args: routineArgs }),
        });
        assert.equal(r.status, 200);
        const ov = await fetch(`${gw.base}/overlay`, { headers: gw.auth }).then((res) => res.json());
        const callouts = ov.items.filter((i) => i.type === "callout");
        const boxes = ov.items.filter((i) => i.type === "box");
        const cursors = ov.items.filter((i) => i.type === "cursor");
        assert.equal(callouts.length, 0, `Routine ${routineArgs.action} must NOT emit top callout: ${JSON.stringify(ov.items)}`);
        assert.equal(boxes.length, 0, `Routine ${routineArgs.action} must NOT emit target-box: ${JSON.stringify(ov.items)}`);
        assert.equal(cursors.length, 1, `Routine ${routineArgs.action} must emit cursor`);
        assert.ok(cursors[0].label && cursors[0].label.length >= 2 && cursors[0].label.length <= 16, `bad label: ${cursors[0].label}`);
        assert.ok(!cursors[0].label.includes("secret"), `Cursor label leaked secret: ${cursors[0].label}`);
        if (routineArgs.action === "click") {
          assert.equal(cursors[0].label, "点击「美食」");
          assert.equal(cursors[0].click, true);
        }
      }

      // (b) Explicit --intent DOES emit top callout (and keeps lightweight cursor without target-box clutter)
      await fetch(`${gw.base}/overlay`, { method: "DELETE", headers: gw.auth });
      await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({ args: { action: "click", ref: 1, intent: "提交审批表单" } }),
      });
      const ovIntent = await fetch(`${gw.base}/overlay`, { headers: gw.auth }).then((res) => res.json());
      assert.equal(ovIntent.items.filter((i) => i.type === "callout").length, 1);
      assert.equal(ovIntent.items.find((i) => i.type === "callout").text, "提交审批表单");
      assert.equal(ovIntent.items.filter((i) => i.type === "cursor").length, 1);

      // (c) Navigation open/new_tab emits concise navigation callout (redacted origin+pathname)
      await fetch(`${gw.base}/overlay`, { method: "DELETE", headers: gw.auth });
      await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({ args: { action: "open", url: "https://shop.example.com/cart?token=secret123" } }),
      });
      const ovOpen = await fetch(`${gw.base}/overlay`, { headers: gw.auth }).then((res) => res.json());
      const openCallout = ovOpen.items.find((i) => i.type === "callout");
      assert.ok(openCallout, "open must still emit lightweight navigation callout");
      assert.ok(openCallout.text.includes("https://shop.example.com/cart"));
      assert.ok(!openCallout.text.includes("secret123"));

      // (d) Explicit POST /overlay and handoff warning remain untouched
      await fetch(`${gw.base}/overlay`, { method: "DELETE", headers: gw.auth });
      await fetch(`${gw.base}/overlay`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({ id: "handoff-callout", type: "callout", tone: "warning", text: "请扫码登录" }),
      });
      const ovHo = await fetch(`${gw.base}/overlay`, { headers: gw.auth }).then((res) => res.json());
      assert.equal(ovHo.items.length, 1);
      assert.equal(ovHo.items[0].tone, "warning");

      // (e) Routine batch without --intent emits cursor pills, NOT top callouts
      await fetch(`${gw.base}/overlay`, { method: "DELETE", headers: gw.auth });
      await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            steps: [
              { action: "click", text: "发现" },
              { action: "click", text: "美食" },
            ],
          },
        }),
      });
      const ovBatch = await fetch(`${gw.base}/overlay`, { headers: gw.auth }).then((res) => res.json());
      assert.equal(ovBatch.items.filter((i) => i.type === "callout").length, 0);
      assert.equal(ovBatch.items.filter((i) => i.type === "box").length, 0);
      const bCur = ovBatch.items.find((i) => i.type === "cursor");
      assert.ok(bCur && bCur.label === "点击「美食」", JSON.stringify(ovBatch.items));

      // (f) quiet=true still suppresses even cursor overlays
      await fetch(`${gw.base}/overlay`, { method: "DELETE", headers: gw.auth });
      await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({ args: { action: "click", text: "美食", quiet: true } }),
      });
      const ovQuiet = await fetch(`${gw.base}/overlay`, { headers: gw.auth }).then((res) => res.json());
      assert.equal(ovQuiet.count, 0);
    } finally {
      gw.close();
    }
  }

  // =========================================================================
  // 3. Compact Live Running Timer Pill & Collapsible Steps in AI Chat
  // =========================================================================
  {
    assert.equal(formatElapsedTimer(0), "0:00");
    assert.equal(formatElapsedTimer(8400), "0:08");
    assert.equal(formatElapsedTimer(65000), "1:05");
    assert.equal(formatElapsedTimer(754000), "12:34");

    assert.equal(formatLiveRunPillText({ phase: "thinking" }), "思考中…");
    assert.equal(formatLiveRunPillText({ phase: "streaming" }), "生成回复中…");
    assert.equal(
      formatLiveRunPillText({
        phase: "tool",
        step: { name: "browser", action: "batch", running: true },
        progress: { stepIndex: 4, totalSteps: 12, stepAction: "click", stepLabel: "点击「美食」" },
      }),
      "批量操作浏览器 · 4/12 · 点击「美食」",
    );
    assert.ok(
      formatLiveRunPillText({
        phase: "tool",
        step: { name: "web_search", action: "search", argsSummary: "playwright dialog", running: true },
      }).includes("联网搜索 · playwright dialog"),
    );
    assert.ok(
      formatLiveRunPillText({
        phase: "tool",
        step: { name: "exec", action: "command", argsSummary: "ls -la", running: true },
      }).includes("执行命令 · ls -la"),
    );
    assert.ok(
      formatLiveRunPillText({
        phase: "tool",
        step: { name: "desktop", action: "click", running: true },
      }).includes("操作桌面 · click"),
    );

    // Zero innerHTML in viewer-chat.mjs and #chatRunPill markup in viewer.html
    const chatUiSrc = readFileSync(VIEWER_CHAT_PATH, "utf8");
    const html = readFileSync(VIEWER_HTML_PATH, "utf8");
    assert.ok(!chatUiSrc.includes("innerHTML"), "viewer-chat.mjs must never use innerHTML");
    assert.ok(html.includes('id="chatRunPill"') && html.includes('id="chatRunTimer"') && html.includes('id="chatRunStopBtn"'));

    // chat-agent.mjs forwards stepLabel in tool_progress SSE events
    let llmCall = 0;
    const fakeFetch = async () => {
      llmCall++;
      const ssePayload = llmCall === 1
        ? [
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "call_w2_batch",
                    type: "function",
                    function: {
                      name: "browser",
                      arguments: JSON.stringify({
                        action: "batch",
                        steps: [{ action: "click", text: "美食" }, { action: "wait", state: "hidden", selector: ".spin" }],
                      }),
                    },
                  }],
                },
                finish_reason: "tool_calls",
              }],
            })}\n\n`,
            "data: [DONE]\n\n",
          ].join("")
        : [
            `data: ${JSON.stringify({ choices: [{ delta: { content: "已完成操作。" }, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
      const enc = new TextEncoder().encode(ssePayload);
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc); c.close(); } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const secretsMgr = createChatSecretsManager({
      env: { CLOUDDIVE_CHAT_PROVIDER: "openai", OPENAI_API_KEY: "sk-wave2-test" },
    });
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      fetchImpl: fakeFetch,
      getDesktopSize: () => ({ width: 1280, height: 800 }),
      executeTool: async (_name, _args, { onProgress }) => {
        onProgress?.({ stepIndex: 1, totalSteps: 2, stepAction: "click", stepLabel: "点击「美食」" });
        onProgress?.({ stepIndex: 2, totalSteps: 2, stepAction: "wait", stepLabel: "等待元素" });
        return { exitCode: 0, result: { ok: true, action: "batch", completedSteps: 2, totalSteps: 2, title: "Done" } };
      },
    });
    const events = [];
    await agent.sendMessage({ message: "点美食并等加载完", emit: (ev, data) => events.push({ ev, data }) });
    const progEvs = events.filter((e) => e.ev === "tool_progress");
    assert.equal(progEvs.length, 2);
    assert.equal(progEvs[0].data.stepLabel, "点击「美食」");
    assert.equal(progEvs[1].data.stepIndex, 2);
  }

  // =========================================================================
  // 4. Wave 2 Browser Primitives Wiring (server.mjs + live-providers + live-tasks + chat-agent)
  // =========================================================================
  {
    const brDecl = COPILOT_FUNCTION_DECLARATIONS.find((d) => d.name === "browser");
    assert.deepEqual(brDecl.parameters.required, ["action"]);
    for (const prop of ["role", "name", "exact", "scope", "state", "timeout_seconds", "accept", "prompt_text", "method", "headers", "body", "timeout_ms"]) {
      assert.ok(brDecl.parameters.properties[prop], `browser declaration missing optional prop '${prop}'`);
    }

    // normalizeCopilotToolCall for dialog, fetch, state wait, viewport snapshot, role
    const nDlg = normalizeCopilotToolCall("browser", { action: "dialog", accept: false });
    assert.equal(nDlg.args.action, "dialog");
    assert.equal(nDlg.args.accept, false);

    const nFetch = normalizeCopilotToolCall("browser", { action: "fetch", url: "/api/profile", method: "GET" });
    assert.equal(nFetch.args.action, "fetch");
    assert.equal(nFetch.args.url, "/api/profile");
    assert.throws(
      () => normalizeCopilotToolCall("browser", { action: "fetch" }),
      /Missing required 'url'/i,
    );

    const nBatch = normalizeCopilotToolCall("browser", {
      action: "batch",
      steps: [
        { action: "click", role: "button", name: "删除" },
        { action: "dialog", accept: true },
        { action: "wait", state: "hidden", selector: ".loading", timeout_seconds: 15 },
        { action: "fetch", url: "/api/items" },
      ],
    });
    assert.equal(nBatch.args.steps.length, 4);
    assert.equal(nBatch.args.steps[1].action, "dialog");
    assert.equal(nBatch.args.steps[3].action, "fetch");

    // receipt() preserves dialog pending info, handled dialog, and fetch body/status (including 404 + 6000-char clamp)
    const rPending = receipt({
      exitCode: 0,
      result: {
        ok: true,
        action: "click",
        dialog: { pending: true, type: "confirm", message: "Delete item?", defaultValue: "" },
      },
    });
    assert.equal(rPending.dialog.pending, true);
    assert.equal(rPending.dialog.type, "confirm");

    const rFetch200 = receipt({
      exitCode: 0,
      result: {
        ok: true,
        action: "fetch",
        status: 200,
        contentType: "application/json",
        bytes: 8000,
        body: "A".repeat(7000),
      },
    });
    assert.equal(rFetch200.ok, true);
    assert.equal(rFetch200.status, 200);
    assert.equal(rFetch200.body.length, 6001);

    const rFetch404 = receipt({
      exitCode: 0,
      result: {
        ok: false,
        action: "fetch",
        status: 404,
        statusText: "Not Found",
        error: "HTTP 404 Not Found",
        body: '{"error":"missing"}',
      },
    });
    assert.equal(rFetch404.ok, false);
    assert.equal(rFetch404.status, 404);
    assert.equal(rFetch404.body, '{"error":"missing"}');

    // chat-agent & live-providers prompts and summaries
    const chatPrompt = buildChatSystemPrompt({ width: 1280, height: 800 });
    assert.ok(chatPrompt.includes("scope='viewport'"));
    assert.ok(chatPrompt.includes("action='dialog'"));
    assert.ok(chatPrompt.includes("action='fetch'"));
    const livePromptZh = buildDefaultSystemInstruction("zh-CN");
    const livePromptEn = buildDefaultSystemInstruction("en-US");
    assert.ok(livePromptZh.includes("scope='viewport'") && livePromptZh.includes("action='dialog'") && livePromptZh.includes("action='fetch'"));
    assert.ok(livePromptEn.includes("scope='viewport'") && livePromptEn.includes("action='dialog'") && livePromptEn.includes("action='fetch'"));

    const fetchSum = summarizeToolArgs("browser", { action: "fetch", method: "POST", url: "https://api.example.test/v1/me?token=secret123" });
    assert.ok(fetchSum.includes("POST https://api.example.test/v1/me"));
    assert.ok(!fetchSum.includes("secret123"), `fetch summary leaked query: ${fetchSum}`);
    assert.equal(summarizeToolArgs("browser", { action: "dialog", accept: false }), "dismiss");
    assert.equal(summarizeToolArgs("browser", { action: "snapshot", scope: "viewport" }), "viewport");
    assert.ok(summarizeToolArgs("browser", { action: "wait", state: "hidden", selector: ".modal" }).includes("hidden .modal"));
    assert.ok(summarizeToolResult("browser", "fetch", { ok: true, status: 200, bytes: 512 }).includes("HTTP 200"));
    assert.ok(summarizeToolResult("browser", "click", { ok: true, dialog: { pending: true, type: "confirm" } }).includes("待处理弹窗(confirm)"));
    assert.ok(summarizeToolResult("browser", "dialog", { ok: true, handled: true, accepted: true, type: "confirm" }).includes("已确认"));

    // Live server batch validation & execution for Wave 2 primitives
    const gw = await startWave2Gateway({
      onBrowserExecute: async (args) => {
        if (args.action === "click" && args.target === "@21") {
          const popup = { index: 1, url: "about:blank", title: "Tickets", newFrom: 0 };
          return { exitCode: 0, result: { ok: true, popups: [popup], tabsSummary: [{ ...popup, active: true }] } };
        }
        if (args.action === "upload") {
          return { exitCode: 0, result: { ok: true, count: args.files.length } };
        }
        if (args.action === "click" && args.target === "#download") {
          return { exitCode: 0, result: { ok: true, download: { path: "/workspace/downloads/test.txt" } } };
        }
        if (args.action === "dialog") {
          return { exitCode: 0, result: { ok: true, action: "dialog", handled: true, accepted: args.accept !== false } };
        }
        if (args.action === "fetch") {
          return {
            exitCode: 0,
            result: { ok: true, action: "fetch", status: 200, contentType: "application/json", bytes: 18, truncated: false, body: '{"user":"alice"}' },
          };
        }
        if (args.action === "wait") {
          return { exitCode: 0, result: { ok: true, action: "wait", state: args.state || "visible", matchedUrl: args.url || "" } };
        }
        return { exitCode: 0, result: { ok: true, action: args.action, url: "https://example.test/ok", title: "OK" } };
      },
    });
    try {
      // Invalid wait state & missing fetch url rejected with 400
      for (const badSteps of [
        [{ action: "wait", state: "attached", selector: "#x" }],
        [{ action: "fetch" }],
      ]) {
        const resp = await fetch(`${gw.base}/browser`, {
          method: "POST",
          headers: gw.auth,
          body: JSON.stringify({ args: { action: "batch", steps: badSteps } }),
        });
        assert.equal(resp.status, 400, `Expected 400 for ${JSON.stringify(badSteps)}`);
      }

      // Valid batch chaining role click -> dialog accept -> state=hidden + url wait (timeout_seconds=20) -> fetch
      gw.browserCalls.length = 0;
      const bRes = await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            steps: [
              { action: "click", role: "button", name: "确认" },
              { action: "dialog", accept: true },
              { action: "wait", state: "hidden", selector: ".spinner", url: "/done", timeout_seconds: 20 },
              { action: "fetch", url: "/api/status", method: "GET" },
            ],
          },
        }),
      }).then((r) => r.json());
      assert.equal(bRes.exitCode, 0, JSON.stringify(bRes));
      assert.equal(bRes.result.ok, true);
      assert.equal(bRes.result.completedSteps, 4);
      assert.equal(gw.browserCalls[2].args.state, "hidden");
      assert.equal(gw.browserCalls[2].args.timeout_seconds, 20);
      assert.equal(bRes.result.results[1].handled, true);
      assert.equal(bRes.result.results[1].accepted, true);
      assert.equal(bRes.result.results[3].status, 200);
      assert.equal(bRes.result.results[3].body, '{"user":"alice"}');

      gw.browserCalls.length = 0;
      const steps = [
        { action: "click", target: "@21", label: "Check train tickets" },
        { action: "wait", condition: "() => window.ready" },
        { action: "wait", target: "text=Save", timeout_ms: 350 },
        { action: "upload", target: "#upload", files: ["/tmp/ticket.txt"] },
        { action: "click", target: "#download", follow_popup: false },
      ];
      const batch = await fetch(`${gw.base}/browser`, {
        method: "POST", headers: gw.auth,
        body: JSON.stringify({ args: { action: "batch", follow_popup: true, steps } }),
      }).then((response) => response.json());
      assert.equal(batch.exitCode, 0, JSON.stringify(batch));
      assert.equal(gw.browserCalls[0].args.follow_popup, true);
      assert.equal(gw.browserCalls[0].args.include_context, true);
      assert.equal(gw.browserCalls[0].args.label, steps[0].label);
      assert.equal(gw.browserCalls[1].args.condition, steps[1].condition);
      assert.equal(gw.browserCalls[1].args.timeout_seconds, 8);
      assert.equal(gw.browserCalls[1].args.seconds, undefined);
      assert.equal(gw.browserCalls[2].args.timeout_ms, 350);
      assert.equal(gw.browserCalls[2].args.timeout_seconds, undefined);
      assert.equal(gw.browserCalls[4].args.follow_popup, false);
      assert.equal(batch.result.popups[0].newFrom, 0);
      assert.deepEqual(batch.result.results[0].popups, batch.result.popups);
      assert.equal(batch.result.tabsSummary[0].active, true);
      assert.equal(batch.result.results[3].count, 1);
      assert.equal(batch.result.download.path, "/workspace/downloads/test.txt");
      assert.deepEqual(batch.result.results[4].download, batch.result.download);
    } finally {
      gw.close();
    }
  }

  console.log(
    "PASS test_wave2_smooth.mjs (side-by-side dock + ResizeObserver + exact mapping, smooth cursor glide + pill + blue halo + restrained auto-overlay, compact chat live timer pill + stepLabel, Wave 2 browser primitives wiring)",
  );
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
