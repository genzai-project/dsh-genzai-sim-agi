// P18-R2：历史 7 条身份/安全/工具/指针/来源/管理员/记忆规则已删。
// 本测试改为验证：旧规则不再注入；旧 v2/v3 数据里的规则覆盖会被清洗；板块边界仍可改可恢复。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listPromptSegments, saveSegment, resetPromptModule, resetSegmentFactory,
  readPromptModules, setSegmentDefault, EDITABLE_RULE_IDS, promptModulesPath,
} from './prompt-modules-v38.mjs';
import { composePrompt } from './prompt-compose-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-rules-'));
const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-rules-v2-'));

try {
  // ── 1. 7 条旧规则已从注册表删除，不再注入 ─────────────────────────────
  {
    const listed = listPromptSegments(tmp, 'qq');
    for (const id of EDITABLE_RULE_IDS) {
      ok(!listed.segments.some((item) => item.id === id), `${id} 已从注册表删除`);
      ok(!listed.layout.includes(id), `${id} 不在任何布局`);
    }
    const boundary = listed.segments.find((item) => item.id === 'qq-boundary');
    ok(boundary?.kind === 'module' && boundary?.locked === false, 'QQ 边界仍是普通可改段');
    ok(boundary?.safety === true && boundary?.chars > 20, 'QQ 边界标安全且正文足够');
  }

  // ── 2. 边界段可改 / 清空回出厂 / 恢复默认 / 恢复出厂 ─────────────────
  {
    const before = listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary');
    const changed = `${before.body}\n另外：不替群友做决定。`;
    ok(saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', body: changed }).ok === true, '边界段可改');
    const after = listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary');
    ok(after.body.includes('不替群友做决定') && after.isDefault === false, '改后全文 + isDefault=false');
    ok(after.chars > before.chars, '字数按全文算');

    ok(saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', body: '' }).ok === true, '清空正文不报错');
    const cleared = listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary');
    ok(cleared.body === before.factoryBody && cleared.isDefault === true, '清空后回到出厂全文');

    saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', body: `${before.factoryBody}\n我的默认` });
    ok(setSegmentDefault(tmp, { platform: 'qq', id: 'qq-boundary' }).ok === true, '设为我的默认');
    saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', body: '临时改动' });
    resetPromptModule(tmp, { platform: 'qq', id: 'qq-boundary' });
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary').body.includes('我的默认'), 'reset 回我的默认');
    resetSegmentFactory(tmp, { platform: 'qq', id: 'qq-boundary' });
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary').body === before.factoryBody, '恢复出厂回内置全文');
  }

  // ── 3. 旧 v2/v3 规则数据：读取时按 19→20 白名单清洗 ──────────────────
  {
    const file = path.join(legacy, 'prompt-modules.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 3,
      registryVersion: 2,
      layout: { qq: ['safety'] },
      segments: { safety: { body: '旧补充：不要替群友做决定。', updatedAt: '2026-01-01T00:00:00.000Z' } },
      defaults: {},
    }), 'utf8');
    const once = listPromptSegments(legacy, 'qq');
    ok(!once.segments.some((item) => item.id === 'safety'), '旧 safety 覆盖不再出现在列表');
    ok(!once.layout.includes('safety'), '旧 safety 不再进布局');

    saveSegment(legacy, { platform: 'qq', id: 'qq-boundary', body: '【QQ 边界】新版' });
    ok(fs.existsSync(path.join(legacy, 'prompt-modules.v3-pre-rules.bak')), '首次写入前留 v3-pre-rules 备份');
    const written = readPromptModules(legacy);
    ok(written.registryVersion >= 30, '写回 registryVersion=30');
    ok(!written.segments.safety, '写回后 safety 覆盖已被清掉');
    ok(written.segments['qq-boundary'].body.includes('新版'), '边界覆盖可继续编辑');
  }

  // ── 3b. registry 27 → 28：只补/改画画段，不覆盖自定义正文 ──────────────
  {
    const dir = path.join(tmp, 'paint-migrate');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(promptModulesPath(dir), JSON.stringify({
      version: 3,
      registryVersion: 27,
      layout: { paint: ['paint-framework', 'paint-tools'] },
      segments: {
        'paint-framework': { body: '我的自定义开头\n- 任务类型：文生图（paint_image kind=text2img）、参考图改图（kind=edit，从收件箱取图）、放大（kind=upscale，从收件箱/成片取图）。**只做图片，不做视频/音频**；主循环派了视频/音频就 update 失败并说明。' },
        'paint-tools': { body: '我的工具速查：paint_image。' },
      },
      defaults: {},
    }), 'utf8');
    const migrated = readPromptModules(dir);
    ok(migrated.registryVersion >= 30, 'v27 画画 store 升到 v30');
    const framework = migrated.segments['paint-framework']?.body || '';
    ok(framework.includes('我的自定义开头'), '自定义正文保留');
    ok(framework.includes('paint_video') && !framework.includes('只做图片'), '画画框架补三媒体/去掉“只做图片”');
    const tools = migrated.segments['paint-tools']?.body || '';
    ok(tools.includes('我的工具速查') && tools.includes('paint_music'), '工具速查补 paint_video/paint_music');
  }

  // ── 4. 边界段点名时会进正文 ──────────────────────────────────────────
  {
    const composed = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true, ids: ['qq-boundary'] });
    ok(composed.parts.some((part) => part.id === 'qq-boundary'), '边界段点名时会进正文');
    ok(composed.text.includes('【QQ 边界】'), '边界正文真的在提示词里');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(legacy, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-rules 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-rules 通过');
