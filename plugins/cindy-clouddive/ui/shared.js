/* global BroadcastChannel, fetch, crypto, document, window */
// CloudDive Cindy Plugin Shared UI Runtime v0.6.1
// Shared runtime helpers for ui/settings.html & ui/panel.html (BroadcastChannel RPC, secret setup & guide modals):
//   - BroadcastChannel RPC handshake/retry + request generation guard
//   - Dual-write credential verification & safe init-secret guard (never silently rotates existing gateway token)
//   - Unified `?` visual guide modal controller (including collapsed CNB least-privilege scope list)
// DOM-only rendering (textContent / createElement), zero inline scripts, adaptive light/dark theme & zh/en localization.

(function () {
  'use strict';

  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const PLUGIN_VERSION = '0.6.1';

  function isOrcaHost() {
    return Boolean(typeof window !== 'undefined' && window.orca && window.orca.plugin && typeof window.orca.plugin.request === 'function');
  }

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

  function generateTimestampRepoName(now = new Date()) {
    const d = now && typeof now.getTime === 'function' && !Number.isNaN(now.getTime()) ? now : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `clouddive-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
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

  function isSafeExternalSecretsUrl(rawUrl, kind = 'cnb') {
    const s = String(rawUrl || '').trim();
    if (!s || /[\s\x00-\x1f\x7f#?%\\]/.test(s) || s.includes('..')) return false;
    if (kind === 'github') return /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/settings\/secrets\/codespaces$/.test(s);
    if (!s.startsWith('https://cnb.cool/')) return false;
    const rest = s.slice('https://cnb.cool/'.length);
    const idx = rest.indexOf('/-/blob/');
    if (idx <= 0) return false;
    const repoSegs = rest.slice(0, idx).split('/');
    const tailSegs = rest.slice(idx + '/-/blob/'.length).split('/');
    const segOk = (seg) => Boolean(seg) && seg !== '.' && seg !== '..' && /^[A-Za-z0-9._-]+$/.test(seg);
    return repoSegs.length >= 2 && tailSegs.length >= 2 && repoSegs.every(segOk) && tailSegs.every(segOk) && /\.ya?ml$/i.test(tailSegs[tailSegs.length - 1]);
  }

  function deriveAttachSecretUiState(inspectRes, { backend = 'cnb', isIso = false, localGatewayTokenPresent = false, zh = true } = {}) {
    const hintsByMode = {
      'inherit-global': zh ? '密码一致，直接接入就能打开云电脑，不会改动原仓。' : 'Password matches your saved one — attach directly without changing remote.',
      'adopt-isolated': zh ? '自动把原仓密码存到本档案独立加密区，不改原仓，也不影响其他设备。' : 'Imports the repo’s existing password into this profile’s encrypted vault with zero remote edits.',
      'adopt-local-cli': zh ? '从本机已保存的该仓配置复制连接密码到本档案，核验账号后生效，不改原仓。' : 'Copies this repo’s password from local CLI config after verifying your account; remote untouched.',
      'reuse-local': zh ? '直接用本机已存密码绑定，不改动远端配置和密钥。' : 'Reuses your local saved password without touching remote config or secrets.',
      'user-supplied-token': zh ? '把你粘贴的原密码存到本机后直接接入，不改动原仓任何内容。' : 'Saves your pasted password locally and attaches immediately with zero remote edits.',
      'sync-api-token-only': zh ? '只更新连接密码，保留原存档密钥不动；运行中的实例下次重启生效。' : 'Updates only the connection password while keeping your archive key untouched.',
    };
    const hasLocalCli = Boolean(inspectRes?.localCliMatch?.hasLocalSecrets && !isIso);
    const optLocalCli = ['adopt-local-cli', zh ? '尝试使用本机已存密码接入（不改原仓）' : 'Use password saved by local CLI (remote untouched)'];
    const optManual = ['user-supplied-token', zh ? '手动粘贴原连接密码（不改原仓）' : 'Paste existing gateway password (remote untouched)'];

    if (backend === 'github') {
      const hasGw = Boolean(inspectRes?.localGatewayTokenPresent !== undefined ? inspectRes.localGatewayTokenPresent : localGatewayTokenPresent);
      const linkUrl = isSafeExternalSecretsUrl(inspectRes?.secretsManageUrl, 'github') ? String(inspectRes.secretsManageUrl).trim() : '';
      const options = [
        ...(hasLocalCli ? [optLocalCli] : []),
        ...(!isIso && hasGw ? [['reuse-local', zh ? '直接用本机已存密码接入（不改原仓）' : 'Use local saved password (remote untouched)']] : []),
        optManual,
        ['sync-api-token-only', zh ? '只更新连接密码（不动存档密钥）' : 'Sync connection password only (keeps archive key)'],
      ];
      const defaultMode = hasLocalCli ? 'adopt-local-cli' : !isIso && hasGw ? 'reuse-local' : 'user-supplied-token';
      const statusText = hasLocalCli
        ? zh ? 'GitHub 不支持读回已存密码，但检测到本机已有该仓配置，可直接复用（不改原仓）。' : 'GitHub hides secrets, but local CLI credentials for this repo were found — reuse them safely.'
        : !isIso && hasGw
          ? zh ? 'GitHub 不支持读回已存密码，可直接用本机密码接入，或粘贴该仓原密码（不改原仓）。' : 'GitHub hides secrets. Reuse your local saved password or paste this repo’s password.'
          : zh ? 'GitHub 不支持读回已存密码，请粘贴该仓原连接密码，或只更新连接密码（不动存档密钥）。' : 'GitHub hides secrets. Paste this repo’s password or sync a new connection password only.';
      return {
        statusKind: hasLocalCli || (!isIso && hasGw) ? 'ok' : 'info', statusText, options, defaultMode, showTokenInput: defaultMode === 'user-supplied-token',
        hintsByMode, linkUrl,
        linkText: linkUrl ? (zh ? '打开 Codespaces 密钥管理页 ↗（GitHub 不展示旧值）' : 'Open Codespaces Secrets Page ↗ (GitHub hides values)') : '',
        linkNote: linkUrl ? (zh ? 'GitHub 网页仅可查看名称或重设，不会显示旧密码原值。' : 'GitHub only shows names or lets you replace them—never old values.') : '',
        showSwitchToCreate: false, switchToCreateText: '',
      };
    }

    const sec = inspectRes?.secretsInspect || null;
    const secErr = String(inspectRes?.secretsInspectError || '').trim();
    const isSecretForbidden = Boolean(inspectRes?.secretsRepoTokenForbidden || String(inspectRes?.secretsInspectErrorCode || '').trim() === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN');
    const linkUrl = isSafeExternalSecretsUrl(inspectRes?.secretsFileUrl, 'cnb') ? String(inspectRes.secretsFileUrl).trim() : '';
    const switchText = zh ? '或切到新建私有仓' : 'Or switch to Create New';

    // Secret repo OR inspect null/error: NEVER claim remote secrets detected, NEVER expose adopt-isolated or sync-api-token-only!
    if (isSecretForbidden || !sec || secErr) {
      const options = [...(hasLocalCli ? [optLocalCli] : []), optManual];
      const defaultMode = hasLocalCli ? 'adopt-local-cli' : 'user-supplied-token';
      const statusText = isSecretForbidden
        ? zh ? '这个仓库的密码放在 CNB Secret 仓里，插件无法直接读取；选一种安全方式接入即可（不改原仓）。' : 'This repo uses a CNB Secret repo that tokens cannot read. Pick a safe way to attach (remote untouched).'
        : secErr
          ? zh ? `暂时无法读取远端密码状态（${secErr}），为防误改原仓，可手动粘贴原密码接入或重试。` : `Could not read remote secrets (${secErr}). Paste your existing password to attach safely.`
          : zh ? '暂未读到远端密码状态，为防误改原仓，可手动粘贴原密码接入或刷新重试。' : 'Remote secrets status unavailable. Paste your existing password to attach safely or refresh.';
      return {
        statusKind: 'warn', statusText, options, defaultMode, showTokenInput: defaultMode === 'user-supplied-token', hintsByMode, linkUrl,
        linkText: linkUrl ? (zh ? '打开 CNB 密钥文件 ↗' : 'Open CNB Secrets File ↗') : '',
        linkNote: linkUrl ? (zh ? '点开后复制 CLOUDDIVE_API_TOKEN 粘回下方即可，不会改动原仓。' : 'Copy CLOUDDIVE_API_TOKEN from the file and paste below; remote stays untouched.') : '',
        showSwitchToCreate: true, switchToCreateText: switchText,
      };
    }

    if (sec.exists === true && sec.hasApiToken === true) {
      const matched = Boolean(!isIso && sec.localGatewayTokenPresent === true && sec.matchesLocalGatewayToken === true);
      const options = [
        ...(matched ? [['inherit-global', zh ? '直接接入（密码一致 · 推荐）' : 'Attach directly (password matches · Recommended)']] : []),
        ['adopt-isolated', zh ? '自动接管原密码（推荐 · 不改原仓）' : 'Auto-import existing password (Recommended · Remote untouched)'],
        ...(hasLocalCli ? [optLocalCli] : []),
        ...(!isIso ? [['sync-api-token-only', zh ? '用本机密码更新连接口令（不动存档密钥）' : 'Sync local password only (keeps archive key)']] : []),
        optManual,
      ];
      return {
        statusKind: matched ? 'ok' : 'info',
        statusText: matched
          ? zh ? '密码与本机一致，直接接入就能用（不改原仓）。' : 'Password matches your local saved one — ready to attach with zero remote edits.'
          : zh ? '已读到原仓密码，推荐直接自动接管，不改原仓也不会断开正在运行的云电脑。' : 'Found this repo’s existing password — auto-import it safely without touching remote or running desktops.',
        options, defaultMode: matched ? 'inherit-global' : 'adopt-isolated', showTokenInput: false, hintsByMode,
        linkUrl: '', linkText: '', linkNote: '', showSwitchToCreate: false, switchToCreateText: '',
      };
    }

    const options = [
      ...(!isIso ? [['sync-api-token-only', zh ? '自动补写连接密码（推荐 · 不动存档密钥）' : 'Sync connection password (Recommended · Keeps archive key)']] : []),
      ...(hasLocalCli ? [optLocalCli] : []),
      optManual,
    ];
    const defaultMode = !isIso ? 'sync-api-token-only' : hasLocalCli ? 'adopt-local-cli' : 'user-supplied-token';
    return {
      statusKind: 'warn',
      statusText: zh ? '远端还没有写入连接密码，接入时会自动补写（不会改动启动配置和存档密钥）。' : 'No connection password in remote secrets yet. Attaching will sync one without changing templates or archive key.',
      options, defaultMode, showTokenInput: defaultMode === 'user-supplied-token', hintsByMode,
      linkUrl: '', linkText: '', linkNote: '', showSwitchToCreate: false, switchToCreateText: '',
    };
  }

  function renderAttachExtraBox(boxEl, uiState, { onSwitchToCreate = null } = {}) {
    if (!boxEl) return;
    boxEl.textContent = '';
    const hasLink = Boolean(uiState?.linkUrl && uiState?.linkText);
    const hasSwitch = Boolean(uiState?.showSwitchToCreate && uiState?.switchToCreateText && typeof onSwitchToCreate === 'function');
    if (!hasLink && !hasSwitch) { boxEl.hidden = true; return; }
    boxEl.hidden = false;
    if (hasLink) {
      const a = document.createElement('a');
      a.className = 'cd-inline-link';
      a.href = uiState.linkUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = uiState.linkText;
      boxEl.appendChild(a);
      if (uiState.linkNote) {
        const note = document.createElement('div');
        note.className = 'cd-attach-extra-note';
        note.textContent = uiState.linkNote;
        boxEl.appendChild(note);
      }
    }
    if (hasSwitch) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cd-btn cd-btn-ghost cd-btn-sm cd-attach-switch-create';
      btn.textContent = uiState.switchToCreateText;
      btn.addEventListener('click', () => onSwitchToCreate());
      boxEl.appendChild(btn);
    }
  }

  function isSafeCnbBuildLogUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    return Boolean(s && s.startsWith('https://cnb.cool/') && !/[\s\x00-\x1f\x7f#?%\\]/.test(s) && !s.includes('..'));
  }

  function createBootLogController({ containerId = 'boot-log-box', isZh = () => true, getActiveProfileId = () => '', rpcCall = null } = {}) {
    let state = null;
    let expanded = false;
    let userToggled = false;
    let copyTimer = null;
    let copied = false;

    const formatClock = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19);
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };

    const render = () => {
      const box = document.getElementById(containerId);
      if (!box) return;
      box.textContent = '';
      if (!state || !Array.isArray(state.entries) || state.entries.length === 0) {
        box.hidden = true;
        return;
      }
      const zh = typeof isZh === 'function' ? isZh() : Boolean(isZh);
      box.hidden = false;
      const isErr = Boolean(state.done && !state.ok);
      const isOk = Boolean(state.done && state.ok);
      const isRun = !state.done;
      box.className = `cd-boot-log ${isErr ? 'is-err' : isOk ? 'is-ok' : 'is-running'}`;

      const head = document.createElement('div');
      head.className = 'cd-boot-log-head';

      const statusWrap = document.createElement('button');
      statusWrap.type = 'button';
      statusWrap.className = 'cd-boot-log-toggle';
      const dot = document.createElement('span');
      dot.className = `cd-boot-log-dot ${isErr ? 'is-err' : isOk ? 'is-ok' : 'is-running'}`;
      statusWrap.appendChild(dot);

      const latest = state.entries[state.entries.length - 1];
      const title = document.createElement('span');
      title.className = 'cd-boot-log-title';
      if (isOk && !expanded) {
        title.textContent = zh ? '已就绪 · 查看本次启动日志' : 'Ready · View boot log';
      } else if (isErr) {
        title.textContent = zh ? `启动失败 · ${latest?.message || ''}` : `Boot failed · ${latest?.message || ''}`;
      } else {
        title.textContent = latest?.message || (zh ? '正在启动云桌面…' : 'Starting cloud desktop…');
      }
      statusWrap.appendChild(title);

      const caret = document.createElement('span');
      caret.className = 'cd-boot-log-caret';
      caret.textContent = expanded ? (zh ? '收起' : 'Hide') : (zh ? '展开' : 'Logs');
      statusWrap.appendChild(caret);

      statusWrap.addEventListener('click', () => {
        expanded = !expanded;
        userToggled = true;
        render();
      });
      head.appendChild(statusWrap);
      box.appendChild(head);

      if (expanded) {
        const list = document.createElement('div');
        list.className = 'cd-boot-log-lines';
        for (const item of state.entries) {
          const row = document.createElement('div');
          row.className = `cd-boot-log-line ${item.level === 'error' ? 'is-err' : item.level === 'warn' ? 'is-warn' : item.level === 'ok' ? 'is-ok' : ''}`.trim();
          const tsSpan = document.createElement('span');
          tsSpan.className = 'cd-boot-log-ts';
          tsSpan.textContent = formatClock(item.ts);
          const msgSpan = document.createElement('span');
          msgSpan.className = 'cd-boot-log-msg';
          msgSpan.textContent = item.message || '';
          row.appendChild(tsSpan);
          row.appendChild(msgSpan);
          list.appendChild(row);
        }
        box.appendChild(list);

        const safeUrl = isSafeCnbBuildLogUrl(state.buildLogUrl) ? state.buildLogUrl : '';
        const foot = document.createElement('div');
        foot.className = 'cd-boot-log-foot';
        if (safeUrl) {
          const a = document.createElement('a');
          a.className = 'cd-inline-link';
          a.href = safeUrl;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = zh ? '查看 CNB 原始日志 ↗' : 'View CNB Build Log ↗';
          foot.appendChild(a);
        }
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'cd-btn cd-btn-ghost cd-btn-xs';
        copyBtn.textContent = copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制日志' : 'Copy Log');
        copyBtn.addEventListener('click', () => {
          const txt = state.entries.map((e) => `[${formatClock(e.ts)}] ${e.message || ''}`).join('\n');
          const nav = typeof navigator !== 'undefined' ? navigator : null;
          if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
            void nav.clipboard.writeText(txt).catch(() => {});
          }
          copied = true;
          render();
          if (copyTimer) clearTimeout(copyTimer);
          copyTimer = setTimeout(() => { copied = false; render(); }, 1800);
        });
        foot.appendChild(copyBtn);
        box.appendChild(foot);
      }
    };

    const applySnapshot = (snap) => {
      if (!snap || !Array.isArray(snap.entries) || snap.entries.length === 0) {
        state = null;
        expanded = false;
        userToggled = false;
        render();
        return;
      }
      const prevDone = Boolean(state?.done);
      const prevProf = state?.profileId || '';
      const nextDone = Boolean(snap.done);
      const nextOk = Boolean(snap.okState !== undefined ? snap.okState : snap.ok);
      state = {
        profileId: snap.profileId || '',
        sn: snap.sn || '',
        buildLogUrl: snap.buildLogUrl || '',
        done: nextDone,
        ok: nextOk,
        running: !nextDone,
        entries: snap.entries,
      };
      if (prevProf !== state.profileId || (prevDone && !nextDone)) userToggled = false;
      if (nextDone && !nextOk) {
        expanded = true; // Always auto-expand on failure!
      } else if (nextDone && nextOk && !prevDone) {
        expanded = false; // Auto-collapse to compact row on success!
        userToggled = false;
      } else if (!nextDone && !userToggled) {
        expanded = false; // Compact live status line while running; user can click to expand stream
      }
      render();
    };

    return {
      render,
      handleBroadcast(data) {
        if (!data || data.type !== 'boot-log') return false;
        const activeId = typeof getActiveProfileId === 'function' ? String(getActiveProfileId() || '').trim() : '';
        if (activeId && data.profileId && activeId !== data.profileId && state?.running) return false;
        applySnapshot(data);
        return true;
      },
      async syncFromBackend(profileId = '') {
        if (typeof rpcCall !== 'function') return;
        const pid = String(profileId || (typeof getActiveProfileId === 'function' ? getActiveProfileId() : '') || '').trim();
        try {
          const res = await rpcCall('ui/get_boot_logs', pid ? { profile: pid } : {}, 12000);
          if (res?.ok && res.hasLogs) applySnapshot(res);
          else if (!state?.running) applySnapshot(null);
        } catch {}
      },
      getState: () => state,
    };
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
    if (isOrcaHost()) {
      const orcaJobs = new Map();
      if (typeof window.orca.plugin.on === 'function') {
        window.orca.plugin.on('clouddive.broadcast', (data) => {
          if (data && typeof data === 'object' && typeof onBroadcast === 'function') {
            onBroadcast(data);
          }
        });
        window.orca.plugin.on('clouddive.job_done', (data) => {
          if (!data || !data.jobId || !orcaJobs.has(data.jobId)) return;
          const entry = orcaJobs.get(data.jobId);
          orcaJobs.delete(data.jobId);
          entry.finish(data);
        });
      }

      const unwrapReply = (res) => {
        if (res && typeof res === 'object' && res.__clouddiveRpcEnvelope === true) {
          if (res.ok) return res.result;
          const err = new Error(res.error || 'RPC failed');
          if (res.errorCode) err.code = res.errorCode;
          if (res.details !== undefined) err.details = res.details;
          throw err;
        }
        return res;
      };

      async function rpcCall(method, params, timeoutMs) {
        const requestedTimeout = Number(timeoutMs) || 65000;
        // Orca plugin.request enforces timeoutMs <= 120000; route long-running jobs through async start+poll/event.
        if (requestedTimeout <= 115000) {
          const res = await window.orca.plugin.request(
            'clouddive.rpc',
            { method, params: params || {} },
            { timeoutMs: Math.min(Math.max(5000, requestedTimeout), 115000) },
          );
          return unwrapReply(res);
        }

        const started = await window.orca.plugin.request(
          'clouddive.rpc_start',
          { method, params: params || {} },
          { timeoutMs: 30000 },
        );
        const jobId = started?.jobId;
        if (!jobId) {
          return unwrapReply(started);
        }

        return new Promise((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            orcaJobs.delete(jobId);
            clearInterval(pollTimer);
            clearTimeout(deadlineTimer);
          };
          const finish = (payload) => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
              resolve(unwrapReply(payload));
            } catch (err) {
              reject(err);
            }
          };
          const fail = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          };
          orcaJobs.set(jobId, { finish });

          const pollTimer = setInterval(async () => {
            if (settled) return;
            try {
              const polled = await window.orca.plugin.request('clouddive.rpc_poll', { jobId }, { timeoutMs: 15000 });
              if (polled && polled.done) {
                finish(polled);
              }
            } catch {
              // Transient poll miss; retry until deadline
            }
          }, 1500);

          const deadlineTimer = setTimeout(() => {
            const zh = typeof isZh === 'function' ? isZh() : Boolean(isZh);
            fail(new Error(zh ? '请求超时，请重试' : 'Request timed out'));
          }, requestedTimeout);
        });
      }

      return {
        bc: null,
        rpcCall,
        postMessage() {},
      };
    }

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
      let list;
      if (isOrcaHost()) {
        list = await window.orca.plugin.request('clouddive.secrets.status', {}, { timeoutMs: 15000 });
      } else {
        const resp = await fetch('/secrets');
        if (!resp.ok) return null;
        list = await resp.json();
      }
      if (!Array.isArray(list)) return null;
      const map = {};
      for (const item of list) {
        if (item && item.key) {
          map[item.key] = {
            saved: Boolean(item.saved),
            hostAvailable: Boolean(item.hostAvailable),
            hostManagedSetup: Boolean(item.hostManagedSetup),
            ...(typeof item.tail === 'string' && item.tail ? { tail: item.tail } : {}),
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
      if (isOrcaHost()) {
        const res = await window.orca.plugin.request('clouddive.secrets.set', { key, value: clean }, { timeoutMs: 15000 });
        return {
          ok: Boolean(res?.ok),
          status: res?.ok ? 200 : 500,
          ...(!res?.ok ? { error: res?.error || 'Failed to save secret' } : {}),
        };
      }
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

  async function deleteSingleSecret(key) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return { ok: false, status: 0, error: 'Empty secret key' };
    try {
      if (isOrcaHost()) {
        const res = await window.orca.plugin.request('clouddive.secrets.delete', { key: cleanKey }, { timeoutMs: 15000 });
        return {
          ok: Boolean(res?.ok),
          status: res?.ok ? 200 : 500,
          ...(!res?.ok ? { error: res?.error || 'Failed to delete secret' } : {}),
        };
      }
      const resp = await fetch(`/secrets/${encodeURIComponent(cleanKey)}`, {
        method: 'DELETE',
      });
      const ok = Boolean(resp.ok || resp.status === 200 || resp.status === 204 || resp.status === 404);
      return {
        ok,
        status: resp.status,
        ...(!ok ? { error: `HTTP ${resp.status}` } : {}),
      };
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function deleteSecretPair(primaryKey, mirrorKey, { isZh = true } = {}) {
    const cleanPrimary = String(primaryKey || '').trim();
    const cleanMirror = String(mirrorKey || '').trim();
    if (!cleanPrimary) {
      return {
        ok: false,
        primaryOk: false,
        mirrorOk: false,
        partialFailure: false,
        remainingKey: '',
        error: isZh ? '缺少要清除的凭证键名' : 'Missing secret key to clear',
      };
    }
    const r1 = await deleteSingleSecret(cleanPrimary);
    if (!cleanMirror) {
      return {
        ok: r1.ok,
        primaryOk: r1.ok,
        mirrorOk: true,
        partialFailure: false,
        remainingKey: r1.ok ? '' : cleanPrimary,
        ...(r1.ok ? {} : { error: r1.error || `${cleanPrimary} delete failed` }),
      };
    }
    const r2 = await deleteSingleSecret(cleanMirror);
    const ok = r1.ok && r2.ok;
    const partialFailure = r1.ok !== r2.ok;
    const remainingKey = r1.ok && !r2.ok ? cleanMirror : !r1.ok && r2.ok ? cleanPrimary : '';
    let error = '';
    if (!ok) {
      if (r1.ok && !r2.ok) {
        error = isZh
          ? `局部清除失败：${cleanPrimary} 已清除，但同步副本 ${cleanMirror} 清除失败（${r2.error || '未知错误'}），请再次点击「清除令牌」补删。`
          : `Partial clear failure: ${cleanPrimary} cleared, but mirror ${cleanMirror} failed (${r2.error || 'error'}). Click Clear again to retry.`;
      } else if (!r1.ok && r2.ok) {
        error = isZh
          ? `局部清除失败：${cleanMirror} 已清除，但主凭证 ${cleanPrimary} 清除失败（${r1.error || '未知错误'}），请再次点击「清除令牌」补删。`
          : `Partial clear failure: ${cleanMirror} cleared, but primary ${cleanPrimary} failed (${r1.error || 'error'}). Click Clear again to retry.`;
      } else {
        error = isZh
          ? `清除失败：${cleanPrimary}（${r1.error || '错误'}）与 ${cleanMirror}（${r2.error || '错误'}）均未清除。`
          : `Clear failed for both ${cleanPrimary} (${r1.error || 'error'}) and ${cleanMirror} (${r2.error || 'error'}).`;
      }
    }
    return {
      ok,
      primaryOk: r1.ok,
      mirrorOk: r2.ok,
      partialFailure,
      remainingKey,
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
    isOrcaHost,
    CNB_MINIMAL_SCOPES,
    generateStrongToken,
    generateTimestampRepoName,
    deriveScopeSlug,
    deriveSecretsFilePlaceholder,
    deriveRepoProfileId,
    buildProfileAiOverride,
    syncIsolatedAiPolicyControl,
    finalizeAttachManualToken,
    isSafeExternalSecretsUrl,
    deriveAttachSecretUiState,
    renderAttachExtraBox,
    createBootLogController,
    createRequestGuard,
    createRpcClient,
    fetchSecretsStatus,
    saveSingleSecret,
    saveSecretPair,
    deleteSingleSecret,
    deleteSecretPair,
    ensureInitSecretsReady,
    formatPreferenceSyncMessage,
    createGuideModalController,
  });
})();
