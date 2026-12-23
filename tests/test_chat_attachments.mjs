import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  MAX_CHAT_ATTACHMENTS,
  createChatAgent,
  normalizeChatAttachments,
} from "../runtime/chat-agent.mjs";
import { createChatSecretsManager } from "../runtime/chat-secrets.mjs";
import {
  MAX_PENDING_ATTACHMENTS,
  buildChatUploadFilename,
  extractClipboardFiles,
  formatAttachmentBytes,
  isChatImageFile,
} from "../runtime/viewer-chat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

// Valid 1x1 transparent PNG (67 bytes)
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`;
const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")}`;

function makeSseResponse(chunks) {
  const enc = new TextEncoder();
  let idx = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (idx >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(enc.encode(chunks[idx++]));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

test("normalizeChatAttachments enforces allowlist, caps at 4, and blocks traversal or unsafe data URLs", () => {
  const oversized = `data:image/jpeg;base64,${"A".repeat(2 * 1024 * 1024 + 16)}`;
  const raw = [
    // Valid raster image with JPEG visionDataUrl
    {
      name: "invoice.png",
      relPath: "uploads/invoice.png",
      size: 12345,
      mime: "image/png",
      kind: "image",
      visionDataUrl: TINY_JPEG_DATA_URL,
    },
    // Duplicate relPath should be ignored
    {
      name: "invoice-dup.png",
      relPath: "uploads/invoice.png",
      size: 12345,
      mime: "image/png",
      kind: "image",
      visionDataUrl: TINY_JPEG_DATA_URL,
    },
    // Traversal paths must be dropped
    { name: "evil", relPath: "../etc/passwd", size: 10 },
    { name: "evil2", relPath: "uploads/../../secret.yml", size: 10 },
    { name: "evil3", relPath: "uploads\\win.txt", size: 10 },
    { name: "evil4", relPath: "uploads/bad\nname.txt", size: 10 },
    // Unsafe visionDataUrl (SVG / HTML / http / oversized) must be stripped, keeping safe file metadata
    {
      name: "vector.svg",
      relPath: "uploads/vector.svg",
      size: 400,
      mime: "image/svg+xml",
      visionDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    },
    {
      name: "remote.png",
      relPath: "uploads/remote.png",
      size: 800,
      mime: "image/png",
      visionDataUrl: "https://evil.example/a.png",
    },
    {
      name: "huge.jpg",
      relPath: "uploads/huge.jpg",
      size: 3_000_000,
      mime: "image/jpeg",
      visionDataUrl: oversized,
    },
    // 5th valid attachment should be capped at MAX_CHAT_ATTACHMENTS (4)
    {
      name: "extra.csv",
      relPath: "uploads/extra.csv",
      size: 50,
      mime: "text/csv",
    },
  ];

  const normalized = normalizeChatAttachments(raw);
  assert.equal(normalized.length, MAX_CHAT_ATTACHMENTS);
  assert.deepEqual(
    normalized.map((a) => a.relPath),
    ["uploads/invoice.png", "uploads/vector.svg", "uploads/remote.png", "uploads/huge.jpg"],
  );
  assert.equal(normalized[0].path, "/workspace/uploads/invoice.png");
  assert.equal(normalized[0].kind, "image");
  assert.equal(normalized[0].visionDataUrl, TINY_JPEG_DATA_URL);

  assert.equal(normalized[1].kind, "file");
  assert.equal(normalized[1].visionDataUrl, "");

  assert.equal(normalized[2].kind, "image");
  assert.equal(normalized[2].visionDataUrl, "");

  assert.equal(normalized[3].kind, "image");
  assert.equal(normalized[3].visionDataUrl, "");
});

test("viewer-chat.mjs attachment filename, clipboard extraction, and type helpers work smoothly", () => {
  assert.equal(MAX_PENDING_ATTACHMENTS, 4);
  assert.equal(isChatImageFile({ name: "a.png", type: "image/png" }), true);
  assert.equal(isChatImageFile({ name: "photo.JPG", type: "" }), true);
  assert.equal(isChatImageFile({ name: "vector.svg", type: "image/svg+xml" }), false);
  assert.equal(isChatImageFile({ name: "data.csv", type: "text/csv" }), false);

  const fixedNow = new Date(2026, 11, 23, 18, 5, 9); // 2026-12-23 18:05:09
  const existing = new Set();
  const pasted1 = buildChatUploadFilename({ name: "image.png", type: "image/png" }, { now: fixedNow, existingNames: existing });
  assert.equal(pasted1, "paste-20261223-180509.png");
  existing.add(pasted1.toLowerCase());

  const pasted2 = buildChatUploadFilename({ name: "", type: "image/jpeg" }, { now: fixedNow, existingNames: existing });
  assert.equal(pasted2, "paste-20261223-180509.jpg");
  existing.add(pasted2.toLowerCase());

  const pasted3 = buildChatUploadFilename({ name: "image.png", type: "image/png" }, { now: fixedNow, existingNames: existing });
  assert.equal(pasted3, "paste-20261223-180509-2.png");

  const kept = buildChatUploadFilename({ name: "发票-2026.pdf", type: "application/pdf" }, { now: fixedNow, existingNames: existing });
  assert.equal(kept, "发票-2026.pdf");
  existing.add(kept.toLowerCase());
  const dupKept = buildChatUploadFilename({ name: "发票-2026.pdf", type: "application/pdf" }, { now: fixedNow, existingNames: existing });
  assert.equal(dupKept, "发票-2026-2.pdf");

  assert.equal(formatAttachmentBytes(512), "512 B");
  assert.equal(formatAttachmentBytes(2048), "2.0 KB");
  assert.equal(formatAttachmentBytes(2.5 * 1024 * 1024), "2.5 MB");

  // Clipboard extraction: plain text returns [], file items are extracted
  assert.deepEqual(
    extractClipboardFiles({
      items: [{ kind: "string", type: "text/plain" }],
      files: [],
    }),
    [],
  );
  const fakeFile = { name: "image.png", type: "image/png", size: 123 };
  assert.deepEqual(
    extractClipboardFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => fakeFile }],
      files: [],
    }),
    [fakeFile],
  );
});

test("chatAgent routes image attachments to visionModel, supports empty message, strips visionDataUrl from history, and compacts multi-turn memory", async () => {
  const secrets = createChatSecretsManager({
    env: {
      DASHSCOPE_API_KEY: "sk-test-dashscope",
      CLOUDDIVE_CHAT_PROVIDER: "qwen",
      CLOUDDIVE_CHAT_MODEL: "qwen-plus",
      CLOUDDIVE_CHAT_VISION_MODEL: "qwen-vl-max",
    },
  });

  const capturedBodies = [];
  const fetchImpl = async (_url, init) => {
    capturedBodies.push(JSON.parse(init.body));
    return makeSseResponse([
      'data: {"choices":[{"delta":{"content":"看到了这张图片。"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
  };

  const agent = createChatAgent({
    chatSecrets: secrets,
    executeTool: async () => ({ ok: true }),
    fetchImpl,
  });

  const events = [];
  await agent.sendMessage({
    message: "",
    attachScreen: false,
    attachments: [
      {
        name: "paste-20261223-180509.png",
        relPath: "uploads/paste-20261223-180509.png",
        size: 67,
        mime: "image/png",
        kind: "image",
        visionDataUrl: TINY_JPEG_DATA_URL,
      },
    ],
    emit: (event, data) => events.push({ event, data }),
  });

  assert.equal(capturedBodies.length, 1);
  assert.equal(capturedBodies[0].model, "qwen-vl-max", "image attachment should route to visionModel");
  const userMsg = capturedBodies[0].messages.find((m) => m.role === "user");
  assert.ok(Array.isArray(userMsg.content), "first turn should send multimodal content array");
  assert.equal(userMsg.content[0].type, "text");
  assert.match(userMsg.content[0].text, /\/workspace\/uploads\/paste-20261223-180509\.png/);
  assert.equal(userMsg.content[1].type, "image_url");
  assert.equal(userMsg.content[1].image_url.url, TINY_JPEG_DATA_URL);

  const sessionEv = events.find((e) => e.event === "session");
  assert.equal(sessionEv.data.model, "qwen-vl-max");
  assert.equal(sessionEv.data.visionAttachmentsCount, 1);
  assert.equal(sessionEv.data.attachments.length, 1);
  assert.equal("visionDataUrl" in sessionEv.data.attachments[0], false);

  const history = agent.getPublicHistory();
  assert.equal(history[0].role, "user");
  assert.equal(history[0].content, "");
  assert.equal(history[0].attachments.length, 1);
  assert.equal(history[0].attachments[0].path, "/workspace/uploads/paste-20261223-180509.png");
  assert.equal("visionDataUrl" in history[0].attachments[0], false);

  // Follow-up turn must NOT resend base64 image from turn 1 and stays on base model for non-image file
  await agent.sendMessage({
    message: "分析一下 CSV",
    attachments: [
      {
        name: "sales.csv",
        relPath: "uploads/sales.csv",
        size: 2048,
        mime: "text/csv",
        kind: "file",
      },
    ],
    emit: () => {},
  });

  assert.equal(capturedBodies.length, 2);
  assert.equal(capturedBodies[1].model, "qwen-plus", "non-image file should keep base text model");
  const firstUserInTurn2 = capturedBodies[1].messages.filter((m) => m.role === "user")[0];
  assert.equal(typeof firstUserInTurn2.content, "string", "turn 1 multimodal base64 must be compacted to text");
  assert.doesNotMatch(firstUserInTurn2.content, /data:image\//);
  const secondUserInTurn2 = capturedBodies[1].messages.filter((m) => m.role === "user")[1];
  assert.equal(typeof secondUserInTurn2.content, "string");
  assert.match(secondUserInTurn2.content, /\/workspace\/uploads\/sales\.csv/);
});

test("chatAgent degrades uploaded image gracefully on text-only model without visionModel while preserving attachScreen error", async () => {
  const secrets = createChatSecretsManager({
    env: {
      DEEPSEEK_API_KEY: "sk-test-deepseek",
      CLOUDDIVE_CHAT_PROVIDER: "deepseek",
      CLOUDDIVE_CHAT_MODEL: "deepseek-chat",
    },
  });

  const capturedBodies = [];
  const fetchImpl = async (_url, init) => {
    capturedBodies.push(JSON.parse(init.body));
    return makeSseResponse([
      'data: {"choices":[{"delta":{"content":"我无法直接看到像素，但可以通过路径处理原文件。"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
  };

  const agent = createChatAgent({
    chatSecrets: secrets,
    executeTool: async () => ({ ok: true }),
    fetchImpl,
  });

  // 1. Uploaded image on text-only model: strips visionDataUrl, sends file path, emits notice
  const events = [];
  await agent.sendMessage({
    message: "帮我传到网页上",
    attachments: [
      {
        name: "id-card.png",
        relPath: "uploads/id-card.png",
        size: 1024,
        mime: "image/png",
        kind: "image",
        visionDataUrl: TINY_JPEG_DATA_URL,
      },
    ],
    emit: (event, data) => events.push({ event, data }),
  });

  assert.equal(capturedBodies.length, 1);
  const userMsg = capturedBodies[0].messages.find((m) => m.role === "user");
  assert.equal(typeof userMsg.content, "string", "text-only model must not receive image_url array");
  assert.match(userMsg.content, /\/workspace\/uploads\/id-card\.png/);
  assert.match(userMsg.content, /严禁猜测图片内容/);
  const sessionEv = events.find((e) => e.event === "session");
  assert.equal(sessionEv.data.visionAttachmentsCount, 0);
  assert.match(sessionEv.data.notice || "", /仅文本模型/);

  // 2. Explicit attachScreen on text-only model still rejects cleanly
  const errEvents = [];
  await agent.sendMessage({
    message: "看下桌面",
    attachScreen: true,
    emit: (event, data) => errEvents.push({ event, data }),
  });
  const errEv = errEvents.find((e) => e.event === "error");
  assert.ok(errEv);
  assert.match(errEv.data.message, /仅文本模型不支持图片输入/);
});

test("server.mjs E2E: upload to /workspace/uploads + /viewer/chat/send with empty text + attachment preview + history", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-chat-att-"));
  const stateDir = path.join(tmpDir, "state");
  const runDir = path.join(tmpDir, "run");
  const workspaceDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "ready"), "");
  const token = "test-chat-att-token-0123456789abcdef";

  const upstreamRequests = [];
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c.toString("utf8");
    });
    req.on("end", () => {
      upstreamRequests.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('data: {"choices":[{"delta":{"content":"收到附件！"}}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  // Reserve a free port for server.mjs
  const portProbe = http.createServer();
  await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const srvPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));

  const child = spawn(process.execPath, [path.join(REPO_ROOT, "runtime", "server.mjs")], {
    env: {
      ...process.env,
      DASHSCOPE_API_KEY: "",
      ZHIPU_API_KEY: "",
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(srvPort),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workspaceDir,
      CLOUDDIVE_SESSION_SCRIPT: path.join(tmpDir, "no-session.sh"),
      CLOUDDIVE_API_TOKEN: token,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_AUTO_OVERLAY: "0",
      CLOUDDIVE_CLIPBOARD_POLL_MS: "0",
      CLOUDDIVE_CHAT_PROVIDER: "openai",
      CLOUDDIVE_CHAT_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
      CLOUDDIVE_CHAT_MODEL: "gpt-4o-mini",
      OPENAI_API_KEY: "sk-e2e-test-key",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = `http://127.0.0.1:${srvPort}`;
  try {
    // Wait until /health responds
    const deadline = Date.now() + 8000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const h = await fetch(`${baseUrl}/health`);
        if (h.status === 200) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(ready, true, "server.mjs should boot");

    // Acquire viewer HMAC cookie
    const ticketJson = await fetch(`${baseUrl}/viewer-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    }).then((r) => r.json());
    const redir = await fetch(`${baseUrl}/viewer?ticket=${encodeURIComponent(ticketJson.ticket)}`, {
      redirect: "manual",
    });
    const cookieHeader = (redir.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(cookieHeader, "viewer cookie should be issued");

    // 1. Upload PNG to /workspace/uploads
    const upRes = await fetch(
      `${baseUrl}/viewer/files/upload?dir=uploads&name=paste-20261223-180509.png`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/octet-stream" },
        body: TINY_PNG_BYTES,
      },
    );
    assert.equal(upRes.status, 200);
    const upData = await upRes.json();
    assert.equal(upData.ok, true);
    assert.equal(upData.relPath, "uploads/paste-20261223-180509.png");
    assert.equal(fs.existsSync(path.join(workspaceDir, "uploads", "paste-20261223-180509.png")), true);

    // 2. Preview endpoint serves uploaded raster safely
    const prevRes = await fetch(
      `${baseUrl}/viewer/files/preview?path=${encodeURIComponent(upData.relPath)}`,
      { headers: { cookie: cookieHeader } },
    );
    assert.equal(prevRes.status, 200);
    assert.match(prevRes.headers.get("content-type") || "", /^image\/png/i);
    assert.equal(prevRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(prevRes.headers.get("content-security-policy"), "default-src 'none'");

    // 3. Reject empty message with no attachments
    const emptyRes = await fetch(`${baseUrl}/viewer/chat/send`, {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ message: "   ", attachments: [] }),
    });
    assert.equal(emptyRes.status, 400);

    // 4. Send empty message WITH uploaded image attachment
    const chatRes = await fetch(`${baseUrl}/viewer/chat/send`, {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({
        message: "",
        attachScreen: false,
        attachments: [
          {
            name: upData.name,
            relPath: upData.relPath,
            size: upData.size,
            mime: "image/png",
            kind: "image",
            visionDataUrl: TINY_PNG_DATA_URL,
          },
        ],
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.match(chatRes.headers.get("content-type") || "", /text\/event-stream/);
    const sseText = await chatRes.text();
    assert.match(sseText, /event: session/);
    assert.match(sseText, /收到附件！/);
    assert.match(sseText, /event: done/);

    assert.equal(upstreamRequests.length, 1);
    const upUser = upstreamRequests[0].messages.find((m) => m.role === "user");
    assert.ok(Array.isArray(upUser.content));
    assert.equal(upUser.content[1].image_url.url, TINY_PNG_DATA_URL);

    // 5. Public history retains attachment metadata without base64 visionDataUrl
    const histRes = await fetch(`${baseUrl}/viewer/chat/history`, {
      headers: { cookie: cookieHeader },
    });
    assert.equal(histRes.status, 200);
    const histData = await histRes.json();
    assert.equal(histData.ok, true);
    assert.equal(histData.messages[0].role, "user");
    assert.equal(histData.messages[0].attachments.length, 1);
    assert.equal(histData.messages[0].attachments[0].relPath, "uploads/paste-20261223-180509.png");
    assert.equal("visionDataUrl" in histData.messages[0].attachments[0], false);
  } finally {
    child.kill("SIGKILL");
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("viewer.html, viewer-chat.mjs, and viewer-drawer.mjs wire chat attachments with zero innerHTML", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer.html"), "utf8");
  const chatSrc = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer-chat.mjs"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer-drawer.mjs"), "utf8");

  for (const [name, src] of [
    ["viewer.html", html],
    ["viewer-chat.mjs", chatSrc],
    ["viewer-drawer.mjs", drawerSrc],
  ]) {
    assert.equal(src.includes("innerHTML"), false, `${name} must never use innerHTML`);
  }

  assert.match(html, /id="chatPendingAttachments"/);
  assert.match(html, /id="chatAttachBtn"/);
  assert.match(html, /id="chatFileInput"/);
  assert.match(html, /id="chatDropHint"/);
  assert.match(html, /onPreviewWorkspaceFile/);
  assert.match(chatSrc, /addEventListener\("paste"/);
  assert.match(chatSrc, /addEventListener\("drop"/);
  assert.match(chatSrc, /\.\/files\/upload\?/);
  assert.match(chatSrc, /\.\/files\/preview\?path=/);
  assert.match(drawerSrc, /previewWorkspaceFile/);
});
