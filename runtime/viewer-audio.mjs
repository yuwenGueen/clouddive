// Client-side Web Audio API remote desktop audio player for CloudDive Live Viewer.
// Pure browser ES Module (zero build tools); pure PCM decoding & jitter scheduler helpers
// are exported for Node unit tests.

import { t } from "./viewer-i18n.mjs";

export const AUDIO_FRAME_PCM16 = 0x11;
export const AUDIO_HEADER_BYTES = 13;

/**
 * Decode a binary audio packet from WSS /viewer/audio:
 *   [0] frameType, [1..4] uint32be seq, [5..12] float64be ts, [13..] interleaved s16le PCM.
 */
export function decodeAudioPacket(arrayBuffer) {
  if (!arrayBuffer) return null;
  const view = arrayBuffer instanceof Uint8Array
    ? arrayBuffer
    : new Uint8Array(arrayBuffer);
  if (view.byteLength <= AUDIO_HEADER_BYTES) return null;
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const frameType = view[0];
  const seq = dv.getUint32(1, false);
  const ts = dv.getFloat64(5, false);
  const pcmBytes = view.subarray(AUDIO_HEADER_BYTES);
  return { frameType, seq, ts, pcmBytes };
}

/**
 * Convert little-endian interleaved signed 16-bit PCM bytes into per-channel Float32Arrays [-1, 1].
 */
export function deinterleavePcm16(pcmBytes, channels = 2) {
  const ch = Math.max(1, Math.min(2, Math.round(Number(channels) || 2)));
  const bytes = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes || 0);
  const frameStride = ch * 2;
  const frames = Math.floor(bytes.byteLength / frameStride);
  const out = Array.from({ length: ch }, () => new Float32Array(frames));
  if (frames === 0) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, frames * frameStride);
  for (let i = 0; i < frames; i += 1) {
    const base = i * frameStride;
    for (let c = 0; c < ch; c += 1) {
      const sample = dv.getInt16(base + c * 2, true);
      out[c][i] = sample < 0 ? sample / 32768 : sample / 32767;
    }
  }
  return out;
}

/**
 * Adaptive low-latency jitter-buffer playout scheduler for Web Audio API AudioBufferSourceNodes.
 * Prevents drift/latency buildup while smoothing minor network jitter across Chrome, Safari & iOS.
 */
export function createAudioJitterScheduler({
  targetBufferSec = 0.08,
  minBufferSec = 0.04,
  maxBufferSec = 0.2,
  maxLeadSec = 0.36,
} = {}) {
  let nextAt = 0;
  let target = targetBufferSec;
  let underruns = 0;
  let dropped = 0;

  return {
    reset() {
      nextAt = 0;
      target = targetBufferSec;
    },
    schedule(nowSec, chunkDurationSec) {
      const now = Number(nowSec) || 0;
      const dur = Math.max(0.001, Number(chunkDurationSec) || 0.02);

      // Too far ahead (latency buildup after tab stall / burst): drop frame to snap back to live edge
      if (nextAt > 0 && nextAt - now > maxLeadSec) {
        dropped += 1;
        return { startAt: null, nextAt, dropped: true, underrun: false, target };
      }

      let underrun = false;
      if (nextAt <= 0) {
        nextAt = now + target;
      } else if (now > nextAt) {
        if (now - nextAt < 0.6) {
          underrun = true;
          underruns += 1;
          target = Math.min(maxBufferSec, target + 0.025);
        }
        nextAt = now + target;
      } else {
        target = Math.max(minBufferSec, target - dur * 0.002);
      }

      const startAt = nextAt;
      nextAt = startAt + dur;
      return { startAt, nextAt, dropped: false, underrun, target };
    },
    stats() {
      return { nextAt, target, underruns, dropped };
    },
  };
}

/**
 * Browser controller for on-demand remote desktop audio (WSS /viewer/audio -> Web Audio API).
 * Muted & disconnected by default; must be enabled inside a user gesture to satisfy browser autoplay policy.
 */
export function createDesktopAudioPlayer({
  wsUrl,
  onStateChange = null,
  showToast = null,
} = {}) {
  let enabled = false;
  let available = false;
  let connected = false;
  let mutedByVoice = false;
  let voiceActive = false;
  let sampleRate = 24000;
  let channels = 2;
  let ws = null;
  let reconnectTimer = null;
  let audioCtx = null;
  let gainNode = null;
  const activeSources = new Set();
  const scheduler = createAudioJitterScheduler();

  function emitState() {
    onStateChange?.({
      enabled,
      available,
      connected,
      mutedByVoice,
      voiceActive,
      sampleRate,
      channels,
    });
  }

  function stopPlaybackNodes() {
    for (const src of activeSources) {
      try { src.stop(); } catch {}
    }
    activeSources.clear();
    scheduler.reset();
  }

  function closeSocket() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (ws) {
      const old = ws;
      ws = null;
      try { old.onclose = null; old.onerror = null; old.close(); } catch {}
    }
    connected = false;
  }

  function ensureAudioContextUnlocked() {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return false;
    if (!audioCtx || audioCtx.state === "closed") {
      audioCtx = new AudioCtor();
      gainNode = audioCtx.createGain();
      gainNode.gain.value = 1;
      gainNode.connect(audioCtx.destination);
    }
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
    return true;
  }

  function playPcmPayload(pcmBytes) {
    if (!enabled || !audioCtx || !gainNode || audioCtx.state === "closed") return;
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
    const channelData = deinterleavePcm16(pcmBytes, channels);
    const frameCount = channelData[0]?.length || 0;
    if (frameCount === 0) return;

    const audioBuf = audioCtx.createBuffer(channels, frameCount, sampleRate);
    for (let c = 0; c < channels; c += 1) {
      audioBuf.copyToChannel(channelData[c], c);
    }
    const decision = scheduler.schedule(audioCtx.currentTime, audioBuf.duration);
    if (decision.dropped || decision.startAt === null) return;

    const src = audioCtx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(gainNode);
    activeSources.add(src);
    src.onended = () => activeSources.delete(src);
    try {
      src.start(decision.startAt);
    } catch {
      activeSources.delete(src);
    }
  }

  function connectSocket() {
    closeSocket();
    if (!enabled) return;
    const sock = new WebSocket(wsUrl("./audio"));
    sock.binaryType = "arraybuffer";
    ws = sock;

    sock.onopen = () => {
      if (ws !== sock) return;
      connected = true;
      scheduler.reset();
      emitState();
    };

    sock.onmessage = (evt) => {
      if (ws !== sock || !enabled) return;
      if (typeof evt.data === "string") {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === "hello") {
            if (Number(msg.sampleRate) >= 8000) sampleRate = Math.round(Number(msg.sampleRate));
            if (Number(msg.channels) === 1 || Number(msg.channels) === 2) channels = Number(msg.channels);
            scheduler.reset();
            emitState();
          }
        } catch {}
        return;
      }
      const pkt = decodeAudioPacket(evt.data);
      if (!pkt || pkt.frameType !== AUDIO_FRAME_PCM16) return;
      playPcmPayload(pkt.pcmBytes);
    };

    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      connected = false;
      stopPlaybackNodes();
      emitState();
      if (enabled && available) {
        reconnectTimer = setTimeout(() => {
          if (enabled && available) connectSocket();
        }, 1800);
      }
    };

    sock.onerror = () => {
      try { sock.close(); } catch {}
    };
  }

  function enable() {
    if (!available) {
      showToast?.(t("toast.audioUnavailable"), 2400);
      return false;
    }
    if (voiceActive) {
      showToast?.(t("toast.audioMutedByVoice"), 2600);
      mutedByVoice = true;
      emitState();
      return false;
    }
    if (!ensureAudioContextUnlocked()) {
      showToast?.(t("toast.audioUnsupported"), 2200);
      return false;
    }
    mutedByVoice = false;
    enabled = true;
    emitState();
    connectSocket();
    return true;
  }

  function disable({ silent = false } = {}) {
    const wasEnabled = enabled;
    enabled = false;
    closeSocket();
    stopPlaybackNodes();
    emitState();
    if (wasEnabled && !silent) {
      showToast?.(t("toast.audioMuted"), 1800);
    }
  }

  function toggle() {
    if (enabled) {
      disable();
      return false;
    }
    return enable();
  }

  function setAvailable(nextAvailable) {
    const next = Boolean(nextAvailable);
    if (next === available) return;
    available = next;
    if (!available && enabled) {
      disable({ silent: true });
    } else {
      emitState();
    }
  }

  function setVoiceCopilotActive(active) {
    voiceActive = Boolean(active);
    if (voiceActive && enabled) {
      mutedByVoice = true;
      disable({ silent: true });
      showToast?.(t("toast.audioAutoMutedByVoice"), 2800);
    } else if (!voiceActive) {
      mutedByVoice = false;
      emitState();
    } else {
      emitState();
    }
  }

  return {
    enable,
    disable,
    toggle,
    setAvailable,
    setVoiceCopilotActive,
    isEnabled: () => enabled,
    isAvailable: () => available,
    isConnected: () => connected,
    isMutedByVoice: () => mutedByVoice,
    shutdown: () => {
      enabled = false;
      mutedByVoice = false;
      closeSocket();
      stopPlaybackNodes();
      if (audioCtx && audioCtx.state !== "closed") {
        try { void audioCtx.close(); } catch {}
      }
      audioCtx = null;
      gainNode = null;
      emitState();
    },
  };
}
