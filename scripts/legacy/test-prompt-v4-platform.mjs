// P5R-R1：提示词段 v4——v3 迁移、板块正文保存、复制、预览真实文本。
// P18-R2：全局 7 段已删；板块覆盖 API 暂时没有内建全局段可测（R3 的 project-map 再补），
// 这里保留迁移/保存/复制/预览/空内容回退的覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listPromptSegments, readPromptModules, saveSegment, savePlatformSegment,
  copyPromptModules,
} from './prompt-modules-v38.mjs';
import { composePrompt } from './prompt-compose-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-v4-'));
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-v4-copy-'));
const file = path.join(tmp, 'prompt-modules.json');

try {
  // ── 1. v3 → v4 迁移 ────────────────────────────────────────────────────
  fs.writeFileSync(file, JSON.stringify({
    version: 3,
    registryVersion: 6,
    layout: { main: ['main-framework'], qq: ['qq-framework'], bili: ['bili-framework'], work: ['work-framework'] },
    segments: {
      'qq-framework': { body: '【QQ 框架】v3 自定义正文', updatedAt: '2026-11-18T00:00:00.000Z' },
      identity: { body: '【身份】旧全局身份', updatedAt: '2026-11-18T00:00:00.000Z' },
    },
    defaults: {},
    languageMode: { qq: 'scene', bili: 'sim' },
  }), 'utf8');
  const migrated = readPromptModules(tmp);
  ok(migrated.version === 4, 'v3 读成 v4');
  ok(migrated.registryVersion >= 30, 'registryVersion 升到 30');
  ok(migrated.segments['qq-framework'].body === '【QQ 框架】v3 自定义正文', 'v3 板块正文保留');
  ok(!migrated.segments.identity, '已删的 identity 覆盖被清掉');

  // 首次写 v4 前留 v3 备份，且备份是原始 v3。
  saveSegment(tmp, { platform: 'qq', id: 'qq-framework', body: '【QQ 框架】新版' });
  ok(fs.existsSync(path.join(tmp, 'prompt-modules.v3.bak')), '写 v4 前留 v3 备份');
  const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v3.bak'), 'utf8'));
  ok(backup.version === 3 && backup.segments['qq-framework'].body === '【QQ 框架】v3 自定义正文', 'v3 备份内容原样');

  // ── 2. 板块段不允许“按板块覆盖”；已删段拒绝 ─────────────────────────
  {
    const nonGlobal = savePlatformSegment(tmp, { platform: 'qq', id: 'qq-time', body: 'x' });
    ok(nonGlobal.ok === false && nonGlobal.code === 'PROMPT_GLOBAL_ONLY', '板块段拒绝板块覆盖');
    const removed = savePlatformSegment(tmp, { platform: 'qq', id: 'identity', body: 'x' });
    ok(removed.ok === false && removed.code === 'PROMPT_MODULE', '已删的全局段拒绝覆盖');
  }

  // ── 3. 复制保留板块正文 ───────────────────────────────────────────────
  {
    saveSegment(tmp, { platform: 'bili', id: 'bili-framework', body: '【B站 框架】复制源' });
    const copied = copyPromptModules(tmp, tmp2);
    ok(copied.ok === true, '复制到其他角色');
    ok(listPromptSegments(tmp2, 'bili').segments.find((item) => item.id === 'bili-framework').body === '【B站 框架】复制源', '复制保留板块正文');
    ok(listPromptSegments(tmp2, 'qq').segments.find((item) => item.id === 'qq-framework').body === '【QQ 框架】新版', '复制保留 QQ 正文');
  }

  // ── 4. 预览 parts[].text ──────────────────────────────────────────────
  {
    const preview = composePrompt({
      characterDir: tmp,
      scope: 'bili',
      variant: 'wake',
      preview: true,
      includeText: true,
      ids: ['bili-framework'],
    });
    const part = preview.parts.find((item) => item.id === 'bili-framework');
    ok(part && part.text === '【B站 框架】复制源', '预览含真实分段文字');
    const runtime = composePrompt({ characterDir: tmp, scope: 'bili', variant: 'wake', ids: ['bili-framework'] });
    ok(runtime.parts.every((item) => !Object.prototype.hasOwnProperty.call(item, 'text')), '运行时不带分段正文');
  }

  // ── 5. 空内容不覆盖 ────────────────────────────────────────────────────
  {
    const empty = saveSegment(tmp, { platform: 'qq', id: 'qq-framework', body: '   ' });
    ok(empty.ok === true, '空正文保存成功');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-framework').body.includes('【QQ 框架】'), '空正文 = 回到出厂');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmp2, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-v4-platform 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-v4-platform 通过');
