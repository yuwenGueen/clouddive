#!/usr/bin/env node
// In-memory control-ownership & lifecycle state machine for CloudDive gateway.
// Completely replaces file-based lock/revision markers with event-driven memory state
// plus an optional read-only Unix Domain Socket query endpoint for automation subprocesses.

import { EventEmitter } from "node:events";
import { chmodSync, chownSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname } from "node:path";

export const HANDOFF_EXIT_CODE = 125;
export const HANDOFF_HTTP_STATUS = 409;

export function createControlHub() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(64);

  let owner = "agent"; // "agent" | "user"
  let revision = 0;
  let lastActivityAt = Date.now();
  let shuttingDown = false;
  let queryServer = null;
  let querySocketPath = null;

  const waiters = new Set();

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
    };
  }

  function getFullSnapshot() {
    return {
      ...getState(),
      waitingCount: waiters.size,
    };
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

  function setOwner(nextOwner, explicitRevision = undefined) {
    if (nextOwner !== "agent" && nextOwner !== "user") {
      throw new Error("Control owner must be 'agent' or 'user'.");
    }
    const prevOwner = owner;
    const prevRevision = revision;

    if (typeof explicitRevision === "number" && Number.isFinite(explicitRevision)) {
      revision = Math.max(0, Math.floor(explicitRevision));
    } else if (nextOwner === "user" && prevOwner !== "user") {
      revision += 1;
    }
    owner = nextOwner;
    lastActivityAt = Date.now();

    const resumedWaiters = wakeMatchingWaiters();
    emitControl({ resumedWaiters });

    if (owner === "user" && (prevOwner !== "user" || revision !== prevRevision)) {
      emitter.emit("takeover", getState());
    }

    return {
      ok: true,
      ...getFullSnapshot(),
      resumedWaiters,
    };
  }

  function checkAgentAccess(expectedRevision = undefined) {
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
    if (
      expectedRevision !== undefined &&
      expectedRevision !== null &&
      Number.isFinite(Number(expectedRevision)) &&
      Number(expectedRevision) !== snap.revision
    ) {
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

  function getLastActivityAt() {
    return lastActivityAt;
  }

  function getIdleMs(inflightCount = 0) {
    if (inflightCount > 0) return 0;
    return Math.max(0, Date.now() - lastActivityAt);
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
          if (line.startsWith("CHECK ")) {
            const revRaw = line.slice(6).trim();
            const expected = revRaw === "" || revRaw === "null" ? undefined : Number(revRaw);
            response = checkAgentAccess(expected);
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
    setOwner,
    checkAgentAccess,
    waitForState,
    drainWaitersForShutdown,
    setLifecycle,
    getLifecycle,
    touchActivity,
    getLastActivityAt,
    getIdleMs,
    startQuerySocket,
    getQuerySocketPath: () => querySocketPath,
    close,
  };
}
