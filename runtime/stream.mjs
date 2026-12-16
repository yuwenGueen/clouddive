#!/usr/bin/env node
// Dual-mode high-speed video streaming engine for CloudDive Cloud Skydive.
// Zero external dependencies: pure Node.js 22 RFC 6455 WebSocket + ffmpeg x11grab.
//
// Binary frame format (13-byte header + raw payload):
//   [0]      uint8    frameType:
//                       0x01 = H.264 Annex-B Keyframe (IDR with inline SPS+PPS)
//                       0x02 = H.264 Annex-B Delta frame
//                       0x03 = Crisp Still JPEG (4:4:4 yuvj444p -q:v 1 after ~350ms settle)
//                       0x04 = Motion JPEG (fallback stream when WebCodecs unavailable)
//   [1..4]   uint32be sequence number
//   [5..12]  float64be server timestamp (Date.now())
//   [13..N]  raw H.264 Annex-B access unit OR raw JPEG bytes

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export const FRAME_H264_KEY = 0x01;
export const FRAME_H264_DELTA = 0x02;
export const FRAME_STILL_JPEG = 0x03;
export const FRAME_MOTION_JPEG = 0x04;

export const STILL_SETTLE_MS = 350;

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_SOCKET_BACKLOG = 2 * 1024 * 1024;
const MOTION_FRAME_THRESHOLD_BYTES = 2400;

export function normalizeQuality(raw) {
  return String(raw || "hd").toLowerCase() === "sd" ? "sd" : "hd";
}

export function buildH264Args(display, width, height, quality = "hd") {
  const q = normalizeQuality(quality);
  const bitrate = q === "sd" ? "2000k" : "4000k";
  const maxrate = q === "sd" ? "2800k" : "5500k";
  const bufsize = q === "sd" ? "1400k" : "2500k";
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-framerate", "20", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-an", "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
    "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-level", "3.1",
    "-g", "40", "-keyint_min", "20", "-sc_threshold", "0",
    "-b:v", bitrate, "-maxrate", maxrate, "-bufsize", bufsize,
    "-x264-params", "repeat-headers=1:annexb=1:aud=1",
    "-f", "h264", "pipe:1",
  ];
}

export function buildJpegArgs(display, width, height, quality = "hd") {
  const q = normalizeQuality(quality);
  const qv = q === "sd" ? "5" : "2";
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-framerate", "12", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-an", "-c:v", "mjpeg", "-q:v", qv, "-f", "image2pipe", "pipe:1",
  ];
}

export function buildStillArgs(display, width, height) {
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
  const hasH264 = hasFfmpeg && /\blibx264\b/.test(res.stdout || "");
  return { hasFfmpeg, hasH264 };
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
  const caps = capabilitiesOverride || detectFfmpegCapabilities();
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

  // Shared 4:4:4 Crisp Still JPEG settle state (serves BOTH H.264 and MJPEG clients)
  let lastMotionAt = 0;
  let stillSentForMotionAt = 0;
  let stillTimer = null;
  let stillInflight = false;

  function activeClients() {
    return [...clients].filter((c) => !c.closed);
  }

  function clientsFor(codec) {
    return [...clients].filter((c) => c.codec === codec && !c.closed);
  }

  function desiredQualityFor(codec) {
    const list = clientsFor(codec);
    if (list.length === 0) return "hd";
    return list.some((c) => c.quality === "hd") ? "hd" : "sd";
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
    sendJson(client, {
      type: "hello",
      codec: client.codec,
      quality: client.quality,
      effectiveQuality,
      width,
      height,
      fps: client.codec === "h264" ? 20 : 12,
      avcCodec: "avc1.42E01F",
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

  function captureCrispStill(force = false, targetClient = null) {
    const recipients = targetClient ? (targetClient.closed ? [] : [targetClient]) : activeClients();
    if (stillInflight || recipients.length === 0) return;
    stillInflight = true;
    const motionStamp = lastMotionAt;

    const deliver = (buf) => {
      if (!buf || buf.length <= 100) return;
      if (!force && lastMotionAt !== motionStamp) return;
      stillSentForMotionAt = lastMotionAt;
      const ts = Date.now();
      const targets = targetClient ? (targetClient.closed ? [] : [targetClient]) : activeClients();
      for (const c of targets) sendBinary(c, FRAME_STILL_JPEG, buf, ts);
    };

    if (customProducerFactory?.captureStill) {
      Promise.resolve(customProducerFactory.captureStill({ pixFmt: "yuvj444p", quality: 1 }))
        .then(deliver)
        .catch(() => {})
        .finally(() => {
          stillInflight = false;
        });
      return;
    }

    const args = buildStillArgs(display, width, height);
    const p = spawn("ffmpeg", args, { env: { ...childEnv, DISPLAY: display }, stdio: ["ignore", "pipe", "ignore"] });
    const chunks = [];
    const killTimer = setTimeout(() => {
      try { p.kill("SIGKILL"); } catch {}
    }, 3500);
    p.stdout.on("data", (d) => chunks.push(d));
    p.on("exit", (code) => {
      clearTimeout(killTimer);
      stillInflight = false;
      if (code === 0 && chunks.length) {
        deliver(Buffer.concat(chunks));
      }
    });
    p.on("error", () => {
      clearTimeout(killTimer);
      stillInflight = false;
    });
  }

  function scheduleCrispStill() {
    if (stillTimer) clearTimeout(stillTimer);
    stillTimer = setTimeout(() => {
      stillTimer = null;
      if (lastMotionAt > stillSentForMotionAt && activeClients().length > 0) {
        captureCrispStill(false);
      }
    }, STILL_SETTLE_MS);
    stillTimer.unref();
  }

  function onH264Au(au) {
    const key = isH264Keyframe(au);
    const ts = Date.now();
    if (key) lastKeyframe = au;
    const type = key ? FRAME_H264_KEY : FRAME_H264_DELTA;
    for (const c of clientsFor("h264")) {
      sendBinary(c, type, au, ts);
    }
    if (key || au.length >= MOTION_FRAME_THRESHOLD_BYTES) {
      lastMotionAt = ts;
      scheduleCrispStill();
    }
  }

  function onJpegFrame(jpg) {
    lastJpegFrame = jpg;
    const ts = Date.now();
    for (const c of clientsFor("jpeg")) {
      sendBinary(c, FRAME_MOTION_JPEG, jpg, ts);
    }
    const sig = jpegFingerprint(jpg);
    if (sig !== lastJpegSig) {
      lastJpegSig = sig;
      lastMotionAt = ts;
      scheduleCrispStill();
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

  function ensureH264Producer() {
    if (h264StopTimer) {
      clearTimeout(h264StopTimer);
      h264StopTimer = null;
    }
    const wantQuality = desiredQualityFor("h264");
    if (h264Proc && h264Quality === wantQuality) return;
    if (h264Proc && h264Quality !== wantQuality) {
      stopH264Producer();
    }
    h264Quality = wantQuality;
    if (customProducerFactory?.startH264) {
      h264Proc = customProducerFactory.startH264({ onAu: onH264Au, quality: wantQuality });
      return;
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
  }

  function ensureJpegProducer() {
    if (jpegStopTimer) {
      clearTimeout(jpegStopTimer);
      jpegStopTimer = null;
    }
    const wantQuality = desiredQualityFor("jpeg");
    if (jpegProc && jpegQuality === wantQuality) return;
    if (jpegProc && jpegQuality !== wantQuality) {
      stopJpegProducer();
    }
    jpegQuality = wantQuality;
    if (customProducerFactory?.startJpeg) {
      jpegProc = customProducerFactory.startJpeg({ onFrame: onJpegFrame, quality: wantQuality });
      return;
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
      ensureH264Producer();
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
      ensureJpegProducer();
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
      rxBuf: head?.length ? Buffer.from(head) : Buffer.alloc(0),
    };
    clients.add(client);

    sendHello(client);

    if (codec === "h264") {
      ensureH264Producer();
      if (lastKeyframe) sendBinary(client, FRAME_H264_KEY, lastKeyframe);
    } else {
      ensureJpegProducer();
      if (lastJpegFrame) sendBinary(client, FRAME_MOTION_JPEG, lastJpegFrame);
    }
    // Always schedule an initial 4:4:4 crisp still shortly after connect for razor-sharp text.
    lastMotionAt = Date.now();
    scheduleCrispStill();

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
              // Works for BOTH H.264 and MJPEG clients!
              lastMotionAt = Date.now();
              captureCrispStill(true, client);
            } else if (msg.type === "quality") {
              const nextQ = normalizeQuality(msg.quality);
              client.quality = nextQ;
              if (client.codec === "h264") ensureH264Producer();
              else ensureJpegProducer();
              sendHello(client);
              if (nextQ === "hd") {
                lastMotionAt = Date.now();
                captureCrispStill(true, client);
              }
            } else if (msg.type === "mode") {
              const next = resolveCodec(msg.codec);
              if (next !== "none" && next !== client.codec) {
                client.codec = next;
                client.needsKeyframe = next === "h264";
                sendHello(client);
                if (next === "h264") {
                  ensureH264Producer();
                  if (lastKeyframe) sendBinary(client, FRAME_H264_KEY, lastKeyframe);
                } else {
                  ensureJpegProducer();
                  if (lastJpegFrame) sendBinary(client, FRAME_MOTION_JPEG, lastJpegFrame);
                }
                lastMotionAt = Date.now();
                scheduleCrispStill();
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
    };
  }

  return { handleUpgrade, shutdown, stats };
}
