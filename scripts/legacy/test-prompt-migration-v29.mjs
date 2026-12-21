// P44：registry 28 → 29 迁移测试。
// 覆盖：新段插最前、旧出厂覆盖按 hash 删除、用户改过保留、空布局不补、paint 保留、备份。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migratePromptModules, readPromptModules } from './prompt-modules-v38.mjs';

// P44-R3 起默认正文已改第一人称；这里固定 registry 28 的旧默认正文来测 hash 清理。
const OLD_MAIN_EXPRESSION = '【内心与规划】只写第一人称内心，不对主人喊话；需要主人知道写心念/规划/命令；每个事件至少更新两项内心/规划，不重复读。';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p44-migrate-'));
const file = path.join(tmp, 'prompt-modules.json');
const store = {
  version: 4,
  registryVersion: 28,
  updatedAt: '2026-11-30T00:00:00.000Z',
  layout: {
    main: ['main-time', 'main-head'],
    qq: [],
    bili: ['bili-time'],
    work: [],
    paint: ['paint-time'],
  },
  segments: {
    // 逐字等于旧出厂 → 应删
    'main-expression': { body: OLD_MAIN_EXPRESSION },
    // 用户改过 → 应保留
    'main-head': { body: '我是自定义的主循环头' },
    // 自定义段 → 应保留
    'custom-x': { title: '自定义段', scope: 'main', body: '自定义正文', inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};
fs.writeFileSync(file, JSON.stringify(store, null, 2));

// 1) dry-run
{
  const r = migratePromptModules(tmp, { dryRun: true });
  ok(r.ok === true && r.dryRun === true, 'dry-run ok');
  ok(r.from === 28 && r.to >= 30, 'dry-run 28→30（含 v29→v30）', `${r.from}->${r.to}`);
  ok(r.removedOverrides.includes('main-expression'), 'dry-run 识别旧出厂覆盖');
  ok(r.keptOverrides.includes('main-head'), 'dry-run 保留用户改过');
  ok(r.keptOverrides.includes('custom-x'), 'dry-run 保留自定义段');
  ok(r.layoutAdded.main.includes('self-who') && r.layoutAdded.main.includes('self-unity'), 'dry-run main 补两段');
  ok(r.layoutAdded.qq.length === 0, 'dry-run 空 qq 布局不补');
  ok(r.layoutAdded.paint.includes('self-who') && r.layoutAdded.paint.includes('self-unity'), 'dry-run paint 补两段');
  ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v28.bak')), 'dry-run 不写备份');
}

// 2) 真迁移
{
  const r = migratePromptModules(tmp);
  ok(r.ok === true && r.from === 28 && r.to >= 30, 'migrate 28→30');
  ok(fs.existsSync(path.join(tmp, 'prompt-modules.v28.bak')), '迁移前留 v28 备份');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(raw.registryVersion >= 30, '写回 registry 30', String(raw.registryVersion));
  ok(raw.layout.main.slice(0, 2).join(',') === 'self-who,self-unity', 'main 前两位');
  ok(raw.layout.qq.length === 0, 'qq 空布局仍空');
  ok(raw.layout.paint.slice(0, 2).join(',') === 'self-who,self-unity', 'paint 前两位');
  ok(!('main-expression' in raw.segments), '旧出厂覆盖已删');
  ok(raw.segments['main-head']?.body === '我是自定义的主循环头', '用户改过的主循环头保留');
  ok(raw.segments['custom-x']?.body === '自定义正文', '自定义段保留');
  ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
  ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
}

// 3) 再读一次，布局仍是 29（幂等）
{
  const read = readPromptModules(tmp);
  ok(read.registryVersion >= 30, '再读 registry 30');
  ok(read.layout.main[0] === 'self-who' && read.layout.main[1] === 'self-unity', '再读 main 前两位');
  ok(read.segments['main-head']?.body === '我是自定义的主循环头', '再读用户改过仍在');
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`\n❌ test-prompt-migration-v29 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v29 通过');
