#!/usr/bin/env node
/**
 * P52-R3：画画续接（≤1700）——任务四要素 + 回写/失败不伪装，不重发 15 段框架。
 * 运行：node scripts/test-paint-resume-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPaintTaskPrompt, buildPaintResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/paint-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-resume-'));
const token = `T${'x'.repeat(35)}`;
const command = {
  id: 'cmd-paint-resume', state: 'planned', goal: '画一张小鲸鱼在雨里的图',
  payload: {
    prompt: '小鲸鱼站在雨里的便利店门口，蓝调，电影感',
    images: ['data:image/png;base64,AAAA'],
    size: '1024x1024',
  },
};

try {
  const short = buildPaintResumePrompt({
    command, characterName: '小鲸鱼', owner: '主人', token, characterDir: tmp, config: {},
  });
  ok(short.length > 0 && short.length <= 1700, `画画续接 ≤1700（实际 ${short.length}）`);
  for (const text of [
    '【画画 · 续接】', 'cmd-paint-resume', '画一张小鲸鱼在雨里的图',
    '【提示词】', '小鲸鱼站在雨里的便利店门口', '【参数】', '【参考图】', '【成片目录】',
    '【回写】', 'home_command(key="subsystem:paint"', '失败不伪装 done', '【会话令牌】',
  ]) ok(short.includes(text), `画画续接含：${text}`);
  ok(!short.includes('【同一个我】') && !short.includes('【任务台账】'), '不重发完整框架');
  ok(!short.includes('【画画框架】') && !short.includes('【画画工具】'), '不重发画画框架/工具');
  ok(!short.includes('{{'), '没有未替换变量');

  const full = buildPaintTaskPrompt({
    command, characterName: '小鲸鱼', owner: '主人', token, characterDir: tmp, config: {}, inboxText: '', recentOutputs: '',
  });
  ok(full.length > short.length, `完整派单比续接长（${full.length} > ${short.length}）`);
  ok(full.includes('【我是谁】') || full.includes('【画画 · 身份】') || full.length > 1000, '完整派单仍是完整布局');

  const music = buildPaintResumePrompt({
    command: { id: 'cmd-music', state: 'planned', goal: '写一首歌', payload: { kind: 'music', prompt: '温柔的钢琴', lyrics: '第一句\n第二句' } },
    token, characterDir: tmp, config: {},
  });
  ok(music.length <= 1700 && music.includes('【歌词】') && music.includes('第一句'), '音乐续接保留歌词');

  const long = buildPaintResumePrompt({
    command: { ...command, payload: { ...command.payload, prompt: `开头${'画'.repeat(3000)}结尾` } },
    token, characterDir: tmp, config: {},
  });
  ok(long.length <= 1700 && long.includes('开头') && !long.includes(`${'画'.repeat(3000)}结尾`), '超长提示词被截断');

  ok(buildPaintResumePrompt({}) === '', '没有 command 返回空串');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-paint-resume-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-paint-resume-prompt 通过');
