import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const VIEWER_HTML_PATH = path.join(REPO_ROOT, "runtime", "viewer.html");
const SMOKE_PY_PATH = path.join(REPO_ROOT, "tests", "verify_viewer_smoke.py");
const CNB_YML_PATH = path.join(REPO_ROOT, ".cnb.yml");
const GHA_YML_PATH = path.join(REPO_ROOT, ".github", "workflows", "build-image.yml");
const DOCKERFILE_PATH = path.join(REPO_ROOT, "docker", "Dockerfile");

function extractViewerScripts(html) {
  const moduleTag = '<script type="module">';
  const modStart = html.indexOf(moduleTag);
  assert.ok(modStart > 0, "viewer.html missing <script type=\"module\">");
  const modEnd = html.indexOf("</script>", modStart);
  assert.ok(modEnd > modStart, "viewer.html missing closing </script> for module");
  assert.equal(
    html.indexOf("<script", modEnd + "</script>".length),
    -1,
    "No <script> tag may appear after main <script type=\"module\">",
  );

  const beforeModule = html.slice(0, modStart);
  const guardMatch = beforeModule.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(guardMatch, "viewer.html must contain standalone classic <script> boot guard BEFORE <script type=\"module\">");

  return {
    guardSrc: guardMatch[1],
    moduleSrc: html.slice(modStart + moduleTag.length, modEnd),
  };
}

function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `Missing function ${signature}`);
  const parenStart = src.indexOf("(", start);
  let pDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < src.length; i += 1) {
    if (src[i] === "(") pDepth += 1;
    else if (src[i] === ")") {
      pDepth -= 1;
      if (pDepth === 0) {
        parenEnd = i;
        break;
      }
    }
  }
  assert.ok(parenEnd > parenStart, `Unterminated params for ${signature}`);
  const braceStart = src.indexOf("{", parenEnd);
  let depth = 0;
  for (let i = braceStart; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated function ${signature}`);
}

function createMockDomSandbox({ href = "https://desk.example/viewer/index.html?quality=hd&overlay=0&ticket=v1.1700000000000.secretABC123&token=tok_xyz", visibilityState = "visible" } = {}) {
  const elementsById = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  let reloadCalls = 0;
  const assignedUrls = [];

  function makeElement(tagName) {
    const el = {
      tagName: String(tagName).toUpperCase(),
      id: "",
      className: "",
      type: "",
      hidden: false,
      textContent: "",
      style: {},
      attributes: {},
      children: [],
      listeners: new Map(),
      setAttribute(k, v) {
        this.attributes[k] = String(v);
        if (k === "id") this.id = String(v);
      },
      getAttribute(k) {
        return this.attributes[k] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      addEventListener(type, fn) {
        const list = this.listeners.get(type) || [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      dispatch(type, evt = {}) {
        for (const fn of this.listeners.get(type) || []) fn(evt);
      },
    };
    return el;
  }

  const body = makeElement("body");
  const lifecycleBackdrop = makeElement("div");
  lifecycleBackdrop.id = "lifecycleBackdrop";
  lifecycleBackdrop.style.display = "none";
  elementsById.set("lifecycleBackdrop", lifecycleBackdrop);

  const document = {
    visibilityState,
    body,
    documentElement: body,
    createElement: (tag) => makeElement(tag),
    getElementById: (id) => elementsById.get(id) || null,
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    dispatch(type, evt = {}) {
      for (const fn of docListeners.get(type) || []) fn(evt);
    },
  };

  const parsedUrl = new URL(href);
  const window = {
    location: {
      href,
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      hash: parsedUrl.hash,
      reload() {
        reloadCalls += 1;
      },
      assign(next) {
        assignedUrls.push(String(next));
      },
    },
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    dispatch(type, evt = {}) {
      for (const fn of winListeners.get(type) || []) fn(evt);
    },
  };

  const sandbox = {
    window,
    document,
    URL,
    URLSearchParams,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  return {
    sandbox,
    window,
    document,
    lifecycleBackdrop,
    timers,
    get reloadCalls() {
      return reloadCalls;
    },
    assignedUrls,
    fireAllTimers() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, t] of entries) t.fn();
    },
  };
}

test("viewer.html boot guard script is placed before module script, passes syntax check, and keeps zero innerHTML / zero inline onclick", () => {
  const html = fs.readFileSync(VIEWER_HTML_PATH, "utf8");
  const { guardSrc, moduleSrc } = extractViewerScripts(html);

  // Zero innerHTML anywhere in viewer.html & zero inline onclick in guard/lifecycle
  assert.equal(html.includes("innerHTML"), false, "viewer.html must never use innerHTML");
  assert.equal(/\bonclick\s*=/i.test(guardSrc), false, "boot guard must never use inline onclick");
  assert.equal(html.includes("CLOUDDIVE_API_TOKEN"), false, "viewer.html must never reference CLOUDDIVE_API_TOKEN");

  // Open-source neutrality
  for (const forbidden of [/\bcindy\b/i, /\borca\b/i, /\bworkbuddy\b/i]) {
    assert.equal(forbidden.test(html), false, `viewer.html must stay open-source neutral (${forbidden})`);
  }

  // Both classic boot guard and ES module pass node --check
  const tmpGuard = path.join(os.tmpdir(), `cd-guard-check-${process.pid}.js`);
  const tmpMod = path.join(os.tmpdir(), `cd-mod-check-${process.pid}.mjs`);
  fs.writeFileSync(tmpGuard, guardSrc, "utf8");
  fs.writeFileSync(tmpMod, moduleSrc, "utf8");
  try {
    const rGuard = spawnSync(process.execPath, ["--check", tmpGuard], { encoding: "utf8" });
    assert.equal(rGuard.status, 0, `boot guard syntax error: ${rGuard.stderr}`);
    const rMod = spawnSync(process.execPath, ["--check", tmpMod], { encoding: "utf8" });
    assert.equal(rMod.status, 0, `module script syntax error: ${rMod.stderr}`);
  } finally {
    fs.rmSync(tmpGuard, { force: true });
    fs.rmSync(tmpMod, { force: true });
  }

  // Main module health markers wired across startStream + H.264 + PNG/MJPEG + noVNC + suppression
  const idxStartStreamCall = moduleSrc.lastIndexOf("void startStream(requestedMode);");
  const idxBootedMark = moduleSrc.indexOf("window.__cdViewerBooted = true;");
  assert.ok(idxStartStreamCall > 0 && idxBootedMark > idxStartStreamCall, "window.__cdViewerBooted = true must follow void startStream(requestedMode);");
  assert.ok(moduleSrc.includes("function markViewerFirstFrame()"), "missing markViewerFirstFrame helper");
  assert.ok(moduleSrc.includes("window.__cdViewerFirstFrame = true;"), "missing __cdViewerFirstFrame marker");
  assert.ok(moduleSrc.includes("function syncBootGuardSuppression()"), "missing syncBootGuardSuppression helper");
});

test("viewer.html boot guard intercepts boot TDZ errors, redacts secrets, wires recovery buttons, and respects 12s watchdog & suppression", () => {
  const html = fs.readFileSync(VIEWER_HTML_PATH, "utf8");
  const { guardSrc } = extractViewerScripts(html);

  // Case 1: Boot-time ReferenceError (before __cdViewerBooted) -> immediate visible card + redaction + button actions
  {
    const env = createMockDomSandbox();
    vm.runInNewContext(guardSrc, env.sandbox);
    assert.equal(env.window.__cdViewerBooted, false);
    assert.equal(env.window.__cdViewerFirstFrame, false);
    assert.equal(env.document.getElementById("cdBootGuard"), null, "guard DOM should stay unmounted while healthy");
    assert.equal(env.timers.size, 1, "12s no-first-frame watchdog should be armed on visible page");

    const longSuffix = "x".repeat(300);
    env.window.dispatch("error", {
      error: new ReferenceError(
        `Cannot access 'browserBarOpen' before initialization ticket=v1.1700000000000.abcDEF123456 token=superSecretToken99 Bearer eyJhbGciOi.secretPayload password=pw12345 sk-live1234567890 ${longSuffix}`,
      ),
    });

    const root = env.document.getElementById("cdBootGuard");
    assert.ok(root, "fatal boot error must mount #cdBootGuard");
    assert.equal(root.hidden, false);
    assert.equal(root.getAttribute("data-kind"), "error");

    const card = root.children[0];
    const detail = card.children[2];
    assert.equal(detail.hidden, false);
    assert.ok(detail.textContent.length <= 240, `error summary must be <= 240 chars, got ${detail.textContent.length}`);
    for (const secret of ["abcDEF123456", "superSecretToken99", "eyJhbGciOi", "pw12345", "sk-live1234567890"]) {
      assert.equal(detail.textContent.includes(secret), false, `secret leaked in error summary: ${secret}`);
    }
    assert.ok(detail.textContent.includes("[REDACTED]"), "redacted placeholder missing");

    // Recovery buttons: Refresh, Switch JPEG compat (preserves safe params, strips ticket/token), Close
    env.document.getElementById("cdBootGuardReloadBtn").dispatch("click");
    assert.equal(env.reloadCalls, 1);

    env.document.getElementById("cdBootGuardJpegBtn").dispatch("click");
    assert.equal(env.assignedUrls.length, 1);
    const jpegUrl = env.assignedUrls[0];
    assert.ok(jpegUrl.startsWith("/viewer/index.html?"), `unexpected JPEG compat URL: ${jpegUrl}`);
    const qp = new URLSearchParams(jpegUrl.split("?")[1]);
    assert.equal(qp.get("mode"), "jpeg");
    assert.equal(qp.get("quality"), "hd");
    assert.equal(qp.get("overlay"), "0");
    assert.equal(qp.has("ticket"), false, "JPEG compat URL must never echo ticket");
    assert.equal(qp.has("token"), false, "JPEG compat URL must never echo token");

    env.document.getElementById("cdBootGuardCloseBtn").dispatch("click");
    assert.equal(root.hidden, true);
  }

  // Case 2: 12s no-first-frame watchdog fires on visible page, suppressed when hidden or sessionExpired/saving, cleared by markFirstFrame
  {
    const env = createMockDomSandbox({ visibilityState: "hidden" });
    vm.runInNewContext(guardSrc, env.sandbox);
    assert.equal(env.timers.size, 0, "watchdog must NOT run while page visibilityState is hidden");

    // Page becomes visible -> watchdog arms
    env.document.visibilityState = "visible";
    env.document.dispatch("visibilitychange");
    assert.equal(env.timers.size, 1);

    // Suppression (e.g. sessionExpired / saving / offline) cancels watchdog
    env.window.__cdBootGuard.setSuppressed(true);
    assert.equal(env.timers.size, 0);
    env.window.__cdBootGuard.setSuppressed(false);
    assert.equal(env.timers.size, 1);

    // Timeout triggers gentle timeout card
    env.fireAllTimers();
    const root = env.document.getElementById("cdBootGuard");
    assert.ok(root && root.hidden === false);
    assert.equal(root.getAttribute("data-kind"), "timeout");

    // First frame arrives -> clears & hides guard card, and subsequent unhandledrejection does NOT show guard
    env.window.__cdBootGuard.markBooted();
    env.window.__cdBootGuard.markFirstFrame();
    assert.equal(env.window.__cdViewerFirstFrame, true);
    assert.equal(root.hidden, true);

    env.window.dispatch("unhandledrejection", { reason: new Error("late non-fatal error") });
    assert.equal(root.hidden, true, "guard must stay hidden once first frame has rendered");
  }

  // Case 3: Unhandled rejection after boot but before first frame triggers fatal guard card
  {
    const env = createMockDomSandbox();
    vm.runInNewContext(guardSrc, env.sandbox);
    env.window.__cdBootGuard.markBooted();
    env.window.dispatch("unhandledrejection", { reason: new Error("WebCodecs decode init failed") });
    const root = env.document.getElementById("cdBootGuard");
    assert.ok(root && root.hidden === false && root.getAttribute("data-kind") === "error");
  }
});

test("viewer.html lifecycleCard localizes all states to Chinese, wraps #lifecycleMeta cleanly, detects CNB 500/404 recycle, and omits CLI commands in hybrid mode", () => {
  const html = fs.readFileSync(VIEWER_HTML_PATH, "utf8");
  const { moduleSrc } = extractViewerScripts(html);

  // 1. #lifecycleMeta CSS must allow wrapping without ellipsis truncation
  const metaCssStart = html.indexOf("#lifecycleMeta {");
  const metaCssEnd = html.indexOf("}", metaCssStart);
  assert.ok(metaCssStart > 0 && metaCssEnd > metaCssStart);
  const metaCss = html.slice(metaCssStart, metaCssEnd);
  assert.ok(metaCss.includes("white-space: normal"), "#lifecycleMeta must allow normal line wrapping");
  assert.ok(metaCss.includes("overflow-wrap: anywhere"), "#lifecycleMeta must allow overflow-wrap: anywhere");
  assert.equal(metaCss.includes("white-space: nowrap"), false, "#lifecycleMeta must not truncate with nowrap");
  assert.equal(metaCss.includes("text-overflow: ellipsis"), false, "#lifecycleMeta must not truncate with ellipsis");

  // 2. No raw English fallback / truncated CLI spells left in lifecycleCard
  assert.equal(html.includes("Still unreachable (HTTP"), false, "raw English Still unreachable string must be removed");
  assert.equal(html.includes("run clouddive up"), false, "raw English CLI command prompt must be removed");
  assert.equal(html.includes("Retry Connection"), false, "English Retry Connection button must be localized");
  assert.equal(html.includes("Checking connection..."), false, "English Checking connection must be localized");
  const i18nSrc = fs.readFileSync(new URL("../runtime/viewer-i18n.mjs", import.meta.url), "utf8");
  assert.ok(
    i18nSrc.includes("正在保存加密存档…") &&
      html.includes('t("lifecycle.titleSaving")') &&
      html.includes('t("lifecycle.titlePoweredOff")') &&
      i18nSrc.includes("重新连接") &&
      html.includes('t("lifecycle.reconnecting")') &&
      i18nSrc.includes("云桌面已关机") &&
      i18nSrc.includes("正在重连…"),
  );

  // 3. Execute exact parseOfflineHttpStatus + buildLifecycleOfflineView in vm
  const parseFn = extractFunction(moduleSrc, "function parseOfflineHttpStatus(");
  const buildFn = extractFunction(moduleSrc, "function buildLifecycleOfflineView(");
  const sandbox = {};
  vm.runInNewContext(`${parseFn}\n${buildFn}`, sandbox);

  assert.equal(sandbox.parseOfflineHttpStatus(0, "probe_http_500"), 500);
  assert.equal(sandbox.parseOfflineHttpStatus(404, ""), 404);
  assert.equal(sandbox.parseOfflineHttpStatus(0, "probe_http_0"), 0);

  // CNB recycled 500 in hybrid mode: friendly workbench copy, NO CLI command spells, hides dead button after retry
  const hyb500Init = sandbox.buildLifecycleOfflineView({ status: 0, reason: "probe_http_500", retried: false, hostMode: "hybrid" });
  assert.equal(hyb500Init.badgeText, "已休眠 / 已回收");
  assert.equal(hyb500Init.title, "云桌面已自动休眠或到期回收");
  assert.ok(hyb500Init.desc.includes("宿主工作台") && hyb500Init.desc.includes("唤醒并打开"));
  assert.equal(/\bCLI\b|clouddive\s+up/i.test(hyb500Init.desc), false, "hybrid offline desc must not contain CLI spells");
  assert.equal(/\bCLI\b|clouddive\s+up/i.test(hyb500Init.meta), false, "hybrid offline meta must not contain CLI spells");
  assert.ok(hyb500Init.meta.includes("500") && hyb500Init.meta.includes("不可复用"));
  assert.equal(hyb500Init.retryLabel, "再次检测");

  const hyb500Retried = sandbox.buildLifecycleOfflineView({ status: 500, retried: true, hostMode: "hybrid" });
  assert.equal(hyb500Retried.showRetry, false, "confirmed 500 recycle after retry must hide dead retry button");

  const cloud404Retried = sandbox.buildLifecycleOfflineView({ status: 404, retried: true, hostMode: "cloud" });
  assert.equal(cloud404Retried.badgeText, "已休眠 / 已回收");
  assert.ok(cloud404Retried.meta.includes("404"));
  assert.equal(cloud404Retried.showRetry, false, "confirmed 404 recycle after retry must hide dead retry button");

  // Transient 502/503 keeps retry button initially with 重新连接, switches to 再次检测 after retry
  const gw502Init = sandbox.buildLifecycleOfflineView({ status: 502, retried: false, hostMode: "cloud" });
  assert.equal(gw502Init.showRetry, true);
  assert.equal(gw502Init.retryLabel, "重新连接");
  const gw503Retried = sandbox.buildLifecycleOfflineView({ status: 503, retried: true, hostMode: "cloud" });
  assert.equal(gw503Retried.showRetry, true);
  assert.equal(gw503Retried.retryLabel, "再次检测");

  // Pure network interruption (status 0) stays distinct from recycle and keeps 重新连接
  const net0 = sandbox.buildLifecycleOfflineView({ status: 0, reason: "probe_http_0", retried: false, hostMode: "hybrid" });
  assert.equal(net0.badgeText, "连接中断");
  assert.equal(net0.title, "云桌面连接已断开");
  assert.equal(net0.showRetry, true);
  assert.equal(net0.retryLabel, "重新连接");
  assert.equal(/\bCLI\b|clouddive\s+up/i.test(net0.desc), false, "hybrid disconnect desc must not contain CLI spells");
});

test("verify_viewer_smoke.py compiles cleanly and is wired into both CNB & GitHub CI verify-image stages before push", () => {
  assert.ok(fs.existsSync(SMOKE_PY_PATH), "Missing tests/verify_viewer_smoke.py");
  const smokeSrc = fs.readFileSync(SMOKE_PY_PATH, "utf8");

  // Python syntax check
  const pyCheck = spawnSync("python3", ["-B", "-m", "py_compile", SMOKE_PY_PATH], { encoding: "utf8" });
  assert.equal(pyCheck.status, 0, `verify_viewer_smoke.py py_compile failed:\n${pyCheck.stderr}`);

  // Smoke script key invariants & open-source neutrality
  assert.ok(smokeSrc.includes("Xtigervnc"), "smoke script must start Xtigervnc :97");
  assert.ok(smokeSrc.includes("xsetroot"), "smoke script must paint non-black root with xsetroot");
  assert.ok(smokeSrc.includes("/viewer-ticket"), "smoke script must test POST /viewer-ticket 302 cookie flow");
  assert.ok(smokeSrc.includes("__cdViewerBooted") && smokeSrc.includes("__cdViewerFirstFrame"));
  assert.ok(smokeSrc.includes("meanLuma") && smokeSrc.includes("nonBlackPct"));
  assert.ok(smokeSrc.includes("/runtime/mode") && smokeSrc.includes("cd-host-hybrid"));
  assert.ok(smokeSrc.includes("?mode=jpeg"), "smoke script must also verify ?mode=jpeg compatibility mode");
  for (const forbidden of [/\bcindy\b/i, /\borca\b/i, /\bworkbuddy\b/i]) {
    assert.equal(forbidden.test(smokeSrc), false, `verify_viewer_smoke.py must stay open-source neutral (${forbidden})`);
  }

  // Both CI pipelines mount tests/verify_viewer_smoke.py read-only and run it BEFORE push
  const cnbYml = fs.readFileSync(CNB_YML_PATH, "utf8");
  const ghaYml = fs.readFileSync(GHA_YML_PATH, "utf8");

  for (const [name, yml, pushMarker] of [
    [".cnb.yml", cnbYml, "name: push-image"],
    [".github/workflows/build-image.yml", ghaYml, "name: Push verified tags to GHCR"],
  ]) {
    const mountIdx = yml.indexOf('$PWD/tests/verify_viewer_smoke.py:/tmp/verify_viewer_smoke.py:ro');
    const runIdx = yml.indexOf("python3 -B /tmp/verify_viewer_smoke.py");
    const pushIdx = yml.indexOf(pushMarker);
    assert.ok(mountIdx > 0, `${name} must read-only mount tests/verify_viewer_smoke.py`);
    assert.ok(runIdx > mountIdx, `${name} must run /tmp/verify_viewer_smoke.py inside verify-image`);
    assert.ok(pushIdx > runIdx, `${name} must run verify_viewer_smoke.py BEFORE pushing image`);
    assert.ok(yml.includes("runtime-mode.mjs"), `${name} must check runtime-mode.mjs`);
    assert.ok(yml.includes("viewer-browser.mjs"), `${name} must check viewer-browser.mjs`);
    assert.ok(yml.includes("xsetroot"), `${name} must check xsetroot availability`);
  }

  // Dockerfile must NOT bake tests/ into the production image
  const dockerfile = fs.readFileSync(DOCKERFILE_PATH, "utf8");
  assert.equal(/^\s*COPY\s+tests\b/m.test(dockerfile), false, "Dockerfile must never COPY tests/ into production image");
});
