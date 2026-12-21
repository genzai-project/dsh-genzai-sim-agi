// 语音包状态识别纯逻辑（2026-11-12）：
// 桥接与插件必须用同一套「装没装」规则；桥接停止时插件才能正确显示「已安装」而不是「未安装」。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PACK_MARKERS,
  detectLocalPack,
  findPackDir,
  hasPackMarkers,
  packDirCandidates,
  packMarkers,
  resolvePacksDir,
} from '../src/voice-pack-status.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-pack-status-'));
const root = path.join(temp, 'packs');
const localDir = path.join(root, 'voice-local');
const externalDir = path.join(temp, 'elsewhere', 'voice-local');
fs.mkdirSync(localDir, { recursive: true });
fs.mkdirSync(externalDir, { recursive: true });

try {
  // 1) 安装标记：三种任一存在都算装了
  assert.deepEqual(packMarkers(localDir), []);
  assert.equal(hasPackMarkers(localDir), false);
  for (const marker of PACK_MARKERS) {
    fs.writeFileSync(path.join(localDir, marker), '', 'utf8');
    assert.equal(hasPackMarkers(localDir), true, `${marker} 应算安装标记`);
    assert.deepEqual(packMarkers(localDir), [marker]);
    fs.rmSync(path.join(localDir, marker));
  }

  // 2) 安装位置误填到包目录本身 → 自动退父目录
  fs.writeFileSync(path.join(localDir, 'config.toml'), '[server]\nport = 8765\n', 'utf8');
  assert.equal(resolvePacksDir(localDir), path.resolve(root));
  assert.equal(resolvePacksDir(`${localDir}${path.sep}`), path.resolve(root));
  assert.equal(resolvePacksDir('', path.join(temp, 'fallback')), path.resolve(temp, 'fallback'));

  // 3) 配置目录里没装 → 去候选目录找（对应旧默认目录/用户目录）
  const detected = detectLocalPack({ baseDir: root, fallbackDir: path.join(temp, 'fallback'), id: 'voice-local' });
  assert.equal(detected.installed, true);
  assert.equal(detected.dir, localDir);
  assert.equal(detected.external, false);

  fs.rmSync(path.join(localDir, 'config.toml'));
  const fromExtra = detectLocalPack({
    baseDir: root,
    fallbackDir: path.join(temp, 'fallback'),
    id: 'voice-local',
    extra: [path.dirname(externalDir)],
  });
  assert.equal(fromExtra.installed, false, 'extra 里没有安装标记时不能误判');

  fs.writeFileSync(path.join(externalDir, 'models.json'), '{}', 'utf8');
  const foundExternal = findPackDir({ packsDir: root, id: 'voice-local', extra: [path.dirname(externalDir)] });
  assert.equal(foundExternal, externalDir);
  const external = detectLocalPack({ baseDir: root, id: 'voice-local', extra: [path.dirname(externalDir)] });
  assert.equal(external.installed, true);
  assert.equal(external.external, true, '包在配置目录之外要标 external');

  // 4) 候选目录顺序：配置目录优先，且去重
  const candidates = packDirCandidates({
    packsDir: root,
    id: 'voice-local',
    extra: [root, path.join(temp, 'legacy')],
    cwd: path.join(temp, 'cwd'),
    home: path.join(temp, 'home'),
  });
  assert.equal(candidates[0], localDir, '配置目录必须排第一');
  assert.equal(new Set(candidates).size, candidates.length, '候选目录不能重复');
  assert.ok(candidates.includes(path.join(temp, 'legacy', 'voice-local')), '旧目录也要参与候选');

  // 5) 空配置 → 未安装，但目录规则仍稳定（不抛错）
  const missing = detectLocalPack({ baseDir: path.join(temp, 'nope'), id: 'voice-local' });
  assert.equal(missing.installed, false);
  assert.equal(missing.dir, '');
  assert.equal(missing.external, false);

  // 6) 桥接与插件共用同一份规则：voice-packs.js 不许再自己维护一套标记表
  const packsSource = fs.readFileSync(path.resolve('src/voice-packs.js'), 'utf8');
  assert.ok(packsSource.includes("from './voice-pack-status.js'"), 'voice-packs 必须复用共享状态模块');
  assert.ok(!/existsSync\(path\.join\(dir, 'config\.example\.toml'\)\)/.test(packsSource), 'voice-packs 不能另写一套标记判定');

  console.log('✅ 语音包状态识别（共享规则/父目录/候选目录/external）通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
