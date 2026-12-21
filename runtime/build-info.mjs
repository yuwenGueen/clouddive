#!/usr/bin/env node
// Single source of truth for CloudDive runtime build version metadata.
// Reads build-time metadata from build-info.json (baked by docker/Dockerfile)
// with strict sanitization so secrets can never enter health/status payloads.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CLOUDDIVE_VERSION = "1.0.0";
export const DEFAULT_IMAGE_SHA = "dev";

const RUNTIME_DIR = dirname(fileURLToPath(import.meta.url));
const SAFE_VERSION_RE = /^v?[0-9]+(?:\.[0-9]+){1,3}(?:[-+][A-Za-z0-9._-]+)?$/;
const SAFE_SHA_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_BUILT_AT_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)?$/;

export function sanitizeVersion(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/^v(?=[0-9])/, "");
  if (!trimmed || trimmed.length > 40) return "";
  return SAFE_VERSION_RE.test(trimmed) ? trimmed : "";
}

export function sanitizeImageSha(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return "";
  return SAFE_SHA_RE.test(trimmed) ? trimmed : "";
}

export function sanitizeBuiltAt(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 40) return "";
  return SAFE_BUILT_AT_RE.test(trimmed) ? trimmed : "";
}

export function formatShortSha(sha) {
  const clean = sanitizeImageSha(sha);
  if (!clean) return DEFAULT_IMAGE_SHA;
  if (/^[0-9a-fA-F]{12,64}$/.test(clean)) return clean.slice(0, 8);
  return clean;
}

export function resolveBuildInfo({
  runtimeDir = RUNTIME_DIR,
  env = process.env,
  filePath = "",
} = {}) {
  const targetPath =
    (typeof filePath === "string" && filePath.trim()) ||
    (typeof env?.CLOUDDIVE_BUILD_INFO_PATH === "string" && env.CLOUDDIVE_BUILD_INFO_PATH.trim()) ||
    join(runtimeDir || RUNTIME_DIR, "build-info.json");

  let fileData = {};
  if (targetPath && existsSync(targetPath)) {
    try {
      const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fileData = parsed;
      }
    } catch {}
  }

  const version =
    sanitizeVersion(env?.CLOUDDIVE_VERSION) ||
    sanitizeVersion(fileData.version) ||
    CLOUDDIVE_VERSION;
  const imageSha =
    sanitizeImageSha(env?.CLOUDDIVE_IMAGE_SHA) ||
    sanitizeImageSha(fileData.imageSha) ||
    DEFAULT_IMAGE_SHA;
  const builtAt =
    sanitizeBuiltAt(env?.CLOUDDIVE_BUILT_AT) ||
    sanitizeBuiltAt(fileData.builtAt) ||
    "";

  return Object.freeze({ version, imageSha, builtAt });
}

export function writeBuildInfoFile(outPath, { env = process.env } = {}) {
  const info = {
    version: sanitizeVersion(env?.CLOUDDIVE_VERSION) || CLOUDDIVE_VERSION,
    imageSha: sanitizeImageSha(env?.CLOUDDIVE_IMAGE_SHA) || DEFAULT_IMAGE_SHA,
    builtAt: sanitizeBuiltAt(env?.CLOUDDIVE_BUILT_AT) || "",
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(info, null, 2)}\n`, "utf8");
  return info;
}

function runCli(argv) {
  if (argv[0] === "--write") {
    const outPath = argv[1] || join(RUNTIME_DIR, "build-info.json");
    const info = writeBuildInfoFile(outPath, { env: process.env });
    process.stdout.write(`${JSON.stringify(info)}\n`);
    return;
  }
  if (argv[0] === "--json" || argv.length === 0) {
    process.stdout.write(`${JSON.stringify(resolveBuildInfo({ runtimeDir: RUNTIME_DIR, env: process.env }))}\n`);
    return;
  }
  console.error("Usage: build-info.mjs [--json | --write <path>]");
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli(process.argv.slice(2));
}
