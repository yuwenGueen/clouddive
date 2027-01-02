import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MARKETPLACE_PATH = path.join(REPO_ROOT, '.agents', 'plugins', 'marketplace.json');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'codex-clouddive');
const LAUNCHER_PATH = path.join(PLUGIN_DIR, 'scripts', 'launch-mcp.mjs');

function readText(relPath) {
  return fs.readFileSync(path.join(PLUGIN_DIR, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function parseSkillFrontmatter(md) {
  const match = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, 'SKILL.md must begin with YAML frontmatter');
  const raw = match[1];
  const nameMatch = raw.match(/^name:\s*(.+)$/m);
  assert.ok(nameMatch, 'SKILL.md frontmatter must declare name');
  const name = nameMatch[1].trim().replace(/^["']|["']$/g, '');

  let description = '';
  const blockDesc = raw.match(/^description:\s*>-?\s*\r?\n((?:[ \t]+.+\r?\n?)+)/m);
  if (blockDesc) {
    description = blockDesc[1]
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ');
  } else {
    const inlineDesc = raw.match(/^description:\s*(.+)$/m);
    assert.ok(inlineDesc, 'SKILL.md frontmatter must declare description');
    description = inlineDesc[1].trim().replace(/^["']|["']$/g, '');
  }
  return { name, description };
}

test('repo-level .agents/plugins/marketplace.json matches Codex schema and resolves plugins/codex-clouddive', () => {
  assert.ok(fs.existsSync(MARKETPLACE_PATH), '.agents/plugins/marketplace.json must exist');
  const marketplace = JSON.parse(fs.readFileSync(MARKETPLACE_PATH, 'utf8'));
  const pluginManifest = readJson('.codex-plugin/plugin.json');

  assert.equal(marketplace.name, 'clouddive');
  assert.match(marketplace.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(marketplace.interface?.displayName, 'CloudDive');
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);

  const entry = marketplace.plugins.find((p) => p.name === 'clouddive');
  assert.ok(entry, 'marketplace.json must register plugin "clouddive"');
  assert.equal(entry.name, pluginManifest.name, 'Marketplace plugin name must match plugin.json name');
  assert.equal(entry.source?.source, 'local');
  assert.equal(entry.source?.path, './plugins/codex-clouddive');

  const resolvedPluginDir = path.resolve(REPO_ROOT, entry.source.path);
  assert.equal(resolvedPluginDir, PLUGIN_DIR);
  assert.ok(fs.existsSync(path.join(resolvedPluginDir, '.codex-plugin', 'plugin.json')));

  assert.equal(entry.policy?.installation, 'AVAILABLE');
  assert.ok(['ON_USE', 'ON_INSTALL'].includes(entry.policy?.authentication));
  assert.ok(Array.isArray(entry.policy?.products) && entry.policy.products.includes('CODEX'));
  assert.equal(entry.category, pluginManifest.interface.category);
});

test('.codex-plugin/plugin.json matches Codex schema, v0.6.1 parity, and reused brand assets', () => {
  const manifest = readJson('.codex-plugin/plugin.json');
  const cindyManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'cindy-clouddive', 'ghost.json'), 'utf8'),
  );
  const orcaManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'orca-clouddive', 'orca-plugin.json'), 'utf8'),
  );

  assert.equal(manifest.name, 'clouddive');
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(manifest.version, '0.6.1');
  assert.equal(Number(manifest.version.split('.')[0]), 0, 'Pre-release version must stay < 1.0.0');
  assert.equal(manifest.version, cindyManifest.version, 'Version must align with cindy-clouddive');
  assert.equal(manifest.version, orcaManifest.version, 'Version must align with orca-clouddive');

  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.skills, './skills/');
  assert.equal(manifest.mcpServers, './.mcp.json');
  assert.equal(manifest.requires_local_executor, true);
  assert.ok(fs.existsSync(path.resolve(PLUGIN_DIR, manifest.skills, 'clouddive', 'SKILL.md')));
  assert.ok(fs.existsSync(path.resolve(PLUGIN_DIR, manifest.mcpServers)));

  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length >= 40 && manifest.description.length <= 200);
  assert.match(manifest.homepage, /^https:\/\//);
  assert.match(manifest.repository, /^https:\/\//);
  assert.equal(typeof manifest.author?.name, 'string');
  assert.ok(manifest.author.name.length > 0);
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length >= 4);

  const iface = manifest.interface;
  assert.ok(iface && typeof iface === 'object');
  assert.equal(iface.displayName, 'CloudDive');
  assert.equal(typeof iface.shortDescription, 'string');
  assert.ok(iface.shortDescription.length >= 15 && iface.shortDescription.length <= 80);
  assert.equal(typeof iface.longDescription, 'string');
  assert.ok(iface.longDescription.length >= 40 && iface.longDescription.length <= 400);
  assert.equal(iface.developerName, 'CloudDive Contributors');
  assert.equal(iface.category, 'Developer Tools');
  assert.deepEqual(iface.capabilities, ['Interactive', 'Read', 'Write']);
  assert.ok(Array.isArray(iface.defaultPrompt) && iface.defaultPrompt.length === 3);
  for (const prompt of iface.defaultPrompt) {
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.trim().length >= 20);
  }
  assert.match(iface.brandColor, /^#[0-9A-Fa-f]{6}$/);
  assert.match(iface.websiteURL, /^https:\/\//);
  assert.match(iface.supportURL, /^https:\/\//);

  // Verify bundled assets reuse docs/brand/* verbatim.
  const assetChecks = [
    ['assets/clouddive-mark.png', 'clouddive-mark.png'],
    ['assets/clouddive-mark.svg', 'clouddive-mark.svg'],
    ['assets/clouddive-mono.svg', 'clouddive-mono.svg'],
  ];
  for (const [pluginRel, brandName] of assetChecks) {
    const pluginAsset = fs.readFileSync(path.join(PLUGIN_DIR, pluginRel));
    const brandAsset = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'brand', brandName));
    assert.deepEqual(pluginAsset, brandAsset, `${pluginRel} must reuse docs/brand/${brandName} verbatim`);
  }
  assert.equal(iface.logo, './assets/clouddive-mark.png');
  assert.equal(iface.composerIcon, './assets/clouddive-mark.svg');
  assert.ok(fs.existsSync(path.resolve(PLUGIN_DIR, iface.logo)));
  assert.ok(fs.existsSync(path.resolve(PLUGIN_DIR, iface.composerIcon)));
});

test('.mcp.json and scripts/launch-mcp.mjs follow Codex stdio MCP conventions', () => {
  const mcpCfg = readJson('.mcp.json');
  const servers = mcpCfg.mcpServers;
  assert.ok(servers && typeof servers === 'object');
  assert.deepEqual(Object.keys(servers), ['clouddive']);

  const srv = servers.clouddive;
  assert.equal(srv.command, 'node');
  assert.deepEqual(srv.args, ['./scripts/launch-mcp.mjs']);
  assert.equal(srv.cwd, '.');
  assert.ok(Array.isArray(srv.env_vars) && srv.env_vars.includes('CLOUDDIVE_BIN'));
  assert.ok(srv.env_vars.includes('CLOUDDIVE_PROJECT') && srv.env_vars.includes('CLOUDDIVE_PROFILE'));
  assert.ok(Number.isInteger(srv.startup_timeout_sec) && srv.startup_timeout_sec >= 15);
  assert.ok(Number.isInteger(srv.tool_timeout_sec) && srv.tool_timeout_sec >= 300);

  assert.ok(fs.existsSync(LAUNCHER_PATH), 'scripts/launch-mcp.mjs must exist');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(LAUNCHER_PATH).mode;
    assert.ok((mode & 0o111) !== 0, 'scripts/launch-mcp.mjs must be executable (0755)');
  }
});

test('launch-mcp.mjs completes real stdio MCP initialize + tools/list handshake from plugin root cwd and cross-checks tool schemas', () => {
  const mcpCfg = readJson('.mcp.json');
  const srv = mcpCfg.mcpServers.clouddive;

  const payload = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-test', version: '0.1' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';

  const minimalEnv = {
    PATH: '/usr/bin:/bin',
    HOME: os.homedir(),
    CLOUDDIVE_BIN: path.join(REPO_ROOT, 'cli', 'clouddive'),
  };
  const okRun = spawnSync(process.execPath, srv.args, {
    cwd: path.resolve(PLUGIN_DIR, srv.cwd),
    input: payload,
    encoding: 'utf8',
    env: minimalEnv,
    timeout: 15_000,
  });
  assert.equal(okRun.status, 0, `launch-mcp.mjs failed: ${okRun.stderr}`);

  const responses = okRun.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 2);
  assert.equal(responses[0].result.serverInfo.name, 'clouddive');

  const listedTools = responses[1].result.tools;
  const listedNames = listedTools.map((t) => t.name);
  assert.equal(listedNames.length, 18, `Expected 18 MCP tools, found ${listedNames.length}`);
  for (const expected of [
    'clouddive_up',
    'clouddive_status',
    'clouddive_web_search',
    'clouddive_browser',
    'clouddive_desktop',
    'clouddive_handoff',
    'clouddive_viewer',
    'clouddive_control',
    'clouddive_overlay',
  ]) {
    assert.ok(listedNames.includes(expected), `Missing MCP tool in tools/list: ${expected}`);
  }

  const handoffTool = listedTools.find((t) => t.name === 'clouddive_handoff');
  assert.equal(handoffTool.inputSchema.properties.wait?.type, 'boolean');
  assert.ok(handoffTool.inputSchema.properties.open?.enum?.includes('window'));
  assert.equal(handoffTool.inputSchema.properties.url?.type, 'string');

  const controlTool = listedTools.find((t) => t.name === 'clouddive_control');
  assert.ok(controlTool.inputSchema.properties.owner?.enum?.includes('agent'));

  const overlayTool = listedTools.find((t) => t.name === 'clouddive_overlay');
  assert.ok(overlayTool.inputSchema.properties.type?.enum?.includes('clear'));
  assert.equal(overlayTool.inputSchema.properties.action, undefined, 'clouddive_overlay schema uses type, not action');

  // Explicit missing CLOUDDIVE_BIN reports clear error.
  const badExplicit = spawnSync(process.execPath, [LAUNCHER_PATH], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), CLOUDDIVE_BIN: '/nonexistent/clouddive-bin' },
    timeout: 10_000,
  });
  assert.notEqual(badExplicit.status, 0);
  assert.match(badExplicit.stderr, /CLOUDDIVE_BIN points to a missing file/);

  // Standalone launcher outside repo with empty HOME fails with install guidance.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-codex-launcher-'));
  try {
    const isolatedScript = path.join(tmpDir, 'launch-mcp.mjs');
    const emptyHome = path.join(tmpDir, 'home');
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.copyFileSync(LAUNCHER_PATH, isolatedScript);

    const missingRun = spawnSync(process.execPath, [isolatedScript], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: emptyHome },
      timeout: 10_000,
    });
    if (!fs.existsSync('/opt/homebrew/bin/clouddive') && !fs.existsSync('/usr/local/bin/clouddive')) {
      assert.notEqual(missingRun.status, 0);
      assert.match(missingRun.stderr, /CloudDive CLI was not found/);
      assert.match(missingRun.stderr, /install\.sh/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('skills/clouddive/SKILL.md, README.md, and plugins/README.md enforce Codex non-blocking handoff & guardrails', () => {
  const skillMd = readText('skills/clouddive/SKILL.md');
  const { name, description } = parseSkillFrontmatter(skillMd);
  assert.equal(name, 'clouddive', 'SKILL.md frontmatter name must match skills/clouddive');
  assert.ok(description.length >= 20 && description.length <= 1024);

  assert.match(skillMd, /Standalone Docker/i);
  assert.match(skillMd, /GitHub Codespaces/i);
  assert.match(skillMd, /rotate-token/);
  assert.match(skillMd, /mouse_down/);
  assert.match(skillMd, /sleep/);
  assert.match(skillMd, /wake/);
  assert.match(skillMd, /Call `clouddive_up` directly in one step/i);
  assert.match(skillMd, /do not burn an extra turn calling `clouddive_status` first/i);
  assert.match(skillMd, /clouddive doctor --json/);
  assert.match(skillMd, /NEVER\*\* block silently with `wait=true`/);
  assert.match(skillMd, /clouddive_handoff/);
  assert.match(skillMd, /"open":\s*"window"/);
  assert.match(skillMd, /"wait":\s*false/);
  assert.match(skillMd, /open="window", wait=false/);
  assert.match(skillMd, /omit `url`/i);
  assert.match(skillMd, /viewerUrl/);
  assert.match(skillMd, /clouddive_control\(owner="agent"\)/);
  assert.match(skillMd, /clouddive_overlay\(type="clear"\)/);
  assert.doesNotMatch(skillMd, /and\s+`wait:\s*true`|pass[^.\n]*`wait:\s*true`|set\s+`wait=true`/i, 'SKILL.md must not instruct blocking with wait=true');
  assert.doesNotMatch(skillMd, /clouddive_overlay\(action=/i, 'SKILL.md must use type="clear", not action=');
  assert.match(skillMd, /Avoid redundant `snapshot` turns/i);
  assert.match(skillMd, /action="batch"/);
  assert.match(skillMd, /close_tab/);
  assert.match(skillMd, /restoreFailed/);
  assert.match(skillMd, /GITHUB_TOKEN/);
  assert.match(skillMd, /CLOUDDIVE_API_TOKEN/);
  assert.match(skillMd, /public repository/i);
  assert.doesNotMatch(skillMd, /ghost_call|ghost\.json|--orca-tab|orca-plugin\.json|clouddive_clouddive/i, 'Codex skill must not leak Cindy/Orca/Antigravity-specific identifiers');

  const pluginReadme = readText('README.md');
  assert.match(pluginReadme, /install\.sh/);
  assert.match(pluginReadme, /Standalone Docker/i);
  assert.match(pluginReadme, /rotate-token/);
  assert.match(pluginReadme, /mouse_down/);
  assert.match(pluginReadme, /codex plugin marketplace add yuwenGueen\/clouddive --ref main/);
  assert.match(pluginReadme, /codex plugin add clouddive@clouddive/);
  assert.match(pluginReadme, /OpenAI Plugin Directory/);

  const pluginsIndex = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'README.md'), 'utf8');
  assert.match(pluginsIndex, /codex-clouddive/);
  assert.match(pluginsIndex, /\.agents\/plugins\/marketplace\.json/);
});

test('public MIT hygiene: zero credentials, private paths, or commercial/internal strings in marketplace & plugins/codex-clouddive', () => {
  const files = [MARKETPLACE_PATH, ...walkFiles(PLUGIN_DIR)];
  assert.ok(files.length >= 9);
  const forbiddenPatterns = [
    /\bghp_[A-Za-z0-9]{20,}/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/,
    /\bsk-[A-Za-z0-9]{20,}/,
    /\/Users\/[A-Za-z0-9._-]+\//,
    /\/home\/[A-Za-z0-9._-]+\//,
    /\b(subscription|payment-checkout|billing-plan|paid-tier|paywall)\b/i,
    /\b(internal-only|confidential|proprietary)\b/i,
    /\bcnb\b/i,
    /\b(scraping|anti-ban|bypass\s+captcha|circumvent)\b/i,
  ];
  for (const absPath of files) {
    const rel = path.relative(REPO_ROOT, absPath);
    const content = fs.readFileSync(absPath, 'utf8');
    for (const pat of forbiddenPatterns) {
      assert.doesNotMatch(content, pat, `Forbidden pattern ${pat} matched in ${rel}`);
    }
  }
});

test('codex plugin marketplace add + plugin add registers enabled stdio MCP in isolated CODEX_HOME (when codex CLI is installed)', (t) => {
  const probe = spawnSync('codex', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('codex CLI not available on PATH');
    return;
  }

  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-codex-home-'));
  try {
    const codexEnv = { ...process.env, CODEX_HOME: tmpCodexHome };

    const addMarket = spawnSync('codex', ['plugin', 'marketplace', 'add', REPO_ROOT, '--json'], {
      encoding: 'utf8',
      env: codexEnv,
      timeout: 15_000,
    });
    assert.equal(addMarket.status, 0, `codex plugin marketplace add failed: ${addMarket.stderr}`);
    const marketJson = JSON.parse(addMarket.stdout);
    assert.equal(marketJson.marketplaceName, 'clouddive');

    const addPlugin = spawnSync('codex', ['plugin', 'add', 'clouddive@clouddive', '--json'], {
      encoding: 'utf8',
      env: codexEnv,
      timeout: 15_000,
    });
    assert.equal(addPlugin.status, 0, `codex plugin add failed: ${addPlugin.stderr}`);
    const pluginJson = JSON.parse(addPlugin.stdout);
    assert.equal(pluginJson.pluginId, 'clouddive@clouddive');
    assert.equal(pluginJson.version, '0.6.1');
    assert.equal(pluginJson.authPolicy, 'ON_USE');
    assert.ok(fs.existsSync(path.join(pluginJson.installedPath, '.mcp.json')));

    const mcpList = spawnSync('codex', ['mcp', 'list', '--json'], {
      encoding: 'utf8',
      env: codexEnv,
      timeout: 15_000,
    });
    assert.equal(mcpList.status, 0, `codex mcp list failed: ${mcpList.stderr}`);
    const servers = JSON.parse(mcpList.stdout);
    const srv = servers.find((s) => s.name === 'clouddive');
    assert.ok(srv, 'Expected plugin-registered clouddive MCP server in codex mcp list');
    assert.equal(srv.enabled, true);
    assert.equal(srv.disabled_reason, null);
    assert.equal(srv.transport?.type, 'stdio');
    assert.equal(srv.transport?.command, 'node');
    assert.deepEqual(srv.transport?.args, ['./scripts/launch-mcp.mjs']);
    assert.equal(
      fs.realpathSync(srv.transport.cwd),
      fs.realpathSync(pluginJson.installedPath),
      'Codex must resolve cwd="." to the cached plugin root',
    );
    assert.equal(srv.startup_timeout_sec, 30);
    assert.equal(srv.tool_timeout_sec, 600);

    // Run real stdio MCP handshake directly from the cached plugin path using Codex's resolved transport.
    const payload = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-e2e', version: '0.1' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n') + '\n';
    const handshake = spawnSync(process.execPath, srv.transport.args, {
      cwd: srv.transport.cwd,
      input: payload,
      encoding: 'utf8',
      env: {
        PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
        HOME: os.homedir(),
        CLOUDDIVE_BIN: path.join(REPO_ROOT, 'cli', 'clouddive'),
      },
      timeout: 15_000,
    });
    assert.equal(handshake.status, 0, `Cached plugin MCP handshake failed: ${handshake.stderr}`);
    const responses = handshake.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(responses[0].result.serverInfo.name, 'clouddive');
    assert.equal(responses[1].result.tools.length, 18);
  } finally {
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});
