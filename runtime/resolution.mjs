#!/usr/bin/env node
// Shared desktop resolution parser and single-source-of-truth helpers for CloudDive runtime.
// Zero external dependencies; usable both as an ESM library (server.mjs, stream.mjs)
// and as a CLI helper invoked by boot.sh / desktop-session.sh (`--resolve [spec]`).

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism, cpus as osCpus } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildPrivilegeDropCommand, parseProfileSetting } from "./desktop-env.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_WIDTH = 1920;
export const DEFAULT_HEIGHT = 1080;
export const DEFAULT_RESOLUTION = `${DEFAULT_WIDTH}x${DEFAULT_HEIGHT}`;

export const MIN_WIDTH = 640;
export const MAX_WIDTH = 3840;
export const MIN_HEIGHT = 480;
export const MAX_HEIGHT = 2160;

export const AUTO_HIGH_CPU_THRESHOLD = 4;
export const AUTO_LOW_WIDTH = 1280;
export const AUTO_LOW_HEIGHT = 800;
export const AUTO_HIGH_WIDTH = 1920;
export const AUTO_HIGH_HEIGHT = 1200;

export const PRESET_RESOLUTIONS = Object.freeze([
  "1280x800",
  "1440x900",
  "1600x900",
  "1920x1080",
  "1920x1200",
  "2560x1440",
]);

export const XTIGERVNC_RANDR_PRESETS = Object.freeze([
  "1280x800",
  "1440x900",
  "1600x900",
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

/**
 * Container-aware effective CPU quota detection.
 * Prefers explicit CLOUDDIVE_CPUS env, then Linux cgroup v2/v1 CPU quota, falling back to OS CPU count.
 */
export function detectEffectiveCpuCount({
  env = process.env,
  cgroupV2Path = "/sys/fs/cgroup/cpu.max",
  cgroupV1QuotaPath = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us",
  cgroupV1PeriodPath = "/sys/fs/cgroup/cpu/cpu.cfs_period_us",
} = {}) {
  const hostCpus = detectCpuCount();
  const envRaw = String(env?.CLOUDDIVE_CPUS ?? "").trim();
  if (/^\d{1,3}$/.test(envRaw)) {
    const n = Number(envRaw);
    if (Number.isInteger(n) && n >= 1 && n <= 128) return n;
  }
  try {
    const v2 = readFileSync(cgroupV2Path, "utf8").trim().split(/\s+/);
    if (v2.length >= 2 && v2[0] !== "max") {
      const quota = Number(v2[0]);
      const period = Number(v2[1]);
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        return Math.max(1, Math.min(hostCpus, Math.ceil(quota / period)));
      }
    }
  } catch {}
  try {
    const quota = Number(readFileSync(cgroupV1QuotaPath, "utf8").trim());
    const period = Number(readFileSync(cgroupV1PeriodPath, "utf8").trim());
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      return Math.max(1, Math.min(hostCpus, Math.ceil(quota / period)));
    }
  } catch {}
  return hostCpus;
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
 * - empty / "default" -> 1280x800 in lite/lowMem mode; otherwise 1920x1080
 * - "auto"            -> <=2 (or <4) CPUs: 1280x800; >=4 CPUs: 1920x1200 (1280x800 in lite/lowMem)
 * - "WxH" (case-ins.) -> validated even integers within 640..3840 x 480..2160
 * - invalid           -> throws when strict=true; otherwise falls back to default with warning
 */
export function parseResolutionSpec(raw, { cpuCount = null, strict = false, lowMem = false, profile = "standard" } = {}) {
  const trimmed = String(raw ?? "").trim();
  const lower = trimmed.toLowerCase();
  const isLowMem = Boolean(lowMem) || String(profile || "").trim().toLowerCase() === "lite";
  const defaultW = isLowMem ? AUTO_LOW_WIDTH : DEFAULT_WIDTH;
  const defaultH = isLowMem ? AUTO_LOW_HEIGHT : DEFAULT_HEIGHT;
  const defaultRes = `${defaultW}x${defaultH}`;

  if (lower === "" || lower === "default") {
    return {
      width: defaultW,
      height: defaultH,
      resolution: defaultRes,
      spec: isLowMem ? "lite" : "default",
      source: isLowMem ? "lite-default" : "default",
      warning: null,
    };
  }

  if (lower === "auto") {
    const parsedCpu = cpuCount === null || cpuCount === undefined ? NaN : Number(cpuCount);
    const effectiveCpus = Number.isInteger(parsedCpu) && parsedCpu >= 1 ? parsedCpu : detectCpuCount();
    const width = isLowMem ? AUTO_LOW_WIDTH : (effectiveCpus >= AUTO_HIGH_CPU_THRESHOLD ? AUTO_HIGH_WIDTH : AUTO_LOW_WIDTH);
    const height = isLowMem ? AUTO_LOW_HEIGHT : (effectiveCpus >= AUTO_HIGH_CPU_THRESHOLD ? AUTO_HIGH_HEIGHT : AUTO_LOW_HEIGHT);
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
    `Invalid resolution '${trimmed}'. Use 'default' (${defaultRes}), 'auto', ` +
    `or an even WxH within ${MIN_WIDTH}..${MAX_WIDTH} x ${MIN_HEIGHT}..${MAX_HEIGHT} ` +
    `(presets: ${PRESET_RESOLUTIONS.join(", ")}).`;
  if (strict) {
    throw new Error(errMsg);
  }
  return {
    width: defaultW,
    height: defaultH,
    resolution: defaultRes,
    spec: isLowMem ? "lite" : "default",
    source: "fallback",
    warning: `${errMsg} Falling back to ${defaultRes}.`,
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

/**
 * Clamp arbitrary viewport dimensions to a legal even desktop resolution within
 * [MIN_WIDTH..MAX_WIDTH] x [MIN_HEIGHT..MAX_HEIGHT].
 */
export function computeViewportFitResolution(viewportW, viewportH) {
  const rawW = Number(viewportW);
  const rawH = Number(viewportH);
  const clampedW = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Number.isFinite(rawW) ? rawW : DEFAULT_WIDTH));
  const clampedH = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Number.isFinite(rawH) ? rawH : DEFAULT_HEIGHT));
  const width = Math.max(MIN_WIDTH, Math.floor(clampedW / 2) * 2);
  const height = Math.max(MIN_HEIGHT, Math.floor(clampedH / 2) * 2);
  return { width, height, resolution: `${width}x${height}` };
}

/**
 * Build deduplicated comma-separated `-RandR` resolution list for Xtigervnc,
 * always including the active boot resolution first plus standard presets.
 */
export function buildRandrModeList(width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT) {
  const seen = new Set();
  const list = [];
  const add = (spec) => {
    const s = String(spec || "").trim().toLowerCase();
    if (!s || seen.has(s)) return;
    seen.add(s);
    list.push(s);
  };
  if (isValidResolution(width, height)) {
    add(`${Math.round(Number(width))}x${Math.round(Number(height))}`);
  }
  for (const preset of XTIGERVNC_RANDR_PRESETS) add(preset);
  return list.join(",");
}

/**
 * Parse `xrandr --query` stdout to extract connected output name, current mode, and available modes.
 */
export function parseXrandrQuery(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  let currentWidth = null;
  let currentHeight = null;
  const outputs = [];
  let activeOutput = null;

  for (const line of lines) {
    const scrMatch = /current\s+(\d+)\s*x\s*(\d+)/i.exec(line);
    if (scrMatch && currentWidth === null) {
      currentWidth = Number(scrMatch[1]);
      currentHeight = Number(scrMatch[2]);
    }
    const outMatch = /^([A-Za-z0-9._-]+)\s+(connected|disconnected)\b(.*)$/.exec(line);
    if (outMatch) {
      const name = outMatch[1];
      const connected = outMatch[2] === "connected";
      const rest = outMatch[3] || "";
      const isPrimary = /\bprimary\b/.test(rest);
      activeOutput = { name, connected, isPrimary, currentMode: null, modes: [] };
      outputs.push(activeOutput);
      continue;
    }
    if (activeOutput && /^\s+\S+/.test(line)) {
      const modeMatch = /^\s+([A-Za-z0-9._x-]+)\s+/.exec(line);
      if (modeMatch) {
        const modeName = modeMatch[1];
        if (!activeOutput.modes.includes(modeName)) {
          activeOutput.modes.push(modeName);
        }
        if (line.includes("*")) {
          activeOutput.currentMode = modeName;
        }
      }
    }
  }

  const chosen =
    outputs.find((o) => o.connected && o.isPrimary) ||
    outputs.find((o) => o.connected) ||
    outputs[0] ||
    null;

  return {
    output: chosen?.name || null,
    currentMode: chosen?.currentMode || null,
    modes: chosen ? [...chosen.modes] : [],
    currentWidth,
    currentHeight,
    outputs,
  };
}

/**
 * Parse `cvt <W> <H> [refresh]` stdout into `{ modeName, args }`.
 */
export function parseCvtModeline(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*Modeline\s+"([^"]+)"\s+(.+)$/i.exec(line.trim());
    if (!m) continue;
    const modeName = m[1].trim();
    const args = m[2].trim().split(/\s+/).filter(Boolean);
    if (modeName && args.length >= 9) {
      return { modeName, args };
    }
  }
  return null;
}

/**
 * Pure-JS CVT reduced-blanking modeline generator used as a zero-dependency fallback
 * when the `cvt` binary is unavailable.
 */
export function buildSyntheticCvtModeline(width, height, refresh = 60) {
  const w = Math.round(Number(width));
  const h = Math.round(Number(height));
  const hz = Math.max(24, Math.min(120, Math.round(Number(refresh) || 60)));
  const hSyncStart = w + 48;
  const hSyncEnd = hSyncStart + 32;
  const hTotal = w + 160;
  const vSyncStart = h + 3;
  const vSyncEnd = vSyncStart + 6;
  const vTotal = h + 30;
  const pclkMhz = ((hTotal * vTotal * hz) / 1_000_000).toFixed(2);
  return {
    modeName: `${w}x${h}_${hz}.00`,
    args: [
      pclkMhz,
      String(w),
      String(hSyncStart),
      String(hSyncEnd),
      String(hTotal),
      String(h),
      String(vSyncStart),
      String(vSyncEnd),
      String(vTotal),
      "+hsync",
      "-vsync",
    ],
  };
}

function findMatchingModeName(modes, width, height) {
  const exact = `${width}x${height}`;
  if (modes.includes(exact)) return exact;
  const prefix = `${exact}_`;
  const prefixed = modes.find((m) => m.startsWith(prefix));
  return prefixed || null;
}

/**
 * Apply a live desktop resolution change on an RANDR-capable X server (Xtigervnc) via `xrandr`.
 * Uses preset modes directly when present, otherwise registers a CVT mode (`--newmode`/`--addmode`/`--mode`)
 * with `--fb` fallback and automatic rollback to the prior mode on failure.
 */
export async function applyXrandrResolution({
  width,
  height,
  display = process.env.DISPLAY || ":99",
  env = process.env,
  xrandrBin = process.env.CLOUDDIVE_XRANDR_BIN || "xrandr",
  cvtBin = process.env.CLOUDDIVE_CVT_BIN || "cvt",
  prevWidth = null,
  prevHeight = null,
  timeoutMs = 8000,
  privilegeDrop = null,
  execRunner = null,
} = {}) {
  if (!isValidResolution(width, height)) {
    throw new Error(`Invalid target resolution ${width}x${height}.`);
  }
  const w = Math.round(Number(width));
  const h = Math.round(Number(height));
  const runEnv = { ...env, DISPLAY: display };

  const runBin = async (bin, args) => {
    const wrapped = buildPrivilegeDropCommand(bin, args, privilegeDrop);
    const effEnv = { ...runEnv, ...wrapped.envOverrides };
    if (execRunner) {
      return execRunner(wrapped.command, wrapped.args, { env: effEnv, timeout: timeoutMs });
    }
    const { stdout, stderr } = await execFileAsync(wrapped.command, wrapped.args, {
      env: effEnv,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return { stdout: String(stdout || ""), stderr: String(stderr || "") };
  };

  const queryRes = await runBin(xrandrBin, ["--query"]);
  const info = parseXrandrQuery(queryRes?.stdout ?? queryRes);
  if (!info.output) {
    throw new Error("xrandr reported no active display output.");
  }

  const output = info.output;
  const prevMode =
    info.currentMode ||
    (isValidResolution(prevWidth, prevHeight) ? findMatchingModeName(info.modes, prevWidth, prevHeight) : null);
  const targetMode = findMatchingModeName(info.modes, w, h);

  const rollback = async () => {
    if (prevMode) {
      await runBin(xrandrBin, ["--output", output, "--mode", prevMode]).catch(() => {});
    } else if (isValidResolution(prevWidth, prevHeight)) {
      await runBin(xrandrBin, ["--fb", `${Math.round(Number(prevWidth))}x${Math.round(Number(prevHeight))}`]).catch(() => {});
    }
  };

  if (targetMode) {
    try {
      await runBin(xrandrBin, ["--output", output, "--mode", targetMode]);
      return { ok: true, output, mode: targetMode, method: "preset", width: w, height: h };
    } catch (err) {
      await rollback();
      throw new Error(`xrandr mode switch to ${targetMode} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Non-preset valid even resolution: try cvt + --newmode/--addmode/--mode, with --fb fallback.
  let modeline = null;
  try {
    const cvtRes = await runBin(cvtBin, [String(w), String(h), "60"]);
    modeline = parseCvtModeline(cvtRes?.stdout ?? cvtRes);
  } catch {
    modeline = null;
  }
  if (!modeline) {
    modeline = buildSyntheticCvtModeline(w, h, 60);
  }

  const modeName = modeline.modeName;
  let customErr = null;
  let stateMutated = false;
  try {
    try {
      await runBin(xrandrBin, ["--newmode", modeName, ...modeline.args]);
    } catch (err) {
      const msg = String(err?.stderr || err?.message || err);
      if (!/already exists|BadName/i.test(msg)) throw err;
    }
    await runBin(xrandrBin, ["--addmode", output, modeName]);
    stateMutated = true;
    await runBin(xrandrBin, ["--output", output, "--mode", modeName]);
    return { ok: true, output, mode: modeName, method: "cvt", width: w, height: h };
  } catch (err) {
    customErr = err;
  }

  try {
    await runBin(xrandrBin, ["--fb", `${w}x${h}`]);
    const verify = await runBin(xrandrBin, ["--query"]);
    const after = parseXrandrQuery(verify?.stdout ?? verify);
    if (after.currentWidth === w && after.currentHeight === h) {
      return { ok: true, output, mode: `${w}x${h}`, method: "fb", width: w, height: h };
    }
    throw new Error(
      `xrandr --fb ${w}x${h} left screen at ${after.currentWidth ?? "?"}x${after.currentHeight ?? "?"}`,
    );
  } catch (fbErr) {
    if (stateMutated) {
      await rollback();
    }
    const detail = customErr instanceof Error ? customErr.message : String(customErr || fbErr);
    throw new Error(`xrandr custom resolution ${w}x${h} failed: ${detail}`);
  }
}

function runCli(argv) {
  let raw = process.env.CLOUDDIVE_RESOLUTION ?? "";
  let cpuCount = null;
  let strict = false;
  let asJson = false;
  let randrList = false;
  const envProf = parseProfileSetting(
    process.env.CLOUDDIVE_PROFILE ?? process.env.DESK_PROFILE,
    process.env.CLOUDDIVE_LOW_MEM ?? process.env.DESK_LOW_MEM,
  );
  let profile = envProf.profile;
  let lowMem = envProf.lowMem;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--resolve") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        raw = argv[++i];
      }
    } else if (arg === "--randr-list") {
      randrList = true;
    } else if (arg === "--cpus" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n >= 1) cpuCount = n;
    } else if (arg === "--profile" && i + 1 < argv.length) {
      const parsedProf = parseProfileSetting(argv[++i], lowMem);
      profile = parsedProf.profile;
      lowMem = parsedProf.lowMem;
    } else if (arg === "--low-mem") {
      lowMem = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      asJson = true;
    } else if (!arg.startsWith("--")) {
      raw = arg;
    }
  }

  try {
    const resolved = parseResolutionSpec(raw, { cpuCount, strict, lowMem, profile });
    if (resolved.warning) {
      console.error(`[clouddive] warning: ${resolved.warning}`);
    }
    if (randrList) {
      process.stdout.write(`${buildRandrModeList(resolved.width, resolved.height)}\n`);
    } else if (asJson) {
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
