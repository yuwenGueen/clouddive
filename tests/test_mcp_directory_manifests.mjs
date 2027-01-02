import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const VERSION = fs.readFileSync(path.join(REPO_ROOT, 'VERSION'), 'utf8').trim();
const SERVER_JSON_PATH = path.join(REPO_ROOT, 'server.json');
const SMITHERY_YAML_PATH = path.join(REPO_ROOT, 'smithery.yaml');
const GLAMA_JSON_PATH = path.join(REPO_ROOT, 'glama.json');

const REPO_HTTPS_URL = 'https://github.com/yuwenGueen/clouddive';

function parseYamlViaPython(filePath) {
  const out = execFileSync(
    'python3',
    [
      '-c',
      'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding="utf-8"))))',
      filePath,
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(out);
}

test('server.json conforms to Official MCP Registry 2025-12-11 schema and root VERSION', () => {
  assert.ok(fs.existsSync(SERVER_JSON_PATH), 'server.json must exist at repo root');
  const raw = fs.readFileSync(SERVER_JSON_PATH, 'utf8');
  const doc = JSON.parse(raw);

  // Allowed top-level properties from https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json
  const allowedTopLevel = new Set([
    '$schema',
    '_meta',
    'description',
    'icons',
    'name',
    'packages',
    'remotes',
    'repository',
    'title',
    'version',
    'websiteUrl',
  ]);
  for (const key of Object.keys(doc)) {
    assert.ok(allowedTopLevel.has(key), `Unexpected server.json top-level property: ${key}`);
  }

  assert.equal(doc.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(doc.name, 'io.github.yuwenGueen/clouddive');
  assert.match(doc.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.ok(doc.name.length >= 3 && doc.name.length <= 200);

  assert.equal(doc.title, 'CloudDive');
  assert.ok(doc.title.length >= 1 && doc.title.length <= 100);

  assert.equal(typeof doc.description, 'string');
  assert.ok(
    doc.description.length >= 1 && doc.description.length <= 100,
    `server.json description must be 1..100 chars per official schema (got ${doc.description.length})`,
  );
  assert.match(doc.description, /Standalone Docker/i);
  assert.match(doc.description, /GitHub Codespaces/i);

  assert.equal(doc.version, VERSION, 'server.json version must match root VERSION');
  assert.equal(doc.version, '1.0.0');
  assert.match(doc.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);

  // Official Registry requires at least one of packages, remotes, or HTTPS websiteUrl.
  // Because CloudDive CLI is distributed via install.sh (not npm/PyPI), packages is omitted
  // rather than fabricating nonexistent registry packages.
  assert.equal(doc.packages, undefined, 'Must not fabricate unpublished npm/PyPI packages');
  assert.equal(doc.websiteUrl, REPO_HTTPS_URL);
  assert.match(doc.websiteUrl, /^https:\/\//);

  assert.deepEqual(doc.repository, {
    url: REPO_HTTPS_URL,
    source: 'github',
  });

  // Icons validation per Icon definition in 2025-12-11 schema
  assert.ok(Array.isArray(doc.icons) && doc.icons.length >= 1);
  const validMimeTypes = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml', 'image/webp']);
  for (const icon of doc.icons) {
    assert.match(icon.src, /^https:\/\//);
    assert.ok(icon.src.length <= 255);
    assert.ok(validMimeTypes.has(icon.mimeType), `Invalid icon mimeType: ${icon.mimeType}`);
    assert.ok(Array.isArray(icon.sizes) && icon.sizes.length >= 1);
    for (const sz of icon.sizes) {
      assert.match(sz, /^(\d+x\d+|any)$/);
    }
  }

  // _meta publisher-provided namespace & 4KB limit
  const metaKeys = Object.keys(doc._meta || {});
  assert.deepEqual(metaKeys, ['io.modelcontextprotocol.registry/publisher-provided']);
  const pubMeta = doc._meta['io.modelcontextprotocol.registry/publisher-provided'];
  assert.ok(Buffer.byteLength(JSON.stringify(pubMeta), 'utf8') <= 4096);
  assert.equal(pubMeta.transport, 'stdio');
  assert.equal(pubMeta.command, 'clouddive');
  assert.deepEqual(pubMeta.args, ['mcp']);
  assert.equal(pubMeta.toolCount, 18);
  assert.deepEqual(pubMeta.backends, ['docker', 'github']);

  // Verify scripts/sync-version.mjs covers server.json and passes --check
  const syncSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'sync-version.mjs'), 'utf8');
  assert.match(syncSrc, /server\.json/);
  const syncOut = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync-version.mjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.match(syncOut, /OK:/);
});

test('smithery.yaml conforms to Smithery stdio spec and executes commandFunction for default, docker, and github configs', () => {
  assert.ok(fs.existsSync(SMITHERY_YAML_PATH), 'smithery.yaml must exist at repo root');
  const doc = parseYamlViaPython(SMITHERY_YAML_PATH);

  assert.ok(doc && typeof doc === 'object', 'smithery.yaml must parse to an object');
  assert.ok(doc.startCommand && typeof doc.startCommand === 'object', 'startCommand must be an object');

  const sc = doc.startCommand;
  assert.equal(sc.type, 'stdio');

  // configSchema must be a valid JSON Schema object with properties as an object (not array)
  const schema = sc.configSchema;
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema));
  assert.equal(schema.type, 'object');
  assert.ok(
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties),
    'configSchema.properties must be a JSON Schema object map, never an array',
  );
  assert.ok(Array.isArray(schema.required) && schema.required.length === 0, 'required must not hard-lock a single backend');

  assert.deepEqual(schema.properties.backend?.enum, ['docker', 'github']);
  assert.equal(schema.properties.dockerUrl?.type, 'string');
  assert.equal(schema.properties.apiToken?.type, 'string');
  assert.equal(schema.properties.repo?.type, 'string');
  assert.equal(schema.properties.project?.type, 'string');
  assert.equal(schema.properties.profile?.type, 'string');
  assert.equal(schema.properties.configDir?.type, 'string');

  // exampleConfig matches configSchema and embeds no secrets
  assert.ok(sc.exampleConfig && typeof sc.exampleConfig === 'object' && !Array.isArray(sc.exampleConfig));
  assert.equal(sc.exampleConfig.apiToken, undefined, 'exampleConfig must not embed secrets');
  assert.ok(schema.properties.backend.enum.includes(sc.exampleConfig.backend));

  // Evaluate commandFunction in an isolated Node VM sandbox across default + docker + github
  assert.equal(typeof sc.commandFunction, 'string');
  const rawFn = vm.runInNewContext(`(${sc.commandFunction})`, Object.create(null), { timeout: 1000 });
  assert.equal(typeof rawFn, 'function');
  const fn = (cfg) => JSON.parse(JSON.stringify(rawFn(cfg)));

  const defaultRes = fn({});
  assert.deepEqual(defaultRes, { command: 'clouddive', args: ['mcp'], env: {} });

  const undefRes = fn(undefined);
  assert.deepEqual(undefRes, { command: 'clouddive', args: ['mcp'], env: {} });

  const ghRes = fn({
    backend: 'github',
    repo: 'demo-user/my-clouddive',
    project: 'work',
    profile: 'bot-a',
    configDir: '/tmp/custom-clouddive',
  });
  assert.equal(ghRes.command, 'clouddive');
  assert.deepEqual(ghRes.args, ['mcp']);
  assert.deepEqual(ghRes.env, {
    CLOUDDIVE_BACKEND: 'github',
    CLOUDDIVE_REPO: 'demo-user/my-clouddive',
    CLOUDDIVE_PROJECT: 'work',
    CLOUDDIVE_PROFILE: 'bot-a',
    CLOUDDIVE_CONFIG_DIR: '/tmp/custom-clouddive',
  });

  const dockerRes = fn({
    backend: 'docker',
    dockerUrl: 'https://desk.example.com/clouddive',
    apiToken: 'placeholder-test-token-1234',
  });
  assert.equal(dockerRes.command, 'clouddive');
  assert.deepEqual(dockerRes.args, ['mcp']);
  assert.deepEqual(dockerRes.env, {
    CLOUDDIVE_BACKEND: 'docker',
    CLOUDDIVE_DOCKER_URL: 'https://desk.example.com/clouddive',
    CLOUDDIVE_API_TOKEN: 'placeholder-test-token-1234',
  });

  const exampleRes = fn(sc.exampleConfig);
  assert.equal(exampleRes.command, 'clouddive');
  assert.deepEqual(exampleRes.args, ['mcp']);
  assert.equal(exampleRes.env.CLOUDDIVE_BACKEND, 'docker');
  assert.equal(exampleRes.env.CLOUDDIVE_DOCKER_URL, 'http://127.0.0.1:18866');
});

test('glama.json strictly conforms to https://glama.ai/mcp/schemas/server.json with zero undeclared properties', () => {
  assert.ok(fs.existsSync(GLAMA_JSON_PATH), 'glama.json must exist at repo root');
  const doc = JSON.parse(fs.readFileSync(GLAMA_JSON_PATH, 'utf8'));

  // Official Glama schema declares ONLY `maintainers` (+ standard `$schema` annotation)
  const allowedKeys = new Set(['$schema', 'maintainers']);
  for (const key of Object.keys(doc)) {
    assert.ok(allowedKeys.has(key), `Undeclared glama.json property not in official schema: ${key}`);
  }

  assert.equal(doc.$schema, 'https://glama.ai/mcp/schemas/server.json');
  assert.ok(Array.isArray(doc.maintainers) && doc.maintainers.length >= 1);
  assert.ok(doc.maintainers.includes('yuwenGueen'));
  assert.equal(new Set(doc.maintainers).size, doc.maintainers.length, 'maintainers must have uniqueItems');
  for (const m of doc.maintainers) {
    assert.equal(typeof m, 'string');
    assert.ok(m.trim().length > 0);
  }
});

test('public MIT & overseas positioning hygiene: zero CNB narrative, commercial terms, prohibited words, or secrets across MCP directory manifests', () => {
  const files = [
    ['server.json', SERVER_JSON_PATH],
    ['smithery.yaml', SMITHERY_YAML_PATH],
    ['glama.json', GLAMA_JSON_PATH],
  ];
  const forbiddenPatterns = [
    /\bcnb\b/i,
    /\bscraping\b/i,
    /\banti-ban\b/i,
    /\bbypass\s+captcha\b/i,
    /\bcircumvent\b/i,
    /\bcreem\b/i,
    /\bmuze\b/i,
    /\b(subscription|payment-checkout|billing-plan|paid-tier|paywall|pricing|license-key)\b/i,
    /\b(internal-only|confidential|proprietary)\b/i,
    /\bghp_[A-Za-z0-9]{20,}/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/,
    /\bsk-[A-Za-z0-9]{20,}/,
    /\/Users\/[A-Za-z0-9._-]+\//,
    /\/home\/[A-Za-z0-9._-]+\//,
  ];

  for (const [label, filePath] of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const pat of forbiddenPatterns) {
      assert.doesNotMatch(content, pat, `Forbidden pattern ${pat} matched in ${label}`);
    }
  }
});
