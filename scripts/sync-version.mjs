#!/usr/bin/env node
// Single-source core version sync & parity check anchored on root VERSION.
// Keeps cli/clouddive (VERSION), runtime/build-info.mjs (CLOUDDIVE_VERSION),
// and server.json (version) strictly aligned without touching independent plugin versions.
//
// Usage:
//   node scripts/sync-version.mjs          # sync core files from root VERSION
//   node scripts/sync-version.mjs --check  # verify parity without writing (exits 1 if drifted)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const CHECK_ONLY = process.argv.includes("--check");
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

const TARGETS = [
  {
    rel: "cli/clouddive",
    pattern: /^(VERSION\s*=\s*")([^"]+)(")$/m,
    replace: (ver) => `$1${ver}$3`,
  },
  {
    rel: "runtime/build-info.mjs",
    pattern: /^(export const CLOUDDIVE_VERSION\s*=\s*")([^"]+)(";)$/m,
    replace: (ver) => `$1${ver}$3`,
  },
  {
    rel: "server.json",
    pattern: /^(\s{2}"version"\s*:\s*")([^"]+)(")/m,
    replace: (ver) => `$1${ver}$3`,
  },
];

function readRootVersion() {
  const versionPath = path.join(REPO_ROOT, "VERSION");
  if (!fs.existsSync(versionPath)) {
    throw new Error(`Missing root VERSION file at ${versionPath}`);
  }
  const raw = fs.readFileSync(versionPath, "utf8").trim();
  if (!SEMVER_RE.test(raw)) {
    throw new Error(`Invalid semver in VERSION: '${raw}' (expected X.Y.Z)`);
  }
  return raw;
}

function main() {
  const targetVersion = readRootVersion();
  const drifted = [];

  for (const spec of TARGETS) {
    const filePath = path.join(REPO_ROOT, spec.rel);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing target file: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, "utf8");
    const match = content.match(spec.pattern);
    if (!match) {
      throw new Error(`Could not locate version declaration in ${spec.rel}`);
    }
    const current = match[2];
    if (current !== targetVersion) {
      drifted.push(`${spec.rel} (${current} -> ${targetVersion})`);
      if (!CHECK_ONLY) {
        const next = content.replace(spec.pattern, spec.replace(targetVersion));
        fs.writeFileSync(filePath, next, "utf8");
      }
    }
  }

  if (CHECK_ONLY) {
    if (drifted.length > 0) {
      console.error(`Core version drift against VERSION (${targetVersion}):\n  - ${drifted.join("\n  - ")}`);
      console.error("Run: node scripts/sync-version.mjs");
      process.exit(1);
    }
    console.log(`OK: core version files match VERSION (${targetVersion}).`);
    return;
  }

  if (drifted.length === 0) {
    console.log(`Already in sync with VERSION (${targetVersion}).`);
  } else {
    console.log(`Synced ${drifted.length} file(s) to VERSION (${targetVersion}):\n  - ${drifted.join("\n  - ")}`);
  }
}

main();
