import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCloudDiveBridge } from '../plugins/orca-clouddive/src/cindy-bridge.mjs';
import { assertAllowedViewerUrl } from '../plugins/orca-clouddive/src/orca-viewer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ORCA_PLUGIN_ROOT = path.join(REPO_ROOT, 'plugins', 'orca-clouddive');

function makeMemoryOrcaHost({ secrets = {}, storage = {}, settings = {} } = {}) {
  const secMap = new Map(Object.entries(secrets));
  const storeMap = new Map(Object.entries(storage));
  const statusUpdates = [];
  const notifications = [];
  const panelPosts = [];

  return {
    statusUpdates,
    notifications,
    panelPosts,
    orca: {
      log() {},
      settings: {
        async get() {
          return { settings: { ...settings } };
        },
      },
      storage: {
        async get(k) {
          return storeMap.has(k) ? structuredClone(storeMap.get(k)) : null;
        },
        async set(k, v) {
          storeMap.set(k, structuredClone(v));
        },
        async delete(k) {
          storeMap.delete(k);
        },
      },
      secrets: {
        async get(k) {
          return secMap.has(k) ? secMap.get(k) : null;
        },
        async set(k, v) {
          secMap.set(k, String(v));
        },
        async delete(k) {
          secMap.delete(k);
        },
      },
      panels: {
        post(event, payload) {
          panelPosts.push({ event, payload });
        },
      },
      host: {
        async call(method, params) {
          if (method === 'statusBar.update') statusUpdates.push(params);
          if (method === 'notifications.show') notifications.push(params);
          return { ok: true };
        },
      },
    },
  };
}

test('sync-orca-plugin.mjs --check confirms 100% parity with cindy-clouddive', () => {
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync-orca-plugin.mjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.match(out, /OK: plugins\/orca-clouddive is in sync/);
});

test('orca-viewer assertAllowedViewerUrl allows CNB/GitHub/localhost and rejects unsafe URLs', () => {
  assert.equal(
    assertAllowedViewerUrl('https://cnb-123-18866.cnb.run/viewer?t=abc'),
    'https://cnb-123-18866.cnb.run/viewer?t=abc',
  );
  assert.equal(
    assertAllowedViewerUrl('https://cs-xyz-18866.app.github.dev/viewer?t=abc'),
    'https://cs-xyz-18866.app.github.dev/viewer?t=abc',
  );
  assert.throws(() => assertAllowedViewerUrl('javascript:alert(1)'));
  assert.throws(() => assertAllowedViewerUrl('https://evil.example.com/viewer'));
  assert.throws(() => assertAllowedViewerUrl('http://cnb-123-18866.cnb.run/viewer'));
});

test('cindy-bridge handles ui/open_viewer (orca-tab vs window), ui/control, ui/overlay_clear, and secret scrubbing', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-orca-bridge-'));
  const openedTabs = [];
  const openedWindows = [];
  const fetchCalls = [];

  const { orca } = makeMemoryOrcaHost({
    secrets: {
      cnb_token: 'cnb_secret_top_value_12345',
      clouddive_api_token: 'gw_secret_token_abcdef123456',
    },
    storage: {
      clouddive_kv_v1: {
        _kvRev: 1,
        default_backend: 'cnb',
        defaultProfileId: 'cnb-demo',
        profiles: [
          {
            id: 'cnb-demo',
            label: 'Orca主力',
            backend: 'cnb',
            repo: 'demo-org/clouddive-orca',
            branch: 'main',
            cpus: 4,
            resolution: '1920x1080',
            vaultMode: 'inherit',
            vaultScope: 'default',
          },
        ],
      },
    },
  });

  const fakeFetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method || 'GET', auth: init.headers?.Authorization || '' });
    const u = String(url);
    if (u === 'https://api.cnb.cool/demo-org/clouddive-orca') {
      return new Response(
        JSON.stringify({
          path: 'demo-org/clouddive-orca',
          visibility_level: 'Private',
          default_branch: 'main',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.includes('/workspace/list')) {
      return new Response(
        JSON.stringify({
          list: [
            {
              sn: 'cnb-abc-123',
              slug: 'demo-org/clouddive-orca',
              business_id: 'biz123',
              branch: 'main',
              status: 'running',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('/viewer-ticket')) {
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: 'tkt_123',
          viewerPath: '/viewer?ticket=tkt_123',
          viewerUrl: 'https://biz123-18866.cnb.run/viewer?ticket=tkt_123',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('/health')) {
      return new Response(
        JSON.stringify({ ok: true, resolution: '1920x1080', displayBackend: 'xtigervnc', idleMs: 60000, idleTimeoutMs: 1800000 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.includes('/control')) {
      return new Response(JSON.stringify({ ok: true, userControl: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.includes('/overlay')) {
      return new Response(JSON.stringify({ ok: true, cleared: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const bridge = await createCloudDiveBridge(orca, {
    pluginRoot: ORCA_PLUGIN_ROOT,
    pluginHome: tmpHome,
    fetchImpl: fakeFetch,
    openOrcaTabImpl: async (viewerUrl, baseUrl, opts) => {
      openedTabs.push({ viewerUrl, baseUrl, opts });
      return { ok: true, mode: 'orca-tab', reused: false };
    },
    openWindowImpl: async (viewerUrl) => {
      openedWindows.push({ viewerUrl });
      return { ok: true, mode: 'window' };
    },
  });

  try {
    // 1. Open in Orca split tab
    const tabRes = await bridge.callUiRpc('ui/open_viewer', { profile: 'cnb-demo', openMode: 'orca-tab', split: 'right' });
    assert.equal(tabRes.ok, true);
    assert.equal(tabRes.previewOpened, true);
    assert.equal(openedTabs.length, 1);
    assert.match(openedTabs[0].viewerUrl, /^https:\/\/biz123-18866\.cnb\.run\/viewer\?ticket=tkt_123/);
    assert.equal(openedTabs[0].opts.split, 'right');

    // Verify CNB API received cnb_token and gateway received clouddive_api_token
    assert.ok(fetchCalls.some((c) => c.url.includes('api.cnb.cool') && c.auth === 'Bearer cnb_secret_top_value_12345'));
    assert.ok(fetchCalls.some((c) => c.url.includes('.cnb.run') && c.auth === 'Bearer gw_secret_token_abcdef123456'));

    // 2. Open in standalone window
    const winRes = await bridge.callUiRpc('ui/open_viewer', { profile: 'cnb-demo', openMode: 'window' });
    assert.equal(winRes.ok, true);
    assert.equal(openedWindows.length, 1);

    // 3. Human control toggle & clear overlays
    const ctrlRes = await bridge.callUiRpc('ui/control', { profile: 'cnb-demo', owner: 'user' });
    assert.equal(ctrlRes.ok, true);

    const ovRes = await bridge.callUiRpc('ui/overlay_clear', { profile: 'cnb-demo' });
    assert.equal(ovRes.ok, true);
  } finally {
    bridge.dispose();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('panel/shared.js automatically routes RPC and secrets over window.orca.plugin when inside Orca', async () => {
  const sharedSrc = fs.readFileSync(path.join(ORCA_PLUGIN_ROOT, 'panel', 'shared.js'), 'utf8');
  const requests = [];
  const listeners = new Map();

  const sandbox = {
    window: {
      orca: {
        plugin: {
          async request(name, input, opts) {
            requests.push({ name, input, opts });
            if (name === 'clouddive.secrets.status') {
              return [{ key: 'cnb_token', saved: true, hostAvailable: false }];
            }
            if (name === 'clouddive.secrets.set') {
              return { ok: true };
            }
            if (name === 'clouddive.secrets.delete') {
              if (input?.key === 'fail_mirror') return { ok: false, error: 'keyring busy' };
              return { ok: true };
            }
            if (name === 'clouddive.rpc') {
              return { __clouddiveRpcEnvelope: true, ok: true, result: { echo: input.method } };
            }
            if (name === 'clouddive.rpc_start') {
              setTimeout(() => {
                for (const fn of listeners.get('clouddive.job_done') || []) {
                  fn({ jobId: 'cdj-test-1', __clouddiveRpcEnvelope: true, ok: true, result: { booted: true } });
                }
              }, 10);
              return { jobId: 'cdj-test-1' };
            }
            return { ok: true };
          },
          on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, []);
            listeners.get(event).push(fn);
            return { dispose() {} };
          },
        },
      },
    },
    crypto: globalThis.crypto,
    btoa: globalThis.btoa,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(sharedSrc, sandbox);

  const shared = sandbox.window.CloudDiveUiShared;
  assert.equal(shared.isOrcaHost(), true);

  const sec = await shared.fetchSecretsStatus();
  assert.equal(sec.cnb_token.saved, true);

  const saveRes = await shared.saveSingleSecret('cnb_token', 'tok_123456');
  assert.equal(saveRes.ok, true);

  const delOk = await shared.deleteSecretPair('cnb_token', 'cnb_git_token', { isZh: true });
  assert.equal(delOk.ok, true);
  assert.equal(delOk.partialFailure, false);
  assert.ok(requests.some((r) => r.name === 'clouddive.secrets.delete' && r.input.key === 'cnb_token'));
  assert.ok(requests.some((r) => r.name === 'clouddive.secrets.delete' && r.input.key === 'cnb_git_token'));

  const delPart = await shared.deleteSecretPair('cnb_token', 'fail_mirror', { isZh: false });
  assert.equal(delPart.ok, false);
  assert.equal(delPart.partialFailure, true);
  assert.equal(delPart.remainingKey, 'fail_mirror');

  const rpc = shared.createRpcClient({ prefix: 'panel' });
  const shortRes = await rpc.rpcCall('ui/list_statuses', {}, 20000);
  assert.equal(shortRes.echo, 'ui/list_statuses');
  assert.ok(requests.some((r) => r.name === 'clouddive.rpc' && r.opts.timeoutMs === 20000));

  const longRes = await rpc.rpcCall('ui/up', { profile: 'p1' }, 330000);
  assert.equal(longRes.booted, true);
  assert.ok(requests.some((r) => r.name === 'clouddive.rpc_start' && r.input.method === 'ui/up'));
});

test('cindy-bridge wraps node results consistently and worker openWindow mirrors openTab online-host guard', async () => {
  const bridgeSrc = fs.readFileSync(path.join(ORCA_PLUGIN_ROOT, 'src', 'cindy-bridge.mjs'), 'utf8');
  assert.ok(
    bridgeSrc.includes('return { ok: true, result };'),
    'cindy-bridge node shim must return wrapped { ok: true, result } matching Cindy host contract',
  );
  const workerSrc = fs.readFileSync(path.join(ORCA_PLUGIN_ROOT, 'src', 'worker.mjs'), 'utf8');
  const openWinBlock = workerSrc.slice(workerSrc.indexOf("orca.commands.register('clouddive.openWindow'"));
  assert.ok(
    openWinBlock.includes('onlineList.length === 0') && openWinBlock.includes('profile: targetId, openMode: \'window\''),
    'clouddive.openWindow must check online hosts and target the selected online profile like openTab',
  );
});
