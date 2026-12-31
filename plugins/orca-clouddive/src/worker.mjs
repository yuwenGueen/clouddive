import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCloudDiveBridge } from './cindy-bridge.mjs';
import { openOrcaSidebarPanel } from './orca-viewer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

let activeBridge = null;
let pollTimer = null;

function toRpcEnvelopeOk(result) {
  return { __clouddiveRpcEnvelope: true, ok: true, result };
}

function toRpcEnvelopeErr(err) {
  const out = {
    __clouddiveRpcEnvelope: true,
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  };
  if (err && typeof err.code === 'string' && err.code) out.errorCode = err.code;
  if (err && err.details !== undefined) out.details = err.details;
  return out;
}

export default async function activate(orca) {
  const bridge = await createCloudDiveBridge(orca, { pluginRoot: PLUGIN_ROOT });
  activeBridge = bridge;

  // Bounded async job store for long-running operations (>120s Orca plugin.request ceiling)
  const asyncJobs = new Map();
  let jobSeq = 0;

  function pruneOldJobs() {
    const now = Date.now();
    for (const [id, job] of asyncJobs.entries()) {
      if (job.done && now - job.finishedAt > 5 * 60_000) {
        asyncJobs.delete(id);
      }
    }
  }

  // ---- v0.6.0 Unified Panel RPC ----
  orca.panels.handle('clouddive.rpc', async (input) => {
    const method = String(input?.method || '').trim();
    const params = input?.params && typeof input.params === 'object' ? input.params : {};
    if (!method) return toRpcEnvelopeErr(new Error('Missing RPC method'));
    try {
      const result = await bridge.callUiRpc(method, params, 110_000);
      return toRpcEnvelopeOk(result);
    } catch (err) {
      return toRpcEnvelopeErr(err);
    }
  });

  orca.panels.handle('clouddive.rpc_start', async (input, ctx) => {
    pruneOldJobs();
    const method = String(input?.method || '').trim();
    const params = input?.params && typeof input.params === 'object' ? input.params : {};
    if (!method) return toRpcEnvelopeErr(new Error('Missing RPC method'));
    const jobId = `cdj-${Date.now().toString(36)}-${++jobSeq}`;
    const targetPanel = ctx?.panel?.id;
    asyncJobs.set(jobId, { done: false, startedAt: Date.now(), finishedAt: 0, envelope: null });

    void bridge
      .callUiRpc(method, params, 360_000)
      .then((res) => toRpcEnvelopeOk(res))
      .catch((err) => toRpcEnvelopeErr(err))
      .then((envelope) => {
        asyncJobs.set(jobId, { done: true, startedAt: 0, finishedAt: Date.now(), envelope });
        try {
          orca.panels.post('clouddive.job_done', { jobId, ...envelope }, targetPanel ? { panel: targetPanel } : undefined);
        } catch {}
      });

    return { jobId };
  });

  orca.panels.handle('clouddive.rpc_poll', async (input) => {
    const jobId = String(input?.jobId || '').trim();
    const entry = asyncJobs.get(jobId);
    if (!entry) {
      return { done: true, ...toRpcEnvelopeErr(new Error('Unknown or expired job')) };
    }
    if (!entry.done) return { done: false };
    return { done: true, ...entry.envelope };
  });

  // ---- OS-Keyring Secrets Bridge ----
  orca.panels.handle('clouddive.secrets.status', async () => {
    return bridge.getSecretsStatus();
  });

  orca.panels.handle('clouddive.secrets.set', async (input) => {
    const key = String(input?.key || '').trim();
    const value = String(input?.value || '').trim();
    try {
      await bridge.setSecret(key, value);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  orca.panels.handle('clouddive.secrets.delete', async (input) => {
    const key = String(input?.key || '').trim();
    try {
      await bridge.deleteSecret(key);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ---- Legacy Panel Handlers (backwards-compatible aliases) ----
  orca.panels.handle('clouddive.status', async () => {
    const status = await bridge.callUiRpc('ui/list_statuses', {}, 25_000);
    return { status };
  });
  orca.panels.handle('clouddive.up', async (input) => bridge.callUiRpc('ui/up', input || {}, 330_000));
  orca.panels.handle('clouddive.save', async (input) => bridge.callUiRpc('ui/save', input || {}, 360_000));
  orca.panels.handle('clouddive.down', async (input) => bridge.callUiRpc('ui/down', input || {}, 360_000));
  orca.panels.handle('clouddive.control', async (input) => bridge.callUiRpc('ui/control', input || {}, 30_000));
  orca.panels.handle('clouddive.clearOverlay', async (input) => bridge.callUiRpc('ui/overlay_clear', input || {}, 20_000));
  orca.panels.handle('clouddive.openOrcaTab', async (input) =>
    bridge.callUiRpc('ui/open_viewer', { ...(input || {}), openMode: 'orca-tab' }, 45_000),
  );
  orca.panels.handle('clouddive.openWindow', async (input) =>
    bridge.callUiRpc('ui/open_viewer', { ...(input || {}), openMode: 'window' }, 45_000),
  );

  // ---- Orca Command Palette & Status Bar Actions ----
  async function notifyInfo(body) {
    try {
      await orca.host.call('notifications.show', { title: 'CloudDive 云桌面', body: String(body || '') });
    } catch {}
  }

  async function tryOpenPanelWithFallback(fallbackHint) {
    const orcaCliPath = await bridge.readOrcaSetting('orcaCliPath', '');
    const opened = await openOrcaSidebarPanel({ pluginKey: 'local.clouddive', orcaCliPath });
    if (opened.ok) {
      return fallbackHint || '已在 Orca 右侧边栏打开 CloudDive 面板。';
    }
    const needWs = /workspace|none is showing|selected/i.test(String(opened.message || ''));
    const msg = needWs
      ? '请先在 Orca 左侧打开任意一个工作区，再点 CloudDive 打开右侧面板进行连接或唤醒。'
      : (fallbackHint || opened.message || '请先打开一个 Orca 工作区，再在右侧边栏打开 CloudDive 面板。');
    await notifyInfo(msg);
    return msg;
  }

  async function runCommandSafely(fn, { openPanelOnConfigError = true } = {}) {
    try {
      return await fn();
    } catch (err) {
      const code = String(err?.code || '');
      const msg = err instanceof Error ? err.message : String(err);
      orca.log?.(`command error (${code || 'ERR'}): ${msg}`);
      if (openPanelOnConfigError && /^(PROFILE_NOT_CONFIGURED|CREDENTIALS_MISSING|PROFILE_NOT_FOUND|NOT_RUNNING|NO_RUNNING_WORKSPACE)$/i.test(code)) {
        return tryOpenPanelWithFallback(`尚未连接云主机，已为你打开 CloudDive 侧边栏面板（${msg}）`);
      }
      await notifyInfo(msg);
      return msg;
    }
  }

  orca.commands.register('clouddive.up', async () =>
    runCommandSafely(async () => {
      const st = await bridge.callUiRpc('ui/list_statuses', {}, 15_000).catch(() => null);
      if (!st || !Array.isArray(st.profiles) || st.profiles.length === 0) {
        return tryOpenPanelWithFallback('尚未配置云主机，已在右侧边栏打开 CloudDive「连接」页。');
      }
      const res = await bridge.callUiRpc('ui/up', { openViewer: true, openMode: 'orca-tab' }, 330_000);
      return `CloudDive 已就绪并展开：${res?.sn || 'online'}`;
    }),
  );

  orca.commands.register('clouddive.openTab', async () =>
    runCommandSafely(async () => {
      const st = await bridge.callUiRpc('ui/list_statuses', {}, 15_000).catch(() => null);
      const profiles = Array.isArray(st?.profiles) ? st.profiles : [];
      const onlineList = profiles.filter((p) => (p.runningCount || 0) > 0 || p.running === true);
      if (profiles.length === 0) {
        return tryOpenPanelWithFallback('尚未配置云主机，已在右侧边栏打开 CloudDive「连接」页。');
      }
      if (onlineList.length === 0) {
        return tryOpenPanelWithFallback('云主机当前处于休眠状态，已在右侧边栏打开 CloudDive 面板，点「唤醒云电脑」即可开机。');
      }
      const targetId = onlineList.find((p) => p.id === st.defaultProfileId)?.id || onlineList[0].id;
      const res = await bridge.callUiRpc('ui/open_viewer', { profile: targetId, openMode: 'orca-tab' }, 45_000);
      return res?.previewResult?.reused ? '已切回 CloudDive Orca 分屏标签页。' : '已在 Orca 分屏标签页打开 CloudDive 云桌面。';
    }),
  );

  orca.commands.register('clouddive.openWindow', async () =>
    runCommandSafely(async () => {
      const st = await bridge.callUiRpc('ui/list_statuses', {}, 15_000).catch(() => null);
      const profiles = Array.isArray(st?.profiles) ? st.profiles : [];
      const onlineList = profiles.filter((p) => (p.runningCount || 0) > 0 || p.running === true);
      if (profiles.length === 0) {
        return tryOpenPanelWithFallback('尚未配置云主机，已在右侧边栏打开 CloudDive「连接」页。');
      }
      if (onlineList.length === 0) {
        return tryOpenPanelWithFallback('云主机当前处于休眠状态，已在右侧边栏打开 CloudDive 面板，点「唤醒云电脑」即可开机。');
      }
      const targetId = onlineList.find((p) => p.id === st.defaultProfileId)?.id || onlineList[0].id;
      await bridge.callUiRpc('ui/open_viewer', { profile: targetId, openMode: 'window' }, 45_000);
      return '已在独立窗口打开 CloudDive 云桌面。';
    }),
  );

  orca.commands.register('clouddive.save', async () =>
    runCommandSafely(async () => {
      const res = await bridge.callUiRpc('ui/save', {}, 360_000);
      return `CloudDive 加密存档完成：${res?.archive || 'ok'}`;
    }),
  );

  orca.commands.register('clouddive.down', async () =>
    runCommandSafely(async () => {
      await bridge.callUiRpc('ui/down', {}, 360_000);
      await bridge.refreshStatusBar();
      return 'CloudDive 已完成加密存档并关机销毁。';
    }),
  );

  // Initial status bar refresh (best-effort) + periodic background sync
  void bridge.refreshStatusBar();
  pollTimer = setInterval(() => {
    void bridge.refreshStatusBar();
  }, 30_000);
  pollTimer.unref?.();
}

export async function deactivate() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (activeBridge) {
    activeBridge.dispose();
    activeBridge = null;
  }
}
