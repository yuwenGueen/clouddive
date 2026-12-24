import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'cindy-clouddive');
const workerMod = require(path.join(PLUGIN_DIR, 'node', 'worker.cjs'));

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, relPath), 'utf8'));
}

function resolveJsonPointer(obj, pointer) {
  if (pointer === '') return obj;
  const parts = pointer.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

test('manifest v1.1.0, assets, templates, mcpApps, secretBindings, manuals, and locales satisfy Cindy v3 contracts', () => {
  const manifest = readJson('ghost.json');
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.id, 'clouddive');
  assert.equal(manifest.version, '1.1.0');
  assert.equal(typeof manifest.releaseNotes, 'string');
  assert.ok(manifest.releaseNotes.length > 10);
  assert.equal(manifest.entry, 'main.js');
  assert.equal(manifest.settingsHtml, 'ui/settings.html');
  assert.equal(manifest.mainView?.html, 'ui/workspace.html');
  assert.equal(manifest.mainView?.navIcon, 'assets/nav.svg');
  assert.equal(manifest.node?.entry, 'node/worker.cjs');
  assert.equal(manifest.node?.protocol, 'json-rpc-stdio');
  assert.equal(manifest.card?.externalLinks, true);

  // All 9 legacy tool names preserved + 2 app-only UI tools
  const toolNames = manifest.tools.map((t) => t.name);
  for (const requiredTool of [
    'clouddive_up', 'clouddive_status', 'clouddive_open_viewer', 'clouddive_handoff',
    'clouddive_web_search', 'clouddive_browser', 'clouddive_desktop', 'clouddive_exec', 'clouddive_manage',
  ]) {
    assert.ok(toolNames.includes(requiredTool), `Missing backward-compatible tool: ${requiredTool}`);
  }
  assert.deepEqual(manifest.mcpApps?.ui?.tools?.clouddive_ui_state?.visibility, ['app']);
  assert.deepEqual(manifest.mcpApps?.ui?.tools?.clouddive_ui_action?.visibility, ['app']);

  // Statusbar trailing popover contribution & view
  const uiRes = manifest.mcpApps?.ui?.resources || [];
  assert.equal(uiRes.length, 1);
  assert.equal(uiRes[0].uri, 'ui://clouddive/quick-browser');
  assert.equal(uiRes[0].file, 'ui/quick-browser.html');
  assert.equal(uiRes[0].localOnly, true);

  const views = manifest.mcpApps?.host?.views || [];
  assert.ok(views.some((v) => v.id === 'quick-browser' && v.resourceUri === 'ui://clouddive/quick-browser' && v.scope === 'task'));
  const contribs = manifest.mcpApps?.host?.contributions || [];
  assert.ok(
    contribs.some(
      (c) =>
        c.id === 'statusbar-browser' &&
        c.position === 'statusbar.trailing' &&
        c.presentation === 'popover' &&
        c.view === 'quick-browser',
    ),
    'Missing statusbar.trailing popover contribution',
  );

  // node.secretBindings: <=4 entries, non-empty methods, ZERO key collision with network.secrets
  const networkSecretKeys = new Set((manifest.network?.secrets || []).map((s) => s.key));
  const bindings = manifest.node?.secretBindings || [];
  assert.ok(bindings.length >= 3 && bindings.length <= 4);
  const bindingKeys = new Set();
  for (const b of bindings) {
    assert.match(b.key, /^[a-z][a-z0-9_]{0,31}$/);
    assert.equal(networkSecretKeys.has(b.key), false, `secretBinding '${b.key}' collides with network.secrets`);
    assert.equal(bindingKeys.has(b.key), false, `Duplicate secretBinding key '${b.key}'`);
    bindingKeys.add(b.key);
    assert.ok(Array.isArray(b.methods) && b.methods.length >= 1 && b.methods.length <= 16);
  }

  // All declared relative files + bundled templates must exist
  const expectedFiles = [
    manifest.entry,
    manifest.icon,
    manifest.settingsHtml,
    manifest.mainView.html,
    manifest.mainView.navIcon,
    manifest.node.entry,
    uiRes[0].file,
    'templates/cnb.yml',
    'templates/web_trigger.yml',
    'templates/api_trigger.yml',
    'templates/devcontainer.json',
    ...Object.values(manifest.readme),
    ...Object.values(manifest.locales),
    ...manifest.manual.items.map((m) => path.join(m.dir, 'MANUAL.md')),
  ];
  for (const rel of expectedFiles) {
    const abs = path.join(PLUGIN_DIR, rel);
    assert.ok(fs.existsSync(abs), `Missing declared plugin file: ${rel}`);
  }

  // Brand icon <= 180 KiB
  const iconBytes = fs.statSync(path.join(PLUGIN_DIR, manifest.icon)).size;
  assert.ok(iconBytes > 0 && iconBytes <= 180 * 1024, `icon size out of bounds: ${iconBytes}`);

  // Dual-theme nav SVG hygiene
  const navSvg = fs.readFileSync(path.join(PLUGIN_DIR, manifest.mainView.navIcon), 'utf8');
  assert.ok(Buffer.byteLength(navSvg, 'utf8') <= 6144, 'nav.svg exceeds 6 KiB');
  assert.match(navSvg, /viewBox=/);
  assert.match(navSvg, /prefers-color-scheme:\s*dark/);
  assert.doesNotMatch(navSvg, /currentColor/i, 'nav.svg must not use currentColor');
  assert.doesNotMatch(navSvg, /<script|<image|<foreignObject/i);

  // mcpApps.host.settings checks
  const hostSettings = manifest.mcpApps?.host?.settings || [];
  assert.ok(hostSettings.length >= 7);
  const resSetting = hostSettings.find((s) => s.id === 'default_resolution');
  assert.equal(resSetting?.default, '1920x1080');
  const stratSetting = hostSettings.find((s) => s.id === 'profile_strategy');
  assert.ok(stratSetting?.options?.some((o) => o.value === 'by-session'), 'profile_strategy should include by-session');
  for (const s of hostSettings) {
    assert.match(s.id, /^[a-z][a-z0-9_-]{0,63}$/, `Invalid setting id: ${s.id}`);
    assert.equal(typeof s.default, s.type);
    if (s.options) {
      assert.ok(s.options.some((o) => o.value === s.default), `default not in options for ${s.id}`);
    }
  }

  // Locales parity
  const toolMap = new Map(manifest.tools.map((t) => [t.name, t]));
  for (const locFile of Object.values(manifest.locales)) {
    const loc = readJson(locFile);
    assert.equal('releaseNotes' in loc, false, `${locFile} must not contain releaseNotes`);
    for (const [toolName, tLoc] of Object.entries(loc.tools || {})) {
      const baseTool = toolMap.get(toolName);
      assert.ok(baseTool, `Unknown tool '${toolName}' in ${locFile}`);
      for (const ptr of Object.keys(tLoc.parameters || {})) {
        const target = resolveJsonPointer(baseTool.parameters, ptr);
        assert.ok(target !== undefined, `Dangling parameter pointer '${ptr}' for ${toolName} in ${locFile}`);
      }
    }
    for (const sk of Object.keys(loc.network?.secrets || {})) {
      assert.ok(networkSecretKeys.has(sk), `Unknown network secret '${sk}' in ${locFile}`);
    }
    for (const bk of Object.keys(loc.node?.secretBindings || {})) {
      assert.ok(bindingKeys.has(bk), `Unknown node.secretBindings key '${bk}' in ${locFile}`);
    }
  }
});

test('UI pages obey Cindy sandbox CSP, MCP Apps protocol, theming, locale, and secret rules', () => {
  for (const htmlRel of ['ui/settings.html', 'ui/workspace.html']) {
    const html = fs.readFileSync(path.join(PLUGIN_DIR, htmlRel), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${htmlRel} must not contain inline <script>`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${htmlRel} must not contain inline event handlers`);
    assert.doesNotMatch(html, /target\s*=\s*["']_blank["']/i, `${htmlRel} must not use target="_blank"`);
  }

  for (const jsRel of ['ui/settings.js', 'ui/workspace.js']) {
    const js = fs.readFileSync(path.join(PLUGIN_DIR, jsRel), 'utf8');
    assert.doesNotMatch(js, /navigator\.language/i, `${jsRel} must not read navigator.language`);
    assert.doesNotMatch(js, /window\.open\s*\(/i, `${jsRel} must not call window.open`);
    assert.match(js, /fetch\(\s*['"]\/app-context['"]\s*\)/, `${jsRel} must load locale from /app-context`);
    assert.match(js, /fetch\(\s*['"]\/wake['"]\s*\)/, `${jsRel} must wake brain via /wake`);
  }

  // Statusbar popover MCP Apps contract
  const popHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/quick-browser.html'), 'utf8');
  assert.match(popHtml, /import\s*\{\s*App\s*\}\s*from\s*['"]@modelcontextprotocol\/ext-apps['"]/);
  assert.doesNotMatch(popHtml, /importmap|unpkg\.com|cdn\.jsdelivr/i, 'Popover must use Cindy built-in SDK, not CDN');
  assert.doesNotMatch(popHtml, /navigator\.language/i, 'Popover must follow host locale');
  assert.doesNotMatch(popHtml, /innerHTML\s*=/i, 'Popover must avoid innerHTML injection');
  assert.match(popHtml, /onhostcontextchanged/);
  assert.match(popHtml, /onteardown/);
  assert.match(popHtml, /timeout:\s*10_000/);

  const wsCss = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/workspace.css'), 'utf8');
  assert.match(wsCss, /background-color:\s*transparent/, 'mainView root must stay transparent for wallpaper');
  assert.doesNotMatch(wsCss, /color-scheme\s*:/i, 'must not hardcode color-scheme');

  const setCss = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/settings.css'), 'utf8');
  assert.doesNotMatch(setCss, /color-scheme\s*:/i, 'must not hardcode color-scheme');
  assert.doesNotMatch(setCss, /100vh/i, 'settings.css should let auto-resize compute height naturally');
});

test('worker.cjs losslessly patches .cnb.yml, protects archive keys, and runs zero-CLI CNB/GitHub syncs', async () => {
  // 1. Lossless patchCnbYamlSpec preserves comments, anchors, triggers
  const sampleYaml = fs.readFileSync(path.join(PLUGIN_DIR, 'templates', 'cnb.yml'), 'utf8');
  const patched = workerMod.patchCnbYamlSpec(sampleYaml, { cpus: 8, resolution: '2560x1440' });
  assert.deepEqual(patched.changes, ['cpus', 'resolution']);
  assert.match(patched.text, /cpus: 8/);
  assert.match(patched.text, /CLOUDDIVE_RESOLUTION: "2560x1440"/);
  assert.match(patched.text, /web_trigger_clouddive_preview/);
  assert.match(patched.text, /# 将本文件复制到/);

  // Idempotent when already matching
  const again = workerMod.patchCnbYamlSpec(patched.text, { cpus: 8, resolution: '2560x1440' });
  assert.deepEqual(again.changes, []);

  // 2. mergeCnbSecretsYaml merges allow_slugs and guards archive key rotation
  const merged1 = workerMod.mergeCnbSecretsYaml('', {
    CLOUDDIVE_API_TOKEN: 'api-token-0123456789abcdef',
    CLOUDDIVE_ARCHIVE_KEY: 'archive-key-0123456789abcdef',
  }, { allowSlugs: ['acme/desk-a'], isNewFile: true });
  assert.equal(merged1.changed, true);
  assert.match(merged1.text, /allow_slugs: \["acme\/desk-a"\]/);
  assert.match(merged1.text, /CLOUDDIVE_API_TOKEN: "api-token-0123456789abcdef"/);

  // Silent rotation refused when archive key differs without force
  assert.throws(
    () =>
      workerMod.mergeCnbSecretsYaml(merged1.text, {
        CLOUDDIVE_API_TOKEN: 'api-token-0123456789abcdef',
        CLOUDDIVE_ARCHIVE_KEY: 'different-archive-key-9999999',
      }, { allowSlugs: ['acme/desk-b'] }),
    /SECURITY REFUSAL.*CLOUDDIVE_ARCHIVE_KEY/,
  );

  // Adding a second allow_slug with same archive key succeeds
  const merged2 = workerMod.mergeCnbSecretsYaml(merged1.text, {
    CLOUDDIVE_API_TOKEN: 'api-token-0123456789abcdef',
    CLOUDDIVE_ARCHIVE_KEY: 'archive-key-0123456789abcdef',
  }, { allowSlugs: ['acme/desk-b'] });
  assert.match(merged2.text, /"acme\/desk-a", "acme\/desk-b"/);

  // 3. Real bare-git repository test for cnb/bootstrap_repo, cnb/sync_secrets, cnb/patch_spec
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-cnb-git-test-'));
  try {
    const runnerBare = path.join(tmp, 'acme', 'my-desk.git');
    const secretsBare = path.join(tmp, 'acme', 'secrets.git');
    fs.mkdirSync(runnerBare, { recursive: true });
    fs.mkdirSync(secretsBare, { recursive: true });
    execFileSync('git', ['init', '--bare', runnerBare]);
    execFileSync('git', ['init', '--bare', secretsBare]);
    const fileBase = `file://${tmp}`;

    const secretBag = {
      cnb_git_token: 'cnb-super-secret-token-12345',
      gateway_sync_token: 'gw-super-secret-token-123456',
      archive_key: 'arch-super-secret-key-123456',
    };

    const syncRes = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      {
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive.yml',
        allowSlugs: ['acme/my-desk'],
        _testGitBaseUrl: fileBase,
        _testSkipAnonymousCheck: true,
      },
      { secrets: secretBag },
    );
    assert.equal(syncRes.synced, true);
    assert.equal(syncRes.created, true);

    const bootRes = await workerMod.handleRpcMethod(
      'cnb/bootstrap_repo',
      {
        repo: 'acme/my-desk',
        branch: 'main',
        secretsFileUrl: 'https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml',
        cpus: 4,
        resolution: '1920x1080',
        _testGitBaseUrl: fileBase,
      },
      { secrets: secretBag },
    );
    assert.equal(bootRes.ok, true);
    assert.deepEqual(bootRes.written.sort(), ['.cnb.yml', '.cnb/api_trigger.yml', '.cnb/web_trigger.yml']);

    const patchRes = await workerMod.handleRpcMethod(
      'cnb/patch_spec',
      {
        repo: 'acme/my-desk',
        branch: 'main',
        cpus: 8,
        resolution: '1920x1200',
        _testGitBaseUrl: fileBase,
      },
      { secrets: secretBag },
    );
    assert.equal(patchRes.updated, true);
    assert.deepEqual(patchRes.changes, ['cpus', 'resolution']);

    // Verify pushed .cnb.yml content directly from bare repo
    const pushedYml = execFileSync('git', ['--git-dir', runnerBare, 'show', 'main:.cnb.yml'], { encoding: 'utf8' });
    assert.match(pushedYml, /cpus: 8/);
    assert.match(pushedYml, /CLOUDDIVE_RESOLUTION: "1920x1200"/);

    // 4. Mock gh binary test for github/sync_secrets (verifies stdin piping, never argv)
    const fakeGh = path.join(tmp, 'fake-gh.sh');
    const ghLog = path.join(tmp, 'gh-calls.log');
    fs.writeFileSync(
      fakeGh,
      `#!/bin/sh\nVAL=$(cat)\necho "ARGS=$* LEN=\${#VAL}" >> "${ghLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const ghSync = await workerMod.handleRpcMethod(
      'github/sync_secrets',
      { repo: 'octo/private-desk', _testGhBin: fakeGh },
      { secrets: secretBag },
    );
    assert.equal(ghSync.synced, true);
    assert.deepEqual(ghSync.syncedNames, ['CLOUDDIVE_API_TOKEN', 'CLOUDDIVE_ARCHIVE_KEY']);
    const logContent = fs.readFileSync(ghLog, 'utf8');
    assert.match(logContent, /secret set CLOUDDIVE_API_TOKEN --app codespaces -R octo\/private-desk LEN=28/);
    assert.match(logContent, /secret set CLOUDDIVE_ARCHIVE_KEY --app codespaces -R octo\/private-desk LEN=28/);
    assert.doesNotMatch(logContent, /gw-super-secret/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('node/worker.cjs scans non-secret profiles without ever leaking secrets.env', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-cindy-home-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'config.env'),
      'CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/runner-default\nCLOUDDIVE_RESOLUTION=1920x1080\nCNB_TOKEN=SHOULD_BE_IGNORED_TOKEN\n',
    );
    fs.writeFileSync(
      path.join(tmp, 'secrets.env'),
      'CNB_TOKEN=SUPER_SECRET_CNB_VALUE\nCLOUDDIVE_API_TOKEN=SUPER_SECRET_GATEWAY_VALUE\n',
    );
    const profDir = path.join(tmp, 'projects', 'team-a', 'profiles', 'dev');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(
      path.join(profDir, 'config.env'),
      'CLOUDDIVE_BACKEND=github\nCLOUDDIVE_REPO=demo-org/runner-gh\nCLOUDDIVE_GITHUB_MACHINE=standardLinux32gb\nCLOUDDIVE_CPUS=8\n',
    );
    fs.writeFileSync(path.join(profDir, 'secrets.env'), 'GITHUB_TOKEN=SUPER_SECRET_GH_TOKEN\n');

    const res = workerMod.scanCloudDiveHome(tmp);
    assert.equal(res.homeExists, true);
    assert.equal(res.profiles.length, 2);
    const serialized = JSON.stringify(res);
    assert.doesNotMatch(serialized, /SUPER_SECRET_/);
    assert.doesNotMatch(serialized, /SHOULD_BE_IGNORED_TOKEN/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('node/worker.cjs confines local file read/write strictly inside realpath workdir', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-cindy-wd-'));
  const workdir = path.join(base, 'repo');
  const outside = path.join(base, 'outside.txt');
  fs.mkdirSync(workdir, { recursive: true });
  fs.writeFileSync(outside, 'secret outside content');
  fs.symlinkSync(outside, path.join(workdir, 'escape-link.txt'));

  try {
    const wr = workerMod.writeWorkdirTextFile({ workdir, localPath: 'notes/report.md', content: '# Hello CloudDive\n' });
    assert.equal(wr.localPath, 'notes/report.md');
    const rd = workerMod.readWorkdirTextFile({ workdir, localPath: 'notes/report.md' });
    assert.equal(rd.content, '# Hello CloudDive\n');

    assert.throws(() => workerMod.readWorkdirTextFile({ workdir, localPath: '../outside.txt' }), /outside|traversal|forbidden/i);
    assert.throws(() => workerMod.readWorkdirTextFile({ workdir, localPath: '/etc/passwd' }), /relative/i);
    assert.throws(() => workerMod.readWorkdirTextFile({ workdir, localPath: 'escape-link.txt' }), /escaping|forbidden/i);
    assert.throws(() => workerMod.writeWorkdirTextFile({ workdir, localPath: '../evil.txt', content: 'x' }), /outside|traversal|forbidden/i);
    assert.throws(() => workerMod.writeWorkdirTextFile({ workdir, localPath: 'bin.dat', content: 'abc\u0000def' }), /binary/i);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('node/worker.cjs speaks JSON-RPC 2.0 over stdio', async () => {
  const child = spawn(process.execPath, [path.join(PLUGIN_DIR, 'node', 'worker.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  const replies = [];
  child.stdout.on('data', (chunk) => {
    out += chunk.toString('utf8');
    const lines = out.split('\n');
    out = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) replies.push(JSON.parse(line));
    }
  });

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'health/ping', params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'nope/unknown', params: {} })}\n`);
  child.stdin.end();

  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(replies.length, 2);
  assert.equal(replies[0].result.ok, true);
  assert.equal(replies[1].error.code, -32601);
});

function createBrainHarness({ kvInitial = {}, fetchHandler, nodeHandler, previewHandler } = {}) {
  let kvStore = structuredClone(kvInitial);
  let hostListener = null;
  const sentMessages = [];
  const previewCalls = [];
  const uiUpdates = [];
  const bcChannels = new Map();

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      if (!bcChannels.has(name)) bcChannels.set(name, new Set());
      bcChannels.get(name).add(this);
    }
    postMessage(data) {
      for (const peer of bcChannels.get(this.name) || []) {
        if (peer !== this && typeof peer.onmessage === 'function') {
          queueMicrotask(() => peer.onmessage({ data: structuredClone(data) }));
        }
      }
    }
    close() {
      bcChannels.get(this.name)?.delete(this);
    }
  }

  const sandbox = {
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console,
    BroadcastChannel: FakeBroadcastChannel,
    fetch: async (url, init = {}) => {
      if (url === '/kv') {
        if (init.method === 'PUT' || init.method === 'POST') {
          kvStore = JSON.parse(init.body);
          return { ok: true, status: 204, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => structuredClone(kvStore) };
      }
      throw new Error(`Unexpected sandbox fetch: ${url}`);
    },
    cindy: {
      onHostMessage: (fn) => { hostListener = fn; },
      ping: async () => ({ ok: true }),
      request: async (req) => {
        if (req.kind === 'app-context') return { ok: true, context: { uiLocale: 'zh-CN', locale: 'zh-CN' } };
        return { ok: false };
      },
      send: async (msg) => { sentMessages.push(msg); },
      fetch: async (req) => fetchHandler(req),
      preview: async (req) => {
        previewCalls.push(req);
        if (previewHandler) return previewHandler(req);
        return { ok: true, opened: true };
      },
      ui: {
        updateContribution: async (id, build) => {
          uiUpdates.push({ id, state: build() });
          return { ok: true, observed: true };
        },
      },
      node: {
        request: async (req) => (nodeHandler ? nodeHandler(req) : { ok: false, message: 'not mocked' }),
      },
    },
  };

  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'main.js' });

  async function callTool(tool, args = {}, callId = `call-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`) {
    sentMessages.length = 0;
    await hostListener({ type: 'tool-call', callId, tool, args });
    const resMsg = sentMessages.find((m) => m.type === 'tool-result' && m.callId === callId);
    assert.ok(resMsg, `No tool-result emitted for ${tool}`);
    return { resMsg, sent: [...sentMessages] };
  }

  return {
    callTool,
    previewCalls,
    uiUpdates,
    getKv: () => kvStore,
    FakeBroadcastChannel,
    emitHost: (msg) => hostListener(msg),
  };
}

test('main.js dynamically aligns default_resolution/auto, syncs auto_overlay, maps GitHub CPUs, and patches CNB without force-killing', async () => {
  const resolutionPosts = [];
  const prefPosts = [];
  const ghCreateBodies = [];
  const nodeCalls = [];
  let runningCpus = 2;
  let runningRes = '1920x1080';

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      default_resolution: 'auto',
      default_cpus: 8,
      auto_overlay: false,
      viewer_open_mode: 'sidebar',
      profile_strategy: 'by-session',
      defaultProfileId: 'cnb-desk',
      profiles: [
        { id: 'cnb-desk', label: 'CNB Desk', backend: 'cnb', repo: 'acme/cnb-desk', branch: 'main', port: '18866' },
        { id: 'gh-desk', label: 'GH Desk', backend: 'github', repo: 'octo/gh-desk', branch: 'main', port: '18866', taskKindBinding: 'companion' },
      ],
    },
    nodeHandler: async (req) => {
      nodeCalls.push(req);
      if (req.method === 'cnb/patch_spec') {
        return { ok: true, result: { ok: true, updated: true, changes: ['cpus'], file: '.cnb.yml' } };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      // CNB mocks
      if (req.url === 'https://api.cnb.cool/acme/cnb-desk') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [{ sn: 'cnb-live-1', slug: 'acme/cnb-desk', branch: 'main', status: 'running', business_id: 'biz-live' }],
          }),
        };
      }
      if (req.url === 'https://biz-live-18866.cnb.run/health') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: runningRes, resolutionSwitchable: true, displayBackend: 'xtigervnc' }),
        };
      }
      if (req.url === 'https://biz-live-18866.cnb.run/status') {
        return { ok: true, status: 200, body: JSON.stringify({ resolution: runningRes, cpus: runningCpus, autoOverlay: true }) };
      }
      if (req.url === 'https://biz-live-18866.cnb.run/resolution') {
        const b = JSON.parse(req.body);
        resolutionPosts.push(b);
        runningRes = b.resolution;
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, resolution: b.resolution }) };
      }
      if (req.url === 'https://biz-live-18866.cnb.run/viewer/preferences') {
        const b = JSON.parse(req.body);
        prefPosts.push(b);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, autoOverlay: b.autoOverlay }) };
      }
      if (req.url === 'https://biz-live-18866.cnb.run/viewer-ticket') {
        return { ok: true, status: 200, body: JSON.stringify({ viewerPath: '/viewer/index.html?ticket=tk1' }) };
      }

      // GitHub mocks
      if (req.url === 'https://api.github.com/repos/octo/gh-desk') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/gh-desk/codespaces' && req.method === 'GET') {
        return { ok: true, status: 200, body: JSON.stringify({ codespaces: [] }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/gh-desk/codespaces' && req.method === 'POST') {
        ghCreateBodies.push(JSON.parse(req.body));
        return { ok: true, status: 201, body: JSON.stringify({ name: 'cs-8core-1', web_url: 'https://cs.example' }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/gh-desk/codespaces/machines') {
        return { ok: true, status: 404, body: '{}' };
      }
      if (req.url === 'https://api.github.com/user/codespaces/cs-8core-1') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'cs-8core-1', state: 'Available' }) };
      }
      if (req.url === 'https://cs-8core-1-18866.app.github.dev/health') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: '1920x1080', resolutionSwitchable: true, displayBackend: 'xtigervnc' }),
        };
      }
      if (req.url === 'https://cs-8core-1-18866.app.github.dev/status') {
        return { ok: true, status: 200, body: JSON.stringify({ resolution: '1920x1080', cpus: 8, autoOverlay: false }) };
      }
      if (req.url === 'https://cs-8core-1-18866.app.github.dev/resolution') {
        const b = JSON.parse(req.body);
        resolutionPosts.push(b);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, resolution: b.resolution }) };
      }
      if (req.url === 'https://cs-8core-1-18866.app.github.dev/viewer-ticket') {
        return { ok: true, status: 200, body: JSON.stringify({ viewerPath: '/viewer/index.html?ticket=gh1' }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  // 1. clouddive_up on CNB with default_resolution='auto' & running 2c -> live-resizes to 1280x800 AND syncs auto_overlay=false!
  const upCnb = await harness.callTool('clouddive_up', { profile: 'cnb-desk' });
  assert.equal(upCnb.resMsg.ok, true);
  assert.equal(upCnb.resMsg.result.liveResized, true);
  assert.equal(upCnb.resMsg.result.resolution, '1280x800');
  assert.equal(resolutionPosts[0].resolution, '1280x800');
  assert.equal(prefPosts.length, 1);
  assert.equal(prefPosts[0].autoOverlay, false);

  // 2. CNB update_spec(cpus=16) while running -> patches .cnb.yml, does NOT kill instance, returns restartRequired=true!
  const specRes = await harness.callTool('clouddive_manage', { operation: 'update_spec', profile: 'cnb-desk', cpus: 16 });
  assert.equal(specRes.resMsg.ok, true);
  assert.equal(specRes.resMsg.result.restartRequired, true);
  assert.equal(specRes.resMsg.result.running, true);
  assert.ok(nodeCalls.some((c) => c.method === 'cnb/patch_spec' && c.params.cpus === 16));

  // 3. by-session strategy matches task_kind='companion' -> picks gh-desk, maps default_cpus=8 -> premiumLinux, auto res for 8c -> 1920x1200!
  const upGh = await harness.callTool('clouddive_up', {
    session_context: { session_id: 'sess-comp-1', task_kind: 'companion', workdir: '/tmp/any' },
  });
  assert.equal(upGh.resMsg.ok, true);
  assert.equal(upGh.resMsg.result.profile, 'gh-desk');
  assert.equal(ghCreateBodies.length, 1);
  assert.equal(ghCreateBodies[0].machine, 'premiumLinux');
  assert.equal(upGh.resMsg.result.liveResized, true);
  assert.equal(upGh.resMsg.result.resolution, '1920x1200');
});

test('main.js supports zero-CLI init_repo (CNB & GitHub), statusbar popover tools, and graceful HOST_NOT_READY preview', async () => {
  const createdCnbRepos = [];
  const createdGhRepos = [];
  const devcontainerPuts = [];
  const browserNavPosts = [];

  const harness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', default_resolution: '1920x1080', default_cpus: 4, profiles: [] },
    previewHandler: async (req) => {
      if (!req.sessionId) {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: 'No active foreground task' };
      }
      return { ok: true, opened: true };
    },
    nodeHandler: async (req) => {
      if (req.method === 'cnb/sync_secrets') {
        return { ok: true, result: { ok: true, synced: true, secretsRepo: req.params.secretsRepo, secretsFile: req.params.secretsFile } };
      }
      if (req.method === 'cnb/bootstrap_repo') {
        return { ok: true, result: { ok: true, written: ['.cnb.yml', '.cnb/web_trigger.yml', '.cnb/api_trigger.yml'] } };
      }
      if (req.method === 'github/sync_secrets') {
        return { ok: true, result: { ok: true, synced: true, syncedNames: ['CLOUDDIVE_API_TOKEN', 'CLOUDDIVE_ARCHIVE_KEY'] } };
      }
      return { ok: false, message: 'unhandled' };
    },
    fetchHandler: async (req) => {
      // CNB init
      if (req.url === 'https://api.cnb.cool/my-org/my-desk' && req.method === 'GET') {
        return { ok: true, status: 404, body: '{}' };
      }
      if (req.url === 'https://api.cnb.cool/my-org/secrets' && req.method === 'GET') {
        return { ok: true, status: 404, body: '{}' };
      }
      if (req.url === 'https://api.cnb.cool/my-org/-/repos' && req.method === 'POST') {
        const b = JSON.parse(req.body);
        createdCnbRepos.push(b);
        return { ok: true, status: 201, body: JSON.stringify({ name: b.name, visibility_level: 'Private' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [{ sn: 'cnb-p1', slug: 'my-org/my-desk', branch: 'main', status: 'running', business_id: 'biz-pop' }],
          }),
        };
      }
      if (req.url === 'https://biz-pop-18866.cnb.run/health') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: '1920x1080', resolutionSwitchable: true }),
        };
      }
      if (req.url === 'https://biz-pop-18866.cnb.run/status') {
        return { ok: true, status: 200, body: JSON.stringify({ resolution: '1920x1080', cpus: 4 }) };
      }
      if (req.url === 'https://biz-pop-18866.cnb.run/viewer/browser/nav') {
        const b = JSON.parse(req.body);
        browserNavPosts.push(b);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, url: b.url, title: 'GitHub' }) };
      }
      if (req.url === 'https://biz-pop-18866.cnb.run/viewer-ticket') {
        return { ok: true, status: 200, body: JSON.stringify({ viewerPath: '/viewer/index.html?ticket=pop1' }) };
      }

      // GitHub init
      if (req.url === 'https://api.github.com/repos/octo/gh-new' && req.method === 'GET') {
        return { ok: true, status: 404, body: '{}' };
      }
      if (req.url === 'https://api.github.com/user' && req.method === 'GET') {
        return { ok: true, status: 200, body: JSON.stringify({ login: 'octo' }) };
      }
      if (req.url === 'https://api.github.com/user/repos' && req.method === 'POST') {
        const b = JSON.parse(req.body);
        createdGhRepos.push(b);
        return { ok: true, status: 201, body: JSON.stringify({ name: b.name, private: true, default_branch: 'main' }) };
      }
      if (req.url.startsWith('https://api.github.com/repos/octo/gh-new/contents/.devcontainer/devcontainer.json') && req.method === 'GET') {
        return { ok: true, status: 404, body: '{}' };
      }
      if (req.url === 'https://api.github.com/repos/octo/gh-new/contents/.devcontainer/devcontainer.json' && req.method === 'PUT') {
        devcontainerPuts.push(JSON.parse(req.body));
        return { ok: true, status: 201, body: JSON.stringify({ content: { path: '.devcontainer/devcontainer.json' } }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const handler = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) {
          resolve(ev.data);
        }
      };
      uiChan.onmessage = handler;
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. Zero-CLI CNB private repo init
  const cnbInit = await rpc('ui/init_repo', {
    backend: 'cnb',
    owner: 'my-org',
    repoName: 'my-desk',
    profileId: 'cnb-main',
    cpus: 4,
    resolution: '1920x1080',
  });
  assert.equal(cnbInit.ok, true);
  assert.equal(cnbInit.result.repoCreated, true);
  assert.equal(cnbInit.result.secretsSynced, true);
  assert.equal(createdCnbRepos.length, 2);
  assert.equal(createdCnbRepos[0].visibility, 'private');

  // 2. Zero-CLI GitHub private repo init
  const ghInit = await rpc('ui/init_repo', {
    backend: 'github',
    owner: 'octo',
    repoName: 'gh-new',
    profileId: 'gh-main',
    cpus: 4,
    resolution: '1920x1200',
    setDefault: false,
  });
  assert.equal(ghInit.ok, true);
  assert.equal(ghInit.result.repoCreated, true);
  assert.equal(ghInit.result.devcontainerWritten, true);
  assert.equal(ghInit.result.secretsSynced, true);
  assert.equal(ghInit.result.mappedMachine, 'standardLinux32gb');
  assert.equal(createdGhRepos[0].private, true);
  assert.equal(devcontainerPuts.length, 1);
  const decodedDc = JSON.parse(Buffer.from(devcontainerPuts[0].content, 'base64').toString('utf8'));
  assert.equal(decodedDc.containerEnv.CLOUDDIVE_RESOLUTION, '1920x1200');

  // 3. Statusbar popover clouddive_ui_state & clouddive_ui_action(browse) with sessionId
  const uiState = await harness.callTool('clouddive_ui_state', { sessionId: 'task-42' });
  assert.equal(uiState.resMsg.ok, true);
  const stateData = uiState.resMsg.result.structuredContent;
  assert.equal(stateData.configured, true);
  assert.equal(stateData.running, true);
  assert.equal(stateData.profiles.length, 2);

  const uiBrowse = await harness.callTool('clouddive_ui_action', {
    action: 'browse',
    profile: 'cnb-main',
    url: 'github.com',
    sessionId: 'task-42',
  });
  assert.equal(uiBrowse.resMsg.ok, true);
  assert.equal(uiBrowse.resMsg.result.structuredContent.previewOpened, true);
  assert.equal(browserNavPosts[0].url, 'https://github.com/');
  assert.equal(harness.previewCalls[0].sessionId, 'task-42');

  // 4. mainView ui/browse without foreground task -> gracefully returns previewOpened=false + viewerUrl (no throw)
  const wsBrowse = await rpc('ui/browse', { profile: 'cnb-main', url: 'example.com' });
  assert.equal(wsBrowse.ok, true);
  assert.equal(wsBrowse.result.previewOpened, false);
  assert.equal(wsBrowse.result.previewErrorCode, 'HOST_NOT_READY');
  assert.ok(wsBrowse.result.viewerUrl.startsWith('https://biz-pop-18866.cnb.run/'));
});

test('main.js enforces private repo check, deposits screenshots, and guards read-only workdir', async () => {
  let repoVisibility = 'Public';
  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      default_resolution: '1920x1080',
      viewer_open_mode: 'sidebar',
      defaultProfileId: 'demo',
      profiles: [{ id: 'demo', label: 'Demo Desktop', backend: 'cnb', repo: 'acme/private-desktop', branch: 'main', port: '18866' }],
    },
    fetchHandler: async (req) => {
      if (req.url === 'https://api.cnb.cool/acme/private-desktop') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: repoVisibility }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [{ sn: 'cnb-test-123', slug: 'acme/private-desktop', branch: 'main', status: 'running', business_id: 'biz-01' }],
          }),
        };
      }
      if (req.url === 'https://biz-01-18866.cnb.run/health') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: '1920x1080', resolutionSwitchable: true, displayBackend: 'xtigervnc', restoreFailed: false }),
        };
      }
      if (req.url === 'https://biz-01-18866.cnb.run/status') {
        return { ok: true, status: 200, body: JSON.stringify({ resolution: '1920x1080', cpus: 4, autoOverlay: true, idleMs: 12000, idleTimeoutMs: 1800000 }) };
      }
      if (req.url === 'https://biz-01-18866.cnb.run/viewer-ticket') {
        return { ok: true, status: 200, body: JSON.stringify({ viewerPath: '/viewer?ticket=abc123' }) };
      }
      if (req.url === 'https://biz-01-18866.cnb.run/browser') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, result: { screenshot: '/tmp/shot.png', url: 'https://example.com' } }) };
      }
      if (req.url.startsWith('https://biz-01-18866.cnb.run/file?path=') && req.as === 'media') {
        return { ok: true, status: 200, media: { url: 'cindy-media://blobs/deadbeef.png', hash: 'deadbeef', ext: 'png', bytes: 1234 } };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const pubRes = await harness.callTool('clouddive_up', {});
  assert.equal(pubRes.resMsg.ok, false);
  assert.equal(pubRes.resMsg.errorCode, 'PUBLIC_REPO_REFUSED');

  repoVisibility = 'Private';
  const upRes = await harness.callTool('clouddive_up', {});
  assert.equal(upRes.resMsg.ok, true);
  assert.equal(upRes.resMsg.result.previewOpened, true);

  const shotRes = await harness.callTool('clouddive_browser', { action: 'screenshot' });
  assert.equal(shotRes.resMsg.ok, true);
  assert.deepEqual(Array.from(shotRes.resMsg.result.xdt_image_urls), ['cindy-media://blobs/deadbeef.png']);

  const roRes = await harness.callTool('clouddive_manage', {
    operation: 'files',
    fileAction: 'download',
    localPath: 'out.txt',
    remotePath: '/workspace/out.txt',
    session_context: { workdir: '/tmp/fake', workdir_is_local: true, workdir_is_read_only: true },
  });
  assert.equal(roRes.resMsg.ok, false);
  assert.equal(roRes.resMsg.errorCode, 'WORKDIR_READ_ONLY');
});
