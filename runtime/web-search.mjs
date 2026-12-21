// Zero-dependency server-side web search for CloudDive realtime voice copilot & Bearer gateway.
// Never exposed under CLIENT_VIEWER_MODULES. Uses native Node 22 fetch with strict timeouts,
// multi-source priority (SEARXNG_URL -> TAVILY_API_KEY -> zero-config China-direct Bing CN -> Bing Global),
// Bing ck/a base64url target URL unwrapping, and ad/noise filtering.

const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 10;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_QUERY_CHARS = 300;
const MAX_TITLE_CHARS = 180;
const MAX_SNIPPET_CHARS = 360;
const MAX_URL_CHARS = 500;

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  middot: "·",
};

export function decodeHtmlEntities(input) {
  return String(input || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    const low = code.toLowerCase();
    if (low in NAMED_ENTITIES) return NAMED_ENTITIES[low];
    if (low.startsWith("#x")) {
      const cp = Number.parseInt(low.slice(2), 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return match; }
      }
      return match;
    }
    if (low.startsWith("#")) {
      const cp = Number.parseInt(low.slice(1), 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return match; }
      }
      return match;
    }
    return match;
  });
}

export function stripHtml(input) {
  const withoutBlocks = String(input || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withoutBlocks).replace(/\s+/g, " ").trim();
}

export function validateHttpUrl(raw) {
  const str = String(raw || "").trim();
  if (!str || /[\x00-\x1f\x7f\s]/.test(str)) return "";
  try {
    const u = new URL(str);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.toString();
  } catch {
    return "";
  }
}

export function unwrapBingUrl(rawUrl) {
  const decodedHref = decodeHtmlEntities(String(rawUrl || "").trim());
  if (!decodedHref) return "";
  let parsed;
  try {
    parsed = decodedHref.startsWith("/")
      ? new URL(decodedHref, "https://cn.bing.com")
      : new URL(decodedHref);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if ((host === "bing.com" || host.endsWith(".bing.com")) && path.startsWith("/ck/a")) {
    const uParam = parsed.searchParams.get("u") || "";
    if (uParam.startsWith("a1") && uParam.length > 2) {
      const b64url = uParam.slice(2);
      const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
      try {
        const target = Buffer.from(b64 + pad, "base64").toString("utf8").trim();
        const valid = validateHttpUrl(target);
        if (valid) return valid;
      } catch {}
    }
    return "";
  }
  return parsed.toString();
}

function isAdOrNoiseUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (host === "bing.com" || host.endsWith(".bing.com")) {
    if (
      path.startsWith("/aclick") ||
      path.startsWith("/aclk") ||
      path.startsWith("/ck/a") ||
      path.startsWith("/search") ||
      path.startsWith("/images") ||
      path.startsWith("/videos") ||
      path.startsWith("/shop") ||
      path.startsWith("/th") ||
      host === "r.bing.com"
    ) {
      return true;
    }
  }
  if (host === "go.microsoft.com" && path.startsWith("/fwlink")) return true;
  return false;
}

function normalizeResultItem(title, url, snippet) {
  const cleanUrl = validateHttpUrl(url);
  if (!cleanUrl || isAdOrNoiseUrl(cleanUrl)) return null;
  const cleanTitle = stripHtml(title).slice(0, MAX_TITLE_CHARS);
  if (!cleanTitle) return null;
  const cleanSnippet = stripHtml(snippet).slice(0, MAX_SNIPPET_CHARS);
  return {
    title: cleanTitle,
    url: cleanUrl.slice(0, MAX_URL_CHARS),
    snippet: cleanSnippet,
  };
}

export function parseBingHtml(html, limit = DEFAULT_LIMIT) {
  const cap = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || DEFAULT_LIMIT));
  const rawHtml = String(html || "");
  if (!rawHtml) return [];

  // Scope to #b_results if present so header/footer links are ignored.
  const resultsStart = rawHtml.search(/<ol\b[^>]*id=["']b_results["'][^>]*>/i);
  const body = resultsStart >= 0 ? rawHtml.slice(resultsStart) : rawHtml;

  // Split at top-level Bing result list items to avoid nested <li> truncation inside sitelinks.
  const chunks = body.split(/(?=<li\b[^>]*class=["'][^"']*\b(?:b_algo|b_ad|b_ans|b_pag)\b)/i);
  const results = [];
  const seenUrls = new Set();

  for (const chunk of chunks) {
    if (results.length >= cap) break;
    const openMatch = /^<li\b[^>]*class=["']([^"']*)["'][^>]*>/i.exec(chunk);
    if (!openMatch) continue;
    const cls = openMatch[1];
    if (!/\bb_algo\b/i.test(cls)) continue;
    if (/\bb_ad\b|\bb_adTop\b|\bb_adBottom\b|\bsb_add\b/i.test(cls)) continue;
    if (/\bb_adSlug\b|\bb_adlabel\b/i.test(chunk)) continue;

    // Extract title & link inside <h2>...<a ...>...</a>...</h2>
    const h2Match = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(chunk);
    if (!h2Match) continue;
    const aMatch = /<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(h2Match[1]);
    if (!aMatch) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(aMatch[1]);
    const rawHref = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? "") : "";
    const resolvedUrl = unwrapBingUrl(rawHref);
    if (!resolvedUrl || seenUrls.has(resolvedUrl)) continue;

    // Extract snippet from caption or paragraph
    let rawSnippet = "";
    const captionP = /<div\b[^>]*class=["'][^"']*\bb_caption\b[^"']*["'][^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(chunk);
    if (captionP) {
      rawSnippet = captionP[1];
    } else {
      const clampP = /<p\b[^>]*class=["'][^"']*\bb_lineclamp\d*\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(chunk);
      if (clampP) {
        rawSnippet = clampP[1];
      } else {
        const captionDiv = /<div\b[^>]*class=["'][^"']*\bb_caption\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(chunk);
        if (captionDiv) {
          rawSnippet = captionDiv[1];
        } else {
          const anyP = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(chunk);
          if (anyP) rawSnippet = anyP[1];
        }
      }
    }

    const item = normalizeResultItem(aMatch[2], resolvedUrl, rawSnippet);
    if (!item) continue;
    seenUrls.add(item.url);
    results.push(item);
  }
  return results;
}

function sanitizeSearchError(err, secrets = []) {
  let msg = err instanceof Error ? err.message : String(err || "Search request failed");
  for (const s of secrets) {
    if (s) msg = msg.replaceAll(s, "[REDACTED]");
  }
  return msg
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\b(?:Bearer\s+\S+|tvly-[\w-]+|sk-[\w-]+)/gi, "[REDACTED]")
    .trim()
    .slice(0, 240);
}

async function searchSearxng({ baseUrl, query, limit, timeoutMs, fetchImpl }) {
  const endpoint = new URL("/search", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("format", "json");
  endpoint.searchParams.set("language", "zh-CN");
  const resp = await fetchImpl(endpoint.toString(), {
    method: "GET",
    headers: { accept: "application/json", "user-agent": BROWSER_UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`SearXNG HTTP ${resp.status}`);
  const data = await resp.json();
  const rawList = Array.isArray(data?.results) ? data.results : [];
  const results = [];
  const seen = new Set();
  for (const r of rawList) {
    if (results.length >= limit) break;
    const item = normalizeResultItem(r?.title || "", r?.url || "", r?.content || r?.snippet || "");
    if (!item || seen.has(item.url)) continue;
    seen.add(item.url);
    results.push(item);
  }
  return results;
}

async function searchTavily({ apiKey, query, limit, timeoutMs, fetchImpl }) {
  const resp = await fetchImpl("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": BROWSER_UA,
    },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: limit,
      search_depth: "basic",
      include_answer: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`Tavily HTTP ${resp.status}`);
  const data = await resp.json();
  const rawList = Array.isArray(data?.results) ? data.results : [];
  const results = [];
  const seen = new Set();
  for (const r of rawList) {
    if (results.length >= limit) break;
    const item = normalizeResultItem(r?.title || "", r?.url || "", r?.content || r?.snippet || "");
    if (!item || seen.has(item.url)) continue;
    seen.add(item.url);
    results.push(item);
  }
  return results;
}

async function searchBing({ host, query, limit, timeoutMs, fetchImpl }) {
  const u = new URL(`https://${host}/search`);
  u.searchParams.set("q", query);
  u.searchParams.set("count", String(Math.min(20, limit + 4)));
  if (host === "cn.bing.com") {
    u.searchParams.set("setlang", "zh-CN");
    u.searchParams.set("ensearch", "0");
  }
  const resp = await fetchImpl(u.toString(), {
    method: "GET",
    headers: {
      "user-agent": BROWSER_UA,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`Bing (${host}) HTTP ${resp.status}`);
  const html = await resp.text();
  return parseBingHtml(html, limit);
}

export async function webSearch({
  query,
  limit = DEFAULT_LIMIT,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanQuery = String(query ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_QUERY_CHARS);
  if (!cleanQuery) {
    return {
      ok: false,
      provider: "none",
      query: "",
      error: "Missing required 'query' for web_search.",
    };
  }
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      provider: "none",
      query: cleanQuery,
      error: "Fetch API unavailable in this runtime.",
    };
  }

  const lim = Math.max(1, Math.min(MAX_LIMIT, Number.isFinite(Number(limit)) ? Math.round(Number(limit)) : DEFAULT_LIMIT));
  const tMs = Math.max(200, Math.min(20_000, Number.isFinite(Number(timeoutMs)) ? Math.round(Number(timeoutMs)) : DEFAULT_TIMEOUT_MS));

  const searxngUrl = validateHttpUrl(env?.SEARXNG_URL);
  const tavilyKey = String(env?.TAVILY_API_KEY || "").trim();
  const secrets = [tavilyKey].filter(Boolean);
  if (searxngUrl) {
    try {
      const parsed = new URL(searxngUrl);
      if (parsed.password) secrets.push(parsed.password);
    } catch {}
  }

  const attempts = [];
  if (searxngUrl) {
    attempts.push({
      name: "searxng",
      run: () => searchSearxng({ baseUrl: searxngUrl, query: cleanQuery, limit: lim, timeoutMs: tMs, fetchImpl }),
    });
  }
  if (tavilyKey) {
    attempts.push({
      name: "tavily",
      run: () => searchTavily({ apiKey: tavilyKey, query: cleanQuery, limit: lim, timeoutMs: tMs, fetchImpl }),
    });
  }
  attempts.push(
    {
      name: "bing-cn",
      run: () => searchBing({ host: "cn.bing.com", query: cleanQuery, limit: lim, timeoutMs: tMs, fetchImpl }),
    },
    {
      name: "bing",
      run: () => searchBing({ host: "www.bing.com", query: cleanQuery, limit: lim, timeoutMs: tMs, fetchImpl }),
    },
  );

  let lastProvider = attempts[0].name;
  let lastError = "";
  for (const attempt of attempts) {
    lastProvider = attempt.name;
    try {
      const results = await attempt.run();
      if (Array.isArray(results) && results.length > 0) {
        return {
          ok: true,
          provider: attempt.name,
          query: cleanQuery,
          count: results.length,
          results,
        };
      }
      lastError = `No results returned from ${attempt.name}.`;
    } catch (err) {
      lastError = sanitizeSearchError(err, secrets);
    }
  }

  return {
    ok: false,
    provider: lastProvider,
    query: cleanQuery,
    error: lastError || "Web search returned no results.",
  };
}
