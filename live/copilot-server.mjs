#!/usr/bin/env node
// CloudDive Live — Optional local real-time Voice + Vision Copilot proxy.
// Runs strictly on 127.0.0.1. Keeps local API keys strictly on the user's machine
// (never sent to the browser or CNB container).
// Shares the exact 5-provider pure-WebSocket engine (qwen, glm, gemini, openai, custom)
// with the container :18866 gateway (runtime/live-providers.mjs + runtime/live-engine.mjs).

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLiveEngine } from "../runtime/live-engine.mjs";
import { isFavicon, serveFavicon } from "../runtime/favicon.mjs";
import {
  COPILOT_FUNCTION_DECLARATIONS,
  DEFAULT_LIVE_LANGUAGE,
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_VOICE,
  GEMINI_LIVE_WS_BASE,
  GLM_REALTIME_WS_BASE,
  OPENAI_REALTIME_WS_BASE,
  PROVIDER_ADAPTERS,
  PROVIDER_ORDER,
  QWEN_REALTIME_WS_BASE,
  buildDefaultSystemInstruction,
  buildGeminiSetupMessage,
  buildRealtimeAudioMessage,
  buildRealtimeTextMessage,
  buildRealtimeVideoMessage,
  buildToolResponseMessage,
  mapCopilotToolToGatewayRequest,
  normalizeCopilotToolCall,
  resolveLiveProviderConfig,
  safeJsonParse,
} from "../runtime/live-providers.mjs";

export {
  COPILOT_FUNCTION_DECLARATIONS,
  DEFAULT_LIVE_LANGUAGE,
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_VOICE,
  GEMINI_LIVE_WS_BASE,
  GLM_REALTIME_WS_BASE,
  OPENAI_REALTIME_WS_BASE,
  PROVIDER_ADAPTERS,
  PROVIDER_ORDER,
  QWEN_REALTIME_WS_BASE,
  buildDefaultSystemInstruction,
  buildGeminiSetupMessage,
  buildRealtimeAudioMessage,
  buildRealtimeTextMessage,
  buildRealtimeVideoMessage,
  buildToolResponseMessage,
  mapCopilotToolToGatewayRequest,
  normalizeCopilotToolCall,
  resolveLiveProviderConfig,
  safeJsonParse,
};

const LIVE_DIR = dirname(fileURLToPath(import.meta.url));

export function createCopilotServer(options = {}) {
  const {
    host = "127.0.0.1",
    port = Number(process.env.CLOUDDIVE_LIVE_PORT || 18867),
    gatewayUrl = (process.env.CLOUDDIVE_GATEWAY_URL || "").replace(/\/+$/, ""),
    apiToken = (process.env.CLOUDDIVE_API_TOKEN || "").trim(),
    viewerEmbedUrl = (process.env.CLOUDDIVE_VIEWER_EMBED_URL || "").trim(),
    visionFps = Math.max(0.25, Math.min(2, Number(process.env.CLOUDDIVE_LIVE_FPS || 0.5))),
    wsConnector,
  } = options;

  const effectiveEnv = options.env ? { ...options.env } : { ...process.env };
  if ("geminiApiKey" in options) effectiveEnv.GEMINI_API_KEY = String(options.geminiApiKey || "").trim();
  if ("dashscopeApiKey" in options) effectiveEnv.DASHSCOPE_API_KEY = String(options.dashscopeApiKey || "").trim();
  if ("zhipuApiKey" in options) effectiveEnv.ZHIPU_API_KEY = String(options.zhipuApiKey || "").trim();
  if ("openaiApiKey" in options) effectiveEnv.OPENAI_API_KEY = String(options.openaiApiKey || "").trim();
  if ("customApiKey" in options) effectiveEnv.CLOUDDIVE_LIVE_API_KEY = String(options.customApiKey || "").trim();
  if ("customWsUrl" in options) effectiveEnv.CLOUDDIVE_LIVE_WS_URL = String(options.customWsUrl || "").trim();
  if (options.wsUrl) effectiveEnv.CLOUDDIVE_LIVE_WS_URL = String(options.wsUrl).trim();
  if (options.apiKey) {
    const p = String(options.provider || effectiveEnv.CLOUDDIVE_LIVE_PROVIDER || "").toLowerCase();
    if (p === "qwen") effectiveEnv.DASHSCOPE_API_KEY = String(options.apiKey).trim();
    else if (p === "glm") effectiveEnv.ZHIPU_API_KEY = String(options.apiKey).trim();
    else if (p === "gemini") effectiveEnv.GEMINI_API_KEY = String(options.apiKey).trim();
    else if (p === "openai") effectiveEnv.OPENAI_API_KEY = String(options.apiKey).trim();
    else effectiveEnv.CLOUDDIVE_LIVE_API_KEY = String(options.apiKey).trim();
  }

  const overrides = {};
  if (options.provider) overrides.provider = String(options.provider);
  if (options.model) overrides.model = String(options.model);
  if (options.voice) overrides.voice = String(options.voice);
  if (options.languageCode) overrides.languageCode = String(options.languageCode);
  if (options.wsUrl) overrides.wsUrl = String(options.wsUrl);

  const audioModule = readFileSync(join(LIVE_DIR, "../runtime/live-audio.mjs"));
  const i18nModule = readFileSync(join(LIVE_DIR, "../runtime/viewer-i18n.mjs"));
  const indexHtml = readFileSync(join(LIVE_DIR, "index.html"), "utf8");

  async function callGateway(method, path, body) {
    if (!gatewayUrl || !apiToken) {
      return { ok: false, error: "CloudDive gateway URL or API token is not configured." };
    }
    const headers = {
      authorization: `Bearer ${apiToken}`,
      accept: "application/json",
    };
    let payload;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["content-type"] = "application/json";
    }
    const resp = await fetch(`${gatewayUrl}${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await resp.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
    if (!resp.ok) {
      return { ok: false, httpStatus: resp.status, ...parsed };
    }
    return parsed;
  }

  async function fetchVisionFrameBase64() {
    if (!gatewayUrl || !apiToken) return "";
    try {
      const lightRes = await callGateway("POST", "/desktop", {
        args: { action: "screenshot", light: true, quality: 58, inline_base64: true, settle_seconds: 0 },
      });
      const b64 = typeof lightRes?.result?.base64 === "string" ? lightRes.result.base64.trim() : "";
      if (lightRes?.exitCode === 0 && b64.length > 500) {
        return b64;
      }
    } catch {}
    const shotRes = await callGateway("POST", "/desktop", {
      args: { action: "screenshot", quality: 50, settle_seconds: 0 },
    });
    const shotPath = shotRes?.result?.screenshot;
    if (!shotPath) return "";
    const fileResp = await fetch(`${gatewayUrl}/file?path=${encodeURIComponent(shotPath)}`, {
      headers: { authorization: `Bearer ${apiToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!fileResp.ok) return "";
    const buf = Buffer.from(await fileResp.arrayBuffer());
    return buf.toString("base64");
  }

  async function executeTool(name, args) {
    const mapped = mapCopilotToolToGatewayRequest(name, args);
    return callGateway(mapped.method, mapped.path, mapped.body);
  }

  const liveEngine = createLiveEngine({
    env: effectiveEnv,
    overrides,
    executeTool,
    captureFrameBase64: fetchVisionFrameBase64,
    wsConnector,
    defaultVisionFps: visionFps,
    logPrefix: "[clouddive-live-local]",
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(indexHtml);
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && isFavicon(url.pathname)) {
      return serveFavicon(res);
    }
    if (req.method === "GET" && url.pathname === "/live-audio.mjs") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(audioModule);
      return;
    }
    if (req.method === "GET" && url.pathname === "/viewer-i18n.mjs") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(i18nModule);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/session-info") {
      // Never expose any provider API keys or CLOUDDIVE_API_TOKEN to the browser!
      const info = liveEngine.getProvidersInfo();
      const active = info.providers.find((p) => p.id === info.defaultProvider) || null;
      const data = JSON.stringify({
        ok: true,
        available: info.available,
        hasGeminiKey: Boolean(info.providers.find((p) => p.id === "gemini")?.configured),
        defaultProvider: info.defaultProvider,
        provider: info.defaultProvider,
        model: active?.model || options.model || DEFAULT_LIVE_MODEL,
        voice: active?.voice || options.voice || DEFAULT_LIVE_VOICE,
        languageCode: info.languageCode || DEFAULT_LIVE_LANGUAGE,
        visionFps,
        viewerEmbedUrl,
        gatewayConnected: Boolean(gatewayUrl && apiToken),
        providers: info.providers,
      });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(data);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/overlay/clear") {
      const out = await callGateway("DELETE", "/overlay");
      const data = JSON.stringify(out);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(data);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    if (url.pathname !== "/ws/live") {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    liveEngine.handleUpgrade(req, socket, head);
  });

  server.on("close", () => {
    liveEngine.shutdown();
  });

  return { server, host, port, liveEngine };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { server, host, port } = createCopilotServer();
  server.listen(port, host, () => {
    console.log(`[clouddive-live] Cloud Skydive Copilot listening on http://${host}:${port}`);
  });
}
