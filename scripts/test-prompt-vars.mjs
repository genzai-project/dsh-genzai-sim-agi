// P5R-R1：提示词变量——owner 角色卡优先、回退、模板扫描、未解析检查。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OWNER_FALLBACK, VARIABLE_DEFS, ownerFromConfig, readOwnerFromCard, resolveOwner,
  readCharacterName, resolvePromptVars, listTemplateVars, findUnresolvedVars,
} from '../src/prompt-vars.js';
import { PROMPT_SEGMENTS } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-vars-'));
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-vars-empty-'));

function writeCard(dir, { name = '小鲸鱼', owner = '理安' } = {}) {
  fs.writeFileSync(path.join(dir, 'character-card.json'), JSON.stringify({
    version: 1,
    characterId: 'c1',
    name,
    values: { ji: { family: { owner } } },
    customFields: {},
    removedFields: [],
  }), 'utf8');
}

try {
  writeCard(tmp);
  ok(readOwnerFromCard(tmp) === '理安', '角色卡 owner 读取');
  ok(readCharacterName(tmp) === '小鲸鱼', '角色名读取');
  ok(resolveOwner({ characterDir: tmp, config: { admin: { displayName: '设置名' } } }) === '理安', '角色卡优先于设置');
  ok(ownerFromConfig({ admin: { displayName: '设置名' } }) === '设置名', '设置回退');
  ok(resolveOwner({ characterDir: emptyDir, config: {} }) === OWNER_FALLBACK, '空卡回退「主人」');
  ok(resolveOwner({ characterDir: '', config: {} }) === OWNER_FALLBACK, '无角色目录回退');

  writeCard(tmp, { owner: '' });
  ok(readOwnerFromCard(tmp) === '', '空 owner 读出空串');
  ok(resolveOwner({ characterDir: tmp, config: { admin: { displayName: '设置名' } } }) === '设置名', '空 owner 用设置回退');

  writeCard(tmp); // 恢复
  const vars = resolvePromptVars({
    characterDir: tmp,
    platform: 'qq',
    config: { admin: { displayName: '设置名', qq: '10001', biliMid: '20002', biliName: 'B站主人' }, timezone: 'Asia/Shanghai' },
  });
  ok(vars.owner === '理安', 'resolvePromptVars owner');
  ok(vars.characterName === '小鲸鱼', 'resolvePromptVars 角色名');
  ok(vars.ownerQQ === '10001' && vars.ownerBiliMid === '20002' && vars.ownerBiliName === 'B站主人', '配置变量');
  ok(vars.platform === 'qq', '平台变量');

  ok(VARIABLE_DEFS.owner.editable === true, 'owner 标为可编辑');
  ok(VARIABLE_DEFS.characterName.editable === false, '角色名只读');
  ok(listTemplateVars('a {{owner}} b {{x}} c {{owner}}').join(',') === 'owner,x', '模板变量去重保序');
  ok(listTemplateVars('').length === 0, '无变量');
  ok(findUnresolvedVars('{{owner}} {{x}}', { owner: '理安' }).join(',') === 'x', '未解析变量');
  ok(findUnresolvedVars('{{owner}}', { owner: '' }).join(',') === 'owner', '空值也算未解析');
  // P11 后：正文里出现的每个模板变量都必须在 VARIABLE_DEFS 登记；
  // 否则 UI 会把它当成“确实没有值”，而不是“运行时提供”。
  const missing = [];
  for (const seg of PROMPT_SEGMENTS) {
    for (const name of listTemplateVars(seg.factoryBody || '')) {
      if (name === 'text') continue;
      if (!VARIABLE_DEFS[name]) missing.push(`${name}（${seg.id}）`);
    }
  }
  ok(missing.length === 0, '模板变量全部登记', missing.join('、'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-vars 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-vars 通过');
