'use strict';

// Independent CloudDive Cindy Plugin Home & Multi-Scope Pluggable VaultProvider (v0.6.0)
// Zero third-party dependencies — uses only Node.js built-ins.
//
// Security invariants:
//   - Plugin home defaults to ~/.clouddive-plugin (overridable via CLOUDDIVE_PLUGIN_HOME),
//     completely decoupled from ~/.config/clouddive.
//   - Directories are enforced at mode 0700; sensitive metadata, keyfiles, and encrypted vault
//     files are enforced at mode 0600.
//   - All paths inside plugin home are strictly confined via realpathSync with per-segment
//     symlink-escape blocking.
//   - Multi-scope directory layout:
//       ~/.clouddive-plugin/
//       ├── manifest.json                 # schemaVersion: 2, defaultVaultScope: "default"
//       ├── profiles/index.json           # non-secret profile metadata (includes vaultMode/vaultScope)
//       ├── vaults/
//       │   ├── .locks/                   # cross-worker scope locks & active-actor init leases
//       │   ├── default/provider.json     # global default scope (default: cindy-vault)
//       │   └── <isolated-scope>/         # strictly isolated local Vault scope
//       │       ├── provider.json         # mode: file-encrypted | local-http | exec-bridge + init journal
//       │       ├── .master.key           # 0600 per-scope 32-byte CSPRNG key (when passphraseEnv unset)
//       │       ├── .chat-key-state.json  # 0600 non-secret keyGen/blocked/unverified write gate state
//       │       └── secrets.enc           # 0600 AES-256-GCM + scrypt + scope-bound AAD
//       └── state/
//   - AI chat keys are stored exclusively in a single atomic v2 JSON bundle (`chat_api_key_bundle`).
//     Non-file backends (`local-http`, `exec-bridge`) require backend single-key atomic whole-value
//     replacement for `chat_api_key_bundle` and perform persisted write-intent + readback verification.
//   - Backward compatibility: a legacy v1 home with vault/provider.json (and no vaults/default/)
//     is automatically read as the "default" scope without data loss. Legacy split `chat_api_key`
//     without a valid v2 `chat_api_key_bundle` is NEVER pushed (requires re-save upgrade).
//   - Three-layer Fail-Closed isolation for isolated scopes (<scope> !== "default"):
//     1) Physical confinement: file/keyFile paths MUST reside inside vaults/<scope>/.
//     2) Cryptographic isolation: unique per-scope random .master.key (or custom passphraseEnv) +
//        per-write random salt/IV + scope-bound GCM AAD ("clouddive-plugin-vault-v2:scope:<scope>").
//        Ciphertext copied from scope A cannot be decrypted by scope B even with the same passphrase.
//     3) Strict no-fallback: missing scope or missing secret fails closed with VAULT_SCOPE_NOT_FOUND
//        or VAULT_SECRET_MISSING and NEVER falls back to global default / Cindy Host vault.
//   - Security boundary of per-scope .master.key (0600):
//       Provides zero-friction UX inside Cindy and full cross-scope + cross-OS-user isolation.
//       Because .master.key sits beside secrets.enc under the same OS user (0600), another process
//       running as the *same* OS user with disk access could read both files. Users requiring
//       off-disk master key protection or enterprise KMS backing should configure `passphraseEnv`
//       or `local-http` (loopback Vault daemon).
//   - `local-http` strictly allows loopback endpoints only (127.0.0.1 / localhost / [::1]) with
//     redirects blocked.
//   - `exec-bridge` is disabled by default, requires explicit opt-in + absolute allowlist + shell:false.
//   - Public status/health summaries NEVER emit plaintext secret values, tails, passphrases, or tokens.

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_ID = 'clouddive';
const PLUGIN_HOME_SCHEMA_VERSION = 2;
const VAULT_SCHEMA_VERSION = 2;
const DEFAULT_PLUGIN_HOME_DIRNAME = '.clouddive-plugin';
const DEFAULT_VAULT_PROVIDER = 'cindy-vault';
const DEFAULT_VAULT_SCOPE = 'default';
const DEFAULT_PLUGIN_VERSION = '0.6.0';
const FSYNC_UNSUPPORTED_CODES = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);
const VAULT_FILE_AAD_V1 = Buffer.from('clouddive-plugin-vault-v1', 'utf8');
const CHAT_KEY_BUNDLE_KEY = 'chat_api_key_bundle';
const PROTECTED_CHAT_SECRET_KEYS = new Set([
  'chat_api_key',
  'chat_api_key_origin',
  'chat_api_key_bundle',
]);
const CHAT_KEY_STATE_FILENAME = '.chat-key-state.json';
const LOCKS_SUBDIR = path.join('vaults', '.locks');
const MAX_AI_BASE_URL_LENGTH = 512;

const KNOWN_SECRET_KEYS = [
  'cnb_token',
  'github_token',
  'clouddive_api_token',
  'archive_key',
  'cnb_git_token',
  'gateway_sync_token',
  'github_sync_pat',
  'chat_api_key',
];

const ALLOWED_AI_PROVIDERS = new Set([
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
const ALLOWED_AI_OVERRIDE_MODES = new Set(['inherit-global', 'isolated-custom', 'disabled']);
const CHAT_PROVIDER_DEFAULT_BASE_URLS = Object.freeze({
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  deepseek: 'https://api.deepseek.com/v1',
  ark: 'https://ark.cn-beijing.volces.com/api/v3',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openrouter: 'https://openrouter.ai/api/v1',
  cnb: '',
  custom: '',
});

function validateStrictAiBaseUrl(raw, { allowEmpty = false, emptyErrorCode = 'INVALID_AI_BASE_URL' } = {}) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return '';
    throw makeError(emptyErrorCode, 'AI baseUrl is required.');
  }
  if (typeof raw !== 'string') {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must be a string.');
  }
  if (raw.length === 0) {
    if (allowEmpty) return '';
    throw makeError(emptyErrorCode, 'AI baseUrl must be a non-empty http:// or https:// URL.');
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must not contain control characters.');
  }
  if (/\s/.test(raw)) {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must not contain whitespace.');
  }
  if (raw.length > MAX_AI_BASE_URL_LENGTH) {
    throw makeError(
      'INVALID_AI_BASE_URL',
      `AI baseUrl exceeds maximum length (${MAX_AI_BASE_URL_LENGTH} chars); refusing silent truncation.`,
    );
  }
  if (raw.includes('?') || raw.includes('#')) {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must not contain query (?) or hash (#) components.');
  }
  if (/^https?:\/\/[^/]*@/i.test(raw)) {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must not embed credentials (user:pass@).');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw makeError('INVALID_AI_BASE_URL', 'Invalid AI baseUrl format; expected http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeError('INVALID_AI_BASE_URL', `AI baseUrl must use http:// or https:// (got ${parsed.protocol}).`);
  }
  if (!parsed.hostname) {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must include a hostname.');
  }
  if (parsed.username || parsed.password) {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must not embed credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw makeError('INVALID_AI_BASE_URL', 'AI baseUrl must not contain query (?) or hash (#).');
  }
  const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
  const normalized = `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  if (normalized.length > MAX_AI_BASE_URL_LENGTH) {
    throw makeError(
      'INVALID_AI_BASE_URL',
      `Normalized AI baseUrl exceeds maximum length (${MAX_AI_BASE_URL_LENGTH} chars after URL encoding); refusing silent truncation.`,
    );
  }
  return normalized;
}

function isValidHttpBaseUrl(raw) {
  try {
    return Boolean(validateStrictAiBaseUrl(raw, { allowEmpty: false }));
  } catch {
    return false;
  }
}

function normalizeOriginBaseUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    return validateStrictAiBaseUrl(s, { allowEmpty: true });
  } catch {
    return '';
  }
}

function resolveDefaultProviderBaseUrl(provider) {
  const clean = String(provider ?? '').trim().toLowerCase();
  return CHAT_PROVIDER_DEFAULT_BASE_URLS[clean] || '';
}

const SECRET_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ISOLATED_SCOPE_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const FORBIDDEN_EXEC_BASENAMES = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'cmd.exe', 'powershell', 'pwsh',
]);

const ALLOWED_VAULT_PROVIDER_MODES = new Set([
  'host-safe-storage',
  'file-encrypted',
  'local-http',
  'exec-bridge',
]);

const ALLOWED_PROFILE_FIELDS = [
  'id',
  'label',
  'backend',
  'repo',
  'branch',
  'port',
  'stateTag',
  'cpus',
  'resolution',
  'machine',
  'location',
  'secretsRepo',
  'secretsFile',
  'vaultMode',
  'vaultScope',
  'vaultProviderMode',
  'aiOverride',
  'workdirBinding',
  'sessionBinding',
  'taskKindBinding',
];

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function emptyKeysMap(initial = false) {
  const map = {};
  for (const k of KNOWN_SECRET_KEYS) map[k] = Boolean(initial);
  return map;
}

function normalizeBooleanKeysMap(raw) {
  const map = emptyKeysMap(false);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const k of KNOWN_SECRET_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw, k)) {
        map[k] = Boolean(raw[k]);
      }
    }
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && Object.prototype.hasOwnProperty.call(map, item)) {
        map[item] = true;
      }
    }
  }
  return map;
}

function normalizeSecretKey(key) {
  const k = String(key ?? '').trim().toLowerCase();
  if (!k || FORBIDDEN_KEYS.has(k) || !SECRET_KEY_RE.test(k)) {
    throw makeError('VAULT_INVALID_KEY', `Invalid vault secret key '${key}'.`);
  }
  return k;
}

function assertNotProtectedChatKey(key) {
  const k = normalizeSecretKey(key);
  if (PROTECTED_CHAT_SECRET_KEYS.has(k)) {
    throw makeError(
      'VAULT_PROTECTED_KEY_USE_DEDICATED_API',
      `Key '${k}' is a protected AI chat secret; use dedicated vault/set_chat_api_key or vault/clear_chat_api_key APIs.`,
    );
  }
  return k;
}

function validateSecretKey(key) {
  const k = String(key || '').trim();
  if (!k || FORBIDDEN_KEYS.has(k) || !SECRET_KEY_RE.test(k)) {
    throw makeError('VAULT_INVALID_KEY', `Invalid vault secret key '${key}'.`);
  }
  return k;
}

function validateVaultScope(rawScope, { allowDefault = true } = {}) {
  const s = String(rawScope ?? '').trim();
  if (!s) {
    if (allowDefault) return DEFAULT_VAULT_SCOPE;
    throw makeError('VAULT_INVALID_SCOPE', 'Isolated vault scope must be a non-empty slug.');
  }
  if (
    FORBIDDEN_KEYS.has(s) ||
    s.includes('..') ||
    s.includes('/') ||
    s.includes('\\') ||
    s.includes('\0')
  ) {
    throw makeError('VAULT_INVALID_SCOPE', `Unsafe vault scope '${rawScope}'.`);
  }
  if (s === DEFAULT_VAULT_SCOPE) {
    if (allowDefault) return DEFAULT_VAULT_SCOPE;
    throw makeError('VAULT_INVALID_SCOPE', `Isolated vault scope cannot be '${DEFAULT_VAULT_SCOPE}'.`);
  }
  if (!ISOLATED_SCOPE_RE.test(s)) {
    throw makeError(
      'VAULT_INVALID_SCOPE',
      `Invalid vault scope '${rawScope}'. Expected lowercase slug matching ^[a-z0-9][a-z0-9_-]{0,47}$.`,
    );
  }
  return s;
}

function deriveVaultScopeSlug(raw) {
  let slug = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  if (!slug || slug === DEFAULT_VAULT_SCOPE || !ISOLATED_SCOPE_RE.test(slug)) {
    slug = slug === DEFAULT_VAULT_SCOPE ? 'profile-isolated' : 'isolated-vault';
  }
  return slug;
}

function deriveCnbSecretsFilename(profileId) {
  const safe = String(profileId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  if (!safe) return 'clouddive.yml';
  return `clouddive-${safe}.yml`;
}

function makeScopeAad(scope) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  if (cleanScope === DEFAULT_VAULT_SCOPE) return VAULT_FILE_AAD_V1;
  return Buffer.from(`clouddive-plugin-vault-v2:scope:${cleanScope}`, 'utf8');
}

function expandHomePrefix(rawPath) {
  const s = String(rawPath || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function resolvePluginHomePath(overridePath) {
  const raw =
    overridePath !== undefined && overridePath !== null && String(overridePath).trim() !== ''
      ? String(overridePath).trim()
      : String(process.env.CLOUDDIVE_PLUGIN_HOME || '').trim() ||
        path.join(os.homedir(), DEFAULT_PLUGIN_HOME_DIRNAME);

  if (!raw || raw.includes('\0')) {
    throw makeError('PLUGIN_HOME_INVALID', 'Invalid plugin home path.');
  }
  const expanded = expandHomePrefix(raw);
  return path.resolve(expanded);
}

function isInsideDir(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertNoSymlinkChain(rootReal, targetCandidate) {
  const rel = path.relative(rootReal, targetCandidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw makeError('VAULT_PATH_ESCAPE', 'Path traversal outside plugin home is forbidden.');
  }
  if (!rel) return;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = rootReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (fs.existsSync(cur)) {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw makeError('VAULT_SYMLINK_FORBIDDEN', `Symlink inside plugin home is forbidden: ${rel}`);
      }
    }
  }
}

function resolveConfinedPluginPath(pluginHomePath, relPath, { allowedSubdir = '' } = {}) {
  const rawRel = String(relPath || '').trim();
  if (!rawRel || rawRel.includes('\0')) {
    throw makeError('VAULT_PATH_ESCAPE', 'Invalid relative path inside plugin home.');
  }
  if (path.isAbsolute(rawRel)) {
    throw makeError('VAULT_PATH_ESCAPE', 'Plugin home data path must be relative to pluginHome.');
  }

  const homePath = resolvePluginHomePath(pluginHomePath);
  if (fs.existsSync(homePath)) {
    const homeLstat = fs.lstatSync(homePath);
    if (homeLstat.isSymbolicLink()) {
      throw makeError('VAULT_SYMLINK_FORBIDDEN', 'Plugin home directory itself must not be a symlink.');
    }
    if (!homeLstat.isDirectory()) {
      throw makeError('PLUGIN_HOME_INVALID', 'Plugin home path exists but is not a directory.');
    }
  }

  const rootReal = fs.existsSync(homePath) ? fs.realpathSync(homePath) : homePath;
  const baseReal = allowedSubdir ? path.resolve(rootReal, allowedSubdir) : rootReal;
  const candidate = path.resolve(rootReal, rawRel);

  const relFromRoot = path.relative(rootReal, candidate);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw makeError('VAULT_PATH_ESCAPE', `Path escapes plugin home: ${rawRel}`);
  }
  if (allowedSubdir) {
    const relFromSub = path.relative(baseReal, candidate);
    if (!relFromSub || relFromSub.startsWith('..') || path.isAbsolute(relFromSub)) {
      throw makeError('VAULT_PATH_ESCAPE', `Path must stay inside ${allowedSubdir}/: ${rawRel}`);
    }
  }

  if (fs.existsSync(rootReal)) {
    assertNoSymlinkChain(rootReal, candidate);
    if (fs.existsSync(candidate)) {
      const targetReal = fs.realpathSync(candidate);
      if (!isInsideDir(rootReal, targetReal)) {
        throw makeError('VAULT_SYMLINK_FORBIDDEN', `Resolved path escapes plugin home: ${rawRel}`);
      }
      if (allowedSubdir && fs.existsSync(baseReal)) {
        const subReal = fs.realpathSync(baseReal);
        if (!isInsideDir(subReal, targetReal)) {
          throw makeError('VAULT_SYMLINK_FORBIDDEN', `Resolved path escapes ${allowedSubdir}/: ${rawRel}`);
        }
      }
    }
  }

  return { rootReal, candidate, relNormalized: relFromRoot };
}

function ensureDirStrict(dirPath, mode = 0o700) {
  if (fs.existsSync(dirPath)) {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink()) {
      throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink directory: ${dirPath}`);
    }
    if (!lst.isDirectory()) {
      throw makeError('PLUGIN_HOME_INVALID', `Expected directory at: ${dirPath}`);
    }
  } else {
    fs.mkdirSync(dirPath, { recursive: true, mode });
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(dirPath, mode);
  }
}

function fsyncStrict(fd, { _testHooks = null, context = null } = {}) {
  try {
    if (typeof _testHooks?.fsyncSync === 'function') {
      _testHooks.fsyncSync(fd, context);
    } else {
      fs.fsyncSync(fd);
    }
  } catch (err) {
    if (err && FSYNC_UNSUPPORTED_CODES.has(err.code)) {
      return;
    }
    throw err;
  }
}

function writeFileAtomicStrict(filePath, content, mode = 0o600, { _testHooks = null } = {}) {
  const parent = path.dirname(filePath);
  ensureDirStrict(parent, 0o700);
  if (fs.existsSync(filePath)) {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing to overwrite symlink: ${filePath}`);
    }
    if (lst.isDirectory()) {
      throw makeError('PLUGIN_HOME_INVALID', `Target is a directory: ${filePath}`);
    }
  }
  const tmpPath = path.join(parent, `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  let fd = -1;
  let tmpIdentity = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode);
    const tmpStat = fs.fstatSync(fd);
    tmpIdentity = { dev: Number(tmpStat.dev), ino: Number(tmpStat.ino) };
    writeAllSync(fd, content, { _testHooks: _testHooks?.atomicWrite || _testHooks, context: { filePath, tmpPath } });
    fsyncStrict(fd, { _testHooks: _testHooks?.atomicWrite || _testHooks, context: { filePath, tmpPath } });
    if (process.platform !== 'win32') {
      try { fs.fchmodSync(fd, mode); } catch {}
    }
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmpPath, filePath);
    const resultIdentity = { dev: tmpIdentity.dev, ino: tmpIdentity.ino };
    tmpIdentity = null;
    if (process.platform !== 'win32') {
      try { fs.chmodSync(filePath, mode); } catch {}
    }
    return resultIdentity;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
    if (tmpIdentity) {
      unlinkCheckedByIdentity(tmpPath, tmpIdentity.dev, tmpIdentity.ino);
    }
  }
}

function checkPosixMode(targetPath, expectedMode) {
  if (process.platform === 'win32') return true;
  if (!fs.existsSync(targetPath)) return false;
  const lst = fs.lstatSync(targetPath);
  if (lst.isSymbolicLink()) return false;
  return (lst.mode & 0o777) === expectedMode;
}

function readJsonConfined(pluginHomePath, relPath, { allowedSubdir = '' } = {}) {
  const { candidate } = resolveConfinedPluginPath(pluginHomePath, relPath, { allowedSubdir });
  if (!fs.existsSync(candidate)) return null;
  const stat = fs.statSync(candidate);
  if (!stat.isFile() || stat.size > 512 * 1024) {
    throw makeError('VAULT_INVALID_FILE', `Invalid metadata file: ${relPath}`);
  }
  return JSON.parse(fs.readFileSync(candidate, 'utf8'));
}

// ---------------------------------------------------------------------------
// Independent Plugin Home Lifecycle & Non-Secret Profile Registry
// ---------------------------------------------------------------------------

function sanitizeProfileEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const field of ALLOWED_PROFILE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const val = raw[field];
    if (val === undefined || val === null) continue;
    if (field === 'cpus') {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 1 && n <= 128) out.cpus = n;
    } else if (field === 'vaultMode') {
      out.vaultMode = val === 'isolated' ? 'isolated' : 'inherit';
    } else if (field === 'vaultScope') {
      const clean = String(val || '').trim();
      if (clean) {
        try {
          out.vaultScope = validateVaultScope(clean, { allowDefault: true });
        } catch {}
      }
    } else if (field === 'vaultProviderMode') {
      const clean = String(val || '').trim();
      if (ALLOWED_VAULT_PROVIDER_MODES.has(clean)) out.vaultProviderMode = clean;
    } else if (field === 'aiOverride') {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const mode = String(val.mode || 'inherit-global').trim();
        if (ALLOWED_AI_OVERRIDE_MODES.has(mode)) {
          const cleanAi = { mode };
          const prov = String(val.provider || '').trim().toLowerCase();
          if (ALLOWED_AI_PROVIDERS.has(prov)) cleanAi.provider = prov;
          for (const k of ['baseUrl', 'model', 'visionModel']) {
            if (typeof val[k] === 'string') {
              const s = val[k].trim();
              const maxLen = k === 'baseUrl' ? MAX_AI_BASE_URL_LENGTH : 256;
              if (s && !/[\r\n\0]/.test(s) && s.length <= maxLen) cleanAi[k] = s;
            }
          }
          if (typeof val.injectOnBoot === 'boolean') cleanAi.injectOnBoot = val.injectOnBoot;
          out.aiOverride = cleanAi;
        }
      }
    } else if (typeof val === 'string') {
      const clean = val.trim();
      if (clean && !/[\r\n\0]/.test(clean) && clean.length <= 256) {
        out[field] = clean;
      }
    }
  }
  if (!out.id || !out.repo) return null;
  out.backend = out.backend === 'github' ? 'github' : 'cnb';
  if (out.vaultMode === 'isolated') {
    if (!out.vaultScope || out.vaultScope === DEFAULT_VAULT_SCOPE) {
      out.vaultMode = 'inherit';
      out.vaultScope = DEFAULT_VAULT_SCOPE;
    }
  } else {
    out.vaultMode = 'inherit';
    out.vaultScope = DEFAULT_VAULT_SCOPE;
  }
  return out;
}

function initPluginHome({ pluginHome, pluginVersion = DEFAULT_PLUGIN_VERSION } = {}) {
  const homePath = resolvePluginHomePath(pluginHome);
  ensureDirStrict(homePath, 0o700);
  const homeReal = fs.realpathSync(homePath);

  for (const sub of ['profiles', 'vaults', LOCKS_SUBDIR, path.join('vaults', DEFAULT_VAULT_SCOPE), 'state']) {
    const { candidate } = resolveConfinedPluginPath(homeReal, sub);
    ensureDirStrict(candidate, 0o700);
  }

  const now = new Date().toISOString();
  const defaultRel = path.join('vaults', DEFAULT_VAULT_SCOPE, 'provider.json');
  const defaultSub = path.join('vaults', DEFAULT_VAULT_SCOPE);
  const defaultProviderFile = resolveConfinedPluginPath(homeReal, defaultRel, { allowedSubdir: defaultSub }).candidate;

  let activeProvider = DEFAULT_VAULT_PROVIDER;
  if (!fs.existsSync(defaultProviderFile)) {
    // Smooth migration: if a legacy v1 vault/provider.json exists, preserve its config in vaults/default/provider.json
    let migratedDoc = null;
    try {
      const legacyRel = path.join('vault', 'provider.json');
      const legacyPath = resolveConfinedPluginPath(homeReal, legacyRel, { allowedSubdir: 'vault' }).candidate;
      if (fs.existsSync(legacyPath)) {
        const legacyDoc = readJsonConfined(homeReal, legacyRel, { allowedSubdir: 'vault' });
        if (legacyDoc && typeof legacyDoc === 'object' && typeof legacyDoc.provider === 'string') {
          migratedDoc = {
            ...legacyDoc,
            schemaVersion: VAULT_SCHEMA_VERSION,
            scope: DEFAULT_VAULT_SCOPE,
          };
        }
      }
    } catch {}

    const providerDoc = migratedDoc || {
      schemaVersion: VAULT_SCHEMA_VERSION,
      scope: DEFAULT_VAULT_SCOPE,
      provider: DEFAULT_VAULT_PROVIDER,
      mode: 'host-safe-storage',
      description: 'Default Cindy Host encrypted vault (network.secrets + node.secretBindings).',
    };
    activeProvider = String(providerDoc.provider || DEFAULT_VAULT_PROVIDER);
    writeFileAtomicStrict(defaultProviderFile, `${JSON.stringify(providerDoc, null, 2)}\n`, 0o600);
  } else {
    try {
      const existingProv = readJsonConfined(homeReal, defaultRel, { allowedSubdir: defaultSub });
      if (existingProv && typeof existingProv.provider === 'string') {
        activeProvider = existingProv.provider;
      }
    } catch {}
  }

  const manifestFile = resolveConfinedPluginPath(homeReal, 'manifest.json').candidate;
  let existingManifest = null;
  if (fs.existsSync(manifestFile)) {
    try {
      existingManifest = readJsonConfined(homeReal, 'manifest.json');
    } catch {}
  }
  const manifestDoc = {
    schemaVersion: PLUGIN_HOME_SCHEMA_VERSION,
    pluginId: PLUGIN_ID,
    pluginVersion: String(pluginVersion || DEFAULT_PLUGIN_VERSION),
    defaultVaultScope: DEFAULT_VAULT_SCOPE,
    activeVaultProvider: activeProvider,
    layout: {
      profiles: 'profiles',
      vaults: 'vaults',
      state: 'state',
    },
    createdAt: existingManifest?.createdAt || now,
    updatedAt: now,
  };
  writeFileAtomicStrict(manifestFile, `${JSON.stringify(manifestDoc, null, 2)}\n`, 0o600);

  const profilesIndex = resolveConfinedPluginPath(homeReal, path.join('profiles', 'index.json'), { allowedSubdir: 'profiles' }).candidate;
  if (!fs.existsSync(profilesIndex)) {
    writeFileAtomicStrict(
      profilesIndex,
      `${JSON.stringify({ schemaVersion: 2, defaultProfileId: '', profiles: [], updatedAt: now }, null, 2)}\n`,
      0o600,
    );
  }

  return {
    ok: true,
    path: homeReal,
    initialized: true,
    schemaVersion: PLUGIN_HOME_SCHEMA_VERSION,
    defaultVaultScope: DEFAULT_VAULT_SCOPE,
    activeVaultProvider: activeProvider,
  };
}

function syncPluginProfiles({ pluginHome, profiles = [], defaultProfileId = '', pluginVersion = DEFAULT_PLUGIN_VERSION } = {}) {
  const initRes = initPluginHome({ pluginHome, pluginVersion });
  const homeReal = initRes.path;
  const sanitized = [];
  if (Array.isArray(profiles)) {
    for (const item of profiles) {
      const clean = sanitizeProfileEntry(item);
      if (clean) sanitized.push(clean);
    }
  }
  const defId = typeof defaultProfileId === 'string' ? defaultProfileId.trim().slice(0, 128) : '';
  const doc = {
    schemaVersion: 2,
    defaultProfileId: defId,
    profiles: sanitized,
    updatedAt: new Date().toISOString(),
  };
  const { candidate } = resolveConfinedPluginPath(homeReal, path.join('profiles', 'index.json'), { allowedSubdir: 'profiles' });
  writeFileAtomicStrict(candidate, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  return {
    ok: true,
    path: homeReal,
    profileCount: sanitized.length,
    defaultProfileId: defId,
  };
}

// ---------------------------------------------------------------------------
// VaultProvider Adapters
// ---------------------------------------------------------------------------

function assertLoopbackVaultEndpoint(rawEndpoint) {
  const raw = String(rawEndpoint || '').trim();
  if (!raw || /[\r\n\0\s]/.test(raw)) {
    throw makeError('VAULT_LOOPBACK_REQUIRED', 'Local HTTP Vault endpoint must be a valid loopback URL.');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw makeError('VAULT_LOOPBACK_REQUIRED', `Invalid Local HTTP Vault endpoint URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeError('VAULT_LOOPBACK_REQUIRED', `Local HTTP Vault only allows http/https protocol (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw makeError('VAULT_LOOPBACK_REQUIRED', 'Local HTTP Vault endpoint must not embed credentials.');
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw makeError(
      'VAULT_LOOPBACK_REQUIRED',
      `SECURITY REFUSAL: local-http Vault only allows loopback addresses (127.0.0.1, localhost, [::1]); refused host '${host}'.`,
    );
  }
  return parsed;
}

function getDotPath(obj, dotPath) {
  const parts = String(dotPath || '').split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function loopbackHttpJson(baseUrl, reqPath, { method = 'GET', headers = {}, body = null, timeoutMs = 5000 } = {}) {
  const baseParsed = assertLoopbackVaultEndpoint(baseUrl);
  const cleanPath = String(reqPath || '/');
  if (!cleanPath.startsWith('/') || cleanPath.includes('..') || cleanPath.startsWith('//')) {
    throw makeError('VAULT_INVALID_PATH', `Unsafe local HTTP Vault path: ${cleanPath}`);
  }
  const target = new URL(cleanPath, baseParsed.origin);
  assertLoopbackVaultEndpoint(target.origin);

  const client = target.protocol === 'https:' ? https : http;
  const clampedTimeout = Math.max(500, Math.min(15000, Number(timeoutMs) || 5000));
  const payloadStr = body !== null && body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
  const reqHeaders = { Accept: 'application/json', ...headers };
  if (payloadStr !== null) {
    reqHeaders['Content-Type'] = 'application/json';
    reqHeaders['Content-Length'] = Buffer.byteLength(payloadStr, 'utf8');
  }

  return new Promise((resolve, reject) => {
    const req = client.request(
      target,
      {
        method,
        headers: reqHeaders,
        timeout: clampedTimeout,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) {
          res.resume();
          reject(makeError('VAULT_REDIRECT_FORBIDDEN', `Local HTTP Vault refused HTTP redirect (${status}).`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 512 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          let parseError = false;
          if (text.trim()) {
            try {
              data = JSON.parse(text);
            } catch {
              parseError = true;
            }
          }
          resolve({
            status,
            data,
            parseError,
            rawText: text,
            contentType: String(res.headers?.['content-type'] || ''),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(makeError('VAULT_TIMEOUT', `Local HTTP Vault timed out after ${clampedTimeout}ms.`));
    });
    req.on('error', (err) => {
      reject(makeError(err.code || 'VAULT_NETWORK_ERROR', `Local HTTP Vault request failed: ${err.message}`));
    });
    if (payloadStr !== null) req.write(payloadStr);
    req.end();
  });
}

function createCindyVaultProvider() {
  return {
    scope: DEFAULT_VAULT_SCOPE,
    provider: 'cindy-vault',
    mode: 'host-safe-storage',
    getDescriptor() {
      return {
        scope: DEFAULT_VAULT_SCOPE,
        provider: 'cindy-vault',
        mode: 'host-safe-storage',
        label: 'Cindy Built-in Encrypted Vault',
      };
    },
    async checkHealth() {
      return {
        ok: true,
        scope: DEFAULT_VAULT_SCOPE,
        provider: 'cindy-vault',
        mode: 'host-safe-storage',
        healthy: true,
        detail: 'Cindy Host safeStorage active',
      };
    },
    async status(hostSecrets = null) {
      const keys = emptyKeysMap(false);
      if (hostSecrets && typeof hostSecrets === 'object') {
        for (const k of KNOWN_SECRET_KEYS) {
          if (typeof hostSecrets[k] === 'string' && hostSecrets[k].trim()) keys[k] = true;
          else if (hostSecrets[k] === true) keys[k] = true;
        }
      }
      return {
        ok: true,
        scope: DEFAULT_VAULT_SCOPE,
        provider: 'cindy-vault',
        mode: 'host-safe-storage',
        healthy: true,
        keys,
        detail: 'Cindy Host safeStorage active',
      };
    },
    async getSecret(key, hostSecrets = null) {
      const k = validateSecretKey(key);
      if (hostSecrets && typeof hostSecrets[k] === 'string' && hostSecrets[k].trim()) {
        return hostSecrets[k].trim();
      }
      return null;
    },
    async setSecret() {
      throw makeError('VAULT_HOST_MANAGED', 'cindy-vault is managed by Cindy Host via /secrets.');
    },
    async deleteSecret() {
      throw makeError('VAULT_HOST_MANAGED', 'cindy-vault is managed by Cindy Host via /secrets.');
    },
  };
}

function encryptVaultMap(secretMap, passphrase, { scope = DEFAULT_VAULT_SCOPE } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const pass = String(passphrase || '');
  if (!pass) throw makeError('VAULT_PASSPHRASE_MISSING', 'Passphrase is required for file-encrypted vault.');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(makeScopeAad(cleanScope));
  const plaintext = Buffer.from(JSON.stringify(secretMap), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const isIsolated = cleanScope !== DEFAULT_VAULT_SCOPE;
  return {
    version: isIsolated ? 2 : 1,
    ...(isIsolated ? { scope: cleanScope } : {}),
    cipher: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    keys: Object.keys(secretMap).filter((k) => KNOWN_SECRET_KEYS.includes(k)).sort(),
    updatedAt: new Date().toISOString(),
  };
}

function decryptVaultEnvelope(envelope, passphrase, { scope = DEFAULT_VAULT_SCOPE } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const isIsolated = cleanScope !== DEFAULT_VAULT_SCOPE;
  const pass = String(passphrase || '');
  if (!pass) throw makeError('VAULT_PASSPHRASE_MISSING', 'Passphrase is required to decrypt local vault file.');
  if (!envelope || envelope.cipher !== 'aes-256-gcm') {
    throw makeError('VAULT_CORRUPT', 'Unsupported or corrupt encrypted vault envelope.');
  }
  if (isIsolated) {
    if (envelope.version !== 2 || envelope.scope !== cleanScope) {
      throw makeError(
        'VAULT_SCOPE_MISMATCH',
        `SECURITY REFUSAL: Encrypted vault file scope mismatch (expected '${cleanScope}', got '${envelope.scope || 'v1/default'}').`,
      );
    }
  } else if (envelope.version !== 1 && !(envelope.version === 2 && (!envelope.scope || envelope.scope === DEFAULT_VAULT_SCOPE))) {
    throw makeError('VAULT_CORRUPT', 'Unsupported or corrupt encrypted vault envelope version.');
  }
  const salt = Buffer.from(String(envelope.salt || ''), 'base64');
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  if (salt.length < 16 || iv.length !== 12 || tag.length !== 16) {
    throw makeError('VAULT_CORRUPT', 'Invalid cryptographic parameters in encrypted vault envelope.');
  }
  const key = crypto.scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(makeScopeAad(cleanScope));
  decipher.setAuthTag(tag);
  try {
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Decrypted payload is not an object.');
    }
    return parsed;
  } catch {
    throw makeError(
      'VAULT_DECRYPT_FAILED',
      `Failed to decrypt local encrypted vault for scope '${cleanScope}' (wrong key/passphrase, cross-scope file, or tampered data).`,
    );
  }
}

function createFileEncryptedVaultProvider(homePath, cfg, options = {}) {
  const scope = validateVaultScope(options.scope || cfg?.scope || DEFAULT_VAULT_SCOPE, { allowDefault: true });
  const isDefault = scope === DEFAULT_VAULT_SCOPE;
  const scopeSubdir = path.join('vaults', scope);
  const relFile = String(cfg?.file || path.join(scopeSubdir, 'secrets.enc')).trim();
  const keyFileRel = String(cfg?.keyFile || '').trim();
  // Isolated scopes NEVER silently inherit global CLOUDDIVE_VAULT_PASSPHRASE unless explicitly set in their provider.json.
  const passphraseEnv = isDefault
    ? String(cfg?.passphraseEnv || (keyFileRel ? '' : 'CLOUDDIVE_VAULT_PASSPHRASE')).trim()
    : String(cfg?.passphraseEnv || '').trim();

  const pickAllowedSubdir = (rel) => {
    if (!isDefault) return scopeSubdir;
    const norm = String(rel || '').replace(/\\/g, '/');
    if (norm.startsWith('vault/')) return 'vault';
    return scopeSubdir;
  };

  const resolveVaultFile = () =>
    resolveConfinedPluginPath(homePath, relFile, { allowedSubdir: pickAllowedSubdir(relFile) }).candidate;

  const resolvePassphrase = () => {
    if (typeof options.passphrase === 'string' && options.passphrase.length > 0) {
      return options.passphrase;
    }
    if (passphraseEnv && typeof process.env[passphraseEnv] === 'string' && process.env[passphraseEnv].length > 0) {
      return process.env[passphraseEnv];
    }
    if (keyFileRel) {
      const kf = resolveConfinedPluginPath(homePath, keyFileRel, {
        allowedSubdir: pickAllowedSubdir(keyFileRel),
      }).candidate;
      if (fs.existsSync(kf)) {
        if (!checkPosixMode(kf, 0o600)) {
          throw makeError('VAULT_INSECURE_PERMISSIONS', `Vault keyFile must have 0600 permissions: ${keyFileRel}`);
        }
        const val = fs.readFileSync(kf, 'utf8').trim();
        if (val) return val;
      }
    }
    return '';
  };

  const readEnvelope = () => {
    const target = resolveVaultFile();
    if (!fs.existsSync(target)) return null;
    if (!checkPosixMode(target, 0o600)) {
      throw makeError('VAULT_INSECURE_PERMISSIONS', `Encrypted vault file must have 0600 permissions: ${relFile}`);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw makeError('VAULT_CORRUPT', `Encrypted vault file is not a valid JSON object: ${relFile}`);
      }
      return parsed;
    } catch (err) {
      if (err && err.code) throw err;
      throw makeError('VAULT_CORRUPT', `Corrupt JSON in encrypted vault file: ${relFile}`);
    }
  };

  const readDecryptedMap = () => {
    const env = readEnvelope();
    if (!env) return null;
    const pass = resolvePassphrase();
    return decryptVaultEnvelope(env, pass, { scope });
  };

  const readSecretStrict = (key) => {
    const k = validateSecretKey(key);
    const map = readDecryptedMap();
    if (!map || !Object.prototype.hasOwnProperty.call(map, k)) {
      return { state: 'missing' };
    }
    const raw = map[k];
    if (typeof raw !== 'string') {
      throw makeError('VAULT_INVALID_VALUE', `Stored secret '${k}' in scope '${scope}' is not a string.`);
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw makeError('VAULT_EMPTY_VALUE', `Stored secret '${k}' in scope '${scope}' is empty.`);
    }
    return { state: 'found', value: trimmed };
  };

  const missingKeyDetail = () =>
    passphraseEnv
      ? `Passphrase unavailable (set env ${passphraseEnv})`
      : keyFileRel
        ? `Scope keyFile missing (${keyFileRel})`
        : `No master key configured for scope '${scope}'`;

  return {
    scope,
    provider: 'local-vault',
    mode: 'file-encrypted',
    getDescriptor() {
      return {
        scope,
        provider: 'local-vault',
        mode: 'file-encrypted',
        label: 'Local Encrypted Vault File (AES-256-GCM)',
      };
    },
    async checkHealth() {
      try {
        const target = resolveVaultFile();
        const pass = resolvePassphrase();
        if (!fs.existsSync(target)) {
          return {
            ok: true,
            scope,
            provider: 'local-vault',
            mode: 'file-encrypted',
            healthy: Boolean(pass),
            detail: pass ? `Encrypted vault ready for scope '${scope}' (empty)` : missingKeyDetail(),
          };
        }
        const env = readEnvelope();
        if (!pass) {
          return {
            ok: true,
            scope,
            provider: 'local-vault',
            mode: 'file-encrypted',
            healthy: false,
            detail: missingKeyDetail(),
          };
        }
        decryptVaultEnvelope(env, pass, { scope });
        return {
          ok: true,
          scope,
          provider: 'local-vault',
          mode: 'file-encrypted',
          healthy: true,
          detail: `AES-256-GCM local vault verified (scope: ${scope})`,
        };
      } catch (err) {
        return {
          ok: true,
          scope,
          provider: 'local-vault',
          mode: 'file-encrypted',
          healthy: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async status() {
      const keys = emptyKeysMap(false);
      try {
        const target = resolveVaultFile();
        const pass = resolvePassphrase();
        if (!fs.existsSync(target)) {
          return {
            ok: true,
            scope,
            provider: 'local-vault',
            mode: 'file-encrypted',
            healthy: Boolean(pass),
            keys,
            detail: pass ? `Encrypted vault ready for scope '${scope}' (empty)` : missingKeyDetail(),
          };
        }
        const env = readEnvelope();
        if (pass) {
          const map = decryptVaultEnvelope(env, pass, { scope });
          for (const k of KNOWN_SECRET_KEYS) {
            if (k === 'chat_api_key') {
              keys[k] = Boolean(
                (typeof map[CHAT_KEY_BUNDLE_KEY] === 'string' && map[CHAT_KEY_BUNDLE_KEY].trim().length > 0) ||
                  (typeof map.chat_api_key === 'string' && map.chat_api_key.trim().length > 0),
              );
            } else {
              keys[k] = typeof map[k] === 'string' && map[k].trim().length > 0;
            }
          }
          return {
            ok: true,
            scope,
            provider: 'local-vault',
            mode: 'file-encrypted',
            healthy: true,
            keys,
            detail: `AES-256-GCM local vault verified (scope: ${scope})`,
          };
        }
        const hintKeys = normalizeBooleanKeysMap(env.keys);
        return {
          ok: true,
          scope,
          provider: 'local-vault',
          mode: 'file-encrypted',
          healthy: false,
          keys: hintKeys,
          detail: missingKeyDetail(),
        };
      } catch (err) {
        return {
          ok: true,
          scope,
          provider: 'local-vault',
          mode: 'file-encrypted',
          healthy: false,
          keys,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async readSecretStrict(key) {
      return readSecretStrict(key);
    },
    async getSecret(key) {
      const res = readSecretStrict(key);
      return res.state === 'found' ? res.value : null;
    },
    async getSecrets(keys = []) {
      const validKeys = (Array.isArray(keys) ? keys : []).map((k) => validateSecretKey(k));
      const map = readDecryptedMap() || {};
      const out = {};
      for (const k of validKeys) {
        out[k] = typeof map[k] === 'string' && map[k].trim() ? map[k].trim() : null;
      }
      return out;
    },
    async setSecret(key, value) {
      const k = validateSecretKey(key);
      const val = String(value ?? '').trim();
      if (!val) throw makeError('VAULT_INVALID_VALUE', 'Secret value must be non-empty.');
      const pass = resolvePassphrase();
      if (!pass) throw makeError('VAULT_PASSPHRASE_MISSING', missingKeyDetail());
      const target = resolveVaultFile();
      const map = fs.existsSync(target) ? (readDecryptedMap() || {}) : {};
      map[k] = val;
      const envelope = encryptVaultMap(map, pass, { scope });
      const identity = writeFileAtomicStrict(target, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
      return { ok: true, scope, key: k, identity };
    },
    async setSecrets(entries = {}, { deleteKeys = [] } = {}) {
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
        throw makeError('VAULT_INVALID_VALUE', 'Secret entries must be a plain object.');
      }
      const normalizedEntries = [];
      for (const [rawKey, rawVal] of Object.entries(entries)) {
        const k = validateSecretKey(rawKey);
        const val = String(rawVal ?? '').trim();
        if (!val) throw makeError('VAULT_INVALID_VALUE', `Secret value for '${k}' must be non-empty.`);
        normalizedEntries.push([k, val]);
      }
      const normalizedDeletes = (Array.isArray(deleteKeys) ? deleteKeys : []).map((dk) => validateSecretKey(dk));
      const pass = resolvePassphrase();
      if (!pass) throw makeError('VAULT_PASSPHRASE_MISSING', missingKeyDetail());
      const target = resolveVaultFile();
      const hasExisting = fs.existsSync(target);
      if (!hasExisting && normalizedEntries.length === 0) {
        return { ok: true, scope, keys: [], deletedKeys: normalizedDeletes, identity: null };
      }
      const map = hasExisting ? (readDecryptedMap() || {}) : {};
      for (const dk of normalizedDeletes) delete map[dk];
      for (const [k, val] of normalizedEntries) map[k] = val;
      const envelope = encryptVaultMap(map, pass, { scope });
      const identity = writeFileAtomicStrict(target, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
      return { ok: true, scope, keys: normalizedEntries.map(([k]) => k), deletedKeys: normalizedDeletes, identity };
    },
    async deleteSecret(key) {
      const k = validateSecretKey(key);
      const pass = resolvePassphrase();
      if (!pass) throw makeError('VAULT_PASSPHRASE_MISSING', missingKeyDetail());
      const target = resolveVaultFile();
      if (!fs.existsSync(target)) return { ok: true, scope, key: k, identity: null };
      const map = readDecryptedMap() || {};
      delete map[k];
      const envelope = encryptVaultMap(map, pass, { scope });
      const identity = writeFileAtomicStrict(target, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
      return { ok: true, scope, key: k, identity };
    },
  };
}

function assertLocalHttpBodyNoError(res, action = 'read') {
  if (res.parseError) {
    throw makeError('VAULT_INVALID_RESPONSE', `Local HTTP Vault ${action} returned invalid JSON.`);
  }
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    if (res.data.ok === false) {
      throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault ${action} returned ok:false (${res.data.error || 'unknown error'}).`);
    }
    if (typeof res.data.error === 'string' && res.data.error.trim()) {
      throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault ${action} error: ${res.data.error.trim()}`);
    }
    if (res.data.error && typeof res.data.error === 'object') {
      throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault ${action} returned error payload.`);
    }
    if (Array.isArray(res.data.errors) && res.data.errors.length > 0) {
      throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault ${action} errors: ${String(res.data.errors[0]).slice(0, 160)}`);
    }
  }
}

const EXPLICIT_LOCAL_HTTP_NOT_FOUND_CODES = new Set([
  'not_found',
  'secret_not_found',
  'key_not_found',
]);
const LOCAL_HTTP_FORBIDDEN_404_RE = /permission|denied|forbidden|unauthoriz|invalid\s+route|no\s+route|unsupported\s+path|sealed|invalid\s+token|bad\s+token|auth/i;

function hasNonEmptyContradictorySecretValue(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  return true;
}

function hasContradictorySecretValue(data, valueJsonPath = 'data.data.value') {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const pathVal = valueJsonPath ? getDotPath(data, valueJsonPath) : undefined;
  const topVal = Object.prototype.hasOwnProperty.call(data, 'value') ? data.value : undefined;
  return hasNonEmptyContradictorySecretValue(pathVal) || hasNonEmptyContradictorySecretValue(topVal);
}

function assertNoContradictoryNotFoundValue(data, valueJsonPath = 'data.data.value', { isHttp404 = false } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const isEmptyErrors = Array.isArray(data.errors) && data.errors.length === 0;
  const isNullData = Object.prototype.hasOwnProperty.call(data, 'data') && data.data === null;
  const isNotFoundErrStr =
    typeof data.error === 'string' && EXPLICIT_LOCAL_HTTP_NOT_FOUND_CODES.has(data.error.trim().toLowerCase());
  const isNotFoundCodeStr =
    typeof data.code === 'string' && EXPLICIT_LOCAL_HTTP_NOT_FOUND_CODES.has(data.code.trim().toLowerCase());
  const claimsMissing = isHttp404 || data.found === false || isEmptyErrors || isNullData || isNotFoundErrStr || isNotFoundCodeStr;
  if (!claimsMissing) return;
  if (hasContradictorySecretValue(data, valueJsonPath)) {
    throw makeError(
      'VAULT_CORRUPT_SECRET',
      `Local HTTP Vault returned contradictory missing/empty payload with non-empty secret value at '${valueJsonPath}' or top-level 'value'.`,
    );
  }
}

function isExplicitLocalHttpNotFound(res, valueJsonPath = 'data.data.value') {
  if (!res || res.status !== 404) return false;
  const raw = typeof res.rawText === 'string' ? res.rawText.trim() : '';
  const ct = String(res.contentType || '').toLowerCase();
  if (!raw) {
    // Reject protocol-less empty 404 bodies (even non-HTML); require an explicit JSON missing protocol!
    return false;
  }
  if (ct.includes('text/html') || /^</.test(raw)) return false;
  if (res.parseError) return false;
  const d = res.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;

  // Reject any error/permission/route/auth diagnostic or contradictory value payloads even on HTTP 404!
  if (d.found === true) return false;
  if (hasContradictorySecretValue(d, valueJsonPath)) return false;
  if (Array.isArray(d.errors) && d.errors.length > 0) return false;
  if (typeof d.message === 'string' && LOCAL_HTTP_FORBIDDEN_404_RE.test(d.message)) return false;
  if (typeof d.detail === 'string' && LOCAL_HTTP_FORBIDDEN_404_RE.test(d.detail)) return false;

  let explicitErrorCodeMatch = false;
  if (typeof d.error === 'string' && d.error.trim()) {
    const errNorm = d.error.trim().toLowerCase();
    if (!EXPLICIT_LOCAL_HTTP_NOT_FOUND_CODES.has(errNorm)) return false;
    explicitErrorCodeMatch = true;
  } else if (d.error && typeof d.error === 'object') {
    const codeNorm = typeof d.error.code === 'string' ? d.error.code.trim().toLowerCase() : '';
    const msgStr = typeof d.error.message === 'string' ? d.error.message : '';
    if (!EXPLICIT_LOCAL_HTTP_NOT_FOUND_CODES.has(codeNorm) || LOCAL_HTTP_FORBIDDEN_404_RE.test(msgStr)) {
      return false;
    }
    explicitErrorCodeMatch = true;
  }
  if (typeof d.code === 'string' && d.code.trim()) {
    const cNorm = d.code.trim().toLowerCase();
    if (!EXPLICIT_LOCAL_HTTP_NOT_FOUND_CODES.has(cNorm)) return false;
    explicitErrorCodeMatch = true;
  } else if (typeof d.code === 'number' && d.code !== 404) {
    return false;
  }

  // Require positive explicit missing protocol: { errors: [] }, { data: null }, { found: false }, or explicit not_found code
  return Boolean(
    (Array.isArray(d.errors) && d.errors.length === 0) ||
      d.found === false ||
      (Object.prototype.hasOwnProperty.call(d, 'data') && d.data === null) ||
      explicitErrorCodeMatch,
  );
}

function createLocalHttpVaultProvider(cfg, { scope = DEFAULT_VAULT_SCOPE } = {}) {
  const cleanScope = validateVaultScope(scope || cfg?.scope || DEFAULT_VAULT_SCOPE, { allowDefault: true });
  const endpointRaw = String(cfg?.endpoint || '').trim();
  const healthPath = String(cfg?.healthPath || '/v1/sys/health').trim();
  const statusPath = String(cfg?.statusPath || '').trim();
  const defaultTemplate =
    cleanScope === DEFAULT_VAULT_SCOPE
      ? '/v1/secret/data/clouddive/{key}'
      : `/v1/secret/data/clouddive/${cleanScope}/{key}`;
  const secretPathTemplate = String(cfg?.secretPathTemplate || defaultTemplate).trim();
  const valueJsonPath = String(cfg?.valueJsonPath || 'data.data.value').trim();
  const tokenEnv = String(cfg?.tokenEnv || 'CLOUDDIVE_LOCAL_VAULT_TOKEN').trim();
  const tokenHeader = String(cfg?.tokenHeader || 'X-Vault-Token').trim();
  const timeoutMs = Math.max(500, Math.min(15000, Number(cfg?.timeoutMs) || 5000));

  const buildHeaders = () => {
    const h = {};
    const tok = tokenEnv ? String(process.env[tokenEnv] || '').trim() : '';
    if (tok && tokenHeader && !/[\r\n]/.test(tokenHeader)) {
      h[tokenHeader] = tok;
    }
    return h;
  };

  const resolveKeyPath = (key) => {
    const k = validateSecretKey(key);
    if (!secretPathTemplate.includes('{key}')) {
      throw makeError('VAULT_INVALID_CONFIG', 'secretPathTemplate must include {key}.');
    }
    return secretPathTemplate.replace('{key}', encodeURIComponent(k));
  };

  // NOTE: `local-http` requires single-key atomic whole-value replacement for `chat_api_key_bundle`.
  const readSecretStrict = async (key) => {
    assertLoopbackVaultEndpoint(endpointRaw);
    const reqPath = resolveKeyPath(key);
    const res = await loopbackHttpJson(endpointRaw, reqPath, {
      method: 'GET',
      headers: buildHeaders(),
      timeoutMs,
    });
    if (res.status === 404) {
      assertNoContradictoryNotFoundValue(res.data, valueJsonPath, { isHttp404: true });
      if (isExplicitLocalHttpNotFound(res, valueJsonPath)) return { state: 'missing' };
      throw makeError(
        'VAULT_HTTP_ERROR',
        `Local HTTP Vault returned non-missing HTTP 404 response (HTML, permission/route error, or unrecognized 404 payload).`,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault returned HTTP ${res.status}.`);
    }
    assertLocalHttpBodyNoError(res, 'read');
    if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      throw makeError('VAULT_INVALID_RESPONSE', 'Local HTTP Vault returned empty or non-object JSON payload.');
    }
    assertNoContradictoryNotFoundValue(res.data, valueJsonPath);
    const primaryVal = getDotPath(res.data, valueJsonPath);
    const val = primaryVal !== undefined ? primaryVal : getDotPath(res.data, 'value');
    if (val === undefined || val === null) {
      throw makeError('VAULT_INVALID_RESPONSE', `Local HTTP Vault response missing secret value at '${valueJsonPath}'.`);
    }
    if (typeof val !== 'string') {
      throw makeError('VAULT_INVALID_VALUE', 'Local HTTP Vault returned non-string secret value.');
    }
    const trimmed = val.trim();
    if (!trimmed) {
      throw makeError('VAULT_EMPTY_VALUE', 'Local HTTP Vault returned empty string secret value.');
    }
    return { state: 'found', value: trimmed };
  };

  return {
    scope: cleanScope,
    provider: 'local-vault',
    mode: 'local-http',
    getDescriptor() {
      return { scope: cleanScope, provider: 'local-vault', mode: 'local-http', label: 'Local Loopback HTTP Vault' };
    },
    async checkHealth() {
      try {
        const parsed = assertLoopbackVaultEndpoint(endpointRaw);
        const res = await loopbackHttpJson(parsed.origin, healthPath, {
          method: 'GET',
          headers: buildHeaders(),
          timeoutMs,
        });
        const ok = res.status >= 200 && res.status < 300;
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'local-http',
          healthy: ok,
          detail: ok ? `Loopback Vault reachable (${parsed.host})` : `Loopback Vault health returned HTTP ${res.status}`,
        };
      } catch (err) {
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'local-http',
          healthy: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async status() {
      const keys = emptyKeysMap(false);
      const health = await this.checkHealth();
      if (!health.healthy) {
        return { ...health, keys };
      }
      try {
        if (statusPath) {
          const parsed = assertLoopbackVaultEndpoint(endpointRaw);
          const res = await loopbackHttpJson(parsed.origin, statusPath, {
            method: 'GET',
            headers: buildHeaders(),
            timeoutMs,
          });
          if (res.status >= 200 && res.status < 300) {
            return {
              ...health,
              keys: normalizeBooleanKeysMap(res.data?.keys || res.data),
            };
          }
        }
        for (const k of KNOWN_SECRET_KEYS) {
          try {
            if (k === 'chat_api_key') {
              const bRes = await readSecretStrict(CHAT_KEY_BUNDLE_KEY).catch(() => ({ state: 'missing' }));
              if (bRes.state === 'found') {
                keys[k] = true;
              } else {
                const lRes = await readSecretStrict('chat_api_key');
                keys[k] = lRes.state === 'found';
              }
            } else {
              const r = await readSecretStrict(k);
              keys[k] = r.state === 'found';
            }
          } catch {
            keys[k] = false;
          }
        }
        return { ...health, keys };
      } catch (err) {
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'local-http',
          healthy: false,
          keys,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async readSecretStrict(key) {
      return readSecretStrict(key);
    },
    async getSecret(key) {
      const r = await readSecretStrict(key);
      return r.state === 'found' ? r.value : null;
    },
    async setSecret(key, value) {
      assertLoopbackVaultEndpoint(endpointRaw);
      const val = String(value ?? '').trim();
      if (!val) throw makeError('VAULT_INVALID_VALUE', 'Secret value must be non-empty.');
      const reqPath = resolveKeyPath(key);
      const writeBody = cfg?.writeFormat === 'flat' ? { value: val } : { data: { value: val } };
      const res = await loopbackHttpJson(endpointRaw, reqPath, {
        method: String(cfg?.writeMethod || 'POST').toUpperCase() === 'PUT' ? 'PUT' : 'POST',
        headers: buildHeaders(),
        body: writeBody,
        timeoutMs,
      });
      if (res.status < 200 || res.status >= 300) {
        throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault write failed (HTTP ${res.status}).`);
      }
      assertLocalHttpBodyNoError(res, 'write');
      return { ok: true, scope: cleanScope, key: validateSecretKey(key) };
    },
    async deleteSecret(key) {
      assertLoopbackVaultEndpoint(endpointRaw);
      const reqPath = resolveKeyPath(key);
      const res = await loopbackHttpJson(endpointRaw, reqPath, {
        method: 'DELETE',
        headers: buildHeaders(),
        timeoutMs,
      });
      if (res.status === 404) {
        assertNoContradictoryNotFoundValue(res.data, valueJsonPath, { isHttp404: true });
        if (!isExplicitLocalHttpNotFound(res, valueJsonPath)) {
          throw makeError(
            'VAULT_HTTP_ERROR',
            'Local HTTP Vault delete returned non-missing HTTP 404 response (HTML, permission/route error, or unrecognized 404 payload).',
          );
        }
        return { ok: true, scope: cleanScope, key: validateSecretKey(key) };
      }
      if (res.status < 200 || res.status >= 300) {
        throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault delete failed (HTTP ${res.status}).`);
      }
      assertLocalHttpBodyNoError(res, 'delete');
      return { ok: true, scope: cleanScope, key: validateSecretKey(key) };
    },
  };
}

function createExecBridgeVaultProvider(homePath, cfg, { scope = DEFAULT_VAULT_SCOPE } = {}) {
  const cleanScope = validateVaultScope(scope || cfg?.scope || DEFAULT_VAULT_SCOPE, { allowDefault: true });
  const enabled = cfg?.enabled === true;
  const cmdRaw = String(cfg?.command || '').trim();
  const allowedList = Array.isArray(cfg?.allowedCommands)
    ? cfg.allowedCommands.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const timeoutMs = Math.max(500, Math.min(15000, Number(cfg?.timeoutMs) || 5000));

  const resolveAllowedExec = () => {
    if (!enabled) {
      throw makeError('VAULT_EXEC_DISABLED', 'exec-bridge Vault adapter is disabled by default; explicitly set enabled: true.');
    }
    if (!cmdRaw || !path.isAbsolute(cmdRaw) || /[\r\n\0]/.test(cmdRaw)) {
      throw makeError('VAULT_EXEC_INVALID', 'exec-bridge command must be a clean absolute path.');
    }
    if (allowedList.length === 0) {
      throw makeError('VAULT_EXEC_NOT_ALLOWED', 'exec-bridge requires a non-empty allowedCommands allowlist.');
    }
    const baseName = path.basename(cmdRaw).toLowerCase();
    if (FORBIDDEN_EXEC_BASENAMES.has(baseName)) {
      throw makeError('VAULT_EXEC_FORBIDDEN', `Direct shell executable is forbidden in exec-bridge: ${baseName}`);
    }
    if (!fs.existsSync(cmdRaw)) {
      throw makeError('VAULT_EXEC_NOT_FOUND', `exec-bridge command not found: ${cmdRaw}`);
    }
    const realCmd = fs.realpathSync(cmdRaw);
    const stat = fs.statSync(realCmd);
    if (!stat.isFile()) {
      throw makeError('VAULT_EXEC_INVALID', 'exec-bridge command must be a regular file.');
    }
    const allowedReals = new Set();
    for (const item of allowedList) {
      if (path.isAbsolute(item) && fs.existsSync(item)) {
        try {
          allowedReals.add(fs.realpathSync(item));
        } catch {}
      }
    }
    if (!allowedReals.has(realCmd)) {
      throw makeError('VAULT_EXEC_NOT_ALLOWED', 'exec-bridge command is not in allowedCommands.');
    }
    try {
      fs.accessSync(realCmd, fs.constants.X_OK);
    } catch {
      throw makeError('VAULT_EXEC_NOT_EXECUTABLE', 'exec-bridge command is not executable.');
    }
    return realCmd;
  };

  const invokeBridge = (payload) => {
    const realCmd = resolveAllowedExec();
    const res = spawnSync(realCmd, [], {
      shell: false,
      input: JSON.stringify({ scope: cleanScope, ...payload }),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
        HOME: process.env.HOME || os.homedir(),
        CLOUDDIVE_PLUGIN_HOME: resolvePluginHomePath(homePath),
        CLOUDDIVE_VAULT_SCOPE: cleanScope,
      },
    });
    if (res.error) {
      throw makeError('VAULT_EXEC_ERROR', `exec-bridge error: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw makeError('VAULT_EXEC_ERROR', `exec-bridge exited with code ${res.status}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(String(res.stdout || '').trim());
    } catch {
      throw makeError('VAULT_EXEC_INVALID_JSON', 'exec-bridge did not return valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw makeError('VAULT_EXEC_INVALID_JSON', 'exec-bridge response must be a JSON object.');
    }
    return parsed;
  };

  // NOTE: `exec-bridge` requires single-key atomic whole-value replacement for `chat_api_key_bundle`.
  const readSecretStrict = (key) => {
    const k = validateSecretKey(key);
    const res = invokeBridge({ op: 'get', key: k });
    if (res.ok !== true) {
      throw makeError('VAULT_EXEC_ERROR', typeof res.error === 'string' && res.error ? res.error : `exec-bridge get('${k}') returned ok:false.`);
    }
    if (res.found === false || (Array.isArray(res.errors) && res.errors.length === 0)) {
      if (hasContradictorySecretValue(res, cfg?.valueJsonPath || 'data.data.value')) {
        throw makeError(
          'VAULT_CORRUPT_SECRET',
          `exec-bridge get('${k}') returned contradictory missing/empty payload with non-empty value.`,
        );
      }
      if (res.found === false) return { state: 'missing' };
    }
    if (res.found === true && (res.value === null || res.value === undefined)) {
      throw makeError(
        'VAULT_CORRUPT_SECRET',
        `exec-bridge get('${k}') returned contradictory payload (found: true with null/missing value).`,
      );
    }
    if (res.value === null || res.value === undefined) {
      if (hasContradictorySecretValue(res, cfg?.valueJsonPath || 'data.data.value')) {
        throw makeError(
          'VAULT_CORRUPT_SECRET',
          `exec-bridge get('${k}') returned contradictory null top-level value with non-empty valueJsonPath.`,
        );
      }
      if (res.found === undefined) return { state: 'missing' };
      throw makeError(
        'VAULT_CORRUPT_SECRET',
        `exec-bridge get('${k}') returned null/missing value with found=${String(res.found)}.`,
      );
    }
    if (typeof res.value !== 'string') {
      throw makeError('VAULT_INVALID_VALUE', `exec-bridge get('${k}') returned non-string value.`);
    }
    const trimmed = res.value.trim();
    if (!trimmed) {
      throw makeError('VAULT_EMPTY_VALUE', `exec-bridge get('${k}') returned empty string value.`);
    }
    return { state: 'found', value: trimmed };
  };

  return {
    scope: cleanScope,
    provider: 'local-vault',
    mode: 'exec-bridge',
    getDescriptor() {
      return { scope: cleanScope, provider: 'local-vault', mode: 'exec-bridge', label: 'Local Exec-Bridge Vault Adapter' };
    },
    async checkHealth() {
      if (!enabled) {
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'exec-bridge',
          healthy: false,
          detail: 'exec-bridge disabled by default (set enabled: true to activate)',
        };
      }
      try {
        const res = invokeBridge({ op: 'health' });
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'exec-bridge',
          healthy: Boolean(res.ok && res.healthy !== false),
          detail: typeof res.detail === 'string' ? res.detail.slice(0, 160) : 'exec-bridge healthy',
        };
      } catch (err) {
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'exec-bridge',
          healthy: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async status() {
      const keys = emptyKeysMap(false);
      if (!enabled) {
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'exec-bridge',
          healthy: false,
          keys,
          detail: 'exec-bridge disabled by default',
        };
      }
      try {
        const res = invokeBridge({ op: 'status', keys: KNOWN_SECRET_KEYS });
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'exec-bridge',
          healthy: Boolean(res.ok && res.healthy !== false),
          keys: normalizeBooleanKeysMap(res.keys),
          detail: typeof res.detail === 'string' ? res.detail.slice(0, 160) : 'exec-bridge ready',
        };
      } catch (err) {
        return {
          ok: true,
          scope: cleanScope,
          provider: 'local-vault',
          mode: 'exec-bridge',
          healthy: false,
          keys,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async readSecretStrict(key) {
      return readSecretStrict(key);
    },
    async getSecret(key) {
      const r = readSecretStrict(key);
      return r.state === 'found' ? r.value : null;
    },
    async setSecret(key, value) {
      const k = validateSecretKey(key);
      const val = String(value ?? '').trim();
      if (!val) throw makeError('VAULT_INVALID_VALUE', 'Secret value must be non-empty.');
      const res = invokeBridge({ op: 'set', key: k, value: val });
      if (res.ok !== true) {
        throw makeError('VAULT_EXEC_ERROR', typeof res.error === 'string' && res.error ? res.error : 'exec-bridge failed to store secret.');
      }
      return { ok: true, scope: cleanScope, key: k };
    },
    async deleteSecret(key) {
      const k = validateSecretKey(key);
      const res = invokeBridge({ op: 'delete', key: k });
      if (res.ok !== true) {
        throw makeError('VAULT_EXEC_ERROR', typeof res.error === 'string' && res.error ? res.error : 'exec-bridge failed to delete secret.');
      }
      return { ok: true, scope: cleanScope, key: k };
    },
  };
}

// ---------------------------------------------------------------------------
// Multi-Scope Descriptor Resolution & Lifecycle
// ---------------------------------------------------------------------------

function loadProviderDescriptor(pluginHomePath, scope = DEFAULT_VAULT_SCOPE) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const homePath = resolvePluginHomePath(pluginHomePath);

  if (cleanScope === DEFAULT_VAULT_SCOPE) {
    if (!fs.existsSync(homePath)) {
      return {
        schemaVersion: VAULT_SCHEMA_VERSION,
        scope: DEFAULT_VAULT_SCOPE,
        provider: DEFAULT_VAULT_PROVIDER,
        mode: 'host-safe-storage',
      };
    }
    // v2 default scope path first, then seamless fallback to legacy v1 vault/provider.json
    const v2Sub = path.join('vaults', DEFAULT_VAULT_SCOPE);
    const v2Rel = path.join(v2Sub, 'provider.json');
    let doc = readJsonConfined(homePath, v2Rel, { allowedSubdir: v2Sub });
    if (!doc) {
      doc = readJsonConfined(homePath, path.join('vault', 'provider.json'), { allowedSubdir: 'vault' });
    }
    if (!doc || typeof doc !== 'object') {
      return {
        schemaVersion: VAULT_SCHEMA_VERSION,
        scope: DEFAULT_VAULT_SCOPE,
        provider: DEFAULT_VAULT_PROVIDER,
        mode: 'host-safe-storage',
      };
    }
    const provider = String(doc.provider || DEFAULT_VAULT_PROVIDER).trim();
    if (provider !== 'cindy-vault' && provider !== 'local-vault') {
      throw makeError('VAULT_INVALID_PROVIDER', `Unsupported vault provider '${provider}'.`);
    }
    return { ...doc, scope: DEFAULT_VAULT_SCOPE, provider };
  }

  // Isolated scope — STRICT FAIL-CLOSED: never fall back to default or cindy-vault!
  if (!fs.existsSync(homePath)) {
    throw makeError('VAULT_SCOPE_NOT_FOUND', `Isolated vault scope '${cleanScope}' not found (plugin home uninitialized).`);
  }
  const isoSub = path.join('vaults', cleanScope);
  const isoRel = path.join(isoSub, 'provider.json');
  const doc = readJsonConfined(homePath, isoRel, { allowedSubdir: isoSub });
  if (!doc || typeof doc !== 'object') {
    throw makeError(
      'VAULT_SCOPE_NOT_FOUND',
      `Isolated vault scope '${cleanScope}' does not exist under vaults/${cleanScope}/. Refusing to fall back to global default vault.`,
    );
  }
  const provider = String(doc.provider || '').trim();
  if (provider === 'cindy-vault') {
    throw makeError(
      'VAULT_ISOLATED_NO_HOST_FALLBACK',
      `Isolated vault scope '${cleanScope}' cannot use global cindy-vault.`,
    );
  }
  if (provider !== 'local-vault') {
    throw makeError('VAULT_INVALID_PROVIDER', `Unsupported isolated vault provider '${provider}' for scope '${cleanScope}'.`);
  }
  return { ...doc, scope: cleanScope, provider: 'local-vault' };
}

function createVaultProvider({ pluginHome, scope = DEFAULT_VAULT_SCOPE, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const homePath = resolvePluginHomePath(pluginHome);
  const cfg = loadProviderDescriptor(homePath, cleanScope);
  if (cfg.provider === 'cindy-vault') {
    if (cleanScope !== DEFAULT_VAULT_SCOPE) {
      throw makeError(
        'VAULT_ISOLATED_NO_HOST_FALLBACK',
        `Isolated vault scope '${cleanScope}' cannot delegate to global cindy-vault.`,
      );
    }
    return createCindyVaultProvider();
  }
  const mode = String(cfg.mode || 'file-encrypted').trim();
  if (mode === 'file-encrypted') {
    return createFileEncryptedVaultProvider(homePath, cfg, { scope: cleanScope, passphrase });
  }
  if (mode === 'local-http') {
    return createLocalHttpVaultProvider(cfg, { scope: cleanScope });
  }
  if (mode === 'exec-bridge') {
    return createExecBridgeVaultProvider(homePath, cfg, { scope: cleanScope });
  }
  throw makeError('VAULT_INVALID_MODE', `Unsupported local-vault mode '${mode}' for scope '${cleanScope}'.`);
}

function redactVaultSummary(raw, scopeFallback = DEFAULT_VAULT_SCOPE) {
  const scope = String(raw?.scope || scopeFallback || DEFAULT_VAULT_SCOPE);
  return {
    ok: Boolean(raw?.ok),
    scope,
    isDefault: scope === DEFAULT_VAULT_SCOPE,
    provider: String(raw?.provider || DEFAULT_VAULT_PROVIDER),
    mode: String(raw?.mode || 'host-safe-storage'),
    healthy: Boolean(raw?.healthy),
    keys: normalizeBooleanKeysMap(raw?.keys),
    ...(typeof raw?.detail === 'string' && raw.detail ? { detail: raw.detail.slice(0, 200) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Cross-Worker Scope Locks, Active-Actor Init Leases & Exact (dev, ino) Helpers
// ---------------------------------------------------------------------------

function sleepSyncMs(ms) {
  const clamped = Math.max(1, Math.min(200, Number(ms) || 10));
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, clamped);
}

function isValidPositivePid(pid) {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;
}

function isPidDead(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true;
  if (n === process.pid) return false;
  try {
    process.kill(n, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

function isPidAlive(pid) {
  if (!isValidPositivePid(pid)) return false;
  return !isPidDead(pid);
}

function resolveLocksDir(homeReal) {
  const { candidate } = resolveConfinedPluginPath(homeReal, LOCKS_SUBDIR, { allowedSubdir: 'vaults' });
  ensureDirStrict(path.join(homeReal, 'vaults'), 0o700);
  ensureDirStrict(candidate, 0o700);
  return candidate;
}

// POSIX Node.js boundary note:
// Standard Node.js `fs` does not expose `unlinkat` or `renameat2` directory-fd primitives,
// so an uncooperative external process outside the cross-Worker scope lock racing between
// `lstatSync` and `renameSync`/`unlinkSync` cannot be prevented atomically in pure JS.
// Within the cross-Worker scope lock (`vaults/.locks/<scope>.lock`), this implementation
// strictly verifies exact `(dev, ino)` identity before and after staging, never uses in-place
// `O_TRUNC` on provider metadata, cleans up half-written temp/lock/lease files by `(dev, ino)`,
// and refuses destructive operations whenever any identity mismatch is detected.

function writeAllSync(fd, content, { _testHooks = null, context = null } = {}) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  if (typeof _testHooks?.writeSync === 'function') {
    const written = _testHooks.writeSync(fd, buf, context);
    if (written !== buf.length) {
      throw makeError('VAULT_SHORT_WRITE', `Short write detected (wrote ${written} of ${buf.length} bytes).`);
    }
    return written;
  }
  let offset = 0;
  while (offset < buf.length) {
    const n = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (!Number.isInteger(n) || n <= 0) {
      throw makeError('VAULT_SHORT_WRITE', `Short write detected at offset ${offset}/${buf.length}.`);
    }
    offset += n;
  }
  if (offset !== buf.length) {
    throw makeError('VAULT_SHORT_WRITE', `Incomplete write (${offset}/${buf.length} bytes).`);
  }
  return offset;
}

function unlinkCheckedByIdentity(filePath, dev, ino) {
  try {
    const cur = fs.lstatSync(filePath);
    if (!cur.isSymbolicLink() && Number(cur.dev) === Number(dev) && Number(cur.ino) === Number(ino)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {}
  return false;
}

function acquireScopeLockSync({ homeReal, scope, opId = '', waitMs = 1500, _testHooks = null } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  resolveLocksDir(homeReal);
  const lockRel = path.join(LOCKS_SUBDIR, `${cleanScope}.lock`);
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });
  const myOpId = String(opId || crypto.randomUUID());
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);

  while (true) {
    let fd = -1;
    let st = null;
    try {
      fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      st = fs.fstatSync(fd);
      const payload = `${JSON.stringify({ scope: cleanScope, pid: process.pid, opId: myOpId, ts: Date.now() })}\n`;
      writeAllSync(fd, payload, { _testHooks: _testHooks?.lockWrite || _testHooks, context: { lockPath, scope: cleanScope } });
      fsyncStrict(fd, { _testHooks: _testHooks?.lockWrite || _testHooks, context: { lockPath, scope: cleanScope } });
      if (process.platform !== 'win32') {
        try { fs.fchmodSync(fd, 0o600); } catch {}
      }
      fs.closeSync(fd);
      fd = -1;
      const lockDev = Number(st.dev);
      const lockIno = Number(st.ino);
      return {
        lockPath,
        dev: lockDev,
        ino: lockIno,
        opId: myOpId,
        release() {
          unlinkCheckedByIdentity(lockPath, lockDev, lockIno);
        },
      };
    } catch (err) {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
      if (st) {
        // Write/short-write failed AFTER creating the wx lock file: immediately clean up our exact (dev, ino)
        // so we NEVER leave a 0-byte empty lock file causing permanent VAULT_SCOPE_BUSY!
        unlinkCheckedByIdentity(lockPath, st.dev, st.ino);
      }
      if (!err || err.code !== 'EEXIST') throw err;
      // Check if lock holder PID is confirmed dead (ESRCH ONLY — never steal from a live process!)
      let reclaimed = false;
      try {
        const lst = fs.lstatSync(lockPath);
        if (!lst.isSymbolicLink() && lst.isFile()) {
          const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (existing && Number.isInteger(existing.pid) && existing.pid !== process.pid && isPidDead(existing.pid)) {
            const verifySt = fs.lstatSync(lockPath);
            if (!verifySt.isSymbolicLink() && verifySt.dev === lst.dev && verifySt.ino === lst.ino) {
              fs.unlinkSync(lockPath);
              reclaimed = true;
            }
          }
        }
      } catch {}
      if (reclaimed) continue;
      if (Date.now() >= deadline) {
        throw makeError(
          'VAULT_SCOPE_BUSY',
          `Vault scope '${cleanScope}' is currently locked by another active operation; retry shortly.`,
        );
      }
      sleepSyncMs(25);
    }
  }
}

async function withVaultScopeLock({ pluginHome, scope, opId = '', waitMs = 1500, ensureHome = true, _testHooks = null } = {}, fn) {
  const homePath = resolvePluginHomePath(pluginHome);
  let homeReal;
  if (ensureHome || !fs.existsSync(homePath)) {
    homeReal = initPluginHome({ pluginHome: homePath, pluginVersion: DEFAULT_PLUGIN_VERSION }).path;
  } else {
    homeReal = fs.realpathSync(homePath);
  }
  const handle = acquireScopeLockSync({ homeReal, scope, opId, waitMs, _testHooks });
  try {
    return await fn({ homeReal, lockHandle: handle });
  } finally {
    handle.release();
  }
}

const KV_CANCEL_SUBDIR = path.join(LOCKS_SUBDIR, '_kv_cancel');
const KV_LOCK_MAX_ACQUIRE_MS = 15000;
const KV_CANCEL_CLOCK_SKEW_SAFETY_MS = 5000;

function resolveKvCancelDir(homeReal) {
  resolveLocksDir(homeReal);
  const { candidate } = resolveConfinedPluginPath(homeReal, KV_CANCEL_SUBDIR, { allowedSubdir: LOCKS_SUBDIR });
  ensureDirStrict(candidate, 0o700);
  return candidate;
}

function getKvCancelFilePath(homeReal, lockId) {
  const cleanLockId = String(lockId || '').trim();
  if (!cleanLockId) {
    throw makeError('INVALID_ARGUMENT', 'lockId must be a non-empty string.');
  }
  const safePrefix = cleanLockId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'lock';
  const digest = crypto.createHash('sha256').update(cleanLockId).digest('hex').slice(0, 16);
  const rel = path.join(KV_CANCEL_SUBDIR, `${safePrefix}-${digest}.json`);
  return resolveConfinedPluginPath(homeReal, rel, { allowedSubdir: LOCKS_SUBDIR }).candidate;
}

function isKvLockCancelledOnDisk(homeReal, lockId) {
  const cleanLockId = String(lockId || '').trim();
  if (!cleanLockId) return false;
  const cancelPath = getKvCancelFilePath(homeReal, cleanLockId);
  let lst;
  try {
    lst = fs.lstatSync(cancelPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink KV cancel file: ${cancelPath}`);
  }
  if (!lst.isFile()) return false;
  try {
    const doc = JSON.parse(fs.readFileSync(cancelPath, 'utf8'));
    return Boolean(doc && doc.lockId === cleanLockId);
  } catch {
    // Fail-closed: corrupt cancel marker for this exact lockId is treated as cancelled
    return true;
  }
}

function pruneExpiredKvCancelFiles(pluginHomeOrReal, { now = Date.now() } = {}) {
  const homePath = resolvePluginHomePath(pluginHomeOrReal);
  if (!fs.existsSync(homePath)) return { ok: true, pruned: 0 };
  const homeReal = fs.realpathSync(homePath);
  const { candidate: cancelDir } = resolveConfinedPluginPath(homeReal, KV_CANCEL_SUBDIR, { allowedSubdir: LOCKS_SUBDIR });
  if (!fs.existsSync(cancelDir)) return { ok: true, pruned: 0 };
  const dirLst = fs.lstatSync(cancelDir);
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return { ok: true, pruned: 0 };
  let pruned = 0;
  for (const name of fs.readdirSync(cancelDir)) {
    if (!name.endsWith('.json')) continue;
    const fp = path.join(cancelDir, name);
    let lst;
    try {
      lst = fs.lstatSync(fp);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
      // Only lazily prune files strictly past notAfter + clockSkewSafetyMs!
      if (doc && typeof doc.expiresAt === 'number' && Number.isSafeInteger(doc.expiresAt) && doc.expiresAt < now) {
        unlinkCheckedByIdentity(fp, lst.dev, lst.ino);
        pruned += 1;
      }
    } catch {}
  }
  return { ok: true, pruned };
}

function writeKvCancelFileAtomic(homeReal, lockId, notAfter, { clockSkewSafetyMs = KV_CANCEL_CLOCK_SKEW_SAFETY_MS } = {}) {
  resolveKvCancelDir(homeReal);
  const cancelPath = getKvCancelFilePath(homeReal, lockId);
  const skewMs =
    typeof clockSkewSafetyMs === 'number' && Number.isSafeInteger(clockSkewSafetyMs) && clockSkewSafetyMs >= 0
      ? clockSkewSafetyMs
      : KV_CANCEL_CLOCK_SKEW_SAFETY_MS;
  const expiresAt = notAfter + skewMs;
  const doc = {
    lockId,
    notAfter,
    clockSkewSafetyMs: skewMs,
    expiresAt,
    cancelledAt: Date.now(),
    pid: process.pid,
  };
  writeFileAtomicStrict(cancelPath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  try {
    pruneExpiredKvCancelFiles(homeReal);
  } catch {}
  return { cancelPath, expiresAt };
}

function atomicUpdateKvLockFile(lockPath, { lockId, dev = undefined, ino = undefined, _testHooks = null } = {}, mutateFn) {
  let cur1;
  try {
    cur1 = fs.lstatSync(lockPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw makeError('KV_LOCK_MISSING', `KV lock file missing during atomic update: ${path.basename(lockPath)}`);
    }
    throw err;
  }
  if (cur1.isSymbolicLink()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink KV lock file: ${lockPath}`);
  }
  if (!cur1.isFile()) {
    throw makeError('KV_LOCK_INVALID', `KV lock path is not a regular file: ${path.basename(lockPath)}`);
  }
  if (dev !== undefined && ino !== undefined) {
    if (Number(cur1.dev) !== Number(dev) || Number(cur1.ino) !== Number(ino)) {
      throw makeError('KV_LOCK_IDENTITY_MISMATCH', 'KV lock file identity (dev/ino) changed before update.');
    }
  }
  let existing;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    throw makeError('KV_LOCK_CORRUPT', 'KV lock file JSON is corrupt.');
  }
  if (!existing || existing.lockId !== lockId) {
    throw makeError('KV_LOCK_MISMATCH', `KV lockId mismatch (expected '${lockId}', got '${existing?.lockId || ''}').`);
  }
  if (existing.pid !== process.pid) {
    throw makeError('KV_LOCK_PID_MISMATCH', `KV lock pid mismatch (expected ${process.pid}, got ${existing.pid}).`);
  }
  const nextDoc = mutateFn(existing);
  const parent = path.dirname(lockPath);
  const tmpPath = path.join(parent, `_kv.lock.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  let fd = -1;
  let tmpStat = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    tmpStat = fs.fstatSync(fd);
    writeAllSync(fd, `${JSON.stringify(nextDoc)}\n`, { _testHooks: _testHooks?.kvLockWrite || _testHooks, context: { lockPath, tmpPath } });
    fsyncStrict(fd, { _testHooks: _testHooks?.kvLockWrite || _testHooks, context: { lockPath, tmpPath } });
    if (process.platform !== 'win32') {
      try { fs.fchmodSync(fd, 0o600); } catch {}
    }
    fs.closeSync(fd);
    fd = -1;

    const cur2 = fs.lstatSync(lockPath);
    if (
      cur2.isSymbolicLink() ||
      !cur2.isFile() ||
      Number(cur2.dev) !== Number(cur1.dev) ||
      Number(cur2.ino) !== Number(cur1.ino)
    ) {
      throw makeError('KV_LOCK_IDENTITY_MISMATCH', 'KV lock file identity changed concurrently during atomic update.');
    }
    fs.renameSync(tmpPath, lockPath);
    tmpStat = fs.lstatSync(lockPath);
    return { doc: nextDoc, dev: Number(tmpStat.dev), ino: Number(tmpStat.ino) };
  } catch (err) {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
    if (tmpStat && fs.existsSync(tmpPath)) {
      unlinkCheckedByIdentity(tmpPath, tmpStat.dev, tmpStat.ino);
    }
    throw err;
  }
}

async function acquireKvLock({
  pluginHome,
  waitMs = 5000,
  lockId = '',
  clientId = '',
  notAfter = undefined,
  casSupported = false,
  _testHooks = null,
} = {}) {
  if (typeof notAfter !== 'number' || !Number.isSafeInteger(notAfter) || notAfter <= 0) {
    throw makeError('INVALID_ARGUMENT', 'acquireKvLock requires a positive safe integer notAfter deadline timestamp.');
  }
  const homePath = resolvePluginHomePath(pluginHome);
  const homeReal = fs.existsSync(homePath)
    ? fs.realpathSync(homePath)
    : initPluginHome({ pluginHome: homePath, pluginVersion: DEFAULT_PLUGIN_VERSION }).path;
  resolveLocksDir(homeReal);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });
  const myLockId = String(lockId || '').trim().slice(0, 128) || crypto.randomUUID();
  const myClientId = String(clientId || '').trim().slice(0, 128);
  const boundedWaitMs = Math.max(0, Math.min(KV_LOCK_MAX_ACQUIRE_MS, Number(waitMs) || 5000));
  const softDeadline = Math.min(notAfter, Date.now() + boundedWaitMs);

  // Entry gate: check absolute notAfter deadline & cross-Worker disk cancel file BEFORE any attempt!
  if (Date.now() > notAfter) {
    throw makeError('KV_LOCK_REQUEST_EXPIRED', `KV lock acquire request '${myLockId}' expired past notAfter (${notAfter}).`);
  }
  if (isKvLockCancelledOnDisk(homeReal, myLockId)) {
    throw makeError('KV_LOCK_CANCELLED', `KV lock acquire request '${myLockId}' was cancelled on disk.`);
  }

  let attempt = 0;

  while (true) {
    // Per-retry gate: check absolute notAfter & cross-Worker disk cancel file BEFORE attempting lock creation!
    if (Date.now() > notAfter) {
      throw makeError('KV_LOCK_REQUEST_EXPIRED', `KV lock acquire request '${myLockId}' expired past notAfter (${notAfter}).`);
    }
    if (isKvLockCancelledOnDisk(homeReal, myLockId)) {
      throw makeError('KV_LOCK_CANCELLED', `KV lock acquire request '${myLockId}' was cancelled on disk.`);
    }

    attempt += 1;
    let fd = -1;
    let st = null;
    try {
      fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      st = fs.fstatSync(fd);
      const now = Date.now();
      const payload = `${JSON.stringify({
        scope: '_kv',
        lockId: myLockId,
        ...(myClientId ? { clientId: myClientId } : {}),
        pid: process.pid,
        acquiredAt: now,
        notAfter,
        pendingPut: null,
        quarantined: false,
      })}\n`;
      writeAllSync(fd, payload, { _testHooks: _testHooks?.kvLockWrite || _testHooks, context: { lockPath } });
      fsyncStrict(fd, { _testHooks: _testHooks?.kvLockWrite || _testHooks, context: { lockPath } });
      if (process.platform !== 'win32') {
        try { fs.fchmodSync(fd, 0o600); } catch {}
      }
      fs.closeSync(fd);
      fd = -1;
      const dev = Number(st.dev);
      const ino = Number(st.ino);
      st = null;

      if (typeof _testHooks?.afterLockCreated === 'function') {
        await _testHooks.afterLockCreated({ lockPath, lockId: myLockId, dev, ino });
      }

      // Post-create gate BEFORE returning: if notAfter expired or cancel file landed right as we created the lock,
      // immediately self-unlink by verified (dev, ino) and reject!
      if (Date.now() > notAfter) {
        unlinkCheckedByIdentity(lockPath, dev, ino);
        throw makeError('KV_LOCK_REQUEST_EXPIRED', `KV lock acquire request '${myLockId}' expired before return; self-released.`);
      }
      if (isKvLockCancelledOnDisk(homeReal, myLockId)) {
        unlinkCheckedByIdentity(lockPath, dev, ino);
        throw makeError('KV_LOCK_CANCELLED', `KV lock acquire request '${myLockId}' was cancelled on disk; self-released.`);
      }

      return {
        ok: true,
        lockId: myLockId,
        ...(myClientId ? { clientId: myClientId } : {}),
        pid: process.pid,
        acquiredAt: now,
        notAfter,
        dev,
        ino,
        lockPath,
      };
    } catch (err) {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
      if (st) {
        unlinkCheckedByIdentity(lockPath, st.dev, st.ino);
      }
      if (!err || err.code !== 'EEXIST') throw err;
      let reclaimed = false;
      let orphanedDeadHolder = null;
      let quarantinedHolder = null;
      let lst = null;
      try {
        lst = fs.lstatSync(lockPath);
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
        throw statErr;
      }
      if (lst.isSymbolicLink()) {
        throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink KV lock file: ${lockPath}`);
      }
      if (lst.isFile()) {
        let existing = null;
        try {
          existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        } catch {}
        const hasValidPid = Boolean(existing && isValidPositivePid(existing.pid));
        const invalidPidCorrupt = Boolean(existing && !hasValidPid);
        const deadOtherPid = Boolean(hasValidPid && existing.pid !== process.pid && isPidDead(existing.pid));
        // Strictly distinguish normal in-flight PUT (pendingPut && valid live pid && !quarantined) vs quarantined/dead-mid-PUT/invalid-PID:
        //   - invalid/non-positive PID OR quarantined === true OR (pendingPut && dead valid PID) -> IMMEDIATELY fail KV_LOCK_QUARANTINED_PUT_UNKNOWN!
        //   - pendingPut && live valid holder PID && quarantined !== true -> NORMAL IN-FLIGHT PUT -> bounded backoff wait (NEVER steal/quarantine)!
        if (existing && (invalidPidCorrupt || existing.quarantined === true || (existing.pendingPut && deadOtherPid))) {
          quarantinedHolder = {
            pid: existing.pid,
            lockId: existing.lockId || '',
            clientId: existing.clientId || '',
            writeId: existing.pendingPut?.writeId || '',
            expectedRev: existing.pendingPut?.expectedRev,
            previousRev: existing.pendingPut?.previousRev,
            quarantined: Boolean(existing.quarantined || invalidPidCorrupt),
            deadHolder: deadOtherPid,
            ...(invalidPidCorrupt ? { invalidPid: true } : {}),
          };
        } else if (existing?.pendingPut) {
          // Normal in-flight PUT with live holder PID: fall through to bounded backoff wait until release or notAfter!
        } else if (deadOtherPid) {
          if (casSupported === true) {
            const verifySt = fs.lstatSync(lockPath);
            if (!verifySt.isSymbolicLink() && Number(verifySt.dev) === Number(lst.dev) && Number(verifySt.ino) === Number(lst.ino)) {
              fs.unlinkSync(lockPath);
              reclaimed = true;
            }
          } else {
            // Without server-side CAS protection on PUT /kv, an old VM whose Worker exited may still have
            // an in-flight PUT /kv. Fail closed and require explicit forceRecoverOrphanedKvLock!
            orphanedDeadHolder = {
              pid: existing.pid,
              lockId: existing.lockId || '',
              clientId: existing.clientId || '',
              acquiredAt: existing.acquiredAt || 0,
            };
          }
        }
      }
      if (quarantinedHolder) {
        throw makeError(
          'KV_LOCK_QUARANTINED_PUT_UNKNOWN',
          `Cross-VM KV lock is quarantined due to an unknown PUT /kv outcome (lockId=${quarantinedHolder.lockId || 'unknown'}, writeId=${quarantinedHolder.writeId || 'unknown'}, pid=${quarantinedHolder.pid}); reconcile via vault/reconcile_kv_quarantine or explicit vault/force_recover_kv_lock.`,
          { quarantinedLock: quarantinedHolder },
        );
      }
      if (orphanedDeadHolder) {
        throw makeError(
          'KV_LOCK_ORPHANED_REQUIRES_RECOVERY',
          `Cross-VM KV lock is orphaned by exited Worker (pid=${orphanedDeadHolder.pid}, lockId=${orphanedDeadHolder.lockId || 'unknown'}) without server-side CAS protection; an old VM PUT /kv may still be in flight. Explicitly call forceRecoverOrphanedKvLock after confirming no writers are active.`,
          { orphanedLock: orphanedDeadHolder },
        );
      }
      if (reclaimed) continue;
      const nowMs = Date.now();
      if (nowMs > notAfter) {
        throw makeError('KV_LOCK_REQUEST_EXPIRED', `KV lock acquire request '${myLockId}' expired past notAfter (${notAfter}) while waiting for active holder.`);
      }
      if (nowMs >= softDeadline) {
        throw makeError('VAULT_KV_LOCK_BUSY', 'Cross-VM KV mutex lock timed out while waiting for active holder; retry shortly.');
      }
      const delayMs = Math.min(35, 5 + attempt * 2, Math.max(1, notAfter - nowMs));
      if (typeof _testHooks?.onRetryWait === 'function') {
        _testHooks.onRetryWait({ attempt, lockId: myLockId, delayMs });
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function beginKvPut({
  pluginHome,
  lockId = '',
  writeId = '',
  expectedRev = undefined,
  previousRev = undefined,
  dev = undefined,
  ino = undefined,
  _testHooks = null,
} = {}) {
  const cleanLockId = String(lockId || '').trim();
  const cleanWriteId = String(writeId || '').trim();
  if (!cleanLockId || !cleanWriteId) {
    throw makeError('INVALID_ARGUMENT', 'beginKvPut requires non-empty lockId and writeId.');
  }
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0) {
    throw makeError('INVALID_ARGUMENT', 'beginKvPut requires non-negative safe integer expectedRev.');
  }
  if (typeof previousRev !== 'number' || !Number.isSafeInteger(previousRev) || previousRev < 0) {
    throw makeError('INVALID_ARGUMENT', 'beginKvPut requires non-negative safe integer previousRev.');
  }
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) throw makeError('KV_LOCK_MISSING', 'Plugin home missing for beginKvPut.');
  const homeReal = fs.realpathSync(homePath);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });

  const updated = atomicUpdateKvLockFile(lockPath, { lockId: cleanLockId, dev, ino, _testHooks }, (existing) => {
    if (existing.quarantined === true) {
      throw makeError('KV_LOCK_QUARANTINED_PUT_UNKNOWN', 'Cannot begin PUT on a quarantined KV lock.');
    }
    if (existing.pendingPut) {
      throw makeError('KV_LOCK_HAS_PENDING_PUT', `KV lock already has an uncleared pendingPut (writeId=${existing.pendingPut.writeId || 'unknown'}).`);
    }
    return {
      ...existing,
      quarantined: false,
      pendingPut: {
        writeId: cleanWriteId,
        expectedRev,
        previousRev,
        startedAt: Date.now(),
        quarantined: false,
      },
    };
  });
  return {
    ok: true,
    lockId: cleanLockId,
    writeId: cleanWriteId,
    expectedRev,
    previousRev,
    dev: updated.dev,
    ino: updated.ino,
  };
}

async function commitKvPut({
  pluginHome,
  lockId = '',
  writeId = '',
  expectedRev = undefined,
  dev = undefined,
  ino = undefined,
  _testHooks = null,
} = {}) {
  const cleanLockId = String(lockId || '').trim();
  const cleanWriteId = String(writeId || '').trim();
  if (!cleanLockId || !cleanWriteId) {
    throw makeError('INVALID_ARGUMENT', 'commitKvPut requires non-empty lockId and writeId.');
  }
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0) {
    throw makeError('INVALID_ARGUMENT', 'commitKvPut requires non-negative safe integer expectedRev.');
  }
  if (
    typeof dev !== 'number' ||
    !Number.isSafeInteger(dev) ||
    typeof ino !== 'number' ||
    !Number.isSafeInteger(ino) ||
    ino < 0
  ) {
    throw makeError('INVALID_ARGUMENT', 'commitKvPut requires explicit numeric (dev, ino) lock identity.');
  }
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) throw makeError('KV_LOCK_MISSING', 'Plugin home missing for commitKvPut.');
  const homeReal = fs.realpathSync(homePath);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });

  const updated = atomicUpdateKvLockFile(lockPath, { lockId: cleanLockId, dev, ino, _testHooks }, (existing) => {
    if (existing.quarantined === true || existing.pendingPut?.quarantined === true) {
      throw makeError(
        'KV_COMMIT_FORBIDDEN_WHEN_QUARANTINED',
        `Refusing commitKvPut on quarantined KV lock '${cleanLockId}'; reconcile via vault/reconcile_kv_quarantine or explicit vault/force_recover_kv_lock.`,
      );
    }
    if (!existing.pendingPut || existing.pendingPut.writeId !== cleanWriteId || existing.pendingPut.expectedRev !== expectedRev) {
      throw makeError(
        'KV_PENDING_PUT_MISMATCH',
        `commitKvPut mismatch (expected writeId=${cleanWriteId}@rev=${expectedRev}, got ${existing.pendingPut?.writeId || 'none'}@${existing.pendingPut?.expectedRev}).`,
      );
    }
    return {
      ...existing,
      pendingPut: null,
      quarantined: false,
    };
  });
  return {
    ok: true,
    committed: true,
    lockId: cleanLockId,
    writeId: cleanWriteId,
    expectedRev,
    dev: updated.dev,
    ino: updated.ino,
  };
}

async function quarantineKvPut({
  pluginHome,
  lockId = '',
  writeId = '',
  expectedRev = undefined,
  previousRev = undefined,
  dev = undefined,
  ino = undefined,
  reason = 'put-outcome-unknown',
  _testHooks = null,
} = {}) {
  const cleanLockId = String(lockId || '').trim();
  const cleanWriteId = String(writeId || '').trim();
  if (!cleanLockId || !cleanWriteId) {
    throw makeError('INVALID_ARGUMENT', 'quarantineKvPut requires non-empty lockId and writeId.');
  }
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) throw makeError('KV_LOCK_MISSING', 'Plugin home missing for quarantineKvPut.');
  const homeReal = fs.realpathSync(homePath);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });

  const updated = atomicUpdateKvLockFile(lockPath, { lockId: cleanLockId, dev, ino, _testHooks }, (existing) => {
    if (existing.pendingPut && existing.pendingPut.writeId !== cleanWriteId) {
      throw makeError('KV_PENDING_PUT_MISMATCH', `quarantineKvPut writeId mismatch (expected '${cleanWriteId}', got '${existing.pendingPut.writeId}').`);
    }
    const now = Date.now();
    const prevPending = existing.pendingPut || {
      writeId: cleanWriteId,
      expectedRev: Number.isSafeInteger(expectedRev) ? expectedRev : 0,
      previousRev: Number.isSafeInteger(previousRev) ? previousRev : 0,
      startedAt: now,
    };
    return {
      ...existing,
      quarantined: true,
      quarantinedAt: now,
      pendingPut: {
        ...prevPending,
        writeId: cleanWriteId,
        quarantined: true,
        quarantinedAt: now,
        reason: String(reason || 'put-outcome-unknown').slice(0, 160),
      },
    };
  });
  return {
    ok: true,
    quarantined: true,
    lockId: cleanLockId,
    writeId: cleanWriteId,
    dev: updated.dev,
    ino: updated.ino,
  };
}

async function reconcileKvQuarantine({
  pluginHome,
  lockId = '',
  writeId = '',
  observedRev = undefined,
  observedWriteId = '',
} = {}) {
  const cleanLockId = String(lockId || '').trim();
  const cleanWriteId = String(writeId || '').trim();
  const cleanObsWriteId = String(observedWriteId || '').trim();
  if (!cleanLockId || !cleanWriteId || !cleanObsWriteId) {
    throw makeError('INVALID_ARGUMENT', 'reconcileKvQuarantine requires non-empty lockId, writeId, and observedWriteId.');
  }
  if (typeof observedRev !== 'number' || !Number.isSafeInteger(observedRev) || observedRev < 0) {
    throw makeError('INVALID_ARGUMENT', 'reconcileKvQuarantine requires non-negative safe integer observedRev.');
  }
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return { ok: true, reconciled: false, released: false };
  const homeReal = fs.realpathSync(homePath);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });
  let cur;
  try {
    cur = fs.lstatSync(lockPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, reconciled: false, released: false };
    throw err;
  }
  if (cur.isSymbolicLink()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink KV lock file: ${lockPath}`);
  }
  if (!cur.isFile()) return { ok: true, reconciled: false, released: false };
  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    throw makeError('KV_LOCK_CORRUPT', 'Cannot reconcile corrupt KV lock file.');
  }
  if (!existing || existing.lockId !== cleanLockId) {
    throw makeError('KV_QUARANTINE_RECONCILE_MISMATCH', `KV lockId mismatch during quarantine reconcile (expected '${cleanLockId}', got '${existing?.lockId || ''}').`);
  }
  if (!existing.pendingPut || existing.pendingPut.writeId !== cleanWriteId) {
    throw makeError('KV_QUARANTINE_RECONCILE_MISMATCH', `KV pendingPut writeId mismatch during quarantine reconcile (expected '${cleanWriteId}', got '${existing.pendingPut?.writeId || ''}').`);
  }
  const isQuarantined = existing.quarantined === true || existing.pendingPut.quarantined === true;
  if (!isValidPositivePid(existing.pid)) {
    throw makeError(
      'KV_LOCK_CORRUPT',
      `Cannot reconcile KV lock '${cleanLockId}' with invalid/non-positive pid (${String(existing.pid)}); use explicit vault/force_recover_kv_lock.`,
    );
  }
  const isDeadPid = existing.pid !== process.pid && isPidDead(existing.pid);
  if (!isQuarantined && !isDeadPid) {
    throw makeError(
      'KV_LOCK_NOT_QUARANTINED',
      `Refusing reconcileKvQuarantine on active non-quarantined in-flight pendingPut held by live pid=${existing.pid}.`,
    );
  }
  if (cleanObsWriteId !== cleanWriteId || observedRev !== existing.pendingPut.expectedRev) {
    throw makeError(
      'KV_QUARANTINE_RECONCILE_MISMATCH',
      `Observed KV state (_kvRev=${observedRev}, _kvWriteId=${cleanObsWriteId}) does not match pendingPut (${existing.pendingPut.expectedRev}, ${cleanWriteId}); refusing to clear quarantine.`,
    );
  }
  const verifySt = fs.lstatSync(lockPath);
  if (!verifySt.isSymbolicLink() && Number(verifySt.dev) === Number(cur.dev) && Number(verifySt.ino) === Number(cur.ino)) {
    fs.unlinkSync(lockPath);
    return { ok: true, reconciled: true, released: true, lockId: cleanLockId, writeId: cleanWriteId, observedRev };
  }
  return { ok: true, reconciled: false, released: false };
}

async function verifyKvLock({ pluginHome, lockId = '', dev = undefined, ino = undefined } = {}) {
  const cleanLockId = String(lockId || '').trim();
  if (!cleanLockId) return { ok: true, valid: false, reason: 'missing-lock-id' };
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return { ok: true, valid: false, reason: 'missing' };
  const homeReal = fs.realpathSync(homePath);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });
  let cur;
  try {
    cur = fs.lstatSync(lockPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, valid: false, reason: 'missing' };
    throw err;
  }
  if (cur.isSymbolicLink()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink KV lock file: ${lockPath}`);
  }
  if (!cur.isFile()) return { ok: true, valid: false, reason: 'not-file' };
  if (dev !== undefined && ino !== undefined) {
    if (Number(cur.dev) !== Number(dev) || Number(cur.ino) !== Number(ino)) {
      return { ok: true, valid: false, reason: 'identity-mismatch' };
    }
  }
  let existing;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return { ok: true, valid: false, reason: 'corrupt' };
  }
  if (!existing || existing.lockId !== cleanLockId) {
    return { ok: true, valid: false, reason: 'lock-id-mismatch' };
  }
  if (existing.pid !== process.pid) {
    return { ok: true, valid: false, reason: 'pid-mismatch' };
  }
  return {
    ok: true,
    valid: true,
    lockId: existing.lockId,
    clientId: existing.clientId || '',
    pid: existing.pid,
    acquiredAt: existing.acquiredAt || 0,
    pendingPut: existing.pendingPut || null,
    quarantined: Boolean(existing.quarantined),
    dev: Number(cur.dev),
    ino: Number(cur.ino),
  };
}

async function inspectKvLock({ pluginHome, lockId = '' } = {}) {
  const cleanLockId = String(lockId || '').trim();
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return { ok: true, locked: false };
  const homeReal = fs.realpathSync(homePath);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });
  let cur;
  try {
    cur = fs.lstatSync(lockPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, locked: false };
    throw err;
  }
  if (cur.isSymbolicLink()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink KV lock file: ${lockPath}`);
  }
  if (!cur.isFile()) return { ok: true, locked: false };
  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return { ok: true, locked: true, corrupt: true, dev: Number(cur.dev), ino: Number(cur.ino) };
  }
  return {
    ok: true,
    locked: true,
    matchesLockId: Boolean(cleanLockId && existing?.lockId === cleanLockId),
    lockId: existing?.lockId || '',
    clientId: existing?.clientId || '',
    pid: existing?.pid ?? null,
    pidAlive: existing && isValidPositivePid(existing.pid) ? isPidAlive(existing.pid) : false,
    acquiredAt: existing?.acquiredAt || 0,
    pendingPut: existing?.pendingPut || null,
    quarantined: Boolean(existing?.quarantined),
    dev: Number(cur.dev),
    ino: Number(cur.ino),
  };
}

async function forceRecoverOrphanedKvLock({
  pluginHome,
  lockId = '',
  expectedLockId = '',
  writeId = '',
  confirmInFlightPutExcluded = false,
  reason = '',
  expectedPid = undefined,
  force = undefined,
} = {}) {
  if (force === true && confirmInFlightPutExcluded !== true) {
    throw makeError(
      'KV_RECOVERY_CONFIRMATION_REQUIRED',
      'Passing force: true alone is forbidden; explicitly pass confirmInFlightPutExcluded: true, matching lockId/writeId, and a non-empty reason.',
    );
  }
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return { ok: true, recovered: false };
  const homeReal = fs.realpathSync(homePath);
  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });
  let cur;
  try {
    cur = fs.lstatSync(lockPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, recovered: false };
    throw err;
  }
  if (cur.isSymbolicLink()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing symlink KV lock file: ${lockPath}`);
  }
  if (!cur.isFile()) return { ok: true, recovered: false };
  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {}
  const wantLockId = String(lockId || expectedLockId || '').trim();
  const wantWriteId = String(writeId || '').trim();
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  const hasValidPid = Boolean(existing && isValidPositivePid(existing.pid));
  const invalidPidCorrupt = Boolean(existing && !hasValidPid);
  const hasPendingOrQuarantined = Boolean(existing && (existing.pendingPut || existing.quarantined === true || invalidPidCorrupt));

  if (hasPendingOrQuarantined) {
    if (hasValidPid && existing.quarantined !== true && isPidAlive(existing.pid)) {
      throw makeError(
        'KV_LOCK_HOLDER_ALIVE',
        `Refusing to force-recover active in-flight PUT KV lock: holder process pid=${existing.pid} is still alive and not quarantined.`,
      );
    }
    if (confirmInFlightPutExcluded !== true) {
      throw makeError(
        'KV_RECOVERY_CONFIRMATION_REQUIRED',
        'Force-recovering a quarantined or pendingPut KV lock requires confirmInFlightPutExcluded: true.',
      );
    }
    if (!cleanReason) {
      throw makeError(
        'KV_RECOVERY_REASON_REQUIRED',
        'Force-recovering a quarantined or pendingPut KV lock requires a non-empty reason string.',
      );
    }
    if (!wantLockId || existing.lockId !== wantLockId) {
      throw makeError(
        'KV_LOCK_MISMATCH',
        `KV lockId mismatch during force recovery (expected '${wantLockId}', got '${existing.lockId || ''}').`,
      );
    }
    const curWriteId = existing.pendingPut?.writeId || '';
    if (existing.pendingPut && (!wantWriteId || curWriteId !== wantWriteId)) {
      throw makeError(
        'KV_LOCK_MISMATCH',
        `KV writeId mismatch during force recovery (expected '${wantWriteId}', got '${curWriteId}').`,
      );
    }
  } else {
    if (existing && hasValidPid && isPidAlive(existing.pid)) {
      throw makeError(
        'KV_LOCK_HOLDER_ALIVE',
        `Refusing to force-recover KV lock: holder process pid=${existing.pid} is still alive.`,
      );
    }
    if (wantLockId && existing?.lockId !== wantLockId) {
      throw makeError('KV_LOCK_MISMATCH', `KV lockId mismatch during recovery (expected '${wantLockId}', got '${existing?.lockId || ''}').`);
    }
    if (expectedPid !== undefined && expectedPid !== null && Number(existing?.pid) !== Number(expectedPid)) {
      throw makeError('KV_LOCK_MISMATCH', `KV lock pid mismatch during recovery (expected ${expectedPid}, got ${existing?.pid}).`);
    }
  }
  const verifySt = fs.lstatSync(lockPath);
  if (!verifySt.isSymbolicLink() && Number(verifySt.dev) === Number(cur.dev) && Number(verifySt.ino) === Number(cur.ino)) {
    fs.unlinkSync(lockPath);
    return {
      ok: true,
      recovered: true,
      ...(cleanReason ? { reason: cleanReason } : {}),
      previousLock: existing
        ? {
            pid: existing.pid,
            lockId: existing.lockId || '',
            clientId: existing.clientId || '',
            acquiredAt: existing.acquiredAt || 0,
            ...(existing.pendingPut ? { pendingPut: existing.pendingPut } : {}),
            ...(existing.quarantined ? { quarantined: true } : {}),
          }
        : null,
    };
  }
  return { ok: true, recovered: false };
}

async function releaseKvLock({
  pluginHome,
  lockId = '',
  dev = undefined,
  ino = undefined,
  cancelPending = false,
  notAfter = undefined,
  clockSkewSafetyMs = KV_CANCEL_CLOCK_SKEW_SAFETY_MS,
} = {}) {
  const cleanLockId = String(lockId || '').trim();
  if (!cleanLockId) return { ok: true, released: false, cancelFileWritten: false };
  const homePath = resolvePluginHomePath(pluginHome);
  const homeReal = fs.existsSync(homePath)
    ? fs.realpathSync(homePath)
    : cancelPending === true
      ? initPluginHome({ pluginHome: homePath, pluginVersion: DEFAULT_PLUGIN_VERSION }).path
      : '';
  if (!homeReal) return { ok: true, released: false, cancelFileWritten: false };

  let cancelFileWritten = false;
  if (cancelPending === true) {
    if (typeof notAfter !== 'number' || !Number.isSafeInteger(notAfter) || notAfter <= 0) {
      throw makeError('INVALID_ARGUMENT', 'releaseKvLock with cancelPending: true requires positive safe integer notAfter.');
    }
    writeKvCancelFileAtomic(homeReal, cleanLockId, notAfter, { clockSkewSafetyMs });
    cancelFileWritten = true;
  }

  const lockRel = path.join(LOCKS_SUBDIR, '_kv.lock');
  const { candidate: lockPath } = resolveConfinedPluginPath(homeReal, lockRel, { allowedSubdir: LOCKS_SUBDIR });

  let released = false;
  let identityMismatch = false;
  let lockIdMismatch = false;
  let cur = null;
  try {
    cur = fs.lstatSync(lockPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  if (cur && !cur.isSymbolicLink() && cur.isFile()) {
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch {}
    if (existing && existing.lockId === cleanLockId) {
      // NEVER clear a lock that still carries an uncleared pendingPut or quarantined flag!
      if (existing.pendingPut || existing.quarantined === true) {
        throw makeError(
          'KV_LOCK_HAS_PENDING_PUT',
          `Refusing to release KV lock '${cleanLockId}': uncleared pendingPut or quarantine active.`,
        );
      }
      if (dev !== undefined && ino !== undefined && (Number(cur.dev) !== Number(dev) || Number(cur.ino) !== Number(ino))) {
        identityMismatch = true;
      } else {
        const verifySt = fs.lstatSync(lockPath);
        if (!verifySt.isSymbolicLink() && Number(verifySt.dev) === Number(cur.dev) && Number(verifySt.ino) === Number(cur.ino)) {
          fs.unlinkSync(lockPath);
          released = true;
        }
      }
    } else if (existing) {
      lockIdMismatch = true;
    }
  }

  let lockHeldBySelfAfterCheck = false;
  try {
    const afterSt = fs.lstatSync(lockPath);
    if (!afterSt.isSymbolicLink() && afterSt.isFile()) {
      const afterDoc = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      lockHeldBySelfAfterCheck = Boolean(afterDoc && afterDoc.lockId === cleanLockId);
    }
  } catch {}

  return {
    ok: true,
    released,
    ...(cancelPending === true ? { cancelled: true } : {}),
    cancelFileWritten,
    lockHeldBySelfAfterCheck,
    ...(identityMismatch ? { identityMismatch: true } : {}),
    ...(lockIdMismatch ? { lockIdMismatch: true } : {}),
  };
}

function getInitLeasePath(homeReal, scope) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  resolveLocksDir(homeReal);
  const rel = path.join(LOCKS_SUBDIR, `${cleanScope}.init-lease.json`);
  return resolveConfinedPluginPath(homeReal, rel, { allowedSubdir: LOCKS_SUBDIR }).candidate;
}

function getAliveActiveOps(leaseDoc) {
  const ops = Array.isArray(leaseDoc?.activeOps) ? leaseDoc.activeOps : [];
  return ops.filter((op) => op && typeof op === 'object' && typeof op.opToken === 'string' && op.opToken && isPidAlive(op.pid));
}

function readInitLeaseUnlocked(homeReal, scope) {
  const leasePath = getInitLeasePath(homeReal, scope);
  if (!fs.existsSync(leasePath)) return null;
  const lst = fs.lstatSync(leasePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Invalid init lease file for scope '${scope}'.`);
  }
  const doc = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
  return { leasePath, dev: Number(lst.dev), ino: Number(lst.ino), doc };
}

function persistInitLeaseAtomicUnlocked(leasePath, expectedIdentity, nextDoc, { _testHooks = null } = {}) {
  const cur1 = fs.lstatSync(leasePath);
  if (
    cur1.isSymbolicLink() ||
    !cur1.isFile() ||
    Number(cur1.dev) !== Number(expectedIdentity.dev) ||
    Number(cur1.ino) !== Number(expectedIdentity.ino)
  ) {
    throw makeError('VAULT_IDENTITY_MISMATCH', `Init lease file identity changed unexpectedly: ${path.basename(leasePath)}`);
  }
  const parent = path.dirname(leasePath);
  const tmpPath = path.join(parent, `${path.basename(leasePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  let fd = -1;
  let tmpStat = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    tmpStat = fs.fstatSync(fd);
    const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`;
    writeAllSync(fd, serialized, { _testHooks: _testHooks?.leaseWrite, context: { leasePath, tmpPath } });
    fsyncStrict(fd, { _testHooks: _testHooks?.leaseWrite, context: { leasePath, tmpPath } });
    if (process.platform !== 'win32') {
      try { fs.fchmodSync(fd, 0o600); } catch {}
    }
    fs.closeSync(fd);
    fd = -1;

    const cur2 = fs.lstatSync(leasePath);
    if (
      cur2.isSymbolicLink() ||
      !cur2.isFile() ||
      Number(cur2.dev) !== Number(expectedIdentity.dev) ||
      Number(cur2.ino) !== Number(expectedIdentity.ino)
    ) {
      throw makeError('VAULT_IDENTITY_MISMATCH', `Init lease file identity changed during staging: ${path.basename(leasePath)}`);
    }
    fs.renameSync(tmpPath, leasePath);
    const nextId = { dev: Number(tmpStat.dev), ino: Number(tmpStat.ino) };
    tmpStat = null;
    return nextId;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
    if (tmpStat) {
      unlinkCheckedByIdentity(tmpPath, tmpStat.dev, tmpStat.ino);
    }
  }
}

function acquireInitLeaseUnlocked({
  homeReal,
  scope,
  initOpId,
  generation,
  ownerPid = process.pid,
  allowIdleHandover = false,
  expectedInitOpId = '',
  expectedGeneration = undefined,
  _testHooks = null,
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const leasePath = getInitLeasePath(homeReal, cleanScope);
  const leaseToken = crypto.randomBytes(18).toString('base64url');
  const pidNum = Number.isInteger(Number(ownerPid)) && Number(ownerPid) > 0 ? Number(ownerPid) : process.pid;
  const nextGen = Number.isSafeInteger(Number(generation)) && Number(generation) >= 1 ? Number(generation) : 1;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let reclaimedUnknownOp = null;
    const existing = readInitLeaseUnlocked(homeReal, cleanScope);
    if (existing) {
      const holderPid = existing.doc?.ownerPid;
      const aliveOps = getAliveActiveOps(existing.doc);
      // Even if ownerPid is dead (ESRCH), refuse takeover if ANY activeOp belongs to another live Worker (isPidAlive(op.pid))!
      if (aliveOps.length > 0) {
        throw makeError(
          'VAULT_INIT_IN_PROGRESS',
          `Initialization for vault scope '${cleanScope}' still has ${aliveOps.length} active operation(s) running (${aliveOps.map((o) => `${o.kind}@pid=${o.pid}`).join(', ')}); refusing concurrent takeover.`,
        );
      }
      const holderDead = isPidDead(holderPid);
      if (!holderDead) {
        // Live lease holder: NEVER allow stale allowIdleHandover flag to override a non-draining lease!
        // Require draining === true AND activeOps.length === 0 AND exact expectedInitOpId + expectedGeneration match!
        if (existing.doc?.draining !== true) {
          throw makeError(
            'VAULT_INIT_IN_PROGRESS',
            `Initialization for vault scope '${cleanScope}' is currently active and non-draining (pid=${holderPid}, initOpId=${existing.doc?.initOpId || 'unknown'}); refusing concurrent takeover.`,
          );
        }
        const cleanExpInitOpId = typeof expectedInitOpId === 'string' ? expectedInitOpId.trim() : '';
        const hasValidExpGen =
          typeof expectedGeneration === 'number' && Number.isSafeInteger(expectedGeneration) && expectedGeneration >= 1;
        if (
          allowIdleHandover !== true ||
          !cleanExpInitOpId ||
          !hasValidExpGen ||
          existing.doc?.initOpId !== cleanExpInitOpId ||
          Number(existing.doc?.generation) !== expectedGeneration
        ) {
          throw makeError(
            'INIT_OWNERSHIP_CONFLICT',
            `Refusing idle handover for draining vault scope '${cleanScope}': expected (initOpId=${existing.doc?.initOpId || ''}, generation=${existing.doc?.generation}), got (expectedInitOpId=${cleanExpInitOpId || '<missing>'}, expectedGeneration=${String(expectedGeneration)}).`,
          );
        }
      }
      const staleOps = Array.isArray(existing.doc?.activeOps) ? existing.doc.activeOps : [];
      if (staleOps.length > 0) {
        reclaimedUnknownOp = {
          ...staleOps[staleOps.length - 1],
          outcome: holderDead ? 'owner_pid_dead' : 'idle_handover',
          reclaimedAt: Date.now(),
        };
      } else if (existing.doc?.lastUnknownOp) {
        reclaimedUnknownOp = existing.doc.lastUnknownOp;
      }

      if (!holderDead) {
        // Atomic verifiable idle handover inside scope lock: bump generation & rotate leaseToken in place via atomic rename!
        const handedGen = Math.max(nextGen, (Number.isSafeInteger(Number(existing.doc?.generation)) ? Number(existing.doc.generation) : 0) + 1);
        const handoverDoc = {
          scope: cleanScope,
          initOpId: String(initOpId),
          generation: handedGen,
          ownerPid: pidNum,
          leaseToken,
          acquiredAt: Date.now(),
          draining: false,
          activeOps: [],
          lastUnknownOp: reclaimedUnknownOp,
        };
        const nextId = persistInitLeaseAtomicUnlocked(leasePath, existing, handoverDoc, { _testHooks });
        return { ...handoverDoc, leasePath, dev: nextId.dev, ino: nextId.ino, handedOver: true };
      }

      // Confirmed ESRCH dead process AND 0 alive activeOps — safely verify (dev, ino) and reclaim stale lease
      const curSt = fs.lstatSync(leasePath);
      if (!curSt.isSymbolicLink() && Number(curSt.dev) === existing.dev && Number(curSt.ino) === existing.ino) {
        fs.unlinkSync(leasePath);
      }
    }

    const leaseDoc = {
      scope: cleanScope,
      initOpId: String(initOpId),
      generation: nextGen,
      ownerPid: pidNum,
      leaseToken,
      acquiredAt: Date.now(),
      draining: false,
      activeOps: [],
      lastUnknownOp: reclaimedUnknownOp,
    };
    let fd = -1;
    let st = null;
    try {
      fd = fs.openSync(leasePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      st = fs.fstatSync(fd);
      writeAllSync(fd, `${JSON.stringify(leaseDoc, null, 2)}\n`, {
        _testHooks: _testHooks?.leaseWrite || _testHooks,
        context: { leasePath, scope: cleanScope },
      });
      fsyncStrict(fd, {
        _testHooks: _testHooks?.leaseWrite || _testHooks,
        context: { leasePath, scope: cleanScope },
      });
      if (process.platform !== 'win32') {
        try { fs.fchmodSync(fd, 0o600); } catch {}
      }
      fs.closeSync(fd);
      fd = -1;
      const leaseDev = Number(st.dev);
      const leaseIno = Number(st.ino);
      st = null;
      return { ...leaseDoc, leasePath, dev: leaseDev, ino: leaseIno, handedOver: false };
    } catch (err) {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
      if (st) {
        // Immediately clean up half-written/0-byte lease file by exact (dev, ino)!
        unlinkCheckedByIdentity(leasePath, st.dev, st.ino);
      }
      if (err && err.code === 'EEXIST' && attempt === 0) continue;
      if (err && err.code === 'EEXIST') {
        throw makeError('VAULT_INIT_IN_PROGRESS', `Initialization lease race on vault scope '${cleanScope}'.`);
      }
      throw err;
    }
  }
  throw makeError('VAULT_INIT_IN_PROGRESS', `Could not acquire init lease for scope '${cleanScope}'.`);
}

function releaseInitLeaseUnlocked({ homeReal, scope, initOpId, generation, leaseToken } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const existing = readInitLeaseUnlocked(homeReal, cleanScope);
  if (!existing) return { released: false };
  const doc = existing.doc || {};
  if (
    !initOpId ||
    !leaseToken ||
    !Number.isSafeInteger(Number(generation)) ||
    doc.initOpId !== initOpId ||
    Number(doc.generation) !== Number(generation) ||
    doc.leaseToken !== leaseToken
  ) {
    throw makeError(
      'INIT_OWNERSHIP_CONFLICT',
      `Refusing to release init lease for scope '${cleanScope}': ownership mismatch.`,
    );
  }
  const aliveOps = getAliveActiveOps(doc);
  if (aliveOps.length > 0) {
    throw makeError(
      'VAULT_LEASE_OPERATION_STILL_ACTIVE',
      `Refusing to release init lease for scope '${cleanScope}': ${aliveOps.length} active operation(s) still running (${aliveOps.map((o) => o.kind).join(', ')}).`,
    );
  }
  const curSt = fs.lstatSync(existing.leasePath);
  if (!curSt.isSymbolicLink() && Number(curSt.dev) === existing.dev && Number(curSt.ino) === existing.ino) {
    fs.unlinkSync(existing.leasePath);
    return { released: true };
  }
  return { released: false };
}

async function beginInitOp({
  pluginHome,
  scope,
  initOpId,
  generation,
  leaseToken,
  kind = 'init_op',
  opToken = '',
  workerInstanceId = '',
  clientRequestId = '',
  pid = process.pid,
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { activeLease } = assertPendingScopeOwnershipUnlocked({
      homeReal,
      scope: cleanScope,
      initOpId,
      generation,
      leaseToken,
      allowReady: false,
    });
    const cleanKind = String(kind || 'init_op').trim().slice(0, 64) || 'init_op';
    const cleanWorkerId = String(workerInstanceId || '').trim().slice(0, 128);
    const cleanClientReqId = String(clientRequestId || '').trim().slice(0, 128);
    const opPid = Number.isInteger(Number(pid)) && Number(pid) > 0 ? Number(pid) : process.pid;
    const prevOps = Array.isArray(activeLease.doc?.activeOps) ? activeLease.doc.activeOps : [];
    const alivePrev = [];
    let lastUnknownOp = activeLease.doc?.lastUnknownOp || null;
    let existingByClientReq = null;
    for (const op of prevOps) {
      if (!op || typeof op !== 'object' || !op.opToken) continue;
      if (isPidDead(op.pid)) {
        lastUnknownOp = { ...op, outcome: 'pid_dead', detectedAt: Date.now() };
      } else {
        if (cleanClientReqId && op.clientRequestId === cleanClientReqId) {
          existingByClientReq = op;
        }
        alivePrev.push(op);
      }
    }
    if (existingByClientReq) {
      return {
        ok: true,
        scope: cleanScope,
        initOpId: activeLease.doc.initOpId,
        generation: activeLease.doc.generation,
        opToken: existingByClientReq.opToken,
        kind: existingByClientReq.kind,
        workerInstanceId: existingByClientReq.workerInstanceId || '',
        clientRequestId: existingByClientReq.clientRequestId || '',
        activeOpCount: alivePrev.length,
        deduplicated: true,
      };
    }
    const token = String(opToken || '').trim() || crypto.randomBytes(16).toString('base64url');
    const filteredPrev = alivePrev.filter((op) => op.opToken !== token);
    const entry = {
      opToken: token,
      kind: cleanKind,
      pid: opPid,
      ...(cleanWorkerId ? { workerInstanceId: cleanWorkerId } : {}),
      ...(cleanClientReqId ? { clientRequestId: cleanClientReqId } : {}),
      startedAt: Date.now(),
    };
    const nextOps = [...filteredPrev, entry];
    const nextDoc = {
      ...activeLease.doc,
      activeOps: nextOps,
      lastUnknownOp,
    };
    persistInitLeaseAtomicUnlocked(activeLease.leasePath, activeLease, nextDoc);
    return {
      ok: true,
      scope: cleanScope,
      initOpId: activeLease.doc.initOpId,
      generation: activeLease.doc.generation,
      opToken: token,
      kind: cleanKind,
      ...(cleanWorkerId ? { workerInstanceId: cleanWorkerId } : {}),
      ...(cleanClientReqId ? { clientRequestId: cleanClientReqId } : {}),
      activeOpCount: nextOps.length,
    };
  });
}

async function markInitLeaseDraining({ pluginHome, scope, initOpId, generation, leaseToken } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return { ok: true, scope: cleanScope, marked: false };
  return withVaultScopeLock({ pluginHome: homePath, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const activeLease = readInitLeaseUnlocked(homeReal, cleanScope);
    if (!activeLease) return { ok: true, scope: cleanScope, marked: false };
    const doc = activeLease.doc || {};
    if (
      !initOpId ||
      !leaseToken ||
      !Number.isSafeInteger(Number(generation)) ||
      doc.initOpId !== initOpId ||
      Number(doc.generation) !== Number(generation) ||
      doc.leaseToken !== leaseToken
    ) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing to mark init lease draining for scope '${cleanScope}': lease ownership mismatch.`,
      );
    }
    if (doc.draining === true) {
      return { ok: true, scope: cleanScope, marked: true, alreadyDraining: true };
    }
    const nextDoc = {
      ...doc,
      draining: true,
      drainingAt: Date.now(),
    };
    persistInitLeaseAtomicUnlocked(activeLease.leasePath, activeLease, nextDoc);
    return { ok: true, scope: cleanScope, marked: true };
  });
}

async function reconcileInitOp({
  pluginHome,
  scope,
  initOpId,
  generation,
  leaseToken,
  clientRequestId = '',
  opToken = '',
  workerInstanceId = '',
  activeInMemoryOpTokens = [],
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanClientReqId = String(clientRequestId || '').trim().slice(0, 128);
  const cleanOpToken = String(opToken || '').trim().slice(0, 128);
  const cleanWorkerId = String(workerInstanceId || '').trim().slice(0, 128);
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) {
    return { ok: true, scope: cleanScope, cleaned: [], skippedStillRunning: [], remainingActiveOpCount: 0 };
  }
  return withVaultScopeLock({ pluginHome: homePath, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const activeLease = readInitLeaseUnlocked(homeReal, cleanScope);
    if (!activeLease) {
      return { ok: true, scope: cleanScope, cleaned: [], skippedStillRunning: [], remainingActiveOpCount: 0 };
    }
    const doc = activeLease.doc || {};
    if (
      !initOpId ||
      !leaseToken ||
      !Number.isSafeInteger(Number(generation)) ||
      doc.initOpId !== initOpId ||
      Number(doc.generation) !== Number(generation) ||
      doc.leaseToken !== leaseToken
    ) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing to reconcile init op for scope '${cleanScope}': lease ownership mismatch.`,
      );
    }
    const liveMemSet = new Set(Array.isArray(activeInMemoryOpTokens) ? activeInMemoryOpTokens.map((s) => String(s || '')) : []);
    const prevOps = Array.isArray(doc.activeOps) ? doc.activeOps : [];
    const remaining = [];
    const cleaned = [];
    const skippedStillRunning = [];
    let lastUnknownOp = doc.lastUnknownOp || null;
    let changed = false;

    for (const op of prevOps) {
      if (!op || typeof op !== 'object' || !op.opToken) {
        changed = true;
        continue;
      }
      if (isPidDead(op.pid)) {
        cleaned.push(op.opToken);
        lastUnknownOp = { ...op, outcome: 'pid_dead', reconciledAt: Date.now() };
        changed = true;
        continue;
      }
      const matchesTarget =
        (cleanClientReqId && op.clientRequestId === cleanClientReqId) ||
        (cleanOpToken && op.opToken === cleanOpToken);
      if (!matchesTarget) {
        remaining.push(op);
        continue;
      }
      if (liveMemSet.has(op.opToken)) {
        skippedStillRunning.push(op.opToken);
        remaining.push(op);
        continue;
      }
      // ONLY clean an operation with an alive PID if it belongs to THIS exact Worker instance
      // (op.workerInstanceId === WORKER_INSTANCE_ID) and is confirmed NOT in this process's live memory!
      // NEVER treat a different live workerInstanceId as restarted (could be another concurrent live Worker)!
      const sameWorkerConfirmedNotInMem = Boolean(
        cleanWorkerId && op.workerInstanceId && op.workerInstanceId === cleanWorkerId && !liveMemSet.has(op.opToken),
      );
      if (sameWorkerConfirmedNotInMem) {
        cleaned.push(op.opToken);
        lastUnknownOp = { ...op, outcome: 'reconciled_dropped_receipt', reconciledAt: Date.now() };
        changed = true;
      } else {
        skippedStillRunning.push(op.opToken);
        remaining.push(op);
      }
    }

    if (changed) {
      const nextDoc = {
        ...doc,
        activeOps: remaining,
        lastUnknownOp,
      };
      persistInitLeaseAtomicUnlocked(activeLease.leasePath, activeLease, nextDoc);
    }
    return {
      ok: true,
      scope: cleanScope,
      cleaned,
      skippedStillRunning,
      remainingActiveOpCount: remaining.length,
    };
  });
}

async function endInitOp({
  pluginHome,
  scope,
  initOpId,
  generation,
  leaseToken,
  opToken,
  outcome = 'completed',
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanToken = String(opToken || '').trim();
  if (!cleanToken) {
    throw makeError('INVALID_ARGUMENT', 'endInitOp requires a non-empty opToken.');
  }
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return { ok: true, ended: false, activeOpCount: 0 };
  return withVaultScopeLock({ pluginHome: homePath, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const activeLease = readInitLeaseUnlocked(homeReal, cleanScope);
    if (!activeLease) {
      return { ok: true, scope: cleanScope, ended: false, activeOpCount: 0 };
    }
    const doc = activeLease.doc || {};
    if (
      !initOpId ||
      !leaseToken ||
      !Number.isSafeInteger(Number(generation)) ||
      doc.initOpId !== initOpId ||
      Number(doc.generation) !== Number(generation) ||
      doc.leaseToken !== leaseToken
    ) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing to end active init op for scope '${cleanScope}': lease ownership mismatch.`,
      );
    }
    const prevOps = Array.isArray(doc.activeOps) ? doc.activeOps : [];
    let removed = null;
    const remaining = [];
    let lastUnknownOp = doc.lastUnknownOp || null;
    for (const op of prevOps) {
      if (!op || typeof op !== 'object' || !op.opToken) continue;
      if (op.opToken === cleanToken) {
        removed = op;
        continue;
      }
      if (isPidDead(op.pid)) {
        lastUnknownOp = { ...op, outcome: 'pid_dead', detectedAt: Date.now() };
      } else {
        remaining.push(op);
      }
    }
    if (removed && (outcome === 'unknown' || outcome === 'timeout')) {
      lastUnknownOp = { ...removed, outcome, endedAt: Date.now() };
    }
    const nextDoc = {
      ...doc,
      activeOps: remaining,
      lastUnknownOp,
    };
    persistInitLeaseAtomicUnlocked(activeLease.leasePath, activeLease, nextDoc);
    return {
      ok: true,
      scope: cleanScope,
      ended: Boolean(removed),
      opToken: cleanToken,
      activeOpCount: remaining.length,
    };
  });
}

async function acquireInitLease({ pluginHome, scope, initOpId, generation = 1, ownerPid = process.pid, _testHooks = null } = {}) {
  return withVaultScopeLock({ pluginHome, scope, _testHooks }, async ({ homeReal }) =>
    acquireInitLeaseUnlocked({ homeReal, scope, initOpId, generation, ownerPid, _testHooks }),
  );
}

async function releaseInitLease({ pluginHome, scope, initOpId, generation, leaseToken } = {}) {
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return { ok: true, released: false };
  return withVaultScopeLock({ pluginHome: homePath, scope, ensureHome: false }, async ({ homeReal }) => ({
    ok: true,
    ...releaseInitLeaseUnlocked({ homeReal, scope, initOpId, generation, leaseToken }),
  }));
}

function readScopeProviderDocRaw(homeReal, scope) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const scopeSub = path.join('vaults', cleanScope);
  const providerRel = path.join(scopeSub, 'provider.json');
  const { candidate: providerFile } = resolveConfinedPluginPath(homeReal, providerRel, { allowedSubdir: scopeSub });
  if (!fs.existsSync(providerFile)) return { providerFile, doc: null };
  const doc = readJsonConfined(homeReal, providerRel, { allowedSubdir: scopeSub });
  return { providerFile, doc };
}

function assertPendingScopeOwnershipUnlocked({ homeReal, scope, initOpId, generation, leaseToken, allowReady = false } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const { providerFile, doc } = readScopeProviderDocRaw(homeReal, cleanScope);
  if (!doc || typeof doc !== 'object') {
    throw makeError('VAULT_SCOPE_NOT_FOUND', `Isolated vault scope '${cleanScope}' not found.`);
  }
  if (doc.initState === 'pending') {
    if (!initOpId || !leaseToken || !Number.isSafeInteger(Number(generation))) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Vault scope '${cleanScope}' is in pending initialization state; valid (initOpId, generation, leaseToken) ownership is required.`,
      );
    }
    if (doc.initOpId !== initOpId || Number(doc.generation) !== Number(generation)) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Vault scope '${cleanScope}' ownership conflict: expected initOpId=${doc.initOpId}/gen=${doc.generation}, got initOpId=${initOpId}/gen=${generation}.`,
      );
    }
    const activeLease = readInitLeaseUnlocked(homeReal, cleanScope);
    if (
      !activeLease ||
      activeLease.doc?.initOpId !== initOpId ||
      Number(activeLease.doc?.generation) !== Number(generation) ||
      activeLease.doc?.leaseToken !== leaseToken
    ) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Vault scope '${cleanScope}' active init lease mismatch or expired; refusing operation.`,
      );
    }
    return { providerFile, doc, activeLease };
  }
  if (!allowReady) {
    throw makeError(
      'VAULT_SCOPE_ALREADY_READY',
      `Vault scope '${cleanScope}' is not in pending state (initState='${doc.initState || 'legacy'}').`,
    );
  }
  return { providerFile, doc, activeLease: null };
}

async function assertPendingScopeOwnership({ pluginHome, scope, initOpId, generation, leaseToken, allowReady = false } = {}) {
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) {
    throw makeError('VAULT_SCOPE_NOT_FOUND', `Isolated vault scope '${scope}' not found.`);
  }
  const homeReal = fs.realpathSync(homePath);
  return assertPendingScopeOwnershipUnlocked({ homeReal, scope, initOpId, generation, leaseToken, allowReady });
}

function recordOwnedFileEntry(ownedFiles, targetPath, relPath, st) {
  const normRel = String(relPath || '').replace(/\\/g, '/');
  const existingIdx = ownedFiles.findIndex((f) => f.path === targetPath);
  const entry = { path: targetPath, relPath: normRel, dev: Number(st.dev), ino: Number(st.ino) };
  if (existingIdx >= 0) ownedFiles[existingIdx] = entry;
  else ownedFiles.push(entry);
  return entry;
}

function writeExclusiveTracked(targetPath, relPath, content, ownedFiles, { mode = 0o600, _testHooks = null } = {}) {
  const fd = fs.openSync(targetPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode);
  try {
    const st = fs.fstatSync(fd);
    recordOwnedFileEntry(ownedFiles, targetPath, relPath, st);
    if (typeof _testHooks?.beforeWriteFd === 'function') {
      _testHooks.beforeWriteFd({ targetPath, relPath, fd });
    }
    writeAllSync(fd, content, { _testHooks, context: { targetPath, relPath } });
    fsyncStrict(fd, { _testHooks, context: { targetPath, relPath } });
    if (process.platform !== 'win32') {
      try { fs.fchmodSync(fd, mode); } catch {}
    }
    return { dev: Number(st.dev), ino: Number(st.ino) };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function writeExclusiveViaTempLinkTracked(targetPath, relPath, content, ownedFiles, { mode = 0o600, _testHooks = null } = {}) {
  const parent = path.dirname(targetPath);
  const tmpName = `.tmp-wx-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(parent, tmpName);
  let tmpIdentity = null;
  let fd = -1;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode);
    const st = fs.fstatSync(fd);
    tmpIdentity = { path: tmpPath, dev: Number(st.dev), ino: Number(st.ino) };
    if (typeof _testHooks?.beforeWriteTemp === 'function') {
      _testHooks.beforeWriteTemp({ targetPath, tmpPath, relPath, fd });
    }
    writeAllSync(fd, content, { _testHooks, context: { targetPath, tmpPath, relPath } });
    fsyncStrict(fd, { _testHooks, context: { targetPath, tmpPath, relPath } });
    if (process.platform !== 'win32') {
      try { fs.fchmodSync(fd, mode); } catch {}
    }
    fs.closeSync(fd);
    fd = -1;

    if (typeof _testHooks?.beforeLinkTarget === 'function') {
      _testHooks.beforeLinkTarget({ targetPath, tmpPath, relPath });
    }
    // Capture exact (dev, ino) from fstatSync(tmpFd) BEFORE linking; NEVER call lstatSync(targetPath) after linkSync!
    // Only if linkSync succeeds do we register our exact tmpIdentity (dev, ino) into ownedFiles (EEXIST registers nothing).
    fs.linkSync(tmpPath, targetPath);
    const linkedIdentity = { dev: tmpIdentity.dev, ino: tmpIdentity.ino };
    recordOwnedFileEntry(ownedFiles, targetPath, relPath, linkedIdentity);
    if (typeof _testHooks?.afterLinkTarget === 'function') {
      _testHooks.afterLinkTarget({ targetPath, tmpPath, relPath, ownedFiles, identity: linkedIdentity });
    }
    return linkedIdentity;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
    if (tmpIdentity) {
      unlinkCheckedByIdentity(tmpIdentity.path, tmpIdentity.dev, tmpIdentity.ino);
    }
  }
}

function rollbackOwnedFiles(scopeDir, ownedFiles = [], { createdScopeDir = false, homeReal = '' } = {}) {
  const identityErrors = [];
  const list = Array.isArray(ownedFiles) ? ownedFiles : [];

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const filePath =
      item.path && path.isAbsolute(item.path)
        ? item.path
        : homeReal && item.relPath
          ? resolveConfinedPluginPath(homeReal, item.relPath, { allowedSubdir: 'vaults' }).candidate
          : '';
    if (!filePath) continue;
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      identityErrors.push(`stat failed for ${path.basename(filePath)}: ${err.message}`);
      continue;
    }
    if (st.isSymbolicLink() || Number(st.dev) !== Number(item.dev) || Number(st.ino) !== Number(item.ino)) {
      identityErrors.push(
        `Refusing to unlink '${path.basename(filePath)}': file identity changed (expected dev=${item.dev}/ino=${item.ino}, got dev=${st.dev}/ino=${st.ino}).`,
      );
      continue;
    }
    fs.unlinkSync(filePath);
  }

  let foreignFiles = [];
  if (createdScopeDir && fs.existsSync(scopeDir)) {
    const dirSt = fs.lstatSync(scopeDir);
    if (!dirSt.isSymbolicLink() && dirSt.isDirectory()) {
      const remaining = fs.readdirSync(scopeDir);
      if (remaining.length === 0) {
        fs.rmdirSync(scopeDir);
      } else {
        foreignFiles = remaining;
      }
    }
  }

  if (identityErrors.length > 0) {
    throw makeError('VAULT_ROLLBACK_IDENTITY_MISMATCH', identityErrors.join('; '));
  }
  if (foreignFiles.length > 0) {
    throw makeError(
      'VAULT_ROLLBACK_FOREIGN_FILES_PRESENT',
      `Rollback preserved scope directory '${path.basename(scopeDir)}' because unexpected foreign file(s) exist: ${foreignFiles.slice(0, 5).join(', ')}.`,
    );
  }
  return { ok: true, removedCount: list.length };
}

function validateInitialSecretsBatch(initialSecrets) {
  const cleanInitialEntries = {};
  if (initialSecrets === null || initialSecrets === undefined) return cleanInitialEntries;
  if (typeof initialSecrets !== 'object' || Array.isArray(initialSecrets)) {
    throw makeError('VAULT_INVALID_VALUE', 'initialSecrets must be a plain object.');
  }
  for (const [rawKey, rawVal] of Object.entries(initialSecrets)) {
    const k = assertNotProtectedChatKey(rawKey);
    if (!KNOWN_SECRET_KEYS.includes(k)) {
      throw makeError('VAULT_INVALID_KEY', `Unsupported initial vault secret key '${rawKey}'.`);
    }
    if (typeof rawVal !== 'string') {
      throw makeError('VAULT_INVALID_VALUE', `Initial secret value for '${k}' must be a non-empty string.`);
    }
    const cleanVal = rawVal.trim();
    if (!cleanVal || /[\r\n\0]/.test(cleanVal)) {
      throw makeError('VAULT_INVALID_VALUE', `Initial secret value for '${k}' must be a non-empty single-line string.`);
    }
    cleanInitialEntries[k] = cleanVal;
  }
  return cleanInitialEntries;
}

function buildPublicJournalSnapshot(doc) {
  if (!doc || typeof doc !== 'object') return null;
  return {
    scope: doc.scope || '',
    ownerProfileId: doc.ownerProfileId || '',
    boundBackend: doc.boundBackend || '',
    boundRepo: doc.boundRepo || '',
    repoStableId: doc.repoStableId || '',
    initState: doc.initState || '',
    initOpId: doc.initOpId || '',
    lastCompletedInitOpId: doc.lastCompletedInitOpId || '',
    generation: Number.isSafeInteger(doc.generation) ? doc.generation : 0,
    runnerRepoCreateState: doc.runnerRepoCreateState || '',
    remoteSideEffectOccurred: Boolean(doc.remoteSideEffectOccurred),
    createdRunnerRepo: Boolean(doc.createdRunnerRepo),
    allowArchiveKeyInit: Boolean(doc.allowArchiveKeyInit),
    targetBranch: doc.targetBranch || '',
    emptyRepoConfirmed: Boolean(doc.emptyRepoConfirmed),
    secretsRepo: doc.secretsRepo || '',
    secretsBranch: doc.secretsBranch || '',
    secretsFile: doc.secretsFile || '',
    ...(typeof doc.gitignoreStatus === 'string' && doc.gitignoreStatus ? { gitignoreStatus: doc.gitignoreStatus } : {}),
    ...(typeof doc.runnerTemplateCommitOid === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(doc.runnerTemplateCommitOid)
      ? { runnerTemplateCommitOid: doc.runnerTemplateCommitOid.toLowerCase() }
      : {}),
    ...(typeof doc.runnerTemplateSha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(doc.runnerTemplateSha)
      ? { runnerTemplateSha: doc.runnerTemplateSha.toLowerCase() }
      : {}),
    vaultProviderMode: doc.vaultProviderMode || doc.mode || '',
    remoteSecretsAttempted: Boolean(doc.remoteSecretsAttempted),
    externalSecretsWritten: Boolean(doc.externalSecretsWritten),
    remoteSecretsSyncUnknown: Boolean(doc.remoteSecretsSyncUnknown),
    devcontainerWriteReconcileRequired: Boolean(doc.devcontainerWriteReconcileRequired),
    steps: {
      runnerRepo: Boolean(doc.steps?.runnerRepo),
      secretsRepo: Boolean(doc.steps?.secretsRepo),
      secretsPrepared: Boolean(doc.steps?.secretsPrepared),
      secretsSynced: Boolean(doc.steps?.secretsSynced),
      secretsManualRequired: Boolean(doc.steps?.secretsManualRequired),
      bootstrapped: Boolean(doc.steps?.bootstrapped),
      kvCommitted: Boolean(doc.steps?.kvCommitted),
    },
  };
}

function normLowerTrim(v) {
  return String(v ?? '').trim().toLowerCase();
}

function assertResumeJournalMatches(existingDoc, requested) {
  const req = requested || {};
  // 1. Refuse granting archive/create authority if previous create attempt outcome was unknown and repo now exists
  if (existingDoc.runnerRepoCreateState === 'attempted_unknown' && req.repoExistsNow === true) {
    throw makeError(
      'REPO_CREATE_OUTCOME_UNKNOWN',
      `Refusing to resume pending vault scope '${existingDoc.scope}': prior repository creation outcome was unknown ('attempted_unknown') and '${existingDoc.boundRepo}' now exists without confirmed ownership/stable ID.`,
    );
  }
  // 2. Refuse bound original repo vanishing (404), missing valid scalar ID on 200, or stable ID drift!
  const existingStable = String(existingDoc.repoStableId || '').trim();
  const reqStable = String(req.repoStableId || '').trim();
  const hadBoundRepo = Boolean(
    existingStable ||
      existingDoc.steps?.runnerRepo === true ||
      existingDoc.runnerRepoCreateState === 'confirmed_created',
  );
  if (hadBoundRepo && req.repoExistsNow === false) {
    throw makeError(
      'BOUND_REPO_VANISHED',
      `Refusing to resume pending vault scope '${existingDoc.scope}': bound repository '${existingDoc.boundRepo}' (stableId='${existingStable || 'unknown'}') vanished (HTTP 404).`,
    );
  }
  if (existingStable && req.repoExistsNow === true && !reqStable) {
    throw makeError(
      'REPO_IDENTITY_UNVERIFIED',
      `Refusing to resume pending vault scope '${existingDoc.scope}': remote repository '${existingDoc.boundRepo}' returned 200 without a valid scalar repoStableId (expected '${existingStable}').`,
    );
  }
  if (existingStable && reqStable && existingStable !== reqStable) {
    throw makeError(
      'REPO_STABLE_ID_MISMATCH',
      `Refusing to resume pending vault scope '${existingDoc.scope}': remote repository stable ID changed (expected '${existingStable}', got '${reqStable}').`,
    );
  }
  const mismatches = [];
  const checkEq = (label, a, b, ci = false) => {
    const sa = ci ? normLowerTrim(a) : String(a ?? '').trim();
    const sb = ci ? normLowerTrim(b) : String(b ?? '').trim();
    if (sa !== sb) mismatches.push(`${label} (existing='${a}', requested='${b}')`);
  };
  checkEq('ownerProfileId', existingDoc.ownerProfileId, req.ownerProfileId);
  checkEq('boundBackend', existingDoc.boundBackend, req.boundBackend, true);
  checkEq('boundRepo', existingDoc.boundRepo, req.boundRepo, true);
  checkEq('targetBranch', existingDoc.targetBranch, req.targetBranch);
  if (existingDoc.boundBackend === 'cnb') {
    checkEq('secretsRepo', existingDoc.secretsRepo, req.secretsRepo, true);
    checkEq('secretsBranch', existingDoc.secretsBranch, req.secretsBranch);
    checkEq('secretsFile', existingDoc.secretsFile, req.secretsFile);
  }
  checkEq('vaultProviderMode', existingDoc.vaultProviderMode || existingDoc.mode, req.vaultProviderMode || req.mode);
  if (typeof req.explicitAllowArchiveKeyInit === 'boolean' && req.explicitAllowArchiveKeyInit !== Boolean(existingDoc.allowArchiveKeyInit)) {
    mismatches.push(
      `allowArchiveKeyInit (existing=${Boolean(existingDoc.allowArchiveKeyInit)}, requested=${req.explicitAllowArchiveKeyInit})`,
    );
  }
  if (mismatches.length > 0) {
    throw makeError(
      'INIT_RESUME_MISMATCH',
      `Refusing to resume pending vault scope '${existingDoc.scope}': target/authorization mismatch on ${mismatches.join(', ')}.`,
    );
  }
}

async function inspectInitScope({ pluginHome, scope } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) {
    return {
      ok: true,
      scope: cleanScope,
      exists: false,
      initState: '',
      lastCompletedInitOpId: '',
      journal: null,
      activeLease: null,
      keys: emptyKeysMap(false),
    };
  }
  const homeReal = fs.realpathSync(homePath);
  const { doc } = readScopeProviderDocRaw(homeReal, cleanScope);
  if (!doc) {
    return {
      ok: true,
      scope: cleanScope,
      exists: false,
      initState: '',
      lastCompletedInitOpId: '',
      journal: null,
      activeLease: null,
      keys: emptyKeysMap(false),
    };
  }
  let activeLease = null;
  try {
    const lease = readInitLeaseUnlocked(homeReal, cleanScope);
    if (lease && lease.doc) {
      const aliveOps = getAliveActiveOps(lease.doc);
      const ownerDead = isPidDead(lease.doc.ownerPid);
      const draining = Boolean(lease.doc.draining);
      const idleHandoverReady = aliveOps.length === 0 && (ownerDead || draining);
      activeLease = {
        initOpId: lease.doc.initOpId,
        generation: lease.doc.generation,
        ownerPid: lease.doc.ownerPid,
        draining,
        idleHandoverReady,
        alive: (!ownerDead && !draining) || aliveOps.length > 0,
        activeOpsCount: aliveOps.length,
        activeOps: aliveOps.map((o) => ({
          kind: o.kind,
          pid: o.pid,
          startedAt: o.startedAt,
          ...(o.workerInstanceId ? { workerInstanceId: o.workerInstanceId } : {}),
          ...(o.clientRequestId ? { clientRequestId: o.clientRequestId } : {}),
        })),
        lastUnknownOp: lease.doc.lastUnknownOp || null,
        acquiredAt: lease.doc.acquiredAt,
      };
    }
  } catch {}
  let keys = emptyKeysMap(false);
  try {
    const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope });
    const st = await prov.status();
    keys = normalizeBooleanKeysMap(st.keys);
  } catch {}
  return {
    ok: true,
    scope: cleanScope,
    exists: true,
    ownerProfileId: doc.ownerProfileId || '',
    initState: doc.initState || 'legacy',
    lastCompletedInitOpId: doc.lastCompletedInitOpId || '',
    journal: doc.initState ? buildPublicJournalSnapshot(doc) : null,
    activeLease,
    keys,
  };
}

async function initVaultScope({
  pluginHome,
  scope,
  mode = 'file-encrypted',
  endpoint = '',
  healthPath = '/v1/sys/health',
  statusPath = '',
  secretPathTemplate = '',
  valueJsonPath = 'data.data.value',
  tokenEnv = '',
  tokenHeader = 'X-Vault-Token',
  passphraseEnv = '',
  passphrase = '',
  initialSecrets = null,
  ownerProfileId = '',
  createOnly = false,
  allowOverwrite = false,
  resumeInit = false,
  allowIdleHandover = false,
  expectedInitOpId = '',
  expectedGeneration = undefined,
  initJournal = null,
  pluginVersion = DEFAULT_PLUGIN_VERSION,
  _testHooks = null,
} = {}) {
  // 1. Validate ALL arguments and ENTIRE initialSecrets batch BEFORE calling initPluginHome or creating ANY dir/file!
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanMode = String(mode || 'file-encrypted').trim();
  const cleanOwner = String(ownerProfileId || '').trim().slice(0, 64);
  if (cleanMode !== 'file-encrypted' && cleanMode !== 'local-http') {
    throw makeError('VAULT_INVALID_MODE', `Isolated vault scope creation supports 'file-encrypted' or 'local-http' (got '${cleanMode}').`);
  }
  if (cleanMode === 'file-encrypted') {
    const cleanPassEnv = String(passphraseEnv || '').trim();
    if (cleanPassEnv && !ENV_VAR_NAME_RE.test(cleanPassEnv)) {
      throw makeError('VAULT_INVALID_CONFIG', `Invalid passphraseEnv name '${cleanPassEnv}'.`);
    }
  } else {
    assertLoopbackVaultEndpoint(endpoint);
    const cleanTokenEnv = String(tokenEnv || 'CLOUDDIVE_LOCAL_VAULT_TOKEN').trim();
    if (cleanTokenEnv && !ENV_VAR_NAME_RE.test(cleanTokenEnv)) {
      throw makeError('VAULT_INVALID_CONFIG', `Invalid tokenEnv name '${cleanTokenEnv}'.`);
    }
    const cleanHeader = String(tokenHeader || 'X-Vault-Token').trim();
    if (!cleanHeader || /[\r\n\0]/.test(cleanHeader)) {
      throw makeError('VAULT_INVALID_CONFIG', 'Invalid tokenHeader.');
    }
  }
  const cleanInitialEntries = validateInitialSecretsBatch(initialSecrets);

  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: true }, async ({ homeReal }) => {
    const scopeSub = path.join('vaults', cleanScope);
    const { candidate: scopeDir } = resolveConfinedPluginPath(homeReal, scopeSub, { allowedSubdir: 'vaults' });
    const scopeDirExistedBefore = fs.existsSync(scopeDir);
    const providerRel = path.join(scopeSub, 'provider.json');
    const { candidate: providerFile } = resolveConfinedPluginPath(homeReal, providerRel, { allowedSubdir: scopeSub });
    const secretsRel = path.join(scopeSub, 'secrets.enc').replace(/\\/g, '/');
    const secretsPath = resolveConfinedPluginPath(homeReal, secretsRel, { allowedSubdir: scopeSub }).candidate;

    // 2. Inspect existing scope state cleanly — distinguish ready, legacy (no initState), and pending!
    if (fs.existsSync(providerFile)) {
      let existingDoc = null;
      try {
        existingDoc = readJsonConfined(homeReal, providerRel, { allowedSubdir: scopeSub });
      } catch {
        throw makeError('VAULT_CORRUPT', `Existing provider.json for scope '${cleanScope}' is unreadable/corrupt.`);
      }
      const existingState = typeof existingDoc?.initState === 'string' ? existingDoc.initState : '';
      const existingOwner = typeof existingDoc?.ownerProfileId === 'string' ? existingDoc.ownerProfileId.trim() : '';

      // Resumable pending init path
      if (existingState === 'pending') {
        if (!resumeInit || !initJournal) {
          throw makeError(
            'VAULT_SCOPE_IN_USE',
            `Isolated vault scope '${cleanScope}' has an unfinished pending initialization${existingOwner ? ` for profile '${existingOwner}'` : ''}; refusing non-resumable creation.`,
          );
        }
        assertResumeJournalMatches(existingDoc, {
          ownerProfileId: cleanOwner || initJournal.ownerProfileId,
          boundBackend: initJournal.boundBackend,
          boundRepo: initJournal.boundRepo,
          repoStableId: initJournal.repoStableId,
          repoExistsNow: initJournal.repoExistsNow,
          targetBranch: initJournal.targetBranch,
          secretsRepo: initJournal.secretsRepo,
          secretsBranch: initJournal.secretsBranch,
          secretsFile: initJournal.secretsFile,
          vaultProviderMode: cleanMode,
          explicitAllowArchiveKeyInit: initJournal.explicitAllowArchiveKeyInit,
        });
        const nextGen = (Number.isSafeInteger(existingDoc.generation) ? existingDoc.generation : 0) + 1;
        const lease = acquireInitLeaseUnlocked({
          homeReal,
          scope: cleanScope,
          initOpId: existingDoc.initOpId,
          generation: nextGen,
          allowIdleHandover: Boolean(allowIdleHandover),
          expectedInitOpId,
          expectedGeneration,
          _testHooks,
        });
        const effectiveGen = Number.isSafeInteger(lease.generation) ? lease.generation : nextGen;
        try {
          const updatedDoc = {
            ...existingDoc,
            generation: effectiveGen,
            updatedAt: new Date().toISOString(),
          };
          persistProviderDocChecked(providerFile, updatedDoc, null, null, { _testHooks });
          const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
          if (Object.keys(cleanInitialEntries).length > 0) {
            // Ensure platform token is present if caller supplied it on resume, without overwriting already-prepared generated keys
            let lastSecretsId = null;
            for (const [k, v] of Object.entries(cleanInitialEntries)) {
              const cur = await prov.readSecretStrict(k).catch(() => ({ state: 'missing' }));
              if (cur.state !== 'found') {
                const wRes = await prov.setSecret(k, v);
                if (wRes?.identity) lastSecretsId = wRes.identity;
              }
            }
            if (lastSecretsId && refreshOwnedFileIdentity(updatedDoc, secretsRel, lastSecretsId)) {
              updatedDoc.updatedAt = new Date().toISOString();
              persistProviderDocChecked(providerFile, updatedDoc, null, null, { _testHooks });
            }
          }
          const st = await prov.status();
          return {
            ...redactVaultSummary(st, cleanScope),
            ...(existingOwner ? { ownerProfileId: existingOwner } : {}),
            created: false,
            resumed: true,
            handedOver: Boolean(lease.handedOver),
            initOpId: updatedDoc.initOpId,
            generation: effectiveGen,
            leaseToken: lease.leaseToken,
            journal: buildPublicJournalSnapshot(updatedDoc),
          };
        } catch (resumeErr) {
          // Precisely release THIS acquired lease if persistence/setup after renewal fails!
          try {
            releaseInitLeaseUnlocked({
              homeReal,
              scope: cleanScope,
              initOpId: existingDoc.initOpId,
              generation: effectiveGen,
              leaseToken: lease.leaseToken,
            });
          } catch {}
          throw resumeErr;
        }
      }

      // Existing ready or legacy scope: NEVER allow createOnly=false to overwrite binding or wipe operation journal!
      if (createOnly) {
        throw makeError(
          'VAULT_SCOPE_IN_USE',
          `Isolated vault scope '${cleanScope}' is already in use${existingOwner ? ` by profile '${existingOwner}'` : ''}; refusing to overwrite existing provider or secrets.`,
        );
      }
      if (existingOwner && cleanOwner && existingOwner !== cleanOwner) {
        throw makeError(
          'VAULT_SCOPE_IN_USE',
          `Isolated vault scope '${cleanScope}' is already owned by profile '${existingOwner}'; refusing access from '${cleanOwner}'.`,
        );
      }
      if (existingOwner && !cleanOwner && !allowOverwrite) {
        throw makeError(
          'VAULT_SCOPE_IN_USE',
          `Isolated vault scope '${cleanScope}' is already owned by profile '${existingOwner}'; refusing to overwrite provider.`,
        );
      }
      if (!existingOwner && cleanOwner && !allowOverwrite) {
        throw makeError(
          'VAULT_SCOPE_IN_USE',
          `Isolated vault scope '${cleanScope}' already exists; refusing to claim or overwrite existing provider for '${cleanOwner}'.`,
        );
      }
      if (existingDoc?.mode && existingDoc.mode !== cleanMode && !allowOverwrite) {
        throw makeError(
          'VAULT_SCOPE_IN_USE',
          `Isolated vault scope '${cleanScope}' already exists with mode '${existingDoc.mode}'; refusing to switch provider mode to '${cleanMode}'.`,
        );
      }
      if (initJournal && existingState === 'ready') {
        // Already ready scope: preserve existing binding/journal untouched, return non-created existing scope info
        const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
        const st = await prov.status();
        return {
          ...redactVaultSummary(st, cleanScope),
          ...(existingOwner ? { ownerProfileId: existingOwner } : {}),
          created: false,
          resumed: false,
          initState: 'ready',
          initOpId: existingDoc.initOpId || '',
          lastCompletedInitOpId: existingDoc.lastCompletedInitOpId || existingDoc.initOpId || '',
          generation: existingDoc.generation || 0,
          leaseToken: '',
          journal: buildPublicJournalSnapshot(existingDoc),
        };
      }
      if (!allowOverwrite && existingDoc) {
        // Existing ready/legacy scope with matching owner & mode: preserve provider.json binding/journal, only apply initialSecrets if given!
        const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
        if (Object.keys(cleanInitialEntries).length > 0) {
          if (typeof prov.setSecrets === 'function') await prov.setSecrets(cleanInitialEntries);
          else {
            for (const [k, v] of Object.entries(cleanInitialEntries)) await prov.setSecret(k, v);
          }
        }
        const st = await prov.status();
        return {
          ...redactVaultSummary(st, cleanScope),
          ...(existingOwner ? { ownerProfileId: existingOwner } : {}),
          created: false,
          resumed: false,
          ...(existingDoc.initState ? { journal: buildPublicJournalSnapshot(existingDoc) } : {}),
        };
      }
    }

    // Strict createOnly residual-file guard when scopeDir already exists with any file
    if (createOnly && scopeDirExistedBefore) {
      const lst = fs.lstatSync(scopeDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw makeError('VAULT_SYMLINK_FORBIDDEN', `Isolated vault scope path '${cleanScope}' must be a real directory.`);
      }
      const existingEntries = fs.readdirSync(scopeDir);
      if (existingEntries.length > 0) {
        throw makeError(
          'VAULT_SCOPE_IN_USE',
          `Isolated vault scope '${cleanScope}' is already in use (existing files: ${existingEntries.slice(0, 5).join(', ')}); refusing to overwrite or clear pre-existing vault artifacts.`,
        );
      }
    }

    const useJournal = Boolean(initJournal && typeof initJournal === 'object');
    const initOpId = useJournal ? String(initJournal.initOpId || crypto.randomUUID()) : '';
    const generation = useJournal ? 1 : 0;
    let lease = null;

    let keyRel = '';
    let keyFilePathToEnsure = '';
    let providerDoc;
    if (cleanMode === 'file-encrypted') {
      const cleanPassEnv = String(passphraseEnv || '').trim();
      providerDoc = {
        schemaVersion: VAULT_SCHEMA_VERSION,
        scope: cleanScope,
        ...(cleanOwner ? { ownerProfileId: cleanOwner } : {}),
        provider: 'local-vault',
        mode: 'file-encrypted',
        file: secretsRel,
        kdf: 'scrypt',
      };
      if (cleanPassEnv) {
        providerDoc.passphraseEnv = cleanPassEnv;
      } else if (!passphrase) {
        keyRel = path.join(scopeSub, '.master.key').replace(/\\/g, '/');
        keyFilePathToEnsure = resolveConfinedPluginPath(homeReal, keyRel, { allowedSubdir: scopeSub }).candidate;
        providerDoc.keyFile = keyRel;
      }
    } else {
      const cleanTokenEnv = String(tokenEnv || 'CLOUDDIVE_LOCAL_VAULT_TOKEN').trim();
      const cleanHeader = String(tokenHeader || 'X-Vault-Token').trim();
      providerDoc = {
        schemaVersion: VAULT_SCHEMA_VERSION,
        scope: cleanScope,
        ...(cleanOwner ? { ownerProfileId: cleanOwner } : {}),
        provider: 'local-vault',
        mode: 'local-http',
        endpoint: String(endpoint).trim(),
        healthPath: String(healthPath || '/v1/sys/health').trim(),
        statusPath: String(statusPath || '').trim(),
        secretPathTemplate: String(secretPathTemplate || `/v1/secret/data/clouddive/${cleanScope}/{key}`).trim(),
        valueJsonPath: String(valueJsonPath || 'data.data.value').trim(),
        tokenEnv: cleanTokenEnv,
        tokenHeader: cleanHeader,
        timeoutMs: 5000,
      };
    }

    if (useJournal) {
      providerDoc = {
        ...providerDoc,
        ownerProfileId: cleanOwner || String(initJournal.ownerProfileId || '').trim().slice(0, 64),
        boundBackend: initJournal.boundBackend === 'github' ? 'github' : 'cnb',
        boundRepo: String(initJournal.boundRepo || '').trim(),
        repoStableId: String(initJournal.repoStableId || '').trim(),
        initState: 'pending',
        initOpId,
        lastCompletedInitOpId: '',
        generation,
        runnerRepoCreateState: String(initJournal.runnerRepoCreateState || (initJournal.createdRunnerRepo ? 'confirmed_created' : 'not_needed')),
        remoteSideEffectOccurred: Boolean(initJournal.remoteSideEffectOccurred),
        createdRunnerRepo: Boolean(initJournal.createdRunnerRepo),
        allowArchiveKeyInit: Boolean(initJournal.allowArchiveKeyInit),
        targetBranch: String(initJournal.targetBranch || 'main').trim() || 'main',
        emptyRepoConfirmed: Boolean(initJournal.emptyRepoConfirmed),
        secretsRepo: String(initJournal.secretsRepo || '').trim(),
        secretsBranch: String(initJournal.secretsBranch || 'main').trim() || 'main',
        secretsFile: String(initJournal.secretsFile || '').trim(),
        ...(typeof initJournal.gitignoreStatus === 'string' && initJournal.gitignoreStatus.trim()
          ? { gitignoreStatus: initJournal.gitignoreStatus.trim().slice(0, 64) }
          : {}),
        ...(typeof initJournal.runnerTemplateCommitOid === 'string' &&
          /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(initJournal.runnerTemplateCommitOid.trim())
          ? { runnerTemplateCommitOid: initJournal.runnerTemplateCommitOid.trim().toLowerCase() }
          : {}),
        ...(typeof initJournal.runnerTemplateSha === 'string' &&
          /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(initJournal.runnerTemplateSha.trim())
          ? { runnerTemplateSha: initJournal.runnerTemplateSha.trim().toLowerCase() }
          : {}),
        vaultProviderMode: cleanMode,
        remoteSecretsAttempted: false,
        externalSecretsWritten: false,
        remoteSecretsSyncUnknown: false,
        devcontainerWriteReconcileRequired: Boolean(initJournal.devcontainerWriteReconcileRequired),
        steps: {
          runnerRepo: Boolean(initJournal.steps?.runnerRepo),
          secretsRepo: Boolean(initJournal.steps?.secretsRepo),
          secretsPrepared: false,
          secretsSynced: false,
          secretsManualRequired: false,
          bootstrapped: false,
          kvCommitted: false,
        },
        createdScopeDir: false,
        ownedFiles: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }

    let createdScopeDir = false;
    const ownedFiles = [];
    let providerIdentity = null;
    let externalSecretsWritten = false;
    const secretsExistedBefore = fs.existsSync(secretsPath);

    // Outermost try/catch protects EVERY dir/file creation with exact (dev, ino) rollback!
    try {
      if (useJournal) {
        lease = acquireInitLeaseUnlocked({ homeReal, scope: cleanScope, initOpId, generation, _testHooks });
      }

      if (!scopeDirExistedBefore) {
        ensureDirStrict(path.dirname(scopeDir), 0o700);
        try {
          fs.mkdirSync(scopeDir, { mode: 0o700 });
          if (process.platform !== 'win32') {
            try { fs.chmodSync(scopeDir, 0o700); } catch {}
          }
          createdScopeDir = true;
          if (useJournal) providerDoc.createdScopeDir = true;
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            const racedEntries = fs.existsSync(scopeDir) && fs.lstatSync(scopeDir).isDirectory() ? fs.readdirSync(scopeDir) : ['<non-dir>'];
            if (createOnly && racedEntries.length > 0) {
              throw makeError(
                'VAULT_SCOPE_IN_USE',
                `Isolated vault scope '${cleanScope}' is already in use (existing files: ${racedEntries.slice(0, 5).join(', ')}); refusing to overwrite.`,
              );
            }
          } else {
            throw err;
          }
        }
      } else {
        ensureDirStrict(scopeDir, 0o700);
      }

      const serializedProvider = `${JSON.stringify(providerDoc, null, 2)}\n`;
      if (createOnly || !fs.existsSync(providerFile)) {
        try {
          providerIdentity = writeExclusiveTracked(providerFile, providerRel, serializedProvider, ownedFiles, {
            mode: 0o600,
            _testHooks: _testHooks?.providerFile || null,
          });
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            let existingOwner = '';
            try {
              const existingDoc = JSON.parse(fs.readFileSync(providerFile, 'utf8'));
              existingOwner = typeof existingDoc?.ownerProfileId === 'string' ? existingDoc.ownerProfileId.trim() : '';
            } catch {}
            throw makeError(
              'VAULT_SCOPE_IN_USE',
              `Isolated vault scope '${cleanScope}' is already in use${existingOwner ? ` by profile '${existingOwner}'` : ''}; refusing to overwrite existing provider or secrets.`,
            );
          }
          throw err;
        }
      } else {
        writeFileAtomicStrict(providerFile, serializedProvider, 0o600);
        const pSt = fs.lstatSync(providerFile);
        providerIdentity = { dev: Number(pSt.dev), ino: Number(pSt.ino) };
      }

      if (typeof _testHooks?.afterCreateProvider === 'function') {
        await _testHooks.afterCreateProvider({ scopeDir, providerFile, ownedFiles });
      }

      if (keyFilePathToEnsure) {
        if (createOnly || !fs.existsSync(keyFilePathToEnsure)) {
          const randomMasterKey = crypto.randomBytes(32).toString('base64url');
          try {
            writeExclusiveTracked(keyFilePathToEnsure, keyRel, `${randomMasterKey}\n`, ownedFiles, {
              mode: 0o600,
              _testHooks: _testHooks?.masterKey || null,
            });
          } catch (err) {
            if (err && err.code === 'EEXIST') {
              throw makeError(
                'VAULT_SCOPE_IN_USE',
                `Isolated vault scope '${cleanScope}' already contains a pre-existing master key file; refusing to overwrite.`,
              );
            }
            throw err;
          }
        } else if (!checkPosixMode(keyFilePathToEnsure, 0o600)) {
          fs.chmodSync(keyFilePathToEnsure, 0o600);
        }
      }

      if (typeof _testHooks?.afterCreateMasterKey === 'function') {
        await _testHooks.afterCreateMasterKey({ scopeDir, providerFile, keyFilePathToEnsure, ownedFiles });
      }

      const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
      if (Object.keys(cleanInitialEntries).length > 0) {
        if (cleanMode === 'file-encrypted') {
          if (createOnly && secretsExistedBefore) {
            throw makeError(
              'VAULT_SCOPE_IN_USE',
              `Isolated vault scope '${cleanScope}' already contains pre-existing secrets.enc; refusing to overwrite.`,
            );
          }
          // Encrypt & write secrets.enc atomically via wx temp + linkSync so EEXIST never overwrites an existing file!
          const passToUse =
            (typeof passphrase === 'string' && passphrase) ||
            (providerDoc.passphraseEnv ? String(process.env[providerDoc.passphraseEnv] || '') : '') ||
            (keyFilePathToEnsure ? fs.readFileSync(keyFilePathToEnsure, 'utf8').trim() : '');
          if (!passToUse) {
            throw makeError('VAULT_PASSPHRASE_MISSING', `Missing master key/passphrase for scope '${cleanScope}'.`);
          }
          const envelope = encryptVaultMap(cleanInitialEntries, passToUse, { scope: cleanScope });
          const serializedEnc = `${JSON.stringify(envelope, null, 2)}\n`;
          try {
            writeExclusiveViaTempLinkTracked(secretsPath, secretsRel, serializedEnc, ownedFiles, {
              mode: 0o600,
              _testHooks: _testHooks?.secretsFile || null,
            });
          } catch (err) {
            if (err && err.code === 'EEXIST') {
              throw makeError(
                'VAULT_SCOPE_IN_USE',
                `Isolated vault scope '${cleanScope}' already contains pre-existing secrets.enc; refusing to overwrite.`,
              );
            }
            throw err;
          }
        } else {
          // local-http: persist externalSecretsWritten=true BEFORE writing external secrets so local descriptor is never blindly deleted!
          externalSecretsWritten = true;
          if (useJournal) {
            providerDoc.externalSecretsWritten = true;
            providerDoc.ownedFiles = ownedFiles.map((f) => ({ relPath: f.relPath, dev: f.dev, ino: f.ino }));
            persistProviderDocChecked(providerFile, providerDoc, providerIdentity, ownedFiles, { _testHooks });
          }
          for (const [k, v] of Object.entries(cleanInitialEntries)) {
            await prov.setSecret(k, v);
          }
        }
      }

      if (typeof _testHooks?.afterInitialSecrets === 'function') {
        await _testHooks.afterInitialSecrets({ scopeDir, providerFile, secretsPath, ownedFiles });
      }

      if (useJournal) {
        providerDoc.externalSecretsWritten = externalSecretsWritten;
        providerDoc.ownedFiles = ownedFiles.map((f) => ({ relPath: f.relPath, dev: f.dev, ino: f.ino }));
        persistProviderDocChecked(providerFile, providerDoc, providerIdentity, ownedFiles, { _testHooks });
      }

      const st = await prov.status();
      const summary = redactVaultSummary(st, cleanScope);
      return {
        ...summary,
        ...(cleanOwner ? { ownerProfileId: cleanOwner } : {}),
        created: true,
        resumed: false,
        ...(useJournal
          ? {
              initOpId,
              generation,
              leaseToken: lease.leaseToken,
              journal: buildPublicJournalSnapshot(providerDoc),
            }
          : {}),
      };
    } catch (err) {
      if (lease) {
        try {
          releaseInitLeaseUnlocked({ homeReal, scope: cleanScope, initOpId, generation, leaseToken: lease.leaseToken });
        } catch {}
      }
      if (createOnly && !externalSecretsWritten) {
        let rollbackErr = null;
        try {
          rollbackOwnedFiles(scopeDir, ownedFiles, { createdScopeDir, homeReal });
        } catch (rbErr) {
          rollbackErr = rbErr;
        }
        if (rollbackErr) {
          // If the primary failure was already VAULT_IDENTITY_MISMATCH (refusing to overwrite a foreign provider.json),
          // preserve VAULT_IDENTITY_MISMATCH as the thrown error while still having cleaned up our other owned files!
          if (err && err.code === 'VAULT_IDENTITY_MISMATCH') {
            err.rollbackWarning = rollbackErr.message;
            throw err;
          }
          // Preserve rollback safety error (e.g. VAULT_ROLLBACK_IDENTITY_MISMATCH or VAULT_ROLLBACK_FOREIGN_FILES_PRESENT)
          rollbackErr.cause = err;
          throw rollbackErr;
        }
      } else if (createOnly && externalSecretsWritten) {
        const extErr = makeError(
          'VAULT_ROLLBACK_EXTERNAL_WRITTEN',
          `Init failed after writing external secrets to local-http vault scope '${cleanScope}'; refusing local descriptor rollback (${err instanceof Error ? err.message : String(err)}).`,
        );
        extErr.cause = err;
        throw extErr;
      }
      throw err;
    }
  });
}

// Atomic checked persistence for provider.json (replaces in-place O_TRUNC):
//   1. Runs strictly inside withVaultScopeLock.
//   2. Verifies current provider.json is non-symlink and matches expectedIdentity (dev, ino); mismatch -> VAULT_IDENTITY_MISMATCH.
//   3. Opens wx temp file provider.json.tmp.<pid>.<rand> (0600) and captures new (dev, ino) via fstatSync(tmpFd).
//   4. Updates provider.json's { relPath, dev: newDev, ino: newIno } inside doc.ownedFiles BEFORE serializing to tmpFd.
//   5. Validates full write (bytesWritten === buf.length), fsyncs & closes tmpFd.
//   6. Re-verifies lstatSync(providerFile) still matches old expectedIdentity, then atomically renames tmp -> providerFile.
//   7. Syncs memory expectedIdentity & ownedFiles ONLY after rename succeeds; on ENOSPC/short-write unlinks tmp by (newDev, newIno)
//      leaving the original provider.json 100% intact.
function persistProviderDocChecked(providerFile, doc, expectedIdentity = null, ownedFiles = null, { _testHooks = null } = {}) {
  const cur1 = fs.lstatSync(providerFile);
  if (cur1.isSymbolicLink() || !cur1.isFile()) {
    throw makeError('VAULT_SYMLINK_FORBIDDEN', `Refusing to overwrite symlink or non-file provider.json: ${providerFile}`);
  }
  const docOwned = Array.isArray(doc?.ownedFiles) ? doc.ownedFiles : [];
  const docProviderEntry = docOwned.find(
    (f) => f && typeof f === 'object' && (String(f.relPath || '').endsWith('/provider.json') || f.relPath === 'provider.json'),
  );
  const memProviderEntry = Array.isArray(ownedFiles)
    ? ownedFiles.find((f) => f && typeof f === 'object' && (f.path === providerFile || String(f.relPath || '').endsWith('/provider.json')))
    : null;
  const resolvedExpected =
    expectedIdentity && Number.isFinite(Number(expectedIdentity.dev)) && Number.isFinite(Number(expectedIdentity.ino))
      ? { dev: Number(expectedIdentity.dev), ino: Number(expectedIdentity.ino) }
      : memProviderEntry
        ? { dev: Number(memProviderEntry.dev), ino: Number(memProviderEntry.ino) }
        : docProviderEntry
          ? { dev: Number(docProviderEntry.dev), ino: Number(docProviderEntry.ino) }
          : { dev: Number(cur1.dev), ino: Number(cur1.ino) };

  if (Number(cur1.dev) !== resolvedExpected.dev || Number(cur1.ino) !== resolvedExpected.ino) {
    throw makeError(
      'VAULT_IDENTITY_MISMATCH',
      `Refusing to overwrite provider.json: file identity changed (expected dev=${resolvedExpected.dev}/ino=${resolvedExpected.ino}, got dev=${cur1.dev}/ino=${cur1.ino}).`,
    );
  }

  const parent = path.dirname(providerFile);
  const tmpPath = path.join(parent, `provider.json.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  let fd = -1;
  let tmpIdentity = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    const tmpStat = fs.fstatSync(fd);
    const newDev = Number(tmpStat.dev);
    const newIno = Number(tmpStat.ino);
    tmpIdentity = { dev: newDev, ino: newIno };

    // Update provider.json's own new (dev, ino) inside docToWrite.ownedFiles BEFORE serializing!
    const docToWrite = { ...doc };
    if (Array.isArray(doc.ownedFiles) && doc.ownedFiles.length > 0) {
      let updatedSelf = false;
      docToWrite.ownedFiles = doc.ownedFiles.map((f) => {
        if (f && typeof f === 'object' && (String(f.relPath || '').endsWith('/provider.json') || f.relPath === 'provider.json')) {
          updatedSelf = true;
          return { relPath: f.relPath, dev: newDev, ino: newIno };
        }
        return { relPath: f.relPath, dev: f.dev, ino: f.ino };
      });
      if (!updatedSelf && memProviderEntry?.relPath) {
        docToWrite.ownedFiles.push({ relPath: memProviderEntry.relPath, dev: newDev, ino: newIno });
      }
    }

    const serialized = `${JSON.stringify(docToWrite, null, 2)}\n`;
    writeAllSync(fd, serialized, {
      _testHooks: _testHooks?.providerPersist || _testHooks?.providerWrite || null,
      context: { providerFile, tmpPath, newDev, newIno },
    });
    fsyncStrict(fd, {
      _testHooks: _testHooks?.providerPersist || _testHooks?.providerWrite || null,
      context: { providerFile, tmpPath, newDev, newIno },
    });
    if (process.platform !== 'win32') {
      try { fs.fchmodSync(fd, 0o600); } catch {}
    }
    fs.closeSync(fd);
    fd = -1;

    if (typeof _testHooks?.beforeRenameProvider === 'function') {
      _testHooks.beforeRenameProvider({ providerFile, tmpPath, oldIdentity: resolvedExpected, newIdentity: tmpIdentity });
    }

    // Re-check provider.json still matches the old expectedIdentity right before renameSync!
    const cur2 = fs.lstatSync(providerFile);
    if (
      cur2.isSymbolicLink() ||
      !cur2.isFile() ||
      Number(cur2.dev) !== resolvedExpected.dev ||
      Number(cur2.ino) !== resolvedExpected.ino
    ) {
      throw makeError(
        'VAULT_IDENTITY_MISMATCH',
        `Refusing atomic rename over provider.json: file identity changed during staging (expected dev=${resolvedExpected.dev}/ino=${resolvedExpected.ino}, got dev=${cur2.dev}/ino=${cur2.ino}).`,
      );
    }

    fs.renameSync(tmpPath, providerFile);
    tmpIdentity = null; // rename succeeded; do not unlink!

    // Synchronize in-memory expectedIdentity, ownedFiles, and doc.ownedFiles ONLY after rename succeeds
    if (expectedIdentity && typeof expectedIdentity === 'object') {
      expectedIdentity.dev = newDev;
      expectedIdentity.ino = newIno;
    }
    if (Array.isArray(ownedFiles)) {
      for (let i = 0; i < ownedFiles.length; i += 1) {
        const entry = ownedFiles[i];
        if (entry && (entry.path === providerFile || String(entry.relPath || '').endsWith('/provider.json'))) {
          ownedFiles[i] = { ...entry, dev: newDev, ino: newIno };
        }
      }
    }
    if (docToWrite.ownedFiles) {
      doc.ownedFiles = docToWrite.ownedFiles;
    }
    return { dev: newDev, ino: newIno };
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
    if (tmpIdentity) {
      unlinkCheckedByIdentity(tmpPath, tmpIdentity.dev, tmpIdentity.ino);
    }
  }
}

function refreshOwnedFileIdentity(doc, relPath, identity) {
  if (!doc || typeof doc !== 'object' || !identity) return false;
  const dev = Number(identity.dev);
  const ino = Number(identity.ino);
  if (!Number.isFinite(dev) || !Number.isFinite(ino)) return false;
  const normRel = String(relPath || '').replace(/\\/g, '/');
  const ownedFiles = Array.isArray(doc.ownedFiles) ? [...doc.ownedFiles] : [];
  const idx = ownedFiles.findIndex((f) => f && typeof f === 'object' && String(f.relPath || '').replace(/\\/g, '/') === normRel);
  const entry = { relPath: normRel, dev, ino };
  if (idx >= 0) ownedFiles[idx] = entry;
  else ownedFiles.push(entry);
  doc.ownedFiles = ownedFiles;
  return true;
}

// Fixed GPT Pre-Review Fix 2 First-Sync Sequence:
//   1. Persist required local secrets (clouddive_api_token; archive_key ONLY when allowArchiveKeyInit === true)
//   2. Immediately read back & decrypt-verify all required secrets are readable
//   3. Mark remoteSecretsAttempted: true & steps.secretsPrepared: true in provider.json
//   4. Caller then runs sync_secrets with autoGenerateSecrets: false!
async function prepareInitSecrets({
  pluginHome,
  scope,
  initOpId,
  generation,
  leaseToken,
  userApiToken = '',
  passphrase = '',
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { providerFile, doc } = assertPendingScopeOwnershipUnlocked({
      homeReal,
      scope: cleanScope,
      initOpId,
      generation,
      leaseToken,
      allowReady: false,
    });
    const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
    const needArchiveKey = Boolean(doc.allowArchiveKeyInit);
    const requiredKeys = needArchiveKey ? ['clouddive_api_token', 'archive_key'] : ['clouddive_api_token'];

    const verifyReadable = async () => {
      for (const k of requiredKeys) {
        const r = await prov.readSecretStrict(k);
        if (r.state !== 'found' || !r.value || r.value.length < 16) {
          throw makeError(
            doc.remoteSecretsAttempted ? 'VAULT_SECRET_MISSING_AFTER_ATTEMPT' : 'VAULT_SECRET_VERIFY_FAILED',
            `Required secret '${k}' in vault scope '${cleanScope}' failed readback verification.`,
          );
        }
      }
    };

    // If remoteSecretsAttempted was ALREADY marked true, NEVER regenerate missing keys!
    if (doc.remoteSecretsAttempted === true) {
      await verifyReadable();
      return {
        ok: true,
        scope: cleanScope,
        alreadyAttempted: true,
        prepared: false,
        remoteSecretsAttempted: true,
        hasApiToken: true,
        hasArchiveKey: needArchiveKey,
        journal: buildPublicJournalSnapshot(doc),
      };
    }

    const scopeSub = path.join('vaults', cleanScope);
    const secretsRel = path.join(scopeSub, 'secrets.enc').replace(/\\/g, '/');
    const secretsPath = resolveConfinedPluginPath(homeReal, secretsRel, { allowedSubdir: scopeSub }).candidate;
    const secretsExistedBefore = fs.existsSync(secretsPath);

    const toWrite = {};
    for (const k of requiredKeys) {
      const cur = await prov.readSecretStrict(k).catch((err) => {
        if (err?.code === 'VAULT_SECRET_MISSING') return { state: 'missing' };
        throw err;
      });
      if (cur.state !== 'found') {
        if (k === 'clouddive_api_token' && typeof userApiToken === 'string' && userApiToken.trim().length >= 16) {
          toWrite[k] = userApiToken.trim();
        } else {
          toWrite[k] = crypto.randomBytes(24).toString('base64url');
        }
      }
    }

    if (Object.keys(toWrite).length > 0) {
      if (doc.mode === 'local-http' && !doc.externalSecretsWritten) {
        doc.externalSecretsWritten = true;
        doc.updatedAt = new Date().toISOString();
        persistProviderDocChecked(providerFile, doc);
      }
      let secretsIdentity = null;
      if (typeof prov.setSecrets === 'function') {
        const wRes = await prov.setSecrets(toWrite);
        if (wRes?.identity) secretsIdentity = wRes.identity;
      } else {
        for (const [k, v] of Object.entries(toWrite)) {
          const wRes = await prov.setSecret(k, v);
          if (wRes?.identity) secretsIdentity = wRes.identity;
        }
      }
      // Refresh secrets.enc (dev, ino) in ownedFiles directly from the written tmpFd fstatSync (even on replacement)!
      if (secretsIdentity) {
        refreshOwnedFileIdentity(doc, secretsRel, secretsIdentity);
      } else if (!secretsExistedBefore && fs.existsSync(secretsPath)) {
        const sSt = fs.lstatSync(secretsPath);
        refreshOwnedFileIdentity(doc, secretsRel, { dev: Number(sSt.dev), ino: Number(sSt.ino) });
      }
    }

    // Step 2: Immediately read back & decrypt-verify every required secret!
    await verifyReadable();

    // Step 3: Persist remoteSecretsAttempted: true AFTER local secrets are durably written & verified!
    doc.remoteSecretsAttempted = true;
    doc.remoteSideEffectOccurred = true;
    doc.steps = { ...(doc.steps || {}), secretsPrepared: true };
    doc.updatedAt = new Date().toISOString();
    persistProviderDocChecked(providerFile, doc);

    return {
      ok: true,
      scope: cleanScope,
      alreadyAttempted: false,
      prepared: true,
      remoteSecretsAttempted: true,
      hasApiToken: true,
      hasArchiveKey: needArchiveKey,
      journal: buildPublicJournalSnapshot(doc),
    };
  });
}

async function updateInitJournal({ pluginHome, scope, initOpId, generation, leaseToken, patch = {}, _testHooks = null } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { providerFile, doc } = assertPendingScopeOwnershipUnlocked({
      homeReal,
      scope: cleanScope,
      initOpId,
      generation,
      leaseToken,
      allowReady: false,
    });
    if (patch && typeof patch === 'object') {
      if (
        typeof patch.runnerRepoCreateState === 'string' &&
        ['not_needed', 'pending_create', 'attempted_unknown', 'confirmed_created'].includes(patch.runnerRepoCreateState)
      ) {
        doc.runnerRepoCreateState = patch.runnerRepoCreateState;
      }
      if (patch.remoteSideEffectOccurred === true) {
        doc.remoteSideEffectOccurred = true;
      }
      if (typeof patch.createdRunnerRepo === 'boolean') doc.createdRunnerRepo = patch.createdRunnerRepo;
      if (typeof patch.repoStableId === 'string' && patch.repoStableId.trim()) doc.repoStableId = patch.repoStableId.trim();
      if (typeof patch.emptyRepoConfirmed === 'boolean') doc.emptyRepoConfirmed = patch.emptyRepoConfirmed;
      if (typeof patch.targetBranch === 'string' && patch.targetBranch.trim()) doc.targetBranch = patch.targetBranch.trim();
      if (typeof patch.gitignoreStatus === 'string' && patch.gitignoreStatus.trim()) {
        doc.gitignoreStatus = patch.gitignoreStatus.trim().slice(0, 64);
      }
      if (
        typeof patch.runnerTemplateCommitOid === 'string' &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(patch.runnerTemplateCommitOid.trim())
      ) {
        doc.runnerTemplateCommitOid = patch.runnerTemplateCommitOid.trim().toLowerCase();
      }
      if (
        typeof patch.runnerTemplateSha === 'string' &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(patch.runnerTemplateSha.trim())
      ) {
        doc.runnerTemplateSha = patch.runnerTemplateSha.trim().toLowerCase();
      }
      if (typeof patch.remoteSecretsSyncUnknown === 'boolean') doc.remoteSecretsSyncUnknown = patch.remoteSecretsSyncUnknown;
      if (typeof patch.devcontainerWriteReconcileRequired === 'boolean') {
        doc.devcontainerWriteReconcileRequired = patch.devcontainerWriteReconcileRequired;
      }
      if (typeof patch.allowArchiveKeyInit === 'boolean' && !doc.remoteSecretsAttempted) {
        doc.allowArchiveKeyInit = patch.allowArchiveKeyInit;
      }
      if (patch.steps && typeof patch.steps === 'object') {
        doc.steps = { ...(doc.steps || {}) };
        for (const stepKey of [
          'runnerRepo',
          'secretsRepo',
          'secretsPrepared',
          'secretsSynced',
          'secretsManualRequired',
          'bootstrapped',
          'kvCommitted',
        ]) {
          if (typeof patch.steps[stepKey] === 'boolean') {
            doc.steps[stepKey] = patch.steps[stepKey];
          }
        }
      }
    }
    doc.updatedAt = new Date().toISOString();
    persistProviderDocChecked(providerFile, doc, null, null, { _testHooks });
    return { ok: true, scope: cleanScope, journal: buildPublicJournalSnapshot(doc) };
  });
}

async function reconcileDevcontainerJournal({
  pluginHome,
  scope,
  ownerProfileId,
  expectedRepo,
  expectedRepoStableId,
  expectedBranch,
  verifiedTemplateSha,
  expectedInitOpId = '',
  expectedGeneration = 0,
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanSha = typeof verifiedTemplateSha === 'string' ? verifiedTemplateSha.trim().toLowerCase() : '';
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(cleanSha)) {
    throw makeError('DEVCONTAINER_SHA_MISSING', `Invalid verifiedTemplateSha '${cleanSha || '<empty>'}'.`);
  }
  const wantOwner = String(ownerProfileId || '').trim();
  const wantRepoNorm = normLowerTrim(expectedRepo);
  const wantStableId = String(expectedRepoStableId || '').trim();
  const wantBranch = String(expectedBranch || 'main').trim() || 'main';
  if (!wantOwner || !wantRepoNorm || !wantStableId) {
    throw makeError('INVALID_ARGS', 'ownerProfileId, expectedRepo, and expectedRepoStableId are required for reconcileDevcontainerJournal.');
  }
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { providerFile, doc } = readScopeProviderDocRaw(homeReal, cleanScope);
    if (!doc || typeof doc !== 'object') {
      throw makeError('VAULT_SCOPE_NOT_FOUND', `Isolated vault scope '${cleanScope}' does not exist.`);
    }
    if (doc.initState !== 'pending') {
      throw makeError('VAULT_SCOPE_NOT_PENDING', `Isolated vault scope '${cleanScope}' is not in pending state (initState=${doc.initState || 'unknown'}).`);
    }
    const lease = readInitLeaseUnlocked(homeReal, cleanScope);
    if (lease && lease.doc) {
      const aliveOps = getAliveActiveOps(lease.doc);
      const ownerDead = isPidDead(lease.doc.ownerPid);
      const draining = Boolean(lease.doc.draining);
      const idleHandoverReady = aliveOps.length === 0 && (ownerDead || draining);
      const leaseAlive = (!ownerDead && !draining) || aliveOps.length > 0;
      if (aliveOps.length > 0 || (leaseAlive && !idleHandoverReady)) {
        throw makeError('VAULT_INIT_IN_PROGRESS', `Isolated vault scope '${cleanScope}' has an active init lease; refusing reconcile.`);
      }
    }
    if (expectedInitOpId && doc.initOpId !== expectedInitOpId) {
      throw makeError('INIT_OWNERSHIP_CONFLICT', `Journal initOpId mismatch on '${cleanScope}'.`);
    }
    if (Number.isSafeInteger(expectedGeneration) && expectedGeneration >= 1 && doc.generation !== expectedGeneration) {
      throw makeError('INIT_OWNERSHIP_CONFLICT', `Journal generation mismatch on '${cleanScope}'.`);
    }
    if (doc.ownerProfileId !== wantOwner) {
      throw makeError('INIT_OWNERSHIP_CONFLICT', `Owner profile mismatch on '${cleanScope}' (expected '${wantOwner}', got '${doc.ownerProfileId || ''}').`);
    }
    if (doc.boundBackend !== 'github') {
      throw makeError('INVALID_ARGS', `Scope '${cleanScope}' is not a GitHub init journal (backend=${doc.boundBackend || 'unknown'}).`);
    }
    if (normLowerTrim(doc.boundRepo) !== wantRepoNorm) {
      throw makeError('INIT_OWNERSHIP_CONFLICT', `Bound repo mismatch on '${cleanScope}' (expected '${wantRepoNorm}', got '${doc.boundRepo || ''}').`);
    }
    if (!doc.repoStableId || String(doc.repoStableId).trim() !== wantStableId) {
      throw makeError('REPO_STABLE_ID_MISMATCH', `Journal repoStableId mismatch on '${cleanScope}' (expected '${wantStableId}', got '${doc.repoStableId || '<missing>'}').`);
    }
    const docBranch = String(doc.targetBranch || 'main').trim() || 'main';
    if (docBranch !== wantBranch) {
      throw makeError('INIT_OWNERSHIP_CONFLICT', `Bound branch mismatch on '${cleanScope}' (expected '${wantBranch}', got '${docBranch}').`);
    }
    if (doc.devcontainerWriteReconcileRequired !== true) {
      if (
        doc.steps?.bootstrapped === true &&
        String(doc.runnerTemplateSha || '').trim().toLowerCase() === cleanSha
      ) {
        return {
          ok: true,
          reconciled: true,
          alreadyConverged: true,
          scope: cleanScope,
          runnerTemplateSha: cleanSha,
          journal: buildPublicJournalSnapshot(doc),
        };
      }
      throw makeError('DEVCONTAINER_NOT_IN_RECONCILE_STATE', `Scope '${cleanScope}' does not have devcontainerWriteReconcileRequired=true.`);
    }
    doc.devcontainerWriteReconcileRequired = false;
    doc.runnerTemplateSha = cleanSha;
    doc.steps = { ...(doc.steps || {}), bootstrapped: true };
    doc.updatedAt = new Date().toISOString();
    persistProviderDocChecked(providerFile, doc);
    return {
      ok: true,
      reconciled: true,
      scope: cleanScope,
      runnerTemplateSha: cleanSha,
      journal: buildPublicJournalSnapshot(doc),
    };
  });
}

async function markScopeReady({ pluginHome, scope, ownerProfileId, initOpId, generation, leaseToken, kvInitOpId } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { providerFile, doc, activeLease } = assertPendingScopeOwnershipUnlocked({
      homeReal,
      scope: cleanScope,
      initOpId,
      generation,
      leaseToken,
      allowReady: false,
    });
    if (activeLease && getAliveActiveOps(activeLease.doc).length > 0) {
      throw makeError(
        'VAULT_LEASE_OPERATION_STILL_ACTIVE',
        `Cannot mark scope '${cleanScope}' ready while ${getAliveActiveOps(activeLease.doc).length} active operation(s) are still running.`,
      );
    }
    if (ownerProfileId && doc.ownerProfileId && doc.ownerProfileId !== ownerProfileId) {
      throw makeError('INIT_OWNERSHIP_CONFLICT', `Owner profile mismatch on mark_scope_ready for '${cleanScope}'.`);
    }
    if (!kvInitOpId || kvInitOpId !== doc.initOpId) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Cannot mark scope '${cleanScope}' ready without matching committed KV initOpId.`,
      );
    }
    if (doc.devcontainerWriteReconcileRequired === true) {
      throw makeError(
        'DEVCONTAINER_RECONCILE_REQUIRED',
        `Cannot mark scope '${cleanScope}' ready while devcontainerWriteReconcileRequired is true.`,
      );
    }
    const secretsCompleted = Boolean(doc.steps?.secretsSynced || doc.steps?.secretsManualRequired);
    if (!secretsCompleted || !doc.steps?.bootstrapped || !doc.steps?.kvCommitted) {
      throw makeError(
        'INIT_INCOMPLETE_STEPS',
        `Cannot mark scope '${cleanScope}' ready before secretsSynced (or manual_sync_required), bootstrapped, and kvCommitted are all true.`,
      );
    }
    doc.initState = 'ready';
    doc.lastCompletedInitOpId = doc.initOpId;
    doc.readyAt = new Date().toISOString();
    doc.updatedAt = doc.readyAt;
    persistProviderDocChecked(providerFile, doc);
    releaseInitLeaseUnlocked({ homeReal, scope: cleanScope, initOpId, generation, leaseToken });
    return {
      ok: true,
      scope: cleanScope,
      initState: 'ready',
      lastCompletedInitOpId: doc.lastCompletedInitOpId,
      journal: buildPublicJournalSnapshot(doc),
    };
  });
}

async function commitVaultScope({ pluginHome, scope, ownerProfileId, initOpId, generation, leaseToken } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { doc: rawDoc } = readScopeProviderDocRaw(homeReal, cleanScope);
    if (!rawDoc || typeof rawDoc !== 'object') throw makeError('VAULT_SCOPE_NOT_FOUND', `Isolated vault scope '${cleanScope}' not found.`);
    if (rawDoc.initState !== 'pending') {
      throw makeError('VAULT_SCOPE_ALREADY_READY', `Vault scope '${cleanScope}' is not in pending state (initState='${rawDoc.initState || 'legacy'}').`);
    }
    if (rawDoc.createdRunnerRepo === true || (rawDoc.runnerRepoCreateState && rawDoc.runnerRepoCreateState !== 'not_needed')) {
      throw makeError('INIT_INCOMPLETE_STEPS', `Scope '${cleanScope}' requires full repo bootstrap completion via vault/mark_scope_ready.`);
    }
    const effGen = generation !== undefined && generation !== null && generation !== '' ? generation : rawDoc.generation;
    const { providerFile, doc, activeLease } = assertPendingScopeOwnershipUnlocked({
      homeReal, scope: cleanScope, initOpId, generation: effGen, leaseToken, allowReady: false,
    });
    if (activeLease && getAliveActiveOps(activeLease.doc).length > 0) {
      throw makeError('VAULT_LEASE_OPERATION_STILL_ACTIVE', `Cannot commit scope '${cleanScope}' while active operation(s) are still running.`);
    }
    if (ownerProfileId && doc.ownerProfileId && doc.ownerProfileId !== ownerProfileId) {
      throw makeError('INIT_OWNERSHIP_CONFLICT', `Owner profile mismatch on commit_scope for '${cleanScope}'.`);
    }
    const now = new Date().toISOString();
    doc.initState = 'ready';
    doc.lastCompletedInitOpId = doc.initOpId;
    doc.steps = { ...(doc.steps || {}), kvCommitted: true };
    doc.readyAt = now;
    doc.updatedAt = now;
    persistProviderDocChecked(providerFile, doc);
    releaseInitLeaseUnlocked({ homeReal, scope: cleanScope, initOpId, generation: effGen, leaseToken });
    return { ok: true, scope: cleanScope, initState: 'ready', lastCompletedInitOpId: doc.lastCompletedInitOpId, journal: buildPublicJournalSnapshot(doc) };
  });
}

async function rollbackVaultScope({ pluginHome, scope, ownerProfileId, initOpId, generation, leaseToken } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) {
    return { ok: true, scope: cleanScope, rolledBack: false };
  }
  return withVaultScopeLock({ pluginHome: homePath, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { doc } = readScopeProviderDocRaw(homeReal, cleanScope);
    if (!doc) {
      return { ok: true, scope: cleanScope, rolledBack: false };
    }
    if (doc.initState !== 'pending') {
      throw makeError(
        'VAULT_ROLLBACK_FORBIDDEN_READY',
        `Refusing automatic rollback of non-pending vault scope '${cleanScope}' (initState='${doc.initState || 'legacy'}').`,
      );
    }
    if (ownerProfileId && doc.ownerProfileId && doc.ownerProfileId !== ownerProfileId) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing rollback of scope '${cleanScope}': ownerProfileId mismatch.`,
      );
    }
    const effGen =
      generation !== undefined && generation !== null && generation !== ''
        ? generation
        : doc.runnerRepoCreateState === 'not_needed' && !doc.createdRunnerRepo
          ? doc.generation
          : generation;
    const { activeLease } = assertPendingScopeOwnershipUnlocked({
      homeReal,
      scope: cleanScope,
      initOpId,
      generation: effGen,
      leaseToken,
      allowReady: false,
    });
    if (activeLease && getAliveActiveOps(activeLease.doc).length > 0) {
      throw makeError(
        'VAULT_LEASE_OPERATION_STILL_ACTIVE',
        `Refusing rollback of scope '${cleanScope}' while active operations are still running.`,
      );
    }
    if (doc.remoteSideEffectOccurred === true) {
      throw makeError(
        'VAULT_ROLLBACK_REMOTE_TOUCHED',
        `Refusing automatic rollback of scope '${cleanScope}' after remoteSideEffectOccurred=true.`,
      );
    }
    if (doc.remoteSecretsAttempted === true) {
      throw makeError(
        'VAULT_ROLLBACK_REMOTE_TOUCHED',
        `Refusing automatic rollback of scope '${cleanScope}' after remoteSecretsAttempted=true.`,
      );
    }
    if (doc.externalSecretsWritten === true) {
      throw makeError(
        'VAULT_ROLLBACK_EXTERNAL_WRITTEN',
        `Refusing automatic rollback of scope '${cleanScope}' after externalSecretsWritten=true.`,
      );
    }
    const scopeSub = path.join('vaults', cleanScope);
    const { candidate: scopeDir } = resolveConfinedPluginPath(homeReal, scopeSub, { allowedSubdir: 'vaults' });
    const ownedFiles = Array.isArray(doc.ownedFiles) ? doc.ownedFiles : [];
    const rbRes = rollbackOwnedFiles(scopeDir, ownedFiles, {
      createdScopeDir: Boolean(doc.createdScopeDir),
      homeReal,
    });
    try {
      releaseInitLeaseUnlocked({ homeReal, scope: cleanScope, initOpId, generation: effGen, leaseToken });
    } catch {}
    return { ok: true, scope: cleanScope, rolledBack: true, removedCount: rbRes.removedCount };
  });
}

function hasExplicitInitLeaseParams({ initOpId, leaseToken } = {}) {
  return Boolean(
    (initOpId !== undefined && initOpId !== null && String(initOpId).trim() !== '') ||
      (leaseToken !== undefined && leaseToken !== null && String(leaseToken).trim() !== ''),
  );
}

async function setScopeSecret({ pluginHome, scope, key, value, passphrase, initOpId, generation, leaseToken } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanKey = assertNotProtectedChatKey(key);
  if (!KNOWN_SECRET_KEYS.includes(cleanKey)) {
    throw makeError('VAULT_INVALID_KEY', `Unsupported vault secret key '${cleanKey}'.`);
  }
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { providerFile, doc } = readScopeProviderDocRaw(homeReal, cleanScope);
    if (doc && doc.initState === 'pending') {
      assertPendingScopeOwnershipUnlocked({ homeReal, scope: cleanScope, initOpId, generation, leaseToken, allowReady: false });
    } else if (hasExplicitInitLeaseParams({ initOpId, leaseToken })) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing vault/set_secret on scope '${cleanScope}': stale initOpId/leaseToken cannot be used after scope is '${doc?.initState || 'ready'}'.`,
      );
    }
    const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
    const wRes = await prov.setSecret(cleanKey, value);
    if (doc && doc.initState === 'pending' && wRes?.identity) {
      const secretsRel = path.join('vaults', cleanScope, 'secrets.enc').replace(/\\/g, '/');
      if (refreshOwnedFileIdentity(doc, secretsRel, wRes.identity)) {
        doc.updatedAt = new Date().toISOString();
        persistProviderDocChecked(providerFile, doc);
      }
    }
    const st = await prov.status();
    return {
      ...redactVaultSummary(st, cleanScope),
      updatedKey: cleanKey,
    };
  });
}

async function deleteScopeSecret({ pluginHome, scope, key, passphrase, initOpId, generation, leaseToken } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanKey = assertNotProtectedChatKey(key);
  if (!KNOWN_SECRET_KEYS.includes(cleanKey)) {
    throw makeError('VAULT_INVALID_KEY', `Unsupported vault secret key '${cleanKey}'.`);
  }
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: false }, async ({ homeReal }) => {
    const { providerFile, doc } = readScopeProviderDocRaw(homeReal, cleanScope);
    if (doc && doc.initState === 'pending') {
      assertPendingScopeOwnershipUnlocked({ homeReal, scope: cleanScope, initOpId, generation, leaseToken, allowReady: false });
    } else if (hasExplicitInitLeaseParams({ initOpId, leaseToken })) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing vault/delete_secret on scope '${cleanScope}': stale initOpId/leaseToken cannot be used after scope is '${doc?.initState || 'ready'}'.`,
      );
    }
    const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
    const dRes = await prov.deleteSecret(cleanKey);
    if (doc && doc.initState === 'pending' && dRes?.identity) {
      const secretsRel = path.join('vaults', cleanScope, 'secrets.enc').replace(/\\/g, '/');
      if (refreshOwnedFileIdentity(doc, secretsRel, dRes.identity)) {
        doc.updatedAt = new Date().toISOString();
        persistProviderDocChecked(providerFile, doc);
      }
    }
    const st = await prov.status();
    return {
      ...redactVaultSummary(st, cleanScope),
      deletedKey: cleanKey,
    };
  });
}

function deleteVaultScopeManual({ pluginHome, scope } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) {
    return { ok: true, scope: cleanScope, deleted: false };
  }
  const homeReal = fs.realpathSync(homePath);
  const scopeSub = path.join('vaults', cleanScope);
  const { candidate: scopeDir } = resolveConfinedPluginPath(homeReal, scopeSub, { allowedSubdir: 'vaults' });
  if (!fs.existsSync(scopeDir)) {
    return { ok: true, scope: cleanScope, deleted: false };
  }
  fs.rmSync(scopeDir, { recursive: true, force: true });
  try {
    const leasePath = getInitLeasePath(homeReal, cleanScope);
    if (fs.existsSync(leasePath)) fs.unlinkSync(leasePath);
  } catch {}
  return { ok: true, scope: cleanScope, deleted: true, manual: true };
}

function deleteVaultScope({ pluginHome, scope } = {}) {
  return deleteVaultScopeManual({ pluginHome, scope });
}

async function listVaultScopes({ pluginHome, hostSecrets = null, passphrase } = {}) {
  const homePath = resolvePluginHomePath(pluginHome);
  const results = [];

  // 1. Default global scope first
  try {
    const defProv = createVaultProvider({ pluginHome: homePath, scope: DEFAULT_VAULT_SCOPE, passphrase });
    results.push(redactVaultSummary(await defProv.status(hostSecrets), DEFAULT_VAULT_SCOPE));
  } catch (err) {
    results.push(
      redactVaultSummary(
        {
          ok: false,
          scope: DEFAULT_VAULT_SCOPE,
          provider: 'local-vault',
          mode: 'invalid',
          healthy: false,
          keys: emptyKeysMap(false),
          detail: err instanceof Error ? err.message : String(err),
        },
        DEFAULT_VAULT_SCOPE,
      ),
    );
  }

  // 2. Enumerate isolated scopes under vaults/
  try {
    if (fs.existsSync(homePath)) {
      const homeLstat = fs.lstatSync(homePath);
      if (!homeLstat.isSymbolicLink() && homeLstat.isDirectory()) {
        const homeReal = fs.realpathSync(homePath);
        const vaultsDir = path.join(homeReal, 'vaults');
        if (fs.existsSync(vaultsDir) && !fs.lstatSync(vaultsDir).isSymbolicLink() && fs.lstatSync(vaultsDir).isDirectory()) {
          const entries = fs
            .readdirSync(vaultsDir, { withFileTypes: true })
            .filter((d) => !d.name.startsWith('.') && d.name !== DEFAULT_VAULT_SCOPE)
            .sort((a, b) => a.name.localeCompare(b.name));

          for (const entry of entries) {
            const name = entry.name;
            if (!ISOLATED_SCOPE_RE.test(name)) continue;
            if (entry.isSymbolicLink()) {
              results.push(
                redactVaultSummary(
                  {
                    ok: false,
                    scope: name,
                    provider: 'local-vault',
                    mode: 'invalid',
                    healthy: false,
                    keys: emptyKeysMap(false),
                    detail: 'Symlink vault scope directory is forbidden',
                  },
                  name,
                ),
              );
              continue;
            }
            if (!entry.isDirectory()) continue;
            try {
              const isoProv = createVaultProvider({ pluginHome: homeReal, scope: name });
              results.push(redactVaultSummary(await isoProv.status(), name));
            } catch (err) {
              results.push(
                redactVaultSummary(
                  {
                    ok: false,
                    scope: name,
                    provider: 'local-vault',
                    mode: 'invalid',
                    healthy: false,
                    keys: emptyKeysMap(false),
                    detail: err instanceof Error ? err.message : String(err),
                  },
                  name,
                ),
              );
            }
          }
        }
      }
    }
  } catch {}

  return results;
}

async function getPluginHomeStatus({ pluginHome, ensureInit = false, pluginVersion = DEFAULT_PLUGIN_VERSION, hostSecrets = null, passphrase } = {}) {
  const homePath = resolvePluginHomePath(pluginHome);
  if (ensureInit) {
    initPluginHome({ pluginHome: homePath, pluginVersion });
  }

  let initialized = false;
  let permissionsOk = false;
  let schemaVersion = PLUGIN_HOME_SCHEMA_VERSION;
  let profileCount = 0;
  let resolvedPath = homePath;
  let initError = '';

  try {
    if (fs.existsSync(homePath)) {
      const homeLstat = fs.lstatSync(homePath);
      if (homeLstat.isSymbolicLink() || !homeLstat.isDirectory()) {
        throw makeError('VAULT_SYMLINK_FORBIDDEN', 'Plugin home must be a real directory (not a symlink).');
      }
      resolvedPath = fs.realpathSync(homePath);
      const manifestPath = resolveConfinedPluginPath(resolvedPath, 'manifest.json').candidate;
      const profilesDir = resolveConfinedPluginPath(resolvedPath, 'profiles').candidate;
      const stateDir = resolveConfinedPluginPath(resolvedPath, 'state').candidate;

      const vaultsDir = resolveConfinedPluginPath(resolvedPath, 'vaults').candidate;
      const defaultScopeDir = resolveConfinedPluginPath(resolvedPath, path.join('vaults', DEFAULT_VAULT_SCOPE)).candidate;
      const v2ProviderPath = resolveConfinedPluginPath(
        resolvedPath,
        path.join('vaults', DEFAULT_VAULT_SCOPE, 'provider.json'),
        { allowedSubdir: path.join('vaults', DEFAULT_VAULT_SCOPE) },
      ).candidate;

      const legacyVaultDir = resolveConfinedPluginPath(resolvedPath, 'vault').candidate;
      const legacyProviderPath = resolveConfinedPluginPath(
        resolvedPath,
        path.join('vault', 'provider.json'),
        { allowedSubdir: 'vault' },
      ).candidate;

      const hasV2Layout = fs.existsSync(vaultsDir) && fs.existsSync(defaultScopeDir) && fs.existsSync(v2ProviderPath);
      const hasV1Layout = fs.existsSync(legacyVaultDir) && fs.existsSync(legacyProviderPath);

      initialized =
        fs.existsSync(manifestPath) &&
        fs.existsSync(profilesDir) &&
        fs.existsSync(stateDir) &&
        (hasV2Layout || hasV1Layout);

      if (initialized) {
        const basePerms =
          checkPosixMode(resolvedPath, 0o700) &&
          checkPosixMode(profilesDir, 0o700) &&
          checkPosixMode(stateDir, 0o700) &&
          checkPosixMode(manifestPath, 0o600);
        const vaultPerms = hasV2Layout
          ? checkPosixMode(vaultsDir, 0o700) &&
            checkPosixMode(defaultScopeDir, 0o700) &&
            checkPosixMode(v2ProviderPath, 0o600)
          : checkPosixMode(legacyVaultDir, 0o700) && checkPosixMode(legacyProviderPath, 0o600);
        permissionsOk = basePerms && vaultPerms;

        const mDoc = readJsonConfined(resolvedPath, 'manifest.json');
        if (Number.isInteger(mDoc?.schemaVersion)) schemaVersion = mDoc.schemaVersion;

        const pDoc = readJsonConfined(resolvedPath, path.join('profiles', 'index.json'), { allowedSubdir: 'profiles' });
        if (Array.isArray(pDoc?.profiles)) profileCount = pDoc.profiles.length;
      }
    }
  } catch (err) {
    initError = err instanceof Error ? err.message : String(err);
  }

  const scopes = await listVaultScopes({ pluginHome: resolvedPath, hostSecrets, passphrase });
  const defaultVault = scopes[0] || redactVaultSummary({ ok: false, healthy: false }, DEFAULT_VAULT_SCOPE);

  return {
    ok: !initError,
    path: resolvedPath,
    envOverrideActive: Boolean(String(process.env.CLOUDDIVE_PLUGIN_HOME || '').trim()),
    initialized,
    permissionsOk,
    schemaVersion,
    defaultVaultScope: DEFAULT_VAULT_SCOPE,
    profileCount,
    activeVaultProvider: defaultVault.provider,
    vaultMode: defaultVault.mode,
    vaultHealthy: defaultVault.healthy,
    vault: defaultVault,
    scopes,
    isolatedScopeCount: scopes.filter((s) => !s.isDefault).length,
    ...(initError ? { error: initError } : {}),
  };
}

// ---------------------------------------------------------------------------
// Dedicated Atomic Single-Key v2 AI Chat Key Bundle & Per-Scope Push Gate State
// Format: chat_api_key_bundle = {"v":2,"keyGen":<int>,"apiKey":"<key>","provider":"<provider>","baseUrl":"<strictUrl>"}
// Non-file backends (local-http / exec-bridge) rely on backend single-key atomic whole-value replacement
// and enforce persisted write-intent (.chat-key-state.json) + readback verification.
// Legacy split chat_api_key without a valid v2 bundle is NEVER pushed (CHAT_KEY_ORIGIN_UNVERIFIED).
// ---------------------------------------------------------------------------

function parseAndValidateChatBundle(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw makeError('VAULT_CORRUPT_BUNDLE', 'AI chat key bundle is empty or not a string.');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw makeError('VAULT_CORRUPT_BUNDLE', 'AI chat key bundle is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeError('VAULT_CORRUPT_BUNDLE', 'AI chat key bundle must be a JSON object.');
  }
  if (parsed.v !== 2) {
    throw makeError('VAULT_CORRUPT_BUNDLE', `Unsupported AI chat key bundle version '${String(parsed.v)}'.`);
  }
  if (!Number.isSafeInteger(parsed.keyGen) || parsed.keyGen < 1) {
    throw makeError('VAULT_CORRUPT_BUNDLE', 'AI chat key bundle is missing a valid positive integer keyGen.');
  }
  const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
  if (!apiKey || /[\r\n\0]/.test(apiKey) || apiKey.length > 512) {
    throw makeError('VAULT_CORRUPT_BUNDLE', 'AI chat key bundle contains an invalid apiKey.');
  }
  const provider = typeof parsed.provider === 'string' ? parsed.provider.trim().toLowerCase() : '';
  if (!ALLOWED_AI_PROVIDERS.has(provider) || provider === 'cnb') {
    throw makeError('VAULT_CORRUPT_BUNDLE', `AI chat key bundle contains unsupported provider '${provider}'.`);
  }
  let normalizedBaseUrl;
  try {
    normalizedBaseUrl = validateStrictAiBaseUrl(parsed.baseUrl, { allowEmpty: false });
  } catch (err) {
    throw makeError('VAULT_CORRUPT_BUNDLE', `AI chat key bundle contains invalid baseUrl: ${err.message}`);
  }
  if (normalizedBaseUrl !== parsed.baseUrl) {
    throw makeError('VAULT_CORRUPT_BUNDLE', 'AI chat key bundle baseUrl is not strictly normalized.');
  }
  return {
    v: 2,
    keyGen: parsed.keyGen,
    apiKey,
    provider,
    baseUrl: normalizedBaseUrl,
  };
}

function defaultChatKeyState() {
  return {
    schemaVersion: 2,
    clearSeq: 0,
    clearVerified: true,
    lastKeyGen: 0,
    minKeyGen: 0,
    blocked: false,
    blockedReason: '',
    lastVerifiedSaveOpId: '',
    lastVerifiedKeyGen: 0,
    pendingOpId: '',
    unverifiedWrite: false,
    unverified: false,
    unverifiedOp: '',
    unverifiedErrorCode: '',
    unverifiedError: '',
    updatedAt: 0,
  };
}

function resolveChatKeyStatePath(homeReal, scope) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const scopeSub = path.join('vaults', cleanScope);
  const rel = path.join(scopeSub, CHAT_KEY_STATE_FILENAME);
  return resolveConfinedPluginPath(homeReal, rel, { allowedSubdir: scopeSub }).candidate;
}

function readChatKeyState({ pluginHome, scope = DEFAULT_VAULT_SCOPE } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) return defaultChatKeyState();
  const homeReal = fs.realpathSync(homePath);
  const statePath = resolveChatKeyStatePath(homeReal, cleanScope);
  if (!fs.existsSync(statePath)) return defaultChatKeyState();
  try {
    const scopeSub = path.join('vaults', cleanScope);
    const doc = readJsonConfined(homeReal, path.join(scopeSub, CHAT_KEY_STATE_FILENAME), { allowedSubdir: scopeSub });
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return {
        ...defaultChatKeyState(),
        unverified: true,
        unverifiedOp: 'state',
        unverifiedErrorCode: 'VAULT_CORRUPT_STATE',
        unverifiedError: 'Corrupt chat key state metadata.',
      };
    }
    const clearSeqVal = Number.isSafeInteger(doc.clearSeq) && doc.clearSeq >= 0 ? doc.clearSeq : 0;
    const clearVerifiedVal =
      typeof doc.clearVerified === 'boolean'
        ? doc.clearVerified
        : !(Boolean(doc.unverified) && doc.unverifiedOp === 'clear');
    return {
      schemaVersion: 2,
      clearSeq: clearSeqVal,
      clearVerified: clearVerifiedVal,
      lastKeyGen: Number.isSafeInteger(doc.lastKeyGen) && doc.lastKeyGen >= 0 ? doc.lastKeyGen : 0,
      minKeyGen: Number.isSafeInteger(doc.minKeyGen) && doc.minKeyGen >= 0 ? doc.minKeyGen : 0,
      blocked: Boolean(doc.blocked),
      blockedReason: typeof doc.blockedReason === 'string' ? doc.blockedReason : '',
      lastVerifiedSaveOpId: typeof doc.lastVerifiedSaveOpId === 'string' ? doc.lastVerifiedSaveOpId : '',
      lastVerifiedKeyGen: Number.isSafeInteger(doc.lastVerifiedKeyGen) && doc.lastVerifiedKeyGen >= 0 ? doc.lastVerifiedKeyGen : 0,
      pendingOpId: typeof doc.pendingOpId === 'string' ? doc.pendingOpId : '',
      unverifiedWrite: Boolean(doc.unverifiedWrite),
      unverified: Boolean(doc.unverified || doc.unverifiedWrite),
      unverifiedOp: typeof doc.unverifiedOp === 'string' ? doc.unverifiedOp : '',
      unverifiedErrorCode: typeof doc.unverifiedErrorCode === 'string' ? doc.unverifiedErrorCode : '',
      unverifiedError: typeof doc.unverifiedError === 'string' ? doc.unverifiedError : '',
      updatedAt: Number.isFinite(Number(doc.updatedAt)) ? Number(doc.updatedAt) : 0,
    };
  } catch (err) {
    return {
      ...defaultChatKeyState(),
      unverified: true,
      unverifiedOp: 'state',
      unverifiedErrorCode: 'VAULT_CORRUPT_STATE',
      unverifiedError: err instanceof Error ? err.message : String(err),
    };
  }
}

function writeChatKeyStateUnlocked(homeReal, scope, state) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const statePath = resolveChatKeyStatePath(homeReal, cleanScope);
  const doc = {
    schemaVersion: 2,
    clearSeq: Number.isSafeInteger(state.clearSeq) && state.clearSeq >= 0 ? state.clearSeq : 0,
    clearVerified: state.clearVerified !== false,
    lastKeyGen: Number.isSafeInteger(state.lastKeyGen) && state.lastKeyGen >= 0 ? state.lastKeyGen : 0,
    minKeyGen: Number.isSafeInteger(state.minKeyGen) && state.minKeyGen >= 0 ? state.minKeyGen : 0,
    blocked: Boolean(state.blocked),
    blockedReason: String(state.blockedReason || '').slice(0, 128),
    lastVerifiedSaveOpId: String(state.lastVerifiedSaveOpId || '').slice(0, 128),
    lastVerifiedKeyGen: Number.isSafeInteger(state.lastVerifiedKeyGen) && state.lastVerifiedKeyGen >= 0 ? state.lastVerifiedKeyGen : 0,
    pendingOpId: String(state.pendingOpId || '').slice(0, 128),
    unverifiedWrite: Boolean(state.unverifiedWrite),
    unverified: Boolean(state.unverified || state.unverifiedWrite),
    unverifiedOp: String(state.unverifiedOp || '').slice(0, 32),
    unverifiedErrorCode: String(state.unverifiedErrorCode || '').slice(0, 64),
    unverifiedError: String(state.unverifiedError || '').slice(0, 200),
    updatedAt: Date.now(),
  };
  writeFileAtomicStrict(statePath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  return doc;
}

function resolveChatKeyVaultProvider({
  pluginHome,
  scope = DEFAULT_VAULT_SCOPE,
  passphrase = '',
  autoInitMasterKey = false,
  pluginVersion = DEFAULT_PLUGIN_VERSION,
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const homePath = resolvePluginHomePath(pluginHome);

  if (cleanScope !== DEFAULT_VAULT_SCOPE) {
    // STRICT FAIL-CLOSED: isolated scope must already exist under vaults/<scope>/; NEVER fall back to default!
    return {
      scope: cleanScope,
      provider: createVaultProvider({ pluginHome: homePath, scope: cleanScope, passphrase }),
      exists: true,
    };
  }

  // Default global scope: if user configured a custom local-vault in vaults/default/provider.json, reuse it.
  if (fs.existsSync(homePath)) {
    const desc = loadProviderDescriptor(homePath, DEFAULT_VAULT_SCOPE);
    if (desc.provider === 'local-vault') {
      return {
        scope: DEFAULT_VAULT_SCOPE,
        provider: createVaultProvider({ pluginHome: homePath, scope: DEFAULT_VAULT_SCOPE, passphrase }),
        exists: true,
      };
    }
  }

  // Otherwise use the default scope's own encrypted local file: ~/.clouddive-plugin/vaults/default/secrets.enc
  const scopeSub = path.join('vaults', DEFAULT_VAULT_SCOPE);
  const secretsRel = path.join(scopeSub, 'secrets.enc').replace(/\\/g, '/');
  const keyRel = path.join(scopeSub, '.master.key').replace(/\\/g, '/');

  if (autoInitMasterKey) {
    const initRes = initPluginHome({ pluginHome: homePath, pluginVersion });
    const homeReal = initRes.path;
    const { candidate: scopeDir } = resolveConfinedPluginPath(homeReal, scopeSub, { allowedSubdir: 'vaults' });
    ensureDirStrict(scopeDir, 0o700);
    if (!passphrase) {
      const { candidate: keyFilePath } = resolveConfinedPluginPath(homeReal, keyRel, { allowedSubdir: scopeSub });
      if (!fs.existsSync(keyFilePath)) {
        const randomMasterKey = crypto.randomBytes(32).toString('base64url');
        writeFileAtomicStrict(keyFilePath, `${randomMasterKey}\n`, 0o600);
      } else if (!checkPosixMode(keyFilePath, 0o600)) {
        fs.chmodSync(keyFilePath, 0o600);
      }
    }
    return {
      scope: DEFAULT_VAULT_SCOPE,
      provider: createFileEncryptedVaultProvider(
        homeReal,
        {
          scope: DEFAULT_VAULT_SCOPE,
          provider: 'local-vault',
          mode: 'file-encrypted',
          file: secretsRel,
          ...(passphrase ? {} : { keyFile: keyRel }),
        },
        { scope: DEFAULT_VAULT_SCOPE, passphrase },
      ),
      exists: true,
    };
  }

  if (!fs.existsSync(homePath)) {
    return { scope: DEFAULT_VAULT_SCOPE, provider: null, exists: false };
  }
  const homeReal = fs.realpathSync(homePath);
  const { candidate: secretsPath } = resolveConfinedPluginPath(homeReal, secretsRel, { allowedSubdir: scopeSub });
  if (!fs.existsSync(secretsPath)) {
    return { scope: DEFAULT_VAULT_SCOPE, provider: null, exists: false };
  }
  return {
    scope: DEFAULT_VAULT_SCOPE,
    provider: createFileEncryptedVaultProvider(
      homeReal,
      {
        scope: DEFAULT_VAULT_SCOPE,
        provider: 'local-vault',
        mode: 'file-encrypted',
        file: secretsRel,
        ...(passphrase ? {} : { keyFile: keyRel }),
      },
      { scope: DEFAULT_VAULT_SCOPE, passphrase },
    ),
    exists: true,
  };
}

const FORBIDDEN_SET_CHAT_KEY_PARAMS = Object.freeze(['clearSeq']);
const FORBIDDEN_CLEAR_CHAT_KEY_PARAMS = Object.freeze([
  'expectedClearSeq',
  'keyGen',
  'saveOpId',
  'apiKey',
  'value',
  'secret',
  'provider',
  'baseUrl',
  'modelBaseUrl',
  'aiBaseUrl',
  'model',
  'visionModel',
  'chatConfig',
]);

function assertNoForbiddenChatKeyParams(rawParams, forbiddenKeys, opName) {
  if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) return;
  for (const k of forbiddenKeys) {
    if (Object.prototype.hasOwnProperty.call(rawParams, k)) {
      throw makeError(
        'INVALID_CHAT_KEY_PARAMS',
        `${opName} forbids mixed/disallowed parameter '${k}'.`,
      );
    }
  }
}

async function setChatApiKey(rawParams = {}) {
  assertNoForbiddenChatKeyParams(rawParams, FORBIDDEN_SET_CHAT_KEY_PARAMS, 'setChatApiKey');
  const {
    pluginHome,
    scope = DEFAULT_VAULT_SCOPE,
    apiKey,
    provider: originProvider = '',
    baseUrl: originBaseUrl = '',
    minKeyGen = 0,
    expectedClearSeq = undefined,
    saveOpId = '',
    keyGen = undefined,
    passphrase,
    pluginVersion = DEFAULT_PLUGIN_VERSION,
    initOpId,
    generation,
    leaseToken,
  } = rawParams && typeof rawParams === 'object' ? rawParams : {};
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const cleanProvider = String(originProvider ?? '').trim().toLowerCase();
  if (!cleanProvider || !ALLOWED_AI_PROVIDERS.has(cleanProvider)) {
    throw makeError('VAULT_INVALID_VALUE', `Unsupported or missing AI provider '${cleanProvider}'.`);
  }
  if (cleanProvider === 'cnb') {
    throw makeError(
      'CHAT_PROVIDER_NO_MANUAL_KEY',
      "Provider 'cnb' uses pipeline built-in AI Credits and forbids saving a manual API key.",
    );
  }
  const val = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!val || /[\r\n\0]/.test(val) || val.length > 512) {
    throw makeError('VAULT_INVALID_VALUE', 'AI API key must be a non-empty single-line string (<= 512 chars).');
  }

  const rawBase = originBaseUrl === undefined || originBaseUrl === null ? '' : originBaseUrl;
  let resolvedBase;
  if (cleanProvider === 'custom') {
    resolvedBase = validateStrictAiBaseUrl(rawBase, {
      allowEmpty: false,
      emptyErrorCode: 'CUSTOM_BASE_URL_REQUIRED',
    });
  } else if (typeof rawBase === 'string' && rawBase.length > 0) {
    resolvedBase = validateStrictAiBaseUrl(rawBase, { allowEmpty: false });
  } else {
    resolvedBase = validateStrictAiBaseUrl(resolveDefaultProviderBaseUrl(cleanProvider), { allowEmpty: false });
  }

  if (typeof expectedClearSeq !== 'number' || !Number.isSafeInteger(expectedClearSeq) || expectedClearSeq < 0) {
    throw makeError('INVALID_ARGUMENT', 'setChatApiKey requires non-negative safe integer expectedClearSeq.');
  }
  if (typeof minKeyGen !== 'number' || !Number.isSafeInteger(minKeyGen) || minKeyGen < 0) {
    throw makeError('INVALID_ARGUMENT', 'setChatApiKey requires non-negative safe integer minKeyGen.');
  }
  if (typeof keyGen !== 'number' || !Number.isSafeInteger(keyGen) || keyGen < 1) {
    throw makeError('INVALID_ARGUMENT', 'setChatApiKey requires positive safe integer keyGen (> 0).');
  }
  if (typeof saveOpId !== 'string' || !saveOpId.trim() || saveOpId.trim().length > 128 || /[\r\n\0]/.test(saveOpId)) {
    throw makeError('INVALID_ARGUMENT', 'setChatApiKey requires non-empty single-line string saveOpId.');
  }
  const reqExpectedClearSeq = expectedClearSeq;
  const callerMin = minKeyGen;
  const reqKeyGen = keyGen;
  const effectiveSaveOpId = saveOpId.trim();

  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: true }, async ({ homeReal }) => {
    let pendingProviderCtx = null;
    if (cleanScope !== DEFAULT_VAULT_SCOPE) {
      const { providerFile, doc } = readScopeProviderDocRaw(homeReal, cleanScope);
      if (doc && doc.initState === 'pending') {
        assertPendingScopeOwnershipUnlocked({ homeReal, scope: cleanScope, initOpId, generation, leaseToken, allowReady: false });
        pendingProviderCtx = { providerFile, doc };
      } else if (hasExplicitInitLeaseParams({ initOpId, leaseToken })) {
        throw makeError(
          'INIT_OWNERSHIP_CONFLICT',
          `Refusing vault/set_chat_api_key on scope '${cleanScope}': stale initOpId/leaseToken cannot be used after scope is '${doc?.initState || 'ready'}'.`,
        );
      }
    } else if (hasExplicitInitLeaseParams({ initOpId, leaseToken })) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing vault/set_chat_api_key on default scope with stale initOpId/leaseToken.`,
      );
    }

    const { provider } = resolveChatKeyVaultProvider({
      pluginHome: homeReal,
      scope: cleanScope,
      passphrase,
      autoInitMasterKey: true,
      pluginVersion,
    });
    const prevState = readChatKeyState({ pluginHome: homeReal, scope: cleanScope });
    const effectiveMin = Math.max(prevState.minKeyGen || 0, callerMin);

    // Source-level Worker fencing BEFORE touching ANY backend:
    // Strictly require expectedClearSeq === state.clearSeq (neither behind nor ahead),
    // require prior clear to be verified complete (clearVerified !== false),
    // and reject stale keyGen < effectiveMin or superseded by newer verified save!
    const curClearSeq = prevState.clearSeq || 0;
    if (reqExpectedClearSeq < curClearSeq) {
      throw makeError(
        'CHAT_KEY_STALE_SAVE_REJECTED',
        `Stale AI key save rejected in scope '${cleanScope}': expectedClearSeq (${reqExpectedClearSeq}) < current clearSeq (${curClearSeq}).`,
      );
    }
    if (reqExpectedClearSeq > curClearSeq) {
      throw makeError(
        'CHAT_KEY_CLEAR_PENDING_REPLAY',
        `AI key save rejected in scope '${cleanScope}': expectedClearSeq (${reqExpectedClearSeq}) > Worker clearSeq (${curClearSeq}); replay pending clear first.`,
      );
    }
    if ((prevState.clearSeq || 0) > 0 && prevState.clearVerified === false) {
      throw makeError(
        'CHAT_KEY_CLEAR_UNVERIFIED',
        `AI key save rejected in scope '${cleanScope}': prior clear (clearSeq=${prevState.clearSeq}) is not yet verified complete; replay clear first.`,
      );
    }
    if (reqKeyGen < effectiveMin) {
      throw makeError(
        'CHAT_KEY_STALE_SAVE_REJECTED',
        `Stale AI key save rejected in scope '${cleanScope}': keyGen (${reqKeyGen}) < required minKeyGen (${effectiveMin}).`,
      );
    }
    if ((prevState.lastVerifiedKeyGen || 0) >= reqKeyGen) {
      throw makeError(
        'CHAT_KEY_STALE_SAVE_REJECTED',
        `Stale AI key save rejected in scope '${cleanScope}': newer verified save already committed (lastVerifiedKeyGen=${prevState.lastVerifiedKeyGen} >= keyGen=${reqKeyGen}).`,
      );
    }

    const nextKeyGen = reqKeyGen;

    // If a prior external backend write left unverifiedWrite=true, read back BEFORE handoff so we never
    // overwrite a newer committed bundle from an unknown-outcome prior write!
    if (provider.mode !== 'file-encrypted' && prevState.unverifiedWrite) {
      let preCheck;
      try {
        preCheck = await provider.readSecretStrict(CHAT_KEY_BUNDLE_KEY);
      } catch (preErr) {
        const msg = preErr instanceof Error ? preErr.message : String(preErr);
        throw makeError('VAULT_WRITE_UNVERIFIED', `External vault pre-write reconciliation failed: ${msg}`);
      }
      if (preCheck.state === 'found') {
        const existingBundle = parseAndValidateChatBundle(preCheck.value);
        if (existingBundle.keyGen >= nextKeyGen) {
          writeChatKeyStateUnlocked(homeReal, cleanScope, {
            ...prevState,
            lastKeyGen: Math.max(prevState.lastKeyGen || 0, existingBundle.keyGen),
            lastVerifiedKeyGen: Math.max(prevState.lastVerifiedKeyGen || 0, existingBundle.keyGen),
          });
          throw makeError(
            'CHAT_KEY_STALE_SAVE_REJECTED',
            `Stale AI key save rejected after unverifiedWrite reconciliation: backend already holds newer keyGen (${existingBundle.keyGen} >= ${nextKeyGen}).`,
          );
        }
      }
    }

    const bundleObj = {
      v: 2,
      keyGen: nextKeyGen,
      apiKey: val,
      provider: cleanProvider,
      baseUrl: resolvedBase,
    };
    const bundleJson = JSON.stringify(bundleObj);

    if (provider.mode === 'file-encrypted' && typeof provider.setSecrets === 'function') {
      // Single atomic encrypted secrets.enc write: write v2 bundle & purge legacy split keys together!
      const wRes = await provider.setSecrets(
        { [CHAT_KEY_BUNDLE_KEY]: bundleJson },
        { deleteKeys: ['chat_api_key', 'chat_api_key_origin'] },
      );
      if (pendingProviderCtx && wRes?.identity) {
        const secretsRel = path.join('vaults', cleanScope, 'secrets.enc').replace(/\\/g, '/');
        if (refreshOwnedFileIdentity(pendingProviderCtx.doc, secretsRel, wRes.identity)) {
          pendingProviderCtx.doc.updatedAt = new Date().toISOString();
          persistProviderDocChecked(pendingProviderCtx.providerFile, pendingProviderCtx.doc);
        }
      }
      // Read back and verify decrypted bundle matches
      const verify = await provider.readSecretStrict(CHAT_KEY_BUNDLE_KEY);
      if (verify.state !== 'found') {
        throw makeError('VAULT_WRITE_UNVERIFIED', 'Encrypted vault readback failed after writing chat_api_key_bundle.');
      }
      const parsedBack = parseAndValidateChatBundle(verify.value);
      if (
        parsedBack.keyGen !== nextKeyGen ||
        parsedBack.apiKey !== val ||
        parsedBack.provider !== cleanProvider ||
        parsedBack.baseUrl !== resolvedBase
      ) {
        throw makeError('VAULT_WRITE_UNVERIFIED', 'Encrypted vault readback mismatch after writing chat_api_key_bundle.');
      }
      writeChatKeyStateUnlocked(homeReal, cleanScope, {
        ...prevState,
        clearVerified: true,
        lastKeyGen: Math.max(prevState.lastKeyGen || 0, nextKeyGen),
        minKeyGen: effectiveMin,
        blocked: false,
        blockedReason: '',
        lastVerifiedSaveOpId: effectiveSaveOpId,
        lastVerifiedKeyGen: nextKeyGen,
        pendingOpId: '',
        unverifiedWrite: false,
        unverified: false,
        unverifiedOp: '',
        unverifiedErrorCode: '',
        unverifiedError: '',
      });
    } else {
      // Non-file backends (local-http / exec-bridge):
      // 1. Persist unverifiedWrite=true + pendingOpId locally BEFORE writing to external backend
      writeChatKeyStateUnlocked(homeReal, cleanScope, {
        ...prevState,
        lastKeyGen: Math.max(prevState.lastKeyGen || 0, nextKeyGen),
        minKeyGen: effectiveMin,
        blocked: prevState.blocked,
        pendingOpId: effectiveSaveOpId,
        unverifiedWrite: true,
        unverified: true,
        unverifiedOp: 'write',
        unverifiedErrorCode: 'VAULT_WRITE_UNVERIFIED',
        unverifiedError: 'External vault bundle write not yet verified by readback.',
      });

      // 2. Write single atomic v2 bundle key
      try {
        await provider.setSecret(CHAT_KEY_BUNDLE_KEY, bundleJson);
      } catch (writeErr) {
        const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
        writeChatKeyStateUnlocked(homeReal, cleanScope, {
          ...prevState,
          lastKeyGen: Math.max(prevState.lastKeyGen || 0, nextKeyGen),
          minKeyGen: effectiveMin,
          blocked: prevState.blocked,
          pendingOpId: effectiveSaveOpId,
          unverifiedWrite: true,
          unverified: true,
          unverifiedOp: 'write',
          unverifiedErrorCode: 'VAULT_WRITE_UNVERIFIED',
          unverifiedError: `External vault write failed/unverified: ${msg}`,
        });
        throw makeError('VAULT_WRITE_UNVERIFIED', `External vault bundle write unverified: ${msg}`);
      }

      // 3. Read back from external backend and verify byte-exact field equality before clearing unverified!
      let parsedBack = null;
      try {
        const readBack = await provider.readSecretStrict(CHAT_KEY_BUNDLE_KEY);
        if (readBack.state !== 'found') {
          throw makeError('VAULT_WRITE_UNVERIFIED', 'External vault readback returned missing after write.');
        }
        parsedBack = parseAndValidateChatBundle(readBack.value);
      } catch (readErr) {
        const msg = readErr instanceof Error ? readErr.message : String(readErr);
        writeChatKeyStateUnlocked(homeReal, cleanScope, {
          ...prevState,
          lastKeyGen: Math.max(prevState.lastKeyGen || 0, nextKeyGen),
          minKeyGen: effectiveMin,
          blocked: prevState.blocked,
          pendingOpId: effectiveSaveOpId,
          unverifiedWrite: true,
          unverified: true,
          unverifiedOp: 'write',
          unverifiedErrorCode: 'VAULT_WRITE_UNVERIFIED',
          unverifiedError: `External vault readback failed: ${msg}`,
        });
        throw makeError('VAULT_WRITE_UNVERIFIED', `External vault readback failed: ${msg}`);
      }

      if (
        parsedBack.keyGen !== nextKeyGen ||
        parsedBack.apiKey !== val ||
        parsedBack.provider !== cleanProvider ||
        parsedBack.baseUrl !== resolvedBase
      ) {
        writeChatKeyStateUnlocked(homeReal, cleanScope, {
          ...prevState,
          lastKeyGen: Math.max(prevState.lastKeyGen || 0, nextKeyGen),
          minKeyGen: effectiveMin,
          blocked: prevState.blocked,
          pendingOpId: effectiveSaveOpId,
          unverifiedWrite: true,
          unverified: true,
          unverifiedOp: 'write',
          unverifiedErrorCode: 'VAULT_WRITE_UNVERIFIED',
          unverifiedError: 'External vault readback did not match written chat_api_key_bundle.',
        });
        throw makeError(
          'VAULT_WRITE_UNVERIFIED',
          'External vault readback did not match written chat_api_key_bundle; push remains blocked.',
        );
      }

      // 4. Verified! Clear unverified flag and unblock push gate for this scope.
      writeChatKeyStateUnlocked(homeReal, cleanScope, {
        ...prevState,
        clearVerified: true,
        lastKeyGen: Math.max(prevState.lastKeyGen || 0, nextKeyGen),
        minKeyGen: effectiveMin,
        blocked: false,
        blockedReason: '',
        lastVerifiedSaveOpId: effectiveSaveOpId,
        lastVerifiedKeyGen: nextKeyGen,
        pendingOpId: '',
        unverifiedWrite: false,
        unverified: false,
        unverifiedOp: '',
        unverifiedErrorCode: '',
        unverifiedError: '',
      });

      // 5. Best-effort cleanup of legacy split keys (does not compromise verified v2 bundle)
      try { await provider.deleteSecret('chat_api_key'); } catch {}
      try { await provider.deleteSecret('chat_api_key_origin'); } catch {}
    }

    return {
      ok: true,
      scope: cleanScope,
      configured: true,
      exists: true,
      pushable: true,
      needsResave: false,
      verifiedReadback: true,
      saveOpId: effectiveSaveOpId,
      clearSeq: prevState.clearSeq || 0,
      keyGen: nextKeyGen,
      keyOrigin: { provider: cleanProvider, baseUrl: resolvedBase },
    };
  });
}

async function clearChatApiKey(rawParams = {}) {
  assertNoForbiddenChatKeyParams(rawParams, FORBIDDEN_CLEAR_CHAT_KEY_PARAMS, 'clearChatApiKey');
  const {
    pluginHome,
    scope = DEFAULT_VAULT_SCOPE,
    minKeyGen = undefined,
    clearSeq = undefined,
    reason = 'key-cleared',
    passphrase,
    initOpId,
    generation,
    leaseToken,
  } = rawParams && typeof rawParams === 'object' ? rawParams : {};
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  if (typeof clearSeq !== 'number' || !Number.isSafeInteger(clearSeq) || clearSeq <= 0) {
    throw makeError('INVALID_ARGUMENT', 'clearChatApiKey requires positive safe integer clearSeq (> 0).');
  }
  if (typeof minKeyGen !== 'number' || !Number.isSafeInteger(minKeyGen) || minKeyGen <= 0) {
    throw makeError('INVALID_ARGUMENT', 'clearChatApiKey requires positive safe integer minKeyGen (> 0).');
  }
  const reqClearSeq = clearSeq;
  const callerMin = minKeyGen;
  return withVaultScopeLock({ pluginHome, scope: cleanScope, ensureHome: true }, async ({ homeReal }) => {
    let pendingProviderCtx = null;
    if (cleanScope !== DEFAULT_VAULT_SCOPE) {
      const { providerFile, doc } = readScopeProviderDocRaw(homeReal, cleanScope);
      if (doc && doc.initState === 'pending') {
        assertPendingScopeOwnershipUnlocked({ homeReal, scope: cleanScope, initOpId, generation, leaseToken, allowReady: false });
        pendingProviderCtx = { providerFile, doc };
      } else if (hasExplicitInitLeaseParams({ initOpId, leaseToken })) {
        throw makeError(
          'INIT_OWNERSHIP_CONFLICT',
          `Refusing vault/clear_chat_api_key on scope '${cleanScope}': stale initOpId/leaseToken cannot be used after scope is '${doc?.initState || 'ready'}'.`,
        );
      }
    } else if (hasExplicitInitLeaseParams({ initOpId, leaseToken })) {
      throw makeError(
        'INIT_OWNERSHIP_CONFLICT',
        `Refusing vault/clear_chat_api_key on default scope with stale initOpId/leaseToken.`,
      );
    }

    const prevState = readChatKeyState({ pluginHome: homeReal, scope: cleanScope });
    const curClearSeq = prevState.clearSeq || 0;

    // Guard 1: Stale clear with older clearSeq -> STRICT NO-OP (never delete newer key or mutate state)!
    if (reqClearSeq < curClearSeq) {
      return {
        ok: true,
        scope: cleanScope,
        staleClearIgnored: true,
        clearSeq: curClearSeq,
        minKeyGen: prevState.minKeyGen || 0,
        blocked: Boolean(prevState.blocked),
        clearVerified: Boolean(prevState.clearVerified),
      };
    }

    // Guard 2: Absolute protection for same-clearSeq verified new save (K2):
    // Whenever reqClearSeq === state.clearSeq && state.blocked === false && lastVerifiedKeyGen > 0,
    // treat as stale clear with ZERO side effects REGARDLESS of how high callerMin is!
    if (
      reqClearSeq === curClearSeq &&
      prevState.blocked === false &&
      Number.isSafeInteger(prevState.lastVerifiedKeyGen) &&
      prevState.lastVerifiedKeyGen > 0
    ) {
      return {
        ok: true,
        scope: cleanScope,
        staleClearIgnored: true,
        configured: true,
        clearSeq: curClearSeq,
        minKeyGen: prevState.minKeyGen || 0,
        blocked: false,
        clearVerified: Boolean(prevState.clearVerified),
      };
    }

    // Guard 3: Idempotent replay of an already-verified clear at same clearSeq -> no backend delete, no minKeyGen bump!
    if (reqClearSeq === curClearSeq && prevState.blocked === true && prevState.clearVerified === true) {
      return {
        ok: true,
        scope: cleanScope,
        configured: false,
        exists: false,
        pushable: false,
        blocked: true,
        alreadyCleared: true,
        clearVerified: true,
        clearSeq: curClearSeq,
        minKeyGen: prevState.minKeyGen || 0,
      };
    }

    // NEVER double-bump KV's already-incremented minKeyGen: take Math.max(prevState.minKeyGen, callerMin) for 100% idempotent replays!
    const nextClearSeq = reqClearSeq;
    const nextMinKeyGen = Math.max(prevState.minKeyGen || 0, callerMin);

    // Step 1: Persist clearSeq + clearVerified=false + blocked=true + minKeyGen BEFORE calling backend!
    // Even if the process crashes right now or DELETE returns 503, old bundles and late saves remain blocked until clear verifies.
    const scopeDirPath = resolveConfinedPluginPath(homeReal, path.join('vaults', cleanScope), { allowedSubdir: 'vaults' }).candidate;
    if (cleanScope === DEFAULT_VAULT_SCOPE || fs.existsSync(scopeDirPath)) {
      writeChatKeyStateUnlocked(homeReal, cleanScope, {
        ...prevState,
        clearSeq: nextClearSeq,
        clearVerified: false,
        minKeyGen: nextMinKeyGen,
        blocked: true,
        blockedReason: reason || 'key-cleared',
        pendingOpId: '',
        unverifiedWrite: false,
        unverified: true,
        unverifiedOp: 'clear',
        unverifiedErrorCode: 'VAULT_CLEAR_UNVERIFIED',
        unverifiedError: 'AI key clear in progress or unverified.',
      });
    }

    const { provider, exists } = resolveChatKeyVaultProvider({
      pluginHome: homeReal,
      scope: cleanScope,
      passphrase,
      autoInitMasterKey: false,
    });

    if (exists && provider) {
      if (provider.mode === 'file-encrypted' && typeof provider.setSecrets === 'function') {
        const dRes = await provider.setSecrets({}, { deleteKeys: [CHAT_KEY_BUNDLE_KEY, 'chat_api_key', 'chat_api_key_origin'] });
        if (pendingProviderCtx && dRes?.identity) {
          const secretsRel = path.join('vaults', cleanScope, 'secrets.enc').replace(/\\/g, '/');
          if (refreshOwnedFileIdentity(pendingProviderCtx.doc, secretsRel, dRes.identity)) {
            pendingProviderCtx.doc.updatedAt = new Date().toISOString();
            persistProviderDocChecked(pendingProviderCtx.providerFile, pendingProviderCtx.doc);
          }
        }
      } else {
        // Delete v2 bundle FIRST
        try {
          await provider.deleteSecret(CHAT_KEY_BUNDLE_KEY);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = err?.code || 'VAULT_CLEAR_FAILED';
          writeChatKeyStateUnlocked(homeReal, cleanScope, {
            ...prevState,
            clearSeq: nextClearSeq,
            clearVerified: false,
            minKeyGen: nextMinKeyGen,
            blocked: true,
            blockedReason: reason || 'key-cleared',
            pendingOpId: '',
            unverifiedWrite: false,
            unverified: true,
            unverifiedOp: 'clear',
            unverifiedErrorCode: code,
            unverifiedError: `Failed to delete ${CHAT_KEY_BUNDLE_KEY}: ${msg}`,
          });
          throw makeError(code, `Failed to delete ${CHAT_KEY_BUNDLE_KEY}: ${msg}`);
        }

        // Mandatory post-DELETE readback verification for local-http / exec-bridge (catches fake 204 deletes!)
        let afterBundle;
        try {
          afterBundle = await provider.readSecretStrict(CHAT_KEY_BUNDLE_KEY);
        } catch (rbErr) {
          const msg = rbErr instanceof Error ? rbErr.message : String(rbErr);
          writeChatKeyStateUnlocked(homeReal, cleanScope, {
            ...prevState,
            clearSeq: nextClearSeq,
            clearVerified: false,
            minKeyGen: nextMinKeyGen,
            blocked: true,
            blockedReason: reason || 'key-cleared',
            pendingOpId: '',
            unverifiedWrite: false,
            unverified: true,
            unverifiedOp: 'clear',
            unverifiedErrorCode: 'VAULT_CLEAR_UNVERIFIED',
            unverifiedError: `Post-delete readback of ${CHAT_KEY_BUNDLE_KEY} failed: ${msg}`,
          });
          throw makeError('VAULT_CLEAR_UNVERIFIED', `Post-delete readback of ${CHAT_KEY_BUNDLE_KEY} failed: ${msg}`);
        }
        if (afterBundle.state !== 'missing') {
          const detail = `Post-delete readback confirmed ${CHAT_KEY_BUNDLE_KEY} still exists after DELETE; refusing to mark cleared.`;
          writeChatKeyStateUnlocked(homeReal, cleanScope, {
            ...prevState,
            clearSeq: nextClearSeq,
            clearVerified: false,
            minKeyGen: nextMinKeyGen,
            blocked: true,
            blockedReason: reason || 'key-cleared',
            pendingOpId: '',
            unverifiedWrite: false,
            unverified: true,
            unverifiedOp: 'clear',
            unverifiedErrorCode: 'VAULT_CLEAR_UNVERIFIED',
            unverifiedError: detail,
          });
          throw makeError('VAULT_CLEAR_UNVERIFIED', detail);
        }

        // Next delete legacy chat_api_key & chat_api_key_origin and read back BOTH to verify missing!
        const legacyErrors = [];
        for (const legacyKey of ['chat_api_key', 'chat_api_key_origin']) {
          try {
            await provider.deleteSecret(legacyKey);
          } catch (err) {
            legacyErrors.push(`${legacyKey}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (legacyErrors.length === 0) {
          for (const legacyKey of ['chat_api_key', 'chat_api_key_origin']) {
            try {
              const afterLegacy = await provider.readSecretStrict(legacyKey);
              if (afterLegacy.state !== 'missing') {
                legacyErrors.push(`${legacyKey} still present after DELETE`);
              }
            } catch (rbErr) {
              legacyErrors.push(`${legacyKey} readback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
            }
          }
        }
        if (legacyErrors.length > 0) {
          const detail = `Deleted ${CHAT_KEY_BUNDLE_KEY} but failed to remove/verify legacy key(s): ${legacyErrors.join('; ')}`;
          const errCode = legacyErrors.some((e) => e.includes('still present') || e.includes('readback failed'))
            ? 'VAULT_CLEAR_UNVERIFIED'
            : 'VAULT_CLEAR_INCOMPLETE';
          writeChatKeyStateUnlocked(homeReal, cleanScope, {
            ...prevState,
            clearSeq: nextClearSeq,
            clearVerified: false,
            minKeyGen: nextMinKeyGen,
            blocked: true,
            blockedReason: reason || 'key-cleared',
            pendingOpId: '',
            unverifiedWrite: false,
            unverified: true,
            unverifiedOp: 'clear',
            unverifiedErrorCode: errCode,
            unverifiedError: detail,
          });
          throw makeError(errCode, detail);
        }
      }
    }

    // Confirmed clear succeeded: set clearVerified=true & clear unverified flag while KEEPING clearSeq, blocked=true & minKeyGen!
    if (cleanScope === DEFAULT_VAULT_SCOPE || fs.existsSync(scopeDirPath)) {
      writeChatKeyStateUnlocked(homeReal, cleanScope, {
        ...prevState,
        clearSeq: nextClearSeq,
        clearVerified: true,
        minKeyGen: nextMinKeyGen,
        blocked: true,
        blockedReason: reason || 'key-cleared',
        pendingOpId: '',
        unverifiedWrite: false,
        unverified: false,
        unverifiedOp: '',
        unverifiedErrorCode: '',
        unverifiedError: '',
      });
    }

    return {
      ok: true,
      scope: cleanScope,
      configured: false,
      exists: false,
      pushable: false,
      blocked: true,
      clearVerified: true,
      clearSeq: nextClearSeq,
      minKeyGen: nextMinKeyGen,
    };
  });
}

async function getChatApiKeyStatus({ pluginHome, scope = DEFAULT_VAULT_SCOPE, minKeyGen = 0, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const keyState = readChatKeyState({ pluginHome, scope: cleanScope });
  const callerMin = Number.isSafeInteger(Number(minKeyGen)) && Number(minKeyGen) > 0 ? Number(minKeyGen) : 0;
  const effectiveMin = Math.max(keyState.minKeyGen || 0, callerMin);

  let resolved;
  try {
    resolved = resolveChatKeyVaultProvider({
      pluginHome,
      scope: cleanScope,
      passphrase,
      autoInitMasterKey: false,
    });
  } catch (err) {
    // NEVER collapse read/config errors into configured: false!
    return {
      ok: false,
      scope: cleanScope,
      exists: null,
      pushable: false,
      needsResave: false,
      errorCode: err?.code || 'VAULT_READ_ERROR',
      error: err instanceof Error ? err.message : String(err),
      ...(keyState.unverified ? { unverified: true } : {}),
      ...(keyState.blocked ? { blocked: true, minKeyGen: effectiveMin } : {}),
    };
  }

  const { provider, exists } = resolved;
  if (!exists || !provider) {
    if (keyState.unverified) {
      return {
        ok: false,
        scope: cleanScope,
        exists: false,
        pushable: false,
        needsResave: true,
        unverified: true,
        errorCode: keyState.unverifiedErrorCode || 'VAULT_WRITE_UNVERIFIED',
        error: keyState.unverifiedError || 'Vault write/clear state is unverified.',
      };
    }
    return {
      ok: true,
      scope: cleanScope,
      configured: false,
      exists: false,
      pushable: false,
      needsResave: false,
      ...(keyState.blocked ? { blocked: true, minKeyGen: effectiveMin } : {}),
    };
  }

  // 1. Read v2 single-key bundle strictly first
  let bundleRead;
  try {
    bundleRead = await provider.readSecretStrict(CHAT_KEY_BUNDLE_KEY);
  } catch (err) {
    // Real read/backend/decrypt error: NEVER fall back to legacy chat_api_key and NEVER collapse to configured: false!
    return {
      ok: false,
      scope: cleanScope,
      exists: null,
      pushable: false,
      needsResave: false,
      errorCode: err?.code || 'VAULT_READ_ERROR',
      error: err instanceof Error ? err.message : String(err),
      ...(keyState.unverified ? { unverified: true } : {}),
      ...(keyState.blocked ? { blocked: true, minKeyGen: effectiveMin } : {}),
    };
  }

  if (bundleRead.state === 'found') {
    let bundle;
    try {
      bundle = parseAndValidateChatBundle(bundleRead.value);
    } catch (err) {
      return {
        ok: false,
        scope: cleanScope,
        exists: true,
        pushable: false,
        needsResave: true,
        errorCode: err?.code || 'VAULT_CORRUPT_BUNDLE',
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (keyState.unverified) {
      return {
        ok: false,
        scope: cleanScope,
        exists: true,
        pushable: false,
        needsResave: true,
        unverified: true,
        ...(keyState.blocked ? { blocked: true, minKeyGen: effectiveMin } : {}),
        keyGen: bundle.keyGen,
        errorCode: keyState.unverifiedErrorCode || 'VAULT_WRITE_UNVERIFIED',
        error: keyState.unverifiedError || 'Vault write/clear state is unverified.',
      };
    }
    if (keyState.blocked || bundle.keyGen < effectiveMin) {
      return {
        ok: true,
        scope: cleanScope,
        configured: false,
        exists: true,
        pushable: false,
        needsResave: true,
        blocked: true,
        keyGen: bundle.keyGen,
        minKeyGen: effectiveMin,
        errorCode: 'CHAT_KEY_PUSH_BLOCKED',
      };
    }
    return {
      ok: true,
      scope: cleanScope,
      configured: true,
      exists: true,
      pushable: true,
      needsResave: false,
      keyGen: bundle.keyGen,
      keyOrigin: { provider: bundle.provider, baseUrl: bundle.baseUrl },
    };
  }

  // 2. ONLY when chat_api_key_bundle is explicitly 'missing' do we inspect legacy chat_api_key!
  let legacyRead;
  try {
    legacyRead = await provider.readSecretStrict('chat_api_key');
  } catch (err) {
    return {
      ok: false,
      scope: cleanScope,
      exists: null,
      pushable: false,
      needsResave: false,
      errorCode: err?.code || 'VAULT_READ_ERROR',
      error: err instanceof Error ? err.message : String(err),
      ...(keyState.unverified ? { unverified: true } : {}),
    };
  }

  if (legacyRead.state === 'found') {
    if (keyState.unverified) {
      return {
        ok: false,
        scope: cleanScope,
        configured: false,
        exists: true,
        pushable: false,
        needsResave: true,
        unverified: true,
        errorCode: keyState.unverifiedErrorCode || 'VAULT_WRITE_UNVERIFIED',
        error: keyState.unverifiedError || 'Vault write/clear state is unverified.',
        ...(keyState.blocked ? { blocked: true, minKeyGen: effectiveMin } : {}),
      };
    }
    // Legacy split chat_api_key without v2 bundle is NEVER pushable — require re-save upgrade!
    return {
      ok: true,
      scope: cleanScope,
      configured: true,
      exists: true,
      pushable: false,
      needsResave: true,
      errorCode: 'CHAT_KEY_ORIGIN_UNVERIFIED',
      ...(keyState.blocked ? { blocked: true, minKeyGen: effectiveMin } : {}),
    };
  }

  if (keyState.unverified) {
    return {
      ok: false,
      scope: cleanScope,
      exists: false,
      pushable: false,
      needsResave: true,
      unverified: true,
      errorCode: keyState.unverifiedErrorCode || 'VAULT_WRITE_UNVERIFIED',
      error: keyState.unverifiedError || 'Vault write/clear state is unverified.',
    };
  }

  return {
    ok: true,
    scope: cleanScope,
    configured: false,
    exists: false,
    pushable: false,
    needsResave: false,
    ...(keyState.blocked ? { blocked: true, minKeyGen: effectiveMin } : {}),
  };
}

async function readChatApiKeyWithOriginInternal({ pluginHome, scope = DEFAULT_VAULT_SCOPE, minKeyGen = 0, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const keyState = readChatKeyState({ pluginHome, scope: cleanScope });
  const callerMin = Number.isSafeInteger(Number(minKeyGen)) && Number(minKeyGen) > 0 ? Number(minKeyGen) : 0;
  const effectiveMin = Math.max(keyState.minKeyGen || 0, callerMin);

  if (keyState.unverified) {
    throw makeError(
      keyState.unverifiedErrorCode || 'VAULT_WRITE_UNVERIFIED',
      keyState.unverifiedError || `Vault chat key state for scope '${cleanScope}' is unverified; refusing push.`,
    );
  }
  if (keyState.blocked) {
    throw makeError(
      'CHAT_KEY_PUSH_BLOCKED',
      `AI key push gate is blocked for scope '${cleanScope}' (${keyState.blockedReason || 'key-cleared'}); save a verified new key to re-enable.`,
    );
  }

  const { provider, exists } = resolveChatKeyVaultProvider({
    pluginHome,
    scope: cleanScope,
    passphrase,
    autoInitMasterKey: false,
  });
  if (!exists || !provider) {
    return { apiKey: '', origin: null, keyGen: 0, state: 'missing' };
  }

  // Strictly read v2 single-key bundle first; real backend/decrypt errors propagate untouched!
  const bundleRead = await provider.readSecretStrict(CHAT_KEY_BUNDLE_KEY);
  if (bundleRead.state === 'found') {
    const bundle = parseAndValidateChatBundle(bundleRead.value);
    if (bundle.keyGen < effectiveMin) {
      throw makeError(
        'CHAT_KEY_PUSH_BLOCKED',
        `Saved chat_api_key_bundle keyGen (${bundle.keyGen}) is older than required minKeyGen (${effectiveMin}) in scope '${cleanScope}'; refusing stale key push.`,
      );
    }
    return {
      apiKey: bundle.apiKey,
      origin: { provider: bundle.provider, baseUrl: bundle.baseUrl },
      keyGen: bundle.keyGen,
      state: 'found',
    };
  }

  // ONLY when v2 bundle is explicitly missing: check legacy chat_api_key and unconditionally refuse push!
  const legacyRead = await provider.readSecretStrict('chat_api_key');
  if (legacyRead.state === 'found') {
    throw makeError(
      'CHAT_KEY_ORIGIN_UNVERIFIED',
      `SECURITY REFUSAL: Vault scope '${cleanScope}' contains a legacy split chat_api_key without a v2 chat_api_key_bundle; re-save the API key once to upgrade before pushing.`,
    );
  }
  return { apiKey: '', origin: null, keyGen: 0, state: 'missing' };
}

async function readChatApiKeyInternal({ pluginHome, scope = DEFAULT_VAULT_SCOPE, minKeyGen = 0, passphrase } = {}) {
  const { apiKey } = await readChatApiKeyWithOriginInternal({ pluginHome, scope, minKeyGen, passphrase });
  return apiKey;
}

module.exports = {
  PLUGIN_ID,
  PLUGIN_HOME_SCHEMA_VERSION,
  VAULT_SCHEMA_VERSION,
  DEFAULT_PLUGIN_HOME_DIRNAME,
  DEFAULT_VAULT_PROVIDER,
  DEFAULT_VAULT_SCOPE,
  DEFAULT_PLUGIN_VERSION,
  CHAT_KEY_BUNDLE_KEY,
  PROTECTED_CHAT_SECRET_KEYS,
  KNOWN_SECRET_KEYS,
  ISOLATED_SCOPE_RE,
  CHAT_PROVIDER_DEFAULT_BASE_URLS,
  validateStrictAiBaseUrl,
  isValidHttpBaseUrl,
  normalizeOriginBaseUrl,
  resolveDefaultProviderBaseUrl,
  normalizeSecretKey,
  assertNotProtectedChatKey,
  validateSecretKey,
  validateVaultScope,
  deriveVaultScopeSlug,
  deriveCnbSecretsFilename,
  makeScopeAad,
  resolvePluginHomePath,
  resolveConfinedPluginPath,
  assertLoopbackVaultEndpoint,
  isPidDead,
  isPidAlive,
  fsyncStrict,
  withVaultScopeLock,
  acquireScopeLockSync,
  acquireKvLock,
  beginKvPut,
  commitKvPut,
  quarantineKvPut,
  reconcileKvQuarantine,
  verifyKvLock,
  inspectKvLock,
  releaseKvLock,
  forceRecoverOrphanedKvLock,
  pruneExpiredKvCancelFiles,
  FORBIDDEN_SET_CHAT_KEY_PARAMS,
  FORBIDDEN_CLEAR_CHAT_KEY_PARAMS,
  assertNoForbiddenChatKeyParams,
  writeAllSync,
  persistProviderDocChecked,
  acquireInitLease,
  releaseInitLease,
  markInitLeaseDraining,
  beginInitOp,
  endInitOp,
  reconcileInitOp,
  assertPendingScopeOwnership,
  inspectInitScope,
  initPluginHome,
  syncPluginProfiles,
  loadProviderDescriptor,
  createVaultProvider,
  initVaultScope,
  prepareInitSecrets,
  updateInitJournal,
  reconcileDevcontainerJournal,
  markScopeReady,
  commitVaultScope,
  rollbackVaultScope,
  setScopeSecret,
  deleteScopeSecret,
  deleteVaultScope,
  deleteVaultScopeManual,
  listVaultScopes,
  encryptVaultMap,
  decryptVaultEnvelope,
  redactVaultSummary,
  getPluginHomeStatus,
  resolveChatKeyVaultProvider,
  parseAndValidateChatBundle,
  readChatKeyState,
  setChatApiKey,
  clearChatApiKey,
  getChatApiKeyStatus,
  readChatApiKeyInternal,
  readChatApiKeyWithOriginInternal,
};
