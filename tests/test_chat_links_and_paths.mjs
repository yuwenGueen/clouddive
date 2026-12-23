import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createChatController,
  normalizeSafeHttpUrl,
  normalizeWorkspacePath,
  splitTrailingUrlPunctuation,
  tokenizeChatInline,
} from "../runtime/viewer-chat.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");

function makeFakeDom() {
  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) { this._set.delete(name); return false; }
        this._set.add(name);
        return true;
      }
      if (force) this._set.add(name);
      else this._set.delete(name);
      return Boolean(force);
    }
    contains(name) {
      return this._set.has(name);
    }
    toString() {
      return [...this._set].join(" ");
    }
  }

  class FakeNode {
    constructor(nodeType, text = "") {
      this.nodeType = nodeType;
      this._text = text;
      this.parentNode = null;
      this.children = [];
    }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      if (this.nodeType === 3) {
        this._text = String(v ?? "");
      } else {
        this.children = [];
        const s = String(v ?? "");
        if (s) this.appendChild(new FakeNode(3, s));
      }
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.scrollHeight = 0;
      this.scrollTop = 0;
      this.clientHeight = 100;
    }
    get className() {
      return this.classList.toString();
    }
    set className(v) {
      this.classList._syncFromString(v);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    getAttribute(k) {
      return this.attributes[k] ?? null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(evt) {
      const e = {
        type: evt.type,
        button: evt.button ?? 0,
        metaKey: Boolean(evt.metaKey),
        ctrlKey: Boolean(evt.ctrlKey),
        shiftKey: Boolean(evt.shiftKey),
        altKey: Boolean(evt.altKey),
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
      };
      for (const fn of this.listeners.get(e.type) || []) {
        fn(e);
      }
      return e;
    }
    findAll(pred, acc = []) {
      if (pred(this)) acc.push(this);
      for (const child of this.children) {
        if (child instanceof FakeElement) child.findAll(pred, acc);
      }
      return acc;
    }
  }

  const byId = new Map();
  for (const id of ["chatMessages", "chatInput", "chatSendBtn", "chatStopBtn", "chatClearBtn"]) {
    const el = new FakeElement("div");
    el.id = id;
    byId.set(id, el);
  }
  const fakeDoc = {
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (txt) => new FakeNode(3, String(txt ?? "")),
    addEventListener: () => {},
  };
  return { fakeDoc, byId };
}

test("normalizeSafeHttpUrl and normalizeWorkspacePath enforce strict allowlists", () => {
  assert.equal(normalizeSafeHttpUrl("https://www.12306.cn/index/"), "https://www.12306.cn/index/");
  assert.equal(normalizeSafeHttpUrl("http://127.0.0.1:8080/a?b=1"), "http://127.0.0.1:8080/a?b=1");
  assert.equal(normalizeSafeHttpUrl("javascript:alert(1)"), null);
  assert.equal(normalizeSafeHttpUrl("JAVASCRIPT:alert(1)"), null);
  assert.equal(normalizeSafeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(normalizeSafeHttpUrl("file:///etc/passwd"), null);
  assert.equal(normalizeSafeHttpUrl("vbscript:msgbox(1)"), null);
  assert.equal(normalizeSafeHttpUrl("https://example.com/\nfoo"), null);
  assert.equal(normalizeSafeHttpUrl(""), null);

  assert.deepEqual(normalizeWorkspacePath("/workspace"), {
    displayPath: "/workspace",
    relPath: "",
    isExplicitDir: true,
  });
  assert.deepEqual(normalizeWorkspacePath("/workspace/downloads/"), {
    displayPath: "/workspace/downloads/",
    relPath: "downloads",
    isExplicitDir: true,
  });
  assert.deepEqual(normalizeWorkspacePath("/workspace/downloads/report.pdf"), {
    displayPath: "/workspace/downloads/report.pdf",
    relPath: "downloads/report.pdf",
    isExplicitDir: false,
  });
  assert.equal(normalizeWorkspacePath("/workspace/../etc/passwd"), null);
  assert.equal(normalizeWorkspacePath("/workspace/a/./b"), null);
  assert.equal(normalizeWorkspacePath("/etc/passwd"), null);
  assert.equal(normalizeWorkspacePath("/workspace/a b.txt"), null);
});

test("splitTrailingUrlPunctuation preserves balanced parentheses and trims trailing punctuation", () => {
  assert.deepEqual(
    splitTrailingUrlPunctuation("https://en.wikipedia.org/wiki/Python_(programming_language)."),
    { url: "https://en.wikipedia.org/wiki/Python_(programming_language)", trailing: "." },
  );
  assert.deepEqual(
    splitTrailingUrlPunctuation("https://kyfw.12306.cn/otn/resources/login.html),"),
    { url: "https://kyfw.12306.cn/otn/resources/login.html", trailing: ")," },
  );
  assert.deepEqual(
    splitTrailingUrlPunctuation("https://example.com/a?x=1&y=2;"),
    { url: "https://example.com/a?x=1&y=2", trailing: ";" },
  );
});

test("tokenizeChatInline parses Markdown links, bare URLs, bold links, inline-code URLs/paths, and blocks XSS schemes", () => {
  // 1. Markdown link + bare URL with Chinese punctuation
  const t1 = tokenizeChatInline("请打开 [12306 官网](https://www.12306.cn) 或（https://kyfw.12306.cn/otn/resources/login.html），完成后点按钮。");
  assert.deepEqual(t1, [
    { type: "text", text: "请打开 " },
    { type: "link", label: "12306 官网", url: "https://www.12306.cn/" },
    { type: "text", text: " 或（" },
    {
      type: "link",
      label: "https://kyfw.12306.cn/otn/resources/login.html",
      url: "https://kyfw.12306.cn/otn/resources/login.html",
    },
    { type: "text", text: "），完成后点按钮。" },
  ]);

  // 2. Bold wrapping link and balanced parentheses in URL
  const t2 = tokenizeChatInline("1. **[Python (lang)](https://en.wikipedia.org/wiki/Python_(programming_language))** - 简介");
  assert.equal(t2[1].type, "bold");
  assert.deepEqual(t2[1].children, [
    {
      type: "link",
      label: "Python (lang)",
      url: "https://en.wikipedia.org/wiki/Python_(programming_language)",
    },
  ]);

  // 3. Link wrapping bold text
  const t3 = tokenizeChatInline("[**重要文档**](https://example.com/docs)");
  assert.deepEqual(t3, [
    { type: "link", label: "重要文档", url: "https://example.com/docs", bold: true },
  ]);

  // 4. XSS / non-HTTP schemes stay completely inert plain text
  const t4 = tokenizeChatInline("坏链 [点我](javascript:alert(1)) 与 [数据](data:text/html,<script>1</script>) 与 [本地](file:///etc/passwd)");
  assert.equal(t4.every((tok) => tok.type === "text"), true);

  // 5. Inline code upgrades pure URLs & /workspace paths, keeps commands as plain code
  const t5 = tokenizeChatInline("文件 `/workspace/downloads/report.pdf`、地址 `https://example.com/a`、命令 `curl https://example.com`、非法 `/workspace/../etc/passwd`");
  assert.equal(t5[1].type, "workspace_path");
  assert.equal(t5[1].relPath, "downloads/report.pdf");
  assert.equal(t5[1].isCode, true);
  assert.equal(t5[3].type, "link");
  assert.equal(t5[3].url, "https://example.com/a");
  assert.equal(t5[3].isCode, true);
  assert.equal(t5[5].type, "code");
  assert.equal(t5[5].text, "curl https://example.com");
  assert.equal(t5[7].type, "code");
  assert.equal(t5[7].text, "/workspace/../etc/passwd");

  // 6. Bare /workspace path vs URL containing /workspace vs prefix foo/workspace
  const t6 = tokenizeChatInline("查看 /workspace/notes.md，以及 https://example.com/workspace/foo 和 foo/workspace/bar");
  assert.equal(t6[1].type, "workspace_path");
  assert.equal(t6[1].relPath, "notes.md");
  assert.equal(t6[3].type, "link");
  assert.equal(t6[3].url, "https://example.com/workspace/foo");
  assert.equal(t6[4].type, "text");
  assert.ok(t6[4].text.includes("foo/workspace/bar"));

  // 7. User message mode keeps * and ` literal while still linking URLs and /workspace paths
  const t7 = tokenizeChatInline("打开 https://example.com 看 **原文** 和 /workspace/a.txt", {
    allowBold: false,
    allowCode: false,
  });
  assert.equal(t7.some((tok) => tok.type === "bold"), false);
  assert.equal(t7.filter((tok) => tok.type === "link").length, 1);
  assert.equal(t7.filter((tok) => tok.type === "workspace_path").length, 1);
});

test("viewer-chat renders clickable links (default cloud Chrome, Cmd/Ctrl+click & external icon local) and workspace chips", async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const { fakeDoc, byId } = makeFakeDom();
  const openedCloud = [];
  const openedWorkspace = [];
  const toasts = [];
  const cloudFetchBodies = [];

  globalThis.document = fakeDoc;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("./chat/config")) {
      return new Response(JSON.stringify({ ok: true, configured: true, provider: "qwen", model: "qwen-plus", providers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("./chat/history")) {
      return new Response(
        JSON.stringify({
          ok: true,
          busy: false,
          messages: [
            {
              id: "u1",
              role: "user",
              content: "帮我看 https://kyfw.12306.cn/otn/resources/login.html",
            },
            {
              id: "a1",
              role: "assistant",
              content: "已整理 [12306 官网](https://www.12306.cn) 与 `/workspace/downloads/summary.md`",
              segments: [
                { type: "step", stepId: "s1" },
                { type: "text", text: "已整理 [12306 官网](https://www.12306.cn) 与 `/workspace/downloads/summary.md`" },
              ],
              steps: [
                { id: "s1", name: "browser", action: "open", ok: true, url: "https://www.12306.cn/index/" },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("./browser/open")) {
      const body = JSON.parse(init.body || "{}");
      cloudFetchBodies.push(body);
      return new Response(JSON.stringify({ ok: true, action: "new_tab", url: body.url, title: "中国铁路12306" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    const ctrl = createChatController({
      withTicket: (p) => p,
      showToast: (msg) => toasts.push(msg),
      getLifecyclePhase: () => "running",
      onCloudLinkOpened: (info) => openedCloud.push(info),
      onOpenWorkspacePath: (relPath, displayPath) => openedWorkspace.push({ relPath, displayPath }),
    });
    await ctrl.refresh();

    const messagesEl = byId.get("chatMessages");
    const links = messagesEl.findAll((el) => el.tagName === "A" && el.classList.contains("chat-link"));
    const extLinks = messagesEl.findAll((el) => el.tagName === "A" && el.classList.contains("chat-link-ext"));
    const chips = messagesEl.findAll((el) => el.tagName === "BUTTON" && el.classList.contains("chat-path-chip"));

    // User link + step.url link + assistant Markdown link = 3 links
    assert.equal(links.length, 3);
    assert.equal(extLinks.length, 3);
    assert.equal(chips.length, 1);

    // Every external icon uses target="_blank" + rel="noopener noreferrer"
    for (const ext of extLinks) {
      assert.equal(ext.target, "_blank");
      assert.equal(ext.rel, "noopener noreferrer");
      assert.equal(ext.textContent, "↗");
    }

    // Plain left-click on assistant link -> preventDefault + POST ./browser/open
    const assistantLink = links.find((a) => a.textContent === "12306 官网");
    assert.ok(assistantLink);
    const leftClick = assistantLink.dispatchEvent({ type: "click", button: 0 });
    assert.equal(leftClick.defaultPrevented, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cloudFetchBodies.length, 1);
    assert.deepEqual(cloudFetchBodies[0], { url: "https://www.12306.cn/", newTab: true });
    assert.equal(openedCloud.length, 1);
    assert.equal(openedCloud[0].title, "中国铁路12306");

    // Cmd+click (metaKey) -> does NOT preventDefault and does NOT call ./browser/open (opens in local browser)
    const cmdClick = assistantLink.dispatchEvent({ type: "click", button: 0, metaKey: true });
    assert.equal(cmdClick.defaultPrevented, false);
    assert.equal(cloudFetchBodies.length, 1);

    // Ctrl+click -> also lets local browser handle natively
    const ctrlClick = assistantLink.dispatchEvent({ type: "click", button: 0, ctrlKey: true });
    assert.equal(ctrlClick.defaultPrevented, false);
    assert.equal(cloudFetchBodies.length, 1);

    // Workspace chip click -> routes to onOpenWorkspacePath
    const chipClick = chips[0].dispatchEvent({ type: "click", button: 0 });
    assert.equal(chipClick.defaultPrevented, true);
    assert.deepEqual(openedWorkspace, [
      { relPath: "downloads/summary.md", displayPath: "/workspace/downloads/summary.md" },
    ]);
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

async function findFreePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

test("server.mjs POST /viewer/browser/open validates auth & schemes and works during BOTH agent and user control", async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-chat-links-"));
  const stateDir = join(tmpRoot, "state");
  const runDir = join(tmpRoot, "run");
  const workDir = join(tmpRoot, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");
  writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));
  const fakeSessionScript = join(tmpRoot, "fake-session.sh");
  writeFileSync(fakeSessionScript, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(fakeSessionScript, 0o755);

  const browserCalls = [];
  const detachCalls = [];
  const autoSock = join(runDir, "automation.sock");
  const autoSrv = createNetServer((sock) => {
    sock.on("error", () => {});
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        let result;
        if (req.method === "system.ping") {
          result = { ok: true };
        } else if (req.method === "browser.detach") {
          detachCalls.push(Date.now());
          result = { ok: true, detached: true };
        } else if (req.method === "browser.execute") {
          browserCalls.push(req.params);
          result = {
            exitCode: 0,
            result: {
              ok: true,
              action: req.params?.args?.action,
              url: req.params?.args?.url,
              title: "Opened Tab Title",
            },
          };
        } else {
          result = { ok: true };
        }
        if (!sock.destroyed) {
          sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        }
      }
    });
  });
  await new Promise((r) => autoSrv.listen(autoSock, r));

  const port = await findFreePort();
  const apiToken = "links-test-token-0123456789abcdef";
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_WORKSPACE: workDir,
      CLOUDDIVE_SESSION_SCRIPT: fakeSessionScript,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_AUTOMATION_SOCK: autoSock,
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_CDP_IDLE_DETACH_MS: "0",
      CLOUDDIVE_AUDIO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const base = `http://127.0.0.1:${port}`;
  try {
    // Wait for server health
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    // Obtain viewer ticket
    const ticketRes = await fetch(`${base}/viewer-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = await ticketRes.json();
    assert.ok(ticket);

    // 1. Unauthorized -> 401
    const unauth = await fetch(`${base}/viewer/browser/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com" }),
    });
    assert.equal(unauth.status, 401);

    // 2. Dangerous schemes -> 400 and never calls browser.execute
    for (const badUrl of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", ""]) {
      const bad = await fetch(`${base}/viewer/browser/open?ticket=${encodeURIComponent(ticket)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: badUrl }),
      });
      assert.equal(bad.status, 400, `expected 400 for ${badUrl}`);
    }
    assert.equal(browserCalls.length, 0);

    // 3. Valid URL during agent control -> 200 + userInitiated=true + new_tab
    const okAgent = await fetch(`${base}/viewer/browser/open?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://www.12306.cn/index/" }),
    });
    assert.equal(okAgent.status, 200);
    const body1 = await okAgent.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.action, "new_tab");
    assert.equal(body1.title, "Opened Tab Title");
    assert.equal(browserCalls.length, 1);
    assert.equal(browserCalls[0].userInitiated, true);
    assert.equal(browserCalls[0].args.action, "new_tab");
    assert.equal(browserCalls[0].args.include_context, false);

    // 4. Switch to USER control (human takeover) -> POST /viewer/browser/open MUST STILL SUCCEED!
    const takeRes = await fetch(`${base}/viewer/control?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ control: "user" }),
    });
    assert.equal(takeRes.status, 200);

    const detachBefore = detachCalls.length;
    const okUser = await fetch(`${base}/viewer/browser/open?ticket=${encodeURIComponent(ticket)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/during-human-control" }),
    });
    assert.equal(okUser.status, 200);
    const body2 = await okUser.json();
    assert.equal(body2.ok, true);
    assert.equal(browserCalls.length, 2);
    assert.equal(browserCalls[1].userInitiated, true);

    // Control remains user, and CDP detach is scheduled so human is not blocked
    await new Promise((r) => setTimeout(r, 80));
    const stRes = await fetch(`${base}/status`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    const st = await stRes.json();
    assert.equal(st.control.userControl, true);
    assert.ok(detachCalls.length > detachBefore, "expected browser.detach after user-control link open");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    await new Promise((r) => autoSrv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("viewer-chat.mjs, viewer-drawer.mjs, and viewer.html preserve zero-innerHTML security and link wiring", () => {
  const chatSrc = readFileSync(join(ROOT, "runtime", "viewer-chat.mjs"), "utf8");
  const drawerSrc = readFileSync(join(ROOT, "runtime", "viewer-drawer.mjs"), "utf8");
  const htmlSrc = readFileSync(join(ROOT, "runtime", "viewer.html"), "utf8");

  assert.equal(chatSrc.includes("innerHTML"), false);
  assert.equal(drawerSrc.includes("innerHTML"), false);
  assert.equal(htmlSrc.includes("innerHTML"), false);
  assert.match(htmlSrc, /onCloudLinkOpened:/);
  assert.match(htmlSrc, /onOpenWorkspacePath:.*openWorkspacePath/);
});
