'use strict';

// Independent CloudDive Cindy Plugin Home & Multi-Scope Pluggable VaultProvider (v0.5.5)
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
//       │   ├── default/provider.json     # global default scope (default: cindy-vault)
//       │   └── <isolated-scope>/         # strictly isolated local Vault scope
//       │       ├── provider.json         # mode: file-encrypted | local-http | exec-bridge
//       │       ├── .master.key           # 0600 per-scope 32-byte CSPRNG key (when passphraseEnv unset)
//       │       └── secrets.enc           # 0600 AES-256-GCM + scrypt + scope-bound AAD
//       └── state/
//   - Backward compatibility: a legacy v1 home with vault/provider.json (and no vaults/default/)
//     is automatically read as the "default" scope without data loss.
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
const VAULT_FILE_AAD_V1 = Buffer.from('clouddive-plugin-vault-v1', 'utf8');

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

function isValidHttpBaseUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /[\r\n\0\s]/.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function normalizeOriginBaseUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const pathname = u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '';
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}${u.search}${u.hash}`;
  } catch {
    return s.replace(/\/+$/, '');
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

function writeFileAtomicStrict(filePath, content, mode = 0o600) {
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
  const tmpPath = path.join(parent, `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
    if (process.platform !== 'win32') {
      fs.chmodSync(filePath, mode);
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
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
              if (s && !/[\r\n\0]/.test(s) && s.length <= 256) cleanAi[k] = s;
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

function initPluginHome({ pluginHome, pluginVersion = '0.5.5' } = {}) {
  const homePath = resolvePluginHomePath(pluginHome);
  ensureDirStrict(homePath, 0o700);
  const homeReal = fs.realpathSync(homePath);

  for (const sub of ['profiles', 'vaults', path.join('vaults', DEFAULT_VAULT_SCOPE), 'state']) {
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
    pluginVersion: String(pluginVersion || '0.5.5'),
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

function syncPluginProfiles({ pluginHome, profiles = [], defaultProfileId = '', pluginVersion = '0.5.5' } = {}) {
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
          try {
            data = text.trim() ? JSON.parse(text) : null;
          } catch {}
          resolve({ status, data });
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
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  };

  const readDecryptedMap = () => {
    const env = readEnvelope();
    if (!env) return {};
    const pass = resolvePassphrase();
    return decryptVaultEnvelope(env, pass, { scope });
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
            keys[k] = typeof map[k] === 'string' && map[k].trim().length > 0;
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
    async getSecret(key) {
      const k = validateSecretKey(key);
      const map = readDecryptedMap();
      return typeof map[k] === 'string' && map[k].trim() ? map[k].trim() : null;
    },
    async getSecrets(keys = []) {
      const validKeys = (Array.isArray(keys) ? keys : []).map((k) => validateSecretKey(k));
      const map = readDecryptedMap();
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
      const map = fs.existsSync(target) ? readDecryptedMap() : {};
      map[k] = val;
      const envelope = encryptVaultMap(map, pass, { scope });
      writeFileAtomicStrict(target, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
      return { ok: true, scope, key: k };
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
        return { ok: true, scope, keys: [], deletedKeys: normalizedDeletes };
      }
      const map = hasExisting ? readDecryptedMap() : {};
      for (const dk of normalizedDeletes) delete map[dk];
      for (const [k, val] of normalizedEntries) map[k] = val;
      const envelope = encryptVaultMap(map, pass, { scope });
      writeFileAtomicStrict(target, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
      return { ok: true, scope, keys: normalizedEntries.map(([k]) => k), deletedKeys: normalizedDeletes };
    },
    async deleteSecret(key) {
      const k = validateSecretKey(key);
      const pass = resolvePassphrase();
      if (!pass) throw makeError('VAULT_PASSPHRASE_MISSING', missingKeyDetail());
      const target = resolveVaultFile();
      if (!fs.existsSync(target)) return { ok: true, scope, key: k };
      const map = readDecryptedMap();
      delete map[k];
      const envelope = encryptVaultMap(map, pass, { scope });
      writeFileAtomicStrict(target, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
      return { ok: true, scope, key: k };
    },
  };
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

  const readSecretDirect = async (key) => {
    assertLoopbackVaultEndpoint(endpointRaw);
    const reqPath = resolveKeyPath(key);
    const res = await loopbackHttpJson(endpointRaw, reqPath, {
      method: 'GET',
      headers: buildHeaders(),
      timeoutMs,
    });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault returned HTTP ${res.status}.`);
    }
    const val = getDotPath(res.data, valueJsonPath) ?? getDotPath(res.data, 'value');
    return typeof val === 'string' && val.trim() ? val.trim() : null;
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
            const val = await readSecretDirect(k);
            keys[k] = Boolean(val);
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
    async getSecret(key) {
      return readSecretDirect(key);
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
      if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
        throw makeError('VAULT_HTTP_ERROR', `Local HTTP Vault delete failed (HTTP ${res.status}).`);
      }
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
    if (!parsed || typeof parsed !== 'object') {
      throw makeError('VAULT_EXEC_INVALID_JSON', 'exec-bridge response must be a JSON object.');
    }
    return parsed;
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
    async getSecret(key) {
      const k = validateSecretKey(key);
      const res = invokeBridge({ op: 'get', key: k });
      if (!res.ok) return null;
      return typeof res.value === 'string' && res.value.trim() ? res.value.trim() : null;
    },
    async setSecret(key, value) {
      const k = validateSecretKey(key);
      const val = String(value ?? '').trim();
      if (!val) throw makeError('VAULT_INVALID_VALUE', 'Secret value must be non-empty.');
      const res = invokeBridge({ op: 'set', key: k, value: val });
      if (!res.ok) throw makeError('VAULT_EXEC_ERROR', 'exec-bridge failed to store secret.');
      return { ok: true, scope: cleanScope, key: k };
    },
    async deleteSecret(key) {
      const k = validateSecretKey(key);
      const res = invokeBridge({ op: 'delete', key: k });
      if (!res.ok) throw makeError('VAULT_EXEC_ERROR', 'exec-bridge failed to delete secret.');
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
  pluginVersion = '0.5.5',
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanMode = String(mode || 'file-encrypted').trim();
  const cleanOwner = String(ownerProfileId || '').trim().slice(0, 64);
  if (cleanMode !== 'file-encrypted' && cleanMode !== 'local-http') {
    throw makeError('VAULT_INVALID_MODE', `Isolated vault scope creation supports 'file-encrypted' or 'local-http' (got '${cleanMode}').`);
  }

  const initRes = initPluginHome({ pluginHome, pluginVersion });
  const homeReal = initRes.path;
  const scopeSub = path.join('vaults', cleanScope);
  const { candidate: scopeDir } = resolveConfinedPluginPath(homeReal, scopeSub, { allowedSubdir: 'vaults' });
  const scopeDirExistedBefore = fs.existsSync(scopeDir);
  const providerRel = path.join(scopeSub, 'provider.json');
  const { candidate: providerFile } = resolveConfinedPluginPath(homeReal, providerRel, { allowedSubdir: scopeSub });
  const secretsPath = resolveConfinedPluginPath(homeReal, path.join(scopeSub, 'secrets.enc'), { allowedSubdir: scopeSub }).candidate;

  // Strict createOnly residual-file guard: NEVER write into or wipe an existing scope directory containing ANY residual artifacts!
  if (createOnly && scopeDirExistedBefore) {
    const lst = fs.lstatSync(scopeDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw makeError('VAULT_SYMLINK_FORBIDDEN', `Isolated vault scope path '${cleanScope}' must be a real directory.`);
    }
    const existingEntries = fs.readdirSync(scopeDir);
    if (existingEntries.length > 0) {
      let existingOwner = '';
      if (fs.existsSync(providerFile)) {
        try {
          const existingDoc = JSON.parse(fs.readFileSync(providerFile, 'utf8'));
          existingOwner = typeof existingDoc?.ownerProfileId === 'string' ? existingDoc.ownerProfileId.trim() : '';
        } catch {}
      }
      throw makeError(
        'VAULT_SCOPE_IN_USE',
        `Isolated vault scope '${cleanScope}' is already in use${existingOwner ? ` by profile '${existingOwner}'` : ''} (existing files: ${existingEntries.slice(0, 5).join(', ')}); refusing to overwrite or clear pre-existing vault artifacts.`,
      );
    }
  }

  // Atomic ownership guard: refuse to silently overwrite an existing scope belonging to another profile
  if (!createOnly && fs.existsSync(providerFile)) {
    let existingDoc = null;
    try {
      existingDoc = JSON.parse(fs.readFileSync(providerFile, 'utf8'));
    } catch {}
    const existingOwner = typeof existingDoc?.ownerProfileId === 'string' ? existingDoc.ownerProfileId.trim() : '';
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
    if (existingDoc && typeof existingDoc === 'object' && existingDoc.mode && existingDoc.mode !== cleanMode && !allowOverwrite) {
      throw makeError(
        'VAULT_SCOPE_IN_USE',
        `Isolated vault scope '${cleanScope}' already exists with mode '${existingDoc.mode}'; refusing to switch provider mode to '${cleanMode}'.`,
      );
    }
  }

  let providerDoc;
  let keyFilePathToEnsure = '';
  if (cleanMode === 'file-encrypted') {
    const cleanPassEnv = String(passphraseEnv || '').trim();
    if (cleanPassEnv && !ENV_VAR_NAME_RE.test(cleanPassEnv)) {
      throw makeError('VAULT_INVALID_CONFIG', `Invalid passphraseEnv name '${cleanPassEnv}'.`);
    }
    const secretsRel = path.join(scopeSub, 'secrets.enc').replace(/\\/g, '/');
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
      const keyRel = path.join(scopeSub, '.master.key').replace(/\\/g, '/');
      keyFilePathToEnsure = resolveConfinedPluginPath(homeReal, keyRel, { allowedSubdir: scopeSub }).candidate;
      providerDoc.keyFile = keyRel;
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

  let createdScopeDir = false;
  const createdFiles = [];
  if (createOnly && !scopeDirExistedBefore) {
    ensureDirStrict(path.dirname(scopeDir), 0o700);
    try {
      fs.mkdirSync(scopeDir, { mode: 0o700 });
      try { fs.chmodSync(scopeDir, 0o700); } catch {}
      createdScopeDir = true;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        const racedEntries = fs.existsSync(scopeDir) && fs.lstatSync(scopeDir).isDirectory() ? fs.readdirSync(scopeDir) : ['<non-dir>'];
        if (racedEntries.length > 0) {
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
  const secretsExistedBefore = fs.existsSync(secretsPath);

  if (createOnly) {
    try {
      // Atomic O_CREAT|O_EXCL write guarantees concurrent createOnly calls can never both claim the same scope
      fs.writeFileSync(providerFile, serializedProvider, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try { fs.chmodSync(providerFile, 0o600); } catch {}
      createdFiles.push(providerFile);
    } catch (err) {
      if (createdScopeDir) {
        try { fs.rmdirSync(scopeDir); } catch {}
      }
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
  }

  try {
    if (keyFilePathToEnsure) {
      if (createOnly) {
        const randomMasterKey = crypto.randomBytes(32).toString('base64url');
        try {
          fs.writeFileSync(keyFilePathToEnsure, `${randomMasterKey}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          try { fs.chmodSync(keyFilePathToEnsure, 0o600); } catch {}
          createdFiles.push(keyFilePathToEnsure);
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            throw makeError(
              'VAULT_SCOPE_IN_USE',
              `Isolated vault scope '${cleanScope}' already contains a pre-existing master key file; refusing to overwrite.`,
            );
          }
          throw err;
        }
      } else if (!fs.existsSync(keyFilePathToEnsure)) {
        const randomMasterKey = crypto.randomBytes(32).toString('base64url');
        writeFileAtomicStrict(keyFilePathToEnsure, `${randomMasterKey}\n`, 0o600);
      } else if (!checkPosixMode(keyFilePathToEnsure, 0o600)) {
        fs.chmodSync(keyFilePathToEnsure, 0o600);
      }
    }

    const prov = createVaultProvider({ pluginHome: homeReal, scope: cleanScope, passphrase });
    if (initialSecrets && typeof initialSecrets === 'object' && !Array.isArray(initialSecrets)) {
      const cleanInitialEntries = {};
      for (const [k, v] of Object.entries(initialSecrets)) {
        if (!KNOWN_SECRET_KEYS.includes(k)) {
          throw makeError('VAULT_INVALID_KEY', `Unsupported initial vault secret key '${k}'.`);
        }
        const cleanVal = typeof v === 'string' ? v.trim() : '';
        if (!cleanVal) continue;
        cleanInitialEntries[k] = cleanVal;
      }
      if (Object.keys(cleanInitialEntries).length > 0) {
        if (createOnly && secretsExistedBefore) {
          throw makeError(
            'VAULT_SCOPE_IN_USE',
            `Isolated vault scope '${cleanScope}' already contains pre-existing secrets.enc; refusing to overwrite.`,
          );
        }
        if (typeof prov.setSecrets === 'function') {
          await prov.setSecrets(cleanInitialEntries);
        } else {
          for (const [k, v] of Object.entries(cleanInitialEntries)) {
            await prov.setSecret(k, v);
          }
        }
        if (!secretsExistedBefore && fs.existsSync(secretsPath)) {
          createdFiles.push(secretsPath);
        }
      }
    }

    const st = await prov.status();
    const summary = redactVaultSummary(st, cleanScope);
    return cleanOwner ? { ...summary, ownerProfileId: cleanOwner } : summary;
  } catch (err) {
    // Precise rollback: remove ONLY files/directory created during THIS invocation; NEVER touch pre-existing files!
    if (createOnly) {
      try {
        if (!secretsExistedBefore && fs.existsSync(secretsPath) && !createdFiles.includes(secretsPath)) {
          createdFiles.push(secretsPath);
        }
        for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
          try { fs.rmSync(createdFiles[i], { force: true }); } catch {}
        }
        if (createdScopeDir) {
          // rmdirSync only succeeds when empty — physically cannot remove pre-existing or external files
          try { fs.rmdirSync(scopeDir); } catch {}
        }
      } catch {}
    }
    throw err;
  }
}

async function setScopeSecret({ pluginHome, scope, key, value, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanKey = validateSecretKey(key);
  if (!KNOWN_SECRET_KEYS.includes(cleanKey)) {
    throw makeError('VAULT_INVALID_KEY', `Unsupported vault secret key '${cleanKey}'.`);
  }
  const prov = createVaultProvider({ pluginHome, scope: cleanScope, passphrase });
  await prov.setSecret(cleanKey, value);
  const st = await prov.status();
  return {
    ...redactVaultSummary(st, cleanScope),
    updatedKey: cleanKey,
  };
}

async function deleteScopeSecret({ pluginHome, scope, key, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const cleanKey = validateSecretKey(key);
  if (!KNOWN_SECRET_KEYS.includes(cleanKey)) {
    throw makeError('VAULT_INVALID_KEY', `Unsupported vault secret key '${cleanKey}'.`);
  }
  const prov = createVaultProvider({ pluginHome, scope: cleanScope, passphrase });
  await prov.deleteSecret(cleanKey);
  const st = await prov.status();
  return {
    ...redactVaultSummary(st, cleanScope),
    deletedKey: cleanKey,
  };
}

function deleteVaultScope({ pluginHome, scope } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: false });
  const homePath = resolvePluginHomePath(pluginHome);
  if (!fs.existsSync(homePath)) {
    return { ok: true, scope: cleanScope, deleted: false };
  }
  const scopeSub = path.join('vaults', cleanScope);
  const { candidate: scopeDir } = resolveConfinedPluginPath(homePath, scopeSub, { allowedSubdir: 'vaults' });
  if (!fs.existsSync(scopeDir)) {
    return { ok: true, scope: cleanScope, deleted: false };
  }
  fs.rmSync(scopeDir, { recursive: true, force: true });
  return { ok: true, scope: cleanScope, deleted: true };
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

async function getPluginHomeStatus({ pluginHome, ensureInit = false, pluginVersion = '0.5.5', hostSecrets = null, passphrase } = {}) {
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
// Dedicated Encrypted Local Vault Helpers for AI Chat API Keys
// (Default scope stores chat_api_key inside vaults/default/secrets.enc with 0600 + AES-256-GCM + scope AAD,
//  without touching Cindy Host network.secrets or adding plugin permissions.
//  Isolated scopes read/write strictly inside vaults/<scope>/secrets.enc and NEVER fall back to default.)
// ---------------------------------------------------------------------------

function resolveChatKeyVaultProvider({
  pluginHome,
  scope = DEFAULT_VAULT_SCOPE,
  passphrase = '',
  autoInitMasterKey = false,
  pluginVersion = '0.5.5',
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

function parseChatKeyOrigin(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const provider = typeof parsed.provider === 'string' ? parsed.provider.trim().toLowerCase() : '';
    const baseUrl = typeof parsed.baseUrl === 'string' ? normalizeOriginBaseUrl(parsed.baseUrl) : '';
    if (!provider && !baseUrl) return null;
    return { provider, baseUrl };
  } catch {
    return null;
  }
}

async function setChatApiKey({
  pluginHome,
  scope = DEFAULT_VAULT_SCOPE,
  apiKey,
  provider: originProvider = '',
  baseUrl: originBaseUrl = '',
  passphrase,
  pluginVersion = '0.5.5',
} = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const val = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!val || /[\r\n\0]/.test(val) || val.length > 512) {
    throw makeError('VAULT_INVALID_VALUE', 'AI API key must be a non-empty single-line string (<= 512 chars).');
  }
  const cleanProvider = String(originProvider ?? '').trim().toLowerCase();
  if (cleanProvider && !ALLOWED_AI_PROVIDERS.has(cleanProvider)) {
    throw makeError('VAULT_INVALID_VALUE', `Unsupported AI provider '${cleanProvider}'.`);
  }
  const rawBase = String(originBaseUrl ?? '').trim();
  const resolvedBase = rawBase ? normalizeOriginBaseUrl(rawBase) : resolveDefaultProviderBaseUrl(cleanProvider);
  if (cleanProvider === 'custom' && !isValidHttpBaseUrl(resolvedBase)) {
    throw makeError('CUSTOM_BASE_URL_REQUIRED', "Provider 'custom' requires a non-empty valid http(s) baseUrl.");
  }
  const { provider } = resolveChatKeyVaultProvider({
    pluginHome,
    scope: cleanScope,
    passphrase,
    autoInitMasterKey: true,
    pluginVersion,
  });
  const keyOrigin = cleanProvider || resolvedBase ? { provider: cleanProvider, baseUrl: resolvedBase } : null;
  if (typeof provider.setSecrets === 'function') {
    // Single atomic encrypted secrets.enc write: chat_api_key + chat_api_key_origin ALWAYS commit together!
    const nextEntries = {
      chat_api_key: val,
      ...(keyOrigin ? { chat_api_key_origin: JSON.stringify(keyOrigin) } : {}),
    };
    await provider.setSecrets(nextEntries, { deleteKeys: keyOrigin ? [] : ['chat_api_key_origin'] });
  } else {
    // Non-file providers without batch API: update origin first so a partial failure never leaves new key with stale origin
    if (keyOrigin) {
      await provider.setSecret('chat_api_key_origin', JSON.stringify(keyOrigin));
    } else {
      try { await provider.deleteSecret('chat_api_key_origin'); } catch {}
    }
    await provider.setSecret('chat_api_key', val);
  }
  return { ok: true, scope: cleanScope, configured: true, ...(keyOrigin ? { keyOrigin } : {}) };
}

async function clearChatApiKey({ pluginHome, scope = DEFAULT_VAULT_SCOPE, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const { provider, exists } = resolveChatKeyVaultProvider({
    pluginHome,
    scope: cleanScope,
    passphrase,
    autoInitMasterKey: false,
  });
  if (exists && provider) {
    if (typeof provider.setSecrets === 'function') {
      await provider.setSecrets({}, { deleteKeys: ['chat_api_key', 'chat_api_key_origin'] });
    } else {
      await provider.deleteSecret('chat_api_key');
      try { await provider.deleteSecret('chat_api_key_origin'); } catch {}
    }
  }
  return { ok: true, scope: cleanScope, configured: false };
}

async function getChatApiKeyStatus({ pluginHome, scope = DEFAULT_VAULT_SCOPE, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  try {
    const { provider, exists } = resolveChatKeyVaultProvider({
      pluginHome,
      scope: cleanScope,
      passphrase,
      autoInitMasterKey: false,
    });
    if (!exists || !provider) {
      return { ok: true, scope: cleanScope, configured: false };
    }
    let val = null;
    let rawOrigin = null;
    if (typeof provider.getSecrets === 'function') {
      const pair = await provider.getSecrets(['chat_api_key', 'chat_api_key_origin']);
      val = pair.chat_api_key;
      rawOrigin = pair.chat_api_key_origin;
    } else {
      val = await provider.getSecret('chat_api_key');
      rawOrigin = val ? await provider.getSecret('chat_api_key_origin').catch(() => null) : null;
    }
    const configured = Boolean(typeof val === 'string' && val.trim().length > 0);
    const keyOrigin = configured ? parseChatKeyOrigin(rawOrigin) : null;
    return { ok: true, scope: cleanScope, configured, ...(keyOrigin ? { keyOrigin } : {}) };
  } catch (err) {
    if (cleanScope !== DEFAULT_VAULT_SCOPE) throw err;
    return { ok: true, scope: cleanScope, configured: false };
  }
}

async function readChatApiKeyWithOriginInternal({ pluginHome, scope = DEFAULT_VAULT_SCOPE, passphrase } = {}) {
  const cleanScope = validateVaultScope(scope, { allowDefault: true });
  const { provider, exists } = resolveChatKeyVaultProvider({
    pluginHome,
    scope: cleanScope,
    passphrase,
    autoInitMasterKey: false,
  });
  if (!exists || !provider) return { apiKey: '', origin: null };
  let val = null;
  let rawOrigin = null;
  if (typeof provider.getSecrets === 'function') {
    const pair = await provider.getSecrets(['chat_api_key', 'chat_api_key_origin']);
    val = pair.chat_api_key;
    rawOrigin = pair.chat_api_key_origin;
  } else {
    val = await provider.getSecret('chat_api_key');
    rawOrigin = val ? await provider.getSecret('chat_api_key_origin').catch(() => null) : null;
  }
  const apiKey = typeof val === 'string' && val.trim() ? val.trim() : '';
  if (!apiKey) return { apiKey: '', origin: null };
  return { apiKey, origin: parseChatKeyOrigin(rawOrigin) };
}

async function readChatApiKeyInternal({ pluginHome, scope = DEFAULT_VAULT_SCOPE, passphrase } = {}) {
  const { apiKey } = await readChatApiKeyWithOriginInternal({ pluginHome, scope, passphrase });
  return apiKey;
}

module.exports = {
  PLUGIN_ID,
  PLUGIN_HOME_SCHEMA_VERSION,
  VAULT_SCHEMA_VERSION,
  DEFAULT_PLUGIN_HOME_DIRNAME,
  DEFAULT_VAULT_PROVIDER,
  DEFAULT_VAULT_SCOPE,
  KNOWN_SECRET_KEYS,
  ISOLATED_SCOPE_RE,
  CHAT_PROVIDER_DEFAULT_BASE_URLS,
  isValidHttpBaseUrl,
  normalizeOriginBaseUrl,
  resolveDefaultProviderBaseUrl,
  validateSecretKey,
  validateVaultScope,
  deriveVaultScopeSlug,
  deriveCnbSecretsFilename,
  makeScopeAad,
  resolvePluginHomePath,
  resolveConfinedPluginPath,
  assertLoopbackVaultEndpoint,
  initPluginHome,
  syncPluginProfiles,
  loadProviderDescriptor,
  createVaultProvider,
  initVaultScope,
  setScopeSecret,
  deleteScopeSecret,
  deleteVaultScope,
  listVaultScopes,
  encryptVaultMap,
  decryptVaultEnvelope,
  redactVaultSummary,
  getPluginHomeStatus,
  setChatApiKey,
  clearChatApiKey,
  getChatApiKeyStatus,
  readChatApiKeyInternal,
  readChatApiKeyWithOriginInternal,
};
