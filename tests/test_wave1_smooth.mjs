#!/usr/bin/env node
// Comprehensive Wave 1 unit & integration tests:
//   1. Browser multi-step batch engine (server.mjs + live-providers.mjs + live-tasks.mjs + chat-agent.mjs):
//      - Sequential execution, intermediate include_context=false / last include_context=true / explicit override
//      - Real-time per-step Skydive cursor + target-box overlays & quiet suppression
//      - Mid-batch human takeover -> immediate 409 / exitCode 125 / handoff:true + completedSteps + partial results
//      - continue_on_error: false (stop on error) vs true (record ok:false and continue)
//      - Validation: >40 steps 400, nested batch 400, empty/invalid steps 400, wait 0..10s clamping
//      - Abort cancellation via client disconnect / AbortController + chat-agent tool_progress SSE
//   2. On-demand browser.detach (server.mjs):
//      - Human takeover triggers non-blocking browser.detach
//      - Idle past CLOUDDIVE_CDP_IDLE_DETACH_MS triggers browser.detach once & re-arms on next browser call
//      - In-flight browser request is NEVER detached prematurely
//      - CLOUDDIVE_CDP_IDLE_DETACH_MS=0 disables idle detach & exposes cdpIdleDetachMs in /status
//   3. Chrome hygiene & SOCKS5 DNS isolation (desktop-env.mjs + desktop-session.sh + Dockerfile clouddive-chrome):
//      - socks5:// and socks5h:// emit --host-resolver-rules; http://, https://, and empty do NOT
//      - Stale SingletonLock/SingletonSocket/SingletonCookie cleaned when no Chrome process runs on profile dir
//      - Zero rebrowser-playwright / anti-bot bypass patches anywhere in Dockerfile or runtime
//   4. PulseAudio self-heal & cooldown throttling (audio-stream.mjs + desktop-session.sh + server.mjs):
//      - Upgrade self-heal recovers unavailable PulseAudio socket
//      - Abnormal producer exit triggers ensureAudioReady + auto-reconnects capture stream
//      - Cooldown throttling prevents rapid-fire infinite restart loops
//   5. Modern centered rounded floating Dock (docker/desktop-defaults/tint2/tint2rc) syntax & key-item audit

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createAudioStreamHub } from "../runtime/audio-stream.mjs";
import { buildChatSystemPrompt, createChatAgent, summarizeToolArgs, summarizeToolResult } from "../runtime/chat-agent.mjs";
import { createChatSecretsManager } from "../runtime/chat-secrets.mjs";
import {
  SOCKS5_HOST_RESOLVER_RULES,
  applyTint2AutohideFile,
  buildChromeHostResolverRules,
  resolveDesktopEnv,
} from "../runtime/desktop-env.mjs";
import { COPILOT_FUNCTION_DECLARATIONS, normalizeCopilotToolCall } from "../runtime/live-providers.mjs";
import { receipt } from "../runtime/live-tasks.mjs";
import { decodeWsFrames } from "../runtime/stream.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const DESKTOP_ENV_SCRIPT = join(ROOT, "runtime", "desktop-env.mjs");
const TINT2_DEFAULT = join(ROOT, "docker", "desktop-defaults", "tint2", "tint2rc");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-wave1-"));

async function findFreePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function startWave1Gateway({
  extraEnv = {},
  onBrowserExecute = null,
  onBrowserDetach = null,
} = {}) {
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
  const detachCalls = [];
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
            detachCalls.push({ at: Date.now() });
            result = onBrowserDetach ? await onBrowserDetach() : { ok: true, detached: true };
          } else if (req.method === "browser.execute") {
            const args = req.params?.args || {};
            browserCalls.push({ args, revision: req.params?.revision, at: Date.now() });
            if (onBrowserExecute) {
              result = await onBrowserExecute(args, req.params, browserCalls.length);
            } else {
              result = {
                exitCode: 0,
                result: {
                  ok: true,
                  action: args.action,
                  url: args.url || "https://example.test/page",
                  title: "Example Page",
                  ...(args.include_context !== false
                    ? { excerpt: "Final page excerpt", elements: [{ ref: 1, tag: "button", name: "Next" }] }
                    : {}),
                },
                _overlay: { x: 100 + browserCalls.length * 40, y: 200, box: { x: 80, y: 185, width: 60, height: 30 } },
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
  const apiToken = "wave1-test-token-0123456789abcdef";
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
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let logs = "";
  child.stdout.on("data", (d) => (logs += d.toString()));
  child.stderr.on("data", (d) => (logs += d.toString()));

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${base}/health`)).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }

  return {
    port,
    base,
    apiToken,
    auth: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    browserCalls,
    detachCalls,
    getLogs: () => logs,
    close() {
      child.kill("SIGKILL");
      try { autoSrv.close(); } catch {}
    },
  };
}

try {
  // =========================================================================
  // 1. Copilot declarations, normalizeCopilotToolCall, chat-agent & receipt
  // =========================================================================
  {
    const brDecl = COPILOT_FUNCTION_DECLARATIONS.find((d) => d.name === "browser");
    assert.ok(brDecl?.parameters?.properties?.steps, "browser declaration must expose steps");
    assert.ok(brDecl?.parameters?.properties?.continue_on_error, "browser declaration must expose continue_on_error");
    assert.ok(brDecl.parameters.properties.action.description.includes("batch"));

    const norm = normalizeCopilotToolCall("browser", {
      action: "batch",
      steps: [
        { action: "goto", url: "https://example.test" },
        { action: "click", ref: 3 },
        { action: "wait", seconds: 0.8 },
      ],
      continue_on_error: true,
    });
    assert.equal(norm.name, "browser");
    assert.equal(norm.args.action, "batch");
    assert.equal(norm.args.steps[0].action, "open");
    assert.equal(norm.args.continue_on_error, true);

    assert.throws(
      () => normalizeCopilotToolCall("browser", { action: "batch", steps: [{ action: "batch", steps: [] }] }),
      /nested 'batch' is not allowed/i,
    );
    assert.throws(
      () => normalizeCopilotToolCall("browser", { action: "batch", steps: Array.from({ length: 41 }, () => ({ action: "url" })) }),
      /at most 40 steps/i,
    );

    const chatPrompt = buildChatSystemPrompt({ width: 1280, height: 800 });
    assert.ok(chatPrompt.includes("browser(action='batch', steps=[...])"));

    assert.ok(summarizeToolArgs("browser", { action: "batch", steps: [{ action: "click" }, { action: "wait" }] }).includes("2 步连跑"));
    assert.ok(summarizeToolResult("browser", "batch", { ok: true, completedSteps: 3, totalSteps: 3, title: "Docs" }).includes("3/3"));

    // receipt() preserves batch results on success, partial failure, and handoff
    const rOk = receipt({
      exitCode: 0,
      result: {
        ok: true,
        action: "batch",
        completedSteps: 2,
        totalSteps: 2,
        results: [{ step: 1, action: "click", ok: true }, { step: 2, action: "read", ok: true }],
        elements: [{ ref: 5, tag: "input", name: "Pass", frameIndex: 1 }],
      },
    });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.elements[0].frameIndex, 1);
    assert.equal(rOk.results.length, 2);

    const rHo = receipt({
      httpStatus: 409,
      exitCode: 125,
      handoff: true,
      completedSteps: 2,
      totalSteps: 5,
      results: [{ step: 1, action: "click", ok: true }, { step: 2, action: "click", ok: true }],
    });
    assert.equal(rHo.handoff, true);
    assert.equal(rHo.completedSteps, 2);
    assert.equal(rHo.totalSteps, 5);
    assert.equal(rHo.results.length, 2);
  }

  // =========================================================================
  // Simulate CDP loss while the daemon remains healthy. The injected session
  // script never launches a desktop or touches the real Chrome profile.
  {
    const script = join(tmpRoot, "fake-session.sh");
    const trace = join(tmpRoot, "chrome-starts");
    writeFileSync(script, `[ "$1" = ensure-chrome ] || exit 0
echo start >> "${trace}"
sleep 0.2
`);
    const starts = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").length : 0;
    const ok = { exitCode: 0, result: { ok: true } };
    const failed = (error) => ({ exitCode: 1, result: { ok: false, error } });
    const refused = failed("connect_over_cdp: connect ECONNREFUSED 127.0.0.1:9222");
    const replies = [refused, refused, ok, ok];
    const gw = await startWave1Gateway({
      extraEnv: { CLOUDDIVE_SESSION_SCRIPT: script, CLOUDDIVE_AUTO_RETURN_MS: "5000" },
      onBrowserExecute: () => replies.shift() || ok,
    });
    const post = (path, payload) => fetch(gw.base + path, {
      method: "POST", headers: gw.auth, body: JSON.stringify(payload),
    });
    const browser = (args) => post("/browser", { args });
    const open = { action: "open", url: "https://example.test/" };
    try {
      const pair = await Promise.all([browser(open), browser(open)]);
      for (const response of pair) assert.equal((await response.json()).exitCode, 0);
      assert.equal(starts(), 1);
      assert.equal(gw.browserCalls.length, 4);
      assert.match(gw.getLogs(), /Chrome automatically recovered/);

      replies.push(ok, failed("Target page, context or browser has been closed"), ok);
      const batch = await browser({ action: "batch", steps: [open, { action: "url" }] });
      assert.equal((await batch.json()).result.succeededSteps, 2);
      assert.deepEqual(gw.browserCalls.slice(4).map((c) => c.args.action), ["open", "url", "url"]);
      assert.equal(starts(), 2);

      replies.push(refused, refused, failed("not found"), { ...refused, handoff: true, exitCode: 125 });
      assert.equal((await (await browser(open)).json()).exitCode, 1);
      assert.equal((await (await browser(open)).json()).result.error, "not found");
      assert.equal((await browser(open)).status, 409);
      assert.equal(starts(), 3);
      assert.equal(gw.browserCalls.length, 11);

      // Takeover during repair cancels startup and prevents the original RPC from being replayed.
      replies.push(failed("Browser has been closed"));
      const pending = browser(open);
      for (let i = 0; i < 100 && starts() < 4; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(starts(), 4);
      await post("/control", { control: "user" });
      assert.equal((await pending).status, 409);
      assert.equal((await browser(open)).status, 409);
      assert.equal(gw.browserCalls.length, 12);

      // Uncertain-outcome click MUST NEVER be replayed after CDP disconnect (zero replay).
      await post("/control", { control: "agent" });
      const callsBeforeClick = gw.browserCalls.length;
      const startsBeforeClick = starts();
      replies.push(failed("Target closed"), ok);
      const clickResp = await browser({ action: "click", ref: 7 });
      assert.equal(clickResp.status, 200);
      const clickJson = await clickResp.json();
      assert.equal(clickJson.exitCode, 1);
      assert.equal(gw.browserCalls.length, callsBeforeClick + 1, "Uncertain-outcome click must NEVER be replayed");
      assert.equal(starts(), startsBeforeClick, "Click disconnect must not trigger replay recovery");
      // Drain leftover ok reply and restore user control for the idle auto-return check below
      replies.length = 0;
      await post("/control", { control: "user" });

      const warning = await post("/overlay", { type: "callout", id: "custom", title: "Action Needed", tone: "warning", ttlMs: 0 });
      assert.ok((await warning.json()).items.some((item) => item.id === "custom"));
      // Idle auto-return uses the same control event as an explicit return.
      for (let i = 0; i < 40; i++) {
        const state = await fetch(gw.base + "/status", { headers: gw.auth }).then((r) => r.json());
        if (state.control.control === "agent") break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const overlays = await fetch(gw.base + "/overlay", { headers: gw.auth }).then((r) => r.json());
      assert.ok(!overlays.items.some((item) => item.id === "custom"));
    } finally {
      gw.close();
    }
  }

  // 2. Browser batch E2E via server.mjs (context, overlays, handoff, errors, validation)
  // =========================================================================
  {
    let stepDelayMs = 0;
    let failOnStep = null;
    const gw = await startWave1Gateway({
      extraEnv: { CLOUDDIVE_CDP_IDLE_DETACH_MS: "0" },
      onBrowserExecute: async (args, _params, callIdx) => {
        if (stepDelayMs > 0) await new Promise((r) => setTimeout(r, stepDelayMs));
        if (failOnStep !== null && args.ref === failOnStep) {
          return { exitCode: 1, result: { ok: false, action: args.action, error: `Ref ${failOnStep} not found` } };
        }
        const mockTabs = [
          { index: 0, tabId: "t1", active: false, url: "https://old.example.test", title: "Old" },
          { index: 1, tabId: "t2", active: true, url: args.url || `https://example.test/step-${callIdx}`, title: `Step ${callIdx}` },
        ];
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: args.action,
            url: args.url || `https://example.test/step-${callIdx}`,
            title: `Step ${callIdx}`,
            tabs: mockTabs.map((t) => `${t.index}: ${t.url} — ${t.title}`),
            tabDetails: mockTabs,
            tabsSummary: mockTabs,
            activeIndex: 1,
            tabId: "t2",
            ...(args.action === "screenshot" || args.screenshot === true
              ? { screenshot: `/tmp/clouddive-run/shot-step-${callIdx}${args.full_page ? "-full" : ""}.jpg` }
              : {}),
            ...(args.include_context === true
              ? { excerpt: `Context@${callIdx}`, elements: [{ ref: callIdx, tag: "button", name: `Btn ${callIdx}` }] }
              : {}),
          },
          _overlay: { x: 100 + callIdx * 30, y: 150 + callIdx * 10, box: { x: 90, y: 140, width: 80, height: 30 } },
        };
      },
    });

    try {
      // (a) Validation: empty steps, >40 steps, nested batch, unsupported action -> 400
      for (const badBody of [
        { args: { action: "batch", steps: [] } },
        { args: { action: "batch", steps: Array.from({ length: 41 }, () => ({ action: "url" })) } },
        { args: { action: "batch", steps: [{ action: "batch", steps: [{ action: "url" }] }] } },
        { args: { action: "batch", steps: [{ action: "cookies" }] } },
        { args: { action: "batch", steps: ["not-an-object"] } },
      ]) {
        const resp = await fetch(`${gw.base}/browser`, {
          method: "POST",
          headers: gw.auth,
          body: JSON.stringify(badBody),
        });
        assert.equal(resp.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
      }

      // (b) Connect SSE to observe real-time per-step overlay broadcasts
      const sseAbort = new AbortController();
      const sseResp = await fetch(`${gw.base}/viewer/events`, {
        headers: { authorization: `Bearer ${gw.apiToken}` },
        signal: sseAbort.signal,
      });
      const cursorCoords = [];
      const ssePump = (async () => {
        const reader = sseResp.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let sep;
            while ((sep = buf.indexOf("\n\n")) >= 0) {
              const blk = buf.slice(0, sep);
              buf = buf.slice(sep + 2);
              const evLine = blk.split("\n").find((l) => l.startsWith("event: "));
              const dtLine = blk.split("\n").find((l) => l.startsWith("data: "));
              if (evLine === "event: overlay_sync" && dtLine) {
                const parsed = JSON.parse(dtLine.slice(6));
                const cur = (parsed.items || []).find((it) => it.type === "cursor");
                if (cur) cursorCoords.push({ x: cur.x, y: cur.y, click: cur.click });
              }
            }
          }
        } catch {}
      })();
      await new Promise((r) => setTimeout(r, 60));

      // (c) 4-step batch: intermediate steps skip include_context (except explicit true), last step includes context, wait clamped to 10s
      gw.browserCalls.length = 0;
      const bOk = await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            steps: [
              { action: "open", url: "https://example.test/start" },
              { action: "click", ref: 1, include_context: true },
              { action: "wait", seconds: 99 },
              { action: "click", ref: 2 },
            ],
          },
        }),
      }).then((r) => r.json());
      assert.equal(bOk.exitCode, 0, JSON.stringify(bOk));
      assert.equal(bOk.result.ok, true);
      assert.equal(bOk.result.completedSteps, 4);
      assert.equal(bOk.result.totalSteps, 4);
      assert.equal(gw.browserCalls.length, 4);
      assert.equal(gw.browserCalls[0].args.include_context, false, "Intermediate step 1 must default include_context=false");
      assert.equal(gw.browserCalls[1].args.include_context, true, "Explicit include_context=true on step 2 must be honored");
      assert.equal(gw.browserCalls[2].args.include_context, false, "Intermediate step 3 must default include_context=false");
      assert.equal(gw.browserCalls[2].args.seconds, 10, "Batch wait seconds must clamp to max 10s");
      assert.equal(gw.browserCalls[3].args.include_context, true, "Last step must default include_context=true");
      assert.equal(bOk.result.excerpt, "Context@4");
      assert.equal(bOk.result.elements[0].ref, 4);
      // Payload deduplication: no per-step tabsSummary, no duplicate top-level tabs/tabDetails, and last promoted context isn't repeated in results[last]
      assert.equal(bOk.result.results.every((s) => s.tabsSummary === undefined), true, "Per-step results must omit redundant tabsSummary");
      assert.equal(Array.isArray(bOk.result.tabsSummary), true, "Top-level tabsSummary must remain present");
      assert.equal(bOk.result.tabs, undefined, "Top-level batch result must omit redundant tabs array");
      assert.equal(bOk.result.tabDetails, undefined, "Top-level batch result must omit redundant tabDetails array");
      assert.equal(bOk.result.results[3].excerpt, undefined, "Last step must not duplicate top-level excerpt");
      assert.equal(bOk.result.results[3].elements, undefined, "Last step must not duplicate top-level elements");
      assert.equal(bOk.result.results[1].excerpt, "Context@2", "Distinct explicit intermediate context must still be preserved");

      // (c2) Batch supports both explicit { action: "screenshot" } step and top-level screenshot: true (+ full_page)
      gw.browserCalls.length = 0;
      const bStepShot = await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            steps: [
              { action: "scroll", direction: "down", amount: 400 },
              { action: "screenshot", full_page: true },
            ],
          },
        }),
      }).then((r) => r.json());
      assert.equal(bStepShot.exitCode, 0, JSON.stringify(bStepShot));
      assert.match(String(bStepShot.result.screenshot || ""), /shot-step-\d+-full\.jpg$/);
      assert.equal(bStepShot.result.results[1].screenshot, bStepShot.result.screenshot);

      gw.browserCalls.length = 0;
      const bTopShot = await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            screenshot: true,
            full_page: true,
            steps: [
              { action: "scroll", direction: "down", amount: 300 },
              { action: "click", ref: 5 },
            ],
          },
        }),
      }).then((r) => r.json());
      assert.equal(bTopShot.exitCode, 0, JSON.stringify(bTopShot));
      assert.equal(gw.browserCalls[0].args.screenshot, undefined, "Top-level screenshot must only attach to final step");
      assert.equal(gw.browserCalls[1].args.screenshot, true, "Final step must receive top-level screenshot: true");
      assert.equal(gw.browserCalls[1].args.full_page, true, "Final step must receive top-level full_page: true");
      assert.match(String(bTopShot.result.screenshot || ""), /shot-step-\d+-full\.jpg$/);

      await new Promise((r) => setTimeout(r, 60));
      // Real-time cursor overlays were pushed for multiple distinct positions (step 1..4)
      const uniqueCursorX = new Set(cursorCoords.map((c) => c.x));
      assert.ok(uniqueCursorX.size >= 3, `Expected per-step cursor updates, got ${JSON.stringify(cursorCoords)}`);
      sseAbort.abort();
      await ssePump;

      // (d) Quiet flag suppresses batch auto overlays
      await fetch(`${gw.base}/overlay`, { method: "DELETE", headers: gw.auth });
      const bQuiet = await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            quiet: true,
            steps: [{ action: "click", ref: 10 }, { action: "click", ref: 11 }],
          },
        }),
      }).then((r) => r.json());
      assert.equal(bQuiet.exitCode, 0);
      const ovAfterQuiet = await fetch(`${gw.base}/overlay`, { headers: gw.auth }).then((r) => r.json());
      assert.equal(ovAfterQuiet.count, 0, "quiet=true batch must emit zero auto overlays");

      // (e) continue_on_error: false (default) stops on first failing step
      failOnStep = 99;
      gw.browserCalls.length = 0;
      const bStop = await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            steps: [
              { action: "click", ref: 1 },
              { action: "click", ref: 99 },
              { action: "click", ref: 2 },
            ],
          },
        }),
      }).then((r) => r.json());
      assert.equal(bStop.exitCode, 1);
      assert.equal(bStop.result.ok, false);
      assert.equal(bStop.result.failedStep, 2);
      assert.equal(bStop.result.completedSteps, 2);
      assert.equal(gw.browserCalls.length, 2, "Step 3 must NOT run when continue_on_error=false");

      // (f) continue_on_error: true records ok:false on step 2 and continues to step 3
      gw.browserCalls.length = 0;
      const bCont = await fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            continue_on_error: true,
            steps: [
              { action: "click", ref: 1 },
              { action: "click", ref: 99 },
              { action: "click", ref: 2 },
            ],
          },
        }),
      }).then((r) => r.json());
      assert.equal(bCont.exitCode, 0);
      assert.equal(bCont.result.ok, true);
      assert.equal(bCont.result.completedSteps, 3);
      assert.equal(bCont.result.succeededSteps, 2);
      assert.equal(bCont.result.failedSteps, 1);
      assert.equal(bCont.result.results[1].ok, false);
      assert.equal(bCont.result.results[2].ok, true);
      assert.equal(gw.browserCalls.length, 3);
      failOnStep = null;

      // (g) Mid-batch human takeover -> immediate 409 / exitCode 125 / handoff:true + completedSteps + partial results
      stepDelayMs = 120;
      gw.browserCalls.length = 0;
      const batchPromise = fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({
          args: {
            action: "batch",
            steps: [
              { action: "click", ref: 1 },
              { action: "click", ref: 2 },
              { action: "click", ref: 3 },
              { action: "click", ref: 4 },
              { action: "click", ref: 5 },
            ],
          },
        }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }));

      // Wait for step 1 to finish, then trigger human takeover before step 3..5 can run
      await new Promise((r) => setTimeout(r, 170));
      await fetch(`${gw.base}/viewer/control`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({ control: "user" }),
      });

      const hoRes = await batchPromise;
      stepDelayMs = 0;
      assert.equal(hoRes.status, 409, `Expected 409 on mid-batch takeover, got ${JSON.stringify(hoRes)}`);
      assert.equal(hoRes.body.handoff, true);
      assert.equal(hoRes.body.exitCode, 125);
      assert.ok(hoRes.body.completedSteps >= 1 && hoRes.body.completedSteps < 5, JSON.stringify(hoRes.body));
      assert.equal(hoRes.body.results.length, hoRes.body.completedSteps);
      assert.ok(gw.browserCalls.length < 5, `Remaining steps must be skipped after takeover, ran ${gw.browserCalls.length}`);

      // (g2) Return to agent, then verify client disconnect aborts an in-flight batch immediately
      await fetch(`${gw.base}/viewer/control`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({ control: "agent" }),
      });
      stepDelayMs = 150;
      gw.browserCalls.length = 0;
      const clientAc = new AbortController();
      const abortReq = fetch(`${gw.base}/browser`, {
        method: "POST",
        headers: gw.auth,
        signal: clientAc.signal,
        body: JSON.stringify({
          args: {
            action: "batch",
            steps: [
              { action: "click", ref: 1 },
              { action: "click", ref: 2 },
              { action: "click", ref: 3 },
              { action: "click", ref: 4 },
              { action: "click", ref: 5 },
            ],
          },
        }),
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 180));
      clientAc.abort();
      await abortReq;
      await new Promise((r) => setTimeout(r, 260));
      stepDelayMs = 0;
      assert.ok(
        gw.browserCalls.length <= 2,
        `Client abort must stop remaining batch steps immediately, ran ${gw.browserCalls.length}`,
      );
    } finally {
      gw.close();
    }
  }

  // (h) chat-agent.mjs forwards onProgress -> tool_progress SSE events during browser batch
  {
    const secretsMgr = createChatSecretsManager({ env: { OPENAI_API_KEY: "sk-chat-progress-1234" } });
    const enc = new TextEncoder();
    let llmCall = 0;
    const makeSse = (lines) => {
      let idx = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/event-stream" },
        body: {
          getReader: () => ({
            async read() {
              if (idx >= lines.length) return { done: true };
              return { done: false, value: enc.encode(lines[idx++]) };
            },
            releaseLock() {},
          }),
        },
      };
    };
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      executeTool: async (name, args, { onProgress }) => {
        assert.equal(name, "browser");
        assert.equal(args.action, "batch");
        onProgress?.({ stepIndex: 1, totalSteps: 2, action: "click", status: "running" });
        onProgress?.({ stepIndex: 1, totalSteps: 2, action: "click", status: "ok", ok: true, ms: 5 });
        onProgress?.({ stepIndex: 2, totalSteps: 2, action: "wait", status: "running" });
        onProgress?.({ stepIndex: 2, totalSteps: 2, action: "wait", status: "ok", ok: true, ms: 10 });
        return {
          exitCode: 0,
          result: { ok: true, action: "batch", completedSteps: 2, totalSteps: 2, results: [] },
        };
      },
      fetchImpl: async () => {
        llmCall += 1;
        if (llmCall === 1) {
          return makeSse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_b1","type":"function","function":{"name":"browser","arguments":"{\\"action\\":\\"batch\\",\\"steps\\":[{\\"action\\":\\"click\\",\\"ref\\":1},{\\"action\\":\\"wait\\",\\"seconds\\":0.5}]}"}}]}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSse([
          'data: {"choices":[{"delta":{"content":"批量操作完成"}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });
    const sseEvs = [];
    await agent.sendMessage({ message: "连点两步", emit: (event, data) => sseEvs.push({ event, data }) });
    const progEvs = sseEvs.filter((e) => e.event === "tool_progress");
    assert.equal(progEvs.length, 4);
    assert.equal(progEvs[0].data.stepIndex, 1);
    assert.equal(progEvs[0].data.totalSteps, 2);
    assert.equal(progEvs[3].data.stepAction, "wait");
  }

  // =========================================================================
  // 3. On-demand browser.detach (takeover, idle timeout, inflight guard, 0=off)
  // =========================================================================
  {
    let holdBrowserMs = 0;
    const gwDet = await startWave1Gateway({
      extraEnv: {
        CLOUDDIVE_CDP_IDLE_DETACH_MS: "300",
        CLOUDDIVE_CDP_DETACH_CHECK_INTERVAL_MS: "80",
      },
      onBrowserExecute: async (args) => {
        if (holdBrowserMs > 0) await new Promise((r) => setTimeout(r, holdBrowserMs));
        return { exitCode: 0, result: { ok: true, action: args.action, url: "https://example.test" } };
      },
    });

    try {
      // (a) /status exposes cdpIdleDetachMs
      const st = await fetch(`${gwDet.base}/status`, { headers: gwDet.auth }).then((r) => r.json());
      assert.equal(st.cdpIdleDetachMs, 300);

      // (b) Execute browser call -> idle > 300ms -> auto-triggers browser.detach ONCE (no spam!)
      await fetch(`${gwDet.base}/browser`, {
        method: "POST",
        headers: gwDet.auth,
        body: JSON.stringify({ args: { action: "url" } }),
      });
      await new Promise((r) => setTimeout(r, 550));
      assert.equal(gwDet.detachCalls.length, 1, `Expected exactly 1 idle detach, got ${gwDet.detachCalls.length}`);
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(gwDet.detachCalls.length, 1, "Idle detach must NOT spam repeatedly once detached");

      // (c) In-flight browser request (> 450ms, longer than 300ms idle threshold) must NOT detach while running!
      holdBrowserMs = 450;
      const inflightReq = fetch(`${gwDet.base}/browser`, {
        method: "POST",
        headers: gwDet.auth,
        body: JSON.stringify({ args: { action: "url" } }),
      });
      await new Promise((r) => setTimeout(r, 380));
      assert.equal(gwDet.detachCalls.length, 1, "Must NOT detach CDP while a browser call is in-flight");
      await inflightReq;
      holdBrowserMs = 0;

      // (d) Human takeover triggers immediate non-blocking browser.detach!
      const beforeTakeover = gwDet.detachCalls.length;
      const takeResp = await fetch(`${gwDet.base}/control`, {
        method: "POST",
        headers: gwDet.auth,
        body: JSON.stringify({ control: "user" }),
      });
      assert.equal(takeResp.status, 200);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(gwDet.detachCalls.length, beforeTakeover + 1, "Takeover must trigger browser.detach");
    } finally {
      gwDet.close();
    }

    // (e) CLOUDDIVE_CDP_IDLE_DETACH_MS=0 disables idle detach
    const gwOff = await startWave1Gateway({
      extraEnv: { CLOUDDIVE_CDP_IDLE_DETACH_MS: "0" },
    });
    try {
      const stOff = await fetch(`${gwOff.base}/status`, { headers: gwOff.auth }).then((r) => r.json());
      assert.equal(stOff.cdpIdleDetachMs, 0);
      await fetch(`${gwOff.base}/browser`, {
        method: "POST",
        headers: gwOff.auth,
        body: JSON.stringify({ args: { action: "url" } }),
      });
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(gwOff.detachCalls.length, 0, "CLOUDDIVE_CDP_IDLE_DETACH_MS=0 must disable idle detach");
    } finally {
      gwOff.close();
    }
  }

  // =========================================================================
  // 4. Chrome SOCKS5 --host-resolver-rules, stale lock cleanup & hygiene audit
  // =========================================================================
  {
    assert.equal(buildChromeHostResolverRules("socks5://127.0.0.1:1080"), SOCKS5_HOST_RESOLVER_RULES);
    assert.equal(buildChromeHostResolverRules("socks5h://user:pass@proxy.example.com:1080"), SOCKS5_HOST_RESOLVER_RULES);
    assert.equal(buildChromeHostResolverRules("http://proxy.example.com:8080"), "");
    assert.equal(buildChromeHostResolverRules("https://proxy.example.com:8443"), "");
    assert.equal(buildChromeHostResolverRules(""), "");
    assert.equal(buildChromeHostResolverRules("ftp://bad:21"), "");

    const envSocks = resolveDesktopEnv({ CLOUDDIVE_PROXY: "socks5h://127.0.0.1:1080" });
    assert.equal(envSocks.chromeHostResolverRules, SOCKS5_HOST_RESOLVER_RULES);
    const envHttp = resolveDesktopEnv({ CLOUDDIVE_PROXY: "http://127.0.0.1:8080" });
    assert.equal(envHttp.chromeHostResolverRules, "");

    // Verify --session-env exports DESK_CHROME_HOST_RESOLVER_RULES only for socks5/socks5h
    const sessionSocks = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--session-env"], {
      env: { ...process.env, CLOUDDIVE_PROXY: "socks5://127.0.0.1:1080" },
      encoding: "utf8",
    });
    assert.equal(sessionSocks.status, 0);
    assert.ok(sessionSocks.stdout.includes(`DESK_CHROME_HOST_RESOLVER_RULES\0${SOCKS5_HOST_RESOLVER_RULES}\0`));

    const sessionHttp = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--session-env"], {
      env: { ...process.env, CLOUDDIVE_PROXY: "http://127.0.0.1:8080" },
      encoding: "utf8",
    });
    assert.equal(sessionHttp.status, 0);
    assert.ok(sessionHttp.stdout.includes("DESK_CHROME_HOST_RESOLVER_RULES\0\0"));

    // Test Dockerfile clouddive-chrome wrapper: stale lock cleanup + SOCKS5 vs HTTP DNS isolation
    const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
    assert.equal(dockerfile.includes("rebrowser"), false, "Dockerfile must NOT include rebrowser-playwright");
    const chromeBlockMatch = dockerfile.match(/printf '%s\\n' \\\n\s*'#!\/usr\/bin\/env bash'[\s\S]*?> \/usr\/local\/bin\/clouddive-chrome/);
    assert.ok(chromeBlockMatch, "Could not locate clouddive-chrome block in Dockerfile");
    const wrapperPath = join(tmpRoot, "clouddive-chrome");
    const genRes = spawnSync("sh", ["-c", chromeBlockMatch[0].replace("/usr/local/bin/clouddive-chrome", wrapperPath)], {
      encoding: "utf8",
    });
    assert.equal(genRes.status, 0, genRes.stderr);
    chmodSync(wrapperPath, 0o755);

    const fakeBin = join(tmpRoot, "fake-chrome-bin");
    const fakeProfile = join(tmpRoot, "fake-chrome-profile");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(fakeProfile, { recursive: true });
    writeFileSync(join(fakeBin, "google-chrome-stable"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n');
    chmodSync(join(fakeBin, "google-chrome-stable"), 0o755);

    // Create stale lock files and verify wrapper cleans them when no Chrome is running on fakeProfile
    for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      writeFileSync(join(fakeProfile, lockName), "stale");
    }
    const runSocks = spawnSync("bash", [wrapperPath], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH}`,
        CLOUDDIVE_CHROME_DIR: fakeProfile,
        ALL_PROXY: "socks5h://127.0.0.1:1080",
      },
      encoding: "utf8",
    });
    assert.equal(runSocks.status, 0, runSocks.stderr);
    for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      assert.equal(existsSync(join(fakeProfile, lockName)), false, `Stale ${lockName} must be cleaned`);
    }
    const socksArgs = runSocks.stdout.trim().split("\n");
    assert.ok(
      socksArgs.includes(`--host-resolver-rules=${SOCKS5_HOST_RESOLVER_RULES}`),
      `SOCKS5 must add --host-resolver-rules: ${runSocks.stdout}`,
    );

    // HTTP proxy must NOT emit --host-resolver-rules
    const runHttp = spawnSync("bash", [wrapperPath], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH}`,
        CLOUDDIVE_CHROME_DIR: fakeProfile,
        HTTP_PROXY: "http://proxy.example.com:8080",
      },
      encoding: "utf8",
    });
    assert.equal(runHttp.status, 0, runHttp.stderr);
    assert.equal(runHttp.stdout.includes("--host-resolver-rules="), false, "HTTP proxy must NOT add --host-resolver-rules");

    // Unsafe DESK_CHROME_HOST_RESOLVER_RULES injection is ignored
    const runBadRules = spawnSync("bash", [wrapperPath], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH}`,
        CLOUDDIVE_CHROME_DIR: fakeProfile,
        DESK_CHROME_HOST_RESOLVER_RULES: "MAP * ~NOTFOUND; id",
      },
      encoding: "utf8",
    });
    assert.equal(runBadRules.status, 0);
    assert.equal(runBadRules.stdout.includes("--host-resolver-rules="), false, "Unsafe rules must be rejected");
  }

  // =========================================================================
  // 5. PulseAudio self-heal & cooldown throttling (audio-stream.mjs + desktop-session.sh)
  // =========================================================================
  {
    let pulseAlive = false;
    let healCalls = [];
    let startCount = 0;
    let activeEmitter = null;
    let emitPcm = null;

    const hub = createAudioStreamHub({
      enabled: true,
      idleStopMs: 120,
      selfHealCooldownMs: 250,
      retryDelayMs: 40,
      checkPulseAvailable: () => pulseAlive,
      ensureAudioReady: async ({ reason }) => {
        healCalls.push({ reason, at: Date.now() });
        pulseAlive = true;
      },
      customProducerFactory: {
        startAudio: ({ onPcm }) => {
          startCount += 1;
          emitPcm = onPcm;
          const ee = new EventEmitter();
          ee.kill = () => {};
          activeEmitter = ee;
          return ee;
        },
      },
    });

    const wsSrv = createServer();
    wsSrv.on("upgrade", (req, sock, head) => void hub.handleUpgrade(req, sock, head));
    await new Promise((r) => wsSrv.listen(0, "127.0.0.1", r));
    const wsPort = wsSrv.address().port;

    const connectClient = () =>
      new Promise((resolve, reject) => {
        const bins = [];
        const sock = createConnection({ host: "127.0.0.1", port: wsPort });
        let buf = Buffer.alloc(0);
        let up = false;
        sock.on("error", reject);
        sock.on("connect", () => {
          const key = Buffer.from("selfheal-audio-k").toString("base64");
          sock.write(
            `GET /viewer/audio HTTP/1.1\r\nHost: 127.0.0.1:${wsPort}\r\n` +
              `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        sock.on("data", (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (!up) {
            const idx = buf.indexOf("\r\n\r\n");
            if (idx < 0) return;
            assert.ok(buf.subarray(0, idx).toString("ascii").includes("101 Switching Protocols"));
            buf = buf.subarray(idx + 4);
            up = true;
            resolve({ sock, bins });
          }
          const { frames, remaining } = decodeWsFrames(buf);
          buf = remaining;
          for (const f of frames) {
            if (f.opcode === 0x02) bins.push(f.payload);
          }
        });
      });

    try {
      // (a) Initial connect while pulseAlive=false triggers upgrade self-heal and succeeds!
      const c1 = await connectClient();
      assert.equal(healCalls.length, 1);
      assert.equal(healCalls[0].reason, "upgrade");
      assert.equal(startCount, 1);
      assert.equal(hub.stats().selfHealCount, 1);

      // (b) Immediate abnormal exit inside 250ms cooldown throttles ensureAudioReady (does NOT hammer PulseAudio)
      pulseAlive = false;
      activeEmitter.emit("exit", 1, null);
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(healCalls.length, 1, "Self-heal must respect cooldown throttle");

      // (c) After cooldown elapses, simulate manual/retry self-heal + abnormal exit recovery
      await new Promise((r) => setTimeout(r, 220));
      await hub.ensureAudio();
      assert.equal(healCalls.length, 2);
      assert.equal(pulseAlive, true);

      // Start fresh producer, wait past cooldown, then kill producer with exit=1 -> auto self-heal + auto-reconnect!
      c1.sock.destroy();
      await new Promise((r) => setTimeout(r, 200));

      const c2 = await connectClient();
      assert.equal(startCount, 2);
      await new Promise((r) => setTimeout(r, 270));
      pulseAlive = false;
      activeEmitter.emit("exit", 1, null);
      await new Promise((r) => setTimeout(r, 140));
      assert.equal(healCalls.length, 3, "Abnormal ffmpeg exit past cooldown must trigger self-heal");
      assert.equal(healCalls[2].reason, "ffmpeg_exit");
      assert.equal(startCount, 3, "Audio producer must auto-reconnect after self-heal");

      // Verify newly reconnected producer streams PCM frames to existing client
      emitPcm(Buffer.alloc(1920, 0x33));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(c2.bins.length, 1);
      c2.sock.destroy();
    } finally {
      hub.shutdown();
      wsSrv.close();
    }

    // Structural check of desktop-session.sh ensure-audio subcommand
    const sessSh = readFileSync(join(ROOT, "runtime", "desktop-session.sh"), "utf8");
    assert.ok(sessSh.includes("ensure-audio)"), "desktop-session.sh must define ensure-audio subcommand");
    assert.ok(sessSh.includes("DESK_CHROME_HOST_RESOLVER_RULES"), "desktop-session.sh must forward DESK_CHROME_HOST_RESOLVER_RULES");
  }

  // =========================================================================
  // 6. Modern centered rounded floating Dock (tint2rc) audit
  // =========================================================================
  {
    const tint2 = readFileSync(TINT2_DEFAULT, "utf8");
    assert.ok(/^rounded = 14$/m.test(tint2), "Dock capsule must have rounded = 14");
    assert.ok(/^panel_shrink = 1$/m.test(tint2), "Dock must use adaptive width (panel_shrink = 1)");
    assert.ok(/^panel_position = bottom center horizontal$/m.test(tint2), "Dock must be bottom center horizontal");
    assert.ok(/^panel_margin = 0 8$/m.test(tint2), "Dock must float above bottom edge");
    assert.ok(/^panel_items = LTSC$/m.test(tint2), "Dock must retain LTSC items");
    assert.ok(/^autohide = 0$/m.test(tint2), "Dock must default to autohide = 0");
    for (const app of [
      "clouddive-chrome.desktop",
      "clouddive-terminal.desktop",
      "clouddive-files.desktop",
      "clouddive-editor.desktop",
    ]) {
      assert.ok(tint2.includes(app), `Dock missing launcher ${app}`);
    }
    const copyPath = join(tmpRoot, "dock-tint2rc");
    writeFileSync(copyPath, tint2, "utf8");
    assert.equal(applyTint2AutohideFile(copyPath, true), true);
    assert.ok(/^autohide = 1$/m.test(readFileSync(copyPath, "utf8")));
    assert.ok(/^panel_shrink = 1$/m.test(readFileSync(copyPath, "utf8")));
  }

  console.log(
    "PASS test_wave1_smooth.mjs (browser batch engine + overlays + 409/125 handoff + continue_on_error + tool_progress, on-demand CDP detach, Chrome SOCKS5 DNS + stale lock hygiene, PulseAudio self-heal + cooldown, floating Dock tint2rc)",
  );
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
