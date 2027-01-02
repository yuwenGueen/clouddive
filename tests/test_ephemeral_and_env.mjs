#!/usr/bin/env node
// Unit & integration tests for CloudDive Plan B Phase 1:
//   1. runtime/desktop-env.mjs (ephemeral, hideDock, TZ, LANG, proxy validation & redaction, tint2rc lossless patch)
//   2. runtime/state.py & runtime/endstage-save.sh native CLOUDDIVE_EPHEMERAL=1 skip semantics
//   3. runtime/boot.sh + runtime/server.mjs end-to-end ephemeral boot (requires API token, skips archive/platform tokens,
//      /health + /status + /viewer/state + POST /save skipped + idle skip + zero proxy credential leak)
//   4. docker/Dockerfile clouddive-chrome wrapper & clouddive-boot entrypoint audit

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  applyTint2AutohideFile,
  mergeNoProxy,
  parseAutoOverlaySetting,
  parseEphemeralFlag,
  parseHideDockFlag,
  parseLangConfig,
  parseProxyConfig,
  redactProxyUrl,
  resolveDesktopEnv,
  toPublicDesktopEnvMeta,
  updateTint2AutohideContent,
  validateTimezone,
} from "../runtime/desktop-env.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DESKTOP_ENV_SCRIPT = join(ROOT, "runtime", "desktop-env.mjs");
const BOOT_SCRIPT = join(ROOT, "runtime", "boot.sh");
const ENDSTAGE_SCRIPT = join(ROOT, "runtime", "endstage-save.sh");
const STATE_SCRIPT = join(ROOT, "runtime", "state.py");
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const TINT2_DEFAULT = join(ROOT, "docker", "desktop-defaults", "tint2", "tint2rc");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-planb-p1-"));

try {
  // -------------------------------------------------------------------------
  // 1. Pure desktop-env.mjs validation, normalization, redaction & tint2rc
  // -------------------------------------------------------------------------
  assert.equal(parseEphemeralFlag(undefined), false);
  assert.equal(parseEphemeralFlag("0"), false);
  assert.equal(parseEphemeralFlag("false"), false);
  for (const v of ["1", "true", "TRUE", "yes", "on"]) {
    assert.equal(parseEphemeralFlag(v), true, `ephemeral should be true for ${v}`);
    assert.equal(parseHideDockFlag(v), true, `hideDock should be true for ${v}`);
  }
  assert.equal(parseHideDockFlag("0"), false);
  assert.equal(parseAutoOverlaySetting(undefined).enabled, true);
  assert.equal(parseAutoOverlaySetting("1").enabled, true);
  assert.equal(parseAutoOverlaySetting("on").enabled, true);
  for (const off of ["0", "false", "off", "none", "quiet"]) {
    assert.equal(parseAutoOverlaySetting(off).enabled, false, `autoOverlay should be false for ${off}`);
  }
  assert.equal(parseAutoOverlaySetting("garbage").enabled, true);
  assert.ok(parseAutoOverlaySetting("garbage").warning);

  // Timezone validation
  assert.equal(validateTimezone("Asia/Shanghai").timezone, "Asia/Shanghai");
  assert.equal(validateTimezone("UTC").timezone, "UTC");
  assert.equal(validateTimezone("America/New_York").timezone, "America/New_York");
  assert.equal(validateTimezone("Etc/GMT-8").timezone, "Etc/GMT-8");
  for (const badTz of ["Invalid/Zone", "Asia/Shanghai;id", "../etc/passwd", "$(whoami)", "Asia/Shanghai\nEVIL=1"]) {
    const r = validateTimezone(badTz);
    assert.equal(r.valid, false, `Should reject TZ: ${badTz}`);
    assert.equal(r.timezone, "");
    assert.ok(r.warning);
  }

  // Language normalization
  assert.deepEqual(parseLangConfig("zh_CN.UTF-8"), { desktopLang: "zh_CN.UTF-8", chromeLang: "zh-CN", language: "zh_CN:zh", valid: true, warning: null });
  assert.deepEqual(parseLangConfig("zh-CN"), { desktopLang: "zh_CN.UTF-8", chromeLang: "zh-CN", language: "zh_CN:zh", valid: true, warning: null });
  assert.deepEqual(parseLangConfig("en_US.UTF-8"), { desktopLang: "en_US.UTF-8", chromeLang: "en-US", language: "en_US:en", valid: true, warning: null });
  assert.deepEqual(parseLangConfig("en-US"), { desktopLang: "en_US.UTF-8", chromeLang: "en-US", language: "en_US:en", valid: true, warning: null });
  assert.deepEqual(parseLangConfig("zh-Hans"), { desktopLang: "zh_CN.UTF-8", chromeLang: "zh-CN", language: "zh_CN:zh", valid: true, warning: null });
  assert.deepEqual(parseLangConfig("C.UTF-8"), { desktopLang: "C.UTF-8", chromeLang: "", language: "", valid: true, warning: null });
  for (const badLang of ["zh_CN;id", "--lang=evil", "en_US $(id)", "a".repeat(40)]) {
    const r = parseLangConfig(badLang);
    assert.equal(r.valid, false, `Should reject LANG: ${badLang}`);
    assert.equal(r.desktopLang, "");
  }

  // Keep explicit locale fields separate from the defaults used by the session.
  const defaults = resolveDesktopEnv({});
  assert.equal(defaults.desktopLang, "");
  assert.equal(defaults.chromeLang, "");
  assert.equal(defaults.searchEngineMode, "auto");
  assert.equal(defaults.searchEngine, "google");
  assert.equal(defaults.chromeTranslate, false);
  assert.equal(toPublicDesktopEnvMeta(defaults).lang, "en_US.UTF-8");
  for (const [env, desktop, chrome, language, engine] of [
    [{}, "en_US.UTF-8", "en-US", "en_US:en", "google"],
    [{ CNB_BUILD_ID: "1" }, "zh_CN.UTF-8", "zh-CN", "zh_CN:zh", "baidu"],
    [{ TZ: "Asia/Shanghai" }, "zh_CN.UTF-8", "zh-CN", "zh_CN:zh", "baidu"],
    [{ CODESPACES: "true", CNB_BUILD_ID: "1", TZ: "Asia/Shanghai" }, "en_US.UTF-8", "en-US", "en_US:en", "google"],
    [{ GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: "example.test", TZ: "Asia/Shanghai" }, "en_US.UTF-8", "en-US", "en_US:en", "google"],
    [{ CLOUDDIVE_LANG: "ja", CNB_WORKSPACE: "1" }, "ja_JP.UTF-8", "ja-JP", "ja_JP:ja", "baidu"],
    [{ CLOUDDIVE_LANG: "ko", CLOUDDIVE_BACKEND: "docker" }, "ko_KR.UTF-8", "ko-KR", "ko_KR:ko", "google"],
    [{ CLOUDDIVE_LANG: "fr", CLOUDDIVE_BACKEND: "docker" }, "fr_FR.UTF-8", "fr-FR", "fr_FR:fr", "google"],
    [{ CLOUDDIVE_LANG: "de", CLOUDDIVE_BACKEND: "docker" }, "de_DE.UTF-8", "de-DE", "de_DE:de", "google"],
    [{ CLOUDDIVE_LANG: "es", CLOUDDIVE_BACKEND: "docker" }, "es_ES.UTF-8", "es-ES", "es_ES:es", "google"],
    [{ CLOUDDIVE_LANG: "C.UTF-8", CNB_WORKSPACE: "1" }, "C.UTF-8", "", "", "baidu"],
    [{ CLOUDDIVE_LANG: "zh-Hant", CODESPACES: "true" }, "zh_TW.UTF-8", "zh-TW", "zh_TW:zh", "google"],
  ]) {
    const resolved = resolveDesktopEnv({ LANG: "C.UTF-8", LC_ALL: "C.UTF-8", ...env });
    assert.equal(resolved.effectiveDesktopLang, desktop);
    assert.equal(resolved.effectiveChromeLang, chrome);
    assert.equal(resolved.effectiveLanguage, language);
    assert.equal(resolved.searchEngine, engine);
    assert.equal(resolved.systemLocaleSupported, true);
    assert.equal(resolved.effectiveSystemLang, desktop);
  }
  const rareLocale = resolveDesktopEnv({ CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_LANG: "pt-BR" });
  assert.equal(rareLocale.effectiveDesktopLang, "pt_BR.UTF-8");
  assert.equal(rareLocale.effectiveChromeLang, "pt-BR");
  assert.equal(rareLocale.systemLocaleSupported, false);
  assert.equal(rareLocale.effectiveSystemLang, "C.UTF-8");

  // Proxy validation & strict credential redaction
  const secretPass = "SuperSecretProxyPass9876";
  const httpProxy = parseProxyConfig(`http://alice:${secretPass}@proxy.example.com:8080/`);
  assert.equal(httpProxy.valid, true);
  assert.equal(httpProxy.proxy, `http://alice:${secretPass}@proxy.example.com:8080`);
  assert.equal(httpProxy.proxyConfigured, true);
  assert.equal(httpProxy.proxyRedacted, "http://***@proxy.example.com:8080");
  assert.equal(httpProxy.proxyRedacted.includes(secretPass), false);
  assert.equal(httpProxy.proxyRedacted.includes("alice"), false);

  for (const [raw, expectedRedacted] of [
    ["https://proxy.example.com:8443", "https://proxy.example.com:8443"],
    ["socks5://127.0.0.1:1080", "socks5://127.0.0.1:1080"],
    [`socks5h://bob:${secretPass}@socks.example.com:1080`, "socks5h://***@socks.example.com:1080"],
  ]) {
    const p = parseProxyConfig(raw);
    assert.equal(p.valid, true, raw);
    assert.equal(p.proxyRedacted, expectedRedacted);
    assert.equal(p.proxyRedacted.includes(secretPass), false);
  }
  assert.equal(redactProxyUrl("bad-url"), "[redacted-invalid-proxy]");

  for (const badProxy of [
    `ftp://alice:${secretPass}@proxy.example.com:21`,
    `--proxy-server=http://evil:1234`,
    `http://alice:${secretPass}@proxy.example.com:8080 --no-sandbox`,
    `http://alice:${secretPass}@proxy.example.com:8080/subpath`,
    `http://alice:${secretPass}@proxy.example.com:8080?k=v`,
    `http://proxy.example.com:8080;id`,
  ]) {
    const r = parseProxyConfig(badProxy);
    assert.equal(r.valid, false, `Should reject proxy: ${badProxy}`);
    assert.equal(r.proxyConfigured, false);
    assert.equal(r.proxy, "");
    assert.equal(r.warning.includes(secretPass), false, "Invalid proxy warning must never echo secret password");
  }

  assert.equal(mergeNoProxy("internal.local"), "internal.local,127.0.0.1,localhost,::1");
  assert.equal(mergeNoProxy("localhost,127.0.0.1"), "localhost,127.0.0.1,::1");

  // CLI --json must NEVER leak raw proxy credentials
  const cliJsonRes = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--json"], {
    env: {
      ...process.env,
      CLOUDDIVE_EPHEMERAL: "yes",
      CLOUDDIVE_HIDE_DOCK: "true",
      CLOUDDIVE_TZ: "Asia/Shanghai",
      CLOUDDIVE_LANG: "zh-CN",
      CLOUDDIVE_SEARCH_ENGINE: "Bing",
      CLOUDDIVE_CHROME_TRANSLATE: "on",
      CLOUDDIVE_PROXY: `https://alice:${secretPass}@proxy.example.com:8443`,
    },
    encoding: "utf8",
  });
  assert.equal(cliJsonRes.status, 0, cliJsonRes.stderr);
  assert.equal(cliJsonRes.stdout.includes(secretPass), false, "desktop-env.mjs --json must never leak proxy password");
  const cliMeta = JSON.parse(cliJsonRes.stdout);
  assert.equal(cliMeta.ephemeral, true);
  assert.equal(cliMeta.hideDock, true);
  assert.equal(cliMeta.timezone, "Asia/Shanghai");
  assert.equal(cliMeta.lang, "zh_CN.UTF-8");
  assert.equal(cliMeta.chromeLang, "zh-CN");
  assert.equal(cliMeta.searchEngine, "bing");
  assert.equal(cliMeta.chromeTranslate, true);
  assert.equal(cliMeta.proxyConfigured, true);
  assert.equal(cliMeta.proxyRedacted, "https://***@proxy.example.com:8443");

  // tint2rc lossless update (preserves comments, launchers, colors, and custom lines)
  const tint2Copy = join(tmpRoot, "tint2rc");
  const origTint2 = readFileSync(TINT2_DEFAULT, "utf8");
  writeFileSync(tint2Copy, `${origTint2}\n# custom user comment\n`, "utf8");
  assert.equal(applyTint2AutohideFile(tint2Copy, false), false, "Already autohide = 0 should be unchanged");
  assert.equal(applyTint2AutohideFile(tint2Copy, true), true, "Switching to hideDock=true must update tint2rc");
  const hiddenContent = readFileSync(tint2Copy, "utf8");
  assert.ok(/^autohide = 1$/m.test(hiddenContent));
  assert.ok(hiddenContent.includes("# custom user comment"));
  assert.ok(hiddenContent.includes("launcher_item_app = /usr/local/share/applications/clouddive-chrome.desktop"));
  assert.equal(applyTint2AutohideFile(tint2Copy, false), true, "Switching back to hideDock=false restores autohide = 0");
  assert.ok(/^autohide = 0$/m.test(readFileSync(tint2Copy, "utf8")));
  const appended = updateTint2AutohideContent("panel_items = LTSC\n", true);
  assert.equal(appended.changed, true);
  assert.equal(appended.content, "panel_items = LTSC\nautohide = 1\n");

  // Bash NUL-delimited --session-env parsing handles empty and populated values safely
  const bashParse = spawnSync(
    "bash",
    [
      "-euo",
      "pipefail",
      "-c",
      `
      DESK_HIDE_DOCK=0; DESK_TZ=""; DESK_LANG=""; DESK_PROXY=""
      while IFS= read -r -d '' _k && IFS= read -r -d '' _v; do
        case "$_k" in
          DESK_HIDE_DOCK) DESK_HIDE_DOCK="$_v" ;;
          DESK_TZ) DESK_TZ="$_v" ;;
          DESK_LANG) DESK_LANG="$_v" ;;
          DESK_PROXY) DESK_PROXY="$_v" ;;
        esac
      done < <(node "${DESKTOP_ENV_SCRIPT}" --session-env)
      printf '%s|%s|%s|%s' "$DESK_HIDE_DOCK" "$DESK_TZ" "$DESK_LANG" "$DESK_PROXY"
      `,
    ],
    {
      env: {
        ...process.env,
        CLOUDDIVE_HIDE_DOCK: "1",
        CLOUDDIVE_TZ: "Asia/Tokyo",
        CLOUDDIVE_LANG: "",
        CLOUDDIVE_PROXY: "socks5://127.0.0.1:1080",
      },
      encoding: "utf8",
    },
  );
  assert.equal(bashParse.status, 0, bashParse.stderr);
  assert.equal(bashParse.stdout, "1|Asia/Tokyo||socks5://127.0.0.1:1080");

  // -------------------------------------------------------------------------
  // 2. state.py & endstage-save.sh native CLOUDDIVE_EPHEMERAL=1 behavior
  // -------------------------------------------------------------------------
  const pyStateDir = join(tmpRoot, "py-state");
  const pyWorkDir = join(tmpRoot, "py-work");
  mkdirSync(pyStateDir, { recursive: true });
  mkdirSync(pyWorkDir, { recursive: true });

  const cleanEphemeralEnv = {
    PATH: process.env.PATH,
    HOME: tmpRoot,
    CLOUDDIVE_EPHEMERAL: "1",
    CLOUDDIVE_STATE_DIR: pyStateDir,
    CLOUDDIVE_WORKSPACE: pyWorkDir,
  };
  const stRestore = spawnSync("python3", ["-B", STATE_SCRIPT, "restore"], { env: cleanEphemeralEnv, encoding: "utf8" });
  assert.equal(stRestore.status, 0, stRestore.stderr);
  const stRestoreJson = JSON.parse(stRestore.stdout.trim());
  assert.equal(stRestoreJson.ok, true);
  assert.equal(stRestoreJson.ephemeral, true);
  assert.equal(stRestoreJson.skipped, true);
  assert.equal(stRestoreJson.reason, "ephemeral");
  assert.equal(existsSync(join(pyStateDir, "ready")), true);
  assert.equal(existsSync(join(pyStateDir, "saved-clean")), true);

  const stSave = spawnSync("python3", ["-B", STATE_SCRIPT, "save", "--reason", "manual"], { env: cleanEphemeralEnv, encoding: "utf8" });
  assert.equal(stSave.status, 0, stSave.stderr);
  const stSaveJson = JSON.parse(stSave.stdout.trim());
  assert.deepEqual(stSaveJson, { ok: true, skipped: true, reason: "ephemeral", ephemeral: true });

  // endstage-save.sh skips cleanly even when saved-clean is absent
  rmSync(join(pyStateDir, "saved-clean"), { force: true });
  const endstageRes = spawnSync("bash", [ENDSTAGE_SCRIPT], {
    env: { ...cleanEphemeralEnv, CLOUDDIVE_RUNTIME_DIR: join(ROOT, "runtime") },
    encoding: "utf8",
  });
  assert.equal(endstageRes.status, 0, endstageRes.stderr);
  assert.ok(endstageRes.stdout.includes('"reason":"ephemeral"'), endstageRes.stdout);

  // -------------------------------------------------------------------------
  // 3. boot.sh + server.mjs end-to-end CLOUDDIVE_EPHEMERAL=1 & desktop env test
  // -------------------------------------------------------------------------
  const bootStateDir = join(tmpRoot, "boot-state");
  const bootRunDir = join(tmpRoot, "boot-run");
  const bootWorkDir = join(tmpRoot, "boot-work");
  const bootRuntimeDir = join(tmpRoot, "boot-rt");
  const bootHomeDir = join(tmpRoot, "boot-home");
  const bootFakeBin = join(tmpRoot, "boot-bin");
  mkdirSync(bootStateDir, { recursive: true });
  mkdirSync(bootRunDir, { recursive: true });
  mkdirSync(bootWorkDir, { recursive: true });
  mkdirSync(bootRuntimeDir, { recursive: true });
  mkdirSync(bootHomeDir, { recursive: true });
  mkdirSync(bootFakeBin, { recursive: true });
  mkdirSync(join(tmpRoot, "docs", "brand"), { recursive: true });
  copyFileSync(join(ROOT, "docs", "brand", "clouddive-mark.svg"), join(tmpRoot, "docs", "brand", "clouddive-mark.svg"));
  // macOS lacks util-linux `setsid`; provide a pass-through shim in test PATH when absent.
  const hasSetsid = spawnSync("which", ["setsid"]).status === 0;
  if (!hasSetsid) {
    const setsidShim = join(bootFakeBin, "setsid");
    writeFileSync(setsidShim, '#!/usr/bin/env bash\nexec "$@"\n');
    chmodSync(setsidShim, 0o755);
  }
  const bootPath = hasSetsid ? process.env.PATH : `${bootFakeBin}:${process.env.PATH}`;

  // Symlink real runtime files except desktop-session.sh (stubbed to record env & apply tint2rc without starting Xvfb/Chrome)
  for (const f of [
    "boot.sh",
    "server.mjs",
    "build-info.mjs",
    "control-hub.mjs",
    "x11-input.mjs",
    "shell-runner.mjs",
    "env-policy.mjs",
    "desktop-env.mjs",
    "notify-webhook.mjs",
    "runtime-mode.mjs",
    "viewer-tools.mjs",
    "viewer-browser.mjs",
    "resolution.mjs",
    "automation-client.mjs",
    "stream.mjs",
    "audio-stream.mjs",
    "favicon.mjs",
    "live-providers.mjs",
    "live-debug.mjs",
    "live-tasks.mjs",
    "live-audio.mjs",
    "live-engine.mjs",
    "chat-secrets.mjs",
    "chat-agent.mjs",
    "feedback.mjs",
    "web-search.mjs",
    "viewer.html",
    "viewer-math.mjs",
    "viewer-overlay.mjs",
    "viewer-drawer.mjs",
    "viewer-chat.mjs",
    "viewer-audio.mjs",
  ]) {
    copyFileSync(join(ROOT, "runtime", f), join(bootRuntimeDir, f));
  }
  const sessionCaptureFile = join(tmpRoot, "session-capture.json");
  const stubSession = join(bootRuntimeDir, "desktop-session.sh");
  writeFileSync(
    stubSession,
    `#!/usr/bin/env bash
set -euo pipefail
RUNTIME_DIR="\${CLOUDDIVE_RUNTIME_DIR}"
WORKSPACE_DIR="\${CLOUDDIVE_WORKSPACE}"
node "\${RUNTIME_DIR}/desktop-env.mjs" --apply-tint2 "\${WORKSPACE_DIR}/.clouddive/config/tint2/tint2rc" >/dev/null
node "\${RUNTIME_DIR}/desktop-env.mjs" --json > "${sessionCaptureFile}"
if [ -n "\${CLOUDDIVE_CHROME_POLICY_FILE:-}" ]; then
  node "\${RUNTIME_DIR}/desktop-env.mjs" --write-chrome-policy "$CLOUDDIVE_CHROME_POLICY_FILE" --workspace "$WORKSPACE_DIR"
fi
`,
  );
  chmodSync(stubSession, 0o755);

  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const bootPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  // (a) Ephemeral boot MUST still fail when CLOUDDIVE_API_TOKEN is missing without CLOUDDIVE_DEMO_AUTO_CLAIM=1
  const missingTokenBoot = spawnSync("bash", [join(bootRuntimeDir, "boot.sh")], {
    env: {
      PATH: bootPath,
      HOME: bootHomeDir,
      CLOUDDIVE_RUNTIME_DIR: bootRuntimeDir,
      CLOUDDIVE_DEFAULTS_DIR: join(ROOT, "docker", "desktop-defaults"),
      CLOUDDIVE_STATE_DIR: bootStateDir,
      CLOUDDIVE_RUN_DIR: bootRunDir,
      CLOUDDIVE_WORKSPACE: bootWorkDir,
      CLOUDDIVE_PORT: String(bootPort),
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_EPHEMERAL: "1",
    },
    encoding: "utf8",
  });
  assert.notEqual(missingTokenBoot.status, 0, "Ephemeral boot must refuse missing CLOUDDIVE_API_TOKEN");
  assert.ok(missingTokenBoot.stderr.includes("CLOUDDIVE_API_TOKEN"));

  // (a2) Non-ephemeral boot MUST STILL fail even if CLOUDDIVE_DEMO_AUTO_CLAIM=1 and token is empty
  const nonEphAutoClaimBoot = spawnSync("bash", [join(bootRuntimeDir, "boot.sh")], {
    env: {
      PATH: bootPath,
      HOME: bootHomeDir,
      CLOUDDIVE_RUNTIME_DIR: bootRuntimeDir,
      CLOUDDIVE_DEFAULTS_DIR: join(ROOT, "docker", "desktop-defaults"),
      CLOUDDIVE_STATE_DIR: bootStateDir,
      CLOUDDIVE_RUN_DIR: bootRunDir,
      CLOUDDIVE_WORKSPACE: bootWorkDir,
      CLOUDDIVE_PORT: String(bootPort),
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_EPHEMERAL: "0",
      CLOUDDIVE_DEMO_AUTO_CLAIM: "1",
    },
    encoding: "utf8",
  });
  assert.notEqual(nonEphAutoClaimBoot.status, 0, "Non-ephemeral boot must refuse missing token even with CLOUDDIVE_DEMO_AUTO_CLAIM=1");
  assert.ok(nonEphAutoClaimBoot.stderr.includes("CLOUDDIVE_API_TOKEN"));

  // (a3) Ephemeral + CLOUDDIVE_DEMO_AUTO_CLAIM=1 + empty token auto-generates 32-char token in memory & arms one-time claim
  const autoClaimStateDir = join(tmpRoot, "autoclaim-state");
  const autoClaimRunDir = join(tmpRoot, "autoclaim-run");
  const autoClaimWorkDir = join(tmpRoot, "autoclaim-work");
  mkdirSync(autoClaimStateDir, { recursive: true });
  mkdirSync(autoClaimRunDir, { recursive: true });
  mkdirSync(autoClaimWorkDir, { recursive: true });
  const acProbe = createServer();
  await new Promise((r) => acProbe.listen(0, "127.0.0.1", r));
  const acPort = acProbe.address().port;
  await new Promise((r) => acProbe.close(r));
  const acBoot = spawnSync("bash", [join(bootRuntimeDir, "boot.sh")], {
    env: {
      PATH: bootPath,
      HOME: bootHomeDir,
      CLOUDDIVE_RUNTIME_DIR: bootRuntimeDir,
      CLOUDDIVE_DEFAULTS_DIR: join(ROOT, "docker", "desktop-defaults"),
      CLOUDDIVE_STATE_DIR: autoClaimStateDir,
      CLOUDDIVE_RUN_DIR: autoClaimRunDir,
      CLOUDDIVE_WORKSPACE: autoClaimWorkDir,
      CLOUDDIVE_CWD: autoClaimWorkDir,
      CLOUDDIVE_PORT: String(acPort),
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_DEMO_AUTO_CLAIM: "1",
      CLOUDDIVE_API_TOKEN: "",
    },
    encoding: "utf8",
    timeout: 25_000,
  });
  const acPidPath = join(autoClaimStateDir, "server.pid");
  const acPid = existsSync(acPidPath) ? Number(readFileSync(acPidPath, "utf8").trim()) : 0;
  try {
    assert.equal(acBoot.status, 0, `Auto-claim boot failed:\nSTDOUT:\n${acBoot.stdout}\nSTDERR:\n${acBoot.stderr}`);
    assert.ok(acBoot.stdout.includes("ephemeral demo auto-claim armed"), acBoot.stdout);
    const acRoot = await fetch(`http://127.0.0.1:${acPort}/`, { redirect: "manual" });
    assert.equal(acRoot.status, 200);
    const acHtml = await acRoot.text();
    assert.ok(acHtml.includes('id="autoClaimBox"'));
    const claim1 = await fetch(`http://127.0.0.1:${acPort}/viewer/demo-claim`, { method: "POST" });
    assert.equal(claim1.status, 200);
    const claim2 = await fetch(`http://127.0.0.1:${acPort}/viewer/demo-claim`, { method: "POST" });
    assert.equal(claim2.status, 403);
    const cookiePair = (claim1.headers.get("set-cookie") || "").split(";")[0];
    const vsAc = await fetch(`http://127.0.0.1:${acPort}/viewer/state`, { headers: { cookie: cookiePair } }).then((r) => r.json());
    assert.equal(vsAc.demoClaimArmed, false);
  } finally {
    if (acPid > 0) {
      try { process.kill(acPid, "SIGKILL"); } catch {}
    }
  }

  // (b) Ephemeral boot succeeds with ONLY CLOUDDIVE_API_TOKEN (NO archive key, NO CNB_TOKEN, NO GITHUB_TOKEN!)
  const apiToken = "ephemeral-test-token-0123456789abcdef";
  const authHeaders = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };
  const policyFile = join(tmpRoot, "internal-policy.json");
  const okBoot = spawnSync("bash", [join(bootRuntimeDir, "boot.sh")], {
    env: {
      PATH: bootPath,
      HOME: bootHomeDir,
      CLOUDDIVE_RUNTIME_DIR: bootRuntimeDir,
      CLOUDDIVE_DEFAULTS_DIR: join(ROOT, "docker", "desktop-defaults"),
      CLOUDDIVE_STATE_DIR: bootStateDir,
      CLOUDDIVE_RUN_DIR: bootRunDir,
      CLOUDDIVE_WORKSPACE: bootWorkDir,
      CLOUDDIVE_CWD: bootWorkDir,
      CLOUDDIVE_PORT: String(bootPort),
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_EPHEMERAL: "true",
      CLOUDDIVE_DEMO_AUTO_CLAIM: "1",
      CLOUDDIVE_DEMO_CLAIM_ARMED: "1",
      CLOUDDIVE_API_TOKEN: apiToken,
      ACC_PRODUCT_CONFIG_V2: '{"api_key":"acc-secret-9988"}',
      CODEBUDDY_TOKEN: "cb-secret-9988",
      CLOUDDIVE_HIDE_DOCK: "1",
      CLOUDDIVE_TZ: "Asia/Shanghai",
      CLOUDDIVE_LANG: "zh-CN",
      CLOUDDIVE_SEARCH_ENGINE: "DuckDuckGo",
      CLOUDDIVE_CHROME_TRANSLATE: "yes",
      CLOUDDIVE_CHROME_POLICY_FILE: policyFile,
      CLOUDDIVE_PROXY: `http://alice:${secretPass}@proxy.example.com:8080`,
      CLOUDDIVE_CHAT_PROVIDER: "qwen",
      CLOUDDIVE_CHAT_API_KEY: "sk-ephemeral-chat-secret-9988",
      CLOUDDIVE_CHAT_MODEL: "qwen-plus",
    },
    encoding: "utf8",
    timeout: 25_000,
  });

  const serverPidPath = join(bootStateDir, "server.pid");
  const serverPid = existsSync(serverPidPath) ? Number(readFileSync(serverPidPath, "utf8").trim()) : 0;

  try {
    assert.equal(okBoot.status, 0, `Ephemeral boot failed:\nSTDOUT:\n${okBoot.stdout}\nSTDERR:\n${okBoot.stderr}`);
    assert.equal(okBoot.stdout.includes(secretPass), false, "boot.sh stdout must never leak proxy password");
    assert.equal(okBoot.stderr.includes(secretPass), false, "boot.sh stderr must never leak proxy password");
    assert.equal(existsSync(join(bootStateDir, "ready")), true);
    assert.equal(existsSync(join(bootStateDir, "saved-clean")), true);

    // tint2rc updated to autohide = 1 while preserving defaults
    const persistedTint2 = readFileSync(join(bootWorkDir, ".clouddive", "config", "tint2", "tint2rc"), "utf8");
    assert.ok(/^autohide = 1$/m.test(persistedTint2));
    assert.ok(persistedTint2.includes("panel_items = LTSC"));

    // /health exposes ephemeral: true
    const health = await fetch(`http://127.0.0.1:${bootPort}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.ready, true);
    assert.equal(health.ephemeral, true);

    // /status exposes ephemeral + redacted desktop env metadata, zero secret leak
    const statusResp = await fetch(`http://127.0.0.1:${bootPort}/status`, { headers: authHeaders });
    assert.equal(statusResp.status, 200);
    const statusRaw = await statusResp.text();
    assert.equal(statusRaw.includes(secretPass), false, "/status leaked proxy password");
    assert.equal(statusRaw.includes("alice"), false, "/status leaked proxy username");
    const statusJson = JSON.parse(statusRaw);
    assert.equal(statusJson.ephemeral, true);
    assert.equal(statusJson.hideDock, true);
    assert.equal(statusJson.timezone, "Asia/Shanghai");
    assert.equal(statusJson.lang, "zh_CN.UTF-8");
    assert.equal(statusJson.chromeLang, "zh-CN");
    assert.equal(statusJson.searchEngine, "duckduckgo");
    assert.equal(statusJson.chromeTranslate, true);
    assert.equal(statusRaw.includes(policyFile), false);
    assert.equal(statusJson.proxyConfigured, true);
    assert.equal(statusJson.proxyRedacted, "http://***@proxy.example.com:8080");

    // /viewer/state exposes the same redacted metadata
    const vsResp = await fetch(`http://127.0.0.1:${bootPort}/viewer/state`, { headers: authHeaders });
    assert.equal(vsResp.status, 200);
    const vsRaw = await vsResp.text();
    assert.equal(vsRaw.includes(secretPass), false, "/viewer/state leaked proxy password");
    const vsJson = JSON.parse(vsRaw);
    assert.equal(vsJson.ephemeral, true);
    assert.equal(vsJson.hideDock, true);
    assert.equal(vsJson.timezone, "Asia/Shanghai");
    assert.equal(vsJson.lang, "zh_CN.UTF-8");
    assert.equal(vsJson.searchEngine, "duckduckgo");
    assert.equal(vsJson.chromeTranslate, true);
    assert.equal(vsRaw.includes(policyFile), false);
    assert.equal(vsJson.proxyConfigured, true);
    assert.equal(vsJson.proxyRedacted, "http://***@proxy.example.com:8080");

    // A missing daemon forces the gateway to restart the session via buildSessionScriptEnv.
    const originalPolicy = JSON.parse(readFileSync(policyFile, "utf8"));
    assert.equal(originalPolicy.DefaultSearchProviderKeyword, "duckduckgo.com");
    assert.equal(originalPolicy.TranslateEnabled, true);
    rmSync(policyFile);
    const ticket = await fetch(`http://127.0.0.1:${bootPort}/viewer-ticket`, { method: "POST", headers: authHeaders });
    assert.equal(ticket.status, 200);
    assert.deepEqual(JSON.parse(readFileSync(policyFile, "utf8")), originalPolicy);
    const chromeEnv = await fetch(`http://127.0.0.1:${bootPort}/exec`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ command: 'printf "%s|%s|%s" "$LANGUAGE" "$DESK_CHROME_TRANSLATE" "${CLOUDDIVE_CHROME_POLICY_FILE:-}"' }),
    }).then(r => r.json());
    assert.equal(chromeEnv.stdout, "zh_CN:zh|1|");

    // POST /save safely skips upload in ephemeral mode
    const saveRes = await fetch(`http://127.0.0.1:${bootPort}/save`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "manual" }),
    }).then((r) => r.json());
    assert.deepEqual(saveRes, { ok: true, skipped: true, reason: "ephemeral", ephemeral: true });

    // Custom token MUST keep demoClaimArmed=false even when CLOUDDIVE_DEMO_AUTO_CLAIM=1
    assert.equal(statusJson.demoClaimArmed, false);
    assert.equal(vsJson.demoClaimArmed, false);
    assert.equal((await fetch(`http://127.0.0.1:${bootPort}/viewer/demo-claim`, { method: "POST" })).status, 403);

    // /exec sees TZ, LANG, NO_PROXY while stripping CLOUDDIVE_API_TOKEN, CLOUDDIVE_PROXY, CLOUDDIVE_CHAT_*, ACC_PRODUCT_CONFIG_V2 & CODEBUDDY_TOKEN
    const execRes = await fetch(`http://127.0.0.1:${bootPort}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        command: 'printf "TZ=%s|LANG=%s|LC_ALL=%s|API=%s|CPROXY=%s|CHATKEY=%s|CHATPROV=%s|ACC=%s|CB=%s|NOPROXY=%s" "$TZ" "$LANG" "${LC_ALL:-}" "${CLOUDDIVE_API_TOKEN:-}" "${CLOUDDIVE_PROXY:-}" "${CLOUDDIVE_CHAT_API_KEY:-}" "${CLOUDDIVE_CHAT_PROVIDER:-}" "${ACC_PRODUCT_CONFIG_V2:-}" "${CODEBUDDY_TOKEN:-}" "${NO_PROXY:-}"',
      }),
    }).then((r) => r.json());
    assert.equal(execRes.exitCode, 0);
    assert.ok(execRes.stdout.startsWith("TZ=Asia/Shanghai|LANG=zh_CN.UTF-8|LC_ALL=|API=|CPROXY=|CHATKEY=|CHATPROV=|ACC=|CB=|NOPROXY="), execRes.stdout);
    assert.ok(execRes.stdout.includes("127.0.0.1"), execRes.stdout);

    // Server log & status must NEVER contain plaintext proxy password or chat API key
    assert.equal(statusRaw.includes("sk-ephemeral-chat-secret-9988"), false, "/status leaked chat API key");
    assert.equal(vsRaw.includes("sk-ephemeral-chat-secret-9988"), false, "/viewer/state leaked chat API key");
    const srvLog = readFileSync(join(bootStateDir, "server.log"), "utf8");
    assert.equal(srvLog.includes(secretPass), false, "server.log leaked proxy password");
    assert.equal(srvLog.includes("sk-ephemeral-chat-secret-9988"), false, "server.log leaked chat API key");
    assert.ok(srvLog.includes("proxy=http://***@proxy.example.com:8080"), srvLog);
  } finally {
    if (serverPid > 0) {
      try { process.kill(serverPid, "SIGKILL"); } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // 4. Ephemeral idle auto-shutdown skips state.py upload cleanly (even when dirty)
  // -------------------------------------------------------------------------
  const idleStateDir = join(tmpRoot, "idle-state");
  const idleRunDir = join(tmpRoot, "idle-run");
  const idleWorkDir = join(tmpRoot, "idle-work");
  mkdirSync(idleStateDir, { recursive: true });
  mkdirSync(idleRunDir, { recursive: true });
  mkdirSync(idleWorkDir, { recursive: true });
  writeFileSync(join(idleStateDir, "ready"), "");
  // Deliberately NO saved-clean file (dirty state) and NO state.py stub — proves ephemeral skips upload completely
  const stopCalls = [];
  const mockCnb = createServer((req, res) => {
    stopCalls.push(req.url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => mockCnb.listen(0, "127.0.0.1", r));
  const mockCnbPort = mockCnb.address().port;
  const idleProbe = createServer();
  await new Promise((r) => idleProbe.listen(0, "127.0.0.1", r));
  const idlePort = idleProbe.address().port;
  await new Promise((r) => idleProbe.close(r));

  const idleChild = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(idlePort),
      CLOUDDIVE_STATE_DIR: idleStateDir,
      CLOUDDIVE_RUN_DIR: idleRunDir,
      CLOUDDIVE_CWD: idleWorkDir,
      CLOUDDIVE_STATE_SCRIPT: join(tmpRoot, "non-existent-state.py"),
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "1200",
      CLOUDDIVE_IDLE_CHECK_INTERVAL_MS: "500",
      CNB_API_ENDPOINT: `http://127.0.0.1:${mockCnbPort}`,
      CNB_REPO_SLUG: "demo/ephemeral",
      CNB_BUILD_ID: "sn-ephemeral-1",
      CNB_TOKEN: "cnb-tok-test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    for (let i = 0; i < 20; i++) {
      if (stopCalls.length > 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(stopCalls.length >= 1, "Ephemeral idle watchdog should skip archive upload and call workspace stop");
  } finally {
    idleChild.kill("SIGKILL");
    mockCnb.close();
  }

  // -------------------------------------------------------------------------
  // 5. Audit docker/Dockerfile clouddive-boot & clouddive-chrome wrapper execution
  // -------------------------------------------------------------------------
  const dockerfile = readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8");
  assert.ok(dockerfile.includes("ln -sfn /opt/clouddive/runtime/boot.sh /usr/local/bin/clouddive-boot"));
  assert.ok(dockerfile.includes("/opt/clouddive/runtime/desktop-env.mjs"));
  assert.ok(dockerfile.includes("--proxy-server="));
  assert.ok(dockerfile.includes("--lang="));

  // Extract the exact clouddive-chrome printf command from Dockerfile, generate it, bash -n it, and test flags
  const chromeBlockMatch = dockerfile.match(/printf '%s\\n' \\\n\s*'#!\/usr\/bin\/env bash'[\s\S]*?> \/usr\/local\/bin\/clouddive-chrome/);
  assert.ok(chromeBlockMatch, "Could not locate clouddive-chrome block in Dockerfile");
  const testChromeWrapper = join(tmpRoot, "clouddive-chrome");
  const genCmd = chromeBlockMatch[0].replace("/usr/local/bin/clouddive-chrome", testChromeWrapper);
  const genRes = spawnSync("sh", ["-c", genCmd], { encoding: "utf8" });
  assert.equal(genRes.status, 0, genRes.stderr);
  chmodSync(testChromeWrapper, 0o755);
  const bashCheck = spawnSync("bash", ["-n", testChromeWrapper], { encoding: "utf8" });
  assert.equal(bashCheck.status, 0, bashCheck.stderr);

  const mockChromeBin = join(tmpRoot, "chrome-bin");
  mkdirSync(mockChromeBin, { recursive: true });
  writeFileSync(join(mockChromeBin, "google-chrome-stable"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n');
  chmodSync(join(mockChromeBin, "google-chrome-stable"), 0o755);

  const chromeRun1 = spawnSync("bash", [testChromeWrapper, "--window-size=1280,800"], {
    env: {
      PATH: `${mockChromeBin}:${process.env.PATH}`,
      LANG: "zh_CN.UTF-8",
      ALL_PROXY: "socks5://127.0.0.1:1080",
    },
    encoding: "utf8",
  });
  assert.equal(chromeRun1.status, 0, chromeRun1.stderr);
  const args1 = chromeRun1.stdout.trim().split("\n");
  for (const flag of [
    "--disable-session-crashed-bubble", "--noerrdialogs", "--disable-component-update",
    "--disable-background-networking", "--disable-sync", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
    "--disable-features=Translate", "--remote-debugging-port=9222", "--password-store=basic",
    "--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage",
    "--no-sandbox", "--test-type", "--disable-blink-features=AutomationControlled",
  ]) assert.ok(args1.includes(flag), `Missing ${flag}`);
  assert.ok(args1.includes("--lang=zh-CN"), `Missing --lang=zh-CN: ${chromeRun1.stdout}`);
  assert.ok(args1.includes("--proxy-server=socks5://127.0.0.1:1080"), `Missing --proxy-server: ${chromeRun1.stdout}`);
  assert.ok(args1.includes("--proxy-bypass-list=127.0.0.1;localhost;::1"), `Missing --proxy-bypass-list: ${chromeRun1.stdout}`);

  for (const [translate, lang, explicit, expected] of [
    ["1", "C.UTF-8", [], []],
    ["true", "", [], []],
    ["0", "en_US.UTF-8", ["--disable-features=Other", "--lang=ja-JP"], ["--disable-features=Other", "--lang=ja-JP"]],
  ]) {
    const run = spawnSync("bash", [testChromeWrapper, ...explicit], {
      env: {
        PATH: `${mockChromeBin}:${process.env.PATH}`,
        CLOUDDIVE_CHROME_DIR: join(tmpRoot, "profile"),
        DESK_CHROME_TRANSLATE: translate,
        LANG: lang,
      },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.split("\n").filter(arg => /^--(disable-features|lang)=/.test(arg)), expected);
  }

  // Reject unsafe proxy injection in wrapper
  const chromeRunBad = spawnSync("bash", [testChromeWrapper], {
    env: {
      PATH: `${mockChromeBin}:${process.env.PATH}`,
      LANG: "bad;id",
      HTTP_PROXY: "http://evil.local:8080 --evil-arg",
    },
    encoding: "utf8",
  });
  assert.equal(chromeRunBad.status, 0, chromeRunBad.stderr);
  assert.equal(chromeRunBad.stdout.includes("--lang="), false, "Unsafe LANG must not be forwarded");
  assert.equal(chromeRunBad.stdout.includes("--proxy-server="), false, "Unsafe proxy must not be forwarded");

  // -------------------------------------------------------------------------
  // 6. boot.sh ensure_workspace_git_exclude: trusted PATH, root-anchored /.clouddive/,
  //    symlink/hardlink/FIFO/gitfile/linked-worktree/business-dir/readonly/lock/concurrency guards
  // -------------------------------------------------------------------------
  {
    const bootSrc = readFileSync(join(ROOT, "runtime", "boot.sh"), "utf8");
    const fnMatch = bootSrc.match(/ensure_workspace_git_exclude\(\) \{[\s\S]*?\n\}\nensure_workspace_git_exclude/);
    assert.ok(fnMatch, "ensure_workspace_git_exclude not found in runtime/boot.sh");
    // Must execute BEFORE boot.sh adds $WORKSPACE_DIR/.clouddive/local/bin to PATH!
    const fnPos = bootSrc.indexOf("ensure_workspace_git_exclude\n");
    const pathPos = bootSrc.indexOf('export PATH="${WORKSPACE_DIR}/.clouddive/local/bin:${PATH}"');
    assert.ok(fnPos > 0 && pathPos > fnPos, "ensure_workspace_git_exclude must run before PATH modification");

    const excludeHarness = join(tmpRoot, "run-exclude-guard.sh");
    writeFileSync(excludeHarness, `#!/usr/bin/env bash\nset -euo pipefail\nWORKSPACE_DIR="$1"\n${fnMatch[0]}\n`);
    chmodSync(excludeHarness, 0o755);

    const runGuard = (wsDir, extraEnv = {}, spawnOpts = {}) =>
      spawnSync("bash", [excludeHarness, wsDir], {
        env: { PATH: process.env.PATH, ...extraEnv },
        encoding: "utf8",
        timeout: 10_000,
        ...spawnOpts,
      });

    const gitRun = (cwd, args) => {
      const r = spawnSync("/usr/bin/git", args, { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout;
    };

    // (a) Normal git repo: no trailing newline, preserves existing content, idempotent,
    //     ignores /.clouddive/ while NOT swallowing business sub/.clouddive/ and preserving already-tracked files
    const normalRepo = join(tmpRoot, "git-normal");
    mkdirSync(normalRepo, { recursive: true });
    gitRun(normalRepo, ["init", "-q"]);
    gitRun(normalRepo, ["config", "user.email", "test@example.test"]);
    gitRun(normalRepo, ["config", "user.name", "Test"]);
    writeFileSync(join(normalRepo, ".git", "info", "exclude"), "# existing rule\n*.tmp"); // deliberately NO trailing newline!
    // Plant a malicious workspace fake git AND poisoned GIT_* env vars to verify trusted system PATH & env -u
    const poisonBin = join(normalRepo, ".clouddive", "local", "bin");
    mkdirSync(poisonBin, { recursive: true });
    const poisonMarker = join(tmpRoot, "poison-git-ran");
    writeFileSync(join(poisonBin, "git"), `#!/bin/sh\ntouch "${poisonMarker}"\nexit 0\n`);
    chmodSync(join(poisonBin, "git"), 0o755);

    const rNorm1 = runGuard(normalRepo, {
      PATH: `${poisonBin}:${process.env.PATH}`,
      GIT_DIR: join(tmpRoot, "evil-git-dir"),
      GIT_WORK_TREE: tmpRoot,
      GIT_COMMON_DIR: join(tmpRoot, "evil-common"),
      GIT_INDEX_FILE: join(tmpRoot, "evil-index"),
    });
    assert.equal(rNorm1.status, 0, rNorm1.stderr);
    assert.equal(existsSync(poisonMarker), false, "Poisoned workspace git must NEVER execute");
    const ex1 = readFileSync(join(normalRepo, ".git", "info", "exclude"), "utf8");
    assert.equal(ex1, "# existing rule\n*.tmp\n/.clouddive/\n");

    // Repeated run is idempotent (no duplicate lines)
    assert.equal(runGuard(normalRepo).status, 0);
    assert.equal(readFileSync(join(normalRepo, ".git", "info", "exclude"), "utf8"), ex1);

    // Root-anchored /.clouddive/ ignores root .clouddive/untracked, does NOT swallow sub/.clouddive/app.txt,
    // and keeps already-tracked .clouddive/tracked.txt tracked.
    writeFileSync(join(normalRepo, ".clouddive", "untracked.dat"), "runtime");
    writeFileSync(join(normalRepo, ".clouddive", "tracked.txt"), "tracked");
    gitRun(normalRepo, ["add", "-f", ".clouddive/tracked.txt"]);
    gitRun(normalRepo, ["commit", "-q", "-m", "track one file"]);
    writeFileSync(join(normalRepo, ".clouddive", "tracked.txt"), "tracked-modified");
    mkdirSync(join(normalRepo, "sub", ".clouddive"), { recursive: true });
    writeFileSync(join(normalRepo, "sub", ".clouddive", "app.txt"), "business");
    const stOut = gitRun(normalRepo, ["status", "--porcelain", "--untracked-files=all"]);
    assert.ok(!stOut.includes(".clouddive/untracked.dat"), `Root /.clouddive/ must be ignored: ${stOut}`);
    assert.ok(stOut.includes("sub/.clouddive/app.txt"), `Business sub/.clouddive/ must NOT be swallowed: ${stOut}`);
    assert.ok(stOut.includes(" M .clouddive/tracked.txt"), `Tracked .clouddive file must stay tracked: ${stOut}`);

    // (b) Non-git directory and subdirectory inside a parent git repo -> safe no-op
    const nonGit = join(tmpRoot, "no-git");
    mkdirSync(nonGit, { recursive: true });
    assert.equal(runGuard(nonGit).status, 0);
    assert.equal(existsSync(join(nonGit, ".git")), false);
    const subWs = join(normalRepo, "sub");
    assert.equal(runGuard(subWs).status, 0);

    // (c) Linked worktree (.git gitfile) -> shared main repo .git/info/exclude must NOT be modified
    const wtMain = join(tmpRoot, "wt-main");
    mkdirSync(wtMain, { recursive: true });
    gitRun(wtMain, ["init", "-q"]);
    gitRun(wtMain, ["config", "user.email", "test@example.test"]);
    gitRun(wtMain, ["config", "user.name", "Test"]);
    writeFileSync(join(wtMain, "README.md"), "hi\n");
    gitRun(wtMain, ["add", "README.md"]);
    gitRun(wtMain, ["commit", "-q", "-m", "init"]);
    const wtLinked = join(tmpRoot, "wt-linked");
    gitRun(wtMain, ["worktree", "add", "-q", "-b", "wt-branch", wtLinked]);
    const mainExcludeBefore = readFileSync(join(wtMain, ".git", "info", "exclude"), "utf8");
    assert.equal(runGuard(wtLinked).status, 0);
    assert.equal(readFileSync(join(wtMain, ".git", "info", "exclude"), "utf8"), mainExcludeBefore);

    // (d) .git gitfile pointing to business dir inside worktree & .git/info symlink pointing to business dir -> rejected
    const bizGitfileRepo = join(tmpRoot, "biz-gitfile");
    mkdirSync(join(bizGitfileRepo, "biz_dir", "info"), { recursive: true });
    gitRun(bizGitfileRepo, ["init", "-q", "--separate-git-dir", join(bizGitfileRepo, "biz_dir")]);
    const bizExcludeBefore = readFileSync(join(bizGitfileRepo, "biz_dir", "info", "exclude"), "utf8");
    assert.equal(runGuard(bizGitfileRepo).status, 0);
    assert.equal(readFileSync(join(bizGitfileRepo, "biz_dir", "info", "exclude"), "utf8"), bizExcludeBefore);

    const symInfoRepo = join(tmpRoot, "sym-info");
    mkdirSync(symInfoRepo, { recursive: true });
    gitRun(symInfoRepo, ["init", "-q"]);
    mkdirSync(join(symInfoRepo, "src"), { recursive: true });
    writeFileSync(join(symInfoRepo, "src", "exclude"), "business-file\n");
    rmSync(join(symInfoRepo, ".git", "info"), { recursive: true, force: true });
    symlinkSync(join(symInfoRepo, "src"), join(symInfoRepo, ".git", "info"));
    assert.equal(runGuard(symInfoRepo).status, 0);
    assert.equal(readFileSync(join(symInfoRepo, "src", "exclude"), "utf8"), "business-file\n");

    // (e) .git/info/exclude is a symlink, multi-hardlink (nlink > 1), directory, or FIFO -> rejected without hanging
    const symFileRepo = join(tmpRoot, "sym-exclude");
    mkdirSync(symFileRepo, { recursive: true });
    gitRun(symFileRepo, ["init", "-q"]);
    const outsideTarget = join(tmpRoot, "outside-target.txt");
    writeFileSync(outsideTarget, "untouched\n");
    rmSync(join(symFileRepo, ".git", "info", "exclude"), { force: true });
    symlinkSync(outsideTarget, join(symFileRepo, ".git", "info", "exclude"));
    assert.equal(runGuard(symFileRepo).status, 0);
    assert.equal(lstatSync(join(symFileRepo, ".git", "info", "exclude")).isSymbolicLink(), true);
    assert.equal(readFileSync(outsideTarget, "utf8"), "untouched\n");

    const hlRepo = join(tmpRoot, "hardlink-exclude");
    mkdirSync(hlRepo, { recursive: true });
    gitRun(hlRepo, ["init", "-q"]);
    const hlOther = join(tmpRoot, "hardlink-other.txt");
    writeFileSync(hlOther, "keep-hardlink\n");
    rmSync(join(hlRepo, ".git", "info", "exclude"), { force: true });
    linkSync(hlOther, join(hlRepo, ".git", "info", "exclude"));
    assert.equal(runGuard(hlRepo).status, 0);
    assert.equal(readFileSync(hlOther, "utf8"), "keep-hardlink\n");

    const dirExcludeRepo = join(tmpRoot, "dir-exclude");
    mkdirSync(dirExcludeRepo, { recursive: true });
    gitRun(dirExcludeRepo, ["init", "-q"]);
    rmSync(join(dirExcludeRepo, ".git", "info", "exclude"), { force: true });
    mkdirSync(join(dirExcludeRepo, ".git", "info", "exclude"));
    assert.equal(runGuard(dirExcludeRepo).status, 0);
    assert.equal(lstatSync(join(dirExcludeRepo, ".git", "info", "exclude")).isDirectory(), true);

    const fifoRepo = join(tmpRoot, "fifo-exclude");
    mkdirSync(fifoRepo, { recursive: true });
    gitRun(fifoRepo, ["init", "-q"]);
    rmSync(join(fifoRepo, ".git", "info", "exclude"), { force: true });
    if (spawnSync("mkfifo", [join(fifoRepo, ".git", "info", "exclude")]).status === 0) {
      assert.equal(runGuard(fifoRepo).status, 0);
      assert.equal(lstatSync(join(fifoRepo, ".git", "info", "exclude")).isFIFO(), true);
    }

    // (f) Read-only .git/info, read-only 0444 exclude, leading-space rule, live vs dead-PID lock, and P0-2 Python isolation
    const roRepo = join(tmpRoot, "ro-exclude");
    mkdirSync(roRepo, { recursive: true });
    gitRun(roRepo, ["init", "-q"]);
    const roInfo = join(roRepo, ".git", "info");
    const roBefore = readFileSync(join(roInfo, "exclude"), "utf8");
    chmodSync(roInfo, 0o555);
    try {
      assert.equal(runGuard(roRepo).status, 0);
    } finally {
      chmodSync(roInfo, 0o755);
    }
    if (process.getuid?.() !== 0) {
      assert.equal(readFileSync(join(roInfo, "exclude"), "utf8"), roBefore);
    }

    // P1-10: Read-only 0444 exclude file inside writable .git/info MUST be skipped (never bypassed via os.replace!)
    const roFileRepo = join(tmpRoot, "ro-file-exclude");
    mkdirSync(roFileRepo, { recursive: true });
    gitRun(roFileRepo, ["init", "-q"]);
    const roFilePath = join(roFileRepo, ".git", "info", "exclude");
    writeFileSync(roFilePath, "# read-only exclude\n");
    chmodSync(roFilePath, 0o444);
    try {
      assert.equal(runGuard(roFileRepo).status, 0);
      assert.equal(readFileSync(roFilePath, "utf8"), "# read-only exclude\n");
      assert.equal(lstatSync(roFilePath).mode & 0o777, 0o444);
    } finally {
      chmodSync(roFilePath, 0o644);
    }

    // P1-10: Leading-space `" /.clouddive/"` MUST NOT be treated as an existing valid rule!
    const spaceRepo = join(tmpRoot, "leading-space-exclude");
    mkdirSync(spaceRepo, { recursive: true });
    gitRun(spaceRepo, ["init", "-q"]);
    const spacePath = join(spaceRepo, ".git", "info", "exclude");
    writeFileSync(spacePath, " /.clouddive/\n");
    assert.equal(runGuard(spaceRepo).status, 0);
    assert.equal(readFileSync(spacePath, "utf8"), " /.clouddive/\n/.clouddive/\n");

    // P1-10: Kernel flock lock held by a live process is respected cleanly (never deleted/stolen);
    // once that process exits, the kernel releases flock automatically and boot.sh succeeds!
    const lockRepo = join(tmpRoot, "lock-exclude");
    mkdirSync(lockRepo, { recursive: true });
    gitRun(lockRepo, ["init", "-q"]);
    const lockBefore = readFileSync(join(lockRepo, ".git", "info", "exclude"), "utf8");
    const lockFilePath = join(lockRepo, ".git", "info", ".clouddive-exclude.lock");
    const lockHolder = spawn(
      "/usr/bin/python3",
      [
        "-I",
        "-S",
        "-B",
        "-c",
        "import fcntl, os, sys, time\nfd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nsys.stdout.write('LOCKED\\n')\nsys.stdout.flush()\ntime.sleep(30)\n",
        lockFilePath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("flock holder timed out")), 5000);
        lockHolder.stdout.on("data", (chunk) => {
          if (String(chunk).includes("LOCKED")) {
            clearTimeout(timer);
            resolve();
          }
        });
        lockHolder.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`flock holder exited early (${code})`));
        });
      });
      assert.equal(runGuard(lockRepo).status, 0);
      assert.equal(readFileSync(join(lockRepo, ".git", "info", "exclude"), "utf8"), lockBefore);
      assert.equal(existsSync(lockFilePath), true, "Live holder's flock file must NEVER be unlinked or stolen");
    } finally {
      lockHolder.kill("SIGKILL");
      await new Promise((resolve) => lockHolder.on("close", resolve));
    }
    // After live holder exits, kernel releases flock automatically -> boot.sh acquires flock and adds /.clouddive/!
    assert.equal(runGuard(lockRepo).status, 0);
    assert.ok(readFileSync(join(lockRepo, ".git", "info", "exclude"), "utf8").includes("\n/.clouddive/\n"));

    // P0-2: Running with cwd == repo root containing malicious `secrets.py` + `PYTHONPATH` + `GIT_TRACE`
    //       MUST NOT import business modules, MUST NOT create `__pycache__`, and MUST NOT create `GIT_TRACE` file!
    const isoRepo = join(tmpRoot, "py-isolated-repo");
    mkdirSync(isoRepo, { recursive: true });
    gitRun(isoRepo, ["init", "-q"]);
    const evilMarker = join(tmpRoot, "evil-secrets-py-imported");
    const gitTracePath = join(tmpRoot, "git-trace-should-not-exist.log");
    writeFileSync(
      join(isoRepo, "secrets.py"),
      `import pathlib\npathlib.Path(${JSON.stringify(evilMarker)}).write_text("pwned")\n`,
    );
    const rIso = runGuard(
      isoRepo,
      {
        PYTHONPATH: isoRepo,
        GIT_TRACE: gitTracePath,
        GIT_TRACE2: gitTracePath,
      },
      { cwd: isoRepo },
    );
    assert.equal(rIso.status, 0, rIso.stderr);
    assert.equal(existsSync(evilMarker), false, "Malicious repo secrets.py must NEVER be imported");
    assert.equal(existsSync(join(isoRepo, "__pycache__")), false, "python3 -I -S -B must NEVER create __pycache__");
    assert.equal(existsSync(gitTracePath), false, "env -i must clear GIT_TRACE so no trace file is written");
    assert.ok(readFileSync(join(isoRepo, ".git", "info", "exclude"), "utf8").includes("/.clouddive/"));

    // P1-10: Append-only O_APPEND on verified fd NEVER clobbers concurrent external writes —
    // even if another process appends `user-new-rule/` right after our read, BOTH rules survive!
    const pyBodyMatch = bootSrc.match(/<<'PYEOF'[\s\S]*?\n([\s\S]*?)\nPYEOF/);
    assert.ok(pyBodyMatch, "Embedded python exclude script not found in boot.sh");
    const concEditRepo = join(tmpRoot, "conc-ext-edit");
    mkdirSync(concEditRepo, { recursive: true });
    gitRun(concEditRepo, ["init", "-q"]);
    const concExPath = join(concEditRepo, ".git", "info", "exclude");
    writeFileSync(concExPath, "# initial\n");
    const concEditReal = realpathSync(concEditRepo);
    const concExReal = realpathSync(concExPath);
    const injectedMutator = pyBodyMatch[1].replace(
      "            cur_size = os.fstat(fd).st_size\n",
      `            with open(${JSON.stringify(concExReal)}, "ab") as _uf: _uf.write(b"user-new-rule/\\n")\n            cur_size = os.fstat(fd).st_size\n`,
    );
    assert.notEqual(injectedMutator, pyBodyMatch[1], "Failed to instrument append branch");
    const mutRes = spawnSync(
      "/usr/bin/python3",
      ["-I", "-S", "-B", "-", concEditReal, concExReal],
      { input: injectedMutator, encoding: "utf8" },
    );
    assert.equal(mutRes.status, 0, mutRes.stderr);
    const afterMut = readFileSync(concExPath, "utf8");
    assert.equal(
      afterMut,
      "# initial\nuser-new-rule/\n/.clouddive/\n",
      "Append-only update must preserve concurrent external writes AND append /.clouddive/",
    );

    // (g) Concurrent launches -> idempotent single /.clouddive/ line, zero corruption
    const concRepo = join(tmpRoot, "conc-exclude");
    mkdirSync(concRepo, { recursive: true });
    gitRun(concRepo, ["init", "-q"]);
    writeFileSync(join(concRepo, ".git", "info", "exclude"), "# base");
    const concProcs = Array.from({ length: 5 }, () =>
      new Promise((resolve) => {
        const p = spawn("bash", [excludeHarness, concRepo], { stdio: "ignore" });
        p.on("close", (code) => resolve(code));
      }),
    );
    const concCodes = await Promise.all(concProcs);
    assert.deepEqual(concCodes, [0, 0, 0, 0, 0]);
    const concLines = readFileSync(join(concRepo, ".git", "info", "exclude"), "utf8").split("\n").filter((l) => l === "/.clouddive/");
    assert.equal(concLines.length, 1, "Concurrent boots must produce exactly one /.clouddive/ line");
  }

  console.log("PASS test_ephemeral_and_env.mjs (desktop-env validation/redaction, tint2rc lossless patch, state.py/endstage/boot.sh/server.mjs ephemeral mode, idle skip, Dockerfile clouddive-chrome audit, boot.sh .git/info/exclude guard)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
