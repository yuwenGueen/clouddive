#!/usr/bin/env node
// In-memory control-ownership & lifecycle state machine for CloudDive gateway.
// Completely replaces file-based lock/revision markers with event-driven memory state
// plus an optional read-only Unix Domain Socket query endpoint for automation subprocesses.

import { EventEmitter } from "node:events";
import { chmodSync, chownSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname } from "node:path";

import { parseDurationMs } from "./desktop-env.mjs";

export const HANDOFF_EXIT_CODE = 125;
export const HANDOFF_HTTP_STATUS = 409;
export const DEFAULT_AUTO_RETURN_MS = 60_000;
export const MIN_AUTO_RETURN_MS = 5_000;
export const MAX_AUTO_RETURN_MS = 3_600_000;
const DEFAULT_IDLE_RETURN_CHECK_MS = 2_000;

export function parseAutoReturnMs(raw, fallback = DEFAULT_AUTO_RETURN_MS) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "boolean") return raw ? fallback : 0;
  const text = String(raw).trim().toLowerCase();
  if (!text) return fallback;
  if (["0", "off", "false", "no", "none", "disabled"].includes(text)) return 0;
  if (["true", "on", "yes", "default"].includes(text)) return fallback;
  const parsed = parseDurationMs(text);
  if (parsed === null) return fallback;
  if (parsed <= 0) return 0;
  return Math.min(MAX_AUTO_RETURN_MS, Math.max(MIN_AUTO_RETURN_MS, parsed));
}

export function createControlHub({
  env = process.env,
  autoReturnMs: initialAutoReturnMs = undefined,
  idleCheckIntervalMs = DEFAULT_IDLE_RETURN_CHECK_MS,
} = {}) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(64);

  let owner = "agent"; // "agent" | "user"
  let revision = 0;
  let lastActivityAt = Date.now();
  let lastUserInputAt = lastActivityAt;
  let autoReturnMs =
    initialAutoReturnMs !== undefined
      ? parseAutoReturnMs(initialAutoReturnMs, DEFAULT_AUTO_RETURN_MS)
      : parseAutoReturnMs(env?.CLOUDDIVE_AUTO_RETURN_MS, DEFAULT_AUTO_RETURN_MS);
  let lastPositiveAutoReturnMs = autoReturnMs > 0 ? autoReturnMs : DEFAULT_AUTO_RETURN_MS;
  let shuttingDown = false;
  let queryServer = null;
  let querySocketPath = null;
  let idleReturnTimer = null;

  const waiters = new Set();
  const interactiveWaiters = new Set();

  let lifecycle = {
    phase: "running",
    reason: null,
    willShutdown: false,
    message: null,
    archive: null,
    updatedAt: Date.now(),
  };

  function getState() {
    return {
      control: owner,
      userControl: owner === "user",
      revision,
      autoReturnMs,
    };
  }

  function getFullSnapshot() {
    return {
      ...getState(),
      waitingCount: waiters.size,
      interactiveWaitingCount: interactiveWaiters.size,
      interactiveWaiters: [...interactiveWaiters],
    };
  }

  function setInteractiveWaiting(id, active) {
    const key = String(id ?? "").trim();
    if (!key) return interactiveWaiters.size;
    const had = interactiveWaiters.has(key);
    if (active) interactiveWaiters.add(key);
    else interactiveWaiters.delete(key);
    if (had !== interactiveWaiters.has(key)) {
      emitControl();
    }
    return interactiveWaiters.size;
  }

  function getAutoReturnMs() {
    return autoReturnMs;
  }

  function setAutoReturnMs(nextMs) {
    let resolved;
    if (nextMs === false || nextMs === 0) {
      resolved = 0;
    } else if (nextMs === true) {
      resolved = lastPositiveAutoReturnMs;
    } else if (typeof nextMs === "string") {
      const low = nextMs.trim().toLowerCase();
      if (!low) throw new Error("autoReturnMs cannot be empty.");
      if (["0", "off", "false", "no", "none", "disabled"].includes(low)) {
        resolved = 0;
      } else if (["true", "on", "yes", "default"].includes(low)) {
        resolved = lastPositiveAutoReturnMs;
      } else {
        const n = Number(low);
        if (!Number.isFinite(n) || n < 0) {
          throw new Error("autoReturnMs must be 0 or a positive number of milliseconds.");
        }
        resolved = n === 0 ? 0 : Math.min(MAX_AUTO_RETURN_MS, Math.max(MIN_AUTO_RETURN_MS, Math.floor(n)));
      }
    } else if (typeof nextMs === "number") {
      if (!Number.isFinite(nextMs) || nextMs < 0) {
        throw new Error("autoReturnMs must be 0 or a positive number of milliseconds.");
      }
      resolved = nextMs === 0 ? 0 : Math.min(MAX_AUTO_RETURN_MS, Math.max(MIN_AUTO_RETURN_MS, Math.floor(nextMs)));
    } else {
      throw new Error("autoReturnMs must be 0, boolean, or a positive number of milliseconds.");
    }

    const wasDisabled = autoReturnMs <= 0;
    autoReturnMs = resolved;
    if (autoReturnMs > 0) {
      lastPositiveAutoReturnMs = autoReturnMs;
      if (wasDisabled && owner === "user") {
        lastUserInputAt = Date.now();
      }
    }
    return autoReturnMs;
  }

  function emitControl(extra = {}) {
    emitter.emit("control", {
      ...getFullSnapshot(),
      ...extra,
    });
  }

  function matchesWaiter(waiter) {
    if (owner !== waiter.until) return false;
    if (waiter.afterRevision !== null && revision <= waiter.afterRevision) return false;
    return true;
  }

  function settleWaiter(waiter, outcome) {
    if (waiter.done) return false;
    waiter.done = true;
    clearTimeout(waiter.timer);
    if (waiter.onAbort) {
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
    }
    waiters.delete(waiter);
    waiter.resolve({
      ok: true,
      ...outcome,
      elapsedMs: Math.max(0, Date.now() - waiter.startedAt),
    });
    return true;
  }

  function wakeMatchingWaiters() {
    let woken = 0;
    const snap = getState();
    for (const waiter of [...waiters]) {
      if (matchesWaiter(waiter)) {
        if (settleWaiter(waiter, { matched: true, ...snap })) {
          woken += 1;
        }
      }
    }
    return woken;
  }

  function setOwner(nextOwner, explicitRevision = undefined, opts = undefined) {
    if (nextOwner !== "agent" && nextOwner !== "user") {
      throw new Error("Control owner must be 'agent' or 'user'.");
    }
    const prevOwner = owner;
    const prevRevision = revision;
    const now = Date.now();

    if (typeof explicitRevision === "number" && Number.isFinite(explicitRevision)) {
      revision = Math.max(0, Math.floor(explicitRevision));
    } else if (nextOwner === "user" && prevOwner !== "user") {
      revision += 1;
    }
    owner = nextOwner;
    lastActivityAt = now;
    if (nextOwner === "user") {
      lastUserInputAt = now;
    }

    const meta = {};
    if (opts && typeof opts === "object") {
      if (typeof opts.reason === "string" && opts.reason.trim()) {
        meta.reason = opts.reason.trim();
      }
      if (opts.autoTakeover === true) meta.autoTakeover = true;
      if (opts.autoReturned === true) meta.autoReturned = true;
    }

    const resumedWaiters = wakeMatchingWaiters();
    const resumedInteractiveWaiters = nextOwner === "agent" && interactiveWaiters.size > 0
      ? [...interactiveWaiters]
      : [];
    if (resumedInteractiveWaiters.length > 0) {
      interactiveWaiters.clear();
    }
    const eventMeta = {
      previousOwner: prevOwner,
      resumedWaiters,
      ...(resumedInteractiveWaiters.length > 0 ? { resumedInteractiveWaiters } : {}),
      ...meta,
    };
    emitControl(eventMeta);

    if (owner === "user" && (prevOwner !== "user" || revision !== prevRevision)) {
      emitter.emit("takeover", { ...getState(), previousOwner: prevOwner, ...meta });
    }
    if (owner === "agent" && prevOwner === "user") {
      emitter.emit("returned", { ...getFullSnapshot(), ...eventMeta });
    }

    return {
      ok: true,
      ...getFullSnapshot(),
      ...eventMeta,
    };
  }

  function parseStrictRevision(raw) {
    if (typeof raw === "number") {
      return Number.isInteger(raw) && raw >= 0 ? raw : null;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (/^(?:0|[1-9]\d*)$/.test(trimmed)) return Number(trimmed);
    }
    return null;
  }

  function checkAgentAccess(expectedRevision = undefined, { requireRevision = false } = {}) {
    const snap = getState();
    if (snap.userControl) {
      return {
        allowed: false,
        status: HANDOFF_HTTP_STATUS,
        exitCode: HANDOFF_EXIT_CODE,
        handoff: true,
        error: "Desktop is currently under human control.",
        ...snap,
      };
    }
    if (expectedRevision === undefined || expectedRevision === null) {
      if (requireRevision) {
        return {
          allowed: false,
          status: HANDOFF_HTTP_STATUS,
          exitCode: HANDOFF_EXIT_CODE,
          handoff: true,
          error: "Control revision is required for re-verification.",
          ...snap,
        };
      }
      return {
        allowed: true,
        ...snap,
      };
    }
    const parsedRev = parseStrictRevision(expectedRevision);
    if (parsedRev === null) {
      return {
        allowed: false,
        status: HANDOFF_HTTP_STATUS,
        exitCode: HANDOFF_EXIT_CODE,
        handoff: true,
        error: "Invalid control revision for re-verification.",
        ...snap,
      };
    }
    if (parsedRev !== snap.revision) {
      return {
        allowed: false,
        status: HANDOFF_HTTP_STATUS,
        exitCode: HANDOFF_EXIT_CODE,
        handoff: true,
        error: "Control revision mismatch; human takeover occurred.",
        ...snap,
      };
    }
    return {
      allowed: true,
      ...snap,
    };
  }

  function waitForState({ until = "agent", afterRevision = null, timeoutMs = 25_000, signal = null } = {}) {
    const snap = getState();
    if (owner === until && (afterRevision === null || revision > afterRevision)) {
      return Promise.resolve({
        ok: true,
        matched: true,
        ...snap,
        elapsedMs: 0,
      });
    }
    if (shuttingDown) {
      return Promise.resolve({
        ok: true,
        matched: false,
        shuttingDown: true,
        ...snap,
        elapsedMs: 0,
      });
    }

    return new Promise((resolve) => {
      const waiter = {
        until,
        afterRevision,
        startedAt: Date.now(),
        done: false,
        signal,
        onAbort: null,
        timer: null,
        resolve,
      };

      waiter.onAbort = () => {
        if (waiter.done) return;
        waiter.done = true;
        clearTimeout(waiter.timer);
        const removed = waiters.delete(waiter);
        if (removed) emitControl();
        resolve({
          ok: true,
          matched: false,
          aborted: true,
          ...getState(),
          elapsedMs: Math.max(0, Date.now() - waiter.startedAt),
        });
      };

      if (signal) {
        if (signal.aborted) {
          waiter.onAbort();
          return;
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }

      waiter.timer = setTimeout(() => {
        if (settleWaiter(waiter, { matched: false, ...getState() })) {
          emitControl();
        }
      }, timeoutMs);
      waiter.timer.unref?.();

      waiters.add(waiter);
      emitControl();
    });
  }

  function drainWaitersForShutdown() {
    shuttingDown = true;
    let drained = 0;
    const snap = getState();
    for (const waiter of [...waiters]) {
      if (settleWaiter(waiter, { matched: false, shuttingDown: true, ...snap })) {
        drained += 1;
      }
    }
    if (drained > 0) emitControl();
    return drained;
  }

  function setLifecycle(phase, extra = {}) {
    lifecycle = {
      phase: String(phase || "running"),
      reason: extra.reason !== undefined ? extra.reason : lifecycle.reason,
      willShutdown: extra.willShutdown !== undefined ? Boolean(extra.willShutdown) : lifecycle.willShutdown,
      message: extra.message !== undefined ? extra.message : null,
      archive: extra.archive !== undefined ? extra.archive : null,
      ...(extra.archiveSkipped !== undefined ? { archiveSkipped: Boolean(extra.archiveSkipped) } : {}),
      updatedAt: Date.now(),
    };
    emitter.emit("lifecycle", { ...lifecycle });
    return { ...lifecycle };
  }

  function getLifecycle() {
    return { ...lifecycle };
  }

  function touchActivity() {
    lastActivityAt = Date.now();
    return lastActivityAt;
  }

  function touchUserInput(now = Date.now()) {
    const ts = Number(now);
    lastUserInputAt = Number.isFinite(ts) ? ts : Date.now();
    return lastUserInputAt;
  }

  function getLastActivityAt() {
    return lastActivityAt;
  }

  function getLastUserInputAt() {
    return lastUserInputAt;
  }

  function getIdleMs(inflightCount = 0) {
    if (inflightCount > 0) return 0;
    return Math.max(0, Date.now() - lastActivityAt);
  }

  function checkIdleAutoReturn(now = Date.now()) {
    if (shuttingDown) return null;
    if (owner !== "user") return null;
    if (waiters.size > 0 || interactiveWaiters.size > 0) return null;
    if (autoReturnMs <= 0) return null;
    const ts = Number(now);
    const cur = Number.isFinite(ts) ? ts : Date.now();
    if (cur - lastUserInputAt < autoReturnMs) return null;
    return setOwner("agent", undefined, { reason: "idle_auto_return", autoReturned: true });
  }

  const parsedCheckMs = Number(idleCheckIntervalMs);
  if (Number.isFinite(parsedCheckMs) && parsedCheckMs > 0) {
    idleReturnTimer = setInterval(() => {
      if (!shuttingDown) checkIdleAutoReturn();
    }, Math.max(50, Math.floor(parsedCheckMs)));
    idleReturnTimer.unref?.();
  }

  // Optional read-only Unix Domain Socket so subprocesses (automation daemon) can check live control state
  // in sub-millisecond time without relying on disk lock files.
  async function startQuerySocket(sockPath, { uid = null, gid = null } = {}) {
    if (!sockPath) return null;
    if (queryServer) return querySocketPath;

    mkdirSync(dirname(sockPath), { recursive: true, mode: 0o700 });
    try {
      unlinkSync(sockPath);
    } catch {}

    querySocketPath = sockPath;
    const srv = createNetServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let response;
          if (line === "CHECK" || line.startsWith("CHECK ")) {
            const revRaw = line.length > 5 ? line.slice(5).trim() : "";
            response = checkAgentAccess(revRaw === "" ? undefined : revRaw, { requireRevision: true });
          } else {
            response = { ok: true, ...getFullSnapshot() };
          }
          try {
            conn.write(`${JSON.stringify(response)}\n`);
          } catch {}
        }
      });
      conn.on("error", () => {});
    });

    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(sockPath, () => {
        srv.off("error", reject);
        resolve();
      });
    });

    try {
      if (Number.isInteger(uid) && Number.isInteger(gid)) {
        chownSync(sockPath, uid, gid);
      }
      chmodSync(sockPath, 0o600);
    } catch {}

    queryServer = srv;
    return querySocketPath;
  }

  function close() {
    if (idleReturnTimer) {
      clearInterval(idleReturnTimer);
      idleReturnTimer = null;
    }
    drainWaitersForShutdown();
    if (queryServer) {
      const srv = queryServer;
      queryServer = null;
      try { srv.close(); } catch {}
    }
    if (querySocketPath) {
      const p = querySocketPath;
      querySocketPath = null;
      try { unlinkSync(p); } catch {}
    }
  }

  return {
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
    getState,
    getFullSnapshot,
    isUserControl: () => owner === "user",
    waitingCount: () => waiters.size,
    interactiveWaitingCount: () => interactiveWaiters.size,
    setInteractiveWaiting,
    setOwner,
    checkAgentAccess,
    waitForState,
    drainWaitersForShutdown,
    setLifecycle,
    getLifecycle,
    touchActivity,
    touchUserInput,
    getLastActivityAt,
    getLastUserInputAt,
    getIdleMs,
    getAutoReturnMs,
    setAutoReturnMs,
    checkIdleAutoReturn,
    startQuerySocket,
    getQuerySocketPath: () => querySocketPath,
    close,
  };
}
