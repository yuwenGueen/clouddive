#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IS_WIN = process.platform === 'win32';

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isExecutable(filePath) {
  if (!isRegularFile(filePath)) return false;
  if (IS_WIN) return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCloudDiveBin(env = process.env) {
  if (env.CLOUDDIVE_BIN) {
    const explicit = path.resolve(env.CLOUDDIVE_BIN);
    if (isRegularFile(explicit)) return explicit;
    return { missingExplicit: explicit };
  }

  const candidates = [];
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, IS_WIN ? 'clouddive.exe' : 'clouddive'));
    if (IS_WIN) candidates.push(path.join(dir, 'clouddive'));
  }

  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (home) {
    candidates.push(path.join(home, '.local', 'bin', 'clouddive'));
    candidates.push(path.join(home, '.local', 'share', 'clouddive', 'cli', 'clouddive'));
  }
  if (!IS_WIN) {
    candidates.push('/opt/homebrew/bin/clouddive');
    candidates.push('/usr/local/bin/clouddive');
  }
  // Allow running directly from a local CloudDive repository checkout.
  candidates.push(path.resolve(__dirname, '..', '..', '..', 'cli', 'clouddive'));

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (isRegularFile(normalized)) {
      return normalized;
    }
  }
  return null;
}

function buildChildEnv(env = process.env) {
  if (IS_WIN) return env;
  const current = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const existing = new Set(current);
  const home = env.HOME || os.homedir();
  const fallbacks = [
    home ? path.join(home, '.local', 'bin') : null,
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);

  for (const dir of fallbacks) {
    if (!existing.has(dir) && isDirectory(dir)) {
      current.push(dir);
      existing.add(dir);
    }
  }
  return { ...env, PATH: current.join(path.delimiter) };
}

const resolved = resolveCloudDiveBin();
if (!resolved || typeof resolved !== 'string') {
  if (resolved && resolved.missingExplicit) {
    console.error(`CLOUDDIVE_BIN points to a missing file: ${resolved.missingExplicit}`);
  } else {
    console.error(
      [
        'CloudDive CLI was not found on PATH or in ~/.local/bin/clouddive.',
        'Install it first (macOS/Linux, Git + Python 3):',
        '  GitHub: curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github',
        '  CNB:    curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh',
        'Then run `clouddive init`, or set CLOUDDIVE_BIN to your clouddive executable path.',
      ].join('\n'),
    );
  }
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const useDirectExec = !IS_WIN && isExecutable(resolved);
const command = useDirectExec ? resolved : (process.env.CLOUDDIVE_PYTHON || (IS_WIN ? 'python' : 'python3'));
const args = useDirectExec ? ['mcp', ...extraArgs] : [resolved, 'mcp', ...extraArgs];

const child = spawn(command, args, {
  stdio: 'inherit',
  env: buildChildEnv(process.env),
  windowsHide: true,
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}

child.on('error', (err) => {
  console.error(`Failed to launch CloudDive MCP server (${command}): ${err.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
