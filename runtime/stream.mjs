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
import { buildPrivilegeDropCommand, parseMaxBitrateKbps, parseProfileSetting } from "./desktop-env.mjs";
import { DEFAULT_HEIGHT, DEFAULT_WIDTH, PRESET_RESOLUTIONS, detectCpuCount, detectEffectiveCpuCount } from "./resolution.mjs";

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
export const MAX_STILL_PNG_BYTES = 1536 * 1024; // 1.5 MiB cap at 1280x800 before falling back to 4:4:4 JPEG
export const MAX_STILL_PNG_BYTES_HI_RES = 5 * 1024 * 1024; // 5 MiB upper bound for high-resolution lossless PNG stills
export const H264_DEFAULT_FPS = 20;
export const MJPEG_DEFAULT_FPS = 12;
export const MJPEG_LITE_FPS = 10;
export const FPS_PRESETS = Object.freeze([20, 30, 60]);
export const AVAILABLE_FPS_MODES = Object.freeze(["auto", 20, 30, 60]);

export function normalizeFpsMode(raw) {
  if (raw === null || raw === undefined) return "auto";
  const s = String(raw).trim().toLowerCase();
  if (!s || s === "auto" || s === "default") return "auto";
  const n = Number(s);
  if (n === 20 || n === 30 || n === 60) return n;
  return "auto";
}

/**
 * Match H.264 stream frame rate to effective container CPU quota, resource profile, and resolution:
 * - lite / lowMem profile: capped at 20fps (prevents 4 vCPU software x264 overload)
 * - >1080p (e.g. 1920x1200, 2560x1440): >=8C -> 30fps, <=4C -> 20fps
 * - <=1080p: >=16C -> 60fps, >=4C -> 30fps, <=2C -> 20fps
 */
export function resolveAdaptiveH264Fps({
  cpuCount = null,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  env = process.env,
  lowMem = undefined,
  profile = undefined,
  machineTier = undefined,
} = {}) {
  const effectiveLowMem =
    lowMem !== undefined
      ? Boolean(lowMem)
      : profile !== undefined
        ? parseProfileSetting(profile, false).lowMem
        : parseProfileSetting(
            env?.CLOUDDIVE_PROFILE ?? env?.DESK_PROFILE,
            env?.CLOUDDIVE_LOW_MEM ?? env?.DESK_LOW_MEM,
          ).lowMem;
  if (effectiveLowMem) return 20;
  const tierNorm = String(machineTier ?? "").trim().toLowerCase();
  if (tierNorm === "micro" || tierNorm === "lite") return 20;
  const parsedCpu = cpuCount === null || cpuCount === undefined ? NaN : Number(cpuCount);
  const effCpus = Number.isInteger(parsedCpu) && parsedCpu >= 1 ? parsedCpu : detectEffectiveCpuCount({ env });
  const w = Math.max(16, Math.round(Number(width) || DEFAULT_WIDTH));
  const h = Math.max(16, Math.round(Number(height) || DEFAULT_HEIGHT));
  const isHiRes = w * h > DEFAULT_WIDTH * DEFAULT_HEIGHT;
  if (isHiRes) {
    return effCpus >= 8 ? 30 : 20;
  }
  if (tierNorm === "standard") return 30;
  if (tierNorm === "performance") return 60;
  if (effCpus >= 16) return 60;
  if (effCpus >= 4) return 30;
  return 20;
}

export function resolveEffectiveH264Fps(fpsMode = "auto", opts = {}) {
  const mode = normalizeFpsMode(fpsMode);
  if (mode === "auto") return resolveAdaptiveH264Fps(opts);
  return mode;
}

// ITU-T H.264 Annex A Table A-1 level limits (MaxFS in 16x16 macroblocks, MaxMBPS, MaxBR in kbps).
export const H264_LEVELS = Object.freeze([
  Object.freeze({ level: "3.0", idc: "1E", maxFs: 1620, maxMbps: 40500, maxBrBase: 10000, maxBrHigh: 12500 }),
  Object.freeze({ level: "3.1", idc: "1F", maxFs: 3600, maxMbps: 108000, maxBrBase: 14000, maxBrHigh: 17500 }),
  Object.freeze({ level: "3.2", idc: "20", maxFs: 5120, maxMbps: 216000, maxBrBase: 20000, maxBrHigh: 25000 }),
  Object.freeze({ level: "4.0", idc: "28", maxFs: 8192, maxMbps: 245760, maxBrBase: 20000, maxBrHigh: 25000 }),
  Object.freeze({ level: "4.1", idc: "29", maxFs: 8192, maxMbps: 245760, maxBrBase: 50000, maxBrHigh: 62500 }),
  Object.freeze({ level: "4.2", idc: "2A", maxFs: 8704, maxMbps: 522240, maxBrBase: 50000, maxBrHigh: 62500 }),
  Object.freeze({ level: "5.0", idc: "32", maxFs: 22080, maxMbps: 589824, maxBrBase: 135000, maxBrHigh: 168750 }),
  Object.freeze({ level: "5.1", idc: "33", maxFs: 36864, maxMbps: 983040, maxBrBase: 240000, maxBrHigh: 300000 }),
  Object.freeze({ level: "5.2", idc: "34", maxFs: 36864, maxMbps: 2073600, maxBrBase: 240000, maxBrHigh: 300000 }),
]);

export const LEGACY_BASE_WIDTH = 1280;
export const LEGACY_BASE_HEIGHT = 800;
const BASE_PIXELS = LEGACY_BASE_WIDTH * LEGACY_BASE_HEIGHT;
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

export const LITE_QUALITY_PROFILES = Object.freeze({
  sd: Object.freeze({
    bitrate: "900k",
    maxrate: "1200k",
    bufsize: "600k",
    profile: "baseline",
    level: "3.1",
    preset: "ultrafast",
    avcCodec: "avc1.42E01F",
    mjpegQv: "10",
  }),
  hd: Object.freeze({
    bitrate: "1800k",
    maxrate: "2400k",
    bufsize: "1200k",
    profile: "high",
    level: "4.0",
    preset: "ultrafast",
    avcCodec: "avc1.640028",
    mjpegQv: "7",
  }),
  ultra: Object.freeze({
    bitrate: "3000k",
    maxrate: "4000k",
    bufsize: "2000k",
    profile: "high",
    level: "4.0",
    preset: "ultrafast",
    avcCodec: "avc1.640028",
    mjpegQv: "4",
  }),
});

export const LITE_TIER_QUALITY_PROFILES = Object.freeze({
  sd: LITE_QUALITY_PROFILES.sd,
  hd: Object.freeze({
    bitrate: "2400k",
    maxrate: "3200k",
    bufsize: "1600k",
    profile: "high",
    level: "4.0",
    preset: "ultrafast",
    avcCodec: "avc1.640028",
    mjpegQv: "6",
  }),
  ultra: Object.freeze({
    bitrate: "3200k",
    maxrate: "4200k",
    bufsize: "2100k",
    profile: "high",
    level: "4.0",
    preset: "ultrafast",
    avcCodec: "avc1.640028",
    mjpegQv: "4",
  }),
});

// Public-network-friendly dynamic H.264 tuning for high resolutions (> 1280x800).
// Static clarity is guaranteed by the 350ms lossless PNG / 4:4:4 JPEG still lock,
// so dynamic motion prioritizes ultrafast encoding latency and low VBV queuing.
export const HIGH_RES_H264_TUNING = Object.freeze({
  sd: Object.freeze({ baseBitrateKbps: 2000, baseMaxrateKbps: 2800, maxBitrateKbps: 3400, maxMaxrateKbps: 4600 }),
  hd: Object.freeze({ baseBitrateKbps: 3600, baseMaxrateKbps: 4750, maxBitrateKbps: 8000, maxMaxrateKbps: 10000 }),
  ultra: Object.freeze({ baseBitrateKbps: 4600, baseMaxrateKbps: 6200, maxBitrateKbps: 9600, maxMaxrateKbps: 12000 }),
});

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_SOCKET_BACKLOG = 2 * 1024 * 1024;
export const LITE_SOCKET_BACKLOG = 192 * 1024;

export function shouldSkipStillPng({ lowMem = false, profile = undefined, maxBitrateKbps = 0 } = {}) {
  const isLowMem = lowMem === true || (profile !== undefined && parseProfileSetting(profile, false).lowMem);
  if (isLowMem) return true;
  const cap = parseMaxBitrateKbps(maxBitrateKbps).maxBitrateKbps;
  return cap > 0 && cap <= 4000;
}

export function resolveSocketBacklogLimit({ codec = "h264", lowMem = false, profile = undefined, maxBitrateKbps = 0 } = {}) {
  if (String(codec || "").toLowerCase() === "jpeg") return LITE_SOCKET_BACKLOG;
  if (shouldSkipStillPng({ lowMem, profile, maxBitrateKbps })) return LITE_SOCKET_BACKLOG;
  return MAX_SOCKET_BACKLOG;
}

export function normalizeQuality(raw) {
  const q = String(raw || "hd").trim().toLowerCase();
  return q === "sd" || q === "ultra" ? q : "hd";
}

function parseKbps(raw) {
  const m = /^(\d+(?:\.\d+)?)\s*k$/i.exec(String(raw || "").trim());
  return m ? Number(m[1]) : 0;
}

function scaleKbps(baseKbps, factor) {
  return Math.max(100, Math.round((baseKbps * factor) / 100) * 100);
}

/**
 * Compute the lowest ITU-T H.264 Table A-1 compliant level for (width, height, fps, profile, maxrateKbps).
 * Preserves legacy <=1280x800@<=20fps Baseline 3.1 (avc1.42E01F) for backward compatibility.
 * Note: 1920x1200 is 120x75 = 9,000 MBs, which exceeds both Level 4.0 (8,192) and Level 4.2 (8,704),
 * so it strictly selects Level 5.0 (MaxFS 22,080, avc1.640032 / avc1.42E032).
 */
export function resolveH264Level({
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  fps = H264_DEFAULT_FPS,
  profile = "high",
  maxrateKbps = 0,
  minLevel = "3.1",
} = {}) {
  const w = Math.max(16, Math.round(Number(width) || DEFAULT_WIDTH));
  const h = Math.max(16, Math.round(Number(height) || DEFAULT_HEIGHT));
  const rate = Math.max(1, Number(fps) || H264_DEFAULT_FPS);
  const isHigh = String(profile || "high").toLowerCase() === "high";
  const minNum = Number(minLevel) || 3.1;

  if (!isHigh && w <= LEGACY_BASE_WIDTH && h <= LEGACY_BASE_HEIGHT && rate <= H264_DEFAULT_FPS && maxrateKbps <= 14000 && minNum <= 3.1) {
    return H264_LEVELS[1]; // 3.1 (1F) — exact legacy SD codec string on <=1280x800
  }

  const mbW = Math.ceil(w / 16);
  const mbH = Math.ceil(h / 16);
  const fs = mbW * mbH;
  const mbps = fs * rate;
  for (const entry of H264_LEVELS) {
    if (Number(entry.level) < minNum) continue;
    const maxDimMb = Math.floor(Math.sqrt(entry.maxFs * 8));
    const maxBr = isHigh ? entry.maxBrHigh : entry.maxBrBase;
    if (fs <= entry.maxFs && mbps <= entry.maxMbps && mbW <= maxDimMb && mbH <= maxDimMb && maxrateKbps <= maxBr) {
      return entry;
    }
  }
  return H264_LEVELS[H264_LEVELS.length - 1];
}

export function resolveH264EncodingSpec(
  quality = "hd",
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  fps = H264_DEFAULT_FPS,
  { cpuCount = null, lowMem = false, profile = undefined, maxBitrateKbps = 0, machineTier = undefined } = {},
) {
  const q = normalizeQuality(quality);
  const isLowMem = lowMem === true || (profile !== undefined && parseProfileSetting(profile, false).lowMem);
  const tierNorm = String(machineTier ?? "").trim().toLowerCase();
  const capKbps = parseMaxBitrateKbps(maxBitrateKbps).maxBitrateKbps;
  const base = isLowMem
    ? (tierNorm === "lite" ? LITE_TIER_QUALITY_PROFILES[q] : LITE_QUALITY_PROFILES[q])
    : QUALITY_PROFILES[q];
  const w = Math.max(16, Math.round(Number(width) || DEFAULT_WIDTH));
  const h = Math.max(16, Math.round(Number(height) || DEFAULT_HEIGHT));
  const pixels = w * h;
  const ratio = pixels / BASE_PIXELS;

  const rate = Math.max(1, Number(fps) || H264_DEFAULT_FPS);
  const fpsScale = rate > H264_DEFAULT_FPS ? Math.pow(rate / H264_DEFAULT_FPS, 0.45) : 1;
  const parsedCpu = cpuCount === null || cpuCount === undefined ? NaN : Number(cpuCount);
  const effCpus = Number.isInteger(parsedCpu) && parsedCpu >= 1 ? parsedCpu : detectEffectiveCpuCount();

  let bitrate = base.bitrate;
  let maxrate = base.maxrate;
  let bufsize = base.bufsize;
  let preset = base.preset;
  let threads = null;
  let bitrateKbps = parseKbps(base.bitrate);
  let maxrateKbps = parseKbps(base.maxrate);
  let bufsizeKbps = parseKbps(base.bufsize);

  if (isLowMem) {
    preset = "ultrafast";
    if (ratio > 1 || rate > H264_DEFAULT_FPS) {
      const threadCap = rate >= 60 && effCpus >= 16 ? 8 : rate >= 30 && effCpus >= 8 ? 6 : 4;
      threads = Math.max(2, Math.min(threadCap, Math.floor(effCpus / 2)));
    }
  } else if (ratio > 1) {
    const hi = HIGH_RES_H264_TUNING[q];
    const factor = Math.sqrt(ratio);
    const fpsCapMult = rate > H264_DEFAULT_FPS ? Math.min(1.5, fpsScale) : 1;
    const maxBK = scaleKbps(hi.maxBitrateKbps, fpsCapMult);
    const maxMK = scaleKbps(hi.maxMaxrateKbps, fpsCapMult);
    const bK = Math.min(maxBK, scaleKbps(hi.baseBitrateKbps, factor * fpsScale));
    const mK = Math.min(maxMK, scaleKbps(hi.baseMaxrateKbps, factor * fpsScale));
    const bufK = scaleKbps(mK, 0.5);
    bitrateKbps = bK;
    maxrateKbps = mK;
    bufsizeKbps = bufK;
    bitrate = `${bK}k`;
    maxrate = `${mK}k`;
    bufsize = `${bufK}k`;
    preset = "ultrafast";
    const threadCap = rate >= 60 && effCpus >= 16 ? 8 : rate >= 30 && effCpus >= 8 ? 6 : 4;
    threads = Math.max(2, Math.min(threadCap, Math.floor(effCpus / 2)));
  } else if (rate > H264_DEFAULT_FPS) {
    const bK = scaleKbps(parseKbps(base.bitrate), fpsScale);
    const mK = scaleKbps(parseKbps(base.maxrate), fpsScale);
    const bufK = scaleKbps(mK, 0.5);
    bitrateKbps = bK;
    maxrateKbps = mK;
    bufsizeKbps = bufK;
    bitrate = `${bK}k`;
    maxrate = `${mK}k`;
    bufsize = `${bufK}k`;
    preset = rate >= 60 ? "ultrafast" : base.preset;
    const threadCap = rate >= 60 && effCpus >= 16 ? 8 : rate >= 30 && effCpus >= 8 ? 6 : 4;
    threads = Math.max(2, Math.min(threadCap, Math.floor(effCpus / 2)));
  }

  if (capKbps > 0) {
    const nextMax = Math.min(maxrateKbps, capKbps);
    const capBit = Math.max(200, Math.round(capKbps * 0.75));
    const nextBit = Math.min(bitrateKbps, capBit, nextMax);
    const capBuf = Math.max(200, Math.round(capKbps * 0.5));
    const nextBuf = Math.min(bufsizeKbps, capBuf, nextMax);
    maxrateKbps = nextMax;
    bitrateKbps = nextBit;
    bufsizeKbps = nextBuf;
    bitrate = `${nextBit}k`;
    maxrate = `${nextMax}k`;
    bufsize = `${nextBuf}k`;
  }

  const gop = rate > H264_DEFAULT_FPS ? Math.max(H264_GOP_FRAMES, Math.round(rate * 5)) : H264_GOP_FRAMES;
  const keyintMin = rate > H264_DEFAULT_FPS ? Math.max(H264_KEYINT_MIN_FRAMES, Math.round(rate * 2.5)) : H264_KEYINT_MIN_FRAMES;

  const lvl = resolveH264Level({
    width: w,
    height: h,
    fps: rate,
    profile: base.profile,
    maxrateKbps,
    minLevel: base.level,
  });
  const prefix = base.profile === "high" ? "avc1.6400" : "avc1.42E0";
  return {
    ...base,
    bitrate,
    maxrate,
    bufsize,
    preset,
    threads,
    gop,
    keyintMin,
    fps: rate,
    level: lvl.level,
    avcCodec: `${prefix}${lvl.idc}`,
  };
}

export function maxStillPngBytesFor(width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT) {
  const w = Math.max(16, Math.round(Number(width) || DEFAULT_WIDTH));
  const h = Math.max(16, Math.round(Number(height) || DEFAULT_HEIGHT));
  const ratio = (w * h) / BASE_PIXELS;
  if (ratio <= 1) return MAX_STILL_PNG_BYTES;
  return Math.min(MAX_STILL_PNG_BYTES_HI_RES, Math.round(MAX_STILL_PNG_BYTES * ratio));
}

export function avcCodecForQuality(
  quality = "hd",
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  fps = H264_DEFAULT_FPS,
  opts = {},
) {
  return resolveH264EncodingSpec(quality, width, height, fps, opts).avcCodec;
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

export function buildH264Args(display, width, height, quality = "hd", fps = H264_DEFAULT_FPS, opts = {}) {
  const spec = resolveH264EncodingSpec(quality, width, height, fps, opts);
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-framerate", String(fps), "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-an", "-c:v", "libx264",
    ...(spec.threads ? ["-threads", String(spec.threads)] : []),
    "-preset", spec.preset, "-tune", "zerolatency",
    "-pix_fmt", "yuv420p", "-profile:v", spec.profile, "-level", spec.level,
    "-g", String(spec.gop || H264_GOP_FRAMES), "-keyint_min", String(spec.keyintMin || H264_KEYINT_MIN_FRAMES), "-sc_threshold", "0",
    "-b:v", spec.bitrate, "-maxrate", spec.maxrate, "-bufsize", spec.bufsize,
    "-x264-params", "repeat-headers=1:annexb=1:aud=1",
    "-f", "h264", "pipe:1",
  ];
}

export function buildJpegArgs(display, width, height, quality = "hd", opts = {}) {
  const isLowMem = Boolean(opts?.lowMem) || (opts?.profile !== undefined && parseProfileSetting(opts.profile, false).lowMem);
  const q = normalizeQuality(quality);
  const spec = isLowMem ? LITE_QUALITY_PROFILES[q] : QUALITY_PROFILES[q];
  const fps = opts?.fps ? Math.max(1, Math.round(Number(opts.fps))) : (isLowMem ? MJPEG_LITE_FPS : MJPEG_DEFAULT_FPS);
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-framerate", String(fps), "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-an", "-c:v", "mjpeg", "-q:v", spec.mjpegQv, "-f", "image2pipe", "pipe:1",
  ];
}

export function buildStillArgs(display, width, height, format = "jpeg", opts = {}) {
  if (String(format || "jpeg").toLowerCase() === "png") {
    return [
      "-hide_banner", "-loglevel", "error",
      "-f", "x11grab", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
      "-vframes", "1", "-pix_fmt", "rgb24", "-vcodec", "png", "-compression_level", "3",
      "-f", "image2pipe", "pipe:1",
    ];
  }
  const qv =
    opts?.jpegQv !== undefined && opts?.jpegQv !== null
      ? String(opts.jpegQv)
      : shouldSkipStillPng(opts)
        ? "3"
        : "1";
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "x11grab", "-video_size", `${width}x${height}`, "-draw_mouse", "1", "-i", display,
    "-vframes", "1", "-pix_fmt", "yuvj444p", "-q:v", qv, "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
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
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  cpuCount = null,
  lowMem = undefined,
  profile = undefined,
  machineTier = undefined,
  maxBitrateKbps = undefined,
  fpsMode = undefined,
  defaultQuality = undefined,
  resolutionSwitchable = false,
  availableResolutions = PRESET_RESOLUTIONS,
  childEnv = process.env,
  privilegeDrop = null,
  ensureDisplayReady = async () => {},
  capabilitiesOverride = null,
  customProducerFactory = null,
} = {}) {
  let curWidth = Math.max(16, Math.round(Number(width) || DEFAULT_WIDTH));
  let curHeight = Math.max(16, Math.round(Number(height) || DEFAULT_HEIGHT));
  const parsedHubCpu = cpuCount === null || cpuCount === undefined ? NaN : Number(cpuCount);
  const effectiveCpuCount = Number.isInteger(parsedHubCpu) && parsedHubCpu >= 1
    ? parsedHubCpu
    : detectEffectiveCpuCount({ env: childEnv });
  const resolvedProfile = parseProfileSetting(
    profile !== undefined ? profile : (childEnv?.CLOUDDIVE_PROFILE ?? childEnv?.DESK_PROFILE),
    lowMem !== undefined ? lowMem : (childEnv?.CLOUDDIVE_LOW_MEM ?? childEnv?.DESK_LOW_MEM),
  );
  const effectiveLowMem = resolvedProfile.lowMem;
  const effectiveMachineTier = String(
    machineTier !== undefined ? machineTier : (childEnv?.CLOUDDIVE_MACHINE_TIER ?? childEnv?.DESK_MACHINE_TIER ?? ""),
  ).trim().toLowerCase() || undefined;
  const effectiveMaxBitrateKbps = parseMaxBitrateKbps(
    maxBitrateKbps !== undefined
      ? maxBitrateKbps
      : (childEnv?.CLOUDDIVE_MAX_BITRATE_KBPS ?? childEnv?.DESK_MAX_BITRATE_KBPS),
  ).maxBitrateKbps;
  const skipStillPng = shouldSkipStillPng({
    lowMem: effectiveLowMem,
    maxBitrateKbps: effectiveMaxBitrateKbps,
  });
  const stillJpegQv = skipStillPng ? 3 : 1;
  const mjpegFps = effectiveLowMem ? MJPEG_LITE_FPS : MJPEG_DEFAULT_FPS;
  const hubDefaultQuality = normalizeQuality(
    defaultQuality !== undefined ? defaultQuality : (childEnv?.CLOUDDIVE_QUALITY ?? childEnv?.DESK_QUALITY ?? "hd"),
  );
  let hubFpsMode = normalizeFpsMode(
    fpsMode !== undefined ? fpsMode : (childEnv?.CLOUDDIVE_FPS_MODE ?? childEnv?.CLOUDDIVE_FPS ?? "auto"),
  );
  const currentAutoFps = () =>
    resolveAdaptiveH264Fps({
      cpuCount: effectiveCpuCount,
      width: curWidth,
      height: curHeight,
      env: childEnv,
      lowMem: effectiveLowMem,
      machineTier: effectiveMachineTier,
    });
  const desiredH264Fps = () =>
    resolveEffectiveH264Fps(hubFpsMode, {
      cpuCount: effectiveCpuCount,
      width: curWidth,
      height: curHeight,
      env: childEnv,
      lowMem: effectiveLowMem,
      machineTier: effectiveMachineTier,
    });
  const isSwitchable = () =>
    typeof resolutionSwitchable === "function"
      ? Boolean(resolutionSwitchable())
      : Boolean(resolutionSwitchable);
  const rawCaps = capabilitiesOverride || detectFfmpegCapabilities();
  const caps = {
    hasFfmpeg: Boolean(rawCaps.hasFfmpeg),
    hasH264: Boolean(rawCaps.hasH264),
    hasPng: rawCaps.hasPng !== undefined ? Boolean(rawCaps.hasPng) : Boolean(rawCaps.hasFfmpeg),
  };
  const clients = new Set();
  let seq = 0;
  let streamGen = 1;

  // Shared H.264 producer state
  let h264Proc = null;
  let h264Quality = hubDefaultQuality;
  let h264Fps = desiredH264Fps();
  let h264StopTimer = null;
  let h264Gen = 0;
  let lastKeyframe = null;

  // Shared MJPEG producer state
  let jpegProc = null;
  let jpegQuality = hubDefaultQuality;
  let jpegStopTimer = null;
  let jpegGen = 0;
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
    if (list.length === 0) return hubDefaultQuality;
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
    if (skipStillPng) return "jpeg";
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
    const autoFps = currentAutoFps();
    const activeH264Fps = desiredH264Fps();
    client.awaitingMotionNotify = false;
    sendJson(client, {
      type: "hello",
      codec: client.codec,
      quality: client.quality,
      effectiveQuality,
      width: curWidth,
      height: curHeight,
      resolution: `${curWidth}x${curHeight}`,
      resolutionSwitchable: isSwitchable(),
      availableResolutions: [...availableResolutions],
      fps: client.codec === "h264" ? activeH264Fps : mjpegFps,
      fpsMode: hubFpsMode,
      autoFps,
      cpuCount: effectiveCpuCount,
      availableFpsModes: [...AVAILABLE_FPS_MODES],
      avcCodec: avcCodecForQuality(effectiveQuality, curWidth, curHeight, activeH264Fps, {
        cpuCount: effectiveCpuCount,
        lowMem: effectiveLowMem,
        maxBitrateKbps: effectiveMaxBitrateKbps,
        machineTier: effectiveMachineTier,
      }),
      stillProtocol: STILL_PROTOCOL_VERSION,
      stillFormat: preferredStillFormat(client.quality),
      motionEpoch,
      streamGen,
      capabilities: caps,
    });
  }

  function sendBinary(client, frameType, payload, ts = Date.now()) {
    if (client.closed || client.socket.destroyed) return;
    const backlogLimit = resolveSocketBacklogLimit({
      codec: client.codec,
      lowMem: effectiveLowMem,
      maxBitrateKbps: effectiveMaxBitrateKbps,
    });
    if (frameType === FRAME_MOTION_JPEG && client.socket.writableLength > backlogLimit) {
      return;
    }
    if (frameType === FRAME_H264_DELTA && client.socket.writableLength > backlogLimit) {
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
            quality: fmt === "png" ? 1 : stillJpegQv,
            width: curWidth,
            height: curHeight,
          }),
        )
        .then((buf) => (buf && buf.length > 100 ? { buf, format: detectStillFormat(buf) } : null))
        .catch(() => null);
    }
    return new Promise((resolveCapture) => {
      const args = buildStillArgs(display, curWidth, curHeight, fmt, { jpegQv: stillJpegQv });
      const wrapped = buildPrivilegeDropCommand("ffmpeg", args, privilegeDrop);
      const p = spawn(wrapped.command, wrapped.args, {
        env: { ...childEnv, DISPLAY: display, ...wrapped.envOverrides },
        stdio: ["ignore", "pipe", "ignore"],
      });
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
      const pngCap = maxStillPngBytesFor(curWidth, curHeight);
      if (wantFormat === "png" && (!result || (result.format === "png" && result.buf.length > pngCap))) {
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

  function terminateProducerProcess(proc) {
    if (!proc) return;
    try { proc.stdout?.removeAllListeners?.("data"); } catch {}
    try { proc.kill("SIGTERM"); } catch {}
    if (typeof proc.exitCode === "number" || proc.killed === true) {
      const killer = setTimeout(() => {
        if (proc.exitCode === null && !proc.signalCode) {
          try { proc.kill("SIGKILL"); } catch {}
        }
      }, 1000);
      killer.unref?.();
    }
  }

  function stopH264Producer() {
    h264Gen += 1;
    if (h264StopTimer) {
      clearTimeout(h264StopTimer);
      h264StopTimer = null;
    }
    if (h264Proc) {
      const old = h264Proc;
      h264Proc = null;
      lastKeyframe = null;
      terminateProducerProcess(old);
    }
  }

  function stopJpegProducer() {
    jpegGen += 1;
    if (jpegStopTimer) {
      clearTimeout(jpegStopTimer);
      jpegStopTimer = null;
    }
    if (jpegProc) {
      const old = jpegProc;
      jpegProc = null;
      lastJpegFrame = null;
      terminateProducerProcess(old);
    }
  }

  function ensureH264Producer({ notifyPeers = false, preserveStreamGen = false, notifyOnStart = false } = {}) {
    if (h264StopTimer) {
      clearTimeout(h264StopTimer);
      h264StopTimer = null;
    }
    const wantQuality = desiredQualityFor("h264");
    const wantFps = desiredH264Fps();
    if (h264Proc && h264Quality === wantQuality && h264Fps === wantFps) return false;
    const paramsChanged = Boolean(h264Proc && (h264Quality !== wantQuality || h264Fps !== wantFps));
    if (paramsChanged) {
      stopH264Producer();
    }
    if (!preserveStreamGen) {
      streamGen += 1;
    }
    h264Quality = wantQuality;
    h264Fps = wantFps;
    const gen = ++h264Gen;
    const didNotifyPeers = Boolean((paramsChanged || notifyOnStart) && notifyPeers);
    if (didNotifyPeers) {
      lastKeyframe = null;
      bumpMotion(Date.now(), { scheduleStill: true });
      for (const c of clientsFor("h264")) {
        c.needsKeyframe = true;
        sendHello(c);
      }
    }
    if (customProducerFactory?.startH264) {
      h264Proc = customProducerFactory.startH264({
        onAu: (au) => {
          if (gen !== h264Gen) return;
          onH264Au(au);
        },
        quality: wantQuality,
        fps: wantFps,
        width: curWidth,
        height: curHeight,
      });
      return didNotifyPeers;
    }
    const splitter = createAnnexBAuSplitter((au) => {
      if (gen !== h264Gen) return;
      onH264Au(au);
    });
    const args = buildH264Args(display, curWidth, curHeight, wantQuality, wantFps, {
      cpuCount: effectiveCpuCount,
      lowMem: effectiveLowMem,
      maxBitrateKbps: effectiveMaxBitrateKbps,
      machineTier: effectiveMachineTier,
    });
    const wrapped = buildPrivilegeDropCommand("ffmpeg", args, privilegeDrop);
    const proc = spawn(wrapped.command, wrapped.args, {
      env: { ...childEnv, DISPLAY: display, ...wrapped.envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    h264Proc = proc;
    proc.stdout.on("data", (chunk) => {
      if (gen !== h264Gen) return;
      splitter.push(chunk);
    });
    proc.on("exit", () => {
      if (h264Proc === proc) h264Proc = null;
      if (gen === h264Gen && clientsFor("h264").length > 0) {
        setTimeout(() => {
          if (gen === h264Gen && clientsFor("h264").length > 0) {
            ensureH264Producer({ notifyPeers: true, notifyOnStart: true });
          }
        }, 1000).unref();
      }
    });
    proc.on("error", () => {
      if (h264Proc === proc) h264Proc = null;
    });
    return didNotifyPeers;
  }

  function ensureJpegProducer({ notifyPeers = false, preserveStreamGen = false, notifyOnStart = false } = {}) {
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
    if (!preserveStreamGen) {
      streamGen += 1;
    }
    jpegQuality = wantQuality;
    const gen = ++jpegGen;
    const didNotifyPeers = Boolean((qualityChanged || notifyOnStart) && notifyPeers);
    if (didNotifyPeers) {
      lastJpegFrame = null;
      bumpMotion(Date.now(), { scheduleStill: true });
      for (const c of clientsFor("jpeg")) {
        sendHello(c);
      }
    }
    if (customProducerFactory?.startJpeg) {
      jpegProc = customProducerFactory.startJpeg({
        onFrame: (jpg) => {
          if (gen !== jpegGen) return;
          onJpegFrame(jpg);
        },
        quality: wantQuality,
        fps: mjpegFps,
        width: curWidth,
        height: curHeight,
      });
      return didNotifyPeers;
    }
    const splitter = createJpegSplitter((jpg) => {
      if (gen !== jpegGen) return;
      onJpegFrame(jpg);
    });
    const args = buildJpegArgs(display, curWidth, curHeight, wantQuality, { lowMem: effectiveLowMem, fps: mjpegFps });
    const wrapped = buildPrivilegeDropCommand("ffmpeg", args, privilegeDrop);
    const proc = spawn(wrapped.command, wrapped.args, {
      env: { ...childEnv, DISPLAY: display, ...wrapped.envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    jpegProc = proc;
    proc.stdout.on("data", (chunk) => {
      if (gen !== jpegGen) return;
      splitter.push(chunk);
    });
    proc.on("exit", () => {
      if (jpegProc === proc) jpegProc = null;
      if (gen === jpegGen && clientsFor("jpeg").length > 0) {
        setTimeout(() => {
          if (gen === jpegGen && clientsFor("jpeg").length > 0) {
            ensureJpegProducer({ notifyPeers: true, notifyOnStart: true });
          }
        }, 1000).unref();
      }
    });
    proc.on("error", () => {
      if (jpegProc === proc) jpegProc = null;
    });
    return didNotifyPeers;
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
    const rawQualityParam = url.searchParams.get("quality");
    const quality =
      rawQualityParam && rawQualityParam.trim() && rawQualityParam.trim().toLowerCase() !== "auto"
        ? normalizeQuality(rawQualityParam)
        : hubDefaultQuality;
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
            } else if (msg.type === "fps" || msg.type === "set_fps") {
              setFpsMode(msg.fpsMode !== undefined ? msg.fpsMode : msg.fps);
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

  function disconnectAllClients() {
    for (const c of [...clients]) closeClient(c);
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

  function setResolution(nextWidth, nextHeight) {
    const nw = Math.round(Number(nextWidth));
    const nh = Math.round(Number(nextHeight));
    if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw < 16 || nh < 16) return false;
    if (nw === curWidth && nh === curHeight) return false;
    curWidth = nw;
    curHeight = nh;
    streamGen += 1;
    lastStill = null;
    lastJpegSig = "";
    pendingStillRequest = null;
    stopH264Producer();
    stopJpegProducer();
    bumpMotion(Date.now(), { scheduleStill: true });
    for (const c of activeClients()) {
      c.needsKeyframe = c.codec === "h264";
      sendHello(c);
    }
    if (clientsFor("h264").length > 0) ensureH264Producer({ notifyPeers: false, preserveStreamGen: true });
    if (clientsFor("jpeg").length > 0) ensureJpegProducer({ notifyPeers: false, preserveStreamGen: true });
    return true;
  }

  function setFpsMode(rawMode) {
    const nextMode = normalizeFpsMode(rawMode);
    const prevMode = hubFpsMode;
    const prevFps = desiredH264Fps();
    hubFpsMode = nextMode;
    const nextFps = desiredH264Fps();
    const autoFps = currentAutoFps();
    const modeChanged = nextMode !== prevMode;
    const fpsChanged = nextFps !== prevFps;
    if (fpsChanged) {
      const restarted = clientsFor("h264").length > 0 ? ensureH264Producer({ notifyPeers: true }) : false;
      if (!restarted) {
        h264Fps = nextFps;
        for (const c of activeClients()) sendHello(c);
      } else {
        for (const c of clientsFor("jpeg")) sendHello(c);
      }
    } else if (modeChanged) {
      for (const c of activeClients()) sendHello(c);
    }
    return {
      changed: modeChanged || fpsChanged,
      fpsMode: hubFpsMode,
      fps: nextFps,
      autoFps,
      cpuCount: effectiveCpuCount,
      availableFpsModes: [...AVAILABLE_FPS_MODES],
    };
  }

  function stats() {
    const autoFps = currentAutoFps();
    const activeFps = desiredH264Fps();
    return {
      capabilities: caps,
      width: curWidth,
      height: curHeight,
      resolution: `${curWidth}x${curHeight}`,
      resolutionSwitchable: isSwitchable(),
      fps: activeFps,
      fpsMode: hubFpsMode,
      autoFps,
      mjpegFps,
      defaultQuality: hubDefaultQuality,
      ...(effectiveMachineTier ? { machineTier: effectiveMachineTier } : {}),
      maxBitrateKbps: effectiveMaxBitrateKbps,
      cpuCount: effectiveCpuCount,
      availableFpsModes: [...AVAILABLE_FPS_MODES],
      clients: clients.size,
      h264Clients: clientsFor("h264").length,
      jpegClients: clientsFor("jpeg").length,
      h264Quality,
      jpegQuality,
      motionEpoch,
      streamGen,
      stillFormat: lastStill?.format || null,
    };
  }

  return { handleUpgrade, disconnectAllClients, shutdown, stats, notifyActivity, setResolution, setFpsMode };
}
