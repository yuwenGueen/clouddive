#!/usr/bin/env node
// Sync shared v0.6.x core runtime & right-sidebar UI from plugins/cindy-clouddive -> plugins/orca-clouddive.
// Usage:
//   node scripts/sync-orca-plugin.mjs          # sync files & align version + secretBindings
//   node scripts/sync-orca-plugin.mjs --check  # verify parity without writing (exits 1 if drifted)

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CINDY_DIR = path.join(REPO_ROOT, 'plugins', 'cindy-clouddive');
const ORCA_DIR = path.join(REPO_ROOT, 'plugins', 'orca-clouddive');

const CHECK_ONLY = process.argv.includes('--check');

const FILE_MAPPINGS = [
  ['main.js', 'core/main.js'],
  ['node/worker.cjs', 'core/node/worker.cjs'],
  ['node/vault-provider.cjs', 'core/node/vault-provider.cjs'],
  ['ui/panel.css', 'panel/panel.css'],
  ['ui/shared.js', 'panel/shared.js'],
  ['ui/panel.js', 'panel/panel.js'],
  ['assets/cnb-token-guide.jpg', 'panel/assets/cnb-token-guide.jpg'],
  ['assets/icon.png', 'assets/icon.png'],
];

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function syncBuffer(dstPath, expectedBuf, label, drifted) {
  const existing = fs.existsSync(dstPath) ? fs.readFileSync(dstPath) : null;
  if (existing && sha256Buf(existing) === sha256Buf(expectedBuf)) {
    return false;
  }
  drifted.push(label);
  if (!CHECK_ONLY) {
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.writeFileSync(dstPath, expectedBuf);
  }
  return true;
}

function main() {
  const ghostPath = path.join(CINDY_DIR, 'ghost.json');
  const orcaManifestPath = path.join(ORCA_DIR, 'orca-plugin.json');
  const ghost = JSON.parse(fs.readFileSync(ghostPath, 'utf8'));
  const orcaManifest = JSON.parse(fs.readFileSync(orcaManifestPath, 'utf8'));

  const drifted = [];

  for (const [srcRel, dstRel] of FILE_MAPPINGS) {
    const srcPath = path.join(CINDY_DIR, srcRel);
    const dstPath = path.join(ORCA_DIR, dstRel);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing source file: ${srcPath}`);
    }
    syncBuffer(dstPath, fs.readFileSync(srcPath), dstRel, drifted);
  }

  // Derive canonical method-scoped secretBindings from ghost.json
  const bindingsObj = {};
  for (const item of ghost?.node?.secretBindings || []) {
    if (item?.key && Array.isArray(item.methods)) {
      bindingsObj[item.key] = [...item.methods];
    }
  }
  const bindingsBuf = Buffer.from(`${JSON.stringify(bindingsObj, null, 2)}\n`, 'utf8');
  syncBuffer(path.join(ORCA_DIR, 'core', 'secret-bindings.json'), bindingsBuf, 'core/secret-bindings.json', drifted);

  // Align Orca manifest version with Cindy plugin version
  if (ghost.version && orcaManifest.version !== ghost.version) {
    drifted.push(`orca-plugin.json (version ${orcaManifest.version} -> ${ghost.version})`);
    if (!CHECK_ONLY) {
      orcaManifest.version = ghost.version;
      fs.writeFileSync(orcaManifestPath, `${JSON.stringify(orcaManifest, null, 2)}\n`, 'utf8');
    }
  }

  if (CHECK_ONLY) {
    if (drifted.length > 0) {
      console.error(`Orca plugin is out of sync with Cindy plugin (${drifted.length} item(s)):\n  - ${drifted.join('\n  - ')}`);
      console.error('Run: node scripts/sync-orca-plugin.mjs');
      process.exit(1);
    }
    console.log(`OK: plugins/orca-clouddive is in sync with plugins/cindy-clouddive (v${ghost.version}).`);
    return;
  }

  if (drifted.length === 0) {
    console.log(`Already up to date (v${ghost.version}).`);
  } else {
    console.log(`Synced ${drifted.length} item(s) to plugins/orca-clouddive (v${ghost.version}):\n  - ${drifted.join('\n  - ')}`);
  }
}

main();
