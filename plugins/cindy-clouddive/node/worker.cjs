'use strict';

// Zero-dependency Node JSON-RPC 2.0 worker for the CloudDive Cindy plugin (v1.3.0).
// Security invariants:
//   - NEVER reads local ~/.config/clouddive/secrets.env or returns any token/key/password.
//   - Independent plugin home (~/.clouddive-plugin or CLOUDDIVE_PLUGIN_HOME) is strictly confined
//     at 0700/0600 and decoupled from ~/.config/clouddive.
//   - Only consumes Host-injected `request.cindy.secrets` on manifest-allowlisted methods
//     (with optional fallback to explicitly configured local-vault via vault-provider.cjs);
//     never accepts secret values from `params`, never caches/logs/returns secret values.
//   - All CNB Git pushes use an isolated 0700 temp dir + 0700 GIT_ASKPASS script,
//     always cleaned up in finally, with token scrubbing on all diagnostics.
//   - CNB secret sync fails closed unless anonymous GET to the CNB API returns 401/403/404,
//     and refuses silent CLOUDDIVE_ARCHIVE_KEY rotation unless `force: true`.
//   - Local file reads/writes are strictly confined inside the verified local workdir via realpathSync.
//   - Only newline-delimited JSON-RPC 2.0 messages (< 950 KiB) are written to stdout; logs go to stderr.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const vaultProvider = require('./vault-provider.cjs');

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

function opCnbBootstrapRepo(params, secrets) {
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
  const remoteUrl = buildCnbRemoteUrl(repo, params?._testGitBaseUrl || '');

  const files = renderCnbBootstrapFiles({ image, secretsFileUrl, port, stateTag, cpus, resolution });

  return withCnbGitSession({ cnbToken }, ({ tmpRoot, runGit }) => {
    const lsProc = runGit(['ls-remote', '--heads', remoteUrl, branch], { check: false });
    if (lsProc.status !== 0) {
      const detail = sanitizeSecretText(String(lsProc.stderr || lsProc.stdout || '').trim().slice(0, 320), [cnbToken]);
      throw new Error(`Failed to inspect CNB git remote for '${repo}': ${detail}`);
    }
    const workDir = path.join(tmpRoot, 'repo');
    const hasRemoteBranch = Boolean(String(lsProc.stdout || '').trim());
    if (hasRemoteBranch) {
      runGit(['clone', '--depth', '1', '--branch', branch, '--single-branch', remoteUrl, workDir]);
    } else {
      fs.mkdirSync(workDir, { recursive: true });
      runGit(['init'], { cwd: workDir });
      runGit(['checkout', '-B', branch], { cwd: workDir });
      runGit(['remote', 'add', 'origin', remoteUrl], { cwd: workDir });
    }

    const written = [];
    for (const [relPath, content] of Object.entries(files)) {
      const target = path.resolve(workDir, relPath);
      if (!target.startsWith(`${path.resolve(workDir)}${path.sep}`)) {
        throw new Error(`Unsafe bootstrap file path '${relPath}'.`);
      }
      if (hasRemoteBranch && fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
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
    if (hasRemoteBranch) {
      runGit(['push', 'origin', `HEAD:${branch}`], { cwd: workDir });
    } else {
      runGit(['push', '-u', 'origin', branch], { cwd: workDir });
    }
    return { ok: true, repo, branch, written, skippedExisting: false };
  });
}

async function opCnbSyncSecrets(params, secrets) {
  const cnbToken = String(secrets?.cnb_git_token || '').trim();
  const apiToken = String(secrets?.gateway_sync_token || '').trim();
  const archiveKey = String(secrets?.archive_key || '').trim();

  if (!cnbToken) {
    throw new Error('CNB Git token (cnb_git_token) is missing. Re-save CNB Token in Settings.');
  }
  if (!apiToken || apiToken.length < 16) {
    throw new Error('CloudDive gateway token (gateway_sync_token) is missing or shorter than 16 chars.');
  }
  if (!archiveKey || archiveKey.length < 16) {
    throw new Error('CloudDive archive key (archive_key) is missing or shorter than 16 chars.');
  }

  const secretsRepo = validateRepoSlug(params?.secretsRepo, 'secretsRepo');
  const secretsFile = validateSecretsFilename(params?.secretsFile || 'clouddive.yml');
  const branch = validateBranch(params?.branch || DEFAULT_BRANCH);
  const allowSlugs = Array.isArray(params?.allowSlugs)
    ? params.allowSlugs.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const force = Boolean(params?.force);
  const skipAnon = Boolean(params?._testSkipAnonymousCheck);
  const remoteUrl = buildCnbRemoteUrl(secretsRepo, params?._testGitBaseUrl || '');

  if (!skipAnon) {
    await verifyCnbAnonymousDenied(secretsRepo, { apiEndpoint: params?._testApiEndpoint || 'https://api.cnb.cool' });
  }

  const updates = {
    CLOUDDIVE_API_TOKEN: apiToken,
    CLOUDDIVE_ARCHIVE_KEY: archiveKey,
  };

  return withCnbGitSession({ cnbToken, secretValues: [apiToken, archiveKey] }, ({ tmpRoot, runGit }) => {
    const lsProc = runGit(['ls-remote', '--heads', remoteUrl, branch], { check: false });
    if (lsProc.status !== 0) {
      const detail = sanitizeSecretText(String(lsProc.stderr || lsProc.stdout || '').trim().slice(0, 320), [cnbToken, apiToken, archiveKey]);
      throw new Error(`Failed to inspect CNB secrets repo '${secretsRepo}': ${detail}`);
    }
    const workDir = path.join(tmpRoot, 'secrets');
    const hasRemoteBranch = Boolean(String(lsProc.stdout || '').trim());
    if (hasRemoteBranch) {
      runGit(['clone', '--depth', '1', '--branch', branch, '--single-branch', remoteUrl, workDir]);
    } else {
      fs.mkdirSync(workDir, { recursive: true });
      runGit(['init'], { cwd: workDir });
      runGit(['checkout', '-B', branch], { cwd: workDir });
      runGit(['remote', 'add', 'origin', remoteUrl], { cwd: workDir });
    }

    const targetPath = path.resolve(workDir, secretsFile);
    if (!targetPath.startsWith(`${path.resolve(workDir)}${path.sep}`)) {
      throw new Error(`Unsafe secrets file path '${secretsFile}'.`);
    }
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
        secretsRepo,
        secretsFile,
        secretsFileUrl: `https://cnb.cool/${secretsRepo}/-/blob/${branch}/${secretsFile}`,
      };
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, merged.text, { encoding: 'utf8', mode: 0o600 });
    runGit(['add', secretsFile], { cwd: workDir });
    runGit(
      [
        '-c', 'commit.gpgsign=false',
        '-c', 'core.autocrlf=false',
        '-c', 'user.name=CloudDive',
        '-c', 'user.email=clouddive@noreply.local',
        'commit', '-m', 'chore: sync CloudDive desktop secrets',
      ],
      { cwd: workDir },
    );
    if (hasRemoteBranch) {
      runGit(['push', 'origin', `HEAD:${branch}`], { cwd: workDir });
    } else {
      runGit(['push', '-u', 'origin', branch], { cwd: workDir });
    }
    return {
      ok: true,
      synced: true,
      updated: true,
      created: !existed,
      secretsRepo,
      secretsFile,
      secretsFileUrl: `https://cnb.cool/${secretsRepo}/-/blob/${branch}/${secretsFile}`,
    };
  });
}

function opCnbPatchSpec(params, secrets) {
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
  const remoteUrl = buildCnbRemoteUrl(repo, params?._testGitBaseUrl || '');

  return withCnbGitSession({ cnbToken }, ({ tmpRoot, runGit }) => {
    const workDir = path.join(tmpRoot, 'repo');
    runGit(['clone', '--depth', '1', '--branch', branch, '--single-branch', remoteUrl, workDir]);
    const cnbPath = path.join(workDir, '.cnb.yml');
    if (!fs.existsSync(cnbPath)) {
      throw new Error(`Cannot update .cnb.yml in '${repo}' (branch '${branch}'): file not found.`);
    }
    const curText = fs.readFileSync(cnbPath, 'utf8');
    const patched = patchCnbYamlSpec(curText, { cpus, resolution });
    if (patched.changes.length === 0 || patched.text === curText) {
      return { ok: true, updated: false, changes: [], file: '.cnb.yml' };
    }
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

function opGithubSyncSecrets(params, secrets) {
  const repo = validateRepoSlug(params?.repo, 'repo');
  const apiToken = String(secrets?.gateway_sync_token || '').trim();
  const archiveKey = String(secrets?.archive_key || '').trim();
  const ghPat = String(secrets?.github_sync_pat || '').trim();
  const secretsUrl = `https://github.com/${repo}/settings/secrets/codespaces`;

  if (!apiToken || apiToken.length < 16) {
    throw new Error('CloudDive gateway token (gateway_sync_token) is missing or shorter than 16 chars.');
  }
  if (!archiveKey || archiveKey.length < 16) {
    throw new Error('CloudDive archive key (archive_key) is missing or shorter than 16 chars.');
  }

  const ghBin = params?._testGhBin || findExecutableOnPath('gh');
  if (!ghBin) {
    return {
      ok: true,
      synced: false,
      needsManualSecrets: true,
      secretsUrl,
      reason: 'gh CLI not found on PATH',
    };
  }

  const childEnv = { ...process.env };
  if (ghPat) {
    childEnv.GH_TOKEN = ghPat;
    childEnv.GITHUB_TOKEN = ghPat;
  }
  const allSecrets = [apiToken, archiveKey, ghPat].filter(Boolean);
  const syncedNames = [];

  for (const [name, value] of [
    ['CLOUDDIVE_API_TOKEN', apiToken],
    ['CLOUDDIVE_ARCHIVE_KEY', archiveKey],
  ]) {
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
      return {
        ok: true,
        synced: false,
        needsManualSecrets: true,
        secretsUrl,
        syncedNames,
        reason: `gh secret set ${name} failed: ${sanitizeSecretText(rawErr.trim().slice(0, 200), allSecrets)}`,
      };
    }
    syncedNames.push(name);
  }

  return {
    ok: true,
    synced: true,
    needsManualSecrets: false,
    secretsUrl,
    syncedNames,
  };
}

// ---------------------------------------------------------------------------
// Local ~/.config/clouddive Non-Secret Profile Scanner & Workdir File Helpers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Dispatcher
// ---------------------------------------------------------------------------

async function resolveOperationSecrets(hostSecrets, keys, pluginHomeOverride) {
  const merged = {};
  for (const k of keys) {
    const val = hostSecrets && typeof hostSecrets[k] === 'string' ? hostSecrets[k].trim() : '';
    if (val) merged[k] = val;
  }
  const missing = keys.filter((k) => !merged[k]);
  if (missing.length === 0) return merged;
  try {
    const provider = vaultProvider.createVaultProvider({ pluginHome: pluginHomeOverride });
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

async function handleRpcMethod(method, params, cindyMeta = null) {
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
        pluginVersion: params?.pluginVersion || '1.3.0',
      });
      return vaultProvider.getPluginHomeStatus({
        pluginHome: params?.pluginHome,
        pluginVersion: params?.pluginVersion || '1.3.0',
      });
    case 'plugin/home_status':
      return vaultProvider.getPluginHomeStatus({
        pluginHome: params?.pluginHome,
        ensureInit: Boolean(params?.ensureInit),
        pluginVersion: params?.pluginVersion || '1.3.0',
      });
    case 'plugin/sync_profiles':
      return vaultProvider.syncPluginProfiles({
        pluginHome: params?.pluginHome,
        profiles: params?.profiles,
        defaultProfileId: params?.defaultProfileId,
        pluginVersion: params?.pluginVersion || '1.3.0',
      });
    case 'vault/status':
    case 'vault/health_check': {
      const provider = vaultProvider.createVaultProvider({ pluginHome: params?.pluginHome });
      const status = await provider.status();
      return vaultProvider.redactVaultSummary(status);
    }
    case 'local/scan_clouddive_home':
      return scanCloudDiveHome(params?.homeDir);
    case 'local/read_workdir_file':
      return readWorkdirTextFile(params || {});
    case 'local/write_workdir_file':
      return writeWorkdirTextFile(params || {});
    case 'cnb/bootstrap_repo': {
      const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], params?._testPluginHome);
      return opCnbBootstrapRepo(params || {}, eff);
    }
    case 'cnb/sync_secrets': {
      const eff = await resolveOperationSecrets(secrets, ['cnb_git_token', 'gateway_sync_token', 'archive_key'], params?._testPluginHome);
      return opCnbSyncSecrets(params || {}, eff);
    }
    case 'cnb/patch_spec': {
      const eff = await resolveOperationSecrets(secrets, ['cnb_git_token'], params?._testPluginHome);
      return opCnbPatchSpec(params || {}, eff);
    }
    case 'github/sync_secrets': {
      const eff = await resolveOperationSecrets(secrets, ['gateway_sync_token', 'archive_key', 'github_sync_pat'], params?._testPluginHome);
      return opGithubSyncSecrets(params || {}, eff);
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
      // Host-forged `req.cindy` carries method-scoped safeStorage secrets; never read secrets from req.params.
      const result = await handleRpcMethod(req.method, req.params, req.cindy || null);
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
  patchCnbYamlSpec,
  mergeCnbSecretsYaml,
  renderCnbBootstrapFiles,
  renderGithubDevcontainerJson,
  opCnbBootstrapRepo,
  opCnbSyncSecrets,
  opCnbPatchSpec,
  opGithubSyncSecrets,
  handleRpcMethod,
  vaultProvider,
};
