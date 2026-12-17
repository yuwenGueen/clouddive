#!/usr/bin/env node
// Dual-mode high-speed video streaming engine for CloudDive Cloud Skydive.
// Zero external dependencies: pure Node.js 22 RFC 6455 WebSocket + ffmpeg x11grab.
//
// Binary frame format (13-byte header + raw payload):
//   [0]      uint8    frameType:
//                       0x01 = H.264 Annex-B Keyframe (IDR with inline SPS+PPS)
//                       0x02 = H.264 Annex-B Delta frame
//                       0x03 = Crisp Still frame (lossless PNG or 4:4:4 JPEG -q:v 1 after ~350ms settle)
//                       0x04 = Motion JPEG (fallback stream when WebCodecs unavailable)
//   [1..4]   uint32be sequence number
//   [5..12]  float64be server timestamp (Date.now())
//   [13..N]  raw H.264 Annex-B access unit OR raw JPEG bytes

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export const FRAME_H264_KEY = 0x01;
export const FRAME_H264_DELTA = 0x02;
export const FRAME_STILL_JPEG = 0x03;
export const FRAME_STILL = FRAME_STILL_JPEG;
export const FRAME_MOTION_JPEG = 0x04;

export const STILL_SETTLE_MS = 350;
export const STILL_PROTOCOL_VERSION = 2;
export const H264_GOP_FRAMES = 120;
export const H264_KEYINT_MIN_FRAMES = 60;
export const MOTION_FRAME_THRESHOLD_BYTES = 2400;
export const MAX_STILL_PNG_BYTES = 1536 * 1024; // 1.5 MiB cap before falling back to 4:4:4 JPEG
export const QUALITY_ORDER = Object.freeze(["sd", "hd", "ultra"]);
export const QUALITY_PROFILES = Object.freeze({
  sd: Object.freeze({
    bitrate: "2000k",
    maxrate: "2800k",
    bufsize: "1400k",
    profile: "baseline",
    level: "3.1",
    preset: "ultrafast",
    avcCodec: "avc1.42E01F",
    mjpegQv: "5",
  }),
  hd: Object.freeze({
    bitrate: "6000k",
    maxrate: "8000k",
    bufsize: "3600k",
    profile: "high",
    level: "4.0",
    preset: "superfast",
    avcCodec: "avc1.640028",
    mjpegQv: "2",
  }),
  ultra: Object.freeze({
    bitrate: "9000k",
    maxrate: "12000k",
    bufsize: "5000k",
    profile: "high",
    level: "4.0",
    preset: "superfast",
    avcCodec: "avc1.640028",
    mjpegQv: "1",
  }),
});

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_SOCKET_BACKLOG = 2 * 1024 * 1024;

export function normalizeQuality(raw) {
  const q = String(raw || "hd").trim().toLowerCase();
  return q === "sd" || q === "ultra" ? q : "hd";
}

export function avcCodecForQuality(quality = "hd") {
  return QUALITY_PROFILES[normalizeQuality(quality)].avcCodec;
}

export function detectStillFormat(buf) {
  if (
    buf &&
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "png";
  }
  return "jpeg";
}

export function buildH264Args(display, width, height, quality = "hd") {
  const spec = QUALITY_PROFILES[normalizeQuality(quality)];
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-framerate", "20", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-an", "-c:v", "libx264", "-preset", spec.preset, "-tune", "zerolatency",
    "-pix_fmt", "yuv420p", "-profile:v", spec.profile, "-level", spec.level,
    "-g", String(H264_GOP_FRAMES), "-keyint_min", String(H264_KEYINT_MIN_FRAMES), "-sc_threshold", "0",
    "-b:v", spec.bitrate, "-maxrate", spec.maxrate, "-bufsize", spec.bufsize,
    "-x264-params", "repeat-headers=1:annexb=1:aud=1",
    "-f", "h264", "pipe:1",
  ];
}

export function buildJpegArgs(display, width, height, quality = "hd") {
  const spec = QUALITY_PROFILES[normalizeQuality(quality)];
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-framerate", "12", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-an", "-c:v", "mjpeg", "-q:v", spec.mjpegQv, "-f", "image2pipe", "pipe:1",
  ];
}

export function buildStillArgs(display, width, height, format = "jpeg") {
  if (String(format || "jpeg").toLowerCase() === "png") {
    return [
      "-hide_banner", "-loglevel", "error",
      "-f", "x11grab", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
      "-vframes", "1", "-pix_fmt", "rgb24", "-vcodec", "png", "-compression_level", "3",
      "-f", "image2pipe", "pipe:1",
    ];
  }
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-vframes", "1", "-pix_fmt", "yuvj444p", "-q:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
  ];
}

export function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function encodeVideoPacket(frameType, seq, timestampMs, payload) {
  const hdr = Buffer.allocUnsafe(13);
  hdr[0] = frameType;
  hdr.writeUInt32BE(seq >>> 0, 1);
  hdr.writeDoubleBE(timestampMs, 5);
  return Buffer.concat([hdr, payload]);
}

export function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buffer.length) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break;
      len = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buffer.length) break;
    let payload = buffer.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      const out = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
      payload = out;
    }
    frames.push({ fin, opcode, payload });
    offset = pos + maskLen + len;
  }
  return { frames, remaining: offset > 0 ? buffer.subarray(offset) : buffer };
}

// Inspect Annex-B NAL unit types in an access unit to detect IDR keyframes (type 5).
export function isH264Keyframe(auBuf) {
  for (let i = 0; i + 4 < auBuf.length; i++) {
    if (auBuf[i] === 0 && auBuf[i + 1] === 0) {
      let nalPos = -1;
      if (auBuf[i + 2] === 1) nalPos = i + 3;
      else if (auBuf[i + 2] === 0 && auBuf[i + 3] === 1) nalPos = i + 4;
      if (nalPos >= 0 && nalPos < auBuf.length) {
        const nalType = auBuf[nalPos] & 0x1f;
        if (nalType === 5) return true;
        i = nalPos;
      }
    }
  }
  return false;
}

// Split Annex-B H.264 byte stream into complete Access Units using AUD (NAL type 9) markers.
export function createAnnexBAuSplitter(onAu) {
  let buf = Buffer.alloc(0);
  const AUD_MARKER = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09]);
  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let start = buf.indexOf(AUD_MARKER);
      if (start < 0) {
        if (buf.length > 4 * 1024 * 1024) buf = Buffer.alloc(0);
        return;
      }
      if (start > 0) buf = buf.subarray(start);
      while (true) {
        const next = buf.indexOf(AUD_MARKER, AUD_MARKER.length);
        if (next < 0) break;
        const au = Buffer.from(buf.subarray(0, next));
        buf = buf.subarray(next);
        if (au.length > 6) onAu(au);
      }
    },
    reset() {
      buf = Buffer.alloc(0);
    },
  };
}

// Split concatenated MJPEG frames via SOI (FF D8) .. EOI (FF D9).
export function createJpegSplitter(onFrame) {
  let buf = Buffer.alloc(0);
  const SOI = Buffer.from([0xff, 0xd8]);
  const EOI = Buffer.from([0xff, 0xd9]);
  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (true) {
        const s = buf.indexOf(SOI);
        if (s < 0) {
          buf = Buffer.alloc(0);
          return;
        }
        if (s > 0) buf = buf.subarray(s);
        const e = buf.indexOf(EOI, 2);
        if (e < 0) {
          if (buf.length > 8 * 1024 * 1024) buf = Buffer.alloc(0);
          return;
        }
        const frame = Buffer.from(buf.subarray(0, e + 2));
        buf = buf.subarray(e + 2);
        if (frame.length > 100) onFrame(frame);
      }
    },
    reset() {
      buf = Buffer.alloc(0);
    },
  };
}

export function detectFfmpegCapabilities() {
  const res = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 3000 });
  const hasFfmpeg = res.status === 0;
  const stdout = res.stdout || "";
  const hasH264 = hasFfmpeg && /\blibx264\b/.test(stdout);
  const hasPng = hasFfmpeg && /^\s*V\S*\s+png\b/m.test(stdout);
  return { hasFfmpeg, hasH264, hasPng };
}

function jpegFingerprint(buf) {
  const n = buf.length;
  if (n < 64) return String(n);
  let h = n >>> 0;
  const step = Math.max(1, Math.floor(n / 48));
  for (let i = 16; i < n - 16; i += step) {
    h = (Math.imul(h, 31) + buf[i]) >>> 0;
  }
  return `${n}:${h}`;
}

export function createStreamHub({
  display = process.env.DISPLAY || ":99",
  width = 1280,
  height = 800,
  childEnv = process.env,
  ensureDisplayReady = async () => {},
  capabilitiesOverride = null,
  customProducerFactory = null,
} = {}) {
  const rawCaps = capabilitiesOverride || detectFfmpegCapabilities();
  const caps = {
    hasFfmpeg: Boolean(rawCaps.hasFfmpeg),
    hasH264: Boolean(rawCaps.hasH264),
    hasPng: rawCaps.hasPng !== undefined ? Boolean(rawCaps.hasPng) : Boolean(rawCaps.hasFfmpeg),
  };
  const clients = new Set();
  let seq = 0;

  // Shared H.264 producer state
  let h264Proc = null;
  let h264Quality = "hd";
  let h264StopTimer = null;
  let lastKeyframe = null;

  // Shared MJPEG producer state
  let jpegProc = null;
  let jpegQuality = "hd";
  let jpegStopTimer = null;
  let lastJpegFrame = null;
  let lastJpegSig = "";

  // Shared Crisp Still settle state (lossless PNG for HD/ULTRA with 4:4:4 JPEG fallback; serves BOTH H.264 and MJPEG)
  let motionEpoch = 1;
  let lastMotionAt = 0;
  let stillSentForEpoch = 0;
  let lastStill = null; // { buf, format, epoch }
  let stillTimer = null;
  let stillInflight = false;
  let pendingStillRequest = null; // { force, targetClient }
  const clientStillTimers = new Set();

  function activeClients() {
    return [...clients].filter((c) => !c.closed);
  }

  function clientsFor(codec) {
    return [...clients].filter((c) => c.codec === codec && !c.closed);
  }

  function bestQualityFrom(list) {
    if (list.length === 0) return "hd";
    let best = 0;
    for (const c of list) {
      const idx = QUALITY_ORDER.indexOf(normalizeQuality(c.quality));
      if (idx > best) best = idx;
    }
    return QUALITY_ORDER[best];
  }

  function desiredQualityFor(codec) {
    return bestQualityFrom(clientsFor(codec));
  }

  function preferredStillFormat(quality) {
    return normalizeQuality(quality) === "sd" ? "jpeg" : (caps.hasPng ? "png" : "jpeg");
  }

  function canReuseCachedStill(client) {
    if (!lastStill || lastStill.epoch !== motionEpoch) return false;
    if (normalizeQuality(client.quality) === "sd") return lastStill.format === "jpeg";
    return true;
  }

  function sendJson(client, obj) {
    if (client.closed || client.socket.destroyed) return;
    try {
      client.socket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), "utf8")));
    } catch {
      closeClient(client);
    }
  }

  function sendHello(client) {
    const effectiveQuality = client.codec === "h264" ? desiredQualityFor("h264") : desiredQualityFor("jpeg");
    client.awaitingMotionNotify = false;
    sendJson(client, {
      type: "hello",
      codec: client.codec,
      quality: client.quality,
      effectiveQuality,
      width,
      height,
      fps: client.codec === "h264" ? 20 : 12,
      avcCodec: avcCodecForQuality(effectiveQuality),
      stillProtocol: STILL_PROTOCOL_VERSION,
      stillFormat: preferredStillFormat(client.quality),
      motionEpoch,
      capabilities: caps,
    });
  }

  function sendBinary(client, frameType, payload, ts = Date.now()) {
    if (client.closed || client.socket.destroyed) return;
    if (frameType === FRAME_H264_DELTA && client.socket.writableLength > MAX_SOCKET_BACKLOG) {
      client.needsKeyframe = true;
      return;
    }
    if (frameType === FRAME_H264_DELTA && client.needsKeyframe) return;
    if (frameType === FRAME_H264_KEY) client.needsKeyframe = false;
    try {
      const packet = encodeVideoPacket(frameType, ++seq, ts, payload);
      client.socket.write(encodeWsFrame(0x02, packet));
    } catch {
      closeClient(client);
    }
  }

  function sendStillToClient(client, buf, format, epoch, ts = Date.now()) {
    if (client.closed || client.socket.destroyed) return;
    sendJson(client, { type: "still_meta", epoch, format, bytes: buf.length, ts });
    sendBinary(client, FRAME_STILL_JPEG, buf, ts);
    client.awaitingMotionNotify = true;
  }

  function runSingleStillCapture(format) {
    const fmt = format === "png" ? "png" : "jpeg";
    if (customProducerFactory?.captureStill) {
      return Promise.resolve()
        .then(() =>
          customProducerFactory.captureStill({
            format: fmt,
            pixFmt: fmt === "png" ? "rgb24" : "yuvj444p",
            quality: 1,
          }),
        )
        .then((buf) => (buf && buf.length > 100 ? { buf, format: detectStillFormat(buf) } : null))
        .catch(() => null);
    }
    return new Promise((resolveCapture) => {
      const args = buildStillArgs(display, width, height, fmt);
      const p = spawn("ffmpeg", args, { env: { ...childEnv, DISPLAY: display }, stdio: ["ignore", "pipe", "ignore"] });
      const chunks = [];
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolveCapture(val);
      };
      const killTimer = setTimeout(() => {
        try { p.kill("SIGKILL"); } catch {}
        finish(null);
      }, 3500);
      p.stdout.on("data", (d) => chunks.push(d));
      p.on("exit", (code) => {
        if (code === 0 && chunks.length) {
          const buf = Buffer.concat(chunks);
          finish(buf.length > 100 ? { buf, format: detectStillFormat(buf) } : null);
        } else {
          finish(null);
        }
      });
      p.on("error", () => finish(null));
    });
  }

  function captureCrispStill(force = false, targetClient = null) {
    const recipients = targetClient ? (targetClient.closed ? [] : [targetClient]) : activeClients();
    if (recipients.length === 0) return;
    if (stillInflight) {
      if (force || targetClient) {
        pendingStillRequest = { force: Boolean(force), targetClient };
      }
      return;
    }
    stillInflight = true;
    const capturedEpoch = motionEpoch;
    const wantQuality = targetClient ? targetClient.quality : bestQualityFrom(recipients);
    const wantFormat = preferredStillFormat(wantQuality);

    (async () => {
      let result = await runSingleStillCapture(wantFormat);
      if (wantFormat === "png" && (!result || (result.format === "png" && result.buf.length > MAX_STILL_PNG_BYTES))) {
        if (motionEpoch === capturedEpoch) {
          result = await runSingleStillCapture("jpeg");
        } else {
          result = null;
        }
      }
      if (!result || result.buf.length <= 100) return;
      if (motionEpoch !== capturedEpoch) return;
      if (!targetClient || capturedEpoch >= stillSentForEpoch) {
        stillSentForEpoch = capturedEpoch;
      }
      lastStill = { buf: result.buf, format: result.format, epoch: capturedEpoch };
      const ts = Date.now();
      const targets = targetClient ? (targetClient.closed ? [] : [targetClient]) : activeClients();
      for (const c of targets) {
        sendStillToClient(c, result.buf, result.format, capturedEpoch, ts);
      }
    })()
      .catch(() => {})
      .finally(() => {
        stillInflight = false;
        const queued = pendingStillRequest;
        pendingStillRequest = null;
        if (motionEpoch !== capturedEpoch) {
          if (motionEpoch > stillSentForEpoch && !stillTimer && activeClients().length > 0) {
            scheduleCrispStill();
          }
          return;
        }
        if (queued && (!queued.targetClient || !queued.targetClient.closed)) {
          captureCrispStill(queued.force, queued.targetClient);
        }
      });
  }

  function scheduleCrispStill() {
    if (stillTimer) clearTimeout(stillTimer);
    stillTimer = setTimeout(() => {
      stillTimer = null;
      if (motionEpoch > stillSentForEpoch && activeClients().length > 0) {
        captureCrispStill(false);
      }
    }, STILL_SETTLE_MS);
    stillTimer.unref();
  }

  function scheduleClientStill(client) {
    const joinEpoch = motionEpoch;
    const t = setTimeout(() => {
      clientStillTimers.delete(t);
      if (client.closed) return;
      if (motionEpoch !== joinEpoch) return;
      if (canReuseCachedStill(client)) {
        sendStillToClient(client, lastStill.buf, lastStill.format, lastStill.epoch);
      } else {
        captureCrispStill(true, client);
      }
    }, STILL_SETTLE_MS);
    t.unref();
    clientStillTimers.add(t);
  }

  function bumpMotion(ts = Date.now(), { scheduleStill = true } = {}) {
    motionEpoch += 1;
    lastMotionAt = ts;
    lastStill = null;
    for (const c of activeClients()) {
      if (c.awaitingMotionNotify) {
        c.awaitingMotionNotify = false;
        sendJson(c, { type: "motion", epoch: motionEpoch, ts });
      }
    }
    if (scheduleStill) scheduleCrispStill();
  }

  function notifyActivity() {
    const list = activeClients();
    if (list.length === 0) return;
    const now = Date.now();
    const anyLocked = list.some((c) => c.awaitingMotionNotify);
    if (!anyLocked && now - lastMotionAt < 100) {
      scheduleCrispStill();
      return;
    }
    bumpMotion(now, { scheduleStill: true });
  }

  function onH264Au(au) {
    const key = isH264Keyframe(au);
    const hadKeyframe = lastKeyframe !== null;
    const ts = Date.now();
    if (key) lastKeyframe = au;
    // Periodic IDRs alone do NOT represent screen motion; only real non-keyframe deltas or the
    // initial keyframe of a newly started/restarted producer refresh the motion epoch & still timer.
    const isMotion = (!key && au.length >= MOTION_FRAME_THRESHOLD_BYTES) || (key && !hadKeyframe);
    if (isMotion) {
      bumpMotion(ts, { scheduleStill: true });
    }
    const type = key ? FRAME_H264_KEY : FRAME_H264_DELTA;
    for (const c of clientsFor("h264")) {
      sendBinary(c, type, au, ts);
    }
  }

  function onJpegFrame(jpg) {
    lastJpegFrame = jpg;
    const ts = Date.now();
    const sig = jpegFingerprint(jpg);
    if (sig !== lastJpegSig) {
      lastJpegSig = sig;
      bumpMotion(ts, { scheduleStill: true });
    }
    for (const c of clientsFor("jpeg")) {
      sendBinary(c, FRAME_MOTION_JPEG, jpg, ts);
    }
  }

  function stopH264Producer() {
    if (h264StopTimer) {
      clearTimeout(h264StopTimer);
      h264StopTimer = null;
    }
    if (h264Proc) {
      const old = h264Proc;
      h264Proc = null;
      lastKeyframe = null;
      try { old.kill("SIGTERM"); } catch {}
    }
  }

  function stopJpegProducer() {
    if (jpegStopTimer) {
      clearTimeout(jpegStopTimer);
      jpegStopTimer = null;
    }
    if (jpegProc) {
      const old = jpegProc;
      jpegProc = null;
      lastJpegFrame = null;
      try { old.kill("SIGTERM"); } catch {}
    }
  }

  function ensureH264Producer({ notifyPeers = false } = {}) {
    if (h264StopTimer) {
      clearTimeout(h264StopTimer);
      h264StopTimer = null;
    }
    const wantQuality = desiredQualityFor("h264");
    if (h264Proc && h264Quality === wantQuality) return false;
    const qualityChanged = Boolean(h264Proc && h264Quality !== wantQuality);
    if (qualityChanged) {
      stopH264Producer();
    }
    h264Quality = wantQuality;
    if (qualityChanged && notifyPeers) {
      bumpMotion(Date.now(), { scheduleStill: true });
      for (const c of clientsFor("h264")) {
        c.needsKeyframe = true;
        sendHello(c);
      }
    }
    if (customProducerFactory?.startH264) {
      h264Proc = customProducerFactory.startH264({ onAu: onH264Au, quality: wantQuality });
      return qualityChanged;
    }
    const splitter = createAnnexBAuSplitter(onH264Au);
    const args = buildH264Args(display, width, height, wantQuality);
    const proc = spawn("ffmpeg", args, { env: { ...childEnv, DISPLAY: display }, stdio: ["ignore", "pipe", "pipe"] });
    h264Proc = proc;
    proc.stdout.on("data", (chunk) => splitter.push(chunk));
    proc.on("exit", () => {
      if (h264Proc === proc) h264Proc = null;
      if (clientsFor("h264").length > 0) {
        setTimeout(() => {
          if (clientsFor("h264").length > 0) ensureH264Producer();
        }, 1000).unref();
      }
    });
    proc.on("error", () => {
      if (h264Proc === proc) h264Proc = null;
    });
    return qualityChanged;
  }

  function ensureJpegProducer({ notifyPeers = false } = {}) {
    if (jpegStopTimer) {
      clearTimeout(jpegStopTimer);
      jpegStopTimer = null;
    }
    const wantQuality = desiredQualityFor("jpeg");
    if (jpegProc && jpegQuality === wantQuality) return false;
    const qualityChanged = Boolean(jpegProc && jpegQuality !== wantQuality);
    if (qualityChanged) {
      stopJpegProducer();
    }
    jpegQuality = wantQuality;
    if (qualityChanged && notifyPeers) {
      bumpMotion(Date.now(), { scheduleStill: true });
      for (const c of clientsFor("jpeg")) {
        sendHello(c);
      }
    }
    if (customProducerFactory?.startJpeg) {
      jpegProc = customProducerFactory.startJpeg({ onFrame: onJpegFrame, quality: wantQuality });
      return qualityChanged;
    }
    const splitter = createJpegSplitter(onJpegFrame);
    const args = buildJpegArgs(display, width, height, wantQuality);
    const proc = spawn("ffmpeg", args, { env: { ...childEnv, DISPLAY: display }, stdio: ["ignore", "pipe", "pipe"] });
    jpegProc = proc;
    proc.stdout.on("data", (chunk) => splitter.push(chunk));
    proc.on("exit", () => {
      if (jpegProc === proc) jpegProc = null;
      if (clientsFor("jpeg").length > 0) {
        setTimeout(() => {
          if (clientsFor("jpeg").length > 0) ensureJpegProducer();
        }, 1000).unref();
      }
    });
    proc.on("error", () => {
      if (jpegProc === proc) jpegProc = null;
    });
    return qualityChanged;
  }

  function maybeStopIdleProducers() {
    if (clientsFor("h264").length === 0 && h264Proc && !h264StopTimer) {
      h264StopTimer = setTimeout(() => {
        h264StopTimer = null;
        if (clientsFor("h264").length === 0 && h264Proc) {
          stopH264Producer();
        }
      }, 5000);
      h264StopTimer.unref();
    } else if (clientsFor("h264").length > 0) {
      ensureH264Producer({ notifyPeers: true });
    }
    if (clientsFor("jpeg").length === 0 && jpegProc && !jpegStopTimer) {
      jpegStopTimer = setTimeout(() => {
        jpegStopTimer = null;
        if (clientsFor("jpeg").length === 0 && jpegProc) {
          stopJpegProducer();
        }
      }, 5000);
      jpegStopTimer.unref();
    } else if (clientsFor("jpeg").length > 0) {
      ensureJpegProducer({ notifyPeers: true });
    }
  }

  function closeClient(client) {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    try { client.socket.destroy(); } catch {}
    maybeStopIdleProducers();
  }

  function resolveCodec(requested) {
    const req = String(requested || "auto").toLowerCase();
    if (req === "jpeg") return caps.hasFfmpeg ? "jpeg" : "none";
    if (req === "h264") return caps.hasH264 ? "h264" : (caps.hasFfmpeg ? "jpeg" : "none");
    if (caps.hasH264) return "h264";
    if (caps.hasFfmpeg) return "jpeg";
    return "none";
  }

  async function handleUpgrade(req, socket, head) {
    const wsKey = req.headers["sec-websocket-key"];
    if (!wsKey) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const url = new URL(req.url ?? "/viewer/stream", "http://clouddive");
    const requested = url.searchParams.get("codec") || "auto";
    const quality = normalizeQuality(url.searchParams.get("quality"));
    const codec = resolveCodec(requested);
    if (codec === "none") {
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }

    try {
      await ensureDisplayReady();
    } catch {
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }

    const accept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);

    const client = {
      socket,
      codec,
      quality,
      closed: false,
      needsKeyframe: codec === "h264",
      awaitingMotionNotify: false,
      rxBuf: head?.length ? Buffer.from(head) : Buffer.alloc(0),
    };
    clients.add(client);

    if (codec === "h264") {
      const changed = ensureH264Producer({ notifyPeers: true });
      if (!changed) sendHello(client);
      if (lastKeyframe) sendBinary(client, FRAME_H264_KEY, lastKeyframe);
    } else {
      const changed = ensureJpegProducer({ notifyPeers: true });
      if (!changed) sendHello(client);
      if (lastJpegFrame) sendBinary(client, FRAME_MOTION_JPEG, lastJpegFrame);
    }
    // Deliver a cached crisp still immediately when static, or schedule one without disturbing peer locks.
    if (canReuseCachedStill(client)) {
      sendStillToClient(client, lastStill.buf, lastStill.format, lastStill.epoch);
    } else if (motionEpoch > stillSentForEpoch) {
      scheduleCrispStill();
    } else {
      scheduleClientStill(client);
    }

    const processRx = () => {
      if (!client.rxBuf.length) return;
      const { frames, remaining } = decodeWsFrames(client.rxBuf);
      client.rxBuf = remaining;
      for (const f of frames) {
        if (f.opcode === 0x08) {
          closeClient(client);
          return;
        }
        if (f.opcode === 0x09) {
          try { socket.write(encodeWsFrame(0x0a, f.payload)); } catch { closeClient(client); }
          continue;
        }
        if (f.opcode === 0x01) {
          try {
            const msg = JSON.parse(f.payload.toString("utf8"));
            if (msg.type === "ping") {
              sendJson(client, { type: "pong", ts: msg.ts ?? Date.now(), serverTs: Date.now() });
            } else if (msg.type === "keyframe" && client.codec === "h264" && lastKeyframe) {
              sendBinary(client, FRAME_H264_KEY, lastKeyframe);
            } else if (msg.type === "still") {
              // Works for BOTH H.264 and MJPEG clients without disturbing peer still locks.
              captureCrispStill(true, client);
            } else if (msg.type === "activity") {
              notifyActivity();
            } else if (msg.type === "quality") {
              const nextQ = normalizeQuality(msg.quality);
              client.quality = nextQ;
              const changed =
                client.codec === "h264"
                  ? ensureH264Producer({ notifyPeers: true })
                  : ensureJpegProducer({ notifyPeers: true });
              if (!changed) sendHello(client);
              if (nextQ === "hd" || nextQ === "ultra") {
                if (canReuseCachedStill(client) && !changed) {
                  sendStillToClient(client, lastStill.buf, lastStill.format, lastStill.epoch);
                } else if (!changed) {
                  captureCrispStill(true, client);
                } else {
                  scheduleClientStill(client);
                }
              }
            } else if (msg.type === "mode") {
              const next = resolveCodec(msg.codec);
              if (next !== "none" && next !== client.codec) {
                client.codec = next;
                client.needsKeyframe = next === "h264";
                if (next === "h264") {
                  const changed = ensureH264Producer({ notifyPeers: true });
                  if (!changed) sendHello(client);
                  if (lastKeyframe) sendBinary(client, FRAME_H264_KEY, lastKeyframe);
                } else {
                  const changed = ensureJpegProducer({ notifyPeers: true });
                  if (!changed) sendHello(client);
                  if (lastJpegFrame) sendBinary(client, FRAME_MOTION_JPEG, lastJpegFrame);
                }
                if (canReuseCachedStill(client)) {
                  sendStillToClient(client, lastStill.buf, lastStill.format, lastStill.epoch);
                } else if (motionEpoch > stillSentForEpoch) {
                  scheduleCrispStill();
                } else {
                  scheduleClientStill(client);
                }
                maybeStopIdleProducers();
              }
            }
          } catch {}
        }
      }
    };

    processRx();
    socket.on("data", (chunk) => {
      client.rxBuf = client.rxBuf.length ? Buffer.concat([client.rxBuf, chunk]) : chunk;
      processRx();
    });
    socket.on("close", () => closeClient(client));
    socket.on("error", () => closeClient(client));
  }

  function shutdown() {
    if (stillTimer) clearTimeout(stillTimer);
    if (h264StopTimer) clearTimeout(h264StopTimer);
    if (jpegStopTimer) clearTimeout(jpegStopTimer);
    for (const t of clientStillTimers) clearTimeout(t);
    clientStillTimers.clear();
    for (const c of [...clients]) closeClient(c);
    stopH264Producer();
    stopJpegProducer();
  }

  function stats() {
    return {
      capabilities: caps,
      clients: clients.size,
      h264Clients: clientsFor("h264").length,
      jpegClients: clientsFor("jpeg").length,
      h264Quality,
      jpegQuality,
      motionEpoch,
      stillFormat: lastStill?.format || null,
    };
  }

  return { handleUpgrade, shutdown, stats, notifyActivity };
}
