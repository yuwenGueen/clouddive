// Collapsible Web Tool Drawer controller for CloudDive Live Viewer:
//   - AI Chat tab: built-in natural-language ReAct assistant (delegated to ./viewer-chat.mjs)
//   - Files tab: sandboxed listing, upload, download, mkdir, rename, delete (confirmed), preview modal (text + raster image)
//   - Clipboard tab: Cloud <-> Local sync (GET/POST /viewer/clipboard), optional Ctrl+V paste, Ctrl/Cmd+C sync hint pill
//   - Terminal tab: bounded /viewer/exec in env-policy scrubbed environment
//   - Settings / Status tab: overlay toggles + container runtime metadata & image build version/SHA/builtAt
// Zero build tools; pure browser ES Module with pure helpers exportable to Node tests.

import {
  DOCK_MIN_VIEWPORT_WIDTH,
  clampDockWidth,
  detectClientPlatform,
  formatPlatformShortcut,
  normalizeClipboardTextForCloud,
  normalizeDockMode,
  resolveEffectiveDockMode,
} from "./viewer-math.mjs";

export { DOCK_MIN_VIEWPORT_WIDTH, clampDockWidth, normalizeDockMode, resolveEffectiveDockMode };

export const DOCK_MODE_STORAGE_KEY = "clouddive_viewer_dock_mode";
export const DOCK_WIDTH_STORAGE_KEY = "clouddive_viewer_dock_width";
export const CLIP_AUTO_SYNC_STORAGE_KEY = "clouddive_viewer_clip_autosync";
export const CLIP_AUTO_PUSH_STORAGE_KEY = "clouddive_viewer_clip_autopush";

function resolveStorage(explicit) {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  } catch {}
  return null;
}

export function loadInitialDockMode(storage) {
  try {
    const saved = resolveStorage(storage)?.getItem?.(DOCK_MODE_STORAGE_KEY);
    if (saved) return normalizeDockMode(saved);
  } catch {}
  return "right";
}

export function saveDockMode(mode, storage) {
  const norm = normalizeDockMode(mode);
  try {
    resolveStorage(storage)?.setItem?.(DOCK_MODE_STORAGE_KEY, norm);
  } catch {}
  return norm;
}

export function loadInitialDockWidth(storage) {
  try {
    const raw = resolveStorage(storage)?.getItem?.(DOCK_WIDTH_STORAGE_KEY);
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 260 && n <= 720) return Math.round(n);
  } catch {}
  return null;
}

export function saveDockWidth(widthPx, storage) {
  try {
    const st = resolveStorage(storage);
    if (widthPx === null || widthPx === undefined) {
      st?.removeItem?.(DOCK_WIDTH_STORAGE_KEY);
    } else {
      const n = Math.round(Number(widthPx));
      if (Number.isFinite(n) && n >= 260 && n <= 720) {
        st?.setItem?.(DOCK_WIDTH_STORAGE_KEY, String(n));
      }
    }
  } catch {}
}

export function formatBytesHuman(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatShortTime(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (x) => String(x).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return "";
  }
}

export function formatDurationMs(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2)}s`;
}

export function formatShortSha(sha) {
  const clean = String(sha || "").trim();
  if (!clean) return "dev";
  if (/^[0-9a-fA-F]{12,64}$/.test(clean)) return clean.slice(0, 8);
  return clean;
}

const ISOLATED_EVENTS = Object.freeze([
  "pointerdown",
  "pointermove",
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
  "dblclick",
  "wheel",
  "contextmenu",
  "touchstart",
  "touchmove",
  "touchend",
  "keyup",
  "keypress",
]);

function isolateElementEvents(el, onEscape) {
  if (!el) return;
  for (const evName of ISOLATED_EVENTS) {
    el.addEventListener(evName, (evt) => {
      evt.stopPropagation();
    });
  }
  el.addEventListener("keydown", (evt) => {
    evt.stopPropagation();
    if (evt.key === "Escape" && !evt.isComposing && typeof onEscape === "function") {
      evt.preventDefault();
      onEscape();
    }
  });
}

export function createToolDrawerController({
  withTicket,
  showToast,
  probeGatewayState,
  getLifecyclePhase,
  onLifecycleUpdate,
  getDesktopSize,
  getViewportFitResolution,
  onResolutionApplied,
  getAudioState,
  setAudioEnabled,
  onAudioAvailability,
  isOverlayVisible,
  setOverlayVisible,
  getShortcutSettings,
  setUnloadGuardEnabled,
  setKeyboardLockEnabled,
  onOpenShortcutPad,
  ensureUserControl,
  isCompactViewport,
  getViewportWidth,
  isEmbeddedMode,
  onDockLayoutChange,
  onOpenCollapseCompactUi,
  onDrawerOpenChange,
  onChatTabActivate,
  onBeforeEscape,
  storage,
} = {}) {
  const appShell = document.getElementById("appShell");
  const dockResizer = document.getElementById("dockResizer");
  const toolDrawer = document.getElementById("toolDrawer");
  const drawerDockControls = document.getElementById("drawerDockControls");
  const drawerCloseBtn = document.getElementById("drawerCloseBtn");
  const drawerTabs = document.getElementById("drawerTabs");

  // Files tab elements
  const drawerJumpDownloads = document.getElementById("drawerJumpDownloads");
  const drawerJumpRoot = document.getElementById("drawerJumpRoot");
  const drawerNewFolderBtn = document.getElementById("drawerNewFolderBtn");
  const drawerFilesRefresh = document.getElementById("drawerFilesRefresh");
  const drawerBreadcrumb = document.getElementById("drawerBreadcrumb");
  const drawerDropZone = document.getElementById("drawerDropZone");
  const drawerUploadBtn = document.getElementById("drawerUploadBtn");
  const drawerFileInput = document.getElementById("drawerFileInput");
  const drawerUploadStatus = document.getElementById("drawerUploadStatus");
  const drawerFileList = document.getElementById("drawerFileList");
  const drawerInlineDialog = document.getElementById("drawerInlineDialog");
  const drawerDialogTitle = document.getElementById("drawerDialogTitle");
  const drawerDialogDesc = document.getElementById("drawerDialogDesc");
  const drawerDialogInput = document.getElementById("drawerDialogInput");
  const drawerDialogCancelBtn = document.getElementById("drawerDialogCancelBtn");
  const drawerDialogConfirmBtn = document.getElementById("drawerDialogConfirmBtn");

  // Preview modal overlay elements
  const previewBackdrop = document.getElementById("drawerPreviewBackdrop");
  const previewTitle = document.getElementById("drawerPreviewTitle");
  const previewMeta = document.getElementById("drawerPreviewMeta");
  const previewZoomBtn = document.getElementById("drawerPreviewZoomBtn");
  const previewCopyBtn = document.getElementById("drawerPreviewCopyBtn");
  const previewDownloadLink = document.getElementById("drawerPreviewDownloadLink");
  const previewCloseBtn = document.getElementById("drawerPreviewCloseBtn");
  const previewBody = document.getElementById("drawerPreviewBody");

  // Clipboard tab & takeover sync hint elements
  const drawerClipStatus = document.getElementById("drawerClipStatus");
  const drawerClipImageCard = document.getElementById("drawerClipImageCard");
  const drawerClipImageThumb = document.getElementById("drawerClipImageThumb");
  const drawerClipImageMeta = document.getElementById("drawerClipImageMeta");
  const drawerClipCopyImgBtn = document.getElementById("drawerClipCopyImgBtn");
  const drawerClipDownloadImgBtn = document.getElementById("drawerClipDownloadImgBtn");
  const drawerClipText = document.getElementById("drawerClipText");
  const drawerClipPullBtn = document.getElementById("drawerClipPullBtn");
  const drawerClipCopyLocalBtn = document.getElementById("drawerClipCopyLocalBtn");
  const drawerClipReadLocalBtn = document.getElementById("drawerClipReadLocalBtn");
  const drawerClipPushBtn = document.getElementById("drawerClipPushBtn");
  const drawerClipPushPasteBtn = document.getElementById("drawerClipPushPasteBtn");
  const clipSyncHint = document.getElementById("clipSyncHint");
  const clipSyncPullBtn = document.getElementById("clipSyncPullBtn");
  const clipSyncOpenBtn = document.getElementById("clipSyncOpenBtn");
  const clipSyncCloseBtn = document.getElementById("clipSyncCloseBtn");

  // Terminal tab elements
  const drawerTermForm = document.getElementById("drawerTermForm");
  const drawerCmdInput = document.getElementById("drawerCmdInput");
  const drawerCmdRunBtn = document.getElementById("drawerCmdRunBtn");
  const drawerTermExit = document.getElementById("drawerTermExit");
  const drawerTermDuration = document.getElementById("drawerTermDuration");
  const drawerTermCopyBtn = document.getElementById("drawerTermCopyBtn");
  const drawerTermClearBtn = document.getElementById("drawerTermClearBtn");
  const drawerTermOut = document.getElementById("drawerTermOut");

  // Settings / Status tab elements
  const drawerResPresets = document.getElementById("drawerResPresets");
  const drawerResFitBtn = document.getElementById("drawerResFitBtn");
  const drawerResStatus = document.getElementById("drawerResStatus");
  const drawerFpsPresets = document.getElementById("drawerFpsPresets");
  const drawerFpsStatus = document.getElementById("drawerFpsStatus");
  const drawerThemePresets = document.getElementById("drawerThemePresets");
  const drawerLiveEnabledToggle = document.getElementById("drawerLiveEnabledToggle");
  const drawerLiveProvider = document.getElementById("drawerLiveProvider");
  const drawerLiveWsWrap = document.getElementById("drawerLiveWsWrap");
  const drawerLiveWsUrl = document.getElementById("drawerLiveWsUrl");
  const drawerLiveModel = document.getElementById("drawerLiveModel");
  const drawerLiveVoice = document.getElementById("drawerLiveVoice");
  const drawerLiveReuseRow = document.getElementById("drawerLiveReuseRow");
  const drawerLiveReuseToggle = document.getElementById("drawerLiveReuseToggle");
  const drawerLiveReuseHint = document.getElementById("drawerLiveReuseHint");
  const drawerLiveApiKey = document.getElementById("drawerLiveApiKey");
  const drawerLiveSaveBtn = document.getElementById("drawerLiveSaveBtn");
  const drawerLiveTestBtn = document.getElementById("drawerLiveTestBtn");
  const drawerLiveStatus = document.getElementById("drawerLiveStatus");
  const drawerAudioToggle = document.getElementById("drawerAudioToggle");
  const drawerAudioStatus = document.getElementById("drawerAudioStatus");
  const drawerOverlayLocalToggle = document.getElementById("drawerOverlayLocalToggle");
  const drawerAutoOverlayServerToggle = document.getElementById("drawerAutoOverlayServerToggle");
  const drawerAutoReturnToggle = document.getElementById("drawerAutoReturnToggle");
  const drawerAutoReturnStatus = document.getElementById("drawerAutoReturnStatus");
  const drawerUnloadGuardToggle = document.getElementById("drawerUnloadGuardToggle");
  const drawerUnloadGuardStatus = document.getElementById("drawerUnloadGuardStatus");
  const drawerKeyboardLockToggle = document.getElementById("drawerKeyboardLockToggle");
  const drawerKeyboardLockStatus = document.getElementById("drawerKeyboardLockStatus");
  const drawerOpenKeysBtn = document.getElementById("drawerOpenKeysBtn");
  const drawerClipAutoSyncToggle = document.getElementById("drawerClipAutoSyncToggle");
  const drawerClipAutoSyncStatus = document.getElementById("drawerClipAutoSyncStatus");
  const drawerClipAutoPushToggle = document.getElementById("drawerClipAutoPushToggle");
  const drawerClipAutoPushStatus = document.getElementById("drawerClipAutoPushStatus");
  const drawerStateRefreshBtn = document.getElementById("drawerStateRefreshBtn");
  const drawerStateGrid = document.getElementById("drawerStateGrid");
  const drawerFeedbackBtn = document.getElementById("drawerFeedbackBtn");
  const drawerFeedbackSummary = document.getElementById("drawerFeedbackSummary");
  const drawerPowerBadge = document.getElementById("drawerPowerBadge");
  const drawerSaveNowBtn = document.getElementById("drawerSaveNowBtn");
  const drawerShutdownBtn = document.getElementById("drawerShutdownBtn");
  const drawerPowerHint = document.getElementById("drawerPowerHint");

  // Shutdown confirmation modal elements
  const shutdownBackdrop = document.getElementById("shutdownBackdrop");
  const shutdownTargetPill = document.getElementById("shutdownTargetPill");
  const shutdownCloseBtn = document.getElementById("shutdownCloseBtn");
  const shutdownModalDesc = document.getElementById("shutdownModalDesc");
  const shutdownModalError = document.getElementById("shutdownModalError");
  const shutdownCancelBtn = document.getElementById("shutdownCancelBtn");
  const shutdownSkipSaveBtn = document.getElementById("shutdownSkipSaveBtn");
  const shutdownConfirmBtn = document.getElementById("shutdownConfirmBtn");

  // Feedback modal elements
  const feedbackBackdrop = document.getElementById("feedbackBackdrop");
  const feedbackTargetPill = document.getElementById("feedbackTargetPill");
  const feedbackPlatformSelect = document.getElementById("feedbackPlatformSelect");
  const feedbackCloseBtn = document.getElementById("feedbackCloseBtn");
  const feedbackTypeGroup = document.getElementById("feedbackTypeGroup");
  const feedbackBodyInput = document.getElementById("feedbackBodyInput");
  const feedbackTitleInput = document.getElementById("feedbackTitleInput");
  const feedbackIncludeEnv = document.getElementById("feedbackIncludeEnv");
  const feedbackAiDraftBtn = document.getElementById("feedbackAiDraftBtn");
  const feedbackResultBox = document.getElementById("feedbackResultBox");
  const feedbackResultMsg = document.getElementById("feedbackResultMsg");
  const feedbackResultActions = document.getElementById("feedbackResultActions");
  const feedbackResultHint = document.getElementById("feedbackResultHint");
  const feedbackStatus = document.getElementById("feedbackStatus");
  const feedbackCancelBtn = document.getElementById("feedbackCancelBtn");
  const feedbackSubmitBtn = document.getElementById("feedbackSubmitBtn");

  let toolDrawerOpen = false;
  let activeDrawerTab = "chat";
  let requestedDockMode = loadInitialDockMode(storage);
  let effectiveDockMode = "closed";
  let customDockWidth = loadInitialDockWidth(storage);
  let serverAutoOverlay = true;
  let serverAutoReturnMs = 60_000;
  let resolutionSwitchable = false;
  let displayBackend = "xvfb";
  let resolutionSwitching = false;
  let resolutionMetaEpoch = 0;
  let latestResolutionMeta = null;
  let lastGatewayState = null;
  let lastStateFetchedAt = 0;
  let refreshStateInFlight = null;
  let drawerWorkspaceRoot = "/workspace";
  let drawerCurrentDir = "";
  let drawerFilesLoadedOnce = false;
  let drawerFocusBeforeOpen = null;
  const drawerCmdHistory = [];
  let drawerCmdHistIdx = -1;

  // Dialog & preview state
  let activeDialogResolve = null;
  let feedbackOpen = false;
  let feedbackMeta = null;
  let feedbackType = "feature";
  let feedbackBusy = false;
  let shutdownOpen = false;
  let shutdownBusy = false;
  let saveNowBusy = false;
  let selfShutdownInfo = null;
  let previewOpen = false;
  let previewObjectUrl = null;
  let previewCurrentText = "";
  let previewImgZoomed = false;
  let clipHintTimer = null;
  let copySyncTimer = null;
  const clientPlatform = detectClientPlatform();
  const loadClipBoolPref = (key, fallback) => {
    try {
      const raw = resolveStorage(storage)?.getItem?.(key);
      if (raw === "0" || raw === "false") return false;
      if (raw === "1" || raw === "true") return true;
    } catch {}
    return fallback;
  };
  let autoSyncCloudToLocal = loadClipBoolPref(CLIP_AUTO_SYNC_STORAGE_KEY, true);
  let autoPushLocalToCloud = loadClipBoolPref(CLIP_AUTO_PUSH_STORAGE_KEY, false);
  let lastSyncedCloudHash = "";
  let lastSyncedCloudText = "";
  let lastPushedLocalText = "";
  let pendingCloudClip = null;
  let latestCloudClipImage = null;
  let clipImageThumbUrl = null;
  let currentFpsMode = "auto";
  let currentEffectiveFps = 20;
  let currentAutoFps = 20;
  let currentCpuCount = 4;
  let fpsSwitching = false;
  let liveCfgState = null;
  let liveBusy = false;

  const LIVE_DEFAULTS = {
    qwen: { model: "qwen-omni-turbo-realtime", voices: ["Chelsie", "Cherry", "Ethan", "Serena"] },
    glm: { model: "glm-realtime", voices: ["tongtong", "xiaochen", "chuichui", "xiaoyun"] },
    gemini: { model: "gemini-4-live", voices: ["Aoede", "Puck", "Charon", "Kore", "Fenrir"] },
    openai: { model: "gpt-realtime", voices: ["alloy", "verse", "marin", "cedar", "shimmer"] },
    custom: { model: "gpt-realtime", voices: ["alloy", "echo", "shimmer", "Aoede"] },
  };

  function populateLiveVoiceOptions(provider, selectedVoice = "") {
    if (!drawerLiveVoice) return;
    const spec = liveCfgState?.providersInfo?.providers?.find((x) => x.id === provider);
    const voices = Array.isArray(spec?.voices) && spec.voices.length ? spec.voices : (LIVE_DEFAULTS[provider]?.voices || ["alloy"]);
    drawerLiveVoice.textContent = "";
    for (const v of voices) {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      if (v === selectedVoice) opt.selected = true;
      drawerLiveVoice.appendChild(opt);
    }
    if (selectedVoice && !voices.includes(selectedVoice)) {
      const opt = document.createElement("option");
      opt.value = selectedVoice;
      opt.textContent = selectedVoice;
      opt.selected = true;
      drawerLiveVoice.appendChild(opt);
    }
  }

  function syncLiveConfigUi() {
    const cfg = liveCfgState;
    const prov = (drawerLiveProvider?.value || cfg?.provider || "qwen").trim().toLowerCase();
    if (drawerLiveWsWrap) drawerLiveWsWrap.hidden = prov !== "custom";
    if (drawerLiveReuseRow) drawerLiveReuseRow.hidden = prov === "custom";
    if (drawerLiveReuseHint && cfg) {
      drawerLiveReuseHint.textContent = cfg.canReuseChatKey
        ? "已检测到上方同厂商对话 Key，开启后将自动复用。"
        : "若对话 AI 已配置同厂商官方 Key，开启后可直接复用；也可在下方填独立 Key。";
    }
    if (drawerLiveStatus && cfg) {
      if (!cfg.enabled) {
        drawerLiveStatus.textContent = "已关闭云端实时语音。";
      } else if (cfg.available) {
        const keyNote = cfg.hasIndependentKey ? `独立 Key (${cfg.apiKeyMask})` : "复用环境/对话 Key";
        drawerLiveStatus.textContent = `✓ 已就绪：${cfg.label || cfg.provider} · ${cfg.model} · ${keyNote}`;
      } else {
        drawerLiveStatus.textContent = "未配置可用语音 Key（对话用 CNB 默认免费模型时，需在此单独配语音 Key）。";
      }
    }
  }

  function applyLiveConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    liveCfgState = cfg;
    if (drawerLiveEnabledToggle) drawerLiveEnabledToggle.checked = cfg.enabled !== false;
    if (drawerLiveProvider && cfg.provider) drawerLiveProvider.value = cfg.provider;
    if (drawerLiveWsUrl) drawerLiveWsUrl.value = cfg.wsUrl || "";
    if (drawerLiveModel) drawerLiveModel.value = cfg.model || LIVE_DEFAULTS[cfg.provider]?.model || "";
    if (drawerLiveReuseToggle) drawerLiveReuseToggle.checked = cfg.reuseChatKey !== false;
    populateLiveVoiceOptions(cfg.provider || "qwen", cfg.voice || "");
    syncLiveConfigUi();
  }

  async function loadLiveConfig() {
    try {
      const res = await fetch(withTicket("./live/config"), { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok !== false) applyLiveConfig(data);
    } catch {}
  }

  async function saveLiveConfig() {
    if (liveBusy) return;
    liveBusy = true;
    if (drawerLiveSaveBtn) drawerLiveSaveBtn.disabled = true;
    if (drawerLiveStatus) drawerLiveStatus.textContent = "正在保存并热生效语音配置…";
    try {
      const provider = drawerLiveProvider?.value || "qwen";
      const payload = {
        enabled: drawerLiveEnabledToggle ? drawerLiveEnabledToggle.checked : true,
        provider,
        model: (drawerLiveModel?.value || "").trim(),
        voice: drawerLiveVoice?.value || "",
        wsUrl: provider === "custom" ? (drawerLiveWsUrl?.value || "").trim() : "",
        reuseChatKey: drawerLiveReuseToggle ? drawerLiveReuseToggle.checked : true,
      };
      const key = (drawerLiveApiKey?.value || "").trim();
      if (key) payload.apiKey = key;
      const res = await fetch(withTicket("./live/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        if (drawerLiveStatus) drawerLiveStatus.textContent = `保存失败：${data.error || `HTTP ${res.status}`}`;
        showToast(`语音配置保存失败：${data.error || `HTTP ${res.status}`}`, 2600);
        return;
      }
      if (drawerLiveApiKey) drawerLiveApiKey.value = "";
      if (data.config) applyLiveConfig(data.config);
      showToast("实时语音配置已热生效", 1800);
    } catch (err) {
      if (drawerLiveStatus) drawerLiveStatus.textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      liveBusy = false;
      if (drawerLiveSaveBtn) drawerLiveSaveBtn.disabled = false;
    }
  }

  async function testLiveConfig() {
    if (liveBusy) return;
    liveBusy = true;
    if (drawerLiveTestBtn) drawerLiveTestBtn.disabled = true;
    if (drawerLiveStatus) drawerLiveStatus.textContent = "正在发起实时语音 WebSocket 握手校验（零音频消耗）…";
    try {
      const provider = drawerLiveProvider?.value || "qwen";
      const payload = {
        provider,
        model: (drawerLiveModel?.value || "").trim(),
        voice: drawerLiveVoice?.value || "",
        wsUrl: provider === "custom" ? (drawerLiveWsUrl?.value || "").trim() : "",
      };
      const key = (drawerLiveApiKey?.value || "").trim();
      if (key) payload.apiKey = key;
      const res = await fetch(withTicket("./live/test"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
      if (drawerLiveStatus) {
        drawerLiveStatus.textContent = data.ok ? `✓ ${data.message}` : `✕ ${data.message || "语音握手校验失败"}`;
      }
      showToast(data.ok ? data.message : (data.message || "语音握手校验失败"), 2600);
    } catch (err) {
      if (drawerLiveStatus) drawerLiveStatus.textContent = `校验失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      liveBusy = false;
      if (drawerLiveTestBtn) drawerLiveTestBtn.disabled = false;
    }
  }
  const THEME_STORAGE_KEY = "clouddive.viewer.theme";
  let viewerThemeMode = "dark";
  try {
    const savedTheme = (storage || window.localStorage)?.getItem?.(THEME_STORAGE_KEY);
    if (savedTheme === "light" || savedTheme === "dark" || savedTheme === "auto") {
      viewerThemeMode = savedTheme;
    }
  } catch {}

  function applyViewerTheme(mode = viewerThemeMode, { persist = false } = {}) {
    const normalized = mode === "light" || mode === "auto" ? mode : "dark";
    viewerThemeMode = normalized;
    if (persist) {
      try { (storage || window.localStorage)?.setItem?.(THEME_STORAGE_KEY, normalized); } catch {}
    }
    const prefersLight = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)").matches
      : false;
    const effective = normalized === "auto" ? (prefersLight ? "light" : "dark") : normalized;
    try {
      document.documentElement.dataset.theme = effective;
    } catch {}
    if (drawerThemePresets) {
      for (const btn of drawerThemePresets.querySelectorAll("button[data-theme-mode]")) {
        btn.classList.toggle("active", btn.dataset.themeMode === normalized);
      }
    }
  }

  function syncFpsUi() {
    const disabled = fpsSwitching || getLifecyclePhase?.() !== "running";
    if (drawerFpsPresets) {
      for (const btn of drawerFpsPresets.querySelectorAll("button[data-fps-mode]")) {
        const val = btn.dataset.fpsMode || "auto";
        btn.classList.toggle("active", String(currentFpsMode) === val);
        btn.disabled = disabled;
        if (val === "auto") {
          btn.textContent = `自动 (${currentAutoFps}fps)`;
        }
      }
    }
    if (drawerFpsStatus) {
      if (fpsSwitching) {
        drawerFpsStatus.textContent = "正在热切推流帧率…";
      } else if (String(currentFpsMode) === "60" && currentCpuCount <= 4) {
        drawerFpsStatus.textContent = `当前 ${currentCpuCount} 核 · 手动 60fps（软编负载偏高，若网页卡顿建议切回自动 ${currentAutoFps}fps）`;
      } else if (String(currentFpsMode) === "auto") {
        drawerFpsStatus.textContent = `当前 ${currentCpuCount} 核 · 自动匹配 ${currentEffectiveFps}fps（2核→20 / 4·8核→30 / 16核+→60，2K 封顶 30fps）`;
      } else {
        drawerFpsStatus.textContent = `当前 ${currentCpuCount} 核 · 手动锁定 ${currentEffectiveFps}fps（自动推荐 ${currentAutoFps}fps）`;
      }
    }
  }

  function applyFpsMeta(meta = {}) {
    if (!meta || typeof meta !== "object") return;
    if (meta.fpsMode !== undefined && meta.fpsMode !== null) {
      currentFpsMode = String(meta.fpsMode).toLowerCase() === "auto" ? "auto" : String(meta.fpsMode);
    }
    if (Number.isFinite(Number(meta.fps)) && Number(meta.fps) > 0) {
      currentEffectiveFps = Math.round(Number(meta.fps));
    }
    if (Number.isFinite(Number(meta.autoFps)) && Number(meta.autoFps) > 0) {
      currentAutoFps = Math.round(Number(meta.autoFps));
    }
    if (Number.isFinite(Number(meta.cpuCount)) && Number(meta.cpuCount) > 0) {
      currentCpuCount = Math.round(Number(meta.cpuCount));
    } else if (Number.isFinite(Number(meta.cpus)) && Number(meta.cpus) > 0) {
      currentCpuCount = Math.round(Number(meta.cpus));
    }
    syncFpsUi();
  }

  async function requestFpsChange(mode) {
    if (fpsSwitching || getLifecyclePhase?.() !== "running") return;
    fpsSwitching = true;
    syncFpsUi();
    try {
      const res = await fetch(withTicket("./fps"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fpsMode: mode === "auto" ? "auto" : Number(mode) }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        showToast(`切换帧率失败：${data.error || `HTTP ${res.status}`}`, 2400);
        return;
      }
      applyFpsMeta(data);
      showToast(
        data.fpsMode === "auto"
          ? `已切为自动帧率（当前 ${data.fps}fps）`
          : `已切换推流帧率为 ${data.fps}fps`,
        1800,
      );
    } catch (err) {
      showToast(`切换帧率失败：${err instanceof Error ? err.message : String(err)}`, 2200);
    } finally {
      fpsSwitching = false;
      syncFpsUi();
    }
  }

  function syncResolutionUi() {
    const desk = getDesktopSize?.() || { width: 1920, height: 1080 };
    const curSpec = `${desk.width}x${desk.height}`;
    const disabled = !resolutionSwitchable || resolutionSwitching || getLifecyclePhase?.() !== "running";
    if (drawerResPresets) {
      for (const btn of drawerResPresets.querySelectorAll("button[data-res]")) {
        const spec = btn.dataset.res || "";
        btn.classList.toggle("active", spec === curSpec);
        btn.disabled = disabled;
      }
    }
    if (drawerResFitBtn) {
      drawerResFitBtn.disabled = disabled;
      drawerResFitBtn.textContent = resolutionSwitching ? "切换中…" : "适配窗口";
    }
    if (drawerResStatus) {
      if (resolutionSwitching) {
        drawerResStatus.textContent = "正在无重启切换分辨率并重建视频流…";
      } else if (resolutionSwitchable) {
        drawerResStatus.textContent = `当前 ${desk.width}×${desk.height}（Xtigervnc 支持无重启热切，点击预设或「适配窗口」即时生效）`;
      } else {
        drawerResStatus.textContent = `当前 ${desk.width}×${desk.height}（Xvfb 启动期生效；如需热切请启用 Xtigervnc 或重启更改 CLOUDDIVE_RESOLUTION）`;
      }
    }
  }

  async function requestResolutionChange(specOrDims) {
    if (!resolutionSwitchable || resolutionSwitching) return;
    if (getLifecyclePhase?.() !== "running") return;
    const payload =
      typeof specOrDims === "string"
        ? { resolution: specOrDims }
        : { width: specOrDims?.width, height: specOrDims?.height };
    resolutionSwitching = true;
    syncResolutionUi();
    try {
      const res = await fetch(withTicket("./resolution"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        if (typeof data.resolutionSwitchable === "boolean") {
          resolutionSwitchable = data.resolutionSwitchable;
        }
        if (typeof data.displayBackend === "string" && data.displayBackend) {
          displayBackend = data.displayBackend;
        }
        showToast(`切换分辨率失败：${data.error || `HTTP ${res.status}`}`, 2600);
        return;
      }
      // Update local state directly from the response metadata (never triggering a redundant
      // synchronous probeGatewayState round-trip after a live resolution switch).
      resolutionSwitching = false;
      onResolutionApplied?.(data);
      applyResolutionMeta(data);
      showToast(
        data.changed === false
          ? `当前已是 ${data.width}×${data.height}`
          : `分辨率已无重启切换为 ${data.width}×${data.height}`,
        2000,
      );
    } catch (err) {
      showToast(`切换分辨率失败：${err instanceof Error ? err.message : String(err)}`, 2400);
    } finally {
      resolutionSwitching = false;
      syncResolutionUi();
    }
  }

  function syncAudioUi() {
    const st = getAudioState?.() || { enabled: false, available: false, connected: false, mutedByVoice: false, voiceActive: false };
    if (drawerAudioToggle) {
      drawerAudioToggle.checked = Boolean(st.enabled);
      drawerAudioToggle.disabled = !st.available || getLifecyclePhase?.() !== "running";
    }
    if (drawerAudioStatus) {
      if (!st.available) {
        drawerAudioStatus.textContent = "容器远程音频未就绪（PulseAudio 未运行或 CLOUDDIVE_AUDIO=0）。";
      } else if (st.voiceActive || st.mutedByVoice) {
        drawerAudioStatus.textContent = "实时语音副驾运行中：为避免回声啸叫，桌面音频已自动静音（停止语音后可重新开启）。";
      } else if (st.enabled) {
        drawerAudioStatus.textContent = st.connected
          ? "正在通过 Web Audio API 低延迟播放桌面声音（关闭后容器 2 秒内停采）。"
          : "正在连接 /viewer/audio 音频通道…";
      } else {
        drawerAudioStatus.textContent = "已静音（按需采集 PulseAudio 虚拟声卡；无人收听时容器 0% 额外开销）。";
      }
    }
  }

  function syncSettingsUi() {
    syncFpsUi();
    applyViewerTheme(viewerThemeMode);
    if (drawerOverlayLocalToggle) drawerOverlayLocalToggle.checked = Boolean(isOverlayVisible?.());
    if (drawerAutoOverlayServerToggle) drawerAutoOverlayServerToggle.checked = serverAutoOverlay;
    if (drawerAutoReturnToggle) {
      drawerAutoReturnToggle.checked = serverAutoReturnMs > 0;
      drawerAutoReturnToggle.disabled = getLifecyclePhase?.() !== "running";
    }
    if (drawerAutoReturnStatus) {
      if (serverAutoReturnMs > 0) {
        const secs = Math.round(serverAutoReturnMs / 1000);
        drawerAutoReturnStatus.textContent = `当前开启（${secs}s 无键鼠操作自动交还给 AI，外部 handoff 等待期间不生效）。`;
      } else {
        drawerAutoReturnStatus.textContent = "已关闭（仅发送新指令时自动接管，或手动点击 Return to Agent 交还）。";
      }
    }
    const sc = getShortcutSettings?.() || {
      unloadGuard: true,
      keyboardLockEnabled: true,
      keyboardLockSupported: false,
      keyboardLockActive: false,
    };
    const modCopy = formatPlatformShortcut(clientPlatform, "C");
    const modPaste = formatPlatformShortcut(clientPlatform, "V");
    const modClose = formatPlatformShortcut(clientPlatform, "W");
    const modReload = formatPlatformShortcut(clientPlatform, "R");
    if (drawerUnloadGuardToggle) {
      drawerUnloadGuardToggle.checked = Boolean(sc.unloadGuard);
    }
    if (drawerUnloadGuardStatus) {
      drawerUnloadGuardStatus.textContent = sc.unloadGuard
        ? `已开启：接管云桌面或 AI/语音活跃时，误按 ${modClose}、${modReload} 或关闭标签将弹确认框。`
        : "已关闭：关闭或刷新本页不再弹出二次确认。";
    }
    if (drawerKeyboardLockToggle) {
      drawerKeyboardLockToggle.checked = Boolean(sc.keyboardLockEnabled);
      drawerKeyboardLockToggle.disabled = !sc.keyboardLockSupported;
    }
    if (drawerKeyboardLockStatus) {
      if (!sc.keyboardLockSupported) {
        drawerKeyboardLockStatus.textContent =
          "当前浏览器不支持全屏直通（仅 Chrome/Edge 支持）；请用顶部「快捷键」面板一键发送，或点「按住组合」再敲键盘。";
      } else if (sc.keyboardLockActive) {
        drawerKeyboardLockStatus.textContent =
          `当前已激活直通：${modClose}/T/N/R/Tab 与 Esc 正直达云端桌面（长按 Esc 可退出全屏）。`;
      } else if (sc.keyboardLockEnabled) {
        drawerKeyboardLockStatus.textContent =
          "已就绪：进入全屏并接管云桌面时自动启用直通，退出全屏或切去聊天框自动释放。";
      } else {
        drawerKeyboardLockStatus.textContent =
          "已关闭：全屏时保持浏览器默认快捷键，仍可通过「快捷键」面板发送组合键。";
      }
    }
    if (drawerClipAutoSyncToggle) {
      drawerClipAutoSyncToggle.checked = autoSyncCloudToLocal;
    }
    if (drawerClipAutoSyncStatus) {
      drawerClipAutoSyncStatus.textContent = autoSyncCloudToLocal
        ? `已开启：云端 ${modCopy}、右键复制文字或图片都会实时同步到本机（Chrome/Edge 免弹窗直写；Safari 拦截时自动弹一键同步条）。`
        : "已关闭：需手动在「剪贴板」面板拉取云端复制内容。";
    }
    if (drawerClipAutoPushToggle) {
      drawerClipAutoPushToggle.checked = autoPushLocalToCloud;
      drawerClipAutoPushToggle.disabled = typeof navigator === "undefined" || !navigator.clipboard?.readText;
    }
    if (drawerClipAutoPushStatus) {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        drawerClipAutoPushStatus.textContent = `当前浏览器不支持后台读取本机剪贴板；直接按 ${modPaste} 仍可零弹窗粘贴文字与截图。`;
      } else if (autoPushLocalToCloud) {
        drawerClipAutoPushStatus.textContent = `已开启：切回云桌面窗口时自动同步本机剪贴板，支持直接右键粘贴（同时支持 ${modPaste} 粘贴文字和截图）。`;
      } else {
        drawerClipAutoPushStatus.textContent = `默认关闭免弹权限框；直接按 ${modPaste} 已支持零弹窗粘贴本机文字与截图，需要右键粘贴时可开启。`;
      }
    }
    syncResolutionUi();
    syncAudioUi();
    syncPowerUi();
  }

  function resolveSelfShutdownInfo() {
    if (selfShutdownInfo && typeof selfShutdownInfo === "object") return selfShutdownInfo;
    if (lastGatewayState?.selfShutdown && typeof lastGatewayState.selfShutdown === "object") {
      return lastGatewayState.selfShutdown;
    }
    return {
      supported: true,
      backend: lastGatewayState?.backend || "cnb",
      ephemeral: Boolean(lastGatewayState?.ephemeral),
      restoreFailed: Boolean(lastGatewayState?.health?.restoreFailed),
    };
  }

  function syncPowerUi() {
    const info = resolveSelfShutdownInfo();
    const running = !getLifecyclePhase || getLifecyclePhase() === "running";
    if (drawerPowerBadge) {
      if (!info.supported) {
        drawerPowerBadge.className = "drawer-pill warn";
        drawerPowerBadge.textContent = "仅外部关机";
      } else if (info.ephemeral) {
        drawerPowerBadge.className = "drawer-pill warn";
        drawerPowerBadge.textContent = "临时模式";
      } else {
        drawerPowerBadge.className = "drawer-pill ok";
        drawerPowerBadge.textContent = "可一键关机";
      }
    }
    if (drawerSaveNowBtn) {
      drawerSaveNowBtn.hidden = Boolean(info.ephemeral);
      drawerSaveNowBtn.disabled = saveNowBusy || shutdownBusy || !running;
      drawerSaveNowBtn.textContent = saveNowBusy ? "存档中…" : "立即存档";
    }
    if (drawerShutdownBtn) {
      drawerShutdownBtn.disabled = shutdownBusy || saveNowBusy || !running;
      drawerShutdownBtn.textContent = info.ephemeral ? "⏻ 立即关机" : "⏻ 存档并关机";
    }
    if (drawerPowerHint) {
      if (!info.supported) {
        drawerPowerHint.textContent = "当前环境未配置云端自停机凭证（如本地 Docker），请在外部终端或控制台停止容器。";
      } else if (info.ephemeral) {
        drawerPowerHint.textContent = "当前为临时体验模式：关机将直接销毁实例并释放算力，不上传存档。";
      } else if (info.restoreFailed) {
        drawerPowerHint.textContent = "本次启动恢复存档失败：为保护远端历史存档，关机将跳过覆盖上传并释放算力。";
      } else {
        drawerPowerHint.textContent = "关机前自动加密保存登录态与工作区，停机后立即释放云端算力。";
      }
    }
  }

  async function handleSaveNow() {
    if (saveNowBusy || shutdownBusy) return;
    if (getLifecyclePhase && getLifecyclePhase() !== "running") return;
    saveNowBusy = true;
    syncPowerUi();
    try {
      const res = await fetch(withTicket("./save"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ restartChrome: true }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data?.ok === false) {
        showToast(`立即存档失败：${data?.error || `HTTP ${res.status}`}`, 3000);
        return;
      }
      if (data.skipped) {
        showToast(`已跳过存档（${data.reason || "无需上传"}）`, 2200);
      } else {
        const archiveLabel = data.archive ? `：${data.archive}` : "";
        showToast(`✓ 加密存档完成${archiveLabel}`, 2400);
      }
    } catch (err) {
      showToast(`立即存档异常：${err instanceof Error ? err.message : String(err)}`, 2800);
    } finally {
      saveNowBusy = false;
      syncPowerUi();
    }
  }

  function closeShutdownModal() {
    if (shutdownBusy) return;
    shutdownOpen = false;
    if (shutdownBackdrop) shutdownBackdrop.style.display = "none";
  }

  function renderShutdownModalState({ errorText = "", showSkipSave = false } = {}) {
    const info = resolveSelfShutdownInfo();
    const backendLabel = info.backend === "github" ? "GitHub Codespace" : "CNB 云主机";
    if (shutdownTargetPill) {
      shutdownTargetPill.className = `drawer-pill ${info.supported ? (info.ephemeral ? "warn" : "ok") : "warn"}`;
      shutdownTargetPill.textContent = !info.supported
        ? "未配置自停机"
        : info.ephemeral
          ? `${backendLabel} · 临时`
          : backendLabel;
    }
    if (shutdownModalDesc) {
      if (!info.supported) {
        shutdownModalDesc.textContent =
          "当前环境未配置云端自停机凭证（如本地 Docker 运行），无法从网页直接停机；请在宿主机终端或外部控制台停止容器。";
      } else if (info.ephemeral) {
        shutdownModalDesc.textContent =
          "当前为临时体验模式，关机将直接停止并销毁云端实例，不会保存浏览器数据或工作区文件。";
      } else if (info.restoreFailed) {
        shutdownModalDesc.textContent =
          "检测到本次启动恢复存档失败：为保护远端历史存档，本次关机将跳过覆盖上传并直接释放算力。";
      } else {
        shutdownModalDesc.textContent =
          "将先加密保存浏览器登录态与 /workspace 文件，存档完成后自动关机并释放云端算力。";
      }
    }
    if (shutdownModalError) {
      shutdownModalError.hidden = !errorText;
      shutdownModalError.textContent = errorText;
    }
    if (shutdownSkipSaveBtn) {
      shutdownSkipSaveBtn.hidden = !showSkipSave || !info.supported || info.ephemeral;
      shutdownSkipSaveBtn.disabled = shutdownBusy;
    }
    if (shutdownConfirmBtn) {
      shutdownConfirmBtn.hidden = !info.supported;
      shutdownConfirmBtn.disabled = shutdownBusy || !info.supported;
      shutdownConfirmBtn.textContent = shutdownBusy
        ? "正在关机…"
        : info.ephemeral || info.restoreFailed
          ? "⏻ 立即关机"
          : "⏻ 存档并关机";
    }
    if (shutdownCancelBtn) shutdownCancelBtn.disabled = shutdownBusy;
    if (shutdownCloseBtn) shutdownCloseBtn.disabled = shutdownBusy;
  }

  async function openShutdownModal() {
    if (!shutdownBackdrop) return;
    if (getLifecyclePhase && getLifecyclePhase() !== "running") return;
    closePreviewModal();
    closeFeedbackModal();
    shutdownOpen = true;
    renderShutdownModalState({ errorText: "", showSkipSave: false });
    shutdownBackdrop.style.display = "flex";
    if (!selfShutdownInfo) {
      await refreshState({ force: true }).catch(() => {});
      if (shutdownOpen) renderShutdownModalState({ errorText: "", showSkipSave: false });
    }
    (shutdownConfirmBtn && !shutdownConfirmBtn.hidden ? shutdownConfirmBtn : shutdownCancelBtn)?.focus?.({
      preventScroll: true,
    });
  }

  async function executeShutdown({ skipSave = false } = {}) {
    if (shutdownBusy) return;
    if (getLifecyclePhase && getLifecyclePhase() !== "running") return;
    shutdownBusy = true;
    renderShutdownModalState({ errorText: "", showSkipSave: false });
    syncPowerUi();
    // Hide the confirmation modal so the server's frosted lifecycle overlay ("正在保存并关机…") is clearly visible.
    shutdownOpen = false;
    if (shutdownBackdrop) shutdownBackdrop.style.display = "none";
    try {
      const res = await fetch(withTicket("./shutdown"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, skipSave: Boolean(skipSave) }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data?.ok === false) {
        const errMsg = data?.error || `关机请求失败 (HTTP ${res.status})`;
        const isSaveFailure = data?.code === "SAVE_FAILED" || data?.stage === "save";
        shutdownBusy = false;
        syncPowerUi();
        shutdownOpen = true;
        renderShutdownModalState({
          errorText: isSaveFailure
            ? `存档失败，已中止关机以保护数据：${errMsg}`
            : `关机失败：${errMsg}`,
          showSkipSave: isSaveFailure,
        });
        if (shutdownBackdrop) shutdownBackdrop.style.display = "flex";
        return;
      }
      onLifecycleUpdate?.({
        phase: "shutting_down",
        willShutdown: true,
        archive: data?.save?.archive || null,
        archiveSkipped: Boolean(data?.archiveSkipped),
        reason: "viewer-shutdown",
      });
    } catch (err) {
      // Container self-stop can close the reverse proxy connection right after SSE transitions to shutting_down.
      if (getLifecyclePhase && getLifecyclePhase() !== "running") {
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      shutdownBusy = false;
      syncPowerUi();
      shutdownOpen = true;
      renderShutdownModalState({ errorText: `关机请求异常：${errMsg}`, showSkipSave: false });
      if (shutdownBackdrop) shutdownBackdrop.style.display = "flex";
    } finally {
      if (getLifecyclePhase && getLifecyclePhase() === "running") {
        shutdownBusy = false;
        syncPowerUi();
      }
    }
  }

  function renderStateGrid(state) {
    if (!drawerStateGrid) return;
    const s = state || lastGatewayState;
    drawerStateGrid.textContent = "";
    if (!s) {
      const empty = document.createElement("div");
      empty.className = "drawer-empty";
      empty.textContent = "加载状态中…";
      drawerStateGrid.appendChild(empty);
      return;
    }
    const addRow = (label, valueOrNode) => {
      const k = document.createElement("div");
      k.className = "k";
      k.textContent = label;
      const v = document.createElement("div");
      v.className = "v";
      if (valueOrNode instanceof Node) v.appendChild(valueOrNode);
      else v.textContent = String(valueOrNode ?? "-");
      drawerStateGrid.appendChild(k);
      drawerStateGrid.appendChild(v);
    };

    const desk = getDesktopSize?.() || { width: 1920, height: 1080 };
    addRow("镜像版本", s.version ? `v${s.version}` : "legacy");
    addRow("镜像 SHA", formatShortSha(s.imageSha));
    addRow("构建时间", s.builtAt || "开发构建");
    addRow("运行模式", s.ephemeral ? "临时模式 (Ephemeral)" : "持久化模式 (Persistent)");
    const secUser = s.desktopUser || "root";
    addRow("安全模式", s.dropPrivileges ? `非 root 降权 (${secUser})` : `兼容模式 (${secUser})`);
    addRow("分辨率", `${s.width || desk.width}×${s.height || desk.height}`);
    const be = s.displayBackend || displayBackend || "xvfb";
    addRow("显示后端", be === "xtigervnc" ? "Xtigervnc（支持热切）" : "Xvfb（启动期生效）");
    addRow(
      "远程音频",
      s.audioEnabled === false ? "已关闭 (CLOUDDIVE_AUDIO=0)" : s.audioAvailable ? "PulseAudio 就绪（按需采集）" : "未检测到 PulseAudio",
    );
    addRow("Dock 任务栏", s.hideDock ? "自动隐藏 (autohide=1)" : "常驻显示 (autohide=0)");
    addRow("时区 (TZ)", s.timezone || "默认 (UTC)");
    addRow("语言 (LANG)", s.lang || "C.UTF-8");
    addRow("浏览器代理", s.proxyConfigured ? (s.proxyRedacted || "已配置（已脱敏）") : "未配置");
    const idleMin = Number(s.idleTimeoutMs) > 0 ? `${Math.round(s.idleTimeoutMs / 60000)} 分钟` : "已关闭";
    const idleCur = Number.isFinite(Number(s.idleMs)) ? `（已闲置 ${Math.round(s.idleMs / 1000)}s）` : "";
    addRow("闲置关机", `${idleMin}${Number(s.idleTimeoutMs) > 0 ? idleCur : ""}`);
    const retMs = typeof s.autoReturnMs === "number" ? s.autoReturnMs : serverAutoReturnMs;
    addRow("空闲交还", retMs > 0 ? `${Math.round(retMs / 1000)}s 无操作交还给 AI` : "已关闭");

    const h = s.health || {};
    const pills = document.createElement("div");
    pills.className = "drawer-health-pills";
    for (const [lbl, ok] of [
      ["Ready", Boolean(h.ready)],
      ["Chrome", Boolean(h.chrome)],
      ["Viewer", Boolean(h.viewer)],
      ["Daemon", Boolean(h.runtime)],
    ]) {
      const sp = document.createElement("span");
      sp.className = `drawer-pill ${ok ? "ok" : "warn"}`;
      sp.textContent = ok ? `${lbl}: OK` : `${lbl}: --`;
      pills.appendChild(sp);
    }
    addRow("服务健康", pills);
  }

  async function refreshState({ force = false } = {}) {
    if (!force && lastGatewayState && Date.now() - lastStateFetchedAt < 3000) {
      return;
    }
    if (refreshStateInFlight && !force) {
      return refreshStateInFlight;
    }
    const reqResEpoch = resolutionMetaEpoch;
    const req = Promise.resolve()
      .then(() => probeGatewayState?.())
      .then((probe) => {
        if (probe?.reachable && probe.data) {
          let merged = probe.data;
          // Preserve fresher local resolution metadata if a switch completed while probe was in flight.
          if (resolutionMetaEpoch !== reqResEpoch && latestResolutionMeta) {
            merged = {
              ...probe.data,
              width: latestResolutionMeta.width ?? probe.data.width,
              height: latestResolutionMeta.height ?? probe.data.height,
              resolution: latestResolutionMeta.resolution ?? probe.data.resolution,
              displayBackend,
              resolutionSwitchable,
            };
          }
          applyGatewayStateMeta(merged);
        }
      })
      .finally(() => {
        if (refreshStateInFlight === req) refreshStateInFlight = null;
      });
    refreshStateInFlight = req;
    return req;
  }

  function applyGatewayStateMeta(data) {
    if (!data || typeof data !== "object") return;
    lastGatewayState = data;
    lastStateFetchedAt = Date.now();
    if (typeof data.autoOverlay === "boolean") serverAutoOverlay = data.autoOverlay;
    if (typeof data.autoReturnMs === "number") serverAutoReturnMs = data.autoReturnMs;
    if (typeof data.resolutionSwitchable === "boolean") resolutionSwitchable = data.resolutionSwitchable;
    if (typeof data.displayBackend === "string" && data.displayBackend) displayBackend = data.displayBackend;
    if (typeof data.audioAvailable === "boolean") onAudioAvailability?.(data.audioAvailable);
    if (data.selfShutdown && typeof data.selfShutdown === "object") {
      selfShutdownInfo = { ...data.selfShutdown };
    }
    if (typeof data.workspaceDir === "string" && data.workspaceDir) {
      drawerWorkspaceRoot = data.workspaceDir;
      if (drawerJumpRoot) drawerJumpRoot.textContent = drawerWorkspaceRoot;
    }
    syncSettingsUi();
    renderStateGrid(data);
  }

  function applyResolutionMeta(meta) {
    if (!meta || typeof meta !== "object") return;
    resolutionMetaEpoch += 1;
    if (typeof meta.resolutionSwitchable === "boolean") resolutionSwitchable = meta.resolutionSwitchable;
    if (typeof meta.displayBackend === "string" && meta.displayBackend) displayBackend = meta.displayBackend;
    if (meta.width && meta.height) {
      const nextRes = meta.resolution || `${meta.width}x${meta.height}`;
      latestResolutionMeta = {
        width: meta.width,
        height: meta.height,
        resolution: nextRes,
        displayBackend,
        resolutionSwitchable,
      };
      if (lastGatewayState) {
        lastGatewayState = {
          ...lastGatewayState,
          ...latestResolutionMeta,
        };
        renderStateGrid(lastGatewayState);
      }
    }
    syncResolutionUi();
  }

  // -------------------------------------------------------------------------
  // In-Drawer Inline Dialog (New Folder / Rename / Delete Confirm — no native prompt/confirm)
  // -------------------------------------------------------------------------
  function closeInlineDialog(result = null) {
    if (drawerInlineDialog) drawerInlineDialog.hidden = true;
    const resolveFn = activeDialogResolve;
    activeDialogResolve = null;
    if (resolveFn) resolveFn(result);
  }

  function openInlineDialog({
    title,
    desc = "",
    inputValue = null,
    placeholder = "",
    confirmLabel = "确认",
    danger = false,
  }) {
    closeInlineDialog(null);
    return new Promise((resolveDialog) => {
      activeDialogResolve = resolveDialog;
      drawerDialogTitle.textContent = title;
      drawerDialogDesc.textContent = desc;
      drawerDialogDesc.hidden = !desc;
      const needsInput = inputValue !== null;
      drawerDialogInput.hidden = !needsInput;
      if (needsInput) {
        drawerDialogInput.value = String(inputValue);
        drawerDialogInput.placeholder = placeholder;
      }
      drawerDialogConfirmBtn.textContent = confirmLabel;
      drawerDialogConfirmBtn.className = danger ? "drawer-btn danger" : "drawer-btn primary";
      drawerInlineDialog.hidden = false;
      if (needsInput) {
        drawerDialogInput.focus();
        drawerDialogInput.select();
      } else {
        drawerDialogConfirmBtn.focus();
      }
    });
  }

  drawerDialogCancelBtn?.addEventListener("click", () => closeInlineDialog(null));
  drawerDialogConfirmBtn?.addEventListener("click", () => {
    if (drawerDialogInput && !drawerDialogInput.hidden) {
      closeInlineDialog(drawerDialogInput.value);
    } else {
      closeInlineDialog(true);
    }
  });
  drawerDialogInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      closeInlineDialog(drawerDialogInput.value);
    }
  });

  // -------------------------------------------------------------------------
  // Read-only Safe File Preview Modal (Text + Raster Image Zoom)
  // -------------------------------------------------------------------------
  function closePreviewModal() {
    previewOpen = false;
    previewCurrentText = "";
    previewImgZoomed = false;
    if (previewObjectUrl) {
      try { URL.revokeObjectURL(previewObjectUrl); } catch {}
      previewObjectUrl = null;
    }
    if (previewBackdrop) previewBackdrop.style.display = "none";
    if (previewBody) previewBody.textContent = "";
  }

  async function openFilePreview(item) {
    if (!item || item.type !== "file") return;
    closePreviewModal();
    previewOpen = true;
    previewTitle.textContent = item.name;
    previewMeta.textContent = "加载预览中…";
    previewZoomBtn.hidden = true;
    previewCopyBtn.hidden = true;
    previewDownloadLink.href = withTicket(`./files/download?path=${encodeURIComponent(item.relPath)}`);
    previewDownloadLink.download = item.name;
    previewBody.textContent = "";
    const loading = document.createElement("div");
    loading.className = "drawer-empty";
    loading.textContent = "正在安全读取文件预览…";
    previewBody.appendChild(loading);
    previewBackdrop.style.display = "flex";
    previewBackdrop.focus({ preventScroll: true });

    try {
      const res = await fetch(withTicket(`./files/preview?path=${encodeURIComponent(item.relPath)}`), {
        cache: "no-store",
      });
      if (!previewOpen) return;
      const ctype = (res.headers.get("content-type") || "").toLowerCase();

      if (res.ok && ctype.startsWith("image/")) {
        const blob = await res.blob();
        if (!previewOpen) return;
        previewObjectUrl = URL.createObjectURL(blob);
        previewMeta.textContent = `${ctype.split(";")[0]} · ${formatBytesHuman(blob.size)}`;
        previewZoomBtn.hidden = false;
        previewZoomBtn.textContent = "放大 2x";
        previewBody.textContent = "";
        const wrap = document.createElement("div");
        wrap.className = "preview-img-wrap";
        const img = document.createElement("img");
        img.className = "preview-img";
        img.alt = item.name;
        img.src = previewObjectUrl;
        img.addEventListener("click", () => {
          previewImgZoomed = !previewImgZoomed;
          img.classList.toggle("zoomed", previewImgZoomed);
          previewZoomBtn.textContent = previewImgZoomed ? "适应窗口" : "放大 2x";
        });
        wrap.appendChild(img);
        previewBody.appendChild(wrap);
        return;
      }

      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        previewMeta.textContent = `无法在线预览 (${res.status})`;
        previewBody.textContent = "";
        const msg = document.createElement("div");
        msg.className = "drawer-empty";
        msg.textContent = data.error || `暂不支持预览该文件（HTTP ${res.status}），请点击右上角下载。`;
        previewBody.appendChild(msg);
        return;
      }

      previewCurrentText = String(data.content || "");
      const truncNote = data.truncated ? ` · 已截断至 ${formatBytesHuman(data.bytes)} / 共 ${formatBytesHuman(data.totalBytes)}` : "";
      previewMeta.textContent = `${data.mime || "text/plain"} · ${formatBytesHuman(data.bytes)}${truncNote}`;
      previewCopyBtn.hidden = false;
      previewBody.textContent = "";
      const pre = document.createElement("pre");
      pre.className = "preview-text";
      pre.textContent = previewCurrentText;
      previewBody.appendChild(pre);
    } catch (err) {
      if (!previewOpen) return;
      previewMeta.textContent = "预览失败";
      previewBody.textContent = "";
      const msg = document.createElement("div");
      msg.className = "drawer-empty";
      msg.textContent = `网络异常：${err instanceof Error ? err.message : String(err)}`;
      previewBody.appendChild(msg);
    }
  }

  previewCloseBtn?.addEventListener("click", closePreviewModal);
  previewBackdrop?.addEventListener("click", (e) => {
    if (e.target === previewBackdrop) closePreviewModal();
  });
  previewZoomBtn?.addEventListener("click", () => {
    const img = previewBody?.querySelector("img.preview-img");
    if (!img) return;
    previewImgZoomed = !previewImgZoomed;
    img.classList.toggle("zoomed", previewImgZoomed);
    previewZoomBtn.textContent = previewImgZoomed ? "适应窗口" : "放大 2x";
  });
  previewCopyBtn?.addEventListener("click", async () => {
    if (!previewCurrentText) return;
    try {
      await navigator.clipboard?.writeText(previewCurrentText);
      showToast("已复制预览文本", 1500);
    } catch {
      showToast("浏览器拒绝自动复制，请在预览区手动选中复制", 2000);
    }
  });

  // -------------------------------------------------------------------------
  // Feedback Modal (Auto-routed CNB / GitHub Issue Creation + AI Draft)
  // -------------------------------------------------------------------------
  function setFeedbackType(nextType) {
    feedbackType = ["feature", "bug", "ux", "question"].includes(nextType) ? nextType : "feature";
    if (!feedbackTypeGroup) return;
    for (const btn of feedbackTypeGroup.querySelectorAll("button[data-fb-type]")) {
      const active = btn.dataset.fbType === feedbackType;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
    }
  }

  function clearFeedbackResult() {
    if (!feedbackResultBox) return;
    feedbackResultBox.hidden = true;
    feedbackResultBox.className = "";
    if (feedbackResultMsg) feedbackResultMsg.textContent = "";
    if (feedbackResultActions) feedbackResultActions.textContent = "";
    if (feedbackResultHint) {
      feedbackResultHint.hidden = true;
      feedbackResultHint.textContent = "";
    }
  }

  function syncFeedbackMetaUi() {
    if (!feedbackMeta) return;
    const platLabel = feedbackMeta.platformLabel || (feedbackMeta.platform === "github" ? "GitHub" : "CNB");
    if (feedbackTargetPill) {
      feedbackTargetPill.textContent = `${platLabel} · ${feedbackMeta.repo}`;
      feedbackTargetPill.className = `drawer-pill ${feedbackMeta.canAutoCreate ? "ok" : "warn"}`;
      feedbackTargetPill.title = feedbackMeta.webIssuesUrl || "";
    }
    if (feedbackPlatformSelect) {
      feedbackPlatformSelect.hidden = !feedbackMeta.configurablePlatform;
      if (feedbackMeta.platform) feedbackPlatformSelect.value = feedbackMeta.platform;
    }
    if (feedbackSubmitBtn && !feedbackBusy) {
      feedbackSubmitBtn.textContent = `创建 ${platLabel} Issue`;
    }
    if (feedbackAiDraftBtn) {
      feedbackAiDraftBtn.disabled = feedbackBusy || !feedbackMeta.aiDraftAvailable;
      feedbackAiDraftBtn.title = feedbackMeta.aiDraftAvailable
        ? "使用当前已配置的 AI 对话模型将原始描述整理为规范 Issue 标题与正文"
        : "请先在「AI 对话」配置模型后再使用 AI 整理";
    }
    if (feedbackStatus && !feedbackBusy) {
      feedbackStatus.textContent = feedbackMeta.canAutoCreate
        ? `将自动提交到 ${platLabel} 仓库 ${feedbackMeta.repo}`
        : `将生成 ${platLabel} 仓库 ${feedbackMeta.repo} 的预填 Issue 链接`;
    }
    if (drawerFeedbackSummary) {
      drawerFeedbackSummary.textContent = `当前启动环境：${platLabel} → 自动路由至 ${feedbackMeta.repo}（绝不附带密钥或私有仓名）。`;
    }
  }

  async function loadFeedbackMeta(preferredPlatform = "") {
    try {
      const qs = preferredPlatform ? `?platform=${encodeURIComponent(preferredPlatform)}` : "";
      const res = await fetch(withTicket(`./feedback/meta${qs}`), { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        feedbackMeta = data;
        syncFeedbackMetaUi();
      }
    } catch {}
  }

  function closeFeedbackModal() {
    feedbackOpen = false;
    if (feedbackBackdrop) feedbackBackdrop.style.display = "none";
  }

  async function openFeedbackModal({ initialText = "", initialType = "" } = {}) {
    if (!feedbackBackdrop) return;
    closePreviewModal();
    closeShutdownModal();
    feedbackOpen = true;
    clearFeedbackResult();
    if (initialType) setFeedbackType(initialType);
    if (initialText && feedbackBodyInput && !feedbackBodyInput.value.trim()) {
      feedbackBodyInput.value = initialText;
    }
    feedbackBackdrop.style.display = "flex";
    await loadFeedbackMeta(feedbackPlatformSelect && !feedbackPlatformSelect.hidden ? feedbackPlatformSelect.value : "");
    feedbackBodyInput?.focus({ preventScroll: true });
  }

  function renderFeedbackResult(data) {
    if (!feedbackResultBox || !feedbackResultMsg || !feedbackResultActions) return;
    feedbackResultBox.hidden = false;
    feedbackResultActions.textContent = "";

    const platLabel = data.platformLabel || (data.platform === "github" ? "GitHub" : "CNB");
    if (data.created) {
      feedbackResultBox.className = "ok";
      feedbackResultMsg.textContent = `✓ 已自动创建 ${platLabel} Issue${data.number ? ` #${data.number}` : ""}：${data.title || ""}`;
      if (data.url) {
        const openLink = document.createElement("a");
        openLink.className = "drawer-btn mini primary";
        openLink.href = data.url;
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.textContent = `打开 ${platLabel} Issue ↗`;
        feedbackResultActions.appendChild(openLink);

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "drawer-btn mini";
        copyBtn.textContent = "复制链接";
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard?.writeText(data.url);
            showToast("已复制 Issue 链接", 1600);
          } catch {
            showToast("请手动右键复制链接", 1800);
          }
        });
        feedbackResultActions.appendChild(copyBtn);
      }
      if (feedbackResultHint) {
        feedbackResultHint.hidden = true;
        feedbackResultHint.textContent = "";
      }
      return;
    }

    feedbackResultBox.className = "warn";
    feedbackResultMsg.textContent = data.reason || `已为你生成 ${platLabel} 预填 Issue，点击下方按钮一键提交。`;
    if (data.fallbackUrl) {
      const prefillLink = document.createElement("a");
      prefillLink.className = "drawer-btn mini primary";
      prefillLink.href = data.fallbackUrl;
      prefillLink.target = "_blank";
      prefillLink.rel = "noopener noreferrer";
      prefillLink.textContent = `在 ${platLabel} 打开预填 Issue ↗`;
      feedbackResultActions.appendChild(prefillLink);
    }
    if (data.body) {
      const copyMdBtn = document.createElement("button");
      copyMdBtn.type = "button";
      copyMdBtn.className = "drawer-btn mini";
      copyMdBtn.textContent = "复制 Markdown";
      copyMdBtn.addEventListener("click", async () => {
        try {
          const full = data.title ? `# ${data.title}\n\n${data.body}` : data.body;
          await navigator.clipboard?.writeText(full);
          showToast("已复制 Issue 内容", 1600);
        } catch {
          showToast("复制失败，请手动复制", 1800);
        }
      });
      feedbackResultActions.appendChild(copyMdBtn);
    }
    if (feedbackResultHint) {
      feedbackResultHint.hidden = !data.permissionHint;
      feedbackResultHint.textContent = data.permissionHint || "";
    }
  }

  async function handleFeedbackAiDraft() {
    if (feedbackBusy) return;
    const rawText = String(feedbackBodyInput?.value || "").trim() || String(feedbackTitleInput?.value || "").trim();
    if (!rawText) {
      showToast("请先输入简要需求或问题描述", 1800);
      feedbackBodyInput?.focus({ preventScroll: true });
      return;
    }
    feedbackBusy = true;
    if (feedbackAiDraftBtn) feedbackAiDraftBtn.disabled = true;
    if (feedbackSubmitBtn) feedbackSubmitBtn.disabled = true;
    if (feedbackStatus) feedbackStatus.textContent = "AI 正在整理需求为规范 Issue…";
    clearFeedbackResult();
    try {
      const res = await fetch(withTicket("./feedback/draft"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: rawText, type: feedbackType }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const msg = data.error || `HTTP ${res.status}`;
        if (feedbackStatus) feedbackStatus.textContent = `AI 整理失败：${msg}`;
        showToast(`AI 整理失败：${msg}`, 2400);
        return;
      }
      if (data.type) setFeedbackType(data.type);
      if (feedbackTitleInput && data.title) feedbackTitleInput.value = data.title;
      if (feedbackBodyInput && data.body) feedbackBodyInput.value = data.body;
      if (feedbackStatus) feedbackStatus.textContent = `已由 ${data.model || "AI"} 整理完成，确认无误后点击创建 Issue`;
      showToast("AI 已整理好标题和需求正文", 1800);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (feedbackStatus) feedbackStatus.textContent = `AI 整理异常：${msg}`;
      showToast(`AI 整理异常：${msg}`, 2200);
    } finally {
      feedbackBusy = false;
      if (feedbackSubmitBtn) feedbackSubmitBtn.disabled = false;
      syncFeedbackMetaUi();
    }
  }

  async function handleFeedbackSubmit() {
    if (feedbackBusy) return;
    const title = String(feedbackTitleInput?.value || "").trim();
    const body = String(feedbackBodyInput?.value || "").trim();
    if (!title && !body) {
      showToast("请先填写需求描述或标题", 1800);
      feedbackBodyInput?.focus({ preventScroll: true });
      return;
    }
    feedbackBusy = true;
    if (feedbackSubmitBtn) {
      feedbackSubmitBtn.disabled = true;
      feedbackSubmitBtn.textContent = "提交中…";
    }
    if (feedbackAiDraftBtn) feedbackAiDraftBtn.disabled = true;
    clearFeedbackResult();
    const platLabel = feedbackMeta?.platformLabel || "目标仓库";
    if (feedbackStatus) feedbackStatus.textContent = `正在向 ${platLabel} 创建 Issue…`;
    try {
      const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "").slice(0, 120) : "";
      const platform =
        feedbackMeta?.configurablePlatform && feedbackPlatformSelect ? feedbackPlatformSelect.value : "";
      const res = await fetch(withTicket("./feedback"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: feedbackType,
          title,
          body,
          includeEnv: feedbackIncludeEnv ? Boolean(feedbackIncludeEnv.checked) : true,
          clientInfo: ua,
          ...(platform ? { platform } : {}),
        }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const msg = data.error || `HTTP ${res.status}`;
        if (feedbackStatus) feedbackStatus.textContent = `提交失败：${msg}`;
        showToast(`提交失败：${msg}`, 2600);
        return;
      }
      renderFeedbackResult(data);
      if (data.created) {
        if (feedbackTitleInput) feedbackTitleInput.value = "";
        if (feedbackBodyInput) feedbackBodyInput.value = "";
        if (feedbackStatus) feedbackStatus.textContent = `Issue 创建成功 (${data.repo})`;
        showToast(`已创建 ${data.platformLabel || platLabel} Issue${data.number ? ` #${data.number}` : ""}`, 2400);
      } else {
        if (feedbackStatus) feedbackStatus.textContent = "已生成预填 Issue 链接，可一键打开提交";
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (feedbackStatus) feedbackStatus.textContent = `网络异常：${msg}`;
      showToast(`提交失败：${msg}`, 2400);
    } finally {
      feedbackBusy = false;
      if (feedbackSubmitBtn) feedbackSubmitBtn.disabled = false;
      syncFeedbackMetaUi();
    }
  }

  drawerFeedbackBtn?.addEventListener("click", () => void openFeedbackModal());
  feedbackCloseBtn?.addEventListener("click", closeFeedbackModal);
  feedbackCancelBtn?.addEventListener("click", closeFeedbackModal);
  feedbackBackdrop?.addEventListener("click", (e) => {
    if (e.target === feedbackBackdrop) closeFeedbackModal();
  });
  feedbackTypeGroup?.addEventListener("click", (e) => {
    const btn = e.target?.closest?.("button[data-fb-type]");
    if (!btn) return;
    setFeedbackType(btn.dataset.fbType);
  });
  feedbackPlatformSelect?.addEventListener("change", () => {
    void loadFeedbackMeta(feedbackPlatformSelect.value);
  });
  feedbackAiDraftBtn?.addEventListener("click", () => void handleFeedbackAiDraft());
  feedbackSubmitBtn?.addEventListener("click", () => void handleFeedbackSubmit());
  for (const el of [feedbackBodyInput, feedbackTitleInput]) {
    el?.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
        e.preventDefault();
        void handleFeedbackSubmit();
      }
    });
  }

  // -------------------------------------------------------------------------
  // Files Tab: Listing, Upload, Mkdir, Rename, Delete
  // -------------------------------------------------------------------------
  function renderBreadcrumb(listing) {
    drawerBreadcrumb.textContent = "";
    const rootBtn = document.createElement("button");
    rootBtn.type = "button";
    rootBtn.textContent = listing.root || drawerWorkspaceRoot;
    rootBtn.addEventListener("click", () => void loadFiles(""));
    drawerBreadcrumb.appendChild(rootBtn);
    const rel = listing.relDir || "";
    if (!rel) return;
    const parts = rel.split("/").filter(Boolean);
    let acc = "";
    for (const seg of parts) {
      const sep = document.createElement("span");
      sep.textContent = "/";
      drawerBreadcrumb.appendChild(sep);
      acc = acc ? `${acc}/${seg}` : seg;
      const targetRel = acc;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = seg;
      btn.addEventListener("click", () => void loadFiles(targetRel));
      drawerBreadcrumb.appendChild(btn);
    }
  }

  async function handleMkdir() {
    const name = await openInlineDialog({
      title: "新建文件夹",
      desc: `将在 ${drawerCurrentDir ? `${drawerWorkspaceRoot}/${drawerCurrentDir}` : drawerWorkspaceRoot} 中创建`,
      inputValue: "",
      placeholder: "输入文件夹名称…",
      confirmLabel: "创建",
    });
    if (typeof name !== "string" || !name.trim()) return;
    try {
      const res = await fetch(withTicket("./files/mkdir"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: drawerCurrentDir, name: name.trim() }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        showToast(`新建失败：${data.error || `HTTP ${res.status}`}`, 2400);
        return;
      }
      showToast(`已创建文件夹 ${data.name}`, 1600);
      await loadFiles(drawerCurrentDir, { fallbackToRoot: true });
    } catch (err) {
      showToast(`新建失败：${err instanceof Error ? err.message : String(err)}`, 2200);
    }
  }

  async function handleRename(item) {
    const nextName = await openInlineDialog({
      title: `重命名 ${item.type === "dir" ? "文件夹" : "文件"}`,
      desc: `原路径：${item.relPath}`,
      inputValue: item.name,
      placeholder: "输入新名称…",
      confirmLabel: "重命名",
    });
    if (typeof nextName !== "string" || !nextName.trim() || nextName.trim() === item.name) return;
    try {
      const res = await fetch(withTicket("./files/rename"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: item.relPath, newName: nextName.trim() }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        showToast(`重命名失败：${data.error || `HTTP ${res.status}`}`, 2400);
        return;
      }
      showToast(`已重命名为 ${data.name}`, 1600);
      await loadFiles(drawerCurrentDir, { fallbackToRoot: true });
    } catch (err) {
      showToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`, 2200);
    }
  }

  async function handleDelete(item) {
    const confirmed = await openInlineDialog({
      title: `确认删除${item.type === "dir" ? "文件夹" : "文件"}？`,
      desc: item.type === "dir"
        ? `将永久删除目录及其内部全部文件：${item.relPath}`
        : `将永久删除文件：${item.relPath}`,
      inputValue: null,
      confirmLabel: "确认删除",
      danger: true,
    });
    if (confirmed !== true) return;
    try {
      const res = await fetch(withTicket(`./files?path=${encodeURIComponent(item.relPath)}`), {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        showToast(`删除失败：${data.error || `HTTP ${res.status}`}`, 2400);
        return;
      }
      showToast(`已删除 ${item.name}`, 1600);
      await loadFiles(drawerCurrentDir, { fallbackToRoot: true });
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 2200);
    }
  }

  function renderFileList(listing) {
    drawerFileList.textContent = "";
    const entries = Array.isArray(listing.entries) ? listing.entries : [];
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "drawer-empty";
      empty.textContent = "当前目录为空，可新建文件夹或拖拽/点击上方按钮上传文件。";
      drawerFileList.appendChild(empty);
      return;
    }
    for (const item of entries) {
      const row = document.createElement("div");
      row.className = "drawer-file-item";
      row.dataset.relPath = item.relPath || "";
      const main = document.createElement("button");
      main.type = "button";
      main.className = `drawer-file-main ${item.type === "dir" ? "dir" : "file"}`;
      main.title = item.type === "dir" ? `打开目录：${item.name}` : `点击预览：${item.name}`;
      const nameEl = document.createElement("div");
      nameEl.className = "drawer-file-name";
      nameEl.textContent = `${item.type === "dir" ? "📁 " : "📄 "}${item.name}`;
      nameEl.title = item.name;
      const metaEl = document.createElement("div");
      metaEl.className = "drawer-file-meta";
      metaEl.textContent = item.type === "dir"
        ? `目录 · ${formatShortTime(item.mtime)}`
        : `${formatBytesHuman(item.size)} · ${formatShortTime(item.mtime)}`;
      main.appendChild(nameEl);
      main.appendChild(metaEl);
      if (item.type === "dir") {
        main.addEventListener("click", () => void loadFiles(item.relPath));
      } else if (item.type === "file") {
        main.addEventListener("click", () => void openFilePreview(item));
      }
      row.appendChild(main);

      const actions = document.createElement("div");
      actions.className = "drawer-file-actions";

      if (item.type === "file") {
        const prevBtn = document.createElement("button");
        prevBtn.type = "button";
        prevBtn.className = "drawer-btn mini";
        prevBtn.textContent = "预览";
        prevBtn.addEventListener("click", () => void openFilePreview(item));
        actions.appendChild(prevBtn);

        const dlLink = document.createElement("a");
        dlLink.className = "drawer-btn mini";
        dlLink.textContent = "下载";
        dlLink.href = withTicket(`./files/download?path=${encodeURIComponent(item.relPath)}`);
        dlLink.download = item.name;
        actions.appendChild(dlLink);
      }

      if (!item.protected) {
        const renBtn = document.createElement("button");
        renBtn.type = "button";
        renBtn.className = "drawer-btn mini";
        renBtn.textContent = "改名";
        renBtn.title = "重命名";
        renBtn.addEventListener("click", () => void handleRename(item));
        actions.appendChild(renBtn);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "drawer-btn mini danger";
        delBtn.textContent = "删";
        delBtn.title = "删除";
        delBtn.addEventListener("click", () => void handleDelete(item));
        actions.appendChild(delBtn);
      }

      row.appendChild(actions);
      drawerFileList.appendChild(row);
    }
  }

  async function loadFiles(dirRel = drawerCurrentDir, { fallbackToRoot = false, silentError = false } = {}) {
    drawerFilesRefresh.disabled = true;
    try {
      const qs = dirRel ? `?dir=${encodeURIComponent(dirRel)}` : "";
      const res = await fetch(withTicket(`./files${qs}`), { cache: "no-store" });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        if (fallbackToRoot && dirRel) {
          return await loadFiles("", { fallbackToRoot: false, silentError });
        }
        if (!silentError) {
          drawerFileList.textContent = "";
          const errDiv = document.createElement("div");
          errDiv.className = "drawer-empty";
          errDiv.textContent = `加载失败：${data.error || `HTTP ${res.status}`}`;
          drawerFileList.appendChild(errDiv);
        }
        return null;
      }
      drawerFilesLoadedOnce = true;
      drawerCurrentDir = data.relDir || "";
      if (data.root) drawerWorkspaceRoot = data.root;
      renderBreadcrumb(data);
      renderFileList(data);
      return data;
    } catch (err) {
      if (!silentError) {
        drawerFileList.textContent = "";
        const errDiv = document.createElement("div");
        errDiv.className = "drawer-empty";
        errDiv.textContent = `网络异常：${err instanceof Error ? err.message : String(err)}`;
        drawerFileList.appendChild(errDiv);
      }
      return null;
    } finally {
      drawerFilesRefresh.disabled = false;
    }
  }

  async function previewWorkspaceFile(rawRelPath, displayName = "") {
    const cleanRel = String(rawRelPath || "")
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    const parts = cleanRel ? cleanRel.split("/").filter(Boolean) : [];
    if (parts.length === 0 || parts.some((seg) => seg === "." || seg === ".." || seg.includes("\0"))) {
      showToast?.("无效的工作区路径", 2000);
      return { ok: false, relPath: cleanRel };
    }
    const normalizedRel = parts.join("/");
    const name = String(displayName || "").trim() || parts[parts.length - 1];
    await openFilePreview({ type: "file", relPath: normalizedRel, name });
    return { ok: true, relPath: normalizedRel };
  }

  async function openWorkspacePath(rawRelPath) {
    const cleanRel = String(rawRelPath || "")
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    const parts = cleanRel ? cleanRel.split("/").filter(Boolean) : [];
    if (parts.some((seg) => seg === "." || seg === ".." || seg.includes("\0"))) {
      showToast?.("无效的工作区路径", 2000);
      return { ok: false, relPath: cleanRel };
    }
    const normalizedRel = parts.join("/");
    setOpen(true, { tab: "files", skipLoad: true });
    if (!normalizedRel) {
      const rootListing = await loadFiles("");
      return { ok: Boolean(rootListing), kind: "dir", relPath: "" };
    }
    const entryName = parts[parts.length - 1];
    const parentDir = parts.slice(0, -1).join("/");
    const parentListing = await loadFiles(parentDir, { silentError: true });
    const matched = Array.isArray(parentListing?.entries)
      ? parentListing.entries.find((e) => e && e.name === entryName)
      : null;
    if (matched?.type === "file") {
      const row = Array.from(drawerFileList?.querySelectorAll?.(".drawer-file-item") || []).find(
        (el) => el.dataset?.relPath === matched.relPath,
      );
      if (row) {
        row.classList.add("locate-highlight");
        row.scrollIntoView?.({ block: "nearest" });
        setTimeout(() => row.classList.remove("locate-highlight"), 2200);
      }
      void openFilePreview(matched);
      return { ok: true, kind: "file", relPath: matched.relPath };
    }
    if (matched?.type === "dir") {
      const dirListing = await loadFiles(matched.relPath);
      return { ok: Boolean(dirListing), kind: "dir", relPath: matched.relPath };
    }
    const directDir = await loadFiles(normalizedRel, { silentError: true });
    if (directDir) {
      return { ok: true, kind: "dir", relPath: directDir.relDir || normalizedRel };
    }
    await loadFiles(parentDir, { fallbackToRoot: true });
    showToast?.(`未找到文件或目录：${drawerWorkspaceRoot}/${normalizedRel}`, 2400);
    return { ok: false, relPath: normalizedRel };
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;
    drawerUploadBtn.disabled = true;
    const targetDir = drawerCurrentDir || "downloads";
    let okCount = 0;
    let lastErr = "";
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      drawerUploadStatus.textContent = `正在上传 (${i + 1}/${files.length}): ${f.name} (${formatBytesHuman(f.size)})…`;
      try {
        const qs = new URLSearchParams({ dir: targetDir, name: f.name });
        const res = await fetch(withTicket(`./files/upload?${qs.toString()}`), {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: f,
        });
        const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
        if (!res.ok || data.ok === false) {
          lastErr = `${f.name}: ${data.error || `HTTP ${res.status}`}`;
        } else {
          okCount += 1;
        }
      } catch (err) {
        lastErr = `${f.name}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    drawerUploadBtn.disabled = false;
    drawerUploadStatus.textContent = lastErr
      ? `上传完成 ${okCount}/${files.length}（失败：${lastErr}）`
      : `已上传 ${okCount} 个文件到 ${targetDir}`;
    await loadFiles(targetDir, { fallbackToRoot: true });
  }

  // -------------------------------------------------------------------------
  // Clipboard Tab (Cloud <-> Local Bidirectional Sync)
  // -------------------------------------------------------------------------
  async function normalizeClipBlobToPng(blob) {
    if (!blob) return null;
    if (String(blob.type || "").toLowerCase() === "image/png") return blob;
    try {
      if (typeof createImageBitmap === "function" && typeof document !== "undefined") {
        const bmp = await createImageBitmap(blob);
        try {
          const canvas = document.createElement("canvas");
          canvas.width = bmp.width;
          canvas.height = bmp.height;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(bmp, 0, 0);
            const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
            if (pngBlob && pngBlob.size > 0) return pngBlob;
          }
        } finally {
          bmp.close?.();
        }
      }
    } catch {}
    return blob;
  }

  async function tryWriteImageToLocalClipboard(blob) {
    if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      return false;
    }
    try {
      const pngBlob = await normalizeClipBlobToPng(blob);
      if (!pngBlob) return false;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      return true;
    } catch {
      return false;
    }
  }

  function clearClipImageCard() {
    latestCloudClipImage = null;
    if (clipImageThumbUrl) {
      try { URL.revokeObjectURL(clipImageThumbUrl); } catch {}
      clipImageThumbUrl = null;
    }
    if (drawerClipImageThumb) drawerClipImageThumb.removeAttribute("src");
    if (drawerClipImageCard) drawerClipImageCard.hidden = true;
  }

  function showClipImageCard({ blob, bytes, mime, hash }) {
    latestCloudClipImage = { blob, bytes, mime, hash };
    if (clipImageThumbUrl) {
      try { URL.revokeObjectURL(clipImageThumbUrl); } catch {}
      clipImageThumbUrl = null;
    }
    try {
      clipImageThumbUrl = URL.createObjectURL(blob);
    } catch {
      clipImageThumbUrl = null;
    }
    if (drawerClipImageThumb && clipImageThumbUrl) {
      drawerClipImageThumb.src = clipImageThumbUrl;
    }
    if (drawerClipImageMeta) {
      drawerClipImageMeta.textContent = `${mime || "image/png"} · ${formatBytesHuman(bytes || blob.size || 0)}`;
    }
    if (drawerClipDownloadImgBtn && clipImageThumbUrl) {
      const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "png";
      drawerClipDownloadImgBtn.href = clipImageThumbUrl;
      drawerClipDownloadImgBtn.download = `cloud-clipboard.${ext}`;
    }
    if (drawerClipImageCard) drawerClipImageCard.hidden = false;
  }

  async function tryWriteLocalClipboardSilent(text) {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function tryCopyTextToLocalClipboard(text) {
    if (await tryWriteLocalClipboardSilent(text)) return true;
    if (drawerClipText) {
      try {
        drawerClipText.focus();
        drawerClipText.select();
        if (document.execCommand?.("copy")) return true;
      } catch {}
    }
    return false;
  }

  function showCopySyncHint(labelText) {
    if (!clipSyncHint || getLifecyclePhase?.() !== "running") return;
    const msgSpan = clipSyncHint.querySelector("span");
    if (msgSpan && labelText) {
      msgSpan.textContent = labelText;
    }
    clearTimeout(clipHintTimer);
    clipSyncHint.style.display = "flex";
    clipHintTimer = setTimeout(() => {
      hideCopySyncHint();
    }, 6500);
  }

  async function handleCloudClipboardImageEvent(payload, { silentOnUnchanged = true } = {}) {
    const hash = String(payload?.hash || "");
    const keyed = hash ? `img:${hash}` : "";
    if (silentOnUnchanged && keyed && keyed === lastSyncedCloudHash) {
      return true;
    }
    try {
      const qs = hash ? `?hash=${encodeURIComponent(hash)}` : "";
      const res = await fetch(withTicket(`./clipboard/image${qs}`), { cache: "no-store" });
      if (!res.ok) return false;
      const rawBlob = await res.blob();
      if (!rawBlob || rawBlob.size === 0) return false;
      const mime = (res.headers.get("content-type") || payload?.mime || rawBlob.type || "image/png").split(";")[0];
      const serverHash = res.headers.get("x-clipboard-hash") || hash || `${rawBlob.size}`;
      const pngBlob = await normalizeClipBlobToPng(rawBlob);
      const bytes = rawBlob.size;
      showClipImageCard({ blob: pngBlob || rawBlob, bytes, mime, hash: serverHash });

      if (!autoSyncCloudToLocal) {
        if (drawerClipStatus) drawerClipStatus.textContent = `云端剪贴板有图片（${formatBytesHuman(bytes)}），可点击下方「复制图片到本机」`;
        return false;
      }

      const canTryNow = typeof document === "undefined" || !document.hasFocus || document.hasFocus();
      if (canTryNow && (await tryWriteImageToLocalClipboard(pngBlob || rawBlob))) {
        lastSyncedCloudHash = `img:${serverHash}`;
        pendingCloudClip = null;
        hideCopySyncHint();
        if (drawerClipStatus) drawerClipStatus.textContent = `已实时同步云端图片到本机（${formatBytesHuman(bytes)}）`;
        showToast(`已自动同步云端图片到本机剪贴板（${formatBytesHuman(bytes)}）`, 1800);
        return true;
      }

      pendingCloudClip = { kind: "image", blob: pngBlob || rawBlob, bytes, hash: `img:${serverHash}`, mime };
      if (drawerClipStatus) {
        drawerClipStatus.textContent = `云端有新图片（${formatBytesHuman(bytes)}），点击「拉取到本机」即可写入本机剪贴板`;
      }
      showCopySyncHint(`云端新图片（${formatBytesHuman(bytes)}）`);
      return false;
    } catch {
      return false;
    }
  }

  async function handleCloudClipboardEvent(payload, { silentOnUnchanged = true } = {}) {
    if (!payload || typeof payload !== "object") return false;
    if (payload.kind === "image") {
      return await handleCloudClipboardImageEvent(payload, { silentOnUnchanged });
    }
    const text = String(payload.text || "");
    if (!text) return false;
    const bytes = Number(payload.bytes) || new TextEncoder().encode(text).length;
    const hash = String(payload.hash || `${bytes}:${text.slice(0, 64)}`);
    if (silentOnUnchanged && hash === lastSyncedCloudHash && text === lastSyncedCloudText) {
      return true;
    }
    clearClipImageCard();
    if (drawerClipText) drawerClipText.value = text;
    const truncHint = payload.truncated ? "（已截断至 256 KiB）" : "";

    if (!autoSyncCloudToLocal) {
      if (drawerClipStatus) drawerClipStatus.textContent = `云端剪贴板已更新（${formatBytesHuman(bytes)}）${truncHint}`;
      return false;
    }

    const canTryNow = typeof document === "undefined" || !document.hasFocus || document.hasFocus();
    if (canTryNow && (await tryWriteLocalClipboardSilent(text))) {
      lastSyncedCloudHash = hash;
      lastSyncedCloudText = text;
      pendingCloudClip = null;
      hideCopySyncHint();
      if (drawerClipStatus) drawerClipStatus.textContent = `已实时同步到本机（${formatBytesHuman(bytes)}）${truncHint}`;
      showToast(`已自动同步到本机剪贴板（${formatBytesHuman(bytes)}）`, 1500);
      return true;
    }

    pendingCloudClip = { kind: "text", text, bytes, hash, truncated: Boolean(payload.truncated) };
    if (drawerClipStatus) {
      drawerClipStatus.textContent = `云端有新复制（${formatBytesHuman(bytes)}）${truncHint}，点击「拉取到本机」即可写入`;
    }
    showCopySyncHint(`云端新复制（${formatBytesHuman(bytes)}）`);
    return false;
  }

  function syncCloudClipboardAfterCopy() {
    if (getLifecyclePhase?.() !== "running") return;
    if (!autoSyncCloudToLocal) {
      showCopySyncHint("已向云端发送复制");
      return;
    }
    clearTimeout(copySyncTimer);
    copySyncTimer = setTimeout(async () => {
      copySyncTimer = null;
      if (getLifecyclePhase?.() !== "running") return;
      try {
        const res = await fetch(withTicket("./clipboard"), { cache: "no-store" });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.ok && data.text) {
          await handleCloudClipboardEvent(data, { silentOnUnchanged: true });
          return;
        }
        await handleCloudClipboardImageEvent({}, { silentOnUnchanged: true });
      } catch {}
    }, 150);
  }

  async function flushPendingCloudClipboard() {
    if (!pendingCloudClip || !autoSyncCloudToLocal || getLifecyclePhase?.() !== "running") return false;
    const item = pendingCloudClip;
    if (item.kind === "image" && item.blob) {
      if (await tryWriteImageToLocalClipboard(item.blob)) {
        lastSyncedCloudHash = item.hash;
        pendingCloudClip = null;
        hideCopySyncHint();
        if (drawerClipStatus) drawerClipStatus.textContent = `已实时同步云端图片到本机（${formatBytesHuman(item.bytes)}）`;
        showToast(`已自动同步云端图片到本机剪贴板（${formatBytesHuman(item.bytes)}）`, 1600);
        return true;
      }
      return false;
    }
    if (item.text && (await tryWriteLocalClipboardSilent(item.text))) {
      lastSyncedCloudHash = item.hash;
      lastSyncedCloudText = item.text;
      pendingCloudClip = null;
      hideCopySyncHint();
      if (drawerClipStatus) drawerClipStatus.textContent = `已实时同步到本机（${formatBytesHuman(item.bytes)}）`;
      showToast(`已自动同步到本机剪贴板（${formatBytesHuman(item.bytes)}）`, 1400);
      return true;
    }
    return false;
  }

  async function mirrorLocalTextToCloud(rawText) {
    const normalized = normalizeClipboardTextForCloud(rawText);
    if (!normalized || getLifecyclePhase?.() !== "running") return false;
    lastPushedLocalText = normalized;
    lastSyncedCloudText = normalized;
    try {
      const res = await fetch(withTicket("./clipboard"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: normalized, paste: false, normalizeLineEndings: true }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        if (data.hash) lastSyncedCloudHash = String(data.hash);
        if (drawerClipText) drawerClipText.value = normalized;
        return true;
      }
    } catch {}
    return false;
  }

  async function syncLocalClipboardToCloudOnFocus() {
    if (!autoPushLocalToCloud || getLifecyclePhase?.() !== "running") return false;
    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return false;
    if (typeof document !== "undefined" && document.hasFocus && !document.hasFocus()) return false;
    try {
      const localText = await navigator.clipboard.readText();
      const normalized = normalizeClipboardTextForCloud(localText);
      if (!normalized || normalized === lastPushedLocalText || normalized === lastSyncedCloudText) {
        return false;
      }
      return await mirrorLocalTextToCloud(normalized);
    } catch {
      return false;
    }
  }

  async function pullCloudClipboard({ autoCopy = true, notifyToast = true } = {}) {
    if (drawerClipPullBtn) drawerClipPullBtn.disabled = true;
    if (drawerClipStatus) drawerClipStatus.textContent = "正在从云端拉取剪贴板…";
    try {
      const res = await fetch(withTicket("./clipboard"), { cache: "no-store" });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const errMsg = data.error || `HTTP ${res.status}`;
        if (drawerClipStatus) drawerClipStatus.textContent = `拉取失败：${errMsg}`;
        if (notifyToast) showToast(`拉取云端剪贴板失败：${errMsg}`, 2200);
        return { ok: false, error: errMsg };
      }
      const text = String(data.text || "");
      const bytes = Number(data.bytes) || 0;
      if (drawerClipText) drawerClipText.value = text;
      if (!text) {
        // Text clipboard is empty — check if cloud clipboard currently holds an image!
        const imgOk = await handleCloudClipboardImageEvent({}, { silentOnUnchanged: false });
        if (imgOk) {
          return { ok: true, kind: "image", copied: true };
        }
        if (latestCloudClipImage) {
          return { ok: true, kind: "image", copied: false };
        }
        if (drawerClipStatus) drawerClipStatus.textContent = "云端剪贴板当前为空";
        if (notifyToast) showToast("云端剪贴板为空", 1600);
        return { ok: true, text: "", bytes: 0 };
      }
      clearClipImageCard();
      let copied = false;
      if (autoCopy) {
        copied = await tryCopyTextToLocalClipboard(text);
      }
      const truncHint = data.truncated ? "（已截断至 256 KiB）" : "";
      if (copied) {
        if (drawerClipStatus) drawerClipStatus.textContent = `已拉取并复制到本机（${formatBytesHuman(bytes)}）${truncHint}`;
        if (notifyToast) showToast(`已同步云端剪贴板到本机（${formatBytesHuman(bytes)}）`, 1800);
      } else {
        if (drawerClipStatus) drawerClipStatus.textContent = `已拉取（${formatBytesHuman(bytes)}）${truncHint}，浏览器限制自动写入，请点「选中复制」`;
        if (notifyToast) showToast("已拉取云端内容到抽屉，请点击「选中复制」", 2200);
      }
      return { ok: true, text, bytes, copied };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (drawerClipStatus) drawerClipStatus.textContent = `网络异常：${errMsg}`;
      if (notifyToast) showToast(`拉取失败：${errMsg}`, 2200);
      return { ok: false, error: errMsg };
    } finally {
      if (drawerClipPullBtn) drawerClipPullBtn.disabled = false;
    }
  }

  async function pushClipboardToCloud({ paste = false } = {}) {
    const text = drawerClipText ? drawerClipText.value : "";
    if (drawerClipPushBtn) drawerClipPushBtn.disabled = true;
    if (drawerClipPushPasteBtn) drawerClipPushPasteBtn.disabled = true;
    if (drawerClipStatus) drawerClipStatus.textContent = paste ? "正在写入云端并粘贴…" : "正在写入云端剪贴板…";
    try {
      if (paste && typeof ensureUserControl === "function") {
        await ensureUserControl();
      }
      const res = await fetch(withTicket("./clipboard"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, paste: Boolean(paste), normalizeLineEndings: true }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const errMsg = data.error || `HTTP ${res.status}`;
        if (drawerClipStatus) drawerClipStatus.textContent = `写入失败：${errMsg}`;
        showToast(`写入云端剪贴板失败：${errMsg}`, 2200);
        return { ok: false, error: errMsg };
      }
      const norm = normalizeClipboardTextForCloud(text);
      lastPushedLocalText = norm;
      lastSyncedCloudText = norm;
      if (data.hash) lastSyncedCloudHash = String(data.hash);
      const sizeStr = formatBytesHuman(data.bytes || 0);
      if (paste && data.pasted) {
        if (drawerClipStatus) drawerClipStatus.textContent = `已写入云端（${sizeStr}）并发送 ${data.pasteChord || "Ctrl+V"}`;
        showToast(`已写入云端剪贴板并粘贴（${sizeStr}）`, 1800);
      } else {
        if (drawerClipStatus) drawerClipStatus.textContent = `已写入云端剪贴板（${sizeStr}）`;
        showToast(`已写入云端剪贴板（${sizeStr}）`, 1600);
      }
      return { ok: true, ...data };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (drawerClipStatus) drawerClipStatus.textContent = `网络异常：${errMsg}`;
      showToast(`写入失败：${errMsg}`, 2200);
      return { ok: false, error: errMsg };
    } finally {
      if (drawerClipPushBtn) drawerClipPushBtn.disabled = false;
      if (drawerClipPushPasteBtn) drawerClipPushPasteBtn.disabled = false;
    }
  }

  function hideCopySyncHint() {
    clearTimeout(clipHintTimer);
    clipHintTimer = null;
    if (clipSyncHint) clipSyncHint.style.display = "none";
  }

  // -------------------------------------------------------------------------
  // Terminal Tab (Bounded /viewer/exec)
  // -------------------------------------------------------------------------
  async function runCommand(rawCmd) {
    const cmd = String(rawCmd || "").trim();
    if (!cmd) return;
    if (drawerCmdHistory[drawerCmdHistory.length - 1] !== cmd) {
      drawerCmdHistory.push(cmd);
      if (drawerCmdHistory.length > 40) drawerCmdHistory.shift();
    }
    drawerCmdHistIdx = drawerCmdHistory.length;
    drawerCmdRunBtn.disabled = true;
    drawerTermExit.className = "";
    drawerTermExit.textContent = "运行中…";
    drawerTermDuration.textContent = "";
    drawerTermOut.textContent = "";
    const hdr = document.createElement("span");
    hdr.className = "term-cmd";
    hdr.textContent = `$ ${cmd}\n`;
    drawerTermOut.appendChild(hdr);

    try {
      const res = await fetch(withTicket("./exec"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: cmd, timeoutMs: 30_000 }),
      });
      const data = await res.json().catch(() => ({ ok: false, exitCode: 1, stderr: `HTTP ${res.status}` }));
      const exitCode = Number.isFinite(Number(data.exitCode)) ? Number(data.exitCode) : (res.ok ? 0 : 1);
      drawerTermExit.textContent = `exit ${exitCode}`;
      drawerTermExit.className = exitCode === 0 && !data.timedOut ? "ok" : "err";
      drawerTermDuration.textContent = Number.isFinite(Number(data.durationMs)) ? formatDurationMs(data.durationMs) : "";
      if (data.stdout) {
        drawerTermOut.appendChild(document.createTextNode(data.stdout));
      }
      if (data.stderr) {
        const errSpan = document.createElement("span");
        errSpan.className = "term-err";
        errSpan.textContent = (data.stdout && !data.stdout.endsWith("\n") ? "\n" : "") + data.stderr;
        drawerTermOut.appendChild(errSpan);
      }
      if (!data.stdout && !data.stderr && data.error) {
        const errSpan = document.createElement("span");
        errSpan.className = "term-err";
        errSpan.textContent = String(data.error);
        drawerTermOut.appendChild(errSpan);
      }
      drawerTermOut.scrollTop = drawerTermOut.scrollHeight;
    } catch (err) {
      drawerTermExit.textContent = "error";
      drawerTermExit.className = "err";
      const errSpan = document.createElement("span");
      errSpan.className = "term-err";
      errSpan.textContent = err instanceof Error ? err.message : String(err);
      drawerTermOut.appendChild(errSpan);
    } finally {
      drawerCmdRunBtn.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // Side-by-Side Dock Layout Management (left | right | overlay, >=1024px)
  // -------------------------------------------------------------------------
  function getCurrentViewportWidth() {
    const w = Number(getViewportWidth?.());
    if (Number.isFinite(w) && w > 0) return w;
    return typeof window !== "undefined" ? Math.max(1, window.innerWidth || 1280) : 1280;
  }

  function applyCustomDockWidthCss(vw) {
    if (!appShell) return;
    if (customDockWidth !== null) {
      const clamped = clampDockWidth(customDockWidth, vw);
      appShell.style.setProperty("--cd-dock-w", `${clamped}px`);
    } else {
      appShell.style.removeProperty("--cd-dock-w");
    }
  }

  function syncDockLayout() {
    const vw = getCurrentViewportWidth();
    const canDock = vw >= DOCK_MIN_VIEWPORT_WIDTH && !isEmbeddedMode?.();
    effectiveDockMode = resolveEffectiveDockMode({
      requestedMode: requestedDockMode,
      viewportWidth: vw,
      drawerOpen: toolDrawerOpen,
      isEmbed: Boolean(isEmbeddedMode?.()),
    });
    const docked = effectiveDockMode === "left" || effectiveDockMode === "right";
    applyCustomDockWidthCss(vw);

    if (appShell) {
      appShell.classList.toggle("docked", docked);
      appShell.classList.toggle("dock-left", effectiveDockMode === "left");
      appShell.classList.toggle("dock-right", effectiveDockMode === "right");
    }
    if (toolDrawer) {
      toolDrawer.classList.toggle("docked", docked);
      toolDrawer.classList.toggle("dock-left", effectiveDockMode === "left");
      toolDrawer.classList.toggle("dock-right", effectiveDockMode === "right");
      toolDrawer.classList.toggle("overlay-mode", !docked);
    }
    if (drawerDockControls) {
      drawerDockControls.hidden = !canDock;
      for (const btn of drawerDockControls.querySelectorAll("button[data-dock]")) {
        const active = btn.dataset.dock === requestedDockMode;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      }
    }
    onDockLayoutChange?.({
      requestedMode: requestedDockMode,
      effectiveMode: effectiveDockMode,
      docked,
      drawerOpen: toolDrawerOpen,
      canDock,
    });
    return effectiveDockMode;
  }

  function setDockMode(mode, { persist = true, notify = true } = {}) {
    requestedDockMode = normalizeDockMode(mode);
    if (persist) saveDockMode(requestedDockMode, storage);
    const eff = syncDockLayout();
    if (notify) {
      const msg =
        requestedDockMode === "left"
          ? eff === "left"
            ? "已切换为左侧并排分屏"
            : "已记住左侧停靠（宽屏 ≥1024px 自动生效）"
          : requestedDockMode === "right"
            ? eff === "right"
              ? "已切换为右侧并排分屏"
              : "已记住右侧停靠（宽屏 ≥1024px 自动生效）"
            : "已切换为浮层覆盖模式";
      showToast?.(msg, 1600);
    }
    return eff;
  }

  // -------------------------------------------------------------------------
  // Drawer Open / Close / Tab Switching
  // -------------------------------------------------------------------------
  const VALID_TABS = ["chat", "files", "clipboard", "terminal", "settings"];
  let embeddedChatHidden = false;

  function setTab(tabName, { skipLoad = false } = {}) {
    if (!VALID_TABS.includes(tabName)) return;
    if (tabName === "chat" && embeddedChatHidden) {
      tabName = "files";
    }
    activeDrawerTab = tabName;
    for (const btn of drawerTabs.querySelectorAll("button[data-tab]")) {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    }
    for (const pane of toolDrawer.querySelectorAll(".drawer-pane")) {
      pane.classList.toggle("active", pane.dataset.pane === tabName);
    }
    if (tabName === "chat") {
      onChatTabActivate?.();
    } else if (tabName === "files") {
      if (!skipLoad) {
        void loadFiles(drawerFilesLoadedOnce ? drawerCurrentDir : "downloads", { fallbackToRoot: true });
      }
    } else if (tabName === "clipboard") {
      drawerClipText?.focus({ preventScroll: true });
    } else if (tabName === "terminal") {
      drawerCmdInput.focus({ preventScroll: true });
    } else if (tabName === "settings") {
      syncSettingsUi();
      void refreshState();
    }
    onDrawerOpenChange?.(toolDrawerOpen, activeDrawerTab);
  }

  function setOpen(open, { tab = null, skipLoad = false } = {}) {
    const next = Boolean(open);
    if (tab && VALID_TABS.includes(tab)) {
      if (tab === "chat" && embeddedChatHidden) {
        if (!next) return;
        activeDrawerTab = "files";
      } else {
        activeDrawerTab = tab;
      }
    } else if (next && embeddedChatHidden && activeDrawerTab === "chat") {
      activeDrawerTab = "files";
    }
    if (next === toolDrawerOpen) {
      if (next && tab) setTab(tab, { skipLoad });
      return;
    }
    toolDrawerOpen = next;
    toolDrawer.classList.toggle("open", toolDrawerOpen);
    toolDrawer.setAttribute("aria-hidden", toolDrawerOpen ? "false" : "true");
    syncDockLayout();
    if (toolDrawerOpen) {
      drawerFocusBeforeOpen = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (isCompactViewport?.()) {
        onOpenCollapseCompactUi?.();
      }
      setTab(activeDrawerTab, { skipLoad });
      if (activeDrawerTab !== "chat" && activeDrawerTab !== "terminal" && activeDrawerTab !== "clipboard") {
        toolDrawer.focus({ preventScroll: true });
      }
    } else {
      closeInlineDialog(null);
      closePreviewModal();
      if (toolDrawer.contains(document.activeElement)) {
        document.activeElement.blur?.();
      }
      if (drawerFocusBeforeOpen && document.contains(drawerFocusBeforeOpen) && !toolDrawer.contains(drawerFocusBeforeOpen)) {
        try { drawerFocusBeforeOpen.focus({ preventScroll: true }); } catch {}
      }
      drawerFocusBeforeOpen = null;
    }
    onDrawerOpenChange?.(toolDrawerOpen, activeDrawerTab);
  }

  // Event isolation so drawer / preview modal / sync hint never leak events to X11 canvas
  isolateElementEvents(toolDrawer, () => {
    if (drawerInlineDialog && !drawerInlineDialog.hidden) {
      closeInlineDialog(null);
    } else if (onBeforeEscape?.()) {
      // Closed nested popover (e.g. AI chat model picker) without closing the drawer
    } else {
      setOpen(false);
    }
  });
  isolateElementEvents(previewBackdrop, closePreviewModal);
  isolateElementEvents(shutdownBackdrop, closeShutdownModal);
  isolateElementEvents(clipSyncHint, hideCopySyncHint);

  drawerCloseBtn?.addEventListener("click", () => setOpen(false));
  drawerDockControls?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-dock]");
    if (btn && btn.dataset.dock) {
      setDockMode(btn.dataset.dock, { persist: true, notify: true });
    }
  });
  if (dockResizer) {
    let resizeDrag = null;
    dockResizer.addEventListener("pointerdown", (e) => {
      if (effectiveDockMode !== "left" && effectiveDockMode !== "right") return;
      e.preventDefault();
      e.stopPropagation();
      resizeDrag = { pointerId: e.pointerId, side: effectiveDockMode };
      dockResizer.classList.add("dragging");
      appShell?.classList.add("resizing-dock");
      try { dockResizer.setPointerCapture(e.pointerId); } catch {}
    });
    dockResizer.addEventListener("pointermove", (e) => {
      if (!resizeDrag || e.pointerId !== resizeDrag.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      const vw = getCurrentViewportWidth();
      const rawW = resizeDrag.side === "left" ? e.clientX : vw - e.clientX;
      customDockWidth = clampDockWidth(rawW, vw);
      applyCustomDockWidthCss(vw);
    });
    const finishResize = (e) => {
      if (!resizeDrag || e.pointerId !== resizeDrag.pointerId) return;
      e.stopPropagation();
      resizeDrag = null;
      dockResizer.classList.remove("dragging");
      appShell?.classList.remove("resizing-dock");
      saveDockWidth(customDockWidth, storage);
      syncDockLayout();
    };
    dockResizer.addEventListener("pointerup", finishResize);
    dockResizer.addEventListener("pointercancel", finishResize);
    dockResizer.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      customDockWidth = null;
      saveDockWidth(null, storage);
      syncDockLayout();
      showToast?.("已重置侧栏为默认自适应宽度", 1500);
    });
  }
  drawerTabs?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (btn) setTab(btn.dataset.tab);
  });

  // Files tab listeners
  drawerJumpDownloads?.addEventListener("click", () => void loadFiles("downloads", { fallbackToRoot: true }));
  drawerJumpRoot?.addEventListener("click", () => void loadFiles(""));
  drawerNewFolderBtn?.addEventListener("click", () => void handleMkdir());
  drawerFilesRefresh?.addEventListener("click", () => void loadFiles(drawerCurrentDir, { fallbackToRoot: true }));
  drawerUploadBtn?.addEventListener("click", () => drawerFileInput.click());
  drawerFileInput?.addEventListener("change", () => {
    if (drawerFileInput.files?.length) {
      void uploadFiles(drawerFileInput.files);
      drawerFileInput.value = "";
    }
  });
  drawerDropZone?.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.stopPropagation();
    drawerDropZone.classList.add("drag-over");
  });
  drawerDropZone?.addEventListener("dragleave", (e) => {
    e.preventDefault();
    e.stopPropagation();
    drawerDropZone.classList.remove("drag-over");
  });
  drawerDropZone?.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    drawerDropZone.classList.remove("drag-over");
    if (e.dataTransfer?.files?.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  });

  // Clipboard tab & sync hint listeners
  drawerClipPullBtn?.addEventListener("click", () => void pullCloudClipboard({ autoCopy: true, notifyToast: true }));
  drawerClipCopyLocalBtn?.addEventListener("click", async () => {
    const text = drawerClipText?.value || "";
    if (!text) {
      showToast("文本框暂无可复制内容", 1500);
      return;
    }
    const ok = await tryCopyTextToLocalClipboard(text);
    showToast(ok ? "已复制到本机剪贴板" : "已全选内容，请按 Ctrl/Cmd+C 复制", 1800);
  });
  drawerClipReadLocalBtn?.addEventListener("click", async () => {
    if (navigator.clipboard?.readText) {
      try {
        const localText = await navigator.clipboard.readText();
        if (drawerClipText) drawerClipText.value = localText;
        if (drawerClipStatus) drawerClipStatus.textContent = `已读取本机剪贴板（${formatBytesHuman(new TextEncoder().encode(localText).length)}）`;
        showToast("已读取本机剪贴板，点击「写入云端」即可同步", 1800);
        return;
      } catch {}
    }
    drawerClipText?.focus();
    showToast("浏览器限制自动读取，请在文本框内直接按 Ctrl/Cmd+V 粘贴", 2200);
  });
  drawerClipPushBtn?.addEventListener("click", () => void pushClipboardToCloud({ paste: false }));
  drawerClipPushPasteBtn?.addEventListener("click", () => void pushClipboardToCloud({ paste: true }));

  drawerClipCopyImgBtn?.addEventListener("click", async () => {
    if (!latestCloudClipImage?.blob) {
      showToast("当前没有可复制的云端剪贴板图片", 1600);
      return;
    }
    const ok = await tryWriteImageToLocalClipboard(latestCloudClipImage.blob);
    if (ok) {
      lastSyncedCloudHash = `img:${latestCloudClipImage.hash}`;
      pendingCloudClip = null;
      hideCopySyncHint();
      showToast(`已复制图片到本机剪贴板（${formatBytesHuman(latestCloudClipImage.bytes)}）`, 1800);
    } else {
      showToast("浏览器限制自动写入图片，可点右侧「下载」保存", 2200);
    }
  });

  clipSyncPullBtn?.addEventListener("click", async () => {
    hideCopySyncHint();
    if (pendingCloudClip?.kind === "image" && pendingCloudClip.blob) {
      const item = pendingCloudClip;
      const ok = await tryWriteImageToLocalClipboard(item.blob);
      if (ok) {
        lastSyncedCloudHash = item.hash;
        pendingCloudClip = null;
        if (drawerClipStatus) drawerClipStatus.textContent = `已同步图片到本机（${formatBytesHuman(item.bytes)}）`;
        showToast(`已同步云端图片到本机剪贴板（${formatBytesHuman(item.bytes)}）`, 1800);
        return;
      }
      setOpen(true);
      setTab("clipboard");
      return;
    }
    if (pendingCloudClip?.text) {
      const item = pendingCloudClip;
      const ok = await tryCopyTextToLocalClipboard(item.text);
      if (ok) {
        lastSyncedCloudHash = item.hash;
        lastSyncedCloudText = item.text;
        pendingCloudClip = null;
        if (drawerClipStatus) drawerClipStatus.textContent = `已同步到本机（${formatBytesHuman(item.bytes)}）`;
        showToast(`已同步云端剪贴板到本机（${formatBytesHuman(item.bytes)}）`, 1800);
        return;
      }
      setOpen(true);
      setTab("clipboard");
      return;
    }
    const res = await pullCloudClipboard({ autoCopy: true, notifyToast: true });
    if (res.ok && (res.text || res.kind === "image") && !res.copied) {
      setOpen(true);
      setTab("clipboard");
    }
  });
  clipSyncOpenBtn?.addEventListener("click", () => {
    hideCopySyncHint();
    setOpen(true);
    setTab("clipboard");
    void pullCloudClipboard({ autoCopy: false, notifyToast: false });
  });
  clipSyncCloseBtn?.addEventListener("click", hideCopySyncHint);

  // Terminal tab listeners
  for (const chip of toolDrawer.querySelectorAll(".drawer-chip[data-cmd]")) {
    chip.addEventListener("click", () => {
      const cmd = chip.dataset.cmd || "";
      drawerCmdInput.value = cmd;
      void runCommand(cmd);
    });
  }
  drawerTermForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    void runCommand(drawerCmdInput.value);
  });
  drawerCmdInput?.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" && drawerCmdHistory.length > 0) {
      e.preventDefault();
      drawerCmdHistIdx = Math.max(0, drawerCmdHistIdx - 1);
      drawerCmdInput.value = drawerCmdHistory[drawerCmdHistIdx] || "";
    } else if (e.key === "ArrowDown" && drawerCmdHistory.length > 0) {
      e.preventDefault();
      drawerCmdHistIdx = Math.min(drawerCmdHistory.length, drawerCmdHistIdx + 1);
      drawerCmdInput.value = drawerCmdHistory[drawerCmdHistIdx] || "";
    }
  });
  drawerTermCopyBtn?.addEventListener("click", async () => {
    const txt = drawerTermOut.textContent || "";
    if (!txt) return;
    try {
      await navigator.clipboard?.writeText(txt);
      showToast("已复制终端输出", 1400);
    } catch {
      showToast("请手动选中终端输出复制", 1800);
    }
  });
  drawerTermClearBtn?.addEventListener("click", () => {
    drawerTermOut.textContent = "";
    drawerTermExit.className = "";
    drawerTermExit.textContent = "已清空";
    drawerTermDuration.textContent = "";
  });

  // Settings tab listeners
  drawerResPresets?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-res]");
    if (btn && btn.dataset.res) {
      void requestResolutionChange(btn.dataset.res);
    }
  });
  drawerResFitBtn?.addEventListener("click", () => {
    const fit = getViewportFitResolution?.();
    if (fit && fit.width && fit.height) {
      void requestResolutionChange(fit);
    }
  });
  drawerFpsPresets?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-fps-mode]");
    if (btn && btn.dataset.fpsMode) {
      void requestFpsChange(btn.dataset.fpsMode);
    }
  });
  drawerThemePresets?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-theme-mode]");
    if (btn && btn.dataset.themeMode) {
      applyViewerTheme(btn.dataset.themeMode, { persist: true });
      showToast(
        btn.dataset.themeMode === "light" ? "云桌面工具栏已切为浅色" : btn.dataset.themeMode === "dark" ? "云桌面工具栏已切为深色" : "云桌面工具栏已设为跟随系统",
        1600,
      );
    }
  });
  drawerLiveProvider?.addEventListener("change", () => {
    const prov = drawerLiveProvider.value || "qwen";
    if (drawerLiveModel) drawerLiveModel.value = LIVE_DEFAULTS[prov]?.model || "";
    populateLiveVoiceOptions(prov, LIVE_DEFAULTS[prov]?.voices?.[0] || "");
    syncLiveConfigUi();
  });
  drawerLiveEnabledToggle?.addEventListener("change", syncLiveConfigUi);
  drawerLiveSaveBtn?.addEventListener("click", () => void saveLiveConfig());
  drawerLiveTestBtn?.addEventListener("click", () => void testLiveConfig());
  void loadLiveConfig();
  try {
    window.matchMedia?.("(prefers-color-scheme: light)")?.addEventListener?.("change", () => {
      if (viewerThemeMode === "auto") applyViewerTheme("auto");
    });
  } catch {}
  applyViewerTheme(viewerThemeMode);
  drawerAudioToggle?.addEventListener("change", () => {
    const ok = setAudioEnabled?.(drawerAudioToggle.checked);
    if (drawerAudioToggle.checked && ok === false) {
      drawerAudioToggle.checked = false;
    }
    syncAudioUi();
  });
  drawerOverlayLocalToggle?.addEventListener("change", () => {
    setOverlayVisible?.(drawerOverlayLocalToggle.checked, { persist: true });
  });
  drawerAutoOverlayServerToggle?.addEventListener("change", async () => {
    const want = drawerAutoOverlayServerToggle.checked;
    drawerAutoOverlayServerToggle.disabled = true;
    try {
      const res = await fetch(withTicket("./preferences"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoOverlay: want }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        serverAutoOverlay = Boolean(data.autoOverlay);
        showToast(serverAutoOverlay ? "已开启容器自动标注推送" : "已关闭容器自动标注推送（handoff 警告条保留）", 2000);
      } else {
        drawerAutoOverlayServerToggle.checked = serverAutoOverlay;
        showToast("切换服务端自动标注失败", 1800);
      }
    } catch {
      drawerAutoOverlayServerToggle.checked = serverAutoOverlay;
      showToast("网络异常，切换失败", 1800);
    } finally {
      drawerAutoOverlayServerToggle.disabled = false;
      syncSettingsUi();
    }
  });
  drawerAutoReturnToggle?.addEventListener("change", async () => {
    const want = drawerAutoReturnToggle.checked;
    drawerAutoReturnToggle.disabled = true;
    try {
      const res = await fetch(withTicket("./preferences"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoReturnEnabled: want }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        serverAutoReturnMs = typeof data.autoReturnMs === "number" ? data.autoReturnMs : want ? 60_000 : 0;
        showToast(
          serverAutoReturnMs > 0
            ? `已开启空闲自动交还控制权（${Math.round(serverAutoReturnMs / 1000)}s）`
            : "已关闭空闲自动交还控制权",
          2000,
        );
      } else {
        drawerAutoReturnToggle.checked = serverAutoReturnMs > 0;
        showToast("切换空闲自动交还失败", 1800);
      }
    } catch {
      drawerAutoReturnToggle.checked = serverAutoReturnMs > 0;
      showToast("网络异常，切换失败", 1800);
    } finally {
      drawerAutoReturnToggle.disabled = false;
      syncSettingsUi();
    }
  });
  drawerUnloadGuardToggle?.addEventListener("change", () => {
    setUnloadGuardEnabled?.(drawerUnloadGuardToggle.checked);
    syncSettingsUi();
  });
  drawerKeyboardLockToggle?.addEventListener("change", () => {
    setKeyboardLockEnabled?.(drawerKeyboardLockToggle.checked);
    syncSettingsUi();
  });
  drawerOpenKeysBtn?.addEventListener("click", () => {
    onOpenShortcutPad?.();
  });
  drawerClipAutoSyncToggle?.addEventListener("change", () => {
    autoSyncCloudToLocal = Boolean(drawerClipAutoSyncToggle.checked);
    try { resolveStorage(storage)?.setItem?.(CLIP_AUTO_SYNC_STORAGE_KEY, autoSyncCloudToLocal ? "1" : "0"); } catch {}
    if (!autoSyncCloudToLocal) {
      pendingCloudClip = null;
      hideCopySyncHint();
    }
    syncSettingsUi();
    showToast(autoSyncCloudToLocal ? "已开启云端复制实时同步到本机" : "已关闭云端复制自动同步", 1800);
  });
  drawerClipAutoPushToggle?.addEventListener("change", async () => {
    const want = Boolean(drawerClipAutoPushToggle.checked);
    if (want && navigator.clipboard?.readText) {
      try {
        const localText = await navigator.clipboard.readText();
        autoPushLocalToCloud = true;
        try { resolveStorage(storage)?.setItem?.(CLIP_AUTO_PUSH_STORAGE_KEY, "1"); } catch {}
        if (localText) void mirrorLocalTextToCloud(localText);
        showToast("已开启切回窗口自动同步本机剪贴板到云端", 2000);
      } catch {
        autoPushLocalToCloud = false;
        drawerClipAutoPushToggle.checked = false;
        try { resolveStorage(storage)?.setItem?.(CLIP_AUTO_PUSH_STORAGE_KEY, "0"); } catch {}
        showToast("浏览器未授予剪贴板读取权限，可继续直接按粘贴快捷键使用", 2400);
      }
    } else {
      autoPushLocalToCloud = false;
      try { resolveStorage(storage)?.setItem?.(CLIP_AUTO_PUSH_STORAGE_KEY, "0"); } catch {}
      showToast("已关闭切回窗口自动同步本机剪贴板", 1600);
    }
    syncSettingsUi();
  });
  drawerStateRefreshBtn?.addEventListener("click", () => void refreshState({ force: true }));
  drawerSaveNowBtn?.addEventListener("click", () => void handleSaveNow());
  drawerShutdownBtn?.addEventListener("click", () => void openShutdownModal());
  shutdownCloseBtn?.addEventListener("click", closeShutdownModal);
  shutdownCancelBtn?.addEventListener("click", closeShutdownModal);
  shutdownBackdrop?.addEventListener("click", (e) => {
    if (e.target === shutdownBackdrop) closeShutdownModal();
  });
  shutdownConfirmBtn?.addEventListener("click", () => void executeShutdown({ skipSave: false }));
  shutdownSkipSaveBtn?.addEventListener("click", () => void executeShutdown({ skipSave: true }));

  syncSettingsUi();
  syncDockLayout();

  function setEmbeddedChatHidden(hidden) {
    const nextHidden = Boolean(hidden);
    if (nextHidden === embeddedChatHidden) return;
    embeddedChatHidden = nextHidden;
    const chatTabBtn = drawerTabs?.querySelector?.('button[data-tab="chat"]');
    const chatPane = toolDrawer?.querySelector?.('.drawer-pane[data-pane="chat"]');
    if (chatTabBtn) chatTabBtn.hidden = embeddedChatHidden;
    if (chatPane) chatPane.hidden = embeddedChatHidden;
    if (embeddedChatHidden && activeDrawerTab === "chat") {
      if (toolDrawerOpen) {
        setOpen(false);
      }
      activeDrawerTab = "files";
      for (const btn of drawerTabs?.querySelectorAll?.("button[data-tab]") || []) {
        const active = btn.dataset.tab === activeDrawerTab;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
      }
      for (const pane of toolDrawer?.querySelectorAll?.(".drawer-pane") || []) {
        pane.classList.toggle("active", pane.dataset.pane === activeDrawerTab);
      }
    }
    syncDockLayout();
  }

  return {
    isOpen: () => toolDrawerOpen,
    getActiveTab: () => activeDrawerTab,
    setEmbeddedChatHidden,
    getDockMode: () => requestedDockMode,
    getEffectiveDockMode: () => effectiveDockMode,
    isDocked: () => effectiveDockMode === "left" || effectiveDockMode === "right",
    setDockMode,
    syncDockLayout,
    isPreviewOpen: () => previewOpen,
    isFeedbackOpen: () => feedbackOpen,
    openFeedbackModal,
    closeFeedbackModal,
    isShutdownOpen: () => shutdownOpen,
    openShutdownModal,
    closeShutdownModal,
    containsTarget: (node) =>
      Boolean(
        (node && toolDrawer?.contains(node)) ||
        (node && dockResizer?.contains(node)) ||
        (node && previewBackdrop?.contains(node)) ||
        (node && feedbackBackdrop?.contains(node)) ||
        (node && shutdownBackdrop?.contains(node)) ||
        (node && clipSyncHint?.contains(node)),
      ),
    setOpen,
    setTab,
    openWorkspacePath,
    previewWorkspaceFile,
    closePreviewModal,
    pullCloudClipboard,
    handleCloudClipboardEvent,
    syncCloudClipboardAfterCopy,
    flushPendingCloudClipboard,
    mirrorLocalTextToCloud,
    syncLocalClipboardToCloudOnFocus,
    showCopySyncHint,
    hideCopySyncHint,
    applyGatewayStateMeta,
    applyResolutionMeta,
    applyFpsMeta,
    applyViewerTheme,
    applyLiveConfig,
    setServerAutoOverlay: (val) => {
      serverAutoOverlay = Boolean(val);
      syncSettingsUi();
    },
    setAutoReturnMs: (ms) => {
      const n = Number(ms);
      if (Number.isFinite(n) && n >= 0) {
        serverAutoReturnMs = Math.floor(n);
        if (lastGatewayState) {
          lastGatewayState = { ...lastGatewayState, autoReturnMs: serverAutoReturnMs };
          renderStateGrid(lastGatewayState);
        }
        syncSettingsUi();
      }
    },
    syncSettingsUi,
    refreshState,
  };
}
