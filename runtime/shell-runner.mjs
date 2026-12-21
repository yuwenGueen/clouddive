#!/usr/bin/env node
// Clean-room bounded shell command executor for CloudDive gateway (/exec).
// Uses a fixed-cap circular byte ring buffer and AbortController-based process-group teardown.

import { spawn } from "node:child_process";
import { buildPrivilegeDropCommand } from "./desktop-env.mjs";

const INITIAL_RING_BYTES = 4096;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const PIPE_DRAIN_GRACE_MS = 250;
const KILL_ESCALATE_MS = 180;

export class CircularByteRing {
  #capacity;
  #storage;
  #cursor;
  #stored;
  #discarded;

  constructor(capacity = DEFAULT_MAX_OUTPUT_BYTES) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("CircularByteRing capacity must be a positive integer.");
    }
    this.#capacity = capacity;
    this.#storage = Buffer.alloc(0);
    this.#cursor = 0;
    this.#stored = 0;
    this.#discarded = 0;
  }

  get discardedBytes() {
    return this.#discarded;
  }

  get byteLength() {
    return this.#stored;
  }

  #ensureAllocation(neededBytes) {
    const cap = this.#capacity;
    if (this.#storage.length >= cap) return;
    const target = Math.min(cap, Math.max(INITIAL_RING_BYTES, neededBytes));
    let nextSize = this.#storage.length || INITIAL_RING_BYTES;
    while (nextSize < target && nextSize < cap) {
      nextSize = Math.min(cap, nextSize * 2);
    }
    if (nextSize <= this.#storage.length) return;
    const nextBuf = Buffer.allocUnsafe(nextSize);
    if (this.#stored > 0) {
      this.#linearBytes().copy(nextBuf, 0);
    }
    this.#storage = nextBuf;
    this.#cursor = this.#stored % this.#storage.length;
  }

  #linearBytes() {
    if (this.#stored === 0) return Buffer.alloc(0);
    const len = this.#storage.length;
    if (this.#stored < len && this.#cursor === this.#stored) {
      return this.#storage.subarray(0, this.#stored);
    }
    const start = (this.#cursor - this.#stored + len) % len;
    if (start + this.#stored <= len) {
      return this.#storage.subarray(start, start + this.#stored);
    }
    const firstPart = this.#storage.subarray(start, len);
    const secondPart = this.#storage.subarray(0, this.#stored - firstPart.length);
    return Buffer.concat([firstPart, secondPart], this.#stored);
  }

  append(input) {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
    if (chunk.length === 0) return;

    if (chunk.length >= this.#capacity) {
      this.#discarded += this.#stored + (chunk.length - this.#capacity);
      this.#storage = Buffer.from(chunk.subarray(chunk.length - this.#capacity));
      this.#stored = this.#capacity;
      this.#cursor = 0;
      return;
    }

    if (this.#storage.length < this.#capacity && this.#stored + chunk.length > this.#storage.length) {
      this.#ensureAllocation(this.#stored + chunk.length);
    }

    const len = this.#storage.length;
    const tailRoom = len - this.#cursor;
    if (chunk.length <= tailRoom) {
      chunk.copy(this.#storage, this.#cursor);
    } else {
      chunk.copy(this.#storage, this.#cursor, 0, tailRoom);
      chunk.copy(this.#storage, 0, tailRoom);
    }
    this.#cursor = (this.#cursor + chunk.length) % len;

    const combined = this.#stored + chunk.length;
    if (combined > this.#capacity) {
      this.#discarded += combined - this.#capacity;
      this.#stored = this.#capacity;
    } else {
      this.#stored = combined;
    }
  }

  toBuffer() {
    return Buffer.from(this.#linearBytes());
  }

  toUtf8() {
    const content = this.#linearBytes().toString("utf8");
    if (this.#discarded > 0) {
      return `[output truncated: ${this.#discarded} earlier bytes dropped]\n${content}`;
    }
    return content;
  }
}

function signalProcessGroup(pid, sig) {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {}
  }
}

export function executeShellCommand({
  command,
  cwd = "/workspace",
  env = process.env,
  timeoutMs = 600_000,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  signal = null,
  privilegeDrop = null,
}) {
  const startedAt = Date.now();
  const stdoutRing = new CircularByteRing(maxOutputBytes);
  const stderrRing = new CircularByteRing(maxOutputBytes);
  const wrapped = buildPrivilegeDropCommand("/bin/bash", ["-c", command], privilegeDrop);
  const spawnEnv = { ...env, ...wrapped.envOverrides };

  return new Promise((resolve) => {
    const controller = new AbortController();
    let timedOut = false;
    let abortedExternally = false;
    let settled = false;
    let exitObserved = false;
    let exitCodeValue = null;
    let escalateTimer = null;
    let drainTimer = null;

    const child = spawn(wrapped.command, wrapped.args, {
      cwd,
      env: spawnEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finalize = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(escalateTimer);
      clearTimeout(drainTimer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}

      let stderrText = stderrRing.toUtf8();
      if (timedOut) {
        stderrText += `${stderrText.endsWith("\n") || !stderrText ? "" : "\n"}[command timed out after ${timeoutMs} ms]`;
      } else if (abortedExternally) {
        stderrText += `${stderrText.endsWith("\n") || !stderrText ? "" : "\n"}[command aborted]`;
      }

      resolve({
        exitCode: timedOut ? 124 : abortedExternally ? 130 : (code ?? 1),
        stdout: stdoutRing.toUtf8(),
        stderr: stderrText,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    const killTree = () => {
      signalProcessGroup(child.pid, "SIGTERM");
      escalateTimer = setTimeout(() => {
        signalProcessGroup(child.pid, "SIGKILL");
      }, KILL_ESCALATE_MS);
      escalateTimer.unref?.();
    };

    controller.signal.addEventListener("abort", killTree, { once: true });

    const onExternalAbort = () => {
      abortedExternally = true;
      controller.abort();
    };
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(100, Number(timeoutMs) || 60_000));
    timeoutHandle.unref?.();

    child.stdout?.on("data", (chunk) => stdoutRing.append(chunk));
    child.stderr?.on("data", (chunk) => stderrRing.append(chunk));

    child.on("error", (err) => {
      stderrRing.append(`spawn error: ${err.message}\n`);
      finalize(127);
    });

    child.on("exit", (code) => {
      exitObserved = true;
      exitCodeValue = code ?? 1;
      clearTimeout(escalateTimer);
      // Bound how long lingering background sub-processes can hold stdio open.
      drainTimer = setTimeout(() => finalize(exitCodeValue), PIPE_DRAIN_GRACE_MS);
      drainTimer.unref?.();
    });

    child.on("close", (code) => {
      finalize(exitObserved ? exitCodeValue : (code ?? 1));
    });
  });
}
