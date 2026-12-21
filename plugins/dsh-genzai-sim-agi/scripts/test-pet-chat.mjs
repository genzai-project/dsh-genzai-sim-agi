/**
 * 桌宠对话的纯逻辑回归（不连模型、不发消息、不读用户数据）：
 *   · 语音文本截断 / 去旁白；
 *   · 模型回复清理；
 *   · 本地令牌与事件水位（插件重启后旧游标不回放、也不卡死）；
 *   · P69-S2：降级回复也写短时记忆、额度检查异常不静默放行、wav 只按 hash 读盘。
 *
 * 运行：node plugins/dsh-genzai-sim-agi/scripts/test-pet-chat.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 先把数据根指到临时目录，再 import：character-persona / memory-v2 在模块初始化时取数据根。
// 本测试会走 rememberCurrent（写短时记忆），绝不能落到真实 data/ 里。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-chat-test-'));
process.env.GENZAI_DATA_HOME = tmp;
const charDir = path.join(tmp, 'characters', 'char-test');
fs.mkdirSync(charDir, { recursive: true });
fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ id: 'char-test', name: '小测' }));
fs.writeFileSync(path.join(tmp, 'characters', 'current.json'), JSON.stringify({ id: 'char-test', name: '小测', dir: charDir }));

const {
  clipForVoice,
  cleanReply,
  stripStageDirections,
  createPetChatService,
} = await import('../lib/pet-chat.js');
const { normalizePetChat, normalizePetSettings, readPetSettings, writePetSettings } = await import('../lib/pet-config.js');

// ── 聊天默认值（P66-R1 从旧 pet.js 拆到 pet-config.js，行为必须不变）──────
{
  const defaults = normalizePetChat({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.maxChatsPerDay, 500);
  assert.equal(defaults.reasoningEffort, 'low');
  const clamped = normalizePetChat({ maxReplyChars: 1, maxChatsPerDay: 999999, temperature: 9, reasoningEffort: 'weird' });
  assert.equal(clamped.maxReplyChars, 40, '回复字数下限 40');
  assert.equal(clamped.maxChatsPerDay, 5000, '每日上限封顶 5000');
  assert.equal(clamped.temperature, 2, '温度封顶 2');
  assert.equal(clamped.reasoningEffort, 'low', '未知思考强度回默认');
  // 设置文件：默认值 + 深合并 + 越界回默认。
  const s = normalizePetSettings({ scale: 9, model: { id: 'whale-maid' }, chat: { enabled: false } });
  assert.equal(s.scale, 1.8, '缩放封顶 1.8');
  assert.equal(s.model.backend, 'placeholder', '未知后端回占位');
  assert.equal(s.chat.enabled, false, 'chat 段透传');
}

// ── 语音文本 ────────────────────────────────────────────────────────────────
assert.equal(clipForVoice('你好呀', 120), '你好呀');
const long = '第一句话很长很长很长。第二句话也很长很长很长。第三句话更长更长更长更长。';
const clipped = clipForVoice(long, 18);
assert.ok(clipped.length <= 19, `截断后应不超过上限：${clipped.length}`);
assert.ok(clipped.endsWith('。') || clipped.endsWith('…'), `应在句号处截断：${clipped}`);
assert.equal(clipForVoice('啊'.repeat(50), 20).length <= 21, true);
assert.equal(stripStageDirections('（笑）在呀 (挥挥手) 弥叭'), '在呀 弥叭');

// ── 回复清理 ────────────────────────────────────────────────────────────────
assert.equal(cleanReply('小肥鱼：在呢'), '在呢');
assert.equal(cleanReply('“在呢”'), '在呢');
assert.equal(cleanReply('**在呢**'), '在呢');
assert.equal(cleanReply('```\n在呢\n```'), '在呢');

try {
  const service = createPetChatService({
    ctx: { get: () => undefined },
    stateDir: tmp,
    pluginLog: () => {},
  });
  const token = service.token();
  assert.match(token, /^[a-f0-9]{32,80}$/, '令牌必须是随机 hex');
  assert.equal(service.token(), token, '令牌要稳定复用');

  // P66-R1：设置文件读写往返（settings.json；不再写旧 config.json）。
  const saved = writePetSettings(tmp, { autoStart: false, scale: 1.1 });
  assert.equal(saved.autoStart, false, '设置能落盘');
  assert.equal(readPetSettings(tmp).scale, 1.1, '设置能读回');
  assert.equal(fs.existsSync(path.join(tmp, 'pet', 'settings.json')), true, '落盘到 data/pet/settings.json');

  const first = await service.poll({ since: null, waitMs: 0 });
  assert.equal(first.events.length, 0, '首次连接不重放历史事件');
  assert.equal(first.cursor, 0);

  service.emit({ type: 'proactive', text: '在吗', modality: 'text' });
  const got = await service.poll({ since: 0, waitMs: 0 });
  assert.equal(got.events.length, 1, '新事件应该被取到');
  assert.equal(got.events[0].text, '在吗');
  assert.equal(got.cursor, 1);

  // 插件重启 / 老客户端带着更大的游标来：直接回到新水位，不能死等。
  const stale = await service.poll({ since: 99, waitMs: 0 });
  assert.equal(stale.events.length, 0);
  assert.equal(stale.cursor, 1);

  // 专注模式：单一真相在 pet/focus.json；事件要能立刻唤醒长轮询。
  assert.equal(service.focusEnabled(), false);
  const focus = service.setFocus(true, 'test');
  assert.equal(focus.enabled, true);
  assert.equal(service.focusEnabled(), true);
  assert.equal(service.publicConfig().focus.enabled, true);
  assert.equal(service.status().focus.enabled, true);
  const focusEvent = await service.poll({ since: 1, waitMs: 0 });
  assert.equal(focusEvent.events.length, 1);
  assert.equal(focusEvent.events[0].type, 'focus');
  assert.equal(focusEvent.events[0].enabled, true);
  assert.equal(service.setFocus(false, 'test').enabled, false);
  assert.equal(service.focusEnabled(), false);

  // 没连模型时聊天必须给可读错误，而不是抛异常。
  const chat = await service.chat({ text: '在吗', modality: 'text' });
  assert.equal(chat.ok, false);
  assert.match(chat.error, /模型服务|就绪/);

  // P69-S2 BE-48：wav 只按 hash 从 voice 目录读盘（不再依赖只增不减的内存 Map）。
  {
    const voiceDir = path.join(tmp, 'pet', 'voice');
    fs.mkdirSync(voiceDir, { recursive: true });
    const key = 'a'.repeat(40);
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60, 0)]);
    fs.writeFileSync(path.join(voiceDir, `${key}.wav`), wav);
    const audio = service.readAudio(key);
    assert.ok(audio && audio.bytes.length === wav.length, '按 hash 读得到 wav');
    assert.equal(service.readAudio(`${key}x`), null, '非 hash/越界 key 一律拒绝');
    assert.equal(service.readAudio('../../etc/passwd'), null, '路径穿越 key 拒绝');
  }

  // P66-S6：云端失败 → 本地 qwen（可选）→ 模板，不重试云端、不弹空。
  // P69-S2 BE-4：降级分支也要写短时记忆（和成功路径同口径，只记一次）。
  {
    let localCalls = 0;
    const fallbackService = createPetChatService({
      ctx: {
        get: (name) => {
          if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
          if (name === 'llm') return { stream: async function* () { throw new Error('cloud down'); } };
          return undefined;
        },
      },
      stateDir: tmp,
      pluginLog: () => {},
      localText: {
        resolveForTask: () => ({ model: 'qwen-local' }),
        publicConfig: () => ({ fallbackToCloud: true }),
        complete: async () => {
          localCalls += 1;
          if (localCalls === 1) throw new Error('local down');
          return { text: '本地的我' };
        },
      },
    });
    const local = await fallbackService.chat({ text: '在吗', modality: 'text' });
    assert.equal(local.ok, true, '本地兜底要回 ok:true');
    assert.equal(local.local, true);
    assert.equal(local.degraded, 'local');
    assert.equal(local.reply.local, true);
    assert.match(local.notice, /本机模型/);
    assert.equal(local.remembered, 2, '降级回复也写了「主人说 + 她回」两条短时记忆');

    const templateService = createPetChatService({
      ctx: {
        get: (name) => {
          if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
          if (name === 'llm') return { stream: async function* () { throw new Error('cloud down'); } };
          return undefined;
        },
      },
      stateDir: tmp,
      pluginLog: () => {},
      localText: {
        resolveForTask: () => ({ model: 'qwen-local' }),
        publicConfig: () => ({ fallbackToCloud: true }),
        complete: async () => { throw new Error('local down'); },
      },
    });
    const template = await templateService.chat({ text: '在吗', modality: 'text' });
    assert.equal(template.ok, true, '本地也失败时模板兜底仍要回 ok:true');
    assert.equal(template.local, true);
    assert.equal(template.degraded, 'template');
    assert.ok(template.reply.text.length > 0, '模板至少回一句');
    assert.equal(template.remembered, 2, '模板兜底也写短时记忆');
  }

  // P69-S2 BE-43：额度服务自己抛错 → 记日志 + 失败返回，不发送（绝不静默放行）。
  {
    const logs = [];
    let streamed = false;
    const budgetBroken = createPetChatService({
      ctx: {
        get: (name) => {
          if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
          if (name === 'llm') {
            return {
              stream: () => {
                streamed = true;
                return (async function* () { yield { type: 'text-delta', text: '不该走到这' }; })();
              },
            };
          }
          return undefined;
        },
      },
      stateDir: tmp,
      pluginLog: (...args) => logs.push(args.join(' ')),
      tokenBudget: { block: async () => { throw new Error('budget service down'); } },
    });
    const blocked = await budgetBroken.chat({ text: '在吗', modality: 'text' });
    assert.equal(blocked.ok, false, '额度检查异常 → 不发送');
    assert.equal(blocked.code, 'PET_BUDGET_CHECK_FAILED');
    assert.ok(blocked.hint, '失败带 hint');
    assert.equal(streamed, false, '额度检查失败时模型一次都没被调用');
    assert.ok(logs.some((line) => line.includes('额度检查失败')), '异常有日志可追溯');
  }

  console.log('pet-chat tests OK');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
