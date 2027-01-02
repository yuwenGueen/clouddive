/* CloudDive Cindy Plugin Settings Basic Connection UI v0.6.1
 * Provides lightweight in-place setup inside the plugin Details "Configure" section:
 *   - Platform selection (CNB China-direct free / GitHub Codespaces with local gh reuse)
 *   - CNB token save (shared.saveSecretPair('cnb_token', 'cnb_git_token', ...)) + scope guide image
 *   - One-click attach existing private repo or create a new private repo when 0 profiles exist
 *   - Compact overview card once configured, pointing to the "Use" button -> CloudDive Console
 * Strict Cindy settingsHtml contract: auto-height, absolute paths (/kv, /secrets, /ui/...),
 * DOM-only rendering (textContent / createElement), zero inline scripts, zero whole-blob KV writes.
 */
(function () {
  'use strict';

  const shared = window.CloudDiveUiShared;
  if (!shared) return;

  const CNB_TOKEN_URL = 'https://cnb.cool/profile/token';
  const GH_TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive';

  const state = {
    zh: true,
    loading: true,
    busy: false,
    discoverLoading: false,
    profiles: [],
    defaultProfileId: '',
    defaultBackend: 'cnb',
    selectedBackend: 'cnb',
    backendTouched: false,
    secrets: {},
    ghLogin: '',
    showConfigInOverview: false,
    rotatingCnb: false,
    rotatingGh: false,
    confirmClearBackend: '', // '' | 'cnb' | 'github'
    showCnbGuide: false,
    cnbDraft: '',
    ghDraft: '',
    owners: [],
    suggestedOwner: '',
    ownerDraft: '',
    repos: [],
    selectedRepo: '',
    repoActionMode: 'attach', // attach | create
    pendingEmptyAttach: null,
    remoteLang: 'auto',
    remoteTz: 'auto',
    feedback: null, // { text, kind: 'ok'|'info'|'warn'|'err' }
  };

  function t(zh, en) {
    return state.zh ? zh : en;
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'value' || k === 'open') {
        node[k] = v;
      } else {
        node.setAttribute(k, String(v));
      }
    }
    const list = Array.isArray(children) ? children : [children];
    for (const c of list) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return node;
  }

  function isCnbReady() {
    return Boolean(state.secrets?.cnb_token?.saved && state.secrets?.cnb_git_token?.saved);
  }

  function isCnbPartial() {
    const hasMain = Boolean(state.secrets?.cnb_token?.saved);
    const hasMirror = Boolean(state.secrets?.cnb_git_token?.saved);
    return hasMain !== hasMirror;
  }

  function isCnbAnySaved() {
    return Boolean(state.secrets?.cnb_token?.saved || state.secrets?.cnb_git_token?.saved);
  }

  function renderInlineClearControl(backend, clearLabel) {
    if (state.confirmClearBackend === backend) {
      return el('span', { className: 'st-inline-actions' }, [
        el('button', {
          type: 'button',
          className: 'st-btn danger mini',
          text: state.busy ? t('清除中…', 'Clearing…') : t('确认清除', 'Confirm Clear'),
          disabled: state.busy,
          onClick: () => void handleClearToken(backend),
        }),
        el('button', {
          type: 'button',
          className: 'st-btn mini',
          text: t('取消', 'Cancel'),
          disabled: state.busy,
          onClick: () => { state.confirmClearBackend = ''; render(); },
        }),
      ]);
    }
    return el('button', {
      type: 'button',
      className: 'st-link is-danger',
      text: clearLabel,
      disabled: state.busy,
      onClick: () => { state.confirmClearBackend = backend; render(); },
    });
  }

  function isGhCliAvailable() {
    return Boolean(state.secrets?.github_token?.hostAvailable);
  }

  function isGhPatSaved() {
    return Boolean(state.secrets?.github_token?.saved);
  }

  function isGhReady() {
    return isGhCliAvailable() || isGhPatSaved();
  }

  function isHostManagedGh() {
    return Boolean(state.secrets?.github_token?.hostManagedSetup);
  }

  function setFeedback(text, kind = 'info') {
    state.feedback = text ? { text: String(text), kind } : null;
    renderFeedback();
  }

  function renderFeedback() {
    const box = document.getElementById('settings-feedback');
    if (!box) return;
    if (!state.feedback) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.hidden = false;
    box.className = `st-strip${state.feedback.kind === 'err' ? ' is-err' : state.feedback.kind === 'warn' ? ' is-warn' : state.feedback.kind === 'info' ? ' is-info' : ''}`;
    box.textContent = state.feedback.text;
  }

  const rpc = shared.createRpcClient({
    prefix: 'settings',
    isZh: () => state.zh,
    onBroadcast(msg) {
      if (msg?.type === 'settings-changed' || msg?.type === 'vault-scopes-changed') {
        void loadState({ quiet: true });
      }
    },
  });

  function renderPlatformSection(container) {
    const isCnb = state.selectedBackend !== 'github';
    const ghCli = isGhCliAvailable();
    const ghTag = state.ghLogin ? ` (@${state.ghLogin})` : '';

    container.appendChild(
      el('div', { className: 'st-grid-2' }, [
        el('button', {
          type: 'button',
          className: `st-plat-btn${isCnb ? ' is-active' : ''}`,
          disabled: state.busy,
          onClick: () => void handleSwitchBackend('cnb'),
        }, [
          el('div', { className: 'st-plat-top' }, [
            el('span', { text: 'CNB' }),
            el('span', {
              className: `st-pill${isCnbReady() ? ' is-ok' : ' is-brand'}`,
              text: isCnbReady() ? t('已连接', 'Ready') : t('免费直连', 'Free CN'),
            }),
          ]),
          el('span', { className: 'st-plat-sub', text: t('国内免费直连 · 填 1 个令牌', 'China-direct free compute') }),
        ]),
        el('button', {
          type: 'button',
          className: `st-plat-btn${!isCnb ? ' is-active' : ''}`,
          disabled: state.busy,
          onClick: () => void handleSwitchBackend('github'),
        }, [
          el('div', { className: 'st-plat-top' }, [
            el('span', { text: 'GitHub' }),
            ghCli
              ? el('span', { className: 'st-pill is-ok', text: t('免填令牌', 'gh Ready') })
              : isGhPatSaved()
                ? el('span', { className: 'st-pill is-ok', text: t('已配 PAT', 'PAT Saved') })
                : el('span', { className: 'st-pill', text: 'Codespaces' }),
          ]),
          el('span', {
            className: 'st-plat-sub',
            text: ghCli
              ? t(`已复用本机登录${ghTag}`, `Local gh login${ghTag}`)
              : t('Codespaces · 海外额度', 'Codespaces · Global'),
          }),
        ]),
      ]),
    );

    if (isCnb && !isCnbReady() && ghCli && state.profiles.length === 0) {
      container.appendChild(
        el('div', { className: 'st-strip is-info' }, [
          el('span', {
            text: t(
              `检测到本机已登录 GitHub${ghTag}，可切到右侧「GitHub」免填令牌直接启动。`,
              `Local GitHub login${ghTag} detected — switch to GitHub to launch without a token.`,
            ),
          }),
          el('button', {
            type: 'button',
            className: 'st-link',
            text: t('改用 GitHub →', 'Use GitHub →'),
            disabled: state.busy,
            onClick: () => void handleSwitchBackend('github'),
          }),
        ]),
      );
    }
  }

  function renderCredentialsSection(container) {
    const isCnb = state.selectedBackend !== 'github';
    if (isCnb) {
      if (isCnbReady() && !state.rotatingCnb) {
        container.appendChild(
          el('div', { className: 'st-strip' }, [
            el('span', { text: t('● 已保存 CNB 访问令牌（已同步建仓权限）', '● CNB token saved & ready') }),
            el('span', { className: 'st-inline-actions' }, [
              el('button', {
                type: 'button',
                className: 'st-link',
                text: t('更换令牌', 'Rotate'),
                disabled: state.busy,
                onClick: () => { state.rotatingCnb = true; state.confirmClearBackend = ''; render(); },
              }),
              renderInlineClearControl('cnb', t('清除令牌', 'Clear Token')),
            ]),
          ]),
        );
        return;
      }

      if (isCnbPartial()) {
        container.appendChild(
          el('div', { className: 'st-strip is-warn' }, [
            el('span', {
              text: state.secrets?.cnb_token?.saved
                ? t('检测到旧版 CNB 令牌，可重新保存补齐建仓权限，或先清除令牌。', 'Legacy CNB token detected. Re-save to enable repo sync, or clear it.')
                : t('检测到残留 CNB 同步副本，请重新保存完整令牌或点击清除令牌补删。', 'Leftover CNB sync copy found. Re-save a token or click Clear Token.'),
            }),
            renderInlineClearControl('cnb', t('清除令牌', 'Clear Token')),
          ]),
        );
      }

      container.appendChild(
        el('div', { className: 'st-row' }, [
          el('input', {
            type: 'password',
            className: 'st-input',
            value: state.cnbDraft,
            autocomplete: 'off',
            placeholder: t('粘贴 CNB 访问令牌 (CNB_TOKEN)', 'Paste CNB Access Token'),
            onInput: (e) => { state.cnbDraft = e.target.value; },
          }),
          el('button', {
            type: 'button',
            className: 'st-btn primary',
            text: state.busy ? t('保存中…', 'Saving…') : t('保存 CNB 令牌', 'Save CNB Token'),
            disabled: state.busy,
            onClick: () => void handleSaveCnbToken(),
          }),
          state.rotatingCnb
            ? el('button', {
                type: 'button',
                className: 'st-btn',
                text: t('取消', 'Cancel'),
                onClick: () => { state.rotatingCnb = false; state.cnbDraft = ''; render(); },
              })
            : null,
        ]),
      );

      container.appendChild(
        el('div', { className: 'st-row is-between' }, [
          el('a', {
            className: 'st-link',
            href: CNB_TOKEN_URL,
            rel: 'noopener noreferrer',
            text: t('前往 CNB 创建令牌 ↗', 'Create CNB Token ↗'),
          }),
          el('button', {
            type: 'button',
            className: 'st-link',
            onClick: () => { state.showCnbGuide = !state.showCnbGuide; render(); },
          }, [
            el('span', { className: 'st-q', text: '?' }),
            state.showCnbGuide ? t('收起勾选参考图', 'Hide scope guide') : t('权限勾选参考图', 'Scope guide'),
          ]),
        ]),
      );

      if (state.showCnbGuide) {
        container.appendChild(
          el('div', { className: 'st-guide-box' }, [
            el('div', {
              className: 'st-sub',
              text: t('到期选永久有效、资源选「全部」，下面每行把最右边一列点满即可（介意删除可跳过 *-delete）。', 'Pick "All" resources and enable the rightmost column on every row (skip *-delete if preferred).'),
            }),
            el('img', {
              src: '/assets/cnb-token-guide.jpg',
              alt: t('CNB 令牌权限勾选示意图', 'CNB token scopes guide'),
            }),
          ]),
        );
      }
      return;
    }

    // GitHub credentials
    const ghCli = isGhCliAvailable();
    const ghPat = isGhPatSaved();
    const ghTag = state.ghLogin ? ` (@${state.ghLogin})` : '';

    if (ghCli) {
      container.appendChild(
        el('div', { className: 'st-strip' }, [
          el('span', {
            text: t(
              `● 已复用本机 GitHub 登录${ghTag}，免填令牌`,
              `● Reusing local GitHub login${ghTag} — no token needed`,
            ),
          }),
        ]),
      );
      const foldBody = [
        ghPat
          ? el('div', { className: 'st-strip is-info' }, [
              el('span', { text: t('已另存 GitHub 备用 PAT', 'Fallback GitHub PAT is also saved') }),
              renderInlineClearControl('github', t('清除 PAT', 'Clear PAT')),
            ])
          : null,
        el('div', { className: 'st-row' }, [
          el('input', {
            type: 'password',
            className: 'st-input',
            value: state.ghDraft,
            autocomplete: 'off',
            placeholder: t('粘贴含 repo 与 codespace 权限的备用 PAT', 'Paste fallback PAT (repo + codespace)'),
            onInput: (e) => { state.ghDraft = e.target.value; },
          }),
          el('button', {
            type: 'button',
            className: 'st-btn',
            text: t('保存 PAT', 'Save PAT'),
            disabled: state.busy,
            onClick: () => void handleSaveGhPat(),
          }),
        ]),
        el('a', {
          className: 'st-link',
          href: GH_TOKEN_URL,
          rel: 'noopener noreferrer',
          text: t('前往 GitHub 创建 PAT ↗', 'Create GitHub PAT ↗'),
        }),
      ];
      const fold = el('details', { className: 'st-fold', open: Boolean(ghPat && state.confirmClearBackend === 'github') }, [
        el('summary', { text: t('其他连接方式：改用备用 GitHub PAT（可选）', 'Other option: Save fallback GitHub PAT (optional)') }),
        el('div', { className: 'st-fold-body' }, foldBody),
      ]);
      container.appendChild(fold);
      return;
    }

    if (ghPat && !state.rotatingGh) {
      container.appendChild(
        el('div', { className: 'st-strip' }, [
          el('span', { text: t(`● 已保存 GitHub 备用 PAT${ghTag}`, `● GitHub fallback PAT saved${ghTag}`) }),
          el('span', { className: 'st-inline-actions' }, [
            el('button', {
              type: 'button',
              className: 'st-link',
              text: t('更换 PAT', 'Rotate'),
              disabled: state.busy,
              onClick: () => { state.rotatingGh = true; state.confirmClearBackend = ''; render(); },
            }),
            renderInlineClearControl('github', t('清除 PAT', 'Clear PAT')),
          ]),
        ]),
      );
      return;
    }

    container.appendChild(
      el('div', {
        className: 'st-sub',
        text: isHostManagedGh()
          ? t('也可在上方连接 GitHub 账号，或在下方粘贴含 repo 与 codespace 权限的备用 PAT：', 'Connect GitHub above, or paste a fallback PAT (repo + codespace) below:')
          : t('本机未检测到 gh 登录。请先在终端登录 gh，或粘贴含 repo 与 codespace 权限的备用 PAT：', 'No local gh login found. Sign in with gh or paste a fallback PAT (repo + codespace):'),
      }),
    );
    container.appendChild(
      el('div', { className: 'st-row' }, [
        el('input', {
          type: 'password',
          className: 'st-input',
          value: state.ghDraft,
          autocomplete: 'off',
          placeholder: t('粘贴 GitHub PAT (repo + codespace)', 'Paste GitHub PAT'),
          onInput: (e) => { state.ghDraft = e.target.value; },
        }),
        el('button', {
          type: 'button',
          className: 'st-btn primary',
          text: state.busy ? t('保存中…', 'Saving…') : t('保存 PAT', 'Save PAT'),
          disabled: state.busy,
          onClick: () => void handleSaveGhPat(),
        }),
        state.rotatingGh
          ? el('button', {
              type: 'button',
              className: 'st-btn',
              text: t('取消', 'Cancel'),
              onClick: () => { state.rotatingGh = false; state.ghDraft = ''; render(); },
            })
          : null,
      ]),
    );
    container.appendChild(
      el('a', {
        className: 'st-link',
        href: GH_TOKEN_URL,
        rel: 'noopener noreferrer',
        text: t('前往 GitHub 创建 PAT ↗', 'Create GitHub PAT ↗'),
      }),
    );
  }

  function renderQuickConnectRepoSection(container) {
    const isCnb = state.selectedBackend !== 'github';
    const credReady = isCnb ? isCnbReady() : isGhReady();
    if (!credReady) return;

    const wrap = el('div', { className: 'st-fold' });
    const body = el('div', { className: 'st-fold-body' });

    if (state.discoverLoading) {
      body.appendChild(el('div', { className: 'st-sub', text: t('正在检测已有私有云桌面仓库…', 'Checking existing CloudDive private repos…') }));
      wrap.appendChild(body);
      container.appendChild(wrap);
      return;
    }

    const cloudRepos = state.repos.filter((r) => r && (r.isCloudDive || /^clouddive-/i.test(String(r.slug || '').split('/').pop() || '')));
    const selectableRepos = cloudRepos.length > 0 ? cloudRepos : state.repos;
    const hasRepos = selectableRepos.length > 0;

    if (hasRepos && state.repoActionMode === 'attach') {
      if (!state.selectedRepo || !selectableRepos.some((r) => r.slug === state.selectedRepo)) {
        state.selectedRepo = String(selectableRepos[0]?.slug || '').trim();
      }
      body.appendChild(
        el('div', { className: 'st-row is-between' }, [
          el('span', { className: 'st-sub', text: t(`检测到 ${selectableRepos.length} 个私有仓，选一个一键接入：`, `Found ${selectableRepos.length} private repo(s) — attach one:`) }),
          el('button', {
            type: 'button',
            className: 'st-link',
            text: t('改用新建私仓', 'Create new instead'),
            disabled: state.busy,
            onClick: () => { state.repoActionMode = 'create'; state.pendingEmptyAttach = null; render(); },
          }),
        ]),
      );
      body.appendChild(
        el('div', { className: 'st-row' }, [
          el('select', {
            className: 'st-select',
            'aria-label': t('选择已有私有仓', 'Select existing private repo'),
            onChange: (e) => { state.selectedRepo = e.target.value; state.pendingEmptyAttach = null; },
          }, selectableRepos.map((r) => el('option', {
            value: r.slug,
            text: `${r.slug}${r.isCloudDive ? ' · CloudDive' : ''}`,
            selected: r.slug === state.selectedRepo,
          }))),
          el('button', {
            type: 'button',
            className: 'st-btn primary',
            text: state.busy ? t('接入中…', 'Attaching…') : t('一键接入', 'Attach'),
            disabled: state.busy,
            onClick: () => void handleAttachExisting(false),
          }),
        ]),
      );

      if (state.pendingEmptyAttach && state.pendingEmptyAttach.slug === state.selectedRepo) {
        body.appendChild(
          el('div', { className: 'st-strip is-warn' }, [
            el('span', { text: state.pendingEmptyAttach.message }),
            el('button', {
              type: 'button',
              className: 'st-btn primary',
              text: t('确认写入模板并接入', 'Confirm & Initialize'),
              disabled: state.busy,
              onClick: () => void handleAttachExisting(true),
            }),
          ]),
        );
      }
    } else {
      const ownerVal = String(state.ownerDraft || state.suggestedOwner || state.owners[0] || '').trim();
      body.appendChild(
        el('div', { className: 'st-row is-between' }, [
          el('span', { className: 'st-sub', text: isCnb ? t('一键创建私有云桌面仓库（自动生成加密密钥）：', 'Create a private cloud desktop repo (auto-generates keys):') : t('一键创建私有 Codespaces 仓库（自动生成加密密钥）：', 'Create a private Codespaces repo (auto-generates keys):') }),
          hasRepos
            ? el('button', {
                type: 'button',
                className: 'st-link',
                text: t(`接入已有仓 (${selectableRepos.length})`, `Attach existing (${selectableRepos.length})`),
                disabled: state.busy,
                onClick: () => { state.repoActionMode = 'attach'; render(); },
              })
            : null,
        ]),
      );

      const ownerControl = state.owners.length > 0
        ? el('select', {
            className: 'st-select',
            'aria-label': t('所属组织或账号', 'Owner or Organization'),
            onChange: (e) => { state.ownerDraft = e.target.value; },
          }, state.owners.map((ow) => el('option', { value: ow, text: ow, selected: ow === ownerVal })))
        : el('input', {
            type: 'text',
            className: 'st-input',
            value: ownerVal,
            placeholder: isCnb ? t('输入 CNB 组织路径（如 my-org）', 'Enter CNB org slug') : t('GitHub 用户名或组织', 'GitHub user or org'),
            onInput: (e) => { state.ownerDraft = e.target.value; },
          });

      body.appendChild(
        el('div', { className: 'st-row' }, [
          ownerControl,
          el('button', {
            type: 'button',
            className: 'st-btn primary',
            text: state.busy ? t('创建中…', 'Creating…') : t('一键新建私有仓', 'Create Private Repo'),
            disabled: state.busy,
            onClick: () => void handleCreatePrivateRepo(),
          }),
        ]),
      );
    }

    wrap.appendChild(body);
    container.appendChild(wrap);
  }

  function render() {
    const titleEl = document.getElementById('entry-title');
    const subEl = document.getElementById('entry-sub');
    const statusEl = document.getElementById('entry-status');
    const bodyEl = document.getElementById('settings-body');
    if (!bodyEl) return;
    bodyEl.textContent = '';

    document.documentElement.lang = state.zh ? 'zh-CN' : 'en';

    if (state.loading) {
      if (titleEl) titleEl.textContent = t('正在读取 CloudDive 连接状态…', 'Checking CloudDive status…');
      if (subEl) subEl.textContent = t('请稍候…', 'Loading…');
      if (statusEl) {
        statusEl.className = 'st-pill';
        statusEl.textContent = t('检测中', 'Loading');
      }
      renderFeedback();
      return;
    }

    const count = state.profiles.length;
    if (count > 0) {
      const defProf = state.profiles.find((p) => p.id === state.defaultProfileId) || state.profiles[0];
      const defLabel = defProf?.label || defProf?.id || 'CloudDive';
      const defBackendLabel = defProf?.backend === 'github' ? 'GitHub' : 'CNB';
      if (titleEl) titleEl.textContent = t(`已连接云桌面 · ${defLabel}`, `Connected · ${defLabel}`);
      if (subEl) {
        subEl.textContent = t(
          `默认主机：${defBackendLabel} (${defProf?.repo || ''})。点上方「使用」按钮打开「CloudDive 控制台」可管理多云主机、帧率与 AI / 语音模型。`,
          `Default: ${defBackendLabel} (${defProf?.repo || ''}). Click "Use" above to open CloudDive Console for multi-host, FPS, and AI / Voice settings.`,
        );
      }
      if (statusEl) {
        statusEl.className = 'st-pill is-ok';
        statusEl.textContent = t(`已配置 ${count} 台`, `${count} host(s)`);
      }

      const credBadges = [];
      if (isCnbReady()) credBadges.push(t('CNB 已连接', 'CNB ready'));
      if (isGhCliAvailable()) credBadges.push(t(`GitHub 已复用本机登录${state.ghLogin ? ` (@${state.ghLogin})` : ''}`, `GitHub local gh${state.ghLogin ? ` (@${state.ghLogin})` : ''}`));
      else if (isGhPatSaved()) credBadges.push(t('GitHub PAT 已保存', 'GitHub PAT saved'));

      bodyEl.appendChild(
        el('div', { className: 'st-row is-between' }, [
          el('span', { className: 'st-sub', text: credBadges.join(' · ') || t('凭证状态已就绪', 'Credentials ready') }),
          el('button', {
            type: 'button',
            className: 'st-link',
            text: state.showConfigInOverview ? t('收起基础连接', 'Hide credentials') : t('切换平台 / 更换令牌', 'Platform / Token'),
            onClick: () => { state.showConfigInOverview = !state.showConfigInOverview; render(); },
          }),
        ]),
      );

      if (state.showConfigInOverview) {
        const extra = el('div', { className: 'st-fold-body' });
        renderPlatformSection(extra);
        renderCredentialsSection(extra);
        bodyEl.appendChild(el('div', { className: 'st-fold' }, [extra]));
      }
      renderAdvancedLocaleSection(bodyEl);
      renderFeedback();
      return;
    }

    // 0-profile onboarding directly in Details "Configure" section
    const readyNow = state.selectedBackend === 'github' ? isGhReady() : isCnbReady();
    if (titleEl) titleEl.textContent = t('基础连接配置', 'Quick Connection Setup');
    if (subEl) {
      subEl.textContent = t(
        '选好平台并连接后即可随时打开云桌面；更多多主机与模型管理请点上方「使用」打开「CloudDive 控制台」。',
        'Pick a platform and connect once to start using your cloud desktop. Click "Use" above for CloudDive Console.',
      );
    }
    if (statusEl) {
      statusEl.className = `st-pill${readyNow ? ' is-ok' : ' is-warn'}`;
      statusEl.textContent = readyNow
        ? (state.selectedBackend === 'github' ? t('GitHub 已就绪', 'GitHub Ready') : t('CNB 已就绪', 'CNB Ready'))
        : t('待连接', 'Setup needed');
    }

    const setupWrap = el('div', { className: 'st-fold-body', style: 'margin-top:0' });
    renderPlatformSection(setupWrap);
    renderCredentialsSection(setupWrap);
    renderQuickConnectRepoSection(setupWrap);
    setupWrap.appendChild(
      el('div', {
        className: 'st-foot',
        text: t('提示：配置完成后点右上角 🌐 或上方「使用」按钮即可随时打开「CloudDive 云桌面 / 控制台」。', 'Tip: Once connected, click top-right 🌐 or "Use" above to open CloudDive Desktop or Console.'),
      }),
    );
    bodyEl.appendChild(setupWrap);
    renderFeedback();
  }

  function renderAdvancedLocaleSection(container) {
    const langOpts = [
      { value: 'auto', label: t('自动（跟随区域/后端）', 'Auto (follow region / backend)') },
      { value: 'zh_CN.UTF-8', label: 'zh_CN.UTF-8 (简体中文)' },
      { value: 'zh_TW.UTF-8', label: 'zh_TW.UTF-8 (繁體中文)' },
      { value: 'en_US.UTF-8', label: 'en_US.UTF-8 (English)' },
      { value: 'ja_JP.UTF-8', label: 'ja_JP.UTF-8 (日本語)' },
      { value: 'ko_KR.UTF-8', label: 'ko_KR.UTF-8 (한국어)' },
      { value: 'fr_FR.UTF-8', label: 'fr_FR.UTF-8 (Français)' },
      { value: 'de_DE.UTF-8', label: 'de_DE.UTF-8 (Deutsch)' },
      { value: 'es_ES.UTF-8', label: 'es_ES.UTF-8 (Español)' },
    ];
    const langSelect = el(
      'select',
      {
        className: 'st-select',
        value: state.remoteLang,
        disabled: state.busy,
        onChange: (e) => { state.remoteLang = e.target.value; },
      },
      langOpts.map((o) =>
        el('option', { value: o.value, selected: state.remoteLang === o.value, text: o.label }),
      ),
    );
    const tzInput = el('input', {
      type: 'text',
      className: 'st-input',
      value: state.remoteTz,
      disabled: state.busy,
      placeholder: t('时区，如 auto / Asia/Shanghai / Asia/Tokyo / UTC', 'Timezone, e.g. auto / UTC / Asia/Tokyo'),
      onInput: (e) => { state.remoteTz = e.target.value; },
    });
    const fold = el('details', { className: 'st-fold' }, [
      el('summary', { text: t('▸ 高级设置：远程系统语言与时区（可选）', '▸ Advanced: Remote OS language & timezone (optional)') }),
      el('div', { className: 'st-fold-body' }, [
        el('div', { className: 'st-sub', text: t('自定义云端 Linux 与 Chrome 语言/时区；已开机时可一键平滑同步。', 'Customize remote Linux & Chrome locale/timezone, or hot-sync to a running host.') }),
        el('div', { className: 'st-row' }, [langSelect, tzInput]),
        el('div', { className: 'st-row' }, [
          el('button', {
            type: 'button',
            className: 'st-btn mini',
            disabled: state.busy,
            text: t('保存偏好', 'Save Preference'),
            onClick: () => void handleSaveRemoteLocale(false),
          }),
          el('button', {
            type: 'button',
            className: 'st-btn primary mini',
            disabled: state.busy,
            text: t('保存并同步到运行中云桌面', 'Save & Sync Running Desktop'),
            onClick: () => void handleSaveRemoteLocale(true),
          }),
        ]),
      ]),
    ]);
    container.appendChild(fold);
  }

  async function handleSaveRemoteLocale(syncRunning) {
    const lang = String(state.remoteLang || 'auto').trim() || 'auto';
    const tz = String(state.remoteTz || 'auto').trim() || 'auto';
    state.busy = true;
    setFeedback('');
    render();
    try {
      await rpc.rpcCall('ui/update_preferences', {
        default_remote_lang: lang,
        default_remote_tz: tz,
      }, 10000);
      if (syncRunning) {
        await rpc.rpcCall('ui/set_locale', {
          lang,
          tz,
          applyToDesktop: true,
        }, 90000);
        setFeedback(t(`已同步远程语言 (${lang}) 与时区 (${tz})，桌面已平滑刷新。`, `Synced remote locale (${lang}) and timezone (${tz}).`), 'ok');
      } else {
        setFeedback(t(`已保存默认远程语言 (${lang}) 与时区 (${tz})。`, `Saved default remote locale (${lang}) and timezone (${tz}).`), 'ok');
      }
      rpc.postMessage({ type: 'settings-changed' });
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function discoverBackendRepos({ force = false } = {}) {
    const backend = state.selectedBackend === 'github' ? 'github' : 'cnb';
    const credReady = backend === 'github' ? isGhReady() : isCnbReady();
    if (!credReady) return;
    if (state.discoverLoading || (!force && (state.repos.length > 0 || state.owners.length > 0))) return;
    state.discoverLoading = true;
    render();
    try {
      const [ownerRes, repoRes] = await Promise.all([
        rpc.rpcCall('ui/discover_owner', { backend }, 15000).catch(() => null),
        rpc.rpcCall('ui/discover_account_repos', { backend }, 25000).catch(() => null),
      ]);
      const owners = [];
      for (const src of [ownerRes?.owners, repoRes?.owners]) {
        if (Array.isArray(src)) {
          for (const ow of src) {
            const clean = String(ow || '').trim();
            if (clean && !owners.includes(clean)) owners.push(clean);
          }
        }
      }
      const suggested = String(ownerRes?.suggestedOwner || repoRes?.suggestedOwner || ownerRes?.login || owners[0] || '').trim();
      if (suggested && !owners.includes(suggested)) owners.unshift(suggested);
      if (backend === 'github' && (ownerRes?.login || repoRes?.account?.login)) {
        state.ghLogin = String(ownerRes?.login || repoRes?.account?.login || '').trim();
      }
      state.owners = owners;
      state.suggestedOwner = suggested;
      if (!state.ownerDraft && suggested) state.ownerDraft = suggested;
      state.repos = Array.isArray(repoRes?.repos) ? repoRes.repos : [];
      state.repoActionMode = state.repos.length > 0 ? 'attach' : 'create';
      if (state.repos.length > 0) {
        const pick = state.repos.find((r) => r.isCloudDive && !r.alreadyBoundProfileId) || state.repos[0];
        state.selectedRepo = String(pick?.slug || '').trim();
      }
    } catch {} finally {
      state.discoverLoading = false;
      render();
    }
  }

  async function handleSwitchBackend(nextBackend) {
    const clean = nextBackend === 'github' ? 'github' : 'cnb';
    state.backendTouched = true;
    state.selectedBackend = clean;
    state.confirmClearBackend = '';
    state.owners = [];
    state.suggestedOwner = '';
    state.ownerDraft = '';
    state.repos = [];
    state.selectedRepo = '';
    state.pendingEmptyAttach = null;
    setFeedback('');
    render();
    try {
      await rpc.rpcCall('ui/update_preferences', { default_backend: clean }, 12000);
      state.defaultBackend = clean;
    } catch {}
    await discoverBackendRepos({ force: true });
  }

  async function handleClearToken(backend) {
    const clean = backend === 'github' ? 'github' : 'cnb';
    state.busy = true;
    setFeedback('');
    render();
    try {
      const res = clean === 'cnb'
        ? await shared.deleteSecretPair('cnb_token', 'cnb_git_token', { isZh: state.zh })
        : await shared.deleteSecretPair('github_token', 'github_sync_pat', { isZh: state.zh });
      state.confirmClearBackend = '';
      state.rotatingCnb = false;
      state.rotatingGh = false;
      state.cnbDraft = '';
      state.ghDraft = '';
      state.secrets = (await shared.fetchSecretsStatus().catch(() => null)) || state.secrets;
      state.owners = [];
      state.suggestedOwner = '';
      state.ownerDraft = '';
      state.repos = [];
      state.selectedRepo = '';
      state.pendingEmptyAttach = null;
      if (clean === 'github' && !isGhCliAvailable()) {
        state.ghLogin = '';
      }
      rpc.postMessage({ type: 'settings-changed' });
      if (!res.ok) {
        throw new Error(res.error || (clean === 'cnb' ? t('清除 CNB 令牌失败', 'Failed to clear CNB token') : t('清除 GitHub PAT 失败', 'Failed to clear GitHub PAT')));
      }
      setFeedback(
        clean === 'cnb'
          ? t('CNB 访问令牌已清除，可重新粘贴或切换平台。', 'CNB token cleared. You can paste a new token or switch platforms.')
          : t('GitHub 备用 PAT 已清除。', 'GitHub fallback PAT cleared.'),
        'ok',
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function handleSaveCnbToken() {
    const val = String(state.cnbDraft || '').trim();
    if (!val) {
      setFeedback(t('请先粘贴 CNB 访问令牌', 'Please paste your CNB token first'), 'err');
      return;
    }
    state.busy = true;
    setFeedback('');
    render();
    try {
      const res = await shared.saveSecretPair('cnb_token', 'cnb_git_token', val, { isZh: state.zh });
      if (!res.ok) throw new Error(res.error || t('保存 CNB 令牌失败', 'Failed to save CNB token'));
      state.cnbDraft = '';
      state.rotatingCnb = false;
      state.secrets = (await shared.fetchSecretsStatus().catch(() => null)) || state.secrets;
      await rpc.rpcCall('ui/update_preferences', { default_backend: 'cnb' }, 10000).catch(() => {});
      rpc.postMessage({ type: 'settings-changed' });
      setFeedback(t('CNB 令牌已安全保存，正在检测可用私有仓…', 'CNB token saved! Scanning private repos…'), 'ok');
      await discoverBackendRepos({ force: true });
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function handleSaveGhPat() {
    const val = String(state.ghDraft || '').trim();
    if (!val) {
      setFeedback(t('请先粘贴 GitHub PAT', 'Please paste your GitHub PAT first'), 'err');
      return;
    }
    state.busy = true;
    setFeedback('');
    render();
    try {
      const res = await shared.saveSecretPair('github_token', 'github_sync_pat', val, { isZh: state.zh });
      if (!res.ok) throw new Error(res.error || t('保存 GitHub PAT 失败', 'Failed to save GitHub PAT'));
      state.ghDraft = '';
      state.rotatingGh = false;
      state.secrets = (await shared.fetchSecretsStatus().catch(() => null)) || state.secrets;
      await rpc.rpcCall('ui/update_preferences', { default_backend: 'github' }, 10000).catch(() => {});
      rpc.postMessage({ type: 'settings-changed' });
      setFeedback(t('GitHub PAT 已安全保存，正在检测可用私有仓…', 'GitHub PAT saved! Scanning private repos…'), 'ok');
      await discoverBackendRepos({ force: true });
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function handleAttachExisting(confirmInitEmpty = false) {
    const slug = String(state.selectedRepo || '').trim();
    if (!slug || !slug.includes('/')) {
      setFeedback(t('请选择一个私有仓库', 'Please pick a private repository'), 'err');
      return;
    }
    state.busy = true;
    setFeedback('');
    render();
    try {
      if (confirmInitEmpty) {
        await shared.ensureInitSecretsReady({ isZh: state.zh });
      }
      const backend = state.selectedBackend === 'github' ? 'github' : 'cnb';
      const label = t('主力云桌面', 'Cloud Host');
      const profileId = shared.deriveRepoProfileId(backend, slug, state.profiles.map((p) => p.id));
      const res = await rpc.rpcCall('ui/attach_existing_repo', {
        backend,
        repo: slug,
        profileId,
        label,
        setDefault: true,
        ...(confirmInitEmpty ? { confirmInitEmpty: true } : {}),
      }, 60000);
      if (res?.needsInitConfirm) {
        state.pendingEmptyAttach = {
          slug,
          message: res.message || t('该私有仓尚未初始化 CloudDive 模板，确认后将写入模板并同步口令。', 'This private repo is empty. Confirm to write CloudDive templates.'),
        };
        render();
        return;
      }
      if (res?.ok === false) throw new Error(res.message || res.error || t('接入失败', 'Attach failed'));
      state.pendingEmptyAttach = null;
      rpc.postMessage({ type: 'settings-changed' });
      setFeedback(t(`已连接「${label}」（${slug}），现在可随时打开云桌面！`, `Connected "${label}" (${slug}). Ready to launch!`), 'ok');
      await loadState({ quiet: true });
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function handleCreatePrivateRepo() {
    const owner = String(state.ownerDraft || state.suggestedOwner || state.owners[0] || '').trim().replace(/^\/+|\/+$/g, '');
    if (!owner) {
      setFeedback(t('请先选择或填写所属组织 / 用户名', 'Please select or enter an org / owner first'), 'err');
      return;
    }
    state.busy = true;
    setFeedback('');
    render();
    try {
      await shared.ensureInitSecretsReady({ isZh: state.zh });
      const backend = state.selectedBackend === 'github' ? 'github' : 'cnb';
      const repoName = shared.generateTimestampRepoName();
      const slug = `${owner}/${repoName}`;
      const label = t('主力云桌面', 'Cloud Host');
      const profileId = shared.deriveRepoProfileId(backend, slug, state.profiles.map((p) => p.id));
      await rpc.rpcCall('ui/init_repo', {
        backend,
        owner,
        repoName,
        repo: slug,
        profileId,
        label,
        cpus: 4,
        resolution: '1920x1080',
        setDefault: true,
      }, 120000);
      rpc.postMessage({ type: 'settings-changed' });
      setFeedback(t(`已创建私有仓 ${slug}，现在可随时打开云桌面！`, `Created private repo ${slug}. Ready to launch!`), 'ok');
      await loadState({ quiet: true });
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function loadState({ quiet = false } = {}) {
    if (!quiet) {
      state.loading = true;
      render();
    }
    try {
      const [sec, kvRes, statusRes] = await Promise.all([
        shared.fetchSecretsStatus().catch(() => null),
        fetch('/kv', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        rpc.rpcCall('ui/list_statuses', {}, 12000).catch(() => null),
      ]);
      if (sec) state.secrets = sec;
      const activeCredReady = state.selectedBackend === 'github' ? isGhReady() : isCnbReady();
      if (!activeCredReady) {
        state.owners = [];
        state.suggestedOwner = '';
        state.ownerDraft = '';
        state.repos = [];
        state.selectedRepo = '';
        state.pendingEmptyAttach = null;
        if (state.selectedBackend === 'github' && !isGhCliAvailable()) state.ghLogin = '';
      }
      const profiles = Array.isArray(statusRes?.profiles)
        ? statusRes.profiles
        : Array.isArray(kvRes?.profiles)
          ? kvRes.profiles
          : [];
      state.profiles = profiles;
      state.defaultProfileId = statusRes?.defaultProfileId || kvRes?.defaultProfileId || profiles[0]?.id || '';
      state.defaultBackend = statusRes?.defaultBackend || kvRes?.default_backend || 'cnb';
      state.remoteLang = statusRes?.defaultRemoteLang || kvRes?.default_remote_lang || 'auto';
      state.remoteTz = statusRes?.defaultRemoteTz || kvRes?.default_remote_tz || 'auto';
      if (statusRes?.backends?.github?.login) {
        state.ghLogin = String(statusRes.backends.github.login).trim();
      }
      if (!state.backendTouched) {
        state.selectedBackend = state.defaultBackend === 'github' ? 'github' : 'cnb';
      }
    } catch {} finally {
      state.loading = false;
      render();
    }
    if (state.profiles.length === 0) {
      void discoverBackendRepos();
    }
  }

  async function init() {
    try {
      const ctxRes = await fetch('/app-context');
      if (ctxRes.ok) {
        const ctx = await ctxRes.json();
        if (ctx?.locale && !/^zh\b/i.test(ctx.locale)) state.zh = false;
      }
    } catch {}
    await loadState();
  }

  void init();
})();
