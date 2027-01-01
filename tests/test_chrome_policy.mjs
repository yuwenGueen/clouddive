import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SUPPORTED_SYSTEM_LOCALES,
  buildChromeManagedPolicy,
  isSupportedSystemLocale,
  parseRegionSetting,
  parseViewerLangSetting,
  resolveDesktopEnv,
  toPublicDesktopEnvMeta,
  writeChromeManagedPolicyFile,
} from "../runtime/desktop-env.mjs";

const runtime = fileURLToPath(new URL("../runtime/", import.meta.url));
const cli = join(runtime, "desktop-env.mjs");
const session = readFileSync(join(runtime, "desktop-session.sh"), "utf8");
const docker = readFileSync(new URL("../docker/Dockerfile", import.meta.url), "utf8");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "clouddive-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("automatic search uses validated timezone or CNB, with Codespaces taking precedence", () => {
  for (const key of ["CNB_BUILD_ID", "CNB_REPO_SLUG", "CNB_WORKSPACE", "CNB_VSCODE_PROXY_URI"]) {
    assert.equal(resolveDesktopEnv({ [key]: "example" }).searchEngine, "baidu");
  }
  for (const TZ of ["Asia/Shanghai", "Asia/Chongqing", "Asia/Harbin", "Asia/Urumqi", "PRC"]) {
    const resolved = resolveDesktopEnv({ TZ, CLOUDDIVE_SEARCH_ENGINE: "Auto" });
    assert.deepEqual(resolved.warnings, []);
    assert.equal(resolved.searchEngine, "baidu");
    assert.equal(resolveDesktopEnv({ TZ, CODESPACES: "true" }).searchEngine, "google");
    assert.equal(resolveDesktopEnv({ TZ, CLOUDDIVE_TZ: "UTC" }).searchEngine, "google");
  }
  for (const value of ["constructor", "__proto__", "invalid"]) {
    const invalid = resolveDesktopEnv({ CLOUDDIVE_SEARCH_ENGINE: value, CNB_BUILD_ID: "1" });
    assert.equal(invalid.searchEngineMode, "auto");
    assert.equal(invalid.searchEngine, "baidu");
    assert.match(invalid.warnings.join(), /CLOUDDIVE_SEARCH_ENGINE/);
  }
});

test("translation accepts strict boolean spellings, defaults to off and warns on invalid values", () => {
  for (const value of ["1", "true", "Yes", "ON", "0", "false", "no", "Off", undefined, "all", "none", "bad"]) {
    const resolved = resolveDesktopEnv({ CLOUDDIVE_CHROME_TRANSLATE: value });
    const enabled = ["1", "true", "Yes", "ON"].includes(value);
    assert.equal(resolved.chromeTranslate, enabled);
    assert.equal(buildChromeManagedPolicy(resolved).TranslateEnabled, enabled);
    assert.equal(resolved.warnings.join().includes("CLOUDDIVE_CHROME_TRANSLATE"), ["all", "none", "bad"].includes(value));
  }
});

test("explicit providers override deployment defaults for both search and suggestions", () => {
  for (const [id, name, keyword, search, suggest] of [
    ["baidu", "百度", "baidu.com", "www.baidu.com/s?wd={searchTerms}", "suggestion.baidu.com/su?wd={searchTerms}&action=opensearch"],
    ["bing", "Bing", "bing.com", "www.bing.com/search?q={searchTerms}", "api.bing.com/osjson.aspx?query={searchTerms}"],
    ["google", "Google", "google.com", "www.google.com/search?q={searchTerms}", "www.google.com/complete/search?client=chrome&q={searchTerms}"],
    ["duckduckgo", "DuckDuckGo", "duckduckgo.com", "duckduckgo.com/?q={searchTerms}", "duckduckgo.com/ac/?q={searchTerms}&type=list"],
  ]) {
    const config = resolveDesktopEnv({
      CLOUDDIVE_SEARCH_ENGINE: id.toUpperCase(),
      CODESPACES: id === "baidu" ? "true" : "false",
      CNB_BUILD_ID: "1",
    });
    assert.equal(config.searchEngineMode, id);
    assert.equal(config.searchEngine, id);
    const policy = buildChromeManagedPolicy(config);
    assert.equal(policy.DefaultSearchProviderEnabled, true);
    assert.equal(policy.DefaultSearchProviderName, name);
    assert.equal(policy.DefaultSearchProviderKeyword, keyword);
    assert.equal(policy.DefaultSearchProviderSearchURL, "https://" + search);
    assert.equal(policy.DefaultSearchProviderSuggestURL, "https://" + suggest);
    assert.deepEqual(policy.DefaultSearchProviderEncodings, ["UTF-8"]);
  }
});

test("desktop policy suppresses prompts while keeping regular browser features available", () => {
  const policy = buildChromeManagedPolicy(resolveDesktopEnv({}));
  assert.equal(policy.DownloadDirectory, "/workspace/downloads");
  assert.equal(policy.BrowserSignin, 0);
  for (const key of ["DefaultNotificationsSetting", "DefaultGeolocationSetting", "NetworkPredictionOptions"]) {
    assert.equal(policy[key], 2);
  }
  for (const key of ["SearchSuggestEnabled", "SyncDisabled", "ShowFullUrlsInAddressBar"]) {
    assert.equal(policy[key], true);
  }
  for (const key of [
    "TranslateEnabled", "SpellcheckEnabled", "PasswordManagerEnabled", "AutofillAddressEnabled",
    "AutofillCreditCardEnabled", "PaymentMethodQueryEnabled", "PromotionalTabsEnabled",
    "WelcomePageOnOSUpgradeEnabled", "DefaultBrowserSettingEnabled", "PrivacySandboxPromptEnabled",
    "PrivacySandboxSiteEnabledAdsEnabled", "PrivacySandboxAdMeasurementEnabled", "PrivacySandboxAdTopicsEnabled",
    "ShoppingListEnabled", "SideSearchEnabled", "MetricsReportingEnabled", "FeedbackSurveysEnabled",
    "UserFeedbackAllowed", "UrlKeyedAnonymizedDataCollectionEnabled", "SafeBrowsingExtendedReportingEnabled",
    "ComponentUpdatesEnabled", "BackgroundModeEnabled", "PromptForDownload",
  ]) assert.equal(policy[key], false, key);
  assert.doesNotMatch(Object.keys(policy).join(), /Extension|Capture|FileSelection|Printing|Microphone|Camera/);
});

test("CLI and library publish identical readable JSON and skip unchanged writes", (t) => {
  const workspaceDir = join(tempDir(t), "work space");
  const path = join(workspaceDir, "managed", "clouddive.json");
  const env = { CLOUDDIVE_SEARCH_ENGINE: "duckduckgo", CLOUDDIVE_CHROME_TRANSLATE: "yes" };
  const policy = buildChromeManagedPolicy(resolveDesktopEnv(env), { workspaceDir });
  const write = (...args) => spawnSync(process.execPath, [cli, "--write-chrome-policy", ...args], { env, encoding: "utf8" });
  const first = write(path, "--workspace", workspaceDir);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), "updated");
  assert.equal(statSync(path).mode & 0o777, 0o644);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), policy);
  assert.equal(policy.DownloadDirectory, join(workspaceDir, "downloads"));
  utimesSync(path, 1, 1);
  assert.equal(write(path, "--workspace", workspaceDir).stdout.trim(), "unchanged");
  assert.equal(writeChromeManagedPolicyFile(path, policy), false);
  assert.equal(statSync(path).mtimeMs, 1000);
  assert.equal(writeChromeManagedPolicyFile(path, buildChromeManagedPolicy(resolveDesktopEnv({}))), true);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).DefaultSearchProviderKeyword, "google.com");
  assert.equal(write().status, 2);
  assert.equal(write(path, "--workspace").status, 2);
  assert.equal(write(join(path, "child")).status, 1);
});

test("session applies effective locales and policy before starting desktop processes", (t) => {
  const workspace = tempDir(t);
  const file = join(workspace, "managed", "clouddive.json");
  // Execute only the environment setup, without creating X11, D-Bus or browser processes.
  const end = session.indexOf('mkdir -p "$STATE_DIR"');
  assert.ok(end > session.indexOf("--print-unset"));
  const script = session.slice(0, end) + '\nprintenv\n';
  const launch = (overrides) => spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, LANG: "C.UTF-8", LC_ALL: "C.UTF-8",
      CLOUDDIVE_RUNTIME_DIR: runtime, CLOUDDIVE_WORKSPACE: workspace, CLOUDDIVE_RUN_DIR: workspace,
      CLOUDDIVE_CHROME_POLICY_FILE: file, CNB_BUILD_ID: "1", ...overrides,
    },
  });
  const first = launch({});
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /^(LC_ALL=|CLOUDDIVE_)/m);
  assert.match(first.stdout, /^LANG=zh_CN.UTF-8$/m);
  assert.match(first.stdout, /^LANGUAGE=zh_CN:zh$/m);
  assert.match(first.stdout, /^DESK_CHROME_TRANSLATE=0$/m);
  const policy = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(policy.DefaultSearchProviderKeyword, "baidu.com");
  assert.equal(policy.DownloadDirectory, join(workspace, "downloads"));
  const fallback = launch({
    CLOUDDIVE_CHROME_POLICY_FILE: join(file, "child"), CODESPACES: "true", CLOUDDIVE_CHROME_TRANSLATE: "yes",
  });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stderr, /warning: .*Chrome/);
  assert.match(fallback.stdout, /^LANG=en_US\.UTF-8$/m);
  assert.match(fallback.stdout, /^DESK_CHROME_TRANSLATE=1$/m);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), policy);

  // Built-in Japanese locale sets LANG=ja_JP.UTF-8 with LC_ALL unset and Chrome lang ja-JP
  const jaRun = launch({ CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_LANG: "ja", CLOUDDIVE_TZ: "Asia/Tokyo" });
  assert.equal(jaRun.status, 0, jaRun.stderr);
  assert.doesNotMatch(jaRun.stdout, /^LC_ALL=/m);
  assert.match(jaRun.stdout, /^LANG=ja_JP\.UTF-8$/m);
  assert.match(jaRun.stdout, /^LANGUAGE=ja_JP:ja$/m);
  assert.match(jaRun.stdout, /^TZ=Asia\/Tokyo$/m);

  // Rare unbuilt locale (pt-BR) safely falls back system LANG/LC_ALL to C.UTF-8 while keeping Chrome --lang=pt-BR
  const rareRun = launch({ CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_LANG: "pt-BR" });
  assert.equal(rareRun.status, 0, rareRun.stderr);
  assert.match(rareRun.stdout, /^LANG=C\.UTF-8$/m);
  assert.match(rareRun.stdout, /^LC_ALL=C\.UTF-8$/m);
  assert.match(rareRun.stdout, /^LANGUAGE=pt_BR:pt$/m);
  assert.equal(resolveDesktopEnv({ CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_LANG: "pt-BR" }).effectiveChromeLang, "pt-BR");
});

test("CLOUDDIVE_REGION switches global/cn presets while preserving explicit overrides and CNB/Codespaces auto behavior", () => {
  assert.deepEqual(parseRegionSetting(undefined), { region: "auto", valid: true, warning: null });
  assert.deepEqual(parseRegionSetting("AUTO"), { region: "auto", valid: true, warning: null });
  assert.deepEqual(parseRegionSetting("global"), { region: "global", valid: true, warning: null });
  assert.deepEqual(parseRegionSetting("CN"), { region: "cn", valid: true, warning: null });
  const bad = parseRegionSetting("mars");
  assert.equal(bad.valid, false);
  assert.equal(bad.region, "auto");
  assert.match(bad.warning, /CLOUDDIVE_REGION/);

  // Docker default (auto) -> global (Google + en_US.UTF-8 + UTC)
  const dockerDefault = resolveDesktopEnv({ CLOUDDIVE_BACKEND: "docker" });
  assert.equal(dockerDefault.region, "auto");
  assert.equal(dockerDefault.effectiveRegion, "global");
  assert.equal(dockerDefault.searchEngine, "google");
  assert.equal(dockerDefault.effectiveDesktopLang, "en_US.UTF-8");
  assert.equal(dockerDefault.effectiveChromeLang, "en-US");
  assert.equal(dockerDefault.effectiveTimezone, "UTC");
  assert.equal(buildChromeManagedPolicy(dockerDefault).DefaultSearchProviderKeyword, "google.com");

  // Docker auto + explicit China timezone keeps timezone linkage
  const dockerAutoCnTz = resolveDesktopEnv({ CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_TZ: "Asia/Shanghai" });
  assert.equal(dockerAutoCnTz.effectiveRegion, "cn");
  assert.equal(dockerAutoCnTz.searchEngine, "baidu");
  assert.equal(dockerAutoCnTz.effectiveDesktopLang, "zh_CN.UTF-8");
  assert.equal(dockerAutoCnTz.effectiveTimezone, "Asia/Shanghai");

  // CLOUDDIVE_REGION=cn forces China preset even when host TZ=UTC
  const dockerCn = resolveDesktopEnv({ CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_REGION: "cn", TZ: "UTC" });
  assert.equal(dockerCn.region, "cn");
  assert.equal(dockerCn.effectiveRegion, "cn");
  assert.equal(dockerCn.searchEngine, "baidu");
  assert.equal(dockerCn.effectiveDesktopLang, "zh_CN.UTF-8");
  assert.equal(dockerCn.effectiveChromeLang, "zh-CN");
  assert.equal(dockerCn.effectiveTimezone, "Asia/Shanghai");
  assert.equal(buildChromeManagedPolicy(dockerCn).DefaultSearchProviderKeyword, "baidu.com");
  const cnPub = toPublicDesktopEnvMeta(dockerCn);
  assert.equal(cnPub.region, "cn");
  assert.equal(cnPub.effectiveRegion, "cn");
  assert.equal(cnPub.searchEngine, "baidu");

  // CLOUDDIVE_REGION=global forces global preset even when host TZ=Asia/Shanghai
  const dockerGlobal = resolveDesktopEnv({ CLOUDDIVE_BACKEND: "docker", CLOUDDIVE_REGION: "global", TZ: "Asia/Shanghai" });
  assert.equal(dockerGlobal.region, "global");
  assert.equal(dockerGlobal.effectiveRegion, "global");
  assert.equal(dockerGlobal.searchEngine, "google");
  assert.equal(dockerGlobal.effectiveDesktopLang, "en_US.UTF-8");
  assert.equal(dockerGlobal.effectiveChromeLang, "en-US");
  assert.equal(dockerGlobal.effectiveTimezone, "UTC");
  assert.equal(buildChromeManagedPolicy(dockerGlobal).DefaultSearchProviderKeyword, "google.com");

  // Explicit overrides always win over CLOUDDIVE_REGION
  const cnOverride = resolveDesktopEnv({
    CLOUDDIVE_BACKEND: "docker",
    CLOUDDIVE_REGION: "cn",
    CLOUDDIVE_SEARCH_ENGINE: "bing",
    CLOUDDIVE_TZ: "Asia/Tokyo",
    CLOUDDIVE_LANG: "ja",
  });
  assert.equal(cnOverride.region, "cn");
  assert.equal(cnOverride.searchEngine, "bing");
  assert.equal(cnOverride.effectiveTimezone, "Asia/Tokyo");
  assert.equal(cnOverride.effectiveDesktopLang, "ja_JP.UTF-8");

  const globalOverride = resolveDesktopEnv({
    CLOUDDIVE_BACKEND: "docker",
    CLOUDDIVE_REGION: "global",
    CLOUDDIVE_SEARCH_ENGINE: "baidu",
    CLOUDDIVE_TZ: "Asia/Shanghai",
    CLOUDDIVE_LANG: "zh-CN",
  });
  assert.equal(globalOverride.region, "global");
  assert.equal(globalOverride.searchEngine, "baidu");
  assert.equal(globalOverride.effectiveTimezone, "Asia/Shanghai");
  assert.equal(globalOverride.effectiveDesktopLang, "zh_CN.UTF-8");

  // CNB & GitHub Codespaces auto behavior remains 100% preserved
  const cnbAuto = resolveDesktopEnv({ CNB_BUILD_ID: "b1", CLOUDDIVE_REGION: "auto" });
  assert.equal(cnbAuto.effectiveRegion, "cn");
  assert.equal(cnbAuto.searchEngine, "baidu");
  assert.equal(cnbAuto.effectiveDesktopLang, "zh_CN.UTF-8");
  assert.equal(cnbAuto.effectiveTimezone, "Asia/Shanghai");

  const ghAuto = resolveDesktopEnv({ CODESPACES: "true", TZ: "Asia/Shanghai", CLOUDDIVE_REGION: "auto" });
  assert.equal(ghAuto.effectiveRegion, "global");
  assert.equal(ghAuto.searchEngine, "google");
  assert.equal(ghAuto.effectiveDesktopLang, "en_US.UTF-8");
  assert.equal(ghAuto.effectiveTimezone, "UTC");
});

test("image verifies its default policy, 8 built-in UTF-8 locales, and session starts the IME before Chrome", () => {
  assert.deepEqual(SUPPORTED_SYSTEM_LOCALES, [
    "en_US.UTF-8",
    "zh_CN.UTF-8",
    "zh_TW.UTF-8",
    "ja_JP.UTF-8",
    "ko_KR.UTF-8",
    "fr_FR.UTF-8",
    "de_DE.UTF-8",
    "es_ES.UTF-8",
  ]);
  for (const loc of SUPPORTED_SYSTEM_LOCALES) {
    assert.equal(isSupportedSystemLocale(loc), true, loc);
  }
  assert.equal(isSupportedSystemLocale("C.UTF-8"), true);
  assert.equal(isSupportedSystemLocale("pt_BR.UTF-8"), false);

  assert.deepEqual(parseViewerLangSetting(undefined), { viewerLang: "auto", valid: true, warning: null });
  assert.deepEqual(parseViewerLangSetting("zh"), { viewerLang: "zh", valid: true, warning: null });
  assert.deepEqual(parseViewerLangSetting("en-US"), { viewerLang: "en", valid: true, warning: null });
  assert.equal(parseViewerLangSetting("fr").valid, false);

  const path = "/etc/opt/chrome/policies/managed/clouddive.json";
  assert.ok(docker.indexOf("--write-chrome-policy") > docker.indexOf("COPY runtime/"));
  assert.ok(docker.includes("CLOUDDIVE_SEARCH_ENGINE=google CLOUDDIVE_CHROME_TRANSLATE=0"));
  assert.ok(docker.includes("chmod 644 " + path));
  assert.ok(docker.includes("test -f " + path));
  assert.match(docker, /jq -e .*DefaultSearchProviderKeyword == "google\.com".*TranslateEnabled.*DownloadDirectory/);
  assert.match(docker, /en_US\\\|zh_CN\\\|zh_TW\\\|ja_JP\\\|ko_KR\\\|fr_FR\\\|de_DE\\\|es_ES/);
  assert.match(docker, /for loc in en_US zh_CN zh_TW ja_JP ko_KR fr_FR de_DE es_ES/);
  assert.ok(session.includes("CLOUDDIVE_CHROME_POLICY_FILE:-" + path));
  assert.ok(session.indexOf("--write-chrome-policy") < session.indexOf("--print-unset"));
  assert.match(session, /fcitx5 -d\s+sleep 0\.2/);
  assert.match(session, /ensure_dbus\s+ensure_pulseaudio\s+ensure_desktop_shell\s+ensure_chrome/);
  assert.ok(session.includes('chrome_args+=("--lang=${DESK_CHROME_LANG}")'));
  assert.ok(session.includes('"--log-level=3"'), "desktop-session.sh should reduce noisy non-fatal Chrome stderr logs via --log-level=3");
  assert.equal(session.includes("--disable-webgl"), false, "desktop-session.sh must not disable WebGL");
  assert.equal(session.includes("--disable-webrtc"), false, "desktop-session.sh must not disable WebRTC");
});
