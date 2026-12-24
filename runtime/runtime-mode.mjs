// Neutral open-source runtime mode state & validation for CloudDive.
// Supports pure cloud mode ("cloud", default) and optional host-embedded hybrid mode ("hybrid")
// with live hot-switching over authenticated APIs and SSE without container restart.

export const VALID_HOST_MODES = Object.freeze(["cloud", "hybrid"]);
export const VALID_EMBEDDED_CHAT = Object.freeze(["visible", "hidden"]);
export const VALID_CHAT_PERSIST_POLICIES = Object.freeze(["default", "memory-only"]);

const RUNTIME_MODE_KEYS = Object.freeze([
  "hostMode",
  "embeddedChat",
  "compactBar",
  "chatPersistPolicy",
  "hostCapabilities",
]);

function parseStrictBool(raw) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (raw === 1) return true;
    if (raw === 0) return false;
    return null;
  }
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  }
  return null;
}

export function buildDefaultRuntimeMode(hostMode = "cloud") {
  const mode = hostMode === "hybrid" ? "hybrid" : "cloud";
  return {
    hostMode: mode,
    embeddedChat: "visible",
    compactBar: false,
    chatPersistPolicy: mode === "hybrid" ? "memory-only" : "default",
    hostCapabilities: {
      modelInject: false,
      nativeNotify: false,
    },
  };
}

export function cloneRuntimeMode(state) {
  const base = state && typeof state === "object" ? state : buildDefaultRuntimeMode("cloud");
  const caps = base.hostCapabilities && typeof base.hostCapabilities === "object" ? base.hostCapabilities : {};
  return {
    hostMode: base.hostMode === "hybrid" ? "hybrid" : "cloud",
    embeddedChat: base.embeddedChat === "hidden" ? "hidden" : "visible",
    compactBar: Boolean(base.compactBar),
    chatPersistPolicy: base.chatPersistPolicy === "memory-only" ? "memory-only" : "default",
    hostCapabilities: {
      modelInject: Boolean(caps.modelInject),
      nativeNotify: Boolean(caps.nativeNotify),
    },
  };
}

export function resolveInitialRuntimeMode(env = process.env) {
  const raw = String(env?.CLOUDDIVE_HOST_MODE ?? "").trim().toLowerCase();
  if (!raw) {
    return { runtimeMode: buildDefaultRuntimeMode("cloud"), warning: "" };
  }
  if (raw === "cloud" || raw === "hybrid") {
    return { runtimeMode: buildDefaultRuntimeMode(raw), warning: "" };
  }
  return {
    runtimeMode: buildDefaultRuntimeMode("cloud"),
    warning: `Invalid CLOUDDIVE_HOST_MODE='${raw}'; falling back to 'cloud'. Allowed: cloud, hybrid.`,
  };
}

export function hasRuntimeModeFields(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (body.runtimeMode && typeof body.runtimeMode === "object" && !Array.isArray(body.runtimeMode)) {
    return true;
  }
  return RUNTIME_MODE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body, k));
}

export function applyRuntimeModePatch(current, rawBody) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  const nested =
    rawBody.runtimeMode && typeof rawBody.runtimeMode === "object" && !Array.isArray(rawBody.runtimeMode)
      ? rawBody.runtimeMode
      : null;
  const patch = nested ? { ...nested, ...rawBody } : rawBody;
  delete patch.runtimeMode;

  const prev = cloneRuntimeMode(current);
  let next = cloneRuntimeMode(prev);

  const hasHostMode = Object.prototype.hasOwnProperty.call(patch, "hostMode");
  const hasEmbeddedChat = Object.prototype.hasOwnProperty.call(patch, "embeddedChat");
  const hasCompactBar = Object.prototype.hasOwnProperty.call(patch, "compactBar");
  const hasChatPersistPolicy = Object.prototype.hasOwnProperty.call(patch, "chatPersistPolicy");
  const hasHostCapabilities = Object.prototype.hasOwnProperty.call(patch, "hostCapabilities");

  if (!hasHostMode && !hasEmbeddedChat && !hasCompactBar && !hasChatPersistPolicy && !hasHostCapabilities) {
    return {
      ok: false,
      error: "Pass at least one of: hostMode, embeddedChat, compactBar, chatPersistPolicy, hostCapabilities.",
    };
  }

  if (hasHostMode) {
    const val = String(patch.hostMode ?? "").trim().toLowerCase();
    if (!VALID_HOST_MODES.includes(val)) {
      return { ok: false, error: "hostMode must be 'cloud' or 'hybrid'." };
    }
    if (val === "cloud") {
      // Switching back to pure cloud automatically restores visible / false / default.
      next = buildDefaultRuntimeMode("cloud");
    } else {
      next.hostMode = "hybrid";
      if (!hasChatPersistPolicy) {
        next.chatPersistPolicy = "memory-only";
      }
    }
  }

  if (hasEmbeddedChat) {
    const val = String(patch.embeddedChat ?? "").trim().toLowerCase();
    if (!VALID_EMBEDDED_CHAT.includes(val)) {
      return { ok: false, error: "embeddedChat must be 'visible' or 'hidden'." };
    }
    next.embeddedChat = val;
  }

  if (hasCompactBar) {
    const parsed = parseStrictBool(patch.compactBar);
    if (parsed === null) {
      return { ok: false, error: "compactBar must be true or false." };
    }
    next.compactBar = parsed;
  }

  if (hasChatPersistPolicy) {
    const val = String(patch.chatPersistPolicy ?? "").trim().toLowerCase();
    if (!VALID_CHAT_PERSIST_POLICIES.includes(val)) {
      return { ok: false, error: "chatPersistPolicy must be 'default' or 'memory-only'." };
    }
    next.chatPersistPolicy = val;
  }

  if (hasHostCapabilities) {
    const caps = patch.hostCapabilities;
    if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
      return { ok: false, error: "hostCapabilities must be a JSON object." };
    }
    const mergedCaps = { ...next.hostCapabilities };
    if (Object.prototype.hasOwnProperty.call(caps, "modelInject")) {
      const parsed = parseStrictBool(caps.modelInject);
      if (parsed === null) {
        return { ok: false, error: "hostCapabilities.modelInject must be true or false." };
      }
      mergedCaps.modelInject = parsed;
    }
    if (Object.prototype.hasOwnProperty.call(caps, "nativeNotify")) {
      const parsed = parseStrictBool(caps.nativeNotify);
      if (parsed === null) {
        return { ok: false, error: "hostCapabilities.nativeNotify must be true or false." };
      }
      mergedCaps.nativeNotify = parsed;
    }
    next.hostCapabilities = mergedCaps;
  }

  const changed = JSON.stringify(prev) !== JSON.stringify(next);
  return { ok: true, changed, runtimeMode: next };
}
