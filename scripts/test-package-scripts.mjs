// package.json 的 scripts 不能指向不存在的路径。
//
// 2026-11-10 发现：`voice-gui` / `voice-cli` 还写着 `cd ../voice-tool && node voice-gui.mjs`，
// 而 `voice-tool/` 这个目录早就不存在了 —— 用户照着 `npm run voice-gui` 执行只会得到
// "系统找不到指定的路径"。死脚本比没有脚本更糟：它看起来是一个可用入口。
//
// 断言范围：两个 package.json（根 + 插件）里每条 script 的
//   · `cd <path>`：相对该 package 目录必须存在；
//   · `node <file>`：目标文件必须存在（跳过参数/内置模块/`$` 变量）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = [
  { name: '根 package.json', dir: ROOT },
  { name: '插件 package.json', dir: path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi') },
];

const problems = [];
for (const pkg of PACKAGES) {
  const file = path.join(pkg.dir, 'package.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [scriptName, command] of Object.entries(json.scripts ?? {})) {
    for (const segment of String(command).split(/\s*&&\s*/)) {
      const cd = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(segment.trim());
      if (cd) {
        const target = cd[1] ?? cd[2] ?? cd[3];
        if (!/[$%]/.test(target) && !fs.existsSync(path.resolve(pkg.dir, target))) {
          problems.push(`${pkg.name} script "${scriptName}": cd ${target} 不存在`);
        }
        continue;
      }
      const nodeCall = /^node\s+(?:--?[\w-]+\s+)*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(segment.trim());
      if (nodeCall) {
        const target = nodeCall[1] ?? nodeCall[2] ?? nodeCall[3];
        if (!target || target.startsWith('-') || /[$%]/.test(target)) continue;
        if (!/\.(mjs|cjs|js)$/.test(target)) continue;
        if (!fs.existsSync(path.resolve(pkg.dir, target))) {
          problems.push(`${pkg.name} script "${scriptName}": node ${target} 不存在`);
        }
      }
    }
  }
}

assert.deepEqual(problems, [], `scripts 里有指向不存在路径的入口：\n${problems.join('\n')}`);

// 具体钉住这次修掉的两个：它们曾经让用户以为有语音 GUI/CLI 入口。
const rootScripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts ?? {};
assert.equal(rootScripts['voice-gui'], undefined, 'voice-gui 已随 voice-tool/ 退役，不能留下死脚本');
assert.equal(rootScripts['voice-cli'], undefined, 'voice-cli 已随 voice-tool/ 退役，不能留下死脚本');

console.log('✅ package.json scripts 路径检查通过（无死入口）');
