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
import {
  getViewerLang,
  localizeProviderLabel,
  localizeServerMessage,
  onViewerLangChange,
  setViewerLang,
  t,
} from "./viewer-i18n.mjs";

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

export async function copyTextWithHttpFallback(
  text,
  {
    navigatorObj = typeof navigator !== "undefined" ? navigator : null,
    documentObj = typeof document !== "undefined" ? document : null,
    visibleTextarea = null,
  } = {},
) {
  const str = String(text ?? "");
  if (navigatorObj?.clipboard?.writeText) {
    try {
      await navigatorObj.clipboard.writeText(str);
      return true;
    } catch {}
  }
  if (!documentObj || typeof documentObj.execCommand !== "function") {
    return false;
  }
  const prevActive = documentObj.activeElement || null;
  if (visibleTextarea && typeof visibleTextarea.select === "function" && visibleTextarea.value === str) {
    try {
      visibleTextarea.focus?.({ preventScroll: true });
      visibleTextarea.select();
      visibleTextarea.setSelectionRange?.(0, str.length);
      if (documentObj.execCommand("copy")) return true;
    } catch {}
  }
  if (typeof documentObj.createElement !== "function" || !documentObj.body?.appendChild) {
    return false;
  }
  const ta = documentObj.createElement("textarea");
  ta.value = str;
  ta.readOnly = true;
  if (typeof ta.setAttribute === "function") {
    ta.setAttribute("aria-hidden", "true");
  }
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  ta.style.top = "0";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  documentObj.body.appendChild(ta);
  try {
    ta.focus?.({ preventScroll: true });
    ta.select?.();
    ta.setSelectionRange?.(0, str.length);
    return Boolean(documentObj.execCommand("copy"));
  } catch {
    return false;
  } finally {
    try {
      if (typeof ta.remove === "function") ta.remove();
      else documentObj.body?.removeChild?.(ta);
    } catch {}
    try {
      if (prevActive && prevActive !== ta && typeof prevActive.focus === "function") {
        prevActive.focus({ preventScroll: true });
      }
    } catch {}
  }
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
  onAudioPlaying,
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
  const drawerLangPresets = document.getElementById("drawerLangPresets");
  const drawerSyncRemoteLangToggle = document.getElementById("drawerSyncRemoteLangToggle");
  const drawerRemoteLangSelect = document.getElementById("drawerRemoteLangSelect");
  const drawerRemoteTzInput = document.getElementById("drawerRemoteTzInput");
  const drawerRemoteLocaleApplyBtn = document.getElementById("drawerRemoteLocaleApplyBtn");
  const drawerRemoteLocaleStatus = document.getElementById("drawerRemoteLocaleStatus");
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
  const drawerAudioBadge = document.getElementById("drawerAudioBadge");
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
  let lastFilesListing = null;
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
  let termPristine = true;
  let clipStatusPristine = true;
  if (drawerTermExit && !drawerTermExit.textContent) drawerTermExit.textContent = t("term.ready");
  if (drawerTermOut && !drawerTermOut.textContent) drawerTermOut.textContent = t("term.initialOut");
  if (drawerClipStatus && !drawerClipStatus.textContent) drawerClipStatus.textContent = t("clip.statusDefault");
  if (previewTitle && !previewTitle.textContent) previewTitle.textContent = t("files.previewTitle");
  if (previewZoomBtn && !previewZoomBtn.textContent) previewZoomBtn.textContent = t("files.previewZoom2x");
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
        ? t("settings.liveReuseDetected")
        : t("settings.liveReuseHintOther");
    }
    if (drawerLiveStatus && cfg) {
      if (!cfg.enabled) {
        drawerLiveStatus.textContent = t("settings.liveDisabled");
      } else if (cfg.available) {
        const keyNote = cfg.hasIndependentKey
          ? t("settings.liveKeyIndep", { mask: cfg.apiKeyMask })
          : t("settings.liveKeyReuse");
        drawerLiveStatus.textContent = t("settings.liveReady", {
          label: localizeProviderLabel(cfg.provider, cfg.label || cfg.provider),
          model: cfg.model,
          keyNote,
        });
      } else {
        drawerLiveStatus.textContent = t("settings.liveMissingKey");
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
    if (drawerLiveStatus) drawerLiveStatus.textContent = t("settings.liveSaving");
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
        headers: { "content-type": "application/json", "x-clouddive-lang": getViewerLang() },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const errText = localizeServerMessage(data.error || `HTTP ${res.status}`);
        if (drawerLiveStatus) drawerLiveStatus.textContent = t("settings.liveSaveFailed", { error: errText });
        showToast(t("settings.liveSaveFailedToast", { error: errText }), 2600);
        return;
      }
      if (drawerLiveApiKey) drawerLiveApiKey.value = "";
      if (data.config) applyLiveConfig(data.config);
      showToast(t("settings.liveSavedToast"), 1800);
    } catch (err) {
      if (drawerLiveStatus) drawerLiveStatus.textContent = t("settings.liveSaveFailed", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      liveBusy = false;
      if (drawerLiveSaveBtn) drawerLiveSaveBtn.disabled = false;
    }
  }

  async function testLiveConfig() {
    if (liveBusy) return;
    liveBusy = true;
    if (drawerLiveTestBtn) drawerLiveTestBtn.disabled = true;
    if (drawerLiveStatus) drawerLiveStatus.textContent = t("settings.liveTesting");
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
        headers: { "content-type": "application/json", "x-clouddive-lang": getViewerLang() },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
      const msg = localizeServerMessage(data.message || "");
      if (drawerLiveStatus) {
        drawerLiveStatus.textContent = data.ok ? `✓ ${msg}` : `✕ ${msg || t("settings.liveTestFailDefault")}`;
      }
      showToast(data.ok ? msg : (msg || t("settings.liveTestFailDefault")), 2600);
    } catch (err) {
      if (drawerLiveStatus) drawerLiveStatus.textContent = t("settings.liveTestErr", { error: err instanceof Error ? err.message : String(err) });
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

  let remoteLocaleSyncing = false;
  let currentRemoteLang = "";
  let currentRemoteTz = "";
  let currentRemoteLangMode = "auto";
  let currentRemoteTzMode = "auto";

  function syncRemoteLocaleUi() {
    if (drawerRemoteLocaleStatus) {
      if (remoteLocaleSyncing) {
        drawerRemoteLocaleStatus.textContent = t("lang.remoteApplying");
      } else if (currentRemoteLang || currentRemoteTz) {
        drawerRemoteLocaleStatus.textContent = t("lang.remoteStatus", {
          lang: currentRemoteLang || "C.UTF-8",
          tz: currentRemoteTz || "UTC",
        });
      }
    }
    if (drawerRemoteLocaleApplyBtn) {
      drawerRemoteLocaleApplyBtn.disabled = remoteLocaleSyncing || getLifecyclePhase?.() !== "running";
    }
  }

  function applyLocaleMeta(meta = {}) {
    if (!meta || typeof meta !== "object") return;
    if (typeof meta.effectiveLang === "string" && meta.effectiveLang) currentRemoteLang = meta.effectiveLang;
    else if (typeof meta.lang === "string" && meta.lang) currentRemoteLang = meta.lang;
    if (typeof meta.effectiveTimezone === "string" && meta.effectiveTimezone) currentRemoteTz = meta.effectiveTimezone;
    else if (typeof meta.tz === "string" && meta.tz) currentRemoteTz = meta.tz;
    else if (typeof meta.timezone === "string" && meta.timezone) currentRemoteTz = meta.timezone;
    if (typeof meta.langMode === "string") currentRemoteLangMode = meta.langMode;
    if (typeof meta.tzMode === "string") currentRemoteTzMode = meta.tzMode;
    if (drawerRemoteLangSelect && !remoteLocaleSyncing) {
      const targetVal = currentRemoteLangMode === "auto" ? "auto" : currentRemoteLang;
      if ([...drawerRemoteLangSelect.options].some((o) => o.value === targetVal)) {
        drawerRemoteLangSelect.value = targetVal;
      }
    }
    if (drawerRemoteTzInput && document.activeElement !== drawerRemoteTzInput && !remoteLocaleSyncing) {
      drawerRemoteTzInput.value = currentRemoteTzMode === "auto" ? "auto" : currentRemoteTz;
    }
    if (lastGatewayState) {
      lastGatewayState = {
        ...lastGatewayState,
        lang: currentRemoteLang || lastGatewayState.lang,
        effectiveLang: currentRemoteLang || lastGatewayState.effectiveLang,
        effectiveTimezone: currentRemoteTz || lastGatewayState.effectiveTimezone,
        langMode: currentRemoteLangMode,
        tzMode: currentRemoteTzMode,
      };
      renderStateGrid(lastGatewayState);
    }
    syncRemoteLocaleUi();
  }

  async function requestRemoteLocaleUpdate(payload = {}) {
    if (remoteLocaleSyncing) return;
    remoteLocaleSyncing = true;
    syncRemoteLocaleUi();
    try {
      const res = await fetch(withTicket("./locale"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-clouddive-lang": getViewerLang() },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        applyLocaleMeta(data);
        showToast(
          data.desktopRestarted
            ? t("lang.remoteAppliedRestarted", { lang: data.effectiveLang || data.lang, tz: data.effectiveTimezone || data.tz })
            : t("lang.remoteApplied", { lang: data.effectiveLang || data.lang, tz: data.effectiveTimezone || data.tz }),
          2600,
        );
      } else {
        showToast(t("lang.remoteFailed", { error: localizeServerMessage(data?.error || `HTTP ${res.status}`) }), 2600);
      }
    } catch (err) {
      showToast(t("lang.remoteFailed", { error: err instanceof Error ? err.message : String(err) }), 2600);
    } finally {
      remoteLocaleSyncing = false;
      syncRemoteLocaleUi();
    }
  }

  function syncLangPresetsUi() {
    const lang = getViewerLang();
    if (drawerLangPresets) {
      for (const btn of drawerLangPresets.querySelectorAll("button[data-lang-mode]")) {
        btn.classList.toggle("active", btn.dataset.langMode === lang);
      }
    }
    syncRemoteLocaleUi();
  }

  function syncFpsUi() {
    const disabled = fpsSwitching || getLifecyclePhase?.() !== "running";
    if (drawerFpsPresets) {
      for (const btn of drawerFpsPresets.querySelectorAll("button[data-fps-mode]")) {
        const val = btn.dataset.fpsMode || "auto";
        btn.classList.toggle("active", String(currentFpsMode) === val);
        btn.disabled = disabled;
        if (val === "auto") {
          btn.textContent = t("settings.fpsAuto", { fps: currentAutoFps });
        }
      }
    }
    if (drawerFpsStatus) {
      if (fpsSwitching) {
        drawerFpsStatus.textContent = t("settings.fpsSwitching");
      } else if (String(currentFpsMode) === "60" && currentCpuCount <= 4) {
        drawerFpsStatus.textContent = t("settings.fpsHighWarn", { cpus: currentCpuCount, autoFps: currentAutoFps });
      } else if (String(currentFpsMode) === "auto") {
        drawerFpsStatus.textContent = t("settings.fpsAutoStatus", { cpus: currentCpuCount, fps: currentEffectiveFps });
      } else {
        drawerFpsStatus.textContent = t("settings.fpsManualStatus", { cpus: currentCpuCount, fps: currentEffectiveFps, autoFps: currentAutoFps });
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
        showToast(t("settings.fpsFailed", { error: localizeServerMessage(data.error || `HTTP ${res.status}`) }), 2400);
        return;
      }
      applyFpsMeta(data);
      showToast(
        data.fpsMode === "auto"
          ? t("settings.fpsAutoDone", { fps: data.fps })
          : t("settings.fpsManualDone", { fps: data.fps }),
        1800,
      );
    } catch (err) {
      showToast(t("settings.fpsFailed", { error: err instanceof Error ? err.message : String(err) }), 2200);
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
      drawerResFitBtn.textContent = resolutionSwitching ? t("settings.resSwitchingBtn") : t("settings.resFit");
    }
    if (drawerResStatus) {
      if (resolutionSwitching) {
        drawerResStatus.textContent = t("settings.resSwitching");
      } else if (resolutionSwitchable) {
        drawerResStatus.textContent = t("settings.resSwitchable", { width: desk.width, height: desk.height });
      } else {
        drawerResStatus.textContent = t("settings.resFixed", { width: desk.width, height: desk.height });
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
        showToast(t("settings.resFailed", { error: localizeServerMessage(data.error || `HTTP ${res.status}`) }), 2600);
        return;
      }
      // Update local state directly from the response metadata (never triggering a redundant
      // synchronous probeGatewayState round-trip after a live resolution switch).
      resolutionSwitching = false;
      onResolutionApplied?.(data);
      applyResolutionMeta(data);
      showToast(
        data.changed === false
          ? t("settings.resAlready", { width: data.width, height: data.height })
          : t("settings.resDone", { width: data.width, height: data.height }),
        2000,
      );
    } catch (err) {
      showToast(t("settings.resFailed", { error: err instanceof Error ? err.message : String(err) }), 2400);
    } finally {
      resolutionSwitching = false;
      syncResolutionUi();
    }
  }

  function syncAudioUi() {
    const st = getAudioState?.() || {
      enabled: false,
      available: false,
      playing: false,
      connected: false,
      mutedByVoice: false,
      voiceActive: false,
    };
    if (drawerAudioToggle) {
      drawerAudioToggle.checked = Boolean(st.enabled);
      drawerAudioToggle.disabled = !st.available || getLifecyclePhase?.() !== "running";
    }
    if (drawerAudioBadge) {
      if (!st.available) {
        drawerAudioBadge.className = "drawer-pill warn";
        drawerAudioBadge.textContent = t("settings.audioBadgeUnavailable");
      } else if (st.voiceActive || st.mutedByVoice) {
        drawerAudioBadge.className = "drawer-pill warn";
        drawerAudioBadge.textContent = t("settings.audioBadgeVoicePaused");
      } else if (st.enabled && st.connected) {
        drawerAudioBadge.className = "drawer-pill ok";
        drawerAudioBadge.textContent = t("settings.audioBadgeOn");
      } else if (st.enabled) {
        drawerAudioBadge.className = "drawer-pill";
        drawerAudioBadge.textContent = t("settings.audioBadgeConnecting");
      } else if (st.playing) {
        drawerAudioBadge.className = "drawer-pill warn";
        drawerAudioBadge.textContent = t("settings.audioBadgeSoundDetected");
      } else {
        drawerAudioBadge.className = "drawer-pill";
        drawerAudioBadge.textContent = t("settings.audioBadgeMuted");
      }
    }
    if (drawerAudioStatus) {
      if (!st.available) {
        drawerAudioStatus.textContent = t("settings.audioUnavailable");
      } else if (st.voiceActive || st.mutedByVoice) {
        drawerAudioStatus.textContent = t("settings.audioMutedByVoice");
      } else if (st.enabled) {
        drawerAudioStatus.textContent = st.connected ? t("settings.audioPlaying") : t("settings.audioConnecting");
      } else if (st.playing) {
        drawerAudioStatus.textContent = t("settings.audioMutedDetected");
      } else {
        drawerAudioStatus.textContent = t("settings.audioMuted");
      }
    }
  }

  function syncSettingsUi() {
    syncFpsUi();
    applyViewerTheme(viewerThemeMode);
    syncLangPresetsUi();
    if (drawerOverlayLocalToggle) drawerOverlayLocalToggle.checked = Boolean(isOverlayVisible?.());
    if (drawerAutoOverlayServerToggle) {
      drawerAutoOverlayServerToggle.checked = serverAutoOverlay;
      drawerAutoOverlayServerToggle.disabled = getLifecyclePhase?.() !== "running";
    }
    if (drawerAutoReturnToggle) {
      drawerAutoReturnToggle.checked = serverAutoReturnMs > 0;
      drawerAutoReturnToggle.disabled = getLifecyclePhase?.() !== "running";
    }
    if (drawerAutoReturnStatus) {
      if (serverAutoReturnMs > 0) {
        const secs = Math.round(serverAutoReturnMs / 1000);
        drawerAutoReturnStatus.textContent = t("settings.autoReturnOn", { secs });
      } else {
        drawerAutoReturnStatus.textContent = t("settings.autoReturnOff");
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
        ? t("settings.unloadGuardOn", { modClose, modReload })
        : t("settings.unloadGuardOff");
    }
    if (drawerKeyboardLockToggle) {
      drawerKeyboardLockToggle.checked = Boolean(sc.keyboardLockEnabled);
      drawerKeyboardLockToggle.disabled = !sc.keyboardLockSupported;
    }
    if (drawerKeyboardLockStatus) {
      if (!sc.keyboardLockSupported) {
        drawerKeyboardLockStatus.textContent = t("settings.kbdLockUnsupported");
      } else if (sc.keyboardLockActive) {
        drawerKeyboardLockStatus.textContent = t("settings.kbdLockActive", { modClose });
      } else if (sc.keyboardLockEnabled) {
        drawerKeyboardLockStatus.textContent = t("settings.kbdLockReady");
      } else {
        drawerKeyboardLockStatus.textContent = t("settings.kbdLockOff");
      }
    }
    if (drawerClipAutoSyncToggle) {
      drawerClipAutoSyncToggle.checked = autoSyncCloudToLocal;
    }
    if (drawerClipAutoSyncStatus) {
      drawerClipAutoSyncStatus.textContent = autoSyncCloudToLocal
        ? t("settings.clipAutoSyncOn", { modCopy })
        : t("settings.clipAutoSyncOff");
    }
    if (drawerClipAutoPushToggle) {
      drawerClipAutoPushToggle.checked = autoPushLocalToCloud;
      drawerClipAutoPushToggle.disabled = typeof navigator === "undefined" || !navigator.clipboard?.readText;
    }
    if (drawerClipAutoPushStatus) {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        drawerClipAutoPushStatus.textContent = t("settings.clipAutoPushUnsupported", { modPaste });
      } else if (autoPushLocalToCloud) {
        drawerClipAutoPushStatus.textContent = t("settings.clipAutoPushOn", { modPaste });
      } else {
        drawerClipAutoPushStatus.textContent = t("settings.clipAutoPushOff", { modPaste });
      }
    }
    syncResolutionUi();
    syncAudioUi();
    syncPowerUi();
    syncLiveConfigUi();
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
        drawerPowerBadge.textContent = t("settings.powerBadgeExternal");
      } else if (info.ephemeral) {
        drawerPowerBadge.className = "drawer-pill warn";
        drawerPowerBadge.textContent = t("settings.powerBadgeEphemeral");
      } else {
        drawerPowerBadge.className = "drawer-pill ok";
        drawerPowerBadge.textContent = t("settings.powerBadgeReady");
      }
    }
    if (drawerSaveNowBtn) {
      drawerSaveNowBtn.hidden = Boolean(info.ephemeral);
      drawerSaveNowBtn.disabled = saveNowBusy || shutdownBusy || !running;
      drawerSaveNowBtn.textContent = saveNowBusy ? t("settings.savingNow") : t("settings.saveNow");
    }
    if (drawerShutdownBtn) {
      drawerShutdownBtn.disabled = shutdownBusy || saveNowBusy || !running;
      drawerShutdownBtn.textContent = info.ephemeral ? t("settings.shutdownNow") : t("settings.shutdownSave");
    }
    if (drawerPowerHint) {
      if (!info.supported) {
        drawerPowerHint.textContent = t("settings.powerHintExternal");
      } else if (info.ephemeral) {
        drawerPowerHint.textContent = t("settings.powerHintEphemeral");
      } else if (info.restoreFailed) {
        drawerPowerHint.textContent = t("settings.powerHintRestoreFailed");
      } else {
        drawerPowerHint.textContent = t("settings.powerHintDefault");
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
        showToast(t("settings.saveNowFailed", { error: localizeServerMessage(data?.error || `HTTP ${res.status}`) }), 3000);
        return;
      }
      if (data.skipped) {
        showToast(t("settings.saveNowSkipped", { reason: data.reason || t("settings.saveNowSkippedDefault") }), 2200);
      } else {
        const archiveLabel = data.archive ? `: ${data.archive}` : "";
        showToast(t("settings.saveNowDone", { archive: archiveLabel }), 2400);
      }
    } catch (err) {
      showToast(t("settings.saveNowErr", { error: err instanceof Error ? err.message : String(err) }), 2800);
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
    const backendLabel = info.backend === "github" ? t("shutdown.backendGithub") : t("shutdown.backendCnb");
    if (shutdownTargetPill) {
      shutdownTargetPill.className = `drawer-pill ${info.supported ? (info.ephemeral ? "warn" : "ok") : "warn"}`;
      shutdownTargetPill.textContent = !info.supported
        ? t("shutdown.badgeNoStop")
        : info.ephemeral
          ? t("shutdown.badgeEphemeral", { backend: backendLabel })
          : backendLabel;
    }
    if (shutdownModalDesc) {
      if (!info.supported) {
        shutdownModalDesc.textContent = t("shutdown.descNoStop");
      } else if (info.ephemeral) {
        shutdownModalDesc.textContent = t("shutdown.descEphemeral");
      } else if (info.restoreFailed) {
        shutdownModalDesc.textContent = t("shutdown.descRestoreFailed");
      } else {
        shutdownModalDesc.textContent = t("shutdown.descDefault");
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
        ? t("settings.shuttingDown")
        : info.ephemeral || info.restoreFailed
          ? t("settings.shutdownNow")
          : t("settings.shutdownSave");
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
        const errMsg = data?.error ? localizeServerMessage(data.error) : t("shutdown.reqFailed", { status: res.status });
        const isSaveFailure = data?.code === "SAVE_FAILED" || data?.stage === "save";
        shutdownBusy = false;
        syncPowerUi();
        shutdownOpen = true;
        renderShutdownModalState({
          errorText: isSaveFailure
            ? t("shutdown.saveFailedAborted", { error: errMsg })
            : t("shutdown.failed", { error: errMsg }),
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
      renderShutdownModalState({ errorText: t("shutdown.reqErr", { error: errMsg }), showSkipSave: false });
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
      empty.textContent = t("settings.stateLoading");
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
    addRow(t("settings.stateVersion"), s.version ? `v${s.version}` : "legacy");
    addRow(t("settings.stateSha"), formatShortSha(s.imageSha));
    addRow(t("settings.stateBuiltAt"), s.builtAt || t("settings.stateDevBuild"));
    addRow(t("settings.stateMode"), s.ephemeral ? t("settings.stateEphemeral") : t("settings.statePersistent"));
    const secUser = s.desktopUser || "root";
    addRow(
      t("settings.stateSecurity"),
      s.dropPrivileges ? t("settings.stateNonRoot", { user: secUser }) : t("settings.stateCompat", { user: secUser }),
    );
    addRow(t("settings.stateResolution"), `${s.width || desk.width}×${s.height || desk.height}`);
    const be = s.displayBackend || displayBackend || "xvfb";
    addRow(t("settings.stateDisplayBackend"), be === "xtigervnc" ? t("settings.stateXtigervnc") : t("settings.stateXvfb"));
    addRow(
      t("settings.stateAudio"),
      s.audioEnabled === false
        ? t("settings.stateAudioOff")
        : s.audioAvailable
          ? (s.audioPlaying || s.audio?.playing ? t("settings.stateAudioReadyPlaying") : t("settings.stateAudioReady"))
          : t("settings.stateAudioMissing"),
    );
    addRow(t("settings.stateDock"), s.hideDock ? t("settings.stateDockHidden") : t("settings.stateDockShown"));
    addRow(t("settings.stateTz"), s.effectiveTimezone || s.timezone || t("settings.stateTzDefault"));
    addRow(t("settings.stateLang"), s.lang || "C.UTF-8");
    addRow(
      t("settings.stateProxy"),
      s.proxyConfigured ? (s.proxyRedacted || t("settings.stateProxyConfigured")) : t("settings.stateProxyNone"),
    );
    const idleMin = Number(s.idleTimeoutMs) > 0
      ? t("settings.stateIdleMin", { min: Math.round(s.idleTimeoutMs / 60000) })
      : t("settings.stateOff");
    const idleCur = Number.isFinite(Number(s.idleMs))
      ? t("settings.stateIdleCur", { sec: Math.round(s.idleMs / 1000) })
      : "";
    addRow(t("settings.stateIdle"), `${idleMin}${Number(s.idleTimeoutMs) > 0 ? idleCur : ""}`);
    const retMs = typeof s.autoReturnMs === "number" ? s.autoReturnMs : serverAutoReturnMs;
    addRow(
      t("settings.stateAutoReturn"),
      retMs > 0 ? t("settings.stateAutoReturnVal", { sec: Math.round(retMs / 1000) }) : t("settings.stateOff"),
    );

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
    addRow(t("settings.stateHealth"), pills);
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
    applyLocaleMeta(data);
    if (typeof data.audioPlaying === "boolean") onAudioPlaying?.(data.audioPlaying);
    else if (typeof data.audio?.playing === "boolean") onAudioPlaying?.(data.audio.playing);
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
    confirmLabel = t("files.confirm"),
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
    previewMeta.textContent = t("files.previewLoadingMeta");
    previewZoomBtn.hidden = true;
    previewCopyBtn.hidden = true;
    previewDownloadLink.href = withTicket(`./files/download?path=${encodeURIComponent(item.relPath)}`);
    previewDownloadLink.download = item.name;
    previewBody.textContent = "";
    const loading = document.createElement("div");
    loading.className = "drawer-empty";
    loading.textContent = t("files.previewLoadingBody");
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
        previewZoomBtn.textContent = t("files.previewZoom2x");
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
          previewZoomBtn.textContent = previewImgZoomed ? t("files.previewZoomFit") : t("files.previewZoom2x");
        });
        wrap.appendChild(img);
        previewBody.appendChild(wrap);
        return;
      }

      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        previewMeta.textContent = t("files.previewUnavailable", { status: res.status });
        previewBody.textContent = "";
        const msg = document.createElement("div");
        msg.className = "drawer-empty";
        msg.textContent = data.error ? localizeServerMessage(data.error) : t("files.previewUnsupported", { status: res.status });
        previewBody.appendChild(msg);
        return;
      }

      previewCurrentText = String(data.content || "");
      const truncNote = data.truncated
        ? t("files.previewTruncated", { bytes: formatBytesHuman(data.bytes), total: formatBytesHuman(data.totalBytes) })
        : "";
      previewMeta.textContent = `${data.mime || "text/plain"} · ${formatBytesHuman(data.bytes)}${truncNote}`;
      previewCopyBtn.hidden = false;
      previewBody.textContent = "";
      const pre = document.createElement("pre");
      pre.className = "preview-text";
      pre.textContent = previewCurrentText;
      previewBody.appendChild(pre);
    } catch (err) {
      if (!previewOpen) return;
      previewMeta.textContent = t("files.previewFailed");
      previewBody.textContent = "";
      const msg = document.createElement("div");
      msg.className = "drawer-empty";
      msg.textContent = t("chat.networkErr", { error: err instanceof Error ? err.message : String(err) });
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
    previewZoomBtn.textContent = previewImgZoomed ? t("files.previewZoomFit") : t("files.previewZoom2x");
  });
  previewCopyBtn?.addEventListener("click", async () => {
    if (!previewCurrentText) return;
    try {
      await navigator.clipboard?.writeText(previewCurrentText);
      showToast(t("files.previewCopied"), 1500);
    } catch {
      showToast(t("files.previewCopyManual"), 2000);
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
      feedbackSubmitBtn.textContent = t("feedback.submitPlatform", { platform: platLabel });
    }
    if (feedbackAiDraftBtn) {
      feedbackAiDraftBtn.disabled = feedbackBusy || !feedbackMeta.aiDraftAvailable;
      feedbackAiDraftBtn.title = feedbackMeta.aiDraftAvailable
        ? t("feedback.aiDraftTitle")
        : t("feedback.aiDraftDisabled");
    }
    if (feedbackStatus && !feedbackBusy) {
      feedbackStatus.textContent = feedbackMeta.canAutoCreate
        ? t("feedback.statusDirect", { platform: platLabel, repo: feedbackMeta.repo })
        : t("feedback.statusPrefill", { platform: platLabel, repo: feedbackMeta.repo });
    }
    if (drawerFeedbackSummary) {
      drawerFeedbackSummary.textContent = t("settings.feedbackSummary", { platform: platLabel, repo: feedbackMeta.repo });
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
      feedbackResultMsg.textContent = t("feedback.createdMsg", {
        platform: platLabel,
        num: data.number ? ` #${data.number}` : "",
        title: data.title || "",
      });
      if (data.url) {
        const openLink = document.createElement("a");
        openLink.className = "drawer-btn mini primary";
        openLink.href = data.url;
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.textContent = t("feedback.openIssueLink", { platform: platLabel });
        feedbackResultActions.appendChild(openLink);

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "drawer-btn mini";
        copyBtn.textContent = t("feedback.copyLink");
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard?.writeText(data.url);
            showToast(t("feedback.copiedLink"), 1600);
          } catch {
            showToast(t("feedback.copyLinkManual"), 1800);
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
    feedbackResultMsg.textContent = data.reason
      ? localizeServerMessage(data.reason)
      : t("feedback.prefillFallback", { platform: platLabel });
    if (data.fallbackUrl) {
      const prefillLink = document.createElement("a");
      prefillLink.className = "drawer-btn mini primary";
      prefillLink.href = data.fallbackUrl;
      prefillLink.target = "_blank";
      prefillLink.rel = "noopener noreferrer";
      prefillLink.textContent = t("feedback.openPrefillLink", { platform: platLabel });
      feedbackResultActions.appendChild(prefillLink);
    }
    if (data.body) {
      const copyMdBtn = document.createElement("button");
      copyMdBtn.type = "button";
      copyMdBtn.className = "drawer-btn mini";
      copyMdBtn.textContent = t("feedback.copyMd");
      copyMdBtn.addEventListener("click", async () => {
        try {
          const full = data.title ? `# ${data.title}\n\n${data.body}` : data.body;
          await navigator.clipboard?.writeText(full);
          showToast(t("feedback.copiedMd"), 1600);
        } catch {
          showToast(t("feedback.copyMdManual"), 1800);
        }
      });
      feedbackResultActions.appendChild(copyMdBtn);
    }
    if (feedbackResultHint) {
      feedbackResultHint.hidden = !data.permissionHint;
      feedbackResultHint.textContent = data.permissionHint ? localizeServerMessage(data.permissionHint) : "";
    }
  }

  async function handleFeedbackAiDraft() {
    if (feedbackBusy) return;
    const rawText = String(feedbackBodyInput?.value || "").trim() || String(feedbackTitleInput?.value || "").trim();
    if (!rawText) {
      showToast(t("feedback.enterDescFirst"), 1800);
      feedbackBodyInput?.focus({ preventScroll: true });
      return;
    }
    feedbackBusy = true;
    if (feedbackAiDraftBtn) feedbackAiDraftBtn.disabled = true;
    if (feedbackSubmitBtn) feedbackSubmitBtn.disabled = true;
    if (feedbackStatus) feedbackStatus.textContent = t("feedback.aiDrafting");
    clearFeedbackResult();
    try {
      const res = await fetch(withTicket("./feedback/draft"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-clouddive-lang": getViewerLang() },
        body: JSON.stringify({ text: rawText, type: feedbackType, lang: getViewerLang() }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const msg = localizeServerMessage(data.error || `HTTP ${res.status}`);
        if (feedbackStatus) feedbackStatus.textContent = t("feedback.aiDraftFailed", { error: msg });
        showToast(t("feedback.aiDraftFailed", { error: msg }), 2400);
        return;
      }
      if (data.type) setFeedbackType(data.type);
      if (feedbackTitleInput && data.title) feedbackTitleInput.value = data.title;
      if (feedbackBodyInput && data.body) feedbackBodyInput.value = data.body;
      if (feedbackStatus) feedbackStatus.textContent = t("feedback.aiDraftDone", { model: data.model || "AI" });
      showToast(t("feedback.aiDraftToast"), 1800);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (feedbackStatus) feedbackStatus.textContent = t("feedback.aiDraftErr", { error: msg });
      showToast(t("feedback.aiDraftErr", { error: msg }), 2200);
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
      showToast(t("feedback.enterTitleOrDesc"), 1800);
      feedbackBodyInput?.focus({ preventScroll: true });
      return;
    }
    feedbackBusy = true;
    if (feedbackSubmitBtn) {
      feedbackSubmitBtn.disabled = true;
      feedbackSubmitBtn.textContent = t("feedback.submitting");
    }
    if (feedbackAiDraftBtn) feedbackAiDraftBtn.disabled = true;
    clearFeedbackResult();
    const platLabel = feedbackMeta?.platformLabel || t("feedback.targetFallback");
    if (feedbackStatus) feedbackStatus.textContent = t("feedback.submittingStatus", { platform: platLabel });
    try {
      const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "").slice(0, 120) : "";
      const platform =
        feedbackMeta?.configurablePlatform && feedbackPlatformSelect ? feedbackPlatformSelect.value : "";
      const res = await fetch(withTicket("./feedback"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-clouddive-lang": getViewerLang() },
        body: JSON.stringify({
          type: feedbackType,
          title,
          body,
          lang: getViewerLang(),
          includeEnv: feedbackIncludeEnv ? Boolean(feedbackIncludeEnv.checked) : true,
          clientInfo: ua,
          ...(platform ? { platform } : {}),
        }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const msg = localizeServerMessage(data.error || `HTTP ${res.status}`);
        if (feedbackStatus) feedbackStatus.textContent = t("feedback.submitFailed", { error: msg });
        showToast(t("feedback.submitFailed", { error: msg }), 2600);
        return;
      }
      renderFeedbackResult(data);
      if (data.created) {
        if (feedbackTitleInput) feedbackTitleInput.value = "";
        if (feedbackBodyInput) feedbackBodyInput.value = "";
        if (feedbackStatus) feedbackStatus.textContent = t("feedback.submitSuccessStatus", { repo: data.repo });
        showToast(t("feedback.submitSuccessToast", {
          platform: data.platformLabel || platLabel,
          num: data.number ? ` #${data.number}` : "",
        }), 2400);
      } else {
        if (feedbackStatus) feedbackStatus.textContent = t("feedback.submitPrefillStatus");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (feedbackStatus) feedbackStatus.textContent = t("chat.networkErr", { error: msg });
      showToast(t("feedback.submitFailed", { error: msg }), 2400);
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
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        closeFeedbackModal();
        return;
      }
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
      title: t("files.newFolderTitle"),
      desc: t("files.newFolderDesc", { dir: drawerCurrentDir ? `${drawerWorkspaceRoot}/${drawerCurrentDir}` : drawerWorkspaceRoot }),
      inputValue: "",
      placeholder: t("files.newFolderPlaceholder"),
      confirmLabel: t("files.create"),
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
        showToast(t("files.createFailed", { error: localizeServerMessage(data.error || `HTTP ${res.status}`) }), 2400);
        return;
      }
      showToast(t("files.createdToast", { name: data.name }), 1600);
      await loadFiles(drawerCurrentDir, { fallbackToRoot: true });
    } catch (err) {
      showToast(t("files.createFailed", { error: err instanceof Error ? err.message : String(err) }), 2200);
    }
  }

  async function handleRename(item) {
    const kind = item.type === "dir" ? t("files.kindDir") : t("files.kindFile");
    const nextName = await openInlineDialog({
      title: t("files.renameTitle", { kind }),
      desc: t("files.origPath", { path: item.relPath }),
      inputValue: item.name,
      placeholder: t("files.renamePlaceholder"),
      confirmLabel: t("files.rename"),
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
        showToast(t("files.renameFailed", { error: localizeServerMessage(data.error || `HTTP ${res.status}`) }), 2400);
        return;
      }
      showToast(t("files.renamedToast", { name: data.name }), 1600);
      await loadFiles(drawerCurrentDir, { fallbackToRoot: true });
    } catch (err) {
      showToast(t("files.renameFailed", { error: err instanceof Error ? err.message : String(err) }), 2200);
    }
  }

  async function handleDelete(item) {
    const kind = item.type === "dir" ? t("files.kindDir") : t("files.kindFile");
    const confirmed = await openInlineDialog({
      title: t("files.deleteTitle", { kind }),
      desc: item.type === "dir"
        ? t("files.deleteDirDesc", { path: item.relPath })
        : t("files.deleteFileDesc", { path: item.relPath }),
      inputValue: null,
      confirmLabel: t("files.deleteConfirm"),
      danger: true,
    });
    if (confirmed !== true) return;
    try {
      const res = await fetch(withTicket(`./files?path=${encodeURIComponent(item.relPath)}`), {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        showToast(t("files.deleteFailed", { error: localizeServerMessage(data.error || `HTTP ${res.status}`) }), 2400);
        return;
      }
      showToast(t("files.deletedToast", { name: item.name }), 1600);
      await loadFiles(drawerCurrentDir, { fallbackToRoot: true });
    } catch (err) {
      showToast(t("files.deleteFailed", { error: err instanceof Error ? err.message : String(err) }), 2200);
    }
  }

  function renderFileList(listing) {
    lastFilesListing = listing;
    drawerFileList.textContent = "";
    const entries = Array.isArray(listing.entries) ? listing.entries : [];
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "drawer-empty";
      empty.textContent = t("files.emptyDir");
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
      main.title = item.type === "dir" ? t("files.openDirTitle", { name: item.name }) : t("files.previewFileTitle", { name: item.name });
      const nameEl = document.createElement("div");
      nameEl.className = "drawer-file-name";
      nameEl.textContent = `${item.type === "dir" ? "📁 " : "📄 "}${item.name}`;
      nameEl.title = item.name;
      const metaEl = document.createElement("div");
      metaEl.className = "drawer-file-meta";
      metaEl.textContent = item.type === "dir"
        ? t("files.dirMeta", { time: formatShortTime(item.mtime) })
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
        prevBtn.textContent = t("files.preview");
        prevBtn.addEventListener("click", () => void openFilePreview(item));
        actions.appendChild(prevBtn);

        const dlLink = document.createElement("a");
        dlLink.className = "drawer-btn mini";
        dlLink.textContent = t("files.download");
        dlLink.href = withTicket(`./files/download?path=${encodeURIComponent(item.relPath)}`);
        dlLink.download = item.name;
        actions.appendChild(dlLink);
      }

      if (!item.protected) {
        const renBtn = document.createElement("button");
        renBtn.type = "button";
        renBtn.className = "drawer-btn mini";
        renBtn.textContent = t("files.renameShort");
        renBtn.title = t("files.rename");
        renBtn.addEventListener("click", () => void handleRename(item));
        actions.appendChild(renBtn);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "drawer-btn mini danger";
        delBtn.textContent = t("files.deleteShort");
        delBtn.title = t("files.delete");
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
          errDiv.textContent = t("files.loadFailed", { error: localizeServerMessage(data.error || `HTTP ${res.status}`) });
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
        errDiv.textContent = t("chat.networkErr", { error: err instanceof Error ? err.message : String(err) });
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
      showToast?.(t("files.invalidPath"), 2000);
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
      showToast?.(t("files.invalidPath"), 2000);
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
    showToast?.(t("files.notFound", { path: `${drawerWorkspaceRoot}/${normalizedRel}` }), 2400);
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
      drawerUploadStatus.textContent = t("files.uploading", {
        cur: i + 1,
        total: files.length,
        name: f.name,
        size: formatBytesHuman(f.size),
      });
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
      ? t("files.uploadPartial", { ok: okCount, total: files.length, error: lastErr })
      : t("files.uploadDone", { ok: okCount, dir: targetDir });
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
    const visibleTextarea =
      toolDrawerOpen && activeDrawerTab === "clipboard" && drawerClipText ? drawerClipText : null;
    return copyTextWithHttpFallback(text, { visibleTextarea });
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
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.hasCloudImage", { size: formatBytesHuman(bytes) });
        return false;
      }

      const canTryNow = typeof document === "undefined" || !document.hasFocus || document.hasFocus();
      if (canTryNow && (await tryWriteImageToLocalClipboard(pngBlob || rawBlob))) {
        lastSyncedCloudHash = `img:${serverHash}`;
        pendingCloudClip = null;
        hideCopySyncHint();
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.syncedImgStatus", { size: formatBytesHuman(bytes) });
        showToast(t("clip.syncedImgToast", { size: formatBytesHuman(bytes) }), 1800);
        return true;
      }

      pendingCloudClip = { kind: "image", blob: pngBlob || rawBlob, bytes, hash: `img:${serverHash}`, mime };
      if (drawerClipStatus) {
        drawerClipStatus.textContent = t("clip.newCloudImgStatus", { size: formatBytesHuman(bytes) });
      }
      showCopySyncHint(t("clip.newCloudImgBar", { size: formatBytesHuman(bytes) }));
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
    const truncHint = payload.truncated ? t("clip.truncatedHint") : "";

    if (!autoSyncCloudToLocal) {
      if (drawerClipStatus) drawerClipStatus.textContent = t("clip.cloudUpdated", { size: formatBytesHuman(bytes), trunc: truncHint });
      return false;
    }

    const canTryNow = typeof document === "undefined" || !document.hasFocus || document.hasFocus();
    if (canTryNow && (await tryWriteLocalClipboardSilent(text))) {
      lastSyncedCloudHash = hash;
      lastSyncedCloudText = text;
      pendingCloudClip = null;
      hideCopySyncHint();
      if (drawerClipStatus) drawerClipStatus.textContent = t("clip.syncedTextStatus", { size: formatBytesHuman(bytes), trunc: truncHint });
      showToast(t("clip.syncedTextToast", { size: formatBytesHuman(bytes) }), 1500);
      return true;
    }

    pendingCloudClip = { kind: "text", text, bytes, hash, truncated: Boolean(payload.truncated) };
    if (drawerClipStatus) {
      drawerClipStatus.textContent = t("clip.newCloudTextStatus", { size: formatBytesHuman(bytes), trunc: truncHint });
    }
    showCopySyncHint(t("clip.newCloudTextBar", { size: formatBytesHuman(bytes) }));
    return false;
  }

  function syncCloudClipboardAfterCopy() {
    if (getLifecyclePhase?.() !== "running") return;
    if (!autoSyncCloudToLocal) {
      showCopySyncHint(t("clip.syncBarCopied"));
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
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.syncedImgStatus", { size: formatBytesHuman(item.bytes) });
        showToast(t("clip.syncedImgToast", { size: formatBytesHuman(item.bytes) }), 1600);
        return true;
      }
      return false;
    }
    if (item.text && (await tryWriteLocalClipboardSilent(item.text))) {
      lastSyncedCloudHash = item.hash;
      lastSyncedCloudText = item.text;
      pendingCloudClip = null;
      hideCopySyncHint();
      if (drawerClipStatus) drawerClipStatus.textContent = t("clip.syncedTextStatus", { size: formatBytesHuman(item.bytes), trunc: "" });
      showToast(t("clip.syncedTextToast", { size: formatBytesHuman(item.bytes) }), 1400);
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
    if (drawerClipStatus) {
      clipStatusPristine = false;
      drawerClipStatus.textContent = t("clip.pulling");
    }
    try {
      const res = await fetch(withTicket("./clipboard"), { cache: "no-store" });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const errMsg = localizeServerMessage(data.error || `HTTP ${res.status}`);
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.pullFailed", { error: errMsg });
        if (notifyToast) showToast(t("clip.pullFailedToast", { error: errMsg }), 2200);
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
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.empty");
        if (notifyToast) showToast(t("clip.emptyToast"), 1600);
        return { ok: true, text: "", bytes: 0 };
      }
      clearClipImageCard();
      let copied = false;
      if (autoCopy) {
        copied = await tryCopyTextToLocalClipboard(text);
      }
      const truncHint = data.truncated ? t("clip.truncatedHint") : "";
      if (copied) {
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.pulledCopied", { size: formatBytesHuman(bytes), trunc: truncHint });
        if (notifyToast) showToast(t("clip.pulledToast", { size: formatBytesHuman(bytes) }), 1800);
      } else {
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.pulledManual", { size: formatBytesHuman(bytes), trunc: truncHint });
        if (notifyToast) showToast(t("clip.pulledManualToast"), 2200);
      }
      return { ok: true, text, bytes, copied };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (drawerClipStatus) drawerClipStatus.textContent = t("chat.networkErr", { error: errMsg });
      if (notifyToast) showToast(t("clip.pullFailed", { error: errMsg }), 2200);
      return { ok: false, error: errMsg };
    } finally {
      if (drawerClipPullBtn) drawerClipPullBtn.disabled = false;
    }
  }

  async function pushClipboardToCloud({ paste = false } = {}) {
    const text = drawerClipText ? drawerClipText.value : "";
    if (drawerClipPushBtn) drawerClipPushBtn.disabled = true;
    if (drawerClipPushPasteBtn) drawerClipPushPasteBtn.disabled = true;
    if (drawerClipStatus) {
      clipStatusPristine = false;
      drawerClipStatus.textContent = paste ? t("clip.pushingPaste") : t("clip.pushing");
    }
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
        const errMsg = localizeServerMessage(data.error || `HTTP ${res.status}`);
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.pushFailed", { error: errMsg });
        showToast(t("clip.pushFailedToast", { error: errMsg }), 2200);
        return { ok: false, error: errMsg };
      }
      const norm = normalizeClipboardTextForCloud(text);
      lastPushedLocalText = norm;
      lastSyncedCloudText = norm;
      if (data.hash) lastSyncedCloudHash = String(data.hash);
      const sizeStr = formatBytesHuman(data.bytes || 0);
      if (paste && data.pasted) {
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.pushedPasted", { size: sizeStr, chord: data.pasteChord || "Ctrl+V" });
        showToast(t("clip.pushedPastedToast", { size: sizeStr }), 1800);
      } else {
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.pushed", { size: sizeStr });
        showToast(t("clip.pushedToast", { size: sizeStr }), 1600);
      }
      return { ok: true, ...data };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (drawerClipStatus) drawerClipStatus.textContent = t("chat.networkErr", { error: errMsg });
      showToast(t("clip.pushFailed", { error: errMsg }), 2200);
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
    termPristine = false;
    drawerTermExit.className = "";
    drawerTermExit.textContent = t("term.running");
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
            ? t("drawer.dockedLeft")
            : t("drawer.dockedLeftRemembered")
          : requestedDockMode === "right"
            ? eff === "right"
              ? t("drawer.dockedRight")
              : t("drawer.dockedRightRemembered")
            : t("drawer.dockedOverlay");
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
  isolateElementEvents(feedbackBackdrop, closeFeedbackModal);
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
      showToast?.(t("drawer.widthReset"), 1500);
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
      showToast(t("clip.nothingToCopy"), 1500);
      return;
    }
    const ok = await tryCopyTextToLocalClipboard(text);
    showToast(ok ? t("clip.copiedLocal") : t("clip.selectedForCopy"), 1800);
  });
  drawerClipReadLocalBtn?.addEventListener("click", async () => {
    if (navigator.clipboard?.readText) {
      try {
        const localText = await navigator.clipboard.readText();
        if (drawerClipText) drawerClipText.value = localText;
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.readLocalStatus", { size: formatBytesHuman(new TextEncoder().encode(localText).length) });
        showToast(t("clip.readLocalToast"), 1800);
        return;
      } catch {}
    }
    drawerClipText?.focus();
    showToast(t("clip.readLocalManual"), 2200);
  });
  drawerClipPushBtn?.addEventListener("click", () => void pushClipboardToCloud({ paste: false }));
  drawerClipPushPasteBtn?.addEventListener("click", () => void pushClipboardToCloud({ paste: true }));

  drawerClipCopyImgBtn?.addEventListener("click", async () => {
    if (!latestCloudClipImage?.blob) {
      showToast(t("clip.noCloudImg"), 1600);
      return;
    }
    const ok = await tryWriteImageToLocalClipboard(latestCloudClipImage.blob);
    if (ok) {
      lastSyncedCloudHash = `img:${latestCloudClipImage.hash}`;
      pendingCloudClip = null;
      hideCopySyncHint();
      showToast(t("clip.copiedImgToast", { size: formatBytesHuman(latestCloudClipImage.bytes) }), 1800);
    } else {
      showToast(t("clip.copyImgManual"), 2200);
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
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.syncedImgManual", { size: formatBytesHuman(item.bytes) });
        showToast(t("clip.syncedImgManualToast", { size: formatBytesHuman(item.bytes) }), 1800);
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
        if (drawerClipStatus) drawerClipStatus.textContent = t("clip.syncedTextManual", { size: formatBytesHuman(item.bytes) });
        showToast(t("clip.pulledToast", { size: formatBytesHuman(item.bytes) }), 1800);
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
      showToast(t("term.copiedOut"), 1400);
    } catch {
      showToast(t("term.copyManual"), 1800);
    }
  });
  drawerTermClearBtn?.addEventListener("click", () => {
    drawerTermOut.textContent = "";
    drawerTermExit.className = "";
    drawerTermExit.textContent = t("term.cleared");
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
        btn.dataset.themeMode === "light"
          ? t("settings.themeToastLight")
          : btn.dataset.themeMode === "dark"
            ? t("settings.themeToastDark")
            : t("settings.themeToastAuto"),
        1600,
      );
    }
  });
  drawerLangPresets?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-lang-mode]");
    if (btn && btn.dataset.langMode) {
      const next = setViewerLang(btn.dataset.langMode, { persist: true });
      syncLangPresetsUi();
      if (drawerSyncRemoteLangToggle?.checked) {
        const targetLang = next === "zh" ? "zh_CN.UTF-8" : "en_US.UTF-8";
        void requestRemoteLocaleUpdate({ lang: targetLang, viewerLang: next, applyToDesktop: true });
      } else {
        showToast(next === "zh" ? t("lang.switchedZh") : t("lang.switchedEn"), 1600);
      }
    }
  });
  drawerRemoteLocaleApplyBtn?.addEventListener("click", () => {
    const payload = { applyToDesktop: true };
    const selLang = String(drawerRemoteLangSelect?.value || "").trim();
    const selTz = String(drawerRemoteTzInput?.value || "").trim();
    if (selLang) payload.lang = selLang;
    if (selTz) payload.tz = selTz;
    void requestRemoteLocaleUpdate(payload);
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
        showToast(serverAutoOverlay ? t("settings.overlayServerOn") : t("settings.overlayServerOff"), 2000);
      } else {
        drawerAutoOverlayServerToggle.checked = serverAutoOverlay;
        showToast(t("settings.overlayServerFailed"), 1800);
      }
    } catch {
      drawerAutoOverlayServerToggle.checked = serverAutoOverlay;
      showToast(t("settings.networkToggleFailed"), 1800);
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
            ? t("settings.autoReturnToastOn", { secs: Math.round(serverAutoReturnMs / 1000) })
            : t("settings.autoReturnToastOff"),
          2000,
        );
      } else {
        drawerAutoReturnToggle.checked = serverAutoReturnMs > 0;
        showToast(t("settings.autoReturnFailed"), 1800);
      }
    } catch {
      drawerAutoReturnToggle.checked = serverAutoReturnMs > 0;
      showToast(t("settings.networkToggleFailed"), 1800);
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
    showToast(autoSyncCloudToLocal ? t("settings.clipAutoSyncToastOn") : t("settings.clipAutoSyncToastOff"), 1800);
  });
  drawerClipAutoPushToggle?.addEventListener("change", async () => {
    const want = Boolean(drawerClipAutoPushToggle.checked);
    if (want && navigator.clipboard?.readText) {
      try {
        const localText = await navigator.clipboard.readText();
        autoPushLocalToCloud = true;
        try { resolveStorage(storage)?.setItem?.(CLIP_AUTO_PUSH_STORAGE_KEY, "1"); } catch {}
        if (localText) void mirrorLocalTextToCloud(localText);
        showToast(t("settings.clipAutoPushToastOn"), 2000);
      } catch {
        autoPushLocalToCloud = false;
        drawerClipAutoPushToggle.checked = false;
        try { resolveStorage(storage)?.setItem?.(CLIP_AUTO_PUSH_STORAGE_KEY, "0"); } catch {}
        showToast(t("settings.clipAutoPushDenied"), 2400);
      }
    } else {
      autoPushLocalToCloud = false;
      try { resolveStorage(storage)?.setItem?.(CLIP_AUTO_PUSH_STORAGE_KEY, "0"); } catch {}
      showToast(t("settings.clipAutoPushToastOff"), 1600);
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

  onViewerLangChange(() => {
    syncSettingsUi();
    if (termPristine) {
      if (drawerTermExit) drawerTermExit.textContent = t("term.ready");
      if (drawerTermOut) drawerTermOut.textContent = t("term.initialOut");
    }
    if (clipStatusPristine && drawerClipStatus) {
      drawerClipStatus.textContent = t("clip.statusDefault");
    }
    if (!previewOpen && previewTitle) {
      previewTitle.textContent = t("files.previewTitle");
    }
    if (previewZoomBtn) {
      previewZoomBtn.textContent = previewImgZoomed ? t("files.previewZoomFit") : t("files.previewZoom2x");
    }
    if (lastGatewayState) renderStateGrid(lastGatewayState);
    if (feedbackMeta) syncFeedbackMetaUi();
    if (shutdownOpen) {
      renderShutdownModalState({
        errorText: shutdownModalError?.textContent || "",
        showSkipSave: Boolean(shutdownSkipSaveBtn && !shutdownSkipSaveBtn.hidden),
      });
    }
    if (lastFilesListing) renderFileList(lastFilesListing);
  });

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
    applyLocaleMeta,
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
    syncAudioUi,
    syncSettingsUi,
    refreshState,
  };
}
