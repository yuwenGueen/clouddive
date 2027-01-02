import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  buildEffectiveConfig,
  deriveDefaultLiveVoiceLang,
  deriveViewerLangFromDesktopLang,
  parseChromeExtraArgs,
  parseNoProxySetting,
  parseRuntimeLocaleFile,
  resolveDesktopEnv,
  writeRuntimeLocaleFile,
} from "../runtime/desktop-env.mjs";
import { deriveDefaultLiveLanguage } from "../runtime/live-providers.mjs";
import {
  applyServerDefaultViewerLang,
  deriveViewerLangFromDesktopLang as viewerDeriveLang,
  getDefaultLiveVoiceLang,
  getViewerLang,
  initViewerI18n,
  resolveViewerLang,
  t,
  VIEWER_LANG_STORAGE_KEY,
} from "../runtime/viewer-i18n.mjs";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const RUNTIME_DIR = join(ROOT, "runtime");
const SERVER_SCRIPT = join(RUNTIME_DIR, "server.mjs");
const ENTRYPOINT_SCRIPT = join(RUNTIME_DIR, "docker-entrypoint.sh");
const VIEWER_SCRIPT = join(RUNTIME_DIR, "docker-viewer.sh");

async function getFreePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

async function waitForHealth(baseUrl, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.status === 200) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Gateway at ${baseUrl} did not become healthy`);
}

test("6-level config precedence chain, effectiveConfig redaction & CLOUDDIVE_CHROME_EXTRA_ARGS allowlist", () => {
  // 1. Strict 6-level precedence: runtime > env > config_file > region > tier > default
  const env = {
    CLOUDDIVE_BACKEND: "docker",
    CLOUDDIVE_EFFECTIVE_CPUS: "2",
    CLOUDDIVE_EFFECTIVE_MEM_MB: "2048",
    CLOUDDIVE_REGION: "cn",
    CLOUDDIVE_LANG: "ja_JP.UTF-8",
    CLOUDDIVE_TZ: "Asia/Tokyo",
    CLOUDDIVE_QUALITY: "sd",
    CLOUDDIVE_PROXY: "http://alice:SuperSecretProxyPass123@proxy.example.com:8080",
    CLOUDDIVE_NO_PROXY: "internal.local,10.0.0.0/8",
    CLOUDDIVE_START_URL: "https://example.com/app?token=secret123",
    CLOUDDIVE_CHROME_EXTRA_ARGS: "--force-device-scale-factor=1.25 --force-dark-mode --remote-debugging-port=9999",
    CLOUDDIVE_TICKET_TTL_MS: "45m",
    CLOUDDIVE_SESSION_TTL_MS: "24h",
    CLOUDDIVE_AUTO_RETURN_MS: "90s",
    CLOUDDIVE_HUMAN_PACING_MIN_MS: "100",
    CLOUDDIVE_HUMAN_PACING_MAX_MS: "300",
    CLOUDDIVE_CONFIG_FILE_KEYS: "CLOUDDIVE_QUALITY,CLOUDDIVE_TZ",
    CLOUDDIVE_RUNTIME_OVERRIDE_KEYS: "CLOUDDIVE_LANG",
  };
  const resolved = resolveDesktopEnv(env);
  assert.equal(resolved.effectiveDesktopLang, "ja_JP.UTF-8");
  assert.equal(resolved.effectiveTimezone, "Asia/Tokyo");
  assert.equal(resolved.defaultLiveLang, "ja-JP");
  assert.equal(resolved.ticketTtlMs, 45 * 60_000);
  assert.equal(resolved.sessionTtlMs, 24 * 60 * 60_000);
  assert.equal(resolved.autoReturnMs, 90_000);
  assert.equal(resolved.humanPacingMinMs, 100);
  assert.equal(resolved.humanPacingMaxMs, 300);
  assert.equal(resolved.noProxy, "internal.local,10.0.0.0/8");
  assert.deepEqual(resolved.chromeExtraArgs, ["--force-device-scale-factor=1.25", "--force-dark-mode"]);

  const eff = buildEffectiveConfig(resolved, { env });
  assert.equal(eff.lang.source, "runtime");
  assert.equal(eff.lang.value, "ja_JP.UTF-8");
  assert.equal(eff.tz.source, "config_file");
  assert.equal(eff.tz.value, "Asia/Tokyo");
  assert.equal(eff.quality.source, "config_file");
  assert.equal(eff.quality.value, "sd");
  assert.equal(eff.region.source, "env");
  assert.equal(eff.region.value, "cn");
  assert.equal(eff.searchEngine.source, "region");
  assert.equal(eff.searchEngine.value, "baidu");
  assert.equal(eff.machineTier.source, "tier");
  assert.equal(eff.machineTier.value, "micro");
  assert.equal(eff.chromeRendererLimit.source, "tier");
  assert.equal(eff.agentPolicy.source, "default");
  assert.equal(eff.agentPolicy.value, "standard");

  // Proxy credentials & startUrl query MUST be redacted
  assert.equal(eff.proxy.value, "http://***@proxy.example.com:8080");
  assert.equal(eff.startUrl.value, "https://example.com/app");
  const serialized = JSON.stringify(eff);
  assert.equal(serialized.includes("SuperSecretProxyPass123"), false);
  assert.equal(serialized.includes("secret123"), false);

  // 2. CLOUDDIVE_CHROME_EXTRA_ARGS security filter rejects dangerous flags & shell metacharacters
  const badFlags = parseChromeExtraArgs(
    "--remote-debugging-port=9223 --user-data-dir=/tmp/evil --load-extension=/tmp/x --utility-cmd-prefix=sh --disable-web-security --force-dark-mode",
  );
  assert.equal(badFlags.valid, false);
  assert.deepEqual(badFlags.args, ["--force-dark-mode"]);
  assert.ok(badFlags.rejected.includes("--remote-debugging-port"));
  assert.ok(badFlags.rejected.includes("--user-data-dir"));
  assert.ok(badFlags.rejected.includes("--load-extension"));

  const shellInj = parseChromeExtraArgs("--force-dark-mode; $(id)");
  assert.equal(shellInj.valid, false);
  assert.deepEqual(shellInj.args, []);

  // 3. CLOUDDIVE_NO_PROXY rejects shell metacharacters
  const badNoProxy = parseNoProxySetting("localhost;rm -rf /");
  assert.equal(badNoProxy.valid, false);
  assert.equal(badNoProxy.noProxy, "");

  // 4. desktop-env.mjs --chrome-extra-args outputs NUL-delimited safe flags
  const cliOut = spawnSync(process.execPath, [join(RUNTIME_DIR, "desktop-env.mjs"), "--chrome-extra-args"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_CHROME_EXTRA_ARGS: "--force-dark-mode --mute-audio --user-data-dir=/tmp/x",
    },
  });
  assert.equal(cliOut.status, 0);
  assert.deepEqual(cliOut.stdout.split("\0").filter(Boolean), ["--force-dark-mode", "--mute-audio"]);
});

test("viewer-i18n.mjs 6-level resolution priority, 8-locale live voice mapping & clean copy", () => {
  const storeMap = new Map();
  const memStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
  };

  // Priority: ?lang > localStorage > serverViewerLang > derived from desktopLang > navigator.language > en
  assert.equal(
    resolveViewerLang({
      search: "?lang=en",
      storage: { getItem: () => "zh" },
      serverViewerLang: "zh",
      desktopLang: "zh_CN.UTF-8",
      navigatorObj: { language: "zh-CN" },
    }),
    "en",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: { getItem: () => "en" },
      serverViewerLang: "zh",
      desktopLang: "zh_CN.UTF-8",
      navigatorObj: { language: "zh-CN" },
    }),
    "en",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: memStorage,
      serverViewerLang: "zh",
      desktopLang: "en_US.UTF-8",
      navigatorObj: { language: "en-US" },
    }),
    "zh",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: memStorage,
      serverViewerLang: "auto",
      desktopLang: "zh_CN.UTF-8",
      navigatorObj: { language: "en-US" },
    }),
    "zh",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: memStorage,
      serverViewerLang: "auto",
      desktopLang: "ja_JP.UTF-8",
      navigatorObj: { language: "zh-CN" },
    }),
    "en",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: memStorage,
      serverViewerLang: "auto",
      desktopLang: "auto",
      navigatorObj: { language: "zh-CN" },
    }),
    "zh",
  );

  // applyServerDefaultViewerLang derives from desktopLang when serverLang is auto, never overwriting localStorage
  storeMap.clear();
  initViewerI18n({ search: "", storage: memStorage, navigatorObj: { language: "en-US" }, doc: null });
  assert.equal(getViewerLang(), "en");
  assert.equal(
    applyServerDefaultViewerLang("auto", { search: "", storage: memStorage, doc: null, desktopLang: "zh_CN.UTF-8" }),
    true,
  );
  assert.equal(getViewerLang(), "zh");
  assert.equal(memStorage.getItem(VIEWER_LANG_STORAGE_KEY), null);
  assert.equal(viewerDeriveLang("zh_TW.UTF-8"), "zh");
  assert.equal(deriveViewerLangFromDesktopLang("fr_FR.UTF-8"), "en");

  // 8-locale live voice language mapping
  const cases = [
    ["zh_CN.UTF-8", "cmn-CN"],
    ["zh_TW.UTF-8", "zh-TW"],
    ["en_US.UTF-8", "en-US"],
    ["ja_JP.UTF-8", "ja-JP"],
    ["ko_KR.UTF-8", "ko-KR"],
    ["fr_FR.UTF-8", "fr-FR"],
    ["de_DE.UTF-8", "de-DE"],
    ["es_ES.UTF-8", "es-ES"],
  ];
  for (const [deskLoc, expectedVoice] of cases) {
    assert.equal(getDefaultLiveVoiceLang("en", deskLoc), expectedVoice);
    assert.equal(deriveDefaultLiveVoiceLang(deskLoc, false), expectedVoice);
    assert.equal(deriveDefaultLiveLanguage({ CLOUDDIVE_LANG: deskLoc }), expectedVoice);
  }

  // Clean copy & missing key check
  assert.equal(t("lang.hint", null, "zh").includes("防风控"), false);
  assert.ok(t("browserBar.backendDockerTitle", null, "zh").includes("Docker"));
  assert.ok(t("browserBar.backendDockerTitle", null, "en").includes("Docker"));
});

test("server.mjs /desktop/locale & /viewer/locale: hot-sync, persistence, desktop restart, SSE broadcast, Origin 403 & injection guard", async (tCtx) => {
  const tmp = mkdtempSync(join(tmpdir(), "clouddive-w3-locale-"));
  tCtx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  const tokenDir = join(tmp, "var-lib-clouddive");
  const policyFile = join(tmp, "chrome-policy.json");
  const sessionLog = join(tmp, "session-calls.log");
  for (const d of [stateDir, runDir, workDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  // Fake desktop-session.sh recording stop/start calls & received LANG/TZ
  const fakeSession = join(tmp, "desktop-session.sh");
  writeFileSync(
    fakeSession,
    `#!/usr/bin/env bash
printf '%s|LANG=%s|TZ=%s|SE=%s\\n' "$1" "\${CLOUDDIVE_LANG:-}" "\${CLOUDDIVE_TZ:-}" "\${CLOUDDIVE_SEARCH_ENGINE:-}" >> "${sessionLog}"
`,
  );
  chmodSync(fakeSession, 0o755);

  const port = await getFreePort();
  const apiToken = "wave3-locale-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_SESSION_SCRIPT: fakeSession,
      CLOUDDIVE_CHROME_POLICY_FILE: policyFile,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_REGION: "global",
      CLOUDDIVE_PROXY: "http://bob:HiddenPass999@proxy.internal:3128",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  tCtx.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);

  // 1. Initial GET /desktop/locale & GET /status effectiveConfig redaction
  const loc0 = await fetch(`${base}/desktop/locale`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(loc0.ok, true);
  assert.equal(loc0.effectiveLang, "en_US.UTF-8");
  assert.equal(loc0.effectiveTimezone, "UTC");

  const status0 = await fetch(`${base}/status`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(status0.effectiveConfig.proxy.value, "http://***@proxy.internal:3128");
  assert.equal(JSON.stringify(status0).includes("HiddenPass999"), false);

  // 2. Subscribe to /viewer/events SSE before mutating locale
  const ticketRes = await fetch(`${base}/viewer-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: "{}",
  }).then((r) => r.json());
  const ticket = ticketRes.ticket;
  assert.ok(ticket);

  const sseAc = new AbortController();
  tCtx.after(() => sseAc.abort());
  const sseResp = await fetch(`${base}/viewer/events?ticket=${encodeURIComponent(ticket)}`, {
    signal: sseAc.signal,
  });
  assert.equal(sseResp.status, 200);
  const sseReader = sseResp.body.getReader();
  const sseChunks = [];
  const ssePump = (async () => {
    const dec = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await sseReader.read();
        if (done) break;
        sseChunks.push(dec.decode(value, { stream: true }));
      }
    } catch {}
  })();

  // 3. Reject cross-site POST /viewer/locale (403)
  const badOriginRes = await fetch(`${base}/viewer/locale?ticket=${encodeURIComponent(ticket)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://evil.example.com",
    },
    body: JSON.stringify({ lang: "ja" }),
  });
  assert.equal(badOriginRes.status, 403);

  // 4. Reject invalid / injection inputs (400)
  for (const badBody of [
    {},
    { lang: "ja;rm -rf /" },
    { tz: "../etc/passwd" },
    { viewerLang: "klingon" },
    { searchEngine: "yahoo" },
  ]) {
    const badRes = await fetch(`${base}/desktop/locale`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify(badBody),
    });
    assert.equal(badRes.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
  }

  // 5. Valid POST /desktop/locale hot-syncs state, persists 0600 file, restarts desktop, updates /exec, broadcasts SSE
  const updRes = await fetch(`${base}/desktop/locale`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      lang: "ja",
      tz: "Asia/Tokyo",
      viewerLang: "en",
      searchEngine: "duckduckgo",
      chromeTranslate: true,
      applyToDesktop: true,
    }),
  });
  assert.equal(updRes.status, 200);
  const updData = await updRes.json();
  assert.equal(updData.ok, true);
  assert.equal(updData.effectiveLang, "ja_JP.UTF-8");
  assert.equal(updData.effectiveChromeLang, "ja-JP");
  assert.equal(updData.effectiveTimezone, "Asia/Tokyo");
  assert.equal(updData.defaultLiveLang, "ja-JP");
  assert.equal(updData.searchEngine, "duckduckgo");
  assert.equal(updData.chromeTranslate, true);
  assert.equal(updData.desktopRestarted, true);
  assert.equal(updData.persisted, true);

  // Verify persisted file outside /workspace with 0600 perms
  const persistedFile = join(tokenDir, "runtime-locale.env");
  assert.ok(existsSync(persistedFile));
  assert.equal(statSync(persistedFile).mode & 0o777, 0o600);
  const parsedFile = parseRuntimeLocaleFile(persistedFile);
  assert.equal(parsedFile.CLOUDDIVE_LANG, "ja_JP.UTF-8");
  assert.equal(parsedFile.CLOUDDIVE_TZ, "Asia/Tokyo");

  // Verify desktop-session.sh was invoked with stop then start with updated locale
  const logLines = readFileSync(sessionLog, "utf8").trim().split("\n");
  assert.ok(logLines.some((l) => l.startsWith("stop|LANG=ja_JP.UTF-8|TZ=Asia/Tokyo")));
  assert.ok(logLines.some((l) => l.startsWith("start|LANG=ja_JP.UTF-8|TZ=Asia/Tokyo|SE=duckduckgo")));

  // Verify /exec inherits updated LANG & TZ
  const execRes = await fetch(`${base}/exec`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ command: 'printf "%s|%s" "$LANG" "$TZ"' }),
  }).then((r) => r.json());
  assert.equal(execRes.stdout, "ja_JP.UTF-8|Asia/Tokyo");

  // Verify /status effectiveConfig reports source="runtime"
  const status1 = await fetch(`${base}/status`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(status1.effectiveConfig.lang.value, "ja_JP.UTF-8");
  assert.equal(status1.effectiveConfig.lang.source, "runtime");
  assert.equal(status1.effectiveConfig.tz.value, "Asia/Tokyo");
  assert.equal(status1.effectiveConfig.tz.source, "runtime");

  // Verify Viewer GET/POST /viewer/locale same-origin works
  const vLocRes = await fetch(`${base}/viewer/locale?ticket=${encodeURIComponent(ticket)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${port}`,
    },
    body: JSON.stringify({ lang: "fr", applyToDesktop: false }),
  });
  assert.equal(vLocRes.status, 200);
  const vLocData = await vLocRes.json();
  assert.equal(vLocData.effectiveLang, "fr_FR.UTF-8");
  assert.equal(vLocData.desktopRestarted, false);

  // Verify SSE received locale event
  await new Promise((r) => setTimeout(r, 120));
  sseAc.abort();
  await ssePump;
  const sseText = sseChunks.join("");
  assert.ok(sseText.includes("event: locale"), `Expected SSE locale event in:\n${sseText}`);
  assert.ok(sseText.includes("ja_JP.UTF-8"));
});

test("docker-entrypoint.sh loads config.env (tracking keys, blocking secrets) and persisted runtime-locale.env", async (tCtx) => {
  const tmp = mkdtempSync(join(tmpdir(), "clouddive-w3-ep-"));
  tCtx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const workDir = join(tmp, "workspace");
  const tokenDir = join(tmp, "token-dir");
  const stateDir = join(tmp, "state");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true });

  const cfgFile = join(tmp, "config.env");
  writeFileSync(
    cfgFile,
    [
      "CLOUDDIVE_LANG=es_ES.UTF-8",
      "CLOUDDIVE_TZ=Europe/Madrid",
      "CLOUDDIVE_QUALITY=sd",
      "CLOUDDIVE_API_TOKEN=should-be-blocked-secret-token",
    ].join("\n") + "\n",
  );
  writeRuntimeLocaleFile(join(tokenDir, "runtime-locale.env"), {
    CLOUDDIVE_LANG: "ko_KR.UTF-8",
    CLOUDDIVE_TZ: "Asia/Seoul",
  });

  const capFile = join(tmp, "captured.env");
  const fakeBoot = join(tmp, "boot.sh");
  writeFileSync(
    fakeBoot,
    `#!/usr/bin/env bash
printf 'LANG=%s\\nTZ=%s\\nQUALITY=%s\\nCFG_KEYS=%s\\nRT_KEYS=%s\\n' \\
  "\${CLOUDDIVE_LANG:-}" "\${CLOUDDIVE_TZ:-}" "\${CLOUDDIVE_QUALITY:-}" \\
  "\${CLOUDDIVE_CONFIG_FILE_KEYS:-}" "\${CLOUDDIVE_RUNTIME_OVERRIDE_KEYS:-}" > "${capFile}"
`,
  );
  chmodSync(fakeBoot, 0o755);

  const mockPort = await getFreePort();
  const mockSrv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, viewerPath: "/viewer/index.html?ticket=v1.ok" }));
  });
  await new Promise((r) => mockSrv.listen(mockPort, "127.0.0.1", r));
  tCtx.after(() => mockSrv.close());

  // 1. With unset/auto -e, persisted runtime-locale.env wins over config.env; secret key in config.env is rejected
  const r1 = await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(mockPort),
      CLOUDDIVE_WORKSPACE: workDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_BOOT_BIN: fakeBoot,
      CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
      CLOUDDIVE_CONFIG_FILE: cfgFile,
      CLOUDDIVE_LANG: "auto",
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  });
  assert.match(r1.stderr, /ignoring disallowed key 'CLOUDDIVE_API_TOKEN'/);
  const cap1 = readFileSync(capFile, "utf8");
  assert.match(cap1, /^LANG=ko_KR\.UTF-8$/m);
  assert.match(cap1, /^TZ=Asia\/Seoul$/m);
  assert.match(cap1, /^QUALITY=sd$/m);
  assert.match(cap1, /CFG_KEYS=.*CLOUDDIVE_QUALITY/);
  assert.match(cap1, /RT_KEYS=.*CLOUDDIVE_LANG/);

  // 2. Explicit non-auto -e CLOUDDIVE_LANG overrides persisted runtime-locale.env on boot
  await execFileAsync("bash", [ENTRYPOINT_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      CLOUDDIVE_PORT: String(mockPort),
      CLOUDDIVE_WORKSPACE: workDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_BOOT_BIN: fakeBoot,
      CLOUDDIVE_VIEWER_BIN: VIEWER_SCRIPT,
      CLOUDDIVE_CONFIG_FILE: cfgFile,
      CLOUDDIVE_LANG: "de_DE.UTF-8",
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
    encoding: "utf8",
  });
  const cap2 = readFileSync(capFile, "utf8");
  assert.match(cap2, /^LANG=de_DE\.UTF-8$/m);
  assert.match(cap2, /^TZ=Asia\/Seoul$/m);
});

test("Cindy & Orca plugins expose clouddive_manage(operation='locale'), stay synced & keep version 0.6.1", () => {
  const ghost = JSON.parse(readFileSync(join(ROOT, "plugins/cindy-clouddive/ghost.json"), "utf8"));
  const orca = JSON.parse(readFileSync(join(ROOT, "plugins/orca-clouddive/orca-plugin.json"), "utf8"));
  assert.equal(ghost.version, "0.6.1");
  assert.equal(orca.version, "0.6.1");

  const manageTool = ghost.tools.find((tool) => tool.name === "clouddive_manage");
  assert.ok(manageTool);
  assert.ok(manageTool.parameters.properties.operation.enum.includes("locale"));
  assert.ok(manageTool.parameters.properties.lang);
  assert.ok(manageTool.parameters.properties.tz);
  assert.ok(manageTool.parameters.properties.applyToDesktop);

  const syncCheck = spawnSync(process.execPath, [join(ROOT, "scripts/sync-orca-plugin.mjs"), "--check"], {
    encoding: "utf8",
  });
  assert.equal(syncCheck.status, 0, syncCheck.stderr || syncCheck.stdout);

  const settingsJs = readFileSync(join(ROOT, "plugins/cindy-clouddive/ui/settings.js"), "utf8");
  assert.ok(settingsJs.includes("renderAdvancedLocaleSection"));
  assert.ok(settingsJs.includes("ui/set_locale"));
});
