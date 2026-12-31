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
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  parseDesktopSleepSetting,
  parseProfileSetting,
  resolveDesktopEnv,
  resolveDesktopSleepMs,
  toPublicDesktopEnvMeta,
} from "../runtime/desktop-env.mjs";
import { parseResolutionSpec } from "../runtime/resolution.mjs";
import { createStreamHub, resolveAdaptiveH264Fps, resolveEffectiveH264Fps } from "../runtime/stream.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RUNTIME_DIR = join(ROOT, "runtime");
const SERVER_SCRIPT = join(RUNTIME_DIR, "server.mjs");
const DESKTOP_ENV_SCRIPT = join(RUNTIME_DIR, "desktop-env.mjs");
const RESOLUTION_SCRIPT = join(RUNTIME_DIR, "resolution.mjs");
const SESSION_SCRIPT = join(RUNTIME_DIR, "desktop-session.sh");
const ENTRYPOINT_SCRIPT = join(RUNTIME_DIR, "docker-entrypoint.sh");
const VIEWER_SCRIPT = join(RUNTIME_DIR, "docker-viewer.sh");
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
  assert.match(c4, /^CLOUDDIVE_PORT=19966$/m);
  assert.match(c4, /^CLOUDDIVE_PUBLIC_URL=https:\/\/desk\.example\.com$/m);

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
  assert.ok(ghYml.includes("test -x /usr/local/bin/clouddive-entrypoint"));
  assert.ok(ghYml.includes("test -x /usr/local/bin/clouddive-viewer"));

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
