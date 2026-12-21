#!/usr/bin/env node
/**
 * P59-R11：每通道人格/令牌/记忆卡/自我身份 —— 「B 通道的唤醒提示里是 B 的，不是 A 的」。
 *
 * 做法：用 `audit-bridge-harness`（真实 bridge.js 在 VM 里跑，临时目录 + 假网关），
 * 注入两个角色 + 两条通道，直接调桥接内部的：
 *   · buildWakePromptV2(key)      —— 唤醒提示（角色名 / 技法 / 记忆摘要）
 *   · currentRoleHintV2(key)      —— qq_get_prompt 的人格卡
 *   · memoryCardPromptBlock(key)  —— 旧记忆卡回退块
 *   · selfIdentityTextV2(key)     —— 自我身份（QQ 昵称/号）
 * 再单独钉住 state/self-identity-<uin>.json 的按账号存取与旧文件迁移。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import {
  selfIdentityPath, selfIdentityPathForUin, readQqSelfIdentity,
  readQqSelfIdentityForCharacter, migrateSelfIdentityToPrimary,
} from '../src/self-identity.js';

let count = 0;
function ok(cond, message) {
  count += 1;
  assert.ok(cond, message);
}
function eq(actual, expected, message) {
  count += 1;
  assert.deepEqual(actual, expected, message);
}

const personaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-persona-'));
if (!personaRoot.startsWith(os.tmpdir() + path.sep + 'genzai-')) throw new Error(`临时目录越界：${personaRoot}`);

function makeCharacterDir(id, name, { notes = '', memory = '', personaExtra = '', groupBlocks = null } = {}) {
  const dir = path.join(personaRoot, 'characters', id);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'qq-notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'character.json'), JSON.stringify({ version: 1, id, name }));
  fs.writeFileSync(path.join(dir, 'persona.md'), `# ${name}\n\n我是${name}，这是${name}的专属人格。${personaExtra}\n`);
  fs.writeFileSync(path.join(dir, 'persona.daily.md'), `${name}的日常层：${name}今天也在。\n`);
  fs.writeFileSync(path.join(dir, 'persona.tone.md'), `${name}的语气：只说${name}会说的话。\n`);
  fs.writeFileSync(path.join(dir, 'memory', 'memory-card-prompt-qq.md'), `【记忆卡】${memory || `${name}自己的记忆`}\n`);
  // 宿主维护的「按会话记忆卡块」：v2 模式只认这份 map（不回落全局块）。
  if (groupBlocks) {
    fs.writeFileSync(path.join(dir, 'memory', 'memory-card-prompt-qq-groups.json'), JSON.stringify({ blocks: groupBlocks }, null, 2));
    // P74-R3：旧 memory-card 兼容读改为在读取点从 card JSON 按策略重渲染（不信任旧的 per-session 块文件）。
    // 夹具写真实 card records（带 conversationKey/groupId）才能被当前会话读者看到。
    const nowIso = new Date().toISOString();
    const records = Object.entries(groupBlocks).map(([key, text], index) => ({
      id: `r-${index}`, platform: 'qq', scope: 'qq', source: 'qq-group', clarity: 'vivid',
      text: String(text), title: String(text), private: false,
      conversationKey: key.replace(/^qq:\d+:/, ''),
      groupId: /:group:(\d+)$/.exec(key)?.[1] || '', groupName: '测试群',
      importance: 50, tags: [], recallCount: 0, createdAt: nowIso, lastSeenAt: nowIso,
    }));
    fs.writeFileSync(path.join(dir, 'memory', 'memory-card.json'), JSON.stringify({
      version: 1, updatedAt: nowIso, records, meta: {}, stats: {}, alerts: {},
    }));
  }
  if (notes) fs.writeFileSync(path.join(dir, 'qq-notes', 'group-1001.md'), notes);
  return dir;
}
function charPaths(id) {
  const dir = path.join(personaRoot, 'characters', id);
  const memoryDir = path.join(dir, 'memory');
  return {
    id, dir,
    manifest: path.join(dir, 'character.json'),
    card: path.join(dir, 'character-card.json'),
    persona: path.join(dir, 'persona.md'),
    personaLegacy: path.join(dir, 'persona.legacy.md'),
    innerState: path.join(dir, 'inner-state.json'),
    skillsDir: path.join(dir, 'skills'),
    memoryV2Dir: path.join(dir, 'memory-v2'),
    personaDaily: path.join(dir, 'persona.daily.md'),
    personaTone: path.join(dir, 'persona.tone.md'),
    personaScenesDir: path.join(dir, 'persona.scenes'),
    personaScenes: {
      'qq-group': path.join(dir, 'persona.scenes', 'qq-group.md'),
      'qq-private': path.join(dir, 'persona.scenes', 'qq-private.md'),
      bili: path.join(dir, 'persona.scenes', 'bili.md'),
      pet: path.join(dir, 'persona.scenes', 'pet.md'),
    },
    memoryDir,
    memoryJson: path.join(memoryDir, 'memory-card.json'),
    memoryMd: path.join(memoryDir, 'memory-card.md'),
    memoryPromptQq: path.join(memoryDir, 'memory-card-prompt-qq.md'),
    memoryPromptBili: path.join(memoryDir, 'memory-card-prompt-bili.md'),
    memoryInbox: path.join(memoryDir, 'memory-inbox.jsonl'),
    memoryFullJsonl: path.join(memoryDir, 'memory-card-full.jsonl'),
    memoryFullStats: path.join(memoryDir, 'memory-card-full-stats.json'),
    memoryFullMd: path.join(memoryDir, 'memory-card-full.md'),
    biliDir: path.join(dir, 'bili'),
    snapshotsDir: path.join(dir, 'snapshots'),
  };
}
function readLayer(kind, scene, id) {
  const p = charPaths(id || 'char-a');
  const file = kind === 'daily' ? p.personaDaily
    : kind === 'scene' ? (p.personaScenes?.[scene] || '')
      : kind === 'tone' ? p.personaTone : p.persona;
  try { return String(fs.readFileSync(file, 'utf8')); } catch { return ''; }
}
function memoryPathsFor(id) {
  const dir = path.join(personaRoot, 'characters', id, 'memory');
  return {
    dir,
    json: path.join(dir, 'memory-card.json'),
    markdown: path.join(dir, 'memory-card.md'),
    promptQq: path.join(dir, 'memory-card-prompt-qq.md'),
    promptBili: path.join(dir, 'memory-card-prompt-bili.md'),
    inbox: path.join(dir, 'memory-inbox.jsonl'),
    fullJsonl: path.join(dir, 'memory-card-full.jsonl'),
    fullStats: path.join(dir, 'memory-card-full-stats.json'),
    fullJson: path.join(dir, 'memory-card-full.json'),
    fullMarkdown: path.join(dir, 'memory-card-full.md'),
  };
}

const dirA = makeCharacterDir('char-a', 'A角色', {
  notes: '- A的口癖：A才会说的词。\n',
  groupBlocks: { 'qq:2714529612:group:1001': '【记忆卡】A角色自己的记忆（按会话）' },
});
const dirB = makeCharacterDir('char-b', 'B角色', {
  notes: '- B的口癖：B才会说的词。\n',
  memory: 'B角色自己的记忆卡正文',
  groupBlocks: { 'qq:3999999999:group:1001': '【记忆卡】B角色自己的记忆卡正文（按会话）' },
});
const uinA = '2714529612';
const uinB = '3999999999';
const keyA = `qq:${uinA}:group:1001`;
const keyB = `qq:${uinB}:group:1001`;

function globalsFor({ channels }) {
  return {
    loadChannelPlan: () => ({
      version: 1,
      channels,
      issues: [],
      primaryUin: uinA,
    }),
    listCharacters: () => [
      { id: 'char-a', name: 'A角色', dir: dirA },
      { id: 'char-b', name: 'B角色', dir: dirB },
    ],
    characterPaths: (id) => charPaths(id),
    readCurrentCharacter: () => ({ id: 'char-a', name: 'A角色', dir: dirA, epoch: 1 }),
    readStoredCurrentCharacter: () => ({ id: 'char-a', name: 'A角色', dir: dirA, epoch: 1 }),
    readFleetForeground: () => 'char-a',
    resolveForegroundCharacter: ({ current = null } = {}) => current,
    readPersonaLayerText: (kind, scene, id) => readLayer(kind, scene, id),
    activePersonaFile: () => path.join(dirA, 'persona.md'),
    activeMemoryPaths: () => memoryPathsFor('char-a'),
    activePlatformStateDir: (legacyDir) => legacyDir,
  };
}
const twoChannels = [
  {
    uin: uinA, uinMasked: '2714****12', characterId: 'char-a', characterName: 'A角色',
    wsUrl: 'ws://127.0.0.1:1', wsToken: 'ws-a', httpUrl: 'http://127.0.0.1:1', httpToken: 'h-a',
    ports: { http: 1, ws: 1 }, source: 'profile',
  },
  {
    uin: uinB, uinMasked: '3999****99', characterId: 'char-b', characterName: 'B角色',
    wsUrl: 'ws://127.0.0.1:1', wsToken: 'ws-b', httpUrl: 'http://127.0.0.1:1', httpToken: 'h-b',
    ports: { http: 1, ws: 1 }, source: 'profile',
  },
];
const baseConfig = {
  characterHome: { enabled: true, pointerMode: false, memoryEnabled: true },
  socialV2: { enabled: true, history: { enabled: false }, sticker: { enabled: false }, fishGuard: { enabled: false } },
};

function seedConversation(h, key, token) {
  const st = h.getSocialV2State(key);
  st.agentToken = token;
  st.wakeConfig = { ...(st.wakeConfig ?? {}), mode: 'active', infinite: true, triggers: {} };
  st.recentMessages = [];
  st.unread = [];
  h.saveSocialV2State();
}

// ── 1. 两条通道：B 的每一块提示都是 B 的 ────────────────────────────────────
{
  const h = await bridgeHarness({ config: baseConfig, globals: globalsFor({ channels: twoChannels }) });
  try {
    seedConversation(h, keyA, 'token-a-persona');
    seedConversation(h, keyB, 'token-b-persona');

    // 人格卡（qq_get_prompt 用的那一份）：B 是 B，不是 A。
    const hintB = String(h.currentRoleHintV2(keyB, 'full') || '');
    ok(hintB.includes('B角色'), 'B 通道人格卡里有 B 的名字');
    ok(hintB.includes('B角色的专属人格'), 'B 通道人格卡里有 B 的人格正文');
    ok(hintB.includes('B角色的日常层'), 'B 通道人格卡里有 B 的日常层');
    ok(hintB.includes('B角色的语气'), 'B 通道人格卡里有 B 的语气层');
    ok(!hintB.includes('A角色') && !hintB.includes('A角色的专属人格'), 'B 通道人格卡里没有 A');
    const hintA = String(h.currentRoleHintV2(keyA, 'full') || '');
    ok(hintA.includes('A角色') && hintA.includes('A角色的专属人格'), 'A 通道人格卡是 A 的');
    ok(!hintA.includes('B角色的专属人格'), 'A 通道人格卡里没有 B');

    // 旧记忆卡按会话块：B 的记忆卡只能是 B 的（读的是 B 角色目录里的 map）。
    const memB = String(h.memoryCardPromptBlock(keyB) || '');
    ok(memB.includes('B角色自己的记忆卡正文'), 'B 通道记忆卡是 B 的');
    ok(!memB.includes('A角色自己的记忆'), 'B 通道记忆卡里没有 A');
    const memA = String(h.memoryCardPromptBlock(keyA) || '');
    ok(memA.includes('A角色自己的记忆'), 'A 通道记忆卡是 A 的');
    ok(!memA.includes('B角色自己的记忆卡正文'), 'A 通道记忆卡里没有 B');

    // 唤醒提示：角色名 / 本会话技巧 / 自我身份。
    const wakeB = String(h.buildWakePromptV2(keyB, 'new-message') || '');
    ok(wakeB.includes('我是「B角色」的 QQ 面'), 'B 唤醒提示的角色名是 B');
    ok(wakeB.includes('B的口癖'), 'B 唤醒提示里的本会话技巧是 B 的');
    ok(!wakeB.includes('A的口癖'), 'B 唤醒提示里没有 A 的技巧');
    ok(!wakeB.includes('我是「A角色」的 QQ 面'), 'B 唤醒提示里没有 A 的角色名');
    const wakeA = String(h.buildWakePromptV2(keyA, 'new-message') || '');
    ok(wakeA.includes('我是「A角色」的 QQ 面'), 'A 唤醒提示的角色名是 A');
    ok(wakeA.includes('A的口癖'), 'A 唤醒提示里的技巧是 A 的');
    ok(!wakeA.includes('B的口癖'), 'A 唤醒提示里没有 B 的技巧');

    // 旧键（没有 uin）在多通道下走主通道角色（R10 语义：旧键只认主通道，不猜）。
    const hintLegacy = String(h.currentRoleHintV2('group:1001', 'full') || '');
    ok(hintLegacy.includes('A角色'), '旧键回落主通道角色（A）');
    ok(!hintLegacy.includes('B的专属人格'), '旧键不会串到 B');

    // 自我身份：单测里没有真实登录（B 的 channel self 为空）→ 回退全局，不抛错、不写成 A 的号。
    const idLine = String(h.selfIdentityTextV2(keyB) || '');
    ok(typeof idLine === 'string', 'B 通道自我身份能生成（不抛错）');
  } finally {
    await h.close();
  }
}

// ── 2. 单通道：与「当前角色」逐字一致（零回归）──────────────────────────────
{
  const singleChannels = [twoChannels[0]];
  const h = await bridgeHarness({ config: baseConfig, globals: globalsFor({ channels: singleChannels }) });
  try {
    seedConversation(h, keyA, 'token-a-solo');
    const byKey = String(h.currentRoleHintV2(keyA, 'full') || '');
    // 单号：不同会话 key（都没有按会话记忆卡块时）人格卡逐字相同 —— 都取同一个当前角色。
    const absentKeyA = `qq:${uinA}:group:2002`;
    eq(
      String(h.currentRoleHintV2(absentKeyA, 'full') || ''),
      // P74-R3：旧记忆卡按会话隔离——有自己记忆块的 group:1001 会多出它自己的块；
      // 比较“都没有按会话块”的新旧 key（同一个 2002）才是人格卡逐字一致的口径。
      String(h.currentRoleHintV2('group:2002', 'full') || ''),
      '单通道：新键与旧键的人格卡逐字相同（不按 key 换人）',
    );
    ok(byKey.includes('A角色'), '单通道人格仍是当前角色');
    // 旧键（没有 uin）也还是当前角色。
    ok(String(h.currentRoleHintV2('group:1001', 'full') || '').includes('A角色'), '单通道旧键仍是当前角色');
    const wake = String(h.buildWakePromptV2(keyA, 'new-message') || '');
    ok(wake.includes('我是「A角色」的 QQ 面'), '单通道唤醒角色名不变');
  } finally {
    await h.close();
  }
}

// ── 3. 自我身份按账号存/读：旧文件迁移为主通道，不覆盖、不删除 ─────────────────
{
  const stateDir = path.join(personaRoot, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(selfIdentityPath(stateDir), JSON.stringify({ nickname: '主通道昵称', userId: uinA, updatedAt: '2026-01-01T00:00:00Z' }));
  eq(selfIdentityPathForUin(stateDir, uinA), path.join(stateDir, `self-identity-${uinA}.json`), '按账号文件路径');
  eq(selfIdentityPathForUin(stateDir, ''), selfIdentityPath(stateDir), '没有 uin 回退旧文件');

  // 迁移前：带 uin 读不到专属文件 → 回退旧文件（老用户不会突然没身份）。
  eq(readQqSelfIdentity(stateDir, { uin: uinA }).nickname, '主通道昵称', '迁移前带 uin 读回旧文件');
  eq(readQqSelfIdentity(stateDir, { uin: uinB }).nickname, '主通道昵称', '别的号没有文件时也回退旧文件');

  const migrated = migrateSelfIdentityToPrimary(stateDir, uinA);
  ok(migrated.migrated, '旧文件迁移到主通道账号文件');
  ok(fs.existsSync(selfIdentityPath(stateDir)), '旧文件保留（不删除）');
  const scoped = JSON.parse(fs.readFileSync(selfIdentityPathForUin(stateDir, uinA), 'utf8'));
  eq(scoped.nickname, '主通道昵称', '迁移内容一致');
  const second = migrateSelfIdentityToPrimary(stateDir, uinA);
  ok(!second.migrated, '第二次迁移不覆盖（幂等）');

  // 两个号各存各的昵称：B 写自己的文件后，A 的昵称不受影响。
  fs.writeFileSync(selfIdentityPathForUin(stateDir, uinB), JSON.stringify({ nickname: 'B昵称', userId: uinB, updatedAt: '2026-01-02T00:00:00Z' }));
  eq(readQqSelfIdentity(stateDir, { uin: uinA }).nickname, '主通道昵称', 'A 号昵称不被 B 覆盖');
  eq(readQqSelfIdentity(stateDir, { uin: uinB }).nickname, 'B昵称', 'B 号读到自己的昵称');
  eq(readQqSelfIdentity(stateDir, { uin: uinB }).userId, uinB, 'B 号读到自己的号');
  eq(readQqSelfIdentity(stateDir).nickname, '主通道昵称', '不带 uin 的旧读者仍读到主通道（B站 兼容）');

  // 按角色读：角色目录 profile.qq.account 决定读哪个号。
  const charDir = path.join(personaRoot, 'characters', 'char-b');
  fs.writeFileSync(path.join(charDir, 'profile.json'), JSON.stringify({ version: 1, qq: { account: uinB } }));
  eq(readQqSelfIdentityForCharacter(stateDir, charDir).nickname, 'B昵称', '角色 B 的自我身份按 profile 的号读');
  eq(readQqSelfIdentityForCharacter(stateDir, dirA).nickname, '主通道昵称', '角色 A 没填号时读主通道');
  const badDir = path.join(personaRoot, 'characters', 'char-x');
  fs.mkdirSync(badDir, { recursive: true });
  eq(readQqSelfIdentityForCharacter(stateDir, badDir).nickname, '主通道昵称', 'profile 缺失时回退主通道');

  // 迁移不能把坏文件搬过去。
  const badState = path.join(personaRoot, 'state-bad');
  fs.mkdirSync(badState, { recursive: true });
  fs.writeFileSync(selfIdentityPath(badState), '{ not json');
  const badMigration = migrateSelfIdentityToPrimary(badState, uinA);
  ok(!badMigration.migrated, '坏文件不迁移');
  ok(!fs.existsSync(selfIdentityPathForUin(badState, uinA)), '坏文件不产生目标文件');
}

try {
  fs.rmSync(personaRoot, { recursive: true, force: true });
} catch {}
console.log(`✅ test-qq-persona-channel：${count} 项通过`);
