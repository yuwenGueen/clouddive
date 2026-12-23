import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createControlHub } from "../runtime/control-hub.mjs";
import {
  createChatAgent,
  DEFAULT_RETURN_RESUME_MESSAGE,
  DEFAULT_RETURN_RESUME_PROMPT,
} from "../runtime/chat-agent.mjs";
import { createChatSecretsManager } from "../runtime/chat-secrets.mjs";
import { createLiveEngine } from "../runtime/live-engine.mjs";
import { shouldAutoResumeChatOnControl } from "../runtime/viewer-chat.mjs";

function makeJsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("controlHub tracks interactiveWaiters separately from external waitingCount, blocks idle auto-return, and emits returned", () => {
  const hub = createControlHub({ autoReturnMs: 5_000, idleCheckIntervalMs: 0 });
  const controlEvents = [];
  const returnedEvents = [];
  hub.on("control", (ev) => controlEvents.push(ev));
  hub.on("returned", (ev) => returnedEvents.push(ev));

  hub.setOwner("user", undefined, { reason: "agent_handoff" });
  hub.setInteractiveWaiting("chat", true);

  assert.equal(hub.waitingCount(), 0, "interactive waiter must not inflate external waitingCount");
  assert.equal(hub.interactiveWaitingCount(), 1);
  assert.equal(hub.getFullSnapshot().interactiveWaitingCount, 1);
  assert.deepEqual(hub.getFullSnapshot().interactiveWaiters, ["chat"]);

  // Idle auto-return must NOT preempt an active interactive handoff
  const idleAttempt = hub.checkIdleAutoReturn(Date.now() + 120_000);
  assert.equal(idleAttempt, null);
  assert.equal(hub.isUserControl(), true);

  // Explicit Return to Agent clears interactiveWaiters and reports resumedInteractiveWaiters
  const ret = hub.setOwner("agent", undefined, { reason: "viewer_return" });
  assert.equal(ret.control, "agent");
  assert.equal(ret.previousOwner, "user");
  assert.deepEqual(ret.resumedInteractiveWaiters, ["chat"]);
  assert.equal(hub.interactiveWaitingCount(), 0);

  assert.equal(returnedEvents.length, 1);
  assert.equal(returnedEvents[0].previousOwner, "user");
  assert.deepEqual(returnedEvents[0].resumedInteractiveWaiters, ["chat"]);
  assert.equal(controlEvents[controlEvents.length - 1].previousOwner, "user");
  hub.close();
});

test("chatAgent arms pendingReturn after control(action=user) handoff and atomically auto-resumes once on Return to Agent", async () => {
  const hub = createControlHub({ autoReturnMs: 60_000, idleCheckIntervalMs: 0 });
  const secrets = createChatSecretsManager({
    env: {
      CLOUDDIVE_CHAT_PROVIDER: "openai",
      CLOUDDIVE_CHAT_API_KEY: "sk-test-return-1234",
      CLOUDDIVE_CHAT_MODEL: "gpt-4o-mini",
    },
  });

  const seenBodies = [];
  let turnIndex = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    turnIndex += 1;
    if (turnIndex === 1) {
      return makeJsonResponse({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: "call_handoff_1",
              type: "function",
              function: { name: "control", arguments: JSON.stringify({ action: "user" }) },
            }],
          },
        }],
      });
    }
    if (turnIndex === 2) {
      return makeJsonResponse({
        choices: [{
          finish_reason: "stop",
          message: { role: "assistant", content: "请先扫码登录，完成后点 Return to Agent，我会自动继续。" },
        }],
      });
    }
    if (turnIndex === 3) {
      return makeJsonResponse({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: "call_snap_1",
              type: "function",
              function: { name: "browser", arguments: JSON.stringify({ action: "snapshot" }) },
            }],
          },
        }],
      });
    }
    return makeJsonResponse({
      choices: [{
        finish_reason: "stop",
        message: { role: "assistant", content: "已确认登录成功，继续帮你查询车票完成！" },
      }],
    });
  };

  const agent = createChatAgent({
    chatSecrets: secrets,
    controlHub: hub,
    fetchImpl,
    executeTool: async (name, args) => {
      if (name === "control" && args.action === "user") {
        hub.setOwner("user", undefined, { reason: "chat_handoff" });
        return { ok: true, control: "user" };
      }
      if (name === "browser" && args.action === "snapshot") {
        return { ok: true, url: "https://example.com/logged-in", title: "已登录首页", elements: [] };
      }
      return { ok: true };
    },
  });

  // 1. Initial task triggers agent -> user handoff
  const ev1 = [];
  await agent.sendMessage({ message: "帮我登录并查票", emit: (event, data) => ev1.push({ event, data }) });
  const done1 = ev1.find((e) => e.event === "done");
  assert.equal(done1?.data?.awaitingReturn, true);
  assert.equal(hub.isUserControl(), true);
  assert.equal(hub.interactiveWaitingCount(), 1);
  assert.equal(agent.getPendingReturn()?.reason, "agent_handoff");

  // 2. User finishes login and clicks Return to Agent
  const ret = hub.setOwner("agent", undefined, { reason: "viewer_return" });
  assert.deepEqual(ret.resumedInteractiveWaiters, ["chat"]);
  assert.equal(hub.interactiveWaitingCount(), 0);

  // 3. Auto-resume runs once and inspects fresh page state
  const ev2 = [];
  await agent.sendMessage({
    resumeFromHandoff: true,
    resumeRevision: ret.revision,
    emit: (event, data) => ev2.push({ event, data }),
  });
  assert.equal(agent.getPendingReturn(), null);
  const done2 = ev2.find((e) => e.event === "done");
  assert.equal(done2?.data?.reason, "stop");
  assert.equal(done2?.data?.awaitingReturn, false);

  // Model received the resume prompt; UI history shows the concise bubble
  const resumeReq = seenBodies[2];
  const lastUserMsg = [...resumeReq.messages].reverse().find((m) => m.role === "user");
  assert.equal(lastUserMsg?.content, DEFAULT_RETURN_RESUME_PROMPT);
  const hist = agent.getPublicHistory();
  const resumeBubble = hist.find((m) => m.resumedFromHandoff);
  assert.equal(resumeBubble?.content, DEFAULT_RETURN_RESUME_MESSAGE);

  // 4. Duplicate resume (e.g. second open Viewer tab) is a safe idempotent no-op
  const dup = await agent.sendMessage({ resumeFromHandoff: true, resumeRevision: ret.revision });
  assert.deepEqual(dup, { ok: true, alreadyResumed: true });
  assert.equal(turnIndex, 4, "duplicate resume must not call upstream LLM again");

  hub.close();
});

test("chatAgent arms pendingReturn on mid-run user takeover (409/125) and clears on new user message", async () => {
  const hub = createControlHub({ autoReturnMs: 60_000, idleCheckIntervalMs: 0 });
  const secrets = createChatSecretsManager({
    env: {
      CLOUDDIVE_CHAT_PROVIDER: "openai",
      CLOUDDIVE_CHAT_API_KEY: "sk-test-takeover-1234",
      CLOUDDIVE_CHAT_MODEL: "gpt-4o-mini",
    },
  });

  const agent = createChatAgent({
    chatSecrets: secrets,
    controlHub: hub,
    fetchImpl: async () =>
      makeJsonResponse({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: "call_click_1",
              type: "function",
              function: { name: "browser", arguments: JSON.stringify({ action: "click", ref: 1 }) },
            }],
          },
        }],
      }),
    executeTool: async () => {
      hub.setOwner("user", undefined, { reason: "viewer_takeover" });
      return { ok: false, handoff: true, status: 409, exitCode: 125, error: "human took over" };
    },
  });

  const events = [];
  await agent.sendMessage({ message: "点一下按钮", emit: (event, data) => events.push({ event, data }) });
  const done = events.find((e) => e.event === "done");
  assert.equal(done?.data?.handoff, true);
  assert.equal(done?.data?.awaitingReturn, true);
  assert.equal(agent.getPendingReturn()?.reason, "user_takeover");
  assert.equal(hub.interactiveWaitingCount(), 1);

  // Clearing history disarms pendingReturn & interactiveWaiting
  agent.clearHistory();
  assert.equal(agent.getPendingReturn(), null);
  assert.equal(hub.interactiveWaitingCount(), 0);
  hub.close();
});

test("shouldAutoResumeChatOnControl fires only on explicit user->agent return for an awaiting chat session", () => {
  assert.equal(
    shouldAutoResumeChatOnControl({
      prevUserControl: true,
      event: { userControl: false, previousOwner: "user", resumedInteractiveWaiters: ["chat"] },
      awaitingReturn: true,
      busy: false,
      lifecyclePhase: "running",
    }),
    true,
  );
  // Also works after page reload where client awaitingReturn wasn't set yet, via resumedInteractiveWaiters
  assert.equal(
    shouldAutoResumeChatOnControl({
      prevUserControl: true,
      event: { userControl: false, previousOwner: "user", resumedInteractiveWaiters: ["chat"] },
      awaitingReturn: false,
      busy: false,
      lifecyclePhase: "running",
    }),
    true,
  );
  // Idle takeover -> return MUST NOT spuriously wake AI
  assert.equal(
    shouldAutoResumeChatOnControl({
      prevUserControl: true,
      event: { userControl: false, previousOwner: "user" },
      awaitingReturn: false,
      busy: false,
      lifecyclePhase: "running",
    }),
    false,
  );
  // Idle auto-return or auto-takeover MUST NOT trigger resume
  assert.equal(
    shouldAutoResumeChatOnControl({
      prevUserControl: true,
      event: { userControl: false, previousOwner: "user", autoReturned: true, resumedInteractiveWaiters: ["chat"] },
      awaitingReturn: true,
      busy: false,
      lifecyclePhase: "running",
    }),
    false,
  );
  assert.equal(
    shouldAutoResumeChatOnControl({
      prevUserControl: true,
      event: { userControl: false, previousOwner: "user", autoTakeover: true },
      awaitingReturn: true,
      busy: false,
      lifecyclePhase: "running",
    }),
    false,
  );
  // Busy or non-running lifecycle never triggers
  assert.equal(
    shouldAutoResumeChatOnControl({
      prevUserControl: true,
      event: { userControl: false, previousOwner: "user", resumedInteractiveWaiters: ["chat"] },
      awaitingReturn: true,
      busy: true,
      lifecyclePhase: "running",
    }),
    false,
  );
});

test("live-engine voice session wakes up automatically on Return to Agent after handoff without waiting for speech", async () => {
  const hub = createControlHub({ autoReturnMs: 60_000, idleCheckIntervalMs: 0 });
  const sentUpstream = [];
  const clientEvents = [];
  let peerRef = null;

  const engine = createLiveEngine({
    env: { OPENAI_API_KEY: "sk-live-voice-test-1234" },
    controlHub: hub,
    captureFrameBase64: async () => "fakejpeg",
    executeTool: async (name, args) => {
      if (name === "control" && args.action === "user") {
        hub.setOwner("user", undefined, { reason: "voice_handoff" });
        return { ok: true, control: "user" };
      }
      return { ok: true };
    },
    wsConnector: () => {
      const peer = new EventEmitter();
      peer.readyState = 1;
      peer.send = (s) => sentUpstream.push(JSON.parse(s));
      peer.close = () => { peer.readyState = 3; };
      peerRef = peer;
      queueMicrotask(() => {
        peer.emit("open");
        peer.emit("message", JSON.stringify({ type: "session.created" }));
        peer.emit("message", JSON.stringify({ type: "session.updated" }));
      });
      return peer;
    },
  });

  const fakeClientSocket = new EventEmitter();
  fakeClientSocket.destroyed = false;
  fakeClientSocket.writableEnded = false;
  fakeClientSocket.setNoDelay = () => {};
  fakeClientSocket.write = (buf) => {
    // Parse unmasked server WS text frame (skip HTTP 101 handshake)
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (raw.subarray(0, 4).toString("ascii") === "HTTP") return true;
    if ((raw[0] & 0x0f) === 0x01) {
      let len = raw[1] & 0x7f;
      let offset = 2;
      if (len === 126) { len = raw.readUInt16BE(2); offset = 4; }
      else if (len === 127) { len = Number(raw.readBigUInt64BE(2)); offset = 10; }
      const text = raw.subarray(offset, offset + len).toString("utf8");
      try { clientEvents.push(JSON.parse(text)); } catch {}
    }
    return true;
  };
  fakeClientSocket.destroy = () => { fakeClientSocket.destroyed = true; };

  engine.handleUpgrade({ url: "/viewer/live?provider=openai", headers: { "sec-websocket-key": "mock-key" } }, fakeClientSocket);
  try {
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(peerRef, "upstream ws should connect");

    // Idle user->agent toggle before any voice handoff must NOT send anything upstream
    const beforeCount = sentUpstream.length;
    hub.setOwner("user");
    hub.setOwner("agent", undefined, { reason: "viewer_return" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sentUpstream.length, beforeCount, "idle return should not wake voice model");

    // Voice model hands control to user via control(action=user) tool call
    peerRef.emit(
      "message",
      JSON.stringify({
        type: "response.function_call_arguments.done",
        call_id: "fc_ctrl_1",
        name: "control",
        arguments: JSON.stringify({ action: "user" }),
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(hub.isUserControl(), true);
    assert.equal(hub.interactiveWaitingCount(), 1);

    // Now user clicks Return to Agent -> voice session must immediately notify client & submit continuation upstream
    const countBeforeReturn = sentUpstream.length;
    hub.setOwner("agent", undefined, { reason: "viewer_return" });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(hub.interactiveWaitingCount(), 0);
    assert.ok(
      clientEvents.some((ev) => ev.type === "control_returned" && ev.control === "agent"),
      `voice client must receive control_returned notification, got: ${JSON.stringify(clientEvents.map((e) => e.type))}`,
    );
    const afterMsgs = sentUpstream.slice(countBeforeReturn);
    assert.ok(
      afterMsgs.some((m) => JSON.stringify(m).includes("Return to Agent")),
      `upstream voice model must receive automatic continuation prompt, got: ${JSON.stringify(afterMsgs)}`,
    );
  } finally {
    engine.shutdown();
    hub.close();
  }
});

test("viewer.html & viewer-chat.mjs wire real-time handleControlEvent with zero innerHTML", () => {
  const html = readFileSync(new URL("../runtime/viewer.html", import.meta.url), "utf8");
  const chatSrc = readFileSync(new URL("../runtime/viewer-chat.mjs", import.meta.url), "utf8");
  assert.ok(html.includes("chatCtrl?.handleControlEvent?.(d, prevControl)"));
  assert.ok(html.includes("chatCtrl?.handleControlEvent?.(data, prevControl)"));
  assert.ok(html.includes("interactiveWaitingCount"));
  assert.ok(chatSrc.includes("shouldAutoResumeChatOnControl"));
  assert.ok(chatSrc.includes("resumeFromHandoff: true"));
  assert.equal(html.includes("innerHTML"), false);
  assert.equal(chatSrc.includes("innerHTML"), false);
});
