import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

test('README.md and README.zh-CN.md include concise 6-row Editions comparison without hardcoded USD prices', () => {
  const enPath = path.join(REPO_ROOT, 'README.md');
  const zhPath = path.join(REPO_ROOT, 'README.zh-CN.md');
  const en = fs.readFileSync(enPath, 'utf8');
  const zh = fs.readFileSync(zhPath, 'utf8');

  assert.ok(fs.statSync(enPath).size < 12000, 'README.md must stay under 12000 bytes');
  assert.ok(fs.statSync(zhPath).size < 8000, 'README.zh-CN.md must stay under 8000 bytes');

  // Editions placed immediately above Documentation section
  const enEditionsIdx = en.indexOf('## Editions');
  const enDocsIdx = en.indexOf('## Documentation');
  assert.ok(enEditionsIdx > 0 && enDocsIdx > enEditionsIdx, 'Editions must appear right above Documentation');

  const zhEditionsIdx = zh.indexOf('## 版本对照');
  const zhDocsIdx = zh.indexOf('## 完整文档');
  assert.ok(zhEditionsIdx > 0 && zhDocsIdx > zhEditionsIdx, '版本对照 must appear right above 完整文档');

  // Key commitments & pricing link
  assert.match(en, /MIT open source forever/i);
  assert.match(en, /https:\/\/clouddive\.app\/#pricing/);
  assert.match(en, /\.\/docs\/playbooks\.md/);
  assert.match(zh, /永久 MIT 开源/);
  assert.match(zh, /https:\/\/clouddive\.app\/#pricing/);
  assert.match(zh, /docs\/playbooks\.zh-CN\.md/);

  // Exactly 6 capability rows in each Editions table
  const extractEditionRows = (text, startHeading, endHeading) => {
    const slice = text.slice(text.indexOf(startHeading), text.indexOf(endHeading));
    return slice
      .split('\n')
      .filter((l) => l.trim().startsWith('| **'));
  };
  assert.equal(extractEditionRows(en, '## Editions', '## Documentation').length, 6);
  assert.equal(extractEditionRows(zh, '## 版本对照', '## 完整文档').length, 6);

  // Zero hardcoded USD prices in READMEs and playbook docs
  const usdPriceRe = /\$\s*\d+/;
  for (const rel of ['README.md', 'README.zh-CN.md', 'docs/playbooks.md', 'docs/playbooks.zh-CN.md']) {
    const body = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(body, usdPriceRe, `Hardcoded USD price found in ${rel}`);
  }
});

test('docs/playbooks.md maintains strict 0-CNB purity, valid relative links, and clean example playbooks', () => {
  const enDocPath = path.join(REPO_ROOT, 'docs', 'playbooks.md');
  const zhDocPath = path.join(REPO_ROOT, 'docs', 'playbooks.zh-CN.md');
  const enDoc = fs.readFileSync(enDocPath, 'utf8');
  const zhDoc = fs.readFileSync(zhDocPath, 'utf8');

  // Strict 0-CNB in English overseas docs/playbooks.md and all example playbooks
  const cnbRe = /\bcnb\b/i;
  assert.doesNotMatch(enDoc, cnbRe, 'docs/playbooks.md must remain strictly 0-CNB');

  // Validate relative markdown links in both docs
  for (const docPath of [enDocPath, zhDocPath]) {
    const content = fs.readFileSync(docPath, 'utf8');
    for (const match of content.matchAll(/\]\((?!https?:\/\/)([^)]+)\)/g)) {
      const target = path.resolve(path.dirname(docPath), match[1]);
      assert.ok(fs.existsSync(target), `Broken relative link in ${path.basename(docPath)}: ${match[1]}`);
    }
  }

  // Verify all 3 example playbooks exist and pass hygiene checks
  const examples = [
    'examples/playbooks/web-change-check.playbook.yaml',
    'examples/playbooks/session-health-check.playbook.yaml',
    'examples/playbooks/social-draft-with-handoff.playbook.yaml',
  ];
  for (const rel of examples) {
    const full = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing example playbook: ${rel}`);
    const body = fs.readFileSync(full, 'utf8');
    assert.doesNotMatch(body, cnbRe, `Example playbook ${rel} must be 0-CNB`);
    assert.match(body, /^version:\s*["']?1["']?/m);
  }
});
