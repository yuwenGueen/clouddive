import assert from "node:assert/strict";
import test from "node:test";
import {
  buildChatSystemPrompt, createChatAgent, MAX_CHAT_ITERATIONS, summarizeToolArgs, summarizeToolResult,
} from "../runtime/chat-agent.mjs";
import {
  buildDefaultSystemInstruction, COPILOT_FUNCTION_DECLARATIONS, mapCopilotToolToGatewayRequest,
} from "../runtime/live-providers.mjs";
import { receipt } from "../runtime/live-tasks.mjs";

function harness(turn, execute, maxIterations) {
  const requests = [], events = [], calls = [];
  const agent = createChatAgent({
    chatSecrets: {
      getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }),
      getSecretValues: () => ["test-credential"],
    },
    maxIterations,
    executeTool: async (name, args) => {
      calls.push({ name, args });
      return execute(calls.length);
    },
    fetchImpl: async (_, { body }) => {
      const { messages } = JSON.parse(body);
      requests.push(messages);
      const entries = turn(requests.length);
      const tool_calls = entries?.map(({ name = "browser", args }, i) => ({
        id: "call_" + requests.length + "_" + i, type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }));
      return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "结束" } }] });
    },
  });
  async function run() {
    await agent.sendMessage({ message: "继续", emit: (event, data) => events.push({ event, data }) });
    assert.equal(events.at(-1).event, "done", JSON.stringify(events.at(-1)));
    return events.at(-1).data;
  }
  return { run, calls, events, requests, agent };
}

const click = { args: { action: "click", target: "@21" } };
const fail = () => ({ ok: false, error: "浮层遮挡 test-credential" });

test("iteration limit defaults to 40, accepts env and constructor overrides and clamps to 1..100", async () => {
  assert.equal(MAX_CHAT_ITERATIONS, 40);
  const prior = process.env.CLOUDDIVE_CHAT_MAX_ITERATIONS;
  try {
    for (const [env, param, cap] of [
      [undefined, undefined, 40], ["invalid", undefined, 40], ["33", undefined, 33],
      ["0", undefined, 1], ["3", 27, 27], ["8", 123, 100], ["8", -1, 1],
    ]) {
      if (env === undefined) delete process.env.CLOUDDIVE_CHAT_MAX_ITERATIONS;
      else process.env.CLOUDDIVE_CHAT_MAX_ITERATIONS = env;
      const h = harness(() => [click], () => ({ ok: true }), param);
      const done = await h.run();
      assert.equal(done.reason, "max_iterations");
      assert.equal(done.iterations, cap);
      assert.equal(h.calls.length, cap);
    }
  } finally {
    if (prior === undefined) delete process.env.CLOUDDIVE_CHAT_MAX_ITERATIONS;
    else process.env.CLOUDDIVE_CHAT_MAX_ITERATIONS = prior;
  }
});

test("two failures warn, third stops pending calls and leaves valid history for the next turn", async () => {
  const h = harness(n => [
    [click],
    [{ args: { target: "@21", action: " CLICK ", label: "重新点击" } }],
    [click, { args: { action: "reload" } }],
  ][n - 1], fail, 10);
  const done = await h.run();
  assert.equal(done.reason, "repeated_failure");
  assert.equal(done.maxIterationsReached, false);
  assert.equal(h.calls.length, 3);
  assert.equal(h.requests.length, 3);
  assert.equal(JSON.parse(h.requests[1].at(-1).content).loopWarning, undefined);
  const warning = JSON.parse(h.requests[2].at(-1).content).loopWarning;
  for (const key of ["popups", "tabsSummary", "type(clear=true, submit=true)", "snapshot", "遮挡"]) {
    assert.ok(warning.includes(key));
  }
  assert.match(h.agent.getPublicHistory().at(-1).content, /browser.click.*连续失败 3 次.*浮层遮挡.*接管/);
  assert.doesNotMatch(JSON.stringify(h.events), /test-credential/);
  assert.equal((await h.run()).reason, "stop");
  const history = h.requests.at(-1);
  const ids = history.flatMap(m => m.tool_calls?.map(call => call.id) ?? []);
  assert.deepEqual(ids, history.filter(m => m.role === "tool").map(m => m.tool_call_id));
  assert.equal(ids.length, 3);
});

test("new values, targets, tools, and success reset the streak, including multiple calls per turn", async () => {
  const type = (value, target = "@3") => ({ args: { action: "type", target, value } });
  const a = type("first-private"), b = type("second-private"), c = type("second-private", "@4");
  const h = harness(n => n === 1 ? [a, a, b, b, c, c, c, c, c, { name: "desktop", args: c.args }] : null,
    n => n === 7 ? { ok: true } : { ok: false, error: "bad " + (n <= 2 ? "first-private" : "second-private") }, 5);
  assert.equal((await h.run()).reason, "stop");
  const tools = h.requests[1].filter(m => m.role === "tool").map(m => JSON.parse(m.content));
  assert.deepEqual(tools.map(r => !!r.loopWarning), [false, true, false, true, false, true, false, false, true, false]);
  assert.doesNotMatch(JSON.stringify([tools, h.events, h.agent.getPublicHistory()]), /first-private|second-private/);
});

test("normalized batch failures also count thrown errors and reset between user turns", async () => {
  const h = harness(n => n === 3 ? null : [{ args: {
    action: "batch", steps: [{ action: n % 2 ? "goto" : "open", url: "https://example.test", intent: String(n) }],
  } }], () => { throw new Error("未找到"); }, 10);
  assert.equal((await h.run()).reason, "stop");
  assert.ok(JSON.parse(h.requests[2].at(-1).content).loopWarning);
  assert.equal((await h.run()).iterations, 3);
});

test("handoff wins over the third failure", async () => {
  const h = harness(() => [click], n => n === 3 ? { httpStatus: 409 } : fail(), 5);
  assert.equal((await h.run()).reason, "handoff");
  assert.doesNotMatch(h.agent.getPublicHistory().at(-1).content, /连续失败/);
});

test("oversized failed batch receipts still deliver a parseable warning and identify the failed step", async () => {
  const h = harness(() => [{ args: { action: "batch", steps: [click.args] } }], () => ({
    ok: false, action: "batch", error: "找不到元素", failedStep: 1,
    results: Array.from({ length: 40 }, () => ({ text: "x".repeat(400) })),
  }), 5);
  await h.run();
  const warning = JSON.parse(h.requests[2].at(-1).content);
  assert.ok(warning.loopWarning && warning.truncated);
  assert.equal(warning.failedStep, 1);
  assert.match(h.agent.getPublicHistory().at(-1).content, /browser.batch 中的第 1 步.*找不到元素/);
});

test("metadata survives successful, failed and interrupted batch receipts without expanding DOM limits", () => {
  const meta = {
    target: "导出", popups: [{ index: 1 }], tabsSummary: [{ index: 1, newFrom: 0 }],
    download: { path: "/tmp/report.pdf", filename: "report.pdf" },
  };
  for (const flags of [{ ok: true }, { ok: false, error: "blocked" }, { handoff: true }]) {
    const r = receipt({ result: { ...meta, ...flags, action: "batch", results: [{ ...meta, text: "a".repeat(500) }] } });
    for (const [key, value] of Object.entries(meta)) assert.deepEqual(r[key], value);
    assert.deepEqual(r.results[0].popups, meta.popups);
    assert.deepEqual(r.results[0].download, meta.download);
    assert.equal(r.results[0].text.length, 401);
  }
  const r = receipt({ ...meta, result: { ok: true, elements: Array(50).fill({ ref: 1, extra: true }) } });
  assert.deepEqual(r.popups, meta.popups);
  assert.equal(r.elements.length, 45);
  assert.deepEqual(r.elements[0], { ref: 1 });
  assert.equal(receipt({ ok: true, snapshot: "@1", elements: [{}] }).elements, undefined);
  for (const summary of [
    summarizeToolResult("browser", "click", r),
    summarizeToolResult("browser", "batch", { ok: true, results: [meta] }),
  ]) assert.match(summary, /新开 tab #1.*已下载 report.pdf/);
});

test("tool schema, gateway and summaries support new browser arguments", () => {
  const props = COPILOT_FUNCTION_DECLARATIONS.find(d => d.name === "browser").parameters.properties;
  assert.ok(props.action.enum.includes("upload"));
  assert.equal(props.files.items.type, "STRING");
  for (const scope of ["viewport", "full", "full_page", "subtree"]) assert.ok(props.scope.enum.includes(scope));
  const steps = [
    { action: "upload", files: ["/workspace/demo"], target: "@21" },
    { action: "snapshot", scope: "subtree", root: "@12" },
    { action: "wait", condition: "window.ready" },
    { action: "click", target: "loc=role:button[name='Save']", label: "保存", follow_popup: true },
    { action: "type", target: "ref=21", value: "private", clear: true, submit: true },
  ];
  for (const args of [...steps, { action: "batch", steps, follow_popup: true }]) {
    for (const key of Object.keys(args)) assert.ok(props[key], key);
    assert.deepEqual(mapCopilotToolToGatewayRequest("browser", args), { method: "POST", path: "/browser", body: { args } });
  }
  const summaries = steps.map(args => summarizeToolArgs("browser", args));
  assert.match(summaries[0], /上传 1.*@21/);
  assert.equal(summaries[1], "subtree @12");
  assert.equal(summaries[2], "condition window.ready");
  assert.equal(summaries[3], steps[3].target);
  assert.match(summaries[4], /ref=21.*redacted/);
  assert.doesNotMatch(summaries[4], /private/);
});

test("chat and live voice share the browser workflow", () => {
  for (const prompt of [buildChatSystemPrompt(), buildDefaultSystemInstruction(), buildDefaultSystemInstruction("en-US")]) {
    for (const key of ["action='batch'", "type(clear=true, submit=true)", "keyup", "condition", "state='hidden'",
      "popups", "tabsSummary", "newFrom", "switch_tab", "follow_popup=true", "Escape", "scope='viewport'",
      "scope='subtree'", "root='@12'", "full_page", "label"]) assert.ok(prompt.includes(key), key);
  }
});
