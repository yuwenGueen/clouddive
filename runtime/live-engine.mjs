#!/usr/bin/env node
// Shared real-time Voice + Vision session engine for CloudDive.
// Mounted inside BOTH the container :18866 gateway (WSS /viewer/live)
// AND the optional local copilot server (live/copilot-server.mjs, WS /ws/live).

import { createHash } from "node:crypto";
import { encodeWsFrame, decodeWsFrames } from "./stream.mjs";
import {
  COPILOT_FUNCTION_DECLARATIONS,
  DEFAULT_LIVE_LANGUAGE,
  PROVIDER_ADAPTERS,
  connectUpstreamWebSocket,
  isSecretEnvKey,
  normalizeCopilotToolCall,
  resolveLiveProviderConfig,
} from "./live-providers.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function sanitizeLogValue(val) {
  if (typeof val !== "string") return val;
  return val
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,})\b/gi, "[REDACTED]")
    .slice(0, 120);
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "{}";
  const safe = {};
  for (const [k, v] of Object.entries(args)) {
    if (isSecretEnvKey(k) || /(?:token|secret|password|api_?key|authorization)/i.test(k)) {
      safe[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      safe[k] = sanitizeLogValue(v);
    } else if (typeof v === "number" || typeof v === "boolean") {
      safe[k] = v;
    } else if (v && typeof v === "object") {
      safe[k] = Array.isArray(v) ? `[Array(${v.length})]` : "{...}";
    }
  }
  const text = JSON.stringify(safe);
  return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

export function createLiveEngine({
  env = process.env,
  overrides = {},
  executeTool,
  captureFrameBase64,
  onActivity,
  wsConnector = connectUpstreamWebSocket,
  defaultVisionFps = 0.5,
  qwenAudioPrimerWindowMs = 4000,
  logPrefix = "[clouddive-live]",
} = {}) {
  const activeSessions = new Set();

  function getConfig() {
    return resolveLiveProviderConfig(env, overrides);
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
    let upstream = null;
    let activeAdapter = null;
    let activeProviderId = null;
    let activeModel = "";
    let activeVoice = "";
    let activeLang = url.searchParams.get("lang") || getConfig().publicInfo.languageCode || DEFAULT_LIVE_LANGUAGE;
    let upstreamReady = false;
    let hasSentAudio = false;
    let lastAudioSentAt = 0;
    let pendingCalls = new Map();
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
      if (clientProvidesFrames) {
        sendClient({ type: "request_client_frame", force });
        return true;
      }
      if (typeof captureFrameBase64 !== "function") return false;
      try {
        const b64 = await captureFrameBase64();
        return sendVisionBase64(b64, { force, source: "cloud-640p" });
      } catch {
        return false;
      }
    };

    const startVision = () => {
      stopVision();
      if (!visionEnabled || currentFps <= 0 || !upstreamReady) return;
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
      stopVision();
      upstreamReady = false;
      hasSentAudio = false;
      lastAudioSentAt = 0;
      pendingCalls = new Map();
      lastVisionHash = "";
      lastVisionSentAt = 0;
      if (upstream) {
        const old = upstream;
        upstream = null;
        try {
          old.removeAllListeners();
          old.close(1000, "switching");
        } catch {}
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSessions.delete(sessionHandle);
      closeUpstream();
      try { socket.destroy(); } catch {}
    };

    const sessionHandle = { close: cleanup };
    activeSessions.add(sessionHandle);

    const resolveTabsAndRunTool = async (callName, rawArgs) => {
      const normalized = normalizeCopilotToolCall(callName, rawArgs);
      const effectiveName = normalized.name;
      const callArgs = { ...(normalized.args || {}) };
      if (effectiveName === "browser" && callArgs.action === "switch_tab" && callArgs.index === undefined) {
        const query = String(callArgs.text || callArgs.url || callArgs.title || "").trim().toLowerCase();
        if (query) {
          try {
            const tabsRes = await executeTool("browser", { action: "tabs" });
            const innerTabs = tabsRes?.result?.tabs || tabsRes?.tabs || [];
            const tokens = query.split(/[\s\-–—|:_/]+/).filter((t) => t.length >= 2);
            for (let i = 0; i < innerTabs.length; i++) {
              const hay = String(innerTabs[i]).toLowerCase();
              if (hay.includes(query) || tokens.some((tok) => hay.includes(tok))) {
                callArgs.index = i;
                break;
              }
            }
          } catch {}
        }
      }
      const result = await executeTool(effectiveName, callArgs);
      return { effectiveName, effectiveArgs: callArgs, result };
    };

    const connectProvider = ({ providerId, model, voice, lang }) => {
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

      peer.on("open", () => {
        if (upstream !== peer || closed) return;
        console.error(`${logPrefix} upstream open provider=${chosenId} model=${activeModel} voice=${activeVoice}`);
        const setupMsgs = adapter.buildSetupMessages({
          model: activeModel,
          voice: activeVoice,
          languageCode: activeLang,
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
        const events = adapter.parseServerMessage(parsed, { pendingCalls });
        for (const ev of events) {
          if (ev.type === "ready") {
            if (!upstreamReady) {
              upstreamReady = true;
              sendClient({
                type: "ready",
                provider: chosenId,
                label: adapter.label,
                model: activeModel,
                voice: activeVoice,
                languageCode: activeLang,
                inputSampleRate: adapter.inputSampleRate,
                outputSampleRate: adapter.outputSampleRate,
              });
              startVision();
            }
          } else if (ev.type === "audio") {
            onActivity?.();
            sendClient({
              type: "audio",
              data: ev.data,
              sampleRate: ev.sampleRate || adapter.outputSampleRate,
              mimeType: `audio/pcm;rate=${ev.sampleRate || adapter.outputSampleRate}`,
            });
          } else if (ev.type === "interrupted") {
            sendClient({ type: "interrupted" });
          } else if (ev.type === "transcript") {
            onActivity?.();
            sendClient({ type: "transcript", role: ev.role, text: ev.text });
          } else if (ev.type === "turn_complete") {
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
            sendClient({ type: "go_away", timeLeft: ev.timeLeft });
          } else if (ev.type === "error") {
            sendClient({ type: "error", message: ev.message });
          } else if (ev.type === "tool_call") {
            onActivity?.();
            sendClient({ type: "tool_call", id: ev.id, name: ev.name, args: ev.args || {} });
            void (async () => {
              let effectiveName = ev.name;
              let effectiveArgs = ev.args || {};
              let result;
              try {
                const execOut = await resolveTabsAndRunTool(ev.name, ev.args || {});
                effectiveName = execOut.effectiveName;
                effectiveArgs = execOut.effectiveArgs;
                result = execOut.result;
              } catch (err) {
                result = { ok: false, error: err instanceof Error ? err.message : String(err) };
              }
              const inner = result?.result && typeof result.result === "object" ? result.result : result;
              const isHandoff = Boolean(result?.handoff || result?.httpStatus === 409 || result?.exitCode === 125);
              const succeeded =
                !isHandoff &&
                result?.ok !== false &&
                inner?.ok !== false &&
                !(typeof result?.exitCode === "number" && result.exitCode !== 0);
              const compactInner = inner && typeof inner === "object" ? { ...inner } : inner;
              if (compactInner && typeof compactInner === "object") {
                delete compactInner.timing;
                if (typeof compactInner.snapshot === "string" && compactInner.snapshot.length > 1500) {
                  compactInner.snapshot = compactInner.snapshot.slice(0, 1500) + "\n...(truncated)";
                }
              }
              const toolPayload = succeeded
                ? compactInner
                : {
                    ok: false,
                    error: isHandoff
                      ? "Human currently holds desktop control (409/125). Politely ask the user to click 'Return to Agent' first."
                      : inner?.error || result?.error || `Tool failed (exitCode=${result?.exitCode ?? "?"})`,
                    url: inner?.url,
                    title: inner?.title,
                    tabs: inner?.tabs,
                    handoff: isHandoff,
                  };
              sendClient({
                type: "tool_result",
                id: ev.id,
                name: ev.name,
                ok: succeeded,
                handoff: isHandoff,
                error: succeeded ? undefined : toolPayload.error,
                url: inner?.url,
              });
              const routeTag = effectiveName !== ev.name ? `${ev.name}->${effectiveName}` : ev.name;
              const argsSummary = summarizeToolArgs(effectiveArgs);
              console.error(
                `${logPrefix} tool provider=${chosenId} name=${routeTag} args=${argsSummary} ok=${succeeded} err=${toolPayload.error || ""}`,
              );
              if (upstream === peer && peer.readyState === 1) {
                const respMsgs = adapter.buildToolResponseMessages(ev.id, ev.name, toolPayload);
                for (const rm of respMsgs) sendUpstreamJson(rm);
              }
              if (
                ev.name === "browser" ||
                ev.name === "desktop" ||
                effectiveName === "browser" ||
                effectiveName === "desktop"
              ) {
                void pushFreshVisionFrame({ force: true });
              }
            })();
          }
        }
      });

      peer.on("close", (evt) => {
        if (upstream !== peer || closed) return;
        const code = evt?.code ?? 1006;
        const reason = evt?.reason || "";
        console.error(`${logPrefix} upstream closed provider=${chosenId} code=${code} reason=${reason}`);
        upstream = null;
        upstreamReady = false;
        stopVision();
        sendClient({ type: "closed", provider: chosenId, code, reason });
      });

      peer.on("error", (err) => {
        if (upstream !== peer || closed) return;
        console.error(`${logPrefix} upstream error provider=${chosenId}: ${err?.message || "unknown"}`);
        sendClient({ type: "error", provider: chosenId, message: err?.message || "Upstream WebSocket error." });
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

    const processClientFrames = () => {
      if (!rxBuf.length) return;
      const { frames, remaining } = decodeWsFrames(rxBuf);
      rxBuf = remaining;
      for (const f of frames) {
        if (f.opcode === 0x08) {
          cleanup();
          return;
        }
        if (f.opcode === 0x09) {
          try { socket.write(encodeWsFrame(0x0a, f.payload)); } catch { cleanup(); }
          continue;
        }
        if (f.opcode !== 0x01) continue;
        let msg;
        try {
          msg = JSON.parse(f.payload.toString("utf8"));
        } catch {
          continue;
        }
        if (msg.type === "switch_provider") {
          connectProvider({
            providerId: msg.provider || "auto",
            model: msg.model || undefined,
            voice: msg.voice || undefined,
            lang: msg.lang || activeLang,
          });
        } else if (msg.type === "audio" && typeof msg.data === "string" && activeAdapter && upstream?.readyState === 1) {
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
        } else if (msg.type === "text" && typeof msg.text === "string" && activeAdapter && upstream?.readyState === 1) {
          onActivity?.();
          for (const tm of activeAdapter.buildTextMessages(msg.text)) {
            sendUpstreamJson(tm);
          }
        } else if (msg.type === "interrupt" && activeAdapter && upstream?.readyState === 1) {
          const cancelMsg = activeAdapter.buildCancelMessage();
          if (cancelMsg) sendUpstreamJson(cancelMsg);
        } else if (msg.type === "frame" && typeof msg.data === "string") {
          if (!clientProvidesFrames) {
            clientProvidesFrames = true;
            stopVision();
          }
          sendVisionBase64(msg.data, { force: Boolean(msg.force), source: "canvas-640p" });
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
    socket.on("data", (chunk) => {
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
      processClientFrames();
    });
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  function shutdown() {
    for (const s of [...activeSessions]) {
      try { s.close(); } catch {}
    }
    activeSessions.clear();
  }

  return {
    getProvidersInfo,
    handleUpgrade,
    shutdown,
    activeCount: () => activeSessions.size,
  };
}
