// Client-side Web Audio API remote desktop audio player for CloudDive Live Viewer.
// Pure browser ES Module (zero build tools); pure PCM decoding & jitter scheduler helpers
// are exported for Node unit tests.

import { t } from "./viewer-i18n.mjs";

export const AUDIO_FRAME_PCM16 = 0x11;
export const AUDIO_HEADER_BYTES = 13;
export const AUDIO_PREF_STORAGE_KEY = "clouddive_viewer_audio_pref";

function resolveAudioStorage(explicit) {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  } catch {}
  return null;
}

export function normalizeAudioPref(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "on") return "on";
  if (s === "off") return "off";
  return null;
}

export function loadAudioPref(storage) {
  try {
    return normalizeAudioPref(resolveAudioStorage(storage)?.getItem?.(AUDIO_PREF_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveAudioPref(pref, storage) {
  const norm = normalizeAudioPref(pref);
  try {
    const st = resolveAudioStorage(storage);
    if (norm) st?.setItem?.(AUDIO_PREF_STORAGE_KEY, norm);
    else st?.removeItem?.(AUDIO_PREF_STORAGE_KEY);
  } catch {}
  return norm;
}

export function shouldShowAudioPrompt({
  available = false,
  playing = false,
  enabled = false,
  voiceActive = false,
  mutedByVoice = false,
  promptDismissed = false,
  lifecycleRunning = true,
} = {}) {
  return Boolean(
    lifecycleRunning &&
    available &&
    playing &&
    !enabled &&
    !voiceActive &&
    !mutedByVoice &&
    !promptDismissed,
  );
}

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
  storage = undefined,
  audioContextFactory = null,
  webSocketFactory = null,
} = {}) {
  let enabled = false;
  let available = false;
  let playing = false;
  let connected = false;
  let mutedByVoice = false;
  let voiceActive = false;
  let preferred = loadAudioPref(storage);
  let autoUnlockArmed = preferred === "on";
  let promptDismissed = false;
  let sampleRate = 24000;
  let channels = 2;
  let ws = null;
  let reconnectTimer = null;
  let audioCtx = null;
  let gainNode = null;
  const activeSources = new Set();
  const scheduler = createAudioJitterScheduler();

  function computePromptVisible({ lifecycleRunning = true } = {}) {
    return shouldShowAudioPrompt({
      available,
      playing,
      enabled,
      voiceActive,
      mutedByVoice,
      promptDismissed,
      lifecycleRunning,
    });
  }

  function emitState() {
    onStateChange?.({
      enabled,
      available,
      playing,
      connected,
      mutedByVoice,
      voiceActive,
      pref: preferred,
      promptDismissed,
      shouldShowPrompt: computePromptVisible(),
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
    try {
      if (typeof audioContextFactory === "function") {
        if (!audioCtx || audioCtx.state === "closed") {
          audioCtx = audioContextFactory();
          if (!audioCtx) return false;
          gainNode = audioCtx.createGain();
          gainNode.gain.value = 1;
          gainNode.connect(audioCtx.destination);
        }
        if (audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
          void Promise.resolve(audioCtx.resume()).catch(() => {});
        }
        return true;
      }
      const AudioCtor = typeof window !== "undefined" ? (window.AudioContext || window.webkitAudioContext) : null;
      if (!AudioCtor) return false;
      if (!audioCtx || audioCtx.state === "closed") {
        audioCtx = new AudioCtor();
        gainNode = audioCtx.createGain();
        gainNode.gain.value = 1;
        gainNode.connect(audioCtx.destination);
      }
      if (audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
        void Promise.resolve(audioCtx.resume()).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function playPcmPayload(pcmBytes) {
    if (!enabled || !audioCtx || !gainNode || audioCtx.state === "closed") return;
    if (audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
      void Promise.resolve(audioCtx.resume()).catch(() => {});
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
    let sock = null;
    try {
      const targetUrl = wsUrl("./audio");
      sock = typeof webSocketFactory === "function" ? webSocketFactory(targetUrl) : new WebSocket(targetUrl);
    } catch {
      enabled = false;
      emitState();
      return;
    }
    if (!sock) {
      enabled = false;
      emitState();
      return;
    }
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

  function enable({ persist = true, silent = false } = {}) {
    if (!available) {
      if (!silent) showToast?.(t("toast.audioUnavailable"), 2400);
      return false;
    }
    if (voiceActive) {
      if (!silent) showToast?.(t("toast.audioMutedByVoice"), 2600);
      mutedByVoice = true;
      emitState();
      return false;
    }
    if (!ensureAudioContextUnlocked()) {
      if (!silent) showToast?.(t("toast.audioUnsupported"), 2200);
      return false;
    }
    if (persist) {
      preferred = saveAudioPref("on", storage);
    }
    autoUnlockArmed = false;
    mutedByVoice = false;
    enabled = true;
    emitState();
    connectSocket();
    return true;
  }

  function disable({ silent = false, persist = true } = {}) {
    const wasEnabled = enabled;
    enabled = false;
    if (persist) {
      preferred = saveAudioPref("off", storage);
      autoUnlockArmed = false;
    }
    closeSocket();
    stopPlaybackNodes();
    emitState();
    if (wasEnabled && !silent) {
      showToast?.(t("toast.audioMuted"), 1800);
    }
  }

  function toggle() {
    if (enabled) {
      disable({ persist: true });
      return false;
    }
    return enable({ persist: true });
  }

  function setAvailable(nextAvailable) {
    const next = Boolean(nextAvailable);
    if (next === available) return;
    available = next;
    if (!available) {
      playing = false;
      if (enabled) {
        disable({ silent: true, persist: false });
        return;
      }
    }
    emitState();
  }

  function setPlaying(nextPlaying) {
    const next = Boolean(nextPlaying) && available;
    if (next === playing) return;
    playing = next;
    emitState();
  }

  function dismissPrompt() {
    if (promptDismissed) return;
    promptDismissed = true;
    emitState();
  }

  function handleUserGesture() {
    if (enabled && audioCtx && audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
      try { void Promise.resolve(audioCtx.resume()).catch(() => {}); } catch {}
      return true;
    }
    if (!autoUnlockArmed || preferred !== "on" || enabled || voiceActive || mutedByVoice || !available) {
      return false;
    }
    autoUnlockArmed = false;
    return enable({ persist: false, silent: true });
  }

  function setVoiceCopilotActive(active) {
    voiceActive = Boolean(active);
    if (voiceActive && enabled) {
      mutedByVoice = true;
      disable({ silent: true, persist: false });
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
    setPlaying,
    dismissPrompt,
    handleUserGesture,
    setVoiceCopilotActive,
    isEnabled: () => enabled,
    isAvailable: () => available,
    isPlaying: () => playing,
    isConnected: () => connected,
    isMutedByVoice: () => mutedByVoice,
    isVoiceActive: () => voiceActive,
    getPref: () => preferred,
    isPromptDismissed: () => promptDismissed,
    shouldShowPrompt: computePromptVisible,
    shutdown: () => {
      enabled = false;
      playing = false;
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
