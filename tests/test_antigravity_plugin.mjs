import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'antigravity-clouddive');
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

test('plugin.json matches Antigravity schema, v1.0.0 release metadata, and bundled logo contract', () => {
  const manifest = readJson('plugin.json');

  const allowedKeys = new Set([
    '$schema',
    'name',
    'displayName',
    'description',
    'version',
    'disabled',
    'logo',
    'suggestedPrompts',
    'skills',
    'author',
    'homepage',
    'repository',
    'license',
    'keywords',
    'extensions',
  ]);
  for (const key of Object.keys(manifest)) {
    assert.ok(allowedKeys.has(key), `Unexpected plugin.json property: ${key}`);
  }

  assert.equal(manifest.$schema, 'https://antigravity.google/schemas/v1/plugin.json');
  assert.equal(manifest.name, 'clouddive');
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(manifest.displayName, 'CloudDive');
  assert.doesNotMatch(manifest.displayName, /^(Antigravity|Gemini|Claude|Cursor)\b/i);
  assert.equal(manifest.version, '1.0.0');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length >= 40 && manifest.description.length <= 200);
  assert.equal(manifest.license, 'MIT');
  assert.match(manifest.homepage, /^https:\/\//);
  assert.match(manifest.repository, /^https:\/\//);
  assert.equal(typeof manifest.author?.name, 'string');
  assert.ok(manifest.author.name.length > 0);
  assert.match(manifest.author.url, /^https:\/\//);

  assert.ok(Array.isArray(manifest.suggestedPrompts));
  assert.ok(
    manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3,
    `suggestedPrompts must contain 1..3 items (got ${manifest.suggestedPrompts.length})`,
  );
  for (const prompt of manifest.suggestedPrompts) {
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.trim().length > 10);
  }

  assert.equal(manifest.logo, 'assets/logo.svg');
  const logoBuf = fs.readFileSync(path.join(PLUGIN_DIR, manifest.logo));
  const brandMarkBuf = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'brand', 'clouddive-mark.svg'));
  assert.deepEqual(logoBuf, brandMarkBuf, 'Plugin logo must reuse docs/brand/clouddive-mark.svg verbatim');
  const logoSvg = logoBuf.toString('utf8');
  assert.match(logoSvg, /viewBox="0 0 210 210"/);
  assert.doesNotMatch(logoSvg, /<script|<foreignObject|<image/i);
});

test('mcp_config.json and launch-mcp.mjs satisfy Antigravity MCP rules and tool-name length budget', () => {
  const mcpCfg = readJson('mcp_config.json');
  const servers = mcpCfg.mcpServers;
  assert.ok(servers && typeof servers === 'object');
  const serverNames = Object.keys(servers);
  assert.deepEqual(serverNames, ['clouddive']);

  const srv = servers.clouddive;
  assert.equal(srv.command, 'node');
  assert.deepEqual(srv.args, ['${PLUGIN_ROOT}/scripts/launch-mcp.mjs']);
  assert.equal(srv.env?.PLUGIN_ROOT, undefined, 'Must not duplicate PLUGIN_ROOT in env');
  assert.equal(srv.env?.PLUGIN_DATA, undefined, 'Must not duplicate PLUGIN_DATA in env');

  assert.ok(fs.existsSync(LAUNCHER_PATH), 'scripts/launch-mcp.mjs must exist');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(LAUNCHER_PATH).mode;
    assert.ok((mode & 0o111) !== 0, 'scripts/launch-mcp.mjs must be executable (0755)');
  }

  // Verify Antigravity's 64-character MCP tool name budget for all 18 CloudDive tools.
  const cliSrc = fs.readFileSync(path.join(REPO_ROOT, 'cli', 'clouddive'), 'utf8');
  const block = cliSrc.match(/MCP_TOOLS\s*=\s*\[([\s\S]*?)\n\]/);
  assert.ok(block, 'Expected MCP_TOOLS definition in cli/clouddive');
  const toolNames = [...block[1].matchAll(/"name":\s*"(clouddive_[a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(toolNames.length, 18, `Expected 18 MCP tools, found ${toolNames.length}`);
  const prefix = 'mcp_clouddive_clouddive_';
  for (const toolName of toolNames) {
    assert.ok(
      prefix.length + toolName.length <= 64,
      `Tool ${prefix}${toolName} exceeds 64-char Antigravity limit`,
    );
  }
});

test('launch-mcp.mjs boots clouddive mcp over stdio (even under minimal GUI PATH) and fails cleanly when CLI is missing', () => {
  const payload = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';

  // Run with explicit CLOUDDIVE_BIN pointing to repo cli/clouddive and minimal GUI PATH.
  const minimalEnv = {
    PATH: '/usr/bin:/bin',
    HOME: os.homedir(),
    CLOUDDIVE_BIN: path.join(REPO_ROOT, 'cli', 'clouddive'),
  };
  const okRun = spawnSync(process.execPath, [LAUNCHER_PATH], {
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
  assert.equal(listedNames.length, 18);
  for (const expected of ['clouddive_up', 'clouddive_status', 'clouddive_web_search', 'clouddive_browser', 'clouddive_handoff', 'clouddive_control', 'clouddive_overlay']) {
    assert.ok(listedNames.includes(expected), `Missing MCP tool in tools/list: ${expected}`);
  }
  const handoffTool = listedTools.find((t) => t.name === 'clouddive_handoff');
  assert.equal(handoffTool.inputSchema.properties.wait?.type, 'boolean');
  assert.ok(handoffTool.inputSchema.properties.open?.enum?.includes('window'));
  const controlTool = listedTools.find((t) => t.name === 'clouddive_control');
  assert.ok(controlTool.inputSchema.properties.owner?.enum?.includes('agent'));
  const overlayTool = listedTools.find((t) => t.name === 'clouddive_overlay');
  assert.ok(overlayTool.inputSchema.properties.type?.enum?.includes('clear'));

  // Explicit missing CLOUDDIVE_BIN reports clear error.
  const badExplicit = spawnSync(process.execPath, [LAUNCHER_PATH], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), CLOUDDIVE_BIN: '/nonexistent/clouddive-bin' },
    timeout: 10_000,
  });
  assert.notEqual(badExplicit.status, 0);
  assert.match(badExplicit.stderr, /CLOUDDIVE_BIN points to a missing file/);

  // Standalone launcher copied outside repo with empty HOME and minimal PATH fails with install hint.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-agy-launcher-'));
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
    // Only assert missing-CLI message if system /usr/local/bin or /opt/homebrew/bin doesn't also install clouddive.
    if (!fs.existsSync('/opt/homebrew/bin/clouddive') && !fs.existsSync('/usr/local/bin/clouddive')) {
      assert.notEqual(missingRun.status, 0);
      assert.match(missingRun.stderr, /CloudDive CLI was not found/);
      assert.match(missingRun.stderr, /install\.sh/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('skills/clouddive/SKILL.md, rules/AGENTS.md, README.md, and plugins/README.md meet Antigravity and hygiene standards', () => {
  const skillMd = readText('skills/clouddive/SKILL.md');
  const { name, description } = parseSkillFrontmatter(skillMd);
  assert.equal(name, 'clouddive', 'SKILL.md frontmatter name must match folder skills/clouddive');
  assert.ok(description.length >= 20 && description.length <= 1024, `SKILL.md description must be 20..1024 chars (got ${description.length})`);
  assert.match(skillMd, /Standalone Docker/i);
  assert.match(skillMd, /GitHub Codespaces/i);
  assert.match(skillMd, /rotate-token/);
  assert.match(skillMd, /mouse_down/);
  assert.match(skillMd, /sleep/);
  assert.match(skillMd, /wake/);
  assert.match(skillMd, /clouddive_up/);
  assert.match(skillMd, /do not burn an extra turn calling `clouddive_status` first/i);
  assert.match(skillMd, /clouddive_status/);
  assert.match(skillMd, /clouddive doctor/);
  assert.match(skillMd, /clouddive_handoff/);
  assert.match(skillMd, /"open":\s*"window"/);
  assert.match(skillMd, /"wait":\s*false/);
  assert.match(skillMd, /omit `url`/i);
  assert.match(skillMd, /viewerUrl/);
  assert.match(skillMd, /clouddive_control\(owner="agent"\)/);
  assert.match(skillMd, /clouddive_overlay\(type="clear"\)/);
  assert.doesNotMatch(skillMd, /and\s+`wait:\s*true`|pass[^.\n]*`wait:\s*true`/i, 'SKILL.md must not instruct blocking with wait: true');
  assert.doesNotMatch(skillMd, /clouddive_overlay\(action=/i, 'clouddive_overlay uses type="clear", not action=');
  assert.match(skillMd, /Avoid redundant `snapshot` turns/i);
  assert.match(skillMd, /batch/);
  assert.match(skillMd, /close_tab/);
  assert.doesNotMatch(skillMd, /ghost_call|ghost\.json|--orca-tab|orca-plugin\.json/i, 'Antigravity skill must exclude Cindy/Orca-specific bloat');

  const rulesMd = readText('rules/AGENTS.md');
  const ruleLines = rulesMd.trimEnd().split(/\r?\n/);
  assert.ok(ruleLines.length <= 40, `rules/AGENTS.md must stay <= 40 lines (got ${ruleLines.length})`);
  assert.ok(Buffer.byteLength(rulesMd, 'utf8') < 24_000);
  assert.match(rulesMd, /call `clouddive_up` directly/i);
  assert.match(rulesMd, /clouddive_handoff\([^)]*open="window"[^)]*wait=false\)/);
  assert.match(rulesMd, /NEVER block silently with `wait=true`/);
  assert.match(rulesMd, /Omit `url`/i);
  assert.match(rulesMd, /viewerUrl/);
  assert.match(rulesMd, /clouddive_control\(owner="agent"\)/);
  assert.match(rulesMd, /clouddive_overlay\(type="clear"\)/);
  assert.match(rulesMd, /clouddive_browser\(action="open"\)[^.\n]*refs/i);
  assert.doesNotMatch(rulesMd, /clouddive_overlay\(action=/i, 'clouddive_overlay uses type="clear", not action=');
  assert.match(rulesMd, /close_tab/);
  assert.match(rulesMd, /restoreFailed/);
  assert.match(rulesMd, /GITHUB_TOKEN/);
  assert.match(rulesMd, /CLOUDDIVE_API_TOKEN/);

  const pluginReadme = readText('README.md');
  assert.match(pluginReadme, /install\.sh/);
  assert.match(pluginReadme, /Standalone Docker/i);
  assert.match(pluginReadme, /rotate-token/);
  assert.match(pluginReadme, /mouse_down/);
  assert.match(pluginReadme, /agy plugin install/);
  assert.match(pluginReadme, /agy plugin validate --strict/);
  assert.match(pluginReadme, /antigravity-plugins-partners/);

  const pluginsIndex = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'README.md'), 'utf8');
  assert.match(pluginsIndex, /antigravity-clouddive/);
});

test('public MIT hygiene: zero credentials, private paths, or commercial/internal strings in plugins/antigravity-clouddive', () => {
  const files = walkFiles(PLUGIN_DIR);
  assert.ok(files.length >= 6);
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
    const rel = path.relative(PLUGIN_DIR, absPath);
    const content = fs.readFileSync(absPath, 'utf8');
    for (const pat of forbiddenPatterns) {
      assert.doesNotMatch(content, pat, `Forbidden pattern ${pat} matched in ${rel}`);
    }
  }
});

test('agy plugin validate --strict --json reports 0 errors and 0 warnings (when agy CLI is installed)', (t) => {
  const probe = spawnSync('agy', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('agy CLI not available on PATH');
    return;
  }

  const out = execFileSync('agy', ['plugin', 'validate', '--strict', '--json', PLUGIN_DIR], {
    encoding: 'utf8',
  });
  const report = JSON.parse(out);
  assert.equal(report.name, 'clouddive');
  assert.equal(report.manifest, 'plugin.json');
  assert.equal(report.components.mcpServers, 1);
  assert.equal(report.components.skills, 1);
  assert.equal(report.components.rules, 1);
  assert.deepEqual(report.findings, []);
});
