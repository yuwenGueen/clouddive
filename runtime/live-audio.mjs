import { getViewerLang, localizeProviderLabel, localizeServerMessage, onViewerLangChange, t, toLocaleForLang } from "./viewer-i18n.mjs";

// Shared by the embedded viewer and localhost copilot. On Mac, prefer the
// built-in mic and skip iPhone Continuity mics; when an origin is still in
// "prompt" state with hidden device labels, trigger the normal permission
// dialog, then immediately enumerate and pin a non-iPhone Mac mic.
const phone = /iphone|continuity|连续互通|連續互通/i;
const builtIn = /macbook|imac|built[ -]?in (?:microphone|mic)|internal mic|内建麦克风|内置麦克风|內建麥克風/i;
const preference = "clouddive.mic.v1";

export const VOICE_RECONNECT_DELAYS_MS = Object.freeze([1000, 2000, 4000, 6000, 8000]);

export const NON_RECOVERABLE_VOICE_ERROR_RE =
  /\b(?:401|402|403|unauthorized|unauthenticated|forbidden|invalid[_ -]?api[_ -]?key|api[_ -]?key|invalid[_ -]?token|authentication|auth[_ -]?fail|quota|insufficient[_ -]?(?:quota|balance|credit|funds)|billing|payment[_ -]?required|arrears|overdue|account[_ -]?(?:suspended|disabled|frozen)|access[_ -]?denied|permission[_ -]?denied|model[_ -]?not[_ -]?found|NO_PROVIDER|PROVIDER_NOT_CONFIGURED)\b|鉴权|认证失败|密钥无效|欠费|余额不足|配额|额度耗尽|无权限/i;

export function isNonRecoverableVoiceReason(reason) {
  return NON_RECOVERABLE_VOICE_ERROR_RE.test(String(reason || ""));
}

export function createVoiceReconnectController({
  delaysMs = VOICE_RECONNECT_DELAYS_MS,
  setTimer = (...args) => globalThis.setTimeout(...args),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  const schedule = Array.isArray(delaysMs) && delaysMs.length > 0 ? [...delaysMs] : [...VOICE_RECONNECT_DELAYS_MS];
  const maxAttempts = schedule.length;
  let attempts = 0;
  let userStopped = false;
  let sessionExpired = false;
  let timer = null;

  function cancelTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  return {
    get maxAttempts() { return maxAttempts; },
    get attempts() { return attempts; },
    get userStopped() { return userStopped; },
    get sessionExpired() { return sessionExpired; },
    get pending() { return timer !== null; },

    beginSession() {
      cancelTimer();
      userStopped = false;
      sessionExpired = false;
      attempts = 0;
    },

    markReady() {
      cancelTimer();
      attempts = 0;
      sessionExpired = false;
    },

    markUserStopped() {
      cancelTimer();
      userStopped = true;
      attempts = 0;
    },

    markSessionExpired() {
      cancelTimer();
      sessionExpired = true;
    },

    cancelTimer,

    scheduleReconnect({ lifecyclePhase = "running", reason = "", onReconnect } = {}) {
      cancelTimer();
      if (userStopped) {
        return { scheduled: false, reason: "user_stopped", attempt: attempts, maxAttempts };
      }
      if (sessionExpired) {
        return { scheduled: false, reason: "session_expired", attempt: attempts, maxAttempts };
      }
      if (lifecyclePhase !== "running") {
        return { scheduled: false, reason: "not_running", attempt: attempts, maxAttempts };
      }
      if (isNonRecoverableVoiceReason(reason)) {
        return { scheduled: false, reason: "non_recoverable", attempt: attempts, maxAttempts };
      }
      if (attempts >= maxAttempts) {
        return { scheduled: false, reason: "exhausted", attempt: attempts, maxAttempts };
      }
      const delayMs = schedule[attempts];
      attempts += 1;
      const attempt = attempts;
      timer = setTimer(() => {
        timer = null;
        if (userStopped || sessionExpired) return;
        onReconnect?.(attempt, maxAttempts);
      }, delayMs);
      return { scheduled: true, attempt, maxAttempts, delayMs };
    },
  };
}

export function microphoneOptions(devices, mac, saved = "") {
  const inputs = devices.filter(d => d.kind === "audioinput" && d.deviceId && d.label &&
    !["default", "communications"].includes(d.deviceId) && !(mac && phone.test(d.label)));
  const selected = inputs.find(d => d.deviceId === saved) ||
    (mac ? inputs.find(d => builtIn.test(d.label)) : null);
  return { inputs, id: selected?.deviceId || "" };
}

// Retain fractional samples between blocks (notably on 44.1 kHz devices).
export class Resampler {
  constructor(inputRate, outputRate) {
    this.step = inputRate / outputRate;
    this.phase = 0;
    this.sum = 0;
    this.samples = 0;
  }
  convert(input) {
    const out = new Int16Array(Math.ceil(input.length / this.step) + 1);
    let n = 0;
    for (const value of input) {
      this.sum += value;
      this.samples++;
      this.phase++;
      if (this.phase >= this.step) {
        const sample = Math.min(1, Math.max(-1, this.sum / this.samples));
        do {
          out[n++] = sample * (sample < 0 ? 32768 : 32767);
          this.phase -= this.step;
        } while (this.phase >= this.step);
        this.sum = this.samples = 0;
      }
    }
    return out.subarray(0, n);
  }
}

function workletSource() {
  return Resampler.toString() + `
class MicProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.reset(options.processorOptions.rate);
    this.port.onmessage = e => this.reset(e.data);
  }
  reset(rate) {
    this.resampler = new Resampler(sampleRate, rate);
    this.block = new Int16Array(Math.round(rate * 0.032));
    this.used = 0;
  }
  process(inputs) {
    if (inputs[0]?.[0]) for (const sample of this.resampler.convert(inputs[0][0])) {
      this.block[this.used++] = sample;
      if (this.used === this.block.length) {
        this.port.postMessage(this.block);
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor("clouddive-mic", MicProcessor);`;
}

export class Playback {
  constructor() {
    this.sources = new Set();
    this.next = 0;
    this.target = 0.12;
    this.underruns = 0;
    this.carry = null;
  }
  stop() {
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.next = 0;
    this.carry = null;
  }
  play(ctx, data, rate) {
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length + Number(this.carry !== null));
    let offset = 0;
    if (this.carry !== null) bytes[offset++] = this.carry;
    for (let i = 0; i < bin.length; i++) bytes[offset++] = bin.charCodeAt(i);
    this.carry = bytes.length % 2 ? bytes.at(-1) : null;
    const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    if (!pcm.length) return;
    const audio = ctx.createBuffer(1, pcm.length, rate);
    const channel = audio.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const source = ctx.createBufferSource();
    source.buffer = audio;
    source.connect(ctx.destination);
    const now = ctx.currentTime;
    // Grow on underrun, decay slowly during stable playback. Never leave a
    // fresh gap merely because the next block arrived close to its deadline.
    if (this.next && now > this.next && now - this.next < 0.5) {
      this.target = Math.min(0.26, this.target + 0.04);
      this.underruns++;
    } else {
      this.target = Math.max(0.09, this.target - audio.duration * 0.001);
    }
    const start = this.next > now ? this.next : now + this.target;
    this.next = start + audio.duration;
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
    source.start(start);
  }
}

export function createVoiceAudio({ select, refresh, hint, send, onInput }) {
  const mac = /Mac/i.test([navigator.userAgentData?.platform, navigator.platform, navigator.userAgent].join(" ")) &&
    !/iPhone|iPad|iPod/i.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1 && navigator.platform === "MacIntel");
  const media = navigator.mediaDevices;
  const playback = new Playback();
  const settings = document.getElementById("micSettings");
  const chrome = /Chrome\//.test(navigator.userAgent) && !/Edg\//.test(navigator.userAgent);
  let permission, permissionReady, waiting = false, inputState = "";
  function report(state) {
    if (inputState === state) return;
    inputState = state;
    onInput(state);
  }
  function needPermission() {
    waiting = true;
    report("off");
    const denied = permission?.state === "denied";
    hint.textContent = (denied ? t("voice.micDenied") : t("voice.micNeedGrant")) +
      (chrome ? t("voice.micChromeHint") : t("voice.micOtherHint"));
    settings.hidden = !chrome;
  }
  settings.onclick = async () => {
    const url = "chrome://settings/content/siteDetails?site=" + encodeURIComponent(location.origin);
    try {
      await navigator.clipboard.writeText(url);
      settings.textContent = t("voice.micCopied");
    } catch {
      hint.textContent = t("voice.micPasteUrl", { url });
    }
  };
  function retryIfAllowed() {
    if (enabled && waiting && (!permission || permission.state === "granted") && !document.hidden) void start();
  }
  function permissionChanged() {
    if (!enabled) return;
    if (permission.state === "granted") retryIfAllowed();
    else if (permission.state === "denied") {
      release();
      needPermission();
    }
  }
  // Keep a single listener per controller, even across reconnects.
  if (navigator.permissions?.query) {
    permissionReady = navigator.permissions.query({ name: "microphone" }).then(result => {
      permission = result;
      permission.addEventListener("change", permissionChanged);
      retryIfAllowed();
    }).catch(() => {});
  }
  document.addEventListener("visibilitychange", retryIfAllowed);
  window.addEventListener("focus", retryIfAllowed);
  let ctx, stream, source, node, gain, worklet, fallback;
  let generation = 0, enabled = false, rate = 16000, saved = "";
  try { saved = localStorage.getItem(preference) || ""; } catch {}

  function unlock() {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    if (!ctx || ctx.state === "closed") ctx = new Audio();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  }
  function release() {
    generation++;
    if (node?.port) node.port.onmessage = null;
    if (node && !node.port) node.onaudioprocess = null;
    for (const part of [source, node, gain]) part?.disconnect();
    stream?.getTracks().forEach(t => t.stop());
    stream = source = gain = node = null;
  }
  function transmit(pcm) {
    if (!enabled || !stream || !pcm.length) return;
    const track = stream.getAudioTracks()[0];
    if (!track || track.muted || track.readyState !== "live" || !track.enabled) return;
    report("listening");
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    send(btoa(String.fromCharCode(...bytes)));
  }
  async function start() {
    enabled = true;
    waiting = false;
    settings.hidden = true;
    settings.textContent = t("voice.micCopySettings");
    report("detecting");
    release();
    const epoch = generation;
    hint.textContent = "";
    const audioConstraints = (deviceId = "") => ({
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    });
    const populateDevices = (devices) => {
      const res = microphoneOptions(devices, mac, saved);
      select.replaceChildren(new Option(mac ? t("voice.micSelect") : t("voice.micSystemDefault"), ""));
      for (const item of res.inputs) select.add(new Option(item.label, item.deviceId));
      select.value = res.id;
      return res;
    };
    try {
      if (!ctx || !media?.getUserMedia) throw new Error(t("voice.micUnsupported"));
      if (!permission && permissionReady) await permissionReady;
      if (epoch !== generation) return;
      if (permission?.state === "denied") return needPermission();

      let list = await media.enumerateDevices();
      if (epoch !== generation) return;
      let { inputs, id } = populateDevices(list);
      let input = null;

      if (mac && !id) {
        if (inputs.length) {
          report("off");
          hint.textContent = t("voice.micChooseLocal");
          return;
        }
        if (permission?.state === "granted") {
          report("off");
          hint.textContent = t("voice.micMacNotFound");
          return;
        }
        report("requesting");
        input = await media.getUserMedia({ video: false, audio: audioConstraints() });
        if (epoch !== generation) { input.getTracks().forEach(t => t.stop()); return; }
        list = await media.enumerateDevices();
        if (epoch !== generation) { input.getTracks().forEach(t => t.stop()); return; }
        ({ inputs, id } = populateDevices(list));

        const initialTrack = input.getAudioTracks()[0];
        const initialId = initialTrack?.getSettings?.().deviceId || "";
        const initialIsPhone = phone.test(initialTrack?.label || "");
        if (id) {
          if (initialIsPhone || !initialId || initialId !== id) {
            input.getTracks().forEach(t => t.stop());
            input = null;
          }
        } else if (initialIsPhone) {
          input.getTracks().forEach(t => t.stop());
          report("off");
          hint.textContent = inputs.length ? t("voice.micAvoidIphone") : t("voice.micMacNotFound");
          return;
        } else if (inputs.length) {
          if (initialId && inputs.some(item => item.deviceId === initialId)) {
            id = initialId;
            select.value = id;
          } else {
            input.getTracks().forEach(t => t.stop());
            report("off");
            hint.textContent = t("voice.micChooseLocal");
            return;
          }
        } else {
          input.getTracks().forEach(t => t.stop());
          report("off");
          hint.textContent = t("voice.micMacNotFound");
          return;
        }
      }

      report("opening");
      if (!input) {
        input = await media.getUserMedia({ video: false, audio: audioConstraints(id) });
        if (epoch !== generation) { input.getTracks().forEach(t => t.stop()); return; }
        if (!mac && !inputs.length) {
          try {
            const refreshed = await media.enumerateDevices();
            if (epoch !== generation) { input.getTracks().forEach(t => t.stop()); return; }
            populateDevices(refreshed);
          } catch {}
        }
      }
      stream = input;
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error(t("voice.micNoTrack"));
      const actual = track.getSettings?.().deviceId;
      if (mac && (phone.test(track.label) || (actual && id && actual !== id))) throw new Error(t("voice.micMismatch"));
      track.onmute = () => { if (epoch === generation) report("paused"); };
      track.onended = () => {
        if (epoch !== generation) return;
        release();
        report("off");
        hint.textContent = t("voice.micDisconnected");
      };
      if (ctx.audioWorklet && typeof AudioWorkletNode === "function") {
        try {
          if (!worklet) {
            const url = URL.createObjectURL(new Blob([workletSource()], { type: "application/javascript" }));
            worklet = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
          }
          await worklet;
          if (epoch !== generation) return;
          node = new AudioWorkletNode(ctx, "clouddive-mic", { processorOptions: { rate } });
          node.port.onmessage = e => { if (epoch === generation) transmit(e.data); };
        } catch { /* Safari and restricted webviews support ScriptProcessor. */ }
      }
      if (epoch !== generation) return;
      if (!node) {
        fallback = new Resampler(ctx.sampleRate, rate);
        node = ctx.createScriptProcessor(1024, 1, 1);
        node.onaudioprocess = e => { if (epoch === generation) transmit(fallback.convert(e.inputBuffer.getChannelData(0))); };
      }
      source = ctx.createMediaStreamSource(stream);
      gain = ctx.createGain();
      gain.gain.value = 0;
      source.connect(node);
      node.connect(gain);
      gain.connect(ctx.destination);
    } catch (error) {
      if (epoch !== generation) return;
      release();
      if (error.name === "NotAllowedError" && permission?.state !== "granted") return needPermission();
      report("off");
      hint.textContent = error.name === "NotReadableError" ? t("voice.micBusy") : t("voice.micCheckPerms");
    }
  }
  select.onchange = () => {
    saved = select.value;
    try { localStorage.setItem(preference, saved); } catch {}
    if (enabled) void start();
  };
  refresh.onclick = () => { if (enabled) { unlock(); void start(); } };
  return {
    unlock, start,
    setRate(value) {
      if (!value || value === rate) return;
      rate = value;
      node?.port?.postMessage(value);
      if (fallback) fallback = new Resampler(ctx.sampleRate, rate);
    },
    mute() {
      enabled = waiting = false;
      release();
      settings.hidden = true;
      hint.textContent = "";
      report("off");
    },
    play(data, hz) { unlock(); if (ctx) playback.play(ctx, data, hz); },
    interrupt() { playback.stop(); },
    endTurn() { playback.carry = null; },
  };
}

// Dormant sessions keep speech detection local. No silence, video or audio
// leaves the page until explicit resume, text, or two voiced input blocks.
export function createVoiceSession({ socket, status, indicator, local = false }) {
  const resume = document.getElementById("voiceResume");
  const task = document.getElementById("voiceTask");
  let state = "off", muted = false, rawProviderId = "", rawProviderLabel = "", visionSuspended = false, voiced = 0, capturing = false;
  const pending = [];
  let inputState = "off";
  let lastDebugMsg = null;
  let debugClearedFlag = false;
  function formatInputState(key) {
    switch (key) {
      case "listening": return t("voice.micListening");
      case "detecting": return t("voice.micDetecting");
      case "requesting": return t("voice.micRequesting");
      case "opening": return t("voice.micOpening");
      case "paused": return t("voice.micPaused");
      default: return t("voice.micOff");
    }
  }
  function formatProviderLabel() {
    const base = localizeProviderLabel(rawProviderId, rawProviderLabel || rawProviderId, getViewerLang());
    return base + (visionSuspended ? ` · ${t("voice.audioOnly")}` : "");
  }
  function send(msg) {
    const ws = socket();
    const openState = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    if (!ws || ws.readyState !== openState) return;
    ws.send(JSON.stringify(msg));
  }
  const toggle = document.getElementById("debugToggle");
  const download = document.getElementById("debugExport");
  const clear = document.getElementById("debugClear");
  const note = document.getElementById("voiceDebugNote");
  function renderDebugNote() {
    if (debugClearedFlag) {
      note.textContent = toggle.checked ? t("voice.debugClearedStillOn") : t("voice.debugCleared");
      return;
    }
    note.textContent = lastDebugMsg?.enabled
      ? t("voice.debugRecording", { time: new Date(lastDebugMsg.until).toLocaleTimeString(toLocaleForLang()) })
      : "";
  }
  function debugStatus(msg) {
    lastDebugMsg = msg;
    debugClearedFlag = false;
    toggle.disabled = download.disabled = clear.disabled = !msg;
    toggle.checked = Boolean(msg?.enabled);
    renderDebugNote();
  }
  toggle.onchange = () => {
    toggle.disabled = true;
    send({ type: "debug", action: toggle.checked ? "on" : "off" });
  };
  download.onclick = () => send({ type: "debug", action: "export" });
  clear.onclick = () => send({ type: "debug", action: "clear" });
  const audio = createVoiceAudio({
    select: document.getElementById("micDevice"),
    refresh: document.getElementById("micRefresh"),
    hint: document.getElementById("micHint"),
    onInput(next) {
      inputState = next;
      if (state === "ready") listening();
      if (state === "sleeping") sleeping();
    },
    send(data) {
      if (muted) return;
      if (state === "ready") return send({ type: "audio", data });
      if (state !== "sleeping" && state !== "waking") return;
      pending.push(data);
      if (pending.length > (state === "sleeping" ? 10 : 110)) pending.shift();
      if (state === "sleeping") {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const pcm = new Int16Array(bytes.buffer);
        const energy = pcm.reduce((s, v) => s + v * v, 0) / pcm.length;
        voiced = energy > 600 ** 2 ? voiced + 1 : 0;
        if (voiced >= 2) wake();
      }
    },
  });
  function display(message, live = false) {
    indicator.className = (local ? "dot " : "") + (live ? "live" : "warn");
    status.textContent = message;
  }
  function listening() {
    const text = (muted ? t("voice.micMuted") : formatInputState(inputState)) + " · " + formatProviderLabel();
    if (status.textContent !== text) display(text, !muted && inputState === "listening");
  }
  function sleeping() {
    display(!muted && inputState === "listening" ? t("voice.sleepingMic") : t("voice.sleepingText"));
  }
  function wake() {
    if (state !== "sleeping") return;
    state = "waking";
    resume.hidden = true;
    display(t("voice.resuming"));
    send({ type: "resume" });
  }
  resume.onclick = () => { audio.unlock(); wake(); };
  onViewerLangChange(() => {
    if (state === "ready") listening();
    else if (state === "sleeping") sleeping();
    renderDebugNote();
  });
  function stop({ preserveMute = false } = {}) {
    state = "off";
    pending.length = voiced = 0;
    resume.hidden = true;
    audio.interrupt();
    audio.mute();
    capturing = false;
    if (!preserveMute) muted = false;
    task.textContent = "";
    debugStatus(null);
  }
  function suspend(message = "") {
    state = "reconnecting";
    pending.length = voiced = 0;
    resume.hidden = true;
    audio.interrupt();
    audio.mute();
    capturing = false;
    debugStatus(null);
    if (message) display(message, false);
  }
  return {
    unlock: audio.unlock, interrupt: audio.interrupt, setRate: audio.setRate, stop, suspend,
    isMuted: () => muted,
    canSendFrame: () => state === "ready" && (socket()?.bufferedAmount ?? 0) < 32768,
    text(text) { wake(); send({ type: "text", text }); },
    mute(value) {
      muted = value;
      if (value) {
        pending.length = voiced = 0;
        audio.mute();
        capturing = false;
        if (state === "ready") send({ type: "audio_end" });
      } else if (state === "ready" || state === "sleeping") {
        audio.unlock();
        capturing = true;
        void audio.start();
        wake();
      }
      if (state === "ready") listening();
      else if (state === "sleeping") display(t("voice.sleepingText"));
    },
    handle(msg) {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ping") {
        send(msg.ts !== undefined ? { type: "pong", ts: msg.ts } : { type: "pong" });
        return;
      }
      if (msg.type === "pong" || msg.type === "go_away") {
        return;
      }
      if (msg.type === "debug_status") {
        debugStatus(msg);
      } else if (msg.type === "debug_export") {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([JSON.stringify(msg.rows, null, 2)], { type: "application/json" }));
        link.download = "clouddive-voice-" + msg.session + ".json";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      } else if (msg.type === "debug_cleared") {
        debugClearedFlag = true;
        renderDebugNote();
      } else if (msg.type === "session_meta") {
        audio.setRate(msg.inputSampleRate);
        if (state !== "waking") state = "connecting";
        resume.hidden = true;
      } else if (msg.type === "ready") {
        audio.setRate(msg.inputSampleRate);
        state = "ready";
        rawProviderId = msg.provider || "";
        rawProviderLabel = msg.label || msg.provider || "";
        visionSuspended = Boolean(msg.visionSuspended);
        listening();
        for (const data of pending.splice(0)) send({ type: "audio", data });
        if (!capturing && !muted) {
          capturing = true;
          void audio.start();
        }
      } else if (msg.type === "sleeping") {
        state = "sleeping";
        voiced = pending.length = 0;
        audio.interrupt();
        resume.hidden = false;
        sleeping();
      } else if (msg.type === "reconnecting") {
        state = "waking";
        audio.interrupt();
        display(localizeServerMessage(msg.message));
      } else if (msg.type === "error") {
        display(t("voice.noticePrefix", { message: localizeServerMessage(msg.message) }));
      } else if (msg.type === "audio" || msg.type === "transcript") {
        if (state === "ready") listening();
        if (msg.type === "audio") audio.play(msg.data, msg.sampleRate || 24000);
      } else if (msg.type === "interrupted") audio.interrupt();
      else if (msg.type === "turn_state" && msg.turnComplete) audio.endTurn();
      else if (msg.type === "task_state") {
        task.textContent = localizeServerMessage(msg.message);
        task.style.color = msg.state === "failed" ? "#fbbf24" : "#7dd3fc";
      } else if (msg.type === "control_returned") {
        task.textContent = msg.message ? localizeServerMessage(msg.message) : t("voice.controlReturnedDefault");
        task.style.color = "#6ee7b7";
      } else if (msg.type === "closed") {
        stop();
        display(t("voice.disconnected"));
      }
    },
  };
}
