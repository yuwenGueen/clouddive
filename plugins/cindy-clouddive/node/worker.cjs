'use strict';

// Zero-dependency Node JSON-RPC 2.0 worker for the CloudDive Cindy plugin (v0.6.0).
// Security invariants:
//   - NEVER reads local ~/.config/clouddive/secrets.env or returns any token/key/password.
//   - Independent plugin home (~/.clouddive-plugin or CLOUDDIVE_PLUGIN_HOME) is strictly confined
//     at 0700/0600 and decoupled from ~/.config/clouddive, supporting multi-scope vaults/<scope>/.
//   - Global-inherit operations consume Host-injected `request.cindy.secrets` on manifest-allowlisted
//     methods (with optional fallback to explicitly configured default local-vault).
//   - Isolated-Vault operations (`vaultScope` !== "default") strictly ignore Host `request.cindy.secrets`,
//     read ONLY from vaults/<scope>/, and fail closed if the scoped secret is missing.
//   - `vault/proxy_fetch` enforces a hardcoded HTTPS host allowlist matching ghost.json (api.cnb.cool,
//     api.github.com, *.cnb.run, *.app.github.dev), rejects custom Host/Authorization headers and all
//     3xx redirects, injects Bearer credentials strictly inside Worker, and scrubs secrets from responses/errors.
//   - All CNB Git pushes use an isolated 0700 temp dir + 0700 GIT_ASKPASS script,
//     always cleaned up in finally, with token scrubbing on all diagnostics.
//   - CNB secret sync fails closed unless anonymous GET to the CNB API returns 401/403/404,
//     and refuses silent CLOUDDIVE_ARCHIVE_KEY rotation unless `force: true`.
//   - Local file reads/writes are strictly confined inside the verified local workdir via realpathSync.
//   - Only newline-delimited JSON-RPC 2.0 messages (< 950 KiB) are written to stdout; logs go to stderr.

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const vaultProvider = require('./vault-provider.cjs');

const PLUGIN_VERSION_DEFAULT = '0.6.0';
const ALLOWED_CNB_SYNC_ACTIONS = new Set(['sync', 'inspect', 'adopt_to_scope', 'prepare_isolated_new']);
const WORKER_INSTANCE_ID = crypto.randomUUID();
const liveInMemoryOpTokens = new Set();

function isTestOverridesAllowed(rpcContext) {
  if (rpcContext?.fromStdio === true) {
    return process.env.CLOUDDIVE_WORKER_ALLOW_TEST_OVERRIDES === '1';
  }
  return require.main !== module || process.env.CLOUDDIVE_WORKER_ALLOW_TEST_OVERRIDES === '1';
}

function hasTestOverrideParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  return Object.keys(params).some((k) => k.startsWith('_test'));
}

function readTestOverride(params, key, fallback, rpcContext) {
  if (!isTestOverridesAllowed(rpcContext)) return fallback;
  const v = params?.[key];
  return v === undefined ? fallback : v;
}

function resolveConfinedRepoFile(workDir, relPath) {
  const cleanRel = String(relPath || '').trim();
  if (!cleanRel || path.isAbsolute(cleanRel) || cleanRel.includes('\0')) {
    throw makeCodedError('INVALID_REPO_PATH', `Unsafe repository file path '${cleanRel}'.`);
  }
  const rootReal = fs.realpathSync(workDir);
  const candidate = path.resolve(rootReal, cleanRel);
  const relNormalized = path.relative(rootReal, candidate);
  if (!relNormalized || relNormalized.startsWith('..') || path.isAbsolute(relNormalized)) {
    throw makeCodedError('REPO_PATH_ESCAPE', `Repository path escapes clone root: '${cleanRel}'.`);
  }
  // Walk every segment from clone root down to leaf to reject symlinks at any level
  const segments = relNormalized.split(path.sep).filter(Boolean);
  let cur = rootReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw makeCodedError(
          'SYMLINK_FORBIDDEN',
          `SECURITY REFUSAL: Symlink detected in cloned repository path '${relNormalized}'.`,
        );
      }
      const segReal = fs.realpathSync(cur);
      if (!isInsideRoot(rootReal, segReal)) {
        throw makeCodedError(
          'SYMLINK_FORBIDDEN',
          `SECURITY REFUSAL: Resolved repository path escapes clone root: '${relNormalized}'.`,
        );
      }
    } else {
      // Also catch broken symlinks (existsSync returns false for dangling symlinks!)
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          throw makeCodedError(
            'SYMLINK_FORBIDDEN',
            `SECURITY REFUSAL: Dangling symlink detected in cloned repository path '${relNormalized}'.`,
          );
        }
      } catch (err) {
        if (err?.code === 'SYMLINK_FORBIDDEN') throw err;
      }
    }
  }
  return { rootReal, targetPath: candidate, relNormalized };
}
const ALLOWED_CHAT_PROVIDERS = new Set([
  'qwen',
  'deepseek',
  'ark',
  'zhipu',
  'openai',
  'gemini',
  'openrouter',
  'cnb',
  'custom',
]);
const ALLOWED_PROXY_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const PROXY_CNB_RUN_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cnb\.run$/i;
const PROXY_GH_DEV_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.github\.dev$/i;
const MAX_PROXY_RESPONSE_BYTES = 512 * 1024;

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

const DEFAULT_CNB_IMAGE = 'docker.cnb.cool/yuwen-gueen/clouddive:latest';
const DEFAULT_GITHUB_IMAGE = 'ghcr.io/yuwengueen/clouddive:latest';
const DEFAULT_RESOLUTION = '1920x1080';
const DEFAULT_PORT = '18866';
const DEFAULT_STATE_TAG = 'state-store';
const DEFAULT_BRANCH = 'main';
const DEFAULT_MAX_FILE_BYTES = 220 * 1024; // Keeps payload safely under Cindy's 256 KiB fetch body limit
const MAX_STDOUT_LINE_BYTES = 950 * 1024;
const RESOLUTION_RE = /^(\d{3,4})x(\d{3,4})$/i;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const SECRETS_FILE_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.ya?ml$/i;
const TEMPLATES_DIR = path.join(__dirname, '..', 'templates');

// ---------------------------------------------------------------------------
// Sanitization & Validation Helpers
// ---------------------------------------------------------------------------

function sanitizeSecretText(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

function validateRepoSlug(raw, label = 'repo') {
  const s = String(raw || '').trim().replace(/^\/+|\/+$/g, '');
  if (!s || !REPO_SLUG_RE.test(s) || s.includes('..') || s.includes(':')) {
    throw new Error(`Invalid ${label} slug '${raw}'. Expected owner/private-repo.`);
  }
  return s;
}

function validateBranch(raw) {
  const s = String(raw || DEFAULT_BRANCH).trim();
  if (!s || /[\s~^:?*[\]\\]/.test(s) || s.includes('..') || s.startsWith('-')) {
    throw new Error(`Invalid git branch '${raw}'.`);
  }
  return s;
}

function validateSecretsFilename(raw) {
  const s = String(raw || 'clouddive.yml').trim().replace(/^\/+/, '');
  if (!s || !SECRETS_FILE_RE.test(s) || s.includes('..') || s.split('/').some((p) => p.toLowerCase().startsWith('.git'))) {
    throw new Error(`Invalid CNB secrets filename '${raw}'. Expected a safe .yml path such as clouddive.yml.`);
  }
  return s;
}

function validateCpus(raw, { allowNull = false } = {}) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    if (allowNull) return null;
    throw new Error('Missing CPU count.');
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 128) {
    throw new Error(`Invalid CPU count '${raw}'. Expected integer 1..128.`);
  }
  return n;
}

function validateResolution(raw, { allowEmpty = false } = {}) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) {
    if (allowEmpty) return '';
    throw new Error('Missing resolution.');
  }
  if (s === 'default') return DEFAULT_RESOLUTION;
  if (s === 'auto') return 'auto';
  const m = RESOLUTION_RE.exec(s);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w >= 640 && w <= 3840 && h >= 480 && h <= 2160 && w % 2 === 0 && h % 2 === 0) {
      return `${w}x${h}`;
    }
  }
  throw new Error(`Invalid resolution '${raw}'. Use even WxH in 640..3840 x 480..2160 or 'auto'.`);
}

function validateSingleLine(raw, label) {
  const s = String(raw ?? '').trim();
  if (!s || /[\r\n\0]/.test(s)) {
    throw new Error(`Invalid ${label}: must be a non-empty single-line string.`);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Lossless YAML Patching & Template Rendering (aligned with cli/clouddive)
// ---------------------------------------------------------------------------

function splitLinesKeepEnds(text) {
  const raw = String(text ?? '');
  if (!raw) return [];
  const matches = raw.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) || [];
  return matches.filter((x) => x.length > 0);
}

function yamlSplitEol(line) {
  if (line.endsWith('\r\n')) return [line.slice(0, -2), '\r\n'];
  if (line.endsWith('\n')) return [line.slice(0, -1), '\n'];
  if (line.endsWith('\r')) return [line.slice(0, -1), '\r'];
  return [line, ''];
}

function yamlBlankOrComment(body) {
  const t = body.trim();
  return !t || t.startsWith('#');
}

function yamlIndent(body) {
  return body.length - body.trimStart().length;
}

function yamlBlockEnd(lines, startIdx, parentIndent, { allowSameIndentSeq = false } = {}) {
  let i = startIdx;
  while (i < lines.length) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body)) {
      i += 1;
      continue;
    }
    const ind = yamlIndent(body);
    if (ind < parentIndent) break;
    if (ind === parentIndent) {
      if (allowSameIndentSeq && body.trimStart().startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    i += 1;
  }
  return i;
}

function findCnbVscodeItemSection(lines, key) {
  let rootIdx = -1;
  let rootIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body)) continue;
    if (/^\s*["']?\$["']?\s*:\s*(?:#.*)?$/.test(body)) {
      rootIdx = i;
      rootIndent = yamlIndent(body);
      break;
    }
  }
  if (rootIdx < 0) return null;
  const rootEnd = yamlBlockEnd(lines, rootIdx + 1, rootIndent);

  let vscodeIdx = -1;
  let vscodeIndent = -1;
  for (let i = rootIdx + 1; i < rootEnd; i += 1) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body)) continue;
    const ind = yamlIndent(body);
    if (ind > rootIndent && /^\s*vscode\s*:\s*(?:#.*)?$/.test(body)) {
      vscodeIdx = i;
      vscodeIndent = ind;
      break;
    }
  }
  if (vscodeIdx < 0) return null;
  const vscodeEnd = yamlBlockEnd(lines, vscodeIdx + 1, vscodeIndent, { allowSameIndentSeq: true });

  let dashIdx = -1;
  let dashIndent = -1;
  let firstInline = '';
  for (let i = vscodeIdx + 1; i < vscodeEnd; i += 1) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body)) continue;
    const ind = yamlIndent(body);
    const m = /^(\s*)-\s*(.*)$/.exec(body);
    if (m && ind >= vscodeIndent) {
      dashIdx = i;
      dashIndent = ind;
      firstInline = m[2] || '';
      break;
    }
  }
  if (dashIdx < 0) return null;
  const itemEnd = Math.min(vscodeEnd, yamlBlockEnd(lines, dashIdx + 1, dashIndent));

  let itemKeyIndent = null;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (firstInline && !firstInline.trim().startsWith('#')) {
    itemKeyIndent = dashIndent + 2;
    const mInline = new RegExp(`^${escapedKey}\\s*:\\s*(.*)$`).exec(firstInline);
    if (mInline) {
      const secEnd = Math.min(itemEnd, yamlBlockEnd(lines, dashIdx + 1, itemKeyIndent));
      return { hdrIdx: dashIdx, keyIndent: itemKeyIndent, secEnd, valRest: mInline[1] };
    }
  }
  for (let i = dashIdx + 1; i < itemEnd; i += 1) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body)) continue;
    const ind = yamlIndent(body);
    if (itemKeyIndent === null) itemKeyIndent = ind;
    if (ind === itemKeyIndent) {
      const m = new RegExp(`^\\s*${escapedKey}\\s*:\\s*(.*)$`).exec(body);
      if (m) {
        const secEnd = Math.min(itemEnd, yamlBlockEnd(lines, i + 1, itemKeyIndent));
        return { hdrIdx: i, keyIndent: itemKeyIndent, secEnd, valRest: m[1] };
      }
    }
  }
  return null;
}

function patchCnbYamlSpec(rawYaml, { cpus = null, resolution = null } = {}) {
  const wantCpus = cpus !== null && cpus !== undefined ? validateCpus(cpus) : null;
  const wantRes = resolution !== null && resolution !== undefined && String(resolution).trim() !== ''
    ? validateResolution(resolution)
    : null;
  if (wantCpus === null && wantRes === null) {
    return { text: rawYaml, changes: [] };
  }

  const defaultEol = rawYaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = splitLinesKeepEnds(rawYaml);
  const changes = [];

  const ensureTrailingEol = (idx) => {
    const [body, eol] = yamlSplitEol(lines[idx]);
    if (!eol) lines[idx] = body + defaultEol;
  };

  const upsertMappingKey = (sectionName, targetKey, formattedValue, { rawCompare, skipIfMissingDefault = false }) => {
    const found = findCnbVscodeItemSection(lines, sectionName);
    if (!found) {
      if (skipIfMissingDefault) return false;
      throw new Error(
        `Cannot safely update .cnb.yml: missing '${sectionName}:' anchor under '$ -> vscode'. Update ${sectionName}.${targetKey} manually.`,
      );
    }
    const { hdrIdx, keyIndent, secEnd, valRest } = found;
    if (valRest.trim() && !valRest.trim().startsWith('#')) {
      throw new Error(`Cannot safely update .cnb.yml: inline '${sectionName}:' mapping is unsupported.`);
    }
    let childIndent = null;
    let lastEntryIdx = hdrIdx;
    const escapedTarget = targetKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const keyRe = new RegExp(`^(\\s*)${escapedTarget}\\s*:\\s*([^#\\r\\n]*?)(\\s*#.*)?$`);
    for (let i = hdrIdx + 1; i < secEnd; i += 1) {
      const [body, eol] = yamlSplitEol(lines[i]);
      if (yamlBlankOrComment(body)) continue;
      const ind = yamlIndent(body);
      if (childIndent === null) childIndent = ind;
      lastEntryIdx = i;
      if (ind === childIndent) {
        const m = keyRe.exec(body);
        if (m) {
          let curRaw = m[2].trim();
          if (curRaw.length >= 2 && curRaw[0] === curRaw[curRaw.length - 1] && (curRaw[0] === '"' || curRaw[0] === "'")) {
            curRaw = curRaw.slice(1, -1);
          }
          if (curRaw === rawCompare) return false;
          const commentPart = m[3] || '';
          lines[i] = `${m[1]}${targetKey}: ${formattedValue}${commentPart}${eol}`;
          return true;
        }
      }
    }
    if (skipIfMissingDefault) return false;
    const insIndent = ' '.repeat(childIndent !== null ? childIndent : keyIndent + 2);
    ensureTrailingEol(lastEntryIdx);
    lines.splice(lastEntryIdx + 1, 0, `${insIndent}${targetKey}: ${formattedValue}${defaultEol}`);
    return true;
  };

  if (wantCpus !== null) {
    if (upsertMappingKey('runner', 'cpus', String(wantCpus), { rawCompare: String(wantCpus) })) {
      changes.push('cpus');
    }
  }
  if (wantRes !== null) {
    if (
      upsertMappingKey('env', 'CLOUDDIVE_RESOLUTION', `"${wantRes}"`, {
        rawCompare: wantRes,
        skipIfMissingDefault: wantRes === DEFAULT_RESOLUTION,
      })
    ) {
      changes.push('resolution');
    }
  }
  if (changes.length === 0) return { text: rawYaml, changes: [] };
  return { text: lines.join(''), changes };
}

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function globMatchesSlug(pattern, slug) {
  const pat = String(pattern || '').trim();
  const target = String(slug || '').trim();
  if (!pat || !target) return false;
  if (pat === target) return true;
  const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(target);
}

function isExactAllowedSlug(allowSlugs, slug) {
  const target = String(slug || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!target || !Array.isArray(allowSlugs) || allowSlugs.length === 0) return false;
  for (const rawPat of allowSlugs) {
    const pat = String(rawPat || '').trim().replace(/^\/+|\/+$/g, '');
    if (!pat || pat.includes('*')) continue;
    if (pat.toLowerCase() === target) return true;
  }
  return false;
}

function extractStrictCnbVisibilityWorker(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, vis: '', raw: '', invalidType: false };
  }
  const hasLevel = Object.prototype.hasOwnProperty.call(data, 'visibility_level') && data.visibility_level !== undefined && data.visibility_level !== null;
  const hasVis = Object.prototype.hasOwnProperty.call(data, 'visibility') && data.visibility !== undefined && data.visibility !== null;
  if (!hasLevel && !hasVis) {
    return { ok: false, vis: '', raw: '', invalidType: false };
  }
  const raw = hasLevel ? data.visibility_level : data.visibility;
  if (typeof raw !== 'string') {
    return { ok: false, vis: '', raw: '', invalidType: true };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, vis: '', raw: '', invalidType: false };
  return { ok: true, vis: trimmed.toLowerCase(), raw: trimmed, invalidType: false };
}

function cnbApiJsonDirect(apiPath, cnbToken, { apiEndpoint = 'https://api.cnb.cool', timeoutMs = 10000 } = {}) {
  const targetUrl = new URL(apiPath, apiEndpoint);
  const client = targetUrl.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = client.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.cnb.api+json',
          Authorization: `Bearer ${cnbToken}`,
          'User-Agent': `CloudDive-Cindy-Plugin/${PLUGIN_VERSION_DEFAULT}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) {
          res.resume();
          reject(makeCodedError('CNB_REDIRECT_REFUSED', `SECURITY REFUSAL: CNB API returned redirect (${status}).`));
          return;
        }
        const chunks = [];
        let total = 0;
        let truncated = false;
        res.on('data', (chunk) => {
          if (total < MAX_PROXY_RESPONSE_BYTES) {
            const rem = MAX_PROXY_RESPONSE_BYTES - total;
            if (chunk.length > rem) truncated = true;
            const slice = chunk.subarray(0, rem);
            chunks.push(slice);
            total += slice.length;
          } else if (chunk.length > 0) {
            truncated = true;
          }
        });
        res.on('end', () => {
          const text = sanitizeSecretText(Buffer.concat(chunks).toString('utf8'), [cnbToken]);
          let data = null;
          if (!truncated) {
            try { data = text ? JSON.parse(text) : null; } catch {}
          }
          resolve({ status, data, body: text, truncated });
        });
      },
    );
    req.on('timeout', () => req.destroy(makeCodedError('CNB_API_TIMEOUT', 'CNB API verification request timed out.')));
    req.on('error', (err) => {
      reject(makeCodedError(err?.code || 'CNB_API_ERROR', sanitizeSecretText(`CNB API verification failed: ${err.message}`, [cnbToken])));
    });
    req.end();
  });
}

function extractScalarRepoStableIdWorker(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
  for (const cand of [data.id, data.repo_id, data.repoId]) {
    if (typeof cand === 'number' && Number.isSafeInteger(cand) && cand > 0) return String(cand);
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

function extractScalarExpectedStableIdWorker(val) {
  if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) return String(val);
  if (typeof val === 'string' && val.trim()) return val.trim();
  return '';
}

const EXACT_GIT_HEX_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function isCnbBusinessErrorPayloadWorker(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const hasNonZeroErrCode =
    data.errcode !== undefined && data.errcode !== null && data.errcode !== 0 && data.errcode !== '0';
  const hasNonZeroCode =
    data.code !== undefined && data.code !== null && data.code !== 0 && data.code !== '0';
  return Boolean(
    data.ok === false ||
      data.success === false ||
      hasNonZeroErrCode ||
      hasNonZeroCode ||
      (typeof data.error === 'string' && data.error.trim().length > 0),
  );
}

async function verifyCnbTokenAccountLogin(cnbToken, expectedAccountLogin, { apiEndpoint = 'https://api.cnb.cool', timeoutMs = 10000, requireExpectedLogin = false } = {}) {
  const expected = String(expectedAccountLogin || '').trim();
  if (!expected) {
    if (requireExpectedLogin) {
      throw makeCodedError(
        'CNB_ACCOUNT_VERIFY_REQUIRED',
        'SECURITY REFUSAL: expectedAccountLogin is required for CNB account ownership verification.',
      );
    }
    return { verified: false, login: '' };
  }
  const res = await cnbApiJsonDirect('/user', cnbToken, { apiEndpoint, timeoutMs });
  if (res.status === 401 || res.status === 403) {
    throw makeCodedError('CNB_AUTH_FAILED', `CNB token verification failed (HTTP ${res.status}).`, -32010);
  }
  if (res.status !== 200 || res.truncated || !res.data || typeof res.data !== 'object' || isCnbBusinessErrorPayloadWorker(res.data)) {
    throw makeCodedError('CNB_ACCOUNT_VERIFY_FAILED', `Failed to verify CNB token account ownership (HTTP ${res.status}${res.truncated ? ' truncated' : ''}).`);
  }
  const actual = String(res.data.username || res.data.login || '').trim();
  if (!actual || actual.toLowerCase() !== expected.toLowerCase()) {
    throw makeCodedError(
      'CNB_ACCOUNT_MISMATCH',
      `SECURITY REFUSAL: CNB Git token belongs to '${actual || '<unknown>'}', not expected account '${expected}'.`,
    );
  }
  return { verified: true, login: actual };
}

async function verifyCnbAuthenticatedPrivateRepo(
  repoSlug,
  cnbToken,
  { apiEndpoint = 'https://api.cnb.cool', timeoutMs = 10000, expectedRepoStableId = '', fieldLabel = 'secretsRepo' } = {},
) {
  const cleanRepo = validateRepoSlug(repoSlug, fieldLabel);
  const encodedPath = `/${cleanRepo.split('/').map(encodeURIComponent).join('/')}`;
  const res = await cnbApiJsonDirect(encodedPath, cnbToken, { apiEndpoint, timeoutMs });
  if (res.status === 401 || res.status === 403) {
    throw makeCodedError('CNB_AUTH_FAILED', `Authenticated privacy check failed for '${cleanRepo}' (HTTP ${res.status}).`, -32010);
  }
  if (res.truncated) {
    throw makeCodedError(
      'CNB_API_ERROR',
      `SECURITY REFUSAL: Authenticated privacy check for CNB repo '${cleanRepo}' response was truncated.`,
    );
  }
  if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
    throw makeCodedError('REPO_NOT_FOUND', `Authenticated privacy check could not inspect '${cleanRepo}' (HTTP ${res.status}).`);
  }
  if (isCnbBusinessErrorPayloadWorker(res.data)) {
    throw makeCodedError(
      'CNB_API_ERROR',
      `SECURITY REFUSAL: Authenticated privacy check for CNB repo '${cleanRepo}' returned HTTP 200 business error payload.`,
    );
  }
  const visCheck = extractStrictCnbVisibilityWorker(res.data);
  if (!visCheck.ok) {
    throw makeCodedError(
      'REPO_VISIBILITY_UNKNOWN',
      `SECURITY REFUSAL: Authenticated check for CNB repo '${cleanRepo}' returned unknown/invalid visibility.`,
    );
  }
  if (visCheck.vis !== 'private') {
    throw makeCodedError(
      'PUBLIC_REPO_REFUSED',
      `SECURITY REFUSAL: Authenticated check confirmed CNB repo '${cleanRepo}' is not Private (visibility=${visCheck.raw}).`,
    );
  }
  const repoStableId = extractScalarRepoStableIdWorker(res.data);
  const expId = String(expectedRepoStableId || '').trim();
  if (expId && (!repoStableId || repoStableId !== expId)) {
    throw makeCodedError(
      'REPO_STABLE_ID_MISMATCH',
      `SECURITY REFUSAL: Authenticated check for CNB repo '${cleanRepo}' stable ID mismatch (expected '${expId}', got '${repoStableId || '<missing>'}').`,
    );
  }
  return { private: true, visibility: visCheck.raw, repoStableId };
}

function mergeCnbSecretsYaml(existingYaml = '', updates = {}, { allowSlugs = [], isNewFile = false, force = false } = {}) {
  const raw = String(existingYaml || '');
  if (/^(?:---|\.\.\.|['"]allow_slugs['"]\s*:)/m.test(raw)) {
    throw new Error('Unsupported YAML document markers or quoted allow_slugs in CNB secrets file.');
  }
  if ((raw.match(/^allow_slugs\s*:/gm) || []).length > 1) {
    throw new Error('Duplicate allow_slugs entries detected in CNB secrets file; please review manually.');
  }
  if (/^allow_slugs[ \t]*:[ \t]*(?:\[.*$|[&*!{>|])/m.test(raw)) {
    const flowOk = /^allow_slugs[ \t]*:[ \t]*\[[^\]\n]*\][ \t]*(?:#.*)?\r?$/m.test(raw);
    if (!flowOk) {
      throw new Error('Complex allow_slugs YAML structure detected; please review manually.');
    }
  }
  if (/^["'](?:CLOUDDIVE_API_TOKEN|CLOUDDIVE_ARCHIVE_KEY)["']\s*:/m.test(raw)) {
    throw new Error('Quoted CLOUDDIVE_API_TOKEN or CLOUDDIVE_ARCHIVE_KEY in CNB secrets file; please review manually.');
  }

  // Archive key rotation guard: never silently overwrite an existing different archive key!
  if (!force && updates && updates.CLOUDDIVE_ARCHIVE_KEY) {
    const akMatches = raw.matchAll(/^CLOUDDIVE_ARCHIVE_KEY[ \t]*:(.*)$/gm);
    for (const m of akMatches) {
      const oldKey = unquoteYamlScalar(String(m[1] || '').replace(/\s+#.*$/, '').trim());
      if (oldKey && oldKey !== updates.CLOUDDIVE_ARCHIVE_KEY && !/^<[^>]+>$/.test(oldKey)) {
        throw new Error(
          'SECURITY REFUSAL: Existing CLOUDDIVE_ARCHIVE_KEY in CNB secrets differs from your local archive key. ' +
            'Restore the original archive key in Settings before syncing, or explicitly pass force=true after backing up archives.',
        );
      }
    }
  }

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  let lines = raw ? splitLinesKeepEnds(raw) : [];
  if (lines.length === 0 && isNewFile) {
    lines.push(`# CloudDive desktop secrets (managed by CloudDive Cindy Plugin)${eol}`);
  }

  let changed = false;

  for (const allowSlug of allowSlugs) {
    if (!allowSlug) continue;
    let allowIdx = -1;
    let allowRest = '';
    for (let idx = 0; idx < lines.length; idx += 1) {
      const [body] = yamlSplitEol(lines[idx]);
      if (yamlBlankOrComment(body)) continue;
      if (yamlIndent(body) === 0) {
        const m = /^allow_slugs\s*:\s*(.*)$/.exec(body);
        if (m) {
          allowIdx = idx;
          allowRest = m[1].trim();
          break;
        }
      }
    }
    if (allowIdx < 0) {
      if (isNewFile || lines.length > 0) {
        let ins = 0;
        while (ins < lines.length && yamlSplitEol(lines[ins])[0].trim().startsWith('#')) ins += 1;
        lines.splice(ins, 0, `allow_slugs: [${JSON.stringify(allowSlug)}]${eol}`);
        changed = true;
      }
    } else {
      const flowM = /^\[(.*)\](?:\s*#.*)?$/.exec(allowRest);
      if (flowM) {
        const existingSlugs = flowM[1]
          .split(',')
          .map((x) => unquoteYamlScalar(x))
          .filter(Boolean);
        if (!existingSlugs.some((p) => globMatchesSlug(p, allowSlug))) {
          const nextList = [...existingSlugs, allowSlug].map((x) => JSON.stringify(x)).join(', ');
          const [, leol] = yamlSplitEol(lines[allowIdx]);
          lines[allowIdx] = `allow_slugs: [${nextList}]${leol || eol}`;
          changed = true;
        }
      } else if (!allowRest || allowRest.startsWith('#')) {
        const endIdx = yamlBlockEnd(lines, allowIdx + 1, 0, { allowSameIndentSeq: true });
        const existingSlugs = [];
        let itemIndent = '  ';
        let lastItemIdx = allowIdx;
        for (let i = allowIdx + 1; i < endIdx; i += 1) {
          const [body] = yamlSplitEol(lines[i]);
          if (yamlBlankOrComment(body)) continue;
          const im = /^(\s*)-\s+(.*)$/.exec(body);
          if (im) {
            itemIndent = im[1];
            lastItemIdx = i;
            existingSlugs.push(unquoteYamlScalar(im[2].replace(/\s+#.*$/, '')));
          }
        }
        if (!existingSlugs.some((p) => globMatchesSlug(p, allowSlug))) {
          const [lb, le] = yamlSplitEol(lines[lastItemIdx]);
          if (!le) lines[lastItemIdx] = lb + eol;
          lines.splice(lastItemIdx + 1, 0, `${itemIndent}- ${JSON.stringify(allowSlug)}${eol}`);
          changed = true;
        }
      } else {
        const single = unquoteYamlScalar(allowRest.replace(/\s+#.*$/, ''));
        if (!globMatchesSlug(single, allowSlug)) {
          const [, leol] = yamlSplitEol(lines[allowIdx]);
          lines[allowIdx] = `allow_slugs: [${JSON.stringify(single)}, ${JSON.stringify(allowSlug)}]${leol || eol}`;
          changed = true;
        }
      }
    }
  }

  const remaining = {};
  for (const [k, v] of Object.entries(updates || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid YAML env key '${k}'.`);
    }
    remaining[k] = v === null || v === undefined ? null : String(v);
  }

  const handled = new Set();
  let i = 0;
  while (i < lines.length) {
    const [body, leol] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body) || body.startsWith(' ') || body.startsWith('\t')) {
      i += 1;
      continue;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/.exec(body);
    if (!m) {
      i += 1;
      continue;
    }
    const key = m[1];
    if (handled.has(key)) {
      lines.splice(i, 1);
      changed = true;
      continue;
    }
    if (!(key in remaining)) {
      i += 1;
      continue;
    }
    const nextVal = remaining[key];
    delete remaining[key];
    handled.add(key);
    if (nextVal === null) {
      lines.splice(i, 1);
      changed = true;
      continue;
    }
    const formatted = `${key}: ${JSON.stringify(nextVal)}`;
    const curVal = unquoteYamlScalar(m[2].trim());
    if (curVal !== nextVal || body !== formatted) {
      lines[i] = `${formatted}${leol || eol}`;
      changed = true;
    }
    i += 1;
  }

  const toAppend = Object.entries(remaining)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}${eol}`);
  if (toAppend.length > 0) {
    if (lines.length > 0) {
      const [lb, le] = yamlSplitEol(lines[lines.length - 1]);
      if (!le) lines[lines.length - 1] = lb + eol;
    }
    lines = lines.concat(toAppend);
    changed = true;
  }

  const text = lines.join('');
  return { text, changed: changed || text !== raw };
}

function parseStrictYamlSimpleScalar(rawVal, { allowEmptyQuoted = false } = {}) {
  const s = String(rawVal || '').trim();
  if (!s) return { ok: false, value: '' };
  if (s.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?$/.exec(s);
    if (!m) return { ok: false, value: '' };
    let val;
    try {
      val = JSON.parse(`"${m[1]}"`);
    } catch {
      return { ok: false, value: '' };
    }
    if (typeof val !== 'string' || (!allowEmptyQuoted && !val.trim())) return { ok: false, value: '' };
    return { ok: true, value: val };
  }
  if (s.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(s);
    if (!m) return { ok: false, value: '' };
    const val = m[1].replace(/''/g, "'");
    if (!allowEmptyQuoted && !val.trim()) return { ok: false, value: '' };
    return { ok: true, value: val };
  }
  // Unquoted plain scalar: forbid YAML anchors/aliases/tags/block-scalars/flow/directives/explicit-keys/quotes/nested-map colons!
  if (/^[&*!{}>|?:%@`\[\],]/.test(s)) return { ok: false, value: '' };
  const stripped = s.replace(/[ \t]+#.*$/, '').trim();
  if (!stripped) return { ok: false, value: '' };
  if (/^[&*!{}>|?:%@`\[\],]/.test(stripped)) return { ok: false, value: '' };
  if (/(?:^|[ \t])[&*!{}>|?%@`\[\]]/.test(stripped)) return { ok: false, value: '' };
  if (/:(?:[ \t]|$)/.test(stripped)) return { ok: false, value: '' };
  if (/["'\t\r\n]/.test(stripped)) return { ok: false, value: '' };
  return { ok: true, value: stripped };
}

function assertExistingSecretsAllowSlugsExact(rawYaml, expectedRunnerRepo) {
  const raw = String(rawYaml || '');
  const wantNorm = String(expectedRunnerRepo || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!wantNorm) {
    throw makeCodedError('REPO_STABLE_ID_MISSING', 'SECURITY REFUSAL: runnerRepo is required to verify existing allow_slugs.');
  }
  // Round 10 P0: Strict full-file line-by-line whitelist root mapping validator!
  // Every non-blank/non-comment line MUST be EITHER:
  //   1) A unique simple top-level scalar key-value `^[A-Za-z_][A-Za-z0-9_]*:[ \t]*...$`
  //      (only `allow_slugs` may accept a single-line flow list `[...]` or indented `- slug` block items); OR
  //   2) An indented simple sequence item `^[ \t]+-[ \t]+<plain-or-quoted-slug>` immediately following `allow_slugs:`.
  // Rejects `? allow_slugs`, `: ["acme/other"]`, `---`/`...`, `%YAML`, `<<`, `&`/`*`, `!`, `|`/`>`, `{...}`,
  // duplicate root keys, or ANY unrecognized line or unexpected indentation -> EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN (0 commits)!
  const lines = splitLinesKeepEnds(raw);
  const seenRootKeys = new Set();
  let allowKeyCount = 0;
  let inAllowSlugsBlock = false;
  const parsedSlugs = [];

  for (let i = 0; i < lines.length; i += 1) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body)) continue;

    if (body.startsWith(' ') || body.startsWith('\t')) {
      if (!inAllowSlugsBlock) {
        throw makeCodedError(
          'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
          `SECURITY REFUSAL: Existing CNB secrets file has unexpected indented line ${i + 1} outside allow_slugs block; refusing to update secrets (0 commits).`,
        );
      }
      const im = /^[ \t]+-[ \t]+(.*)$/.exec(body);
      if (!im) {
        throw makeCodedError(
          'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
          `SECURITY REFUSAL: Existing CNB secrets file has invalid indented syntax under allow_slugs at line ${i + 1}; refusing to update secrets (0 commits).`,
        );
      }
      const itemParsed = parseStrictYamlSimpleScalar(im[1], { allowEmptyQuoted: false });
      if (!itemParsed.ok) {
        throw makeCodedError(
          'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
          `SECURITY REFUSAL: Existing CNB secrets file has unsupported/empty allow_slugs item at line ${i + 1}; refusing to update secrets (0 commits).`,
        );
      }
      parsedSlugs.push(itemParsed.value);
      continue;
    }

    // Column-0 non-blank/non-comment line: close any prior allow_slugs block and enforce strict root key whitelist!
    inAllowSlugsBlock = false;
    const mRoot = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*:(.*)$/.exec(body);
    if (!mRoot) {
      throw makeCodedError(
        'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
        `SECURITY REFUSAL: Existing CNB secrets file contains unsupported YAML syntax at line ${i + 1} (explicit key '? ...', ': ...', directive, doc marker, quoted/merge key, or non-mapping); refusing to update secrets (0 commits).`,
      );
    }
    const key = mRoot[1];
    const rest = mRoot[2].trim();
    if (seenRootKeys.has(key) || (key.toLowerCase() === 'allow_slugs' && allowKeyCount > 0)) {
      throw makeCodedError(
        'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
        `SECURITY REFUSAL: Existing CNB secrets file contains duplicate root key '${key}' at line ${i + 1}; refusing to update secrets (0 commits).`,
      );
    }
    seenRootKeys.add(key);

    if (key === 'allow_slugs') {
      allowKeyCount += 1;
      if (!rest || rest.startsWith('#')) {
        inAllowSlugsBlock = true;
      } else if (rest.startsWith('[')) {
        const flowM = /^\[([^\]\[\{\}\n]*)\](?:[ \t]*#.*)?$/.exec(rest);
        if (!flowM) {
          throw makeCodedError(
            'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
            `SECURITY REFUSAL: Existing CNB secrets file has malformed or unsupported flow allow_slugs at line ${i + 1}; refusing to update secrets (0 commits).`,
          );
        }
        const inner = flowM[1].trim();
        if (!inner) {
          throw makeCodedError(
            'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
            `SECURITY REFUSAL: Existing CNB secrets file has empty allow_slugs: [] at line ${i + 1}; refusing to update secrets (0 commits).`,
          );
        }
        for (const rawItem of inner.split(',')) {
          const itemParsed = parseStrictYamlSimpleScalar(rawItem, { allowEmptyQuoted: false });
          if (!itemParsed.ok) {
            throw makeCodedError(
              'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
              `SECURITY REFUSAL: Existing CNB secrets file contains invalid/empty allow_slugs entry at line ${i + 1}; refusing to update secrets (0 commits).`,
            );
          }
          parsedSlugs.push(itemParsed.value);
        }
      } else {
        const singleParsed = parseStrictYamlSimpleScalar(rest, { allowEmptyQuoted: false });
        if (!singleParsed.ok) {
          throw makeCodedError(
            'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
            `SECURITY REFUSAL: Existing CNB secrets file uses unsupported YAML value syntax for allow_slugs at line ${i + 1}; refusing to update secrets (0 commits).`,
          );
        }
        parsedSlugs.push(singleParsed.value);
      }
      continue;
    }

    // All non-allow_slugs root keys MUST be simple single-line scalars (reject anchors &, aliases *, tags !, block scalars |/>, flow maps/lists, or empty nested blocks)
    const valParsed = parseStrictYamlSimpleScalar(rest, { allowEmptyQuoted: true });
    if (!valParsed.ok) {
      throw makeCodedError(
        'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
        `SECURITY REFUSAL: Existing CNB secrets file uses unsupported YAML value syntax for root key '${key}' at line ${i + 1}; refusing to update secrets (0 commits).`,
      );
    }
  }

  if (allowKeyCount !== 1 || parsedSlugs.length === 0) {
    throw makeCodedError(
      'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
      'SECURITY REFUSAL: Existing CNB secrets file is missing explicit allow_slugs (empty/unrestricted); refusing to update secrets (0 commits).',
    );
  }
  for (const slug of parsedSlugs) {
    const clean = String(slug || '').trim().replace(/^\/+|\/+$/g, '');
    if (!clean || /[*?\s]/.test(clean) || clean.toLowerCase() !== wantNorm) {
      throw makeCodedError(
        'EXISTING_BROAD_ALLOW_SLUGS_FORBIDDEN',
        `SECURITY REFUSAL: Existing CNB secrets file authorizes wildcard or broader target slug '${clean || '<empty>'}' outside verified runnerRepo '${expectedRunnerRepo}'; refusing to modify or update secrets (0 commits).`,
      );
    }
  }
}

function readBundledTemplate(name) {
  const full = path.join(TEMPLATES_DIR, name);
  return fs.readFileSync(full, 'utf8');
}

function renderCnbBootstrapFiles({
  image = DEFAULT_CNB_IMAGE,
  secretsFileUrl,
  port = DEFAULT_PORT,
  stateTag = DEFAULT_STATE_TAG,
  cpus = 4,
  resolution = DEFAULT_RESOLUTION,
} = {}) {
  const cleanImage = validateSingleLine(image || DEFAULT_CNB_IMAGE, 'image');
  const cleanUrl = validateSingleLine(secretsFileUrl, 'secretsFileUrl');
  const cleanPort = validateSingleLine(port || DEFAULT_PORT, 'port');
  const cleanTag = validateSingleLine(stateTag || DEFAULT_STATE_TAG, 'stateTag');
  const cleanCpus = validateCpus(cpus ?? 4);
  const cleanRes = validateResolution(resolution || DEFAULT_RESOLUTION, { allowEmpty: true }) || DEFAULT_RESOLUTION;

  let cnbYml = readBundledTemplate('cnb.yml');
  cnbYml = cnbYml.replace(/^(\s*image:\s*).*$/m, `$1${cleanImage}`);
  cnbYml = cnbYml.replace(/^(\s*-\s*)https:\/\/cnb\.cool\/.*$/m, `$1${cleanUrl}`);
  cnbYml = cnbYml.replace(/^(\s*CLOUDDIVE_PORT:\s*)"18866"$/m, `$1"${cleanPort}"`);
  cnbYml = cnbYml.replace(/^(\s*CLOUDDIVE_STATE_TAG:\s*).*$/m, `$1"${cleanTag}"`);

  const patched = patchCnbYamlSpec(cnbYml, {
    cpus: cleanCpus,
    resolution: cleanRes !== DEFAULT_RESOLUTION ? cleanRes : null,
  });
  cnbYml = patched.text.endsWith('\n') ? patched.text : `${patched.text}\n`;

  let webTrigger = readBundledTemplate('web_trigger.yml').replaceAll(DEFAULT_CNB_IMAGE, cleanImage);
  if (!webTrigger.endsWith('\n')) webTrigger += '\n';

  let apiTrigger = readBundledTemplate('api_trigger.yml').replaceAll(DEFAULT_CNB_IMAGE, cleanImage);
  if (!apiTrigger.endsWith('\n')) apiTrigger += '\n';

  return {
    '.cnb.yml': cnbYml,
    '.cnb/web_trigger.yml': webTrigger,
    '.cnb/api_trigger.yml': apiTrigger,
  };
}

function renderGithubDevcontainerJson({
  image = DEFAULT_GITHUB_IMAGE,
  port = DEFAULT_PORT,
  stateTag = DEFAULT_STATE_TAG,
  resolution = DEFAULT_RESOLUTION,
} = {}) {
  const cleanImage = validateSingleLine(image || DEFAULT_GITHUB_IMAGE, 'image');
  const cleanPort = validateSingleLine(port || DEFAULT_PORT, 'port');
  const portInt = Number(cleanPort);
  if (!Number.isInteger(portInt) || portInt < 1 || portInt > 65535) {
    throw new Error(`Invalid port '${port}'.`);
  }
  const cleanTag = validateSingleLine(stateTag || DEFAULT_STATE_TAG, 'stateTag');
  const cleanRes = validateResolution(resolution || DEFAULT_RESOLUTION, { allowEmpty: true }) || DEFAULT_RESOLUTION;

  const data = JSON.parse(readBundledTemplate('devcontainer.json'));
  data.image = cleanImage;
  data.forwardPorts = [portInt];
  const prevAttrs = data.portsAttributes && typeof data.portsAttributes === 'object' ? data.portsAttributes : {};
  const portAttr = prevAttrs[cleanPort] || prevAttrs[DEFAULT_PORT] || {
    label: 'CloudDive Authenticated Gateway',
    onAutoForward: 'silent',
    visibility: 'public',
  };
  data.portsAttributes = { [cleanPort]: portAttr };
  const cenv = data.containerEnv && typeof data.containerEnv === 'object' ? data.containerEnv : {};
  cenv.CLOUDDIVE_BACKEND = 'github';
  cenv.CLOUDDIVE_PORT = cleanPort;
  cenv.CLOUDDIVE_STATE_TAG = cleanTag;
  if (cleanRes && cleanRes !== DEFAULT_RESOLUTION) {
    cenv.CLOUDDIVE_RESOLUTION = cleanRes;
  }
  data.containerEnv = cenv;
  return `${JSON.stringify(data, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Isolated CNB Git Runner (0700 temp dir + GIT_ASKPASS)
// ---------------------------------------------------------------------------

function findExecutableOnPath(binName) {
  const pathVal = process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

function verifyCnbAnonymousDenied(repoSlug, { apiEndpoint = 'https://api.cnb.cool', timeoutMs = 8000 } = {}) {
  const encodedPath = `/${repoSlug.split('/').map(encodeURIComponent).join('/')}`;
  const targetUrl = new URL(encodedPath, apiEndpoint);
  const client = targetUrl.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = client.request(
      targetUrl,
      {
        method: 'GET',
        headers: { Accept: 'application/vnd.cnb.api+json' },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        const code = Number(res.statusCode || 0);
        if (code === 401 || code === 403 || code === 404) {
          resolve({ denied: true, status: code });
        } else {
          reject(
            new Error(
              `SECURITY REFUSAL: Anonymous access to '${repoSlug}' was not denied (HTTP ${code}). Refusing to push secrets.`,
            ),
          );
        }
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Anonymous privacy check timed out.'));
    });
    req.on('error', (err) => {
      reject(new Error(`SECURITY REFUSAL: Could not verify anonymous privacy denial for '${repoSlug}': ${err.message}`));
    });
    req.end();
  });
}

function withCnbGitSession({ cnbToken, secretValues = [] }, fn) {
  const gitBin = findExecutableOnPath('git');
  if (!gitBin) {
    throw new Error('git CLI is required on PATH to push configuration to your private CNB repository.');
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-cindy-git-'));
  const askpassPath = path.join(tmpRoot, 'askpass.sh');
  const allSecrets = [cnbToken, ...secretValues].filter(Boolean);
  try {
    try { fs.chmodSync(tmpRoot, 0o700); } catch {}
    const script =
      '#!/bin/sh\n' +
      'case "$1" in\n' +
      '  *Username*|*username*) printf \'%s\\n\' "cnb" ;;\n' +
      '  *) printf \'%s\\n\' "$CLOUDDIVE_GIT_ASKPASS_TOKEN" ;;\n' +
      'esac\n';
    fs.writeFileSync(askpassPath, script, { mode: 0o700 });
    try { fs.chmodSync(askpassPath, 0o700); } catch {}

    const baseEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith('GIT_')) baseEnv[k] = v;
    }
    const gitEnv = {
      ...baseEnv,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'https:file:http',
      GIT_CONFIG_GLOBAL: os.devnull,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: askpassPath,
      CLOUDDIVE_GIT_ASKPASS_TOKEN: cnbToken,
    };

    const runGit = (gitArgs, { cwd = tmpRoot, check = true, timeout = 60000 } = {}) => {
      const res = spawnSync(
        gitBin,
        ['-c', 'credential.helper=', '-c', 'http.followRedirects=false', ...gitArgs],
        {
          cwd,
          env: gitEnv,
          encoding: 'utf8',
          timeout,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      if (res.error) {
        throw new Error(`git ${gitArgs[0]} failed: ${sanitizeSecretText(res.error.message, allSecrets)}`);
      }
      if (check && res.status !== 0) {
        const detail = sanitizeSecretText(String(res.stderr || res.stdout || '').trim().slice(0, 400), allSecrets);
        throw new Error(`git ${gitArgs[0]} failed (rc=${res.status}): ${detail}`);
      }
      return res;
    };

    return fn({ tmpRoot, runGit });
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

function buildCnbRemoteUrl(repoSlug, overrideBaseUrl = '') {
  const cleanRepo = validateRepoSlug(repoSlug);
  const override = String(overrideBaseUrl || '').trim().replace(/\/+$/, '');
  if (override) {
    const parsed = new URL(override);
    if (parsed.protocol !== 'file:' && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Unsafe CNB Git remote override.');
    }
    if (parsed.username || parsed.password) {
      throw new Error('Git remote URL must not embed credentials.');
    }
    return `${override}/${cleanRepo}.git`;
  }
  return `https://cnb.cool/${cleanRepo}.git`;
}

function findExactRemoteHeadOid(lsRemoteStdout, branch) {
  const targetRef = `refs/heads/${branch}`;
  const oidRe = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
  for (const rawLine of String(lsRemoteStdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const oid = line.slice(0, tabIdx).trim();
    const ref = line.slice(tabIdx + 1).trim();
    if (ref === targetRef && oidRe.test(oid)) {
      return oid.toLowerCase();
    }
  }
  return '';
}

function opCnbBootstrapRepo(params, secrets, rpcContext = null) {
  const cnbToken = String(secrets?.cnb_git_token || '').trim();
  if (!cnbToken) {
    const err = new Error('CNB Git token (cnb_git_token) is not configured. Re-save your CNB Token in CloudDive Settings once to enable Git bootstrap & spec sync.');
    err.rpcCode = -32010;
    throw err;
  }
  const repo = validateRepoSlug(params?.repo, 'repo');
  const branch = validateBranch(params?.branch || DEFAULT_BRANCH);
  const secretsFileUrl = validateSingleLine(params?.secretsFileUrl, 'secretsFileUrl');
  if (!secretsFileUrl.startsWith('https://cnb.cool/')) {
    throw new Error('secretsFileUrl must start with https://cnb.cool/.');
  }
  const cpus = validateCpus(params?.cpus ?? 4);
  const resolution = validateResolution(params?.resolution || DEFAULT_RESOLUTION, { allowEmpty: true }) || DEFAULT_RESOLUTION;
  const port = validateSingleLine(params?.port || DEFAULT_PORT, 'port');
  const stateTag = validateSingleLine(params?.stateTag || DEFAULT_STATE_TAG, 'stateTag');
  const image = validateSingleLine(params?.image || DEFAULT_CNB_IMAGE, 'image');
  const allowCreateBranch = params?.allowCreateBranch === true;
  const isNewlyCreatedRepo = params?.isNewlyCreatedRepo === true;
  const remoteUrl = buildCnbRemoteUrl(repo, readTestOverride(params, '_testGitBaseUrl', '', rpcContext));
  const beforePushHook = readTestOverride(params, '_testBeforePush', null, rpcContext);

  const files = renderCnbBootstrapFiles({ image, secretsFileUrl, port, stateTag, cpus, resolution });
  if (isNewlyCreatedRepo) {
    files['.gitignore'] = '/.clouddive/\n';
  }

  return withCnbGitSession({ cnbToken }, ({ tmpRoot, runGit }) => {
    const exactRef = `refs/heads/${branch}`;
    const lsProc = runGit(['ls-remote', '--heads', remoteUrl, exactRef], { check: false });
    if (lsProc.status !== 0) {
      const detail = sanitizeSecretText(String(lsProc.stderr || lsProc.stdout || '').trim().slice(0, 320), [cnbToken]);
      throw new Error(`Failed to inspect CNB git remote for '${repo}': ${detail}`);
    }
    const workDir = path.join(tmpRoot, 'repo');
    const expectedOldOid = findExactRemoteHeadOid(lsProc.stdout, branch);
    const hasRemoteBranch = Boolean(expectedOldOid);
    if (isNewlyCreatedRepo && hasRemoteBranch) {
      throw makeCodedError(
        'UNEXPECTED_EXISTING_TEMPLATE',
        `SECURITY REFUSAL: Newly created repo '${repo}' unexpectedly already has branch '${branch}' (${expectedOldOid}); aborting bootstrap without skipping or overwriting.`,
      );
    }
    if (hasRemoteBranch) {
      // Exact branch fetch + OID verification: physically prevents cloning a same-named tag or suffix branch!
      fs.mkdirSync(workDir, { recursive: true });
      runGit(['init'], { cwd: workDir });
      runGit(['remote', 'add', 'origin', remoteUrl], { cwd: workDir });
      runGit(['fetch', '--depth', '1', 'origin', `+${exactRef}:refs/remotes/origin/${branch}`], { cwd: workDir });
      const fetchedOid = String(runGit(['rev-parse', 'FETCH_HEAD'], { cwd: workDir }).stdout || '').trim().toLowerCase();
      if (fetchedOid !== expectedOldOid) {
        throw makeCodedError(
          'BRANCH_OID_MISMATCH',
          `Fetched OID (${fetchedOid}) for '${exactRef}' did not match preflight OID (${expectedOldOid}); aborting bootstrap.`,
        );
      }
      runGit(['checkout', '-B', branch, expectedOldOid], { cwd: workDir });
    } else if (allowCreateBranch) {
      fs.mkdirSync(workDir, { recursive: true });
      runGit(['init'], { cwd: workDir });
      runGit(['checkout', '-B', branch], { cwd: workDir });
      runGit(['remote', 'add', 'origin', remoteUrl], { cwd: workDir });
    } else {
      throw makeCodedError(
        'BRANCH_NOT_FOUND_AT_BOOTSTRAP',
        `Target branch '${branch}' does not exist on '${repo}' and allowCreateBranch is false; refusing to create a new branch.`,
      );
    }

    const written = [];
    for (const [relPath, content] of Object.entries(files)) {
      const { targetPath: target } = resolveConfinedRepoFile(workDir, relPath);
      if (fs.existsSync(target)) {
        if (isNewlyCreatedRepo) {
          throw makeCodedError(
            'UNEXPECTED_EXISTING_TEMPLATE',
            `SECURITY REFUSAL: Newly created repo '${repo}' unexpectedly already contains '${relPath}'; aborting bootstrap.`,
          );
        }
        if (hasRemoteBranch) continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      resolveConfinedRepoFile(workDir, relPath);
      fs.writeFileSync(target, content, 'utf8');
      written.push(relPath);
    }

    if (written.length === 0) {
      return {
        ok: true,
        repo,
        branch,
        written: [],
        skippedExisting: true,
        gitignoreStatus: isNewlyCreatedRepo ? 'skipped_existing' : 'not_applicable',
      };
    }

    runGit(['add', ...written], { cwd: workDir });
    runGit(
      [
        '-c', 'commit.gpgsign=false',
        '-c', 'core.autocrlf=false',
        '-c', 'user.name=CloudDive',
        '-c', 'user.email=clouddive@noreply.local',
        'commit', '-m', 'chore: bootstrap CloudDive .cnb.yml and CNB web triggers',
      ],
      { cwd: workDir },
    );

    if (typeof beforePushHook === 'function') {
      beforePushHook({ repo, branch, exactRef, expectedOldOid, hasRemoteBranch, workDir });
    }

    if (hasRemoteBranch) {
      // CAS push: refuses to recreate a deleted branch or overwrite concurrent commits!
      runGit(['push', `--force-with-lease=${exactRef}:${expectedOldOid}`, 'origin', `HEAD:${exactRef}`], { cwd: workDir });
    } else {
      // CAS create-only push: succeeds ONLY if target branch still does not exist on remote!
      runGit(['push', `--force-with-lease=${exactRef}:`, 'origin', `HEAD:${exactRef}`], { cwd: workDir });
    }
    const commitOid = String(runGit(['rev-parse', 'HEAD'], { cwd: workDir }).stdout || '').trim().toLowerCase();
    const tplProc = runGit(['rev-parse', 'HEAD:.cnb.yml'], { cwd: workDir, check: false });
    const templateSha = tplProc.status === 0 ? String(tplProc.stdout || '').trim().toLowerCase() : '';
    return {
      ok: true,
      repo,
      branch,
      written,
      skippedExisting: false,
      commitOid,
      templateSha,
      gitignoreStatus: written.includes('.gitignore') ? 'created' : (isNewlyCreatedRepo ? 'skipped_existing' : 'not_applicable'),
    };
  });
}

function sha256Fingerprint8(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 8);
}

function constantTimeEqualSecrets(a, b) {
  const sa = String(a ?? '').trim();
  const sb = String(b ?? '').trim();
  if (!sa || !sb) return false;
  const da = crypto.createHash('sha256').update(sa, 'utf8').digest();
  const db = crypto.createHash('sha256').update(sb, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

function stripInlineYamlComment(rawVal) {
  const s = String(rawVal ?? '').trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < s.length; i += 1) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (s[i] === '\\') {
        escaped = true;
        continue;
      }
      if (s[i] === '"') return s.slice(0, i + 1);
    }
    return s;
  }
  if (s.startsWith("'")) {
    for (let i = 1; i < s.length; i += 1) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          i += 1;
          continue;
        }
        return s.slice(0, i + 1);
      }
    }
    return s;
  }
  return s.replace(/\s+#.*$/, '').trim();
}

function parseCnbSecretsYaml(rawYaml = '') {
  const raw = String(rawYaml || '');
  const lines = splitLinesKeepEnds(raw);
  let apiToken = '';
  let archiveKey = '';
  const allowSlugs = [];
  let allowSlugsKeyCount = 0;
  let duplicateAllowSlugs = false;

  for (let i = 0; i < lines.length; i += 1) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body) || body.startsWith(' ') || body.startsWith('\t')) continue;

    // P1-2: Reject quoted allow_slugs keys or YAML multi-doc separators in secrets files
    if (/^(?:---|\.\.\.)(?:\s|$)/.test(body) || /^["']allow_slugs["'][ \t]*:/.test(body)) {
      duplicateAllowSlugs = true;
      continue;
    }

    const mTok = /^CLOUDDIVE_API_TOKEN[ \t]*:(.*)$/.exec(body);
    if (mTok && !apiToken) {
      const parsed = unquoteYamlScalar(stripInlineYamlComment(mTok[1]));
      if (parsed && !/^<[^>]+>$/.test(parsed)) apiToken = parsed;
      continue;
    }
    const mAk = /^CLOUDDIVE_ARCHIVE_KEY[ \t]*:(.*)$/.exec(body);
    if (mAk && !archiveKey) {
      const parsed = unquoteYamlScalar(stripInlineYamlComment(mAk[1]));
      if (parsed && !/^<[^>]+>$/.test(parsed)) archiveKey = parsed;
      continue;
    }
    const mAllow = /^allow_slugs[ \t]*:(.*)$/.exec(body);
    if (mAllow) {
      allowSlugsKeyCount += 1;
      if (allowSlugsKeyCount > 1) {
        // P1-2: Duplicate allow_slugs keys MUST NEVER be unioned; Fail-Closed!
        duplicateAllowSlugs = true;
        continue;
      }
      const rest = mAllow[1].trim();
      const flowM = /^\[(.*)\](?:\s*#.*)?$/.exec(rest);
      if (flowM) {
        for (const item of flowM[1].split(',')) {
          const slug = unquoteYamlScalar(item.trim());
          if (slug && !allowSlugs.includes(slug)) allowSlugs.push(slug);
        }
      } else if (!rest || rest.startsWith('#')) {
        const endIdx = yamlBlockEnd(lines, i + 1, 0, { allowSameIndentSeq: true });
        for (let j = i + 1; j < endIdx; j += 1) {
          const [subBody] = yamlSplitEol(lines[j]);
          if (yamlBlankOrComment(subBody)) continue;
          const im = /^\s*-\s+(.*)$/.exec(subBody);
          if (im) {
            const slug = unquoteYamlScalar(stripInlineYamlComment(im[1]));
            if (slug && !allowSlugs.includes(slug)) allowSlugs.push(slug);
          }
        }
      } else {
        const single = unquoteYamlScalar(stripInlineYamlComment(rest));
        if (single && !allowSlugs.includes(single)) allowSlugs.push(single);
      }
    }
  }

  return {
    apiToken,
    archiveKey,
    allowSlugs: duplicateAllowSlugs ? [] : allowSlugs,
    duplicateAllowSlugs,
  };
}

async function readCnbRemoteSecretsFile({
  cnbToken,
  secretsRepo,
  secretsFile,
  branch = DEFAULT_BRANCH,
  verifyAuthenticatedPrivacy = false,
  _testGitBaseUrl = '',
  _testApiEndpoint = 'https://api.cnb.cool',
  _testSkipAnonymousCheck = false,
} = {}) {
  const cleanRepo = validateRepoSlug(secretsRepo, 'secretsRepo');
  const cleanFile = validateSecretsFilename(secretsFile || 'clouddive.yml');
  const cleanBranch = validateBranch(branch || DEFAULT_BRANCH);
  const remoteUrl = buildCnbRemoteUrl(cleanRepo, _testGitBaseUrl || '');
  const apiEndpoint = _testApiEndpoint || 'https://api.cnb.cool';

  if (!_testSkipAnonymousCheck) {
    await verifyCnbAnonymousDenied(cleanRepo, { apiEndpoint });
  }
  if (verifyAuthenticatedPrivacy) {
    await verifyCnbAuthenticatedPrivateRepo(cleanRepo, cnbToken, { apiEndpoint });
  }

  return withCnbGitSession({ cnbToken }, ({ tmpRoot, runGit }) => {
    const exactRef = `refs/heads/${cleanBranch}`;
    const lsProc = runGit(['ls-remote', '--heads', remoteUrl, exactRef], { check: false });
    if (lsProc.status !== 0) {
      const detail = sanitizeSecretText(String(lsProc.stderr || lsProc.stdout || '').trim().slice(0, 320), [cnbToken]);
      throw new Error(`Failed to inspect CNB secrets repo '${cleanRepo}': ${detail}`);
    }
    const expectedOldOid = findExactRemoteHeadOid(lsProc.stdout, cleanBranch);
    const hasRemoteBranch = Boolean(expectedOldOid);
    if (!hasRemoteBranch) {
      return {
        exists: false,
        apiToken: '',
        archiveKey: '',
        allowSlugs: [],
        secretsRepo: cleanRepo,
        secretsFile: cleanFile,
        branch: cleanBranch,
        commitOid: '',
        blobOid: '',
        secretsOid: '',
      };
    }
    const workDir = path.join(tmpRoot, 'secrets-ro');
    fs.mkdirSync(workDir, { recursive: true });
    runGit(['init'], { cwd: workDir });
    runGit(['remote', 'add', 'origin', remoteUrl], { cwd: workDir });
    runGit(['fetch', '--depth', '1', 'origin', `+${exactRef}:refs/remotes/origin/${cleanBranch}`], { cwd: workDir });
    const fetchedOid = String(runGit(['rev-parse', 'FETCH_HEAD'], { cwd: workDir }).stdout || '').trim().toLowerCase();
    if (fetchedOid !== expectedOldOid) {
      throw makeCodedError(
        'BRANCH_OID_MISMATCH',
        `Fetched OID (${fetchedOid}) for '${exactRef}' did not match preflight OID (${expectedOldOid}); aborting secrets read.`,
      );
    }
    runGit(['checkout', '-B', cleanBranch, expectedOldOid], { cwd: workDir });
    const { targetPath } = resolveConfinedRepoFile(workDir, cleanFile);
    if (!fs.existsSync(targetPath)) {
      return {
        exists: false,
        apiToken: '',
        archiveKey: '',
        allowSlugs: [],
        secretsRepo: cleanRepo,
        secretsFile: cleanFile,
        branch: cleanBranch,
        commitOid: fetchedOid,
        blobOid: '',
        secretsOid: '',
      };
    }
    const raw = fs.readFileSync(targetPath, 'utf8');
    const blobProc = runGit(['rev-parse', `HEAD:${cleanFile}`], { cwd: workDir, check: false });
    const blobOid = blobProc.status === 0 ? String(blobProc.stdout || '').trim().toLowerCase() : '';
    const secretsOid = blobOid ? `${fetchedOid}:${blobOid}` : fetchedOid;
    const parsed = parseCnbSecretsYaml(raw);
    return {
      exists: true,
      apiToken: parsed.apiToken,
      archiveKey: parsed.archiveKey,
      allowSlugs: parsed.allowSlugs,
      duplicateAllowSlugs: Boolean(parsed.duplicateAllowSlugs),
      secretsRepo: cleanRepo,
      secretsFile: cleanFile,
      branch: cleanBranch,
      commitOid: fetchedOid,
      blobOid,
      secretsOid,
    };
  });
}

async function opCnbInspectRemoteSecrets(params, secrets, rpcContext = null) {
  const cnbToken = String(secrets?.cnb_git_token || params?.ephemeralToken || '').trim();
  if (!cnbToken) {
    const err = makeCodedError(
      'CNB_TOKEN_MISSING',
      'CNB Git token (cnb_git_token) is missing. Save your CNB Token first.',
      -32010,
    );
    throw err;
  }
  const localGatewayToken = String(secrets?.gateway_sync_token || '').trim();
  const localArchiveKey = String(secrets?.archive_key || '').trim();
  const runnerRepo = params?.repo ? validateRepoSlug(params.repo, 'repo') : '';
  const requireExplicitAllowSlug = params?.requireExplicitAllowSlug === true;
  const verifyAuthenticatedPrivacy = params?.verifyAuthenticatedPrivacy === true;
  const apiEndpoint = readTestOverride(params, '_testApiEndpoint', 'https://api.cnb.cool', rpcContext);

  if (params?.expectedAccountLogin || verifyAuthenticatedPrivacy) {
    await verifyCnbTokenAccountLogin(cnbToken, params?.expectedAccountLogin, {
      apiEndpoint,
      requireExpectedLogin: verifyAuthenticatedPrivacy,
    });
  }

  const info = await readCnbRemoteSecretsFile({
    cnbToken,
    secretsRepo: params?.secretsRepo,
    secretsFile: params?.secretsFile || 'clouddive.yml',
    branch: params?.branch || DEFAULT_BRANCH,
    verifyAuthenticatedPrivacy,
    _testGitBaseUrl: readTestOverride(params, '_testGitBaseUrl', '', rpcContext),
    _testApiEndpoint: apiEndpoint,
    _testSkipAnonymousCheck: Boolean(readTestOverride(params, '_testSkipAnonymousCheck', false, rpcContext)),
  });

  const hasApiToken = Boolean(info.apiToken && info.apiToken.length >= 16);
  const hasArchiveKey = Boolean(info.archiveKey && info.archiveKey.length >= 16);
  const duplicateAllowSlugs = Boolean(info.duplicateAllowSlugs);
  const repoAllowed = duplicateAllowSlugs
    ? false
    : requireExplicitAllowSlug
      ? Boolean(runnerRepo && isExactAllowedSlug(info.allowSlugs, runnerRepo))
      : runnerRepo
        ? info.allowSlugs.length === 0 || info.allowSlugs.some((pat) => globMatchesSlug(pat, runnerRepo))
        : true;

  // Strictly redacted return: ONLY booleans, 8-char SHA-256 hex fingerprints, and non-secret metadata.
  return {
    ok: true,
    exists: info.exists,
    secretsRepo: info.secretsRepo,
    secretsFile: info.secretsFile,
    branch: info.branch,
    hasApiToken,
    hasArchiveKey,
    apiTokenFingerprint: hasApiToken ? sha256Fingerprint8(info.apiToken) : '',
    archiveKeyFingerprint: hasArchiveKey ? sha256Fingerprint8(info.archiveKey) : '',
    localGatewayTokenPresent: Boolean(localGatewayToken && localGatewayToken.length >= 16),
    matchesLocalGatewayToken: Boolean(hasApiToken && localGatewayToken && constantTimeEqualSecrets(info.apiToken, localGatewayToken)),
    localArchiveKeyPresent: Boolean(localArchiveKey && localArchiveKey.length >= 16),
    matchesLocalArchiveKey: Boolean(hasArchiveKey && localArchiveKey && constantTimeEqualSecrets(info.archiveKey, localArchiveKey)),
    allowSlugs: info.allowSlugs,
    duplicateAllowSlugs,
    repoAllowed,
    requireExplicitAllowSlug,
    secretsOid: info.secretsOid || '',
    commitOid: info.commitOid || '',
    blobOid: info.blobOid || '',
  };
}

async function opCnbAdoptRemoteSecretsToScope(params, secrets, rpcContext = null) {
  const cnbToken = String(secrets?.cnb_git_token || params?.ephemeralToken || '').trim();
  if (!cnbToken) {
    throw makeCodedError(
      'CNB_TOKEN_MISSING',
      'CNB Git token (cnb_git_token) is missing. Save your CNB Token first.',
      -32010,
    );
  }
  const targetScope = vaultProvider.validateVaultScope(params?.targetScope || params?.scope, { allowDefault: false });
  const mode = params?.mode === 'local-http' ? 'local-http' : 'file-encrypted';
  const runnerRepo = params?.repo ? validateRepoSlug(params.repo, 'repo') : '';
  const requireExplicitAllowSlug = params?.requireExplicitAllowSlug === true;
  const requireArchiveKey = params?.requireArchiveKey === true;
  const verifyAuthenticatedPrivacy = params?.verifyAuthenticatedPrivacy === true;
  const expectedSecretsOid = typeof params?.expectedSecretsOid === 'string' ? params.expectedSecretsOid.trim() : '';
  const apiEndpoint = readTestOverride(params, '_testApiEndpoint', 'https://api.cnb.cool', rpcContext);

  if (params?.expectedAccountLogin || verifyAuthenticatedPrivacy) {
    await verifyCnbTokenAccountLogin(cnbToken, params?.expectedAccountLogin, {
      apiEndpoint,
      requireExpectedLogin: verifyAuthenticatedPrivacy,
    });
  }

  const info = await readCnbRemoteSecretsFile({
    cnbToken,
    secretsRepo: params?.secretsRepo,
    secretsFile: params?.secretsFile || 'clouddive.yml',
    branch: params?.branch || DEFAULT_BRANCH,
    verifyAuthenticatedPrivacy,
    _testGitBaseUrl: readTestOverride(params, '_testGitBaseUrl', '', rpcContext),
    _testApiEndpoint: apiEndpoint,
    _testSkipAnonymousCheck: Boolean(readTestOverride(params, '_testSkipAnonymousCheck', false, rpcContext)),
  });

  if (!info.exists) {
    throw makeCodedError(
      'REMOTE_SECRETS_NOT_FOUND',
      `Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' does not exist.`,
    );
  }
  if (info.duplicateAllowSlugs === true) {
    throw makeCodedError(
      'DUPLICATE_ALLOW_SLUGS_FORBIDDEN',
      `SECURITY REFUSAL: Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' contains duplicate allow_slugs keys; refusing adoption.`,
    );
  }
  if (expectedSecretsOid && (!info.secretsOid || info.secretsOid !== expectedSecretsOid)) {
    throw makeCodedError(
      'REMOTE_SECRETS_OID_MISMATCH',
      `SECURITY REFUSAL: Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' changed between inspect and adopt (expected OID '${expectedSecretsOid}', got '${info.secretsOid || '<missing>'}').`,
    );
  }
  const repoAllowed = requireExplicitAllowSlug
    ? Boolean(runnerRepo && isExactAllowedSlug(info.allowSlugs, runnerRepo))
    : Boolean(runnerRepo && isRepoAllowedBySlugs(info.allowSlugs, runnerRepo));
  if (requireExplicitAllowSlug) {
    if (!repoAllowed) {
      throw makeCodedError(
        'REMOTE_SECRETS_REPO_NOT_ALLOWED',
        `SECURITY REFUSAL: Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' allow_slugs does not contain an explicit exact match for '${runnerRepo || '<missing>'}'.`,
      );
    }
  }
  if (!info.apiToken || info.apiToken.length < 16) {
    throw makeCodedError(
      'REMOTE_API_TOKEN_MISSING',
      `Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' does not contain a valid CLOUDDIVE_API_TOKEN (>=16 chars).`,
    );
  }

  const hasArchiveKey = Boolean(info.archiveKey && info.archiveKey.length >= 16);
  if (requireArchiveKey && !hasArchiveKey) {
    throw makeCodedError(
      'REMOTE_ARCHIVE_KEY_MISSING',
      `SECURITY REFUSAL: Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' is missing a valid CLOUDDIVE_ARCHIVE_KEY (>=16 chars); refusing automatic adoption.`,
    );
  }

  const initialSecrets = {
    cnb_token: cnbToken,
    clouddive_api_token: info.apiToken,
    ...(hasArchiveKey ? { archive_key: info.archiveKey } : {}),
  };

  try {
    await vaultProvider.initVaultScope({
      pluginHome: readTestOverride(params, '_testPluginHome', undefined, rpcContext) || params?.pluginHome,
      scope: targetScope,
      mode,
      endpoint: params?.endpoint || '',
      tokenEnv: params?.tokenEnv || '',
      tokenHeader: params?.tokenHeader || 'X-Vault-Token',
      passphraseEnv: params?.passphraseEnv || '',
      initialSecrets,
      ownerProfileId: params?.ownerProfileId || '',
      createOnly: Boolean(params?.createOnly),
      allowOverwrite: Boolean(params?.allowOverwrite),
      pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
    });
  } catch (err) {
    const safeMsg = sanitizeSecretText(err instanceof Error ? err.message : String(err), [cnbToken, info.apiToken, info.archiveKey]);
    throw makeCodedError(err?.code || 'VAULT_INIT_FAILED', safeMsg);
  }

  // Plaintext secrets stay strictly inside Worker & encrypted vault file; return redacted summary only.
  return {
    ok: true,
    adopted: true,
    scope: targetScope,
    provider: 'local-vault',
    mode,
    secretsRepo: info.secretsRepo,
    secretsFile: info.secretsFile,
    branch: info.branch,
    secretsOid: info.secretsOid || '',
    repoAllowed,
    hasCnbToken: true,
    hasApiToken: true,
    hasArchiveKey,
    apiTokenFingerprint: sha256Fingerprint8(info.apiToken),
    archiveKeyFingerprint: hasArchiveKey ? sha256Fingerprint8(info.archiveKey) : '',
  };
}

async function opCnbPrepareIsolatedNew(params, secrets, rpcContext = null) {
  const cnbToken = String(secrets?.cnb_git_token || '').trim();
  if (!cnbToken) {
    throw makeCodedError(
      'CNB_TOKEN_MISSING',
      'CNB Git token (cnb_git_token) is missing. Re-save your CNB Token in CloudDive Settings first.',
      -32010,
    );
  }
  const targetScope = vaultProvider.validateVaultScope(params?.targetScope || params?.scope, { allowDefault: false });
  const ownerProfileId = String(params?.ownerProfileId || '').trim().slice(0, 64);
  if (!ownerProfileId) {
    throw makeCodedError('INVALID_ARGUMENT', 'prepare_isolated_new requires non-empty ownerProfileId.');
  }
  const boundRepo = validateRepoSlug(params?.repo || params?.boundRepo, 'repo');
  const targetBranch = validateBranch(params?.branch || params?.targetBranch || DEFAULT_BRANCH);
  const secretsRepo = validateRepoSlug(params?.secretsRepo, 'secretsRepo');
  const secretsBranch = validateBranch(params?.secretsBranch || DEFAULT_BRANCH);
  const secretsFile = validateSecretsFilename(params?.secretsFile || 'clouddive.yml');
  const apiEndpoint = readTestOverride(params, '_testApiEndpoint', 'https://api.cnb.cool', rpcContext);

  // P0-2: prepare_isolated_new ALWAYS enforces non-empty expectedAccountLogin and verifies token ownership!
  await verifyCnbTokenAccountLogin(cnbToken, params?.expectedAccountLogin, {
    apiEndpoint,
    requireExpectedLogin: true,
  });

  const generatedApiToken = crypto.randomBytes(32).toString('base64url');
  const generatedArchiveKey = crypto.randomBytes(32).toString('base64url');
  const initialSecrets = {
    cnb_token: cnbToken,
    clouddive_api_token: generatedApiToken,
    archive_key: generatedArchiveKey,
  };

  let initRes;
  try {
    initRes = await vaultProvider.initVaultScope({
      pluginHome: readTestOverride(params, '_testPluginHome', undefined, rpcContext) || params?.pluginHome,
      scope: targetScope,
      mode: 'file-encrypted',
      ownerProfileId,
      createOnly: true,
      allowOverwrite: false,
      initJournal: {
        ownerProfileId,
        boundBackend: 'cnb',
        boundRepo,
        repoStableId: '',
        repoExistsNow: false,
        runnerRepoCreateState: 'pending_create',
        remoteSideEffectOccurred: false,
        createdRunnerRepo: false,
        allowArchiveKeyInit: false,
        targetBranch,
        emptyRepoConfirmed: true,
        secretsRepo,
        secretsBranch,
        secretsFile,
      },
      initialSecrets,
      pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
    });
  } catch (err) {
    const safeMsg = sanitizeSecretText(err instanceof Error ? err.message : String(err), [cnbToken, generatedApiToken, generatedArchiveKey]);
    throw makeCodedError(err?.code || 'VAULT_INIT_FAILED', safeMsg);
  }

  return {
    ok: true,
    prepared: true,
    scope: targetScope,
    vaultScope: targetScope,
    provider: 'local-vault',
    mode: 'file-encrypted',
    ownerProfileId,
    initOpId: String(initRes?.initOpId || ''),
    generation: Number.isSafeInteger(initRes?.generation) ? initRes.generation : 1,
    leaseToken: String(initRes?.leaseToken || ''),
    journal: initRes?.journal || null,
    hasCnbToken: true,
    hasApiToken: true,
    hasArchiveKey: true,
    apiTokenFingerprint: sha256Fingerprint8(generatedApiToken),
    archiveKeyFingerprint: sha256Fingerprint8(generatedArchiveKey),
  };
}

function resolveSyncApiTokenOnly(params) {
  // Fail-Safe default: NEVER write CLOUDDIVE_ARCHIVE_KEY unless caller explicitly passes
  // allowArchiveKeyWrite: true AND does not request apiTokenOnly: true.
  if (params?.apiTokenOnly === true) return true;
  if (params?.allowArchiveKeyWrite === true) return false;
  return true;
}

async function opCnbSyncSecrets(params, secrets, rpcContext = null) {
  const cnbToken = String(secrets?.cnb_git_token || '').trim();
  const apiToken = String(secrets?.gateway_sync_token || '').trim();
  const apiTokenOnly = resolveSyncApiTokenOnly(params);
  const archiveKey = apiTokenOnly ? '' : String(secrets?.archive_key || '').trim();

  if (!cnbToken) {
    throw new Error('CNB Git token (cnb_git_token) is missing. Re-save CNB Token in Settings.');
  }
  if (!apiToken || apiToken.length < 16) {
    throw new Error('CloudDive gateway token (gateway_sync_token) is missing or shorter than 16 chars.');
  }
  if (!apiTokenOnly && (!archiveKey || archiveKey.length < 16)) {
    throw new Error('CloudDive archive key (archive_key) is missing or shorter than 16 chars.');
  }

  const secretsRepo = validateRepoSlug(params?.secretsRepo, 'secretsRepo');
  const secretsFile = validateSecretsFilename(params?.secretsFile || 'clouddive.yml');
  const branch = validateBranch(params?.branch || DEFAULT_BRANCH);
  // Round 9 P0: Strictly validate requested allowSlugs (no wildcards */?, no blank/non-string entries, deduplicated exact repo slugs)
  if (params?.allowSlugs !== undefined && !Array.isArray(params.allowSlugs)) {
    throw makeCodedError('INVALID_ALLOW_SLUGS', 'SECURITY REFUSAL: allowSlugs must be an array of exact repository slugs.');
  }
  const rawAllowSlugs = Array.isArray(params?.allowSlugs) ? params.allowSlugs : [];
  const allowSlugs = [];
  const allowSlugsLower = new Set();
  for (const rawItem of rawAllowSlugs) {
    if (typeof rawItem !== 'string' || !rawItem.trim()) {
      throw makeCodedError('INVALID_ALLOW_SLUGS', 'SECURITY REFUSAL: allowSlugs must not contain empty or non-string entries.');
    }
    const cleanSlug = rawItem.trim().replace(/^\/+|\/+$/g, '');
    if (/[*?\s]/.test(cleanSlug)) {
      throw makeCodedError(
        'UNVERIFIED_ALLOW_SLUG',
        `SECURITY REFUSAL: Wildcard or whitespace allow_slug '${cleanSlug}' is forbidden in cnb/sync_secrets (0 commits).`,
      );
    }
    let validatedSlug;
    try {
      validatedSlug = validateRepoSlug(cleanSlug, 'allowSlugs');
    } catch (err) {
      throw makeCodedError('INVALID_ALLOW_SLUGS', err?.message || `Invalid allow_slug '${cleanSlug}'.`);
    }
    const low = validatedSlug.toLowerCase();
    if (!allowSlugsLower.has(low)) {
      allowSlugsLower.add(low);
      allowSlugs.push(validatedSlug);
    }
  }
  const force = Boolean(params?.force);
  const createOnlySecretsFile = params?.createOnlySecretsFile === true;
  const verifyAuthenticatedPrivacy = params?.verifyAuthenticatedPrivacy === true;
  const expectedSecretsRepoStableId = extractScalarExpectedStableIdWorker(params?.expectedSecretsRepoStableId);
  const runnerRepo = params?.runnerRepo ? validateRepoSlug(params.runnerRepo, 'runnerRepo') : '';
  const runnerBranch = params?.runnerBranch ? validateBranch(params.runnerBranch) : DEFAULT_BRANCH;
  const expectedRunnerRepoStableId = extractScalarExpectedStableIdWorker(params?.expectedRunnerRepoStableId);
  const expectedRunnerCommitOid = typeof params?.expectedRunnerCommitOid === 'string' ? params.expectedRunnerCommitOid.trim().toLowerCase() : '';
  const skipAnon = Boolean(readTestOverride(params, '_testSkipAnonymousCheck', false, rpcContext));
  const apiEndpoint = readTestOverride(params, '_testApiEndpoint', 'https://api.cnb.cool', rpcContext);
  const gitBaseOverride = readTestOverride(params, '_testGitBaseUrl', '', rpcContext);
  const beforePushHook = readTestOverride(params, '_testBeforePush', null, rpcContext);
  const remoteUrl = buildCnbRemoteUrl(secretsRepo, gitBaseOverride);

  // Round 8 P0 & Round 9 P0: Single-repo sync MUST bind exact non-empty runnerRepo + scalar expectedRunnerRepoStableId
  // AND requested allowSlugs deduplicated/normalized MUST equal exact [runnerRepo] (0 wildcards, 0 foreign/extra targets)!
  const hasAuthorizedTargetRepo = Boolean(runnerRepo || allowSlugs.length > 0);
  if (hasAuthorizedTargetRepo) {
    if (!runnerRepo || !expectedRunnerRepoStableId) {
      throw makeCodedError(
        'REPO_STABLE_ID_MISSING',
        `SECURITY REFUSAL: cnb/sync_secrets requires non-empty runnerRepo and scalar expectedRunnerRepoStableId when authorizing target repo(s) (runnerRepo='${runnerRepo || '<missing>'}', allowSlugs=${allowSlugs.length}); refusing secret commit.`,
      );
    }
    if (allowSlugs.length === 0) {
      throw makeCodedError(
        'INVALID_ALLOW_SLUGS',
        `SECURITY REFUSAL: cnb/sync_secrets requires explicit allowSlugs=[runnerRepo] ('${runnerRepo}'); refusing empty allowSlugs (0 commits).`,
      );
    }
    if (allowSlugs.length !== 1 || allowSlugs[0].toLowerCase() !== runnerRepo.toLowerCase()) {
      throw makeCodedError(
        'UNVERIFIED_ALLOW_SLUG',
        `SECURITY REFUSAL: cnb/sync_secrets allowSlugs (${JSON.stringify(allowSlugs)}) MUST exactly equal verified [runnerRepo] ('${runnerRepo}'); refusing foreign/extra authorization (0 commits).`,
      );
    }
  } else {
    throw makeCodedError(
      'INVALID_ALLOW_SLUGS',
      'SECURITY REFUSAL: cnb/sync_secrets requires explicit runnerRepo and matching allowSlugs=[runnerRepo] (0 commits).',
    );
  }
  if (!skipAnon) {
    await verifyCnbAnonymousDenied(secretsRepo, { apiEndpoint });
  }
  // P0-4, Round 7 P0-1 & Round 8 P0: Authenticated private visibility + scalar repoStableId check on secretsRepo and target runnerRepo!
  if (!skipAnon || verifyAuthenticatedPrivacy || expectedSecretsRepoStableId) {
    await verifyCnbAuthenticatedPrivateRepo(secretsRepo, cnbToken, {
      apiEndpoint,
      expectedRepoStableId: expectedSecretsRepoStableId,
      fieldLabel: 'secretsRepo',
    });
  }
  if (hasAuthorizedTargetRepo) {
    await verifyCnbAuthenticatedPrivateRepo(runnerRepo, cnbToken, {
      apiEndpoint,
      expectedRepoStableId: expectedRunnerRepoStableId,
      fieldLabel: 'runnerRepo',
    });
  }
  if (params?.expectedAccountLogin) {
    await verifyCnbTokenAccountLogin(cnbToken, params.expectedAccountLogin, {
      apiEndpoint,
      requireExpectedLogin: true,
    });
  }

  // When apiTokenOnly is true, NEVER touch CLOUDDIVE_ARCHIVE_KEY so existing encrypted archives remain readable.
  const updates = apiTokenOnly
    ? { CLOUDDIVE_API_TOKEN: apiToken }
    : { CLOUDDIVE_API_TOKEN: apiToken, CLOUDDIVE_ARCHIVE_KEY: archiveKey };

  return withCnbGitSession({ cnbToken, secretValues: [apiToken, archiveKey].filter(Boolean) }, ({ tmpRoot, runGit }) => {
    // P0-4 & P1-1: Verify runner repo HEAD commitOid was not replaced before granting secrets access!
    // NEVER allow omitting or using non-40/64-hex expectedRunnerCommitOid on createOnlySecretsFile or verifyAuthenticatedPrivacy!
    const requireHeadVerify = Boolean(createOnlySecretsFile || verifyAuthenticatedPrivacy || expectedRunnerCommitOid);
    if (requireHeadVerify) {
      if (!runnerRepo || !expectedRunnerCommitOid || !EXACT_GIT_HEX_OID_RE.test(expectedRunnerCommitOid)) {
        throw makeCodedError(
          'RUNNER_TEMPLATE_DRIFT',
          `SECURITY REFUSAL: Runner commit OID verification is mandatory before granting secrets (runnerRepo='${runnerRepo || '<missing>'}', expectedRunnerCommitOid='${expectedRunnerCommitOid ? `${expectedRunnerCommitOid.length} chars` : '<missing>'}').`,
        );
      }
      const runnerRemoteUrl = buildCnbRemoteUrl(runnerRepo, gitBaseOverride);
      const runnerExactRef = `refs/heads/${runnerBranch}`;
      const rLs = runGit(['ls-remote', '--heads', runnerRemoteUrl, runnerExactRef], { check: false });
      if (rLs.status !== 0) {
        const detail = sanitizeSecretText(String(rLs.stderr || rLs.stdout || '').trim().slice(0, 260), [cnbToken, apiToken, archiveKey]);
        throw makeCodedError('RUNNER_TEMPLATE_DRIFT', `Failed to verify runner repo '${runnerRepo}' commit continuity before granting secrets: ${detail}`);
      }
      const liveRunnerOid = findExactRemoteHeadOid(rLs.stdout, runnerBranch);
      if (!liveRunnerOid || liveRunnerOid !== expectedRunnerCommitOid) {
        throw makeCodedError(
          'RUNNER_TEMPLATE_DRIFT',
          `SECURITY REFUSAL: Runner repo '${runnerRepo}' (${runnerBranch}) HEAD OID drifted before secret grant (expected '${expectedRunnerCommitOid}', got '${liveRunnerOid || '<missing>'}').`,
        );
      }
    }
    const exactRef = `refs/heads/${branch}`;
    const lsProc = runGit(['ls-remote', '--heads', remoteUrl, exactRef], { check: false });
    if (lsProc.status !== 0) {
      const detail = sanitizeSecretText(String(lsProc.stderr || lsProc.stdout || '').trim().slice(0, 320), [cnbToken, apiToken, archiveKey]);
      throw new Error(`Failed to inspect CNB secrets repo '${secretsRepo}': ${detail}`);
    }
    const workDir = path.join(tmpRoot, 'secrets');
    const expectedOldOid = findExactRemoteHeadOid(lsProc.stdout, branch);
    const hasRemoteBranch = Boolean(expectedOldOid);
    if (hasRemoteBranch) {
      fs.mkdirSync(workDir, { recursive: true });
      runGit(['init'], { cwd: workDir });
      runGit(['remote', 'add', 'origin', remoteUrl], { cwd: workDir });
      runGit(['fetch', '--depth', '1', 'origin', `+${exactRef}:refs/remotes/origin/${branch}`], { cwd: workDir });
      const fetchedOid = String(runGit(['rev-parse', 'FETCH_HEAD'], { cwd: workDir }).stdout || '').trim().toLowerCase();
      if (fetchedOid !== expectedOldOid) {
        throw makeCodedError(
          'BRANCH_OID_MISMATCH',
          `Fetched OID (${fetchedOid}) for '${exactRef}' did not match preflight OID (${expectedOldOid}); aborting secrets sync.`,
        );
      }
      runGit(['checkout', '-B', branch, expectedOldOid], { cwd: workDir });
    } else {
      fs.mkdirSync(workDir, { recursive: true });
      runGit(['init'], { cwd: workDir });
      runGit(['checkout', '-B', branch], { cwd: workDir });
      runGit(['remote', 'add', 'origin', remoteUrl], { cwd: workDir });
    }

    const { targetPath } = resolveConfinedRepoFile(workDir, secretsFile);
    const existed = fs.existsSync(targetPath);
    if (createOnlySecretsFile && existed) {
      throw makeCodedError(
        'SECRETS_FILE_ALREADY_EXISTS',
        `SECURITY REFUSAL: CNB secrets file '${secretsRepo}/${secretsFile}' already exists and createOnlySecretsFile=true forbids merging or overwriting.`,
      );
    }
    const existingRaw = existed ? fs.readFileSync(targetPath, 'utf8') : '';
    // Round 9 P0: Before merging or updating secrets on an existing file, verify its existing allow_slugs is strictly exact [runnerRepo]
    // (reject duplicate allow_slugs, wildcards like acme/*, empty allow_slugs, or any extra/foreign repo -> 0 commits, 0 pushes)!
    if (existed) {
      assertExistingSecretsAllowSlugsExact(existingRaw, runnerRepo);
    }
    const merged = mergeCnbSecretsYaml(existingRaw, updates, {
      allowSlugs,
      isNewFile: !existed,
      force,
    });
    // Belt-and-suspenders post-merge verification before any write/commit/push!
    assertExistingSecretsAllowSlugsExact(merged.text, runnerRepo);
    if (!merged.changed) {
      return {
        ok: true,
        synced: true,
        apiTokenSynced: true,
        archiveKeySynced: !apiTokenOnly,
        updated: false,
        created: false,
        apiTokenOnly,
        touchedArchiveKey: false,
        secretsRepo,
        secretsFile,
        secretsFileUrl: `https://cnb.cool/${secretsRepo}/-/blob/${branch}/${secretsFile}`,
      };
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    resolveConfinedRepoFile(workDir, secretsFile);
    fs.writeFileSync(targetPath, merged.text, { encoding: 'utf8', mode: 0o600 });
    runGit(['add', secretsFile], { cwd: workDir });
    runGit(
      [
        '-c', 'commit.gpgsign=false',
        '-c', 'core.autocrlf=false',
        '-c', 'user.name=CloudDive',
        '-c', 'user.email=clouddive@noreply.local',
        'commit', '-m', apiTokenOnly ? 'chore: sync CloudDive API token only' : 'chore: sync CloudDive desktop secrets',
      ],
      { cwd: workDir },
    );
    if (typeof beforePushHook === 'function') {
      beforePushHook({ secretsRepo, secretsFile, branch, exactRef, expectedOldOid, hasRemoteBranch, workDir });
    }
    if (hasRemoteBranch) {
      // CAS push: refuses to recreate a deleted branch or overwrite concurrent commits!
      runGit(['push', `--force-with-lease=${exactRef}:${expectedOldOid}`, 'origin', `HEAD:${exactRef}`], { cwd: workDir });
    } else {
      // CAS create-only push: succeeds ONLY if target branch still does not exist on remote!
      runGit(['push', `--force-with-lease=${exactRef}:`, 'origin', `HEAD:${exactRef}`], { cwd: workDir });
    }
    return {
      ok: true,
      synced: true,
      apiTokenSynced: true,
      archiveKeySynced: !apiTokenOnly,
      updated: true,
      created: !existed,
      apiTokenOnly,
      touchedArchiveKey: !apiTokenOnly,
      secretsRepo,
      secretsFile,
      secretsFileUrl: `https://cnb.cool/${secretsRepo}/-/blob/${branch}/${secretsFile}`,
    };
  });
}

function opCnbPatchSpec(params, secrets, rpcContext = null) {
  const cnbToken = String(secrets?.cnb_git_token || '').trim();
  if (!cnbToken) {
    const err = new Error('CNB Git token (cnb_git_token) is not configured. Re-save CNB Token in Settings to enable automatic .cnb.yml spec updates.');
    err.rpcCode = -32010;
    throw err;
  }
  const repo = validateRepoSlug(params?.repo, 'repo');
  const branch = validateBranch(params?.branch || DEFAULT_BRANCH);
  const cpus = params?.cpus !== undefined && params?.cpus !== null && params?.cpus !== '' ? validateCpus(params.cpus) : null;
  const resolution = params?.resolution !== undefined && params?.resolution !== null && String(params.resolution).trim() !== ''
    ? validateResolution(params.resolution)
    : null;
  const rawExpectedSha = typeof params?.expectedTemplateSha === 'string' ? params.expectedTemplateSha.trim().toLowerCase() : '';
  if (rawExpectedSha && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rawExpectedSha)) {
    throw makeCodedError('INVALID_EXPECTED_TEMPLATE_SHA', `Invalid expectedTemplateSha '${rawExpectedSha}'.`);
  }
  if (cpus === null && resolution === null) {
    return { ok: true, updated: false, changes: [], file: '.cnb.yml' };
  }
  const remoteUrl = buildCnbRemoteUrl(repo, readTestOverride(params, '_testGitBaseUrl', '', rpcContext));

  return withCnbGitSession({ cnbToken }, ({ tmpRoot, runGit }) => {
    const workDir = path.join(tmpRoot, 'repo');
    runGit(['clone', '--depth', '1', '--branch', branch, '--single-branch', remoteUrl, workDir]);
    const { targetPath: cnbPath } = resolveConfinedRepoFile(workDir, '.cnb.yml');
    if (!fs.existsSync(cnbPath)) {
      if (rawExpectedSha) {
        throw makeCodedError(
          'REPO_TEMPLATE_DRIFT',
          `SECURITY REFUSAL (REPO_TEMPLATE_DRIFT): .cnb.yml missing in '${repo}' (branch '${branch}') while bound to '${rawExpectedSha}'; aborted with 0 commits and 0 pushes.`,
        );
      }
      throw new Error(`Cannot update .cnb.yml in '${repo}' (branch '${branch}'): file not found.`);
    }
    const oldTplProc = runGit(['rev-parse', 'HEAD:.cnb.yml'], { cwd: workDir, check: false });
    const actualOldSha = oldTplProc && oldTplProc.status === 0 ? String(oldTplProc.stdout || '').trim().toLowerCase() : '';
    const validOldSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(actualOldSha) ? actualOldSha : '';
    // P0-4: Verify actual cloned HEAD:.cnb.yml blob SHA against expectedTemplateSha BEFORE mutating/committing/pushing!
    if (rawExpectedSha && (!validOldSha || validOldSha !== rawExpectedSha)) {
      throw makeCodedError(
        'REPO_TEMPLATE_DRIFT',
        `SECURITY REFUSAL (REPO_TEMPLATE_DRIFT): .cnb.yml blob SHA drifted before spec patch (expected '${rawExpectedSha}', actual '${validOldSha || '<missing>'}'); aborted with 0 commits and 0 pushes.`,
      );
    }
    const curText = fs.readFileSync(cnbPath, 'utf8');
    const patched = patchCnbYamlSpec(curText, { cpus, resolution });
    if (patched.changes.length === 0 || patched.text === curText) {
      return {
        ok: true,
        updated: false,
        changes: [],
        file: '.cnb.yml',
        ...(validOldSha ? { templateSha: validOldSha } : {}),
      };
    }
    resolveConfinedRepoFile(workDir, '.cnb.yml');
    fs.writeFileSync(cnbPath, patched.text, 'utf8');
    runGit(['add', '.cnb.yml'], { cwd: workDir });
    const parts = [];
    if (patched.changes.includes('cpus')) parts.push(`cpus=${cpus}`);
    if (patched.changes.includes('resolution')) parts.push(`resolution=${resolution}`);
    runGit(
      [
        '-c', 'commit.gpgsign=false',
        '-c', 'core.autocrlf=false',
        '-c', 'user.name=CloudDive',
        '-c', 'user.email=clouddive@noreply.local',
        'commit', '-m', `chore: update CloudDive spec (${parts.join(', ')})`,
      ],
      { cwd: workDir },
    );
    runGit(['push', 'origin', `HEAD:${branch}`], { cwd: workDir });
    const tplProc = runGit(['rev-parse', 'HEAD:.cnb.yml'], { cwd: workDir, check: false });
    const rawSha = tplProc && tplProc.status === 0 ? String(tplProc.stdout || '').trim().toLowerCase() : '';
    const templateSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rawSha) ? rawSha : '';
    return {
      ok: true,
      updated: true,
      changes: patched.changes,
      file: '.cnb.yml',
      ...(templateSha ? { templateSha } : {}),
    };
  });
}

function opGithubSyncSecrets(params, secrets, rpcContext = null) {
  const repo = validateRepoSlug(params?.repo, 'repo');
  const apiTokenOnly = resolveSyncApiTokenOnly(params);
  // P0-6: Unconditionally forbid non-atomic `gh secret set CLOUDDIVE_ARCHIVE_KEY` at the Worker layer!
  if (!apiTokenOnly || params?.allowArchiveKeyWrite === true) {
    throw makeCodedError(
      'GITHUB_ARCHIVE_KEY_AUTO_WRITE_FORBIDDEN',
      'SECURITY REFUSAL: GitHub Secrets API lacks atomic create-only guarantees; automatic `gh secret set CLOUDDIVE_ARCHIVE_KEY` is physically disabled in Worker. Configure CLOUDDIVE_ARCHIVE_KEY manually in GitHub Codespaces Secrets.',
    );
  }
  const apiToken = String(secrets?.gateway_sync_token || '').trim();
  const ghPat = String(secrets?.github_sync_pat || '').trim();
  const expectedAccountLogin = typeof params?.expectedAccountLogin === 'string' ? params.expectedAccountLogin.trim() : '';
  const expectedRepoStableId = extractScalarExpectedStableIdWorker(params?.expectedRepoStableId);
  if (!expectedRepoStableId) {
    throw makeCodedError(
      'REPO_STABLE_ID_MISSING',
      `SECURITY REFUSAL: github/sync_secrets requires a non-empty scalar expectedRepoStableId for '${repo}'; refusing to sync secrets (0 writes).`,
    );
  }
  const isolatedScope =
    params?.vaultScope && String(params.vaultScope).trim() && String(params.vaultScope).trim() !== vaultProvider.DEFAULT_VAULT_SCOPE
      ? vaultProvider.validateVaultScope(params.vaultScope, { allowDefault: false })
      : '';
  const secretsUrl = `https://github.com/${repo}/settings/secrets/codespaces`;

  if (!apiToken || apiToken.length < 16) {
    throw new Error(
      isolatedScope
        ? `Isolated vault scope '${isolatedScope}' is missing valid clouddive_api_token (>=16 chars).`
        : 'CloudDive gateway token (gateway_sync_token) is missing or shorter than 16 chars.',
    );
  }
  if (isolatedScope && !ghPat) {
    const err = new Error(
      `Isolated vault scope '${isolatedScope}' is missing 'github_token'. Refusing to fall back to global gh CLI credentials.`,
    );
    err.code = 'VAULT_SECRET_MISSING';
    throw err;
  }

  const rawTestGhBin = readTestOverride(params, '_testGhBin', undefined, rpcContext);
  const ghBin = rawTestGhBin === null || rawTestGhBin === '__NONE__'
    ? ''
    : (rawTestGhBin || findExecutableOnPath('gh'));
  // Strictly CLOUDDIVE_API_TOKEN only — CLOUDDIVE_ARCHIVE_KEY is NEVER sent to `gh secret set`.
  const pairs = [['CLOUDDIVE_API_TOKEN', apiToken]];

  if (!ghBin) {
    return {
      ok: true,
      synced: false,
      apiTokenSynced: false,
      archiveKeySynced: false,
      status: 'manual_sync_required',
      apiTokenOnly: true,
      touchedArchiveKey: false,
      needsManualSecrets: true,
      secretsUrl,
      syncedNames: [],
      items: {
        apiToken: 'manual_sync_required',
        archiveKey: 'manual_required',
      },
      results: pairs.map(([name]) => ({ name, synced: false, status: 'manual_sync_required' })),
      reason: 'gh CLI not found on PATH',
    };
  }

  const childEnv = { ...process.env };
  let isoGhCfgDir = '';
  if (isolatedScope) {
    // Isolate GH_CONFIG_DIR so gh CLI can never fall back to host ~/.config/gh credentials
    isoGhCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddive-iso-gh-'));
    try { fs.chmodSync(isoGhCfgDir, 0o700); } catch {}
    childEnv.GH_CONFIG_DIR = isoGhCfgDir;
    delete childEnv.GH_ENTERPRISE_TOKEN;
  }
  if (ghPat) {
    childEnv.GH_TOKEN = ghPat;
    childEnv.GITHUB_TOKEN = ghPat;
  }
  const allSecrets = [apiToken, ghPat].filter(Boolean);
  const syncedNames = [];
  const results = [];
  const failureReasons = [];
  const items = {
    apiToken: 'pending',
    archiveKey: 'manual_required',
  };

  try {
    if (expectedAccountLogin) {
      const uProc = spawnSync(ghBin, ['api', '/user'], { env: childEnv, encoding: 'utf8', timeout: 15000 });
      if (uProc.error || uProc.status !== 0) {
        throw makeCodedError('GITHUB_AUTH_FAILED', `gh CLI identity check failed before syncing secrets.`);
      }
      let uJson = null;
      try { uJson = JSON.parse(String(uProc.stdout || '')); } catch {}
      const ghLogin = String(uJson?.login || '').trim();
      if (!ghLogin || ghLogin.toLowerCase() !== expectedAccountLogin.toLowerCase()) {
        throw makeCodedError(
          'GITHUB_ACCOUNT_MISMATCH',
          `SECURITY REFUSAL: gh CLI is authenticated as '${ghLogin || '<unknown>'}', not expected account '${expectedAccountLogin}'.`,
        );
      }
    }
    // Round 8 P0: Unconditionally verify live GitHub repository privacy & scalar repoStableId BEFORE any `gh secret set`!
    const rProc = spawnSync(ghBin, ['api', `/repos/${repo}`], { env: childEnv, encoding: 'utf8', timeout: 15000 });
    if (rProc.error || rProc.status !== 0) {
      throw makeCodedError('REPO_IDENTITY_UNVERIFIED', `gh CLI failed to verify repository '${repo}' before syncing secrets.`);
    }
    let rJson = null;
    try { rJson = JSON.parse(String(rProc.stdout || '')); } catch {}
    const actualId = extractScalarRepoStableIdWorker(rJson);
    if (rJson?.private !== true) {
      throw makeCodedError('PUBLIC_REPO_REFUSED', `SECURITY REFUSAL: gh CLI verification found '${repo}' is not private.`);
    }
    if (!actualId || actualId !== expectedRepoStableId) {
      throw makeCodedError(
        'REPO_STABLE_ID_MISMATCH',
        `SECURITY REFUSAL: gh CLI repo stable ID mismatch for '${repo}' (expected '${expectedRepoStableId}', got '${actualId || '<missing>'}').`,
      );
    }

    for (const [name, value] of pairs) {
      const itemKey = 'apiToken';
      const res = spawnSync(
        ghBin,
        ['secret', 'set', name, '--app', 'codespaces', '-R', repo],
        {
          input: value,
          env: childEnv,
          encoding: 'utf8',
          timeout: 30000,
        },
      );
      if (res.error || res.status !== 0) {
        const rawErr = res.error ? res.error.message : String(res.stderr || res.stdout || `exit code ${res.status}`);
        const cleanErr = sanitizeSecretText(rawErr.trim().slice(0, 200), allSecrets);
        const isUnknown = Boolean(res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM' || /timed?\s*out/i.test(rawErr));
        items[itemKey] = isUnknown ? 'unknown' : 'failed';
        results.push({ name, synced: false, status: isUnknown ? 'unknown' : 'retryable_sync_failed', error: cleanErr });
        failureReasons.push(`gh secret set ${name} ${isUnknown ? 'timed out (outcome unknown)' : 'failed'}: ${cleanErr}`);
        continue;
      }
      syncedNames.push(name);
      items[itemKey] = 'synced';
      results.push({ name, synced: true, status: 'synced' });
    }

    const apiTokenSynced = syncedNames.includes('CLOUDDIVE_API_TOKEN');
    if (failureReasons.length > 0) {
      return {
        ok: false,
        synced: false,
        apiTokenSynced,
        archiveKeySynced: false,
        status: 'retryable_sync_failed',
        apiTokenOnly: true,
        touchedArchiveKey: false,
        needsManualSecrets: true,
        secretsUrl,
        syncedNames,
        items,
        results,
        reason: failureReasons.join('; '),
      };
    }

    return {
      ok: true,
      synced: true,
      apiTokenSynced,
      archiveKeySynced: false,
      status: 'synced',
      apiTokenOnly: true,
      touchedArchiveKey: false,
      needsManualSecrets: false,
      secretsUrl,
      syncedNames,
      items,
      results,
    };
  } finally {
    if (isoGhCfgDir) {
      try { fs.rmSync(isoGhCfgDir, { recursive: true, force: true }); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Local ~/.config/clouddive Non-Secret Profile Scanner & Workdir File Helpers
// ---------------------------------------------------------------------------

const MAX_CLI_CONFIG_BYTES = 64 * 1024;

function parseSafeEnvFile(filePath) {
  const out = {};
  if (!filePath) return out;
  let raw = '';
  let fd = null;
  try {
    // P2-1: Open atomically with O_NOFOLLOW + fstatSync(fd) + bounded readSync(fd, 65537) to eliminate TOCTOU!
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_CLI_CONFIG_BYTES) return out;
    const buf = Buffer.allocUnsafe(MAX_CLI_CONFIG_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_CLI_CONFIG_BYTES) {
      const n = fs.readSync(fd, buf, totalRead, MAX_CLI_CONFIG_BYTES + 1 - totalRead, null);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > MAX_CLI_CONFIG_BYTES) return out;
    raw = buf.subarray(0, totalRead).toString('utf8');
  } catch {
    return out;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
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
    const dStat = fs.lstatSync(dirPath);
    if (dStat.isSymbolicLink() || !dStat.isDirectory()) return [];
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => !d.isSymbolicLink() && d.isDirectory() && !d.name.startsWith('.'))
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
  try {
    const hStat = fs.lstatSync(homeDir);
    if (hStat.isSymbolicLink() || !hStat.isDirectory()) {
      return {
        ok: true,
        found: false,
        homeExists: false,
        symlinkRejected: true,
        profiles: [],
        defaults: {},
      };
    }
  } catch {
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

function writeWorkdirTextFile({ workdir, localPath, content, truncated = false, expectedBytes = null, overwrite = true } = {}) {
  if (truncated === true) {
    throw makeCodedError('DOWNLOAD_TRUNCATED', 'Refusing to write truncated download payload to local file.');
  }
  if (typeof content !== 'string') {
    throw new Error('content must be a UTF-8 string.');
  }
  const buf = Buffer.from(content, 'utf8');
  if (expectedBytes !== null && expectedBytes !== undefined) {
    const exp = Number(expectedBytes);
    if (Number.isFinite(exp) && exp >= 0 && buf.length !== exp) {
      throw makeCodedError(
        'DOWNLOAD_LENGTH_MISMATCH',
        `Refusing to write incomplete download payload (expected ${exp} bytes, got ${buf.length} bytes).`,
      );
    }
  }
  if (buf.includes(0)) {
    throw new Error('Refusing to write binary (NUL byte) payload via text file transfer.');
  }
  if (buf.length > 2 * 1024 * 1024) {
    throw new Error('Downloaded file exceeds the 2 MiB local text write cap.');
  }
  const { rootReal, candidate, relNormalized } = resolveConfinedPath(workdir, localPath);
  const parentDir = path.dirname(candidate);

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
    if (overwrite === false) {
      throw makeCodedError('FILE_ALREADY_EXISTS', `Local file '${relNormalized}' already exists; pass overwrite: true to replace it.`);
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

// ---------------------------------------------------------------------------
// Scoped Isolated-Vault HTTPS Proxy (Hardcoded Allowlist matching ghost.json)
// ---------------------------------------------------------------------------

function makeCodedError(code, message, rpcCode = -32000) {
  const err = new Error(message);
  err.code = code;
  err.rpcCode = rpcCode;
  return err;
}

function assertAllowedProxyUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw || /[\r\n\0\s]/.test(raw)) {
    throw makeCodedError('PROXY_HOST_FORBIDDEN', 'Invalid proxy target URL.');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw makeCodedError('PROXY_HOST_FORBIDDEN', `Cannot parse proxy target URL: ${raw.slice(0, 120)}`);
  }
  if (parsed.protocol !== 'https:') {
    throw makeCodedError(
      'PROXY_HOST_FORBIDDEN',
      `SECURITY REFUSAL: vault/proxy_fetch only allows https:// requests (refused ${parsed.protocol}).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw makeCodedError('PROXY_HOST_FORBIDDEN', 'SECURITY REFUSAL: URL must not embed credentials.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw makeCodedError('PROXY_HOST_FORBIDDEN', `SECURITY REFUSAL: non-standard port '${parsed.port}' is forbidden.`);
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (host === 'api.cnb.cool') {
    return { parsed, host, secretKey: 'cnb_token', backend: 'cnb' };
  }
  if (host === 'api.github.com') {
    return { parsed, host, secretKey: 'github_token', backend: 'github' };
  }
  if (PROXY_CNB_RUN_HOST_RE.test(host)) {
    return { parsed, host, secretKey: 'clouddive_api_token', backend: 'gateway' };
  }
  if (PROXY_GH_DEV_HOST_RE.test(host)) {
    return { parsed, host, secretKey: 'clouddive_api_token', backend: 'gateway' };
  }
  throw makeCodedError(
    'PROXY_HOST_FORBIDDEN',
    `SECURITY REFUSAL: Host '${host}' is outside the hardcoded CloudDive allowlist (api.cnb.cool, api.github.com, *.cnb.run, *.app.github.dev).`,
  );
}

function sanitizeProxyRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    const name = String(k || '').trim();
    if (!name || /[\r\n\0:]/.test(name)) {
      throw makeCodedError('PROXY_INVALID_HEADER', `Unsafe request header name '${name}'.`);
    }
    const lower = name.toLowerCase();
    if (lower === 'host') {
      throw makeCodedError('PROXY_HOST_HEADER_FORBIDDEN', 'SECURITY REFUSAL: Custom Host header is forbidden in vault/proxy_fetch.');
    }
    if (lower === 'authorization' || lower === 'proxy-authorization') {
      throw makeCodedError('PROXY_AUTH_HEADER_FORBIDDEN', 'SECURITY REFUSAL: Caller-supplied Authorization header is forbidden; credentials are injected strictly by Worker.');
    }
    if (lower === 'cookie' || lower === 'connection' || lower === 'transfer-encoding' || lower === 'content-length') {
      continue;
    }
    const val = String(v ?? '');
    if (/[\r\n\0]/.test(val)) {
      throw makeCodedError('PROXY_INVALID_HEADER', `Unsafe request header value for '${name}'.`);
    }
    out[name] = val;
  }
  return out;
}

function sanitizeProxyResponseHeaders(rawHeaders, secrets = []) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = String(k || '').toLowerCase();
    if (lower === 'set-cookie' || lower === 'authorization' || lower === 'proxy-authenticate') continue;
    const rawVal = Array.isArray(v) ? v.join(', ') : String(v ?? '');
    out[lower] = sanitizeSecretText(rawVal, secrets);
  }
  return out;
}

function defaultHttpsProxyTransport({ url, method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) {
          res.resume();
          reject(makeCodedError('PROXY_REDIRECT_FORBIDDEN', `SECURITY REFUSAL: vault/proxy_fetch refused HTTP redirect (${status}) to prevent credential exfiltration.`));
          return;
        }
        const chunks = [];
        let total = 0;
        let truncated = false;
        res.on('data', (chunk) => {
          if (total + chunk.length <= MAX_PROXY_RESPONSE_BYTES) {
            chunks.push(chunk);
            total += chunk.length;
          } else if (total < MAX_PROXY_RESPONSE_BYTES) {
            chunks.push(chunk.subarray(0, MAX_PROXY_RESPONSE_BYTES - total));
            total = MAX_PROXY_RESPONSE_BYTES;
            truncated = true;
          } else {
            truncated = true;
          }
        });
        res.on('end', () => {
          const rawLen = res.headers?.['content-length'];
          const enc = String(res.headers?.['content-encoding'] || '').trim().toLowerCase();
          const expectedBytes =
            (!enc || enc === 'identity') && rawLen !== undefined && /^\d+$/.test(String(rawLen).trim())
              ? Number(String(rawLen).trim())
              : null;
          const lengthMismatch = expectedBytes !== null && total !== expectedBytes;
          resolve({
            status,
            headers: res.headers || {},
            body: Buffer.concat(chunks).toString('utf8'),
            truncated: Boolean(truncated || lengthMismatch),
            receivedBytes: total,
            ...(expectedBytes !== null ? { expectedBytes } : {}),
            ...(lengthMismatch ? { lengthMismatch: true } : {}),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(makeCodedError('PROXY_TIMEOUT', `Isolated vault proxy request timed out after ${timeoutMs}ms.`));
    });
    req.on('error', (err) => {
      reject(makeCodedError(err.code || 'PROXY_NETWORK_ERROR', `Isolated vault proxy request failed: ${err.message}`));
    });
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function withTrackedPendingInitOp({ pluginHome, scope, initOpId, generation, leaseToken, kind = 'init_op', requireIfPending = false } = {}, fn) {
  const rawScope = String(scope || '').trim();
  const hasAnyExplicitLease = Boolean(
    (initOpId !== undefined && initOpId !== null && String(initOpId).trim() !== '') ||
      (leaseToken !== undefined && leaseToken !== null && String(leaseToken).trim() !== ''),
  );
  if (!rawScope || rawScope === vaultProvider.DEFAULT_VAULT_SCOPE) {
    if (hasAnyExplicitLease) {
      throw makeCodedError('INIT_OWNERSHIP_CONFLICT', `Stale initOpId/leaseToken cannot be passed for '${kind}' on default scope.`);
    }
    return fn();
  }
  const cleanScope = vaultProvider.validateVaultScope(rawScope, { allowDefault: false });
  const hasExplicitLease = Boolean(initOpId && leaseToken && Number.isSafeInteger(Number(generation)));
  let isPending = false;
  try {
    const inspected = await vaultProvider.inspectInitScope({ pluginHome, scope: cleanScope });
    isPending = Boolean(inspected?.exists && inspected.initState === 'pending');
  } catch {}
  if (!isPending && hasAnyExplicitLease) {
    throw makeCodedError(
      'INIT_OWNERSHIP_CONFLICT',
      `Refusing '${kind}' on scope '${cleanScope}': stale initOpId/leaseToken cannot be used after scope is ready.`,
    );
  }
  if (!isPending && !hasExplicitLease) {
    return fn();
  }
  if (isPending && !requireIfPending && !hasExplicitLease) {
    return fn();
  }
  const started = await vaultProvider.beginInitOp({
    pluginHome,
    scope: cleanScope,
    initOpId,
    generation,
    leaseToken,
    kind,
    workerInstanceId: WORKER_INSTANCE_ID,
  });
  liveInMemoryOpTokens.add(started.opToken);
  let outcome = 'completed';
  try {
    return await fn();
  } catch (err) {
    outcome = err?.code === 'PROXY_TIMEOUT' || /timed? ?out/i.test(String(err?.message || '')) ? 'timeout' : 'failed';
    throw err;
  } finally {
    liveInMemoryOpTokens.delete(started.opToken);
    try {
      await vaultProvider.endInitOp({
        pluginHome,
        scope: cleanScope,
        initOpId,
        generation,
        leaseToken,
        opToken: started.opToken,
        outcome,
      });
    } catch {}
  }
}

async function opVaultProxyFetch(params, { _transportFn = null, _pluginHome = undefined, _rpcContext = null } = {}) {
  const rawEphemeral = typeof params?.ephemeralToken === 'string' ? params.ephemeralToken.trim() : '';
  const hasScope = Boolean(params?.vaultScope && String(params.vaultScope).trim());
  const { parsed, host, secretKey } = assertAllowedProxyUrl(params?.url);
  const method = String(params?.method || 'GET').trim().toUpperCase();
  if (!ALLOWED_PROXY_METHODS.has(method)) {
    throw makeCodedError('PROXY_INVALID_METHOD', `Unsupported HTTP method '${method}'.`);
  }
  const cleanHeaders = sanitizeProxyRequestHeaders(params?.headers);
  const timeoutMs = Math.max(1, Math.min(115000, Number(params?.timeoutMs) || 30000));
  const bodyStr =
    params?.body === undefined || params?.body === null
      ? null
      : typeof params.body === 'string'
        ? params.body
        : JSON.stringify(params.body);

  let token = '';
  let resolvedScope = '';
  let resolvedPluginHome = undefined;
  const initLeaseObj = params?.initLease && typeof params.initLease === 'object' ? params.initLease : null;
  const leaseInitOpId = initLeaseObj?.initOpId ?? params?.initOpId;
  const leaseGeneration = initLeaseObj?.generation ?? params?.generation;
  const leaseToken = initLeaseObj?.leaseToken ?? params?.leaseToken;

  if (!hasScope && rawEphemeral) {
    // Ephemeral discovery-only path for unpersisted isolated accounts: strictly GET on api.cnb.cool / api.github.com!
    if (method !== 'GET' || (host !== 'api.cnb.cool' && host !== 'api.github.com')) {
      throw makeCodedError(
        'PROXY_EPHEMERAL_RESTRICTED',
        `SECURITY REFUSAL: Ephemeral token discovery only allows read-only GET on api.cnb.cool or api.github.com (refused ${method} ${host}).`,
      );
    }
    token = rawEphemeral;
  } else {
    resolvedScope = vaultProvider.validateVaultScope(params?.vaultScope, { allowDefault: false });
    // Strict Fail-Closed lookup: ONLY reads from vaults/<vaultScope>/, NEVER falls back to default or Host vault!
    resolvedPluginHome = _pluginHome !== undefined ? _pluginHome : readTestOverride(params, '_testPluginHome', undefined, _rpcContext);
    const provider = vaultProvider.createVaultProvider({ pluginHome: resolvedPluginHome, scope: resolvedScope });
    token = await provider.getSecret(secretKey);
    if (!token) {
      throw makeCodedError(
        'VAULT_SECRET_MISSING',
        `Isolated vault scope '${resolvedScope}' is missing required credential '${secretKey}' for ${host}. Refusing to fall back to global default vault.`,
        -32011,
      );
    }
  }

  const reqHeaders = {
    'User-Agent': `CloudDive-Cindy-Plugin/${PLUGIN_VERSION_DEFAULT}`,
    ...cleanHeaders,
    Authorization: `Bearer ${token}`,
  };
  if (bodyStr !== null) {
    reqHeaders['Content-Length'] = String(Buffer.byteLength(bodyStr, 'utf8'));
  }

  const transport = typeof _transportFn === 'function' ? _transportFn : defaultHttpsProxyTransport;
  const isMutatingMethod = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  const execTransport = async () => {
    const res = await transport({
      url: parsed,
      method,
      headers: reqHeaders,
      body: bodyStr,
      timeoutMs,
    });
    const status = Number(res?.status || 0);
    if (status >= 300 && status < 400) {
      throw makeCodedError(
        'PROXY_REDIRECT_FORBIDDEN',
        `SECURITY REFUSAL: vault/proxy_fetch refused HTTP redirect (${status}) to prevent credential exfiltration.`,
      );
    }
    const cleanRespHeaders = sanitizeProxyResponseHeaders(res?.headers, [token]);
    const cleanBody = sanitizeSecretText(String(res?.body || ''), [token]);
    const enc = String(cleanRespHeaders['content-encoding'] || '').trim().toLowerCase();
    const rawLen = cleanRespHeaders['content-length'];
    const expectedBytes =
      typeof res?.expectedBytes === 'number'
        ? res.expectedBytes
        : (!enc || enc === 'identity') && rawLen !== undefined && /^\d+$/.test(String(rawLen).trim())
          ? Number(String(rawLen).trim())
          : null;
    const receivedBytes = typeof res?.receivedBytes === 'number' ? res.receivedBytes : Buffer.byteLength(String(res?.body || ''), 'utf8');
    const lengthMismatch = expectedBytes !== null && receivedBytes !== expectedBytes;
    const isTruncated = Boolean(res?.truncated || lengthMismatch);
    return {
      ok: true,
      status,
      headers: cleanRespHeaders,
      body: cleanBody,
      ...(isTruncated ? { truncated: true } : {}),
      ...(expectedBytes !== null ? { expectedBytes } : {}),
      receivedBytes,
    };
  };

  try {
    if (resolvedScope && (isMutatingMethod || Boolean(leaseInitOpId && leaseToken))) {
      return await withTrackedPendingInitOp(
        {
          pluginHome: resolvedPluginHome,
          scope: resolvedScope,
          initOpId: leaseInitOpId,
          generation: leaseGeneration,
          leaseToken,
          kind: `proxy_fetch:${method}`,
          requireIfPending: isMutatingMethod,
        },
        execTransport,
      );
    }
    return await execTransport();
  } catch (err) {
    const safeMsg = sanitizeSecretText(err instanceof Error ? err.message : String(err), [token]);
    throw makeCodedError(err?.code || 'PROXY_NETWORK_ERROR', safeMsg, err?.rpcCode || -32000);
  }
}

async function opVaultPushChatConfig(params, { _transportFn = null, _pluginHome = undefined, _rpcContext = null } = {}) {
  const gatewayRaw = String(params?.baseUrl || params?.gatewayUrl || params?.url || '').trim();
  const { parsed, host, backend } = assertAllowedProxyUrl(gatewayRaw);
  if (backend !== 'gateway') {
    throw makeCodedError(
      'PROXY_HOST_FORBIDDEN',
      `SECURITY REFUSAL: vault/push_chat_config only allows CloudDive gateway hosts (*.cnb.run, *.app.github.dev); refused '${host}'.`,
    );
  }

  const rawPersist = String(params?.persistMode ?? 'memory').trim().toLowerCase();
  if (rawPersist && rawPersist !== 'memory') {
    throw makeCodedError(
      'CHAT_PERSIST_MEMORY_ONLY',
      `SECURITY REFUSAL: vault/push_chat_config strictly enforces persistMode='memory' (refused '${rawPersist}').`,
    );
  }

  const provider = String(params?.provider || '').trim().toLowerCase();
  if (!ALLOWED_CHAT_PROVIDERS.has(provider)) {
    throw makeCodedError('CHAT_INVALID_PROVIDER', `Unsupported AI provider '${provider}'.`);
  }

  // Strict baseUrl validation: custom requires non-empty valid URL (CUSTOM_BASE_URL_REQUIRED / INVALID_AI_BASE_URL),
  // built-in providers normalize supplied URL or fall back to trusted official default URL.
  const rawModelBaseUrl =
    params?.modelBaseUrl !== undefined && params?.modelBaseUrl !== null
      ? params.modelBaseUrl
      : params?.aiBaseUrl !== undefined && params?.aiBaseUrl !== null
        ? params.aiBaseUrl
        : '';
  let modelBaseUrl = '';
  if (provider === 'custom') {
    modelBaseUrl = vaultProvider.validateStrictAiBaseUrl(rawModelBaseUrl, {
      allowEmpty: false,
      emptyErrorCode: 'CUSTOM_BASE_URL_REQUIRED',
    });
  } else if (provider !== 'cnb') {
    if (typeof rawModelBaseUrl === 'string' && rawModelBaseUrl.length > 0) {
      modelBaseUrl = vaultProvider.validateStrictAiBaseUrl(rawModelBaseUrl, { allowEmpty: false });
    } else {
      modelBaseUrl = vaultProvider.resolveDefaultProviderBaseUrl(provider);
    }
  }
  const rawModel = params?.model !== undefined && params?.model !== null ? String(params.model).trim() : '';
  const model = rawModel ? validateSingleLine(rawModel, 'model') : '';
  const rawVisionModel = params?.visionModel !== undefined && params?.visionModel !== null ? String(params.visionModel).trim() : '';
  const visionModel = rawVisionModel ? validateSingleLine(rawVisionModel, 'visionModel') : '';

  const pluginHome = _pluginHome !== undefined ? _pluginHome : readTestOverride(params, '_testPluginHome', undefined, _rpcContext);
  const rawGatewayScope = String(params?.vaultScope || '').trim();
  const isIsolatedGateway = Boolean(rawGatewayScope && rawGatewayScope !== vaultProvider.DEFAULT_VAULT_SCOPE);
  const gatewayScope = isIsolatedGateway
    ? vaultProvider.validateVaultScope(rawGatewayScope, { allowDefault: false })
    : vaultProvider.DEFAULT_VAULT_SCOPE;

  // Determine which Vault scope holds chat_api_key_bundle.
  // Default: isolated gateway defaults to its own isolated scope (NEVER falls back to default!);
  // inherit gateway defaults to 'default'. Caller may explicitly specify aiKeyScope.
  const rawAiKeyScope = String(params?.aiKeyScope || '').trim();
  const aiKeyScope = rawAiKeyScope
    ? vaultProvider.validateVaultScope(rawAiKeyScope, { allowDefault: true })
    : gatewayScope;
  const minKeyGen = Number.isSafeInteger(Number(params?.minKeyGen)) && Number(params?.minKeyGen) > 0 ? Number(params.minKeyGen) : 0;

  let gatewayToken = '';
  let viewerTicket = '';
  let endpointPath = '/viewer/chat/config';
  const authHeaders = {};

  if (isIsolatedGateway) {
    const gwProv = vaultProvider.createVaultProvider({ pluginHome, scope: gatewayScope });
    gatewayToken = (await gwProv.getSecret('clouddive_api_token')) || '';
    if (!gatewayToken) {
      throw makeCodedError(
        'VAULT_SECRET_MISSING',
        `Isolated vault scope '${gatewayScope}' is missing required credential 'clouddive_api_token' for ${host}. Refusing to fall back to global default vault.`,
        -32011,
      );
    }
    endpointPath = '/chat/config';
    authHeaders.Authorization = `Bearer ${gatewayToken}`;
  } else {
    viewerTicket = String(params?.viewerTicket || '').trim();
    if (!viewerTicket || /[\r\n\0\s]/.test(viewerTicket)) {
      throw makeCodedError(
        'VIEWER_TICKET_REQUIRED',
        'Missing or invalid viewerTicket for inherit-mode chat config injection.',
      );
    }
    endpointPath = '/viewer/chat/config';
    authHeaders['X-CloudDive-Ticket'] = viewerTicket;
  }

  let chatApiKey = '';
  let bundleKeyGen = 0;
  if (provider !== 'cnb') {
    const keyRec = await vaultProvider.readChatApiKeyWithOriginInternal({ pluginHome, scope: aiKeyScope, minKeyGen });
    chatApiKey = keyRec.apiKey;
    bundleKeyGen = keyRec.keyGen || 0;
    if (!chatApiKey && provider !== 'custom') {
      throw makeCodedError(
        'CHAT_API_KEY_MISSING',
        `No AI chat API key saved in vault scope '${aiKeyScope}' for provider '${provider}'.`,
        -32012,
      );
    }
    if (chatApiKey) {
      const originProv = String(keyRec.origin?.provider || '').trim().toLowerCase();
      const originBaseNorm = vaultProvider.normalizeOriginBaseUrl(
        keyRec.origin?.baseUrl || vaultProvider.resolveDefaultProviderBaseUrl(originProv),
      );
      if (!keyRec.origin || !originProv || !vaultProvider.isValidHttpBaseUrl(originBaseNorm)) {
        throw makeCodedError(
          'CHAT_KEY_ORIGIN_UNVERIFIED',
          `SECURITY REFUSAL: Saved AI key in vault scope '${aiKeyScope}' is missing verified provider/baseUrl origin metadata; re-save the API key once to confirm its destination before pushing.`,
          -32014,
        );
      }
      const targetBaseNorm = vaultProvider.normalizeOriginBaseUrl(
        modelBaseUrl || vaultProvider.resolveDefaultProviderBaseUrl(provider),
      );
      const providerChanged = originProv !== provider;
      const baseChanged = !targetBaseNorm || originBaseNorm !== targetBaseNorm;
      if (providerChanged || baseChanged) {
        throw makeCodedError(
          'CHAT_KEY_ORIGIN_MISMATCH',
          `SECURITY REFUSAL: Saved AI key in vault scope '${aiKeyScope}' is bound to a different provider/baseUrl (${originProv}${originBaseNorm ? ` · ${originBaseNorm}` : ''}); save a new apiKey before pushing to '${provider}'${targetBaseNorm ? ` (${targetBaseNorm})` : ''}.`,
          -32013,
        );
      }
    }
  }

  const targetUrl = new URL(endpointPath, `${parsed.protocol}//${parsed.host}`);
  const expectedBootId = typeof params?.expectedBootId === 'string' ? params.expectedBootId.trim() : '';
  const hasValidExpectedBootId =
    expectedBootId.length > 0 && expectedBootId.length <= 128 && !/[\r\n\x00-\x1f\x7f\s]/.test(expectedBootId);
  const hasExpectedEpoch = typeof params?.expectedModeEpoch === 'number' && Number.isSafeInteger(params.expectedModeEpoch) && params.expectedModeEpoch >= 0;
  if (!hasValidExpectedBootId || !hasExpectedEpoch) {
    throw makeCodedError(
      'MODE_VERSION_REQUIRED',
      'SECURITY REFUSAL: vault/push_chat_config requires valid expectedBootId and expectedModeEpoch preconditions.',
      -32015,
    );
  }
  const expectedModeEpoch = params.expectedModeEpoch;
  const expectedHostMode = typeof params?.expectedHostMode === 'string' ? params.expectedHostMode.trim() : '';
  const canonicalHostKeySource = `scope:${aiKeyScope}`;
  if (params?.hostKeySource !== undefined && params?.hostKeySource !== null) {
    if (typeof params.hostKeySource !== 'string' || params.hostKeySource.trim() !== canonicalHostKeySource) {
      throw makeCodedError(
        'INVALID_ARGUMENT',
        `vault/push_chat_config hostKeySource mismatch (expected '${canonicalHostKeySource}').`,
      );
    }
  }
  let hostInjectSeq;
  if (params?.hostInjectSeq !== undefined && params?.hostInjectSeq !== null) {
    if (typeof params.hostInjectSeq !== 'number' || !Number.isSafeInteger(params.hostInjectSeq) || params.hostInjectSeq < 1) {
      throw makeCodedError('INVALID_ARGUMENT', 'vault/push_chat_config hostInjectSeq must be a positive safe integer.');
    }
    hostInjectSeq = params.hostInjectSeq;
  }
  const hostKeyGen = provider === 'cnb' ? 0 : (Number.isSafeInteger(bundleKeyGen) && bundleKeyGen >= 0 ? bundleKeyGen : 0);
  const payload = {
    provider,
    ...(modelBaseUrl ? { baseUrl: modelBaseUrl } : {}),
    ...(model ? { model } : {}),
    ...(visionModel ? { visionModel } : {}),
    ...(chatApiKey ? { apiKey: chatApiKey } : {}),
    persistMode: 'memory',
    managedByHost: true,
    hostKeySource: canonicalHostKeySource,
    hostKeyGen,
    ...(hostInjectSeq !== undefined ? { hostInjectSeq } : {}),
    expectedBootId,
    expectedModeEpoch,
    ...(expectedHostMode ? { expectedHostMode } : {}),
  };
  const bodyStr = JSON.stringify(payload);
  const timeoutMs = Math.max(1000, Math.min(30000, Number(params?.timeoutMs) || 15000));
  const secretsToRedact = [chatApiKey, gatewayToken, viewerTicket].filter(Boolean);

  const reqHeaders = {
    'User-Agent': `CloudDive-Cindy-Plugin/${PLUGIN_VERSION_DEFAULT}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
    ...authHeaders,
  };

  const transport = typeof _transportFn === 'function' ? _transportFn : defaultHttpsProxyTransport;
  try {
    const res = await transport({
      url: targetUrl,
      method: 'POST',
      headers: reqHeaders,
      body: bodyStr,
      timeoutMs,
    });
    const status = Number(res?.status || 0);
    if (status >= 300 && status < 400) {
      throw makeCodedError(
        'PROXY_REDIRECT_FORBIDDEN',
        `SECURITY REFUSAL: vault/push_chat_config refused HTTP redirect (${status}) to prevent credential exfiltration.`,
      );
    }
    const respHeaders = res?.headers && typeof res.headers === 'object' ? res.headers : {};
    const ctHeaderKey = Object.keys(respHeaders).find((k) => k.toLowerCase() === 'content-type');
    const contentType = ctHeaderKey ? String(respHeaders[ctHeaderKey] || '') : '';
    const isJsonContentType = /\bapplication\/json\b|\+json\b/i.test(contentType);
    const cleanBody = sanitizeSecretText(String(res?.body || ''), secretsToRedact);
    let parsedResp = null;
    if (cleanBody && isJsonContentType) {
      try {
        parsedResp = JSON.parse(cleanBody);
      } catch {}
    }
    const persistenceMode = String(parsedResp?.persistence?.mode || '').trim().toLowerCase();
    const persistenceNotPersisted = parsedResp?.persistence?.persisted === false;
    const topHasBoot = Boolean(
      parsedResp && typeof parsedResp === 'object' && Object.prototype.hasOwnProperty.call(parsedResp, 'modeBootId') && parsedResp.modeBootId !== undefined,
    );
    const topHasEpoch = Boolean(
      parsedResp && typeof parsedResp === 'object' && Object.prototype.hasOwnProperty.call(parsedResp, 'modeEpoch') && parsedResp.modeEpoch !== undefined,
    );
    const rmObj =
      parsedResp?.runtimeMode && typeof parsedResp.runtimeMode === 'object' && !Array.isArray(parsedResp.runtimeMode)
        ? parsedResp.runtimeMode
        : null;
    const rmHasBoot = Boolean(rmObj && Object.prototype.hasOwnProperty.call(rmObj, 'modeBootId') && rmObj.modeBootId !== undefined);
    const rmHasEpoch = Boolean(rmObj && Object.prototype.hasOwnProperty.call(rmObj, 'modeEpoch') && rmObj.modeEpoch !== undefined);

    const topBootValid = topHasBoot && typeof parsedResp.modeBootId === 'string' && parsedResp.modeBootId.trim().length > 0;
    const topEpochValid =
      topHasEpoch && typeof parsedResp.modeEpoch === 'number' && Number.isSafeInteger(parsedResp.modeEpoch) && parsedResp.modeEpoch >= 0;
    const rmBootValid = rmHasBoot && typeof rmObj.modeBootId === 'string' && rmObj.modeBootId.trim().length > 0;
    const rmEpochValid =
      rmHasEpoch && typeof rmObj.modeEpoch === 'number' && Number.isSafeInteger(rmObj.modeEpoch) && rmObj.modeEpoch >= 0;

    const topComplete = topBootValid && topEpochValid;
    const rmComplete = rmBootValid && rmEpochValid;
    const topPartial = (topHasBoot || topHasEpoch) && !topComplete;
    const rmPartial = (rmHasBoot || rmHasEpoch) && !rmComplete;
    const versionLayerConflict =
      (topBootValid && rmBootValid && parsedResp.modeBootId.trim() !== rmObj.modeBootId.trim()) ||
      (topEpochValid && rmEpochValid && parsedResp.modeEpoch !== rmObj.modeEpoch) ||
      (topHasBoot && !topBootValid) ||
      (topHasEpoch && !topEpochValid) ||
      (rmHasBoot && !rmBootValid) ||
      (rmHasEpoch && !rmEpochValid) ||
      topPartial ||
      rmPartial;

    let respBootId = '';
    let respEpoch = null;
    if (!versionLayerConflict) {
      if (topComplete) {
        respBootId = parsedResp.modeBootId.trim();
        respEpoch = parsedResp.modeEpoch;
      } else if (rmComplete) {
        respBootId = rmObj.modeBootId.trim();
        respEpoch = rmObj.modeEpoch;
      }
    }
    const versionReceiptMatches = !versionLayerConflict && respBootId === expectedBootId && respEpoch === expectedModeEpoch;
    const ok =
      status >= 200 &&
      status < 300 &&
      isJsonContentType &&
      Boolean(parsedResp && typeof parsedResp === 'object' && parsedResp.ok === true) &&
      persistenceMode === 'memory' &&
      persistenceNotPersisted &&
      versionReceiptMatches;
    let failureReason = '';
    let failureCode = parsedResp?.code || '';
    if (!ok) {
      if (status < 200 || status >= 300) {
        failureReason = String(parsedResp?.error || `HTTP ${status}`);
        if (!failureCode && status === 409) failureCode = 'MODE_EPOCH_CONFLICT';
      } else if (!isJsonContentType) {
        failureReason = `Unexpected non-JSON Content-Type '${contentType || 'missing'}' (HTTP ${status})`;
        if (!failureCode) failureCode = 'WEAK_INJECTION_RECEIPT';
      } else if (!parsedResp || parsedResp.ok !== true) {
        failureReason = String(parsedResp?.error || `Gateway did not return JSON { ok: true } (HTTP ${status})`);
        if (!failureCode) failureCode = 'WEAK_INJECTION_RECEIPT';
      } else if (persistenceMode !== 'memory' || !persistenceNotPersisted) {
        failureReason = `Gateway did not confirm persistence.mode='memory' and persisted=false (got mode='${persistenceMode || 'missing'}', persisted=${String(parsedResp?.persistence?.persisted)})`;
        if (!failureCode) failureCode = 'WEAK_INJECTION_RECEIPT';
      } else if (versionLayerConflict) {
        failureReason = `Gateway injection receipt has conflicting or partial modeBootId/modeEpoch across top-level and runtimeMode layers`;
        if (!failureCode) failureCode = 'WEAK_INJECTION_RECEIPT';
      } else {
        failureReason = `Gateway injection receipt version mismatch or missing (expected ${expectedBootId}@${expectedModeEpoch}, got ${respBootId || '<missing>'}@${respEpoch === null ? '<missing>' : respEpoch})`;
        if (!failureCode) failureCode = 'WEAK_INJECTION_RECEIPT';
      }
    }
    return {
      ok,
      status,
      endpoint: endpointPath,
      persistMode: 'memory',
      provider,
      model: parsedResp?.config?.model || model,
      keyScope: aiKeyScope,
      hostKeySource: canonicalHostKeySource,
      hostKeyGen,
      ...(hostInjectSeq !== undefined ? { hostInjectSeq } : {}),
      ...(bundleKeyGen ? { keyGen: bundleKeyGen } : {}),
      ...(respBootId ? { modeBootId: respBootId } : {}),
      ...(respEpoch !== null ? { modeEpoch: respEpoch } : {}),
      gatewayAuthMode: isIsolatedGateway ? 'isolated-bearer' : 'viewer-ticket',
      ...(failureCode ? { code: failureCode } : {}),
      ...(typeof parsedResp?.reason === 'string' && parsedResp.reason ? { reason: parsedResp.reason } : {}),
      ...(parsedResp?.runtimeMode ? { runtimeMode: parsedResp.runtimeMode } : {}),
      ...(parsedResp?.persistence ? { persistence: parsedResp.persistence } : {}),
      ...(parsedResp?.config ? { config: parsedResp.config } : {}),
      ...(!ok ? { error: sanitizeSecretText(failureReason, secretsToRedact) } : {}),
    };
  } catch (err) {
    const safeMsg = sanitizeSecretText(err instanceof Error ? err.message : String(err), secretsToRedact);
    throw makeCodedError(err?.code || 'PROXY_NETWORK_ERROR', safeMsg, err?.rpcCode || -32000);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Dispatcher
// ---------------------------------------------------------------------------

function generateStrongSecret(numBytes = 24) {
  return crypto.randomBytes(numBytes).toString('base64url');
}

async function resolveOperationSecrets(hostSecrets, keys, opts = {}) {
  const options = typeof opts === 'string' ? { pluginHome: opts } : opts || {};
  const pluginHomeOverride = options.pluginHome;
  const rawScope = String(options.vaultScope || '').trim();
  const autoGenerate = Boolean(options.autoGenerate);
  const optionalSet = new Set(Array.isArray(options.optionalKeys) ? options.optionalKeys : []);

  // Isolated scope path — STRICT FAIL-CLOSED: completely ignores hostSecrets & default scope!
  if (rawScope && rawScope !== vaultProvider.DEFAULT_VAULT_SCOPE) {
    const cleanScope = vaultProvider.validateVaultScope(rawScope, { allowDefault: false });
    let scopeDoc = null;
    if (options.requireOwnershipIfPending) {
      const checked = await vaultProvider.assertPendingScopeOwnership({
        pluginHome: pluginHomeOverride,
        scope: cleanScope,
        initOpId: options.initOpId,
        generation: options.generation,
        leaseToken: options.leaseToken,
        allowReady: true,
      });
      scopeDoc = checked.doc;
    } else {
      try {
        scopeDoc = vaultProvider.loadProviderDescriptor(pluginHomeOverride, cleanScope);
      } catch {}
    }

    const remoteAttempted = Boolean(scopeDoc?.remoteSecretsAttempted === true);
    const effectiveAutoGenerate = remoteAttempted ? false : autoGenerate;
    const provider = vaultProvider.createVaultProvider({ pluginHome: pluginHomeOverride, scope: cleanScope });
    const out = {};

    // Map method-scoped aliases to canonical keys stored inside vaults/<scope>/
    const aliasCandidates = {
      cnb_git_token: ['cnb_token', 'cnb_git_token'],
      gateway_sync_token: ['clouddive_api_token', 'gateway_sync_token'],
      archive_key: ['archive_key'],
      github_sync_pat: ['github_token', 'github_sync_pat'],
    };

    for (const k of keys) {
      const candidates = aliasCandidates[k] || [k];
      let val = null;
      for (const cand of candidates) {
        val = await provider.getSecret(cand);
        if (typeof val === 'string' && val.trim()) {
          val = val.trim();
          break;
        }
        val = null;
      }
      if (!val && effectiveAutoGenerate && (k === 'gateway_sync_token' || k === 'archive_key')) {
        const canonicalKey = k === 'gateway_sync_token' ? 'clouddive_api_token' : 'archive_key';
        val = generateStrongSecret(24);
        await provider.setSecret(canonicalKey, val);
      }
      if (val) {
        out[k] = val;
      } else if (!optionalSet.has(k)) {
        const canonicalName = candidates[0];
        if (remoteAttempted && (k === 'gateway_sync_token' || k === 'archive_key')) {
          throw makeCodedError(
            'VAULT_SECRET_MISSING_AFTER_ATTEMPT',
            `Isolated vault scope '${cleanScope}' is missing required secret '${canonicalName}' after remoteSecretsAttempted=true; refusing silent key regeneration.`,
            -32011,
          );
        }
        throw makeCodedError(
          'VAULT_SECRET_MISSING',
          `Isolated vault scope '${cleanScope}' is missing required secret '${canonicalName}'. Refusing to fall back to global default vault.`,
          -32011,
        );
      }
    }
    return out;
  }

  // Default global-inherit path (100% backward compatible)
  const merged = {};
  for (const k of keys) {
    const val = hostSecrets && typeof hostSecrets[k] === 'string' ? hostSecrets[k].trim() : '';
    if (val) merged[k] = val;
  }
  const missing = keys.filter((k) => !merged[k]);
  if (missing.length === 0) return merged;
  try {
    const provider = vaultProvider.createVaultProvider({ pluginHome: pluginHomeOverride, scope: vaultProvider.DEFAULT_VAULT_SCOPE });
    if (provider.provider === 'local-vault') {
      for (const k of missing) {
        try {
          const v = await provider.getSecret(k);
          if (typeof v === 'string' && v.trim()) merged[k] = v.trim();
        } catch {}
      }
    }
  } catch {}
  return merged;
}

async function handleRpcMethod(method, params, cindyMeta = null, rpcContext = null) {
  if (!isTestOverridesAllowed(rpcContext) && hasTestOverrideParams(params)) {
    throw makeCodedError(
      'TEST_OVERRIDE_FORBIDDEN',
      'SECURITY REFUSAL: Internal _test* override parameters are forbidden outside explicit test mode.',
      -32602,
    );
  }
  const testPluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
  const secrets = cindyMeta && typeof cindyMeta.secrets === 'object' ? cindyMeta.secrets : {};
  switch (method) {
    case 'health/ping':
      return {
        ok: true,
        nodeVersion: process.version,
        platform: process.platform,
        hasGit: Boolean(findExecutableOnPath('git')),
        hasGh: Boolean(findExecutableOnPath('gh')),
      };
    case 'plugin/init_home':
      vaultProvider.initPluginHome({
        pluginHome: params?.pluginHome,
        pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
      });
      return vaultProvider.getPluginHomeStatus({
        pluginHome: params?.pluginHome,
        pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
      });
    case 'plugin/home_status':
      return vaultProvider.getPluginHomeStatus({
        pluginHome: params?.pluginHome,
        ensureInit: Boolean(params?.ensureInit),
        pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
      });
    case 'plugin/sync_profiles':
      return vaultProvider.syncPluginProfiles({
        pluginHome: params?.pluginHome,
        profiles: params?.profiles,
        defaultProfileId: params?.defaultProfileId,
        pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
      });
    case 'vault/status':
    case 'vault/health_check': {
      const scope = params?.scope ? vaultProvider.validateVaultScope(params.scope, { allowDefault: true }) : vaultProvider.DEFAULT_VAULT_SCOPE;
      const provider = vaultProvider.createVaultProvider({ pluginHome: params?.pluginHome, scope });
      const status = await provider.status();
      return vaultProvider.redactVaultSummary(status, scope);
    }
    case 'vault/list_scopes': {
      const scopes = await vaultProvider.listVaultScopes({ pluginHome: params?.pluginHome });
      return { ok: true, scopes };
    }
    case 'vault/scope_status': {
      const scope = vaultProvider.validateVaultScope(params?.scope, { allowDefault: true });
      const provider = vaultProvider.createVaultProvider({ pluginHome: params?.pluginHome, scope });
      return vaultProvider.redactVaultSummary(await provider.status(), scope);
    }
    case 'vault/inspect_init_scope': {
      return vaultProvider.inspectInitScope({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
      });
    }
    case 'vault/acquire_kv_lock': {
      try {
        return await vaultProvider.acquireKvLock({
          pluginHome: params?.pluginHome ?? testPluginHome,
          waitMs: params?.waitMs,
          lockId: params?.lockId || '',
          clientId: params?.clientId || '',
          notAfter: params?.notAfter,
          casSupported: params?.casSupported === true,
        });
      } catch (err) {
        const code = typeof err?.code === 'string' ? err.code : '';
        const DEFINITE_NOT_ACQUIRED_CODES = new Set([
          'KV_LOCK_QUARANTINED_PUT_UNKNOWN',
          'KV_LOCK_REQUEST_EXPIRED',
          'KV_LOCK_ORPHANED_REQUIRES_RECOVERY',
          'KV_LOCK_TIMEOUT',
          'VAULT_KV_LOCK_BUSY',
          'KV_LOCK_CANCELLED',
        ]);
        if (DEFINITE_NOT_ACQUIRED_CODES.has(code)) {
          return {
            ok: false,
            lockNotAcquired: true,
            errorCode: code,
            message: err instanceof Error ? err.message : String(err),
            ...(err?.details && typeof err.details === 'object' ? { details: err.details } : {}),
          };
        }
        throw err;
      }
    }
    case 'vault/begin_kv_put': {
      return vaultProvider.beginKvPut({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
        writeId: params?.writeId || '',
        expectedRev: params?.expectedRev,
        previousRev: params?.previousRev,
        dev: params?.dev,
        ino: params?.ino,
      });
    }
    case 'vault/commit_kv_put': {
      return vaultProvider.commitKvPut({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
        writeId: params?.writeId || '',
        expectedRev: params?.expectedRev,
        dev: params?.dev,
        ino: params?.ino,
      });
    }
    case 'vault/quarantine_kv_put': {
      return vaultProvider.quarantineKvPut({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
        writeId: params?.writeId || '',
        expectedRev: params?.expectedRev,
        previousRev: params?.previousRev,
        dev: params?.dev,
        ino: params?.ino,
        reason: params?.reason,
      });
    }
    case 'vault/reconcile_kv_quarantine': {
      return vaultProvider.reconcileKvQuarantine({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
        writeId: params?.writeId || '',
        observedRev: params?.observedRev,
        observedWriteId: params?.observedWriteId || '',
      });
    }
    case 'vault/verify_kv_lock': {
      return vaultProvider.verifyKvLock({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
        dev: params?.dev,
        ino: params?.ino,
      });
    }
    case 'vault/inspect_kv_lock': {
      return vaultProvider.inspectKvLock({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
      });
    }
    case 'vault/release_kv_lock': {
      return vaultProvider.releaseKvLock({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
        dev: params?.dev,
        ino: params?.ino,
        cancelPending: params?.cancelPending === true,
        notAfter: params?.notAfter,
        clockSkewSafetyMs: params?.clockSkewSafetyMs,
      });
    }
    case 'vault/force_recover_kv_lock': {
      return vaultProvider.forceRecoverOrphanedKvLock({
        pluginHome: params?.pluginHome ?? testPluginHome,
        lockId: params?.lockId || '',
        expectedLockId: params?.expectedLockId || '',
        writeId: params?.writeId || '',
        confirmInFlightPutExcluded: params?.confirmInFlightPutExcluded === true,
        reason: params?.reason || '',
        expectedPid: params?.expectedPid,
        force: params?.force,
      });
    }
    case 'vault/init_scope': {
      return vaultProvider.initVaultScope({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        mode: params?.mode || 'file-encrypted',
        endpoint: params?.endpoint || '',
        healthPath: params?.healthPath || '/v1/sys/health',
        statusPath: params?.statusPath || '',
        secretPathTemplate: params?.secretPathTemplate || '',
        valueJsonPath: params?.valueJsonPath || 'data.data.value',
        tokenEnv: params?.tokenEnv || '',
        tokenHeader: params?.tokenHeader || 'X-Vault-Token',
        passphraseEnv: params?.passphraseEnv || '',
        initialSecrets: params?.initialSecrets || null,
        ownerProfileId: params?.ownerProfileId || '',
        createOnly: Boolean(params?.createOnly),
        allowOverwrite: Boolean(params?.allowOverwrite),
        resumeInit: Boolean(params?.resumeInit),
        allowIdleHandover: Boolean(params?.allowIdleHandover),
        expectedInitOpId: params?.expectedInitOpId || '',
        expectedGeneration: params?.expectedGeneration,
        initJournal: params?.initJournal || null,
        pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
      });
    }
    case 'vault/prepare_init_secrets': {
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: params?.scope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'vault/prepare_init_secrets',
          requireIfPending: true,
        },
        () =>
          vaultProvider.prepareInitSecrets({
            pluginHome: targetHome,
            scope: params?.scope,
            initOpId: params?.initOpId,
            generation: params?.generation,
            leaseToken: params?.leaseToken,
            userApiToken: params?.userApiToken || '',
          }),
      );
    }
    case 'vault/begin_init_op': {
      return vaultProvider.beginInitOp({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
        kind: params?.kind || 'init_op',
        opToken: params?.opToken || '',
        workerInstanceId: WORKER_INSTANCE_ID,
        clientRequestId: params?.clientRequestId || '',
      });
    }
    case 'vault/end_init_op': {
      return vaultProvider.endInitOp({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
        opToken: params?.opToken || '',
        outcome: params?.outcome || 'completed',
      });
    }
    case 'vault/mark_init_lease_draining': {
      return vaultProvider.markInitLeaseDraining({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
      });
    }
    case 'vault/reconcile_init_op': {
      return vaultProvider.reconcileInitOp({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
        clientRequestId: params?.clientRequestId || '',
        opToken: params?.opToken || '',
        workerInstanceId: WORKER_INSTANCE_ID,
        activeInMemoryOpTokens: [...liveInMemoryOpTokens],
      });
    }
    case 'vault/update_init_journal': {
      return vaultProvider.updateInitJournal({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
        patch: params?.patch || {},
      });
    }
    case 'vault/reconcile_devcontainer_journal': {
      return vaultProvider.reconcileDevcontainerJournal({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        ownerProfileId: params?.ownerProfileId || '',
        expectedRepo: params?.expectedRepo || '',
        expectedRepoStableId: params?.expectedRepoStableId || '',
        expectedBranch: params?.expectedBranch || '',
        verifiedTemplateSha: params?.verifiedTemplateSha || '',
        expectedInitOpId: params?.expectedInitOpId || '',
        expectedGeneration: params?.expectedGeneration || 0,
      });
    }
    case 'vault/mark_scope_ready': {
      return vaultProvider.markScopeReady({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        ownerProfileId: params?.ownerProfileId || '',
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
        kvInitOpId: params?.kvInitOpId,
      });
    }
    case 'vault/rollback_scope': {
      return vaultProvider.rollbackVaultScope({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        ownerProfileId: params?.ownerProfileId || '',
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
      });
    }
    case 'vault/release_init_lease': {
      return vaultProvider.releaseInitLease({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
      });
    }
    case 'vault/set_secret': {
      return vaultProvider.setScopeSecret({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        key: params?.key,
        value: params?.value,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
      });
    }
    case 'vault/delete_secret': {
      return vaultProvider.deleteScopeSecret({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        key: params?.key,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
      });
    }
    case 'vault/delete_scope_manual':
    case 'vault/delete_scope': {
      return vaultProvider.deleteVaultScopeManual({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
      });
    }
    case 'vault/set_chat_api_key': {
      // Pre-projection mixed-param rejection via Object.prototype.hasOwnProperty!
      vaultProvider.assertNoForbiddenChatKeyParams(
        params,
        vaultProvider.FORBIDDEN_SET_CHAT_KEY_PARAMS,
        'vault/set_chat_api_key',
      );
      if (typeof params?.expectedClearSeq !== 'number' || !Number.isSafeInteger(params.expectedClearSeq) || params.expectedClearSeq < 0) {
        throw makeCodedError('INVALID_ARGUMENT', 'vault/set_chat_api_key requires non-negative safe integer expectedClearSeq.');
      }
      if (typeof params?.minKeyGen !== 'number' || !Number.isSafeInteger(params.minKeyGen) || params.minKeyGen < 0) {
        throw makeCodedError('INVALID_ARGUMENT', 'vault/set_chat_api_key requires non-negative safe integer minKeyGen.');
      }
      if (typeof params?.keyGen !== 'number' || !Number.isSafeInteger(params.keyGen) || params.keyGen < 1) {
        throw makeCodedError('INVALID_ARGUMENT', 'vault/set_chat_api_key requires positive safe integer keyGen (> 0).');
      }
      if (typeof params?.saveOpId !== 'string' || !params.saveOpId.trim() || params.saveOpId.trim().length > 128 || /[\r\n\0]/.test(params.saveOpId)) {
        throw makeCodedError('INVALID_ARGUMENT', 'vault/set_chat_api_key requires non-empty single-line string saveOpId.');
      }
      const targetHome = params?.pluginHome ?? testPluginHome;
      const targetScope = params?.scope || vaultProvider.DEFAULT_VAULT_SCOPE;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: targetScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'vault/set_chat_api_key',
          requireIfPending: targetScope !== vaultProvider.DEFAULT_VAULT_SCOPE,
        },
        () =>
          vaultProvider.setChatApiKey({
            pluginHome: targetHome,
            scope: targetScope,
            apiKey: params?.apiKey ?? params?.value,
            provider: params?.provider || '',
            baseUrl: params?.baseUrl ?? params?.modelBaseUrl ?? '',
            minKeyGen: params.minKeyGen,
            expectedClearSeq: params.expectedClearSeq,
            saveOpId: params.saveOpId,
            keyGen: params.keyGen,
            initOpId: params?.initOpId,
            generation: params?.generation,
            leaseToken: params?.leaseToken,
            pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
          }),
      );
    }
    case 'vault/clear_chat_api_key': {
      // Pre-projection mixed-param rejection via Object.prototype.hasOwnProperty!
      vaultProvider.assertNoForbiddenChatKeyParams(
        params,
        vaultProvider.FORBIDDEN_CLEAR_CHAT_KEY_PARAMS,
        'vault/clear_chat_api_key',
      );
      if (typeof params?.clearSeq !== 'number' || !Number.isSafeInteger(params.clearSeq) || params.clearSeq <= 0) {
        throw makeCodedError('INVALID_ARGUMENT', 'vault/clear_chat_api_key requires positive safe integer clearSeq (> 0).');
      }
      if (typeof params?.minKeyGen !== 'number' || !Number.isSafeInteger(params.minKeyGen) || params.minKeyGen <= 0) {
        throw makeCodedError('INVALID_ARGUMENT', 'vault/clear_chat_api_key requires positive safe integer minKeyGen (> 0).');
      }
      return vaultProvider.clearChatApiKey({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope || vaultProvider.DEFAULT_VAULT_SCOPE,
        minKeyGen: params.minKeyGen,
        clearSeq: params.clearSeq,
        reason: params?.reason,
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
      });
    }
    case 'vault/chat_key_status': {
      return vaultProvider.getChatApiKeyStatus({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope || vaultProvider.DEFAULT_VAULT_SCOPE,
        minKeyGen: params?.minKeyGen,
      });
    }
    case 'vault/push_chat_config':
      return opVaultPushChatConfig(params || {}, { _rpcContext: rpcContext });
    case 'vault/proxy_fetch':
      return opVaultProxyFetch(params || {}, { _rpcContext: rpcContext });
    case 'local/scan_clouddive_home':
      return scanCloudDiveHome(params?.homeDir);
    case 'local/read_workdir_file':
      return readWorkdirTextFile(params || {});
    case 'local/write_workdir_file':
      return writeWorkdirTextFile(params || {});
    case 'cnb/bootstrap_repo': {
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: params?.vaultScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'cnb/bootstrap_repo',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], {
            pluginHome: targetHome,
            vaultScope: params?.vaultScope,
            requireOwnershipIfPending: true,
            initOpId: params?.initOpId,
            generation: params?.generation,
            leaseToken: params?.leaseToken,
          });
          return opCnbBootstrapRepo(params || {}, eff, rpcContext);
        },
      );
    }
    case 'cnb/inspect_remote_secrets': {
      const hasEphemeral = Boolean(typeof params?.ephemeralToken === 'string' && params.ephemeralToken.trim());
      const eff = hasEphemeral && !params?.vaultScope
        ? { cnb_git_token: params.ephemeralToken.trim() }
        : await resolveOperationSecrets(secrets, ['cnb_git_token', 'gateway_sync_token', 'archive_key'], {
            pluginHome: testPluginHome,
            vaultScope: params?.vaultScope,
            optionalKeys: ['gateway_sync_token', 'archive_key'],
          });
      return opCnbInspectRemoteSecrets(params || {}, eff, rpcContext);
    }
    case 'cnb/adopt_remote_secrets_to_scope': {
      const srcScope = params?.sourceVaultScope || params?.vaultScope || '';
      const hasEphemeral = Boolean(typeof params?.ephemeralToken === 'string' && params.ephemeralToken.trim());
      const eff = hasEphemeral && !srcScope
        ? { cnb_git_token: params.ephemeralToken.trim() }
        : await resolveOperationSecrets(secrets, ['cnb_git_token'], {
            pluginHome: testPluginHome,
            vaultScope: srcScope,
          });
      return opCnbAdoptRemoteSecretsToScope(params || {}, eff, rpcContext);
    }
    case 'cnb/sync_secrets': {
      // Explicit action whitelist prevents unknown actions from falling through to secret writes
      const rawAction =
        params?.action === undefined || params?.action === null || params?.action === ''
          ? 'sync'
          : String(params.action).trim();
      if (!ALLOWED_CNB_SYNC_ACTIONS.has(rawAction)) {
        throw makeCodedError(
          'INVALID_ACTION',
          `Unsupported cnb/sync_secrets action '${rawAction}'. Allowed: sync, inspect, adopt_to_scope, prepare_isolated_new.`,
          -32602,
        );
      }
      if (rawAction === 'inspect') {
        const eff = await resolveOperationSecrets(secrets, ['cnb_git_token', 'gateway_sync_token', 'archive_key'], {
          pluginHome: testPluginHome,
          vaultScope: params?.vaultScope,
          optionalKeys: ['gateway_sync_token', 'archive_key'],
        });
        return opCnbInspectRemoteSecrets(params || {}, eff, rpcContext);
      }
      if (rawAction === 'adopt_to_scope') {
        const srcScope = params?.sourceVaultScope || params?.vaultScope || '';
        const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], {
          pluginHome: testPluginHome,
          vaultScope: srcScope,
        });
        return opCnbAdoptRemoteSecretsToScope(params || {}, eff, rpcContext);
      }
      if (rawAction === 'prepare_isolated_new') {
        const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], {
          pluginHome: testPluginHome,
        });
        return opCnbPrepareIsolatedNew(params || {}, eff, rpcContext);
      }
      const apiTokenOnly = resolveSyncApiTokenOnly(params);
      const needKeys = apiTokenOnly
        ? ['cnb_git_token', 'gateway_sync_token']
        : ['cnb_git_token', 'gateway_sync_token', 'archive_key'];
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: params?.vaultScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'cnb/sync_secrets',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets(secrets, needKeys, {
            pluginHome: targetHome,
            vaultScope: params?.vaultScope,
            autoGenerate: Boolean(params?.autoGenerateSecrets),
            requireOwnershipIfPending: true,
            initOpId: params?.initOpId,
            generation: params?.generation,
            leaseToken: params?.leaseToken,
          });
          return opCnbSyncSecrets(params || {}, eff, rpcContext);
        },
      );
    }
    case 'cnb/patch_spec': {
      const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], {
        pluginHome: params?.pluginHome ?? testPluginHome,
        vaultScope: params?.vaultScope,
      });
      return opCnbPatchSpec(params || {}, eff, rpcContext);
    }
    case 'github/sync_secrets': {
      const apiTokenOnly = resolveSyncApiTokenOnly(params);
      const needKeys = apiTokenOnly
        ? ['gateway_sync_token', 'github_sync_pat']
        : ['gateway_sync_token', 'archive_key', 'github_sync_pat'];
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: params?.vaultScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'github/sync_secrets',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets(secrets, needKeys, {
            pluginHome: targetHome,
            vaultScope: params?.vaultScope,
            autoGenerate: Boolean(params?.autoGenerateSecrets),
            requireOwnershipIfPending: true,
            initOpId: params?.initOpId,
            generation: params?.generation,
            leaseToken: params?.leaseToken,
          });
          return opGithubSyncSecrets(params || {}, eff, rpcContext);
        },
      );
    }
    case 'templates/render_devcontainer':
      return { ok: true, content: renderGithubDevcontainerJson(params || {}) };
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

let _stdioServerStarted = false;

function startServer() {
  if (_stdioServerStarted) return;
  _stdioServerStarted = true;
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
      // Host-forged `req.cindy` carries method-scoped safeStorage secrets; never read secrets from req.params.
      const result = await handleRpcMethod(req.method, req.params, req.cindy || null, { fromStdio: true });
      if (id !== null) {
        sendJsonLine({ jsonrpc: '2.0', id, result });
      }
    } catch (err) {
      if (id !== null) {
        const scrubList = [];
        if (req?.cindy?.secrets && typeof req.cindy.secrets === 'object') {
          for (const v of Object.values(req.cindy.secrets)) {
            if (typeof v === 'string' && v.length >= 6) scrubList.push(v);
          }
        }
        if (typeof req?.params?.value === 'string' && req.params.value.length >= 6) {
          scrubList.push(req.params.value);
        }
        for (const extraKey of ['ephemeralToken', 'vaultPlatformToken', 'userApiToken', 'apiKey', 'viewerTicket']) {
          if (typeof req?.params?.[extraKey] === 'string' && req.params[extraKey].length >= 6) {
            scrubList.push(req.params[extraKey]);
          }
        }
        if (req?.params?.initialSecrets && typeof req.params.initialSecrets === 'object') {
          for (const v of Object.values(req.params.initialSecrets)) {
            if (typeof v === 'string' && v.length >= 6) scrubList.push(v);
          }
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        sendJsonLine({
          jsonrpc: '2.0',
          id,
          error: {
            code: typeof err?.rpcCode === 'number' ? err.rpcCode : -32000,
            message: sanitizeSecretText(rawMsg, scrubList),
            ...(typeof err?.code === 'string' && err.code ? { data: { code: err.code } } : {}),
          },
        });
      }
    }
  });
}

function isCloudDiveGhostId(rawId) {
  const id = String(rawId || '').trim();
  if (!id) return false;
  return id === 'clouddive' || id.endsWith(':clouddive');
}

function evaluateWorkerAutoStart({
  env = process.env,
  isMain = require.main === module,
  hasGlobalCindyNode = Boolean(globalThis.__CINDY_NODE__),
} = {}) {
  const noAutostart = String(env?.CLOUDDIVE_WORKER_NO_AUTOSTART || '') === '1';
  const rawCindyGhostId = String(env?.CINDY_GHOST_ID || '').trim();
  const isRootGhost = rawCindyGhostId.startsWith('_root__');
  const isCloudDiveGhostEnv = isCloudDiveGhostId(rawCindyGhostId);
  const isOtherGhost = Boolean(rawCindyGhostId && !isCloudDiveGhostEnv);
  // Veto rules strictly override BOTH require.main === module AND globalThis.__CINDY_NODE__!
  if (noAutostart || isRootGhost || isOtherGhost) {
    return false;
  }
  return Boolean(isMain || hasGlobalCindyNode || isCloudDiveGhostEnv);
}

if (evaluateWorkerAutoStart()) {
  startServer();
}

module.exports = {
  ALLOWED_CONFIG_KEYS,
  WORKER_INSTANCE_ID,
  liveInMemoryOpTokens,
  isCloudDiveGhostId,
  evaluateWorkerAutoStart,
  startServer,
  sanitizeSecretText,
  assertAllowedProxyUrl,
  sanitizeProxyRequestHeaders,
  opVaultProxyFetch,
  opVaultPushChatConfig,
  parseSafeEnvFile,
  scanCloudDiveHome,
  readWorkdirTextFile,
  writeWorkdirTextFile,
  resolveConfinedRepoFile,
  patchCnbYamlSpec,
  parseCnbSecretsYaml,
  isExactAllowedSlug,
  sha256Fingerprint8,
  mergeCnbSecretsYaml,
  renderCnbBootstrapFiles,
  renderGithubDevcontainerJson,
  opCnbBootstrapRepo,
  opCnbInspectRemoteSecrets,
  opCnbAdoptRemoteSecretsToScope,
  opCnbPrepareIsolatedNew,
  opCnbSyncSecrets,
  opCnbPatchSpec,
  opGithubSyncSecrets,
  resolveOperationSecrets,
  handleRpcMethod,
  vaultProvider,
};
