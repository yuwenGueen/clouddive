import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing';
import * as worker from '../src/worker.mjs';

describe('CloudDive Orca Plugin v0.6.1 worker', () => {
  test('activates cleanly, bridges KV/secrets/RPC/models/async-jobs with zero Orca host refusals', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-orca-test-'));
    const prevHome = process.env.CLOUDDIVE_PLUGIN_HOME;
    process.env.CLOUDDIVE_PLUGIN_HOME = tmpHome;

    const host = mockHost({
      settings: { defaultSplit: 'right', orcaCliPath: '' },
    });
    const w = await mountWorker(worker, { host });

    try {
      // 1. Secrets status returns pure booleans, never raw values
      const initSec = await w.request('clouddive.secrets.status');
      assert.ok(Array.isArray(initSec));
      assert.ok(initSec.some((s) => s.key === 'cnb_token' && s.saved === false));

      const setRes = await w.request('clouddive.secrets.set', {
        key: 'cnb_token',
        value: 'cnb_test_secret_token_999999',
      });
      assert.equal(setRes.ok, true);

      const afterSec = await w.request('clouddive.secrets.status');
      const cnbEntry = afterSec.find((s) => s.key === 'cnb_token');
      assert.equal(cnbEntry.saved, true);
      assert.equal('value' in cnbEntry, false);

      // Saving github_token mirrors github_sync_pat inside Orca encrypted secrets
      const setGh = await w.request('clouddive.secrets.set', {
        key: 'github_token',
        value: 'ghp_test_secret_token_123456',
      });
      assert.equal(setGh.ok, true);
      assert.equal(host.data().secrets.github_token, 'ghp_test_secret_token_123456');
      assert.equal(host.data().secrets.github_sync_pat, 'ghp_test_secret_token_123456');

      // Deleting secrets via clouddive.secrets.delete removes primary + mirror cleanly
      const delCnb = await w.request('clouddive.secrets.delete', { key: 'cnb_token' });
      assert.equal(delCnb.ok, true);
      const delGh = await w.request('clouddive.secrets.delete', { key: 'github_token' });
      assert.equal(delGh.ok, true);
      const afterDel = await w.request('clouddive.secrets.status');
      assert.equal(afterDel.find((s) => s.key === 'cnb_token')?.saved, false);
      assert.equal(afterDel.find((s) => s.key === 'github_token')?.saved, false);
      assert.equal(afterDel.find((s) => s.key === 'github_sync_pat')?.saved, false);

      // 2. ui/list_statuses returns v0.6.1 shape and updates Orca statusBar
      const stEnv = await w.request('clouddive.rpc', {
        method: 'ui/list_statuses',
        params: {},
      });
      assert.equal(stEnv.__clouddiveRpcEnvelope, true);
      assert.equal(stEnv.ok, true);
      assert.deepEqual(stEnv.result.profiles, []);
      assert.equal(stEnv.result.maxConcurrentHosts, 3);
      assert.equal(stEnv.result.defaultBackend, 'cnb');
      assert.equal(stEnv.result.defaultResolution, '1920x1080');
      assert.equal(stEnv.result.defaultCpus, 4);

      // 3. ui/update_preferences persists to Orca storage & survives re-read
      const prefEnv = await w.request('clouddive.rpc', {
        method: 'ui/update_preferences',
        params: { panel_theme: 'dark', statusbar_auto_dot: false, auto_overlay: false },
      });
      assert.equal(prefEnv.ok, true);
      assert.ok(host.data().storage.clouddive_kv_v1);

      const stAfter = await w.request('clouddive.rpc', {
        method: 'ui/list_statuses',
        params: {},
      });
      assert.equal(stAfter.ok, true);
      assert.equal(stAfter.result.panelTheme, 'dark');
      assert.equal(stAfter.result.statusbarAutoDot, false);
      assert.equal(stAfter.result.autoOverlay, false);

      // 4. Models tab RPC works end-to-end against isolated Orca Vault home (never touches ~/.clouddive-plugin)
      const modelsEnv = await w.request('clouddive.rpc', {
        method: 'ui/models_state',
        params: { backend: 'cnb' },
      });
      assert.equal(modelsEnv.ok, true);
      assert.ok(Array.isArray(modelsEnv.result.availableModels));

      const saveModelEnv = await w.request('clouddive.rpc', {
        method: 'ui/save_chat_model',
        params: {
          id: 'orca-qwen-test',
          provider: 'qwen',
          label: '千问测试',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-plus',
          apiKey: 'sk-orca-model-test-1234567890',
        },
      });
      assert.equal(saveModelEnv.ok, true);

      const modelsAfterSave = await w.request('clouddive.rpc', {
        method: 'ui/models_state',
        params: { backend: 'cnb' },
      });
      const added = modelsAfterSave.result.availableModels.find((m) => m.id === 'orca-qwen-test');
      assert.ok(added, 'saved model should appear in availableModels');
      assert.equal(added.hasKey, true);

      const delModelEnv = await w.request('clouddive.rpc', {
        method: 'ui/delete_chat_model',
        params: { id: 'orca-qwen-test' },
      });
      assert.equal(delModelEnv.ok, true);

      // 5. Async long-running RPC path (rpc_start -> job_done post & rpc_poll)
      const started = await w.request('clouddive.rpc_start', {
        method: 'ui/list_statuses',
        params: {},
      });
      assert.ok(typeof started.jobId === 'string' && started.jobId.startsWith('cdj-'));

      let polled = { done: false };
      for (let i = 0; i < 30 && !polled.done; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        polled = await w.request('clouddive.rpc_poll', { jobId: started.jobId });
      }
      assert.equal(polled.done, true);
      assert.equal(polled.ok, true);
      assert.equal(polled.result.panelTheme, 'dark');
      assert.ok(w.posts.some((p) => p.event === 'clouddive.job_done' && p.payload?.jobId === started.jobId));

      // 6. Clicking statusbar command clouddive.openTab when 0 profiles configured returns friendly message (never throws)
      const cmdMsg = await w.command('clouddive.openTab');
      assert.equal(typeof cmdMsg, 'string');
      assert.ok(cmdMsg.length > 0);

      // 7. StatusBar update reached Orca host with clean text (no duplicate emoji dot) and zero calls were refused
      const sbCalls = host.callsOf('statusBar.update');
      assert.ok(sbCalls.length >= 1);
      assert.equal(/^[🟢🟡⚪🔴]/.test(String(sbCalls[sbCalls.length - 1]?.text || '')), false);
      assert.deepEqual(w.refusals, []);
    } finally {
      await w.deactivate();
      if (prevHome === undefined) delete process.env.CLOUDDIVE_PLUGIN_HOME;
      else process.env.CLOUDDIVE_PLUGIN_HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
