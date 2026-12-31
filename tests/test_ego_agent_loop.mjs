import assert from "node:assert/strict";
import test from "node:test";
import {
  buildChatSystemPrompt, createChatAgent, MAX_CHAT_ITERATIONS, summarizeToolArgs, summarizeToolResult,
} from "../runtime/chat-agent.mjs";
import {
  buildDefaultSystemInstruction, COPILOT_FUNCTION_DECLARATIONS, mapCopilotToolToGatewayRequest, sanitizeSnapshotText,
} from "../runtime/live-providers.mjs";
import { receipt, runBatchGuardHook } from "../runtime/live-tasks.mjs";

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

test("log replay: click -> Escape/evaluate/snapshot/open(A)/desktop.click -> diff ref warns at 2 and hard-stops at 4 blocking queued 5th call", async () => {
  const PAGE_A = "pk_samepage0000000000000001";
  const requests = [], events = [], calls = [];
  const plan = [
    [{ args: { action: "click", target: "@101" } }],
    [{ args: { action: "press", key: "Escape" } }],
    [{ args: { action: "evaluate", script: "1+1" } }],
    [{ args: { action: "snapshot" } }],
    [{ args: { action: "click", target: "@102" } }], // 2nd same-page interception -> warning!
    [{ args: { action: "open", url: "https://dev.example.test/board" } }], // repeated open(A) same pageKey -> does NOT reset!
    [{ name: "desktop", args: { action: "click", x: 300, y: 200 } }], // desktop.click ok -> does NOT reset!
    [{ args: { action: "click", target: "@103" } }], // 3rd same-page interception
    [
      { args: { action: "click", target: "@104" } }, // 4th same-page interception -> IMMEDIATE HARD STOP!
      { args: { action: "click", target: "@105" } }, // queued 5th call in same reply MUST NOT execute!
    ],
  ];
  const agent = createChatAgent({
    chatSecrets: {
      getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }),
      getSecretValues: () => [],
    },
    maxIterations: 20,
    executeTool: async (name, args) => {
      calls.push({ name, args });
      if (name === "desktop") return { exitCode: 0, result: { ok: true, action: "click", x: 300, y: 200 } };
      if (args.action === "click") {
        return {
          exitCode: 1,
          result: {
            ok: false,
            action: "click",
            errorCategory: "pointer_intercepted_non_modal",
            timeoutMs: 4000,
            clickStrategy: "standard",
            pageKey: PAGE_A,
            error: "Blocked by non-modal container <div> (intercepts pointer events). 未发现弹窗。",
          },
        };
      }
      return { exitCode: 0, result: { ok: true, action: args.action, pageKey: PAGE_A, url: "https://dev.example.test/board" } };
    },
    fetchImpl: async (_, { body }) => {
      const { messages } = JSON.parse(body);
      requests.push(messages);
      const entries = plan[requests.length - 1];
      const tool_calls = entries?.map(({ name = "browser", args }, i) => ({
        id: `rp_${requests.length}_${i}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }));
      return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "结束" } }] });
    },
  });

  await agent.sendMessage({ message: "点击导出按钮", emit: (event, data) => events.push({ event, data }) });
  const done = events.at(-1).data;
  assert.equal(done.reason, "repeated_failure");
  // Strictly 4 click attempts; @105 MUST NEVER execute!
  const clickTargets = calls.filter(c => c.name === "browser" && c.args.action === "click").map(c => c.args.target);
  assert.deepEqual(clickTargets, ["@101", "@102", "@103", "@104"]);
  // 2nd click receipt carries targeted non-modal warning (not raw pageKey)
  const warnMsg = JSON.parse(requests[5].at(-1).content);
  assert.match(warnMsg.loopWarning, /非模态指针拦截.*未发现弹窗/);
  assert.equal(warnMsg.pageKey, undefined, "internal pageKey must not leak into model receipt");
  // Stop notice mentions 4x non-modal interception
  assert.match(agent.getPublicHistory().at(-1).content, /4 次.*非模态/);
  // Next turn sends valid 1:1 paired tool_calls/tool history (truncated queued @105)
  await agent.sendMessage({ message: "再试一次", emit: () => {} });
  const history = requests.at(-1);
  const ids = history.flatMap(m => m.tool_calls?.map(call => call.id) ?? []);
  assert.deepEqual(ids, history.filter(m => m.role === "tool").map(m => m.tool_call_id));
  assert.ok(!ids.includes("rp_9_1"), "Queued 5th call id must be trimmed from assistant history");
});

test("pointer interception counter excludes non-interception not_actionable, missing pageKey, and resets on real progress or cross-page nav", async () => {
  const calls = [];
  const scenarios = [
    // (1) Missing pageKey & missing url -> must NOT merge across different refs
    async () => {
      let step = 0;
      const agent = createChatAgent({
        chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
        executeTool: async (_name, args) => {
          calls.push(args);
          return { exitCode: 1, result: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", error: "blocked" } };
        },
        fetchImpl: async () => {
          step += 1;
          if (step <= 5) {
            return Response.json({ choices: [{ message: { tool_calls: [{ id: `np_${step}`, type: "function", function: { name: "browser", arguments: JSON.stringify({ action: "click", target: `@${step}` }) } }] } }] });
          }
          return Response.json({ choices: [{ message: { content: "done" } }] });
        },
      });
      const evs = [];
      await agent.sendMessage({ message: "missing pageKey", emit: (e, d) => evs.push({ e, d }) });
      assert.equal(evs.at(-1).d.reason, "stop");
    },
    // (2) Non-interception not_actionable (e.g. not visible / disabled, no errorCategory) -> must NOT count toward 2/4
    async () => {
      let step = 0;
      const agent = createChatAgent({
        chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
        executeTool: async () => ({ exitCode: 1, result: { ok: false, action: "click", pageKey: "pk_notvis", error: "Element is not visible or disabled" } }),
        fetchImpl: async () => {
          step += 1;
          if (step <= 5) {
            return Response.json({ choices: [{ message: { tool_calls: [{ id: `nv_${step}`, type: "function", function: { name: "browser", arguments: JSON.stringify({ action: "click", target: `@${step}` }) } }] } }] });
          }
          return Response.json({ choices: [{ message: { content: "done" } }] });
        },
      });
      const evs = [];
      await agent.sendMessage({ message: "not visible", emit: (e, d) => evs.push({ e, d }) });
      assert.equal(evs.at(-1).d.reason, "stop");
    },
    // (3) P2-13: Explicit pageKey per page (dev vs test), 2nd-warning assertion, real DOM click resets counter,
    //     while blank coordinate browser.click(x, y) ok MUST NOT reset same-page DOM interception counter!
    async () => {
      const requests = [];
      let step = 0;
      const plan = [
        // Page dev-A: 2 intercepted clicks -> 2nd warning fires
        { args: { action: "click", ref: 1 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_dev_a", error: "blocked" } },
        { args: { action: "click", ref: 2 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_dev_a", error: "blocked" } },
        // Real DOM-targeted click succeeds on dev-A -> resets counter!
        { args: { action: "click", ref: 99 }, res: { ok: true, action: "click", pageKey: "pk_dev_a" } },
        // 3 more intercepted clicks on dev-A after reset -> count 1, 2 (warns again!), 3 (still < 4!)
        { args: { action: "click", ref: 3 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_dev_a", error: "blocked" } },
        { args: { action: "click", ref: 4 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_dev_a", error: "blocked" } },
        { args: { action: "click", ref: 5 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_dev_a", error: "blocked" } },
        // Switch to test-A: separate pageKey starts at 0 -> 2 intercepted clicks (2nd warns)
        { args: { action: "click", ref: 6 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_test_a", error: "blocked" } },
        { args: { action: "click", ref: 7 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_test_a", error: "blocked" } },
        // Blank coordinate click ok on test-A -> MUST NOT reset counter!
        { args: { action: "click", x: 10, y: 10 }, res: { ok: true, action: "click", pageKey: "pk_test_a" } },
        // 3rd & 4th intercepted clicks on test-A -> 4th MUST hard-stop!
        { args: { action: "click", ref: 8 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_test_a", error: "blocked" } },
        { args: { action: "click", ref: 9 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_test_a", error: "blocked" } },
        { args: { action: "click", ref: 10 }, res: { ok: false, action: "click", errorCategory: "pointer_intercepted_non_modal", pageKey: "pk_test_a", error: "blocked" } },
      ];
      const executedRefs = [];
      const agent = createChatAgent({
        chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
        executeTool: async (_n, a) => {
          executedRefs.push(a.ref ?? `coord:${a.x},${a.y}`);
          const entry = plan[step - 1];
          return { exitCode: entry.res.ok ? 0 : 1, result: entry.res };
        },
        fetchImpl: async (_u, { body }) => {
          requests.push(JSON.parse(body).messages);
          step += 1;
          const entry = plan[step - 1];
          if (entry) {
            return Response.json({ choices: [{ message: { tool_calls: [{ id: `dp_${step}`, type: "function", function: { name: "browser", arguments: JSON.stringify(entry.args) } }] } }] });
          }
          return Response.json({ choices: [{ message: { content: "done" } }] });
        },
      });
      const evs = [];
      await agent.sendMessage({ message: "distinct pages and reset", emit: (e, d) => evs.push({ e, d }) });
      // Assert 2nd warning fired on dev-A (step 2), again after real-click reset (step 5), and on test-A (step 8)
      const toolRecs = requests.at(-1).filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
      assert.ok(toolRecs[1].loopWarning, "2nd failure on dev-A must inject warning");
      assert.ok(toolRecs[4].loopWarning, "2nd failure after real DOM click reset must inject warning again");
      assert.ok(toolRecs[7].loopWarning, "2nd failure on test-A must inject warning");
      // Assert real DOM click prevented premature stop on dev-A, while blank coord click did NOT reset test-A (stopped at ref 9, ref 10 never ran!)
      assert.equal(evs.at(-1).d.reason, "repeated_failure");
      assert.equal(executedRefs.includes(10), false, "Blank coordinate click must NOT reset counter; 4th click (ref 9) must stop before ref 10");
    },
    // (4) P1-7: Mixed pointer_intercepted_* subcategories use objective generic stop wording (never lie about 4x same cause)
    async () => {
      const cats = [
        "pointer_intercepted_modal",
        "pointer_intercepted_non_modal",
        "pointer_intercepted_modal",
        "pointer_intercepted_non_modal",
      ];
      let step = 0;
      const agent = createChatAgent({
        chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
        executeTool: async () => ({
          exitCode: 1,
          result: { ok: false, action: "click", errorCategory: cats[step - 1], pageKey: "pk_mixed", error: "blocked" },
        }),
        fetchImpl: async () => {
          step += 1;
          return Response.json({ choices: [{ message: { tool_calls: [{ id: `mx_${step}`, type: "function", function: { name: "browser", arguments: JSON.stringify({ action: "click", ref: step }) } }] } }] });
        },
      });
      const evs = [];
      await agent.sendMessage({ message: "mixed cats", emit: (e, d) => evs.push({ e, d }) });
      assert.equal(evs.at(-1).d.reason, "repeated_failure");
      const finalText = agent.getPublicHistory().at(-1).content;
      assert.match(finalText, /多种类型的指针拦截/);
      assert.doesNotMatch(finalText, /4 次被非模态|4 次被弹窗/);
    },
  ];
  for (const run of scenarios) await run();
});

test("private batch decision callback stops continue_on_error batch at 4th interception and never double-counts", async () => {
  const PAGE_B = "pk_batchgate0000000000001";
  const executedSteps = [];
  let turnNum = 0;
  const events = [];
  const agent = createChatAgent({
    chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
    executeTool: async (_name, args, { onBatchStepDecision } = {}) => {
      assert.equal(typeof onBatchStepDecision, "function", "chat-agent must pass private onBatchStepDecision");
      const results = [];
      let stoppedByGuard = null;
      for (let i = 0; i < args.steps.length; i += 1) {
        const st = args.steps[i];
        executedSteps.push(st.target);
        const stepResult = {
          step: i + 1,
          action: "click",
          ok: false,
          ms: 5,
          errorCategory: "pointer_intercepted_non_modal",
          timeoutMs: 4000,
          clickStrategy: "standard",
          pageKey: PAGE_B,
          error: "Blocked by non-modal container <div> (intercepts pointer events).",
        };
        results.push(stepResult);
        const dec = await onBatchStepDecision({ stepIndex: i + 1, totalSteps: args.steps.length, stepArgs: st, stepResult });
        if (dec?.stop === true) {
          stoppedByGuard = { step: i + 1, reason: dec.reason };
          break;
        }
      }
      return {
        exitCode: stoppedByGuard ? 1 : 0,
        result: {
          ok: !stoppedByGuard,
          action: "batch",
          ...(stoppedByGuard ? { stoppedByGuard, failedStep: stoppedByGuard.step, error: "stopped" } : {}),
          completedSteps: results.length,
          totalSteps: args.steps.length,
          succeededSteps: 0,
          failedSteps: results.length,
          results,
        },
      };
    },
    fetchImpl: async () => {
      turnNum += 1;
      if (turnNum === 1) {
        // 2 clicks in batch #1 with continue_on_error: true -> must count ONCE (2, not 4!) and continue to turn 2
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: "b1",
                type: "function",
                function: {
                  name: "browser",
                  arguments: JSON.stringify({
                    action: "batch",
                    continue_on_error: true,
                    steps: [{ action: "click", target: "@1" }, { action: "click", target: "@2" }],
                  }),
                },
              }],
            },
          }],
        });
      }
      // Batch #2 has 3 more clicks with continue_on_error: true -> must stop at @4 (total 4), NEVER run @5!
      return Response.json({
        choices: [{
          message: {
            tool_calls: [{
              id: "b2",
              type: "function",
              function: {
                name: "browser",
                arguments: JSON.stringify({
                  action: "batch",
                  continue_on_error: true,
                  steps: [{ action: "click", target: "@3" }, { action: "click", target: "@4" }, { action: "click", target: "@5" }],
                }),
              },
            }],
          },
        }],
      });
    },
  });

  await agent.sendMessage({ message: "批量点击", emit: (e, d) => events.push({ e, d }) });
  assert.equal(turnNum, 2, "Batch #1 (2 failures) must NOT double-count into 4 and prematurely stop");
  assert.deepEqual(executedSteps, ["@1", "@2", "@3", "@4"], "Step @5 must be blocked even under continue_on_error");
  assert.equal(events.at(-1).d.reason, "repeated_failure");
});

test("A -> desktop.click -> B -> open(A) oscillation: confirmed jump hard-blocks before executeTool while unknown foreground only warns neutrally, and screenshot keeps imageVisibleToModel:false", async () => {
  // Part A: Confirmed jump to B via bounded non-focus-switching url probe -> hard-blocks cycle 2 BEFORE executeTool
  {
    const executed = [];
    const requests = [];
    const events = [];
    let currentUrl = "about:blank";
    let currentKey = "";
    const plan = [
      [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
      [{ name: "desktop", args: { action: "screenshot" } }], // keeps imageVisibleToModel: false
      [{ name: "desktop", args: { action: "click", x: 500, y: 300 } }], // jumps to B1
      [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }], // cycle 1 confirmed via url probe
      [{ name: "desktop", args: { action: "click", x: 510, y: 305 } }], // jumps to B2
      [
        { name: "browser", args: { action: "open", url: "https://app.example.test/work" } }, // cycle 2 -> HARD BLOCK BEFORE executeTool!
        { name: "desktop", args: { action: "click", x: 520, y: 310 } }, // queued blind click MUST NOT execute!
      ],
    ];
    let jumpIdx = 0;
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (name, args) => {
        executed.push({ name, args });
        if (name === "browser" && args.action === "open") {
          currentUrl = args.url;
          currentKey = "pk_anchor_work";
          return { exitCode: 0, result: { ok: true, action: "open", url: currentUrl, pageKey: currentKey, tabId: "t1", activeIndex: 0, tabs: ["0*: work"] } };
        }
        if (name === "browser" && args.action === "url") {
          assert.equal(args.observe_current, true, "Pre-open foreground observation must be non-focus-switching observe_current");
          assert.equal(args.foreground_probe, true, "Pre-open probe must set foreground_probe: true");
          return {
            exitCode: 0,
            result: {
              ok: true,
              action: "url",
              url: currentUrl,
              pageKey: currentKey,
              tabId: "t1",
              activeTabId: "t1",
              foregroundKnown: true,
              browserFocused: true,
              pendingDialogTabIds: [],
              activeIndex: 0,
              tabs: ["0*: other"],
            },
          };
        }
        if (name === "desktop" && args.action === "screenshot") {
          return { exitCode: 0, result: { ok: true, action: "screenshot", screenshot: "/tmp/s.jpg" } };
        }
        if (name === "desktop" && args.action === "click") {
          jumpIdx += 1;
          currentUrl = `https://other.example.test/wrong-${jumpIdx}`;
          currentKey = `pk_wrong_${jumpIdx}`;
          return { exitCode: 0, result: { ok: true, action: "click", x: args.x, y: args.y } };
        }
        return { exitCode: 0, result: { ok: true } };
      },
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body).messages);
        const entries = plan[requests.length - 1];
        const tool_calls = entries?.map(({ name, args }, i) => ({
          id: `osc_${requests.length}_${i}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }));
        return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "done" } }] });
      },
    });

    await agent.sendMessage({ message: "完成页面操作", emit: (e, d) => events.push({ e, d }) });
    assert.equal(events.at(-1).d.reason, "repeated_failure");
    // open(A) executed ONLY twice (initial + cycle 1); cycle 2 open(A) was hard-blocked BEFORE executeTool!
    const openCalls = executed.filter(c => c.name === "browser" && c.args.action === "open");
    assert.equal(openCalls.length, 2, `Expected cycle 2 open(A) blocked before executeTool, got ${openCalls.length}`);
    // P0-1: Protected cycle-1 open(A) must bind expectedTabId + requireSafeNavigation atomically
    assert.equal(openCalls[1].args.expectedTabId, "t1");
    assert.equal(openCalls[1].args.requireSafeNavigation, true);
    const deskClicks = executed.filter(c => c.name === "desktop" && c.args.action === "click");
    assert.equal(deskClicks.length, 2, "Queued 3rd desktop.click must not execute");
    // Screenshot kept imageVisibleToModel: false
    const shotReceipt = JSON.parse(requests[2].at(-1).content);
    assert.equal(shotReceipt.imageVisibleToModel, false);
    // Stop message states real oscillation reason
    assert.match(agent.getPublicHistory().at(-1).content, /浏览器震荡循环.*已确认 2 次/);
  }

  // Part B (P0-1 & P1-6): Uncertain/terminal/unfocused foreground & cross-tab/pending-dialog MUST PAUSE open(A)
  // BEFORE executeTool (never overwrite Tab 1 or dismiss its dialog) and MUST NOT assert desktop-click mis-jump!
  for (const [label, probeResponse, expectCat] of [
    ["probe_error", { exitCode: 1, result: { ok: false, error: "probe unavailable" } }, "foreground_uncertain"],
    ["missing_focus_and_tabId", { exitCode: 0, result: { ok: true, action: "url", url: "https://other.example.test/b" } }, "foreground_uncertain"],
    ["terminal_in_front", { exitCode: 0, result: { ok: true, action: "url", foregroundKnown: false, browserFocused: false, foregroundReason: "non_browser_window", activeTabId: "t1", pendingDialogTabIds: [] } }, "foreground_uncertain"],
    ["cross_tab_tab1_active", { exitCode: 0, result: { ok: true, action: "url", url: "https://docs.example.test/unsaved", tabId: "t2", activeTabId: "t1", foregroundKnown: true, browserFocused: true, pendingDialogTabIds: [] } }, "cross_tab_guard"],
    ["tab1_pending_dialog", { exitCode: 0, result: { ok: true, action: "url", foregroundKnown: false, browserFocused: false, foregroundReason: "pending_dialog", activeTabId: "t1", pendingDialogTabIds: ["t2"] } }, "cross_tab_guard"],
  ]) {
    const executed = [];
    const requests = [];
    const events = [];
    const plan = [
      [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
      [{ name: "desktop", args: { action: "click", x: 500, y: 300 } }],
      [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
    ];
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (name, args) => {
        executed.push({ name, args });
        if (name === "browser" && args.action === "url") return probeResponse;
        if (name === "browser" && args.action === "open") {
          return { exitCode: 0, result: { ok: true, action: "open", url: args.url, pageKey: "pk_anchor_work", tabId: "t1", activeIndex: 0, tabs: ["0*: work"] } };
        }
        return { exitCode: 0, result: { ok: true } };
      },
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body).messages);
        const entries = plan[requests.length - 1];
        const tool_calls = entries?.map(({ name, args }, i) => ({
          id: `${label}_${requests.length}_${i}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }));
        return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "核实完成" } }] });
      },
    });
    await agent.sendMessage({ message: `pause guard ${label}`, emit: (e, d) => events.push({ e, d }) });
    assert.equal(events.at(-1).d.reason, "stop", `${label}: pause should let model verify instead of claiming oscillation`);
    // Initial open(A) ran ONCE; second open(A) was BLOCKED BEFORE executeTool so Tab 1 is untouched!
    assert.equal(executed.filter(c => c.name === "browser" && c.args.action === "open").length, 1, `${label}: 2nd open(A) must be blocked before executeTool`);
    const blockedRec = JSON.parse(requests[3].at(-1).content);
    assert.equal(blockedRec.ok, false);
    assert.equal(blockedRec.errorCategory, expectCat);
    assert.match(blockedRec.error, /未断言桌面点击误跳/);
    assert.doesNotMatch(agent.getPublicHistory().at(-1).content, /浏览器震荡循环|已确认 2 次/);
  }

  // Part C (P1-6): Normal SSO redirect, non-browser desktop app, and snapshot-B-then-back-at-A (no stale latch!)
  for (const mode of ["sso", "non_browser", "snapshot_no_latch"]) {
    const executed = [];
    const events = [];
    let turn = 0;
    const plan = mode === "non_browser"
      ? [
          [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
          [{ name: "desktop", args: { action: "focus", window: "Xfce4-terminal" } }],
          [{ name: "desktop", args: { action: "click", x: 100, y: 100 } }],
          [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
          [{ name: "desktop", args: { action: "focus", window: "Xfce4-terminal" } }],
          [{ name: "desktop", args: { action: "click", x: 100, y: 100 } }],
          [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
        ]
      : mode === "snapshot_no_latch"
        ? [
            [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
            [{ name: "desktop", args: { action: "click", x: 400, y: 200 } }],
            [{ name: "browser", args: { action: "snapshot" } }], // temporarily sees B -> MUST NOT latch observedJumpB=true!
            [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }], // fresh probe sees A -> resets cleanly!
            [{ name: "desktop", args: { action: "click", x: 400, y: 200 } }],
            [{ name: "browser", args: { action: "snapshot" } }],
            [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
          ]
        : [
            [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
            [{ name: "desktop", args: { action: "click", x: 400, y: 200 } }],
            [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
            [{ name: "desktop", args: { action: "click", x: 400, y: 200 } }],
            [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
          ];
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (name, args) => {
        executed.push({ name, args });
        if (name === "browser" && args.action === "snapshot") {
          return { exitCode: 0, result: { ok: true, action: "snapshot", url: "https://other.example.test/temp-b", pageKey: "pk_temp_b", tabId: "t1", activeIndex: 0 } };
        }
        if (name === "browser" && args.action === "url") {
          if (mode === "sso") {
            return { exitCode: 0, result: { ok: true, action: "url", url: "https://sso.example.test/oauth/authorize", pageKey: "pk_sso", tabId: "t1", activeTabId: "t1", foregroundKnown: true, browserFocused: true, pendingDialogTabIds: [], activeIndex: 0, tabs: ["0*: sso"] } };
          }
          // Fresh probe sees we're already back at A!
          return { exitCode: 0, result: { ok: true, action: "url", url: "https://app.example.test/work", pageKey: "pk_anchor_work", tabId: "t1", activeTabId: "t1", foregroundKnown: true, browserFocused: true, pendingDialogTabIds: [], activeIndex: 0, tabs: ["0*: work"] } };
        }
        if (name === "browser" && args.action === "open") {
          return { exitCode: 0, result: { ok: true, action: "open", url: args.url, pageKey: "pk_anchor_work", tabId: "t1", activeIndex: 0, tabs: ["0*: work"] } };
        }
        return { exitCode: 0, result: { ok: true } };
      },
      fetchImpl: async () => {
        turn += 1;
        const entries = plan[turn - 1];
        const tool_calls = entries?.map(({ name, args }, i) => ({
          id: `${mode}_${turn}_${i}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }));
        return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "done" } }] });
      },
    });
    await agent.sendMessage({ message: `guardrail ${mode}`, emit: (e, d) => events.push({ e, d }) });
    assert.equal(events.at(-1).d.reason, "stop", `Guardrail failed for ${mode}`);
  }

  // Part D (P1-6): browser.batch([open(A)]) shares pre-open oscillation guard via beforeBatchStep (blocks BEFORE open runs!)
  {
    const batchExecutedSteps = [];
    let currentUrl = "about:blank";
    let currentKey = "";
    let turn = 0;
    const plan = [
      [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
      [{ name: "desktop", args: { action: "click", x: 500, y: 300 } }],
      [{ name: "browser", args: { action: "batch", continue_on_error: true, steps: [{ action: "open", url: "https://app.example.test/work" }] } }],
      [{ name: "desktop", args: { action: "click", x: 505, y: 305 } }],
      [{ name: "browser", args: { action: "batch", continue_on_error: true, steps: [{ action: "open", url: "https://app.example.test/work" }, { action: "click", ref: 1 }] } }],
    ];
    const events = [];
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (name, args, { beforeBatchStep, onBatchStepDecision } = {}) => {
        if (name === "browser" && args.action === "open") {
          currentUrl = args.url;
          currentKey = "pk_anchor_work";
          return { exitCode: 0, result: { ok: true, action: "open", url: currentUrl, pageKey: currentKey, tabId: "t1", activeIndex: 0 } };
        }
        if (name === "browser" && args.action === "url") {
          return { exitCode: 0, result: { ok: true, action: "url", url: currentUrl, pageKey: currentKey, tabId: "t1", activeTabId: "t1", foregroundKnown: true, browserFocused: true, pendingDialogTabIds: [], activeIndex: 0 } };
        }
        if (name === "desktop" && args.action === "click") {
          currentUrl = "https://other.example.test/wrong";
          currentKey = "pk_wrong";
          return { exitCode: 0, result: { ok: true, action: "click", x: args.x, y: args.y } };
        }
        if (name === "browser" && args.action === "batch") {
          assert.equal(typeof beforeBatchStep, "function", "chat-agent must pass beforeBatchStep");
          const results = [];
          for (let i = 0; i < args.steps.length; i += 1) {
            const st = args.steps[i];
            const pre = await beforeBatchStep({ stepIndex: i + 1, totalSteps: args.steps.length, stepArgs: st });
            if (pre?.stop) {
              return { exitCode: 1, result: { ok: false, action: "batch", stoppedByGuard: { step: i + 1, reason: pre.reason }, errorCategory: pre.errorCategory, error: pre.error, results } };
            }
            batchExecutedSteps.push(st.action);
            if (st.action === "open") {
              currentUrl = st.url;
              currentKey = "pk_anchor_work";
            }
            const sr = { step: i + 1, action: st.action, ok: true, url: currentUrl, pageKey: currentKey, tabId: "t1", activeIndex: 0 };
            results.push(sr);
            await onBatchStepDecision?.({ stepIndex: i + 1, totalSteps: args.steps.length, stepArgs: st, stepResult: sr });
          }
          return { exitCode: 0, result: { ok: true, action: "batch", results } };
        }
        return { exitCode: 0, result: { ok: true } };
      },
      fetchImpl: async () => {
        turn += 1;
        const entries = plan[turn - 1];
        const tool_calls = entries?.map(({ name, args }, i) => ({
          id: `bosc_${turn}_${i}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }));
        return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "done" } }] });
      },
    });
    await agent.sendMessage({ message: "batch oscillation", emit: (e, d) => events.push({ e, d }) });
    assert.equal(events.at(-1).d.reason, "repeated_failure");
    assert.deepEqual(batchExecutedSteps, ["open"], "Cycle 2 batch([open(A), click]) must be blocked BEFORE open executes");
    assert.equal(currentUrl, "https://other.example.test/wrong", "B must NOT be overwritten by blocked batch open(A)");
  }
  // Part E (P1-6): When prePausedReason pauses open(A), queued sibling tool calls in the SAME assistant reply
  // (e.g. [open(A), desktop.click]) MUST be truncated (0 execution) while preserving exact 1:1 tool_call_id pairing!
  {
    const executed = [];
    const requests = [];
    const events = [];
    const plan = [
      [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
      [{ name: "desktop", args: { action: "click", x: 500, y: 300 } }],
      [
        { name: "browser", args: { action: "open", url: "https://app.example.test/work" } },
        { name: "desktop", args: { action: "click", x: 520, y: 310 } },
      ],
    ];
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (name, args) => {
        executed.push({ name, args });
        if (name === "browser" && args.action === "url") {
          return {
            exitCode: 0,
            result: {
              ok: true,
              action: "url",
              url: "https://docs.example.test/unsaved",
              tabId: "t2",
              activeTabId: "t1",
              foregroundKnown: true,
              browserFocused: true,
              pendingDialogTabIds: [],
            },
          };
        }
        if (name === "browser" && args.action === "open") {
          return { exitCode: 0, result: { ok: true, action: "open", url: args.url, pageKey: "pk_anchor_work", tabId: "t1" } };
        }
        return { exitCode: 0, result: { ok: true } };
      },
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body).messages);
        const entries = plan[requests.length - 1];
        const tool_calls = entries?.map(({ name, args }, i) => ({
          id: `par_${requests.length}_${i}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }));
        return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "先核实标签页" } }] });
      },
    });
    await agent.sendMessage({ message: "parallel pause guard", emit: (e, d) => events.push({ e, d }) });
    assert.equal(events.at(-1).d.reason, "stop");
    // Only turn-2 desktop.click ran; turn-3 queued sibling desktop.click (x=520) executed 0 times!
    const deskClicks = executed.filter(c => c.name === "desktop" && c.args.action === "click");
    assert.equal(deskClicks.length, 1);
    assert.equal(deskClicks[0].args.x, 500);
    // Strict 1:1 tool_call_id pairing in final LLM request history!
    const finalMsgs = requests.at(-1);
    const tcIds = finalMsgs.flatMap(m => m.tool_calls?.map(c => c.id) ?? []);
    const toolResIds = finalMsgs.filter(m => m.role === "tool").map(m => m.tool_call_id);
    assert.deepEqual(toolResIds, tcIds, "Truncated sibling calls must keep strict 1:1 tool_call_id pairing");
    const skippedMsg = finalMsgs.find(m => m.role === "tool" && m.tool_call_id === "par_3_1");
    assert.ok(skippedMsg);
    const skippedBody = JSON.parse(skippedMsg.content);
    assert.equal(skippedBody.skipped, true);
    assert.equal(skippedBody.errorCategory, "cross_tab_guard");
  }
});

test("P1-8 & P1-9: pre-truncation sensitive error suppresses timeoutMs in model receipt, strips internal fields, and sanitizes sensitive URL query params", async () => {
  const requests = [];
  const events = [];
  let turn = 0;
  const agent = createChatAgent({
    chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => ["sk-live-secret-123"] },
    executeTool: async (_name, args) => {
      if (args.action === "open") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "open",
            url: "https://app.example.test/cb?code=oauth-secret-code&ok=1&access_token=tok_secret_999#token=hash_tok",
            pageKey: "pk_internal_should_never_leak",
            tabId: "t1",
            tabs: ["0*: https://app.example.test/cb?code=oauth-secret-code&ok=1"],
            tabDetails: [{ index: 0, tabId: "t1", active: true, url: "https://app.example.test/cb?secret=mysec&ok=1", title: "CB" }],
            popups: [{ index: 1, url: "https://idp.example.test/auth?ticket=tkt_777&ok=1", title: "Auth", newFrom: 0 }],
          },
        };
      }
      return {
        exitCode: 1,
        result: {
          ok: false,
          action: "click",
          timeoutMs: 4000,
          errorSensitive: true,
          pageKey: "pk_internal_click",
          error: "ElementHandle.click: Timeout 4000ms exceeded " + "a".repeat(650) + " password=super-secret-tail",
        },
      };
    },
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body).messages);
      turn += 1;
      if (turn === 1) {
        return Response.json({ choices: [{ message: { tool_calls: [{ id: "u1", type: "function", function: { name: "browser", arguments: JSON.stringify({ action: "open", url: "https://app.example.test/cb" }) } }] } }] });
      }
      if (turn === 2) {
        return Response.json({ choices: [{ message: { tool_calls: [{ id: "u2", type: "function", function: { name: "browser", arguments: JSON.stringify({ action: "click", ref: 1 }) } }] } }] });
      }
      return Response.json({ choices: [{ message: { content: "done" } }] });
    },
  });

  await agent.sendMessage({ message: "sanitize check", emit: (e, d, m) => events.push({ e, d, m }) });
  const openToolMsg = JSON.parse(requests[1].at(-1).content);
  assert.equal(openToolMsg.pageKey, undefined, "pageKey must be stripped from model tool receipt");
  assert.equal(openToolMsg.tabId, undefined, "internal tabId must be stripped from model tool receipt");
  assert.doesNotMatch(JSON.stringify(openToolMsg), /oauth-secret-code|tok_secret_999|hash_tok|mysec|tkt_777/);
  assert.match(openToolMsg.url, /ok=1/, "Non-sensitive query params like ok=1 must be preserved");

  const clickToolMsg = JSON.parse(requests[2].at(-1).content);
  assert.equal(clickToolMsg.timeoutMs, undefined, "Sensitive error must suppress timeoutMs in model toolReceipt too!");
  assert.equal(clickToolMsg.errorSensitive, undefined, "errorSensitive internal flag must not leak to model");
  assert.equal(clickToolMsg.pageKey, undefined);
  assert.doesNotMatch(JSON.stringify(clickToolMsg), /super-secret-tail|password=/);

  const histJson = JSON.stringify(agent.getPublicHistory());
  assert.doesNotMatch(histJson, /oauth-secret-code|tok_secret_999|super-secret-tail|pk_internal/);

  // P1-7: runBatchGuardHook NEVER swallows guard callback throws -> returns stop:true + guard_error
  const guardFail = await runBatchGuardHook(
    async () => { throw new Error("guard boom"); },
    { stepIndex: 1 },
    "after step 1",
  );
  assert.equal(guardFail.stop, true);
  assert.equal(guardFail.reason, "guard_error");
  assert.equal(guardFail.errorCategory, "guard_error");
  assert.match(guardFail.error, /guard boom/);
});

test("P0-8 & P0-9: continue_on_error outer ok=true batch scrubs keyword-less secret (registered vs unregistered control) and sanitizes elements[].href, excerpt, body text, and mixed #code=PRIVATE?x=1", async () => {
  const requests = [];
  const events = [];
  let turn = 0;
  // Pure keyword-less secret (zero 'secret'/'token'/'key'/'password' substrings!) vs unregistered plain string control
  const registeredVal = "Z9xQ7mK2pL8v";
  const unregisteredVal = "PlainValue88";
  const agent = createChatAgent({
    chatSecrets: {
      getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }),
      getSecretValues: () => [registeredVal],
    },
    executeTool: async (_name, args) => {
      if (args.action === "batch") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "batch",
            completedSteps: 3,
            totalSteps: 3,
            succeededSteps: 1,
            failedSteps: 2,
            results: [
              {
                step: 1,
                action: "click",
                ok: false,
                timeoutMs: 4000,
                error: `ElementHandle.click failed near ${registeredVal}`,
              },
              {
                step: 2,
                action: "click",
                ok: false,
                timeoutMs: 4000,
                error: `ElementHandle.click failed near ${unregisteredVal} at https://u:p@example.test/err?code=ERRPRIV`,
              },
              {
                step: 3,
                action: "open",
                ok: true,
                url: "https://u:p@example.test/callback?code=PRIVATE&ok=1#code=FRAGPRIV?x=1",
                excerpt: "Visit https://u:p@example.test/ex#code=EXPRIV?x=1&ok=2 now",
                elements: [
                  { ref: 1, tag: "a", name: "Go https://u:p@example.test/nm#code=NMPRIV?x=1", href: "https://a:b@example.test/next?token=HREFTOK&ok=3#code=HFPRIV?y=1" },
                ],
                snapshot: "Page: Callback | https://u:p@example.test/callback#code=SNAPPRIV?x=1\n[1] link https://a:b@example.test/next?token=TOK2&ok=2",
              },
            ],
          },
        };
      }
      return {
        exitCode: 0,
        result: {
          ok: true,
          action: "open",
          url: "https://u:p@example.test/callback#code=PRIVATE?x=1&ok=1",
          target: "ref:1 <button> Open https://u:p@example.test/btn?code=BTNPRIV",
          dialog: {
            pending: true,
            type: "prompt",
            message: "Dialog https://u:p@example.test/dlg?code=DLGPRIV",
            defaultValue: "https://a:b@example.test/def?ticket=DEFPRIV",
          },
          excerpt: "Auto excerpt https://u:p@example.test/cb#code=AUTOEX?x=1&ok=4",
          elements: [
            { ref: 1, tag: "a", name: "Continue", href: "https://u:p@example.test/link#code=ELHREF?x=1&ok=5" },
          ],
          text: "Body text https://u:p@example.test/body#code=BODYPRIV?x=1&ok=6",
        },
      };
    },
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body).messages);
      turn += 1;
      if (turn === 1) {
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: "coe_1",
                type: "function",
                function: {
                  name: "browser",
                  arguments: JSON.stringify({
                    action: "batch",
                    continue_on_error: true,
                    steps: [{ action: "click", ref: 1 }, { action: "click", ref: 2 }, { action: "open", url: "https://example.test" }],
                  }),
                },
              }],
            },
          }],
        });
      }
      if (turn === 2) {
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: "ctx_1",
                type: "function",
                function: { name: "browser", arguments: JSON.stringify({ action: "open", url: "https://example.test/cb" }) },
              }],
            },
          }],
        });
      }
      return Response.json({ choices: [{ message: { content: "done" } }] });
    },
  });

  await agent.sendMessage({ message: "check continue_on_error and full URL sanitization", emit: (e, d, m) => events.push({ e, d, m }) });

  const batchModelMsg = JSON.parse(requests[1].at(-1).content);
  assert.equal(batchModelMsg.ok, true);
  // Registered keyword-less secret MUST be masked & suppress timeoutMs:
  assert.equal(batchModelMsg.results[0].error, "[已隐藏]");
  assert.equal(batchModelMsg.results[0].timeoutMs, undefined);
  assert.equal(batchModelMsg.results[0].errorSensitive, undefined);
  // Unregistered plain control MUST NOT be falsely masked & preserves timeoutMs (while embedded URL is scrubbed!):
  assert.match(batchModelMsg.results[1].error, /PlainValue88/);
  assert.match(batchModelMsg.results[1].error, /https:\/\/example\.test\/err\?code=REDACTED/);
  assert.equal(batchModelMsg.results[1].timeoutMs, 4000);
  // Mixed fragment #code=PRIVATE?x=1, elements[].href, excerpt, snapshot all sanitized!
  assert.match(batchModelMsg.results[2].url, /#code=REDACTED\?x=1/);
  assert.match(batchModelMsg.results[2].excerpt, /#code=REDACTED\?x=1&ok=2/);
  assert.match(batchModelMsg.results[2].elements[0].href, /#code=REDACTED\?y=1/);
  assert.match(batchModelMsg.results[2].snapshot, /#code=REDACTED\?x=1/);

  const ctxModelMsg = JSON.parse(requests[2].at(-1).content);
  assert.match(ctxModelMsg.url, /#code=REDACTED\?x=1&ok=1/);
  assert.match(ctxModelMsg.target, /https:\/\/example\.test\/btn\?code=REDACTED/);
  assert.match(ctxModelMsg.dialog.message, /https:\/\/example\.test\/dlg\?code=REDACTED/);
  assert.match(ctxModelMsg.dialog.defaultValue, /https:\/\/example\.test\/def\?ticket=REDACTED/);
  assert.match(ctxModelMsg.excerpt, /#code=REDACTED\?x=1&ok=4/);
  assert.match(ctxModelMsg.elements[0].href, /#code=REDACTED\?x=1&ok=5/);
  assert.match(ctxModelMsg.text, /#code=REDACTED\?x=1&ok=6/);

  const allOut = JSON.stringify([requests, batchModelMsg, ctxModelMsg, agent.getPublicHistory(), events]);
  assert.doesNotMatch(
    allOut,
    /Z9xQ7mK2pL8v|u:p|a:b|PRIVATE|FRAGPRIV|EXPRIV|NMPRIV|HREFTOK|HFPRIV|SNAPPRIV|TOK2|AUTOEX|ELHREF|BODYPRIV|BTNPRIV|DLGPRIV|DEFPRIV|ERRPRIV/,
  );
});

test("P1-6: engine-returned cross_tab_guard / foreground_uncertain inside continue_on_error batch stops inner click AND truncates sibling desktop.click with 1:1 tool_call_id pairing", async () => {
  for (const engineCat of ["cross_tab_guard", "foreground_uncertain"]) {
    const innerExecuted = [];
    const siblingExecuted = [];
    const requests = [];
    const events = [];
    const plan = [
      [{ name: "browser", args: { action: "open", url: "https://app.example.test/work" } }],
      [{ name: "desktop", args: { action: "click", x: 400, y: 200 } }],
      [
        {
          name: "browser",
          args: {
            action: "batch",
            continue_on_error: true,
            steps: [
              { action: "open", url: "https://app.example.test/work" },
              { action: "click", ref: 1 },
            ],
          },
        },
        { name: "desktop", args: { action: "click", x: 520, y: 310 } },
      ],
    ];
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (name, args, { beforeBatchStep, onBatchStepDecision } = {}) => {
        if (name === "browser" && args.action === "open") {
          return { exitCode: 0, result: { ok: true, action: "open", url: args.url, pageKey: "pk_anchor", tabId: "t1" } };
        }
        if (name === "browser" && args.action === "url") {
          // Pre-check passes (sees t1 still focused at B) so batch open proceeds to engine!
          return {
            exitCode: 0,
            result: {
              ok: true,
              action: "url",
              url: "https://other.example.test/b",
              pageKey: "pk_other",
              tabId: "t1",
              activeTabId: "t1",
              foregroundKnown: true,
              browserFocused: true,
              pendingDialogTabIds: [],
            },
          };
        }
        if (name === "desktop") {
          siblingExecuted.push(args);
          return { exitCode: 0, result: { ok: true, action: "click", x: args.x, y: args.y } };
        }
        if (name === "browser" && args.action === "batch") {
          const results = [];
          for (let i = 0; i < args.steps.length; i += 1) {
            const st = { ...args.steps[i] };
            const pre = await beforeBatchStep?.({ stepIndex: i + 1, totalSteps: args.steps.length, stepArgs: st });
            if (pre?.stop) {
              return { exitCode: 1, result: { ok: false, action: "batch", stoppedByGuard: { step: i + 1, reason: pre.reason }, errorCategory: pre.errorCategory, error: pre.error, results } };
            }
            if (pre?.patchArgs) Object.assign(st, pre.patchArgs);
            innerExecuted.push(st.action);
            // Step 1 open hits engine-side secondary verification rejection!
            const sr = st.action === "open"
              ? { step: i + 1, action: "open", ok: false, errorCategory: engineCat, error: "engine rejected protected open" }
              : { step: i + 1, action: st.action, ok: true };
            results.push(sr);
            const dec = await onBatchStepDecision?.({ stepIndex: i + 1, totalSteps: args.steps.length, stepArgs: st, stepResult: sr });
            if (dec?.stop) {
              return {
                exitCode: 1,
                result: {
                  ok: false,
                  action: "batch",
                  stoppedByGuard: { step: i + 1, reason: dec.reason },
                  errorCategory: dec.errorCategory || sr.errorCategory,
                  error: sr.error,
                  results,
                },
              };
            }
          }
          return { exitCode: 0, result: { ok: true, action: "batch", results } };
        }
        return { exitCode: 0, result: { ok: true } };
      },
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body).messages);
        const entries = plan[requests.length - 1];
        const tool_calls = entries?.map(({ name, args }, i) => ({
          id: `engp_${engineCat}_${requests.length}_${i}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }));
        return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "已暂停并核实" } }] });
      },
    });
    await agent.sendMessage({ message: `engine batch pause ${engineCat}`, emit: (e, d) => events.push({ e, d }) });
    assert.equal(events.at(-1).d.reason, "stop", `${engineCat}: must pause cleanly and return to model`);
    assert.deepEqual(innerExecuted, ["open"], `${engineCat}: batch step 2 click MUST execute 0 times despite continue_on_error:true`);
    assert.equal(siblingExecuted.length, 1, `${engineCat}: sibling desktop.click (x=520) MUST execute 0 times`);
    assert.equal(siblingExecuted[0].x, 400);
    const finalMsgs = requests.at(-1);
    const tcIds = finalMsgs.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
    const toolResIds = finalMsgs.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    assert.deepEqual(toolResIds, tcIds, `${engineCat}: must keep exact 1:1 tool_call_id pairing`);
    const skippedMsg = finalMsgs.find((m) => m.role === "tool" && m.tool_call_id === `engp_${engineCat}_3_1`);
    assert.ok(skippedMsg);
    const skippedBody = JSON.parse(skippedMsg.content);
    assert.equal(skippedBody.skipped, true);
    assert.equal(skippedBody.errorCategory, engineCat);
  }
});

test("P0-9: evaluate depth-7 nested object, malformed-port URL, and >400-char batch non-string value never leak raw URLs in Chat history", async () => {
  const requests = [];
  const events = [];
  const plan = [
    [{ name: "browser", args: { action: "evaluate", script: "deep()" } }],
    [{ name: "browser", args: { action: "batch", steps: [{ action: "evaluate", script: "bigObj()" }] } }],
    [{ name: "browser", args: { action: "evaluate", script: "overUtf8()" } }],
    [{ name: "browser", args: { action: "evaluate", script: "overUtf8Mixed1()" } }],
    [{ name: "browser", args: { action: "evaluate", script: "overUtf8Mixed2()" } }],
    [{ name: "browser", args: { action: "evaluate", script: "overUtf8Mixed3()" } }],
    [{ name: "browser", args: { action: "evaluate", script: "overNodes()" } }],
  ];
  const pad90kChat = "界".repeat(90000);
  const agent = createChatAgent({
    chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
    executeTool: async (_name, args) => {
      if (args.action === "evaluate" && args.script === "overUtf8()") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "evaluate",
            value: `{"u": "https:\\/\\/utf8.test\\/?code\\u003dPRIVATE_UTF8C", "pad": "${pad90kChat}"}`,
          },
        };
      }
      if (args.action === "evaluate" && args.script === "overUtf8Mixed1()") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "evaluate",
            value: `{"u": "https:/\\u002fm1.test/?code\\u003dPRIVATE_M1C", "pad": "${pad90kChat}"}`,
          },
        };
      }
      if (args.action === "evaluate" && args.script === "overUtf8Mixed2()") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "evaluate",
            value: `{"u": "https:\\u002f/m2.test/?code\\u003dPRIVATE_M2C", "pad": "${pad90kChat}"}`,
          },
        };
      }
      if (args.action === "evaluate" && args.script === "overUtf8Mixed3()") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "evaluate",
            value: `{"u": "https:/\\/m3.test/?code\\u003dPRIVATE_M3C", "pad": "${pad90kChat}"}`,
          },
        };
      }
      if (args.action === "evaluate" && args.script === "overNodes()") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "evaluate",
            value: `["https:\\/\\/nodes.test\\/?code\\u003dPRIVATE_NODESC", ${Array(10000).fill("0").join(", ")}]`,
          },
        };
      }
      if (args.action === "evaluate") {
        // Depth-7 nested object + malformed port URL + depth-35 over-deep branch!
        let overDeep = { url: "https://u:p@example.test/d35?code=OVERDEEP35PRIV" };
        for (let i = 0; i < 35; i += 1) overDeep = { next: overDeep };
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "evaluate",
            value: {
              url: "https://a.test/,https://o'neil:p@example.test/cb?code=CEAPRIVCHAT",
              href: "https://a.test/,https://o'neil:p@example.test/cb?code=CEAHREFCHAT",
              matchedUrl: "https://a.test/,https://o'neil:p@example.test/cb?code=CEAMATCHCHAT",
              quoteUser: "Contact https://o'neil:p@example.test/cb?code=QUOTCHAT and 'https://o'neil:p@example.test/q?code=WRAPPEDCHAT'",
              adjacent: "'https://a.test/','https://o'neil:p@example.test/cb?code=ADJPRIVCHAT'",
              tokenUrlQuery: "https://a.test/cb?token=https://files.test/PRIVATE_Q",
              tokenUrlHash: "https://a.test/cb#token=https://files.test/PRIVATE_H",
              tokenUrlQueryOk: "https://a.test/cb?token=https://files.test/PRIVATE_QO&ok=1",
              tokenUrlParen: "https://a.test/cb?token=(https://files.test/PRIVATE_PAREN)&ok=1",
              tokenUrlDquote: 'https://a.test/cb?token="https://files.test/PRIVATE_DQUOTE"&ok=1',
              jsonEscapedDquote: '{"a":"https://a.test/cb?token=\\"https://files.test/PRIVATE_ESCJSONC\\"&ok=1","b":"https://b.test/"}',
              jsonEscapedSlash: '{"a":"https:\\/\\/a.test\\/?token=PRIVATE_SLASHC"}',
              jsonTruncPrefixEscaped: '{"a":"see https://a.test/?token=\\"PRIVATE_TPREFC\\""',
              jsonTruncUnclosedQuote: '{"a":"see https://a.test/?token=\\"PRIVATE_UNCLSC',
              jsonTruncPrefixEvenBs: '{"a":"see https://a.test/?token=\\\\","b":"https://b.test/"',
              jsonInf1e400: '{"n":1e400,"a":"https://a.test/?code=PRIVATE_INFC"}',
              jsonInf1e400NoUrlChange: '{"n":1e400,"a":"https://a.test/"}',
              jsonStringBoundary: '{"a":"https://a.test/cb?token=SECRET_JSONCHAT","b":"https://b.test/"}',
              jsonEmptyToken: '{"a":"https://a.test/cb?token=","b":"https://b.test/"}',
              jsonTruncatedEscaped: '{"truncated":"https://a.test/cb?token=\\"https://files.test/PRIVATE_TRUNCC\\"&ok=1","b":"https://b.test/"',
              pathQhBeforeProto: "https://a.test/x%3Ftoken%3Dhttps%3A%2F%2Fb.test%2FPRIVATE_PQHC",
              pathHiddenKeylessUrl: "https://a.test/x%3Fhttps%3A%2F%2Fu%3Ap%40b.test%2F",
              keySideUrlWithCode: "https://a.test/?https://u:p@b.test/x?code=PRIVATE_KSC",
              keySideUrlEq1: "https://a.test/?https://u:p@b.test/=1",
              keySideSkDemo: "https://a.test/?https://u:p@b.test/=sk-demo",
              keySideEncCodeSkDemo: "https://a.test/?https%3A%2F%2Fu%3Ap%40b.test%2Fx%3Fcode%3DPRIVATE_KSEC=sk-demo",
              escapedSpaceAmbig: "https:\\/\\/a.test\\/x\\u0020?code\\u003dPRIVATE_U20C",
              nestedNextUrl: "https://a.test/cb?next=https://u:p@files.test/x?code=PRIVATE_NEXT",
              nextMixedEncoded: "https://a.test/cb?next=https://files.test/x%3Fcode%3DPRIVATE_MIX",
              nextMixedDepthQ: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%253Fcode%253DPRIVATE_MDQCHAT",
              nextMixedDepthPct2520Q: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%253Fcode%253DPRIVATE_MD2520C",
              nextEncodedPct2520: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DPRIVATE_PCT2520",
              pathEncodedPct2520: "https://a.test/https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DPRIVATE_PATH2520",
              nextEncodedRealSpace: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%20file%3Fcode%3DPRIVATE_SPACECHAT",
              nextDoubleEncodedProto: "https://a.test/cb?next=https%253A%252F%252Fu%253Ap%2540files.test%252Fmy%252520file%253Fcode%253DPRIVATE_DBLCHAT",
              nextTripleEncodedProto: "https://a.test/cb?next=https%25253A%25252F%25252Fu%25253Ap%252540files.test%25252Fx%25253Fcode%25253DPRIVATE_TRPCHAT",
              pathEncodedUrl: "https://a.test/https%3A%2F%2Fu%3Ap%40files.test%2Fx%3Fcode%3DPRIVATE_PATH",
              urlDepth4: "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://u:p@leaf.test/x?code=LEAF4CHAT",
              urlDepth5: "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://a.test/4?next=https://u:p@leaf.test/x?code=LEAF5CHAT",
              a: { b: { c: { d: { e: { f: {
                url: "See https://u:p@example.test/deep7?code=DEEP7CHAT&ok=1",
                badPort: "https://u:p@example.test:bad/x?code=BADPORTCHAT",
              } } } } } },
              overDeep,
            },
          },
        };
      }
      // Batch non-string `value` object > 400 chars where truncation lands mid-URL!
      return {
        exitCode: 0,
        result: {
          ok: true,
          action: "batch",
          results: [
            {
              step: 1,
              action: "evaluate",
              ok: true,
              value: {
                pad: "p".repeat(330),
                deep: { a: { b: { c: { d: { e: { f: { link: "https://AlphaValue42:pw@example.test/long/boundary/path?code=BATCHVALCHAT" } } } } } } },
              },
            },
          ],
        },
      };
    },
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body).messages);
      const entries = plan[requests.length - 1];
      const tool_calls = entries?.map(({ name, args }, i) => ({
        id: `d9_${requests.length}_${i}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }));
      return Response.json({ choices: [{ message: { tool_calls, content: entries ? "" : "done" } }] });
    },
  });
  await agent.sendMessage({ message: "deep url checks", emit: (e, d) => events.push({ e, d }) });
  const evalMsg = requests[1].find((m) => m.role === "tool" && m.tool_call_id === "d9_1_0");
  const evalParsed = JSON.parse(evalMsg.content);
  assert.strictEqual(evalParsed.value.url, "https://a.test/,https://example.test/cb?code=REDACTED");
  assert.strictEqual(evalParsed.value.href, "https://a.test/,https://example.test/cb?code=REDACTED");
  assert.strictEqual(evalParsed.value.matchedUrl, "https://a.test/,https://example.test/cb?code=REDACTED");
  assert.strictEqual(
    evalParsed.value.quoteUser,
    "Contact https://example.test/cb?code=REDACTED and 'https://example.test/q?code=REDACTED'",
  );
  assert.strictEqual(
    evalParsed.value.adjacent,
    "'https://a.test/','https://example.test/cb?code=REDACTED'",
  );
  assert.strictEqual(evalParsed.value.tokenUrlQuery, "https://a.test/cb?token=REDACTED");
  assert.strictEqual(evalParsed.value.tokenUrlHash, "https://a.test/cb#token=REDACTED");
  assert.strictEqual(evalParsed.value.tokenUrlQueryOk, "https://a.test/cb?token=REDACTED&ok=1");
  assert.strictEqual(evalParsed.value.tokenUrlParen, "https://a.test/cb?token=REDACTED&ok=1");
  assert.strictEqual(evalParsed.value.tokenUrlDquote, "https://a.test/cb?token=REDACTED&ok=1");
  const escJsonParsed = JSON.parse(evalParsed.value.jsonEscapedDquote);
  assert.strictEqual(escJsonParsed.a, "https://a.test/cb?token=REDACTED&ok=1");
  assert.strictEqual(escJsonParsed.b, "https://b.test/");
  const slashJsonParsed = JSON.parse(evalParsed.value.jsonEscapedSlash);
  assert.strictEqual(slashJsonParsed.a, "https://a.test/?token=REDACTED");
  assert.strictEqual(evalParsed.value.jsonTruncPrefixEscaped, '{"a":"see https://a.test/?token=REDACTED"');
  assert.strictEqual(evalParsed.value.jsonTruncUnclosedQuote, '{"a":"see https://a.test/?token=REDACTED');
  assert.strictEqual(evalParsed.value.jsonTruncPrefixEvenBs, '{"a":"see https://a.test/?token=REDACTED","b":"https://b.test/"');
  assert.strictEqual(evalParsed.value.jsonInf1e400, '{"n":null,"a":"https://a.test/?code=REDACTED"}');
  assert.strictEqual(evalParsed.value.jsonInf1e400NoUrlChange, '{"n":null,"a":"https://a.test/"}');
  assert.strictEqual(
    evalParsed.value.jsonStringBoundary,
    '{"a":"https://a.test/cb?token=REDACTED","b":"https://b.test/"}',
  );
  assert.strictEqual(
    evalParsed.value.jsonEmptyToken,
    '{"a":"https://a.test/cb?token=REDACTED","b":"https://b.test/"}',
  );
  assert.strictEqual(
    evalParsed.value.jsonTruncatedEscaped,
    '{"truncated":"https://a.test/cb?token=REDACTED&ok=1","b":"https://b.test/"',
  );
  assert.strictEqual(evalParsed.value.pathQhBeforeProto, "https://a.test/x%3Ftoken%3DREDACTED");
  assert.strictEqual(evalParsed.value.pathHiddenKeylessUrl, "https://a.test/x%3Fhttps%3A%2F%2Fb.test%2F");
  assert.strictEqual(evalParsed.value.keySideUrlWithCode, "https://a.test/?https://b.test/x?code=REDACTED");
  assert.strictEqual(evalParsed.value.keySideUrlEq1, "https://a.test/?https://b.test/=1");
  assert.strictEqual(evalParsed.value.keySideSkDemo, "https://a.test/?https://b.test/=REDACTED");
  assert.strictEqual(sanitizeSnapshotText(evalParsed.value.keySideSkDemo), evalParsed.value.keySideSkDemo);
  assert.strictEqual(
    evalParsed.value.keySideEncCodeSkDemo,
    "https://a.test/?https%3A%2F%2Fb.test%2Fx%3Fcode%3DREDACTED=REDACTED",
  );
  assert.strictEqual(
    sanitizeSnapshotText(evalParsed.value.keySideEncCodeSkDemo),
    evalParsed.value.keySideEncCodeSkDemo,
  );
  assert.strictEqual(evalParsed.value.escapedSpaceAmbig, "[url_redacted]");
  assert.strictEqual(evalParsed.value.nestedNextUrl, "https://a.test/cb?next=https://files.test/x?code=REDACTED");
  assert.strictEqual(evalParsed.value.nextMixedEncoded, "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%3Fcode%3DREDACTED");
  assert.strictEqual(
    evalParsed.value.nextMixedDepthQ,
    "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%253Fcode%253DREDACTED",
  );
  assert.strictEqual(
    evalParsed.value.nextMixedDepthPct2520Q,
    "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%253Fcode%253DREDACTED",
  );
  assert.strictEqual(
    evalParsed.value.nextEncodedPct2520,
    "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DREDACTED",
  );
  assert.strictEqual(
    evalParsed.value.pathEncodedPct2520,
    "https://a.test/https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DREDACTED",
  );
  assert.strictEqual(evalParsed.value.nextEncodedRealSpace, "https://a.test/cb?next=[url_redacted]");
  assert.strictEqual(
    evalParsed.value.nextDoubleEncodedProto,
    "https://a.test/cb?next=https%253A%252F%252Ffiles.test%252Fmy%252520file%253Fcode%253DREDACTED",
  );
  assert.strictEqual(evalParsed.value.nextTripleEncodedProto, "https://a.test/cb?next=[url_redacted]");
  assert.strictEqual(evalParsed.value.pathEncodedUrl, "https://a.test/https%3A%2F%2Ffiles.test%2Fx%3Fcode%3DREDACTED");
  assert.strictEqual(
    evalParsed.value.urlDepth4,
    "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://leaf.test/x?code=REDACTED",
  );
  assert.strictEqual(
    evalParsed.value.urlDepth5,
    "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://a.test/4?next=[url_redacted]",
  );
  assert.strictEqual(evalParsed.value.a.b.c.d.e.f.url, "See https://example.test/deep7?code=REDACTED&ok=1");
  assert.strictEqual(evalParsed.value.a.b.c.d.e.f.badPort, "https://example.test:bad/x?code=REDACTED");
  assert.match(evalMsg.content, /\[truncated\]/);

  const batchMsg = requests[2].find((m) => m.role === "tool" && m.tool_call_id === "d9_2_0");
  const batchParsed = JSON.parse(batchMsg.content);
  assert.equal(typeof batchParsed.results[0].value, "string");
  assert.match(batchParsed.results[0].value, /\[url_truncated\]/);

  const overUtf8Msg = requests[3].find((m) => m.role === "tool" && m.tool_call_id === "d9_3_0");
  assert.ok(overUtf8Msg);
  assert.match(overUtf8Msg.content, /\\"u\\": \\"https:\/\/utf8\.test\/\?code=REDACTED\\", \\"pad\\":/);
  assert.doesNotMatch(overUtf8Msg.content, /PRIVATE_UTF8C/);

  const overUtf8M1Msg = requests[4].find((m) => m.role === "tool" && m.tool_call_id === "d9_4_0");
  assert.ok(overUtf8M1Msg);
  assert.match(overUtf8M1Msg.content, /\\"u\\": \\"https:\/\/m1\.test\/\?code=REDACTED\\", \\"pad\\":/);
  assert.doesNotMatch(overUtf8M1Msg.content, /PRIVATE_M1C/);

  const overUtf8M2Msg = requests[5].find((m) => m.role === "tool" && m.tool_call_id === "d9_5_0");
  assert.ok(overUtf8M2Msg);
  assert.match(overUtf8M2Msg.content, /\\"u\\": \\"https:\/\/m2\.test\/\?code=REDACTED\\", \\"pad\\":/);
  assert.doesNotMatch(overUtf8M2Msg.content, /PRIVATE_M2C/);

  const overUtf8M3Msg = requests[6].find((m) => m.role === "tool" && m.tool_call_id === "d9_6_0");
  assert.ok(overUtf8M3Msg);
  assert.match(overUtf8M3Msg.content, /\\"u\\": \\"https:\/\/m3\.test\/\?code=REDACTED\\", \\"pad\\":/);
  assert.doesNotMatch(overUtf8M3Msg.content, /PRIVATE_M3C/);

  const overNodesMsg = requests[7].find((m) => m.role === "tool" && m.tool_call_id === "d9_7_0");
  assert.ok(overNodesMsg);
  assert.match(overNodesMsg.content, /\[\\"https:\/\/nodes\.test\/\?code=REDACTED\\", 0, 0,/);
  assert.doesNotMatch(overNodesMsg.content, /PRIVATE_NODESC/);

  const allJson = JSON.stringify([requests, agent.getPublicHistory(), events]);
  assert.doesNotMatch(
    allJson,
    /u:p|u%3Ap%40|o'neil|sk-demo|CEAPRIVCHAT|CEAHREFCHAT|CEAMATCHCHAT|QUOTCHAT|WRAPPEDCHAT|ADJPRIVCHAT|files\.test\/PRIVATE|PRIVATE_Q|PRIVATE_H|PRIVATE_QO|PRIVATE_PAREN|PRIVATE_DQUOTE|PRIVATE_ESCJSONC|PRIVATE_SLASHC|PRIVATE_TPREFC|PRIVATE_UNCLSC|PRIVATE_INFC|PRIVATE_PQHC|PRIVATE_KSC|PRIVATE_KSEC|PRIVATE_U20C|PRIVATE_UTF8C|PRIVATE_M1C|PRIVATE_M2C|PRIVATE_M3C|PRIVATE_NODESC|PRIVATE_TRUNCC|SECRET_JSONCHAT|PRIVATE_NEXT|PRIVATE_MIX|PRIVATE_MDQCHAT|PRIVATE_MD2520C|PRIVATE_PCT2520|PRIVATE_PATH2520|PRIVATE_SPACECHAT|PRIVATE_DBLCHAT|PRIVATE_TRPCHAT|PRIVATE_PATH|LEAF4CHAT|LEAF5CHAT|DEEP7CHAT|BADPORTCHAT|OVERDEEP35PRIV|AlphaValue42|BATCHVALCHAT/,
  );
});

test("modal pointer_intercepted_modal: immediate recovery hint, fast stop on repeated batch/click wall-bang, Escape escalation, fill/type tracking, and system prompt verification rule", async () => {
  // 0. System prompt includes universal search/list verification rule
  const sysPrompt = buildChatSystemPrompt({ width: 1280, height: 800 });
  assert.match(sysPrompt, /搜索结果.*列表页.*标题.*作者\/来源.*可用状态/);
  assert.match(sysPrompt, /control\(action='user'\)/);

  // 1. Batch hitting auth modal -> 1st hit immediately injects actionable control(action='user') loopWarning;
  //    stubborn 2nd identical batch HARD-STOPS immediately (never wastes a 3rd retry!).
  {
    const requests = [];
    const events = [];
    let execCount = 0;
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "hy4-flash", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (_name, args, { onBatchStepDecision } = {}) => {
        execCount += 1;
        const stepResult = {
          step: 1,
          action: "click",
          ok: false,
          ms: 400,
          errorCategory: "pointer_intercepted_modal",
          modalKind: "auth",
          modalCloseable: true,
          pageKey: "pk_modal_batch_1",
          error: "Blocked by auth/login modal <div role=\"dialog\">.",
        };
        const dec = onBatchStepDecision
          ? await onBatchStepDecision({ stepIndex: 1, totalSteps: 2, stepArgs: args.steps[0], stepResult })
          : null;
        return {
          exitCode: 1,
          result: {
            ok: false,
            action: "batch",
            failedStep: 1,
            errorCategory: "pointer_intercepted_modal",
            modalKind: "auth",
            modalCloseable: true,
            pageKey: "pk_modal_batch_1",
            ...(dec?.stop ? { stoppedByGuard: { step: 1, reason: dec.reason } } : {}),
            error: stepResult.error,
            results: [stepResult],
          },
        };
      },
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body).messages);
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: `mb_${requests.length}`,
                type: "function",
                function: {
                  name: "browser",
                  arguments: JSON.stringify({
                    action: "batch",
                    steps: [{ action: "click", ref: 12 }, { action: "wait", seconds: 1 }],
                  }),
                },
              }],
            },
          }],
        });
      },
    });
    await agent.sendMessage({ message: "播放搜索结果", emit: (e, d) => events.push({ e, d }) });
    assert.equal(execCount, 2, "Repeated modal batch wall-bang must hard-stop on 2nd attempt (never 3rd)");
    assert.equal(events.at(-1).d.reason, "repeated_failure");
    const firstReceipt = JSON.parse(requests[1].at(-1).content);
    assert.equal(firstReceipt.errorCategory, "pointer_intercepted_modal");
    assert.equal(firstReceipt.modalKind, "auth");
    assert.match(firstReceipt.loopWarning, /禁止原样重试.*control\(action='user'\)/);
    assert.match(agent.getPublicHistory().at(-1).content, /2 次被弹窗\/遮罩拦截/);
  }

  // 2. continue_on_error batch with 4 modal-blocked steps (click + fill + type) stops at step 2!
  {
    const executed = [];
    const events = [];
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "hy4-flash", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (_name, args, { onBatchStepDecision } = {}) => {
        const results = [];
        let stoppedByGuard = null;
        for (let i = 0; i < args.steps.length; i += 1) {
          const st = args.steps[i];
          executed.push(`${st.action}:${st.ref}`);
          const stepResult = {
            step: i + 1,
            action: st.action,
            ok: false,
            ms: 20,
            errorCategory: "pointer_intercepted_modal",
            modalKind: "payment",
            pageKey: "pk_modal_coe_1",
            error: "Blocked by VIP/paywall modal <div role=\"dialog\">.",
          };
          results.push(stepResult);
          const dec = await onBatchStepDecision({ stepIndex: i + 1, totalSteps: args.steps.length, stepArgs: st, stepResult });
          if (dec?.stop) {
            stoppedByGuard = { step: i + 1, reason: dec.reason };
            break;
          }
        }
        return {
          exitCode: 1,
          result: {
            ok: false,
            action: "batch",
            ...(stoppedByGuard ? { stoppedByGuard, failedStep: stoppedByGuard.step } : {}),
            errorCategory: "pointer_intercepted_modal",
            modalKind: "payment",
            pageKey: "pk_modal_coe_1",
            error: "Blocked by VIP/paywall modal <div role=\"dialog\">.",
            results,
          },
        };
      },
      fetchImpl: async () => Response.json({
        choices: [{
          message: {
            tool_calls: [{
              id: "mcoe_1",
              type: "function",
              function: {
                name: "browser",
                arguments: JSON.stringify({
                  action: "batch",
                  continue_on_error: true,
                  steps: [
                    { action: "type", ref: 1, value: "abc" },
                    { action: "fill", ref: 2, value: "def" },
                    { action: "click", ref: 3 },
                    { action: "click", ref: 4 },
                  ],
                }),
              },
            }],
          },
        }],
      }),
    });
    await agent.sendMessage({ message: "批量尝试", emit: (e, d) => events.push({ e, d }) });
    assert.deepEqual(executed, ["type:1", "fill:2"], "Modal continue_on_error batch must halt at step 2");
    assert.equal(events.at(-1).d.reason, "repeated_failure");
  }

  // 3. Trying press(Escape) between modal hit 1 and hit 2 allows hit 2 with escalated warning, then stops on hit 3
  {
    const requests = [];
    const events = [];
    const plan = [
      { action: "click", ref: 1 },
      { action: "press", key: "Escape" },
      { action: "click", ref: 2 },
      { action: "click", ref: 3 },
    ];
    let step = 0;
    const executed = [];
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
      executeTool: async (_name, args) => {
        executed.push(args.action === "press" ? `press:${args.key}` : `click:${args.ref}`);
        if (args.action === "press") {
          return { exitCode: 0, result: { ok: true, action: "press", key: "Escape", pageKey: "pk_modal_esc" } };
        }
        return {
          exitCode: 1,
          result: {
            ok: false,
            action: "click",
            errorCategory: "pointer_intercepted_modal",
            modalKind: "generic",
            pageKey: "pk_modal_esc",
            error: "Blocked by modal/overlay <div role=\"dialog\">.",
          },
        };
      },
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body).messages);
        const entry = plan[step++];
        if (!entry) return Response.json({ choices: [{ message: { content: "done" } }] });
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{ id: `esc_${step}`, type: "function", function: { name: "browser", arguments: JSON.stringify(entry) } }],
            },
          }],
        });
      },
    });
    await agent.sendMessage({ message: "尝试关闭弹窗", emit: (e, d) => events.push({ e, d }) });
    assert.deepEqual(executed, ["click:1", "press:Escape", "click:2", "click:3"]);
    assert.equal(events.at(-1).d.reason, "repeated_failure");
    const rec2 = JSON.parse(requests[3].at(-1).content);
    assert.match(rec2.loopWarning, /尝试关闭后仍被弹窗/);
    assert.match(agent.getPublicHistory().at(-1).content, /3 次被弹窗\/遮罩拦截/);
  }

  // 4. Sensitive modal error suppresses modalKind, modalCloseable, timeoutMs, and errorSensitive in model receipt
  for (const [errText, expectMasked] of [
    ["Blocked near SecretModalToken99", false],
    ["Blocked near password=SecretModalToken99", true],
  ]) {
    const requests = [];
    let turn = 0;
    const agent = createChatAgent({
      chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => ["SecretModalToken99"] },
      executeTool: async () => ({
        exitCode: 1,
        result: {
          ok: false,
          action: "fill",
          errorCategory: "pointer_intercepted_modal",
          modalKind: "auth",
          modalCloseable: true,
          timeoutMs: 4000,
          errorSensitive: true,
          pageKey: "pk_modal_sens",
          error: errText,
        },
      }),
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body).messages);
        turn += 1;
        if (turn === 1) {
          return Response.json({
            choices: [{
              message: {
                tool_calls: [{ id: "ms_1", type: "function", function: { name: "browser", arguments: JSON.stringify({ action: "fill", ref: 7, value: "abc" }) } }],
              },
            }],
          });
        }
        return Response.json({ choices: [{ message: { content: "handing off" } }] });
      },
    });
    await agent.sendMessage({ message: "填表", emit: () => {} });
    const toolRec = JSON.parse(requests[1].at(-1).content);
    assert.equal(toolRec.timeoutMs, undefined);
    assert.equal(toolRec.modalKind, undefined);
    assert.equal(toolRec.modalCloseable, undefined);
    assert.equal(toolRec.errorSensitive, undefined);
    if (expectMasked) assert.equal(toolRec.error, "[已隐藏]");
    assert.ok(toolRec.loopWarning, "Safe generic modal warning still guides model without leaking secret");
    assert.doesNotMatch(JSON.stringify(requests), /SecretModalToken99/);
  }
});

test("clickStrategy 'hover_reveal' passes through chat-agent tool receipts and batch step results without filtering", async () => {
  const requests = [];
  const emittedSteps = [];
  let turn = 0;
  const agent = createChatAgent({
    chatSecrets: { getResolvedConfig: () => ({ configured: true, model: "qwen-max", baseUrl: "https://example.test" }), getSecretValues: () => [] },
    executeTool: async (_name, args) => {
      if (args.action === "click") {
        return {
          exitCode: 0,
          result: {
            ok: true,
            action: "click",
            target: "ref:12",
            clickStrategy: "hover_reveal",
            url: "https://app.example.test/list",
          },
        };
      }
      return {
        exitCode: 0,
        result: {
          ok: true,
          action: "batch",
          completedSteps: 1,
          totalSteps: 1,
          succeededSteps: 1,
          failedSteps: 0,
          results: [{ step: 1, action: "click", ok: true, ms: 120, target: "ref:12", clickStrategy: "hover_reveal" }],
        },
      };
    },
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body).messages);
      turn += 1;
      if (turn === 1) {
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: "hr_click_1",
                type: "function",
                function: { name: "browser", arguments: JSON.stringify({ action: "click", ref: 12 }) },
              }],
            },
          }],
        });
      }
      if (turn === 2) {
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: "hr_batch_1",
                type: "function",
                function: { name: "browser", arguments: JSON.stringify({ action: "batch", steps: [{ action: "click", ref: 12 }] }) },
              }],
            },
          }],
        });
      }
      return Response.json({ choices: [{ message: { content: "done" } }] });
    },
  });

  await agent.sendMessage({
    message: "点击行内按钮",
    emit: (ev, data) => {
      if (ev === "tool_result") emittedSteps.push(data);
    },
  });

  assert.equal(emittedSteps.length, 2);
  assert.equal(emittedSteps[0].clickStrategy, "hover_reveal");
  const singleModelReceipt = JSON.parse(requests[1].at(-1).content);
  assert.equal(singleModelReceipt.clickStrategy, "hover_reveal");
  const batchModelReceipt = JSON.parse(requests[2].at(-1).content);
  assert.equal(batchModelReceipt.results[0].clickStrategy, "hover_reveal");
});
