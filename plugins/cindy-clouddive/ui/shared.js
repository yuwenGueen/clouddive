/* global BroadcastChannel, fetch, crypto, document, window */
// CloudDive Cindy Plugin Shared UI Runtime v0.6.0
// Minimal 3-surface shared convergence for ui/panel.html, ui/workspace.html, and ui/settings.html:
//   - BroadcastChannel RPC handshake/retry + request generation guard
//   - Shared zero-profile Quick Start decision engine (computeQuickStartDecision — never treats pre-selection as authorization)
//   - Dual-write credential verification & safe init-secret guard (never silently rotates existing gateway token)
//   - Unified `?` visual guide modal controller (including collapsed CNB least-privilege scope list)
// DOM-only rendering (textContent / createElement), zero inline scripts, adaptive light/dark theme & zh/en localization.

(function () {
  'use strict';

  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const PLUGIN_VERSION = '0.6.0';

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
      completeAttachFn = null,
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
      // P0-1: Two-phase fenced promotion AFTER strict dual-204 global secret writes!
      if (res.pendingTokenSaveOpId) {
        if (typeof completeAttachFn !== 'function') {
          throw new Error(
            isZh
              ? '缺少全局口令二次核验晋升处理器，档案已保持未验证态（0 出站）。'
              : 'Missing fenced completeAttachFn handler; profile remains unverified (zero outbound).',
          );
        }
        const primaryStatus = Number(saveResult?.primaryStatus || 0);
        const mirrorStatus = Number(saveResult?.mirrorStatus || 0);
        if (primaryStatus !== 204 || mirrorStatus !== 204) {
          throw new Error(
            isZh
              ? `全局口令写入未返回严格双 204（primary=${primaryStatus}, mirror=${mirrorStatus}），拒绝晋升已验证态。`
              : `Global token write did not return strict dual 204 (primary=${primaryStatus}, mirror=${mirrorStatus}); refusing verified promotion.`,
          );
        }
        const promoRes = await completeAttachFn({
          profileId: String(res.profileId || ''),
          pendingTokenSaveOpId: String(res.pendingTokenSaveOpId || ''),
          pendingTokenSaveGeneration: Number(res.pendingTokenSaveGeneration || 1),
          repo: String(res.repo || ''),
          repoStableId: String(res.repoStableId || ''),
          vaultScope: 'default',
          saveReceipt: {
            opId: String(res.pendingTokenSaveOpId || ''),
            generation: Number(res.pendingTokenSaveGeneration || 1),
            primaryStatus,
            mirrorStatus,
            savedTail: typeof saveResult?.savedTail === 'string' ? saveResult.savedTail.slice(-4) : '',
          },
        });
        if (!promoRes || promoRes.ok !== true || promoRes.verified !== true) {
          throw new Error(
            promoRes?.error ||
              promoRes?.message ||
              (isZh ? '完成全局口令授信核验失败，档案保持未验证态。' : 'Failed to verify global token attachment; profile remains unverified.'),
          );
        }
        return { ok: true, wroteGlobalToken: true, verified: true };
      }
      return { ok: true, wroteGlobalToken: true, verified: false };
    }
    return { ok: true, wroteGlobalToken: false, verified: Boolean(res.secretBindingVerified) };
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
      // P0-1: Strictly require HTTP 204 (NEVER treat 202 or arbitrary 2xx as durable secret write!)
      const strictOk = Number(resp?.status) === 204;
      return {
        ok: strictOk,
        status: Number(resp?.status || 0),
        ...(!strictOk ? { error: `HTTP ${Number(resp?.status || 0)}` } : {}),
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
        primaryStatus: 0,
        mirrorStatus: 0,
        partialFailure: false,
        error: isZh ? '请输入非空凭证' : 'Credential value cannot be empty',
      };
    }
    const savedTail = clean.length >= 4 ? clean.slice(-4) : '';
    const r1 = await saveSingleSecret(primaryKey, clean);
    if (!mirrorKey) {
      return {
        ok: r1.ok,
        primaryOk: r1.ok,
        mirrorOk: true,
        primaryStatus: r1.status,
        mirrorStatus: 204,
        partialFailure: false,
        ...(r1.ok ? { savedTail } : { error: r1.error || `${primaryKey} write failed` }),
      };
    }
    const r2 = await saveSingleSecret(mirrorKey, clean);
    const ok = r1.ok && r2.ok && r1.status === 204 && r2.status === 204;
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
      primaryStatus: r1.status,
      mirrorStatus: r2.status,
      partialFailure,
      missingKey: r1.ok && !r2.ok ? mirrorKey : !r1.ok && r2.ok ? primaryKey : '',
      ...(ok ? { savedTail } : {}),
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

  function computeQuickStartDecision({
    backend = 'cnb',
    credsReady = false,
    discovery = null,
    selectedOwner = '',
    selectedRepo = '',
    userPickedOwner,
    userPickedRepo,
    isZh = true,
  } = {}) {
    const b = backend === 'github' ? 'github' : 'cnb';
    const bLabel = b === 'github' ? 'GitHub' : 'CNB';
    if (!credsReady) {
      return {
        state: 'needs_credentials',
        backend: b,
        canOneClick: false,
        action: 'connect_credentials',
        targetOwner: '',
        targetRepo: '',
        buttonLabel: isZh
          ? (b === 'github' ? '先连接 GitHub 凭证' : '先连接 CNB 访问令牌')
          : (b === 'github' ? 'Connect GitHub Credentials First' : 'Connect CNB Token First'),
        hint: isZh
          ? (b === 'github' ? '未检测到 GitHub 登录凭证，请先授权或填入备用 PAT。' : '尚未保存 CNB 访问令牌，保存一次即可一键快速启动。')
          : (b === 'github' ? 'GitHub credentials not ready. Authorize gh or save a PAT first.' : 'Save your CNB token once to enable one-click quick start.'),
        submitParams: null,
      };
    }

    if (!discovery || typeof discovery !== 'object') {
      return {
        state: 'ready_auto_bootstrap',
        backend: b,
        canOneClick: true,
        action: 'auto_bootstrap',
        targetOwner: '',
        targetRepo: '',
        buttonLabel: isZh ? `一键快速启动（${bLabel}）` : `One-Click Quick Start (${bLabel})`,
        hint: isZh
          ? `将自动扫描 ${bLabel} 私有仓并安全接入或新建私有仓，绝不跨后端静默切换。`
          : `Will scan private ${bLabel} repos to attach safely or create a new private repo without switching backends.`,
        submitParams: { backend: b, autoBootstrap: true, openViewer: true },
      };
    }

    const trusted = Array.isArray(discovery.trustedCloudDive) ? discovery.trustedCloudDive : [];
    const suspect = Array.isArray(discovery.suspectCloudDive) ? discovery.suspectCloudDive : [];
    const owners = Array.isArray(discovery.owners) ? discovery.owners.filter((o) => typeof o === 'string' && o.trim()) : [];
    const ownersComplete = discovery.ownersComplete === true;
    const enumComplete = discovery.enumerationComplete === true;
    const unprobedCount = Number(discovery.unprobedCount) || 0;
    const probeFailedCount = Number(discovery.probeFailedCount) || 0;
    const unknownVisibilityCount = Number(discovery.unknownVisibilityCount) || 0;
    // P0-3: Distinguish auto-displayed focus from explicit user click selection!
    const cleanRepoSel = userPickedRepo === false ? '' : String(selectedRepo || '').trim();
    const cleanOwnerSel = userPickedOwner === false ? '' : String(selectedOwner || '').trim();

    // P0-3: Hard Gate 1 MUST run BEFORE explicit selectedRepo handling!
    if (suspect.length > 0) {
      return {
        state: 'needs_manual_confirm_suspect',
        backend: b,
        canOneClick: false,
        action: 'choose_manual',
        targetOwner: '',
        targetRepo: '',
        trustedRepos: trusted,
        suspectRepos: suspect,
        buttonLabel: isZh ? `发现 ${suspect.length} 个非标准模板仓 · 请手动确认` : `${suspect.length} Non-Standard Repo(s) · Confirm Manually`,
        hint: isZh
          ? '检测到模板偏离标准规范的私有仓，已阻断自动接入与隐式建仓，请逐项核对后手动选择。'
          : 'Detected non-standard CloudDive template(s); auto-attach and implicit creation are blocked pending manual choice.',
        submitParams: null,
      };
    }

    // P0-3: Hard Gate 2 MUST run BEFORE explicit selectedRepo handling!
    if (!enumComplete || unprobedCount > 0 || probeFailedCount > 0 || unknownVisibilityCount > 0) {
      return {
        state: 'discovery_ambiguous',
        backend: b,
        canOneClick: false,
        action: 'resolve_ambiguous',
        targetOwner: '',
        targetRepo: '',
        counts: { unprobedCount, probeFailedCount, unknownVisibilityCount },
        enumerationReason: discovery.enumerationReason || 'incomplete',
        candidates: trusted,
        buttonLabel: isZh ? '仓库扫描未完整 · 请重试或手动选择' : 'Incomplete Repo Scan · Retry or Choose Manually',
        hint: isZh
          ? `未探测=${unprobedCount}、探测失败=${probeFailedCount}、可见性未知=${unknownVisibilityCount}；为防误建重复仓，请刷新或手动指定仓库。`
          : `unprobed=${unprobedCount}, failed=${probeFailedCount}, unknownVisibility=${unknownVisibilityCount}; refresh or pick explicitly.`,
        submitParams: null,
      };
    }

    // Explicit user click on a discovered trusted repo (only evaluated AFTER Hard Gate 1 & Hard Gate 2 pass!)
    if (cleanRepoSel) {
      const explicitTrusted = trusted.find((r) => String(r?.slug || '').toLowerCase() === cleanRepoSel.toLowerCase());
      if (explicitTrusted) {
        if (b === 'github') {
          return {
            state: 'github_secret_choice_required',
            backend: 'github',
            canOneClick: false,
            action: 'manual_attach_github',
            targetOwner: '',
            targetRepo: explicitTrusted.slug,
            candidates: [explicitTrusted],
            buttonLabel: isZh ? `确认密钥后接入 ${explicitTrusted.slug}` : `Confirm Secrets & Attach ${explicitTrusted.slug}`,
            hint: isZh
              ? 'GitHub Codespaces Secrets 不可回读，请先确认凭据来源后手动接入。'
              : 'GitHub Codespaces secrets are write-only; confirm credential source before attaching.',
            submitParams: null,
          };
        }
        return {
          state: 'ready_attach_cnb',
          backend: 'cnb',
          canOneClick: true,
          action: 'up_attach',
          targetOwner: '',
          targetRepo: explicitTrusted.slug,
          candidates: [explicitTrusted],
          buttonLabel: isZh ? `一键安全接入 ${explicitTrusted.slug} 并启动` : `Safely Attach ${explicitTrusted.slug} & Start`,
          hint: isZh
            ? `已显式选定可信 CNB 私有仓 ${explicitTrusted.slug}（只读无损承接隔离 Vault）。`
            : `Selected trusted CNB private repo ${explicitTrusted.slug} (lossless read-only isolated Vault attach).`,
          submitParams: { backend: 'cnb', repo: explicitTrusted.slug, autoBootstrap: true, openViewer: true },
        };
      }
    }

    // Multiple trusted repos: NEVER pre-select trusted[0] as authorized!
    if (trusted.length >= 2) {
      return {
        state: 'choose_existing_repo',
        backend: b,
        canOneClick: false,
        action: 'choose_repo',
        targetOwner: '',
        targetRepo: '',
        candidates: trusted,
        buttonLabel: isZh ? `请选择要接入的私有仓（共 ${trusted.length} 个）` : `Choose a Private Repo (${trusted.length} Found)`,
        hint: isZh
          ? '发现多个已有可信私有仓，请先点击选中目标仓库后再一键启动。'
          : 'Multiple trusted private repos found. Click one explicitly before starting.',
        submitParams: null,
      };
    }

    // Single trusted repo
    if (trusted.length === 1) {
      const only = trusted[0];
      if (b === 'github') {
        return {
          state: 'github_secret_choice_required',
          backend: 'github',
          canOneClick: false,
          action: 'manual_attach_github',
          targetOwner: '',
          targetRepo: only.slug,
          candidates: [only],
          buttonLabel: isZh ? `确认密钥后接入 ${only.slug}` : `Confirm Secrets & Attach ${only.slug}`,
          hint: isZh
            ? '检测到已有 GitHub CloudDive 私有仓，请先在下方确认密钥续接方式。'
            : 'Existing GitHub CloudDive repo found; confirm secret adoption choice below.',
          submitParams: null,
        };
      }
      return {
        state: 'ready_attach_cnb',
        backend: 'cnb',
        canOneClick: true,
        action: 'up_attach',
        targetOwner: '',
        targetRepo: only.slug,
        candidates: [only],
        buttonLabel: isZh ? `一键安全接入 ${only.slug} 并启动` : `Safely Attach ${only.slug} & Start`,
        hint: isZh
          ? `发现唯一可信 CNB 私有仓 ${only.slug}，将只读无损承接密钥至独立 Vault 并直接开机。`
          : `Single trusted CNB private repo ${only.slug} found; will attach losslessly and launch.`,
        submitParams: { backend: 'cnb', repo: only.slug, autoBootstrap: true, openViewer: true },
      };
    }

    // Zero trusted repos -> safe create decision
    if (b === 'cnb') {
      if (!ownersComplete) {
        return {
          state: 'owner_discovery_failed',
          backend: 'cnb',
          canOneClick: false,
          action: 'retry_owners',
          targetOwner: '',
          targetRepo: '',
          owners,
          buttonLabel: isZh ? '组织列表拉取未完成 · 请刷新重试' : 'Org List Incomplete · Retry',
          hint: isZh ? '未能完整拉取 CNB 组织列表，已拒绝猜测目标组织。' : 'Failed to fully enumerate CNB organizations; refusing to guess owner.',
          submitParams: null,
        };
      }
      if (owners.length === 0) {
        return {
          state: 'cnb_org_required',
          backend: 'cnb',
          canOneClick: false,
          action: 'create_cnb_org',
          targetOwner: '',
          targetRepo: '',
          owners: [],
          buttonLabel: isZh ? '请先在 cnb.cool 创建组织' : 'Create a CNB Org First',
          hint: isZh ? '当前 CNB 账号尚未创建任何组织，请先在 cnb.cool 创建免费组织。' : 'No CNB organizations found; create one at cnb.cool first.',
          submitParams: null,
        };
      }
      if (owners.length > 1) {
        const matchedOwner = cleanOwnerSel ? owners.find((o) => o.toLowerCase() === cleanOwnerSel.toLowerCase()) : '';
        if (!matchedOwner) {
          // NEVER pre-select owners[0] as authorized!
          return {
            state: 'choose_owner',
            backend: 'cnb',
            canOneClick: false,
            action: 'choose_owner',
            targetOwner: '',
            targetRepo: '',
            owners,
            buttonLabel: isZh ? `请选择新建仓所属组织（共 ${owners.length} 个）` : `Select Target Org (${owners.length} Available)`,
            hint: isZh ? '当前账号属于多个 CNB 组织，请显式点击选择目标组织后再创建。' : 'Multiple CNB orgs found; select target org explicitly before creating.',
            submitParams: null,
          };
        }
        const targetRepo = `${matchedOwner}/clouddive-desktop`;
        return {
          state: 'ready_create_new',
          backend: 'cnb',
          canOneClick: true,
          action: 'up_create_new',
          targetOwner: matchedOwner,
          targetRepo,
          owners,
          buttonLabel: isZh ? `一键创建 ${targetRepo} 并启动` : `Create ${targetRepo} & Start`,
          hint: isZh
            ? `将在已选组织 ${matchedOwner} 下新建私有仓并同轮开机（不写全局 /secrets）。`
            : `Will create private repo under selected org ${matchedOwner} and boot immediately.`,
          submitParams: { backend: 'cnb', owner: matchedOwner, createNew: true, autoBootstrap: true, openViewer: true },
        };
      }
      const onlyOwner = owners[0];
      const targetRepo = `${onlyOwner}/clouddive-desktop`;
      return {
        state: 'ready_create_new',
        backend: 'cnb',
        canOneClick: true,
        action: 'up_create_new',
        targetOwner: onlyOwner,
        targetRepo,
        owners,
        buttonLabel: isZh ? `一键创建 ${targetRepo} 并启动` : `Create ${targetRepo} & Start`,
        hint: isZh
          ? `将在唯一组织 ${onlyOwner} 下模板先行新建私有仓、写入独立 Vault 密钥并直接开机。`
          : `Will create template-first private repo under ${onlyOwner} with isolated Vault and start.`,
        submitParams: { backend: 'cnb', owner: onlyOwner, createNew: true, autoBootstrap: true, openViewer: true },
      };
    }

    // GitHub zero trusted repos -> create new private repo (manual secrets step next, 0 auto gh secret set)
    const login = String(discovery.account?.login || '').trim();
    if (!login) {
      return {
        state: 'owner_discovery_failed',
        backend: 'github',
        canOneClick: false,
        action: 'retry_owners',
        targetOwner: '',
        targetRepo: '',
        owners,
        buttonLabel: isZh ? '无法识别 GitHub 账号 · 请重试' : 'GitHub Login Unknown · Retry',
        hint: isZh ? '未能读取 GitHub 登录用户名，请重试。' : 'Could not identify GitHub login; please retry.',
        submitParams: null,
      };
    }
    const matchedGhOwner = cleanOwnerSel && owners.some((o) => o.toLowerCase() === cleanOwnerSel.toLowerCase())
      ? owners.find((o) => o.toLowerCase() === cleanOwnerSel.toLowerCase())
      : login;
    if (matchedGhOwner.toLowerCase() !== login.toLowerCase() && !ownersComplete) {
      return {
        state: 'owner_discovery_failed',
        backend: 'github',
        canOneClick: false,
        action: 'retry_owners',
        targetOwner: '',
        targetRepo: '',
        owners,
        buttonLabel: isZh ? '组织列表拉取未完成 · 请重试' : 'Org List Incomplete · Retry',
        hint: isZh ? '未能完整核对 GitHub 组织列表，已拒绝向未核实组织建仓。' : 'Failed to verify GitHub org list; refusing org repo creation.',
        submitParams: null,
      };
    }
    const ghTargetRepo = `${matchedGhOwner}/clouddive-desktop`;
    return {
      state: 'ready_create_github_pending',
      backend: 'github',
      canOneClick: true,
      action: 'up_create_new',
      targetOwner: matchedGhOwner,
      targetRepo: ghTargetRepo,
      owners,
      buttonLabel: isZh ? `创建 ${ghTargetRepo}（随后手动配密钥）` : `Create ${ghTargetRepo} (Manual Secrets Next)`,
      hint: isZh
        ? `将创建私有仓 ${ghTargetRepo} 并写入模板，随后引导你前往 GitHub 手动配置密钥并核验解锁。`
        : `Will create private repo ${ghTargetRepo} and template, then guide manual GitHub Secrets setup.`,
      submitParams: { backend: 'github', owner: matchedGhOwner, autoBootstrap: true, openViewer: true },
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
    computeQuickStartDecision,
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
