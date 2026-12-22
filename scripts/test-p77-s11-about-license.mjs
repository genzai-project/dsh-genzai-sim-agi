#!/usr/bin/env node
// @domain ui,docs
// @slow 依赖本机无头 Edge 做 1440/1100/760 × 浅/深 的布局、对比度与截图测量
// @timeout 300 无头 Edge 全矩阵（关键状态 × 浅/深 × 三种宽度）离线串行实测 116–177s，90s 会误判超时
/**
 * P77-S11 门禁：关于页重排 + 真实 /api/release-update 状态机 + Apache-2.0 / NOTICE / 致谢 / 第三方边界。
 *
 * 1) 静态许可/致谢：根/插件/pet-app package.json license、Apache-2.0 标准 LICENSE、NOTICE 署名、
 *    ACKNOWLEDGEMENTS 逐项覆盖（运行依赖真名/版本、关键第三方、参考项目、需自备、原创 LOGO/文档、
 *    权利待确认素材）、SnowLuma 未核实口径/旧承诺移除、无“项目 MIT”承诺、vendor 许可保留、
 *    release-excludes 仍排除 assets/（D-06）、旧 About 假组件/旧 /updates 已从界面移除。
 * 2) 真实 lib/client.js 离线渲染/交互（极小 React 运行时 + 全内存 fetch mock；不联网、不写真实 data/config/~/.dsh）：
 *    dev-workspace/unconfigured/idle/checking/available/downloading/verifying/staged(update/rollback)/
 *    applied/rolled-back/rollback-failed/error/failed-verify；动作 payload、确认弹窗、轮询卸载清理、
 *    主题卡 DSH 服务真读写+失效中性兜底、更新记录时间线/完整日志/空态、高级参数搜索与深链、
 *    致谢/许可入口、无旧假功能/无死按钮。
 * 3) 无头 Edge：8 个关键状态 × 浅/深 × 1440×1000、1100×900、760×1000 = 48 张（设 P77_S11_SHOTS=<目录> 落盘 PNG + report.json）：
 *    0 横向溢出、可见文字 0 裁切、三卡同宽同皮（左卡跨两行与右栏等高）、760 单列顺序、折叠卡统一、
 *    关键文字对比度 ≥4.5、正文与消息台不重叠、1440 主区首屏限高（1100×900 允许页内滚动，P78-S6 新增公告与社区卡）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const css = fs.readFileSync(path.join(PLUGIN, 'src-ui', 'console.css'), 'utf8');
const aboutSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16c-about.js'), 'utf8');
const paramsSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16e-params.js'), 'utf8');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => {
  if (cond) passed += 1;
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 360)}` : ''}`); }
};
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// ═══════════════════════════════════════════════════════════════════════════════
// 1. 静态许可 / NOTICE / 致谢 / 第三方边界
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 1. 许可、NOTICE、致谢与第三方边界（静态门禁）');
{
  const pkg = readJson('package.json');
  const pluginPkg = readJson('plugins/dsh-genzai-sim-agi/package.json');
  const petPkg = readJson('plugins/dsh-genzai-sim-agi/pet-app/package.json');
  ok(pkg.license === 'Apache-2.0', '根 package.json license = Apache-2.0');
  ok(pluginPkg.license === 'Apache-2.0', '插件 package.json license = Apache-2.0');
  ok(petPkg.license === 'Apache-2.0', 'pet-app package.json license = Apache-2.0');
  // P78-S2 把版本推到 2.0.0（首个公开版）；这里只钉「根与插件同源 + semver 形状」，具体数字由 test-version/PROJECT-STATE 钉。
  ok(pkg.version === pluginPkg.version && /^\d+\.\d+\.\d+$/.test(pkg.version) && petPkg.version === '0.1.0', '版本：根与插件一致（真源 package.json，具体版本由 test-version/PROJECT-STATE 钉住），pet-app 自有 0.1.0 不跟随');
  ok(!pkg.dependencies.ws, '根 package.json 不再声明 ws（旧文档过期项）');
  ok(pkg.dependencies['@snowluma/sdk'] && pkg.dependencies['@snowluma/mcp'], '决定 C：两个 @snowluma/* 依赖本轮保留');

  const lic = read('LICENSE');
  ok(/^[\s]*Apache License\s*\n\s*Version 2\.0, January 2004/.test(lic), 'LICENSE 是 Apache License 2.0 标准开头');
  ok(lic.includes('TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION'), 'LICENSE 保留 Apache 标准条款总标题');
  for (const n of ['1. Definitions.', '2. Grant of Copyright License.', '3. Grant of Patent License.', '4. Redistribution.', '5. Submission of Contributions.', '6. Trademarks.', '7. Disclaimer of Warranty.', '8. Limitation of Liability.', '9. Accepting Warranty or Additional Liability.']) {
    ok(lic.includes(n), `LICENSE 含标准条款：${n}`);
  }
  ok(lic.includes('END OF TERMS AND CONDITIONS') && lic.includes('APPENDIX: How to apply the Apache License to your work.'), 'LICENSE 完整到标准附录');
  ok(lic.includes('http://www.apache.org/licenses/LICENSE-2.0') && lic.includes('Copyright 2026 The GENZAI Project Authors'), 'LICENSE 含官方 URL 与版权行 The GENZAI Project Authors');
  ok(!/MIT License|Permission is hereby granted|非商业许可|SnowLuma|后续版本.*移除|Derpyu520/.test(lic), 'LICENSE 不再混入 MIT 正文、旧个人账号、SnowLuma 附录或移除依赖承诺');
  ok(lic.length > 10500 && lic.length < 12500, 'LICENSE 为官方全文长度（无大段第三方附录）', `len=${lic.length}`);

  const notice = read('NOTICE');
  ok(notice.includes('GENZAI') && notice.includes('Copyright 2026 The GENZAI Project Authors'), 'NOTICE 含项目名与统一版权署名');
  ok(/Apache License, Version 2\.0/.test(notice) && notice.includes('LICENSE'), 'NOTICE 指向根 LICENSE 与 Apache-2.0');
  ok(/第三方组件/.test(notice) && /各按原许可/.test(notice) && /仅覆盖本项目有权\s*\n?\s*许可的部分/.test(notice), 'NOTICE 声明第三方各按原许可、Apache 仅覆盖本项目有权部分');
  ok(notice.includes('docs/THIRD-PARTY.md') && notice.includes('docs/ACKNOWLEDGEMENTS.md'), 'NOTICE 指向第三方声明与致谢清单');
  ok(notice.includes('前身') && notice.includes('surfcore') && notice.includes('前身与传承') && /no longer uses surfcore as a product name/.test(notice), 'NOTICE 一句指向致谢的「前身与传承」（surfcore 不再作为产品名）');
  ok(notice.includes('@snowluma/sdk') && notice.includes('@snowluma/mcp') && /not verified/i.test(notice) && /not bundled/i.test(notice), 'NOTICE 写明 @snowluma 第三方/不随包/上游未核实');
  ok(notice.includes('星汐鲸') && notice.includes('The GENZAI Project Authors'), 'NOTICE 署名原创 LOGO「星汐鲸」与作者群');
  ok(notice.includes('assets/deepseek娘.png') && notice.includes('assets/pet-character') && notice.includes('pet-app/assets') && /out of the public release archive/i.test(notice) && /not\s+listed as Apache-2\.0/i.test(notice), 'NOTICE 说明权利待确认素材不进公开包、不列 Apache 授权');
  ok(!/MIT License|本项目.*采用 MIT|代码 MIT/.test(notice), 'NOTICE 没有把项目写成 MIT');

  const zh = read('README.md');
  const en = read('README.en.md');
  // P78-S4 重写首屏（定位/截图/下载/加群），旧长文的「sim-agi 角色运行框架与外部能力适配层」整句只在关于页保留；
  // README 的定位改成「单主人的 sim-agi 模拟 …… DSH 插件」。断言跟着真实文案走，仍验同一件事：定位 + 需自备。
  ok(/单主人的 sim-agi 模拟/.test(zh) && /DSH 插件/.test(zh) && aboutSrc.includes('sim-agi 角色运行框架与外部能力适配层'), 'README 简介与关于页同口径定位（sim-agi 模拟 / 角色运行框架与适配层）');
  ok(/外部能力需自备/.test(zh) && /不内置模型|模型与 TTS/.test(zh) && /由你自行准备并接入/.test(zh) && zh.includes('docs/ACKNOWLEDGEMENTS.md'), 'README 明确外部模型/平台/技能/语音包需自备并给致谢清单入口');
  ok(/Apache-2\.0/.test(zh) && zh.includes('The GENZAI Project Authors') && zh.includes('[LICENSE](LICENSE)') && zh.includes('[NOTICE](NOTICE)'), 'README 许可章节写清 Apache-2.0 + LINK/LICENSE/NOTICE + 署名');
  ok(zh.includes('docs/ACKNOWLEDGEMENTS.md') && zh.includes('docs/THIRD-PARTY.md') && /需自备/.test(zh) && /不进公开发行包|不随公开包/.test(zh) && /前身/.test(zh) && zh.includes('Mieksido/surfcore') && /独立演进/.test(zh), 'README 链接致谢/第三方边界与需自备/不随公开包说明，并写前身 surfcore');
  ok(/single-owner sim-agi simulation/.test(en) && /DSH plugin/.test(en), 'README.en 简介同口径定位（single-owner sim-agi simulation / DSH plugin）');
  ok(/External capabilities are bring-your-own/.test(en) && /Apache-2\.0/.test(en) && /The GENZAI Project Authors/.test(en) && en.includes('docs/ACKNOWLEDGEMENTS.md') && en.includes('docs/THIRD-PARTY.md') && /Bring your own/.test(en) && /Lineage/.test(en) && en.includes('Mieksido/surfcore'), 'README.en 写清定位/需自备/Apache-2.0/致谢链接与前身 surfcore');
  const projectMitPatterns = [
    /代码 MIT[，,]?\s*见/,
    /本项目[（(]?GENZAI[)）]?\s*(?:采用|使用)\s*MIT/,
    /\|\s*(?:许可|License)\s*\|\s*\**MIT\b/,
    /MIT\s*\(see \[LICENSE\]\(LICENSE\)\)/,
    /许可沿用本仓库\s*`LICENSE`（MIT）/,
    /许可随仓库\s*LICENSE（MIT/,
  ];
  for (const [name, text] of [['README.md', zh], ['README.en.md', en], ['docs/PET-ASSETS.md', read('docs/PET-ASSETS.md')], ['assets/pet-character/v4/s4/README.md', read('assets/pet-character/v4/s4/README.md')]]) {
    ok(!projectMitPatterns.some((re) => re.test(text)), `${name} 不再宣称项目/素材当前许可为 MIT`);
  }
  ok(read('CONTRIBUTING.md').includes('Apache License 2.0') && read('CONTRIBUTING.md').includes('docs/ACKNOWLEDGEMENTS.md') && read('CONTRIBUTING.md').includes('docs/THIRD-PARTY.md'), 'CONTRIBUTING 同步 Apache-2.0 与第三方登记要求');
  ok(read('SECURITY.md').includes('Apache-2.0') && read('SECURITY.md').includes('docs/THIRD-PARTY.md'), 'SECURITY 同步许可边界（第三方各按原许可）');
  ok(read('docs/PET-ASSETS.md').includes('D-06') && read('docs/PET-ASSETS.md').includes('待主人确认'), 'docs/PET-ASSETS 将待确认原创素材改为 D-06 口径');
  ok(read('assets/pet-character/v4/NOTES.md').includes('D-06') && read('assets/pet-character/flash-next/README.md').includes('D-06'), '素材说明注明 D-06 待主人确认，不列 Apache/不随公开包');

  const placeholder = readJson('plugins/dsh-genzai-sim-agi/pet-app/assets/models/placeholder/manifest.json');
  ok(/待确认/.test(placeholder.license.name) && placeholder.license.redistributable === false, '占位素材 manifest 不再声明 MIT/可再分发，改为待确认');
  ok(!/MIT/.test(read('plugins/dsh-genzai-sim-agi/lib/routes/pet.js').match(/license: '[^']*'/g)?.join(' ') || ''), '占位素材接口默认 license 字符串不再写 MIT');

  const ack = read('docs/ACKNOWLEDGEMENTS.md');
  ok(ack.includes('Apache-2.0') && ack.includes('The GENZAI Project Authors') && /不是法律意见/.test(ack), '致谢说明含许可边界与非法意见声明');
  ok(ack.includes('星汐鲸') && ack.includes('Star-spout Whale') && /原创 LOGO/.test(ack) && /原创文档/.test(ack), '致谢列原创 LOGO「星汐鲸」与原创文档署名/许可');
  for (const [name, range] of Object.entries(pkg.dependencies)) {
    const installed = JSON.parse(read(`node_modules/${name}/package.json`)).version;
    ok(ack.includes(name), `致谢覆盖运行时依赖真名：${name}`);
    ok(ack.includes(range) && ack.includes(installed), `致谢写明 ${name} 的范围与实测版本（${range} / ${installed}）`);
  }
  for (const token of [
    'tiny-pinyin', '1.3.2', '@noble/ciphers', '@noble/curves', '@noble/hashes', '@noble/post-quantum', 'mobile/vendor/noble',
    'pixi.js', '7.4.3', 'pixi-live2d-display', '0.4.0', 'gawuwuwu/dsh-live2d', 'br0ny4/dsh-live2d-pet',
    'Live2D Cubism Core', '5.1.0', 'Live2D 自有许可', '非 MIT/Apache', 'wechatauto-replica', '1.3.0.3', 'Apache-2.0', 'silkdec', 'fanyuantaier/wechatauto-replica',
    'dsh-video-storyboard', '0.8.1', 'SAOS-3624/dsh-video-storyboard', 'storyboard-plan.mjs', 'storyboard-render.mjs', 'video-scan.mjs',
    'hunmer/aboutme-pets', 'PC2005-cloud/dsh-pet', '禁止商用', '公开二创须署名', 'A8Chann/dsh-pet-live2d', 'CC BY-NC-SA 4.0', '上善无形', 'ZipZipPipe', '氵六青',
    'so1lab/so1_dafeiyu', 'psd2live', 'GPL-3.0', 'Mieksido/surfcore', '0.8.8', 'Mieksido/surfpet', '已退役', 'whale_girl', 'whale-girl-bot', 'AGPL-3.0',
    'YunYueSama', 'codex-deepseek-pet', '大肥鱼项目署名许可 1.0', 'dsh-bili-whale', 'qq-mode-console', '待核', '未核实',
    '前身与传承', 'https://github.com/Mieksido/surfcore', '0deb8261afe4c31b3127759ee4de36a1439cf422', 'SURFCORE_', 'bili-whale-',
    '~/.dsh/surfcore', 'CHANGELOG-surfcore-era.md', '不再作为产品名', '直接前身', 'PC2005-cloud/dsh-pet', 'Mieksido/surfpet',
    'DeepSeek Harness', 'Node.js', '≥ 22.13', 'SnowLuma', 'Electron', 'ffmpeg', 'Microsoft Edge', 'B站', 'Windows 微信客户端', '4.2.0.53',
    'Python 3.12', 'requirements.txt', 'uiautomation', 'pywin32', 'Pillow', 'cryptography', 'ComfyUI', 'GPT-SoVITS', 'voxd', 'Piper',
    'Qwen4', 'Ollama', 'audio.cpp', 'VoxCPM2', 'Fun-ASR-Nano-2512', 'ACE-Step', 'HeartTranscriptor', 'MOSS-Transcribe-Diarize', 'Mel-Band RoFormer',
    '火山引擎', 'MiniMax', 'DeepSeek', '联网搜索', 'Android', 'assets/deepseek娘.png', 'assets/pet-character', 'pet-app/assets', 'D-06',
    'NOTICE', 'THIRD-PARTY', '需自备', '不随公开包', '第三方组件', '@snowluma/sdk', '@snowluma/mcp', 'postinstall', 'patch-snowluma-sdk.mjs', 'node_modules',
    '本次未能从上游核实', '以其官方发布为准', '不包含在本项目 Apache-2.0 授权内',
  ]) ok(ack.includes(token), `致谢/边界覆盖关键项：${token}`);
  for (const url of ['https://github.com/Mieksido/surfcore', 'https://github.com/SAOS-3624/dsh-video-storyboard', 'https://github.com/hunmer/aboutme-pets', 'https://github.com/A8Chann/dsh-pet-live2d', 'https://github.com/fanyuantaier/wechatauto-replica', 'https://github.com/gawuwuwu/dsh-live2d', 'https://github.com/br0ny4/dsh-live2d-pet']) {
    ok(ack.includes(url), `致谢含可追溯上游链接：${url}`);
  }
  const ackTableIssues = (() => {
    const issues = [];
    const sections = ack.split(/^## /m).slice(1);
    for (const sec of sections) {
      const title = sec.split('\n')[0].trim();
      if (!/^[12346]\. /.test(title)) continue;
      const body = sec;
      const lines = body.split(/\r?\n/);
      let inTable = false;
      for (const line of lines) {
        if (!/^\|/.test(line)) { inTable = false; continue; }
        if (/^\|\s*:?-{3,}/.test(line)) { inTable = true; continue; }
        if (!inTable || !/^\|.*\|$/.test(line)) continue;
        const cells = line.slice(1, -1).split('|').map((s) => s.trim());
        const name = (cells[0] || '').replace(/[*`]/g, '').slice(0, 28);
        if (cells.length < 6) { issues.push(`${title}「${name}」列数<6`); continue; }
        if (!/\]\(http|未核实|无公开链接/.test(line)) issues.push(`${title}「${name}」缺链接且未标未核实`);
        if (!/(MIT|Apache|GPL|AGPL|CC BY|未核实|待核|自有许可|禁止商用|署名许可|微软|服务条款|服务商条款|各自|上游许可|官方许可|腾讯)/.test(line)) issues.push(`${title}「${name}」缺许可字段`);
        if (!/^(是|否)/.test(cells[4].replace(/[*_`]/g, ''))) issues.push(`${title}「${name}」缺是否随包字段`);
      }
    }
    return issues;
  })();
  const predSection = ack.slice(ack.indexOf('## 前身与传承'), ack.indexOf('## 1.'));
  const predRows = predSection.split(/\r?\n/).filter((line) => /^\|\s*\*\*/.test(line)).length;
  const predecessorOk = ack.indexOf('## 前身与传承') >= 0
    && ack.indexOf('## 前身与传承') < ack.indexOf('## 1.')
    && predSection.includes('https://github.com/Mieksido/surfcore')
    && /MIT/.test(predSection)
    && predSection.includes('0.8.8')
    && predSection.includes('不再作为产品名')
    && predRows >= 9;
  ok(ackTableIssues.length === 0 && predecessorOk, '致谢每项表格行都有名称/链接或未核实/许可/是否随包（前身与传承、随包 npm、随仓库第三方、需自备、参考、仅评估、权利待确认），且 surfcore 前身小节在最前并含仓库链接/许可/0.8.8/9 条继承项/不再作为产品名', [ackTableIssues.slice(0, 8).join('；'), predecessorOk ? '' : `predecessorOk=false rows=${predRows}`].filter(Boolean).join('；'));
  ok(!/(?:本项目|项目代码)[^。\n]{0,16}(?:采用|使用|是)\s*MIT|代码\s*MIT|全部组件可商用/.test(ack), '致谢没有把项目/全部组件写成 MIT 或全部可商用');
  ok(/MIT/.test(ack) && /@snowluma\/sdk/.test(ack) && /未核实/.test(ack), '致谢只把 MIT 作为第三方/历史保留并写明 SnowLuma 未核实');

  const tp = read('docs/THIRD-PARTY.md');
  ok(tp.includes('ACKNOWLEDGEMENTS.md') && /同一口径|逐项/.test(tp), 'THIRD-PARTY 指向 ACKNOWLEDGEMENTS 为逐项清单，避免两套矛盾');
  ok(tp.includes('SEE LICENSE IN LICENSE') && /没有 LICENSE 文件/.test(tp) && /以其官方发布为准（本次未能从上游核实）/.test(tp), 'THIRD-PARTY 如实写 SnowLuma 许可未核实口径');
  ok(/postinstall/.test(tp) && /patch-snowluma-sdk\.mjs/.test(tp) && /只给相对导入补\s*`?\.js`?\s*扩展名/.test(tp) && /会修改本地安装副本/.test(tp), 'THIRD-PARTY 据实写 postinstall 机械修补本地 node_modules 副本');
  ok(/决定 C/.test(tp) && /不再承诺/.test(tp) && /删除/.test(tp), 'THIRD-PARTY 删除与决定 C 冲突的后续移除承诺');
  const oldPositive = (text) => text.split(/\r?\n/).filter((line) => !/不再|已从|删除|不沿用|未沿用|不写|不承诺|冲突|不能|不得|不构成|不是|未核实|曾写|旧|不臆断|没有/.test(line));
  for (const [name, text] of [['docs/ACKNOWLEDGEMENTS.md', ack], ['docs/THIRD-PARTY.md', tp], ['NOTICE', notice]]) {
    const rest = oldPositive(text).join('\n');
    ok(!/受同一份非商业许可约束|§1 定义的直接结论|SEC.*移除这两个依赖|计划在后续版本.*移除(?:这两个)?依赖|许可 §2\(c\) 允许|SnowLuma 采用「源码可见非商业许可」/.test(rest), `${name} 不把旧非商业结论/移除依赖承诺当已核实事实`);
  }
  ok(tp.includes('见 package.json（`ws` 等）') === false && /`ws`/.test(tp) && /现无 `ws` 依赖/.test(tp), 'THIRD-PARTY 更正旧 ws 过期项');
  ok(tp.includes('assets/THIRD-PARTY.md') && tp.includes('pet-app/assets/THIRD-PARTY.md') && /已改为指向该实际文件/.test(tp), 'THIRD-PARTY 解释缺失 assets/THIRD-PARTY.md 引用并指向实际 pet-app 文件');
  ok(read('docs/RELEASE.md').includes('release-excludes.mjs') && read('docs/RELEASE.md').includes('assets/deepseek娘.png') && read('docs/RELEASE.md').includes('不随公开发行 zip') && read('docs/RELEASE.md').includes('D-06'), 'docs/RELEASE 与 S2 排除表/D-06 口径一致（assets 不进公开 zip）');

  // 保留的第三方许可/声明文件
  ok(exists('src/vendor/tiny-pinyin/LICENSE') && /MIT/.test(read('src/vendor/tiny-pinyin/LICENSE')), '保留 tiny-pinyin LICENSE（MIT）');
  for (const p of ['ciphers', 'curves', 'hashes', 'post-quantum']) ok(exists(`plugins/dsh-genzai-sim-agi/mobile/vendor/noble/${p}/LICENSE`) && /MIT/.test(read(`plugins/dsh-genzai-sim-agi/mobile/vendor/noble/${p}/LICENSE`)), `保留 mobile noble/${p} LICENSE（MIT）`);
  const petNotice = read('plugins/dsh-genzai-sim-agi/pet-app/vendor/NOTICE.md');
  ok(petNotice.includes('pixi.min.js') && petNotice.includes('7.4.3') && petNotice.includes('cubism4.min.js') && petNotice.includes('0.4.0') && petNotice.includes('MIT') && petNotice.includes('../assets/THIRD-PARTY.md'), 'pet-app/vendor/NOTICE.md 保留三个 vendor 的版本/SHA/MIT 声明并修正 THIRD-PARTY 引用');
  ok(exists('plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md') && !/�|绱犳潗|涓嶅緱/.test(read('plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md')) && /whale-maid/.test(read('plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md')) && /YunYueSama/.test(read('plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md')) && /归档/.test(read('plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md')), 'pet-app/assets/THIRD-PARTY.md 已是干净 UTF-8，保留 whale-maid 归档署名/YunYueSama');
  ok(read('wechat-helper/vendor/NOTICE.md').includes('wechatauto-replica 1.3.0.3') && read('wechat-helper/vendor/NOTICE.md').includes('Apache-2.0') && exists('wechat-helper/vendor/wechatauto/dist-info/licenses/LICENSE') && /Apache License/.test(read('wechat-helper/vendor/wechatauto/dist-info/licenses/LICENSE')), '保留 wechatauto-replica NOTICE/LICENSE（Apache-2.0）');
  ok(exists('wechat-helper/vendor/wechatauto/bin/silkdec.exe') && exists('wechat-helper/vendor/MANIFEST.sha256'), '保留上游 wheel 的 silkdec.exe 与 MANIFEST.sha256');
  ok(read('plugins/dsh-genzai-sim-agi/tools/lib/storyboard-plan.mjs').includes('dsh-video-storyboard') && read('plugins/dsh-genzai-sim-agi/tools/lib/storyboard-render.mjs').includes('dsh-video-storyboard') && /dsh-video-storyboard|Apache/.test(read('plugins/dsh-genzai-sim-agi/tools/lib/video-scan.mjs')), 'storyboard 相关文件头保留参考项目署名');
  ok(read('plugins/dsh-genzai-sim-agi/pet-app/src/renderer/engine/mesh-engine.js').includes('br0ny4') && /MIT/.test(read('plugins/dsh-genzai-sim-agi/pet-app/src/renderer/engine/mesh-engine.js')), 'mesh-engine 保留 br0ny4 MIT 版权声明');

  const { isReleasePathAllowed } = await import('../scripts/release-excludes.mjs');
  for (const rel of ['assets/deepseek娘.png', 'assets/pet-character/v4/NOTES.md', 'assets/THIRD-PARTY.md', 'plugins/dsh-genzai-sim-agi/pet-app/assets/icons/tray.png', 'plugins/dsh-genzai-sim-agi/pet-app/assets/models/placeholder/fish.png', 'data/state.json', 'config.json', 'node_modules/x/index.js']) {
    ok(isReleasePathAllowed(rel) === false, `release-excludes 继续排除：${rel}`);
  }
  for (const rel of ['LICENSE', 'NOTICE', 'docs/ACKNOWLEDGEMENTS.md', 'docs/THIRD-PARTY.md', 'src/vendor/tiny-pinyin/LICENSE', 'plugins/dsh-genzai-sim-agi/mobile/vendor/noble/ciphers/LICENSE', 'plugins/dsh-genzai-sim-agi/pet-app/vendor/NOTICE.md', 'plugins/dsh-genzai-sim-agi/pet-app/vendor/pixi.min.js', 'wechat-helper/vendor/wechatauto/dist-info/licenses/LICENSE', 'wechat-helper/vendor/wechatauto/bin/silkdec.exe']) {
    ok(isReleasePathAllowed(rel) === true, `release-excludes 保留声明/许可/随包第三方：${rel}`);
  }
  ok(read('scripts/release-excludes.mjs').includes("'assets'") && /parts\.some\(\(part\) => EXCLUDE_DIRS\.has\(part\)/.test(read('scripts/release-excludes.mjs')), '排除表对任意层 assets 目录生效（pet-app/assets 也不随公开 zip）');

  // 源码静态：新引擎、无旧假功能、CSS 卫生
  ok(aboutSrc.includes('api("/release-update")') && aboutSrc.includes('method: "POST"'), '关于页读/发真实 /api/release-update');
  const aboutCode = aboutSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  ok(!aboutCode.includes('api("/updates"') && !aboutCode.includes("api('/updates'") && !['install-local', 'firstInstall', 'overwriteModified', 'UPDATES_FIELDS', '组件明细', '自动检查更新', '手动安装 zip', '更新遇到问题'].some((token) => aboutCode.includes(token)), '关于页源码不再引用旧 /updates 组件模型/自动检查更新/手动 zip/组件明细');
  ok(aboutSrc.includes('function describeReleaseUpdate(') && aboutSrc.includes('String(u.state') && aboutSrc.includes('String(u.code') && aboutSrc.includes('String(u.error') && aboutSrc.includes('String(u.hint') && aboutSrc.includes('opts.busy'), '纯函数只从 state/code/error/hint 派生界面，不只看 ok');
  ok(aboutSrc.includes('case "dev-workspace"') && aboutSrc.includes('开发工作区，不自动更新') && aboutSrc.includes('case "unconfigured"') && aboutSrc.includes('也不代表已是最新') && aboutSrc.includes('case "staged"'), 'dev-workspace / unconfigured / staged 文案在纯函数内明确');
  ok(aboutSrc.includes('setInterval(() => { void loadUpdate(); }, 900)') && aboutSrc.includes('return () => clearInterval(timer);'), '下载/校验过渡态轮询并在卸载清理定时器');
  // P78-S6：右栏在「项目与许可」下加了「社区」卡（GitHub + 两个群号 + 两个 B站号 + 已知问题/贡献入口），
  // 三张卡仍然只是同一个 AboutInfoCard 骨架 ×3 —— 断言跟着真实结构走，不是放宽。
  ok(aboutSrc.includes('function AboutInfoCard(') && aboutSrc.includes('data-about-card') && aboutSrc.includes('h(AboutInfoCard, {') && (aboutSrc.match(/h\(AboutInfoCard, \{/g) || []).length === 3, '三张信息卡共用同一 AboutInfoCard 骨架（版本与更新 / 项目与许可 / 社区）');
  // P78-S6：社区入口与 2.0 公告（群号/B站号真源是 docs/COMMUNITY.md、docs/BILIBILI.md，界面只引用同一组值）
  ok(aboutSrc.includes('genzai-project/dsh-genzai-sim-agi') && aboutSrc.includes('target: "_blank"') && aboutSrc.includes('rel: "noopener noreferrer"'), '社区卡外链指向官方仓库，且以 _blank + noopener noreferrer 打开');
  ok(aboutSrc.includes('680804024') && aboutSrc.includes('1108612088') && read('docs/COMMUNITY.md').includes('680804024') && read('docs/COMMUNITY.md').includes('1108612088'), '社区卡两个群号与 docs/COMMUNITY.md 同一组（不另起一套）');
  ok(aboutSrc.includes('1425214814') && aboutSrc.includes('3494363829111436') && read('docs/BILIBILI.md').includes('1425214814') && read('docs/BILIBILI.md').includes('3494363829111436'), '社区卡两个 B站 UID 与 docs/BILIBILI.md 同一组');
  ok(aboutSrc.includes('KNOWN-ISSUES') && aboutSrc.includes('CONTRIBUTING') && aboutSrc.includes('GOOD-FIRST-ISSUES'), '社区卡带 KNOWN-ISSUES / CONTRIBUTING / GOOD-FIRST-ISSUES 入口');
  ok(/ABOUT_NOTICE_KEY = "genzai\.about\.notice\.2\.0"/.test(aboutSrc) && aboutSrc.includes('localStorage.setItem(ABOUT_NOTICE_KEY, "1")') && aboutSrc.includes('localStorage.getItem(ABOUT_NOTICE_KEY)'), '2.0 公告关闭后写 localStorage（键带版本号，下一版公告不会被旧记录吃掉）');
  ok(aboutSrc.includes('2.0 是公开测试') && aboutSrc.includes('2.1+'), '公告写明「公开测试」与「多角色/群聊在 2.1+」');
  ok(!/[\w.+-]+@[\w-]+\.(?:com|cn|net|org)/i.test(aboutSrc.replace(/\/\*[\s\S]*?\*\//g, '')), '关于页源码不放邮箱地址');
  ok((aboutSrc.match(/h\(CollapsibleCard, \{/g) || []).length >= 3 && paramsSrc.includes('h(CollapsibleCard, {'), '下方外观/更新记录/致谢与参数中心统一用 CollapsibleCard');
  ok(paramsSrc.includes('onFocus: () => { if (!open) setOpenState(true); }') && paramsSrc.includes('paramsIntent') && paramsSrc.includes('onParamsIntentConsumed'), '高级参数保留搜索自动展开与深链 intent');
  ok(!/qbw-card qbw-params-links/.test(paramsSrc), '参数中心「这些不在这里改」不再嵌 qbw-card，避免折叠卡内套卡');
  const s11Css = css.slice(css.indexOf('P77-S11：关于页两栏统筹'));
  ok(s11Css.length > 3000, 'console.css 末尾存在 P77-S11 token 化样式块');
  ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(s11Css), 'P77-S11 CSS 无写死 hex/rgba');
  ok(!/\b\d+(?:\.\d+)?px\b/.test(s11Css.replace(/\/\*[\s\S]*?\*\//g, '')), 'P77-S11 CSS 无写死 px（间距/字号/圆角/尺寸走 token/rem）');
  ok(!/height\s*:\s*100%/.test(s11Css.replace(/\/\*[\s\S]*?\*\//g, '')), 'P77-S11 CSS 不写 height:100%（两栏靠 grid stretch 等高）');
  ok(/\.qbw-v3 \.qbw-about-grid\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)[^}]*align-items:stretch/.test(s11Css), '两栏等宽 grid stretch（1440/1100 同骨架）');
  ok(/@media \(max-width:53\.75em\)\{[^}]*\.qbw-v3 \.qbw-about-grid\{grid-template-columns:minmax\(0,1fr\)/.test(s11Css.replace(/\n/g, '')), '≤53.75em（含 760）两栏收成单列');
  ok(/\.qbw-about-card-head\{[^}]*min-height:var\(--qbw-card-head-h\)/.test(s11Css) && /\.qbw-about-card-body\{[^}]*padding:var\(--qbw-space-4\)/.test(s11Css), '两栏卡头/内边距统一走同一组 token');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. 极小 React 运行时加载真实 lib/client.js + 全内存 fetch
// ═══════════════════════════════════════════════════════════════════════════════
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
function createRuntime() {
  const hookMap = new Map(); let cursor = null; let queue = []; let dirtyFlag = false;
  const typeIds = new WeakMap(); let nextTypeId = 0;
  const typeKey = (type) => { let id = typeIds.get(type); if (!id) { nextTypeId += 1; id = nextTypeId; typeIds.set(type, id); } return id; };
  class Component {
    constructor(props) { this.props = props ?? {}; this.state = {}; }
    setState(next) { const value = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(value ?? {}) }; dirtyFlag = true; }
  }
  Component.prototype.isReactComponent = true;
  const useState = (init) => {
    const ctx = cursor; const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirtyFlag = true; } }];
  };
  const useRef = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i]; };
  const useCallback = (fn) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i]; };
  const useMemo = (fn, deps) => {
    const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null };
    return ctx.hooks[i].value;
  };
  const useEffectImpl = (fn, deps) => {
    const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (same) return;
    if (prev && typeof prev.cleanup === 'function') { try { prev.cleanup(); } catch {} }
    const entry = { deps: list ? [...list] : null, cleanup: null };
    ctx.hooks[i] = entry;
    queue.push(() => { try { const cleanup = fn(); if (typeof cleanup === 'function') entry.cleanup = cleanup; } catch (error) { failures.push(`effect 异常：${error.message}`); } });
  };
  const React = { Fragment: 'Fragment', Component, createElement: h, useState, useRef, useCallback, useMemo, useEffect: useEffectImpl, useLayoutEffect: useEffectImpl };
  const renderNode = (node, key) => {
    if (node == null || node === false || node === true) return null;
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => renderNode(n, `${key}.${i}`));
    if (node.type === 'Fragment') return (node.children || []).map((n, i) => renderNode(n, `${key}.f${i}`));
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.isReactComponent) {
        const instance = new node.type({ ...node.props, children: node.children });
        return renderNode(instance.render(), `${key}/class`);
      }
      const typedKey = `${key}#${typeKey(node.type)}`;
      const hooks = hookMap.get(typedKey) || []; hookMap.set(typedKey, hooks);
      const prev = cursor; cursor = { i: 0, hooks };
      let out; try { out = node.type({ ...node.props, children: node.children && node.children.length ? node.children : node.props.children }); } finally { cursor = prev; }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((n, i) => renderNode(n, `${key}.${i}`)) };
  };
  const flush = async () => { for (let k = 0; k < 4; k += 1) { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); } };
  async function render(vnode) {
    let tree = null;
    for (let pass = 0; pass < 30; pass += 1) {
      queue = []; dirtyFlag = false; tree = renderNode(vnode, 'root');
      const effects = queue.slice(); queue = [];
      for (const effect of effects) effect();
      await flush();
      if (!dirtyFlag) break;
    }
    return tree;
  }
  function reset() {
    for (const hooks of hookMap.values()) for (const entry of hooks) {
      if (entry && typeof entry === 'object' && typeof entry.cleanup === 'function') { try { entry.cleanup(); } catch {} }
    }
    hookMap.clear();
  }
  return { React, render, flush, reset };
}
const rt = createRuntime();
const React = rt.React;
function walk(node, fn) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  for (const child of node.children || []) walk(child, fn);
}
function findAll(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }
const hasClass = (node, name) => String((node && node.props && node.props.className) || '').split(/\s+/).includes(name);
const byClass = (tree, name) => findAll(tree, (n) => hasClass(n, name));
const byAttr = (tree, attr, value) => findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || n.props[attr] === value));
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node.type === 'input' || node.type === 'select' || node.type === 'textarea') return '';
  return (node.children || []).map(textOf).join(' ');
}
const btnText = (n) => norm(textOf(n));
function within(root, nodes) { const set = new Set(); walk(root, (n) => set.add(n)); return nodes.filter((n) => set.has(n)); }

const styleTags = new Map(); const winListeners = new Map(); const docListeners = new Map();
class FakeCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; }, style: {}, setAttribute() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [], focus() {} }),
  head: { appendChild: () => {} }, body: { style: {}, appendChild: () => {} },
  documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
  querySelector: () => null, querySelectorAll: () => [], hidden: false, activeElement: null,
  addEventListener: (type, fn) => { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn); },
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  CustomEvent: FakeCustomEvent,
  open: () => {}, location: { href: 'http://127.0.0.1:3158/' }, innerHeight: 1000, innerWidth: 1440,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  __surfcoreToast: undefined,
  addEventListener: (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn); },
  dispatchEvent: (event) => { for (const fn of [...(winListeners.get(event.type) || [])]) fn(event); return true; },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
const activeIntervals = new Map(); let intervalSeq = 0;
const fakeSetInterval = (fn, ms) => { const id = ++intervalSeq; activeIntervals.set(id, { fn, ms }); return id; };
const fakeClearInterval = (id) => { activeIntervals.delete(id); };

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const ISO = '2026-12-20T07:10:00.000Z';
const SHA = '0123456789abcdef'.repeat(4);
const world = { config: null, overview: null, stamps: null, about: null, release: null, releaseFail: null, aboutFail: null, releasePost: null, releasePosts: [], releaseGetCalls: 0, aboutCalls: 0, requests: [] };

function freshConfig() {
  return {
    qq: {
      ownerQQ: '10001',
      subsystems: { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } },
      allow: { groups: ['123456'], private: ['10001'] }, deny: { users: [], groups: [], private: [] },
      socialV2: { wait: { defaultMs: 300000 }, send: { pacing: { enabled: true } } },
      wechat: { admin: ['wxid_owner'], allow: { private: [], groups: [] }, deny: { users: [] }, group: { requireAt: true, names: [], aliases: [] } },
    },
    bili: { owner: { mid: '30003', name: '主人B站' }, access: { dmWhitelist: [], blacklist: [] }, night: { maxWakesPerDay: 4, windows: [] }, interact: { enabled: false }, self: { mid: '20002', name: '小肥鱼' } },
    unified: { admin: { qq: '10001', biliMid: '30003', displayName: '主人', biliName: '主人B站' }, memory: {}, persona: {}, platforms: {} },
    stamps: { qq: 'q1', bili: 'b1', unified: 'u1' },
  };
}
function freshOverview() {
  return {
    ok: true, version: '1.31.0', checkedAt: ISO,
    bridge: { running: true, ok: true, port: 3100, pid: 42, snowluma: { connected: true, everConnected: true }, closure: {} },
    bili: { available: true, enabled: false, blocked: false }, memory: { qqToBili: { enabled: false, chars: 0 }, paths: {} }, memoryV2: { short: 0, long: 0, critical: 0, categories: 0 },
    scheduler: { running: false }, snowluma: { detected: true, diagnosis: { hint: '' } }, updates: { pendingCount: 0, results: [], pending: [] }, launch: {},
    alignment: { links: 0, candidates: 0 }, mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1, ownerQQ: '10001' }, character: { id: 'c1', name: '测试角色' },
    orchestrator: { enabled: false, ready: false, steps: [], platforms: [] },
    subsystems: { ok: true, switches: { main: true, qq: true, wechat: false, bili: false, work: false, paint: false }, main: { running: true, error: '' }, qq: { running: true, enabled: true }, wechat: { running: false, enabled: false }, bili: { running: false, enabled: false, error: '' }, work: { running: false, armed: false, error: '' }, paint: { running: false, armed: false, error: '' }, kernel: {}, fleet: { characters: [] }, reliability: {} },
    security: {}, paths: {}, files: {},
  };
}
function budgetFixture() {
  return { ok: true, day: '2026-12-20', updatedAt: 1766205000000, limits: {}, usage: { main: { cost: 0.1, tokens: 1000 }, qq: { cost: 0.2, tokens: 2000 }, wechat: { cost: 0, tokens: 0 }, bili: { cost: 0, tokens: 0 }, work: { cost: 0, tokens: 0 }, paint: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 }, total: { cost: 0.3, tokens: 3000 } }, ratios: {}, blocked: {}, priceTable: { version: '2026-12-01' } };
}
function freshAbout() {
  return {
    ok: true, version: '1.31.0', plugin: 'dsh-genzai-sim-agi', license: 'Apache-2.0', copyright: 'The GENZAI Project Authors', notice: 'NOTICE', versionSource: 'package.json',
    changelog: { text: '# 更新日志\n\n## [1.31.0] - 2026-12-20\n- 技能统筹与模型接入收口\n\n## [1.30.0] - 2026-12-19\n- 角色运行层', totalLines: 7, truncated: false },
    history: { total: 10, entries: [
      { version: '1.31.0', unreleased: false, date: '2026-12-20', title: '技能统筹与模型接入', items: ['统一能力入口', '适配器标准'] },
      { version: '1.30.0', unreleased: false, date: '2026-12-19', title: '角色运行层', items: ['生命总闸与节律'] },
    ] },
    guides: [], docs: [
      { name: 'ACKNOWLEDGEMENTS.md', title: 'ACKNOWLEDGEMENTS' }, { name: 'THIRD-PARTY.md', title: 'THIRD-PARTY' },
      { name: 'RELEASE.md', title: 'RELEASE' }, { name: 'PET-ASSETS.md', title: 'PET-ASSETS' }, { name: 'SECURITY.md', title: 'SECURITY' },
    ],
    paths: { plugin: '…/plugin', root: '…/repo' }, developerMode: false,
  };
}
const releaseFixture = (over = {}) => ({
  ok: true, kind: 'release-update', schemaVersion: 1, channel: 'stable', state: 'idle', code: 'UPDATE_IDLE', error: '', hint: '',
  install: { kind: 'distribution', evidence: 'install-record', currentVersion: '1.31.0', recordedVersion: '1.31.0', installId: 'inst-1', installedAt: '2026-12-20T06:00:00.000Z', source: 'release-installer' },
  currentVersion: '1.31.0', source: { configured: true, valid: true, type: 'manifest-url', official: true }, checkedAt: null,
  available: null, progress: null, pending: null, lastResult: null, history: [], rollbackAvailable: false, rollbackTarget: '', canCheck: true, canUpdate: true,
  ...over,
});
const DEV = releaseFixture({ state: 'dev-workspace', code: 'UPDATE_DEV_WORKSPACE', hint: '开发工作区不自动更新：请用 git pull / 切换分支，并在完全重启 DSH 后验证', install: { kind: 'git', evidence: 'dot-git', currentVersion: '1.31.0' }, source: { configured: false, valid: true, type: 'none' }, canCheck: false, canUpdate: false });
const DIST = (over = {}) => releaseFixture({ ...over });
const AVAILABLE = { version: '1.32.0', minVersion: '1.0.0', channel: 'stable', notes: '## 1.32.0\n- 更新与关于页重排\n- 安全修复', publishedAt: ISO, size: 18089870, sha256: SHA, assetName: 'genzai-1.32.0-win-x64.zip' };

async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  let body = null; try { body = init.body ? JSON.parse(String(init.body)) : null; } catch {}
  world.requests.push({ url: u, method, body });
  if (u.includes('/bootstrap')) {
    return mkResp({ ok: true, checkedAt: ISO, errors: [], overview: clone(world.overview), config: { qq: clone(world.config.qq), bili: clone(world.config.bili), unified: clone(world.config.unified), stamps: clone(world.config.stamps) }, budget: budgetFixture(), processes: { rows: {}, counts: {} } });
  }
  if (u.includes('/config/defaults')) return mkResp({ ok: true, qq: {}, bili: {}, unified: {} });
  if (u.includes('/token-budget')) return mkResp(budgetFixture());
  if (u.includes('/about')) {
    world.aboutCalls += 1;
    if (world.aboutFail) return mkResp(world.aboutFail.body, world.aboutFail.status || 500);
    return mkResp(clone(world.about));
  }
  if (u.includes('/release-update')) {
    if (method === 'GET') {
      world.releaseGetCalls += 1;
      if (world.releaseFail) return mkResp(clone(world.releaseFail.body), world.releaseFail.status || 503);
      return mkResp(clone(world.release));
    }
    world.releasePosts.push(clone(body));
    if (typeof world.releasePost === 'function') {
      const handler = world.releasePost; world.releasePost = null;
      const out = handler(body);
      const status = out && out.__status ? out.__status : 200;
      const payload = out && out.__status ? out.body : out;
      if (out && out.__updateWorld !== false) world.release = clone(payload);
      return mkResp(clone(payload), status);
    }
    return mkResp(clone(world.release));
  }
  if (u.includes('/overview')) return mkResp(clone(world.overview));
  return mkResp({ ok: true });
}
windowStub.localStorage = { _m: new Map(), getItem(k) { return this._m.has(k) ? this._m.get(k) : null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } };
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'CustomEvent', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, (url, init) => fetchStub(url, init), { timeout: () => ({}) }, FakeCustomEvent, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, fakeSetInterval, fakeClearInterval);
if (!windowStub.__factory) { console.error('❌ 没捕获到 ModuleLoader factory'); process.exit(1); }
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const pages = moduleExports.__pages ?? {};
const T = moduleExports.__test ?? {};

function resetWorld() {
  world.config = freshConfig(); world.overview = freshOverview(); world.about = freshAbout(); world.release = clone(DEV);
  world.releaseFail = null; world.aboutFail = null; world.releasePost = null; world.releasePosts = []; world.releaseGetCalls = 0; world.aboutCalls = 0; world.requests = [];
  windowStub.localStorage._m.clear(); activeIntervals.clear();
}
const settle = async () => { for (let k = 0; k < 8; k += 1) { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); } };
async function refreshTree() { await settle(); let tree = await rt.render(h(pages.Shell)); await settle(); tree = await rt.render(h(pages.Shell)); await settle(); return tree; }
async function mountAbout() {
  rt.reset();
  let tree = await rt.render(h(pages.Shell));
  tree = await refreshTree();
  const nav = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'qbw-nav-btn') && norm(textOf(n)).includes('更新与关于'))[0];
  if (!nav) throw new Error('找不到导航「更新与关于」');
  await nav.props.onClick(); await settle();
  tree = await refreshTree();
  return tree;
}
const aboutRoot = (tree) => byAttr(tree, 'data-about-page', '1')[0] || null;
const card = (tree, id) => findAll(tree, (n) => n.props && n.props['data-about-card'] === id)[0] || null;
const actionBtn = (tree, action) => findAll(tree, (n) => n.type === 'button' && n.props && n.props['data-about-action'] === action)[0] || null;
const collapseEl = (tree, id) => findAll(tree, (n) => n.props && n.props['data-collapse-id'] === id)[0] || null;
const collapseToggle = (tree, id) => { const el = collapseEl(tree, id); return el ? within(el, findAll(el, (n) => n.type === 'button' && hasClass(n, 'qbw-collapse-toggle')))[0] : null; };
const msgNodes = (tree) => byAttr(tree, 'data-msg-id');
const msgByLevel = (tree, level) => msgNodes(tree).filter((n) => n.props['data-msg-level'] === level);
const setRelease = (fixture) => { world.release = clone(fixture); };
const resetThemeBridge = () => T.setConsoleThemeBridge({
  available: false, getSnapshot: () => ({ available: false, preference: 'system', resolved: 'light' }),
  subscribe: () => () => {}, setTheme: () => {},
});
resetThemeBridge();

// ═══════════════════════════════════════════════════════════════════════════════
// 3. 离线真实 lib/client.js：结构 / 状态机 / 主题 / 更新记录 / 高级参数
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 2. 真实 lib/client.js 离线渲染与交互');
{
  resetWorld(); setRelease(DEV);
  let tree = await mountAbout();
  let root = aboutRoot(tree);
  ok(Boolean(root) && hasClass(root, 'qbw-about-page'), 'Shell 导航到「更新与关于」渲染新 About 页根节点');
  const grid = findAll(root, (n) => hasClass(n, 'qbw-about-grid'))[0];
  // P78-S6：主区三张卡 —— 左「版本与更新」跨两行，「项目与许可」+「社区」叠在右栏（成员仍是网格直接子卡）。
  ok(Boolean(grid) && (grid.children || []).filter((n) => n && n.props && n.props['data-about-card']).length === 3, '主区 .qbw-about-grid 恰有三个直接信息卡');
  const up = card(root, 'update'); const project = card(root, 'project'); const community = card(root, 'community');
  ok(Boolean(up) && Boolean(project) && Boolean(community) && [up, project, community].every((c) => hasClass(c, 'qbw-about-card')), '「版本与更新」「项目与许可」「社区」同一 .qbw-about-card 骨架');
  const cardTitles = findAll(root, (n) => hasClass(n, 'qbw-about-card-title'));
  ok(cardTitles.length === 3 && cardTitles.every((n) => n.type === 'h3') && norm(textOf(cardTitles[0])) === '版本与更新' && norm(textOf(cardTitles[1])) === '项目与许可' && norm(textOf(cardTitles[2])) === '社区', '三张卡标题同为 h3、层级一致、顺序正确');
  const heads = findAll(root, (n) => hasClass(n, 'qbw-about-card-head'));
  ok(heads.length === 3 && heads.every((n) => hasClass(n, 'qbw-about-card-head')) && findAll(root, (n) => hasClass(n, 'qbw-about-card-body')).length === 3, '三张卡共用同一套卡头/卡身结构');
  const foldEls = findAll(root, (n) => hasClass(n, 'qbw-about-fold'));
  const foldIds = foldEls.map((n) => n.props['data-collapse-id']);
  ok(foldEls.length === 4 && foldIds.join(',') === 'about-appearance,about-changelog,about-params,about-acknowledgements', '下方四个统一折叠卡：外观配色 / 更新记录 / 高级参数 / 致谢与需自备');
  ok(foldEls.every((n) => hasClass(n, 'qbw-collapsible') && n.props['data-collapsed'] === 'true' && n.props['data-collapse-version'] === '3'), '四个折叠卡同一 CollapsibleCard v3 键、默认收起');
  ok(!findAll(root, (n) => hasClass(n, 'qbw-card') && n !== root).some((n) => hasClass(n, 'qbw-status-card') || hasClass(n, 'qbw-appearance') || hasClass(n, 'qbw-params-fold')), '关于页不再混用旧 StatusCard/独立外观卡/旧参数卡');
  const allText = norm(textOf(root));
  for (const old of ['组件明细', '自动检查更新', '手动安装 zip', '更新遇到问题？', '首次更新（先备份）', '备份并覆盖', '安装更新']) ok(!allText.includes(old), `旧组件/假功能文案已移除：${old}`);
  ok(!world.requests.some((r) => /\/api\/updates(\?|$)/.test(r.url)), '页面不再请求旧 /api/updates');
  const upText = norm(textOf(up)); const projText = norm(textOf(project));
  ok(upText.includes('版本与更新') && projText.includes('项目与许可'), '两栏标题可见');
  ok(projText.includes('sim-agi 角色运行框架与外部能力适配层') && projText.includes('外部模型') && projText.includes('需自备') && projText.includes('Apache-2.0') && projText.includes('The GENZAI Project Authors'), '右栏写明定位、外部能力需自备、Apache-2.0 与署名');
  ok(projText.includes('安装与更新指南') && projText.includes('致谢与需自备') && projText.includes('许可证与第三方边界'), '右栏三个入口按钮齐备');
  ok(projText.includes('ACKNOWLEDGEMENTS') && projText.includes('THIRD-PARTY') && byAttr(project, 'data-about-docs', '5').length === 1, '右栏复用 /about docs 展示随包文档（含致谢/第三方）');
  const meta = findAll(project, (n) => n.type === 'details' && n.props['data-about-meta'] === '1')[0];
  ok(Boolean(meta) && !meta.props.open && norm(textOf(meta)).includes('…/plugin') && norm(textOf(meta)).includes('关闭（推荐保持关闭）'), '项目信息（含路径/开发调试放行）收纳进默认关闭的折叠 details');
  // P78-S6：右栏社区卡（GitHub + 两个群号 + 两个 B站号 + 已知问题/贡献入口），外链全走新标签 + noopener
  const commText = norm(textOf(community));
  ok(/两个 QQ 群/.test(commText) && commText.includes('680804024') && commText.includes('1108612088') && commText.includes('1425214814') && commText.includes('3494363829111436'), '社区卡显示两个 QQ 群号与两个 B站 UID');
  ok(commText.includes('只限真人') && commText.includes('角色可进'), '社区卡写明两个群的定位（家长群只限真人 / 大本营角色可进）');
  ok(commText.includes('GitHub 仓库') && commText.includes('KNOWN-ISSUES') && commText.includes('CONTRIBUTING') && commText.includes('GOOD-FIRST-ISSUES'), '社区卡带 GitHub 仓库与已知问题/参与贡献/新手入口');
  ok(commText.includes('不放邮箱') && !/[\w.+-]+@[\w-]+\.(?:com|cn|net|org)/i.test(commText), '社区卡写明不放个人 QQ/邮箱，不出现邮箱地址');
  const commLinks = findAll(community, (n) => n.type === 'a');
  ok(commLinks.length === 4 && commLinks.every((a) => a.props.target === '_blank' && /noopener/.test(String(a.props.rel)) && /^https:\/\/github\.com\/genzai-project\/dsh-genzai-sim-agi/.test(String(a.props.href))), '社区卡四条外链都指向官方仓库，target=_blank 且 rel 含 noopener', `${commLinks.map((a) => a.props.href).join(' | ')}`);
  ok(commLinks.some((a) => /\/blob\/main\/docs\/KNOWN-ISSUES\.md$/.test(String(a.props.href))) && commLinks.some((a) => /\/blob\/main\/CONTRIBUTING\.md$/.test(String(a.props.href))) && commLinks.some((a) => /\/blob\/main\/docs\/GOOD-FIRST-ISSUES\.md$/.test(String(a.props.href))), '社区卡文档链接落到仓库里的真实文件路径');
  ok(!world.requests.some((r) => r.method === 'POST' && r.url.includes('/release-update')), 'dev-workspace 初次加载零 POST（不自动执行写目标动作）');
  ok(up.props['data-about-card'] === 'update' && upText.includes('v1.31.0') && upText.includes('开发工作区，不自动更新') && upText.includes('git pull') && !upText.includes('已是最新'), '开发工作区显示「开发工作区，不自动更新」、当前版本与 git 下一步，绝不显示已是最新');
  const devActions = findAll(up, (n) => n.type === 'button' && n.props['data-about-action'] !== 'refresh');
  ok(devActions.length === 0 && actionBtn(up, 'refresh') && actionBtn(up, 'refresh').props.disabled === false, '开发工作区仅保留只读「刷新状态」，无检查/下载/取消/回滚动作');
  const devButtons = findAll(root, (n) => n.type === 'button');
  ok(devButtons.length > 10 && devButtons.every((n) => typeof n.props.onClick === 'function'), '关于页全部原生按钮都有真实 handler（无死按钮）');
  // 刷新状态只读 GET
  const beforeGet = world.releaseGetCalls;
  actionBtn(up, 'refresh').props.onClick(); tree = await refreshTree(); root = aboutRoot(tree);
  ok(world.releaseGetCalls > beforeGet && world.releasePosts.length === 0, '「刷新状态」只重新 GET /release-update，不产生 POST');

  // 安装/更新指南（卡内展开，不是死按钮）
  const guideBtn = findAll(aboutRoot(tree), (n) => n.type === 'button' && n.props['data-about-link'] === 'guide')[0];
  guideBtn.props.onClick(); tree = await refreshTree();
  const guide = byAttr(aboutRoot(tree), 'data-about-guide', '1')[0];
  ok(Boolean(guide) && /完全退出 DSH/.test(textOf(guide)) && /git pull/.test(textOf(guide)) && /发行包与安装器/.test(textOf(guide)), '「安装与更新指南」展开：发行版/开发工作区/手动安装三条路线');
  // 致谢/许可入口：打开底部同一张折叠卡
  const ackBtn = findAll(aboutRoot(tree), (n) => n.type === 'button' && n.props['data-about-link'] === 'acknowledgements')[0];
  ackBtn.props.onClick(); tree = await refreshTree();
  let ackCard = collapseEl(aboutRoot(tree), 'about-acknowledgements');
  ok(ackCard && ackCard.props['data-collapsed'] === 'false', '「致谢与需自备」入口打开底部对应折叠卡');
  // P77-FIX2：素材公开边界已由主人拍板（公开包与公开仓库都不带 assets/**）；决策编号归 docs/DECISIONS.md，界面不写死 D-06。
  ok(/Apache-2.0 仅覆盖本项目有权许可的部分/.test(textOf(ackCard)) && /SnowLuma/.test(textOf(ackCard)) && /本次未能从上游核实/.test(textOf(ackCard)) && /素材公开边界决策/.test(textOf(ackCard)) && /公开仓库/.test(textOf(ackCard)), '致谢卡写清 Apache 边界、SnowLuma 未核实口径、素材公开边界（含公开仓库）');
  ok(/tiny-pinyin/.test(textOf(ackCard)) && /wechatauto-replica/.test(textOf(ackCard)) && /dsh-video-storyboard/.test(textOf(ackCard)) && /Qwen4/.test(textOf(ackCard)) && /星汐鲸/.test(textOf(ackCard)), '致谢卡摘要覆盖随包第三方/参考项目/需自备/原创 LOGO');
  const ackToggle = collapseToggle(aboutRoot(tree), 'about-acknowledgements'); ackToggle.props.onClick(); tree = await refreshTree();
  const licBtn = findAll(aboutRoot(tree), (n) => n.type === 'button' && n.props['data-about-link'] === 'license')[0];
  licBtn.props.onClick(); tree = await refreshTree();
  ok(collapseEl(aboutRoot(tree), 'about-acknowledgements').props['data-collapsed'] === 'false' && /许可与第三方边界/.test(textOf(collapseEl(aboutRoot(tree), 'about-acknowledgements'))), '「许可证与第三方边界」入口重新展开同一张卡，展示边界小节');

  // 主题卡：默认 fallback 中性；DSH 服务真读写 + 订阅更新
  let appearance = collapseEl(aboutRoot(tree), 'about-appearance');
  ok(/未连接 DSH 主题服务/.test(textOf(appearance)) && /当前 DSH 未提供主题服务/.test(textOf(appearance)) && findAll(appearance, (n) => n.type === 'button' && n.props.disabled === true).length === 3, '主题服务缺失：中性说明、三个选项禁用（不抛错）');
  let themeSnap = { preference: 'system', resolved: 'dark' }; let themeSub = null; const themeSet = []; let themeOff = 0;
  T.setConsoleThemeBridge({
    available: true,
    getSnapshot: () => ({ available: true, ...themeSnap }),
    subscribe: (fn) => { themeSub = fn; return () => { themeOff += 1; themeSub = null; }; },
    setTheme: (id) => { themeSet.push(id); themeSnap = { preference: id, resolved: id === 'system' ? 'dark' : id }; try { themeSub?.(); } catch {} },
  });
  resetWorld(); setRelease(DEV);
  tree = await mountAbout(); root = aboutRoot(tree);
  appearance = collapseEl(root, 'about-appearance');
  ok(/当前：跟随系统（深色）/.test(textOf(appearance)) && findAll(appearance, (n) => n.type === 'button' && n.props.disabled === true).length === 0, 'DSH 主题桥可用：读到 preference=system / resolved=dark 并启用选项');
  const darkBtn = findAll(appearance, (n) => n.type === 'button' && n.props['data-theme-choice'] === 'dark')[0];
  darkBtn.props.onClick(); tree = await refreshTree(); root = aboutRoot(tree);
  appearance = collapseEl(root, 'about-appearance');
  ok(themeSet.join(',') === 'dark' && /当前：深色/.test(textOf(appearance)) && findAll(appearance, (n) => n.type === 'button' && n.props['data-theme-choice'] === 'dark')[0].props['aria-pressed'] === 'true', '点「深色」真调用 theme.setTheme("dark")，订阅回调后界面更新为当前深色');
  rt.reset();
  ok(themeOff >= 1, '主题订阅在组件卸载时调用退订清理');
  resetThemeBridge();

  // 状态矩阵
  const mountState = async (fixture) => { resetWorld(); setRelease(fixture); const t = await mountAbout(); return { tree: t, root: aboutRoot(t), up: card(t, 'update'), text: norm(textOf(card(t, 'update'))) }; };
  // idle + check -> available / up-to-date
  {
    let s = await mountState(DIST());
    ok(s.text.includes('尚未检查更新') && s.up.props['data-about-card'] === 'update', 'idle：尚未检查更新');
    ok(actionBtn(s.up, 'check') && actionBtn(s.up, 'check').props.disabled === false && !actionBtn(s.up, 'download') && !actionBtn(s.up, 'rollback'), 'idle：检查可用，下载/回滚不出现');
    world.releasePost = () => DIST({ state: 'available', code: 'UPDATE_AVAILABLE', hint: '有新版 v1.32.0 可下载（当前 v1.31.0）', available: AVAILABLE });
    actionBtn(s.up, 'check').props.onClick(); await settle(); s.tree = await refreshTree(); s.root = aboutRoot(s.tree); s.up = card(s.root, 'update'); s.text = norm(textOf(s.up));
    ok(world.releasePosts.length === 1 && JSON.stringify(world.releasePosts[0]) === JSON.stringify({ action: 'check' }), '点「检查更新」POST /release-update {action:"check"}');
    ok(s.up.props['data-update-state'] === undefined && byAttr(s.root, 'data-update-state', 'available').length === 1 && s.text.includes('发现新版本 v1.32.0'), '检查后状态更新为 available 并显示新版本');
    ok(msgByLevel(s.tree, 'ok').some((n) => /发现新版本 v1\.32\.0/.test(textOf(n))), '检查成功 notify 走 S3 消息台（ok 级）');
  }
  {
    let s = await mountState(DIST({ state: 'up-to-date', code: 'UPDATE_UP_TO_DATE', hint: '' }));
    ok(s.text.includes('已是最新正式版') && !s.text.includes('发现新版本'), 'up-to-date：只有此状态显示「已是最新正式版」');
    ok(actionBtn(s.up, 'check') && !actionBtn(s.up, 'download'), 'up-to-date：保留检查按钮、无下载');
  }
  // unconfigured
  {
    let s = await mountState(DIST({ state: 'unconfigured', code: 'UPDATE_UNCONFIGURED', hint: '尚未配置官方发布源：当前无法检查更新，不代表已是最新', install: { kind: 'distribution', evidence: 'install-record', currentVersion: '1.31.0' }, source: { configured: false, valid: true, type: 'none' }, canCheck: true, canUpdate: false }));
    ok(s.text.includes('未配置发布源') && s.text.includes('不代表已是最新') && !s.text.includes('已是最新正式版') && !s.text.includes('发现新版本'), 'unconfigured：如实显示无法检查/不代表已是最新，无下载按钮');
    ok(!actionBtn(s.up, 'check') && !actionBtn(s.up, 'download') && !actionBtn(s.up, 'rollback') && actionBtn(s.up, 'refresh'), 'unconfigured：检查/下载/回滚不出现，仅刷新状态');
    ok(!findAll(s.root, (n) => n.type === 'button' && norm(textOf(n)) === '下载更新').length, 'unconfigured：无「下载更新」可点假按钮');
  }
  // blocked
  {
    let s = await mountState(DIST({ state: 'blocked', code: 'UPDATE_INSTALL_UNKNOWN', hint: '未检测到安装记录：不自动更新；请使用正式安装器或手动导入发行包', install: { kind: 'unknown', evidence: 'none', currentVersion: '1.31.0' }, canCheck: true, canUpdate: false }));
    ok(s.text.includes('当前安装不自动更新') && s.text.includes('正式安装器') && s.text.includes('UPDATE_INSTALL_UNKNOWN') && !s.text.includes('已是最新') && !actionBtn(s.up, 'download'), 'blocked：未检测到安装记录时不自动更新并给正式安装器下一步');
  }
  // available + download -> staged
  {
    let s = await mountState(DIST({ state: 'available', code: 'UPDATE_AVAILABLE', available: AVAILABLE }));
    ok(s.text.includes('发现新版本 v1.32.0') && s.text.includes('更新与关于页重排') && s.text.includes('17.3 MB') && s.text.includes(SHA), 'available：显示版本/说明/大小/完整 SHA-256 校验值');
    ok(byAttr(s.up, 'data-update-sha', '1').length === 1 && byAttr(s.up, 'data-update-size', '1').length === 1, 'available：大小/校验值有可测定位');
    const dl = actionBtn(s.up, 'download');
    ok(dl && dl.props.disabled === false && btnText(dl).includes('下载更新') && actionBtn(s.up, 'check') && actionBtn(s.up, 'refresh') && !actionBtn(s.up, 'rollback'), 'available：下载为主操作可用；重新检查/刷新可用；无回滚');
    world.releasePost = () => DIST({ state: 'staged', code: 'UPDATE_PENDING_RESTART', hint: '新版本已下载、校验并暂存；完全退出 DSH 后由独立进程应用', pending: { txn: 'rel-a', operation: 'update', from: '1.31.0', to: '1.32.0', stagedAt: ISO, needRestart: true }, progress: { phase: 'staged', received: 18089870, total: 18089870, percent: 100 } });
    dl.props.onClick(); await settle(); s.tree = await refreshTree(); s.root = aboutRoot(s.tree); s.up = card(s.root, 'update'); s.text = norm(textOf(s.up));
    ok(world.releasePosts.length === 1 && JSON.stringify(world.releasePosts[0]) === JSON.stringify({ action: 'download' }), '点「下载更新」POST /release-update {action:"download"}（不用旧 /updates）');
    ok(byAttr(s.root, 'data-update-state', 'staged').length === 1 && s.text.includes('待完全退出 DSH 后生效') && s.text.includes('当前运行的仍是 v1.31.0') && !s.text.includes('更新已应用'), '下载返回 staged：提示待完全退出 DSH 后生效，不谎称已生效');
    ok(btnText(actionBtn(s.up, 'cancel')).includes('取消待应用更新') && !actionBtn(s.up, 'download') && !actionBtn(s.up, 'check'), 'staged：只给取消待应用更新，不再给下载/检查');
    ok(msgByLevel(s.tree, 'ok').some((n) => /更新已下载并校验：完全退出 DSH 后生效/.test(textOf(n))), '下载校验暂存成功 notify 走消息台（ok）');
    // staged cancel -> confirm -> POST cancel
    actionBtn(s.up, 'cancel').props.onClick(); await settle(); s.tree = await refreshTree();
    ok(byAttr(s.tree, 'data-confirm-modal').length === 1 && byAttr(s.tree, 'data-confirm-modal')[0].props['data-confirm-danger'] === 'true' && world.releasePosts.length === 1, '取消待应用先弹居中危险确认，未确认不发请求');
    byAttr(s.tree, 'data-confirm-cancel')[0].props.onClick(); await settle(); s.tree = await refreshTree();
    ok(byAttr(s.tree, 'data-confirm-modal').length === 0 && world.releasePosts.length === 1, '确认框点取消：不取消、不发 POST');
    s.up = card(aboutRoot(s.tree), 'update'); actionBtn(s.up, 'cancel').props.onClick(); await settle(); s.tree = await refreshTree();
    world.releasePost = () => DIST({ state: 'idle', code: 'UPDATE_CANCELLED', hint: '待应用的更新已取消；暂存已清理，当前安装不变' });
    byAttr(s.tree, 'data-confirm-ok')[0].props.onClick(); await settle(); s.tree = await refreshTree();
    ok(world.releasePosts.length === 2 && JSON.stringify(world.releasePosts[1]) === JSON.stringify({ action: 'cancel' }), '确认取消待应用 POST /release-update {action:"cancel"}');
    ok(byAttr(aboutRoot(s.tree), 'data-update-state', 'idle').length === 1, '取消后引擎返回 idle/UPDATE_CANCELLED，界面回到未检查');
  }
  // downloading: progress + polling + cancel
  {
    let s = await mountState(DIST({ state: 'downloading', code: 'UPDATE_DOWNLOADING', hint: '正在下载更新包…', canCheck: false, canUpdate: true, progress: { phase: 'downloading', received: 4500000, total: 18089870, percent: 25 } }));
    ok(s.text.includes('正在下载更新…') && s.text.includes('25%') && s.text.includes('17.3 MB'), 'downloading：显示状态/进度百分比/已接收与总量');
    const bar = findAll(s.up, (n) => n.props && n.props.role === 'progressbar')[0];
    ok(Boolean(bar) && bar.props['aria-valuenow'] === '25' && findAll(bar, (n) => hasClass(n, 'qbw-about-progress-fill'))[0].props.style.width === '25%', 'downloading：progressbar aria-valuenow=25 且进度条宽度 25%');
    ok(btnText(actionBtn(s.up, 'cancel')).includes('取消下载') && actionBtn(s.up, 'cancel').props.disabled === false && !actionBtn(s.up, 'download') && !actionBtn(s.up, 'check'), 'downloading：取消下载可用，下载/检查不给');
    const pollTimers = [...activeIntervals.entries()].filter(([, t]) => t.ms === 900);
    ok(pollTimers.length === 1, 'downloading：存在 900ms 状态轮询定时器');
    const beforeGet = world.releaseGetCalls;
    world.release = DIST({ state: 'downloading', code: 'UPDATE_DOWNLOADING', hint: '正在下载更新包…', canCheck: false, canUpdate: true, progress: { phase: 'downloading', received: 13500000, total: 18089870, percent: 75 } });
    pollTimers[0][1].fn(); await settle(); s.tree = await refreshTree(); s.up = card(aboutRoot(s.tree), 'update'); s.text = norm(textOf(s.up));
    ok(world.releaseGetCalls > beforeGet && s.text.includes('75%'), '轮询 GET /release-update 后进度更新到 75%');
    rt.reset();
    ok([...activeIntervals.values()].filter((t) => t.ms === 900).length === 0, '卸载 About 后 900ms 轮询定时器被清理（active 0）');
    // cancel during downloading
    s = await mountState(DIST({ state: 'downloading', code: 'UPDATE_DOWNLOADING', hint: '正在下载更新包…', canCheck: false, canUpdate: true, progress: { phase: 'downloading', received: 4500000, total: 18089870, percent: 25 } }));
    actionBtn(s.up, 'cancel').props.onClick(); await settle(); s.tree = await refreshTree();
    ok(byAttr(s.tree, 'data-confirm-modal').length === 1, 'downloading 点取消先弹确认');
    byAttr(s.tree, 'data-confirm-ok')[0].props.onClick(); await settle(); s.tree = await refreshTree();
    ok(world.releasePosts.length === 1 && world.releasePosts[0].action === 'cancel', '下载中确认取消后 POST {action:"cancel"}');
  }
  // verifying
  {
    let s = await mountState(DIST({ state: 'verifying', code: 'UPDATE_VERIFYING', hint: '正在校验大小/SHA-256/包内文件…', canCheck: false, canUpdate: true, progress: { phase: 'verifying', received: 18089870, total: 18089870, percent: 100 } }));
    ok(s.text.includes('正在校验更新包…') && btnText(actionBtn(s.up, 'cancel')).includes('取消校验') && !actionBtn(s.up, 'download'), 'verifying：显示校验状态，可取消校验，无下载按钮');
    ok([...activeIntervals.values()].some((t) => t.ms === 900), 'verifying：过渡态继续轮询');
  }
  // staged rollback
  {
    let s = await mountState(DIST({ state: 'staged', code: 'UPDATE_ROLLBACK_PENDING_RESTART', hint: '旧版本备份已就绪，完全退出 DSH 后自动回退', pending: { txn: 'rel-r', operation: 'rollback', from: '1.32.0', to: '1.31.0', sourceTxn: 'rel-a', stagedAt: ISO, needRestart: true } }));
    ok(s.text.includes('回滚已就绪，待完全退出 DSH 后生效') && s.text.includes('恢复 v1.31.0') && !actionBtn(s.up, 'cancel') && !actionBtn(s.up, 'download') && !actionBtn(s.up, 'rollback'), 'staged(rollback)：提示待退出生效；不提供无效的取消/回滚按钮');
  }
  // applied + rollback flow
  {
    let s = await mountState(DIST({ state: 'applied', code: 'UPDATE_APPLIED', hint: '已更新并验证；建议完全重启 DSH 使新版本生效', currentVersion: '1.32.0', install: { kind: 'distribution', evidence: 'install-record', currentVersion: '1.32.0', recordedVersion: '1.32.0', installedAt: ISO }, rollbackAvailable: true, rollbackTarget: 'rel-a', lastResult: { txn: 'rel-a', kind: 'update', status: 'applied', from: '1.31.0', to: '1.32.0', version: '1.32.0', code: 'UPDATE_APPLIED', verified: true, backupId: 'rel-a', at: ISO } }));
    ok(s.text.includes('更新已应用') && s.text.includes('请完全重启 DSH') && s.text.includes('v1.31.0 → v1.32.0') && s.text.includes('备份 rel-a') && s.text.includes('已应用'), 'applied：显示已应用/上次结果/下一步完全重启 DSH/备份编号');
    const rb = actionBtn(s.up, 'rollback');
    ok(rb && btnText(rb).includes('回滚到上一版本') && rb.props.disabled === false && actionBtn(s.up, 'check'), 'applied：可回滚按钮真实启用，检查按钮保留');
    rb.props.onClick(); await settle(); s.tree = await refreshTree();
    ok(byAttr(s.tree, 'data-confirm-modal').length === 1 && world.releasePosts.length === 0, '点回滚先弹确认，未确认零 POST');
    byAttr(s.tree, 'data-confirm-cancel')[0].props.onClick(); await settle(); s.tree = await refreshTree();
    ok(byAttr(s.tree, 'data-confirm-modal').length === 0 && world.releasePosts.length === 0, '回滚确认取消：不发请求');
    s.up = card(aboutRoot(s.tree), 'update'); actionBtn(s.up, 'rollback').props.onClick(); await settle(); s.tree = await refreshTree();
    byAttr(s.tree, 'data-confirm-ok')[0].props.onClick(); await settle(); s.tree = await refreshTree();
    ok(world.releasePosts.length === 1 && JSON.stringify(world.releasePosts[0]) === JSON.stringify({ action: 'rollback', txn: 'rel-a' }), '确认回滚 POST /release-update {action:"rollback", txn:"rel-a"}');
    // handler default returns current world.release which is still applied; explicitly set rollback queued
    // (world.release unchanged by default echo; UI stays applied, so test staged-rollback result separately next)
  }
  // rolled-back
  {
    let s = await mountState(DIST({ state: 'rolled-back', code: 'apply.target-busy-or-denied', error: '文件被占用，替换失败', hint: '已自动从备份恢复原版本；当前仍是 v1.31.0，可重新检查更新后再试', currentVersion: '1.31.0', lastResult: { txn: 'rel-a', kind: 'update', status: 'rolled-back', from: '1.31.0', to: '1.32.0', version: '1.31.0', code: 'apply.target-busy-or-denied', error: '文件被占用，替换失败', hint: '已自动从备份恢复原版本', backupId: 'rel-a', verified: false, restored: true, at: ISO } }));
    ok(s.text.includes('更新未完成，已回滚到原版本') && s.text.includes('apply.target-busy-or-denied') && s.text.includes('文件被占用') && s.text.includes('当前仍是 v1.31.0') && !s.text.includes('已是最新') && !s.text.includes('待完全退出 DSH 后生效'), 'rolled-back：显示回滚原因/下一步原版本可重试，不显示已是最新或待重启');
    ok(btnText(actionBtn(s.up, 'check')).includes('重试检查') && !actionBtn(s.up, 'download'), 'rolled-back：提供重试检查，无下载假按钮');
  }
  // rollback-failed
  {
    let s = await mountState(DIST({ state: 'rollback-failed', code: 'UPDATE_ROLLBACK_FAILED', error: '自动回滚未完成（文件被占用）', hint: '备份 rel-1 已保留；请完全退出 DSH 后手动恢复，或重试回滚', rollbackAvailable: true, rollbackTarget: 'rel-1', lastResult: { txn: 'rel-1', kind: 'rollback', status: 'rollback-failed', from: '1.31.0', to: '1.32.0', code: 'UPDATE_ROLLBACK_FAILED', error: '自动回滚未完成（文件被占用）', hint: '备份 rel-1 已保留', backupId: 'rel-1', at: ISO } }));
    ok(s.text.includes('回滚未完成，备份已保留') && s.text.includes('UPDATE_ROLLBACK_FAILED') && s.text.includes('自动回滚未完成') && s.text.includes('备份 rel-1 已保留') && s.text.includes('回滚失败'), 'rollback-failed：保留失败原因/下一步/备份编号/上次结果徽标');
    const rb = actionBtn(s.up, 'rollback');
    ok(rb && btnText(rb).includes('重试回滚') && rb.props.disabled === false, 'rollback-failed：提供「重试回滚」真实启用');
    world.releasePost = () => DIST({ state: 'staged', code: 'UPDATE_ROLLBACK_PENDING_RESTART', hint: '旧版本备份已就绪，完全退出 DSH 后自动回退', pending: { txn: 'rel-2', operation: 'rollback', from: '1.32.0', to: '1.31.0', stagedAt: ISO, needRestart: true } });
    rb.props.onClick(); await settle(); s.tree = await refreshTree(); byAttr(s.tree, 'data-confirm-ok')[0].props.onClick(); await settle(); s.tree = await refreshTree();
    ok(world.releasePosts.length === 1 && JSON.stringify(world.releasePosts[0]) === JSON.stringify({ action: 'rollback', txn: 'rel-1' }), '重试回滚确认后 POST {action:"rollback", txn:"rel-1"}');
    ok(byAttr(aboutRoot(s.tree), 'data-update-state', 'staged').length === 1 && norm(textOf(card(aboutRoot(s.tree), 'update'))).includes('回滚已就绪，待完全退出 DSH 后生效'), '重试回滚后显示待退出生效，不提前宣称已回滚');
  }
  // error / failed-verify / checking / applying
  {
    let s = await mountState(DIST({ state: 'error', code: 'UPDATE_NETWORK', error: '下载中断（网络断开/服务不可用）', hint: '检查网络后重试；暂存已丢弃，当前安装不变', canCheck: true }));
    ok(s.text.includes('发布源暂时不可达') && s.text.includes('UPDATE_NETWORK') && s.text.includes('下载中断') && s.text.includes('检查网络后重试') && !s.text.includes('已是最新') && btnText(actionBtn(s.up, 'check')).includes('重试检查'), '网络错误：说「发布源暂时不可达」+ code/error/hint + 重试检查，不伪装最新、不写成更新失败');
    // P78-S6：仓库/Release 还没建时是「没有正式 Release」，不是故障，更不能写「已是最新」
    s = await mountState(DIST({ state: 'error', code: 'UPDATE_NO_STABLE_RELEASE', error: '发布源里还没有正式 Release', hint: '等首个正式版发布后再检查；当前安装不变', canCheck: true }));
    ok(s.text.includes('还没有正式 Release') && s.text.includes('UPDATE_NO_STABLE_RELEASE') && !s.text.includes('已是最新') && !s.text.includes('更新失败'), '尚无正式 Release：如实显示「还没有正式 Release」，既不写已是最新也不当成更新失败');
    s = await mountState(DIST({ state: 'error', code: 'UPDATE_MANIFEST_MISSING', error: '发布清单不存在（404）', hint: '等首个正式版发布后再检查；当前安装不变', canCheck: true }));
    ok(s.text.includes('还没有正式 Release') && s.text.includes('UPDATE_MANIFEST_MISSING') && !s.text.includes('已是最新'), '发布清单缺失（404）：同样按「还没有正式 Release」显示');
    s = await mountState(DIST({ state: 'error', code: 'UPDATE_MANIFEST_UNREACHABLE', error: '连不上 GitHub 发布源', hint: '检查网络或代理后重试；当前安装不变', canCheck: true }));
    ok(s.text.includes('发布源暂时不可达') && s.text.includes('UPDATE_MANIFEST_UNREACHABLE') && !s.text.includes('已是最新正式版'), '发布清单不可达：说「发布源暂时不可达」，不写「已是最新正式版」');
    s = await mountState(DIST({ state: 'failed-verify', code: 'UPDATE_SHA256_MISMATCH', error: 'SHA-256 不一致', hint: '已丢弃暂存，当前安装不变；重新下载', canCheck: true }));
    ok(s.text.includes('更新包校验失败，当前安装未改变') && s.text.includes('UPDATE_SHA256_MISMATCH') && s.text.includes('SHA-256 不一致') && s.text.includes('已丢弃暂存') && !s.text.includes('待完全退出 DSH 后生效') && btnText(actionBtn(s.up, 'check')).includes('重试检查'), 'failed-verify：校验失败原因/下一步在卡内，不显示暂存生效');
    s = await mountState(DIST({ state: 'checking', code: 'UPDATE_CHECKING', hint: '正在读取官方发布清单…', canCheck: false }));
    ok(s.text.includes('正在检查更新…') && actionBtn(s.up, 'check') && actionBtn(s.up, 'check').props.disabled === true, 'checking：检查中按钮禁用');
    s = await mountState(DIST({ state: 'applying', code: 'UPDATE_APPLYING', hint: '独立更新进程正在处理；请勿强制关机', canCheck: false }));
    ok(s.text.includes('正在应用更新…') && s.text.includes('请勿强制关机') && !actionBtn(s.up, 'download') && !actionBtn(s.up, 'cancel') && !actionBtn(s.up, 'check'), 'applying：只提示勿强制关机，不给取消/下载/检查');
  }
  // POST 错误：HTTP 200 但 ok=true + failed-verify 不可当成功
  {
    resetWorld(); setRelease(DIST({ state: 'available', code: 'UPDATE_AVAILABLE', available: AVAILABLE }));
    let t = await mountAbout(); let u = card(aboutRoot(t), 'update');
    world.releasePost = () => ({ __updateWorld: false, ok: true, state: 'failed-verify', code: 'UPDATE_SHA256_MISMATCH', error: '下载内容 SHA-256 与清单不一致', hint: '暂存已清理；请重新检查更新', install: { kind: 'distribution', currentVersion: '1.31.0' }, currentVersion: '1.31.0', source: { configured: true, valid: true, type: 'manifest-url' }, canCheck: true, canUpdate: true, available: null, progress: null, pending: null, lastResult: null, rollbackAvailable: false });
    actionBtn(u, 'download').props.onClick(); await settle(); t = await refreshTree(); u = card(aboutRoot(t), 'update'); let txt = norm(textOf(u));
    ok(txt.includes('更新包校验失败，当前安装未改变') && txt.includes('UPDATE_SHA256_MISMATCH') && txt.includes('下载内容 SHA-256 与清单不一致') && txt.includes('暂存已清理') && !txt.includes('更新已下载并校验'), 'POST 200 + ok:true 但 state=failed-verify：按 state/code 显示失败，不误报成功');
    ok(byAttr(aboutRoot(t), 'data-update-body', 'failed-verify').length === 1 && /UPDATE_SHA256_MISMATCH/.test(textOf(u)) && /下载内容 SHA-256 与清单不一致/.test(textOf(u)) && /暂存已清理/.test(textOf(u)), '动作返回 failed-verify：code/error/hint 留在卡内并写入消息台');
    ok(msgByLevel(t, 'error').some((n) => /更新包校验失败/.test(textOf(n))) && !msgByLevel(t, 'ok').some((n) => /更新已下载并校验/.test(textOf(n))), '失败进 S3 消息台 error 级且无成功消息');
  }
  // POST 409（api 抛错，e.data 是完整状态）→ 卡内错误 + 状态更新
  {
    resetWorld(); setRelease(DIST({ state: 'available', code: 'UPDATE_AVAILABLE', available: AVAILABLE }));
    let t = await mountAbout(); let u = card(aboutRoot(t), 'update');
    world.releasePost = () => ({ __status: 409, __updateWorld: false, body: DEV });
    actionBtn(u, 'download').props.onClick(); await settle(); t = await refreshTree(); u = card(aboutRoot(t), 'update'); const txt = norm(textOf(u));
    ok(byAttr(aboutRoot(t), 'data-update-state', 'dev-workspace').length === 1 && txt.includes('UPDATE_DEV_WORKSPACE') && txt.includes('开发工作区不自动更新') && txt.includes('git pull'), 'POST 409 UPDATE_DEV_WORKSPACE：抛错 data 仍更新卡状态为开发工作区');
    const errBox = byAttr(aboutRoot(t), 'data-update-error', '1')[0];
    ok(Boolean(errBox) && /UPDATE_DEV_WORKSPACE/.test(textOf(errBox)) && /开发工作区不自动更新/.test(textOf(errBox)) && /git pull/.test(textOf(errBox)), 'POST 错误 code/error/hint 进卡内错误区');
    ok(msgByLevel(t, 'error').length >= 1 && msgByLevel(t, 'error').some((n) => /git pull/.test(textOf(n))), 'POST 错误同时进 S3 消息台（含下一步 hint）');
  }
  // GET 不可用 / /about 失败：卡内错误可重试，布局不崩
  {
    resetWorld(); world.releaseFail = { status: 503, body: { ok: false, code: 'UPDATE_ENGINE_UNAVAILABLE', error: '发行版更新服务未装配', hint: '重启 DSH 后重试' } };
    let t = await mountAbout(); let u = card(aboutRoot(t), 'update');
    let txt = norm(textOf(u));
    ok(txt.includes('读不到发行版更新服务') && txt.includes('UPDATE_ENGINE_UNAVAILABLE') && txt.includes('发行版更新服务未装配') && txt.includes('重启 DSH 后重试') && !txt.includes('已是最新') && actionBtn(u, 'refresh'), 'GET /release-update 失败：卡内显示 code/error/hint + 刷新状态，绝不显示已是最新');
    world.releaseFail = null; world.release = clone(DEV);
    actionBtn(u, 'refresh').props.onClick(); await settle(); t = await refreshTree(); u = card(aboutRoot(t), 'update');
    ok(byAttr(aboutRoot(t), 'data-update-state', 'dev-workspace').length === 1 && !byAttr(aboutRoot(t), 'data-update-error', '1').length, '点「刷新状态」重试成功：错误清除、显示真实 dev-workspace');
    resetWorld(); world.aboutFail = { status: 500, body: { ok: false, code: 'ABOUT_READ_FAILED', error: '读取项目信息失败（夹具）', hint: '稍后重试读取' } };
    t = await mountAbout(); let p = card(aboutRoot(t), 'project');
    ok(norm(textOf(p)).includes('读取项目信息失败') && byAttr(aboutRoot(t), 'data-about-error', '1').length === 1 && card(aboutRoot(t), 'update') && byAttr(aboutRoot(t), 'data-update-state', 'dev-workspace').length === 1, '/about 失败只进右栏卡内错误，左栏更新状态仍独立可用');
    const retry = findAll(p, (n) => n.type === 'button' && /重试读取/.test(textOf(n)))[0];
    world.aboutFail = null; retry.props.onClick(); await settle(); t = await refreshTree();
    ok(!byAttr(aboutRoot(t), 'data-about-error', '1').length && norm(textOf(card(aboutRoot(t), 'project'))).includes('ACKNOWLEDGEMENTS'), '右栏「重试读取」成功后错误清除并显示随包文档');
  }
  // P78-S6：2.0 公告 —— 顶部常显、可关闭、关闭后记住（localStorage），不是弹窗也不挡聊天
  {
    resetWorld(); setRelease(DEV);
    let t = await mountAbout(); let rootNow = aboutRoot(t);
    let notice = byAttr(rootNow, 'data-about-notice', '2.0')[0];
    const noticeText = notice ? norm(textOf(notice)) : '';
    ok(Boolean(notice) && hasClass(notice, 'qbw-about-notice') && noticeText.includes('2.0 是公开测试') && noticeText.includes('KNOWN-ISSUES') && noticeText.includes('2.1+'), '关于页顶部有可关闭的 2.0 公开测试公告（指向已知问题与 2.1+ 边界）');
    ok(byAttr(rootNow, 'data-confirm-modal').length === 0 && byAttr(rootNow, 'data-about-notice-close', '1').length === 1, '公告是页内窄条（无遮挡弹窗），带一个关闭按钮');
    const noticeLinks = notice ? findAll(notice, (n) => n.type === 'a') : [];
    ok(noticeLinks.length === 2 && noticeLinks.every((a) => a.props.target === '_blank' && /noopener/.test(String(a.props.rel))), '公告里的「已知问题 / 版本与下载」走新标签 + noopener');
    ok(windowStub.localStorage.getItem('genzai.about.notice.2.0') === null, '未关闭时不写 localStorage');
    byAttr(rootNow, 'data-about-notice-close', '1')[0].props.onClick(); await settle(); t = await refreshTree();
    ok(byAttr(aboutRoot(t), 'data-about-notice', '2.0').length === 0, '点「关闭」后公告从页面移除');
    ok(windowStub.localStorage.getItem('genzai.about.notice.2.0') === '1', '关闭后写入 localStorage（刷新/下次打开不再出现）');
    t = await mountAbout();
    ok(byAttr(aboutRoot(t), 'data-about-notice', '2.0').length === 0, '重新挂载关于页：公告保持关闭（记忆生效）');
    resetWorld();
    ok(byAttr(aboutRoot(await mountAbout()), 'data-about-notice', '2.0').length === 1, '清掉浏览器存储后公告重新出现（关掉的只是本次）');
  }
  // 更新记录：时间线、完整 CHANGELOG、条数与空态
  {
    resetWorld(); setRelease(DEV); let t = await mountAbout(); let rootNow = aboutRoot(t);
    collapseToggle(rootNow, 'about-changelog').props.onClick(); t = await refreshTree(); rootNow = aboutRoot(t);
    let logEl = collapseEl(rootNow, 'about-changelog');
    ok(logEl.props['data-collapsed'] === 'false' && norm(textOf(logEl)).includes('v1.31.0') && norm(textOf(logEl)).includes('技能统筹与模型接入') && norm(textOf(logEl)).includes('共 10 条') && norm(textOf(logEl)).includes('只显示最近 8 条'), '更新记录展开：显示时间线条目/总数 10 条/最近 8 条提示');
    const fullBtn = findAll(logEl, (n) => n.type === 'button' && n.props['data-changelog-toggle'] === '1')[0];
    fullBtn.props.onClick(); t = await refreshTree(); rootNow = aboutRoot(t); logEl = collapseEl(rootNow, 'about-changelog');
    ok(byAttr(logEl, 'data-changelog-full', '1').length === 1 && norm(textOf(byAttr(logEl, 'data-changelog-full', '1')[0])).includes('技能统筹与模型接入收口') && findButtonText(logEl, '看时间线'), '点「展开完整更新日志」显示完整 CHANGELOG，可切回时间线');
    findButtonText(logEl, '看时间线').props.onClick(); t = await refreshTree();
    ok(byAttr(collapseEl(aboutRoot(t), 'about-changelog'), 'data-changelog-timeline', '1').length === 1, '点「看时间线」切回时间线');
    resetWorld(); world.about.history = { total: 0, entries: [] }; world.about.changelog = { text: '', totalLines: 0, truncated: false };
    t = await mountAbout(); logEl = collapseEl(aboutRoot(t), 'about-changelog');
    ok(norm(textOf(logEl)).includes('还没有更新记录') && !norm(textOf(logEl)).includes('只显示最近 8 条'), '更新记录空态真实（history 为空显示还没有更新记录，不伪装有数据）');
  }
  // 高级参数：展开/搜索/原始树/不在这里改/深链 intent
  {
    resetWorld(); setRelease(DEV); let t = await mountAbout(); let rootNow = aboutRoot(t);
    const searchInput = findAll(collapseEl(rootNow, 'about-params'), (n) => n.type === 'input')[0];
    ok(Boolean(searchInput) && searchInput.props.placeholder.includes('搜索参数'), '高级参数折叠条带搜索框');
    searchInput.props.onFocus(); t = await refreshTree(); rootNow = aboutRoot(t);
    let paramsEl = collapseEl(rootNow, 'about-params');
    ok(paramsEl.props['data-collapsed'] === 'false' && byAttr(paramsEl, 'data-params-body', '1').length === 1, '聚焦搜索框自动展开高级参数');
    const pText = norm(textOf(paramsEl));
    if (process.env.P77_S11_DEBUG) console.log('PTEXT', pText);
    const scopeOptions = findAll(paramsEl, (n) => n.type === 'option').map((n) => norm(textOf(n)));
    ok(scopeOptions.includes('全部来源') && scopeOptions.includes('统一配置') && pText.includes('只看和默认不同') && pText.includes('这些不在这里改') && pText.includes('搜索直达参数') && pText.includes('高级设置'), '参数中心保留来源/只看改动/不在这里改/搜索提示/高级设置入口', `options=${scopeOptions.join('|')} text=${pText.slice(0, 300)}`);
    const advGroup = findAll(paramsEl, (n) => hasClass(n, 'qbw-group') && norm(textOf(n)).includes('高级设置'))[0];
    ok(Boolean(advGroup) && typeof advGroup.props.onClick === 'function', '参数中心「高级设置」兜底入口可展开');
    if (advGroup) { advGroup.props.onClick(); await settle(); t = await refreshTree(); rootNow = aboutRoot(t); paramsEl = collapseEl(rootNow, 'about-params'); }
    ok(norm(textOf(paramsEl)).includes('原始参数树') && findAll(paramsEl, (n) => n.type === 'option').map((n) => norm(textOf(n))).includes('QQ config.json'), '展开「高级设置」后可见原始参数树兜底与原始 scope 选择');
    const input2 = findAll(paramsEl, (n) => n.type === 'input' && n.props.placeholder && n.props.placeholder.includes('搜索参数'))[0];
    input2.props.onChange({ target: { value: '单轮工具步数' } }); await settle(); t = await refreshTree(); rootNow = aboutRoot(t); paramsEl = collapseEl(rootNow, 'about-params');
    if (process.env.P77_S11_DEBUG) console.log('SEARCHTEXT', norm(textOf(paramsEl)).slice(0, 1200));
    ok(norm(textOf(paramsEl)).includes('单轮工具步数上限'), '高级参数搜索关键词能过滤到「单轮工具步数上限」', `text=${norm(textOf(paramsEl)).slice(0, 900)}`);
    rt.reset();
  }
  // AboutParamsFold 深链 intent（直接渲染组件）
  {
    resetWorld(); rt.reset(); let consumed = false;
    const noop = () => {};
    let t = await rt.render(h(pages.AboutParamsFold, {
      qq: {}, bili: {}, unified: {}, setQqPath: noop, setBiliPath: noop, setUnifiedPath: noop, busy: '', defaults: { qq: {}, bili: {}, unified: {} }, dirty: false, onSave: noop, goTab: noop,
      paramsIntent: { openParams: true, query: '单轮工具步数' }, onParamsIntentConsumed: () => { consumed = true; },
    }));
    await settle(); t = await rt.render(h(pages.AboutParamsFold, {
      qq: {}, bili: {}, unified: {}, setQqPath: noop, setBiliPath: noop, setUnifiedPath: noop, busy: '', defaults: { qq: {}, bili: {}, unified: {} }, dirty: false, onSave: noop, goTab: noop,
      paramsIntent: null, onParamsIntentConsumed: () => { consumed = true; },
    }));
    ok(consumed && byAttr(t, 'data-collapse-id', 'about-params').length === 1 && t.props['data-collapsed'] === 'false' && norm(textOf(t)).includes('单轮工具步数上限'), 'paramsIntent 深链自动展开并定位关键词，随后消费 intent');
    rt.reset();
  }
}

function findButtonText(root, text) { return findAll(root, (n) => n.type === 'button' && norm(textOf(n)).includes(text))[0] || null; }
function findButtonNo(root, text) { return !findButtonText(root, text); }

// ═══════════════════════════════════════════════════════════════════════════════
// 4. 无头 Edge：布局、对比度、限高与截图（48 条）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 3. 无头 Edge 1440/1100/760 × 浅/深 布局与对比度');
const EDGE = [process.env.EDGE_PATH || '', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
ok(Boolean(EDGE), '渲染测量依赖本机 Edge（可用 EDGE_PATH 指定）');
if (EDGE && !process.env.P77_S11_SKIP_EDGE) {
  const SHOTS = process.env.P77_S11_SHOTS ? path.resolve(String(process.env.P77_S11_SHOTS)) : '';
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const styleText = (obj) => Object.entries(obj || {}).filter(([, v]) => v != null && v !== false).map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${String(v)}`).join(';');
  function attrsOf(props) {
    const out = [];
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'children' || k === 'key' || k === 'ref' || typeof v === 'function' || v === undefined || v === null || v === false) continue;
      if (k === 'style' && v && typeof v === 'object') { out.push(` style="${esc(styleText(v))}"`); continue; }
      if (k === 'className') { out.push(` class="${esc(v)}"`); continue; }
      if (k === 'htmlFor') { out.push(` for="${esc(v)}"`); continue; }
      if (v === true) { out.push(` ${k}`); continue; }
      out.push(` ${k}="${esc(v)}"`);
    }
    return out.join('');
  }
  function toHtml(node) {
    if (node == null || node === false || node === true) return '';
    if (typeof node === 'string' || typeof node === 'number') return esc(node);
    if (Array.isArray(node)) return node.map(toHtml).join('');
    const tag = String(node.type); const attrs = attrsOf(node.props);
    if (VOID.has(tag)) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${(node.children || []).map(toHtml).join('')}</${tag}>`;
  }

  const stateIds = ['dev-workspace', 'unconfigured', 'available', 'downloading', 'staged', 'applied', 'rollback-failed', 'ack-open'];
  async function buildStateHtml(id) {
    resetWorld(); resetThemeBridge();
    if (id === 'dev-workspace') setRelease(DEV);
    else if (id === 'unconfigured') setRelease(DIST({ state: 'unconfigured', code: 'UPDATE_UNCONFIGURED', hint: '尚未配置官方发布源：当前无法检查更新，不代表已是最新', source: { configured: false, valid: true, type: 'none' } }));
    else if (id === 'available') setRelease(DIST({ state: 'available', code: 'UPDATE_AVAILABLE', hint: '有新版 v1.32.0 可下载', available: AVAILABLE }));
    else if (id === 'downloading') setRelease(DIST({ state: 'downloading', code: 'UPDATE_DOWNLOADING', hint: '正在下载更新包…', progress: { phase: 'downloading', received: 9000000, total: 18089870, percent: 50 } }));
    else if (id === 'staged') setRelease(DIST({ state: 'staged', code: 'UPDATE_PENDING_RESTART', hint: '新版本已下载、校验并暂存；完全退出 DSH 后由独立进程应用', pending: { txn: 'rel-a', operation: 'update', from: '1.31.0', to: '1.32.0', stagedAt: ISO, needRestart: true }, progress: { phase: 'staged', received: 18089870, total: 18089870, percent: 100 } }));
    else if (id === 'applied') setRelease(DIST({ state: 'applied', code: 'UPDATE_APPLIED', hint: '已更新并验证；建议完全重启 DSH 使新版本生效', currentVersion: '1.32.0', install: { kind: 'distribution', evidence: 'install-record', currentVersion: '1.32.0' }, rollbackAvailable: true, rollbackTarget: 'rel-a', lastResult: { txn: 'rel-a', kind: 'update', status: 'applied', from: '1.31.0', to: '1.32.0', version: '1.32.0', code: 'UPDATE_APPLIED', verified: true, backupId: 'rel-a', at: ISO } }));
    else if (id === 'rollback-failed') setRelease(DIST({ state: 'rollback-failed', code: 'UPDATE_ROLLBACK_FAILED', error: '自动回滚未完成（文件被占用）', hint: '备份 rel-1 已保留；请完全退出 DSH 后手动恢复，或重试回滚', rollbackAvailable: true, rollbackTarget: 'rel-1', lastResult: { txn: 'rel-1', kind: 'rollback', status: 'rollback-failed', from: '1.31.0', to: '1.32.0', code: 'UPDATE_ROLLBACK_FAILED', error: '自动回滚未完成', hint: '备份 rel-1 已保留', backupId: 'rel-1', at: ISO } }));
    else if (id === 'ack-open') setRelease(DEV);
    else throw new Error('unknown state ' + id);
    let tree = await mountAbout();
    if (id === 'ack-open') {
      const b = findAll(aboutRoot(tree), (n) => n.type === 'button' && n.props['data-about-link'] === 'acknowledgements')[0];
      b.props.onClick(); tree = await refreshTree();
    }
    rt.reset();
    return toHtml(tree);
  }
  const htmlByState = {};
  for (const id of stateIds) htmlByState[id] = await buildStateHtml(id);
  resetWorld();

  const metricScript = `<script>window.addEventListener('load',function(){setTimeout(function(){
    function R(el){if(!el)return null;var r=el.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),w:Math.round(r.width),h:Math.round(r.height)};}
    function rgb(str){var s=String(str||'').trim();var m=s.match(/rgba?\\(([^)]+)\\)/);if(m){var p=m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number);return {r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1};}var n=s.match(/color\\(srgb\\s+([^)]+)\\)/);if(n){var q=n[1].split(/[\\s\\/]+/).filter(Boolean).map(Number);return {r:Math.round(q[0]*255),g:Math.round(q[1]*255),b:Math.round(q[2]*255),a:q.length>3?q[3]:1};}return null;}
    function blend(fg,bg){if(!fg)return bg;if(!bg)return fg;var a=fg.a;return {r:Math.round(fg.r*a+bg.r*(1-a)),g:Math.round(fg.g*a+bg.g*(1-a)),b:Math.round(fg.b*a+bg.b*(1-a)),a:1};}
    function lum(c){function f(v){v=v/255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);}return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);}
    function ratio(fg,bg){var a=lum(fg),b=lum(bg);return Math.round(((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05))*100)/100;}
    var de=document.documentElement,b=document.body,body=document.querySelector('.qbw-main .qbw-body');var page=document.querySelector('.qbw-about-page');
    var m={vw:innerWidth,vh:innerHeight,overflowX:Math.max(de.scrollWidth-de.clientWidth,b.scrollWidth-de.clientWidth),bodyScrollW:body?body.scrollWidth:0,bodyClientW:body?body.clientWidth:0,bodyScrollH:body?body.scrollHeight:0,bodyClientH:body?body.clientHeight:0,pageScrollW:page?page.scrollWidth:0,pageClientW:page?page.clientWidth:0};
    m.state=page?((page.querySelector('[data-update-body]')||{}).getAttribute?page.querySelector('[data-update-body]').getAttribute('data-update-body'):''):'';
    var grid=page?page.querySelector('.qbw-about-grid'):null;m.grid=grid?{cols:getComputedStyle(grid).gridTemplateColumns.split(' ').filter(function(x){return x&&x!=='0px';}).length,rect:R(grid),gap:getComputedStyle(grid).rowGap}:null;
    m.cards=Array.prototype.slice.call(document.querySelectorAll('[data-about-card]')).map(function(x){var cs=getComputedStyle(x),rr=R(x),hd=x.querySelector('.qbw-about-card-head'),bd=x.querySelector('.qbw-about-card-body'),ttl=x.querySelector('.qbw-about-card-title');return {id:x.getAttribute('data-about-card'),rect:rr,radius:cs.borderRadius,padding:cs.padding,border:cs.borderTopWidth+' '+cs.borderTopColor,head:R(hd),headPad:getComputedStyle(hd).padding,headMinH:getComputedStyle(hd).minHeight,headBg:getComputedStyle(hd).backgroundColor,bodyPad:bd?getComputedStyle(bd).padding:'',titleFont:ttl?getComputedStyle(ttl).fontSize+'|'+getComputedStyle(ttl).fontWeight+'|'+getComputedStyle(ttl).lineHeight:'',titleTag:ttl?ttl.tagName:'',inlineH:x.style.height||''};});
    m.folds=Array.prototype.slice.call(document.querySelectorAll('.qbw-about-fold')).map(function(x){var cs=getComputedStyle(x);return {id:x.getAttribute('data-collapse-id'),collapsed:x.getAttribute('data-collapsed'),radius:cs.borderRadius,border:cs.borderTopWidth+' '+cs.borderTopColor,titleFont:x.querySelector('.qbw-collapse-title')?getComputedStyle(x.querySelector('.qbw-collapse-title')).fontSize+'|'+getComputedStyle(x.querySelector('.qbw-collapse-title')).fontWeight:'',headH:x.querySelector('.qbw-collapse-head')?getComputedStyle(x.querySelector('.qbw-collapse-head')).minHeight:''};});
    var msg=document.querySelector('.qbw-msgdesk');m.bodyRect=body?R(body):null;m.msgRect=msg?R(msg):null;m.overlapBodyDesk=body&&msg&&R(body).bottom>R(msg).top+1;
    m.gridFits=grid&&body?R(grid).h<=body.clientHeight-4:false;
    var clipped=[];var out=[];var all=page?page.querySelectorAll('*'):[];
    for(var i=0;i<all.length;i++){var el=all[i];if(el.closest('.qbw-sr-only'))continue;var cs=getComputedStyle(el);var rr=el.getBoundingClientRect();if(rr.width<=0||rr.height<=0)continue;if(rr.right>innerWidth+1||rr.left<-1)out.push((el.className||el.tagName)+':'+el.textContent.slice(0,24));var hasText=false;for(var k=0;k<el.childNodes.length;k++){if(el.childNodes[k].nodeType===3&&el.childNodes[k].textContent.trim())hasText=true;}if(hasText&&(cs.overflowX==='hidden'||cs.overflow==='hidden')&&el.scrollWidth-el.clientWidth>1)clipped.push((el.className||el.tagName)+':'+el.textContent.trim().slice(0,24)+':'+(el.scrollWidth-el.clientWidth));}
    m.clipped=clipped.slice(0,8);m.clippedCount=clipped.length;m.out=out.slice(0,8);m.outCount=out.length;
    var probe=document.createElement('span');probe.style.cssText='position:absolute;left:-999px;top:-999px';b.appendChild(probe);
    function tokenColor(name){probe.style.color='var('+name+')';return rgb(getComputedStyle(probe).color);}
    m.tokens={text:tokenColor('--qbw-text'),muted:tokenColor('--qbw-muted'),surface:tokenColor('--qbw-surface'),brand:tokenColor('--qbw-brand'),ok:tokenColor('--qbw-ok'),err:tokenColor('--qbw-err')};
    var bodyBg=blend(rgb(getComputedStyle(b).backgroundColor),{r:255,g:255,b:255,a:1});
    function effBg(el){var layers=[];var cur=el;while(cur&&cur!==b){var c=rgb(getComputedStyle(cur).backgroundColor);if(c&&c.a>0)layers.push(c);cur=cur.parentElement;}var base=bodyBg;for(var j=layers.length-1;j>=0;j--)base=blend(layers[j],base);return base;}
    function cr(el){if(!el)return null;var fg=rgb(getComputedStyle(el).color);if(!fg)return null;var bg=effBg(el);return ratio(blend(fg,bg),bg);}
    function first(sel){return page?page.querySelector(sel):null;}
    var act=function(action){return page?page.querySelector('[data-about-action="'+action+'"]'):null;};
    m.contrast={cardTitle:cr(first('.qbw-about-card-title')),cardSummary:cr(first('.qbw-about-card-summary')),cardBadge:cr(first('.qbw-about-card-badge')),state:cr(first('.qbw-about-state')),updateTitle:cr(first('.qbw-about-update-title')),updateText:cr(first('.qbw-about-update-text')),next:cr(first('.qbw-about-next')),factsLabel:cr(first('.qbw-about-fact span')),factsValue:cr(first('.qbw-about-fact b')),primary:cr(first('.qbw-about-actions .qbw-btn:not(.qbw-btn2):not(.qbw-btn3)')),secondary:cr(first('.qbw-about-actions .qbw-btn2')),releaseMeta:cr(first('.qbw-about-meta-grid dt')),inlineError:cr(first('.qbw-about-inline-error')),ackTitle:cr(first('.qbw-about-ack-section h4'))};
    var pre=document.createElement('pre');pre.id='metrics';pre.style.display='none';pre.textContent=JSON.stringify(m);b.appendChild(pre);
  },420);});</script>`;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s11-edge-'));
  if (!profile.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时 profile 越界');
  const runEdge = (inner, theme, w, hh, shotPath = '') => {
    const file = path.join(profile, `page-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);
    fs.writeFileSync(file, `<!doctype html><html lang="zh-CN"${theme === 'dark' ? ' style="color-scheme:dark"' : ''}><head><meta charset="utf-8"><style>${css}</style><style>html,body{margin:0;padding:0;height:100%;background:var(--qbw-surface);overflow:hidden}*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body${theme === 'dark' ? ' data-ds-dark-theme' : ''}><div class="qbw-panel-host" style="height:100vh">${inner}</div>${metricScript}</body></html>`, 'utf8');
    const args = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, `--window-size=${w},${hh}`, '--virtual-time-budget=3000', '--dump-dom'];
    if (shotPath) args.push(`--screenshot=${shotPath}`);
    args.push('file:///' + file.replace(/\\/g, '/'));
    const res = spawnSync(EDGE, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 60 * 1024 * 1024 });
    try { fs.rmSync(file, { force: true }); } catch {}
    const mm = /<pre id="metrics"[^>]*>([\s\S]*?)<\/pre>/.exec(String(res.stdout || ''));
    if (!mm) return null;
    try { return JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')); } catch { return null; }
  };

  try {
    const report = [];
    for (const id of stateIds) {
      for (const theme of ['light', 'dark']) {
        for (const [w, hh] of [[1440, 1000], [1100, 900], [760, 1000]]) {
          const tag = `${id} ${theme} ${w}×${hh}`;
          const shot = SHOTS ? path.join(SHOTS, `${id}-${theme}-${w}x${hh}.png`) : '';
          const m = runEdge(htmlByState[id], theme, w, hh, shot);
          if (!m) { ok(false, `${tag}：Edge 度量失败`); continue; }
          report.push({ tag, state: id, theme, w, hh, ...m });
          ok(m.overflowX === 0 && m.pageScrollW <= m.pageClientW + 1 && m.bodyScrollW <= m.bodyClientW + 1, `${tag}：0 横向溢出（root ${m.overflowX} / page ${m.pageScrollW}≤${m.pageClientW} / body ${m.bodyScrollW}≤${m.bodyClientW}）`);
          ok(m.outCount === 0 && m.clippedCount === 0, `${tag}：可见文字 0 裁切 / 0 出框（clipped ${m.clippedCount}: ${(m.clipped || []).join(';')} / out ${m.outCount}: ${(m.out || []).join(';')}）`);
          // P78-S6：主区三张卡（版本与更新跨两行；项目与许可 + 社区叠在右栏），仍是同一骨架。
          ok(m.cards.length === 3 && m.cards[0].id === 'update' && m.cards[1].id === 'project' && m.cards[2].id === 'community' && m.cards.every((c) => c.rect.w > 0 && c.rect.h > 0 && c.inlineH === ''), `${tag}：三张统一信息卡均可见、无内联高度`);
          ok(m.cards.every((c) => c.titleTag === 'H3' && c.titleFont === m.cards[0].titleFont && c.headPad === m.cards[0].headPad && c.bodyPad === m.cards[0].bodyPad && c.radius === m.cards[0].radius && c.headMinH === m.cards[0].headMinH), `${tag}：三卡标题层级/字号字重行高/卡头内边距/卡身内边距/圆角/卡头最小高一致（${m.cards[0].titleFont} / ${m.cards[0].headPad} / ${m.cards[0].bodyPad} / ${m.cards[0].radius}）`);
          ok(m.cards.every((c) => c.head.h >= 40 && c.head.w > 0), `${tag}：三卡卡头可见且高度 ≥40（${m.cards.map((c) => c.head.h).join('/')}）`);
          if (w === 760) {
            ok(m.grid && m.grid.cols === 1, `${tag}：760 单列（cols ${m.grid ? m.grid.cols : '-'}）`);
            ok(m.cards[1].rect.top > m.cards[0].rect.bottom - 1 && m.cards[2].rect.top > m.cards[1].rect.bottom - 1 && m.cards.every((c) => Math.abs(c.rect.left - m.cards[0].rect.left) <= 1 && Math.abs(c.rect.w - m.cards[0].rect.w) <= 1), `${tag}：760 单列顺序 版本与更新 → 项目与许可 → 社区，左右与宽度对齐`);
          } else {
            ok(m.grid && m.grid.cols === 2, `${tag}：1440/1100 两列（cols ${m.grid ? m.grid.cols : '-'}）`);
            // 三卡两栏：左卡跨两行（高度 = 右栏两卡 + 行间距），右栏两卡同左同宽叠放、互不重叠。
            const gap = Math.round(parseFloat(String(m.grid.gap || '0')) || 0);
            ok(Math.abs(m.cards[0].rect.top - m.cards[1].rect.top) <= 1 && Math.abs(m.cards[0].rect.w - m.cards[1].rect.w) <= 1 && Math.abs(m.cards[1].rect.w - m.cards[2].rect.w) <= 1, `${tag}：三卡同宽、左卡与右栏首卡同顶（top ${m.cards.map((c) => c.rect.top).join('/')}，w ${m.cards.map((c) => c.rect.w).join('/')}）`);
            ok(Math.abs(m.cards[0].rect.h - (m.cards[1].rect.h + m.cards[2].rect.h + gap)) <= 2, `${tag}：左卡跨两行等高（左 ${m.cards[0].rect.h} = 右栏 ${m.cards[1].rect.h}+${m.cards[2].rect.h}+gap ${gap}）`);
            ok(Math.abs(m.cards[1].rect.left - m.cards[2].rect.left) <= 1 && m.cards[2].rect.top >= m.cards[1].rect.bottom - 1 && m.cards[1].rect.left >= m.cards[0].rect.right - 1, `${tag}：右栏两卡同左、上下叠放不重叠，且不与左卡重叠（project top ${m.cards[1].rect.top}/bottom ${m.cards[1].rect.bottom}，community top ${m.cards[2].rect.top}）`);
          }
          ok(m.folds.length === 4 && m.folds.every((f) => f.radius === m.folds[0].radius && f.border === m.folds[0].border && f.titleFont === m.folds[0].titleFont && f.headH === m.folds[0].headH), `${tag}：四个下方折叠卡圆角/边框/标题字号字重/卡头最小高统一（${m.folds.map((f) => f.id).join(',')}）`);
          ok(m.bodyRect && m.msgRect && m.bodyRect.bottom <= m.msgRect.top + 1 && !m.overlapBodyDesk, `${tag}：正文不覆盖底部消息台（body bottom ${m.bodyRect ? m.bodyRect.bottom : '-'} ≤ msgdesk top ${m.msgRect ? m.msgRect.top : '-'}）`);
          // P78-S6：2.0 公告 + 社区卡是新增内容，1440 首屏仍要放得下主区；1100×900 允许在 .qbw-body 内纵向滚动
          // （页内滚动本来就是这个外壳的规则），但仍由上面的 0 裁切 / 0 出框 / 不覆盖消息台断言兜底。
          if (id !== 'ack-open' && w === 1440) ok(m.gridFits === true, `${tag}：折叠态首屏两栏主区限高（grid.h ≤ body.clientH-4）`);
          if (w === 1100) ok(m.grid && m.grid.rect.h > 0 && m.pageScrollW <= m.pageClientW + 1, `${tag}：1100 主区在 .qbw-body 内可滚动（grid.h ${m.grid ? m.grid.rect.h : '-'}，仍 0 横向溢出）`);
          for (const [k, v] of Object.entries(m.contrast)) { if (typeof v === 'number') ok(v >= 4.5, `${tag}：对比度 ${k} ≥4.5（实得 ${v}）`); }
        }
      }
    }
    if (SHOTS) {
      fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), count: report.length, states: stateIds, report }, null, 2));
      ok(fs.existsSync(path.join(SHOTS, 'report.json')) && report.length === 48, 'Edge 48 条测量与 report.json 落盘');
    }
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s11-about-license：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
  console.error('失败项：');
  for (const f of failures.slice(0, 80)) console.error(` - ${f}`);
  process.exit(1);
}
