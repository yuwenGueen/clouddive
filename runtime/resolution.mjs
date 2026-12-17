#!/usr/bin/env node
// Shared desktop resolution parser and single-source-of-truth helpers for CloudDive runtime.
// Zero external dependencies; usable both as an ESM library (server.mjs, stream.mjs)
// and as a CLI helper invoked by boot.sh / desktop-session.sh (`--resolve [spec]`).

import { availableParallelism, cpus as osCpus } from "node:os";
import { fileURLToPath } from "node:url";

export const DEFAULT_WIDTH = 1280;
export const DEFAULT_HEIGHT = 800;
export const DEFAULT_RESOLUTION = `${DEFAULT_WIDTH}x${DEFAULT_HEIGHT}`;

export const MIN_WIDTH = 640;
export const MAX_WIDTH = 3840;
export const MIN_HEIGHT = 480;
export const MAX_HEIGHT = 2160;

export const AUTO_HIGH_CPU_THRESHOLD = 4;
export const AUTO_HIGH_WIDTH = 1920;
export const AUTO_HIGH_HEIGHT = 1200;

export const PRESET_RESOLUTIONS = Object.freeze([
  "1280x800",
  "1440x900",
  "1600x1000",
  "1920x1080",
  "1920x1200",
  "2560x1440",
]);

const RESOLUTION_RE = /^(\d{3,4})x(\d{3,4})$/;

export function detectCpuCount() {
  try {
    if (typeof availableParallelism === "function") {
      const n = Number(availableParallelism());
      if (Number.isInteger(n) && n >= 1) return n;
    }
  } catch {}
  try {
    const list = osCpus();
    if (Array.isArray(list) && list.length >= 1) return list.length;
  } catch {}
  return 1;
}

export function isValidResolution(width, height) {
  const w = Number(width);
  const h = Number(height);
  return (
    Number.isInteger(w) &&
    Number.isInteger(h) &&
    w >= MIN_WIDTH &&
    w <= MAX_WIDTH &&
    h >= MIN_HEIGHT &&
    h <= MAX_HEIGHT &&
    w % 2 === 0 &&
    h % 2 === 0
  );
}

/**
 * Resolve a CLOUDDIVE_RESOLUTION spec into concrete even dimensions.
 * - empty / "default" -> 1280x800 (preserves legacy compatibility & 2-core defaults)
 * - "auto"            -> <=2 (or <4) CPUs: 1280x800; >=4 CPUs: 1920x1200
 * - "WxH" (case-ins.) -> validated even integers within 640..3840 x 480..2160
 * - invalid           -> throws when strict=true; otherwise falls back to 1280x800 with warning
 */
export function parseResolutionSpec(raw, { cpuCount = null, strict = false } = {}) {
  const trimmed = String(raw ?? "").trim();
  const lower = trimmed.toLowerCase();

  if (lower === "" || lower === "default") {
    return {
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      resolution: DEFAULT_RESOLUTION,
      spec: "default",
      source: "default",
      warning: null,
    };
  }

  if (lower === "auto") {
    const parsedCpu = cpuCount === null || cpuCount === undefined ? NaN : Number(cpuCount);
    const effectiveCpus = Number.isInteger(parsedCpu) && parsedCpu >= 1 ? parsedCpu : detectCpuCount();
    const width = effectiveCpus >= AUTO_HIGH_CPU_THRESHOLD ? AUTO_HIGH_WIDTH : DEFAULT_WIDTH;
    const height = effectiveCpus >= AUTO_HIGH_CPU_THRESHOLD ? AUTO_HIGH_HEIGHT : DEFAULT_HEIGHT;
    return {
      width,
      height,
      resolution: `${width}x${height}`,
      spec: "auto",
      source: "auto",
      cpus: effectiveCpus,
      warning: null,
    };
  }

  const match = RESOLUTION_RE.exec(lower);
  if (match) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (isValidResolution(width, height)) {
      return {
        width,
        height,
        resolution: `${width}x${height}`,
        spec: `${width}x${height}`,
        source: "explicit",
        warning: null,
      };
    }
  }

  const errMsg =
    `Invalid resolution '${trimmed}'. Use 'default' (${DEFAULT_RESOLUTION}), 'auto', ` +
    `or an even WxH within ${MIN_WIDTH}..${MAX_WIDTH} x ${MIN_HEIGHT}..${MAX_HEIGHT} ` +
    `(presets: ${PRESET_RESOLUTIONS.join(", ")}).`;
  if (strict) {
    throw new Error(errMsg);
  }
  return {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    resolution: DEFAULT_RESOLUTION,
    spec: "default",
    source: "fallback",
    warning: `${errMsg} Falling back to ${DEFAULT_RESOLUTION}.`,
  };
}

/**
 * Compute proportional even dimensions for lightweight vision frames (max width 640 by default).
 */
export function computeLightFrameSize(width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, maxWidth = 640) {
  const srcW = Number(width) > 0 ? Number(width) : DEFAULT_WIDTH;
  const srcH = Number(height) > 0 ? Number(height) : DEFAULT_HEIGHT;
  const capW = Math.max(64, Math.floor(Number(maxWidth) || 640));
  const outW = Math.max(2, Math.floor(Math.min(capW, srcW) / 2) * 2);
  const outH = Math.max(2, Math.round(((srcH / srcW) * outW) / 2) * 2);
  return { width: outW, height: outH };
}

function runCli(argv) {
  let raw = process.env.CLOUDDIVE_RESOLUTION ?? "";
  let cpuCount = null;
  let strict = false;
  let asJson = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--resolve") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        raw = argv[++i];
      }
    } else if (arg === "--cpus" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n >= 1) cpuCount = n;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      asJson = true;
    } else if (!arg.startsWith("--")) {
      raw = arg;
    }
  }

  try {
    const resolved = parseResolutionSpec(raw, { cpuCount, strict });
    if (resolved.warning) {
      console.error(`[clouddive] warning: ${resolved.warning}`);
    }
    if (asJson) {
      process.stdout.write(`${JSON.stringify(resolved)}\n`);
    } else {
      process.stdout.write(`${resolved.width} ${resolved.height}\n`);
    }
  } catch (err) {
    console.error(`[clouddive] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli(process.argv.slice(2));
}
