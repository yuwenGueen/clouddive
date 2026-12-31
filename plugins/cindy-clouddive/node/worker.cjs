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
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const tls = require('node:tls');
const vaultProvider = require('./vault-provider.cjs');

const PLUGIN_VERSION_DEFAULT = '0.6.0';
const WORKER_INSTANCE_ID = crypto.randomUUID();
const liveInMemoryOpTokens = new Set();

function assertSyncActionOnly(method, params) {
  if (params !== undefined && params !== null && Object.prototype.hasOwnProperty.call(params, 'action')) {
    if (params.action !== undefined && params.action !== 'sync') {
      throw makeCodedError(
        'INVALID_ACTION',
        `Unsupported ${method} action ${JSON.stringify(params.action)}. Only omitted or 'sync' is allowed.`,
        -32602,
      );
    }
  }
}

function assertApiTokenOnlyMethod(method, params) {
  if (params?.allowArchiveKeyWrite === true || params?.apiTokenOnly === false) {
    throw makeCodedError(
      'ARCHIVE_KEY_WRITE_FORBIDDEN',
      `Method '${method}' is strictly API-token-only and forbids writing CLOUDDIVE_ARCHIVE_KEY.`,
      -32602,
    );
  }
}

function assertGlobalOnlySource(method, params, { allowTargetScope = false } = {}) {
  const rawVaultScope = String(params?.vaultScope || '').trim();
  const rawSourceScope = String(params?.sourceVaultScope || '').trim();
  const rawEphemeral = typeof params?.ephemeralToken === 'string' ? params.ephemeralToken.trim() : '';
  if (rawVaultScope && rawVaultScope !== vaultProvider.DEFAULT_VAULT_SCOPE) {
    throw makeCodedError(
      'SCOPED_METHOD_REQUIRED',
      `Global method '${method}' forbids isolated vaultScope '${rawVaultScope}'; use the dedicated *_scoped or unbound method instead.`,
      -32602,
    );
  }
  if (rawSourceScope && rawSourceScope !== vaultProvider.DEFAULT_VAULT_SCOPE) {
    throw makeCodedError(
      'SCOPED_METHOD_REQUIRED',
      `Global method '${method}' forbids sourceVaultScope '${rawSourceScope}'; use the unbound method instead.`,
      -32602,
    );
  }
  if (rawEphemeral) {
    throw makeCodedError(
      'SCOPED_METHOD_REQUIRED',
      `Global method '${method}' forbids ephemeralToken; use the unbound method instead.`,
      -32602,
    );
  }
  if (!allowTargetScope) {
    const rawScope = String(params?.scope || '').trim();
    if (rawScope && rawScope !== vaultProvider.DEFAULT_VAULT_SCOPE) {
      throw makeCodedError(
        'SCOPED_METHOD_REQUIRED',
        `Global method '${method}' forbids scope '${rawScope}'; use the dedicated *_scoped method instead.`,
        -32602,
      );
    }
  }
}

function requireIsolatedScope(method, params) {
  if (typeof params?.ephemeralToken === 'string' && params.ephemeralToken.trim()) {
    throw makeCodedError(
      'INVALID_ARGUMENT',
      `Scoped method '${method}' forbids ephemeralToken; store credentials in the isolated vault scope.`,
      -32602,
    );
  }
  const cleanScope = vaultProvider.validateVaultScope(params?.vaultScope, { allowDefault: false });
  const rawSourceScope = String(params?.sourceVaultScope || '').trim();
  if (rawSourceScope && rawSourceScope !== cleanScope) {
    throw makeCodedError(
      'INVALID_ARGUMENT',
      `Scoped method '${method}' forbids mixed sourceVaultScope '${rawSourceScope}'.`,
      -32602,
    );
  }
  return cleanScope;
}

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
const SECRETS_FILE_RE = /^[A-Za-z0-9_.-]+\.ya?ml$/i;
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
  const s = String(raw || 'clouddive.yml').trim();
  const lower = s.toLowerCase();
  if (
    !s ||
    s.includes('/') ||
    s.includes('\\') ||
    s.includes('..') ||
    lower === '.cnb.yml' ||
    lower === '.cnb.yaml' ||
    lower.startsWith('.git') ||
    !SECRETS_FILE_RE.test(s)
  ) {
    throw makeCodedError(
      'INVALID_SECRETS_FILE',
      `Invalid CNB secrets filename '${raw}'. Expected a single root-level .yml/.yaml filename (not .cnb.yml).`,
    );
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

function validateSingleLine(raw, label, { allowEmpty = false } = {}) {
  const s = String(raw ?? '').trim();
  if (/[\r\n\0]/.test(s) || (!allowEmpty && !s)) {
    throw new Error(`Invalid ${label}: must be a ${allowEmpty ? '' : 'non-empty '}single-line string.`);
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

function isCnbSecretRepoTokenForbidden(status, data) {
  if (status === 403 && data && typeof data === 'object') {
    if (Number(data.errcode) === 7) return true;
    if (typeof data.errmsg === 'string' && /secret\s+repos?(?:itory)?(?:\s*\(s\))?(?:\s+that)?\s+do(?:es)?\s+not\s+support\s+token\s+access/i.test(data.errmsg)) {
      return true;
    }
  }
  if (status === 200 && data && typeof data === 'object') {
    const raw =
      typeof data.visibility_level === 'string'
        ? data.visibility_level
        : typeof data.visibility === 'string'
          ? data.visibility
          : '';
    if (raw.trim().toLowerCase() === 'secret') return true;
  }
  return false;
}

function verifyCnbAuthenticatedPrivateRepo(repoSlug, cnbToken, { apiEndpoint = 'https://api.cnb.cool', timeoutMs = 8000 } = {}) {
  const encodedPath = `/${repoSlug.split('/').map(encodeURIComponent).join('/')}`;
  const targetUrl = new URL(encodedPath, apiEndpoint);
  const client = targetUrl.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = client.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.cnb.api+json',
          Authorization: `Bearer ${cnbToken}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          if (bytes < 65536) {
            chunks.push(c);
            bytes += c.length;
          }
        });
        res.on('end', () => {
          const code = Number(res.statusCode || 0);
          let data = null;
          try {
            data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {}
          if (isCnbSecretRepoTokenForbidden(code, data)) {
            reject(
              makeCodedError(
                'CNB_SECRET_REPO_TOKEN_FORBIDDEN',
                `CNB repository '${repoSlug}' is a Secret repository that does not support token access (HTTP ${code}${data?.errcode !== undefined ? `, errcode=${data.errcode}` : ''}).`,
              ),
            );
            return;
          }
          if (code === 200) {
            const rawVis =
              typeof data?.visibility_level === 'string'
                ? data.visibility_level
                : typeof data?.visibility === 'string'
                  ? data.visibility
                  : '';
            const vis = rawVis.trim().toLowerCase();
            if (!vis) {
              reject(makeCodedError('REPO_VISIBILITY_UNKNOWN', `SECURITY REFUSAL: CNB repo '${repoSlug}' returned missing visibility.`));
              return;
            }
            if (vis !== 'private') {
              reject(makeCodedError('PUBLIC_REPO_REFUSED', `SECURITY REFUSAL: CNB repo '${repoSlug}' is not private (visibility=${rawVis}).`));
              return;
            }
          }
          resolve({ ok: code === 200, status: code, data });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('CNB repo check timed out.')));
    req.on('error', (err) => reject(new Error(sanitizeSecretText(err.message, [cnbToken]))));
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
  const remoteUrl = buildCnbRemoteUrl(repo, readTestOverride(params, '_testGitBaseUrl', '', rpcContext));
  const beforePushHook = readTestOverride(params, '_testBeforePush', null, rpcContext);

  const files = renderCnbBootstrapFiles({ image, secretsFileUrl, port, stateTag, cpus, resolution });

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
      if (hasRemoteBranch && fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      resolveConfinedRepoFile(workDir, relPath);
      fs.writeFileSync(target, content, 'utf8');
      written.push(relPath);
    }

    if (written.length === 0) {
      return { ok: true, repo, branch, written: [], skippedExisting: true };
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
    return { ok: true, repo, branch, written, skippedExisting: false };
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

  for (let i = 0; i < lines.length; i += 1) {
    const [body] = yamlSplitEol(lines[i]);
    if (yamlBlankOrComment(body) || body.startsWith(' ') || body.startsWith('\t')) continue;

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

  return { apiToken, archiveKey, allowSlugs };
}

async function readCnbRemoteSecretsFile({
  cnbToken,
  secretsRepo,
  secretsFile,
  branch = DEFAULT_BRANCH,
  _testGitBaseUrl = '',
  _testApiEndpoint = 'https://api.cnb.cool',
  _testSkipAnonymousCheck = false,
} = {}) {
  const cleanRepo = validateRepoSlug(secretsRepo, 'secretsRepo');
  const cleanFile = validateSecretsFilename(secretsFile || 'clouddive.yml');
  const cleanBranch = validateBranch(branch || DEFAULT_BRANCH);
  const remoteUrl = buildCnbRemoteUrl(cleanRepo, _testGitBaseUrl || '');

  if (!_testSkipAnonymousCheck) {
    await verifyCnbAnonymousDenied(cleanRepo, { apiEndpoint: _testApiEndpoint || 'https://api.cnb.cool' });
  }

  try {
    return withCnbGitSession({ cnbToken }, ({ tmpRoot, runGit }) => {
      const exactRef = `refs/heads/${cleanBranch}`;
      const lsProc = runGit(['ls-remote', '--heads', remoteUrl, exactRef], { check: false });
      if (lsProc.status !== 0) {
        const detail = sanitizeSecretText(String(lsProc.stderr || lsProc.stdout || '').trim().slice(0, 320), [cnbToken]);
        const gitErr = new Error(`Failed to inspect CNB secrets repo '${cleanRepo}': ${detail}`);
        gitErr._lsRemoteFailed = true;
        throw gitErr;
      }
      const expectedOldOid = findExactRemoteHeadOid(lsProc.stdout, cleanBranch);
      const hasRemoteBranch = Boolean(expectedOldOid);
      if (!hasRemoteBranch) {
        return { exists: false, apiToken: '', archiveKey: '', allowSlugs: [], secretsRepo: cleanRepo, secretsFile: cleanFile, branch: cleanBranch };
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
        return { exists: false, apiToken: '', archiveKey: '', allowSlugs: [], secretsRepo: cleanRepo, secretsFile: cleanFile, branch: cleanBranch };
      }
      const raw = fs.readFileSync(targetPath, 'utf8');
      const parsed = parseCnbSecretsYaml(raw);
      return {
        exists: true,
        apiToken: parsed.apiToken,
        archiveKey: parsed.archiveKey,
        allowSlugs: parsed.allowSlugs,
        secretsRepo: cleanRepo,
        secretsFile: cleanFile,
        branch: cleanBranch,
      };
    });
  } catch (err) {
    if (err?._lsRemoteFailed && !_testSkipAnonymousCheck) {
      let secretErr = null;
      try {
        await verifyCnbAuthenticatedPrivateRepo(cleanRepo, cnbToken, {
          apiEndpoint: _testApiEndpoint || 'https://api.cnb.cool',
        });
      } catch (probeErr) {
        if (probeErr?.code === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN' || probeErr?.code === 'PUBLIC_REPO_REFUSED') {
          secretErr = probeErr;
        }
      }
      if (secretErr) throw secretErr;
    }
    throw err;
  }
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

  const info = await readCnbRemoteSecretsFile({
    cnbToken,
    secretsRepo: params?.secretsRepo,
    secretsFile: params?.secretsFile || 'clouddive.yml',
    branch: params?.branch || DEFAULT_BRANCH,
    _testGitBaseUrl: readTestOverride(params, '_testGitBaseUrl', '', rpcContext),
    _testApiEndpoint: readTestOverride(params, '_testApiEndpoint', 'https://api.cnb.cool', rpcContext),
    _testSkipAnonymousCheck: Boolean(readTestOverride(params, '_testSkipAnonymousCheck', false, rpcContext)),
  });

  const hasApiToken = Boolean(info.apiToken && info.apiToken.length >= 16);
  const hasArchiveKey = Boolean(info.archiveKey && info.archiveKey.length >= 16);
  const repoAllowed = runnerRepo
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
    repoAllowed,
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

  const info = await readCnbRemoteSecretsFile({
    cnbToken,
    secretsRepo: params?.secretsRepo,
    secretsFile: params?.secretsFile || 'clouddive.yml',
    branch: params?.branch || DEFAULT_BRANCH,
    _testGitBaseUrl: readTestOverride(params, '_testGitBaseUrl', '', rpcContext),
    _testApiEndpoint: readTestOverride(params, '_testApiEndpoint', 'https://api.cnb.cool', rpcContext),
    _testSkipAnonymousCheck: Boolean(readTestOverride(params, '_testSkipAnonymousCheck', false, rpcContext)),
  });

  if (!info.exists) {
    throw makeCodedError(
      'REMOTE_SECRETS_NOT_FOUND',
      `Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' does not exist.`,
    );
  }
  if (!info.apiToken || info.apiToken.length < 16) {
    throw makeCodedError(
      'REMOTE_API_TOKEN_MISSING',
      `Remote CNB secrets file '${info.secretsRepo}/${info.secretsFile}' does not contain a valid CLOUDDIVE_API_TOKEN (>=16 chars).`,
    );
  }

  const hasArchiveKey = Boolean(info.archiveKey && info.archiveKey.length >= 16);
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
    hasCnbToken: true,
    hasApiToken: true,
    hasArchiveKey,
    apiTokenFingerprint: sha256Fingerprint8(info.apiToken),
    archiveKeyFingerprint: hasArchiveKey ? sha256Fingerprint8(info.archiveKey) : '',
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
  const allowSlugs = Array.isArray(params?.allowSlugs)
    ? params.allowSlugs.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  if (allowSlugs.some((s) => s.toLowerCase() === secretsRepo.toLowerCase())) {
    throw makeCodedError(
      'INVALID_SECRETS_REPO',
      `CNB secrets repo '${secretsRepo}' must not be the same as the runner repository.`,
    );
  }
  const force = Boolean(params?.force);
  const skipAnon = Boolean(readTestOverride(params, '_testSkipAnonymousCheck', false, rpcContext));
  const beforePushHook = readTestOverride(params, '_testBeforePush', null, rpcContext);
  const remoteUrl = buildCnbRemoteUrl(secretsRepo, readTestOverride(params, '_testGitBaseUrl', '', rpcContext));
  const apiEndpoint = readTestOverride(params, '_testApiEndpoint', 'https://api.cnb.cool', rpcContext);

  if (!skipAnon) {
    await verifyCnbAnonymousDenied(secretsRepo, { apiEndpoint });
  }

  // When apiTokenOnly is true, NEVER touch CLOUDDIVE_ARCHIVE_KEY so existing encrypted archives remain readable.
  const updates = apiTokenOnly
    ? { CLOUDDIVE_API_TOKEN: apiToken }
    : { CLOUDDIVE_API_TOKEN: apiToken, CLOUDDIVE_ARCHIVE_KEY: archiveKey };

  try {
    return withCnbGitSession({ cnbToken, secretValues: [apiToken, archiveKey].filter(Boolean) }, ({ tmpRoot, runGit }) => {
      const exactRef = `refs/heads/${branch}`;
      const lsProc = runGit(['ls-remote', '--heads', remoteUrl, exactRef], { check: false });
      if (lsProc.status !== 0) {
        const detail = sanitizeSecretText(String(lsProc.stderr || lsProc.stdout || '').trim().slice(0, 320), [cnbToken, apiToken, archiveKey]);
        const gitErr = new Error(`Failed to inspect CNB secrets repo '${secretsRepo}': ${detail}`);
        gitErr._lsRemoteFailed = true;
        throw gitErr;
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
      const existingRaw = existed ? fs.readFileSync(targetPath, 'utf8') : '';
      const merged = mergeCnbSecretsYaml(existingRaw, updates, {
        allowSlugs,
        isNewFile: !existed,
        force,
      });
      if (!merged.changed) {
        return {
          ok: true,
          synced: true,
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
        updated: true,
        created: !existed,
        apiTokenOnly,
        touchedArchiveKey: !apiTokenOnly,
        secretsRepo,
        secretsFile,
        secretsFileUrl: `https://cnb.cool/${secretsRepo}/-/blob/${branch}/${secretsFile}`,
      };
    });
  } catch (err) {
    if (err?._lsRemoteFailed && !skipAnon) {
      let secretErr = null;
      try {
        await verifyCnbAuthenticatedPrivateRepo(secretsRepo, cnbToken, { apiEndpoint });
      } catch (probeErr) {
        if (probeErr?.code === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN' || probeErr?.code === 'PUBLIC_REPO_REFUSED') {
          secretErr = probeErr;
        }
      }
      if (secretErr) throw secretErr;
    }
    throw err;
  }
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
  if (cpus === null && resolution === null) {
    return { ok: true, updated: false, changes: [], file: '.cnb.yml' };
  }
  const remoteUrl = buildCnbRemoteUrl(repo, readTestOverride(params, '_testGitBaseUrl', '', rpcContext));

  return withCnbGitSession({ cnbToken }, ({ tmpRoot, runGit }) => {
    const workDir = path.join(tmpRoot, 'repo');
    runGit(['clone', '--depth', '1', '--branch', branch, '--single-branch', remoteUrl, workDir]);
    const { targetPath: cnbPath } = resolveConfinedRepoFile(workDir, '.cnb.yml');
    if (!fs.existsSync(cnbPath)) {
      throw new Error(`Cannot update .cnb.yml in '${repo}' (branch '${branch}'): file not found.`);
    }
    const curText = fs.readFileSync(cnbPath, 'utf8');
    const patched = patchCnbYamlSpec(curText, { cpus, resolution });
    if (patched.changes.length === 0 || patched.text === curText) {
      return { ok: true, updated: false, changes: [], file: '.cnb.yml' };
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
    return { ok: true, updated: true, changes: patched.changes, file: '.cnb.yml' };
  });
}

function opGithubSyncSecrets(params, secrets, rpcContext = null) {
  const repo = validateRepoSlug(params?.repo, 'repo');
  const apiTokenOnly = resolveSyncApiTokenOnly(params);
  const apiToken = String(secrets?.gateway_sync_token || '').trim();
  const archiveKey = apiTokenOnly ? '' : String(secrets?.archive_key || '').trim();
  const ghPat = String(secrets?.github_sync_pat || '').trim();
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
  if (!apiTokenOnly && (!archiveKey || archiveKey.length < 16)) {
    throw new Error(
      isolatedScope
        ? `Isolated vault scope '${isolatedScope}' is missing valid archive_key (>=16 chars).`
        : 'CloudDive archive key (archive_key) is missing or shorter than 16 chars.',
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
  // When apiTokenOnly is true, NEVER overwrite CLOUDDIVE_ARCHIVE_KEY!
  const pairs = apiTokenOnly
    ? [['CLOUDDIVE_API_TOKEN', apiToken]]
    : [
        ['CLOUDDIVE_API_TOKEN', apiToken],
        ['CLOUDDIVE_ARCHIVE_KEY', archiveKey],
      ];

  if (!ghBin) {
    return {
      ok: true,
      synced: false,
      status: 'manual_sync_required',
      apiTokenOnly,
      touchedArchiveKey: false,
      needsManualSecrets: true,
      secretsUrl,
      syncedNames: [],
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
  const allSecrets = [apiToken, archiveKey, ghPat].filter(Boolean);
  const syncedNames = [];
  const results = [];
  const failureReasons = [];

  try {
    for (const [name, value] of pairs) {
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
        results.push({ name, synced: false, status: 'retryable_sync_failed', error: cleanErr });
        failureReasons.push(`gh secret set ${name} failed: ${cleanErr}`);
        continue;
      }
      syncedNames.push(name);
      results.push({ name, synced: true, status: 'synced' });
    }

    if (failureReasons.length > 0) {
      // Any secret write failure MUST return ok: false + status: 'retryable_sync_failed' + per-item results!
      return {
        ok: false,
        synced: false,
        status: 'retryable_sync_failed',
        apiTokenOnly,
        touchedArchiveKey: syncedNames.includes('CLOUDDIVE_ARCHIVE_KEY'),
        needsManualSecrets: true,
        secretsUrl,
        syncedNames,
        results,
        reason: failureReasons.join('; '),
      };
    }

    return {
      ok: true,
      synced: true,
      status: 'synced',
      apiTokenOnly,
      touchedArchiveKey: syncedNames.includes('CLOUDDIVE_ARCHIVE_KEY'),
      needsManualSecrets: false,
      secretsUrl,
      syncedNames,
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

const MAX_LOCAL_CLI_ENV_BYTES = 256 * 1024;
const ALLOWED_CLI_SECRET_KEYS = new Set(['CLOUDDIVE_API_TOKEN', 'CNB_TOKEN', 'GITHUB_TOKEN', 'CLOUDDIVE_ARCHIVE_KEY']);

function isSafeRealDir(dirPath, onSymlink = null) {
  if (!dirPath) return false;
  try {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink()) {
      if (typeof onSymlink === 'function') onSymlink(dirPath);
      return false;
    }
    return lst.isDirectory();
  } catch {
    return false;
  }
}

function openRegularFileNoFollow(filePath, { maxBytes = MAX_LOCAL_CLI_ENV_BYTES, rejectSymlink = false } = {}) {
  let lst;
  try { lst = fs.lstatSync(filePath); } catch { return null; }
  if (lst.isSymbolicLink()) {
    if (rejectSymlink) throw makeCodedError('LOCAL_CLI_SYMLINK_FORBIDDEN', `Refusing symlink file in local CLI home: ${path.basename(filePath)}`);
    return null;
  }
  if (!lst.isFile() || lst.size > maxBytes) return null;
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
  let fd = -1;
  try {
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) { fs.closeSync(fd); fd = -1; return null; }
    return { fd, size: st.size };
  } catch (err) {
    if (fd >= 0) try { fs.closeSync(fd); } catch {}
    if (rejectSymlink && (err?.code === 'ELOOP' || err?.code === 'EMLINK')) {
      throw makeCodedError('LOCAL_CLI_SYMLINK_FORBIDDEN', `Refusing symlink file in local CLI home: ${path.basename(filePath)}`);
    }
    return null;
  }
}

function hasOwnRegularSecretsFile(dirPath) {
  const opened = openRegularFileNoFollow(path.join(dirPath, 'secrets.env'));
  if (!opened) return false;
  try { fs.closeSync(opened.fd); } catch {}
  return true;
}

function readSafeRegularEnvText(filePath, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_LOCAL_CLI_ENV_BYTES;
  const opened = openRegularFileNoFollow(filePath, opts);
  if (!opened) return null;
  try {
    const raw = fs.readFileSync(opened.fd, 'utf8');
    return Buffer.byteLength(raw, 'utf8') > maxBytes ? null : raw;
  } catch {
    return null;
  } finally {
    try { fs.closeSync(opened.fd); } catch {}
  }
}

function parseEnvKeysStrict(raw, allowedKeys) {
  const out = {};
  if (typeof raw !== 'string' || !raw) return out;
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^export\s+/.test(line)) line = line.replace(/^export\s+/, '').trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!allowedKeys.has(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) val = val.slice(1, -1);
    if (!/[\r\n\0]/.test(val)) out[key] = val;
  }
  return out;
}

function parseSafeEnvFile(filePath) {
  return filePath ? parseEnvKeysStrict(readSafeRegularEnvText(filePath) || '', ALLOWED_CONFIG_KEYS) : {};
}

function normalizeBackend(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'github' ? 'github' : 'cnb';
}

function buildProfileRecord(id, label, merged, sourceDir, hasLocalSecrets, explicitRepo = false) {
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
    explicitRepo: Boolean(explicitRepo),
    source: 'local-cli',
    sourceDirName: path.basename(sourceDir),
  };
}

function listSubdirs(dirPath, onSymlink = null) {
  if (!isSafeRealDir(dirPath, onSymlink)) return [];
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => {
        if (d.name.startsWith('.')) return false;
        if (d.isSymbolicLink()) {
          if (typeof onSymlink === 'function') onSymlink(path.join(dirPath, d.name));
          return false;
        }
        return d.isDirectory() && isSafeRealDir(path.join(dirPath, d.name), onSymlink);
      })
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

  if (!isSafeRealDir(homeDir)) {
    return {
      ok: true,
      found: false,
      homeExists: false,
      profiles: [],
      defaults: {},
    };
  }

  const rootCfg = parseSafeEnvFile(path.join(homeDir, 'config.env'));
  const rootHasSecrets = hasOwnRegularSecretsFile(homeDir);
  const profiles = [];
  const seenIds = new Set();

  const pushProfile = (rec) => {
    if (!rec || seenIds.has(rec.id)) return;
    seenIds.add(rec.id);
    profiles.push(rec);
  };

  // 1. Root default profile
  pushProfile(buildProfileRecord('default', 'default', rootCfg, homeDir, rootHasSecrets, Boolean(rootCfg.CLOUDDIVE_REPO)));

  // 2. Top-level profiles/<name>
  const topProfilesDir = path.join(homeDir, 'profiles');
  for (const name of listSubdirs(topProfilesDir)) {
    const dir = path.join(topProfilesDir, name);
    const pCfg = parseSafeEnvFile(path.join(dir, 'config.env'));
    const merged = { ...rootCfg, ...pCfg };
    pushProfile(buildProfileRecord(name, name, merged, dir, hasOwnRegularSecretsFile(dir), Boolean(pCfg.CLOUDDIVE_REPO)));
  }

  // 3. Project namespaces projects/<project> and projects/<project>/profiles/<name>
  const projectsDir = path.join(homeDir, 'projects');
  for (const project of listSubdirs(projectsDir)) {
    const projDir = path.join(projectsDir, project);
    const projCfg = parseSafeEnvFile(path.join(projDir, 'config.env'));
    const projMerged = { ...rootCfg, ...projCfg };
    if (projCfg.CLOUDDIVE_REPO) {
      pushProfile(
        buildProfileRecord(`${project}/default`, `${project}/default`, projMerged, projDir, hasOwnRegularSecretsFile(projDir), true),
      );
    }
    const subProfilesDir = path.join(projDir, 'profiles');
    for (const bot of listSubdirs(subProfilesDir)) {
      const botDir = path.join(subProfilesDir, bot);
      const botCfg = parseSafeEnvFile(path.join(botDir, 'config.env'));
      const botMerged = { ...projMerged, ...botCfg };
      const id = `${project}/${bot}`;
      pushProfile(buildProfileRecord(id, id, botMerged, botDir, hasOwnRegularSecretsFile(botDir), Boolean(botCfg.CLOUDDIVE_REPO)));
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

async function opLocalAdoptCliSecretsToScope(params, rpcContext = null) {
  if (params && Object.prototype.hasOwnProperty.call(params, 'homeDir') && params.homeDir !== undefined && params.homeDir !== '') {
    throw makeCodedError('INVALID_ARGUMENT', 'local/adopt_cli_secrets_to_scope forbids external homeDir override.', -32602);
  }
  const hasTestHome = Boolean(params && Object.prototype.hasOwnProperty.call(params, '_testHomeDir') && params._testHomeDir !== undefined && params._testHomeDir !== '');
  if (hasTestHome && rpcContext?.fromStdio === true) {
    throw makeCodedError('INVALID_ARGUMENT', 'local/adopt_cli_secrets_to_scope forbids _testHomeDir override in stdio production mode.', -32602);
  }
  const cliHomeDir = hasTestHome && rpcContext?.fromStdio !== true ? path.resolve(String(params._testHomeDir)) : path.join(os.homedir(), '.config', 'clouddive');
  const rawBackend = String(params?.backend || '').trim().toLowerCase();
  if (rawBackend !== 'cnb' && rawBackend !== 'github') throw makeCodedError('INVALID_ARGUMENT', `Invalid backend '${params?.backend || ''}'.`, -32602);
  const targetRepo = validateRepoSlug(params?.repo, 'repo');
  const targetRepoLower = targetRepo.toLowerCase();
  const targetScope = vaultProvider.validateVaultScope(params?.targetScope || params?.scope, { allowDefault: false });
  const ownerProfileId = String(params?.ownerProfileId || '').trim().slice(0, 64);
  if (!ownerProfileId) throw makeCodedError('INVALID_ARGUMENT', 'local/adopt_cli_secrets_to_scope requires ownerProfileId.', -32602);
  if ((params?.mode !== undefined && params.mode !== '' && params.mode !== 'file-encrypted') || (params?.endpoint !== undefined && String(params.endpoint).trim() !== '')) {
    throw makeCodedError('VAULT_MODE_FORBIDDEN', 'local/adopt_cli_secrets_to_scope only allows new file-encrypted isolated scope without external endpoint.', -32602);
  }
  if (params?.allowOverwrite === true || params?.createOnly === false) {
    throw makeCodedError('INVALID_ARGUMENT', 'local/adopt_cli_secrets_to_scope requires createOnly=true.', -32602);
  }

  let homeLstat;
  try { homeLstat = fs.lstatSync(cliHomeDir); } catch { throw makeCodedError('LOCAL_CLI_SECRETS_NOT_FOUND', 'Local ~/.config/clouddive directory not found.'); }
  if (homeLstat.isSymbolicLink()) throw makeCodedError('LOCAL_CLI_SYMLINK_FORBIDDEN', 'Refusing symlink ~/.config/clouddive directory.');
  if (!homeLstat.isDirectory()) throw makeCodedError('LOCAL_CLI_SECRETS_NOT_FOUND', 'Local ~/.config/clouddive path is not a directory.');

  let sawSymlink = false;
  const markSymlink = () => { sawSymlink = true; };
  const candidates = [{ id: 'default', dir: cliHomeDir }];
  const topProfilesDir = path.join(cliHomeDir, 'profiles');
  for (const name of listSubdirs(topProfilesDir, markSymlink)) candidates.push({ id: name, dir: path.join(topProfilesDir, name) });
  const projectsDir = path.join(cliHomeDir, 'projects');
  for (const project of listSubdirs(projectsDir, markSymlink)) {
    const projDir = path.join(projectsDir, project);
    candidates.push({ id: `${project}/default`, dir: projDir });
    const subProfilesDir = path.join(projDir, 'profiles');
    for (const bot of listSubdirs(subProfilesDir, markSymlink)) candidates.push({ id: `${project}/${bot}`, dir: path.join(subProfilesDir, bot) });
  }

  const matches = [];
  let matchedConfigWithoutSecrets = false;
  for (const cand of candidates) {
    let cfgRaw = null;
    try { cfgRaw = readSafeRegularEnvText(path.join(cand.dir, 'config.env'), { rejectSymlink: true }); } catch (err) {
      if (err?.code === 'LOCAL_CLI_SYMLINK_FORBIDDEN') { sawSymlink = true; continue; }
      throw err;
    }
    if (!cfgRaw) continue;
    const ownCfg = parseEnvKeysStrict(cfgRaw, ALLOWED_CONFIG_KEYS);
    const ownRepo = String(ownCfg.CLOUDDIVE_REPO || '').trim().replace(/^\/+|\/+$/g, '');
    if (!ownRepo || ownRepo.toLowerCase() !== targetRepoLower) continue;
    if ((ownCfg.CLOUDDIVE_BACKEND ? normalizeBackend(ownCfg.CLOUDDIVE_BACKEND) : 'cnb') !== rawBackend) continue;
    const secRaw = readSafeRegularEnvText(path.join(cand.dir, 'secrets.env'), { rejectSymlink: true });
    if (!secRaw) { matchedConfigWithoutSecrets = true; continue; }
    const secMap = parseEnvKeysStrict(secRaw, ALLOWED_CLI_SECRET_KEYS);
    matches.push({
      id: cand.id,
      apiToken: String(secMap.CLOUDDIVE_API_TOKEN || '').trim(),
      platformToken: String(rawBackend === 'github' ? secMap.GITHUB_TOKEN || '' : secMap.CNB_TOKEN || '').trim(),
      archiveKey: String(secMap.CLOUDDIVE_ARCHIVE_KEY || '').trim(),
    });
  }

  if (matches.length === 0) {
    const symlinkBlocked = sawSymlink && !matchedConfigWithoutSecrets;
    throw makeCodedError(
      symlinkBlocked ? 'LOCAL_CLI_SYMLINK_FORBIDDEN' : 'LOCAL_CLI_SECRETS_NOT_FOUND',
      symlinkBlocked ? 'Refusing symlink path in local ~/.config/clouddive.' : `No matching local CLI profile with same-directory secrets.env found for ${rawBackend.toUpperCase()} repo '${targetRepo}'.`,
    );
  }
  const chosen = matches[0];
  const eqSec = (a, b) => (a === '' && b === '' ? true : Boolean(a && b && constantTimeEqualSecrets(a, b)));
  for (let i = 1; i < matches.length; i += 1) {
    if (!eqSec(chosen.apiToken, matches[i].apiToken) || !eqSec(chosen.platformToken, matches[i].platformToken) || !eqSec(chosen.archiveKey, matches[i].archiveKey)) {
      throw makeCodedError('LOCAL_CLI_SECRETS_AMBIGUOUS', `Multiple local CLI profiles declare ${rawBackend.toUpperCase()} repo '${targetRepo}' with conflicting credentials.`);
    }
  }
  if (!chosen.apiToken || chosen.apiToken.length < 16 || /[\r\n\0]/.test(chosen.apiToken)) {
    throw makeCodedError('LOCAL_CLI_API_TOKEN_MISSING', `Local CLI profile '${chosen.id}' secrets.env is missing a valid CLOUDDIVE_API_TOKEN (>=16 chars).`);
  }
  if (!chosen.platformToken || /[\r\n\0]/.test(chosen.platformToken)) {
    throw makeCodedError('LOCAL_CLI_PLATFORM_TOKEN_MISSING', `Local CLI profile '${chosen.id}' secrets.env is missing required ${rawBackend === 'github' ? 'GITHUB_TOKEN' : 'CNB_TOKEN'}.`);
  }
  const hasArchiveKey = Boolean(chosen.archiveKey && chosen.archiveKey.length >= 16 && !/[\r\n\0]/.test(chosen.archiveKey));
  const initialSecrets = {
    [rawBackend === 'github' ? 'github_token' : 'cnb_token']: chosen.platformToken,
    clouddive_api_token: chosen.apiToken,
    ...(hasArchiveKey ? { archive_key: chosen.archiveKey } : {}),
  };

  let initRes;
  try {
    initRes = await vaultProvider.initVaultScope({
      pluginHome: readTestOverride(params, '_testPluginHome', undefined, rpcContext) || params?.pluginHome,
      scope: targetScope,
      mode: 'file-encrypted',
      passphraseEnv: String(params?.passphraseEnv || '').trim(),
      initialSecrets,
      ownerProfileId,
      createOnly: true,
      allowOverwrite: false,
      initJournal: {
        ownerProfileId,
        boundBackend: rawBackend,
        boundRepo: targetRepo,
        repoStableId: String(params?.repoStableId || '').trim(),
        targetBranch: String(params?.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
        runnerRepoCreateState: 'not_needed',
        secretsRepo: String(params?.secretsRepo || '').trim(),
        secretsBranch: String(params?.secretsBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
        secretsFile: String(params?.secretsFile || '').trim(),
      },
      pluginVersion: params?.pluginVersion || PLUGIN_VERSION_DEFAULT,
    });
  } catch (err) {
    throw makeCodedError(err?.code || 'VAULT_INIT_FAILED', sanitizeSecretText(err instanceof Error ? err.message : String(err), [chosen.apiToken, chosen.platformToken, chosen.archiveKey]));
  }

  return {
    ok: true,
    adopted: true,
    cliProfileId: chosen.id,
    apiTokenFingerprint: sha256Fingerprint8(chosen.apiToken),
    hasPlatformToken: true,
    hasArchiveKey,
    scope: targetScope,
    initOpId: initRes.initOpId,
    generation: initRes.generation,
    leaseToken: initRes.leaseToken,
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
  const timeoutMs = Math.max(1000, Math.min(115000, Number(params?.timeoutMs) || 30000));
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
    case 'vault/commit_scope': {
      return vaultProvider.commitVaultScope({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: params?.scope,
        ownerProfileId: params?.ownerProfileId || '',
        initOpId: params?.initOpId,
        generation: params?.generation,
        leaseToken: params?.leaseToken,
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
    case 'vault/set_model_key':
      return opVaultSetModelKey(params || {}, rpcContext);
    case 'vault/delete_model_key':
      return opVaultDeleteModelKey(params || {}, rpcContext);
    case 'vault/list_model_keys':
      return opVaultListModelKeys(params || {}, rpcContext);
    case 'vault/push_model_config':
      return opVaultPushModelConfig(params || {}, { _rpcContext: rpcContext });
    case 'vault/set_live_key':
      return opVaultSetLiveKey(params || {}, rpcContext);
    case 'vault/clear_live_key':
      return opVaultClearLiveKey(params || {}, rpcContext);
    case 'vault/live_key_status':
      return opVaultLiveKeyStatus(params || {}, rpcContext);
    case 'vault/push_live_config':
      return opVaultPushLiveConfig(params || {}, { _rpcContext: rpcContext });
    case 'ai/test_chat':
      return opAiTestChat(params || {}, rpcContext);
    case 'ai/test_live':
      return opAiTestLive(params || {}, rpcContext);
    case 'vault/proxy_fetch':
      return opVaultProxyFetch(params || {}, { _rpcContext: rpcContext });
    case 'local/scan_clouddive_home':
      return scanCloudDiveHome(params?.homeDir);
    case 'local/adopt_cli_secrets_to_scope':
      return opLocalAdoptCliSecretsToScope(params || {}, rpcContext);
    case 'local/read_workdir_file':
      return readWorkdirTextFile(params || {});
    case 'local/write_workdir_file':
      return writeWorkdirTextFile(params || {});
    case 'cnb/bootstrap_repo': {
      assertGlobalOnlySource(method, params);
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: '',
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'cnb/bootstrap_repo',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], {
            pluginHome: targetHome,
          });
          return opCnbBootstrapRepo(params || {}, eff, rpcContext);
        },
      );
    }
    case 'cnb/bootstrap_repo_scoped': {
      const cleanScope = requireIsolatedScope(method, params);
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: cleanScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'cnb/bootstrap_repo_scoped',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets({}, ['cnb_git_token'], {
            pluginHome: targetHome,
            vaultScope: cleanScope,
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
      const rawEphemeral = typeof params?.ephemeralToken === 'string' ? params.ephemeralToken.trim() : '';
      const rawScope = String(params?.vaultScope || '').trim();
      if (rawEphemeral && rawScope) {
        throw makeCodedError('INVALID_ARGUMENT', 'cnb/inspect_remote_secrets forbids mixing vaultScope and ephemeralToken.', -32602);
      }
      let eff;
      if (rawEphemeral) {
        eff = { cnb_git_token: rawEphemeral };
      } else {
        const cleanScope = vaultProvider.validateVaultScope(rawScope, { allowDefault: false });
        eff = await resolveOperationSecrets({}, ['cnb_git_token', 'gateway_sync_token', 'archive_key'], {
          pluginHome: params?.pluginHome ?? testPluginHome,
          vaultScope: cleanScope,
          optionalKeys: ['gateway_sync_token', 'archive_key'],
        });
      }
      return opCnbInspectRemoteSecrets(params || {}, eff, rpcContext);
    }
    case 'cnb/inspect_remote_secrets_global':
    case 'cnb/inspect_remote_secrets_global_gateway':
    case 'cnb/inspect_remote_secrets_global_archive':
    case 'cnb/inspect_remote_secrets_global_both': {
      assertGlobalOnlySource(method, params);
      const keys = ['cnb_git_token'];
      const optionalKeys = [];
      if (method === 'cnb/inspect_remote_secrets_global_gateway' || method === 'cnb/inspect_remote_secrets_global_both') {
        keys.push('gateway_sync_token');
        optionalKeys.push('gateway_sync_token');
      }
      if (method === 'cnb/inspect_remote_secrets_global_archive' || method === 'cnb/inspect_remote_secrets_global_both') {
        keys.push('archive_key');
        optionalKeys.push('archive_key');
      }
      const eff = await resolveOperationSecrets(secrets, keys, {
        pluginHome: params?.pluginHome ?? testPluginHome,
        optionalKeys,
      });
      return opCnbInspectRemoteSecrets(params || {}, eff, rpcContext);
    }
    case 'cnb/adopt_remote_secrets_to_scope': {
      const srcScope = String(params?.sourceVaultScope || params?.vaultScope || '').trim();
      const rawEphemeral = typeof params?.ephemeralToken === 'string' ? params.ephemeralToken.trim() : '';
      if (rawEphemeral && srcScope) {
        throw makeCodedError('INVALID_ARGUMENT', 'cnb/adopt_remote_secrets_to_scope forbids mixing sourceVaultScope and ephemeralToken.', -32602);
      }
      let eff;
      if (rawEphemeral) {
        eff = { cnb_git_token: rawEphemeral };
      } else {
        const cleanSrcScope = vaultProvider.validateVaultScope(srcScope, { allowDefault: false });
        eff = await resolveOperationSecrets({}, ['cnb_git_token'], {
          pluginHome: params?.pluginHome ?? testPluginHome,
          vaultScope: cleanSrcScope,
        });
      }
      return opCnbAdoptRemoteSecretsToScope(params || {}, eff, rpcContext);
    }
    case 'cnb/adopt_remote_secrets_to_scope_global': {
      assertGlobalOnlySource(method, params, { allowTargetScope: true });
      const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], {
        pluginHome: params?.pluginHome ?? testPluginHome,
      });
      return opCnbAdoptRemoteSecretsToScope(params || {}, eff, rpcContext);
    }
    case 'cnb/prepare_isolated_new': {
      assertGlobalOnlySource(method, params, { allowTargetScope: true });
      const hostCnbToken = String(secrets?.cnb_git_token || '').trim();
      if (!hostCnbToken) {
        throw makeCodedError(
          'CNB_TOKEN_MISSING',
          'CNB Git token (cnb_git_token) is missing. Save your CNB Token in CloudDive Settings first.',
          -32010,
        );
      }
      const targetScope = vaultProvider.validateVaultScope(params?.scope, { allowDefault: false });
      return vaultProvider.initVaultScope({
        pluginHome: params?.pluginHome ?? testPluginHome,
        scope: targetScope,
        mode: params?.mode === 'local-http' ? 'local-http' : 'file-encrypted',
        endpoint: params?.endpoint || '',
        tokenEnv: params?.tokenEnv || '',
        tokenHeader: params?.tokenHeader || 'X-Vault-Token',
        passphraseEnv: params?.passphraseEnv || '',
        initialSecrets: { cnb_token: hostCnbToken },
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
    case 'cnb/sync_secrets_api_only':
    case 'cnb/sync_secrets': {
      assertSyncActionOnly(method, params);
      assertGlobalOnlySource(method, params);
      if (method === 'cnb/sync_secrets_api_only') {
        assertApiTokenOnlyMethod(method, params);
      }
      const apiTokenOnly = method === 'cnb/sync_secrets_api_only' ? true : resolveSyncApiTokenOnly(params);
      const effectiveParams = apiTokenOnly ? { ...(params || {}), apiTokenOnly: true, allowArchiveKeyWrite: false } : (params || {});
      const needKeys = apiTokenOnly
        ? ['cnb_git_token', 'gateway_sync_token']
        : ['cnb_git_token', 'gateway_sync_token', 'archive_key'];
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: '',
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: method,
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets(secrets, needKeys, {
            pluginHome: targetHome,
          });
          return opCnbSyncSecrets(effectiveParams, eff, rpcContext);
        },
      );
    }
    case 'cnb/sync_secrets_scoped': {
      assertSyncActionOnly(method, params);
      const cleanScope = requireIsolatedScope(method, params);
      const apiTokenOnly = resolveSyncApiTokenOnly(params);
      const needKeys = apiTokenOnly
        ? ['cnb_git_token', 'gateway_sync_token']
        : ['cnb_git_token', 'gateway_sync_token', 'archive_key'];
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: cleanScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'cnb/sync_secrets_scoped',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets({}, needKeys, {
            pluginHome: targetHome,
            vaultScope: cleanScope,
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
      assertGlobalOnlySource(method, params);
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: '',
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'cnb/patch_spec',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], {
            pluginHome: targetHome,
          });
          return opCnbPatchSpec(params || {}, eff, rpcContext);
        },
      );
    }
    case 'cnb/patch_spec_scoped': {
      const cleanScope = requireIsolatedScope(method, params);
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: cleanScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'cnb/patch_spec_scoped',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets({}, ['cnb_git_token'], {
            pluginHome: targetHome,
            vaultScope: cleanScope,
            requireOwnershipIfPending: true,
            initOpId: params?.initOpId,
            generation: params?.generation,
            leaseToken: params?.leaseToken,
          });
          return opCnbPatchSpec(params || {}, eff, rpcContext);
        },
      );
    }
    case 'github/sync_secrets_gh_api_only':
    case 'github/sync_secrets_gh':
    case 'github/sync_secrets_pat_api_only':
    case 'github/sync_secrets': {
      assertGlobalOnlySource(method, params);
      const isApiOnlyMethod = method === 'github/sync_secrets_gh_api_only' || method === 'github/sync_secrets_pat_api_only';
      const isPatMethod = method === 'github/sync_secrets_pat_api_only' || method === 'github/sync_secrets';
      if (isApiOnlyMethod) {
        assertApiTokenOnlyMethod(method, params);
      }
      const apiTokenOnly = isApiOnlyMethod ? true : resolveSyncApiTokenOnly(params);
      const effectiveParams = apiTokenOnly ? { ...(params || {}), apiTokenOnly: true, allowArchiveKeyWrite: false } : (params || {});
      const needKeys = ['gateway_sync_token'];
      if (!apiTokenOnly) needKeys.push('archive_key');
      if (isPatMethod) needKeys.push('github_sync_pat');
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: '',
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: method,
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets(secrets, needKeys, {
            pluginHome: targetHome,
          });
          return opGithubSyncSecrets(effectiveParams, eff, rpcContext);
        },
      );
    }
    case 'github/sync_secrets_scoped': {
      const cleanScope = requireIsolatedScope(method, params);
      const apiTokenOnly = resolveSyncApiTokenOnly(params);
      const needKeys = apiTokenOnly
        ? ['gateway_sync_token', 'github_sync_pat']
        : ['gateway_sync_token', 'archive_key', 'github_sync_pat'];
      const targetHome = params?.pluginHome ?? testPluginHome;
      return withTrackedPendingInitOp(
        {
          pluginHome: targetHome,
          scope: cleanScope,
          initOpId: params?.initOpId,
          generation: params?.generation,
          leaseToken: params?.leaseToken,
          kind: 'github/sync_secrets_scoped',
          requireIfPending: true,
        },
        async () => {
          const eff = await resolveOperationSecrets({}, needKeys, {
            pluginHome: targetHome,
            vaultScope: cleanScope,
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

// ---------------------------------------------------------------------------
// Multi-Model Encrypted Key Vault, Independent Live Voice Vault & Offline Probes
// ---------------------------------------------------------------------------

const LIVE_PROVIDERS_SET = new Set(['qwen', 'glm', 'gemini', 'openai', 'custom']);
const LIVE_DEFAULT_MODELS = {
  qwen: 'qwen-omni-turbo-realtime',
  glm: 'glm-realtime',
  gemini: 'gemini-4-live',
  openai: 'gpt-realtime',
  custom: 'gpt-realtime',
};
const LIVE_DEFAULT_VOICES = {
  qwen: 'Chelsie',
  glm: 'tongtong',
  gemini: 'Aoede',
  openai: 'alloy',
  custom: 'alloy',
};
const LIVE_OFFICIAL_WS_URLS = {
  qwen: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  glm: 'wss://open.bigmodel.cn/api/paas/v4/realtime',
  gemini: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  openai: 'wss://api.openai.com/v1/realtime',
};

function sanitizeModelEntryId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (!s) throw makeCodedError('INVALID_ARGUMENT', 'Invalid model entry id.');
  return s;
}

function maskSecretShort(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '****';
  if (s.length <= 8) return `****${s.slice(-2)}`;
  return `****${s.slice(-4)}`;
}

function stripBearerToken(raw) {
  const s = String(raw || '').trim();
  return /^bearer\s+/i.test(s) ? s.replace(/^bearer\s+/i, '').trim() : s;
}

function validateSafeWsUrl(raw, { allowEmpty = false } = {}) {
  const s = String(raw || '').trim();
  if (!s) {
    if (allowEmpty) return '';
    throw makeCodedError('INVALID_WS_URL', '自定义实时语音需要填写 wss:// 地址。');
  }
  if (/[\r\n\x00-\x1f\x7f\s]/.test(s) || s.length > 512) {
    throw makeCodedError('INVALID_WS_URL', 'WebSocket 地址包含非法字符或过长。');
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw makeCodedError('INVALID_WS_URL', 'WebSocket 地址格式无效，需以 wss:// 开头。');
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  if (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && loopback)) {
    throw makeCodedError('INVALID_WS_URL', '实时语音地址必须使用 wss://（仅本机允许 ws://）。');
  }
  return u.toString();
}

async function resolveGatewayPushAuth(params, pluginHome) {
  const gatewayRaw = String(params?.baseUrl || params?.gatewayUrl || params?.url || '').trim();
  const { parsed, host, backend } = assertAllowedProxyUrl(gatewayRaw);
  if (backend !== 'gateway') {
    throw makeCodedError('PROXY_HOST_FORBIDDEN', `SECURITY REFUSAL: only CloudDive gateway hosts are allowed; refused '${host}'.`);
  }
  const rawGatewayScope = String(params?.vaultScope || '').trim();
  const isIsolatedGateway = Boolean(rawGatewayScope && rawGatewayScope !== vaultProvider.DEFAULT_VAULT_SCOPE);
  const gatewayScope = isIsolatedGateway
    ? vaultProvider.validateVaultScope(rawGatewayScope, { allowDefault: false })
    : vaultProvider.DEFAULT_VAULT_SCOPE;

  let gatewayToken = '';
  let viewerTicket = '';
  const authHeaders = {};
  let isIsolated = false;
  if (isIsolatedGateway) {
    const gwProv = vaultProvider.createVaultProvider({ pluginHome, scope: gatewayScope });
    gatewayToken = (await gwProv.getSecret('clouddive_api_token')) || '';
    if (!gatewayToken) {
      throw makeCodedError('VAULT_SECRET_MISSING', `Isolated vault scope '${gatewayScope}' is missing 'clouddive_api_token' for ${host}.`, -32011);
    }
    authHeaders.Authorization = `Bearer ${gatewayToken}`;
    isIsolated = true;
  } else {
    viewerTicket = String(params?.viewerTicket || '').trim();
    if (!viewerTicket || /[\r\n\0\s]/.test(viewerTicket)) {
      throw makeCodedError('VIEWER_TICKET_REQUIRED', 'Missing or invalid viewerTicket for gateway push.');
    }
    authHeaders['X-CloudDive-Ticket'] = viewerTicket;
  }
  return { parsed, host, authHeaders, isIsolated, gatewayToken, viewerTicket };
}

const AI_MODEL_KEYS_MAP_SECRET = 'ai_model_keys_map';
const LIVE_VOICE_KEYS_MAP_SECRET = 'live_voice_keys_map';

function openLocalAiVault(pluginHome, { autoInit = false } = {}) {
  const resolved = vaultProvider.resolveChatKeyVaultProvider({
    pluginHome,
    scope: vaultProvider.DEFAULT_VAULT_SCOPE,
    autoInitMasterKey: Boolean(autoInit),
  });
  return resolved?.provider || null;
}

async function readSecretJsonMap(vp, secretKey) {
  if (!vp) return {};
  const raw = await vp.getSecret(secretKey).catch(() => '');
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}

async function opVaultSetModelKey(params, rpcContext) {
  const id = sanitizeModelEntryId(params?.id);
  const provider = String(params?.provider || 'custom').trim().toLowerCase();
  if (!ALLOWED_CHAT_PROVIDERS.has(provider)) {
    throw makeCodedError('CHAT_INVALID_PROVIDER', `Unsupported AI provider '${provider}'.`);
  }
  const apiKey = stripBearerToken(params?.apiKey ?? params?.value);
  if (!apiKey || /[\r\n\0]/.test(apiKey) || apiKey.length > 512) {
    throw makeCodedError('INVALID_ARGUMENT', 'API Key 不能为空或包含换行字符。');
  }
  const baseUrlRaw = String(params?.baseUrl || '').trim();
  const baseUrl = provider === 'cnb'
    ? ''
    : baseUrlRaw
      ? vaultProvider.validateStrictAiBaseUrl(baseUrlRaw, { allowEmpty: false })
      : (provider === 'custom' ? '' : vaultProvider.resolveDefaultProviderBaseUrl(provider));
  if (provider === 'custom' && !baseUrl) {
    throw makeCodedError('CUSTOM_BASE_URL_REQUIRED', '自定义提供商必须填写合法的 https:// Base URL。');
  }
  const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
  const vp = openLocalAiVault(pluginHome, { autoInit: true });
  const map = await readSecretJsonMap(vp, AI_MODEL_KEYS_MAP_SECRET);
  map[id] = { apiKey, provider, baseUrl, updatedAt: Date.now() };
  await vp.setSecret(AI_MODEL_KEYS_MAP_SECRET, JSON.stringify(map));
  return { ok: true, id, provider, configured: true, mask: maskSecretShort(apiKey) };
}

async function opVaultDeleteModelKey(params, rpcContext) {
  const id = sanitizeModelEntryId(params?.id);
  const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
  const vp = openLocalAiVault(pluginHome, { autoInit: false });
  if (vp) {
    const map = await readSecretJsonMap(vp, AI_MODEL_KEYS_MAP_SECRET);
    if (Object.prototype.hasOwnProperty.call(map, id)) {
      delete map[id];
      await vp.setSecret(AI_MODEL_KEYS_MAP_SECRET, JSON.stringify(map)).catch(() => {});
    }
  }
  return { ok: true, id, deleted: true };
}

async function readStoredModelKeyRecord(vp, id) {
  if (!vp) return null;
  const map = await readSecretJsonMap(vp, AI_MODEL_KEYS_MAP_SECRET);
  const rec = map && Object.prototype.hasOwnProperty.call(map, id) ? map[id] : null;
  if (rec && typeof rec === 'object' && typeof rec.apiKey === 'string' && rec.apiKey.trim()) {
    return rec;
  }
  return null;
}

async function opVaultListModelKeys(params, rpcContext) {
  const ids = Array.isArray(params?.ids) ? params.ids : [];
  const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
  const vp = openLocalAiVault(pluginHome, { autoInit: false });
  const keys = {};
  for (const rawId of ids.slice(0, 64)) {
    let id;
    try { id = sanitizeModelEntryId(rawId); } catch { continue; }
    const rec = await readStoredModelKeyRecord(vp, id);
    keys[id] = rec ? { configured: true, mask: maskSecretShort(rec.apiKey), provider: rec.provider || '' } : { configured: false, mask: '' };
  }
  return { ok: true, keys };
}

async function opVaultPushModelConfig(params, { _transportFn = null, _pluginHome = undefined, _rpcContext = null } = {}) {
  const pluginHome = _pluginHome !== undefined ? _pluginHome : readTestOverride(params, '_testPluginHome', undefined, _rpcContext);
  const gw = await resolveGatewayPushAuth(params, pluginHome);
  const provider = String(params?.provider || 'cnb').trim().toLowerCase();
  if (!ALLOWED_CHAT_PROVIDERS.has(provider)) {
    throw makeCodedError('CHAT_INVALID_PROVIDER', `Unsupported AI provider '${provider}'.`);
  }
  const model = validateSingleLine(String(params?.model || '').trim(), 'model', { allowEmpty: true });
  const visionModel = validateSingleLine(String(params?.visionModel || '').trim(), 'visionModel', { allowEmpty: true });
  let modelBaseUrl = '';
  let chatApiKey = '';
  if (provider !== 'cnb') {
    const rawBase = String(params?.modelBaseUrl || params?.aiBaseUrl || '').trim();
    modelBaseUrl = provider === 'custom'
      ? vaultProvider.validateStrictAiBaseUrl(rawBase, { allowEmpty: false, emptyErrorCode: 'CUSTOM_BASE_URL_REQUIRED' })
      : rawBase
        ? vaultProvider.validateStrictAiBaseUrl(rawBase, { allowEmpty: false })
        : vaultProvider.resolveDefaultProviderBaseUrl(provider);
    if (params?.modelEntryId) {
      const vp = openLocalAiVault(pluginHome, { autoInit: false });
      const rec = await readStoredModelKeyRecord(vp, sanitizeModelEntryId(params.modelEntryId));
      if (rec?.apiKey) {
        const recBaseNorm = rec.baseUrl ? vaultProvider.normalizeOriginBaseUrl(rec.baseUrl) : '';
        const tgtBaseNorm = vaultProvider.normalizeOriginBaseUrl(modelBaseUrl);
        if (recBaseNorm && tgtBaseNorm && recBaseNorm !== tgtBaseNorm) {
          throw makeCodedError('CHAT_KEY_ORIGIN_MISMATCH', 'Saved model key baseUrl does not match target baseUrl.');
        }
        chatApiKey = rec.apiKey;
      }
    }
    if (!chatApiKey && provider !== 'custom') {
      throw makeCodedError('CHAT_API_KEY_MISSING', `Missing saved API key for model '${params?.modelEntryId || provider}'.`, -32012);
    }
  }
  const label = validateSingleLine(String(params?.label || '').trim(), 'label', { allowEmpty: true });
  const hasAnyVersionParam =
    params?.expectedBootId !== undefined ||
    params?.expectedModeEpoch !== undefined ||
    params?.expectedHostMode !== undefined ||
    params?.managedByHost === true;
  const expectedBootId = typeof params?.expectedBootId === 'string' ? params.expectedBootId.trim() : '';
  const hasValidExpectedBootId =
    expectedBootId.length > 0 && expectedBootId.length <= 128 && !/[\r\n\x00-\x1f\x7f\s]/.test(expectedBootId);
  const hasExpectedEpoch =
    typeof params?.expectedModeEpoch === 'number' &&
    Number.isSafeInteger(params.expectedModeEpoch) &&
    params.expectedModeEpoch >= 0;
  if (hasAnyVersionParam && (!hasValidExpectedBootId || !hasExpectedEpoch)) {
    throw makeCodedError(
      'MODE_VERSION_REQUIRED',
      'SECURITY REFUSAL: vault/push_model_config requires valid expectedBootId and expectedModeEpoch preconditions.',
      -32015,
    );
  }
  const expectedHostMode = typeof params?.expectedHostMode === 'string' ? params.expectedHostMode.trim() : '';
  const payload = {
    provider,
    ...(params?.modelEntryId ? { profileId: String(params.modelEntryId).trim() } : {}),
    ...(label ? { label } : {}),
    ...(provider !== 'cnb' && modelBaseUrl ? { baseUrl: modelBaseUrl } : {}),
    ...(model ? { model } : {}),
    ...(visionModel ? { visionModel } : {}),
    ...(provider !== 'cnb' && chatApiKey ? { apiKey: chatApiKey } : {}),
    persistMode: 'memory',
    ...(hasValidExpectedBootId && hasExpectedEpoch
      ? {
          managedByHost: true,
          expectedBootId,
          expectedModeEpoch: params.expectedModeEpoch,
          expectedHostMode: expectedHostMode || 'hybrid',
        }
      : {}),
  };
  const bodyStr = JSON.stringify(payload);
  const endpointPath = gw.isIsolated ? '/chat/config' : '/viewer/chat/config';
  const targetUrl = new URL(endpointPath, gw.parsed.origin).toString();
  const transport = _transportFn || defaultHttpsProxyTransport;
  const secrets = [gw.gatewayToken, gw.viewerTicket, chatApiKey].filter(Boolean);
  let resp;
  try {
    resp = await transport({
      url: targetUrl,
      method: 'POST',
      headers: { ...gw.authHeaders, 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')) },
      body: bodyStr,
      timeoutMs: Math.max(2000, Math.min(30_000, Number(params?.timeoutMs) || 15_000)),
    });
  } catch (err) {
    throw makeCodedError(err?.code || 'PUSH_CHAT_FAILED', sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets));
  }
  const status = Number(resp?.status || 0);
  if (status >= 300 && status < 400) {
    throw makeCodedError(
      'PROXY_REDIRECT_FORBIDDEN',
      `SECURITY REFUSAL: vault/push_model_config refused HTTP redirect (${status}) to prevent credential exfiltration.`,
    );
  }
  let parsedBody = null;
  try { parsedBody = JSON.parse(resp.body || '{}'); } catch {}
  return {
    ok: status >= 200 && status < 300 && parsedBody?.ok !== false,
    status,
    provider,
    model: parsedBody?.config?.model || model,
    error: status >= 200 && status < 300 ? '' : sanitizeSecretText(parsedBody?.error || resp.body || `HTTP ${status}`, secrets).slice(0, 240),
  };
}

async function opVaultSetLiveKey(params, rpcContext) {
  const provider = String(params?.provider || 'qwen').trim().toLowerCase();
  if (!LIVE_PROVIDERS_SET.has(provider)) {
    throw makeCodedError('INVALID_ARGUMENT', `Unsupported live voice provider '${provider}'.`);
  }
  const apiKey = stripBearerToken(params?.apiKey ?? params?.value);
  if (!apiKey || /[\r\n\0]/.test(apiKey) || apiKey.length > 512) {
    throw makeCodedError('INVALID_ARGUMENT', '语音 API Key 不能为空或包含换行字符。');
  }
  const wsUrl = validateSafeWsUrl(params?.wsUrl || '', { allowEmpty: provider !== 'custom' });
  const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
  const vp = openLocalAiVault(pluginHome, { autoInit: true });
  const map = await readSecretJsonMap(vp, LIVE_VOICE_KEYS_MAP_SECRET);
  map[provider] = { apiKey, provider, wsUrl, updatedAt: Date.now() };
  await vp.setSecret(LIVE_VOICE_KEYS_MAP_SECRET, JSON.stringify(map));
  return { ok: true, provider, configured: true, mask: maskSecretShort(apiKey) };
}

async function opVaultClearLiveKey(params, rpcContext) {
  const provider = String(params?.provider || 'qwen').trim().toLowerCase();
  if (!LIVE_PROVIDERS_SET.has(provider)) {
    throw makeCodedError('INVALID_ARGUMENT', `Unsupported live voice provider '${provider}'.`);
  }
  const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
  const vp = openLocalAiVault(pluginHome, { autoInit: false });
  if (vp) {
    const map = await readSecretJsonMap(vp, LIVE_VOICE_KEYS_MAP_SECRET);
    if (Object.prototype.hasOwnProperty.call(map, provider)) {
      delete map[provider];
      await vp.setSecret(LIVE_VOICE_KEYS_MAP_SECRET, JSON.stringify(map)).catch(() => {});
    }
  }
  return { ok: true, provider, cleared: true };
}

async function readStoredLiveKeyRecord(vp, provider) {
  if (!vp) return null;
  const map = await readSecretJsonMap(vp, LIVE_VOICE_KEYS_MAP_SECRET);
  const rec = map && Object.prototype.hasOwnProperty.call(map, provider) ? map[provider] : null;
  if (rec && typeof rec === 'object' && typeof rec.apiKey === 'string' && rec.apiKey.trim()) return rec;
  return null;
}

async function opVaultLiveKeyStatus(params, rpcContext) {
  const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
  const vp = openLocalAiVault(pluginHome, { autoInit: false });
  const providers = {};
  for (const prov of LIVE_PROVIDERS_SET) {
    const rec = await readStoredLiveKeyRecord(vp, prov);
    providers[prov] = rec ? { configured: true, mask: maskSecretShort(rec.apiKey), wsUrl: rec.wsUrl || '' } : { configured: false, mask: '', wsUrl: '' };
  }
  return { ok: true, providers };
}

async function opVaultPushLiveConfig(params, { _transportFn = null, _pluginHome = undefined, _rpcContext = null } = {}) {
  const pluginHome = _pluginHome !== undefined ? _pluginHome : readTestOverride(params, '_testPluginHome', undefined, _rpcContext);
  const gw = await resolveGatewayPushAuth(params, pluginHome);
  const enabled = params?.enabled !== false;
  const provider = String(params?.provider || 'qwen').trim().toLowerCase();
  if (!LIVE_PROVIDERS_SET.has(provider)) {
    throw makeCodedError('INVALID_ARGUMENT', `Unsupported live voice provider '${provider}'.`);
  }
  const wsUrl = validateSafeWsUrl(params?.wsUrl || '', { allowEmpty: provider !== 'custom' || !enabled });
  const model = validateSingleLine(String(params?.model || LIVE_DEFAULT_MODELS[provider] || '').trim(), 'model', { allowEmpty: true });
  const voice = validateSingleLine(String(params?.voice || LIVE_DEFAULT_VOICES[provider] || '').trim(), 'voice', { allowEmpty: true });
  const label = validateSingleLine(String(params?.label || '').trim(), 'label', { allowEmpty: true });
  const reuseChatKey = params?.reuseChatKey !== false;

  const vp = openLocalAiVault(pluginHome, { autoInit: false });
  let liveApiKey = '';
  if (enabled) {
    const liveRec = await readStoredLiveKeyRecord(vp, provider);
    const tryChatReuseKey = async () => {
      if (!reuseChatKey || provider === 'custom' || !params?.reuseModelEntryId) return '';
      const chatRec = await readStoredModelKeyRecord(vp, sanitizeModelEntryId(params.reuseModelEntryId));
      const chatProv = String(chatRec?.provider || '').trim().toLowerCase();
      const matchingProv = (provider === 'glm' && chatProv === 'zhipu') || chatProv === provider;
      if (chatRec?.apiKey && matchingProv) {
        const officialBase = vaultProvider.normalizeOriginBaseUrl(vaultProvider.resolveDefaultProviderBaseUrl(chatProv));
        const savedBase = chatRec.baseUrl ? vaultProvider.normalizeOriginBaseUrl(chatRec.baseUrl) : officialBase;
        if (!officialBase || savedBase === officialBase) {
          return chatRec.apiKey;
        }
      }
      return '';
    };
    if (reuseChatKey && provider !== 'custom') {
      liveApiKey = await tryChatReuseKey();
      if (!liveApiKey && liveRec?.apiKey && (!wsUrl || !liveRec.wsUrl || liveRec.wsUrl === wsUrl)) {
        liveApiKey = liveRec.apiKey;
      }
    } else if (liveRec?.apiKey && (!wsUrl || !liveRec.wsUrl || liveRec.wsUrl === wsUrl)) {
      liveApiKey = liveRec.apiKey;
    }
  }

  const payload = {
    enabled,
    provider,
    model,
    voice,
    ...(wsUrl ? { wsUrl } : {}),
    ...(label ? { label } : {}),
    reuseChatKey,
    ...(liveApiKey ? { apiKey: liveApiKey } : {}),
    managedByHost: true,
  };
  const bodyStr = JSON.stringify(payload);
  const endpointPath = gw.isIsolated ? '/live/config' : '/viewer/live/config';
  const targetUrl = new URL(endpointPath, gw.parsed.origin).toString();
  const transport = _transportFn || defaultHttpsProxyTransport;
  const secrets = [gw.gatewayToken, gw.viewerTicket, liveApiKey].filter(Boolean);
  let resp;
  try {
    resp = await transport({
      url: targetUrl,
      method: 'POST',
      headers: { ...gw.authHeaders, 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')) },
      body: bodyStr,
      timeoutMs: Math.max(2000, Math.min(30_000, Number(params?.timeoutMs) || 15_000)),
    });
  } catch (err) {
    throw makeCodedError(err?.code || 'PUSH_LIVE_FAILED', sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets));
  }
  const liveStatus = Number(resp?.status || 0);
  if (liveStatus >= 300 && liveStatus < 400) {
    throw makeCodedError(
      'PROXY_REDIRECT_FORBIDDEN',
      `SECURITY REFUSAL: vault/push_live_config refused HTTP redirect (${liveStatus}) to prevent credential exfiltration.`,
    );
  }
  let parsedBody = null;
  try { parsedBody = JSON.parse(resp.body || '{}'); } catch {}
  return {
    ok: liveStatus >= 200 && liveStatus < 300 && parsedBody?.ok !== false,
    status: liveStatus,
    provider,
    enabled,
    config: parsedBody?.config || null,
    error: liveStatus >= 200 && liveStatus < 300 ? '' : sanitizeSecretText(parsedBody?.error || resp.body || `HTTP ${liveStatus}`, secrets).slice(0, 240),
  };
}

function localHttpJsonRequest({ url, method = 'GET', headers = {}, body = '', timeoutMs = 8000 }) {
  return new Promise((resolveReq, rejectReq) => {
    let parsed;
    try { parsed = new URL(url); } catch { rejectReq(new Error('Invalid URL')); return; }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.request(parsed, { method, headers, timeout: timeoutMs }, (res) => {
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400) {
        res.resume();
        rejectReq(makeCodedError('REDIRECT_BLOCKED', `Refused HTTP redirect (${status}) during model probe.`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        if (total < 256 * 1024) {
          chunks.push(c);
          total += c.length;
        }
      });
      res.on('end', () => resolveReq({ status, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', (err) => rejectReq(err));
    if (body) req.write(body);
    req.end();
  });
}

function classifyLocalTestError(status, rawDetail = '') {
  const low = `${status || ''} ${rawDetail || ''}`.toLowerCase();
  if (status === 401 || /invalid[_ -]?api[_ -]?key|unauthorized|unauthenticated|incorrect api key|authentication|鉴权|密钥无效/.test(low)) {
    return { errorCode: 'INVALID_API_KEY', networkReachable: true, message: 'API Key 无效或已过期（401）。' };
  }
  if (status === 402 || /insufficient[_ -]?(?:quota|balance|credit|funds)|billing|arrears|余额|欠费|配额|额度/.test(low)) {
    return { errorCode: 'QUOTA_EXCEEDED', networkReachable: true, message: '账号余额不足或额度耗尽（402）。' };
  }
  if (status === 403 || /forbidden|access[_ -]?denied|permission|无权限|未开通/.test(low)) {
    return { errorCode: 'ACCESS_DENIED', networkReachable: true, message: 'API Key 无权限访问该接口或模型（403）。' };
  }
  if (status === 404 || /model[_ -]?not[_ -]?found|does not exist|not found|模型不存在/.test(low)) {
    return { errorCode: 'MODEL_NOT_FOUND', networkReachable: true, message: '模型名称不存在或未开通（404）。' };
  }
  if (status === 429 || /rate[_ -]?limit|too many requests|限流/.test(low)) {
    return { errorCode: 'RATE_LIMITED', networkReachable: true, message: '触发限流（429），密钥有效但请求过频。' };
  }
  if (/timeout|timed out|abort|etimedout/.test(low)) {
    return { errorCode: 'LOCAL_NETWORK_UNREACHABLE', networkReachable: false, message: '本机直连超时（海外接口在云端可能可用，可选择仍保存）。' };
  }
  if (/enotfound|econnrefused|econnreset|socket|tls|ssl|network/.test(low)) {
    return { errorCode: 'LOCAL_NETWORK_UNREACHABLE', networkReachable: false, message: '本机网络无法直连该接口（海外接口在云端可能可用，可选择仍保存）。' };
  }
  return {
    errorCode: status ? `HTTP_${status}` : 'CONNECTION_FAILED',
    networkReachable: Boolean(status),
    message: rawDetail ? `校验失败：${String(rawDetail).slice(0, 140)}` : '连接校验失败。',
  };
}

async function opAiTestChat(params, rpcContext) {
  const startedAt = Date.now();
  const provider = String(params?.provider || 'openai').trim().toLowerCase();
  if (!ALLOWED_CHAT_PROVIDERS.has(provider)) {
    return { ok: false, errorCode: 'INVALID_PROVIDER', message: `不支持的供应商：${provider}`, latencyMs: 0, models: [] };
  }
  if (provider === 'cnb') {
    return {
      ok: true,
      provider: 'cnb',
      model: String(params?.model || 'hy4-flash').trim() || 'hy4-flash',
      latencyMs: 0,
      models: ['hy4-flash'],
      liveModels: false,
      message: 'CNB 内置 AI 在 CNB 云主机开机后由流水线自动鉴权（免费额度）',
    };
  }
  const rawBase = String(params?.baseUrl || '').trim();
  let safeBase = '';
  try {
    safeBase = provider === 'custom'
      ? vaultProvider.validateStrictAiBaseUrl(rawBase, { allowEmpty: false, emptyErrorCode: 'CUSTOM_BASE_URL_REQUIRED' })
      : rawBase
        ? vaultProvider.validateStrictAiBaseUrl(rawBase, { allowEmpty: false })
        : vaultProvider.resolveDefaultProviderBaseUrl(provider);
  } catch (err) {
    return { ok: false, provider, errorCode: 'INVALID_BASE_URL', message: err instanceof Error ? err.message : 'Base URL 格式无效。', latencyMs: 0, models: [] };
  }

  let apiKey = stripBearerToken(params?.apiKey);
  if (!apiKey && params?.modelEntryId) {
    const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
    const vp = openLocalAiVault(pluginHome, { autoInit: false });
    const rec = await readStoredModelKeyRecord(vp, sanitizeModelEntryId(params.modelEntryId));
    if (rec?.apiKey) {
      const recNorm = rec.baseUrl ? vaultProvider.normalizeOriginBaseUrl(rec.baseUrl) : '';
      const tgtNorm = vaultProvider.normalizeOriginBaseUrl(safeBase);
      if (!recNorm || recNorm === tgtNorm) apiKey = rec.apiKey;
    }
  }
  const isLoopback = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(safeBase);
  if (!apiKey && provider !== 'custom' && !isLoopback) {
    return { ok: false, provider, errorCode: 'MISSING_API_KEY', message: '请先填写 API Key。', latencyMs: 0, models: [] };
  }

  const secrets = [apiKey].filter(Boolean);
  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const cleanModel = String(params?.model || '').trim();
  const baseTrimmed = safeBase.replace(/\/+$/, '');
  const modelsUrl = /\/models$/i.test(baseTrimmed) ? baseTrimmed : `${baseTrimmed}/models`;
  const timeoutMs = Math.max(1500, Math.min(15_000, Number(params?.timeoutMs) || 7000));

  let discoveredModels = [];
  let modelsStatus = 0;
  let modelsErr = '';
  try {
    const resp = await localHttpJsonRequest({ url: modelsUrl, method: 'GET', headers, timeoutMs: Math.min(timeoutMs, 5500) });
    modelsStatus = resp.status;
    if (resp.status >= 200 && resp.status < 300) {
      const parsed = JSON.parse(resp.body || '{}');
      const rawList = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed?.models) ? parsed.models : [];
      const seen = new Set();
      for (const item of rawList) {
        const id = typeof item === 'string' ? item.trim() : String(item?.id ?? item?.name ?? '').trim();
        if (!id || seen.has(id) || id.length > 160 || /[\r\n\x00-\x1f\x7f]/.test(id)) continue;
        seen.add(id);
        discoveredModels.push(id);
        if (discoveredModels.length >= 120) break;
      }
      const latencyMs = Date.now() - startedAt;
      if (!cleanModel || discoveredModels.includes(cleanModel)) {
        return {
          ok: true,
          provider,
          model: cleanModel || discoveredModels[0] || '',
          latencyMs,
          models: discoveredModels,
          liveModels: true,
          message: `校验通过（${latencyMs}ms，拉取 ${discoveredModels.length} 个模型）`,
        };
      }
    } else if (resp.status === 401 || resp.status === 402 || resp.status === 403) {
      return {
        ok: false,
        provider,
        status: resp.status,
        latencyMs: Date.now() - startedAt,
        models: [],
        ...classifyLocalTestError(resp.status, sanitizeSecretText(resp.body, secrets)),
      };
    } else {
      modelsErr = sanitizeSecretText(resp.body, secrets);
    }
  } catch (err) {
    modelsErr = sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets);
  }

  if (!cleanModel) {
    return {
      ok: false,
      provider,
      status: modelsStatus,
      latencyMs: Date.now() - startedAt,
      models: discoveredModels,
      ...classifyLocalTestError(modelsStatus, modelsErr),
    };
  }

  const chatUrl = `${baseTrimmed}/chat/completions`;
  const reqBody = JSON.stringify({ model: cleanModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false });
  try {
    const resp = await localHttpJsonRequest({
      url: chatUrl,
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(reqBody, 'utf8')) },
      body: reqBody,
      timeoutMs,
    });
    const latencyMs = Date.now() - startedAt;
    if (resp.status >= 200 && resp.status < 300) {
      return {
        ok: true,
        provider,
        model: cleanModel,
        latencyMs,
        models: discoveredModels.length ? discoveredModels : [cleanModel],
        liveModels: discoveredModels.length > 0,
        message: `校验通过（${latencyMs}ms）`,
      };
    }
    let detail = resp.body || '';
    try {
      const p = JSON.parse(resp.body || '{}');
      detail = String(p?.error?.message || p?.message || p?.msg || resp.body);
    } catch {}
    return {
      ok: false,
      provider,
      model: cleanModel,
      status: resp.status,
      latencyMs,
      models: discoveredModels,
      ...classifyLocalTestError(resp.status, sanitizeSecretText(detail, secrets)),
    };
  } catch (err) {
    return {
      ok: false,
      provider,
      model: cleanModel,
      latencyMs: Date.now() - startedAt,
      models: discoveredModels,
      ...classifyLocalTestError(0, sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets)),
    };
  }
}

function encodeClientWsTextFrame(str) {
  const payload = Buffer.from(String(str), 'utf8');
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.allocUnsafe(6);
    hdr[0] = 0x81;
    hdr[1] = 0x80 | len;
    mask.copy(hdr, 2);
  } else {
    hdr = Buffer.allocUnsafe(8);
    hdr[0] = 0x81;
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(len, 2);
    mask.copy(hdr, 4);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([hdr, masked]);
}

async function opAiTestLive(params, rpcContext) {
  const startedAt = Date.now();
  const provider = String(params?.provider || 'qwen').trim().toLowerCase();
  if (!LIVE_PROVIDERS_SET.has(provider)) {
    return { ok: false, provider, errorCode: 'INVALID_PROVIDER', message: `不支持的语音引擎：${provider}`, latencyMs: 0 };
  }
  const model = String(params?.model || LIVE_DEFAULT_MODELS[provider] || '').trim();
  const voice = String(params?.voice || LIVE_DEFAULT_VOICES[provider] || '').trim();
  let wsUrl = '';
  try {
    wsUrl = validateSafeWsUrl(params?.wsUrl || '', { allowEmpty: provider !== 'custom' });
  } catch (err) {
    return { ok: false, provider, errorCode: 'INVALID_WS_URL', message: err.message, latencyMs: 0 };
  }

  let apiKey = stripBearerToken(params?.apiKey);
  if (!apiKey) {
    const pluginHome = readTestOverride(params, '_testPluginHome', undefined, rpcContext);
    const vp = openLocalAiVault(pluginHome, { autoInit: false });
    const liveRec = await readStoredLiveKeyRecord(vp, provider);
    if (liveRec?.apiKey && (!wsUrl || !liveRec.wsUrl || liveRec.wsUrl === wsUrl)) {
      apiKey = liveRec.apiKey;
    } else if (params?.reuseModelEntryId && provider !== 'custom') {
      const chatRec = await readStoredModelKeyRecord(vp, sanitizeModelEntryId(params.reuseModelEntryId));
      const chatProv = String(chatRec?.provider || '').trim().toLowerCase();
      if (chatRec?.apiKey && ((provider === 'glm' && chatProv === 'zhipu') || chatProv === provider)) {
        apiKey = chatRec.apiKey;
      }
    }
  }
  if (provider !== 'custom' && !apiKey) {
    return { ok: false, provider, errorCode: 'MISSING_API_KEY', message: '请先填写语音 API Key。', latencyMs: 0 };
  }

  const baseWs = wsUrl || LIVE_OFFICIAL_WS_URLS[provider] || '';
  const u = new URL(baseWs);
  const headers = {};
  if (provider === 'gemini') {
    u.searchParams.set('key', apiKey);
  } else {
    if (model && !u.searchParams.has('model')) u.searchParams.set('model', model);
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (provider === 'openai') headers['OpenAI-Beta'] = 'realtime=v1';
  }
  const secrets = [apiKey].filter(Boolean);
  const timeoutMs = Math.max(2000, Math.min(12_000, Number(params?.timeoutMs) || 8000));

  return new Promise((resolveProbe) => {
    let settled = false;
    let sock = null;
    const done = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock?.destroy(); } catch {}
      resolveProbe({ provider, model, voice, latencyMs: Date.now() - startedAt, ...out });
    };
    const timer = setTimeout(() => {
      done({ ok: false, errorCode: 'LOCAL_NETWORK_UNREACHABLE', networkReachable: false, message: '本机语音握手超时（海外语音引擎在云端可能可用，可选择仍保存）。' });
    }, timeoutMs);
    timer.unref?.();

    const isSecure = u.protocol === 'wss:';
    const port = Number(u.port || (isSecure ? 443 : 80));
    const wsKey = crypto.randomBytes(16).toString('base64');
    const onConnect = () => {
      const pathAndQuery = `${u.pathname || '/'}${u.search || ''}`;
      const lines = [
        `GET ${pathAndQuery} HTTP/1.1`,
        `Host: ${u.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
    };

    try {
      sock = isSecure
        ? tls.connect({ host: u.hostname, port, servername: u.hostname }, onConnect)
        : net.connect({ host: u.hostname, port }, onConnect);
    } catch (err) {
      done({ ok: false, ...classifyLocalTestError(0, sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets)) });
      return;
    }

    let upgraded = false;
    let rx = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      rx = rx.length ? Buffer.concat([rx, chunk]) : chunk;
      if (!upgraded) {
        const sep = rx.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headText = rx.subarray(0, sep).toString('latin1');
        const statusMatch = /^HTTP\/1\.\d\s+(\d{3})/.exec(headText);
        const status = statusMatch ? Number(statusMatch[1]) : 0;
        if (status !== 101) {
          const rest = rx.subarray(sep + 4).toString('utf8');
          done({ ok: false, status, ...classifyLocalTestError(status, sanitizeSecretText(`${headText.split('\r\n')[0]} ${rest}`, secrets)) });
          return;
        }
        upgraded = true;
        rx = rx.subarray(sep + 4);
        // Send minimal zero-audio setup packet
        const setupObj = provider === 'gemini'
          ? { setup: { model: model.startsWith('models/') ? model : `models/${model}`, generationConfig: { responseModalities: ['AUDIO'] } } }
          : { type: 'session.update', session: { modalities: ['text', 'audio'], voice } };
        try { sock.write(encodeClientWsTextFrame(JSON.stringify(setupObj))); } catch {}
      }
      // Parse minimal WS frames for setupComplete / session.created / error
      while (upgraded && rx.length >= 2) {
        const op = rx[0] & 0x0f;
        let len = rx[1] & 0x7f;
        let pos = 2;
        if (len === 126) {
          if (rx.length < 4) break;
          len = rx.readUInt16BE(2);
          pos = 4;
        } else if (len === 127) {
          if (rx.length < 10) break;
          len = Number(rx.readBigUInt64BE(2));
          pos = 10;
        }
        if (rx.length < pos + len) break;
        const payload = rx.subarray(pos, pos + len);
        rx = rx.subarray(pos + len);
        if (op === 0x08) {
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : 'closed';
          done({ ok: false, ...classifyLocalTestError(0, sanitizeSecretText(reason, secrets)) });
          return;
        }
        if (op === 0x01) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            const t = String(msg?.type || '').toLowerCase();
            if (msg?.error || t === 'error') {
              done({ ok: false, ...classifyLocalTestError(0, sanitizeSecretText(msg?.error?.message || msg?.message || '', secrets)) });
              return;
            }
            if (msg?.setupComplete || t === 'session.created' || t === 'session.updated') {
              const latencyMs = Date.now() - startedAt;
              done({ ok: true, latencyMs, message: `实时语音握手成功（${latencyMs}ms）` });
              return;
            }
          } catch {}
        }
      }
    });
    sock.on('error', (err) => {
      done({ ok: false, ...classifyLocalTestError(0, sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets)) });
    });
    sock.on('close', () => {
      if (!settled) done({ ok: false, errorCode: 'LIVE_HANDSHAKE_FAILED', message: '语音 WebSocket 握手未完成即断开。' });
    });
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
  opVaultSetModelKey,
  opVaultDeleteModelKey,
  opVaultListModelKeys,
  opVaultPushModelConfig,
  opVaultSetLiveKey,
  opVaultClearLiveKey,
  opVaultLiveKeyStatus,
  opVaultPushLiveConfig,
  opAiTestChat,
  opAiTestLive,
  parseSafeEnvFile,
  scanCloudDiveHome,
  opLocalAdoptCliSecretsToScope,
  readWorkdirTextFile,
  writeWorkdirTextFile,
  resolveConfinedRepoFile,
  patchCnbYamlSpec,
  parseCnbSecretsYaml,
  sha256Fingerprint8,
  mergeCnbSecretsYaml,
  renderCnbBootstrapFiles,
  renderGithubDevcontainerJson,
  opCnbBootstrapRepo,
  opCnbInspectRemoteSecrets,
  opCnbAdoptRemoteSecretsToScope,
  opCnbSyncSecrets,
  opCnbPatchSpec,
  opGithubSyncSecrets,
  isCnbSecretRepoTokenForbidden,
  verifyCnbAuthenticatedPrivateRepo,
  validateSecretsFilename,
  resolveOperationSecrets,
  handleRpcMethod,
  vaultProvider,
};
