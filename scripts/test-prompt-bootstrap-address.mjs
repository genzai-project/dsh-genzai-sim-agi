#!/usr/bin/env node
/**
 * test-prompt-bootstrap-address.mjs —— 新会话首条 prompt 的地址模式门禁（P62-R1，F-C1）。
 *
 * 为什么：P55 起 `main-framework` / `main-tools` 注册为 `inject: 'address'`——正文不内联，
 * 只进地址簿，用 `home://prompt/<id>` 按需读。但 `spine-recovery` 段正文曾写「完整首启」，
 * 让人误以为会内联全文（2026-12-10 诊断 F-C1：段正文承诺 ≠ 实际注入）。
 * 本门禁钉住三件事：
 *   1. 新会话首条 prompt 必含地址簿段（spine-address-book）与至少一条 home://prompt/ 指针；
 *   2. `inject: 'address'` 的段（main-framework / main-tools）正文不出现在内联输出；
 *   3. spine-recovery 的恢复口径与地址模式一致（「脊梁全量」，不再写「完整首启」）。
 *
 * 不依赖运行中的 DSH：只调纯函数 + 临时角色目录（os.tmpdir），不读 data/、不联网。
 * 失败信息带 code / error / hint，便于直接定位。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMainBootstrapPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';
import {
  SPINE_LAYOUTS, SPINE_SEGMENTS, listPromptSegments,
} from '../src/prompt-modules.js';

let failures = 0;
/** 失败信息统一 code/error/hint 风格；通过时只打一行标题。 */
function ok(cond, { code, error, hint, label }) {
  if (cond) {
    console.log(`✅ ${label}`);
    return;
  }
  failures += 1;
  console.error(`❌ ${label}`);
  console.error(`   code: ${code}`);
  console.error(`   error: ${error}`);
  console.error(`   hint: ${hint}`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p62-address-'));
try {
  const config = { kernel: { spinePrompt: true, spinePlatforms: ['main'] } };
  const boot = buildMainBootstrapPrompt({
    characterDir: dir,
    characterId: 'char-fixture',
    characterName: '小鲸鱼',
    owner: '主人',
    token: 'fixture-token',
    config,
  });

  // 0) 夹具本身：先确认走了脊梁布局（否则后面全是空断言）。
  const listed = listPromptSegments(dir, 'main', {
    layout: SPINE_LAYOUTS.main, extraDefs: SPINE_SEGMENTS,
  });
  const byId = new Map((listed.segments ?? []).map((item) => [item.id, item]));
  ok(listed.ok === true && SPINE_LAYOUTS.main.includes('spine-address-book'), {
    label: '夹具角色走 main 脊梁即可（spine 开关打开 + 布局含地址簿）',
    code: 'PROMPT_BOOTSTRAP_FIXTURE_NOT_SPINE',
    error: `脊梁布局不可用：listed.ok=${listed.ok}`,
    hint: '检查 config.kernel.spinePrompt/spinePlatforms 与 SPINE_LAYOUTS.main；夹具必须走脊梁，否则本门禁测不到地址模式。',
  });

  // 1) 首条 prompt 必含地址簿段。
  ok(boot.includes('【地址簿】'), {
    label: '首条 prompt 含地址簿段（spine-address-book）',
    code: 'PROMPT_BOOTSTRAP_NO_ADDRESS_BOOK',
    error: 'bootstrap 输出里找不到【地址簿】标题',
    hint: '确认 spine-address-book 仍在 SPINE_LAYOUTS.main 末尾，且 inject 不是 inline 以外的模式；地址簿是 home://prompt 指针的唯一入口。',
  });
  ok(boot.includes('home://character-card') && boot.includes('home://memory/long-index'), {
    label: '地址簿带角色之家/记忆索引地址',
    code: 'PROMPT_BOOTSTRAP_ADDRESS_BOOK_THIN',
    error: '地址簿缺少 home://character-card 或 home://memory/long-index',
    hint: '检查 src/prompt-modules.js 的 spine-address-book 正文；地址簿是“地址不是内容”，别把正文塞回来。',
  });

  // 2) 至少一条 home://prompt/ 指针。
  const promptPointers = [...boot.matchAll(/home:\/\/prompt\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]);
  ok(promptPointers.length > 0, {
    label: `至少一条 home://prompt/ 指针（实际 ${promptPointers.length} 条）`,
    code: 'PROMPT_BOOTSTRAP_NO_PROMPT_POINTER',
    error: 'bootstrap 输出没有 home://prompt/<id> 指针',
    hint: '确认地址簿段正文仍有 home://prompt/project-map、main-framework、main-tools 等地址。',
  });
  for (const id of ['project-map', 'main-framework', 'main-tools']) {
    ok(promptPointers.includes(id), {
      label: `地址簿含 home://prompt/${id}`,
      code: 'PROMPT_BOOTSTRAP_POINTER_MISSING',
      error: `地址簿缺少 home://prompt/${id}`,
      hint: 'spine-address-book 正文里的地址被删/改了；地址簿只放地址，按键名保留。',
    });
  }

  // 3) inject: 'address' 的段正文不得内联。
  for (const id of ['main-framework', 'main-tools']) {
    const def = byId.get(id) ?? SPINE_SEGMENTS.find((item) => item.id === id);
    ok(def?.inject === 'address', {
      label: `${id} 仍注册为 inject:'address'（正文不内联）`,
      code: 'PROMPT_BOOTSTRAP_INJECT_DRIFT',
      error: `${id} 的 inject=${JSON.stringify(def?.inject)}，不再是 'address'`,
      hint: '如果是误改回 inline，先回退；地址模式是 P55 的决定，改它要同步更新本门禁与 PROMPT-SPEC。',
    });
    const title = String(def?.title ?? '');
    ok(title && !boot.includes(`【${title}】`), {
      label: `${id} 正文没有被内联（无【${title}】标题）`,
      code: 'PROMPT_BOOTSTRAP_ADDRESS_INLINED',
      error: `bootstrap 输出里出现了【${title}】——地址段被当成内联正文注入了`,
      hint: '检查 prompt-compose.js 的 inject==="address" 分支与 prompt-modules 的段定义；地址模式只在预览展开全文。',
    });
  }

  // 4) F-C1 文案漂移：恢复口径改成“脊梁全量 + 地址簿按需读”，不再承诺“完整首启”。
ok(boot.includes('每天第一次启动给完整手册') && boot.includes('DSH 提前压缩旧历史'), {
  label: 'P74-R21 spine-recovery 口径是「每天第一次启动给完整手册」+ 原生提前压缩',
    code: 'PROMPT_SPINE_RECOVERY_WORDING_DRIFT',
    error: boot.includes('完整首启')
      ? 'bootstrap 仍含旧口径「完整首启」'
      : 'bootstrap 里找不到新口径「脊梁全量」',
    hint: '改 src/prompt-modules.js 的 spine-recovery 正文；地址模式落地后不能再说“完整首启全文”。',
  });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-bootstrap-address 失败 ${failures} 项（code/error/hint 见上）`);
  process.exit(1);
}
console.log('\n✅ test-prompt-bootstrap-address 通过');
