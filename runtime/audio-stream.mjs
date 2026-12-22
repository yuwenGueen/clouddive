#!/usr/bin/env node
// On-demand remote desktop audio streamer for CloudDive (zero viewers = zero CPU overhead).
// Captures PulseAudio virtual sink monitor (`clouddive_sink.monitor`) via a single shared
// `ffmpeg -f pulse` subprocess ONLY while >= 1 authenticated client is connected to WSS /viewer/audio.
//
// Binary frame format (13-byte header + interleaved signed 16-bit LE PCM payload):
//   [0]      uint8     frameType (0x11 = PCM s16le)
//   [1..4]   uint32be  sequence number
//   [5..12]  float64be server timestamp (Date.now())
//   [13..N]  interleaved s16le PCM bytes (aligned to channels * 2 bytes)

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { buildPrivilegeDropCommand } from "./desktop-env.mjs";
import { decodeWsFrames, encodeWsFrame } from "./stream.mjs";

export const AUDIO_FRAME_PCM16 = 0x11;
export const AUDIO_HEADER_BYTES = 13;
export const AUDIO_SAMPLE_RATE = 24000;
export const AUDIO_CHANNELS = 2;
export const AUDIO_FORMAT = "pcm_s16le";
export const AUDIO_FRAME_MS = 20;
export const AUDIO_FRAGMENT_MS = 40;
export const MIN_AUDIO_FRAGMENT_MS = 10;
export const MAX_AUDIO_FRAGMENT_MS = 500;
export const AUDIO_IDLE_STOP_MS = 2000;
export const AUDIO_SELF_HEAL_COOLDOWN_MS = 5000;
export const AUDIO_RETRY_DELAY_MS = 500;
export const MAX_AUDIO_SOCKET_BACKLOG = 256 * 1024;
export const DEFAULT_PULSE_SINK = "clouddive_sink";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function resolveAudioFragmentMs(fragmentMs, env = process.env) {
  const hasExplicit = fragmentMs !== undefined && fragmentMs !== null && String(fragmentMs).trim() !== "";
  const rawInput = hasExplicit ? fragmentMs : env?.CLOUDDIVE_AUDIO_FRAGMENT_MS;
  if (rawInput === undefined || rawInput === null || String(rawInput).trim() === "") {
    return AUDIO_FRAGMENT_MS;
  }
  const n = Number(rawInput);
  if (!Number.isFinite(n) || n <= 0) {
    return AUDIO_FRAGMENT_MS;
  }
  return Math.max(MIN_AUDIO_FRAGMENT_MS, Math.min(MAX_AUDIO_FRAGMENT_MS, Math.round(n)));
}

export function computePulseFragmentSize({
  sampleRate = AUDIO_SAMPLE_RATE,
  channels = AUDIO_CHANNELS,
  fragmentMs = undefined,
  env = process.env,
} = {}) {
  const rate = Math.max(8000, Math.min(48000, Math.round(Number(sampleRate) || AUDIO_SAMPLE_RATE)));
  const ch = Math.max(1, Math.min(2, Math.round(Number(channels) || AUDIO_CHANNELS)));
  const ms = resolveAudioFragmentMs(fragmentMs, env);
  const bytesPerSampleFrame = ch * 2;
  const rawBytes = Math.round((rate * bytesPerSampleFrame * ms) / 1000);
  return Math.max(bytesPerSampleFrame, Math.round(rawBytes / bytesPerSampleFrame) * bytesPerSampleFrame);
}

export function buildPulseAudioArgs({
  source = `${DEFAULT_PULSE_SINK}.monitor`,
  sampleRate = AUDIO_SAMPLE_RATE,
  channels = AUDIO_CHANNELS,
  fragmentMs = undefined,
  env = process.env,
} = {}) {
  const rate = Math.max(8000, Math.min(48000, Math.round(Number(sampleRate) || AUDIO_SAMPLE_RATE)));
  const ch = Math.max(1, Math.min(2, Math.round(Number(channels) || AUDIO_CHANNELS)));
  const fragmentSize = computePulseFragmentSize({ sampleRate: rate, channels: ch, fragmentMs, env });
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-fflags",
    "nobuffer",
    "-flags",
    "low_delay",
    "-f",
    "pulse",
    "-sample_rate",
    String(rate),
    "-channels",
    String(ch),
    "-fragment_size",
    String(fragmentSize),
    "-i",
    String(source || `${DEFAULT_PULSE_SINK}.monitor`),
    "-vn",
    "-ac",
    String(ch),
    "-ar",
    String(rate),
    "-acodec",
    "pcm_s16le",
    "-flush_packets",
    "1",
    "-f",
    "s16le",
    "pipe:1",
  ];
}

export function encodeAudioPacket(frameType, seq, timestampMs, payload) {
  const hdr = Buffer.allocUnsafe(AUDIO_HEADER_BYTES);
  hdr[0] = frameType & 0xff;
  hdr.writeUInt32BE(seq >>> 0, 1);
  hdr.writeDoubleBE(timestampMs, 5);
  return Buffer.concat([hdr, payload]);
}

/**
 * Accumulates arbitrary stdout chunks into fixed-size PCM frames aligned to sample/channel boundaries.
 */
export function createPcmFrameChunker({
  frameBytes = Math.round((AUDIO_SAMPLE_RATE * AUDIO_FRAME_MS) / 1000) * AUDIO_CHANNELS * 2,
  onChunk,
} = {}) {
  const size = Math.max(4, Math.floor(Number(frameBytes) || 1920));
  let buf = Buffer.alloc(0);
  return {
    push(data) {
      if (!data || data.length === 0) return;
      buf = buf.length > 0 ? Buffer.concat([buf, data]) : Buffer.from(data);
      while (buf.length >= size) {
        const chunk = Buffer.from(buf.subarray(0, size));
        buf = buf.subarray(size);
        onChunk?.(chunk);
      }
      if (buf.length > size * 32) {
        buf = Buffer.alloc(0);
      }
    },
    reset() {
      buf = Buffer.alloc(0);
    },
  };
}

export function detectFfmpegPulseSupport() {
  const res = spawnSync("ffmpeg", ["-hide_banner", "-formats"], { encoding: "utf8", timeout: 3000 });
  if (res.status !== 0) return { hasFfmpeg: false, hasPulse: false };
  const stdout = res.stdout || "";
  const hasPulse = /\bpulse\b/.test(stdout);
  return { hasFfmpeg: true, hasPulse };
}

function pulseSocketPathFromServer(pulseServer) {
  const s = String(pulseServer || "").trim();
  if (!s) return "";
  if (s.startsWith("unix:")) return s.slice(5);
  if (s.startsWith("/")) return s;
  return "";
}

export function createAudioStreamHub({
  enabled = true,
  pulseServer = "",
  pulseSink = DEFAULT_PULSE_SINK,
  sampleRate = AUDIO_SAMPLE_RATE,
  channels = AUDIO_CHANNELS,
  frameMs = AUDIO_FRAME_MS,
  fragmentMs = undefined,
  idleStopMs = AUDIO_IDLE_STOP_MS,
  selfHealCooldownMs = AUDIO_SELF_HEAL_COOLDOWN_MS,
  retryDelayMs = AUDIO_RETRY_DELAY_MS,
  maxSocketBacklog = MAX_AUDIO_SOCKET_BACKLOG,
  childEnv = process.env,
  privilegeDrop = null,
  ensureAudioReady = async () => {},
  capabilitiesOverride = null,
  checkPulseAvailable = null,
  customProducerFactory = null,
} = {}) {
  const rate = Math.max(8000, Math.min(48000, Math.round(Number(sampleRate) || AUDIO_SAMPLE_RATE)));
  const ch = Math.max(1, Math.min(2, Math.round(Number(channels) || AUDIO_CHANNELS)));
  const chunkMs = Math.max(10, Math.min(100, Math.round(Number(frameMs) || AUDIO_FRAME_MS)));
  const fragMs = resolveAudioFragmentMs(fragmentMs, process.env);
  const frameBytes = Math.round((rate * chunkMs) / 1000) * ch * 2;
  const sinkName = String(pulseSink || DEFAULT_PULSE_SINK).trim() || DEFAULT_PULSE_SINK;
  const sourceName = `${sinkName}.monitor`;
  const stopDelayMs = Math.max(50, Math.floor(Number(idleStopMs) || AUDIO_IDLE_STOP_MS));
  const healCooldownMs = Math.max(0, Math.floor(Number(selfHealCooldownMs ?? AUDIO_SELF_HEAL_COOLDOWN_MS)));
  const restartDelayMs = Math.max(20, Math.floor(Number(retryDelayMs ?? AUDIO_RETRY_DELAY_MS)));
  const backlogLimit = Math.max(4096, Math.floor(Number(maxSocketBacklog) || MAX_AUDIO_SOCKET_BACKLOG));

  let cachedCaps = capabilitiesOverride
    ? { hasFfmpeg: Boolean(capabilitiesOverride.hasFfmpeg), hasPulse: Boolean(capabilitiesOverride.hasPulse) }
    : null;

  function getCaps() {
    if (!cachedCaps) {
      cachedCaps = detectFfmpegPulseSupport();
    }
    return cachedCaps;
  }

  function isAvailable() {
    if (!enabled) return false;
    if (typeof checkPulseAvailable === "function") {
      return Boolean(checkPulseAvailable());
    }
    if (customProducerFactory) {
      return true;
    }
    const caps = getCaps();
    if (!caps.hasFfmpeg || !caps.hasPulse) return false;
    const sockPath = pulseSocketPathFromServer(pulseServer);
    if (!sockPath) return false;
    return existsSync(sockPath);
  }

  const clients = new Set();
  let audioProc = null;
  let audioGen = 0;
  let stopTimer = null;
  let retryTimer = null;
  let seq = 0;
  let droppedFrames = 0;
  let closedAll = false;
  let lastSelfHealAt = 0;
  let selfHealPromise = null;
  let selfHealCount = 0;
  let lastSelfHealError = "";

  async function triggerSelfHeal(reason = "connect") {
    if (closedAll || !enabled || typeof ensureAudioReady !== "function") return false;
    if (selfHealPromise) return selfHealPromise;
    const now = Date.now();
    if (lastSelfHealAt > 0 && healCooldownMs > 0 && now - lastSelfHealAt < healCooldownMs) {
      return isAvailable();
    }
    lastSelfHealAt = now;
    selfHealCount += 1;
    selfHealPromise = (async () => {
      try {
        await ensureAudioReady({ reason });
        lastSelfHealError = "";
      } catch (err) {
        lastSelfHealError = err instanceof Error ? err.message : String(err);
      }
      return isAvailable();
    })().finally(() => {
      selfHealPromise = null;
    });
    return selfHealPromise;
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
    sendJson(client, {
      type: "hello",
      format: AUDIO_FORMAT,
      codec: AUDIO_FORMAT,
      sampleRate: rate,
      channels: ch,
      frameMs: chunkMs,
      frameType: AUDIO_FRAME_PCM16,
      headerBytes: AUDIO_HEADER_BYTES,
      sink: sinkName,
      source: sourceName,
    });
  }

  function broadcastPcmChunk(chunk) {
    if (clients.size === 0 || !chunk || chunk.length === 0) return;
    const ts = Date.now();
    const packet = encodeAudioPacket(AUDIO_FRAME_PCM16, ++seq, ts, chunk);
    const frame = encodeWsFrame(0x02, packet);
    for (const client of [...clients]) {
      if (client.closed || client.socket.destroyed) {
        closeClient(client);
        continue;
      }
      if (client.socket.writableLength > backlogLimit) {
        droppedFrames += 1;
        continue;
      }
      try {
        client.socket.write(frame);
      } catch {
        closeClient(client);
      }
    }
  }

  function terminateProc(proc) {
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

  function stopProducer() {
    audioGen += 1;
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (audioProc) {
      const old = audioProc;
      audioProc = null;
      terminateProc(old);
    }
  }

  function scheduleProducerRecovery(gen, { needSelfHeal = false } = {}) {
    if (closedAll || gen !== audioGen || clients.size === 0) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      if (closedAll || gen !== audioGen || clients.size === 0 || audioProc) return;
      if (needSelfHeal || !isAvailable()) {
        await triggerSelfHeal("ffmpeg_exit");
      }
      if (!closedAll && gen === audioGen && clients.size > 0 && !audioProc && isAvailable()) {
        ensureProducer();
      }
    }, restartDelayMs);
    retryTimer.unref?.();
  }

  function ensureProducer() {
    if (closedAll || !enabled) return;
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (audioProc) return;
    const gen = ++audioGen;
    const chunker = createPcmFrameChunker({
      frameBytes,
      onChunk: (chunk) => {
        if (gen !== audioGen) return;
        broadcastPcmChunk(chunk);
      },
    });

    const wireExitRecovery = (proc) => {
      if (!proc || typeof proc.on !== "function") return;
      proc.on("exit", (code, sig) => {
        if (audioProc === proc) audioProc = null;
        if (!closedAll && gen === audioGen && clients.size > 0) {
          const abnormal = (typeof code === "number" && code !== 0) || Boolean(sig) || !isAvailable();
          scheduleProducerRecovery(gen, { needSelfHeal: abnormal });
        }
      });
      proc.on("error", () => {
        if (audioProc === proc) audioProc = null;
        if (!closedAll && gen === audioGen && clients.size > 0) {
          scheduleProducerRecovery(gen, { needSelfHeal: true });
        }
      });
    };

    if (customProducerFactory?.startAudio) {
      const customProc = customProducerFactory.startAudio({
        onPcm: (buf) => {
          if (gen !== audioGen) return;
          chunker.push(buf);
        },
        source: sourceName,
        sampleRate: rate,
        channels: ch,
        frameBytes,
      });
      audioProc = customProc;
      wireExitRecovery(customProc);
      return;
    }

    const args = buildPulseAudioArgs({
      source: sourceName,
      sampleRate: rate,
      channels: ch,
      fragmentMs: fragMs,
    });
    const wrapped = buildPrivilegeDropCommand("ffmpeg", args, privilegeDrop);
    const spawnEnv = {
      ...childEnv,
      ...(pulseServer ? { PULSE_SERVER: pulseServer } : {}),
      PULSE_SINK: sinkName,
      ...wrapped.envOverrides,
    };
    const proc = spawn(wrapped.command, wrapped.args, {
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    audioProc = proc;
    proc.stdout.on("data", (data) => {
      if (gen !== audioGen) return;
      chunker.push(data);
    });
    proc.stderr?.on("data", () => {});
    wireExitRecovery(proc);
  }

  function scheduleIdleStop() {
    if (clients.size > 0 || !audioProc || stopTimer) return;
    stopTimer = setTimeout(() => {
      stopTimer = null;
      if (clients.size === 0 && audioProc) {
        stopProducer();
      }
    }, stopDelayMs);
    stopTimer.unref?.();
  }

  function closeClient(client) {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    try { client.socket.destroy(); } catch {}
    if (clients.size === 0) {
      scheduleIdleStop();
    }
  }

  async function handleUpgrade(req, socket, head) {
    const wsKey = req.headers["sec-websocket-key"];
    if (!wsKey) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    if (!enabled) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }
    if (!isAvailable()) {
      await triggerSelfHeal("upgrade");
    }
    if (!isAvailable()) {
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
      closed: false,
      rxBuf: head?.length ? Buffer.from(head) : Buffer.alloc(0),
    };
    clients.add(client);
    sendHello(client);
    ensureProducer();

    const drainFrames = () => {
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
            }
          } catch {}
        }
      }
    };

    drainFrames();
    socket.on("data", (chunk) => {
      client.rxBuf = client.rxBuf.length ? Buffer.concat([client.rxBuf, chunk]) : chunk;
      drainFrames();
    });
    socket.on("end", () => closeClient(client));
    socket.on("close", () => closeClient(client));
    socket.on("error", () => closeClient(client));
  }

  function shutdown() {
    closedAll = true;
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    for (const c of [...clients]) {
      c.closed = true;
      clients.delete(c);
      try { c.socket.destroy(); } catch {}
    }
    stopProducer();
  }

  function stats() {
    return {
      enabled: Boolean(enabled),
      available: isAvailable(),
      running: Boolean(audioProc),
      clients: clients.size,
      sampleRate: rate,
      channels: ch,
      frameMs: chunkMs,
      fragmentMs: fragMs,
      format: AUDIO_FORMAT,
      sink: sinkName,
      droppedFrames,
      selfHealCount,
      ...(lastSelfHealError ? { lastSelfHealError } : {}),
    };
  }

  return {
    handleUpgrade,
    isAvailable,
    ensureAudio: () => triggerSelfHeal("manual"),
    shutdown,
    stats,
  };
}
