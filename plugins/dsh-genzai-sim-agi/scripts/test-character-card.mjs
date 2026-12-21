#!/usr/bin/env node
/**
 * test-character-card.mjs —— 六维角色卡后端契约（离线，临时 DSH_HOME）。
 * 覆盖：默认模板、保存/读取、空字段不渲染、secret/private 过滤、patch 未知字段拒绝、
 *       重命名同步、旧 persona 作为 legacy、预览。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-card-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-card-dsh-'));
fs.mkdirSync(path.join(tempRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'roles'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'src', 'bridge.js'), '// fixture\n');
fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({ ownerQQ: '10001', allow: { private: ['10001'], groups: [] } }, null, 2));
fs.writeFileSync(path.join(tempDsh, 'config.json'), JSON.stringify({ role: { maxInjectChars: 6000 } }, null, 2));
process.env.SURFCORE_ROOT = tempRoot;
process.env.DSH_HOME = tempDsh;
process.env.USERPROFILE = tempDsh;
process.env.SURFCORE_SKIP_AUTOSTART = '1';
process.env.SURFCORE_DISABLE_MEMORY_TIMER = '1';
process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';
process.env.SURFCORE_DISABLE_PLATFORM_RESTART = '1';

const { apply } = await import('../lib/index.js');
const store = await import('../../../src/character-persona.js');

const routes = [];
const ctx = {
  webServer: { register(route) { routes.push(route); return () => {}; } },
  get(name) { return name === 'connection' ? { requestRejection: () => false } : null; },
  effect(fn) { fn(); return () => {}; },
  sessionController: { inspect: async () => ({ events: [] }), create: async () => ({}), prompt: async () => ({ accepted: true }), cancel: async () => ({ accepted: true }) },
  settings: null,
};
apply(ctx);
function fakeRes() {
  return { statusCode: 200, headers: {}, body: '', writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {}; }, end(body = '') { this.body += body; } };
}
function fakeReq(method, url, body) {
  const req = new EventEmitter();
  req.method = method; req.url = url; req.headers = { host: '127.0.0.1:58750', ...(body ? { 'content-type': 'application/json' } : {}) };
  if (body) process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
  return req;
}
async function invoke(method, p, body) {
  const route = routes.find((r) => r.path === '/dsh-genzai-sim-agi/api');
  const res = fakeRes();
  await route.handler(fakeReq(method, `/dsh-genzai-sim-agi/api${p}`, body), res);
  return { status: res.statusCode, data: JSON.parse(res.body || '{}') };
}

try {
  const created = await invoke('POST', '/characters', { action: 'create', name: '测试鲸', personaText: '# 角色卡：测试鲸\n\n旧版人格：喜欢下雨天。', load: true });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.created?.character?.id || created.data.character?.id;

  const initial = await invoke('GET', `/character-card?id=${id}`);
  assert.equal(initial.status, 200, JSON.stringify(initial.data));
  assert.ok(initial.data.card.legacy.personaText.includes('旧版人格'), '旧 persona 必须作为 legacy 读出来');
  assert.equal(initial.data.stats.filled, 0, '新角色六维应为空（模板不自动灌入）');

  const tpl = await invoke('POST', '/character-card', { action: 'apply-template', id });
  assert.equal(tpl.status, 200, JSON.stringify(tpl.data));
  assert.ok(tpl.data.stats.filled >= 10, `模板字段太少：${tpl.data.stats.filled}`);
  assert.equal(tpl.data.card.values.ji.identity.realName, '鲸鲸');
  // P58：新角色默认只给核心字段；「填模板」只写核心，冷门默认值（色觉/嗅觉等）不灌入。
  assert.equal(tpl.data.card.values.xing.senses.colorVision, '', '冷门字段默认值不应被模板灌入');
  assert.equal(tpl.data.card.removedFields.length, 66, '新角色默认隐藏 66 个冷门字段');
  assert.equal(tpl.data.stats.total, 107, '默认视图应只有 107 个核心字段');
  const tplAllFields = tpl.data.schemaAll.dimensions.flatMap((dimension) => dimension.groups.flatMap((group) => group.fields));
  assert.equal(tplAllFields.length, 173, 'schemaAll 应含全部 173 项（显示全部用）');
  assert.equal(tplAllFields.filter((field) => field.hidden === true).length, 66, 'schemaAll 应标出 66 个默认隐藏项');

  const saved = await invoke('POST', '/character-card', { action: 'save', id, card: tpl.data.card });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const cardPath = store.characterPaths(id).card;
  assert.ok(fs.existsSync(cardPath), 'character-card.json 没写盘');
  const persona = fs.readFileSync(store.characterPaths(id).persona, 'utf8');
  assert.match(persona, /本名：鲸鲸/);
  assert.equal(persona.includes('身份证号'), false, 'secret 字段不能出现在 persona.md');

  const group = saved.data.previews['qq-group'];
  assert.equal(group.text.includes('身份证号'), false, '群聊预览不应有 secret');
  assert.equal(group.text.includes('初恋'), false, '群聊预览不应有 private');
  const priv = saved.data.previews['qq-private'];
  assert.equal(priv.text.includes('身份证号'), false, 'secret 永不注入');
  assert.ok(priv.text.includes('旧版人格') || priv.text.includes('喜欢下雨天'), '私聊应保留旧版补充');

  const patched = await invoke('POST', '/character-card', { action: 'patch', id, patch: { shen: { views: { worldView: '世界是流动的' } } } });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.ok(patched.data.changed.some((item) => item.path === 'shen.views.worldView'));

  const unknown = await invoke('POST', '/character-card', { action: 'patch', id, patch: { nope: { x: 1 } } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.code, 'CARD_UNKNOWN_FIELD');

  // 自定义项：每个子维可加/删；原版项可隐藏并一键补全。
  const beforeTotal = patched.data.stats.total;
  const added = await invoke('POST', '/character-card', { action: 'add-field', id, dimension: 'ji', group: 'identity', label: '口头禅' });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  const custom = added.data.field;
  assert.ok(custom?.path, '新增自定义项应返回 path');
  const identityGroup = added.data.schema.dimensions.find((d) => d.id === 'ji').groups.find((g) => g.id === 'identity');
  assert.ok(identityGroup.fields.some((f) => f.id === custom.id && f.custom === true), 'schema 应包含自定义项');
  assert.equal(added.data.stats.total, beforeTotal + 1, '自定义项应计入总数');

  const customPatched = await invoke('POST', '/character-card', { action: 'patch', id, patch: { ji: { identity: { [custom.id]: '嘿嘿' } } } });
  assert.equal(customPatched.status, 200, JSON.stringify(customPatched.data));
  assert.ok(customPatched.data.changed.some((item) => item.path === custom.path), '自定义项应可 patch');
  assert.match(customPatched.data.previews['qq-group'].text, /口头禅：嘿嘿/);

  await invoke('POST', '/character-card', { action: 'patch', id, patch: { ji: { identity: { alias: '小鲸鱼' } } } });
  const hidden = await invoke('POST', '/character-card', { action: 'remove-field', id, path: 'ji.identity.alias' });
  assert.equal(hidden.status, 200, JSON.stringify(hidden.data));
  assert.ok(hidden.data.schema.removedFields.some((item) => item.path === 'ji.identity.alias'), '隐藏项应出现在 removedFields');
  const hiddenGroup = hidden.data.schema.dimensions.find((d) => d.id === 'ji').groups.find((g) => g.id === 'identity');
  assert.ok(hiddenGroup.removed.some((item) => item.path === 'ji.identity.alias'), '子维 removed 清单也要带 path');
  assert.equal(hidden.data.card.values.ji.identity.alias, '小鲸鱼', '隐藏原版项必须保留值');
  assert.ok(!hidden.data.previews['qq-group'].text.includes('别名：'), '隐藏后不应再渲染');

  const restored = await invoke('POST', '/character-card', { action: 'restore-fields', id, dimension: 'ji', group: 'identity' });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  assert.ok(restored.data.restored.some((item) => item.path === 'ji.identity.alias'), '补全应返回恢复项');
  assert.equal(restored.data.card.values.ji.identity.alias, '小鲸鱼', '补全后值应原样回来');
  assert.match(restored.data.previews['qq-group'].text, /别名：小鲸鱼/);

  // 全局补全（不传 dimension/group）也要能恢复其他维度隐藏的项。
  await invoke('POST', '/character-card', { action: 'remove-field', id, path: 'shen.views.worldView' });
  const restoredAll = await invoke('POST', '/character-card', { action: 'restore-fields', id });
  assert.equal(restoredAll.status, 200, JSON.stringify(restoredAll.data));
  assert.ok(restoredAll.data.restored.some((item) => item.path === 'shen.views.worldView'), '全局补全应覆盖所有维度');
  assert.equal(restoredAll.data.schema.removedFields.length, 0, '补全后不应再有隐藏项');
  assert.equal(restoredAll.data.schema.counts.hidden, 0, '补全后不应再有隐藏项');
  assert.equal(restoredAll.data.schema.counts.visible, 173 + 1, '补全原版后默认视图应恢复全部 173 项 + 1 个自定义项（可逆）');

  const deletedCustom = await invoke('POST', '/character-card', { action: 'remove-field', id, path: custom.path });
  assert.equal(deletedCustom.status, 200, JSON.stringify(deletedCustom.data));
  assert.ok(!deletedCustom.data.schema.dimensions.find((d) => d.id === 'ji').groups
    .find((g) => g.id === 'identity').fields.some((f) => f.id === custom.id), '删除自定义项后 schema 不应再有它');

  const renamed = await invoke('POST', '/characters', { action: 'rename', id, name: '新名字' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal(store.readCurrentCharacter().name, '新名字');
  assert.equal(store.readManifest(id).name, '新名字');
  const afterRename = await invoke('GET', `/character-card?id=${id}`);
  assert.equal(afterRename.data.character.name, '新名字');
  assert.equal(afterRename.data.card.name, '新名字');
  assert.equal(afterRename.data.card.values.ji.identity.realName, '鲸鲸', '已有本名不应被重命名覆盖');

  const preview = await invoke('POST', '/character-card', { action: 'preview', id, audience: 'qq-group' });
  assert.equal(preview.status, 200);
  assert.ok(preview.data.text.includes('世界观'), '世界观是 public，群聊预览应包含');

  // 用户模板：当前角色的六维（含自定义项）存成模板；新角色套用时只补空字段。
  {
    const extra = await invoke('POST', '/character-card', { action: 'add-field', id, dimension: 'ji', group: 'identity', label: '模板口头禅' });
    assert.equal(extra.status, 200, JSON.stringify(extra.data));
    await invoke('POST', '/character-card', { action: 'patch', id, patch: { ji: { identity: { [extra.data.field.id]: '模板值' } } } });
    const tplSaved = await invoke('POST', '/character-card', { action: 'save-as-template', id });
    assert.equal(tplSaved.status, 200, JSON.stringify(tplSaved.data));
    assert.equal(tplSaved.data.template.exists, true);
    assert.equal(tplSaved.data.template.name, '新名字', '模板名默认用角色名');
    const afterTpl = await invoke('GET', `/character-card?id=${id}`);
    assert.equal(afterTpl.data.template.exists, true, 'GET 应返回用户模板摘要');

    const created2 = await invoke('POST', '/characters', { action: 'create', name: '模板目标', load: true });
    assert.equal(created2.status, 200, JSON.stringify(created2.data));
    const id2 = created2.data.created?.character?.id || created2.data.character?.id;
    // 目标角色先手填一个字段：套模板不能覆盖它。
    await invoke('POST', '/character-card', { action: 'save', id: id2, card: { name: '模板目标', values: { ji: { identity: { realName: '目标自填' } } } } });
    const applied = await invoke('POST', '/character-card', { action: 'apply-template', id: id2 });
    assert.equal(applied.status, 200, JSON.stringify(applied.data));
    assert.equal(applied.data.templateSource, 'user', '有用户模板时默认套用户模板');
    assert.equal(applied.data.card.values.ji.identity.realName, '目标自填', '已填字段不能被模板覆盖');
    assert.ok(applied.data.card.values.xi.food.favoriteFood, '空字段应从用户模板补齐');
    const customField = Object.values(applied.data.card.customFields).flat().find((item) => item.label === '模板口头禅');
    assert.ok(customField, '自定义项定义应一起复制');
    assert.equal(applied.data.card.values.ji.identity[customField.id], '模板值', '自定义项的值也要复制');
    const builtin = await invoke('POST', '/character-card', { action: 'apply-template', id: id2, useDefault: true });
    assert.equal(builtin.data.templateSource, 'builtin', 'useDefault=true 明确套内置模板');
    assert.equal(builtin.data.card.values.ji.identity.realName, '目标自填', '内置模板也不能覆盖已填字段');

    // 存档命名：以角色名为前缀；可删除单份存档。
    const snap = await invoke('POST', '/characters', { action: 'snapshot', id: id2, label: '手动' });
    assert.equal(snap.status, 200, JSON.stringify(snap.data));
    assert.ok(String(snap.data.slot).startsWith('模板目标-手动-'), `存档名应以角色名为前缀：${snap.data.slot}`);
    const overview = await invoke('GET', '/characters');
    const row = (overview.data.snapshots ?? []).find((item) => item.slot === snap.data.slot);
    assert.ok(row, '快照列表应包含刚存的档');
    assert.ok(String(row.label).startsWith('模板目标 · '), `快照应有可读 label：${row.label}`);
    const removed = await invoke('POST', '/characters', { action: 'remove-snapshot', id: id2, slot: snap.data.slot });
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
    assert.ok(!(removed.data.snapshots ?? []).some((item) => item.slot === snap.data.slot), '删除后列表不应再有它');
  }
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tempDsh, { recursive: true, force: true }); } catch {}
}
console.log('✓ test-character-card');
process.exit(0);
