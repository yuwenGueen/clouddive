import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'cindy-clouddive');
const workerMod = require(path.join(PLUGIN_DIR, 'node', 'worker.cjs'));
const vaultMod = require(path.join(PLUGIN_DIR, 'node', 'vault-provider.cjs'));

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

test('manifest v1.3.0, assets, templates, panel, mcpApps, secretBindings, manuals, and locales satisfy Cindy v3 contracts', () => {
  const manifest = readJson('ghost.json');
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.id, 'clouddive');
  assert.equal(manifest.version, '1.3.0');
  assert.equal(typeof manifest.releaseNotes, 'string');
  assert.ok(manifest.releaseNotes.length > 10);
  assert.equal(manifest.entry, 'main.js');
  assert.equal(manifest.settingsHtml, 'ui/settings.html');
  assert.equal(manifest.panel?.html, 'ui/panel.html');
  assert.equal(manifest.panel?.position, 'tab');
  assert.ok(typeof manifest.panel?.title === 'string' && manifest.panel.title.length > 0);
  assert.equal('minWidth' in (manifest.panel || {}), false, 'position:"tab" panel must NOT declare minWidth');
  assert.equal('defaultFraction' in (manifest.panel || {}), false, 'position:"tab" panel must NOT declare defaultFraction');
  assert.equal('systemButtons' in (manifest.panel || {}), false, 'position:"tab" panel must NOT declare systemButtons');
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
    manifest.panel.html,
    'ui/panel.css',
    'ui/panel.js',
    manifest.mainView.html,
    manifest.mainView.navIcon,
    manifest.node.entry,
    'node/vault-provider.cjs',
    'docs/LOCAL_VAULT_CONTRACT.md',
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
    assert.ok(typeof loc.panel?.title === 'string' && loc.panel.title.trim().length > 0, `${locFile} must include panel.title`);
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
  for (const htmlRel of ['ui/settings.html', 'ui/workspace.html', 'ui/panel.html']) {
    const html = fs.readFileSync(path.join(PLUGIN_DIR, htmlRel), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${htmlRel} must not contain inline <script>`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${htmlRel} must not contain inline event handlers`);
    assert.doesNotMatch(html, /target\s*=\s*["']_blank["']/i, `${htmlRel} must not use target="_blank"`);
  }

  for (const jsRel of ['ui/settings.js', 'ui/workspace.js', 'ui/panel.js']) {
    const js = fs.readFileSync(path.join(PLUGIN_DIR, jsRel), 'utf8');
    assert.doesNotMatch(js, /navigator\.language/i, `${jsRel} must not read navigator.language`);
    assert.doesNotMatch(js, /window\.open\s*\(/i, `${jsRel} must not call window.open`);
    assert.doesNotMatch(js, /innerHTML\s*=/i, `${jsRel} must avoid innerHTML assignment`);
    assert.match(js, /fetch\(\s*['"]\/app-context['"]\s*\)/, `${jsRel} must load locale from /app-context`);
    assert.match(js, /fetch\(\s*['"]\/wake['"]\s*\)/, `${jsRel} must wake brain via /wake`);
    assert.match(js, /BroadcastChannel\(\s*CHANNEL_NAME\s*\)/, `${jsRel} must use BroadcastChannel`);
  }

  const panelCss = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/panel.css'), 'utf8');
  assert.doesNotMatch(panelCss, /color-scheme\s*:/i, 'panel.css must not hardcode color-scheme');
  assert.match(panelCss, /var\(--panel-bg/, 'panel.css must use Cindy --panel-bg variable');
  assert.match(panelCss, /\.is-scrolling/, 'panel.css should follow Cindy §5 scrollbar contract');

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

function createBrainHarness({ kvInitial = {}, secretsInitial = null, fetchHandler, nodeHandler, previewHandler } = {}) {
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
      if (url === '/secrets') {
        if (secretsInitial === null) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => structuredClone(secretsInitial) };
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

// ---------------------------------------------------------------------------
// v1.2.0 Tests: Independent Plugin Home, VaultProvider, Onboarding & Zero-CLI
// ---------------------------------------------------------------------------

test('independent plugin home initializes with 0700/0600 permissions, respects CLOUDDIVE_PLUGIN_HOME, and never stores secrets', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-plugin-home-test-'));
  const isolatedHome = path.join(tmpBase, 'my-plugin-home');
  const prevEnv = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = isolatedHome;

  try {
    assert.equal(vaultMod.resolvePluginHomePath(), path.resolve(isolatedHome));

    const beforeStatus = await workerMod.handleRpcMethod('plugin/home_status', {});
    assert.equal(beforeStatus.initialized, false);
    assert.equal(beforeStatus.activeVaultProvider, 'cindy-vault');
    assert.equal(beforeStatus.envOverrideActive, true);

    const initStatus = await workerMod.handleRpcMethod('plugin/init_home', { pluginVersion: '1.3.0' });
    assert.equal(initStatus.ok, true);
    assert.equal(initStatus.initialized, true);
    assert.equal(initStatus.permissionsOk, true);
    assert.equal(initStatus.schemaVersion, 1);
    assert.equal(initStatus.activeVaultProvider, 'cindy-vault');
    assert.equal(initStatus.vaultHealthy, true);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(isolatedHome).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'profiles')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'vault')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'state')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'manifest.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(isolatedHome, 'vault', 'provider.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(isolatedHome, 'profiles', 'index.json')).mode & 0o777, 0o600);
    }

    const manifestDoc = JSON.parse(fs.readFileSync(path.join(isolatedHome, 'manifest.json'), 'utf8'));
    assert.equal(manifestDoc.schemaVersion, 1);
    assert.equal(manifestDoc.pluginId, 'clouddive');
    assert.equal(manifestDoc.activeVaultProvider, 'cindy-vault');

    // sync_profiles strips secret-like fields cleanly
    const syncRes = await workerMod.handleRpcMethod('plugin/sync_profiles', {
      defaultProfileId: 'cnb-main',
      profiles: [
        {
          id: 'cnb-main',
          label: 'CNB Main',
          backend: 'cnb',
          repo: 'acme/desk-private',
          cpus: 4,
          resolution: '1920x1080',
          cnb_token: 'SHOULD_NEVER_PERSIST',
          secret: 'ALSO_STRIPPED',
        },
      ],
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.profileCount, 1);
    const profilesRaw = fs.readFileSync(path.join(isolatedHome, 'profiles', 'index.json'), 'utf8');
    assert.doesNotMatch(profilesRaw, /SHOULD_NEVER_PERSIST|ALSO_STRIPPED/);
    assert.match(profilesRaw, /acme\/desk-private/);
  } finally {
    if (prevEnv === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('VaultProvider supports default cindy-vault, file-encrypted AES-256-GCM round-trip, local-http loopback guard, exec-bridge, and traversal/symlink rejection', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-vault-test-'));
  const homeDir = path.join(tmpBase, 'plugin-home');
  const outsideFile = path.join(tmpBase, 'outside-secret.enc');
  fs.writeFileSync(outsideFile, 'do-not-touch');

  try {
    vaultMod.initPluginHome({ pluginHome: homeDir });

    // 1. Default cindy-vault
    const defProv = vaultMod.createVaultProvider({ pluginHome: homeDir });
    assert.equal(defProv.provider, 'cindy-vault');
    const defStatus = await defProv.status();
    assert.equal(defStatus.ok, true);
    assert.equal(defStatus.healthy, true);
    await assert.rejects(() => defProv.setSecret('cnb_token', 'val'), /cindy-vault is managed by Cindy Host/);

    // 2. file-encrypted AES-256-GCM round-trip + ciphertext check + tamper/wrong-passphrase check
    const providerPath = path.join(homeDir, 'vault', 'provider.json');
    fs.writeFileSync(
      providerPath,
      JSON.stringify({
        schemaVersion: 1,
        provider: 'local-vault',
        mode: 'file-encrypted',
        file: 'vault/secrets.enc',
        passphraseEnv: 'TEST_CLOUDDIVE_VAULT_PASS',
      }),
      { mode: 0o600 },
    );
    const pass = 'ultra-strong-test-passphrase-2026!';
    const encProv = vaultMod.createVaultProvider({ pluginHome: homeDir, passphrase: pass });
    await encProv.setSecret('cnb_token', 'cnb-plaintext-value-9988776655');
    await encProv.setSecret('clouddive_api_token', 'gw-plaintext-value-1122334455');

    const encFilePath = path.join(homeDir, 'vault', 'secrets.enc');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(encFilePath).mode & 0o777, 0o600);
    }
    const rawOnDisk = fs.readFileSync(encFilePath, 'utf8');
    assert.doesNotMatch(rawOnDisk, /cnb-plaintext-value-9988776655/);
    assert.doesNotMatch(rawOnDisk, /gw-plaintext-value-1122334455/);
    assert.match(rawOnDisk, /aes-256-gcm/);

    assert.equal(await encProv.getSecret('cnb_token'), 'cnb-plaintext-value-9988776655');
    assert.equal(await encProv.getSecret('clouddive_api_token'), 'gw-plaintext-value-1122334455');
    assert.equal(await encProv.getSecret('archive_key'), null);

    const encStatus = await encProv.status();
    assert.equal(encStatus.healthy, true);
    assert.equal(encStatus.keys.cnb_token, true);
    assert.equal(encStatus.keys.clouddive_api_token, true);
    assert.equal(encStatus.keys.archive_key, false);
    assert.doesNotMatch(JSON.stringify(encStatus), /plaintext-value/);

    // Wrong passphrase fails closed
    const badPassProv = vaultMod.createVaultProvider({ pluginHome: homeDir, passphrase: 'wrong-password' });
    await assert.rejects(() => badPassProv.getSecret('cnb_token'), /decrypt/i);

    // Delete works
    await encProv.deleteSecret('cnb_token');
    assert.equal(await encProv.getSecret('cnb_token'), null);

    // 3. Path traversal & symlink escape rejection
    fs.writeFileSync(
      providerPath,
      JSON.stringify({ schemaVersion: 1, provider: 'local-vault', mode: 'file-encrypted', file: '../outside-secret.enc' }),
      { mode: 0o600 },
    );
    const travProv = vaultMod.createVaultProvider({ pluginHome: homeDir, passphrase: pass });
    await assert.rejects(() => travProv.getSecret('cnb_token'), /escapes|forbidden/i);

    const symlinkVaultFile = path.join(homeDir, 'vault', 'escape.enc');
    fs.symlinkSync(outsideFile, symlinkVaultFile);
    fs.writeFileSync(
      providerPath,
      JSON.stringify({ schemaVersion: 1, provider: 'local-vault', mode: 'file-encrypted', file: 'vault/escape.enc' }),
      { mode: 0o600 },
    );
    const symProv = vaultMod.createVaultProvider({ pluginHome: homeDir, passphrase: pass });
    await assert.rejects(() => symProv.getSecret('cnb_token'), /symlink/i);

    // Symlink pluginHome itself rejected
    const symHome = path.join(tmpBase, 'sym-home');
    fs.symlinkSync(homeDir, symHome);
    assert.throws(() => vaultMod.initPluginHome({ pluginHome: symHome }), /symlink/i);

    // 4. local-http loopback-only enforcement + real loopback mock server + redirect refusal
    for (const badUrl of [
      'https://vault.evil.example.com',
      'http://192.168.1.50:8200',
      'http://169.254.169.254/latest',
      'http://0.0.0.0:8200',
      'http://localhost.evil.com:8200',
      'http://user:pass@127.0.0.1:8200',
    ]) {
      assert.throws(() => vaultMod.assertLoopbackVaultEndpoint(badUrl), /loopback|credentials/i, `Should reject ${badUrl}`);
    }

    const server = http.createServer((req, res) => {
      if (req.url === '/v1/sys/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ initialized: true, sealed: false }));
        return;
      }
      if (req.url === '/v1/secret/data/clouddive/cnb_token') {
        if (req.headers['x-vault-token'] !== 'loopback-auth-tok') {
          res.writeHead(403);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { data: { value: 'cnb-from-http-vault-123456' } } }));
        return;
      }
      if (req.url === '/v1/secret/data/clouddive/archive_key') {
        res.writeHead(302, { Location: 'https://evil.example.com/steal' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const prevTok = process.env.TEST_LOCAL_VAULT_TOK;
    process.env.TEST_LOCAL_VAULT_TOK = 'loopback-auth-tok';

    try {
      fs.writeFileSync(
        providerPath,
        JSON.stringify({
          schemaVersion: 1,
          provider: 'local-vault',
          mode: 'local-http',
          endpoint: `http://127.0.0.1:${port}`,
          tokenEnv: 'TEST_LOCAL_VAULT_TOK',
        }),
        { mode: 0o600 },
      );
      const httpProv = vaultMod.createVaultProvider({ pluginHome: homeDir });
      const hRes = await httpProv.checkHealth();
      assert.equal(hRes.healthy, true);
      assert.equal(await httpProv.getSecret('cnb_token'), 'cnb-from-http-vault-123456');
      await assert.rejects(() => httpProv.getSecret('archive_key'), /redirect/i);

      const stRes = await httpProv.status();
      assert.equal(stRes.healthy, true);
      assert.equal(stRes.keys.cnb_token, true);
      assert.equal(stRes.keys.archive_key, false);
      assert.doesNotMatch(JSON.stringify(stRes), /cnb-from-http-vault-123456/);
    } finally {
      server.close();
      if (prevTok === undefined) delete process.env.TEST_LOCAL_VAULT_TOK;
      else process.env.TEST_LOCAL_VAULT_TOK = prevTok;
    }

    // 5. exec-bridge disabled by default & allowlist guard
    const fakeBridge = path.join(homeDir, 'vault', 'bridge.js');
    fs.writeFileSync(
      fakeBridge,
      `#!${process.execPath}\nconst fs=require('fs');const req=JSON.parse(fs.readFileSync(0,'utf8'));\n` +
        `if(req.op==='health') console.log(JSON.stringify({ok:true,healthy:true,detail:'bridge ok'}));\n` +
        `else if(req.op==='status') console.log(JSON.stringify({ok:true,healthy:true,keys:{cnb_token:true}}));\n` +
        `else if(req.op==='get'&&req.key==='cnb_token') console.log(JSON.stringify({ok:true,value:'bridge-cnb-val-99'}));\n` +
        `else console.log(JSON.stringify({ok:false}));\n`,
      { mode: 0o700 },
    );
    fs.writeFileSync(
      providerPath,
      JSON.stringify({
        schemaVersion: 1,
        provider: 'local-vault',
        mode: 'exec-bridge',
        command: fakeBridge,
        allowedCommands: [fakeBridge],
      }),
      { mode: 0o600 },
    );
    const disabledExec = vaultMod.createVaultProvider({ pluginHome: homeDir });
    assert.equal((await disabledExec.checkHealth()).healthy, false);
    await assert.rejects(() => disabledExec.getSecret('cnb_token'), /disabled/i);

    fs.writeFileSync(
      providerPath,
      JSON.stringify({
        schemaVersion: 1,
        provider: 'local-vault',
        mode: 'exec-bridge',
        enabled: true,
        command: fakeBridge,
        allowedCommands: [fakeBridge],
      }),
      { mode: 0o600 },
    );
    const enabledExec = vaultMod.createVaultProvider({ pluginHome: homeDir });
    assert.equal((await enabledExec.checkHealth()).healthy, true);
    assert.equal(await enabledExec.getSecret('cnb_token'), 'bridge-cnb-val-99');
    const execSt = await enabledExec.status();
    assert.equal(execSt.keys.cnb_token, true);
    assert.doesNotMatch(JSON.stringify(execSt), /bridge-cnb-val-99/);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('doctor and clouddive_status return full redacted readiness (no tail/plaintext) and zero-CLI guidance on empty profiles', async () => {
  const secretsMock = [
    { key: 'cnb_token', saved: false },
    { key: 'github_token', saved: false, hostSource: 'gh-cli', hostAvailable: true },
    { key: 'clouddive_api_token', saved: true, tail: '9f8e' },
    { key: 'archive_key', saved: false },
    { key: 'cnb_git_token', saved: false },
    { key: 'gateway_sync_token', saved: true, tail: '9f8e' },
    { key: 'github_sync_pat', saved: false },
  ];

  const harness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: [] },
    secretsInitial: secretsMock,
    nodeHandler: async (req) => {
      if (req.method === 'plugin/home_status') {
        return {
          ok: true,
          result: {
            ok: true,
            path: '/tmp/isolated/.clouddive-plugin',
            initialized: true,
            permissionsOk: true,
            schemaVersion: 1,
            activeVaultProvider: 'cindy-vault',
            vaultMode: 'host-safe-storage',
            vaultHealthy: true,
            vault: { ok: true, provider: 'cindy-vault', mode: 'host-safe-storage', healthy: true, keys: {} },
          },
        };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async () => ({ ok: true, status: 404, body: '{}' }),
  });

  // 1. clouddive_status with empty profiles does NOT throw and returns full redacted readiness
  const stRes = await harness.callTool('clouddive_status', {});
  assert.equal(stRes.resMsg.ok, true);
  const st = JSON.parse(JSON.stringify(stRes.resMsg.result));
  assert.equal(st.configured, false);
  assert.deepEqual(st.backends.cnb, { tokenReady: false, gitSyncReady: false, hasProfile: false, ready: false });
  assert.deepEqual(st.backends.github, { ghCliAvailable: true, patReady: false, hasProfile: false, ready: false });
  assert.deepEqual(st.secrets, {
    cnb_token: false,
    github_token: false,
    clouddive_api_token: true,
    archive_key: false,
    cnb_git_token: false,
    gateway_sync_token: true,
  });
  assert.equal(st.pluginHome.path, '/tmp/isolated/.clouddive-plugin');
  assert.equal(st.pluginHome.activeVaultProvider, 'cindy-vault');
  assert.equal(st.nextStep.code, 'SETUP_CNB_TOKEN');
  assert.equal(st.nextStep.forbidConnectAccountForCnb, true);
  assert.equal(st.nextStep.zeroCliRequired, true);
  assert.match(st.nextStep.summary, /connect_account/);
  assert.match(st.nextStep.summary, /get_settings_link/);
  assert.doesNotMatch(JSON.stringify(st), /9f8e/, 'Must never leak secret tail');
  assert.doesNotMatch(JSON.stringify(st), /\.config\/clouddive/, 'Must never assume CLI ~/.config/clouddive');

  // 2. doctor with empty profiles returns full redacted readiness too
  const docRes = await harness.callTool('clouddive_manage', { operation: 'doctor' });
  assert.equal(docRes.resMsg.ok, true);
  const doc = JSON.parse(JSON.stringify(docRes.resMsg.result));
  assert.equal(doc.ok, false);
  assert.equal(doc.configured, false);
  assert.deepEqual(doc.backends, st.backends);
  assert.deepEqual(doc.secrets, st.secrets);
  assert.equal(doc.pluginHome.activeVaultProvider, 'cindy-vault');
  assert.equal(doc.nextStep.code, 'SETUP_CNB_TOKEN');
  assert.ok(doc.checks.some((c) => c.id === 'secrets'));
  assert.ok(doc.checks.some((c) => c.id === 'plugin_home' && c.ok === true));
  assert.ok(doc.checks.some((c) => c.id === 'profile' && c.ok === false));
  assert.doesNotMatch(JSON.stringify(doc), /9f8e/, 'Doctor must never leak secret tail');

  // 3. When CNB token & git sync are saved, nextStep advances directly to INIT_PRIVATE_REPO
  secretsMock[0].saved = true;
  secretsMock[4].saved = true;
  const doc2 = (await harness.callTool('clouddive_manage', { operation: 'doctor' })).resMsg.result;
  assert.equal(doc2.backends.cnb.tokenReady, true);
  assert.equal(doc2.backends.cnb.gitSyncReady, true);
  assert.equal(doc2.nextStep.code, 'INIT_PRIVATE_REPO');
  assert.match(doc2.nextStep.summary, /connect_account/);
});

test('onboarding manuals, manifest, and main UI paths enforce zero-CLI design and forbid connect_account for CNB', () => {
  const gettingStarted = fs.readFileSync(path.join(PLUGIN_DIR, 'manual', 'getting-started', 'MANUAL.md'), 'utf8');
  assert.match(gettingStarted, /严禁调用 `connect_account`|禁止.*connect_account/);
  assert.match(gettingStarted, /get_settings_link/);
  assert.match(gettingStarted, /无需安装 `clouddive` CLI/);
  assert.match(gettingStarted, /\.clouddive-plugin/);

  const automationManual = fs.readFileSync(path.join(PLUGIN_DIR, 'manual', 'automation', 'MANUAL.md'), 'utf8');
  assert.match(automationManual, /严禁调用 `connect_account`/);
  assert.match(automationManual, /get_settings_link/);

  const manifest = readJson('ghost.json');
  const statusTool = manifest.tools.find((t) => t.name === 'clouddive_status');
  const manageTool = manifest.tools.find((t) => t.name === 'clouddive_manage');
  assert.match(statusTool.description, /connect_account/);
  assert.match(manageTool.description, /connect_account/);

  // Main workspace, panel & statusbar quick-browser must NOT force ~/.config/clouddive or CLI import
  const wsHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'workspace.html'), 'utf8');
  const wsJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'workspace.js'), 'utf8');
  const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.html'), 'utf8');
  const panelCss = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.css'), 'utf8');
  const panelJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.js'), 'utf8');
  const quickHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'quick-browser.html'), 'utf8');
  for (const [name, content] of [
    ['ui/workspace.html', wsHtml],
    ['ui/workspace.js', wsJs],
    ['ui/panel.html', panelHtml],
    ['ui/panel.css', panelCss],
    ['ui/panel.js', panelJs],
    ['ui/quick-browser.html', quickHtml],
  ]) {
    assert.doesNotMatch(content, /\.config\/clouddive/, `${name} must not mention ~/.config/clouddive`);
    assert.doesNotMatch(content, /btn-import|导入本机 CLI|Import Local CLI/i, `${name} must not promote CLI import`);
  }

  // READMEs document plugin-page "Use / 使用" quick workbench panel
  const pluginReadme = fs.readFileSync(path.join(PLUGIN_DIR, 'README.md'), 'utf8');
  const pluginsRootReadme = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'README.md'), 'utf8');
  assert.match(pluginReadme, /v1\.3\.0/);
  assert.match(pluginReadme, /ui\/panel\.html/);
  assert.match(pluginReadme, /position:\s*"tab"|Use \/ 使用|使用/);
  assert.match(pluginsRootReadme, /v1\.3\.0/);
  assert.match(pluginsRootReadme, /position:\s*"tab"|Use \/ 使用|使用/);

  // Settings page places legacy CLI import strictly inside collapsed bottom <details id="advanced-migration-details">
  const setHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings.html'), 'utf8');
  const advStart = setHtml.indexOf('id="advanced-migration-details"');
  const importIdx = setHtml.indexOf('id="btn-import-cli"');
  assert.ok(advStart > 0, 'settings.html must have collapsed advanced-migration-details section');
  assert.ok(importIdx > advStart, 'btn-import-cli must be tucked inside advanced-migration-details');
  assert.match(setHtml, /id="btn-init-plugin-home"/);
  assert.match(setHtml, /id="btn-check-vault"/);
  assert.doesNotMatch(setHtml.slice(0, advStart), /\.config\/clouddive/, 'Main settings sections must not mention ~/.config/clouddive');
});

// ---------------------------------------------------------------------------
// v1.3.0 Tests: Plugin-Page "Use" Workbench Panel & ui/update_preferences RPC
// ---------------------------------------------------------------------------

test('panel workbench exposes required sections and main.js ui/update_preferences persists /kv, broadcasts settings-changed, and syncs live state', async () => {
  const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.html'), 'utf8');
  const panelJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.js'), 'utf8');

  // Verify core workbench elements & 3 tabs exist cleanly
  for (const id of [
    'hero-card', 'btn-refresh', 'hero-restart-strip', 'btn-hero-primary', 'btn-hero-secondary',
    'preview-box', 'profile-strip', 'tab-workbench', 'tab-create', 'tab-prefs',
    'panel-url-form', 'panel-res-grid', 'btn-act-save', 'btn-act-archives', 'btn-act-doctor', 'btn-act-sync',
    'archives-drawer', 'cred-badge-cnb', 'cred-badge-gh', 'panel-init-form',
    'pref-backend', 'pref-resolution', 'pref-cpus', 'pref-viewer-mode', 'pref-strategy',
    'pref-auto-handoff', 'pref-auto-overlay', 'home-dir-path', 'home-vault-provider', 'btn-init-home',
  ]) {
    assert.ok(panelHtml.includes(`id="${id}"`), `ui/panel.html missing expected element #${id}`);
  }
  assert.match(panelJs, /clouddive-plugin-v1/);
  assert.match(panelJs, /settings-changed/);
  assert.match(panelJs, /ui\/update_preferences/);
  assert.match(panelJs, /1920x1080.*1280x800.*1440x900.*1600x900.*1920x1200.*2560x1440/);

  const overlayPosts = [];
  const nodeCalls = [];
  const settingsChangedEvents = [];

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      default_resolution: '1920x1080',
      default_cpus: 4,
      viewer_open_mode: 'sidebar',
      auto_open_on_handoff: true,
      profile_strategy: 'default',
      auto_overlay: true,
      defaultProfileId: 'cnb-main',
      profiles: [
        { id: 'cnb-main', label: 'CNB Main', backend: 'cnb', repo: 'acme/cnb-main', branch: 'main', port: '18866' },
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
      if (req.url === 'https://api.cnb.cool/acme/cnb-main') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [{ sn: 'cnb-pnl-1', slug: 'acme/cnb-main', branch: 'main', status: 'running', business_id: 'biz-pnl' }],
          }),
        };
      }
      if (req.url === 'https://biz-pnl-18866.cnb.run/viewer/preferences') {
        const body = JSON.parse(req.body);
        overlayPosts.push(body);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, autoOverlay: body.autoOverlay }) };
      }
      if (req.url === 'https://biz-pnl-18866.cnb.run/health') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: '1920x1080', resolutionSwitchable: true }),
        };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const panelChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const listenerChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  listenerChan.onmessage = (ev) => {
    if (ev.data?.type === 'settings-changed') settingsChangedEvents.push(ev.data);
  };

  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `pnl-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      panelChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      panelChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // Update preferences via ui/update_preferences (including unknown/secret field ignored cleanly)
  const upd = await rpc('ui/update_preferences', {
    default_cpus: 8,
    viewer_open_mode: 'card',
    profile_strategy: 'by-workdir',
    auto_open_on_handoff: false,
    auto_overlay: false,
    cnb_token: 'SHOULD_NEVER_ENTER_KV',
  });
  assert.equal(upd.ok, true);
  assert.equal(upd.result.preferences.default_cpus, 8);
  assert.equal(upd.result.preferences.viewer_open_mode, 'card');
  assert.equal(upd.result.preferences.profile_strategy, 'by-workdir');
  assert.equal(upd.result.preferences.auto_open_on_handoff, false);
  assert.equal(upd.result.preferences.auto_overlay, false);
  assert.deepEqual(upd.result.syncedProfiles, ['cnb-main']);
  assert.equal(upd.result.specSync.ok, true);
  assert.equal(upd.result.specSync.restartRequired, true);
  assert.equal(overlayPosts.length, 1);
  assert.equal(overlayPosts[0].autoOverlay, false);
  assert.ok(nodeCalls.some((c) => c.method === 'cnb/patch_spec' && c.params.cpus === 8));
  assert.ok(settingsChangedEvents.length >= 1, 'Expected settings-changed broadcast');

  const kvNow = harness.getKv();
  assert.equal(kvNow.default_cpus, 8);
  assert.equal(kvNow.auto_overlay, false);
  assert.equal('cnb_token' in kvNow, false, 'ui/update_preferences must never write arbitrary/secret keys into /kv');
});
