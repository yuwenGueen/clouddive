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
import {
  FRAME_H264_DELTA,
  FRAME_H264_KEY,
  HIGH_RES_H264_TUNING,
  MAX_STILL_PNG_BYTES,
  STILL_SETTLE_MS,
  avcCodecForQuality,
  buildH264Args,
  createStreamHub,
  decodeWsFrames,
  maxStillPngBytesFor,
  resolveH264EncodingSpec,
} from "../runtime/stream.mjs";
import { computeFitResolution, createStillLockState } from "../runtime/viewer-math.mjs";
import vm from "node:vm";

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
      assert.ok(Number.isInteger(h0.streamGen) && h0.streamGen >= 1, `Expected integer streamGen in hello: ${JSON.stringify(h0)}`);
      assert.deepEqual(started, ["1280x800:hd"]);

      // Resize to 1920x1200 -> kills producer 0, starts producer 1 with Level 5.0 (avc1.640032), bumps streamGen & sends new hello
      assert.equal(hub.setResolution(1920, 1200), true);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(killed.some((k) => k.id === 0 && k.sig === "SIGTERM"), true);
      assert.deepEqual(started, ["1280x800:hd", "1920x1200:hd"]);
      const h1 = rxMsgs.filter((m) => m.type === "hello").at(-1);
      assert.equal(h1.resolution, "1920x1200");
      assert.equal(h1.avcCodec, "avc1.640032");
      assert.ok(h1.streamGen > h0.streamGen, `streamGen must increase on setResolution (${h0.streamGen} -> ${h1.streamGen})`);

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

      // Producer quality switch must also bump streamGen monotonically
      const qText = Buffer.from(JSON.stringify({ type: "quality", quality: "ultra" }));
      const qMask = Buffer.from([1, 3, 5, 7]);
      const qMasked = Buffer.alloc(qText.length);
      for (let i = 0; i < qText.length; i++) qMasked[i] = qText[i] ^ qMask[i & 3];
      sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | qText.length]), qMask, qMasked]));
      await new Promise((r) => setTimeout(r, 60));
      const h1Ultra = rxMsgs.filter((m) => m.type === "hello").at(-1);
      assert.equal(h1Ultra.effectiveQuality, "ultra");
      assert.ok(h1Ultra.streamGen > h1.streamGen, `streamGen must increase on producer quality rebuild (${h1.streamGen} -> ${h1Ultra.streamGen})`);

      // Resize to 4K 3840x2160 -> Level 5.1 (avc1.640033) + monotonic streamGen
      assert.equal(hub.setResolution(3840, 2160), true);
      await new Promise((r) => setTimeout(r, 60));
      const h2 = rxMsgs.filter((m) => m.type === "hello").at(-1);
      assert.equal(h2.avcCodec, "avc1.640033");
      assert.ok(h2.streamGen > h1Ultra.streamGen, `streamGen must increase on 4K switch (${h1Ultra.streamGen} -> ${h2.streamGen})`);
      assert.equal(hub.stats().resolution, "3840x2160");
      assert.equal(hub.stats().streamGen, h2.streamGen);
    } finally {
      sock.destroy();
      hub.shutdown();
      srv.close();
    }
  }

  // -------------------------------------------------------------------------
  // 2b. High-resolution encoding tuning: ultrafast + bounded -threads + capped VBV/bitrate + ITU-T Level
  // -------------------------------------------------------------------------
  {
    assert.ok(HIGH_RES_H264_TUNING.hd && HIGH_RES_H264_TUNING.ultra && HIGH_RES_H264_TUNING.sd);
    assert.equal(STILL_SETTLE_MS, 350);
    assert.equal(maxStillPngBytesFor(1280, 800), MAX_STILL_PNG_BYTES);

    // <= 1280x800 must stay 100% backward-compatible
    const baseHd = resolveH264EncodingSpec("hd", 1280, 800, 20, { cpuCount: 4 });
    assert.equal(baseHd.preset, "superfast");
    assert.equal(baseHd.bitrate, "6000k");
    assert.equal(baseHd.maxrate, "8000k");
    assert.equal(baseHd.bufsize, "3600k");
    assert.equal(baseHd.level, "4.0");
    assert.equal(baseHd.avcCodec, "avc1.640028");
    assert.equal(baseHd.threads, null);
    assert.equal(buildH264Args(":99", 1280, 800, "hd", 20, { cpuCount: 4 }).includes("-threads"), false);

    // 1920x1080 (global default): SD/HD/ULTRA MUST all use Level 4.0 (never illegal Level 3.1) and high-res tuning + expanded PNG cap
    assert.ok(maxStillPngBytesFor(1920, 1080) > MAX_STILL_PNG_BYTES, "1920x1080 must expand still PNG cap beyond 1280x800 baseline");
    assert.equal(maxStillPngBytesFor(), maxStillPngBytesFor(1920, 1080));
    const sd1080 = resolveH264EncodingSpec("sd", 1920, 1080, 20, { cpuCount: 4 });
    assert.equal(sd1080.preset, "ultrafast");
    assert.equal(sd1080.threads, 2);
    assert.equal(sd1080.level, "4.0");
    assert.equal(sd1080.avcCodec, "avc1.42E028");
    assert.notEqual(sd1080.level, "3.1", "1920x1080 SD must NEVER emit illegal H.264 Level 3.1");
    assert.notEqual(sd1080.avcCodec, "avc1.42E01F");

    // 1920x1080 HD: ultrafast, -threads 2 on 4-core, 5100k / 6800k / 3400k, Level 4.0
    const hd1080 = resolveH264EncodingSpec("hd", 1920, 1080, 20, { cpuCount: 4 });
    assert.equal(hd1080.preset, "ultrafast");
    assert.equal(hd1080.threads, 2);
    assert.equal(hd1080.bitrate, "5100k");
    assert.equal(hd1080.maxrate, "6800k");
    assert.equal(hd1080.bufsize, "3400k");
    assert.equal(hd1080.level, "4.0");
    assert.equal(hd1080.avcCodec, "avc1.640028");

    const ultra1080 = resolveH264EncodingSpec("ultra", 1920, 1080, 20, { cpuCount: 4 });
    assert.equal(ultra1080.preset, "ultrafast");
    assert.equal(ultra1080.threads, 2);
    assert.equal(ultra1080.level, "4.0");
    assert.equal(ultra1080.avcCodec, "avc1.640028");

    // 1920x1200 HD: ultrafast, strictly Level 5.0 (avc1.640032), bounded -threads
    const hd1200 = resolveH264EncodingSpec("hd", 1920, 1200, 20, { cpuCount: 4 });
    assert.equal(hd1200.preset, "ultrafast");
    assert.equal(hd1200.threads, 2);
    assert.equal(hd1200.bitrate, "5400k");
    assert.equal(hd1200.maxrate, "7100k");
    assert.equal(hd1200.bufsize, "3600k");
    assert.equal(hd1200.level, "5.0");
    assert.equal(hd1200.avcCodec, "avc1.640032");
    const args1200 = buildH264Args(":99", 1920, 1200, "hd", 20, { cpuCount: 4 });
    assert.equal(args1200[args1200.indexOf("-preset") + 1], "ultrafast");
    assert.equal(args1200[args1200.indexOf("-threads") + 1], "2");
    assert.equal(args1200[args1200.indexOf("-level") + 1], "5.0");
    assert.equal(args1200[args1200.indexOf("-b:v") + 1], "5400k");
    assert.equal(args1200[args1200.indexOf("-maxrate") + 1], "7100k");
    assert.equal(args1200[args1200.indexOf("-bufsize") + 1], "3600k");

    // 2560x1440 (2K): HD 6800k/9000k/4500k, ULTRA <= 12000k maxrate, SD gently capped, Level 5.0/5.1
    const hd2k = resolveH264EncodingSpec("hd", 2560, 1440, 20, { cpuCount: 16 });
    assert.equal(hd2k.preset, "ultrafast");
    assert.equal(hd2k.threads, 4);
    assert.equal(hd2k.bitrate, "6800k");
    assert.equal(hd2k.maxrate, "9000k");
    assert.equal(hd2k.bufsize, "4500k");
    assert.equal(hd2k.level, "5.0");
    assert.equal(hd2k.avcCodec, "avc1.640032");
    assert.equal(avcCodecForQuality("hd", 2560, 1440, 45), "avc1.640033");

    const ultra4k = resolveH264EncodingSpec("ultra", 3840, 2160, 20, { cpuCount: 4 });
    assert.equal(ultra4k.preset, "ultrafast");
    assert.equal(ultra4k.bitrate, "9600k");
    assert.equal(ultra4k.maxrate, "12000k");
    assert.equal(ultra4k.bufsize, "6000k");
    assert.equal(ultra4k.level, "5.1");
    assert.equal(ultra4k.avcCodec, "avc1.640033");

    const sd2k = resolveH264EncodingSpec("sd", 2560, 1440, 20, { cpuCount: 4 });
    assert.equal(sd2k.preset, "ultrafast");
    assert.equal(sd2k.bitrate, "3400k");
    assert.equal(sd2k.maxrate, "4600k");
    assert.equal(sd2k.bufsize, "2300k");
    assert.equal(sd2k.avcCodec, "avc1.42E032");
  }

  // -------------------------------------------------------------------------
  // 2c. viewer.html race test: HTTP/SSE resolution arriving BEFORE WS hello must NOT rebuild
  //     active VideoDecoder for in-flight old frames, and WS hello MUST still unlock stillLock
  //     & recreate VideoDecoder even across same-Level switches (1280x800 <-> 1920x1080).
  // -------------------------------------------------------------------------
  {
    const viewerHtml = readFileSync(join(ROOT, "runtime", "viewer.html"), "utf8");
    const drawerSrc = readFileSync(join(ROOT, "runtime", "viewer-drawer.mjs"), "utf8");

    function extractFn(src, sig) {
      const start = src.indexOf(sig);
      assert.ok(start >= 0, `Missing ${sig}`);
      const parenStart = src.indexOf("(", start);
      let pDepth = 0;
      let parenEnd = -1;
      for (let i = parenStart; i < src.length; i += 1) {
        if (src[i] === "(") pDepth += 1;
        else if (src[i] === ")") {
          pDepth -= 1;
          if (pDepth === 0) {
            parenEnd = i;
            break;
          }
        }
      }
      assert.ok(parenEnd > parenStart, `Unterminated params for ${sig}`);
      const braceStart = src.indexOf("{", parenEnd);
      let depth = 0;
      for (let i = braceStart; i < src.length; i += 1) {
        if (src[i] === "{") depth += 1;
        else if (src[i] === "}") {
          depth -= 1;
          if (depth === 0) return src.slice(start, i + 1);
        }
      }
      throw new Error(`Unterminated function ${sig}`);
    }

    const applyFnSrc = extractFn(viewerHtml, "function applyDesktopResolution(nextW, nextH)");
    const ensureFnSrc = extractFn(viewerHtml, "function ensureH264Decoder(avcCodec");
    const helloFnSrc = extractFn(viewerHtml, "function handleStreamHello(msg, ws)");

    assert.equal(applyFnSrc.includes("streamCodecW"), false, "applyDesktopResolution must NOT mutate streamCodecW");
    assert.equal(applyFnSrc.includes("streamCodecH"), false, "applyDesktopResolution must NOT mutate streamCodecH");
    assert.ok(ensureFnSrc.includes("streamCodecW") && ensureFnSrc.includes("streamCodecH"), "ensureH264Decoder must use streamCodecW/streamCodecH");
    assert.equal(ensureFnSrc.includes("codedWidth: DESK_W"), false, "ensureH264Decoder must NOT configure VideoDecoder from DESK_W");

    // Verify viewer-drawer.mjs updates resolution directly from POST response without calling probeGatewayState
    const reqResFnSrc = extractFn(drawerSrc, "async function requestResolutionChange(specOrDims)");
    assert.equal(/\bprobeGatewayState\s*\??\.\s*\(|\bprobeGatewayState\s*\(/.test(reqResFnSrc), false, "requestResolutionChange must not call probeGatewayState");
    assert.equal(/\brefreshState\s*\(/.test(reqResFnSrc), false, "requestResolutionChange must not call refreshState");
    assert.ok(reqResFnSrc.includes("applyResolutionMeta(data)"), "requestResolutionChange must update local state directly via applyResolutionMeta(data)");

    // Execute the exact viewer.html functions in an isolated vm context to verify the full race flow
    const decoderConfigs = [];
    const decoderCloses = [];
    const canvasSnapshotsDrawn = [];
    let downgradeCalls = 0;
    const stillLock = createStillLockState();

    class MockVideoDecoder {
      constructor(init) {
        this.init = init;
        this.state = "unconfigured";
      }
      configure(cfg) {
        this.state = "configured";
        this.cfg = cfg;
        decoderConfigs.push({ ...cfg });
      }
      close() {
        this.state = "closed";
        decoderCloses.push(this.cfg ? `${this.cfg.codedWidth}x${this.cfg.codedHeight}` : "none");
      }
    }

    const mockVideoCanvas = { width: 1280, height: 800 };
    const mockCtx = {
      drawImage: (_img, _x, _y, w, h) => canvasSnapshotsDrawn.push(`${w}x${h}`),
    };
    const sandbox = {
      DEFAULT_DESK_W: 1280,
      DEFAULT_DESK_H: 800,
      AVC_BASELINE: "avc1.42E01F",
      DESK_W: 1280,
      DESK_H: 800,
      streamCodecW: 1280,
      streamCodecH: 800,
      lastHelloW: 0,
      lastHelloH: 0,
      lastStreamGen: 0,
      activeCodec: "connecting",
      requestedQuality: "hd",
      lastEffectiveQuality: "hd",
      lastHelloAvcCodec: "avc1.42E01F",
      resolutionSwitchable: true,
      displayBackend: "xtigervnc",
      highProfileFailed: false,
      failedH264Codecs: new Set(),
      h264CodecSupport: new Map([["avc1.640028", true], ["avc1.42E01F", true]]),
      decoder: null,
      decoderCodec: "",
      decoderDims: "",
      decoderNeedsKey: true,
      pendingStill: null,
      rendered: true,
      frameFrozen: false,
      framesInWindow: 0,
      streamWs: { id: "ws-1" },
      stillLock,
      VideoDecoder: MockVideoDecoder,
      videoCanvas: mockVideoCanvas,
      videoCtx: mockCtx,
      overlaySvg: { setAttribute() {} },
      resBadgeEl: { textContent: "", title: "", classList: { toggle() {} } },
      toolDrawerCtrl: { applyResolutionMeta() {} },
      inputTransport: { isReady: () => true },
      document: {
        documentElement: { style: { setProperty() {} } },
        createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }) }),
      },
      normalizeQualityParam: (q) => (q === "sd" || q === "ultra" ? q : "hd"),
      isH264CodecUsable: () => true,
      canUseWebCodecsH264: async () => true,
      downgradeH264Decoder: () => { downgradeCalls += 1; },
      applyViewportTransform: () => {},
      updateHud: () => {},
      report: () => {},
    };
    vm.createContext(sandbox);
    vm.runInContext(`${applyFnSrc}\n${ensureFnSrc}\n${helloFnSrc}`, sandbox);

    // Step 1: Initial WS hello at 1280x800 (avc1.640028, streamGen=2) + PNG still locks stillLock
    sandbox.handleStreamHello(
      { type: "hello", codec: "h264", quality: "hd", effectiveQuality: "hd", width: 1280, height: 800, avcCodec: "avc1.640028", stillProtocol: 2, motionEpoch: 5, streamGen: 2 },
      sandbox.streamWs,
    );
    assert.equal(decoderConfigs.length, 1);
    assert.equal(decoderConfigs[0].codedWidth, 1280);
    assert.equal(decoderConfigs[0].codedHeight, 800);
    sandbox.decoderNeedsKey = false;
    stillLock.onStillMeta({ epoch: 5, format: "png" });
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const stTicket = stillLock.beginStillDecode(pngBytes);
    assert.equal(stillLock.commitStillDecode(stTicket), true);
    assert.equal(stillLock.isLocked(), true);
    sandbox.pendingStill = { bytes: pngBytes, ticket: stTicket };

    // Step 2: HTTP/SSE resolution (1920x1080) arrives EARLY before WS hello
    const uiChanged = sandbox.applyDesktopResolution(1920, 1080);
    assert.equal(uiChanged, true);
    assert.equal(sandbox.DESK_W, 1920);
    assert.equal(sandbox.DESK_H, 1080);
    assert.equal(sandbox.streamCodecW, 1280, "HTTP/SSE must not change streamCodecW");
    assert.equal(sandbox.streamCodecH, 800, "HTTP/SSE must not change streamCodecH");
    assert.equal(canvasSnapshotsDrawn.at(-1), "1920x1080", "Previous frame must be preserved across canvas resize without blanking");

    // Step 3: Trailing old 1280x800 H.264 delta arrives on WS -> ensureH264Decoder MUST NOT rebuild decoder
    sandbox.ensureH264Decoder(sandbox.lastHelloAvcCodec);
    assert.equal(decoderConfigs.length, 1, "In-flight old-resolution frame must NOT trigger premature VideoDecoder rebuild");
    assert.equal(decoderCloses.length, 0);
    assert.equal(downgradeCalls, 0);

    // Step 4: WS hello arrives (1920x1080, SAME Level avc1.640028, streamGen=3)
    // Even though applyDesktopResolution(1920, 1080) now returns false and avcCodec is unchanged,
    // streamReset MUST be true -> unlock stillLock, clear pendingStill, set decoderNeedsKey, rebuild decoder at 1920x1080!
    sandbox.handleStreamHello(
      { type: "hello", codec: "h264", quality: "hd", effectiveQuality: "hd", width: 1920, height: 1080, avcCodec: "avc1.640028", stillProtocol: 2, motionEpoch: 6, streamGen: 3 },
      sandbox.streamWs,
    );
    assert.equal(sandbox.streamCodecW, 1920);
    assert.equal(sandbox.streamCodecH, 1080);
    assert.equal(sandbox.lastStreamGen, 3);
    assert.equal(stillLock.isLocked(), false, "WS hello must reliably unlock stillLock on same-Level resolution switch");
    assert.equal(sandbox.pendingStill, null, "WS hello must clear pendingStill");
    assert.equal(sandbox.decoderNeedsKey, true, "WS hello must require a fresh IDR keyframe");
    assert.equal(decoderCloses.length, 1);
    assert.equal(decoderConfigs.length, 2);
    assert.equal(decoderConfigs[1].codedWidth, 1920);
    assert.equal(decoderConfigs[1].codedHeight, 1080);

    // Step 5: Same-resolution producer restart (only streamGen increments 3 -> 4) MUST also reset stillLock & rebuild decoder
    sandbox.decoderNeedsKey = false;
    stillLock.onStillMeta({ epoch: 6, format: "png" });
    assert.equal(stillLock.commitStillDecode(stillLock.beginStillDecode(pngBytes)), true);
    assert.equal(stillLock.isLocked(), true);
    sandbox.handleStreamHello(
      { type: "hello", codec: "h264", quality: "hd", effectiveQuality: "hd", width: 1920, height: 1080, avcCodec: "avc1.640028", stillProtocol: 2, motionEpoch: 7, streamGen: 4 },
      sandbox.streamWs,
    );
    assert.equal(stillLock.isLocked(), false, "streamGen increment must unlock stillLock even at identical resolution");
    assert.equal(sandbox.decoderNeedsKey, true);
    assert.equal(decoderConfigs.length, 3);
    assert.equal(downgradeCalls, 0);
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
  writeFileSync(xrandrStateFile, "1920x1080", "utf8");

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

  // Mock automation daemon UDS socket to verify system.set_resolution RPC & strict switch ordering
  const daemonResCalls = [];
  let daemonDelayMs = 0;
  let daemonStallNext = false;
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
        if (req.method === "system.set_resolution") {
          const resFileOnEntry = existsSync(join(runDir, "resolution"))
            ? readFileSync(join(runDir, "resolution"), "utf8").trim()
            : "";
          const xrandrModeOnEntry = readFileSync(xrandrStateFile, "utf8").trim();
          const entry = {
            width: req.params?.width,
            height: req.params?.height,
            resFileOnEntry,
            xrandrModeOnEntry,
            calledAt: Date.now(),
            repliedAt: 0,
          };
          daemonResCalls.push(entry);
          if (daemonStallNext) {
            daemonStallNext = false;
            // Intentionally never reply to verify tightened 1800ms timeout guard in server.mjs
            continue;
          }
          const respond = () => {
            entry.repliedAt = Date.now();
            if (!sock.destroyed && !sock.writableEnded) {
              sock.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { ok: true, width: req.params?.width, height: req.params?.height, windowResized: true },
                })}\n`,
              );
            }
          };
          if (daemonDelayMs > 0) setTimeout(respond, daemonDelayMs);
          else respond();
          continue;
        }
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } })}\n`);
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
    assert.equal(h.resolution, "1920x1080");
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
            if (ev && dt) sseEvents.push({ event: ev.slice(7), data: JSON.parse(dt.slice(6)), receivedAt: Date.now() });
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

    // 3d. Preset live switch (1920x1080 -> 1280x800) via POST /viewer/resolution + verify strict ordering:
    //     xrandr -> system.set_resolution -> setDesktopResolution (streamHub restart & resolution file) -> SSE
    daemonDelayMs = 80;
    const sw1 = await fetch(`${base}/viewer/resolution`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ resolution: "1280x800" }),
    });
    daemonDelayMs = 0;
    assert.equal(sw1.status, 200);
    const sw1Body = await sw1.json();
    assert.equal(sw1Body.ok, true);
    assert.equal(sw1Body.changed, true);
    assert.equal(sw1Body.width, 1280);
    assert.equal(sw1Body.height, 800);
    assert.equal(sw1Body.resolution, "1280x800");
    assert.equal(sw1Body.displayBackend, "xtigervnc");
    assert.equal(sw1Body.resolutionSwitchable, true);
    assert.equal(sw1Body.daemonSynced, true);
    assert.equal(readFileSync(join(runDir, "resolution"), "utf8").trim(), "1280x800");
    const call1 = daemonResCalls.at(-1);
    assert.equal(call1.width, 1280);
    assert.equal(call1.height, 800);
    assert.equal(call1.xrandrModeOnEntry, "1280x800", "xrandr must finish BEFORE system.set_resolution");
    assert.equal(
      call1.resFileOnEntry,
      "1920x1080",
      "system.set_resolution must run BEFORE setDesktopResolution/streamHub restart updates resolution file",
    );
    await new Promise((r) => setTimeout(r, 40));
    const sse1280 = sseEvents.find((e) => e.event === "resolution" && e.data.resolution === "1280x800");
    assert.ok(sse1280 && sse1280.receivedAt >= call1.repliedAt, "SSE resolution broadcast must happen AFTER system.set_resolution completes");

    // 3d-ii. Verify tightened 1800ms daemon timeout does not hang switch when automation daemon stalls
    daemonStallNext = true;
    const stallStart = Date.now();
    const swStall = await fetch(`${base}/viewer/resolution`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ resolution: "1600x900" }),
    });
    const stallElapsedMs = Date.now() - stallStart;
    assert.equal(swStall.status, 200);
    const swStallBody = await swStall.json();
    assert.equal(swStallBody.ok, true);
    assert.equal(swStallBody.changed, true);
    assert.equal(swStallBody.daemonSynced, false);
    assert.equal(swStallBody.resolution, "1600x900");
    assert.ok(stallElapsedMs >= 1600 && stallElapsedMs < 3500, `Expected ~1800ms daemon timeout, got ${stallElapsedMs}ms`);
    assert.equal(readFileSync(join(runDir, "resolution"), "utf8").trim(), "1600x900");

    // Static ordering audit on server.mjs handleResolutionSwitchRequest
    const serverSrc = readFileSync(SERVER_SCRIPT, "utf8");
    const switchFnIdx = serverSrc.indexOf("async function handleResolutionSwitchRequest");
    const switchBlock = serverSrc.slice(switchFnIdx, switchFnIdx + 3600);
    const idxXrandr = switchBlock.indexOf("applyXrandrResolution(");
    const idxDaemon = switchBlock.indexOf('"system.set_resolution"');
    const idxSetDesk = switchBlock.indexOf("setDesktopResolution(targetW, targetH)");
    const idxSse = switchBlock.indexOf('broadcastViewerEvent("resolution"');
    assert.ok(
      idxXrandr > 0 && idxDaemon > idxXrandr && idxSetDesk > idxDaemon && idxSse > idxSetDesk,
      `Unexpected server.mjs resolution switch order: xrandr=${idxXrandr}, daemon=${idxDaemon}, setDesk=${idxSetDesk}, sse=${idxSse}`,
    );
    assert.ok(switchBlock.includes("timeoutMs: 1800"), "server.mjs must tighten system.set_resolution timeoutMs to 1800");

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
    assert.ok(resEvents.some((e) => e.data.resolution === "1280x800"), JSON.stringify(resEvents));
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
