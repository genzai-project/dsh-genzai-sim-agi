// P28-R4：本体文件指纹（纯逻辑，全部临时目录）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  INTEGRITY_SCOPES, buildIntegrityBaseline, compareIntegrity, integrityReport, manifestBaseline,
} from '../src/integrity.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-integrity-'));
const stateDir = path.join(root, 'data', 'state');
const write = (rel, text = 'x') => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
try {
  write('src/a.js', 'a1');
  write('src/nested/b.js', 'b1');
  write('plugins/dsh-genzai-sim-agi/lib/c.js', 'c1');
  write('dsh/agent-presets/x/y.yml', 'y1');
  write('package.json', '{"version":"1.0.7"}');
  write('start.bat', '@echo off');
  write('docs/ignored.md', 'ignored');
  write('data/ignored.json', 'ignored');
  write('scripts/ignored.mjs', 'ignored');

  const listed = buildIntegrityBaseline(root, { versionTag: '1.0.7' });
  const files = Object.keys(listed.files).sort();
  assert.deepEqual(files, [
    'dsh/agent-presets/x/y.yml',
    'package.json',
    'plugins/dsh-genzai-sim-agi/lib/c.js',
    'src/a.js',
    'src/nested/b.js',
    'start.bat',
  ]);
  assert.ok(files.every((rel) => !path.isAbsolute(rel) && !rel.includes('\\')), '基线只存相对 / 路径');
  assert.equal(INTEGRITY_SCOPES.includes('src/'), true);

  let cmp = compareIntegrity(root, listed);
  assert.equal(cmp.status, 'ok');
  assert.equal(cmp.counts.changed, 0);

  fs.writeFileSync(path.join(root, 'src/a.js'), 'a2');
  cmp = compareIntegrity(root, listed);
  assert.equal(cmp.status, 'drift');
  assert.deepEqual(cmp.changed.map((x) => x.path), ['src/a.js']);

  write('src/new.js', 'new');
  fs.rmSync(path.join(root, 'start.bat'));
  cmp = compareIntegrity(root, listed);
  assert.equal(cmp.status, 'drift');
  assert.deepEqual(cmp.added.map((x) => x.path), ['src/new.js']);
  assert.deepEqual(cmp.removed.map((x) => x.path), ['start.bat']);

  // 发布清单基线：只取范围内、64 位 hex 的项。
  const manifest = {
    version: '1.0.7', generatedAt: '2026-01-01T00:00:00.000Z',
    files: {
      'src/a.js': 'a'.repeat(64),
      'docs/x.md': 'b'.repeat(64),
      'src/bad.js': 'not-a-hash',
    },
  };
  const fromManifest = manifestBaseline(root, manifest);
  assert.ok(fromManifest);
  assert.deepEqual(Object.keys(fromManifest.files), ['src/a.js']);
  assert.equal(fromManifest.versionTag, '1.0.7');

  // 本地基线优先。
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'integrity-baseline.json'), JSON.stringify(listed));
  const report = integrityReport({ root, stateDir, manifest, versionTag: '1.0.7' });
  assert.equal(report.source, 'local-baseline');
  assert.equal(report.status, 'drift');
  assert.equal(report.currentVersion, '1.0.7');

  fs.rmSync(path.join(stateDir, 'integrity-baseline.json'));
  const noBaseline = integrityReport({ root, stateDir, manifest: null, versionTag: '1.0.7' });
  assert.equal(noBaseline.source, 'none');
  assert.equal(noBaseline.status, 'unknown');

  console.log('✓ test-integrity');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
