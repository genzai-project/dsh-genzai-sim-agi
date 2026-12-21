#!/usr/bin/env node
/**
 * P58-R8：记忆页三个数（src/memory-inject-view.js）。
 *
 * 钉住：每层 {bytes, bodyChars, bodyTokens, injectedChars, injectedTokens, readOnceTokens}；
 *       进上下文 = 指针 + 当前窗口最近记忆（宽/窄两档都认）；
 *       粗估口径 2 字≈1 token、向上取整；没有数据给 null（页面显示「—」）不是 0；
 *       face=main/qq/bili 三种口径；只读（跑完不写任何文件）。
 * 运行：node scripts/test-memory-inject-view.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { memoryInjectView, tokensOfChars } from '../src/memory-inject-view.js';
import { appendShortMemory, appendLongMemory, appendKeyMemory } from '../src/memory-write-service.js';
import { putDigitalLifeEntry } from '../src/memory-digital-life.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function walk(dir) {
  const out = [];
  const visit = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) visit(full);
      else out.push(`${path.relative(dir, full)}|${stat.size}|${stat.mtimeMs}`);
    }
  };
  try { visit(dir); } catch { return []; }
  return out;
}

const dirs = [];
try {
  // ── 1. 口径：2 字≈1 token、向上取整 ──────────────────────────────────
  ok(tokensOfChars(1) === 1, '1 字 → 1 token（向上取整）');
  ok(tokensOfChars(1000) === 500, '1000 字 → 500 token');
  ok(tokensOfChars(0) === 0, '0 字 → 0');
  ok(tokensOfChars('abc') === null, '坏值 → null（页面显示「—」）');

  // ── 2. 空角色：不报错、没数据的给 null ───────────────────────────────
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inject-empty-'));
  dirs.push(empty);
  fs.mkdirSync(path.join(empty, 'memory-v2'), { recursive: true });
  const emptyView = memoryInjectView(empty, { face: 'main' });
  ok(emptyView.ok === true, '空角色也能给出三个数');
  ok(emptyView.total.bytes === 0 && emptyView.total.bodyTokens === 0, '空角色占用/正文都是 0');
  ok(emptyView.layers.short.readOnceTokens === null, '没有清单时 readOnceTokens=null（不是 0）');
  ok(emptyView.layers.long.readOnceTokens === null, '长时同样 null');
  ok(Number.isFinite(emptyView.layers.short.injectedChars), '进上下文仍是数字（指针）');
  const missing = memoryInjectView(path.join(empty, 'nope'));
  ok(missing.ok === false && missing.code === 'MEMORY_INJECT_NO_CHARACTER', '目录不存在给结构化错误', JSON.stringify(missing));

  // ── 3. 有数据：三层三个数 + 进上下文 = 指针 + 最近记忆 ────────────────
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inject-'));
  dirs.push(dir);
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  // 短时：12 轮（每轮隔 40 分钟，正文 ~110 字）
  for (let i = 0; i < 12; i += 1) {
    const at = now - (i * 40 + 5) * 60 * 1000;
    appendShortMemory(dir, {
      key: 'console', kind: 'console', source: 'inbound', speaker: '主人',
      text: `第${String(i + 1).padStart(2, '0')}轮：${'今天的事一条一条记下来，别漏了要紧的那件'.repeat(2).slice(0, 100)}`,
      at: new Date(at).toISOString(),
    }, { now: at });
  }
  appendShortMemory(dir, {
    key: 'private:10001', kind: 'private', source: 'inbound', speaker: '主人', isOwner: true,
    text: '主人私聊：看了会儿海', at: new Date(now - 60 * 1000).toISOString(),
  }, { now: now - 60 * 1000 });
  // 长时：6 篇；关键：2 篇（正文都够长，让「正文全量」明显大于「读一次清单」）
  const longEntries = [];
  for (let i = 1; i <= 6; i += 1) {
    const result = appendLongMemory(dir, {
      title: `第${i}篇`, review: `${'那天走了很久的路，风把帽子吹跑了。'.repeat(20)}`, thought: `${'后来想想也还好。'.repeat(10)}`,
      at: `2026-12-0${i}T10:00:00.000Z`,
    }, { now });
    if (result?.ok !== true) throw new Error(`夹具长时 ${i} 写入失败：${result?.error ?? ''}`);
    longEntries.push(result);
  }
  ok(longEntries.every((item) => item.ok === true), '夹具长时写入');
  ok(longEntries[0].indexCheck?.ok === true, '写入后自带一次索引体检', JSON.stringify(longEntries[0].indexCheck));
  const keyResults = [];
  for (let i = 1; i <= 2; i += 1) {
    const result = appendKeyMemory(dir, {
      category: 'highlights', title: `高光${i}`, summary: `那天的光很好${i}`,
      story: `${'我站在窗边，看光一点点挪过地板。'.repeat(30)}`, time: [`2026-12-0${i}`],
    }, { now });
    if (result?.ok !== true) throw new Error(`夹具关键 ${i} 写入失败：${result?.error ?? ''}`);
    keyResults.push(result);
  }
  ok(keyResults.every((item) => item.ok === true), '夹具关键写入');
  ok(keyResults[0].indexCheck?.ok === true, '关键写入后也体检', JSON.stringify(keyResults[0].indexCheck));
  putDigitalLifeEntry(dir, { layer: 'long', id: 'lt-old', title: '很久以前', at: '2026-11-01', data: { review: '旧事' }, now });

  const before = walk(dir);
  const narrow = memoryInjectView(dir, { face: 'main', config: {}, now, lastPromptAt: now - 5 * 60 * 1000 });
  const wide = memoryInjectView(dir, { face: 'main', config: {}, now, lastPromptAt: 0 });
  const after = walk(dir);
  ok(JSON.stringify(before) === JSON.stringify(after), '三个数是只读的（跑完不写文件）');

  ok(narrow.windowMode === 'narrow' && wide.windowMode === 'wide', '宽窄两档都认', `${narrow.windowMode}/${wide.windowMode}`);
  ok(narrow.pointerChars > 0, '指针字数 > 0', String(narrow.pointerChars));
  ok(narrow.recentChars > 0, '窄窗最近记忆 > 0', String(narrow.recentChars));
  ok(wide.recentChars >= narrow.recentChars, '宽窗最近记忆 ≥ 窄窗', `${wide.recentChars}/${narrow.recentChars}`);
  ok(narrow.recentChars <= 300, `窄窗 ≤300（${narrow.recentChars}）`);
  ok(wide.recentChars <= 1500, `宽窗 ≤1500（${wide.recentChars}）`);

  for (const [label, view] of [['窄窗', narrow], ['宽窗', wide]]) {
    const short = view.layers.short;
    ok(short.bytes > 0, `${label} 短时占用 > 0`);
    ok(short.bodyChars > 0, `${label} 短时正文 > 0`);
    ok(short.bodyTokens === Math.ceil(short.bodyChars / 2), `${label} 短时正文 token = ceil(字/2)`);
    ok(short.injectedChars === view.pointerChars + view.recentChars, `${label} 短时进上下文 = 指针 + 最近记忆`);
    ok(short.injectedTokens === Math.ceil(short.injectedChars / 2), `${label} 短时进上下文 token 口径一致`);
    ok(short.readOnceTokens !== null && short.readOnceTokens > 0, `${label} 短时读一次有数`, String(short.readOnceTokens));
    ok(short.readOnceChars > 0, `${label} 读一次（清单）和正文全量是两个数`, `${short.readOnceChars}/${short.bodyChars}`);
    ok(view.layers.long.injectedChars === view.pointerChars, `${label} 长时只进入口指针`);
    ok(view.layers.critical.injectedChars === view.pointerChars, `${label} 关键只进入口指针`);
    ok(view.layers.long.bytes > 0 && view.layers.long.bodyChars > 0, `${label} 长时占用/正文有数`);
    ok(view.layers.critical.bytes > 0 && view.layers.critical.bodyChars > 0, `${label} 关键占用/正文有数`);
    ok(view.total.injectedChars === view.pointerChars + view.recentChars, `${label} 总进上下文不重复算指针`);
    ok(view.total.bodyTokens === Math.ceil(view.total.bodyChars / 2), `${label} 总正文 token 口径一致`);
    ok(view.total.bytes >= view.layers.short.bytes + view.layers.long.bytes + view.layers.critical.bytes, `${label} 总占用含数字生命卡`);
    ok(view.layers.digitalLife.bytes > 0 && view.layers.digitalLife.count === 1, `${label} 数字生命卡只给占用与条数`);
  }
  ok(wide.total.injectedTokens > narrow.total.injectedTokens, '宽窗进上下文 token 大于窄窗');
  ok(wide.total.bodyTokens > wide.total.injectedTokens, '正文全量远大于真正进上下文（这就是要显示三个数的原因）');
  ok(!('injectedChars' in wide.layers.digitalLife), '数字生命卡不给注入数（页面显示「—」）');

  // 指针 + 最近记忆 ≠ 0：页面以前那种「注入 ≈ 0」不该再出现
  ok(narrow.total.injectedTokens > 0 && wide.total.injectedTokens > 0, '进上下文不再是 0 token');

  // ── 4. 面：qq 只看主人私聊、bili 只看 B站 ────────────────────────────
  appendShortMemory(dir, {
    key: 'bili', kind: 'bili', source: 'inbound', speaker: 'B站',
    text: '在 B站 看了《测试片》', at: new Date(now - 2 * 60 * 1000).toISOString(),
  }, { now: now - 2 * 60 * 1000 });
  const qq = memoryInjectView(dir, { face: 'qq', config: { ownerQQ: '10001' }, now, lastPromptAt: 0 });
  ok(qq.face === 'qq' && qq.windowMode === 'narrow', 'QQ 面固定窄窗', qq.windowMode);
  ok(qq.recentChars > 0 && qq.recentChars <= 300, `QQ 面最近记忆 ≤300（${qq.recentChars}）`);
  const bili = memoryInjectView(dir, { face: 'bili', config: {}, now });
  ok(bili.face === 'bili' && bili.recentChars > 0, 'B站 面有自己的最近记忆');
  const sceneOverride = memoryInjectView(dir, { face: 'main', config: {}, now, lastPromptAt: now, windowMode: 'wide' });
  ok(sceneOverride.windowMode === 'wide' && sceneOverride.recentChars > 300, '可显式指定宽窗（预览用）');
  const unknownFace = memoryInjectView(dir, { face: 'nope', config: {}, now });
  ok(unknownFace.face === 'main', '未知面回 main');
} catch (error) {
  failures += 1;
  console.error('❌ 测试抛错：', error);
} finally {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures) {
  console.error(`\n❌ test-memory-inject-view 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-memory-inject-view 通过');
