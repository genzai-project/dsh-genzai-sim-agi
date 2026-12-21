// P53-R10：听歌理解（music-understand.mjs）——≤500 / 脱敏 / 失败可读 / 材料 hash 去重 / 不存材料原文。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-understand-'));
if (!TMP.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const { MUSIC_UNDERSTAND_SYSTEM, UNDERSTAND_MAX_MATERIALS, buildUnderstandPrompt, understandMusic } = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music-understand.mjs');

const notesFile = path.join(TMP, 'video', 'music', 'notes.jsonl');
const MATERIALS = '【标题】《哪里都是你》\n【音乐标签】BPM 129.2 · 调性 F\n【歌词 · 来源：bili-ai-zh】\n忘了吧忘了吧\n【识曲】未配置 key';

function modelComplete(complete, model = 'mock-model') {
  return { complete, available: () => true, resolveModel: () => ({ provider: 'mock', model }) };
}

try {
  // ── 1. system 约束 + 材料上限 ─────────────────────────────────────────
  {
    for (const word of ['500 字', '只引用', '不猜、不编', '不写本机路径', '没听清']) {
      ok(MUSIC_UNDERSTAND_SYSTEM.includes(word), `system 含「${word}」`);
    }
    ok(buildUnderstandPrompt('abc') === 'abc', '材料原样');
    ok(buildUnderstandPrompt('x'.repeat(9000)).length === UNDERSTAND_MAX_MATERIALS, '材料截到 8k');
    ok(buildUnderstandPrompt('') === '', '空材料为空');
  }

  // ── 2. 正常理解：≤500、脱敏、落盘不含材料原文 ─────────────────────────
  {
    let seen = null;
    const result = await understandMusic({
      materials: MATERIALS, sourceId: 'BV1', title: '哪里都是你',
      modelComplete: modelComplete(async (args) => {
        seen = args;
        return `这是一首关于思念和告别的歌。${'很长的听感'.repeat(120)} D:\\secret\\x.wav token=abc`;
      }),
      notesFile,
    });
    ok(result.ok === true, '理解成功', JSON.stringify(result).slice(0, 300));
    ok(result.chars <= 500 && result.note.length <= 500, '笔记 ≤500', String(result.chars));
    ok(result.note.endsWith('…'), '超长笔记截断');
    ok(!result.note.includes('D:\\secret') && !result.note.includes('token=abc'), '笔记脱敏');
    ok(seen?.task === 'videoMusic' && seen.maxTokens === 900, '模型 task/maxTokens');
    ok(seen?.system === MUSIC_UNDERSTAND_SYSTEM && seen.user.includes('【标题】'), '模型收到 system+材料');
    const raw = fs.readFileSync(notesFile, 'utf8');
    ok(!raw.includes('【歌词 · 来源'), 'notes 不存材料原文');
    ok(!raw.includes('D:\\secret'), 'notes 不含路径');
    const record = JSON.parse(raw.trim().split('\n').pop());
    ok(record.sourceId === 'BV1' && record.title === '哪里都是你' && record.model === 'mock-model', '记录字段来源/标题/模型');
    ok(typeof record.materialsHash === 'string' && record.materialsHash.length === 64, '记录材料 hash');
  }

  // ── 3. 同材料去重 ─────────────────────────────────────────────────────
  {
    let calls = 0;
    const mc = modelComplete(async () => { calls += 1; return '听懂了钢琴和三拍子。'; });
    const a = await understandMusic({ materials: MATERIALS, sourceId: 'BV2', title: '歌二', modelComplete: mc, notesFile });
    const b = await understandMusic({ materials: MATERIALS, sourceId: 'BV2', title: '歌二', modelComplete: mc, notesFile });
    ok(a.ok && a.duplicate === false, '第一次写');
    ok(b.ok && b.duplicate === true, '同源同材料去重');
    ok(calls === 2, '仍调用了模型（去重发生在落盘）');
    const lines = fs.readFileSync(notesFile, 'utf8').trim().split('\n');
    ok(lines.length === 2, '文件只多一条', String(lines.length));
  }

  // ── 4. 失败可读 ───────────────────────────────────────────────────────
  {
    const missing = await understandMusic({ materials: '', notesFile });
    ok(missing.ok === false && missing.code === 'UNDERSTAND_NO_MATERIALS', '空材料给 UNDERSTAND_NO_MATERIALS');
    const tooLong = await understandMusic({ materials: 'x'.repeat(8001), notesFile });
    ok(tooLong.ok === false && tooLong.code === 'UNDERSTAND_TOO_LONG', '超长材料给 UNDERSTAND_TOO_LONG');
    const noModel = await understandMusic({ materials: MATERIALS, notesFile });
    ok(noModel.ok === false && noModel.code === 'UNDERSTAND_MODEL_UNAVAILABLE', '没模型给可读 code');
    const failed = await understandMusic({
      materials: MATERIALS, notesFile, modelComplete: modelComplete(async () => {
        const error = new Error('模型不可用'); error.code = 'MODEL_UNAVAILABLE'; error.hint = '看文字页'; throw error;
      }),
    });
    ok(failed.ok === false && failed.code === 'MODEL_UNAVAILABLE' && failed.hint === '看文字页', '模型失败透传 code/hint');
    const empty = await understandMusic({ materials: MATERIALS, notesFile, modelComplete: modelComplete(async () => '   ') });
    ok(empty.ok === false && empty.code === 'MODEL_EMPTY', '空输出给 MODEL_EMPTY');
  }
} finally {
  console.log(`将删除临时目录：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-understand: ${passed} 项断言通过`);
