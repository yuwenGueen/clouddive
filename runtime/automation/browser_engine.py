#!/usr/bin/env python3
"""Clean-room async Playwright/CDP browser automation engine for CloudDive.

Key design choices:
- Zero DOM attribute mutation: element references live purely in a page-scoped
  in-memory Map/WeakMap (`window.__cdRefMap`) preserved across snapshots of the same document.
- Structured dict returns designed for UDS JSON-RPC 2.0 transport (no stdout framing).
- Automatic CDP reconnect, multi-tab management, and human-control preemption checks.
"""

from __future__ import annotations

import asyncio
import base64
from itertools import count
import json
import math
import os
from pathlib import Path
import re
import secrets
import struct
import sys
import time
from typing import Any, Awaitable, Callable
import urllib.error
from urllib.parse import quote, urlparse
import urllib.request

try:
    from . import HandoffInterrupted
except ImportError:  # pragma: no cover
    from automation import HandoffInterrupted  # type: ignore

ControlCheckFn = Callable[[int | None], Awaitable[None]]

ELEMENT_LABEL_JS = r"""
  const trimText = (s, n = 96) => {
    const cleaned = String(s || "").replace(/\s+/g, " ").trim();
    return cleaned.length > n ? cleaned.slice(0, n - 1) + "…" : cleaned;
  };

  const labelFor = (el, includeText = true) => {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return trimText(aria);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || "")
        .filter(Boolean);
      if (parts.length) return trimText(parts.join(" "));
    }
    if (el.id) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && lbl.innerText) return trimText(lbl.innerText);
      } catch {}
    }
    const placeholder = el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return trimText(placeholder);
    const title = el.getAttribute("title");
    if (title && title.trim()) return trimText(title);
    const alt = el.getAttribute("alt");
    if (alt && alt.trim()) return trimText(alt);
    return includeText ? trimText(el.innerText || el.textContent || "") : "";
  };
"""

TARGET_DESCRIPTION_JS = r"""
(el) => {
  if (!el) return "";
""" + ELEMENT_LABEL_JS + r"""
  const name = labelFor(el, !el.isContentEditable && !["BODY", "HTML", "TEXTAREA", "INPUT"].includes(el.tagName));
  return ("<" + el.tagName.toLowerCase() + "> " + trimText(name || el.name || el.id)).trim();
}
"""

# Injected strictly into page memory (never writes data-* attributes onto DOM nodes).
SNAPSHOT_COLLECTOR_JS = r"""
(arg) => {
  const opts = (arg && typeof arg === "object") ? arg : { maxItems: arg };
  const limit = Math.max(10, Math.min(400, Number(opts.maxItems) || 220));
  const viewportOnly = Boolean(opts.viewportOnly);
  let registry = window.__cdRefMap;
  if (!registry?.documentId || registry.document !== document) {
    registry = window.__cdRefMap = {
      document, documentId: crypto.getRandomValues(new Uint32Array(4)).join("-"),
      epoch: 0, nextId: 1, byId: new Map(), byNode: new WeakMap(), visible: new WeakSet(),
    };
  }
  registry.epoch++;
  const removedRefs = [];
  for (const [id, el] of registry.byId) {
    if (!el.isConnected || el.ownerDocument !== document) {
      registry.byId.delete(id);
      removedRefs.push(id);
    }
  }
  const visible = new WeakSet();

  const INTERACTIVE_TAGS = new Set([
    "A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "SUMMARY", "OPTION"
  ]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox",
    "option", "checkbox", "radio", "switch", "tab", "menuitem",
    "menuitemcheckbox", "menuitemradio", "slider"
  ]);

""" + ELEMENT_LABEL_JS + r"""
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 2 && rect.height >= 2;
  };

  const isInteractive = (el) => {
    const tag = el.tagName;
    if (INTERACTIVE_TAGS.has(tag)) {
      if (tag === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "hidden") return false;
      return true;
    }
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    const ti = el.getAttribute("tabindex");
    if (ti !== null && ti !== "" && Number(ti) >= 0) return true;
    if (typeof el.onclick === "function" || el.hasAttribute("onclick")) return true;
    const style = window.getComputedStyle(el);
    if (style && style.cursor === "pointer" && el.childElementCount <= 3) {
      const txt = (el.innerText || "").trim();
      if (txt.length > 0 && txt.length <= 72) return true;
    }
    return false;
  };

  const results = [];
  const viewportText = [];
  const visitRoot = (root, includeRoot = false) => {
    if (!root || results.length >= limit) return;
    const stack = [];
    const children = includeRoot ? [root] : root.children || [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);

    while (stack.length > 0 && results.length < limit) {
      const node = stack.pop();
      if (!node || node.nodeType !== 1) continue;
      const tag = node.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") continue;

      const visibleNode = isVisible(node);
      if (viewportOnly && visibleNode && viewportText.length < 500) {
        const r = node.getBoundingClientRect();
        if (r.bottom >= 0 && r.top <= innerHeight && r.right >= 0 && r.left <= innerWidth) {
          for (const child of node.childNodes) {
            if (child.nodeType === 3 && child.nodeValue.trim()) viewportText.push(child.nodeValue.trim());
          }
        }
      }
      if (visibleNode && isInteractive(node)) {
        const r = node.getBoundingClientRect();
        const inVp = r.bottom >= 0 && r.top <= window.innerHeight && r.right >= 0 && r.left <= window.innerWidth;
        if (!viewportOnly || inVp) {
          let refId = registry.byNode.get(node);
          if (refId === undefined) {
            refId = registry.nextId++;
            registry.byNode.set(node, refId);
          }
          registry.byId.set(refId, node);
          visible.add(node);
          const inputType = tag === "INPUT" ? (node.getAttribute("type") || "text").toLowerCase() : "";
          let value = "";
          if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
            value = inputType === "password"
              ? (node.value ? "••••" : "")
              : trimText(node.value || "", 80);
          }
          results.push({
            ref: refId,
            isNew: (registry.epoch > 1 && !registry.visible.has(node)) || undefined,
            focused: (node === node.getRootNode().activeElement) || undefined,
            tag: tag.toLowerCase(),
            type: inputType || undefined,
            role: (node.getAttribute("role") || "").toLowerCase() || undefined,
            name: labelFor(node),
            value: value || undefined,
            checked: (inputType === "checkbox" || inputType === "radio") ? Boolean(node.checked) : undefined,
            disabled: Boolean(node.disabled || node.getAttribute("aria-disabled") === "true") || undefined,
            href: tag === "A" && node.href ? trimText(node.href, 120) : undefined,
            rect: {
              x: Math.round(r.left),
              y: Math.round(r.top),
              w: Math.round(r.width),
              h: Math.round(r.height),
            },
            inViewport: inVp,
          });
        }
      }

      if (node.shadowRoot) visitRoot(node.shadowRoot);
      const kids = node.children || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  };

  const root = opts.root || document.body || document.documentElement;
  if (!opts.root || isVisible(root)) visitRoot(root, true);
  if (!opts.root) registry.visible = visible;

  const rawBody = viewportOnly ? viewportText.join("\n") : (opts.root && !isVisible(root) ? "" : root?.innerText || "");
  const bodyExcerpt = rawBody.replace(/\n{3,}/g, "\n\n").trim().slice(0, 3000);
  return {
    epoch: registry.epoch,
    documentId: registry.documentId,
    removedRefs,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    elements: results,
    excerpt: bodyExcerpt,
  };
}
"""


DESKTOP_WIDTH = 1920
DESKTOP_HEIGHT = 1080
# Reference baseline for proportional overlay highlight-box thresholds (1000/1280 width, 600/800 height).
_OVERLAY_BOX_REF_WIDTH = 1280
_OVERLAY_BOX_REF_HEIGHT = 800
DEFAULT_CDP_CONNECT_TIMEOUT_MS = 8_000
CDP_TARGET_PROBE_TIMEOUT_S = 1.2
OVERLAY_PROBE_TIMEOUT_S = 0.6
CONTEXT_COLLECT_TIMEOUT_S = 1.5
CONTEXT_MAX_EXCERPT_CHARS = 1200
CONTEXT_MAX_ELEMENTS = 45
MAX_CHILD_FRAMES = 16
CHILD_FRAME_EVAL_TIMEOUT_S = 0.8
CONTEXT_ELIGIBLE_ACTIONS = frozenset({
    "open",
    "new_tab",
    "click",
    "fill",
    "type",
    "press",
    "switch_tab",
    "back",
    "forward",
    "reload",
    "dialog",
})
CONTEXT_EXPLICIT_EXTRA_ACTIONS = frozenset({
    "wait",
    "scroll",
    "hover",
    "select",
    "close_tab",
    "url",
    "title",
})
FETCH_MAX_BODY_CHARS = 24_000
FETCH_ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
WAIT_ALLOWED_STATES = frozenset({"visible", "hidden"})
SNAPSHOT_ALLOWED_SCOPES = frozenset({"full_page", "viewport", "subtree"})

REF_VISIBILITY_CHECK_JS = r"""
([id, documentId]) => {
  const registry = window.__cdRefMap;
  const el = registry?.documentId === documentId && registry.byId.get(id);
  if (!el?.isConnected || el.ownerDocument !== document) return false;
  const cs = window.getComputedStyle(el);
  if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width >= 1 && r.height >= 1;
}
"""

BROWSER_FETCH_JS = r"""
async (opts) => {
  const controller = new AbortController();
  const timeoutMs = Math.max(500, Math.min(30000, Number(opts.timeoutMs) || 10000));
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = {
      method: opts.method || "GET",
      credentials: "include",
      signal: controller.signal,
    };
    if (opts.headers && typeof opts.headers === "object" && Object.keys(opts.headers).length > 0) {
      init.headers = opts.headers;
    }
    if (opts.body !== undefined && opts.body !== null && init.method !== "GET" && init.method !== "HEAD") {
      init.body = opts.body;
    }
    const resp = await window.fetch(opts.url, init);
    const contentType = String((resp.headers && resp.headers.get && resp.headers.get("content-type")) || "");
    const mime = contentType.split(";")[0].trim().toLowerCase();
    const isText =
      !mime ||
      mime.startsWith("text/") ||
      mime.includes("json") ||
      mime.includes("xml") ||
      mime.includes("javascript") ||
      mime.includes("ecmascript") ||
      mime === "application/x-www-form-urlencoded" ||
      mime === "application/graphql";
    if (!isText) {
      const buf = await resp.arrayBuffer();
      return {
        ok: Boolean(resp.ok),
        status: Number(resp.status) || 0,
        statusText: String(resp.statusText || ""),
        url: String(resp.url || opts.url),
        contentType,
        binary: true,
        bytes: buf ? buf.byteLength : 0,
        body: "",
        truncated: false,
      };
    }
    const rawText = await resp.text();
    const bytes = typeof TextEncoder === "function" ? new TextEncoder().encode(rawText).length : rawText.length;
    const limit = Math.max(100, Number(opts.maxChars) || 24000);
    const truncated = rawText.length > limit;
    const body = truncated ? rawText.slice(0, limit) : rawText;
    return {
      ok: Boolean(resp.ok),
      status: Number(resp.status) || 0,
      statusText: String(resp.statusText || ""),
      url: String(resp.url || opts.url),
      contentType,
      binary: false,
      bytes,
      body,
      truncated,
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Fetch timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
"""
RESIZE_CDP_STEP_TIMEOUT_S = 0.45
RESIZE_CDP_TOTAL_TIMEOUT_S = 0.9
RESIZE_X11_STEP_TIMEOUT_S = 0.5
RESIZE_MAX_X11_WINDOWS = 12

FRAME_LOCAL_RECT_JS = r"""
(el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const cs = window.getComputedStyle(el);
  if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) {
    return null;
  }
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const bl = parseFloat(cs.borderLeftWidth) || 0;
  const bt = parseFloat(cs.borderTopWidth) || 0;
  const pl = parseFloat(cs.paddingLeft) || 0;
  const pt = parseFloat(cs.paddingTop) || 0;
  return {
    x: r.left + bl + pl,
    y: r.top + bt + pt,
    width: r.width,
    height: r.height,
  };
}
"""

ELEMENT_LOCAL_RECT_JS = r"""
(el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
"""

WINDOW_METRICS_JS = r"""
() => ({
  screenX: window.screenX,
  screenY: window.screenY,
  outerWidth: window.outerWidth,
  outerHeight: window.outerHeight,
  innerWidth: window.innerWidth,
  innerHeight: window.innerHeight,
  devicePixelRatio: window.devicePixelRatio || 1,
})
"""

ELEMENT_OVERLAY_PROBE_JS = r"""
(el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const r = el.getBoundingClientRect();
  const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  let offX = 0;
  let offY = 0;
  let topWin = win;
  try {
    while (topWin && topWin.parent && topWin.parent !== topWin) {
      const frame = topWin.frameElement;
      if (!frame) return null;
      const fr = frame.getBoundingClientRect();
      offX += fr.left;
      offY += fr.top;
      topWin = topWin.parent;
    }
    return {
      rect: { x: r.left + offX, y: r.top + offY, width: r.width, height: r.height },
      window: {
        screenX: topWin.screenX,
        screenY: topWin.screenY,
        outerWidth: topWin.outerWidth,
        outerHeight: topWin.outerHeight,
        innerWidth: topWin.innerWidth,
        innerHeight: topWin.innerHeight,
        devicePixelRatio: topWin.devicePixelRatio || 1,
      },
    };
  } catch {
    return null;
  }
}
"""


def _upload_paths(args: dict[str, Any]) -> list[str]:
    paths = args.get("files", args.get("paths") or ([args["path"]] if args.get("path") else []))
    if not isinstance(paths, list) or not paths:
        raise ValueError("upload requires a nonempty files array.")
    tmp = Path("/tmp").resolve()
    blocked = {
        ".ssh", ".gnupg", ".gpg", ".aws", ".azure", ".kube", ".docker", ".config", ".git",
        ".npmrc", ".netrc", ".pki", ".clouddive", ".credentials", "credentials", "credentials.json",
        "key", ".key", "keys", ".keys", "secret", ".secret", "secrets", ".secrets", "private_keys",
        "private-keys", "keychain", ".keychain", ".password-store", ".vault", ".certs", ".ssl", ".gcloud",
        "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
    }
    result = []
    for raw in paths:
        if not isinstance(raw, str) or not Path(raw).is_absolute():
            raise ValueError("Upload files must be absolute paths under /workspace or /tmp.")
        try:
            path = Path(raw).resolve(strict=True)
        except (OSError, RuntimeError, ValueError) as err:
            raise ValueError("Upload path does not resolve to a regular file.") from err
        if str(Path(raw)).casefold().startswith(("/tmp/clouddive", f"{tmp}/clouddive")):
            raise ValueError("Cannot upload runtime files.")
        if path.is_relative_to(tmp):
            parts = path.relative_to(tmp).parts
            if parts and parts[0].casefold().startswith("clouddive"):
                raise ValueError("Cannot upload runtime files.")
        elif not path.is_relative_to("/workspace"):
            raise ValueError("Upload files must be under /workspace or /tmp.")
        for part in (*Path(raw).parts, *path.parts):
            name = part.casefold()
            if (name in blocked or name.startswith(".env") or
                    name.endswith((".env", ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"))):
                raise ValueError("Cannot upload environment files, credentials or keys.")
        if not path.is_file():
            raise ValueError("Upload path must be a regular file.")
        result.append(str(path))
    return result


def _parse_target(args: dict[str, Any]) -> dict[str, Any]:
    """Translate the compact syntax only for actions that accept a DOM target."""
    args = dict(args)
    args.pop("_nth", None)
    if args.get("ref") is not None:
        return args
    raw = args.get("target") or args.get("selector")
    if not raw:
        return args
    selector = str(raw).strip()
    suffix = re.search(r"\s*>>\s*nth\s*=\s*(-?\d+)$", selector)
    if suffix:
        args["_nth"] = int(suffix[1])
        selector = selector[:suffix.start()].strip()
    args.pop("selector", None)
    ref = re.fullmatch(r"(?:@|ref=)(\d+)", selector)
    if ref:
        args["ref"] = int(ref[1])
    elif selector.startswith("text="):
        text = selector[5:].strip()
        exact = len(text) >= 2 and text.startswith('"') and text.endswith('"')
        args.pop("role", None)
        args.update(text=json.loads(text) if exact else text, exact=exact)
    elif selector.startswith("loc=role:"):
        role = re.fullmatch(r'loc=role:([\w-]+)(?:\[name(\*?=)("(?:[^"\\]|\\.)*")\])?', selector)
        if not role:
            raise ValueError("Invalid loc=role target.")
        args.update(role=role[1], name=json.loads(role[3]) if role[3] else None, exact=role[2] == "=")
    elif selector.startswith("loc=href:"):
        args["selector"] = 'a[href*=' + json.dumps(selector[9:], ensure_ascii=False) + ']'
    else:
        args["selector"] = selector.removeprefix("loc=css:").removeprefix("css=")
    if not any(args.get(k) for k in ("ref", "role", "text", "selector")):
        raise ValueError("Empty browser target.")
    return args


def _timeout_ms(args: dict[str, Any], default: int) -> int:
    for key, scale in (("timeout_ms", 1), ("timeout", 1), ("timeout_seconds", 1000)):
        if args.get(key) not in (None, ""):
            return max(100, min(30_000, int(float(args[key]) * scale)))
    return default


async def _interruptible(coro, control_check: ControlCheckFn | None, revision: int | None):
    if control_check is None:
        return await coro
    task = asyncio.create_task(coro)
    try:
        while not task.done():
            await control_check(revision)
            await asyncio.wait({task}, timeout=0.1)
        return await task
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def _finite_number(val: Any) -> float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def _clamp_int(val: float, lo: int, hi: int) -> int:
    return max(lo, min(hi, int(round(val))))


def _resolve_viewport_transform(win_metrics: Any) -> tuple[float, float, float, float, float] | None:
    """Return (origin_x, origin_y, inner_w, inner_h, scale) mapping viewport CSS px to X11 desktop px."""
    if not isinstance(win_metrics, dict):
        return None
    sx = _finite_number(win_metrics.get("screenX"))
    sy = _finite_number(win_metrics.get("screenY"))
    ow = _finite_number(win_metrics.get("outerWidth"))
    oh = _finite_number(win_metrics.get("outerHeight"))
    iw = _finite_number(win_metrics.get("innerWidth"))
    ih = _finite_number(win_metrics.get("innerHeight"))
    dpr = _finite_number(win_metrics.get("devicePixelRatio", 1.0))
    if None in (sx, sy, ow, oh, iw, ih, dpr):
        return None
    if ow <= 0 or oh <= 0 or iw <= 0 or ih <= 0 or dpr < 0.25 or dpr > 4.0:
        return None

    # Under Xvfb (OS scale 1.0), page zoom scales devicePixelRatio while outerWidth/outerHeight stay in DIPs.
    # Fall back to scale=1.0 if outer/inner are already reported in the same pixel space.
    scale = dpr
    if ow + 2.0 < iw * scale or oh + 2.0 < ih * scale:
        if ow + 2.0 < iw or oh + 2.0 < ih:
            return None
        scale = 1.0

    chrome_x_diff = max(0.0, ow - iw * scale)
    chrome_y_diff = max(0.0, oh - ih * scale)
    # Omit coordinates when outer-inner chrome delta is unusually large (e.g. docked DevTools / side panel).
    if chrome_x_diff > 64.0 or chrome_y_diff > 280.0:
        return None

    return sx + chrome_x_diff / 2.0, sy + chrome_y_diff, iw, ih, scale


def _map_viewport_rect_to_desktop(
    rect: Any,
    win_metrics: Any,
    *,
    desktop_width: int = DESKTOP_WIDTH,
    desktop_height: int = DESKTOP_HEIGHT,
) -> dict[str, Any] | None:
    """Convert a viewport-relative element bounding rect to clamped X11 desktop overlay coords."""
    if not isinstance(rect, dict):
        return None
    rx = _finite_number(rect.get("x"))
    ry = _finite_number(rect.get("y"))
    rw = _finite_number(rect.get("width"))
    rh = _finite_number(rect.get("height"))
    if None in (rx, ry, rw, rh) or rw <= 0 or rh <= 0:
        return None
    tf = _resolve_viewport_transform(win_metrics)
    if tf is None:
        return None
    origin_x, origin_y, iw, ih, scale = tf
    dw = max(1, int(desktop_width))
    dh = max(1, int(desktop_height))

    vx1 = max(0.0, min(iw, rx))
    vy1 = max(0.0, min(ih, ry))
    vx2 = max(0.0, min(iw, rx + rw))
    vy2 = max(0.0, min(ih, ry + rh))
    if vx2 <= vx1 or vy2 <= vy1:
        return None

    dx1 = origin_x + vx1 * scale
    dy1 = origin_y + vy1 * scale
    dx2 = origin_x + vx2 * scale
    dy2 = origin_y + vy2 * scale
    if dx2 <= 0 or dy2 <= 0 or dx1 >= dw or dy1 >= dh:
        return None

    cx1 = _clamp_int(dx1, 0, dw)
    cy1 = _clamp_int(dy1, 0, dh)
    cx2 = _clamp_int(dx2, 0, dw)
    cy2 = _clamp_int(dy2, 0, dh)
    hint: dict[str, Any] = {
        "x": _clamp_int((cx1 + cx2) / 2.0, 0, dw),
        "y": _clamp_int((cy1 + cy2) / 2.0, 0, dh),
    }
    bw = cx2 - cx1
    bh = cy2 - cy1
    max_bw = int(round(dw * 1000 / _OVERLAY_BOX_REF_WIDTH))
    max_bh = int(round(dh * 600 / _OVERLAY_BOX_REF_HEIGHT))
    if 4 <= bw <= max_bw and 4 <= bh <= max_bh:
        hint["box"] = {"x": cx1, "y": cy1, "width": bw, "height": bh}
    return hint


def _map_viewport_point_to_desktop(
    x: Any,
    y: Any,
    win_metrics: Any,
    *,
    desktop_width: int = DESKTOP_WIDTH,
    desktop_height: int = DESKTOP_HEIGHT,
) -> dict[str, Any] | None:
    """Convert a viewport-relative point to clamped X11 desktop overlay coords."""
    px = _finite_number(x)
    py = _finite_number(y)
    if px is None or py is None:
        return None
    tf = _resolve_viewport_transform(win_metrics)
    if tf is None:
        return None
    origin_x, origin_y, iw, ih, scale = tf
    dw = max(1, int(desktop_width))
    dh = max(1, int(desktop_height))
    if px < 0 or py < 0 or px > iw or py > ih:
        return None
    dx = origin_x + px * scale
    dy = origin_y + py * scale
    if dx < 0 or dy < 0 or dx > dw or dy > dh:
        return None
    return {"x": _clamp_int(dx, 0, dw), "y": _clamp_int(dy, 0, dh)}


def _normalize_url(raw_url: str) -> str:
    url = str(raw_url or "").strip()
    if not url:
        raise ValueError("URL cannot be empty.")
    lower = url.lower()
    if any(lower.startswith(p) for p in ("http://", "https://", "file://", "about:", "data:", "chrome://")):
        return url
    return f"https://{url}"


def _validate_fetch_url(raw_url: Any) -> str:
    url = str(raw_url or "").strip()
    if not url or any(c in url for c in ("\r", "\n", "\x00")):
        raise ValueError("fetch url must be a relative path starting with '/' or a valid http(s):// URL.")
    if url.startswith("/") and not url.startswith("//"):
        return url
    parsed = urlparse(url)
    if parsed.scheme.lower() in ("http", "https") and parsed.netloc:
        return url
    raise ValueError("fetch url must be a relative path starting with '/' or a valid http(s):// URL.")


def _parse_bool_flag(val: Any, default: bool) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    norm = str(val).strip().lower()
    if norm in ("1", "true", "yes", "on", "accept"):
        return True
    if norm in ("0", "false", "no", "off", "dismiss", "cancel"):
        return False
    return default


class _PendingDialogError(RuntimeError):
    def __init__(self, message: str, dialog_info: dict[str, Any]):
        super().__init__(message)
        self.dialog_info = dialog_info


TAB_QUERY_ALIAS_GROUPS: tuple[tuple[str, ...], ...] = (
    ("飞书", "feishu", "lark", "larksuite", "larkoffice"),
    ("抖音", "douyin"),
    ("百度", "baidu"),
    ("微信", "weixin", "wechat"),
    ("小红书", "xiaohongshu"),
    ("淘宝", "taobao"),
    ("b站", "哔哩哔哩", "bilibili"),
    ("知乎", "zhihu"),
    ("微博", "weibo"),
    ("钉钉", "dingtalk"),
    ("企业微信", "wecom", "wxwork"),
    ("谷歌", "google"),
    ("油管", "youtube"),
)

APP_PAGE_PATH_RE = re.compile(
    r"/(?:messenger|next|chat|im|docs|docx|wiki|sheets|base|drive|mail|calendar|"
    r"workspace|app|dashboard|console|inbox|messages|meetings|minutes|video|explore|"
    r"search|space|note|item)(?:/|$)",
    re.I,
)

MARKETING_ROOT_PATHS = {
    "",
    "/",
    "/index.html",
    "/index.htm",
    "/home",
    "/home/",
    "/zh-cn",
    "/zh-cn/",
    "/en",
    "/en/",
}

MARKETING_STATIC_PATH_RE = re.compile(
    r"^/(?:about|download|pricing|product|products|landing|solutions|customers|privacy|terms|contact)(?:/|$)",
    re.I,
)


def _expand_tab_terms(term: str) -> list[tuple[str, bool]]:
    q = str(term or "").strip().lower()
    if not q:
        return []
    out: list[tuple[str, bool]] = [(q, True)]
    seen = {q}
    for group in TAB_QUERY_ALIAS_GROUPS:
        if q in group:
            for alias in group:
                if alias not in seen:
                    seen.add(alias)
                    out.append((alias, False))
    return out


def _term_in_text(term: str, text: str, *, is_direct: bool) -> bool:
    if not term or not text:
        return False
    if is_direct:
        return term in text
    if term.isascii():
        return re.search(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])", text) is not None
    return term in text


def _score_tab_match(query: str, url: str, title: str) -> int:
    """Score how well an open browser tab matches a switch_tab text query."""
    q = str(query or "").strip().lower()
    if not q:
        return 0

    raw_url = str(url or "").strip()
    url_low = raw_url.lower()
    title_low = str(title or "").strip().lower()
    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    host_labels = [lbl for lbl in host.split(".") if lbl]
    path = (parsed.path or "").lower()
    path_and_query = f"{path}?{parsed.query.lower()}" if parsed.query else path

    def score_term(term_str: str) -> tuple[int, bool]:
        best_host = 0
        best_path = 0
        best_title = 0
        host_hit = False
        for cand, is_direct in _expand_tab_terms(term_str):
            cand_host = 0
            if host:
                if cand == host:
                    cand_host = 130 if is_direct else 120
                elif cand in host_labels:
                    cand_host = 105 if is_direct else 100
                elif _term_in_text(cand, host, is_direct=is_direct):
                    cand_host = 70 if is_direct else 60
            if cand_host > best_host:
                best_host = cand_host
                host_hit = True

            cand_path = 0
            if _term_in_text(cand, path_and_query, is_direct=is_direct):
                cand_path = 45 if is_direct else 35
            elif not host and _term_in_text(cand, url_low, is_direct=is_direct):
                cand_path = 45 if is_direct else 35
            if cand_path > best_path:
                best_path = cand_path

            cand_title = 0
            if title_low:
                if title_low == cand:
                    cand_title = 55 if is_direct else 45
                elif _term_in_text(cand, title_low, is_direct=is_direct):
                    cand_title = 25 if is_direct else 20
            if cand_title > best_title:
                best_title = cand_title

        total = best_host + (0 if host_hit else best_path) + best_title
        return total, host_hit

    base_score, host_hit = score_term(q)
    tokens = [t for t in q.split() if t]
    if len(tokens) > 1:
        tok_total = 0
        tok_host_hit = False
        all_matched = True
        for tok in tokens:
            ts, th = score_term(tok)
            if ts <= 0:
                all_matched = False
                break
            tok_total += ts
            tok_host_hit = tok_host_hit or th
        if all_matched and tok_total > base_score:
            base_score = tok_total
            host_hit = host_hit or tok_host_hit

    if base_score <= 0:
        return 0

    if host_hit:
        if APP_PAGE_PATH_RE.search(path):
            base_score += 45
        elif path in MARKETING_ROOT_PATHS:
            base_score -= 15
            if host.startswith("www."):
                base_score -= 10
        elif MARKETING_STATIC_PATH_RE.search(path):
            base_score -= 5
        else:
            base_score += 15

        if len(host_labels) >= 3 and host_labels[0] not in ("www", "m"):
            base_score += 15

    return max(1, base_score)


def _format_frame_url_summary(raw_url: Any, max_len: int = 80) -> str:
    """Return a sanitized origin+path iframe URL summary (strips query/fragment/userinfo)."""
    raw = str(raw_url or "").strip()
    if not raw or raw in ("about:blank", "about:srcdoc"):
        return raw
    if raw.lower().startswith(("javascript:", "data:", "blob:")):
        return raw.split(":", 1)[0].lower() + ":..."
    try:
        parsed = urlparse(raw)
        if parsed.scheme and parsed.hostname:
            port_part = f":{parsed.port}" if parsed.port else ""
            path = parsed.path if parsed.path and parsed.path != "/" else ""
            summary = f"{parsed.scheme}://{parsed.hostname}{port_part}{path}"
            return summary if len(summary) <= max_len else (summary[: max_len - 1] + "…")
    except Exception:
        pass
    clean = raw.split("?", 1)[0].split("#", 1)[0]
    return clean if len(clean) <= max_len else (clean[: max_len - 1] + "…")


def _format_snapshot_lines(data: dict[str, Any], url: str, title: str) -> str:
    lines = [f"Page: {title or '(untitled)'} | {url}"]
    elems = data.get("elements") or []
    lines.append(f"Interactive elements ({len(elems)}):")
    for item in elems:
        attrs = []
        if item.get("frameIndex") is not None:
            attrs.append(f'frame={item["frameIndex"]}')
        if item.get("type"):
            attrs.append(f'type="{item["type"]}"')
        if item.get("role"):
            attrs.append(f'role="{item["role"]}"')
        if item.get("value"):
            attrs.append(f'value="{item["value"]}"')
        if item.get("checked") is True:
            attrs.append("checked")
        if item.get("disabled") is True:
            attrs.append("disabled")
        if item.get("href"):
            attrs.append(f'href="{item["href"]}"')
        attr_str = (" " + " ".join(attrs)) if attrs else ""
        r = item.get("rect") or {}
        cx = int(r.get("x", 0)) + int(r.get("w", 0)) // 2
        cy = int(r.get("y", 0)) + int(r.get("h", 0)) // 2
        label = item.get("name") or ""
        lines.append(f'[{item["ref"]}] <{item["tag"]}{attr_str}>{label}</{item["tag"]}> ({cx},{cy})')
    excerpt = (data.get("excerpt") or "").strip()
    if excerpt:
        lines.append("")
        lines.append("--- Visible Text ---")
        lines.append(excerpt)
    return "\n".join(lines)


PAGE_CRASHED_ERROR_RE = re.compile(r"page\s+crashed|target\s+crashed|\bcrashed\b", re.I)


def _is_page_crashed_error(err: Any) -> bool:
    """Return True when an exception indicates a crashed browser tab/renderer."""
    msg = str(err or "")
    return bool(msg and PAGE_CRASHED_ERROR_RE.search(msg))


def _is_page_target_closed_error(err: Any) -> bool:
    """Return True when a page-level navigation failed because the target tab closed."""
    low = str(err or "").lower()
    return (
        "target closed" in low
        or "target page, context or browser has been closed" in low
        or "page has been closed" in low
    )


def _sanitize_crash_log(text: Any) -> str:
    raw = str(text or "").replace("\r", " ").replace("\n", " ")
    raw = re.sub(r"(?:https?|wss?)://[^\s'\"<>]+", "[URL]", raw, flags=re.I)
    raw = re.sub(r"\bBearer\s+\S+|\bsk-[\w-]+", "[REDACTED]", raw, flags=re.I)
    raw = re.sub(
        r"((?:token|authorization|api[_-]?key|secret|password|cookie)[\"']?\s*[:=]\s*)(\"[^\"]*\"|'[^']*'|[^\s,}]+)",
        r"\1[REDACTED]",
        raw,
        flags=re.I,
    )
    return raw[:240]


def _context_priority(item: dict[str, Any]) -> int:
    if not item.get("inViewport"):
        return 3
    if item.get("focused") or item.get("isNew"):
        return 0
    tag = item.get("tag")
    if tag in ("input", "textarea", "select", "button", "option") or item.get("role") in (
        "textbox", "searchbox", "combobox", "listbox", "option", "button", "checkbox", "radio", "switch",
    ):
        return 1
    if tag == "a" and re.search(r"查询|搜索|登录|提交|确认|预订", re.sub(r"\s+", "", item.get("name") or "")):
        return 1
    return 2


class _PageRefs:
    """Keep refs for connected nodes even when the next scan skips their frame or viewport."""

    def __init__(self, next_global_ref: count):
        self.next_global_ref = next_global_ref
        self.by_id: dict[int, tuple[Any, int, str]] = {}
        self.by_frame: dict[Any, dict[int, int]] = {}
        self.documents: dict[Any, str] = {}

    def drop_frame(self, frame: Any) -> None:
        self.documents.pop(frame, None)
        for ref in self.by_frame.pop(frame, {}).values():
            self.by_id.pop(ref, None)

    def sync(self, frame: Any, snapshot: dict[str, Any]) -> None:
        document_id = snapshot.get("documentId", "")
        if self.documents.get(frame) != document_id:
            self.drop_frame(frame)
        self.documents[frame] = document_id
        local = self.by_frame.setdefault(frame, {})
        for removed in snapshot.get("removedRefs", []):
            ref = local.pop(removed, None)
            if ref is not None:
                self.by_id.pop(ref, None)

    def register(self, frame: Any, local_id: int) -> int:
        local = self.by_frame[frame]
        if local_id not in local:
            ref = local[local_id] = next(self.next_global_ref)
            self.by_id[ref] = (frame, local_id, self.documents[frame])
        return local[local_id]


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _resolve_cdp_connect_timeout_ms() -> int:
    raw = str(os.environ.get("CLOUDDIVE_CDP_CONNECT_TIMEOUT_MS") or "").strip()
    if raw:
        try:
            val = int(raw)
            return max(2_000, min(30_000, val))
        except ValueError:
            pass
    return DEFAULT_CDP_CONNECT_TIMEOUT_MS


def _is_cdp_connect_timeout_error(err: BaseException) -> bool:
    if isinstance(err, (TimeoutError, asyncio.TimeoutError)):
        return True
    return bool(re.search(r"timeout|timed out", str(err or ""), re.IGNORECASE))


def _is_loopback_host(host: str | None) -> bool:
    h = str(host or "").strip().lower().strip("[]")
    return h in ("127.0.0.1", "localhost", "::1")


def _sanitize_cdp_target_url(raw_url: str | None) -> str:
    raw = str(raw_url or "").strip()
    if not raw:
        return "about:blank"
    try:
        parsed = urlparse(raw)
        if parsed.scheme in ("http", "https") and parsed.netloc:
            path = parsed.path or "/"
            if len(path) > 64:
                path = path[:63] + "…"
            return f"{parsed.scheme}://{parsed.netloc}{path}"
        return parsed.scheme + ":" + (parsed.path[:40] if parsed.path else "")
    except Exception:
        return raw[:60]


def _cdp_http_request_sync(
    cdp_base_url: str,
    path: str,
    *,
    method: str = "GET",
    timeout_s: float = 2.0,
) -> tuple[int, str]:
    parsed = urlparse(cdp_base_url)
    if parsed.scheme not in ("http", "https") or not _is_loopback_host(parsed.hostname):
        raise ValueError(f"Refusing non-loopback CDP endpoint: {cdp_base_url}")
    base = f"{parsed.scheme}://{parsed.netloc}"
    url = base + (path if path.startswith("/") else "/" + path)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
    req = urllib.request.Request(url, method=method.upper())
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            status = getattr(resp, "status", 200)
            body = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")
            return int(status), body
    except urllib.error.HTTPError as exc:
        body = exc.read(65536).decode("utf-8", errors="replace") if exc.fp else ""
        return int(exc.code), body


async def _cdp_http_request(
    cdp_base_url: str,
    path: str,
    *,
    method: str = "GET",
    timeout_s: float = 2.0,
) -> tuple[int, str]:
    return await asyncio.wait_for(
        asyncio.to_thread(_cdp_http_request_sync, cdp_base_url, path, method=method, timeout_s=timeout_s),
        timeout=timeout_s + 0.5,
    )


def _encode_ws_client_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    header = bytearray([0x80 | (opcode & 0x0F)])
    length = len(payload)
    if length < 126:
        header.append(0x80 | length)
    elif length < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", length))
    mask = secrets.token_bytes(4)
    header.extend(mask)
    masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
    return bytes(header) + masked


async def _read_ws_frame(reader: asyncio.StreamReader) -> tuple[int, bool, bytes]:
    head = await reader.readexactly(2)
    b0, b1 = head[0], head[1]
    fin = bool(b0 & 0x80)
    opcode = b0 & 0x0F
    masked = bool(b1 & 0x80)
    length = b1 & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]
    if length > 4 * 1024 * 1024:
        raise ValueError("CDP WebSocket frame too large")
    mask = await reader.readexactly(4) if masked else b""
    data = await reader.readexactly(length) if length else b""
    if masked:
        data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
    return opcode, fin, data


async def _cdp_ws_exchange(
    ws_url: str,
    commands: list[dict[str, Any]],
    *,
    await_ids: set[int] | None = None,
    timeout_s: float = CDP_TARGET_PROBE_TIMEOUT_S,
) -> dict[int, dict[str, Any]]:
    """Minimal pure-stdlib RFC-6455 CDP JSON-RPC exchange restricted to loopback."""
    parsed = urlparse(ws_url)
    if parsed.scheme != "ws" or not _is_loopback_host(parsed.hostname):
        raise ValueError(f"Refusing non-loopback CDP WebSocket URL: {ws_url}")
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 80
    target_path = parsed.path or "/"
    if parsed.query:
        target_path += "?" + parsed.query

    want_ids = (
        {int(c["id"]) for c in commands if "id" in c}
        if await_ids is None
        else set(await_ids)
    )

    async def _run() -> dict[int, dict[str, Any]]:
        reader, writer = await asyncio.open_connection(host, port)
        try:
            key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
            req = (
                f"GET {target_path} HTTP/1.1\r\n"
                f"Host: {host}:{port}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                "Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode("ascii")
            writer.write(req)
            await writer.drain()
            raw_head = await reader.readuntil(b"\r\n\r\n")
            status_line = raw_head.split(b"\r\n", 1)[0].decode("latin1", errors="replace")
            if " 101 " not in status_line:
                raise RuntimeError(f"CDP WebSocket handshake rejected: {status_line}")

            for cmd in commands:
                writer.write(_encode_ws_client_frame(json.dumps(cmd).encode("utf-8"), opcode=0x1))
            await writer.drain()

            if not want_ids:
                return {}

            replies: dict[int, dict[str, Any]] = {}
            frag_buf = bytearray()
            frag_opcode = 0
            while len(replies) < len(want_ids):
                opcode, fin, payload = await _read_ws_frame(reader)
                if opcode == 0x8:  # close
                    break
                if opcode == 0x9:  # ping -> pong
                    writer.write(_encode_ws_client_frame(payload[:125], opcode=0xA))
                    await writer.drain()
                    continue
                if opcode == 0xA:  # pong
                    continue
                if opcode == 0x0:  # continuation
                    frag_buf.extend(payload)
                    if not fin:
                        continue
                    opcode = frag_opcode
                    payload = bytes(frag_buf)
                    frag_buf.clear()
                    frag_opcode = 0
                elif not fin:
                    frag_opcode = opcode
                    frag_buf = bytearray(payload)
                    continue
                if opcode != 0x1:
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8", errors="replace"))
                except Exception:
                    continue
                if isinstance(msg, dict) and isinstance(msg.get("id"), int) and msg["id"] in want_ids:
                    replies[msg["id"]] = msg
            return replies
        finally:
            try:
                writer.close()
                await asyncio.wait_for(writer.wait_closed(), timeout=0.3)
            except Exception:
                pass

    return await asyncio.wait_for(_run(), timeout=timeout_s)


async def _probe_cdp_page_target(
    target: dict[str, Any],
    *,
    timeout_s: float = CDP_TARGET_PROBE_TIMEOUT_S,
) -> dict[str, Any]:
    """Probe the exact CDP handshake calls Playwright blocks on during connect_over_cdp."""
    tid = str(target.get("id") or "")
    ws_url = str(target.get("webSocketDebuggerUrl") or "")
    url = str(target.get("url") or "")
    t0 = time.monotonic()
    if not ws_url:
        return {"ok": False, "id": tid, "url": url, "reason": "missing_ws_url"}
    try:
        # Step 1: Page.enable + Page.getFrameTree
        r1 = await _cdp_ws_exchange(
            ws_url,
            [
                {"id": 1, "method": "Page.enable"},
                {"id": 2, "method": "Page.getFrameTree"},
            ],
            await_ids={1, 2},
            timeout_s=max(0.4, timeout_s * 0.5),
        )
        frame_id = (
            (((r1.get(2) or {}).get("result") or {}).get("frameTree") or {}).get("frame") or {}
        ).get("id") or tid
        # Step 2: Runtime.enable + Page.createIsolatedWorld + Runtime.evaluate
        # (exact CDP commands Playwright blocks on during connect_over_cdp)
        rem = max(0.4, timeout_s - (time.monotonic() - t0))
        r2 = await _cdp_ws_exchange(
            ws_url,
            [
                {"id": 3, "method": "Runtime.enable"},
                {
                    "id": 4,
                    "method": "Page.createIsolatedWorld",
                    "params": {
                        "frameId": frame_id,
                        "worldName": "__clouddive_cdp_probe__",
                        "grantUniveralAccess": True,
                    },
                },
                {
                    "id": 5,
                    "method": "Runtime.evaluate",
                    "params": {"expression": "1", "returnByValue": True},
                },
            ],
            await_ids={3, 4, 5},
            timeout_s=rem,
        )
        ok = (3 in r2) and (4 in r2) and (5 in r2) and ("error" not in (r2.get(4) or {}))
        return {
            "ok": ok,
            "id": tid,
            "url": url,
            "ms": int((time.monotonic() - t0) * 1000),
            **({} if ok else {"reason": "isolated_world_error"}),
        }
    except Exception as exc:
        return {
            "ok": False,
            "id": tid,
            "url": url,
            "ms": int((time.monotonic() - t0) * 1000),
            "reason": type(exc).__name__,
        }


async def _unstick_cdp_page_target(target: dict[str, Any], *, timeout_s: float = 1.0) -> bool:
    """Non-destructively abort infinite pending loads or stray modal dialogs on a stuck tab."""
    ws_url = str(target.get("webSocketDebuggerUrl") or "")
    if not ws_url:
        return False
    try:
        await _cdp_ws_exchange(
            ws_url,
            [
                {"id": 1, "method": "Page.stopLoading"},
                {"id": 2, "method": "Page.handleJavaScriptDialog", "params": {"accept": False}},
            ],
            await_ids={1},
            timeout_s=timeout_s,
        )
        return True
    except Exception:
        # Even if waiting for id=1 timed out, fire-and-forget stopLoading best-effort.
        try:
            await _cdp_ws_exchange(
                ws_url,
                [{"id": 1, "method": "Page.stopLoading"}],
                await_ids=set(),
                timeout_s=0.6,
            )
            return True
        except Exception:
            return False


def _looks_like_pending_navigation_target(target: dict[str, Any]) -> bool:
    url = str(target.get("url") or "").strip()
    title = str(target.get("title") or "").strip()
    if not url or url == "about:blank" or url.startswith(("chrome://", "devtools://")):
        return False
    if not title:
        return True
    try:
        host = (urlparse(url).hostname or "").lower()
        norm_title = title.lower().lstrip("www.")
        norm_host = host.lstrip("www.")
        if norm_host and (norm_title == norm_host or title.startswith(("http://", "https://"))):
            return True
    except Exception:
        pass
    return False


async def recover_stuck_cdp_targets(
    cdp_url: str,
    *,
    close_if_still_stuck: bool = False,
    probe_timeout_s: float = CDP_TARGET_PROBE_TIMEOUT_S,
) -> dict[str, Any]:
    """Detect and unstick Chrome page targets that block Playwright connect_over_cdp."""
    summary: dict[str, Any] = {
        "acted": False,
        "phase": "close" if close_if_still_stuck else "stop_loading",
        "totalPages": 0,
        "stuckCount": 0,
        "stopped": [],
        "closed": [],
    }
    try:
        status, raw = await _cdp_http_request(cdp_url, "/json/list", method="GET", timeout_s=2.0)
        if status != 200:
            return summary
        targets = json.loads(raw)
        if not isinstance(targets, list):
            return summary
    except Exception:
        return summary

    page_targets = [
        t for t in targets
        if isinstance(t, dict)
        and t.get("type") == "page"
        and t.get("id")
        and t.get("webSocketDebuggerUrl")
        and not str(t.get("url") or "").startswith("devtools://")
    ]
    summary["totalPages"] = len(page_targets)
    if not page_targets:
        return summary

    probes = await asyncio.gather(
        *(_probe_cdp_page_target(t, timeout_s=probe_timeout_s) for t in page_targets),
        return_exceptions=False,
    )
    stuck_targets = [t for t, pr in zip(page_targets, probes) if not pr.get("ok")]
    summary["stuckCount"] = len(stuck_targets)

    if not close_if_still_stuck:
        candidates = stuck_targets or [t for t in page_targets if _looks_like_pending_navigation_target(t)]
        if not candidates:
            return summary
        results = await asyncio.gather(
            *(_unstick_cdp_page_target(t) for t in candidates),
            return_exceptions=False,
        )
        for t, sent in zip(candidates, results):
            if sent:
                safe_url = _sanitize_cdp_target_url(t.get("url"))
                summary["stopped"].append({"id": str(t["id"]), "url": safe_url})
        summary["acted"] = bool(summary["stopped"])
        if summary["acted"]:
            urls = ", ".join(item["url"] for item in summary["stopped"])
            print(f"[clouddive-browser] cdp_connect_recovery(stop_loading): {urls}", file=sys.stderr, flush=True)
        return summary

    # Phase B: surgically close ONLY targets confirmed unresponsive even after stopLoading
    # (or still stuck in pending navigation after Phase A failed to unstick connect_over_cdp).
    to_close = stuck_targets or [t for t in page_targets if _looks_like_pending_navigation_target(t)]
    if not to_close:
        return summary
    if len(to_close) >= len(page_targets):
        # Keep Chrome alive with a clean about:blank tab before closing the last wedged tab.
        try:
            st, _ = await _cdp_http_request(cdp_url, "/json/new?about:blank", method="PUT", timeout_s=2.0)
            if st >= 400:
                await _cdp_http_request(cdp_url, "/json/new?about:blank", method="GET", timeout_s=2.0)
        except Exception:
            pass
    for t in to_close:
        tid = str(t["id"])
        try:
            st, _ = await _cdp_http_request(cdp_url, f"/json/close/{quote(tid, safe='')}", method="GET", timeout_s=2.0)
            if st < 400:
                safe_url = _sanitize_cdp_target_url(t.get("url"))
                summary["closed"].append({"id": tid, "url": safe_url})
        except Exception:
            continue
    summary["acted"] = bool(summary["closed"])
    if summary["acted"]:
        urls = ", ".join(item["url"] for item in summary["closed"])
        print(f"[clouddive-browser] cdp_connect_recovery(closed_unresponsive): {urls}", file=sys.stderr, flush=True)
    return summary


class BrowserEngine:
    """Async Playwright/CDP engine with in-memory reference table and resilient reconnect."""

    def __init__(
        self,
        cdp_url: str | None = None,
        run_dir: str | Path | None = None,
        downloads_dir: str | Path | None = None,
        display: str | None = None,
        width: int = DESKTOP_WIDTH,
        height: int = DESKTOP_HEIGHT,
    ):
        self.cdp_url = cdp_url or os.environ.get("CLOUDDIVE_CDP_URL", "http://127.0.0.1:9222")
        self.run_dir = Path(run_dir or os.environ.get("CLOUDDIVE_RUN_DIR", "/tmp/clouddive-run"))
        self.downloads_dir = Path(
            downloads_dir or Path(os.environ.get("CLOUDDIVE_WORKSPACE", "/workspace")) / "downloads"
        )
        self.display = display or os.environ.get("DISPLAY", ":99")
        self.width = max(1, int(width))
        self.height = max(1, int(height))
        self._playwright = None
        self._browser = None
        self._context = None
        self._active_page = None
        self._opened_from: dict[Any, int] = {}
        self._last_download: dict[Any, Any] = {}
        self._crashed_pages: set[Any] = set()
        self._crash_listener_pages: set[Any] = set()
        self._dialog_listener_pages: set[Any] = set()
        self._pending_dialogs: dict[Any, dict[str, Any]] = {}
        self._dialog_events: dict[Any, asyncio.Event] = {}
        self._dialog_paused_tasks: dict[Any, list[asyncio.Task]] = {}
        # Share one monotonically increasing sequence so a stale ref cannot hit another tab.
        self._next_global_ref = count(1)
        self._frame_ref_maps: dict[Any, _PageRefs] = {}
        self._last_cdp_recovery: dict[str, Any] | None = None
        self._lock = asyncio.Lock()

    def set_resolution(self, width: int, height: int) -> None:
        self.width = max(1, int(width))
        self.height = max(1, int(height))

    @staticmethod
    async def _run_x11_cmd(
        cmd: list[str],
        *,
        env: dict[str, str],
        timeout: float = RESIZE_X11_STEP_TIMEOUT_S,
    ) -> tuple[int, str]:
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                env=env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError:
            return 127, ""
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
            return 124, ""
        return int(proc.returncode or 0), stdout.decode("utf-8", "replace")

    async def _resize_windows_via_wmctrl(self, w: int, h: int, env: dict[str, str]) -> int:
        rc, out = await self._run_x11_cmd(["wmctrl", "-l", "-x"], env=env, timeout=RESIZE_X11_STEP_TIMEOUT_S)
        if rc != 0 or not out:
            return 0
        wids: list[str] = []
        seen: set[str] = set()
        for line in out.splitlines():
            parts = line.split(None, 4)
            if len(parts) < 3:
                continue
            wid, desktop_id, wm_class = parts[0], parts[1], parts[2].lower()
            if desktop_id == "-1":
                continue
            if ("chrome" in wm_class or "chromium" in wm_class) and wid not in seen:
                seen.add(wid)
                wids.append(wid)
                if len(wids) >= RESIZE_MAX_X11_WINDOWS:
                    break
        if not wids:
            return 0

        async def _resize_one(wid: str) -> bool:
            await self._run_x11_cmd(
                ["wmctrl", "-i", "-r", wid, "-b", "remove,maximized_vert,maximized_horz"],
                env=env,
                timeout=RESIZE_X11_STEP_TIMEOUT_S,
            )
            rc_mv, _ = await self._run_x11_cmd(
                ["wmctrl", "-i", "-r", wid, "-e", f"0,0,0,{w},{h}"],
                env=env,
                timeout=RESIZE_X11_STEP_TIMEOUT_S,
            )
            return rc_mv == 0

        results = await asyncio.gather(*(_resize_one(wid) for wid in wids), return_exceptions=True)
        return sum(1 for ok in results if ok is True)

    async def _resize_windows_via_xdotool(self, w: int, h: int, env: dict[str, str]) -> int:
        rc, out = await self._run_x11_cmd(
            ["xdotool", "search", "--onlyvisible", "--class", "chrome"],
            env=env,
            timeout=RESIZE_X11_STEP_TIMEOUT_S,
        )
        if rc != 0 or not out:
            return 0
        wids: list[str] = []
        seen: set[str] = set()
        for line in out.splitlines():
            wid = line.strip()
            if wid and wid not in seen:
                seen.add(wid)
                wids.append(wid)
                if len(wids) >= RESIZE_MAX_X11_WINDOWS:
                    break
        if not wids:
            return 0

        async def _resize_one(wid: str) -> bool:
            rc_mv, _ = await self._run_x11_cmd(
                ["xdotool", "windowmove", wid, "0", "0", "windowsize", wid, str(w), str(h)],
                env=env,
                timeout=RESIZE_X11_STEP_TIMEOUT_S,
            )
            return rc_mv == 0

        results = await asyncio.gather(*(_resize_one(wid) for wid in wids), return_exceptions=True)
        return sum(1 for ok in results if ok is True)

    async def resize_window_to_desktop(self, width: int, height: int) -> dict[str, Any]:
        """Best-effort resize/reposition all visible Chrome windows to match a live desktop
        resolution change with tight per-step timeouts and fast wmctrl/xdotool fallback."""
        self.set_resolution(width, height)
        w = self.width
        h = self.height

        # 1. Try CDP Browser.setWindowBounds with tight per-step & total deadlines when connected.
        if self.connected and self._context is not None:
            pages = self._valid_pages()
            target_page = self._active_page if self._active_page in pages else (pages[0] if pages else None)
            if target_page is not None and hasattr(self._context, "new_cdp_session"):
                deadline = time.monotonic() + RESIZE_CDP_TOTAL_TIMEOUT_S

                def _step_budget(cap: float = RESIZE_CDP_STEP_TIMEOUT_S) -> float:
                    return max(0.05, min(cap, deadline - time.monotonic()))

                cdp = None
                resized_win_ids: set[int] = set()
                try:
                    cdp = await asyncio.wait_for(self._context.new_cdp_session(target_page), timeout=_step_budget())

                    async def _apply_win_bounds(win_id: int, bounds: dict[str, Any] | None) -> bool:
                        state = str((bounds or {}).get("windowState") or "normal")
                        if state in ("maximized", "fullscreen"):
                            await asyncio.wait_for(
                                cdp.send("Browser.setWindowBounds", {"windowId": win_id, "bounds": {"windowState": "normal"}}),
                                timeout=_step_budget(),
                            )
                        await asyncio.wait_for(
                            cdp.send(
                                "Browser.setWindowBounds",
                                {"windowId": win_id, "bounds": {"left": 0, "top": 0, "width": w, "height": h}},
                            ),
                            timeout=_step_budget(),
                        )
                        return True

                    win_info = await asyncio.wait_for(cdp.send("Browser.getWindowForTarget"), timeout=_step_budget())
                    win_id = win_info.get("windowId") if isinstance(win_info, dict) else None
                    bounds = win_info.get("bounds") if isinstance(win_info, dict) else {}
                    if win_id is not None:
                        await _apply_win_bounds(win_id, bounds)
                        resized_win_ids.add(win_id)

                    # Fast multi-window pass via Target.getTargets on the same CDP session when >1 page exists.
                    if len(pages) > 1 and (deadline - time.monotonic()) > 0.15:
                        try:
                            targets_resp = await asyncio.wait_for(
                                cdp.send("Target.getTargets"),
                                timeout=_step_budget(0.25),
                            )
                            target_infos = targets_resp.get("targetInfos") if isinstance(targets_resp, dict) else None
                            if isinstance(target_infos, list):
                                page_tids = [
                                    str(t.get("targetId"))
                                    for t in target_infos
                                    if isinstance(t, dict) and t.get("type") == "page" and t.get("targetId")
                                ][:RESIZE_MAX_X11_WINDOWS]
                                if len(page_tids) > 1 and (deadline - time.monotonic()) > 0.12:
                                    win_lookups = await asyncio.gather(
                                        *(
                                            asyncio.wait_for(
                                                cdp.send("Browser.getWindowForTarget", {"targetId": tid}),
                                                timeout=_step_budget(0.25),
                                            )
                                            for tid in page_tids
                                        ),
                                        return_exceptions=True,
                                    )
                                    extra_windows: dict[int, dict[str, Any]] = {}
                                    for info in win_lookups:
                                        if not isinstance(info, dict):
                                            continue
                                        other_id = info.get("windowId")
                                        if other_id is not None and other_id not in resized_win_ids and other_id not in extra_windows:
                                            extra_windows[other_id] = info.get("bounds") if isinstance(info.get("bounds"), dict) else {}
                                    if extra_windows and (deadline - time.monotonic()) > 0.1:
                                        extra_results = await asyncio.gather(
                                            *(_apply_win_bounds(oid, ob) for oid, ob in extra_windows.items()),
                                            return_exceptions=True,
                                        )
                                        for oid, res in zip(extra_windows.keys(), extra_results):
                                            if res is True:
                                                resized_win_ids.add(oid)
                        except Exception:
                            pass

                    if resized_win_ids:
                        return {
                            "ok": True,
                            "resized": True,
                            "method": "cdp",
                            "windows": len(resized_win_ids),
                            "width": w,
                            "height": h,
                        }
                except Exception:
                    pass
                finally:
                    if cdp is not None:
                        try:
                            await asyncio.wait_for(cdp.detach(), timeout=0.25)
                        except Exception:
                            pass

        # 2. Fast fallback: batch-resize all visible Chrome windows via wmctrl (unmaximizing first),
        #    falling back to xdotool batch resize if wmctrl is unavailable or finds no windows.
        env = dict(os.environ)
        if self.display:
            env["DISPLAY"] = self.display

        wmctrl_count = await self._resize_windows_via_wmctrl(w, h, env)
        if wmctrl_count > 0:
            return {"ok": True, "resized": True, "method": "wmctrl", "windows": wmctrl_count, "width": w, "height": h}

        xdotool_count = await self._resize_windows_via_xdotool(w, h, env)
        if xdotool_count > 0:
            return {"ok": True, "resized": True, "method": "xdotool", "windows": xdotool_count, "width": w, "height": h}

        return {"ok": True, "resized": False, "width": w, "height": h}

    @property
    def connected(self) -> bool:
        try:
            return self._browser is not None and self._browser.is_connected()
        except Exception:
            return False

    async def detach(self) -> dict[str, Any]:
        """Release Playwright CDP connection cleanly without terminating Chrome."""
        async with self._lock:
            await self._reset_connection()
            return {"ok": True, "detached": True}

    async def _reset_connection(self) -> None:
        self._active_page = None
        self._context = None
        self._opened_from.clear()
        self._last_download.clear()
        self._crashed_pages.clear()
        self._crash_listener_pages.clear()
        self._dialog_listener_pages.clear()
        self._pending_dialogs.clear()
        self._dialog_events.clear()
        for tasks in self._dialog_paused_tasks.values():
            for t in tasks:
                if not t.done():
                    t.cancel()
        self._dialog_paused_tasks.clear()
        self._frame_ref_maps.clear()
        if self._browser is not None:
            try:
                await self._browser.close()
            except Exception:
                pass
            self._browser = None
        if self._playwright is not None:
            try:
                await self._playwright.stop()
            except Exception:
                pass
            self._playwright = None

    def _log_crash_event(self, context: str, err: Any = None) -> None:
        detail = _sanitize_crash_log(err) if err is not None else "page_crash_event"
        try:
            print(f"[clouddive-browser] crashed tab handled ({context}): {detail}", file=sys.stderr, flush=True)
        except Exception:
            pass

    def _clear_page_dialog_state(self, pg: Any) -> None:
        self._pending_dialogs.pop(pg, None)
        ev = self._dialog_events.pop(pg, None)
        if ev is not None:
            ev.clear()
        tasks = self._dialog_paused_tasks.pop(pg, None)
        if tasks:
            for t in tasks:
                if not t.done():
                    t.cancel()

    def _mark_page_crashed(self, pg: Any, *, reason: str = "") -> None:
        if pg is None:
            return
        self._crashed_pages.add(pg)
        self._frame_ref_maps.pop(pg, None)
        self._clear_page_dialog_state(pg)
        if self._active_page is pg:
            self._active_page = None
        if reason:
            self._log_crash_event(reason)

    def _pending_dialog_payload(self, pg: Any) -> dict[str, Any] | None:
        entry = self._pending_dialogs.get(pg)
        if not isinstance(entry, dict):
            return None
        return {
            "pending": True,
            "type": entry.get("type") or "alert",
            "message": entry.get("message") or "",
            "defaultValue": entry.get("defaultValue") or "",
        }

    def _attach_page_listeners(self, pg: Any) -> None:
        if pg is None:
            return
        on_fn = getattr(pg, "on", None)
        if not callable(on_fn):
            return
        if pg not in self._crash_listener_pages:
            self._crash_listener_pages.add(pg)

            def _on_crash(*_args, **_kwargs):
                self._mark_page_crashed(pg, reason="page_crash_event")

            def _on_close(*_args):
                self._frame_ref_maps.pop(pg, None)
                self._opened_from.pop(pg, None)
                self._last_download.pop(pg, None)
                self._crash_listener_pages.discard(pg)
                self._dialog_listener_pages.discard(pg)

            try:
                on_fn("crash", _on_crash)
                on_fn("close", _on_close)
                on_fn("download", lambda download: self._last_download.update({pg: download}))
            except Exception:
                self._crash_listener_pages.discard(pg)

        if pg not in self._dialog_listener_pages:
            self._dialog_listener_pages.add(pg)

            def _on_dialog(dialog, *_args, **_kwargs):
                d_type = str(getattr(dialog, "type", "") or "alert")
                d_msg = str(getattr(dialog, "message", "") or "")
                d_default = str(getattr(dialog, "default_value", getattr(dialog, "defaultValue", "")) or "")
                self._pending_dialogs[pg] = {
                    "dialog": dialog,
                    "type": d_type,
                    "message": d_msg,
                    "defaultValue": d_default,
                    "createdAt": time.monotonic(),
                }
                ev = self._dialog_events.get(pg)
                if ev is not None:
                    ev.set()

            try:
                on_fn("dialog", _on_dialog)
            except Exception:
                self._dialog_listener_pages.discard(pg)

    def _track_paused_dialog_task(self, pg: Any, task: asyncio.Task) -> None:
        def _swallow_exc(t: asyncio.Task) -> None:
            try:
                if not t.cancelled():
                    t.exception()
            except Exception:
                pass

        task.add_done_callback(_swallow_exc)
        self._dialog_paused_tasks.setdefault(pg, []).append(task)

    async def _settle_paused_dialog_tasks(self, pg: Any, *, timeout: float = 0.5) -> None:
        tasks = self._dialog_paused_tasks.pop(pg, None)
        if not tasks:
            return
        pending = [t for t in tasks if not t.done()]
        if pending:
            done, still = await asyncio.wait(pending, timeout=timeout)
            for t in done:
                try:
                    t.result()
                except Exception:
                    pass
            for t in still:
                t.cancel()

    async def _await_with_dialog_guard(self, page: Any, coro) -> tuple[bool, Any]:
        """Await a Playwright action without deadlocking if the page opens a blocking JS dialog."""
        ev = self._dialog_events.get(page)
        if ev is None:
            ev = asyncio.Event()
            self._dialog_events[page] = ev
        ev.clear()

        action_task = asyncio.create_task(coro)
        dialog_wait_task = asyncio.create_task(ev.wait())
        try:
            done, _ = await asyncio.wait(
                {action_task, dialog_wait_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if dialog_wait_task in done and page in self._pending_dialogs:
                if not action_task.done():
                    await asyncio.wait({action_task}, timeout=0.05)
                if not action_task.done():
                    self._track_paused_dialog_task(page, action_task)
                else:
                    try:
                        action_task.result()
                    except Exception:
                        pass
                return True, self._pending_dialog_payload(page)

            dialog_wait_task.cancel()
            try:
                await dialog_wait_task
            except asyncio.CancelledError:
                pass
            res = await action_task
            return (page in self._pending_dialogs), res
        except BaseException:
            dialog_wait_task.cancel()
            if not action_task.done():
                action_task.cancel()
            raise

    async def _dismiss_stale_dialog_for_navigation(self, page: Any) -> dict[str, Any] | None:
        entry = self._pending_dialogs.pop(page, None)
        if not entry:
            return None
        ev = self._dialog_events.get(page)
        if ev is not None:
            ev.clear()
        dlg = entry.get("dialog")
        dismiss_fn = getattr(dlg, "dismiss", None)
        if callable(dismiss_fn):
            try:
                await asyncio.wait_for(dismiss_fn(), timeout=2.0)
            except Exception:
                pass
        await self._settle_paused_dialog_tasks(page, timeout=0.35)
        return {"type": entry.get("type") or "alert", "message": entry.get("message") or ""}

    @staticmethod
    async def _safe_dispose_elem(elem: Any, *, dialog_pending: bool = False) -> None:
        if elem is None:
            return
        disp = getattr(elem, "dispose", None)
        if not callable(disp):
            return
        try:
            await asyncio.wait_for(disp(), timeout=0.3 if dialog_pending else 2.0)
        except Exception:
            pass

    async def _close_crashed_page(self, pg: Any) -> None:
        if pg is None:
            return
        self._mark_page_crashed(pg)
        close_fn = getattr(pg, "close", None)
        if callable(close_fn):
            try:
                await asyncio.wait_for(close_fn(), timeout=2.0)
            except Exception:
                pass

    async def _create_fresh_page(self) -> Any:
        pg = await self._context.new_page()
        self._attach_page_listeners(pg)
        self._active_page = pg
        return pg

    async def _goto_with_crash_recovery(
        self,
        page: Any,
        url: str,
        *,
        wait_until: str = "domcontentloaded",
        timeout_ms: int = 30_000,
        action: str = "open",
    ) -> tuple[Any, bool]:
        try:
            await page.goto(url, wait_until=wait_until, timeout=timeout_ms)
            return page, False
        except Exception as err:
            if not (_is_page_crashed_error(err) or _is_page_target_closed_error(err)):
                raise
            self._log_crash_event(f"{action}:goto_retry", err)
            await self._close_crashed_page(page)
            if not self.connected or self._context is None:
                await self._ensure_connected()
            fresh_page = await self._create_fresh_page()
            await fresh_page.goto(url, wait_until=wait_until, timeout=timeout_ms)
            return fresh_page, True

    async def _connect_over_cdp_once(self, timeout_ms: int) -> None:
        await self._reset_connection()
        from playwright.async_api import async_playwright

        self._playwright = await async_playwright().start()
        try:
            self._browser = await self._playwright.chromium.connect_over_cdp(self.cdp_url, timeout=timeout_ms)
        except Exception:
            await self._reset_connection()
            raise

    async def _ensure_connected(self):
        if self.connected and self._context is not None:
            return
        timeout_ms = _resolve_cdp_connect_timeout_ms()
        self._last_cdp_recovery = None
        try:
            await self._connect_over_cdp_once(timeout_ms)
        except Exception as first_err:
            if not _is_cdp_connect_timeout_error(first_err):
                raise
            # Phase A: non-destructively abort stuck pending loads / modal dialogs on wedged tabs.
            rec_a = await recover_stuck_cdp_targets(self.cdp_url, close_if_still_stuck=False)
            self._last_cdp_recovery = rec_a
            connected_after_a = False
            if rec_a.get("acted"):
                await asyncio.sleep(0.25)
                try:
                    await self._connect_over_cdp_once(timeout_ms)
                    connected_after_a = True
                except Exception as second_err:
                    if not _is_cdp_connect_timeout_error(second_err):
                        raise
            if not connected_after_a:
                # Phase B: surgically close ONLY targets still wedged after Page.stopLoading.
                rec_b = await recover_stuck_cdp_targets(self.cdp_url, close_if_still_stuck=True)
                if rec_b.get("acted"):
                    self._last_cdp_recovery = {
                        "stopped": rec_a.get("stopped") or [],
                        "closed": rec_b.get("closed") or [],
                        "phase": "close",
                    }
                    await asyncio.sleep(0.25)
                    await self._connect_over_cdp_once(timeout_ms)
                else:
                    raise first_err

        contexts = self._browser.contexts
        self._context = contexts[0] if contexts else await self._browser.new_context(viewport={"width": self.width, "height": self.height})
        ctx_on = getattr(self._context, "on", None)
        if callable(ctx_on):
            try:
                ctx_on("page", lambda pg: self._attach_page_listeners(pg))
            except Exception:
                pass
        for pg in getattr(self._context, "pages", []) or []:
            self._attach_page_listeners(pg)

    def _valid_pages(self) -> list[Any]:
        if self._context is None:
            return []
        pages = []
        for pg in self._context.pages:
            try:
                if pg.is_closed():
                    self._crash_listener_pages.discard(pg)
                    self._dialog_listener_pages.discard(pg)
                    self._frame_ref_maps.pop(pg, None)
                    self._clear_page_dialog_state(pg)
                    continue
                if pg in self._crashed_pages:
                    self._frame_ref_maps.pop(pg, None)
                    self._clear_page_dialog_state(pg)
                    continue
                self._attach_page_listeners(pg)
                if str(pg.url or "").startswith("devtools://"):
                    continue
                pages.append(pg)
            except Exception:
                continue
        return pages

    async def _probe_page_state(self, pg: Any) -> tuple[bool, bool]:
        """Return (visible, focused) for a page without raising."""
        try:
            state = await asyncio.wait_for(
                pg.evaluate(
                    "() => ({ visible: document.visibilityState === 'visible', "
                    "focused: document.visibilityState === 'visible' && document.hasFocus() })"
                ),
                timeout=1.5,
            )
            if isinstance(state, dict):
                return bool(state.get("visible")), bool(state.get("focused"))
        except Exception:
            pass
        return False, False

    async def _get_x11_active_window_title(self) -> str:
        """Best-effort query of the active X11 window title for multi-window disambiguation."""
        env = dict(os.environ)
        if self.display:
            env["DISPLAY"] = self.display
        try:
            proc = await asyncio.create_subprocess_exec(
                "xdotool",
                "getactivewindow",
                "getwindowname",
                env=env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError:
            return ""
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=1.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
            return ""
        if (proc.returncode or 0) != 0:
            return ""
        return stdout.decode("utf-8", "replace").strip()

    async def _match_page_by_window_title(self, pages: list[Any], win_title: str) -> Any | None:
        raw_win = str(win_title or "").strip()
        if not raw_win:
            return None
        clean_win = re.sub(
            r"\s*[-–—]\s*(?:Google Chrome|Chromium)(?:\s*\([^)]*\))?\s*$",
            "",
            raw_win,
            flags=re.I,
        ).strip()
        win_clean_low = clean_win.lower()
        win_raw_low = raw_win.lower()
        best_page = None
        best_rank: tuple[int, int] = (0, 0)
        for pg in pages:
            try:
                t = (await asyncio.wait_for(pg.title(), timeout=1.5) or "").strip()
            except Exception:
                t = ""
            t_low = t.lower()
            if not t_low:
                continue
            rank = (0, 0)
            if win_clean_low and t_low == win_clean_low:
                rank = (3, len(t_low))
            elif win_clean_low and (t_low in win_clean_low or win_clean_low in t_low):
                rank = (2, min(len(t_low), len(win_clean_low)))
            elif t_low in win_raw_low:
                rank = (1, len(t_low))
            if rank > best_rank:
                best_rank = rank
                best_page = pg
        return best_page

    async def _get_active_page(self, *, observe_current: bool = False):
        await self._ensure_connected()
        pages = self._valid_pages()
        if not pages:
            return await self._create_fresh_page()

        current = self._active_page if self._active_page in pages else None
        if observe_current and len(pages) > 1:
            cur_visible = False
            if current is not None:
                cur_visible, cur_focused = await self._probe_page_state(current)
                if cur_focused:
                    return current

            other_visible: list[Any] = []
            for pg in reversed(pages):
                if pg is current:
                    continue
                visible, focused = await self._probe_page_state(pg)
                if focused:
                    self._active_page = pg
                    return pg
                if visible:
                    other_visible.append(pg)

            # When no tab holds document focus (e.g. overlapping Chrome windows or non-browser X11 focus),
            # preserve self._active_page as long as it is still visible instead of letting a higher-index
            # background window tab hijack it.
            if current is not None and cur_visible:
                return current

            if len(other_visible) == 1:
                self._active_page = other_visible[0]
                return other_visible[0]
            if len(other_visible) > 1:
                win_title = await self._get_x11_active_window_title()
                matched = await self._match_page_by_window_title(other_visible, win_title)
                chosen = matched or other_visible[0]
                self._active_page = chosen
                return chosen

        if current is not None:
            return current
        self._active_page = pages[-1]
        return self._active_page

    async def _collect_tabs_info(
        self, active_page: Any, pages: list[Any] | None = None,
    ) -> tuple[list[str], list[dict[str, Any]], int]:
        if pages is None:
            pages = self._valid_pages()
        tab_strings: list[str] = []
        tab_details: list[dict[str, Any]] = []
        active_idx = 0

        async def read_title(pg):
            if pg not in self._pending_dialogs:
                try:
                    return await asyncio.wait_for(pg.title(), timeout=2.0)
                except Exception:
                    pass
            return ""

        titles = await asyncio.gather(*(read_title(pg) for pg in pages))
        for idx, (pg, title) in enumerate(zip(pages, titles)):
            is_active = pg is active_page
            if is_active:
                active_idx = idx
            url = pg.url or ""
            mark = "*" if is_active else ""
            label = f"{idx}{mark}: {url}" + (f" — {title}" if title else "")
            tab_strings.append(label)
            detail = {"index": idx, "active": is_active, "url": url, "title": title}
            if pg in self._opened_from:
                detail["newFrom"] = self._opened_from[pg]
            tab_details.append(detail)
        return tab_strings, tab_details, active_idx

    @staticmethod
    def _is_frame_detached(frame: Any) -> bool:
        fn = getattr(frame, "is_detached", None)
        if not callable(fn):
            return False
        try:
            return bool(fn())
        except Exception:
            return True

    async def _get_frame_viewport_box(self, frame: Any, main_frame: Any) -> dict[str, float] | None:
        """Compute an iframe's top-level viewport offset & size, supporting multi-level nesting.

        Returns None if the frame or any ancestor iframe is detached, hidden, or <2px.
        """
        chain: list[Any] = []
        seen: set[Any] = set()
        cur = frame
        while cur is not None and cur is not main_frame and cur not in seen and len(chain) < 8:
            seen.add(cur)
            if self._is_frame_detached(cur):
                return None
            chain.append(cur)
            cur = getattr(cur, "parent_frame", None)
        if not chain:
            return None

        entries: list[tuple[dict[str, float], str]] = []

        for fr in chain:
            fe_fn = getattr(fr, "frame_element", None)
            if not callable(fe_fn):
                return None
            fe = None
            try:
                fe = await asyncio.wait_for(fe_fn(), timeout=CHILD_FRAME_EVAL_TIMEOUT_S)
                if fe is None:
                    return None
                eval_fn = getattr(fe, "evaluate", None)
                got_box = None
                eval_errored = False
                if callable(eval_fn):
                    try:
                        res = await asyncio.wait_for(eval_fn(FRAME_LOCAL_RECT_JS), timeout=CHILD_FRAME_EVAL_TIMEOUT_S)
                        if res is None:
                            return None
                        if isinstance(res, dict):
                            fx = _finite_number(res.get("x"))
                            fy = _finite_number(res.get("y"))
                            fw = _finite_number(res.get("width"))
                            fh = _finite_number(res.get("height"))
                            if None not in (fx, fy, fw, fh) and fw >= 2.0 and fh >= 2.0:
                                got_box = {"x": fx, "y": fy, "width": fw, "height": fh}
                                entries.append((got_box, "eval"))
                    except Exception:
                        eval_errored = True
                        got_box = None

                if got_box is None:
                    bb_fn = getattr(fe, "bounding_box", None)
                    if not callable(bb_fn):
                        return None
                    box = await asyncio.wait_for(bb_fn(), timeout=CHILD_FRAME_EVAL_TIMEOUT_S)
                    if not isinstance(box, dict):
                        return None
                    bx = _finite_number(box.get("x"))
                    by = _finite_number(box.get("y"))
                    bw = _finite_number(box.get("width"))
                    bh = _finite_number(box.get("height"))
                    if None in (bx, by, bw, bh) or bw < 2.0 or bh < 2.0:
                        return None
                    entries.append(
                        (
                            {"x": bx, "y": by, "width": bw, "height": bh},
                            "bb_after_eval_err" if eval_errored else "bb_only",
                        )
                    )
            except Exception:
                return None
            finally:
                if fe is not None:
                    disp_fn = getattr(fe, "dispose", None)
                    if callable(disp_fn):
                        try:
                            await disp_fn()
                        except Exception:
                            pass

        if len(entries) != len(chain):
            return None

        # If the leaf frame had Playwright's ElementHandle.evaluate and fell back to bounding_box()
        # after an error, Playwright's bounding_box() already returns top-level viewport coordinates.
        if entries[0][1] == "bb_after_eval_err" and len(chain) > 1:
            inner = entries[0][0]
            return {"x": inner["x"], "y": inner["y"], "width": inner["width"], "height": inner["height"]}

        total_x = sum(b["x"] for b, _ in entries)
        total_y = sum(b["y"] for b, _ in entries)
        return {
            "x": total_x,
            "y": total_y,
            "width": entries[0][0]["width"],
            "height": entries[0][0]["height"],
        }

    async def _iter_visible_child_frames(self, page: Any) -> list[tuple[Any, dict[str, float]]]:
        raw_frames = getattr(page, "frames", None)
        if not raw_frames:
            return []
        main_frame = getattr(page, "main_frame", None)
        visible: list[tuple[Any, dict[str, float]]] = []
        for frame in raw_frames:
            if len(visible) >= MAX_CHILD_FRAMES:
                break
            if frame is None or frame is main_frame or frame is page:
                continue
            if self._is_frame_detached(frame):
                continue
            try:
                fbox = await asyncio.wait_for(
                    self._get_frame_viewport_box(frame, main_frame),
                    timeout=CHILD_FRAME_EVAL_TIMEOUT_S,
                )
            except Exception:
                continue
            if fbox is None:
                continue
            visible.append((frame, fbox))
        return visible

    async def _collect_page_snapshot(
        self,
        page: Any,
        *,
        max_items: int = 220,
        scope: str = "full_page",
        root: Any = None,
    ) -> dict[str, Any]:
        """Collect interactive elements across main frame and visible child iframes with zero DOM mutation."""
        norm_scope = str(scope or "full_page").strip().lower()
        if norm_scope == "full":
            norm_scope = "full_page"
        if norm_scope not in SNAPSHOT_ALLOWED_SCOPES:
            raise ValueError(f"Invalid snapshot scope '{scope}'. Use 'full_page', 'viewport' or 'subtree'.")
        vp_only = norm_scope == "viewport"

        eval_arg: Any = {"maxItems": max_items, "viewportOnly": True} if vp_only else max_items
        main_target = getattr(page, "main_frame", None) or page
        target_frame = main_target
        if norm_scope == "subtree":
            if type(root) is int:
                target = {"ref": root}
            elif isinstance(root, str) and root.strip():
                target = _parse_target({"target": root})
            else:
                raise ValueError("snapshot scope='subtree' requires a root ref or selector.")
            elem, _, target_frame = await self._resolve_element_handle(page, target)
            try:
                child = await elem.content_frame()
                if child is not None:
                    target_frame = child
                    collected = await child.evaluate(SNAPSHOT_COLLECTOR_JS, max_items)
                else:
                    collected = await target_frame.evaluate(SNAPSHOT_COLLECTOR_JS, {"root": elem, "maxItems": max_items})
            finally:
                await self._safe_dispose_elem(elem)
        else:
            collected = await page.evaluate(SNAPSHOT_COLLECTOR_JS, eval_arg)
        if not isinstance(collected, dict):
            return {"epoch": 0, "viewport": {"width": self.width, "height": self.height}, "elements": [], "excerpt": ""}

        raw_main_elements = list(collected.get("elements") or [])
        viewport = collected.get("viewport") or {"width": self.width, "height": self.height}
        vp_w = float(_finite_number(viewport.get("width")) or self.width)
        vp_h = float(_finite_number(viewport.get("height")) or self.height)
        refs = self._frame_ref_maps.get(page)
        if refs is None or (target_frame is main_target and main_target in refs.documents
                            and refs.documents[main_target] != collected.get("documentId", "")):
            refs = self._frame_ref_maps[page] = _PageRefs(self._next_global_ref)
        for frame in list(refs.documents):
            if self._is_frame_detached(frame):
                refs.drop_frame(frame)
        refs.sync(target_frame, collected)
        frame_box = None
        if target_frame is not main_target:
            frame_box = await self._get_frame_viewport_box(target_frame, main_target)
            if not frame_box:
                raise ValueError("Subtree frame is detached or hidden.")
        combined_elements: list[dict[str, Any]] = []
        for item in raw_main_elements:
            if not isinstance(item, dict) or item.get("ref") is None:
                continue
            if vp_only and item.get("inViewport") is not True:
                continue
            try:
                local_rid = int(item["ref"])
            except Exception:
                continue
            if frame_box:
                rect = item["rect"]
                rect["x"] += round(frame_box["x"])
                rect["y"] += round(frame_box["y"])
                item["frameIndex"] = page.frames.index(target_frame)
            combined_elements.append({**item, "ref": refs.register(target_frame, local_rid)})

        main_excerpt = str(collected.get("excerpt") or "").strip()
        extra_excerpts: list[str] = []

        if norm_scope != "subtree" and len(combined_elements) < max_items:
            child_frames = await self._iter_visible_child_frames(page)
            for frame_idx, (frame, fbox) in enumerate(child_frames, start=1):
                if len(combined_elements) >= max_items:
                    break
                fx = fbox["x"]
                fy = fbox["y"]
                fw = fbox["width"]
                fh = fbox["height"]
                if vp_only and ((fx + fw) < 0 or fx > vp_w or (fy + fh) < 0 or fy > vp_h):
                    continue
                remaining = max_items - len(combined_elements)
                child_limit = min(max(remaining, 10), 120)
                child_arg: Any = {"maxItems": child_limit, "viewportOnly": True} if vp_only else child_limit
                try:
                    child_data = await asyncio.wait_for(
                        frame.evaluate(SNAPSHOT_COLLECTOR_JS, child_arg),
                        timeout=CHILD_FRAME_EVAL_TIMEOUT_S,
                    )
                except Exception:
                    continue
                if not isinstance(child_data, dict):
                    continue

                refs.sync(frame, child_data)
                frame_url_summary = _format_frame_url_summary(getattr(frame, "url", ""))

                for raw_el in child_data.get("elements") or []:
                    if len(combined_elements) >= max_items:
                        break
                    if not isinstance(raw_el, dict) or raw_el.get("ref") is None:
                        continue
                    try:
                        local_ref = int(raw_el["ref"])
                    except Exception:
                        continue
                    r = raw_el.get("rect") or {}
                    ex = float(_finite_number(r.get("x")) or 0.0)
                    ey = float(_finite_number(r.get("y")) or 0.0)
                    ew = float(_finite_number(r.get("w")) or 0.0)
                    eh = float(_finite_number(r.get("h")) or 0.0)
                    top_x = int(round(ex + fx))
                    top_y = int(round(ey + fy))
                    top_w = int(round(ew))
                    top_h = int(round(eh))

                    in_frame_clip = (
                        (ex + ew) >= 0 and ex <= fw and (ey + eh) >= 0 and ey <= fh
                    )
                    in_top_vp = (
                        in_frame_clip
                        and (top_x + top_w) >= 0
                        and top_x <= vp_w
                        and (top_y + top_h) >= 0
                        and top_y <= vp_h
                    )
                    if vp_only and not in_top_vp:
                        continue

                    translated = {
                        **raw_el,
                        "ref": refs.register(frame, local_ref),
                        "rect": {"x": top_x, "y": top_y, "w": top_w, "h": top_h},
                        "inViewport": in_top_vp,
                        "frameIndex": frame_idx,
                    }
                    if frame_url_summary:
                        translated["frameUrl"] = frame_url_summary
                    combined_elements.append(translated)

                child_excerpt = str(child_data.get("excerpt") or "").strip()
                if child_excerpt:
                    extra_excerpts.append(child_excerpt[:600])

        full_excerpt = main_excerpt
        if extra_excerpts and len(full_excerpt) < 3000:
            joined_extra = "\n".join(extra_excerpts)
            full_excerpt = (f"{full_excerpt}\n{joined_extra}" if full_excerpt else joined_extra)[:3000]

        return {
            **collected,
            "scope": norm_scope,
            "elements": combined_elements,
            "excerpt": full_excerpt,
        }

    async def _collect_compact_context(self, page: Any) -> dict[str, Any] | None:
        """Collect bounded visible excerpt + viewport-prioritized compact interactive refs (incl. iframes).

        Reuses SNAPSHOT_COLLECTOR_JS so window.__cdRefMap stays synchronized for immediate
        follow-up click/fill/type by ref. Never raises on timeout or transient navigation.
        """
        try:
            collected = await asyncio.wait_for(
                self._collect_page_snapshot(page, max_items=400),
                timeout=CONTEXT_COLLECT_TIMEOUT_S,
            )
        except Exception:
            return None
        if not isinstance(collected, dict):
            return None

        raw_elems = collected.get("elements")
        compact_elems: list[dict[str, Any]] = []
        if isinstance(raw_elems, list):
            candidates = (e for e in raw_elems if isinstance(e, dict) and e.get("ref") is not None)
            for item in sorted(candidates, key=_context_priority)[:CONTEXT_MAX_ELEMENTS]:
                entry: dict[str, Any] = {}
                for k in ("ref", "tag", "type", "name", "value", "href", "frameIndex"):
                    v = item.get(k)
                    if v is not None and v != "":
                        entry[k] = v
                compact_elems.append(entry)

        raw_excerpt = str(collected.get("excerpt") or "").strip()
        excerpt = raw_excerpt[:CONTEXT_MAX_EXCERPT_CHARS]
        return {"excerpt": excerpt, "elements": compact_elems}

    async def _page_meta(self, page: Any, *, new_pages=()) -> dict[str, Any]:
        pages = self._valid_pages()
        tabs, details, active_idx = await self._collect_tabs_info(page, pages)
        meta = {
            "url": page.url or "",
            "title": details[active_idx]["title"] if details else "",
            "tabs": tabs,
            "tabDetails": details,
            "activeIndex": active_idx,
        }
        if len(details) > 1 or new_pages:
            # Retain the active page and most recent tabs even for long-lived sessions.
            recent = [i for i in range(len(details)) if i != active_idx][-7:]
            indexes = sorted([active_idx, *recent])
            meta["tabsSummary"] = [
                {**details[i], "title": details[i]["title"][:80], "url": details[i]["url"][:180]}
                for i in indexes
            ]
        if new_pages:
            meta["popups"] = [
                {k: info[k] for k in ("index", "url", "title", "newFrom")}
                for pg, info in zip(pages, details) if pg in new_pages and "newFrom" in info
            ]
        return meta

    async def _type_keys(self, page, elem, text, should_clear, control_check, revision):
        # Keyboard.type uses insertText for characters outside the US keyboard
        # layout, skipping keydown/keyup. Chromium CDP emits trusted events for
        # these too, so IME-style station pickers can update on every keyup.
        cdp = None
        if not text.isascii():
            if hasattr(self._context, "new_cdp_session"):
                cdp = await self._context.new_cdp_session(page)
            elif elem and should_clear:
                return await elem.fill(text, timeout=10_000)
            else:
                return await page.keyboard.type(text, delay=20)
        try:
            for char in text:
                if control_check is not None:
                    await control_check(revision)
                if char.isascii():
                    await page.keyboard.type(char, delay=20)
                else:
                    await cdp.send("Input.dispatchKeyEvent", {"type": "keyDown", "key": char, "text": char})
                    await asyncio.sleep(0.02)
                    await cdp.send("Input.dispatchKeyEvent", {"type": "keyUp", "key": char})
        finally:
            if cdp:
                await cdp.detach()

    async def _save_download(self, download) -> dict[str, str]:
        suggested = download.suggested_filename
        name = re.sub(r"[^\w.-]", "_", suggested.replace("\\", "/").split("/")[-1]).strip(".") or "download"
        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        if self.downloads_dir.is_symlink():
            raise ValueError("Cannot save to a symlinked downloads directory.")
        path = self.downloads_dir / f"{secrets.token_hex(8)}-{name[-56:]}"
        await download.save_as(str(path))
        return {"path": str(path), "suggestedFilename": suggested, "url": download.url}

    @staticmethod
    def _role_locator_kwargs(args: dict[str, Any]) -> tuple[str, dict[str, Any], str]:
        role_name = str(args.get("role") or "").strip().lower()
        aria_name = args.get("name")
        exact = _parse_bool_flag(args.get("exact"), False)
        kwargs: dict[str, Any] = {}
        if aria_name is not None and str(aria_name).strip() != "":
            kwargs["name"] = str(aria_name)
            kwargs["exact"] = exact
        desc = f'role:{role_name}[name="{kwargs["name"]}"]' if "name" in kwargs else f"role:{role_name}"
        return role_name, kwargs, desc

    def _locator_spec(self, args):
        def pick(loc):
            return loc.nth(args["_nth"]) if "_nth" in args else loc.first

        if args.get("selector"):
            sel = str(args["selector"])
            return lambda fr: pick(fr.locator(sel)), f"selector:{sel}", "attached"
        if args.get("role"):
            role, kwargs, desc = self._role_locator_kwargs(args)
            return lambda fr: pick(fr.get_by_role(role, **kwargs)), desc, "visible"
        text = str(args["text"])
        exact = _parse_bool_flag(args.get("exact"), False)
        return lambda fr: pick(fr.get_by_text(text, exact=exact)), f"text:{text}", "visible"

    async def _wait_for_ref_state(
        self,
        page: Any,
        ref_id: int,
        state: str,
        timeout_s: float,
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
    ) -> None:
        deadline = time.monotonic() + timeout_s
        while True:
            if control_check is not None:
                await control_check(revision)
            refs = self._frame_ref_maps.get(page)
            mapped = refs.by_id.get(ref_id) if refs else None
            if mapped is None or self._is_frame_detached(mapped[0]):
                is_vis = False
            else:
                target_frame, local_ref_id, document_id = mapped
                try:
                    is_vis = bool(
                        await asyncio.wait_for(
                            target_frame.evaluate(REF_VISIBILITY_CHECK_JS, [local_ref_id, document_id]),
                            timeout=min(1.0, max(0.1, deadline - time.monotonic())),
                        )
                    )
                except Exception:
                    is_vis = False

            if (state == "visible" and is_vis) or (state == "hidden" and not is_vis):
                return
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(
                    f"Timeout {int(timeout_s * 1000)}ms exceeded waiting for ref {ref_id} to become {state}."
                )
            await asyncio.sleep(min(0.06, rem))

    async def _wait_for_locator_state(
        self,
        page: Any,
        *,
        make_locator: Callable[[Any], Any],
        desc: str,
        state: str,
        timeout_ms: int,
    ) -> tuple[Any, Any]:
        """Use one deadline, preferring the main document before visible child frames."""
        deadline = time.monotonic() + timeout_ms / 1000
        main = getattr(page, "main_frame", None) or page
        loc = make_locator(page)
        has_frames = len(getattr(page, "frames", None) or []) > 1
        if not has_frames or state == "hidden":
            await loc.wait_for(state=state, timeout=timeout_ms)
            if not has_frames:
                return loc, main
        else:
            try:
                await loc.wait_for(state=state, timeout=min(timeout_ms, 80))
                return loc, main
            except Exception as err:
                if "timeout" not in str(err).lower():
                    raise

        # Hidden means absent everywhere. For a positive match, revisit all
        # visible frames so late-loading controls can still satisfy the wait.
        remaining = deadline - time.monotonic()
        if remaining > 0:
            try:
                children = await asyncio.wait_for(self._iter_visible_child_frames(page), timeout=remaining)
            except asyncio.TimeoutError:
                children = []
            candidates = [(make_locator(frame), frame) for frame, _ in children]
            if state != "hidden":
                candidates.append((loc, main))
            while time.monotonic() < deadline:
                for candidate, frame in candidates:
                    if self._is_frame_detached(frame):
                        continue
                    remaining_ms = int((deadline - time.monotonic()) * 1000)
                    if remaining_ms <= 0:
                        break
                    budget = remaining_ms if state == "hidden" or not children else min(100, remaining_ms)
                    try:
                        await candidate.wait_for(state=state, timeout=budget)
                    except Exception as err:
                        if self._is_frame_detached(frame):
                            continue
                        if "timeout" not in str(err).lower():
                            raise
                        if state == "hidden":
                            raise
                        continue
                    if state != "hidden":
                        return candidate, frame
                else:
                    if state == "hidden":
                        return loc, main
                    continue
                break
        raise TimeoutError(f"Timeout {timeout_ms}ms exceeded waiting for {desc} to become {state}.")

    async def _wait_for_url(
        self,
        page: Any,
        target_url: str,
        timeout_s: float,
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
    ) -> None:
        needle = str(target_url or "").strip()
        if not needle:
            return
        deadline = time.monotonic() + timeout_s
        while True:
            if control_check is not None:
                await control_check(revision)
            cur = str(page.url or "")
            if needle in cur or cur.startswith(needle):
                return
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(
                    f"Timeout {int(timeout_s * 1000)}ms exceeded waiting for URL matching '{needle}' (current: '{cur}')."
                )
            await asyncio.sleep(min(0.06, rem))

    async def _resolve_element_handle(self, page: Any, args: dict[str, Any]):
        """Resolve an ElementHandle via cross-frame __cdRefMap ref, CSS selector, or visible text."""
        timeout_ms = _timeout_ms(args, 3500)
        main_frame = getattr(page, "main_frame", None) or page

        if args.get("ref") is not None:
            ref_id = int(args["ref"])
            refs = self._frame_ref_maps.get(page)
            mapped = refs.by_id.get(ref_id) if refs else None
            missing = f"Element ref #{ref_id} not found on current page. Run snapshot again."
            if mapped is None:
                raise ValueError(missing)
            target_frame, local_ref_id, document_id = mapped
            if self._is_frame_detached(target_frame):
                raise ValueError(f"Element ref #{ref_id} belongs to a detached iframe. Run snapshot again.")

            handle = await target_frame.evaluate_handle(
                """([id, documentId]) => {
                  const registry = window.__cdRefMap;
                  const el = registry?.documentId === documentId && registry.byId.get(id);
                  return el?.isConnected && el.ownerDocument === document ? el : null;
                }""",
                [local_ref_id, document_id],
            )
            elem = handle.as_element()
            if elem is None:
                await handle.dispose()
                raise ValueError(missing)
            return elem, f"ref:{ref_id}", target_frame

        if not any(args.get(k) for k in ("selector", "role", "text")):
            return None, "", main_frame
        make_locator, desc, state = self._locator_spec(args)
        try:
            loc, frame = await self._wait_for_locator_state(
                page, make_locator=make_locator, desc=desc, state=state, timeout_ms=timeout_ms,
            )
            return await asyncio.wait_for(loc.element_handle(), timeout=timeout_ms / 1000), desc, frame
        except Exception as err:
            if "timeout" not in str(err).lower() and not isinstance(err, TimeoutError):
                raise
            raise TimeoutError(
                f"Locator.wait_for: Timeout {timeout_ms}ms exceeded waiting for {desc}. "
                "Call browser(action='snapshot') first to inspect the current page and get real element ref numbers."
            ) from err

    @staticmethod
    async def _describe_target(target: Any, locator: str, expression: str = TARGET_DESCRIPTION_JS) -> str:
        # Read the label before clicking (which may navigate), never the input value.
        try:
            label = await asyncio.wait_for(target.evaluate(expression), timeout=OVERLAY_PROBE_TIMEOUT_S)
            if isinstance(label, str) and label:
                return f"{locator} {label}"
        except Exception:
            pass
        return locator

    async def _compute_element_overlay(
        self,
        elem: Any,
        *,
        page: Any = None,
        frame: Any = None,
    ) -> dict[str, Any] | None:
        """Best-effort element center & box in X11 desktop coordinates (supports cross-origin iframes); never raises."""
        try:
            raw = await asyncio.wait_for(elem.evaluate(ELEMENT_OVERLAY_PROBE_JS), timeout=OVERLAY_PROBE_TIMEOUT_S)
        except Exception:
            raw = None
        if isinstance(raw, dict):
            return _map_viewport_rect_to_desktop(
                raw.get("rect"),
                raw.get("window"),
                desktop_width=self.width,
                desktop_height=self.height,
            )

        # Cross-origin iframe fallback: combine frame viewport offset + local rect with top-level window metrics.
        if page is None:
            return None
        try:
            rect: dict[str, Any] | None = None
            main_frame = getattr(page, "main_frame", None)
            if frame is not None and frame is not main_frame and frame is not page:
                local_rect = await asyncio.wait_for(
                    elem.evaluate(ELEMENT_LOCAL_RECT_JS),
                    timeout=OVERLAY_PROBE_TIMEOUT_S,
                )
                frame_box = await asyncio.wait_for(
                    self._get_frame_viewport_box(frame, main_frame),
                    timeout=OVERLAY_PROBE_TIMEOUT_S,
                )
                if isinstance(local_rect, dict) and isinstance(frame_box, dict):
                    lx = _finite_number(local_rect.get("x"))
                    ly = _finite_number(local_rect.get("y"))
                    lw = _finite_number(local_rect.get("width"))
                    lh = _finite_number(local_rect.get("height"))
                    if None not in (lx, ly, lw, lh):
                        rect = {
                            "x": lx + frame_box["x"],
                            "y": ly + frame_box["y"],
                            "width": lw,
                            "height": lh,
                        }
            if rect is None:
                bb_fn = getattr(elem, "bounding_box", None)
                if callable(bb_fn):
                    bb = await asyncio.wait_for(bb_fn(), timeout=OVERLAY_PROBE_TIMEOUT_S)
                    if isinstance(bb, dict):
                        rect = bb
            if rect is None:
                return None
            metrics = await asyncio.wait_for(page.evaluate(WINDOW_METRICS_JS), timeout=OVERLAY_PROBE_TIMEOUT_S)
            return _map_viewport_rect_to_desktop(
                rect,
                metrics,
                desktop_width=self.width,
                desktop_height=self.height,
            )
        except Exception:
            return None

    async def _compute_viewport_point_overlay(self, page: Any, x: float, y: float) -> dict[str, Any] | None:
        """Best-effort viewport point in X11 desktop coordinates; never raises."""
        try:
            metrics = await asyncio.wait_for(page.evaluate(WINDOW_METRICS_JS), timeout=OVERLAY_PROBE_TIMEOUT_S)
        except Exception:
            return None
        return _map_viewport_point_to_desktop(
            x,
            y,
            metrics,
            desktop_width=self.width,
            desktop_height=self.height,
        )

    async def _capture_screenshot(self, page: Any, *, full_page: bool = False, custom_path: str | None = None) -> str:
        self.run_dir.mkdir(parents=True, exist_ok=True)
        out_path = (
            Path(custom_path)
            if custom_path
            else (self.run_dir / f"shot-browser-{int(time.time() * 1000)}-{secrets.token_hex(3)}.jpg")
        )
        out_path.parent.mkdir(parents=True, exist_ok=True)
        await page.screenshot(path=str(out_path), type="jpeg", quality=82, full_page=bool(full_page))
        return str(out_path)

    async def _evaluate_js(self, page: Any, script: str) -> Any:
        code = str(script or "").strip()
        if not code:
            return None
        expr_wrapper = (
            "() => {\n"
            f"  const __cdVal = ({code});\n"
            '  return typeof __cdVal === "function" ? __cdVal() : __cdVal;\n'
            "}"
        )
        try:
            return await page.evaluate(expr_wrapper)
        except Exception as first_err:
            # Retry as a statement block when caller passes `const x = ...; return x;`
            if "SyntaxError" in str(first_err) or "Unexpected" in str(first_err):
                return await page.evaluate(f"() => {{\n{code}\n}}")
            raise

    async def dispatch(
        self,
        args: dict[str, Any],
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
    ) -> dict[str, Any]:
        if not isinstance(args, dict):
            return {"exitCode": 1, "result": {"ok": False, "error": "args must be a JSON object."}}

        raw_action = str(args.get("action") or "").strip().lower()
        alias_map = {
            "goto": "open",
            "navigate": "open",
            "visit": "open",
            "eval": "evaluate",
            "list_tabs": "tabs",
            "get_tabs": "tabs",
            "list": "tabs",
        }
        action = alias_map.get(raw_action, raw_action)
        if not action:
            return {"exitCode": 1, "result": {"ok": False, "error": "Missing browser action."}}

        async with self._lock:
            if control_check is not None:
                await control_check(revision)
            try:
                result = await self._run_action(action, args, control_check, revision)
                overlay = result.pop("_overlay", None) if isinstance(result, dict) else None
                resp: dict[str, Any] = {"exitCode": 0, "result": result}
                if overlay is not None:
                    resp["_overlay"] = overlay
                return resp
            except HandoffInterrupted as hi:
                return {
                    "exitCode": HandoffInterrupted.exit_code,
                    "handoff": True,
                    "result": {"ok": False, "handoff": True, "error": str(hi)},
                }
            except _PendingDialogError as pde:
                return {
                    "exitCode": 1,
                    "result": {
                        "ok": False,
                        "action": action,
                        "dialog": pde.dialog_info,
                        "error": str(pde)[:600],
                    },
                }
            except Exception as err:
                msg = str(err)
                if action == "wait" and ("timeout" in msg.lower() or isinstance(err, TimeoutError)):
                    msg = (msg[:350] + " 若元素未出现，请勿猜测选择器死等，请改用 snapshot 检查当前页面"
                           "或检查 tabsSummary 是否打开了新标签页。")
                if action == "click" and "intercepts pointer events" in msg:
                    line = next(line for line in reversed(msg.splitlines()) if "intercepts pointer events" in line)
                    tags = re.findall(r"<[a-zA-Z][^>]*>", line)
                    blocker = " inside ".join(tag[:140] for tag in tags[:2]) or "overlay"
                    msg = (f"Blocked by overlapping element {blocker} (intercepts pointer events). "
                           "Press Escape, select an option inside the popup, or close the overlay first.")
                if _is_page_crashed_error(err):
                    bad_page = self._active_page
                    self._log_crash_event(f"dispatch:{action}", err)
                    if bad_page is not None:
                        await self._close_crashed_page(bad_page)
                    self._active_page = None
                elif "Target closed" in msg or "Connection closed" in msg or "Browser has been closed" in msg:
                    # If CDP transport broke mid-call, reset so next call reconnects cleanly.
                    await self._reset_connection()
                return {
                    "exitCode": 1,
                    "result": {"ok": False, "action": action, "error": msg[:600]},
                }

    async def _run_action(
        self,
        action: str,
        args: dict[str, Any],
        control_check: ControlCheckFn | None,
        revision: int | None,
    ) -> dict[str, Any]:
        if action == "upload":
            _upload_paths(args)  # Reject unsafe input before touching the browser.
        if action in ("fill", "type") and "submit" in args:
            args = {**args, "submit": _parse_bool_flag(args["submit"], False)}
        if action in ("fill", "type") and args.get("value") is None and args.get("content") is None:
            # Historical text-only calls type into the focused field.
            args = dict(args)
            args["value"] = args.pop("text", None)
        if action in ("click", "fill", "type", "press", "hover", "scroll", "select", "upload", "wait"):
            args = _parse_target(args)
        observe_current = bool(args.get("observe_current"))
        page = await self._get_active_page(observe_current=observe_current and action not in ("switch_tab", "new_tab"))
        overlay_hint: dict[str, Any] | None = None
        auto_dismissed_dialog: dict[str, Any] | None = None

        if action in ("open", "reload", "back", "forward", "close_tab") and page in self._pending_dialogs:
            auto_dismissed_dialog = await self._dismiss_stale_dialog_for_navigation(page)
        elif action not in ("dialog", "tabs", "switch_tab", "new_tab", "url", "title", "cookies") and page in self._pending_dialogs:
            pending_info = self._pending_dialog_payload(page) or {"pending": True}
            raise _PendingDialogError(
                f"A JS {pending_info.get('type', 'alert')} dialog is pending on this page; "
                "call browser(action='dialog', accept=true|false) to handle it first.",
                pending_info,
            )

        track_pages = action in ("click", "press") or (action in ("type", "fill") and args.get("submit"))
        if track_pages:
            before_pages = self._valid_pages()

        if action == "open":
            url = _normalize_url(args.get("url") or args.get("target") or "")
            if args.get("new_tab"):
                page = await self._create_fresh_page()
            wait_until = str(args.get("wait_until") or "domcontentloaded")
            timeout_ms = int(args.get("timeout_ms") or 30_000)
            dialog_triggered, goto_res = await self._await_with_dialog_guard(
                page,
                self._goto_with_crash_recovery(
                    page,
                    url,
                    wait_until=wait_until,
                    timeout_ms=timeout_ms,
                    action="open",
                ),
            )
            recovered = False
            if not dialog_triggered and isinstance(goto_res, tuple):
                page, recovered = goto_res
            try:
                await page.bring_to_front()
            except Exception:
                pass
            out = {"ok": True, "action": "open", **(await self._page_meta(page))}
            if recovered:
                out["recoveredFromCrash"] = True

        elif action == "new_tab":
            page = await self._create_fresh_page()
            recovered = False
            if args.get("url"):
                dialog_triggered, goto_res = await self._await_with_dialog_guard(
                    page,
                    self._goto_with_crash_recovery(
                        page,
                        _normalize_url(args["url"]),
                        wait_until="domcontentloaded",
                        timeout_ms=30_000,
                        action="new_tab",
                    ),
                )
                if not dialog_triggered and isinstance(goto_res, tuple):
                    page, recovered = goto_res
            try:
                await page.bring_to_front()
            except Exception:
                pass
            out = {"ok": True, "action": "new_tab", **(await self._page_meta(page))}
            if recovered:
                out["recoveredFromCrash"] = True

        elif action == "snapshot":
            max_items = int(args.get("max_elements") or 220)
            scope = str(args.get("scope") or "full_page").strip().lower()
            collected = await self._collect_page_snapshot(page, max_items=max_items, scope=scope, root=args.get("root"))
            meta = await self._page_meta(page)
            formatted = _format_snapshot_lines(collected, meta["url"], meta["title"])
            out = {
                "ok": True,
                "action": "snapshot",
                "scope": collected.get("scope", scope),
                **meta,
                "epoch": collected.get("epoch"),
                "count": len(collected.get("elements") or []),
                "elements": collected.get("elements") or [],
                "snapshot": formatted,
                "excerpt": collected.get("excerpt", ""),
                "width": self.width,
                "height": self.height,
                "viewport": collected.get("viewport"),
            }

        elif action == "read":
            max_chars = max(500, min(100_000, int(args.get("max_chars") or 24_000)))
            text = await page.evaluate(
                "(limit) => ((document.body && document.body.innerText) || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, limit)",
                max_chars,
            )
            out = {"ok": True, "action": "read", **(await self._page_meta(page)), "text": text}

        elif action == "click":
            self._last_download.pop(page, None)
            click_timeout = _timeout_ms(args, 4000)
            button = str(args.get("button") or "left")
            double = bool(args.get("double"))
            dialog_triggered = False
            if args.get("ref") is not None or args.get("selector") or args.get("role") or args.get("text"):
                elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
                try:
                    await elem.scroll_into_view_if_needed(timeout=click_timeout)
                    target_desc = await self._describe_target(elem, target_desc)
                    overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                    if control_check is not None:
                        await control_check(revision)
                    click_coro = (
                        elem.dblclick(button=button, timeout=click_timeout)
                        if double
                        else elem.click(button=button, timeout=click_timeout)
                    )
                    dialog_triggered, _ = await self._await_with_dialog_guard(page, click_coro)
                finally:
                    await self._safe_dispose_elem(elem, dialog_pending=dialog_triggered or (page in self._pending_dialogs))
            elif args.get("x") is not None and args.get("y") is not None:
                x, y = float(args["x"]), float(args["y"])
                target_desc = await self._describe_target(
                    page, f"coord:{int(x)},{int(y)}", f"() => ({TARGET_DESCRIPTION_JS})(document.elementFromPoint({x},{y}))",
                )
                overlay_hint = await self._compute_viewport_point_overlay(page, x, y)
                mouse_coro = (
                    page.mouse.dblclick(x, y, button=button)
                    if double
                    else page.mouse.click(x, y, button=button)
                )
                dialog_triggered, _ = await self._await_with_dialog_guard(page, mouse_coro)
            else:
                raise ValueError("click requires ref, selector, role, text, or x/y coordinates.")

            out = {"ok": True, "action": "click", "target": target_desc}

        elif action in ("fill", "type"):
            text_val = args.get("value")
            if text_val is None:
                text_val = args.get("content")
            if text_val is None:
                raise ValueError(f"{action} requires a 'value' string.")
            text_val = str(text_val)
            has_target = args.get("ref") is not None or any(args.get(k) for k in ("selector", "role", "text"))
            should_clear = _parse_bool_flag(args.get("clear"), has_target)
            dialog_triggered = False
            elem = None
            try:
                if has_target:
                    elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
                    if control_check is not None:
                        await control_check(revision)
                    await elem.scroll_into_view_if_needed(timeout=5000)
                    target_desc = await self._describe_target(elem, target_desc)
                    overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                else:
                    target_desc = await self._describe_target(
                        page, "focused", f"() => ({TARGET_DESCRIPTION_JS})(document.activeElement)",
                    )
                if control_check is not None:
                    await control_check(revision)
                if elem and action == "fill":
                    if hasattr(elem, "get_attribute") and await elem.get_attribute("readonly") is not None:
                        raise ValueError("Input is readonly. Click the calendar or use evaluate to remove readonly first.")
                    dialog_triggered, _ = await self._await_with_dialog_guard(page, elem.fill(text_val, timeout=10_000))
                else:
                    if elem:
                        dialog_triggered, _ = await self._await_with_dialog_guard(page, elem.click(timeout=4000))
                    if not dialog_triggered:
                        if control_check is not None:
                            await control_check(revision)
                        if should_clear:
                            await page.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
                            await page.keyboard.press("Backspace")
                        typing = self._type_keys(page, elem, text_val, should_clear, control_check, revision)
                        dialog_triggered, _ = await self._await_with_dialog_guard(page, typing)
            finally:
                if elem:
                    await self._safe_dispose_elem(elem, dialog_pending=dialog_triggered or page in self._pending_dialogs)

            if args.get("submit") and not dialog_triggered and page not in self._pending_dialogs:
                await asyncio.sleep(0.15)
                if control_check is not None:
                    await control_check(revision)
                if page not in self._pending_dialogs:
                    await self._await_with_dialog_guard(page, page.keyboard.press("Enter"))
            out = {"ok": True, "action": action, "target": target_desc, "length": len(text_val)}

        elif action == "press":
            key = str(args.get("key") or args.get("keys") or "").strip()
            if not key:
                raise ValueError("press requires a key name (e.g. Enter, Escape).")
            if any(args.get(k) is not None for k in ("ref", "selector", "role", "text")):
                elem, target_desc, _ = await self._resolve_element_handle(page, args)
                if elem is None:
                    raise ValueError("press requires a nonempty target when a locator is supplied.")
                try:
                    async def press_target():
                        await elem.focus()
                        if control_check is not None:
                            await control_check(revision)
                        if not await elem.evaluate("(el) => el.isConnected && el.getRootNode().activeElement === el"):
                            raise ValueError(f"Cannot focus {target_desc} on current page.")
                        await page.keyboard.press(key)

                    await self._await_with_dialog_guard(page, press_target())
                finally:
                    await self._safe_dispose_elem(elem, dialog_pending=page in self._pending_dialogs)
            else:
                await self._await_with_dialog_guard(page, page.keyboard.press(key))
            out = {"ok": True, "action": "press", "key": key}

        elif action == "scroll":
            direction = str(args.get("direction") or "down").lower()
            amount = max(10, min(10_000, int(args.get("amount") or 600)))
            dx, dy = 0, 0
            if direction == "down":
                dy = amount
            elif direction == "up":
                dy = -amount
            elif direction == "right":
                dx = amount
            elif direction == "left":
                dx = -amount
            else:
                raise ValueError(f"Invalid scroll direction: {direction}")

            if args.get("ref") is not None or args.get("selector") or args.get("role") or args.get("text"):
                elem, _, elem_frame = await self._resolve_element_handle(page, args)
                try:
                    overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                    await elem.evaluate("(el, d) => el.scrollBy(d.dx, d.dy)", {"dx": dx, "dy": dy})
                finally:
                    await self._safe_dispose_elem(elem)
            else:
                await page.mouse.wheel(dx, dy)
            out = {"ok": True, "action": "scroll", "direction": direction, "amount": amount, **(await self._page_meta(page))}

        elif action == "hover":
            if args.get("ref") is not None or args.get("selector") or args.get("role") or args.get("text"):
                elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
                try:
                    await elem.scroll_into_view_if_needed(timeout=5000)
                    overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                    await elem.hover(timeout=10_000)
                finally:
                    await self._safe_dispose_elem(elem)
            elif args.get("x") is not None and args.get("y") is not None:
                x, y = float(args["x"]), float(args["y"])
                target_desc = f"coord:{int(x)},{int(y)}"
                overlay_hint = await self._compute_viewport_point_overlay(page, x, y)
                await page.mouse.move(x, y)
            else:
                raise ValueError("hover requires ref, selector, role, text, or x/y.")
            out = {"ok": True, "action": "hover", "target": target_desc, **(await self._page_meta(page))}

        elif action == "select":
            elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
            if elem is None:
                raise ValueError("select requires ref, selector, or role.")
            vals = args.get("values")
            if vals is None and args.get("value") is not None:
                vals = [str(args["value"])]
            if not vals:
                await self._safe_dispose_elem(elem)
                raise ValueError("select requires value or values.")
            try:
                overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                selected = await elem.select_option(vals, timeout=10_000)
            finally:
                await self._safe_dispose_elem(elem)
            out = {"ok": True, "action": "select", "target": target_desc, "selected": selected, **(await self._page_meta(page))}

        elif action == "upload":
            if args.get("ref") is None and not any(args.get(k) for k in ("selector", "role", "text")):
                args = {**args, "selector": 'input[type="file"]', "timeout_ms": 10_000}
            elem, target_desc, elem_frame = await self._resolve_element_handle(page, args)
            try:
                overlay_hint = await self._compute_element_overlay(elem, page=page, frame=elem_frame)
                direct = await elem.evaluate("el => el.tagName === 'INPUT' && el.type === 'file'")
                if control_check is not None:
                    await control_check(revision)
                if direct:
                    paths = _upload_paths(args)
                    await elem.set_input_files(paths)
                else:
                    async with page.expect_file_chooser(timeout=5000) as info:
                        await elem.click(timeout=4000)
                    chooser = await info.value
                    if control_check is not None:
                        await control_check(revision)
                    paths = _upload_paths(args)
                    await chooser.set_files(paths)
            finally:
                await self._safe_dispose_elem(elem)
            out = {"ok": True, "action": "upload", "target": target_desc, "count": len(paths), **(await self._page_meta(page))}

        elif action == "dialog":
            accept = _parse_bool_flag(args.get("accept"), True)
            if _parse_bool_flag(args.get("dismiss"), False):
                accept = False
            prompt_text = args.get("prompt_text")
            if prompt_text is None and args.get("text") is not None:
                prompt_text = args.get("text")

            dlg_page = page if page in self._pending_dialogs else None
            if dlg_page is None:
                for pg in self._valid_pages():
                    if pg in self._pending_dialogs:
                        dlg_page = pg
                        break
            if dlg_page is None and args.get("timeout_seconds"):
                wait_s = max(0.05, min(10.0, float(args["timeout_seconds"])))
                ev = self._dialog_events.setdefault(page, asyncio.Event())
                if page not in self._pending_dialogs:
                    ev.clear()
                    try:
                        await asyncio.wait_for(ev.wait(), timeout=wait_s)
                    except asyncio.TimeoutError:
                        pass
                if page in self._pending_dialogs:
                    dlg_page = page

            if dlg_page is None or dlg_page not in self._pending_dialogs:
                out = {
                    "ok": True,
                    "action": "dialog",
                    "handled": False,
                    "pending": False,
                    "message": "No pending JS dialog.",
                    **(await self._page_meta(page)),
                }
            else:
                entry = self._pending_dialogs.pop(dlg_page)
                ev = self._dialog_events.get(dlg_page)
                if ev is not None:
                    ev.clear()
                dlg = entry["dialog"]
                if accept:
                    if prompt_text is not None:
                        await asyncio.wait_for(dlg.accept(str(prompt_text)), timeout=5.0)
                    else:
                        await asyncio.wait_for(dlg.accept(), timeout=5.0)
                else:
                    await asyncio.wait_for(dlg.dismiss(), timeout=5.0)
                await self._settle_paused_dialog_tasks(dlg_page, timeout=0.5)
                await asyncio.sleep(0.05)
                self._active_page = dlg_page
                page = dlg_page
                out = {
                    "ok": True,
                    "action": "dialog",
                    "handled": True,
                    "accepted": accept,
                    "type": entry["type"],
                    "message": entry["message"],
                    "defaultValue": entry["defaultValue"],
                    **(await self._page_meta(page)),
                }
                if accept and prompt_text is not None:
                    out["promptText"] = str(prompt_text)

        elif action == "fetch":
            target_url = _validate_fetch_url(args.get("url") or args.get("target") or "")
            method = str(args.get("method") or "GET").strip().upper()
            if method not in FETCH_ALLOWED_METHODS:
                raise ValueError(f"Unsupported fetch method '{method}'. Allowed: {', '.join(sorted(FETCH_ALLOWED_METHODS))}.")
            raw_headers = args.get("headers")
            headers: dict[str, str] = {}
            if raw_headers is not None:
                if not isinstance(raw_headers, dict):
                    raise ValueError("fetch headers must be a JSON object.")
                for k, v in raw_headers.items():
                    ks = str(k or "").strip()
                    if ks:
                        headers[ks] = str(v if v is not None else "")
            raw_body = args.get("body")
            body_str: str | None = None
            if raw_body is not None and method not in ("GET", "HEAD"):
                if isinstance(raw_body, (dict, list)):
                    body_str = json.dumps(raw_body, ensure_ascii=False)
                    if not any(k.lower() == "content-type" for k in headers):
                        headers["Content-Type"] = "application/json"
                else:
                    body_str = str(raw_body)
            raw_timeout = args.get("timeout_ms")
            timeout_ms = 10_000 if (raw_timeout is None or raw_timeout == "") else max(500, min(30_000, int(raw_timeout)))

            fetched = await asyncio.wait_for(
                page.evaluate(
                    BROWSER_FETCH_JS,
                    {
                        "url": target_url,
                        "method": method,
                        "headers": headers,
                        "body": body_str,
                        "timeoutMs": timeout_ms,
                        "maxChars": FETCH_MAX_BODY_CHARS,
                    },
                ),
                timeout=(timeout_ms / 1000.0) + 2.0,
            )
            if not isinstance(fetched, dict):
                raise RuntimeError("Invalid response from in-page fetch().")
            http_ok = bool(fetched.get("ok"))
            status = int(fetched.get("status") or 0)
            status_text = str(fetched.get("statusText") or "")
            out = {
                "ok": http_ok,
                "action": "fetch",
                "status": status,
                "statusText": status_text,
                "url": str(fetched.get("url") or target_url),
                "contentType": str(fetched.get("contentType") or ""),
                "body": str(fetched.get("body") or ""),
                "truncated": bool(fetched.get("truncated")),
                "bytes": int(fetched.get("bytes") or 0),
                **({"binary": True} if fetched.get("binary") else {}),
                **({} if http_ok else {"error": f"HTTP {status} {status_text}".strip()}),
            }

        elif action == "tabs":
            out = {"ok": True, "action": "tabs", **(await self._page_meta(page))}

        elif action == "switch_tab":
            pages = self._valid_pages()
            if not pages:
                raise ValueError("No browser tabs open.")
            target_idx = None
            if args.get("index") is not None:
                target_idx = int(args["index"])
                if target_idx < 0 or target_idx >= len(pages):
                    raise ValueError(f"Tab index {target_idx} out of range (0..{len(pages) - 1}).")
            else:
                query = str(args.get("text") or args.get("url") or args.get("title") or "").strip()
                if not query:
                    raise ValueError("switch_tab requires 'index' or 'text' substring.")
                best_score = 0
                for i, pg in enumerate(pages):
                    t_title = ""
                    try:
                        t_title = await asyncio.wait_for(pg.title(), timeout=1.5)
                    except Exception:
                        pass
                    score = _score_tab_match(query, pg.url or "", t_title)
                    if score > best_score:
                        best_score = score
                        target_idx = i
                if target_idx is None:
                    raise ValueError(f"No open tab matched '{query.lower()}'.")
            self._active_page = pages[target_idx]
            page = self._active_page
            try:
                await page.bring_to_front()
            except Exception:
                pass
            out = {"ok": True, "action": "switch_tab", "index": target_idx, **(await self._page_meta(page))}

        elif action == "close_tab":
            pages = self._valid_pages()
            if not pages:
                raise ValueError("No browser tabs to close.")
            if args.get("index") is not None:
                idx = int(args["index"])
                if idx < 0 or idx >= len(pages):
                    raise ValueError(f"Tab index {idx} out of range (0..{len(pages) - 1}).")
                target = pages[idx]
            else:
                target = page
            if len(pages) == 1:
                await self._create_fresh_page()
            await target.close()
            remaining = self._valid_pages()
            if self._active_page not in remaining and remaining:
                self._active_page = remaining[-1]
            page = await self._get_active_page()
            out = {"ok": True, "action": "close_tab", **(await self._page_meta(page))}

        elif action == "evaluate":
            script = args.get("script")
            if observe_current and (script is None or str(script).strip() in ("", "null")):
                val = None
            else:
                if not script:
                    raise ValueError("evaluate requires 'script'.")
                dialog_triggered, eval_res = await self._await_with_dialog_guard(
                    page,
                    self._evaluate_js(page, str(script)),
                )
                val = None if dialog_triggered else eval_res
            out = {"ok": True, "action": "evaluate", "value": val, **(await self._page_meta(page))}

        elif action == "screenshot":
            shot_path = await self._capture_screenshot(
                page,
                full_page=bool(args.get("full_page")),
                custom_path=args.get("path"),
            )
            out = {"ok": True, "action": "screenshot", "screenshot": shot_path, **(await self._page_meta(page))}

        elif action == "pdf":
            self.downloads_dir.mkdir(parents=True, exist_ok=True)
            pdf_path = str(args.get("path") or (self.downloads_dir / f"page-{int(time.time())}.pdf"))
            Path(pdf_path).parent.mkdir(parents=True, exist_ok=True)
            await page.pdf(path=pdf_path)
            out = {"ok": True, "action": "pdf", "path": pdf_path, **(await self._page_meta(page))}

        elif action == "cookies":
            op = str(args.get("op") or "get").lower()
            if op == "get":
                urls = args.get("urls")
                cookies = await self._context.cookies(urls) if urls else await self._context.cookies()
                out = {"ok": True, "action": "cookies", "op": "get", "count": len(cookies), "cookies": cookies}
            elif op == "set":
                items = args.get("cookies") or []
                if not isinstance(items, list) or not items:
                    raise ValueError("cookies set requires a non-empty 'cookies' list.")
                await self._context.add_cookies(items)
                out = {"ok": True, "action": "cookies", "op": "set", "count": len(items)}
            elif op == "clear":
                await self._context.clear_cookies()
                out = {"ok": True, "action": "cookies", "op": "clear"}
            else:
                raise ValueError(f"Unsupported cookies op '{op}'.")

        elif action == "back":
            await page.go_back(wait_until="domcontentloaded", timeout=15_000)
            out = {"ok": True, "action": "back", **(await self._page_meta(page))}

        elif action == "forward":
            await page.go_forward(wait_until="domcontentloaded", timeout=15_000)
            out = {"ok": True, "action": "forward", **(await self._page_meta(page))}

        elif action == "reload":
            await page.reload(wait_until="domcontentloaded", timeout=20_000)
            out = {"ok": True, "action": "reload", **(await self._page_meta(page))}

        elif action == "wait":
            timeout_ms = _timeout_ms(args, 8000)
            state = str(args.get("state") or "visible").strip().lower()
            if state not in WAIT_ALLOWED_STATES:
                raise ValueError(f"Invalid wait state '{state}'. Use 'visible' or 'hidden'.")
            wait_url = str(args.get("url") or "").strip()
            condition = str(args.get("condition") or "").strip()
            deadline = time.monotonic() + timeout_ms / 1000

            def remaining_ms():
                return max(1, round((deadline - time.monotonic()) * 1000))

            if wait_url:
                await self._wait_for_url(page, wait_url, timeout_ms / 1000, control_check, revision)
            if condition:
                handle = await _interruptible(
                    page.wait_for_function(condition, timeout=remaining_ms()), control_check, revision,
                )
                if handle is not None:
                    await handle.dispose()
            if args.get("ref") is not None:
                await self._wait_for_ref_state(page, int(args["ref"]), state, remaining_ms() / 1000, control_check, revision)
            elif args.get("selector") or args.get("role") or args.get("text"):
                make_locator, desc, _ = self._locator_spec(args)
                await _interruptible(self._wait_for_locator_state(
                    page, make_locator=make_locator, desc=desc, state=state, timeout_ms=remaining_ms(),
                ), control_check, revision)
            elif not wait_url and not condition:
                raw_sec = args.get("seconds")
                sec = 1.0 if (raw_sec is None or raw_sec == "") else max(0.0, min(30.0, float(raw_sec)))
                await _interruptible(asyncio.sleep(sec), control_check, revision)

            out = {"ok": True, "action": "wait", "state": state, **(await self._page_meta(page))}
            if wait_url:
                out["matchedUrl"] = wait_url

        elif action in ("url", "title"):
            out = {"ok": True, "action": action, **(await self._page_meta(page))}

        else:
            raise ValueError(f"Unknown browser action '{action}'.")

        if action in ("click", "press", "type", "fill"):
            new_pages = []
            if track_pages:
                if page not in self._pending_dialogs:
                    await asyncio.sleep(0.15)
                after_pages = self._valid_pages()
                new_pages = [p for p in after_pages if p not in before_pages]
                for popup in new_pages:
                    self._opened_from[popup] = before_pages.index(page)
                if action == "click":
                    download = self._last_download.pop(page, None)
                    if download:
                        out["download"] = await self._save_download(download)
                if new_pages and (_parse_bool_flag(args.get("follow_popup"), False) or page not in after_pages):
                    if control_check is not None:
                        await control_check(revision)
                    page = self._active_page = new_pages[-1]
                    await page.bring_to_front()
                    if page not in self._pending_dialogs:
                        try:
                            await page.wait_for_load_state("domcontentloaded", timeout=2000)
                        except Exception:
                            pass  # Return available context even during slow navigations.
            out.update(await self._page_meta(page, new_pages=new_pages))

        if auto_dismissed_dialog is not None:
            out["autoDismissedDialog"] = auto_dismissed_dialog

        pending_dlg = self._pending_dialog_payload(page)
        if pending_dlg is not None:
            out["dialog"] = pending_dlg

        raw_include_context = args.get("include_context")
        explicit_true = False
        if raw_include_context is None:
            want_context = action in CONTEXT_ELIGIBLE_ACTIONS
        elif isinstance(raw_include_context, str):
            want_context = raw_include_context.strip().lower() not in ("0", "false", "no", "off")
            explicit_true = want_context
        else:
            want_context = bool(raw_include_context)
            explicit_true = want_context

        if (
            pending_dlg is None
            and want_context
            and (action in CONTEXT_ELIGIBLE_ACTIONS or (explicit_true and action in CONTEXT_EXPLICIT_EXTRA_ACTIONS))
        ):
            ctx = await self._collect_compact_context(page)
            if isinstance(ctx, dict):
                out["excerpt"] = ctx["excerpt"]
                out["elements"] = ctx["elements"]

        if args.get("screenshot") is True and action != "screenshot" and pending_dlg is None:
            out["screenshot"] = await self._capture_screenshot(page, full_page=bool(args.get("full_page")))

        if overlay_hint is not None:
            out["_overlay"] = overlay_hint
        return out
