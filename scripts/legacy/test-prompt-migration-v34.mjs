#!/usr/bin/env node
/**
 * P52-F2：registry 33 → 34 迁移。
 *
 * 钉住：只在 self-unity / qq-checklist / bili-checklist / qq-takeover 去“看不到/要申请”旧口径；
 *       只清逐字等于 v33 出厂的这 4 段覆盖，用户改过的正文逐字保留；
 *       不动退役段、不动 B站 bili-tools、不改布局（只防御性去重）；
 *       写前留 prompt-modules.v33.bak；dry-run 不写；再次迁移 alreadyCurrent。
 * 运行：node scripts/test-prompt-migration-v34.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REGISTRY_VERSION, findSegmentDef, migratePromptModules, readPromptModules,
} from './prompt-modules-v38.mjs';
import { LEGACY_V33_BODY_HASHES } from './prompt-legacy-v33.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const factoryBody = (id) => String(findSegmentDef(id)?.factoryBody ?? '');
const sha = (body) => crypto.createHash('sha256').update(String(body ?? '')).digest('hex');

// 从 v34 出厂正文反推 v33 出厂正文（只反推本次改的那几行）。
const NEW_UNITY = '短时记忆按场合分开存，但最近动静会自动带给我；要看全文用工具；不要说自己看不到，也不要为读另一面去申请。';
const OLD_UNITY = '短时记忆按会话分开，是因为场合不同，不是分成五个人；要读另一边，走 home_memory_access / 信箱 / 命令，不假装自己亲眼看过。';
const NEW_ITEM = '别处最近动静会自动带；要看全文用工具；只有写/权限/跨面操作才问我的主循环，不说不看。';
const OLD_QQ_ITEM = '别处记忆读不到是隔离；我想读先 home_command(ask) 问我的主循环，不自己越界。';
const NEW_TAKEOVER = '最近动静会自动带；要看全文用工具；只有写/权限/跨面操作才请我的主循环判断，不自己越界读/批准。';
const OLD_TAKEOVER = '我必须 home_command(ask) 转给我的主循环判断；不自己越界读，也不自己批准。';
// P53-R6（registry 35）在 bili-checklist 末尾追加的 video_cli 分工；反推 v33 时一并去掉。
const V35_BILI_ITEM = '5) 听音频/识曲/音乐材料用 video_cli；B站 操作仍走 bili_cli，不混用。';
// P53-R10（registry 36）又改了第 5 条并加第 6 条；先把 v37 反推回 v36，再反推回 v35。
const V36_BILI_ITEM5 = '5) 听音频/识曲/音乐材料用 video_cli（music --materials）；B站 操作仍走 bili_cli，不混用。';
const V36_BILI_ITEM6 = '6) 有 AI 歌材料时写 ≤500 字“听懂了什么”：只引材料、没听清直说、不编歌名/歌手；深看再 home_memory_deep(add-long)。';
// P54-R4（registry 37）在 bili-checklist 末尾加的第 7 条追问。
const V37_BILI_ITEM = '7) 想追问某分钟/为什么笑/两版对比，用 video_cli ask 取证据+关键帧，自己回答；不编画面里没有的。';
// P54-R14（registry 38）在 bili-checklist 末尾加的第 8 条 home_music；反推 v33 时先去掉。
const V38_BILI_ITEM = '8) 深度听音乐/念笔记用 home_music；第一次会等约 43 秒，用完自动卸。';

const newUnity = factoryBody('self-unity');
const newQqChecklist = factoryBody('qq-checklist');
const newBiliChecklist = factoryBody('bili-checklist')
  .replace(`\n${V38_BILI_ITEM}`, '')
  .replace(`\n${V37_BILI_ITEM}`, '');
const newTakeover = factoryBody('qq-takeover');
const oldUnity = newUnity.replace(NEW_UNITY, OLD_UNITY);
const oldQqChecklist = newQqChecklist.replace(NEW_ITEM, OLD_QQ_ITEM);
const v35BiliChecklist = newBiliChecklist.replace(V36_BILI_ITEM5, V35_BILI_ITEM).replace(`\n${V36_BILI_ITEM6}`, '');
const oldBiliChecklist = v35BiliChecklist.replace(NEW_ITEM, OLD_QQ_ITEM).replace(`\n${V35_BILI_ITEM}`, '');
const oldTakeover = newTakeover.replace(NEW_TAKEOVER, OLD_TAKEOVER);

ok(REGISTRY_VERSION >= 34, 'registry >= 34', String(REGISTRY_VERSION));
for (const [id, body] of [['self-unity', newUnity], ['qq-checklist', newQqChecklist], ['bili-checklist', newBiliChecklist], ['qq-takeover', newTakeover]]) {
  ok(body.includes(NEW_UNITY) || body.includes(NEW_ITEM) || body.includes(NEW_TAKEOVER), `${id} 出厂已是新口径`);
}
ok(oldUnity.includes(OLD_UNITY) && oldUnity !== newUnity, '能反推 v33 self-unity');
ok(oldQqChecklist.includes(OLD_QQ_ITEM), '能反推 v33 qq-checklist');
ok(oldBiliChecklist.includes(OLD_QQ_ITEM), '能反推 v33 bili-checklist');
ok(oldTakeover.includes(OLD_TAKEOVER), '能反推 v33 qq-takeover');
ok(sha(oldUnity) === LEGACY_V33_BODY_HASHES['self-unity'], 'self-unity v33 hash 对得上');
ok(sha(oldQqChecklist) === LEGACY_V33_BODY_HASHES['qq-checklist'], 'qq-checklist v33 hash 对得上');
ok(sha(oldBiliChecklist) === LEGACY_V33_BODY_HASHES['bili-checklist'], 'bili-checklist v33 hash 对得上');
ok(sha(oldTakeover) === LEGACY_V33_BODY_HASHES['qq-takeover'], 'qq-takeover v33 hash 对得上');

const MAIN_LAYOUT = ['self-unity', 'main-checklist', 'main-checklist'];
const QQ_LAYOUT = ['qq-checklist', 'qq-takeover', 'custom-qq'];
const BILI_TOOLS_CUSTOM = '【B站 工具速查】主人手改过，迁移不许动。';
const CUSTOM_QQ = '【自定义 QQ 段】保留';
const store = {
  version: 4,
  registryVersion: 33,
  updatedAt: '2026-12-05T00:00:00.000Z',
  layout: {
    main: [...MAIN_LAYOUT],
    qq: [...QQ_LAYOUT],
    bili: ['bili-checklist', 'bili-tools'],
    work: [],
    paint: [],
  },
  segments: {
    // 逐字等于 v33 出厂 → 应删，让 v34 新正文生效。
    'self-unity': { body: oldUnity, updatedAt: '2026-12-05T00:00:00.000Z' },
    'qq-checklist': { body: oldQqChecklist, updatedAt: '2026-12-05T00:00:00.000Z' },
    'bili-checklist': { body: oldBiliChecklist, updatedAt: '2026-12-05T00:00:00.000Z' },
    'qq-takeover': { body: oldTakeover, updatedAt: '2026-12-05T00:00:00.000Z' },
    // 不在本次范围 → 逐字保留。
    'bili-tools': { body: BILI_TOOLS_CUSTOM, updatedAt: '2026-12-05T00:00:00.000Z' },
    'custom-qq': { title: '自定义 QQ 段', scope: 'qq', body: CUSTOM_QQ, inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p52-v34-'));
const file = path.join(tmp, 'prompt-modules.json');
const originalText = `${JSON.stringify(store, null, 2)}\n`;
fs.writeFileSync(file, originalText);

// 第二个夹具：主人改过 qq-takeover 的覆盖，迁移后逐字保留。
const tmpEdited = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p52-v34-edited-'));
const editedStore = JSON.parse(JSON.stringify(store));
editedStore.segments['qq-takeover'] = {
  body: `${oldTakeover}\n（主人自己加的一句）`, updatedAt: '2026-12-05T00:00:00.000Z',
};
const editedFile = path.join(tmpEdited, 'prompt-modules.json');
fs.writeFileSync(editedFile, `${JSON.stringify(editedStore, null, 2)}\n`);

try {
  // 1) dry-run：只算不写
  {
    const r = migratePromptModules(tmp, { dryRun: true });
    ok(r.ok === true && r.dryRun === true, 'dry-run ok');
    ok(r.from === 33 && r.to === REGISTRY_VERSION, 'dry-run 33→当前', `${r.from}->${r.to}`);
    for (const id of ['self-unity', 'qq-checklist', 'bili-checklist', 'qq-takeover']) {
      ok(r.removedOverrides.includes(id), `dry-run 识别 v33 出厂覆盖 ${id}`);
    }
    ok(r.keptOverrides.includes('bili-tools') && r.keptOverrides.includes('custom-qq'),
      'dry-run 不动 B站 bili-tools 与自定义段');
    ok(fs.readFileSync(file, 'utf8') === originalText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v33.bak')), 'dry-run 不写备份');
  }

  // 2) 真迁移
  {
    const r = migratePromptModules(tmp);
    ok(r.ok === true && r.from === 33 && r.to === REGISTRY_VERSION, 'migrate 33→当前');
    ok(fs.existsSync(path.join(tmp, 'prompt-modules.v33.bak')), '迁移前留 v33 备份');
    const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v33.bak'), 'utf8'));
    ok(backup.registryVersion === 33 && JSON.stringify(backup) === JSON.stringify(store),
      '备份是迁移前原样');

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(raw.registryVersion === REGISTRY_VERSION, '写回当前 registry', String(raw.registryVersion));
    for (const id of ['self-unity', 'qq-checklist', 'bili-checklist', 'qq-takeover']) {
      ok(!(id in raw.segments), `v33 出厂覆盖已清 ${id}`);
    }
    ok(raw.segments['bili-tools']?.body === BILI_TOOLS_CUSTOM, 'B站 bili-tools 逐字保留');
    ok(raw.segments['custom-qq']?.body === CUSTOM_QQ, '自定义段逐字保留');
    ok(raw.layout.main.join(',') === ['self-unity', 'main-checklist'].join(','),
      'main 布局只去重保序', raw.layout.main.join(','));
    ok(raw.layout.qq.join(',') === ['qq-checklist', 'qq-takeover', 'custom-qq'].join(','),
      'qq 布局保序', raw.layout.qq.join(','));
    ok(raw.layout.bili.join(',') === 'bili-checklist,bili-tools', 'bili 布局未动');
    ok(raw.layout.work.length === 0 && raw.layout.paint.length === 0, '空布局仍空');
    ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
    ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
  }

  // 3) 再读：新出厂正文生效；退役段没被复活
  {
    const read = readPromptModules(tmp);
    ok(read.registryVersion === REGISTRY_VERSION, '再读当前 registry');
    ok(String(findSegmentDef('self-unity')?.factoryBody ?? '').includes(NEW_UNITY), '新 self-unity 生效');
    ok(String(findSegmentDef('qq-checklist')?.factoryBody ?? '').includes(NEW_ITEM), '新 qq-checklist 生效');
    ok(String(findSegmentDef('bili-checklist')?.factoryBody ?? '').includes(NEW_ITEM), '新 bili-checklist 生效');
    ok(String(findSegmentDef('qq-takeover')?.factoryBody ?? '').includes(NEW_TAKEOVER), '新 qq-takeover 生效');
    ok(read.segments['bili-tools']?.body === BILI_TOOLS_CUSTOM, '再读 B站 覆盖仍保留');
    ok(findSegmentDef('main-tick-steps')?.retired === true, '退役段仍是 retired（没被复活）');
  }

  // 4) 幂等
  {
    const before = fs.readFileSync(file, 'utf8');
    const again = migratePromptModules(tmp);
    ok(again.ok === true && again.alreadyCurrent === true, '再次迁移 alreadyCurrent');
    ok(fs.readFileSync(file, 'utf8') === before, '幂等：文件不再变化');
  }

  // 5) 主人改过的 qq-takeover 不被清
  {
    const r = migratePromptModules(tmpEdited);
    ok(r.ok === true && r.from === 33 && r.to === REGISTRY_VERSION, 'edited migrate 33→当前');
    const raw = JSON.parse(fs.readFileSync(editedFile, 'utf8'));
    ok(raw.segments['qq-takeover']?.body === editedStore.segments['qq-takeover'].body,
      '用户改过的 qq-takeover 逐字保留');
    ok(!r.removedOverrides.includes('qq-takeover'), '用户改过的 qq-takeover 不记为删除');
    ok(r.removedOverrides.includes('self-unity'), '其余 v33 出厂覆盖照常清');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmpEdited, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-v34 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v34 通过');
