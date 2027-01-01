#!/usr/bin/env node
// Shared real-time Voice + Vision session engine for CloudDive.
// Mounted inside BOTH the container :18866 gateway (WSS /viewer/live)
// AND the optional local copilot server (live/copilot-server.mjs, WS /ws/live).

import { createLiveDebug, parseLiveDebugEnabled } from "./live-debug.mjs";
import { createLiveTasks } from "./live-tasks.mjs";
import { createHash } from "node:crypto";
import { encodeWsFrame, decodeWsFrames } from "./stream.mjs";
import {
  COPILOT_FUNCTION_DECLARATIONS,
  DEFAULT_LIVE_LANGUAGE,
  PROVIDER_ADAPTERS,
  buildActionNudgePrompt,
  buildDefaultSystemInstruction,
  isSecretEnvKey,
  connectUpstreamWebSocket,
  resolveLiveProviderConfig,
  sanitizeOutboundToolReceipt,
} from "./live-providers.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const RECOVERABLE_UPSTREAM_CLOSE_CODES = new Set([1000, 1001, 1005, 1006, 1011, 1012, 1013]);
export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 5;
export const DEFAULT_RECOVERY_BASE_DELAY_MS = 500;
export const DEFAULT_RECOVERY_MAX_DELAY_MS = 6000;
export const DEFAULT_RECOVERY_STABLE_WINDOW_MS = 10_000;
export const DEFAULT_HEARTBEAT_MISSED_LIMIT = 2;

const NON_RECOVERABLE_UPSTREAM_REASON_RE =
  /\b(?:401|402|403|unauthorized|unauthenticated|forbidden|invalid[_ -]?api[_ -]?key|api[_ -]?key|invalid[_ -]?token|authentication|auth[_ -]?fail|quota|insufficient[_ -]?(?:quota|balance|credit|funds)|billing|payment[_ -]?required|arrears|overdue|account[_ -]?(?:suspended|disabled|frozen)|access[_ -]?denied|permission[_ -]?denied|model[_ -]?not[_ -]?found)\b|鉴权|认证失败|密钥无效|欠费|余额不足|配额|额度耗尽|无权限/i;

export function isNonRecoverableUpstreamError(value) {
  return NON_RECOVERABLE_UPSTREAM_REASON_RE.test(String(value || ""));
}

export function computeRecoveryDelayMs(
  attempt,
  baseMs = DEFAULT_RECOVERY_BASE_DELAY_MS,
  maxMs = DEFAULT_RECOVERY_MAX_DELAY_MS,
) {
  const safeBase = Math.max(0, Number(baseMs) || 0);
  const safeMax = Math.max(safeBase, Number(maxMs) || safeBase);
  const exp = Math.max(0, Math.floor(Number(attempt) || 1) - 1);
  return Math.min(safeMax, safeBase * Math.pow(2, exp));
}

const QUESTION_OR_CONFIRM_RE =
  /(?:要不要|是否(?:需要|要|继续|确认)|需要我(?:帮你|现在)?|要我(?:帮你|现在)?|请确认|确认一下|先确认|告诉我|发我|发给我|请提供|请输入|请问|你想让我|你希望|should\s+i\b|would\s+you\s+like|do\s+you\s+want|please\s+confirm|let\s+me\s+know|could\s+you\s+tell\s+me|which\s+one)/i;

const QUESTION_ENDING_RE =
  /(?:吗|呢|行吗|好吗|可以吗|对吗|对不对|行不行|好不好|是不是|可不可以)$/;

const HANDOFF_WAIT_RE =
  /(?:控制权|return\s+to\s+agent|等你(?:操作|登录|扫码|完成|点|回来)|你先(?:操作|登录|扫码|输)|请你(?:操作|登录|扫码|手动)|请手动|人工接管|交还控制|waiting\s+for\s+you|return\s+control|take\s+over|once\s+you(?:'re|\s+are)?\s+(?:done|signed\s+in|logged\s+in))/i;

const CLAUSE_NEGATION_OR_DONE_RE =
  /(?:无法|没法|不能|做不到|不可用|不支持|办不到|没办法|已经(?:帮你)?(?:完成|搞定|打开|装好|安装|执行|查到|搜到)|刚(?:才)?(?:帮你|替你|为你)|已(?:经)?(?:帮你|完成|搞定|打开|装好|安装|执行|查到|搜到)|好了|完了|过了|cannot|can't|unable\s+to|won't|not\s+able\s+to|tool\s+is\s+unavailable|already\s+(?:done|opened|installed|completed|searched|checked|ran))/i;

const ACTION_PROMISE_ZH_RE =
  /(?:我这就|这就去|这就帮你|这就来|这就执行|这就打开|这就搜|这就查|这就装|这就试|马上帮你|马上就去|马上去|马上执行|马上打开|马上搜|马上查|马上装|现在就去|现在帮你|现在就帮你|现在执行|现在打开|现在搜|我来帮你|我来执行|我来打开|我来搜|我来查|我来装|先帮你|再试一次|再试一下|换个方式|换一种方式|换种方式|用[^\n，,。]{1,20}再试|去搜一下|去查一下|帮你搜|帮你查|帮你装|帮你安装|帮你打开|帮你执行|帮你点|帮你看下|帮你看一下|帮你操作|试一下安装|重新试一下|重新安装)/;

const ACTION_PROMISE_EN_RE =
  /\b(?:let\s+me\s+(?:search|check|open|run|install|try|click|look|execute|fetch|find)\b|(?:i'll|i\s+will|i'm\s+going\s+to|i\s+am\s+going\s+to)\s+(?:search|check|open|run|install|try|click|look|execute|retry|do\s+that|handle\s+that)\b|retrying\b|trying\s+(?:again|another\s+way|a\s+different\s+way)\b)/i;

export function looksLikeUnfulfilledActionPromise(text) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (raw.length < 4) return false;
  if (/[?？]\s*$/.test(raw)) return false;
  const trimmedEnding = raw.replace(/[。！!…~\s]+$/g, "");
  if (!trimmedEnding || QUESTION_ENDING_RE.test(trimmedEnding)) return false;
  if (QUESTION_OR_CONFIRM_RE.test(raw)) return false;
  if (HANDOFF_WAIT_RE.test(raw)) return false;

  const clauses = raw.split(/[。！!；;，,\n]+/).map(s => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    if (CLAUSE_NEGATION_OR_DONE_RE.test(clause)) continue;
    if (ACTION_PROMISE_ZH_RE.test(clause) || ACTION_PROMISE_EN_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

export function safeDiagnostic(value) {
  return String(value || "unknown")
    .replace(/[\r\n\t]/g, " ")
    .replace(/(?:https?|wss?):\/\/[^\s]+/gi, "[URL]")
    .replace(/\bBearer\s+\S+|\bsk-[\w-]+/gi, "[REDACTED]")
    .replace(/((?:token|authorization|api[_-]?key|secret|password|cookie)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, "$1[REDACTED]")
    .replace(/[\w+\/=-]{40,}/g, "[REDACTED]")
    .slice(0, 240);
}

export function validVisionFrame(data) {
  if (typeof data !== "string" || data.length > 256 * 1024 || data.length % 4 ||
      !data.startsWith("/9j/") || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return false;
  const bytes = Buffer.from(data, "base64");
  return bytes.length > 100 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9 &&
    bytes.includes(Buffer.from([0xff, 0xda])); // start of scan
}

export function createLiveEngine({
  env = process.env,
  liveConfigManager = null,
  getExtraEnv = null,
  overrides = {},
  executeTool,
  captureFrameBase64,
  getDesktopSize = null,
  onActivity,
  controlHub = null,
  wsConnector = connectUpstreamWebSocket,
  defaultVisionFps = 0.5,
  qwenAudioPrimerWindowMs = 4000,
  heartbeatIntervalMs = 25_000,
  heartbeatMissedLimit = DEFAULT_HEARTBEAT_MISSED_LIMIT,
  maxRecoveryAttempts = DEFAULT_MAX_RECOVERY_ATTEMPTS,
  recoveryBaseDelayMs = DEFAULT_RECOVERY_BASE_DELAY_MS,
  recoveryMaxDelayMs = DEFAULT_RECOVERY_MAX_DELAY_MS,
  recoveryStableWindowMs = DEFAULT_RECOVERY_STABLE_WINDOW_MS,
  logPrefix = "[clouddive-live]",
} = {}) {
  const effectiveMissedLimit = Math.max(
    1,
    Number.isFinite(Number(heartbeatMissedLimit)) ? Math.floor(Number(heartbeatMissedLimit)) : DEFAULT_HEARTBEAT_MISSED_LIMIT,
  );
  const effectiveMaxRecovery = Math.max(
    0,
    Number.isFinite(Number(maxRecoveryAttempts)) ? Math.floor(Number(maxRecoveryAttempts)) : DEFAULT_MAX_RECOVERY_ATTEMPTS,
  );
  const effectiveBaseDelayMs = Math.max(
    0,
    Number.isFinite(Number(recoveryBaseDelayMs)) ? Number(recoveryBaseDelayMs) : DEFAULT_RECOVERY_BASE_DELAY_MS,
  );
  const effectiveMaxDelayMs = Math.max(
    effectiveBaseDelayMs,
    Number.isFinite(Number(recoveryMaxDelayMs)) ? Number(recoveryMaxDelayMs) : DEFAULT_RECOVERY_MAX_DELAY_MS,
  );
  const effectiveStableWindowMs = Math.max(
    0,
    Number.isFinite(Number(recoveryStableWindowMs)) ? Number(recoveryStableWindowMs) : DEFAULT_RECOVERY_STABLE_WINDOW_MS,
  );
  const activeSessions = new Set();
  const baseEnvSecrets = Object.entries(env)
    .filter(([key, value]) => value && isSecretEnvKey(key) && /key|token|secret|password|credential|cookie/i.test(key))
    .map(([, value]) => value);
  const getLiveSecrets = (extraKey = "") => {
    const out = new Set(baseEnvSecrets);
    const extra = getExtraEnv?.();
    if (extra && typeof extra === "object") {
      for (const [key, val] of Object.entries(extra)) {
        if (
          typeof val === "string" &&
          val.trim() &&
          isSecretEnvKey(key) &&
          /key|token|secret|password|credential|cookie/i.test(key)
        ) {
          out.add(val.trim());
        }
      }
    }
    try {
      if (typeof liveConfigManager?.getSecretValues === "function") {
        for (const val of liveConfigManager.getSecretValues() || []) {
          if (typeof val === "string" && val.trim()) out.add(val.trim());
        }
      }
    } catch {}
    if (typeof extraKey === "string" && extraKey.trim()) out.add(extraKey.trim());
    return [...out];
  };
  const debug = createLiveDebug({
    defaultEnabled: parseLiveDebugEnabled(env?.CLOUDDIVE_LIVE_DEBUG, true),
    secrets: baseEnvSecrets,
  });

  const TRUSTED_LIVE_CONFIG_KEYS = [
    "DASHSCOPE_API_KEY",
    "ZHIPU_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "CLOUDDIVE_LIVE_API_KEY",
    "CLOUDDIVE_LIVE_WS_URL",
    "CLOUDDIVE_LIVE_PROVIDER",
    "CLOUDDIVE_LIVE_MODEL",
    "CLOUDDIVE_LIVE_VOICE",
    "CLOUDDIVE_LIVE_LANG",
    "DASHSCOPE_REALTIME_URL",
    "GLM_REALTIME_URL",
    "GEMINI_REALTIME_URL",
    "OPENAI_REALTIME_URL",
  ];
  const DYNAMIC_KEY_ONLY_ALLOWLIST = [
    "DASHSCOPE_API_KEY",
    "ZHIPU_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "CLOUDDIVE_LIVE_API_KEY",
  ];

  function getConfig() {
    if (typeof liveConfigManager?.isDisabled === "function" && liveConfigManager.isDisabled()) {
      return resolveLiveProviderConfig({}, overrides);
    }
    const extra = typeof liveConfigManager?.getExtraEnv === "function" ? liveConfigManager.getExtraEnv() : getExtraEnv?.();
    if (!extra || typeof extra !== "object") return resolveLiveProviderConfig(env, overrides);
    // Explicit live overrides > validated liveConfigManager / dynamic provider keys > startup env.
    const merged = { ...env };
    const allowlist = liveConfigManager ? TRUSTED_LIVE_CONFIG_KEYS : DYNAMIC_KEY_ONLY_ALLOWLIST;
    for (const key of allowlist) {
      const value = extra[key];
      if (typeof value === "string" && value.trim()) merged[key] = value.trim();
    }
    return resolveLiveProviderConfig(merged, overrides);
  }

  function getProvidersInfo() {
    return getConfig().publicInfo;
  }

  function handleUpgrade(req, socket, head) {
    const url = new URL(req.url ?? "/", "http://clouddive");
    const wsKey = req.headers["sec-websocket-key"];
    if (!wsKey) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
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

    let closed = false;
    let missedHeartbeats = 0;
    let awaitingHeartbeat = false;
    let heartbeatTimer = null;
    let upstream = null;
    let activeAdapter = null;
    let activeProviderId = null;
    let activeModel = "";
    let activeVoice = "";
    let activeLang = url.searchParams.get("lang") || getConfig().publicInfo.languageCode || DEFAULT_LIVE_LANGUAGE;
    let upstreamReady = false;
    let readySinceAt = 0;
    let recoveryResetTimer = null;
    let goAwayReceived = false;
    let lastUpstreamError = "";
    let lastUpstreamErrorAt = 0;
    let sleeping = false;
    let reconnectTimer = null;
    let recoveryAttempts = 0;
    let pendingText = [];
    const markClientAlive = () => {
      missedHeartbeats = 0;
      awaitingHeartbeat = false;
    };
    const clearRecoveryResetTimer = () => {
      if (recoveryResetTimer) {
        clearTimeout(recoveryResetTimer);
        recoveryResetTimer = null;
      }
    };
    let tasks;
    let finishFrame;
    let visionSuspended = false;
    let hasSentAudio = false;
    let lastAudioSentAt = 0;
    let pendingCalls = new Map();
    let turnToolCalls = 0;
    let turnModelText = "";
    let turnActionNudges = 0;
    let userTurnEnded = true;
    const resetTurnTracking = () => {
      turnToolCalls = 0;
      turnModelText = "";
      turnActionNudges = 0;
      userTurnEnded = false;
    };
    let visionTimer = null;
    let visionEnabled = true;
    let visionInflight = false;
    let clientProvidesFrames = false;
    let currentFps = Math.max(0.25, Math.min(2, Number(url.searchParams.get("fps") || defaultVisionFps || 0.5)));
    let visionFramesSent = 0;
    let lastVisionHash = "";
    let lastVisionSentAt = 0;
    let rxBuf = head?.length ? Buffer.from(head) : Buffer.alloc(0);

    const sendClient = (obj) => {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), "utf8")));
      } catch {
        cleanup();
      }
    };

    const stopVision = () => {
      if (visionTimer) {
        clearInterval(visionTimer);
        visionTimer = null;
      }
    };

    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const sendUpstreamJson = (msgObj) => {
      if (!msgObj || !upstream || upstream.readyState !== 1) return false;
      try {
        upstream.send(JSON.stringify(msgObj));
        return true;
      } catch {
        return false;
      }
    };

    const sendVisionBase64 = (b64, { force = false, source = "server" } = {}) => {
      if (closed || !b64 || !activeAdapter || !upstream || upstream.readyState !== 1 || !upstreamReady || !visionEnabled) {
        return false;
      }
      if (visionSuspended || (source !== "canvas-640p" && !validVisionFrame(b64))) return false;
      const hash = createHash("sha1").update(b64).digest("hex");
      const now = Date.now();
      const ageMs = now - lastVisionSentAt;
      if (!force && hash === lastVisionHash && ageMs < 15_000) {
        return false;
      }
      lastVisionHash = hash;
      lastVisionSentAt = now;
      const needsQwenPrimer =
        activeProviderId === "qwen" &&
        (!hasSentAudio || !lastAudioSentAt || now - lastAudioSentAt > qwenAudioPrimerWindowMs);
      const msgs = activeAdapter.buildVideoMessages(b64, {
        hasSentAudio: needsQwenPrimer ? false : hasSentAudio,
      });
      for (const m of msgs) {
        if (m?.type === "input_audio_buffer.append") {
          hasSentAudio = true;
          lastAudioSentAt = Date.now();
        }
        sendUpstreamJson(m);
      }
      visionFramesSent += 1;
      const kb = Math.max(1, Math.round((b64.length * 3) / 4 / 1024));
      sendClient({ type: "vision_frame", count: visionFramesSent, kb, source });
      return true;
    };

    const pushFreshVisionFrame = async ({ force = false } = {}) => {
      if (closed || !upstream || upstream.readyState !== 1 || !upstreamReady || !visionEnabled) return false;
      if (visionSuspended) return false;
      const owner = upstream;
      if (clientProvidesFrames) {
        return new Promise(resolve => {
          const timer = setTimeout(() => finishFrame?.(false), 500);
          finishFrame = sent => {
            clearTimeout(timer);
            finishFrame = null;
            resolve(sent);
          };
          sendClient({ type: "request_client_frame", force });
        });
      }
      if (typeof captureFrameBase64 !== "function") return false;
      try {
        const b64 = await captureFrameBase64();
        if (upstream !== owner || clientProvidesFrames) return false;
        return sendVisionBase64(b64, { force, source: "cloud-640p" });
      } catch {
        return false;
      }
    };

    const startVision = () => {
      stopVision();
      if (visionSuspended || !visionEnabled || currentFps <= 0 || !upstreamReady) return;
      if (clientProvidesFrames) {
        sendClient({ type: "request_client_frame", force: true });
        return;
      }
      void pushFreshVisionFrame({ force: true });
      const intervalMs = Math.max(1000, Math.round(1000 / currentFps));
      visionTimer = setInterval(async () => {
        if (closed || clientProvidesFrames || !upstream || upstream.readyState !== 1 || visionInflight || !visionEnabled) return;
        visionInflight = true;
        try {
          await pushFreshVisionFrame({ force: false });
        } finally {
          visionInflight = false;
        }
      }, intervalMs);
    };

    const closeUpstream = () => {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      clearRecoveryResetTimer();
      finishFrame?.(false);
      stopVision();
      upstreamReady = false;
      readySinceAt = 0;
      goAwayReceived = false;
      lastUpstreamError = "";
      lastUpstreamErrorAt = 0;
      hasSentAudio = false;
      lastAudioSentAt = 0;
      pendingCalls = new Map();
      turnToolCalls = 0;
      turnModelText = "";
      turnActionNudges = 0;
      userTurnEnded = true;
      lastVisionHash = "";
      lastVisionSentAt = 0;
      if (upstream) {
        const old = upstream;
        upstream = null;
        try {
          old.removeAllListeners();
          old.on("error", () => {});
          old.close(1000, "switching");
        } catch {}
      }
    };

    let voiceAwaitingReturn = false;

    const markVoiceAwaitingReturn = () => {
      if (closed) return;
      voiceAwaitingReturn = true;
      controlHub?.setInteractiveWaiting?.("voice", true);
    };

    const clearVoiceAwaitingReturn = () => {
      voiceAwaitingReturn = false;
      controlHub?.setInteractiveWaiting?.("voice", false);
    };

    const onTakeover = () => {
      if (closed || !tasks) return;
      if (!userTurnEnded || tasks.hasPending()) {
        tasks.markPreempted?.();
        const extWaiting = typeof controlHub?.waitingCount === "function" ? controlHub.waitingCount() > 0 : false;
        if (!extWaiting) markVoiceAwaitingReturn();
      }
    };
    controlHub?.on?.("takeover", onTakeover);

    const onReturned = (info = {}) => {
      if (closed || !voiceAwaitingReturn) return;
      if (info.autoReturned || info.autoTakeover) {
        clearVoiceAwaitingReturn();
        return;
      }
      clearVoiceAwaitingReturn();
      trace.record("control_returned", { revision: info.revision ?? 0, reason: info.reason || "" });
      sendClient({
        type: "control_returned",
        control: "agent",
        revision: info.revision ?? 0,
        message: "已感知交还控制权，语音副驾驶正在继续…",
      });
      void pushFreshVisionFrame({ force: true });
      submitText(
        "[系统通知] 用户已完成桌面手动操作并点击了 Return to Agent 交还控制权。请立刻检查最新画面或调用 browser snapshot 确认状态，然后直接继续执行刚才未完成的任务，不需要再询问用户是否完成。",
      );
    };
    controlHub?.on?.("returned", onReturned);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      controlHub?.off?.("takeover", onTakeover);
      controlHub?.off?.("returned", onReturned);
      clearVoiceAwaitingReturn();
      stopHeartbeat();
      activeSessions.delete(sessionHandle);
      trace.close();
      closeUpstream();
      try { socket.destroy(); } catch {}
    };

    const sessionHandle = { close: cleanup };
    activeSessions.add(sessionHandle);
    const trace = debug.attach(sendClient);

    const resume = () => {
      if (!sleeping || closed) return;
      connectProvider({ providerId: activeProviderId, model: activeModel, voice: activeVoice, lang: activeLang });
    };

    const submitText = text => {
      if (!upstreamReady) {
        if (pendingText.length < 5) pendingText.push(text);
        resume();
        return;
      }
      resetTurnTracking();
      trace.begin("text");
      trace.text("user", text);
      trace.record("submitted");
      tasks.begin(text);
      for (const m of activeAdapter.buildTextMessages(text)) sendUpstreamJson(m);
    };

    const connectProvider = ({ providerId, model, voice, lang }) => {
      sleeping = false;
      closeUpstream();
      const { publicInfo, credentials } = getConfig();
      const wanted = String(providerId || "").toLowerCase();
      const chosenId = wanted && wanted !== "auto" && PROVIDER_ADAPTERS[wanted]
        ? wanted
        : publicInfo.defaultProvider;

      if (!chosenId || !PROVIDER_ADAPTERS[chosenId]) {
        sendClient({
          type: "error",
          code: "NO_PROVIDER",
          message: "No realtime voice provider API key is configured. Set DASHSCOPE_API_KEY, ZHIPU_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, or CLOUDDIVE_LIVE_WS_URL.",
        });
        return;
      }

      const adapter = PROVIDER_ADAPTERS[chosenId];
      const cred = credentials[chosenId] || {};
      const isConfigured = chosenId === "custom" ? Boolean(cred.wsUrl) : Boolean(cred.apiKey);
      if (!isConfigured) {
        sendClient({
          type: "error",
          code: "PROVIDER_NOT_CONFIGURED",
          message: `Provider '${chosenId}' is not configured (missing API key or endpoint URL).`,
        });
        return;
      }

      activeAdapter = adapter;
      activeProviderId = chosenId;
      trace.provider(chosenId);
      activeModel = model || cred.model || adapter.defaultModel;
      activeVoice = voice || cred.voice || adapter.defaultVoice;
      if (lang) activeLang = lang;

      sendClient({
        type: "session_meta",
        provider: chosenId,
        label: adapter.label,
        model: activeModel,
        voice: activeVoice,
        languageCode: activeLang,
        inputSampleRate: adapter.inputSampleRate,
        outputSampleRate: adapter.outputSampleRate,
        providers: publicInfo.providers,
      });

      let connSpec;
      try {
        connSpec = adapter.buildConnection({
          apiKey: cred.apiKey,
          model: activeModel,
          wsUrl: cred.wsUrl,
        });
      } catch (err) {
        sendClient({ type: "error", message: err instanceof Error ? err.message : String(err) });
        return;
      }

      const peer = wsConnector(connSpec.url, { headers: connSpec.headers, env });
      upstream = peer;
      const diagnostic = value => {
        let text = String(value || "unknown");
        if (cred.apiKey) text = text.replaceAll(cred.apiKey, "[REDACTED]");
        return safeDiagnostic(text);
      };
      let responseActive = false;
      let continuation = null;
      const current = () => upstream === peer && !closed;
      tasks = createLiveTasks({
        getSecrets: () => getLiveSecrets(cred.apiKey),
        executeTool: async (name, args, opts) => {
          const out = await executeTool(name, args, opts);
          if (name === "control" && args?.action === "user" && out?.ok !== false) {
            markVoiceAwaitingReturn();
          } else if (out?.handoff === true) {
            const extWaiting = typeof controlHub?.waitingCount === "function" ? controlHub.waitingCount() > 0 : false;
            if (!extWaiting) markVoiceAwaitingReturn();
          }
          return out;
        },
        current, emit: sendClient, traceTool: trace.tool,
        beforeToolTakeover({ name, args }) {
          if (!controlHub) return false;
          const st = controlHub.getState?.();
          const waiting = typeof controlHub.waitingCount === "function" ? controlHub.waitingCount() : 0;
          if (st?.userControl === true && waiting === 0) {
            controlHub.setOwner("agent", undefined, { reason: "auto_takeover_voice", autoTakeover: true });
            trace.record("auto_takeover", { name, action: args?.action || "command" });
            sendClient({ type: "auto_takeover", reason: "auto_takeover_voice", name });
            return true;
          }
          return false;
        },
        log: info => console.error(logPrefix, "tool", chosenId, safeDiagnostic(JSON.stringify(info))),
        async respond(ev, output, { refresh, last, valid }) {
          if (refresh && last) {
            // Keep the reply bounded even if X11 or the viewer stalls.
            let timer;
            output.frameUpdated = await Promise.race([
              pushFreshVisionFrame({ force: true }),
              new Promise(resolve => { timer = setTimeout(() => resolve(false), 650); }),
            ]);
            clearTimeout(timer);
          }
          if (!valid()) return;
          const cleanOutput = sanitizeOutboundToolReceipt(output);
          for (const msg of adapter.buildToolResponseMessages(ev.id, ev.name, cleanOutput)) {
            if (msg.type === "response.create") {
              if (!last) continue;
              if (responseActive) {
                continuation = () => { if (valid()) sendUpstreamJson(msg); };
                continue;
              }
            }
            sendUpstreamJson(msg);
          }
        },
      });

      peer.on("open", () => {
        if (upstream !== peer || closed) return;
        console.error(logPrefix, "upstream open", chosenId, diagnostic(activeModel), diagnostic(activeVoice));
        const deskSize = typeof getDesktopSize === "function" ? getDesktopSize() : null;
        const setupMsgs = adapter.buildSetupMessages({
          model: activeModel,
          voice: activeVoice,
          languageCode: activeLang,
          systemInstruction: deskSize ? buildDefaultSystemInstruction(activeLang, deskSize) : undefined,
          tools: COPILOT_FUNCTION_DECLARATIONS,
        });
        for (const m of setupMsgs) sendUpstreamJson(m);
        sendClient({
          type: "status",
          state: "connecting_model",
          provider: chosenId,
          model: activeModel,
          voice: activeVoice,
          languageCode: activeLang,
        });
      });

      peer.on("message", (raw) => {
        if (upstream !== peer || closed) return;
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "");
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object") return;
        if (parsed.type === "response.created") responseActive = true;
        const events = adapter.parseServerMessage(parsed, { pendingCalls });
        for (const ev of events) {
          if (ev.type === "ready") {
            if (!upstreamReady) {
              upstreamReady = true;
              readySinceAt = Date.now();
              lastUpstreamError = "";
              lastUpstreamErrorAt = 0;
              clearRecoveryResetTimer();
              if (recoveryAttempts > 0) {
                if (effectiveStableWindowMs === 0) {
                  recoveryAttempts = 0;
                } else {
                  recoveryResetTimer = setTimeout(() => {
                    recoveryResetTimer = null;
                    if (!closed && upstream === peer && upstreamReady) {
                      recoveryAttempts = 0;
                    }
                  }, effectiveStableWindowMs);
                  recoveryResetTimer.unref?.();
                }
              }
              trace.record("ready");
              sendClient({
                type: "ready",
                provider: chosenId,
                label: adapter.label,
                model: activeModel,
                voice: activeVoice,
                languageCode: activeLang,
                visionSuspended,
                inputSampleRate: adapter.inputSampleRate,
                outputSampleRate: adapter.outputSampleRate,
              });
              startVision();
              for (const text of pendingText.splice(0)) submitText(text);
            }
          } else if (ev.type === "buffer_reset") {
            hasSentAudio = false;
            lastAudioSentAt = 0;
          } else if (ev.type === "audio") {
            trace.firstAudio(false);
            onActivity?.();
            sendClient({
              type: "audio",
              data: ev.data,
              sampleRate: ev.sampleRate || adapter.outputSampleRate,
              mimeType: `audio/pcm;rate=${ev.sampleRate || adapter.outputSampleRate}`,
            });
          } else if (ev.type === "interrupted") {
            continuation = null;
            resetTurnTracking();
            trace.begin("speech");
            tasks.begin();
            sendClient({ type: "interrupted" });
          } else if (ev.type === "transcript") {
            onActivity?.();
            if (ev.role === "user") {
              if (userTurnEnded && !tasks.hasPending()) resetTurnTracking();
              trace.text("user", ev.text);
              tasks.transcript(ev.text);
            } else {
              if (turnModelText.length < 4096) {
                turnModelText += String(ev.text || "").slice(0, 4096 - turnModelText.length);
              }
              trace.text("model", ev.text, false);
            }
            sendClient({ type: "transcript", role: ev.role, text: ev.text });
          } else if (ev.type === "turn_complete") {
            if (ev.turnComplete !== false) {
              const spokenText = turnModelText;
              turnModelText = "";
              trace.record("turn_complete", { cancelled: Boolean(ev.cancelled), blocked: false });
              responseActive = false;
              const next = continuation;
              continuation = null;
              if (!ev.cancelled) {
                if (next) {
                  next();
                } else if (
                  turnToolCalls === 0 &&
                  !tasks.isHandoff() &&
                  turnActionNudges < 1 &&
                  !tasks.hasPending() &&
                  looksLikeUnfulfilledActionPromise(spokenText)
                ) {
                  turnActionNudges += 1;
                  trace.record("action_nudge", {
                    attempt: turnActionNudges,
                    text: trace.clean(spokenText).slice(0, 200),
                  });
                  sendClient({
                    type: "task_state",
                    state: "running",
                    message: "模型仅口头回复未调工具，自动催促执行中…",
                  });
                  const nudgePrompt = buildActionNudgePrompt(activeLang);
                  const nudgeMsgs = typeof activeAdapter.buildActionNudgeMessages === "function"
                    ? activeAdapter.buildActionNudgeMessages(nudgePrompt)
                    : activeAdapter.buildTextMessages(nudgePrompt);
                  for (const m of nudgeMsgs) sendUpstreamJson(m);
                } else {
                  tasks.complete();
                  userTurnEnded = true;
                }
              } else {
                userTurnEnded = true;
              }
            }
            if (activeProviderId === "qwen") {
              hasSentAudio = false;
              lastAudioSentAt = 0;
            }
            sendClient({
              type: "turn_state",
              turnComplete: ev.turnComplete !== false,
              interactionStatus: ev.interactionStatus || null,
            });
          } else if (ev.type === "go_away") {
            goAwayReceived = true;
            trace.record("go_away", { timeLeft: ev.timeLeft ?? null });
            sendClient({
              type: "go_away",
              timeLeft: ev.timeLeft,
              message: "上游会话即将到期，断开后将自动平滑重连…",
            });
          } else if (ev.type === "error") {
            const message = diagnostic(ev.message);
            lastUpstreamError = message;
            lastUpstreamErrorAt = Date.now();
            trace.error(message);
            console.error(logPrefix, "upstream event error", chosenId, message);
            if (/image before append audio/i.test(message)) {
              hasSentAudio = false;
              lastAudioSentAt = 0;
            }
            sendClient({ type: "error", message });
          } else if (ev.type === "tool_call") {
            onActivity?.();
            if (userTurnEnded && !tasks.hasPending()) {
              resetTurnTracking();
              tasks.begin();
            }
            turnToolCalls += 1;
            tasks.enqueue(ev);
          }
        }
      });

      peer.on("close", (evt) => {
        if (upstream !== peer || closed) return;
        const code = evt?.code ?? 1006;
        const reason = diagnostic(evt?.reason);
        const wasGoAway = goAwayReceived;
        const recentErr = lastUpstreamErrorAt > 0 && Date.now() - lastUpstreamErrorAt <= 15_000 ? lastUpstreamError : "";
        const wasStable =
          upstreamReady &&
          readySinceAt > 0 &&
          Date.now() - readySinceAt >= effectiveStableWindowMs;
        clearRecoveryResetTimer();
        readySinceAt = 0;
        goAwayReceived = false;
        lastUpstreamError = "";
        lastUpstreamErrorAt = 0;
        if (wasStable) {
          recoveryAttempts = 0;
        }
        trace.record("closed", { code, goAway: wasGoAway });
        console.error(logPrefix, "upstream closed", chosenId, code, reason);
        upstream = null;
        upstreamReady = false;
        finishFrame?.(false);
        stopVision();
        if (chosenId === "qwen" && code === 1007 && /no response was generated for 300 seconds/i.test(reason)) {
          sleeping = true;
          sendClient({ type: "sleeping" });
          return;
        }
        if (sleeping) return;
        const imageError = code === 1007 && /broken data stream.*image/i.test(reason);
        const nonRecoverable =
          !imageError &&
          (isNonRecoverableUpstreamError(reason) || isNonRecoverableUpstreamError(recentErr));
        const recoverableCode =
          imageError ||
          RECOVERABLE_UPSTREAM_CLOSE_CODES.has(code) ||
          (wasGoAway && !nonRecoverable);
        if (!nonRecoverable && recoverableCode && recoveryAttempts < effectiveMaxRecovery) {
          if (imageError) visionSuspended = true;
          recoveryAttempts += 1;
          const delayMs = computeRecoveryDelayMs(recoveryAttempts, effectiveBaseDelayMs, effectiveMaxDelayMs);
          trace.record("reconnecting", {
            attempt: recoveryAttempts,
            maxAttempts: effectiveMaxRecovery,
            code,
            delayMs,
            goAway: wasGoAway,
          });
          sendClient({
            type: "reconnecting",
            attempt: recoveryAttempts,
            maxAttempts: effectiveMaxRecovery,
            delayMs,
            code,
            message: imageError
              ? "画面解码失败，正在切换至纯语音"
              : wasGoAway
                ? `上游会话到期，正在自动平滑重连 (${recoveryAttempts}/${effectiveMaxRecovery})…`
                : `连接波动，正在重连 (${recoveryAttempts}/${effectiveMaxRecovery})…`,
          });
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!closed && !sleeping && !upstream) {
              connectProvider({ providerId: chosenId, model: activeModel, voice: activeVoice, lang: activeLang });
            }
          }, delayMs);
          return;
        }
        sendClient({ type: "closed", provider: chosenId, code, reason });
      });

      peer.on("error", (err) => {
        if (upstream !== peer || closed) return;
        const message = diagnostic(err?.message);
        lastUpstreamError = message;
        lastUpstreamErrorAt = Date.now();
        trace.error(message);
        console.error(logPrefix, "upstream error", chosenId, message);
        sendClient({ type: "error", provider: chosenId, message });
      });
    };

    const initialProvider = url.searchParams.get("provider") || "auto";
    const initialModel = url.searchParams.get("model") || undefined;
    const initialVoice = url.searchParams.get("voice") || undefined;
    const initialLang = url.searchParams.get("lang") || undefined;
    connectProvider({
      providerId: initialProvider,
      model: initialModel,
      voice: initialVoice,
      lang: initialLang,
    });

    let fragments = [], fragmentBytes = 0;
    const processClientFrames = () => {
      if (!rxBuf.length) return;
      const { frames, remaining } = decodeWsFrames(rxBuf);
      rxBuf = remaining;
      for (const f of frames) {
        if (f.opcode === 0x08) {
          cleanup();
          return;
        }
        markClientAlive();
        if (f.opcode === 0x09) {
          try { socket.write(encodeWsFrame(0x0a, f.payload)); } catch { cleanup(); }
          continue;
        }
        if (f.opcode === 0x0a) {
          continue;
        }
        if (f.opcode === 0x01) {
          fragments = [];
          fragmentBytes = 0;
        } else if (f.opcode !== 0x00 || !fragments.length) continue;
        fragmentBytes += f.payload.length;
        if (fragmentBytes > 512 * 1024) return cleanup();
        fragments.push(f.payload);
        if (!f.fin) continue;
        const payload = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
        fragments = [];
        let msg;
        try {
          msg = JSON.parse(payload.toString("utf8"));
        } catch {
          continue;
        }
        if (!msg || typeof msg !== "object") continue;
        if (msg.type === "ping") {
          sendClient(msg.ts !== undefined ? { type: "pong", ts: msg.ts } : { type: "pong" });
        } else if (msg.type === "pong") {
          // Heartbeat acknowledgement already resets missedHeartbeats via markClientAlive().
        } else if (msg.type === "debug") {
          trace.message(msg.action);
        } else if (msg.type === "resume") {
          resume();
        } else if (msg.type === "switch_provider") {
          pendingText = [];
          recoveryAttempts = 0;
          visionSuspended = false;
          connectProvider({
            providerId: msg.provider || "auto",
            model: msg.model || undefined,
            voice: msg.voice || undefined,
            lang: msg.lang || activeLang,
          });
        } else if (msg.type === "audio" && typeof msg.data === "string" && upstreamReady && activeAdapter && upstream?.readyState === 1) {
          onActivity?.();
          hasSentAudio = true;
          lastAudioSentAt = Date.now();
          sendUpstreamJson(activeAdapter.buildAudioMessage(msg.data));
        } else if (msg.type === "audio_end" && activeAdapter && upstream?.readyState === 1) {
          onActivity?.();
          const endMsg = activeAdapter.buildAudioEndMessage();
          if (endMsg) sendUpstreamJson(endMsg);
          if (activeProviderId === "qwen") {
            hasSentAudio = false;
            lastAudioSentAt = 0;
          }
        } else if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim()) {
          onActivity?.();
          submitText(msg.text);
        } else if (msg.type === "interrupt" && activeAdapter && upstream?.readyState === 1) {
          const cancelMsg = activeAdapter.buildCancelMessage();
          if (cancelMsg) sendUpstreamJson(cancelMsg);
        } else if (msg.type === "frame" && typeof msg.data === "string") {
          if (!upstreamReady || visionSuspended || !validVisionFrame(msg.data)) continue;
          if (!clientProvidesFrames) {
            clientProvidesFrames = true;
            stopVision();
          }
          const sent = sendVisionBase64(msg.data, { force: Boolean(msg.force), source: "canvas-640p" });
          if (msg.force) finishFrame?.(sent);
        } else if (msg.type === "vision") {
          visionEnabled = Boolean(msg.enabled);
          if (Number.isFinite(Number(msg.fps)) && Number(msg.fps) > 0) {
            currentFps = Math.min(2, Math.max(0.25, Number(msg.fps)));
          }
          if (visionEnabled) startVision();
          else stopVision();
        }
      }
    };

    processClientFrames();
    if (closed || socket.destroyed || socket.readableEnded) {
      cleanup();
      return;
    }
    const hbMs = Number(heartbeatIntervalMs);
    if (Number.isFinite(hbMs) && hbMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (closed || socket.destroyed) {
          stopHeartbeat();
          return;
        }
        if (awaitingHeartbeat) {
          missedHeartbeats += 1;
          if (missedHeartbeats >= effectiveMissedLimit) {
            trace.record("heartbeat_timeout", { missedHeartbeats, limit: effectiveMissedLimit });
            cleanup();
            return;
          }
        }
        awaitingHeartbeat = true;
        try {
          socket.write(encodeWsFrame(0x09, Buffer.alloc(0)));
          sendClient({ type: "ping", ts: Date.now() });
        } catch {
          cleanup();
        }
      }, hbMs);
      heartbeatTimer.unref?.();
    }
    socket.on("data", (chunk) => {
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
      processClientFrames();
    });
    socket.on("end", cleanup);
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  function disconnectAllSessions() {
    for (const s of [...activeSessions]) {
      try { s.close(); } catch {}
    }
    activeSessions.clear();
  }

  function shutdown() {
    disconnectAllSessions();
    debug.shutdown();
  }

  return {
    getProvidersInfo,
    handleUpgrade,
    disconnectAllSessions,
    shutdown,
    activeCount: () => activeSessions.size,
    debugApi: debug.api,
  };
}
