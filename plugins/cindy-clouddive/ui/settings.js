/* CloudDive Cindy Plugin Minimal Settings Entry Stub v0.6.0
 * All quick setup, multi-host controls, CPU-matched FPS, AI/Voice models, and theme toggles
 * live in the right-side plugin panel (ui/panel.html, opened via the blue "Use" button).
 * Strict DOM-only rendering, zero inline scripts, zero whole-blob KV writes.
 */
(function () {
  'use strict';

  const shared = window.CloudDiveUiShared;

  async function init() {
    const titleEl = document.getElementById('entry-title');
    const subEl = document.getElementById('entry-sub');
    const statusEl = document.getElementById('entry-status');
    let zh = true;
    try {
      const ctxRes = await fetch('/app-context');
      if (ctxRes.ok) {
        const ctx = await ctxRes.json();
        if (ctx?.locale && !/^zh\b/i.test(ctx.locale)) zh = false;
      }
    } catch {}
    if (!zh) {
      if (titleEl) titleEl.textContent = 'Quick setup & multi-host controls live in the right panel';
      if (subEl) subEl.textContent = 'Click the blue "Use" button above to open the right-side panel (Connect, Control, Models, Preferences).';
      if (statusEl) statusEl.textContent = 'Right Panel';
    }
    if (shared && typeof shared.createRpcClient === 'function') {
      shared.createRpcClient({
        prefix: 'settings-stub',
        isZh: () => zh,
        onBroadcast(msg) {
          if (msg?.type === 'settings-changed') void refreshCount(zh, statusEl);
        },
      });
    }
    await refreshCount(zh, statusEl);
  }

  async function refreshCount(zh, statusEl) {
    try {
      const kvRes = await fetch('/kv', { cache: 'no-store' });
      if (kvRes.ok) {
        const cfg = await kvRes.json();
        const count = Array.isArray(cfg?.profiles) ? cfg.profiles.length : 0;
        if (statusEl) {
          statusEl.textContent = count > 0
            ? (zh ? `已配置 ${count} 台` : `${count} host(s)`)
            : (zh ? '待连接' : 'Setup needed');
        }
      }
    } catch {}
  }

  void init();
})();
