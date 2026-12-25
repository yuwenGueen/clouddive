#!/usr/bin/env node
// Unit & integration tests for CloudDive clean-room Node runtime modules:
//   1. runtime/env-policy.mjs (all 8 LLM API key categories + CNB/CloudDive stripping + CLI)
//   2. runtime/shell-runner.mjs (CircularByteRing wrap/truncation + AbortController timeout teardown)
//   3. runtime/control-hub.mjs (in-memory ownership, revision, waiters, lifecycle, read-only UDS query socket)
//   4. runtime/x11-input.mjs (key normalization, pointer/drag/scroll/UTF-8 clipboard paste, WSS /viewer/input)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createControlHub, parseAutoReturnMs } from "../runtime/control-hub.mjs";
import {
  LLM_SECRET_CATEGORIES,
  buildSanitizedEnv,
  isSensitiveEnvKey,
  listKeysToStrip,
} from "../runtime/env-policy.mjs";
import { connectUpstreamWebSocket } from "../runtime/live-providers.mjs";
import { CircularByteRing, executeShellCommand } from "../runtime/shell-runner.mjs";
import {
  clampPoint,
  computeWheelPlan,
  createX11InputBridge,
  normalizeKeyChord,
  normalizeKeyToken,
} from "../runtime/x11-input.mjs";

const ENV_POLICY_SCRIPT = fileURLToPath(new URL("../runtime/env-policy.mjs", import.meta.url));
const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-cleanroom-"));

try {
  // -------------------------------------------------------------------------
  // 1. env-policy.mjs — all 9 LLM/Chat key categories + CNB/CloudDive isolation
  // -------------------------------------------------------------------------
  assert.equal(Object.keys(LLM_SECRET_CATEGORIES).length, 9, "Expected 9 LLM/Chat secret categories");
  const dirtyEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/root",
    USER_KEEP: "safe-value",
    CNB_TOKEN: "sec-cnb",
    CNB_TOKEN_EXTRA: "sec-cnb2",
    GITHUB_TOKEN: "ghp-sec-1",
    GH_TOKEN: "ghp-sec-2",
    CLOUDDIVE_GH_TOKEN: "ghp-sec-3",
    CODESPACES_TOKEN: "cs-sec-1",
    CODESPACE_TOKEN: "cs-sec-2",
    GITHUB_ACTIONS_RUNTIME_TOKEN: "gha-sec-1",
    CODESPACES_AUTH_SECRET: "cs-auth-sec",
    GIT_ASKPASS: "/tmp/askpass",
    CLOUDDIVE_API_TOKEN: "sec-api",
    CLOUDDIVE_ARCHIVE_KEY: "sec-arch",
    GEMINI_API_KEY: "sec-gem",
    GOOGLE_API_KEY: "sec-goog",
    DASHSCOPE_API_KEY: "sec-qwen",
    ZHIPU_API_KEY: "sec-glm",
    OPENAI_API_KEY: "sec-oai",
    ANTHROPIC_API_KEY: "sec-ant",
    ARK_API_KEY: "sec-ark",
    DEEPSEEK_API_KEY: "sec-ds",
    CLOUDDIVE_LIVE_API_KEY: "sec-live",
    CLOUDDIVE_CHAT_PROVIDER: "qwen",
    CLOUDDIVE_CHAT_API_KEY: "sec-chat-key",
    CLOUDDIVE_CHAT_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    CLOUDDIVE_CHAT_MODEL: "qwen-plus",
    CLOUDDIVE_CHAT_VISION_MODEL: "qwen-vl-max",
    CLOUDDIVE_CHAT_SECRETS_REPO: "acme/secrets",
    CLOUDDIVE_CHAT_SECRETS_FILE: "clouddive-chat.yml",
    ACC_PRODUCT_CONFIG: '{"token":"acc-0"}',
    ACC_PRODUCT_CONFIG_V2: '{"token":"acc-v2"}',
    ACC_PRODUCT_CONFIG_V3: '{"token":"acc-v3"}',
    ACC_PRODUCT_CONFIG_PATH: "/run/secrets/acc_product_config",
    ACC_PRODUCT_CONFIG_FUTURE: "future-acc",
    CODEBUDDY_TOKEN: "cb-ide-secret-token",
  };

  for (const k of Object.keys(dirtyEnv)) {
    const expectStrip = !["PATH", "HOME", "USER_KEEP"].includes(k);
    assert.equal(isSensitiveEnvKey(k), expectStrip, `isSensitiveEnvKey mismatch for ${k}`);
  }

  const scrubbed = buildSanitizedEnv(dirtyEnv, { workspaceDir: "/workspace", display: ":99" });
  assert.equal(scrubbed.USER_KEEP, "safe-value");
  assert.ok(scrubbed.PATH.startsWith("/workspace/.clouddive/local/bin:"));
  assert.equal(scrubbed.GTK_IM_MODULE, "fcitx");
  for (const stripped of listKeysToStrip(dirtyEnv)) {
    assert.equal(stripped in scrubbed, false, `Key ${stripped} was not scrubbed`);
  }

  // CLI --exec mode strips secrets cleanly (including CNB/IDE injected credentials)
  const cliExec = spawnSync(
    process.execPath,
    [
      ENV_POLICY_SCRIPT,
      "--exec",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write(JSON.stringify({k:process.env.DASHSCOPE_API_KEY||'',acc:process.env.ACC_PRODUCT_CONFIG_V2||'',cb:process.env.CODEBUDDY_TOKEN||'',u:process.env.USER_KEEP||''}))",
    ],
    { env: { ...process.env, ...dirtyEnv }, encoding: "utf8" },
  );
  assert.equal(cliExec.status, 0, cliExec.stderr);
  assert.deepEqual(JSON.parse(cliExec.stdout), { k: "", acc: "", cb: "", u: "safe-value" });

  // -------------------------------------------------------------------------
  // 2. shell-runner.mjs — CircularByteRing + AbortController timeout teardown
  // -------------------------------------------------------------------------
  const ring = new CircularByteRing(16);
  ring.append("0123456789");
  assert.equal(ring.byteLength, 10);
  assert.equal(ring.discardedBytes, 0);
  assert.equal(ring.toUtf8(), "0123456789");

  ring.append("ABCDEFGHIJ"); // total 20 -> wraps around capacity 16, drops 4 bytes ("0123")
  assert.equal(ring.byteLength, 16);
  assert.equal(ring.discardedBytes, 4);
  assert.equal(ring.toBuffer().toString("utf8"), "456789ABCDEFGHIJ");
  assert.ok(ring.toUtf8().startsWith("[output truncated: 4 earlier bytes dropped]\n456789ABCDEFGHIJ"));

  // Oversized single chunk > capacity
  ring.append("abcdefghijklmnopqrstuvwxyz0123456789");
  assert.equal(ring.toBuffer().toString("utf8"), "uvwxyz0123456789");

  const okRun = await executeShellCommand({
    command: "printf 'hello-out'; printf 'hello-err' >&2",
    cwd: tmpRoot,
    env: scrubbed,
    timeoutMs: 5000,
  });
  assert.equal(okRun.exitCode, 0);
  assert.equal(okRun.stdout, "hello-out");
  assert.equal(okRun.stderr, "hello-err");
  assert.equal(okRun.timedOut, false);

  const timeoutRun = await executeShellCommand({
    command: "sleep 30",
    cwd: tmpRoot,
    env: scrubbed,
    timeoutMs: 250,
  });
  assert.equal(timeoutRun.exitCode, 124);
  assert.equal(timeoutRun.timedOut, true);
  assert.ok(timeoutRun.stderr.includes("timed out"));

  // -------------------------------------------------------------------------
  // 3. control-hub.mjs — in-memory state machine + read-only UDS query socket
  // -------------------------------------------------------------------------
  const hub = createControlHub();
  const ctrlEvents = [];
  const lcEvents = [];
  hub.on("control", (e) => ctrlEvents.push(e));
  hub.on("lifecycle", (e) => lcEvents.push(e));

  assert.deepEqual(hub.getState(), { control: "agent", userControl: false, revision: 0, autoReturnMs: 60000 });
  assert.equal(hub.getFullSnapshot().autoReturnMs, 60000);
  assert.equal(hub.checkAgentAccess(0).allowed, true);

  // parseAutoReturnMs + idle auto-return + touchUserInput isolation
  assert.equal(parseAutoReturnMs(undefined), 60000);
  assert.equal(parseAutoReturnMs("0"), 0);
  assert.equal(parseAutoReturnMs("off"), 0);
  assert.equal(parseAutoReturnMs("false"), 0);
  assert.equal(parseAutoReturnMs("1000"), 5000);
  assert.equal(parseAutoReturnMs("9999999"), 3600000);
  assert.equal(parseAutoReturnMs("45000"), 45000);

  const idleHub = createControlHub({ env: { CLOUDDIVE_AUTO_RETURN_MS: "15000" }, idleCheckIntervalMs: 0 });
  const idleCtrlEvents = [];
  idleHub.on("control", (e) => idleCtrlEvents.push(e));
  assert.equal(idleHub.getAutoReturnMs(), 15000);
  assert.equal(idleHub.getState().autoReturnMs, 15000);
  assert.equal(idleHub.checkIdleAutoReturn(Date.now() + 999999), null); // agent mode -> no-op

  const enteredUser = idleHub.setOwner("user", undefined, { reason: "direct_click" });
  assert.equal(enteredUser.reason, "direct_click");
  const initialUserTs = idleHub.getLastUserInputAt();
  // AI touchActivity() MUST NOT reset lastUserInputAt
  await new Promise((r) => setTimeout(r, 15));
  idleHub.touchActivity();
  assert.equal(idleHub.getLastUserInputAt(), initialUserTs);
  assert.equal(idleHub.checkIdleAutoReturn(initialUserTs + 14_999), null);

  // External handoff waiter (waiters.size > 0) MUST prevent idle auto-return
  const extWaitAbort = new AbortController();
  const extWait = idleHub.waitForState({ until: "agent", timeoutMs: 5000, signal: extWaitAbort.signal });
  assert.equal(idleHub.waitingCount(), 1);
  assert.equal(idleHub.checkIdleAutoReturn(initialUserTs + 120_000), null);
  assert.equal(idleHub.isUserControl(), true);
  extWaitAbort.abort();
  await extWait;
  assert.equal(idleHub.waitingCount(), 0);

  // touchUserInput() resets idle timer; once threshold elapses with waiters.size === 0, auto-returns to agent
  idleHub.touchUserInput(initialUserTs + 10_000);
  assert.equal(idleHub.checkIdleAutoReturn(initialUserTs + 24_999), null);
  const autoRet = idleHub.checkIdleAutoReturn(initialUserTs + 25_000);
  assert.ok(autoRet);
  assert.equal(autoRet.control, "agent");
  assert.equal(autoRet.userControl, false);
  assert.equal(autoRet.reason, "idle_auto_return");
  assert.equal(autoRet.autoReturned, true);
  assert.equal(idleCtrlEvents[idleCtrlEvents.length - 1].autoReturned, true);
  assert.equal(idleCtrlEvents[idleCtrlEvents.length - 1].reason, "idle_auto_return");

  // Disabling autoReturnMs (0 / false) suppresses idle auto-return; clamping works
  assert.equal(idleHub.setAutoReturnMs(false), 0);
  idleHub.setOwner("user");
  assert.equal(idleHub.checkIdleAutoReturn(Date.now() + 999_999), null);
  assert.equal(idleHub.setAutoReturnMs(1000), 5000);
  assert.equal(idleHub.setAutoReturnMs(9_999_999), 3_600_000);
  assert.throws(() => idleHub.setAutoReturnMs(-1));
  idleHub.close();

  const ctrlSock = join(tmpRoot, "control-ro.sock");
  await hub.startQuerySocket(ctrlSock);
  assert.equal(existsSync(ctrlSock), true);

  async function queryControlSock(line) {
    return new Promise((resolve, reject) => {
      const s = createConnection({ path: ctrlSock });
      let buf = "";
      s.setEncoding("utf8");
      s.once("error", reject);
      s.once("connect", () => s.write(`${line}\n`));
      s.on("data", (d) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          s.destroy();
          resolve(JSON.parse(buf.slice(0, nl)));
        }
      });
    });
  }

  const q0 = await queryControlSock("CHECK 0");
  assert.equal(q0.allowed, true);
  assert.equal(q0.revision, 0);

  const u1 = hub.setOwner("user");
  assert.equal(u1.userControl, true);
  assert.equal(u1.revision, 1);

  const q1 = await queryControlSock("CHECK 1");
  assert.equal(q1.allowed, false);
  assert.equal(q1.exitCode, 125);
  assert.equal(q1.handoff, true);

  // Instant waiter wakeup
  const waitP = hub.waitForState({ until: "agent", timeoutMs: 3000 });
  assert.equal(hub.waitingCount(), 1);
  const ret1 = hub.setOwner("agent");
  assert.equal(ret1.resumedWaiters, 1);
  const w1 = await waitP;
  assert.equal(w1.matched, true);
  assert.equal(w1.control, "agent");
  assert.equal(w1.revision, 1);

  // Stale revision check rejected via UDS
  const qStale = await queryControlSock("CHECK 0");
  assert.equal(qStale.allowed, false);
  assert.equal(qStale.exitCode, 125);
  const qFresh = await queryControlSock("CHECK 1");
  assert.equal(qFresh.allowed, true);

  // Strict separation: initial no-arg admission still works, while subsequent re-verification & UDS CHECK reject missing/invalid revisions
  assert.equal(hub.checkAgentAccess().allowed, true);
  assert.equal(hub.checkAgentAccess(undefined, { requireRevision: true }).allowed, false);
  assert.equal(hub.checkAgentAccess(null, { requireRevision: true }).allowed, false);
  assert.equal(hub.checkAgentAccess("abc").allowed, false);
  assert.equal(hub.checkAgentAccess(-1).allowed, false);
  for (const badLine of ["CHECK", "CHECK ", "CHECK null", "CHECK undefined", "CHECK abc", "CHECK -1", "CHECK 1.5"]) {
    const qBad = await queryControlSock(badLine);
    assert.equal(qBad.allowed, false, `Expected UDS reject for ${JSON.stringify(badLine)}`);
    assert.equal(qBad.exitCode, 125);
    assert.equal(qBad.handoff, true);
  }
  // Revision 0 is explicitly valid when current revision is 0
  const zeroHub = createControlHub({ idleCheckIntervalMs: 0 });
  const zeroSock = join(tmpRoot, "control-zero.sock");
  await zeroHub.startQuerySocket(zeroSock);
  try {
    const qz0 = await new Promise((resolve, reject) => {
      const s = createConnection({ path: zeroSock });
      let buf = "";
      s.setEncoding("utf8");
      s.once("error", reject);
      s.once("connect", () => s.write("CHECK 0\n"));
      s.on("data", (d) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl >= 0) { s.destroy(); resolve(JSON.parse(buf.slice(0, nl))); }
      });
    });
    assert.equal(qz0.allowed, true);
    assert.equal(qz0.revision, 0);
  } finally {
    zeroHub.close();
  }

  hub.setLifecycle("saving", { reason: "test", willShutdown: false });
  assert.equal(lcEvents[lcEvents.length - 1].phase, "saving");

  // -------------------------------------------------------------------------
  // 4. x11-input.mjs — key mapping, actions, UTF-8 clipboard paste, WSS /viewer/input
  // -------------------------------------------------------------------------
  assert.equal(normalizeKeyToken("Enter"), "Return");
  assert.equal(normalizeKeyToken("ArrowDown"), "Down");
  assert.equal(normalizeKeyChord("ctrl+shift+v"), "ctrl+shift+v");
  assert.equal(normalizeKeyChord("cmd+l"), "super+l");
  assert.throws(() => normalizeKeyToken("bad;rm"));
  assert.deepEqual(clampPoint(-50, 9999, 1280, 800), { x: 0, y: 799 });
  assert.deepEqual(computeWheelPlan({ dy: 120 }), [{ button: "5", ticks: 3 }]);
  assert.deepEqual(computeWheelPlan({ direction: "up", amount: 4 }), [{ button: "4", ticks: 4 }]);

  const xCalls = [];
  const clipWrites = [];
  let activeClass = "Google-chrome";
  const bridge = createX11InputBridge({
    display: ":99",
    env: scrubbed,
    controlHub: hub,
    execRunner: async (_bin, args) => {
      xCalls.push(args);
      if (args[0] === "getactivewindow") return activeClass;
      return "";
    },
    clipboardRunner: async (text) => {
      clipWrites.push(text);
    },
  });

  await bridge.performAction({ action: "click", x: 100, y: 200 });
  assert.deepEqual(xCalls.pop(), ["mousemove", "100", "200", "click", "1"]);

  await bridge.performAction({ action: "double_click", x: 50, y: 60 });
  assert.deepEqual(xCalls.pop(), ["mousemove", "50", "60", "click", "--repeat", "2", "--delay", "60", "1"]);

  await bridge.performAction({ action: "drag", from_x: 10, from_y: 20, to_x: 300, to_y: 400 });
  assert.deepEqual(xCalls.pop(), ["mousemove", "10", "20", "mousedown", "1", "mousemove", "300", "400", "mouseup", "1"]);

  assert.deepEqual(bridge.getResolution(), { width: 1920, height: 1080 });
  const c0 = await bridge.performAction({ action: "click", x: 2500, y: 1500 });
  assert.deepEqual({ x: c0.x, y: c0.y }, { x: 1919, y: 1079 });
  xCalls.pop();
  bridge.setResolution(1280, 800);
  assert.deepEqual(bridge.getResolution(), { width: 1280, height: 800 });
  const c1 = await bridge.performAction({ action: "click", x: 1800, y: 1100 });
  assert.deepEqual({ x: c1.x, y: c1.y }, { x: 1279, y: 799 });
  xCalls.pop();
  bridge.setResolution(1920, 1200);
  assert.deepEqual(bridge.getResolution(), { width: 1920, height: 1200 });
  const c2 = await bridge.performAction({ action: "click", x: 1800, y: 1100 });
  assert.deepEqual({ x: c2.x, y: c2.y }, { x: 1800, y: 1100 });
  xCalls.pop();
  bridge.setResolution(1920, 1080);

  await bridge.performAction({ action: "type", text: "hello" });
  assert.deepEqual(xCalls.pop(), ["type", "--clearmodifiers", "--delay", "4", "--", "hello"]);

  // UTF-8 Chinese text uses clipboard paste (ctrl+v in Chrome, ctrl+shift+v in Terminal)
  await bridge.performAction({ action: "type", text: "你好云桌面" });
  assert.equal(clipWrites.pop(), "你好云桌面");
  assert.deepEqual(xCalls.pop(), ["key", "--clearmodifiers", "ctrl+v"]);

  activeClass = "xfce4-terminal";
  await bridge.performAction({ action: "type", text: "终端中文", submit: true });
  assert.equal(clipWrites.pop(), "终端中文");
  assert.deepEqual(xCalls.pop(), ["key", "--clearmodifiers", "Return"]);
  assert.deepEqual(xCalls.pop(), ["key", "--clearmodifiers", "ctrl+shift+v"]);

  // P0-3: X11 serialQueue dequeue MUST re-verify gate.revision BEFORE dispatching X11 input (0 inputs on takeover!)
  {
    const qHub = createControlHub({ idleCheckIntervalMs: 0 });
    const qCalls = [];
    let releaseFirst;
    const firstEntered = new Promise((res) => { releaseFirst = res; });
    let holdResolve;
    const holdPromise = new Promise((res) => { holdResolve = res; });
    const qBridge = createX11InputBridge({
      display: ":99",
      env: scrubbed,
      controlHub: qHub,
      execRunner: async (_bin, args) => {
        qCalls.push(args);
        if (qCalls.length === 1) {
          releaseFirst();
          await holdPromise;
        }
        return "";
      },
    });

    const gate1 = qHub.checkAgentAccess();
    assert.equal(gate1.allowed, true);
    const pFirst = qBridge.performAction(
      { action: "click", x: 10, y: 10 },
      { beforeExecute: () => qHub.checkAgentAccess(gate1.revision, { requireRevision: true }) },
    );
    await firstEntered;

    // Queue #2 and #3 while #1 is in-flight; human takes over BEFORE #2/#3 dequeue!
    const gate2 = qHub.checkAgentAccess();
    const pSecond = qBridge.performAction(
      { action: "click", x: 50, y: 60 },
      { beforeExecute: () => qHub.checkAgentAccess(gate2.revision, { requireRevision: true }) },
    );
    const pThird = qBridge.pasteFromClipboard({
      beforeExecute: () => qHub.checkAgentAccess(gate2.revision, { requireRevision: true }),
    });
    qHub.setOwner("user");
    holdResolve();

    await pFirst;
    await assert.rejects(pSecond, (err) => err?.handoff === true && err?.exitCode === 125 && err?.httpStatus === 409);
    await assert.rejects(pThird, (err) => err?.handoff === true && err?.exitCode === 125 && err?.httpStatus === 409);
    assert.equal(qCalls.length, 1, "Queued X11 actions after human takeover must dispatch 0 underlying X11 inputs");
    qHub.close();
  }

  // WSS /viewer/input live handshake + control ownership gate + ACK
  const wsSrv = createServer();
  wsSrv.on("upgrade", (req, sock, head) => void bridge.handleWebSocketUpgrade(req, sock, head));
  await new Promise((r) => wsSrv.listen(0, "127.0.0.1", r));
  const wsPort = wsSrv.address().port;

  try {
    const ws = connectUpstreamWebSocket(`ws://127.0.0.1:${wsPort}/viewer/input`);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const acks = [];
    ws.on("message", (raw) => acks.push(JSON.parse(raw.toString("utf8"))));

    // Currently owner is "agent" -> must reject with ok: false
    ws.send(JSON.stringify({ id: 1, action: "click", x: 10, y: 10 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(acks[0]?.id, 1);
    assert.equal(acks[0]?.ok, false);

    // Switch to user control -> must accept & ACK ok: true and refresh lastUserInputAt
    hub.setOwner("user");
    hub.touchUserInput(1000);
    ws.send(JSON.stringify({ id: 2, action: "click", x: 333, y: 444 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(acks[1]?.id, 2);
    assert.equal(acks[1]?.ok, true);
    assert.ok(hub.getLastUserInputAt() > 1000, "WSS /viewer/input human input must call controlHub.touchUserInput()");
    assert.deepEqual(xCalls[xCalls.length - 1], ["mousemove", "333", "444", "click", "1"]);

    ws.close(1000, "done");
  } finally {
    bridge.close();
    wsSrv.close();
    hub.close();
  }

  console.log("PASS test_cleanroom_modules.mjs (env-policy 9 categories, CircularByteRing + AbortController, ControlHub + UDS query, X11InputBridge + WSS /viewer/input)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
