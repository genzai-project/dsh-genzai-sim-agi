// P44：身份唯一出口 + 五面一体 + 第一人称口吻门禁（棘轮）。
// R2 起有 PENDING_VOICE/PENDING_PRESETS；R3–R8 逐轮删；R10 必须为空。
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, DEFAULT_MODULE_BODIES, PLATFORMS, PROMPT_SEGMENTS,
} from '../src/prompt-modules.js';
import { buildSelfIdentityBlock } from '../src/self-identity.js';
import { adminPromptBlock } from '../src/admin-identity.js';
import { buildPersonaIdentity } from '../src/persona-identity.js';
import { renderHandoffBlock } from '../src/subsystems/handoff.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const textOf = (s) => String(s.factoryBody || DEFAULT_MODULE_BODIES?.[s.id] || '');
const hasYou = (s) => /[你您]/.test(textOf(s));

// R2 起始白名单：还没改完的段；R3–R7 逐轮删；R10 必须为空。
const PENDING_VOICE = new Set([]);
const PENDING_PRESETS = new Set([]);

const byId = new Map(PROMPT_SEGMENTS.map((s) => [s.id, s]));

// ── 1. 身份唯一出口 ───────────────────────────────────────────────────────
{
  const who = byId.get('self-who');
  ok(Boolean(who), '存在 self-who');
  ok(who && /你是\{\{characterName\}\}/.test(textOf(who)), 'self-who 写“你是{角色名}”');
  ok(who && /我的主人是\{\{owner\}\}/.test(textOf(who)), 'self-who 写“我的主人是{主人}”');
  const unity = byId.get('self-unity');
  ok(Boolean(unity), '存在 self-unity');
  const u = unity ? textOf(unity) : '';
  for (const name of ['主循环', 'QQ/微信', 'B站', '工作', '画画', '游戏']) {
    ok(u.includes(name), `self-unity 含“${name}”`);
  }
  for (const line of ['短时记忆按场合隔离', '最近记忆按权限注入', 'home_memory_access', '权限不共享', '不是外人']) {
    ok(u.includes(line), `self-unity 含“${line}”`);
  }
  ok(!/[你您]/.test(u), 'self-unity 不含“你/您”');
}

// ── 2. 七个布局：身份/一体性在最前 ───────────────────────────────────────
{
  // P73-S2：第六面微信 26 段（九节脊梁，与 QQ 同构）；P80-S6：第七面游戏 20 段。
  const expected = { main: 19, qq: 28, wechat: 26, bili: 42, work: 23, paint: 17, game: 20 };
  for (const platform of PLATFORMS) {
    const ids = DEFAULT_LAYOUTS[platform] ?? [];
    ok(ids[0] === 'self-who' && ids[1] === 'self-unity', `${platform} 前两位是 self-who/self-unity`, ids.slice(0, 2).join(','));
    ok(ids.length === expected[platform], `${platform} 布局 ${expected[platform]} 段`, String(ids.length));
    ok(new Set(ids).size === ids.length, `${platform} 布局无重复`);
    ok(ids.every((id) => byId.has(id)), `${platform} 布局 id 都存在`);
  }
}

// ── 3. 除 self-who 外零“你”；白名单棘轮 ─────────────────────────────────
{
  for (const s of PROMPT_SEGMENTS) {
    if (s.id === 'self-who') continue;
    if (PENDING_VOICE.has(s.id)) {
      ok(hasYou(s), `待改段仍含“你”（${s.id}）`);
    } else {
      ok(!hasYou(s), `已改段不含“你”（${s.id}）`, textOf(s).slice(0, 60));
    }
  }
  const stale = [...PENDING_VOICE].filter((id) => !byId.has(id));
  ok(stale.length === 0, 'PENDING_VOICE 没有不存在的段', stale.join(','));
}

// ── 4. 共享身份块/管理员/交接：第一人称 ─────────────────────────────────
{
  const card = { qqNickname: '小鲸鱼', qqUin: '10001', biliName: '测试小鲸鱼', biliMid: '1425', personaName: '小鲸鱼' };
  for (const platform of ['qq', 'bili']) {
    const block = buildSelfIdentityBlock(card, { platform });
    ok(block.includes('我是谁'), `${platform} 自我块标题`);
    ok(!/[你您]/.test(block), `${platform} 自我块不含“你/您”`);
  }
  const admin = adminPromptBlock('qq', { qq: '10001', displayName: '主人', gentle: true }, { compact: false });
  ok(!/(?:你是|你应|你可以|你需要|你必须|你不要|你不能|你负责)/.test(admin), '管理员块无命令式第二人称');
  ok(!/[你您]/.test(buildPersonaIdentity({ name: '小鲸鱼', owner: '主人' })), '身份底座不含“你/您”');
  const handoff = renderHandoffBlock({ summary: '在改提示词', at: '2026-11-30T15:00:00.000Z' });
  ok(handoff.includes('接续') && handoff.includes('我先按交接做') && !/[你您]/.test(handoff), '交接块第一人称且不含“你/您”');
}

// ── 5. preset 白名单棘轮 ─────────────────────────────────────────────────
{
  const root = path.resolve('dsh/agent-presets');
  for (const name of fs.readdirSync(root)) {
    const file = path.join(root, name, 'agent.cordis.yml');
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/prefix:\s*\|-?\n([\s\S]*?)(?=\n\s*(?:suffix:|- id:)|$)/);
    const prefix = m ? m[1] : '';
    const has = /[你您]/.test(prefix);
    if (PENDING_PRESETS.has(name)) ok(has, `待改 preset 仍含“你”（${name}）`);
    else ok(!has, `已改 preset 不含“你”（${name}）`);
  }
}

if (failures) {
  console.error(`\n❌ test-prompt-voice 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-voice 通过');
