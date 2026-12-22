#!/usr/bin/env node
// Line-delimited JSON-RPC 2.0 client over Unix Domain Socket for CloudDive automation daemon.
// Zero local TCP ports, zero custom HTTP proxy headers.

import { createConnection } from "node:net";

export function createAutomationClient({ socketPath, defaultTimeoutMs = 90_000 } = {}) {
  let reqSeq = 0;

  function call(method, params = {}, { timeoutMs = defaultTimeoutMs, signal = null } = {}) {
    if (signal?.aborted) {
      const abortErr = new Error(`Automation RPC '${method}' aborted.`);
      abortErr.name = "AbortError";
      return Promise.reject(abortErr);
    }
    const id = ++reqSeq;
    const wire = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    return new Promise((resolve, reject) => {
      const sock = createConnection({ path: socketPath });
      let settled = false;
      let buffer = "";

      const onAbort = () => {
        const abortErr = new Error(`Automation RPC '${method}' aborted.`);
        abortErr.name = "AbortError";
        finish(abortErr);
      };

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
        }
        try { sock.destroy(); } catch {}
        if (err) reject(err);
        else resolve(value);
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        finish(new Error(`Automation RPC '${method}' timed out after ${timeoutMs}ms`));
      }, Math.max(500, timeoutMs));
      timer.unref?.();

      sock.setEncoding("utf8");
      sock.once("error", (err) => finish(err));
      sock.once("connect", () => {
        sock.write(wire);
      });

      sock.on("data", (chunk) => {
        buffer += chunk;
        const nl = buffer.indexOf("\n");
        if (nl < 0) return;
        const line = buffer.slice(0, nl).trim();
        if (!line) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          finish(new Error(`Invalid JSON-RPC response from daemon: ${err.message}`));
          return;
        }
        if (msg.error) {
          const e = new Error(msg.error.message || "Automation RPC error");
          e.rpcCode = msg.error.code;
          e.rpcData = msg.error.data;
          finish(e);
          return;
        }
        finish(null, msg.result);
      });

      sock.once("close", () => {
        if (!settled) {
          finish(new Error(`Automation daemon closed socket before replying to '${method}'`));
        }
      });
    });
  }

  async function ping(timeoutMs = 1500) {
    try {
      const res = await call("system.ping", {}, { timeoutMs });
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  return {
    socketPath,
    call,
    ping,
  };
}
