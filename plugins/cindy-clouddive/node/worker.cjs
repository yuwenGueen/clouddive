'use strict';

// Zero-dependency Node JSON-RPC 2.0 worker for the CloudDive Cindy plugin.
// Security invariant:
//   - NEVER reads secrets.env / shared-secrets.env or returns any token/key/password.
//   - Local file reads/writes are strictly confined inside the verified local workdir via realpathSync.
//   - Only newline-delimited JSON-RPC 2.0 messages (< 950 KiB) are written to stdout; logs go to stderr.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const ALLOWED_CONFIG_KEYS = new Set([
  'CLOUDDIVE_BACKEND',
  'CLOUDDIVE_REPO',
  'CLOUDDIVE_DEFAULT_BRANCH',
  'CLOUDDIVE_PORT',
  'CLOUDDIVE_STATE_TAG',
  'CLOUDDIVE_CPUS',
  'CLOUDDIVE_RESOLUTION',
  'CLOUDDIVE_GITHUB_MACHINE',
  'CLOUDDIVE_GITHUB_LOCATION',
  'CLOUDDIVE_BOT_MODE',
  'CLOUDDIVE_AUTO_CREATE_REPO',
  'CLOUDDIVE_SECRETS_REPO',
  'CLOUDDIVE_SECRETS_FILE',
  'CLOUDDIVE_IMAGE',
]);

const DEFAULT_MAX_FILE_BYTES = 220 * 1024; // Keeps payload safely under Cindy's 256 KiB fetch body limit
const MAX_STDOUT_LINE_BYTES = 950 * 1024;

function parseSafeEnvFile(filePath) {
  const out = {};
  if (!filePath || !fs.existsSync(filePath)) return out;
  let raw = '';
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 256 * 1024) return out;
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return out;
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!ALLOWED_CONFIG_KEYS.has(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function normalizeBackend(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'github' ? 'github' : 'cnb';
}

function buildProfileRecord(id, label, merged, sourceDir, hasLocalSecrets) {
  const repo = String(merged.CLOUDDIVE_REPO || '').trim().replace(/^\/+|\/+$/g, '');
  if (!repo || !repo.includes('/')) return null;
  const backend = normalizeBackend(merged.CLOUDDIVE_BACKEND);
  const cpusRaw = Number(merged.CLOUDDIVE_CPUS);
  const cpus = Number.isInteger(cpusRaw) && cpusRaw >= 1 && cpusRaw <= 128 ? cpusRaw : null;
  return {
    id,
    label,
    backend,
    repo,
    branch: String(merged.CLOUDDIVE_DEFAULT_BRANCH || 'main').trim() || 'main',
    port: String(merged.CLOUDDIVE_PORT || '18866').trim() || '18866',
    stateTag: String(merged.CLOUDDIVE_STATE_TAG || 'state-store').trim() || 'state-store',
    resolution: String(merged.CLOUDDIVE_RESOLUTION || '').trim(),
    cpus,
    machine: String(merged.CLOUDDIVE_GITHUB_MACHINE || '').trim(),
    location: String(merged.CLOUDDIVE_GITHUB_LOCATION || '').trim(),
    hasLocalSecrets: Boolean(hasLocalSecrets),
    source: 'local-cli',
    sourceDirName: path.basename(sourceDir),
  };
}

function listSubdirs(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function scanCloudDiveHome(customHomeDir) {
  const homeDir = customHomeDir
    ? path.resolve(String(customHomeDir))
    : path.join(os.homedir(), '.config', 'clouddive');

  if (!fs.existsSync(homeDir)) {
    return {
      ok: true,
      found: false,
      homeExists: false,
      profiles: [],
      defaults: {},
    };
  }

  const rootCfg = parseSafeEnvFile(path.join(homeDir, 'config.env'));
  const rootHasSecrets = fs.existsSync(path.join(homeDir, 'secrets.env')) || fs.existsSync(path.join(homeDir, 'shared-secrets.env'));
  const profiles = [];
  const seenIds = new Set();

  const pushProfile = (rec) => {
    if (!rec || seenIds.has(rec.id)) return;
    seenIds.add(rec.id);
    profiles.push(rec);
  };

  // 1. Root default profile
  pushProfile(buildProfileRecord('default', 'default', rootCfg, homeDir, rootHasSecrets));

  // 2. Top-level profiles/<name>
  const topProfilesDir = path.join(homeDir, 'profiles');
  for (const name of listSubdirs(topProfilesDir)) {
    const dir = path.join(topProfilesDir, name);
    const pCfg = parseSafeEnvFile(path.join(dir, 'config.env'));
    const merged = { ...rootCfg, ...pCfg };
    const hasSec = fs.existsSync(path.join(dir, 'secrets.env')) || rootHasSecrets;
    pushProfile(buildProfileRecord(name, name, merged, dir, hasSec));
  }

  // 3. Project namespaces projects/<project> and projects/<project>/profiles/<name>
  const projectsDir = path.join(homeDir, 'projects');
  for (const project of listSubdirs(projectsDir)) {
    const projDir = path.join(projectsDir, project);
    const projCfg = parseSafeEnvFile(path.join(projDir, 'config.env'));
    const projMerged = { ...rootCfg, ...projCfg };
    const projHasSec = fs.existsSync(path.join(projDir, 'secrets.env')) || rootHasSecrets;
    if (projCfg.CLOUDDIVE_REPO) {
      pushProfile(buildProfileRecord(`${project}/default`, `${project}/default`, projMerged, projDir, projHasSec));
    }
    const subProfilesDir = path.join(projDir, 'profiles');
    for (const bot of listSubdirs(subProfilesDir)) {
      const botDir = path.join(subProfilesDir, bot);
      const botCfg = parseSafeEnvFile(path.join(botDir, 'config.env'));
      const botMerged = { ...projMerged, ...botCfg };
      const botHasSec = fs.existsSync(path.join(botDir, 'secrets.env')) || projHasSec;
      const id = `${project}/${bot}`;
      pushProfile(buildProfileRecord(id, id, botMerged, botDir, botHasSec));
    }
  }

  return {
    ok: true,
    found: profiles.length > 0,
    homeExists: true,
    profiles,
    defaults: {
      backend: normalizeBackend(rootCfg.CLOUDDIVE_BACKEND),
      resolution: rootCfg.CLOUDDIVE_RESOLUTION || '',
      botMode: rootCfg.CLOUDDIVE_BOT_MODE || 'isolated',
      secretsRepo: rootCfg.CLOUDDIVE_SECRETS_REPO || '',
      secretsFile: rootCfg.CLOUDDIVE_SECRETS_FILE || '',
    },
  };
}

function isInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveConfinedPath(workdir, relPath) {
  const wd = String(workdir || '').trim();
  const rel = String(relPath || '').trim();
  if (!wd || !path.isAbsolute(wd)) {
    throw new Error('Missing or invalid absolute local workdir.');
  }
  if (!rel || path.isAbsolute(rel) || rel.includes('\0')) {
    throw new Error('localPath must be a safe relative path inside the current working directory.');
  }
  const rootReal = fs.realpathSync(wd);
  if (!fs.statSync(rootReal).isDirectory()) {
    throw new Error('workdir is not a directory.');
  }
  const candidate = path.resolve(rootReal, rel);
  const relCheck = path.relative(rootReal, candidate);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('Path traversal outside the current working directory is forbidden.');
  }
  return { rootReal, candidate, relNormalized: relCheck };
}

function readWorkdirTextFile({ workdir, localPath, maxBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const cap = Math.max(1024, Math.min(DEFAULT_MAX_FILE_BYTES, Number(maxBytes) || DEFAULT_MAX_FILE_BYTES));
  const { rootReal, candidate, relNormalized } = resolveConfinedPath(workdir, localPath);
  if (!fs.existsSync(candidate)) {
    throw new Error(`Local file not found: ${relNormalized}`);
  }
  const targetReal = fs.realpathSync(candidate);
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new Error('Symlink escaping the current working directory is forbidden.');
  }
  const stat = fs.statSync(targetReal);
  if (!stat.isFile()) {
    throw new Error(`Target is not a regular file: ${relNormalized}`);
  }
  if (stat.size > cap) {
    throw new Error(`File ${relNormalized} is ${stat.size} bytes, exceeding the ${cap}-byte text transfer limit.`);
  }
  const buf = fs.readFileSync(targetReal);
  if (buf.includes(0)) {
    throw new Error(`File ${relNormalized} appears to be binary; use the CloudDive Viewer Files tab for binary uploads.`);
  }
  return {
    ok: true,
    localPath: relNormalized,
    bytes: buf.length,
    content: buf.toString('utf8'),
  };
}

function writeWorkdirTextFile({ workdir, localPath, content } = {}) {
  if (typeof content !== 'string') {
    throw new Error('content must be a UTF-8 string.');
  }
  const buf = Buffer.from(content, 'utf8');
  if (buf.includes(0)) {
    throw new Error('Refusing to write binary (NUL byte) payload via text file transfer.');
  }
  if (buf.length > 2 * 1024 * 1024) {
    throw new Error('Downloaded file exceeds the 2 MiB local text write cap.');
  }
  const { rootReal, candidate, relNormalized } = resolveConfinedPath(workdir, localPath);
  const parentDir = path.dirname(candidate);

  // Walk existing ancestors and verify none is a symlink escaping rootReal.
  let probe = parentDir;
  while (!fs.existsSync(probe)) {
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const probeReal = fs.realpathSync(probe);
  if (probeReal !== rootReal && !isInsideRoot(rootReal, probeReal)) {
    throw new Error('Parent directory escapes the current working directory.');
  }

  fs.mkdirSync(parentDir, { recursive: true });
  const parentReal = fs.realpathSync(parentDir);
  if (parentReal !== rootReal && !isInsideRoot(rootReal, parentReal)) {
    throw new Error('Resolved parent directory escapes the current working directory.');
  }

  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${relNormalized}`);
    }
    if (lstat.isDirectory()) {
      throw new Error(`Target is a directory: ${relNormalized}`);
    }
  }

  const tmpPath = path.join(parentReal, `.clouddive-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmpPath, buf, { mode: 0o644 });
    fs.renameSync(tmpPath, path.join(parentReal, path.basename(candidate)));
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }

  return {
    ok: true,
    localPath: relNormalized,
    bytes: buf.length,
  };
}

async function handleRpcMethod(method, params) {
  switch (method) {
    case 'health/ping':
      return { ok: true, nodeVersion: process.version, platform: process.platform };
    case 'local/scan_clouddive_home':
      return scanCloudDiveHome(params?.homeDir);
    case 'local/read_workdir_file':
      return readWorkdirTextFile(params || {});
    case 'local/write_workdir_file':
      return writeWorkdirTextFile(params || {});
    default: {
      const err = new Error(`Method not found: ${method}`);
      err.rpcCode = -32601;
      throw err;
    }
  }
}

function sendJsonLine(obj) {
  const line = `${JSON.stringify(obj)}\n`;
  if (Buffer.byteLength(line, 'utf8') > MAX_STDOUT_LINE_BYTES) {
    const fallback = `${JSON.stringify({
      jsonrpc: '2.0',
      id: obj && 'id' in obj ? obj.id : null,
      error: { code: -32000, message: 'Response exceeded single-line stdio frame limit.' },
    })}\n`;
    process.stdout.write(fallback);
    return;
  }
  process.stdout.write(line);
}

function startServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      sendJsonLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const id = Object.prototype.hasOwnProperty.call(req, 'id') ? req.id : null;
    try {
      const result = await handleRpcMethod(req.method, req.params);
      if (id !== null) {
        sendJsonLine({ jsonrpc: '2.0', id, result });
      }
    } catch (err) {
      if (id !== null) {
        sendJsonLine({
          jsonrpc: '2.0',
          id,
          error: {
            code: typeof err?.rpcCode === 'number' ? err.rpcCode : -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  });
}

if (require.main === module) {
  startServer();
}

module.exports = {
  ALLOWED_CONFIG_KEYS,
  parseSafeEnvFile,
  scanCloudDiveHome,
  readWorkdirTextFile,
  writeWorkdirTextFile,
  handleRpcMethod,
};
