#!/usr/bin/env node
// Unit & integration tests for CloudDive build-info version injection:
//   1. runtime/build-info.mjs CLOUDDIVE_VERSION matches cli/clouddive VERSION (single source of truth)
//   2. Sanitization, build-info.json writing & reading, short SHA formatting, zero secret acceptance
//   3. /health, /status, /viewer/state expose version, imageSha, builtAt from build-info.json
//   4. Dockerfile, .cnb.yml, and .github/workflows/build-image.yml pass and verify build args

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLOUDDIVE_VERSION,
  DEFAULT_IMAGE_SHA,
  formatShortSha,
  resolveBuildInfo,
  sanitizeBuiltAt,
  sanitizeImageSha,
  sanitizeVersion,
  writeBuildInfoFile,
} from "../runtime/build-info.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUILD_INFO_SCRIPT = join(ROOT, "runtime", "build-info.mjs");
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const CLI_SCRIPT = join(ROOT, "cli", "clouddive");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-build-info-"));

try {
  // 1. Single source of truth: root VERSION === runtime/build-info.mjs CLOUDDIVE_VERSION === cli/clouddive VERSION
  const rootVersion = readFileSync(join(ROOT, "VERSION"), "utf8").trim();
  assert.match(rootVersion, /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/, "Root VERSION must be valid semver");
  const cliSrc = readFileSync(CLI_SCRIPT, "utf8");
  const verMatch = cliSrc.match(/^VERSION\s*=\s*"([^"]+)"/m);
  assert.ok(verMatch, "Could not find VERSION in cli/clouddive");
  assert.equal(
    CLOUDDIVE_VERSION,
    rootVersion,
    `Version drift between root VERSION (${rootVersion}) and runtime/build-info.mjs (${CLOUDDIVE_VERSION})`,
  );
  assert.equal(
    CLOUDDIVE_VERSION,
    verMatch[1],
    `Version drift between runtime/build-info.mjs (${CLOUDDIVE_VERSION}) and cli/clouddive (${verMatch[1]})`,
  );
  const syncCheck = spawnSync(process.execPath, [join(ROOT, "scripts", "sync-version.mjs"), "--check"], {
    encoding: "utf8",
  });
  assert.equal(syncCheck.status, 0, `scripts/sync-version.mjs --check failed: ${syncCheck.stderr}`);

  // 2. Sanitization and formatting helpers
  assert.equal(sanitizeVersion("1.2.3"), "1.2.3");
  assert.equal(sanitizeVersion("v1.2.3-rc.1"), "1.2.3-rc.1");
  assert.equal(sanitizeVersion("bad;rm -rf /"), "");
  assert.equal(sanitizeImageSha("abcdef1234567890abcdef1234567890abcdef12"), "abcdef1234567890abcdef1234567890abcdef12");
  assert.equal(sanitizeImageSha("sha with spaces"), "");
  assert.equal(sanitizeBuiltAt("2026-12-21T06:00:00Z"), "2026-12-21T06:00:00Z");
  assert.equal(sanitizeBuiltAt("not-a-timestamp;id"), "");
  assert.equal(formatShortSha("abcdef1234567890abcdef1234567890abcdef12"), "abcdef12");
  assert.equal(formatShortSha("dev"), "dev");

  // 3. writeBuildInfoFile + CLI --write + resolveBuildInfo precedence
  const infoFile = join(tmpRoot, "build-info.json");
  const written = writeBuildInfoFile(infoFile, {
    env: {
      CLOUDDIVE_VERSION: "",
      CLOUDDIVE_IMAGE_SHA: "deadbeef1234567890cafebabe1234567890abcd",
      CLOUDDIVE_BUILT_AT: "2026-12-21T06:15:00Z",
    },
  });
  assert.deepEqual(written, {
    version: CLOUDDIVE_VERSION,
    imageSha: "deadbeef1234567890cafebabe1234567890abcd",
    builtAt: "2026-12-21T06:15:00Z",
  });

  const resolvedFromFile = resolveBuildInfo({ filePath: infoFile, env: {} });
  assert.deepEqual(resolvedFromFile, written);

  const cliOutPath = join(tmpRoot, "cli-build-info.json");
  const cliWrite = spawnSync(process.execPath, [BUILD_INFO_SCRIPT, "--write", cliOutPath], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_VERSION: "1.0.0",
      CLOUDDIVE_IMAGE_SHA: "1234abcd99990000",
      CLOUDDIVE_BUILT_AT: "2026-12-21T07:00:00Z",
      CLOUDDIVE_API_TOKEN: "must-never-appear-in-build-info-json",
    },
    encoding: "utf8",
  });
  assert.equal(cliWrite.status, 0, cliWrite.stderr);
  const rawCliFile = readFileSync(cliOutPath, "utf8");
  assert.equal(rawCliFile.includes("must-never-appear"), false);
  assert.deepEqual(JSON.parse(rawCliFile), {
    version: "1.0.0",
    imageSha: "1234abcd99990000",
    builtAt: "2026-12-21T07:00:00Z",
  });

  // Fallback when build-info.json does not exist
  const fallback = resolveBuildInfo({ filePath: join(tmpRoot, "missing.json"), env: {} });
  assert.deepEqual(fallback, { version: CLOUDDIVE_VERSION, imageSha: DEFAULT_IMAGE_SHA, builtAt: "" });

  // 4. Live server.mjs exposes version, imageSha, builtAt on /health, /status, /viewer/state
  const stateDir = join(tmpRoot, "state");
  const runDir = join(tmpRoot, "run");
  const workDir = join(tmpRoot, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const apiToken = "build-info-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmpRoot,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_BUILD_INFO_PATH: infoFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: `Bearer ${apiToken}` };
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.version, CLOUDDIVE_VERSION);
    assert.equal(health.imageSha, "deadbeef1234567890cafebabe1234567890abcd");
    assert.equal(health.builtAt, "2026-12-21T06:15:00Z");

    const status = await fetch(`${base}/status`, { headers: auth }).then((r) => r.json());
    assert.equal(status.version, CLOUDDIVE_VERSION);
    assert.equal(status.imageSha, "deadbeef1234567890cafebabe1234567890abcd");
    assert.equal(status.builtAt, "2026-12-21T06:15:00Z");

    const viewerState = await fetch(`${base}/viewer/state`, { headers: auth }).then((r) => r.json());
    assert.equal(viewerState.version, CLOUDDIVE_VERSION);
    assert.equal(viewerState.imageSha, "deadbeef1234567890cafebabe1234567890abcd");
    assert.equal(viewerState.builtAt, "2026-12-21T06:15:00Z");
  } finally {
    child.kill("SIGKILL");
  }

  // 5. Dockerfile & CI workflows inject and verify build-info
  const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  assert.ok(dockerfile.includes("ARG CLOUDDIVE_VERSION"));
  assert.ok(dockerfile.includes("ARG CLOUDDIVE_IMAGE_SHA=dev"));
  assert.ok(dockerfile.includes("ARG CLOUDDIVE_BUILT_AT="));
  assert.ok(dockerfile.includes("/opt/clouddive/runtime/build-info.json"));
  assert.ok(dockerfile.includes("node --check /opt/clouddive/runtime/build-info.mjs"));

  const cnbYml = readFileSync(join(ROOT, ".cnb.yml"), "utf8");
  assert.ok(cnbYml.includes("CLOUDDIVE_VERSION="));
  assert.ok(cnbYml.includes("CLOUDDIVE_IMAGE_SHA="));
  assert.ok(cnbYml.includes("CLOUDDIVE_BUILT_AT="));
  assert.ok(cnbYml.includes("tag_push:"));
  assert.ok(cnbYml.includes("/opt/clouddive/runtime/build-info.json"));

  const ghYml = readFileSync(join(ROOT, ".github", "workflows", "build-image.yml"), "utf8");
  assert.ok(ghYml.includes("CLOUDDIVE_VERSION="));
  assert.ok(ghYml.includes("CLOUDDIVE_IMAGE_SHA="));
  assert.ok(ghYml.includes("CLOUDDIVE_BUILT_AT="));
  assert.ok(ghYml.includes("contents: write"));
  assert.ok(ghYml.includes("/opt/clouddive/runtime/build-info.json"));

  // 6. docker-compose.yml quickstart invariants
  const composeYml = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");
  assert.ok(composeYml.includes("ghcr.io/yuwengueen/clouddive:latest"));
  assert.ok(composeYml.includes("docker.cnb.cool/yuwen-gueen/clouddive:latest"));
  assert.ok(composeYml.includes("127.0.0.1:${CLOUDDIVE_PORT:-18866}:18866"));
  assert.ok(composeYml.includes('shm_size: "${CLOUDDIVE_SHM_SIZE:-1gb}"'));
  assert.ok(composeYml.includes('mem_limit: "${CLOUDDIVE_MEM_LIMIT:-4g}"'));
  assert.ok(composeYml.includes('CLOUDDIVE_BACKEND: "docker"'));
  assert.ok(composeYml.includes("CLOUDDIVE_PROFILE"));
  assert.ok(composeYml.includes("CLOUDDIVE_DESKTOP_SLEEP_MS"));
  assert.ok(composeYml.includes("CLOUDDIVE_EPHEMERAL"));
  assert.ok(composeYml.includes("CLOUDDIVE_API_TOKEN"));
  assert.ok(composeYml.includes("clouddive-workspace:/workspace"));
  assert.ok(composeYml.includes("healthcheck:"));

  console.log("PASS test_build_info.mjs (CLI/runtime VERSION parity, build-info.json injection, /health+/status+/viewer/state metadata, Dockerfile & CI + docker-compose audit)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
