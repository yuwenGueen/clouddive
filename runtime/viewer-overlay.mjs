// Skydive SVG + HTML overlay renderer for CloudDive Live Viewer.
// Pure browser ES Module (zero build tools); pure helpers are also unit-testable in Node.

export const OVERLAY_STORAGE_KEY = "clouddive_viewer_overlay_visible";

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

export function loadInitialOverlayVisibility(params, storage = globalThis?.localStorage) {
  const fromUrl = parseOverlayVisibilityParam(params?.get?.("overlay"));
  if (fromUrl !== null) return fromUrl;
  try {
    const saved = storage?.getItem?.(OVERLAY_STORAGE_KEY);
    if (saved === "0" || saved === "false") return false;
    if (saved === "1" || saved === "true") return true;
  } catch {}
  return true;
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
  const calloutEls = new Map();

  function render(items) {
    syncOverlayRect?.();
    lastOverlayItems = Array.isArray(items) ? items : [];
    const list = filterVisibleOverlays(lastOverlayItems, viewerOverlayVisible);
    const { width: deskW, height: deskH } = getDesktopSize?.() || { width: 1280, height: 800 };

    overlayShapes.innerHTML = "";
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
        const sig = JSON.stringify([
          pos,
          tone,
          item.title || "",
          item.text || "",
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
          div.className = `skydive-callout ${pos} tone-${tone}`;
          if (pos === "anchor" && item.x !== undefined && item.y !== undefined) {
            div.style.left = `${item.x}px`;
            div.style.top = `${item.y}px`;
          } else {
            div.style.left = "";
            div.style.top = "";
          }
          div.textContent = "";
          if (item.step) {
            const badge = document.createElement("span");
            badge.className = "skydive-step-badge";
            badge.textContent = item.totalSteps ? `Step ${item.step}/${item.totalSteps}` : `Step ${item.step}`;
            div.appendChild(badge);
          }
          const body = document.createElement("span");
          body.textContent = item.title ? `${item.title}: ${item.text}` : item.text;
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
      if (!cursorEl) {
        cursorEl = document.createElement("div");
        cursorEl.className = "skydive-cursor";
        cursorEl.innerHTML =
          `<svg width="24" height="24" viewBox="0 0 24 24" fill="none">` +
          `<path d="M3 2L10.5 21L13.5 13.5L21 10.5L3 2Z" fill="#38bdf8" stroke="#08101c" stroke-width="2" stroke-linejoin="round"/></svg>` +
          `<div class="skydive-cursor-label"></div>`;
        overlayCursorHost.appendChild(cursorEl);
      }
      cursorEl.style.display = "block";
      cursorEl.style.transform = `translate(${cursorItem.x}px, ${cursorItem.y}px)`;
      const lbl = cursorEl.querySelector(".skydive-cursor-label");
      lbl.textContent = cursorItem.label || "AI";
      lbl.style.display = cursorItem.label ? "block" : "none";
      lbl.style.left = cursorItem.x > Math.max(120, deskW - 240) ? "-6px" : "18px";
      lbl.style.top = cursorItem.y > Math.max(60, deskH - 40) ? "-24px" : "14px";
      lbl.style.transform = cursorItem.x > Math.max(120, deskW - 240) ? "translateX(-100%)" : "";
      const clickKey = `${cursorItem.createdAt || 0}:${cursorItem.clickSeq || 0}`;
      if (cursorItem.click && clickKey !== lastCursorClickKey) {
        lastCursorClickKey = clickKey;
        const ripple = document.createElement("div");
        ripple.className = "skydive-ripple";
        cursorEl.appendChild(ripple);
        setTimeout(() => ripple.remove(), 650);
      }
    } else if (cursorEl) {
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

  return {
    render,
    setVisible,
    isVisible: () => viewerOverlayVisible,
    getItems: () => lastOverlayItems,
  };
}
