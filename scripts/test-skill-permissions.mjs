// P27-R2：读者名单唯一判据——QQ 群/私聊/主人私聊/B站/桌宠 + 旧 scope 兼容。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SKILL_READERS, normalizeReaders, legacyScopeToReaders, scopeSummary,
  canReadSkill, channelFromKey, readersForChannel, SKILL_READER_LABELS,
} from '../src/skill-permissions.js';
import { SELF_VIEW_READERS } from '../src/memory-consolidation.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

function entry(readers, extra = {}) {
  return { readers, ...extra };
}

// 名单本身
ok(SKILL_READERS.length === 8, '读者名单 8 项（P73-S2 加微信 群聊/私聊）');
ok(Object.keys(SKILL_READER_LABELS).length === 8, '每项都有中文名');
ok(readersForChannel('main') === null && readersForChannel('work') === null, '主循环/工作 = 全读');
ok(readersForChannel('*') === null, '* = 全读');
ok(normalizeReaders(['qq-group', 'bili', 'bili', 'nope']).join(',') === 'qq-group,bili', '读者去重/过滤非法值');
ok(normalizeReaders([], 'global').length === 0, '显式空数组不按旧 scope 回填');
ok(normalizeReaders(undefined, 'global').length === 5, '旧 global 映射成五个读者');
ok(legacyScopeToReaders('qq-private').join(',') === 'qq-private', '旧 qq-private 映射');
ok(scopeSummary(['qq-group', 'qq-private', 'bili', 'paint', 'pet']) === 'global', '全读者压回 global 展示');
ok(scopeSummary([]) === 'custom', '空读者展示为自定义');

// 判定矩阵
const qqGroup = entry(['qq-group']);
ok(canReadSkill(qqGroup, 'qq-group'), 'QQ 群能读群技巧');
ok(!canReadSkill(qqGroup, 'qq-private'), 'QQ 私聊不能读群技巧');
ok(!canReadSkill(qqGroup, 'bili') && !canReadSkill(qqGroup, 'pet'), 'B站/桌宠不能读群技巧');

const qqPrivate = entry(['qq-private']);
ok(canReadSkill(qqPrivate, 'qq-private'), 'QQ 普通私聊能读');
ok(canReadSkill(qqPrivate, 'qq-owner'), 'QQ 主人私聊也能读普通私聊技巧');
ok(!canReadSkill(qqPrivate, 'qq-group'), '普通私聊技巧不进群');

const ownerOnly = entry(['qq-owner']);
ok(canReadSkill(ownerOnly, 'qq-owner'), '主人私聊专用技巧能读');
ok(!canReadSkill(ownerOnly, 'qq-private'), '主人私聊专用技巧不进其他私聊');
ok(!canReadSkill(ownerOnly, 'qq-group'), '主人私聊专用技巧不进群');

const empty = entry([]);
for (const channel of ['qq-group', 'qq-private', 'qq-owner', 'wechat-group', 'wechat-private', 'bili', 'paint', 'pet']) {
  ok(!canReadSkill(empty, channel), `空读者 ${channel} 不能读`);
}
ok(canReadSkill(empty, 'main') && canReadSkill(empty, 'work'), '空读者主循环/工作能读');

// 旧数据没有 readers：按 scope
ok(canReadSkill({ scope: 'qq-group' }, 'qq-group'), '旧 scope qq-group 兼容');
ok(canReadSkill({ scope: 'global' }, 'bili'), '旧 scope global 兼容 B站');
ok(canReadSkill({ scope: 'global' }, 'pet'), '旧 scope global 兼容桌宠');
ok(!canReadSkill({ scope: 'bili' }, 'qq-group'), '旧 scope bili 不进 QQ');

// 会话 key → 入口
const owner = '10001';
ok(channelFromKey(`private:${owner}`, owner) === 'qq-owner', '主人私聊 key → qq-owner');
ok(channelFromKey('private:20002', owner) === 'qq-private', '其他私聊 key → qq-private');
ok(channelFromKey('group:123', owner) === 'qq-group', '群 key → qq-group');
ok(channelFromKey('bili', owner) === 'bili' && channelFromKey('paint', owner) === 'paint' && channelFromKey('pet', owner) === 'pet', 'B站/画画/桌宠 key');
ok(channelFromKey('subsystem:main', owner) === 'main' && channelFromKey('subsystem:work', owner) === 'work' && channelFromKey('subsystem:paint', owner) === 'paint', '子系统 key');
// P73-S2：微信读者独立（不复用 QQ 读者），会话键 → 微信读者。
const wxGroup = entry(['wechat-group']);
const wxPrivate = entry(['wechat-private']);
ok(canReadSkill(wxGroup, 'wechat-group') && !canReadSkill(wxGroup, 'qq-group') && !canReadSkill(wxGroup, 'wechat-private'), '微信群聊读者只读 wechat-group');
ok(canReadSkill(wxPrivate, 'wechat-private') && !canReadSkill(wxPrivate, 'qq-private') && !canReadSkill(wxPrivate, 'wechat-group'), '微信私聊读者只读 wechat-private');
ok(!canReadSkill(qqPrivate, 'wechat-private') && !canReadSkill(wxPrivate, 'qq-private'), 'QQ 与微信读者互不通');
ok(channelFromKey('wechat:wxid_bot:group:10001@chatroom', owner) === 'wechat-group', '微信群 key → wechat-group');
ok(channelFromKey('wechat:wxid_bot:private:wxid_friend', owner) === 'wechat-private', '微信私聊 key → wechat-private');

// P75-R6 / D5-BP74-06：未知/畸形 key 不得兜底成 qq-group（fail-closed：不可见）
{
  const malformed = [
    'group:', 'group:abc', 'group:123:extra', 'group:-1', 'group: 123',
    'private:', 'private:abc', 'private:123:extra', 'private:',
    'qq:123:group:123', 'qq:12345:group:abc', 'qq:12345:private:', 'qq:bad',
    'wechat:', 'wechat:bad', 'wechat:acct:group:', 'wechat:acct:room:1', 'wechat:bad acct:group:1',
    'subsystem:', 'subsystem:unknown', 'unknown-key', 'GROUP:123', 'PRIVATE:123',
    'mobile:', 'mobile:group:', 'mobile:room', 'mobile:group:bad room', 'mobile:group:' + 'x'.repeat(65),
  ];
  for (const key of malformed) {
    const ch = channelFromKey(key, owner);
    ok(ch === 'unknown', `畸形 key ${JSON.stringify(key)} → unknown（实际 ${ch}）`);
    ok(readersForChannel(ch).length === 0, `unknown 入口无任何可读读者`);
    ok(!canReadSkill(entry(['qq-group']), ch) && !canReadSkill(entry(['qq-private']), ch) && !canReadSkill(entry(['qq-owner']), ch), `畸形 key 不能读群/私聊/主人技巧`);
    ok(!canReadSkill({ scope: 'global' }, ch), `畸形 key 不能借旧 global 回填放大可见性`);
    ok(!canReadSkill(entry(SKILL_READERS), ch), `畸形 key 对全读者技巧也不可见`);
  }
  ok(channelFromKey('', owner) === 'main' && channelFromKey('   ', owner) === 'main', '空 key 仍按既有契约视为主循环入口（提示词不带 key）');
  ok(channelFromKey(null, owner) === 'main', 'null key 视为主循环入口（旧调用默认值）');
  ok(channelFromKey(`  group:123  `, owner) === 'qq-group' && channelFromKey(` private:${owner} `, owner) === 'qq-owner' && channelFromKey(' private:20002 ', owner) === 'qq-private', '合法旧键允许首尾空白，仍按原语义识别');
  ok(channelFromKey('qq:123456:group:123', owner) === 'qq-group' && channelFromKey(`qq:123456:private:${owner}`, owner) === 'qq-owner' && channelFromKey('qq:123456:private:20002', owner) === 'qq-private', '合法新 QQ 键语义不变');
  ok(channelFromKey('subsystem:work:task-9', owner) === 'work' && channelFromKey('subsystem:main', owner) === 'main' && channelFromKey('subsystem:paint', owner) === 'paint', '合法 subsystem key 语义不变（含带任务号的 work）');
  const mobileGroup = channelFromKey('mobile:group:room-1', owner);
  ok(mobileGroup === 'qq-group', '合法手机房间群 key（mobile:group:<roomId>）保持此前有效读者 qq-group');
  ok(canReadSkill(entry(['qq-group']), mobileGroup) && !canReadSkill(entry(['qq-private']), mobileGroup) && !canReadSkill(entry(['qq-owner']), mobileGroup) && !canReadSkill(entry(['wechat-group']), mobileGroup), '手机房间只读 QQ 群读者技巧，不提升到私聊/主人/微信');
  const bridgeSrc = fs.readFileSync('src/bridge.js', 'utf8');
  ok(bridgeSrc.includes("if (channel === 'unknown') return '';"), '技巧提示词/书单入口（bridge.js）对 unknown 直接不渲染');
  const routeSrc = fs.readFileSync('src/bridge/routes/social-v2-home-tools.js', 'utf8');
  ok(routeSrc.includes("channelFromKey(targetKey") && routeSrc.includes('canReadSkill(meta, channel)'), '技巧路由仍以 channelFromKey → canReadSkill 判可见/读/运行');
}

// P52-R10：认识层 self-view 的读者 = 主人私聊/B站/画画/桌宠；群聊默认不给。
const selfView = entry(SELF_VIEW_READERS);
ok(SELF_VIEW_READERS.join(',') === 'qq-private,bili,paint,pet', 'self-view readers 固定四项（不含群聊）');
ok(canReadSkill(selfView, 'main') && canReadSkill(selfView, 'work'), 'self-view 主循环/工作能读');
ok(canReadSkill(selfView, 'qq-owner') && canReadSkill(selfView, 'qq-private'), 'self-view 主人私聊能读');
ok(canReadSkill(selfView, 'bili') && canReadSkill(selfView, 'paint') && canReadSkill(selfView, 'pet'), 'self-view B站/画画/桌宠能读');
ok(!canReadSkill(selfView, 'qq-group'), 'self-view 群聊读不到');

if (process.exitCode) console.error('\n❌ test-skill-permissions 失败');
else console.log(`\n✅ test-skill-permissions 通过（${passed} 项）`);
