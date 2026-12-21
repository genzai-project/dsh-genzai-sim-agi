#!/usr/bin/env node
/**
 * P71-S2 桌宠 Live2D 待机次级运动契约（纯静态/数据检查；不需要 Electron）
 *
 * 检查：
 *  1. live2d-engine.js 的微风注入（7 个 ParamWind*，按参数存在过滤，beforeMotionUpdate 注入，
 *     reduced-motion 停风，breeze:false 可关；转头角度在 afterMotionUpdate 写入让物理看到）。
 *  2. 运行期 genzai-v4 模型（存在才检查）：
 *     - moc3 losses 仍 <= 7；参数 >= 112；physics 含 ParamWind* 输入和尾巴/呆毛/中国结/流苏/飘带/手臂链；
 *     - 新的尾巴三段、呆毛两段 swing 参数在 moc3/physics 中；
 *     - 22 条 clip 的 motion3 不再引老尾巴/呆毛链（P_tail6_* / P_ahoge19_*），旧链只留 0 值不驱动；
 *     - model3 引用的 motion/exp3 文件都存在；贴图最大边 <= 2048（texture_00）/<= 256（01/02）；
 *     - 新拆出部件与底裙 fill 层在 cdi3 中（neckwear-tassel/knot、waist-ribbon、bottomwear-skirt、bottomwear-fill）。
 *  3. data/ 运行期模型不在时：只跑引擎静态契约并提示 skip（CI 无运行期素材仍可跑）。
 *
 * 运行：node scripts/test-pet-sway.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ENGINE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'renderer', 'engine', 'live2d-engine.js');
const MODEL = path.join(ROOT, 'data', 'pet', 'models', 'genzai-v4');

let passed = 0;
function ok(cond, message) {
  assert.ok(cond, message);
  passed += 1;
  console.log('ok ' + message);
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function readPngSize(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.toString('ascii', 1, 4), 'PNG', 'PNG signature ' + file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const src = fs.readFileSync(ENGINE, 'utf8');
const windIds = ['ParamWindTail', 'ParamWindAhoge', 'ParamWindKnot', 'ParamWindTassel', 'ParamWindWaist', 'ParamWindArmL', 'ParamWindArmR'];
for (const id of windIds) ok(src.includes(`'${id}'`), 'engine breeze parameter ' + id);
ok(/const BREEZE\s*=\s*Object\.freeze\(/.test(src), 'engine BREEZE table exists');
ok(src.includes("beforeMotionUpdate', applyBreeze"), 'breeze written before physics (beforeMotionUpdate)');
ok(src.includes('coreParamIds.has(item.id)'), 'breeze only for parameters that exist (old skins unaffected)');
ok(src.includes("afterMotionUpdate', updateHeadTurn"), 'head-turn angles written after motion so physics can use them');
ok(src.includes('opts.breeze !== false'), 'breeze can be disabled with breeze:false (probe/tests)');
ok(src.includes("off('beforeMotionUpdate', applyBreeze)"), 'breeze listener removed on dispose');
ok(src.includes('reducedMotion ? 0 : clamp('), 'breeze freezes under reduced motion');

if (!fs.existsSync(path.join(MODEL, 'v4-final.model3.json'))) {
  console.log('SKIP runtime model not installed at ' + path.relative(ROOT, MODEL));
  console.log('PASS ' + passed + ' checks (engine only)');
  process.exit(0);
}

const model3 = readJson(path.join(MODEL, 'v4-final.model3.json'));
const cdi = readJson(path.join(MODEL, 'v4-final.cdi3.json'));
const physics = readJson(path.join(MODEL, 'v4-final.physics3.json'));
const report = readJson(path.join(MODEL, 'v4-final.moc3.report.json'));
const params = new Set(cdi.Parameters.map((p) => p.Id));
const drawables = new Set(cdi.Drawables.map((d) => d.Id));

ok(Array.isArray(report.losses) && report.losses.length <= 7, 'moc3 losses <= 7 (got ' + report.losses.length + ')');
ok(params.size >= 112, 'moc3 params >= 112 (got ' + params.size + ')');
for (const id of windIds) ok(params.has(id), 'moc3 has ' + id);
for (const tailId of ['modifier:TS:7377696e673a6c61746572616c3a30', 'modifier:TS:7377696e673a6c61746572616c3a31', 'modifier:TS:7377696e673a6c61746572616c3a32']) {
  ok(params.has(tailId), 'tail swing param ' + tailId.split(':').pop());
}
for (const ahogeId of ['modifier:AS:7377696e673a6c61746572616c3a30', 'modifier:AS:7377696e673a6c61746572616c3a31']) {
  ok(params.has(ahogeId), 'ahoge swing param ' + ahogeId.split(':').pop());
}
for (const id of ['modifier:AL:7377696e673a6c61746572616c3a30', 'modifier:AR:7377696e673a6c61746572616c3a30',
  'modifier:ST:7377696e673a6c61746572616c3a30', 'modifier:WS:7377696e673a6c61746572616c3a30']) {
  ok(params.has(id), 'limb/accessory swing param ' + id.split(':')[1]);
}

// physics: wind inputs exist and outputs drive the swing / knot parameters
const groups = physics.PhysicsSettings || [];
const inputs = new Set(); const outputs = new Set();
for (const g of groups) {
  for (const i of g.Input || []) inputs.add(i.Source && i.Source.Id);
  for (const o of g.Output || []) outputs.add(o.Destination && o.Destination.Id);
}
for (const id of ['ParamWindTail', 'ParamWindAhoge', 'ParamWindKnot', 'ParamWindTassel', 'ParamWindWaist', 'ParamWindArmL', 'ParamWindArmR']) {
  ok(inputs.has(id), 'physics input ' + id);
}
ok(outputs.has('ParamRibbonSway'), 'physics drives ParamRibbonSway (Chinese knot)');
for (const prefix of ['modifier:TS:', 'modifier:AS:', 'modifier:AL:', 'modifier:AR:', 'modifier:ST:', 'modifier:WS:']) {
  ok([...outputs].some((id) => String(id).startsWith(prefix)), 'physics drives ' + prefix);
}

// motions: old chain curves removed from all 22 clips (and no motion params left dangling)
const OLD = ['P_tail6_tail_1_1', 'P_tail6_tail_1_2', 'P_tail6_tail_1_3', 'P_tail6_tail_1_Y',
  'P_ahoge19_front_hair_ahoge_25_1', 'P_ahoge19_front_hair_ahoge_25_2', 'P_ahoge19_front_hair_ahoge_25_Y'];
const motions = model3.FileReferences.Motions || {};
const motionFiles = new Set();
let checked = 0;
for (const group of Object.keys(motions)) {
  for (const entry of motions[group]) {
    const file = entry.File; motionFiles.add(file);
    const mj = readJson(path.join(MODEL, file));
    for (const c of mj.Curves || []) {
      if (c.Target === 'Parameter' && OLD.includes(c.Id)) assert.fail('old chain curve ' + c.Id + ' still in ' + file);
      if (c.Target === 'Parameter') assert.ok(params.has(c.Id), 'motion ' + file + ' references missing param ' + c.Id);
    }
    checked += 1;
  }
}
ok(checked >= 22 && motionFiles.size >= 22, 'all model3 motion entries are single-file and readable (' + checked + ' entries / ' + motionFiles.size + ' files)');
for (const f of motionFiles) ok(fs.existsSync(path.join(MODEL, f)), 'motion file exists ' + f);
for (const e of model3.FileReferences.Expressions || []) ok(fs.existsSync(path.join(MODEL, e.File)), 'expression file exists ' + e.File);

// atlas: runtime textures remain downscaled (never a 4096 page)
const textures = model3.FileReferences.Textures || [];
ok(textures.length >= 1, 'model3 lists at least one texture');
let sawMain = false;
for (const rel of textures) {
  const file = path.join(MODEL, rel);
  ok(fs.existsSync(file), 'texture exists ' + rel);
  const size = readPngSize(file);
  const name = path.basename(rel);
  if (name === 'texture_00.png') { sawMain = true; ok(Math.max(size.width, size.height) <= 2048, 'texture_00 <= 2048 (got ' + size.width + 'x' + size.height + ')'); }
  else ok(Math.max(size.width, size.height) <= 256, name + ' <= 256 (got ' + size.width + 'x' + size.height + ')');
}
ok(sawMain, 'texture_00 present');

// new split parts + hidden fill layer exist
for (const id of ['ArtMeshNeckwear2', 'ArtMeshNeckwear3', 'ArtMeshLayer', 'ArtMeshBottomwear2', 'ArtMeshImage_6']) {
  ok(drawables.has(id), 'new drawable ' + id);
}
for (const rel of ['ArtMeshNeckwear2', 'ArtMeshNeckwear3', 'ArtMeshLayer', 'ArtMeshBottomwear2', 'ArtMeshImage_6']) {
  assert.ok(rel, 'drawable id');
}

console.log('PASS ' + passed + ' checks');
