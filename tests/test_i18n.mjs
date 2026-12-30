#!/usr/bin/env node
// Automated tests for CloudDive two-layer i18n architecture:
//   Outer layer: Viewer Web Console + Live Shell dynamic zh/en switching, priority resolution,
//                key/placeholder parity, zero untranslated Chinese in English mode, unlock SSR,
//                feedback bilingual copy, and asset serving.
//   Inner layer: Linux desktop & Chrome CLOUDDIVE_LANG=auto / CLOUDDIVE_TZ=auto vs explicit
//                overrides across CNB / GitHub / Codespaces / local, stable boot export,
//                CLOUDDIVE_LIVE_LANG linkage, and strict isolation from Viewer language switches.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MESSAGES,
  VIEWER_LANG_STORAGE_KEY,
  applyDomI18n,
  detectBrowserLang,
  getDefaultLiveVoiceLang,
  getViewerLang,
  initViewerI18n,
  localizeCapabilityBadge,
  localizeModelHint,
  localizeProviderLabel,
  localizeRegionHint,
  localizeServerMessage,
  normalizeViewerLang,
  onViewerLangChange,
  resolveViewerLang,
  setViewerLang,
  t,
  toLocaleForLang,
  toggleViewerLang,
} from "../runtime/viewer-i18n.mjs";
import {
  parseLangConfig,
  resolveDesktopEnv,
  toPublicDesktopEnvMeta,
  validateTimezone,
} from "../runtime/desktop-env.mjs";
import {
  deriveDefaultLiveLanguage,
  resolveLiveProviderConfig,
} from "../runtime/live-providers.mjs";
import {
  buildFeedbackIssueBody,
  buildFeedbackPrefillUrl,
  createFeedbackController,
} from "../runtime/feedback.mjs";
import { createCopilotServer } from "../live/copilot-server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RUNTIME_DIR = join(ROOT, "runtime");
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

// Intentional Chinese labels allowed in English UI (only language switcher button, endonym, & tooltip)
const ALLOWED_EN_CJK_KEYS = new Set([
  "lang.zh",
  "lang.toggleToZh",
  "lang.toggleTitle",
]);

function extractPlaceholders(str) {
  const set = new Set();
  for (const m of String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    set.add(m[1]);
  }
  return [...set].sort();
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Viewer i18n catalog parity, placeholder parity & zero CJK in English
// ---------------------------------------------------------------------------
test("viewer-i18n catalog has 100% zh/en key & placeholder parity and zero stray Chinese in en", () => {
  const zhKeys = Object.keys(MESSAGES.zh).sort();
  const enKeys = Object.keys(MESSAGES.en).sort();
  assert.ok(zhKeys.length >= 250, `Expected rich bilingual catalog, got ${zhKeys.length} keys`);
  assert.deepEqual(enKeys, zhKeys, "zh and en message catalogs must have identical keys");

  const placeholderMismatches = [];
  const strayCjkInEn = [];
  for (const key of zhKeys) {
    const zhVal = MESSAGES.zh[key];
    const enVal = MESSAGES.en[key];
    assert.equal(typeof zhVal, "string", `zh[${key}] must be string`);
    assert.equal(typeof enVal, "string", `en[${key}] must be string`);
    assert.ok(zhVal.length > 0, `zh[${key}] must be non-empty`);
    assert.ok(enVal.length > 0, `en[${key}] must be non-empty`);
    const zhPh = extractPlaceholders(zhVal);
    const enPh = extractPlaceholders(enVal);
    if (zhPh.join(",") !== enPh.join(",")) {
      placeholderMismatches.push(`${key}: zh=[${zhPh}] en=[${enPh}]`);
    }
    if (CJK_RE.test(enVal) && !ALLOWED_EN_CJK_KEYS.has(key)) {
      strayCjkInEn.push(`${key}: ${enVal}`);
    }
  }
  assert.deepEqual(placeholderMismatches, [], "Placeholder mismatch between zh and en");
  assert.deepEqual(strayCjkInEn, [], "Untranslated Chinese characters found in English catalog");
});

// ---------------------------------------------------------------------------
// 2. Language resolution priority: ?lang > localStorage > navigator.language > en
// ---------------------------------------------------------------------------
test("resolveViewerLang enforces exact priority ?lang > localStorage > navigator.language > en", () => {
  assert.equal(normalizeViewerLang("zh"), "zh");
  assert.equal(normalizeViewerLang("zh-CN"), "zh");
  assert.equal(normalizeViewerLang("zh_TW"), "zh");
  assert.equal(normalizeViewerLang("zh-Hans"), "zh");
  assert.equal(normalizeViewerLang("en"), "en");
  assert.equal(normalizeViewerLang("en-US"), "en");
  assert.equal(normalizeViewerLang("EN_GB"), "en");
  assert.equal(normalizeViewerLang("fr-FR"), "");
  assert.equal(normalizeViewerLang(""), "");

  assert.equal(detectBrowserLang({ language: "zh-CN" }), "zh");
  assert.equal(detectBrowserLang({ languages: ["zh-Hans-CN", "en-US"] }), "zh");
  assert.equal(detectBrowserLang({ language: "en-US" }), "en");
  assert.equal(detectBrowserLang({ language: "ja-JP" }), "en");
  assert.equal(detectBrowserLang({ language: "de-DE" }), "en");
  assert.equal(detectBrowserLang({}), "");

  // Priority 1: ?lang overrides both localStorage and navigator.language
  assert.equal(
    resolveViewerLang({
      search: "?ticket=abc&lang=en",
      storage: createMemoryStorage({ [VIEWER_LANG_STORAGE_KEY]: "zh" }),
      navigatorObj: { language: "zh-CN" },
    }),
    "en",
  );
  assert.equal(
    resolveViewerLang({
      search: "?lang=zh-CN",
      storage: createMemoryStorage({ [VIEWER_LANG_STORAGE_KEY]: "en" }),
      navigatorObj: { language: "en-US" },
    }),
    "zh",
  );

  // Priority 2: localStorage overrides navigator.language when ?lang is absent or invalid
  assert.equal(
    resolveViewerLang({
      search: "?lang=invalid",
      storage: createMemoryStorage({ [VIEWER_LANG_STORAGE_KEY]: "zh" }),
      navigatorObj: { language: "en-US" },
    }),
    "zh",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: createMemoryStorage({ [VIEWER_LANG_STORAGE_KEY]: "en" }),
      navigatorObj: { language: "zh-CN" },
    }),
    "en",
  );

  // Priority 3: navigator.language when neither ?lang nor localStorage is set
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: createMemoryStorage(),
      navigatorObj: { language: "zh-HK" },
    }),
    "zh",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: createMemoryStorage(),
      navigatorObj: { language: "fr-FR" },
    }),
    "en",
  );
  assert.equal(
    resolveViewerLang({
      search: "",
      storage: createMemoryStorage(),
      navigatorObj: null,
    }),
    "en",
  );
});

// ---------------------------------------------------------------------------
// 3. Live switching, localStorage persistence, DOM i18n, and helper translations
// ---------------------------------------------------------------------------
test("initViewerI18n / setViewerLang / toggleViewerLang persist to localStorage and update DOM live", (tCtx) => {
  const prevLang = getViewerLang();
  tCtx.after(() => {
    setViewerLang(prevLang, { persist: false });
  });

  const storage = createMemoryStorage();
  const mockEls = [
    {
      attrs: { "data-i18n": "hud.toolsBtn" },
      textContent: "工具",
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
    },
    {
      attrs: { "data-i18n-title": "lang.toggleTitle", "data-i18n-aria-label": "lang.toggleTitle" },
      title: "",
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
    },
    {
      attrs: { "data-i18n-placeholder": "chat.inputPlaceholder" },
      placeholder: "",
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
    },
  ];
  const mockDoc = {
    documentElement: {
      lang: "zh-CN",
      setAttribute(k, v) { this[k] = String(v); },
    },
    querySelectorAll(sel) {
      const m = /^\[([a-z0-9-]+)\]$/.exec(sel);
      if (!m) return [];
      return mockEls.filter((el) => Object.hasOwn(el.attrs, m[1]));
    },
  };

  const events = [];
  const off = onViewerLangChange((lang) => events.push(lang));
  tCtx.after(off);

  const initial = initViewerI18n({
    search: "?lang=en",
    storage,
    navigatorObj: { language: "zh-CN" },
    doc: mockDoc,
  });
  assert.equal(initial, "en");
  assert.equal(getViewerLang(), "en");
  assert.equal(getDefaultLiveVoiceLang("en"), "en-US");
  assert.equal(getDefaultLiveVoiceLang("zh"), "cmn-CN");
  assert.equal(toLocaleForLang("en"), "en-US");
  assert.equal(toLocaleForLang("zh"), "zh-CN");
  assert.equal(mockDoc.documentElement.lang, "en");
  assert.equal(mockEls[0].textContent, MESSAGES.en["hud.toolsBtn"]);
  assert.equal(mockEls[1].attrs.title, MESSAGES.en["lang.toggleTitle"]);
  assert.equal(mockEls[2].placeholder, MESSAGES.en["chat.inputPlaceholder"]);
  assert.equal(CJK_RE.test(mockEls[0].textContent), false);
  assert.equal(CJK_RE.test(mockEls[2].placeholder), false);

  // Toggle live from en -> zh without reload
  const next = toggleViewerLang({ storage, doc: mockDoc });
  assert.equal(next, "zh");
  assert.equal(storage.getItem(VIEWER_LANG_STORAGE_KEY), "zh");
  assert.equal(mockDoc.documentElement.lang, "zh-CN");
  assert.equal(mockEls[0].textContent, MESSAGES.zh["hud.toolsBtn"]);
  assert.deepEqual(events, ["zh"]);

  // Toggle back zh -> en
  const back = setViewerLang("en", { storage, doc: mockDoc });
  assert.equal(back, "en");
  assert.equal(storage.getItem(VIEWER_LANG_STORAGE_KEY), "en");
  applyDomI18n(mockDoc, "en");
  assert.equal(mockEls[0].textContent, MESSAGES.en["hud.toolsBtn"]);

  // Server/provider/capability/model localizers produce clean English with zero Chinese
  assert.equal(CJK_RE.test(localizeProviderLabel("qwen", "通义千问（百炼）", "en")), false);
  assert.equal(CJK_RE.test(localizeProviderLabel("cnb", "CNB 内置 AI", "en")), false);
  assert.equal(CJK_RE.test(localizeRegionHint("国内直连", "en")), false);
  assert.equal(CJK_RE.test(localizeModelHint("需填模型名或接入点 ID (如 ep-... / doubao-seed-1-6-250615)", "en")), false);
  assert.equal(CJK_RE.test(localizeCapabilityBadge("recommended", "工具 + 视觉", "en")), false);
  const enServerSamples = [
    "打开页面",
    "人工接管中，请点击 Return to Agent",
    "请完成登录或验证，完成后点击画面底部的「✓ Done · Return to Agent」(Alt+Shift+R)。",
    "API Key 无效或已过期，请检查后重试。",
    "CNB 内置 AI 连通正常（120ms）",
  ];
  for (const sample of enServerSamples) {
    const localized = localizeServerMessage(sample, "en");
    assert.ok(localized && localized.length > 0);
    assert.equal(CJK_RE.test(localized), false, `Expected clean English for '${sample}', got '${localized}'`);
  }
});

// ---------------------------------------------------------------------------
// 4. Exhaustive static audit: EVERY data-i18n* and t("...") key exists &
//    English mode leaves ZERO untranslated Chinese text in viewer.html & live/index.html
// ---------------------------------------------------------------------------
test("all viewer & live files reference valid i18n keys and English mode has zero untranslated Chinese UI", () => {
  const files = [
    "runtime/viewer.html",
    "runtime/viewer-drawer.mjs",
    "runtime/viewer-chat.mjs",
    "runtime/viewer-overlay.mjs",
    "runtime/viewer-audio.mjs",
    "runtime/live-audio.mjs",
    "live/index.html",
  ];

  const missingKeys = [];
  for (const rel of files) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    for (const m of src.matchAll(/\bdata-i18n(?:-(?:title|placeholder|aria-label|alt))?="([^"]+)"/g)) {
      const key = m[1];
      if (!Object.hasOwn(MESSAGES.zh, key) || !Object.hasOwn(MESSAGES.en, key)) {
        missingKeys.push(`${rel}: attr ${key}`);
      }
    }
    for (const m of src.matchAll(/(?:^|[^a-zA-Z0-9_$.])(?:t|tr)\(\s*["']([a-zA-Z0-9_.-]+)["']/g)) {
      const key = m[1];
      if (!Object.hasOwn(MESSAGES.zh, key) || !Object.hasOwn(MESSAGES.en, key)) {
        missingKeys.push(`${rel}: call ${key}`);
      }
    }
  }
  assert.deepEqual(missingKeys, [], "Missing i18n keys referenced in UI files");

  // HTML markup audit: strip <script>, <style>, and comments from viewer.html & live/index.html.
  // Verify that EVERY element containing static Chinese text or Chinese title/placeholder/aria-label
  // is annotated with a corresponding data-i18n* attribute (except native language option names or switcher button).
  for (const rel of ["runtime/viewer.html", "live/index.html"]) {
    const html = readFileSync(join(ROOT, rel), "utf8");
    const bodyMatch = /<body[\s\S]*<\/body>/i.exec(html);
    assert.ok(bodyMatch, `${rel} must have <body>`);
    const bodyClean = bodyMatch[0]
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "");

    // Check every tag with Chinese in title/placeholder/aria-label/alt has matching data-i18n-*
    for (const tagM of bodyClean.matchAll(/<([a-zA-Z0-9-]+)([^>]*)>/g)) {
      const attrs = tagM[2];
      for (const attr of ["title", "placeholder", "aria-label", "alt"]) {
        const am = new RegExp(`\\b${attr}="([^"]*)"`).exec(attrs);
        if (am && CJK_RE.test(am[1])) {
          assert.ok(
            attrs.includes(`data-i18n-${attr}=`),
            `${rel}: element with Chinese ${attr}="${am[1]}" is missing data-i18n-${attr}`,
          );
        }
      }
    }

    // Check every leaf element with Chinese text content has data-i18n
    for (const elM of bodyClean.matchAll(/<([a-zA-Z0-9-]+)([^>]*)>([^<]+)<\/\1>/g)) {
      const [, tag, attrs, text] = elM;
      const trimmed = text.trim();
      if (!trimmed || !CJK_RE.test(trimmed)) continue;
      if (tag === "option" && /value="(?:cmn-CN|zh-CN|en-US|ja-JP|ko-KR)"/.test(attrs)) continue;
      assert.ok(
        attrs.includes("data-i18n="),
        `${rel}: <${tag}> with Chinese text "${trimmed}" is missing data-i18n`,
      );
    }

    // Verify language switcher button is present
    assert.ok(html.includes('id="langToggleBtn"'), `${rel} must include #langToggleBtn`);
  }

  // Verify zero stray Chinese string literals in JS modules (outside comments)
  for (const rel of [
    "runtime/viewer-drawer.mjs",
    "runtime/viewer-chat.mjs",
    "runtime/viewer-overlay.mjs",
    "runtime/viewer-audio.mjs",
  ]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    const noComments = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.equal(
      CJK_RE.test(noComments),
      false,
      `${rel} must not hardcode untranslated Chinese UI strings outside comments`,
    );
  }

  // Security & public MIT hygiene on viewer-i18n.mjs
  const i18nSrc = readFileSync(join(RUNTIME_DIR, "viewer-i18n.mjs"), "utf8");
  assert.equal(i18nSrc.includes("innerHTML"), false, "viewer-i18n.mjs must never use innerHTML");
  assert.equal(i18nSrc.includes("CLOUDDIVE_API_TOKEN"), false, "viewer-i18n.mjs must never reference CLOUDDIVE_API_TOKEN");
  assert.equal(/\bmuze\b|\bcindy\b|\borca\b|\bworkbuddy\b/i.test(i18nSrc), false, "viewer-i18n.mjs must remain open-source clean");
});

// ---------------------------------------------------------------------------
// 5. Inner layer: CLOUDDIVE_LANG=auto & CLOUDDIVE_TZ=auto vs explicit overrides
//    and strict isolation from Viewer language switching
// ---------------------------------------------------------------------------
test("desktop-env.mjs resolves CLOUDDIVE_LANG=auto / CLOUDDIVE_TZ=auto and explicit values cleanly", () => {
  // Pure parsers accept 'auto' case-insensitively with exact backward-compatible shapes
  assert.deepEqual(parseLangConfig("auto"), {
    desktopLang: "",
    chromeLang: "",
    language: "",
    valid: true,
    warning: null,
  });
  assert.deepEqual(parseLangConfig("AUTO"), {
    desktopLang: "",
    chromeLang: "",
    language: "",
    valid: true,
    warning: null,
  });
  assert.deepEqual(validateTimezone("auto"), {
    timezone: "",
    valid: true,
    warning: null,
  });

  // CNB backend + auto -> zh_CN.UTF-8 + Asia/Shanghai + baidu + cmn-CN
  const cnbAuto = resolveDesktopEnv({
    CLOUDDIVE_BACKEND: "cnb",
    CLOUDDIVE_LANG: "auto",
    CLOUDDIVE_TZ: "auto",
  });
  assert.deepEqual(cnbAuto.warnings, []);
  assert.equal(cnbAuto.langMode, "auto");
  assert.equal(cnbAuto.tzMode, "auto");
  assert.equal(cnbAuto.effectiveDesktopLang, "zh_CN.UTF-8");
  assert.equal(cnbAuto.effectiveChromeLang, "zh-CN");
  assert.equal(cnbAuto.effectiveTimezone, "Asia/Shanghai");
  assert.equal(cnbAuto.searchEngine, "baidu");
  assert.equal(cnbAuto.defaultLiveLang, "cmn-CN");
  assert.equal(toPublicDesktopEnvMeta(cnbAuto).effectiveTimezone, "Asia/Shanghai");
  assert.equal(toPublicDesktopEnvMeta(cnbAuto).langMode, "auto");

  // GitHub backend + auto -> en_US.UTF-8 + UTC + google + en-US
  const ghAuto = resolveDesktopEnv({
    CLOUDDIVE_BACKEND: "github",
    CLOUDDIVE_LANG: "auto",
    CLOUDDIVE_TZ: "auto",
  });
  assert.deepEqual(ghAuto.warnings, []);
  assert.equal(ghAuto.langMode, "auto");
  assert.equal(ghAuto.tzMode, "auto");
  assert.equal(ghAuto.effectiveDesktopLang, "en_US.UTF-8");
  assert.equal(ghAuto.effectiveChromeLang, "en-US");
  assert.equal(ghAuto.effectiveTimezone, "UTC");
  assert.equal(ghAuto.searchEngine, "google");
  assert.equal(ghAuto.defaultLiveLang, "en-US");
  assert.equal(toPublicDesktopEnvMeta(ghAuto).effectiveTimezone, "UTC");

  // Codespaces + auto ignores accidental host Asia/Shanghai TZ so overseas session stays clean
  const csAuto = resolveDesktopEnv({
    CODESPACES: "true",
    TZ: "Asia/Shanghai",
    CLOUDDIVE_LANG: "auto",
    CLOUDDIVE_TZ: "auto",
  });
  assert.equal(csAuto.effectiveDesktopLang, "en_US.UTF-8");
  assert.equal(csAuto.effectiveTimezone, "UTC");

  // Explicit overrides ALWAYS win regardless of backend
  const ghExplicitZh = resolveDesktopEnv({
    CLOUDDIVE_BACKEND: "github",
    CLOUDDIVE_LANG: "zh_CN.UTF-8",
    CLOUDDIVE_TZ: "Asia/Shanghai",
  });
  assert.equal(ghExplicitZh.langMode, "explicit");
  assert.equal(ghExplicitZh.tzMode, "explicit");
  assert.equal(ghExplicitZh.effectiveDesktopLang, "zh_CN.UTF-8");
  assert.equal(ghExplicitZh.effectiveTimezone, "Asia/Shanghai");
  assert.equal(ghExplicitZh.defaultLiveLang, "cmn-CN");

  const cnbExplicitEn = resolveDesktopEnv({
    CLOUDDIVE_BACKEND: "cnb",
    CLOUDDIVE_LANG: "en_US.UTF-8",
    CLOUDDIVE_TZ: "UTC",
  });
  assert.equal(cnbExplicitEn.langMode, "explicit");
  assert.equal(cnbExplicitEn.tzMode, "explicit");
  assert.equal(cnbExplicitEn.effectiveDesktopLang, "en_US.UTF-8");
  assert.equal(cnbExplicitEn.effectiveTimezone, "UTC");
  assert.equal(cnbExplicitEn.defaultLiveLang, "en-US");

  // Local Docker with host TZ=Asia/Shanghai + auto derives Chinese locale + Asia/Shanghai
  const localZh = resolveDesktopEnv({
    TZ: "Asia/Shanghai",
    CLOUDDIVE_LANG: "auto",
    CLOUDDIVE_TZ: "auto",
  });
  assert.equal(localZh.effectiveDesktopLang, "zh_CN.UTF-8");
  assert.equal(localZh.effectiveTimezone, "Asia/Shanghai");

  // Local Docker with no TZ + auto defaults cleanly to en_US.UTF-8 + UTC
  const localDefault = resolveDesktopEnv({
    CLOUDDIVE_LANG: "auto",
    CLOUDDIVE_TZ: "auto",
  });
  assert.equal(localDefault.effectiveDesktopLang, "en_US.UTF-8");
  assert.equal(localDefault.effectiveTimezone, "UTC");
});

test("desktop-session.sh exports stable effective TZ and LANG at boot for both CNB and GitHub", (tCtx) => {
  const workspace = mkdtempSync(join(tmpdir(), "clouddive-i18n-sess-"));
  tCtx.after(() => rmSync(workspace, { recursive: true, force: true }));
  const session = readFileSync(join(RUNTIME_DIR, "desktop-session.sh"), "utf8");
  const end = session.indexOf('mkdir -p "$STATE_DIR"');
  assert.ok(end > 0);
  const script = session.slice(0, end) + "\nprintenv\n";

  const runEnv = (overrides) =>
    spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        CLOUDDIVE_RUNTIME_DIR: RUNTIME_DIR,
        CLOUDDIVE_WORKSPACE: workspace,
        CLOUDDIVE_RUN_DIR: workspace,
        CLOUDDIVE_CHROME_POLICY_FILE: join(workspace, "chrome-policy.json"),
        ...overrides,
      },
    });

  const cnbOut = runEnv({ CLOUDDIVE_BACKEND: "cnb", CLOUDDIVE_LANG: "auto", CLOUDDIVE_TZ: "auto" });
  assert.equal(cnbOut.status, 0, cnbOut.stderr);
  assert.match(cnbOut.stdout, /^LANG=zh_CN\.UTF-8$/m);
  assert.match(cnbOut.stdout, /^TZ=Asia\/Shanghai$/m);

  const ghOut = runEnv({ CLOUDDIVE_BACKEND: "github", CLOUDDIVE_LANG: "auto", CLOUDDIVE_TZ: "auto" });
  assert.equal(ghOut.status, 0, ghOut.stderr);
  assert.match(ghOut.stdout, /^LANG=en_US\.UTF-8$/m);
  assert.match(ghOut.stdout, /^TZ=UTC$/m);
});

// ---------------------------------------------------------------------------
// 6. CLOUDDIVE_LIVE_LANG derivation (not hardcoded to Chinese)
// ---------------------------------------------------------------------------
test("deriveDefaultLiveLanguage & resolveLiveProviderConfig link CLOUDDIVE_LIVE_LANG with locale/backend", () => {
  assert.equal(deriveDefaultLiveLanguage({ CLOUDDIVE_LIVE_LANG: "ja-JP" }), "ja-JP");
  assert.equal(deriveDefaultLiveLanguage({ CLOUDDIVE_LIVE_LANG: "auto", CLOUDDIVE_LANG: "en_US.UTF-8" }), "en-US");
  assert.equal(deriveDefaultLiveLanguage({ CLOUDDIVE_LIVE_LANG: "auto", CLOUDDIVE_LANG: "zh_CN.UTF-8" }), "cmn-CN");
  assert.equal(deriveDefaultLiveLanguage({ CLOUDDIVE_BACKEND: "github" }), "en-US");
  assert.equal(deriveDefaultLiveLanguage({ CODESPACES: "true" }), "en-US");
  assert.equal(deriveDefaultLiveLanguage({ CLOUDDIVE_BACKEND: "cnb" }), "cmn-CN");
  assert.equal(deriveDefaultLiveLanguage({ CNB_BUILD_ID: "1" }), "cmn-CN");
  assert.equal(deriveDefaultLiveLanguage({ CLOUDDIVE_TZ: "America/New_York" }), "en-US");

  const ghLive = resolveLiveProviderConfig({
    CLOUDDIVE_BACKEND: "github",
    GEMINI_API_KEY: "test-gemini-key",
  });
  assert.equal(ghLive.publicInfo.languageCode, "en-US");

  const cnbLive = resolveLiveProviderConfig({
    CLOUDDIVE_BACKEND: "cnb",
    DASHSCOPE_API_KEY: "sk-test-dashscope",
  });
  assert.equal(cnbLive.publicInfo.languageCode, "cmn-CN");
});

// ---------------------------------------------------------------------------
// 7. Bilingual feedback builder & server unlock SSR + viewer-i18n.mjs serving
// ---------------------------------------------------------------------------
test("feedback.mjs generates clean English issue bodies & draft errors when lang=en", async () => {
  const enBody = buildFeedbackIssueBody({
    type: "bug",
    description: "Keyboard shortcut missed",
    steps: "Press Ctrl+K in Viewer",
    expected: "Opens quick search",
    lang: "en",
    envMeta: { version: "0.6.0", imageSha: "abc1234", backend: "github" },
  });
  assert.ok(enBody.includes("### Problem Description"));
  assert.ok(enBody.includes("### Steps to Reproduce / Context"));
  assert.ok(enBody.includes("### Environment (Redacted)"));
  assert.equal(CJK_RE.test(enBody), false, "English feedback body must not contain Chinese");

  const enPrefill = buildFeedbackPrefillUrl({ platform: "github", repo: "example/clouddive", title: "Test", body: enBody, lang: "en" });
  assert.ok(enPrefill.includes("github.com/example/clouddive/issues/new"));

  const ctrl = createFeedbackController({
    getEnvMeta: () => ({ version: "0.6.0", backend: "github" }),
  });
  await assert.rejects(
    () => ctrl.draft({ text: "", lang: "en" }),
    (err) => {
      assert.equal(err.statusCode, 400);
      assert.equal(CJK_RE.test(err.message), false, `English draft error must not contain Chinese: ${err.message}`);
      return true;
    },
  );
  await assert.rejects(
    () => ctrl.draft({ text: "Please support dark scrollbar", lang: "en" }),
    (err) => {
      assert.equal(CJK_RE.test(err.message), false, `English unconfigured-model error must not contain Chinese: ${err.message}`);
      return true;
    },
  );
});

test("server.mjs serves /viewer/viewer-i18n.mjs, bilingual unlock SSR, and never hot-mutates desktop locale", async (tCtx) => {
  const tmp = mkdtempSync(join(tmpdir(), "clouddive-i18n-srv-"));
  tCtx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "work");
  for (const d of [stateDir, runDir, workDir]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(stateDir, "ready"), "");
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const gwPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const apiToken = "i18n-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [join(RUNTIME_DIR, "server.mjs")], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(gwPort),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_SESSION_SCRIPT: join(tmp, "no-session.sh"),
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_BACKEND: "github",
      CLOUDDIVE_LANG: "auto",
      CLOUDDIVE_TZ: "auto",
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  tCtx.after(() => child.kill("SIGKILL"));

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${gwPort}/health`);
      if (r.status === 200) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, "server.mjs did not become healthy");

  // 1. Unlock page SSR respects ?lang=en and Accept-Language: en-US
  const enUnlock = await fetch(`http://127.0.0.1:${gwPort}/?lang=en`).then((r) => r.text());
  assert.ok(enUnlock.includes('<html lang="en">'));
  assert.ok(enUnlock.includes('id="unlockLangBtn"'));
  assert.ok(enUnlock.includes("Unlock Desktop"));
  const enUnlockBodyNoScript = enUnlock
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<button[^>]*id="unlockLangBtn"[^>]*>[\s\S]*?<\/button>/i, "");
  assert.equal(CJK_RE.test(enUnlockBodyNoScript), false, "English unlock HTML body must have zero Chinese residue");

  const acceptEnUnlock = await fetch(`http://127.0.0.1:${gwPort}/`, {
    headers: { "accept-language": "en-US,en;q=0.9" },
  }).then((r) => r.text());
  assert.ok(acceptEnUnlock.includes('<html lang="en">'));

  const zhUnlock = await fetch(`http://127.0.0.1:${gwPort}/?lang=zh`).then((r) => r.text());
  assert.ok(zhUnlock.includes('<html lang="zh-CN">'));
  assert.ok(zhUnlock.includes("解锁进入云桌面"));

  // 2. /viewer/viewer-i18n.mjs is served with valid viewer ticket
  const ticketRes = await fetch(`http://127.0.0.1:${gwPort}/viewer-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: "{}",
  }).then((r) => r.json());
  const ticket = ticketRes.ticket || new URL(ticketRes.viewerPath || "/viewer", "http://127.0.0.1").searchParams.get("ticket");
  assert.ok(ticket, `POST /viewer-ticket must return a ticket, got: ${JSON.stringify(ticketRes)}`);
  const i18nResp = await fetch(`http://127.0.0.1:${gwPort}/viewer/viewer-i18n.mjs?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(i18nResp.status, 200);
  const i18nBody = await i18nResp.text();
  assert.ok(i18nBody.includes("resolveViewerLang"));

  // 3. /viewer/state reports stable inner-layer desktop locale & timezone (GitHub + auto -> en_US.UTF-8 + UTC)
  const stateBefore = await fetch(`http://127.0.0.1:${gwPort}/viewer/state?ticket=${encodeURIComponent(ticket)}`).then((r) => r.json());
  assert.equal(stateBefore.lang, "en_US.UTF-8");
  assert.equal(stateBefore.effectiveTimezone, "UTC");
  assert.equal(stateBefore.langMode, "auto");
  assert.equal(stateBefore.tzMode, "auto");

  // 4. live/copilot-server.mjs serves /viewer-i18n.mjs
  const { server: copilotSrv, liveEngine } = createCopilotServer({
    host: "127.0.0.1",
    port: 0,
    env: { CLOUDDIVE_BACKEND: "github" },
    gatewayUrl: `http://127.0.0.1:${gwPort}`,
    apiToken,
    viewerEmbedUrl: `http://127.0.0.1:${gwPort}/viewer/index.html?embed=1`,
  });
  await new Promise((r) => copilotSrv.listen(0, "127.0.0.1", r));
  tCtx.after(() => {
    liveEngine?.shutdown?.();
    copilotSrv.closeAllConnections?.();
    copilotSrv.close();
  });
  const cPort = copilotSrv.address().port;
  const liveI18n = await fetch(`http://127.0.0.1:${cPort}/viewer-i18n.mjs`);
  assert.equal(liveI18n.status, 200);
  assert.ok((await liveI18n.text()).includes("VIEWER_LANG_STORAGE_KEY"));
  const liveInfo = await fetch(`http://127.0.0.1:${cPort}/api/session-info`).then((r) => r.json());
  assert.equal(liveInfo.languageCode, "en-US");
  liveEngine?.shutdown?.();
  copilotSrv.closeAllConnections?.();
  copilotSrv.close();
});
