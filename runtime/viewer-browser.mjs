// Lightweight remote browser helpers for CloudDive Viewer's built-in browser chrome bar.
// Zero external dependencies; reads Chrome CDP /json/list over loopback without attaching Playwright.

const CDP_TARGET_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

export const VIEWER_BROWSER_NAV_ACTIONS = Object.freeze([
  "goto",
  "open",
  "new_tab",
  "back",
  "forward",
  "reload",
  "switch_tab",
  "close_tab",
]);

/**
 * Normalize user-entered address-bar input into a safe http:// or https:// URL.
 * Bare hostnames (e.g. "github.com/org") automatically receive "https://".
 * Unsafe schemes (javascript:, file:, data:, chrome:, etc.) are rejected.
 */
export function normalizeAddressBarUrl(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return { ok: false, error: "Missing URL." };
  if (trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "Invalid URL." };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: "URL cannot contain whitespace." };
  }

  let candidate = trimmed;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) {
    // Allow bare domains and host:port (example.com, localhost:3000/app, 127.0.0.1:8080)
    if (
      /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?::\d{1,5})?(?:[/?#].*)?$/i.test(
        candidate,
      )
    ) {
      const isLoopback = /^(?:localhost|127(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?#]|$)/i.test(candidate);
      candidate = `${isLoopback ? "http" : "https"}://${candidate}`;
    } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)) {
      return { ok: false, error: "Please enter a valid http(s) URL or domain name." };
    }
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: "Invalid URL." };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return { ok: false, error: "Only http:// and https:// URLs are allowed." };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Filter Chrome CDP /json/list entries into clean user-facing browser tabs.
 * Chrome returns page targets in most-recently-used order, so index 0 is the active tab.
 */
export function parseCdpTabs(rawTargets) {
  if (!Array.isArray(rawTargets)) {
    return { activeIndex: -1, activeId: "", url: "", title: "", tabs: [] };
  }
  const tabs = [];
  for (const item of rawTargets) {
    if (!item || typeof item !== "object") continue;
    if (String(item.type || "").toLowerCase() !== "page") continue;
    const url = String(item.url || "").trim();
    const id = String(item.id || "").trim();
    if (!id || !CDP_TARGET_ID_RE.test(id)) continue;
    // Skip Chrome DevTools / extension internals so tab bar shows only real browsing tabs
    if (
      url.startsWith("devtools://") ||
      url.startsWith("chrome-extension://") ||
      url.startsWith("chrome-untrusted://")
    ) {
      continue;
    }
    const title = String(item.title || "").trim() || url || "New Tab";
    tabs.push({
      index: tabs.length,
      id,
      url,
      title: title.slice(0, 200),
      active: tabs.length === 0,
    });
    if (tabs.length >= 40) break;
  }
  const active = tabs[0] || null;
  return {
    activeIndex: active ? 0 : -1,
    activeId: active ? active.id : "",
    url: active ? active.url : "",
    title: active ? active.title : "",
    tabs,
  };
}

/**
 * Query Chrome's local CDP /json/list endpoint with a short bounded timeout.
 */
export async function fetchCdpBrowserState({
  cdpPort = 9222,
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(250, Math.min(5000, Number(timeoutMs) || 1500)));
  timer.unref?.();
  try {
    const resp = await fetchImpl(`http://127.0.0.1:${cdpPort}/json/list`, {
      method: "GET",
      signal: ac.signal,
    });
    if (!resp || !resp.ok) {
      return { ok: true, available: false, activeIndex: -1, activeId: "", url: "", title: "", tabs: [] };
    }
    const data = await resp.json();
    return {
      ok: true,
      available: true,
      ...parseCdpTabs(data),
    };
  } catch {
    return { ok: true, available: false, activeIndex: -1, activeId: "", url: "", title: "", tabs: [] };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bring a Chrome tab to the foreground via Chrome CDP HTTP /json/activate/<id>.
 */
export async function activateCdpTab({
  cdpPort = 9222,
  targetId,
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  const id = String(targetId || "").trim();
  if (!CDP_TARGET_ID_RE.test(id)) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(250, Math.min(5000, Number(timeoutMs) || 1500)));
  timer.unref?.();
  try {
    const resp = await fetchImpl(`http://127.0.0.1:${cdpPort}/json/activate/${encodeURIComponent(id)}`, {
      method: "GET",
      signal: ac.signal,
    });
    return Boolean(resp && resp.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Close a Chrome tab via Chrome CDP HTTP /json/close/<id>.
 */
export async function closeCdpTab({
  cdpPort = 9222,
  targetId,
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  const id = String(targetId || "").trim();
  if (!CDP_TARGET_ID_RE.test(id)) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(250, Math.min(5000, Number(timeoutMs) || 1500)));
  timer.unref?.();
  try {
    const resp = await fetchImpl(`http://127.0.0.1:${cdpPort}/json/close/${encodeURIComponent(id)}`, {
      method: "GET",
      signal: ac.signal,
    });
    return Boolean(resp && resp.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validate and normalize a POST /viewer/browser/nav request payload.
 */
export function parseViewerBrowserNavRequest(body) {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "Invalid request body." };
  }
  const rawAction = String(body.action || "").trim().toLowerCase();
  if (!VIEWER_BROWSER_NAV_ACTIONS.includes(rawAction)) {
    return {
      ok: false,
      error: `Unsupported browser navigation action '${rawAction || "(empty)"}'.`,
    };
  }
  if (rawAction === "goto" || rawAction === "open") {
    const checked = normalizeAddressBarUrl(body.url);
    if (!checked.ok) return checked;
    return { ok: true, action: "open", url: checked.url };
  }
  if (rawAction === "new_tab") {
    const rawUrl = String(body.url ?? "").trim();
    if (!rawUrl) return { ok: true, action: "new_tab", url: "" };
    const checked = normalizeAddressBarUrl(rawUrl);
    if (!checked.ok) return checked;
    return { ok: true, action: "new_tab", url: checked.url };
  }
  if (rawAction === "back" || rawAction === "forward" || rawAction === "reload") {
    return { ok: true, action: rawAction };
  }
  if (rawAction === "switch_tab") {
    const targetId = String(body.id || body.targetId || "").trim();
    const hasIndex = body.index !== undefined && body.index !== null && body.index !== "";
    const index = hasIndex ? Number(body.index) : null;
    const url = String(body.url || "").trim();
    if (targetId && !CDP_TARGET_ID_RE.test(targetId)) {
      return { ok: false, error: "Invalid targetId." };
    }
    if (hasIndex && (!Number.isInteger(index) || index < 0 || index > 100)) {
      return { ok: false, error: "Invalid tab index." };
    }
    if (!targetId && !hasIndex && !url) {
      return { ok: false, error: "switch_tab requires id, index, or url." };
    }
    return { ok: true, action: "switch_tab", targetId, index, url };
  }
  if (rawAction === "close_tab") {
    const targetId = String(body.id || body.targetId || "").trim();
    const hasIndex = body.index !== undefined && body.index !== null && body.index !== "";
    const index = hasIndex ? Number(body.index) : null;
    if (targetId && !CDP_TARGET_ID_RE.test(targetId)) {
      return { ok: false, error: "Invalid targetId." };
    }
    if (hasIndex && (!Number.isInteger(index) || index < 0 || index > 100)) {
      return { ok: false, error: "Invalid tab index." };
    }
    return { ok: true, action: "close_tab", targetId, index };
  }
  return { ok: false, error: "Unsupported browser navigation action." };
}
