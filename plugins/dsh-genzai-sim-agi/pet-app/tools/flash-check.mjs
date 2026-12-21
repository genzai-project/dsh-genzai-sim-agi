#!/usr/bin/env node
/**
 * P71-S3 flash：静态自检（不启动 Electron；只读运行期包/皮肤 + 仓库源）。
 * 校验：manifest 走引擎 validateManifest；核心 9 动作/表情/悬浮/talk 在包；chains 的动作存在；
 *       skin.json schema 2 且指向 flash；脚底/命中与 manifest 一致；文件大小汇总；
 *       源帧数量与 actions.json 对齐（若证据目录有 frames）。
 *
 * 用法（项目根）：node plugins/dsh-genzai-sim-agi/pet-app/tools/flash-check.mjs [--evidence=<dir>]
 * 退出码：0 全过；1 有失败；2 文件缺失。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { checkFlashSource, MAX_MISSING, MAX_MISSING_BASIN } from './flash-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');
const ROOT = path.resolve(APP_DIR, '..', '..', '..');
const WORKSPACE = path.resolve(ROOT, '..');
const evArg = process.argv.find((a) => a.startsWith('--evidence='));
const EVIDENCE = evArg ? path.resolve(evArg.split('=')[1]) : path.join(WORKSPACE, '_work', 'P71', 's3');
const PACK = path.join(ROOT, 'data', 'pet', 'packs', 'flash');
const SKIN = path.join(ROOT, 'data', 'pet', 'skins', 'flash');
const FLASH = path.join(ROOT, 'assets', 'pet-character', 'flash');
const require = createRequire(import.meta.url);
let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sum = (dir) => fs.readdirSync(dir).reduce((n, name) => n + (fs.statSync(path.join(dir, name)).isFile() ? fs.statSync(path.join(dir, name)).size : 0), 0);

const manifestFile = path.join(PACK, 'manifest.json');
const skinFile = path.join(SKIN, 'skin.json');
if (!fs.existsSync(manifestFile) || !fs.existsSync(skinFile)) {
  console.error('❌ 缺 manifest/skin：', manifestFile, skinFile);
  process.exit(2);
}
const manifest = readJson(manifestFile);
const skin = readJson(skinFile);
const actionsDoc = readJson(path.join(FLASH, 'actions.json'));
const chainsDoc = readJson(path.join(FLASH, 'rig', 'chains.json'));

// 0) 仓库源完整性 + 拆件 alpha 覆盖（不依赖运行期；防“盆内白高光/白衣/袜鞋/尾鳍被挖穿”回归）
const sourceCheck = checkFlashSource(FLASH);
ok(sourceCheck.ok, `仓库源（rig/actions/chains/皮肤模板/部件 PNG/alpha 覆盖）${sourceCheck.failures.length ? '：' + sourceCheck.failures.slice(0, 4).join('；') : ''}`);
const cov = sourceCheck.details?.coverage || {};
ok(Number(cov.missing) <= MAX_MISSING && Number(cov.missingBasin) <= MAX_MISSING_BASIN,
  `拆件 alpha 覆盖 24 层并集：missing=${cov.missing}/${cov.opaque}（≤${MAX_MISSING}），盆区=${cov.missingBasin}（≤${MAX_MISSING_BASIN}；旧盆洞回归 7755/378）`);

// 1) manifest 引擎校验
const engine = require(path.join(APP_DIR, 'src', 'renderer', 'frame-engine.js'));
const v = engine.validateManifest(manifest);
ok(v.ok === true, `manifest 通过 frame-engine validateManifest（${v.errors.join('；') || 'ok'}）`);

// 2) 动作清单
const ids = manifest.actions.map((a) => a.id);
const need = ['idle', 'walk', 'run', 'fly', 'eat-rice', 'sleep', 'pat', 'wave', 'basin-lift',
  'fly-hover', 'talk', 'expr-smile', 'expr-sleepy', 'expr-shocked', 'expr-blush', 'expr-angry', 'expr-thinking'];
ok(need.every((id) => ids.includes(id)), `核心9+悬浮/talk/6表情都在 manifest（${need.filter((id) => !ids.includes(id)).join(',') || '全部'}）`);
ok(ids.length === Object.keys(actionsDoc.actions).length
  && ids.every((id) => actionsDoc.actions[id]) && Object.keys(actionsDoc.actions).every((id) => ids.includes(id)),
  `manifest 动作集合与 actions.json 一致（${ids.length} 个）`);
ok(manifest.actions.every((a) => a.loop === actionsDoc.actions[a.id].loop && a.oneShot === actionsDoc.actions[a.id].oneShot),
  'loop/oneShot 与 actions.json 一致');
ok(manifest.id === 'flash', `manifest.id=flash（${manifest.id}）`);
// 源帧 640×720；运行期包按 S3 体积决策烘成 512×576@24fps（同 8:9 比例；见 R12.md）。
ok(manifest.source.width === 512 && manifest.source.height === 576 && manifest.source.fps === 24,
  `帧规格 512×576@24fps（${manifest.source.width}×${manifest.source.height}@${manifest.source.fps}）`);
const oneShot = manifest.actions.filter((a) => a.oneShot).map((a) => a.id);
ok(oneShot.includes('fly') && oneShot.includes('wave') && oneShot.includes('basin-lift'),
  `one-shot 动作：${oneShot.join(',')}`);
ok(manifest.expressions && Object.keys(manifest.expressions).length >= 6
  && Object.values(manifest.expressions).every((id) => ids.includes(id)),
  `manifest.expressions 映射齐全（${Object.entries(manifest.expressions || {}).map(([k, v]) => `${k}→${v}`).join(',')}）`);

// 3) 包文件
const webms = manifest.actions.map((a) => path.join(PACK, a.file));
ok(webms.every((f) => fs.existsSync(f) && fs.statSync(f).size > 1024), '每个动作的 webm 都存在且 >1KB');
const packBytes = sum(PACK);
const webmBytes = webms.reduce((n, f) => n + fs.statSync(f).size, 0);
ok(packBytes < 12 * 1024 * 1024, `帧包体积 <12MB（${(packBytes / 1048576).toFixed(2)}MB，webm ${(webmBytes / 1048576).toFixed(2)}MB）`);
const bake = path.join(PACK, '.bake.json');
ok(fs.existsSync(bake), '.bake.json 存在（bake-frames --check 用）');

// 4) skin
ok(Number(skin.schema) === 2 && skin.id === 'flash', `skin schema 2 / id flash（${skin.schema}/${skin.id}）`);
ok(skin.backends?.frame?.pack === 'flash', `skin backends.frame.pack=flash（${skin.backends?.frame?.pack}）`);
ok(skin.actions?.idle?.frame === 'idle', 'skin actions.idle.frame=idle');
const skinFrameActions = Object.entries(skin.actions || {}).map(([k, v]) => [k, v.frame]);
const badSkin = skinFrameActions.filter(([, f]) => f && !ids.includes(f));
ok(badSkin.length === 0, `skin actions 的 frame 都在包里（${badSkin.map(([k, f]) => `${k}:${f}`).join(',') || '全部'}）`);
const exprVals = Object.values(skin.expressions || {});
ok(exprVals.every((f) => ids.includes(f)), `skin expressions 值都在包里（${[...new Set(exprVals)].join(',')}）`);
ok(Number(skin.ground?.feetOffset) === Number(manifest.ground.feetOffset)
  && Number(skin.ground?.modelHeight) === Number(manifest.ground.modelHeight),
  `skin 脚底/模型高与 manifest 一致（feetOffset=${skin.ground?.feetOffset}, modelHeight=${skin.ground?.modelHeight}）`);
const hitIds = (manifest.hit?.parts || []).map((p) => p.id);
ok((skin.hit?.parts || []).every((p) => hitIds.includes(p)), `skin hit.parts ⊆ manifest hit.parts（${skin.hit?.parts}）`);
ok(skin.license && skin.license.name, 'skin 带许可/署名');
ok(skin.backends.live2d === undefined, 'flash 皮肤只声明 frame 后端（不假装有 Live2D）');

// 5) actions.json 里的脸/部件引用都在 rig.json
const rig = readJson(path.join(FLASH, 'rig', 'rig.json'));
const partIds = new Set(rig.parts.map((p) => p.id));
const faceBad = [];
for (const [fname, face] of Object.entries(actionsDoc.faces || {})) {
  for (const pid of face.show || []) if (!partIds.has(pid)) faceBad.push(`${fname}:${pid}`);
}
ok(faceBad.length === 0, `faces.show 引用的部件都存在（${faceBad.join(',') || '全部'}）`);
const chBad = [];
for (const [aid, a] of Object.entries(actionsDoc.actions)) {
  for (const ch of Object.keys(a.channels || {})) {
    const part = ch.split('.')[0];
    if (ch.endsWith('.vis')) continue;
    if (part === 'root') continue;
    if (!partIds.has(part)) chBad.push(`${aid}:${ch}`);
  }
  if (!Number.isInteger(a.frames) || a.frames < 1) chBad.push(`${aid}:frames`);
}
ok(chBad.length === 0, `actions 通道引用的部件/帧数合法（${chBad.join(',') || '全部'}）`);

// 6) chains
const chains = chainsDoc.chains || [];
ok(chains.length >= 2, `演示动作链 ≥2（${chains.length}）`);
for (const c of chains) {
  const missing = (c.steps || []).filter((s) => !ids.includes(s.action)).map((s) => s.action);
  ok(missing.length === 0, `链 ${c.id} 的动作都在包里（${missing.join(',') || `steps=${c.steps.length}`}）`);
  ok((c.steps || []).every((s) => s.until && s.until.type && s.id), `链 ${c.id} 每步有 id/action/until`);
  ok(c.interruptible === true, `链 ${c.id} 声明可打断`);
}

// 7) 源帧数量（若证据 frames 存在）
if (fs.existsSync(path.join(EVIDENCE, 'frames'))) {
  const bad = [];
  for (const [aid, a] of Object.entries(actionsDoc.actions)) {
    const dir = path.join(EVIDENCE, 'frames', aid);
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^frame-\d{4}\.png$/.test(n)) : [];
    if (names.length !== a.frames) bad.push(`${aid}:${names.length}/${a.frames}`);
  }
  ok(bad.length === 0, `源帧目录数量与 actions.json 一致（${bad.join(',') || '全部'}）`);
  ok(fs.existsSync(path.join(EVIDENCE, 'frames', 'idle', 'frame-0001.png')), '源帧 idle/frame-0001.png 存在');
}

const summary = {
  at: new Date().toISOString(),
  packBytes, webmBytes, actions: ids.length, manifestActions: ids, oneShot,
  source: manifest.source, ground: { feetOffset: manifest.ground.feetOffset, modelHeight: manifest.ground.modelHeight },
  skin: { id: skin.id, actions: Object.keys(skin.actions || {}).length, expressions: Object.keys(skin.expressions || {}).length },
  chains: chains.map((c) => ({ id: c.id, label: c.label, steps: c.steps.length })),
  failures,
};
const out = path.join(EVIDENCE, 'review', 'flash-check.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`\n${failures === 0 ? 'FLASH CHECK PASS' : `FLASH CHECK FAIL (${failures})`}；包 ${(packBytes / 1024).toFixed(1)}KB / webm ${(webmBytes / 1024).toFixed(1)}KB；证据 ${out}`);
process.exit(failures === 0 ? 0 : 1);
