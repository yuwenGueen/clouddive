/* global BroadcastChannel, fetch, crypto, document, window */
// CloudDive Cindy Plugin Shared UI Runtime v0.5.10
// Minimal 3-surface shared convergence for ui/panel.html, ui/workspace.html, and ui/settings.html:
//   - BroadcastChannel RPC handshake/retry + request generation guard
//   - Dual-write credential verification & safe init-secret guard (never silently rotates existing gateway token)
//   - Unified `?` visual guide modal controller (including collapsed CNB least-privilege scope list)
// DOM-only rendering (textContent / createElement), zero inline scripts, adaptive light/dark theme & zh/en localization.

(function () {
  'use strict';

  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const PLUGIN_VERSION = '0.5.10';

  const CNB_MINIMAL_SCOPES = Object.freeze([
    { scope: 'account-profile:r', zh: '读取账号基本信息', en: 'Read basic account profile' },
    { scope: 'account-engage:rw', zh: '列出、启动、停止与删除云桌面实例', en: 'List, start, stop & delete workspaces' },
    { scope: 'group-resource:rw', zh: '发现组织/子组织并自动创建私有运行仓与密钥仓', en: 'Discover orgs/sub-orgs & create private repos' },
    { scope: 'repo-code:rw', zh: '读写 .cnb.yml 启动模板与私有密钥仓 YAML', en: 'Read/write .cnb.yml & private secrets YAML' },
    { scope: 'repo-cnb-trigger:rw', zh: '按需触发云桌面流水线', en: 'Trigger cloud desktop pipeline on demand' },
    { scope: 'repo-contents:rw', zh: '读写加密桌面存档（Release 附件）', en: 'Read/write encrypted desktop archives (Releases)' },
    { scope: 'repo-basic-info:r', zh: '严格校验仓库可见性为 Private（Fail-Closed）', en: 'Verify repository visibility is strictly Private' },
  ]);

  function generateStrongToken(numBytes = 24) {
    const bytes = new Uint8Array(numBytes);
    crypto.getRandomValues(bytes);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function deriveScopeSlug(raw) {
    const slug = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    if (!slug || slug === 'default') return 'cindy-desktop';
    return /^[a-z0-9]/.test(slug) ? slug : `p-${slug}`.slice(0, 48);
  }

  function deriveSecretsFilePlaceholder(raw) {
    const slug = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    return slug ? `clouddive-${slug}.yml` : 'clouddive.yml';
  }

  function deriveRepoProfileId(backend, slugOrLeaf, existingIds = []) {
    const b = backend === 'github' ? 'github' : 'cnb';
    const raw = String(slugOrLeaf || 'desktop').trim().replace(/^\/+|\/+$/g, '');
    const cleanSlug = raw
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
      .slice(0, 40) || 'desktop';
    const base = (cleanSlug.startsWith(`${b}-`) ? cleanSlug : `${b}-${cleanSlug}`).slice(0, 48);
    const existing = new Set(Array.isArray(existingIds) ? existingIds : []);
    if (!existing.has(base)) return base;
    for (let i = 2; i <= 99; i += 1) {
      const suffix = `-${i}`;
      const cand = `${base.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
      if (!existing.has(cand)) return cand;
    }
    return base;
  }

  function buildProfileAiOverride({
    isIso = false,
    mode = '',
    allowGlobalInheritConfirmed = false,
    provider = 'qwen',
    model = '',
    baseUrl = '',
  } = {}) {
    const cleanMode = String(mode || (isIso ? 'disabled' : 'inherit-global')).trim();
    if (cleanMode === 'disabled') {
      return { mode: 'disabled' };
    }
    if (isIso && cleanMode === 'isolated-custom') {
      return {
        mode: 'isolated-custom',
        provider: String(provider || 'qwen').trim() || 'qwen',
        model: String(model || '').trim(),
        baseUrl: String(baseUrl || '').trim(),
        injectOnBoot: true,
      };
    }
    if (isIso && cleanMode === 'inherit-global') {
      return {
        mode: 'inherit-global',
        allowGlobalInherit: allowGlobalInheritConfirmed === true,
      };
    }
    return { mode: 'inherit-global' };
  }

  function syncIsolatedAiPolicyControl({
    isIso = false,
    modeEl = null,
    customBox = null,
    confirmWrap = null,
    confirmCheckbox = null,
  } = {}) {
    if (!modeEl) return;
    const prevIso = modeEl.dataset?.prevIso === '1';
    const isoOpt = modeEl.querySelector?.('option[value="isolated-custom"]');
    if (isoOpt) isoOpt.disabled = !isIso;
    if (isIso && !prevIso) {
      // Switching INTO isolated Vault: default to NOT cross-reading global AI Vault!
      if (modeEl.value === 'inherit-global') {
        modeEl.value = 'disabled';
      }
      if (confirmCheckbox) confirmCheckbox.checked = false;
    } else if (!isIso && prevIso) {
      if (modeEl.value === 'isolated-custom') {
        modeEl.value = 'inherit-global';
      }
      if (confirmCheckbox) confirmCheckbox.checked = false;
    } else if (!isIso && modeEl.value === 'isolated-custom') {
      modeEl.value = 'inherit-global';
    }
    if (modeEl.dataset) modeEl.dataset.prevIso = isIso ? '1' : '0';
    if (customBox) customBox.hidden = !(isIso && modeEl.value === 'isolated-custom');
    if (confirmWrap) {
      const showConfirm = Boolean(isIso && modeEl.value === 'inherit-global');
      confirmWrap.hidden = !showConfirm;
      if (!showConfirm && confirmCheckbox) confirmCheckbox.checked = false;
    }
  }

  async function finalizeAttachManualToken(
    res,
    {
      isConfirmedCd = false,
      adoptionMode = '',
      isIso = false,
      userApiToken = '',
      saveTokenFn = null,
      isZh = true,
    } = {},
  ) {
    if (!res || res.ok !== true) {
      throw new Error(
        res?.message ||
          res?.error ||
          (isZh ? '接入私有仓未成功，已拒绝写入全局网关口令' : 'Repo attach did not succeed; refusing to write global gateway token'),
      );
    }
    if (isConfirmedCd && adoptionMode === 'user-supplied-token' && !isIso && res.vaultMode !== 'isolated') {
      if (typeof saveTokenFn !== 'function') {
        throw new Error(isZh ? '缺少全局网关口令保存处理器' : 'Missing global gateway token save handler');
      }
      const saveResult = await saveTokenFn(userApiToken);
      const savedOk = saveResult === true || (saveResult && typeof saveResult === 'object' && saveResult.ok === true);
      if (!savedOk) {
        throw new Error(
          (saveResult && typeof saveResult === 'object' && saveResult.error) ||
            (isZh ? '保存全局 CLOUDDIVE_API_TOKEN 失败，请重试' : 'Failed to save global CLOUDDIVE_API_TOKEN'),
        );
      }
      return { ok: true, wroteGlobalToken: true };
    }
    return { ok: true, wroteGlobalToken: false };
  }

  function createRequestGuard() {
    let seq = 0;
    return {
      next() {
        seq += 1;
        return seq;
      },
      isCurrent(token) {
        return token === seq;
      },
      current() {
        return seq;
      },
    };
  }

  function createRpcClient({ channelName = CHANNEL_NAME, prefix = 'ui', isZh = () => true, onBroadcast = null } = {}) {
    const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(channelName) : null;
    const pendingRpc = new Map();

    if (bc) {
      bc.onmessage = (ev) => {
        const data = ev?.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'rpc-ack' && data.reqId && pendingRpc.has(data.reqId)) {
          pendingRpc.get(data.reqId).ack();
          return;
        }
        if (data.type === 'rpc-reply' && data.reqId && pendingRpc.has(data.reqId)) {
          const entry = pendingRpc.get(data.reqId);
          pendingRpc.delete(data.reqId);
          if (data.ok) entry.resolve(data.result);
          else {
            const err = new Error(data.error || 'RPC failed');
            if (data.errorCode) err.code = data.errorCode;
            if (data.details !== undefined) err.details = data.details;
            entry.reject(err);
          }
          return;
        }
        if (typeof onBroadcast === 'function') {
          onBroadcast(data);
        }
      };
    }

    async function rpcCall(method, params, timeoutMs) {
      if (!bc) throw new Error('BroadcastChannel unavailable');
      await fetch('/wake').catch(() => {});
      const reqId = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve, reject) => {
        let attempts = 0;
        let acked = false;
        const sendOnce = () => {
          attempts += 1;
          bc.postMessage({ type: 'rpc-call', reqId, method, params: params || {} });
        };
        const retryTimer = setInterval(() => {
          if (!pendingRpc.has(reqId) || acked || attempts >= 18) {
            clearInterval(retryTimer);
            return;
          }
          sendOnce();
        }, 350);
        const timer = setTimeout(() => {
          clearInterval(retryTimer);
          pendingRpc.delete(reqId);
          const zh = typeof isZh === 'function' ? isZh() : Boolean(isZh);
          reject(new Error(zh ? '请求超时，请重试' : 'Request timed out'));
        }, timeoutMs || 65000);
        pendingRpc.set(reqId, {
          ack: () => {
            acked = true;
            clearInterval(retryTimer);
          },
          resolve: (val) => {
            clearInterval(retryTimer);
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearInterval(retryTimer);
            clearTimeout(timer);
            reject(err);
          },
        });
        sendOnce();
      });
    }

    return {
      bc,
      rpcCall,
      postMessage(msg) {
        if (bc) bc.postMessage(msg);
      },
    };
  }

  async function fetchSecretsStatus() {
    try {
      const resp = await fetch('/secrets');
      if (!resp.ok) return null;
      const list = await resp.json();
      if (!Array.isArray(list)) return null;
      const map = {};
      for (const item of list) {
        if (item && item.key) {
          map[item.key] = {
            saved: Boolean(item.saved),
            hostAvailable: Boolean(item.hostAvailable),
          };
        }
      }
      return map;
    } catch {
      return null;
    }
  }

  async function saveSingleSecret(key, value) {
    const clean = String(value || '').trim();
    if (!clean) return { ok: false, status: 0, error: 'Empty secret value' };
    try {
      const resp = await fetch(`/secrets/${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: clean }),
      });
      return {
        ok: Boolean(resp.ok),
        status: resp.status,
        ...(!resp.ok ? { error: `HTTP ${resp.status}` } : {}),
      };
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function saveSecretPair(primaryKey, mirrorKey, value, { isZh = true } = {}) {
    const clean = String(value || '').trim();
    if (!clean) {
      return {
        ok: false,
        primaryOk: false,
        mirrorOk: false,
        partialFailure: false,
        error: isZh ? '请输入非空凭证' : 'Credential value cannot be empty',
      };
    }
    const r1 = await saveSingleSecret(primaryKey, clean);
    if (!mirrorKey) {
      return {
        ok: r1.ok,
        primaryOk: r1.ok,
        mirrorOk: true,
        partialFailure: false,
        ...(r1.ok ? {} : { error: r1.error || `${primaryKey} write failed` }),
      };
    }
    const r2 = await saveSingleSecret(mirrorKey, clean);
    const ok = r1.ok && r2.ok;
    const partialFailure = r1.ok !== r2.ok;
    let error = '';
    if (!ok) {
      if (r1.ok && !r2.ok) {
        error = isZh
          ? `局部保存失败：${primaryKey} 已保存，但同步副本 ${mirrorKey} 写入失败（${r2.error || '未知错误'}），尚未完全连接，请重新点击保存补齐。`
          : `Partial save failure: ${primaryKey} saved, but mirror ${mirrorKey} failed (${r2.error || 'error'}). Retry saving to complete connection.`;
      } else if (!r1.ok && r2.ok) {
        error = isZh
          ? `局部保存失败：${mirrorKey} 已写入，但主凭证 ${primaryKey} 保存失败（${r1.error || '未知错误'}），尚未完全连接，请重新点击保存补齐。`
          : `Partial save failure: ${mirrorKey} saved, but primary ${primaryKey} failed (${r1.error || 'error'}). Retry saving to complete connection.`;
      } else {
        error = isZh
          ? `保存失败：${primaryKey}（${r1.error || '错误'}）与 ${mirrorKey}（${r2.error || '错误'}）均未写入。`
          : `Save failed for both ${primaryKey} (${r1.error || 'error'}) and ${mirrorKey} (${r2.error || 'error'}).`;
      }
    }
    return {
      ok,
      primaryOk: r1.ok,
      mirrorOk: r2.ok,
      partialFailure,
      missingKey: r1.ok && !r2.ok ? mirrorKey : !r1.ok && r2.ok ? primaryKey : '',
      ...(error ? { error } : {}),
    };
  }

  async function ensureInitSecretsReady({ apiTokenOnly = false, isZh = true } = {}) {
    const map = await fetchSecretsStatus();
    if (!map) {
      throw new Error(isZh ? '无法读取本地凭证状态，请重试' : 'Failed to inspect local secrets status');
    }
    const hasMain = Boolean(map.clouddive_api_token?.saved);
    const hasMirror = Boolean(map.gateway_sync_token?.saved);

    // NEVER silently rotate an existing clouddive_api_token just because its mirror gateway_sync_token is missing!
    if (hasMain && !hasMirror) {
      throw new Error(
        isZh
          ? '检测到已有全局 CLOUDDIVE_API_TOKEN，但同步副本 gateway_sync_token 缺失；为避免静默轮换破坏现有云桌面，请在设置页重新保存原网关口令补齐副本。'
          : 'Existing global CLOUDDIVE_API_TOKEN is saved, but its gateway_sync_token mirror is missing. Re-save your original token in Settings instead of rotating it.',
      );
    }
    if (!hasMain && hasMirror) {
      throw new Error(
        isZh
          ? '检测到 gateway_sync_token 已存在但主凭证 clouddive_api_token 缺失；请在设置页重新保存原网关口令以补齐双边一致。'
          : 'gateway_sync_token exists while primary clouddive_api_token is missing. Re-save your token in Settings to restore consistency.',
      );
    }
    const generated = [];
    if (!hasMain && !hasMirror) {
      const tok = generateStrongToken(24);
      const pairRes = await saveSecretPair('clouddive_api_token', 'gateway_sync_token', tok, { isZh });
      if (!pairRes.ok) {
        throw new Error(pairRes.error || (isZh ? '生成并保存全局网关口令失败' : 'Failed to save generated gateway token'));
      }
      generated.push(`CLOUDDIVE_API_TOKEN=${tok}`);
    }
    if (!apiTokenOnly && !map.archive_key?.saved) {
      const ak = generateStrongToken(24);
      const akRes = await saveSingleSecret('archive_key', ak);
      if (!akRes.ok) {
        throw new Error(isZh ? `生成并保存加密存档密钥失败（${akRes.error || ''}）` : `Failed to save archive key (${akRes.error || ''})`);
      }
      generated.push(`CLOUDDIVE_ARCHIVE_KEY=${ak}`);
    }
    return { ok: true, generated };
  }

  function formatPreferenceSyncMessage(res, { isZh = true } = {}) {
    const synced = Array.isArray(res?.syncedInstances) ? res.syncedInstances.length : 0;
    const failedList = Array.isArray(res?.failedInstances) ? res.failedInstances : [];
    const revOk = Array.isArray(res?.revocation?.revokedInstances) ? res.revocation.revokedInstances.length : 0;
    const revFail = Array.isArray(res?.revocation?.failedRevocations) ? res.revocation.failedRevocations.length : 0;
    const revOff = Array.isArray(res?.revocation?.unrevokedOffline) ? res.revocation.unrevokedOffline.length : 0;
    // Count failedInstances excluding kind='revoke' duplicates when computing non-revoke sync failures, while always counting revFail in total failures!
    const failedNonRevoke = failedList.filter((f) => f?.kind !== 'revoke').length;
    const failedTotal = Math.max(failedList.length, failedNonRevoke + revFail);
    const parts = [];
    if (isZh) {
      parts.push('本地已保存');
      if (synced > 0 || failedTotal > 0) {
        parts.push(`热同步成功 ${synced} 台${failedTotal > 0 ? ` / 失败 ${failedTotal} 台` : ''}`);
      } else if (revOk === 0 && revFail === 0 && revOff === 0) {
        parts.push('当前无运行中实例，下次唤醒自动生效');
      }
      if (revOk > 0 || revFail > 0 || revOff > 0) {
        parts.push(
          `撤销内存密钥 ${revOk} 台${revFail > 0 ? ` / 撤销失败 ${revFail} 台（已保持 memory-only 锁定）` : ''}${revOff > 0 ? `（${revOff} 台离线未撤销）` : ''}`,
        );
      }
    } else {
      parts.push('Saved locally');
      if (synced > 0 || failedTotal > 0) {
        parts.push(`synced ${synced} running${failedTotal > 0 ? ` / ${failedTotal} failed` : ''}`);
      } else if (revOk === 0 && revFail === 0 && revOff === 0) {
        parts.push('no running instances (applies on next wake)');
      }
      if (revOk > 0 || revFail > 0 || revOff > 0) {
        parts.push(
          `revoked ${revOk}${revFail > 0 ? ` / ${revFail} revoke failed (kept memory-only locked)` : ''}${revOff > 0 ? ` (${revOff} offline unrevoked)` : ''}`,
        );
      }
    }
    return {
      text: parts.join(' · '),
      kind: failedTotal > 0 || revFail > 0 ? 'warn' : 'ok',
      failedCount: failedTotal,
      failedRevocations: revFail,
    };
  }

  function createGuideModalController({ getPack, isZh, anchorToTrigger = false } = {}) {
    let activeGuideKey = 'cnb-token';
    let guideZoomed = false;
    let returnFocusEl = null;

    function resolveSpec(guideKey) {
      const p = typeof getPack === 'function' ? getPack() : {};
      switch (guideKey) {
        case 'cnb-owner':
          return {
            title: p.guide_cnb_owner_title,
            tip: p.guide_cnb_owner_tip,
            imgSrc: '/assets/guide-cnb-owner.svg',
            imgAlt: p.guide_cnb_owner_title,
            isSvg: true,
            linkHref: 'https://cnb.cool',
            linkText: p.guide_cnb_owner_link,
            showMinScopes: false,
          };
        case 'github-pat':
          return {
            title: p.guide_gh_pat_title,
            tip: p.guide_gh_pat_tip,
            imgSrc: '/assets/guide-github-pat.svg',
            imgAlt: p.guide_gh_pat_title,
            isSvg: true,
            linkHref: 'https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive',
            linkText: p.guide_gh_pat_link,
            showMinScopes: false,
          };
        case 'vault-isolation':
          return {
            title: p.guide_vault_iso_title,
            tip: p.guide_vault_iso_tip,
            imgSrc: '/assets/guide-vault-isolation.svg',
            imgAlt: p.guide_vault_iso_title,
            isSvg: true,
            linkHref: '',
            linkText: '',
            showMinScopes: false,
          };
        case 'secret-adoption':
          return {
            title: p.guide_secret_adopt_title,
            tip: p.guide_secret_adopt_tip,
            imgSrc: '/assets/guide-secret-adoption.svg',
            imgAlt: p.guide_secret_adopt_title,
            isSvg: true,
            linkHref: '',
            linkText: '',
            showMinScopes: false,
          };
        case 'hybrid-workflow':
          return {
            title: p.guide_hybrid_title,
            tip: p.guide_hybrid_tip,
            imgSrc: '/assets/guide-hybrid-workflow.svg',
            imgAlt: p.guide_hybrid_title,
            isSvg: true,
            linkHref: '',
            linkText: '',
            showMinScopes: false,
          };
        case 'cnb-token':
        default:
          return {
            title: p.guide_modal_title,
            tip: p.guide_modal_tip,
            imgSrc: '/assets/cnb-token-guide.jpg',
            imgAlt: p.guide_img_alt,
            isSvg: false,
            linkHref: 'https://cnb.cool/profile/token',
            linkText: p.guide_open_cnb,
            showMinScopes: true,
          };
      }
    }

    function ensureMinScopesBlock(show) {
      const body = document.getElementById('cnb-guide-scroll');
      if (!body) return;
      let details = document.getElementById('cnb-guide-min-scopes');
      if (!details) {
        details = document.createElement('details');
        details.id = 'cnb-guide-min-scopes';
        details.className = 'cd-guide-min-scopes';
        const summary = document.createElement('summary');
        summary.id = 'cnb-guide-min-scopes-summary';
        details.appendChild(summary);
        const list = document.createElement('ul');
        list.id = 'cnb-guide-min-scopes-list';
        list.className = 'cd-guide-min-scopes-list';
        details.appendChild(list);
        body.appendChild(details);
      }
      details.hidden = !show;
      if (!show) {
        details.open = false;
        return;
      }
      const zh = typeof isZh === 'function' ? isZh() : Boolean(isZh);
      const summary = document.getElementById('cnb-guide-min-scopes-summary');
      const list = document.getElementById('cnb-guide-min-scopes-list');
      if (summary) {
        summary.textContent = zh
          ? '最小权限清单（进阶 / 安全优先 · 默认折叠）'
          : 'Least-Privilege Scope List (Advanced / Security First)';
      }
      if (list) {
        list.textContent = '';
        for (const item of CNB_MINIMAL_SCOPES) {
          const li = document.createElement('li');
          const code = document.createElement('code');
          code.textContent = item.scope;
          li.appendChild(code);
          const sep = document.createTextNode(` — ${zh ? item.zh : item.en}`);
          li.appendChild(sep);
          list.appendChild(li);
        }
      }
    }

    function applyContent(guideKey) {
      activeGuideKey = guideKey || 'cnb-token';
      const spec = resolveSpec(activeGuideKey);
      const titleEl = document.getElementById('cnb-guide-title');
      const tipEl = document.getElementById('cnb-guide-tip');
      const imgEl = document.getElementById('cnb-guide-img');
      const stageEl = document.getElementById('cnb-guide-stage');
      const linkEl = document.getElementById('cnb-guide-link');
      if (titleEl) titleEl.textContent = spec.title || '';
      if (tipEl) tipEl.textContent = spec.tip || '';
      if (imgEl) {
        imgEl.setAttribute('src', spec.imgSrc);
        imgEl.setAttribute('alt', spec.imgAlt || '');
      }
      if (stageEl) stageEl.classList.toggle('is-svg', Boolean(spec.isSvg));
      if (linkEl) {
        if (spec.linkHref) {
          linkEl.hidden = false;
          linkEl.setAttribute('href', spec.linkHref);
          linkEl.textContent = spec.linkText || '';
        } else {
          linkEl.hidden = true;
        }
      }
      ensureMinScopesBlock(Boolean(spec.showMinScopes));
    }

    function syncZoomUi() {
      const p = typeof getPack === 'function' ? getPack() : {};
      const img = document.getElementById('cnb-guide-img');
      const hint = document.getElementById('cnb-guide-zoom-hint');
      const btn = document.getElementById('btn-toggle-cnb-zoom');
      if (img) img.classList.toggle('is-zoomed', guideZoomed);
      if (hint) hint.textContent = guideZoomed ? (p.guide_zoom_hint_zoomed || '') : (p.guide_zoom_hint_fit || '');
      if (btn) btn.textContent = guideZoomed ? (p.guide_zoom_out || '') : (p.guide_zoom_in || '');
    }

    function open(guideKey = 'cnb-token', triggerEl = null) {
      const modal = document.getElementById('cnb-guide-modal');
      const dialog = document.getElementById('cnb-guide-dialog');
      if (!modal) return;
      returnFocusEl = triggerEl || document.activeElement;
      guideZoomed = false;
      applyContent(guideKey || 'cnb-token');
      syncZoomUi();

      if (anchorToTrigger) {
        const docH = document.documentElement.scrollHeight || 0;
        const winH = window.innerHeight || 0;
        if (winH >= docH - 4 && winH > 840 && triggerEl && typeof triggerEl.getBoundingClientRect === 'function') {
          const rect = triggerEl.getBoundingClientRect();
          const topPad = Math.max(16, Math.min(Math.round(rect.top) - 100, Math.max(16, winH - 760)));
          modal.classList.add('is-anchored');
          modal.style.paddingTop = `${topPad}px`;
        } else {
          modal.classList.remove('is-anchored');
          modal.style.paddingTop = '';
        }
      }

      modal.hidden = false;
      const sc = document.getElementById('cnb-guide-scroll');
      if (sc) {
        sc.scrollTop = 0;
        sc.scrollLeft = 0;
      }
      if (anchorToTrigger && dialog && typeof dialog.scrollIntoView === 'function') {
        try { dialog.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
      }
      document.getElementById('btn-close-cnb-guide')?.focus();
    }

    function close() {
      const modal = document.getElementById('cnb-guide-modal');
      if (!modal || modal.hidden) return;
      modal.hidden = true;
      if (anchorToTrigger) {
        modal.classList.remove('is-anchored');
        modal.style.paddingTop = '';
      }
      guideZoomed = false;
      syncZoomUi();
      if (returnFocusEl && typeof returnFocusEl.focus === 'function') {
        try { returnFocusEl.focus(); } catch {}
      }
      returnFocusEl = null;
    }

    function toggleZoom() {
      guideZoomed = !guideZoomed;
      syncZoomUi();
    }

    let scrollTimer = null;

    function bindDomEvents() {
      document.querySelectorAll('[data-open-cnb-guide], [data-open-guide]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const key = btn.dataset.openGuide || 'cnb-token';
          open(key, btn);
        });
      });
      document.getElementById('btn-close-cnb-guide')?.addEventListener('click', close);
      document.getElementById('btn-close-cnb-guide-foot')?.addEventListener('click', close);
      document.getElementById('cnb-guide-modal')?.addEventListener('click', (ev) => {
        if (ev.target === document.getElementById('cnb-guide-modal')) close();
      });
      document.getElementById('btn-toggle-cnb-zoom')?.addEventListener('click', toggleZoom);
      document.getElementById('cnb-guide-img')?.addEventListener('click', toggleZoom);
      document.getElementById('cnb-guide-scroll')?.addEventListener(
        'scroll',
        () => {
          const sc = document.getElementById('cnb-guide-scroll');
          if (!sc) return;
          sc.classList.add('is-scrolling');
          if (scrollTimer) clearTimeout(scrollTimer);
          scrollTimer = setTimeout(() => {
            sc.classList.remove('is-scrolling');
          }, 2000);
        },
        { passive: true },
      );
      document.addEventListener('keydown', (ev) => {
        const modal = document.getElementById('cnb-guide-modal');
        if (ev.key === 'Escape' && modal && !modal.hidden) {
          ev.preventDefault();
          close();
        }
      });
    }

    return {
      open,
      close,
      toggleZoom,
      applyContent,
      syncZoomUi,
      refreshLocale() {
        applyContent(activeGuideKey);
        syncZoomUi();
      },
      bindDomEvents,
      getActiveKey: () => activeGuideKey,
    };
  }

  window.CloudDiveUiShared = Object.freeze({
    CHANNEL_NAME,
    PLUGIN_VERSION,
    CNB_MINIMAL_SCOPES,
    generateStrongToken,
    deriveScopeSlug,
    deriveSecretsFilePlaceholder,
    deriveRepoProfileId,
    buildProfileAiOverride,
    syncIsolatedAiPolicyControl,
    finalizeAttachManualToken,
    createRequestGuard,
    createRpcClient,
    fetchSecretsStatus,
    saveSingleSecret,
    saveSecretPair,
    ensureInitSecretsReady,
    formatPreferenceSyncMessage,
    createGuideModalController,
  });
})();
