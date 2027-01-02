#!/usr/bin/env node
// Comprehensive tests for CloudDive standalone Docker deployment:
//   1. CLOUDDIVE_PROFILE=standard|lite & CLOUDDIVE_LOW_MEM=1 parsing, resolution, FPS cap, Chrome flags
//   2. Idle desktop sleep & single-flight on-demand wake (server.mjs + desktop-session.sh stop)
//   3. docker-compose.yml, docker/.env.example, docker/Caddyfile.example & docker/deploy.sh
//   4. Root VERSION single source of truth, scripts/sync-version.mjs, and dual-platform Tag CI

import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { createHash } from "node:crypto";
import {
  SUPPORTED_SYSTEM_LOCALES,
  classifyMachineTier,
  extractClientIp,
  isLoopbackIp,
  isPrivateOrLoopbackIp,
  parseAgentPolicySetting,
  parseBasePath,
  parseChromeRendererLimit,
  parseDesktopSleepSetting,
  parseEmbedAllowedOrigins,
  parseFpsSetting,
  parseHumanPacingDelayRange,
  parseHumanPacingSetting,
  parseMaxBitrateKbps,
  parseProfileSetting,
  parseQualitySetting,
  parseTrustProxySetting,
  resolveDesktopEnv,
  resolveDesktopSleepMs,
  toPublicDesktopEnvMeta,
} from "../runtime/desktop-env.mjs";
import { buildChatSystemPrompt } from "../runtime/chat-agent.mjs";
import {
  VIEWER_LANG_STORAGE_KEY,
  applyServerDefaultViewerLang,
  getViewerLang,
  initViewerI18n,
} from "../runtime/viewer-i18n.mjs";
import { parseResolutionSpec } from "../runtime/resolution.mjs";
import {
  FRAME_H264_DELTA,
  FRAME_H264_KEY,
  FRAME_MOTION_JPEG,
  LITE_QUALITY_PROFILES,
  LITE_SOCKET_BACKLOG,
  MAX_SOCKET_BACKLOG,
  MJPEG_DEFAULT_FPS,
  MJPEG_LITE_FPS,
  buildH264Args,
  buildJpegArgs,
  buildStillArgs,
  createStreamHub,
  decodeWsFrames,
  resolveAdaptiveH264Fps,
  resolveEffectiveH264Fps,
  resolveH264EncodingSpec,
  resolveSocketBacklogLimit,
  shouldSkipStillPng,
} from "../runtime/stream.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RUNTIME_DIR = join(ROOT, "runtime");
const SERVER_SCRIPT = join(RUNTIME_DIR, "server.mjs");
const DESKTOP_ENV_SCRIPT = join(RUNTIME_DIR, "desktop-env.mjs");
const RESOLUTION_SCRIPT = join(RUNTIME_DIR, "resolution.mjs");
const SESSION_SCRIPT = join(RUNTIME_DIR, "desktop-session.sh");
const ENTRYPOINT_SCRIPT = join(RUNTIME_DIR, "docker-entrypoint.sh");
const VIEWER_SCRIPT = join(RUNTIME_DIR, "docker-viewer.sh");
const ROTATE_SCRIPT = join(RUNTIME_DIR, "docker-rotate-token.sh");
const DEPLOY_SCRIPT = join(ROOT, "docker", "deploy.sh");

function makeTempDir(t, prefix = "cd-docker-standalone-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function getFreePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

test("desktop-env parses standard/lite profile, CLOUDDIVE_LOW_MEM, and CLOUDDIVE_DESKTOP_SLEEP_MS", () => {
  assert.deepEqual(parseProfileSetting(undefined, undefined), { profile: "standard", lowMem: false, warning: null });
  assert.deepEqual(parseProfileSetting("lite", undefined), { profile: "lite", lowMem: true, warning: null });
  assert.deepEqual(parseProfileSetting("LITE", "0"), { profile: "lite", lowMem: true, warning: null });
  assert.deepEqual(parseProfileSetting("standard", "1"), { profile: "standard", lowMem: true, warning: null });
  const badProf = parseProfileSetting("turbo", undefined);
  assert.equal(badProf.profile, "standard");
  assert.equal(badProf.lowMem, false);
  assert.match(badProf.warning, /CLOUDDIVE_PROFILE/);

  assert.equal(resolveDesktopSleepMs({}), 0);
  assert.equal(resolveDesktopSleepMs({ CLOUDDIVE_DESKTOP_SLEEP_MS: "30m" }), 1_800_000);
  assert.equal(resolveDesktopSleepMs({ CLOUDDIVE_DESKTOP_SLEEP_MS: "1800000" }), 1_800_000);
  assert.equal(resolveDesktopSleepMs({ CLOUDDIVE_DESKTOP_SLEEP_MS: "0" }), 0);
  assert.equal(resolveDesktopSleepMs({ CLOUDDIVE_DESKTOP_SLEEP_MS: "off" }), 0);
  const badSleep = parseDesktopSleepSetting("forever");
  assert.equal(badSleep.valid, false);
  assert.equal(badSleep.desktopSleepMs, 0);

  const resolvedLite = resolveDesktopEnv({
    CLOUDDIVE_BACKEND: "docker",
    CLOUDDIVE_PROFILE: "lite",
    CLOUDDIVE_DESKTOP_SLEEP_MS: "15m",
  });
  assert.equal(resolvedLite.profile, "lite");
  assert.equal(resolvedLite.lowMem, true);
  assert.equal(resolvedLite.desktopSleepMs, 900_000);
  const pub = toPublicDesktopEnvMeta(resolvedLite);
  assert.equal(pub.profile, "lite");
  assert.equal(pub.lowMem, true);

  // CLI --session-env exports DESK_PROFILE, DESK_LOW_MEM, DESK_SLEEP_MS
  const sessOut = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--session-env"], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PROFILE: "lite",
      CLOUDDIVE_DESKTOP_SLEEP_MS: "20m",
    },
    encoding: "utf8",
  });
  assert.equal(sessOut.status, 0, sessOut.stderr);
  assert.ok(sessOut.stdout.includes("DESK_PROFILE\x00lite\x00"));
  assert.ok(sessOut.stdout.includes("DESK_LOW_MEM\x001\x00"));
  assert.ok(sessOut.stdout.includes("DESK_SLEEP_MS\x001200000\x00"));
});

test("resolution defaults to 1280x800 in lite/lowMem unless explicit WxH is provided", () => {
  assert.equal(parseResolutionSpec("").resolution, "1920x1080");
  assert.equal(parseResolutionSpec("", { profile: "lite" }).resolution, "1280x800");
  assert.equal(parseResolutionSpec("", { lowMem: true }).resolution, "1280x800");
  assert.equal(parseResolutionSpec("default", { profile: "lite" }).resolution, "1280x800");
  assert.equal(parseResolutionSpec("auto", { cpuCount: 8, profile: "lite" }).resolution, "1280x800");
  assert.equal(parseResolutionSpec("1920x1080", { profile: "lite" }).resolution, "1920x1080");

  const cliLite = spawnSync(process.execPath, [RESOLUTION_SCRIPT, "--resolve", "--cpus", "8"], {
    env: { PATH: process.env.PATH, CLOUDDIVE_PROFILE: "lite" },
    encoding: "utf8",
  });
  assert.equal(cliLite.status, 0, cliLite.stderr);
  assert.equal(cliLite.stdout.trim(), "1280 800");

  const cliExplicit = spawnSync(process.execPath, [RESOLUTION_SCRIPT, "--resolve", "1600x900", "--profile", "lite"], {
    env: { PATH: process.env.PATH },
    encoding: "utf8",
  });
  assert.equal(cliExplicit.status, 0, cliExplicit.stderr);
  assert.equal(cliExplicit.stdout.trim(), "1600 900");
});

test("stream.mjs caps auto FPS at 20fps in lite/lowMem mode", () => {
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 4, width: 1920, height: 1080 }), 30);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 16, width: 1920, height: 1080 }), 60);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 4, width: 1920, height: 1080, profile: "lite" }), 20);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 16, width: 1280, height: 800, lowMem: true }), 20);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 8, width: 1920, height: 1080, env: { CLOUDDIVE_PROFILE: "lite" } }), 20);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 8, width: 1920, height: 1080, env: { CLOUDDIVE_LOW_MEM: "1" } }), 20);
  // Explicit manual override still honored
  assert.equal(resolveEffectiveH264Fps(30, { cpuCount: 4, width: 1280, height: 800, lowMem: true }), 30);

  const hub = createStreamHub({
    width: 1280,
    height: 800,
    cpuCount: 8,
    lowMem: true,
    profile: "lite",
    capabilitiesOverride: { hasFfmpeg: true, hasH264: true, hasPng: true },
  });
  try {
    assert.equal(hub.stats().fpsMode, "auto");
    assert.equal(hub.stats().autoFps, 20);
    assert.equal(hub.stats().fps, 20);
  } finally {
    hub.shutdown();
  }
});

test("Dockerfile clouddive-chrome wrapper toggles low-memory Chrome flags while keeping CDP :9222", (t) => {
  const tmp = makeTempDir(t, "cd-chrome-lite-");
  const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  const chromeBlockMatch = dockerfile.match(
    /printf '%s\\n' \\\n\s*'#!\/usr\/bin\/env bash'[\s\S]*?> \/usr\/local\/bin\/clouddive-chrome/,
  );
  assert.ok(chromeBlockMatch, "Could not locate clouddive-chrome block in Dockerfile");

  const wrapperPath = join(tmp, "clouddive-chrome");
  const gen = spawnSync("sh", ["-c", chromeBlockMatch[0].replace("/usr/local/bin/clouddive-chrome", wrapperPath)], {
    encoding: "utf8",
  });
  assert.equal(gen.status, 0, gen.stderr);
  chmodSync(wrapperPath, 0o755);

  const fakeBin = join(tmp, "bin");
  const fakeProfile = join(tmp, "profile");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(fakeProfile, { recursive: true });
  writeFileSync(join(fakeBin, "google-chrome-stable"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n');
  chmodSync(join(fakeBin, "google-chrome-stable"), 0o755);

  const heavyFlags = [
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
  ];

  // Standard profile keeps heavy backgrounding flags, no renderer limit
  const stdRun = spawnSync("bash", [wrapperPath], {
    env: { PATH: `${fakeBin}:${process.env.PATH}`, CLOUDDIVE_CHROME_DIR: fakeProfile },
    encoding: "utf8",
  });
  assert.equal(stdRun.status, 0, stdRun.stderr);
  const stdArgs = stdRun.stdout.trim().split("\n");
  assert.ok(stdArgs.includes("--remote-debugging-port=9222"));
  for (const f of heavyFlags) {
    assert.ok(stdArgs.includes(f), `standard mode should include ${f}`);
  }
  assert.equal(stdArgs.includes("--renderer-process-limit=4"), false);

  // DESK_LOW_MEM=1 and CLOUDDIVE_LOW_MEM=1 drop heavy flags & add --renderer-process-limit=4
  for (const extraEnv of [{ DESK_LOW_MEM: "1" }, { CLOUDDIVE_LOW_MEM: "1" }, { DESK_PROFILE: "lite" }]) {
    const lowRun = spawnSync("bash", [wrapperPath], {
      env: { PATH: `${fakeBin}:${process.env.PATH}`, CLOUDDIVE_CHROME_DIR: fakeProfile, ...extraEnv },
      encoding: "utf8",
    });
    assert.equal(lowRun.status, 0, lowRun.stderr);
    const lowArgs = lowRun.stdout.trim().split("\n");
    assert.ok(lowArgs.includes("--remote-debugging-port=9222"), "CDP :9222 must stay enabled");
    assert.ok(lowArgs.includes("--renderer-process-limit=4"), `missing --renderer-process-limit=4 for ${JSON.stringify(extraEnv)}`);
    for (const f of heavyFlags) {
      assert.equal(lowArgs.includes(f), false, `low-mem mode must omit ${f}`);
    }
  }

  // No duplicate --renderer-process-limit when already passed by desktop-session.sh
  const dedupRun = spawnSync("bash", [wrapperPath, "--renderer-process-limit=4"], {
    env: { PATH: `${fakeBin}:${process.env.PATH}`, CLOUDDIVE_CHROME_DIR: fakeProfile, DESK_LOW_MEM: "1" },
    encoding: "utf8",
  });
  assert.equal(dedupRun.status, 0, dedupRun.stderr);
  const limitCount = dedupRun.stdout.trim().split("\n").filter((a) => a.startsWith("--renderer-process-limit=")).length;
  assert.equal(limitCount, 1);
});

test("desktop-session.sh stop action is idempotent, preserves /workspace, and never kills server.mjs", (t) => {
  const tmp = makeTempDir(t, "cd-session-stop-");
  const ws = join(tmp, "workspace");
  const runDir = join(tmp, "run");
  const stateDir = join(tmp, "state");
  mkdirSync(join(ws, ".clouddive", "chrome"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const keepFile = join(ws, "important.txt");
  writeFileSync(keepFile, "keep-me-safe\n");
  writeFileSync(join(ws, ".clouddive", "chrome", "SingletonLock"), "stale");
  writeFileSync(join(runDir, "automation.sock"), "stale");

  const stopRes = spawnSync("bash", [SESSION_SCRIPT, "stop"], {
    env: {
      PATH: process.env.PATH,
      DISPLAY: ":199",
      CLOUDDIVE_RUNTIME_DIR: RUNTIME_DIR,
      CLOUDDIVE_WORKSPACE: ws,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_NOVNC_PORT: "16080",
      CLOUDDIVE_VNC_PORT: "15900",
    },
    encoding: "utf8",
  });
  assert.equal(stopRes.status, 0, stopRes.stderr);
  assert.equal(readFileSync(keepFile, "utf8"), "keep-me-safe\n", "/workspace must remain untouched");
  assert.equal(existsSync(join(ws, ".clouddive", "chrome", "SingletonLock")), false, "stale Chrome lock removed");
  assert.equal(existsSync(join(runDir, "automation.sock")), false, "stale automation sock removed");
  // Idempotent second stop
  const stop2 = spawnSync("bash", [SESSION_SCRIPT, "stop"], {
    env: {
      PATH: process.env.PATH,
      DISPLAY: ":199",
      CLOUDDIVE_RUNTIME_DIR: RUNTIME_DIR,
      CLOUDDIVE_WORKSPACE: ws,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_NOVNC_PORT: "16080",
      CLOUDDIVE_VNC_PORT: "15900",
    },
    encoding: "utf8",
  });
  assert.equal(stop2.status, 0, stop2.stderr);

  const sessionCode = readFileSync(SESSION_SCRIPT, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  assert.equal(sessionCode.includes("server.mjs"), false, "desktop-session.sh stop must never target server.mjs");
});

test("server.mjs lite profile, idle desktop sleep, /health staying 200 ready, and single-flight concurrent wake", async (t) => {
  const tmp = makeTempDir(t, "cd-server-sleep-");
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const callLog = join(tmp, "session-calls.log");
  const fakeSession = join(tmp, "fake-session.sh");
  writeFileSync(
    fakeSession,
    `#!/usr/bin/env bash
set -euo pipefail
mode="\${1:-start}"
printf '%s %s %s\\n' "$mode" "\${CLOUDDIVE_PROFILE:-}" "\${CLOUDDIVE_LOW_MEM:-}" >> "${callLog}"
if [ "$mode" = "start" ]; then
  sleep 0.15
fi
exit 0
`,
  );
  chmodSync(fakeSession, 0o755);

  const port = await getFreePort();
  const apiToken = "docker-sleep-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_PROFILE: "lite",
      CLOUDDIVE_DESKTOP_SLEEP_MS: "650",
      CLOUDDIVE_DESKTOP_SLEEP_CHECK_INTERVAL_MS: "100",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_SESSION_SCRIPT: fakeSession,
      CLOUDDIVE_CPUS: "8",
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (d) => (logs += d.toString()));
  child.stderr.on("data", (d) => (logs += d.toString()));
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

  // Wait healthy
  let health = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 200) {
        health = await r.json();
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(health, `Gateway did not become healthy:\n${logs}`);
  assert.equal(health.profile, "lite");
  assert.equal(health.lowMem, true);
  assert.equal(health.region, "auto");
  assert.equal(health.effectiveRegion, "global");
  assert.equal(health.searchEngine, "google");
  assert.equal(health.resolution, "1280x800");
  assert.equal(health.fps, 20);
  assert.equal(health.autoFps, 20);
  assert.equal(health.desktopSleeping, false);
  assert.equal(health.desktopSleepMs, 650);

  // /status also exposes profile, lowMem, desktopSleeping, backend=docker
  const status0 = await fetch(`${base}/status`, { headers: auth }).then((r) => r.json());
  assert.equal(status0.backend, "docker");
  assert.equal(status0.profile, "lite");
  assert.equal(status0.lowMem, true);
  assert.equal(status0.desktopSleeping, false);
  assert.equal(status0.selfShutdown.supported, false);

  // /save on docker backend confirms local volume persistence
  const saveRes = await fetch(`${base}/save`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json());
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.skipped, true);
  assert.equal(saveRes.backend, "docker");
  assert.equal(saveRes.localVolume, true);

  // Unauthenticated /desktop/sleep and /desktop/wake return 401
  assert.equal((await fetch(`${base}/desktop/sleep`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${base}/desktop/wake`, { method: "POST" })).status, 401);

  // Wait for automatic idle desktop sleep (> 650ms)
  let sleptHealth = null;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const h = await fetch(`${base}/health`).then((r) => r.json());
    if (h.desktopSleeping === true) {
      sleptHealth = h;
      break;
    }
  }
  assert.ok(sleptHealth, `Desktop did not auto-sleep within timeout. Logs:\n${logs}`);
  assert.equal(sleptHealth.ok, true);
  assert.equal(sleptHealth.ready, true, "/health must stay ready:true while sleeping so Docker healthcheck never kills container");
  assert.equal(sleptHealth.desktopSleeping, true);

  const linesAfterAutoSleep = readFileSync(callLog, "utf8").trim().split("\n");
  assert.equal(linesAfterAutoSleep.filter((l) => l.startsWith("stop ")).length, 1);
  assert.equal(linesAfterAutoSleep[0], "stop lite 1");

  // Single-flight concurrent wake: 5 parallel requests must trigger ONLY ONE `desktop-session.sh start`
  const wakeResults = await Promise.all([
    fetch(`${base}/desktop/wake`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json()),
    fetch(`${base}/viewer-ticket`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json()),
    fetch(`${base}/desktop/wake`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json()),
    fetch(`${base}/viewer-ticket`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json()),
    fetch(`${base}/viewer/index.html`, { headers: auth }).then((r) => ({ ok: r.status === 200 })),
  ]);
  for (const res of wakeResults) {
    assert.equal(res.ok, true);
  }
  const linesAfterWake = readFileSync(callLog, "utf8").trim().split("\n");
  const startCount = linesAfterWake.filter((l) => l.startsWith("start ")).length;
  assert.equal(startCount, 1, `Single-flight wake must invoke start exactly once, got ${startCount}:\n${linesAfterWake.join("\n")}`);

  const awakeHealth = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(awakeHealth.desktopSleeping, false);

  // Manual POST /desktop/sleep -> idempotent second sleep -> wake
  const manualSleep1 = await fetch(`${base}/desktop/sleep`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json());
  assert.equal(manualSleep1.ok, true);
  assert.equal(manualSleep1.desktopSleeping, true);
  assert.equal(manualSleep1.alreadySleeping, false);

  const manualSleep2 = await fetch(`${base}/desktop/sleep`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json());
  assert.equal(manualSleep2.ok, true);
  assert.equal(manualSleep2.desktopSleeping, true);
  assert.equal(manualSleep2.alreadySleeping, true);

  const manualWake = await fetch(`${base}/desktop/wake`, { method: "POST", headers: auth, body: "{}" }).then((r) => r.json());
  assert.equal(manualWake.ok, true);
  assert.equal(manualWake.desktopSleeping, false);
  assert.equal(manualWake.woke, true);

  // Active SSE viewer connection prevents idle desktop sleep
  const sseAc = new AbortController();
  const sseResp = await fetch(`${base}/viewer/events`, { headers: auth, signal: sseAc.signal });
  assert.equal(sseResp.status, 200);
  await new Promise((r) => setTimeout(r, 950));
  const healthWithViewer = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(healthWithViewer.desktopSleeping, false, "Desktop must NOT auto-sleep while a viewer SSE client is connected");
  sseAc.abort();
});

test("docker/deploy.sh auto-detects low-spec vs standard hardware, validates URLs, and runs lifecycle without leaking raw token", async (t) => {
  const tmp = makeTempDir(t, "cd-deploy-sh-");

  // 1. Low-CPU (<=4C) auto-selects lite (2g / 512m)
  const envLowCpu = join(tmp, "low-cpu.env");
  const r1 = spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--env-file", envLowCpu], {
    env: { ...process.env, CLOUDDIVE_DEPLOY_DETECT_CPUS: "4", CLOUDDIVE_DEPLOY_DETECT_MEM_MB: "8192" },
    encoding: "utf8",
  });
  assert.equal(r1.status, 0, r1.stderr);
  const c1 = readFileSync(envLowCpu, "utf8");
  assert.equal(statSync(envLowCpu).mode & 0o777, 0o600);
  assert.match(c1, /^CLOUDDIVE_PROFILE=lite$/m);
  assert.match(c1, /^CLOUDDIVE_MEM_LIMIT=2g$/m);
  assert.match(c1, /^CLOUDDIVE_SHM_SIZE=512m$/m);
  const tok1 = c1.match(/^CLOUDDIVE_API_TOKEN=([0-9a-f]+)$/m)?.[1];
  assert.ok(tok1 && tok1.length === 48, `Expected 48-char hex token, got: ${tok1}`);
  assert.equal(r1.stdout.includes(tok1), false, "deploy.sh up must never print full plaintext token");

  // 2. Low-RAM (<6GiB) even with 8C auto-selects lite
  const envLowRam = join(tmp, "low-ram.env");
  const r2 = spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--env-file", envLowRam], {
    env: { ...process.env, CLOUDDIVE_DEPLOY_DETECT_CPUS: "8", CLOUDDIVE_DEPLOY_DETECT_MEM_MB: "4096" },
    encoding: "utf8",
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(readFileSync(envLowRam, "utf8"), /^CLOUDDIVE_PROFILE=lite$/m);

  // 3. High-spec (>4C & >=6GiB) auto-selects standard (4g / 1gb)
  const envStd = join(tmp, "std.env");
  const r3 = spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--env-file", envStd], {
    env: { ...process.env, CLOUDDIVE_DEPLOY_DETECT_CPUS: "8", CLOUDDIVE_DEPLOY_DETECT_MEM_MB: "16384" },
    encoding: "utf8",
  });
  assert.equal(r3.status, 0, r3.stderr);
  const c3 = readFileSync(envStd, "utf8");
  assert.match(c3, /^CLOUDDIVE_PROFILE=standard$/m);
  assert.match(c3, /^CLOUDDIVE_MEM_LIMIT=4g$/m);
  assert.match(c3, /^CLOUDDIVE_SHM_SIZE=1gb$/m);

  // 4. Mirror/tag/port/url flags
  const envCustom = join(tmp, "custom.env");
  const r4 = spawnSync(
    "bash",
    [
      DEPLOY_SCRIPT,
      "up",
      "--init-only",
      "--mirror", "cnb",
      "--tag", "v1.0.0",
      "--profile", "lite",
      "--region", "cn",
      "--port", "19966",
      "--url", "https://desk.example.com/",
      "--env-file", envCustom,
    ],
    {
      env: { ...process.env, CLOUDDIVE_DEPLOY_DETECT_CPUS: "16", CLOUDDIVE_DEPLOY_DETECT_MEM_MB: "32768" },
      encoding: "utf8",
    },
  );
  assert.equal(r4.status, 0, r4.stderr);
  const c4 = readFileSync(envCustom, "utf8");
  assert.match(c4, /^CLOUDDIVE_IMAGE=docker\.cnb\.cool\/yuwen-gueen\/clouddive:v1\.0\.0$/m);
  assert.match(c4, /^CLOUDDIVE_PROFILE=lite$/m);
  assert.match(c4, /^CLOUDDIVE_REGION=cn$/m);
  assert.match(c4, /^CLOUDDIVE_PORT=19966$/m);
  assert.match(c4, /^CLOUDDIVE_PUBLIC_URL=https:\/\/desk\.example\.com$/m);

  // Default deploy.sh init sets CLOUDDIVE_REGION=global, updating with --region global flips existing file, invalid --region fails
  assert.match(c1, /^CLOUDDIVE_REGION=global$/m);
  const r4Flip = spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--region", "global", "--env-file", envCustom], {
    encoding: "utf8",
  });
  assert.equal(r4Flip.status, 0, r4Flip.stderr);
  assert.match(readFileSync(envCustom, "utf8"), /^CLOUDDIVE_REGION=global$/m);
  const badRegion = spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--region", "mars", "--env-file", join(tmp, "bad-reg.env")], {
    encoding: "utf8",
  });
  assert.notEqual(badRegion.status, 0);
  assert.match(badRegion.stderr, /invalid --region/);

  // deploy.sh --tz, --lang, --search write & update cleanly and reject invalid values
  const envJp = join(tmp, "jp.env");
  const rJp = spawnSync(
    "bash",
    [
      DEPLOY_SCRIPT,
      "up",
      "--init-only",
      "--tz", "Asia/Tokyo",
      "--lang", "ja",
      "--search", "Google",
      "--env-file", envJp,
    ],
    { encoding: "utf8" },
  );
  assert.equal(rJp.status, 0, rJp.stderr);
  const cJp = readFileSync(envJp, "utf8");
  assert.match(cJp, /^CLOUDDIVE_TZ=Asia\/Tokyo$/m);
  assert.match(cJp, /^CLOUDDIVE_LANG=ja$/m);
  assert.match(cJp, /^CLOUDDIVE_SEARCH_ENGINE=google$/m);
  assert.match(cJp, /^CLOUDDIVE_VIEWER_LANG=auto$/m);

  const rJpUpd = spawnSync(
    "bash",
    [DEPLOY_SCRIPT, "up", "--init-only", "--lang", "ko", "--tz", "Asia/Seoul", "--search", "bing", "--env-file", envJp],
    { encoding: "utf8" },
  );
  assert.equal(rJpUpd.status, 0, rJpUpd.stderr);
  const cJpUpd = readFileSync(envJp, "utf8");
  assert.match(cJpUpd, /^CLOUDDIVE_LANG=ko$/m);
  assert.match(cJpUpd, /^CLOUDDIVE_TZ=Asia\/Seoul$/m);
  assert.match(cJpUpd, /^CLOUDDIVE_SEARCH_ENGINE=bing$/m);

  assert.notEqual(
    spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--search", "yahoo", "--env-file", join(tmp, "bad-s.env")], { encoding: "utf8" }).status,
    0,
  );
  assert.notEqual(
    spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--tz", "../etc/passwd", "--env-file", join(tmp, "bad-tz.env")], { encoding: "utf8" }).status,
    0,
  );
  assert.notEqual(
    spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--lang", "ja;id", "--env-file", join(tmp, "bad-l.env")], { encoding: "utf8" }).status,
    0,
  );

  // 5. Rejects remote plaintext http:// in --url
  const badUrl = spawnSync("bash", [DEPLOY_SCRIPT, "up", "--init-only", "--url", "http://vps.example.com:18866", "--env-file", join(tmp, "bad.env")], {
    encoding: "utf8",
  });
  assert.notEqual(badUrl.status, 0);
  assert.match(badUrl.stderr, /https:\/\//);

  // 6. Full up/status/viewer/connect/down against mock compose + local mock gateway
  const mockPort = await getFreePort();
  const mockEnv = join(tmp, "live.env");
  const composeLog = join(tmp, "compose.log");
  const fakeCompose = join(tmp, "fake-compose.sh");
  writeFileSync(fakeCompose, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${composeLog}"\n`);
  chmodSync(fakeCompose, 0o755);

  const mockToken = "abcdef0123456789abcdef0123456789abcdef0123456789";
  writeFileSync(
    mockEnv,
    `CLOUDDIVE_API_TOKEN=${mockToken}\nCLOUDDIVE_IMAGE=ghcr.io/yuwengueen/clouddive:latest\nCLOUDDIVE_PROFILE=lite\nCLOUDDIVE_PORT=${mockPort}\n`,
    { mode: 0o600 },
  );

  const mockSrv = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, version: "1.0.0", profile: "lite", lowMem: true, desktopSleeping: false, resolution: "1280x800", chrome: true, viewer: true, runtime: true }));
      return;
    }
    if (req.url === "/viewer-ticket" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${mockToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, viewerPath: "/viewer/index.html?ticket=v1.mock" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(mockPort, "127.0.0.1", r));
  t.after(() => mockSrv.close());

  const runEnv = { ...process.env, CLOUDDIVE_DOCKER_COMPOSE_BIN: fakeCompose, CLOUDDIVE_DEPLOY_WAIT_SECONDS: "10" };
  const upOut = await execFileAsync("bash", [DEPLOY_SCRIPT, "up", "--env-file", mockEnv], { env: runEnv, encoding: "utf8" });
  assert.match(upOut.stdout, /profile=lite/);
  assert.match(upOut.stdout, /\/viewer\/index\.html\?ticket=v1\.mock/);
  assert.equal(upOut.stdout.includes(mockToken), false, "up must never print raw token");

  const stOut = await execFileAsync("bash", [DEPLOY_SCRIPT, "status", "--env-file", mockEnv], { env: runEnv, encoding: "utf8" });
  assert.match(stOut.stdout, /desktop=awake/);

  const vwOut = await execFileAsync("bash", [DEPLOY_SCRIPT, "viewer", "--env-file", mockEnv], { env: runEnv, encoding: "utf8" });
  assert.equal(vwOut.stdout.trim(), `http://127.0.0.1:${mockPort}/viewer/index.html?ticket=v1.mock`);

  const connOut = await execFileAsync("bash", [DEPLOY_SCRIPT, "connect", "--env-file", mockEnv], { env: runEnv, encoding: "utf8" });
  assert.match(connOut.stdout, /clouddive init --backend docker/);
  assert.equal(connOut.stdout.includes(mockToken), false, "connect must never echo plaintext token");

  const downOut = await execFileAsync("bash", [DEPLOY_SCRIPT, "down", "--env-file", mockEnv], { env: runEnv, encoding: "utf8" });
  assert.match(downOut.stdout, /Stopped CloudDive container/);
  const composeCalls = readFileSync(composeLog, "utf8");
  assert.ok(composeCalls.includes("up -d"));
  assert.ok(composeCalls.includes("down"));
});

test("VERSION sync script, deployment examples, and dual-platform Tag release CI invariants", () => {
  const version = readFileSync(join(ROOT, "VERSION"), "utf8").trim();
  assert.equal(version, "1.0.0");

  const check = spawnSync(process.execPath, [join(ROOT, "scripts", "sync-version.mjs"), "--check"], {
    encoding: "utf8",
  });
  assert.equal(check.status, 0, check.stderr);

  // Verify plugin versions were NOT touched (Cindy/Orca/Codex stay < 1.0.0 at 0.6.1)
  const cindyGhost = JSON.parse(readFileSync(join(ROOT, "plugins", "cindy-clouddive", "ghost.json"), "utf8"));
  const orcaManifest = JSON.parse(readFileSync(join(ROOT, "plugins", "orca-clouddive", "orca-plugin.json"), "utf8"));
  assert.equal(cindyGhost.version, "0.6.1");
  assert.equal(orcaManifest.version, "0.6.1");

  // Verify docker/.env.example and docker/Caddyfile.example exist with core directives
  const envExample = readFileSync(join(ROOT, "docker", ".env.example"), "utf8");
  assert.ok(envExample.includes("CLOUDDIVE_API_TOKEN="));
  assert.ok(envExample.includes("CLOUDDIVE_PROFILE=standard"));
  assert.ok(envExample.includes("CLOUDDIVE_REGION=global"));
  assert.ok(envExample.includes("CLOUDDIVE_DESKTOP_SLEEP_MS=30m"));

  const caddyExample = readFileSync(join(ROOT, "docker", "Caddyfile.example"), "utf8");
  assert.ok(caddyExample.includes("reverse_proxy 127.0.0.1:18866"));
  assert.ok(caddyExample.includes("flush_interval -1"));

  // Verify boot.sh handles CLOUDDIVE_BACKEND=docker cleanly
  const bootSrc = readFileSync(join(RUNTIME_DIR, "boot.sh"), "utf8");
  assert.ok(bootSrc.includes('if [ "$BACKEND" = "docker" ]'));

  // Verify GitHub Actions workflow supports v* tags, VERSION check, minor tag, and GitHub Release
  const ghYml = readFileSync(join(ROOT, ".github", "workflows", "build-image.yml"), "utf8");
  assert.ok(ghYml.includes('"v*"') || ghYml.includes("'v*'"));
  assert.ok(ghYml.includes("contents: write"));
  assert.ok(ghYml.includes("packages: write"));
  assert.ok(ghYml.includes("node scripts/sync-version.mjs --check"));
  assert.ok(ghYml.includes("CLOUDDIVE_VERSION="));
  assert.ok(ghYml.includes("gh release create"));
  assert.equal(ghYml.toLowerCase().includes("yuwengueen"), false, "GHCR workflow must not hardcode owner");

  // Verify .cnb.yml supports v* tag_push + VERSION injection + entrypoint/viewer checks
  const cnbYml = readFileSync(join(ROOT, ".cnb.yml"), "utf8");
  assert.ok(cnbYml.includes('"v*":'));
  assert.ok(cnbYml.includes("tag_push:"));
  assert.ok(cnbYml.includes("CLOUDDIVE_VERSION="));
  assert.ok(cnbYml.includes("CNB_EVENT"));
  assert.ok(cnbYml.includes("test -x /usr/local/bin/clouddive-entrypoint"));
  assert.ok(cnbYml.includes("test -x /usr/local/bin/clouddive-viewer"));
  assert.ok(cnbYml.includes("for loc in en_US zh_CN zh_TW ja_JP ko_KR fr_FR de_DE es_ES"));
  assert.ok(ghYml.includes("test -x /usr/local/bin/clouddive-entrypoint"));
  assert.ok(ghYml.includes("test -x /usr/local/bin/clouddive-viewer"));
  assert.ok(ghYml.includes("for loc in en_US zh_CN zh_TW ja_JP ko_KR fr_FR de_DE es_ES"));

  // Verify Dockerfile uses CMD (never ENTRYPOINT), HEALTHCHECK, 0700 /var/lib/clouddive, and symlinks
  const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  assert.match(dockerfile, /^CMD \["\/usr\/local\/bin\/clouddive-entrypoint"\]$/m);
  assert.doesNotMatch(dockerfile, /^ENTRYPOINT\b/m, "Dockerfile must use CMD, not ENTRYPOINT");
  assert.match(dockerfile, /^HEALTHCHECK\b/m);
  assert.ok(dockerfile.includes("/var/lib/clouddive"));
  assert.ok(dockerfile.includes("/usr/local/bin/clouddive-entrypoint"));
  assert.ok(dockerfile.includes("/usr/local/bin/clouddive-viewer"));

  // Verify docker-compose.yml has zero inline command override and allows empty CLOUDDIVE_API_TOKEN
  const composeYml = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");
  assert.doesNotMatch(composeYml, /^\s*command:/m, "docker-compose.yml should use image default CMD");
  assert.ok(composeYml.includes('CLOUDDIVE_API_TOKEN: "${CLOUDDIVE_API_TOKEN:-}"'));
  assert.ok(composeYml.includes('CLOUDDIVE_REGION: "${CLOUDDIVE_REGION:-global}"'));
  assert.ok(composeYml.includes('CLOUDDIVE_VIEWER_LANG: "${CLOUDDIVE_VIEWER_LANG:-auto}"'));
  assert.ok(composeYml.includes('CLOUDDIVE_SEARCH_ENGINE: "${CLOUDDIVE_SEARCH_ENGINE:-auto}"'));
});

test("docker-entrypoint.sh & docker-viewer.sh: auto profile, root-only token persistence, zero leak, Viewer link & SIGTERM", async (t) => {
  const tmp = makeTempDir(t, "cd-entrypoint-");
  const wsDir = join(tmp, "workspace");
  const tokenDir = join(tmp, "var-lib-clouddive");
  const stateDir = join(tmp, "state");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  // 1. Refuses token dir inside /workspace
  const badTokenDir = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_TOKEN_DIR: join(wsDir, ".secrets"),
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  }).then(
    () => ({ ok: true }),
    (err) => ({ ok: false, stderr: String(err.stderr || "") }),
  );
  assert.equal(badTokenDir.ok, false);
  assert.match(badTokenDir.stderr, /must not be inside/);

  // 2. Rejects short explicit CLOUDDIVE_API_TOKEN (<16 chars)
  const shortTok = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_API_TOKEN: "too-short",
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  }).then(
    () => ({ ok: true }),
    (err) => ({ ok: false, stderr: String(err.stderr || "") }),
  );
  assert.equal(shortTok.ok, false);
  assert.match(shortTok.stderr, /at least 16/);

  // 3. Full run against mock boot + mock HTTP /viewer-ticket server
  const port = await getFreePort();
  let lastAuthHeader = "";
  const mockSrv = createServer((req, res) => {
    if (req.url === "/viewer-ticket" && req.method === "POST") {
      lastAuthHeader = String(req.headers.authorization || "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, viewerPath: "/viewer/index.html?ticket=v1.ep.mock" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(port, "127.0.0.1", r));
  t.after(() => mockSrv.close());

  const bootCapture = join(tmp, "boot-env.txt");
  const fakeBoot = join(tmp, "fake-boot.sh");
  writeFileSync(
    fakeBoot,
    `#!/usr/bin/env bash
set -euo pipefail
printf 'BACKEND=%s\\nEPHEMERAL=%s\\nSLEEP=%s\\nPROFILE=%s\\nTOKEN_LEN=%s\\n' \\
  "$CLOUDDIVE_BACKEND" "$CLOUDDIVE_EPHEMERAL" "$CLOUDDIVE_DESKTOP_SLEEP_MS" "$CLOUDDIVE_PROFILE" "\${#CLOUDDIVE_API_TOKEN}" > "${bootCapture}"
`,
  );
  chmodSync(fakeBoot, 0o755);

  // First boot with cgroup v2 indicating 2 CPUs / 2 GiB RAM -> auto lite + auto-generated 48-char token
  const cgCpu = join(tmp, "cpu.max");
  const cgMem = join(tmp, "memory.max");
  writeFileSync(cgCpu, "200000 100000\n");
  writeFileSync(cgMem, `${2 * 1024 * 1024 * 1024}\n`);

  const run1 = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_BOOT_BIN: fakeBoot,
      CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
      CLOUDDIVE_CGROUP_V2_CPU_MAX: cgCpu,
      CLOUDDIVE_CGROUP_V2_MEM_MAX: cgMem,
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  });

  assert.equal(statSync(tokenDir).mode & 0o777, 0o700, "token dir must be 0700");
  const persistFile = join(tokenDir, "api-token");
  const activeFile = join(tokenDir, "active-token");
  assert.equal(statSync(persistFile).mode & 0o777, 0o600, "api-token must be 0600");
  assert.equal(statSync(activeFile).mode & 0o777, 0o600, "active-token must be 0600");
  const generatedToken = readFileSync(persistFile, "utf8").trim();
  assert.match(generatedToken, /^[0-9a-f]{48}$/);
  assert.equal(readFileSync(activeFile, "utf8").trim(), generatedToken);
  assert.equal(lastAuthHeader, `Bearer ${generatedToken}`);
  assert.equal(run1.stdout.includes(generatedToken), false, "entrypoint logs must never print raw token");
  assert.equal(run1.stderr.includes(generatedToken), false);
  assert.match(run1.stdout, /profile=lite/);
  assert.match(run1.stdout, /token=generated/);
  assert.ok(run1.stdout.includes(`http://127.0.0.1:${port}/viewer/index.html?ticket=v1.ep.mock`));
  assert.ok(run1.stdout.includes("docker exec clouddive clouddive-viewer"));

  const bootEnv1 = readFileSync(bootCapture, "utf8");
  assert.match(bootEnv1, /^BACKEND=docker$/m);
  assert.match(bootEnv1, /^EPHEMERAL=1$/m);
  assert.match(bootEnv1, /^SLEEP=30m$/m);
  assert.match(bootEnv1, /^PROFILE=lite$/m);
  assert.match(bootEnv1, /^TOKEN_LEN=48$/m);

  // Second boot without token reuses persisted token & auto-selects standard on 8C/16GiB
  const run2 = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_BOOT_BIN: fakeBoot,
      CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
      CLOUDDIVE_ENTRYPOINT_DETECT_CPUS: "8",
      CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB: "16384",
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  });
  assert.equal(readFileSync(persistFile, "utf8").trim(), generatedToken, "persisted token must survive restarts");
  assert.match(run2.stdout, /profile=standard/);
  assert.match(run2.stdout, /token=persisted/);
  assert.equal(run2.stdout.includes(generatedToken), false);

  // docker-viewer.sh standalone call with --url override
  const vOut = await execFileAsync("bash", [VIEWER_SCRIPT, "--url", "https://desk.example.com/"], {
    env: { PATH: process.env.PATH, CLOUDDIVE_PORT: String(port), CLOUDDIVE_TOKEN_DIR: tokenDir },
    encoding: "utf8",
  });
  assert.equal(vOut.stdout.trim(), "https://desk.example.com/viewer/index.html?ticket=v1.ep.mock");
  assert.equal(lastAuthHeader, `Bearer ${generatedToken}`);

  // 4. Foreground mode gracefully forwards SIGTERM to server.pid
  const fgState = join(tmp, "fg-state");
  mkdirSync(fgState, { recursive: true });
  const sigFlag = join(tmp, "server-got-term");
  const fgBoot = join(tmp, "fg-boot.sh");
  writeFileSync(
    fgBoot,
    `#!/usr/bin/env bash
set -euo pipefail
mkdir -p "${fgState}"
bash -c 'trap "touch \\"${sigFlag}\\"; exit 0" TERM INT; while true; do sleep 0.2; done' </dev/null >>"${fgState}/server.log" 2>&1 &
echo $! > "${fgState}/server.pid"
`,
  );
  chmodSync(fgBoot, 0o755);

  const fgChild = spawn("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_STATE_DIR: fgState,
      CLOUDDIVE_BOOT_BIN: fgBoot,
      CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
      CLOUDDIVE_ENTRYPOINT_DETECT_CPUS: "8",
      CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB: "16384",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { fgChild.kill("SIGKILL"); } catch {}
  });
  let fgOut = "";
  fgChild.stdout.on("data", (d) => (fgOut += d.toString()));
  for (let i = 0; i < 40; i++) {
    if (fgOut.includes("CloudDive ready")) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.match(fgOut, /CloudDive ready/);
  fgChild.kill("SIGTERM");
  const exitCode = await new Promise((resolve) => fgChild.once("exit", (c) => resolve(c)));
  assert.equal(exitCode, 0);
  assert.equal(existsSync(sigFlag), true, "entrypoint must forward SIGTERM cleanly to server.pid");
});

test("low-bandwidth VPS streaming: lite H.264 curve, CLOUDDIVE_MAX_BITRATE_KBPS cap, compact JPEG still, MJPEG 10fps & 192 KiB backpressure", async (t) => {
  // 1. CLOUDDIVE_MAX_BITRATE_KBPS validation
  assert.deepEqual(parseMaxBitrateKbps(undefined), { maxBitrateKbps: 0, valid: true, warning: null });
  assert.deepEqual(parseMaxBitrateKbps("0"), { maxBitrateKbps: 0, valid: true, warning: null });
  assert.deepEqual(parseMaxBitrateKbps("auto"), { maxBitrateKbps: 0, valid: true, warning: null });
  assert.deepEqual(parseMaxBitrateKbps("2400"), { maxBitrateKbps: 2400, valid: true, warning: null });
  assert.deepEqual(parseMaxBitrateKbps(400), { maxBitrateKbps: 400, valid: true, warning: null });
  assert.deepEqual(parseMaxBitrateKbps(50000), { maxBitrateKbps: 50000, valid: true, warning: null });
  for (const bad of ["399", "50001", "-100", "2400k", "12.5", "fast"]) {
    const res = parseMaxBitrateKbps(bad);
    assert.equal(res.valid, false, `Expected invalid bitrate for ${bad}`);
    assert.equal(res.maxBitrateKbps, 0);
    assert.match(res.warning, /CLOUDDIVE_MAX_BITRATE_KBPS/);
  }

  // 2. lite H.264 low-bandwidth curve (sd / hd / ultra, ultrafast, ITU-T H.264 Level compliant)
  assert.equal(LITE_QUALITY_PROFILES.sd.mjpegQv, "10");
  assert.equal(LITE_QUALITY_PROFILES.hd.mjpegQv, "7");
  assert.equal(LITE_QUALITY_PROFILES.ultra.mjpegQv, "4");

  const liteSd = resolveH264EncodingSpec("sd", 1280, 800, 20, { lowMem: true, cpuCount: 2 });
  assert.equal(liteSd.bitrate, "900k");
  assert.equal(liteSd.maxrate, "1200k");
  assert.equal(liteSd.bufsize, "600k");
  assert.equal(liteSd.preset, "ultrafast");
  assert.equal(liteSd.level, "3.1");

  const liteHd = resolveH264EncodingSpec("hd", 1280, 800, 20, { profile: "lite", cpuCount: 2 });
  assert.equal(liteHd.bitrate, "1800k");
  assert.equal(liteHd.maxrate, "2400k");
  assert.equal(liteHd.bufsize, "1200k");
  assert.equal(liteHd.preset, "ultrafast");
  assert.equal(liteHd.level, "4.0");

  const liteUltra = resolveH264EncodingSpec("ultra", 1920, 1080, 20, { profile: "lite", cpuCount: 2 });
  assert.equal(liteUltra.bitrate, "3000k");
  assert.equal(liteUltra.maxrate, "4000k");
  assert.equal(liteUltra.bufsize, "2000k");
  assert.equal(liteUltra.preset, "ultrafast");
  assert.equal(liteUltra.level, "4.0");

  // 3. CLOUDDIVE_MAX_BITRATE_KBPS caps both standard and lite cleanly (~75% bitrate, ~50% bufsize) & keeps Level compliant
  const stdCapped = resolveH264EncodingSpec("hd", 1920, 1080, 20, { cpuCount: 4, maxBitrateKbps: 2000 });
  assert.equal(stdCapped.maxrate, "2000k");
  assert.equal(stdCapped.bitrate, "1500k");
  assert.equal(stdCapped.bufsize, "1000k");
  assert.equal(stdCapped.level, "4.0");

  const liteCapped = resolveH264EncodingSpec("hd", 1920, 1200, 20, { lowMem: true, cpuCount: 2, maxBitrateKbps: 1600 });
  assert.equal(liteCapped.maxrate, "1600k");
  assert.equal(liteCapped.bitrate, "1200k");
  assert.equal(liteCapped.bufsize, "800k");
  assert.equal(liteCapped.level, "5.0"); // 1920x1200 still requires ITU-T H.264 Level 5.0

  // SD under lite (1200k maxrate) is never inflated by a higher cap (2000k)
  const liteSdWithHigherCap = resolveH264EncodingSpec("sd", 1280, 800, 20, { lowMem: true, maxBitrateKbps: 2000 });
  assert.equal(liteSdWithHigherCap.maxrate, "1200k");
  assert.equal(liteSdWithHigherCap.bitrate, "900k");
  assert.equal(liteSdWithHigherCap.bufsize, "600k");

  // buildH264Args passes capped values through to ffmpeg CLI
  const cappedArgs = buildH264Args(":99", 1280, 800, "hd", 20, { lowMem: true, maxBitrateKbps: 1600 });
  assert.equal(cappedArgs[cappedArgs.indexOf("-b:v") + 1], "1200k");
  assert.equal(cappedArgs[cappedArgs.indexOf("-maxrate") + 1], "1600k");
  assert.equal(cappedArgs[cappedArgs.indexOf("-bufsize") + 1], "800k");

  // 4. Crisp still skips lossless PNG in lite or maxBitrateKbps <= 4000, using 4:4:4 JPEG -q:v 3
  assert.equal(shouldSkipStillPng({ lowMem: false, maxBitrateKbps: 0 }), false);
  assert.equal(shouldSkipStillPng({ lowMem: false, maxBitrateKbps: 4001 }), false);
  assert.equal(shouldSkipStillPng({ lowMem: false, maxBitrateKbps: 4000 }), true);
  assert.equal(shouldSkipStillPng({ lowMem: true, maxBitrateKbps: 0 }), true);

  const stdStillArgs = buildStillArgs(":99", 1280, 800, "jpeg");
  assert.equal(stdStillArgs[stdStillArgs.indexOf("-q:v") + 1], "1");
  const liteStillArgs = buildStillArgs(":99", 1280, 800, "jpeg", { lowMem: true });
  assert.equal(liteStillArgs[liteStillArgs.indexOf("-pix_fmt") + 1], "yuvj444p");
  assert.equal(liteStillArgs[liteStillArgs.indexOf("-q:v") + 1], "3");

  // 5. MJPEG lite defaults to 10fps & qv 10/7/4 while standard stays 12fps & 5/2/1
  assert.equal(MJPEG_DEFAULT_FPS, 12);
  assert.equal(MJPEG_LITE_FPS, 10);
  const stdJpgHd = buildJpegArgs(":99", 1280, 800, "hd");
  assert.equal(stdJpgHd[stdJpgHd.indexOf("-framerate") + 1], "12");
  assert.equal(stdJpgHd[stdJpgHd.indexOf("-q:v") + 1], "2");
  for (const [q, qv] of [["sd", "10"], ["hd", "7"], ["ultra", "4"]]) {
    const args = buildJpegArgs(":99", 1280, 800, q, { lowMem: true });
    assert.equal(args[args.indexOf("-framerate") + 1], "10");
    assert.equal(args[args.indexOf("-q:v") + 1], qv);
  }

  // 6. Socket backpressure limit: 192 KiB (196608) for lite & MJPEG, 2 MiB for standard H.264
  assert.equal(LITE_SOCKET_BACKLOG, 196608);
  assert.equal(MAX_SOCKET_BACKLOG, 2 * 1024 * 1024);
  assert.equal(resolveSocketBacklogLimit({ codec: "h264", lowMem: false, maxBitrateKbps: 0 }), MAX_SOCKET_BACKLOG);
  assert.equal(resolveSocketBacklogLimit({ codec: "h264", lowMem: true }), LITE_SOCKET_BACKLOG);
  assert.equal(resolveSocketBacklogLimit({ codec: "h264", lowMem: false, maxBitrateKbps: 2400 }), LITE_SOCKET_BACKLOG);
  assert.equal(resolveSocketBacklogLimit({ codec: "jpeg", lowMem: false, maxBitrateKbps: 0 }), LITE_SOCKET_BACKLOG);

  // 7. Live StreamHub verifies still format=jpeg (q=3, never PNG), MJPEG 10fps hello, and 192 KiB MJPEG frame drop
  const stillRequests = [];
  let emitJpeg = null;
  const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(160, 0xaa), Buffer.from([0xff, 0xd9])]);
  const hub = createStreamHub({
    width: 1280,
    height: 800,
    cpuCount: 2,
    lowMem: true,
    profile: "lite",
    maxBitrateKbps: 2400,
    capabilitiesOverride: { hasFfmpeg: true, hasH264: true, hasPng: true },
    customProducerFactory: {
      startJpeg({ onFrame }) {
        emitJpeg = onFrame;
        return { kill() {} };
      },
      captureStill(opts) {
        stillRequests.push(opts);
        return fakeJpg;
      },
    },
  });
  t.after(() => hub.shutdown());

  // Fake socket with controllable writableLength to verify 192 KiB MJPEG backpressure drop
  const writes = [];
  let mockWritableLength = 0;
  const fakeSock = {
    destroyed: false,
    get writableLength() {
      return mockWritableLength;
    },
    setNoDelay() {},
    write(chunk) {
      writes.push(Buffer.from(chunk));
      return true;
    },
    end() { this.destroyed = true; },
    destroy() { this.destroyed = true; },
    on() {},
  };
  await hub.handleUpgrade(
    { url: "/viewer/stream?codec=jpeg&quality=hd", headers: { "sec-websocket-key": Buffer.from("lite-mjpeg-key12").toString("base64") } },
    fakeSock,
    Buffer.alloc(0),
  );
  // Decode hello frame
  const wsPayload = Buffer.concat(writes.slice(1)); // skip HTTP 101 header
  const { frames: initFrames } = decodeWsFrames(wsPayload);
  const hello = JSON.parse(initFrames.find((f) => f.opcode === 0x01).payload.toString("utf8"));
  assert.equal(hello.fps, 10);
  assert.equal(hello.stillFormat, "jpeg", "lite mode must report stillFormat=jpeg (skipping PNG)");

  // Emit MJPEG frame under backlog (0 bytes) -> delivered; emit over 192 KiB -> dropped!
  const beforeNormal = writes.length;
  emitJpeg(fakeJpg);
  assert.ok(writes.length > beforeNormal, "MJPEG frame below 192 KiB backlog must be sent");

  const beforeCongested = writes.length;
  mockWritableLength = LITE_SOCKET_BACKLOG + 1;
  emitJpeg(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(161, 0xbb), Buffer.from([0xff, 0xd9])]));
  assert.equal(writes.length, beforeCongested, "MJPEG frame above 192 KiB backlog must be dropped immediately");
  mockWritableLength = 0;

  // Wait for 350ms settle -> verify captureStill requested format="jpeg" with quality=3 (never png)
  await new Promise((r) => setTimeout(r, 450));
  assert.ok(stillRequests.length >= 1);
  assert.equal(stillRequests[0].format, "jpeg");
  assert.equal(stillRequests[0].pixFmt, "yuvj444p");
  assert.equal(stillRequests[0].quality, 3);
});

test("public security: CLOUDDIVE_TRUST_PROXY anti-spoofing, login bucket cap, Docker SameSite=Lax & cross-site Origin 403", async (t) => {
  // 1. Unit tests for parseTrustProxySetting, IP classifiers, right-side XFF extraction, and parseEmbedAllowedOrigins
  assert.equal(parseTrustProxySetting(undefined).enabled, false);
  assert.equal(parseTrustProxySetting("0").enabled, false);
  assert.equal(parseTrustProxySetting("false").enabled, false);
  assert.deepEqual(parseTrustProxySetting("loopback"), { enabled: true, mode: "loopback", hops: 1, trustPrivate: false, valid: true, warning: null });
  assert.deepEqual(parseTrustProxySetting("private"), { enabled: true, mode: "private", hops: 1, trustPrivate: true, valid: true, warning: null });
  assert.deepEqual(parseTrustProxySetting("2"), { enabled: true, mode: "hops:2", hops: 2, trustPrivate: true, valid: true, warning: null });
  assert.equal(parseTrustProxySetting("6").valid, false);
  assert.equal(parseTrustProxySetting("*").valid, false);

  assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackIp("::1"), true);
  assert.equal(isLoopbackIp("10.0.0.5"), false);
  assert.equal(isPrivateOrLoopbackIp("::ffff:172.18.0.2"), true);
  assert.equal(isPrivateOrLoopbackIp("192.168.1.10"), true);
  assert.equal(isPrivateOrLoopbackIp("203.0.113.5"), false);

  // Disabled trustProxy: always uses socket peer, ignores XFF/X-Real-IP
  const spoofReq = {
    socket: { remoteAddress: "::ffff:198.51.100.9" },
    headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.50", "x-real-ip": "9.9.9.9" },
  };
  assert.equal(extractClientIp(spoofReq, parseTrustProxySetting("0")), "198.51.100.9");
  // Enabled trustProxy but non-private TCP peer: still ignores XFF/X-Real-IP!
  assert.equal(extractClientIp(spoofReq, parseTrustProxySetting("1")), "198.51.100.9");
  // Enabled trustProxy (1 hop) from private/loopback proxy: takes RIGHTMOST entry (ignores spoofed leftmost!)
  const proxied1 = {
    socket: { remoteAddress: "::ffff:172.17.0.1" },
    headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.50" },
  };
  assert.equal(extractClientIp(proxied1, parseTrustProxySetting("1")), "203.0.113.50");
  // Loopback-only mode rejects Docker bridge RFC1918 peer
  assert.equal(extractClientIp(proxied1, parseTrustProxySetting("loopback")), "172.17.0.1");
  // 2 hops extracts 2nd from right (real client behind CDN + Nginx)
  const proxied2 = {
    socket: { remoteAddress: "127.0.0.1" },
    headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.50, 198.51.100.7" },
  };
  assert.equal(extractClientIp(proxied2, parseTrustProxySetting("2")), "203.0.113.50");
  // Fallback to X-Real-IP when XFF absent
  const xriReq = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-real-ip": "203.0.113.77" } };
  assert.equal(extractClientIp(xriReq, parseTrustProxySetting("1")), "203.0.113.77");

  // Embed origins parser accepts only clean https:// origins
  const eo = parseEmbedAllowedOrigins("https://App.Example.com/, http://insecure.com, https://ok.test:8443, https://bad.com/path");
  assert.deepEqual(eo.origins, ["https://app.example.com", "https://ok.test:8443"]);
  assert.equal(eo.valid, false);
  assert.ok(eo.warning);

  // 2. Live Docker server E2E with default CLOUDDIVE_TRUST_PROXY=0 (spoofed XFF MUST NOT bypass rate limit)
  const tmp = makeTempDir(t, "cd-sec-");
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const port = await getFreePort();
  const apiToken = "docker-sec-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_PROFILE: "lite",
      CLOUDDIVE_MAX_BITRATE_KBPS: "2000",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_LOGIN_MAX_ATTEMPTS: "2",
      CLOUDDIVE_LOGIN_WINDOW_MS: "60000",
      CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${base}/health`)).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }

  // /health & /status expose maxBitrateKbps=2000 and trustProxy=false
  const health = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(health.maxBitrateKbps, 2000);
  assert.equal(health.trustProxy, false);
  const status = await fetch(`${base}/status`, { headers: { authorization: `Bearer ${apiToken}` } }).then((r) => r.json());
  assert.equal(status.maxBitrateKbps, 2000);
  assert.equal(status.trustProxy, false);

  // Rotating spoofed X-Forwarded-For MUST still hit 429 on 3rd attempt (bound to socket 127.0.0.1!)
  for (let i = 1; i <= 2; i++) {
    const bad = await fetch(`${base}/viewer/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${i}` },
      body: JSON.stringify({ token: "wrong-token-attempt" }),
    });
    assert.equal(bad.status, 401);
  }
  const blocked = await fetch(`${base}/viewer/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.99" },
    body: JSON.stringify({ token: apiToken }),
  });
  assert.equal(blocked.status, 429, "Spoofed X-Forwarded-For must NOT bypass login rate limit when CLOUDDIVE_TRUST_PROXY=0");

  // Docker HTTPS Cookie MUST be SameSite=Lax; Secure; HttpOnly (NOT SameSite=None!)
  const ticketResp = await fetch(`${base}/viewer-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  const exHttps = await fetch(`${base}/?ticket=${encodeURIComponent(ticketResp.ticket)}`, {
    redirect: "manual",
    headers: { "x-forwarded-proto": "https" },
  });
  assert.equal(exHttps.status, 302);
  const httpsCookie = exHttps.headers.get("set-cookie") || "";
  assert.ok(httpsCookie.includes("SameSite=Lax; Secure"), `Docker HTTPS cookie must be SameSite=Lax; Secure: ${httpsCookie}`);
  assert.ok(httpsCookie.includes("HttpOnly"));
  assert.ok(!httpsCookie.includes("SameSite=None"));

  const exHttp = await fetch(`${base}/?ticket=${encodeURIComponent(ticketResp.ticket)}`, { redirect: "manual" });
  const httpCookie = exHttp.headers.get("set-cookie") || "";
  assert.ok(httpCookie.includes("SameSite=Lax;"), httpCookie);
  assert.ok(!httpCookie.includes("Secure"), httpCookie);
  const cookiePair = httpCookie.split(";")[0];

  // Cross-site Origin on Cookie-authenticated POST/DELETE MUST return 403
  const csrfPost = await fetch(`${base}/viewer/control`, {
    method: "POST",
    headers: { cookie: cookiePair, origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ control: "user" }),
  });
  assert.equal(csrfPost.status, 403);

  const csrfNull = await fetch(`${base}/viewer/control`, {
    method: "POST",
    headers: { cookie: cookiePair, origin: "null", "content-type": "application/json" },
    body: JSON.stringify({ control: "user" }),
  });
  assert.equal(csrfNull.status, 403);

  // Even spoofing X-Forwarded-Host must NOT bypass Origin check when CLOUDDIVE_TRUST_PROXY=0
  const csrfSpoofHost = await fetch(`${base}/viewer/control`, {
    method: "POST",
    headers: {
      cookie: cookiePair,
      origin: "https://evil.example",
      "x-forwarded-host": "evil.example",
      "content-type": "application/json",
    },
    body: JSON.stringify({ control: "user" }),
  });
  assert.equal(csrfSpoofHost.status, 403);

  // Same-origin Cookie POST succeeds (200)
  const sameOriginPost = await fetch(`${base}/viewer/control`, {
    method: "POST",
    headers: { cookie: cookiePair, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
    body: JSON.stringify({ control: "user" }),
  });
  assert.equal(sameOriginPost.status, 200);

  // Bearer POST succeeds regardless of Origin
  const bearerPost = await fetch(`${base}/control`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, origin: "https://cli-wrapper.example", "content-type": "application/json" },
    body: JSON.stringify({ control: "agent" }),
  });
  assert.equal(bearerPost.status, 200);

  // WebSocket upgrades reject cross-site Origin with HTTP 403 on ALL upgrade paths
  async function rawWsUpgradeStatus(path, extraHeaders = "") {
    return new Promise((resolveStatus, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port });
      let head = "";
      sock.on("error", reject);
      sock.on("connect", () => {
        const key = Buffer.from("ws-origin-test12").toString("base64");
        sock.write(
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookiePair}\r\n` +
            `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
            `${extraHeaders}\r\n`,
        );
      });
      sock.on("data", (d) => {
        head += d.toString("latin1");
        if (head.includes("\r\n\r\n")) {
          const line = head.split("\r\n")[0];
          sock.destroy();
          resolveStatus(Number(line.split(" ")[1] || 0));
        }
      });
    });
  }

  for (const wsPath of ["/viewer/stream?codec=jpeg", "/viewer/input", "/viewer/live", "/viewer/audio", "/viewer/websockify"]) {
    assert.equal(
      await rawWsUpgradeStatus(wsPath, "Origin: https://evil.example\r\n"),
      403,
      `Cross-site WS upgrade on ${wsPath} must return 403`,
    );
  }
  // Same-origin WS upgrade on /viewer/input succeeds (101)
  assert.equal(
    await rawWsUpgradeStatus("/viewer/input", `Origin: http://127.0.0.1:${port}\r\n`),
    101,
    "Same-origin WS upgrade on /viewer/input must succeed with 101",
  );
});

test("same-domain subpath CLOUDDIVE_BASE_PATH=/clouddive, proxy trust bucket eviction, viewer paths & Caddy/Nginx templates", async (t) => {
  // 1. parseBasePath validation
  assert.equal(parseBasePath(undefined).basePath, "");
  assert.equal(parseBasePath("/").basePath, "");
  assert.equal(parseBasePath("/clouddive").basePath, "/clouddive");
  assert.equal(parseBasePath("/clouddive/").basePath, "/clouddive");
  assert.equal(parseBasePath("tools/clouddive/").basePath, "/tools/clouddive");
  for (const bad of ["/../etc", "/a/../b", "/a/./b", "/a//b", "/clouddive//", "/my desk", "https://evil.com/x", "/a?x=1", "/a#b", "/a\nb"]) {
    const r = parseBasePath(bad);
    assert.equal(r.valid, false, `Expected invalid basePath for ${JSON.stringify(bad)}`);
    assert.equal(r.basePath, "");
  }

  // 2. viewer.html has zero root-absolute favicon/unlock paths
  const viewerHtml = readFileSync(join(RUNTIME_DIR, "viewer.html"), "utf8");
  assert.ok(viewerHtml.includes('href="../favicon.svg"'), "viewer.html favicon must use ../favicon.svg");
  assert.equal(viewerHtml.includes('href="/favicon.svg"'), false);
  assert.ok(viewerHtml.includes('window.location.assign("../")'), "viewer.html unlock redirect must use ../");
  assert.equal(viewerHtml.includes('window.location.assign("/")'), false);

  // 3. Reverse proxy templates (Caddy & Nginx) cover both subdomain + /clouddive/ subpath + SOP warning + X-Real-IP
  const caddy = readFileSync(join(ROOT, "docker", "Caddyfile.example"), "utf8");
  const nginx = readFileSync(join(ROOT, "docker", "nginx.conf.example"), "utf8");
  assert.ok(caddy.includes("header_up X-Real-IP {remote_host}"));
  assert.ok(caddy.includes("CLOUDDIVE_BASE_PATH=/clouddive"));
  assert.ok(caddy.includes("Same-Origin Policy"));
  assert.ok(nginx.includes("proxy_set_header Upgrade $http_upgrade;"));
  assert.ok(nginx.includes("proxy_set_header X-Real-IP $remote_addr;"));
  assert.ok(nginx.includes("proxy_set_header X-Forwarded-Proto $scheme;"));
  assert.ok(nginx.includes("location /clouddive/"));
  assert.ok(nginx.includes("Same-Origin Policy"));

  // 4. Live server E2E with CLOUDDIVE_BASE_PATH=/clouddive + CLOUDDIVE_TRUST_PROXY=1 + small bucket cap (16)
  const tmp = makeTempDir(t, "cd-subpath-");
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const port = await getFreePort();
  const apiToken = "docker-subpath-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_BASE_PATH: "/clouddive/",
      CLOUDDIVE_TRUST_PROXY: "1",
      CLOUDDIVE_LOGIN_MAX_ATTEMPTS: "2",
      CLOUDDIVE_LOGIN_MAX_BUCKETS: "16",
      CLOUDDIVE_LOGIN_WINDOW_MS: "60000",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${base}/clouddive/health`)).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }

  // Exact /clouddive without trailing slash -> 302 /clouddive/ (preserving query)
  const noSlash = await fetch(`${base}/clouddive?lang=en`, { redirect: "manual" });
  assert.equal(noSlash.status, 302);
  assert.equal(noSlash.headers.get("location"), "/clouddive/?lang=en");

  // Both preserve-prefix (/clouddive/health) and strip-prefix (/health) work
  const hPreserved = await fetch(`${base}/clouddive/health`).then((r) => r.json());
  const hStripped = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(hPreserved.basePath, "/clouddive");
  assert.equal(hPreserved.trustProxy, true);
  assert.equal(hStripped.basePath, "/clouddive");

  // Unlock page under /clouddive/ uses relative paths only (zero root hardcodes)
  const unlockResp = await fetch(`${base}/clouddive/`);
  assert.equal(unlockResp.status, 200);
  const unlockHtml = await unlockResp.text();
  assert.ok(unlockHtml.includes('href="./favicon.svg"'));
  assert.ok(unlockHtml.includes('src="./favicon.svg"'));
  assert.ok(unlockHtml.includes('action="./viewer/login"'));
  assert.ok(unlockHtml.includes('fetch("./viewer/login"'));
  assert.ok(unlockHtml.includes('fetch("./viewer/demo-claim"'));
  assert.equal(unlockHtml.includes('"/favicon.svg"'), false);
  assert.equal(unlockHtml.includes('"/viewer/login"'), false);
  assert.equal(unlockHtml.includes('"/viewer/demo-claim"'), false);
  assert.equal(unlockHtml.includes('"/viewer/index.html"'), false);

  // Favicon works under /clouddive/favicon.svg
  assert.equal((await fetch(`${base}/clouddive/favicon.svg`)).status, 200);

  // Login via /clouddive/viewer/login with trusted proxy X-Forwarded-Host & X-Forwarded-Proto
  const loginRes = await fetch(`${base}/clouddive/viewer/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://apps.example.com",
      "x-forwarded-host": "apps.example.com",
      "x-forwarded-proto": "https",
      "x-forwarded-for": "1.1.1.1, 203.0.113.42",
    },
    body: JSON.stringify({ token: apiToken }),
  });
  assert.equal(loginRes.status, 200);
  const subCookie = loginRes.headers.get("set-cookie") || "";
  assert.ok(subCookie.includes("Path=/clouddive;"), `Cookie must narrow to Path=/clouddive: ${subCookie}`);
  assert.ok(subCookie.includes("SameSite=Lax; Secure"), subCookie);
  const loginJson = await loginRes.json();
  assert.deepEqual(loginJson, { ok: true, redirect: "/clouddive/viewer/index.html" });

  // /clouddive/viewer-ticket prepends /clouddive prefix cleanly without doubling
  const tkRes = await fetch(`${base}/clouddive/viewer-ticket`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiToken}`,
      "x-forwarded-host": "apps.example.com",
      "x-forwarded-proto": "https",
    },
  }).then((r) => r.json());
  assert.match(tkRes.viewerPath, /^\/clouddive\/viewer\/index\.html\?ticket=/);
  assert.equal(tkRes.viewerUrl, `https://apps.example.com${tkRes.viewerPath}`);

  // docker-viewer.sh avoids doubling /clouddive/clouddive when --url includes /clouddive
  const vSubOut = await execFileAsync("bash", [VIEWER_SCRIPT, "--url", "https://apps.example.com/clouddive"], {
    env: { PATH: process.env.PATH, CLOUDDIVE_PORT: String(port), CLOUDDIVE_API_TOKEN: apiToken },
    encoding: "utf8",
  });
  assert.match(vSubOut.stdout.trim(), /^https:\/\/apps\.example\.com\/clouddive\/viewer\/index\.html\?ticket=/);
  assert.equal(vSubOut.stdout.includes("/clouddive/clouddive/"), false);

  // Trusted proxy bucket cap (MAX_LOGIN_TRACKED_IPS=16): 17 distinct clients evict the 1st cleanly
  // First lock out client 203.0.113.1 with 2 failures (spoofed leftmost IP ignored, rightmost used)
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(`${base}/clouddive/viewer/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `9.9.9.${attempt}, 203.0.113.1` },
      body: JSON.stringify({ token: "bad-pass" }),
    });
    assert.equal(r.status, 401);
  }
  const locked1 = await fetch(`${base}/clouddive/viewer/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "8.8.8.8, 203.0.113.1" },
    body: JSON.stringify({ token: "bad-pass" }),
  });
  assert.equal(locked1.status, 429, "Rightmost IP 203.0.113.1 must stay rate-limited despite spoofed left IP");

  // Fill 16 newer distinct IPs so oldest bucket (203.0.113.1) is evicted by the hard cap (16)
  for (let ip = 2; ip <= 17; ip++) {
    const r = await fetch(`${base}/clouddive/viewer/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${ip}` },
      body: JSON.stringify({ token: "bad-pass" }),
    });
    assert.equal(r.status, 401);
  }
  // 203.0.113.1 was evicted, so it gets 401 (fresh bucket) rather than unbounded memory growth
  const afterEvict = await fetch(`${base}/clouddive/viewer/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.1" },
    body: JSON.stringify({ token: "bad-pass" }),
  });
  assert.equal(afterEvict.status, 401, "Oldest bucket should be evicted once hard cap is exceeded");

  // Subpath WebSocket upgrade (/clouddive/viewer/input) succeeds with trusted X-Forwarded-Host origin
  const subCookiePair = subCookie.split(";")[0];
  const wsStatus = await new Promise((resolveStatus, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let head = "";
    sock.on("error", reject);
    sock.on("connect", () => {
      const key = Buffer.from("subpath-ws-key12").toString("base64");
      sock.write(
        `GET /clouddive/viewer/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${subCookiePair}\r\n` +
          `Origin: https://apps.example.com\r\nX-Forwarded-Host: apps.example.com\r\nX-Forwarded-Proto: https\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    sock.on("data", (d) => {
      head += d.toString("latin1");
      if (head.includes("\r\n\r\n")) {
        const line = head.split("\r\n")[0];
        sock.destroy();
        resolveStatus(Number(line.split(" ")[1] || 0));
      }
    });
  });
  assert.equal(wsStatus, 101, "Subpath WS upgrade on /clouddive/viewer/input must succeed with 101");
});

test("server.mjs & desktop-env --session-env expose CLOUDDIVE_REGION=cn (baidu/zh_CN/Asia/Shanghai) with explicit override precedence", async (t) => {
  // 1. desktop-env --session-env emits DESK_REGION and DESK_EFFECTIVE_REGION
  const sessCn = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--session-env"], {
    env: { PATH: process.env.PATH, CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_REGION: "cn" },
    encoding: "utf8",
  });
  assert.equal(sessCn.status, 0, sessCn.stderr);
  assert.ok(sessCn.stdout.includes("DESK_REGION\x00cn\x00"));
  assert.ok(sessCn.stdout.includes("DESK_EFFECTIVE_REGION\x00cn\x00"));
  assert.ok(sessCn.stdout.includes("DESK_SEARCH_ENGINE\x00baidu\x00"));
  assert.ok(sessCn.stdout.includes("DESK_EFFECTIVE_LANG\x00zh_CN.UTF-8\x00"));
  assert.ok(sessCn.stdout.includes("DESK_EFFECTIVE_TZ\x00Asia/Shanghai\x00"));

  // 2. Live server.mjs with CLOUDDIVE_BACKEND=docker + CLOUDDIVE_REGION=cn + explicit CLOUDDIVE_SEARCH_ENGINE=bing
  const tmp = makeTempDir(t, "cd-region-srv-");
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const port = await getFreePort();
  const apiToken = "docker-region-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_REGION: "cn",
      CLOUDDIVE_SEARCH_ENGINE: "bing",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  let health = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 200) {
        health = await r.json();
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(health);
  assert.equal(health.region, "cn");
  assert.equal(health.effectiveRegion, "cn");
  assert.equal(health.searchEngine, "bing");

  const status = await fetch(`${base}/status`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(status.region, "cn");
  assert.equal(status.effectiveRegion, "cn");
  assert.equal(status.searchEngine, "bing");
  assert.equal(status.lang, "zh_CN.UTF-8");
  assert.equal(status.effectiveLang, "zh_CN.UTF-8");
  assert.equal(status.effectiveChromeLang, "zh-CN");
  assert.equal(status.effectiveTimezone, "Asia/Shanghai");
  assert.equal(status.viewerLang, "auto");
  assert.deepEqual(status.supportedLocales, [...SUPPORTED_SYSTEM_LOCALES]);
  assert.deepEqual(health.supportedLocales, [...SUPPORTED_SYSTEM_LOCALES]);
  assert.equal(health.effectiveLang, "zh_CN.UTF-8");
  assert.equal(health.effectiveChromeLang, "zh-CN");
  assert.equal(health.effectiveTimezone, "Asia/Shanghai");
  assert.equal(health.viewerLang, "auto");
});

test("CLOUDDIVE_VIEWER_LANG controls default unlock & Viewer UI language without overwriting manual toggle", async (t) => {
  // 1. viewer-i18n.mjs applyServerDefaultViewerLang respects localStorage and ?lang= precedence
  const storeMap = new Map();
  const memStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
  };
  initViewerI18n({ search: "", storage: memStorage, navigatorObj: { language: "en-US" }, doc: null });
  assert.equal(getViewerLang(), "en");
  // No stored toggle & no ?lang -> server default "zh" applies without persisting to localStorage
  assert.equal(applyServerDefaultViewerLang("zh", { search: "", storage: memStorage, doc: null }), true);
  assert.equal(getViewerLang(), "zh");
  assert.equal(memStorage.getItem(VIEWER_LANG_STORAGE_KEY), null, "server default must not overwrite localStorage");

  // Once user manually stored "en" in localStorage, server default "zh" MUST NOT override it
  memStorage.setItem(VIEWER_LANG_STORAGE_KEY, "en");
  initViewerI18n({ search: "", storage: memStorage, navigatorObj: { language: "zh-CN" }, doc: null });
  assert.equal(getViewerLang(), "en");
  assert.equal(applyServerDefaultViewerLang("zh", { search: "", storage: memStorage, doc: null }), false);
  assert.equal(getViewerLang(), "en");

  // Explicit ?lang=en also wins over server default "zh"
  storeMap.clear();
  initViewerI18n({ search: "?lang=en", storage: memStorage, navigatorObj: { language: "zh-CN" }, doc: null });
  assert.equal(applyServerDefaultViewerLang("zh", { search: "?lang=en", storage: memStorage, doc: null }), false);
  assert.equal(getViewerLang(), "en");

  // 2. Live server.mjs with CLOUDDIVE_VIEWER_LANG=en + CLOUDDIVE_LANG=ja + CLOUDDIVE_TZ=Asia/Tokyo
  const tmp = makeTempDir(t, "cd-viewer-lang-");
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const port = await getFreePort();
  const apiToken = "docker-vlang-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_TZ: "Asia/Tokyo",
      CLOUDDIVE_LANG: "ja",
      CLOUDDIVE_VIEWER_LANG: "en",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  let health = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 200) {
        health = await r.json();
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(health);
  assert.equal(health.effectiveLang, "ja_JP.UTF-8");
  assert.equal(health.effectiveChromeLang, "ja-JP");
  assert.equal(health.effectiveTimezone, "Asia/Tokyo");
  assert.equal(health.searchEngine, "google");
  assert.equal(health.viewerLang, "en");

  // Unlock page respects CLOUDDIVE_VIEWER_LANG=en even with Accept-Language: zh-CN, while ?lang=zh overrides
  const unlockEn = await fetch(`${base}/`, { headers: { "accept-language": "zh-CN,zh;q=0.9" } }).then((r) => r.text());
  assert.ok(unlockEn.includes('<html lang="en">'));
  assert.ok(unlockEn.includes('var SERVER_VIEWER_LANG = "en";'));
  const unlockZhOverride = await fetch(`${base}/?lang=zh`).then((r) => r.text());
  assert.ok(unlockZhOverride.includes('<html lang="zh-CN">'));

  // /viewer/state exposes viewerLang="en" so viewer.html can apply it on initial load
  const st = await fetch(`${base}/viewer/state`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(st.viewerLang, "en");
  assert.equal(st.effectiveLang, "ja_JP.UTF-8");
  assert.equal(st.effectiveChromeLang, "ja-JP");
  assert.deepEqual(st.supportedLocales, [...SUPPORTED_SYSTEM_LOCALES]);
});

test("Agent execution boundary policy (standard / visual-browser / strict-gui) and human pacing", async (t) => {
  // 1. Parser validation & defaults
  assert.deepEqual(parseAgentPolicySetting(undefined), { agentPolicy: "standard", valid: true, warning: null });
  assert.deepEqual(parseAgentPolicySetting("visual-browser"), { agentPolicy: "visual-browser", valid: true, warning: null });
  assert.deepEqual(parseAgentPolicySetting("STRICT_GUI"), { agentPolicy: "strict-gui", valid: true, warning: null });
  const badPol = parseAgentPolicySetting("yolo");
  assert.equal(badPol.valid, false);
  assert.equal(badPol.agentPolicy, "standard");

  assert.equal(parseHumanPacingSetting("auto", "standard").enabled, false);
  assert.equal(parseHumanPacingSetting("auto", "visual-browser").enabled, true);
  assert.equal(parseHumanPacingSetting("auto", "strict-gui").enabled, true);
  assert.equal(parseHumanPacingSetting("0", "visual-browser").enabled, false);
  assert.equal(parseHumanPacingSetting("1", "standard").enabled, true);
  assert.deepEqual(parseHumanPacingDelayRange({ CLOUDDIVE_HUMAN_PACING_MIN_MS: "25", CLOUDDIVE_HUMAN_PACING_MAX_MS: "40" }), { minMs: 25, maxMs: 40 });

  // Built-in chat agent prompt encodes visual-browser execution boundaries
  const sysPrompt = buildChatSystemPrompt({ width: 1280, height: 800 });
  assert.ok(sysPrompt.includes("AGENT_POLICY_BLOCKED"));
  assert.ok(sysPrompt.includes("HUMAN_CONTROL_ACTIVE"));
  assert.ok(sysPrompt.includes("严禁"));

  async function bootPolicyServer(extraEnv = {}) {
    const tmp = makeTempDir(t, "cd-policy-");
    const stateDir = join(tmp, "state");
    const runDir = join(tmp, "run");
    const workDir = join(tmp, "workspace");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(stateDir, "ready"), "");
    const fakeXdotool = join(tmp, "fake-xdotool.sh");
    writeFileSync(fakeXdotool, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(fakeXdotool, 0o755);

    const port = await getFreePort();
    const apiToken = "policy-test-token-0123456789abcdef";
    const child = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        CLOUDDIVE_HOST: "127.0.0.1",
        CLOUDDIVE_PORT: String(port),
        CLOUDDIVE_STATE_DIR: stateDir,
        CLOUDDIVE_RUN_DIR: runDir,
        CLOUDDIVE_CWD: workDir,
        CLOUDDIVE_API_TOKEN: apiToken,
        CLOUDDIVE_BACKEND: "docker",
        CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
        CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
        CLOUDDIVE_XDOTOOL_BIN: fakeXdotool,
        CLOUDDIVE_AUDIO: "0",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      try { child.kill("SIGKILL"); } catch {}
    });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`${base}/health`)).status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 60));
    }
    return { base, auth: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" } };
  }

  // 2. visual-browser mode blocks /web-search, browser(fetch), and batch containing fetch; enables humanPacing
  const vb = await bootPolicyServer({
    CLOUDDIVE_AGENT_POLICY: "visual-browser",
    CLOUDDIVE_HUMAN_PACING: "auto",
    CLOUDDIVE_HUMAN_PACING_MIN_MS: "0",
    CLOUDDIVE_HUMAN_PACING_MAX_MS: "0",
  });
  const vbHealth = await fetch(`${vb.base}/health`).then((r) => r.json());
  assert.equal(vbHealth.agentPolicy, "visual-browser");
  assert.equal(vbHealth.humanPacing, true);
  const vbStatus = await fetch(`${vb.base}/status`, { headers: vb.auth }).then((r) => r.json());
  assert.equal(vbStatus.agentPolicy, "visual-browser");
  assert.equal(vbStatus.humanPacing, true);

  const vbWs = await fetch(`${vb.base}/web-search`, {
    method: "POST",
    headers: vb.auth,
    body: JSON.stringify({ query: "test" }),
  });
  assert.equal(vbWs.status, 403);
  assert.equal((await vbWs.json()).code, "AGENT_POLICY_BLOCKED");

  const vbFetch = await fetch(`${vb.base}/browser`, {
    method: "POST",
    headers: vb.auth,
    body: JSON.stringify({ action: "fetch", url: "/api/me" }),
  });
  assert.equal(vbFetch.status, 403);
  assert.equal((await vbFetch.json()).code, "AGENT_POLICY_BLOCKED");

  const vbBatchFetch = await fetch(`${vb.base}/browser`, {
    method: "POST",
    headers: vb.auth,
    body: JSON.stringify({ action: "batch", steps: [{ action: "url" }, { action: "fetch", url: "/api/me" }] }),
  });
  assert.equal(vbBatchFetch.status, 403);
  assert.equal((await vbBatchFetch.json()).code, "AGENT_POLICY_BLOCKED");

  const vbReadProbe = await fetch(`${vb.base}/browser`, {
    method: "POST",
    headers: vb.auth,
    body: JSON.stringify({ action: "url", observe_current: true }),
  });
  assert.equal(vbReadProbe.status, 200);

  // 3. strict-gui mode blocks CDP write/batch/fetch/web-search, allows read-only observation & /desktop X11 with pacing
  const sg = await bootPolicyServer({
    CLOUDDIVE_AGENT_POLICY: "strict-gui",
    CLOUDDIVE_HUMAN_PACING: "auto",
    CLOUDDIVE_HUMAN_PACING_MIN_MS: "50",
    CLOUDDIVE_HUMAN_PACING_MAX_MS: "60",
  });
  const sgHealth = await fetch(`${sg.base}/health`).then((r) => r.json());
  assert.equal(sgHealth.agentPolicy, "strict-gui");
  assert.equal(sgHealth.humanPacing, true);

  for (const blockedBody of [
    { action: "click", ref: 1 },
    { action: "fill", ref: 1, value: "hi" },
    { action: "type", ref: 1, value: "hi" },
    { action: "evaluate", script: "1+1" },
    { action: "fetch", url: "/api/me" },
    { action: "batch", steps: [{ action: "click", ref: 1 }] },
  ]) {
    const r = await fetch(`${sg.base}/browser`, {
      method: "POST",
      headers: sg.auth,
      body: JSON.stringify(blockedBody),
    });
    assert.equal(r.status, 403, `strict-gui must block ${blockedBody.action}`);
    assert.equal((await r.json()).code, "AGENT_POLICY_BLOCKED");
  }

  const sgProbe = await fetch(`${sg.base}/browser`, {
    method: "POST",
    headers: sg.auth,
    body: JSON.stringify({ action: "url", observe_current: true }),
  });
  assert.equal(sgProbe.status, 200);

  const t0 = Date.now();
  const sgDesk = await fetch(`${sg.base}/desktop`, {
    method: "POST",
    headers: sg.auth,
    body: JSON.stringify({ action: "click", x: 100, y: 120 }),
  });
  const elapsedMs = Date.now() - t0;
  assert.equal(sgDesk.status, 200);
  const sgDeskJson = await sgDesk.json();
  assert.equal(sgDeskJson.exitCode, 0);
  assert.ok(elapsedMs >= 40, `Expected human pacing delay >= 40ms, got ${elapsedMs}ms`);

  // 4. standard mode allows /web-search (returns 400 on missing query instead of 403) and keeps humanPacing=false
  const std = await bootPolicyServer({});
  const stdHealth = await fetch(`${std.base}/health`).then((r) => r.json());
  assert.equal(stdHealth.agentPolicy, "standard");
  assert.equal(stdHealth.humanPacing, false);
  const stdWs = await fetch(`${std.base}/web-search`, {
    method: "POST",
    headers: std.auth,
    body: JSON.stringify({}),
  });
  assert.equal(stdWs.status, 400);
});

test("4-tier hardware auto-adaptation (micro/lite/standard/performance) and explicit override precedence", async (t) => {
  // 1. classifyMachineTier matrix
  assert.equal(classifyMachineTier({ cpus: 2, memMb: 4096 }).tier, "micro");
  assert.equal(classifyMachineTier({ cpus: 2, memMb: 4096 }).chromeRendererLimit, 3);
  assert.equal(classifyMachineTier({ cpus: 4, memMb: 3072 }).tier, "micro");
  assert.equal(classifyMachineTier({ cpus: 4, memMb: 8192 }).tier, "lite");
  assert.equal(classifyMachineTier({ cpus: 4, memMb: 8192 }).chromeRendererLimit, 4);
  assert.equal(classifyMachineTier({ cpus: 8, memMb: 6144 }).tier, "lite");
  assert.equal(classifyMachineTier({ cpus: 8, memMb: 16384 }).tier, "standard");
  assert.equal(classifyMachineTier({ cpus: 8, memMb: 16384 }).h264Fps, 30);
  assert.equal(classifyMachineTier({ cpus: 16, memMb: 16384 }).tier, "performance");
  assert.equal(classifyMachineTier({ cpus: 16, memMb: 16384 }).h264Fps, 60);

  // Stream bitrate differentiation between micro (1800k/2400k) and lite (2400k/3200k)
  const microSpec = resolveH264EncodingSpec("hd", 1280, 800, 20, { profile: "lite", machineTier: "micro", cpuCount: 2 });
  assert.equal(microSpec.bitrate, "1800k");
  assert.equal(microSpec.maxrate, "2400k");
  const liteTierSpec = resolveH264EncodingSpec("hd", 1280, 800, 20, { profile: "lite", machineTier: "lite", cpuCount: 4 });
  assert.equal(liteTierSpec.bitrate, "2400k");
  assert.equal(liteTierSpec.maxrate, "3200k");

  // 2. docker-entrypoint.sh 4-tier auto-adaptation & explicit override precedence
  const tmp = makeTempDir(t, "cd-4tier-");
  const wsDir = join(tmp, "workspace");
  const tokenDir = join(tmp, "token-dir");
  const stateDir = join(tmp, "state");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const port = await getFreePort();
  const mockSrv = createServer((req, res) => {
    if (req.url === "/viewer-ticket" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, viewerPath: "/viewer/index.html?ticket=v1.tier.mock" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(port, "127.0.0.1", r));
  t.after(() => mockSrv.close());

  const captureFile = join(tmp, "captured.env");
  const fakeBoot = join(tmp, "fake-boot.sh");
  writeFileSync(
    fakeBoot,
    `#!/usr/bin/env bash
set -euo pipefail
printf 'TIER=%s\\nPROFILE=%s\\nRLIMIT=%s\\nRES=%s\\nFPS=%s\\nQUALITY=%s\\nPOLICY=%s\\n' \\
  "\${CLOUDDIVE_MACHINE_TIER:-}" "\${CLOUDDIVE_PROFILE:-}" "\${CLOUDDIVE_CHROME_RENDERER_LIMIT:-}" \\
  "\${CLOUDDIVE_RESOLUTION:-}" "\${CLOUDDIVE_FPS:-}" "\${CLOUDDIVE_QUALITY:-}" "\${CLOUDDIVE_AGENT_POLICY:-}" > "${captureFile}"
`,
  );
  chmodSync(fakeBoot, 0o755);

  const cases = [
    { cpus: "2", mem: "4096", tier: "micro", profile: "lite", rlimit: "3", res: "1280x800", fps: "20(auto)" },
    { cpus: "4", mem: "8192", tier: "lite", profile: "lite", rlimit: "4", res: "1280x800", fps: "20(auto)" },
    { cpus: "8", mem: "16384", tier: "standard", profile: "standard", rlimit: "0", res: "1920x1080", fps: "30(auto)" },
    { cpus: "16", mem: "16384", tier: "performance", profile: "standard", rlimit: "0", res: "1920x1080", fps: "60(auto)" },
  ];
  for (const c of cases) {
    const res = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
      env: {
        PATH: process.env.PATH,
        CLOUDDIVE_PORT: String(port),
        CLOUDDIVE_WORKSPACE: wsDir,
        CLOUDDIVE_TOKEN_DIR: tokenDir,
        CLOUDDIVE_STATE_DIR: stateDir,
        CLOUDDIVE_BOOT_BIN: fakeBoot,
        CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
        CLOUDDIVE_ENTRYPOINT_DETECT_CPUS: c.cpus,
        CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB: c.mem,
        CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
      },
      encoding: "utf8",
    });
    assert.ok(
      res.stdout.includes(`auto-adapted tier=${c.tier} (effective=${c.cpus}C/${c.mem}MiB -> profile=${c.profile}, res=${c.res}, fps=${c.fps}`),
      `Unexpected summary for ${c.tier}: ${res.stdout}`,
    );
    const cap = readFileSync(captureFile, "utf8");
    assert.match(cap, new RegExp(`^TIER=${c.tier}$`, "m"));
    assert.match(cap, new RegExp(`^PROFILE=${c.profile}$`, "m"));
    assert.match(cap, new RegExp(`^RLIMIT=${c.rlimit}$`, "m"));
  }

  // Explicit parameters ALWAYS override micro auto-adaptation
  const overrideRes = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_BOOT_BIN: fakeBoot,
      CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
      CLOUDDIVE_ENTRYPOINT_DETECT_CPUS: "2",
      CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB: "4096",
      CLOUDDIVE_PROFILE: "standard",
      CLOUDDIVE_RESOLUTION: "1920x1080",
      CLOUDDIVE_FPS: "30",
      CLOUDDIVE_QUALITY: "ultra",
      CLOUDDIVE_CHROME_RENDERER_LIMIT: "6",
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  });
  assert.ok(overrideRes.stdout.includes("profile=standard, res=1920x1080, fps=30, rendererLimit=6"), overrideRes.stdout);
  const ovCap = readFileSync(captureFile, "utf8");
  assert.match(ovCap, /^PROFILE=standard$/m);
  assert.match(ovCap, /^RLIMIT=6$/m);
  assert.match(ovCap, /^RES=1920x1080$/m);
  assert.match(ovCap, /^FPS=30$/m);
  assert.match(ovCap, /^QUALITY=ultra$/m);

  // 3. Dockerfile clouddive-chrome respects micro=3, explicit limit=6, and explicit 0=unlimited
  const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  const chromeBlockMatch = dockerfile.match(
    /printf '%s\\n' \\\n\s*'#!\/usr\/bin\/env bash'[\s\S]*?> \/usr\/local\/bin\/clouddive-chrome/,
  );
  assert.ok(chromeBlockMatch);
  const wrapperPath = join(tmp, "clouddive-chrome");
  spawnSync("sh", ["-c", chromeBlockMatch[0].replace("/usr/local/bin/clouddive-chrome", wrapperPath)], { encoding: "utf8" });
  chmodSync(wrapperPath, 0o755);
  const fakeBin = join(tmp, "bin");
  const fakeProf = join(tmp, "prof");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(fakeProf, { recursive: true });
  writeFileSync(join(fakeBin, "google-chrome-stable"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n');
  chmodSync(join(fakeBin, "google-chrome-stable"), 0o755);

  const microChrome = spawnSync("bash", [wrapperPath], {
    env: { PATH: `${fakeBin}:${process.env.PATH}`, CLOUDDIVE_CHROME_DIR: fakeProf, DESK_LOW_MEM: "1", DESK_MACHINE_TIER: "micro" },
    encoding: "utf8",
  });
  assert.ok(microChrome.stdout.includes("--renderer-process-limit=3"), microChrome.stdout);

  const explicitSix = spawnSync("bash", [wrapperPath], {
    env: { PATH: `${fakeBin}:${process.env.PATH}`, CLOUDDIVE_CHROME_DIR: fakeProf, DESK_CHROME_RENDERER_LIMIT: "6" },
    encoding: "utf8",
  });
  assert.ok(explicitSix.stdout.includes("--renderer-process-limit=6"), explicitSix.stdout);

  const explicitZero = spawnSync("bash", [wrapperPath], {
    env: { PATH: `${fakeBin}:${process.env.PATH}`, CLOUDDIVE_CHROME_DIR: fakeProf, DESK_LOW_MEM: "1", DESK_CHROME_RENDERER_LIMIT: "0" },
    encoding: "utf8",
  });
  assert.equal(explicitZero.stdout.includes("--renderer-process-limit="), false);
});

test("Flexible startup parameters (CLOUDDIVE_FPS/QUALITY/CHROME_RENDERER_LIMIT), declarative config file security, and deploy.sh flags", async (t) => {
  // 1. Validators
  assert.deepEqual(parseFpsSetting("30"), { fpsMode: 30, valid: true, warning: null });
  assert.deepEqual(parseFpsSetting("auto"), { fpsMode: "auto", valid: true, warning: null });
  assert.equal(parseFpsSetting("99").valid, false);
  assert.deepEqual(parseQualitySetting("sd"), { quality: "sd", valid: true, warning: null });
  assert.deepEqual(parseQualitySetting("ultra"), { quality: "ultra", valid: true, warning: null });
  assert.equal(parseQualitySetting("4k").valid, false);
  assert.equal(parseChromeRendererLimit("5", { lowMem: false }).chromeRendererLimit, 5);
  assert.equal(parseChromeRendererLimit("0", { lowMem: true, machineTier: "micro" }).chromeRendererLimit, 0);
  assert.equal(parseChromeRendererLimit("auto", { lowMem: true, machineTier: "micro" }).chromeRendererLimit, 3);
  assert.equal(parseChromeRendererLimit("99", { lowMem: true, machineTier: "lite" }).valid, false);

  // 2. Live server applies CLOUDDIVE_FPS=30, CLOUDDIVE_QUALITY=sd, CLOUDDIVE_CHROME_RENDERER_LIMIT=5 at boot
  const tmp = makeTempDir(t, "cd-flex-params-");
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const port = await getFreePort();
  const apiToken = "flex-params-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_CPUS: "4",
      CLOUDDIVE_MEM_MB: "8192",
      CLOUDDIVE_PROFILE: "lite",
      CLOUDDIVE_FPS: "30",
      CLOUDDIVE_QUALITY: "sd",
      CLOUDDIVE_CHROME_RENDERER_LIMIT: "5",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  let health = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 200) {
        health = await r.json();
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(health);
  assert.equal(health.machineTier, "lite");
  assert.equal(health.effectiveMemMb, 8192);
  assert.equal(health.chromeRendererLimit, 5);
  assert.equal(health.fpsMode, 30);
  assert.equal(health.fps, 30);
  assert.equal(health.defaultQuality, "sd");

  // StreamHub honors defaultQuality="sd" when WS query omits ?quality=
  const hub = createStreamHub({
    width: 1280,
    height: 800,
    cpuCount: 4,
    profile: "lite",
    machineTier: "lite",
    fpsMode: 30,
    defaultQuality: "sd",
    capabilitiesOverride: { hasFfmpeg: true, hasH264: true, hasPng: true },
    customProducerFactory: {
      startJpeg: () => ({ kill() {} }),
      captureStill: async () => null,
    },
  });
  t.after(() => hub.shutdown());
  const wsWrites = [];
  const fakeSock = {
    destroyed: false,
    writableLength: 0,
    setNoDelay() {},
    write(chunk) { wsWrites.push(Buffer.from(chunk)); return true; },
    end() { this.destroyed = true; },
    destroy() { this.destroyed = true; },
    on() {},
  };
  await hub.handleUpgrade(
    { url: "/viewer/stream?codec=jpeg", headers: { "sec-websocket-key": Buffer.from("def-qual-key1234").toString("base64") } },
    fakeSock,
    Buffer.alloc(0),
  );
  const { frames } = decodeWsFrames(Buffer.concat(wsWrites.slice(1)));
  const hello = JSON.parse(frames.find((f) => f.opcode === 0x01).payload.toString("utf8"));
  assert.equal(hello.quality, "sd");
  assert.equal(hello.fpsMode, 30);
  assert.equal(hub.stats().defaultQuality, "sd");

  // 3. docker-entrypoint.sh declarative config file allowlist + anti-injection + precedence (-e > config > auto)
  const pwnFile = join(tmp, "pwned");
  const cfgFile = join(tmp, "config.env");
  writeFileSync(
    cfgFile,
    [
      "# Safe declarative config",
      "CLOUDDIVE_FPS=30",
      "CLOUDDIVE_QUALITY=sd",
      "CLOUDDIVE_AGENT_POLICY=visual-browser",
      "TZ=Asia/Tokyo",
      `CLOUDDIVE_START_URL="https://example.com/$(touch ${pwnFile})"`,
      `PATH=/tmp/evil`,
      `LD_PRELOAD=/tmp/evil.so`,
      `CLOUDDIVE_BOOT_BIN=/bin/evil`,
      `$(touch ${pwnFile})`,
    ].join("\n") + "\n",
  );
  const capEnv = join(tmp, "cfg-boot.env");
  const fakeBoot = join(tmp, "cfg-boot.sh");
  writeFileSync(
    fakeBoot,
    `#!/usr/bin/env bash
printf 'FPS=%s\\nQUALITY=%s\\nPOLICY=%s\\nTZ=%s\\nLD_PRELOAD=%s\\nSTART_URL=%s\\n' \\
  "\${CLOUDDIVE_FPS:-}" "\${CLOUDDIVE_QUALITY:-}" "\${CLOUDDIVE_AGENT_POLICY:-}" \\
  "\${TZ:-}" "\${LD_PRELOAD:-}" "\${CLOUDDIVE_START_URL:-}" > "${capEnv}"
`,
  );
  chmodSync(fakeBoot, 0o755);

  const mockPort = await getFreePort();
  const mockSrv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, viewerPath: "/viewer/index.html?ticket=v1.cfg" }));
  });
  await new Promise((r) => mockSrv.listen(mockPort, "127.0.0.1", r));
  t.after(() => mockSrv.close());

  const cfgRes = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(mockPort),
      CLOUDDIVE_WORKSPACE: workDir,
      CLOUDDIVE_TOKEN_DIR: join(tmp, "cfg-tok"),
      CLOUDDIVE_STATE_DIR: join(tmp, "cfg-st"),
      CLOUDDIVE_BOOT_BIN: fakeBoot,
      CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
      CLOUDDIVE_CONFIG_FILE: cfgFile,
      CLOUDDIVE_QUALITY: "ultra", // explicit -e MUST beat config.env's sd
      CLOUDDIVE_ENTRYPOINT_DETECT_CPUS: "4",
      CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB: "8192",
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  });
  assert.equal(existsSync(pwnFile), false, "config.env parser must NEVER execute shell command substitution");
  assert.match(cfgRes.stderr, /ignoring disallowed key 'PATH'/);
  assert.match(cfgRes.stderr, /ignoring disallowed key 'LD_PRELOAD'/);
  assert.match(cfgRes.stderr, /ignoring disallowed key 'CLOUDDIVE_BOOT_BIN'/);
  const capText = readFileSync(capEnv, "utf8");
  assert.match(capText, /^FPS=30$/m);
  assert.match(capText, /^QUALITY=ultra$/m, "Explicit -e CLOUDDIVE_QUALITY must win over config.env");
  assert.match(capText, /^POLICY=visual-browser$/m);
  assert.match(capText, /^TZ=Asia\/Tokyo$/m);
  assert.match(capText, /^LD_PRELOAD=$/m);

  // 4. deploy.sh supports --name, --resolution, --fps, --quality, --policy, --bitrate, --config-file
  const envMulti = join(tmp, "desk2.env");
  const dRes = spawnSync(
    "bash",
    [
      DEPLOY_SCRIPT, "up", "--init-only",
      "--name", "desk2",
      "--port", "18877",
      "--resolution", "1600x900",
      "--fps", "30",
      "--quality", "ultra",
      "--policy", "visual-browser",
      "--bitrate", "2800",
      "--config-file", cfgFile,
      "--env-file", envMulti,
    ],
    { encoding: "utf8" },
  );
  assert.equal(dRes.status, 0, dRes.stderr);
  const dContent = readFileSync(envMulti, "utf8");
  assert.match(dContent, /^CLOUDDIVE_CONTAINER_NAME=desk2$/m);
  assert.match(dContent, /^CLOUDDIVE_PORT=18877$/m);
  assert.match(dContent, /^CLOUDDIVE_RESOLUTION=1600x900$/m);
  assert.match(dContent, /^CLOUDDIVE_FPS=30$/m);
  assert.match(dContent, /^CLOUDDIVE_QUALITY=ultra$/m);
  assert.match(dContent, /^CLOUDDIVE_AGENT_POLICY=visual-browser$/m);
  assert.match(dContent, /^CLOUDDIVE_MAX_BITRATE_KBPS=2800$/m);
  assert.match(dContent, /^CLOUDDIVE_CONFIG_FILE=/m);
});

test("Zero-downtime API token hot rotation: POST /auth/rotate-token, SIGHUP, active WS/SSE eviction, docker-rotate-token.sh, deploy.sh rotate-token & restart anti-rollback", async (t) => {
  const tmp = makeTempDir(t, "cd-rotate-");
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  const tokenDir = join(tmp, "token-dir");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, "ready"), "");

  const port = await getFreePort();
  const token1 = "initial-rotate-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_API_TOKEN: token1,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let srvLogs = "";
  child.stdout.on("data", (d) => (srvLogs += d.toString()));
  child.stderr.on("data", (d) => (srvLogs += d.toString()));
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });
  writeFileSync(join(stateDir, "server.pid"), `${child.pid}\n`);

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${base}/health`)).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 60));
  }

  // Mint ticket + session cookie under token1
  const tk1 = await fetch(`${base}/viewer-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token1}` },
  }).then((r) => r.json());
  assert.equal(tk1.ok, true);
  const ex1 = await fetch(`${base}/?ticket=${encodeURIComponent(tk1.ticket)}`, { redirect: "manual" });
  assert.equal(ex1.status, 302);
  const cookie1 = (ex1.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookie1.startsWith("clouddive_viewer="));

  // Verify Cookie-only POST /auth/rotate-token is REJECTED with 401 (Bearer-only anti-CSRF!)
  const cookieRotate = await fetch(`${base}/auth/rotate-token`, {
    method: "POST",
    headers: { cookie: cookie1, origin: base, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(cookieRotate.status, 401, "Cookie-only POST /auth/rotate-token must return 401");

  // Open an active SSE /viewer/events stream AND an active WS /viewer/input connection under cookie1
  const { closed: sseClosed } = await new Promise((resolveReady, rejectReady) => {
    const req = createConnection({ host: "127.0.0.1", port });
    let ready = false;
    let buf = "";
    let closeResolve;
    const closedPromise = new Promise((r) => { closeResolve = r; });
    req.on("error", (err) => { if (!ready) rejectReady(err); else closeResolve(true); });
    req.on("close", () => closeResolve(true));
    req.on("end", () => closeResolve(true));
    req.on("connect", () => {
      req.write(`GET /viewer/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie1}\r\n\r\n`);
    });
    req.on("data", (d) => {
      if (!ready) {
        buf += d.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          ready = true;
          assert.ok(buf.startsWith("HTTP/1.1 200"));
          resolveReady({ closed: closedPromise });
        }
      }
    });
  });
  const { closed: wsInputClosed } = await new Promise((resolveReady, rejectReady) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let buf = "";
    let upgraded = false;
    let closeResolve;
    const closedPromise = new Promise((r) => { closeResolve = r; });
    sock.on("error", (err) => { if (!upgraded) rejectReady(err); else closeResolve(true); });
    sock.on("close", () => closeResolve(true));
    sock.on("end", () => closeResolve(true));
    sock.on("connect", () => {
      const key = Buffer.from("rot-ws-input1234").toString("base64");
      sock.write(
        `GET /viewer/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie1}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    sock.on("data", (d) => {
      if (!upgraded) {
        buf += d.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          upgraded = true;
          assert.ok(buf.startsWith("HTTP/1.1 101"));
          resolveReady({ closed: closedPromise });
        }
      }
    });
  });
  await new Promise((r) => setTimeout(r, 80));

  // Rotate via Bearer POST /auth/rotate-token (auto-generate 48-char hex)
  const rot1Resp = await fetch(`${base}/auth/rotate-token`, {
    method: "POST",
    headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(rot1Resp.status, 200);
  const rot1 = await rot1Resp.json();
  assert.equal(rot1.ok, true);
  assert.equal(rot1.tokenEpoch, 2);
  assert.match(rot1.newToken, /^[0-9a-f]{48}$/);
  assert.notEqual(rot1.newToken, token1);
  assert.match(rot1.viewerPath, /^\/viewer\/index\.html\?ticket=/);
  assert.equal(srvLogs.includes(rot1.newToken), false, "newToken must NEVER appear in server logs");

  // Active SSE and WS connections MUST be forcibly closed immediately on rotation
  const [sseDidClose, wsDidClose] = await Promise.all([
    Promise.race([sseClosed, new Promise((r) => setTimeout(() => r(false), 1500))]),
    Promise.race([wsInputClosed, new Promise((r) => setTimeout(() => r(false), 1500))]),
  ]);
  assert.equal(sseDidClose, true, "Active SSE stream must be terminated on token rotation");
  assert.equal(wsDidClose, true, "Active WS /viewer/input must be terminated on token rotation");

  // Old Bearer token, old ?ticket=, and old Cookie MUST all immediately fail with 401
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: `Bearer ${token1}` } })).status, 401);
  assert.equal((await fetch(`${base}/viewer/state`, { headers: { "x-clouddive-ticket": tk1.ticket } })).status, 401);
  assert.equal((await fetch(`${base}/viewer/state`, { headers: { cookie: cookie1 } })).status, 401);

  // New Bearer token and new viewerPath ticket immediately succeed
  const st2 = await fetch(`${base}/status`, { headers: { authorization: `Bearer ${rot1.newToken}` } });
  assert.equal(st2.status, 200);
  assert.equal((await st2.json()).tokenEpoch, 2);

  // Persisted 0600 files & token-meta.json recorded rotatedFromEnvHash = sha256(token1)
  assert.equal(statSync(join(tokenDir, "api-token")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(tokenDir, "api-token"), "utf8").trim(), rot1.newToken);
  const meta1 = JSON.parse(readFileSync(join(tokenDir, "token-meta.json"), "utf8"));
  assert.equal(meta1.rotatedFromEnvHash, createHash("sha256").update(token1).digest("hex"));

  // SIGHUP refuses world-readable active-token (0644)
  const insecureTok = "insecure-perm-token-0123456789abcdef";
  writeFileSync(join(tokenDir, "active-token"), `${insecureTok}\n`, { mode: 0o644 });
  chmodSync(join(tokenDir, "active-token"), 0o644);
  child.kill("SIGHUP");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: `Bearer ${insecureTok}` } })).status, 401);
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: `Bearer ${rot1.newToken}` } })).status, 200);

  // docker-rotate-token.sh rotates via SIGHUP, verifies /viewer-ticket, hides raw token by default
  const token3 = "script-rotated-token-0123456789abcdef";
  const shRot = await execFileAsync("bash", [ROTATE_SCRIPT, "--set", token3, "--url", "https://desk.example.com"], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_WORKSPACE: workDir,
    },
    encoding: "utf8",
  });
  assert.equal(shRot.stdout.includes(token3), false, "docker-rotate-token.sh must hide plaintext token without --show");
  assert.match(shRot.stdout, /https:\/\/desk\.example\.com\/viewer\/index\.html\?ticket=/);
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: `Bearer ${rot1.newToken}` } })).status, 401);
  const st3 = await fetch(`${base}/status`, { headers: { authorization: `Bearer ${token3}` } });
  assert.equal(st3.status, 200);
  assert.equal((await st3.json()).tokenEpoch, 3);

  // docker/deploy.sh rotate-token syncs 0600 .env & prints raw token ONLY with --show
  const deployEnv = join(tmp, "deploy.env");
  writeFileSync(deployEnv, `CLOUDDIVE_API_TOKEN=${token3}\nCLOUDDIVE_PORT=${port}\n`, { mode: 0o600 });
  const depRot = await execFileAsync("bash", [DEPLOY_SCRIPT, "rotate-token", "--env-file", deployEnv], {
    env: { PATH: process.env.PATH },
    encoding: "utf8",
  });
  const token4 = readFileSync(deployEnv, "utf8").match(/^CLOUDDIVE_API_TOKEN=([0-9a-f]+)$/m)?.[1];
  assert.ok(token4 && token4.length === 48);
  assert.equal(depRot.stdout.includes(token4), false, "deploy.sh rotate-token must hide raw token without --show");
  assert.match(depRot.stdout, /Viewer \(30 min\):/);
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: `Bearer ${token3}` } })).status, 401);
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: `Bearer ${token4}` } })).status, 200);

  // Restart anti-rollback protection in docker-entrypoint.sh
  const rbDir = join(tmp, "rollback");
  const rbTokDir = join(rbDir, "tok");
  const rbCap = join(rbDir, "boot.token");
  mkdirSync(rbDir, { recursive: true });
  const rbBoot = join(rbDir, "boot.sh");
  writeFileSync(rbBoot, `#!/usr/bin/env bash\nprintf '%s' "$CLOUDDIVE_API_TOKEN" > "${rbCap}"\n`);
  chmodSync(rbBoot, 0o755);

  const mockPort = await getFreePort();
  const mockSrv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, viewerPath: "/viewer/index.html?ticket=v1.rb" }));
  });
  await new Promise((r) => mockSrv.listen(mockPort, "127.0.0.1", r));
  t.after(() => mockSrv.close());

  const oldEnvKey = "original-env-token-0123456789abcdef";
  const rotatedKey = "rotated-persisted-key-0123456789abcd";
  const brandNewEnvKey = "brand-new-override-key-9876543210fed";
  const rbBaseEnv = {
    PATH: process.env.PATH,
    CLOUDDIVE_PORT: String(mockPort),
    CLOUDDIVE_WORKSPACE: workDir,
    CLOUDDIVE_TOKEN_DIR: rbTokDir,
    CLOUDDIVE_STATE_DIR: join(rbDir, "st"),
    CLOUDDIVE_BOOT_BIN: rbBoot,
    CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
    CLOUDDIVE_ENTRYPOINT_DETECT_CPUS: "4",
    CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB: "8192",
    CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
  };

  // Boot 1 with oldEnvKey
  await execFileAsync("bash", [ENTRYPOINT_SCRIPT], { env: { ...rbBaseEnv, CLOUDDIVE_API_TOKEN: oldEnvKey }, encoding: "utf8" });
  assert.equal(readFileSync(rbCap, "utf8"), oldEnvKey);

  // Simulate online rotation having persisted rotatedKey & rotatedFromEnvHash=sha256(oldEnvKey)
  writeFileSync(join(rbTokDir, "api-token"), `${rotatedKey}\n`, { mode: 0o600 });
  writeFileSync(join(rbTokDir, "active-token"), `${rotatedKey}\n`, { mode: 0o600 });
  writeFileSync(
    join(rbTokDir, "token-meta.json"),
    JSON.stringify({ rotatedAt: "2027-01-01T00:00:00Z", rotatedFromEnvHash: createHash("sha256").update(oldEnvKey).digest("hex"), source: "api" }),
    { mode: 0o600 },
  );

  // Boot 2 (docker restart with SAME oldEnvKey) -> MUST keep rotatedKey!
  const rb2 = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], { env: { ...rbBaseEnv, CLOUDDIVE_API_TOKEN: oldEnvKey }, encoding: "utf8" });
  assert.equal(readFileSync(rbCap, "utf8"), rotatedKey, "Restart with rotated-out env token must preserve rotated key");
  assert.match(rb2.stdout, /preserving previously rotated API token/);
  assert.match(rb2.stdout, /token=rotated-persisted/);

  // Boot 3 (recreate with brandNewEnvKey) -> MUST adopt brandNewEnvKey!
  const rb3 = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], { env: { ...rbBaseEnv, CLOUDDIVE_API_TOKEN: brandNewEnvKey }, encoding: "utf8" });
  assert.equal(readFileSync(rbCap, "utf8"), brandNewEnvKey, "Brand new CLOUDDIVE_API_TOKEN env must override rotated key");
  assert.match(rb3.stdout, /token=env/);
});

test("docker-viewer.sh prefers rotated active-token over stale container CLOUDDIVE_API_TOKEN env", async (t) => {
  const tmp = makeTempDir(t, "cd-viewer-rotated-");
  const tokenDir = join(tmp, "var-lib-clouddive");
  mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  const staleEnvToken = "stale-env-token-before-rotate-0001";
  const rotatedToken = "rotated-active-token-after-rotate-9999";
  writeFileSync(join(tokenDir, "active-token"), `${rotatedToken}\n`, { mode: 0o600 });
  writeFileSync(join(tokenDir, "api-token"), `${rotatedToken}\n`, { mode: 0o600 });

  let seenAuth = "";
  const srv = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/viewer-ticket") {
      seenAuth = String(req.headers.authorization || "");
      if (seenAuth !== `Bearer ${rotatedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, viewerPath: "/viewer/index.html?ticket=v1.9999999999999.fresh" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const port = srv.address().port;

  // Simulate `docker exec clouddive clouddive-viewer` when container still carries stale CLOUDDIVE_API_TOKEN env
  const out = await execFileAsync("bash", [VIEWER_SCRIPT, "--url", "https://desk.example.com"], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_API_TOKEN: staleEnvToken,
    },
    encoding: "utf8",
  });
  assert.equal(seenAuth, `Bearer ${rotatedToken}`, "docker-viewer.sh must use rotated active-token instead of stale env token");
  assert.equal(out.stdout.trim(), "https://desk.example.com/viewer/index.html?ticket=v1.9999999999999.fresh");
});
