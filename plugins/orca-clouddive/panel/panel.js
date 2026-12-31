/* CloudDive Cindy Plugin Right-Side Quick Config & Multi-Host Control Panel v0.6.1
 * Strict CSP & Security:
 *   - External script only; zero inline scripts/handlers; DOM-only rendering (textContent / createElement).
 *   - Zero external viewer links (only whitelisted CNB/GitHub token console links).
 *   - Automatically adapts to Cindy Light/Dark theme + optional user override (auto/light/dark).
 */
(function () {
  'use strict';

  const shared = window.CloudDiveUiShared;
  if (!shared) return;

  const MAX_NAME_LEN = 10;
  const MAX_CONCURRENT_HOSTS = 3;
  const PRESET_RESOLUTIONS = ['1920x1080', '1280x800', '1440x900', '1600x900', '1920x1200', '2560x1440'];
  const CPU_PRESETS = [2, 4, 8, 16];
  const CNB_TOKEN_URL = 'https://cnb.cool/profile/token';
  const GH_TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive';

  const AI_PROVIDER_CATALOG = [
    { id: 'qwen', label: '通义千问 (DashScope)', defaultModel: 'qwen-plus', defaultVision: 'qwen-vl-max', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    { id: 'deepseek', label: 'DeepSeek', defaultModel: 'deepseek-chat', defaultVision: '', baseUrl: 'https://api.deepseek.com/v1' },
    { id: 'ark', label: '火山方舟 (豆包 / Ark)', defaultModel: '', defaultVision: '', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
    { id: 'zhipu', label: '智谱 GLM', defaultModel: 'glm-4.5', defaultVision: 'glm-4v-plus', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
    { id: 'openai', label: 'OpenAI', defaultModel: 'gpt-4o-mini', defaultVision: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
    { id: 'gemini', label: 'Google Gemini', defaultModel: 'gemini-2.5-flash', defaultVision: 'gemini-2.5-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    { id: 'openrouter', label: 'OpenRouter', defaultModel: 'openai/gpt-4o-mini', defaultVision: 'openai/gpt-4o-mini', baseUrl: 'https://openrouter.ai/api/v1' },
    { id: 'custom', label: '自定义提供商 (OpenAI 兼容)', defaultModel: '', defaultVision: '', baseUrl: '' },
  ];

  const VOICE_CATALOG = [
    { id: 'qwen', label: '千问 Qwen-Omni', region: '国内直连 · 推荐', model: 'qwen-omni-turbo-realtime', voices: ['Chelsie', 'Cherry', 'Ethan', 'Serena'] },
    { id: 'glm', label: '智谱 GLM-Realtime', region: '国内直连', model: 'glm-realtime', voices: ['tongtong', 'xiaochen', 'chuichui', 'xiaoyun'] },
    { id: 'gemini', label: 'Gemini Live', region: '视觉+语音', model: 'gemini-4-live', voices: ['Aoede', 'Puck', 'Charon', 'Kore', 'Fenrir'] },
    { id: 'openai', label: 'OpenAI Realtime', region: '海外线路', model: 'gpt-realtime', voices: ['alloy', 'verse', 'marin', 'cedar'] },
    { id: 'custom', label: '自定义 Realtime WS', region: '任意 wss:// 提供商', model: 'gpt-realtime', voices: ['alloy', 'echo', 'shimmer', 'Aoede'] },
  ];

  const SCENARIO_TEMPLATES = [
    {
      id: 'site-login-organize',
      icon: '🔐',
      titleZh: '扫码接管办业务',
      titleEn: 'Login & Extract',
      descZh: '登录后台整理数据，遇验证码自动交接',
      descEn: 'Sign into web portals with seamless takeover',
      promptZh: '打开 CloudDive 云桌面，在云端浏览器打开我接下来发给你的网站后台；遇到登录、扫码或验证码时自动暂停并移交画面给我操作，我交还控制权后帮我把页面里的核心数据整理成清单或表格。',
      promptEn: 'Launch my CloudDive cloud desktop and open the web portal I share next. Pause and hand over the screen whenever login, QR scan, or CAPTCHA is needed; once I return control, extract and organize the key data into a clean summary.',
    },
    {
      id: 'deep-web-research',
      icon: '🔎',
      titleZh: '跨站深度调研',
      titleEn: 'Web Research',
      descZh: '真实浏览器多站查阅，汇总带图简报',
      descEn: 'Browse multiple sites & compile a brief',
      promptZh: '用 CloudDive 云端浏览器针对我接下来给的主题做跨站点调研：打开多个来源翻页检索、核对一手页面内容并保留关键截图，最后汇总成带链接来源的结构化简报。',
      promptEn: 'Use the CloudDive cloud browser to research the topic I give next across multiple websites: browse primary pages, capture key screenshots, and compile a structured brief with source links.',
    },
    {
      id: 'sandbox-run-repo',
      icon: '🧪',
      titleZh: '沙盒跑开源项目',
      titleEn: 'Sandbox Repo',
      descZh: '隔离 Linux 跑代码测试，不污染本机',
      descEn: 'Clone & test repos in isolated Linux',
      promptZh: '在 CloudDive 云端 Linux 沙盒里拉取我接下来提供的开源仓库，安装依赖并运行测试或本地预览服务（不污染我的本机环境），把运行结果和遇到的问题汇报给我。',
      promptEn: 'In my isolated CloudDive Linux sandbox, clone the open-source repository I share next, install dependencies, and run its tests or local preview without touching my local machine, then report the results.',
    },
    {
      id: 'web-change-watch',
      icon: '📡',
      titleZh: '网页动态巡检',
      titleEn: 'Page Watch',
      descZh: '核对目标网页公告、价格与最新变化',
      descEn: 'Check target pages for new changes',
      promptZh: '用 CloudDive 云端浏览器打开我关注的网页，检查页面最新动态、价格或公告变化，并对比列出本次发现的重点更新；若没有变化直接简短告知。',
      promptEn: 'Open my target webpage in the CloudDive cloud browser, check for new announcements, pricing, or content updates, and summarize only what changed.',
    },
  ];

  async function copyTextToClipboard(text) {
    const clean = String(text || '');
    if (!clean) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(clean);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = clean;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    pc: [
      ['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' }],
      ['path', { d: 'M8 20h8' }],
      ['path', { d: 'M12 16v4' }],
    ],
    plus: [
      ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
      ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
    ],
    pencil: [
      ['path', { d: 'M12 20h9' }],
      ['path', { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z' }],
    ],
    save: [
      ['path', { d: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z' }],
      ['polyline', { points: '17 21 17 13 7 13 7 21' }],
      ['polyline', { points: '7 3 7 8 15 8' }],
    ],
    history: [
      ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
      ['path', { d: 'M3 3v5h5' }],
      ['path', { d: 'M12 7v5l3 2' }],
    ],
    shield: [
      ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
      ['path', { d: 'm9 12 2 2 4-4' }],
    ],
    star: [
      ['polygon', { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' }],
    ],
    restart: [
      ['path', { d: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }],
      ['path', { d: 'M3 3v5h5' }],
    ],
    refresh: [
      ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }],
      ['polyline', { points: '21 3 21 9 15 9' }],
    ],
    trash: [
      ['polyline', { points: '3 6 5 6 21 6' }],
      ['path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }],
      ['path', { d: 'M10 11v6' }],
      ['path', { d: 'M14 11v6' }],
    ],
  };

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'value' || k === 'readOnly') {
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

  function svgIcon(name, size = 18) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const [tag, attrs] of ICONS[name] || []) {
      const child = document.createElementNS(SVG_NS, tag);
      for (const [ak, av] of Object.entries(attrs)) child.setAttribute(ak, av);
      svg.appendChild(child);
    }
    return svg;
  }

  function computeAutoFps(cpus, resolution) {
    const c = Math.max(1, Number(cpus) || 4);
    const m = /^(\d{3,4})x(\d{3,4})$/i.exec(String(resolution || '1920x1080').trim());
    const w = m ? Number(m[1]) : 1920;
    const h = m ? Number(m[2]) : 1080;
    if (w * h > 1920 * 1080) return c >= 8 ? 30 : 20;
    if (c >= 16) return 60;
    if (c >= 4) return 30;
    return 20;
  }

  function effectiveFpsFor(p) {
    if (!p) return 30;
    const mode = String(p.fpsMode || 'auto').toLowerCase();
    if (mode === '20' || mode === '30' || mode === '60') return Number(mode);
    return computeAutoFps(p.cpus, p.resolution);
  }

  function clampChars(str, maxLen = MAX_NAME_LEN) {
    return [...String(str || '').replace(/[\r\n\t]+/g, ' ')].slice(0, maxLen).join('');
  }

  function splitRepoSlug(rawSlug) {
    const clean = String(rawSlug || '').trim().replace(/^\/+|\/+$/g, '');
    if (!clean) return { owner: '', leaf: '', slug: '' };
    const parts = clean.split('/').filter(Boolean);
    if (parts.length <= 1) return { owner: '', leaf: parts[0] || '', slug: clean };
    const leaf = parts.pop() || '';
    return { owner: parts.join('/'), leaf, slug: clean };
  }

  function isCloudDivePrefixedLeaf(leaf) {
    return /^clouddive-/i.test(String(leaf || '').trim());
  }

  function stripCloudDivePrefix(name) {
    return String(name || '').trim().replace(/^clouddive[-_]+/i, '');
  }

  function suggestHostNameFromLeaf(leaf) {
    const cleanLeaf = String(leaf || '').trim();
    if (!cleanLeaf) return '';
    let base = stripCloudDivePrefix(cleanLeaf);
    if (!base) base = cleanLeaf;
    const tsMatch = /^20\d{2}(\d{4}-\d{4})$/.exec(base);
    if (tsMatch) base = tsMatch[1];
    if ([...base].length > MAX_NAME_LEN && /^(cindy|orca)[-_]+/i.test(base)) {
      base = base.replace(/^(cindy|orca)[-_]+/i, '');
    }
    return clampChars(base || cleanLeaf, MAX_NAME_LEN);
  }

  function generateDefaultSuffix() {
    return stripCloudDivePrefix(shared.generateTimestampRepoName()) || String(Date.now()).slice(-6);
  }

  function resolveCreateRepoLeaf() {
    const raw = String(state.newRepoLeaf || '').trim().replace(/^\/+|\/+$/g, '');
    if (!raw) return '';
    if (state.newRepoUsePrefix) {
      const suffix = stripCloudDivePrefix(raw);
      return suffix ? `clouddive-${suffix}` : '';
    }
    return raw;
  }

  function collectRepoNamespaces() {
    const map = new Map();
    const ensure = (ow) => {
      if (!ow) return null;
      if (!map.has(ow)) map.set(ow, { owner: ow, total: 0, prefixed: 0, cloudDive: 0 });
      return map.get(ow);
    };
    for (const ow of state.discoveredOwners || []) {
      ensure(String(ow || '').trim());
    }
    for (const r of state.discoveredRepos || []) {
      const slug = String(r.slug || r.repo || r.fullName || r.path || '').trim();
      const { owner, leaf } = splitRepoSlug(slug);
      const entry = ensure(owner);
      if (!entry) continue;
      entry.total += 1;
      if (isCloudDivePrefixedLeaf(leaf)) entry.prefixed += 1;
      if (r.isCloudDive) entry.cloudDive += 1;
    }
    return [...map.values()].sort((a, b) => {
      if (b.prefixed !== a.prefixed) return b.prefixed - a.prefixed;
      if (b.cloudDive !== a.cloudDive) return b.cloudDive - a.cloudDive;
      if (b.total !== a.total) return b.total - a.total;
      return a.owner.localeCompare(b.owner);
    });
  }

  const state = {
    locale: 'zh-CN',
    loading: true,
    busy: false,
    wakingProfileId: '',
    tab: 'control', // control | connect | models | prefs
    panelTheme: 'auto', // auto | light | dark
    hostDark: false,
    statusbarAutoDot: true,
    autoOverlay: true,
    hybridEmbeddedChat: 'visible',
    profileStrategy: 'default',
    defaultResolution: '1920x1080',
    defaultCpus: 4,
    defaultBackend: 'cnb',
    defaultProfileId: '',
    boundDesktopProfileId: '',
    maxConcurrentHosts: MAX_CONCURRENT_HOSTS,
    profiles: [],
    activeProfileId: '',
    showRunningAlert: false,
    renaming: false,
    renameDraft: '',
    openBannerProfileId: '',
    drawer: '', // '' | 'archives' | 'doctor'
    archivesData: null,
    doctorData: null,
    // Connect tab state
    secrets: {},
    ghLogin: '',
    connectBackend: 'cnb',
    connectBackendTouched: false,
    rotatingToken: false,
    tokenDraft: '',
    repoMode: 'attach', // attach | create
    scenariosOpen: true,
    discoveredAccount: '',
    discoveredOwner: '',
    discoveredOwners: [],
    needsOrgCreation: false,
    discoveredRepos: [],
    discoverLoading: false,
    selectedOwnerFilter: '', // '' -> auto-pick top namespace | '__all__' -> all namespaces | '<owner>'
    onlyCloudDivePrefix: true,
    repoSearch: '',
    manualAttachRepo: false,
    selectedRepo: '',
    newMachineName: '',
    newMachineNameEdited: false,
    newRepoOwner: '',
    manualOwnerInput: false,
    newRepoUsePrefix: true,
    newRepoLeaf: stripCloudDivePrefix(shared.generateTimestampRepoName()),
    newSetDefault: false,
    // Models tab state
    modelsData: null,
    modelsLoading: false,
    showAddChatForm: false,
    chatDraft: {
      provider: 'qwen',
      label: '通义千问',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      visionModel: 'qwen-vl-max',
      apiKey: '',
    },
    chatTestResult: null,
    chatDiscoveredModels: [],
    testingChatId: '',
    voiceDraft: {
      enabled: false,
      provider: 'qwen',
      label: '千问 Qwen-Omni',
      model: 'qwen-omni-turbo-realtime',
      voice: 'Chelsie',
      wsUrl: '',
      reuseChatKey: true,
      apiKey: '',
    },
    voiceTestResult: null,
    testingVoice: false,
    toast: null, // { text, tone: 'info'|'ok'|'err' }
  };

  function isZh() {
    return /^zh\b/i.test(state.locale);
  }
  function t(zh, en) {
    return isZh() ? zh : en;
  }
  function isOrca() {
    return Boolean(typeof shared.isOrcaHost === 'function' && shared.isOrcaHost());
  }
  function hostName() {
    return isOrca() ? 'Orca' : 'Cindy';
  }

  let toastTimer = null;
  function showToast(text, tone = 'info', durationMs = 4500) {
    state.toast = text ? { text: String(text), tone } : null;
    if (toastTimer) clearTimeout(toastTimer);
    renderToast();
    if (text && durationMs > 0) {
      toastTimer = setTimeout(() => {
        state.toast = null;
        renderToast();
      }, durationMs);
    }
  }

  const rpc = shared.createRpcClient({
    prefix: 'panel',
    isZh,
    onBroadcast(msg) {
      if (msg?.type === 'settings-changed' || msg?.type === 'vault-scopes-changed') {
        void refreshAll({ quiet: true });
      }
    },
  });

  function getActiveProfile() {
    if (!state.profiles.length) return null;
    return state.profiles.find((p) => p.id === state.activeProfileId) ||
      state.profiles.find((p) => p.id === state.defaultProfileId) ||
      state.profiles[0];
  }

  function isProfileOnline(p) {
    return Boolean(p && ((p.runningCount || 0) > 0 || p.running === true));
  }

  function isSecretSaved(key) {
    const entry = state.secrets?.[key];
    if (typeof entry === 'boolean') return entry;
    return Boolean(entry && (entry.saved || entry.hostAvailable));
  }

  function isGhCliReady() {
    const entry = state.secrets?.github_token;
    return Boolean(entry && typeof entry === 'object' && entry.hostAvailable);
  }

  function isGhPatSaved() {
    const entry = state.secrets?.github_token;
    return Boolean(entry === true || (entry && typeof entry === 'object' && entry.saved));
  }

  function isCnbAnySaved() {
    return Boolean(isSecretSaved('cnb_token') || isSecretSaved('cnb_git_token'));
  }

  function applyTheme(mode = state.panelTheme) {
    const m = mode === 'light' || mode === 'dark' ? mode : 'auto';
    state.panelTheme = m;
    if (m === 'light' || m === 'dark') {
      document.documentElement.dataset.theme = m;
    } else {
      delete document.documentElement.dataset.theme;
    }
    const effectiveDark = m === 'dark' || (m === 'auto' && (state.hostDark || window.matchMedia?.('(prefers-color-scheme: dark)')?.matches));
    const btn = document.getElementById('btn-quick-theme');
    if (btn) {
      btn.textContent = effectiveDark ? '☀' : '☾';
      btn.title = effectiveDark ? t('切换为浅色主题', 'Switch to Light') : t('切换为深色主题', 'Switch to Dark');
    }
  }

  // ---- Top Strip & Toast ----
  function renderTopStrip() {
    const onlineBtn = document.getElementById('btn-online-summary');
    const topHint = document.getElementById('top-hint');
    const refBtn = document.getElementById('btn-top-refresh');
    if (refBtn) refBtn.disabled = Boolean(state.loading || state.busy);
    const onlineList = state.profiles.filter(isProfileOnline);
    const cap = state.maxConcurrentHosts || MAX_CONCURRENT_HOSTS;
    const atCap = onlineList.length >= cap;
    if (!state.profiles.length) {
      onlineBtn.hidden = true;
      topHint.textContent = t('首次 3 步快速连接', '3-step quick setup');
    } else if (onlineList.length >= 2) {
      onlineBtn.hidden = false;
      onlineBtn.className = 'cd-online-pill is-multi';
      onlineBtn.textContent = atCap
        ? t(`● ${onlineList.length}/${cap} 台在线（已满）▾`, `● ${onlineList.length}/${cap} online (Max) ▾`)
        : t(`● ${onlineList.length}/${cap} 台在线 ▾`, `● ${onlineList.length}/${cap} online ▾`);
      topHint.textContent = '';
    } else if (onlineList.length === 1) {
      onlineBtn.hidden = false;
      onlineBtn.className = 'cd-online-pill';
      onlineBtn.textContent = state.profiles.length > 1
        ? t(`● 1/${cap} 台在线`, `● 1/${cap} online`)
        : t('● 1 台在线', '● 1 online');
      topHint.textContent = '';
    } else {
      onlineBtn.hidden = false;
      onlineBtn.className = 'cd-online-pill is-off';
      onlineBtn.textContent = t('● 全部休眠', '● All sleeping');
      topHint.textContent = '';
    }
    renderRunningAlert(onlineList);
  }

  function renderRunningAlert(onlineList) {
    const box = document.getElementById('running-alert');
    box.textContent = '';
    const cap = state.maxConcurrentHosts || MAX_CONCURRENT_HOSTS;
    if (!state.showRunningAlert || onlineList.length < 2) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.appendChild(
      el('div', { className: 'cd-running-alert-head' }, [
        el('span', { text: t(`⚡ 当前已有 ${onlineList.length}/${cap} 台在线（最多同时开 ${cap} 台）`, `⚡ ${onlineList.length}/${cap} hosts running (max ${cap})`) }),
        el('button', {
          type: 'button',
          className: 'cd-link',
          text: t('收起', 'Hide'),
          onClick: () => { state.showRunningAlert = false; renderTopStrip(); },
        }),
      ]),
    );
    for (const item of onlineList) {
      box.appendChild(
        el('div', { className: 'cd-running-row' }, [
          el('span', { text: `${item.label || item.id} · ${item.cpus || 4}核 · ${effectiveFpsFor(item)}fps` }),
          el('div', { className: 'cd-running-actions' }, [
            el('button', {
              type: 'button',
              className: 'cd-link',
              text: t('切换', 'Focus'),
              onClick: () => {
                state.activeProfileId = item.id;
                state.showRunningAlert = false;
                state.renaming = false;
                renderAll();
                void loadModelsState();
              },
            }),
            el('button', {
              type: 'button',
              className: 'cd-link',
              text: t('关机', 'Stop'),
              disabled: Boolean(state.busy || state.wakingProfileId),
              onClick: () => void handleShutdown(item.id),
            }),
          ]),
        ]),
      );
    }
  }

  function renderToast() {
    const box = document.getElementById('panel-toast');
    const txt = document.getElementById('panel-toast-text');
    if (!state.toast) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.className = `cd-toast${state.toast.tone === 'err' ? ' is-err' : state.toast.tone === 'ok' ? ' is-ok' : ''}`;
    txt.textContent = state.toast.text;
  }

  // ---- 1. Hero Card ----
  function renderHero() {
    const p = getActiveProfile();
    const dot = document.getElementById('hero-status-dot');
    const statusText = document.getElementById('hero-status-text');
    const monitor = document.getElementById('hero-monitor');
    const monitorCenter = document.getElementById('hero-monitor-center');
    const body = document.getElementById('hero-body');
    body.textContent = '';

    if (state.loading && !p) {
      dot.className = 'cd-dot is-warn';
      statusText.textContent = t('同步状态中…', 'Syncing…');
      monitor.classList.add('is-sleeping');
      monitorCenter.textContent = 'CloudDive';
      body.appendChild(el('div', { className: 'cd-hero-sub', text: t('正在读取云主机配置…', 'Loading cloud hosts…') }));
      return;
    }

    if (!p) {
      const ghCli = isGhCliReady();
      const cnbSaved = isSecretSaved('cnb_token');
      const ghTag = state.ghLogin ? ` (@${state.ghLogin})` : '';
      if (ghCli && !cnbSaved) {
        dot.className = 'cd-dot is-on';
        statusText.textContent = t('本机 GitHub 已就绪', 'GitHub ready');
        monitor.classList.add('is-sleeping');
        monitorCenter.textContent = t('免填令牌开机', 'Ready to launch');
        body.appendChild(el('div', { className: 'cd-hero-name-row' }, [
          el('span', { className: 'cd-hero-name', text: t('连接你的云电脑', 'Connect CloudDive') }),
        ]));
        body.appendChild(el('div', {
          className: 'cd-hero-sub',
          text: t(
            `已复用本机 GitHub 登录${ghTag}，免填令牌即可直接开机；也可改用国内免费直连的 CNB`,
            `Local GitHub login${ghTag} ready—launch without a token, or switch to free CNB`,
          ),
        }));
        body.appendChild(el('div', { className: 'cd-hero-btns' }, [
          el('button', {
            type: 'button',
            className: 'cd-btn-hero primary',
            text: t('用本机 GitHub 连接', 'Connect GitHub'),
            onClick: () => {
              state.connectBackendTouched = true;
              resetConnectDiscoveryForBackend('github');
              state.tab = 'connect';
              renderAll();
              void maybeDiscoverRepos({ force: true });
            },
          }),
          el('button', {
            type: 'button',
            className: 'cd-btn-hero',
            text: t('改用 CNB（免费）', 'Use CNB (Free)'),
            onClick: () => {
              state.connectBackendTouched = true;
              resetConnectDiscoveryForBackend('cnb');
              state.tab = 'connect';
              renderAll();
            },
          }),
        ]));
        return;
      }

      dot.className = 'cd-dot is-warn';
      statusText.textContent = t('待连接平台', 'Setup required');
      monitor.classList.add('is-sleeping');
      monitorCenter.textContent = t('2 步快速开始', '2-step setup');
      body.appendChild(el('div', { className: 'cd-hero-name-row' }, [
        el('span', { className: 'cd-hero-name', text: t('连接你的云电脑', 'Connect CloudDive') }),
      ]));
      body.appendChild(el('div', { className: 'cd-hero-sub', text: t('选平台连接账号 → 接入或新建私有仓，30 秒开机', 'Pick platform → connect repo → launch in 30s') }));
      body.appendChild(el('div', { className: 'cd-hero-btns' }, [
        el('button', {
          type: 'button',
          className: 'cd-btn-hero primary',
          text: t('连接 CNB（推荐）', 'Connect CNB'),
          onClick: () => {
            state.connectBackendTouched = true;
            resetConnectDiscoveryForBackend('cnb');
            state.tab = 'connect';
            renderAll();
          },
        }),
        el('button', {
          type: 'button',
          className: 'cd-btn-hero',
          text: t('用 GitHub', 'Use GitHub'),
          onClick: () => {
            state.connectBackendTouched = true;
            resetConnectDiscoveryForBackend('github');
            state.tab = 'connect';
            renderAll();
            void maybeDiscoverRepos({ force: true });
          },
        }),
      ]));
      return;
    }

    const isWaking = state.wakingProfileId === p.id;
    const online = isProfileOnline(p);
    const effFps = effectiveFpsFor(p);
    const resStr = String(p.resolution || '1920x1080').replace('x', '×');
    const isMulti = state.profiles.length >= 2;
    const isDef = p.id === state.defaultProfileId;

    dot.className = `cd-dot${isWaking ? ' is-warn' : online ? ' is-on' : ''}`;
    statusText.textContent = isWaking
      ? t('正在唤醒…', 'Waking…')
      : online
        ? t(`在线 · ${effFps}fps`, `Online · ${effFps}fps`)
        : t(`离线休眠 · ${effFps}fps 就绪`, `Sleeping · ${effFps}fps`);

    monitor.classList.toggle('is-sleeping', !online);
    monitorCenter.textContent = '';
    if (online) {
      monitorCenter.appendChild(document.createTextNode(resStr + ' '));
      monitorCenter.appendChild(el('span', { className: 'cd-monitor-fps', text: `${effFps}fps` }));
    } else {
      monitorCenter.textContent = isWaking ? t('开机中…', 'Booting…') : t('点击即唤醒', 'Click to wake');
    }

    // Name row OR inline 10-char rename
    if (state.renaming) {
      const countEl = el('span', {
        className: `cd-char-count${[...state.renameDraft].length >= MAX_NAME_LEN ? ' is-full' : ''}`,
        text: `${[...state.renameDraft].length}/${MAX_NAME_LEN}`,
      });
      const inputEl = el('input', {
        type: 'text',
        className: 'cd-rename-input',
        value: state.renameDraft,
        maxlength: MAX_NAME_LEN,
        placeholder: t('最多 10 字', 'Max 10 chars'),
        onInput: (e) => {
          const clamped = clampChars(e.target.value, MAX_NAME_LEN);
          if (e.target.value !== clamped) e.target.value = clamped;
          state.renameDraft = clamped;
          const len = [...clamped].length;
          countEl.textContent = `${len}/${MAX_NAME_LEN}`;
          countEl.classList.toggle('is-full', len >= MAX_NAME_LEN);
        },
        onKeydown: (e) => {
          if (e.key === 'Enter') void handleSaveRename(p.id);
          else if (e.key === 'Escape') { state.renaming = false; renderHero(); }
        },
      });
      body.appendChild(
        el('div', { className: 'cd-rename-wrap' }, [
          el('div', { className: 'cd-rename-row' }, [
            el('span', { className: 'cd-input-count-wrap' }, [inputEl, countEl]),
            el('button', { type: 'button', className: 'cd-btn-mini primary', text: t('保存', 'Save'), disabled: state.busy, onClick: () => void handleSaveRename(p.id) }),
            el('button', { type: 'button', className: 'cd-btn-mini', text: t('取消', 'Cancel'), onClick: () => { state.renaming = false; renderHero(); } }),
          ]),
          el('div', { className: 'cd-hint', text: t('建议 2~6 字，最多 10 字（聊天里可直接点名）', '2–6 chars recommended, max 10') }),
        ]),
      );
      setTimeout(() => inputEl.focus(), 10);
    } else {
      body.appendChild(
        el('div', { className: 'cd-hero-name-row' }, [
          el('span', { className: 'cd-hero-name', text: p.label || p.id }),
          isDef ? el('span', { className: 'cd-pill ok', text: t('默认', 'Default') }) : null,
          el('span', { className: `cd-pill ${p.backend === 'github' ? 'github' : 'cnb'}`, text: p.backend === 'github' ? 'GitHub' : 'CNB' }),
          el('button', {
            type: 'button',
            className: 'cd-icon-btn',
            title: t('重命名（最多 10 字）', 'Rename (max 10 chars)'),
            'aria-label': t('重命名', 'Rename'),
            onClick: () => {
              state.renaming = true;
              state.renameDraft = clampChars(p.label || p.id, MAX_NAME_LEN);
              renderHero();
            },
          }, [svgIcon('pencil', 13)]),
        ]),
      );
    }

    const idlePart = online ? (p.workspaces?.[0]?.idleText || t('运行中', 'Running')) : t('已休眠', 'Sleeping');
    body.appendChild(el('div', { className: 'cd-hero-sub', text: `${p.repo} · ${p.cpus || 4} 核 · ${idlePart}` }));

    if (isMulti) {
      body.appendChild(el('div', { className: 'cd-chat-tip', text: t(`聊天里可直接说：用「${p.label || p.id}」打开网页`, `Chat tip: mention "${p.label || p.id}" to target this host`) }));
    }

    if (p.restartRequired && online) {
      body.appendChild(
        el('div', { className: 'cd-banner warn' }, [
          el('span', { text: t(`新规格（${p.cpus} 核）已写入，重启生效`, `New spec (${p.cpus}c) saved; restart to apply`) }),
          el('button', {
            type: 'button',
            className: 'cd-btn-mini primary',
            text: t('重启生效', 'Restart'),
            disabled: state.busy,
            onClick: () => void handleRestartWithSpec(p.id),
          }),
        ]),
      );
    }

    const onlineCount = state.profiles.filter(isProfileOnline).length;
    const cap = state.maxConcurrentHosts || MAX_CONCURRENT_HOSTS;
    const wakeBlockedByCap = !online && onlineCount >= cap;

    if (wakeBlockedByCap) {
      body.appendChild(
        el('div', { className: 'cd-banner warn' }, [
          el('span', { text: t(`已同时开启 ${onlineCount}/${cap} 台（上限 ${cap} 台），先关机 1 台再唤醒`, `${onlineCount}/${cap} hosts running (max ${cap}). Stop one first.`) }),
          el('button', {
            type: 'button',
            className: 'cd-btn-mini',
            text: t('去关机', 'Manage'),
            onClick: () => { state.showRunningAlert = true; renderTopStrip(); },
          }),
        ]),
      );
    }

    body.appendChild(
      el('div', { className: 'cd-hero-btns' }, online
        ? [
            el('button', {
              type: 'button',
              className: 'cd-btn-hero primary',
              text: isOrca()
                ? (isMulti && !isDef ? t('在 Orca 打开这台', 'Open in Orca') : t('在 Orca 分屏打开', 'Open in Orca Tab'))
                : (isMulti && !isDef ? t('打开这台桌面', 'Open This Host') : t('打开云桌面', 'Open Desktop')),
              disabled: state.busy,
              onClick: () => void handleOpenBoundDesktop(p),
            }),
            el('button', {
              type: 'button',
              className: 'cd-btn-hero danger',
              text: t('存档关机', 'Save & Stop'),
              disabled: state.busy,
              onClick: () => void handleShutdown(p.id),
            }),
          ]
        : [
            el('button', {
              type: 'button',
              className: 'cd-btn-hero primary',
              text: isWaking
                ? t('唤醒中…', 'Waking…')
                : wakeBlockedByCap
                  ? t(`已达上限 (${onlineCount}/${cap})`, `Limit (${onlineCount}/${cap})`)
                  : (isMulti && !isDef ? t('唤醒这台主机', 'Wake This Host') : t('唤醒云电脑', 'Wake Desktop')),
              disabled: state.busy || isWaking || wakeBlockedByCap,
              onClick: () => void handleWake(p.id),
            }),
            el('button', {
              type: 'button',
              className: 'cd-btn-hero',
              text: t('运行体检', 'Doctor'),
              disabled: state.busy,
              onClick: () => { state.tab = 'control'; void handleToggleDrawer('doctor'); },
            }),
          ]),
    );

    if (state.openBannerProfileId === p.id && online) {
      if (isOrca()) {
        body.appendChild(
          el('div', { className: 'cd-banner ok' }, [
            el('span', {
              text: t(
                `✓ 已在 Orca 分屏展开「${p.label || p.id}」（${p.cpus || 4}核 · ${effFps}fps）`,
                `✓ Opened "${p.label || p.id}" in Orca split tab (${p.cpus || 4}C · ${effFps}fps).`,
              ),
            }),
            el('button', {
              type: 'button',
              className: 'cd-btn-mini',
              text: t('独立窗口', 'Pop Out'),
              disabled: state.busy,
              onClick: () => void handleOpenViewerWindow(p),
            }),
          ]),
        );
      } else {
        body.appendChild(
          el('div', {
            className: 'cd-banner ok',
            text: t(
              `✓ 内置画布已绑定「${p.label || p.id}」（${p.cpus || 4}核 · ${effFps}fps），点窗口右上角 🌐 或按 ⌘⌥⇧D 秒开（零外链弹窗）`,
              `✓ Built-in canvas bound to "${p.label || p.id}". Click top-right 🌐 or press ⌘⌥⇧D to open.`,
            ),
          }),
        );
      }
    }
  }

  // ---- 2. Single-Machine Quiet Bar OR Multi-Machine Switcher ----
  function renderMachineStrip() {
    const wrap = document.getElementById('machine-strip-wrap');
    wrap.textContent = '';
    if (!state.profiles.length) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    const active = getActiveProfile();

    if (state.profiles.length === 1) {
      wrap.appendChild(
        el('div', { className: 'cd-single-bar' }, [
          el('span', { text: t('当前 1 台云主机（独立加密存档）', '1 cloud host (isolated archive)') }),
          el('button', {
            type: 'button',
            className: 'cd-btn-mini primary',
            text: t('+ 添加第 2 台', '+ Add Host'),
            onClick: () => openAddMachineFlow(),
          }),
        ]),
      );
      return;
    }

    const defProf = state.profiles.find((x) => x.id === state.defaultProfileId) || state.profiles[0];
    wrap.appendChild(
      el('div', { className: 'cd-sec-head' }, [
        el('span', { className: 'cd-sec-label', text: t(`云主机（共 ${state.profiles.length} 台 · 默认「${defProf.label || defProf.id}」）`, `Hosts (${state.profiles.length})`) }),
        el('span', { className: 'cd-legend' }, [
          el('span', {}, [el('i', { className: 'cd-legend-dot', style: 'background:var(--cd-ok)' }), t('在线', 'On')]),
          el('span', {}, [el('i', { className: 'cd-legend-dot', style: 'background:var(--cd-offline)' }), t('离线', 'Off')]),
        ]),
      ]),
    );

    const row = el('div', { className: 'cd-profile-row' });
    for (const item of state.profiles) {
      const isAct = active && item.id === active.id;
      const isDef = item.id === state.defaultProfileId;
      const online = isProfileOnline(item);
      const waking = state.wakingProfileId === item.id;
      const dotCls = waking ? 'is-waking' : online ? 'is-on' : '';
      row.appendChild(
        el('button', {
          type: 'button',
          className: `cd-profile-item${isAct ? ' is-active' : ''}`,
          onClick: () => {
            state.activeProfileId = item.id;
            state.renaming = false;
            state.drawer = '';
            state.archivesData = null;
            state.doctorData = null;
            renderAll();
            void loadModelsState();
          },
        }, [
          el('span', { className: 'cd-avatar' }, [
            el('span', { className: `cd-avatar-plat${item.backend === 'github' ? ' gh' : ''}`, text: item.backend === 'github' ? 'GH' : 'CNB' }),
            svgIcon('pc', 19),
            el('span', {
              className: `cd-avatar-state ${dotCls}`,
              title: waking ? t('唤醒中', 'Waking') : online ? t('在线运行中', 'Online') : t('已离线休眠', 'Offline'),
            }),
          ]),
          el('span', { className: 'cd-profile-name', text: item.label || item.id }),
          el('span', {
            className: `cd-profile-meta${isDef ? ' is-def' : ''}`,
            text: isDef ? t('默认', 'Default') : `${item.cpus || 4}核·${effectiveFpsFor(item)}fps`,
          }),
        ]),
      );
    }

    row.appendChild(
      el('button', {
        type: 'button',
        className: 'cd-profile-item',
        onClick: () => openAddMachineFlow(),
      }, [
        el('span', { className: 'cd-avatar is-add' }, [svgIcon('plus', 19)]),
        el('span', { className: 'cd-profile-name', text: t('新增主机', 'Add Host') }),
        el('span', { className: 'cd-profile-meta', text: t('最多10字', 'Max 10') }),
      ]),
    );
    wrap.appendChild(row);
  }

  function openAddMachineFlow() {
    state.tab = 'connect';
    state.newMachineName = '';
    state.newMachineNameEdited = false;
    state.newRepoLeaf = shared.generateTimestampRepoName();
    state.newSetDefault = state.profiles.length === 0;
    renderAll();
    void maybeDiscoverRepos();
  }

  function resetConnectDiscoveryForBackend(nextBackend) {
    state.connectBackend = nextBackend;
    state.discoveredAccount = '';
    state.discoveredOwner = '';
    state.discoveredOwners = [];
    state.needsOrgCreation = false;
    state.discoveredRepos = [];
    state.selectedRepo = '';
    state.pendingEmptyAttach = null;
    state.repoSearch = '';
    state.newRepoOwner = '';
    state.manualOwnerInput = false;
  }

  // ---- 3. Tab Bar ----
  function renderTabBar() {
    const hasProfiles = state.profiles.length > 0;
    const nav = document.querySelector('.cd-seg-tabs');
    if (nav) nav.hidden = !hasProfiles;
    if (!hasProfiles && state.tab !== 'connect') {
      state.tab = 'connect';
    }
    const tabs = ['control', 'connect', 'models', 'prefs'];
    for (const id of tabs) {
      const btn = document.getElementById(`tab-btn-${id}`);
      const pane = document.getElementById(`pane-${id}`);
      if (btn) {
        btn.classList.toggle('is-active', state.tab === id);
        btn.setAttribute('aria-selected', state.tab === id ? 'true' : 'false');
      }
      if (pane) pane.hidden = state.tab !== id;
    }
  }

  // ---- Pane 1: 控制 ----
  function renderControlPane() {
    const pane = document.getElementById('pane-control');
    pane.textContent = '';
    const p = getActiveProfile();
    if (!p) {
      pane.appendChild(
        el('div', { className: 'cd-card', style: 'text-align:center;padding:18px 12px' }, [
          el('div', { className: 'cd-hint', text: t('还没有云主机，切到「连接」3 步完成配置即可开机。', 'No cloud hosts configured yet. Go to Connect to set up.') }),
          el('button', {
            type: 'button',
            className: 'cd-btn-full',
            text: t('去连接云平台', 'Go to Connect'),
            onClick: () => { state.tab = 'connect'; renderAll(); },
          }),
        ]),
      );
      return;
    }

    const online = isProfileOnline(p);
    const isMulti = state.profiles.length >= 2;
    const isDef = p.id === state.defaultProfileId;
    const curFpsMode = String(p.fpsMode || 'auto').toLowerCase();
    const autoFps = computeAutoFps(p.cpus, p.resolution);
    const effFps = effectiveFpsFor(p);

    // 6 non-duplicate tactile tiles
    pane.appendChild(
      el('div', { className: 'cd-tile-grid' }, [
        el('button', { type: 'button', className: 'cd-tile', disabled: state.busy || !online, onClick: () => void handleSaveArchive(p.id) }, [svgIcon('save', 17), el('span', { text: t('立即存档', 'Save') })]),
        el('button', { type: 'button', className: `cd-tile${state.drawer === 'archives' ? ' is-active' : ''}`, disabled: state.busy, onClick: () => void handleToggleDrawer('archives') }, [svgIcon('history', 17), el('span', { text: t('存档历史', 'Archives') })]),
        el('button', { type: 'button', className: `cd-tile${state.drawer === 'doctor' ? ' is-active' : ''}`, disabled: state.busy, onClick: () => void handleToggleDrawer('doctor') }, [svgIcon('shield', 17), el('span', { text: t('运行体检', 'Doctor') })]),
        isMulti
          ? el('button', { type: 'button', className: `cd-tile${isDef ? ' is-active' : ''}`, disabled: state.busy || isDef, onClick: () => void handleSetDefault(p.id) }, [svgIcon('star', 17), el('span', { text: isDef ? t('已是默认', 'Default') : t('设为默认', 'Set Default') })])
          : el('button', { type: 'button', className: 'cd-tile', disabled: state.busy, onClick: () => void refreshAll() }, [svgIcon('refresh', 17), el('span', { text: t('同步状态', 'Sync') })]),
        el('button', { type: 'button', className: 'cd-tile', disabled: state.busy || !online, onClick: () => void handleRestartWithSpec(p.id) }, [svgIcon('restart', 17), el('span', { text: t('重启桌面', 'Restart') })]),
        el('button', { type: 'button', className: 'cd-tile is-danger', disabled: state.busy, onClick: () => void handleRemoveProfile(p) }, [svgIcon('trash', 17), el('span', { text: t('移除档案', 'Remove') })]),
      ]),
    );

    // Orca-native quick live-session strip (pop-out window, human/agent takeover, clear overlays)
    if (isOrca() && online) {
      const ws0 = p.workspaces?.[0] || {};
      const isHumanCtrl = Boolean(ws0.gatewayStatus?.control?.userControl || ws0.userControl);
      pane.appendChild(
        el('div', { className: 'cd-orca-live-row' }, [
          el('button', {
            type: 'button',
            className: 'cd-btn-mini',
            disabled: state.busy,
            text: t('独立窗口', 'Pop Out'),
            onClick: () => void handleOpenViewerWindow(p),
          }),
          el('button', {
            type: 'button',
            className: `cd-btn-mini${isHumanCtrl ? ' primary' : ''}`,
            disabled: state.busy,
            text: isHumanCtrl ? t('交还 Agent', 'Return to Agent') : t('人工接管', 'Take Control'),
            onClick: () => void handleOrcaControlToggle(p.id, isHumanCtrl ? 'agent' : 'user'),
          }),
          el('button', {
            type: 'button',
            className: 'cd-btn-mini',
            disabled: state.busy,
            text: t('清除标注', 'Clear Overlays'),
            onClick: () => void handleOrcaClearOverlays(p.id),
          }),
        ]),
      );
    }

    // Inline Archives Drawer
    if (state.drawer === 'archives') {
      const card = el('div', { className: 'cd-card' }, [
        el('div', { className: 'cd-card-head' }, [
          el('span', { className: 'cd-card-title', text: t(`「${p.label || p.id}」远端加密快照`, 'Encrypted Snapshots') }),
          el('button', { type: 'button', className: 'cd-icon-btn', text: '×', onClick: () => { state.drawer = ''; renderControlPane(); } }),
        ]),
      ]);
      const list = state.archivesData?.archives || [];
      if (!state.archivesData) {
        card.appendChild(el('div', { className: 'cd-hint', text: t('正在读取快照…', 'Loading snapshots…') }));
      } else if (!list.length) {
        card.appendChild(el('div', { className: 'cd-hint', text: t('暂无加密快照，点「立即存档」即可生成。', 'No snapshots yet.') }));
      } else {
        for (const a of list.slice(0, 6)) {
          const mb = a.size ? `${(a.size / (1024 * 1024)).toFixed(1)} MB` : '';
          card.appendChild(el('div', { className: 'cd-drawer-row' }, [
            el('span', { text: a.name || a.filename || 'state.tar.zst.enc' }),
            el('span', { className: 'cd-hint', text: mb }),
          ]));
        }
      }
      pane.appendChild(card);
    }

    // Inline Doctor Drawer
    if (state.drawer === 'doctor') {
      const card = el('div', { className: 'cd-card' }, [
        el('div', { className: 'cd-card-head' }, [
          el('span', { className: 'cd-card-title', text: t(`「${p.label || p.id}」体检报告`, 'Health Check') }),
          el('button', { type: 'button', className: 'cd-icon-btn', text: '×', onClick: () => { state.drawer = ''; renderControlPane(); } }),
        ]),
      ]);
      if (!state.doctorData) {
        card.appendChild(el('div', { className: 'cd-hint', text: t('正在检查凭证、私有仓与网关…', 'Running diagnostics…') }));
      } else {
        const checks = Array.isArray(state.doctorData.checks) ? state.doctorData.checks : [];
        if (!checks.length) {
          card.appendChild(el('div', { className: 'cd-drawer-row' }, [
            el('span', { text: state.doctorData.ok ? t('✓ 全部检查通过', '✓ All checks passed') : (state.doctorData.error || t('检测到异常', 'Issues found')) }),
          ]));
        } else {
          for (const c of checks.slice(0, 6)) {
            const mark = c.ok ? '✓ ' : '⚠ ';
            card.appendChild(el('div', { className: 'cd-drawer-row' }, [
              el('span', { text: `${mark}${c.name || c.id || ''}` }),
              el('span', { className: 'cd-hint', text: String(c.detail || c.status || '').slice(0, 28) }),
            ]));
          }
        }
      }
      pane.appendChild(card);
    }

    // Spec + CPU-Matched FPS + Resolution Card
    const specCard = el('div', { className: 'cd-card' });
    specCard.appendChild(
      el('div', { className: 'cd-card-head' }, [
        el('span', { className: 'cd-card-title', text: t('CPU 核数', 'CPU Cores') }),
        el('span', { className: 'cd-hint', text: t('按核数自动匹配帧率', 'Auto-matches FPS') }),
      ]),
    );
    specCard.appendChild(
      el('div', { className: 'cd-grid-4' }, CPU_PRESETS.map((c) => el('button', {
        type: 'button',
        className: `cd-spec-btn${Number(p.cpus) === c ? ' is-active' : ''}`,
        disabled: state.busy,
        onClick: () => void handleUpdateSpec(p.id, { cpus: c }),
      }, [
        el('span', { text: `${c} ${t('核', 'C')}` }),
        el('small', { text: `${computeAutoFps(c, p.resolution)}fps` }),
      ]))),
    );

    specCard.appendChild(
      el('div', { className: 'cd-card-head', style: 'margin-top:3px' }, [
        el('span', { className: 'cd-card-title', text: t('画面帧率', 'Frame Rate') }),
        el('span', { className: 'cd-hint', text: curFpsMode === 'auto' ? t(`自动 → ${autoFps}fps`, `Auto → ${autoFps}fps`) : t(`手动 ${effFps}fps`, `Manual ${effFps}fps`) }),
      ]),
    );
    specCard.appendChild(
      el('div', { className: 'cd-grid-4' }, [
        el('button', { type: 'button', className: `cd-spec-btn${curFpsMode === 'auto' ? ' is-active' : ''}`, disabled: state.busy, onClick: () => void handleUpdateSpec(p.id, { fpsMode: 'auto' }) }, [el('span', { text: t('自动', 'Auto') }), el('small', { text: `${autoFps}fps` })]),
        el('button', { type: 'button', className: `cd-spec-btn${curFpsMode === '20' ? ' is-active' : ''}`, disabled: state.busy, onClick: () => void handleUpdateSpec(p.id, { fpsMode: 20 }) }, [el('span', { text: '20 fps' }), el('small', { text: t('省流', 'Light') })]),
        el('button', { type: 'button', className: `cd-spec-btn${curFpsMode === '30' ? ' is-active' : ''}`, disabled: state.busy, onClick: () => void handleUpdateSpec(p.id, { fpsMode: 30 }) }, [el('span', { text: '30 fps' }), el('small', { text: t('均衡', 'Smooth') })]),
        el('button', { type: 'button', className: `cd-spec-btn${curFpsMode === '60' ? ' is-active' : ''}`, disabled: state.busy, onClick: () => void handleUpdateSpec(p.id, { fpsMode: 60 }) }, [el('span', { text: '60 fps' }), el('small', { text: t('丝滑', 'High') })]),
      ]),
    );
    if (curFpsMode === '60' && Number(p.cpus) <= 4) {
      specCard.appendChild(el('div', { className: 'cd-banner warn', style: 'margin-top:0', text: t(`当前 ${p.cpus} 核软编开 60fps 负载偏高，若卡顿建议切回自动（${autoFps}fps）。`, `${p.cpus}C software x264 at 60fps can be heavy; Auto (${autoFps}fps) is smoother.`) }));
    } else {
      specCard.appendChild(el('div', { className: 'cd-hint', text: t('自动规则：2核→20fps · 4/8核→30fps · 16核+→60fps（2K 封顶 30fps）', 'Auto: 2C→20 · 4/8C→30 · 16C+→60 (2K capped at 30)') }));
    }

    specCard.appendChild(
      el('div', { className: 'cd-card-head', style: 'margin-top:3px' }, [
        el('span', { className: 'cd-card-title', text: t('分辨率', 'Resolution') }),
        el('span', { className: 'cd-hint', text: online ? t('运行中无重启热切', 'Live resize') : t('下次开机生效', 'Next boot') }),
      ]),
    );
    specCard.appendChild(
      el('div', { className: 'cd-grid-3' }, PRESET_RESOLUTIONS.map((r) => el('button', {
        type: 'button',
        className: `cd-spec-btn${String(p.resolution) === r ? ' is-active' : ''}`,
        disabled: state.busy,
        onClick: () => void handleUpdateSpec(p.id, { resolution: r }),
      }, [el('span', { text: r.replace('x', '×') })]))),
    );
    pane.appendChild(specCard);

    // Collapsible "Try these workflows" scenario templates (4 compact click-to-copy cards)
    const scenariosFold = el('details', {
      className: 'cd-fold cd-scenarios-fold',
      id: 'scenarios-fold',
      open: state.scenariosOpen,
      onToggle: (e) => {
        state.scenariosOpen = Boolean(e.currentTarget?.open);
      },
    }, [
      el('summary', { text: t('试试这些场景（点击复制指令）', 'Try these workflows (click to copy)') }),
      el('div', { className: 'cd-fold-body' }, [
        el('div', { className: 'cd-scenario-grid' }, SCENARIO_TEMPLATES.map((tpl) => el('button', {
          type: 'button',
          className: 'cd-scenario-card',
          dataset: { scenarioId: tpl.id },
          onClick: async () => {
            const prompt = isZh() ? tpl.promptZh : tpl.promptEn;
            const copied = await copyTextToClipboard(prompt);
            showToast(
              copied
                ? t('已复制，粘贴到对话即可发送', 'Copied! Paste into chat to send')
                : t('复制失败，请手动输入或重试', 'Copy failed, please try again'),
              copied ? 'ok' : 'err',
            );
          },
        }, [
          el('div', { className: 'cd-scenario-head' }, [
            el('span', { className: 'cd-scenario-ico', text: tpl.icon }),
            el('span', { className: 'cd-scenario-title', text: isZh() ? tpl.titleZh : tpl.titleEn }),
          ]),
          el('div', { className: 'cd-scenario-desc', text: isZh() ? tpl.descZh : tpl.descEn }),
        ]))),
      ]),
    ]);
    pane.appendChild(scenariosFold);
  }

  // ---- Pane 2: 连接 / 新增云主机 ----
  function renderConnectPane() {
    const pane = document.getElementById('pane-connect');
    pane.textContent = '';
    const isCnb = state.connectBackend !== 'github';
    const ghCli = isGhCliReady();
    const ghPat = isGhPatSaved();
    const hasToken = isCnb ? isSecretSaved('cnb_token') : (ghCli || ghPat);
    const hasProfiles = state.profiles.length > 0;
    const ghTag = state.ghLogin ? ` (@${state.ghLogin})` : '';

    // Compact connected bar when user already has profiles & token saved (keeps Step 3 above the fold!)
    const connectedTag = state.discoveredAccount || state.discoveredOwner || (!isCnb ? state.ghLogin : '');
    const canClearActiveSecret = isCnb ? isCnbAnySaved() : ghPat;
    if (hasProfiles && hasToken && !state.rotatingToken) {
      const stripLabel = !isCnb && ghCli && !ghPat
        ? `● ${t('已复用本机 GitHub 登录', 'Reusing local GitHub login')}${connectedTag ? ` (@${connectedTag})` : ''}`
        : `● ${t('已连接', 'Connected')} ${isCnb ? 'CNB' : 'GitHub'}${connectedTag ? ` (@${connectedTag})` : ''}`;
      pane.appendChild(
        el('div', { className: 'cd-card', style: 'gap:6px' }, [
          el('div', { className: 'cd-connected-strip' }, [
            el('span', { text: stripLabel }),
            el('div', { style: 'display:inline-flex;gap:10px;flex-wrap:wrap;justify-content:flex-end' }, [
              el('button', {
                type: 'button',
                className: 'cd-link',
                text: isCnb ? t('切 GitHub', 'Switch GitHub') : t('切 CNB', 'Switch CNB'),
                onClick: () => {
                  state.connectBackendTouched = true;
                  resetConnectDiscoveryForBackend(isCnb ? 'github' : 'cnb');
                  renderConnectPane();
                  void maybeDiscoverRepos({ force: true });
                },
              }),
              el('button', {
                type: 'button',
                className: 'cd-link',
                text: !isCnb && ghCli && !ghPat ? t('填备用 PAT', 'Use PAT') : t('换令牌', 'Rotate Token'),
                onClick: () => { state.rotatingToken = true; renderConnectPane(); },
              }),
              canClearActiveSecret
                ? el('button', {
                    type: 'button',
                    className: 'cd-link is-danger',
                    text: isCnb ? t('清除令牌', 'Clear Token') : t('清除 PAT', 'Clear PAT'),
                    disabled: state.busy,
                    onClick: () => void handleClearToken(isCnb ? 'cnb' : 'github'),
                  })
                : null,
            ]),
          ]),
        ]),
      );
    } else {
      // Step 1: Platform
      pane.appendChild(
        el('div', { className: 'cd-card' }, [
          el('div', { className: 'cd-step-head' }, [
            el('span', { className: 'cd-step-num is-done', text: '1' }),
            el('span', { className: 'cd-card-title', text: t('选择云端平台', 'Choose Platform') }),
          ]),
          el('div', { className: 'cd-grid-2' }, [
            el('button', {
              type: 'button',
              className: `cd-backend-card${isCnb ? ' is-selected' : ''}`,
              onClick: () => {
                state.connectBackendTouched = true;
                resetConnectDiscoveryForBackend('cnb');
                renderConnectPane();
                void maybeDiscoverRepos({ force: true });
              },
            }, [
              el('div', { style: 'display:flex;justify-content:space-between;align-items:center;font-weight:650' }, [
                el('span', { text: 'CNB' }),
                el('span', { className: 'cd-pill cnb', text: t('推荐', 'Rec') }),
              ]),
              el('span', { className: 'cd-hint', text: t('国内直连 · 免费算力', 'China direct · Free') }),
            ]),
            el('button', {
              type: 'button',
              className: `cd-backend-card${!isCnb ? ' is-selected' : ''}`,
              onClick: () => {
                state.connectBackendTouched = true;
                resetConnectDiscoveryForBackend('github');
                renderConnectPane();
                void maybeDiscoverRepos({ force: true });
              },
            }, [
              el('div', { style: 'display:flex;justify-content:space-between;align-items:center;font-weight:650' }, [
                el('span', { text: 'GitHub' }),
                ghCli ? el('span', { className: 'cd-pill ok', text: t('免填令牌', 'gh Ready') }) : null,
              ]),
              el('span', {
                className: 'cd-hint',
                text: ghCli
                  ? t(`已复用本机登录${ghTag}`, `Local gh login${ghTag}`)
                  : t('Codespaces · 海外额度', 'Codespaces · Global'),
              }),
            ]),
          ]),
          isCnb && !hasToken && ghCli
            ? el('div', { className: 'cd-banner info', style: 'margin-top:0' }, [
                el('span', {
                  text: t(
                    `已检测到本机 GitHub 登录${ghTag}，切到 GitHub 可免填令牌直接开机`,
                    `Local GitHub login${ghTag} detected — switch to GitHub with zero token setup`,
                  ),
                }),
                el('button', {
                  type: 'button',
                  className: 'cd-link cd-nowrap',
                  text: t('改用 GitHub →', 'Use GitHub →'),
                  onClick: () => {
                    state.connectBackendTouched = true;
                    resetConnectDiscoveryForBackend('github');
                    renderConnectPane();
                    void maybeDiscoverRepos({ force: true });
                  },
                }),
              ])
            : null,
        ]),
      );

      // Step 2: Token
      const step2 = el('div', { className: 'cd-card' }, [
        el('div', { className: 'cd-step-head' }, [
          el('span', { className: `cd-step-num${hasToken && !state.rotatingToken ? ' is-done' : ''}`, text: '2' }),
          el('span', { className: 'cd-card-title', text: !isCnb && ghCli && !state.rotatingToken ? t('GitHub 账号已就绪', 'GitHub Ready') : t('连接账号令牌', 'Connect Token') }),
          el('span', { className: 'cd-hint', style: 'margin-left:auto', text: !isCnb && ghCli && !state.rotatingToken ? t('免填令牌', 'Auto-reused') : t('存一次，多台复用', 'Saved once') }),
        ]),
      ]);
      if (hasToken && !state.rotatingToken) {
        const connectedText = isCnb
          ? `● ${t('已保存 CNB_TOKEN', 'Saved CNB_TOKEN')}`
          : ghCli
            ? `● ${t('已复用本机 GitHub 登录', 'Reusing local GitHub login')}${connectedTag ? ` (@${connectedTag})` : ''}${t('（免填令牌）', ' (no token needed)')}`
            : `● ${t('已保存 GitHub 备用 PAT', 'Saved GitHub fallback PAT')}`;
        step2.appendChild(
          el('div', { className: 'cd-connected-strip' }, [
            el('span', { text: connectedText }),
            el('div', { style: 'display:inline-flex;gap:10px;flex-wrap:wrap;justify-content:flex-end' }, [
              el('button', {
                type: 'button',
                className: 'cd-link',
                text: !isCnb && ghCli ? t('改用备用 PAT', 'Use PAT') : t('更换', 'Change'),
                onClick: () => { state.rotatingToken = true; renderConnectPane(); },
              }),
              canClearActiveSecret
                ? el('button', {
                    type: 'button',
                    className: 'cd-link is-danger',
                    text: isCnb ? t('清除令牌', 'Clear Token') : t('清除 PAT', 'Clear PAT'),
                    disabled: state.busy,
                    onClick: () => void handleClearToken(isCnb ? 'cnb' : 'github'),
                  })
                : null,
            ]),
          ]),
        );
      } else {
        if (isCnb && !isSecretSaved('cnb_token') && isSecretSaved('cnb_git_token')) {
          step2.appendChild(
            el('div', { className: 'cd-banner warn', style: 'margin-top:0' }, [
              el('span', { text: t('检测到残留 CNB 同步副本，可点击清除令牌补删。', 'Leftover CNB sync copy found; click Clear Token to remove it.') }),
              el('button', {
                type: 'button',
                className: 'cd-btn-mini danger',
                text: t('清除令牌', 'Clear Token'),
                disabled: state.busy,
                onClick: () => void handleClearToken('cnb'),
              }),
            ]),
          );
        }
        const tokInput = el('input', {
          type: 'password',
          className: 'cd-input',
          value: state.tokenDraft,
          placeholder: isCnb ? t('粘贴 CNB_TOKEN', 'Paste CNB_TOKEN') : t('粘贴 GitHub PAT (repo + codespace)', 'Paste GitHub PAT'),
          onInput: (e) => { state.tokenDraft = e.target.value; },
        });
        step2.appendChild(
          el('div', { className: 'cd-input-row' }, [
            tokInput,
            el('button', {
              type: 'button',
              className: 'cd-btn-compact',
              text: t('保存连接', 'Save'),
              disabled: state.busy,
              onClick: () => void handleSaveToken(isCnb ? 'cnb' : 'github'),
            }),
          ]),
        );
        const linkRow = el('div', { className: 'cd-card-head' }, [
          el('a', {
            className: 'cd-link',
            href: isCnb ? CNB_TOKEN_URL : GH_TOKEN_URL,
            rel: 'noopener noreferrer',
            text: isCnb ? t('前往 CNB 创建令牌 ↗', 'Create CNB Token ↗') : t('前往 GitHub 创建 PAT ↗', 'Create GitHub PAT ↗'),
          }),
        ]);
        if (isCnb) {
          linkRow.appendChild(
            el('button', {
              type: 'button',
              className: 'cd-link',
              'aria-label': t('查看 CNB 令牌权限勾选示例', 'View CNB token permission guide'),
              dataset: { openCnbGuide: '1' },
              onClick: () => openCnbGuide(),
            }, [el('span', { className: 'cd-help-q', text: '?' }), t('权限勾选图', 'Scope guide')]),
          );
        }
        step2.appendChild(linkRow);
      }
      pane.appendChild(step2);
    }

    // Step 3: Name (max 10 chars) + Attach or Create Repo
    const nameVal = clampChars(state.newMachineName, MAX_NAME_LEN);
    const nameCountEl = el('span', { text: `${[...nameVal].length} / ${MAX_NAME_LEN} ${t('字', 'ch')}` });
    const step3 = el('div', { className: 'cd-card' }, [
      el('div', { className: 'cd-step-head' }, [
        el('span', { className: 'cd-step-num', text: hasProfiles && hasToken && !state.rotatingToken ? '+' : '3' }),
        el('span', { className: 'cd-card-title', text: hasProfiles ? t('新增一台独立云主机', 'Add Cloud Host') : t('命名并绑定私有仓', 'Name & Bind Repo') }),
      ]),
      el('div', { className: 'cd-field-head' }, [
        el('span', { text: t('云主机名称（聊天里可直接点名）', 'Host Name (max 10 chars)') }),
        nameCountEl,
      ]),
      el('input', {
        type: 'text',
        className: 'cd-input',
        value: nameVal,
        maxlength: MAX_NAME_LEN,
        spellcheck: 'false',
        placeholder: t('例如：主力云桌面、日常办公、海外测试', 'e.g. Cloud Host, Work, Dev'),
        onInput: (e) => {
          const v = clampChars(e.target.value, MAX_NAME_LEN);
          if (e.target.value !== v) e.target.value = v;
          state.newMachineName = v;
          state.newMachineNameEdited = Boolean(v.trim());
          nameCountEl.textContent = `${[...v].length} / ${MAX_NAME_LEN} ${t('字', 'ch')}`;
        },
      }),
      el('div', { className: 'cd-grid-2' }, [
        el('button', {
          type: 'button',
          className: `cd-sub-tab${state.repoMode === 'attach' ? ' is-active' : ''}`,
          text: t(`接入已有仓${state.discoveredRepos.length ? ` (${state.discoveredRepos.length})` : ''}`, `Attach Existing`),
          onClick: () => { state.repoMode = 'attach'; renderConnectPane(); void maybeDiscoverRepos(); },
        }),
        el('button', {
          type: 'button',
          className: `cd-sub-tab${state.repoMode === 'create' ? ' is-active' : ''}`,
          text: t('新建私有仓', 'Create New Repo'),
          onClick: () => {
            state.repoMode = 'create';
            renderConnectPane();
            if (!state.discoveredOwners.length && !state.discoveredOwner) void maybeDiscoverRepos();
          },
        }),
      ]),
    ]);

    if (state.repoMode === 'attach') {
      if (state.discoverLoading) {
        step3.appendChild(el('div', { className: 'cd-hint', text: t('正在扫描已有私有仓与 CloudDive 配置文件…', 'Scanning private repos…') }));
      } else if (state.discoveredRepos.length > 0 && !state.manualAttachRepo) {
        const namespaces = collectRepoNamespaces().filter((n) => n.total > 0);
        const hasValidOwner =
          state.selectedOwnerFilter === '__all__' ||
          namespaces.some((n) => n.owner === state.selectedOwnerFilter);
        if (!hasValidOwner) {
          state.selectedOwnerFilter =
            (state.discoveredOwner && namespaces.some((n) => n.owner === state.discoveredOwner)
              ? state.discoveredOwner
              : namespaces[0]?.owner) || '__all__';
        }
        const activeNs = state.selectedOwnerFilter || '__all__';
        const nsRepos = state.discoveredRepos.filter((r) => {
          const slug = String(r.slug || r.repo || r.fullName || r.path || '').trim();
          if (!slug) return false;
          if (activeNs === '__all__') return true;
          return splitRepoSlug(slug).owner === activeNs;
        });
        const prefixedCount = nsRepos.filter((r) => {
          const slug = String(r.slug || r.repo || r.fullName || r.path || '').trim();
          return isCloudDivePrefixedLeaf(splitRepoSlug(slug).leaf);
        }).length;

        const nsOptions = namespaces.map((n) => {
          const countHint = state.onlyCloudDivePrefix
            ? t(`${n.prefixed} / 共 ${n.total} 仓`, `${n.prefixed}/${n.total}`)
            : t(`共 ${n.total} 仓`, `${n.total} repos`);
          return el('option', { value: n.owner, text: `${n.owner}（${countHint}）`, selected: n.owner === activeNs });
        });
        if (namespaces.length >= 2) {
          const totalPrefixed = namespaces.reduce((sum, n) => sum + n.prefixed, 0);
          nsOptions.push(
            el('option', {
              value: '__all__',
              text: state.onlyCloudDivePrefix
                ? t(`全部组织（${totalPrefixed} / 共 ${state.discoveredRepos.length} 仓）`, `All orgs (${totalPrefixed}/${state.discoveredRepos.length})`)
                : t(`全部组织（共 ${state.discoveredRepos.length} 仓）`, `All orgs (${state.discoveredRepos.length})`),
              selected: activeNs === '__all__',
            }),
          );
        }
        const orgHeadNode = el('div', { className: 'cd-field-head' }, [
          el('span', { text: isCnb ? t('① 选择组织 / 仓层', '① Organization / Namespace') : t('① 选择账号 / 组织', '① Owner / Organization') }),
          el('button', {
            type: 'button',
            className: 'cd-link',
            text: t('刷新扫描', 'Rescan'),
            disabled: state.discoverLoading,
            onClick: () => void maybeDiscoverRepos({ force: true }),
          }),
        ]);
        const orgSelectNode = el('select', {
          className: 'cd-select',
          style: 'width:100%',
          'aria-label': t('选择仓库所属组织', 'Select repository namespace'),
          onChange: (e) => {
            state.selectedOwnerFilter = e.target.value;
            if (e.target.value && e.target.value !== '__all__') {
              state.newRepoOwner = e.target.value;
            }
            renderConnectPane();
          },
        }, nsOptions);

        // Prefix filter toggle (default ON: only clouddive-* repos; click to show all repos in selected namespace)
        const prefixToggle = el('input', {
          type: 'checkbox',
          className: 'cd-toggle',
          id: 'toggle-clouddive-prefix',
          checked: state.onlyCloudDivePrefix,
          onChange: (e) => {
            state.onlyCloudDivePrefix = Boolean(e.target.checked);
            renderConnectPane();
          },
        });
        const prefixBarNode = el('label', { className: 'cd-filter-bar', for: 'toggle-clouddive-prefix' }, [
          el('div', { className: 'cd-filter-bar-text' }, [
            el('span', {
              className: 'cd-filter-bar-title',
              text: t('仅看 clouddive- 开头仓库', 'Only clouddive-* repos'),
            }),
            el('span', {
              className: 'cd-filter-bar-sub',
              text: state.onlyCloudDivePrefix
                ? t(`已过滤出 ${prefixedCount} 个（关闭可查看全部 ${nsRepos.length} 个）`, `${prefixedCount} shown (toggle off for all ${nsRepos.length})`)
                : t(`已展开当前仓层全部 ${nsRepos.length} 个私有仓`, `Showing all ${nsRepos.length} private repos`),
            }),
          ]),
          prefixToggle,
        ]);

        if (hasProfiles) {
          step3.appendChild(orgHeadNode);
          step3.appendChild(orgSelectNode);
          step3.appendChild(prefixBarNode);
        }

        const listBox = el('div', { className: 'cd-repo-list' });
        const selectedHintEl = el('span', { className: 'cd-hint', style: 'word-break:break-all' });

        const renderRepoRows = () => {
          listBox.textContent = '';
          const q = String(state.repoSearch || '').trim().toLowerCase();
          const baseRepos = state.onlyCloudDivePrefix
            ? nsRepos.filter((r) => isCloudDivePrefixedLeaf(splitRepoSlug(r.slug || r.repo || r.fullName || r.path || '').leaf))
            : nsRepos;
          const filteredRepos = baseRepos.filter((r) => {
            const slug = String(r.slug || r.repo || r.fullName || r.path || '').trim();
            const { leaf } = splitRepoSlug(slug);
            if (!slug) return false;
            if (!q) return true;
            return (
              leaf.toLowerCase().includes(q) ||
              slug.toLowerCase().includes(q) ||
              String(r.description || '').toLowerCase().includes(q)
            );
          });
          selectedHintEl.textContent = state.selectedRepo
            ? t(`已选：${state.selectedRepo}`, `Selected: ${state.selectedRepo}`)
            : t('请点选上方一个私有仓', 'Pick a private repo above');
          if (!filteredRepos.length) {
            const emptyCard = el('div', { className: 'cd-repo-empty' }, [
              el('span', {
                text:
                  state.onlyCloudDivePrefix && !q && nsRepos.length > 0
                    ? t(`当前仓层下暂无 clouddive- 开头的私有仓（共有 ${nsRepos.length} 个其他私有仓）。`, `No clouddive-* repos here (${nsRepos.length} other repos available).`)
                    : t('没有匹配的私有仓，可切换组织、关闭前缀过滤或换个关键词。', 'No matching private repos.'),
              }),
            ]);
            if (state.onlyCloudDivePrefix && nsRepos.length > 0) {
              emptyCard.appendChild(
                el('button', {
                  type: 'button',
                  className: 'cd-btn-mini primary',
                  text: t(`展开查看全部 ${nsRepos.length} 个私有仓`, `Show all ${nsRepos.length} repos`),
                  onClick: () => {
                    state.onlyCloudDivePrefix = false;
                    renderConnectPane();
                  },
                }),
              );
            }
            listBox.appendChild(emptyCard);
            return;
          }
          for (const r of filteredRepos) {
            const slug = String(r.slug || r.repo || r.fullName || r.path || '').trim();
            const { owner, leaf } = splitRepoSlug(slug);
            const isBound = Boolean(r.alreadyBoundProfileId);
            const selected = Boolean(slug) && state.selectedRepo === slug;
            const metaParts = [];
            if (activeNs === '__all__' && owner) metaParts.push(owner);
            if (r.branch) metaParts.push(r.branch);
            if (r.detected?.cpus) metaParts.push(`${r.detected.cpus}${t('核', 'C')}`);
            if (r.detected?.resolution) metaParts.push(String(r.detected.resolution).replace('x', '×'));
            metaParts.push(t('私有', 'Private'));
            const boundProf = isBound ? state.profiles.find((x) => x.id === r.alreadyBoundProfileId) : null;
            const badgeEl = isBound
              ? el('span', { className: 'cd-pill muted', text: boundProf ? t(`已接入·${boundProf.label || boundProf.id}`, 'Bound') : t('已接入', 'Bound') })
              : r.isCloudDive
                ? el('span', { className: 'cd-pill ok', text: 'CloudDive' })
                : el('span', { className: 'cd-pill muted', text: t('私有', 'Private') });

            listBox.appendChild(
              el('button', {
                type: 'button',
                className: `cd-repo-item${selected ? ' is-selected' : ''}${isBound ? ' is-bound' : ''}`,
                title: slug,
                onClick: () => {
                  state.selectedRepo = slug;
                  if (!state.newMachineNameEdited) {
                    state.newMachineName = suggestHostNameFromLeaf(leaf);
                    renderConnectPane();
                  } else {
                    renderRepoRows();
                  }
                },
              }, [
                el('div', { className: 'cd-repo-main' }, [
                  el('div', { className: 'cd-repo-slug', text: leaf || slug }),
                  el('div', { className: 'cd-repo-foot' }, [
                    el('span', { className: 'cd-repo-meta', text: metaParts.join(' · ') }),
                    badgeEl,
                  ]),
                ]),
              ]),
            );
          }
        };

        step3.appendChild(
          el('div', { className: 'cd-field-head' }, [
            el('span', { text: hasProfiles ? t('② 选择私有仓', '② Select Private Repo') : t('选择私有仓', 'Select Private Repo') }),
            el('span', {
              className: 'cd-hint',
              text: state.onlyCloudDivePrefix
                ? t(`${prefixedCount} 个匹配`, `${prefixedCount} matched`)
                : t(`共 ${nsRepos.length} 个`, `${nsRepos.length} total`),
            }),
          ]),
        );

        if (hasProfiles || nsRepos.length > 5) {
          step3.appendChild(
            el('input', {
              type: 'search',
              className: 'cd-input',
              value: state.repoSearch,
              spellcheck: 'false',
              placeholder: t('按仓库名关键词筛选…', 'Filter by repo name…'),
              onInput: (e) => {
                state.repoSearch = e.target.value;
                renderRepoRows();
              },
            }),
          );
        }

        renderRepoRows();
        step3.appendChild(listBox);

        if (hasProfiles) {
          const footRow = el('div', { className: 'cd-card-head', style: 'align-items:flex-start' }, [
            selectedHintEl,
            el('button', {
              type: 'button',
              className: 'cd-link cd-nowrap',
              text: t('手动填仓名', 'Enter manually'),
              onClick: () => { state.manualAttachRepo = true; renderConnectPane(); },
            }),
          ]);
          step3.appendChild(footRow);
        } else {
          step3.appendChild(selectedHintEl);
          step3.appendChild(
            el('details', { className: 'cd-fold cd-advanced-fold' }, [
              el('summary', { text: t('高级筛选（仓层 / clouddive- 前缀 / 手动填仓名）', 'Advanced filters (org / prefix / manual slug)') }),
              el('div', { className: 'cd-fold-body' }, [
                orgHeadNode,
                orgSelectNode,
                prefixBarNode,
                el('button', {
                  type: 'button',
                  className: 'cd-link',
                  style: 'align-self:flex-start',
                  text: t('手动填写仓库路径 →', 'Enter repo slug manually →'),
                  onClick: () => { state.manualAttachRepo = true; renderConnectPane(); },
                }),
              ]),
            ]),
          );
        }
      } else {
        step3.appendChild(
          el('div', { className: 'cd-input-row' }, [
            el('input', {
              type: 'text',
              className: 'cd-input',
              value: state.selectedRepo,
              spellcheck: 'false',
              placeholder: isCnb ? 'owner/clouddive' : 'user/clouddive',
              onInput: (e) => { state.selectedRepo = e.target.value; },
            }),
            el('button', {
              type: 'button',
              className: 'cd-btn-mini',
              text: t('扫描', 'Scan'),
              disabled: state.discoverLoading,
              onClick: () => { state.manualAttachRepo = false; void maybeDiscoverRepos({ force: true }); },
            }),
          ]),
        );
        if (state.discoveredRepos.length > 0) {
          step3.appendChild(
            el('button', {
              type: 'button',
              className: 'cd-link',
              style: 'align-self:flex-start',
              text: t(`← 返回已扫描列表 (${state.discoveredRepos.length})`, `← Back to scanned list`),
              onClick: () => { state.manualAttachRepo = false; renderConnectPane(); },
            }),
          );
        }
      }
    } else {
      // Create New Private Repo (mirrors 2-layer Org + clouddive- prefix switch design; folded in 0-profile cold start)
      const namespaces = collectRepoNamespaces();
      const ownerList = namespaces.map((n) => n.owner);
      const activeOwner = String(state.newRepoOwner || state.discoveredOwner || ownerList[0] || '').trim();
      const updateCreatePreview = () => {
        const pv = document.getElementById('create-repo-preview');
        if (!pv) return;
        const ow = String(state.newRepoOwner || state.discoveredOwner || ownerList[0] || '').trim().replace(/^\/+|\/+$/g, '');
        const fullLeaf = resolveCreateRepoLeaf();
        pv.textContent = ow && fullLeaf
          ? t(`将创建私有仓：${ow}/${fullLeaf}`, `Will create private repo: ${ow}/${fullLeaf}`)
          : t('选择组织并填写仓名后一键初始化私有仓', 'Pick org & enter repo name to initialize');
      };

      if (isCnb && state.needsOrgCreation && !ownerList.length) {
        step3.appendChild(
          el('div', { className: 'cd-banner warn', style: 'margin-top:0;flex-direction:column;align-items:flex-start;gap:6px' }, [
            el('span', { text: t('当前 CNB 账号还没有组织，请先在 CNB 网页端创建 1 个组织后再刷新，或手动填写已有组织路径。', 'Your CNB account has no organization yet. Create one on cnb.cool first or enter an org slug manually.') }),
            el('div', { style: 'display:flex;gap:10px;align-items:center' }, [
              el('a', { className: 'cd-link', href: 'https://cnb.cool', rel: 'noopener noreferrer', text: t('打开 CNB 建组织 ↗', 'Open cnb.cool ↗') }),
              el('button', { type: 'button', className: 'cd-btn-mini', text: t('重新检测', 'Re-check'), onClick: () => void maybeDiscoverRepos({ force: true }) }),
            ]),
          ]),
        );
      }

      const createDetailNodes = [];
      createDetailNodes.push(
        el('div', { className: 'cd-field-head' }, [
          el('span', { text: isCnb ? t('① 选择所属组织 / 仓层', '① CNB Organization / Namespace') : t('① 选择所属账号 / 组织', '① GitHub Owner / Org') }),
          el('button', {
            type: 'button',
            className: 'cd-link',
            text: state.discoverLoading ? t('检测中…', 'Scanning…') : t('重新拉取', 'Refresh'),
            disabled: state.discoverLoading,
            onClick: () => void maybeDiscoverRepos({ force: true }),
          }),
        ]),
      );

      if (ownerList.length > 0 && !state.manualOwnerInput) {
        const ownerOpts = namespaces.map((n) => {
          const hint = n.prefixed > 0
            ? t(`已有 ${n.prefixed} 个 clouddive-`, `${n.prefixed} clouddive-*`)
            : n.total > 0
              ? t(`共 ${n.total} 仓`, `${n.total} repos`)
              : '';
          return el('option', {
            value: n.owner,
            text: hint ? `${n.owner}（${hint}）` : n.owner,
            selected: n.owner === activeOwner,
          });
        });
        ownerOpts.push(el('option', { value: '__manual__', text: t('手动输入其他组织/子组织…', 'Enter another org manually…') }));
        createDetailNodes.push(
          el('select', {
            className: 'cd-select',
            style: 'width:100%',
            onChange: (e) => {
              if (e.target.value === '__manual__') {
                state.manualOwnerInput = true;
                state.newRepoOwner = activeOwner;
              } else {
                state.newRepoOwner = e.target.value;
                state.selectedOwnerFilter = e.target.value;
              }
              renderConnectPane();
            },
          }, ownerOpts),
        );
      } else {
        createDetailNodes.push(
          el('div', { className: 'cd-input-row' }, [
            el('input', {
              type: 'text',
              className: 'cd-input',
              value: activeOwner,
              spellcheck: 'false',
              autocomplete: 'off',
              placeholder: isCnb ? t('例如：my-org 或 my-org/sub', 'e.g. my-org') : t('GitHub 用户名或组织', 'GitHub user or org'),
              onInput: (e) => {
                state.newRepoOwner = e.target.value;
                updateCreatePreview();
              },
            }),
            ownerList.length > 0
              ? el('button', {
                  type: 'button',
                  className: 'cd-btn-mini',
                  text: t('选列表', 'Pick'),
                  onClick: () => { state.manualOwnerInput = false; renderConnectPane(); },
                })
              : null,
          ]),
        );
      }

      // Layer 2: Repo name + clouddive- prefix switch (default ON)
      const createPrefixToggle = el('input', {
        type: 'checkbox',
        className: 'cd-toggle',
        id: 'toggle-create-prefix',
        checked: state.newRepoUsePrefix,
        onChange: (e) => {
          const next = Boolean(e.target.checked);
          const cur = String(state.newRepoLeaf || '').trim();
          if (next) {
            state.newRepoLeaf = stripCloudDivePrefix(cur) || generateDefaultSuffix();
          } else if (cur && !isCloudDivePrefixedLeaf(cur)) {
            state.newRepoLeaf = `clouddive-${cur}`;
          }
          state.newRepoUsePrefix = next;
          renderConnectPane();
        },
      });
      createDetailNodes.push(
        el('label', { className: 'cd-filter-bar', for: 'toggle-create-prefix' }, [
          el('div', { className: 'cd-filter-bar-text' }, [
            el('span', { className: 'cd-filter-bar-title', text: t('固定 clouddive- 前缀（推荐）', 'Use clouddive- prefix (rec)') }),
            el('span', {
              className: 'cd-filter-bar-sub',
              text: state.newRepoUsePrefix
                ? t('只需填后缀，后续接入时自动归类筛选', 'Suffix only; auto-matched when attaching')
                : t('已关闭前缀，可自由输入完整仓库名', 'Prefix off; enter any custom repo name'),
            }),
          ]),
          createPrefixToggle,
        ]),
      );

      createDetailNodes.push(
        el('div', { className: 'cd-field-head' }, [
          el('span', { text: state.newRepoUsePrefix ? t('② 仓库后缀名（自动防重）', '② Repo Suffix') : t('② 自定义私有仓名称', '② Custom Private Repo Name') }),
          el('button', {
            type: 'button',
            className: 'cd-link',
            text: t('↻ 随机换名', '↻ Regenerate'),
            onClick: () => {
              state.newRepoLeaf = state.newRepoUsePrefix ? generateDefaultSuffix() : shared.generateTimestampRepoName();
              renderConnectPane();
            },
          }),
        ]),
      );

      if (state.newRepoUsePrefix) {
        const suffixVal = stripCloudDivePrefix(state.newRepoLeaf);
        createDetailNodes.push(
          el('div', { className: 'cd-prefix-input-wrap' }, [
            el('span', { className: 'cd-prefix-tag', text: 'clouddive-' }),
            el('input', {
              type: 'text',
              className: 'cd-prefix-input',
              value: suffixVal,
              spellcheck: 'false',
              autocomplete: 'off',
              placeholder: '20261229-1845',
              onInput: (e) => {
                const cleaned = stripCloudDivePrefix(e.target.value);
                state.newRepoLeaf = cleaned;
                updateCreatePreview();
              },
            }),
          ]),
        );
      } else {
        createDetailNodes.push(
          el('input', {
            type: 'text',
            className: 'cd-input',
            style: 'width:100%',
            value: String(state.newRepoLeaf || '').trim(),
            spellcheck: 'false',
            autocomplete: 'off',
            placeholder: 'my-cloud-desktop',
            onInput: (e) => {
              state.newRepoLeaf = e.target.value;
              updateCreatePreview();
            },
          }),
        );
      }

      const fullLeafPreview = resolveCreateRepoLeaf();
      const previewNode = el('div', {
        id: 'create-repo-preview',
        className: 'cd-repo-preview',
        text: activeOwner && fullLeafPreview
          ? t(`将创建私有仓：${activeOwner}/${fullLeafPreview}`, `Will create private repo: ${activeOwner}/${fullLeafPreview}`)
          : t('选择组织并填写仓名后一键初始化私有仓', 'Pick org & enter repo name to initialize'),
      });

      if (hasProfiles) {
        for (const node of createDetailNodes) step3.appendChild(node);
        step3.appendChild(previewNode);
      } else {
        step3.appendChild(previewNode);
        step3.appendChild(
          el('details', {
            className: 'cd-fold cd-advanced-fold',
            open: Boolean(!activeOwner || state.needsOrgCreation || state.manualOwnerInput),
          }, [
            el('summary', { text: t('高级选项（自定义组织、仓名与前缀）', 'Advanced (custom org, repo name & prefix)') }),
            el('div', { className: 'cd-fold-body' }, createDetailNodes),
          ]),
        );
      }
    }

    if (
      state.repoMode === 'attach' &&
      state.pendingEmptyAttach &&
      state.pendingEmptyAttach.slug === String(state.selectedRepo || '').trim()
    ) {
      step3.appendChild(
        el('div', { className: 'cd-banner warn', style: 'margin-top:6px;flex-direction:column;align-items:flex-start;gap:6px' }, [
          el('span', { text: state.pendingEmptyAttach.message }),
          el('div', { className: 'cd-input-row', style: 'width:100%' }, [
            el('button', {
              type: 'button',
              className: 'cd-btn-mini primary',
              text: t('确认写入模板并接入', 'Confirm & Initialize'),
              disabled: state.busy,
              onClick: () => void handleAttachRepo({ confirmInitEmpty: true }),
            }),
            el('button', {
              type: 'button',
              className: 'cd-btn-mini',
              text: t('取消', 'Cancel'),
              disabled: state.busy,
              onClick: () => { state.pendingEmptyAttach = null; renderConnectPane(); },
            }),
          ]),
        ]),
      );
    }

    step3.appendChild(
      el('label', { className: 'cd-check-line' }, [
        el('input', {
          type: 'checkbox',
          checked: state.newSetDefault || !hasProfiles,
          onChange: (e) => { state.newSetDefault = e.target.checked; },
        }),
        el('span', { text: t('添加后设为默认云主机', 'Set as default cloud host') }),
      ]),
    );
    step3.appendChild(
      el('button', {
        type: 'button',
        className: 'cd-btn-full',
        text: state.repoMode === 'attach' ? t('一键无损接入这台云主机', 'Attach Cloud Host') : t('一键新建私有仓并添加', 'Create & Initialize Host'),
        disabled: state.busy,
        onClick: () => void (state.repoMode === 'attach' ? handleAttachRepo() : handleCreateRepo()),
      }),
    );
    pane.appendChild(step3);
  }

  // ---- Pane 3: 模型（按主机过滤 + 多 AI 提供商 + 校验 + 独立语音） ----
  function renderModelsPane() {
    const pane = document.getElementById('pane-models');
    pane.textContent = '';
    const p = getActiveProfile();
    const backend = state.modelsData?.backend || p?.backend || state.defaultBackend || 'cnb';
    const isGithub = backend === 'github';
    const available = state.modelsData?.availableModels || [];
    const unavailable = state.modelsData?.unavailableModels || [];
    const effective = state.modelsData?.effectiveModel || null;

    // Host-aware empty warning (e.g. GitHub host with 0 external AI models configured)
    if (state.modelsData && available.length === 0) {
      pane.appendChild(
        el('div', { className: 'cd-banner warn', style: 'margin-top:0;flex-direction:column;align-items:flex-start;gap:6px' }, [
          el('span', {
            text: isGithub
              ? t(`当前为 GitHub 主机，CNB 内置 AI 不可用且尚未配置外部模型（不影响开机与 ${hostName()} 聊天操控；若要在云桌面内对话请添加 1 个模型）。`, 'GitHub host cannot use CNB AI and no external model is configured yet.')
              : t('当前暂无可用对话模型，请添加 1 个模型提供商。', 'No usable chat model available yet.'),
          }),
          el('button', {
            type: 'button',
            className: 'cd-btn-mini primary',
            text: t('+ 添加模型提供商', '+ Add Model Provider'),
            onClick: () => { state.showAddChatForm = true; renderModelsPane(); },
          }),
        ]),
      );
    }

    // 3A. Chat AI Models Card
    const chatCard = el('div', { className: 'cd-card' }, [
      el('div', { className: 'cd-card-head' }, [
        el('span', { className: 'cd-card-title', text: t('💬 对话 AI 模型', '💬 Chat AI Models') }),
        el('button', {
          type: 'button',
          className: 'cd-btn-mini',
          text: state.showAddChatForm ? t('收起', 'Close') : t('+ 添加提供商', '+ Add Provider'),
          onClick: () => {
            state.showAddChatForm = !state.showAddChatForm;
            state.chatTestResult = null;
            renderModelsPane();
          },
        }),
      ]),
      el('div', {
        className: 'cd-hint',
        text: isGithub
          ? t(`已按当前 GitHub 主机自动过滤可用模型（CNB 内置仅限 CNB 主机）`, 'Filtered for GitHub host (CNB built-in excluded)')
          : t('CNB 主机默认免费使用 hy4-flash；可添加多个厂商或自定义提供商随时热切', 'CNB hosts default to free hy4-flash; add custom providers anytime'),
      }),
    ]);

    if (state.modelsLoading && !state.modelsData) {
      chatCard.appendChild(el('div', { className: 'cd-hint', text: t('正在读取模型列表…', 'Loading models…') }));
    } else {
      for (const m of available) {
        const isAct = effective && effective.id === m.id;
        const vBadge = m.verified?.ok
          ? (m.verified.latencyMs ? `✓ ${m.verified.latencyMs}ms` : '✓')
          : m.verified && m.verified.ok === false
            ? '⚠'
            : '';
        const row = el('div', { className: `cd-model-item${isAct ? ' is-active' : ''}` }, [
          el('div', { className: 'cd-model-main' }, [
            el('div', { className: 'cd-model-title' }, [
              el('span', { text: m.label }),
              m.free ? el('span', { className: 'cd-pill ok', text: t('默认免费', 'Free') }) : null,
              vBadge ? el('span', { className: `cd-pill ${m.verified?.ok ? 'ok' : 'warn'}`, text: vBadge }) : null,
            ]),
            el('div', {
              className: 'cd-model-sub',
              text: `${m.model || m.provider} · ${m.free ? t('复用 CNB 流水线，零配置', 'CNB auto-auth') : (m.keyMask ? t(`密钥 ${m.keyMask}`, `Key ${m.keyMask}`) : t('已配置', 'Configured'))}`,
            }),
          ]),
          el('div', { className: 'cd-model-actions' }, [
            !m.free
              ? el('button', {
                  type: 'button',
                  className: 'cd-btn-mini',
                  text: state.testingChatId === m.id ? '…' : t('校验', 'Test'),
                  disabled: Boolean(state.testingChatId),
                  onClick: () => void handleTestSavedChatModel(m),
                })
              : null,
            isAct
              ? el('span', { className: 'cd-pill cnb', text: t('使用中', 'Active') })
              : el('button', {
                  type: 'button',
                  className: 'cd-btn-mini primary',
                  text: t('切换', 'Use'),
                  disabled: state.busy,
                  onClick: () => void handleSelectChatModel(m.id),
                }),
            !m.free
              ? el('button', {
                  type: 'button',
                  className: 'cd-btn-mini danger',
                  text: '×',
                  title: t('删除该模型配置', 'Delete model'),
                  disabled: Boolean(state.busy || state.testingChatId),
                  onClick: () => void handleDeleteChatModel(m),
                })
              : null,
          ]),
        ]);
        chatCard.appendChild(row);
      }

      if (unavailable.length > 0) {
        const fold = el('details', { className: 'cd-fold' }, [
          el('summary', { text: t(`当前主机不可用（${unavailable.length}）`, `Unavailable on this host (${unavailable.length})`) }),
          el('div', { className: 'cd-fold-body' }, unavailable.map((m) => el('div', { className: 'cd-model-item is-disabled' }, [
            el('div', { className: 'cd-model-main' }, [
              el('div', { className: 'cd-model-title' }, [el('span', { text: m.label }), el('span', { className: 'cd-pill muted', text: m.provider })]),
              el('div', { className: 'cd-model-sub', text: m.unavailableReason || t('不可用', 'Unavailable') }),
            ]),
            !m.free
              ? el('div', { className: 'cd-model-actions' }, [
                  el('button', { type: 'button', className: 'cd-btn-mini', text: state.testingChatId === m.id ? '…' : t('重测', 'Retry'), disabled: Boolean(state.testingChatId), onClick: () => void handleTestSavedChatModel(m) }),
                  el('button', { type: 'button', className: 'cd-btn-mini danger', text: '×', disabled: Boolean(state.busy || state.testingChatId), onClick: () => void handleDeleteChatModel(m) }),
                ])
              : null,
          ]))),
        ]);
        chatCard.appendChild(fold);
      }
    }

    // Add New Chat Model Provider Form
    if (state.showAddChatForm) {
      const form = el('div', { className: 'cd-model-form' });
      const provSel = el('select', {
        className: 'cd-select',
        onChange: (e) => {
          const spec = AI_PROVIDER_CATALOG.find((x) => x.id === e.target.value) || AI_PROVIDER_CATALOG[0];
          state.chatDraft.provider = spec.id;
          state.chatDraft.label = spec.id === 'custom' ? '' : spec.label.split(' ')[0];
          state.chatDraft.baseUrl = spec.baseUrl;
          state.chatDraft.model = spec.defaultModel;
          state.chatDraft.visionModel = spec.defaultVision;
          state.chatTestResult = null;
          state.chatDiscoveredModels = [];
          renderModelsPane();
        },
      }, AI_PROVIDER_CATALOG.map((x) => el('option', { value: x.id, text: x.label, selected: x.id === state.chatDraft.provider })));

      form.appendChild(el('div', { className: 'cd-input-row' }, [
        provSel,
        el('input', {
          type: 'text',
          className: 'cd-input',
          value: state.chatDraft.label,
          maxlength: 20,
          placeholder: t('显示名（如 硅基流动）', 'Display name'),
          onInput: (e) => { state.chatDraft.label = e.target.value; },
        }),
      ]));
      form.appendChild(el('input', {
        type: 'url',
        className: 'cd-input',
        value: state.chatDraft.baseUrl,
        placeholder: 'Base URL (https://.../v1)',
        onInput: (e) => { state.chatDraft.baseUrl = e.target.value; },
      }));
      form.appendChild(el('div', { className: 'cd-input-row' }, [
        el('input', {
          type: 'password',
          className: 'cd-input',
          value: state.chatDraft.apiKey,
          placeholder: t('粘贴 API Key（自动剥离 Bearer，仅存本机加密库）', 'Paste API Key'),
          onInput: (e) => { state.chatDraft.apiKey = e.target.value; },
        }),
        el('button', {
          type: 'button',
          className: 'cd-btn-mini',
          text: state.testingChatId === '__draft__' ? t('校验中…', 'Testing…') : t('校验并拉模型', 'Test & Pull'),
          disabled: Boolean(state.testingChatId),
          onClick: () => void handleTestDraftChatModel(),
        }),
      ]));
      form.appendChild(el('div', { className: 'cd-input-row' }, [
        el('input', {
          type: 'text',
          className: 'cd-input',
          value: state.chatDraft.model,
          placeholder: state.chatDraft.provider === 'ark' ? t('模型或接入点 ID (ep-xxx)', 'Model / ep-xxx') : t('模型 ID（可点上方拉取）', 'Model ID'),
          onInput: (e) => { state.chatDraft.model = e.target.value; },
        }),
        el('input', {
          type: 'text',
          className: 'cd-input',
          value: state.chatDraft.visionModel,
          placeholder: t('视觉模型（可选）', 'Vision model (opt)'),
          onInput: (e) => { state.chatDraft.visionModel = e.target.value; },
        }),
      ]));

      if (state.chatDiscoveredModels.length > 0) {
        form.appendChild(el('div', { className: 'cd-hint', text: t('已拉取账号可用模型（点击填入）：', 'Discovered models (click to fill):') }));
        form.appendChild(
          el('div', { className: 'cd-discovered-chips' }, state.chatDiscoveredModels.slice(0, 18).map((mid) => el('button', {
            type: 'button',
            className: 'cd-chip-pick',
            text: mid,
            onClick: () => { state.chatDraft.model = mid; renderModelsPane(); },
          }))),
        );
      }

      if (state.chatTestResult) {
        const tr = state.chatTestResult;
        form.appendChild(el('div', {
          className: `cd-banner ${tr.ok ? 'ok' : tr.networkReachable === false ? 'warn' : 'err'}`,
          style: 'margin-top:0',
          text: tr.ok ? `✓ ${tr.message}` : `✕ ${tr.message || t('校验未通过', 'Check failed')}`,
        }));
      }

      const hardFail = Boolean(state.chatTestResult && !state.chatTestResult.ok && ['INVALID_API_KEY', 'QUOTA_EXCEEDED', 'ACCESS_DENIED'].includes(state.chatTestResult.errorCode));
      form.appendChild(
        el('div', { className: 'cd-input-row' }, [
          el('button', {
            type: 'button',
            className: 'cd-btn-full',
            text: state.chatTestResult?.networkReachable === false ? t('仍保存（待云端再验）', 'Save Anyway') : t('校验并保存启用', 'Save & Activate'),
            disabled: state.busy || hardFail,
            onClick: () => void handleSaveNewChatModel(),
          }),
        ]),
      );
      chatCard.appendChild(form);
    }
    pane.appendChild(chatCard);

    // 3B. Independent Live Voice Model Card
    const lv = state.voiceDraft;
    const lvMeta = state.modelsData?.liveVoice || {};
    const vSpec = VOICE_CATALOG.find((x) => x.id === lv.provider) || VOICE_CATALOG[0];
    const hasIndepKey = Boolean(lvMeta.keyStatuses?.[lv.provider]?.configured);
    const indepMask = lvMeta.keyStatuses?.[lv.provider]?.mask || '';

    const voiceCard = el('div', { className: 'cd-card' }, [
      el('div', { className: 'cd-card-head' }, [
        el('div', {}, [
          el('div', { className: 'cd-card-title', text: t('🎙 实时语音模型（独立配置）', '🎙 Live Voice Model (Independent)') }),
          el('div', { className: 'cd-hint', text: t('CNB 仅支持文字，语音需单独选实时双工模型', 'Independent from Chat AI; works with CNB text default') }),
        ]),
        el('input', {
          type: 'checkbox',
          className: 'cd-toggle',
          checked: lv.enabled,
          onChange: (e) => {
            lv.enabled = e.target.checked;
            renderModelsPane();
            void handleSaveLiveVoice({ quiet: true });
          },
        }),
      ]),
    ]);

    if (lv.enabled) {
      voiceCard.appendChild(
        el('div', { className: 'cd-grid-2' }, VOICE_CATALOG.map((item) => el('button', {
          type: 'button',
          className: `cd-voice-card${lv.provider === item.id ? ' is-active' : ''}`,
          onClick: () => {
            lv.provider = item.id;
            lv.label = item.label;
            lv.model = item.model;
            lv.voice = item.voices[0];
            state.voiceTestResult = null;
            renderModelsPane();
          },
        }, [
          el('span', { className: 'cd-voice-top' }, [
            el('span', { text: item.label }),
            item.id === 'qwen' ? el('span', { className: 'cd-pill ok', text: t('推荐', 'Rec') }) : null,
          ]),
          el('span', { className: 'cd-voice-sub', text: item.region }),
        ]))),
      );

      const reuseMatch = lv.provider !== 'custom'
        ? (lvMeta.reusableChatByProvider?.[lv.provider] || (lvMeta.provider === lv.provider && lvMeta.canReuseChatKey
            ? { id: lvMeta.reusableChatId, label: lvMeta.reusableChatLabel }
            : null))
        : null;

      if (lv.provider === 'custom') {
        voiceCard.appendChild(el('input', {
          type: 'url',
          className: 'cd-input',
          value: lv.wsUrl,
          placeholder: 'wss://your-realtime-endpoint/v1/realtime',
          onInput: (e) => { lv.wsUrl = e.target.value; },
        }));
      } else if (reuseMatch) {
        voiceCard.appendChild(
          el('div', { className: 'cd-connected-strip' }, [
            el('span', { text: lv.reuseChatKey ? t(`✓ 复用上方「${reuseMatch.label}」Key`, `✓ Reusing ${reuseMatch.label} key`) : t('已切为独立语音 Key', 'Using independent key') }),
            el('button', {
              type: 'button',
              className: 'cd-link',
              text: lv.reuseChatKey ? t('改用独立 Key', 'Use Own Key') : t('一键复用', 'Reuse Key'),
              onClick: () => { lv.reuseChatKey = !lv.reuseChatKey; renderModelsPane(); },
            }),
          ]),
        );
      }

      if (lv.provider === 'custom' || !lv.reuseChatKey || !reuseMatch) {
        voiceCard.appendChild(
          el('div', { className: 'cd-input-row' }, [
            el('input', {
              type: 'password',
              className: 'cd-input',
              value: lv.apiKey,
              placeholder: hasIndepKey ? t(`已存独立 Key (${indepMask})，留空保留`, `Saved (${indepMask})`) : t(`粘贴 ${vSpec.label} 独立 API Key`, `Paste ${vSpec.label} API Key`),
              onInput: (e) => { lv.apiKey = e.target.value; },
            }),
            hasIndepKey
              ? el('button', { type: 'button', className: 'cd-btn-mini danger', text: t('清 Key', 'Clear'), disabled: Boolean(state.busy || state.testingVoice), onClick: () => void handleClearLiveKey(lv.provider) })
              : null,
          ]),
        );
      }

      voiceCard.appendChild(
        el('div', { className: 'cd-pref-row' }, [
          el('div', {}, [
            el('div', { className: 'cd-pref-label', text: t('语音音色', 'Voice') }),
            el('div', { className: 'cd-pref-sub', text: lv.model || vSpec.model }),
          ]),
          el('select', {
            className: 'cd-select-sm',
            onChange: (e) => { lv.voice = e.target.value; },
          }, vSpec.voices.map((vn) => el('option', { value: vn, text: vn, selected: vn === lv.voice }))),
        ]),
      );

      if (state.voiceTestResult) {
        const vr = state.voiceTestResult;
        voiceCard.appendChild(el('div', {
          className: `cd-banner ${vr.ok ? 'ok' : vr.networkReachable === false ? 'warn' : 'err'}`,
          style: 'margin-top:0',
          text: vr.ok ? `✓ ${vr.message}` : `✕ ${vr.message || t('语音握手失败', 'Handshake failed')}`,
        }));
      }

      voiceCard.appendChild(
        el('div', { className: 'cd-grid-2' }, [
          el('button', {
            type: 'button',
            className: 'cd-btn-mini',
            style: 'height:33px',
            text: state.testingVoice ? t('握手中…', 'Testing…') : t('测试语音握手', 'Test Handshake'),
            disabled: state.testingVoice,
            onClick: () => void handleTestLiveVoice(),
          }),
          el('button', {
            type: 'button',
            className: 'cd-btn-mini primary',
            style: 'height:33px',
            text: t('保存并热生效', 'Save & Apply'),
            disabled: state.busy,
            onClick: () => void handleSaveLiveVoice(),
          }),
        ]),
      );
    } else {
      voiceCard.appendChild(el('div', { className: 'cd-hint', text: t('已关闭云端实时语音，开启后可边看屏边语音操作云电脑。', 'Live voice disabled. Turn on to configure.') }));
    }
    pane.appendChild(voiceCard);
  }

  // ---- Pane 4: 偏好（黑白主题 + 状态栏标点 + 行为开关） ----
  function renderPrefsPane() {
    const pane = document.getElementById('pane-prefs');
    pane.textContent = '';

    pane.appendChild(
      el('div', { className: 'cd-card' }, [
        el('div', { className: 'cd-card-head' }, [
          el('span', { className: 'cd-card-title', text: t('面板外观主题', 'Panel Appearance') }),
          el('span', { className: 'cd-hint', text: t('也可点顶部 ☾ / ☀ 秒切', 'Or tap ☾ / ☀ above') }),
        ]),
        el('div', { className: 'cd-theme-seg' }, [
          el('button', { type: 'button', className: state.panelTheme === 'auto' ? 'is-active' : '', text: t(`跟随 ${hostName()}`, 'Auto'), onClick: () => void handleSetTheme('auto') }),
          el('button', { type: 'button', className: state.panelTheme === 'light' ? 'is-active' : '', text: t('☀ 浅色', '☀ Light'), onClick: () => void handleSetTheme('light') }),
          el('button', { type: 'button', className: state.panelTheme === 'dark' ? 'is-active' : '', text: t('☾ 深色', '☾ Dark'), onClick: () => void handleSetTheme('dark') }),
        ]),
      ]),
    );

    pane.appendChild(
      el('div', { className: 'cd-card' }, [
        el('div', { className: 'cd-pref-row' }, [
          el('div', {}, [
            el('div', { className: 'cd-pref-label', text: t('右下角状态栏自动标点', 'Statusbar Online Dot') }),
            el('div', { className: 'cd-pref-sub', text: t(`开机绿点 / 休眠灰点自动同步到 ${hostName()} 底栏`, `Sync green/gray online dot to ${hostName()} footer`) }),
          ]),
          el('input', {
            type: 'checkbox',
            className: 'cd-toggle',
            checked: state.statusbarAutoDot,
            onChange: (e) => void handleUpdatePref({ statusbar_auto_dot: e.target.checked }),
          }),
        ]),
        el('div', { className: 'cd-pref-row' }, [
          el('div', {}, [
            el('div', { className: 'cd-pref-label', text: t('AI 操作光标标注', 'AI Cursor Overlay') }),
            el('div', { className: 'cd-pref-sub', text: t('操控云端浏览器和桌面时显示滑行光标', 'Show smooth cursor when AI acts') }),
          ]),
          el('input', {
            type: 'checkbox',
            className: 'cd-toggle',
            checked: state.autoOverlay,
            onChange: (e) => void handleUpdatePref({ auto_overlay: e.target.checked }),
          }),
        ]),
        el('div', { className: 'cd-pref-row' }, [
          el('div', {}, [
            el('div', { className: 'cd-pref-label', text: t('云桌面内置对话与语音栏', 'In-Desktop Chat & Voice') }),
            el('div', { className: 'cd-pref-sub', text: t('在云桌面顶栏显示对话与语音入口', 'Show chat & voice buttons inside desktop') }),
          ]),
          el('input', {
            type: 'checkbox',
            className: 'cd-toggle',
            checked: state.hybridEmbeddedChat !== 'hidden',
            onChange: (e) => void handleUpdatePref({ hybrid_embedded_chat: e.target.checked ? 'visible' : 'hidden' }),
          }),
        ]),
        el('div', { className: 'cd-pref-row' }, [
          el('div', {}, [
            el('div', { className: 'cd-pref-label', text: t('新主机默认核数', 'Default CPU Spec') }),
            el('div', { className: 'cd-pref-sub', text: t('按核数自动匹配默认帧率', 'Auto-matches default FPS') }),
          ]),
          el('select', {
            className: 'cd-select-sm',
            onChange: (e) => void handleUpdatePref({ default_cpus: Number(e.target.value) }),
          }, CPU_PRESETS.map((c) => el('option', { value: String(c), text: `${c}核 (${computeAutoFps(c, state.defaultResolution)}fps)`, selected: Number(state.defaultCpus) === c }))),
        ]),
        el('div', { className: 'cd-pref-row' }, [
          el('div', {}, [
            el('div', { className: 'cd-pref-label', text: t('多主机默认路由', 'Multi-Host Routing') }),
            el('div', { className: 'cd-pref-sub', text: t('聊天未点名主机时的路由策略', 'When chat does not name a host') }),
          ]),
          el('select', {
            className: 'cd-select-sm',
            onChange: (e) => void handleUpdatePref({ profile_strategy: e.target.value }),
          }, [
            el('option', { value: 'default', text: t('默认主机', 'Default host'), selected: state.profileStrategy === 'default' }),
            el('option', { value: 'by-workdir', text: t('按项目目录', 'By workdir'), selected: state.profileStrategy === 'by-workdir' }),
            el('option', { value: 'by-session', text: t('按会话绑定', 'By session'), selected: state.profileStrategy === 'by-session' }),
          ]),
        ]),
      ]),
    );
  }

  function renderAll() {
    renderTopStrip();
    renderHero();
    renderMachineStrip();
    renderTabBar();
    renderControlPane();
    renderConnectPane();
    renderModelsPane();
    renderPrefsPane();
    renderToast();
  }

  // ---- Actions ----
  async function refreshAll({ quiet = false } = {}) {
    if (!quiet) {
      state.loading = true;
      renderAll();
    }
    try {
      const [sec, res] = await Promise.all([
        shared.fetchSecretsStatus().catch(() => null),
        rpc.rpcCall('ui/list_statuses', {}, 20000),
      ]);
      if (sec) state.secrets = sec;
      const activeIsCnb = state.connectBackend !== 'github';
      const activeHasCred = activeIsCnb ? isSecretSaved('cnb_token') : (isGhCliReady() || isGhPatSaved());
      if (!activeHasCred) {
        state.discoveredAccount = '';
        state.discoveredOwner = '';
        state.discoveredOwners = [];
        state.discoveredRepos = [];
        state.selectedRepo = '';
        state.pendingEmptyAttach = null;
        if (!activeIsCnb) state.ghLogin = '';
      }
      if (res) {
        state.profiles = Array.isArray(res.profiles) ? res.profiles : [];
        if (Number(res.maxConcurrentHosts) > 0) state.maxConcurrentHosts = Number(res.maxConcurrentHosts);
        state.defaultProfileId = res.defaultProfileId || state.profiles[0]?.id || '';
        state.boundDesktopProfileId = res.boundDesktopProfileId || state.defaultProfileId;
        state.defaultBackend = res.defaultBackend || 'cnb';
        if (res.backends?.github?.login) {
          state.ghLogin = String(res.backends.github.login).trim();
        }
        if (!state.connectBackendTouched && (res.defaultBackend === 'github' || res.defaultBackend === 'cnb')) {
          state.connectBackend = res.defaultBackend;
        }
        state.statusbarAutoDot = res.statusbarAutoDot !== false;
        state.autoOverlay = res.autoOverlay !== false;
        state.hybridEmbeddedChat = res.hybridEmbeddedChat || 'visible';
        state.profileStrategy = res.profileStrategy || 'default';
        state.defaultResolution = res.defaultResolution || '1920x1080';
        state.defaultCpus = res.defaultCpus || 4;
        if (res.panelTheme) applyTheme(res.panelTheme);
        if (!state.activeProfileId || !state.profiles.some((p) => p.id === state.activeProfileId)) {
          state.activeProfileId = state.defaultProfileId || state.profiles[0]?.id || '';
        }
        if (!state.profiles.length && state.tab === 'control') {
          state.tab = 'connect';
          state.newMachineName = isOrca() ? t('Orca 主力', 'Orca Main') : t('主力云桌面', 'Cloud Host');
        }
      }
    } catch (err) {
      if (!quiet) showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.loading = false;
      renderAll();
    }
    if (state.tab === 'models') void loadModelsState({ preserveDraft: quiet });
    if (state.tab === 'connect' && !state.discoveredRepos.length) void maybeDiscoverRepos();
  }

  async function loadModelsState({ preserveDraft = false } = {}) {
    const p = getActiveProfile();
    state.modelsLoading = true;
    renderModelsPane();
    try {
      const res = await rpc.rpcCall('ui/models_state', {
        profile: p?.id || '',
        backend: p?.backend || state.defaultBackend || 'cnb',
      }, 15000);
      if (res?.ok) {
        state.modelsData = res;
        if (res.liveVoice && !preserveDraft) {
          state.voiceDraft = {
            ...state.voiceDraft,
            enabled: Boolean(res.liveVoice.enabled),
            provider: res.liveVoice.provider || 'qwen',
            label: res.liveVoice.label || '千问 Qwen-Omni',
            model: res.liveVoice.model || '',
            voice: res.liveVoice.voice || 'Chelsie',
            wsUrl: res.liveVoice.wsUrl || '',
            reuseChatKey: res.liveVoice.reuseChatKey !== false,
            apiKey: '',
          };
        }
      }
    } catch (err) {
      if (!preserveDraft) showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.modelsLoading = false;
      renderModelsPane();
    }
  }

  async function handleSaveRename(profileId) {
    const clean = clampChars(state.renameDraft, MAX_NAME_LEN).trim();
    if (!clean) { showToast(t('云主机名称不能为空', 'Name cannot be empty'), 'err'); return; }
    state.busy = true;
    renderHero();
    try {
      await rpc.rpcCall('ui/mutate_profiles', { action: 'rename', profileId, label: clean }, 12000);
      state.renaming = false;
      showToast(t(`已重命名为「${clean}」`, `Renamed to "${clean}"`), 'ok');
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleOpenBoundDesktop(p) {
    state.busy = true;
    renderHero();
    try {
      if (isOrca()) {
        const res = await rpc.rpcCall('ui/open_viewer', { profile: p.id, openMode: 'orca-tab', split: 'right' }, 45000);
        state.boundDesktopProfileId = p.id;
        state.openBannerProfileId = p.id;
        const reused = Boolean(res?.previewResult?.reused);
        showToast(
          reused
            ? t(`已切回「${p.label || p.id}」的 Orca 分屏标签页`, `Focused Orca tab for "${p.label || p.id}"`)
            : t(`已在 Orca 分屏标签页打开「${p.label || p.id}」`, `Opened "${p.label || p.id}" in Orca split tab`),
          'ok',
        );
      } else {
        await rpc.rpcCall('ui/bind_desktop_profile', { profileId: p.id }, 10000);
        state.boundDesktopProfileId = p.id;
        state.openBannerProfileId = p.id;
        showToast(t(`已将内置画布切到「${p.label || p.id}」，点窗口右上角 🌐 或按 ⌘⌥⇧D 立即查看`, `Bound canvas to "${p.label || p.id}".`), 'ok');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleOpenViewerWindow(p) {
    state.busy = true;
    renderHero();
    try {
      await rpc.rpcCall('ui/open_viewer', { profile: p.id, openMode: 'window' }, 45000);
      showToast(t(`已在独立窗口打开「${p.label || p.id}」`, `Opened "${p.label || p.id}" in standalone window`), 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleOrcaControlToggle(profileId, targetOwner) {
    state.busy = true;
    renderControlPane();
    try {
      await rpc.rpcCall('ui/control', { profile: profileId, owner: targetOwner }, 30000);
      showToast(
        targetOwner === 'user'
          ? t('已切为人工接管（Agent 已暂停操作）', 'Human control active')
          : t('已将控制权交还给 Agent', 'Returned control to Agent'),
        'ok',
      );
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleOrcaClearOverlays(profileId) {
    state.busy = true;
    renderControlPane();
    try {
      await rpc.rpcCall('ui/overlay_clear', { profile: profileId }, 20000);
      showToast(t('已清除云桌面上的 Skydive 标注', 'Cleared Skydive overlays'), 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleWake(profileId) {
    state.wakingProfileId = profileId;
    renderAll();
    try {
      await rpc.rpcCall('ui/bind_desktop_profile', { profileId }, 8000).catch(() => {});
      if (isOrca()) {
        await rpc.rpcCall('ui/up', { profile: profileId, openViewer: true, openMode: 'orca-tab', split: 'right' }, 330000);
        state.openBannerProfileId = profileId;
        showToast(t('云主机已唤醒，已在 Orca 分屏标签页展开', 'Host ready & opened in Orca split tab.'), 'ok');
      } else {
        await rpc.rpcCall('ui/up', { profile: profileId, openViewer: false }, 180000);
        state.openBannerProfileId = profileId;
        showToast(t('云主机已唤醒，点窗口右上角 🌐 或按 ⌘⌥⇧D 秒开画面', 'Host is ready! Click 🌐 or press ⌘⌥⇧D.'), 'ok');
      }
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.wakingProfileId = '';
      renderAll();
    }
  }

  async function handleShutdown(profileId) {
    const prof = state.profiles.find((x) => x.id === profileId);
    const sn = String(prof?.workspaces?.[0]?.sn || '').trim();
    state.busy = true;
    renderAll();
    try {
      await rpc.rpcCall('ui/down', { profile: profileId, ...(sn ? { sn } : {}) }, 120000);
      if (state.openBannerProfileId === profileId) state.openBannerProfileId = '';
      showToast(t('已自动加密存档并安全关机', 'Archived & stopped safely'), 'ok');
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleSaveArchive(profileId) {
    const prof = state.profiles.find((x) => x.id === profileId);
    const sn = String(prof?.workspaces?.[0]?.sn || '').trim();
    state.busy = true;
    renderControlPane();
    try {
      await rpc.rpcCall('ui/save', { profile: profileId, ...(sn ? { sn } : {}) }, 120000);
      showToast(t('已完成加密存档快照', 'Encrypted snapshot saved'), 'ok');
      if (state.drawer === 'archives') void handleToggleDrawer('archives', { forceReload: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderControlPane();
    }
  }

  async function handleSetDefault(profileId) {
    state.busy = true;
    renderAll();
    try {
      await rpc.rpcCall('ui/mutate_profiles', { action: 'set_default', profileId }, 12000);
      showToast(t('已更新默认云主机', 'Default host updated'), 'ok');
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  let activeDeleteConfirmResolver = null;
  let activeDeleteExpectedText = '';

  function closeTwoStepDeleteModal(confirmed = false) {
    const modal = document.getElementById('confirm-delete-modal');
    if (modal) modal.hidden = true;
    activeDeleteExpectedText = '';
    const resolveFn = activeDeleteConfirmResolver;
    activeDeleteConfirmResolver = null;
    if (resolveFn) resolveFn(Boolean(confirmed));
  }

  function syncTwoStepDeleteReady() {
    const okBtn = document.getElementById('btn-ok-confirm-delete');
    if (!okBtn) return;
    if (activeDeleteExpectedText) {
      const inp = document.getElementById('confirm-delete-input');
      okBtn.disabled = String(inp?.value || '').trim() !== activeDeleteExpectedText;
    } else {
      const chk = document.getElementById('confirm-delete-check');
      okBtn.disabled = !Boolean(chk?.checked);
    }
  }

  function requestTwoStepDeleteConfirm({
    title,
    desc,
    targetName = '',
    targetSub = '',
    requireText = '',
    checkLabel = '',
    confirmLabel = '',
  } = {}) {
    closeTwoStepDeleteModal(false);
    const modal = document.getElementById('confirm-delete-modal');
    if (!modal) return Promise.resolve(false);
    const badgeEl = document.getElementById('confirm-delete-badge');
    const titleEl = document.getElementById('confirm-delete-title');
    const targetWrap = document.getElementById('confirm-delete-target');
    const targetNameEl = document.getElementById('confirm-delete-target-name');
    const targetSubEl = document.getElementById('confirm-delete-target-sub');
    const descEl = document.getElementById('confirm-delete-desc');
    const textWrap = document.getElementById('confirm-delete-text-wrap');
    const inputLabelEl = document.getElementById('confirm-delete-input-label');
    const inputEl = document.getElementById('confirm-delete-input');
    const checkWrap = document.getElementById('confirm-delete-check-wrap');
    const checkEl = document.getElementById('confirm-delete-check');
    const checkLabelEl = document.getElementById('confirm-delete-check-label');
    const cancelBtn = document.getElementById('btn-cancel-confirm-delete');
    const okBtn = document.getElementById('btn-ok-confirm-delete');

    if (badgeEl) badgeEl.textContent = t('两步验证', '2-Step Verify');
    if (titleEl) titleEl.textContent = title || t('确认删除', 'Confirm Delete');
    if (targetWrap) {
      targetWrap.hidden = !targetName;
      if (targetNameEl) targetNameEl.textContent = targetName;
      if (targetSubEl) targetSubEl.textContent = targetSub;
    }
    if (descEl) descEl.textContent = desc || '';

    activeDeleteExpectedText = String(requireText || '').trim();
    if (activeDeleteExpectedText) {
      if (textWrap) textWrap.hidden = false;
      if (checkWrap) checkWrap.hidden = true;
      if (inputLabelEl) {
        inputLabelEl.textContent = t(
          `第 2 步：输入「${activeDeleteExpectedText}」以解锁删除`,
          `Step 2: Type "${activeDeleteExpectedText}" to unlock`,
        );
      }
      if (inputEl) {
        inputEl.value = '';
        inputEl.placeholder = activeDeleteExpectedText;
      }
    } else {
      if (textWrap) textWrap.hidden = true;
      if (checkWrap) checkWrap.hidden = false;
      if (checkEl) checkEl.checked = false;
      if (checkLabelEl) {
        checkLabelEl.textContent = checkLabel || t('第 2 步：我确认执行此删除操作', 'Step 2: I confirm this deletion');
      }
    }

    if (cancelBtn) cancelBtn.textContent = t('取消', 'Cancel');
    if (okBtn) {
      okBtn.textContent = confirmLabel || t('确认删除', 'Delete');
      okBtn.disabled = true;
    }
    modal.hidden = false;
    setTimeout(() => {
      if (activeDeleteExpectedText) inputEl?.focus?.();
      else checkEl?.focus?.();
    }, 20);

    return new Promise((resolve) => {
      activeDeleteConfirmResolver = resolve;
    });
  }

  async function handleRemoveProfile(p) {
    if (!p || state.busy) return;
    const hostName = String(p.label || p.id || '').trim();
    const isLast = (state.profiles || []).length <= 1;
    const ok = await requestTwoStepDeleteConfirm({
      title: t(`移除本地档案「${hostName}」？`, `Remove "${hostName}"?`),
      targetName: hostName,
      targetSub: p.repo ? `${(p.backend || 'cnb').toUpperCase()} · ${p.repo}` : '',
      desc: isLast
        ? t(
            '这是最后一台本地云主机档案。仅解除本地绑定（云端私有仓与加密存档均完整保留），移除后再次打开云桌面需重新选仓或新建私仓。',
            'This is your last local host profile. Cloud repo & encrypted archives stay intact; reopening CloudDive will prompt you to pick or create a repo.',
          )
        : t(
            '仅移除本机档案绑定，云端私有仓与加密存档不会删除；后续可在「连接」页随时无损接回。',
            'Removes local profile only; cloud private repo & encrypted archives are preserved and can be reconnected anytime.',
          ),
      requireText: hostName,
      confirmLabel: t('确认移除档案', 'Remove Profile'),
    });
    if (!ok) return;
    state.busy = true;
    renderAll();
    try {
      await rpc.rpcCall('ui/mutate_profiles', { action: 'delete', profileId: p.id }, 12000);
      showToast(t(`已移除「${hostName}」（云端私有仓加密存档已保留）`, `Removed "${hostName}" (cloud archive preserved)`), 'ok');
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleUpdateSpec(profileId, patch) {
    state.busy = true;
    renderControlPane();
    try {
      const res = await rpc.rpcCall('ui/update_spec', { profile: profileId, ...patch }, 45000);
      if (patch.fpsMode !== undefined) {
        showToast(res?.liveFpsSwitched ? t(`推流帧率已热切为 ${res.fps}fps`, `FPS live-switched to ${res.fps}fps`) : t(`已保存帧率策略（${res?.fps || ''}fps）`, 'FPS preference saved'), 'ok');
      } else if (patch.resolution) {
        showToast(res?.liveResized ? t(`分辨率已热切为 ${res.liveResolution}`, `Live-resized to ${res.liveResolution}`) : t(`已保存分辨率 ${patch.resolution}`, 'Resolution saved'), 'ok');
      } else if (patch.cpus) {
        showToast(res?.restartRequired ? t(`已写入 ${patch.cpus} 核（自动 ${res.autoFps}fps），点上方「重启生效」`, `Saved ${patch.cpus}C; click Restart to apply`) : t(`已设为 ${patch.cpus} 核（自动 ${res?.autoFps || ''}fps）`, `Set to ${patch.cpus}C`), 'ok');
      }
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleRestartWithSpec(profileId) {
    const prof = state.profiles.find((x) => x.id === profileId);
    const sn = String(prof?.workspaces?.[0]?.sn || '').trim();
    state.wakingProfileId = profileId;
    renderAll();
    try {
      await rpc.rpcCall('ui/restart_with_spec', { profile: profileId, ...(sn ? { sn } : {}), openViewer: false }, 180000);
      showToast(t('已按新规格重启就绪', 'Restarted with new spec'), 'ok');
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.wakingProfileId = '';
      renderAll();
    }
  }

  async function handleToggleDrawer(kind, { forceReload = false } = {}) {
    if (!forceReload && state.drawer === kind) {
      state.drawer = '';
      renderControlPane();
      return;
    }
    state.drawer = kind;
    if (kind === 'archives') state.archivesData = null;
    if (kind === 'doctor') state.doctorData = null;
    renderControlPane();
    const p = getActiveProfile();
    if (!p) return;
    try {
      const res = await rpc.rpcCall(kind === 'archives' ? 'ui/archives' : 'ui/doctor', { profile: p.id }, 25000);
      if (state.drawer !== kind) return;
      if (kind === 'archives') state.archivesData = res;
      else state.doctorData = res;
      renderControlPane();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
      state.drawer = '';
      renderControlPane();
    }
  }

  // ---- Connect Actions ----
  async function handleSaveToken(backend) {
    const val = String(state.tokenDraft || '').trim();
    if (!val) { showToast(t('请先粘贴访问令牌', 'Please paste a token first'), 'err'); return; }
    state.busy = true;
    renderConnectPane();
    try {
      if (backend === 'cnb') {
        const pairRes = await shared.saveSecretPair('cnb_token', 'cnb_git_token', val, { isZh: isZh() });
        if (!pairRes.ok) throw new Error(pairRes.error || t('保存 CNB 令牌失败', 'Failed to save CNB token'));
      } else {
        const ghRes = await shared.saveSecretPair('github_token', 'github_sync_pat', val, { isZh: isZh() });
        if (!ghRes.ok) throw new Error(ghRes.error || t('保存 GitHub 令牌失败', 'Failed to save GitHub token'));
      }
      state.tokenDraft = '';
      state.rotatingToken = false;
      state.secrets = (await shared.fetchSecretsStatus().catch(() => null)) || state.secrets;
      rpc.postMessage({ type: 'settings-changed' });
      showToast(t(`令牌已安全存入 ${hostName()} 加密库`, 'Token saved securely'), 'ok');
      await maybeDiscoverRepos({ force: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderConnectPane();
    }
  }

  async function handleClearToken(backend) {
    const clean = backend === 'github' ? 'github' : 'cnb';
    if (state.busy) return;
    if (clean === 'github' && !isGhPatSaved()) return;
    const ok = await requestTwoStepDeleteConfirm({
      title: clean === 'cnb' ? t('清除 CNB 访问令牌？', 'Clear CNB Token?') : t('清除 GitHub 备用 PAT？', 'Clear GitHub Fallback PAT?'),
      targetName: clean === 'cnb' ? 'CNB_TOKEN' : 'GitHub PAT',
      targetSub: clean === 'cnb'
        ? t('主令牌 cnb_token + 同步副本 cnb_git_token', 'cnb_token + cnb_git_token')
        : t('备用 PAT github_token + 同步副本 github_sync_pat', 'github_token + github_sync_pat'),
      desc: clean === 'cnb'
        ? t(
            `将从 ${hostName()} 加密库移除 CNB 访问令牌及其同步副本（不会删除云端私有仓或加密存档），清除后可重新输入令牌或测试首次连接体验。`,
            `Removes your CNB token and sync copy from ${hostName()}'s vault. Cloud repos and encrypted archives stay intact.`,
          )
        : t(
            `将从 ${hostName()} 加密库移除你主动保存的 GitHub 备用 PAT（不影响本机 gh CLI 登录态与云端仓库）。`,
            `Removes your saved GitHub fallback PAT from ${hostName()}'s vault without affecting local gh login or cloud repos.`,
          ),
      checkLabel: clean === 'cnb'
        ? t('第 2 步：我确认清除本地保存的 CNB 访问令牌', 'Step 2: Confirm clearing the saved CNB token')
        : t('第 2 步：我确认清除本地保存的 GitHub 备用 PAT', 'Step 2: Confirm clearing the saved GitHub PAT'),
      confirmLabel: clean === 'cnb' ? t('确认清除令牌', 'Clear Token') : t('确认清除 PAT', 'Clear PAT'),
    });
    if (!ok) return;
    state.busy = true;
    renderConnectPane();
    try {
      const res = clean === 'cnb'
        ? await shared.deleteSecretPair('cnb_token', 'cnb_git_token', { isZh: isZh() })
        : await shared.deleteSecretPair('github_token', 'github_sync_pat', { isZh: isZh() });
      state.tokenDraft = '';
      state.rotatingToken = false;
      state.secrets = (await shared.fetchSecretsStatus().catch(() => null)) || state.secrets;
      resetConnectDiscoveryForBackend(clean);
      if (clean === 'github' && !isGhCliReady()) {
        state.ghLogin = '';
      }
      rpc.postMessage({ type: 'settings-changed' });
      if (!res.ok) {
        throw new Error(res.error || (clean === 'cnb' ? t('清除 CNB 令牌失败', 'Failed to clear CNB token') : t('清除 GitHub PAT 失败', 'Failed to clear GitHub PAT')));
      }
      showToast(
        clean === 'cnb' ? t('CNB 访问令牌已清除', 'CNB token cleared') : t('GitHub 备用 PAT 已清除', 'GitHub fallback PAT cleared'),
        'ok',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function maybeDiscoverRepos({ force = false } = {}) {
    const isCnb = state.connectBackend !== 'github';
    if (isCnb && !isSecretSaved('cnb_token')) return;
    if (state.discoverLoading || (!force && state.discoveredRepos.length > 0 && (state.discoveredOwners.length > 0 || state.discoveredOwner))) return;
    state.discoverLoading = true;
    renderConnectPane();
    try {
      const [ownerRes, repoRes] = await Promise.all([
        rpc.rpcCall('ui/discover_owner', { backend: state.connectBackend }, 15000).catch(() => null),
        rpc.rpcCall('ui/discover_account_repos', { backend: state.connectBackend }, 25000).catch(() => null),
      ]);
      const ownersMerged = [];
      for (const src of [ownerRes?.owners, repoRes?.owners]) {
        if (Array.isArray(src)) {
          for (const ow of src) {
            const clean = String(ow || '').trim();
            if (clean && !ownersMerged.includes(clean)) ownersMerged.push(clean);
          }
        }
      }
      const suggested = String(
        ownerRes?.suggestedOwner ||
        repoRes?.suggestedOwner ||
        ownerRes?.login ||
        ownerRes?.owner ||
        ownersMerged[0] ||
        '',
      ).trim();
      if (suggested && !ownersMerged.includes(suggested)) ownersMerged.unshift(suggested);
      state.discoveredOwners = ownersMerged;
      state.discoveredOwner = suggested;
      state.discoveredAccount = String(repoRes?.account?.login || ownerRes?.login || suggested || '').trim();
      if (!isCnb && state.discoveredAccount) state.ghLogin = state.discoveredAccount;
      state.needsOrgCreation = Boolean((ownerRes?.needsOrgCreation || repoRes?.needsOrgCreation) && ownersMerged.length === 0);
      if (!state.newRepoOwner && suggested) state.newRepoOwner = suggested;

      const list = Array.isArray(repoRes?.repos) ? repoRes.repos : [];
      state.discoveredRepos = list;
      if (list.length > 0) {
        const hasCurrent = state.selectedRepo && list.some((x) => String(x.slug || x.repo || x.fullName || x.path || '').trim() === state.selectedRepo);
        if (!hasCurrent) {
          const pick =
            list.find((x) => isCloudDivePrefixedLeaf(splitRepoSlug(x.slug || x.repo || x.fullName || x.path || '').leaf) && x.isCloudDive && !x.alreadyBoundProfileId) ||
            list.find((x) => x.isCloudDive && !x.alreadyBoundProfileId) ||
            list.find((x) => !x.alreadyBoundProfileId) ||
            list.find((x) => x.isCloudDive) ||
            list[0];
          const pickedSlug = String(pick?.slug || pick?.repo || pick?.fullName || pick?.path || '').trim();
          const pickedParts = splitRepoSlug(pickedSlug);
          state.selectedRepo = pickedSlug;
          if (!state.selectedOwnerFilter && pickedParts.owner) {
            state.selectedOwnerFilter = pickedParts.owner;
          }
          if (!state.newMachineNameEdited && pickedParts.leaf) {
            state.newMachineName = suggestHostNameFromLeaf(pickedParts.leaf);
          }
        }
      }
      if (!list.length) state.repoMode = 'create';
    } catch {} finally {
      state.discoverLoading = false;
      renderConnectPane();
    }
  }

  async function handleAttachRepo({ confirmInitEmpty = false } = {}) {
    const slug = String(state.selectedRepo || '').trim();
    if (!slug || !slug.includes('/')) { showToast(t('请选择或填写私有仓（如 owner/repo）', 'Select or enter a private repo'), 'err'); return; }
    state.busy = true;
    renderConnectPane();
    try {
      if (confirmInitEmpty) {
        await shared.ensureInitSecretsReady({ isZh: isZh() });
      }
      const { leaf } = splitRepoSlug(slug);
      const label = clampChars(state.newMachineName || suggestHostNameFromLeaf(leaf), MAX_NAME_LEN) || 'CloudDive';
      const existingIds = state.profiles.map((x) => x.id);
      const profileId = shared.deriveRepoProfileId(state.connectBackend, slug, existingIds);
      const res = await rpc.rpcCall('ui/attach_existing_repo', {
        backend: state.connectBackend,
        repo: slug,
        profileId,
        label,
        setDefault: state.newSetDefault || state.profiles.length === 0,
        ...(confirmInitEmpty ? { confirmInitEmpty: true } : {}),
      }, 60000);
      if (res?.needsInitConfirm) {
        state.pendingEmptyAttach = {
          slug,
          label,
          profileId,
          message: res.message || t('该私有仓尚未初始化 CloudDive 启动模板，确认后将写入模板并同步网关口令。', 'This private repo is not initialized yet. Confirm to bootstrap templates and sync gateway token.'),
        };
        showToast(t('请确认是否向该空私有仓写入 CloudDive 模板', 'Confirm initializing this empty private repo'), 'info');
        renderConnectPane();
        return;
      }
      if (res?.ok === false) {
        throw new Error(res.message || res.error || t('接入私有仓失败', 'Failed to attach private repo'));
      }
      state.pendingEmptyAttach = null;
      state.activeProfileId = profileId;
      state.tab = 'control';
      showToast(t(`已无损接入「${label}」`, `Attached "${label}"`), 'ok');
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  async function handleCreateRepo() {
    const owner = String(state.newRepoOwner || state.discoveredOwner || state.discoveredOwners[0] || '').trim().replace(/^\/+|\/+$/g, '');
    const leaf = resolveCreateRepoLeaf();
    if (!owner || !leaf) { showToast(t('请选择或填写所属组织/用户名与私有仓名称', 'Owner and repo name are required'), 'err'); return; }
    state.busy = true;
    renderConnectPane();
    try {
      await shared.ensureInitSecretsReady({ isZh: isZh() });
      const slug = `${owner}/${leaf}`;
      const label = clampChars(state.newMachineName || suggestHostNameFromLeaf(leaf), MAX_NAME_LEN) || 'CloudDive';
      const existingIds = state.profiles.map((x) => x.id);
      const profileId = shared.deriveRepoProfileId(state.connectBackend, slug, existingIds);
      await rpc.rpcCall('ui/init_repo', {
        backend: state.connectBackend,
        owner,
        repoName: leaf,
        repo: slug,
        profileId,
        label,
        cpus: state.defaultCpus || 4,
        resolution: state.defaultResolution || '1920x1080',
        setDefault: state.newSetDefault || state.profiles.length === 0,
      }, 120000);
      state.activeProfileId = profileId;
      state.tab = 'control';
      showToast(t(`已创建并初始化「${label}」`, `Created "${label}"`), 'ok');
      await refreshAll({ quiet: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  // ---- Model & Live Voice Actions ----
  async function handleTestDraftChatModel() {
    const d = state.chatDraft;
    state.testingChatId = '__draft__';
    state.chatTestResult = null;
    renderModelsPane();
    try {
      const p = getActiveProfile();
      const res = await rpc.rpcCall('ui/test_chat_model', {
        profile: p?.id || '',
        provider: d.provider,
        baseUrl: d.baseUrl,
        apiKey: d.apiKey,
        model: d.model,
      }, 20000);
      state.chatTestResult = res;
      if (Array.isArray(res?.models) && res.models.length > 0) {
        state.chatDiscoveredModels = res.models;
        if (!d.model && res.models[0]) d.model = res.models[0];
      }
    } catch (err) {
      state.chatTestResult = { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      state.testingChatId = '';
      renderModelsPane();
    }
  }

  async function handleTestSavedChatModel(m) {
    state.testingChatId = m.id;
    renderModelsPane();
    try {
      const p = getActiveProfile();
      const res = await rpc.rpcCall('ui/test_chat_model', {
        profile: p?.id || '',
        modelEntryId: m.id,
        provider: m.provider,
        baseUrl: m.baseUrl,
        model: m.model,
      }, 20000);
      showToast(res?.ok ? `✓ ${m.label}: ${res.message}` : `⚠ ${m.label}: ${res?.message || t('校验失败', 'Failed')}`, res?.ok ? 'ok' : 'err');
      await loadModelsState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.testingChatId = '';
      renderModelsPane();
    }
  }

  async function handleSaveNewChatModel() {
    const d = state.chatDraft;
    if (d.provider === 'custom' && !d.baseUrl.trim()) {
      showToast(t('自定义提供商必须填写 Base URL', 'Base URL is required for custom provider'), 'err');
      return;
    }
    if (!d.model.trim()) {
      showToast(t('请填写或点选模型 ID', 'Please specify a model ID'), 'err');
      return;
    }
    state.busy = true;
    renderModelsPane();
    try {
      const p = getActiveProfile();
      const res = await rpc.rpcCall('ui/save_chat_model', {
        profile: p?.id || '',
        provider: d.provider,
        label: d.label.trim() || d.model.trim(),
        baseUrl: d.baseUrl.trim(),
        model: d.model.trim(),
        visionModel: d.visionModel.trim(),
        apiKey: d.apiKey.trim(),
        setActive: true,
        verified: state.chatTestResult ? { ...state.chatTestResult, at: Date.now() } : undefined,
      }, 20000);
      state.showAddChatForm = false;
      state.chatDraft.apiKey = '';
      state.chatTestResult = null;
      state.chatDiscoveredModels = [];
      showToast(res?.hotPushed ? t('模型已保存并热切到运行中的云桌面', 'Saved & hot-pushed to running desktop') : t('模型已保存，将在开机时自动生效', 'Model saved for next boot'), 'ok');
      await loadModelsState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderModelsPane();
    }
  }

  async function handleSelectChatModel(id) {
    state.busy = true;
    renderModelsPane();
    try {
      const p = getActiveProfile();
      const res = await rpc.rpcCall('ui/select_chat_model', { id, profile: p?.id || '' }, 15000);
      showToast(res?.hotPushed ? t('已热切换云桌面当前对话模型', 'Hot-switched active chat model') : t('已切换默认对话模型', 'Active chat model updated'), 'ok');
      await loadModelsState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderModelsPane();
    }
  }

  async function handleDeleteChatModel(modelOrId) {
    const id = typeof modelOrId === 'string' ? modelOrId : String(modelOrId?.id || '');
    if (!id || state.busy) return;
    const modelObj = typeof modelOrId === 'object' && modelOrId
      ? modelOrId
      : (state.modelsData?.chatModels || []).find((x) => x.id === id);
    const label = String(modelObj?.label || id);
    const ok = await requestTwoStepDeleteConfirm({
      title: t(`删除对话模型「${label}」？`, `Delete model "${label}"?`),
      targetName: label,
      targetSub: [modelObj?.provider, modelObj?.model].filter(Boolean).join(' · '),
      desc: t(
        '将同时清除该模型保存在本地加密库中的 API Key，删除后如需再次使用需要重新填写 Key。',
        'This also removes the saved API key from your local encrypted vault.',
      ),
      checkLabel: t(`第 2 步：我确认删除「${label}」及其本地密钥`, `Step 2: Confirm deleting "${label}" and its local key`),
      confirmLabel: t('确认删除模型', 'Delete Model'),
    });
    if (!ok) return;
    state.busy = true;
    renderModelsPane();
    try {
      await rpc.rpcCall('ui/delete_chat_model', { id }, 12000);
      showToast(t('已删除该模型配置', 'Model deleted'), 'ok');
      await loadModelsState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderModelsPane();
    }
  }

  async function handleTestLiveVoice() {
    const lv = state.voiceDraft;
    state.testingVoice = true;
    state.voiceTestResult = null;
    renderModelsPane();
    try {
      const res = await rpc.rpcCall('ui/test_live_voice', {
        provider: lv.provider,
        wsUrl: lv.provider === 'custom' ? lv.wsUrl.trim() : '',
        apiKey: lv.apiKey.trim(),
        model: lv.model.trim(),
        voice: lv.voice,
        reuseChatKey: lv.reuseChatKey,
      }, 18000);
      state.voiceTestResult = res;
    } catch (err) {
      state.voiceTestResult = { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      state.testingVoice = false;
      renderModelsPane();
    }
  }

  async function handleSaveLiveVoice({ quiet = false } = {}) {
    const lv = state.voiceDraft;
    if (!quiet) {
      state.busy = true;
      renderModelsPane();
    }
    try {
      const p = getActiveProfile();
      const res = await rpc.rpcCall('ui/save_live_voice', {
        profile: p?.id || '',
        enabled: lv.enabled,
        provider: lv.provider,
        label: lv.label,
        model: lv.model.trim(),
        voice: lv.voice,
        wsUrl: lv.provider === 'custom' ? lv.wsUrl.trim() : '',
        reuseChatKey: lv.reuseChatKey,
        ...(lv.apiKey.trim() ? { apiKey: lv.apiKey.trim() } : {}),
      }, 18000);
      lv.apiKey = '';
      if (!quiet) {
        showToast(res?.hotPushed ? t('语音配置已保存并热生效到云桌面', 'Voice config hot-pushed') : t('语音配置已保存', 'Voice config saved'), 'ok');
      }
      await loadModelsState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderModelsPane();
    }
  }

  async function handleClearLiveKey(provider) {
    if (!provider || state.busy) return;
    const spec = VOICE_CATALOG.find((x) => x.id === provider);
    const provLabel = spec?.label || provider;
    const ok = await requestTwoStepDeleteConfirm({
      title: t(`清除「${provLabel}」独立语音密钥？`, `Clear "${provLabel}" voice key?`),
      targetName: provLabel,
      targetSub: t('实时语音独立 API Key', 'Independent Live Voice API Key'),
      desc: t(
        '将从本地加密库中永久移除该语音提供商的独立 API Key；清除后需重新填写密钥或复用同厂商对话 Key。',
        'Removes the independent voice API key from your local encrypted vault.',
      ),
      checkLabel: t(`第 2 步：我确认清除「${provLabel}」独立语音密钥`, `Step 2: Confirm clearing "${provLabel}" voice key`),
      confirmLabel: t('确认清除密钥', 'Clear Key'),
    });
    if (!ok) return;
    state.busy = true;
    renderModelsPane();
    try {
      await rpc.rpcCall('ui/clear_live_voice_key', { provider }, 10000);
      showToast(t('已清除独立语音密钥', 'Voice key cleared'), 'ok');
      await loadModelsState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      state.busy = false;
      renderModelsPane();
    }
  }

  // ---- Prefs & Theme ----
  async function handleSetTheme(mode) {
    applyTheme(mode);
    renderPrefsPane();
    await handleUpdatePref({ panel_theme: mode }, { silent: true });
  }

  async function handleUpdatePref(patch, { silent = false } = {}) {
    try {
      await rpc.rpcCall('ui/update_preferences', patch, 15000);
      if (patch.statusbar_auto_dot !== undefined) state.statusbarAutoDot = patch.statusbar_auto_dot;
      if (patch.auto_overlay !== undefined) state.autoOverlay = patch.auto_overlay;
      if (patch.hybrid_embedded_chat !== undefined) state.hybridEmbeddedChat = patch.hybrid_embedded_chat;
      if (patch.default_cpus !== undefined) state.defaultCpus = patch.default_cpus;
      if (patch.profile_strategy !== undefined) state.profileStrategy = patch.profile_strategy;
      if (!silent) showToast(t('偏好已保存', 'Preference saved'), 'ok');
      renderPrefsPane();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  // ---- Guide Modal ----
  function openCnbGuide() {
    const modal = document.getElementById('cnb-guide-modal');
    if (modal) modal.hidden = false;
  }

  function bindStaticEvents() {
    // Scrollbar reveal contract (.is-scrolling for 2s)
    const scrollEl = document.getElementById('panel-scroll');
    let scrollTimer = null;
    scrollEl?.addEventListener('scroll', () => {
      scrollEl.classList.add('is-scrolling');
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => scrollEl.classList.remove('is-scrolling'), 2000);
    }, { passive: true });

    document.getElementById('btn-online-summary')?.addEventListener('click', () => {
      if (state.profiles.filter(isProfileOnline).length >= 2) {
        state.showRunningAlert = !state.showRunningAlert;
        renderTopStrip();
      }
    });
    document.getElementById('btn-quick-theme')?.addEventListener('click', () => {
      const effectiveDark = state.panelTheme === 'dark' || (state.panelTheme === 'auto' && (state.hostDark || window.matchMedia?.('(prefers-color-scheme: dark)')?.matches));
      void handleSetTheme(effectiveDark ? 'light' : 'dark');
    });
    document.getElementById('btn-top-refresh')?.addEventListener('click', () => void refreshAll());
    document.getElementById('btn-toast-close')?.addEventListener('click', () => { state.toast = null; renderToast(); });

    document.querySelectorAll('.cd-seg-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.tab || 'control';
        state.tab = next;
        renderTabBar();
        if (next === 'models') void loadModelsState();
        if (next === 'connect' && !state.discoveredRepos.length) void maybeDiscoverRepos();
      });
    });

    const modal = document.getElementById('cnb-guide-modal');
    let zoomed = false;
    function closeCnbGuide() {
      if (modal) modal.hidden = true;
      zoomed = false;
      const img = document.getElementById('cnb-guide-img');
      if (img) img.style.transform = '';
      const zBtn = document.getElementById('btn-zoom-cnb-guide');
      if (zBtn) zBtn.textContent = t('放大查看', 'Zoom In');
      const wrap = document.getElementById('cnb-guide-img-wrap');
      if (wrap) { wrap.scrollTop = 0; wrap.scrollLeft = 0; }
    }
    document.getElementById('btn-close-cnb-guide')?.addEventListener('click', closeCnbGuide);
    modal?.addEventListener('click', (e) => { if (e.target === modal) closeCnbGuide(); });
    document.getElementById('btn-zoom-cnb-guide')?.addEventListener('click', (e) => {
      zoomed = !zoomed;
      const img = document.getElementById('cnb-guide-img');
      if (img) {
        img.style.transform = zoomed ? 'scale(1.5)' : '';
        img.style.transformOrigin = 'top left';
      }
      e.target.textContent = zoomed ? t('还原尺寸', 'Reset Zoom') : t('放大查看', 'Zoom In');
    });

    const delModal = document.getElementById('confirm-delete-modal');
    document.getElementById('btn-close-confirm-delete')?.addEventListener('click', () => closeTwoStepDeleteModal(false));
    document.getElementById('btn-cancel-confirm-delete')?.addEventListener('click', () => closeTwoStepDeleteModal(false));
    delModal?.addEventListener('click', (e) => { if (e.target === delModal) closeTwoStepDeleteModal(false); });
    document.getElementById('confirm-delete-input')?.addEventListener('input', syncTwoStepDeleteReady);
    document.getElementById('confirm-delete-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        syncTwoStepDeleteReady();
        const okBtn = document.getElementById('btn-ok-confirm-delete');
        if (okBtn && !okBtn.disabled) {
          e.preventDefault();
          closeTwoStepDeleteModal(true);
        }
      }
    });
    document.getElementById('confirm-delete-check')?.addEventListener('change', syncTwoStepDeleteReady);
    document.getElementById('btn-ok-confirm-delete')?.addEventListener('click', () => {
      syncTwoStepDeleteReady();
      const okBtn = document.getElementById('btn-ok-confirm-delete');
      if (okBtn && !okBtn.disabled) closeTwoStepDeleteModal(true);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (delModal && !delModal.hidden) {
        e.preventDefault();
        closeTwoStepDeleteModal(false);
      } else if (modal && !modal.hidden) {
        e.preventDefault();
        closeCnbGuide();
      }
    });
  }

  function localizeStaticDom() {
    document.documentElement.lang = isZh() ? 'zh-CN' : 'en';
    document.title = t('CloudDive 控制台', 'CloudDive Console');
    const setText = (id, zh, en) => {
      const node = document.getElementById(id);
      if (node) node.textContent = t(zh, en);
    };
    const setAttr = (id, attr, zh, en) => {
      const node = document.getElementById(id);
      if (node) node.setAttribute(attr, t(zh, en));
    };
    setAttr('btn-top-refresh', 'title', '刷新云主机状态', 'Refresh host status');
    setAttr('btn-top-refresh', 'aria-label', '刷新云主机状态', 'Refresh host status');
    setAttr('btn-toast-close', 'aria-label', '关闭提示', 'Dismiss notice');
    const tabNav = document.querySelector('.cd-seg-tabs');
    if (tabNav) tabNav.setAttribute('aria-label', t('CloudDive 功能区', 'CloudDive sections'));
    setText('tab-btn-control', '控制', 'Control');
    setText('tab-btn-connect', '连接', 'Connect');
    setText('tab-btn-models', '模型', 'Models');
    setText('tab-btn-prefs', '偏好', 'Prefs');
    setText('cnb-guide-title', 'CNB 访问令牌勾选参考', 'CNB Token Scope Guide');
    setAttr('btn-close-cnb-guide', 'aria-label', '关闭', 'Close');
    setText('cnb-guide-caption', '资源范围选「全部」，下面每行把最右边一列点满即可（介意删除可跳过 *-delete）。', 'Select "All" resources and enable the rightmost column on every row (skip *-delete if preferred).');
    setAttr('cnb-guide-img', 'alt', 'CNB 令牌权限勾选示意图', 'CNB token scopes guide');
    setText('btn-zoom-cnb-guide', '放大查看', 'Zoom In');
    setText('cnb-guide-console-link', '前往 CNB 创建令牌 ↗', 'Create CNB Token ↗');
    setText('confirm-delete-badge', '两步验证', '2-Step Confirm');
    setAttr('btn-close-confirm-delete', 'aria-label', '关闭', 'Close');
    setText('btn-cancel-confirm-delete', '取消', 'Cancel');
  }

  async function init() {
    bindStaticEvents();
    if (isOrca()) {
      try {
        if (window.orca?.locale) state.locale = window.orca.locale;
        state.hostDark = document.documentElement.classList.contains('dark');
        if (typeof window.orca?.on === 'function') {
          window.orca.on('theme', (ev) => {
            state.hostDark = ev?.colorScheme === 'dark';
            applyTheme(state.panelTheme);
          });
        }
        // Intercept external links in Orca's zero-network sandboxed panel frame
        document.addEventListener('click', (ev) => {
          const anchor = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('a[href]') : null;
          if (!anchor) return;
          const href = String(anchor.getAttribute('href') || '').trim();
          if (/^https?:\/\//i.test(href) && typeof window.orca?.shell?.openExternal === 'function') {
            ev.preventDefault();
            void window.orca.shell.openExternal(href).catch(() => {});
          }
        });
      } catch {}
    } else {
      try {
        const ctxRes = await fetch('/app-context');
        if (ctxRes.ok) {
          const ctx = await ctxRes.json();
          if (ctx?.locale) state.locale = ctx.locale;
          if (ctx?.theme === 'dark') state.hostDark = true;
        }
      } catch {}
    }
    localizeStaticDom();
    applyTheme(state.panelTheme);
    renderAll();
    await refreshAll();

    // Auto-refresh online/offline dots every 25s while panel is visible and user is not editing forms/modals
    setInterval(() => {
      const activeTag = document.activeElement?.tagName;
      const isEditingInput = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
      const modalOpen =
        document.getElementById('cnb-guide-modal')?.hidden === false ||
        document.getElementById('confirm-delete-modal')?.hidden === false;
      if (
        document.visibilityState === 'visible' &&
        !state.busy &&
        !state.wakingProfileId &&
        !state.renaming &&
        !state.showAddChatForm &&
        !state.rotatingToken &&
        !isEditingInput &&
        !modalOpen
      ) {
        void refreshAll({ quiet: true });
      }
    }, 25000);
  }

  void init();
})();
