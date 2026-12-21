#!/usr/bin/env node
// Unit tests for runtime/web-search.mjs + security & CI packaging audit.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSanitizedEnv, isSensitiveEnvKey } from "../runtime/env-policy.mjs";
import {
  decodeHtmlEntities,
  parseBingHtml,
  stripHtml,
  unwrapBingUrl,
  validateHttpUrl,
  webSearch,
} from "../runtime/web-search.mjs";

// 1. HTML entity decoding, stripping & HTTP URL validation
assert.equal(decodeHtmlEntities("A &amp; B &lt;tag&gt; &#39;ok&#39; &#x2014;"), "A & B <tag> 'ok' —");
assert.equal(stripHtml("<p>Hello <b>world</b><script>alert(1)</script></p>"), "Hello world");
assert.equal(validateHttpUrl("https://example.org/docs?a=1"), "https://example.org/docs?a=1");
assert.equal(validateHttpUrl("javascript:alert(1)"), "");
assert.equal(validateHttpUrl("http://bad host/x"), "");

// 2. Bing ck/a base64url target URL unwrapping
const realTarget = "https://github.com/larksuite/lark-cli?tab=readme-ov-file#install";
const b64url = Buffer.from(realTarget, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bingCkUrl = `https://cn.bing.com/ck/a?!&&p=123&u=a1${b64url}&ntb=1`;
assert.equal(unwrapBingUrl(bingCkUrl), realTarget);
assert.equal(unwrapBingUrl("https://www.bing.com/ck/a?u=a1not_a_url"), "");
assert.equal(unwrapBingUrl("https://docs.example.com/cli"), "https://docs.example.com/cli");

// 3. Bing HTML parsing: unwraps ck/a, handles nested sitelink <li>, filters ads & deduplicates
const secondTarget = "https://www.npmjs.com/package/@larksuite/cli";
const b64url2 = Buffer.from(secondTarget, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sampleBingHtml = `
<html><body><ol id="b_results">
  <li class="b_ad b_adTop">
    <h2><a href="https://cn.bing.com/aclick?ld=ad123">Sponsored Ad Result</a></h2>
    <div class="b_caption"><p>Buy now</p></div>
  </li>
  <li class="b_algo">
    <h2><a href="${bingCkUrl.replaceAll("&", "&amp;")}">lark-cli &amp; Official GitHub Repo</a></h2>
    <div class="b_caption"><p>Install via <strong>npm</strong> or brew in seconds.</p></div>
    <ul class="b_vlist2col"><li><a href="https://github.com/larksuite/lark-cli/releases">Releases</a></li></ul>
  </li>
  <li class="b_algo">
    <span class="b_adSlug">Ad</span>
    <h2><a href="https://ads.example.com/promo">Hidden Ad Inside b_algo</a></h2>
    <div class="b_caption"><p>Promo</p></div>
  </li>
  <li class="b_algo">
    <h2><a href="https://www.bing.com/ck/a?u=a1${b64url2}">@larksuite/cli - npm</a></h2>
    <p class="b_lineclamp2">Command-line interface for Lark Open Platform.</p>
  </li>
  <li class="b_algo">
    <h2><a href="${realTarget}">Duplicate URL Entry</a></h2>
    <div class="b_caption"><p>Should be deduplicated.</p></div>
  </li>
  <li class="b_algo">
    <h2><a href="https://cn.bing.com/search?q=noise">Internal Bing Search Link</a></h2>
    <div class="b_caption"><p>Noise</p></div>
  </li>
</ol></body></html>
`;

const parsed = parseBingHtml(sampleBingHtml, 6);
assert.equal(parsed.length, 2);
assert.deepEqual(parsed[0], {
  title: "lark-cli & Official GitHub Repo",
  url: realTarget,
  snippet: "Install via npm or brew in seconds.",
});
assert.deepEqual(parsed[1], {
  title: "@larksuite/cli - npm",
  url: secondTarget,
  snippet: "Command-line interface for Lark Open Platform.",
});
assert.equal(parseBingHtml(sampleBingHtml, 1).length, 1);

// 4. Empty query returns structured error without calling fetch
{
  let called = false;
  const res = await webSearch({ query: "   ", fetchImpl: async () => { called = true; } });
  assert.equal(res.ok, false);
  assert.equal(res.provider, "none");
  assert.equal(called, false);
}

// 5. SearXNG priority -> fallback to Tavily -> fallback to Bing CN -> fallback to Bing Global
{
  const seenUrls = [];
  const searxOk = await webSearch({
    query: "lark-cli install",
    limit: 3,
    env: { SEARXNG_URL: "https://searx.internal.test" },
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { title: "SearX Result 1", url: "https://docs.example.com/install", content: "Run npm i -g @larksuite/cli" },
            { title: "Bad Scheme", url: "javascript:void(0)", content: "skip" },
          ],
        }),
      };
    },
  });
  assert.equal(searxOk.ok, true);
  assert.equal(searxOk.provider, "searxng");
  assert.equal(searxOk.count, 1);
  assert.equal(searxOk.results[0].url, "https://docs.example.com/install");
  assert.ok(seenUrls[0].startsWith("https://searx.internal.test/search?"));
}

{
  // SearXNG fails -> Tavily fails (with secret in error, scrubbed!) -> Bing CN empty -> Bing Global succeeds
  const calls = [];
  const secretKey = "tvly-super-secret-value-99999";
  const res = await webSearch({
    query: "lark-cli",
    limit: 4,
    env: { SEARXNG_URL: "https://searx.down.test", TAVILY_API_KEY: secretKey },
    fetchImpl: async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith("https://searx.down.test")) return { ok: false, status: 503 };
      if (u === "https://api.tavily.com/search") throw new Error(`Tavily rejected ${secretKey}`);
      if (u.startsWith("https://cn.bing.com/search")) return { ok: true, status: 200, text: async () => "<html></html>" };
      if (u.startsWith("https://www.bing.com/search")) return { ok: true, status: 200, text: async () => sampleBingHtml };
      throw new Error("unexpected url " + u);
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.provider, "bing");
  assert.equal(res.count, 2);
  assert.equal(calls.length, 4);
}

// 6. Timeout / all providers fail -> structured error with secrets scrubbed
{
  const secretKey = "tvly-secret-never-leak-12345";
  const res = await webSearch({
    query: "timeout test",
    timeoutMs: 250,
    env: { TAVILY_API_KEY: secretKey },
    fetchImpl: async (url) => {
      if (String(url).includes("tavily")) throw new Error(`auth error for ${secretKey}`);
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.provider, "bing");
  assert.match(res.error, /timeout/i);
  assert.ok(!res.error.includes(secretKey));
}

// 7. Security & packaging invariants:
//    - TAVILY_API_KEY stripped by env-policy.mjs
//    - web-search.mjs NEVER in CLIENT_VIEWER_MODULES
//    - Dockerfile, .cnb.yml, and build-image.yml check web-search.mjs
assert.equal(isSensitiveEnvKey("TAVILY_API_KEY"), true);
const scrubbed = buildSanitizedEnv({ PATH: "/usr/bin", TAVILY_API_KEY: "tvly-leak", KEEP: "ok" });
assert.equal("TAVILY_API_KEY" in scrubbed, false);
assert.equal(scrubbed.KEEP, "ok");

const serverSrc = readFileSync(new URL("../runtime/server.mjs", import.meta.url), "utf8");
const clientModsBlock = serverSrc.match(/const CLIENT_VIEWER_MODULES = new Set\(\[[\s\S]*?\]\);/);
assert.ok(clientModsBlock, "CLIENT_VIEWER_MODULES not found in server.mjs");
assert.doesNotMatch(clientModsBlock[0], /web-search\.mjs/);

for (const rel of ["../docker/Dockerfile", "../.cnb.yml", "../.github/workflows/build-image.yml"]) {
  const txt = readFileSync(new URL(rel, import.meta.url), "utf8");
  assert.match(txt, /web-search\.mjs/, `${rel} must verify web-search.mjs`);
}

console.log("PASS test_web_search.mjs");
