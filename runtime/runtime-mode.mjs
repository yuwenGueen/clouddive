// Neutral open-source runtime mode state & validation for CloudDive.
// Supports pure cloud mode ("cloud", default) and optional host-embedded hybrid mode ("hybrid")
// with live hot-switching, server-owned version fencing (modeBootId + modeEpoch), and SSE sync.

import { randomUUID } from "node:crypto";

export const VALID_HOST_MODES = Object.freeze(["cloud", "hybrid"]);
export const VALID_EMBEDDED_CHAT = Object.freeze(["visible", "hidden"]);
export const VALID_CHAT_PERSIST_POLICIES = Object.freeze(["default", "memory-only"]);

const RUNTIME_MODE_KEYS = Object.freeze([
  "hostMode",
  "embeddedChat",
  "compactBar",
  "chatPersistPolicy",
  "hostCapabilities",
  "scopedHostKeyFence",
  "monotonicRevokeWatermarks",
  "modeBootId",
  "modeEpoch",
  "expectedBootId",
  "expectedModeEpoch",
  "expectedHostMode",
]);

const VERSION_READONLY_KEYS = Object.freeze([
  "modeBootId",
  "modeEpoch",
  "scopedHostKeyFence",
  "monotonicRevokeWatermarks",
]);

function hasOwn(obj, key) {
  return Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key));
}

export function isValidModeBootId(raw) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  return s.length > 0 && s.length <= 128 && !/[\r\n\x00-\x1f\x7f\s]/.test(s);
}

export function isValidModeEpoch(raw) {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0;
}

export function isHybridMemoryOnlyMode(state) {
  return Boolean(state && state.hostMode === "hybrid" && state.chatPersistPolicy === "memory-only");
}

export function nextRuntimeModeEpoch(currentEpoch) {
  if (!isValidModeEpoch(currentEpoch) || currentEpoch >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`Invalid or overflowing runtime modeEpoch: ${String(currentEpoch)}`);
  }
  return currentEpoch + 1;
}

export function bumpRuntimeModeEpoch(state) {
  const next = cloneRuntimeMode(state);
  next.modeEpoch = nextRuntimeModeEpoch(next.modeEpoch);
  return next;
}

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

export function buildDefaultRuntimeMode(hostMode = "cloud", { modeBootId = "", modeEpoch = 0 } = {}) {
  const mode = hostMode === "hybrid" ? "hybrid" : "cloud";
  const resolvedBootId = isValidModeBootId(modeBootId) ? modeBootId.trim() : randomUUID();
  const resolvedEpoch = isValidModeEpoch(modeEpoch) ? modeEpoch : 0;
  return {
    hostMode: mode,
    embeddedChat: "visible",
    compactBar: false,
    chatPersistPolicy: mode === "hybrid" ? "memory-only" : "default",
    hostCapabilities: {
      modelInject: false,
      nativeNotify: false,
    },
    scopedHostKeyFence: true,
    monotonicRevokeWatermarks: true,
    modeBootId: resolvedBootId,
    modeEpoch: resolvedEpoch,
  };
}

export function cloneRuntimeMode(state) {
  const base = state && typeof state === "object" ? state : buildDefaultRuntimeMode("cloud");
  const caps = base.hostCapabilities && typeof base.hostCapabilities === "object" ? base.hostCapabilities : {};
  const modeBootId = isValidModeBootId(base.modeBootId) ? base.modeBootId.trim() : randomUUID();
  const modeEpoch = isValidModeEpoch(base.modeEpoch) ? base.modeEpoch : 0;
  return {
    hostMode: base.hostMode === "hybrid" ? "hybrid" : "cloud",
    embeddedChat: base.embeddedChat === "hidden" ? "hidden" : "visible",
    compactBar: Boolean(base.compactBar),
    chatPersistPolicy: base.chatPersistPolicy === "memory-only" ? "memory-only" : "default",
    hostCapabilities: {
      modelInject: Boolean(caps.modelInject),
      nativeNotify: Boolean(caps.nativeNotify),
    },
    scopedHostKeyFence: true,
    monotonicRevokeWatermarks: true,
    modeBootId,
    modeEpoch,
  };
}

export function resolveInitialRuntimeMode(env = process.env) {
  const raw = String(env?.CLOUDDIVE_HOST_MODE ?? "").trim().toLowerCase();
  const bootOpts = { modeBootId: randomUUID(), modeEpoch: 0 };
  if (!raw) {
    return { runtimeMode: buildDefaultRuntimeMode("cloud", bootOpts), warning: "" };
  }
  if (raw === "cloud" || raw === "hybrid") {
    return { runtimeMode: buildDefaultRuntimeMode(raw, bootOpts), warning: "" };
  }
  return {
    runtimeMode: buildDefaultRuntimeMode("cloud", bootOpts),
    warning: `Invalid CLOUDDIVE_HOST_MODE='${raw}'; falling back to 'cloud'. Allowed: cloud, hybrid.`,
  };
}

export function hasRuntimeModeFields(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (Object.prototype.hasOwnProperty.call(body, "runtimeMode")) {
    return true;
  }
  return RUNTIME_MODE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body, k));
}

export function checkRuntimeModePreconditions(
  current,
  rawBody,
  { requireVersion = false, requireHybridMemoryOnly = false } = {},
) {
  const cur = cloneRuntimeMode(current);
  const body = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? rawBody : {};
  const nested =
    body.runtimeMode && typeof body.runtimeMode === "object" && !Array.isArray(body.runtimeMode)
      ? body.runtimeMode
      : null;

  const conflict = (error) => ({
    ok: false,
    statusCode: 409,
    code: "MODE_EPOCH_CONFLICT",
    error,
    runtimeMode: cur,
  });

  if (requireHybridMemoryOnly && !isHybridMemoryOnlyMode(cur)) {
    return conflict(
      `Host-managed config requires hybrid + memory-only mode (current: hostMode=${cur.hostMode}, chatPersistPolicy=${cur.chatPersistPolicy}).`,
    );
  }

  const readField = (key) => {
    const inTop = hasOwn(body, key);
    const inNested = Boolean(nested && hasOwn(nested, key));
    if (!inTop && !inNested) return { present: false, value: undefined };
    if (inTop && inNested && body[key] !== nested[key]) {
      return { present: true, conflicted: true, value: body[key] };
    }
    return { present: true, conflicted: false, value: inTop ? body[key] : nested[key] };
  };

  const bootField = readField("expectedBootId");
  const epochField = readField("expectedModeEpoch");
  const hostField = readField("expectedHostMode");

  if (bootField.conflicted || epochField.conflicted || hostField.conflicted) {
    return conflict("Conflicting mode precondition values between top-level body and runtimeMode.");
  }

  if (requireVersion) {
    if (!bootField.present || !epochField.present) {
      return conflict("Host-managed config injection requires both expectedBootId and expectedModeEpoch.");
    }
  }

  if (bootField.present) {
    if (!isValidModeBootId(bootField.value) || bootField.value.trim() !== cur.modeBootId) {
      return conflict(`Runtime modeBootId mismatch (expected '${String(bootField.value ?? "")}', current '${cur.modeBootId}').`);
    }
  }

  if (epochField.present) {
    if (!isValidModeEpoch(epochField.value) || epochField.value !== cur.modeEpoch) {
      return conflict(`Runtime modeEpoch mismatch (expected ${String(epochField.value)}, current ${cur.modeEpoch}).`);
    }
  }

  if (hostField.present) {
    const wantHost = typeof hostField.value === "string" ? hostField.value.trim().toLowerCase() : "";
    if (!VALID_HOST_MODES.includes(wantHost) || wantHost !== cur.hostMode) {
      return conflict(`Runtime hostMode mismatch (expected '${String(hostField.value ?? "")}', current '${cur.hostMode}').`);
    }
  }

  return { ok: true, runtimeMode: cur };
}

function hasNestedModePreconditionFields(rawBody) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return false;
  const nestedPreconditionKeys = new Set(["expectedBootId", "expectedModeEpoch", "expectedHostMode", "managedByHost"]);
  const expectedAliasKeys = new Set(["bootId", "modeBootId", "modeEpoch", "epoch", "hostMode"]);
  const seen = new Set();
  const walk = (obj, depth, insideExpected) => {
    if (!obj || typeof obj !== "object") return false;
    if (depth > 8) return true;
    if (seen.has(obj)) return false;
    seen.add(obj);
    if (Array.isArray(obj)) {
      return obj.some((item) => walk(item, depth + 1, insideExpected));
    }
    for (const [k, v] of Object.entries(obj)) {
      if (depth > 0 && nestedPreconditionKeys.has(k)) return true;
      if (k === "expected" && v && typeof v === "object") return true;
      if (insideExpected && expectedAliasKeys.has(k)) return true;
      if (v && typeof v === "object") {
        if (walk(v, depth + 1, insideExpected || k === "expected")) return true;
      }
    }
    return false;
  };
  return walk(rawBody, 0, false);
}

function findReadonlyModeVersionField(rawBody) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return "";
  const readonlySet = new Set(VERSION_READONLY_KEYS);
  const seen = new Set();
  const walk = (obj, depth) => {
    if (!obj || typeof obj !== "object") return "";
    if (depth > 8) return "";
    if (seen.has(obj)) return "";
    seen.add(obj);
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const hit = walk(item, depth + 1);
        if (hit) return hit;
      }
      return "";
    }
    for (const [k, v] of Object.entries(obj)) {
      if (readonlySet.has(k)) return k;
      if (v && typeof v === "object") {
        const hit = walk(v, depth + 1);
        if (hit) return hit;
      }
    }
    return "";
  };
  return walk(rawBody, 0);
}

function hasInvalidNestedHostCapabilities(rawBody) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return false;
  const seen = new Set();
  const walk = (obj, depth) => {
    if (!obj || typeof obj !== "object") return false;
    if (depth > 8) return false;
    if (seen.has(obj)) return false;
    seen.add(obj);
    if (Array.isArray(obj)) {
      return obj.some((item) => walk(item, depth + 1));
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "hostCapabilities") {
        if (!v || typeof v !== "object" || Array.isArray(v)) return true;
      }
      if (v && typeof v === "object") {
        if (walk(v, depth + 1)) return true;
      }
    }
    return false;
  };
  return walk(rawBody, 0);
}

export function applyRuntimeModePatch(current, rawBody) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { ok: false, statusCode: 400, code: "INVALID_ARGUMENT", error: "Request body must be a JSON object." };
  }
  if (hasNestedModePreconditionFields(rawBody)) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_NESTED_PRECONDITION",
      error: "Mode preconditions (expectedBootId, expectedModeEpoch, expectedHostMode) must be top-level fields, not nested under 'runtimeMode' or 'expected', and nesting depth must not exceed 8.",
    };
  }

  // Recursively inspect ALL levels of rawBody BEFORE merging `{ ...nested, ...rawBody }`
  // so an outer empty `hostCapabilities: {}` can never mask a forged inner `runtimeMode.hostCapabilities` field.
  const forgedReadonlyKey = findReadonlyModeVersionField(rawBody);
  if (forgedReadonlyKey) {
    return {
      ok: false,
      statusCode: 400,
      code: "MODE_VERSION_READONLY",
      error: `Field '${forgedReadonlyKey}' is server-managed and cannot be specified by clients; use expectedBootId/expectedModeEpoch preconditions instead.`,
    };
  }
  if (hasInvalidNestedHostCapabilities(rawBody)) {
    return { ok: false, statusCode: 400, code: "INVALID_ARGUMENT", error: "hostCapabilities must be a JSON object." };
  }

  const nested =
    rawBody.runtimeMode && typeof rawBody.runtimeMode === "object" && !Array.isArray(rawBody.runtimeMode)
      ? rawBody.runtimeMode
      : null;

  const prev = cloneRuntimeMode(current);
  const preCheck = checkRuntimeModePreconditions(prev, rawBody);
  if (!preCheck.ok) {
    return preCheck;
  }

  const patch = nested ? { ...nested, ...rawBody } : { ...rawBody };
  delete patch.runtimeMode;
  delete patch.expectedBootId;
  delete patch.expectedModeEpoch;
  delete patch.expectedHostMode;

  let next = cloneRuntimeMode(prev);

  const hasHostMode = Object.prototype.hasOwnProperty.call(patch, "hostMode");
  const hasEmbeddedChat = Object.prototype.hasOwnProperty.call(patch, "embeddedChat");
  const hasCompactBar = Object.prototype.hasOwnProperty.call(patch, "compactBar");
  const hasChatPersistPolicy = Object.prototype.hasOwnProperty.call(patch, "chatPersistPolicy");
  const hasHostCapabilities = Object.prototype.hasOwnProperty.call(patch, "hostCapabilities");

  if (!hasHostMode && !hasEmbeddedChat && !hasCompactBar && !hasChatPersistPolicy && !hasHostCapabilities) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_ARGUMENT",
      error: "Pass at least one of: hostMode, embeddedChat, compactBar, chatPersistPolicy, hostCapabilities.",
    };
  }

  if (hasHostMode) {
    const val = String(patch.hostMode ?? "").trim().toLowerCase();
    if (!VALID_HOST_MODES.includes(val)) {
      return { ok: false, statusCode: 400, code: "INVALID_ARGUMENT", error: "hostMode must be 'cloud' or 'hybrid'." };
    }
    if (val === "cloud") {
      // Switching back to pure cloud restores defaults while strictly preserving server modeBootId & modeEpoch.
      next = buildDefaultRuntimeMode("cloud", { modeBootId: prev.modeBootId, modeEpoch: prev.modeEpoch });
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
      return { ok: false, statusCode: 400, code: "INVALID_ARGUMENT", error: "embeddedChat must be 'visible' or 'hidden'." };
    }
    next.embeddedChat = val;
  }

  if (hasCompactBar) {
    const parsed = parseStrictBool(patch.compactBar);
    if (parsed === null) {
      return { ok: false, statusCode: 400, code: "INVALID_ARGUMENT", error: "compactBar must be true or false." };
    }
    next.compactBar = parsed;
  }

  if (hasChatPersistPolicy) {
    const val = String(patch.chatPersistPolicy ?? "").trim().toLowerCase();
    if (!VALID_CHAT_PERSIST_POLICIES.includes(val)) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_ARGUMENT",
        error: "chatPersistPolicy must be 'default' or 'memory-only'.",
      };
    }
    next.chatPersistPolicy = val;
  }

  if (hasHostCapabilities) {
    const caps = patch.hostCapabilities;
    if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
      return { ok: false, statusCode: 400, code: "INVALID_ARGUMENT", error: "hostCapabilities must be a JSON object." };
    }
    if (
      Object.prototype.hasOwnProperty.call(caps, "scopedHostKeyFence") ||
      Object.prototype.hasOwnProperty.call(caps, "monotonicRevokeWatermarks")
    ) {
      const badCap = Object.prototype.hasOwnProperty.call(caps, "scopedHostKeyFence")
        ? "scopedHostKeyFence"
        : "monotonicRevokeWatermarks";
      return {
        ok: false,
        statusCode: 400,
        code: "MODE_VERSION_READONLY",
        error: `Field '${badCap}' is server-managed and cannot be specified by clients.`,
      };
    }
    const mergedCaps = { ...next.hostCapabilities };
    if (Object.prototype.hasOwnProperty.call(caps, "modelInject")) {
      const parsed = parseStrictBool(caps.modelInject);
      if (parsed === null) {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_ARGUMENT",
          error: "hostCapabilities.modelInject must be true or false.",
        };
      }
      mergedCaps.modelInject = parsed;
    }
    if (Object.prototype.hasOwnProperty.call(caps, "nativeNotify")) {
      const parsed = parseStrictBool(caps.nativeNotify);
      if (parsed === null) {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_ARGUMENT",
          error: "hostCapabilities.nativeNotify must be true or false.",
        };
      }
      mergedCaps.nativeNotify = parsed;
    }
    next.hostCapabilities = mergedCaps;
  }

  const exitedHybridMemoryOnly = isHybridMemoryOnlyMode(prev) && !isHybridMemoryOnlyMode(next);
  const changed = JSON.stringify(prev) !== JSON.stringify(next);
  if (changed || exitedHybridMemoryOnly) {
    next.modeEpoch = nextRuntimeModeEpoch(prev.modeEpoch);
  }
  return { ok: true, changed, exitedHybridMemoryOnly, runtimeMode: next };
}
