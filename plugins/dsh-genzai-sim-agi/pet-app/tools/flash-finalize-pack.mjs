#!/usr/bin/env node
/**
 * P71-S3 flash：给 bake-frames 产物补 manifest.expressions（共用 bake 工具不写这个字段）。
 *
 * 背景：现有帧包契约里 manifest.expressions 是语义→动作 id 映射（genzai-v4 也有）；
 * bake-frames.mjs（toolVersion 1）不生成它。本工具只做两件事：
 *   1) manifest.json 加/更新 "expressions"（默认指向 expr-smile/sleepy/shocked/blush/angry/thinking）；
 *   2) 同步 .bake.json 的 manifestSha256（否则 bake-frames --check 会判“manifest 被手改过”）。
 * 不改帧数据/参数/alpha；之后用 bake-frames --check 复核（会重新验所有 webm 与源指纹）。
 *
 * 用法：node plugins/dsh-genzai-sim-agi/pet-app/tools/flash-finalize-pack.mjs [--pack-dir=…]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..');
const packArg = process.argv.find((a) => a.startsWith('--pack-dir='));
const PACK = packArg ? path.resolve(packArg.split('=')[1]) : path.join(ROOT, 'data', 'pets', 'packs', 'flash');
const packDir = packArg ? PACK : path.join(ROOT, 'data', 'pet', 'packs', 'flash');
const manifestFile = path.join(packDir, 'manifest.json');
const bakeFile = path.join(packDir, '.bake.json');
if (!fs.existsSync(manifestFile) || !fs.existsSync(bakeFile)) {
  console.error('❌ 缺 manifest/.bake.json：', packDir);
  process.exit(2);
}
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const ids = new Set(manifest.actions.map((a) => a.id));
const wanted = {
  smile: 'expr-smile', sleepy: 'expr-sleepy', shocked: 'expr-shocked',
  blush: 'expr-blush', angry: 'expr-angry', thinking: 'expr-thinking',
};
const expressions = {};
for (const [k, v] of Object.entries(wanted)) {
  if (!ids.has(v)) { console.error(`❌ 包里没有 ${v}，不能写 expressions.${k}`); process.exit(2); }
  expressions[k] = v;
}
manifest.expressions = expressions;
// 命中盒：bake 默认只有 head/feet/body（保守矩形）；flash 补一个 tail（与 genzai-v4 一致放最前）。
// 尾巴在 640×720 舞台坐标：源图 tail bbox 经 fit(0.545, origin(540,1440)→target(320,702)) 变换，再按输出尺寸等比缩放。
if (manifest.hit && Array.isArray(manifest.hit.parts) && !manifest.hit.parts.some((p) => p.id === 'tail')) {
  const W = manifest.source.width, H = manifest.source.height;
  const factor = Math.min(300 / W, 340 / H);
  const left = (300 - W * factor) / 2;
  const top = (340 - H * factor) / 2;
  const fx = W / 640, fy = H / 720;
  const toNorm = (sx, sy) => ({
    x: (left + sx * fx * factor) / 300,
    y: (top + sy * fy * factor) / 340,
  });
  const tailX0 = 690, tailY0 = 904, tailX1 = 970, tailY1 = 1277; // 源图坐标（See-through 返工后 tail 部件 bbox）
  const sx0 = (tailX0 - 540) * 0.545 + 320, sx1 = (tailX1 - 540) * 0.545 + 320;
  const sy0 = (tailY0 - 1440) * 0.545 + 702, sy1 = (tailY1 - 1440) * 0.545 + 702;
  const a = toNorm(sx0, sy0), b = toNorm(sx1, sy1);
  const round4 = (v) => Math.round(v * 10000) / 10000;
  const rect = { id: 'tail', shape: 'rect', x: round4(a.x), y: round4(a.y), w: round4(b.x - a.x), h: round4(b.y - a.y) };
  manifest.hit.parts.unshift(rect);
  if (Array.isArray(manifest.hit.fallback) && !manifest.hit.fallback.some((p) => p.id === 'tail')) {
    manifest.hit.fallback.unshift(rect);
  }
  manifest.hit.partsSource = `${manifest.hit.partsSource || ''}；P71-S3：补 tail 可点区域（源图 x720..975,y900..1220 经取景换算，优先于 head/feet/body，alpha 掩膜仍先判透明）`.trim();
}
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
fs.writeFileSync(manifestFile, manifestText);
const bake = JSON.parse(fs.readFileSync(bakeFile, 'utf8'));
bake.manifestSha256 = crypto.createHash('sha256').update(fs.readFileSync(manifestFile)).digest('hex');
fs.writeFileSync(bakeFile, `${JSON.stringify(bake, null, 2)}\n`);
console.log(`expressions: ${JSON.stringify(expressions)}`);
console.log(`manifest sha256: ${bake.manifestSha256.slice(0, 16)}…（已同步 .bake.json）`);
console.log('下一步：bake-frames.mjs --check 复核');
