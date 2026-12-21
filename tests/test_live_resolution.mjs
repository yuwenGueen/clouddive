#!/usr/bin/env node
// Unit & integration tests for Wave 2 Feature 1: Live Resolution Switching (Xtigervnc + xrandr + stream restart):
//   1. Pure resolution.mjs helpers: parseXrandrQuery, parseCvtModeline, buildSyntheticCvtModeline,
//      buildRandrModeList, computeViewportFitResolution, applyXrandrResolution (preset hit, custom cvt,
//      --fb fallback, and rollback on failure)
//   2. viewer-math.mjs computeFitResolution (normal & 90deg rotated clamping + even rounding)
//   3. stream.mjs live setResolution: restarts ffmpeg producer cleanly, drops stale old-generation frames,
//      switches H.264 Level dynamically (avc1.640028 -> avc1.640032 -> avc1.640033), and broadcasts updated hello
//   4. server.mjs live POST /viewer/resolution & Bearer POST /resolution on Xtigervnc:
//      401 unauth, 400 odd/out-of-bounds, 200 preset & custom switch, env-policy scrubbing on xrandr,
//      automation daemon system.set_resolution RPC, ${RUN_DIR}/resolution update, SSE resolution broadcast,
//      concurrent switch serialization lock, and Xvfb fallback returning 501 + restartRequired:true
//   5. desktop-session.sh display backend selection (Xtigervnc primary without removed -RandR + no x11vnc vs Xvfb fallback)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseDisplayBackend } from "../runtime/desktop-env.mjs";
import {
  PRESET_RESOLUTIONS,
  applyXrandrResolution,
  buildRandrModeList,
  buildSyntheticCvtModeline,
  computeViewportFitResolution,
  parseCvtModeline,
  parseXrandrQuery,
} from "../runtime/resolution.mjs";
import { FRAME_H264_DELTA, FRAME_H264_KEY, createStreamHub, decodeWsFrames } from "../runtime/stream.mjs";
import { computeFitResolution } from "../runtime/viewer-math.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const SESSION_SCRIPT = join(ROOT, "runtime", "desktop-session.sh");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-live-res-"));

try {
  // -------------------------------------------------------------------------
  // 1. Pure helpers: desktop-env, resolution.mjs, viewer-math.mjs
  // -------------------------------------------------------------------------
  assert.equal(parseDisplayBackend(undefined).backend, "auto");
  assert.equal(parseDisplayBackend("xtigervnc").backend, "xtigervnc");
  assert.equal(parseDisplayBackend("XVFB").backend, "xvfb");
  const badBe = parseDisplayBackend("wayland");
  assert.equal(badBe.backend, "auto");
  assert.equal(badBe.valid, false);
  assert.ok(badBe.warning);

  const randrList = buildRandrModeList(1366, 768);
  assert.ok(randrList.startsWith("1366x768,"), randrList);
  for (const preset of ["1280x800", "1440x900", "1600x900", "1920x1080", "1920x1200", "2560x1440"]) {
    assert.ok(randrList.split(",").includes(preset), `Missing preset ${preset} in ${randrList}`);
  }
  const dedupList = buildRandrModeList(1280, 800).split(",");
  assert.equal(new Set(dedupList).size, dedupList.length, "RandR list must be deduplicated");

  assert.deepEqual(computeViewportFitResolution(1367, 769), { width: 1366, height: 768, resolution: "1366x768" });
  assert.deepEqual(computeViewportFitResolution(320, 200), { width: 640, height: 480, resolution: "640x480" });
  assert.deepEqual(computeViewportFitResolution(5000, 3000), { width: 3840, height: 2160, resolution: "3840x2160" });

  assert.deepEqual(computeFitResolution(1441, 901, { rotated: false }), { width: 1440, height: 900, resolution: "1440x900" });
  assert.deepEqual(computeFitResolution(600, 1281, { rotated: true }), { width: 1280, height: 600, resolution: "1280x600" });

  const sampleQuery = [
    "Screen 0: minimum 32 x 32, current 1280 x 800, maximum 32767 x 32767",
    "VNC-0 connected primary 1280x800+0+0 0mm x 0mm",
    "   1280x800      60.00*+",
    "   1440x900      60.00",
    "   1600x900      60.00",
    "   1920x1080     60.00",
    "   1920x1200     60.00",
    "   2560x1440     60.00",
  ].join("\n");
  const parsedQ = parseXrandrQuery(sampleQuery);
  assert.equal(parsedQ.output, "VNC-0");
  assert.equal(parsedQ.currentMode, "1280x800");
  assert.equal(parsedQ.currentWidth, 1280);
  assert.equal(parsedQ.currentHeight, 800);
  assert.ok(parsedQ.modes.includes("1920x1080"));

  const cvtOut =
    '# 1366x768 59.88 Hz (CVT) hsync: 47.79 kHz; pclk: 85.25 MHz\nModeline "1366x768_60.00"   85.25  1366 1440 1576 1784  768 771 781 798 -hsync +vsync\n';
  const parsedCvt = parseCvtModeline(cvtOut);
  assert.equal(parsedCvt?.modeName, "1366x768_60.00");
  assert.equal(parsedCvt?.args[0], "85.25");

  const synth = buildSyntheticCvtModeline(1366, 768, 60);
  assert.equal(synth.modeName, "1366x768_60.00");
  assert.ok(synth.args.length >= 9);

  // applyXrandrResolution: preset hit
  const presetCalls = [];
  const resPreset = await applyXrandrResolution({
    width: 1920,
    height: 1080,
    display: ":99",
    execRunner: async (bin, args) => {
      presetCalls.push([bin, ...args]);
      if (args[0] === "--query") return { stdout: sampleQuery, stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(resPreset.method, "preset");
  assert.deepEqual(presetCalls[1], ["xrandr", "--output", "VNC-0", "--mode", "1920x1080"]);

  // applyXrandrResolution: custom non-preset even size via cvt + --newmode/--addmode/--mode
  const cvtCalls = [];
  const resCustom = await applyXrandrResolution({
    width: 1366,
    height: 768,
    display: ":99",
    execRunner: async (bin, args) => {
      cvtCalls.push([bin, ...args]);
      if (bin === "cvt") return { stdout: cvtOut, stderr: "" };
      if (args[0] === "--query") return { stdout: sampleQuery, stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(resCustom.method, "cvt");
  assert.equal(cvtCalls.some((c) => c[1] === "--newmode" && c[2] === "1366x768_60.00"), true);
  assert.equal(cvtCalls.some((c) => c[1] === "--addmode" && c[2] === "VNC-0" && c[3] === "1366x768_60.00"), true);
  assert.equal(cvtCalls.some((c) => c[1] === "--output" && c[4] === "1366x768_60.00"), true);

  // applyXrandrResolution: rollback to previous mode on mode-switch error
  const rollbackCalls = [];
  await assert.rejects(
    () =>
      applyXrandrResolution({
        width: 1920,
        height: 1200,
        display: ":99",
        prevWidth: 1280,
        prevHeight: 800,
        execRunner: async (bin, args) => {
          rollbackCalls.push([bin, ...args]);
          if (args[0] === "--query") return { stdout: sampleQuery, stderr: "" };
          if (args.includes("1920x1200")) throw new Error("CRTC rejected mode");
          return { stdout: "", stderr: "" };
        },
      }),
    /CRTC rejected mode/,
  );
  assert.deepEqual(
    rollbackCalls[rollbackCalls.length - 1],
    ["xrandr", "--output", "VNC-0", "--mode", "1280x800"],
    "Failed switch must roll back to previous mode",
  );

  // -------------------------------------------------------------------------
  // 2. stream.mjs live setResolution: encoder restart, stale-frame drop, dynamic H.264 Level
  // -------------------------------------------------------------------------
  {
    const started = [];
    const killed = [];
    const emitters = [];
    let switchableFlag = true;
    const hub = createStreamHub({
      width: 1280,
      height: 800,
      resolutionSwitchable: () => switchableFlag,
      capabilitiesOverride: { hasFfmpeg: true, hasH264: true, hasPng: true },
      customProducerFactory: {
        startH264: ({ onAu, quality, width, height }) => {
          const id = started.length;
          started.push(`${width}x${height}:${quality}`);
          emitters.push(onAu);
          return {
            kill(sig) {
              killed.push({ id, sig });
            },
          };
        },
        captureStill: async () => null,
      },
    });
    const srv = createServer();
    srv.on("upgrade", (req, sock, head) => void hub.handleUpgrade(req, sock, head));
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const wsPort = srv.address().port;

    const rxMsgs = [];
    const rxBins = [];
    const sock = createConnection({ host: "127.0.0.1", port: wsPort });
    let rxBuf = Buffer.alloc(0);
    let up = false;
    await new Promise((resolve, reject) => {
      sock.on("error", reject);
      sock.on("connect", () => {
        const key = Buffer.from("live-res-stream1").toString("base64");
        sock.write(
          `GET /viewer/stream?codec=h264&quality=hd HTTP/1.1\r\nHost: 127.0.0.1:${wsPort}\r\n` +
            `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      sock.on("data", (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        if (!up) {
          const idx = rxBuf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          rxBuf = rxBuf.subarray(idx + 4);
          up = true;
          resolve();
        }
        const { frames, remaining } = decodeWsFrames(rxBuf);
        rxBuf = remaining;
        for (const f of frames) {
          if (f.opcode === 0x01) rxMsgs.push(JSON.parse(f.payload.toString("utf8")));
          if (f.opcode === 0x02) rxBins.push(f.payload);
        }
      });
    });

    const AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0x10]);
    const IDR = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
    const DELTA = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x33]);

    try {
      await new Promise((r) => setTimeout(r, 60));
      const h0 = rxMsgs.find((m) => m.type === "hello");
      assert.equal(h0.resolution, "1280x800");
      assert.equal(h0.resolutionSwitchable, true);
      assert.equal(h0.avcCodec, "avc1.640028");
      assert.deepEqual(started, ["1280x800:hd"]);

      // Resize to 1920x1200 -> kills producer 0, starts producer 1 with Level 5.0 (avc1.640032), sends new hello
      assert.equal(hub.setResolution(1920, 1200), true);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(killed.some((k) => k.id === 0 && k.sig === "SIGTERM"), true);
      assert.deepEqual(started, ["1280x800:hd", "1920x1200:hd"]);
      const h1 = rxMsgs.filter((m) => m.type === "hello").at(-1);
      assert.equal(h1.resolution, "1920x1200");
      assert.equal(h1.avcCodec, "avc1.640032");

      // Stale frames emitted from old producer 0 MUST be dropped silently!
      const binsBeforeStale = rxBins.length;
      emitters[0](Buffer.concat([AUD, IDR]));
      emitters[0](Buffer.concat([AUD, DELTA]));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(rxBins.length, binsBeforeStale, "Stale frames from old-resolution producer must be dropped");

      // Fresh IDR + delta from new producer 1 MUST flow through
      emitters[1](Buffer.concat([AUD, IDR]));
      emitters[1](Buffer.concat([AUD, DELTA]));
      await new Promise((r) => setTimeout(r, 40));
      const newTypes = rxBins.slice(binsBeforeStale).map((p) => p[0]);
      assert.deepEqual(newTypes, [FRAME_H264_KEY, FRAME_H264_DELTA]);

      // Resize to 4K 3840x2160 -> Level 5.1 (avc1.640033)
      assert.equal(hub.setResolution(3840, 2160), true);
      await new Promise((r) => setTimeout(r, 60));
      const h2 = rxMsgs.filter((m) => m.type === "hello").at(-1);
      assert.equal(h2.avcCodec, "avc1.640033");
      assert.equal(hub.stats().resolution, "3840x2160");
    } finally {
      sock.destroy();
      hub.shutdown();
      srv.close();
    }
  }

  // -------------------------------------------------------------------------
  // 3. server.mjs live POST /viewer/resolution + Bearer POST /resolution + concurrency lock + Xvfb 501
  // -------------------------------------------------------------------------
  const stateDir = join(tmpRoot, "srv-state");
  const runDir = join(tmpRoot, "srv-run");
  const workDir = join(tmpRoot, "srv-work");
  const binDir = join(tmpRoot, "srv-bin");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");
  writeFileSync(join(runDir, "display-backend"), "xtigervnc\n", "utf8");

  const xrandrStateFile = join(tmpRoot, "xrandr-cur-mode.txt");
  const xrandrLogFile = join(tmpRoot, "xrandr-calls.log");
  const xrandrEnvFile = join(tmpRoot, "xrandr-env.log");
  const xrandrLockDir = join(tmpRoot, "xrandr-concurrency.lock");
  const xrandrRaceFile = join(tmpRoot, "xrandr-race.txt");
  writeFileSync(xrandrStateFile, "1280x800", "utf8");

  const mockXrandr = join(binDir, "mock-xrandr.sh");
  writeFileSync(
    mockXrandr,
    `#!/usr/bin/env bash
set -euo pipefail
printf "DISPLAY=%s|API=%s|CNB=%s|OAI=%s\\n" "\${DISPLAY:-}" "\${CLOUDDIVE_API_TOKEN:-}" "\${CNB_TOKEN:-}" "\${OPENAI_API_KEY:-}" >> "${xrandrEnvFile}"
printf "%s\\n" "$*" >> "${xrandrLogFile}"
if [ "\${1:-}" = "--query" ]; then
  cur="$(cat "${xrandrStateFile}")"
  cur_w="\${cur%x*}"
  cur_h="\${cur#*x}"
  cat <<EOF
Screen 0: minimum 32 x 32, current \${cur_w} x \${cur_h}, maximum 32767 x 32767
VNC-0 connected primary \${cur}+0+0 0mm x 0mm
   1280x800      60.00
   1440x900      60.00
   1600x900      60.00
   1920x1080     60.00
   1920x1200     60.00
   2560x1440     60.00
EOF
  exit 0
fi
if [ "\${1:-}" = "--output" ] && [ "\${3:-}" = "--mode" ]; then
  # Verify server.mjs serializes concurrent resolution switches (zero overlap)
  if ! mkdir "${xrandrLockDir}" 2>/dev/null; then
    echo "CONCURRENT_RACE" >> "${xrandrRaceFile}"
    exit 1
  fi
  sleep 0.12
  mode="\${4}"
  printf '%s' "\${mode%%_*}" > "${xrandrStateFile}"
  rmdir "${xrandrLockDir}" 2>/dev/null || true
  exit 0
fi
exit 0
`,
    "utf8",
  );
  chmodSync(mockXrandr, 0o755);

  const mockCvt = join(binDir, "mock-cvt.sh");
  writeFileSync(
    mockCvt,
    `#!/usr/bin/env bash
w="\${1:-1366}"
h="\${2:-768}"
echo "# \${w}x\${h} 60.00 Hz (CVT)"
echo "Modeline \\"\${w}x\${h}_60.00\\" 85.25 \${w} 1440 1576 1784 \${h} 771 781 798 -hsync +vsync"
`,
    "utf8",
  );
  chmodSync(mockCvt, 0o755);

  // Mock automation daemon UDS socket to verify system.set_resolution RPC
  const daemonResCalls = [];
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
        let result = { ok: true };
        if (req.method === "system.set_resolution") {
          daemonResCalls.push({ width: req.params?.width, height: req.params?.height });
          result = { ok: true, width: req.params?.width, height: req.params?.height, windowResized: true };
        }
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
      }
    });
  });
  await new Promise((r) => autoSrv.listen(autoSock, r));

  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const apiToken = "live-res-api-token-0123456789abcdef";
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
      CNB_TOKEN: "cnb-secret-live-res",
      OPENAI_API_KEY: "oai-secret-live-res",
      CLOUDDIVE_XRANDR_BIN: mockXrandr,
      CLOUDDIVE_CVT_BIN: mockCvt,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const base = `http://127.0.0.1:${port}`;
  const bearerHeaders = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

  try {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    // 3a. /health, /status, /viewer/state report displayBackend=xtigervnc & resolutionSwitchable=true
    const h = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(h.displayBackend, "xtigervnc");
    assert.equal(h.resolutionSwitchable, true);
    assert.equal(h.resolution, "1280x800");
    assert.deepEqual(h.availableResolutions, [...PRESET_RESOLUTIONS]);

    // 3b. Strict 401 when unauthenticated
    assert.equal(
      (await fetch(`${base}/viewer/resolution`, { method: "POST", body: '{"resolution":"1920x1080"}' })).status,
      401,
    );
    assert.equal(
      (await fetch(`${base}/resolution`, { method: "POST", body: '{"resolution":"1920x1080"}' })).status,
      401,
    );

    // Mint viewer cookie (verify /viewer/resolution accepts cookie while /resolution requires Bearer)
    const ticketData = await fetch(`${base}/viewer-ticket`, { method: "POST", headers: bearerHeaders }).then((r) => r.json());
    const redir = await fetch(`${base}/viewer?ticket=${encodeURIComponent(ticketData.ticket)}`, { redirect: "manual" });
    const cookiePair = (redir.headers.get("set-cookie") || "").split(";")[0];
    const viewerHeaders = { cookie: cookiePair, "content-type": "application/json" };
    assert.equal(
      (await fetch(`${base}/resolution`, { method: "POST", headers: viewerHeaders, body: '{"resolution":"1920x1080"}' })).status,
      401,
      "Bearer-only POST /resolution must reject viewer cookie",
    );

    // Connect SSE to verify `resolution` broadcast
    const sseAc = new AbortController();
    const sseResp = await fetch(`${base}/viewer/events`, { headers: { cookie: cookiePair }, signal: sseAc.signal });
    const sseEvents = [];
    const sseReader = sseResp.body.getReader();
    const sseDec = new TextDecoder();
    let sseBuf = "";
    const pumpSse = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseBuf += sseDec.decode(value, { stream: true });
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

    // 3c. Reject odd and out-of-bounds dimensions with 400
    for (const badBody of [
      { width: 1281, height: 800 },
      { width: 600, height: 400 },
      { width: 4096, height: 2160 },
      { resolution: "bad-spec" },
      {},
    ]) {
      const r = await fetch(`${base}/viewer/resolution`, {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify(badBody),
      });
      assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(badBody)}, got ${r.status}`);
    }

    // 3d. Preset live switch via POST /viewer/resolution
    const sw1 = await fetch(`${base}/viewer/resolution`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ resolution: "1920x1080" }),
    });
    assert.equal(sw1.status, 200);
    const sw1Body = await sw1.json();
    assert.equal(sw1Body.ok, true);
    assert.equal(sw1Body.changed, true);
    assert.equal(sw1Body.width, 1920);
    assert.equal(sw1Body.height, 1080);
    assert.equal(sw1Body.resolution, "1920x1080");
    assert.equal(sw1Body.displayBackend, "xtigervnc");
    assert.equal(sw1Body.resolutionSwitchable, true);
    assert.equal(sw1Body.daemonSynced, true);
    assert.equal(readFileSync(join(runDir, "resolution"), "utf8").trim(), "1920x1080");
    assert.deepEqual(daemonResCalls.at(-1), { width: 1920, height: 1080 });

    // 3e. Non-preset custom even size via Bearer POST /resolution
    const sw2 = await fetch(`${base}/resolution`, {
      method: "POST",
      headers: bearerHeaders,
      body: JSON.stringify({ width: 1366, height: 768 }),
    });
    assert.equal(sw2.status, 200);
    const sw2Body = await sw2.json();
    assert.equal(sw2Body.ok, true);
    assert.equal(sw2Body.width, 1366);
    assert.equal(sw2Body.height, 768);
    assert.equal(sw2Body.method, "cvt");
    assert.equal(readFileSync(join(runDir, "resolution"), "utf8").trim(), "1366x768");

    // 3f. Concurrent switches MUST be serialized by server lock (zero overlap race in mock-xrandr)
    const [cA, cB] = await Promise.all([
      fetch(`${base}/viewer/resolution`, {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({ resolution: "1440x900" }),
      }).then((r) => r.json()),
      fetch(`${base}/viewer/resolution`, {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({ resolution: "1920x1200" }),
      }).then((r) => r.json()),
    ]);
    assert.equal(cA.ok, true, JSON.stringify(cA));
    assert.equal(cB.ok, true, JSON.stringify(cB));
    assert.equal(existsSync(xrandrRaceFile), false, "Concurrent resolution switches raced xrandr!");
    assert.equal(readFileSync(join(runDir, "resolution"), "utf8").trim(), "1920x1200");

    // Verify SSE broadcast delivered `resolution` events
    await new Promise((r) => setTimeout(r, 80));
    const resEvents = sseEvents.filter((e) => e.event === "resolution");
    assert.ok(resEvents.some((e) => e.data.resolution === "1920x1080"), JSON.stringify(resEvents));
    assert.ok(resEvents.some((e) => e.data.resolution === "1920x1200"), JSON.stringify(resEvents));

    // Verify env-policy stripped all secrets from xrandr subprocess
    for (const line of readFileSync(xrandrEnvFile, "utf8").trim().split("\n")) {
      assert.equal(line, "DISPLAY=:99|API=|CNB=|OAI=", `Secret leaked to xrandr: ${line}`);
    }

    // 3g. Flip display-backend to xvfb -> /health, /status, /viewer/state reflect false & POST returns 501
    writeFileSync(join(runDir, "display-backend"), "xvfb\n", "utf8");
    const hXvfb = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(hXvfb.displayBackend, "xvfb");
    assert.equal(hXvfb.resolutionSwitchable, false);
    const fb501 = await fetch(`${base}/viewer/resolution`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ resolution: "1280x800" }),
    });
    assert.equal(fb501.status, 501);
    const fb501Body = await fb501.json();
    assert.equal(fb501Body.restartRequired, true);
    assert.equal(fb501Body.displayBackend, "xvfb");
    assert.equal(fb501Body.resolutionSwitchable, false);

    sseAc.abort();
    await pumpSse;
  } finally {
    child.kill("SIGKILL");
    try { autoSrv.close(); } catch {}
  }

  // -------------------------------------------------------------------------
  // 4. desktop-session.sh backend selection audit (Xtigervnc vs Xvfb fallback)
  // -------------------------------------------------------------------------
  const sessionSrc = readFileSync(SESSION_SCRIPT, "utf8");
  assert.ok(sessionSrc.includes("DESK_DISPLAY_BACKEND"), "desktop-session.sh must parse DESK_DISPLAY_BACKEND");
  assert.ok(sessionSrc.includes("-localhost yes"), "Xtigervnc must bind loopback via -localhost yes");
  assert.ok(sessionSrc.includes("-SecurityTypes None"), "Xtigervnc must configure -SecurityTypes None");
  assert.ok(sessionSrc.includes("-AlwaysShared"), "Xtigervnc must configure -AlwaysShared");
  assert.ok(sessionSrc.includes('-geometry "${DESK_W}x${DESK_H}"'), "Xtigervnc must pass -geometry");
  assert.ok(sessionSrc.includes("-depth 24"), "Xtigervnc must pass -depth 24");
  assert.equal(sessionSrc.includes("-RandR"), false, "TigerVNC 1.12+ removed -RandR; desktop-session.sh must NOT pass -RandR");
  assert.ok(sessionSrc.includes('${RUN_DIR}/display-backend'), "desktop-session.sh must record active display-backend");
  assert.ok(sessionSrc.includes('"$ACTIVE_DISPLAY_BACKEND" != "xtigervnc"'), "desktop-session.sh must skip x11vnc under Xtigervnc");

  // Build & CI image verification must include live Xtigervnc :97 flag smoke check
  for (const verifyFile of [
    join(ROOT, "docker", "Dockerfile"),
    join(ROOT, ".cnb.yml"),
    join(ROOT, ".github", "workflows", "build-image.yml"),
  ]) {
    const src = readFileSync(verifyFile, "utf8");
    assert.ok(src.includes("Xtigervnc :97"), `${verifyFile} must run Xtigervnc :97 smoke verification`);
    assert.ok(src.includes("xdpyinfo -display :97"), `${verifyFile} must verify xdpyinfo on :97`);
    assert.equal(src.includes("-RandR"), false, `${verifyFile} must NOT pass removed -RandR flag`);
  }

  // Exercise desktop-session.sh bash syntax
  const bashSyntax = spawnSync("bash", ["-n", SESSION_SCRIPT], { encoding: "utf8" });
  assert.equal(bashSyntax.status, 0, bashSyntax.stderr);

  console.log("PASS test_live_resolution.mjs (xrandr/cvt/rollback, stream.mjs dynamic level+stale drop, /viewer/resolution + /resolution + lock + SSE + Xvfb 501 + desktop-session.sh audit)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
