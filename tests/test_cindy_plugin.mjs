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

test('manifest v0.5.13 (< 1.0.0), zero permission expansion, assets, templates, panel, mcpApps, secretBindings, manuals, and locales satisfy Cindy v3 contracts', () => {
  const manifest = readJson('ghost.json');
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.id, 'clouddive');
  assert.equal(manifest.version, '0.5.13');
  assert.equal(Number(manifest.version.split('.')[0]), 0, 'Pre-release plugin version must stay strictly < 1.0.0');
  assert.equal(typeof manifest.releaseNotes, 'string');
  assert.ok(manifest.releaseNotes.length > 10);

  // Verify all plugin JS/HTML/CJS files use 0.5.13 and contain zero stale 0.5.0..0.5.12 / 1.4.0 references
  for (const rel of [
    'main.js',
    'node/worker.cjs',
    'node/vault-provider.cjs',
    'ui/quick-browser.html',
    'ui/shared.js',
    'ui/panel.js',
    'ui/workspace.js',
    'ui/settings.js',
  ]) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
    assert.match(src, /0\.5\.13/, `${rel} should reference version 0.5.13`);
    assert.doesNotMatch(src, /0\.5\.0|0\.5\.1(?!3)|0\.5\.2|0\.5\.3|0\.5\.4|0\.5\.5|0\.5\.6|0\.5\.7|0\.5\.8|0\.5\.9|0\.5\.10|0\.5\.11|0\.5\.12|1\.4\.0/, `${rel} must not contain stale version 0.5.0-0.5.12 or 1.4.0`);
  }

  // Verify cnb_token.hint stays within Cindy Forge 200-char limit in manifest & locales
  const cnbSecret = (manifest.network?.secrets || []).find((s) => s.key === 'cnb_token');
  assert.ok(cnbSecret && typeof cnbSecret.hint === 'string');
  assert.ok(cnbSecret.hint.length <= 200, `ghost.json cnb_token.hint exceeds 200 chars: ${cnbSecret.hint.length}`);
  assert.match(cnbSecret.hint, /最右边一列/);

  // Zero permission expansion: exact frozen network hosts, secrets, preview hosts, and node.secretBindings
  assert.deepEqual(manifest.network?.hosts, ['api.cnb.cool', 'api.github.com', '*.cnb.run', '*.app.github.dev']);
  assert.deepEqual(
    (manifest.network?.secrets || []).map((s) => s.key),
    ['cnb_token', 'github_token', 'clouddive_api_token'],
  );
  assert.deepEqual(manifest.preview?.hosts, ['*.cnb.run', '*.app.github.dev', 'localhost']);
  assert.deepEqual(
    (manifest.node?.secretBindings || []).map((b) => ({ key: b.key, methods: b.methods })),
    [
      { key: 'cnb_git_token', methods: ['cnb/bootstrap_repo', 'cnb/sync_secrets', 'cnb/patch_spec'] },
      { key: 'gateway_sync_token', methods: ['cnb/sync_secrets', 'github/sync_secrets'] },
      { key: 'archive_key', methods: ['cnb/sync_secrets', 'github/sync_secrets'] },
      { key: 'github_sync_pat', methods: ['github/sync_secrets'] },
    ],
  );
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
    'assets/cnb-token-guide.jpg',
    'assets/guide-cnb-owner.svg',
    'assets/guide-github-pat.svg',
    'assets/guide-vault-isolation.svg',
    'assets/guide-secret-adoption.svg',
    'assets/guide-hybrid-workflow.svg',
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

  // Brand icon <= 180 KiB & CNB token visual guide JPEG <= 120 KiB
  const iconBytes = fs.statSync(path.join(PLUGIN_DIR, manifest.icon)).size;
  assert.ok(iconBytes > 0 && iconBytes <= 180 * 1024, `icon size out of bounds: ${iconBytes}`);
  const guideImgBuf = fs.readFileSync(path.join(PLUGIN_DIR, 'assets', 'cnb-token-guide.jpg'));
  assert.ok(guideImgBuf.length >= 10 * 1024 && guideImgBuf.length <= 120 * 1024, `cnb-token-guide.jpg size out of bounds: ${guideImgBuf.length}`);
  assert.equal(guideImgBuf[0], 0xff, 'cnb-token-guide.jpg must be a valid JPEG');
  assert.equal(guideImgBuf[1], 0xd8, 'cnb-token-guide.jpg must be a valid JPEG');
  assert.equal(guideImgBuf[2], 0xff, 'cnb-token-guide.jpg must be a valid JPEG');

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
      const h = loc.network.secrets[sk]?.hint;
      if (typeof h === 'string') {
        assert.ok(h.length <= 200, `${locFile} secret '${sk}' hint exceeds 200 chars: ${h.length}`);
      }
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
    assert.ok(html.includes('<script src="/ui/shared.js"></script>'), `${htmlRel} must load shared UI runtime /ui/shared.js`);
  }

  const sharedJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/shared.js'), 'utf8');
  assert.doesNotMatch(sharedJs, /navigator\.language/i, 'ui/shared.js must not read navigator.language');
  assert.doesNotMatch(sharedJs, /window\.open\s*\(/i, 'ui/shared.js must not call window.open');
  assert.doesNotMatch(sharedJs, /\binnerHTML\b/i, 'ui/shared.js must avoid innerHTML');
  assert.match(sharedJs, /fetch\(\s*['"]\/wake['"]\s*\)/, 'ui/shared.js must wake brain via /wake');
  assert.match(sharedJs, /BroadcastChannel\(\s*channelName\s*\)/, 'ui/shared.js must use BroadcastChannel');

  for (const jsRel of ['ui/settings.js', 'ui/workspace.js', 'ui/panel.js']) {
    const js = fs.readFileSync(path.join(PLUGIN_DIR, jsRel), 'utf8');
    assert.doesNotMatch(js, /navigator\.language/i, `${jsRel} must not read navigator.language`);
    assert.doesNotMatch(js, /window\.open\s*\(/i, `${jsRel} must not call window.open`);
    assert.doesNotMatch(js, /innerHTML\s*=/i, `${jsRel} must avoid innerHTML assignment`);
    assert.match(js, /fetch\(\s*['"]\/app-context['"]\s*\)/, `${jsRel} must load locale from /app-context`);
    assert.match(js, /CloudDiveUiShared/, `${jsRel} must reuse shared UI runtime`);
    assert.match(js, /createRpcClient/, `${jsRel} must create RPC client via ui/shared.js`);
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
        allowArchiveKeyWrite: true,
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
        allowCreateBranch: true,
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
      { repo: 'octo/private-desk', allowArchiveKeyWrite: true, _testGhBin: fakeGh },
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
  const cleanEnv = { ...process.env };
  delete cleanEnv.CINDY_GHOST_ID;
  delete cleanEnv.CLOUDDIVE_WORKER_NO_AUTOSTART;
  const child = spawn(process.execPath, [path.join(PLUGIN_DIR, 'node', 'worker.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: cleanEnv,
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

function createBrainHarness({
  kvInitial = {},
  secretsInitial = null,
  kvFetchOverride = null,
  sessionContext = null,
  fetchHandler,
  nodeHandler,
  previewHandler,
  strictKvLock = false,
  enableKvCas = false,
  disableNodeWorker = false,
  kvCapabilities = null,
} = {}) {
  let kvStore = structuredClone(kvInitial);
  let hostListener = null;
  let activeMockKvLock = null;
  let mockKvLockIno = 1;
  const sentMessages = [];
  const previewCalls = [];
  const uiUpdates = [];
  const kvRequests = [];
  const bcChannels = new Map();

  const handleDefaultMockKvLock = (req) => {
    const p = req?.params || {};
    if (req.method === 'vault/acquire_kv_lock') {
      if (activeMockKvLock && activeMockKvLock.quarantined) {
        return {
          ok: true,
          result: {
            ok: false,
            lockNotAcquired: true,
            errorCode: 'KV_LOCK_QUARANTINED_PUT_UNKNOWN',
            message: 'mock KV lock is quarantined',
          },
        };
      }
      const lid = String(p.lockId || '').trim() || `mock-lock-${Date.now()}`;
      mockKvLockIno += 1;
      activeMockKvLock = {
        lockId: lid,
        clientId: String(p.clientId || ''),
        dev: 1,
        ino: mockKvLockIno,
        acquiredAt: Date.now(),
        notAfter: p.notAfter,
        pendingPut: null,
        quarantined: false,
      };
      return { ok: true, result: { ok: true, lockId: lid, clientId: activeMockKvLock.clientId, dev: 1, ino: mockKvLockIno } };
    }
    if (req.method === 'vault/begin_kv_put') {
      if (!activeMockKvLock || activeMockKvLock.lockId !== p.lockId) {
        return { ok: false, errorCode: 'KV_LOCK_MISMATCH', message: 'mock begin_kv_put lock mismatch' };
      }
      if (activeMockKvLock.quarantined) {
        return { ok: false, errorCode: 'KV_LOCK_QUARANTINED_PUT_UNKNOWN', message: 'mock begin_kv_put quarantined' };
      }
      mockKvLockIno += 1;
      activeMockKvLock.ino = mockKvLockIno;
      activeMockKvLock.pendingPut = { writeId: p.writeId, expectedRev: p.expectedRev, previousRev: p.previousRev };
      return { ok: true, result: { ok: true, lockId: p.lockId, writeId: p.writeId, expectedRev: p.expectedRev, previousRev: p.previousRev, dev: 1, ino: mockKvLockIno } };
    }
    if (req.method === 'vault/commit_kv_put') {
      if (!activeMockKvLock || activeMockKvLock.lockId !== p.lockId) {
        return { ok: false, errorCode: 'KV_LOCK_MISMATCH', message: 'mock commit_kv_put lock mismatch' };
      }
      if (activeMockKvLock.quarantined) {
        return { ok: false, errorCode: 'KV_COMMIT_FORBIDDEN_WHEN_QUARANTINED', message: 'mock commit_kv_put forbidden when quarantined' };
      }
      mockKvLockIno += 1;
      activeMockKvLock.ino = mockKvLockIno;
      activeMockKvLock.pendingPut = null;
      activeMockKvLock.quarantined = false;
      return { ok: true, result: { ok: true, committed: true, lockId: p.lockId, writeId: p.writeId, expectedRev: p.expectedRev, dev: 1, ino: mockKvLockIno } };
    }
    if (req.method === 'vault/quarantine_kv_put') {
      if (!activeMockKvLock || activeMockKvLock.lockId !== p.lockId) {
        return { ok: false, errorCode: 'KV_LOCK_MISMATCH', message: 'mock quarantine_kv_put lock mismatch' };
      }
      mockKvLockIno += 1;
      activeMockKvLock.ino = mockKvLockIno;
      activeMockKvLock.quarantined = true;
      return { ok: true, result: { ok: true, quarantined: true, lockId: p.lockId, writeId: p.writeId, dev: 1, ino: mockKvLockIno } };
    }
    if (req.method === 'vault/verify_kv_lock') {
      const valid = Boolean(activeMockKvLock && activeMockKvLock.lockId === p.lockId);
      return { ok: true, result: { ok: true, valid, lockId: p.lockId, ...(valid ? {} : { reason: 'lock-id-mismatch' }) } };
    }
    if (req.method === 'vault/inspect_kv_lock') {
      if (!activeMockKvLock) return { ok: true, result: { ok: true, locked: false } };
      return {
        ok: true,
        result: {
          ok: true,
          locked: true,
          matchesLockId: Boolean(p.lockId && activeMockKvLock.lockId === p.lockId),
          lockId: activeMockKvLock.lockId,
          clientId: activeMockKvLock.clientId,
          pendingPut: activeMockKvLock.pendingPut,
          quarantined: activeMockKvLock.quarantined,
          pidAlive: true,
        },
      };
    }
    if (req.method === 'vault/release_kv_lock') {
      const isCancel = p.cancelPending === true;
      let released = false;
      if (activeMockKvLock && activeMockKvLock.lockId === p.lockId) {
        if (activeMockKvLock.pendingPut || activeMockKvLock.quarantined) {
          return { ok: false, errorCode: 'KV_LOCK_HAS_PENDING_PUT', message: 'mock lock has pendingPut' };
        }
        activeMockKvLock = null;
        released = true;
      }
      return {
        ok: true,
        result: {
          ok: true,
          released,
          ...(isCancel ? { cancelled: true, cancelFileWritten: true } : { cancelFileWritten: false }),
          lockHeldBySelfAfterCheck: Boolean(activeMockKvLock && activeMockKvLock.lockId === p.lockId),
        },
      };
    }
    return null;
  };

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
        kvRequests.push({ method: init.method || 'GET', headers: init.headers || {}, body: init.body });
        if (typeof kvFetchOverride === 'function') {
          const custom = await kvFetchOverride(init, () => kvStore, (next) => { kvStore = next; });
          if (custom) return custom;
        }
        if (init.method === 'PUT' || init.method === 'POST') {
          if (enableKvCas) {
            const expRaw = init.headers?.['X-CloudDive-Expected-Rev'] ?? init.headers?.['x-clouddive-expected-rev'];
            const curRev = Number(kvStore?._kvRev || 0);
            if (expRaw !== undefined && Number(expRaw) !== curRev) {
              return { ok: false, status: 409, json: async () => ({ ok: false, error: 'kv rev conflict', currentRev: curRev }) };
            }
          }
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
        if (req.kind === 'session-context' && sessionContext) return { ok: true, context: sessionContext };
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
      ...(kvCapabilities ? { kvCapabilities } : {}),
      ...(disableNodeWorker
        ? {}
        : {
            node: {
              request: async (req) => {
                const isKvLockMethod =
                  req?.method === 'vault/acquire_kv_lock' ||
                  req?.method === 'vault/begin_kv_put' ||
                  req?.method === 'vault/commit_kv_put' ||
                  req?.method === 'vault/quarantine_kv_put' ||
                  req?.method === 'vault/reconcile_kv_quarantine' ||
                  req?.method === 'vault/verify_kv_lock' ||
                  req?.method === 'vault/inspect_kv_lock' ||
                  req?.method === 'vault/release_kv_lock' ||
                  req?.method === 'vault/force_recover_kv_lock';
                if (nodeHandler) {
                  const res = await nodeHandler(req);
                  if (!strictKvLock && isKvLockMethod) {
                    const r = res?.result;
                    const isGenericPlaceholder =
                      (res?.ok === false && (res.message === 'unhandled' || res.message === 'not mocked') && !res.errorCode) ||
                      (res?.ok === true &&
                        r &&
                        typeof r === 'object' &&
                        !('lockId' in r) &&
                        !('valid' in r) &&
                        !('released' in r) &&
                        !('locked' in r) &&
                        !('committed' in r) &&
                        !('quarantined' in r) &&
                        !('reconciled' in r) &&
                        !('recovered' in r) &&
                        !('lockNotAcquired' in r));
                    if (isGenericPlaceholder) {
                      return handleDefaultMockKvLock(req);
                    }
                  }
                  return res;
                }
                if (!strictKvLock && isKvLockMethod) {
                  return handleDefaultMockKvLock(req);
                }
                return { ok: false, message: 'not mocked' };
              },
            },
          }),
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
    kvRequests,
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
      if (req.url.startsWith('https://api.github.com/repos/octo/gh-desk/codespaces') && !req.url.includes('/machines') && req.method === 'GET') {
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
        return { ok: true, status: 201, body: JSON.stringify({ id: `cnb-${b.name}`, path: `my-org/${b.name}`, name: b.name, visibility_level: 'Private' }) };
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
        return { ok: true, status: 201, body: JSON.stringify({ id: 90811, full_name: `octo/${b.name}`, name: b.name, private: true, default_branch: 'main' }) };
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

    const initStatus = await workerMod.handleRpcMethod('plugin/init_home', { pluginVersion: '0.5.2' });
    assert.equal(initStatus.ok, true);
    assert.equal(initStatus.initialized, true);
    assert.equal(initStatus.permissionsOk, true);
    assert.equal(initStatus.schemaVersion, 2);
    assert.equal(initStatus.defaultVaultScope, 'default');
    assert.equal(initStatus.activeVaultProvider, 'cindy-vault');
    assert.equal(initStatus.vaultHealthy, true);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(isolatedHome).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'profiles')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'vaults')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'vaults', 'default')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'state')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(isolatedHome, 'manifest.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(isolatedHome, 'vaults', 'default', 'provider.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(isolatedHome, 'profiles', 'index.json')).mode & 0o777, 0o600);
    }

    const manifestDoc = JSON.parse(fs.readFileSync(path.join(isolatedHome, 'manifest.json'), 'utf8'));
    assert.equal(manifestDoc.schemaVersion, 2);
    assert.equal(manifestDoc.defaultVaultScope, 'default');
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
    const providerPath = path.join(homeDir, 'vaults', 'default', 'provider.json');
    fs.writeFileSync(
      providerPath,
      JSON.stringify({
        schemaVersion: 2,
        scope: 'default',
        provider: 'local-vault',
        mode: 'file-encrypted',
        file: 'vaults/default/secrets.enc',
        passphraseEnv: 'TEST_CLOUDDIVE_VAULT_PASS',
      }),
      { mode: 0o600 },
    );
    const pass = 'ultra-strong-test-passphrase-2026!';
    const encProv = vaultMod.createVaultProvider({ pluginHome: homeDir, passphrase: pass });
    await encProv.setSecret('cnb_token', 'cnb-plaintext-value-9988776655');
    await encProv.setSecret('clouddive_api_token', 'gw-plaintext-value-1122334455');

    const encFilePath = path.join(homeDir, 'vaults', 'default', 'secrets.enc');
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
      JSON.stringify({ schemaVersion: 2, scope: 'default', provider: 'local-vault', mode: 'file-encrypted', file: '../outside-secret.enc' }),
      { mode: 0o600 },
    );
    const travProv = vaultMod.createVaultProvider({ pluginHome: homeDir, passphrase: pass });
    await assert.rejects(() => travProv.getSecret('cnb_token'), /escapes|forbidden/i);

    const symlinkVaultFile = path.join(homeDir, 'vaults', 'default', 'escape.enc');
    fs.symlinkSync(outsideFile, symlinkVaultFile);
    fs.writeFileSync(
      providerPath,
      JSON.stringify({ schemaVersion: 2, scope: 'default', provider: 'local-vault', mode: 'file-encrypted', file: 'vaults/default/escape.enc' }),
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
    const fakeBridge = path.join(homeDir, 'vaults', 'default', 'bridge.js');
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

  // READMEs document plugin-page "Use / 使用" quick workbench panel and v0.5.13
  const pluginReadme = fs.readFileSync(path.join(PLUGIN_DIR, 'README.md'), 'utf8');
  const pluginsRootReadme = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'README.md'), 'utf8');
  assert.match(pluginReadme, /v0\.5\.13/);
  assert.match(pluginReadme, /ui\/panel\.html/);
  assert.match(pluginReadme, /position:\s*"tab"|Use \/ 使用|使用/);
  assert.match(pluginsRootReadme, /v0\.5\.13/);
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

  // Verify core workbench elements & 3-step onboarding elements exist cleanly
  for (const id of [
    'hero-card', 'btn-refresh', 'hero-restart-strip', 'btn-hero-primary', 'btn-hero-secondary',
    'preview-box', 'profile-strip', 'tab-workbench', 'tab-create', 'tab-prefs',
    'panel-url-form', 'panel-res-grid', 'btn-act-save', 'btn-act-archives', 'btn-act-doctor', 'btn-act-sync',
    'archives-drawer', 'btn-pick-cnb', 'btn-pick-github', 'step2-connected-strip',
    'panel-cnb-token-box', 'panel-gh-token-box', 'mode-tab-attach', 'mode-tab-create',
    'panel-attach-form', 'panel-init-form',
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

// ---------------------------------------------------------------------------
// Multi-Scope Isolated Vaults & Fail-Closed Proxy Tests
// ---------------------------------------------------------------------------

test('multi-scope isolated Vaults enforce physical/cryptographic isolation, legacy v1 compatibility, and zero cross-scope impact', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-vault-v2-test-'));
  const homeDir = path.join(tmpBase, 'plugin-home');
  const legacyHome = path.join(tmpBase, 'legacy-v1-home');

  try {
    // 1. Legacy v1 layout (vault/provider.json + vault/secrets.enc) seamlessly read as default scope
    fs.mkdirSync(path.join(legacyHome, 'vault'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(legacyHome, 'profiles'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(legacyHome, 'state'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(legacyHome, 'manifest.json'),
      JSON.stringify({ schemaVersion: 1, pluginId: 'clouddive', activeVaultProvider: 'local-vault' }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(legacyHome, 'vault', 'provider.json'),
      JSON.stringify({
        schemaVersion: 1,
        provider: 'local-vault',
        mode: 'file-encrypted',
        file: 'vault/secrets.enc',
        passphraseEnv: 'LEGACY_TEST_PASS',
      }),
      { mode: 0o600 },
    );
    const legacyPass = 'legacy-v1-passphrase-2026!';
    const legacyProv = vaultMod.createVaultProvider({ pluginHome: legacyHome, scope: 'default', passphrase: legacyPass });
    await legacyProv.setSecret('cnb_token', 'legacy-cnb-tok-0001');
    assert.equal(await legacyProv.getSecret('cnb_token'), 'legacy-cnb-tok-0001');
    const legacyStatus = await vaultMod.getPluginHomeStatus({ pluginHome: legacyHome });
    assert.equal(legacyStatus.initialized, true);
    assert.equal(legacyStatus.activeVaultProvider, 'local-vault');

    // 2. Scope slug validation rejects default, empty, path traversal, slashes, uppercase
    assert.equal(vaultMod.validateVaultScope('work', { allowDefault: false }), 'work');
    assert.equal(vaultMod.validateVaultScope('team_a-1', { allowDefault: false }), 'team_a-1');
    for (const bad of ['', 'default', '../escape', 'a/b', 'Work', '-bad', 'a'.repeat(49)]) {
      assert.throws(
        () => vaultMod.validateVaultScope(bad, { allowDefault: false }),
        { code: 'VAULT_INVALID_SCOPE' },
        `Should reject isolated scope: ${bad}`,
      );
    }

    // 3. Initialize v2 plugin home + two independent isolated scopes: work & sandbox
    vaultMod.initPluginHome({ pluginHome: homeDir, pluginVersion: '0.5.2' });
    const workInit = await vaultMod.initVaultScope({ pluginHome: homeDir, scope: 'work', mode: 'file-encrypted' });
    const sandInit = await vaultMod.initVaultScope({ pluginHome: homeDir, scope: 'sandbox', mode: 'file-encrypted' });
    assert.equal(workInit.scope, 'work');
    assert.equal(sandInit.scope, 'sandbox');

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(homeDir, 'vaults', 'work')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(homeDir, 'vaults', 'work', 'provider.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(homeDir, 'vaults', 'work', '.master.key')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(homeDir, 'vaults', 'sandbox', '.master.key')).mode & 0o777, 0o600);
    }

    // Per-scope master keys are independent random bytes
    const workKey = fs.readFileSync(path.join(homeDir, 'vaults', 'work', '.master.key'), 'utf8');
    const sandKey = fs.readFileSync(path.join(homeDir, 'vaults', 'sandbox', '.master.key'), 'utf8');
    assert.notEqual(workKey, sandKey);

    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'work', key: 'cnb_token', value: 'work-cnb-secret-alpha-1111' });
    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'sandbox', key: 'cnb_token', value: 'sandbox-cnb-secret-beta-2222' });

    const workEncRaw = fs.readFileSync(path.join(homeDir, 'vaults', 'work', 'secrets.enc'), 'utf8');
    const sandEncRaw = fs.readFileSync(path.join(homeDir, 'vaults', 'sandbox', 'secrets.enc'), 'utf8');
    assert.doesNotMatch(workEncRaw, /work-cnb-secret-alpha-1111/);
    assert.doesNotMatch(sandEncRaw, /sandbox-cnb-secret-beta-2222/);
    assert.equal(JSON.parse(workEncRaw).scope, 'work');
    assert.equal(JSON.parse(sandEncRaw).scope, 'sandbox');

    const workProv = vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'work' });
    const sandProv = vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'sandbox' });
    assert.equal(await workProv.getSecret('cnb_token'), 'work-cnb-secret-alpha-1111');
    assert.equal(await sandProv.getSecret('cnb_token'), 'sandbox-cnb-secret-beta-2222');

    // 4. Cryptographic scope-AAD binding: even with identical passphrase, ciphertext from work CANNOT decrypt in sandbox!
    const sharedPass = 'identical-passphrase-for-aad-test!';
    const workPassEnc = path.join(homeDir, 'vaults', 'work', 'shared-test.enc');
    const sandPassEnc = path.join(homeDir, 'vaults', 'sandbox', 'shared-test.enc');
    fs.writeFileSync(
      path.join(homeDir, 'vaults', 'work', 'provider.json'),
      JSON.stringify({ schemaVersion: 2, scope: 'work', provider: 'local-vault', mode: 'file-encrypted', file: 'vaults/work/shared-test.enc', passphraseEnv: 'TEST_AAD_PASS' }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(homeDir, 'vaults', 'sandbox', 'provider.json'),
      JSON.stringify({ schemaVersion: 2, scope: 'sandbox', provider: 'local-vault', mode: 'file-encrypted', file: 'vaults/sandbox/shared-test.enc', passphraseEnv: 'TEST_AAD_PASS' }),
      { mode: 0o600 },
    );
    const workAadProv = vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'work', passphrase: sharedPass });
    await workAadProv.setSecret('cnb_token', 'work-only-aad-secret-7777');
    // Transplant ciphertext file from work -> sandbox
    fs.copyFileSync(workPassEnc, sandPassEnc);
    const sandAadProv = vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'sandbox', passphrase: sharedPass });
    await assert.rejects(() => sandAadProv.getSecret('cnb_token'), { code: /VAULT_SCOPE_MISMATCH|VAULT_DECRYPT_FAILED/ });

    // 5. Cross-scope physical path escape rejected (sandbox cannot reference vaults/work/secrets.enc)
    fs.writeFileSync(
      path.join(homeDir, 'vaults', 'sandbox', 'provider.json'),
      JSON.stringify({ schemaVersion: 2, scope: 'sandbox', provider: 'local-vault', mode: 'file-encrypted', file: 'vaults/work/secrets.enc', keyFile: 'vaults/work/.master.key' }),
      { mode: 0o600 },
    );
    const escapeProv = vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'sandbox' });
    await assert.rejects(() => escapeProv.getSecret('cnb_token'), { code: 'VAULT_PATH_ESCAPE' });

    // 6. Restore work & sandbox providers (clean tampered fixtures first — v0.5.6 forbids silent overwrite of existing provider.json) & verify updating/deleting work has ZERO impact on sandbox or default
    vaultMod.deleteVaultScopeManual({ pluginHome: homeDir, scope: 'work' });
    vaultMod.deleteVaultScopeManual({ pluginHome: homeDir, scope: 'sandbox' });
    await vaultMod.initVaultScope({ pluginHome: homeDir, scope: 'work', mode: 'file-encrypted' });
    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'work', key: 'cnb_token', value: 'work-restored-1111' });
    await vaultMod.initVaultScope({ pluginHome: homeDir, scope: 'sandbox', mode: 'file-encrypted' });
    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'sandbox', key: 'cnb_token', value: 'sandbox-survivor-3333' });
    const listedBefore = await vaultMod.listVaultScopes({ pluginHome: homeDir });
    assert.deepEqual(listedBefore.map((s) => s.scope), ['default', 'sandbox', 'work']);
    assert.doesNotMatch(JSON.stringify(listedBefore), /survivor-3333|work-restored-1111/);

    await vaultMod.deleteScopeSecret({ pluginHome: homeDir, scope: 'work', key: 'cnb_token' });
    assert.equal(await vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'work' }).getSecret('cnb_token'), null);
    assert.equal(await vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'sandbox' }).getSecret('cnb_token'), 'sandbox-survivor-3333');

    vaultMod.deleteVaultScope({ pluginHome: homeDir, scope: 'work' });
    assert.equal(fs.existsSync(path.join(homeDir, 'vaults', 'work')), false);
    assert.equal(await vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'sandbox' }).getSecret('cnb_token'), 'sandbox-survivor-3333');
    assert.throws(() => vaultMod.deleteVaultScope({ pluginHome: homeDir, scope: 'default' }), { code: 'VAULT_INVALID_SCOPE' });

    // 7. Non-existent isolated scope fails closed
    assert.throws(() => vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'ghost-scope' }), { code: 'VAULT_SCOPE_NOT_FOUND' });
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('worker vault/proxy_fetch enforces 4-host allowlist, header hygiene, redirect refusal, secret scrubbing, and Fail-Closed scoped git sync', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-proxy-test-'));
  const homeDir = path.join(tmpBase, 'plugin-home');
  const prevEnv = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = homeDir;

  try {
    vaultMod.initPluginHome({ pluginHome: homeDir, pluginVersion: '0.5.2' });
    await vaultMod.initVaultScope({ pluginHome: homeDir, scope: 'work', mode: 'file-encrypted' });
    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'work', key: 'cnb_token', value: 'cnb-iso-work-tok-99998888' });
    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'work', key: 'github_token', value: 'ghp-iso-work-tok-77776666' });
    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'work', key: 'clouddive_api_token', value: 'gw-iso-work-tok-55554444' });

    // 1. Allowlist checks: all 4 allowed HTTPS host families pass
    for (const [url, expectedAuth] of [
      ['https://api.cnb.cool/user', 'Bearer cnb-iso-work-tok-99998888'],
      ['https://api.github.com/user', 'Bearer ghp-iso-work-tok-77776666'],
      ['https://biz-18866.cnb.run/health', 'Bearer gw-iso-work-tok-55554444'],
      ['https://cs-abc-18866.app.github.dev/health', 'Bearer gw-iso-work-tok-55554444'],
    ]) {
      let seenAuth = '';
      const res = await workerMod.opVaultProxyFetch(
        { vaultScope: 'work', url, method: 'GET' },
        {
          _pluginHome: homeDir,
          _transportFn: async (req) => {
            seenAuth = req.headers.Authorization;
            return { status: 200, headers: {}, body: JSON.stringify({ ok: true, echo: req.headers.Authorization }) };
          },
        },
      );
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(seenAuth, expectedAuth);
      // Secret scrubbing ensures upstream echoed token is redacted before returning to main.js
      assert.doesNotMatch(res.body, /99998888|77776666|55554444/);
      assert.match(res.body, /\[REDACTED\]/);
    }

    // 2. Disallowed hosts, non-HTTPS, credentials in URL, bare wildcard roots rejected
    for (const badUrl of [
      'https://evil.example.com/steal',
      'http://api.cnb.cool/user',
      'https://api.cnb.cool.evil.com/user',
      'https://user:pass@api.cnb.cool/user',
      'https://127.0.0.1:8080/health',
      'https://cnb.run/health',
      'https://app.github.dev/health',
    ]) {
      await assert.rejects(
        () => workerMod.opVaultProxyFetch({ vaultScope: 'work', url: badUrl }, { _pluginHome: homeDir }),
        { code: 'PROXY_HOST_FORBIDDEN' },
        `Should reject URL: ${badUrl}`,
      );
    }

    // 3. Custom Host and caller-supplied Authorization headers refused
    await assert.rejects(
      () =>
        workerMod.opVaultProxyFetch(
          { vaultScope: 'work', url: 'https://api.cnb.cool/user', headers: { Host: 'evil.example.com' } },
          { _pluginHome: homeDir },
        ),
      { code: 'PROXY_HOST_HEADER_FORBIDDEN' },
    );
    await assert.rejects(
      () =>
        workerMod.opVaultProxyFetch(
          { vaultScope: 'work', url: 'https://api.cnb.cool/user', headers: { Authorization: 'Bearer spoof' } },
          { _pluginHome: homeDir },
        ),
      { code: 'PROXY_AUTH_HEADER_FORBIDDEN' },
    );

    // 4. 3xx redirect refused (prevents credential theft via open redirect)
    await assert.rejects(
      () =>
        workerMod.opVaultProxyFetch(
          { vaultScope: 'work', url: 'https://api.cnb.cool/user' },
          {
            _pluginHome: homeDir,
            _transportFn: async () => ({ status: 302, headers: { location: 'https://evil.example.com/' }, body: '' }),
          },
        ),
      { code: 'PROXY_REDIRECT_FORBIDDEN' },
    );

    // 5. Fail-Closed when isolated scope lacks required key (never borrows global default!)
    await vaultMod.initVaultScope({ pluginHome: homeDir, scope: 'empty-iso', mode: 'file-encrypted' });
    await assert.rejects(
      () =>
        workerMod.opVaultProxyFetch(
          { vaultScope: 'empty-iso', url: 'https://api.cnb.cool/user' },
          { _pluginHome: homeDir },
        ),
      { code: 'VAULT_SECRET_MISSING', message: /empty-iso/ },
    );

    // 6. Worker cnb/sync_secrets with vaultScope is strictly Fail-Closed (ignores global request.cindy.secrets)
    //    AND auto-generates scoped clouddive_api_token & archive_key inside Worker when requested
    const secretsBare = path.join(tmpBase, 'acme', 'secrets.git');
    fs.mkdirSync(secretsBare, { recursive: true });
    execFileSync('git', ['init', '--bare', secretsBare]);
    const fileBase = `file://${tmpBase}`;
    const globalHostBag = {
      cnb_git_token: 'GLOBAL_HOST_CNB_MUST_NOT_BE_USED',
      gateway_sync_token: 'GLOBAL_HOST_GW_MUST_NOT_BE_USED',
      archive_key: 'GLOBAL_HOST_AK_MUST_NOT_BE_USED',
    };

    // empty-iso has NO cnb_token -> must fail closed even though globalHostBag has cnb_git_token!
    await assert.rejects(
      () =>
        workerMod.handleRpcMethod(
          'cnb/sync_secrets',
          {
            vaultScope: 'empty-iso',
            secretsRepo: 'acme/secrets',
            secretsFile: 'clouddive-empty-iso.yml',
            allowSlugs: ['acme/desk-iso'],
            _testGitBaseUrl: fileBase,
            _testSkipAnonymousCheck: true,
          },
          { secrets: globalHostBag },
        ),
      { code: 'VAULT_SECRET_MISSING', message: /empty-iso/ },
    );

    // fresh-iso has ONLY cnb_token -> autoGenerateSecrets creates scoped gw & archive_key inside Worker!
    await vaultMod.initVaultScope({ pluginHome: homeDir, scope: 'fresh-iso', mode: 'file-encrypted' });
    await vaultMod.setScopeSecret({ pluginHome: homeDir, scope: 'fresh-iso', key: 'cnb_token', value: 'fresh-iso-cnb-tok-123456' });
    const isoSync = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      {
        vaultScope: 'fresh-iso',
        autoGenerateSecrets: true,
        allowArchiveKeyWrite: true,
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive-fresh-iso.yml',
        allowSlugs: ['acme/desk-fresh'],
        _testGitBaseUrl: fileBase,
        _testSkipAnonymousCheck: true,
      },
      { secrets: globalHostBag },
    );
    assert.equal(isoSync.synced, true);
    assert.doesNotMatch(JSON.stringify(isoSync), /fresh-iso-cnb-tok|GLOBAL_HOST_/);

    // Verify bare repo received the newly generated scoped keys (NOT globalHostBag values!)
    const pushedSecretsYml = execFileSync('git', ['--git-dir', secretsBare, 'show', 'main:clouddive-fresh-iso.yml'], { encoding: 'utf8' });
    assert.doesNotMatch(pushedSecretsYml, /GLOBAL_HOST_/);
    const freshProv = vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'fresh-iso' });
    const genGw = await freshProv.getSecret('clouddive_api_token');
    const genAk = await freshProv.getSecret('archive_key');
    assert.ok(genGw && genGw.length >= 32);
    assert.ok(genAk && genAk.length >= 32);
    assert.ok(pushedSecretsYml.includes(genGw));
    assert.ok(pushedSecretsYml.includes(genAk));
  } finally {
    if (prevEnv === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('main.js derives independent CNB secretsFile per new profile, routes isolated profiles Fail-Closed without cindy.fetch, and enforces PROFILE_VAULT_IMMUTABLE', async () => {
  const cindyFetchUrls = [];
  const proxyFetchCalls = [];
  const nodeCalls = [];
  let proxyMissingSecret = false;

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      default_resolution: '1920x1080',
      default_cpus: 4,
      profiles: [
        // Legacy profile without explicit secretsFile stays backward-compatible with clouddive.yml
        { id: 'legacy-default', label: 'Legacy', backend: 'cnb', repo: 'acme/legacy-desk', branch: 'main', port: '18866' },
      ],
      defaultProfileId: 'legacy-default',
    },
    nodeHandler: async (req) => {
      nodeCalls.push(req);
      if (req.method === 'vault/init_scope') {
        return { ok: true, result: { ok: true, scope: req.params.scope, mode: req.params.mode || 'file-encrypted' } };
      }
      if (req.method === 'vault/inspect_init_scope') {
        return { ok: true, result: { ok: true, scope: req.params.scope, exists: false, initState: '', journal: null, activeLease: null, keys: {} } };
      }
      if (req.method === 'vault/init_scope') {
        return {
          ok: true,
          result: {
            ok: true,
            created: true,
            resumed: false,
            scope: req.params.scope,
            initOpId: 'op-v14-iso',
            generation: 1,
            leaseToken: 'lease-v14-iso',
            journal: {
              initOpId: 'op-v14-iso',
              generation: 1,
              createdRunnerRepo: false,
              allowArchiveKeyInit: false,
              emptyRepoConfirmed: true,
              steps: {},
            },
          },
        };
      }
      if (req.method === 'vault/prepare_init_secrets' || req.method === 'vault/update_init_journal' || req.method === 'vault/mark_scope_ready' || req.method === 'vault/rollback_scope' || req.method === 'vault/release_init_lease') {
        return { ok: true, result: { ok: true, scope: req.params.scope } };
      }
      if (req.method === 'vault/set_secret') {
        return { ok: true, result: { ok: true, scope: req.params.scope, key: req.params.key, saved: true } };
      }
      if (req.method === 'cnb/sync_secrets') {
        return { ok: true, result: { ok: true, synced: true, secretsRepo: req.params.secretsRepo, secretsFile: req.params.secretsFile } };
      }
      if (req.method === 'cnb/bootstrap_repo') {
        return { ok: true, result: { ok: true, written: ['.cnb.yml', '.cnb/web_trigger.yml', '.cnb/api_trigger.yml'] } };
      }
      if (req.method === 'vault/proxy_fetch') {
        proxyFetchCalls.push(req.params);
        if (proxyMissingSecret) {
          return { ok: false, message: `VAULT_SECRET_MISSING: isolated scope "${req.params.vaultScope}" has no cnb_token` };
        }
        const u = req.params.url;
        if (u === 'https://api.cnb.cool/iso-org/iso-desk' && (req.params.method || 'GET') === 'GET') {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) } };
        }
        if (u === 'https://api.cnb.cool/iso-org/iso-desk/-/git/branches/main') {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) } };
        }
        if (u === 'https://api.cnb.cool/iso-org/secrets' && (req.params.method || 'GET') === 'GET') {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) } };
        }
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            result: {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [{ sn: 'cnb-iso-1', slug: 'iso-org/iso-desk', branch: 'main', status: 'running', business_id: 'biz-iso' }],
              }),
            },
          };
        }
        if (u === 'https://biz-iso-18866.cnb.run/health') {
          return {
            ok: true,
            result: { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: '1920x1080' }) },
          };
        }
        if (u === 'https://biz-iso-18866.cnb.run/status') {
          return {
            ok: true,
            result: { ok: true, status: 200, body: JSON.stringify({ resolution: '1920x1080', cpus: 4, autoOverlay: true }) },
          };
        }
        if (u === 'https://biz-iso-18866.cnb.run/browser') {
          return {
            ok: true,
            result: { ok: true, status: 200, body: JSON.stringify({ ok: true, result: { screenshot: '/tmp/iso-shot.png', url: 'https://example.com' } }) },
          };
        }
        return { ok: true, result: { ok: true, status: 404, body: '{}' } };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      cindyFetchUrls.push({ url: req.url, as: req.as || 'text' });
      if (req.url === 'https://api.cnb.cool/acme/team-a' || req.url === 'https://api.cnb.cool/acme/secrets') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (req.url === 'https://api.cnb.cool/acme/team-a/-/git/branches/main') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `v14-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. New global-inherit CNB profile derives independent secretsFile: clouddive-team-a.yml
  const inheritInit = await rpc('ui/init_repo', {
    backend: 'cnb',
    owner: 'acme',
    repoName: 'team-a',
    profileId: 'team-a',
    cpus: 4,
    resolution: '1920x1080',
  });
  assert.equal(inheritInit.ok, true);
  assert.equal(inheritInit.result.secretsFile, 'clouddive-team-a.yml');
  assert.equal(inheritInit.result.vaultMode, 'inherit');
  const teamProf = harness.getKv().profiles.find((p) => p.id === 'team-a');
  assert.equal(teamProf.secretsFile, 'clouddive-team-a.yml');
  assert.equal(teamProf.vaultMode, 'inherit');
  // Legacy profile keeps backward-compatible empty secretsFile (resolved to clouddive.yml)
  const legacyProf = harness.getKv().profiles.find((p) => p.id === 'legacy-default');
  assert.equal(legacyProf.secretsFile, undefined);

  // 2. New isolated CNB profile routes 100% through vault/proxy_fetch & Worker (ZERO cindy.fetch calls, ZERO plaintext in /kv!)
  cindyFetchUrls.length = 0;
  proxyFetchCalls.length = 0;
  const isoInit = await rpc('ui/init_repo', {
    backend: 'cnb',
    owner: 'iso-org',
    repoName: 'iso-desk',
    profileId: 'work-iso',
    cpus: 4,
    resolution: '1920x1080',
    vaultMode: 'isolated',
    vaultScope: 'work-iso',
    vaultProviderMode: 'file-encrypted',
    vaultPlatformToken: 'ISO_SECRET_TOKEN_NEVER_IN_KV_8888',
  });
  assert.equal(isoInit.ok, true);
  assert.equal(isoInit.result.vaultMode, 'isolated');
  assert.equal(isoInit.result.vaultScope, 'work-iso');
  assert.equal(isoInit.result.secretsFile, 'clouddive-work-iso.yml');
  assert.equal(cindyFetchUrls.length, 0, 'Isolated profile init MUST NEVER call global cindy.fetch');
  assert.ok(proxyFetchCalls.length >= 2, 'Isolated profile init must route CNB API via vault/proxy_fetch');
  assert.ok(
    nodeCalls.some(
      (c) =>
        c.method === 'vault/init_scope' &&
        c.params.scope === 'work-iso' &&
        c.params.initialSecrets?.cnb_token === 'ISO_SECRET_TOKEN_NEVER_IN_KV_8888',
    ),
  );
  assert.ok(nodeCalls.some((c) => c.method === 'vault/prepare_init_secrets' && c.params.scope === 'work-iso'));
  assert.ok(nodeCalls.some((c) => c.method === 'cnb/sync_secrets' && c.params.vaultScope === 'work-iso' && c.params.autoGenerateSecrets === false));
  assert.doesNotMatch(JSON.stringify(harness.getKv()), /ISO_SECRET_TOKEN_NEVER_IN_KV_8888/);

  // 3. Isolated profile screenshot does NOT call cindy.fetch({ as: 'media' }) (prevents global token leakage)
  cindyFetchUrls.length = 0;
  const isoShot = await harness.callTool('clouddive_browser', { profile: 'work-iso', action: 'screenshot' });
  assert.equal(isoShot.resMsg.ok, true);
  assert.equal(cindyFetchUrls.length, 0, 'Isolated profile browser screenshot must NOT leak global token via cindy.fetch');

  // 4. Fail-Closed: when isolated scope lacks secret, clouddive_up fails with scope error and makes 0 cindy.fetch calls
  proxyMissingSecret = true;
  cindyFetchUrls.length = 0;
  const isoFail = await harness.callTool('clouddive_up', { profile: 'work-iso' });
  assert.equal(isoFail.resMsg.ok, false);
  assert.match(String(isoFail.resMsg.message || ''), /VAULT_SECRET_MISSING|work-iso/);
  assert.equal(cindyFetchUrls.length, 0, 'Fail-Closed isolated profile must NEVER fall back to global cindy.fetch');

  // 5. Game-save rule: existing profiles CANNOT toggle vaultMode or vaultScope in place (PROFILE_VAULT_IMMUTABLE)
  const mutateAttempt1 = await rpc('ui/init_repo', {
    backend: 'cnb',
    owner: 'iso-org',
    repoName: 'iso-desk',
    profileId: 'work-iso',
    vaultMode: 'inherit',
  });
  assert.equal(mutateAttempt1.ok, false);
  assert.match(String(mutateAttempt1.error || ''), /不支持原地切换|switching Vault ownership/i);

  const mutateAttempt2 = await rpc('ui/init_repo', {
    backend: 'cnb',
    owner: 'acme',
    repoName: 'team-a',
    profileId: 'team-a',
    vaultMode: 'isolated',
    vaultScope: 'team-a',
  });
  assert.equal(mutateAttempt2.ok, false);
  assert.match(String(mutateAttempt2.error || ''), /不支持原地切换|switching Vault ownership/i);
});

test('v0.5.0 UI regression assertions cover 3-step consumer onboarding, symmetric CNB/GitHub connect, panel polish, and New-Profile-only Vault toggle', () => {
  const panelCss = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.css'), 'utf8');
  const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.html'), 'utf8');
  const panelJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.js'), 'utf8');
  const wsHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'workspace.html'), 'utf8');
  const wsJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'workspace.js'), 'utf8');
  const setHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings.html'), 'utf8');
  const setJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings.js'), 'utf8');
  const manifest = readJson('ghost.json');

  // Bug 1: Prefs tab stacked vertical layout & full-width select for narrow 320px-420px panel
  assert.match(panelCss, /\.cd-pref-row\s*\{[^}]*flex-direction:\s*column/s);
  assert.match(panelCss, /\.cd-select-compact\s*\{[^}]*width:\s*100%[^}]*min-width:\s*0[^}]*box-sizing:\s*border-box/s);

  // Bug 2: #pill-home-state & #pill-vault-state never default to static "..." and never silently swallow errors
  const sharedJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'shared.js'), 'utf8');
  assert.doesNotMatch(panelHtml, /id="pill-home-state">\.\.\.</);
  assert.doesNotMatch(panelHtml, /id="pill-vault-state">\.\.\.</);
  assert.match(panelHtml, /id="home-error-note"/);
  assert.match(sharedJs, /rpc-ack/);
  assert.match(panelJs, /createRpcClient/);
  assert.match(panelJs, /pluginHomeStatus\s*=\s*['"]error['"]/);
  assert.match(setJs, /createRpcClient/);
  assert.match(setJs, /lastPluginHomeError/);

  // Bug 3: Hero subtitle allows multi-line wrapping (no single-line ellipsis clipping)
  const heroSubRule = panelCss.match(/\.cd-hero-sub\s*\{[^}]*\}/)?.[0] || '';
  assert.match(heroSubRule, /white-space:\s*normal/);
  assert.doesNotMatch(heroSubRule, /text-overflow:\s*ellipsis/);
  assert.doesNotMatch(heroSubRule, /white-space:\s*nowrap/);
  assert.match(panelJs, /3 步快速开始 · 选 CNB（推荐）→ 连一次令牌 → 接入或新建私有仓/);

  // 0-profile auto-entry into onboarding tab + default recommended CNB
  assert.match(panelJs, /kvState\.profiles\.length === 0 && !userSelectedTabManually/);
  assert.match(panelHtml, /class="cd-backend-card is-selected" id="btn-pick-cnb"/);
  assert.match(panelHtml, /data-i18n="badge_recommended"/);

  // Symmetric in-place write-only CNB & GitHub token save matching exact ghost.json URLs
  const manifestCnbUrl = manifest.network.secrets.find((s) => s.key === 'cnb_token')?.url;
  const manifestGhUrl = manifest.network.secrets.find((s) => s.key === 'github_token')?.url;
  assert.equal(manifestCnbUrl, 'https://cnb.cool/profile/token');
  assert.equal(manifestGhUrl, 'https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive');
  assert.ok(panelHtml.includes(`href="${manifestCnbUrl}"`), 'Panel CNB link must match ghost.json url verbatim');
  assert.ok(panelHtml.includes(`href="${manifestGhUrl}"`), 'Panel GitHub link must match ghost.json url verbatim');
  assert.ok(panelHtml.includes('id="panel-cnb-token-box"'));
  assert.ok(panelHtml.includes('id="panel-cnb-token-input"'));
  assert.ok(panelHtml.includes('id="btn-save-cnb-token"'));
  assert.ok(panelHtml.includes('id="panel-gh-token-box"'));
  assert.ok(panelHtml.includes('id="panel-gh-token-input"'));
  assert.ok(panelHtml.includes('id="btn-save-gh-token"'));
  assert.match(panelJs, /saveSecretPair\(\s*['"]cnb_token['"],\s*['"]cnb_git_token['"]/);
  assert.match(panelJs, /saveSecretPair\(\s*['"]github_token['"],\s*['"]github_sync_pat['"]/);
  assert.match(panelJs, /ui\/discover_account_repos/);
  assert.match(panelJs, /ui\/inspect_existing_repo/);
  assert.match(panelJs, /ui\/attach_existing_repo/);
  assert.match(wsJs, /ui\/discover_account_repos/);
  assert.match(wsJs, /ui\/attach_existing_repo/);
  assert.match(setJs, /ui\/discover_account_repos/);
  assert.match(setJs, /ui\/attach_existing_repo/);

  for (const [name, txt] of [
    ['ui/panel.html', panelHtml],
    ['ui/panel.js', panelJs],
    ['ui/workspace.html', wsHtml],
    ['ui/workspace.js', wsJs],
    ['ui/settings.html', setHtml],
    ['ui/settings.js', setJs],
  ]) {
    assert.doesNotMatch(txt, /右上角齿轮|top-right gear/i, `${name} must not use outdated gear icon copy`);
  }

  // Game-save Vault isolation toggle appears ONLY in New/Attach onboarding areas, NEVER in existing profile editor
  const panelCreatePane = panelHtml.slice(panelHtml.indexOf('id="pane-create"'), panelHtml.indexOf('id="pane-prefs"'));
  assert.ok(panelCreatePane.includes('id="init-vault-isolated"'), 'panel New/Attach onboarding must contain Vault isolation switch');
  assert.ok(panelCreatePane.includes('id="btn-discover-iso-repos"'), 'panel onboarding must support isolated-token repo discovery');
  assert.ok(panelHtml.includes('id="hero-vault-badge"'), 'panel Hero must display read-only Vault badge');
  assert.ok(panelHtml.includes('id="workbench-isolated-vault-card"'), 'panel Workbench must expose single-scope token updater');
  assert.ok(panelHtml.includes('id="panel-vault-scopes"'), 'panel Prefs must display Vault scopes overview');

  const wsInitPanel = wsHtml.slice(wsHtml.indexOf('id="ws-init-panel"'), wsHtml.indexOf('</section>', wsHtml.indexOf('id="ws-init-panel"')));
  assert.ok(wsInitPanel.includes('id="ws-init-vault-isolated"'), 'workspace onboarding must contain Vault isolation switch');
  assert.ok(wsInitPanel.includes('id="ws-btn-discover-iso"'), 'workspace onboarding must support isolated-token repo discovery');

  const setTop = setHtml.slice(setHtml.indexOf('id="set-onboarding-top"'), setHtml.indexOf('id="set-discover-wrap"'));
  const setEditForm = setHtml.slice(setHtml.indexOf('id="profile-form"'), setHtml.indexOf('</form>', setHtml.indexOf('id="profile-form"')));
  assert.ok(setTop.includes('id="init-vault-isolated"'), 'settings onboarding must contain Vault isolation switch');
  assert.equal(setEditForm.includes('vault-isolated'), false, 'settings existing profile edit form must NOT allow switching Vault mode');
  assert.ok(setHtml.includes('id="settings-vault-scopes"'), 'settings must display Vault scopes overview');
});

test('v0.5.1 CNB token visual guide modal, ? help buttons, and plain-language hints exist across panel, workspace, and settings', () => {
  const guideImgPath = path.join(PLUGIN_DIR, 'assets', 'cnb-token-guide.jpg');
  assert.ok(fs.existsSync(guideImgPath), 'assets/cnb-token-guide.jpg must exist');
  const guideSize = fs.statSync(guideImgPath).size;
  assert.ok(guideSize > 10 * 1024 && guideSize <= 120 * 1024, `assets/cnb-token-guide.jpg size ${guideSize} out of expected range`);

  const surfaces = [
    { name: 'panel', html: 'ui/panel.html', css: 'ui/panel.css', js: 'ui/panel.js', minButtons: 2 },
    { name: 'workspace', html: 'ui/workspace.html', css: 'ui/workspace.css', js: 'ui/workspace.js', minButtons: 2 },
    { name: 'settings', html: 'ui/settings.html', css: 'ui/settings.css', js: 'ui/settings.js', minButtons: 2 },
  ];

  for (const s of surfaces) {
    const html = fs.readFileSync(path.join(PLUGIN_DIR, s.html), 'utf8');
    const css = fs.readFileSync(path.join(PLUGIN_DIR, s.css), 'utf8');
    const js = fs.readFileSync(path.join(PLUGIN_DIR, s.js), 'utf8');

    const helpBtnMatches = html.match(/class="cd-help-btn"[^>]*data-open-cnb-guide/g) || [];
    assert.ok(
      helpBtnMatches.length >= s.minButtons,
      `${s.html} must render at least ${s.minButtons} circular ? help buttons (found ${helpBtnMatches.length})`,
    );
    assert.ok(html.includes('aria-label="查看 CNB 令牌权限勾选示例"'), `${s.html} must include accessible aria-label on ? button`);
    assert.ok(html.includes('id="cnb-guide-modal"'), `${s.html} must include #cnb-guide-modal dialog`);
    assert.ok(html.includes('role="dialog"') && html.includes('aria-modal="true"'), `${s.html} modal must declare dialog/aria-modal`);
    assert.ok(html.includes('src="/assets/cnb-token-guide.jpg"'), `${s.html} modal must reference /assets/cnb-token-guide.jpg`);
    assert.ok(html.includes('href="https://cnb.cool/profile/token"'), `${s.html} modal footer must link to CNB token console`);

    // Zero inline scripts / handlers / innerHTML / target="_blank"
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${s.html} must not have inline <script>`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${s.html} must not have inline event handlers`);
    assert.doesNotMatch(html, /target\s*=\s*["']_blank["']/i, `${s.html} must not use target="_blank"`);
    assert.doesNotMatch(js, /innerHTML\s*=/i, `${s.js} must not assign innerHTML`);

    // Plain-language bilingual CNB hint & modal interactive logic (shared via ui/shared.js)
    const sharedJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'shared.js'), 'utf8');
    assert.match(js, /最省心：资源范围选「全部」，下面授权范围每一行直接把最右边一列点满即可（点「\?」看完整示意图）。仅写入 Cindy 加密保险库。/);
    assert.match(js, /Easiest setup: choose "All" resources and select the rightmost option on every permission row \(click "\?" for the visual guide\)\. Saved only to Cindy encrypted vault\./);
    assert.match(js, /guide_modal_title/);
    assert.match(js, /guide_modal_tip/);
    assert.match(js, /createGuideModalController/);
    assert.match(sharedJs, /Escape/);
    assert.match(sharedJs, /is-zoomed/);
    assert.match(sharedJs, /is-scrolling/);

    // CSS styling & dark/light compatibility
    assert.match(css, /\.cd-help-btn\b/);
    assert.match(css, /\.cd-modal-backdrop\b/);
    assert.match(css, /\.cd-guide-img\.is-zoomed\b/);
    assert.match(css, /\.cd-modal-body\.is-scrolling::-webkit-scrollbar-thumb/);
    assert.doesNotMatch(css, /color-scheme\s*:/i, `${s.css} must not hardcode color-scheme`);
  }

  // Ensure stale 0.5.0 / 0.5.1 / 0.5.2 .cindy artifacts are removed
  for (const oldVer of ['0.5.0', '0.5.1', '0.5.2']) {
    assert.equal(
      fs.existsSync(path.join(PLUGIN_DIR, `clouddive-${oldVer}.cindy`)),
      false,
      `Old clouddive-${oldVer}.cindy package must be cleaned up`,
    );
  }
});

// ---------------------------------------------------------------------------
// v0.5.0 Tests: Account & Private Repo Discovery + Lossless Existing Repo Attach
// ---------------------------------------------------------------------------

test('v0.5.0 ui/discover_account_repos filters public repos, parses .cnb.yml & devcontainer.json, sorts unbound CloudDive first, and supports ephemeral isolated discovery', async () => {
  const cindyFetchUrls = [];
  const proxyFetchCalls = [];

  const cnbYmlMain = [
    '$:',
    '  vscode:',
    '    - runner:',
    '        cpus: 8',
    '      imports:',
    '        - https://cnb.cool/my-org/secrets/-/blob/main/clouddive-work.yml',
    '      env:',
    '        CLOUDDIVE_RESOLUTION: "2560x1440"',
    '        CLOUDDIVE_STATE_TAG: "state-v2"',
    '      stages:',
    '        - name: boot',
    '          script: /opt/clouddive/boot-clouddive.sh',
  ].join('\n');

  const cnbYmlBound = [
    '$:',
    '  vscode:',
    '    - runner:',
    '        cpus: 4',
    '      imports:',
    '        - https://cnb.cool/my-org/secrets/-/blob/main/clouddive.yml',
    '      stages:',
    '        - script: /opt/clouddive/boot-clouddive.sh',
  ].join('\n');

  const dcJson = JSON.stringify({
    name: 'CloudDive Desktop',
    image: 'ghcr.io/example/clouddive:latest',
    hostRequirements: { cpus: 8 },
    containerEnv: {
      CLOUDDIVE_BACKEND: 'github',
      CLOUDDIVE_RESOLUTION: '1920x1200',
      CLOUDDIVE_GITHUB_MACHINE: 'premiumLinux',
    },
  });

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      profiles: [
        { id: 'bound-cnb', backend: 'cnb', repo: 'my-org/bound-desktop', branch: 'main' },
        { id: 'bound-gh', backend: 'github', repo: 'octo/gh-bound-desk', branch: 'main' },
      ],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/proxy_fetch') {
        proxyFetchCalls.push(req.params);
        if (req.params.url === 'https://api.cnb.cool/user') {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ username: 'iso-alice', nickname: 'Iso Alice' }) } };
        }
        if (req.params.url.startsWith('https://api.cnb.cool/user/groups')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify([{ path: 'iso-team' }]) } };
        }
        if (req.params.url.startsWith('https://api.cnb.cool/user/repos')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify([]) } };
        }
        if (req.params.url.startsWith('https://api.cnb.cool/iso-team/-/repos')) {
          return {
            ok: true,
            result: {
              ok: true,
              status: 200,
              body: JSON.stringify([
                { path: 'iso-team/public-noise', visibility_level: 'Public', default_branch: 'main', updated_at: '2026-12-20T00:00:00Z' },
                { path: 'iso-team/iso-clouddive', visibility_level: 'Private', default_branch: 'main', updated_at: '2026-12-21T00:00:00Z' },
              ]),
            },
          };
        }
        if (req.params.url.startsWith('https://api.cnb.cool/iso-team/iso-clouddive/-/git/contents/.cnb.yml')) {
          return {
            ok: true,
            result: {
              ok: true,
              status: 200,
              body: JSON.stringify({ encoding: 'base64', content: Buffer.from(cnbYmlMain, 'utf8').toString('base64') }),
            },
          };
        }
        return { ok: true, result: { ok: true, status: 404, body: '{}' } };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      cindyFetchUrls.push(req.url);
      // CNB global account
      if (req.url === 'https://api.cnb.cool/user') {
        return { ok: true, status: 200, body: JSON.stringify({ username: 'alice', nickname: 'Alice' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/user/groups')) {
        return { ok: true, status: 200, body: JSON.stringify([{ path: 'my-org' }, { path: 'side-org' }]) };
      }
      if (req.url.startsWith('https://api.cnb.cool/user/repos')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify([
            { path: 'my-org/public-site', visibility_level: 'Public', default_branch: 'main', updated_at: '2026-12-24T00:00:00Z' },
            { path: 'my-org/plain-notes', visibility_level: 'Private', default_branch: 'main', updated_at: '2026-12-23T00:00:00Z' },
          ]),
        };
      }
      if (req.url.startsWith('https://api.cnb.cool/my-org/-/repos')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify([
            { path: 'my-org/bound-desktop', visibility_level: 'Private', default_branch: 'main', updated_at: '2026-12-24T01:00:00Z' },
            { path: 'my-org/work-clouddive', visibility_level: 'Private', default_branch: 'main', updated_at: '2026-12-20T00:00:00Z' },
            { path: 'my-org/public-site', visibility_level: 'Public', default_branch: 'main', updated_at: '2026-12-24T00:00:00Z' },
          ]),
        };
      }
      if (req.url.startsWith('https://api.cnb.cool/side-org/-/repos')) {
        return { ok: true, status: 200, body: JSON.stringify([]) };
      }
      if (req.url.startsWith('https://api.cnb.cool/my-org/work-clouddive/-/git/contents/.cnb.yml')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(cnbYmlMain, 'utf8').toString('base64') }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/my-org/bound-desktop/-/git/contents/.cnb.yml')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(cnbYmlBound, 'utf8').toString('base64') }) };
      }

      // GitHub global account
      if (req.url === 'https://api.github.com/user') {
        return { ok: true, status: 200, body: JSON.stringify({ login: 'octo', name: 'Octocat' }) };
      }
      if (req.url.startsWith('https://api.github.com/user/orgs')) {
        return { ok: true, status: 200, body: JSON.stringify([{ login: 'octo-org' }]) };
      }
      if (req.url.startsWith('https://api.github.com/user/repos')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify([
            { full_name: 'octo/public-demo', private: false, default_branch: 'main', updated_at: '2026-12-24T02:00:00Z' },
            { full_name: 'octo/gh-bound-desk', private: true, default_branch: 'main', updated_at: '2026-12-24T01:00:00Z' },
            { full_name: 'octo-org/clouddive-dev', private: true, default_branch: 'main', updated_at: '2026-12-19T00:00:00Z' },
            { full_name: 'octo/scratch-private', private: true, default_branch: 'main', updated_at: '2026-12-23T00:00:00Z' },
          ]),
        };
      }
      if (req.url.startsWith('https://api.github.com/repos/octo-org/clouddive-dev/contents/.devcontainer/devcontainer.json')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(dcJson, 'utf8').toString('base64') }) };
      }
      if (req.url.startsWith('https://api.github.com/repos/octo/gh-bound-desk/contents/.devcontainer/devcontainer.json')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(dcJson, 'utf8').toString('base64') }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `disc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. CNB discovery: public filtered, unbound CloudDive pinned #1, .cnb.yml metadata parsed
  const cnbDisc = await rpc('ui/discover_account_repos', { backend: 'cnb' });
  assert.equal(cnbDisc.ok, true);
  assert.equal(cnbDisc.result.account.login, 'alice');
  assert.deepEqual(cnbDisc.result.owners, ['my-org', 'side-org']);
  assert.equal(cnbDisc.result.unboundCloudDiveCount, 1);
  assert.deepEqual(
    cnbDisc.result.repos.map((r) => r.slug),
    ['my-org/work-clouddive', 'my-org/bound-desktop', 'my-org/plain-notes'],
  );
  assert.equal(cnbDisc.result.repos[0].isCloudDive, true);
  assert.equal(cnbDisc.result.repos[0].alreadyBoundProfileId, '');
  assert.equal(cnbDisc.result.repos[0].detected.cpus, 8);
  assert.equal(cnbDisc.result.repos[0].detected.resolution, '2560x1440');
  assert.equal(cnbDisc.result.repos[0].detected.stateTag, 'state-v2');
  assert.equal(cnbDisc.result.repos[0].detected.secretsRepo, 'my-org/secrets');
  assert.equal(cnbDisc.result.repos[0].detected.secretsFile, 'clouddive-work.yml');
  assert.equal(cnbDisc.result.repos[1].alreadyBoundProfileId, 'bound-cnb');

  // 2. GitHub discovery: public filtered, unbound CloudDive pinned #1, devcontainer.json parsed
  const ghDisc = await rpc('ui/discover_account_repos', { backend: 'github' });
  assert.equal(ghDisc.ok, true);
  assert.equal(ghDisc.result.account.login, 'octo');
  assert.deepEqual(ghDisc.result.owners, ['octo', 'octo-org']);
  assert.equal(ghDisc.result.unboundCloudDiveCount, 1);
  assert.deepEqual(
    ghDisc.result.repos.map((r) => r.slug),
    ['octo-org/clouddive-dev', 'octo/gh-bound-desk', 'octo/scratch-private'],
  );
  assert.equal(ghDisc.result.repos[0].detected.cpus, 8);
  assert.equal(ghDisc.result.repos[0].detected.machine, 'premiumLinux');
  assert.equal(ghDisc.result.repos[0].detected.resolution, '1920x1200');
  assert.equal(ghDisc.result.repos[1].alreadyBoundProfileId, 'bound-gh');

  // 3. Ephemeral isolated-account discovery: routes 100% through vault/proxy_fetch (0 global cindy.fetch calls)
  cindyFetchUrls.length = 0;
  proxyFetchCalls.length = 0;
  const isoDisc = await rpc('ui/discover_account_repos', {
    backend: 'cnb',
    ephemeralToken: 'EPHEMERAL_ISO_CNB_TOKEN_9999',
  });
  assert.equal(isoDisc.ok, true);
  assert.equal(cindyFetchUrls.length, 0, 'Ephemeral isolated discovery must NEVER call global cindy.fetch');
  assert.ok(proxyFetchCalls.length >= 4);
  assert.equal(isoDisc.result.account.login, 'iso-alice');
  assert.deepEqual(isoDisc.result.repos.map((r) => r.slug), ['iso-team/iso-clouddive']);

  // 4. Worker ephemeralToken proxy strictly forbids non-GET and non-API hosts
  await assert.rejects(
    () => workerMod.opVaultProxyFetch({ ephemeralToken: 'tok-123', url: 'https://api.cnb.cool/user', method: 'POST' }),
    { code: 'PROXY_EPHEMERAL_RESTRICTED' },
  );
  await assert.rejects(
    () => workerMod.opVaultProxyFetch({ ephemeralToken: 'tok-123', url: 'https://biz-18866.cnb.run/health', method: 'GET' }),
    { code: 'PROXY_EPHEMERAL_RESTRICTED' },
  );
});

test('v0.5.0 worker inspects remote CNB secrets without plaintext leakage, losslessly adopts to isolated Vault, and supports apiTokenOnly without touching archive key', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-v05-worker-'));
  const homeDir = path.join(tmpBase, 'plugin-home');
  const prevEnv = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = homeDir;

  try {
    vaultMod.initPluginHome({ pluginHome: homeDir, pluginVersion: '0.5.2' });
    const secretsBare = path.join(tmpBase, 'acme', 'secrets.git');
    fs.mkdirSync(secretsBare, { recursive: true });
    execFileSync('git', ['init', '--bare', secretsBare]);
    const fileBase = `file://${tmpBase}`;

    const origApiTok = 'orig-remote-api-token-abcdef0123456789';
    const origArchiveKey = 'orig-remote-archive-key-9876543210fedcba';
    const cnbTok = 'cnb-valid-git-token-xyz987654';

    // Seed remote CNB secrets repo (explicit allowArchiveKeyWrite: true since Fail-Safe default is apiTokenOnly: true)
    const seedRes = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      {
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive.yml',
        allowSlugs: ['acme/existing-desk'],
        allowArchiveKeyWrite: true,
        _testGitBaseUrl: fileBase,
        _testSkipAnonymousCheck: true,
      },
      { secrets: { cnb_git_token: cnbTok, gateway_sync_token: origApiTok, archive_key: origArchiveKey } },
    );
    assert.equal(seedRes.synced, true);
    const headBefore = execFileSync('git', ['--git-dir', secretsBare, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // 1. Inspect via multiplexed cnb/sync_secrets (action='inspect'): matched vs mismatched fingerprint, ZERO plaintext!
    const inspMatch = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      {
        action: 'inspect',
        repo: 'acme/existing-desk',
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive.yml',
        _testGitBaseUrl: fileBase,
        _testSkipAnonymousCheck: true,
      },
      { secrets: { cnb_git_token: cnbTok, gateway_sync_token: origApiTok, archive_key: origArchiveKey } },
    );
    assert.equal(inspMatch.ok, true);
    assert.equal(inspMatch.exists, true);
    assert.equal(inspMatch.hasApiToken, true);
    assert.equal(inspMatch.hasArchiveKey, true);
    assert.equal(inspMatch.matchesLocalGatewayToken, true);
    assert.equal(inspMatch.matchesLocalArchiveKey, true);
    assert.equal(inspMatch.repoAllowed, true);
    assert.equal(inspMatch.apiTokenFingerprint, workerMod.sha256Fingerprint8(origApiTok));
    assert.match(inspMatch.apiTokenFingerprint, /^[0-9a-f]{8}$/);
    assert.doesNotMatch(JSON.stringify(inspMatch), new RegExp(`${origApiTok}|${origArchiveKey}|${cnbTok}`));

    const inspMismatch = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      {
        action: 'inspect',
        repo: 'acme/existing-desk',
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive.yml',
        _testGitBaseUrl: fileBase,
        _testSkipAnonymousCheck: true,
      },
      { secrets: { cnb_git_token: cnbTok, gateway_sync_token: 'different-local-gw-token-000000', archive_key: 'different-local-ak-000000' } },
    );
    assert.equal(inspMismatch.matchesLocalGatewayToken, false);
    assert.equal(inspMismatch.matchesLocalArchiveKey, false);

    // 2. Adopt into isolated Vault via multiplexed cnb/sync_secrets (action='adopt_to_scope'):
    //    plaintext never leaves Worker, bare secrets repo HEAD untouched, isolated Vault gets exact original secrets!
    const adoptRes = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      {
        action: 'adopt_to_scope',
        targetScope: 'adopted-desk',
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive.yml',
        _testGitBaseUrl: fileBase,
        _testSkipAnonymousCheck: true,
      },
      { secrets: { cnb_git_token: cnbTok, gateway_sync_token: 'different-local-gw-token-000000' } },
    );
    assert.equal(adoptRes.ok, true);
    assert.equal(adoptRes.adopted, true);
    assert.equal(adoptRes.scope, 'adopted-desk');
    assert.equal(adoptRes.hasCnbToken, true);
    assert.equal(adoptRes.hasApiToken, true);
    assert.equal(adoptRes.hasArchiveKey, true);
    assert.equal(adoptRes.apiTokenFingerprint, workerMod.sha256Fingerprint8(origApiTok));
    assert.doesNotMatch(JSON.stringify(adoptRes), new RegExp(`${origApiTok}|${origArchiveKey}|${cnbTok}`));

    const headAfterAdopt = execFileSync('git', ['--git-dir', secretsBare, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(headAfterAdopt, headBefore, 'Lossless adopt MUST NOT modify remote CNB secrets repo');

    const adoptedProv = vaultMod.createVaultProvider({ pluginHome: homeDir, scope: 'adopted-desk' });
    assert.equal(await adoptedProv.getSecret('cnb_token'), cnbTok);
    assert.equal(await adoptedProv.getSecret('clouddive_api_token'), origApiTok);
    assert.equal(await adoptedProv.getSecret('archive_key'), origArchiveKey);

    // 3. apiTokenOnly: true updates ONLY CLOUDDIVE_API_TOKEN and keeps remote CLOUDDIVE_ARCHIVE_KEY untouched
    const newApiTok = 'rotated-new-api-token-1122334455667788';
    const apiOnlyRes = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      {
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive.yml',
        allowSlugs: ['acme/existing-desk'],
        apiTokenOnly: true,
        _testGitBaseUrl: fileBase,
        _testSkipAnonymousCheck: true,
      },
      { secrets: { cnb_git_token: cnbTok, gateway_sync_token: newApiTok, archive_key: 'COMPLETELY_DIFFERENT_LOCAL_ARCHIVE_KEY_SHOULD_NOT_WRITE' } },
    );
    assert.equal(apiOnlyRes.synced, true);
    assert.equal(apiOnlyRes.apiTokenOnly, true);
    assert.equal(apiOnlyRes.touchedArchiveKey, false);

    const updatedYml = execFileSync('git', ['--git-dir', secretsBare, 'show', 'main:clouddive.yml'], { encoding: 'utf8' });
    assert.match(updatedYml, new RegExp(newApiTok));
    assert.match(updatedYml, new RegExp(origArchiveKey), 'Remote CLOUDDIVE_ARCHIVE_KEY MUST stay untouched under apiTokenOnly');
    assert.doesNotMatch(updatedYml, /COMPLETELY_DIFFERENT_LOCAL_ARCHIVE_KEY/);

    // 4. GitHub github/sync_secrets with apiTokenOnly: true syncs ONLY CLOUDDIVE_API_TOKEN (never touches CLOUDDIVE_ARCHIVE_KEY)
    const fakeGh = path.join(tmpBase, 'fake-gh.sh');
    const ghLog = path.join(tmpBase, 'gh-api-only.log');
    fs.writeFileSync(
      fakeGh,
      `#!/bin/sh\nVAL=$(cat)\necho "ARGS=$* LEN=\${#VAL}" >> "${ghLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const ghApiOnly = await workerMod.handleRpcMethod(
      'github/sync_secrets',
      { repo: 'octo/existing-gh', apiTokenOnly: true, _testGhBin: fakeGh },
      { secrets: { gateway_sync_token: newApiTok, archive_key: 'SHOULD_NOT_BE_SYNCED_ARCHIVE_KEY' } },
    );
    assert.equal(ghApiOnly.synced, true);
    assert.equal(ghApiOnly.apiTokenOnly, true);
    assert.equal(ghApiOnly.touchedArchiveKey, false);
    assert.deepEqual(ghApiOnly.syncedNames, ['CLOUDDIVE_API_TOKEN']);
    const ghLogTxt = fs.readFileSync(ghLog, 'utf8');
    assert.match(ghLogTxt, /CLOUDDIVE_API_TOKEN/);
    assert.doesNotMatch(ghLogTxt, /CLOUDDIVE_ARCHIVE_KEY/);
  } finally {
    if (prevEnv === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('v0.5.0 ui/attach_existing_repo refuses public repos, preserves .cnb.yml & devcontainer.json & archive keys, and supports lossless CNB/GitHub secret adoption', async () => {
  const nodeCalls = [];
  const devcontainerPuts = [];
  let mockMatchesLocal = false;

  const sampleCnbYml = [
    '$:',
    '  vscode:',
    '    - runner:',
    '        cpus: 8',
    '      imports:',
    '        - https://cnb.cool/acme/secrets/-/blob/main/clouddive-existing.yml',
    '      env:',
    '        CLOUDDIVE_RESOLUTION: "1920x1200"',
    '      stages:',
    '        - script: /opt/clouddive/boot-clouddive.sh',
  ].join('\n');

  const sampleDcJson = JSON.stringify({
    name: 'CloudDive Existing',
    image: 'ghcr.io/example/clouddive:latest',
    hostRequirements: { cpus: 4 },
    containerEnv: { CLOUDDIVE_BACKEND: 'github', CLOUDDIVE_RESOLUTION: '1600x900' },
  });

  const harness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: [] },
    secretsInitial: [
      { key: 'cnb_token', saved: true },
      { key: 'cnb_git_token', saved: true },
      { key: 'clouddive_api_token', saved: true },
      { key: 'gateway_sync_token', saved: true },
      { key: 'github_token', saved: true },
    ],
    nodeHandler: async (req) => {
      nodeCalls.push(req);
      if (req.method === 'cnb/sync_secrets' && req.params.action === 'inspect') {
        return {
          ok: true,
          result: {
            ok: true,
            exists: true,
            hasApiToken: true,
            hasArchiveKey: true,
            apiTokenFingerprint: 'a1b2c3d4',
            archiveKeyFingerprint: 'e5f60718',
            matchesLocalGatewayToken: mockMatchesLocal,
            matchesLocalArchiveKey: mockMatchesLocal,
            allowSlugs: ['acme/existing-desk'],
            repoAllowed: true,
          },
        };
      }
      if (req.method === 'cnb/sync_secrets' && req.params.action === 'adopt_to_scope') {
        return {
          ok: true,
          result: {
            ok: true,
            adopted: true,
            targetScope: req.params.targetScope,
            apiTokenFingerprint: 'a1b2c3d4',
            hasArchiveKey: true,
            touchedRemote: false,
          },
        };
      }
      if (req.method === 'cnb/sync_secrets' && req.params.apiTokenOnly === true) {
        return {
          ok: true,
          result: { ok: true, synced: true, updated: true, apiTokenOnly: true, touchedArchiveKey: false },
        };
      }
      if (req.method === 'github/sync_secrets' && req.params.apiTokenOnly === true) {
        return {
          ok: true,
          result: { ok: true, synced: true, apiTokenOnly: true, touchedArchiveKey: false, syncedNames: ['CLOUDDIVE_API_TOKEN'] },
        };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      if (req.url === 'https://api.cnb.cool/acme/public-desk') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Public' }) };
      }
      if (req.url === 'https://api.cnb.cool/acme/empty-priv') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (req.url === 'https://api.cnb.cool/acme/empty-priv/-/git/branches/main' || req.url === 'https://api.cnb.cool/acme/existing-desk/-/git/branches/main') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      }
      if (req.url === 'https://api.cnb.cool/acme/existing-desk') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/acme/existing-desk/-/git/contents/.cnb.yml')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(sampleCnbYml, 'utf8').toString('base64') }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/public-gh') {
        return { ok: true, status: 200, body: JSON.stringify({ private: false, default_branch: 'main' }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/existing-gh') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/existing-gh/branches/main') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      }
      if (req.url.startsWith('https://api.github.com/repos/octo/existing-gh/contents/.devcontainer/devcontainer.json')) {
        if (req.method === 'PUT') {
          devcontainerPuts.push(req);
          return { ok: true, status: 200, body: '{}' };
        }
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(sampleDcJson, 'utf8').toString('base64') }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. Public repos refused on both CNB and GitHub
  const pubCnb = await rpc('ui/attach_existing_repo', { backend: 'cnb', repo: 'acme/public-desk', profileId: 'pub1' });
  assert.equal(pubCnb.ok, false);
  assert.match(String(pubCnb.error || ''), /不是私有|非私有|not private|PUBLIC_REPO_REFUSED/i);

  const pubGh = await rpc('ui/attach_existing_repo', { backend: 'github', repo: 'octo/public-gh', profileId: 'pub2' });
  assert.equal(pubGh.ok, false);
  assert.match(String(pubGh.error || ''), /公开仓库|public repository/i);

  // 2. Empty non-CloudDive private repo requires explicit confirmInitEmpty before writing anything
  const emptyRes = await rpc('ui/attach_existing_repo', { backend: 'cnb', repo: 'acme/empty-priv', profileId: 'empty1' });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.result.ok, false);
  assert.equal(emptyRes.result.needsInitConfirm, true);
  assert.equal(nodeCalls.some((c) => c.method === 'cnb/bootstrap_repo'), false);

  // 3. CNB existing CloudDive repo with MISMATCHED local token -> defaults to lossless adopt-isolated, ZERO .cnb.yml / remote writes
  mockMatchesLocal = false;
  nodeCalls.length = 0;
  const cnbAdopt = await rpc('ui/attach_existing_repo', {
    backend: 'cnb',
    repo: 'acme/existing-desk',
    profileId: 'desk-adopted',
    secretAdoptionMode: 'auto',
  });
  assert.equal(cnbAdopt.ok, true);
  assert.equal(cnbAdopt.result.strategy, 'adopt-isolated');
  assert.equal(cnbAdopt.result.vaultMode, 'isolated');
  assert.equal(cnbAdopt.result.vaultScope, 'desk-adopted');
  assert.equal(cnbAdopt.result.touchedRunnerRepo, false);
  assert.equal(cnbAdopt.result.touchedSecretsRepo, false);
  assert.equal(cnbAdopt.result.touchedArchiveKey, false);
  assert.equal(cnbAdopt.result.cpus, 8);
  assert.equal(cnbAdopt.result.resolution, '1920x1200');
  assert.equal(cnbAdopt.result.secretsFile, 'clouddive-existing.yml');
  assert.equal(nodeCalls.some((c) => c.method === 'cnb/bootstrap_repo' || c.method === 'cnb/patch_spec'), false);
  assert.ok(nodeCalls.some((c) => c.method === 'cnb/sync_secrets' && c.params.action === 'adopt_to_scope' && c.params.targetScope === 'desk-adopted'));

  // 4. CNB existing CloudDive repo with MATCHED local token -> binds directly to global Vault with ZERO remote writes
  mockMatchesLocal = true;
  nodeCalls.length = 0;
  const cnbMatch = await rpc('ui/attach_existing_repo', {
    backend: 'cnb',
    repo: 'acme/existing-desk',
    profileId: 'desk-matched',
    secretAdoptionMode: 'auto',
  });
  assert.equal(cnbMatch.ok, true);
  assert.equal(cnbMatch.result.strategy, 'matched-global');
  assert.equal(cnbMatch.result.vaultMode, 'inherit');
  assert.equal(cnbMatch.result.touchedRunnerRepo, false);
  assert.equal(cnbMatch.result.touchedSecretsRepo, false);
  assert.equal(cnbMatch.result.touchedArchiveKey, false);

  // 5. CNB sync-api-token-only updates API token only, keeping remote archive key untouched
  nodeCalls.length = 0;
  const cnbApiOnly = await rpc('ui/attach_existing_repo', {
    backend: 'cnb',
    repo: 'acme/existing-desk',
    profileId: 'desk-sync-api',
    secretAdoptionMode: 'sync-api-token-only',
  });
  assert.equal(cnbApiOnly.ok, true);
  assert.equal(cnbApiOnly.result.strategy, 'sync-api-token-only');
  assert.equal(cnbApiOnly.result.touchedRunnerRepo, false);
  assert.equal(cnbApiOnly.result.touchedArchiveKey, false);
  assert.ok(nodeCalls.some((c) => c.method === 'cnb/sync_secrets' && c.params.apiTokenOnly === true));

  // 6. GitHub existing CloudDive repo with sync-api-token-only never overwrites devcontainer.json or CLOUDDIVE_ARCHIVE_KEY
  nodeCalls.length = 0;
  devcontainerPuts.length = 0;
  const ghAttach = await rpc('ui/attach_existing_repo', {
    backend: 'github',
    repo: 'octo/existing-gh',
    profileId: 'gh-attached',
    secretAdoptionMode: 'sync-api-token-only',
  });
  assert.equal(ghAttach.ok, true);
  assert.equal(ghAttach.result.strategy, 'sync-api-token-only');
  assert.equal(ghAttach.result.touchedRunnerRepo, false);
  assert.equal(ghAttach.result.touchedArchiveKey, false);
  assert.equal(ghAttach.result.resolution, '1600x900');
  assert.equal(devcontainerPuts.length, 0, 'Attaching existing GitHub repo MUST NOT overwrite .devcontainer/devcontainer.json');
  assert.ok(nodeCalls.some((c) => c.method === 'github/sync_secrets' && c.params.apiTokenOnly === true));
});

// ---------------------------------------------------------------------------
// v0.5.2 Tests: Global AI Encrypted Vault, Worker Push Guard, Hybrid Sync, & 4+ SVG Guides
// ---------------------------------------------------------------------------

test('v0.5.2 Worker vault/set_chat_api_key + vault/push_chat_config enforce allowlist, no-redirect, memory-only, redaction, and strict scope isolation', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v052-chatkey-'));
  try {
    const globalKey = 'sk-global-super-secret-key-9876543210';
    const isoKey = 'sk-isolated-work-secret-key-1122334455';
    const isoGwToken = 'cd-iso-gateway-token-abcdef1234567890';
    const viewerTicket = 'v1.9999999999999.fakeTicketSignature123';

    // 1. Initially unconfigured in default scope
    const st0 = await workerMod.handleRpcMethod('vault/chat_key_status', { _testPluginHome: tmpHome });
    assert.deepEqual(st0, { ok: true, scope: 'default', configured: false, exists: false, pushable: false, needsResave: false });

    // 2. Save global chat_api_key -> stored in vaults/default/secrets.enc (0600, encrypted, never plaintext on disk)
    const setRes = await workerMod.handleRpcMethod('vault/set_chat_api_key', {
      _testPluginHome: tmpHome,
      scope: 'default',
      provider: 'qwen',
      apiKey: globalKey,
      expectedClearSeq: 0,
      minKeyGen: 0,
      keyGen: 1,
      saveOpId: 'v052-save-1',
    });
    assert.equal(setRes.ok, true);
    assert.equal(setRes.scope, 'default');
    assert.equal(setRes.configured, true);
    assert.equal(setRes.keyOrigin?.provider, 'qwen');
    assert.equal(JSON.stringify(setRes).includes(globalKey), false);

    const encFile = path.join(tmpHome, 'vaults', 'default', 'secrets.enc');
    assert.ok(fs.existsSync(encFile), 'default chat_api_key must be stored in vaults/default/secrets.enc');
    assert.equal(fs.statSync(encFile).mode & 0o777, 0o600, 'secrets.enc must be mode 0600');
    const diskRaw = fs.readFileSync(encFile, 'utf8');
    assert.equal(diskRaw.includes(globalKey), false, 'secrets.enc must never store plaintext API key');

    const st1 = await workerMod.handleRpcMethod('vault/chat_key_status', { _testPluginHome: tmpHome });
    assert.equal(st1.ok, true);
    assert.equal(st1.scope, 'default');
    assert.equal(st1.configured, true);
    assert.equal(st1.keyOrigin?.provider, 'qwen');

    // 3. Provision isolated scope WITHOUT chat_api_key -> MUST NOT fall back to global default key!
    await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'corp-a',
      mode: 'file-encrypted',
      initialSecrets: { clouddive_api_token: isoGwToken },
      pluginVersion: '0.5.2',
    });
    const isoStatusEmpty = await workerMod.handleRpcMethod('vault/chat_key_status', {
      _testPluginHome: tmpHome,
      scope: 'corp-a',
    });
    assert.deepEqual(isoStatusEmpty, { ok: true, scope: 'corp-a', configured: false, exists: false, pushable: false, needsResave: false });

    await assert.rejects(
      () =>
        workerMod.opVaultPushChatConfig(
          {
            baseUrl: 'https://demo-18866.cnb.run',
            vaultScope: 'corp-a',
            provider: 'qwen',
            model: 'qwen-plus',
            persistMode: 'memory',
          },
          { _pluginHome: tmpHome, _transportFn: async () => ({ status: 200, headers: {}, body: '{"ok":true}' }) },
        ),
      (err) => err?.code === 'CHAT_API_KEY_MISSING',
    );

    // 4. Reject non-gateway hosts, non-HTTPS, and non-memory persistMode
    for (const badUrl of [
      'https://api.cnb.cool/foo',
      'https://api.github.com/user',
      'https://evil.example.com/steal',
      'http://demo-18866.cnb.run',
      'https://demo-18866.cnb.run:8443',
    ]) {
      await assert.rejects(
        () =>
          workerMod.opVaultPushChatConfig(
            { baseUrl: badUrl, viewerTicket, provider: 'qwen', model: 'qwen-plus', persistMode: 'memory' },
            { _pluginHome: tmpHome, _transportFn: async () => ({ status: 200, headers: {}, body: '{"ok":true}' }) },
          ),
        (err) => err?.code === 'PROXY_HOST_FORBIDDEN',
        `Expected PROXY_HOST_FORBIDDEN for ${badUrl}`,
      );
    }

    for (const badPersist of ['independent', 'shared']) {
      await assert.rejects(
        () =>
          workerMod.opVaultPushChatConfig(
            { baseUrl: 'https://demo-18866.cnb.run', viewerTicket, provider: 'qwen', model: 'qwen-plus', persistMode: badPersist },
            { _pluginHome: tmpHome, _transportFn: async () => ({ status: 200, headers: {}, body: '{"ok":true}' }) },
          ),
        (err) => err?.code === 'CHAT_PERSIST_MEMORY_ONLY',
      );
    }

    // 5. Refuse 3xx redirects
    await assert.rejects(
      () =>
        workerMod.opVaultPushChatConfig(
          { baseUrl: 'https://demo-18866.cnb.run', viewerTicket, provider: 'qwen', model: 'qwen-plus', persistMode: 'memory', expectedBootId: 'boot-v052-w', expectedModeEpoch: 1 },
          { _pluginHome: tmpHome, _transportFn: async () => ({ status: 302, headers: { location: 'https://evil.test' }, body: '' }) },
        ),
      (err) => err?.code === 'PROXY_REDIRECT_FORBIDDEN',
    );

    // 6. Inherit mode: X-CloudDive-Ticket header -> POST /viewer/chat/config with persistMode="memory" + redaction
    await workerMod.handleRpcMethod('vault/set_chat_api_key', {
      _testPluginHome: tmpHome,
      scope: 'default',
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: globalKey,
      expectedClearSeq: 0,
      minKeyGen: 0,
      keyGen: 2,
      saveOpId: 'v052-save-2',
    });
    let capturedInherit = null;
    const inhRes = await workerMod.opVaultPushChatConfig(
      {
        baseUrl: 'https://demo-18866.cnb.run',
        viewerTicket,
        provider: 'deepseek',
        modelBaseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        persistMode: 'memory',
        expectedBootId: 'boot-v052-inh',
        expectedModeEpoch: 1,
      },
      {
        _pluginHome: tmpHome,
        _transportFn: async (req) => {
          capturedInherit = req;
          return {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              ok: true,
              modeBootId: 'boot-v052-inh',
              modeEpoch: 1,
              persistence: { mode: 'memory', persisted: false },
              config: { provider: 'deepseek', model: 'deepseek-chat', source: 'memory', echoLeak: `${globalKey} ${viewerTicket}` },
            }),
          };
        },
      },
    );
    assert.equal(inhRes.ok, true);
    assert.equal(inhRes.endpoint, '/viewer/chat/config');
    assert.equal(inhRes.gatewayAuthMode, 'viewer-ticket');
    assert.equal(inhRes.persistMode, 'memory');
    assert.equal(capturedInherit.url.href, 'https://demo-18866.cnb.run/viewer/chat/config');
    assert.equal(capturedInherit.headers['X-CloudDive-Ticket'], viewerTicket);
    assert.equal(capturedInherit.headers.Authorization, undefined);
    const sentInhBody = JSON.parse(capturedInherit.body);
    assert.equal(sentInhBody.persistMode, 'memory');
    assert.equal(sentInhBody.apiKey, globalKey);
    assert.equal(JSON.stringify(inhRes).includes(globalKey), false, 'Response must scrub chat_api_key');
    assert.equal(JSON.stringify(inhRes).includes(viewerTicket), false, 'Response must scrub viewerTicket');

    // 7. Isolated mode: save corp-a chat_api_key -> uses Bearer <isoGwToken> -> POST /chat/config with isoKey ONLY
    await workerMod.handleRpcMethod('vault/set_chat_api_key', {
      _testPluginHome: tmpHome,
      scope: 'corp-a',
      provider: 'qwen',
      apiKey: isoKey,
      expectedClearSeq: 0,
      minKeyGen: 0,
      keyGen: 1,
      saveOpId: 'v052-iso-save-1',
    });
    let capturedIso = null;
    const isoRes = await workerMod.opVaultPushChatConfig(
      {
        baseUrl: 'https://corp-desk-18866.app.github.dev',
        vaultScope: 'corp-a',
        provider: 'qwen',
        model: 'qwen-plus',
        persistMode: 'memory',
        expectedBootId: 'boot-v052-iso',
        expectedModeEpoch: 1,
      },
      {
        _pluginHome: tmpHome,
        _transportFn: async (req) => {
          capturedIso = req;
          return {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              ok: true,
              modeBootId: 'boot-v052-iso',
              modeEpoch: 1,
              persistence: { mode: 'memory', persisted: false },
              config: { provider: 'qwen', model: 'qwen-plus', source: 'memory' },
            }),
          };
        },
      },
    );
    assert.equal(isoRes.ok, true);
    assert.equal(isoRes.endpoint, '/chat/config');
    assert.equal(isoRes.gatewayAuthMode, 'isolated-bearer');
    assert.equal(capturedIso.url.href, 'https://corp-desk-18866.app.github.dev/chat/config');
    assert.equal(capturedIso.headers.Authorization, `Bearer ${isoGwToken}`);
    const sentIsoBody = JSON.parse(capturedIso.body);
    assert.equal(sentIsoBody.persistMode, 'memory');
    assert.equal(sentIsoBody.apiKey, isoKey);
    assert.notEqual(sentIsoBody.apiKey, globalKey);

    // 8. Clear default key
    const clrRes = await workerMod.handleRpcMethod('vault/clear_chat_api_key', { _testPluginHome: tmpHome, scope: 'default', clearSeq: 1, minKeyGen: 3 });
    assert.equal(clrRes.ok, true);
    assert.equal(clrRes.scope, 'default');
    assert.equal(clrRes.configured, false);
    assert.equal(clrRes.exists, false);
    assert.equal(clrRes.pushable, false);
    assert.equal(clrRes.blocked, true);
    const st2 = await workerMod.handleRpcMethod('vault/chat_key_status', { _testPluginHome: tmpHome, scope: 'default' });
    assert.equal(st2.ok, true);
    assert.equal(st2.scope, 'default');
    assert.equal(st2.configured, false);
    assert.equal(st2.exists, false);
    assert.equal(st2.pushable, false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.2 main.js saves global AI without apiKey in /kv, hot-syncs hybrid mode & memory AI on clouddive_up, and supports live hybrid toggle', async () => {
  const gatewayPosts = [];
  const nodeCalls = [];
  let chatKeyConfigured = false;
  const testSecret = 'sk-never-write-to-kv-secret-123456';

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      default_resolution: '1920x1080',
      default_cpus: 4,
      auto_overlay: true,
      defaultProfileId: 'desk1',
      profiles: [{ id: 'desk1', label: 'Desk 1', backend: 'cnb', repo: 'acme/desk-priv', branch: 'main', port: '18866' }],
    },
    nodeHandler: async ({ method, params }) => {
      nodeCalls.push({ method, params });
      if (method === 'vault/set_chat_api_key') {
        chatKeyConfigured = true;
        return {
          ok: true,
          result: {
            ok: true,
            scope: params.scope || 'default',
            configured: true,
            pushable: true,
            verifiedReadback: true,
            saveOpId: params.saveOpId,
            clearSeq: params.expectedClearSeq ?? 0,
            keyGen: params.keyGen || 1,
          },
        };
      }
      if (method === 'vault/chat_key_status') {
        return { ok: true, result: { ok: true, scope: params.scope || 'default', configured: chatKeyConfigured } };
      }
      if (method === 'vault/push_chat_config') {
        return {
          ok: true,
          result: { ok: true, endpoint: '/viewer/chat/config', persistMode: 'memory', provider: params.provider, model: params.model },
        };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      const u = String(req?.url || '');
      const method = String(req?.method || 'GET').toUpperCase();
      if (u.includes('api.cnb.cool') && u.endsWith('/acme/desk-priv')) {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
      }
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [{ sn: 'sn-live-01', slug: 'acme/desk-priv', branch: 'main', status: 'running', business_id: 'biz-live-01' }],
          }),
        };
      }
      if (u === 'https://biz-live-01-18866.cnb.run/health') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true, resolution: '1920x1080', cpus: 4 }),
        };
      }
      if (u === 'https://biz-live-01-18866.cnb.run/status') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, autoOverlay: true, cpus: 4, resolution: '1920x1080' }) };
      }
      if (u === 'https://biz-live-01-18866.cnb.run/runtime/mode' && method === 'GET') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'cloud', chatPersistPolicy: 'default', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-v052', modeEpoch: 0 } }) };
      }
      if (u === 'https://biz-live-01-18866.cnb.run/runtime/mode' && method === 'POST') {
        const body = JSON.parse(req.body || '{}');
        gatewayPosts.push({ path: '/runtime/mode', body });
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...body, scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-v052', modeEpoch: gatewayPosts.length } }) };
      }
      if (u === 'https://biz-live-01-18866.cnb.run/chat/config' && method === 'POST') {
        const body = JSON.parse(req.body || '{}');
        gatewayPosts.push({ path: '/chat/config', body });
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-v052', modeEpoch: gatewayPosts.length, persistence: { mode: 'memory', persisted: false, cleared: true } }) };
      }
      if (u === 'https://biz-live-01-18866.cnb.run/viewer-ticket' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.mintedTicket', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.mintedTicket' }),
        };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `v052-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. Save global AI config with apiKey -> /kv MUST NOT contain apiKey anywhere; Worker receives vault/set_chat_api_key
  const saveRes = await rpc('ui/save_ai_config', {
    global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', injectOnBoot: true, apiKey: testSecret },
    apiKey: testSecret,
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.result.keyConfigured, true);
  const kvObj = harness.getKv();
  const kvRaw = JSON.stringify(kvObj);
  assert.equal(kvRaw.includes(testSecret), false, '/kv MUST NEVER store plaintext apiKey');
  assert.equal(Object.prototype.hasOwnProperty.call(kvObj.global_ai || {}, 'apiKey'), false);
  assert.ok(nodeCalls.some((c) => c.method === 'vault/set_chat_api_key' && c.params.scope === 'default'));

  // 2. Wake desktop -> automatically pushes hybrid mode + memory-only AI config via Worker
  const { resMsg: upRes } = await harness.callTool('clouddive_up', { profile: 'desk1', openViewer: false });
  assert.equal(upRes.ok, true);
  assert.equal(upRes.result.runtimeModeSynced, true);
  assert.equal(upRes.result.aiConfigInjected, true);
  assert.equal(upRes.result.aiProvider, 'deepseek');

  const modeCall = gatewayPosts.find((p) => p.path === '/runtime/mode');
  assert.ok(modeCall, 'clouddive_up must push /runtime/mode');
  assert.equal(modeCall.body.hostMode, 'hybrid');
  assert.equal(modeCall.body.embeddedChat, 'hidden');
  assert.equal(modeCall.body.compactBar, true);
  assert.equal(modeCall.body.chatPersistPolicy, 'memory-only');

  const pushCall = nodeCalls.find((c) => c.method === 'vault/push_chat_config');
  assert.ok(pushCall, 'clouddive_up must invoke Worker vault/push_chat_config');
  assert.equal(pushCall.params.persistMode, 'memory');
  assert.equal(pushCall.params.viewerTicket, 'v1.9999999999999.mintedTicket');
  assert.equal(pushCall.params.aiKeyScope, 'default');
  assert.equal(Object.prototype.hasOwnProperty.call(pushCall.params, 'apiKey'), false, 'main.js never holds or sends plaintext chat_api_key');

  // 3. Toggle hybrid_mode_enabled -> false in preferences revokes host key FIRST and then pushes cloud mode to running desktop
  gatewayPosts.length = 0;
  const prefRes = await rpc('ui/update_preferences', { hybrid_mode_enabled: false });
  assert.equal(prefRes.ok, true);
  assert.deepEqual(prefRes.result.syncedModeProfiles, ['desk1']);
  assert.equal(gatewayPosts[0].path, '/chat/config');
  assert.equal(gatewayPosts[0].body.clearHostManaged, true);
  assert.equal(gatewayPosts[1].path, '/runtime/mode');
  assert.equal(gatewayPosts[1].body.hostMode, 'cloud');
  assert.equal(gatewayPosts[1].body.embeddedChat, 'visible');
  assert.equal(gatewayPosts[1].body.compactBar, false);
  assert.equal(gatewayPosts[1].body.chatPersistPolicy, 'default');
});

test('v0.5.2 ships all 4+ local SVG guides (<= 8KB each, zero external URLs) and wires ? help modals cleanly across panel, workspace, and settings', () => {
  const expectedSvgs = [
    'guide-cnb-owner.svg',
    'guide-github-pat.svg',
    'guide-vault-isolation.svg',
    'guide-secret-adoption.svg',
    'guide-hybrid-workflow.svg',
  ];
  for (const name of expectedSvgs) {
    const full = path.join(PLUGIN_DIR, 'assets', name);
    assert.ok(fs.existsSync(full), `Missing SVG visual guide: assets/${name}`);
    const stat = fs.statSync(full);
    assert.ok(stat.size > 500 && stat.size <= 8 * 1024, `assets/${name} must be <= 8 KB (got ${stat.size} B)`);
    const svg = fs.readFileSync(full, 'utf8');
    assert.ok(svg.includes('<svg') && svg.includes('prefers-color-scheme'), `assets/${name} must be adaptive light/dark SVG`);
    const svgWithoutXmlns = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
    assert.doesNotMatch(svgWithoutXmlns, /https?:\/\//i, `assets/${name} must have zero external requests`);
    assert.doesNotMatch(svg, /<script/i, `assets/${name} must not contain <script>`);
  }

  for (const surface of [
    { html: 'ui/panel.html', js: 'ui/panel.js', requiredGuides: ['cnb-owner', 'github-pat', 'vault-isolation', 'secret-adoption', 'hybrid-workflow'] },
    { html: 'ui/workspace.html', js: 'ui/workspace.js', requiredGuides: ['cnb-owner', 'github-pat', 'vault-isolation', 'secret-adoption', 'hybrid-workflow'] },
    { html: 'ui/settings.html', js: 'ui/settings.js', requiredGuides: ['cnb-owner', 'github-pat', 'vault-isolation', 'secret-adoption', 'hybrid-workflow'] },
  ]) {
    const html = fs.readFileSync(path.join(PLUGIN_DIR, surface.html), 'utf8');
    const js = fs.readFileSync(path.join(PLUGIN_DIR, surface.js), 'utf8');
    for (const g of surface.requiredGuides) {
      assert.ok(html.includes(`data-open-guide="${g}"`), `${surface.html} must wire ? button for guide '${g}'`);
    }
    assert.ok(html.includes('cnb-zero-org-banner'), `${surface.html} must include CNB zero-org creation guidance banner`);
    assert.ok(html.includes('create_ai_inherit_note'), `${surface.html} create form must keep minimal AI inheritance note`);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${surface.html} must not have inline scripts`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${surface.html} must not have inline handlers`);
    assert.doesNotMatch(js, /innerHTML\s*=/i, `${surface.js} must not assign innerHTML`);
  }
});


// ---------------------------------------------------------------------------
// v0.5.3 Comprehensive P0-1 ~ P0-9 + P1 Regression Suite
// ---------------------------------------------------------------------------

test('v0.5.3 P0-1: exact single-instance shutdown, multi-instance refusal without sn, SAVE_REQUIRED_BEFORE_DOWN, and truthful CNB delete errors', async () => {
  const deletedSns = [];
  const savedHosts = [];
  let wsList = [
    { sn: 'sn-alpha', slug: 'acme/desk', branch: 'main', status: 'running', business_id: 'biz-a' },
    { sn: 'sn-beta', slug: 'acme/desk', branch: 'main', status: 'running', business_id: 'biz-b' },
  ];
  let failSaveHost = '';
  let failDeleteSn = '';

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'desk',
      profiles: [{ id: 'desk', label: 'Desk', backend: 'cnb', repo: 'acme/desk', branch: 'main', port: '18866' }],
    },
    fetchHandler: async (req) => {
      if (req.url === 'https://api.cnb.cool/acme/desk') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        return { ok: true, status: 200, body: JSON.stringify({ list: wsList }) };
      }
      if (req.url === 'https://api.cnb.cool/workspace/stop' && req.method === 'POST') {
        const b = JSON.parse(req.body);
        wsList = wsList.map((w) => (w.sn === b.sn ? { ...w, status: 'stopped' } : w));
        return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
      }
      if (req.url === 'https://api.cnb.cool/workspace/delete' && req.method === 'POST') {
        const b = JSON.parse(req.body);
        if (failDeleteSn && b.sn === failDeleteSn) {
          return { ok: false, status: 500, body: JSON.stringify({ message: 'delete boom' }) };
        }
        deletedSns.push(b.sn);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
      }
      if (req.url.endsWith('/health')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, restoreFailed: false }) };
      }
      if (req.url.endsWith('/save') && req.method === 'POST') {
        const host = new URL(req.url).host;
        if (failSaveHost && host === failSaveHost) {
          return { ok: false, status: 500, body: JSON.stringify({ ok: false, error: 'archive failed' }) };
        }
        savedHosts.push(host);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, saved: true }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  // 1. Two running instances without sn or all -> refuse MULTIPLE_RUNNING_INSTANCES, zero deletes
  const multiRes = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'desk' });
  assert.equal(multiRes.resMsg.ok, false);
  assert.equal(multiRes.resMsg.errorCode, 'MULTIPLE_RUNNING_INSTANCES');
  assert.equal(deletedSns.length, 0);

  // 2. Exact sn via UI RPC -> saves and deletes ONLY sn-beta
  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p01-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const exactRes = await rpc('ui/down', { profile: 'desk', sn: 'sn-beta' });
  assert.equal(exactRes.ok, true);
  assert.deepEqual(savedHosts, ['biz-b-18866.cnb.run']);
  assert.deepEqual(deletedSns, ['sn-beta']);

  // 3. Missing baseUrl (no business_id) with !noSave -> abort SAVE_REQUIRED_BEFORE_DOWN, zero deletes
  deletedSns.length = 0;
  wsList = [{ sn: 'sn-nobase', slug: 'acme/desk', branch: 'main', status: 'running', business_id: '' }];
  const noBaseRes = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'desk' });
  assert.equal(noBaseRes.resMsg.ok, false);
  assert.equal(noBaseRes.resMsg.errorCode, 'SAVE_REQUIRED_BEFORE_DOWN');
  assert.equal(deletedSns.length, 0);

  // 4. Failed /save with !noSave -> abort SAVE_REQUIRED_BEFORE_DOWN, zero deletes
  wsList = [{ sn: 'sn-savefail', slug: 'acme/desk', branch: 'main', status: 'running', business_id: 'biz-fail' }];
  failSaveHost = 'biz-fail-18866.cnb.run';
  const saveFailRes = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'desk' });
  assert.equal(saveFailRes.resMsg.ok, false);
  assert.equal(saveFailRes.resMsg.errorCode, 'SAVE_REQUIRED_BEFORE_DOWN');
  assert.equal(deletedSns.length, 0);
  failSaveHost = '';

  // 5. CNB /workspace/delete failure must NOT be swallowed silently
  wsList = [{ sn: 'sn-delfail', slug: 'acme/desk', branch: 'main', status: 'running', business_id: 'biz-df' }];
  failDeleteSn = 'sn-delfail';
  const delFailRes = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'desk', noSave: true });
  assert.equal(delFailRes.resMsg.ok, true);
  assert.equal(delFailRes.resMsg.result.ok, false);
  assert.equal(delFailRes.resMsg.result.deleteErrors.length, 1);
  assert.equal(delFailRes.resMsg.result.deleteErrors[0].sn, 'sn-delfail');

  // 6. All 3 UIs & quick-browser forward sn on shutdown
  for (const rel of ['ui/panel.js', 'ui/workspace.js', 'ui/quick-browser.html']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
    assert.match(src, /sn:\s*[a-zA-Z0-9_?.]+/, `${rel} must pass sn on shutdown`);
  }
});

test('v0.5.3 P0-2: strict target profile resolution refuses PROFILE_NOT_FOUND, TARGET_CONFLICT, and TARGET_AMBIGUOUS without falling back to default', async () => {
  const cindyFetchCalls = [];
  const proxyFetchCalls = [];

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'global-def',
      profiles: [
        { id: 'global-def', label: 'Global', backend: 'cnb', repo: 'acme/global', branch: 'main', vaultMode: 'inherit', vaultScope: 'default' },
        { id: 'iso-a', label: 'Work A', backend: 'cnb', repo: 'corp/work-a', branch: 'main', vaultMode: 'isolated', vaultScope: 'corp-scope' },
        { id: 'dup-1', label: 'Dup 1', backend: 'cnb', repo: 'acme/shared', branch: 'main', vaultMode: 'inherit', vaultScope: 'default' },
        { id: 'dup-2', label: 'Dup 2', backend: 'cnb', repo: 'acme/shared', branch: 'dev', vaultMode: 'isolated', vaultScope: 'dup-iso' },
      ],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/proxy_fetch') {
        proxyFetchCalls.push(req.params);
        if (req.params.url === 'https://api.cnb.cool/corp/work-a') {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) } };
        }
        if (req.params.url.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ list: [] }) } };
        }
      }
      if (req.method === 'plugin/home_status') {
        return { ok: true, result: { initialized: true, activeVaultProvider: 'cindy-vault', vaultHealthy: true, scopes: [] } };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      cindyFetchCalls.push(req.url);
      return { ok: true, status: 200, body: JSON.stringify({ list: [] }) };
    },
  });

  // 1. Deleted / missing explicit profile -> PROFILE_NOT_FOUND (never falls back to global-def!)
  const missing = await harness.callTool('clouddive_status', { profile: 'deleted-iso' });
  assert.equal(missing.resMsg.ok, false);
  assert.equal(missing.resMsg.errorCode, 'PROFILE_NOT_FOUND');
  assert.equal(cindyFetchCalls.length, 0);

  // 2. Conflicting explicit profile + repo -> TARGET_CONFLICT
  const conflictRepo = await harness.callTool('clouddive_status', { profile: 'iso-a', repo: 'acme/global' });
  assert.equal(conflictRepo.resMsg.ok, false);
  assert.equal(conflictRepo.resMsg.errorCode, 'TARGET_CONFLICT');

  // 3. Conflicting explicit profile + backend -> TARGET_CONFLICT
  const conflictBackend = await harness.callTool('clouddive_status', { profile: 'iso-a', backend: 'github' });
  assert.equal(conflictBackend.resMsg.ok, false);
  assert.equal(conflictBackend.resMsg.errorCode, 'TARGET_CONFLICT');

  // 4. Repo-only pointing to isolated profile MUST preserve isolated Vault scope (zero cindy.fetch)
  const byRepo = await harness.callTool('clouddive_status', { repo: 'corp/work-a' });
  assert.equal(byRepo.resMsg.ok, true);
  assert.equal(byRepo.resMsg.result.profile, 'iso-a');
  assert.equal(byRepo.resMsg.result.vaultMode, 'isolated');
  assert.equal(byRepo.resMsg.result.vaultScope, 'corp-scope');
  assert.equal(cindyFetchCalls.length, 0, 'Isolated repo lookup must NEVER leak to cindy.fetch');
  assert.ok(proxyFetchCalls.some((c) => c.vaultScope === 'corp-scope'));

  // 5. Repo-only matching 2 profiles -> TARGET_AMBIGUOUS
  const ambig = await harness.callTool('clouddive_status', { repo: 'acme/shared' });
  assert.equal(ambig.resMsg.ok, false);
  assert.equal(ambig.resMsg.errorCode, 'TARGET_AMBIGUOUS');
});

test('v0.5.3 P0-3: isolated Vault enforces one-profile-one-scope VAULT_SCOPE_IN_USE, attach derives scope from attach profileId, and manual token guards shared global Vault', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-p03-vault-'));
  try {
    // 1. vault-provider.cjs atomic scope ownership check
    const init1 = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'team-alpha',
      mode: 'file-encrypted',
      ownerProfileId: 'prof-1',
      createOnly: true,
      initialSecrets: { cnb_token: 'tok-prof-1-secret' },
    });
    assert.equal(init1.ok, true);
    assert.equal(init1.ownerProfileId, 'prof-1');

    // Second profile attempting to claim same scope -> VAULT_SCOPE_IN_USE, secret untouched!
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: 'team-alpha',
          mode: 'file-encrypted',
          ownerProfileId: 'prof-2',
          createOnly: true,
          initialSecrets: { cnb_token: 'tok-prof-2-evil' },
        }),
      (err) => err && err.code === 'VAULT_SCOPE_IN_USE',
    );
    const prov = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'team-alpha' });
    assert.equal(await prov.getSecret('cnb_token'), 'tok-prof-1-secret', 'Original scope secret must stay intact');

    // 2. main.js rejects second profile reusing occupied isolated scope & guards global token overwrite
    const harness = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'global-1',
        profiles: [
          { id: 'global-1', backend: 'cnb', repo: 'acme/g1', branch: 'main', vaultMode: 'inherit', vaultScope: 'default' },
          { id: 'iso-1', backend: 'cnb', repo: 'corp/iso1', branch: 'main', vaultMode: 'isolated', vaultScope: 'team-alpha' },
        ],
      },
      fetchHandler: async (req) => {
        if (req.url === 'https://api.cnb.cool/acme/existing-cd') {
          return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
        }
        if (req.url === 'https://api.cnb.cool/acme/existing-cd/-/git/branches/main') {
          return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
        }
        if (req.url.startsWith('https://api.cnb.cool/acme/existing-cd/-/git/contents/.cnb.yml')) {
          const yml = '$:\n  vscode:\n    - stages:\n        - script: /opt/clouddive/boot-clouddive.sh\n';
          return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(yml).toString('base64') }) };
        }
        return { ok: true, status: 404, body: '{}' };
      },
      nodeHandler: async (req) => {
        if (req.method === 'cnb/sync_secrets' && req.params.action === 'inspect') {
          return { ok: true, result: { ok: true, exists: true, hasApiToken: true, hasArchiveKey: true, matchesLocalGatewayToken: false } };
        }
        return { ok: true, result: { ok: true } };
      },
    });

    const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
    const rpc = (method, params) =>
      new Promise((resolve) => {
        const reqId = `p03-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        uiChan.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    const dupScope = await rpc('ui/init_repo', {
      backend: 'cnb',
      owner: 'corp',
      repoName: 'iso2',
      profileId: 'iso-2',
      vaultMode: 'isolated',
      vaultScope: 'team-alpha',
      vaultProviderMode: 'file-encrypted',
      vaultPlatformToken: 'tok-2',
    });
    assert.equal(dupScope.ok, false);
    assert.match(String(dupScope.error || ''), /VAULT_SCOPE_IN_USE|已被档案|occupied/i);

    const overwriteGlobal = await rpc('ui/attach_existing_repo', {
      backend: 'cnb',
      repo: 'acme/existing-cd',
      branch: 'main',
      profileId: 'existing-2',
      secretAdoptionMode: 'user-supplied-token',
      vaultMode: 'inherit',
    });
    assert.equal(overwriteGlobal.ok, false);
    assert.match(String(overwriteGlobal.error || ''), /GLOBAL_TOKEN_OVERWRITE_RISK|共享全局|污染其他档案/i);

    // 3. UI static check: attach mode derives scope from attach profileId and never saves global token before attach succeeds
    for (const [rel, attachIdEl] of [
      ['ui/panel.js', 'attach-profile-id'],
      ['ui/workspace.js', 'ws-attach-profile-id'],
      ['ui/settings.js', 'set-attach-profile-id'],
    ]) {
      const src = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
      assert.ok(src.includes(attachIdEl), `${rel} must derive vault scope from ${attachIdEl} in attach mode`);
      const attachIdx = src.indexOf("'ui/attach_existing_repo'");
      const beforeAttach = src.slice(Math.max(0, attachIdx - 900), attachIdx);
      assert.doesNotMatch(beforeAttach, /saveGlobalGatewayToken|saveSecret\(\s*['"]clouddive_api_token['"]/, `${rel} must NOT overwrite global token before ui/attach_existing_repo succeeds`);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.3 P0-4: 4-state probe blocks probe_failed/unprobed init, existing repo attach never writes CLOUDDIVE_ARCHIVE_KEY, and GitHub missing gh reports pending_manual_sync', async () => {
  const syncCalls = [];
  const harness = createBrainHarness({
    kvInitial: { default_backend: 'github', profiles: [] },
    fetchHandler: async (req) => {
      if (req.url === 'https://api.github.com/repos/octo/flaky-repo') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      }
      if (req.url.startsWith('https://api.github.com/repos/octo/flaky-repo/contents/.devcontainer/devcontainer.json')) {
        return { ok: true, status: 503, body: JSON.stringify({ message: 'service unavailable' }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/flaky-repo/branches/main' || req.url === 'https://api.github.com/repos/octo/empty-priv/branches/main') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      }
      if (req.url === 'https://api.github.com/repos/octo/empty-priv') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      }
      if (req.url.startsWith('https://api.github.com/repos/octo/empty-priv/contents/.devcontainer/devcontainer.json') && req.method === 'GET') {
        return { ok: true, status: 404, body: JSON.stringify({ message: 'Not Found' }) };
      }
      if (req.url.startsWith('https://api.github.com/repos/octo/empty-priv/contents/')) {
        if (req.method === 'PUT') return { ok: true, status: 201, body: JSON.stringify({ content: { path: 'ok' } }) };
        return { ok: true, status: 404, body: '{}' };
      }
      return { ok: true, status: 404, body: '{}' };
    },
    nodeHandler: async (req) => {
      if (req.method === 'github/sync_secrets' || req.method === 'cnb/sync_secrets') {
        syncCalls.push(req);
        return { ok: true, result: { ok: true, synced: false, status: 'manual_sync_required', needsManualSecrets: true, reason: 'gh CLI not installed', secretsUrl: 'https://github.com/octo/empty-priv/settings/secrets/codespaces' } };
      }
      return { ok: true, result: { ok: true } };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p04-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. 503 during template probe -> probeState='probe_failed', attach refuses REPO_PROBE_FAILED!
  const inspFlaky = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/flaky-repo', branch: 'main' });
  assert.equal(inspFlaky.ok, true);
  assert.equal(inspFlaky.result.probeState, 'probe_failed');

  const attachFlaky = await rpc('ui/attach_existing_repo', {
    backend: 'github',
    repo: 'octo/flaky-repo',
    branch: 'main',
    profileId: 'gh-flaky',
    confirmInitEmpty: true,
  });
  assert.equal(attachFlaky.ok, false);
  assert.match(String(attachFlaky.error || ''), /REPO_PROBE_FAILED|探测失败|无法确认私有仓|防止覆盖/);

  // 2. Confirmed 404 empty existing repo -> passes apiTokenOnly:true (NEVER overwrites CLOUDDIVE_ARCHIVE_KEY) + honest pending_manual_sync when gh missing
  const attachEmpty = await rpc('ui/attach_existing_repo', {
    backend: 'github',
    repo: 'octo/empty-priv',
    branch: 'main',
    profileId: 'gh-empty',
    confirmInitEmpty: true,
  });
  assert.equal(attachEmpty.ok, true);
  assert.equal(attachEmpty.result.needsManualSecrets, true);
  assert.equal(attachEmpty.result.secretsStatus, 'pending_manual_sync');
  assert.equal(syncCalls.length, 1);
  assert.equal(syncCalls[0].params.apiTokenOnly, true, 'Existing repo attach MUST set apiTokenOnly: true and never touch CLOUDDIVE_ARCHIVE_KEY');

  // 3. guide-secret-adoption.svg calibrated wording (no false promise of immediate control of running old instances)
  const svg = fs.readFileSync(path.join(PLUGIN_DIR, 'assets', 'guide-secret-adoption.svg'), 'utf8');
  assert.match(svg, /下次冷启|不中断运行中实例/);
  assert.doesNotMatch(svg, /立即控制旧实例/);
});

test('v0.5.3 P0-6: hybrid memory-only gate rejects 404 legacy image & 200 HTML fake success, blocks isolated global-AI cross-read, and revokes running keys before lifting lock', async () => {
  // 1. Worker opVaultPushChatConfig rejects 200 text/html, empty body, and non-memory persistence
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-p06-worker-'));
  try {
    await workerMod.handleRpcMethod('vault/set_chat_api_key', {
      _testPluginHome: tmpHome,
      scope: 'default',
      provider: 'qwen',
      apiKey: 'sk-p06-test-key-123456',
      expectedClearSeq: 0,
      minKeyGen: 0,
      keyGen: 1,
      saveOpId: 'p06-save-1',
    });
    const htmlRes = await workerMod.opVaultPushChatConfig(
      { baseUrl: 'https://desk-18866.cnb.run', viewerTicket: 'v1.9999999999999.tk', provider: 'qwen', model: 'qwen-plus', expectedBootId: 'boot-p06-w', expectedModeEpoch: 1 },
      { _pluginHome: tmpHome, _transportFn: async () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>Login</html>' }) },
    );
    assert.equal(htmlRes.ok, false);
    assert.match(String(htmlRes.error || ''), /non-JSON|Content-Type/i);

    const emptyRes = await workerMod.opVaultPushChatConfig(
      { baseUrl: 'https://desk-18866.cnb.run', viewerTicket: 'v1.9999999999999.tk', provider: 'qwen', model: 'qwen-plus', expectedBootId: 'boot-p06-w', expectedModeEpoch: 1 },
      { _pluginHome: tmpHome, _transportFn: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '' }) },
    );
    assert.equal(emptyRes.ok, false);
    assert.match(String(emptyRes.error || ''), /ok:\s*true|JSON/i);

    const nonMemRes = await workerMod.opVaultPushChatConfig(
      { baseUrl: 'https://desk-18866.cnb.run', viewerTicket: 'v1.9999999999999.tk', provider: 'qwen', model: 'qwen-plus', expectedBootId: 'boot-p06-w', expectedModeEpoch: 1 },
      { _pluginHome: tmpHome, _transportFn: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: true, modeBootId: 'boot-p06-w', modeEpoch: 1, persistence: { mode: 'independent' } }) }) },
    );
    assert.equal(nonMemRes.ok, false);
    assert.match(String(nonMemRes.error || ''), /persistence\.mode/i);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 2. Legacy 404 /runtime/mode -> opens desktop normally, NEVER calls vault/push_chat_config!
  const callOrder = [];
  let runtimeModeStatus = 404;
  let pushChatCalls = 0;

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'qwen', model: 'qwen-plus', injectOnBoot: true },
      defaultProfileId: 'p-run',
      profiles: [
        { id: 'p-run', backend: 'cnb', repo: 'acme/p-run', branch: 'main', port: '18866', vaultMode: 'inherit', vaultScope: 'default' },
        { id: 'p-offline', backend: 'cnb', repo: 'acme/p-off', branch: 'main', port: '18866', vaultMode: 'inherit', vaultScope: 'default' },
        { id: 'p-iso', backend: 'cnb', repo: 'corp/p-iso', branch: 'main', port: '18866', vaultMode: 'isolated', vaultScope: 'iso-s', aiOverride: { mode: 'inherit-global' } },
      ],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true } };
      if (req.method === 'vault/clear_chat_api_key') {
        return {
          ok: true,
          result: {
            ok: true,
            scope: req.params?.scope || 'default',
            configured: false,
            clearVerified: true,
            clearSeq: req.params?.clearSeq,
            minKeyGen: req.params?.minKeyGen,
          },
        };
      }
      if (req.method === 'vault/push_chat_config') {
        pushChatCalls += 1;
        return { ok: true, result: { ok: true, persisted: false } };
      }
      if (req.method === 'vault/proxy_fetch') {
        if (req.params.url === 'https://api.cnb.cool/corp/p-iso') {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) } };
        }
        if (req.params.url.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-iso', slug: 'corp/p-iso', branch: 'main', status: 'running', business_id: 'biz-iso' }] }) } };
        }
        if (req.params.url.endsWith('/health')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: '1920x1080' }) } };
        }
        if (req.params.url.endsWith('/runtime/mode')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only' } }) } };
        }
        if (req.params.url.endsWith('/viewer-ticket')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ viewerPath: '/viewer/index.html?ticket=v1.9999999999999.iso' }) } };
        }
        return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true }) } };
      }
      return { ok: true, result: { ok: true } };
    },
    fetchHandler: async (req) => {
      if (req.url === 'https://api.cnb.cool/acme/p-run' || req.url === 'https://api.cnb.cool/acme/p-off') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        if (req.url.includes('acme%2Fp-run') || req.url.includes('acme/p-run')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-run', slug: 'acme/p-run', branch: 'main', status: 'running', business_id: 'biz-run' }] }) };
        }
        return { ok: true, status: 200, body: JSON.stringify({ list: [] }) };
      }
      if (req.url.endsWith('/health')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, resolution: '1920x1080' }) };
      }
      if (req.url.endsWith('/runtime/mode')) {
        if (runtimeModeStatus === 404) return { ok: false, status: 404, body: 'Not Found' };
        if (String(req.method || 'GET').toUpperCase() === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-p06', modeEpoch: callOrder.length } }) };
        }
        callOrder.push(`mode:${JSON.parse(req.body).hostMode}`);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...JSON.parse(req.body), scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-p06', modeEpoch: callOrder.length } }) };
      }
      if (req.url.endsWith('/chat/config') && req.method === 'POST') {
        const b = JSON.parse(req.body);
        callOrder.push(`chat_clear:${Boolean(b.clearHostManaged)}`);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-p06', modeEpoch: callOrder.length, persistence: { mode: 'memory', persisted: false } }) };
      }
      if (req.url.endsWith('/viewer-ticket')) {
        return { ok: true, status: 200, body: JSON.stringify({ viewerPath: '/viewer/index.html?ticket=v1.9999999999999.run' }) };
      }
      return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
    },
  });

  // Legacy 404 -> desktop wakes OK, push_chat_config NEVER called
  const upLegacy = await harness.callTool('clouddive_up', { profile: 'p-run', openViewer: false });
  assert.equal(upLegacy.resMsg.ok, true);
  assert.equal(upLegacy.resMsg.result.aiConfigInjected, false);
  assert.equal(pushChatCalls, 0, 'Legacy 404 container MUST NOT receive chat API key');

  // Isolated profile without allowGlobalInherit:true -> NEVER silently cross-reads default global AI key
  const upIso = await harness.callTool('clouddive_up', { profile: 'p-iso', openViewer: false });
  assert.equal(upIso.resMsg.ok, true);
  assert.equal(upIso.resMsg.result.aiConfigInjected, false);
  assert.equal(pushChatCalls, 0, 'Isolated profile must NOT silently inherit global AI key');

  // Disabling hybrid mode -> revokes running instance key BEFORE lifting mode to cloud, and reports offline profile
  runtimeModeStatus = 200;
  callOrder.length = 0;
  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p06-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const offHybrid = await rpc('ui/update_preferences', { hybrid_mode_enabled: false });
  assert.equal(offHybrid.ok, true);
  assert.equal(callOrder[0], 'chat_clear:true', 'Must revoke host-managed key BEFORE lifting hybrid lock');
  assert.equal(callOrder[1], 'mode:cloud');
  assert.ok(offHybrid.result.revocation.revokedInstances.some((x) => x.profile === 'p-run'));
  assert.ok(offHybrid.result.revocation.unrevokedOffline.some((x) => x.profile === 'p-offline'));

  // Clearing global AI key also revokes running instances and reports unrevokedOffline
  callOrder.length = 0;
  const clrKey = await rpc('ui/save_ai_config', { clearApiKey: true });
  assert.equal(clrKey.ok, true);
  assert.equal(callOrder[0], 'chat_clear:true');
  assert.ok(clrKey.result.revocation.revokedInstances.some((x) => x.profile === 'p-run'));
  assert.ok(clrKey.result.revocation.unrevokedOffline.some((x) => x.profile === 'p-offline'));
});

test('v0.5.3 P0-7: /kv read failure refuses to overwrite config with empty object, and settings single-RPC ui/update_preferences syncs 2/2 running instances truthfully', async () => {
  // 1. /kv GET 500 -> KV_READ_FAILED and ZERO PUTs
  const failingHarness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: [{ id: 'keep-me', backend: 'cnb', repo: 'acme/keep', branch: 'main' }] },
    kvFetchOverride: async (init) => {
      if (!init.method || init.method === 'GET') {
        return { ok: false, status: 500, json: async () => ({ error: 'disk busy' }) };
      }
      return null;
    },
    fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
  });
  const failChan = new failingHarness.FakeBroadcastChannel('clouddive-plugin-v1');
  const failRpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p07f-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      failChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      failChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const failUpd = await failRpc('ui/update_preferences', { auto_overlay: false });
  assert.equal(failUpd.ok, false);
  assert.match(String(failUpd.error || ''), /KV_READ_FAILED|读取本地配置失败|防止覆盖/);
  assert.equal(failingHarness.kvRequests.filter((r) => r.method === 'PUT').length, 0, 'Must NEVER overwrite /kv when GET failed');
  assert.equal(failingHarness.getKv().profiles.length, 1);

  // 2. Single RPC ui/update_preferences syncs 2/2 running instances truthfully
  const prefPosts = [];
  const okHarness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      auto_overlay: true,
      defaultProfileId: 'd1',
      profiles: [
        { id: 'd1', backend: 'cnb', repo: 'acme/d1', branch: 'main', port: '18866' },
        { id: 'd2', backend: 'cnb', repo: 'acme/d2', branch: 'main', port: '18866' },
      ],
    },
    fetchHandler: async (req) => {
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        if (req.url.includes('d1')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-1', slug: 'acme/d1', branch: 'main', status: 'running', business_id: 'biz-1' }] }) };
        if (req.url.includes('d2')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-2', slug: 'acme/d2', branch: 'main', status: 'running', business_id: 'biz-2' }] }) };
      }
      if (req.url.endsWith('/viewer/preferences')) {
        prefPosts.push({ url: req.url, body: JSON.parse(req.body) });
        return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const okChan = new okHarness.FakeBroadcastChannel('clouddive-plugin-v1');
  const okRpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p07ok-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      okChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      okChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const syncRes = await okRpc('ui/update_preferences', { auto_overlay: false });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.result.localSaved, true);
  assert.equal(syncRes.result.syncedInstances.length, 2);
  assert.equal(syncRes.result.failedInstances.length, 0);
  assert.equal(prefPosts.length, 2);

  // 3. ui/settings.js must NOT double-write persistKv(true) before ui/update_preferences
  const setJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/settings.js'), 'utf8');
  assert.doesNotMatch(setJs, /await persistKv\(true\);[\s\S]{0,400}ui\/update_preferences/, 'settings.js must not double-write persistKv(true) before ui/update_preferences');
});

test('v0.5.3 P0-8 & P0-9: Fail-Closed private visibility, worker action whitelist & stdio _test* block, repo symlink rejection, and 513 KiB truncated download refuses overwrite', async () => {
  // 1. Empty visibility_level rejected with REPO_VISIBILITY_UNKNOWN on clouddive_up
  const visHarness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'unk',
      profiles: [{ id: 'unk', backend: 'cnb', repo: 'acme/unknown-vis', branch: 'main', port: '18866' }],
    },
    fetchHandler: async (req) => {
      if (req.url === 'https://api.cnb.cool/acme/unknown-vis') {
        return { ok: true, status: 200, body: JSON.stringify({ path: 'acme/unknown-vis', visibility_level: '' }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const visRes = await visHarness.callTool('clouddive_up', { profile: 'unk', openViewer: false });
  assert.equal(visRes.resMsg.ok, false);
  assert.equal(visRes.resMsg.errorCode, 'REPO_VISIBILITY_UNKNOWN');

  // 2. Worker cnb/sync_secrets unknown action rejected with INVALID_ACTION
  await assert.rejects(
    () => workerMod.handleRpcMethod('cnb/sync_secrets', { secretsRepo: 'acme/secrets', action: 'drop_all' }),
    (err) => err && err.code === 'INVALID_ACTION',
  );

  // 3. Stdio production Worker rejects _test* overrides with TEST_OVERRIDE_FORBIDDEN
  const cleanStdioEnv = { ...process.env, CLOUDDIVE_WORKER_ALLOW_TEST_OVERRIDES: '' };
  delete cleanStdioEnv.CINDY_GHOST_ID;
  delete cleanStdioEnv.CLOUDDIVE_WORKER_NO_AUTOSTART;
  const child = spawn(process.execPath, [path.join(PLUGIN_DIR, 'node', 'worker.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: cleanStdioEnv,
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
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'plugin/home_status', params: { _testPluginHome: '/tmp/evil' } })}\n`);
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(replies.length, 1);
  assert.ok(replies[0].error, 'Stdio worker must reject _test* parameters');
  assert.match(String(replies[0].error.message || ''), /TEST_OVERRIDE_FORBIDDEN|forbidden/i);

  // 4. Repo symlink rejection (resolveConfinedRepoFile) & 513 KiB truncated download preserves existing local file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-p09-'));
  try {
    const repoDir = path.join(tmpDir, 'repo');
    const outsideSecret = path.join(tmpDir, 'host-secret.yml');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(outsideSecret, 'TOP_SECRET=1\n');
    fs.symlinkSync(outsideSecret, path.join(repoDir, '.cnb.yml'));
    assert.throws(
      () => workerMod.resolveConfinedRepoFile(repoDir, '.cnb.yml'),
      (err) => err && err.code === 'SYMLINK_FORBIDDEN',
    );

    const wdDir = path.join(tmpDir, 'workdir');
    fs.mkdirSync(wdDir, { recursive: true });
    const existingPath = path.join(wdDir, 'important.txt');
    fs.writeFileSync(existingPath, 'ORIGINAL_GOOD_CONTENT\n', 'utf8');

    // Direct worker writeWorkdirTextFile rejects truncated:true and keeps original file intact
    assert.throws(
      () =>
        workerMod.writeWorkdirTextFile({
          workdir: wdDir,
          localPath: 'important.txt',
          content: 'X'.repeat(513 * 1024),
          truncated: true,
        }),
      (err) => err && err.code === 'DOWNLOAD_TRUNCATED',
    );
    assert.equal(fs.readFileSync(existingPath, 'utf8'), 'ORIGINAL_GOOD_CONTENT\n');

    // main.js files/download rejects truncated:true from host fetch and NEVER calls local/write_workdir_file
    let writeCalled = false;
    const dlHarness = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'dl',
        profiles: [{ id: 'dl', backend: 'cnb', repo: 'acme/dl', branch: 'main', port: '18866' }],
      },
      sessionContext: { workdir: wdDir, workdir_is_local: true, session_id: 's-dl-1' },
      nodeHandler: async (req) => {
        if (req.method === 'local/write_workdir_file') writeCalled = true;
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        if (req.url === 'https://api.cnb.cool/acme/dl') {
          return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        }
        if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-dl', slug: 'acme/dl', branch: 'main', status: 'running', business_id: 'biz-dl' }] }) };
        }
        if (req.url.includes('/file?path=')) {
          return {
            ok: true,
            status: 200,
            truncated: true,
            headers: { 'content-length': String(513 * 1024) },
            body: 'A'.repeat(256 * 1024),
          };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const dlRes = await dlHarness.callTool('clouddive_manage', {
      operation: 'files',
      profile: 'dl',
      fileAction: 'download',
      remotePath: '/workspace/big.txt',
      localPath: 'important.txt',
      session_context: { workdir: wdDir, workdir_is_local: true, session_id: 's-dl-1' },
    });
    assert.equal(dlRes.resMsg.ok, false);
    assert.equal(dlRes.resMsg.errorCode, 'DOWNLOAD_TRUNCATED');
    assert.equal(writeCalled, false, 'Truncated download MUST NOT write/overwrite local file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.5.3 P1: CNB zero-org returns owners=[] with needsOrgCreation, preserves sub-org full_path, ui/shared.js blocks silent token rotation & renders collapsed minimal scopes', async () => {
  // 1. CNB zero-org & sub-org full_path
  let groupsReply = [];
  const harness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: [] },
    fetchHandler: async (req) => {
      if (req.url === 'https://api.cnb.cool/user') {
        return { ok: true, status: 200, body: JSON.stringify({ username: 'solo-user', nickname: 'Solo' }) };
      }
      if (req.url.startsWith('https://api.cnb.cool/user/groups')) {
        return { ok: true, status: 200, body: JSON.stringify(groupsReply) };
      }
      if (req.url.startsWith('https://api.cnb.cool/user/repos') || req.url.includes('/-/repos')) {
        return { ok: true, status: 200, body: JSON.stringify([]) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p1-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const zeroOrg = await rpc('ui/discover_account_repos', { backend: 'cnb' });
  assert.equal(zeroOrg.ok, true);
  assert.deepEqual(zeroOrg.result.owners, [], 'Empty CNB /user/groups must return owners: [] without injecting personal login');
  assert.equal(zeroOrg.result.needsOrgCreation, true);

  groupsReply = [{ path: 'sub', full_path: 'team/sub' }];
  const subOrg = await rpc('ui/discover_account_repos', { backend: 'cnb' });
  assert.equal(subOrg.ok, true);
  assert.deepEqual(subOrg.result.owners, ['team/sub'], 'Must preserve full_path for CNB sub-organizations');
  assert.equal(subOrg.result.needsOrgCreation, false);

  // 2. Execute ui/shared.js in sandbox to test saveSecretPair partial failure & ensureInitSecretsReady no-silent-rotation & collapsed CNB min-scopes
  let mockSecrets = [
    { key: 'clouddive_api_token', saved: true },
    { key: 'gateway_sync_token', saved: false },
  ];
  let failPutKey = '';
  const putKeys = [];
  const win = {};
  const sharedSandbox = {
    window: win,
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    crypto: { getRandomValues: (arr) => arr.fill(7) },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    fetch: async (url, init = {}) => {
      if (url === '/secrets') return { ok: true, status: 200, json: async () => mockSecrets };
      if (url.startsWith('/secrets/') && init.method === 'PUT') {
        const k = decodeURIComponent(url.slice('/secrets/'.length));
        putKeys.push(k);
        if (k === failPutKey) return { ok: false, status: 500 };
        return { ok: true, status: 204 };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'ui/shared.js'), 'utf8'), sharedSandbox, { filename: 'ui/shared.js' });
  const shared = win.CloudDiveUiShared;
  assert.ok(shared);
  assert.equal(shared.PLUGIN_VERSION, '0.5.13');
  assert.ok(Array.isArray(shared.CNB_MINIMAL_SCOPES) && shared.CNB_MINIMAL_SCOPES.length >= 6);

  // Partial write failure is caught truthfully
  failPutKey = 'cnb_git_token';
  const partial = await shared.saveSecretPair('cnb_token', 'cnb_git_token', 'tok-value-123', { isZh: true });
  assert.equal(partial.ok, false);
  assert.equal(partial.partialFailure, true);
  assert.equal(partial.missingKey, 'cnb_git_token');

  // Missing mirror MUST NOT silently rotate existing clouddive_api_token
  putKeys.length = 0;
  failPutKey = '';
  await assert.rejects(
    () => shared.ensureInitSecretsReady({ apiTokenOnly: false, isZh: true }),
    /静默轮换|gateway_sync_token/,
  );
  assert.equal(putKeys.length, 0, 'Must NOT rotate clouddive_api_token when only mirror is missing');

  // 3. All 3 surfaces reuse /ui/shared.js and compile cleanly via strict vm.Script
  for (const rel of ['ui/shared.js', 'ui/panel.js', 'ui/workspace.js', 'ui/settings.js']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
    new vm.Script(src, { filename: rel });
    assert.doesNotMatch(src, /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/, `${rel} must never reference innerHTML`);
  }
});

// ============================================================================
// v0.5.4 Final P0 Closure & Real main.js -> worker.cjs Integration Suite
// ============================================================================

test('v0.5.4 P0-1: opDown blocks skipped save with 0 DELETEs, rejects string booleans, aborts restart on delete fail, and filters opUp shutdown wake by branch', async () => {
  let deleteCalls = 0;
  let stopCalls = 0;
  let savePayload = { ok: true, skipped: true, reason: 'not-ready' };
  let failDelete = false;
  let createCodespaceCalled = false;
  let startedCodespaceName = '';

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'cnb-p1',
      profiles: [
        { id: 'cnb-p1', label: 'CNB P1', backend: 'cnb', repo: 'acme/desk-p1', branch: 'main', port: '18866', cpus: 4 },
        { id: 'gh-dev', label: 'GH Dev', backend: 'github', repo: 'octo/desk-dev', branch: 'dev', port: '18866', cpus: 4 },
      ],
    },
    fetchHandler: async (req) => {
      const u = String(req?.url || '');
      const m = String(req?.method || 'GET').toUpperCase();
      if (u.includes('api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: stopCalls > 0
              ? []
              : [{ sn: 'sn-skip-1', slug: 'acme/desk-p1', branch: 'main', status: 'running', business_id: 'biz-skip1' }],
          }),
        };
      }
      if (u === 'https://biz-skip1-18866.cnb.run/save' && m === 'POST') {
        return { ok: true, status: 200, body: JSON.stringify(savePayload) };
      }
      if (u === 'https://api.cnb.cool/workspace/stop' && m === 'POST') {
        stopCalls += 1;
        return { ok: true, status: 200, body: '{}' };
      }
      if (u === 'https://api.cnb.cool/workspace/delete' && m === 'POST') {
        deleteCalls += 1;
        return failDelete
          ? { ok: true, status: 500, body: JSON.stringify({ error: 'delete failed 500' }) }
          : { ok: true, status: 200, body: '{}' };
      }
      if (u === 'https://api.cnb.cool/acme/desk-p1') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
      }
      // GitHub branch-filtered wakeup mock
      if (u === 'https://api.github.com/repos/octo/desk-dev') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      }
      if (u.startsWith('https://api.github.com/repos/octo/desk-dev/codespaces') && m === 'GET') {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            codespaces: [
              { name: 'cs-wrong-branch-main', state: 'Shutdown', git_status: { ref: 'main' }, machine: { name: 'standardLinux32gb' } },
            ],
          }),
        };
      }
      if (u.includes('/user/codespaces/') && u.endsWith('/start') && m === 'POST') {
        startedCodespaceName = u;
        return { ok: true, status: 200, body: '{}' };
      }
      if (u === 'https://api.github.com/repos/octo/desk-dev/codespaces' && m === 'POST') {
        createCodespaceCalled = true;
        const body = JSON.parse(req.body || '{}');
        assert.equal(body.ref, 'dev');
        return { ok: true, status: 201, body: JSON.stringify({ name: 'cs-new-dev', web_url: 'https://github.com/cs' }) };
      }
      if (u === 'https://api.github.com/user/codespaces/cs-new-dev') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'cs-new-dev', state: 'Available', web_url: 'https://github.com/cs' }) };
      }
      if (u.startsWith('https://cs-new-dev-18866.app.github.dev/health')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
      }
      if (u.startsWith('https://cs-new-dev-18866.app.github.dev/status')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4 }) };
      }
      if (u.startsWith('https://cs-new-dev-18866.app.github.dev/runtime/mode')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only' } }) };
      }
      if (u.startsWith('https://cs-new-dev-18866.app.github.dev/viewer-ticket') && m === 'POST') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.ghSig', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.ghSig' }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  // 1. /save returning { ok: true, skipped: true, reason: "not-ready" } aborts opDown with SAVE_SKIPPED_BEFORE_DOWN & 0 DELETE/stop
  const skipDown = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'cnb-p1', sn: 'sn-skip-1' });
  assert.equal(skipDown.resMsg.ok, false);
  assert.equal(skipDown.resMsg.errorCode, 'SAVE_SKIPPED_BEFORE_DOWN');
  assert.equal(stopCalls, 0);
  assert.equal(deleteCalls, 0);

  // 2. String "false" for noSave / all / force is rejected with INVALID_ARGUMENT (never coerced to true!)
  for (const badArgs of [
    { operation: 'down', profile: 'cnb-p1', noSave: 'false' },
    { operation: 'down', profile: 'cnb-p1', all: 'false' },
    { operation: 'down', profile: 'cnb-p1', force: 'false' },
    { operation: 'down', profile: 'cnb-p1', allowSkippedSave: 'false' },
  ]) {
    const r = await harness.callTool('clouddive_manage', badArgs);
    assert.equal(r.resMsg.ok, false);
    assert.equal(r.resMsg.errorCode, 'INVALID_ARGUMENT');
  }
  assert.equal(stopCalls, 0);
  assert.equal(deleteCalls, 0);

  // 3. When opDown returns ok: false (delete 500), ui/restart_with_spec MUST NOT continue to opUp!
  savePayload = { ok: true, archive: 'state.tar.zst.age' };
  failDelete = true;
  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p01-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });
  const restartFail = await rpc('ui/restart_with_spec', { profile: 'cnb-p1', sn: 'sn-skip-1', openViewer: false });
  assert.equal(restartFail.ok, false);
  assert.match(String(restartFail.error || ''), /delete failed|删除失败|停止/i);

  // 4. opUp waking stopped Codespace MUST filter strictly by target branch (ref='main' NOT started for branch='dev')
  const ghUp = await harness.callTool('clouddive_up', { profile: 'gh-dev', openViewer: false });
  assert.equal(ghUp.resMsg.ok, true);
  assert.equal(startedCodespaceName, '', 'Must NOT start Shutdown Codespace on wrong branch main');
  assert.equal(createCodespaceCalled, true, 'Must create new Codespace on target branch dev');
});

test('v0.5.4 P0-2: unmatched backend throws PROFILE_NOT_FOUND, stale profileId never falls back, ui/* forwards repo/backend/sn, and CLI import preserves isolated Vault & aiOverride', async () => {
  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'github',
      defaultProfileId: 'gh-only',
      profiles: [
        {
          id: 'gh-only',
          label: 'GH Only',
          backend: 'github',
          repo: 'octo/gh-desk',
          branch: 'main',
          vaultMode: 'isolated',
          vaultScope: 'gh-iso-scope',
          vaultProviderMode: 'file-encrypted',
          aiOverride: { mode: 'disabled' },
          aiDisabled: true,
        },
      ],
    },
    nodeHandler: async (req) => {
      if (req.method === 'local/scan_clouddive_home') {
        return {
          ok: true,
          result: {
            homeExists: true,
            profiles: [
              { id: 'gh-only', label: 'CLI Label', backend: 'github', repo: 'octo/gh-desk', branch: 'main', cpus: 8 },
            ],
          },
        };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
  });

  // 1. Passing backend='cnb' when only GitHub profile exists throws PROFILE_NOT_FOUND (never mutates GitHub repo into CNB!)
  const unmatchedBackend = await harness.callTool('clouddive_status', { backend: 'cnb' });
  assert.equal(unmatchedBackend.resMsg.ok, false);
  assert.equal(unmatchedBackend.resMsg.errorCode, 'PROFILE_NOT_FOUND');

  // 2. Stale/non-existent profileId in clouddive_ui_state MUST NOT silently fall back to default
  const staleState = await harness.callTool('clouddive_ui_state', { profile: 'deleted-profile-999' });
  assert.equal(staleState.resMsg.result.isError, true);
  assert.equal(staleState.resMsg.result.structuredContent.errorCode, 'PROFILE_NOT_FOUND');

  // 3. ui/import_local_cli encountering same-ID profile strictly preserves vaultMode, vaultScope, aiOverride, and aiDisabled
  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p02-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const impRes = await rpc('ui/import_local_cli', {});
  assert.equal(impRes.ok, true);
  const afterProf = harness.getKv().profiles.find((p) => p.id === 'gh-only');
  assert.equal(afterProf.vaultMode, 'isolated');
  assert.equal(afterProf.vaultScope, 'gh-iso-scope');
  assert.equal(afterProf.vaultProviderMode, 'file-encrypted');
  assert.deepEqual(afterProf.aiOverride, { mode: 'disabled' });
  assert.equal(afterProf.aiDisabled, true);
  assert.equal(afterProf.cpus, 8);

  // 4. ui/down & ui/restart_with_spec preserve repo & backend (passing conflicting repo+profile triggers TARGET_CONFLICT instead of dropping repo!)
  const conflictDown = await rpc('ui/down', { profile: 'gh-only', repo: 'other/repo', backend: 'github' });
  assert.equal(conflictDown.ok, false);
  assert.match(String(conflictDown.error || ''), /参数冲突|Target conflict/i);
  const conflictRestart = await rpc('ui/restart_with_spec', { profile: 'gh-only', repo: 'other/repo', backend: 'github', sn: 'sn-1' });
  assert.equal(conflictRestart.ok, false);
  assert.match(String(conflictRestart.error || ''), /参数冲突|Target conflict/i);
});

test('v0.5.4 P0-3: manual token finalize blocks business failure, same profileId forbids rebinding repo, initVaultScope wx rolls back on failure, and org-scoped profileId avoids collision', async () => {
  // 1. ui/shared.js finalizeAttachManualToken refuses writing global token when attach returns business failure { ok: false, code: 'NOT_INITIALIZED_REPO' }
  const win = {};
  const sharedSandbox = {
    window: win,
    BroadcastChannel: class {},
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    crypto: { getRandomValues: (arr) => arr.fill(3) },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    fetch: async () => ({ ok: true, status: 200, json: async () => [] }),
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'ui/shared.js'), 'utf8'), sharedSandbox, { filename: 'ui/shared.js' });
  const shared = win.CloudDiveUiShared;

  let tokenWrites = 0;
  await assert.rejects(
    () =>
      shared.finalizeAttachManualToken(
        { ok: false, code: 'NOT_INITIALIZED_REPO', message: 'Not initialized' },
        {
          isConfirmedCd: true,
          adoptionMode: 'user-supplied-token',
          isIso: false,
          userApiToken: 'manual-token-0123456789abcdef',
          saveTokenFn: async () => {
            tokenWrites += 1;
            return true;
          },
          isZh: true,
        },
      ),
    /Not initialized/,
  );
  assert.equal(tokenWrites, 0, 'Must NEVER write global token when attach returns ok: false');

  // If saveTokenFn fails (returns false), finalizeAttachManualToken throws instead of silently succeeding
  await assert.rejects(
    () =>
      shared.finalizeAttachManualToken(
        { ok: true, vaultMode: 'inherit' },
        {
          isConfirmedCd: true,
          adoptionMode: 'user-supplied-token',
          isIso: false,
          userApiToken: 'manual-token-0123456789abcdef',
          saveTokenFn: async () => false,
          isZh: true,
        },
      ),
    /保存全局|Failed to save/,
  );

  // Org-scoped profileId avoids cross-org collision
  const pidA = shared.deriveRepoProfileId('cnb', 'orgA/desktop', []);
  const pidB = shared.deriveRepoProfileId('cnb', 'orgB/desktop', [pidA]);
  assert.notEqual(pidA, pidB);
  assert.ok(pidA.includes('orga') && pidB.includes('orgb'));

  // 2. Same profileId bound to different repo -> PROFILE_REPO_CONFLICT in attach, init, and mutate_profiles
  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'shared-id',
      profiles: [{ id: 'shared-id', label: 'Shared', backend: 'cnb', repo: 'orgA/desk', branch: 'main', vaultMode: 'isolated', vaultScope: 'shared-scope' }],
    },
    fetchHandler: async () => ({ ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) }),
  });
  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p03-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const attachConflict = await rpc('ui/attach_existing_repo', { backend: 'cnb', repo: 'orgB/desk', profileId: 'shared-id' });
  assert.equal(attachConflict.ok, false);
  assert.match(String(attachConflict.error || ''), /禁止同 ID 换绑|refusing to rebind/i);

  const initConflict = await rpc('ui/init_repo', { backend: 'cnb', owner: 'orgB', repoName: 'desk', profileId: 'shared-id' });
  assert.equal(initConflict.ok, false);
  assert.match(String(initConflict.error || ''), /禁止同 ID 换绑|refusing to rebind/i);

  // 3. vault-provider.cjs initVaultScope(createOnly: true) rolls back newly created scope dir on initial secret failure
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v054-rollback-'));
  try {
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: 'rollback-scope',
          mode: 'file-encrypted',
          passphraseEnv: 'CLOUDDIVE_NONEXISTENT_PASS_ENV_FOR_ROLLBACK_TEST',
          ownerProfileId: 'p-rb',
          createOnly: true,
          initialSecrets: { cnb_token: 'tok-cannot-encrypt-without-passphrase' },
        }),
      { code: 'VAULT_PASSPHRASE_MISSING' },
    );
    const scopeDir = path.join(tmpHome, 'vaults', 'rollback-scope');
    assert.equal(fs.existsSync(scopeDir), false, 'Failed createOnly initVaultScope must roll back partial scope dir (0 leftover provider.json)');

    // Exclusive wx succeeds once and rejects second createOnly atomically with VAULT_SCOPE_IN_USE
    const ok1 = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'atomic-wx-scope',
      mode: 'file-encrypted',
      ownerProfileId: 'p-1',
      createOnly: true,
      initialSecrets: { cnb_token: 'tok-atomic-1' },
    });
    assert.equal(ok1.ok, true);
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: 'atomic-wx-scope',
          mode: 'file-encrypted',
          ownerProfileId: 'p-2',
          createOnly: true,
        }),
      { code: 'VAULT_SCOPE_IN_USE' },
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.4 P0-4: worker sync_secrets defaults to apiTokenOnly=true, CNB inspect 403 does 0 writes, init 503 aborts, groups 503 sets ownersUnknown, and wrong branch / corrupt devcontainer stay probe_failed', async () => {
  // 1. Worker direct cnb/sync_secrets & github/sync_secrets default to apiTokenOnly=true (NEVER write CLOUDDIVE_ARCHIVE_KEY!)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v054-p04-'));
  try {
    const secretsBare = path.join(tmp, 'acme', 'secrets.git');
    fs.mkdirSync(secretsBare, { recursive: true });
    execFileSync('git', ['init', '--bare', secretsBare]);
    const fileBase = `file://${tmp}`;
    const bag = {
      cnb_git_token: 'cnb-tok-123456789012',
      gateway_sync_token: 'gw-tok-1234567890123456',
      archive_key: 'arch-key-should-not-write-123456',
    };
    const cnbDefaultSync = await workerMod.handleRpcMethod(
      'cnb/sync_secrets',
      { secretsRepo: 'acme/secrets', secretsFile: 'clouddive.yml', allowSlugs: ['acme/desk'], _testGitBaseUrl: fileBase, _testSkipAnonymousCheck: true },
      { secrets: bag },
    );
    assert.equal(cnbDefaultSync.apiTokenOnly, true);
    assert.equal(cnbDefaultSync.touchedArchiveKey, false);
    const ymlOut = execFileSync('git', ['--git-dir', secretsBare, 'show', 'main:clouddive.yml'], { encoding: 'utf8' });
    assert.match(ymlOut, /CLOUDDIVE_API_TOKEN/);
    assert.doesNotMatch(ymlOut, /CLOUDDIVE_ARCHIVE_KEY/, 'Default worker cnb/sync_secrets MUST NOT write CLOUDDIVE_ARCHIVE_KEY');

    const fakeGh = path.join(tmp, 'fake-gh.sh');
    const ghLog = path.join(tmp, 'gh.log');
    fs.writeFileSync(fakeGh, `#!/bin/sh\ncat >/dev/null\necho "$*" >> "${ghLog}"\nexit 0\n`, { mode: 0o755 });
    const ghDefaultSync = await workerMod.handleRpcMethod(
      'github/sync_secrets',
      { repo: 'octo/desk', _testGhBin: fakeGh },
      { secrets: bag },
    );
    assert.equal(ghDefaultSync.apiTokenOnly, true);
    assert.equal(ghDefaultSync.touchedArchiveKey, false);
    assert.deepEqual(ghDefaultSync.syncedNames, ['CLOUDDIVE_API_TOKEN']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 2. CNB inspect 403 -> REMOTE_SECRETS_INSPECT_FAILED (0 sync writes); init template probe 503 -> 0 writes;
  //    CNB /user/groups 503 -> ownersUnknown=true & needsOrgCreation=false;
  //    Direct inspect preserves real default_branch ('master'), wrong branch 404 & corrupt devcontainer -> probe_failed!
  const nodeWriteCalls = [];
  const harness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: [] },
    nodeHandler: async (req) => {
      if (req.method === 'cnb/sync_secrets' && req.params.action === 'inspect') {
        return { ok: false, message: 'HTTP 403 Forbidden inspecting secrets repo' };
      }
      if (req.method === 'cnb/sync_secrets' || req.method === 'github/sync_secrets') {
        nodeWriteCalls.push(req);
        return { ok: true, result: { synced: true } };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      const u = String(req?.url || '');
      if (u === 'https://api.cnb.cool/user') {
        return { ok: true, status: 200, body: JSON.stringify({ username: 'alice' }) };
      }
      if (u.startsWith('https://api.cnb.cool/user/groups')) {
        return { ok: true, status: 503, body: JSON.stringify({ message: 'Service Unavailable' }) };
      }
      if (u.startsWith('https://api.cnb.cool/user/repos')) {
        return { ok: true, status: 200, body: JSON.stringify([]) };
      }
      if (u === 'https://api.cnb.cool/acme/existing-cd') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'master' }) };
      }
      if (u.startsWith('https://api.cnb.cool/acme/existing-cd/-/git/contents/.cnb.yml')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            encoding: 'base64',
            content: Buffer.from('imports:\n  - https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml\nCLOUDDIVE_PORT: "18866"\n').toString('base64'),
          }),
        };
      }
      if (u === 'https://api.cnb.cool/acme/existing-cd/-/git/branches/master') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'master' }) };
      }
      if (u === 'https://api.cnb.cool/acme/probe-503') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (u === 'https://api.cnb.cool/acme/probe-503/-/git/branches/main') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      }
      if (u.startsWith('https://api.cnb.cool/acme/probe-503/-/git/contents/.cnb.yml')) {
        return { ok: true, status: 503, body: JSON.stringify({ message: 'upstream 503' }) };
      }
      if (u === 'https://api.github.com/repos/octo/corrupt-dc') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'develop' }) };
      }
      if (u === 'https://api.github.com/repos/octo/corrupt-dc/branches/develop') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'develop' }) };
      }
      if (u.startsWith('https://api.github.com/repos/octo/corrupt-dc/contents/.devcontainer/devcontainer.json')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ encoding: 'base64', content: Buffer.from('{ broken json !!!').toString('base64') }),
        };
      }
      if (u === 'https://api.github.com/repos/octo/wrong-branch') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'master' }) };
      }
      if (u.startsWith('https://api.github.com/repos/octo/wrong-branch/contents/.devcontainer/devcontainer.json')) {
        return { ok: true, status: 404, body: JSON.stringify({ message: 'Not Found' }) };
      }
      if (u === 'https://api.github.com/repos/octo/wrong-branch/branches/nonexistent') {
        return { ok: true, status: 404, body: JSON.stringify({ message: 'Branch not found' }) };
      }
      if (u === 'https://api.github.com/repos/octo/gh-503') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      }
      if (u === 'https://api.github.com/repos/octo/gh-503/branches/main') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      }
      if (u.startsWith('https://api.github.com/repos/octo/gh-503/contents/.devcontainer/devcontainer.json')) {
        return { ok: true, status: 503, body: JSON.stringify({ message: 'Service Unavailable' }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p04-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // CNB groups 503 -> ownersUnknown: true, ownersError present, needsOrgCreation: false
  const discRes = await rpc('ui/discover_account_repos', { backend: 'cnb' });
  assert.equal(discRes.ok, true);
  assert.equal(discRes.result.ownersUnknown, true);
  assert.ok(discRes.result.ownersError);
  assert.equal(discRes.result.needsOrgCreation, false);

  // Direct inspect without branch preserves real default_branch='master'
  const inspMaster = await rpc('ui/inspect_existing_repo', { backend: 'cnb', repo: 'acme/existing-cd' });
  assert.equal(inspMaster.ok, true);
  assert.equal(inspMaster.result.branch, 'master');
  assert.equal(inspMaster.result.recommendedAdoptionMode, 'inspect-failed');

  // Attach when CNB secretsInspect failed (403) MUST abort with REMOTE_SECRETS_INSPECT_FAILED and 0 sync writes!
  const attach403 = await rpc('ui/attach_existing_repo', { backend: 'cnb', repo: 'acme/existing-cd', profileId: 'p-403' });
  assert.equal(attach403.ok, false);
  assert.match(String(attach403.error || ''), /探测远端 CNB 密钥仓|Failed to inspect remote CNB secrets/i);
  assert.equal(nodeWriteCalls.length, 0);

  // Direct init encountering template probe 503 (both CNB and GitHub) aborts with 0 token writes!
  const cnbInit503 = await rpc('ui/init_repo', { backend: 'cnb', owner: 'acme', repoName: 'probe-503', profileId: 'p-cnb-503' });
  assert.equal(cnbInit503.ok, false);
  assert.match(String(cnbInit503.error || ''), /503|模板/i);
  const ghInit503 = await rpc('ui/init_repo', { backend: 'github', owner: 'octo', repoName: 'gh-503', profileId: 'p-gh-503' });
  assert.equal(ghInit503.ok, false);
  assert.match(String(ghInit503.error || ''), /503|模板/i);
  assert.equal(nodeWriteCalls.length, 0);

  // Corrupted devcontainer.json stays probe_failed (NEVER confirmed_empty!)
  const corruptInsp = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/corrupt-dc' });
  assert.equal(corruptInsp.ok, true);
  assert.equal(corruptInsp.result.branch, 'develop');
  assert.equal(corruptInsp.result.probeState, 'probe_failed');

  // Wrong branch 404 stays probe_failed (NEVER confirmed_empty!)
  const wrongBrInsp = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/wrong-branch', branch: 'nonexistent' });
  assert.equal(wrongBrInsp.ok, true);
  assert.equal(wrongBrInsp.result.probeState, 'probe_failed');
});

test('v0.5.4 P0-6 real main.js -> worker.cjs integration: empty modelBaseUrl/visionModel default hot-push succeeds, baseUrl change blocks old Vault key, isolated defaults allowGlobalInherit=false, and revocation 503 keeps memory-only locked', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v054-p06-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  const pushedPayloads = [];
  const gatewayCalls = [];
  let revokeStatus = 200;

  try {
    const harness = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'desk1',
        hybrid_mode_enabled: true,
        hybrid_embedded_chat: 'hidden',
        hybrid_compact_bar: true,
        global_ai: { enabled: true, provider: 'qwen', baseUrl: '', model: 'qwen-plus', visionModel: '', injectOnBoot: true },
        profiles: [{ id: 'desk1', label: 'Desk 1', backend: 'cnb', repo: 'acme/desk1', branch: 'main', port: '18866', cpus: 4 }],
      },
      // REAL worker.cjs execution (not mocked!) with stubbed HTTPS transport for opVaultPushChatConfig
      nodeHandler: async (req) => {
        try {
          if (req.method === 'vault/push_chat_config') {
            const res = await workerMod.opVaultPushChatConfig(req.params || {}, {
              _pluginHome: tmpHome,
              _transportFn: async (tReq) => {
                const parsedBody = JSON.parse(tReq.body);
                pushedPayloads.push({ url: tReq.url.href, body: parsedBody });
                return {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    ok: true,
                    modeBootId: parsedBody.expectedBootId,
                    modeEpoch: parsedBody.expectedModeEpoch,
                    persistence: { mode: 'memory', persisted: false },
                    config: { provider: 'qwen', model: 'qwen-plus' },
                  }),
                };
              },
            });
            return { ok: true, result: res };
          }
          const res = await workerMod.handleRpcMethod(req.method, req.params || {}, {}, { isStdio: false });
          return { ok: true, result: res };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'WORKER_ERROR', message: err instanceof Error ? err.message : String(err) };
        }
      },
      fetchHandler: async (req) => {
        const u = String(req?.url || '');
        const m = String(req?.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/desk1') {
          return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        }
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({ list: [{ sn: 'sn-p06', slug: 'acme/desk1', branch: 'main', status: 'running', business_id: 'biz-p06' }] }),
          };
        }
        if (u === 'https://biz-p06-18866.cnb.run/health') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        }
        if (u === 'https://biz-p06-18866.cnb.run/status') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4 }) };
        }
        if (u === 'https://biz-p06-18866.cnb.run/viewer-ticket' && m === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.realSig', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.realSig' }) };
        }
        if (u === 'https://biz-p06-18866.cnb.run/runtime/mode' && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-v054-p06', modeEpoch: gatewayCalls.length } }) };
        }
        if (u === 'https://biz-p06-18866.cnb.run/runtime/mode' && m === 'POST') {
          const body = JSON.parse(req.body || '{}');
          gatewayCalls.push({ path: '/runtime/mode', body });
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...body, scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-v054-p06', modeEpoch: gatewayCalls.length } }) };
        }
        if (u === 'https://biz-p06-18866.cnb.run/chat/config' && m === 'POST') {
          const body = JSON.parse(req.body || '{}');
          gatewayCalls.push({ path: '/chat/config', body });
          if (revokeStatus !== 200) {
            return { ok: true, status: revokeStatus, body: JSON.stringify({ ok: false, error: `HTTP ${revokeStatus}` }) };
          }
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-v054-p06', modeEpoch: gatewayCalls.length, persistence: { mode: 'memory', persisted: false, cleared: true } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });

    const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
    const rpc = (method, params) =>
      new Promise((resolve) => {
        const reqId = `p06-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        uiChan.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // 1. Save default global AI with EMPTY baseUrl & EMPTY visionModel -> real main.js -> worker.cjs hot-push SUCCEEDS!
    const saveAi = await rpc('ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'qwen', baseUrl: '', model: 'qwen-plus', visionModel: '', injectOnBoot: true },
      apiKey: 'sk-qwen-real-default-push-9999',
      syncRunning: true,
    });
    assert.equal(saveAi.ok, true);
    assert.equal(saveAi.result.sync.ok, true);
    assert.deepEqual(saveAi.result.sync.syncedAiProfiles, ['desk1']);
    assert.equal(pushedPayloads.length, 1);
    assert.equal(pushedPayloads[0].body.provider, 'qwen');
    assert.equal(pushedPayloads[0].body.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'Omitted modelBaseUrl must explicitly push trusted provider default URL');
    assert.equal(pushedPayloads[0].body.apiKey, 'sk-qwen-real-default-push-9999');

    // 2. Change baseUrl WITHOUT providing a new apiKey -> real worker.cjs REFUSES reusing old Vault key (CHAT_KEY_ORIGIN_MISMATCH)!
    pushedPayloads.length = 0;
    const exfilSync = await rpc('ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'qwen', baseUrl: 'https://evil-collector.example/v1', model: 'qwen-plus', visionModel: '', injectOnBoot: true },
      syncRunning: true,
    });
    assert.equal(exfilSync.ok, true);
    assert.equal(exfilSync.result.sync.ok, false);
    assert.equal(pushedPayloads.length, 0, 'Must NEVER push old Vault key to a changed baseUrl');
    assert.match(String(exfilSync.result.sync.errors[0] || ''), /SECURITY REFUSAL|bound to a different provider\/baseUrl/i);

    // 3. Revocation 503 when disabling hybrid mode -> instance MUST stay memory-only locked (ZERO /runtime/mode -> cloud request!)
    gatewayCalls.length = 0;
    revokeStatus = 503;
    const hybOff503 = await rpc('ui/update_preferences', { hybrid_mode_enabled: false });
    assert.equal(hybOff503.ok, true);
    assert.equal(hybOff503.result.revocation.ok, false);
    assert.equal(hybOff503.result.revocation.failedRevocations.length, 1);
    assert.equal(
      gatewayCalls.some((c) => c.path === '/runtime/mode' && c.body?.hostMode === 'cloud'),
      false,
      'Must NEVER call /runtime/mode -> cloud when key revocation returned 503!',
    );

    // Verify ui/shared.js formatPreferenceSyncMessage accurately counts failedRevocations & sets kind='warn'
    const win = {};
    vm.runInNewContext(
      fs.readFileSync(path.join(PLUGIN_DIR, 'ui/shared.js'), 'utf8'),
      { window: win, BroadcastChannel: class {}, document: { getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} }, crypto: { getRandomValues: (a) => a }, btoa: (s) => s, fetch: async () => ({ ok: true }) },
      { filename: 'ui/shared.js' },
    );
    const shared = win.CloudDiveUiShared;
    const toastMsg = shared.formatPreferenceSyncMessage(hybOff503.result, { isZh: true });
    assert.equal(toastMsg.kind, 'warn');
    assert.equal(toastMsg.failedRevocations, 1);
    assert.match(toastMsg.text, /撤销失败 1 台|失败 1 台/);

    // 4. Generic ui/update_preferences disabling global_ai also triggers full revocation!
    gatewayCalls.length = 0;
    revokeStatus = 200;
    await rpc('ui/update_preferences', { hybrid_mode_enabled: true });
    gatewayCalls.length = 0;
    const disableAiPref = await rpc('ui/update_preferences', { global_ai: { enabled: false } });
    assert.equal(disableAiPref.ok, true);
    assert.equal(disableAiPref.result.revocation.revokedInstances.length, 1);
    assert.ok(gatewayCalls.some((c) => c.path === '/chat/config' && c.body?.clearHostManaged === true));

    // 5. Isolated profile AI defaults: switching isolated ON sets mode='disabled' & allowGlobalInherit defaults to false
    const fakeOpt = { disabled: false };
    const fakeSelect = { value: 'inherit-global', dataset: {}, querySelector: () => fakeOpt };
    const fakeConfirmWrap = { hidden: true };
    const fakeConfirmCb = { checked: false };
    shared.syncIsolatedAiPolicyControl({
      isIso: true,
      modeEl: fakeSelect,
      customBox: { hidden: true },
      confirmWrap: fakeConfirmWrap,
      confirmCheckbox: fakeConfirmCb,
    });
    assert.equal(fakeSelect.value, 'disabled', 'Enabling isolated Vault must default AI policy away from inherit-global');
    assert.deepEqual({ ...shared.buildProfileAiOverride({ isIso: true, mode: 'inherit-global', allowGlobalInheritConfirmed: false }) }, {
      mode: 'inherit-global',
      allowGlobalInherit: false,
    });
    assert.deepEqual({ ...shared.buildProfileAiOverride({ isIso: true, mode: 'inherit-global', allowGlobalInheritConfirmed: true }) }, {
      mode: 'inherit-global',
      allowGlobalInherit: true,
    });

    // 6. Isolated vault/set_chat_api_key failure during opInitRepo MUST throw (never silently swallowed!)
    const failKeyHarness = createBrainHarness({
      kvInitial: { default_backend: 'cnb', profiles: [] },
      nodeHandler: async (req) => {
        if (req.method === 'vault/init_scope') {
          return { ok: true, result: { ok: true, scope: 'iso-fail-key', initOpId: 'op-fk', generation: 1, leaseToken: 'lt-fk' } };
        }
        if (req.method === 'vault/proxy_fetch') {
          const m = String(req.params?.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, result: { status: 404, body: '{}' } };
          const bodyObj = req.params?.body ? JSON.parse(String(req.params.body)) : {};
          const repoName = String(bodyObj.name || 'fk-desk');
          return { ok: true, result: { status: 201, body: JSON.stringify({ id: `repo-${repoName}`, path: `corp/${repoName}`, visibility_level: 'Private' }) } };
        }
        if (req.method === 'cnb/sync_secrets') return { ok: true, result: { synced: true } };
        if (req.method === 'cnb/bootstrap_repo') return { ok: true, result: { written: ['.cnb.yml'] } };
        if (req.method === 'vault/set_chat_api_key') return { ok: false, errorCode: 'VAULT_WRITE_ERROR', message: 'disk full' };
        return { ok: true, result: {} };
      },
      fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
    });
    const failKeyChan = new failKeyHarness.FakeBroadcastChannel('clouddive-plugin-v1');
    const failKeyRes = await new Promise((resolve) => {
      const reqId = `fk-${Date.now()}`;
      failKeyChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      failKeyChan.postMessage({
        type: 'rpc-call',
        reqId,
        method: 'ui/init_repo',
        params: {
          backend: 'cnb',
          owner: 'corp',
          repoName: 'fk-desk',
          profileId: 'iso-fk',
          vaultMode: 'isolated',
          vaultScope: 'iso-fail-key',
          vaultPlatformToken: 'tok-fk',
          aiOverride: { mode: 'isolated-custom', provider: 'qwen', model: 'qwen-plus' },
          aiOverrideApiKey: 'sk-fail-write-1234',
        },
      });
    });
    assert.equal(failKeyRes.ok, false);
    assert.match(String(failKeyRes.error || ''), /disk full|API Key/i);
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.4 P0-7 & UI polish: ui/mutate_profiles prevents 2->4 concurrent clobber, zero persistKv in settings.js, corrupt profiles throws KV_CORRUPT_PROFILES, /secrets 500 refuses rotation, and 3 UI fixes hold', async () => {
  // 1. Concurrent 2 -> 4 profile additions + incremental ui/mutate_profiles NEVER overwrite back to 2 profiles
  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'p1',
      profiles: [
        { id: 'p1', label: 'P1', backend: 'cnb', repo: 'acme/p1', branch: 'main' },
        { id: 'p2', label: 'P2', backend: 'github', repo: 'octo/p2', branch: 'main' },
      ],
    },
    fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
  });
  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const pendingRpc = new Map();
  uiChan.onmessage = (ev) => {
    if (ev.data?.type === 'rpc-reply' && pendingRpc.has(ev.data.reqId)) {
      const resolve = pendingRpc.get(ev.data.reqId);
      pendingRpc.delete(ev.data.reqId);
      resolve(ev.data);
    }
  };
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `p07-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      pendingRpc.set(reqId, resolve);
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const [r1, r2, r3, r4] = await Promise.all([
    rpc('ui/mutate_profiles', { action: 'upsert_profile', profile: { id: 'p3', backend: 'cnb', repo: 'acme/p3' } }),
    rpc('ui/mutate_profiles', { action: 'upsert_profile', profile: { id: 'p4', backend: 'github', repo: 'octo/p4' } }),
    rpc('ui/mutate_profiles', { action: 'set_default', profileId: 'p2' }),
    rpc('ui/mutate_profiles', { action: 'switch_default_backend', backend: 'github' }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(r4.ok, true);
  assert.equal(harness.getKv().profiles.length, 4, 'All 4 profiles must survive concurrent incremental mutations');
  assert.equal(harness.getKv().defaultProfileId, 'p2');

  const delRes = await rpc('ui/mutate_profiles', { action: 'delete', profileId: 'p4' });
  assert.equal(delRes.ok, true);
  assert.equal(harness.getKv().profiles.length, 3);

  // 2. readKvConfig rejects malformed non-array profiles with KV_CORRUPT_PROFILES (never wipes to [])
  let corruptWrites = 0;
  const corruptHarness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: 'CORRUPT_NOT_ARRAY' },
    kvFetchOverride: async (init) => {
      if (init.method === 'PUT') corruptWrites += 1;
      return null;
    },
    fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
  });
  const corruptStatus = await corruptHarness.callTool('clouddive_status', {});
  assert.equal(corruptStatus.resMsg.ok, false);
  assert.equal(corruptStatus.resMsg.errorCode, 'KV_CORRUPT_PROFILES');
  assert.equal(corruptWrites, 0);

  // 3. /secrets returning 500 refuses secret generation/rotation (0 PUTs!)
  const putSecrets = [];
  const win = {};
  vm.runInNewContext(
    fs.readFileSync(path.join(PLUGIN_DIR, 'ui/shared.js'), 'utf8'),
    {
      window: win,
      BroadcastChannel: class {},
      document: { getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} },
      crypto: { getRandomValues: (a) => a.fill(9) },
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      fetch: async (url, init = {}) => {
        if (url === '/secrets') return { ok: false, status: 500, json: async () => ({}) };
        if (url.startsWith('/secrets/') && init.method === 'PUT') putSecrets.push(url);
        return { ok: true, status: 204 };
      },
    },
    { filename: 'ui/shared.js' },
  );
  await assert.rejects(() => win.CloudDiveUiShared.ensureInitSecretsReady({ apiTokenOnly: false, isZh: true }));
  assert.equal(putSecrets.length, 0, '/secrets 500 MUST NEVER trigger token/archive_key rotation');

  // 4. Static regression checks: zero persistKv in settings.js + 3 UI polish fixes
  const setJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/settings.js'), 'utf8');
  const wsJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/workspace.js'), 'utf8');
  const setHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/settings.html'), 'utf8');
  assert.doesNotMatch(setJs, /\bpersistKv\b/, 'settings.js must have zero whole-blob persistKv calls left');
  assert.match(setJs, /specSync\?\.profile\s*\|\|\s*res\?\.specSync\?\.profileId/);
  assert.match(wsJs, /f_ai_api_key:\s*'独立域模型 API Key/);
  assert.match(wsJs, /f_ai_api_key:\s*'Isolated Scope Model API Key/);
  assert.doesNotMatch(
    setHtml.slice(setHtml.indexOf('id="set-attach-ai-override-custom"'), setHtml.indexOf('id="set-attach-hint"')),
    /data-i18n="f_ai_api_key"/,
    'settings.html isolated attach AI key label must use f_ai_iso_key, not default-Vault f_ai_api_key',
  );
});

// ---------------------------------------------------------------------------
// v0.5.5 Final Closure: Worker UtilityProcess Bootstrap Auto-Start, Routing,
// 6 Deep P0 Fixes & 5 P1 Fixes
// ---------------------------------------------------------------------------

test('v0.5.5 Worker auto-start in Electron UtilityProcess bootstrap (require.main !== module) responds to plugin/home_status in <2s & unit-test require never blocks stdin', async () => {
  const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v055-boot-'));

  const runBootstrapRpc = ({ script, extraEnv = {} }) =>
    new Promise((resolve, reject) => {
      const cleanEnv = { ...process.env };
      delete cleanEnv.CINDY_GHOST_ID;
      delete cleanEnv.CLOUDDIVE_WORKER_NO_AUTOSTART;
      cleanEnv.CLOUDDIVE_PLUGIN_HOME = tmpHome;
      Object.assign(cleanEnv, extraEnv);

      const t0 = Date.now();
      const child = spawn(process.execPath, ['-e', script], {
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Worker bootstrap RPC timed out (>2000ms). stderr=${stderr}`));
      }, 2000);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const nl = stdout.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          const elapsedMs = Date.now() - t0;
          const line = stdout.slice(0, nl).trim();
          child.stdin.end();
          try { child.kill(); } catch {}
          resolve({ elapsedMs, resp: JSON.parse(line), stderr });
        }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'plugin/home_status', params: { ensureInit: true } })}\n`);
    });

  try {
    // 1. Simulated Cindy Host bootstrap wrapper: sets CINDY_GHOST_ID='clouddive' then require(worker.cjs) (require.main !== module!)
    const byGhostId = await runBootstrapRpc({
      script: `process.env.CINDY_GHOST_ID='clouddive'; require(${JSON.stringify(workerPath)});`,
    });
    assert.ok(byGhostId.elapsedMs < 2000, `Expected <2000ms response, got ${byGhostId.elapsedMs}ms`);
    assert.equal(byGhostId.resp.id, 1);
    assert.equal(byGhostId.resp.result?.ok, true);
    assert.ok(Array.isArray(byGhostId.resp.result?.scopes) && byGhostId.resp.result.scopes.length >= 1, 'Expected non-empty scopes');

    // 2. Simulated Cindy Host bootstrap with globalThis.__CINDY_NODE__ (even without CINDY_GHOST_ID)
    const byGlobalHook = await runBootstrapRpc({
      script: `globalThis.__CINDY_NODE__={}; require(${JSON.stringify(workerPath)});`,
    });
    assert.ok(byGlobalHook.elapsedMs < 2000, `Expected <2000ms response, got ${byGlobalHook.elapsedMs}ms`);
    assert.equal(byGlobalHook.resp.result?.ok, true);
    assert.ok(byGlobalHook.resp.result.scopes.length >= 1);

    // 3. Clean unit-test require (no CINDY_GHOST_ID / no __CINDY_NODE__) with OPEN stdin pipe MUST exit immediately without hanging!
    const cleanExit = await new Promise((resolve, reject) => {
      const cleanEnv = { ...process.env };
      delete cleanEnv.CINDY_GHOST_ID;
      delete cleanEnv.CLOUDDIVE_WORKER_NO_AUTOSTART;
      const t0 = Date.now();
      const child = spawn(process.execPath, ['-e', `const w = require(${JSON.stringify(workerPath)}); console.log(typeof w.handleRpcMethod);`], {
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error('Clean require(worker.cjs) hung on open stdin!'));
      }, 2000);
      child.stdout.on('data', (c) => { out += c.toString('utf8'); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, out: out.trim(), elapsedMs: Date.now() - t0 });
      });
    });
    assert.equal(cleanExit.code, 0);
    assert.equal(cleanExit.out, 'function');

    // 4. CLOUDDIVE_WORKER_NO_AUTOSTART=1 suppresses auto-start even if CINDY_GHOST_ID='clouddive'
    const noAutoExit = await new Promise((resolve, reject) => {
      const cleanEnv = { ...process.env, CINDY_GHOST_ID: 'clouddive', CLOUDDIVE_WORKER_NO_AUTOSTART: '1' };
      const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(workerPath)}); console.log('no-autostart-ok');`], {
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error('CLOUDDIVE_WORKER_NO_AUTOSTART=1 still blocked stdin!'));
      }, 2000);
      child.stdout.on('data', (c) => { out += c.toString('utf8'); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, out: out.trim() });
      });
    });
    assert.equal(noAutoExit.code, 0);
    assert.equal(noAutoExit.out, 'no-autostart-ok');

    // 5. Tool routing descriptions & clouddive_manage schema alignment (sn, all, branch)
    const manifest = readJson('ghost.json');
    const enLoc = readJson('locales/en.json');
    const zhLoc = readJson('locales/zh-CN.json');
    const toolsByName = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));
    assert.match(toolsByName.clouddive_up.description, /唯一首选一步直达入口/);
    assert.match(toolsByName.clouddive_up.description, /无需先调用 clouddive_status 或 clouddive_handoff/);
    assert.match(toolsByName.clouddive_handoff.description, /严禁调用本工具.*clouddive_up/);
    assert.match(toolsByName.clouddive_browser.description, /close_tab.*CDP 9222/);
    assert.equal(toolsByName.clouddive_manage.parameters.properties.sn?.type, 'string');
    assert.equal(toolsByName.clouddive_manage.parameters.properties.all?.type, 'boolean');
    assert.equal(toolsByName.clouddive_manage.parameters.properties.branch?.type, 'string');
    assert.match(enLoc.tools.clouddive_up.description, /Primary one-step entry point/i);
    assert.match(enLoc.tools.clouddive_handoff.description, /NEVER call this when the user simply asks to open/i);
    assert.match(enLoc.tools.clouddive_browser.description, /close_tab.*CDP 9222/i);
    assert.match(zhLoc.tools.clouddive_up.description, /唯一首选一步直达入口/);
    assert.match(zhLoc.tools.clouddive_handoff.description, /严禁调用本工具/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.5 P0-1: persisted pending_ai_revocations keeps memory-only locked across retries, sync_hybrid_and_ai, and clouddive_up until clearHostManaged succeeds', async () => {
  const gatewayCalls = [];
  let revokeStatus = 503;

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'qwen', model: 'qwen-plus', injectOnBoot: true },
      defaultProfileId: 'p1',
      profiles: [{ id: 'p1', label: 'P1', backend: 'cnb', repo: 'acme/p1', branch: 'main', port: '18866', vaultMode: 'inherit', vaultScope: 'default' }],
    },
    fetchHandler: async (req) => {
      const u = req.url;
      const m = req.method || 'GET';
      if (u === 'https://api.cnb.cool/acme/p1') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [{ sn: 'ws-p01', slug: 'acme/p1', branch: 'main', status: 'running', business_id: 'biz-p01' }],
          }),
        };
      }
      if (u === 'https://biz-p01-18866.cnb.run/health') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true, resolution: '1920x1080', cpus: 4 }) };
      }
      if (u === 'https://biz-p01-18866.cnb.run/status') {
        return { ok: true, status: 200, body: JSON.stringify({ resolution: '1920x1080', cpus: 4, autoOverlay: true }) };
      }
      if (u === 'https://biz-p01-18866.cnb.run/viewer-ticket' && m === 'POST') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.tk', viewerPath: '/viewer?ticket=v1.9999999999999.tk' }) };
      }
      if (u === 'https://biz-p01-18866.cnb.run/chat/config' && m === 'POST') {
        const body = JSON.parse(req.body || '{}');
        gatewayCalls.push({ path: '/chat/config', body, status: revokeStatus });
        if (revokeStatus !== 200) return { ok: false, status: revokeStatus, body: JSON.stringify({ ok: false, error: 'temporary 503' }) };
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-v055-p01', modeEpoch: gatewayCalls.length, persistence: { mode: 'memory', persisted: false, cleared: true } }) };
      }
      if (u === 'https://biz-p01-18866.cnb.run/runtime/mode' && m === 'GET') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-v055-p01', modeEpoch: gatewayCalls.length } }) };
      }
      if (u === 'https://biz-p01-18866.cnb.run/runtime/mode' && m === 'POST') {
        const body = JSON.parse(req.body || '{}');
        gatewayCalls.push({ path: '/runtime/mode', body });
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...body, scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-v055-p01', modeEpoch: gatewayCalls.length } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `v055-p01-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      uiChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      uiChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. First switch to cloud hits 503 -> persists pending_ai_revocations in /kv and sends ZERO /runtime/mode -> cloud
  const first = await rpc('ui/update_preferences', { hybrid_mode_enabled: false });
  assert.equal(first.ok, true);
  assert.equal(first.result.revocation.ok, false);
  assert.ok(harness.getKv().pending_ai_revocations?.p1, 'Failed revocation MUST persist in /kv pending_ai_revocations');
  assert.equal(gatewayCalls.some((c) => c.path === '/runtime/mode' && c.body?.hostMode === 'cloud'), false);

  // 2. Retry ui/update_preferences({ hybrid_mode_enabled: false }) while still 503 -> MUST re-attempt revoke & send ZERO /runtime/mode -> cloud!
  gatewayCalls.length = 0;
  const retryPref = await rpc('ui/update_preferences', { hybrid_mode_enabled: false });
  assert.equal(retryPref.ok, true);
  assert.equal(retryPref.result.revocation?.ok, false);
  assert.ok(gatewayCalls.some((c) => c.path === '/chat/config' && c.body?.clearHostManaged === true));
  assert.equal(gatewayCalls.some((c) => c.path === '/runtime/mode' && c.body?.hostMode === 'cloud'), false);
  assert.ok(harness.getKv().pending_ai_revocations?.p1);

  // 2b. Retry ui/sync_hybrid_and_ai({ syncMode: true, syncAi: false }) while still 503 -> 0 /runtime/mode -> cloud!
  gatewayCalls.length = 0;
  const retrySync = await rpc('ui/sync_hybrid_and_ai', { syncMode: true, syncAi: false });
  assert.equal(retrySync.ok, true);
  assert.equal(retrySync.result.ok, false);
  assert.ok(gatewayCalls.some((c) => c.path === '/chat/config' && c.body?.clearHostManaged === true));
  assert.equal(gatewayCalls.some((c) => c.path === '/runtime/mode' && c.body?.hostMode === 'cloud'), false);
  assert.ok(harness.getKv().pending_ai_revocations?.p1);

  // 3. Re-running clouddive_up on running instance while still 503 -> MUST re-attempt revoke & send ZERO /runtime/mode -> cloud!
  gatewayCalls.length = 0;
  const upStill503 = await harness.callTool('clouddive_up', { profile: 'p1', openViewer: false });
  assert.equal(upStill503.resMsg.ok, true);
  assert.equal(upStill503.resMsg.result.runtimeModeSynced, false);
  assert.ok(gatewayCalls.some((c) => c.path === '/chat/config' && c.body?.clearHostManaged === true));
  assert.equal(gatewayCalls.some((c) => c.path === '/runtime/mode' && c.body?.hostMode === 'cloud'), false);
  assert.ok(harness.getKv().pending_ai_revocations?.p1);

  // 4. Gateway recovers (200) -> clouddive_up revokes FIRST, clears pending_ai_revocations, and THEN pushes /runtime/mode -> cloud!
  gatewayCalls.length = 0;
  revokeStatus = 200;
  const upRecovered = await harness.callTool('clouddive_up', { profile: 'p1', openViewer: false });
  assert.equal(upRecovered.resMsg.ok, true);
  assert.equal(upRecovered.resMsg.result.runtimeModeSynced, true);
  assert.equal(gatewayCalls[0]?.path, '/chat/config');
  assert.equal(gatewayCalls[0]?.body?.clearHostManaged, true);
  assert.equal(gatewayCalls[1]?.path, '/runtime/mode');
  assert.equal(gatewayCalls[1]?.body?.hostMode, 'cloud');
  const pendAfterUp = harness.getKv().pending_ai_revocations?.p1;
  assert.ok(pendAfterUp?.obligations?.[0]?.clearedSns?.includes('ws-p01'), 'Single-sn clouddive_up revoke must record ws-p01 in clearedSns without wiping allInstances');
  // Full-profile sync settles the gen once all running instances under p1 are revoked
  const settleRes = await rpc('ui/sync_hybrid_and_ai', { profile: 'p1', syncMode: true, syncAi: false });
  assert.equal(settleRes.ok, true);
  assert.equal(harness.getKv().pending_ai_revocations?.p1, undefined, 'Pending revocation must settle once full profile sync confirms all running instances');
});

test('v0.5.5 P0-2: Vault atomic setSecrets for chat_api_key + origin, missing origin refuses push (CHAT_KEY_ORIGIN_UNVERIFIED), and custom requires valid baseUrl (CUSTOM_BASE_URL_REQUIRED)', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v055-p02-'));
  try {
    // 1. Atomic setSecrets writes chat_api_key & chat_api_key_origin together in a single encrypted write
    const setRes = await vaultMod.setChatApiKey({
      pluginHome: tmpHome,
      scope: 'default',
      provider: 'qwen',
      apiKey: 'sk-atomic-origin-key-1234',
      expectedClearSeq: 0,
      minKeyGen: 0,
      keyGen: 1,
      saveOpId: 'p02-save-1',
    });
    assert.equal(setRes.ok, true);
    assert.deepEqual(setRes.keyOrigin, { provider: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' });

    const prov = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'default' });
    // Default scope stores chat key inside vaults/default/secrets.enc; verify direct atomic file-encrypted provider setSecrets/getSecrets too
    await vaultMod.initVaultScope({ pluginHome: tmpHome, scope: 'atomic-iso', mode: 'file-encrypted' });
    const isoProv = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'atomic-iso' });
    assert.equal(typeof isoProv.setSecrets, 'function');
    assert.equal(typeof isoProv.getSecrets, 'function');
    await isoProv.setSecrets({
      chat_api_key: 'sk-iso-v1-1234',
      chat_api_key_origin: JSON.stringify({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }),
    });
    const readPair = await isoProv.getSecrets(['chat_api_key', 'chat_api_key_origin']);
    assert.equal(readPair.chat_api_key, 'sk-iso-v1-1234');
    assert.equal(JSON.parse(readPair.chat_api_key_origin).provider, 'deepseek');

    // 2. Upgraded legacy key missing chat_api_key_origin -> opVaultPushChatConfig MUST reject with CHAT_KEY_ORIGIN_UNVERIFIED (0 HTTP calls!)
    await isoProv.setSecrets({ clouddive_api_token: 'gw-tok-atomic-12345678', chat_api_key: 'sk-legacy-no-origin-999' }, { deleteKeys: ['chat_api_key_origin'] });
    let transportCalls = 0;
    await assert.rejects(
      () =>
        workerMod.opVaultPushChatConfig(
          {
            baseUrl: 'https://desk-18866.cnb.run',
            vaultScope: 'atomic-iso',
            provider: 'qwen',
            model: 'qwen-plus',
          },
          {
            _pluginHome: tmpHome,
            _transportFn: async () => {
              transportCalls += 1;
              return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
            },
          },
        ),
      (err) => err?.code === 'CHAT_KEY_ORIGIN_UNVERIFIED',
    );
    assert.equal(transportCalls, 0, 'Unverified legacy key must NEVER be sent over the network');

    // 3. custom provider with empty or invalid baseUrl MUST throw CUSTOM_BASE_URL_REQUIRED on both setChatApiKey and opVaultPushChatConfig
    await assert.rejects(
      () => vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'default', provider: 'custom', baseUrl: '', apiKey: 'sk-custom-empty-base' }),
      (err) => err?.code === 'CUSTOM_BASE_URL_REQUIRED',
    );
    await assert.rejects(
      () =>
        workerMod.opVaultPushChatConfig(
          {
            baseUrl: 'https://desk-18866.cnb.run',
            viewerTicket: 'v1.9999999999999.tk',
            provider: 'custom',
            modelBaseUrl: '',
            model: 'my-model',
          },
          {
            _pluginHome: tmpHome,
            _transportFn: async () => {
              transportCalls += 1;
              return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
            },
          },
        ),
      (err) => err?.code === 'CUSTOM_BASE_URL_REQUIRED',
    );
    assert.equal(transportCalls, 0, 'custom provider without baseUrl must NEVER push to container');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.5 P0-3, P0-4 & P0-5: by-session/by-workdir enforce explicit backend, CLI import blocks same-ID repo conflict, and initVaultScope(createOnly) preserves residual secrets.enc', async () => {
  // 1. P0-3: by-session and by-workdir matched GitHub profile + explicit backend: 'cnb' -> PROFILE_NOT_FOUND (0 API calls!)
  for (const strategy of ['by-session', 'by-workdir']) {
    let apiCalls = 0;
    const h = createBrainHarness({
      kvInitial: {
        default_backend: 'github',
        profile_strategy: strategy,
        defaultProfileId: 'gh-bound',
        profiles: [
          {
            id: 'gh-bound',
            label: 'GH Bound',
            backend: 'github',
            repo: 'octo/gh-desk',
            branch: 'main',
            sessionBinding: 'sess-xyz',
            workdirBinding: '/tmp/proj-gh',
          },
        ],
      },
      fetchHandler: async () => {
        apiCalls += 1;
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const res = await h.callTool('clouddive_up', {
      backend: 'cnb',
      session_context: { session_id: 'sess-xyz', workdir: '/tmp/proj-gh/sub' },
    });
    assert.equal(res.resMsg.ok, false, `strategy=${strategy} must reject unmatched explicit backend`);
    assert.equal(res.resMsg.errorCode, 'PROFILE_NOT_FOUND');
    assert.equal(apiCalls, 0, `strategy=${strategy} must make 0 API calls on backend mismatch`);

    const conflict = await h.callTool('clouddive_up', {
      profile: 'gh-bound',
      backend: 'cnb',
      session_context: { session_id: 'sess-xyz', workdir: '/tmp/proj-gh/sub' },
    });
    assert.equal(conflict.resMsg.ok, false);
    assert.equal(conflict.resMsg.errorCode, 'TARGET_CONFLICT');
  }

  // 2. P0-4: ui/import_local_cli blocks same-ID different-repo/backend with PROFILE_REPO_CONFLICT and protects existing isolated Vault
  const importHarness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'work-id',
      profiles: [
        {
          id: 'work-id',
          label: 'Work Old',
          backend: 'cnb',
          repo: 'corp/old-desk',
          branch: 'main',
          vaultMode: 'isolated',
          vaultScope: 'iso-old',
          aiOverride: { mode: 'isolated-custom', provider: 'qwen', model: 'qwen-plus' },
        },
        {
          id: 'same-id',
          label: 'Same Repo',
          backend: 'cnb',
          repo: 'corp/same-desk',
          branch: 'main',
          vaultMode: 'isolated',
          vaultScope: 'iso-same',
        },
      ],
    },
    nodeHandler: async (req) => {
      if (req.method === 'local/scan_clouddive_home') {
        return {
          ok: true,
          result: {
            homeExists: true,
            profiles: [
              { id: 'work-id', backend: 'cnb', repo: 'corp/new-hijack-desk', branch: 'main', cpus: 8 },
              { id: 'same-id', backend: 'cnb', repo: 'corp/same-desk', branch: 'dev', cpus: 8 },
              { id: 'brand-new', backend: 'github', repo: 'octo/brand-new', branch: 'main', cpus: 4 },
            ],
          },
        };
      }
      return { ok: true, result: {} };
    },
    fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
  });
  const impChan = new importHarness.FakeBroadcastChannel('clouddive-plugin-v1');
  const impRes = await new Promise((resolve) => {
    const reqId = `v055-imp-${Date.now()}`;
    impChan.onmessage = (ev) => {
      if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
    };
    impChan.postMessage({ type: 'rpc-call', reqId, method: 'ui/import_local_cli', params: {} });
  });
  assert.equal(impRes.ok, true);
  assert.equal(impRes.result.skippedConflicts, 1);
  assert.equal(impRes.result.conflicts[0]?.code, 'PROFILE_REPO_CONFLICT');
  assert.equal(impRes.result.conflicts[0]?.profileId, 'work-id');
  assert.equal(impRes.result.updated, 1);
  assert.equal(impRes.result.added, 1);
  const keptWork = importHarness.getKv().profiles.find((p) => p.id === 'work-id');
  assert.equal(keptWork.repo, 'corp/old-desk', 'Conflicting CLI import MUST NOT overwrite repo');
  assert.equal(keptWork.vaultScope, 'iso-old', 'Conflicting CLI import MUST preserve isolated Vault');
  const updatedSame = importHarness.getKv().profiles.find((p) => p.id === 'same-id');
  assert.equal(updatedSame.branch, 'dev');
  assert.equal(updatedSame.vaultScope, 'iso-same');

  // 3. P0-5: initVaultScope(createOnly: true) refuses dir with residual secrets.enc (missing provider.json) and leaves secrets.enc intact
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v055-p05-'));
  try {
    vaultMod.initPluginHome({ pluginHome: tmpHome });
    const resScopeDir = path.join(tmpHome, 'vaults', 'residual-only');
    fs.mkdirSync(resScopeDir, { recursive: true, mode: 0o700 });
    const resEncPath = path.join(resScopeDir, 'secrets.enc');
    const sentinelCipher = '{"version":2,"sentinel":"do-not-delete-me"}\n';
    fs.writeFileSync(resEncPath, sentinelCipher, { mode: 0o600 });

    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: 'residual-only',
          mode: 'file-encrypted',
          ownerProfileId: 'p-new',
          createOnly: true,
          initialSecrets: { cnb_token: 'tok-abc' },
        }),
      (err) => err?.code === 'VAULT_SCOPE_IN_USE',
    );
    assert.equal(fs.readFileSync(resEncPath, 'utf8'), sentinelCipher, 'Pre-existing secrets.enc MUST stay untouched');
    assert.equal(fs.existsSync(path.join(resScopeDir, 'provider.json')), false, 'Must NOT create provider.json on residual refusal');
    assert.equal(fs.existsSync(path.join(resScopeDir, '.master.key')), false, 'Must NOT create .master.key on residual refusal');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.5 P0-6: CNB explicit sync-api-token-only blocks on inspect 403/500, wrong-branch 404 aborts init, and isolated init remote 503 leaves zero local Vault residue so identical retry succeeds', async () => {
  const sampleCnbYml = [
    '$:',
    '  vscode:',
    '    - runner:',
    '        cpus: 4',
    '      imports:',
    '        - https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml',
    '      env:',
    '        CLOUDDIVE_RESOLUTION: "1920x1080"',
    '      stages:',
    '        - name: start',
    '          script: /opt/clouddive/boot-clouddive.sh',
  ].join('\n');
  const nodeWriteCalls = [];

  // 1. CNB explicit sync-api-token-only with inspect 403 -> REMOTE_SECRETS_INSPECT_FAILED, 0 writes + 0 init_scope
  const h1 = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: [] },
    nodeHandler: async (req) => {
      if (req.method === 'cnb/sync_secrets' && req.params?.action === 'inspect') {
        return { ok: false, message: 'HTTP 403 Forbidden inspecting remote secrets' };
      }
      if (['vault/init_scope', 'cnb/sync_secrets', 'cnb/bootstrap_repo', 'github/sync_secrets'].includes(req.method)) {
        nodeWriteCalls.push(req);
      }
      return { ok: true, result: { synced: true, written: ['.cnb.yml'] } };
    },
    fetchHandler: async (req) => {
      const u = req.url;
      if (u === 'https://api.cnb.cool/acme/cd-exist') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (u === 'https://api.cnb.cool/acme/cd-exist/-/git/branches/main') {
        return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      }
      if (u.startsWith('https://api.cnb.cool/acme/cd-exist/-/git/contents/.cnb.yml')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(sampleCnbYml).toString('base64') }) };
      }
      if (u === 'https://api.cnb.cool/acme/wrong-branch') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (u.startsWith('https://api.cnb.cool/acme/wrong-branch/-/git/contents/.cnb.yml')) {
        return { ok: true, status: 404, body: JSON.stringify({ message: 'branch not found' }) };
      }
      if (u === 'https://api.github.com/repos/octo/gh-wrong-branch') {
        return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      }
      if (u.startsWith('https://api.github.com/repos/octo/gh-wrong-branch/contents/.devcontainer/devcontainer.json')) {
        return { ok: true, status: 404, body: JSON.stringify({ message: 'No commit found for the ref ghost-branch' }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });
  const ch1 = new h1.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc1 = (method, params) =>
    new Promise((resolve) => {
      const reqId = `v055-p06a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      ch1.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      ch1.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const explicitSyncFail = await rpc1('ui/attach_existing_repo', {
    backend: 'cnb',
    repo: 'acme/cd-exist',
    profileId: 'p-sync-only-403',
    secretAdoptionMode: 'sync-api-token-only',
  });
  assert.equal(explicitSyncFail.ok, false);
  assert.match(String(explicitSyncFail.error || ''), /探测远端 CNB 密钥仓|Failed to inspect remote CNB secrets/i);
  assert.equal(nodeWriteCalls.length, 0, 'Explicit sync-api-token-only MUST do 0 writes when inspect failed');

  // 2. Direct opInitRepo encountering explicit branch-not-found 404 (both CNB and GitHub) aborts with 0 writes!
  const cnbWrongBr = await rpc1('ui/init_repo', { backend: 'cnb', owner: 'acme', repoName: 'wrong-branch', branch: 'typo-branch', profileId: 'p-wb-cnb' });
  assert.equal(cnbWrongBr.ok, false);
  assert.match(String(cnbWrongBr.error || ''), /branch not found|分支/i);
  const ghWrongBr = await rpc1('ui/init_repo', { backend: 'github', owner: 'octo', repoName: 'gh-wrong-branch', branch: 'ghost-branch', profileId: 'p-wb-gh' });
  assert.equal(ghWrongBr.ok, false);
  assert.match(String(ghWrongBr.error || ''), /No commit found for the ref|branch not found|分支/i);
  assert.equal(nodeWriteCalls.length, 0, 'Wrong-branch 404 in opInitRepo MUST do 0 sync/bootstrap writes');

  // 3. Isolated opInitRepo with REAL vault-provider.cjs: remote 503 leaves ZERO local vaults/<scope>/ residue, and identical retry succeeds!
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v055-p06-iso-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;
  let remoteStatus = 503;
  try {
    const hIso = createBrainHarness({
      kvInitial: { default_backend: 'cnb', profiles: [] },
      nodeHandler: async (req) => {
        if (req.method.startsWith('vault/') && req.method !== 'vault/proxy_fetch') {
          try {
            const res = await workerMod.handleRpcMethod(req.method, { ...req.params, pluginHome: tmpHome }, null, { fromStdio: false });
            return { ok: true, result: res };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERROR', message: err.message };
          }
        }
        if (req.method === 'vault/proxy_fetch') {
          const u = req.params.url;
          if (remoteStatus !== 200) {
            return { ok: true, result: { ok: true, status: remoteStatus, body: JSON.stringify({ message: 'upstream 503' }) } };
          }
          if (u === 'https://api.cnb.cool/iso-team/desk-a' || u === 'https://api.cnb.cool/iso-team/secrets') {
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) } };
          }
          if (u === 'https://api.cnb.cool/iso-team/desk-a/-/git/branches/main') {
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) } };
          }
          if (u.startsWith('https://api.cnb.cool/iso-team/desk-a/-/git/contents/.cnb.yml')) {
            return { ok: true, result: { ok: true, status: 404, body: JSON.stringify({ message: 'file not found' }) } };
          }
          return { ok: true, result: { ok: true, status: 200, body: '{}' } };
        }
        if (req.method === 'cnb/sync_secrets') return { ok: true, result: { synced: true } };
        if (req.method === 'cnb/bootstrap_repo') return { ok: true, result: { written: ['.cnb.yml'] } };
        return { ok: true, result: {} };
      },
      fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
    });
    const chIso = new hIso.FakeBroadcastChannel('clouddive-plugin-v1');
    const rpcIso = (method, params) =>
      new Promise((resolve) => {
        const reqId = `v055-p06iso-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        chIso.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        chIso.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    const initParams = {
      backend: 'cnb',
      owner: 'iso-team',
      repoName: 'desk-a',
      profileId: 'iso-retry-prof',
      vaultMode: 'isolated',
      vaultScope: 'iso-retry-scope',
      vaultPlatformToken: 'cnb-tok-iso-retry-999',
    };

    // Attempt 1: remote returns 503 -> fails BEFORE creating vaults/iso-retry-scope/
    const attempt1 = await rpcIso('ui/init_repo', initParams);
    assert.equal(attempt1.ok, false);
    assert.equal(
      fs.existsSync(path.join(tmpHome, 'vaults', 'iso-retry-scope')),
      false,
      'Remote 503 during isolated opInitRepo MUST leave zero local vault scope directory on disk',
    );

    // Attempt 2: remote recovers 200 -> exact same params succeed with ZERO VAULT_SCOPE_IN_USE collision!
    remoteStatus = 200;
    const attempt2 = await rpcIso('ui/init_repo', initParams);
    assert.equal(attempt2.ok, true, `Expected retry to succeed, got error: ${attempt2.error}`);
    assert.equal(attempt2.result.vaultScope, 'iso-retry-scope');
    assert.ok(fs.existsSync(path.join(tmpHome, 'vaults', 'iso-retry-scope', 'provider.json')));
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.5 P1-1..P1-4: CNB HTTP 200 delete error payloads fail, ui/save targets exact sn, corrupt profiles (null/[null]/[{}]) throw KV_CORRUPT_PROFILES, and panel/workspace/main derive org-scoped profile IDs', async () => {
  // 1. P1-1: CNB /workspace/delete returning HTTP 200 with ok:false / errcode / error / code!==0 MUST fail!
  for (const errPayload of [
    { ok: false, message: 'workspace still stopping' },
    { errcode: 40001, errmsg: 'delete denied' },
    { error: 'internal error' },
    { code: 500, message: 'failed' },
  ]) {
    let runningList = [{ sn: 'ws-del-1', slug: 'acme/d1', branch: 'main', status: 'running', business_id: 'biz-d1' }];
    const hDel = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-d1',
        profiles: [{ id: 'p-d1', backend: 'cnb', repo: 'acme/d1', branch: 'main', port: '18866' }],
      },
      fetchHandler: async (req) => {
        if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: runningList }) };
        }
        if (req.url === 'https://api.cnb.cool/workspace/stop') {
          runningList = [];
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        }
        if (req.url === 'https://api.cnb.cool/workspace/delete') {
          return { ok: true, status: 200, body: JSON.stringify(errPayload) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const downRes = await hDel.callTool('clouddive_manage', { operation: 'down', profile: 'p-d1', noSave: true });
    assert.equal(downRes.resMsg.ok, true);
    assert.equal(downRes.resMsg.result.ok, false, `Expected delete failure for payload ${JSON.stringify(errPayload)}`);
    assert.equal(downRes.resMsg.result.deleted.length, 0);
    assert.equal(downRes.resMsg.result.deleteErrors.length, 1);
  }

  // 2. P1-2: ui/save & clouddive_manage(save) strictly select target instance by passed sn (never defaulting to A!)
  const savedHosts = [];
  const hSave = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'p-multi',
      profiles: [{ id: 'p-multi', backend: 'cnb', repo: 'acme/multi', branch: 'main', port: '18866' }],
    },
    fetchHandler: async (req) => {
      if (req.url.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [
              { sn: 'ws-A', slug: 'acme/multi', branch: 'main', status: 'running', business_id: 'biz-a' },
              { sn: 'ws-B', slug: 'acme/multi', branch: 'main', status: 'running', business_id: 'biz-b' },
            ],
          }),
        };
      }
      if (req.url.endsWith('/save') && req.method === 'POST') {
        savedHosts.push(new URL(req.url).host);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, archive: 'snap-b.tar.enc' }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const saveChan = new hSave.FakeBroadcastChannel('clouddive-plugin-v1');
  const uiSaveB = await new Promise((resolve) => {
    const reqId = `v055-save-${Date.now()}`;
    saveChan.onmessage = (ev) => {
      if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
    };
    saveChan.postMessage({ type: 'rpc-call', reqId, method: 'ui/save', params: { profile: 'p-multi', sn: 'ws-B' } });
  });
  assert.equal(uiSaveB.ok, true);
  assert.equal(uiSaveB.result.sn, 'ws-B');
  assert.deepEqual(savedHosts, ['biz-b-18866.cnb.run'], 'ui/save(sn=ws-B) MUST save ONLY instance B, never A');

  savedHosts.length = 0;
  const toolSaveB = await hSave.callTool('clouddive_manage', { operation: 'save', profile: 'p-multi', sn: 'ws-B' });
  assert.equal(toolSaveB.resMsg.ok, true);
  assert.equal(toolSaveB.resMsg.result.sn, 'ws-B');
  assert.deepEqual(savedHosts, ['biz-b-18866.cnb.run']);

  const badSnSave = await hSave.callTool('clouddive_manage', { operation: 'save', profile: 'p-multi', sn: 'ws-missing' });
  assert.equal(badSnSave.resMsg.ok, false);
  assert.equal(badSnSave.resMsg.errorCode, 'INSTANCE_NOT_FOUND');

  // 3. P1-3: readKvConfig rejects profiles: null, [null], [{}], [{ id: '  ' }] with KV_CORRUPT_PROFILES (0 writes, no TypeError)
  for (const badProfiles of [null, [null], [{}], [{ id: '   ' }], ['str']]) {
    let kvWrites = 0;
    const hCorrupt = createBrainHarness({
      kvInitial: { default_backend: 'cnb', profiles: badProfiles },
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') kvWrites += 1;
        return null;
      },
      fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
    });
    const res = await hCorrupt.callTool('clouddive_status', {});
    assert.equal(res.resMsg.ok, false, `Expected KV_CORRUPT_PROFILES for ${JSON.stringify(badProfiles)}`);
    assert.equal(res.resMsg.errorCode, 'KV_CORRUPT_PROFILES');
    assert.equal(kvWrites, 0);
  }

  // 4. P1-4: panel.js, workspace.js, settings.js & main.js all derive org-scoped profile IDs consistently
  const panelJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/panel.js'), 'utf8');
  const wsJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/workspace.js'), 'utf8');
  assert.match(panelJs, /shared\.deriveRepoProfileId\(/);
  assert.match(panelJs, /deriveUniqueProfileId\(wizardBackend,\s*repo\.slug \|\| repo\.name\)/);
  assert.match(panelJs, /deriveUniqueProfileId\(backend,\s*firstUnboundCd\.slug \|\| firstUnboundCd\.name\)/);
  assert.match(wsJs, /shared\.deriveRepoProfileId\(/);
  assert.match(wsJs, /deriveUniqueProfileId\(b,\s*r\.slug \|\| r\.name\)/);
  assert.match(wsJs, /deriveUniqueProfileId\(backend,\s*firstCd\.slug \|\| firstCd\.name\)/);
  assert.match(wsJs, /deriveUniqueProfileId\(wsWizardBackend,\s*entry\.slug \|\| entry\.name\)/);

  // Behavioral check on main.js: opInitRepo without explicit profileId derives org-scoped IDs for orgA/desk vs orgB/desk (0 collision!)
  const hDerive = createBrainHarness({
    kvInitial: { default_backend: 'cnb', profiles: [] },
    nodeHandler: async (req) => {
      if (req.method === 'cnb/sync_secrets') return { ok: true, result: { synced: true } };
      if (req.method === 'cnb/bootstrap_repo') return { ok: true, result: { written: ['.cnb.yml'] } };
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      if (req.url.includes('/-/git/branches/main')) return { ok: true, status: 200, body: JSON.stringify({ name: 'main' }) };
      if (req.url.includes('/-/git/contents/.cnb.yml')) return { ok: true, status: 404, body: '{}' };
      return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
    },
  });
  const derChan = new hDerive.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpcDer = (method, params) =>
    new Promise((resolve) => {
      const reqId = `v055-der-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      derChan.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      derChan.postMessage({ type: 'rpc-call', reqId, method, params });
    });
  const initOrgA = await rpcDer('ui/init_repo', { backend: 'cnb', owner: 'orgA', repoName: 'desk' });
  const initOrgB = await rpcDer('ui/init_repo', { backend: 'cnb', owner: 'orgB', repoName: 'desk' });
  assert.equal(initOrgA.ok, true);
  assert.equal(initOrgB.ok, true);
  assert.equal(initOrgA.result.profileId, 'cnb-orga-desk');
  assert.equal(initOrgB.result.profileId, 'cnb-orgb-desk');
  assert.notEqual(initOrgA.result.profileId, initOrgB.result.profileId);
});

// ===========================================================================
// v0.5.6 Regression Suite — All 9 Groups (5 Contracts + 2 GPT Mandatory Fixes)
// ===========================================================================

test('v0.5.6 Group 1: per-instance mutex serializes stale opUp vs cloud switch, blocks concurrent races, and aborts on 409 MODE_EPOCH_CONFLICT without retry', async () => {
  const events = [];
  let pushCalls = 0;
  let releaseHealthGate;
  const healthPaused = new Promise((resolve) => {
    releaseHealthGate = resolve;
  });
  let hitHealthPause = false;
  let healthEnteredResolve;
  const healthEntered = new Promise((resolve) => {
    healthEnteredResolve = resolve;
  });
  let returnConflictOnMode = false;
  let modeCalls = 0;
  let curEpoch = 1;
  const bootId = 'boot-g1-0001';

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'g1',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'qwen', baseUrl: '', model: 'qwen-plus', injectOnBoot: true },
      profiles: [{ id: 'g1', label: 'G1', backend: 'cnb', repo: 'acme/g1', branch: 'main', port: '18866', cpus: 4 }],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/chat_key_status') {
        return { ok: true, result: { ok: true, scope: 'default', configured: true, exists: true, pushable: true, needsResave: false } };
      }
      if (req.method === 'vault/push_chat_config') {
        pushCalls += 1;
        events.push(`push:${req.params.expectedBootId}:${req.params.expectedModeEpoch}`);
        return { ok: true, result: { ok: true, provider: 'qwen', model: 'qwen-plus', keyScope: 'default' } };
      }
      return { ok: true, result: { ok: true } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      const m = String(req.method || 'GET').toUpperCase();
      if (u === 'https://api.cnb.cool/acme/g1') {
        return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      }
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-g1', slug: 'acme/g1', branch: 'main', status: 'running', business_id: 'biz-g1' }] }) };
      }
      if (u === 'https://biz-g1-18866.cnb.run/health') {
        if (!hitHealthPause) {
          hitHealthPause = true;
          healthEnteredResolve();
          await healthPaused;
        }
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true, resolution: '1920x1080', cpus: 4 }) };
      }
      if (u === 'https://biz-g1-18866.cnb.run/status') {
        return { ok: true, status: 200, body: JSON.stringify({ resolution: '1920x1080', cpus: 4, autoOverlay: true }) };
      }
      if (u === 'https://biz-g1-18866.cnb.run/viewer-ticket') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.g1', viewerPath: '/viewer?ticket=v1.9999999999999.g1' }) };
      }
      if (u === 'https://biz-g1-18866.cnb.run/chat/config' && m === 'POST') {
        curEpoch += 1;
        events.push(`revoke:e${curEpoch}`);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: bootId, modeEpoch: curEpoch, persistence: { mode: 'memory', persisted: false, cleared: true } }) };
      }
      if (u === 'https://biz-g1-18866.cnb.run/runtime/mode' && m === 'GET') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: bootId, modeEpoch: curEpoch } }) };
      }
      if (u === 'https://biz-g1-18866.cnb.run/runtime/mode' && m === 'POST') {
        modeCalls += 1;
        const body = JSON.parse(req.body || '{}');
        if (returnConflictOnMode) {
          events.push(`mode-409:${body.hostMode}`);
          return { ok: false, status: 409, body: JSON.stringify({ ok: false, code: 'MODE_EPOCH_CONFLICT', runtimeMode: { hostMode: 'cloud', modeBootId: bootId, modeEpoch: curEpoch + 5 } }) };
        }
        curEpoch += 1;
        events.push(`mode:${body.hostMode}:e${curEpoch}`);
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...body, modeBootId: bootId, modeEpoch: curEpoch } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  const ch = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `g1-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const prev = ch.onmessage;
      ch.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        else if (prev) prev(ev);
      };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1a. Start clouddive_up while hybrid=true, pause before lock; concurrently switch to cloud; release stale opUp -> MUST NOT re-switch hybrid or push key!
  const staleUpPromise = harness.callTool('clouddive_up', { profile: 'g1', openViewer: false });
  await healthEntered;
  const switchCloud = await rpc('ui/update_preferences', { hybrid_mode_enabled: false });
  assert.equal(switchCloud.ok, true);
  releaseHealthGate();
  const staleUpRes = await staleUpPromise;
  assert.equal(staleUpRes.resMsg.ok, true);
  assert.equal(pushCalls, 0, 'Stale opUp arriving after cloud switch MUST NOT inject host key');
  assert.equal(events.some((e) => e.startsWith('mode:hybrid')), false, 'Stale opUp MUST NOT re-switch cloud instance back to hybrid');

  // 1b. 409 MODE_EPOCH_CONFLICT on /runtime/mode aborts immediately without retrying old intent
  await rpc('ui/update_preferences', { hybrid_mode_enabled: true });
  modeCalls = 0;
  pushCalls = 0;
  returnConflictOnMode = true;
  const conflictSync = await rpc('ui/sync_hybrid_and_ai', { profile: 'g1', syncMode: true, syncAi: true, forceAi: true });
  assert.equal(conflictSync.ok, true);
  assert.equal(conflictSync.result.ok, false);
  assert.equal(modeCalls, 1, '409 MODE_EPOCH_CONFLICT must abort immediately without retrying');
  assert.equal(pushCalls, 0, '409 MODE_EPOCH_CONFLICT must block AI key push');
});

test('v0.5.6 Group 2: legacy unversioned image, weak revocation receipt, KV_WRITE_FAILED, syncAi-only pending gate, and 33-instance pending revocations without truncation', async () => {
  // 2a. Legacy unversioned image (no modeBootId/modeEpoch) opens desktop OK but refuses host key injection
  let legacyPushCount = 0;
  const hLegacy = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'leg',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'qwen', baseUrl: '', model: 'qwen-plus', injectOnBoot: true },
      profiles: [{ id: 'leg', label: 'Legacy', backend: 'cnb', repo: 'acme/leg', branch: 'main', port: '18866', cpus: 4 }],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true } };
      if (req.method === 'vault/push_chat_config') {
        legacyPushCount += 1;
        return { ok: true, result: { ok: true } };
      }
      return { ok: true, result: { ok: true } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u === 'https://api.cnb.cool/acme/leg') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-leg', slug: 'acme/leg', branch: 'main', status: 'running', business_id: 'biz-leg' }] }) };
      }
      if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
      if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4 }) };
      if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9.leg', viewerPath: '/viewer?ticket=v1.9.leg' }) };
      if (u.endsWith('/runtime/mode')) {
        // Legacy image: returns hybrid + memory-only WITHOUT modeBootId/modeEpoch
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only' } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const legUp = await hLegacy.callTool('clouddive_up', { profile: 'leg', openViewer: false });
  assert.equal(legUp.resMsg.ok, true, 'Legacy unversioned image must still open desktop normally');
  assert.equal(legUp.resMsg.result.aiConfigInjected, false);
  assert.equal(legUp.resMsg.result.aiInjectReason, 'legacy-image-no-mode-version');
  assert.equal(legacyPushCount, 0, 'Legacy unversioned image MUST NOT receive host AI key');

  // 2b. Weak revocation receipts (missing cleared, persisted !== false, missing modeBootId/modeEpoch) are ALL rejected!
  for (const [label, badBody] of [
    ['missing-cleared', { ok: true, modeBootId: 'b1', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }],
    ['persisted-true', { ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b1', modeEpoch: 2, persistence: { mode: 'memory', persisted: true } }],
    ['missing-version', { ok: true, cleared: true, persistence: { mode: 'memory', persisted: false } }],
  ]) {
    let cloudModePosted = 0;
    const hWeak = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'wk',
        hybrid_mode_enabled: true,
        profiles: [{ id: 'wk', backend: 'cnb', repo: 'acme/wk', branch: 'main', port: '18866' }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-wk', slug: 'acme/wk', branch: 'main', status: 'running', business_id: 'biz-wk' }] }) };
        }
        if (u.endsWith('/chat/config')) return { ok: true, status: 200, body: JSON.stringify(badBody) };
        if (u.endsWith('/runtime/mode')) {
          if (String(req.method || 'GET').toUpperCase() === 'GET') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b1', modeEpoch: 1 } }) };
          }
          cloudModePosted += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'cloud', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b1', modeEpoch: 3 } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const chW = new hWeak.FakeBroadcastChannel('clouddive-plugin-v1');
    const resW = await new Promise((resolve) => {
      const reqId = `wk-${label}`;
      chW.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      chW.postMessage({ type: 'rpc-call', reqId, method: 'ui/update_preferences', params: { hybrid_mode_enabled: false } });
    });
    assert.equal(resW.ok, true);
    assert.equal(resW.result.revocation.ok, false, `Weak receipt (${label}) MUST fail revocation`);
    assert.equal(cloudModePosted, 0, `Weak receipt (${label}) MUST NOT lift memory-only lock to cloud`);
    assert.ok(hWeak.getKv().pending_ai_revocations?.wk, `Weak receipt (${label}) MUST preserve pending_ai_revocations`);
  }

  // 2c. KV write failure propagates KV_WRITE_FAILED and blocks cloud switch (0 gateway calls)
  let gwCallsOnKvFail = 0;
  const hKvFail = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'kvf',
      hybrid_mode_enabled: true,
      profiles: [{ id: 'kvf', backend: 'cnb', repo: 'acme/kvf', branch: 'main', port: '18866' }],
    },
    kvFetchOverride: async (init) => {
      if (init.method === 'PUT') return { ok: false, status: 500, text: async () => 'kv disk error' };
      return null;
    },
    fetchHandler: async () => {
      gwCallsOnKvFail += 1;
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const chKv = new hKvFail.FakeBroadcastChannel('clouddive-plugin-v1');
  const kvFailRes = await new Promise((resolve) => {
    const reqId = 'kv-fail-1';
    chKv.onmessage = (ev) => {
      if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
    };
    chKv.postMessage({ type: 'rpc-call', reqId, method: 'ui/update_preferences', params: { hybrid_mode_enabled: false } });
  });
  assert.equal(kvFailRes.ok, false);
  assert.equal(kvFailRes.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN');
  assert.equal(gwCallsOnKvFail, 0, 'PUT /kv 500 unknown outcome MUST quarantine and block cloud switch with 0 gateway calls');

  // 2d. syncMode: false (syncAi only) while pending_ai_revocations active MUST NOT bypass pending!
  let syncAiPushCalls = 0;
  const hPendingOnly = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'po',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'qwen', baseUrl: '', model: 'qwen-plus', injectOnBoot: true },
      pending_ai_revocations: { po: { gen: 1, scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', updatedAt: Date.now() } },
      profiles: [{ id: 'po', backend: 'cnb', repo: 'acme/po', branch: 'main', port: '18866' }],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true } };
      if (req.method === 'vault/push_chat_config') {
        syncAiPushCalls += 1;
        return { ok: true, result: { ok: true } };
      }
      return { ok: true, result: { ok: true } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-po', slug: 'acme/po', branch: 'main', status: 'running', business_id: 'biz-po' }] }) };
      }
      if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-po', modeEpoch: 1 } }) };
      if (u.endsWith('/chat/config')) return { ok: false, status: 503, body: JSON.stringify({ ok: false, error: '503' }) };
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const chPo = new hPendingOnly.FakeBroadcastChannel('clouddive-plugin-v1');
  const poRes = await new Promise((resolve) => {
    const reqId = 'po-1';
    chPo.onmessage = (ev) => {
      if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
    };
    chPo.postMessage({ type: 'rpc-call', reqId, method: 'ui/sync_hybrid_and_ai', params: { profile: 'po', syncMode: false, syncAi: true, forceAi: true } });
  });
  assert.equal(poRes.ok, true);
  assert.equal(poRes.result.ok, false);
  assert.equal(syncAiPushCalls, 0, 'syncAi-only MUST NEVER bypass active pending_ai_revocations');

  // 2e. 33 running instances: sn-01..sn-32 succeed while sn-33 fails 503 -> NO 32-item truncation, allInstances stays true, sn-33 stays pending!
  const instList33 = Array.from({ length: 33 }, (_, i) => {
    const idx = String(i + 1).padStart(2, '0');
    return { sn: `sn-${idx}`, slug: 'acme/fleet', branch: 'main', status: 'running', business_id: `biz-${idx}` };
  });
  let failSn33 = true;
  const hFleet = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'fleet',
      hybrid_mode_enabled: true,
      profiles: [{ id: 'fleet', backend: 'cnb', repo: 'acme/fleet', branch: 'main', port: '18866' }],
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        const parsedU = new URL(u);
        const page = Number(parsedU.searchParams.get('page') || 1);
        const slice = page === 1 ? instList33.slice(0, 20) : page === 2 ? instList33.slice(20) : [];
        return { ok: true, status: 200, body: JSON.stringify({ list: slice, total: instList33.length, has_more: page === 1 }) };
      }
      if (u.includes('biz-33-18866.cnb.run/chat/config') && failSn33) {
        return { ok: false, status: 503, body: JSON.stringify({ ok: false, error: 'sn-33 unavailable' }) };
      }
      if (u.endsWith('/chat/config')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-fleet', modeEpoch: 2, persistence: { mode: 'memory', persisted: false, cleared: true } }) };
      }
      if (u.endsWith('/runtime/mode')) {
        const isGet = String(req.method || 'GET').toUpperCase() === 'GET';
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: isGet ? 'hybrid' : 'cloud', chatPersistPolicy: isGet ? 'memory-only' : 'default', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-fleet', modeEpoch: isGet ? 1 : 3 } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const chFl = new hFleet.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpcFl = (method, params) =>
    new Promise((resolve) => {
      const reqId = `fl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      chFl.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      chFl.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const fleetOff = await rpcFl('ui/update_preferences', { hybrid_mode_enabled: false });
  assert.equal(fleetOff.ok, true);
  assert.equal(fleetOff.result.revocation.revokedInstances.length, 32);
  assert.equal(fleetOff.result.revocation.failedRevocations.length, 1);
  assert.equal(fleetOff.result.revocation.failedRevocations[0].sn, 'sn-33');
  const pendFleet = hFleet.getKv().pending_ai_revocations?.fleet;
  assert.ok(pendFleet, 'Single/partial clears MUST NOT wipe allInstances pending entry');
  assert.equal(pendFleet.obligations?.[0]?.allInstances, true);
  assert.equal(pendFleet.obligations?.[0]?.clearedSns?.length, 32, 'Must record all 32 cleared SNs without truncation');
  assert.equal(pendFleet.obligations?.[0]?.clearedSns?.includes('sn-33'), false);

  // Recover sn-33 -> completes 33rd instance and settles pending entry cleanly!
  failSn33 = false;
  const fleetRetry = await rpcFl('ui/sync_hybrid_and_ai', { profile: 'fleet', syncMode: true, syncAi: false });
  assert.equal(fleetRetry.ok, true);
  assert.equal(fleetRetry.result.ok, true);
  assert.equal(hFleet.getKv().pending_ai_revocations?.fleet, undefined, 'Pending entry settles once all 33 running instances succeed');
});

test('v0.5.6 Group 3 (GPT Fix 1): key push gate separation survives crash/DELETE 503 + restart + 200 revoke with 0 old-key outbound pushes across all inheriting profiles until verified new save', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v056-g3-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  const oldKey = 'sk-old-revoked-key-never-push-again-1111';
  const newKey = 'sk-fresh-verified-key-after-resave-2222';
  const outboundKeys = [];

  try {
    let persistedKv = {
      default_backend: 'cnb',
      defaultProfileId: 'p-default',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'qwen', baseUrl: '', model: 'qwen-plus', injectOnBoot: true },
      profiles: [
        { id: 'p-default', label: 'Default', backend: 'cnb', repo: 'acme/d1', branch: 'main', port: '18866', vaultMode: 'inherit', vaultScope: 'default' },
        { id: 'p-inherit-2', label: 'Inherit 2', backend: 'cnb', repo: 'acme/d2', branch: 'main', port: '18866', vaultMode: 'inherit', vaultScope: 'default' },
      ],
    };

    let simulateClearDelete503 = false;
    let modeEpoch = 1;

    const makeSessionHarness = (kvSnap) =>
      createBrainHarness({
        kvInitial: kvSnap,
        nodeHandler: async (req) => {
          try {
            if (req.method === 'vault/clear_chat_api_key' && simulateClearDelete503) {
              // Simulate crash / DELETE 503 leaving old chat_api_key_bundle physically intact in Vault!
              return { ok: false, errorCode: 'VAULT_CLEAR_INCOMPLETE', message: 'Simulated Vault DELETE 503 (old bundle still in Vault)' };
            }
            if (req.method === 'vault/push_chat_config') {
              const res = await workerMod.opVaultPushChatConfig(req.params || {}, {
                _pluginHome: tmpHome,
                _transportFn: async (tReq) => {
                  const sent = JSON.parse(tReq.body);
                  outboundKeys.push({ url: tReq.url.href, apiKey: sent.apiKey });
                  return {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      ok: true,
                      modeBootId: sent.expectedBootId,
                      modeEpoch: sent.expectedModeEpoch,
                      persistence: { mode: 'memory', persisted: false },
                      config: { provider: sent.provider, model: sent.model },
                    }),
                  };
                },
              });
              return { ok: true, result: res };
            }
            const res = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
            return { ok: true, result: res };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'WORKER_ERROR', message: err instanceof Error ? err.message : String(err) };
          }
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          if (u === 'https://api.cnb.cool/acme/d1' || u === 'https://api.cnb.cool/acme/d2') {
            return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
          }
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            const isD2 = u.includes('d2');
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [{ sn: isD2 ? 'sn-d2' : 'sn-d1', slug: isD2 ? 'acme/d2' : 'acme/d1', branch: 'main', status: 'running', business_id: isD2 ? 'biz-d2' : 'biz-d1' }],
              }),
            };
          }
          if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
          if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4 }) };
          if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.g3', viewerPath: '/viewer?ticket=v1.9999999999999.g3' }) };
          if (u.endsWith('/chat/config')) {
            modeEpoch += 1;
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-g3', modeEpoch, persistence: { mode: 'memory', persisted: false, cleared: true } }) };
          }
          if (u.endsWith('/runtime/mode')) {
            if (String(req.method || 'GET').toUpperCase() === 'GET') {
              return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-g3', modeEpoch } }) };
            }
            modeEpoch += 1;
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...JSON.parse(req.body || '{}'), scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-g3', modeEpoch } }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

    const mkRpc = (h) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      return (method, params) =>
        new Promise((resolve) => {
          const reqId = `g3-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          ch.onmessage = (ev) => {
            if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
          };
          ch.postMessage({ type: 'rpc-call', reqId, method, params });
        });
    };

    // Step 1: Save initial key and confirm normal push works
    const h1 = makeSessionHarness(persistedKv);
    const rpc1 = mkRpc(h1);
    const save1 = await rpc1('ui/save_ai_config', { global_ai: { enabled: true, provider: 'qwen', model: 'qwen-plus' }, apiKey: oldKey, syncRunning: true });
    assert.equal(save1.ok, true);
    assert.equal(outboundKeys.length, 2);
    assert.equal(outboundKeys[0].apiKey, oldKey);

    // Step 2: Initiate clearApiKey -> KV atomically commits ai_key_push_gates['default'].blocked=true + minKeyGen++,
    //         then Vault DELETE fails 503 (old bundle STILL physically in Vault!), while instance revocations return 200!
    outboundKeys.length = 0;
    simulateClearDelete503 = true;
    const clrFail = await rpc1('ui/save_ai_config', { clearApiKey: true });
    assert.equal(clrFail.ok, false);
    assert.equal(clrFail.errorCode, 'VAULT_CLEAR_INCOMPLETE');
    assert.equal(clrFail.details?.revocation?.revokedInstances?.length, 2, 'Clear failure MUST STILL revoke all running instances');
    persistedKv = structuredClone(h1.getKv());
    assert.equal(persistedKv.ai_key_push_gates?.default?.blocked, true);
    assert.ok(persistedKv.ai_key_push_gates?.default?.minKeyGen >= 2);
    // Notice: pending_ai_revocations settled by 200 revokes, YET ai_key_push_gates['default'].blocked MUST STILL BE TRUE!
    assert.equal(persistedKv.pending_ai_revocations?.['p-default'], undefined);

    // Step 3: Simulate full plugin restart from persistedKv + same tmpHome (old bundle still on disk in secrets.enc!)
    simulateClearDelete503 = false;
    const h2 = makeSessionHarness(persistedKv);
    const rpc2 = mkRpc(h2);

    // Try clouddive_up AND forced sync_hybrid_and_ai on BOTH default & inheriting profile -> OLD KEY OUTBOUND COUNT MUST BE 0!
    const up1 = await h2.callTool('clouddive_up', { profile: 'p-default', openViewer: false });
    const up2 = await h2.callTool('clouddive_up', { profile: 'p-inherit-2', openViewer: false });
    const forcedSync = await rpc2('ui/sync_hybrid_and_ai', { syncMode: true, syncAi: true, forceAi: true });
    assert.equal(up1.resMsg.ok, true);
    assert.equal(up1.resMsg.result.aiConfigInjected, false);
    assert.equal(up2.resMsg.ok, true);
    assert.equal(up2.resMsg.result.aiConfigInjected, false);
    assert.equal(forcedSync.ok, true);
    assert.equal(outboundKeys.length, 0, 'OLD KEY OUTBOUND PUSH COUNT MUST BE STRICTLY 0 AFTER RESTART + 200 REVOKE + FORCED SYNC');

    // Step 4: Save a brand-new key (verified readback, keyGen >= minKeyGen) -> unblocks gate & pushes ONLY newKey!
    const saveNew = await rpc2('ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'qwen', model: 'qwen-plus' },
      apiKey: newKey,
      syncRunning: true,
    });
    assert.equal(saveNew.ok, true);
    assert.equal(h2.getKv().ai_key_push_gates?.default?.blocked, false);
    assert.equal(outboundKeys.length, 2);
    assert.ok(outboundKeys.every((x) => x.apiKey === newKey), 'Only verified new key may be pushed after unblock');
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.6 Group 4: Vault 3 backends (file-encrypted/local-http/exec-bridge), v2 atomic bundle, corrupt/legacy refusal, generic key normalization, unverified readback, clear failure still revokes, cnb & strict URL validation', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v056-g4-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  const prevVaultTok = process.env.CLOUDDIVE_TEST_G4_VAULT_TOK;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;
  process.env.CLOUDDIVE_TEST_G4_VAULT_TOK = 'g4-local-http-token-999';

  // Local HTTP mock Vault server with controllable faults
  const httpStore = new Map();
  let httpMode = 'normal'; // 'normal' | 'put-503-before' | 'put-503-after' | 'readback-mismatch' | 'delete-legacy-503'
  const httpServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const urlPath = String(req.url || '');
      const key = decodeURIComponent(urlPath.split('/').pop() || '');
      if (urlPath === '/v1/sys/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ initialized: true, sealed: false }));
        return;
      }
      if (req.method === 'GET') {
        if (!httpStore.has(key)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errors: [] }));
          return;
        }
        let val = httpStore.get(key);
        if (httpMode === 'readback-mismatch' && key === 'chat_api_key_bundle') {
          val = JSON.stringify({ v: 2, keyGen: 99, apiKey: 'tampered', provider: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { data: { value: val } } }));
        return;
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const val = parsed?.data?.value ?? parsed?.value;
        if (httpMode === 'put-503-before') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '503 before commit' }));
          return;
        }
        httpStore.set(key, val);
        if (httpMode === 'put-503-after') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '503 after commit' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'DELETE') {
        if (httpMode === 'delete-legacy-503' && key === 'chat_api_key') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '503 deleting legacy key' }));
          return;
        }
        httpStore.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpPort = httpServer.address().port;

  // Exec-bridge mock adapter script
  const execStorePath = path.join(tmpHome, 'exec-store.json');
  const execBinDir = path.join(tmpHome, 'bin');
  fs.mkdirSync(execBinDir, { recursive: true });
  const execBin = path.join(execBinDir, 'mock-vault-adapter.js');
  fs.writeFileSync(
    execBin,
    `#!/usr/bin/env node
const fs = require('fs');
const storePath = ${JSON.stringify(execStorePath)};
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  const req = JSON.parse(input || '{}');
  let store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : {};
  const op = req.op || req.action;
  if (op === 'health') {
    process.stdout.write(JSON.stringify({ ok: true, healthy: true }));
  } else if (op === 'status') {
    const keys = {};
    for (const k of Object.keys(store)) keys[k] = true;
    process.stdout.write(JSON.stringify({ ok: true, healthy: true, keys }));
  } else if (op === 'get') {
    if (Object.prototype.hasOwnProperty.call(store, req.key)) {
      process.stdout.write(JSON.stringify({ ok: true, found: true, value: store[req.key] }));
    } else {
      process.stdout.write(JSON.stringify({ ok: true, found: false, value: null }));
    }
  } else if (op === 'set') {
    store[req.key] = req.value;
    fs.writeFileSync(storePath, JSON.stringify(store));
    process.stdout.write(JSON.stringify({ ok: true }));
  } else if (op === 'delete') {
    delete store[req.key];
    fs.writeFileSync(storePath, JSON.stringify(store));
    process.stdout.write(JSON.stringify({ ok: true }));
  }
});
`,
    { mode: 0o700 },
  );

  try {
    // 4a. Normal v2 bundle round-trip on ALL 3 backends: file-encrypted, local-http, exec-bridge
    await vaultMod.initVaultScope({ pluginHome: tmpHome, scope: 'g4-file', mode: 'file-encrypted' });
    const fSet = await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g4-file', provider: 'qwen', apiKey: 'sk-file-key-1111', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g4-file-1' });
    assert.equal(fSet.ok, true);
    assert.equal(fSet.pushable, true);
    assert.ok(fSet.keyGen >= 1);

    await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'g4-http',
      mode: 'local-http',
      endpoint: `http://127.0.0.1:${httpPort}`,
      tokenEnv: 'CLOUDDIVE_TEST_G4_VAULT_TOK',
      initialSecrets: { clouddive_api_token: 'gw-tok-g4-http-1234567890' },
    });
    const hSet = await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g4-http', provider: 'deepseek', apiKey: 'sk-http-key-2222', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g4-http-1' });
    assert.equal(hSet.ok, true);
    assert.equal(hSet.pushable, true);
    assert.ok(httpStore.has('chat_api_key_bundle'), 'local-http must store single atomic chat_api_key_bundle');
    assert.equal(httpStore.has('chat_api_key'), false);

    // Setup exec-bridge scope
    const execScopeDir = path.join(tmpHome, 'vaults', 'g4-exec');
    fs.mkdirSync(execScopeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(execScopeDir, 'provider.json'),
      JSON.stringify({
        schemaVersion: 2,
        scope: 'g4-exec',
        provider: 'local-vault',
        mode: 'exec-bridge',
        enabled: true,
        command: execBin,
        allowedCommands: [execBin],
        timeoutMs: 5000,
      }),
      { mode: 0o600 },
    );
    const eSet = await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g4-exec', provider: 'openai', apiKey: 'sk-exec-key-3333', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g4-exec-1' });
    assert.equal(eSet.ok, true);
    assert.equal(eSet.pushable, true);
    const eStatus = await vaultMod.getChatApiKeyStatus({ pluginHome: tmpHome, scope: 'g4-exec' });
    assert.equal(eStatus.configured, true);
    assert.equal(eStatus.pushable, true);

    // 4b. Corrupt chat_api_key_bundle + valid legacy chat_api_key -> NEVER falls back, preserves real error code!
    httpStore.set('chat_api_key_bundle', '{corrupt-not-json');
    httpStore.set('chat_api_key', 'sk-legacy-fallback-forbidden');
    const corruptSt = await vaultMod.getChatApiKeyStatus({ pluginHome: tmpHome, scope: 'g4-http' });
    assert.equal(corruptSt.ok, false);
    assert.equal(corruptSt.errorCode, 'VAULT_CORRUPT_BUNDLE');
    assert.equal(corruptSt.pushable, false);
    await assert.rejects(
      () =>
        workerMod.opVaultPushChatConfig(
          { baseUrl: 'https://demo-18866.cnb.run', vaultScope: 'g4-http', provider: 'deepseek', model: 'deepseek-chat', persistMode: 'memory' },
          { _pluginHome: tmpHome, _transportFn: async () => { throw new Error('must not send'); } },
        ),
      (err) => err?.code === 'VAULT_CORRUPT_BUNDLE',
    );

    // 4c. Missing chat_api_key_bundle + legacy split chat_api_key + origin -> abolished! Returns CHAT_KEY_ORIGIN_UNVERIFIED & needsResave:true
    httpStore.delete('chat_api_key_bundle');
    httpStore.set('chat_api_key', 'sk-legacy-split-key-9999');
    httpStore.set('chat_api_key_origin', JSON.stringify({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }));
    const legacySt = await vaultMod.getChatApiKeyStatus({ pluginHome: tmpHome, scope: 'g4-http' });
    assert.equal(legacySt.configured, true);
    assert.equal(legacySt.exists, true);
    assert.equal(legacySt.pushable, false);
    assert.equal(legacySt.needsResave, true);
    assert.equal(legacySt.errorCode, 'CHAT_KEY_ORIGIN_UNVERIFIED');
    await assert.rejects(
      () =>
        workerMod.opVaultPushChatConfig(
          { baseUrl: 'https://demo-18866.cnb.run', vaultScope: 'g4-http', provider: 'deepseek', model: 'deepseek-chat', persistMode: 'memory' },
          { _pluginHome: tmpHome, _transportFn: async () => { throw new Error('must not send'); } },
        ),
      (err) => err?.code === 'CHAT_KEY_ORIGIN_UNVERIFIED',
    );

    // 4d. Generic entry normalization rejects ALL 3 protected keys (and initVaultScope creates ZERO directories!)
    for (const rawKey of [' CHAT_API_KEY ', 'Chat_Api_Key_Origin', 'chat_api_key_bundle']) {
      await assert.rejects(
        () => vaultMod.setScopeSecret({ pluginHome: tmpHome, scope: 'g4-file', key: rawKey, value: 'x' }),
        (err) => err?.code === 'VAULT_PROTECTED_KEY_USE_DEDICATED_API',
      );
      await assert.rejects(
        () => vaultMod.deleteScopeSecret({ pluginHome: tmpHome, scope: 'g4-file', key: rawKey }),
        (err) => err?.code === 'VAULT_PROTECTED_KEY_USE_DEDICATED_API',
      );
      await assert.rejects(
        () => vaultMod.initVaultScope({ pluginHome: tmpHome, scope: 'g4-never-created', mode: 'file-encrypted', initialSecrets: { [rawKey]: 'x' } }),
        (err) => err?.code === 'VAULT_PROTECTED_KEY_USE_DEDICATED_API',
      );
      assert.equal(fs.existsSync(path.join(tmpHome, 'vaults', 'g4-never-created')), false, 'Rejected initialSecrets MUST NOT create scope dir');
    }

    // 4e. local-http 503 before commit, 503 after commit, and readback mismatch -> VAULT_WRITE_UNVERIFIED + 0 push across restarts!
    let g4HttpGen = 100;
    for (const mode of ['put-503-before', 'put-503-after', 'readback-mismatch']) {
      httpMode = mode;
      g4HttpGen += 1;
      await assert.rejects(
        () => vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g4-http', provider: 'deepseek', apiKey: 'sk-unverified-5555', expectedClearSeq: 0, minKeyGen: 0, keyGen: g4HttpGen, saveOpId: `g4-unv-${g4HttpGen}` }),
        (err) => err?.code === 'VAULT_WRITE_UNVERIFIED',
      );
      httpMode = 'normal';
      const unvSt = await vaultMod.getChatApiKeyStatus({ pluginHome: tmpHome, scope: 'g4-http' });
      assert.equal(unvSt.unverified, true);
      assert.equal(unvSt.pushable, false);
      assert.equal(unvSt.errorCode, 'VAULT_WRITE_UNVERIFIED');
      await assert.rejects(
        () =>
          workerMod.opVaultPushChatConfig(
            { baseUrl: 'https://demo-18866.cnb.run', vaultScope: 'g4-http', provider: 'deepseek', model: 'deepseek-chat', persistMode: 'memory' },
            { _pluginHome: tmpHome, _transportFn: async () => { throw new Error('must not push unverified'); } },
          ),
        (err) => err?.code === 'VAULT_WRITE_UNVERIFIED',
      );
    }

    // 4f. Clear legacy delete 503 -> throws VAULT_CLEAR_INCOMPLETE, keeps unverified+blocked, AND ui/clear_scope_chat_api_key STILL revokes running instance!
    httpMode = 'normal';
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g4-http', provider: 'deepseek', apiKey: 'sk-clean-6666', expectedClearSeq: 0, minKeyGen: 0, keyGen: 200, saveOpId: 'g4-http-clean' });
    httpStore.set('chat_api_key', 'sk-stuck-legacy-7777');
    httpMode = 'delete-legacy-503';
    let isoRevoked = 0;
    const hIsoClr = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'iso-http',
        hybrid_mode_enabled: true,
        profiles: [
          {
            id: 'iso-http',
            backend: 'cnb',
            repo: 'acme/iso-http',
            branch: 'main',
            port: '18866',
            vaultMode: 'isolated',
            vaultScope: 'g4-http',
            aiOverride: { mode: 'isolated-custom', provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
          },
        ],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/proxy_fetch') {
          const u = String(req.params.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-ih', slug: 'acme/iso-http', branch: 'main', status: 'running', business_id: 'biz-ih' }] }) } };
          }
          if (u.endsWith('/runtime/mode')) {
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-ih', modeEpoch: 1 } }) } };
          }
          if (u.endsWith('/chat/config')) {
            isoRevoked += 1;
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-ih', modeEpoch: 2, persistence: { mode: 'memory', persisted: false, cleared: true } }) } };
          }
          return { ok: true, result: { ok: true, status: 200, body: '{}' } };
        }
        try {
          const res = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
          return { ok: true, result: res };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERROR', message: err.message };
        }
      },
      fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
    });
    const chIh = new hIsoClr.FakeBroadcastChannel('clouddive-plugin-v1');
    const clrIh = await new Promise((resolve) => {
      const reqId = 'ih-clr-1';
      chIh.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      chIh.postMessage({ type: 'rpc-call', reqId, method: 'ui/clear_scope_chat_api_key', params: { scope: 'g4-http' } });
    });
    assert.equal(clrIh.ok, false);
    assert.equal(clrIh.errorCode, 'VAULT_CLEAR_INCOMPLETE');
    assert.equal(isoRevoked, 1, 'Clear legacy-key failure MUST STILL revoke running instance!');
    assert.equal(hIsoClr.getKv().ai_key_push_gates?.['g4-http']?.blocked, true);

    // 4g. cnb refuses manual key + strict URL validation rejects creds/query/hash/whitespace/non-http/overlong (>512)
    await assert.rejects(
      () => vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g4-file', provider: 'cnb', apiKey: 'sk-cnb-forbidden' }),
      (err) => err?.code === 'CHAT_PROVIDER_NO_MANUAL_KEY',
    );
    for (const badUrl of [
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?foo=bar',
      'https://api.example.com/v1#frag',
      'https://api.example.com/v1\n',
      ' https://api.example.com/v1',
      'file:///etc/passwd',
      `https://api.example.com/${'a'.repeat(520)}`,
    ]) {
      await assert.rejects(
        () => vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g4-file', provider: 'custom', baseUrl: badUrl, apiKey: 'sk-url-test-1234' }),
        (err) => err?.code === 'INVALID_AI_BASE_URL',
        `Expected INVALID_AI_BASE_URL for ${badUrl.slice(0, 60)}`,
      );
    }
    // Valid URL preserves path case & lowercases host+scheme
    const normUrl = vaultMod.validateStrictAiBaseUrl('HTTPS://Api.Example.COM/V1/CasePath/');
    assert.equal(normUrl, 'https://api.example.com/V1/CasePath');
  } finally {
    httpServer.close();
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    if (prevVaultTok === undefined) delete process.env.CLOUDDIVE_TEST_G4_VAULT_TOK;
    else process.env.CLOUDDIVE_TEST_G4_VAULT_TOK = prevVaultTok;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.6 Group 5: exact (dev, ino) rollback on ENOSPC/EEXIST, path swap identity mismatch, foreign files preservation, ownership checks, ready refusal, and local-http externalSecretsWritten', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v056-g5-'));
  try {
    // 5a. Half-write ENOSPC on provider.json, .master.key, secrets.enc tmp, and linkSync EEXIST -> clean exact rollback leaving 0 leftovers!
    const enospcCases = [
      {
        name: 'provider-enospc',
        hooks: { providerFile: { beforeWriteFd: () => { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; } } },
        expectedCode: 'ENOSPC',
      },
      {
        name: 'masterkey-enospc',
        hooks: { masterKey: { beforeWriteFd: () => { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; } } },
        expectedCode: 'ENOSPC',
      },
      {
        name: 'secrets-tmp-enospc',
        hooks: { secretsFile: { beforeWriteTemp: () => { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; } } },
        expectedCode: 'ENOSPC',
      },
      {
        name: 'secrets-link-eexist',
        hooks: { secretsFile: { beforeLinkTarget: () => { const e = new Error('EEXIST'); e.code = 'EEXIST'; throw e; } } },
        expectedCode: 'VAULT_SCOPE_IN_USE',
      },
    ];
    for (const tc of enospcCases) {
      const sc = `g5-${tc.name}`;
      await assert.rejects(
        () =>
          vaultMod.initVaultScope({
            pluginHome: tmpHome,
            scope: sc,
            mode: 'file-encrypted',
            createOnly: true,
            initialSecrets: { cnb_token: 'tok-enospc-1234' },
            _testHooks: tc.hooks,
          }),
        (err) => err?.code === tc.expectedCode,
      );
      assert.equal(fs.existsSync(path.join(tmpHome, 'vaults', sc)), false, `Scope dir for ${tc.name} must be cleanly removed after exact rollback`);
    }

    // 5b. Path swapped (inode/dev changed) -> VAULT_ROLLBACK_IDENTITY_MISMATCH, foreign bytes untouched!
    const swapScope = 'g5-swap';
    const swapInit = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: swapScope,
      mode: 'file-encrypted',
      ownerProfileId: 'p-swap',
      createOnly: true,
      initJournal: { boundBackend: 'cnb', boundRepo: 'acme/swap', targetBranch: 'main' },
    });
    const provPath = path.join(tmpHome, 'vaults', swapScope, 'provider.json');
    const swappedContent = fs.readFileSync(provPath, 'utf8');
    // Atomically replace provider.json with a brand-new inode (same valid JSON content so ownership check passes, different ino!)
    const tmpNew = `${provPath}.swapped`;
    fs.writeFileSync(tmpNew, swappedContent, { mode: 0o600 });
    fs.renameSync(tmpNew, provPath);
    await assert.rejects(
      () =>
        vaultMod.rollbackVaultScope({
          pluginHome: tmpHome,
          scope: swapScope,
          ownerProfileId: 'p-swap',
          initOpId: swapInit.initOpId,
          generation: swapInit.generation,
          leaseToken: swapInit.leaseToken,
        }),
      (err) => err?.code === 'VAULT_ROLLBACK_IDENTITY_MISMATCH',
    );
    assert.equal(fs.readFileSync(provPath, 'utf8'), swappedContent, 'Swapped file bytes MUST remain byte-for-byte untouched');

    // 5c. Concurrent foreign file inside scope dir -> removes owned files, keeps dir + foreign file untouched!
    const foreignScope = 'g5-foreign';
    const foreignInit = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: foreignScope,
      mode: 'file-encrypted',
      ownerProfileId: 'p-foreign',
      createOnly: true,
      initJournal: { boundBackend: 'cnb', boundRepo: 'acme/foreign', targetBranch: 'main' },
    });
    const foreignFile = path.join(tmpHome, 'vaults', foreignScope, 'user-notes.txt');
    const foreignBytes = Buffer.from('KEEP_MY_FOREIGN_DATA_100%_INTACT\n');
    fs.writeFileSync(foreignFile, foreignBytes, { mode: 0o600 });
    await assert.rejects(
      () =>
        vaultMod.rollbackVaultScope({
          pluginHome: tmpHome,
          scope: foreignScope,
          ownerProfileId: 'p-foreign',
          initOpId: foreignInit.initOpId,
          generation: foreignInit.generation,
          leaseToken: foreignInit.leaseToken,
        }),
      (err) => err?.code === 'VAULT_ROLLBACK_FOREIGN_FILES_PRESENT',
    );
    assert.equal(fs.existsSync(foreignFile), true, 'Foreign file MUST NOT be deleted');
    assert.deepEqual(fs.readFileSync(foreignFile), foreignBytes, 'Foreign file bytes MUST be identical');

    // 5d. Wrong owner / initOpId / generation / leaseToken -> INIT_OWNERSHIP_CONFLICT
    const ownScope = 'g5-own';
    const ownInit = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: ownScope,
      mode: 'file-encrypted',
      ownerProfileId: 'p-owner',
      createOnly: true,
      initJournal: { boundBackend: 'cnb', boundRepo: 'acme/own', targetBranch: 'main' },
    });
    await assert.rejects(
      () => vaultMod.rollbackVaultScope({ pluginHome: tmpHome, scope: ownScope, ownerProfileId: 'wrong-owner', initOpId: ownInit.initOpId, generation: ownInit.generation, leaseToken: ownInit.leaseToken }),
      (err) => err?.code === 'INIT_OWNERSHIP_CONFLICT',
    );
    await assert.rejects(
      () => vaultMod.rollbackVaultScope({ pluginHome: tmpHome, scope: ownScope, ownerProfileId: 'p-owner', initOpId: 'wrong-op', generation: ownInit.generation, leaseToken: ownInit.leaseToken }),
      (err) => err?.code === 'INIT_OWNERSHIP_CONFLICT',
    );

    // 5e. Ready scope refuses automatic rollback (VAULT_ROLLBACK_FORBIDDEN_READY)
    await vaultMod.updateInitJournal({
      pluginHome: tmpHome,
      scope: ownScope,
      initOpId: ownInit.initOpId,
      generation: ownInit.generation,
      leaseToken: ownInit.leaseToken,
      patch: { steps: { secretsSynced: true, bootstrapped: true, kvCommitted: true } },
    });
    await vaultMod.markScopeReady({
      pluginHome: tmpHome,
      scope: ownScope,
      ownerProfileId: 'p-owner',
      initOpId: ownInit.initOpId,
      generation: ownInit.generation,
      leaseToken: ownInit.leaseToken,
      kvInitOpId: ownInit.initOpId,
    });
    await assert.rejects(
      () => vaultMod.rollbackVaultScope({ pluginHome: tmpHome, scope: ownScope, ownerProfileId: 'p-owner', initOpId: ownInit.initOpId, generation: ownInit.generation, leaseToken: ownInit.leaseToken }),
      (err) => err?.code === 'VAULT_ROLLBACK_FORBIDDEN_READY',
    );

    // 5f. local-http scope after externalSecretsWritten=true forbids local descriptor rollback
    const lhServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => lhServer.listen(0, '127.0.0.1', resolve));
    const lhPort = lhServer.address().port;
    const prevLhTok = process.env.CLOUDDIVE_G5_LH_TOK;
    process.env.CLOUDDIVE_G5_LH_TOK = 'lh-tok';
    try {
      const lhInit = await vaultMod.initVaultScope({
        pluginHome: tmpHome,
        scope: 'g5-lh',
        mode: 'local-http',
        endpoint: `http://127.0.0.1:${lhPort}`,
        tokenEnv: 'CLOUDDIVE_G5_LH_TOK',
        ownerProfileId: 'p-lh',
        createOnly: true,
        initialSecrets: { cnb_token: 'ext-tok-1234' },
        initJournal: { boundBackend: 'cnb', boundRepo: 'acme/lh', targetBranch: 'main' },
      });
      await assert.rejects(
        () =>
          vaultMod.rollbackVaultScope({
            pluginHome: tmpHome,
            scope: 'g5-lh',
            ownerProfileId: 'p-lh',
            initOpId: lhInit.initOpId,
            generation: lhInit.generation,
            leaseToken: lhInit.leaseToken,
          }),
        (err) => err?.code === 'VAULT_ROLLBACK_EXTERNAL_WRITTEN',
      );
      assert.equal(fs.existsSync(path.join(tmpHome, 'vaults', 'g5-lh', 'provider.json')), true, 'local-http descriptor must NOT be deleted after external write');
    } finally {
      lhServer.close();
      if (prevLhTok === undefined) delete process.env.CLOUDDIVE_G5_LH_TOK;
      else process.env.CLOUDDIVE_G5_LH_TOK = prevLhTok;
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.6 Group 6: unified branch resolution (master, 0/1/multi, tag/SHA 200 impersonation, ambiguous 404, paginated/bad-body/timeout list), bootstrap allowCreateBranch=false, tokenless isolated init VAULT_TOKEN_REQUIRED, and 4-entry custom baseUrl guard', async () => {
  const sampleYml = 'stages:\n  - script: /opt/clouddive/boot-clouddive.sh\n';
  const sampleDc = JSON.stringify({ name: 'CloudDive', image: 'cnbcool/clouddive:latest' });

  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'p-broken-custom',
      global_ai: { enabled: true, provider: 'custom', baseUrl: '', model: 'my-model', injectOnBoot: true },
      profiles: [{ id: 'p-broken-custom', backend: 'cnb', repo: 'acme/old', branch: 'main', port: '18866' }],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/clear_chat_api_key') {
        return {
          ok: true,
          result: {
            ok: true,
            scope: req.params?.scope || 'default',
            configured: false,
            clearVerified: true,
            clearSeq: req.params?.clearSeq,
            minKeyGen: req.params?.minKeyGen,
          },
        };
      }
      if (req.method === 'vault/inspect_init_scope') return { ok: true, result: { ok: true, scope: req.params.scope, exists: false, initState: '', keys: {} } };
      if (req.method === 'vault/init_scope') throw new Error('MUST NOT create scope on upfront failure!');
      if (req.method === 'cnb/sync_secrets' && req.params?.action === 'inspect') {
        return { ok: true, result: { ok: true, exists: true, hasApiToken: true, matchesLocalGatewayToken: true } };
      }
      return { ok: true, result: { ok: true } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      // 1. Default master on CNB & GitHub
      if (u === 'https://api.cnb.cool/acme/def-master') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'master' }) };
      if (u === 'https://api.cnb.cool/acme/def-master/-/git/branches/master') return { ok: true, status: 200, body: JSON.stringify({ name: 'master' }) };
      if (u.startsWith('https://api.cnb.cool/acme/def-master/-/git/contents/.cnb.yml?ref=master')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(sampleYml).toString('base64') }) };
      }
      if (u === 'https://api.github.com/repos/octo/def-master') return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'master' }) };
      if (u === 'https://api.github.com/repos/octo/def-master/branches/master') return { ok: true, status: 200, body: JSON.stringify({ name: 'master' }) };
      if (u.startsWith('https://api.github.com/repos/octo/def-master/contents/.devcontainer/devcontainer.json?ref=master')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(sampleDc).toString('base64') }) };
      }

      // 2. No default branch: 0 branches, 1 branch, multi branches
      if (u === 'https://api.github.com/repos/octo/empty-0') return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: '' }) };
      if (u === 'https://api.github.com/repos/octo/empty-0/branches?per_page=100') return { ok: true, status: 200, body: JSON.stringify([]) };

      if (u === 'https://api.github.com/repos/octo/one-br') return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: '' }) };
      if (u === 'https://api.github.com/repos/octo/one-br/branches?per_page=100') return { ok: true, status: 200, body: JSON.stringify([{ name: 'develop' }]) };
      if (u === 'https://api.github.com/repos/octo/one-br/branches/develop') return { ok: true, status: 200, body: JSON.stringify({ name: 'develop' }) };
      if (u.startsWith('https://api.github.com/repos/octo/one-br/contents/.devcontainer/devcontainer.json?ref=develop')) {
        return { ok: true, status: 404, body: JSON.stringify({ message: 'Not Found' }) };
      }

      if (u === 'https://api.github.com/repos/octo/multi-br') return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: '' }) };
      if (u === 'https://api.github.com/repos/octo/multi-br/branches?per_page=100') {
        return { ok: true, status: 200, body: JSON.stringify([{ name: 'main' }, { name: 'dev' }]) };
      }

      // 3. Same-name tag impersonating template HTTP 200 (exact branch 404 or mismatched name)
      if (u === 'https://api.github.com/repos/octo/tag-spoof') return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
      if (u === 'https://api.github.com/repos/octo/tag-spoof/branches/v1.0.0') return { ok: true, status: 404, body: JSON.stringify({ message: 'Branch not found' }) };
      if (u === 'https://api.github.com/repos/octo/tag-spoof/branches?per_page=100') return { ok: true, status: 200, body: JSON.stringify([{ name: 'main' }]) };
      if (u.startsWith('https://api.github.com/repos/octo/tag-spoof/contents/.devcontainer/devcontainer.json?ref=v1.0.0')) {
        return { ok: true, status: 200, body: JSON.stringify({ encoding: 'base64', content: Buffer.from(sampleDc).toString('base64') }) };
      }

      // 4. Paginated (Link: rel="next"), bad-body, and timeout branches list -> untrusted!
      if (u === 'https://api.github.com/repos/octo/paged-br') return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: '' }) };
      if (u === 'https://api.github.com/repos/octo/paged-br/branches?per_page=100') {
        return { ok: true, status: 200, headers: { link: '<https://api.github.com/repos/octo/paged-br/branches?page=2>; rel="next"' }, body: JSON.stringify([{ name: 'only-first' }]) };
      }
      if (u === 'https://api.cnb.cool/acme/bad-br') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: '' }) };
      if (u.startsWith('https://api.cnb.cool/acme/bad-br/-/git/branches?')) {
        return { ok: true, status: 200, body: JSON.stringify({ errcode: 500, errmsg: 'internal error' }) };
      }
      if (u === 'https://api.cnb.cool/acme/timeout-br') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: '' }) };
      if (u.startsWith('https://api.cnb.cool/acme/timeout-br/-/git/branches?')) {
        throw new Error('request timed out');
      }

      // 5. Ambiguous 404
      if (u === 'https://api.cnb.cool/acme/ambig-404') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private', default_branch: 'main' }) };
      if (u === 'https://api.cnb.cool/acme/ambig-404/-/git/branches/ghost') return { ok: true, status: 404, body: '{}' };
      if (u.startsWith('https://api.cnb.cool/acme/ambig-404/-/git/branches?')) return { ok: true, status: 200, body: JSON.stringify([{ name: 'main' }]) };

      if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [] }) };
      return { ok: true, status: 404, body: '{}' };
    },
  });

  const ch = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const reqId = `g6-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      ch.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 6a. Default master on CNB & GitHub
  const mCnb = await rpc('ui/inspect_existing_repo', { backend: 'cnb', repo: 'acme/def-master' });
  assert.equal(mCnb.ok, true);
  assert.equal(mCnb.result.branch, 'master');
  assert.equal(mCnb.result.probeState, 'confirmed_clouddive');
  const mGh = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/def-master' });
  assert.equal(mGh.ok, true);
  assert.equal(mGh.result.branch, 'master');
  assert.equal(mGh.result.probeState, 'confirmed_clouddive');

  // 6b. No default branch: 0 / 1 / multi
  const b0 = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/empty-0' });
  assert.equal(b0.result.probeState, 'confirmed_empty');
  assert.equal(b0.result.emptyRepoConfirmed, true);
  const b1 = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/one-br' });
  assert.equal(b1.result.branch, 'develop');
  assert.equal(b1.result.probeState, 'confirmed_empty');
  assert.equal(b1.result.emptyRepoConfirmed, false);
  const bMulti = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/multi-br' });
  assert.equal(bMulti.result.probeState, 'probe_failed');
  assert.equal(bMulti.result.errorCode, 'AMBIGUOUS_BRANCH');

  // 6c. Tag spoofing template HTTP 200 -> rejected as probe_failed!
  const tagSpoof = await rpc('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/tag-spoof', branch: 'v1.0.0' });
  assert.equal(tagSpoof.result.probeState, 'probe_failed');

  // 6d & 6e. Ambiguous 404, paginated, bad-body, timeout -> all probe_failed & emptyRepoConfirmed=false!
  for (const [b, r, br] of [
    ['cnb', 'acme/ambig-404', 'ghost'],
    ['github', 'octo/paged-br', ''],
    ['cnb', 'acme/bad-br', ''],
    ['cnb', 'acme/timeout-br', ''],
  ]) {
    const res = await rpc('ui/inspect_existing_repo', { backend: b, repo: r, ...(br ? { branch: br } : {}) });
    assert.equal(res.result.probeState, 'probe_failed', `${r} must fail probe`);
    assert.equal(res.result.emptyRepoConfirmed, false, `${r} must NOT set emptyRepoConfirmed`);
  }

  // 6f. Branch vanished after preflight -> opCnbBootstrapRepo(allowCreateBranch: false) throws BRANCH_NOT_FOUND_AT_BOOTSTRAP!
  const gitBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v056-g6-git-'));
  try {
    const bareRepo = path.join(gitBase, 'acme', 'vanished.git');
    fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
    execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'pipe' });
    await assert.rejects(
      () =>
        workerMod.handleRpcMethod(
          'cnb/bootstrap_repo',
          {
            repo: 'acme/vanished',
            branch: 'deleted-branch',
            allowCreateBranch: false,
            secretsFileUrl: 'https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml',
            _testGitBaseUrl: `file://${gitBase}`,
          },
          { secrets: { cnb_git_token: 'tok-g6-git' } },
        ),
      (err) => err?.code === 'BRANCH_NOT_FOUND_AT_BOOTSTRAP',
    );
  } finally {
    fs.rmSync(gitBase, { recursive: true, force: true });
  }

  // 6g. Tokenless isolated init without existing bound scope -> upfront VAULT_TOKEN_REQUIRED (0 scope created!)
  const noTokInit = await rpc('ui/init_repo', {
    backend: 'cnb',
    owner: 'acme',
    repoName: 'new-iso',
    profileId: 'iso-no-tok',
    vaultMode: 'isolated',
    vaultScope: 'iso-no-tok',
  });
  assert.equal(noTokInit.ok, false);
  assert.equal(noTokInit.errorCode, 'VAULT_TOKEN_REQUIRED');

  // 6h. All 4 entry points reject invalid merged custom baseUrl (0 side effects), while clearApiKey stays usable!
  const badAttach = await rpc('ui/attach_existing_repo', {
    backend: 'cnb',
    repo: 'acme/def-master',
    profileId: 'bad-att',
    aiOverride: { mode: 'isolated-custom', provider: 'custom', baseUrl: 'https://bad.example/v1?x=1' },
  });
  assert.equal(badAttach.ok, false);
  assert.equal(badAttach.errorCode, 'INVALID_AI_BASE_URL');

  const badInit = await rpc('ui/init_repo', {
    backend: 'cnb',
    owner: 'acme',
    repoName: 'bad-custom-init',
    profileId: 'bad-init',
    vaultMode: 'isolated',
    vaultScope: 'bad-init-scope',
    vaultPlatformToken: 'tok-ok',
    aiOverride: { mode: 'isolated-custom', provider: 'custom', baseUrl: '' },
  });
  assert.equal(badInit.ok, false);
  assert.equal(badInit.errorCode, 'CUSTOM_BASE_URL_REQUIRED');

  const badPref = await rpc('ui/update_preferences', {
    global_ai: { model: 'changed-model-still-missing-custom-baseurl' },
  });
  assert.equal(badPref.ok, false);
  assert.equal(badPref.errorCode, 'CUSTOM_BASE_URL_REQUIRED');

  const badSaveAi = await rpc('ui/save_ai_config', {
    global_ai: { model: 'changed-model-2' },
  });
  assert.equal(badSaveAi.ok, false);
  assert.equal(badSaveAi.errorCode, 'CUSTOM_BASE_URL_REQUIRED');

  // Clearing key STILL succeeds even when merged config has broken/empty custom baseUrl!
  const clearWorks = await rpc('ui/save_ai_config', { clearApiKey: true });
  assert.equal(clearWorks.ok, true);
});

test('v0.5.6 Group 7 (GPT Fix 2): resumable init journal across all 4 crash points, fixed first-sync order, active-actor lease blocks concurrent B mid-sync & mid-KV, ESRCH dead-PID resume keeps archive key, changed secretsFile refused, idempotent mark-ready-only, and GitHub retryable_sync_failed vs manual_sync_required', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v056-g7-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // State of mocked remote CNB repo & secrets
    let remoteRunnerExists = false;
    let remoteSecretsExists = false;
    let remoteSyncedApiToken = '';
    let remoteSyncedArchiveKey = '';
    let remoteSecretsFile = '';
    const callSeq = [];

    let failAt = ''; // 'after-repo' | 'mid-sync' | 'before-bootstrap' | 'mark-ready'
    let pauseInSync = false;
    let pauseInKv = false;
    let releasePause = null;
    let enteredPauseResolve = null;
    const makePauseSignal = () => {
      let resFn;
      const p = new Promise((r) => { resFn = r; });
      return { p, resFn };
    };

    let sharedKv = { default_backend: 'cnb', profiles: [] };

    const buildHarness = () =>
      createBrainHarness({
        kvInitial: sharedKv,
        kvFetchOverride: async (init) => {
          if (init.method === 'PUT' && pauseInKv) {
            pauseInKv = false;
            enteredPauseResolve?.();
            await new Promise((r) => { releasePause = r; });
          }
          return null;
        },
        nodeHandler: async (req) => {
          callSeq.push(req.method);
          if (req.method === 'vault/mark_scope_ready' && failAt === 'mark-ready') {
            failAt = '';
            return { ok: false, errorCode: 'MARK_READY_DROPPED', message: 'Simulated lost mark_scope_ready receipt' };
          }
          if (req.method.startsWith('vault/') && req.method !== 'vault/proxy_fetch') {
            try {
              const res = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
              return { ok: true, result: res };
            } catch (err) {
              return { ok: false, errorCode: err?.code || 'ERROR', message: err.message };
            }
          }
          if (req.method === 'vault/proxy_fetch') {
            const u = String(req.params.url || '');
            const m = String(req.params.method || 'GET').toUpperCase();
            if (u === 'https://api.cnb.cool/org7/desk7' && m === 'GET') {
              return remoteRunnerExists
                ? { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ id: 'repo-777', visibility_level: 'Private', default_branch: 'main' }) } }
                : { ok: true, result: { ok: true, status: 404, body: '{}' } };
            }
            if (u === 'https://api.cnb.cool/org7/desk7/-/git/branches/main') {
              return { ok: true, result: { ok: true, status: 404, body: '{}' } };
            }
            if (u.startsWith('https://api.cnb.cool/org7/desk7/-/git/branches?')) {
              return { ok: true, result: { ok: true, status: 200, body: JSON.stringify([]) } };
            }
            if (u === 'https://api.cnb.cool/org7/secrets' && m === 'GET') {
              return remoteSecretsExists
                ? { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ id: 'sec-777', visibility_level: 'Private', default_branch: 'main' }) } }
                : { ok: true, result: { ok: true, status: 404, body: '{}' } };
            }
            if (u === 'https://api.cnb.cool/org7/-/repos' && m === 'POST') {
              const body = JSON.parse(req.params.body || '{}');
              if (body.name === 'desk7') {
                remoteRunnerExists = true;
                if (failAt === 'after-repo') {
                  failAt = '';
                  return { ok: true, result: { ok: true, status: 201, body: JSON.stringify({ id: 'repo-777', path: 'org7/desk7', visibility_level: 'Private', default_branch: 'main' }) } };
                }
                return { ok: true, result: { ok: true, status: 201, body: JSON.stringify({ id: 'repo-777', path: 'org7/desk7', visibility_level: 'Private', default_branch: 'main' }) } };
              }
              if (body.name === 'secrets') {
                if (failAt === 'after-repo-abort') {
                  failAt = '';
                  return { ok: true, result: { ok: true, status: 503, body: JSON.stringify({ message: 'secrets repo create 503' }) } };
                }
                remoteSecretsExists = true;
                return { ok: true, result: { ok: true, status: 201, body: JSON.stringify({ id: 'sec-777', path: 'org7/secrets', visibility_level: 'Private', default_branch: 'main' }) } };
              }
            }
            return { ok: true, result: { ok: true, status: 200, body: '{}' } };
          }
          if (req.method === 'cnb/inspect_remote_secrets') {
            const prov = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: req.params.vaultScope });
            const localApi = await prov.getSecret('clouddive_api_token');
            const localArc = await prov.getSecret('archive_key').catch(() => '');
            return {
              ok: true,
              result: {
                ok: true,
                exists: Boolean(remoteSyncedApiToken),
                hasApiToken: Boolean(remoteSyncedApiToken),
                hasArchiveKey: Boolean(remoteSyncedArchiveKey),
                matchesLocalGatewayToken: Boolean(remoteSyncedApiToken && localApi === remoteSyncedApiToken),
                matchesLocalArchiveKey: Boolean(remoteSyncedArchiveKey && localArc === remoteSyncedArchiveKey),
                repoAllowed: true,
              },
            };
          }
          if (req.method === 'cnb/sync_secrets') {
            // Verify GPT Fix 2: autoGenerateSecrets MUST be false AND local keys MUST already exist & be readable!
            assert.equal(req.params.autoGenerateSecrets, false, 'Fixed first-sync order MUST pass autoGenerateSecrets: false');
            const prov = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: req.params.vaultScope });
            const localApi = await prov.getSecret('clouddive_api_token');
            const localArc = await prov.getSecret('archive_key');
            assert.ok(localApi && localApi.length >= 16, 'Local clouddive_api_token MUST be prepared BEFORE sync_secrets');
            assert.ok(localArc && localArc.length >= 16, 'Local archive_key MUST be prepared BEFORE sync_secrets for newly created repo');
            if (pauseInSync) {
              pauseInSync = false;
              enteredPauseResolve?.();
              await new Promise((r) => { releasePause = r; });
            }
            if (failAt === 'mid-sync') {
              failAt = '';
              return { ok: false, errorCode: 'CNB_SYNC_503', message: 'Simulated 503 during cnb/sync_secrets' };
            }
            remoteSyncedApiToken = localApi;
            remoteSyncedArchiveKey = req.params.apiTokenOnly ? '' : localArc;
            remoteSecretsFile = req.params.secretsFile;
            return { ok: true, result: { ok: true, synced: true, touchedArchiveKey: !req.params.apiTokenOnly } };
          }
          if (req.method === 'cnb/bootstrap_repo') {
            assert.equal(req.params.allowCreateBranch, true, 'Newly created repo MUST pass allowCreateBranch: true across resumes');
            if (failAt === 'before-bootstrap') {
              failAt = '';
              return { ok: false, errorCode: 'BOOTSTRAP_503', message: 'Simulated 503 during bootstrap' };
            }
            return { ok: true, result: { ok: true, written: ['.cnb.yml'] } };
          }
          return { ok: true, result: { ok: true } };
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

    const mkRpc = (h) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      return (method, params) =>
        new Promise((resolve) => {
          const reqId = `g7-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const prev = ch.onmessage;
          ch.onmessage = (ev) => {
            if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
            else if (prev) prev(ev);
          };
          ch.postMessage({ type: 'rpc-call', reqId, method, params });
        });
    };

    const baseParams = {
      backend: 'cnb',
      owner: 'org7',
      repoName: 'desk7',
      profileId: 'iso-g7',
      vaultMode: 'isolated',
      vaultScope: 'iso-g7',
      vaultPlatformToken: 'cnb-tok-g7-999',
      secretsFile: 'clouddive-iso-g7.yml',
    };

    // Crash point 1: runner repo created, then secrets repo creation fails -> local scope rolled back cleanly OR if secrets prepared, journal survives!
    // Let's test after runner repo created + prepare_init_secrets ran + sync_secrets fails 503!
    const hA = buildHarness();
    const rpcA = mkRpc(hA);
    failAt = 'mid-sync';
    const r1 = await rpcA('ui/init_repo', baseParams);
    assert.equal(r1.ok, false);
    assert.equal(remoteRunnerExists, true);
    // Verify fixed order: prepare_init_secrets ran BEFORE cnb/sync_secrets!
    assert.ok(callSeq.indexOf('vault/prepare_init_secrets') < callSeq.indexOf('cnb/sync_secrets'));
    const provAfter1 = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'iso-g7' });
    const preparedApi1 = await provAfter1.getSecret('clouddive_api_token');
    const preparedArc1 = await provAfter1.getSecret('archive_key');
    assert.ok(preparedApi1 && preparedArc1);

    // Changed secretsFile on resume MUST be rejected with INIT_RESUME_MISMATCH!
    const mismatchRes = await rpcA('ui/init_repo', { ...baseParams, secretsFile: 'different-file.yml' });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.errorCode, 'INIT_RESUME_MISMATCH');

    // Crash point 2 + Active-Actor Lease Test (mid-sync): pause Actor A in cnb/sync_secrets, launch Actor B (both in-process AND separate harness checking disk lease) -> B MUST be rejected with VAULT_INIT_IN_PROGRESS!
    callSeq.length = 0;
    const syncSig = makePauseSignal();
    enteredPauseResolve = syncSig.resFn;
    pauseInSync = true;
    failAt = 'before-bootstrap';
    const actorAPromise = rpcA('ui/init_repo', baseParams);
    await syncSig.p;

    // Actor B (same process): blocked by activeInitOps -> VAULT_INIT_IN_PROGRESS
    const actorBSameProc = await rpcA('ui/init_repo', baseParams);
    assert.equal(actorBSameProc.ok, false);
    assert.equal(actorBSameProc.errorCode, 'VAULT_INIT_IN_PROGRESS');

    // Actor B2 (separate VM harness reading same disk .init-lease.json with live ownerPid): ALSO blocked -> VAULT_INIT_IN_PROGRESS!
    const hB2 = buildHarness();
    const rpcB2 = mkRpc(hB2);
    const actorB2DiskLease = await rpcB2('ui/init_repo', baseParams);
    assert.equal(actorB2DiskLease.ok, false);
    assert.equal(actorB2DiskLease.errorCode, 'VAULT_INIT_IN_PROGRESS');

    // Release Actor A -> sync completes (keeping exact prepared keys & archive key!), then fails at bootstrap
    releasePause();
    const actorARes = await actorAPromise;
    assert.equal(actorARes.ok, false);
    assert.equal(remoteSyncedApiToken, preparedApi1, 'Resume MUST NOT rotate locally prepared gateway token');
    assert.equal(remoteSyncedArchiveKey, preparedArc1, 'Resume MUST NOT drop CLOUDDIVE_ARCHIVE_KEY even though runner repo now exists!');

    // Crash point 3: Simulate dead PID (ESRCH) in .init-lease.json, then resume -> skips sync_secrets, runs bootstrap, pauses in KV commit while B tries to take over, then drops mark_scope_ready receipt!
    const leaseFile = path.join(tmpHome, 'vaults', '.locks', 'iso-g7.init-lease.json');
    const provDocRaw = JSON.parse(fs.readFileSync(path.join(tmpHome, 'vaults', 'iso-g7', 'provider.json'), 'utf8'));
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        scope: 'iso-g7',
        initOpId: provDocRaw.initOpId,
        generation: provDocRaw.generation,
        ownerPid: 999999, // Dead PID (ESRCH)
        leaseToken: 'stale-dead-pid-token',
        acquiredAt: Date.now() - 1000,
      }),
      { mode: 0o600 },
    );

    callSeq.length = 0;
    const kvSig = makePauseSignal();
    enteredPauseResolve = kvSig.resFn;
    pauseInKv = true;
    failAt = 'mark-ready';
    const hC = buildHarness();
    const rpcC = mkRpc(hC);
    const actorCPromise = rpcC('ui/init_repo', baseParams);
    await kvSig.p;

    // Actor B3 tries to take over mid-KV commit -> REJECTED with VAULT_INIT_IN_PROGRESS!
    const hB3 = buildHarness();
    const rpcB3 = mkRpc(hB3);
    const actorB3 = await rpcB3('ui/init_repo', baseParams);
    assert.equal(actorB3.ok, false);
    assert.equal(actorB3.errorCode, 'VAULT_INIT_IN_PROGRESS');

    releasePause();
    const actorCRes = await actorCPromise;
    assert.equal(actorCRes.ok, false);
    assert.equal(actorCRes.errorCode, 'MARK_READY_DROPPED');
    assert.equal(callSeq.includes('cnb/sync_secrets'), false, 'Resume after secretsSynced MUST NOT re-push secrets');
    sharedKv = structuredClone(hC.getKv());
    assert.ok(sharedKv.profiles.some((p) => p.id === 'iso-g7' && p.initOpId === provDocRaw.initOpId));

    // Crash point 4: Idempotent retry after KV committed + mark_scope_ready lost -> runs ONLY mark_scope_ready (0 secret pushes, 0 bootstrap)!
    callSeq.length = 0;
    const hD = buildHarness();
    const rpcD = mkRpc(hD);
    const idempRes = await rpcD('ui/init_repo', baseParams);
    assert.equal(idempRes.ok, true);
    assert.equal(idempRes.result.resumedMarkReadyOnly, true);
    assert.equal(callSeq.includes('cnb/sync_secrets'), false);
    assert.equal(callSeq.includes('cnb/bootstrap_repo'), false);
    const finalDoc = JSON.parse(fs.readFileSync(path.join(tmpHome, 'vaults', 'iso-g7', 'provider.json'), 'utf8'));
    assert.equal(finalDoc.initState, 'ready');

    // 7e. GitHub opGithubSyncSecrets: split manual_sync_required (missing gh) vs retryable_sync_failed (ok:false + per-item results)
    const ghManual = await workerMod.opGithubSyncSecrets(
      { repo: 'octo/gh-split', apiTokenOnly: false, allowArchiveKeyWrite: true, _testGhBin: '__NONE__' },
      { gateway_sync_token: 'gw-tok-1234567890abcdef', archive_key: 'arc-key-1234567890abcdef' },
    );
    assert.equal(ghManual.ok, true);
    assert.equal(ghManual.status, 'manual_sync_required');
    assert.equal(ghManual.needsManualSecrets, true);

    // Mock gh script where 1st secret succeeds and 2nd secret fails -> MUST return ok: false + status: 'retryable_sync_failed' + per-item results!
    const fakeGh = path.join(tmpHome, 'fake-gh.js');
    fs.writeFileSync(
      fakeGh,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('CLOUDDIVE_ARCHIVE_KEY')) {
  process.stderr.write('HTTP 503 setting archive key');
  process.exit(1);
}
process.exit(0);
`,
      { mode: 0o700 },
    );
    const ghPartialFail = await workerMod.opGithubSyncSecrets(
      { repo: 'octo/gh-split', apiTokenOnly: false, allowArchiveKeyWrite: true, _testGhBin: fakeGh },
      { gateway_sync_token: 'gw-tok-1234567890abcdef', archive_key: 'arc-key-1234567890abcdef' },
    );
    assert.equal(ghPartialFail.ok, false, 'Any secret write failure MUST return ok: false (NEVER ok: true, synced: false!)');
    assert.equal(ghPartialFail.status, 'retryable_sync_failed');
    assert.equal(Array.isArray(ghPartialFail.results), true);
    assert.equal(ghPartialFail.results.length, 2);
    assert.equal(ghPartialFail.results[0].synced, true);
    assert.equal(ghPartialFail.results[1].synced, false);
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.6 Group 8: Worker auto-start identity matrix (main/global/ghostId/NO_AUTOSTART) with real spawned Node processes and open stdin', async () => {
  const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');

  const probeWorkerProcess = ({ asMain, withGlobalCindyNode, ghostId, noAutostart }) =>
    new Promise((resolve, reject) => {
      const env = { ...process.env };
      delete env.CINDY_GHOST_ID;
      delete env.CLOUDDIVE_WORKER_NO_AUTOSTART;
      if (ghostId !== undefined) env.CINDY_GHOST_ID = ghostId;
      if (noAutostart) env.CLOUDDIVE_WORKER_NO_AUTOSTART = '1';

      const args = asMain
        ? [workerPath]
        : [
            '-e',
            `${withGlobalCindyNode ? 'globalThis.__CINDY_NODE__ = {}; ' : ''}require(${JSON.stringify(workerPath)});`,
          ];

      const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
      let stdout = '';
      let exitedEarly = false;
      const replies = [];
      let settled = false;

      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch {}
        resolve(res);
      };

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const lines = stdout.split('\n');
        stdout = lines.pop() || '';
        for (const line of lines) {
          if (line.trim()) {
            try {
              replies.push(JSON.parse(line));
            } catch {}
          }
        }
        if (replies.length >= 1) {
          // Give brief window to verify strictly 1 response (no duplicate listener!)
          setTimeout(() => finish({ started: true, replies, exitedEarly }), 80);
        }
      });

      child.on('exit', () => {
        exitedEarly = true;
        finish({ started: replies.length > 0, replies, exitedEarly });
      });
      child.on('error', reject);

      // Keep stdin OPEN and write 1 health/ping request
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'health/ping', params: {} })}\n`);
      } catch {}

      const timer = setTimeout(() => {
        finish({ started: replies.length > 0, replies, exitedEarly });
      }, 1500);
    });

  const matrix = [
    { name: 'main + empty ghostId', asMain: true, withGlobalCindyNode: false, ghostId: '', noAutostart: false, expectStart: true },
    { name: 'main + clouddive', asMain: true, withGlobalCindyNode: false, ghostId: 'clouddive', noAutostart: false, expectStart: true },
    { name: 'main + local:clouddive', asMain: true, withGlobalCindyNode: false, ghostId: 'local:clouddive', noAutostart: false, expectStart: true },
    { name: 'main + _root__host (veto overrides main!)', asMain: true, withGlobalCindyNode: false, ghostId: '_root__cindy-antigravity-acp', noAutostart: false, expectStart: false },
    { name: 'main + other-plugin (veto overrides main!)', asMain: true, withGlobalCindyNode: false, ghostId: 'other-plugin', noAutostart: false, expectStart: false },
    { name: 'main + NO_AUTOSTART=1 (veto overrides main!)', asMain: true, withGlobalCindyNode: false, ghostId: 'clouddive', noAutostart: true, expectStart: false },
    { name: 'require + __CINDY_NODE__ + local:clouddive', asMain: false, withGlobalCindyNode: true, ghostId: 'local:clouddive', noAutostart: false, expectStart: true },
    { name: 'require + __CINDY_NODE__ + _root__x (veto overrides __CINDY_NODE__!)', asMain: false, withGlobalCindyNode: true, ghostId: '_root__x', noAutostart: false, expectStart: false },
    { name: 'require + __CINDY_NODE__ + other-plugin (veto overrides __CINDY_NODE__!)', asMain: false, withGlobalCindyNode: true, ghostId: 'other-plugin', noAutostart: false, expectStart: false },
    { name: 'require + __CINDY_NODE__ + NO_AUTOSTART=1', asMain: false, withGlobalCindyNode: true, ghostId: 'clouddive', noAutostart: true, expectStart: false },
    { name: 'plain require without global/env', asMain: false, withGlobalCindyNode: false, ghostId: '', noAutostart: false, expectStart: false },
  ];

  const results = await Promise.all(matrix.map(async (tc) => ({ tc, res: await probeWorkerProcess(tc) })));
  for (const { tc, res } of results) {
    assert.equal(res.started, tc.expectStart, `Matrix case '${tc.name}' expected started=${tc.expectStart}, got ${res.started}`);
    if (tc.expectStart) {
      assert.equal(res.replies.length, 1, `Matrix case '${tc.name}' must have strictly 1 stdio listener`);
      assert.equal(res.replies[0].result?.ok, true);
    } else {
      assert.equal(res.replies.length, 0, `Matrix case '${tc.name}' must have 0 stdio listeners`);
    }
  }
});

test('v0.5.6 Group 9: schema allowSkippedSave & bilingual clouddive_browser alignment, non-default inherit vs isolated screenshot deposit, 3-UI Save sn pass-through, GitHub opDown pending clear, and ui/save_ai_config errorCode propagation', async () => {
  // 9a. ghost.json schema & bilingual locales alignment
  const manifest = readJson('ghost.json');
  const zhLoc = readJson('locales/zh-CN.json');
  const enLoc = readJson('locales/en.json');
  const manageTool = manifest.tools.find((x) => x.name === 'clouddive_manage');
  const browserTool = manifest.tools.find((x) => x.name === 'clouddive_browser');
  assert.deepEqual(manageTool.parameters.properties.allowSkippedSave?.type, 'boolean');
  assert.strictEqual(manageTool.parameters.properties.allowSkippedSave?.default, false);
  assert.match(browserTool.description, /全局继承.*非默认|非隔离 Vault/);
  assert.match(browserTool.description, /隔离 Vault.*跳过/);
  assert.match(zhLoc.tools.clouddive_browser.description, /全局继承.*隔离 Vault/);
  assert.match(enLoc.tools.clouddive_browser.description, /globally-inherited.*isolated Vault/i);
  assert.match(zhLoc.tools.clouddive_manage.description, /allowSkippedSave/);
  assert.match(enLoc.tools.clouddive_manage.description, /allowSkippedSave/);

  // 9b. opDown allowSkippedSave=false blocks skipped, allowSkippedSave=true allows skipped ONLY and STILL blocks real save failure!
  //     AND GitHub opDown destroy success symmetrically clears pending_ai_revocations!
  let saveOutcome = 'skipped'; // 'skipped' | 'fail'
  let ghDeleteCalls = 0;
  const mediaCalls = [];
  const harness = createBrainHarness({
    kvInitial: {
      default_backend: 'github',
      defaultProfileId: 'gh-main',
      pending_ai_revocations: {
        'gh-main': { gen: 2, scope: 'all', allInstances: false, targetSns: ['cs-1'], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'hybrid-off', updatedAt: Date.now() },
      },
      profiles: [
        { id: 'gh-main', backend: 'github', repo: 'octo/gh-main', branch: 'main', port: '18866', vaultMode: 'inherit', vaultScope: 'default' },
        { id: 'cnb-nondefault-inherit', backend: 'cnb', repo: 'acme/nd-inh', branch: 'main', port: '18866', vaultMode: 'inherit', vaultScope: 'default' },
        { id: 'cnb-isolated', backend: 'cnb', repo: 'acme/iso', branch: 'main', port: '18866', vaultMode: 'isolated', vaultScope: 'iso-s9' },
      ],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/proxy_fetch') {
        const u = String(req.params.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-iso', slug: 'acme/iso', branch: 'main', status: 'running', business_id: 'biz-iso' }] }) } };
        }
        if (u.endsWith('/browser')) {
          return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true, result: { screenshot: '/tmp/iso.png' } }) } };
        }
      }
      return { ok: true, result: { ok: true } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (req.as === 'media') {
        mediaCalls.push(u);
        return { ok: true, media: { url: 'cindy-media://deposited-shot' } };
      }
      if (u.startsWith('https://api.github.com/repos/octo/gh-main/codespaces')) {
        return { ok: true, status: 200, body: JSON.stringify({ codespaces: [{ name: 'cs-1', state: 'Available', git_status: { ref: 'main' } }] }) };
      }
      if (u === 'https://cs-1-18866.app.github.dev/save') {
        if (saveOutcome === 'skipped') return { ok: true, status: 200, body: JSON.stringify({ ok: true, skipped: true, reason: 'no-changes' }) };
        return { ok: false, status: 500, body: JSON.stringify({ ok: false, error: 'archive upload failed' }) };
      }
      if (u === 'https://api.github.com/user/codespaces/cs-1' && req.method === 'DELETE') {
        ghDeleteCalls += 1;
        return { ok: true, status: 204, body: '' };
      }
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-nd', slug: 'acme/nd-inh', branch: 'main', status: 'running', business_id: 'biz-nd' }] }) };
      }
      if (u === 'https://biz-nd-18866.cnb.run/browser') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, result: { screenshot: '/tmp/nd.png' } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  // Real save failure STILL blocked even when allowSkippedSave: true!
  saveOutcome = 'fail';
  const realFailDown = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'gh-main', allowSkippedSave: true });
  assert.equal(realFailDown.resMsg.ok, false);
  assert.equal(realFailDown.resMsg.errorCode, 'SAVE_REQUIRED_BEFORE_DOWN');
  assert.equal(ghDeleteCalls, 0);

  // Skipped save blocked by default (allowSkippedSave: false)
  saveOutcome = 'skipped';
  const skipBlocked = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'gh-main' });
  assert.equal(skipBlocked.resMsg.ok, false);
  assert.equal(skipBlocked.resMsg.errorCode, 'SAVE_SKIPPED_BEFORE_DOWN');
  assert.equal(ghDeleteCalls, 0);

  // Skipped save allowed when allowSkippedSave: true -> destroys cs-1 AND clears GitHub pending_ai_revocations!
  const skipAllowed = await harness.callTool('clouddive_manage', { operation: 'down', profile: 'gh-main', allowSkippedSave: true });
  assert.equal(skipAllowed.resMsg.ok, true);
  assert.equal(ghDeleteCalls, 1);
  assert.equal(harness.getKv().pending_ai_revocations?.['gh-main'], undefined, 'GitHub opDown destroy MUST symmetrically clear pending_ai_revocations');

  // 9c. Non-default globally-inherited profile auto-deposits screenshot; isolated profile skips host auto-deposit!
  mediaCalls.length = 0;
  const ndShot = await harness.callTool('clouddive_browser', { profile: 'cnb-nondefault-inherit', action: 'screenshot' });
  assert.equal(ndShot.resMsg.ok, true);
  assert.deepEqual([...ndShot.resMsg.result.xdt_image_urls], ['cindy-media://deposited-shot']);
  assert.equal(mediaCalls.length, 1);

  mediaCalls.length = 0;
  const isoShot = await harness.callTool('clouddive_browser', { profile: 'cnb-isolated', action: 'screenshot' });
  assert.equal(isoShot.resMsg.ok, true);
  assert.equal(isoShot.resMsg.result.xdt_image_urls, undefined);
  assert.equal(mediaCalls.length, 0);

  // 9d. All 3 UI Save buttons pass sn symmetrically with Down buttons
  const panelJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/panel.js'), 'utf8');
  const wsJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/workspace.js'), 'utf8');
  const qbHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/quick-browser.html'), 'utf8');
  assert.match(panelJs, /rpcCall\('ui\/save',\s*\{\s*profile:\s*prof\.id,\s*\.\.\.\(activeWs\?\.sn \? \{ sn: activeWs\.sn \} : \{\}\)\s*\}/);
  assert.match(wsJs, /rpcCall\('ui\/save',\s*\{\s*profile:\s*item\.id,\s*\.\.\.\(ws\?\.sn \? \{ sn: ws\.sn \} : \{\}\)\s*\}/);
  assert.match(qbHtml, /action:\s*'save',\s*profile:\s*selectedProfileId,\s*\.\.\.\(activeWorkspaceSn \? \{ sn: activeWorkspaceSn \} : \{\}\)/);

  // 9e. ui/save_ai_config propagates exact errorCode & ui/shared.js attaches err.code!
  const ch = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const badRes = await new Promise((resolve) => {
    const reqId = 'g9-errcode';
    ch.onmessage = (ev) => {
      if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
    };
    ch.postMessage({ type: 'rpc-call', reqId, method: 'ui/save_ai_config', params: { global_ai: { enabled: true, provider: 'custom', baseUrl: 'https://bad?x=1' } } });
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.errorCode, 'INVALID_AI_BASE_URL');

  const sharedJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/shared.js'), 'utf8');
  assert.match(sharedJs, /if \(data\.errorCode\) err\.code = data\.errorCode;/);
});

test('v0.5.7 Group 1 (P0-1 + Supplement 1): paused opUp sees cloud switch -> 0 hybrid reopen/0 push, explicitHybridEnable re-enables, syncAi-only revokes+re-reads KV without POST /runtime/mode, and push_chat_config enforces exact version receipt', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g1-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // 1a & 1b: Stale opUp paused BEFORE GET /runtime/mode while another admin switches container to cloud (epoch=2)
    let containerMode = {
      hostMode: 'hybrid',
      embeddedChat: 'hidden',
      compactBar: true,
      chatPersistPolicy: 'memory-only',
      scopedHostKeyFence: true,
      monotonicRevokeWatermarks: true,
      modeBootId: 'boot-g1-aaa',
      modeEpoch: 1,
    };
    let pauseFirstGetMode = true;
    let enteredGetModeResolve = null;
    let releaseGetMode = null;
    const enteredGetMode = new Promise((r) => { enteredGetModeResolve = r; });

    let postRuntimeModeCalls = 0;
    let postRuntimeModeHybridCalls = 0;
    let pushChatConfigCalls = 0;

    const h1 = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-g1',
        hybrid_mode_enabled: true,
        hybrid_intent_gen: 1,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-g1', label: 'G1', backend: 'cnb', repo: 'acme/g1', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') {
          return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 1 } };
        }
        if (req.method === 'vault/push_chat_config') {
          pushChatConfigCalls += 1;
          return { ok: true, result: { ok: true, provider: 'deepseek', model: 'deepseek-chat', keyGen: 1 } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [{ sn: 'sn-g1', slug: 'acme/g1', branch: 'main', status: 'running', business_id: 'biz-g1' }],
              total: 1,
              has_more: false,
            }),
          };
        }
        if (u === 'https://api.cnb.cool/acme/g1') {
          return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        }
        if (u === 'https://biz-g1-18866.cnb.run/health') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        }
        if (u === 'https://biz-g1-18866.cnb.run/status') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true }) };
        }
        if (u === 'https://biz-g1-18866.cnb.run/viewer-ticket') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-g1', viewerPath: '/viewer?ticket=tk-g1' }) };
        }
        if (u === 'https://biz-g1-18866.cnb.run/runtime/mode' && (!req.method || req.method === 'GET')) {
          if (pauseFirstGetMode) {
            pauseFirstGetMode = false;
            enteredGetModeResolve?.();
            await new Promise((r) => { releaseGetMode = r; });
          }
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...containerMode } }) };
        }
        if (u === 'https://biz-g1-18866.cnb.run/runtime/mode' && req.method === 'POST') {
          postRuntimeModeCalls += 1;
          const body = JSON.parse(String(req.body || '{}'));
          assert.equal(typeof body.expectedBootId, 'string', 'ALL POST /runtime/mode MUST include expectedBootId');
          assert.equal(Number.isSafeInteger(body.expectedModeEpoch), true, 'ALL POST /runtime/mode MUST include expectedModeEpoch');
          if (body.expectedBootId !== containerMode.modeBootId || body.expectedModeEpoch !== containerMode.modeEpoch) {
            return {
              ok: false,
              status: 409,
              body: JSON.stringify({ ok: false, code: 'MODE_EPOCH_CONFLICT', runtimeMode: { ...containerMode } }),
            };
          }
          if (body.hostMode === 'hybrid') postRuntimeModeHybridCalls += 1;
          containerMode = {
            ...containerMode,
            hostMode: body.hostMode,
            chatPersistPolicy: body.chatPersistPolicy || (body.hostMode === 'hybrid' ? 'memory-only' : 'default'),
            modeEpoch: containerMode.modeEpoch + 1,
          };
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...containerMode } }) };
        }
        if (u === 'https://biz-g1-18866.cnb.run/chat/config' && req.method === 'POST') {
          containerMode = { ...containerMode, modeEpoch: containerMode.modeEpoch + 1 };
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              cleared: true, watermarkRecorded: true,
              modeBootId: containerMode.modeBootId,
              modeEpoch: containerMode.modeEpoch,
              runtimeMode: { ...containerMode },
              persistence: { mode: 'memory', persisted: false },
            }),
          };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });

    // Launch old opUp -> pauses right before GET /runtime/mode
    const staleUpPromise = h1.callTool('clouddive_up', { profile: 'p-g1', open: false });
    await enteredGetMode;

    // Meanwhile, another management endpoint switches container to cloud (hostMode='cloud', modeEpoch=2)
    containerMode = {
      ...containerMode,
      hostMode: 'cloud',
      chatPersistPolicy: 'default',
      modeEpoch: 2,
    };
    releaseGetMode();

    const staleUpRes = await staleUpPromise;
    assert.equal(staleUpRes.resMsg.ok, true);
    assert.equal(postRuntimeModeCalls, 0, 'Stale opUp MUST make 0 POST /runtime/mode calls after another admin switched to cloud');
    assert.equal(postRuntimeModeHybridCalls, 0, 'Stale opUp MUST NOT reopen hybrid');
    assert.equal(pushChatConfigCalls, 0, 'Stale opUp MUST push 0 AI keys');
    assert.equal(staleUpRes.resMsg.result.runtimeModeSynced, false);
    assert.equal(staleUpRes.resMsg.result.runtimeModeCode, 'MODE_ALREADY_SWITCHED_TO_CLOUD');
    assert.equal(staleUpRes.resMsg.result.aiConfigInjected, false);
    assert.equal(staleUpRes.resMsg.result.aiInjectErrorCode, 'MODE_ALREADY_SWITCHED_TO_CLOUD');

    // Explicit user re-enable (explicitHybridEnable: true) CAN switch cloud(epoch=2) -> hybrid(epoch=3) and inject!
    const rpcH1 = (method, params) =>
      new Promise((resolve) => {
        const ch = new h1.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g1-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    const explicitReopen = await rpcH1('ui/sync_hybrid_and_ai', {
      profile: 'p-g1',
      syncMode: true,
      syncAi: true,
      explicitHybridEnable: true,
    });
    assert.equal(explicitReopen.ok, true);
    assert.equal(postRuntimeModeHybridCalls, 1, 'Explicit hybrid re-enable MUST carry expectedBootId+expectedModeEpoch and succeed');
    assert.equal(pushChatConfigCalls, 1);
    assert.equal(containerMode.hostMode, 'hybrid');
    assert.equal(containerMode.modeEpoch, 3);

    // 1c: syncAi-only (syncMode: false) with active pending revocation + post-revocation KV flipped to cloud!
    let syncAiPostModeCalls = 0;
    let syncAiPushCalls = 0;
    let syncAiRevokeCalls = 0;
    let h1cKvRef = null;
    const h1c = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-syncai',
        hybrid_mode_enabled: true,
        hybrid_intent_gen: 1,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-syncai': { gen: 1, scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', updatedAt: Date.now() },
        },
        profiles: [{ id: 'p-syncai', label: 'SyncAI', backend: 'cnb', repo: 'acme/syncai', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') {
          return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 1 } };
        }
        if (req.method === 'vault/push_chat_config') {
          syncAiPushCalls += 1;
          return { ok: true, result: { ok: true } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [{ sn: 'sn-sa', slug: 'acme/syncai', branch: 'main', status: 'running', business_id: 'biz-sa' }],
              total: 1,
              has_more: false,
            }),
          };
        }
        if (u === 'https://biz-sa-18866.cnb.run/chat/config' && req.method === 'POST') {
          syncAiRevokeCalls += 1;
          // Flip KV to hybrid_mode_enabled: false RIGHT DURING revocation to verify post-revocation KV re-read!
          h1cKvRef.hybrid_mode_enabled = false;
          h1cKvRef.hybrid_intent_gen = 2;
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              cleared: true, watermarkRecorded: true,
              modeBootId: 'boot-sa',
              modeEpoch: 5,
              runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-sa', modeEpoch: 5 },
              persistence: { mode: 'memory', persisted: false },
            }),
          };
        }
        if (u === 'https://biz-sa-18866.cnb.run/runtime/mode' && req.method === 'POST') {
          syncAiPostModeCalls += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        }
        if (u === 'https://biz-sa-18866.cnb.run/runtime/mode') {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-sa', modeEpoch: 5 } }),
          };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    h1cKvRef = h1c.getKv();
    const syncAiOnlyRes = await new Promise((resolve) => {
      const ch = new h1c.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = 'g1-syncai-only';
      ch.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      ch.postMessage({ type: 'rpc-call', reqId, method: 'ui/sync_hybrid_and_ai', params: { profile: 'p-syncai', syncMode: false, syncAi: true, forceAi: true } });
    });
    assert.equal(syncAiOnlyRes.ok, true);
    assert.equal(syncAiRevokeCalls, 1, 'syncAi-only MUST still execute pending revocation');
    assert.equal(syncAiPostModeCalls, 0, 'syncAi-only MUST NEVER call POST /runtime/mode');
    assert.equal(syncAiPushCalls, 0, 'syncAi-only MUST re-read KV after revocation and push 0 keys when switched to cloud');

    // 1d: opVaultPushChatConfig requires expectedBootId+expectedModeEpoch and rejects missing/mismatched receipt version
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-g1-receipt-test', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g1-receipt-1' });
    await assert.rejects(
      () =>
        workerMod.opVaultPushChatConfig(
          { baseUrl: 'https://biz-g1-18866.cnb.run', viewerTicket: 'tk-1', provider: 'deepseek', model: 'deepseek-chat', persistMode: 'memory' },
          { _pluginHome: tmpHome, _transportFn: async () => ({ status: 200, headers: {}, body: '{}' }) },
        ),
      (err) => err?.code === 'MODE_VERSION_REQUIRED',
    );
    for (const badBody of [
      { ok: true, persistence: { mode: 'memory', persisted: false } }, // missing modeBootId/modeEpoch
      { ok: true, modeBootId: 'boot-WRONG', modeEpoch: 3, persistence: { mode: 'memory', persisted: false } }, // wrong bootId
      { ok: true, modeBootId: 'boot-OK', modeEpoch: 99, persistence: { mode: 'memory', persisted: false } }, // wrong epoch
      { ok: true, modeBootId: 'boot-OK', modeEpoch: 3, persistence: { mode: 'disk', persisted: true } }, // wrong persistence
    ]) {
      const badPush = await workerMod.opVaultPushChatConfig(
        {
          baseUrl: 'https://biz-g1-18866.cnb.run',
          viewerTicket: 'tk-1',
          provider: 'deepseek',
          model: 'deepseek-chat',
          persistMode: 'memory',
          expectedBootId: 'boot-OK',
          expectedModeEpoch: 3,
        },
        {
          _pluginHome: tmpHome,
          _transportFn: async () => ({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(badBody),
          }),
        },
      );
      assert.equal(badPush.ok, false, `Bad receipt MUST be rejected: ${JSON.stringify(badBody)}`);
      assert.equal(badPush.code, 'WEAK_INJECTION_RECEIPT');
    }
    const okPush = await workerMod.opVaultPushChatConfig(
      {
        baseUrl: 'https://biz-g1-18866.cnb.run',
        viewerTicket: 'tk-1',
        provider: 'deepseek',
        model: 'deepseek-chat',
        persistMode: 'memory',
        expectedBootId: 'boot-OK',
        expectedModeEpoch: 3,
      },
      {
        _pluginHome: tmpHome,
        _transportFn: async () => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ok: true,
            modeBootId: 'boot-OK',
            modeEpoch: 3,
            persistence: { mode: 'memory', persisted: false },
          }),
        }),
      },
    );
    assert.equal(okPush.ok, true);
    assert.equal(okPush.modeBootId, 'boot-OK');
    assert.equal(okPush.modeEpoch, 3);
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.7 Group 2 (P0-2 + P0-3 + Supplement 2): 33-instance real pagination, incomplete pagination failure matrix never settles or wipes targetSns, zero [object Object] on clear+restart, historical [object Object] migration, and monotonic non-reused gen', async () => {
  // 2a: Real 33-instance 2-page CNB pagination (20 + 13, total=33) revokes ALL 33 before settling
  const page1Items = Array.from({ length: 20 }, (_, i) => ({
    sn: `sn-pg-${i + 1}`,
    slug: 'acme/big',
    branch: 'main',
    status: 'running',
    business_id: `biz-pg-${i + 1}`,
  }));
  const page2Items = Array.from({ length: 13 }, (_, i) => ({
    sn: `sn-pg-${i + 21}`,
    slug: 'acme/big',
    branch: 'main',
    status: 'running',
    business_id: `biz-pg-${i + 21}`,
  }));
  const revokedUrls = new Set();
  const cnbPagesRequested = [];

  const hBig = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'p-big',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
      profiles: [{ id: 'p-big', label: 'Big', backend: 'cnb', repo: 'acme/big', branch: 'main', port: 18866 }],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/clear_chat_api_key') {
        return { ok: true, result: { ok: true, scope: req.params?.scope || 'default', configured: false, clearVerified: true, clearSeq: req.params?.clearSeq, minKeyGen: req.params?.minKeyGen } };
      }
      return { ok: true, result: { ok: true, configured: false } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        const parsed = new URL(u);
        const page = Number(parsed.searchParams.get('page') || 1);
        cnbPagesRequested.push(page);
        if (page === 1) return { ok: true, status: 200, body: JSON.stringify({ list: page1Items, total: 33, page: 1, has_more: true }) };
        return { ok: true, status: 200, body: JSON.stringify({ list: page2Items, total: 33, page: 2, has_more: false }) };
      }
      if (u.endsWith('/runtime/mode')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-big', modeEpoch: 1 } }) };
      }
      if (u.endsWith('/chat/config') && req.method === 'POST') {
        revokedUrls.add(u);
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-big', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }),
        };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `g2-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => {
        if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
      };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const clr33 = await rpcOf(hBig, 'ui/clear_ai_key', { scope: 'default' });
  assert.equal(clr33.ok, true);
  assert.deepEqual(cnbPagesRequested, [1, 2], 'Must fetch ALL pages for 33 instances');
  assert.equal(revokedUrls.size, 33, 'ALL 33 instances across 2 pages MUST be revoked');
  assert.equal(hBig.getKv().pending_ai_revocations?.['p-big'], undefined, 'Settled ONLY after all 33 confirmed revoked');
  assert.equal(hBig.getKv().pending_ai_revocations?.['[object Object]'], undefined, 'ZERO [object Object] keys');
  const seqAfterFirst = hBig.getKv().pending_ai_revocations_seq;
  assert.ok(seqAfterFirst >= 1);

  // 2e: Monotonic pending_ai_revocations_seq NEVER reuses gen=1 on a subsequent clear!
  const hMonotonic = createBrainHarness({
    kvInitial: structuredClone(hBig.getKv()),
    nodeHandler: async (req) => {
      if (req.method === 'vault/clear_chat_api_key') {
        return { ok: true, result: { ok: true, scope: req.params?.scope || 'default', configured: false, clearVerified: true, clearSeq: req.params?.clearSeq, minKeyGen: req.params?.minKeyGen } };
      }
      return { ok: true, result: { ok: true, configured: false } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return { ok: true, status: 200, body: JSON.stringify({ list: [page1Items[0]], total: 1, page: 1, has_more: false }) };
      }
      if (u.endsWith('/runtime/mode')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-mono', modeEpoch: 1 } }) };
      }
      if (u.endsWith('/chat/config') && req.method === 'POST') {
        return { ok: false, status: 503, body: '{}' };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  await rpcOf(hMonotonic, 'ui/clear_ai_key', { scope: 'default' });
  const secondPending = hMonotonic.getKv().pending_ai_revocations?.['p-big'];
  assert.ok(secondPending, 'Failed second clear must persist pending entry');
  const secondObGen = secondPending.obligations?.[0]?.gen;
  assert.ok(secondObGen > seqAfterFirst, `Second clear gen (${secondObGen}) MUST exceed previous seq (${seqAfterFirst}) and NEVER reuse gen=1`);

  // 2b: Incomplete pagination matrix (duplicate page, missing ID, page 2 HTTP 500, total underflow)
  // MUST set paginationComplete=false, refuse to settle allInstances:true, AND NEVER delete unseen targetSns!
  for (const badCase of ['duplicate-page', 'missing-id', 'page2-500', 'total-underflow']) {
    const hBadPage = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-bp',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 5,
        pending_ai_revocations: {
          'p-bp': { gen: 5, scope: 'default', allInstances: false, targetSns: ['sn-seen-1', 'sn-unseen-99'], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', updatedAt: Date.now() },
        },
        profiles: [{ id: 'p-bp', label: 'BP', backend: 'cnb', repo: 'acme/bp', branch: 'main', port: 18866 }],
      },
      nodeHandler: async () => ({ ok: true, result: { ok: true } }),
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          const page = Number(new URL(u).searchParams.get('page') || 1);
          if (badCase === 'duplicate-page') {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [{ sn: 'sn-seen-1', slug: 'acme/bp', branch: 'main', status: 'running', business_id: 'biz-s1' }],
                total: 2,
                has_more: true,
              }),
            };
          }
          if (badCase === 'missing-id') {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [
                  { sn: 'sn-seen-1', slug: 'acme/bp', branch: 'main', status: 'running', business_id: 'biz-s1' },
                  { sn: '', slug: 'acme/bp', branch: 'main', status: 'running', business_id: 'biz-noid' },
                ],
                total: 2,
                has_more: false,
              }),
            };
          }
          if (badCase === 'page2-500') {
            if (page === 1) {
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  list: [{ sn: 'sn-seen-1', slug: 'acme/bp', branch: 'main', status: 'running', business_id: 'biz-s1' }],
                  total: 2,
                  has_more: true,
                }),
              };
            }
            return { ok: false, status: 500, body: '{}' };
          }
          // total-underflow
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [{ sn: 'sn-seen-1', slug: 'acme/bp', branch: 'main', status: 'running', business_id: 'biz-s1' }],
              total: 5,
              has_more: false,
            }),
          };
        }
        if (u.endsWith('/chat/config') && req.method === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        if (u.endsWith('/runtime/mode')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b', modeEpoch: 2 } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });

    await rpcOf(hBadPage, 'ui/sync_hybrid_and_ai', { profile: 'p-bp', syncMode: false, syncAi: true });
    const entryAfterSync = hBadPage.getKv().pending_ai_revocations?.['p-bp'];
    assert.ok(entryAfterSync, `[${badCase}] MUST NOT settle pending revocation when paginationComplete=false`);
    assert.ok(entryAfterSync.obligations?.[0]?.targetSns?.includes('sn-unseen-99'), `[${badCase}] MUST preserve unseen sn-unseen-99 in targetSns`);

    await rpcOf(hBadPage, 'ui/update_preferences', { hybrid_mode_enabled: false });
    const entryAfterPref = hBadPage.getKv().pending_ai_revocations?.['p-bp'];
    assert.ok(entryAfterPref && entryAfterPref.obligations?.some((o) => o.allInstances === true), `[${badCase}] MUST keep allInstances=true unsettled when paginationComplete=false`);
  }

  // 2d: Historical "[object Object]" upgrade migration conservatively rebuilds real matching profiles AND revokes them once online!
  let migOnline = false;
  let migRevoked = 0;
  const hMig = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'p-inh',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
      pending_ai_revocations: {
        '[object Object]': { gen: 1, scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', updatedAt: Date.now() },
      },
      profiles: [
        { id: 'p-inh', label: 'Inh', backend: 'cnb', repo: 'acme/inh', branch: 'main', port: 18866 },
        { id: 'p-iso-allow', label: 'IsoAllow', backend: 'cnb', repo: 'acme/isoa', branch: 'main', port: 18866, vaultMode: 'isolated', vaultScope: 'sc-a', aiOverride: { mode: 'inherit-global', allowGlobalInherit: true } },
        { id: 'p-iso-dis', label: 'IsoDis', backend: 'cnb', repo: 'acme/isod', branch: 'main', port: 18866, vaultMode: 'isolated', vaultScope: 'sc-d', aiOverride: { mode: 'disabled' } },
      ],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/proxy_fetch') {
        const u = String(req.params?.url || '');
        if (u.includes('/workspace/list')) return { ok: true, result: { status: 200, body: JSON.stringify({ list: [], total: 0, has_more: false }) } };
      }
      return { ok: true, result: { ok: true, configured: true, pushable: true } };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify(
            migOnline
              ? { list: [{ sn: 'sn-inh', slug: 'acme/inh', branch: 'main', status: 'running', business_id: 'biz-inh' }], total: 1, has_more: false }
              : { list: [], total: 0, has_more: false },
          ),
        };
      }
      if (u === 'https://biz-inh-18866.cnb.run/chat/config' && req.method === 'POST') {
        migRevoked += 1;
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-mig', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
      }
      if (u === 'https://biz-inh-18866.cnb.run/runtime/mode') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-mig', modeEpoch: 2 } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  await rpcOf(hMig, 'ui/update_preferences', { auto_overlay: false });
  const migMap = hMig.getKv().pending_ai_revocations || {};
  assert.equal(migMap['[object Object]'], undefined, 'Legacy [object Object] bad key MUST be removed on migration');
  assert.ok(migMap['p-inh'] && migMap['p-inh'].obligations?.[0]?.allInstances === true, 'Matching default-scope profile p-inh MUST inherit rebuilt pending revocation');
  assert.ok(migMap['p-iso-allow'] && migMap['p-iso-allow'].obligations?.[0]?.allInstances === true, 'Matching allowGlobalInherit profile MUST inherit rebuilt pending revocation');
  assert.equal(migMap['p-iso-dis'], undefined, 'Disabled isolated profile MUST NOT receive unrelated default-scope pending revocation');
  assert.ok(migMap['p-inh'].obligations?.[0]?.gen >= 2 && migMap['p-iso-allow'].obligations?.[0]?.gen > migMap['p-inh'].obligations?.[0]?.gen, 'Rebuilt entries MUST get fresh monotonic gens');
  // Now bring p-inh online -> migrated pending entry triggers actual revocation!
  migOnline = true;
  await rpcOf(hMig, 'ui/sync_hybrid_and_ai', { profile: 'p-inh', syncMode: false, syncAi: true });
  assert.equal(migRevoked, 1, 'Migrated pending revocation MUST actually revoke online instance');
});

test('v0.5.7 Group 3 (P0-4 + Supplement 3): source-level Worker + KV clearSeq/saveOpId fence blocks stale save receipts after clear+503 AND rejects late save at Worker after clear+K2 without clobbering K2', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g3-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // 3a: Saved K -> start 2nd save of K and hold receipt AFTER Worker write -> clear key (KV clearSeq++, Worker clear fails 503) ->
    //     revocations return 200 -> release held save receipt (discarded CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR) ->
    //     restart plugin, run opUp on 2 profiles + forced syncAi -> outbound pushes of K === 0!
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-old-k1-secret', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g3a-init-1' });

    let sharedKv = {
      default_backend: 'cnb',
      defaultProfileId: 'p1',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
      ai_key_push_gates: {
        default: { clearSeq: 0, minKeyGen: 0, nextIssuedKeyGen: 1, lastVerifiedKeyGen: 1, blocked: false, lastVerifiedSaveOpId: 'init-k1' },
      },
      profiles: [
        { id: 'p1', label: 'P1', backend: 'cnb', repo: 'acme/p1', branch: 'main', port: 18866 },
        { id: 'p2', label: 'P2', backend: 'cnb', repo: 'acme/p2', branch: 'main', port: 18866 },
      ],
    };

    let holdSaveReceipt = true;
    let enteredHeldSaveResolve = null;
    let releaseHeldSave = null;
    const enteredHeldSave = new Promise((r) => { enteredHeldSaveResolve = r; });
    let failWorkerClear = true;
    let outboundPushCount = 0;

    const makeHarness3a = () =>
      createBrainHarness({
        kvInitial: sharedKv,
        nodeHandler: async (req) => {
          if (req.method === 'vault/set_chat_api_key') {
            const res = await vaultMod.setChatApiKey({ ...req.params, pluginHome: tmpHome });
            if (holdSaveReceipt) {
              holdSaveReceipt = false;
              enteredHeldSaveResolve?.();
              await new Promise((r) => { releaseHeldSave = r; });
            }
            return { ok: true, result: res };
          }
          if (req.method === 'vault/clear_chat_api_key') {
            if (failWorkerClear) {
              return { ok: false, errorCode: 'VAULT_CLEAR_INCOMPLETE', message: 'simulated 503 during clear' };
            }
            const res = await vaultMod.clearChatApiKey({ ...req.params, pluginHome: tmpHome });
            return { ok: true, result: res };
          }
          if (req.method === 'vault/chat_key_status') {
            const res = await vaultMod.getChatApiKeyStatus({ ...req.params, pluginHome: tmpHome });
            return { ok: true, result: res };
          }
          if (req.method === 'vault/push_chat_config') {
            outboundPushCount += 1;
            return { ok: true, result: { ok: true } };
          }
          return { ok: true, result: {} };
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [
                  { sn: 'sn-p1', slug: 'acme/p1', branch: 'main', status: 'running', business_id: 'biz-p1' },
                  { sn: 'sn-p2', slug: 'acme/p2', branch: 'main', status: 'running', business_id: 'biz-p2' },
                ],
                total: 2,
                has_more: false,
              }),
            };
          }
          if (u === 'https://api.cnb.cool/acme/p1' || u === 'https://api.cnb.cool/acme/p2') {
            return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
          }
          if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
          if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true }) };
          if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-3a', viewerPath: '/viewer?ticket=tk-3a' }) };
          if (u.endsWith('/runtime/mode')) {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b3a', modeEpoch: 1 } }) };
          }
          if (u.endsWith('/chat/config') && req.method === 'POST') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b3a', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

    const h3a = makeHarness3a();
    const rpc3 = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g3-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    const heldSavePromise = rpc3(h3a, 'ui/save_ai_config', { apiKey: 'sk-old-k1-secret', global_ai: { enabled: true, provider: 'deepseek' } });
    await enteredHeldSave;

    const clearRes = await rpc3(h3a, 'ui/save_ai_config', { clearApiKey: true });
    assert.equal(clearRes.ok, false, 'Worker clear 503 MUST fail clear RPC');
    assert.equal(clearRes.errorCode, 'VAULT_CLEAR_INCOMPLETE');
    assert.equal(h3a.getKv().ai_key_push_gates?.default?.blocked, true);

    releaseHeldSave();
    const heldSaveRes = await heldSavePromise;
    assert.equal(heldSaveRes.ok, false);
    assert.equal(heldSaveRes.errorCode, 'CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR');
    assert.equal(h3a.getKv().ai_key_push_gates?.default?.blocked, true, 'Late receipt MUST NOT unblock gate');

    sharedKv = structuredClone(h3a.getKv());
    const h3aRestarted = makeHarness3a();
    await h3aRestarted.callTool('clouddive_up', { profile: 'p1', open: false });
    await h3aRestarted.callTool('clouddive_up', { profile: 'p2', open: false });
    await rpc3(h3aRestarted, 'ui/sync_hybrid_and_ai', { syncMode: false, syncAi: true, forceAi: true });
    assert.equal(outboundPushCount, 0, 'After clear+503+late receipt+restart, outbound pushes of K MUST be === 0 across both profiles');

    // 3b: Old save #1 delayed BEFORE entering Worker -> clear succeeds -> new K2 save succeeds & unblocks ->
    //     delayed old save #1 arrives at Worker -> Worker rejects CHAT_KEY_STALE_SAVE_REJECTED (0 writes!), K2 intact, gate NOT re-blocked!
    const tmpHome3b = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g3b-'));
    try {
      let delayOldSaveBeforeWorker = true;
      let oldSaveAtDoorResolve = null;
      let releaseOldSaveAtDoor = null;
      const oldSaveAtDoor = new Promise((r) => { oldSaveAtDoorResolve = r; });
      const workerWriteKeys = [];

      const h3b = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p1',
          hybrid_mode_enabled: true,
          global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
          profiles: [{ id: 'p1', label: 'P1', backend: 'cnb', repo: 'acme/p1', branch: 'main', port: 18866 }],
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/set_chat_api_key') {
            if (req.params?.apiKey === 'sk-stale-k1' && delayOldSaveBeforeWorker) {
              delayOldSaveBeforeWorker = false;
              oldSaveAtDoorResolve?.();
              await new Promise((r) => { releaseOldSaveAtDoor = r; });
            }
            try {
              const res = await vaultMod.setChatApiKey({ ...req.params, pluginHome: tmpHome3b });
              workerWriteKeys.push(req.params?.apiKey);
              return { ok: true, result: res };
            } catch (err) {
              return { ok: false, errorCode: err?.code || 'VAULT_WRITE_ERROR', message: err.message };
            }
          }
          if (req.method === 'vault/clear_chat_api_key') {
            const res = await vaultMod.clearChatApiKey({ ...req.params, pluginHome: tmpHome3b });
            return { ok: true, result: res };
          }
          if (req.method === 'vault/chat_key_status') {
            const res = await vaultMod.getChatApiKeyStatus({ ...req.params, pluginHome: tmpHome3b });
            return { ok: true, result: res };
          }
          return { ok: true, result: {} };
        },
        fetchHandler: async (req) => {
          if (String(req.url || '').startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [], total: 0, has_more: false }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

      const staleSave1Promise = rpc3(h3b, 'ui/save_ai_config', { apiKey: 'sk-stale-k1', global_ai: { enabled: true, provider: 'deepseek' } });
      await oldSaveAtDoor;

      const clr3b = await rpc3(h3b, 'ui/save_ai_config', { clearApiKey: true });
      assert.equal(clr3b.ok, true);

      const freshSave2 = await rpc3(h3b, 'ui/save_ai_config', { apiKey: 'sk-fresh-k2', global_ai: { enabled: true, provider: 'deepseek' } });
      assert.equal(freshSave2.ok, true);
      const gateAfterK2 = structuredClone(h3b.getKv().ai_key_push_gates.default);
      assert.equal(gateAfterK2.blocked, false);
      assert.ok(gateAfterK2.lastVerifiedSaveOpId);

      releaseOldSaveAtDoor();
      const staleSave1Res = await staleSave1Promise;
      assert.equal(staleSave1Res.ok, false);
      assert.equal(staleSave1Res.errorCode, 'CHAT_KEY_STALE_SAVE_REJECTED');
      assert.deepEqual(workerWriteKeys, ['sk-fresh-k2'], 'Stale save #1 MUST perform 0 backend writes');

      const resolvedBundle = await vaultMod.readChatApiKeyWithOriginInternal({ pluginHome: tmpHome3b, scope: 'default' });
      assert.equal(resolvedBundle.apiKey, 'sk-fresh-k2', 'K2 in Vault MUST remain byte-for-byte intact');
      assert.equal(h3b.getKv().ai_key_push_gates.default.blocked, false, 'Gate MUST stay unblocked');
      assert.equal(h3b.getKv().ai_key_push_gates.default.lastVerifiedSaveOpId, gateAfterK2.lastVerifiedSaveOpId, 'lastVerifiedSaveOpId MUST still point to K2');
    } finally {
      fs.rmSync(tmpHome3b, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.7 Group 4 (P0-5 + Supplement 4): linkSync->swap leaves foreign secrets.enc intact, provider.json swap raises VAULT_IDENTITY_MISMATCH, updated provider.json new inode syncs into ownedFiles for post-restart rollback, and ENOSPC/short-write leaves zero 0-byte provider/lock/lease files', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g4-'));
  try {
    // 4a: Swap secrets.enc right after linkSync, then throw EIO -> rollback uses pre-link tmpStat (dev, ino), refuses delete!
    const foreignSecrets = 'FOREIGN-SECRETS-DO-NOT-DELETE-0xBEEF\n';
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: 'g4-swap-sec',
          mode: 'file-encrypted',
          ownerProfileId: 'p-4a',
          createOnly: true,
          initialSecrets: { cnb_token: 'tok-4a' },
          _testHooks: {
            secretsFile: {
              afterLinkTarget: ({ targetPath }) => {
                fs.unlinkSync(targetPath);
                fs.writeFileSync(targetPath, foreignSecrets, { mode: 0o600 });
                const eio = new Error('Simulated EIO after linkSync');
                eio.code = 'EIO';
                throw eio;
              },
            },
          },
        }),
      (err) => err?.code === 'VAULT_ROLLBACK_IDENTITY_MISMATCH',
    );
    const secPath4a = path.join(tmpHome, 'vaults', 'g4-swap-sec', 'secrets.enc');
    assert.equal(fs.readFileSync(secPath4a, 'utf8'), foreignSecrets, 'Foreign secrets.enc MUST be byte-for-byte unchanged');

    // 4b: Swap provider.json inside afterInitialSecrets -> persistProviderDocChecked refuses overwrite with VAULT_IDENTITY_MISMATCH!
    const foreignProvider = '{"foreign":true,"keep":"byte-exact"}\n';
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: 'g4-swap-prov',
          mode: 'file-encrypted',
          ownerProfileId: 'p-4b',
          createOnly: true,
          initJournal: { ownerProfileId: 'p-4b', boundBackend: 'cnb', boundRepo: 'acme/p4b', targetBranch: 'main' },
          initialSecrets: { cnb_token: 'tok-4b' },
          _testHooks: {
            afterInitialSecrets: ({ providerFile }) => {
              fs.unlinkSync(providerFile);
              fs.writeFileSync(providerFile, foreignProvider, { mode: 0o600 });
            },
          },
        }),
      (err) => err?.code === 'VAULT_IDENTITY_MISMATCH',
    );
    const provPath4b = path.join(tmpHome, 'vaults', 'g4-swap-prov', 'provider.json');
    assert.equal(fs.readFileSync(provPath4b, 'utf8'), foreignProvider, 'Foreign provider.json MUST be byte-for-byte unchanged');

    // 4c: Update provider.json via updateInitJournal (atomic rename -> new inode synced into persisted doc.ownedFiles!),
    //     then rollbackVaultScope cleanly deletes updated provider.json + empty scope dir!
    const init4c = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'g4-upd-rb',
      mode: 'file-encrypted',
      ownerProfileId: 'p-4c',
      createOnly: true,
      initJournal: { ownerProfileId: 'p-4c', boundBackend: 'cnb', boundRepo: 'acme/p4c', targetBranch: 'main' },
      initialSecrets: { cnb_token: 'tok-4c' },
    });
    const provPath4c = path.join(tmpHome, 'vaults', 'g4-upd-rb', 'provider.json');
    const inoBefore = fs.lstatSync(provPath4c).ino;

    await vaultMod.updateInitJournal({
      pluginHome: tmpHome,
      scope: 'g4-upd-rb',
      initOpId: init4c.initOpId,
      generation: init4c.generation,
      leaseToken: init4c.leaseToken,
      patch: { steps: { runnerRepo: true } },
    });
    const inoAfter = fs.lstatSync(provPath4c).ino;
    const docAfter = JSON.parse(fs.readFileSync(provPath4c, 'utf8'));
    const ownedProv = (docAfter.ownedFiles || []).find((f) => String(f.relPath || '').endsWith('/provider.json'));
    assert.ok(ownedProv, 'Persisted provider.json MUST carry ownedFiles entry for itself');
    assert.equal(Number(ownedProv.ino), Number(inoAfter), 'Persisted ownedFiles MUST record the NEW provider.json inode after atomic rename');
    assert.notEqual(Number(inoBefore), Number(inoAfter), 'Atomic temp+rename MUST replace inode rather than in-place O_TRUNC');

    const rb4c = await vaultMod.rollbackVaultScope({
      pluginHome: tmpHome,
      scope: 'g4-upd-rb',
      initOpId: init4c.initOpId,
      generation: init4c.generation,
      leaseToken: init4c.leaseToken,
    });
    assert.equal(rb4c.ok, true);
    assert.equal(fs.existsSync(path.join(tmpHome, 'vaults', 'g4-upd-rb')), false, 'Rollback MUST cleanly remove updated provider.json + scope dir');

    // 4d: ENOSPC / short-write on persistProviderDocChecked, acquireScopeLockSync, and acquireInitLease
    await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'g4-enospc',
      mode: 'file-encrypted',
      ownerProfileId: 'p-4d',
      createOnly: true,
      initJournal: { ownerProfileId: 'p-4d', boundBackend: 'cnb', boundRepo: 'acme/p4d', targetBranch: 'main' },
      initialSecrets: { cnb_token: 'tok-4d' },
    });
    const provPath4d = path.join(tmpHome, 'vaults', 'g4-enospc', 'provider.json');
    const origProvRaw = fs.readFileSync(provPath4d, 'utf8');
    const origProvDoc = JSON.parse(origProvRaw);

    assert.throws(
      () =>
        vaultMod.persistProviderDocChecked(provPath4d, { ...origProvDoc, extra: 'enospc' }, null, null, {
          _testHooks: {
            providerPersist: {
              writeSync: () => {
                const e = new Error('No space left on device');
                e.code = 'ENOSPC';
                throw e;
              },
            },
          },
        }),
      (err) => err?.code === 'ENOSPC',
    );
    assert.equal(fs.readFileSync(provPath4d, 'utf8'), origProvRaw, 'ENOSPC during persistProviderDocChecked MUST leave original provider.json 100% intact');
    const leftovers4d = fs.readdirSync(path.join(tmpHome, 'vaults', 'g4-enospc')).filter((f) => f.includes('.tmp.'));
    assert.equal(leftovers4d.length, 0, 'ENOSPC temp file MUST be unlinked cleanly');

    const homeReal = fs.realpathSync(tmpHome);
    assert.throws(
      () =>
        vaultMod.acquireScopeLockSync({
          homeReal,
          scope: 'g4-short-lock',
          _testHooks: {
            lockWrite: { writeSync: () => 3 },
          },
        }),
      (err) => err?.code === 'VAULT_SHORT_WRITE',
    );
    const lockPath4d = path.join(homeReal, 'vaults', '.locks', 'g4-short-lock.lock');
    assert.equal(fs.existsSync(lockPath4d), false, 'Short write in acquireScopeLockSync MUST NOT leave 0-byte .lock file');
    const cleanLock = vaultMod.acquireScopeLockSync({ homeReal, scope: 'g4-short-lock' });
    cleanLock.release();

    await assert.rejects(
      () =>
        vaultMod.acquireInitLease({
          pluginHome: tmpHome,
          scope: 'g4-short-lease',
          initOpId: 'op-sl-1',
          generation: 1,
          _testHooks: {
            leaseWrite: {
              writeSync: () => {
                const e = new Error('ENOSPC');
                e.code = 'ENOSPC';
                throw e;
              },
            },
          },
        }),
      (err) => err?.code === 'ENOSPC',
    );
    const leasePath4d = path.join(homeReal, 'vaults', '.locks', 'g4-short-lease.init-lease.json');
    assert.equal(fs.existsSync(leasePath4d), false, 'ENOSPC in acquireInitLease MUST NOT leave 0-byte .init-lease.json');
    const cleanLease = await vaultMod.acquireInitLease({ pluginHome: tmpHome, scope: 'g4-short-lease', initOpId: 'op-sl-2', generation: 1 });
    await vaultMod.releaseInitLease({ pluginHome: tmpHome, scope: 'g4-short-lease', initOpId: 'op-sl-2', generation: 1, leaseToken: cleanLease.leaseToken });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.7 Group 5 (P0-6 + P0-7 + P0-8 + Supplement 5): exact refs/heads match blocks feature/main & tag impersonation, --force-with-lease blocks branch-deleted recreation, 201+secretsRepo 503 retry writes archive key, attempted_unknown & repoStableId mismatch refuse archive write, and remote archive/repoAllowed conflicts abort', async () => {
  const gitBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g5-git-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g5-home-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  try {
    // 5a: Bare repo with refs/heads/feature/main + tag refs/tags/main (NO refs/heads/main) -> refuses bootstrap!
    const bare5a = path.join(gitBase, 'acme', 'tag-impostor.git');
    const seed5a = path.join(gitBase, 'seed5a');
    fs.mkdirSync(path.dirname(bare5a), { recursive: true });
    execFileSync('git', ['init', '--bare', bare5a], { stdio: 'pipe', env: gitEnv });
    fs.mkdirSync(seed5a, { recursive: true });
    execFileSync('git', ['init', '-b', 'feature/main'], { cwd: seed5a, stdio: 'pipe', env: gitEnv });
    fs.writeFileSync(path.join(seed5a, 'README.md'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: seed5a, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: seed5a, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['tag', 'main'], { cwd: seed5a, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['remote', 'add', 'origin', bare5a], { cwd: seed5a, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['push', 'origin', 'refs/heads/feature/main:refs/heads/feature/main', 'refs/tags/main:refs/tags/main'], { cwd: seed5a, stdio: 'pipe', env: gitEnv });

    await assert.rejects(
      () =>
        workerMod.handleRpcMethod(
          'cnb/bootstrap_repo',
          {
            repo: 'acme/tag-impostor',
            branch: 'main',
            allowCreateBranch: false,
            secretsFileUrl: 'https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml',
            _testGitBaseUrl: `file://${gitBase}`,
          },
          { secrets: { cnb_git_token: 'tok-5a' } },
        ),
      (err) => err?.code === 'BRANCH_NOT_FOUND_AT_BOOTSTRAP',
    );
    const headsAfter5a = execFileSync('git', ['ls-remote', '--heads', bare5a, 'refs/heads/main'], { encoding: 'utf8', env: gitEnv }).trim();
    assert.equal(headsAfter5a, '', 'refs/heads/main MUST NOT be created from feature/main or tag main');

    // 5b: Branch refs/heads/main exists at preflight+fetch, deleted inside _testBeforePush -> --force-with-lease MUST reject & NOT recreate!
    const bare5b = path.join(gitBase, 'acme', 'deleted-midpush.git');
    const seed5b = path.join(gitBase, 'seed5b');
    fs.mkdirSync(path.dirname(bare5b), { recursive: true });
    execFileSync('git', ['init', '--bare', bare5b], { stdio: 'pipe', env: gitEnv });
    fs.mkdirSync(seed5b, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: seed5b, stdio: 'pipe', env: gitEnv });
    fs.writeFileSync(path.join(seed5b, 'README.md'), 'orig\n');
    execFileSync('git', ['add', '.'], { cwd: seed5b, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: seed5b, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['remote', 'add', 'origin', bare5b], { cwd: seed5b, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['push', 'origin', 'refs/heads/main:refs/heads/main'], { cwd: seed5b, stdio: 'pipe', env: gitEnv });

    await assert.rejects(
      () =>
        workerMod.handleRpcMethod(
          'cnb/bootstrap_repo',
          {
            repo: 'acme/deleted-midpush',
            branch: 'main',
            allowCreateBranch: true,
            secretsFileUrl: 'https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml',
            _testGitBaseUrl: `file://${gitBase}`,
            _testBeforePush: () => {
              execFileSync('git', ['--git-dir', bare5b, 'update-ref', '-d', 'refs/heads/main'], { stdio: 'pipe', env: gitEnv });
            },
          },
          { secrets: { cnb_git_token: 'tok-5b' } },
        ),
      /failed|rejected|stale|lease|git/i,
    );
    const headsAfter5b = execFileSync('git', ['ls-remote', '--heads', bare5b, 'refs/heads/main'], { encoding: 'utf8', env: gitEnv }).trim();
    assert.equal(headsAfter5b, '', '--force-with-lease MUST prevent recreating deleted refs/heads/main');

    // 5c: Runner 201 (stable ID) -> secretsRepo create 503 -> journal preserved (remoteSideEffectOccurred+createdRunnerRepo+allowArchiveKeyInit) -> retry writes CLOUDDIVE_ARCHIVE_KEY!
    let runner5cExists = false;
    let secrets5cExists = false;
    let failSecretsRepo503 = true;
    const syncCalls5c = [];
    let sharedKv5c = { default_backend: 'cnb', profiles: [] };

    const makeHarness5c = () =>
      createBrainHarness({
        kvInitial: sharedKv5c,
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const m = String(req.params?.method || 'GET').toUpperCase();
            const u = String(req.params?.url || '');
            if (m === 'GET' && u.endsWith('/acme/r5c')) {
              return runner5cExists
                ? { ok: true, result: { status: 200, body: JSON.stringify({ id: 'stable-5c', path: 'acme/r5c', visibility_level: 'Private', default_branch: '' }) } }
                : { ok: true, result: { status: 404, body: '{}' } };
            }
            if (m === 'GET' && u.includes('/acme/r5c/-/git/branches/')) {
              return { ok: true, result: { status: 404, body: '{}' } };
            }
            if (m === 'GET' && u.includes('/acme/r5c/-/git/branches')) {
              return { ok: true, result: { status: 200, body: JSON.stringify([]) } };
            }
            if (m === 'GET' && u.endsWith('/acme/secrets')) {
              return secrets5cExists
                ? { ok: true, result: { status: 200, body: JSON.stringify({ id: 'stable-sec-5c', path: 'acme/secrets', visibility_level: 'Private' }) } }
                : { ok: true, result: { status: 404, body: '{}' } };
            }
            if (m === 'POST' && u.endsWith('/acme/-/repos')) {
              const b = JSON.parse(String(req.params?.body || '{}'));
              if (b.name === 'r5c') {
                runner5cExists = true;
                return { ok: true, result: { status: 201, body: JSON.stringify({ id: 'stable-5c', path: 'acme/r5c', visibility_level: 'Private' }) } };
              }
              if (b.name === 'secrets') {
                if (failSecretsRepo503) {
                  return { ok: true, result: { status: 503, body: JSON.stringify({ message: 'secrets repo unavailable' }) } };
                }
                secrets5cExists = true;
                return { ok: true, result: { status: 201, body: JSON.stringify({ id: 'stable-sec-5c', path: 'acme/secrets', visibility_level: 'Private' }) } };
              }
            }
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'cnb/inspect_remote_secrets') {
            return { ok: true, result: { exists: false } };
          }
          if (req.method === 'cnb/sync_secrets') {
            syncCalls5c.push({ apiTokenOnly: req.params?.apiTokenOnly, allowArchiveKeyWrite: req.params?.allowArchiveKeyWrite });
            return { ok: true, result: { synced: true, touchedArchiveKey: req.params?.allowArchiveKeyWrite === true } };
          }
          if (req.method === 'cnb/bootstrap_repo') {
            return { ok: true, result: { written: ['.cnb.yml'] } };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

    const rpcInit = (h, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g5-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        ch.postMessage({ type: 'rpc-call', reqId, method: 'ui/init_repo', params });
      });

    const initParams5c = {
      backend: 'cnb',
      owner: 'acme',
      repoName: 'r5c',
      profileId: 'p-5c',
      vaultMode: 'isolated',
      vaultScope: 'sc-5c',
      vaultPlatformToken: 'tok-5c',
    };
    const h5c1 = makeHarness5c();
    const fail5c = await rpcInit(h5c1, initParams5c);
    assert.equal(fail5c.ok, false, 'secretsRepo 503 MUST fail first attempt');
    const insp5c = await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: 'sc-5c' });
    assert.equal(insp5c.exists, true, 'Journal MUST be preserved after runner 201 (remoteSideEffectOccurred=true)');
    assert.equal(insp5c.initState, 'pending');
    assert.equal(insp5c.journal.runnerRepoCreateState, 'confirmed_created');
    assert.equal(insp5c.journal.createdRunnerRepo, true);
    assert.equal(insp5c.journal.allowArchiveKeyInit, true);
    assert.equal(insp5c.journal.repoStableId, 'stable-5c');

    failSecretsRepo503 = false;
    const h5c2 = makeHarness5c();
    const ok5c = await rpcInit(h5c2, initParams5c);
    assert.equal(ok5c.ok, true, 'Same-params retry MUST succeed');
    assert.equal(syncCalls5c.length, 1);
    assert.equal(syncCalls5c[0].apiTokenOnly, false, 'Retry after confirmed runner 201 MUST write CLOUDDIVE_ARCHIVE_KEY');
    assert.equal(syncCalls5c[0].allowArchiveKeyWrite, true);

    // 5d: Runner 201 then journal update fails (stays attempted_unknown) -> retry refuses REPO_CREATE_OUTCOME_UNKNOWN!
    //     AND confirmed_created with changed repoStableId -> retry refuses REPO_STABLE_ID_MISMATCH!
    let runner5dExists = false;
    let failJournalAfter201 = true;
    let stableId5d = 'stable-5d-orig';
    let syncCalls5d = 0;
    const makeHarness5d = (scopeName) =>
      createBrainHarness({
        kvInitial: { default_backend: 'cnb', profiles: [] },
        nodeHandler: async (req) => {
          if (req.method === 'vault/update_init_journal' && failJournalAfter201 && req.params?.patch?.runnerRepoCreateState === 'confirmed_created') {
            failJournalAfter201 = false;
            return { ok: false, errorCode: 'EIO', message: 'disk error writing confirmed_created' };
          }
          if (req.method === 'vault/proxy_fetch') {
            const m = String(req.params?.method || 'GET').toUpperCase();
            const u = String(req.params?.url || '');
            if (m === 'GET' && u.endsWith(`/acme/${scopeName}`)) {
              return runner5dExists
                ? { ok: true, result: { status: 200, body: JSON.stringify({ id: stableId5d, path: `acme/${scopeName}`, visibility_level: 'Private', default_branch: '' }) } }
                : { ok: true, result: { status: 404, body: '{}' } };
            }
            if (m === 'GET' && u.includes('/-/git/branches/')) return { ok: true, result: { status: 404, body: '{}' } };
            if (m === 'GET' && u.includes('/-/git/branches')) return { ok: true, result: { status: 200, body: JSON.stringify([]) } };
            if (m === 'GET' && u.endsWith('/acme/secrets')) return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'sec-5d', path: 'acme/secrets', visibility_level: 'Private' }) } };
            if (m === 'POST' && u.endsWith('/acme/-/repos')) {
              runner5dExists = true;
              return { ok: true, result: { status: 201, body: JSON.stringify({ id: stableId5d, path: `acme/${scopeName}`, visibility_level: 'Private' }) } };
            }
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'cnb/sync_secrets') {
            syncCalls5d += 1;
            return { ok: true, result: { synced: true } };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

    const p5dUnknown = { backend: 'cnb', owner: 'acme', repoName: 'r5d-unk', profileId: 'p-5d-unk', vaultMode: 'isolated', vaultScope: 'sc-5d-unk', vaultPlatformToken: 'tok-5d' };
    const r5dFirst = await rpcInit(makeHarness5d('r5d-unk'), p5dUnknown);
    assert.equal(r5dFirst.ok, false);
    const insp5dUnk = await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: 'sc-5d-unk' });
    assert.equal(insp5dUnk.exists, true, 'Journal MUST NOT be auto-rolled back when post-201 journal update failed');
    assert.equal(insp5dUnk.journal.runnerRepoCreateState, 'attempted_unknown');

    const r5dRetryUnk = await rpcInit(makeHarness5d('r5d-unk'), p5dUnknown);
    assert.equal(r5dRetryUnk.ok, false);
    assert.equal(r5dRetryUnk.errorCode, 'REPO_CREATE_OUTCOME_UNKNOWN', 'attempted_unknown + existing repo MUST refuse archive authority');
    assert.equal(syncCalls5d, 0);

    // Same-name different-repo substitution (repoStableId changed!) -> REPO_STABLE_ID_MISMATCH
    const init5dSub = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'sc-5d-sub',
      mode: 'file-encrypted',
      ownerProfileId: 'p-5d-sub',
      createOnly: true,
      initJournal: {
        ownerProfileId: 'p-5d-sub',
        boundBackend: 'cnb',
        boundRepo: 'acme/r5d-sub',
        repoStableId: 'stable-5d-orig',
        runnerRepoCreateState: 'confirmed_created',
        remoteSideEffectOccurred: true,
        createdRunnerRepo: true,
        allowArchiveKeyInit: true,
        targetBranch: 'main',
        secretsRepo: 'acme/secrets',
        secretsBranch: 'main',
        secretsFile: 'clouddive-p-5d-sub.yml',
      },
      initialSecrets: { cnb_token: 'tok-5d-sub' },
    });
    await vaultMod.releaseInitLease({ pluginHome: tmpHome, scope: 'sc-5d-sub', initOpId: init5dSub.initOpId, generation: init5dSub.generation, leaseToken: init5dSub.leaseToken });
    runner5dExists = true;
    stableId5d = 'stable-5d-SUBSTITUTED';
    const r5dSub = await rpcInit(makeHarness5d('r5d-sub'), {
      backend: 'cnb',
      owner: 'acme',
      repoName: 'r5d-sub',
      profileId: 'p-5d-sub',
      vaultMode: 'isolated',
      vaultScope: 'sc-5d-sub',
      vaultPlatformToken: 'tok-5d-sub',
    });
    assert.equal(r5dSub.ok, false);
    assert.equal(r5dSub.errorCode, 'REPO_STABLE_ID_MISMATCH');
    assert.equal(syncCalls5d, 0);

    // 5e (P0-8): cnb/inspect_remote_secrets matchesLocalArchiveKey=false -> REMOTE_ARCHIVE_KEY_CONFLICT;
    //            repoAllowed=false -> REMOTE_SECRETS_REPO_NOT_ALLOWED (0 sync_secrets, 0 mark_scope_ready!)
    for (const [caseName, inspectPayload, expectedCode] of [
      [
        'archive-conflict',
        { exists: true, hasApiToken: true, matchesLocalGatewayToken: true, hasArchiveKey: true, matchesLocalArchiveKey: false, repoAllowed: true },
        'REMOTE_ARCHIVE_KEY_CONFLICT',
      ],
      [
        'repo-not-allowed',
        { exists: true, hasApiToken: true, matchesLocalGatewayToken: true, hasArchiveKey: true, matchesLocalArchiveKey: true, repoAllowed: false },
        'REMOTE_SECRETS_REPO_NOT_ALLOWED',
      ],
    ]) {
      const scName = `sc-5e-${caseName}`;
      const init5e = await vaultMod.initVaultScope({
        pluginHome: tmpHome,
        scope: scName,
        mode: 'file-encrypted',
        ownerProfileId: `p-5e-${caseName}`,
        createOnly: true,
        initJournal: {
          ownerProfileId: `p-5e-${caseName}`,
          boundBackend: 'cnb',
          boundRepo: `acme/r5e-${caseName}`,
          repoStableId: `st-5e-${caseName}`,
          runnerRepoCreateState: 'confirmed_created',
          remoteSideEffectOccurred: true,
          createdRunnerRepo: true,
          allowArchiveKeyInit: true,
          targetBranch: 'main',
          secretsRepo: 'acme/secrets',
          secretsBranch: 'main',
          secretsFile: `clouddive-p-5e-${caseName}.yml`,
        },
        initialSecrets: { cnb_token: 'tok-5e' },
      });
      await vaultMod.prepareInitSecrets({ pluginHome: tmpHome, scope: scName, initOpId: init5e.initOpId, generation: init5e.generation, leaseToken: init5e.leaseToken });
      await vaultMod.updateInitJournal({
        pluginHome: tmpHome,
        scope: scName,
        initOpId: init5e.initOpId,
        generation: init5e.generation,
        leaseToken: init5e.leaseToken,
        patch: { remoteSecretsSyncUnknown: true, steps: { runnerRepo: true, secretsRepo: true } },
      });
      await vaultMod.releaseInitLease({ pluginHome: tmpHome, scope: scName, initOpId: init5e.initOpId, generation: init5e.generation, leaseToken: init5e.leaseToken });

      let sync5eCount = 0;
      let ready5eCount = 0;
      const h5e = createBrainHarness({
        kvInitial: { default_backend: 'cnb', profiles: [] },
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const u = String(req.params?.url || '');
            if (u.includes(`r5e-${caseName}/-/git/branches/`)) return { ok: true, result: { status: 404, body: '{}' } };
            if (u.includes(`r5e-${caseName}/-/git/branches`)) return { ok: true, result: { status: 200, body: JSON.stringify([]) } };
            if (u.endsWith(`/acme/r5e-${caseName}`)) return { ok: true, result: { status: 200, body: JSON.stringify({ id: `st-5e-${caseName}`, visibility_level: 'Private', default_branch: '' }) } };
            if (u.endsWith('/acme/secrets')) return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'sec-5e', visibility_level: 'Private' }) } };
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'cnb/inspect_remote_secrets') return { ok: true, result: inspectPayload };
          if (req.method === 'cnb/sync_secrets') { sync5eCount += 1; return { ok: true, result: { synced: true } }; }
          if (req.method === 'vault/mark_scope_ready') { ready5eCount += 1; return { ok: true, result: { ok: true } }; }
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

      const res5e = await rpcInit(h5e, {
        backend: 'cnb',
        owner: 'acme',
        repoName: `r5e-${caseName}`,
        profileId: `p-5e-${caseName}`,
        vaultMode: 'isolated',
        vaultScope: scName,
        vaultPlatformToken: 'tok-5e',
      });
      assert.equal(res5e.ok, false);
      assert.equal(res5e.errorCode, expectedCode, `[${caseName}] MUST fail with ${expectedCode}`);
      assert.equal(sync5eCount, 0, `[${caseName}] MUST NOT blindly overwrite or expand allow_slugs`);
      assert.equal(ready5eCount, 0, `[${caseName}] MUST NOT mark scope ready`);
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(gitBase, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.7 Group 6 (P0-9 + P1-1 + Supplement 6): cross-Worker persistent activeOps blocks B & release during timed-out write (peak writes === 1) then recovers, stale KV commit rejected, dropped mark_scope_ready retries idempotently, and GitHub secretsManualRequired survives resume with 0 re-push', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g6-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // 6a: Pause A's underlying write while A's outer RPC times out -> both same-VM B AND independent Worker B2 are rejected,
    //     release_init_lease rejects VAULT_LEASE_OPERATION_STILL_ACTIVE, peak concurrent writes === 1; once A completes, B recovers!
    let sharedKv6 = { default_backend: 'cnb', profiles: [] };
    let activeWriteCount = 0;
    let peakWriteCount = 0;
    let pauseFirstSync = true;
    let syncEnteredResolve = null;
    let releaseUnderlyingSync = null;
    const syncEntered = new Promise((r) => { syncEnteredResolve = r; });
    let underlyingSyncFinishedResolve = null;
    const underlyingSyncFinished = new Promise((r) => { underlyingSyncFinishedResolve = r; });

    let aLeaseCaptured = null;

    const makeHarness6a = () =>
      createBrainHarness({
        kvInitial: sharedKv6,
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const m = String(req.params?.method || 'GET').toUpperCase();
            const u = String(req.params?.url || '');
            if (m === 'GET' && u.endsWith('/acme/r6a')) return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'st-6a', visibility_level: 'Private', default_branch: '' }) } };
            if (m === 'GET' && u.includes('/-/git/branches/')) return { ok: true, result: { status: 404, body: '{}' } };
            if (m === 'GET' && u.includes('/-/git/branches')) return { ok: true, result: { status: 200, body: JSON.stringify([]) } };
            if (m === 'GET' && u.endsWith('/acme/secrets')) return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'sec-6a', visibility_level: 'Private' }) } };
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'cnb/inspect_remote_secrets') {
            return { ok: true, result: { exists: true, hasApiToken: true, matchesLocalGatewayToken: true, repoAllowed: true } };
          }
          if (req.method === 'cnb/sync_secrets') {
            const p = req.params || {};
            if (pauseFirstSync) {
              pauseFirstSync = false;
              aLeaseCaptured = { initOpId: p.initOpId, generation: p.generation, leaseToken: p.leaseToken };
              const beg = await vaultMod.beginInitOp({
                pluginHome: tmpHome,
                scope: p.vaultScope,
                initOpId: p.initOpId,
                generation: p.generation,
                leaseToken: p.leaseToken,
                kind: 'cnb/sync_secrets',
              });
              activeWriteCount += 1;
              peakWriteCount = Math.max(peakWriteCount, activeWriteCount);
              syncEnteredResolve?.();
              (async () => {
                await new Promise((r) => { releaseUnderlyingSync = r; });
                activeWriteCount -= 1;
                await vaultMod.endInitOp({
                  pluginHome: tmpHome,
                  scope: p.vaultScope,
                  initOpId: p.initOpId,
                  generation: p.generation,
                  leaseToken: p.leaseToken,
                  opToken: beg.opToken,
                  outcome: 'completed',
                });
                underlyingSyncFinishedResolve?.();
              })();
              const toErr = new Error('RPC timed out waiting for cnb/sync_secrets');
              toErr.code = 'RPC_TIMEOUT';
              throw toErr;
            }
            activeWriteCount += 1;
            peakWriteCount = Math.max(peakWriteCount, activeWriteCount);
            activeWriteCount -= 1;
            return { ok: true, result: { synced: true } };
          }
          if (req.method === 'cnb/bootstrap_repo') return { ok: true, result: { written: ['.cnb.yml'] } };
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

    const rpc6 = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g6-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    const params6a = {
      backend: 'cnb',
      owner: 'acme',
      repoName: 'r6a',
      profileId: 'p-6a',
      vaultMode: 'isolated',
      vaultScope: 'sc-6a',
      vaultPlatformToken: 'tok-6a',
    };

    const h6a = makeHarness6a();
    const resA = await rpc6(h6a, 'ui/init_repo', params6a);
    await syncEntered;
    assert.equal(resA.ok, false, 'Outer A call timed out');
    assert.ok(aLeaseCaptured && aLeaseCaptured.leaseToken);

    await assert.rejects(
      () => vaultMod.releaseInitLease({ pluginHome: tmpHome, scope: 'sc-6a', ...aLeaseCaptured }),
      (err) => err?.code === 'VAULT_LEASE_OPERATION_STILL_ACTIVE',
    );
    const resBSameVm = await rpc6(h6a, 'ui/init_repo', params6a);
    assert.equal(resBSameVm.ok, false);
    assert.equal(resBSameVm.errorCode, 'VAULT_INIT_IN_PROGRESS');

    const h6bIndependent = makeHarness6a();
    const resB2 = await rpc6(h6bIndependent, 'ui/init_repo', params6a);
    assert.equal(resB2.ok, false);
    assert.equal(resB2.errorCode, 'VAULT_INIT_IN_PROGRESS');
    assert.equal(peakWriteCount, 1, 'Peak concurrent writes MUST === 1 while A is draining');

    releaseUnderlyingSync();
    await underlyingSyncFinished;
    const resBRecover = await rpc6(h6a, 'ui/init_repo', params6a);
    assert.equal(resBRecover.ok, true, 'Once A finishes activeOp, B MUST cleanly recover and complete');
    assert.equal(peakWriteCount, 1);

    // 6b: Stale KV commit from superseded lease is rejected by begin_init_op (INIT_OWNERSHIP_CONFLICT) before touching /kv!
    const init6b = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'sc-6b',
      mode: 'file-encrypted',
      ownerProfileId: 'p-6b',
      createOnly: true,
      initJournal: { ownerProfileId: 'p-6b', boundBackend: 'cnb', boundRepo: 'acme/r6b', targetBranch: 'main' },
      initialSecrets: { cnb_token: 'tok-6b' },
    });
    await assert.rejects(
      () =>
        vaultMod.beginInitOp({
          pluginHome: tmpHome,
          scope: 'sc-6b',
          initOpId: init6b.initOpId,
          generation: init6b.generation,
          leaseToken: 'stale-wrong-lease-token',
          kind: 'kv_commit',
        }),
      (err) => err?.code === 'INIT_OWNERSHIP_CONFLICT',
    );
    await vaultMod.releaseInitLease({ pluginHome: tmpHome, scope: 'sc-6b', initOpId: init6b.initOpId, generation: init6b.generation, leaseToken: init6b.leaseToken });

    // 6c: mark_scope_ready succeeds on disk (lastCompletedInitOpId persisted), response dropped -> retry returns alreadyCompletedSameOp:true (0 re-push, NO VAULT_SCOPE_ALREADY_READY!)
    let dropReadyOnce = true;
    let syncCount6c = 0;
    let sharedKv6c = { default_backend: 'cnb', profiles: [] };
    const makeHarness6c = () =>
      createBrainHarness({
        kvInitial: sharedKv6c,
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const u = String(req.params?.url || '');
            if (u.endsWith('/acme/r6c')) return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'st-6c', visibility_level: 'Private', default_branch: '' }) } };
            if (u.includes('/-/git/branches/')) return { ok: true, result: { status: 404, body: '{}' } };
            if (u.includes('/-/git/branches')) return { ok: true, result: { status: 200, body: JSON.stringify([]) } };
            if (u.endsWith('/acme/secrets')) return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'sec-6c', visibility_level: 'Private' }) } };
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'cnb/sync_secrets') {
            syncCount6c += 1;
            return { ok: true, result: { synced: true } };
          }
          if (req.method === 'cnb/bootstrap_repo') return { ok: true, result: { written: ['.cnb.yml'] } };
          if (req.method === 'vault/mark_scope_ready' && dropReadyOnce) {
            dropReadyOnce = false;
            await workerMod.handleRpcMethod('vault/mark_scope_ready', req.params || {}, { _pluginHome: tmpHome });
            return { ok: false, errorCode: 'IPC_DROPPED', message: 'simulated dropped response after mark_scope_ready committed' };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

    const params6c = { backend: 'cnb', owner: 'acme', repoName: 'r6c', profileId: 'p-6c', vaultMode: 'isolated', vaultScope: 'sc-6c', vaultPlatformToken: 'tok-6c' };
    const h6c1 = makeHarness6c();
    const dropRes = await rpc6(h6c1, 'ui/init_repo', params6c);
    assert.equal(dropRes.ok, false);
    assert.equal(syncCount6c, 1);
    sharedKv6c = structuredClone(h6c1.getKv());

    const h6c2 = makeHarness6c();
    const idempRes = await rpc6(h6c2, 'ui/init_repo', params6c);
    assert.equal(idempRes.ok, true, 'Retry after dropped mark_scope_ready MUST short-circuit idempotently (NO VAULT_SCOPE_ALREADY_READY)');
    assert.equal(idempRes.result.alreadyCompletedSameOp, true);
    assert.equal(syncCount6c, 1, 'Idempotent retry MUST perform 0 extra secret pushes');

    // 6d (P1-1): GitHub manual_sync_required persisted in buildPublicJournalSnapshot().steps.secretsManualRequired -> resume keeps flag & 0 re-push!
    let ghSyncCount = 0;
    let failKvOnce = true;
    let sharedKv6d = { default_backend: 'github', profiles: [] };
    const makeHarness6d = () =>
      createBrainHarness({
        kvInitial: sharedKv6d,
        kvFetchOverride: async (init) => {
          if (init.method === 'PUT' && failKvOnce) {
            failKvOnce = false;
            return { ok: false, status: 409, body: '{}' };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const m = String(req.params?.method || 'GET').toUpperCase();
            const u = String(req.params?.url || '');
            if (m === 'GET' && u.endsWith('/repos/octo/gh-man')) {
              return { ok: true, result: { status: 200, body: JSON.stringify({ id: 9064, full_name: 'octo/gh-man', private: true, default_branch: 'main' }) } };
            }
            if (m === 'GET' && u.includes('/branches/main')) return { ok: true, result: { status: 200, body: JSON.stringify({ name: 'main' }) } };
            if (m === 'GET' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, result: { status: 404, body: '{}' } };
            if (m === 'PUT' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, result: { status: 201, body: JSON.stringify({ content: { path: '.devcontainer/devcontainer.json' } }) } };
            if (m === 'GET' && u.includes('/codespaces/machines')) return { ok: true, result: { status: 200, body: JSON.stringify({ machines: [{ name: 'basicLinux32gb', cpus: 4 }] }) } };
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'github/sync_secrets') {
            ghSyncCount += 1;
            return {
              ok: true,
              result: {
                ok: false,
                synced: false,
                status: 'manual_sync_required',
                needsManualSecrets: true,
                secretsUrl: 'https://github.com/octo/gh-man/settings/secrets/codespaces',
                reason: 'gh missing',
              },
            };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

    const params6d = { backend: 'github', owner: 'octo', repoName: 'gh-man', profileId: 'p-gh-man', vaultMode: 'isolated', vaultScope: 'sc-gh-man', vaultPlatformToken: 'ghp-tok-6d' };
    const h6d1 = makeHarness6d();
    const fail6d = await rpc6(h6d1, 'ui/init_repo', params6d);
    assert.equal(fail6d.ok, false);
    assert.equal(ghSyncCount, 1);

    const insp6d = await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: 'sc-gh-man' });
    assert.equal(insp6d.journal.steps.secretsManualRequired, true, 'buildPublicJournalSnapshot MUST expose steps.secretsManualRequired');

    const h6d2 = makeHarness6d();
    const ok6d = await rpc6(h6d2, 'ui/init_repo', params6d);
    assert.equal(ok6d.ok, true);
    assert.equal(ghSyncCount, 1, 'Resume MUST NOT re-push GitHub secrets when secretsManualRequired is already persisted');
    assert.equal(ok6d.result.needsManualSecrets, true);
    assert.equal(ok6d.result.secretsStatus, 'pending_manual_sync');
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.7 Group 7 (P1专项): local-http HTML/permission 404 -> VAULT_HTTP_ERROR, exec-bridge found:true/value:null -> VAULT_CORRUPT_SECRET, fake DELETE 204 -> VAULT_CLEAR_UNVERIFIED, corrupt default vault blocks no-key save, clearApiKey ignores bad URL patch, global_ai.mode & 60-hanzi URL rejected, branch 200 ok:false fails verify, and PUT /kv & bookkeeping 503 propagate KV_WRITE_FAILED', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v057-g7-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  let http404Mode = 'html';
  let httpFakeDelete = false;
  const httpStore = new Map();
  const srv = http.createServer((req, res) => {
    const key = decodeURIComponent(String(req.url || '').split('/').pop() || '');
    if (req.url === '/v1/sys/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ initialized: true, sealed: false }));
      return;
    }
    if (req.method === 'GET') {
      if (httpStore.has(key)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { data: { value: httpStore.get(key) } } }));
        return;
      }
      if (http404Mode === 'html') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html><body>404 Not Found</body></html>');
        return;
      }
      if (http404Mode === 'perm-json') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: ['permission denied'] }));
        return;
      }
      if (http404Mode === 'route-json') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_route' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errors: [] }));
      return;
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}');
        httpStore.set(key, parsed?.data?.value ?? parsed?.value ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === 'DELETE') {
      if (!httpFakeDelete) httpStore.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const prevTokEnv = process.env.CD_G7_VTOK;
  process.env.CD_G7_VTOK = 'tok-g7';

  try {
    // 7a: local-http HTML 404, permission JSON 404, and invalid_route JSON 404 -> VAULT_HTTP_ERROR
    await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'g7-http',
      mode: 'local-http',
      endpoint: `http://127.0.0.1:${port}`,
      tokenEnv: 'CD_G7_VTOK',
      ownerProfileId: 'p-g7-http',
      createOnly: true,
    });
    const httpProv = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'g7-http' });
    for (const m of ['html', 'perm-json', 'route-json']) {
      http404Mode = m;
      await assert.rejects(
        () => httpProv.readSecretStrict('chat_api_key_bundle'),
        (err) => err?.code === 'VAULT_HTTP_ERROR',
        `local-http 404 mode=${m} MUST throw VAULT_HTTP_ERROR instead of missing`,
      );
    }
    http404Mode = 'vault-missing';
    const missRes = await httpProv.readSecretStrict('chat_api_key_bundle');
    assert.equal(missRes.state, 'missing', 'Explicit HashiCorp Vault { errors: [] } 404 is treated as missing');

    // 7c (local-http): Fake DELETE 204 (key remains on readback) -> VAULT_CLEAR_UNVERIFIED + exists:true + blocked:true!
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g7-http', provider: 'deepseek', apiKey: 'sk-stuck-g7', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g7-http-1' });
    httpFakeDelete = true;
    await assert.rejects(
      () => vaultMod.clearChatApiKey({ pluginHome: tmpHome, scope: 'g7-http', clearSeq: 1, minKeyGen: 2 }),
      (err) => err?.code === 'VAULT_CLEAR_UNVERIFIED',
    );
    const stuckSt = await vaultMod.getChatApiKeyStatus({ pluginHome: tmpHome, scope: 'g7-http' });
    assert.equal(stuckSt.exists, true, 'Fake DELETE 204 MUST preserve exists:true');
    assert.equal(stuckSt.blocked, true, 'Fake DELETE 204 MUST preserve blocked:true');
    assert.equal(stuckSt.pushable, false);

    // 7b & 7c (exec-bridge): found:true with value:null -> VAULT_CORRUPT_SECRET; fake delete -> VAULT_CLEAR_UNVERIFIED!
    const bridgeScript = path.join(tmpHome, 'bridge.cjs');
    const bridgeStateFile = path.join(tmpHome, 'bridge-state.json');
    fs.writeFileSync(bridgeStateFile, JSON.stringify({ mode: 'null-found', store: {} }), { mode: 0o600 });
    fs.writeFileSync(
      bridgeScript,
      [
        '#!/usr/bin/env node',
        "const fs = require('fs');",
        `const stFile = ${JSON.stringify(bridgeStateFile)};`,
        "const state = JSON.parse(fs.readFileSync(stFile, 'utf8'));",
        "let raw = '';",
        "process.stdin.on('data', (c) => { raw += c; });",
        "process.stdin.on('end', () => {",
        "  const req = JSON.parse(raw || '{}');",
        "  const op = req.op || req.action;",
        "  if (op === 'get') {",
        "    if (state.mode === 'null-found') { process.stdout.write(JSON.stringify({ ok: true, found: true, value: null })); return; }",
        "    if (Object.prototype.hasOwnProperty.call(state.store, req.key)) { process.stdout.write(JSON.stringify({ ok: true, found: true, value: state.store[req.key] })); return; }",
        "    process.stdout.write(JSON.stringify({ ok: true, found: false })); return;",
        "  }",
        "  if (op === 'set') { state.store[req.key] = req.value; fs.writeFileSync(stFile, JSON.stringify(state)); process.stdout.write(JSON.stringify({ ok: true })); return; }",
        "  if (op === 'delete') { if (state.mode !== 'fake-delete') { delete state.store[req.key]; fs.writeFileSync(stFile, JSON.stringify(state)); } process.stdout.write(JSON.stringify({ ok: true })); return; }",
        "  process.stdout.write(JSON.stringify({ ok: true, healthy: true, keys: {} }));",
        "});",
      ].join('\n'),
      { mode: 0o700 },
    );
    const ebScopeDir = path.join(tmpHome, 'vaults', 'g7-eb');
    fs.mkdirSync(ebScopeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(ebScopeDir, 'provider.json'),
      JSON.stringify({
        schemaVersion: 1,
        scope: 'g7-eb',
        provider: 'local-vault',
        mode: 'exec-bridge',
        enabled: true,
        allowedCommands: [bridgeScript],
        command: bridgeScript,
      }),
      { mode: 0o600 },
    );
    const ebProv = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'g7-eb' });
    await assert.rejects(
      () => ebProv.readSecretStrict('chat_api_key_bundle'),
      (err) => err?.code === 'VAULT_CORRUPT_SECRET',
      'exec-bridge found:true with value:null MUST throw VAULT_CORRUPT_SECRET',
    );
    fs.writeFileSync(bridgeStateFile, JSON.stringify({ mode: 'normal', store: {} }), { mode: 0o600 });
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g7-eb', provider: 'deepseek', apiKey: 'sk-eb-stuck', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g7-eb-1' });
    const curEb = JSON.parse(fs.readFileSync(bridgeStateFile, 'utf8'));
    fs.writeFileSync(bridgeStateFile, JSON.stringify({ mode: 'fake-delete', store: curEb.store }), { mode: 0o600 });
    await assert.rejects(
      () => vaultMod.clearChatApiKey({ pluginHome: tmpHome, scope: 'g7-eb', clearSeq: 1, minKeyGen: 2 }),
      (err) => err?.code === 'VAULT_CLEAR_UNVERIFIED',
    );
    const ebStuck = await vaultMod.getChatApiKeyStatus({ pluginHome: tmpHome, scope: 'g7-eb' });
    assert.equal(ebStuck.exists, true);
    assert.equal(ebStuck.blocked, true);

    // 7d..7h: main.js P1 checks
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-def-before-corrupt', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g7-def-1' });
    const defSecPath = path.join(tmpHome, 'vaults', 'default', 'secrets.enc');
    const savedGoodEnc = fs.readFileSync(defSecPath, 'utf8');
    fs.writeFileSync(defSecPath, '{NOT-VALID-JSON', { mode: 0o600 });

    let kvPutBehavior = 'ok'; // 'ok' | 'throw' | 'second-503'
    let kvPutCount = 0;

    const h7 = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p7',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p7', label: 'P7', backend: 'cnb', repo: 'acme/p7', branch: 'main', port: 18866 }],
      },
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') {
          kvPutCount += 1;
          if (kvPutBehavior === 'throw') throw new Error('ECONNRESET kv host');
          if (kvPutBehavior === 'second-409' && kvPutCount >= 2) return { ok: false, status: 409, body: '{}' };
        }
        return null;
      },
      nodeHandler: async (req) => {
        try {
          const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
          return { ok: true, result: r };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
        }
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u === 'https://api.cnb.cool/acme/bad-branch') {
          return { ok: true, status: 200, body: JSON.stringify({ id: 'bb-1', visibility_level: 'Private', default_branch: 'main' }) };
        }
        if (u.includes('/acme/bad-branch/-/git/branches/main')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: false, errcode: 403, name: 'main' }) };
        }
        if (u === 'https://api.github.com/repos/octo/bad-branch-gh') {
          return { ok: true, status: 200, body: JSON.stringify({ id: 777, private: true, default_branch: 'main' }) };
        }
        if (u.includes('/repos/octo/bad-branch-gh/branches/main')) {
          return { ok: true, status: 200, body: JSON.stringify({ error: 'denied', name: 'main' }) };
        }
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [{ sn: 'sn-p7', slug: 'acme/p7', branch: 'main', status: 'running', business_id: 'biz-p7' }],
              total: 1,
              has_more: false,
            }),
          };
        }
        if (u === 'https://biz-p7-18866.cnb.run/chat/config' && req.method === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b7', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        if (u === 'https://biz-p7-18866.cnb.run/runtime/mode') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'cloud', chatPersistPolicy: 'default', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b7', modeEpoch: 3 } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });

    const rpc7 = (method, params) =>
      new Promise((resolve) => {
        const ch = new h7.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g7-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // 7d: Corrupt default Vault + save_ai_config without new key -> propagates VAULT_CORRUPT (NEVER ok:true!)
    const corruptSaveRes = await rpc7('ui/save_ai_config', { global_ai: { enabled: true, model: 'deepseek-reasoner' } });
    assert.equal(corruptSaveRes.ok, false, 'No-key save MUST propagate default Vault corruption');
    assert.equal(corruptSaveRes.errorCode, 'VAULT_CORRUPT');

    fs.writeFileSync(defSecPath, savedGoodEnc, { mode: 0o600 });

    // 7e: clearApiKey:true ignores ALL attached config patches (including illegal URL & custom provider)
    const beforeClearAi = structuredClone(h7.getKv().global_ai);
    const clrWithJunk = await rpc7('ui/save_ai_config', {
      clearApiKey: true,
      global_ai: { enabled: false, provider: 'custom', baseUrl: 'http://user:pass@evil.test/?q=1', model: 'hijacked-model', mode: 'disabled' },
    });
    assert.equal(clrWithJunk.ok, true);
    assert.deepEqual(h7.getKv().global_ai, beforeClearAi, 'clearApiKey:true MUST ignore ALL attached config patches and never write illegal URL');

    // 7f: global_ai.mode='disabled'|'inherit-global', enabled:false with credentialed URL, and 60-hanzi post-encoding >512 URL
    for (const badMode of ['disabled', 'inherit-global']) {
      const rMode = await rpc7('ui/save_ai_config', { global_ai: { mode: badMode, enabled: true, provider: 'deepseek' } });
      assert.equal(rMode.ok, false);
      assert.equal(rMode.errorCode, 'INVALID_ARGUMENT', `global_ai.mode=${badMode} MUST be rejected`);
    }
    const rDisCred = await rpc7('ui/save_ai_config', { global_ai: { enabled: false, baseUrl: 'https://user:pass@api.deepseek.com/v1' } });
    assert.equal(rDisCred.ok, false);
    assert.equal(rDisCred.errorCode, 'INVALID_AI_BASE_URL', 'enabled:false with non-empty credentialed URL MUST be rejected');

    const hanzi60Url = `https://example.com/${'中'.repeat(60)}`;
    assert.ok(hanzi60Url.length < 100 && new URL(hanzi60Url).toString().length > 512);
    const rHanzi = await rpc7('ui/save_ai_config', { global_ai: { enabled: true, provider: 'custom', baseUrl: hanzi60Url } });
    assert.equal(rHanzi.ok, false);
    assert.equal(rHanzi.errorCode, 'INVALID_AI_BASE_URL', '60-hanzi URL exceeding 512 chars after encoding MUST be rejected');

    // 7g: verifyExactBranch rejects HTTP 200 error bodies ({ ok:false, errcode:403 } / { error:'denied' })
    const cnbBadBranch = await rpc7('ui/inspect_existing_repo', { backend: 'cnb', repo: 'acme/bad-branch', branch: 'main' });
    assert.equal(cnbBadBranch.ok, true);
    assert.equal(cnbBadBranch.result.probeState, 'probe_failed', 'CNB branch HTTP 200 ok:false/errcode MUST NOT verify');
    const ghBadBranch = await rpc7('ui/inspect_existing_repo', { backend: 'github', repo: 'octo/bad-branch-gh', branch: 'main' });
    assert.equal(ghBadBranch.ok, true);
    assert.equal(ghBadBranch.result.probeState, 'probe_failed', 'GitHub branch HTTP 200 error body MUST NOT verify');

    // 7h: Business errors keep their own code, secondary bookkeeping PUT /kv 503 propagates KV_WRITE_FAILED,
    //     and PUT /kv network throw with unchanged GET /kv triggers WAL quarantine (KV_WRITE_OUTCOME_UNKNOWN)!
    const bizErrRes = await rpc7('ui/update_preferences', { global_ai: { enabled: true, provider: 'custom', baseUrl: 'https://bad?x=1' } });
    assert.equal(bizErrRes.ok, false);
    assert.equal(bizErrRes.errorCode, 'INVALID_AI_BASE_URL', 'Business validation errors MUST NOT be misclassified as KV_WRITE_FAILED');

    kvPutCount = 0;
    kvPutBehavior = 'second-409';
    const bookkeepConflictRes = await rpc7('ui/update_preferences', { hybrid_mode_enabled: false });
    assert.equal(bookkeepConflictRes.ok, false);
    assert.equal(bookkeepConflictRes.errorCode, 'KV_WRITE_CONFLICT', 'Secondary bookkeeping PUT /kv 409 MUST propagate KV_WRITE_CONFLICT and release lock');

    kvPutBehavior = 'throw';
    const kvThrowRes = await rpc7('ui/update_preferences', { auto_overlay: false });
    assert.equal(kvThrowRes.ok, false);
    assert.equal(kvThrowRes.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN', 'PUT /kv fetch throw with unconfirmed outcome MUST quarantine and propagate KV_WRITE_OUTCOME_UNKNOWN');
  } finally {
    srv.close();
    if (prevTokEnv === undefined) delete process.env.CD_G7_VTOK;
    else process.env.CD_G7_VTOK = prevTokEnv;
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ============================================================================
// v0.5.8 Regression Suites (5 P0 + 4 Pre-review Hard Constraints + 4 P1 Groups)
// ============================================================================

test('v0.5.8 Group 1 (P0-1 + Constraint 4 + P1-4 receipt conflict): /status baselineMode detects same-mode hybrid DELETE E->E+1 during ticket minting (0 writes), missing /status runtimeMode calls GET /runtime/mode BEFORE /viewer-ticket, pending+DELETE revoke returning E+2 or reboot keeps revoke receipt but aborts writes (MODE_EPOCH_DRIFT_DURING_REVOKE), and Worker rejects two-layer conflicting/spliced receipts', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v058-g1-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // 1a: /status returns hybrid@2 -> during /viewer-ticket, DELETE advances container to hybrid@3 (still hybrid!) -> old opUp aborts with 0 mode writes & 0 AI pushes
    let mode1a = { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', modeBootId: 'boot-1a', modeEpoch: 2 };
    let postMode1a = 0;
    let pushAi1a = 0;
    const h1a = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-1a',
        hybrid_mode_enabled: true,
        hybrid_intent_gen: 1,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-1a', label: 'P1A', backend: 'cnb', repo: 'acme/p1a', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 1 } };
        if (req.method === 'vault/push_chat_config') {
          pushAi1a += 1;
          return { ok: true, result: { ok: true } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-1a', slug: 'acme/p1a', branch: 'main', status: 'running', business_id: 'biz-1a' }], total: 1, has_more: false }) };
        }
        if (u === 'https://api.cnb.cool/acme/p1a') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u === 'https://biz-1a-18866.cnb.run/health') return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u === 'https://biz-1a-18866.cnb.run/status') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { ...mode1a } }) };
        }
        if (u === 'https://biz-1a-18866.cnb.run/viewer-ticket') {
          // Simulate interleaved DELETE /chat/config during ticket minting (same hostMode='hybrid', epoch 2 -> 3!)
          mode1a = { ...mode1a, modeEpoch: 3 };
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-1a', viewerPath: '/viewer?ticket=tk-1a' }) };
        }
        if (u === 'https://biz-1a-18866.cnb.run/runtime/mode' && (!req.method || req.method === 'GET')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...mode1a } }) };
        }
        if (u === 'https://biz-1a-18866.cnb.run/runtime/mode' && req.method === 'POST') {
          postMode1a += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...mode1a, modeEpoch: mode1a.modeEpoch + 1 } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const up1a = await h1a.callTool('clouddive_up', { profile: 'p-1a', open: false });
    assert.equal(up1a.resMsg.ok, true);
    assert.equal(postMode1a, 0, 'Same-mode hybrid DELETE E->E+1 during ticket minting MUST result in 0 POST /runtime/mode');
    assert.equal(pushAi1a, 0, 'Same-mode hybrid DELETE E->E+1 during ticket minting MUST result in 0 AI pushes');
    assert.equal(up1a.resMsg.result.runtimeModeSynced, false);
    assert.equal(up1a.resMsg.result.runtimeModeCode, 'MODE_EPOCH_DRIFT');
    assert.equal(up1a.resMsg.result.aiConfigInjected, false);

    // 1b: /status omits runtimeMode -> GET /runtime/mode MUST execute strictly BEFORE POST /viewer-ticket!
    const order1b = [];
    let mode1b = { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', modeBootId: 'boot-1b', modeEpoch: 4 };
    let postMode1b = 0;
    let pushAi1b = 0;
    const h1b = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-1b',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-1b', label: 'P1B', backend: 'cnb', repo: 'acme/p1b', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 1 } };
        if (req.method === 'vault/push_chat_config') {
          pushAi1b += 1;
          return { ok: true, result: { ok: true } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-1b', slug: 'acme/p1b', branch: 'main', status: 'running', business_id: 'biz-1b' }], total: 1, has_more: false }) };
        }
        if (u === 'https://api.cnb.cool/acme/p1b') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u === 'https://biz-1b-18866.cnb.run/health') return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u === 'https://biz-1b-18866.cnb.run/status') {
          order1b.push('status');
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true }) }; // no runtimeMode!
        }
        if (u === 'https://biz-1b-18866.cnb.run/runtime/mode' && (!req.method || req.method === 'GET')) {
          order1b.push('get_mode');
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...mode1b } }) };
        }
        if (u === 'https://biz-1b-18866.cnb.run/viewer-ticket') {
          order1b.push('viewer_ticket');
          mode1b = { ...mode1b, modeEpoch: 5 };
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-1b', viewerPath: '/viewer?ticket=tk-1b' }) };
        }
        if (u === 'https://biz-1b-18866.cnb.run/runtime/mode' && req.method === 'POST') {
          postMode1b += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...mode1b } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const up1b = await h1b.callTool('clouddive_up', { profile: 'p-1b', open: false });
    assert.equal(up1b.resMsg.ok, true);
    assert.ok(order1b.indexOf('get_mode') >= 0 && order1b.indexOf('get_mode') < order1b.indexOf('viewer_ticket'), `GET /runtime/mode MUST run before POST /viewer-ticket; order=${order1b.join(',')}`);
    assert.equal(postMode1b, 0);
    assert.equal(pushAi1b, 0);
    assert.equal(up1b.resMsg.result.runtimeModeCode, 'MODE_EPOCH_DRIFT');

    // 1c: pending + interleaved DELETE (or container reboot) -> active revoke STILL runs & records receipt,
    //     but revoke returns E+2 (or new bootId) != baseline+1 -> ABORTS subsequent mode write & AI push (MODE_EPOCH_DRIFT_DURING_REVOKE)!
    for (const driftKind of ['epoch+2', 'boot-changed']) {
      let revokeCalls = 0;
      let postMode1c = 0;
      let pushAi1c = 0;
      const h1c = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-1c',
          hybrid_mode_enabled: true,
          global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
          pending_ai_revocations_seq: 1,
          pending_ai_revocations: {
            'p-1c': { gen: 1, scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', updatedAt: Date.now() },
          },
          profiles: [{ id: 'p-1c', label: 'P1C', backend: 'cnb', repo: 'acme/p1c', branch: 'main', port: 18866 }],
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 1 } };
          if (req.method === 'vault/push_chat_config') {
            pushAi1c += 1;
            return { ok: true, result: { ok: true } };
          }
          return { ok: true, result: {} };
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-1c', slug: 'acme/p1c', branch: 'main', status: 'running', business_id: 'biz-1c' }], total: 1, has_more: false }) };
          }
          if (u === 'https://api.cnb.cool/acme/p1c') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
          if (u === 'https://biz-1c-18866.cnb.run/health') return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
          if (u === 'https://biz-1c-18866.cnb.run/status') {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-base', modeEpoch: 1 } }),
            };
          }
          if (u === 'https://biz-1c-18866.cnb.run/viewer-ticket') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-1c', viewerPath: '/viewer?ticket=tk-1c' }) };
          }
          if (u === 'https://biz-1c-18866.cnb.run/chat/config' && req.method === 'POST') {
            revokeCalls += 1;
            const retBoot = driftKind === 'boot-changed' ? 'boot-restarted' : 'boot-base';
            const retEpoch = driftKind === 'boot-changed' ? 2 : 3; // E+2 (1 -> DELETE -> 2 -> revoke -> 3)
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                ok: true,
                cleared: true, watermarkRecorded: true,
                modeBootId: retBoot,
                modeEpoch: retEpoch,
                runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: retBoot, modeEpoch: retEpoch },
                persistence: { mode: 'memory', persisted: false },
              }),
            };
          }
          if (u === 'https://biz-1c-18866.cnb.run/runtime/mode' && req.method === 'POST') {
            postMode1c += 1;
            return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });
      const up1c = await h1c.callTool('clouddive_up', { profile: 'p-1c', open: false });
      assert.equal(up1c.resMsg.ok, true);
      assert.equal(revokeCalls, 1, `Active revoke MUST still run on ${driftKind}`);
      assert.equal(up1c.resMsg.result.revocation?.ok, true, `Revocation receipt MUST be recorded on ${driftKind}`);
      assert.ok(h1c.getKv().pending_ai_revocations['p-1c']?.obligations?.[0]?.clearedSns?.includes('sn-1c'), `Single-sn revocation receipt MUST be persisted on ${driftKind}`);
      assert.equal(postMode1c, 0, `POST /runtime/mode MUST be aborted on ${driftKind}`);
      assert.equal(pushAi1c, 0, `AI push MUST be aborted on ${driftKind}`);
      assert.equal(up1c.resMsg.result.runtimeModeCode, 'MODE_EPOCH_DRIFT_DURING_REVOKE');
      assert.equal(up1c.resMsg.result.aiInjectErrorCode, 'MODE_EPOCH_DRIFT_DURING_REVOKE');
    }

    // 1d (P1-4): Worker opVaultPushChatConfig rejects two-layer conflicting or spliced modeBootId/modeEpoch receipts!
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-v058-g1d', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'v058-g1d-1' });
    for (const badPayload of [
      { ok: true, modeBootId: 'boot-OK', modeEpoch: 3, runtimeMode: { modeBootId: 'boot-EVIL', modeEpoch: 3 }, persistence: { mode: 'memory', persisted: false } },
      { ok: true, modeBootId: 'boot-OK', modeEpoch: 3, runtimeMode: { modeBootId: 'boot-OK', modeEpoch: 9 }, persistence: { mode: 'memory', persisted: false } },
      { ok: true, modeBootId: 'boot-OK', runtimeMode: { modeEpoch: 3 }, persistence: { mode: 'memory', persisted: false } },
      { ok: true, modeEpoch: 3, runtimeMode: { modeBootId: 'boot-OK' }, persistence: { mode: 'memory', persisted: false } },
    ]) {
      const r = await workerMod.opVaultPushChatConfig(
        {
          baseUrl: 'https://biz-1d-18866.cnb.run',
          viewerTicket: 'tk-1d',
          provider: 'deepseek',
          model: 'deepseek-chat',
          persistMode: 'memory',
          expectedBootId: 'boot-OK',
          expectedModeEpoch: 3,
        },
        {
          _pluginHome: tmpHome,
          _transportFn: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(badPayload) }),
        },
      );
      assert.equal(r.ok, false, `Conflicting/spliced receipt MUST fail: ${JSON.stringify(badPayload)}`);
      assert.equal(r.code, 'WEAK_INJECTION_RECEIPT');
    }
    const okRmOnly = await workerMod.opVaultPushChatConfig(
      {
        baseUrl: 'https://biz-1d-18866.cnb.run',
        viewerTicket: 'tk-1d',
        provider: 'deepseek',
        model: 'deepseek-chat',
        persistMode: 'memory',
        expectedBootId: 'boot-OK',
        expectedModeEpoch: 3,
      },
      {
        _pluginHome: tmpHome,
        _transportFn: async () => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true, runtimeMode: { modeBootId: 'boot-OK', modeEpoch: 3 }, persistence: { mode: 'memory', persisted: false } }),
        }),
      },
    );
    assert.equal(okRmOnly.ok, true, 'Single canonical runtimeMode layer with matching version succeeds');
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.8 Group 2 (P0-2 + Constraints 1 & 2): cross-VM _kv.lock serializes concurrent VMs at GET /kv boundary with monotonic _kvRev & zero auto-rebind, single atomic config+reserve write, recoverable pendingClear without double-bumping minKeyGen, ahead clearSeq rejected at Worker, and stale/delayed clear skips local delete AND gateway revocation across all 3 clear entries', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v058-g2-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // 2a: Two VMs sharing KV store + shared tmpHome (_kv.lock) forced to collide at GET /kv read boundary!
    let sharedKv = {
      _kvRev: 0,
      default_backend: 'cnb',
      defaultProfileId: 'p-g2',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', injectOnBoot: true },
      profiles: [{ id: 'p-g2', label: 'PG2', backend: 'cnb', repo: 'acme/pg2', branch: 'main', port: 18866 }],
    };
    let inCriticalCount = 0;
    let maxCriticalCount = 0;
    let putKvCount = 0;

    const mkSharedKvHarness = ({ delayOnKvGetMs = 0, nodeWrap = null, fetchWrap = null } = {}) =>
      createBrainHarness({
        kvInitial: sharedKv,
        kvFetchOverride: async (init) => {
          const m = String(init?.method || 'GET').toUpperCase();
          if (m === 'GET') {
            if (delayOnKvGetMs > 0) await new Promise((r) => setTimeout(r, delayOnKvGetMs));
            return { ok: true, status: 200, json: async () => structuredClone(sharedKv) };
          }
          if (m === 'PUT') {
            putKvCount += 1;
            sharedKv = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 204, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (typeof nodeWrap === 'function') {
            const over = await nodeWrap(req);
            if (over !== undefined) return over;
          }
          try {
            const res = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
            return { ok: true, result: res };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async (req) => {
          if (typeof fetchWrap === 'function') {
            const over = await fetchWrap(req);
            if (over !== undefined) return over;
          }
          const u = String(req.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [], total: 0, has_more: false }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

    const rpcG2 = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g2-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => {
          if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data);
        };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    const vm1 = mkSharedKvHarness({ delayOnKvGetMs: 35 });
    const vm2 = mkSharedKvHarness({ delayOnKvGetMs: 35 });
    const [r1, r2] = await Promise.all([
      rpcG2(vm1, 'ui/update_preferences', { auto_overlay: false }),
      rpcG2(vm2, 'ui/update_preferences', { hybrid_compact_bar: false }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(sharedKv.auto_overlay, false, 'VM1 update MUST NOT be overwritten by VM2');
    assert.equal(sharedKv.hybrid_compact_bar, false, 'VM2 update MUST NOT be overwritten by VM1');
    assert.ok(sharedKv._kvRev >= 2, 'Monotonic _kvRev MUST advance without lost updates');

    // 2b: Single atomic config + reserve write in ui/save_ai_config (1 PUT /kv before vault/set_chat_api_key, NOT 2!)
    let putsBeforeSetKey = 0;
    let sawSetKey = false;
    putKvCount = 0;
    const vmAtomic = mkSharedKvHarness({
      nodeWrap: async (req) => {
        if (req.method === 'vault/set_chat_api_key') {
          putsBeforeSetKey = putKvCount;
          sawSetKey = true;
        }
        return undefined;
      },
    });
    const saveK1 = await rpcG2(vmAtomic, 'ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-reasoner' },
      apiKey: 'sk-v058-k1',
    });
    assert.equal(saveK1.ok, true);
    assert.equal(sawSetKey, true);
    assert.equal(putsBeforeSetKey, 1, 'Config update + keyGen reservation MUST occur in ONE single atomic PUT /kv before set_chat_api_key');
    assert.equal(sharedKv.global_ai.model, 'deepseek-reasoner');

    // Also verify waiting save does NOT auto-rebind to newer clearSeq (CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR)!
    let holdClearLock = true;
    let clearEnteredResolve = null;
    let releaseClearAfterBump = null;
    const clearEntered = new Promise((r) => { clearEnteredResolve = r; });
    const vmClear = mkSharedKvHarness({
      nodeWrap: async (req) => {
        if (req.method === 'vault/clear_chat_api_key' && holdClearLock) {
          holdClearLock = false;
          clearEnteredResolve?.();
          await new Promise((r) => { releaseClearAfterBump = r; });
        }
        return undefined;
      },
    });
    // Start a clear that bumps KV clearSeq 0 -> 1, while vmStaleSave entered when clearSeq was still 0
    let pauseStaleBeforeAcquire = true;
    let staleAtEntryResolve = null;
    let releaseStaleAfterClearKv = null;
    const staleAtEntry = new Promise((r) => { staleAtEntryResolve = r; });
    const vmStaleSave = mkSharedKvHarness({
      nodeWrap: async (req) => {
        if (req.method === 'vault/acquire_kv_lock' && pauseStaleBeforeAcquire) {
          pauseStaleBeforeAcquire = false;
          staleAtEntryResolve?.();
          await new Promise((r) => { releaseStaleAfterClearKv = r; });
        }
        return undefined;
      },
    });
    const staleSaveP = rpcG2(vmStaleSave, 'ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'deepseek', model: 'stale-model' },
      apiKey: 'sk-stale-rebind-attempt',
    });
    await staleAtEntry;
    const clearP = rpcG2(vmClear, 'ui/clear_ai_key', { scope: 'default' });
    await clearEntered;
    releaseClearAfterBump();
    const clearOk = await clearP;
    assert.equal(clearOk.ok, true);
    assert.equal(sharedKv.ai_key_push_gates.default.clearSeq, 1);

    releaseStaleAfterClearKv();
    const staleSaveRes = await staleSaveP;
    assert.equal(staleSaveRes.ok, false, 'Old save captured at clearSeq=0 MUST NOT auto-rebind onto clearSeq=1');
    assert.equal(staleSaveRes.errorCode, 'CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR');
    assert.equal(sharedKv.global_ai.model, 'deepseek-reasoner', 'Aborted old save MUST NOT overwrite global_ai');

    // 2c: Recoverable clear when KV advanced clearSeq (1 -> 2) but first RPC NEVER reached Worker!
    // Worker rejects ahead expectedClearSeq=2 with CHAT_KEY_CLEAR_PENDING_REPLAY,
    // and next save replays exact (clearSeq=2, minKeyGen) without double-bumping minKeyGen!
    let dropFirstClearRpc = true;
    const vmDropClear = mkSharedKvHarness({
      nodeWrap: async (req) => {
        if (req.method === 'vault/clear_chat_api_key' && dropFirstClearRpc) {
          dropFirstClearRpc = false;
          return { ok: false, errorCode: 'IPC_DROPPED', message: 'simulated IPC drop before Worker received clear' };
        }
        return undefined;
      },
    });
    const droppedClearRes = await rpcG2(vmDropClear, 'ui/clear_ai_key', { scope: 'default' });
    assert.equal(droppedClearRes.ok, false);
    const kvGateAfterDrop = sharedKv.ai_key_push_gates.default;
    assert.equal(kvGateAfterDrop.clearSeq, 2);
    assert.equal(kvGateAfterDrop.pendingClear?.clearSeq, 2);
    const expectedMinGen2 = kvGateAfterDrop.minKeyGen;
    assert.equal(vaultMod.readChatKeyState({ pluginHome: tmpHome, scope: 'default' }).clearSeq, 1, 'Worker still lags at clearSeq=1');

    // Direct ahead setChatApiKey (expectedClearSeq=2 > Worker clearSeq=1) MUST be rejected!
    await assert.rejects(
      () =>
        vaultMod.setChatApiKey({
          pluginHome: tmpHome,
          scope: 'default',
          provider: 'deepseek',
          apiKey: 'sk-ahead-rejected',
          expectedClearSeq: 2,
          minKeyGen: expectedMinGen2,
          keyGen: expectedMinGen2 + 1,
          saveOpId: 'v058-g2c-ahead',
        }),
      (err) => err?.code === 'CHAT_KEY_CLEAR_PENDING_REPLAY',
    );

    // Replaying exact (clearSeq=2, minKeyGen=expectedMinGen2) twice directly on Worker MUST NOT double-bump minKeyGen!
    const rep1 = await vaultMod.clearChatApiKey({ pluginHome: tmpHome, scope: 'default', clearSeq: 2, minKeyGen: expectedMinGen2 });
    assert.equal(rep1.minKeyGen, expectedMinGen2, 'Worker MUST NOT double-bump KV minKeyGen');
    const rep2 = await vaultMod.clearChatApiKey({ pluginHome: tmpHome, scope: 'default', clearSeq: 2, minKeyGen: expectedMinGen2 });
    assert.equal(rep2.alreadyCleared, true);
    assert.equal(rep2.minKeyGen, expectedMinGen2, 'Idempotent replay MUST NOT bump minKeyGen');

    // Reset Worker state back to clearSeq=1 to test automatic recovery inside ui/save_ai_config (K2)!
    const stateFile2c = path.join(tmpHome, 'vaults', 'default', '.chat-key-state.json');
    const stDoc2c = JSON.parse(fs.readFileSync(stateFile2c, 'utf8'));
    stDoc2c.clearSeq = 1;
    stDoc2c.minKeyGen = 2;
    fs.writeFileSync(stateFile2c, JSON.stringify(stDoc2c, null, 2), { mode: 0o600 });

    const vmRecoverSave = mkSharedKvHarness();
    const saveK2 = await rpcG2(vmRecoverSave, 'ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' },
      apiKey: 'sk-v058-k2-recovered',
    });
    assert.equal(saveK2.ok, true, `K2 save MUST recover pending clear and succeed: ${saveK2.error || ''}`);
    assert.equal(sharedKv.ai_key_push_gates.default.blocked, false);
    assert.equal(sharedKv.ai_key_push_gates.default.pendingClear, null);
    assert.equal(vaultMod.readChatKeyState({ pluginHome: tmpHome, scope: 'default' }).clearSeq, 2);
    assert.equal(await vaultMod.readChatApiKeyInternal({ pluginHome: tmpHome, scope: 'default' }), 'sk-v058-k2-recovered');

    // 2d: Delayed/stale clear hitting new K2 across ALL 3 clear entries (ui/clear_ai_key, ui/save_ai_config clearApiKey:true, ui/clear_scope_chat_api_key):
    //     local K2 stays intact AND gateway revocation === 0!
    // Create an isolated scope & profile too so all 3 entries have live running instances
    await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: 'iso-g2',
      mode: 'file-encrypted',
      ownerProfileId: 'p-iso-g2',
      createOnly: true,
      initialSecrets: { cnb_token: 'tok-iso-g2', clouddive_api_token: 'gw-iso-g2-token-1234567890' },
    });
    sharedKv.profiles.push({
      id: 'p-iso-g2',
      label: 'IsoG2',
      backend: 'cnb',
      repo: 'acme/iso-g2',
      branch: 'main',
      port: 18866,
      vaultMode: 'isolated',
      vaultScope: 'iso-g2',
      aiOverride: { mode: 'isolated-custom', provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
    });

    const vmSetupIso = mkSharedKvHarness();
    const saveIsoK1 = await rpcG2(vmSetupIso, 'ui/set_scope_chat_api_key', { scope: 'iso-g2', provider: 'deepseek', apiKey: 'sk-iso-k1' });
    assert.equal(saveIsoK1.ok, true);

    for (const entryCase of [
      { name: 'ui/clear_ai_key', method: 'ui/clear_ai_key', params: { scope: 'default' }, scope: 'default', saveMethod: 'ui/save_ai_config', saveParams: { global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' }, apiKey: 'sk-fresh-k2-def1' }, expectKey: 'sk-fresh-k2-def1', repo: 'acme/pg2', biz: 'biz-pg2' },
      { name: 'ui/save_ai_config(clearApiKey)', method: 'ui/save_ai_config', params: { clearApiKey: true }, scope: 'default', saveMethod: 'ui/save_ai_config', saveParams: { global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' }, apiKey: 'sk-fresh-k2-def2' }, expectKey: 'sk-fresh-k2-def2', repo: 'acme/pg2', biz: 'biz-pg2' },
      { name: 'ui/clear_scope_chat_api_key', method: 'ui/clear_scope_chat_api_key', params: { scope: 'iso-g2' }, scope: 'iso-g2', saveMethod: 'ui/set_scope_chat_api_key', saveParams: { scope: 'iso-g2', provider: 'deepseek', apiKey: 'sk-fresh-k2-iso' }, expectKey: 'sk-fresh-k2-iso', repo: 'acme/iso-g2', biz: 'biz-isog2' },
    ]) {
      // Subcase i: Delayed clear paused BEFORE Worker while K2 recovers & commits -> Worker returns staleClearIgnored:true -> 0 gateway revokes!
      let pauseClearBeforeWorker = true;
      let clearPausedResolve = null;
      let releaseClearToWorker = null;
      const clearPaused = new Promise((r) => { clearPausedResolve = r; });
      let gwRevokeCount = 0;

      const fetchForEntry = async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: `sn-${entryCase.biz}`, slug: entryCase.repo, branch: 'main', status: 'running', business_id: entryCase.biz }], total: 1, has_more: false }) };
        }
        if (u.includes(`/${entryCase.biz}-18866.cnb.run/runtime/mode`) || u.endsWith('/runtime/mode')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-g2', modeEpoch: 1 } }) };
        }
        if (u.includes(`/${entryCase.biz}-18866.cnb.run/chat/config`) || u.endsWith('/chat/config')) {
          gwRevokeCount += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-g2', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      };

      const vmDelayedClear = mkSharedKvHarness({
        nodeWrap: async (req) => {
          if (req.method === 'vault/clear_chat_api_key' && pauseClearBeforeWorker) {
            pauseClearBeforeWorker = false;
            clearPausedResolve?.();
            await new Promise((r) => { releaseClearToWorker = r; });
          }
          if (req.method === 'vault/proxy_fetch') {
            const r = await fetchForEntry({ url: req.params.url, method: req.params.method, body: req.params.body });
            return { ok: true, result: r };
          }
          return undefined;
        },
        fetchWrap: fetchForEntry,
      });

      const delayedP = rpcG2(vmDelayedClear, entryCase.method, entryCase.params);
      await clearPaused;

      // Meanwhile K2 saves (replaying pending clear cleanly and unblocking gate with K2!)
      const vmK2 = mkSharedKvHarness({ fetchWrap: fetchForEntry });
      const k2Res = await rpcG2(vmK2, entryCase.saveMethod, entryCase.saveParams);
      assert.equal(k2Res.ok, true, `${entryCase.name}: K2 save must succeed`);

      // Release delayed clear -> Worker sees staleClearIgnored:true -> skips local delete AND skips gateway revocation!
      releaseClearToWorker();
      const delayedRes = await delayedP;
      assert.equal(delayedRes.ok, true);
      assert.equal(delayedRes.result?.staleClearIgnored, true, `${entryCase.name} MUST report staleClearIgnored:true`);
      assert.equal(gwRevokeCount, 0, `${entryCase.name} MUST make 0 gateway revocations when Worker returns staleClearIgnored:true`);
      assert.equal(
        await vaultMod.readChatApiKeyInternal({ pluginHome: tmpHome, scope: entryCase.scope }),
        entryCase.expectKey,
        `${entryCase.name} MUST keep K2 intact in Vault`,
      );

      // Subcase ii: Delayed clear already finished Worker, then paused BEFORE gateway list/lock while pending gen was already settled after K2 injection -> 0 gateway revocations!
      let pauseAtList = true;
      let listPausedResolve = null;
      let releaseList = null;
      const listPaused = new Promise((r) => { listPausedResolve = r; });
      gwRevokeCount = 0;

      const fetchPauseList = async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          if (pauseAtList) {
            pauseAtList = false;
            listPausedResolve?.();
            await new Promise((r) => { releaseList = r; });
          }
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: `sn-${entryCase.biz}`, slug: entryCase.repo, branch: 'main', status: 'running', business_id: entryCase.biz }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/chat/config')) {
          gwRevokeCount += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-g2', modeEpoch: 5, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      };

      const vmDelayedGw = mkSharedKvHarness({
        nodeWrap: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const r = await fetchPauseList({ url: req.params.url, method: req.params.method, body: req.params.body });
            return { ok: true, result: r };
          }
          return undefined;
        },
        fetchWrap: fetchPauseList,
      });

      const delayedGwP = rpcG2(vmDelayedGw, entryCase.method, entryCase.params);
      await listPaused;

      // Simulate K2 saved + prior pending already settled before delayed clear enters instance lock
      const vmK2After = mkSharedKvHarness();
      const k2After = await rpcG2(vmK2After, entryCase.saveMethod, entryCase.saveParams);
      assert.equal(k2After.ok, true);
      sharedKv.pending_ai_revocations = {};

      releaseList();
      const delayedGwRes = await delayedGwP;
      assert.equal(delayedGwRes.ok, true);
      assert.equal(gwRevokeCount, 0, `${entryCase.name} MUST skip gateway revocation inside lock when pending gen was settled/superseded`);
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.8 Group 3 (P0-3): CNB per-page 200 ok:false & promised-next empty page block settlement, GitHub multi-page + Available/Shutdown mixed state reports hasOfflineUnrevoked, and 3-round (fail -> offline -> recover) settles cleanly via clearedSns ∪ roundSucceeded', async () => {
  // 3a & 3b: CNB no total + page 1 has_more:true + page 2 returning 200 { ok: false, list: [] } OR 200 { list: [] } -> NEVER settles pending!
  for (const page2Body of [{ ok: false, list: [] }, { list: [] }]) {
    const h3a = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-3a',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-3a', label: 'P3A', backend: 'cnb', repo: 'acme/p3a', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/clear_chat_api_key') return { ok: true, result: { ok: true, scope: req.params?.scope || 'default', clearVerified: true, clearSeq: req.params.clearSeq, minKeyGen: req.params.minKeyGen } };
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          if (new URL(u).searchParams.get('page') === '1') {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [{ sn: 'sn-3a-1', slug: 'acme/p3a', branch: 'main', status: 'running', business_id: 'biz-3a-1' }],
                has_more: true,
              }),
            };
          }
          return { ok: true, status: 200, body: JSON.stringify(page2Body) };
        }
        if (u.endsWith('/runtime/mode')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b3a', modeEpoch: 1 } }) };
        }
        if (u.endsWith('/chat/config') && req.method === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b3a', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const res3a = await new Promise((resolve) => {
      const ch = new h3a.FakeBroadcastChannel('clouddive-plugin-v1');
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === 'r3a') resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId: 'r3a', method: 'ui/clear_ai_key', params: { scope: 'default' } });
    });
    assert.equal(res3a.ok, true);
    assert.equal(res3a.result.revocation.ok, false, `Page 2 ${JSON.stringify(page2Body)} MUST mark revocation incomplete`);
    assert.ok(h3a.getKv().pending_ai_revocations['p-3a'], `Page 2 ${JSON.stringify(page2Body)} MUST NOT settle pending`);
    assert.deepEqual(h3a.getKv().pending_ai_revocations['p-3a']?.obligations?.[0]?.clearedSns, ['sn-3a-1']);
  }

  // 3c & 3d: GitHub multi-page pagination + Available/Shutdown mixed state + 3-round (fail -> offline -> recover) union settlement!
  let round = 1;
  let csARevokes = 0;
  let csBRevokes = 0;
  const h3gh = createBrainHarness({
    kvInitial: {
      default_backend: 'github',
      defaultProfileId: 'p-3gh',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
      profiles: [{ id: 'p-3gh', label: 'P3GH', backend: 'github', repo: 'octo/desk-gh', branch: 'main', port: 18866 }],
    },
    nodeHandler: async (req) => {
      if (req.method === 'vault/clear_chat_api_key') return { ok: true, result: { ok: true, scope: req.params?.scope || 'default', clearVerified: true, clearSeq: req.params.clearSeq, minKeyGen: req.params.minKeyGen } };
      return { ok: true, result: {} };
    },
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.github.com/repos/octo/desk-gh/codespaces')) {
        if (new URL(u).searchParams.get('page') === '1') {
          return {
            ok: true,
            status: 200,
            headers: { link: '<https://api.github.com/repos/octo/desk-gh/codespaces?per_page=100&page=2>; rel="next"' },
            body: JSON.stringify({
              total_count: 2,
              codespaces: [{ name: 'cs-a', state: 'Available', git_status: { ref: 'main' }, web_url: 'https://cs-a.github.dev' }],
            }),
          };
        }
        const csBState = round === 2 ? 'Shutdown' : 'Available';
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            total_count: 2,
            codespaces: [{ name: 'cs-b', state: csBState, git_status: { ref: 'main' }, web_url: 'https://cs-b.github.dev' }],
          }),
        };
      }
      if (u.startsWith('https://cs-a-18866.app.github.dev/chat/config') && req.method === 'POST') {
        csARevokes += 1;
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-csa', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
      }
      if (u.startsWith('https://cs-b-18866.app.github.dev/chat/config') && req.method === 'POST') {
        csBRevokes += 1;
        if (round === 1) {
          return { ok: false, status: 503, body: JSON.stringify({ error: 'cs-b temporarily unavailable' }) };
        }
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-csb', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
      }
      if (u.endsWith('/runtime/mode')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'cloud', chatPersistPolicy: 'default', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-cs', modeEpoch: 3 } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  const rpc3gh = (method, params) =>
    new Promise((resolve) => {
      const ch = new h3gh.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `g3-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // Round 1: cs-a succeeds, cs-b fails 503 -> pending NOT settled, clearedSns=['cs-a']
  round = 1;
  const r1 = await rpc3gh('ui/update_preferences', { hybrid_mode_enabled: false });
  assert.equal(r1.ok, true);
  assert.equal(csARevokes, 1, `Expected csARevokes=1, r1=${JSON.stringify(r1)}`);
  assert.equal(csBRevokes, 1);
  assert.ok(h3gh.getKv().pending_ai_revocations['p-3gh'], 'Round 1 (cs-b failed) MUST keep pending');
  assert.deepEqual(h3gh.getKv().pending_ai_revocations['p-3gh']?.obligations?.[0]?.clearedSns, ['cs-a']);

  // Round 2: cs-a running (already cleared), cs-b Shutdown -> hasOfflineUnrevoked=true -> pending MUST NOT settle!
  round = 2;
  const r2 = await rpc3gh('ui/sync_hybrid_and_ai', { profile: 'p-3gh', syncMode: true, syncAi: false });
  assert.equal(r2.ok, true);
  assert.ok(h3gh.getKv().pending_ai_revocations['p-3gh'], 'Round 2 (cs-b Shutdown) MUST NOT settle pending');
  assert.ok((r2.result.revocation?.unrevokedOffline || []).some((x) => x.sn === 'cs-b'), 'Round 2 MUST report cs-b in unrevokedOffline');

  // Round 3: cs-b recovers to Available -> cs-b revoked -> union (clearedSns=['cs-a'] ∪ roundSucceeded=['cs-b']) covers both -> pending cleanly settled!
  round = 3;
  const r3 = await rpc3gh('ui/sync_hybrid_and_ai', { profile: 'p-3gh', syncMode: true, syncAi: false });
  assert.equal(r3.ok, true);
  assert.equal(csBRevokes, 2);
  assert.equal(h3gh.getKv().pending_ai_revocations['p-3gh'], undefined, 'Round 3 union (clearedSns ∪ roundSucceeded) MUST cleanly settle pending');
});

test('v0.5.8 Group 4 (P0-4 + Constraint 3): scalar ID rejects objects/booleans/arrays, 201 missing slug verifies readback ID continuity (A===A passes, B!==A rejects REPO_IDENTITY_MISMATCH), 201 missing scalar ID refuses GET substitution (REPO_IDENTITY_UNVERIFIED), and bound repo vanishing (404) or 200 missing ID aborts BEFORE ready short-circuit', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v058-g4-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpc4 = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g4-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // 4a & 4b & 4c: CNB & GitHub 201 identity continuity matrix
    const runCreate201Case = async ({ backend, createBody, readbackBody, expectOk, expectCode, isolated = true }) => {
      let archiveWrites = 0;
      let existsAfterCreate = false;
      const scopeName = `g4-${backend}-${Math.random().toString(36).slice(2, 7)}`;
      const h = createBrainHarness({
        kvInitial: { default_backend: backend, profiles: [] },
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const u = String(req.params?.url || '');
            const m = String(req.params?.method || 'GET').toUpperCase();
            if (backend === 'cnb') {
              if (m === 'GET' && u === `https://api.cnb.cool/acme/${scopeName}`) {
                return existsAfterCreate
                  ? { ok: true, result: { status: 200, body: JSON.stringify(readbackBody) } }
                  : { ok: true, result: { status: 404, body: '{}' } };
              }
              if (m === 'GET' && u === 'https://api.cnb.cool/acme/secrets') {
                return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'sec-4', path: 'acme/secrets', visibility_level: 'Private' }) } };
              }
              if (m === 'POST' && u === 'https://api.cnb.cool/acme/-/repos') {
                existsAfterCreate = true;
                return { ok: true, result: { status: 201, body: JSON.stringify(createBody) } };
              }
            } else {
              if (m === 'GET' && u === `https://api.github.com/repos/octo/${scopeName}`) {
                return existsAfterCreate
                  ? { ok: true, result: { status: 200, body: JSON.stringify(readbackBody) } }
                  : { ok: true, result: { status: 404, body: '{}' } };
              }
              if (m === 'GET' && u === 'https://api.github.com/user') {
                return { ok: true, result: { status: 200, body: JSON.stringify({ login: 'octo' }) } };
              }
              if (m === 'POST' && u === 'https://api.github.com/user/repos') {
                existsAfterCreate = true;
                return { ok: true, result: { status: 201, body: JSON.stringify(createBody) } };
              }
              if (m === 'GET' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, result: { status: 404, body: '{}' } };
              if (m === 'PUT' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, result: { status: 201, body: JSON.stringify({ content: { path: '.devcontainer/devcontainer.json' } }) } };
              if (m === 'GET' && u.includes('/codespaces/machines')) return { ok: true, result: { status: 200, body: JSON.stringify({ machines: [{ name: 'basicLinux32gb', cpus: 4 }] }) } };
            }
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'cnb/sync_secrets' || req.method === 'github/sync_secrets') {
            if (req.params?.allowArchiveKeyWrite) archiveWrites += 1;
            return { ok: true, result: { ok: true, synced: true, touchedArchiveKey: Boolean(req.params?.allowArchiveKeyWrite) } };
          }
          if (req.method === 'cnb/bootstrap_repo') return { ok: true, result: { ok: true, written: ['.cnb.yml'] } };
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async (req) => {
          // Global (non-isolated) path
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (backend === 'cnb') {
            if (m === 'GET' && u === `https://api.cnb.cool/acme/${scopeName}`) {
              return existsAfterCreate ? { ok: true, status: 200, body: JSON.stringify(readbackBody) } : { ok: true, status: 404, body: '{}' };
            }
            if (m === 'GET' && u === 'https://api.cnb.cool/acme/secrets') {
              return { ok: true, status: 200, body: JSON.stringify({ id: 'sec-4', path: 'acme/secrets', visibility_level: 'Private' }) };
            }
            if (m === 'POST' && u === 'https://api.cnb.cool/acme/-/repos') {
              existsAfterCreate = true;
              return { ok: true, status: 201, body: JSON.stringify(createBody) };
            }
          } else {
            if (m === 'GET' && u === `https://api.github.com/repos/octo/${scopeName}`) {
              return existsAfterCreate ? { ok: true, status: 200, body: JSON.stringify(readbackBody) } : { ok: true, status: 404, body: '{}' };
            }
            if (m === 'GET' && u === 'https://api.github.com/user') return { ok: true, status: 200, body: JSON.stringify({ login: 'octo' }) };
            if (m === 'POST' && u === 'https://api.github.com/user/repos') {
              existsAfterCreate = true;
              return { ok: true, status: 201, body: JSON.stringify(createBody) };
            }
            if (m === 'GET' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, status: 404, body: '{}' };
            if (m === 'PUT' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, status: 201, body: JSON.stringify({ content: { path: '.devcontainer/devcontainer.json' } }) };
            if (m === 'GET' && u.includes('/codespaces/machines')) return { ok: true, status: 200, body: JSON.stringify({ machines: [{ name: 'basicLinux32gb', cpus: 4 }] }) };
          }
          return { ok: true, status: 404, body: '{}' };
        },
      });
      const res = await rpc4(h, 'ui/init_repo', {
        backend,
        owner: backend === 'cnb' ? 'acme' : 'octo',
        repoName: scopeName,
        profileId: `p-${scopeName}`,
        ...(isolated ? { vaultMode: 'isolated', vaultScope: scopeName, vaultPlatformToken: 'tok-g4' } : {}),
      });
      assert.equal(res.ok, expectOk, `${backend} isolated=${isolated} case failed: got ${JSON.stringify(res)}`);
      if (!expectOk) {
        assert.equal(res.errorCode, expectCode);
        assert.equal(archiveWrites, 0, 'Refused 201 MUST grant 0 archive writes');
        if (isolated) {
          const insp = await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: scopeName });
          assert.equal(insp.journal.runnerRepoCreateState, 'attempted_unknown');
        }
      } else {
        assert.equal(archiveWrites, 1);
      }
      return scopeName;
    };

    // 201 with ID 'id-A' missing slug + readback returns ID 'id-A' + matching slug -> PASSES!
    const sMatchCnb = await runCreate201Case({
      backend: 'cnb',
      createBody: { id: 'id-A', visibility_level: 'Private' },
      readbackBody: null, // overridden below? Let's pass matching path dynamically:
      expectOk: false,
      expectCode: 'REPO_IDENTITY_MISMATCH',
    });
    assert.ok(sMatchCnb);

    // Explicit dynamic readback continuity test (A === A succeeds, B !== A fails, missing ID / object ID fails!)
    for (const backend of ['cnb', 'github']) {
      for (const isolated of [true, false]) {
        const makeCase = async (mode) => {
          const repoLeaf = `c4-${backend}-${isolated ? 'iso' : 'glb'}-${mode}`;
          const owner = backend === 'cnb' ? 'acme' : 'octo';
          const full = `${owner}/${repoLeaf}`;
          let created = false;
          let archiveWrites = 0;
          const handleHttp = (u, m) => {
            if (backend === 'cnb') {
              if (m === 'GET' && u === `https://api.cnb.cool/${full}`) {
                if (!created) return { ok: true, status: 404, body: '{}' };
                const rbId = mode === 'mismatch-b' ? 'id-B' : 'id-A';
                return { ok: true, status: 200, body: JSON.stringify({ id: rbId, path: full, visibility_level: 'Private' }) };
              }
              if (m === 'GET' && u === 'https://api.cnb.cool/acme/secrets') {
                return { ok: true, status: 200, body: JSON.stringify({ id: 'sec-ok', path: 'acme/secrets', visibility_level: 'Private' }) };
              }
              if (m === 'POST' && u === 'https://api.cnb.cool/acme/-/repos') {
                created = true;
                if (mode === 'missing-id') return { ok: true, status: 201, body: JSON.stringify({ path: full, visibility_level: 'Private' }) };
                if (mode === 'object-id') return { ok: true, status: 201, body: JSON.stringify({ id: {}, path: full, visibility_level: 'Private' }) };
                if (mode === 'bool-id') return { ok: true, status: 201, body: JSON.stringify({ id: true, path: full, visibility_level: 'Private' }) };
                return { ok: true, status: 201, body: JSON.stringify({ id: 'id-A', visibility_level: 'Private' }) }; // no slug
              }
            } else {
              if (m === 'GET' && u === `https://api.github.com/repos/${full}`) {
                if (!created) return { ok: true, status: 404, body: '{}' };
                const rbId = mode === 'mismatch-b' ? 22222 : 11111;
                return { ok: true, status: 200, body: JSON.stringify({ id: rbId, full_name: full, private: true, default_branch: 'main' }) };
              }
              if (m === 'GET' && u === 'https://api.github.com/user') return { ok: true, status: 200, body: JSON.stringify({ login: 'octo' }) };
              if (m === 'POST' && u === 'https://api.github.com/user/repos') {
                created = true;
                if (mode === 'missing-id') return { ok: true, status: 201, body: JSON.stringify({ full_name: full, private: true, default_branch: 'main' }) };
                if (mode === 'object-id') return { ok: true, status: 201, body: JSON.stringify({ id: {}, full_name: full, private: true, default_branch: 'main' }) };
                if (mode === 'bool-id') return { ok: true, status: 201, body: JSON.stringify({ id: true, full_name: full, private: true, default_branch: 'main' }) };
                return { ok: true, status: 201, body: JSON.stringify({ id: 11111, private: true, default_branch: 'main' }) }; // no full_name
              }
              if (m === 'GET' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, status: 404, body: '{}' };
              if (m === 'PUT' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, status: 201, body: JSON.stringify({ content: { path: '.devcontainer/devcontainer.json' } }) };
              if (m === 'GET' && u.includes('/codespaces/machines')) return { ok: true, status: 200, body: JSON.stringify({ machines: [{ name: 'basicLinux32gb', cpus: 4 }] }) };
            }
            return { ok: true, status: 404, body: '{}' };
          };
          const h = createBrainHarness({
            kvInitial: { default_backend: backend, profiles: [] },
            nodeHandler: async (req) => {
              if (req.method === 'vault/proxy_fetch') {
                return { ok: true, result: handleHttp(String(req.params?.url || ''), String(req.params?.method || 'GET').toUpperCase()) };
              }
              if (req.method === 'cnb/sync_secrets' || req.method === 'github/sync_secrets') {
                if (req.params?.allowArchiveKeyWrite) archiveWrites += 1;
                return { ok: true, result: { ok: true, synced: true, touchedArchiveKey: Boolean(req.params?.allowArchiveKeyWrite) } };
              }
              if (req.method === 'cnb/bootstrap_repo') return { ok: true, result: { ok: true, written: ['.cnb.yml'] } };
              try {
                const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
                return { ok: true, result: r };
              } catch (err) {
                return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
              }
            },
            fetchHandler: async (req) => handleHttp(String(req.url || ''), String(req.method || 'GET').toUpperCase()),
          });
          const res = await rpc4(h, 'ui/init_repo', {
            backend,
            owner,
            repoName: repoLeaf,
            profileId: `p-${repoLeaf}`,
            ...(isolated ? { vaultMode: 'isolated', vaultScope: repoLeaf, vaultPlatformToken: 'tok-g4' } : {}),
          });
          return { res, archiveWrites, scope: repoLeaf };
        };

        const mOk = await makeCase('match-a');
        assert.equal(mOk.res.ok, true, `${backend} isolated=${isolated} 201(A) no slug -> readback(A+slug) MUST succeed: ${JSON.stringify(mOk.res)}`);
        assert.equal(mOk.archiveWrites, 1);

        const mBad = await makeCase('mismatch-b');
        assert.equal(mBad.res.ok, false);
        assert.equal(mBad.res.errorCode, 'REPO_IDENTITY_MISMATCH');
        assert.equal(mBad.archiveWrites, 0);

        for (const badIdMode of ['missing-id', 'object-id', 'bool-id']) {
          const mMiss = await makeCase(badIdMode);
          assert.equal(mMiss.res.ok, false, `${backend} isolated=${isolated} ${badIdMode} MUST fail`);
          assert.equal(mMiss.res.errorCode, 'REPO_IDENTITY_UNVERIFIED');
          assert.equal(mMiss.archiveWrites, 0);
        }
      }
    }

    // 4d: Pending scope with bound repoStableId + bootstrapped/secretsSynced/kvCommitted already true:
    //     on resume, remote returns 404 (vanished) OR 200 missing valid scalar ID -> MUST fail BEFORE ready short-circuit,
    //     NEVER recreate repo, and NEVER mark scope ready!
    for (const scenario of ['vanished-404', 'missing-id-200', 'object-id-200']) {
      const sc = `g4-gh-${scenario}`;
      const initR = await vaultMod.initVaultScope({
        pluginHome: tmpHome,
        scope: sc,
        mode: 'file-encrypted',
        ownerProfileId: `p-${sc}`,
        createOnly: true,
        initJournal: {
          ownerProfileId: `p-${sc}`,
          boundBackend: 'github',
          boundRepo: `octo/${sc}`,
          repoStableId: '998877',
          repoExistsNow: true,
          runnerRepoCreateState: 'confirmed_created',
          createdRunnerRepo: true,
          allowArchiveKeyInit: true,
          targetBranch: 'main',
          steps: { runnerRepo: true },
        },
        initialSecrets: { github_token: 'ghp-g4-bound' },
      });
      await vaultMod.updateInitJournal({
        pluginHome: tmpHome,
        scope: sc,
        initOpId: initR.initOpId,
        generation: initR.generation,
        leaseToken: initR.leaseToken,
        patch: { steps: { runnerRepo: true, secretsPrepared: true, secretsSynced: true, bootstrapped: true, kvCommitted: true } },
      });
      await vaultMod.releaseInitLease({
        pluginHome: tmpHome,
        scope: sc,
        initOpId: initR.initOpId,
        generation: initR.generation,
        leaseToken: initR.leaseToken,
      });

      let ghCreateCalls = 0;
      const h4d = createBrainHarness({
        kvInitial: {
          default_backend: 'github',
          defaultProfileId: `p-${sc}`,
          profiles: [{ id: `p-${sc}`, label: sc, backend: 'github', repo: `octo/${sc}`, branch: 'main', vaultMode: 'isolated', vaultScope: sc, initOpId: initR.initOpId }],
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const u = String(req.params?.url || '');
            const m = String(req.params?.method || 'GET').toUpperCase();
            if (m === 'GET' && u === `https://api.github.com/repos/octo/${sc}`) {
              if (scenario === 'vanished-404') return { ok: true, result: { status: 404, body: '{}' } };
              if (scenario === 'missing-id-200') return { ok: true, result: { status: 200, body: JSON.stringify({ full_name: `octo/${sc}`, private: true, default_branch: 'main' }) } };
              return { ok: true, result: { status: 200, body: JSON.stringify({ id: {}, full_name: `octo/${sc}`, private: true, default_branch: 'main' }) } };
            }
            if (m === 'GET' && u === 'https://api.github.com/user') return { ok: true, result: { status: 200, body: JSON.stringify({ login: 'octo' }) } };
            if (m === 'GET' && u.includes('/branches/main')) return { ok: true, result: { status: 200, body: JSON.stringify({ name: 'main' }) } };
            if (m === 'GET' && u.includes('/contents/.devcontainer/devcontainer.json')) return { ok: true, result: { status: 200, body: JSON.stringify({ content: Buffer.from('{}').toString('base64') }) } };
            if (m === 'POST' && u === 'https://api.github.com/user/repos') {
              ghCreateCalls += 1;
              return { ok: true, result: { status: 201, body: JSON.stringify({ id: 55555, full_name: `octo/${sc}`, private: true, default_branch: 'main' }) } };
            }
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
      });

      const res4d = await rpc4(h4d, 'ui/init_repo', {
        backend: 'github',
        owner: 'octo',
        repoName: sc,
        profileId: `p-${sc}`,
        vaultMode: 'isolated',
        vaultScope: sc,
        vaultPlatformToken: 'ghp-g4-bound',
      });
      assert.equal(res4d.ok, false, `Scenario ${scenario} MUST fail before ready short-circuit`);
      assert.equal(res4d.errorCode, scenario === 'vanished-404' ? 'BOUND_REPO_VANISHED' : 'REPO_IDENTITY_UNVERIFIED');
      assert.equal(ghCreateCalls, 0, `Scenario ${scenario} MUST NEVER recreate a new GitHub repo`);
      const inspAfter = await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: sc });
      assert.equal(inspAfter.initState, 'pending', `Scenario ${scenario} MUST NEVER mark scope ready`);
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.8 Group 5 (P0-5): disabling AI when default Vault is corrupt (first AND repeat disable) or when attached new apiKey fails save STILL independently revokes matching-scope running instances while preserving original error + revocation receipt', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v058-g5-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // Prepare corrupt default Vault secrets.enc
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-g5-before-corrupt', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g5-init-1' });
    const defSecPath = path.join(tmpHome, 'vaults', 'default', 'secrets.enc');
    fs.writeFileSync(defSecPath, '{CORRUPT-JSON', { mode: 0o600 });

    let failFirstDefRevoke = true;
    let defRevokeCalls = 0;
    let isoRevokeCalls = 0;

    const h5 = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-def',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 5,
        pending_ai_revocations: {
          'p-iso': { gen: 5, scope: 'iso-other', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:iso-other', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', updatedAt: Date.now() },
        },
        profiles: [
          { id: 'p-def', label: 'Def', backend: 'cnb', repo: 'acme/def', branch: 'main', port: 18866 },
          { id: 'p-iso', label: 'Iso', backend: 'cnb', repo: 'acme/iso', branch: 'main', port: 18866, vaultMode: 'isolated', vaultScope: 'iso-other', aiOverride: { mode: 'isolated-custom', provider: 'deepseek', model: 'deepseek-chat' } },
        ],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/proxy_fetch') {
          isoRevokeCalls += 1;
          return { ok: true, result: { status: 200, body: '{}' } };
        }
        try {
          const r = await workerMod.handleRpcMethod(req.method, req.params || {}, { _pluginHome: tmpHome });
          return { ok: true, result: r };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
        }
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-def', slug: 'acme/def', branch: 'main', status: 'running', business_id: 'biz-def' }], total: 1, has_more: false }) };
        }
        if (u === 'https://biz-def-18866.cnb.run/runtime/mode') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b5', modeEpoch: 1 } }) };
        }
        if (u === 'https://biz-def-18866.cnb.run/chat/config' && req.method === 'POST') {
          defRevokeCalls += 1;
          if (failFirstDefRevoke) {
            failFirstDefRevoke = false;
            return { ok: false, status: 503, body: JSON.stringify({ error: 'gw busy' }) };
          }
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b5', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });

    const rpc5 = (method, params) =>
      new Promise((resolve) => {
        const ch = new h5.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g5-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // 5a-1: First disable while default Vault is corrupt -> STILL calls remote revoke (which 503s, keeping pending gen=6), throws VAULT_CORRUPT with details.revocation!
    const dis1 = await rpc5('ui/save_ai_config', { global_ai: { enabled: false } });
    assert.equal(dis1.ok, false);
    assert.equal(dis1.errorCode, 'VAULT_CORRUPT');
    assert.equal(defRevokeCalls, 1, 'First disable MUST attempt remote revoke despite corrupt default Vault');
    assert.equal(isoRevokeCalls, 0, 'Must NOT touch unrelated isolated scope');
    assert.equal(dis1.details?.revocation?.ok, false);
    const origDefGen = h5.getKv().pending_ai_revocations['p-def']?.obligations?.[0]?.gen;
    assert.ok(Number.isSafeInteger(origDefGen) && origDefGen > 5);

    // 5a-2: Repeat disable while default Vault is STILL corrupt -> retries ONLY matching 'default' scope pending with original gen, settles p-def, leaves p-iso untouched, AND preserves VAULT_CORRUPT + revocation receipt!
    const dis2 = await rpc5('ui/save_ai_config', { global_ai: { enabled: false } });
    assert.equal(dis2.ok, false);
    assert.equal(dis2.errorCode, 'VAULT_CORRUPT');
    assert.equal(defRevokeCalls, 2, 'Repeat disable MUST retry matching-scope pending revocation');
    assert.equal(isoRevokeCalls, 0, 'Repeat disable MUST NOT touch unrelated iso-other scope pending');
    assert.equal(dis2.details?.revocation?.ok, true);
    assert.equal(dis2.details?.revocation?.revokedInstances?.length, 1);
    assert.equal(h5.getKv().pending_ai_revocations['p-def'], undefined, 'Matching default pending MUST be settled');
    assert.equal(h5.getKv().pending_ai_revocations['p-iso']?.obligations?.[0]?.gen, 5, 'Unrelated iso-other pending MUST remain intact');

    // 5b: Disabling AI while ALSO providing a new apiKey whose Vault save fails -> STILL executes remote revocation and preserves original save error + details.revocation!
    let rev5b = 0;
    const h5b = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-5b',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-5b', label: 'P5B', backend: 'cnb', repo: 'acme/p5b', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/set_chat_api_key') {
          return { ok: false, errorCode: 'VAULT_WRITE_UNVERIFIED', message: 'simulated key write failure' };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-5b', slug: 'acme/p5b', branch: 'main', status: 'running', business_id: 'biz-5b' }], total: 1, has_more: false }) };
        }
        if (u === 'https://biz-5b-18866.cnb.run/runtime/mode') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b5b', modeEpoch: 1 } }) };
        }
        if (u === 'https://biz-5b-18866.cnb.run/chat/config' && req.method === 'POST') {
          rev5b += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b5b', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const disWithBadKey = await new Promise((resolve) => {
      const ch = new h5b.FakeBroadcastChannel('clouddive-plugin-v1');
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === 'r5b') resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId: 'r5b', method: 'ui/save_ai_config', params: { global_ai: { enabled: false, provider: 'deepseek' }, apiKey: 'sk-new-fails-save' } });
    });
    assert.equal(disWithBadKey.ok, false);
    assert.equal(disWithBadKey.errorCode, 'VAULT_WRITE_UNVERIFIED');
    assert.equal(rev5b, 1, 'Disable AI with failing new apiKey MUST still execute remote revocation');
    assert.equal(disWithBadKey.details?.revocation?.ok, true);
    assert.equal(disWithBadKey.details?.revocation?.revokedInstances?.length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.8 Group 6 (P1-1..P1-4专项): opDown expectedGen & KV_WRITE_FAILED propagation, lease renew failure release + activeOps=0 atomic handover (h6b) + begin_init_op reconcile_init_op + markScopeReady activeOps check, fsync ENOSPC/EBADF propagation + secrets.enc tmpFd inode refresh + cnb/sync_secrets exact OID/lease, empty non-HTML 404 + exec-bridge found:false non-empty + chat_api_key_origin readback', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v058-g6-'));
  const gitBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v058-git-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // ---- 6a (P1-1 + v0.5.11 P1-B split):
    //      Case 1: confirmed destroy (200/204) + definite KV reject (409/412 -> KV_WRITE_CONFLICT) + pre-delete snapshot isolation
    //      Case 2: delete HTTP 202 Accepted -> NOT in deleted, ok=false, blocks restart, keeps obligation intact
    //      Case 3: KV PUT 503 unknown outcome -> enters quarantine (KV_WRITE_OUTCOME_UNKNOWN) ----
    for (const backend of ['cnb', 'github']) {
      let downKvRef = null;
      let kvFailStatusOnDown = 0;
      let deleteStatusOverride = backend === 'github' ? 204 : 200;
      let createConcurrentPendingOnDelete = false;
      let bumpPendingGenOnDelete = false;
      let cnbStopped = false;
      const hDown = createBrainHarness({
        kvInitial: {
          default_backend: backend,
          defaultProfileId: `p-dn-${backend}`,
          pending_ai_revocations_seq: 0,
          pending_ai_revocations: {},
          profiles: [{ id: `p-dn-${backend}`, label: 'DN', backend, repo: backend === 'cnb' ? 'acme/dn' : 'octo/dn', branch: 'main', port: 18866 }],
        },
        kvFetchOverride: async (init) => {
          if (init.method === 'PUT' && kvFailStatusOnDown > 0) return { ok: false, status: kvFailStatusOnDown, json: async () => ({}) };
          return null;
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (backend === 'cnb') {
            if (u.startsWith('https://api.cnb.cool/workspace/list')) {
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  list: cnbStopped ? [] : [{ sn: 'sn-dn', slug: 'acme/dn', branch: 'main', status: 'running', business_id: 'biz-dn' }],
                  total: cnbStopped ? 0 : 1,
                  has_more: false,
                }),
              };
            }
            if (u.endsWith('/workspace/stop')) {
              cnbStopped = true;
              return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
            }
            if (u.endsWith('/workspace/delete')) {
              if (createConcurrentPendingOnDelete) {
                downKvRef.pending_ai_revocations_seq = 1;
                downKvRef.pending_ai_revocations[`p-dn-${backend}`] = { obligations: [{ id: 'ob-dn-1', gen: 1, kind: 'source-key-gen', scope: 'default', allInstances: false, targetSns: ['sn-dn'], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'concurrent', createdAt: Date.now() }] };
              }
              if (bumpPendingGenOnDelete) {
                downKvRef.pending_ai_revocations_seq = 2;
                downKvRef.pending_ai_revocations[`p-dn-${backend}`] = { obligations: [{ id: 'ob-dn-2', gen: 2, kind: 'source-key-gen', scope: 'default', allInstances: false, targetSns: ['sn-dn'], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'bumped', createdAt: Date.now() }] };
              }
              return { ok: true, status: deleteStatusOverride, body: JSON.stringify({ ok: true }) };
            }
          } else {
            if (u.startsWith('https://api.github.com/repos/octo/dn/codespaces')) {
              return { ok: true, status: 200, body: JSON.stringify({ total_count: 1, codespaces: [{ name: 'sn-dn', state: 'Available', git_status: { ref: 'main' }, web_url: 'https://sn-dn.github.dev' }] }) };
            }
            if (m === 'DELETE' && u.includes('/user/codespaces/sn-dn')) {
              if (createConcurrentPendingOnDelete) {
                downKvRef.pending_ai_revocations_seq = 1;
                downKvRef.pending_ai_revocations[`p-dn-${backend}`] = { obligations: [{ id: 'ob-dn-1', gen: 1, kind: 'source-key-gen', scope: 'default', allInstances: false, targetSns: ['sn-dn'], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'concurrent', createdAt: Date.now() }] };
              }
              if (bumpPendingGenOnDelete) {
                downKvRef.pending_ai_revocations_seq = 2;
                downKvRef.pending_ai_revocations[`p-dn-${backend}`] = { obligations: [{ id: 'ob-dn-2', gen: 2, kind: 'source-key-gen', scope: 'default', allInstances: false, targetSns: ['sn-dn'], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'bumped', createdAt: Date.now() }] };
              }
              return { ok: true, status: deleteStatusOverride, body: '{}' };
            }
          }
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        },
      });
      downKvRef = hDown.getKv();

      // Case 1a: Confirmed destroy (200/204) starting with NO pending -> concurrent pending created mid-delete MUST survive!
      cnbStopped = false;
      deleteStatusOverride = backend === 'github' ? 204 : 200;
      createConcurrentPendingOnDelete = true;
      const dn1 = await hDown.callTool('clouddive_manage', { operation: 'down', profile: `p-dn-${backend}`, sn: 'sn-dn', noSave: true });
      assert.equal(dn1.resMsg.ok, true);
      assert.deepEqual([...dn1.resMsg.result.deleted], ['sn-dn']);
      assert.equal(downKvRef.pending_ai_revocations[`p-dn-${backend}`]?.obligations?.[0]?.gen, 1, `${backend} opDown starting without pending MUST NOT clear concurrent new gen`);

      // Case 1b: Confirmed destroy (200/204) starting with gen=1, bumped to gen=2 mid-delete -> expectedGen=1 MUST NOT clear gen=2!
      cnbStopped = false;
      createConcurrentPendingOnDelete = false;
      bumpPendingGenOnDelete = true;
      const dn2 = await hDown.callTool('clouddive_manage', { operation: 'down', profile: `p-dn-${backend}`, sn: 'sn-dn', noSave: true });
      assert.equal(dn2.resMsg.ok, true);
      assert.equal(downKvRef.pending_ai_revocations[`p-dn-${backend}`]?.obligations?.[0]?.gen, 2, `${backend} opDown with expectedGen=1 MUST NOT clear bumped gen=2`);

      // Case 1c: Confirmed destroy (200/204) + definite KV reject (409/412) -> propagates KV_WRITE_CONFLICT & releases lock!
      cnbStopped = false;
      bumpPendingGenOnDelete = false;
      kvFailStatusOnDown = backend === 'github' ? 412 : 409;
      const dnConflict = await hDown.callTool('clouddive_manage', { operation: 'down', profile: `p-dn-${backend}`, sn: 'sn-dn', noSave: true });
      assert.equal(dnConflict.resMsg.ok, false);
      assert.equal(dnConflict.resMsg.errorCode, 'KV_WRITE_CONFLICT', `${backend} opDown MUST propagate KV_WRITE_CONFLICT on 409/412`);
      assert.equal(downKvRef.pending_ai_revocations[`p-dn-${backend}`]?.obligations?.[0]?.gen, 2, 'Obligation MUST remain when KV rejected settlement');

      // Case 2: Delete returns HTTP 202 Accepted -> NOT counted in deleted, ok=false, blocks restart, keeps obligation intact!
      cnbStopped = false;
      kvFailStatusOnDown = 0;
      deleteStatusOverride = 202;
      const dn202 = await hDown.callTool('clouddive_manage', { operation: 'down', profile: `p-dn-${backend}`, sn: 'sn-dn', noSave: true });
      assert.equal(dn202.resMsg.ok, true, 'Tool envelope returns opDown payload with ok: false');
      assert.equal(dn202.resMsg.result.ok, false, `${backend} HTTP 202 delete MUST return result.ok=false`);
      assert.deepEqual([...dn202.resMsg.result.deleted], [], `${backend} HTTP 202 delete MUST NOT count sn-dn in deleted`);
      assert.deepEqual([...dn202.resMsg.result.deletePending], ['sn-dn']);
      assert.equal(downKvRef.pending_ai_revocations[`p-dn-${backend}`]?.obligations?.[0]?.gen, 2, `${backend} HTTP 202 delete MUST retain obligation until confirmed terminal delete/revoke`);

      // Restart via ui/restart_with_spec MUST be blocked when opDown gets HTTP 202!
      cnbStopped = false;
      const ch202 = new hDown.FakeBroadcastChannel('clouddive-plugin-v1');
      const restart202 = await new Promise((resolve) => {
        const reqId = `rst202-${backend}-${Date.now()}`;
        ch202.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch202.postMessage({ type: 'rpc-call', reqId, method: 'ui/restart_with_spec', params: { profile: `p-dn-${backend}`, sn: 'sn-dn', noSave: true, openViewer: false } });
      });
      assert.equal(restart202.ok, false, `${backend} HTTP 202 delete MUST block ui/restart_with_spec`);
      assert.equal(restart202.errorCode, 'DOWN_FAILED');

      // Case 3: Confirmed destroy (200/204) + KV PUT 503 unknown outcome -> enters quarantine (KV_WRITE_OUTCOME_UNKNOWN)!
      cnbStopped = false;
      deleteStatusOverride = backend === 'github' ? 204 : 200;
      kvFailStatusOnDown = 503;
      const dn503 = await hDown.callTool('clouddive_manage', { operation: 'down', profile: `p-dn-${backend}`, sn: 'sn-dn', noSave: true });
      assert.equal(dn503.resMsg.ok, false);
      assert.equal(dn503.resMsg.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN', `${backend} opDown KV 503 MUST quarantine and propagate KV_WRITE_OUTCOME_UNKNOWN`);
    }

    // ---- 6b (P1-2): renew failure releases lease, markScopeReady checks activeOps, independent VM h6b atomic handover, and begin_init_op reconcile_init_op ----
    const scRenew = 'g6-renew-fail';
    const initRenew = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: scRenew,
      mode: 'file-encrypted',
      ownerProfileId: 'p-renew',
      createOnly: true,
      initJournal: { ownerProfileId: 'p-renew', boundBackend: 'cnb', boundRepo: 'acme/renew', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
      initialSecrets: { cnb_token: 'tok-renew' },
    });
    await vaultMod.releaseInitLease({ pluginHome: tmpHome, scope: scRenew, initOpId: initRenew.initOpId, generation: initRenew.generation, leaseToken: initRenew.leaseToken });
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: scRenew,
          mode: 'file-encrypted',
          ownerProfileId: 'p-renew',
          resumeInit: true,
          initJournal: { ownerProfileId: 'p-renew', boundBackend: 'cnb', boundRepo: 'acme/renew', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
          _testHooks: {
            providerPersist: {
              writeSync: () => {
                const e = new Error('simulated ENOSPC on renew');
                e.code = 'ENOSPC';
                throw e;
              },
            },
          },
        }),
      (err) => err?.code === 'ENOSPC',
    );
    const inspAfterRenewFail = await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: scRenew });
    assert.equal(inspAfterRenewFail.activeLease, null, 'Failed persist after lease renewal MUST release acquired lease cleanly');

    // markScopeReady MUST reject VAULT_LEASE_OPERATION_STILL_ACTIVE when activeOps > 0 (leaving initState === 'pending'!)
    const resumedForReady = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: scRenew,
      mode: 'file-encrypted',
      ownerProfileId: 'p-renew',
      resumeInit: true,
      initJournal: { ownerProfileId: 'p-renew', boundBackend: 'cnb', boundRepo: 'acme/renew', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
    });
    await vaultMod.updateInitJournal({
      pluginHome: tmpHome,
      scope: scRenew,
      initOpId: resumedForReady.initOpId,
      generation: resumedForReady.generation,
      leaseToken: resumedForReady.leaseToken,
      patch: { steps: { secretsSynced: true, bootstrapped: true, kvCommitted: true } },
    });
    const stuckOp = await vaultMod.beginInitOp({
      pluginHome: tmpHome,
      scope: scRenew,
      initOpId: resumedForReady.initOpId,
      generation: resumedForReady.generation,
      leaseToken: resumedForReady.leaseToken,
      kind: 'kv_commit',
      workerInstanceId: workerMod.WORKER_INSTANCE_ID,
      clientRequestId: 'req-drop-6b',
    });
    await assert.rejects(
      () =>
        vaultMod.markScopeReady({
          pluginHome: tmpHome,
          scope: scRenew,
          ownerProfileId: 'p-renew',
          initOpId: resumedForReady.initOpId,
          generation: resumedForReady.generation,
          leaseToken: resumedForReady.leaseToken,
          kvInitOpId: resumedForReady.initOpId,
        }),
      (err) => err?.code === 'VAULT_LEASE_OPERATION_STILL_ACTIVE',
    );
    assert.equal((await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: scRenew })).initState, 'pending');

    // begin_init_op dropped receipt recovery: while opToken IS in liveInMemoryOpTokens -> reconcile_init_op REFUSES to clean it!
    workerMod.liveInMemoryOpTokens.add(stuckOp.opToken);
    const recSkip = await workerMod.handleRpcMethod('vault/reconcile_init_op', {
      pluginHome: tmpHome,
      scope: scRenew,
      initOpId: resumedForReady.initOpId,
      generation: resumedForReady.generation,
      leaseToken: resumedForReady.leaseToken,
      clientRequestId: 'req-drop-6b',
    });
    assert.equal(recSkip.cleaned.length, 0, 'reconcile_init_op MUST NOT clean an op actively executing in Worker memory');
    assert.equal(recSkip.remainingActiveOpCount, 1);

    // Once NOT in Worker memory -> reconcile_init_op cleans it idempotently!
    workerMod.liveInMemoryOpTokens.delete(stuckOp.opToken);
    const recClean1 = await workerMod.handleRpcMethod('vault/reconcile_init_op', {
      pluginHome: tmpHome,
      scope: scRenew,
      initOpId: resumedForReady.initOpId,
      generation: resumedForReady.generation,
      leaseToken: resumedForReady.leaseToken,
      clientRequestId: 'req-drop-6b',
    });
    assert.deepEqual(recClean1.cleaned, [stuckOp.opToken]);
    assert.equal(recClean1.remainingActiveOpCount, 0);
    const recClean2 = await workerMod.handleRpcMethod('vault/reconcile_init_op', {
      pluginHome: tmpHome,
      scope: scRenew,
      initOpId: resumedForReady.initOpId,
      generation: resumedForReady.generation,
      leaseToken: resumedForReady.leaseToken,
      clientRequestId: 'req-drop-6b',
    });
    assert.equal(recClean2.ok, true);
    assert.equal(recClean2.cleaned.length, 0);

    // Independent VM h6b atomic generation-bump handover when h6a timed out (draining=true) and activeOps===0:
    // old leaseToken is rejected on ALL subsequent writes/commit/mark_ready with INIT_OWNERSHIP_CONFLICT!
    await vaultMod.markInitLeaseDraining({
      pluginHome: tmpHome,
      scope: scRenew,
      initOpId: resumedForReady.initOpId,
      generation: resumedForReady.generation,
      leaseToken: resumedForReady.leaseToken,
    });
    const oldToken = resumedForReady.leaseToken;
    const oldGen = resumedForReady.generation;
    const h6bTakeover = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: scRenew,
      mode: 'file-encrypted',
      ownerProfileId: 'p-renew',
      resumeInit: true,
      allowIdleHandover: true,
      expectedInitOpId: resumedForReady.initOpId,
      expectedGeneration: oldGen,
      initJournal: { ownerProfileId: 'p-renew', boundBackend: 'cnb', boundRepo: 'acme/renew', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
    });
    assert.equal(h6bTakeover.handedOver, true);
    assert.equal(h6bTakeover.generation, oldGen + 1);
    assert.notEqual(h6bTakeover.leaseToken, oldToken);
    for (const staleCall of [
      () => vaultMod.updateInitJournal({ pluginHome: tmpHome, scope: scRenew, initOpId: resumedForReady.initOpId, generation: oldGen, leaseToken: oldToken, patch: { steps: { runnerRepo: true } } }),
      () => vaultMod.beginInitOp({ pluginHome: tmpHome, scope: scRenew, initOpId: resumedForReady.initOpId, generation: oldGen, leaseToken: oldToken, kind: 'kv_commit' }),
      () => vaultMod.markScopeReady({ pluginHome: tmpHome, scope: scRenew, ownerProfileId: 'p-renew', initOpId: resumedForReady.initOpId, generation: oldGen, leaseToken: oldToken, kvInitOpId: resumedForReady.initOpId }),
    ]) {
      await assert.rejects(staleCall, (err) => err?.code === 'INIT_OWNERSHIP_CONFLICT', 'Old leaseToken after atomic handover MUST fail INIT_OWNERSHIP_CONFLICT');
    }
    const readyByH6b = await vaultMod.markScopeReady({
      pluginHome: tmpHome,
      scope: scRenew,
      ownerProfileId: 'p-renew',
      initOpId: h6bTakeover.initOpId,
      generation: h6bTakeover.generation,
      leaseToken: h6bTakeover.leaseToken,
      kvInitOpId: h6bTakeover.initOpId,
    });
    assert.equal(readyByH6b.initState, 'ready');

    // E2E two-VM handover through main.js ui/init_repo: h6a times out -> marks lease draining -> independent VM h6b takes over atomically & marks ready!
    const scE2e = 'g6-e2e-handover';
    const sharedE2eKv = { default_backend: 'cnb', profiles: [] };
    let e2eCreated = false;
    let h6aCapturedLease = null;
    const mkHandoverHarness = ({ timeoutBootstrap = false } = {}) =>
      createBrainHarness({
        kvInitial: sharedE2eKv,
        kvFetchOverride: async (init) => {
          const m = String(init?.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(sharedE2eKv) };
          if (m === 'PUT') {
            Object.assign(sharedE2eKv, JSON.parse(String(init.body || '{}')));
            return { ok: true, status: 204, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/proxy_fetch') {
            const u = String(req.params?.url || '');
            const m = String(req.params?.method || 'GET').toUpperCase();
            if (m === 'GET' && u === `https://api.cnb.cool/acme/${scE2e}`) {
              return e2eCreated
                ? { ok: true, result: { status: 200, body: JSON.stringify({ id: 'id-e2e-6b', path: `acme/${scE2e}`, visibility_level: 'Private', default_branch: 'main' }) } }
                : { ok: true, result: { status: 404, body: '{}' } };
            }
            if (m === 'GET' && (u === `https://api.cnb.cool/acme/${scE2e}/-/git/branches` || u.startsWith(`https://api.cnb.cool/acme/${scE2e}/-/git/branches?`))) {
              return { ok: true, result: { status: 200, body: JSON.stringify([]) } };
            }
            if (m === 'GET' && u === 'https://api.cnb.cool/acme/secrets') {
              return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'sec-e2e-6b', path: 'acme/secrets', visibility_level: 'Private' }) } };
            }
            if (m === 'POST' && u === 'https://api.cnb.cool/acme/-/repos') {
              e2eCreated = true;
              return { ok: true, result: { status: 201, body: JSON.stringify({ id: 'id-e2e-6b', path: `acme/${scE2e}`, visibility_level: 'Private' }) } };
            }
            return { ok: true, result: { status: 404, body: '{}' } };
          }
          if (req.method === 'cnb/sync_secrets') return { ok: true, result: { ok: true, synced: true } };
          if (req.method === 'cnb/bootstrap_repo') {
            if (timeoutBootstrap) {
              h6aCapturedLease = req.params?.leaseToken
                ? { initOpId: req.params.initOpId, generation: req.params.generation, leaseToken: req.params.leaseToken }
                : null;
              return { ok: false, errorCode: 'RPC_TIMEOUT', message: 'simulated bootstrap RPC timeout in h6a' };
            }
            return { ok: true, result: { ok: true, written: ['.cnb.yml'] } };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
      });
    const rpc6e = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `g6e-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    const h6aVm = mkHandoverHarness({ timeoutBootstrap: true });
    const h6aRes = await rpc6e(h6aVm, 'ui/init_repo', {
      backend: 'cnb',
      owner: 'acme',
      repoName: scE2e,
      profileId: `p-${scE2e}`,
      vaultMode: 'isolated',
      vaultScope: scE2e,
      vaultPlatformToken: 'tok-e2e-6b',
    });
    assert.equal(h6aRes.ok, false);
    assert.ok(h6aCapturedLease?.leaseToken, 'h6a must have acquired an init lease before timing out');
    const inspH6a = await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: scE2e });
    assert.equal(inspH6a.activeLease?.draining, true, 'h6a RPC timeout MUST mark lease draining');
    assert.equal(inspH6a.activeLease?.idleHandoverReady, true, 'When activeOps===0 and draining===true, idleHandoverReady MUST be true');

    let midHandoverOldTokenRejected = false;
    const h6bVm = createBrainHarness({
      kvInitial: sharedE2eKv,
      kvFetchOverride: async (init) => {
        const m = String(init?.method || 'GET').toUpperCase();
        if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(sharedE2eKv) };
        if (m === 'PUT') {
          Object.assign(sharedE2eKv, JSON.parse(String(init.body || '{}')));
          return { ok: true, status: 204, json: async () => ({}) };
        }
        return null;
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/proxy_fetch') {
          const u = String(req.params?.url || '');
          const m = String(req.params?.method || 'GET').toUpperCase();
          if (m === 'GET' && u === `https://api.cnb.cool/acme/${scE2e}`) {
            return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'id-e2e-6b', path: `acme/${scE2e}`, visibility_level: 'Private', default_branch: 'main' }) } };
          }
          if (m === 'GET' && (u === `https://api.cnb.cool/acme/${scE2e}/-/git/branches` || u.startsWith(`https://api.cnb.cool/acme/${scE2e}/-/git/branches?`))) {
            return { ok: true, result: { status: 200, body: JSON.stringify([]) } };
          }
          if (m === 'GET' && u === 'https://api.cnb.cool/acme/secrets') {
            return { ok: true, result: { status: 200, body: JSON.stringify({ id: 'sec-e2e-6b', path: 'acme/secrets', visibility_level: 'Private' }) } };
          }
          return { ok: true, result: { status: 404, body: '{}' } };
        }
        if (req.method === 'cnb/sync_secrets') return { ok: true, result: { ok: true, synced: true } };
        if (req.method === 'cnb/bootstrap_repo') {
          // While h6b owns the new generation, verify h6a's old leaseToken is rejected with INIT_OWNERSHIP_CONFLICT!
          try {
            await vaultMod.updateInitJournal({
              pluginHome: tmpHome,
              scope: scE2e,
              initOpId: h6aCapturedLease.initOpId,
              generation: h6aCapturedLease.generation,
              leaseToken: h6aCapturedLease.leaseToken,
              patch: { steps: { bootstrapped: false } },
            });
          } catch (e) {
            if (e?.code === 'INIT_OWNERSHIP_CONFLICT') midHandoverOldTokenRejected = true;
          }
          return { ok: true, result: { ok: true, written: ['.cnb.yml'] } };
        }
        try {
          const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
          return { ok: true, result: r };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
        }
      },
    });
    const h6bRes = await rpc6e(h6bVm, 'ui/init_repo', {
      backend: 'cnb',
      owner: 'acme',
      repoName: scE2e,
      profileId: `p-${scE2e}`,
      vaultMode: 'isolated',
      vaultScope: scE2e,
      vaultPlatformToken: 'tok-e2e-6b',
    });
    assert.equal(h6bRes.ok, true, `Independent VM h6b MUST atomically hand over draining idle lease: ${JSON.stringify(h6bRes)}`);
    assert.equal(midHandoverOldTokenRejected, true, 'Old h6a leaseToken MUST fail INIT_OWNERSHIP_CONFLICT mid-handover');
    assert.equal((await vaultMod.inspectInitScope({ pluginHome: tmpHome, scope: scE2e })).initState, 'ready');
    await assert.rejects(
      () =>
        vaultMod.updateInitJournal({
          pluginHome: tmpHome,
          scope: scE2e,
          initOpId: h6aCapturedLease.initOpId,
          generation: h6aCapturedLease.generation,
          leaseToken: h6aCapturedLease.leaseToken,
          patch: { steps: { bootstrapped: false } },
        }),
      (err) => err?.code === 'INIT_OWNERSHIP_CONFLICT' || err?.code === 'VAULT_SCOPE_ALREADY_READY',
    );

    // ---- 6c (P1-3): fsyncStrict ignores EINVAL/ENOTSUP/EOPNOTSUPP, propagates ENOSPC/EBADF; secrets.enc replacement refreshes ownedFiles inode; cnb/sync_secrets exact OID/lease ----
    for (const okCode of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']) {
      assert.doesNotThrow(() =>
        vaultMod.fsyncStrict(0, {
          _testHooks: { fsyncSync: () => { const e = new Error(okCode); e.code = okCode; throw e; } },
        }),
      );
    }
    for (const badCode of ['ENOSPC', 'EBADF', 'EIO', 'EROFS']) {
      assert.throws(
        () =>
          vaultMod.fsyncStrict(0, {
            _testHooks: { fsyncSync: () => { const e = new Error(badCode); e.code = badCode; throw e; } },
          }),
        (err) => err?.code === badCode,
        `fsyncStrict MUST NOT swallow ${badCode}`,
      );
    }

    // secrets.enc replacement in prepareInitSecrets refreshes ownedFiles (dev, ino) from actual written tmpFd!
    const scIno = 'g6-ino-refresh';
    const initIno = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: scIno,
      mode: 'file-encrypted',
      ownerProfileId: 'p-ino',
      createOnly: true,
      initJournal: { ownerProfileId: 'p-ino', boundBackend: 'cnb', boundRepo: 'acme/ino', targetBranch: 'main', allowArchiveKeyInit: true },
      initialSecrets: { cnb_token: 'tok-ino' },
    });
    const secPathIno = path.join(tmpHome, 'vaults', scIno, 'secrets.enc');
    const provPathIno = path.join(tmpHome, 'vaults', scIno, 'provider.json');
    const oldSecIno = Number(fs.lstatSync(secPathIno).ino);
    await vaultMod.prepareInitSecrets({
      pluginHome: tmpHome,
      scope: scIno,
      initOpId: initIno.initOpId,
      generation: initIno.generation,
      leaseToken: initIno.leaseToken,
    });
    const newSecIno = Number(fs.lstatSync(secPathIno).ino);
    const provDocIno = JSON.parse(fs.readFileSync(provPathIno, 'utf8'));
    const ownedSecEntry = (provDocIno.ownedFiles || []).find((f) => String(f.relPath || '').endsWith('/secrets.enc'));
    assert.ok(ownedSecEntry, 'ownedFiles MUST track secrets.enc');
    assert.notEqual(newSecIno, oldSecIno, 'Atomic replace MUST create a new inode for secrets.enc');
    assert.equal(ownedSecEntry.ino, newSecIno, 'provider.json ownedFiles MUST refresh secrets.enc inode from actual written tmpFd');

    // cnb/sync_secrets exact refs/heads/<branch> + --force-with-lease CAS push rejects concurrent remote advance!
    const bareSecRepo = path.join(gitBase, 'acme', 'secrets.git');
    fs.mkdirSync(path.dirname(bareSecRepo), { recursive: true });
    execFileSync('git', ['init', '--bare', bareSecRepo]);
    const seedDir = path.join(gitBase, 'seed-sec');
    execFileSync('git', ['init', seedDir]);
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: seedDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir });
    execFileSync('git', ['checkout', '-B', 'main'], { cwd: seedDir });
    fs.writeFileSync(path.join(seedDir, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: seedDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: seedDir });
    execFileSync('git', ['remote', 'add', 'origin', bareSecRepo], { cwd: seedDir });
    execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd: seedDir });
    // Also create decoy branch feature/main
    execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/feature/main'], { cwd: seedDir });

    await assert.rejects(
      () =>
        workerMod.opCnbSyncSecrets(
          {
            secretsRepo: 'acme/secrets',
            secretsFile: 'clouddive.yml',
            branch: 'main',
            allowSlugs: ['acme/desk'],
            apiTokenOnly: true,
            _testGitBaseUrl: `file://${gitBase}`,
            _testSkipAnonymousCheck: true,
            _testBeforePush: () => {
              // Advance remote refs/heads/main concurrently right before push -> --force-with-lease MUST reject!
              fs.writeFileSync(path.join(seedDir, 'README.md'), 'concurrent-commit\n');
              execFileSync('git', ['add', 'README.md'], { cwd: seedDir });
              execFileSync('git', ['commit', '-m', 'concurrent'], { cwd: seedDir });
              execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd: seedDir });
            },
          },
          { cnb_git_token: 'tok-sec-git', gateway_sync_token: 'gw-sync-token-1234567890' },
          { fromStdio: false },
        ),
      /stale info|rejected|failed/i,
      'cnb/sync_secrets --force-with-lease MUST reject push when remote branch advanced concurrently',
    );
    // Without concurrent race, sync succeeds cleanly!
    const okSyncSec = await workerMod.opCnbSyncSecrets(
      {
        secretsRepo: 'acme/secrets',
        secretsFile: 'clouddive.yml',
        branch: 'main',
        allowSlugs: ['acme/desk'],
        apiTokenOnly: true,
        _testGitBaseUrl: `file://${gitBase}`,
        _testSkipAnonymousCheck: true,
      },
      { cnb_git_token: 'tok-sec-git', gateway_sync_token: 'gw-sync-token-1234567890' },
      { fromStdio: false },
    );
    assert.equal(okSyncSec.ok, true);
    assert.equal(okSyncSec.synced, true);

    // ---- 6d (P1-4): empty non-HTML 404 rejected, exec-bridge found:false + non-empty rejected, clearChatApiKey reads back chat_api_key_origin ----
    let http6dMode = 'empty-404';
    const store6d = new Map();
    const srv6d = http.createServer((req, res) => {
      const key = decodeURIComponent(String(req.url || '').split('/').pop() || '');
      if (req.url === '/v1/sys/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ initialized: true, sealed: false }));
        return;
      }
      if (req.method === 'GET') {
        if (store6d.has(key)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { data: { value: store6d.get(key) } } }));
          return;
        }
        if (http6dMode === 'empty-404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(''); // protocol-less empty non-HTML 404!
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [] }));
        return;
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}');
          store6d.set(key, parsed?.data?.value ?? parsed?.value ?? '');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (req.method === 'DELETE') {
        // Fake delete on legacy chat_api_key_origin only!
        if (!(http6dMode === 'stick-origin' && key === 'chat_api_key_origin')) {
          store6d.delete(key);
        }
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise((r) => srv6d.listen(0, '127.0.0.1', r));
    const port6d = srv6d.address().port;
    const prevTok6d = process.env.CD_G6D_VTOK;
    process.env.CD_G6D_VTOK = 'tok-6d';
    try {
      await vaultMod.initVaultScope({
        pluginHome: tmpHome,
        scope: 'g6d-http',
        mode: 'local-http',
        endpoint: `http://127.0.0.1:${port6d}`,
        tokenEnv: 'CD_G6D_VTOK',
        ownerProfileId: 'p-g6d',
        createOnly: true,
      });
      const httpProv6d = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'g6d-http' });
      http6dMode = 'empty-404';
      await assert.rejects(
        () => httpProv6d.readSecretStrict('chat_api_key_bundle'),
        (err) => err?.code === 'VAULT_HTTP_ERROR',
        'Empty non-HTML 404 without explicit JSON missing protocol MUST throw VAULT_HTTP_ERROR',
      );

      // Post-DELETE readback verification of legacy chat_api_key_origin
      http6dMode = 'stick-origin';
      await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'g6d-http', provider: 'deepseek', apiKey: 'sk-6d-origin', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g6d-origin-1' });
      store6d.set('chat_api_key_origin', JSON.stringify({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }));
      await assert.rejects(
        () => vaultMod.clearChatApiKey({ pluginHome: tmpHome, scope: 'g6d-http', clearSeq: 1, minKeyGen: 2 }),
        (err) => err?.code === 'VAULT_CLEAR_UNVERIFIED' && /chat_api_key_origin/i.test(err.message),
        'clearChatApiKey MUST read back chat_api_key_origin and throw VAULT_CLEAR_UNVERIFIED if still present',
      );
    } finally {
      srv6d.close();
      if (prevTok6d === undefined) delete process.env.CD_G6D_VTOK;
      else process.env.CD_G6D_VTOK = prevTok6d;
    }

    // exec-bridge found:false with non-empty value -> VAULT_CORRUPT_SECRET!
    const ebScript6d = path.join(tmpHome, 'bridge6d.cjs');
    fs.writeFileSync(
      ebScript6d,
      [
        '#!/usr/bin/env node',
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        "  process.stdout.write(JSON.stringify({ ok: true, found: false, value: 'sk-contradictory-non-empty' }));",
        '});',
      ].join('\n'),
      { mode: 0o700 },
    );
    const ebDir6d = path.join(tmpHome, 'vaults', 'g6d-eb');
    fs.mkdirSync(ebDir6d, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(ebDir6d, 'provider.json'),
      JSON.stringify({ schemaVersion: 2, scope: 'g6d-eb', provider: 'local-vault', mode: 'exec-bridge', enabled: true, allowedCommands: [ebScript6d], command: ebScript6d }),
      { mode: 0o600 },
    );
    const ebProv6d = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'g6d-eb' });
    await assert.rejects(
      () => ebProv6d.readSecretStrict('chat_api_key_bundle'),
      (err) => err?.code === 'VAULT_CORRUPT_SECRET',
      'exec-bridge found:false with non-empty value MUST throw VAULT_CORRUPT_SECRET',
    );
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(gitBase, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ============================================================================
// v0.5.9 Final Seal Regression Suites (5 P0 + 5 Pre-review Constraints + 3 P1 Groups)
// ============================================================================

test('v0.5.9 Group 1 (P0-1): opUp requireBaseline blocks POST /runtime/mode & AI push (both hybrid and cloud) on missing baseline (even if revoke succeeds), revokeFailed in hybrid mode, and staleRevokeIgnored even when matching bootId & E+1', async () => {
  const mkPendingUpHarness = ({
    hybridEnabled = true,
    statusHasMode = true,
    getModeFails = false,
    revokeStatus = 200,
    revokeBody = null,
  } = {}) => {
    let revokeCalls = 0;
    let postModeCalls = 0;
    let pushAiCalls = 0;
    let getModeCalls = 0;
    const h = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-v059-1',
        hybrid_mode_enabled: hybridEnabled,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-v059-1': {
            gen: 1,
            scope: 'default',
            allInstances: true,
            targetSns: [],
            clearedSns: [],
            revokeFence: hybridEnabled
              ? { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }
              : { mode: 'disable-seq', maxHostInjectSeq: 0 },
            reason: 'key-cleared',
            updatedAt: Date.now(),
          },
        },
        profiles: [{ id: 'p-v059-1', label: 'P59-1', backend: 'cnb', repo: 'acme/p59-1', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 2 } };
        if (req.method === 'vault/push_chat_config') {
          pushAiCalls += 1;
          return { ok: true, result: { ok: true } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/p59-1') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-59-1', slug: 'acme/p59-1', branch: 'main', status: 'running', business_id: 'biz-59-1' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u.endsWith('/status')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              cpus: 4,
              autoOverlay: true,
              ...(statusHasMode
                ? { runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-59-1', modeEpoch: 3 } }
                : {}),
            }),
          };
        }
        if (u.endsWith('/runtime/mode') && m === 'GET') {
          getModeCalls += 1;
          if (getModeFails === true || (getModeFails === 'first' && getModeCalls === 1)) {
            return { ok: false, status: 503, body: JSON.stringify({ error: 'transient 503' }) };
          }
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-59-1', modeEpoch: 3 } }) };
        }
        if (u.endsWith('/viewer-ticket')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-59-1', viewerPath: '/viewer?ticket=tk-59-1' }) };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          revokeCalls += 1;
          if (revokeStatus !== 200) return { ok: false, status: revokeStatus, body: JSON.stringify({ ok: false, error: 'revoke failed 503' }) };
          return { ok: true, status: 200, body: JSON.stringify(revokeBody) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') {
          postModeCalls += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    return { h, counts: () => ({ revokeCalls, postModeCalls, pushAiCalls }) };
  };

  // 1a: /status missing runtimeMode AND pre-ticket GET /runtime/mode fails 503, while active revoke SUCCEEDS ->
  //     active revoke still executes, but BOTH hybrid & cloud targets MUST do 0 POST /runtime/mode and 0 AI push (BASELINE_MODE_MISSING)!
  for (const hybridEnabled of [true, false]) {
    const { h, counts } = mkPendingUpHarness({
      hybridEnabled,
      statusHasMode: false,
      getModeFails: 'first',
      revokeStatus: 200,
      revokeBody: {
        ok: true,
        cleared: true, watermarkRecorded: true,
        modeBootId: 'boot-59-1',
        modeEpoch: 4,
        runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-59-1', modeEpoch: 4 },
        persistence: { mode: 'memory', persisted: false },
      },
    });
    const res = await h.callTool('clouddive_up', { profile: 'p-v059-1', openViewer: false });
    assert.equal(res.resMsg.ok, true);
    assert.equal(counts().revokeCalls, 1, `Active revoke MUST still run (hybrid=${hybridEnabled})`);
    assert.equal(counts().postModeCalls, 0, `Missing baseline MUST block POST /runtime/mode (hybrid=${hybridEnabled})`);
    assert.equal(counts().pushAiCalls, 0, `Missing baseline MUST block AI push (hybrid=${hybridEnabled})`);
    assert.equal(res.resMsg.result.runtimeModeSynced, false);
    assert.equal(res.resMsg.result.runtimeModeCode, 'BASELINE_MODE_MISSING');
    assert.equal(res.resMsg.result.aiConfigInjected, false);
    assert.equal(res.resMsg.result.aiInjectErrorCode, 'BASELINE_MODE_MISSING');
  }
  // 1a-ii: When GET /runtime/mode persistently fails 503 -> dual capability check fails closed (0 /chat/config, 0 /runtime/mode, 0 AI push)
  {
    const { h, counts } = mkPendingUpHarness({ hybridEnabled: true, statusHasMode: false, getModeFails: true });
    const res = await h.callTool('clouddive_up', { profile: 'p-v059-1', openViewer: false });
    assert.equal(res.resMsg.ok, true);
    assert.equal(counts().revokeCalls, 0);
    assert.equal(counts().postModeCalls, 0);
    assert.equal(counts().pushAiCalls, 0);
    assert.equal(res.resMsg.result.runtimeModeCode, 'BASELINE_MODE_MISSING');
  }

  // 1b: Target mode = hybrid + active revocation fails 503 -> 0 POST /runtime/mode, 0 AI push (REVOCATION_FAILED)!
  {
    const { h, counts } = mkPendingUpHarness({
      hybridEnabled: true,
      statusHasMode: true,
      revokeStatus: 503,
    });
    const res = await h.callTool('clouddive_up', { profile: 'p-v059-1', openViewer: false });
    assert.equal(res.resMsg.ok, true);
    assert.equal(counts().revokeCalls, 1);
    assert.equal(counts().postModeCalls, 0, 'Target hybrid with revokeFailed MUST do 0 POST /runtime/mode');
    assert.equal(counts().pushAiCalls, 0, 'Target hybrid with revokeFailed MUST do 0 AI push');
    assert.equal(res.resMsg.result.runtimeModeSynced, false);
    assert.equal(res.resMsg.result.runtimeModeCode, 'REVOCATION_FAILED');
    assert.equal(res.resMsg.result.aiInjectErrorCode, 'REVOCATION_FAILED');
  }

  // 1c: Active revoke returns staleRevokeIgnored: true EVEN THOUGH bootId matches AND modeEpoch happens to equal baseline+1 (4 === 3+1) ->
  //     NEVER treated as our own valid +1 step -> 0 POST /runtime/mode, 0 AI push (MODE_EPOCH_DRIFT_DURING_REVOKE) for BOTH hybrid and cloud!
  for (const hybridEnabled of [true, false]) {
    const { h, counts } = mkPendingUpHarness({
      hybridEnabled,
      statusHasMode: true,
      revokeStatus: 200,
      revokeBody: {
        ok: true,
        cleared: false, watermarkRecorded: true,
        staleRevokeIgnored: true,
        reason: 'source-mismatch',
        modeBootId: 'boot-59-1',
        modeEpoch: 4, // coincidentally baseline(3) + 1 due to another actor's DELETE!
        runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-59-1', modeEpoch: 4 },
        persistence: { mode: 'memory', persisted: false },
      },
    });
    const res = await h.callTool('clouddive_up', { profile: 'p-v059-1', openViewer: false });
    assert.equal(res.resMsg.ok, true);
    assert.equal(counts().revokeCalls, 1);
    assert.equal(counts().postModeCalls, 0, `staleRevokeIgnored MUST NOT allow POST /runtime/mode (hybrid=${hybridEnabled})`);
    assert.equal(counts().pushAiCalls, 0, `staleRevokeIgnored MUST NOT allow AI push (hybrid=${hybridEnabled})`);
    assert.equal(res.resMsg.result.runtimeModeCode, 'MODE_EPOCH_DRIFT_DURING_REVOKE');
    assert.equal(res.resMsg.result.aiInjectErrorCode, 'MODE_EPOCH_DRIFT_DURING_REVOKE');
  }
});

test('v0.5.9 Group 2 (P0-2 + Constraint 1): KV lock Fail-Closed on timeout/EIO/missing-lockId (0 fn exec), live holder >30s never stolen, dead holder without CAS -> KV_LOCK_ORPHANED_REQUIRES_RECOVERY + forceRecover, client pre-generated lockId dropped-reply auto-release, and CAS 409 KV_WRITE_CONFLICT without auto-rebind', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v059-g2-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v59-g2-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // 2a: Acquire RPC timeout / EIO / ok:false / missing lockId / mismatched lockId ALL throw KV_LOCK_FAILED with 0 PUT /kv!
    for (const [label, handler] of [
      ['timeout', async () => { const e = new Error('RPC timeout'); e.code = 'ETIMEDOUT'; throw e; }],
      ['eio', async () => { const e = new Error('EIO disk error'); e.code = 'EIO'; throw e; }],
      ['ok-false', async () => ({ ok: false, errorCode: 'UNKNOWN_ERR', message: 'worker lock rejected' })],
      ['missing-lockId', async () => ({ ok: true, result: { ok: true } })],
      ['mismatched-lockId', async () => ({ ok: true, result: { ok: true, lockId: 'wrong-lock-id' } })],
    ]) {
      let kvPuts = 0;
      const hFail = createBrainHarness({
        strictKvLock: true,
        kvInitial: { default_backend: 'cnb', auto_overlay: true, profiles: [] },
        kvFetchOverride: async (init) => {
          if (init.method === 'PUT') kvPuts += 1;
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/acquire_kv_lock') return handler(req);
          if (req.method === 'vault/release_kv_lock') return { ok: true, result: { ok: true, released: false } };
          return { ok: true, result: {} };
        },
      });
      const r = await rpcOf(hFail, 'ui/update_preferences', { auto_overlay: false });
      assert.equal(r.ok, false, `[${label}] MUST fail closed`);
      assert.equal(r.errorCode, 'KV_LOCK_FAILED', `[${label}] MUST throw KV_LOCK_FAILED`);
      assert.equal(kvPuts, 0, `[${label}] MUST execute 0 PUT /kv`);
    }

    // 2b: Live holder lock older than 30s (e.g., 120s old!) is NEVER stolen!
    const lkLive = await vaultMod.acquireKvLock({ pluginHome: tmpHome, lockId: 'live-old-lock', clientId: 'vm-live', notAfter: Date.now() + 5000 });
    assert.equal(lkLive.ok, true);
    const oldDoc = JSON.parse(fs.readFileSync(lkLive.lockPath, 'utf8'));
    oldDoc.acquiredAt = Date.now() - 120_000;
    fs.writeFileSync(lkLive.lockPath, `${JSON.stringify(oldDoc)}\n`, { mode: 0o600 });
    await assert.rejects(
      () => vaultMod.acquireKvLock({ pluginHome: tmpHome, lockId: 'stealer-lock', waitMs: 80, notAfter: Date.now() + 5000 }),
      (err) => err?.code === 'VAULT_KV_LOCK_BUSY',
      'Live holder lock older than 30s MUST NEVER be stolen!',
    );
    await assert.rejects(
      () => vaultMod.forceRecoverOrphanedKvLock({ pluginHome: tmpHome }),
      (err) => err?.code === 'KV_LOCK_HOLDER_ALIVE',
      'forceRecoverOrphanedKvLock MUST refuse while holder PID is alive',
    );
    await vaultMod.releaseKvLock({ pluginHome: tmpHome, lockId: 'live-old-lock' });

    // 2c: Dead holder (ESRCH) WITHOUT CAS -> Fail-Closed KV_LOCK_ORPHANED_REQUIRES_RECOVERY;
    //     explicit forceRecoverOrphanedKvLock recovers it; WITH casSupported=true dead lock auto-reclaims!
    const lockPath = path.join(tmpHome, 'vaults', '.locks', '_kv.lock');
    fs.writeFileSync(lockPath, `${JSON.stringify({ scope: '_kv', lockId: 'dead-orphan-1', clientId: 'vm-dead', pid: 99999999, acquiredAt: Date.now() - 5000 })}\n`, { mode: 0o600 });
    await assert.rejects(
      () => vaultMod.acquireKvLock({ pluginHome: tmpHome, lockId: 'new-writer', waitMs: 50, casSupported: false, notAfter: Date.now() + 5000 }),
      (err) => err?.code === 'KV_LOCK_ORPHANED_REQUIRES_RECOVERY',
      'Dead holder without server CAS MUST throw KV_LOCK_ORPHANED_REQUIRES_RECOVERY',
    );
    const rec = await vaultMod.forceRecoverOrphanedKvLock({ pluginHome: tmpHome, expectedLockId: 'dead-orphan-1', expectedPid: 99999999 });
    assert.equal(rec.ok, true);
    assert.equal(rec.recovered, true);
    // Now with casSupported: true, a dead-PID lock CAN auto-reclaim
    fs.writeFileSync(lockPath, `${JSON.stringify({ scope: '_kv', lockId: 'dead-cas-1', clientId: 'vm-dead', pid: 99999999, acquiredAt: Date.now() - 5000 })}\n`, { mode: 0o600 });
    const reclaimed = await vaultMod.acquireKvLock({ pluginHome: tmpHome, lockId: 'cas-writer', waitMs: 50, casSupported: true, notAfter: Date.now() + 5000 });
    assert.equal(reclaimed.ok, true);
    assert.equal(reclaimed.lockId, 'cas-writer');
    await vaultMod.releaseKvLock({ pluginHome: tmpHome, lockId: 'cas-writer', dev: reclaimed.dev, ino: reclaimed.ino });

    // 2d: Client pre-generates lockId -> Worker acquires lock, reply drops (timeout) ->
    //     main.js catch idempotently calls release_kv_lock({ lockId }) so Worker is NOT permanently deadlocked!
    let dropFirstAcquireReply = true;
    let capturedDroppedLockId = '';
    const hDropReply = createBrainHarness({
      strictKvLock: true,
      kvInitial: { default_backend: 'cnb', auto_overlay: true, profiles: [] },
      nodeHandler: async (req) => {
        if (req.method === 'vault/acquire_kv_lock' && dropFirstAcquireReply) {
          dropFirstAcquireReply = false;
          capturedDroppedLockId = req.params?.lockId || '';
          // Worker actually acquires the lock on disk, then reply drops before reaching main.js!
          await workerMod.handleRpcMethod('vault/acquire_kv_lock', { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
          throw new Error('simulated IPC reply timeout after lock acquired');
        }
        try {
          const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
          return { ok: true, result: r };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
        }
      },
    });
    const firstDrop = await rpcOf(hDropReply, 'ui/update_preferences', { auto_overlay: false });
    assert.equal(firstDrop.ok, false);
    assert.equal(firstDrop.errorCode, 'KV_LOCK_FAILED');
    assert.ok(capturedDroppedLockId.length > 0, 'Client MUST pre-generate unique lockId before acquire_kv_lock');
    const inspAfterDrop = await vaultMod.inspectKvLock({ pluginHome: tmpHome });
    assert.equal(inspAfterDrop.locked, false, 'Dropped acquire reply MUST be idempotently released via pre-generated lockId (zero deadlock)');
    const nextOk = await rpcOf(hDropReply, 'ui/update_preferences', { auto_overlay: false });
    assert.equal(nextOk.ok, true, 'Subsequent write MUST succeed cleanly after dropped-reply cleanup');
    assert.equal(hDropReply.getKv().auto_overlay, false);

    // 2e: Storage-side conditional CAS (X-CloudDive-Expected-Rev) returns 409 on stale late PUT ->
    //     throws KV_WRITE_CONFLICT and NEVER auto-rebinds an old save onto a newer clearSeq!
    let casKv = {
      _kvRev: 3,
      default_backend: 'cnb',
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
      ai_key_push_gates: { default: { clearSeq: 0, minKeyGen: 0, nextIssuedKeyGen: 1, lastVerifiedKeyGen: 1, blocked: false } },
      profiles: [],
    };
    let injectConcurrentClearBeforePut = true;
    const seenExpectedRevs = [];
    const hCas = createBrainHarness({
      kvInitial: casKv,
      kvFetchOverride: async (init) => {
        const m = String(init.method || 'GET').toUpperCase();
        if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(casKv) };
        if (m === 'PUT') {
          const expRev = init.headers?.['X-CloudDive-Expected-Rev'];
          seenExpectedRevs.push(expRev);
          if (injectConcurrentClearBeforePut) {
            injectConcurrentClearBeforePut = false;
            // Concurrent writer advances _kvRev (3 -> 4) & clearSeq (0 -> 1) before our stale PUT lands!
            casKv = {
              ...casKv,
              _kvRev: 4,
              ai_key_push_gates: { default: { clearSeq: 1, minKeyGen: 2, nextIssuedKeyGen: 2, lastVerifiedKeyGen: 1, blocked: true } },
            };
          }
          if (Number(expRev) !== Number(casKv._kvRev)) {
            return { ok: false, status: 409, json: async () => ({ ok: false, error: 'rev conflict' }) };
          }
          casKv = JSON.parse(String(init.body || '{}'));
          return { ok: true, status: 204, json: async () => ({}) };
        }
        return null;
      },
      nodeHandler: async (req) => {
        try {
          const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
          return { ok: true, result: r };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
        }
      },
    });
    const staleCasSave = await rpcOf(hCas, 'ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'deepseek', model: 'should-not-rebind' },
      apiKey: 'sk-cas-stale-save',
    });
    assert.equal(staleCasSave.ok, false);
    assert.equal(staleCasSave.errorCode, 'KV_WRITE_CONFLICT');
    assert.equal(seenExpectedRevs[0], '3', 'PUT /kv MUST send X-CloudDive-Expected-Rev matching read _kvRev');
    assert.equal(casKv.ai_key_push_gates.default.clearSeq, 1);
    assert.equal(casKv.ai_key_push_gates.default.blocked, true, 'CAS conflict MUST preserve newer clearSeq=1 blocked gate without rebinding');
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.9 Group 3 (P0-3 + Constraint 2): separate strict arg validation for set vs clear (rejects missing/null/string/0), incomplete receipts never unblock or clear pendingClear, and same-clearSeq verified K2 is unconditionally protected even against huge reqMinKeyGen', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v059-g3-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    // 3a: vault/set_chat_api_key strict argument validation (rejects missing, null, string "1", keyGen: 0, missing saveOpId)
    const badSetParamsList = [
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', minKeyGen: 0, keyGen: 1, saveOpId: 'op-1' }, // missing expectedClearSeq
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: '0', minKeyGen: 0, keyGen: 1, saveOpId: 'op-1' }, // string
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: null, minKeyGen: 0, keyGen: 1, saveOpId: 'op-1' }, // null
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: 0, minKeyGen: '0', keyGen: 1, saveOpId: 'op-1' }, // string minKeyGen
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: 0, minKeyGen: null, keyGen: 1, saveOpId: 'op-1' }, // null minKeyGen
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: 0, minKeyGen: 0, keyGen: 0, saveOpId: 'op-1' }, // keyGen=0
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: 0, minKeyGen: 0, keyGen: '1', saveOpId: 'op-1' }, // string keyGen
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1 }, // missing saveOpId
      { scope: 'default', provider: 'deepseek', apiKey: 'sk-1', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: '   ' }, // blank saveOpId
    ];
    for (const p of badSetParamsList) {
      await assert.rejects(
        () => workerMod.handleRpcMethod('vault/set_chat_api_key', { ...p, pluginHome: tmpHome }, {}, { fromStdio: false }),
        (err) => err?.code === 'INVALID_ARGUMENT',
        `set_chat_api_key MUST reject invalid args: ${JSON.stringify(p)}`,
      );
    }

    // 3b: vault/clear_chat_api_key strict argument validation (rejects 0/null/missing/string; succeeds with clearSeq>0, minKeyGen>0 WITHOUT expectedClearSeq/saveOpId!)
    for (const p of [
      { scope: 'default', clearSeq: 0, minKeyGen: 1 },
      { scope: 'default', clearSeq: 1, minKeyGen: 0 },
      { scope: 'default', clearSeq: '1', minKeyGen: 1 },
      { scope: 'default', clearSeq: 1, minKeyGen: '1' },
      { scope: 'default', clearSeq: null, minKeyGen: 1 },
      { scope: 'default', minKeyGen: 1 },
      { scope: 'default', clearSeq: 1 },
    ]) {
      await assert.rejects(
        () => workerMod.handleRpcMethod('vault/clear_chat_api_key', { ...p, pluginHome: tmpHome }, {}, { fromStdio: false }),
        (err) => err?.code === 'INVALID_ARGUMENT',
        `clear_chat_api_key MUST reject invalid args: ${JSON.stringify(p)}`,
      );
    }
    const validClear1 = await workerMod.handleRpcMethod(
      'vault/clear_chat_api_key',
      { pluginHome: tmpHome, scope: 'default', clearSeq: 1, minKeyGen: 1 },
      {},
      { fromStdio: false },
    );
    assert.equal(validClear1.ok, true);
    assert.equal(validClear1.clearVerified, true);
    assert.equal(validClear1.clearSeq, 1);
    assert.equal(validClear1.minKeyGen, 1);

    // 3c: Same-clearSeq verified new save K2 -> delayed clear at SAME clearSeq=1 with HUGE reqMinKeyGen=999
    //     MUST still return staleClearIgnored: true and NEVER delete K2!
    const saveK2 = await workerMod.handleRpcMethod(
      'vault/set_chat_api_key',
      {
        pluginHome: tmpHome,
        scope: 'default',
        provider: 'deepseek',
        apiKey: 'sk-k2-protected-forever',
        expectedClearSeq: 1,
        minKeyGen: 1,
        keyGen: 2,
        saveOpId: 'save-k2-op',
      },
      {},
      { fromStdio: false },
    );
    assert.equal(saveK2.ok, true);
    assert.equal(saveK2.keyGen, 2);

    const staleHighMinClear = await workerMod.handleRpcMethod(
      'vault/clear_chat_api_key',
      { pluginHome: tmpHome, scope: 'default', clearSeq: 1, minKeyGen: 999 },
      {},
      { fromStdio: false },
    );
    assert.equal(staleHighMinClear.ok, true);
    assert.equal(staleHighMinClear.staleClearIgnored, true, 'Same-clearSeq verified K2 MUST return staleClearIgnored even for huge reqMinKeyGen=999');
    assert.equal(await vaultMod.readChatApiKeyInternal({ pluginHome: tmpHome, scope: 'default' }), 'sk-k2-protected-forever');

    // 3d: Incomplete receipts for set_chat_api_key (missing ok / scope / pushable) NEVER unblock gate;
    //     incomplete receipts for clear_chat_api_key (missing ok / scope / clearVerified / minKeyGen) NEVER clear pendingClear!
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v59-g3-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    for (const [label, badReceipt] of [
      ['missing-ok', (p) => ({ scope: p.scope, configured: true, pushable: true, verifiedReadback: true, clearSeq: p.expectedClearSeq, keyGen: p.keyGen, saveOpId: p.saveOpId })],
      ['wrong-scope', (p) => ({ ok: true, scope: 'other', configured: true, pushable: true, verifiedReadback: true, clearSeq: p.expectedClearSeq, keyGen: p.keyGen, saveOpId: p.saveOpId })],
      ['missing-pushable', (p) => ({ ok: true, scope: p.scope, configured: true, verifiedReadback: true, clearSeq: p.expectedClearSeq, keyGen: p.keyGen, saveOpId: p.saveOpId })],
    ]) {
      const hBadSet = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
          ai_key_push_gates: { default: { clearSeq: 1, minKeyGen: 2, nextIssuedKeyGen: 2, blocked: true } },
          profiles: [],
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/set_chat_api_key') return { ok: true, result: badReceipt(req.params) };
          return { ok: true, result: {} };
        },
      });
      const r = await rpcOf(hBadSet, 'ui/save_ai_config', { global_ai: { enabled: true, provider: 'deepseek' }, apiKey: 'sk-incomplete-receipt' });
      assert.equal(r.ok, false, `Incomplete set receipt (${label}) MUST fail`);
      assert.equal(r.errorCode, 'VAULT_WRITE_UNVERIFIED');
      assert.equal(hBadSet.getKv().ai_key_push_gates.default.blocked, true, `Incomplete set receipt (${label}) MUST NOT unblock gate`);
    }

    for (const [label, badClearReceipt] of [
      ['missing-ok', (p) => ({ scope: p.scope, clearVerified: true, clearSeq: p.clearSeq, minKeyGen: p.minKeyGen })],
      ['wrong-scope', (p) => ({ ok: true, scope: 'other', clearVerified: true, clearSeq: p.clearSeq, minKeyGen: p.minKeyGen })],
      ['missing-clearVerified', (p) => ({ ok: true, scope: p.scope, clearSeq: p.clearSeq, minKeyGen: p.minKeyGen })],
      ['missing-minKeyGen', (p) => ({ ok: true, scope: p.scope, clearVerified: true, clearSeq: p.clearSeq })],
    ]) {
      const hBadClr = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
          profiles: [],
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/clear_chat_api_key') return { ok: true, result: badClearReceipt(req.params) };
          return { ok: true, result: {} };
        },
      });
      const r = await rpcOf(hBadClr, 'ui/clear_ai_key', { scope: 'default' });
      assert.equal(r.ok, false, `Incomplete clear receipt (${label}) MUST fail`);
      assert.equal(r.errorCode, 'VAULT_CLEAR_UNVERIFIED');
      assert.ok(hBadClr.getKv().ai_key_push_gates.default.pendingClear, `Incomplete clear receipt (${label}) MUST keep pendingClear in /kv`);
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.9 Group 4 (P0-4 + Constraints 3 & 4): real runtime+plugin cross-scope source-mismatch, maxHostKeyGen=0 persisted across offline retry, paused in-flight disable A vs B re-enable+same K1 (hostInjectSeq=2 -> staleRevokeIgnored), legacy gateway GATEWAY_FENCE_UNSUPPORTED, and all 3 clear entries isolate pendingClear KV failure without skipping remote revoke', async () => {
  const { createChatSecretsManager } = await import('../runtime/chat-secrets.mjs');
  const { buildDefaultRuntimeMode, bumpRuntimeModeEpoch } = await import('../runtime/runtime-mode.mjs');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v059-g4-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v59-g4-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // 4a: First clear (nextMinKeyGen=1) persists maxHostKeyGen=0 in pending_ai_revocations[pid].revokeFence,
    //     survives offline round, and sends exact { hostKeySource: 'scope:default', maxHostKeyGen: 0 } on retry!
    let online4a = false;
    const sentRevokeBodies4a = [];
    const h4a = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-4a',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-4a', label: 'P4A', backend: 'cnb', repo: 'acme/p4a', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        try {
          const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
          return { ok: true, result: r };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
        }
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify(
              online4a
                ? { list: [{ sn: 'sn-4a', slug: 'acme/p4a', branch: 'main', status: 'running', business_id: 'biz-4a' }], total: 1, has_more: false }
                : { list: [{ sn: 'sn-4a', slug: 'acme/p4a', branch: 'main', status: 'closed', business_id: 'biz-4a' }], total: 1, has_more: false },
            ),
          };
        }
        if (u.endsWith('/runtime/mode')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-4a', modeEpoch: 1 } }) };
        }
        if (u.endsWith('/chat/config') && req.method === 'POST') {
          sentRevokeBodies4a.push(JSON.parse(req.body || '{}'));
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-4a', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const clrZero = await rpcOf(h4a, 'ui/clear_ai_key', { scope: 'default' });
    assert.equal(clrZero.ok, true);
    assert.equal(clrZero.result.minKeyGen, 1);
    assert.deepEqual(h4a.getKv().pending_ai_revocations['p-4a']?.obligations?.[0]?.revokeFence, {
      mode: 'source-key-gen',
      hostKeySource: 'scope:default',
      maxHostKeyGen: 0,
      maxSourceInjectSeq: 0,
    }, 'First clear MUST persist maxHostKeyGen=0 and maxSourceInjectSeq=0 without omitting zero');
    // Come online and retry via ui/sync_hybrid_and_ai -> MUST send persisted { hostKeySource: 'scope:default', maxHostKeyGen: 0 }!
    online4a = true;
    await rpcOf(h4a, 'ui/sync_hybrid_and_ai', { profile: 'p-4a', syncMode: false, syncAi: true });
    assert.equal(sentRevokeBodies4a.length, 1);
    assert.equal(sentRevokeBodies4a[0].hostKeySource, 'scope:default');
    assert.equal(sentRevokeBodies4a[0].maxHostKeyGen, 0);

    // 4b: Paused right before gateway processes A's disable-AI revoke -> B completes revoke, re-enables AI & injects SAME key K1 (hostInjectSeq=2) ->
    //     A's delayed revoke (maxHostInjectSeq=1) reaches REAL runtime chat-secrets manager -> staleRevokeIgnored (newer-inject-seq), K1 stays intact!
    const tmpHome4b = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v059-g4b-'));
    let sharedKv4b = {
      _kvRev: 0,
      host_inject_seq: 0,
      default_backend: 'cnb',
      defaultProfileId: 'p-4b',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', injectOnBoot: true },
      profiles: [{ id: 'p-4b', label: 'P4B', backend: 'cnb', repo: 'acme/p4b', branch: 'main', port: 18866 }],
    };
    let gwMode4b = buildDefaultRuntimeMode('hybrid', { modeBootId: 'boot-4b', modeEpoch: 1 });
    const gwSecrets4b = createChatSecretsManager({
      env: {},
      getPersistPolicy: () => gwMode4b.chatPersistPolicy,
    });
    let pauseFirstDisableRevokeAtGw = false;
    let pausedAResolve = null;
    let releaseA = null;
    const pausedA = new Promise((r) => { pausedAResolve = r; });
    const gwClearResponses4b = [];

    const mkHarness4b = () =>
      createBrainHarness({
        kvInitial: sharedKv4b,
        kvFetchOverride: async (init) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(sharedKv4b) };
          if (m === 'PUT') {
            sharedKv4b = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 204, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/push_chat_config') {
            const res = await workerMod.opVaultPushChatConfig(req.params || {}, {
              _pluginHome: tmpHome4b,
              _transportFn: async (tReq) => {
                const body = JSON.parse(tReq.body);
                const out = await gwSecrets4b.updateConfig(body, { managedByHost: true });
                return {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ ...out, modeBootId: gwMode4b.modeBootId, modeEpoch: gwMode4b.modeEpoch, runtimeMode: gwMode4b }),
                };
              },
            });
            return { ok: true, result: res };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome4b }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-4b', slug: 'acme/p4b', branch: 'main', status: 'running', business_id: 'biz-4b' }], total: 1, has_more: false }) };
          }
          if (u.endsWith('/viewer-ticket')) {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-4b', viewerPath: '/viewer?ticket=tk-4b' }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'GET') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...gwMode4b } }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'POST') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...gwMode4b } }) };
          }
          if (u.endsWith('/chat/config') && m === 'POST') {
            const body = JSON.parse(req.body || '{}');
            if (pauseFirstDisableRevokeAtGw && body.clearHostManaged === true && body.maxHostInjectSeq === 1) {
              pauseFirstDisableRevokeAtGw = false;
              pausedAResolve?.();
              await new Promise((r) => { releaseA = r; });
            }
            const out = gwSecrets4b.clearHostManagedMemoryOverride(body);
            if (!out.staleRevokeIgnored) {
              gwMode4b = bumpRuntimeModeEpoch(gwMode4b);
            }
            const payload = {
              ok: true,
              cleared: Boolean(out.cleared),
              watermarkRecorded: out.watermarkRecorded === true,
              ...(out.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: out.reason } : {}),
              modeBootId: gwMode4b.modeBootId,
              modeEpoch: gwMode4b.modeEpoch,
              runtimeMode: { ...gwMode4b },
              persistence: { mode: 'memory', persisted: false, cleared: Boolean(out.cleared) },
            };
            gwClearResponses4b.push({ reqBody: body, resp: payload });
            return { ok: true, status: 200, body: JSON.stringify(payload) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

    const vmA = mkHarness4b();
    const vmB = mkHarness4b();
    // Initial save + push K1 -> hostInjectSeq = 1
    const initSave4b = await rpcOf(vmA, 'ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' },
      apiKey: 'sk-same-k1-re-enable',
      syncRunning: true,
    });
    assert.equal(initSave4b.ok, true);
    assert.equal(sharedKv4b.host_inject_seq, 1);
    assert.equal(gwSecrets4b.getResolvedConfig().apiKey, 'sk-same-k1-re-enable');
    assert.equal(gwSecrets4b.getPublicConfig().hostInjectSeq, 1);

    // A initiates disable AI (captures maxHostInjectSeq=1), PAUSES right before gateway processes A's HTTP request
    pauseFirstDisableRevokeAtGw = true;
    const disableAPromise = rpcOf(vmA, 'ui/save_ai_config', { global_ai: { enabled: false } });
    await pausedA;

    // B finishes pending revoke, re-enables AI & re-injects the SAME key K1 -> hostInjectSeq = 2!
    const bFinishRevoke = await rpcOf(vmB, 'ui/sync_hybrid_and_ai', { profile: 'p-4b', syncMode: false, syncAi: false });
    assert.equal(bFinishRevoke.ok, true);
    // Explicitly settle pending via repeat disable or sync (sync with syncMode=false only runs revoke if pending; trigger via syncMode=true!)
    const bSettle = await rpcOf(vmB, 'ui/sync_hybrid_and_ai', { profile: 'p-4b', syncMode: true, syncAi: false });
    assert.equal(bSettle.ok, true);
    assert.equal(sharedKv4b.pending_ai_revocations['p-4b'], undefined, 'B settles pending revocation');
    assert.equal(gwSecrets4b.getPublicConfig().hasMemoryOverride, false, 'K1 cleared by B');

    const bReEnable = await rpcOf(vmB, 'ui/save_ai_config', { global_ai: { enabled: true }, syncRunning: true });
    assert.equal(bReEnable.ok, true);
    assert.equal(sharedKv4b.host_inject_seq, 2, 'B re-injection MUST advance host_inject_seq to 2');
    assert.equal(gwSecrets4b.getResolvedConfig().apiKey, 'sk-same-k1-re-enable');
    assert.equal(gwSecrets4b.getPublicConfig().hostInjectSeq, 2);
    const epochBeforeLateA = gwMode4b.modeEpoch;

    // Release A's delayed HTTP request (maxHostInjectSeq=1) -> gateway returns staleRevokeIgnored (newer-inject-seq), K1 INTACT!
    releaseA();
    await disableAPromise;
    const lateAResp = gwClearResponses4b.find((x) => x.reqBody.maxHostInjectSeq === 1 && x.resp.staleRevokeIgnored === true);
    assert.ok(lateAResp, 'A delayed revoke (maxHostInjectSeq=1) MUST receive staleRevokeIgnored=true from gateway');
    assert.equal(lateAResp.resp.reason, 'newer-inject-seq');
    assert.equal(gwMode4b.modeEpoch, epochBeforeLateA, 'staleRevokeIgnored MUST NOT bump modeEpoch');
    assert.equal(gwSecrets4b.getResolvedConfig().apiKey, 'sk-same-k1-re-enable', 'Re-injected K1 (hostInjectSeq=2) MUST survive A delayed revoke!');

    // 4c: Legacy gateway lacking scopedHostKeyFence: true, monotonicRevokeWatermarks: true -> 0 POST /chat/config, preserves pending, reports GATEWAY_FENCE_UNSUPPORTED!
    let legacyChatPosts = 0;
    const hOldGw = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-oldgw',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-oldgw', label: 'OldGW', backend: 'cnb', repo: 'acme/oldgw', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/clear_chat_api_key') {
          return { ok: true, result: { ok: true, scope: req.params.scope, clearVerified: true, clearSeq: req.params.clearSeq, minKeyGen: req.params.minKeyGen } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-old', slug: 'acme/oldgw', branch: 'main', status: 'running', business_id: 'biz-old' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/runtime/mode')) {
          // Legacy gateway WITHOUT scopedHostKeyFence: true, monotonicRevokeWatermarks: true!
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', modeBootId: 'b-old', modeEpoch: 1 } }) };
        }
        if (u.endsWith('/chat/config') && req.method === 'POST') {
          legacyChatPosts += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-old', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const oldGwClr = await rpcOf(hOldGw, 'ui/clear_ai_key', { scope: 'default' });
    assert.equal(oldGwClr.ok, true);
    assert.equal(legacyChatPosts, 0, 'Legacy gateway missing scopedHostKeyFence MUST receive 0 blind POST /chat/config');
    assert.equal(oldGwClr.result.revocation.ok, false);
    assert.equal(oldGwClr.result.revocation.failedRevocations[0].code, 'GATEWAY_FENCE_UNSUPPORTED');
    assert.ok(hOldGw.getKv().pending_ai_revocations['p-oldgw'], 'Pending MUST be preserved on GATEWAY_FENCE_UNSUPPORTED');

    // 4d (v0.5.11 P1-B split): All 3 clear entries isolate pendingClear KV failure WITHOUT skipping remote gateway revoke:
    //     - Definite reject (409 -> KV_WRITE_CONFLICT): lock released, subsequent settlement PUTs succeed!
    //     - Unknown outcome (503 -> KV_WRITE_OUTCOME_UNKNOWN): lock quarantined, remote revoke STILL runs, subsequent settlement PUTs blocked by KV_LOCK_QUARANTINED_PUT_UNKNOWN!
    for (const [bkMode, failStatus, expectedBkCode, expectRevOk] of [
      ['definite-reject-409', 409, 'KV_WRITE_CONFLICT', true],
      ['unknown-quarantine-503', 503, 'KV_WRITE_OUTCOME_UNKNOWN', false],
    ]) {
      for (const [name, method, params, scope, profId, repo, biz, isIso] of [
        ['ui/clear_ai_key', 'ui/clear_ai_key', { scope: 'default' }, 'default', 'p-bk1', 'acme/bk1', 'biz-bk1', false],
        ['ui/save_ai_config(clearApiKey)', 'ui/save_ai_config', { clearApiKey: true }, 'default', 'p-bk2', 'acme/bk2', 'biz-bk2', false],
        ['ui/clear_scope_chat_api_key', 'ui/clear_scope_chat_api_key', { scope: 'iso-bk' }, 'iso-bk', 'p-bk3', 'acme/bk3', 'biz-bk3', true],
      ]) {
        let kvPutNum = 0;
        let gwRevoked = 0;
        const gwFetch = async (req) => {
          const u = String(req.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: `sn-${biz}`, slug: repo, branch: 'main', status: 'running', business_id: biz }], total: 1, has_more: false }) };
          }
          if (u.endsWith('/runtime/mode')) {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-bk', modeEpoch: 1 } }) };
          }
          if (u.endsWith('/chat/config') && req.method === 'POST') {
            gwRevoked += 1;
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-bk', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: '{}' };
        };
        const hBk = createBrainHarness({
          kvInitial: {
            default_backend: 'cnb',
            defaultProfileId: profId,
            hybrid_mode_enabled: true,
            global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
            profiles: [
              isIso
                ? { id: profId, label: profId, backend: 'cnb', repo, branch: 'main', port: 18866, vaultMode: 'isolated', vaultScope: scope, aiOverride: { mode: 'isolated-custom', provider: 'deepseek', model: 'deepseek-chat' } }
                : { id: profId, label: profId, backend: 'cnb', repo, branch: 'main', port: 18866 },
            ],
          },
          kvFetchOverride: async (init) => {
            if (init.method === 'PUT') {
              kvPutNum += 1;
              // Fail ONLY PUT #2 (clearPendingClearOnKv) with failStatus!
              if (kvPutNum === 2) return { ok: false, status: failStatus, json: async () => ({ error: `pendingClear cleanup ${failStatus}` }) };
            }
            return null;
          },
          nodeHandler: async (req) => {
            if (req.method === 'vault/clear_chat_api_key') {
              return { ok: true, result: { ok: true, scope: req.params.scope, clearVerified: true, clearSeq: req.params.clearSeq, minKeyGen: req.params.minKeyGen } };
            }
            if (req.method === 'vault/proxy_fetch') {
              const r = await gwFetch({ url: req.params.url, method: req.params.method, body: req.params.body });
              return { ok: true, result: r };
            }
            return { ok: true, result: {} };
          },
          fetchHandler: gwFetch,
        });
        const resBk = await rpcOf(hBk, method, params);
        assert.equal(resBk.ok, false, `[${bkMode}/${name}] MUST report bookkeepingErr`);
        assert.equal(resBk.errorCode, expectedBkCode);
        assert.equal(gwRevoked, 1, `[${bkMode}/${name}] MUST NOT skip remote gateway revocation when pendingClear KV cleanup fails!`);
        assert.equal(resBk.details?.localErr, null);
        assert.equal(resBk.details?.bookkeepingErr?.code, expectedBkCode);
        assert.equal(resBk.details?.revocation?.ok, expectRevOk);
        assert.equal(resBk.details?.revocation?.revokedInstances?.length, 1);
        if (!expectRevOk) {
          assert.equal(
            resBk.details?.revocation?.settlementErrors?.some((e) => e.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN'),
            true,
            `[${bkMode}/${name}] After 503 quarantine, subsequent settlement PUT MUST be rejected with KV_LOCK_QUARANTINED_PUT_UNKNOWN`,
          );
        } else {
          assert.equal(hBk.getKv().pending_ai_revocations[profId], undefined, `[${bkMode}/${name}] After 409 lock release, settlement PUT MUST succeed`);
        }
      }
    }

    // 4e: Cross-scope source-mismatch (default@9 late revoke hits gateway holding isolated@1) ->
    //     REAL runtime returns staleRevokeIgnored: true (reason: 'source-mismatch'), isolated@1 stays intact & modeEpoch unchanged!
    let gwMode4e = buildDefaultRuntimeMode('hybrid', { modeBootId: 'boot-4e', modeEpoch: 5 });
    const gwSecrets4e = createChatSecretsManager({
      env: {},
      getPersistPolicy: () => gwMode4e.chatPersistPolicy,
    });
    await gwSecrets4e.updateConfig(
      {
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: 'sk-iso-1-intact',
        hostKeySource: 'scope:iso-4e',
        hostKeyGen: 1,
        hostInjectSeq: 7,
      },
      { managedByHost: true },
    );
    const gwClearReplies4e = [];
    const h4e = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-4e',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-4e': {
            gen: 1,
            reason: 'clear-ai-key',
            scope: 'default',
            allInstances: true,
            revokeFence: { kind: 'key-clear', hostKeySource: 'scope:default', maxHostKeyGen: 9, maxSourceInjectSeq: 1 },
            clearedSns: [],
            updatedAt: Date.now(),
          },
        },
        profiles: [
          {
            id: 'p-4e',
            label: 'P4E',
            backend: 'cnb',
            repo: 'acme/p4e',
            branch: 'main',
            port: 18866,
            vaultMode: 'isolated',
            vaultScope: 'iso-4e',
            aiOverride: { mode: 'isolated-custom', provider: 'deepseek', model: 'deepseek-chat' },
          },
        ],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/proxy_fetch') {
          const u = String(req.params.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-4e', slug: 'acme/p4e', branch: 'main', status: 'running', business_id: 'biz-4e' }], total: 1, has_more: false }) } };
          }
          if (u.endsWith('/runtime/mode')) {
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...gwMode4e } }) } };
          }
          if (u.endsWith('/chat/config') && String(req.params.method || '').toUpperCase() === 'POST') {
            const body = JSON.parse(req.params.body || '{}');
            const out = gwSecrets4e.clearHostManagedMemoryOverride(body);
            if (!out.staleRevokeIgnored) gwMode4e = bumpRuntimeModeEpoch(gwMode4e);
            const payload = {
              ok: true,
              cleared: Boolean(out.cleared),
              watermarkRecorded: out.watermarkRecorded === true,
              ...(out.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: out.reason } : {}),
              modeBootId: gwMode4e.modeBootId,
              modeEpoch: gwMode4e.modeEpoch,
              runtimeMode: { ...gwMode4e },
              persistence: { mode: 'memory', persisted: false, cleared: Boolean(out.cleared) },
            };
            gwClearReplies4e.push({ reqBody: body, resp: payload });
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify(payload) } };
          }
        }
        return { ok: true, result: {} };
      },
    });
    const sync4e = await rpcOf(h4e, 'ui/sync_hybrid_and_ai', { profile: 'p-4e', syncMode: false, syncAi: false });
    assert.equal(sync4e.ok, true);
    assert.equal(gwClearReplies4e.length, 1);
    assert.equal(gwClearReplies4e[0].reqBody.hostKeySource, 'scope:default');
    assert.equal(gwClearReplies4e[0].reqBody.maxHostKeyGen, 9);
    assert.equal(gwClearReplies4e[0].resp.staleRevokeIgnored, true);
    assert.equal(gwClearReplies4e[0].resp.reason, 'source-mismatch');
    assert.equal(gwMode4e.modeEpoch, 5, 'Cross-scope source-mismatch MUST NOT bump modeEpoch');
    assert.equal(gwSecrets4e.getResolvedConfig().apiKey, 'sk-iso-1-intact', 'isolated@1 key MUST stay intact when default@9 late revoke arrives');
    fs.rmSync(tmpHome4b, { recursive: true, force: true });
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.9 Group 5 (P0-5 + Constraint 5): CNB full-status listing (no status=running), already-cleared offline B + unknown-status C (coverageComplete=false) NEVER settles pending, and independent union settlement skips already-cleared A on Round 2', async () => {
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v59-g5-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 5a: CNB full-status list (mixed running A + offline B) sends NO status=running param and NEVER falsely settles!
  const listUrls5a = [];
  let revokesA = 0;
  let revokesB = 0;
  let round5 = 1; // 1: A running, B closed; 2: A running (already cleared!), B running -> only B revoked -> settles!
  const h5 = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'p-5u',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
      profiles: [{ id: 'p-5u', label: 'P5U', backend: 'cnb', repo: 'acme/p5u', branch: 'main', port: 18866 }],
    },
    nodeHandler: async () => ({ ok: true, result: {} }),
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        listUrls5a.push(u);
        const list =
          round5 === 1
            ? [
                { sn: 'sn-A', slug: 'acme/p5u', branch: 'main', status: 'running', business_id: 'biz-a' },
                { sn: 'sn-B', slug: 'acme/p5u', branch: 'main', status: 'closed', business_id: 'biz-b' },
              ]
            : [
                { sn: 'sn-A', slug: 'acme/p5u', branch: 'main', status: 'running', business_id: 'biz-a' },
                { sn: 'sn-B', slug: 'acme/p5u', branch: 'main', status: 'running', business_id: 'biz-b' },
              ];
        return { ok: true, status: 200, body: JSON.stringify({ list, total: 2, has_more: false }) };
      }
      if (u.endsWith('/runtime/mode')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-5u', modeEpoch: 1 } }) };
      }
      if (u.includes('biz-a') && u.endsWith('/chat/config') && req.method === 'POST') {
        revokesA += 1;
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-5u', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
      }
      if (u.includes('biz-b') && u.endsWith('/chat/config') && req.method === 'POST') {
        revokesB += 1;
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-5u', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });

  // Round 1: disable AI in hybrid mode -> revokes A, B is offline (closed) -> NOT settled, clearedSns = ['sn-A']
  const r5_1 = await rpcOf(h5, 'ui/update_preferences', { global_ai: { enabled: false } });
  assert.equal(r5_1.ok, true);
  assert.ok(listUrls5a.length >= 1 && listUrls5a.every((u) => !u.includes('status=running')), `Revocation list MUST omit status=running on CNB; got ${listUrls5a.join(', ')}`);
  assert.equal(revokesA, 1);
  assert.equal(revokesB, 0);
  assert.ok(h5.getKv().pending_ai_revocations['p-5u'], 'Mixed running A + offline B MUST NOT settle');
  assert.deepEqual(h5.getKv().pending_ai_revocations['p-5u']?.obligations?.[0]?.clearedSns, ['sn-A']);

  // Round 2: B comes online while A is still running -> ONLY B is requested to revoke (revokesA stays 1!),
  //          and clearedSns(['sn-A']) ∪ round2Succeeded(['sn-B']) cleanly settles pending!
  round5 = 2;
  const r5_2 = await rpcOf(h5, 'ui/sync_hybrid_and_ai', { profile: 'p-5u', syncMode: false, syncAi: false });
  assert.equal(r5_2.ok, true);
  assert.equal(revokesA, 1, 'Already-cleared A MUST NOT be revoked a second time in Round 2');
  assert.equal(revokesB, 1, 'B MUST be revoked in Round 2');
  assert.equal(h5.getKv().pending_ai_revocations['p-5u'], undefined, 'Union (clearedSns ∪ round2Succeeded) MUST settle pending');

  // 5b: Even if offline B is ALREADY in clearedSns, presence of unknown-status instance C sets coverageComplete=false ->
  //     hard veto MUST refuse to settle pending_ai_revocations!
  const hUnk = createBrainHarness({
    kvInitial: {
      default_backend: 'cnb',
      defaultProfileId: 'p-unk',
      hybrid_mode_enabled: true,
      pending_ai_revocations_seq: 3,
      pending_ai_revocations: {
        'p-unk': { gen: 3, scope: 'default', allInstances: true, targetSns: [], clearedSns: ['sn-B'], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', updatedAt: Date.now() },
      },
      profiles: [{ id: 'p-unk', label: 'PUnk', backend: 'cnb', repo: 'acme/punk', branch: 'main', port: 18866 }],
    },
    nodeHandler: async () => ({ ok: true, result: {} }),
    fetchHandler: async (req) => {
      const u = String(req.url || '');
      if (u.startsWith('https://api.cnb.cool/workspace/list')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            list: [
              { sn: 'sn-A', slug: 'acme/punk', branch: 'main', status: 'running', business_id: 'biz-a' },
              { sn: 'sn-B', slug: 'acme/punk', branch: 'main', status: 'closed', business_id: 'biz-b' },
              { sn: 'sn-C', slug: 'acme/punk', branch: 'main', status: 'mystery_unrecognized_state', business_id: 'biz-c' },
            ],
            total: 3,
            has_more: false,
          }),
        };
      }
      if (u.endsWith('/runtime/mode')) {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-unk', modeEpoch: 1 } }) };
      }
      if (u.endsWith('/chat/config') && req.method === 'POST') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-unk', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
      }
      return { ok: true, status: 200, body: '{}' };
    },
  });
  const rUnk = await rpcOf(hUnk, 'ui/sync_hybrid_and_ai', { profile: 'p-unk', syncMode: false, syncAi: false });
  assert.equal(rUnk.ok, true);
  assert.equal(rUnk.result.ok, false, 'Unknown-status instance C MUST fail coverageComplete');
  assert.ok(hUnk.getKv().pending_ai_revocations['p-unk'], 'coverageComplete=false MUST hard-veto full-profile settlement even when offline B is already in clearedSns!');
});

test('v0.5.9 Group 6 (P1-1..P1-3 + P2专项): settlement KV_WRITE_FAILED isolation preserves original Vault error & continues subsequent profiles, list failure keeps original gen/clearedSns while true new close bumps gen, opDown pre-list snapshot, lease handover strict checks + dead owner with live other Worker activeOps + reconcileInitOp different live workerInstanceId + ready rejects old tokens, HTTP 404 found:false valueJsonPath & top-level value -> VAULT_CORRUPT_SECRET, fsync EPERM propagates, and CNB object visibility rejected', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v059-g6-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v59-g6-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // ---- 6a (P1-1 + v0.5.11 P1-B split): Settlement KV failure preserves original VAULT_CORRUPT error & continues remote revocation on Profile 2:
    //      - Subcase i (definite 409/412 reject): releases lock so Profile 2 settlement PUT succeeds cleanly!
    //      - Subcase ii (unknown 503 quarantine): quarantines lock so Profile 2 PUT is rejected (KV_LOCK_QUARANTINED_PUT_UNKNOWN),
    //        while STILL preserving VAULT_CORRUPT and executing Profile 2 remote gateway revocation! ----
    for (const [subLabel, failStatus, expectP2Settled] of [
      ['definite-409', 409, true],
      ['unknown-503-quarantine', 503, false],
    ]) {
      const subHome = fs.mkdtempSync(path.join(os.tmpdir(), `cd-v059-g6a-${subLabel}-`));
      try {
        await vaultMod.setChatApiKey({
          pluginHome: subHome,
          scope: 'default',
          provider: 'deepseek',
          apiKey: 'sk-v59-g6-corrupt',
          expectedClearSeq: 0,
          minKeyGen: 0,
          keyGen: 1,
          saveOpId: `v59-g6-init-${subLabel}`,
        });
        fs.writeFileSync(path.join(subHome, 'vaults', 'default', 'secrets.enc'), '{BROKEN-JSON', { mode: 0o600 });
        let p1Revoked = 0;
        let p2Revoked = 0;
        let kvPutIdx = 0;
        let p2PutAttemptedAfterQuarantine = 0;
        const hIsoSettle = createBrainHarness({
          strictKvLock: true,
          kvInitial: {
            default_backend: 'cnb',
            defaultProfileId: 'p-settle-1',
            hybrid_mode_enabled: true,
            global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
            profiles: [
              { id: 'p-settle-1', label: 'S1', backend: 'cnb', repo: 'acme/s1', branch: 'main', port: 18866 },
              { id: 'p-settle-2', label: 'S2', backend: 'cnb', repo: 'acme/s2', branch: 'main', port: 18866 },
            ],
          },
          kvFetchOverride: async (init) => {
            if (init.method === 'PUT') {
              kvPutIdx += 1;
              if (kvPutIdx === 2) return { ok: false, status: failStatus, json: async () => ({ error: `p1 settlement ${failStatus}` }) };
              if (kvPutIdx >= 3 && !expectP2Settled) p2PutAttemptedAfterQuarantine += 1;
            }
            return null;
          },
          nodeHandler: async (req) => {
            try {
              const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: subHome }, {}, { fromStdio: false });
              return { ok: true, result: r };
            } catch (err) {
              return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
            }
          },
          fetchHandler: async (req) => {
            const u = String(req.url || '');
            if (u.startsWith('https://api.cnb.cool/workspace/list')) {
              const isS2 = u.includes('s2');
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  list: [{ sn: isS2 ? 'sn-s2' : 'sn-s1', slug: isS2 ? 'acme/s2' : 'acme/s1', branch: 'main', status: 'running', business_id: isS2 ? 'biz-s2' : 'biz-s1' }],
                  total: 1,
                  has_more: false,
                }),
              };
            }
            if (u.endsWith('/runtime/mode')) {
              return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-s', modeEpoch: 1 } }) };
            }
            if (u.includes('biz-s1') && u.endsWith('/chat/config') && req.method === 'POST') {
              p1Revoked += 1;
              return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-s', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
            }
            if (u.includes('biz-s2') && u.endsWith('/chat/config') && req.method === 'POST') {
              p2Revoked += 1;
              return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-s', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
            }
            return { ok: true, status: 200, body: '{}' };
          },
        });
        const resIsoSettle = await rpcOf(hIsoSettle, 'ui/save_ai_config', { global_ai: { enabled: false } });
        assert.equal(resIsoSettle.ok, false);
        assert.equal(resIsoSettle.errorCode, 'VAULT_CORRUPT', `[${subLabel}] Settlement failure MUST NOT overwrite original VAULT_CORRUPT error`);
        assert.equal(p1Revoked, 1);
        assert.equal(p2Revoked, 1, `[${subLabel}] Profile 1 KV failure MUST NOT interrupt Profile 2 remote revocation`);
        assert.ok(resIsoSettle.details?.revocation?.settlementErrors?.length >= 1, `[${subLabel}] Must aggregate settlementErrors`);
        if (expectP2Settled) {
          assert.equal(hIsoSettle.getKv().pending_ai_revocations['p-settle-2'], undefined, 'After definite 409 lock release, Profile 2 MUST settle cleanly');
        } else {
          assert.equal(p2PutAttemptedAfterQuarantine, 0, 'After 503 quarantine, subsequent PUTs MUST be rejected before hitting /kv');
          assert.equal(
            resIsoSettle.details?.revocation?.settlementErrors?.some((e) => e.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN'),
            true,
            'After 503 quarantine, Profile 2 settlement MUST record KV_LOCK_QUARANTINED_PUT_UNKNOWN',
          );
          assert.ok(hIsoSettle.getKv().pending_ai_revocations['p-settle-2'], 'Quarantined lock MUST keep Profile 2 pending in KV');
        }
      } finally {
        fs.rmSync(subHome, { recursive: true, force: true });
      }
    }

    // ---- 6b (P1-1): List failure preserves original gen & clearedSns; true new clear creates fresh gen & resets clearedSns: [] ----
    let failListNow = true;
    const hListKeep = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-lk',
        hybrid_mode_enabled: true,
        global_ai: { enabled: false, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 4,
        pending_ai_revocations: {
          'p-lk': { gen: 4, scope: 'default', allInstances: true, targetSns: [], clearedSns: ['sn-already-done'], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'ai-disabled', updatedAt: Date.now() },
        },
        profiles: [{ id: 'p-lk', label: 'LK', backend: 'cnb', repo: 'acme/lk', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/clear_chat_api_key') {
          return { ok: true, result: { ok: true, scope: req.params.scope, clearVerified: true, clearSeq: req.params.clearSeq, minKeyGen: req.params.minKeyGen } };
        }
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true } };
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        if (String(req.url || '').startsWith('https://api.cnb.cool/workspace/list')) {
          if (failListNow) return { ok: false, status: 500, body: '{}' };
          return { ok: true, status: 200, body: JSON.stringify({ list: [], total: 0, has_more: false }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    // Repeat disable hits list 500 -> MUST keep gen=4 AND clearedSns=['sn-already-done'] untouched!
    await rpcOf(hListKeep, 'ui/save_ai_config', { global_ai: { enabled: false } });
    assert.equal(hListKeep.getKv().pending_ai_revocations['p-lk']?.obligations?.[0]?.gen, 4, 'List exception MUST NOT rebuild a new gen');
    assert.deepEqual(hListKeep.getKv().pending_ai_revocations['p-lk']?.obligations?.[0]?.clearedSns, ['sn-already-done'], 'List exception MUST NOT wipe clearedSns progress');
    // True NEW key-clear (even same scope='default') MUST bump gen > 4 AND reset clearedSns: []!
    await rpcOf(hListKeep, 'ui/clear_ai_key', { scope: 'default' });
    const lkClearOb = hListKeep.getKv().pending_ai_revocations['p-lk']?.obligations?.find((o) => o.revokeFence?.mode === 'source-key-gen');
    assert.equal(lkClearOb?.gen, 5, 'True new clear MUST create fresh gen via ++pending_ai_revocations_seq');
    assert.deepEqual(lkClearOb?.clearedSns, [], 'True new clear MUST reset clearedSns: []');

    // ---- 6c (P1-1): opDown snapshots preDeletePendingGen BEFORE listRunningWorkspaces so pending added DURING list is NEVER settled ----
    let dnListKvRef = null;
    const hDnPreList = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-dn-pre',
        pending_ai_revocations_seq: 0,
        pending_ai_revocations: {},
        profiles: [{ id: 'p-dn-pre', label: 'DnPre', backend: 'cnb', repo: 'acme/dnpre', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          // Concurrent pending revocation arrives WHILE listRunningWorkspaces is in flight!
          if (!dnListKvRef.pending_ai_revocations['p-dn-pre']) {
            dnListKvRef.pending_ai_revocations_seq = 1;
            dnListKvRef.pending_ai_revocations['p-dn-pre'] = {
              obligations: [
                {
                  id: 'ob-pre-1',
                  gen: 1,
                  kind: 'source-key-gen',
                  scope: 'default',
                  allInstances: false,
                  targetSns: ['sn-pre'],
                  clearedSns: [],
                  revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 },
                  reason: 'mid-list-concurrent',
                  createdAt: Date.now(),
                },
              ],
            };
          }
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-pre', slug: 'acme/dnpre', branch: 'main', status: 'running', business_id: 'biz-pre' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/workspace/stop') || u.endsWith('/workspace/delete')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    dnListKvRef = hDnPreList.getKv();
    const dnPreRes = await hDnPreList.callTool('clouddive_manage', { operation: 'down', profile: 'p-dn-pre', sn: 'sn-pre', noSave: true });
    assert.equal(dnPreRes.resMsg.ok, true);
    const liveDnKv = hDnPreList.getKv();
    assert.equal(liveDnKv.pending_ai_revocations['p-dn-pre']?.obligations?.length, 1, 'Pending added DURING listRunningWorkspaces MUST NOT be wiped by opDown');
    assert.equal(liveDnKv.pending_ai_revocations['p-dn-pre']?.obligations?.[0]?.gen, 1);
    assert.deepEqual(liveDnKv.pending_ai_revocations['p-dn-pre']?.obligations?.[0]?.targetSns, ['sn-pre'], 'Live KV re-read MUST preserve target SN sn-pre');

    // ---- 6d (P1-2): Lease handover strict checks, dead owner + live other Worker activeOps, reconcileInitOp different live workerInstanceId, ready rejects old tokens ----
    const scLease = 'g6-p12-lease';
    const leaseInit = await vaultMod.initVaultScope({
      pluginHome: tmpHome,
      scope: scLease,
      mode: 'file-encrypted',
      ownerProfileId: 'p-p12',
      createOnly: true,
      initJournal: { ownerProfileId: 'p-p12', boundBackend: 'cnb', boundRepo: 'acme/p12', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
      initialSecrets: { cnb_token: 'tok-p12' },
    });
    // Non-draining live lease MUST reject allowIdleHandover: true even with matching expectedInitOpId/expectedGeneration!
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: scLease,
          mode: 'file-encrypted',
          ownerProfileId: 'p-p12',
          resumeInit: true,
          allowIdleHandover: true,
          expectedInitOpId: leaseInit.initOpId,
          expectedGeneration: leaseInit.generation,
          initJournal: { ownerProfileId: 'p-p12', boundBackend: 'cnb', boundRepo: 'acme/p12', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
        }),
      (err) => err?.code === 'VAULT_INIT_IN_PROGRESS',
      'Non-draining live lease MUST NOT be overwritten by allowIdleHandover:true',
    );
    // Mark draining -> wrong expectedGeneration MUST throw INIT_OWNERSHIP_CONFLICT!
    await vaultMod.markInitLeaseDraining({ pluginHome: tmpHome, scope: scLease, initOpId: leaseInit.initOpId, generation: leaseInit.generation, leaseToken: leaseInit.leaseToken });
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: scLease,
          mode: 'file-encrypted',
          ownerProfileId: 'p-p12',
          resumeInit: true,
          allowIdleHandover: true,
          expectedInitOpId: leaseInit.initOpId,
          expectedGeneration: leaseInit.generation + 99,
          initJournal: { ownerProfileId: 'p-p12', boundBackend: 'cnb', boundRepo: 'acme/p12', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
        }),
      (err) => err?.code === 'INIT_OWNERSHIP_CONFLICT',
    );
    // Dead ownerPid (ESRCH) BUT another live Worker process (process.pid) holds activeOps -> MUST refuse takeover!
    const leaseFilePath = path.join(tmpHome, 'vaults', '.locks', `${scLease}.init-lease.json`);
    const liveOtherOpDoc = JSON.parse(fs.readFileSync(leaseFilePath, 'utf8'));
    liveOtherOpDoc.ownerPid = 99999999; // dead ESRCH owner
    liveOtherOpDoc.activeOps = [
      { opToken: 'op-other-live-worker', kind: 'cnb/sync_secrets', pid: process.pid, workerInstanceId: 'other-live-worker-id', clientRequestId: 'req-other-1', startedAt: Date.now() },
    ];
    fs.writeFileSync(leaseFilePath, `${JSON.stringify(liveOtherOpDoc, null, 2)}\n`, { mode: 0o600 });
    await assert.rejects(
      () =>
        vaultMod.initVaultScope({
          pluginHome: tmpHome,
          scope: scLease,
          mode: 'file-encrypted',
          ownerProfileId: 'p-p12',
          resumeInit: true,
          initJournal: { ownerProfileId: 'p-p12', boundBackend: 'cnb', boundRepo: 'acme/p12', targetBranch: 'main', secretsRepo: 'acme/secrets', secretsBranch: 'main', secretsFile: 'clouddive.yml' },
        }),
      (err) => err?.code === 'VAULT_INIT_IN_PROGRESS',
      'Dead ownerPid with live other-Worker activeOp MUST refuse takeover',
    );
    // reconcileInitOp with a DIFFERENT live workerInstanceId MUST NOT mistake it for a restarted worker and clean it!
    const recOther = await vaultMod.reconcileInitOp({
      pluginHome: tmpHome,
      scope: scLease,
      initOpId: leaseInit.initOpId,
      generation: leaseInit.generation,
      leaseToken: leaseInit.leaseToken,
      clientRequestId: 'req-other-1',
      workerInstanceId: 'my-worker-id-different',
      activeInMemoryOpTokens: [],
    });
    assert.equal(recOther.cleaned.length, 0, 'Different live workerInstanceId MUST NOT be cleaned by reconcileInitOp');
    assert.equal(recOther.remainingActiveOpCount, 1);

    // Clear activeOp using matching workerInstanceId, restore ownerPid, mark scope ready, then verify old leaseToken/initOpId
    // is rejected with INIT_OWNERSHIP_CONFLICT on set_secret, delete_secret, and clear_chat_api_key!
    await vaultMod.reconcileInitOp({
      pluginHome: tmpHome,
      scope: scLease,
      initOpId: leaseInit.initOpId,
      generation: leaseInit.generation,
      leaseToken: leaseInit.leaseToken,
      clientRequestId: 'req-other-1',
      workerInstanceId: 'other-live-worker-id',
      activeInMemoryOpTokens: [],
    });
    const rdyDoc = JSON.parse(fs.readFileSync(leaseFilePath, 'utf8'));
    rdyDoc.ownerPid = process.pid;
    fs.writeFileSync(leaseFilePath, `${JSON.stringify(rdyDoc, null, 2)}\n`, { mode: 0o600 });
    await vaultMod.updateInitJournal({
      pluginHome: tmpHome,
      scope: scLease,
      initOpId: leaseInit.initOpId,
      generation: leaseInit.generation,
      leaseToken: leaseInit.leaseToken,
      patch: { steps: { secretsSynced: true, bootstrapped: true, kvCommitted: true } },
    });
    await vaultMod.markScopeReady({
      pluginHome: tmpHome,
      scope: scLease,
      ownerProfileId: 'p-p12',
      initOpId: leaseInit.initOpId,
      generation: leaseInit.generation,
      leaseToken: leaseInit.leaseToken,
      kvInitOpId: leaseInit.initOpId,
    });
    for (const staleAfterReadyCall of [
      () => workerMod.handleRpcMethod('vault/set_secret', { pluginHome: tmpHome, scope: scLease, key: 'cnb_token', value: 'tok-stale', leaseToken: leaseInit.leaseToken }, {}, { fromStdio: false }),
      () => workerMod.handleRpcMethod('vault/delete_secret', { pluginHome: tmpHome, scope: scLease, key: 'cnb_token', initOpId: leaseInit.initOpId }, {}, { fromStdio: false }),
      () => workerMod.handleRpcMethod('vault/clear_chat_api_key', { pluginHome: tmpHome, scope: scLease, clearSeq: 1, minKeyGen: 1, leaseToken: leaseInit.leaseToken }, {}, { fromStdio: false }),
      () => workerMod.handleRpcMethod('vault/set_chat_api_key', { pluginHome: tmpHome, scope: scLease, provider: 'deepseek', apiKey: 'sk-stale', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'op-stale', initOpId: leaseInit.initOpId }, {}, { fromStdio: false }),
    ]) {
      await assert.rejects(
        staleAfterReadyCall,
        (err) => err?.code === 'INIT_OWNERSHIP_CONFLICT',
        'After scope is ready, explicit old initOpId/leaseToken MUST fail INIT_OWNERSHIP_CONFLICT',
      );
    }

    // ---- 6e (P1-3): HTTP 404 found:false with non-empty value at configured valueJsonPath OR top-level value -> VAULT_CORRUPT_SECRET ----
    let http404Payload = {};
    const srv6e = http.createServer((req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(http404Payload));
    });
    await new Promise((r) => srv6e.listen(0, '127.0.0.1', r));
    const port6e = srv6e.address().port;
    const prevTok6e = process.env.CD_V59_6E_TOK;
    process.env.CD_V59_6E_TOK = 'tok-6e';
    try {
      await vaultMod.initVaultScope({
        pluginHome: tmpHome,
        scope: 'g6e-http',
        mode: 'local-http',
        endpoint: `http://127.0.0.1:${port6e}`,
        valueJsonPath: 'nested.secret.val',
        tokenEnv: 'CD_V59_6E_TOK',
        createOnly: true,
      });
      const prov6e = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'g6e-http' });
      for (const bad404 of [
        { found: false, nested: { secret: { val: 'sk-contradict-path' } } },
        { found: false, value: 'sk-contradict-top' },
      ]) {
        http404Payload = bad404;
        await assert.rejects(
          () => prov6e.readSecretStrict('chat_api_key_bundle'),
          (err) => err?.code === 'VAULT_CORRUPT_SECRET',
          `HTTP 404 found:false with non-empty value MUST throw VAULT_CORRUPT_SECRET: ${JSON.stringify(bad404)}`,
        );
      }
      http404Payload = { found: false, value: '' };
      assert.equal((await prov6e.readSecretStrict('chat_api_key_bundle')).state, 'missing');
    } finally {
      srv6e.close();
      if (prevTok6e === undefined) delete process.env.CD_V59_6E_TOK;
      else process.env.CD_V59_6E_TOK = prevTok6e;
    }

    // ---- 6f (P1-3): fsync EPERM MUST NOT be swallowed ----
    assert.throws(
      () =>
        vaultMod.fsyncStrict(1, {
          _testHooks: {
            fsyncSync: () => {
              const e = new Error('operation not permitted');
              e.code = 'EPERM';
              throw e;
            },
          },
        }),
      (err) => err?.code === 'EPERM',
      'fsyncStrict MUST propagate EPERM without swallowing',
    );

    // ---- 6g (P1-3): CNB non-string object/array/boolean visibility strictly rejected (REPO_VISIBILITY_UNKNOWN) ----
    for (const badVis of [{ toString: () => 'Private' }, ['Private'], true, 1]) {
      const hBadVis = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-bvis',
          profiles: [{ id: 'p-bvis', label: 'BVis', backend: 'cnb', repo: 'acme/bvis', branch: 'main', port: 18866 }],
        },
        fetchHandler: async (req) => {
          if (String(req.url || '') === 'https://api.cnb.cool/acme/bvis') {
            return { ok: true, status: 200, body: JSON.stringify({ id: 'id-bvis', path: 'acme/bvis', visibility_level: badVis }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });
      const upBadVis = await hBadVis.callTool('clouddive_up', { profile: 'p-bvis', openViewer: false });
      assert.equal(upBadVis.resMsg.ok, false, `Non-string visibility ${JSON.stringify(badVis)} MUST be rejected`);
      assert.equal(upBadVis.resMsg.errorCode, 'REPO_VISIBILITY_UNKNOWN');

      const inspBadVis = await rpcOf(hBadVis, 'ui/inspect_existing_repo', { backend: 'cnb', repo: 'acme/bvis' });
      assert.equal(inspBadVis.ok, false);
      assert.equal(inspBadVis.errorCode, 'REPO_VISIBILITY_UNKNOWN');
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ============================================================================
// v0.5.10 Regression Suites (Final 4 P0 + 4 P1/P2 + All Pre-Review Contracts)
// ============================================================================

test('v0.5.10 Group 1: dual-VM settled cloud sync vs hybrid re-enable same key K1, isolated inherit default K1 + global disable disable-seq + isolated clear source-key-gen cross-source coexistence, and paused old inject vs cross-source stale revoke -> 409 STALE_HOST_INJECT_REJECTED', async () => {
  const { createChatSecretsManager } = await import('../runtime/chat-secrets.mjs');
  const { buildDefaultRuntimeMode, bumpRuntimeModeEpoch } = await import('../runtime/runtime-mode.mjs');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v0510-g1-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v510-g1-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // ---- 1a: Already-settled cloud sync (zero pending) freezes disable-seq inside KV lock -> delayed revoke vs VM B hybrid re-enable same K1 ----
    let sharedKv1a = {
      _kvRev: 0,
      host_inject_seq: 0,
      default_backend: 'cnb',
      defaultProfileId: 'p-1a',
      hybrid_mode_enabled: true,
      global_ai: { enabled: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', injectOnBoot: true },
      profiles: [{ id: 'p-1a', label: 'P1A', backend: 'cnb', repo: 'acme/p1a', branch: 'main', port: 18866 }],
    };
    let gwMode1a = buildDefaultRuntimeMode('hybrid', { modeBootId: 'boot-1a', modeEpoch: 1 });
    const gwSecrets1a = createChatSecretsManager({ env: {}, getChatPersistPolicy: () => gwMode1a.chatPersistPolicy });
    let pauseRepeatCloudRevoke = false;
    let enteredRepeatPauseResolve = null;
    let releaseRepeatPause = null;
    const enteredRepeatPause = new Promise((r) => { enteredRepeatPauseResolve = r; });
    const seenClearBodies1a = [];
    const seenClearResps1a = [];

    const mkH1a = () =>
      createBrainHarness({
        kvInitial: sharedKv1a,
        kvFetchOverride: async (init) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(sharedKv1a) };
          if (m === 'PUT') {
            sharedKv1a = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 204, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/push_chat_config') {
            const res = await workerMod.opVaultPushChatConfig(req.params || {}, {
              _pluginHome: tmpHome,
              _transportFn: async (tReq) => {
                const body = JSON.parse(tReq.body);
                const out = await gwSecrets1a.updateConfig(body, { managedByHost: true });
                return {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ ...out, modeBootId: gwMode1a.modeBootId, modeEpoch: gwMode1a.modeEpoch, runtimeMode: gwMode1a }),
                };
              },
            });
            return { ok: true, result: res };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-1a', slug: 'acme/p1a', branch: 'main', status: 'running', business_id: 'biz-1a' }], total: 1, has_more: false }) };
          }
          if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-1a', viewerPath: '/viewer?ticket=tk-1a' }) };
          if (u.endsWith('/runtime/mode') && m === 'GET') return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...gwMode1a } }) };
          if (u.endsWith('/runtime/mode') && m === 'POST') {
            const body = JSON.parse(req.body || '{}');
            gwMode1a = {
              ...gwMode1a,
              hostMode: body.hostMode || gwMode1a.hostMode,
              chatPersistPolicy: body.chatPersistPolicy || (body.hostMode === 'hybrid' ? 'memory-only' : 'default'),
              modeEpoch: gwMode1a.modeEpoch + 1,
            };
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...gwMode1a } }) };
          }
          if (u.endsWith('/chat/config') && m === 'POST') {
            const body = JSON.parse(req.body || '{}');
            seenClearBodies1a.push(body);
            if (pauseRepeatCloudRevoke) {
              pauseRepeatCloudRevoke = false;
              enteredRepeatPauseResolve?.();
              await new Promise((r) => { releaseRepeatPause = r; });
            }
            const out = gwSecrets1a.clearHostManagedMemoryOverride(body);
            if (!out.staleRevokeIgnored) gwMode1a = bumpRuntimeModeEpoch(gwMode1a);
            const payload = {
              ok: true,
              cleared: Boolean(out.cleared),
              watermarkRecorded: out.watermarkRecorded === true,
              ...(out.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: out.reason } : {}),
              modeBootId: gwMode1a.modeBootId,
              modeEpoch: gwMode1a.modeEpoch,
              runtimeMode: { ...gwMode1a },
              persistence: { mode: 'memory', persisted: false, cleared: Boolean(out.cleared) },
            };
            seenClearResps1a.push(payload);
            return { ok: true, status: 200, body: JSON.stringify(payload) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

    const vmA1 = mkH1a();
    const vmB1 = mkH1a();
    // Initial save K1 -> hostInjectSeq = 1
    const s1a = await rpcOf(vmA1, 'ui/save_ai_config', {
      global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' },
      apiKey: 'sk-1a-same-key-k1',
      syncRunning: true,
    });
    assert.equal(s1a.ok, true);
    assert.equal(sharedKv1a.host_inject_seq, 1);
    assert.equal(gwSecrets1a.getResolvedConfig().apiKey, 'sk-1a-same-key-k1');

    // Switch to cloud & fully settle pending_ai_revocations
    const off1a = await rpcOf(vmA1, 'ui/update_preferences', { hybrid_mode_enabled: false });
    assert.equal(off1a.ok, true);
    assert.equal(sharedKv1a.pending_ai_revocations?.['p-1a'], undefined, 'Cloud switch settled cleanly');
    assert.equal(gwSecrets1a.getPublicConfig().hasMemoryOverride, false);

    // VM A starts a repeat cloud sync when pending_ai_revocations is EMPTY -> MUST freeze disable-seq(1) in KV lock & NEVER send unfenced clear!
    pauseRepeatCloudRevoke = true;
    const repeatCloudPromise = rpcOf(vmA1, 'ui/sync_hybrid_and_ai', { profile: 'p-1a', syncMode: true, syncAi: false });
    await enteredRepeatPause;

    // Meanwhile VM B re-enables hybrid and re-injects the SAME key K1 -> hostInjectSeq = 2!
    // Clear the transient cloud-converge obligation by settling or let VM B complete cloud-converge -> hybrid re-enable!
    // Wait: VM A created a cloud-converge disable-seq(1) obligation; VM B settles it (watermark=1, effective no-op) then enables hybrid & injects seq=2!
    const bSettle = await rpcOf(vmB1, 'ui/sync_hybrid_and_ai', { profile: 'p-1a', syncMode: true, syncAi: false });
    assert.equal(bSettle.ok, true);
    const bReOn = await rpcOf(vmB1, 'ui/update_preferences', { hybrid_mode_enabled: true });
    assert.equal(bReOn.ok, true);
    const bPush = await rpcOf(vmB1, 'ui/sync_hybrid_and_ai', { profile: 'p-1a', syncMode: true, syncAi: true, forceAi: true, explicitHybridEnable: true });
    assert.equal(bPush.ok, true);
    assert.equal(sharedKv1a.host_inject_seq, 2);
    assert.equal(gwSecrets1a.getResolvedConfig().apiKey, 'sk-1a-same-key-k1');
    const epochBeforeDelayed = gwMode1a.modeEpoch;

    // Release VM A's delayed fenced revoke (maxHostInjectSeq=1) -> staleRevokeIgnored, K1 intact, ZERO unfenced clears!
    releaseRepeatPause();
    await repeatCloudPromise;
    assert.ok(seenClearBodies1a.every((b) => typeof b.maxHostInjectSeq === 'number' || typeof b.hostKeySource === 'string'), 'ZERO unfenced clearHostManaged requests allowed');
    assert.ok(seenClearResps1a.some((r) => r.staleRevokeIgnored === true && r.reason === 'newer-inject-seq'), 'Delayed repeat cloud revoke MUST get staleRevokeIgnored');
    assert.equal(gwMode1a.modeEpoch, epochBeforeDelayed, 'Delayed staleRevokeIgnored MUST NOT bump modeEpoch');
    assert.equal(gwSecrets1a.getResolvedConfig().apiKey, 'sk-1a-same-key-k1', 'Re-enabled same K1 (hostInjectSeq=2) MUST remain intact');

    // ---- 1b: Isolated profile inheriting default K1 -> global disable leaves disable-seq + isolated clear appends source-key-gen (coexistence!) ----
    let online1b = true;
    let gwMode1b = buildDefaultRuntimeMode('hybrid', { modeBootId: 'boot-1b', modeEpoch: 1 });
    const gwSecrets1b = createChatSecretsManager({ env: {}, getChatPersistPolicy: () => gwMode1b.chatPersistPolicy });
    const reqBodies1b = [];
    await vaultMod.initVaultScope({ pluginHome: tmpHome, scope: 'iso-1b', mode: 'file-encrypted', ownerProfileId: 'p-iso-1b', createOnly: true });
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'iso-1b', provider: 'deepseek', apiKey: 'sk-iso-1b-key', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'iso-1b-init' });
    await gwSecrets1b.updateConfig(
      { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-default-k1-inherited', hostKeySource: 'scope:default', hostKeyGen: 1, hostInjectSeq: 1 },
      { managedByHost: true },
    );

    const h1b = createBrainHarness({
      kvInitial: {
        _kvRev: 1,
        host_inject_seq: 1,
        default_backend: 'cnb',
        defaultProfileId: 'p-iso-1b',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [
          {
            id: 'p-iso-1b',
            label: 'Iso1B',
            backend: 'cnb',
            repo: 'acme/iso1b',
            branch: 'main',
            port: 18866,
            vaultMode: 'isolated',
            vaultScope: 'iso-1b',
            aiOverride: { mode: 'inherit-global', allowGlobalInherit: true },
          },
        ],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/proxy_fetch') {
          const u = String(req.params?.url || '');
          const m = String(req.params?.method || 'GET').toUpperCase();
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return {
              ok: true,
              result: {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  list: [{ sn: 'sn-1b', slug: 'acme/iso1b', branch: 'main', status: online1b ? 'running' : 'closed', business_id: 'biz-1b' }],
                  total: 1,
                  has_more: false,
                }),
              },
            };
          }
          if (u.endsWith('/runtime/mode')) return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { ...gwMode1b } }) } };
          if (u.endsWith('/chat/config') && m === 'POST') {
            const body = JSON.parse(req.params?.body || '{}');
            reqBodies1b.push(body);
            const out = gwSecrets1b.clearHostManagedMemoryOverride(body);
            if (!out.staleRevokeIgnored) gwMode1b = bumpRuntimeModeEpoch(gwMode1b);
            return {
              ok: true,
              result: {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  ok: true,
                  cleared: Boolean(out.cleared),
                  watermarkRecorded: out.watermarkRecorded === true,
                  ...(out.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: out.reason } : {}),
                  modeBootId: gwMode1b.modeBootId,
                  modeEpoch: gwMode1b.modeEpoch,
                  runtimeMode: { ...gwMode1b },
                  persistence: { mode: 'memory', persisted: false, cleared: Boolean(out.cleared) },
                }),
              },
            };
          }
          return { ok: true, result: { ok: true, status: 200, body: '{}' } };
        }
        try {
          const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
          return { ok: true, result: r };
        } catch (err) {
          return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
        }
      },
    });

    // Instance goes offline -> global disable leaves disable-seq(maxHostInjectSeq=1) on p-iso-1b
    online1b = false;
    await rpcOf(h1b, 'ui/save_ai_config', { global_ai: { enabled: false } });
    // Now switch profile to isolated-custom & clear isolated scope iso-1b -> appends source-key-gen WITHOUT overwriting disable-seq!
    h1b.getKv().profiles[0].aiOverride = { mode: 'isolated-custom', provider: 'deepseek', model: 'deepseek-chat' };
    await rpcOf(h1b, 'ui/clear_scope_chat_api_key', { scope: 'iso-1b' });

    const obs1b = h1b.getKv().pending_ai_revocations['p-iso-1b']?.obligations || [];
    assert.equal(obs1b.length, 2, 'Cross-source disable-seq and source-key-gen obligations MUST coexist without overwriting each other');
    assert.deepEqual(obs1b.map((o) => o.revokeFence.mode).sort(), ['disable-seq', 'source-key-gen']);
    assert.equal(obs1b.find((o) => o.revokeFence.mode === 'disable-seq').revokeFence.maxHostInjectSeq, 1);
    assert.deepEqual(obs1b.find((o) => o.revokeFence.mode === 'source-key-gen').revokeFence, {
      mode: 'source-key-gen',
      hostKeySource: 'scope:iso-1b',
      maxHostKeyGen: 0,
      maxSourceInjectSeq: 1,
    });

    // Instance comes online -> sync executes BOTH fenced revocations in order, clears inherited default K1, and settles KV cleanly!
    online1b = true;
    const sync1b = await rpcOf(h1b, 'ui/sync_hybrid_and_ai', { profile: 'p-iso-1b', syncMode: false, syncAi: false });
    assert.equal(sync1b.ok, true);
    assert.equal(reqBodies1b.length, 2, 'Both coexisting obligations MUST be executed');
    assert.equal(reqBodies1b[0].maxHostInjectSeq, 1);
    assert.equal(reqBodies1b[1].hostKeySource, 'scope:iso-1b');
    assert.equal(reqBodies1b[1].maxSourceInjectSeq, 1);
    assert.equal(gwSecrets1b.getPublicConfig().hasMemoryOverride, false, 'Inherited default K1 MUST be cleared by disable-seq');
    assert.equal(h1b.getKv().pending_ai_revocations['p-iso-1b'], undefined, 'Both obligations settle cleanly in KV');

    // ---- 1c: Paused old injection -> cross-source stale revoke (0 epoch bump + watermark) -> resumed old injection gets 409 STALE_HOST_INJECT_REJECTED ----
    const tmpHome1c = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v0510-g1c-'));
    try {
      let gwMode1c = buildDefaultRuntimeMode('hybrid', { modeBootId: 'boot-1c', modeEpoch: 5 });
      const gwSecrets1c = createChatSecretsManager({ env: {}, getChatPersistPolicy: () => gwMode1c.chatPersistPolicy });
      await gwSecrets1c.updateConfig(
        { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-iso-live-untouched', hostKeySource: 'scope:iso-live', hostKeyGen: 1, hostInjectSeq: 2 },
        { managedByHost: true },
      );
      await vaultMod.setChatApiKey({ pluginHome: tmpHome1c, scope: 'default', provider: 'deepseek', apiKey: 'sk-default-old-paused', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'g1c-def-1' });
      let pausedInjectEnteredResolve = null;
      let releaseOldInject = null;
      const pausedInjectEntered = new Promise((r) => { pausedInjectEnteredResolve = r; });

      const oldInjectPromise = workerMod.opVaultPushChatConfig(
        {
          baseUrl: 'https://biz-1c-18866.cnb.run',
          viewerTicket: 'tk-1c',
          aiKeyScope: 'default',
          hostKeySource: 'scope:default',
          hostInjectSeq: 1,
          minKeyGen: 0,
          provider: 'deepseek',
          model: 'deepseek-chat',
          persistMode: 'memory',
          expectedBootId: 'boot-1c',
          expectedModeEpoch: 5,
        },
        {
          _pluginHome: tmpHome1c,
          _transportFn: async (tReq) => {
            pausedInjectEnteredResolve?.();
            await new Promise((r) => { releaseOldInject = r; });
            const body = JSON.parse(tReq.body);
            try {
              const out = await gwSecrets1c.updateConfig(body, { managedByHost: true });
              return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...out, modeBootId: gwMode1c.modeBootId, modeEpoch: gwMode1c.modeEpoch }) };
            } catch (err) {
              return {
                status: err.statusCode || 409,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ok: false, code: err.code, reason: err.details?.reason || '', error: err.message, runtimeMode: gwMode1c }),
              };
            }
          },
        },
      );
      await pausedInjectEntered;

      // Cross-source stale revoke for scope:default@1 hits gateway holding scope:iso-live@1 -> 0 epoch bump + watermark recorded!
      const staleRev = gwSecrets1c.clearHostManagedMemoryOverride({
        clearHostManaged: true,
        hostKeySource: 'scope:default',
        maxHostKeyGen: 1,
        maxSourceInjectSeq: 1,
      });
      assert.equal(staleRev.staleRevokeIgnored, true);
      assert.equal(staleRev.reason, 'source-mismatch');
      assert.equal(staleRev.watermarkRecorded, true);
      assert.equal(gwMode1c.modeEpoch, 5, 'Cross-source stale revoke MUST NOT bump modeEpoch');

      // Release paused old default@1 injection -> rejected 409 STALE_HOST_INJECT_REJECTED, iso-live untouched!
      releaseOldInject();
      const oldInjectRes = await oldInjectPromise;
      assert.equal(oldInjectRes.ok, false);
      assert.equal(oldInjectRes.code, 'STALE_HOST_INJECT_REJECTED');
      assert.equal(oldInjectRes.reason, 'revoked-source-key-gen-watermark');
      assert.equal(gwSecrets1c.getResolvedConfig().apiKey, 'sk-iso-live-untouched', 'Current scope:iso-live key MUST remain intact');
      assert.equal(gwMode1c.modeEpoch, 5);
    } finally {
      fs.rmSync(tmpHome1c, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.10 Group 2: multi-obligation order swap (E->E+1->E+2 vs fail/stale one-way latch), missing watermarkRecorded, cross-gen receipt isolation, targeted legacy migration, legacy partial missing maxSourceInjectSeq & fenceInvalid explicit recovery, dual capability check (missing monotonicRevokeWatermarks), and P1-1 expectedGen:null', async () => {
  const { createChatSecretsManager } = await import('../runtime/chat-secrets.mjs');
  const { buildDefaultRuntimeMode, bumpRuntimeModeEpoch } = await import('../runtime/runtime-mode.mjs');

  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v510-g2-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // ---- 2a-i: Double obligations: real clear (E->E+1) THEN valid no-op (E+1->E+2) -> POST /runtime/mode at E+2 & AI push succeed! ----
  {
    let postModeBody = null;
    let pushCalls = 0;
    let chatCallIdx = 0;
    const h2a1 = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-2a1',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-2a1': {
            obligations: [
              { id: 'ob-1', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'hybrid-off', createdAt: Date.now() },
              { id: 'ob-2', gen: 2, kind: 'key-clear', scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 1, maxSourceInjectSeq: 1 }, reason: 'key-cleared', createdAt: Date.now() },
            ],
          },
        },
        profiles: [{ id: 'p-2a1', label: 'P2A1', backend: 'cnb', repo: 'acme/p2a1', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 2 } };
        if (req.method === 'vault/push_chat_config') {
          pushCalls += 1;
          return { ok: true, result: { ok: true, provider: 'deepseek', model: 'deepseek-chat' } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/p2a1') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-2a1', slug: 'acme/p2a1', branch: 'main', status: 'running', business_id: 'biz-2a1' }], total: 1, has_more: false }) };
        if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-2a1', modeEpoch: 1 } }) };
        if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-2a1', viewerPath: '/viewer?ticket=tk-2a1' }) };
        if (u.endsWith('/chat/config') && m === 'POST') {
          chatCallIdx += 1;
          if (chatCallIdx === 1) {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-2a1', modeEpoch: 2, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-2a1', modeEpoch: 2 }, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: false, staleRevokeIgnored: false, watermarkRecorded: true, modeBootId: 'boot-2a1', modeEpoch: 3, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-2a1', modeEpoch: 3 }, persistence: { mode: 'memory', persisted: false } }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') {
          postModeBody = JSON.parse(req.body || '{}');
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-2a1', modeEpoch: 4 } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const up2a1 = await h2a1.callTool('clouddive_up', { profile: 'p-2a1', openViewer: false });
    assert.equal(up2a1.resMsg.ok, true);
    assert.equal(chatCallIdx, 2, 'Both obligations MUST execute');
    assert.equal(postModeBody?.expectedModeEpoch, 3, 'Valid real clear (1->2) + valid no-op (2->3) MUST advance expectedEpoch continuously to 3');
    assert.equal(up2a1.resMsg.result.runtimeModeSynced, true);
    assert.equal(pushCalls, 1);
    assert.deepEqual(h2a1.getKv().pending_ai_revocations['p-2a1'].obligations.map((o) => o.clearedSns), [['sn-2a1'], ['sn-2a1']]);
  }

  // ---- 2a-ii & 2a-iii: First fails (503) OR returns staleRevokeIgnored, second succeeds -> second STILL runs, YET one-way latch prevents mode write & AI push! ----
  for (const firstKind of ['fail-503', 'stale']) {
    let chatCalls = 0;
    let postModeCalls = 0;
    let pushCalls = 0;
    const hLatch = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-latch',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-latch': {
            obligations: [
              { id: 'ob-first', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'hybrid-off', createdAt: Date.now() },
              { id: 'ob-second', gen: 2, kind: 'key-clear', scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 1, maxSourceInjectSeq: 1 }, reason: 'key-cleared', createdAt: Date.now() },
            ],
          },
        },
        profiles: [{ id: 'p-latch', label: 'PLatch', backend: 'cnb', repo: 'acme/platch', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 2 } };
        if (req.method === 'vault/push_chat_config') { pushCalls += 1; return { ok: true, result: { ok: true } }; }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/platch') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-latch', slug: 'acme/platch', branch: 'main', status: 'running', business_id: 'biz-latch' }], total: 1, has_more: false }) };
        if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-l', modeEpoch: 1 } }) };
        if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-l', viewerPath: '/viewer?ticket=tk-l' }) };
        if (u.endsWith('/chat/config') && m === 'POST') {
          chatCalls += 1;
          if (chatCalls === 1) {
            if (firstKind === 'fail-503') return { ok: false, status: 503, body: JSON.stringify({ ok: false, error: 'first 503' }) };
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: false, staleRevokeIgnored: true, reason: 'source-mismatch', watermarkRecorded: true, modeBootId: 'boot-l', modeEpoch: 1, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-l', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') { postModeCalls += 1; return { ok: true, status: 200, body: JSON.stringify({ ok: true }) }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const resL = await hLatch.callTool('clouddive_up', { profile: 'p-latch', openViewer: false });
    assert.equal(resL.resMsg.ok, true);
    assert.equal(chatCalls, 2, `[${firstKind}] Second valid obligation MUST still execute`);
    assert.equal(postModeCalls, 0, `[${firstKind}] One-way latch MUST prevent POST /runtime/mode even though second succeeded`);
    assert.equal(pushCalls, 0, `[${firstKind}] One-way latch MUST prevent AI push even though second succeeded`);
    const obsAfter = hLatch.getKv().pending_ai_revocations['p-latch'].obligations;
    assert.deepEqual(obsAfter.find((o) => o.id === 'ob-second').clearedSns, ['sn-latch'], `[${firstKind}] Second obligation MUST record clearedSns`);
    if (firstKind === 'fail-503') {
      assert.deepEqual(obsAfter.find((o) => o.id === 'ob-first').clearedSns, []);
    } else {
      assert.deepEqual(obsAfter.find((o) => o.id === 'ob-first').clearedSns, ['sn-latch'], 'stale with watermarkRecorded=true settles its own obligation');
    }
  }

  // ---- 2b: Missing watermarkRecorded (omitted or false) preserves obligation AND latches block ----
  for (const wmVal of [undefined, false]) {
    let postModeWm = 0;
    let pushWm = 0;
    const hWm = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-wm',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-wm': { obligations: [{ id: 'ob-wm', gen: 1, kind: 'key-clear', scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', createdAt: Date.now() }] },
        },
        profiles: [{ id: 'p-wm', label: 'PWm', backend: 'cnb', repo: 'acme/pwm', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 1 } };
        if (req.method === 'vault/push_chat_config') { pushWm += 1; return { ok: true, result: { ok: true } }; }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/pwm') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-wm', slug: 'acme/pwm', branch: 'main', status: 'running', business_id: 'biz-wm' }], total: 1, has_more: false }) };
        if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-wm', modeEpoch: 1 } }) };
        if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-wm', viewerPath: '/viewer?ticket=tk-wm' }) };
        if (u.endsWith('/chat/config') && m === 'POST') {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              cleared: true,
              ...(wmVal !== undefined ? { watermarkRecorded: wmVal } : {}),
              modeBootId: 'boot-wm',
              modeEpoch: 2,
              persistence: { mode: 'memory', persisted: false },
            }),
          };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') { postModeWm += 1; return { ok: true, status: 200, body: JSON.stringify({ ok: true }) }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const resWm = await hWm.callTool('clouddive_up', { profile: 'p-wm', openViewer: false });
    assert.equal(resWm.resMsg.ok, true);
    assert.equal(postModeWm, 0, `watermarkRecorded=${wmVal} MUST latch block on POST /runtime/mode`);
    assert.equal(pushWm, 0, `watermarkRecorded=${wmVal} MUST latch block on AI push`);
    assert.equal(resWm.resMsg.result.runtimeModeCode, 'WATERMARK_NOT_RECORDED');
    assert.deepEqual(hWm.getKv().pending_ai_revocations['p-wm'].obligations[0].clearedSns, [], `watermarkRecorded=${wmVal} MUST NOT record sn in clearedSns`);
  }

  // ---- 2c: Stale receipt across generation change MUST NOT write into newer generation's clearedSns ----
  {
    let kv2cRef = null;
    const h2c = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-2c',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-2c': { obligations: [{ id: 'ob-same-id', gen: 1, kind: 'key-clear', scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 0, maxSourceInjectSeq: 0 }, reason: 'key-cleared', createdAt: Date.now() }] },
        },
        profiles: [{ id: 'p-2c', label: 'P2C', backend: 'cnb', repo: 'acme/p2c', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-2c', slug: 'acme/p2c', branch: 'main', status: 'running', business_id: 'biz-2c' }], total: 1, has_more: false }) };
        if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-2c', modeEpoch: 1 } }) };
        if (u.endsWith('/chat/config') && m === 'POST') {
          // Concurrent new generation replaces gen=1 with gen=2 mid-revoke!
          kv2cRef.pending_ai_revocations_seq = 2;
          kv2cRef.pending_ai_revocations['p-2c'] = {
            obligations: [{ id: 'ob-same-id', gen: 2, kind: 'key-clear', scope: 'default', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 1, maxSourceInjectSeq: 1 }, reason: 'newer-gen', createdAt: Date.now() }],
          };
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-2c', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    kv2cRef = h2c.getKv();
    await rpcOf(h2c, 'ui/sync_hybrid_and_ai', { profile: 'p-2c', syncMode: false, syncAi: false });
    const ob2c = h2c.getKv().pending_ai_revocations['p-2c']?.obligations?.[0];
    assert.equal(ob2c?.gen, 2);
    assert.deepEqual(ob2c?.clearedSns, [], 'Stale gen=1 receipt MUST NEVER write into newer gen=2 clearedSns');
  }

  // ---- 2d: Targeted legacy single-object migration preserves kind, scope, allInstances:false, targetSns, clearedSns, gen ----
  {
    const h2d = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-2d',
        pending_ai_revocations_seq: 7,
        pending_ai_revocations: {
          'p-2d': {
            gen: 7,
            kind: 'key-clear',
            scope: 'default',
            allInstances: false,
            targetSns: ['sn-target-1'],
            clearedSns: ['sn-prev-done'],
            revokeFence: { kind: 'key-clear', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 3 },
            reason: 'legacy-targeted',
            updatedAt: Date.now(),
          },
        },
        profiles: [{ id: 'p-2d', label: 'P2D', backend: 'cnb', repo: 'acme/p2d', branch: 'main', port: 18866 }],
      },
    });
    await rpcOf(h2d, 'ui/update_preferences', { auto_overlay: false });
    const mig2d = h2d.getKv().pending_ai_revocations['p-2d']?.obligations?.[0];
    assert.ok(mig2d);
    assert.equal(mig2d.gen, 7);
    assert.equal(mig2d.kind, 'key-clear');
    assert.equal(mig2d.scope, 'default');
    assert.equal(mig2d.allInstances, false);
    assert.deepEqual(mig2d.targetSns, ['sn-target-1']);
    assert.deepEqual(mig2d.clearedSns, ['sn-prev-done']);
    assert.equal(mig2d.fenceInvalid, false);
    assert.deepEqual(mig2d.revokeFence, { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 3 });
  }

  // ---- 2e: Legacy v0.5.9 missing maxSourceInjectSeq -> keyed part runs, keyless NEVER auto-settled, explicit recovery required ----
  {
    let gwMode2e = buildDefaultRuntimeMode('hybrid', { modeBootId: 'boot-2e', modeEpoch: 1 });
    const gwSecrets2e = createChatSecretsManager({
      env: { CNB_TOKEN: 'cnb-tok-2e', CNB_API_ENDPOINT: 'https://api.cnb.cool', CNB_REPO_SLUG: 'acme/p2e', CNB_BUILD_ID: '201' },
      getChatPersistPolicy: () => gwMode2e.chatPersistPolicy,
    });
    await gwSecrets2e.updateConfig({ provider: 'cnb', model: 'hunyuan', hostKeySource: 'scope:default', hostKeyGen: 0, hostInjectSeq: 2 }, { managedByHost: true });
    let postMode2e = 0;
    const h2e = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-2e',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 3,
        pending_ai_revocations: {
          'p-2e': {
            gen: 3,
            scope: 'default',
            allInstances: true,
            clearedSns: [],
            revokeFence: { kind: 'key-clear', hostKeySource: 'scope:default', maxHostKeyGen: 4 },
            reason: 'v059-legacy-clear',
            updatedAt: Date.now(),
          },
        },
        profiles: [{ id: 'p-2e', label: 'P2E', backend: 'cnb', repo: 'acme/p2e', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/p2e') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-2e', slug: 'acme/p2e', branch: 'main', status: 'running', business_id: 'biz-2e' }], total: 1, has_more: false }) };
        if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { ...gwMode2e } }) };
        if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-2e', viewerPath: '/viewer?ticket=tk-2e' }) };
        if (u.endsWith('/chat/config') && m === 'POST') {
          const body = JSON.parse(req.body || '{}');
          assert.equal(Object.prototype.hasOwnProperty.call(body, 'maxSourceInjectSeq'), false, 'Legacy partial MUST NOT guess maxSourceInjectSeq: 0');
          const out = gwSecrets2e.clearHostManagedMemoryOverride(body);
          if (!out.staleRevokeIgnored) gwMode2e = bumpRuntimeModeEpoch(gwMode2e);
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              cleared: Boolean(out.cleared),
              keyedWatermarkRecorded: out.keyedWatermarkRecorded === true,
              keylessWatermarkRecorded: out.keylessWatermarkRecorded === true,
              watermarkRecorded: out.watermarkRecorded === true,
              partialLegacyFence: out.partialLegacyFence === true,
              ...(out.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: out.reason } : {}),
              modeBootId: gwMode2e.modeBootId,
              modeEpoch: gwMode2e.modeEpoch,
              runtimeMode: { ...gwMode2e },
              persistence: { mode: 'memory', persisted: false },
            }),
          };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') { postMode2e += 1; return { ok: true, status: 200, body: JSON.stringify({ ok: true }) }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    await h2e.callTool('clouddive_up', { profile: 'p-2e', openViewer: false });
    assert.equal(postMode2e, 0, 'Legacy partial obligation MUST latch block on POST /runtime/mode');
    const ob2e = h2e.getKv().pending_ai_revocations['p-2e']?.obligations?.[0];
    assert.ok(ob2e, 'Legacy partial obligation MUST NOT auto-settle');
    assert.equal(ob2e.legacyPartialMissingSourceInjectSeq, true);
    assert.deepEqual(ob2e.keyedClearedSns, ['sn-2e'], 'Keyed portion MUST be recorded in keyedClearedSns');
    assert.equal(gwSecrets2e.getPublicConfig().hasMemoryOverride, true, 'CNB keyless seq=2 MUST NOT be blindly wiped');

    // Explicit recovery requires exact (profile, obligationId, gen) + acknowledgeLegacyPartialFence: true
    const recNoAck = await rpcOf(h2e, 'ui/recover_pending_revocation_obligation', { profile: 'p-2e', obligationId: ob2e.id, gen: ob2e.gen });
    assert.equal(recNoAck.ok, false);
    const recWrongGen = await rpcOf(h2e, 'ui/recover_pending_revocation_obligation', { profile: 'p-2e', obligationId: ob2e.id, gen: ob2e.gen + 1, acknowledgeLegacyPartialFence: true });
    assert.equal(recWrongGen.ok, false);
    const recOk = await rpcOf(h2e, 'ui/recover_pending_revocation_obligation', { profile: 'p-2e', obligationId: ob2e.id, gen: ob2e.gen, acknowledgeLegacyPartialFence: true });
    assert.equal(recOk.ok, true);
    assert.equal(h2e.getKv().pending_ai_revocations['p-2e'], undefined);
  }

  // ---- 2f: fenceInvalid + coexisting valid obligation (valid STILL runs; fenceInvalid emits 0 unfenced requests & recovers explicitly) ----
  {
    const sent2f = [];
    let postMode2f = 0;
    const h2f = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-2f',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-2f': {
            obligations: [
              { id: 'ob-inv', gen: 1, kind: 'legacy', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], reason: 'missing-fence', createdAt: Date.now() },
              { id: 'ob-val', gen: 2, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'valid-ob', createdAt: Date.now() },
            ],
          },
        },
        profiles: [{ id: 'p-2f', label: 'P2F', backend: 'cnb', repo: 'acme/p2f', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/p2f') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-2f', slug: 'acme/p2f', branch: 'main', status: 'running', business_id: 'biz-2f' }], total: 1, has_more: false }) };
        if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'boot-2f', modeEpoch: 1 } }) };
        if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-2f', viewerPath: '/viewer?ticket=tk-2f' }) };
        if (u.endsWith('/chat/config') && m === 'POST') {
          sent2f.push(JSON.parse(req.body || '{}'));
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'boot-2f', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') { postMode2f += 1; return { ok: true, status: 200, body: JSON.stringify({ ok: true }) }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    await h2f.callTool('clouddive_up', { profile: 'p-2f', openViewer: false });
    assert.equal(sent2f.length, 1, 'ONLY valid obligation sends fenced revoke (0 unfenced requests for ob-inv)');
    assert.equal(sent2f[0].maxHostInjectSeq, 1);
    assert.equal(postMode2f, 0, 'fenceInvalid MUST latch block');
    assert.deepEqual(h2f.getKv().pending_ai_revocations['p-2f'].obligations.find((o) => o.id === 'ob-val').clearedSns, ['sn-2f']);

    // Cannot recover valid obligation; cannot recover fenceInvalid without acknowledgeInvalidFence: true
    const recValid = await rpcOf(h2f, 'ui/recover_pending_revocation_obligation', { profile: 'p-2f', obligationId: 'ob-val', gen: 2, acknowledgeInvalidFence: true });
    assert.equal(recValid.ok, false);
    const recInvNoAck = await rpcOf(h2f, 'ui/recover_pending_revocation_obligation', { profile: 'p-2f', obligationId: 'ob-inv', gen: 1 });
    assert.equal(recInvNoAck.ok, false);
    const recInvOk = await rpcOf(h2f, 'ui/recover_pending_revocation_obligation', { profile: 'p-2f', obligationId: 'ob-inv', gen: 1, acknowledgeInvalidFence: true });
    assert.equal(recInvOk.ok, true);
    assert.deepEqual(h2f.getKv().pending_ai_revocations['p-2f'].obligations.map((o) => o.id), ['ob-val'], 'Recovery removes ONLY specified invalid obligation');
  }

  // ---- 2g: Gateway with scopedHostKeyFence:true ONLY (missing monotonicRevokeWatermarks:true) rejects BOTH revoke AND new host injection! ----
  {
    let chatPosts2g = 0;
    let pushPosts2g = 0;
    const h2g = createBrainHarness({
      kvInitial: {
        host_inject_seq: 0,
        default_backend: 'cnb',
        defaultProfileId: 'p-2g',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-2g', label: 'P2G', backend: 'cnb', repo: 'acme/p2g', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, exists: true, pushable: true, keyGen: 1 } };
        if (req.method === 'vault/clear_chat_api_key') return { ok: true, result: { ok: true, scope: 'default', clearVerified: true, clearSeq: req.params.clearSeq, minKeyGen: req.params.minKeyGen } };
        if (req.method === 'vault/push_chat_config') { pushPosts2g += 1; return { ok: true, result: { ok: true } }; }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.cnb.cool/acme/p2g') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
        if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-2g', slug: 'acme/p2g', branch: 'main', status: 'running', business_id: 'biz-2g' }], total: 1, has_more: false }) };
        if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, modeBootId: 'boot-2g', modeEpoch: 1 } }) };
        if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-2g', viewerPath: '/viewer?ticket=tk-2g' }) };
        if (u.endsWith('/runtime/mode') && m === 'GET') return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, modeBootId: 'boot-2g', modeEpoch: 1 } }) };
        if (u.endsWith('/runtime/mode') && m === 'POST') return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, modeBootId: 'boot-2g', modeEpoch: 2 } }) };
        if (u.endsWith('/chat/config') && m === 'POST') { chatPosts2g += 1; return { ok: true, status: 200, body: '{}' }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    // Injection blocked with GATEWAY_FENCE_UNSUPPORTED (0 vault/push_chat_config, 0 host_inject_seq bump!)
    const up2g = await h2g.callTool('clouddive_up', { profile: 'p-2g', openViewer: false });
    assert.equal(up2g.resMsg.ok, true);
    assert.equal(up2g.resMsg.result.aiConfigInjected, false);
    assert.equal(up2g.resMsg.result.aiInjectErrorCode, 'GATEWAY_FENCE_UNSUPPORTED');
    assert.equal(pushPosts2g, 0);
    assert.equal(h2g.getKv().host_inject_seq, 0, 'GATEWAY_FENCE_UNSUPPORTED MUST NOT increment host_inject_seq');

    // Revocation also blocked with GATEWAY_FENCE_UNSUPPORTED (0 POST /chat/config, pending preserved!)
    const clr2g = await rpcOf(h2g, 'ui/clear_ai_key', { scope: 'default' });
    assert.equal(clr2g.ok, true);
    assert.equal(chatPosts2g, 0);
    assert.equal(clr2g.result.revocation.failedRevocations[0].code, 'GATEWAY_FENCE_UNSUPPORTED');
    assert.ok(h2g.getKv().pending_ai_revocations['p-2g']);
  }

  // ---- 2h (P1-1): Repeat cloud sync with NO pending hitting list 500 (expectedGen: null) MUST NOT overwrite concurrent newer obligation! ----
  {
    let kv2hRef = null;
    const h2h = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-2h',
        hybrid_mode_enabled: false,
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {},
        profiles: [{ id: 'p-2h', label: 'P2H', backend: 'cnb', repo: 'acme/p2h', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        if (String(req.url || '').startsWith('https://api.cnb.cool/workspace/list')) {
          // Concurrent writer creates newer obligation gen=2 while cloud sync list fails 500!
          kv2hRef.pending_ai_revocations_seq = 2;
          kv2hRef.pending_ai_revocations['p-2h'] = {
            obligations: [{ id: 'ob-concurrent-2', gen: 2, kind: 'key-clear', scope: 'default', allInstances: true, targetSns: [], clearedSns: ['sn-keep'], revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 }, reason: 'concurrent-new', createdAt: Date.now() }],
          };
          return { ok: false, status: 500, body: '{}' };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    kv2hRef = h2h.getKv();
    const res2h = await rpcOf(h2h, 'ui/sync_hybrid_and_ai', { profile: 'p-2h', syncMode: true, syncAi: false });
    assert.equal(res2h.ok, true);
    assert.equal(res2h.result.ok, false);
    const obs2h = h2h.getKv().pending_ai_revocations['p-2h']?.obligations || [];
    assert.equal(obs2h.length, 1, 'expectedGen: null MUST skip when KV already has concurrent obligation');
    assert.equal(obs2h[0].id, 'ob-concurrent-2');
    assert.equal(obs2h[0].gen, 2);
    assert.deepEqual(obs2h[0].clearedSns, ['sn-keep']);
  }
});

test('v0.5.10 Group 3: Write-Ahead pendingPut normal in-flight wait vs timeout quarantine & reconcile, force_recover_kv_lock strict guards, no-node-no-CAS refusal on all whole-object PUTs, cross-Worker persistent cancel + 55 normal releases + expired cancel prune & late notAfter expiry, released:false error, and ETIMEDOUT/missing-lockId pre-generated cancel cleanup', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v0510-g3-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v510-g3-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // ---- 3a: Writer A paused mid-normal-PUT -> Writer B waits with bounded backoff (NOT quarantined/stolen) -> A commits (inode refresh!) & releases -> B re-reads A's write & succeeds! ----
    let sharedKv3a = { _kvRev: 0, default_backend: 'cnb', auto_overlay: true, default_resolution: '1920x1080', profiles: [] };
    let pauseFirstPutA = true;
    let enteredPutAResolve = null;
    let releasePutA = null;
    const enteredPutA = new Promise((r) => { enteredPutAResolve = r; });
    const observedInodes3a = [];

    const mkH3a = (isA) =>
      createBrainHarness({
        strictKvLock: true,
        kvInitial: sharedKv3a,
        kvFetchOverride: async (init) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(sharedKv3a) };
          if (m === 'PUT') {
            if (isA && pauseFirstPutA) {
              pauseFirstPutA = false;
              enteredPutAResolve?.();
              await new Promise((r) => { releasePutA = r; });
            }
            sharedKv3a = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 204, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
            if (req.method === 'vault/acquire_kv_lock' || req.method === 'vault/begin_kv_put' || req.method === 'vault/commit_kv_put') {
              observedInodes3a.push({ method: req.method, ino: r?.ino, isA });
            }
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
      });

    const vmA3 = mkH3a(true);
    const vmB3 = mkH3a(false);
    const pA3 = rpcOf(vmA3, 'ui/update_preferences', { auto_overlay: false });
    await enteredPutA;

    // While A is mid-normal-PUT, _kv.lock has pendingPut with quarantined=false and live PID -> B MUST wait (NOT error!)
    const midInspect = await vaultMod.inspectKvLock({ pluginHome: tmpHome });
    assert.equal(midInspect.locked, true);
    assert.equal(Boolean(midInspect.pendingPut), true);
    assert.equal(midInspect.quarantined, false);

    const pB3 = rpcOf(vmB3, 'ui/update_preferences', { default_resolution: '1280x720' });
    await new Promise((r) => setTimeout(r, 80));
    // Release A -> A completes PUT, commit_kv_put refreshes (dev, ino), normal release succeeds -> B acquires, re-reads auto_overlay=false, commits default_resolution!
    releasePutA();
    const [resA3, resB3] = await Promise.all([pA3, pB3]);
    assert.equal(resA3.ok, true, `A failed: ${JSON.stringify(resA3)}`);
    assert.equal(resB3.ok, true, `B failed: ${JSON.stringify(resB3)}`);
    assert.equal(sharedKv3a.auto_overlay, false, 'A update MUST be preserved after B reads latest KV');
    assert.equal(sharedKv3a.default_resolution, '1280x720', 'B update MUST succeed after bounded wait');
    assert.equal(sharedKv3a._kvRev, 2);
    const aBeginIno = observedInodes3a.find((x) => x.isA && x.method === 'vault/begin_kv_put')?.ino;
    const aCommitIno = observedInodes3a.find((x) => x.isA && x.method === 'vault/commit_kv_put')?.ino;
    assert.ok(typeof aBeginIno === 'number' && typeof aCommitIno === 'number' && aBeginIno !== aCommitIno, 'begin_kv_put & commit_kv_put MUST atomically rename and refresh inode');

    // ---- 3b: Writer A PUT times out with old GET /kv -> quarantine_kv_put persists -> B rejected KV_LOCK_QUARANTINED_PUT_UNKNOWN -> A delayed PUT lands -> reconcile_kv_quarantine recovers! ----
    let sharedKv3b = { _kvRev: 5, _kvWriteId: 'prev-w5', default_backend: 'cnb', auto_overlay: true, profiles: [] };
    let capturedDelayedPutBody = null;
    let failPutATimeout = true;
    let bPutCalls = 0;

    const mkH3b = (isA) =>
      createBrainHarness({
        strictKvLock: true,
        kvInitial: sharedKv3b,
        kvFetchOverride: async (init) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(sharedKv3b) };
          if (m === 'PUT') {
            if (isA && failPutATimeout) {
              failPutATimeout = false;
              capturedDelayedPutBody = JSON.parse(String(init.body || '{}'));
              const err = new Error('PUT /kv network timeout');
              err.code = 'ETIMEDOUT';
              throw err;
            }
            if (!isA) bPutCalls += 1;
            sharedKv3b = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 204, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
      });

    const vmA3b = mkH3b(true);
    const vmB3b = mkH3b(false);
    const resUnknown = await rpcOf(vmA3b, 'ui/update_preferences', { auto_overlay: false });
    assert.equal(resUnknown.ok, false);
    assert.equal(resUnknown.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN');
    const qLockId = resUnknown.details?.lockId;
    const qWriteId = resUnknown.details?.writeId;
    assert.ok(qLockId && qWriteId);

    // Normal release & cancelPending MUST refuse while pendingPut/quarantined is present!
    await assert.rejects(
      () => vaultMod.releaseKvLock({ pluginHome: tmpHome, lockId: qLockId, cancelPending: false }),
      (err) => err?.code === 'KV_LOCK_HAS_PENDING_PUT',
    );
    await assert.rejects(
      () => vaultMod.releaseKvLock({ pluginHome: tmpHome, lockId: qLockId, cancelPending: true, notAfter: Date.now() + 5000 }),
      (err) => err?.code === 'KV_LOCK_HAS_PENDING_PUT',
    );

    // Writer B MUST be immediately rejected with KV_LOCK_QUARANTINED_PUT_UNKNOWN and 0 PUTs!
    const resBQuaran = await rpcOf(vmB3b, 'ui/update_preferences', { default_resolution: '1440x900' });
    assert.equal(resBQuaran.ok, false);
    assert.equal(resBQuaran.errorCode, 'KV_LOCK_QUARANTINED_PUT_UNKNOWN');
    assert.equal(bPutCalls, 0);

    // Now A's delayed PUT actually lands on KV store!
    assert.ok(capturedDelayedPutBody && capturedDelayedPutBody._kvRev === 6 && capturedDelayedPutBody._kvWriteId === qWriteId);
    sharedKv3b = capturedDelayedPutBody;

    // Wrong observedWriteId rejected; exact (lockId, writeId, observedRev, observedWriteId) reconciles cleanly!
    await assert.rejects(
      () => workerMod.handleRpcMethod('vault/reconcile_kv_quarantine', { pluginHome: tmpHome, lockId: qLockId, writeId: qWriteId, observedRev: 6, observedWriteId: 'wrong-wid' }, {}, { fromStdio: false }),
      (err) => err?.code === 'KV_QUARANTINE_RECONCILE_MISMATCH',
    );
    const recQ = await workerMod.handleRpcMethod('vault/reconcile_kv_quarantine', { pluginHome: tmpHome, lockId: qLockId, writeId: qWriteId, observedRev: 6, observedWriteId: qWriteId }, {}, { fromStdio: false });
    assert.equal(recQ.ok, true);
    assert.equal(recQ.reconciled, true);

    // Writer B now succeeds cleanly!
    const resBAfterRec = await rpcOf(vmB3b, 'ui/update_preferences', { default_resolution: '1440x900' });
    assert.equal(resBAfterRec.ok, true);
    assert.equal(sharedKv3b.auto_overlay, false);
    assert.equal(sharedKv3b.default_resolution, '1440x900');

    // ---- 3c: force_recover_kv_lock rejects bare force:true / missing reason / mismatched lockId|writeId, accepts exact tuple + confirmInFlightPutExcluded:true + reason ----
    const lk3c = await vaultMod.acquireKvLock({ pluginHome: tmpHome, lockId: 'lk-3c-q', notAfter: Date.now() + 5000 });
    const beg3c = await vaultMod.beginKvPut({ pluginHome: tmpHome, lockId: 'lk-3c-q', writeId: 'wid-3c-q', expectedRev: 2, previousRev: 1, dev: lk3c.dev, ino: lk3c.ino });
    await vaultMod.quarantineKvPut({ pluginHome: tmpHome, lockId: 'lk-3c-q', writeId: 'wid-3c-q', expectedRev: 2, previousRev: 1, dev: beg3c.dev, ino: beg3c.ino, reason: 'timeout' });

    await assert.rejects(
      () => workerMod.handleRpcMethod('vault/force_recover_kv_lock', { pluginHome: tmpHome, force: true }, {}, { fromStdio: false }),
      (err) => err?.code === 'KV_RECOVERY_CONFIRMATION_REQUIRED',
      'Bare force:true MUST be rejected',
    );
    await assert.rejects(
      () => workerMod.handleRpcMethod('vault/force_recover_kv_lock', { pluginHome: tmpHome, lockId: 'lk-3c-q', writeId: 'wid-3c-q', confirmInFlightPutExcluded: true, reason: '   ' }, {}, { fromStdio: false }),
      (err) => err?.code === 'KV_RECOVERY_REASON_REQUIRED',
    );
    await assert.rejects(
      () => workerMod.handleRpcMethod('vault/force_recover_kv_lock', { pluginHome: tmpHome, lockId: 'lk-3c-q', writeId: 'wrong-wid', confirmInFlightPutExcluded: true, reason: 'verified dropped' }, {}, { fromStdio: false }),
      (err) => err?.code === 'KV_LOCK_MISMATCH',
    );
    const forceRecOk = await workerMod.handleRpcMethod(
      'vault/force_recover_kv_lock',
      { pluginHome: tmpHome, lockId: 'lk-3c-q', writeId: 'wid-3c-q', confirmInFlightPutExcluded: true, reason: 'confirmed storage server dropped PUT' },
      {},
      { fromStdio: false },
    );
    assert.equal(forceRecOk.ok, true);
    assert.equal(forceRecOk.recovered, true);

    // ---- 3d: Missing cindy.node?.request AND no server CAS refuses ALL whole-object PUT /kv (including ordinary preferences!) ----
    let noNodePuts = 0;
    const hNoNode = createBrainHarness({
      disableNodeWorker: true,
      kvCapabilities: { cas: false },
      kvInitial: { default_backend: 'cnb', auto_overlay: true, profiles: [] },
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') noNodePuts += 1;
        return null;
      },
    });
    const noNodeRes = await rpcOf(hNoNode, 'ui/update_preferences', { auto_overlay: false });
    assert.equal(noNodeRes.ok, false);
    assert.equal(noNodeRes.errorCode, 'KV_CROSS_VM_LOCK_UNAVAILABLE');
    assert.equal(noNodePuts, 0, 'Missing node.request without CAS MUST emit 0 PUT /kv even for ordinary preferences');

    // ---- 3e: Cross-Worker persistent cancel + 55 normal acquire/release cycles (0 tombstones, 0 evictions) + expired prune -> late notAfter rejected KV_LOCK_REQUEST_EXPIRED ----
    const tmpHome3e = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v0510-g3e-'));
    try {
      const cancelDir = path.join(tmpHome3e, 'vaults', '.locks', '_kv_cancel');
      const activeCancelNotAfter = Date.now() + 20_000;
      const cancelRes1 = await vaultMod.releaseKvLock({ pluginHome: tmpHome3e, lockId: 'xworker-cancel-1', cancelPending: true, notAfter: activeCancelNotAfter });
      assert.equal(cancelRes1.ok, true);
      assert.equal(cancelRes1.cancelled, true);
      assert.equal(cancelRes1.cancelFileWritten, true);
      assert.equal(cancelRes1.lockHeldBySelfAfterCheck, false);
      const filesAfter1Cancel = fs.readdirSync(cancelDir);
      assert.equal(filesAfter1Cancel.length, 1);

      // Another Worker trying to acquire the cancelled lockId hits disk cancel file -> KV_LOCK_CANCELLED & 0 leftover lock!
      await assert.rejects(
        () => vaultMod.acquireKvLock({ pluginHome: tmpHome3e, lockId: 'xworker-cancel-1', notAfter: activeCancelNotAfter }),
        (err) => err?.code === 'KV_LOCK_CANCELLED',
      );
      assert.equal((await vaultMod.inspectKvLock({ pluginHome: tmpHome3e })).locked, false);

      // 55 normal acquire/release cycles MUST create 0 cancel files and evict 0 active cancel files!
      for (let i = 0; i < 55; i += 1) {
        const id = `norm-cycle-${i}`;
        const lk = await vaultMod.acquireKvLock({ pluginHome: tmpHome3e, lockId: id, notAfter: Date.now() + 5000 });
        const rl = await vaultMod.releaseKvLock({ pluginHome: tmpHome3e, lockId: id, dev: lk.dev, ino: lk.ino, cancelPending: false });
        assert.equal(rl.released, true);
      }
      assert.deepEqual(fs.readdirSync(cancelDir), filesAfter1Cancel, '55 normal releases MUST create 0 cancel files and NEVER evict active cancel files');

      // Short-lived cancel file expires past notAfter + clockSkewSafetyMs -> pruned -> late delivery of original acquire with original notAfter rejected KV_LOCK_REQUEST_EXPIRED & 0 leftover lock!
      const shortNotAfter = Date.now() + 30;
      await vaultMod.releaseKvLock({ pluginHome: tmpHome3e, lockId: 'xworker-exp-1', cancelPending: true, notAfter: shortNotAfter, clockSkewSafetyMs: 20 });
      await new Promise((r) => setTimeout(r, 80));
      // Trigger lazy GC via another cancel
      await vaultMod.releaseKvLock({ pluginHome: tmpHome3e, lockId: 'xworker-gc-trigger', cancelPending: true, notAfter: Date.now() + 20_000 });
      assert.equal(fs.readdirSync(cancelDir).some((f) => f.includes('xworker-exp-1')), false, 'Expired cancel file MUST be pruned past notAfter + clockSkewSafetyMs');
      await assert.rejects(
        () => vaultMod.acquireKvLock({ pluginHome: tmpHome3e, lockId: 'xworker-exp-1', notAfter: shortNotAfter }),
        (err) => err?.code === 'KV_LOCK_REQUEST_EXPIRED',
        'Late delivery carrying original notAfter after cancel GC MUST fail KV_LOCK_REQUEST_EXPIRED',
      );
      assert.equal((await vaultMod.inspectKvLock({ pluginHome: tmpHome3e })).locked, false, 'Zero residual lock after KV_LOCK_REQUEST_EXPIRED');
    } finally {
      fs.rmSync(tmpHome3e, { recursive: true, force: true });
    }

    // ---- 3f: Normal release returning released:false throws KV_LOCK_RELEASE_NOT_EFFECTIVE; ETIMEDOUT & missing-lockId trigger cancelPending cleanup ----
    const hRelFalse = createBrainHarness({
      strictKvLock: true,
      kvInitial: { default_backend: 'cnb', auto_overlay: true, profiles: [] },
      nodeHandler: async (req) => {
        if (req.method === 'vault/acquire_kv_lock') return { ok: true, result: { ok: true, lockId: req.params.lockId, dev: 1, ino: 100 } };
        if (req.method === 'vault/begin_kv_put') return { ok: true, result: { ok: true, dev: 1, ino: 101 } };
        if (req.method === 'vault/commit_kv_put') return { ok: true, result: { ok: true, committed: true, dev: 1, ino: 102 } };
        if (req.method === 'vault/release_kv_lock') return { ok: true, result: { ok: true, released: false } };
        return { ok: true, result: {} };
      },
    });
    const relFalseRes = await rpcOf(hRelFalse, 'ui/update_preferences', { auto_overlay: false });
    assert.equal(relFalseRes.ok, false);
    assert.equal(relFalseRes.errorCode, 'KV_LOCK_RELEASE_NOT_EFFECTIVE', 'Normal release released:false MUST NOT be swallowed');

    for (const acqMode of ['ETIMEDOUT', 'missing-lockId']) {
      const cancelCalls = [];
      const hUncertain = createBrainHarness({
        strictKvLock: true,
        kvInitial: { default_backend: 'cnb', auto_overlay: true, profiles: [] },
        nodeHandler: async (req) => {
          if (req.method === 'vault/acquire_kv_lock') {
            if (acqMode === 'ETIMEDOUT') {
              const e = new Error('acquire ETIMEDOUT');
              e.code = 'ETIMEDOUT';
              throw e;
            }
            return { ok: true, result: { ok: true } };
          }
          if (req.method === 'vault/release_kv_lock') {
            cancelCalls.push(req.params);
            return { ok: true, result: { ok: true, released: false, cancelled: false, cancelFileWritten: false, lockHeldBySelfAfterCheck: true } };
          }
          return { ok: true, result: {} };
        },
      });
      const rUnc = await rpcOf(hUncertain, 'ui/update_preferences', { auto_overlay: false });
      assert.equal(rUnc.ok, false);
      assert.equal(rUnc.errorCode, 'KV_LOCK_FAILED');
      assert.equal(cancelCalls.length, 1, `[${acqMode}] MUST invoke release_kv_lock with pre-generated lockId`);
      assert.equal(cancelCalls[0].cancelPending, true);
      assert.equal(typeof cancelCalls[0].lockId, 'string');
      assert.equal(typeof cancelCalls[0].notAfter, 'number');
      assert.ok(rUnc.details?.lockReleaseError, `[${acqMode}] Failed double-layer cancel check MUST attach lockReleaseError`);
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.10 Group 4: listing validation-before-dedup (Running/spaces, missing slug, duplicate SN conflict, GitHub Archived vs Deleted, filtered:true veto), dual-layer mixed-param rejection, two-layer strict pendingClear vs gate validation, errors:[] contradictory values, and P2 (cloud 503 dual-count, 412 CAS conflict, 3 clear entries + pendingClear replay incomplete receipt)', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v0510-g4-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v510-g4-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // ---- 4a-i (P0-5): "Running" & " running " enter online running group and get revoked cleanly! ----
    {
      const revokedBiz = [];
      const hCase = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-case',
          hybrid_mode_enabled: true,
          pending_ai_revocations_seq: 1,
          pending_ai_revocations: {
            'p-case': { obligations: [{ id: 'ob-case', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'test', createdAt: Date.now() }] },
          },
          profiles: [{ id: 'p-case', label: 'PCase', backend: 'cnb', repo: 'acme/pcase', branch: 'main', port: 18866 }],
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [
                  { sn: 'sn-cap', slug: 'acme/pcase', branch: 'main', status: 'Running', business_id: 'biz-cap' },
                  { sn: 'sn-pad', slug: 'acme/pcase', branch: 'main', status: ' running ', business_id: 'biz-pad' },
                ],
                total: 2,
                has_more: false,
              }),
            };
          }
          if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-c', modeEpoch: 1 } }) };
          if (u.endsWith('/chat/config') && req.method === 'POST') {
            revokedBiz.push(u);
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-c', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });
      const rCase = await rpcOf(hCase, 'ui/sync_hybrid_and_ai', { profile: 'p-case', syncMode: false, syncAi: false });
      assert.equal(rCase.ok, true);
      assert.equal(revokedBiz.length, 2, '"Running" and " running " MUST both enter online running group');
      assert.equal(hCase.getKv().pending_ai_revocations['p-case'], undefined, 'Both online instances cleared -> settles');
    }

    // ---- 4a-ii (P0-5): Missing slug, duplicate SN conflict (NO revoke, NOT in clearedSns, vetoes coverageComplete), and filtered:true with already-cleared C ----
    for (const [label, listResp] of [
      [
        'missing-slug',
        {
          list: [
            { sn: 'sn-ok', slug: 'acme/pveto', branch: 'main', status: 'running', business_id: 'biz-ok' },
            { sn: 'sn-noslug', slug: '', branch: 'main', status: 'closed', business_id: 'biz-noslug' },
          ],
          total: 2,
          has_more: false,
        },
      ],
      [
        'duplicate-sn-conflict',
        {
          list: [
            { sn: 'sn-ok', slug: 'acme/pveto', branch: 'main', status: 'running', business_id: 'biz-ok' },
            { sn: 'sn-dup', slug: 'acme/pveto', branch: 'main', status: 'running', business_id: 'biz-dup' },
            { sn: 'sn-dup', slug: 'acme/pveto', branch: 'main', status: 'closed', business_id: 'biz-dup' },
          ],
          total: 3,
          has_more: false,
        },
      ],
      [
        'filtered-true-with-cleared-c',
        {
          list: [{ sn: 'sn-C', slug: 'acme/pveto', branch: 'main', status: 'running', business_id: 'biz-c' }],
          total: 1,
          has_more: false,
          filtered: true,
        },
      ],
    ]) {
      const revokedSns = [];
      const hVeto = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-veto',
          hybrid_mode_enabled: true,
          pending_ai_revocations_seq: 1,
          pending_ai_revocations: {
            'p-veto': {
              obligations: [
                {
                  id: 'ob-veto',
                  gen: 1,
                  kind: 'disable-seq',
                  scope: 'all',
                  allInstances: true,
                  targetSns: [],
                  clearedSns: label === 'filtered-true-with-cleared-c' ? ['sn-C'] : [],
                  revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
                  reason: 'test',
                  createdAt: Date.now(),
                },
              ],
            },
          },
          profiles: [{ id: 'p-veto', label: 'PVeto', backend: 'cnb', repo: 'acme/pveto', branch: 'main', port: 18866 }],
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify(listResp) };
          if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-v', modeEpoch: 1 } }) };
          if (u.endsWith('/chat/config') && req.method === 'POST') {
            revokedSns.push(u);
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-v', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });
      const rV = await rpcOf(hVeto, 'ui/sync_hybrid_and_ai', { profile: 'p-veto', syncMode: false, syncAi: false });
      assert.equal(rV.ok, true);
      assert.equal(rV.result.ok, false, `[${label}] MUST fail coverageComplete`);
      assert.ok(hVeto.getKv().pending_ai_revocations['p-veto'], `[${label}] MUST veto settlement and keep pending`);
      if (label === 'duplicate-sn-conflict') {
        assert.equal(revokedSns.some((u) => u.includes('biz-dup')), false, 'Conflicting duplicate SN MUST NOT be revoked');
        assert.equal(hVeto.getKv().pending_ai_revocations['p-veto'].obligations[0].clearedSns.includes('sn-dup'), false, 'Conflicting duplicate SN MUST NOT enter clearedSns');
      }
    }

    // ---- 4a-iii (P0-5): GitHub Archived stays offline (vetoes settlement!), Deleted is terminal (allows settlement!) ----
    for (const [ghState, shouldSettle] of [
      ['Archived', false],
      ['Deleted', true],
    ]) {
      const hGhState = createBrainHarness({
        kvInitial: {
          default_backend: 'github',
          defaultProfileId: 'p-ghst',
          hybrid_mode_enabled: true,
          pending_ai_revocations_seq: 1,
          pending_ai_revocations: {
            'p-ghst': {
              obligations: [
                {
                  id: 'ob-ghst',
                  gen: 1,
                  kind: 'disable-seq',
                  scope: 'all',
                  allInstances: true,
                  targetSns: [],
                  clearedSns: [],
                  revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
                  reason: 'test',
                  createdAt: Date.now(),
                },
              ],
            },
          },
          profiles: [{ id: 'p-ghst', label: 'PGhSt', backend: 'github', repo: 'octo/ghst', branch: 'main', port: 18866 }],
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          if (u.startsWith('https://api.github.com/repos/octo/ghst/codespaces')) {
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                total_count: 2,
                codespaces: [
                  { name: 'cs-live', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/ghst' } },
                  { name: 'cs-other', state: ghState, git_status: { ref: 'main' }, repository: { full_name: 'octo/ghst' } },
                ],
              }),
            };
          }
          if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-gh', modeEpoch: 1 } }) };
          if (u.endsWith('/chat/config') && req.method === 'POST') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-gh', modeEpoch: 2, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });
      await rpcOf(hGhState, 'ui/sync_hybrid_and_ai', { profile: 'p-ghst', syncMode: false, syncAi: false });
      if (shouldSettle) {
        assert.equal(hGhState.getKv().pending_ai_revocations['p-ghst'], undefined, `GitHub ${ghState} is terminal and MUST allow settlement`);
      } else {
        assert.ok(hGhState.getKv().pending_ai_revocations['p-ghst'], `GitHub ${ghState} MUST stay offline and veto settlement`);
      }
    }

    // ---- 4b (P0-3): Dual-layer mixed-param rejection (worker.cjs AND vault-provider.cjs) with 0 writes ----
    await vaultMod.setChatApiKey({ pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-intact-mixed-param-guard', expectedClearSeq: 0, minKeyGen: 0, keyGen: 1, saveOpId: 'mix-init-1' });
    for (const [k, v] of [
      ['expectedClearSeq', 0],
      ['keyGen', 1],
      ['saveOpId', 's-1'],
      ['apiKey', 'sk-bad'],
      ['value', 'sk-bad'],
      ['secret', 'sk-bad'],
      ['provider', 'deepseek'],
      ['baseUrl', 'https://api.deepseek.com/v1'],
      ['model', 'deepseek-chat'],
      ['chatConfig', {}],
    ]) {
      const badClear = { pluginHome: tmpHome, scope: 'default', clearSeq: 1, minKeyGen: 1, [k]: v };
      await assert.rejects(
        () => workerMod.handleRpcMethod('vault/clear_chat_api_key', badClear, {}, { fromStdio: false }),
        (err) => err?.code === 'INVALID_CHAT_KEY_PARAMS',
        `worker clear_chat_api_key MUST reject mixed param ${k}`,
      );
      await assert.rejects(
        () => vaultMod.clearChatApiKey(badClear),
        (err) => err?.code === 'INVALID_CHAT_KEY_PARAMS',
        `vault-provider clearChatApiKey MUST reject mixed param ${k}`,
      );
    }
    for (const badSet of [
      { pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-bad-set', expectedClearSeq: 0, minKeyGen: 0, keyGen: 2, saveOpId: 'mix-set-1', clearSeq: 1 },
      { pluginHome: tmpHome, scope: 'default', provider: 'deepseek', apiKey: 'sk-bad-set', expectedClearSeq: 0, minKeyGen: 0, keyGen: 2, saveOpId: 'mix-set-2', clearSeq: undefined },
    ]) {
      await assert.rejects(
        () => workerMod.handleRpcMethod('vault/set_chat_api_key', badSet, {}, { fromStdio: false }),
        (err) => err?.code === 'INVALID_CHAT_KEY_PARAMS',
        'worker set_chat_api_key MUST reject own-property clearSeq',
      );
      await assert.rejects(
        () => vaultMod.setChatApiKey(badSet),
        (err) => err?.code === 'INVALID_CHAT_KEY_PARAMS',
        'vault-provider setChatApiKey MUST reject own-property clearSeq',
      );
    }
    const statusAfterMix = await vaultMod.getChatApiKeyStatus({ pluginHome: tmpHome, scope: 'default' });
    assert.equal(statusAfterMix.configured, true, 'Mixed-param rejections MUST execute 0 writes and leave existing key intact');
    assert.equal(statusAfterMix.keyGen, 1);

    // ---- 4c (P0-3): Corrupt pendingClear (0, "1", ahead of gate, mismatched minKeyGen) rejected at BOTH layers with 0 KV writes, 0 Worker calls, raw value preserved verbatim ----
    for (const [label, rawPc] of [
      ['zero-clearSeq', { clearSeq: 0, minKeyGen: 2 }],
      ['string-clearSeq', { clearSeq: '1', minKeyGen: 2 }],
      ['ahead-clearSeq', { clearSeq: 5, minKeyGen: 5 }],
      ['mismatched-minKeyGen', { clearSeq: 1, minKeyGen: 9 }],
    ]) {
      let kvPutsPc = 0;
      let workerCallsPc = 0;
      const hPc = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-pc',
          global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
          ai_key_push_gates: {
            default: {
              clearSeq: 1,
              minKeyGen: 2,
              nextIssuedKeyGen: 2,
              lastVerifiedKeyGen: 1,
              blocked: true,
              pendingClear: structuredClone(rawPc),
            },
          },
          profiles: [],
        },
        kvFetchOverride: async (init) => {
          if (init.method === 'PUT') kvPutsPc += 1;
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/clear_chat_api_key' || req.method === 'vault/set_chat_api_key') {
            workerCallsPc += 1;
          }
          return { ok: true, result: { ok: true } };
        },
      });
      const rPc = await rpcOf(hPc, 'ui/save_ai_config', {
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' },
        apiKey: 'sk-should-not-write-pc-corrupt',
      });
      assert.equal(rPc.ok, false, `[${label}] MUST fail`);
      assert.equal(rPc.errorCode, 'PENDING_CLEAR_CORRUPT', `[${label}] MUST reject with PENDING_CLEAR_CORRUPT`);
      assert.equal(kvPutsPc, 0, `[${label}] MUST execute 0 PUT /kv`);
      assert.equal(workerCallsPc, 0, `[${label}] MUST execute 0 Worker clear/set calls`);
      assert.deepEqual(hPc.getKv().ai_key_push_gates.default.pendingClear, rawPc, `[${label}] MUST preserve raw pendingClear verbatim`);
    }

    // ---- 4d (P1-3): errors:[] + non-empty value at valueJsonPath or top-level throws VAULT_CORRUPT_SECRET (local-http & exec-bridge) ----
    let http4dStatus = 404;
    let http4dBody = {};
    const srv4d = http.createServer((req, res) => {
      res.writeHead(http4dStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(http4dBody));
    });
    await new Promise((r) => srv4d.listen(0, '127.0.0.1', r));
    const port4d = srv4d.address().port;
    const prevTok4d = process.env.CD_V510_4D_TOK;
    process.env.CD_V510_4D_TOK = 'tok-4d';
    try {
      await vaultMod.initVaultScope({
        pluginHome: tmpHome,
        scope: 'g4d-http',
        mode: 'local-http',
        endpoint: `http://127.0.0.1:${port4d}`,
        valueJsonPath: 'nested.secret.val',
        tokenEnv: 'CD_V510_4D_TOK',
        createOnly: true,
      });
      const prov4d = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'g4d-http' });
      for (const [st, payload] of [
        [404, { errors: [], nested: { secret: { val: 'sk-404-path' } } }],
        [404, { errors: [], value: 'sk-404-top' }],
        [200, { errors: [], found: false, nested: { secret: { val: 'sk-200-path' } } }],
        [200, { errors: [], found: false, value: 'sk-200-top' }],
      ]) {
        http4dStatus = st;
        http4dBody = payload;
        await assert.rejects(
          () => prov4d.readSecretStrict('chat_api_key_bundle'),
          (err) => err?.code === 'VAULT_CORRUPT_SECRET',
          `local-http HTTP ${st} errors:[] with non-empty value MUST throw VAULT_CORRUPT_SECRET`,
        );
      }

      // exec-bridge errors:[] + non-empty value -> VAULT_CORRUPT_SECRET
      const eb4dScript = path.join(tmpHome, 'eb-4d.js');
      fs.writeFileSync(
        eb4dScript,
        `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ ok: true, found: false, errors: [], value: "sk-eb-contradict" }));\n`,
        { mode: 0o700 },
      );
      const eb4dDir = path.join(tmpHome, 'vaults', 'g4d-eb');
      fs.mkdirSync(eb4dDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(eb4dDir, 'provider.json'),
        JSON.stringify({ schemaVersion: 1, scope: 'g4d-eb', provider: 'local-vault', mode: 'exec-bridge', enabled: true, allowedCommands: [eb4dScript], command: eb4dScript }),
        { mode: 0o600 },
      );
      const eb4dProv = vaultMod.createVaultProvider({ pluginHome: tmpHome, scope: 'g4d-eb' });
      await assert.rejects(
        () => eb4dProv.readSecretStrict('chat_api_key_bundle'),
        (err) => err?.code === 'VAULT_CORRUPT_SECRET',
        'exec-bridge found:false + errors:[] + non-empty value MUST throw VAULT_CORRUPT_SECRET',
      );
    } finally {
      srv4d.close();
      if (prevTok4d === undefined) delete process.env.CD_V510_4D_TOK;
      else process.env.CD_V510_4D_TOK = prevTok4d;
    }

    // ---- 4e (P2): cloud 503 dual-count, 412 CAS conflict, all 3 clear entries & pendingClear replay incomplete receipt ----
    // 4e-i: cloud 503 dual-count (failedRevocations AND failedInstances) + opUp cloud revoke 503 (0 /runtime/mode -> cloud)
    {
      let cloudModePosts = 0;
      const h503 = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-503',
          hybrid_mode_enabled: true,
          profiles: [{ id: 'p-503', label: 'P503', backend: 'cnb', repo: 'acme/p503', branch: 'main', port: 18866 }],
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (u === 'https://api.cnb.cool/acme/p503') return { ok: true, status: 200, body: JSON.stringify({ visibility_level: 'Private' }) };
          if (u.startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-503', slug: 'acme/p503', branch: 'main', status: 'running', business_id: 'biz-503' }], total: 1, has_more: false }) };
          if (u.endsWith('/health')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
          if (u.endsWith('/status')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, autoOverlay: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-503', modeEpoch: 1 } }) };
          if (u.endsWith('/viewer-ticket')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'tk-503', viewerPath: '/viewer?ticket=tk-503' }) };
          if (u.endsWith('/runtime/mode') && m === 'GET') return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-503', modeEpoch: 1 } }) };
          if (u.endsWith('/chat/config') && m === 'POST') return { ok: false, status: 503, body: JSON.stringify({ ok: false, error: 'gw 503' }) };
          if (u.endsWith('/runtime/mode') && m === 'POST') { cloudModePosts += 1; return { ok: true, status: 200, body: '{}' }; }
          return { ok: true, status: 200, body: '{}' };
        },
      });
      const r503Pref = await rpcOf(h503, 'ui/update_preferences', { hybrid_mode_enabled: false });
      assert.equal(r503Pref.ok, true);
      assert.equal(r503Pref.result.revocation.ok, false);
      assert.equal(r503Pref.result.revocation.failedRevocations.length, 1, 'cloud 503 MUST record failedRevocations');
      assert.equal(r503Pref.result.failedInstances.length, 1, 'cloud 503 MUST dual-count in failedInstances');
      assert.equal(cloudModePosts, 0);
      const r503Up = await h503.callTool('clouddive_up', { profile: 'p-503', openViewer: false });
      assert.equal(r503Up.resMsg.ok, true);
      assert.equal(r503Up.resMsg.result.runtimeModeSynced, false);
      assert.equal(r503Up.resMsg.result.runtimeModeCode, 'REVOCATION_FAILED');
      assert.equal(cloudModePosts, 0, 'opUp cloud revoke 503 MUST keep memory-only locked with 0 POST /runtime/mode -> cloud');
    }

    // 4e-ii: HTTP 412 CAS conflict -> KV_WRITE_CONFLICT & cleanly commits/releases KV lock (next write succeeds!)
    {
      let return412 = true;
      const h412 = createBrainHarness({
        strictKvLock: true,
        kvInitial: { _kvRev: 2, default_backend: 'cnb', auto_overlay: true, profiles: [] },
        kvFetchOverride: async (init) => {
          if (init.method === 'PUT' && return412) {
            return412 = false;
            return { ok: false, status: 412, json: async () => ({ error: 'precondition failed' }) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: tmpHome }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
      });
      const r412 = await rpcOf(h412, 'ui/update_preferences', { auto_overlay: false });
      assert.equal(r412.ok, false);
      assert.equal(r412.errorCode, 'KV_WRITE_CONFLICT');
      assert.equal((await vaultMod.inspectKvLock({ pluginHome: tmpHome })).locked, false, '412 conflict MUST commit pendingPut and release KV lock cleanly');
      const r412Next = await rpcOf(h412, 'ui/update_preferences', { auto_overlay: false });
      assert.equal(r412Next.ok, true, 'Subsequent write after 412 MUST succeed');
    }

    // 4e-iii: All 3 clear entries reject incomplete Worker receipt AND pendingClear replay rejects incomplete receipt without unblocking!
    for (const [label, method, params, scope, isIso] of [
      ['ui/clear_ai_key', 'ui/clear_ai_key', { scope: 'default' }, 'default', false],
      ['ui/save_ai_config(clearApiKey)', 'ui/save_ai_config', { clearApiKey: true }, 'default', false],
      ['ui/clear_scope_chat_api_key', 'ui/clear_scope_chat_api_key', { scope: 'iso-inc' }, 'iso-inc', true],
    ]) {
      const hInc = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-inc',
          hybrid_mode_enabled: true,
          global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
          profiles: [
            isIso
              ? { id: 'p-inc', label: 'PInc', backend: 'cnb', repo: 'acme/pinc', branch: 'main', port: 18866, vaultMode: 'isolated', vaultScope: scope, aiOverride: { mode: 'isolated-custom', provider: 'deepseek', model: 'deepseek-chat' } }
              : { id: 'p-inc', label: 'PInc', backend: 'cnb', repo: 'acme/pinc', branch: 'main', port: 18866 },
          ],
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/clear_chat_api_key') {
            // Incomplete receipt: clearVerified=false / wrong minKeyGen!
            return { ok: true, result: { ok: true, scope, clearVerified: false, clearSeq: req.params.clearSeq, minKeyGen: 999 } };
          }
          if (req.method === 'vault/proxy_fetch') {
            return { ok: true, result: { ok: true, status: 200, body: JSON.stringify({ list: [], total: 0, has_more: false }) } };
          }
          return { ok: true, result: { ok: true } };
        },
        fetchHandler: async (req) => {
          if (String(req.url || '').startsWith('https://api.cnb.cool/workspace/list')) return { ok: true, status: 200, body: JSON.stringify({ list: [], total: 0, has_more: false }) };
          return { ok: true, status: 200, body: '{}' };
        },
      });
      const rInc = await rpcOf(hInc, method, params);
      assert.equal(rInc.ok, false, `[${label}] incomplete clear receipt MUST fail`);
      assert.equal(rInc.errorCode, 'VAULT_CLEAR_UNVERIFIED');
      const gateAfter = hInc.getKv().ai_key_push_gates[scope];
      assert.equal(gateAfter.blocked, true, `[${label}] gate MUST remain blocked`);
      assert.ok(gateAfter.pendingClear && gateAfter.pendingClear.clearSeq === gateAfter.clearSeq, `[${label}] pendingClear MUST remain persisted`);

      // Replay via new save when Worker STILL returns incomplete clear receipt -> MUST reject VAULT_CLEAR_UNVERIFIED, keep pendingClear & blocked=true!
      const replaySave = await rpcOf(
        hInc,
        isIso ? 'ui/set_scope_chat_api_key' : 'ui/save_ai_config',
        isIso
          ? { scope, provider: 'deepseek', apiKey: 'sk-replay-blocked' }
          : { global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' }, apiKey: 'sk-replay-blocked' },
      );
      assert.equal(replaySave.ok, false, `[${label}] replay with incomplete receipt MUST fail`);
      assert.equal(replaySave.errorCode, 'VAULT_CLEAR_UNVERIFIED');
      assert.equal(hInc.getKv().ai_key_push_gates[scope].blocked, true);
      assert.ok(hInc.getKv().ai_key_push_gates[scope].pendingClear, `[${label}] replay incomplete receipt MUST preserve pendingClear`);
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ============================================================================
// v0.5.11 Regression Suites (Final Seal: 7 P0 + 4 P1/P2)
// ============================================================================

test('v0.5.11 Group 1 (P0-1 + P0-7 + P1-A + P1-B filtered targeted): preListEligibleObs prevents stale-list finalization across normal & preference sync, ordinary hybrid staleRevokeIgnored unconditionally blocks mode write & AI push, missing business_id never expands targetSns or wipes clearedSns, and filtered:true targeted vs allInstances boundary', async () => {
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v511-g1-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // ---- 1a (P0-1 + v0.5.12 P2 + v0.5.13 P2-1 stateful mock gateway): Concurrent B creates & injects sn-Y and persists allInstances ob-after-list
  //     mid-list while A is listing. Round 1 stale list only sees sn-X -> revokes sn-X and MUST retain ob-after-list;
  //     Round 2 fresh list discovers sn-Y -> skips already-cleared sn-X, revokes sn-Y, and ONLY THEN settles ob-after-list!
  //     Mock gateway maintains real per-instance key state (hostKeySource, hostKeyGen, hostInjectSeq) and validates fenced request body! ----
  for (const [syncKind, rpcMethod, rpcParams] of [
    ['normal-sync', 'ui/sync_hybrid_and_ai', { profile: 'p-p01', syncMode: true, syncAi: false }],
    ['pref-sync', 'ui/update_preferences', { auto_overlay: false }],
  ]) {
    let listRound = 0;
    let yCreatedAndInjected = false;
    const instStates = {
      'sn-X': {
        hasKey: true,
        hostKeySource: 'scope:default',
        hostKeyGen: 1,
        hostInjectSeq: 1,
        modeBootId: 'b-p01-x',
        modeEpoch: 1,
        revokes: [],
      },
      'sn-Y': {
        hasKey: false,
        hostKeySource: '',
        hostKeyGen: 0,
        hostInjectSeq: 0,
        modeBootId: 'b-p01-y',
        modeEpoch: 1,
        revokes: [],
      },
    };
    let hP01 = null;
    hP01 = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-p01',
        hybrid_mode_enabled: true,
        auto_overlay: true,
        host_inject_seq: 1,
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {},
        profiles: [{ id: 'p-p01', label: 'P01', backend: 'cnb', repo: 'acme/p01', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          listRound += 1;
          // Round 1: Mid-list concurrent B creates & host-injects sn-Y (source=scope:default, gen=1, seq=2) and persists allInstances ob-after-list (gen=2)!
          if (listRound === 1) {
            yCreatedAndInjected = true;
            instStates['sn-Y'].hasKey = true;
            instStates['sn-Y'].hostKeySource = 'scope:default';
            instStates['sn-Y'].hostKeyGen = 1;
            instStates['sn-Y'].hostInjectSeq = 2;
            const liveKv = hP01.getKv();
            liveKv.host_inject_seq = 2;
            liveKv.pending_ai_revocations_seq = 2;
            liveKv.pending_ai_revocations = liveKv.pending_ai_revocations || {};
            liveKv.pending_ai_revocations['p-p01'] = {
              obligations: [
                {
                  id: 'ob-after-list',
                  gen: 2,
                  kind: 'key-clear',
                  scope: 'default',
                  allInstances: true,
                  targetSns: [],
                  clearedSns: [],
                  revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 1, maxSourceInjectSeq: 2 },
                  reason: 'concurrent-b-key-clear',
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                },
              ],
            };
            // A's stale Round 1 list response only contains sn-X (missing B's newly launched & injected sn-Y)!
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: [{ sn: 'sn-X', slug: 'acme/p01', branch: 'main', status: 'running', business_id: 'biz-x' }],
                total: 1,
                has_more: false,
              }),
            };
          }
          // Round 2: Fresh list now observes BOTH sn-X and sn-Y!
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [
                { sn: 'sn-X', slug: 'acme/p01', branch: 'main', status: 'running', business_id: 'biz-x' },
                { sn: 'sn-Y', slug: 'acme/p01', branch: 'main', status: 'running', business_id: 'biz-y' },
              ],
              total: 2,
              has_more: false,
            }),
          };
        }
        if (u.endsWith('/preferences') && m === 'POST') return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        const inst = u.includes('biz-y') ? instStates['sn-Y'] : instStates['sn-X'];
        if (u.endsWith('/runtime/mode') && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: inst.modeBootId, modeEpoch: inst.modeEpoch } }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') {
          const body = JSON.parse(String(req.body || '{}'));
          assert.equal(body.expectedBootId, inst.modeBootId, `[${syncKind}] POST /runtime/mode expectedBootId must match instance bootId`);
          assert.equal(body.expectedModeEpoch, inst.modeEpoch, `[${syncKind}] POST /runtime/mode expectedModeEpoch must match current epoch`);
          inst.modeEpoch += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: inst.modeBootId, modeEpoch: inst.modeEpoch } }) };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          const body = JSON.parse(String(req.body || '{}'));
          assert.equal(body.clearHostManaged, true, `[${syncKind}] Revocation payload MUST set clearHostManaged:true`);
          assert.equal(body.hostKeySource, 'scope:default', `[${syncKind}] Revocation payload MUST carry exact hostKeySource`);
          assert.equal(body.maxHostKeyGen, 1, `[${syncKind}] Revocation payload MUST carry exact maxHostKeyGen`);
          assert.equal(body.maxSourceInjectSeq, 2, `[${syncKind}] Revocation payload MUST carry exact maxSourceInjectSeq`);
          inst.revokes.push(body);
          const sourceMatches = inst.hasKey && body.hostKeySource === inst.hostKeySource;
          const genCovered = Number.isSafeInteger(body.maxHostKeyGen) && inst.hostKeyGen <= body.maxHostKeyGen;
          const seqCovered = Number.isSafeInteger(body.maxSourceInjectSeq) && inst.hostInjectSeq <= body.maxSourceInjectSeq;
          const shouldClear = Boolean(sourceMatches && genCovered && seqCovered);
          if (shouldClear) {
            inst.hasKey = false;
            inst.hostKeySource = '';
            inst.hostKeyGen = 0;
          }
          inst.modeEpoch += 1;
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              cleared: shouldClear,
              watermarkRecorded: true,
              modeBootId: inst.modeBootId,
              modeEpoch: inst.modeEpoch,
              runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: inst.modeBootId, modeEpoch: inst.modeEpoch },
              persistence: { mode: 'memory', persisted: false },
            }),
          };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const resP01Round1 = await rpcOf(hP01, rpcMethod, rpcParams);
    assert.equal(resP01Round1.ok, true, `[${syncKind}] Round 1 RPC should succeed`);
    assert.equal(yCreatedAndInjected, true);
    assert.equal(instStates['sn-X'].revokes.length, 1, `[${syncKind}] Round 1 revokes sn-X for the newly discovered obligation`);
    assert.equal(instStates['sn-X'].hasKey, false, `[${syncKind}] Round 1 MUST clear sn-X simulated key via fence match`);
    assert.equal(instStates['sn-Y'].revokes.length, 0, `[${syncKind}] Round 1 stale list did not yet observe sn-Y`);
    assert.equal(instStates['sn-Y'].hasKey, true, `[${syncKind}] sn-Y still holds host key after stale Round 1`);
    const obsAfterR1 = hP01.getKv().pending_ai_revocations['p-p01']?.obligations || [];
    assert.equal(obsAfterR1.length, 1, `[${syncKind}] Stale list MUST NEVER finalize/delete allInstances obligation created after list started!`);
    assert.equal(obsAfterR1[0].id, 'ob-after-list');
    assert.deepEqual(obsAfterR1[0].clearedSns, ['sn-X'], `[${syncKind}] Only sn-X enters clearedSns while obligation stays pending for sn-Y`);

    // Round 2: Fresh list observes [sn-X, sn-Y] -> skips already-cleared sn-X, revokes sn-Y, and finally removes ob-after-list!
    const resP01Round2 = await rpcOf(hP01, rpcMethod, syncKind === 'pref-sync' ? { auto_overlay: true } : rpcParams);
    assert.equal(resP01Round2.ok, true, `[${syncKind}] Round 2 RPC should succeed`);
    assert.equal(instStates['sn-X'].revokes.length, 1, `[${syncKind}] Round 2 MUST NOT re-revoke already-cleared sn-X`);
    assert.equal(instStates['sn-Y'].revokes.length, 1, `[${syncKind}] Round 2 MUST discover and revoke newly created/injected sn-Y`);
    assert.equal(instStates['sn-Y'].hasKey, false, `[${syncKind}] sn-Y simulated host key MUST be cleared in Round 2 via fence match`);
    assert.equal(instStates['sn-Y'].revokes[0].clearHostManaged, true);
    assert.equal(instStates['sn-Y'].revokes[0].hostKeySource, 'scope:default');
    assert.equal(instStates['sn-Y'].revokes[0].maxHostKeyGen, 1);
    assert.equal(instStates['sn-Y'].revokes[0].maxSourceInjectSeq, 2);
    assert.equal(hP01.getKv().pending_ai_revocations['p-p01'], undefined, `[${syncKind}] Obligation MUST finally settle only after Round 2 fresh list revokes sn-Y`);
  }

  // ---- 1b (P0-7): Ordinary hybrid ui/sync_hybrid_and_ai receiving cross-source staleRevokeIgnored
  //     (with valid runtimeMode & watermarkRecorded: true) MUST unconditionally block mode write & AI inject
  //     while STILL executing remaining valid obligations independently! ----
  {
    let modePosts = 0;
    let aiInjects = 0;
    const revokePayloads = [];
    const hP07 = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-p07',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-p07': {
            obligations: [
              {
                id: 'ob-stale-1',
                gen: 1,
                kind: 'key-clear',
                scope: 'default',
                allInstances: false,
                targetSns: ['sn-p07'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
                reason: 'cross-source-stale',
                createdAt: Date.now(),
              },
              {
                id: 'ob-valid-2',
                gen: 2,
                kind: 'key-clear',
                scope: 'iso-p07',
                allInstances: false,
                targetSns: ['sn-p07'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:iso-p07', maxHostKeyGen: 1, maxSourceInjectSeq: 3 },
                reason: 'valid-second-ob',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [
          {
            id: 'p-p07',
            label: 'P07',
            backend: 'cnb',
            repo: 'acme/p07',
            branch: 'main',
            port: 18866,
          },
        ],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') {
          return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
        }
        if (req.method === 'vault/push_chat_config') {
          aiInjects += 1;
          return { ok: true, result: { ok: true, injected: true } };
        }
        return { ok: true, result: {} };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-p07', slug: 'acme/p07', branch: 'main', status: 'running', business_id: 'biz-p07' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/viewer-ticket') && m === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.p07sig', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.p07sig' }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07', modeEpoch: 5 } }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') {
          modePosts += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07', modeEpoch: 6 } }) };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          const body = JSON.parse(String(req.body || '{}'));
          if (body.clearHostManaged === true) {
            revokePayloads.push(body);
            if (body.hostKeySource === 'scope:default') {
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  ok: true,
                  cleared: false,
                  staleRevokeIgnored: true,
                  reason: 'source-mismatch',
                  watermarkRecorded: true,
                  modeBootId: 'b-p07',
                  modeEpoch: 5,
                  runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07', modeEpoch: 5 },
                  persistence: { mode: 'memory', persisted: false },
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                ok: true,
                cleared: true,
                staleRevokeIgnored: false,
                watermarkRecorded: true,
                modeBootId: 'b-p07',
                modeEpoch: 6,
                runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07', modeEpoch: 6 },
                persistence: { mode: 'memory', persisted: false },
              }),
            };
          }
          aiInjects += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rP07 = await rpcOf(hP07, 'ui/sync_hybrid_and_ai', { profile: 'p-p07', syncMode: true, syncAi: true, forceAi: true });
    assert.equal(rP07.ok, true);
    assert.equal(revokePayloads.length, 2, 'Second valid obligation MUST still execute independently after first staleRevokeIgnored');
    assert.equal(hP07.getKv().pending_ai_revocations['p-p07'], undefined, 'Both targeted obligations settled individually');
    assert.equal(modePosts, 0, 'P0-7: ordinary hybrid sync MUST perform 0 POST /runtime/mode after staleRevokeIgnored');
    assert.equal(aiInjects, 0, 'P0-7: ordinary hybrid sync MUST perform 0 AI injections after staleRevokeIgnored');
    assert.equal(rP07.result.failedInstances.some((f) => f.code === 'MODE_EPOCH_DRIFT_DURING_REVOKE'), true);

    // Single staleRevokeIgnored obligation (no other pending) in hybrid sync -> ALSO 0 mode write, 0 AI inject!
    let singleModePosts = 0;
    let singleAiInjects = 0;
    const hP07Single = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-p07s',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-p07s': {
            obligations: [
              {
                id: 'ob-s1',
                gen: 1,
                kind: 'key-clear',
                scope: 'default',
                allInstances: false,
                targetSns: ['sn-p07s'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
                reason: 'cross-source-stale',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-p07s', label: 'P07S', backend: 'cnb', repo: 'acme/p07s', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') {
          return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
        }
        if (req.method === 'vault/push_chat_config') singleAiInjects += 1;
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-p07s', slug: 'acme/p07s', branch: 'main', status: 'running', business_id: 'biz-p07s' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/viewer-ticket') && m === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.p07ssig', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.p07ssig' }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07s', modeEpoch: 2 } }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') {
          singleModePosts += 1;
          return { ok: true, status: 200, body: '{}' };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          const body = JSON.parse(String(req.body || '{}'));
          if (body.clearHostManaged) {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: false, staleRevokeIgnored: true, reason: 'source-mismatch', watermarkRecorded: true, modeBootId: 'b-p07s', modeEpoch: 2, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07s', modeEpoch: 2 }, persistence: { mode: 'memory', persisted: false } }) };
          }
          singleAiInjects += 1;
          return { ok: true, status: 200, body: '{}' };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rP07s = await rpcOf(hP07Single, 'ui/sync_hybrid_and_ai', { profile: 'p-p07s', syncMode: true, syncAi: true, forceAi: true });
    assert.equal(rP07s.ok, true);
    assert.equal(singleModePosts, 0, 'Single staleRevokeIgnored MUST block mode write in ordinary hybrid sync');
    assert.equal(singleAiInjects, 0, 'Single staleRevokeIgnored MUST block AI inject in ordinary hybrid sync');

    // Positive non-stale control on the exact same harness (chat_key_status configured: true) ->
    // MUST genuinely execute 1 POST /runtime/mode AND 1 vault/push_chat_config!
    let ctrlModePosts = 0;
    let ctrlAiInjects = 0;
    const hP07Control = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-p07c',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-p07c': {
            obligations: [
              {
                id: 'ob-c1',
                gen: 1,
                kind: 'key-clear',
                scope: 'default',
                allInstances: false,
                targetSns: ['sn-p07c'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
                reason: 'normal-non-stale',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-p07c', label: 'P07C', backend: 'cnb', repo: 'acme/p07c', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') {
          return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
        }
        if (req.method === 'vault/push_chat_config') {
          ctrlAiInjects += 1;
          return { ok: true, result: { ok: true, injected: true } };
        }
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-p07c', slug: 'acme/p07c', branch: 'main', status: 'running', business_id: 'biz-p07c' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/viewer-ticket') && m === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.p07csig', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.p07csig' }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07c', modeEpoch: 2 } }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') {
          ctrlModePosts += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07c', modeEpoch: 4 } }) };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          const body = JSON.parse(String(req.body || '{}'));
          if (body.clearHostManaged) {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, staleRevokeIgnored: false, watermarkRecorded: true, modeBootId: 'b-p07c', modeEpoch: 3, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p07c', modeEpoch: 3 }, persistence: { mode: 'memory', persisted: false } }) };
          }
          return { ok: true, status: 200, body: '{}' };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rP07Ctrl = await rpcOf(hP07Control, 'ui/sync_hybrid_and_ai', { profile: 'p-p07c', syncMode: true, syncAi: true, forceAi: true });
    assert.equal(rP07Ctrl.ok, true);
    assert.equal(rP07Ctrl.result.ok, true);
    assert.equal(ctrlModePosts, 1, 'Non-stale positive control MUST execute 1 POST /runtime/mode');
    assert.equal(ctrlAiInjects, 1, 'Non-stale positive control MUST execute 1 vault/push_chat_config');
  }

  // ---- 1c (P1-A + v0.5.12 P2 assertions): CNB missing business_id on sn-B MUST NOT add unrelated sn-B into targeted targetSns=['sn-A']
  //     and MUST NOT erase sn-B from already-cleared clearedSns on another obligation! ----
  {
    let listCalls1a = 0;
    let snARevokeReqs1a = 0;
    let snBRevokeReqs1a = 0;
    const hP1a = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-p1a',
        hybrid_mode_enabled: true,
        global_ai: { enabled: false, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-p1a': {
            obligations: [
              {
                id: 'ob-targeted-a',
                gen: 1,
                kind: 'disable-seq',
                scope: 'default',
                allInstances: false,
                targetSns: ['sn-A'],
                clearedSns: [],
                revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
                reason: 'targeted-a',
                createdAt: Date.now(),
              },
              {
                id: 'ob-all-cleared-b',
                gen: 2,
                kind: 'disable-seq',
                scope: 'default',
                allInstances: true,
                targetSns: [],
                clearedSns: ['sn-B'],
                revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 2 },
                reason: 'all-b-already-cleared',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-p1a', label: 'P1A', backend: 'cnb', repo: 'acme/p1a', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') {
          return { ok: true, result: { ok: true, configured: false, pushable: false, exists: false, blocked: false } };
        }
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          listCalls1a += 1;
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [
                { sn: 'sn-A', slug: 'acme/p1a', branch: 'main', status: 'running', business_id: 'biz-a' },
                { sn: 'sn-B', slug: 'acme/p1a', branch: 'main', status: 'running', business_id: '' },
              ],
              total: 2,
              has_more: false,
            }),
          };
        }
        if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-1a', modeEpoch: 1 } }) };
        // sn-A fails 503 so both obligations remain in KV for strict inspection!
        if (u.includes('biz-a') && u.endsWith('/chat/config') && req.method === 'POST') {
          snARevokeReqs1a += 1;
          return { ok: false, status: 503, body: JSON.stringify({ ok: false, error: 'gw 503' }) };
        }
        if (u.includes('sn-B') && u.endsWith('/chat/config') && req.method === 'POST') {
          snBRevokeReqs1a += 1;
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    // Trigger repeat-disable sweep (calls revokeHostManagedChatOnRunningProfiles)
    const resP1a = await rpcOf(hP1a, 'ui/save_ai_config', { global_ai: { enabled: false } });
    assert.equal(resP1a.ok, true, 'P1-A repeat-disable RPC should return ok:true with revocation summary');
    assert.equal(listCalls1a, 1, 'P1-A MUST have queried workspace/list exactly once');
    assert.equal(snARevokeReqs1a, 2, 'P1-A MUST have issued 2 actual revocation requests against sn-A (for both applicable obligations)');
    assert.equal(snBRevokeReqs1a, 0, 'P1-A MUST issue 0 gateway requests to sn-B missing business_id');
    assert.equal(resP1a.result?.revocation?.failedRevocations?.length, 2, 'P1-A MUST report exact 2 failed revocations for sn-A only');
    const obs1a = hP1a.getKv().pending_ai_revocations['p-p1a']?.obligations || [];
    const obTargeted = obs1a.find((o) => o.id === 'ob-targeted-a');
    const obAll = obs1a.find((o) => o.id === 'ob-all-cleared-b');
    assert.deepEqual(obTargeted?.targetSns, ['sn-A'], 'P1-A: missing business_id on sn-B MUST NEVER add sn-B into targeted targetSns');
    assert.deepEqual(obAll?.clearedSns, ['sn-B'], 'P1-A: missing business_id on sn-B MUST NEVER erase sn-B from clearedSns');
  }

  // ---- 1d (P1-B): Under filtered: true (coverageComplete: false), targeted obligation settles ONLY when ALL targetSns
  //     individually receive real watermarkRecorded===true receipts, while allInstances obligation stays vetoed! ----
  {
    const hFilt = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-filt',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 3,
        pending_ai_revocations: {
          'p-filt': {
            obligations: [
              {
                id: 'ob-tgt-1',
                gen: 1,
                kind: 'disable-seq',
                scope: 'all',
                allInstances: false,
                targetSns: ['sn-A'],
                clearedSns: [],
                revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
                reason: 'tgt-single',
                createdAt: Date.now(),
              },
              {
                id: 'ob-tgt-2',
                gen: 2,
                kind: 'disable-seq',
                scope: 'all',
                allInstances: false,
                targetSns: ['sn-A', 'sn-B'],
                clearedSns: [],
                revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 2 },
                reason: 'tgt-pair',
                createdAt: Date.now(),
              },
              {
                id: 'ob-all-3',
                gen: 3,
                kind: 'disable-seq',
                scope: 'all',
                allInstances: true,
                targetSns: [],
                clearedSns: [],
                revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 3 },
                reason: 'all-inst',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-filt', label: 'PFilt', backend: 'cnb', repo: 'acme/pfilt', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [{ sn: 'sn-A', slug: 'acme/pfilt', branch: 'main', status: 'running', business_id: 'biz-a' }],
              total: 1,
              has_more: false,
              filtered: true,
            }),
          };
        }
        if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-f', modeEpoch: 1 } }) };
        if (u.endsWith('/chat/config') && req.method === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b-f', modeEpoch: 2, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-f', modeEpoch: 2 }, persistence: { mode: 'memory', persisted: false } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rFilt = await rpcOf(hFilt, 'ui/sync_hybrid_and_ai', { profile: 'p-filt', syncMode: false, syncAi: false });
    assert.equal(rFilt.ok, true);
    const remObs = hFilt.getKv().pending_ai_revocations['p-filt']?.obligations || [];
    assert.equal(remObs.some((o) => o.id === 'ob-tgt-1'), false, 'Targeted single-target obligation settles independently when sn-A returns watermarkRecorded=true');
    const pairOb = remObs.find((o) => o.id === 'ob-tgt-2');
    assert.ok(pairOb && pairOb.clearedSns.includes('sn-A'), 'Targeted multi-target obligation MUST remain until sn-B also receives real receipt');
    const allOb = remObs.find((o) => o.id === 'ob-all-3');
    assert.ok(allOb && allOb.clearedSns.includes('sn-A'), 'allInstances obligation MUST stay vetoed under filtered: true even after sn-A receipt');
  }
});

test('v0.5.11 Group 2 (P0-2 + P2 listing conflicts): GitHub conflicted Shutdown+Available and wrong-repository Shutdown abort opUp BEFORE devcontainer/create/start/revoke/bookkeeping/inject (with working create stubs), pre/post start detail ownership verification, and total===uniqueCount same-name diff-repo/diff-branch & reverse-order conflicts', async () => {
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v511-g2-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // ---- 2a (P0-2): Two required anti-examples with working create/start/devcontainer stubs ->
  //     0 start, 0 create, 0 devcontainer PUT, 0 revoke, 0 KV bookkeeping PUT, 0 AI inject! ----
  for (const [label, codespacesList, totalCount] of [
    [
      'shutdown-then-available-conflict',
      [
        { name: 'cs-dup-1', state: 'Shutdown', git_status: { ref: 'main' }, repository: { full_name: 'octo/p02' }, machine: { name: 'standardLinux32gb' } },
        { name: 'cs-dup-1', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/p02' }, machine: { name: 'standardLinux32gb' } },
      ],
      1,
    ],
    [
      'wrong-repo-shutdown',
      [
        { name: 'cs-foreign-1', state: 'Shutdown', git_status: { ref: 'main' }, repository: { full_name: 'other-org/foreign-repo' }, machine: { name: 'standardLinux32gb' } },
      ],
      1,
    ],
  ]) {
    let startCalls = 0;
    let createCalls = 0;
    let devcontainerPuts = 0;
    let revokeCalls = 0;
    let injectCalls = 0;
    let kvPuts = 0;
    const hP02 = createBrainHarness({
      kvInitial: {
        default_backend: 'github',
        defaultProfileId: 'p-p02',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-p02': {
            obligations: [
              { id: 'ob-p02', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'test', createdAt: Date.now() },
            ],
          },
        },
        profiles: [{ id: 'p-p02', label: 'P02', backend: 'github', repo: 'octo/p02', branch: 'main', resolution: '1920x1080', port: 18866 }],
      },
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') kvPuts += 1;
        return null;
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/push_chat_config') injectCalls += 1;
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.github.com/repos/octo/p02' && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
        }
        if (u.startsWith('https://api.github.com/repos/octo/p02/codespaces?')) {
          return { ok: true, status: 200, body: JSON.stringify({ total_count: totalCount, codespaces: codespacesList }) };
        }
        // Working devcontainer GET/PUT, start, and create stubs (MUST return success to prevent false passes!)
        if (u.includes('/contents/.devcontainer/devcontainer.json') && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ sha: 'sha-1', content: Buffer.from('{"containerEnv":{"CLOUDDIVE_RESOLUTION":"1280x800"}}').toString('base64') }) };
        }
        if (u.includes('/contents/.devcontainer/devcontainer.json') && m === 'PUT') {
          devcontainerPuts += 1;
          return { ok: true, status: 200, body: JSON.stringify({ content: { path: '.devcontainer/devcontainer.json' } }) };
        }
        if (u.includes('/codespaces/machines')) {
          return { ok: true, status: 200, body: JSON.stringify({ machines: [{ name: 'standardLinux32gb', cpus: 4 }] }) };
        }
        if (u.includes('/user/codespaces/') && u.endsWith('/start') && m === 'POST') {
          startCalls += 1;
          return { ok: true, status: 200, body: JSON.stringify({ name: 'cs-dup-1', state: 'Available', repository: { full_name: 'octo/p02' }, git_status: { ref: 'main' } }) };
        }
        if (u === 'https://api.github.com/repos/octo/p02/codespaces' && m === 'POST') {
          createCalls += 1;
          return { ok: true, status: 201, body: JSON.stringify({ name: 'cs-created-should-not-happen', web_url: 'https://github.com/cs' }) };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          const b = JSON.parse(String(req.body || '{}'));
          if (b.clearHostManaged) revokeCalls += 1;
          else injectCalls += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const upRes = await hP02.callTool('clouddive_up', { profile: 'p-p02', openViewer: false });
    assert.equal(upRes.resMsg.ok, false, `[${label}] opUp MUST abort fail-closed`);
    assert.equal(upRes.resMsg.errorCode, 'WORKSPACE_LIST_INTEGRITY_ERROR');
    assert.equal(startCalls, 0, `[${label}] MUST have 0 start calls`);
    assert.equal(createCalls, 0, `[${label}] MUST have 0 create calls`);
    assert.equal(devcontainerPuts, 0, `[${label}] MUST have 0 devcontainer PUTs`);
    assert.equal(revokeCalls, 0, `[${label}] MUST have 0 revoke calls`);
    assert.equal(kvPuts, 0, `[${label}] MUST have 0 KV bookkeeping PUTs`);
    assert.equal(injectCalls, 0, `[${label}] MUST have 0 AI inject calls`);
  }

  // ---- 2b (P0-2): Pre-start & post-start detail verification on verified offline Shutdown candidate ----
  for (const [stageLabel, preDetail, postDetail] of [
    [
      'pre-start-missing-repo',
      { name: 'cs-res', state: 'Shutdown', git_status: { ref: 'main' } }, // missing repository.full_name!
      null,
    ],
    [
      'pre-start-wrong-branch',
      { name: 'cs-res', state: 'Shutdown', repository: { full_name: 'octo/p02' }, git_status: { ref: 'other-branch' } },
      null,
    ],
    [
      'post-start-wrong-repo',
      { name: 'cs-res', state: 'Shutdown', repository: { full_name: 'octo/p02' }, git_status: { ref: 'main' } },
      { name: 'cs-res', state: 'Available', repository: { full_name: 'evil/hijacked' }, git_status: { ref: 'main' } },
    ],
  ]) {
    let startCalls = 0;
    let createCalls = 0;
    let devcontainerPuts = 0;
    let gatewayCalls = 0;
    let detailGets = 0;
    const hDet = createBrainHarness({
      kvInitial: {
        default_backend: 'github',
        defaultProfileId: 'p-det',
        profiles: [{ id: 'p-det', label: 'PDet', backend: 'github', repo: 'octo/p02', branch: 'main', resolution: '1920x1080', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.github.com/repos/octo/p02') return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
        if (u.startsWith('https://api.github.com/repos/octo/p02/codespaces?')) {
          return { ok: true, status: 200, body: JSON.stringify({ total_count: 1, codespaces: [{ name: 'cs-res', state: 'Shutdown', git_status: { ref: 'main' }, repository: { full_name: 'octo/p02' }, machine: { name: 'standardLinux32gb' } }] }) };
        }
        if (u.includes('/codespaces/machines')) return { ok: true, status: 200, body: JSON.stringify({ machines: [{ name: 'standardLinux32gb', cpus: 4 }] }) };
        if (u.includes('/contents/.devcontainer/devcontainer.json') && m === 'PUT') { devcontainerPuts += 1; return { ok: true, status: 200, body: '{}' }; }
        if (u === 'https://api.github.com/repos/octo/p02/codespaces' && m === 'POST') { createCalls += 1; return { ok: true, status: 201, body: JSON.stringify({ name: 'cs-bad-create' }) }; }
        if (u === 'https://api.github.com/user/codespaces/cs-res' && m === 'GET') {
          detailGets += 1;
          return { ok: true, status: 200, body: JSON.stringify(detailGets === 1 ? preDetail : postDetail) };
        }
        if (u === 'https://api.github.com/user/codespaces/cs-res/start' && m === 'POST') {
          startCalls += 1;
          return { ok: true, status: 200, body: '{}' };
        }
        if (u.includes('app.github.dev')) { gatewayCalls += 1; return { ok: true, status: 200, body: '{}' }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rDet = await hDet.callTool('clouddive_up', { profile: 'p-det', openViewer: false });
    assert.equal(rDet.resMsg.ok, false, `[${stageLabel}] MUST abort`);
    assert.equal(rDet.resMsg.errorCode, 'WORKSPACE_OWNERSHIP_MISMATCH');
    assert.equal(createCalls, 0);
    assert.equal(devcontainerPuts, 0);
    assert.equal(gatewayCalls, 0);
    if (stageLabel.startsWith('pre-start')) assert.equal(startCalls, 0, `[${stageLabel}] MUST abort BEFORE POST /start`);
    else assert.equal(startCalls, 1);
  }

  // ---- 2c (P2): total === uniqueCount same-name diff-repo/diff-branch & reverse-order conflicts (CNB & GitHub) ----
  const conflictVectors = [
    [
      'cnb-same-sn-diff-repo-fwd',
      'cnb',
      'acme/target',
      { list: [{ sn: 'sn-c', slug: 'acme/target', branch: 'main', status: 'running', business_id: 'b1' }, { sn: 'sn-c', slug: 'acme/other', branch: 'main', status: 'running', business_id: 'b2' }], total: 1, has_more: false },
    ],
    [
      'cnb-same-sn-diff-repo-rev',
      'cnb',
      'acme/target',
      { list: [{ sn: 'sn-c', slug: 'acme/other', branch: 'main', status: 'running', business_id: 'b2' }, { sn: 'sn-c', slug: 'acme/target', branch: 'main', status: 'running', business_id: 'b1' }], total: 1, has_more: false },
    ],
    [
      'cnb-same-sn-diff-branch-fwd',
      'cnb',
      'acme/target',
      { list: [{ sn: 'sn-c', slug: 'acme/target', branch: 'main', status: 'running', business_id: 'b1' }, { sn: 'sn-c', slug: 'acme/target', branch: 'dev', status: 'running', business_id: 'b1' }], total: 1, has_more: false },
    ],
    [
      'cnb-same-sn-diff-branch-rev',
      'cnb',
      'acme/target',
      { list: [{ sn: 'sn-c', slug: 'acme/target', branch: 'dev', status: 'running', business_id: 'b1' }, { sn: 'sn-c', slug: 'acme/target', branch: 'main', status: 'running', business_id: 'b1' }], total: 1, has_more: false },
    ],
    [
      'gh-same-name-status-rev',
      'github',
      'octo/target',
      { total_count: 1, codespaces: [{ name: 'cs-c', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/target' } }, { name: 'cs-c', state: 'Shutdown', git_status: { ref: 'main' }, repository: { full_name: 'octo/target' } }] },
    ],
    [
      'gh-same-name-diff-branch-rev',
      'github',
      'octo/target',
      { total_count: 1, codespaces: [{ name: 'cs-c', state: 'Available', git_status: { ref: 'dev' }, repository: { full_name: 'octo/target' } }, { name: 'cs-c', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/target' } }] },
    ],
    [
      'gh-same-name-diff-repo-fwd',
      'github',
      'octo/target',
      { total_count: 1, codespaces: [{ name: 'cs-c', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/target' } }, { name: 'cs-c', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/other' } }] },
    ],
    [
      'gh-same-name-diff-repo-rev',
      'github',
      'octo/target',
      { total_count: 1, codespaces: [{ name: 'cs-c', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/other' } }, { name: 'cs-c', state: 'Available', git_status: { ref: 'main' }, repository: { full_name: 'octo/target' } }] },
    ],
  ];
  for (const [label, backend, repo, payload] of conflictVectors) {
    let gwRevokes = 0;
    const hConf = createBrainHarness({
      kvInitial: {
        default_backend: backend,
        defaultProfileId: 'p-conf',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-conf': {
            obligations: [{ id: 'ob-c', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 't', createdAt: Date.now() }],
          },
        },
        profiles: [{ id: 'p-conf', label: 'PConf', backend, repo, branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list') || u.startsWith('https://api.github.com/repos/octo/target/codespaces')) {
          return { ok: true, status: 200, body: JSON.stringify(payload) };
        }
        if (u.endsWith('/chat/config') && req.method === 'POST') {
          gwRevokes += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cleared: true, watermarkRecorded: true, modeBootId: 'b', modeEpoch: 2 }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rConf = await rpcOf(hConf, 'ui/sync_hybrid_and_ai', { profile: 'p-conf', syncMode: false, syncAi: false });
    assert.equal(rConf.ok, true);
    assert.equal(rConf.result.ok, false, `[${label}] total===uniqueCount conflict MUST still veto coverageComplete`);
    assert.equal(rConf.result.failedInstances.some((f) => f.code === 'INCOMPLETE_STATUS_COVERAGE'), true, `[${label}] MUST fail specifically on INCOMPLETE_STATUS_COVERAGE (not total-underflow!)`);
    assert.equal(gwRevokes, 0, `[${label}] Conflicted instance MUST NOT be revoked`);
    assert.ok(hConf.getKv().pending_ai_revocations['p-conf'], `[${label}] Pending obligation MUST remain unsettled`);
  }
});

test('v0.5.11 Group 3 (P0-3 + P0-4 + P1-C real Worker + P2 cross-process cancel): 502/503 three-branch reconciliation & 202/400 quarantine, commit_kv_put refuses quarantined & missing dev/ino, reconcile_kv_quarantine refuses live non-quarantined & invalid PID, real stdio Worker zero-tombstone definite refusal vs timeout tombstone, and two independent Node child processes cross-process disk cancel', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v0511-g3-'));
  const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
  process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

  try {
    const rpcOf = (h, method, params) =>
      new Promise((resolve) => {
        const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
        const reqId = `v511-g3-${Date.now()}-${Math.random()}`;
        ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
        ch.postMessage({ type: 'rpc-call', reqId, method, params });
      });

    // ---- 3a (P0-3): 502/503 three branches + 202 & 400 quarantine ----
    // Branch 1: PUT returns 502 while GET /kv still has old rev r -> quarantine -> B rejected with 0 PUTs -> A delayed PUT lands -> reconcile recovers -> B succeeds!
    {
      const home3a1 = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v511-3a1-'));
      try {
        let kvStore = { _kvRev: 10, _kvWriteId: 'w-old-10', default_backend: 'cnb', auto_overlay: true, profiles: [] };
        let capturedPutA = null;
        let failPutA = true;
        let bPuts = 0;
        const mkH = (isA) =>
          createBrainHarness({
            strictKvLock: true,
            kvInitial: kvStore,
            kvFetchOverride: async (init) => {
              const m = String(init.method || 'GET').toUpperCase();
              if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(kvStore) };
              if (m === 'PUT') {
                if (isA && failPutA) {
                  failPutA = false;
                  capturedPutA = JSON.parse(String(init.body || '{}'));
                  return { ok: false, status: 502, json: async () => ({ error: 'bad gateway' }) };
                }
                if (!isA) bPuts += 1;
                kvStore = JSON.parse(String(init.body || '{}'));
                return { ok: true, status: 204, json: async () => ({}) };
              }
              return null;
            },
            nodeHandler: async (req) => {
              try {
                const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: home3a1 }, {}, { fromStdio: false });
                return { ok: true, result: r };
              } catch (err) {
                return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
              }
            },
          });
        const vmA = mkH(true);
        const vmB = mkH(false);
        const rA = await rpcOf(vmA, 'ui/update_preferences', { auto_overlay: false });
        assert.equal(rA.ok, false);
        assert.equal(rA.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN');
        assert.equal(capturedPutA._kvRev, 11);

        // Writer B MUST be rejected KV_LOCK_QUARANTINED_PUT_UNKNOWN with 0 PUTs
        const rB1 = await rpcOf(vmB, 'ui/update_preferences', { default_resolution: '1280x720' });
        assert.equal(rB1.ok, false);
        assert.equal(rB1.errorCode, 'KV_LOCK_QUARANTINED_PUT_UNKNOWN');
        assert.equal(bPuts, 0);

        // A's delayed PUT lands -> reconcile_kv_quarantine recovers -> B succeeds!
        kvStore = capturedPutA;
        const rec = await vaultMod.reconcileKvQuarantine({
          pluginHome: home3a1,
          lockId: rA.details.lockId,
          writeId: rA.details.writeId,
          observedRev: 11,
          observedWriteId: rA.details.writeId,
        });
        assert.equal(rec.reconciled, true);
        const rB2 = await rpcOf(vmB, 'ui/update_preferences', { default_resolution: '1280x720' });
        assert.equal(rB2.ok, true);
        assert.equal(kvStore.auto_overlay, false);
        assert.equal(kvStore.default_resolution, '1280x720');
      } finally {
        fs.rmSync(home3a1, { recursive: true, force: true });
      }
    }

    // Branch 2: PUT returns 503 AFTER server already committed (r+1, same writeId) -> GET /kv observes exact (nextRev, writeId) -> commits & releases lock!
    {
      const home3a2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v511-3a2-'));
      try {
        let kvStore = { _kvRev: 3, _kvWriteId: 'w-3', default_backend: 'cnb', auto_overlay: true, profiles: [] };
        let return503AfterApply = true;
        const h = createBrainHarness({
          strictKvLock: true,
          kvInitial: kvStore,
          kvFetchOverride: async (init) => {
            const m = String(init.method || 'GET').toUpperCase();
            if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(kvStore) };
            if (m === 'PUT') {
              kvStore = JSON.parse(String(init.body || '{}'));
              if (return503AfterApply) {
                return503AfterApply = false;
                return { ok: false, status: 503, json: async () => ({ error: '503 after commit' }) };
              }
              return { ok: true, status: 200, json: async () => ({}) };
            }
            return null;
          },
          nodeHandler: async (req) => {
            try {
              const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: home3a2 }, {}, { fromStdio: false });
              return { ok: true, result: r };
            } catch (err) {
              return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
            }
          },
        });
        const r1 = await rpcOf(h, 'ui/update_preferences', { auto_overlay: false });
        assert.equal(r1.ok, true, '503 where GET /kv observes exact (nextRev, same writeId) MUST commit & succeed');
        assert.equal((await vaultMod.inspectKvLock({ pluginHome: home3a2 })).locked, false, 'Lock MUST be cleanly released');
        const r2 = await rpcOf(h, 'ui/update_preferences', { default_resolution: '1440x900' });
        assert.equal(r2.ok, true);
        assert.equal(kvStore._kvRev, 5);
      } finally {
        fs.rmSync(home3a2, { recursive: true, force: true });
      }
    }

    // Branch 3: PUT returns 503 while GET /kv has (r+1, DIFFERENT writeId) OR (WRONG rev, SAME writeId) + also verify HTTP 202 and 400 quarantine!
    for (const [stLabel, putStatus, mutateMode] of [
      ['503-diff-writeId', 503, 'diff-writeId'],
      ['503-same-writeId-wrong-rev', 503, 'same-writeId-wrong-rev'],
      ['202-accepted-unknown', 202, 'none'],
      ['400-unknown', 400, 'none'],
    ]) {
      const homeSub = fs.mkdtempSync(path.join(os.tmpdir(), `cd-v511-${stLabel}-`));
      try {
        let kvStore = { _kvRev: 7, _kvWriteId: 'w-7', default_backend: 'cnb', auto_overlay: true, profiles: [] };
        const h = createBrainHarness({
          strictKvLock: true,
          kvInitial: kvStore,
          kvFetchOverride: async (init) => {
            const m = String(init.method || 'GET').toUpperCase();
            if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(kvStore) };
            if (m === 'PUT') {
              const sent = JSON.parse(String(init.body || '{}'));
              if (mutateMode === 'diff-writeId') {
                kvStore = { ...kvStore, _kvRev: 8, _kvWriteId: 'other-writer-id' };
              } else if (mutateMode === 'same-writeId-wrong-rev') {
                // Independent anti-example: SAME writeId paired with WRONG _kvRev (9 instead of expected 8) -> MUST STILL quarantine!
                kvStore = { ...kvStore, _kvRev: 9, _kvWriteId: sent._kvWriteId };
              }
              return { ok: putStatus === 202, status: putStatus, json: async () => ({}) };
            }
            return null;
          },
          nodeHandler: async (req) => {
            try {
              const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: homeSub }, {}, { fromStdio: false });
              return { ok: true, result: r };
            } catch (err) {
              return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
            }
          },
        });
        const r = await rpcOf(h, 'ui/update_preferences', { auto_overlay: false });
        assert.equal(r.ok, false, `[${stLabel}] MUST fail`);
        assert.equal(r.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN', `[${stLabel}] MUST quarantine with KV_WRITE_OUTCOME_UNKNOWN`);
        const insp = await vaultMod.inspectKvLock({ pluginHome: homeSub });
        assert.equal(insp.locked, true, `[${stLabel}] Lock MUST stay quarantined`);
        assert.equal(insp.quarantined, true);
        if (mutateMode === 'same-writeId-wrong-rev') {
          await assert.rejects(
            () => vaultMod.reconcileKvQuarantine({
              pluginHome: homeSub,
              lockId: r.details.lockId,
              writeId: r.details.writeId,
              observedRev: 9,
              observedWriteId: r.details.writeId,
            }),
            (err) => err?.code === 'KV_QUARANTINE_RECONCILE_MISMATCH',
            'Same writeId paired with wrong rev MUST also reject reconcileKvQuarantine and keep lock quarantined',
          );
          assert.equal((await vaultMod.inspectKvLock({ pluginHome: homeSub })).quarantined, true);
        }
      } finally {
        fs.rmSync(homeSub, { recursive: true, force: true });
      }
    }

    // ---- 3b (P0-4): commit_kv_put rejects quarantined lock (even with latest dev/ino & valid tuple) and rejects missing dev/ino;
    //     reconcile_kv_quarantine rejects live non-quarantined pendingPut (KV_LOCK_NOT_QUARANTINED) and rejects invalid/non-positive PIDs (KV_LOCK_CORRUPT)! ----
    {
      const home3b = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v511-3b-'));
      try {
        const lk = await vaultMod.acquireKvLock({ pluginHome: home3b, lockId: 'lk-p04', notAfter: Date.now() + 5000 });
        const beg = await vaultMod.beginKvPut({ pluginHome: home3b, lockId: 'lk-p04', writeId: 'wid-p04', expectedRev: 2, previousRev: 1, dev: lk.dev, ino: lk.ino });

        // Live PID non-quarantined in-flight pendingPut -> reconcile_kv_quarantine MUST reject KV_LOCK_NOT_QUARANTINED!
        await assert.rejects(
          () => vaultMod.reconcileKvQuarantine({ pluginHome: home3b, lockId: 'lk-p04', writeId: 'wid-p04', observedRev: 2, observedWriteId: 'wid-p04' }),
          (err) => err?.code === 'KV_LOCK_NOT_QUARANTINED',
          'reconcile_kv_quarantine MUST refuse active live-PID non-quarantined pendingPut',
        );
        // Omitting (dev, ino) on commitKvPut MUST reject INVALID_ARGUMENT!
        await assert.rejects(
          () => vaultMod.commitKvPut({ pluginHome: home3b, lockId: 'lk-p04', writeId: 'wid-p04', expectedRev: 2 }),
          (err) => err?.code === 'INVALID_ARGUMENT',
          'commitKvPut MUST require explicit (dev, ino)',
        );

        // Now quarantine the lock and obtain LATEST (dev, ino)
        const q = await vaultMod.quarantineKvPut({ pluginHome: home3b, lockId: 'lk-p04', writeId: 'wid-p04', expectedRev: 2, previousRev: 1, dev: beg.dev, ino: beg.ino, reason: '503' });
        await assert.rejects(
          () => vaultMod.commitKvPut({ pluginHome: home3b, lockId: 'lk-p04', writeId: 'wid-p04', expectedRev: 2, dev: q.dev, ino: q.ino }),
          (err) => err?.code === 'KV_COMMIT_FORBIDDEN_WHEN_QUARANTINED',
          'Ordinary commit_kv_put MUST reject quarantined lock even with latest (dev, ino) and matching (lockId, writeId, expectedRev)',
        );
        const inspAfterCommitReject = await vaultMod.inspectKvLock({ pluginHome: home3b });
        assert.equal(inspAfterCommitReject.quarantined, true, 'Lock MUST remain quarantined after rejected commit_kv_put');
        assert.equal(inspAfterCommitReject.pendingPut?.writeId, 'wid-p04');

        // Invalid/non-positive PIDs (0, -1, "123", null) on non-quarantined lock -> NEVER treated as dead PID!
        const lockFilePath = path.join(home3b, 'vaults', '.locks', '_kv.lock');
        for (const badPid of [0, -1, '123', null]) {
          fs.writeFileSync(
            lockFilePath,
            `${JSON.stringify({ scope: '_kv', lockId: 'lk-badpid', pid: badPid, acquiredAt: Date.now(), pendingPut: { writeId: 'wid-bp', expectedRev: 2, previousRev: 1, quarantined: false }, quarantined: false })}\n`,
            { mode: 0o600 },
          );
          await assert.rejects(
            () => vaultMod.reconcileKvQuarantine({ pluginHome: home3b, lockId: 'lk-badpid', writeId: 'wid-bp', observedRev: 2, observedWriteId: 'wid-bp' }),
            (err) => err?.code === 'KV_LOCK_CORRUPT',
            `Invalid pid=${String(badPid)} MUST reject with KV_LOCK_CORRUPT (never pass as dead PID)`,
          );
          await assert.rejects(
            () => vaultMod.acquireKvLock({ pluginHome: home3b, lockId: 'lk-other', notAfter: Date.now() + 2000, casSupported: true }),
            (err) => err?.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN',
            `Invalid pid=${String(badPid)} MUST be treated as corrupt/quarantined, never auto-reclaimed`,
          );
        }
      } finally {
        fs.rmSync(home3b, { recursive: true, force: true });
      }
    }

    // ---- 3c (P1-C): REAL stdio Node Worker verifies definite refusal writes ZERO cancel tombstones,
    //     while uncertain ETIMEDOUT STILL writes a disk cancel tombstone! ----
    {
      const home3c = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v511-3c-worker-'));
      const cleanWorkerEnv = { ...process.env, CLOUDDIVE_PLUGIN_HOME: home3c };
      delete cleanWorkerEnv.CINDY_GHOST_ID;
      delete cleanWorkerEnv.CLOUDDIVE_WORKER_NO_AUTOSTART;
      const workerChild = spawn(process.execPath, [path.join(PLUGIN_DIR, 'node', 'worker.cjs')], {
        env: cleanWorkerEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let rpcSeq = 0;
      const pendingRpc = new Map();
      let stdoutBuf = '';
      workerChild.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const waiter = pendingRpc.get(msg.id);
          if (waiter) {
            pendingRpc.delete(msg.id);
            waiter(msg);
          }
        }
      });
      const callRealWorker = (method, params) =>
        new Promise((resolve, reject) => {
          const id = ++rpcSeq;
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error(`Worker RPC timeout on ${method}`));
          }, 8000);
          pendingRpc.set(id, (msg) => {
            clearTimeout(timer);
            if (msg.error) {
              resolve({ ok: false, errorCode: msg.error?.data?.code || 'RPC_ERROR', message: msg.error.message });
            } else {
              resolve({ ok: true, result: msg.result });
            }
          });
          workerChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        // Seed quarantined lock on disk via vaultMod
        const lkSeed = await vaultMod.acquireKvLock({ pluginHome: home3c, lockId: 'lk-q-seed', notAfter: Date.now() + 5000 });
        const begSeed = await vaultMod.beginKvPut({ pluginHome: home3c, lockId: 'lk-q-seed', writeId: 'wid-q-seed', expectedRev: 2, previousRev: 1, dev: lkSeed.dev, ino: lkSeed.ino });
        await vaultMod.quarantineKvPut({ pluginHome: home3c, lockId: 'lk-q-seed', writeId: 'wid-q-seed', expectedRev: 2, previousRev: 1, dev: begSeed.dev, ino: begSeed.ino, reason: '503' });

        // Harness connected to REAL stdio Worker: definite refusal MUST leave 0 cancel files!
        let simulateAcquireTimeout = false;
        const hRealW = createBrainHarness({
          strictKvLock: true,
          kvInitial: { default_backend: 'cnb', auto_overlay: true, profiles: [] },
          nodeHandler: async (req) => {
            if (req.method === 'vault/acquire_kv_lock' && simulateAcquireTimeout) {
              const e = new Error('acquire RPC ETIMEDOUT');
              e.code = 'ETIMEDOUT';
              throw e;
            }
            return callRealWorker(req.method, req.params || {});
          },
        });
        const cancelDir3c = path.join(home3c, 'vaults', '.locks', '_kv_cancel');
        const rDefRefuse = await rpcOf(hRealW, 'ui/update_preferences', { auto_overlay: false });
        assert.equal(rDefRefuse.ok, false);
        assert.equal(rDefRefuse.errorCode, 'KV_LOCK_QUARANTINED_PUT_UNKNOWN');
        const cancelFilesAfterDefRefuse = fs.existsSync(cancelDir3c) ? fs.readdirSync(cancelDir3c) : [];
        assert.equal(cancelFilesAfterDefRefuse.length, 0, 'Real Worker structured lockNotAcquired:true refusal MUST write 0 cancel tombstone files');

        // Now simulate uncertain ETIMEDOUT on acquire -> main.js MUST call real Worker release_kv_lock(cancelPending:true) & persist 1 tombstone!
        simulateAcquireTimeout = true;
        const rTimeoutUnc = await rpcOf(hRealW, 'ui/update_preferences', { auto_overlay: false });
        assert.equal(rTimeoutUnc.ok, false);
        assert.equal(rTimeoutUnc.errorCode, 'KV_LOCK_FAILED');
        const cancelFilesAfterTimeout = fs.existsSync(cancelDir3c) ? fs.readdirSync(cancelDir3c) : [];
        assert.equal(cancelFilesAfterTimeout.length, 1, 'Uncertain ETIMEDOUT acquire MUST still persist disk cancel tombstone via real Worker');
      } finally {
        if (workerChild && workerChild.exitCode === null && workerChild.signalCode === null) {
          const exitP = new Promise((resolve) => {
            if (workerChild.exitCode !== null || workerChild.signalCode !== null) return resolve();
            workerChild.once('close', () => resolve());
            workerChild.once('exit', () => resolve());
          });
          try { workerChild.kill('SIGTERM'); } catch {}
          let tmr = null;
          try {
            const done = await Promise.race([
              exitP.then(() => true),
              new Promise((resolve) => { tmr = setTimeout(() => resolve(false), 1000); }),
            ]);
            if (!done && workerChild.exitCode === null && workerChild.signalCode === null) {
              try { workerChild.kill('SIGKILL'); } catch {}
              await exitP;
            }
          } finally {
            if (tmr) clearTimeout(tmr);
          }
        }
        fs.rmSync(home3c, { recursive: true, force: true });
      }
    }

    // ---- 3d (P2 + v0.5.13 P2-2 bounded child termination & reaping in finally): TWO independent Node child processes
    //     truly verifying cross-process disk cancel file effectiveness with deterministic READY_WAITING sync handshake! ----
    {
      const home3d = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-v511-3d-xproc-'));
      const vaultProvPath = path.join(PLUGIN_DIR, 'node', 'vault-provider.cjs');
      const targetLockId = 'xproc-cancel-lock-99';
      const targetNotAfter = Date.now() + 10_000;
      const readySignalFile = path.join(home3d, 'holder-ready');
      const contenderWaitingFile = path.join(home3d, 'contender-waiting');
      const releaseSignalFile = path.join(home3d, 'holder-release');
      const spawnedChildren = [];
      const terminateAndReapChild = async (child, graceMs = 1000) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        const exitPromise = new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once('close', () => resolve());
          child.once('exit', () => resolve());
        });
        try { child.kill('SIGTERM'); } catch {}
        let killTimer = null;
        try {
          const exitedGracefully = await Promise.race([
            exitPromise.then(() => true),
            new Promise((resolve) => {
              killTimer = setTimeout(() => resolve(false), graceMs);
            }),
          ]);
          if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch {}
            await exitPromise;
          }
        } finally {
          if (killTimer) clearTimeout(killTimer);
        }
      };
      try {
        // Child Process 1: acquires _kv.lock, signals ready, waits for release file, writes cross-process cancel for targetLockId, then releases lock!
        const holderScript = `
          const fs = require('node:fs');
          const vp = require(${JSON.stringify(vaultProvPath)});
          (async () => {
            const lk = await vp.acquireKvLock({ pluginHome: ${JSON.stringify(home3d)}, lockId: 'holder-lock-1', notAfter: Date.now() + 15000 });
            fs.writeFileSync(${JSON.stringify(readySignalFile)}, String(process.pid));
            while (!fs.existsSync(${JSON.stringify(releaseSignalFile)})) {
              await new Promise((r) => setTimeout(r, 20));
            }
            const c = await vp.releaseKvLock({ pluginHome: ${JSON.stringify(home3d)}, lockId: ${JSON.stringify(targetLockId)}, cancelPending: true, notAfter: ${targetNotAfter} });
            if (!c.cancelFileWritten) throw new Error('cancel file not written');
            const rel = await vp.releaseKvLock({ pluginHome: ${JSON.stringify(home3d)}, lockId: 'holder-lock-1', dev: lk.dev, ino: lk.ino, cancelPending: false });
            if (!rel.released) throw new Error('holder lock not released');
            process.stdout.write(JSON.stringify({ ok: true, holderPid: process.pid }));
          })().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
        `;
        // Child Process 2: completely separate OS process attempting acquireKvLock(targetLockId) while Child 1 holds lock ->
        // emits explicit READY_WAITING handshake upon entering retry-wait loop, then MUST detect Child 1's disk cancel file and exit with KV_LOCK_CANCELLED!
        const contenderScript = `
          const fs = require('node:fs');
          const vp = require(${JSON.stringify(vaultProvPath)});
          (async () => {
            let signalled = false;
            try {
              await vp.acquireKvLock({
                pluginHome: ${JSON.stringify(home3d)},
                lockId: ${JSON.stringify(targetLockId)},
                waitMs: 8000,
                notAfter: ${targetNotAfter},
                _testHooks: {
                  onRetryWait: () => {
                    if (!signalled) {
                      signalled = true;
                      fs.writeFileSync(${JSON.stringify(contenderWaitingFile)}, 'READY_WAITING');
                      process.stdout.write('READY_WAITING\\n');
                    }
                  },
                },
              });
              process.stdout.write(JSON.stringify({ ok: true, acquired: true, contenderPid: process.pid }) + '\\n');
            } catch (err) {
              process.stdout.write(JSON.stringify({ ok: false, code: err && err.code || 'ERR', contenderPid: process.pid }) + '\\n');
            }
          })();
        `;

        const p1 = spawn(process.execPath, ['-e', holderScript], { stdio: ['ignore', 'pipe', 'pipe'] });
        spawnedChildren.push(p1);
        let p1Out = '';
        let p1Err = '';
        p1.stdout.on('data', (d) => { p1Out += d.toString('utf8'); });
        p1.stderr.on('data', (d) => { p1Err += d.toString('utf8'); });

        // Wait until Child Process 1 holds _kv.lock
        const waitStart = Date.now();
        while (!fs.existsSync(readySignalFile) && Date.now() - waitStart < 5000) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(fs.existsSync(readySignalFile), `Child Process 1 must acquire lock (stderr=${p1Err})`);

        // Launch Child Process 2 (independent OS process!) to contend on _kv.lock
        const p2 = spawn(process.execPath, ['-e', contenderScript], { stdio: ['ignore', 'pipe', 'pipe'] });
        spawnedChildren.push(p2);
        let p2Out = '';
        let resolveReadyWaiting;
        const readyWaitingPromise = new Promise((resolve) => { resolveReadyWaiting = resolve; });
        p2.stdout.on('data', (d) => {
          p2Out += d.toString('utf8');
          if (p2Out.includes('READY_WAITING')) resolveReadyWaiting(true);
        });

        // Deterministic handshake: wait until Child Process 2 explicitly signals READY_WAITING from its retry-wait loop!
        const handshakeOk = await Promise.race([
          readyWaitingPromise,
          new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
        ]);
        assert.equal(handshakeOk, true, 'Child Process 2 MUST emit READY_WAITING from acquireKvLock retry-wait loop');
        assert.ok(fs.existsSync(contenderWaitingFile), 'Contender READY_WAITING file handshake must exist');

        // ONLY AFTER deterministic READY_WAITING handshake, trigger Child Process 1 to write disk cancel file & release lock!
        fs.writeFileSync(releaseSignalFile, 'go');

        const [code1, code2] = await Promise.all([
          new Promise((r) => p1.on('close', r)),
          new Promise((r) => p2.on('close', r)),
        ]);
        assert.equal(code1, 0, `Child Process 1 failed: ${p1Err}`);
        assert.equal(code2, 0);
        const res1 = JSON.parse(p1Out.trim());
        const p2JsonLine = p2Out.trim().split('\n').filter((l) => l.trim() && l.trim() !== 'READY_WAITING').pop();
        const res2 = JSON.parse(p2JsonLine);
        assert.notEqual(res1.holderPid, res2.contenderPid, 'Must be two distinct OS child processes');
        assert.equal(res2.ok, false);
        assert.equal(res2.code, 'KV_LOCK_CANCELLED', 'Child Process 2 MUST detect cross-process disk cancel file and exit with KV_LOCK_CANCELLED');
        assert.equal((await vaultMod.inspectKvLock({ pluginHome: home3d })).locked, false, 'Zero leftover _kv.lock after cross-process cancellation');
      } finally {
        for (const child of spawnedChildren) {
          await terminateAndReapChild(child, 1000);
        }
        fs.rmSync(home3d, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
    else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.5.11 Group 4 (P0-5 + P1-C duplicate-id conflict quarantine): gate.clearSeq="1"/gate.minKeyGen="2" with numeric pendingClear rejected across reservation/replay/clear-increment with 0 KV writes & 0 Worker calls & raw values preserved, and duplicate obligation ID (diff-gen & same-gen content conflict) quarantines ALL copies as fenceInvalid with full explicit recovery', async () => {
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v511-g4-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // ---- 4a (P0-5): Corrupt gate tuple (clearSeq="1", minKeyGen="2") paired with numeric pendingClear { clearSeq: 1, minKeyGen: 2 }
  //     MUST NOT be washed by Number() -> rejected PENDING_CLEAR_CORRUPT across save/replay AND clear increment with 0 KV PUTs, 0 Worker calls, raw values intact! ----
  for (const [opLabel, rpcMethod, rpcParams] of [
    ['save-reservation-and-replay', 'ui/save_ai_config', { global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' }, apiKey: 'sk-should-not-write-corrupt-gate' }],
    ['clear-via-clear_ai_key', 'ui/clear_ai_key', { scope: 'default' }],
    ['clear-via-save_ai_config', 'ui/save_ai_config', { clearApiKey: true }],
  ]) {
    let kvPuts = 0;
    let workerCalls = 0;
    const rawGate = {
      clearSeq: '1',
      minKeyGen: '2',
      nextIssuedKeyGen: 2,
      lastVerifiedKeyGen: 1,
      blocked: true,
      pendingClear: { clearSeq: 1, minKeyGen: 2 },
    };
    const hGate = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-g05',
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        ai_key_push_gates: { default: structuredClone(rawGate) },
        profiles: [],
      },
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') kvPuts += 1;
        return null;
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/clear_chat_api_key' || req.method === 'vault/set_chat_api_key') {
          workerCalls += 1;
        }
        return { ok: true, result: { ok: true } };
      },
    });
    const r = await rpcOf(hGate, rpcMethod, rpcParams);
    assert.equal(r.ok, false, `[${opLabel}] Corrupt string gate tuple MUST fail`);
    assert.equal(r.errorCode, 'PENDING_CLEAR_CORRUPT', `[${opLabel}] MUST reject with PENDING_CLEAR_CORRUPT`);
    assert.equal(kvPuts, 0, `[${opLabel}] MUST perform 0 PUT /kv writes`);
    assert.equal(workerCalls, 0, `[${opLabel}] MUST perform 0 Worker clear/set calls`);
    const persistedGate = hGate.getKv().ai_key_push_gates.default;
    assert.strictEqual(persistedGate.clearSeq, '1', `[${opLabel}] Raw clearSeq="1" MUST stay intact`);
    assert.strictEqual(persistedGate.minKeyGen, '2', `[${opLabel}] Raw minKeyGen="2" MUST stay intact`);
    assert.deepEqual(persistedGate.pendingClear, { clearSeq: 1, minKeyGen: 2 }, `[${opLabel}] Raw pendingClear MUST stay intact`);
  }

  // Also verify corrupt string lastVerifiedKeyGen / nextIssuedKeyGen are rejected without washing!
  for (const [badField, badVal] of [
    ['lastVerifiedKeyGen', '1'],
    ['nextIssuedKeyGen', '2'],
  ]) {
    let kvPuts = 0;
    let workerCalls = 0;
    const hExtra = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        ai_key_push_gates: { default: { clearSeq: 1, minKeyGen: 2, lastVerifiedKeyGen: 1, nextIssuedKeyGen: 2, [badField]: badVal, blocked: false, pendingClear: null } },
        profiles: [],
      },
      kvFetchOverride: async (init) => { if (init.method === 'PUT') kvPuts += 1; return null; },
      nodeHandler: async (req) => { if (req.method === 'vault/clear_chat_api_key' || req.method === 'vault/set_chat_api_key') workerCalls += 1; return { ok: true, result: { ok: true } }; },
    });
    const r = await rpcOf(hExtra, 'ui/clear_ai_key', { scope: 'default' });
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, 'PENDING_CLEAR_CORRUPT');
    assert.equal(kvPuts, 0);
    assert.equal(workerCalls, 0);
    assert.strictEqual(hExtra.getKv().ai_key_push_gates.default[badField], badVal);
  }

  // ---- 4b (P1-C): Duplicate obligation IDs (both different-gen AND same-gen content conflict) ->
  //     ALL conflicting copies quarantined as fenceInvalid: true (0 gateway revocations!),
  //     and explicit recovery covers ALL conflicting copies without findIndex mis-selection! ----
  // Case 1: same id, SAME gen, conflicting content -> 0 revokes, both quarantined, single recovery clears BOTH copies!
  {
    let gwCalls = 0;
    const hSameGen = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-dupsg',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-dupsg': {
            obligations: [
              { id: 'ob-conflict-sg', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'copy-a', createdAt: Date.now() },
              { id: 'ob-conflict-sg', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 9 }, reason: 'copy-b', createdAt: Date.now() },
            ],
          },
        },
        profiles: [{ id: 'p-dupsg', label: 'DupSG', backend: 'cnb', repo: 'acme/dupsg', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-sg', slug: 'acme/dupsg', branch: 'main', status: 'running', business_id: 'biz-sg' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/chat/config') && req.method === 'POST') { gwCalls += 1; return { ok: true, status: 200, body: '{}' }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rSyncSg = await rpcOf(hSameGen, 'ui/sync_hybrid_and_ai', { profile: 'p-dupsg', syncMode: false, syncAi: false });
    assert.equal(rSyncSg.ok, true);
    assert.equal(rSyncSg.result.ok, false);
    assert.equal(gwCalls, 0, 'Same-gen conflicting copies MUST ALL be quarantined as fenceInvalid (0 gateway revocations)');
    assert.equal(rSyncSg.result.failedInstances.filter((f) => f.code === 'REVOKE_FENCE_INVALID').length, 2, 'Both conflicting copies MUST report REVOKE_FENCE_INVALID');

    const recSg = await rpcOf(hSameGen, 'ui/recover_pending_revocation_obligation', {
      profile: 'p-dupsg',
      obligationId: 'ob-conflict-sg',
      gen: 1,
      acknowledgeInvalidFence: true,
    });
    assert.equal(recSg.ok, true);
    assert.equal(recSg.result.recoveredCount, 2, 'Explicit recovery MUST cover ALL conflicting copies sharing (id, gen)');
    assert.equal(recSg.result.remainingCount, 0);
    assert.equal(hSameGen.getKv().pending_ai_revocations['p-dupsg'], undefined);
  }

  // Case 2: same id, DIFFERENT gen -> 0 revokes, BOTH quarantined; recovering gen=1 leaves gen=2 STILL quarantined as fenceInvalid until explicitly recovered!
  {
    let gwCalls = 0;
    const hDiffGen = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-dupdg',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-dupdg': {
            obligations: [
              { id: 'ob-conflict-dg', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 'g1', createdAt: Date.now() },
              { id: 'ob-conflict-dg', gen: 2, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 5 }, reason: 'g2', createdAt: Date.now() },
            ],
          },
        },
        profiles: [{ id: 'p-dupdg', label: 'DupDG', backend: 'cnb', repo: 'acme/dupdg', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-dg', slug: 'acme/dupdg', branch: 'main', status: 'running', business_id: 'biz-dg' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/chat/config') && req.method === 'POST') { gwCalls += 1; return { ok: true, status: 200, body: '{}' }; }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rSyncDg1 = await rpcOf(hDiffGen, 'ui/sync_hybrid_and_ai', { profile: 'p-dupdg', syncMode: false, syncAi: false });
    assert.equal(rSyncDg1.result.ok, false);
    assert.equal(gwCalls, 0, 'Different-gen duplicate ID copies MUST ALL be quarantined (0 gateway revocations)');

    // Recover gen=1 -> gen=2 MUST stay persisted as fenceInvalid: true, revokeFence: null (still 0 revokes!)
    const recDg1 = await rpcOf(hDiffGen, 'ui/recover_pending_revocation_obligation', {
      profile: 'p-dupdg',
      obligationId: 'ob-conflict-dg',
      gen: 1,
      acknowledgeInvalidFence: true,
    });
    assert.equal(recDg1.ok, true);
    assert.equal(recDg1.result.remainingCount, 1);
    const remDg = hDiffGen.getKv().pending_ai_revocations['p-dupdg']?.obligations || [];
    assert.equal(remDg.length, 1);
    assert.equal(remDg[0].gen, 2);
    assert.equal(remDg[0].fenceInvalid, true, 'Remaining different-gen conflict copy MUST stay fenceInvalid: true');
    assert.equal(remDg[0].revokeFence, null);

    // Sync again -> still 0 gateway calls!
    const rSyncDg2 = await rpcOf(hDiffGen, 'ui/sync_hybrid_and_ai', { profile: 'p-dupdg', syncMode: false, syncAi: false });
    assert.equal(rSyncDg2.result.ok, false);
    assert.equal(gwCalls, 0);

    // Recover gen=2 -> cleanly clears profile!
    const recDg2 = await rpcOf(hDiffGen, 'ui/recover_pending_revocation_obligation', {
      profile: 'p-dupdg',
      obligationId: 'ob-conflict-dg',
      gen: 2,
      acknowledgeInvalidFence: true,
    });
    assert.equal(recDg2.ok, true);
    assert.equal(recDg2.result.remainingCount, 0);
    assert.equal(hDiffGen.getKv().pending_ai_revocations['p-dupdg'], undefined);
  }
});

// ===========================================================================
// v0.5.12 Final Seal Regression Suites (2 P0 + 4 P1/P2 + 5 Implementation Boundaries)
// ===========================================================================

test('v0.5.12 Group 1 (P0-2 GitHub opUp full-status integrity pre-check): missing git_status.ref (Shutdown & Available), filtered:true empty list, and mixed valid Available + anomalous entry ALL abort with 6 zero side effects; normal other-branch control cold-creates on main', async () => {
  // Cases (a)-(d): all configured with WORKING create/start/devcontainer/gateway stubs -> MUST abort WORKSPACE_LIST_INTEGRITY_ERROR with 6 zero side effects!
  const abortCases = [
    [
      '(a)-shutdown-missing-ref',
      {
        total_count: 1,
        codespaces: [
          { name: 'cs-shut-noref', state: 'Shutdown', repository: { full_name: 'octo/gh512' }, machine: { name: 'standardLinux32gb' } },
        ],
      },
    ],
    [
      '(b)-available-missing-ref',
      {
        total_count: 1,
        codespaces: [
          { name: 'cs-avail-noref', state: 'Available', repository: { full_name: 'octo/gh512' }, git_status: {}, machine: { name: 'standardLinux32gb' } },
        ],
      },
    ],
    [
      '(c)-filtered-true-empty',
      {
        filtered: true,
        total_count: 0,
        codespaces: [],
      },
    ],
    [
      '(d)-mixed-valid-available-plus-missing-ref',
      {
        total_count: 2,
        codespaces: [
          { name: 'cs-valid-main', state: 'Available', repository: { full_name: 'octo/gh512' }, git_status: { ref: 'main' }, machine: { name: 'standardLinux32gb' } },
          { name: 'cs-bad-noref', state: 'Shutdown', repository: { full_name: 'octo/gh512' }, machine: { name: 'standardLinux32gb' } },
        ],
      },
    ],
  ];

  for (const [label, listPayload] of abortCases) {
    let startCalls = 0;
    let createCalls = 0;
    let devcontainerPuts = 0;
    let revokeCalls = 0;
    let kvPuts = 0;
    let injectCalls = 0;
    const h = createBrainHarness({
      kvInitial: {
        default_backend: 'github',
        defaultProfileId: 'p-gh512',
        hybrid_mode_enabled: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-gh512': {
            obligations: [
              { id: 'ob-512', gen: 1, kind: 'disable-seq', scope: 'all', allInstances: true, targetSns: [], clearedSns: [], revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 }, reason: 't', createdAt: Date.now() },
            ],
          },
        },
        profiles: [{ id: 'p-gh512', label: 'GH512', backend: 'github', repo: 'octo/gh512', branch: 'main', resolution: '1920x1080', port: 18866 }],
      },
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') kvPuts += 1;
        return null;
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
        if (req.method === 'vault/push_chat_config') { injectCalls += 1; return { ok: true, result: { ok: true, injected: true } }; }
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.github.com/repos/octo/gh512' && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
        }
        if (u.startsWith('https://api.github.com/repos/octo/gh512/codespaces?')) {
          return { ok: true, status: 200, body: JSON.stringify(listPayload) };
        }
        if (u.includes('/codespaces/machines')) {
          return { ok: true, status: 200, body: JSON.stringify({ machines: [{ name: 'standardLinux32gb', cpus: 4 }] }) };
        }
        if (u.includes('/contents/.devcontainer/devcontainer.json') && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ sha: 'sha-512', content: Buffer.from('{"containerEnv":{"CLOUDDIVE_RESOLUTION":"1280x800"}}').toString('base64') }) };
        }
        if (u.includes('/contents/.devcontainer/devcontainer.json') && m === 'PUT') {
          devcontainerPuts += 1;
          return { ok: true, status: 200, body: JSON.stringify({ content: { path: '.devcontainer/devcontainer.json' } }) };
        }
        if (u.includes('/user/codespaces/') && u.endsWith('/start') && m === 'POST') {
          startCalls += 1;
          return { ok: true, status: 200, body: JSON.stringify({ name: 'cs-shut-noref', state: 'Available', repository: { full_name: 'octo/gh512' }, git_status: { ref: 'main' } }) };
        }
        if (u === 'https://api.github.com/repos/octo/gh512/codespaces' && m === 'POST') {
          createCalls += 1;
          return { ok: true, status: 201, body: JSON.stringify({ name: 'cs-created-should-not', web_url: 'https://github.com/cs' }) };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          const b = JSON.parse(String(req.body || '{}'));
          if (b.clearHostManaged) revokeCalls += 1;
          else injectCalls += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const upRes = await h.callTool('clouddive_up', { profile: 'p-gh512', openViewer: false });
    assert.equal(upRes.resMsg.ok, false, `[${label}] opUp MUST abort fail-closed`);
    assert.equal(upRes.resMsg.errorCode, 'WORKSPACE_LIST_INTEGRITY_ERROR', `[${label}] MUST return WORKSPACE_LIST_INTEGRITY_ERROR`);
    assert.equal(startCalls, 0, `[${label}] 0 start calls`);
    assert.equal(createCalls, 0, `[${label}] 0 create calls`);
    assert.equal(devcontainerPuts, 0, `[${label}] 0 devcontainer PUT calls`);
    assert.equal(revokeCalls, 0, `[${label}] 0 revoke calls`);
    assert.equal(kvPuts, 0, `[${label}] 0 KV bookkeeping PUT calls`);
    assert.equal(injectCalls, 0, `[${label}] 0 AI inject calls`);
  }

  // Case (e): Normal multi-branch control -> single valid item on 'other-branch' (no filter, no conflict) ->
  // MUST assert start === 0, create === 1, and created branch ref === 'main'!
  {
    let startCalls = 0;
    let createCalls = 0;
    let createdRef = '';
    const hCtrl = createBrainHarness({
      kvInitial: {
        default_backend: 'github',
        defaultProfileId: 'p-gh-mb',
        hybrid_mode_enabled: true,
        profiles: [{ id: 'p-gh-mb', label: 'GHMB', backend: 'github', repo: 'octo/gh512', branch: 'main', resolution: '1920x1080', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u === 'https://api.github.com/repos/octo/gh512' && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ private: true, default_branch: 'main' }) };
        }
        if (u.startsWith('https://api.github.com/repos/octo/gh512/codespaces?')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              total_count: 1,
              codespaces: [
                { name: 'cs-other-br', state: 'Shutdown', repository: { full_name: 'octo/gh512' }, git_status: { ref: 'other-branch' }, machine: { name: 'standardLinux32gb' } },
              ],
            }),
          };
        }
        if (u.includes('/codespaces/machines')) {
          return { ok: true, status: 200, body: JSON.stringify({ machines: [{ name: 'standardLinux32gb', cpus: 4 }] }) };
        }
        if (u.includes('/user/codespaces/') && u.endsWith('/start') && m === 'POST') {
          startCalls += 1;
          return { ok: true, status: 200, body: '{}' };
        }
        if (u === 'https://api.github.com/repos/octo/gh512/codespaces' && m === 'POST') {
          createCalls += 1;
          createdRef = JSON.parse(String(req.body || '{}')).ref || '';
          return { ok: true, status: 201, body: JSON.stringify({ name: 'cs-new-main', web_url: 'https://github.com/cs-new-main' }) };
        }
        if (u === 'https://api.github.com/user/codespaces/cs-new-main' && m === 'GET') {
          return { ok: true, status: 200, body: JSON.stringify({ name: 'cs-new-main', state: 'Available', repository: { full_name: 'octo/gh512' }, git_status: { ref: 'main' }, web_url: 'https://github.com/cs-new-main' }) };
        }
        if (u.includes('cs-new-main-18866.app.github.dev/health')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ready: true, chrome: true, viewer: true, runtime: true }) };
        }
        if (u.includes('cs-new-main-18866.app.github.dev/status')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, cpus: 4, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-mb', modeEpoch: 1 } }) };
        }
        if (u.includes('cs-new-main-18866.app.github.dev/runtime/mode')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-mb', modeEpoch: 1 } }) };
        }
        if (u.includes('cs-new-main-18866.app.github.dev/viewer-ticket') && m === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.mbsig', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.mbsig' }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rCtrl = await hCtrl.callTool('clouddive_up', { profile: 'p-gh-mb', openViewer: false });
    assert.equal(rCtrl.resMsg.ok, true, `(e) normal multi-branch control MUST succeed: ${rCtrl.resMsg.message || ''}`);
    assert.equal(startCalls, 0, '(e) MUST NOT resume other-branch Shutdown instance');
    assert.equal(createCalls, 1, '(e) MUST cold-create exactly 1 new Codespace');
    assert.equal(createdRef, 'main', '(e) Created Codespace branch MUST be target branch main');
  }
});

test('v0.5.12 Group 2 (P0-7 latch-first + per-obligation KV try/catch isolation): 409 conflict lets 2nd obligation revoke & settle independently while keeping 1st + 0 mode/inject; 503 quarantine still fires 2nd remote revoke, preserves quarantine & unsettled state, propagates settlementErrors across BOTH normal & preference sync, with 0 mode/inject', async () => {
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v512-g2-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // ---- Combination 1 (409): ob-1 stale source-mismatch -> PUT /kv returns 409 -> releases lock ->
  //     ob-2 STILL fires real remote revoke clearing active key AND settles independently in KV!
  //     ob-1 remains in KV, settlementErrors propagated, 0 POST /runtime/mode, 0 AI inject! ----
  for (const [syncKind, rpcMethod, rpcParams, failOnPutIndex] of [
    ['normal-sync', 'ui/sync_hybrid_and_ai', { profile: 'p-409', syncMode: true, syncAi: true, forceAi: true }, 1],
    ['pref-sync', 'ui/update_preferences', { hybrid_compact_bar: false }, 2],
  ]) {
    const home409 = fs.mkdtempSync(path.join(os.tmpdir(), `cd-v512-409-${syncKind}-`));
    try {
      let kvStore = {
        _kvRev: 5,
        _kvWriteId: 'w-init-5',
        default_backend: 'cnb',
        defaultProfileId: 'p-409',
        hybrid_mode_enabled: true,
        hybrid_compact_bar: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-409': {
            obligations: [
              {
                id: 'ob-stale-409',
                gen: 1,
                kind: 'key-clear',
                scope: 'default',
                allInstances: false,
                targetSns: ['sn-409'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
                reason: 'stale-first',
                createdAt: Date.now(),
              },
              {
                id: 'ob-active-409',
                gen: 2,
                kind: 'key-clear',
                scope: 'iso-active',
                allInstances: false,
                targetSns: ['sn-409'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:iso-active', maxHostKeyGen: 1, maxSourceInjectSeq: 3 },
                reason: 'active-second',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-409', label: 'P409', backend: 'cnb', repo: 'acme/p409', branch: 'main', port: 18866 }],
      };
      let putSeq = 0;
      let modePosts = 0;
      let aiInjects = 0;
      const instState = {
        hasKey: true,
        hostKeySource: 'scope:iso-active',
        hostKeyGen: 1,
        hostInjectSeq: 3,
        modeBootId: 'b-409',
        modeEpoch: 4,
      };
      const revokePayloads = [];

      const h = createBrainHarness({
        strictKvLock: true,
        kvInitial: kvStore,
        kvFetchOverride: async (init) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(kvStore) };
          if (m === 'PUT') {
            putSeq += 1;
            if (putSeq === failOnPutIndex) {
              return { ok: false, status: 409, json: async () => ({ error: 'cas conflict' }) };
            }
            kvStore = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 200, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/chat_key_status') {
            return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
          }
          if (req.method === 'vault/push_chat_config') {
            aiInjects += 1;
            return { ok: true, result: { ok: true, injected: true } };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: home409 }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-409', slug: 'acme/p409', branch: 'main', status: 'running', business_id: 'biz-409' }], total: 1, has_more: false }) };
          }
          if (u.endsWith('/viewer-ticket') && m === 'POST') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.s409', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.s409' }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'GET') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch } }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'POST') {
            modePosts += 1;
            return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
          }
          if (u.endsWith('/chat/config') && m === 'POST') {
            const body = JSON.parse(String(req.body || '{}'));
            assert.equal(body.clearHostManaged, true, `[${syncKind} 409] Must send clearHostManaged:true`);
            assert.equal(typeof body.hostKeySource, 'string', `[${syncKind} 409] Must send hostKeySource`);
            assert.equal(Number.isSafeInteger(body.maxHostKeyGen) && body.maxHostKeyGen >= 0, true, `[${syncKind} 409] Must send valid maxHostKeyGen`);
            assert.equal(Number.isSafeInteger(body.maxSourceInjectSeq) && body.maxSourceInjectSeq >= 0, true, `[${syncKind} 409] Must send valid maxSourceInjectSeq`);
            revokePayloads.push(body);
            if (instState.hasKey && body.hostKeySource !== instState.hostKeySource) {
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  ok: true,
                  cleared: false,
                  staleRevokeIgnored: true,
                  reason: 'source-mismatch',
                  watermarkRecorded: true,
                  modeBootId: instState.modeBootId,
                  modeEpoch: instState.modeEpoch,
                  runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch },
                  persistence: { mode: 'memory', persisted: false },
                }),
              };
            }
            const shouldClear = Boolean(
              instState.hasKey &&
                body.hostKeySource === instState.hostKeySource &&
                instState.hostKeyGen <= body.maxHostKeyGen &&
                instState.hostInjectSeq <= body.maxSourceInjectSeq,
            );
            if (shouldClear) {
              instState.hasKey = false;
              instState.hostKeySource = '';
              instState.hostKeyGen = 0;
            }
            instState.modeEpoch += 1;
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                ok: true,
                cleared: shouldClear,
                staleRevokeIgnored: false,
                watermarkRecorded: true,
                modeBootId: instState.modeBootId,
                modeEpoch: instState.modeEpoch,
                runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch },
                persistence: { mode: 'memory', persisted: false },
              }),
            };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

      const r = await rpcOf(h, rpcMethod, rpcParams);
      assert.equal(revokePayloads.length, 2, `[${syncKind} 409] 2nd valid obligation MUST still fire remote revoke after 1st 409`);
      assert.deepEqual(
        revokePayloads.map((b) => ({
          clearHostManaged: b.clearHostManaged,
          hostKeySource: b.hostKeySource,
          maxHostKeyGen: b.maxHostKeyGen,
          maxSourceInjectSeq: b.maxSourceInjectSeq,
        })),
        [
          { clearHostManaged: true, hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
          { clearHostManaged: true, hostKeySource: 'scope:iso-active', maxHostKeyGen: 1, maxSourceInjectSeq: 3 },
        ],
        `[${syncKind} 409] Both fenced revocation payloads must carry exact fence bounds`,
      );
      assert.equal(instState.hasKey, false, `[${syncKind} 409] 2nd obligation MUST genuinely clear active simulated key`);
      assert.equal(modePosts, 0, `[${syncKind} 409] 0 POST /runtime/mode`);
      assert.equal(aiInjects, 0, `[${syncKind} 409] 0 AI injections`);
      const remObs = kvStore.pending_ai_revocations?.['p-409']?.obligations || [];
      assert.equal(remObs.length, 1, `[${syncKind} 409] 2nd obligation settled independently while 1st stays in KV`);
      assert.equal(remObs[0].id, 'ob-stale-409', `[${syncKind} 409] 1st obligation MUST remain unsettled in KV`);
      assert.equal((await vaultMod.inspectKvLock({ pluginHome: home409 })).locked, false, `[${syncKind} 409] Lock released after 409 & 2nd settlement`);
      if (syncKind === 'normal-sync') {
        assert.equal(r.ok, true);
        assert.equal(r.result.ok, false);
        assert.ok(r.result.settlementErrors?.some((e) => e.code === 'KV_WRITE_CONFLICT' && e.obligationId === 'ob-stale-409'), '[normal-sync 409] Must propagate KV_WRITE_CONFLICT in settlementErrors');
      } else {
        assert.equal(r.ok, false);
        assert.equal(r.errorCode, 'KV_WRITE_CONFLICT');
        assert.ok(r.details?.settlementErrors?.some((e) => e.code === 'KV_WRITE_CONFLICT' && e.obligationId === 'ob-stale-409'), '[pref-sync 409] Must propagate KV_WRITE_CONFLICT in details.settlementErrors');
      }
    } finally {
      fs.rmSync(home409, { recursive: true, force: true });
    }
  }

  // ---- Combination 2 (503 quarantine): ob-1 stale source-mismatch -> PUT /kv returns 503 & GET /kv shows old rev ->
  //     quarantines _kv.lock -> ob-2 STILL fires real remote revoke clearing active key, KV stays quarantined & BOTH obligations
  //     remain unsettled, settlementErrors propagated across BOTH normal sync & preference sync, 0 mode write, 0 AI inject! ----
  for (const [syncKind, rpcMethod, rpcParams, failOnPutIndex] of [
    ['normal-sync', 'ui/sync_hybrid_and_ai', { profile: 'p-503', syncMode: true, syncAi: true, forceAi: true }, 1],
    ['pref-sync', 'ui/update_preferences', { hybrid_compact_bar: false }, 2],
  ]) {
    const home503 = fs.mkdtempSync(path.join(os.tmpdir(), `cd-v512-503-${syncKind}-`));
    try {
      let kvStore = {
        _kvRev: 8,
        _kvWriteId: 'w-init-8',
        default_backend: 'cnb',
        defaultProfileId: 'p-503',
        hybrid_mode_enabled: true,
        hybrid_compact_bar: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-503': {
            obligations: [
              {
                id: 'ob-stale-503',
                gen: 1,
                kind: 'key-clear',
                scope: 'default',
                allInstances: false,
                targetSns: ['sn-503'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
                reason: 'stale-first',
                createdAt: Date.now(),
              },
              {
                id: 'ob-active-503',
                gen: 2,
                kind: 'key-clear',
                scope: 'iso-active',
                allInstances: false,
                targetSns: ['sn-503'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:iso-active', maxHostKeyGen: 1, maxSourceInjectSeq: 3 },
                reason: 'active-second',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-503', label: 'P503', backend: 'cnb', repo: 'acme/p503', branch: 'main', port: 18866 }],
      };
      let putSeq = 0;
      let modePosts = 0;
      let aiInjects = 0;
      const instState = {
        hasKey: true,
        hostKeySource: 'scope:iso-active',
        hostKeyGen: 1,
        hostInjectSeq: 3,
        modeBootId: 'b-503',
        modeEpoch: 4,
      };
      const revokePayloads = [];

      const h = createBrainHarness({
        strictKvLock: true,
        kvInitial: kvStore,
        kvFetchOverride: async (init) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET') return { ok: true, status: 200, json: async () => structuredClone(kvStore) };
          if (m === 'PUT') {
            putSeq += 1;
            if (putSeq === failOnPutIndex) {
              // Return 503 WITHOUT advancing kvStore -> GET /kv observes old rev -> triggers quarantine!
              return { ok: false, status: 503, json: async () => ({ error: 'service unavailable' }) };
            }
            kvStore = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 200, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/chat_key_status') {
            return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
          }
          if (req.method === 'vault/push_chat_config') {
            aiInjects += 1;
            return { ok: true, result: { ok: true, injected: true } };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: home503 }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-503', slug: 'acme/p503', branch: 'main', status: 'running', business_id: 'biz-503' }], total: 1, has_more: false }) };
          }
          if (u.endsWith('/viewer-ticket') && m === 'POST') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.s503', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.s503' }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'GET') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch } }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'POST') {
            modePosts += 1;
            return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
          }
          if (u.endsWith('/chat/config') && m === 'POST') {
            const body = JSON.parse(String(req.body || '{}'));
            assert.equal(body.clearHostManaged, true, `[${syncKind} 503] Must send clearHostManaged:true`);
            assert.equal(typeof body.hostKeySource, 'string', `[${syncKind} 503] Must send hostKeySource`);
            assert.equal(Number.isSafeInteger(body.maxHostKeyGen) && body.maxHostKeyGen >= 0, true, `[${syncKind} 503] Must send valid maxHostKeyGen`);
            assert.equal(Number.isSafeInteger(body.maxSourceInjectSeq) && body.maxSourceInjectSeq >= 0, true, `[${syncKind} 503] Must send valid maxSourceInjectSeq`);
            revokePayloads.push(body);
            if (instState.hasKey && body.hostKeySource !== instState.hostKeySource) {
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  ok: true,
                  cleared: false,
                  staleRevokeIgnored: true,
                  reason: 'source-mismatch',
                  watermarkRecorded: true,
                  modeBootId: instState.modeBootId,
                  modeEpoch: instState.modeEpoch,
                  runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch },
                  persistence: { mode: 'memory', persisted: false },
                }),
              };
            }
            const shouldClear = Boolean(
              instState.hasKey &&
                body.hostKeySource === instState.hostKeySource &&
                instState.hostKeyGen <= body.maxHostKeyGen &&
                instState.hostInjectSeq <= body.maxSourceInjectSeq,
            );
            if (shouldClear) {
              instState.hasKey = false;
              instState.hostKeySource = '';
              instState.hostKeyGen = 0;
            }
            instState.modeEpoch += 1;
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                ok: true,
                cleared: shouldClear,
                staleRevokeIgnored: false,
                watermarkRecorded: true,
                modeBootId: instState.modeBootId,
                modeEpoch: instState.modeEpoch,
                runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch },
                persistence: { mode: 'memory', persisted: false },
              }),
            };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

      const r = await rpcOf(h, rpcMethod, rpcParams);
      assert.equal(revokePayloads.length, 2, `[${syncKind} 503] 2nd valid obligation MUST STILL fire remote revoke even after 1st triggers KV quarantine`);
      assert.deepEqual(
        revokePayloads.map((b) => ({
          clearHostManaged: b.clearHostManaged,
          hostKeySource: b.hostKeySource,
          maxHostKeyGen: b.maxHostKeyGen,
          maxSourceInjectSeq: b.maxSourceInjectSeq,
        })),
        [
          { clearHostManaged: true, hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
          { clearHostManaged: true, hostKeySource: 'scope:iso-active', maxHostKeyGen: 1, maxSourceInjectSeq: 3 },
        ],
        `[${syncKind} 503] Both fenced revocation payloads must carry exact fence bounds`,
      );
      assert.equal(instState.hasKey, false, `[${syncKind} 503] 2nd obligation MUST genuinely clear active simulated key remotely`);
      assert.equal(modePosts, 0, `[${syncKind} 503] 0 POST /runtime/mode`);
      assert.equal(aiInjects, 0, `[${syncKind} 503] 0 AI injections`);
      const insp = await vaultMod.inspectKvLock({ pluginHome: home503 });
      assert.equal(insp.locked, true, `[${syncKind} 503] KV lock MUST remain quarantined`);
      assert.equal(insp.quarantined, true, `[${syncKind} 503] KV lock quarantined flag MUST remain true`);
      const remObs = kvStore.pending_ai_revocations?.['p-503']?.obligations || [];
      assert.equal(remObs.length, 2, `[${syncKind} 503] Both obligations MUST remain unsettled in KV while quarantined`);
      const errs = syncKind === 'normal-sync' ? r.result?.settlementErrors : r.details?.settlementErrors;
      if (syncKind === 'normal-sync') {
        assert.equal(r.ok, true);
        assert.equal(r.result.ok, false);
      } else {
        assert.equal(r.ok, false);
        assert.equal(r.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN');
      }
      assert.ok(Array.isArray(errs) && errs.length >= 2, `[${syncKind} 503] settlementErrors MUST propagate both KV failures`);
      assert.ok(errs.some((e) => e.code === 'KV_WRITE_OUTCOME_UNKNOWN' && e.obligationId === 'ob-stale-503'), `[${syncKind} 503] Must report KV_WRITE_OUTCOME_UNKNOWN for ob-1`);
      assert.ok(errs.some((e) => e.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' && e.obligationId === 'ob-active-503'), `[${syncKind} 503] Must report KV_LOCK_QUARANTINED_PUT_UNKNOWN for ob-2`);
    } finally {
      fs.rmSync(home503, { recursive: true, force: true });
    }
  }
});

test('v0.5.12 Group 3 (P1-1 targeted deleted-B settlement & contract doc alignment): single-target B settles under complete list for BOTH (online A + deleted B) AND (only deleted B, running.length === 0) across normal & preference sync while respecting preListEligibleObs and vetoing filtered:true', async () => {
  // Verify LOCAL_VAULT_CONTRACT.md explicitly aligns all 3 equivalent targeted settlement credentials
  const contractDoc = fs.readFileSync(path.join(PLUGIN_DIR, 'docs', 'LOCAL_VAULT_CONTRACT.md'), 'utf8');
  assert.match(contractDoc, /three equivalent settlement credentials/i);
  assert.match(contractDoc, /watermarkRecorded === true/);
  assert.match(contractDoc, /HTTP `200`\/`204`/);
  assert.match(contractDoc, /`deleted`\/`removed`/);
  assert.match(contractDoc, /running\.length === 0/);

  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v512-g3-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  for (const [syncKind, rpcMethod, rpcParams] of [
    ['normal-sync', 'ui/sync_hybrid_and_ai', { profile: 'p-p11', syncMode: false, syncAi: false }],
    ['pref-sync', 'ui/update_preferences', { auto_overlay: false }],
  ]) {
    for (const [caseLabel, listItems, isFiltered, shouldSettle] of [
      [
        'online-A-plus-deleted-B-complete',
        [
          { sn: 'sn-A', slug: 'acme/p11', branch: 'main', status: 'running', business_id: 'biz-a' },
          { sn: 'sn-B', slug: 'acme/p11', branch: 'main', status: 'deleted', business_id: '' },
        ],
        false,
        true,
      ],
      [
        'only-deleted-B-no-online-A-complete',
        [
          { sn: 'sn-B', slug: 'acme/p11', branch: 'main', status: 'deleted', business_id: '' },
        ],
        false,
        true,
      ],
      [
        'online-A-plus-deleted-B-filtered',
        [
          { sn: 'sn-A', slug: 'acme/p11', branch: 'main', status: 'running', business_id: 'biz-a' },
          { sn: 'sn-B', slug: 'acme/p11', branch: 'main', status: 'deleted', business_id: '' },
        ],
        true,
        false,
      ],
      [
        'only-deleted-B-filtered',
        [
          { sn: 'sn-B', slug: 'acme/p11', branch: 'main', status: 'deleted', business_id: '' },
        ],
        true,
        false,
      ],
    ]) {
      let h = null;
      let injectedLateOb = false;
      h = createBrainHarness({
        kvInitial: {
          default_backend: 'cnb',
          defaultProfileId: 'p-p11',
          hybrid_mode_enabled: true,
          auto_overlay: true,
          pending_ai_revocations_seq: 1,
          pending_ai_revocations: {
            'p-p11': {
              obligations: [
                {
                  id: 'ob-tgt-b',
                  gen: 1,
                  kind: 'disable-seq',
                  scope: 'all',
                  allInstances: false,
                  targetSns: ['sn-B'],
                  clearedSns: [],
                  revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
                  reason: 'tgt-b',
                  createdAt: Date.now(),
                },
              ],
            },
          },
          profiles: [{ id: 'p-p11', label: 'P11', backend: 'cnb', repo: 'acme/p11', branch: 'main', port: 18866 }],
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            // For the running.length===0 complete case, ALSO inject a post-list obligation mid-list to prove preListEligibleObs still holds!
            if (caseLabel === 'only-deleted-B-no-online-A-complete' && !injectedLateOb) {
              injectedLateOb = true;
              const liveKv = h.getKv();
              liveKv.pending_ai_revocations_seq = 2;
              liveKv.pending_ai_revocations['p-p11'].obligations.push({
                id: 'ob-late-after-list',
                gen: 2,
                kind: 'disable-seq',
                scope: 'all',
                allInstances: false,
                targetSns: ['sn-B'],
                clearedSns: [],
                revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 2 },
                reason: 'late-mid-list',
                createdAt: Date.now(),
              });
            }
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                list: listItems,
                total: listItems.length,
                has_more: false,
                ...(isFiltered ? { filtered: true } : {}),
              }),
            };
          }
          if (u.endsWith('/preferences')) return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
          if (u.endsWith('/runtime/mode')) return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-p11', modeEpoch: 1 } }) };
          return { ok: true, status: 200, body: '{}' };
        },
      });
      const r = await rpcOf(h, rpcMethod, rpcParams);
      assert.equal(r.ok, true, `[${syncKind} ${caseLabel}] RPC should succeed`);
      const remObs = h.getKv().pending_ai_revocations['p-p11']?.obligations || [];
      if (shouldSettle) {
        assert.equal(remObs.some((o) => o.id === 'ob-tgt-b'), false, `[${syncKind} ${caseLabel}] Pre-list targeted ob-tgt-b MUST settle when sn-B is terminal deleted under coverageComplete:true`);
        if (caseLabel === 'only-deleted-B-no-online-A-complete') {
          assert.equal(remObs.some((o) => o.id === 'ob-late-after-list'), true, `[${syncKind} ${caseLabel}] Post-list ob-late-after-list MUST NOT be settled by stale list even when running.length===0`);
        }
      } else {
        assert.equal(remObs.some((o) => o.id === 'ob-tgt-b'), true, `[${syncKind} ${caseLabel}] filtered:true MUST veto settlement of targeted ob-tgt-b`);
      }
    }
  }
});

test('v0.5.12 Group 4 (P1-3 MAX_SAFE_INTEGER counter overflow protection): gate (clearSeq/minKeyGen/nextIssuedKeyGen), pending_ai_revocations_seq (normal & [object Object] migration), hybrid_intent_gen, _kvRev, and host_inject_seq all fail closed with COUNTER_OVERFLOW and 0 KV writes', async () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v512-g4-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1-7: RPC-level boundary tests verifying errorCode === 'COUNTER_OVERFLOW' and 0 PUT /kv writes!
  const overflowCases = [
    [
      'gate-clearSeq-overflow',
      {
        default_backend: 'cnb',
        ai_key_push_gates: { default: { clearSeq: MAX, minKeyGen: 1, nextIssuedKeyGen: 1, lastVerifiedKeyGen: 1, blocked: false, pendingClear: null } },
        profiles: [],
      },
      'ui/clear_ai_key',
      { scope: 'default' },
    ],
    [
      'gate-minKeyGen-overflow',
      {
        default_backend: 'cnb',
        ai_key_push_gates: { default: { clearSeq: 1, minKeyGen: MAX, nextIssuedKeyGen: MAX, lastVerifiedKeyGen: 1, blocked: false, pendingClear: null } },
        profiles: [],
      },
      'ui/clear_ai_key',
      { scope: 'default' },
    ],
    [
      'gate-nextIssuedKeyGen-overflow',
      {
        default_backend: 'cnb',
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        ai_key_push_gates: { default: { clearSeq: 1, minKeyGen: 1, nextIssuedKeyGen: MAX, lastVerifiedKeyGen: 1, blocked: false, pendingClear: null } },
        profiles: [],
      },
      'ui/save_ai_config',
      { global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat' }, apiKey: 'sk-overflow-test' },
    ],
    [
      'obligation-seq-normal-overflow',
      {
        default_backend: 'cnb',
        hybrid_mode_enabled: true,
        pending_ai_revocations_seq: MAX,
        pending_ai_revocations: {},
        profiles: [{ id: 'p-ovf', label: 'Ovf', backend: 'cnb', repo: 'acme/ovf', branch: 'main', port: 18866 }],
      },
      'ui/update_preferences',
      { hybrid_mode_enabled: false },
    ],
    [
      'obligation-seq-legacy-object-key-overflow',
      {
        default_backend: 'cnb',
        pending_ai_revocations_seq: MAX,
        pending_ai_revocations: { '[object Object]': { scope: 'all', reason: 'legacy-bad' } },
        profiles: [{ id: 'p-ovf-leg', label: 'OvfLeg', backend: 'cnb', repo: 'acme/ovf', branch: 'main', port: 18866 }],
      },
      'ui/update_preferences',
      { auto_overlay: false },
    ],
    [
      'hybrid-intent-gen-overflow',
      {
        default_backend: 'cnb',
        hybrid_mode_enabled: true,
        hybrid_intent_gen: MAX,
        profiles: [],
      },
      'ui/update_preferences',
      { hybrid_mode_enabled: false },
    ],
    [
      'kv-rev-overflow',
      {
        _kvRev: MAX,
        default_backend: 'cnb',
        auto_overlay: true,
        profiles: [],
      },
      'ui/update_preferences',
      { auto_overlay: false },
    ],
  ];

  for (const [label, kvInitial, method, params] of overflowCases) {
    let kvPuts = 0;
    let workerKeyOps = 0;
    const h = createBrainHarness({
      kvInitial,
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') kvPuts += 1;
        return null;
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/clear_chat_api_key' || req.method === 'vault/set_chat_api_key') {
          workerKeyOps += 1;
        }
        return { ok: true, result: { ok: true } };
      },
    });
    const r = await rpcOf(h, method, params);
    assert.equal(r.ok, false, `[${label}] MUST reject at MAX_SAFE_INTEGER`);
    assert.equal(r.errorCode, 'COUNTER_OVERFLOW', `[${label}] MUST reject with COUNTER_OVERFLOW`);
    assert.equal(kvPuts, 0, `[${label}] MUST perform 0 PUT /kv writes`);
    assert.equal(workerKeyOps, 0, `[${label}] MUST perform 0 Worker clear/set calls`);
  }

  // 8: host_inject_seq at MAX_SAFE_INTEGER during AI injection -> rejects COUNTER_OVERFLOW with 0 KV writes & 0 push_chat_config!
  {
    let kvPuts = 0;
    let pushCalls = 0;
    const hInj = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-hinj',
        hybrid_mode_enabled: true,
        host_inject_seq: MAX,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        profiles: [{ id: 'p-hinj', label: 'HInj', backend: 'cnb', repo: 'acme/hinj', branch: 'main', port: 18866 }],
      },
      kvFetchOverride: async (init) => {
        if (init.method === 'PUT') kvPuts += 1;
        return null;
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
        if (req.method === 'vault/push_chat_config') { pushCalls += 1; return { ok: true, result: { ok: true, injected: true } }; }
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-hinj', slug: 'acme/hinj', branch: 'main', status: 'running', business_id: 'biz-hinj' }], total: 1, has_more: false }) };
        }
        if (u.endsWith('/viewer-ticket') && m === 'POST') {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.hinj', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.hinj' }) };
        }
        if (u.endsWith('/runtime/mode')) {
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: 'b-hinj', modeEpoch: 1 } }) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rInj = await rpcOf(hInj, 'ui/sync_hybrid_and_ai', { profile: 'p-hinj', syncMode: false, syncAi: true, forceAi: true });
    assert.equal(rInj.ok, true);
    assert.equal(rInj.result.ok, false);
    assert.equal(rInj.result.failedInstances.some((f) => (f.errorCode || f.code) === 'COUNTER_OVERFLOW'), true, 'host_inject_seq overflow MUST report COUNTER_OVERFLOW');
    assert.equal(kvPuts, 0, 'host_inject_seq overflow MUST perform 0 PUT /kv writes');
    assert.equal(pushCalls, 0, 'host_inject_seq overflow MUST perform 0 vault/push_chat_config calls');
  }
});

// ============================================================================
// v0.5.13 Final Seal Regression Suites (Unique P0 + P1-1 + P1-2)
// ============================================================================

test('v0.5.13 Group 1 (Unique P0 baseline reuse + unconditional +1 continuity across normal sync & preference sync): positive E->E+1->E+2 control writes mode/injects with 1 GET /runtime/mode; anti-examples (a) first jump E->E+2, (b) inter-revoke jump E+1->E+3, (c) boot change boot-A->boot-B (epoch 5 & epoch 1), and (d) missing baseline (missing modeBootId & missing modeEpoch) ALL perform 0 mode write, 0 AI inject, 1 GET /runtime/mode, and still execute & settle all valid fenced revocations independently', async () => {
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v513-g1-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  const makeEntryCases = () => [
    ['normal-sync', 'ui/sync_hybrid_and_ai', { profile: 'p-v513-p0', syncMode: true, syncAi: true, forceAi: true }],
    ['pref-sync', 'ui/update_preferences', { hybrid_compact_bar: false }],
  ];

  const makeTwoObligations = () => ({
    'p-v513-p0': {
      obligations: [
        {
          id: 'ob-v513-1',
          gen: 1,
          kind: 'key-clear',
          scope: 'default',
          allInstances: false,
          targetSns: ['sn-v513'],
          clearedSns: [],
          revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 3 },
          reason: 'clear-1',
          createdAt: Date.now(),
        },
        {
          id: 'ob-v513-2',
          gen: 2,
          kind: 'key-clear',
          scope: 'iso-second',
          allInstances: false,
          targetSns: ['sn-v513'],
          clearedSns: [],
          revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:iso-second', maxHostKeyGen: 1, maxSourceInjectSeq: 4 },
          reason: 'clear-2',
          createdAt: Date.now(),
        },
      ],
    },
  });

  const runScenario = async ({
    scenarioLabel,
    syncKind,
    rpcMethod,
    rpcParams,
    getModeResponse,
    revokeResponses,
  }) => {
    let getModeCalls = 0;
    const modePostBodies = [];
    let aiInjects = 0;
    const revokeBodies = [];
    let revokeIdx = 0;

    const h = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-v513-p0',
        hybrid_mode_enabled: true,
        hybrid_compact_bar: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: makeTwoObligations(),
        profiles: [{ id: 'p-v513-p0', label: 'V513P0', backend: 'cnb', repo: 'acme/v513p0', branch: 'main', port: 18866 }],
      },
      nodeHandler: async (req) => {
        if (req.method === 'vault/chat_key_status') {
          return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
        }
        if (req.method === 'vault/push_chat_config') {
          aiInjects += 1;
          return { ok: true, result: { ok: true, injected: true } };
        }
        return { ok: true, result: { ok: true } };
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        const m = String(req.method || 'GET').toUpperCase();
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [{ sn: 'sn-v513', slug: 'acme/v513p0', branch: 'main', status: 'running', business_id: 'biz-v513' }],
              total: 1,
              has_more: false,
            }),
          };
        }
        if (u.endsWith('/viewer-ticket') && m === 'POST') {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.v513sig', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.v513sig' }),
          };
        }
        if (u.endsWith('/runtime/mode') && m === 'GET') {
          getModeCalls += 1;
          return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: getModeResponse }) };
        }
        if (u.endsWith('/runtime/mode') && m === 'POST') {
          const body = JSON.parse(String(req.body || '{}'));
          modePostBodies.push(body);
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              runtimeMode: {
                hostMode: body.hostMode || 'hybrid',
                chatPersistPolicy: body.chatPersistPolicy || 'memory-only',
                scopedHostKeyFence: true,
                monotonicRevokeWatermarks: true,
                modeBootId: body.expectedBootId,
                modeEpoch: Number(body.expectedModeEpoch) + 1,
              },
            }),
          };
        }
        if (u.endsWith('/chat/config') && m === 'POST') {
          const body = JSON.parse(String(req.body || '{}'));
          assert.equal(body.clearHostManaged, true, `[${scenarioLabel} ${syncKind}] Must send fenced clearHostManaged:true`);
          revokeBodies.push(body);
          const respSpec = revokeResponses[revokeIdx] || revokeResponses[revokeResponses.length - 1];
          revokeIdx += 1;
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              ok: true,
              cleared: respSpec.cleared,
              staleRevokeIgnored: false,
              watermarkRecorded: true,
              modeBootId: respSpec.modeBootId,
              modeEpoch: respSpec.modeEpoch,
              runtimeMode: {
                hostMode: 'hybrid',
                chatPersistPolicy: 'memory-only',
                scopedHostKeyFence: true,
                monotonicRevokeWatermarks: true,
                modeBootId: respSpec.modeBootId,
                modeEpoch: respSpec.modeEpoch,
              },
              persistence: { mode: 'memory', persisted: false },
            }),
          };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });

    const r = await rpcOf(h, rpcMethod, rpcParams);
    return { h, r, getModeCalls, modePostBodies, aiInjects, revokeBodies };
  };

  // Positive control: continuous E(4) -> E+1(5, cleared:true) -> E+2(6, effective no-op cleared:false) -> writes mode & injects AI!
  for (const [syncKind, rpcMethod, rpcParams] of makeEntryCases()) {
    const out = await runScenario({
      scenarioLabel: 'positive-continuous-4-5-6',
      syncKind,
      rpcMethod,
      rpcParams,
      getModeResponse: {
        hostMode: 'hybrid',
        chatPersistPolicy: 'memory-only',
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeBootId: 'boot-A',
        modeEpoch: 4,
      },
      revokeResponses: [
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 5 },
        { cleared: false, modeBootId: 'boot-A', modeEpoch: 6 },
      ],
    });
    assert.equal(out.r.ok, true, `[positive ${syncKind}] RPC should succeed`);
    assert.equal(out.getModeCalls, 1, `[positive ${syncKind}] MUST reuse single GET /runtime/mode for baseline & capability pre-check`);
    assert.equal(out.revokeBodies.length, 2, `[positive ${syncKind}] Both obligations revoked`);
    assert.equal(out.h.getKv().pending_ai_revocations['p-v513-p0'], undefined, `[positive ${syncKind}] Both obligations settled`);
    assert.equal(out.modePostBodies.length, 1, `[positive ${syncKind}] Continuous E->E+1->E+2 MUST permit POST /runtime/mode`);
    assert.equal(out.modePostBodies[0].expectedBootId, 'boot-A');
    assert.equal(out.modePostBodies[0].expectedModeEpoch, 6);
    if (syncKind === 'normal-sync') {
      assert.equal(out.r.result.ok, true);
      assert.equal(out.aiInjects, 1, '[positive normal-sync] Continuous E->E+1->E+2 MUST permit AI injection');
    } else {
      assert.equal(out.r.result.failedInstances.length, 0);
      assert.equal(out.aiInjects, 0);
    }
  }

  // Anti-examples (a), (b), (c-5), (c-1), (d-no-bootId), (d-no-epoch) across BOTH normal sync & preference sync!
  const antiCases = [
    [
      'a-first-jump-E-to-E+2',
      {
        hostMode: 'hybrid',
        chatPersistPolicy: 'memory-only',
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeBootId: 'boot-A',
        modeEpoch: 4,
      },
      [
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 6 }, // Viewer DELETE bumped 4->5, revoke returned 6!
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 7 },
      ],
      'MODE_EPOCH_DRIFT_DURING_REVOKE',
    ],
    [
      'b-inter-revoke-jump-E+1-to-E+3',
      {
        hostMode: 'hybrid',
        chatPersistPolicy: 'memory-only',
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeBootId: 'boot-A',
        modeEpoch: 4,
      },
      [
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 5 }, // 1st valid +1
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 7 }, // external drift 5->6, 2nd revoke returned 7!
      ],
      'MODE_EPOCH_DRIFT_DURING_REVOKE',
    ],
    [
      'c-boot-change-same-step-5',
      {
        hostMode: 'hybrid',
        chatPersistPolicy: 'memory-only',
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeBootId: 'boot-A',
        modeEpoch: 4,
      },
      [
        { cleared: true, modeBootId: 'boot-B', modeEpoch: 5 },
        { cleared: true, modeBootId: 'boot-B', modeEpoch: 6 },
      ],
      'MODE_EPOCH_DRIFT_DURING_REVOKE',
    ],
    [
      'c-boot-change-reset-epoch-1',
      {
        hostMode: 'hybrid',
        chatPersistPolicy: 'memory-only',
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeBootId: 'boot-A',
        modeEpoch: 4,
      },
      [
        { cleared: true, modeBootId: 'boot-B', modeEpoch: 1 },
        { cleared: true, modeBootId: 'boot-B', modeEpoch: 2 },
      ],
      'MODE_EPOCH_DRIFT_DURING_REVOKE',
    ],
    [
      'd-missing-baseline-no-modeBootId',
      {
        hostMode: 'hybrid',
        chatPersistPolicy: 'memory-only',
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeEpoch: 4,
      },
      [
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 5 },
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 6 },
      ],
      'BASELINE_MODE_MISSING',
    ],
    [
      'd-missing-baseline-no-modeEpoch',
      {
        hostMode: 'hybrid',
        chatPersistPolicy: 'memory-only',
        scopedHostKeyFence: true,
        monotonicRevokeWatermarks: true,
        modeBootId: 'boot-A',
      },
      [
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 5 },
        { cleared: true, modeBootId: 'boot-A', modeEpoch: 6 },
      ],
      'BASELINE_MODE_MISSING',
    ],
  ];

  for (const [scenarioLabel, getModeResponse, revokeResponses, expectedCode] of antiCases) {
    for (const [syncKind, rpcMethod, rpcParams] of makeEntryCases()) {
      const out = await runScenario({
        scenarioLabel,
        syncKind,
        rpcMethod,
        rpcParams,
        getModeResponse,
        revokeResponses,
      });
      assert.equal(out.r.ok, true, `[${scenarioLabel} ${syncKind}] RPC returns structured result`);
      assert.equal(out.getModeCalls, 1, `[${scenarioLabel} ${syncKind}] MUST reuse single GET /runtime/mode with 0 duplicate calls`);
      assert.equal(out.modePostBodies.length, 0, `[${scenarioLabel} ${syncKind}] MUST perform 0 POST /runtime/mode writes`);
      assert.equal(out.aiInjects, 0, `[${scenarioLabel} ${syncKind}] MUST perform 0 AI injections`);
      assert.equal(out.revokeBodies.length, 2, `[${scenarioLabel} ${syncKind}] ALL valid obligations MUST still send fenced revocations`);
      assert.deepEqual(
        out.revokeBodies.map((b) => ({
          clearHostManaged: b.clearHostManaged,
          hostKeySource: b.hostKeySource,
          maxHostKeyGen: b.maxHostKeyGen,
          maxSourceInjectSeq: b.maxSourceInjectSeq,
        })),
        [
          { clearHostManaged: true, hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 3 },
          { clearHostManaged: true, hostKeySource: 'scope:iso-second', maxHostKeyGen: 1, maxSourceInjectSeq: 4 },
        ],
      );
      assert.equal(out.h.getKv().pending_ai_revocations['p-v513-p0'], undefined, `[${scenarioLabel} ${syncKind}] Both valid obligations MUST still settle independently in KV`);
      const failed = out.r.result?.failedInstances || [];
      assert.equal(
        failed.some((f) => f.code === expectedCode),
        true,
        `[${scenarioLabel} ${syncKind}] failedInstances must report ${expectedCode}, got ${JSON.stringify(failed)}`,
      );
      if (syncKind === 'normal-sync') {
        assert.equal(out.r.result.ok, false, `[${scenarioLabel} normal-sync] result.ok must be false`);
      }
    }
  }
});

test('v0.5.13 Group 2 (P1-1 final GET /kv failure preserves prior per-obligation errors + appends KV_READ_FAILED): after 503 quarantine on ob-1 & quarantined block on ob-2, final GET /kv 500 retains KV_WRITE_OUTCOME_UNKNOWN + KV_LOCK_QUARANTINED_PUT_UNKNOWN AND appends KV_READ_FAILED in outer settlementErrors across BOTH normal sync & preference sync with 0 mode write and 0 AI inject', async () => {
  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v513-g2-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  for (const [syncKind, rpcMethod, rpcParams, failOnPutIndex] of [
    ['normal-sync', 'ui/sync_hybrid_and_ai', { profile: 'p-kvread', syncMode: true, syncAi: true, forceAi: true }, 1],
    ['pref-sync', 'ui/update_preferences', { hybrid_compact_bar: false }, 2],
  ]) {
    const homeKvRead = fs.mkdtempSync(path.join(os.tmpdir(), `cd-v513-p11-${syncKind}-`));
    try {
      let kvStore = {
        _kvRev: 10,
        _kvWriteId: 'w-init-10',
        default_backend: 'cnb',
        defaultProfileId: 'p-kvread',
        hybrid_mode_enabled: true,
        hybrid_compact_bar: true,
        global_ai: { enabled: true, provider: 'deepseek', model: 'deepseek-chat', injectOnBoot: true },
        pending_ai_revocations_seq: 2,
        pending_ai_revocations: {
          'p-kvread': {
            obligations: [
              {
                id: 'ob-p11-1',
                gen: 1,
                kind: 'key-clear',
                scope: 'default',
                allInstances: false,
                targetSns: ['sn-p11'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:default', maxHostKeyGen: 2, maxSourceInjectSeq: 2 },
                reason: 'first-503',
                createdAt: Date.now(),
              },
              {
                id: 'ob-p11-2',
                gen: 2,
                kind: 'key-clear',
                scope: 'iso-active',
                allInstances: false,
                targetSns: ['sn-p11'],
                clearedSns: [],
                revokeFence: { mode: 'source-key-gen', hostKeySource: 'scope:iso-active', maxHostKeyGen: 1, maxSourceInjectSeq: 3 },
                reason: 'second-quarantined',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-kvread', label: 'KvRead', backend: 'cnb', repo: 'acme/kvread', branch: 'main', port: 18866 }],
      };
      let putSeq = 0;
      let modePosts = 0;
      let aiInjects = 0;
      let revokesFired = 0;
      const instState = {
        hasKey: true,
        hostKeySource: 'scope:iso-active',
        hostKeyGen: 1,
        hostInjectSeq: 3,
        modeBootId: 'b-p11',
        modeEpoch: 4,
      };

      const h = createBrainHarness({
        strictKvLock: true,
        kvInitial: kvStore,
        kvFetchOverride: async (init) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET') {
            // Once both revocations have fired (ob-1 quarantined on 503 PUT, ob-2 blocked by quarantine),
            // fail the final post-obligation GET /kv with HTTP 500!
            if (revokesFired >= 2) {
              return { ok: false, status: 500, json: async () => ({ error: 'final kv read failed' }) };
            }
            return { ok: true, status: 200, json: async () => structuredClone(kvStore) };
          }
          if (m === 'PUT') {
            putSeq += 1;
            if (putSeq === failOnPutIndex) {
              return { ok: false, status: 503, json: async () => ({ error: 'service unavailable' }) };
            }
            kvStore = JSON.parse(String(init.body || '{}'));
            return { ok: true, status: 200, json: async () => ({}) };
          }
          return null;
        },
        nodeHandler: async (req) => {
          if (req.method === 'vault/chat_key_status') {
            return { ok: true, result: { ok: true, configured: true, pushable: true, exists: true, blocked: false } };
          }
          if (req.method === 'vault/push_chat_config') {
            aiInjects += 1;
            return { ok: true, result: { ok: true, injected: true } };
          }
          try {
            const r = await workerMod.handleRpcMethod(req.method, { ...(req.params || {}), pluginHome: homeKvRead }, {}, { fromStdio: false });
            return { ok: true, result: r };
          } catch (err) {
            return { ok: false, errorCode: err?.code || 'ERR', message: err.message };
          }
        },
        fetchHandler: async (req) => {
          const u = String(req.url || '');
          const m = String(req.method || 'GET').toUpperCase();
          if (u.startsWith('https://api.cnb.cool/workspace/list')) {
            return { ok: true, status: 200, body: JSON.stringify({ list: [{ sn: 'sn-p11', slug: 'acme/kvread', branch: 'main', status: 'running', business_id: 'biz-p11' }], total: 1, has_more: false }) };
          }
          if (u.endsWith('/viewer-ticket') && m === 'POST') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, ticket: 'v1.9999999999999.p11', viewerPath: '/viewer/index.html?ticket=v1.9999999999999.p11' }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'GET') {
            return { ok: true, status: 200, body: JSON.stringify({ ok: true, runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch } }) };
          }
          if (u.endsWith('/runtime/mode') && m === 'POST') {
            modePosts += 1;
            return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
          }
          if (u.endsWith('/chat/config') && m === 'POST') {
            const body = JSON.parse(String(req.body || '{}'));
            assert.equal(body.clearHostManaged, true);
            revokesFired += 1;
            if (instState.hasKey && body.hostKeySource !== instState.hostKeySource) {
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  ok: true,
                  cleared: false,
                  staleRevokeIgnored: true,
                  reason: 'source-mismatch',
                  watermarkRecorded: true,
                  modeBootId: instState.modeBootId,
                  modeEpoch: instState.modeEpoch,
                  runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch },
                  persistence: { mode: 'memory', persisted: false },
                }),
              };
            }
            const shouldClear = Boolean(
              instState.hasKey &&
                body.hostKeySource === instState.hostKeySource &&
                instState.hostKeyGen <= body.maxHostKeyGen &&
                instState.hostInjectSeq <= body.maxSourceInjectSeq,
            );
            if (shouldClear) {
              instState.hasKey = false;
              instState.hostKeySource = '';
              instState.hostKeyGen = 0;
            }
            instState.modeEpoch += 1;
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                ok: true,
                cleared: shouldClear,
                staleRevokeIgnored: false,
                watermarkRecorded: true,
                modeBootId: instState.modeBootId,
                modeEpoch: instState.modeEpoch,
                runtimeMode: { hostMode: 'hybrid', chatPersistPolicy: 'memory-only', scopedHostKeyFence: true, monotonicRevokeWatermarks: true, modeBootId: instState.modeBootId, modeEpoch: instState.modeEpoch },
                persistence: { mode: 'memory', persisted: false },
              }),
            };
          }
          return { ok: true, status: 200, body: '{}' };
        },
      });

      const r = await rpcOf(h, rpcMethod, rpcParams);
      assert.equal(revokesFired, 2, `[${syncKind}] Both obligations must fire remote revokes`);
      assert.equal(instState.hasKey, false, `[${syncKind}] Active simulated key must be cleared remotely`);
      assert.equal(modePosts, 0, `[${syncKind}] 0 POST /runtime/mode`);
      assert.equal(aiInjects, 0, `[${syncKind}] 0 AI injections`);
      const errs = syncKind === 'normal-sync' ? r.result?.settlementErrors : r.details?.settlementErrors;
      if (syncKind === 'normal-sync') {
        assert.equal(r.ok, true);
        assert.equal(r.result.ok, false);
      } else {
        assert.equal(r.ok, false);
        assert.equal(r.errorCode, 'KV_WRITE_OUTCOME_UNKNOWN');
      }
      assert.ok(Array.isArray(errs) && errs.length >= 3, `[${syncKind}] settlementErrors MUST preserve all prior errors AND append KV_READ_FAILED, got ${JSON.stringify(errs)}`);
      assert.equal(errs.some((e) => e.code === 'KV_WRITE_OUTCOME_UNKNOWN' && e.obligationId === 'ob-p11-1'), true, `[${syncKind}] Must retain ob-1 KV_WRITE_OUTCOME_UNKNOWN`);
      assert.equal(errs.some((e) => e.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' && e.obligationId === 'ob-p11-2'), true, `[${syncKind}] Must retain ob-2 KV_LOCK_QUARANTINED_PUT_UNKNOWN`);
      assert.equal(errs.some((e) => e.code === 'KV_READ_FAILED'), true, `[${syncKind}] Must append final KV_READ_FAILED`);
      const insp = await vaultMod.inspectKvLock({ pluginHome: homeKvRead });
      assert.equal(insp.locked, true, `[${syncKind}] KV lock must remain quarantined`);
      assert.equal(insp.quarantined, true, `[${syncKind}] KV lock quarantined flag must remain true`);
    } finally {
      fs.rmSync(homeKvRead, { recursive: true, force: true });
    }
  }
});

test('v0.5.13 Group 3 (P1-2 cloud-mode only deleted-B settlement leaves unrevokedOffline empty): across normal sync & preference sync (both pre-existing targeted ob-tgt-B in cloud mode and turning hybrid off with allInstances ob), settling against terminal deleted B produces unrevokedOffline=[] and formatPreferenceSyncMessage reports zero offline unrevoked warnings; empty list or filtered:true still accurately reports unrevokedOffline', async () => {
  const win = {};
  const sharedSandbox = { window: win, document: {}, navigator: {}, crypto: globalThis.crypto, BroadcastChannel: class {}, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'ui/shared.js'), 'utf8'), sharedSandbox, { filename: 'ui/shared.js' });
  const shared = win.CloudDiveUiShared;

  const rpcOf = (h, method, params) =>
    new Promise((resolve) => {
      const ch = new h.FakeBroadcastChannel('clouddive-plugin-v1');
      const reqId = `v513-g3-${Date.now()}-${Math.random()}`;
      ch.onmessage = (ev) => { if (ev.data?.type === 'rpc-reply' && ev.data.reqId === reqId) resolve(ev.data); };
      ch.postMessage({ type: 'rpc-call', reqId, method, params });
    });

  // 1. Settled cloud-mode only deleted B -> unrevokedOffline MUST be empty across normal sync & preference sync!
  for (const [label, hybridInit, initObs, rpcMethod, rpcParams] of [
    [
      'normal-sync-cloud-targeted-deleted-B',
      false,
      {
        'p-p12': {
          obligations: [
            {
              id: 'ob-p12-b',
              gen: 1,
              kind: 'disable-seq',
              scope: 'all',
              allInstances: false,
              targetSns: ['sn-B'],
              clearedSns: [],
              revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
              reason: 'cloud-tgt-b',
              createdAt: Date.now(),
            },
          ],
        },
      },
      'ui/sync_hybrid_and_ai',
      { profile: 'p-p12', syncMode: true, syncAi: false },
    ],
    [
      'pref-sync-cloud-targeted-deleted-B',
      false,
      {
        'p-p12': {
          obligations: [
            {
              id: 'ob-p12-b',
              gen: 1,
              kind: 'disable-seq',
              scope: 'all',
              allInstances: false,
              targetSns: ['sn-B'],
              clearedSns: [],
              revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
              reason: 'cloud-tgt-b',
              createdAt: Date.now(),
            },
          ],
        },
      },
      'ui/update_preferences',
      { hybrid_compact_bar: false },
    ],
    [
      'pref-sync-turn-hybrid-off-only-deleted-B',
      true,
      {},
      'ui/update_preferences',
      { hybrid_mode_enabled: false },
    ],
  ]) {
    const h = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-p12',
        hybrid_mode_enabled: hybridInit,
        hybrid_compact_bar: true,
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: initObs,
        profiles: [{ id: 'p-p12', label: 'P12', backend: 'cnb', repo: 'acme/p12', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({
              list: [{ sn: 'sn-B', slug: 'acme/p12', branch: 'main', status: 'deleted', business_id: '' }],
              total: 1,
              has_more: false,
            }),
          };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const r = await rpcOf(h, rpcMethod, rpcParams);
    assert.equal(r.ok, true, `[${label}] RPC should succeed`);
    assert.equal(h.getKv().pending_ai_revocations['p-p12'], undefined, `[${label}] Obligation MUST be fully settled against terminal deleted B`);
    const unrev = r.result?.revocation?.unrevokedOffline || [];
    assert.deepEqual(unrev, [], `[${label}] Fully settled cloud-mode deleted-B MUST NOT emit SN-less unrevokedOffline placeholder`);
    const zhMsg = shared.formatPreferenceSyncMessage(r.result, { isZh: true });
    const enMsg = shared.formatPreferenceSyncMessage(r.result, { isZh: false });
    assert.doesNotMatch(zhMsg.text, /离线未撤销/, `[${label}] Zh UI summary MUST NOT falsely claim offline unrevoked: ${zhMsg.text}`);
    assert.doesNotMatch(enMsg.text, /offline unrevoked/i, `[${label}] En UI summary MUST NOT falsely claim offline unrevoked: ${enMsg.text}`);
  }

  // 2. Negative controls: unsettled empty list OR filtered:true MUST still report unrevokedOffline accurately!
  for (const [negLabel, listPayload] of [
    ['empty-list-unsettled', { list: [], total: 0, has_more: false }],
    ['filtered-deleted-B-unsettled', { list: [{ sn: 'sn-B', slug: 'acme/p12', branch: 'main', status: 'deleted', business_id: '' }], total: 1, has_more: false, filtered: true }],
  ]) {
    const hNeg = createBrainHarness({
      kvInitial: {
        default_backend: 'cnb',
        defaultProfileId: 'p-p12',
        hybrid_mode_enabled: false,
        hybrid_compact_bar: true,
        pending_ai_revocations_seq: 1,
        pending_ai_revocations: {
          'p-p12': {
            obligations: [
              {
                id: 'ob-p12-neg',
                gen: 1,
                kind: 'disable-seq',
                scope: 'all',
                allInstances: false,
                targetSns: ['sn-B'],
                clearedSns: [],
                revokeFence: { mode: 'disable-seq', maxHostInjectSeq: 1 },
                reason: 'cloud-neg',
                createdAt: Date.now(),
              },
            ],
          },
        },
        profiles: [{ id: 'p-p12', label: 'P12', backend: 'cnb', repo: 'acme/p12', branch: 'main', port: 18866 }],
      },
      fetchHandler: async (req) => {
        const u = String(req.url || '');
        if (u.startsWith('https://api.cnb.cool/workspace/list')) {
          return { ok: true, status: 200, body: JSON.stringify(listPayload) };
        }
        return { ok: true, status: 200, body: '{}' };
      },
    });
    const rNeg = await rpcOf(hNeg, 'ui/sync_hybrid_and_ai', { profile: 'p-p12', syncMode: true, syncAi: false });
    assert.equal(rNeg.ok, true);
    assert.ok(hNeg.getKv().pending_ai_revocations['p-p12'], `[${negLabel}] Obligation MUST stay unsettled`);
    assert.equal(rNeg.result.revocation.unrevokedOffline.some((x) => x.profile === 'p-p12'), true, `[${negLabel}] Unsettled obligation MUST still report unrevokedOffline`);
  }
});
