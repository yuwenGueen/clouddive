import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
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

test('manifest, assets, manuals, and locales satisfy Cindy v3 contracts', () => {
  const manifest = readJson('ghost.json');
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.id, 'clouddive');
  assert.equal(manifest.entry, 'main.js');
  assert.equal(manifest.settingsHtml, 'ui/settings.html');
  assert.equal(manifest.mainView?.html, 'ui/workspace.html');
  assert.equal(manifest.mainView?.navIcon, 'assets/nav.svg');
  assert.equal(manifest.node?.entry, 'node/worker.cjs');
  assert.equal(manifest.node?.protocol, 'json-rpc-stdio');
  assert.equal(manifest.card?.externalLinks, true);

  // All declared relative files must exist
  const expectedFiles = [
    manifest.entry,
    manifest.icon,
    manifest.settingsHtml,
    manifest.mainView.html,
    manifest.mainView.navIcon,
    manifest.node.entry,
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

  // mcpApps.host.settings IDs must be lowercase snake_case & default resolution = 1920x1080
  const hostSettings = manifest.mcpApps?.host?.settings || [];
  assert.ok(hostSettings.length >= 5);
  const resSetting = hostSettings.find((s) => s.id === 'default_resolution');
  assert.ok(resSetting, 'missing default_resolution setting');
  assert.equal(resSetting.default, '1920x1080');
  for (const s of hostSettings) {
    assert.match(s.id, /^[a-z][a-z0-9_-]{0,63}$/, `Invalid setting id: ${s.id}`);
    assert.equal(typeof s.default, s.type);
    if (s.options) {
      assert.ok(s.options.some((o) => o.value === s.default), `default not in options for ${s.id}`);
    }
  }

  // Locales parity
  const toolMap = new Map(manifest.tools.map((t) => [t.name, t]));
  const secretKeys = new Set(manifest.network.secrets.map((s) => s.key));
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
      assert.ok(secretKeys.has(sk), `Unknown secret '${sk}' in ${locFile}`);
    }
  }
});

test('UI pages obey Cindy sandbox CSP, theming, locale, and secret rules', () => {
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

  const wsCss = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/workspace.css'), 'utf8');
  assert.match(wsCss, /background-color:\s*transparent/, 'mainView root must stay transparent for wallpaper');
  assert.doesNotMatch(wsCss, /color-scheme\s*:/i, 'must not hardcode color-scheme');

  const setCss = fs.readFileSync(path.join(PLUGIN_DIR, 'ui/settings.css'), 'utf8');
  assert.doesNotMatch(setCss, /color-scheme\s*:/i, 'must not hardcode color-scheme');
  assert.doesNotMatch(setCss, /100vh/i, 'settings.css should let auto-resize compute height naturally');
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
    fs.writeFileSync(
      path.join(profDir, 'secrets.env'),
      'GITHUB_TOKEN=SUPER_SECRET_GH_TOKEN\n',
    );

    const res = workerMod.scanCloudDiveHome(tmp);
    assert.equal(res.homeExists, true);
    assert.equal(res.profiles.length, 2);

    const serialized = JSON.stringify(res);
    assert.doesNotMatch(serialized, /SUPER_SECRET_/);
    assert.doesNotMatch(serialized, /SHOULD_BE_IGNORED_TOKEN/);

    const defProf = res.profiles.find((p) => p.id === 'default');
    assert.equal(defProf.backend, 'cnb');
    assert.equal(defProf.repo, 'demo-org/runner-default');
    assert.equal(defProf.resolution, '1920x1080');

    const ghProf = res.profiles.find((p) => p.id === 'team-a/dev');
    assert.equal(ghProf.backend, 'github');
    assert.equal(ghProf.repo, 'demo-org/runner-gh');
    assert.equal(ghProf.cpus, 8);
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
    // Normal write & read
    const wr = workerMod.writeWorkdirTextFile({ workdir, localPath: 'notes/report.md', content: '# Hello CloudDive\n' });
    assert.equal(wr.localPath, 'notes/report.md');
    const rd = workerMod.readWorkdirTextFile({ workdir, localPath: 'notes/report.md' });
    assert.equal(rd.content, '# Hello CloudDive\n');

    // Reject traversal, absolute paths, symlink escapes, and NUL binary data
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
  assert.equal(replies[0].id, 1);
  assert.equal(replies[0].result.ok, true);
  assert.equal(replies[1].id, 2);
  assert.equal(replies[1].error.code, -32601);
});

function createBrainHarness({ kvInitial = {}, fetchHandler, nodeHandler } = {}) {
  let kvStore = structuredClone(kvInitial);
  let hostListener = null;
  const sentMessages = [];
  const previewCalls = [];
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
      request: async (req) => {
        if (req.kind === 'app-context') return { ok: true, context: { uiLocale: 'zh-CN', locale: 'zh-CN' } };
        return { ok: false };
      },
      send: async (msg) => { sentMessages.push(msg); },
      fetch: async (req) => fetchHandler(req),
      preview: async (req) => {
        previewCalls.push(req);
        return { ok: true, opened: true };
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
    getKv: () => kvStore,
    FakeBroadcastChannel,
    emitHost: (msg) => hostListener(msg),
  };
}

test('main.js enforces private repo check, opens sidebar preview, deposits screenshots, and guards read-only workdir', async () => {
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
        return { ok: true, status: 200, body: JSON.stringify({ resolution: '1920x1080', cpus: 4, idleMs: 12000, idleTimeoutMs: 1800000 }) };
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
      if (req.url === 'https://biz-01-18866.cnb.run/resolution') {
        return { ok: true, status: 200, body: JSON.stringify({ ok: true, resolution: '1280x800', width: 1280, height: 800 }) };
      }
      return { ok: true, status: 404, body: '{}' };
    },
  });

  // 1. Public repo must be refused before booting
  const pubRes = await harness.callTool('clouddive_up', {});
  assert.equal(pubRes.resMsg.ok, false);
  assert.equal(pubRes.resMsg.errorCode, 'PUBLIC_REPO_REFUSED');

  // 2. Private repo boots/reuses, opens Cindy right sidebar preview, and renders safe card HTML
  repoVisibility = 'Private';
  const upRes = await harness.callTool('clouddive_up', {});
  assert.equal(upRes.resMsg.ok, true);
  assert.equal(upRes.resMsg.result.resolution, '1920x1080');
  assert.equal(upRes.resMsg.result.previewOpened, true);
  assert.equal(harness.previewCalls.length, 1);
  assert.equal(harness.previewCalls[0].url, 'https://biz-01-18866.cnb.run/viewer?ticket=abc123');

  const cardUpdates = upRes.sent.filter((m) => m.type === 'card-update');
  assert.ok(cardUpdates.length >= 2);
  const finalCardHtml = cardUpdates[cardUpdates.length - 1].html;
  assert.doesNotMatch(finalCardHtml, /<script|<svg|!important/i);
  assert.match(finalCardHtml, /data-ghost-action="open_viewer:/);

  // 3. Browser screenshot deposits into Cindy media vault -> xdt_image_urls
  const shotRes = await harness.callTool('clouddive_browser', { action: 'screenshot' });
  assert.equal(shotRes.resMsg.ok, true);
  assert.deepEqual(Array.from(shotRes.resMsg.result.xdt_image_urls), ['cindy-media://blobs/deadbeef.png']);

  // 4. Live resolution switch works
  const resizeRes = await harness.callTool('clouddive_manage', { operation: 'set_resolution', resolution: '1280x800' });
  assert.equal(resizeRes.resMsg.ok, true);
  assert.equal(resizeRes.resMsg.result.resolution, '1280x800');

  // 5. Read-only workdir refuses local file download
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

test('main.js BroadcastChannel ui/import_local_cli imports profiles into /kv and deduplicates reqId', async () => {
  const harness = createBrainHarness({
    kvInitial: { default_backend: 'cnb', default_resolution: '1920x1080', profiles: [] },
    fetchHandler: async () => ({ ok: true, status: 200, body: '{}' }),
    nodeHandler: async (req) => {
      if (req.method === 'local/scan_clouddive_home') {
        return {
          ok: true,
          result: {
            homeExists: true,
            profiles: [{ id: 'cindy/main', label: 'cindy/main', backend: 'cnb', repo: 'acme/cindy-desk', branch: 'main', port: '18866' }],
          },
        };
      }
      return { ok: false };
    },
  });

  const uiChan = new harness.FakeBroadcastChannel('clouddive-plugin-v1');
  const replies = [];
  uiChan.onmessage = (ev) => replies.push(ev.data);

  // Send same reqId twice to verify deduplication
  uiChan.postMessage({ type: 'rpc-call', reqId: 'dup-1', method: 'ui/import_local_cli', params: {} });
  uiChan.postMessage({ type: 'rpc-call', reqId: 'dup-1', method: 'ui/import_local_cli', params: {} });

  await new Promise((r) => setTimeout(r, 30));
  const rpcReplies = replies.filter((m) => m.type === 'rpc-reply' && m.reqId === 'dup-1');
  assert.equal(rpcReplies.length, 1);
  assert.equal(rpcReplies[0].ok, true);
  assert.equal(rpcReplies[0].result.added, 1);
  assert.equal(harness.getKv().defaultProfileId, 'cindy/main');
  assert.equal(harness.getKv().profiles.length, 1);
});
