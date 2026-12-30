#!/usr/bin/env node
// Unit tests for CloudDive v2 Cloud Skydive features:
//   1. Overlay CRUD, TTL auto-expiration, and real-time /viewer/events SSE push (excluded from idleMs)
//   2. Full Desktop POST /desktop auto-overlay cursor/ripple + HTTP 409 preemption under human control
//   3. Dual-mode streaming engine (runtime/stream.mjs): Annex-B AU splitter, IDR keyframe detection,
//      JPEG splitter, /viewer/stream WS handshake, H.264 key/delta + ~400ms Crisp Still JPEG,
//      ping/pong RTT, live switch to MJPEG, and graceful H.264->JPEG degradation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_HEIGHT,
  DEFAULT_WIDTH,
  PRESET_RESOLUTIONS,
  computeLightFrameSize,
  parseResolutionSpec,
} from "../runtime/resolution.mjs";
import {
  FRAME_H264_DELTA,
  FRAME_H264_KEY,
  FRAME_MOTION_JPEG,
  FRAME_STILL_JPEG,
  H264_GOP_FRAMES,
  MAX_STILL_PNG_BYTES,
  MOTION_FRAME_THRESHOLD_BYTES,
  STILL_PROTOCOL_VERSION,
  STILL_SETTLE_MS,
  avcCodecForQuality,
  buildH264Args,
  buildJpegArgs,
  buildStillArgs,
  createAnnexBAuSplitter,
  createJpegSplitter,
  createStreamHub,
  decodeWsFrames,
  detectStillFormat,
  encodeWsFrame,
  isH264Keyframe,
  maxStillPngBytesFor,
  normalizeQuality,
  resolveH264EncodingSpec,
  resolveH264Level,
} from "../runtime/stream.mjs";
import {
  DEFAULT_DESK_H,
  DEFAULT_DESK_W,
  computeTopCalloutTop,
  computeViewportLayout,
  createStillLockState,
  detectStillMime,
  mapClientToDesktop,
  mapDesktopToClient,
  mapTouchDragToDesktopScroll,
  mapWheelToDesktopScroll,
} from "../runtime/viewer-math.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = fileURLToPath(new URL("../runtime/server.mjs", import.meta.url));

// ---------------------------------------------------------------------------
// Part A: Pure stream.mjs protocol & dual-mode WebSocket hub tests
// ---------------------------------------------------------------------------
{
  // 1. Annex-B AU splitting + IDR keyframe detection
  const aus = [];
  const splitter = createAnnexBAuSplitter((au) => aus.push(au));
  const AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0x10]);
  const SPS_IDR = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
  const DELTA = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x33]);
  splitter.push(Buffer.concat([AUD, SPS_IDR, AUD, DELTA, AUD]));
  assert.equal(aus.length, 2);
  assert.equal(isH264Keyframe(aus[0]), true);
  assert.equal(isH264Keyframe(aus[1]), false);

  // 2. JPEG SOI..EOI splitting
  const jpgs = [];
  const jsplit = createJpegSplitter((f) => jpgs.push(f));
  const fakeJpg1 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(120, 0xaa), Buffer.from([0xff, 0xd9])]);
  const fakeJpg2 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(130, 0xbb), Buffer.from([0xff, 0xd9])]);
  jsplit.push(Buffer.concat([fakeJpg1, fakeJpg2]));
  assert.equal(jpgs.length, 2);
  assert.deepEqual(jpgs[0], fakeJpg1);
  assert.deepEqual(jpgs[1], fakeJpg2);

  // 3. StreamHub live WS handshake + H.264 key/delta + Crisp Still JPEG + RTT ping/pong + mode switch to JPEG
  let emitH264 = null;
  let emitJpeg = null;
  const fakeStill = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(150, 0xcc), Buffer.from([0xff, 0xd9])]);
  const hub = createStreamHub({
    capabilitiesOverride: { hasFfmpeg: true, hasH264: true },
    customProducerFactory: {
      startH264: ({ onAu }) => {
        emitH264 = onAu;
        return { kill() {} };
      },
      startJpeg: ({ onFrame }) => {
        emitJpeg = onFrame;
        return { kill() {} };
      },
      captureStill: async () => fakeStill,
    },
  });

  const wsSrv = createServer();
  wsSrv.on("upgrade", (req, sock, head) => void hub.handleUpgrade(req, sock, head));
  await new Promise((r) => wsSrv.listen(0, "127.0.0.1", r));
  const wsPort = wsSrv.address().port;

  try {
    const received = [];
    const sock = createConnection({ host: "127.0.0.1", port: wsPort });
    let rx = Buffer.alloc(0);
    let upgraded = false;

    await new Promise((resolve, reject) => {
      sock.on("error", reject);
      sock.on("connect", () => {
        const key = Buffer.from("clouddive-stream-key1").toString("base64");
        sock.write(
          `GET /viewer/stream?codec=h264 HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${wsPort}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      sock.on("data", (chunk) => {
        rx = Buffer.concat([rx, chunk]);
        if (!upgraded) {
          const idx = rx.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const hdr = rx.subarray(0, idx).toString("ascii");
          assert.ok(hdr.includes("101 Switching Protocols"), `Unexpected WS response: ${hdr}`);
          rx = rx.subarray(idx + 4);
          upgraded = true;
          resolve();
        }
        const { frames, remaining } = decodeWsFrames(rx);
        rx = remaining;
        for (const f of frames) received.push(f);
      });
    });

    await new Promise((r) => setTimeout(r, 80));
    const hello = JSON.parse(received.find((f) => f.opcode === 0x01).payload.toString("utf8"));
    assert.equal(hello.type, "hello");
    assert.equal(hello.codec, "h264");

    // Emit H.264 keyframe + delta + wait for 400ms crisp still JPEG
    emitH264(Buffer.concat([AUD, SPS_IDR]));
    emitH264(Buffer.concat([AUD, DELTA]));

    // Send RTT ping masked from client
    const pingText = Buffer.from(JSON.stringify({ type: "ping", ts: 12345 }));
    const mask = Buffer.from([1, 2, 3, 4]);
    const maskedPing = Buffer.alloc(pingText.length);
    for (let i = 0; i < pingText.length; i++) maskedPing[i] = pingText[i] ^ mask[i & 3];
    sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | pingText.length]), mask, maskedPing]));

    await new Promise((r) => setTimeout(r, 550));

    const binTypes = received.filter((f) => f.opcode === 0x02).map((f) => f.payload[0]);
    assert.ok(binTypes.includes(FRAME_H264_KEY), `Missing H.264 keyframe: ${binTypes}`);
    assert.ok(binTypes.includes(FRAME_H264_DELTA), `Missing H.264 delta: ${binTypes}`);
    assert.ok(binTypes.includes(FRAME_STILL_JPEG), `Missing settled Crisp Still JPEG: ${binTypes}`);

    const pongMsg = received
      .filter((f) => f.opcode === 0x01)
      .map((f) => JSON.parse(f.payload.toString("utf8")))
      .find((m) => m.type === "pong");
    assert.equal(pongMsg?.ts, 12345);

    // Switch live mode to jpeg
    const modeText = Buffer.from(JSON.stringify({ type: "mode", codec: "jpeg" }));
    const maskedMode = Buffer.alloc(modeText.length);
    for (let i = 0; i < modeText.length; i++) maskedMode[i] = modeText[i] ^ mask[i & 3];
    sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | modeText.length]), mask, maskedMode]));
    await new Promise((r) => setTimeout(r, 80));
    emitJpeg(fakeJpg1);
    await new Promise((r) => setTimeout(r, 80));
    const binTypesAfter = received.filter((f) => f.opcode === 0x02).map((f) => f.payload[0]);
    assert.ok(binTypesAfter.includes(FRAME_MOTION_JPEG), "Missing MJPEG fallback frame after mode switch");

    sock.destroy();
  } finally {
    hub.shutdown();
    wsSrv.close();
  }

  // 4. Verify automatic degradation when libx264 is unavailable (hasH264=false -> resolves jpeg)
  const degHub = createStreamHub({
    capabilitiesOverride: { hasFfmpeg: true, hasH264: false },
    customProducerFactory: { startJpeg: () => ({ kill() {} }) },
  });
  assert.equal(degHub.stats().capabilities.hasH264, false);
  degHub.shutdown();

  // 5. Verify SD / HD / ULTRA ffmpeg quality arguments, GOP length, and PNG/JPEG Crisp Still encoding arguments
  assert.equal(normalizeQuality("hd"), "hd");
  assert.equal(normalizeQuality("SD"), "sd");
  assert.equal(normalizeQuality("ULTRA"), "ultra");
  assert.equal(normalizeQuality("unknown"), "hd");
  assert.equal(STILL_SETTLE_MS, 350);
  assert.equal(H264_GOP_FRAMES, 120);
  assert.equal(avcCodecForQuality("sd"), "avc1.42E028");
  assert.notEqual(avcCodecForQuality("sd"), "avc1.42E01F", "Default 1920x1080 SD must never emit Level 3.1");
  assert.equal(avcCodecForQuality("hd"), "avc1.640028");
  assert.equal(avcCodecForQuality("ultra"), "avc1.640028");
  assert.equal(avcCodecForQuality("sd", 1280, 800), "avc1.42E01F");

  const h264DefaultSd = buildH264Args(":99", 1920, 1080, "sd");
  assert.equal(h264DefaultSd[h264DefaultSd.indexOf("-profile:v") + 1], "baseline");
  assert.equal(h264DefaultSd[h264DefaultSd.indexOf("-level") + 1], "4.0");
  assert.equal(h264DefaultSd[h264DefaultSd.indexOf("-preset") + 1], "ultrafast");
  const h264DefaultHd = buildH264Args(":99", 1920, 1080, "hd");
  assert.equal(h264DefaultHd[h264DefaultHd.indexOf("-profile:v") + 1], "high");
  assert.equal(h264DefaultHd[h264DefaultHd.indexOf("-level") + 1], "4.0");
  assert.equal(h264DefaultHd[h264DefaultHd.indexOf("-preset") + 1], "ultrafast");
  const h264DefaultUltra = buildH264Args(":99", 1920, 1080, "ultra");
  assert.equal(h264DefaultUltra[h264DefaultUltra.indexOf("-profile:v") + 1], "high");
  assert.equal(h264DefaultUltra[h264DefaultUltra.indexOf("-level") + 1], "4.0");
  assert.equal(h264DefaultUltra[h264DefaultUltra.indexOf("-preset") + 1], "ultrafast");

  const h264Hd = buildH264Args(":99", 1280, 800, "hd");
  assert.equal(h264Hd[h264Hd.indexOf("-profile:v") + 1], "high");
  assert.equal(h264Hd[h264Hd.indexOf("-level") + 1], "4.0");
  assert.equal(h264Hd[h264Hd.indexOf("-preset") + 1], "superfast");
  assert.equal(h264Hd[h264Hd.indexOf("-g") + 1], "120");
  assert.ok(h264Hd.includes("6000k") && h264Hd.includes("8000k") && h264Hd.includes("3600k"), `Unexpected H.264 HD args: ${h264Hd.join(" ")}`);
  const h264Sd = buildH264Args(":99", 1280, 800, "sd");
  assert.equal(h264Sd[h264Sd.indexOf("-profile:v") + 1], "baseline");
  assert.equal(h264Sd[h264Sd.indexOf("-level") + 1], "3.1");
  assert.equal(h264Sd[h264Sd.indexOf("-preset") + 1], "ultrafast");
  assert.ok(h264Sd.includes("2000k") && h264Sd.includes("2800k"), `Unexpected H.264 SD args: ${h264Sd.join(" ")}`);
  const h264Ultra = buildH264Args(":99", 1280, 800, "ultra");
  assert.equal(h264Ultra[h264Ultra.indexOf("-profile:v") + 1], "high");
  assert.ok(h264Ultra.includes("9000k") && h264Ultra.includes("12000k"), `Unexpected H.264 ULTRA args: ${h264Ultra.join(" ")}`);
  assert.ok(h264Hd.includes("1280x800") && h264Ultra.includes("1280x800"), "Explicit 1280x800 desktop resolution must remain supported");

  const jpegHd = buildJpegArgs(":99", 1280, 800, "hd");
  assert.equal(jpegHd[jpegHd.indexOf("-q:v") + 1], "2", `MJPEG HD must use -q:v 2: ${jpegHd.join(" ")}`);
  const jpegSd = buildJpegArgs(":99", 1280, 800, "sd");
  assert.equal(jpegSd[jpegSd.indexOf("-q:v") + 1], "5", `MJPEG SD must use -q:v 5: ${jpegSd.join(" ")}`);
  const jpegUltra = buildJpegArgs(":99", 1280, 800, "ultra");
  assert.equal(jpegUltra[jpegUltra.indexOf("-q:v") + 1], "1", `MJPEG ULTRA must use -q:v 1: ${jpegUltra.join(" ")}`);

  const stillArgs = buildStillArgs(":99", 1280, 800);
  assert.equal(stillArgs[stillArgs.indexOf("-pix_fmt") + 1], "yuvj444p", "Crisp Still JPEG must use 4:4:4 yuvj444p");
  assert.equal(stillArgs[stillArgs.indexOf("-q:v") + 1], "1", "Crisp Still JPEG must use -q:v 1");
  const stillPngArgs = buildStillArgs(":99", 1280, 800, "png");
  assert.equal(stillPngArgs[stillPngArgs.indexOf("-vcodec") + 1], "png", "Crisp Still PNG must use png encoder");
  assert.equal(stillPngArgs[stillPngArgs.indexOf("-pix_fmt") + 1], "rgb24", "Crisp Still PNG must use rgb24");

  const fakePngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fakePng = Buffer.concat([fakePngHeader, Buffer.alloc(160, 0x11)]);
  assert.equal(detectStillFormat(fakePng), "png");
  assert.equal(detectStillFormat(fakeStill), "jpeg");
  assert.equal(detectStillMime(fakePng), "image/png");
  assert.equal(detectStillMime(fakeStill), "image/jpeg");

  // 5b. Verify pure still-lock state machine (async VideoFrame & createImageBitmap races, input unlock, legacy compat)
  {
    const legacy = createStillLockState();
    legacy.onHello({});
    assert.equal(legacy.isEnabled(), false);
    const t0 = legacy.beginH264Chunk();
    const st0 = legacy.beginStillDecode(fakeStill);
    assert.equal(legacy.commitStillDecode(st0), true);
    assert.equal(legacy.isLocked(), false);
    assert.equal(legacy.shouldDrawVideoFrame(t0), true);

    const lock = createStillLockState();
    lock.onHello({ stillProtocol: STILL_PROTOCOL_VERSION, motionEpoch: 3, resetLock: true });
    assert.equal(lock.isEnabled(), true);
    const oldDeltaBeforeStill = lock.beginH264Chunk();
    lock.onStillMeta({ epoch: 3, format: "png" });
    const stillTicket = lock.beginStillDecode(fakePng);
    assert.equal(stillTicket.mime, "image/png");
    assert.equal(lock.commitStillDecode(stillTicket), true);
    assert.equal(lock.isLocked(), true);
    assert.equal(lock.getFormat(), "png");
    // In-flight delta from before still lock & periodic IDR/skip deltas while static must be skipped
    assert.equal(lock.shouldDrawVideoFrame(oldDeltaBeforeStill), false);
    const staticIdr = lock.beginH264Chunk();
    assert.equal(lock.shouldDrawVideoFrame(staticIdr), false);
    assert.equal(lock.shouldAcceptMjpeg(), false);

    // Start decoding a new still for epoch 3, then motion epoch 4 arrives before createImageBitmap resolves
    lock.onStillMeta({ epoch: 3, format: "png" });
    const staleTicket = lock.beginStillDecode(fakePng);
    assert.equal(lock.onMotion(4), true);
    assert.equal(lock.isLocked(), false);
    assert.equal(lock.commitStillDecode(staleTicket), false, "stale async still must not overwrite motion epoch 4");
    const motionDelta = lock.beginH264Chunk();
    assert.equal(lock.shouldDrawVideoFrame(motionDelta), true);

    // Lock at epoch 4, then local user input immediately unlocks and invalidates in-flight still
    lock.onStillMeta({ epoch: 4, format: "jpeg" });
    const ep4Ticket = lock.beginStillDecode(fakeStill);
    assert.equal(lock.commitStillDecode(ep4Ticket), true);
    assert.equal(lock.isLocked(), true);
    assert.equal(lock.getFormat(), "jpeg");
    lock.onStillMeta({ epoch: 4, format: "jpeg" });
    const inFlightBeforeInput = lock.beginStillDecode(fakeStill);
    lock.onLocalUnlock();
    assert.equal(lock.isLocked(), false);
    assert.equal(lock.commitStillDecode(inFlightBeforeInput), false);
    const afterInputDelta = lock.beginH264Chunk();
    assert.equal(lock.shouldDrawVideoFrame(afterInputDelta), true);
  }

  // 5c. Verify periodic IDR does NOT respawn crisp still, real delta emits motion BEFORE frame,
  //     and PNG > maxStillPngBytesFor(default 1920x1080) or PNG error falls back to 4:4:4 JPEG (while SD requests JPEG directly)
  {
    let emitH3 = null;
    const captureCalls = [];
    const startedH3 = [];
    let stillMode = "png";
    const oversizedPng = Buffer.concat([fakePngHeader, Buffer.alloc(maxStillPngBytesFor() + 64, 0x22)]);
    const hub3 = createStreamHub({
      capabilitiesOverride: { hasFfmpeg: true, hasH264: true, hasPng: true },
      customProducerFactory: {
        startH264: ({ onAu, quality }) => {
          startedH3.push(quality);
          emitH3 = onAu;
          return { kill() {} };
        },
        captureStill: async ({ format }) => {
          captureCalls.push(format);
          if (format === "png") {
            if (stillMode === "oversized") return oversizedPng;
            if (stillMode === "fail") return null;
            return fakePng;
          }
          return fakeStill;
        },
      },
    });
    const wsSrv3 = createServer();
    wsSrv3.on("upgrade", (req, sock, head) => void hub3.handleUpgrade(req, sock, head));
    await new Promise((r) => wsSrv3.listen(0, "127.0.0.1", r));
    const wsPort3 = wsSrv3.address().port;

    const connectWs = async (path) => {
      const rxList = [];
      const s = createConnection({ host: "127.0.0.1", port: wsPort3 });
      let buf = Buffer.alloc(0);
      let up = false;
      await new Promise((resolve, reject) => {
        s.on("error", reject);
        s.on("connect", () => {
          const key = Buffer.from(`cd-key-${Math.random().toString(16).slice(2, 10)}`).toString("base64");
          s.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${wsPort3}\r\nUpgrade: websocket\r\n` +
            `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        s.on("data", (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (!up) {
            const idx = buf.indexOf("\r\n\r\n");
            if (idx < 0) return;
            buf = buf.subarray(idx + 4);
            up = true;
            resolve();
          }
          const { frames, remaining } = decodeWsFrames(buf);
          buf = remaining;
          for (const f of frames) rxList.push(f);
        });
      });
      return { sock: s, rxList };
    };
    const sendJsonMasked = (s, obj) => {
      const payload = Buffer.from(JSON.stringify(obj));
      const mask = Buffer.from([3, 5, 7, 11]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      s.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
    };

    try {
      const c1 = await connectWs("/viewer/stream?codec=h264&quality=hd");
      await new Promise((r) => setTimeout(r, 40));
      const hello1 = JSON.parse(c1.rxList.find((f) => f.opcode === 0x01).payload.toString("utf8"));
      assert.equal(hello1.avcCodec, "avc1.640028");
      assert.equal(hello1.stillProtocol, STILL_PROTOCOL_VERSION);

      // Initial IDR + tiny static delta -> settles and captures 1 lossless PNG still
      emitH3(Buffer.concat([AUD, SPS_IDR]));
      emitH3(Buffer.concat([AUD, DELTA]));
      await new Promise((r) => setTimeout(r, 480));
      assert.deepEqual(captureCalls, ["png"]);
      const metas = c1.rxList
        .filter((f) => f.opcode === 0x01)
        .map((f) => JSON.parse(f.payload.toString("utf8")))
        .filter((m) => m.type === "still_meta");
      assert.equal(metas.length, 1);
      assert.equal(metas[0].format, "png");

      // Periodic IDR + tiny skip deltas while static must NOT trigger another capture or motion event
      const rxCountBeforeIdr = c1.rxList.length;
      const periodicIdr = Buffer.concat([AUD, SPS_IDR, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
      emitH3(periodicIdr);
      emitH3(Buffer.concat([AUD, DELTA]));
      await new Promise((r) => setTimeout(r, 480));
      assert.equal(captureCalls.length, 1, `Periodic IDR must NOT trigger captureStill: ${JSON.stringify(captureCalls)}`);
      const motionsDuringStatic = c1.rxList
        .slice(rxCountBeforeIdr)
        .filter((f) => f.opcode === 0x01)
        .map((f) => JSON.parse(f.payload.toString("utf8")))
        .filter((m) => m.type === "motion");
      assert.equal(motionsDuringStatic.length, 0);

      // Real large non-keyframe delta emits `motion` BEFORE the binary delta frame, and PNG > 1.5MB falls back to JPEG
      stillMode = "oversized";
      const rxBeforeMotion = c1.rxList.length;
      const bigDelta = Buffer.concat([AUD, DELTA, Buffer.alloc(MOTION_FRAME_THRESHOLD_BYTES + 200, 0x55)]);
      emitH3(bigDelta);
      await new Promise((r) => setTimeout(r, 480));
      const newFrames = c1.rxList.slice(rxBeforeMotion);
      const motionIdx = newFrames.findIndex((f) => f.opcode === 0x01 && JSON.parse(f.payload.toString("utf8")).type === "motion");
      const deltaIdx = newFrames.findIndex((f) => f.opcode === 0x02 && f.payload[0] === FRAME_H264_DELTA);
      assert.ok(motionIdx >= 0 && deltaIdx > motionIdx, `Expected motion JSON before binary delta (${motionIdx} vs ${deltaIdx})`);
      assert.deepEqual(captureCalls.slice(-2), ["png", "jpeg"]);
      const lastStillBin = [...newFrames].reverse().find((f) => f.opcode === 0x02 && f.payload[0] === FRAME_STILL_JPEG);
      assert.equal(detectStillFormat(lastStillBin.payload.subarray(13)), "jpeg");

      // PNG capture failure falls back to 4:4:4 JPEG when woken by notifyActivity()
      stillMode = "fail";
      const callsBeforeFail = captureCalls.length;
      hub3.notifyActivity();
      await new Promise((r) => setTimeout(r, 480));
      assert.deepEqual(captureCalls.slice(callsBeforeFail), ["png", "jpeg"]);

      // Switching to SD skips PNG and requests JPEG directly (1920x1080 SD uses Level 4.0 avc1.42E028, never 3.1); switching to ULTRA uses avc1.640028 + PNG
      stillMode = "png";
      sendJsonMasked(c1.sock, { type: "quality", quality: "sd" });
      await new Promise((r) => setTimeout(r, 80));
      const hellosAfterSd = c1.rxList
        .filter((f) => f.opcode === 0x01)
        .map((f) => JSON.parse(f.payload.toString("utf8")))
        .filter((m) => m.type === "hello");
      assert.equal(hellosAfterSd[hellosAfterSd.length - 1].avcCodec, "avc1.42E028");
      const callsBeforeSdStill = captureCalls.length;
      sendJsonMasked(c1.sock, { type: "still" });
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(captureCalls.slice(callsBeforeSdStill), ["jpeg"]);

      // Late-joining client in ultra mode bumps effectiveQuality & broadcasts hello with avc1.640028 to peer c1
      const c2 = await connectWs("/viewer/stream?codec=h264&quality=ultra");
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(startedH3, ["hd", "sd", "ultra"]);
      const c1HellosAfterUltra = c1.rxList
        .filter((f) => f.opcode === 0x01)
        .map((f) => JSON.parse(f.payload.toString("utf8")))
        .filter((m) => m.type === "hello");
      assert.equal(c1HellosAfterUltra[c1HellosAfterUltra.length - 1].effectiveQuality, "ultra");
      assert.equal(c1HellosAfterUltra[c1HellosAfterUltra.length - 1].avcCodec, "avc1.640028");

      c1.sock.destroy();
      c2.sock.destroy();
    } finally {
      hub3.shutdown();
      wsSrv3.close();
    }
  }

  // 6. Verify MJPEG client receives BOTH MJPEG (0x04) AND 4:4:4 Crisp Still (0x03) after settle,
  //    supports dynamic quality=sd switching, and supports on-demand {"type":"still"} in MJPEG mode
  let emitJpeg2 = null;
  const startedJpegQualities = [];
  let stillCaptureCount = 0;
  const fakeStill444 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(210, 0xdd), Buffer.from([0xff, 0xd9])]);
  const hub2 = createStreamHub({
    capabilitiesOverride: { hasFfmpeg: true, hasH264: true },
    customProducerFactory: {
      startH264: () => ({ kill() {} }),
      startJpeg: ({ onFrame, quality }) => {
        startedJpegQualities.push(quality);
        emitJpeg2 = onFrame;
        return { kill() {} };
      },
      captureStill: async () => {
        stillCaptureCount += 1;
        return fakeStill444;
      },
    },
  });
  const wsSrv2 = createServer();
  wsSrv2.on("upgrade", (req, sock, head) => void hub2.handleUpgrade(req, sock, head));
  await new Promise((r) => wsSrv2.listen(0, "127.0.0.1", r));
  const wsPort2 = wsSrv2.address().port;

  function sendMaskedJson(sock, obj) {
    const payload = Buffer.from(JSON.stringify(obj));
    const mask = Buffer.from([9, 8, 7, 6]);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
    sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
  }

  try {
    const rxFrames = [];
    const sock2 = createConnection({ host: "127.0.0.1", port: wsPort2 });
    let rx2 = Buffer.alloc(0);
    let up2 = false;

    await new Promise((resolve, reject) => {
      sock2.on("error", reject);
      sock2.on("connect", () => {
        const key = Buffer.from("clouddive-jpeg-hd-key").toString("base64");
        sock2.write(
          `GET /viewer/stream?codec=jpeg&quality=hd HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${wsPort2}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      sock2.on("data", (chunk) => {
        rx2 = Buffer.concat([rx2, chunk]);
        if (!up2) {
          const idx = rx2.indexOf("\r\n\r\n");
          if (idx < 0) return;
          rx2 = rx2.subarray(idx + 4);
          up2 = true;
          resolve();
        }
        const { frames, remaining } = decodeWsFrames(rx2);
        rx2 = remaining;
        for (const f of frames) rxFrames.push(f);
      });
    });

    await new Promise((r) => setTimeout(r, 80));
    const helloJpeg = JSON.parse(rxFrames.find((f) => f.opcode === 0x01).payload.toString("utf8"));
    assert.equal(helloJpeg.codec, "jpeg");
    assert.equal(helloJpeg.quality, "hd");
    assert.deepEqual(startedJpegQualities, ["hd"]);

    // Emit two distinct MJPEG frames to trigger motion + 350ms settle -> must deliver 0x03 Crisp Still!
    emitJpeg2(fakeJpg1);
    emitJpeg2(fakeJpg2);
    await new Promise((r) => setTimeout(r, 520));

    const jpegTypes = rxFrames.filter((f) => f.opcode === 0x02).map((f) => f.payload[0]);
    assert.ok(jpegTypes.includes(FRAME_MOTION_JPEG), `MJPEG client missing 0x04 frame: ${jpegTypes}`);
    assert.ok(jpegTypes.includes(FRAME_STILL_JPEG), `MJPEG client missing settled 4:4:4 0x03 still: ${jpegTypes}`);
    const stillsBeforeDemand = jpegTypes.filter((t) => t === FRAME_STILL_JPEG).length;

    // Switch quality dynamically to SD -> producer restarts with "sd" and updated hello sent
    sendMaskedJson(sock2, { type: "quality", quality: "sd" });
    await new Promise((r) => setTimeout(r, 120));
    const hellos = rxFrames
      .filter((f) => f.opcode === 0x01)
      .map((f) => JSON.parse(f.payload.toString("utf8")))
      .filter((m) => m.type === "hello");
    assert.equal(hellos[hellos.length - 1]?.quality, "sd", `Expected updated hello quality='sd', got ${JSON.stringify(hellos)}`);
    assert.deepEqual(startedJpegQualities, ["hd", "sd"]);

    // On-demand {"type":"still"} in MJPEG mode must immediately deliver another 0x03 frame
    sendMaskedJson(sock2, { type: "still" });
    await new Promise((r) => setTimeout(r, 120));
    const stillsAfterDemand = rxFrames
      .filter((f) => f.opcode === 0x02 && f.payload[0] === FRAME_STILL_JPEG)
      .length;
    assert.ok(
      stillsAfterDemand > stillsBeforeDemand,
      `On-demand still in MJPEG mode did not arrive (${stillsBeforeDemand} -> ${stillsAfterDemand})`,
    );
    assert.ok(stillCaptureCount >= 2);
    sock2.destroy();
  } finally {
    hub2.shutdown();
    wsSrv2.close();
  }

  // 7. Mobile 90-deg clockwise Landscape Fill coordinate & scroll inverse-mapping tests
  //    Portrait phone 390x844: normal area vs rotated area + exact round-trip (<= 1px) across
  //    4 corners + center + interior points at both zoom=1 and zoom=2 with pan.
  const normalPortrait = computeViewportLayout({ vw: 390, vh: 844, rotated: false, zoom: 1 });
  const rotPortrait1x = computeViewportLayout({ vw: 390, vh: 844, rotated: true, zoom: 1 });
  const areaNormal = normalPortrait.screenW * normalPortrait.screenH;
  const areaRotated = rotPortrait1x.screenW * rotPortrait1x.screenH;
  assert.ok(
    areaRotated / areaNormal > 2.5,
    `90deg Landscape Fill should enlarge area >2.5x on 390x844 (got ${(areaRotated / areaNormal).toFixed(2)}x)`,
  );
  assert.ok(rotPortrait1x.cssTransform.includes("rotate(90deg)"));

  const testPoints = [
    [0, 0],
    [DEFAULT_DESK_W - 1, 0],
    [DEFAULT_DESK_W - 1, DEFAULT_DESK_H - 1],
    [0, DEFAULT_DESK_H - 1],
    [DEFAULT_DESK_W / 2, DEFAULT_DESK_H / 2],
    [315, 520],
    [980, 145],
  ];

  const layoutsToVerify = [
    normalPortrait,
    rotPortrait1x,
    computeViewportLayout({ vw: 390, vh: 844, rotated: true, zoom: 2, panX: 45, panY: -70 }),
    computeViewportLayout({ vw: 390, vh: 844, rotated: false, zoom: 2, panX: -50, panY: 30 }),
  ];

  for (const lay of layoutsToVerify) {
    for (const [u, v] of testPoints) {
      const client = mapDesktopToClient(u, v, lay);
      const back = mapClientToDesktop(client.x, client.y, lay);
      assert.ok(back !== null, `Mapped point (${u},${v}) fell outside rect in rotated=${lay.rotated} zoom=${lay.zoom}`);
      assert.ok(
        Math.abs(back.x - u) <= 1 && Math.abs(back.y - v) <= 1,
        `Round-trip error > 1px for (${u},${v}) -> (${back.x},${back.y}) in rotated=${lay.rotated} zoom=${lay.zoom}`,
      );
    }
  }

  // Verify exact 90deg clockwise screen orientation of the 4 desktop corners on 390x844:
  // Desktop top-left (0,0) -> screen top-right; Desktop top-right (1279,0) -> screen bottom-right;
  // Desktop bottom-right (1279,799) -> screen bottom-left; Desktop bottom-left (0,799) -> screen top-left.
  const pTL = mapDesktopToClient(0, 0, rotPortrait1x);
  const pTR = mapDesktopToClient(DEFAULT_DESK_W - 1, 0, rotPortrait1x);
  const pBR = mapDesktopToClient(DEFAULT_DESK_W - 1, DEFAULT_DESK_H - 1, rotPortrait1x);
  const pBL = mapDesktopToClient(0, DEFAULT_DESK_H - 1, rotPortrait1x);
  assert.ok(pTL.x > pBL.x && pTL.y < pTR.y, "90deg CW corner orientation mismatch (TL vs BL/TR)");
  assert.ok(pTR.x > pBR.x && pBR.y > pBL.y, "90deg CW corner orientation mismatch (TR vs BR/BL)");

  // Out-of-bounds tap on black bars returns null
  assert.equal(mapClientToDesktop(195, 5, normalPortrait), null);

  // Scroll vector mapping:
  // Normal: dragging finger up (dsy = -50) scrolls page down (dy = +100)
  assert.deepEqual(mapTouchDragToDesktopScroll(0, -50, { rotated: false, multiplier: 2 }), { dx: 0, dy: 100 });
  assert.deepEqual(mapTouchDragToDesktopScroll(-30, 0, { rotated: false, multiplier: 2 }), { dx: 60, dy: 0 });
  // 90deg CW rotated: visual UP is screen +x, so dragging finger +x (dsx=+50) scrolls page down (dy=+100);
  // visual LEFT is screen -y, so dragging finger -y (dsy=-50) scrolls page right (dx=+100).
  assert.deepEqual(mapTouchDragToDesktopScroll(50, 0, { rotated: true, multiplier: 2 }), { dx: 0, dy: 100 });
  assert.deepEqual(mapTouchDragToDesktopScroll(0, -50, { rotated: true, multiplier: 2 }), { dx: 100, dy: 0 });
  assert.deepEqual(mapWheelToDesktopScroll(0, 120, { rotated: false }), { dx: 0, dy: 120 });
  assert.deepEqual(mapWheelToDesktopScroll(-120, 0, { rotated: true }), { dx: 0, dy: 120 });
  // 8. iPhone safe-area-inset aware 90deg Landscape Fill & hardware-landscape coordinate tests:
  //    Ensure ZERO clipping inside safe bounds and <= 1px inverse coordinate error across corners & center.
  const safeCases = [
    // iPhone 15 Pro portrait with Dynamic Island (59px top) + Home Indicator (34px bottom)
    { vw: 393, vh: 852, rotated: true, zoom: 1, safeInsets: { top: 59, bottom: 34, left: 0, right: 0 } },
    // Tighter iPhone Safari portrait with visible toolbars + safe insets (height=664)
    { vw: 390, vh: 664, rotated: true, zoom: 1, safeInsets: { top: 47, bottom: 34, left: 0, right: 0 } },
    // iPhone 15 Pro portrait 90deg Landscape Fill at 2x zoom + pan
    { vw: 393, vh: 852, rotated: true, zoom: 2, panX: 35, panY: -55, safeInsets: { top: 59, bottom: 34, left: 0, right: 0 } },
    // Hardware-landscape iPhone with side notch insets (47px left/right) + bottom home bar (21px)
    { vw: 844, vh: 390, rotated: false, zoom: 1, safeInsets: { top: 0, bottom: 21, left: 47, right: 47 } },
  ];
  for (const sc of safeCases) {
    const lay = computeViewportLayout(sc);
    if (sc.zoom === 1) {
      assert.ok(lay.rect.top >= sc.safeInsets.top - 0.5, `Top clipped into safe-area: rect.top=${lay.rect.top} < ${sc.safeInsets.top}`);
      assert.ok(lay.rect.bottom <= sc.vh - sc.safeInsets.bottom + 0.5, `Bottom clipped into safe-area: rect.bottom=${lay.rect.bottom} > ${sc.vh - sc.safeInsets.bottom}`);
      assert.ok(lay.rect.left >= sc.safeInsets.left - 0.5, `Left clipped into safe-area: rect.left=${lay.rect.left} < ${sc.safeInsets.left}`);
      assert.ok(lay.rect.right <= sc.vw - sc.safeInsets.right + 0.5, `Right clipped into safe-area: rect.right=${lay.rect.right} > ${sc.vw - sc.safeInsets.right}`);
    }
    for (const [u, v] of testPoints) {
      const client = mapDesktopToClient(u, v, lay);
      const back = mapClientToDesktop(client.x, client.y, lay);
      assert.ok(back !== null, `Safe-area mapped point (${u},${v}) fell outside rect`);
      assert.ok(
        Math.abs(back.x - u) <= 1 && Math.abs(back.y - v) <= 1,
        `Safe-area round-trip error > 1px for (${u},${v}) -> (${back.x},${back.y})`,
      );
    }
  }
}
// ---------------------------------------------------------------------------
const stateDir = mkdtempSync(join(tmpdir(), "clouddive-v2-state-"));
const runDir = mkdtempSync(join(tmpdir(), "clouddive-v2-run-"));
const workDir = mkdtempSync(join(tmpdir(), "clouddive-v2-work-"));
const fakeRuntimeDir = mkdtempSync(join(tmpdir(), "clouddive-v2-rt-"));
writeFileSync(
  join(fakeRuntimeDir, "state.py"),
  `#!/usr/bin/env python3
import json, sys, time
time.sleep(0.18)
reason = "api"
if "--reason" in sys.argv:
    reason = sys.argv[sys.argv.index("--reason") + 1]
print(json.dumps({"ok": True, "reason": reason, "archive": f"state-{reason}.tar.zst.enc", "bytes": 1234}))
`,
);

// Lightweight stub executable for CLOUDDIVE_XDOTOOL_BIN so server.mjs exercises real x11-input.mjs on macOS/Linux.
const xdotoolLogFile = join(fakeRuntimeDir, "xdotool-calls.log");
const fakeXdotool = join(fakeRuntimeDir, "fake-xdotool.sh");
writeFileSync(
  fakeXdotool,
  `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${xdotoolLogFile}"
exit 0
`,
);
chmodSync(fakeXdotool, 0o755);

const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const gwPort = probe.address().port;
await new Promise((r) => probe.close(r));

writeFileSync(join(stateDir, "ready"), "");
writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot-clean" }));

// Lightweight mock UDS JSON-RPC 2.0 automation daemon for testing POST /browser auto-overlays without Chrome.
const fakeAutoCalls = [];
let nextBrowserRpcReply = async (args) => ({
  exitCode: 0,
  result: { ok: true, action: args.action, url: "https://example.test" },
});
const fakeAutoSock = join(runDir, "automation.sock");
const fakeAutoSrv = createNetServer((sock) => {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      void (async () => {
        const req = JSON.parse(line);
        let result;
        if (req.method === "system.ping") {
          result = { ok: true, chromeConnected: true };
        } else if (req.method === "browser.execute") {
          const bArgs = req.params?.args || {};
          fakeAutoCalls.push(bArgs);
          result = await nextBrowserRpcReply(bArgs);
        } else {
          result = { exitCode: 0, result: { ok: true } };
        }
        if (!sock.destroyed && !sock.writableEnded) {
          sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        }
      })();
    }
  });
});
await new Promise((r) => fakeAutoSrv.listen(fakeAutoSock, r));

const apiToken = "v2-test-api-token-0123456789abcdef";
const child = spawn(process.execPath, [SERVER_SCRIPT], {
  env: {
    ...process.env,
    CLOUDDIVE_HOST: "127.0.0.1",
    CLOUDDIVE_PORT: String(gwPort),
    CLOUDDIVE_STATE_DIR: stateDir,
    CLOUDDIVE_RUN_DIR: runDir,
    CLOUDDIVE_STATE_SCRIPT: join(fakeRuntimeDir, "state.py"),
    CLOUDDIVE_XDOTOOL_BIN: fakeXdotool,
    CLOUDDIVE_CWD: workDir,
    CLOUDDIVE_API_TOKEN: apiToken,
    CLOUDDIVE_ARCHIVE_KEY: "v2-test-archive-key-0123456789abcdef",
    CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

const auth = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

async function waitHealthy() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${gwPort}/health`);
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("v2 server did not start");
}

try {
  await waitHealthy();

  // 1. Unauthenticated /overlay, /desktop, /viewer/events must return 401
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/overlay`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/viewer/events`)).status, 401);
  assert.equal(
    (await fetch(`http://127.0.0.1:${gwPort}/desktop`, { method: "POST", body: "{}" })).status,
    401,
  );

  // 2. Connect SSE /viewer/events and verify real-time overlay push + TTL expiry
  const sseAbort = new AbortController();
  const sseResp = await fetch(`http://127.0.0.1:${gwPort}/viewer/events`, {
    headers: { authorization: `Bearer ${apiToken}` },
    signal: sseAbort.signal,
  });
  assert.equal(sseResp.status, 200);
  const sseEvents = [];
  const sseReader = sseResp.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";
  const pumpSse = (async () => {
    try {
      while (true) {
        const { done, value } = await sseReader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = sseBuf.indexOf("\n\n")) >= 0) {
          const block = sseBuf.slice(0, sep);
          sseBuf = sseBuf.slice(sep + 2);
          const evLine = block.split("\n").find((l) => l.startsWith("event: "));
          const dtLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (evLine && dtLine) {
            sseEvents.push({ event: evLine.slice(7), data: JSON.parse(dtLine.slice(6)) });
          }
        }
      }
    } catch {}
  })();

  await new Promise((r) => setTimeout(r, 120));
  assert.ok(sseEvents.some((e) => e.event === "control"), "SSE missing initial control event");
  assert.ok(sseEvents.some((e) => e.event === "overlay_sync"), "SSE missing initial overlay_sync");
  assert.ok(
    sseEvents.some((e) => e.event === "lifecycle" && e.data.phase === "running"),
    "SSE missing initial lifecycle running event",
  );
  const initViewerState = await fetch(`http://127.0.0.1:${gwPort}/viewer/state`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(initViewerState.lifecycle, "running");

  // Push box + short-TTL callout
  const ovRes = await fetch(`http://127.0.0.1:${gwPort}/overlay`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      items: [
        { id: "test-box", type: "box", x: 100, y: 120, width: 220, height: 60, label: "Sign in", ttlMs: 350 },
        { type: "callout", text: "Step 1", step: 1, totalSteps: 2, ttlMs: 5000 },
      ],
    }),
  }).then((r) => r.json());
  assert.equal(ovRes.ok, true);
  assert.equal(ovRes.count, 2);

  await new Promise((r) => setTimeout(r, 100));
  assert.ok(
    sseEvents.some((e) => e.event === "overlay_sync" && e.data.items.some((it) => it.id === "test-box")),
    "SSE did not broadcast test-box overlay",
  );

  // Wait for 350ms TTL to expire test-box automatically
  await new Promise((r) => setTimeout(r, 650));
  const afterExp = await fetch(`http://127.0.0.1:${gwPort}/overlay`, { headers: auth }).then((r) => r.json());
  assert.equal(afterExp.items.some((it) => it.id === "test-box"), false, "Short-TTL box should have expired");
  assert.equal(afterExp.items.some((it) => it.type === "callout"), true, "Longer-TTL callout should remain");

  // 3. POST /desktop click auto-emits AI virtual cursor + click ripple overlay and runs native Node x11-input.mjs
  const deskRes = await fetch(`http://127.0.0.1:${gwPort}/desktop`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ args: { action: "click", x: 420, y: 310, intent: "Click Submit" } }),
  });
  assert.equal(deskRes.status, 200);
  const xdotoolLines1 = readFileSync(xdotoolLogFile, "utf8").trim().split("\n");
  assert.equal(xdotoolLines1.length, 1);
  assert.ok(xdotoolLines1[0].includes("420 310 click 1"), `Unexpected xdotool args: ${xdotoolLines1[0]}`);

  await new Promise((r) => setTimeout(r, 100));
  const ovAfterClick = await fetch(`http://127.0.0.1:${gwPort}/overlay`, { headers: auth }).then((r) => r.json());
  const aiCursor = ovAfterClick.items.find((it) => it.type === "cursor");
  assert.ok(aiCursor && aiCursor.x === 420 && aiCursor.y === 310 && aiCursor.click === true, "Desktop click should auto-broadcast cursor ripple");
  assert.equal(aiCursor.ttlMs, 4000, "Desktop auto-cursor TTL should be 4000ms");
  const aiDeskCallout = ovAfterClick.items.find((it) => it.id === "ai-callout");
  assert.equal(aiDeskCallout?.text, "Click Submit");
  assert.equal(aiDeskCallout?.ttlMs, 5500, "Explicit intent callout TTL should be 5500ms");

  // 3b. POST /browser auto-overlays: default redacted callouts, read-only skip, explicit intent,
  //     desktop-mapped cursor + lightweight box, _overlay stripped from HTTP response, and handoff protection.
  const clearOverlays = () => fetch(`http://127.0.0.1:${gwPort}/overlay`, { method: "DELETE", headers: auth }).then((r) => r.json());
  const getOverlays = () => fetch(`http://127.0.0.1:${gwPort}/overlay`, { headers: auth }).then((r) => r.json());
  const postBrowser = (args) =>
    fetch(`http://127.0.0.1:${gwPort}/browser`, { method: "POST", headers: auth, body: JSON.stringify({ args }) });
  const resetAutoReply = () => {
    nextBrowserRpcReply = async (args) => ({ exitCode: 0, result: { ok: true, action: args.action } });
  };

  // (i) open strips credentials, query string, and fragment; data:/file: never leak payloads
  await clearOverlays();
  resetAutoReply();
  let brResp = await postBrowser({
    action: "open",
    url: "https://alice:hunter2@example.com/auth/login?token=secret_tok_99&next=/app#frag",
  });
  assert.equal(brResp.status, 200);
  let ov = await getOverlays();
  let co = ov.items.find((it) => it.id === "ai-callout");
  assert.equal(co?.text, "Opening https://example.com/auth/login");
  assert.equal(co?.ttlMs, 4000);
  assert.equal(JSON.stringify(ov.items).includes("secret_tok_99"), false);
  assert.equal(JSON.stringify(ov.items).includes("hunter2"), false);
  assert.equal(JSON.stringify(ov.items).includes("frag"), false);
  assert.equal(ov.items.some((it) => it.type === "cursor"), false);

  await clearOverlays();
  await postBrowser({ action: "goto", url: "data:text/html,top-secret-payload" });
  ov = await getOverlays();
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.text, "Opening data:...");
  assert.equal(JSON.stringify(ov.items).includes("top-secret-payload"), false);

  await clearOverlays();
  await postBrowser({ action: "open", url: "file:///tmp/private-key.pem" });
  ov = await getOverlays();
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.text, "Opening local file");
  assert.equal(JSON.stringify(ov.items).includes("private-key"), false);

  // (ii) fill / type NEVER echo value, content, or text (even as fallback) in cursor or overlay,
  //      and without explicit intent emit ONLY lightweight cursor (no top callout or target-box)
  for (const [bArgs, expectedCursorLabel, secret] of [
    [{ action: "fill", ref: 8, value: "P@ssw0rd-Fill!" }, "填写内容", "P@ssw0rd-Fill!"],
    [{ action: "type", ref: 9, content: "Secret-Content-1!" }, "输入内容", "Secret-Content-1!"],
    [{ action: "type", text: "Secret-Fallback-2!" }, "输入内容", "Secret-Fallback-2!"],
    [{ action: "fill", text: "Secret-Fallback-3!" }, "填写内容", "Secret-Fallback-3!"],
  ]) {
    await clearOverlays();
    nextBrowserRpcReply = async (args) => ({
      exitCode: 0,
      result: { ok: true, action: args.action, length: secret.length },
      _overlay: { x: 420, y: 310, box: { x: 300, y: 290, width: 240, height: 40 } },
    });
    const res = await postBrowser(bArgs);
    const body = await res.json();
    assert.equal(body._overlay, undefined, "_overlay must be stripped from /browser HTTP response");
    assert.equal(body.result.ok, true);
    assert.equal(body.result.length, secret.length);
    ov = await getOverlays();
    const rawJson = JSON.stringify(ov.items);
    assert.equal(rawJson.includes(secret), false, `Secret leaked into overlay for ${JSON.stringify(bArgs)}: ${rawJson}`);
    assert.equal(ov.items.some((it) => it.id === "ai-callout"), false, `Routine ${bArgs.action} without intent must not pop top callout`);
    assert.equal(ov.items.some((it) => it.id === "ai-target-box"), false, `Routine ${bArgs.action} without intent must not draw target-box`);
    const cur = ov.items.find((it) => it.type === "cursor");
    assert.ok(cur && cur.x === 420 && cur.y === 310 && cur.click === false && cur.ttlMs === 4000);
    assert.equal(cur.label, expectedCursorLabel);
  }

  // (iii) click with explicit intent emits top callout + click ripple cursor + target-box;
  //       click without intent stays restrained (cursor pill only, no top callout/box)
  await clearOverlays();
  nextBrowserRpcReply = async () => ({
    exitCode: 0,
    result: { ok: true, action: "click", target: "ref:5" },
    _overlay: { x: 520, y: 340, box: { x: 480, y: 320, width: 80, height: 40 } },
  });
  brResp = await postBrowser({ action: "click", ref: 5, intent: "Open Billing Settings" });
  const clickBody = await brResp.json();
  assert.equal(clickBody._overlay, undefined);
  assert.equal(clickBody.result.target, "ref:5");
  ov = await getOverlays();
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.text, "Open Billing Settings");
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.ttlMs, 5500);
  let clickCur = ov.items.find((it) => it.type === "cursor");
  assert.ok(clickCur && clickCur.x === 520 && clickCur.y === 340 && clickCur.click === true && clickCur.button === "left");
  assert.equal(clickCur.label, "Open Billing Settings");
  const clickBox = ov.items.find((it) => it.id === "ai-target-box");
  assert.ok(clickBox && clickBox.pulse === false && clickBox.ttlMs === 2000 && clickBox.width === 80 && clickBox.height === 40);

  // right-click & double-click without intent: restrained (no callout/box), button flag + clamp + fallback omission
  await clearOverlays();
  resetAutoReply();
  await postBrowser({ action: "click", ref: 6, double: true });
  ov = await getOverlays();
  assert.equal(ov.items.some((it) => it.id === "ai-callout"), false, "Double-click without intent must not pop top callout");
  assert.equal(ov.items.some((it) => it.type === "cursor"), false, "Missing _overlay must omit browser cursor");

  await clearOverlays();
  nextBrowserRpcReply = async () => ({
    exitCode: 0,
    result: { ok: true, action: "click" },
    _overlay: { x: 2500, y: 1500 },
  });
  await postBrowser({ action: "click", ref: 7, button: "right" });
  ov = await getOverlays();
  assert.equal(ov.items.some((it) => it.id === "ai-callout"), false, "Right-click without intent must not pop top callout");
  clickCur = ov.items.find((it) => it.type === "cursor");
  assert.ok(clickCur && clickCur.x === 1920 && clickCur.y === 1080 && clickCur.click === true && clickCur.button === "right");
  assert.equal(clickCur.label, "右键点击");

  // coordinate-based browser click without intent stays quiet when _overlay is absent
  await clearOverlays();
  resetAutoReply();
  await postBrowser({ action: "click", x: 100, y: 200 });
  ov = await getOverlays();
  assert.equal(ov.items.some((it) => it.type === "cursor"), false);
  assert.equal(ov.items.some((it) => it.id === "ai-callout"), false);

  // (iv) new_tab keeps lightweight navigation callout (redacted), while routine non-navigation actions
  //      stay quiet on top callout unless explicit intent is provided
  await clearOverlays();
  await postBrowser({ action: "new_tab", url: "https://example.com/docs?k=secret" });
  ov = await getOverlays();
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.text, "New tab: https://example.com/docs");
  assert.equal(JSON.stringify(ov.items).includes("secret"), false);

  for (const bArgs of [
    { action: "hover", text: "Account" },
    { action: "scroll", direction: "up" },
    { action: "press", key: "Control+k" },
    { action: "select", ref: 4, value: "opt-a" },
    { action: "upload", paths: ["/tmp/a.txt", "/tmp/b.txt"] },
    { action: "back" },
    { action: "forward" },
    { action: "reload" },
    { action: "switch_tab", index: 2 },
    { action: "switch_tab", url: "https://example.com/inbox?sid=hidden" },
    { action: "close_tab", index: 1 },
  ]) {
    await clearOverlays();
    await postBrowser(bArgs);
    ov = await getOverlays();
    assert.equal(ov.items.some((it) => it.id === "ai-callout"), false, `Routine ${bArgs.action} without intent must stay quiet on top callout`);
    assert.equal(JSON.stringify(ov.items).includes("hidden"), false);
  }

  // (v) pure read-only actions stay silent unless explicit intent is provided
  await clearOverlays();
  for (const roAction of ["snapshot", "read", "screenshot", "tabs", "list_tabs", "url", "title", "text", "eval", "evaluate", "wait", "pdf", "cookies"]) {
    await postBrowser({ action: roAction });
  }
  ov = await getOverlays();
  assert.equal(ov.count, 0, `Read-only actions should not emit overlays, got: ${JSON.stringify(ov.items)}`);

  await postBrowser({ action: "snapshot", intent: "Inspecting login form" });
  ov = await getOverlays();
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.text, "Inspecting login form");
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.ttlMs, 5500);

  // (vi) handoff warning callout protection:
  //      - handoff sequence (open -> POST handoff-callout) removes transient auto ai-callout so banners don't stack
  await clearOverlays();
  await postBrowser({ action: "open", url: "https://example.com/login" });
  assert.equal((await getOverlays()).items.some((it) => it.id === "ai-callout"), true);
  await fetch(`http://127.0.0.1:${gwPort}/overlay`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      id: "handoff-callout",
      type: "callout",
      tone: "warning",
      position: "top",
      title: "Action Needed",
      text: "Please sign in",
      ttlMs: 0,
    }),
  });
  ov = await getOverlays();
  assert.equal(ov.items.length, 1, `Expected only handoff-callout after clearing auto ai-callout, got ${JSON.stringify(ov.items)}`);
  assert.equal(ov.items[0].id, "handoff-callout");

  //      - active handoff-callout is not overwritten or stacked over by subsequent auto browser/desktop callouts
  await postBrowser({ action: "click", ref: 3, intent: "Should not cover handoff" });
  await fetch(`http://127.0.0.1:${gwPort}/desktop`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ args: { action: "type", value: "abc", intent: "Should not cover handoff desktop" } }),
  });
  ov = await getOverlays();
  assert.equal(ov.items.some((it) => it.id === "ai-callout"), false, "Auto ai-callout must be suppressed while handoff-callout is active");
  assert.equal(ov.items.find((it) => it.id === "handoff-callout")?.text, "Please sign in");

  //      - deleting handoff-callout restores auto navigation callouts
  await fetch(`http://127.0.0.1:${gwPort}/overlay?id=handoff-callout`, { method: "DELETE", headers: auth });
  await postBrowser({ action: "open", url: "https://example.com/dashboard" });
  ov = await getOverlays();
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.text, "Opening https://example.com/dashboard");

  //      - anonymous warning callout (default id ai-callout) is also not overwritten by auto callouts
  await clearOverlays();
  await fetch(`http://127.0.0.1:${gwPort}/overlay`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ type: "callout", tone: "warning", text: "Manual warning banner", ttlMs: 0 }),
  });
  await postBrowser({ action: "open", url: "https://example.com/other" });
  ov = await getOverlays();
  assert.equal(ov.items.find((it) => it.id === "ai-callout")?.text, "Manual warning banner");
  await clearOverlays();

  //      - user takeover mid-browser RPC suppresses delayed _overlay cursor/box broadcast
  let releaseDelayedRpc;
  nextBrowserRpcReply = () =>
    new Promise((resolve) => {
      releaseDelayedRpc = resolve;
    });
  const pendingClick = postBrowser({ action: "click", ref: 11 });
  await new Promise((r) => setTimeout(r, 80));
  await fetch(`http://127.0.0.1:${gwPort}/control`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ control: "user" }),
  });
  releaseDelayedRpc({ exitCode: 0, result: { ok: true, action: "click" }, _overlay: { x: 222, y: 333 } });
  await pendingClick;
  ov = await getOverlays();
  assert.equal(ov.items.some((it) => it.type === "cursor"), false, "Stale _overlay cursor must not broadcast after human takeover");
  await fetch(`http://127.0.0.1:${gwPort}/control`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ control: "agent" }),
  });

  //      - slow open keeps pending navigation callout alive while in flight, resets TTL on success,
  //        and emits sanitized timeout/error feedback when navigation fails
  await clearOverlays();
  let releaseSlowOpen;
  nextBrowserRpcReply = () =>
    new Promise((resolve) => {
      releaseSlowOpen = resolve;
    });
  const slowOpenReq = postBrowser({ action: "open", url: "https://slow.example.com/path?token=sec_nav_1" });
  await new Promise((r) => setTimeout(r, 80));
  ov = await getOverlays();
  co = ov.items.find((it) => it.id === "ai-callout");
  assert.equal(co?.text, "Opening https://slow.example.com/path");
  assert.equal(co?.pending, true, "In-flight open callout must carry pending=true");
  assert.equal(co?.ttlMs, 32000, "In-flight open callout must outlive slow page loads");
  assert.equal(JSON.stringify(ov.items).includes("sec_nav_1"), false);
  releaseSlowOpen({ exitCode: 0, result: { ok: true, action: "open", url: "https://slow.example.com/path" } });
  await slowOpenReq;
  ov = await getOverlays();
  co = ov.items.find((it) => it.id === "ai-callout");
  assert.equal(co?.text, "Opening https://slow.example.com/path");
  assert.equal(co?.pending, undefined, "Settled open callout must clear pending indicator");
  assert.equal(co?.ttlMs, 4000, "Settled open callout must reset TTL to standard 4s fade");

  //      - navigation timeout updates callout clearly without leaking query strings or raw error payloads
  await clearOverlays();
  nextBrowserRpcReply = async () => ({
    exitCode: 1,
    result: { ok: false, errorCategory: "timeout", error: "Timeout 30000ms exceeded on https://blocked.example.com/?secret=leak9" },
  });
  await postBrowser({ action: "open", url: "https://blocked.example.com/check?secret=leak9" });
  ov = await getOverlays();
  co = ov.items.find((it) => it.id === "ai-callout");
  assert.equal(co?.text, "Timed out opening https://blocked.example.com/check");
  assert.equal(co?.pending, undefined);
  assert.equal(co?.ttlMs, 5000);
  assert.equal(JSON.stringify(ov.items).includes("leak9"), false);

  //      - navigation connection failure updates callout clearly, and quiet:true suppresses it
  await clearOverlays();
  nextBrowserRpcReply = async () => ({
    exitCode: 1,
    result: { ok: false, error: "net::ERR_CONNECTION_REFUSED at http://127.0.0.1/" },
  });
  await postBrowser({ action: "open", url: "https://ip138.example.com/?q=hidden" });
  ov = await getOverlays();
  co = ov.items.find((it) => it.id === "ai-callout");
  assert.equal(co?.text, "Failed to open https://ip138.example.com");
  assert.equal(co?.ttlMs, 5000);
  assert.equal(JSON.stringify(ov.items).includes("hidden"), false);

  await clearOverlays();
  await postBrowser({ action: "open", url: "https://quiet.example.com/", quiet: true });
  ov = await getOverlays();
  assert.equal(ov.items.some((it) => it.id === "ai-callout"), false, "quiet:true must suppress navigation error callout too");
  resetAutoReply();
  resetAutoReply();

  //      - takeover (both POST /control and Direct Takeover POST /viewer/control) removes stale automatic
  //        ai-cursor and ai-target-box and broadcasts overlay_sync, while preserving handoff-callout,
  //        tone: "warning" callouts, and manually created overlays.
  for (const controlPath of ["/control", "/viewer/control"]) {
    await clearOverlays();
    nextBrowserRpcReply = () => ({
      exitCode: 0,
      result: { ok: true, action: "click" },
      _overlay: { x: 420, y: 310, box: { x: 380, y: 290, width: 80, height: 40 } },
    });
    await postBrowser({ action: "click", ref: 7, intent: "Clicking target" });
    await fetch(`http://127.0.0.1:${gwPort}/overlay`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        items: [
          { id: "handoff-callout", type: "callout", tone: "warning", position: "top", text: "Please complete 2FA", ttlMs: 0 },
          { id: "custom-warn", type: "callout", tone: "warning", position: "top", text: "Keep warning", ttlMs: 0 },
          { id: "manual-guide-box", type: "box", x: 10, y: 10, width: 60, height: 30, ttlMs: 0 },
        ],
      }),
    });
    ov = await getOverlays();
    assert.ok(ov.items.some((it) => it.id === "ai-cursor"), `Precondition missing auto ai-cursor (${controlPath})`);
    assert.ok(ov.items.some((it) => it.id === "ai-target-box"), `Precondition missing auto ai-target-box (${controlPath})`);

    const sseBefore = sseEvents.length;
    const takeRes = await fetch(`http://127.0.0.1:${gwPort}${controlPath}`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ control: "user" }),
    });
    assert.equal(takeRes.status, 200);
    await new Promise((r) => setTimeout(r, 40));

    ov = await getOverlays();
    assert.equal(ov.items.some((it) => it.id === "ai-cursor"), false, `Auto ai-cursor must clear on ${controlPath} user`);
    assert.equal(ov.items.some((it) => it.id === "ai-target-box"), false, `Auto ai-target-box must clear on ${controlPath} user`);
    assert.ok(ov.items.some((it) => it.id === "handoff-callout"), `handoff-callout must survive ${controlPath} user`);
    assert.ok(ov.items.some((it) => it.id === "custom-warn"), `warning callout must survive ${controlPath} user`);
    assert.ok(ov.items.some((it) => it.id === "manual-guide-box"), `manual overlay must survive ${controlPath} user`);
    const syncAfter = sseEvents.slice(sseBefore).filter((e) => e.event === "overlay_sync");
    assert.ok(syncAfter.length >= 1, `Expected overlay_sync broadcast after ${controlPath} user`);
    const lastItems = syncAfter[syncAfter.length - 1].data.items;
    assert.equal(lastItems.some((it) => it.id === "ai-cursor" || it.id === "ai-target-box"), false);

    // Returning control clears only handoff warnings, including for Viewer clients.
    const beforeReturn = sseEvents.length;
    await fetch(`http://127.0.0.1:${gwPort}${controlPath}`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ control: "agent" }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const sync = sseEvents.slice(beforeReturn).filter((e) => e.event === "overlay_sync").at(-1);
    assert.ok(sync, "Return to agent must broadcast overlay_sync");
    for (const items of [sync.data.items, (await getOverlays()).items]) {
      assert.ok(!items.some((it) => it.id === "handoff-callout"));
      assert.ok(items.some((it) => it.id === "custom-warn"));
      assert.ok(items.some((it) => it.id === "manual-guide-box"));
    }
  }
  await clearOverlays();
  await fetch(`http://127.0.0.1:${gwPort}/overlay`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ id: "ai-cursor", type: "cursor", x: 50, y: 50, ttlMs: 0 }),
  });
  await fetch(`http://127.0.0.1:${gwPort}/control`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ control: "user" }),
  });
  assert.ok((await getOverlays()).items.some((it) => it.id === "ai-cursor"), "Manual ai-cursor must not be auto-cleared");
  await fetch(`http://127.0.0.1:${gwPort}/control`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ control: "agent" }),
  });
  await clearOverlays();
  resetAutoReply();

  // 4. Switch to human control -> POST /desktop MUST immediately return HTTP 409 handoff!
  await fetch(`http://127.0.0.1:${gwPort}/control`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ control: "user" }),
  });
  const xdotoolLinesBeforeBlock = readFileSync(xdotoolLogFile, "utf8").trim().split("\n").length;
  const blockedRes = await fetch(`http://127.0.0.1:${gwPort}/desktop`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ args: { action: "click", x: 100, y: 100 } }),
  });
  assert.equal(blockedRes.status, 409);
  const blockedBody = await blockedRes.json();
  assert.equal(blockedBody.handoff, true);
  const xdotoolLines2 = readFileSync(xdotoolLogFile, "utf8").trim().split("\n");
  assert.equal(xdotoolLines2.length, xdotoolLinesBeforeBlock, "Blocked desktop action must not invoke xdotool");

  // 5. DELETE /overlay clears all annotations
  const clr = await fetch(`http://127.0.0.1:${gwPort}/overlay`, { method: "DELETE", headers: auth }).then((r) => r.json());
  assert.equal(clr.count, 0);

  // 5b. GET /control/wait immediately broadcasts SSE waitingCount=1 on register and waitingCount=0 on abort/cleanup
  const ctrlEventsBeforeWait = sseEvents.filter((e) => e.event === "control").length;
  const waitAc = new AbortController();
  const pendingWait = fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&timeout=15000`, {
    headers: { authorization: `Bearer ${apiToken}` },
    signal: waitAc.signal,
  }).catch(() => null);
  await new Promise((r) => setTimeout(r, 120));
  const ctrlWhileWaiting = sseEvents.filter((e) => e.event === "control").slice(ctrlEventsBeforeWait);
  assert.ok(
    ctrlWhileWaiting.some((e) => e.data.waitingCount === 1 && e.data.userControl === true),
    `Expected immediate SSE control event with waitingCount=1, got ${JSON.stringify(ctrlWhileWaiting)}`,
  );
  waitAc.abort();
  await pendingWait;
  await new Promise((r) => setTimeout(r, 120));
  const ctrlAfterAbort = sseEvents.filter((e) => e.event === "control").slice(ctrlEventsBeforeWait);
  assert.equal(
    ctrlAfterAbort[ctrlAfterAbort.length - 1]?.data?.waitingCount,
    0,
    `Expected SSE control event with waitingCount=0 after waiter disconnect, got ${JSON.stringify(ctrlAfterAbort)}`,
  );

  // 6. POST /save lifecycle broadcasts:
  //    (a) normal save (willShutdown: false) -> saving -> running
  const lcBeforeManual = sseEvents.filter((e) => e.event === "lifecycle").length;
  const manualSavePromise = fetch(`http://127.0.0.1:${gwPort}/save`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ reason: "manual", restartChrome: true, willShutdown: false }),
  }).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 80));
  const midManualState = await fetch(`http://127.0.0.1:${gwPort}/viewer/state`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(midManualState.lifecycle, "saving", "Expected /viewer/state lifecycle='saving' mid-save");
  assert.equal(midManualState.lifecycleDetail.willShutdown, false);
  const manualSaveRes = await manualSavePromise;
  assert.equal(manualSaveRes.ok, true);
  await new Promise((r) => setTimeout(r, 80));
  const postManualState = await fetch(`http://127.0.0.1:${gwPort}/viewer/state`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(postManualState.lifecycle, "running", "Expected /viewer/state lifecycle='running' after non-shutdown save");
  const manualLcEvents = sseEvents.filter((e) => e.event === "lifecycle").slice(lcBeforeManual);
  assert.equal(manualLcEvents.length, 2, `Expected [saving, running], got ${JSON.stringify(manualLcEvents)}`);
  assert.equal(manualLcEvents[0].data.phase, "saving");
  assert.equal(manualLcEvents[0].data.willShutdown, false);
  assert.equal(manualLcEvents[1].data.phase, "running");

  //    (b) shutdown save (willShutdown: true) -> saving (willShutdown: true) -> shutting_down
  const lcBeforeDown = sseEvents.filter((e) => e.event === "lifecycle").length;
  const downSavePromise = fetch(`http://127.0.0.1:${gwPort}/save`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ reason: "down", restartChrome: false, willShutdown: true }),
  }).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 80));
  const midDownState = await fetch(`http://127.0.0.1:${gwPort}/viewer/state`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(midDownState.lifecycle, "saving");
  assert.equal(midDownState.lifecycleDetail.willShutdown, true);
  const downSaveRes = await downSavePromise;
  assert.equal(downSaveRes.ok, true);
  await new Promise((r) => setTimeout(r, 80));
  const postDownState = await fetch(`http://127.0.0.1:${gwPort}/viewer/state`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(postDownState.lifecycle, "shutting_down");
  assert.equal(postDownState.lifecycleDetail.archive, "state-down.tar.zst.enc");
  const downLcEvents = sseEvents.filter((e) => e.event === "lifecycle").slice(lcBeforeDown);
  assert.equal(downLcEvents.length, 2, `Expected [saving, shutting_down], got ${JSON.stringify(downLcEvents)}`);
  assert.equal(downLcEvents[0].data.phase, "saving");
  assert.equal(downLcEvents[0].data.willShutdown, true);
  assert.equal(downLcEvents[1].data.phase, "shutting_down");
  assert.equal(downLcEvents[1].data.archive, "state-down.tar.zst.enc");

  // 7. Static & structural guard audit of runtime/viewer.html (freeze last frame, offline card, mobile clarity/fullscreen/landscape/shortcuts)
  const viewerHtml = readFileSync(join(ROOT, "runtime", "viewer.html"), "utf8");
  const viewerI18n = readFileSync(join(ROOT, "runtime", "viewer-i18n.mjs"), "utf8");
  assert.ok(viewerHtml.includes('es.addEventListener("lifecycle"'), "viewer.html must listen to SSE lifecycle");
  assert.ok(viewerHtml.includes('report("lifecycle"'), "viewer.html must forward lifecycle via postMessage bridge");
  assert.ok(
    viewerHtml.includes('t("lifecycle.titlePoweredOff")') && viewerI18n.includes("云桌面已关机"),
    "viewer.html missing localized Powered Off frosted card",
  );
  assert.ok(
    viewerHtml.includes("云桌面连接已断开") && viewerHtml.includes("云桌面已自动休眠或到期回收"),
    "viewer.html missing localized Offline / Recycled frosted card",
  );
  assert.ok(
    viewerHtml.includes('t("hud.statusOfflineSaved")') && viewerI18n.includes("Offline · Saved"),
    "viewer.html missing Offline · Saved HUD state",
  );
  assert.ok(viewerHtml.includes("重新连接"), "viewer.html missing localized reconnect button");
  assert.ok(viewerHtml.includes("handoffBar"), "viewer.html missing floating handoffBar");
  assert.ok(viewerHtml.includes("handoffReturnBtn"), "viewer.html missing clickable handoffReturnBtn");
  assert.ok(
    viewerHtml.includes('data-i18n="hud.doneReturnToAgent"') && viewerI18n.includes("✓ Done · Return to Agent"),
    "viewer.html missing prominent Done · Return to Agent copy",
  );
  assert.ok(viewerHtml.includes("waiting-pulse"), "viewer.html missing pulsing HUD button class");
  assert.ok(viewerHtml.includes("positionHandoffBar"), "viewer.html missing visible-canvas positioning for handoffBar");
  assert.ok(viewerHtml.includes("if (frameFrozen) return;"), "viewer.html must freeze canvas drawing when frameFrozen=true");
  // Mobile viewport meta, pendingStill crisp frame queue, collapsible HUD, Landscape Fill, Fullscreen hiding, Toast bottom positioning & safe-area probe
  assert.ok(viewerHtml.includes("viewport-fit=cover"), "viewer.html missing viewport-fit=cover");
  assert.ok(viewerHtml.includes('name="apple-mobile-web-app-capable"'), "viewer.html missing apple-mobile-web-app-capable");
  assert.ok(viewerHtml.includes('name="mobile-web-app-capable"'), "viewer.html missing mobile-web-app-capable");
  assert.ok(viewerHtml.includes('name="theme-color"'), "viewer.html missing theme-color");
  assert.ok(viewerHtml.includes("./viewer-math.mjs"), "viewer.html must import ./viewer-math.mjs");
  assert.ok(viewerHtml.includes("pendingStill"), "viewer.html must queue pendingStill when stillImgBusy=true");
  assert.ok(viewerHtml.includes("hudMenuBtn"), "viewer.html missing collapsible HUD menu button");
  assert.ok(viewerHtml.includes("landscapeBtn"), "viewer.html missing Landscape Fill button");
  assert.ok(viewerHtml.includes("fullscreenBtn"), "viewer.html missing Fullscreen button");
  assert.ok(viewerHtml.includes("qualityBtn"), "viewer.html missing HD/SD quality button");
  assert.ok(viewerHtml.includes("mobileDock") && viewerHtml.includes("mobileBar"), "viewer.html missing mobile shortcut bar");
  assert.ok(viewerHtml.includes("imeComposer") && viewerHtml.includes("粘贴/输中文"), "viewer.html missing Chinese IME / paste composer");
  assert.ok(viewerHtml.includes("toggleFullscreen") && viewerHtml.includes("setLandscapeFill") && viewerHtml.includes("toggleZoom2x"), "viewer.html missing mobile viewport helpers");
  // iPhone Safari polish assertions:
  // (a) Toast positioned at bottom safe-area with pointer-events: none (never top over HUD)
  const toastCssBlock = viewerHtml.slice(viewerHtml.indexOf("#toast {"), viewerHtml.indexOf("#handoffBar {"));
  assert.ok(toastCssBlock.includes("bottom: calc(18px + var(--cd-sab))"), "Toast must be anchored at bottom safe-area");
  assert.equal(toastCssBlock.includes("top:"), false, "Toast must NOT use top positioning over HUD");
  assert.ok(toastCssBlock.includes("pointer-events: none"), "Toast must have pointer-events: none");
  assert.ok(viewerHtml.includes("function positionToast()"), "viewer.html must dynamically shift toast above mobileDock/handoffBar");
  // (b) Hide ineffective fullscreen buttons when fullscreenEnabled is false (iOS Safari / WebView)
  assert.ok(viewerHtml.includes("function supportsNativeFullscreen()"), "viewer.html missing supportsNativeFullscreen check");
  assert.ok(viewerHtml.includes("doc.fullscreenEnabled || doc.webkitFullscreenEnabled"), "supportsNativeFullscreen must check fullscreenEnabled");
  assert.ok(viewerHtml.includes('fullscreenBtn.style.display = nativeFs ? "" : "none"'), "Must hide HUD fullscreenBtn when native fullscreen unsupported");
  assert.ok(viewerHtml.includes('barFullscreenBtn.style.display = nativeFs ? "" : "none"'), "Must hide mobile bar fullscreenBtn when native fullscreen unsupported");
  // (c) Auto-collapse mobile HUD menu after toggling Landscape Fill, HD/SD quality, or stream Mode
  assert.ok(viewerHtml.includes("function autoCollapseHudIfMobile()"), "viewer.html missing autoCollapseHudIfMobile()");
  const setLandscapeBlock = viewerHtml.slice(viewerHtml.indexOf("function setLandscapeFill("), viewerHtml.indexOf("function toggleZoom2x("));
  assert.ok(setLandscapeBlock.includes("autoCollapseHudIfMobile()"), "setLandscapeFill must auto-collapse mobile HUD");
  const toggleQualityBlock = viewerHtml.slice(viewerHtml.indexOf("function toggleQuality("), viewerHtml.indexOf("function positionHandoffBar("));
  assert.ok(toggleQualityBlock.includes("autoCollapseHudIfMobile()"), "toggleQuality must auto-collapse mobile HUD");
  // (d) Safe-area probe & visualViewport integration
  assert.ok(viewerHtml.includes('id="safeAreaProbe"'), "viewer.html missing #safeAreaProbe");
  assert.ok(viewerHtml.includes("function readSafeAreaInsets()"), "viewer.html missing readSafeAreaInsets()");
  assert.ok(viewerHtml.includes("window.visualViewport"), "viewer.html must integrate visualViewport");
  // (e) Built-in multi-provider voice copilot UI & iOS Safari audio unlock hooks
  assert.ok(viewerHtml.includes('id="voiceBtn"'), "viewer.html missing #voiceBtn");
  assert.ok(viewerHtml.includes('id="barVoiceBtn"'), "viewer.html missing #barVoiceBtn");
  assert.ok(viewerHtml.includes('id="voiceProviderSelect"'), "viewer.html missing #voiceProviderSelect");
  assert.ok(viewerHtml.includes('id="voiceStrip"') && viewerHtml.includes('id="voiceStripProvider"'), "viewer.html missing collapsible #voiceStrip");
  const audioResponse = await fetch(`http://127.0.0.1:${gwPort}/viewer/live-audio.mjs`);
  assert.equal(audioResponse.status, 200);
  const audioModule = await audioResponse.text();
  assert.ok(viewerHtml.includes("voice.unlock()") && audioModule.includes("ctx.resume()"), "missing synchronous audio unlock");
  assert.ok(audioModule.includes("AudioWorkletProcessor") && audioModule.includes("createScriptProcessor"), "viewer.html must support AudioWorklet + ScriptProcessorNode fallback");
  assert.ok(viewerHtml.includes('withTicket("./live/providers")'), "viewer.html must fetch ./live/providers");
  assert.ok(viewerHtml.includes("./live?"), "viewer.html must connect WSS ./live");

  // Verify gateway serves client viewer ES modules statically (and NEVER exposes server-side viewer-tools.mjs)
  const mathResp = await fetch(`http://127.0.0.1:${gwPort}/viewer/viewer-math.mjs`);
  assert.equal(mathResp.status, 200, "Gateway must serve /viewer/viewer-math.mjs");
  assert.ok((await mathResp.text()).includes("computeViewportLayout"));
  const overlayModResp = await fetch(`http://127.0.0.1:${gwPort}/viewer/viewer-overlay.mjs`);
  assert.equal(overlayModResp.status, 200, "Gateway must serve /viewer/viewer-overlay.mjs");
  const overlayModSrc = await overlayModResp.text();
  assert.ok(overlayModSrc.includes("createOverlayRenderer"));
  const drawerModResp = await fetch(`http://127.0.0.1:${gwPort}/viewer/viewer-drawer.mjs`);
  assert.equal(drawerModResp.status, 200, "Gateway must serve /viewer/viewer-drawer.mjs");
  assert.ok((await drawerModResp.text()).includes("createToolDrawerController"));
  const serverOnlyResp = await fetch(`http://127.0.0.1:${gwPort}/viewer/viewer-tools.mjs`);
  assert.notEqual(serverOnlyResp.status, 200, "Server-side viewer-tools.mjs must NEVER be exposed under /viewer/");

  // Ensure ws.onclose does NOT call startNoVnc() directly — must probe ./state via handleTransportDisconnect()
  const onCloseBlock = viewerHtml.slice(viewerHtml.indexOf("ws.onclose = () => {"), viewerHtml.indexOf("ws.onerror = () => {"));
  assert.ok(onCloseBlock.includes("handleTransportDisconnect"), "ws.onclose must delegate to handleTransportDisconnect");
  assert.equal(onCloseBlock.includes("startNoVnc("), false, "ws.onclose must NOT blindly call startNoVnc()");
  // Ensure startNoVnc() is guarded by lifecyclePhase === "running" and ./state probe
  assert.ok(viewerHtml.includes('if (isLifecycleInactive() || lifecyclePhase !== "running") return;'));
  assert.ok(viewerHtml.includes("class ViewerInputTransport"), "viewer.html must use clean-room ViewerInputTransport");
  assert.ok(viewerHtml.includes('withTicket("./state")'), "viewer.html must probe ./state before noVNC fallback");
  // (f) Skydive overlay renderer fixes (modularized in viewer-overlay.mjs): callout DOM reuse, clickSeq ripple key, warning z-index
  assert.ok(viewerHtml.includes("./viewer-overlay.mjs"), "viewer.html must import ./viewer-overlay.mjs");
  assert.ok(viewerHtml.includes("./viewer-drawer.mjs"), "viewer.html must import ./viewer-drawer.mjs");
  assert.ok(overlayModSrc.includes("const calloutEls = new Map()"), "viewer-overlay.mjs must reuse callout DOM elements to prevent flicker");
  assert.equal(overlayModSrc.includes('overlayCallouts.innerHTML = ""'), false, "viewer-overlay.mjs must not wipe overlayCallouts on every sync");
  assert.ok(overlayModSrc.includes("cursorItem.clickSeq"), "viewer-overlay.mjs must deduplicate click ripples with clickSeq");
  assert.ok(viewerHtml.includes(".skydive-callout.tone-warning") && viewerHtml.includes("z-index: 2"), "warning callout must stack above normal callouts");
  assert.ok(viewerHtml.includes("var(--cd-callout-top, 60px)"), "top callout CSS must default below #hud via --cd-callout-top");
  assert.ok(viewerHtml.includes("function positionTopCallouts()"), "viewer.html must dynamically compute top callout clearance below #hud");
  assert.ok(viewerHtml.includes("ResizeObserver"), "viewer.html should observe #hud resize for top callout avoidance");

  // (g) Pure top-callout HUD avoidance math across desktop/laptop/wrapped/mobile/embed viewports
  const l2560 = computeViewportLayout({ vw: 2560, vh: 1236 });
  const top2560Exp = computeTopCalloutTop({ layout: l2560, hudRect: { left: 1409, right: 2550, top: 8, bottom: 47, width: 1141, height: 39 } });
  assert.ok(l2560.rect.top + top2560Exp * l2560.scale >= 47 + 10, `2560x1236 expanded HUD overlap: desktop top=${top2560Exp}`);
  const top2560Col = computeTopCalloutTop({ layout: l2560, hudRect: { left: 2330, right: 2550, top: 8, bottom: 47, width: 220, height: 39 } });
  assert.equal(top2560Col, 14, "2560x1236 collapsed HUD on far right should stay at default 14px");

  const l1440 = computeViewportLayout({ vw: 1440, vh: 900 });
  const top1440Exp = computeTopCalloutTop({ layout: l1440, hudRect: { left: 289, right: 1430, top: 8, bottom: 47, width: 1141, height: 39 } });
  assert.ok(l1440.rect.top + top1440Exp * l1440.scale >= 47 + 10);

  const l1280 = computeViewportLayout({ vw: 1280, vh: 800 });
  const top1280Wrap = computeTopCalloutTop({ layout: l1280, hudRect: { left: 80, right: 1270, top: 8, bottom: 84, width: 1190, height: 76 } });
  assert.ok(l1280.rect.top + top1280Wrap * l1280.scale >= 84 + 10, "wrapped 2-line HUD must push callout below 84px");

  const lPhone = computeViewportLayout({ vw: 390, vh: 844, safeInsets: { top: 47 } });
  const topPhone = computeTopCalloutTop({ layout: lPhone, hudRect: { left: 200, right: 380, top: 55, bottom: 90, width: 180, height: 35 }, safeTop: 47 });
  assert.equal(topPhone, 14, "letterboxed portrait phone has plenty of top black bar so callout stays at 14px");

  assert.equal(computeTopCalloutTop({ layout: l1280, hudRect: null }), 14, "hidden/embed HUD keeps default 14px");
  const topTiny = computeTopCalloutTop({ layout: computeViewportLayout({ vw: 1280, vh: 80 }), hudRect: { left: 0, right: 1280, top: 0, bottom: 75, width: 1280, height: 75 } });
  assert.ok(topTiny <= DEFAULT_DESK_H - 120, `top callout must stay clamped inside desktop frame: ${topTiny}`);

  // (h) Viewer ticket redirect preserves quality=ultra/hd/sd and drops unknown values
  const tResp = await fetch(`http://127.0.0.1:${gwPort}/viewer-ticket`, { method: "POST", headers: auth });
  const tData = await tResp.json();
  const rUltra = await fetch(`http://127.0.0.1:${gwPort}/viewer?ticket=${encodeURIComponent(tData.ticket)}&quality=ultra`, { redirect: "manual" });
  assert.equal(rUltra.status, 302);
  assert.equal(rUltra.headers.get("location"), "/viewer/index.html?quality=ultra");
  const rBogus = await fetch(`http://127.0.0.1:${gwPort}/viewer?ticket=${encodeURIComponent(tData.ticket)}&quality=bogus`, { redirect: "manual" });
  assert.equal(rBogus.status, 302);
  assert.equal(rBogus.headers.get("location"), "/viewer/index.html");
  assert.ok(viewerHtml.includes("avc1.640028") && viewerHtml.includes("probeH264Support"), "viewer.html must probe High profile support before configuring VideoDecoder");
  assert.ok(viewerHtml.includes("createStillLockState") && viewerHtml.includes("shouldDrawVideoFrame"), "viewer.html must use stillLock to protect crisp still frames while continuing H.264 decode");
  assert.ok(viewerHtml.includes("function applyDesktopResolution(") && viewerHtml.includes('id="resBadge"'), "viewer.html must expose dynamic applyDesktopResolution and #resBadge");
  assert.ok(viewerHtml.includes('id="drawerResPresets"') && viewerHtml.includes('id="drawerResFitBtn"'), "viewer.html must expose drawer live resolution controls");
  assert.ok(viewerHtml.includes('es.addEventListener("resolution"'), "viewer.html must listen to SSE resolution events");

  // (i) Dynamic resolution parser, H.264 level/codec math, viewport inverse-mapping, and high-res gateway clamp
  {
    assert.equal(DEFAULT_WIDTH, 1920);
    assert.equal(DEFAULT_HEIGHT, 1080);
    assert.deepEqual(parseResolutionSpec(""), { width: 1920, height: 1080, resolution: "1920x1080", spec: "default", source: "default", warning: null });
    assert.deepEqual(parseResolutionSpec("default"), { width: 1920, height: 1080, resolution: "1920x1080", spec: "default", source: "default", warning: null });
    assert.equal(parseResolutionSpec("1280x800").resolution, "1280x800");
    assert.equal(parseResolutionSpec("auto", { cpuCount: 1 }).resolution, "1280x800");
    assert.equal(parseResolutionSpec("auto", { cpuCount: 2 }).resolution, "1280x800");
    assert.equal(parseResolutionSpec("auto", { cpuCount: 4 }).resolution, "1920x1200");
    assert.equal(parseResolutionSpec("auto", { cpuCount: 16 }).resolution, "1920x1200");
    assert.equal(parseResolutionSpec("1920X1080").resolution, "1920x1080");
    assert.equal(parseResolutionSpec("2560x1440").resolution, "2560x1440");
    assert.equal(parseResolutionSpec("640x480").resolution, "640x480");
    assert.equal(parseResolutionSpec("3840x2160").resolution, "3840x2160");
    assert.equal(parseResolutionSpec("1366x768").resolution, "1366x768");
    for (const bad of ["1281x800", "1280x801", "320x240", "4096x2160", "notares", "1920x", "-1280x800"]) {
      assert.throws(() => parseResolutionSpec(bad, { strict: true }), `strict must reject ${bad}`);
      const fb = parseResolutionSpec(bad, { strict: false });
      assert.equal(fb.resolution, "1920x1080", `non-strict must fall back for ${bad}`);
      assert.equal(fb.source, "fallback");
      assert.ok(fb.warning && fb.warning.includes("1920x1080"));
    }
    assert.deepEqual(computeLightFrameSize(1280, 800), { width: 640, height: 400 });
    assert.deepEqual(computeLightFrameSize(1920, 1200), { width: 640, height: 400 });
    assert.deepEqual(computeLightFrameSize(1920, 1080), { width: 640, height: 360 });
    assert.deepEqual(computeLightFrameSize(), { width: 640, height: 360 });
    assert.deepEqual(computeLightFrameSize(2560, 1440), { width: 640, height: 360 });

    // CLI helper resolution.mjs --resolve
    const { spawnSync } = await import("node:child_process");
    const resScript = join(ROOT, "runtime", "resolution.mjs");
    const cliDefault = spawnSync(process.execPath, [resScript, "--resolve"], {
      env: { ...process.env, CLOUDDIVE_RESOLUTION: "" },
      encoding: "utf8",
    });
    assert.equal(cliDefault.status, 0);
    assert.equal(cliDefault.stdout.trim(), "1920 1080");
    const cliAuto2 = spawnSync(process.execPath, [resScript, "--resolve", "--cpus", "2"], {
      env: { ...process.env, CLOUDDIVE_RESOLUTION: "auto" },
      encoding: "utf8",
    });
    assert.equal(cliAuto2.status, 0);
    assert.equal(cliAuto2.stdout.trim(), "1280 800");
    const cliAuto4 = spawnSync(process.execPath, [resScript, "--resolve", "--cpus", "4"], {
      env: { ...process.env, CLOUDDIVE_RESOLUTION: "auto" },
      encoding: "utf8",
    });
    assert.equal(cliAuto4.status, 0);
    assert.equal(cliAuto4.stdout.trim(), "1920 1200");
    const cliBad = spawnSync(process.execPath, [resScript, "--resolve"], {
      env: { ...process.env, CLOUDDIVE_RESOLUTION: "--weird" },
      encoding: "utf8",
    });
    assert.equal(cliBad.status, 0);
    assert.equal(cliBad.stdout.trim(), "1920 1080");
    assert.ok(cliBad.stderr.includes("warning:"));

    // ITU-T H.264 Table A-1 dynamic level & avcCodec
    assert.equal(avcCodecForQuality("sd", 1280, 800), "avc1.42E01F");
    assert.equal(avcCodecForQuality("hd", 1280, 800), "avc1.640028");
    assert.equal(avcCodecForQuality("hd", 1440, 900), "avc1.640028");
    assert.equal(avcCodecForQuality("sd", 1920, 1080), "avc1.42E028");
    assert.equal(avcCodecForQuality("hd", 1920, 1080), "avc1.640028");
    assert.equal(avcCodecForQuality("ultra", 1920, 1080), "avc1.640028");
    assert.equal(resolveH264Level({ width: 1920, height: 1080, fps: 20, profile: "baseline" }).level, "4.0");
    // 1920x1200 = 120x75 = 9,000 MBs > 8,704 (Level 4.2 MaxFS) -> Level 5.0 (0x32)
    assert.equal(avcCodecForQuality("hd", 1920, 1200), "avc1.640032");
    assert.equal(avcCodecForQuality("sd", 1920, 1200), "avc1.42E032");
    assert.equal(resolveH264Level({ width: 1920, height: 1200, fps: 20, profile: "high" }).level, "5.0");
    // 2560x1440 = 160x90 = 14,400 MBs -> 5.0 @ 20fps, 5.1 @ 45fps
    assert.equal(avcCodecForQuality("hd", 2560, 1440, 20), "avc1.640032");
    assert.equal(avcCodecForQuality("hd", 2560, 1440, 45), "avc1.640033");
    // 3840x2160 = 240x135 = 32,400 MBs -> 5.1 @ 20fps
    assert.equal(avcCodecForQuality("hd", 3840, 2160, 20), "avc1.640033");
    const args1920 = buildH264Args(":99", 1920, 1200, "hd", 20, { cpuCount: 4 });
    assert.equal(args1920[args1920.indexOf("-video_size") + 1], "1920x1200");
    assert.equal(args1920[args1920.indexOf("-level") + 1], "5.0");
    assert.equal(args1920[args1920.indexOf("-preset") + 1], "ultrafast");
    assert.equal(args1920[args1920.indexOf("-threads") + 1], "2");
    const spec1920 = resolveH264EncodingSpec("hd", 1920, 1200, 20, { cpuCount: 4 });
    assert.equal(spec1920.bitrate, "5400k");
    assert.equal(spec1920.maxrate, "7100k");
    assert.equal(spec1920.bufsize, "3600k");
    assert.equal(spec1920.preset, "ultrafast");
    assert.equal(resolveH264EncodingSpec("hd", 1920, 1080, 20, { cpuCount: 4 }).bitrate, "5100k");
    assert.equal(resolveH264EncodingSpec("hd", 2560, 1440, 20, { cpuCount: 4 }).maxrate, "9000k");
    assert.equal(resolveH264EncodingSpec("ultra", 3840, 2160, 20, { cpuCount: 4 }).maxrate, "12000k");
    assert.equal(maxStillPngBytesFor(1280, 800), MAX_STILL_PNG_BYTES);
    assert.ok(maxStillPngBytesFor(1920, 1080) > MAX_STILL_PNG_BYTES);
    assert.equal(maxStillPngBytesFor(), maxStillPngBytesFor(1920, 1080));
    assert.ok(maxStillPngBytesFor(1920, 1200) > MAX_STILL_PNG_BYTES);
    assert.equal(maxStillPngBytesFor(3840, 2160), 5 * 1024 * 1024);

    // Viewport layout & inverse mapping at 1920x1200 (normal & rotated)
    const layHi = computeViewportLayout({ vw: 1920, vh: 1200, deskW: 1920, deskH: 1200 });
    const ptClient = mapDesktopToClient(1850, 1150, layHi);
    assert.deepEqual(mapClientToDesktop(ptClient.x, ptClient.y, layHi), { x: 1850, y: 1150 });
    const layRot = computeViewportLayout({ vw: 390, vh: 844, deskW: 2560, deskH: 1440, rotated: true });
    const ptRot = mapDesktopToClient(2500, 1400, layRot);
    const ptBack = mapClientToDesktop(ptRot.x, ptRot.y, layRot);
    assert.ok(ptBack && Math.abs(ptBack.x - 2500) <= 2 && Math.abs(ptBack.y - 1400) <= 2, JSON.stringify(ptBack));

    // StreamHub setResolution updates stats and broadcasts new hello with updated avcCodec
    const startedSizes = [];
    const { createServer: createHttpSrv } = await import("node:http");
    const rHub = createStreamHub({
      width: 1280,
      height: 800,
      capabilitiesOverride: { hasFfmpeg: true, hasH264: true, hasPng: true },
      customProducerFactory: {
        startH264({ quality, width, height }) {
          startedSizes.push(`${width}x${height}:${quality}`);
          return { kill() {} };
        },
        captureStill: async () => null,
      },
    });
    const rSrv = createHttpSrv();
    rSrv.on("upgrade", (req, sock, head) => void rHub.handleUpgrade(req, sock, head));
    await new Promise((r) => rSrv.listen(0, "127.0.0.1", r));
    const rPort = rSrv.address().port;
    const rxList = [];
    const rSock = createConnection({ host: "127.0.0.1", port: rPort });
    let rBuf = Buffer.alloc(0);
    let rUp = false;
    await new Promise((resolve, reject) => {
      rSock.on("error", reject);
      rSock.on("connect", () => {
        const key = Buffer.from("cd-res-test-key!").toString("base64");
        rSock.write(
          `GET /viewer/stream?codec=h264&quality=hd HTTP/1.1\r\nHost: 127.0.0.1:${rPort}\r\nUpgrade: websocket\r\n` +
          `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      rSock.on("data", (chunk) => {
        rBuf = Buffer.concat([rBuf, chunk]);
        if (!rUp) {
          const idx = rBuf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          rBuf = rBuf.subarray(idx + 4);
          rUp = true;
          resolve();
        }
        const { frames, remaining } = decodeWsFrames(rBuf);
        rBuf = remaining;
        for (const f of frames) {
          if (f.opcode === 0x01) {
            try { rxList.push(JSON.parse(f.payload.toString("utf8"))); } catch {}
          }
        }
      });
    });
    const waitHello = async (pred) => {
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        const found = rxList.find((m) => m.type === "hello" && pred(m));
        if (found) return found;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for hello; got ${JSON.stringify(rxList)}`);
    };
    try {
      const h0 = await waitHello(() => true);
      assert.equal(h0.width, 1280);
      assert.equal(h0.height, 800);
      assert.equal(h0.resolutionSwitchable, false);
      assert.deepEqual(h0.availableResolutions, [...PRESET_RESOLUTIONS]);
      assert.equal(h0.avcCodec, "avc1.640028");
      assert.ok(Number.isInteger(h0.streamGen) && h0.streamGen >= 1);
      assert.equal(rHub.setResolution(1920, 1200), true);
      const h1 = await waitHello((m) => m.width === 1920);
      assert.ok(h1.streamGen > h0.streamGen);
      assert.equal(h1.height, 1200);
      assert.equal(h1.resolution, "1920x1200");
      assert.equal(h1.avcCodec, "avc1.640032");
      assert.equal(rHub.stats().resolution, "1920x1200");
      assert.ok(startedSizes.includes("1920x1200:hd"), JSON.stringify(startedSizes));
    } finally {
      rSock.destroy();
      rHub.shutdown();
      rSrv.close();
    }

    // Spawn secondary server.mjs at 1920x1200 and verify /health, /status, /overlay, /desktop, /viewer/resolution 501
    const hiState = mkdtempSync(join(tmpdir(), "clouddive-hi-st-"));
    const hiRun = mkdtempSync(join(tmpdir(), "clouddive-hi-rn-"));
    const hiProbe = createNetServer();
    await new Promise((r) => hiProbe.listen(0, "127.0.0.1", r));
    const hiPort = hiProbe.address().port;
    await new Promise((r) => hiProbe.close(r));
    writeFileSync(join(hiState, "ready"), "");
    const hiChild = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        CLOUDDIVE_HOST: "127.0.0.1",
        CLOUDDIVE_PORT: String(hiPort),
        CLOUDDIVE_STATE_DIR: hiState,
        CLOUDDIVE_RUN_DIR: hiRun,
        CLOUDDIVE_STATE_SCRIPT: join(fakeRuntimeDir, "state.py"),
        CLOUDDIVE_XDOTOOL_BIN: fakeXdotool,
        CLOUDDIVE_CWD: workDir,
        CLOUDDIVE_API_TOKEN: apiToken,
        CLOUDDIVE_ARCHIVE_KEY: "v2-test-archive-key-0123456789abcdef",
        CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
        CLOUDDIVE_RESOLUTION: "1920x1200",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${hiPort}/health`);
          if (r.status === 200) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      const hiHealth = await (await fetch(`http://127.0.0.1:${hiPort}/health`)).json();
      assert.equal(hiHealth.width, 1920);
      assert.equal(hiHealth.height, 1200);
      assert.equal(hiHealth.resolution, "1920x1200");
      assert.equal(hiHealth.resolutionSwitchable, false);
      assert.deepEqual(hiHealth.availableResolutions, [...PRESET_RESOLUTIONS]);

      const hiStatus = await (await fetch(`http://127.0.0.1:${hiPort}/status`, { headers: auth })).json();
      assert.equal(hiStatus.width, 1920);
      assert.equal(hiStatus.height, 1200);
      assert.ok(Number.isInteger(hiStatus.cpus) && hiStatus.cpus >= 1);

      const hiOv = await (await fetch(`http://127.0.0.1:${hiPort}/overlay`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ type: "cursor", x: 3000, y: 2000 }),
      })).json();
      assert.equal(hiOv.items[0].x, 1920);
      assert.equal(hiOv.items[0].y, 1200);

      const hiClick = await (await fetch(`http://127.0.0.1:${hiPort}/desktop`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ action: "click", x: 3000, y: 2000 }),
      })).json();
      assert.equal(hiClick.result.x, 1919);
      assert.equal(hiClick.result.y, 1199);
      assert.equal(hiClick.result.width, 1920);
      assert.equal(hiClick.result.height, 1200);

      const hiResResp = await fetch(`http://127.0.0.1:${hiPort}/viewer/resolution`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ resolution: "2560x1440" }),
      });
      assert.equal(hiResResp.status, 501);
      const hiResBody = await hiResResp.json();
      assert.equal(hiResBody.resolutionSwitchable, false);
      assert.equal(hiResBody.restartRequired, true);
    } finally {
      hiChild.kill("SIGKILL");
      rmSync(hiState, { recursive: true, force: true });
      rmSync(hiRun, { recursive: true, force: true });
    }
  }

  sseAbort.abort();
  await pumpSse;
  console.log("PASS test_skydive.mjs (H.264+MJPEG HD/SD + 4:4:4 StillJPEG, 90deg Landscape Fill math, Overlay SSE+TTL, /desktop 409, ViewerInputTransport, lifecycle SSE + mobile viewer guard)");
} finally {
  child.kill("SIGKILL");
  try { fakeAutoSrv.close(); } catch {}
  rmSync(fakeRuntimeDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(runDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
}
