import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

test('viewer.html guards post-return grace window and prevents wheel from auto-stealing control', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'runtime', 'viewer.html'), 'utf8');
  assert.match(html, /const RETURN_GRACE_MS = 2500;/);
  assert.match(html, /function isAutoTakeoverBlocked\(\)/);
  assert.match(html, /touch\.addEventListener\("wheel",\s*\(evt\) => \{\s*evt\.preventDefault\(\);\s*if \(!control\) return;/);
  assert.match(html, /allowAutoTakeover\s*=\s*true/);
  assert.match(html, /if \(!allowAutoTakeover \|\| isAutoTakeoverBlocked\(\)\) return;/);
  assert.match(html, /!control && directTakeover && !isAutoTakeoverBlocked\(\)/);
  // Explicit Return to Agent + SSE return both activate post-return grace window
  assert.match(html, /if \(prevControl\) \{\s*returnGraceUntil = Date\.now\(\) \+ RETURN_GRACE_MS;/);
});

test('cindy plugin surfaces control state on opUp, focuses tab on handoff without url, and enforces wait=true & plugin priority', () => {
  const mainJs = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'cindy-clouddive', 'main.js'), 'utf8');
  const ghostJson = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'cindy-clouddive', 'ghost.json'), 'utf8');
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'clouddive', 'SKILL.md'), 'utf8');

  assert.match(mainJs, /userControl: Boolean\(statusData\?\.control\?\.userControl\)/);
  assert.match(mainJs, /action: 'focus_tab'/);
  assert.match(ghostJson, /强烈建议保持默认 wait=true/);
  assert.match(ghostJson, /owner='agent'/);
  assert.match(skillMd, /优先直接调用 `ghost_call\(ghost_id="clouddive"\)` 插件工具/);
});
