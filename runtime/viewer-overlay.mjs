// Skydive SVG + HTML overlay renderer for CloudDive Live Viewer.
// Pure browser ES Module (zero build tools); pure helpers are also unit-testable in Node.

import { getViewerLang, localizeServerMessage, onViewerLangChange } from "./viewer-i18n.mjs";

export const OVERLAY_STORAGE_KEY = "clouddive_viewer_overlay_visible";
export const CURSOR_GLIDE_MIN_MS = 180;
export const CURSOR_GLIDE_MAX_MS = 360;

export function parseOverlayVisibilityParam(raw) {
  if (raw === null || raw === undefined) return null;
  const norm = String(raw).trim().toLowerCase();
  if (["0", "false", "off", "none"].includes(norm)) return false;
  if (["1", "true", "on"].includes(norm)) return true;
  return null;
}

export function isProtectedOverlayItem(item) {
  return Boolean(item && (item.id === "handoff-callout" || (item.type === "callout" && item.tone === "warning")));
}

export function filterVisibleOverlays(items, visible) {
  const list = Array.isArray(items) ? items : [];
  return visible ? list : list.filter((item) => isProtectedOverlayItem(item));
}

export function loadInitialOverlayVisibility(params, storage) {
  const fromUrl = parseOverlayVisibilityParam(params?.get?.("overlay"));
  if (fromUrl !== null) return fromUrl;
  try {
    const store = storage !== undefined ? storage : (typeof window !== "undefined" ? window.localStorage : null);
    const saved = store?.getItem?.(OVERLAY_STORAGE_KEY);
    if (saved === "0" || saved === "false") return false;
    if (saved === "1" || saved === "true") return true;
  } catch {}
  return true;
}

export function easeInOutCubic(t) {
  const clamped = Math.max(0, Math.min(1, Number(t) || 0));
  return clamped < 0.5
    ? 4 * clamped * clamped * clamped
    : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

export function computeCursorGlideDuration(dx, dy) {
  const dist = Math.hypot(Number(dx) || 0, Number(dy) || 0);
  if (dist < 2) return 0;
  return Math.round(
    Math.max(CURSOR_GLIDE_MIN_MS, Math.min(CURSOR_GLIDE_MAX_MS, CURSOR_GLIDE_MIN_MS + Math.min(dist, 900) * 0.2)),
  );
}

export function sampleCursorGlidePoint(from, to, progress, { reducedMotion = false } = {}) {
  const fx = Number(from?.x) || 0;
  const fy = Number(from?.y) || 0;
  const tx = Number(to?.x) || 0;
  const ty = Number(to?.y) || 0;
  const t = Math.max(0, Math.min(1, Number(progress) || 0));
  if (reducedMotion || t >= 1) return { x: tx, y: ty };
  if (t <= 0) return { x: fx, y: fy };

  const e = easeInOutCubic(t);
  const dx = tx - fx;
  const dy = ty - fy;
  const dist = Math.hypot(dx, dy);
  let arcX = 0;
  let arcY = 0;
  if (dist >= 24) {
    const arcHeight = Math.min(20, dist * 0.055);
    const sign = dx >= 0 ? -1 : 1;
    const offset = Math.sin(Math.PI * e) * arcHeight * sign;
    arcX = (-dy / dist) * offset;
    arcY = (dx / dist) * offset;
  }
  return {
    x: fx + dx * e + arcX,
    y: fy + dy * e + arcY,
  };
}

export function computeCursorPillPlacement(
  x,
  y,
  deskW = 1920,
  deskH = 1080,
  { pillWidth = 176, pillHeight = 26, margin = 8 } = {},
) {
  const px = Number(x) || 0;
  const py = Number(y) || 0;
  const w = Math.max(64, Number(deskW) || 1920);
  const h = Math.max(64, Number(deskH) || 1080);
  const pw = Math.max(24, Number(pillWidth) || 176);
  const ph = Math.max(18, Number(pillHeight) || 26);
  const m = Math.max(0, Number(margin) || 8);

  let left = 18;
  let flipX = false;
  if (px + left + pw > w - m) {
    flipX = true;
    left = -8;
    // Ensure flipped pill never overflows left edge either
    if (px + left - pw < m) {
      left = Math.round(m + pw - px);
    }
  } else if (px + left < m) {
    left = Math.round(m - px);
  }

  let top = 16;
  let flipY = false;
  if (py + top + ph > h - m) {
    flipY = true;
    top = -(ph + 4);
    if (py + top < m) {
      top = Math.round(m - py);
    }
  } else if (py + top < m) {
    top = Math.round(m - py);
  }

  return {
    left,
    top,
    flipX,
    flipY,
    transform: flipX ? "translateX(-100%)" : "",
  };
}

function prefersReducedMotion() {
  try {
    return Boolean(
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  } catch {
    return false;
  }
}

export function createOverlayRenderer({
  overlayShapes,
  overlayCallouts,
  overlayCursorHost,
  getDesktopSize,
  syncOverlayRect,
  initialVisible = true,
  storageKey = OVERLAY_STORAGE_KEY,
  onVisibilityChange = null,
} = {}) {
  let viewerOverlayVisible = Boolean(initialVisible);
  let lastOverlayItems = [];
  let lastCursorClickKey = "";
  let cursorEl = null;
  let cursorLabelEl = null;
  let cursorPos = null;
  let glideRafId = 0;
  const calloutEls = new Map();

  function cancelCursorGlide() {
    if (glideRafId && typeof cancelAnimationFrame === "function") {
      try { cancelAnimationFrame(glideRafId); } catch {}
    }
    glideRafId = 0;
  }

  function ensureCursorElements() {
    if (cursorEl) return;
    cursorEl = document.createElement("div");
    cursorEl.className = "skydive-cursor";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M3 2L10.5 21L13.5 13.5L21 10.5L3 2Z");
    path.setAttribute("fill", "#38bdf8");
    path.setAttribute("stroke", "#08101c");
    path.setAttribute("stroke-width", "1.8");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    cursorEl.appendChild(svg);

    cursorLabelEl = document.createElement("div");
    cursorLabelEl.className = "skydive-cursor-label";
    cursorEl.appendChild(cursorLabelEl);
    overlayCursorHost.appendChild(cursorEl);
  }

  function applyCursorPosition(px, py, deskW, deskH) {
    cursorPos = { x: px, y: py };
    cursorEl.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px)`;
    if (cursorLabelEl && cursorLabelEl.style.display !== "none") {
      const measuredW = cursorLabelEl.offsetWidth > 0 ? cursorLabelEl.offsetWidth : 168;
      const measuredH = cursorLabelEl.offsetHeight > 0 ? cursorLabelEl.offsetHeight : 24;
      const place = computeCursorPillPlacement(px, py, deskW, deskH, {
        pillWidth: measuredW,
        pillHeight: measuredH,
      });
      cursorLabelEl.style.left = `${place.left}px`;
      cursorLabelEl.style.top = `${place.top}px`;
      cursorLabelEl.style.transform = place.transform;
    }
  }

  function spawnClickHalo() {
    if (!cursorEl) return;
    const halo = document.createElement("div");
    halo.className = "skydive-click-halo";
    const ripple = document.createElement("div");
    ripple.className = "skydive-ripple";
    cursorEl.appendChild(halo);
    cursorEl.appendChild(ripple);
    setTimeout(() => {
      halo.remove();
      ripple.remove();
    }, 660);
  }

  function render(items) {
    syncOverlayRect?.();
    lastOverlayItems = Array.isArray(items) ? items : [];
    const list = filterVisibleOverlays(lastOverlayItems, viewerOverlayVisible);
    const { width: deskW, height: deskH } = getDesktopSize?.() || { width: 1920, height: 1080 };

    overlayShapes.replaceChildren();
    const activeCalloutIds = new Set();
    let cursorItem = null;

    for (const item of list) {
      if (item.type === "box") {
        const color = item.color || "#38bdf8";
        const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
        const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        rect.setAttribute("x", String(item.x));
        rect.setAttribute("y", String(item.y));
        rect.setAttribute("width", String(item.width));
        rect.setAttribute("height", String(item.height));
        rect.setAttribute("rx", "8");
        rect.setAttribute("fill", "rgba(56, 189, 248, 0.12)");
        rect.setAttribute("stroke", color);
        rect.setAttribute("stroke-width", "3");
        if (item.pulse !== false) rect.setAttribute("class", "skydive-box-pulse");
        g.appendChild(rect);
        if (item.label) {
          const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
          const tw = Math.min(320, item.label.length * 9 + 18);
          const ly = Math.max(4, item.y - 28);
          bg.setAttribute("x", String(item.x));
          bg.setAttribute("y", String(ly));
          bg.setAttribute("width", String(tw));
          bg.setAttribute("height", "22");
          bg.setAttribute("rx", "6");
          bg.setAttribute("fill", color);
          g.appendChild(bg);
          const txt = document.createElementNS("http://www.w3.org/2000/svg", "text");
          txt.setAttribute("x", String(item.x + 8));
          txt.setAttribute("y", String(ly + 15));
          txt.setAttribute("fill", "#08101c");
          txt.setAttribute("font-size", "13");
          txt.setAttribute("font-weight", "700");
          txt.textContent = item.label;
          g.appendChild(txt);
        }
        overlayShapes.appendChild(g);
      } else if (item.type === "arrow") {
        const color = item.color || "#38bdf8";
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", String(item.fromX));
        line.setAttribute("y1", String(item.fromY));
        line.setAttribute("x2", String(item.toX));
        line.setAttribute("y2", String(item.toY));
        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", "4");
        line.setAttribute("stroke-linecap", "round");
        line.setAttribute("marker-end", "url(#cdArrowHead)");
        overlayShapes.appendChild(line);
        if (item.label) {
          const mx = (item.fromX + item.toX) / 2;
          const my = (item.fromY + item.toY) / 2 - 10;
          const txt = document.createElementNS("http://www.w3.org/2000/svg", "text");
          txt.setAttribute("x", String(mx));
          txt.setAttribute("y", String(Math.max(18, my)));
          txt.setAttribute("text-anchor", "middle");
          txt.setAttribute("fill", "#f8fafc");
          txt.setAttribute("font-size", "14");
          txt.setAttribute("font-weight", "600");
          txt.setAttribute("paint-order", "stroke");
          txt.setAttribute("stroke", "#090b10");
          txt.setAttribute("stroke-width", "4");
          txt.textContent = item.label;
          overlayShapes.appendChild(txt);
        }
      } else if (item.type === "callout") {
        const id = String(item.id || "ai-callout");
        activeCalloutIds.add(id);
        const pos = item.position || "top";
        const tone = item.tone || "action";
        const lang = getViewerLang();
        const titleText = localizeServerMessage(item.title || "", lang);
        const bodyText = localizeServerMessage(item.text || "", lang);
        const sig = JSON.stringify([
          lang,
          pos,
          tone,
          Boolean(item.pending),
          titleText,
          bodyText,
          item.step || 0,
          item.totalSteps || 0,
          item.x ?? null,
          item.y ?? null,
        ]);
        let div = calloutEls.get(id);
        if (!div || div.dataset.overlaySig !== sig) {
          if (!div) {
            div = document.createElement("div");
            calloutEls.set(id, div);
            overlayCallouts.appendChild(div);
          }
          div.dataset.overlaySig = sig;
          div.className = `skydive-callout ${pos} tone-${tone}${item.pending ? " is-pending" : ""}`;
          if (pos === "anchor" && item.x !== undefined && item.y !== undefined) {
            div.style.left = `${item.x}px`;
            div.style.top = `${item.y}px`;
          } else {
            div.style.left = "";
            div.style.top = "";
          }
          div.textContent = "";
          if (item.pending) {
            const dot = document.createElement("span");
            dot.className = "skydive-pending-dot";
            dot.setAttribute("aria-hidden", "true");
            div.appendChild(dot);
          }
          if (item.step) {
            const badge = document.createElement("span");
            badge.className = "skydive-step-badge";
            badge.textContent = item.totalSteps ? `Step ${item.step}/${item.totalSteps}` : `Step ${item.step}`;
            div.appendChild(badge);
          }
          const body = document.createElement("span");
          body.textContent = titleText ? `${titleText}: ${bodyText}` : bodyText;
          div.appendChild(body);
        }
      } else if (item.type === "cursor") {
        cursorItem = item;
      }
    }

    for (const [id, el] of calloutEls.entries()) {
      if (!activeCalloutIds.has(id)) {
        el.remove();
        calloutEls.delete(id);
      }
    }

    if (cursorItem) {
      ensureCursorElements();
      cursorEl.style.display = "block";
      const labelText = localizeServerMessage(String(cursorItem.label || "").trim(), getViewerLang());
      cursorLabelEl.textContent = labelText;
      cursorLabelEl.style.display = labelText ? "block" : "none";

      const clickKey = `${cursorItem.createdAt || 0}:${cursorItem.clickSeq || 0}`;
      const shouldPulseClick = Boolean(cursorItem.click && clickKey !== lastCursorClickKey);
      if (shouldPulseClick) {
        lastCursorClickKey = clickKey;
      }

      const targetX = Number(cursorItem.x) || 0;
      const targetY = Number(cursorItem.y) || 0;
      const reduced = prefersReducedMotion();
      const canGlide = Boolean(cursorPos && !reduced && typeof requestAnimationFrame === "function");
      const duration = canGlide
        ? computeCursorGlideDuration(targetX - cursorPos.x, targetY - cursorPos.y)
        : 0;

      cancelCursorGlide();
      if (duration > 0) {
        const startPos = { x: cursorPos.x, y: cursorPos.y };
        const endPos = { x: targetX, y: targetY };
        const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
        const step = (nowTs) => {
          const now = typeof nowTs === "number" ? nowTs : (typeof performance !== "undefined" ? performance.now() : Date.now());
          const progress = Math.max(0, Math.min(1, (now - startTime) / duration));
          const pt = sampleCursorGlidePoint(startPos, endPos, progress, { reducedMotion: false });
          applyCursorPosition(pt.x, pt.y, deskW, deskH);
          if (progress < 1) {
            glideRafId = requestAnimationFrame(step);
          } else {
            glideRafId = 0;
            applyCursorPosition(endPos.x, endPos.y, deskW, deskH);
            if (shouldPulseClick) spawnClickHalo();
          }
        };
        glideRafId = requestAnimationFrame(step);
      } else {
        applyCursorPosition(targetX, targetY, deskW, deskH);
        if (shouldPulseClick) spawnClickHalo();
      }
    } else if (cursorEl) {
      cancelCursorGlide();
      cursorPos = null;
      cursorEl.style.display = "none";
    }
  }

  function setVisible(visible, { persist = true, silent = false } = {}) {
    viewerOverlayVisible = Boolean(visible);
    if (persist) {
      try {
        window.localStorage?.setItem(storageKey, viewerOverlayVisible ? "1" : "0");
      } catch {}
    }
    render(lastOverlayItems);
    onVisibilityChange?.({ visible: viewerOverlayVisible, silent });
  }

  onViewerLangChange(() => {
    if (lastOverlayItems.length > 0) render(lastOverlayItems);
  });

  return {
    render,
    setVisible,
    isVisible: () => viewerOverlayVisible,
    getItems: () => lastOverlayItems,
  };
}
