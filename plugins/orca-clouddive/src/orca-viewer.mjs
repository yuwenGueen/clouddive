import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ALLOWED_VIEWER_HOST_RE = /^(?:[a-z0-9-]+\.cnb\.run|[a-z0-9-]+\.app\.github\.dev|localhost|127\.0\.0\.1)$/i;

export function buildExecEnv() {
  const localBinDir = join(homedir(), '.local', 'bin');
  const extraPaths = [localBinDir, '/opt/homebrew/bin', '/usr/local/bin'];
  const cur = process.env.PATH || '';
  return {
    ...process.env,
    PATH: [...extraPaths, cur].filter(Boolean).join(':'),
  };
}

export function assertAllowedViewerUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error('Invalid CloudDive viewer URL');
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
    throw new Error(`Unsupported viewer protocol: ${parsed.protocol}`);
  }
  if (!ALLOWED_VIEWER_HOST_RE.test(parsed.hostname)) {
    throw new Error(`Disallowed viewer host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

export function resolveOrcaCliPath(configuredPath = '') {
  const trimmed = String(configuredPath || '').trim();
  if (trimmed) {
    return trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : trimmed;
  }
  const candidates = [
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca',
    join(homedir(), '.local', 'bin', 'orca'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return 'orca';
}

function detectAppBrowser() {
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return '';
}

export async function openInStandaloneWindow(viewerUrl) {
  const safeUrl = assertAllowedViewerUrl(viewerUrl);
  const browserBin = detectAppBrowser();
  if (browserBin) {
    const child = spawn(browserBin, [`--app=${safeUrl}`, '--window-size=1320,860'], {
      detached: true,
      stdio: 'ignore',
      env: buildExecEnv(),
    });
    child.unref();
    return { ok: true, mode: 'window', launcher: browserBin };
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', [safeUrl], { detached: true, stdio: 'ignore', env: buildExecEnv() });
    child.unref();
    return { ok: true, mode: 'window', launcher: 'open' };
  }
  const child = spawn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore', env: buildExecEnv() });
  child.unref();
  return { ok: true, mode: 'window', launcher: 'xdg-open' };
}

export async function openInOrcaTab(viewerUrl, baseUrl = '', { split = 'right', orcaCliPath = '' } = {}) {
  const safeUrl = assertAllowedViewerUrl(viewerUrl);
  const orcaBin = resolveOrcaCliPath(orcaCliPath);
  const env = buildExecEnv();

  let targetHost = '';
  try {
    targetHost = new URL(baseUrl || safeUrl).host.toLowerCase();
  } catch {}

  // Reuse an already-open Orca embedded browser tab for this cloud desktop host
  if (targetHost) {
    try {
      const { stdout } = await execFileAsync(orcaBin, ['tab', 'list', '--json'], {
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
        env,
      });
      const parsed = JSON.parse(String(stdout || '{}'));
      const tabs = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.tabs)
          ? parsed.tabs
          : Array.isArray(parsed?.result?.tabs)
            ? parsed.result.tabs
            : [];
      for (const tab of tabs) {
        const turl = String(tab?.url || '').trim();
        if (!turl) continue;
        try {
          const u = new URL(turl);
          if (u.host.toLowerCase() === targetHost && (u.pathname || '').includes('/viewer')) {
            const pageId = tab.browserPageId || tab.unifiedTabId || tab.id;
            if (!tab.active && pageId) {
              await execFileAsync(orcaBin, ['tab', 'switch', '--page', String(pageId), '--focus', '--json'], {
                timeout: 10_000,
                env,
              }).catch(() => {});
            }
            return { ok: true, mode: 'orca-tab', reused: true, browserPageId: pageId || null };
          }
        } catch {}
      }
    } catch {
      // Best-effort reuse check; proceed to create tab
    }
  }

  const createArgs = ['tab', 'create', '--url', safeUrl, '--focus', '--json'];
  const cleanSplit = String(split || '').trim().toLowerCase();
  if (cleanSplit && cleanSplit !== 'none') {
    createArgs.push('--split', cleanSplit);
  }

  try {
    const { stdout } = await execFileAsync(orcaBin, createArgs, {
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    let created = {};
    try {
      created = JSON.parse(String(stdout || '{}'));
    } catch {}
    return {
      ok: true,
      mode: 'orca-tab',
      reused: false,
      ...(created && typeof created === 'object' ? created : {}),
    };
  } catch (err) {
    // Graceful fallback to standalone app window if Orca CLI is unavailable
    const winRes = await openInStandaloneWindow(safeUrl);
    return {
      ...winRes,
      fallback: true,
      orcaTabError: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function openOrcaSidebarPanel({ pluginKey = 'local.clouddive', orcaCliPath = '' } = {}) {
  const orcaBin = resolveOrcaCliPath(orcaCliPath);
  const env = buildExecEnv();
  try {
    const { stdout } = await execFileAsync(orcaBin, ['plugin', 'open', pluginKey, '--json'], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env,
    });
    let parsed = {};
    try {
      parsed = JSON.parse(String(stdout || '{}'));
    } catch {}
    if (parsed && parsed.ok === false) {
      return {
        ok: false,
        code: parsed?.error?.code || 'open_failed',
        message: parsed?.error?.message || 'Unable to open CloudDive panel',
      };
    }
    return { ok: true, result: parsed?.result || parsed };
  } catch (err) {
    const raw = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n');
    let parsed = null;
    try {
      parsed = JSON.parse(String(err?.stdout || '').trim());
    } catch {}
    return {
      ok: false,
      code: parsed?.error?.code || 'open_failed',
      message: parsed?.error?.message || raw.trim() || 'Unable to open CloudDive panel',
    };
  }
}
