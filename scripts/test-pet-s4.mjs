#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P71-S4（R14–R17）真 gate：8 个夸张表情（pro exp3 + 共用特效层）/ pro 飞行 / 动作链解释器 /
 * 宿主与混合引擎路由 / 源码接线。不依赖 Electron、不依赖运行期 data/pet（运行期模型/皮肤有才验）。
 *
 * 覆盖：
 *  - 表情目录：8 个夸张表情 id / 中文别名 / fx / 闪版基础表情；旧 8 语义保留；
 *  - 源素材：8 个 exp3（参数在白名单、**绝不写 ParamMouthOpenY**）+ 2 个飞行 motion3
 *    （线性段计数、Loop、只驱动物理输入/表情参数、不写物理输出）；
 *  - 运行期（有才验）：model3 8 个 Expressions + fly/fly-hover Motions，皮肤映射/混合路由，
 *    cdi3 参数 id 全部存在，既有 7 个 exp3 没被改动；
 *  - 动作链解释器：S3 chains.json 契约（校验/步进/actionEnd/elapsedMs/positionReached/
 *    超时/串行/打断/ifCancelled/不可打断/未知/形态不符/动作不可用/等待/陈旧事件）；
 *  - 特效层：8 个特效都真的画东西、未知名字不画、reduced-motion 不抖、到秒过期；
 *  - 宿主：pro(hybrid) / flash(frame) / 无皮肤 frame 的表情路由与回退；新动作 id；chain 指令；
 *    中文别名；未知表情/动作仍报原 code；
 *  - 混合引擎：fly→live2d、laugh→live2d.setExpression 语义透传；
 *  - 源码接线：character.html 加载顺序、character.js 的 action: 通道与 fx、main.js 的链/打断/直接动作、
 *    工具 schema 的 motion/expression 枚举、皮肤白名单。
 *
 * 运行：node scripts/test-pet-s4.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createPetBrainService, POSE_MOTIONS, ACT_MOTIONS, EXPRESSIONS, HOME_PET_ACTIONS } from '../plugins/dsh-genzai-sim-agi/lib/pet-brain.js';
import { writePetSettings, normalizeSkinManifest } from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PET_APP = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
const require = createRequire(import.meta.url);
const chainCore = require(path.join(PET_APP, 'src', 'chain-core.js'));
const chainRunner = require(path.join(PET_APP, 'src', 'chain-runner.js'));
const catalog = require(path.join(PET_APP, 'src', 'expression-catalog.js'));
const fx = require(path.join(PET_APP, 'src', 'renderer', 'expression-fx.js'));
const hybridEngine = require(path.join(PET_APP, 'src', 'renderer', 'engine', 'hybrid-engine.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (!dir.startsWith(path.join(os.tmpdir(), prefix))) throw new Error(`临时目录越界：${dir}`);
  tempDirs.push(dir);
  return dir;
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

// ── 1. 表情目录 ──────────────────────────────────────────────────────────────
{
  const ids = ['laugh', 'cry', 'rage', 'faint', 'star', 'aggrieved', 'speechless', 'soul'];
  ok(ids.every((id) => catalog.EXAGGERATED[id]), '夸张 8 表情 id 齐全（laugh/cry/rage/faint/star/aggrieved/speechless/soul）');
  ok(ids.every((id) => catalog.EXAGGERATED[id].label && catalog.EXAGGERATED[id].fx === id && catalog.EXAGGERATED[id].pro === id),
    '夸张 8 都有中文名 / fx / pro 表达式名（与 id 同名）');
  ok(ids.every((id) => ['smile', 'sleepy', 'angry', 'shocked', 'thinking'].includes(catalog.EXAGGERATED[id].flashBase)),
    '夸张 8 的闪版基础表情都在 S3 现有 6 表情里（smile/sleepy/angry/shocked/thinking）');
  ok(catalog.normalizeExpressionId('大笑') === 'laugh' && catalog.normalizeExpressionId('灵魂出窍') === 'soul'
    && catalog.normalizeExpressionId('LAUGH') === 'laugh' && catalog.normalizeExpressionId('wat') === 'wat',
    '表情别名归一（中文/大小写）；未知原样返回');
  ok(['normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots'].every((id) => catalog.ALL_EXPRESSIONS.includes(id)),
    '旧 8 语义全部保留（star 与夸张 8 重叠）');
  ok(EXPRESSIONS.length === 15 && EXPRESSIONS.includes('speechless') && EXPRESSIONS.includes('dots'),
    '宿主 EXPRESSIONS = 旧 8 + 新 7（star 去重）');
}

// ── 2. 源素材：8 exp3 + 2 motion3 ─────────────────────────────────────────────
const SRC = path.join(ROOT, 'assets', 'pet-character', 'v4', 's4');
const EXPR_IDS = ['laugh', 'cry', 'rage', 'faint', 'star', 'aggrieved', 'speechless', 'soul'];
{
  let expOk = true;
  let mouthOpenCount = 0;
  const blends = new Set(['Overwrite', 'Add', 'Multiply']);
  const allIds = new Set();
  for (const id of EXPR_IDS) {
    const file = path.join(SRC, 'expressions', `v4-final.${id}.exp3.json`);
    if (!fs.existsSync(file)) { expOk = false; continue; }
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (doc.Type !== 'Live2D Expression' || !(doc.FadeInTime > 0) || !(doc.FadeOutTime > 0)) expOk = false;
    if (!Array.isArray(doc.Parameters) || doc.Parameters.length < 6) expOk = false;
    for (const p of doc.Parameters || []) {
      allIds.add(p.Id);
      if (!/^Param[A-Za-z]+$/.test(String(p.Id))) expOk = false;
      if (!blends.has(p.Blend)) expOk = false;
      if (!Number.isFinite(Number(p.Value)) || Math.abs(Number(p.Value)) > 1.5) expOk = false;
      if (p.Id === 'ParamMouthOpenY') mouthOpenCount += 1;
    }
  }
  ok(expOk, '8 个 exp3 源文件合法（Type/淡入淡出/参数/Blend/数值范围）');
  ok(mouthOpenCount === 0, '8 个 exp3 都不写 ParamMouthOpenY（说话口型优先，不被表情嘴形覆盖）');
  ok(allIds.has('ParamMouthForm') && allIds.has('ParamEyeLOpen') && allIds.has('ParamEyeLSmile')
    && allIds.has('ParamBrowLAngle') && allIds.has('ParamCheek') && allIds.has('ParamGloom'),
    '夸张表情用了模型已有表情参数（嘴型/眼开合/微笑/眉角/脸红/阴沉）');

  const motionTests = [
    { file: 'v4-final.actFly.motion3.json', loop: false, duration: 4 },
    { file: 'v4-final.actFlyHover.motion3.json', loop: true, duration: 2 },
  ];
  let motionOk = true;
  const motionIds = new Set();
  for (const def of motionTests) {
    const file = path.join(SRC, 'motions', def.file);
    if (!fs.existsSync(file)) { motionOk = false; continue; }
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const meta = doc.Meta || {};
    let segments = 0;
    let points = 0;
    if (meta.CurveCount !== doc.Curves.length || meta.Loop !== def.loop || meta.Duration !== def.duration) motionOk = false;
    for (const curve of doc.Curves) {
      const seg = (curve.Segments.length - 2) / 3;
      if (!Number.isInteger(seg) || seg < 1) motionOk = false;
      segments += seg;
      points += seg + 1;
      motionIds.add(curve.Id);
      for (let index = 2; index < curve.Segments.length; index += 3) {
        if (curve.Segments[index] !== 0) motionOk = false; // 线性段类型 0
      }
      const prev = curve.Segments.slice(2).filter((_, i) => i % 3 === 1).map(Number);
      const times = curve.Segments.slice(3).filter((_, i) => i % 3 === 0).map(Number);
      if (times.some((t, i) => i > 0 && t <= times[i - 1])) motionOk = false;
      if (def.loop) {
        const first = Number(curve.Segments[1]);
        const last = Number(curve.Segments[curve.Segments.length - 1]);
        if (Math.abs(first - last) > 1e-6) motionOk = false; // 循环缝
      }
      if (prev.some((v) => !Number.isFinite(v) || Math.abs(v) > 32)) motionOk = false;
    }
    if (meta.TotalSegmentCount !== segments || meta.TotalPointCount !== points) motionOk = false;
  }
  ok(motionOk, '2 个飞行 motion3 源合法（线性段/计数/时长/Loop/循环缝/幅度）');
  ok(['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ', 'ParamBreath']
    .every((id) => motionIds.has(id)), '飞行驱动头/身角度与呼吸（物理链输入）；尾/呆毛/飘带/流苏/手臂靠 ParamWind* 跟随');
  ok(['ParamWindTail', 'ParamWindAhoge', 'ParamWindKnot', 'ParamWindTassel', 'ParamWindWaist', 'ParamWindArmL', 'ParamWindArmR']
    .every((id) => motionIds.has(id)), '飞行驱动 S2 的 7 个微风输入参数（尾巴/呆毛/中国结/流苏/飘带/手臂）');
  ok(!['ParamArmLSwing', 'ParamArmRSwing', 'ParamRibbonSway', 'P_tail6_tail_1_1', 'P_ahoge19_front_hair_ahoge_25_1']
    .some((id) => motionIds.has(id)), '飞行 motion 不写物理输出参数（不抢 S2 的物理链）');
}

// ── 3. 运行期模型/皮肤（有才验；新装机器跳过）────────────────────────────────
{
  const modelDir = path.join(ROOT, 'data', 'pet', 'models', 'genzai-v4');
  const skinFile = path.join(ROOT, 'data', 'pet', 'skins', 'genzai-v4', 'skin.json');
  const model3File = path.join(modelDir, 'v4-final.model3.json');
  if (!fs.existsSync(model3File) || !fs.existsSync(skinFile)) {
    ok(true, '未装运行期 genzai-v4 模型/皮肤 → 跳过运行期交叉校验（源/解释器/宿主断言已覆盖）');
  } else {
    const model3 = JSON.parse(fs.readFileSync(model3File, 'utf8'));
    const names = (model3.FileReferences.Expressions || []).map((item) => item.Name);
    ok(EXPR_IDS.every((id) => names.includes(id)), '运行期 model3 注册了 8 个夸张表情（Expressions）');
    ok(['smile', 'sad', 'angry', 'surprised', 'shy', 'sleepy', 'gloom'].every((name) => names.includes(name)),
      '既有 7 个 exp3 表情仍注册（没被覆盖/删除）');
    ok(EXPR_IDS.every((id) => {
      const entry = model3.FileReferences.Expressions.find((item) => item.Name === id);
      return entry && fs.existsSync(path.join(modelDir, entry.File));
    }), '运行期 model3 的 8 个表达式文件都存在');
    ok(model3.FileReferences.Motions.fly && model3.FileReferences.Motions['fly-hover']
      && model3.FileReferences.Motions.fly[0].File === 'v4-final.actFly.motion3.json'
      && model3.FileReferences.Motions['fly-hover'][0].File === 'v4-final.actFlyHover.motion3.json',
      '运行期 model3 的 fly / fly-hover Motions 组指向飞行文件');
    ok(model3.FileReferences.Moc === 'v4-final.moc3' && model3.FileReferences.Physics === 'v4-final.physics3.json',
      'model3 仍指向原 moc3/physics3（S2 的 rig/物理未动）');
    for (const id of ['idle', 'walk', 'run', 'stare', 'expr-smile', 'expr-angry']) {
      if (id === 'stare') continue;
      if (!model3.FileReferences.Motions[id]) ok(false, `运行期 model3 既有 Motions 遗失：${id}`);
    }
    // cdi3 参数存在性 + 文件与源一致
    const cdi = JSON.parse(fs.readFileSync(path.join(modelDir, 'v4-final.cdi3.json'), 'utf8'));
    const paramIds = new Set((cdi.Parameters || []).map((p) => String(p.Id)));
    let paramsOk = true;
    for (const id of EXPR_IDS) {
      const src = fs.readFileSync(path.join(SRC, 'expressions', `v4-final.${id}.exp3.json`), 'utf8');
      const dst = path.join(modelDir, `v4-final.${id}.exp3.json`);
      if (!fs.existsSync(dst) || fs.readFileSync(dst, 'utf8') !== src) paramsOk = false;
      for (const p of JSON.parse(src).Parameters) if (!paramIds.has(p.Id)) paramsOk = false;
    }
    ok(paramsOk, '运行期 exp3 与源一致，且参数 id 都存在于模型 cdi3');
    for (const f of ['actFly', 'actFlyHover']) {
      const src = fs.readFileSync(path.join(SRC, 'motions', `v4-final.${f}.motion3.json`), 'utf8');
      const dst = path.join(modelDir, `v4-final.${f}.motion3.json`);
      if (!fs.existsSync(dst) || fs.readFileSync(dst, 'utf8') !== src) ok(false, `运行期 ${f} motion 与源不一致`);
    }
    ok(true, '运行期 fly 两个 motion3 与源一致');
    const skin = JSON.parse(fs.readFileSync(skinFile, 'utf8'));
    ok(EXPR_IDS.every((id) => skin.expressions && skin.expressions[id] === id),
      'genzai-v4 皮肤：8 个夸张表情都映射到同名 pro 表达式');
    ok(skin.actions && skin.actions.fly && skin.actions.fly.live2d === 'fly'
      && skin.actions['fly-hover'] && skin.actions['fly-hover'].live2d === 'fly-hover',
      'genzai-v4 皮肤：fly / fly-hover 动作映射到 Live2D motion');
    ok(skin.hybrid && skin.hybrid.actions && skin.hybrid.actions.fly === 'live2d'
      && skin.hybrid.actions['fly-hover'] === 'live2d',
      'genzai-v4 皮肤：fly / fly-hover 的 hybrid 路由 = live2d');
    ok(skin.actions.idle && skin.actions.idle.live2d === 'idle' && skin.actions.walk && skin.actions.sleep,
      'genzai-v4 既有动作映射仍在（idle/walk/sleep）');
  }
}

// ── 4. 动作链解释器（纯逻辑）─────────────────────────────────────────────────
{
  const doc = chainCore.getDefaultChainDoc();
  ok(chainCore.validateChainDoc(doc).length === 0, '内置链文档校验通过', chainCore.validateChainDoc(doc).join('；'));
  ok(doc.chains.map((c) => c.id).join(',') === 'desk-corner-rice,wake-greet-sit,pro-fly-hover',
    '内置 3 条链：S3 两条 flash 链 + S4 pro 链');
  ok(chainCore.chainMotionIds(doc).includes('chain:desk-corner-rice') && chainCore.chainMotionIds(doc).includes('chain:pro-fly-hover'),
    'pose motion=chain:<id> 形式齐全');
  ok(POSE_MOTIONS.includes('chain:desk-corner-rice') && POSE_MOTIONS.includes('fly-hover')
    && ACT_MOTIONS.includes('fly') && ACT_MOTIONS.includes('eat-rice') && ACT_MOTIONS.includes('basin-lift'),
    '宿主 motion 列表含 fly/fly-hover/eat-rice/basin-lift 与 chain:<id>');
  ok(HOME_PET_ACTIONS.length === 16 && HOME_PET_ACTIONS.includes('computer'), 'home_pet 动作面 16 个（P71-S5 加 form 切形态；P71-S9 加 computer 报任务进度；不加新工具）');

  // S3 的 chains.json 直接喂解释器（证明按契约实现，不依赖内置副本）
  const s3File = path.join(ROOT, 'assets', 'pet-character', 'flash', 'rig', 'chains.json');
  if (!fs.existsSync(s3File)) {
    ok(true, '未找到 S3 chains.json 源 → 跳过 S3 文档互通校验');
  } else {
    const s3 = JSON.parse(fs.readFileSync(s3File, 'utf8'));
    const errors = chainCore.validateChainDoc(s3);
    ok(errors.length === 0, 'S3 chains.json 通过解释器校验（契约兼容）', errors.slice(0, 3).join('；'));
    for (const id of ['desk-corner-rice', 'wake-greet-sit']) {
      const builtIn = doc.chains.find((c) => c.id === id);
      const source = (s3.chains || []).find((c) => c.id === id);
      ok(Boolean(builtIn && source) && JSON.stringify(canonical(builtIn)) === JSON.stringify(canonical(source)),
        `内置链 ${id} 与 S3 chains.json 逐字段一致`);
    }
    // 跑完 S3 第一条链（walk→fly→basin→eat-rice→idle）
    let t = 0;
    const events = [];
    const interp = chainCore.createChainInterpreter({ doc: s3, now: () => t, hooks: { onEvent: (evt) => events.push(evt.type) } });
    const started = interp.start('desk-corner-rice', {
      form: 'flash', availableActions: ['walk', 'fly', 'basin-lift', 'eat-rice', 'idle'],
    });
    ok(started.ok === true, 'S3 desk-corner-rice 启动成功（flash 形态 + 动作齐全）');
    t = 1000;
    interp.notify({ type: 'positionReached', now: t });
    ok(interp.status(t).stepId === 'takeoff-fly-land', 'positionReached → 进入飞行步');
    t = 1500;
    interp.notify({ type: 'actionEnd', now: t });
    ok(interp.status(t).stepId === 'lift-basin', 'actionEnd（fly 播完）→ 进入端盆步');
    t = 1600;
    interp.notify({ type: 'actionEnd', now: t });
    ok(interp.status(t).stepId === 'eat-rice', 'actionEnd（盆举好）→ 进入吃白饭步');
    t = 2000;
    interp.advance(t);
    ok(interp.status(t).stepId === 'eat-rice', '吃白饭 4.2 秒未到 → 仍在同一步');
    t = 2000 + 4200;
    interp.advance(t);
    ok(interp.status(t).stepId === 'back-to-idle', 'elapsedMs 4200 → 进入回待机步');
    t += 1200;
    interp.advance(t);
    ok(interp.isActive() === false && events.filter((x) => x === 'chain-end').length === 1,
      '最后一步 elapsedMs 1200 → chain-end，且只结束一次');
  }

  // 形态不符 / 未知 / 动作不可用 / 串行
  {
    const interp = chainCore.createChainInterpreter({ doc, now: () => 0 });
    const wrongForm = interp.start('desk-corner-rice', { form: 'pro', availableActions: ['walk', 'fly', 'basin-lift', 'eat-rice', 'idle'] });
    ok(wrongForm.ok === false && wrongForm.code === 'PET_CHAIN_FORM_MISMATCH', '形态不符 → PET_CHAIN_FORM_MISMATCH');
    const unknown = interp.start('no-such-chain', { form: 'pro' });
    ok(unknown.ok === false && unknown.code === 'PET_CHAIN_UNKNOWN' && /desk-corner-rice/.test(unknown.hint || ''),
      '未知链 → PET_CHAIN_UNKNOWN + 可用链 hint');
    const missing = interp.start('desk-corner-rice', { form: 'flash', availableActions: ['walk', 'fly'] });
    ok(missing.ok === false && missing.code === 'PET_CHAIN_ACTION_UNAVAILABLE' && missing.action === 'basin-lift',
      '缺动作 → PET_CHAIN_ACTION_UNAVAILABLE（启动前逐项校验，不跑一半才炸）');
    const started = interp.start('pro-fly-hover', { form: 'pro', availableActions: ['fly', 'fly-hover', 'idle'] });
    const busy = interp.start('pro-fly-hover', { form: 'pro', availableActions: ['fly', 'fly-hover', 'idle'] });
    ok(started.ok === true && busy.ok === false && busy.code === 'PET_CHAIN_BUSY', '同一时间只跑一条链（PET_CHAIN_BUSY）');
  }

  // 通用小链工厂
  function miniChain(extra = {}) {
    return {
      schema: 1,
      common: { serial: true, maxTotalMs: 60000, interruptOn: [], onError: 'stop-and-form-fallback' },
      chains: [{
        id: 'mini', form: 'pro', interruptible: extra.interruptible !== false, timeoutMs: extra.timeoutMs || 5000, returnTo: 'pro',
        steps: extra.steps || [{
          id: 'only', action: 'idle', until: { type: 'interrupt' }, timeoutMs: 0,
        }],
      }],
    };
  }
  {
    // 步超时
    let t = 0;
    const interp = chainCore.createChainInterpreter({ doc: miniChain(), now: () => t });
    interp.start('mini', { form: 'pro', availableActions: ['idle'] });
    t = 7000;
    const result = interp.advance(t);
    ok(result.active === false && result.code === 'PET_CHAIN_TIMEOUT', '链超时 → chain-end timeout / PET_CHAIN_TIMEOUT');
  }
  {
    // 链总超时 + 步骤无 timeout
    let t = 0;
    const interp = chainCore.createChainInterpreter({
      doc: miniChain({ timeoutMs: 500, steps: [{ id: 'only', action: 'idle', until: { type: 'interrupt' } }] }),
      now: () => t,
    });
    interp.start('mini', { form: 'pro', availableActions: ['idle'] });
    t = 600;
    const result = interp.advance(t);
    ok(result.active === false && result.reason === 'timeout', '步骤无超时：总超时仍能收口');
  }
  {
    // 步超时（显式）
    let t = 0;
    const interp = chainCore.createChainInterpreter({
      doc: miniChain({ timeoutMs: 99999, steps: [{ id: 'only', action: 'idle', until: { type: 'elapsedMs', ms: 5000 }, timeoutMs: 1000 }] }),
      now: () => t,
    });
    interp.start('mini', { form: 'pro', availableActions: ['idle'] });
    t = 1200;
    const result = interp.advance(t);
    ok(result.active === false && result.code === 'PET_CHAIN_STEP_TIMEOUT', '步超时 → PET_CHAIN_STEP_TIMEOUT');
  }
  {
    // wait 最少等待
    let t = 0;
    const interp = chainCore.createChainInterpreter({
      doc: miniChain({ timeoutMs: 5000, steps: [{ id: 'only', action: 'idle', wait: 500, until: { type: 'elapsedMs', ms: 100 }, timeoutMs: 2000 }] }),
      now: () => t,
    });
    interp.start('mini', { form: 'pro', availableActions: ['idle'] });
    t = 200;
    interp.advance(t);
    ok(interp.isActive() === true, 'wait 未到 → 不提前完成');
    t = 700;
    const result = interp.advance(t);
    ok(result.active === false && result.reason === 'done', 'wait 到且 elapsed 已过 → done');
  }
  {
    // 打断（含 ifCancelled）
    let t = 0;
    const doc2 = miniChain({
      timeoutMs: 5000,
      steps: [
        { id: 'a', action: 'idle', until: { type: 'elapsedMs', ms: 10 } },
        { id: 'b', action: 'idle', until: { type: 'elapsedMs', ms: 9999 }, ifCancelled: { action: 'idle', returnTo: 'pro' } },
      ],
    });
    const interp = chainCore.createChainInterpreter({ doc: doc2, now: () => t });
    interp.start('mini', { form: 'pro', availableActions: ['idle'] });
    t = 20;
    interp.advance(t);
    const cancelled = interp.interrupt('user-drag');
    ok(cancelled.ok === true && cancelled.reason === 'interrupted' && cancelled.interruptReason === 'user-drag'
      && cancelled.ifCancelled && cancelled.ifCancelled.action === 'idle' && cancelled.returnTo === 'pro',
      '打断 → chain-end interrupted + 当前步 ifCancelled/returnTo');
    const idle = interp.interrupt('user-drag');
    ok(idle.ok === false && idle.code === 'PET_CHAIN_IDLE', '没在跑时打断 → PET_CHAIN_IDLE（幂等失败）');
  }
  {
    // 不可打断链：普通打断被忽略，硬打断（timeout）仍可
    let t = 0;
    const interp = chainCore.createChainInterpreter({ doc: miniChain({ interruptible: false, timeoutMs: 99999 }), now: () => t });
    interp.start('mini', { form: 'pro', availableActions: ['idle'] });
    const ignored = interp.interrupt('user-drag');
    ok(ignored.ok === false && ignored.code === 'PET_CHAIN_LOCKED' && interp.isActive() === true,
      'interruptible=false：普通打断被忽略（不假装打断）');
    const hard = interp.interrupt('timeout');
    ok(hard.ok === true && hard.reason === 'interrupted', '硬打断（timeout）仍能收口');
  }
  {
    // 陈旧事件 / 位置事件
    let t = 0;
    const interp = chainCore.createChainInterpreter({
      doc: miniChain({ steps: [{ id: 'a', action: 'idle', until: { type: 'positionReached' }, timeoutMs: 1000 }] }),
      now: () => t,
    });
    interp.start('mini', { form: 'pro', availableActions: ['idle'] });
    const stale = interp.notify({ type: 'actionEnd', stepIndex: 5, now: t });
    ok(stale.ok === false && stale.code === 'PET_CHAIN_STALE_EVENT', '带错误 stepIndex 的结束事件被忽略');
    const unknownEvent = interp.notify({ type: 'whatever', now: t });
    ok(unknownEvent.ok === false && unknownEvent.code === 'PET_CHAIN_EVENT_UNKNOWN', '未知事件类型被拒绝');
    const reached = interp.notify({ type: 'positionReached', now: 100 });
    ok(reached.active === false && reached.reason === 'done', 'positionReached → 最后一步 done');
  }
}

// ── 4b. 接线器 chain-runner（假定时器/假移动；主进程侧逻辑的可测部分）────────────
{
  function makeRunner(extra = {}) {
    const scenes = [];
    const moves = [];
    const finished = [];
    let runner = null;
    runner = chainRunner.createChainRunner({
      doc: extra.doc || chainCore.getDefaultChainDoc(),
      now: () => extra.clock ? extra.clock() : 0,
      onScene: (scene) => scenes.push(scene),
      onMove: (move) => {
        moves.push(move);
        if (typeof extra.onMove === 'function') return extra.onMove(move);
        return { ok: true };
      },
      onFinish: (evt) => finished.push(evt),
      log: () => {},
    });
    return { runner, scenes, moves, finished };
  }
  {
    // flash 链：walk（移动到达）→ fly（actionEnd）→ basin-lift → eat-rice（4.2s）→ idle（1.2s）
    let clock = 0;
    const h = makeRunner({ clock: () => clock });
    const started = h.runner.start('desk-corner-rice', {
      form: 'flash', availableActions: ['walk', 'fly', 'basin-lift', 'eat-rice', 'idle'], endedCount: 0, now: 0,
    });
    ok(started.ok === true && h.scenes[0] === 'action:walk' && h.moves.length === 1 && h.moves[0].mode === 'walk',
      'runner：第一步发 action:walk 并请求 walk 移动（anchor 由主进程解析）');
    clock = 500;
    h.runner.tick(clock, { endedCount: 0 });
    ok(h.scenes.length === 1 && h.runner.isActive() === true, 'runner：移动未到 → 停在 walk 步（循环动作不靠 ended）');
    h.runner.moveReached();
    h.runner.tick(clock, { endedCount: 0 });
    ok(h.scenes[1] === 'action:fly' && h.moves.length === 1,
      'runner：moveReached → 进入 fly 步（2D 飞行位移本轮不请求移动，只播动作）');
    clock = 700;
    h.runner.tick(clock, { endedCount: 1 }); // fly one-shot 播完（帧包 ended +1）
    ok(h.scenes[2] === 'action:basin-lift', 'runner：帧包 ended 计数 +1 → actionEnd → basin-lift');
    clock = 800;
    h.runner.tick(clock, { endedCount: 2 });
    ok(h.scenes[3] === 'action:eat-rice', 'runner：ended 再 +1 → eat-rice');
    clock = 800 + 4200;
    h.runner.tick(clock, { endedCount: 2 });
    ok(h.scenes[4] === 'action:idle', 'runner：eat-rice elapsedMs 4200 → idle');
    clock += 1200;
    h.runner.tick(clock, { endedCount: 2 });
    ok(h.finished.length === 1 && h.finished[0].reason === 'done' && h.runner.isActive() === false,
      'runner：最后一步完成 → onFinish(done)，链结束');
    ok(h.scenes.join('|') === 'action:walk|action:fly|action:basin-lift|action:eat-rice|action:idle',
      'runner：整条链的动作序列正确');
  }
  {
    // 拖拽打断
    let clock = 0;
    const h = makeRunner({ clock: () => clock });
    h.runner.start('pro-fly-hover', { form: 'pro', availableActions: ['fly', 'fly-hover', 'idle'], endedCount: 0, now: 0 });
    clock = 200;
    h.runner.tick(clock, { blocked: 'drag' });
    ok(h.finished.length === 1 && h.finished[0].reason === 'interrupted' && h.finished[0].interruptReason === 'user-drag'
      && h.runner.isActive() === false, 'runner：drag → 打断链，interruptReason=user-drag');
    ok(h.scenes.length === 1, 'runner：打断后不再发新动作');
  }
  {
    const blockers = [
      ['menu', 'menu-open'], ['lock', 'lock-screen'], ['fullscreen', 'fullscreen'],
      ['focus', 'focus-mode'], ['whale', 'form-change'], ['hidden', 'hidden'], ['quiet', 'quiet'],
    ];
    let allOk = true;
    for (const [blocked, expected] of blockers) {
      const h = makeRunner({ clock: () => 0 });
      h.runner.start('pro-fly-hover', { form: 'pro', availableActions: ['fly', 'fly-hover', 'idle'], endedCount: 0, now: 0 });
      h.runner.tick(100, { blocked });
      if (!(h.finished.length === 1 && h.finished[0].interruptReason === expected)) allOk = false;
    }
    ok(allOk, 'runner：菜单/锁屏/全屏/专注/鲸鱼/隐藏/安静 → 对应打断原因（S3 interruptOn 同口径）');
  }
  {
    // 移动起不来 → 明确失败
    const h = makeRunner({ clock: () => 0, onMove: () => ({ ok: false, reason: 'move-blocked' }) });
    h.runner.start('desk-corner-rice', {
      form: 'flash', availableActions: ['walk', 'fly', 'basin-lift', 'eat-rice', 'idle'], endedCount: 0, now: 0,
    });
    h.runner.tick(50, { endedCount: 0 });
    ok(h.finished.length === 1 && h.finished[0].reason === 'interrupted' && h.finished[0].interruptReason === 'move-blocked',
      'runner：移动起不来 → 链打断（move-blocked，不假装走到）');
  }
  {
    // 自定义链：fly + positionReached → 本轮如实失败（S5 才做 2D 飞行位移）
    const doc = {
      schema: 1,
      common: { serial: true, maxTotalMs: 10000 },
      chains: [{
        id: 'fly-pos', form: 'flash', steps: [{
          id: 'fly-to', action: 'fly', move: { mode: 'fly', to: { anchor: 'desk-right-corner' } },
          until: { type: 'positionReached' }, timeoutMs: 2000,
        }],
      }],
    };
    const h = makeRunner({ clock: () => 0, doc });
    h.runner.start('fly-pos', { form: 'flash', availableActions: ['fly'], endedCount: 0, now: 0 });
    h.runner.tick(50, { endedCount: 0 });
    ok(h.moves.length === 0 && h.finished.length === 1 && h.finished[0].interruptReason === 'error',
      'runner：fly+positionReached 本轮明确失败（2D 飞行位移留给 S5，不假装飞到了）');
  }
  {
    // 串行 + 打断幂等
    const h = makeRunner({ clock: () => 0 });
    const started = h.runner.start('pro-fly-hover', { form: 'pro', availableActions: ['fly', 'fly-hover', 'idle'], endedCount: 0, now: 0 });
    const busy = h.runner.start('pro-fly-hover', { form: 'pro', availableActions: ['fly', 'fly-hover', 'idle'], endedCount: 0, now: 0 });
    ok(started.ok === true && busy.ok === false && busy.code === 'PET_CHAIN_BUSY', 'runner：一次只跑一条链');
    ok(h.runner.interrupt('override').ok === true && h.finished.length === 1 && h.finished[0].reason === 'interrupted',
      'runner：interrupt 直接收口并回调 onFinish');
    ok(h.runner.interrupt('override').ok === false, 'runner：结束后再打断幂等失败');
    h.runner.tick(100, { endedCount: 0 });
    ok(h.finished.length === 1, 'runner：结束后的 tick 不再回调/乱发场景');
  }
}

// ── 5. 共用表情特效层（假 ctx）───────────────────────────────────────────────
{
  function mockCtx() {
    const calls = [];
    const ctx = new Proxy({}, {
      get(_target, key) {
        if (key === 'calls') return calls;
        return (...args) => { calls.push([String(key), JSON.stringify(args)]); };
      },
      set(_target, key, value) {
        calls.push([`set:${String(key)}`, JSON.stringify(value)]);
        return true;
      },
    });
    return { ctx, calls };
  }
  let allDraw = true;
  let nan = false;
  for (const name of fx.FX_NAMES) {
    const { ctx, calls } = mockCtx();
    const drew = fx.drawFx(ctx, name, { width: 300, height: 340, elapsedMs: 600, durationMs: 4000, faceY: 0.39 });
    if (drew !== true || calls.length < 10) allDraw = false;
    if (calls.some(([, args]) => args.includes('null') || args.includes('NaN'))) nan = true;
  }
  ok(allDraw, '8 个特效都真的画东西（假 ctx 记录到 ≥10 个绘制调用）');
  ok(!nan, '特效绘制参数没有 NaN/null 泄漏到 Path 调用');
  {
    const { ctx, calls } = mockCtx();
    ok(fx.drawFx(ctx, 'no-such-fx', { width: 300, height: 340, elapsedMs: 500 }) === false && calls.length === 0,
      '未知特效名不画（返回 false）');
    ok(fx.drawFx(ctx, 'cry', { width: 300, height: 340, elapsedMs: 0, durationMs: 4000 }) === false,
      '特效起始瞬间 alpha=0 不画（淡入）');
  }
  {
    const a = mockCtx();
    const b = mockCtx();
    fx.drawFx(a.ctx, 'rage', { width: 300, height: 340, elapsedMs: 600, durationMs: 4000, reducedMotion: true, faceY: 0.39 });
    fx.drawFx(b.ctx, 'rage', { width: 300, height: 340, elapsedMs: 800, durationMs: 4000, reducedMotion: true, faceY: 0.39 });
    ok(JSON.stringify(a.calls) === JSON.stringify(b.calls), 'reduced-motion：固定帧不随时间抖动（两次不同时刻绘制一致）');
    const c = mockCtx();
    const d = mockCtx();
    fx.drawFx(c.ctx, 'rage', { width: 300, height: 340, elapsedMs: 600, durationMs: 4000, reducedMotion: false, faceY: 0.39 });
    fx.drawFx(d.ctx, 'rage', { width: 300, height: 340, elapsedMs: 800, durationMs: 4000, reducedMotion: false, faceY: 0.39 });
    ok(JSON.stringify(c.calls) !== JSON.stringify(d.calls), '非 reduced-motion：同一特效随时间动（有动画）');
  }
  {
    const layer = fx.createFxLayer();
    ok(layer.set('cry', 1000, 0) === true && layer.name(0) === 'cry' && layer.active(500) === true, '特效层 set/active');
    const { ctx, calls } = mockCtx();
    ok(layer.draw(ctx, { at: 500, width: 300, height: 340 }) === true && calls.length > 0, '特效层 draw 到秒前会画');
    ok(layer.draw(ctx, { at: 1000, width: 300, height: 340 }) === false && layer.name(1000) === '', '到秒后自动过期（不再画）');
    ok(layer.set('nope', 1000, 0) === false && layer.active(0) === false, '未知特效清空当前状态');
    layer.set('laugh', 1000, 0);
    layer.set('laugh', 400, 500);
    ok(layer.name(800) === 'laugh' && layer.name(950) === '', '重复 set 以新一次为准（时长重新计时）');
  }
}

// ── 6. 宿主 home_pet：表情/动作/链路由（pro-hybrid / flash-frame / 无皮肤 frame）──
{
  const dir = tempDir('genzai-pet-s4-host-');
  const license = { name: 'project', commercialUse: true, attribution: 'test fixture', sources: [] };
  const proSkin = {
    schema: 2, id: 's4-pro', name: 'S4 pro 测试', license,
    backends: { frame: { pack: 's4-pro-pack' }, live2d: { model3: 'pro.model3.json', scale: 1 } },
    ground: { feetOffset: 0, modelHeight: 340 }, hit: { maskSize: 256, parts: ['head', 'body'] },
    actions: { idle: { frame: 'idle', live2d: 'idle' }, fly: { live2d: 'fly' }, 'fly-hover': { live2d: 'fly-hover' } },
    expressions: {
      smile: 'smile', laugh: 'laugh', cry: 'cry', rage: 'rage', faint: 'faint',
      star: 'star', aggrieved: 'aggrieved', speechless: 'speechless', soul: 'soul',
    },
    transition: { ms: 120, style: 'fade' }, fallback: 'frame',
    hybrid: { actions: { idle: 'live2d', fly: 'live2d', 'fly-hover': 'live2d' }, expressions: 'live2d' },
  };
  const flashSkin = {
    schema: 2, id: 's4-flash', name: 'S4 flash 测试', license,
    backends: { frame: { pack: 's4-flash-pack' } },
    ground: { feetOffset: 332, modelHeight: 331 }, hit: { maskSize: 256, parts: ['head', 'body'] },
    actions: { idle: { frame: 'idle' }, walk: { frame: 'walk' } },
    expressions: {
      smile: 'expr-smile', sleepy: 'expr-sleepy', shocked: 'expr-shocked', angry: 'expr-angry',
      thinking: 'expr-thinking', blush: 'expr-blush', star: 'expr-smile',
    },
    transition: { ms: 120, style: 'fade' }, fallback: 'frame',
  };
  const proManifest = {
    schema: 1, id: 's4-pro-pack', actions: [{ id: 'idle', file: 'idle.webm', loop: true }], expressions: {},
  };
  const flashManifest = {
    schema: 1, id: 's4-flash-pack',
    actions: [
      { id: 'idle', file: 'idle.webm', loop: true }, { id: 'walk', file: 'walk.webm', loop: true },
      { id: 'fly', file: 'fly.webm', oneShot: true }, { id: 'fly-hover', file: 'fly-hover.webm', loop: true },
      { id: 'basin-lift', file: 'basin-lift.webm', oneShot: true }, { id: 'eat-rice', file: 'eat-rice.webm', loop: true },
      { id: 'expr-smile', file: 'expr-smile.webm', loop: true }, { id: 'expr-sleepy', file: 'expr-sleepy.webm', loop: true },
      { id: 'expr-shocked', file: 'expr-shocked.webm', loop: true }, { id: 'expr-angry', file: 'expr-angry.webm', loop: true },
      { id: 'expr-thinking', file: 'expr-thinking.webm', loop: true }, { id: 'expr-blush', file: 'expr-blush.webm', loop: true },
    ],
    expressions: {
      smile: 'expr-smile', sleepy: 'expr-sleepy', shocked: 'expr-shocked',
      angry: 'expr-angry', thinking: 'expr-thinking', blush: 'expr-blush',
    },
  };
  writeJson(path.join(dir, 'pet', 'skins', 's4-pro', 'skin.json'), proSkin);
  writeJson(path.join(dir, 'pet', 'skins', 's4-flash', 'skin.json'), flashSkin);
  writeJson(path.join(dir, 'pet', 'packs', 's4-pro-pack', 'manifest.json'), proManifest);
  writeJson(path.join(dir, 'pet', 'packs', 's4-flash-pack', 'manifest.json'), flashManifest);
  // 皮肤白名单/normalize 检查（新动作/新表情/逐项 route 都进归一结果）
  const normalizedPro = normalizeSkinManifest(proSkin);
  ok(normalizedPro.ok === true && normalizedPro.skin.actions.fly.live2d === 'fly'
    && normalizedPro.skin.expressions.laugh === 'laugh' && normalizedPro.skin.hybrid.actions.fly === 'live2d',
    'normalizeSkinManifest 接受新动作 fly/fly-hover 与新表情 laugh（旧字段不变）');
  const routeSkin = normalizeSkinManifest({ ...proSkin, hybrid: { ...proSkin.hybrid, expressionRoutes: { laugh: 'frame', soul: 'off' } } });
  ok(routeSkin.ok === true && routeSkin.skin.hybrid.expressionRoutes.laugh === 'frame'
    && routeSkin.skin.hybrid.expressionRoutes.soul === 'off',
    'hybrid.expressionRoutes 允许新夸张表情 id（逐项回落）');

  let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
  writePetSettings(dir, { quiet: { enabled: false, from: '23:00', to: '08:00' }, talk: { proactive: false }, eyes: { summaryIntervalMs: 60000 } });
  function harness({ stateDir, backend = 'hybrid', activeSkinId = 's4-pro', running = true } = {}) {
    const sup = { ok: true, ready: true, character: { id: 'c1', name: '小鲸鱼' }, main: { running: true, waiting: true }, work: {}, paint: {} };
    const desktop = {
      stateForPage: () => ({ ok: true, focus: false, fullscreen: false, last: null }),
      desktopBriefSnapshot: () => ({ ok: false, code: 'PET_FOREGROUND_EMPTY' }),
    };
    const petApi = { setPhase: () => {}, setPetState: () => {}, menuReport: () => ({ idleMs: 0, backend, activeSkinId, skinId: activeSkinId }) };
    const brain = createPetBrainService({
      stateDir, petRuntime: { status: () => ({ running, position: { x: 10, y: 20 }, installed: true, model: { backend: 'placeholder' } }) },
      petChat: { emit: () => {} }, petDesktop: desktop, gateEvents: { snapshot: () => ({ events: [] }) },
      getSupervisor: () => ({ status: () => sup, mainStatus: () => sup.main }),
      getPetApi: () => petApi, now: () => clock, pluginLog: () => {}, desktopDir: '',
    });
    return brain;
  }
  const pro = harness({ stateDir: dir, backend: 'hybrid', activeSkinId: 's4-pro' });
  let a = pro.homePet({ action: 'expression', expression: 'laugh', seconds: 4 });
  ok(a.ok === true && a.mode === 'live2d' && a.degraded === false && a.expression === 'laugh' && a.fx === 'laugh'
    && a.directive?.kind === 'expression' && a.directive?.expression === 'laugh' && a.directive?.fx === 'laugh',
    'pro(hybrid)：laugh → live2d 真表情 + fx（degraded=false）');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'expression', expression: 'star', seconds: 4 });
  ok(a.ok === true && a.mode === 'live2d' && a.expression === 'star' && a.fx === 'star',
    'pro(hybrid)：star（旧语义∩夸张8）走 live2d 新 exp3 + fx，不被当帧包拒绝');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'expression', expression: '大笑', seconds: 4 });
  ok(a.ok === true && a.expression === 'laugh' && a.directive?.expression === 'laugh', '中文别名「大笑」归一成 laugh');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'expression', expression: 'soul', seconds: 4 });
  ok(a.ok === true && a.mode === 'live2d' && a.expression === 'soul' && a.fx === 'soul',
    'pro(hybrid)：soul → live2d + fx');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'expression', expression: 'blush', seconds: 4 });
  ok(a.ok === true && a.mode === 'live2d' && a.expression === 'blush', 'pro(hybrid)：旧语义 blush 仍按 live2d 走（不回归）');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'expression', expression: 'wat', seconds: 4 });
  ok(a.ok === false && a.code === 'PET_EXPRESSION', '未知表情仍是 PET_EXPRESSION（不被当成 unsupported）');
  a = pro.homePet({ action: 'expression', expression: 'speechless', seconds: 4 });
  ok(a.ok === true && a.directive?.fx === 'speechless', 'pro(hybrid)：speechless 可下发');
  pro.ackDirective(a.directive.id);
  clock += 6000;

  // 动作 id
  a = pro.homePet({ action: 'pose', motion: 'fly', seconds: 4 });
  ok(a.ok === true && a.directive?.kind === 'pose' && a.directive?.motion === 'fly' && a.mode === 'hybrid',
    'home_pet pose motion=fly → pose 指令（hybrid 模式标记）');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'act', motion: 'fly-hover', seconds: 4 });
  ok(a.ok === true && a.directive?.kind === 'act' && a.directive?.motion === 'fly-hover', 'home_pet act motion=fly-hover → act 指令');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'act', motion: 'eat-rice', seconds: 4 });
  ok(a.ok === true && a.directive?.kind === 'act' && a.directive?.motion === 'eat-rice', 'home_pet act motion=eat-rice 可下发');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'pose', motion: 'chain:pro-fly-hover', seconds: 4 });
  ok(a.ok === true && a.directive?.kind === 'chain' && a.directive?.chain === 'pro-fly-hover', 'pose chain:pro-fly-hover → chain 指令');
  pro.ackDirective(a.directive.id);
  clock += 6000;
  a = pro.homePet({ action: 'pose', motion: 'chain:no-such' });
  ok(a.ok === false && a.code === 'PET_MOTION', '未知 chain:<id> → PET_MOTION（hint 含链名）');
  a = pro.homePet({ action: 'pose', motion: 'no-such-motion' });
  ok(a.ok === false && a.code === 'PET_MOTION', '未知动作仍是 PET_MOTION');

  // flash（frame）路由
  const flash = harness({ stateDir: dir, backend: 'frame', activeSkinId: 's4-flash' });
  clock += 6000;
  a = flash.homePet({ action: 'expression', expression: 'laugh', seconds: 3 });
  ok(a.ok === true && a.mode === 'frame-expression' && a.degraded === true && a.expression === 'laugh' && a.fx === 'laugh'
    && a.directive?.kind === 'expression' && a.directive?.expression === 'laugh' && a.directive?.fx === 'laugh',
    'flash(frame)：laugh → 基础表情 + fx，degraded=true（8 夸张美术待 S3 返工）');
  flash.ackDirective(a.directive.id);
  clock += 6000;
  a = flash.homePet({ action: 'expression', expression: 'star', seconds: 3 });
  ok(a.ok === true && a.mode === 'frame-expression' && a.degraded === true && a.fx === 'star',
    'flash(frame)：star → 基础表情 smile + fx（不再被旧 star 不支持规则误杀）');
  flash.ackDirective(a.directive.id);
  clock += 6000;
  a = flash.homePet({ action: 'expression', expression: 'blush', seconds: 3 });
  ok(a.ok === true && a.mode === 'frame-expression' && a.degraded === false && a.expression === 'blush',
    'flash(frame)：blush → 真帧包表情（不回归旧帧包拒绝）');
  flash.ackDirective(a.directive.id);
  clock += 6000;
  a = flash.homePet({ action: 'expression', expression: 'question', seconds: 3 });
  ok(a.ok === true && a.mode === 'frame-approx' && a.degraded === true, 'flash(frame)：无映射旧语义仍走 frame-approx/degraded');
  flash.ackDirective(a.directive.id);
  clock += 6000;
  a = flash.homePet({ action: 'expression', expression: 'speechless', seconds: 3 });
  ok(a.ok === true && a.mode === 'frame-expression' && a.degraded === true && a.fx === 'speechless',
    'flash(frame)：speechless → thinking 基础表情 + fx');
  flash.ackDirective(a.directive.id);
  clock += 6000;
  a = flash.homePet({ action: 'pose', motion: 'chain:pro-fly-hover' });
  ok(a.ok === true && a.directive?.kind === 'chain' && a.directive?.chain === 'pro-fly-hover',
    'flash(frame)：chain 指令由宿主照常下发（形态是否匹配由主进程判定）');

  // 无皮肤 frame：旧支持面保持（star/laugh 明确 unsupported；question 仍 frame-approx）
  const bareDir = tempDir('genzai-pet-s4-bare-');
  writePetSettings(bareDir, { quiet: { enabled: false, from: '23:00', to: '08:00' }, talk: { proactive: false } });
  const bare = harness({ stateDir: bareDir, backend: 'frame', activeSkinId: '' });
  clock += 6000;
  a = bare.homePet({ action: 'expression', expression: 'star', seconds: 3 });
  ok(a.ok === false && a.code === 'PET_EXPRESSION_UNSUPPORTED' && a.backend === 'frame' && a.degraded === true
    && /Live2D/.test(String(a.hint || '')), '无皮肤 frame：star 仍 PET_EXPRESSION_UNSUPPORTED + Live2D hint');
  a = bare.homePet({ action: 'expression', expression: 'laugh', seconds: 3 });
  ok(a.ok === false && a.code === 'PET_EXPRESSION_UNSUPPORTED', '无皮肤 frame：新夸张表情明确 unsupported（不假装支持）');
  a = bare.homePet({ action: 'expression', expression: 'blush', seconds: 3 });
  ok(a.ok === false && a.code === 'PET_EXPRESSION_UNSUPPORTED', '无皮肤 frame：blush 旧语义仍拒绝');
  a = bare.homePet({ action: 'expression', expression: 'question', seconds: 3 });
  ok(a.ok === true && a.mode === 'frame-approx' && a.degraded === true, '无皮肤 frame：question 仍 frame-approx（旧行为不变）');
}

// ── 7. 混合引擎：新动作/新表情透传 ───────────────────────────────────────────
{
  async function miniHybrid() {
    const calls = { liveActions: [], liveExpressions: [], frameActions: [] };
    const manifest = { schema: 1, actions: [{ id: 'idle', file: 'idle.webm', loop: true }], expressions: {} };
    const actions = {
      idle: { frame: 'idle', live2d: 'idle' },
      fly: { live2d: 'fly' },
      'fly-hover': { live2d: 'fly-hover' },
    };
    const frameFactory = () => ({
      setAction(name) { calls.frameActions.push(name); return { ok: true, changed: true, oneShot: false }; },
      setPaused() {}, setReducedMotion() {}, render() { return true; }, hitTest() { return false; },
      getHitMask() { return new Uint8Array([1]); },
      getMetrics() {
        return {
          backend: 'frame', action: 'idle', oneShot: false, ended: 0, switches: 0, idleVariant: 'front',
          idleVariants: { front: 'idle' }, variantLoads: 0, variantBlobs: 0, mask: true,
        };
      },
      getIdleVariants() { return { front: 'idle' }; },
      setIdleVariant() { return { ok: true, changed: false }; },
      setScale() {}, setOpacity() {}, dispose() {},
    });
    const live2dFactory = (_canvas, liveOptions) => {
      let motion = '';
      let expression = '';
      return {
        setPose() {},
        playAction(name) {
          calls.liveActions.push(name);
          if (!['idle', 'fly', 'fly-hover'].includes(name)) return false;
          motion = name === 'idle' ? 'idle' : name;
          return true;
        },
        setExpression(name) { expression = String(name); calls.liveExpressions.push(expression); return true; },
        clearExpression() { expression = ''; return true; },
        setDirection() { return true; }, setPointer() {}, setScale() {}, setOpacity() {}, setReducedMotion() {},
        render() { return true; }, hitTest() { return false; }, getHitMask() { return new Uint8Array([1]); },
        getMotionInfo(name) {
          if (name === 'idle') return { ok: true, deterministic: true, ref: 'idle', group: 'idle', index: 0, count: 1 };
          return { ok: true, deterministic: true, name, ref: name, group: name, index: null, count: 1 };
        },
        getEyeOpen() { return 1; },
        getMetrics() {
          return {
            backend: 'live2d', motion, expression, modelWidth: 100, modelHeight: 100,
            blinkDisabled: false, reducedMotion: false, direction: 'front', headTurn: false,
          };
        },
        getDebug() { return {}; }, dispose() {},
      };
    };
    const handle = await hybridEngine.createCharacter({
      frameCanvas: { style: {} }, live2dCanvas: { style: {} },
      frame: { manifest, baseUrl: 'mock://', width: 300, height: 340 },
      live2d: {
        enabled: true, settingsUrl: 'mock.model3.json', coreUrl: 'mock', vendorBase: 'mock',
        expressions: { laugh: 'laugh', star: 'star' },
      },
      actions,
      hybrid: { actions: { idle: 'live2d', fly: 'live2d', 'fly-hover': 'live2d' }, expressions: 'live2d' },
      transitionMs: 0, now: () => 1000,
      frameFactory, live2dFactory,
    });
    return { handle, calls };
  }
  const h = await miniHybrid();
  ok(h.handle.perform('fly', { force: true, reason: 'test' }) === true && h.calls.liveActions.includes('fly'),
    'hybrid：perform(fly) 路由到 Live2D 层并调用 playAction(fly)');
  ok(h.handle.getMetrics().activeLayer === 'live2d', 'hybrid：fly 后前台仍是 Live2D 层');
  ok(h.handle.perform('fly-hover', { force: true, reason: 'test' }) === true && h.calls.liveActions.includes('fly-hover'),
    'hybrid：perform(fly-hover) 路由到 Live2D 层循环动作');
  ok(h.handle.setExpression('laugh', { holdMs: 0 }) === true && h.calls.liveExpressions.includes('laugh'),
    'hybrid：setExpression(laugh) 把语义透传给 Live2D 层（映射在皮肤/引擎）');
  ok(h.handle.perform('idle', { force: true }) === true && h.calls.liveActions.includes('idle'),
    'hybrid：perform(idle) 回确定性待机');
  h.handle.dispose();
}

// ── 8. 源码接线（不跑 Electron）─────────────────────────────────────────────
{
  const html = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'character.html'), 'utf8');
  const character = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'character.js'), 'utf8');
  const mainJs = fs.readFileSync(path.join(PET_APP, 'src', 'main.js'), 'utf8');
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const preload = fs.readFileSync(path.join(PET_APP, 'src', 'preload.cjs'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(PET_APP, 'src', 'chain-runner.js'), 'utf8');
  const cfg = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'pet-config.js'), 'utf8');

  ok(html.indexOf('expression-fx.js') > 0 && html.indexOf('expression-fx.js') < html.indexOf('character.js'),
    'character.html 在 character.js 之前加载 expression-fx.js');
  ok(/PetExpressionFx/.test(character) && /createFxLayer\(/.test(character) && /function drawExpressionFx\(/.test(character),
    'character.js 接入共用特效层（createFxLayer + 每帧 drawExpressionFx）');
  ok(/drawExpressionFx\(at\)/.test(character) && /fxRuntime\.set\(fxName/.test(character),
    'character.js：渲染循环每帧画特效、onExpression 收到 fx 即设置');
  ok(/scene\.indexOf\('action:'\) === 0/.test(character) && /chain-action/.test(character),
    'character.js：action:<id> 直接动作通道（动作链/直接动作）');
  ok(/payload\.fx/.test(character) && /expression:\s*''/.test(mainJs), '帧包路径主进程只发 fx（expression 空），渲染层叠特效');

  ok(/require\('\.\/chain-core'\)/.test(mainJs) && /require\('\.\/expression-catalog'\)/.test(mainJs),
    'main.js 引入 chain-core / expression-catalog（与宿主共用单源）');
  ok(/kind === 'chain'/.test(mainJs) && /function startActionChain\(/.test(mainJs) && /function chainTick\(/.test(mainJs),
    'main.js：chain 指令 + startActionChain + chainTick');
  ok(/function abortActionChain\(/.test(mainJs) && /actionChain\) abortActionChain\(/.test(mainJs)
    && /if \(actionChain\) return;/.test(mainJs) && /Date\.now\(\) < sceneOverrideUntil \|\| actionChain/.test(mainJs),
    'main.js：打断入口（非 chain 指令打断链）、自主行为让位、宿主相位延后');
  ok(/require\('\.\/chain-runner'\)/.test(mainJs) && /chainRunner\.createChainRunner\(/.test(mainJs),
    'main.js：链解释器经 chain-runner 接线器接入（onScene/onMove/onFinish 注入）');
  ok(/'user-drag'/.test(runnerSrc) && /'menu-open'/.test(runnerSrc) && /'lock-screen'/.test(runnerSrc)
    && /'focus-mode'/.test(runnerSrc) && /'fullscreen'/.test(runnerSrc),
    'chain-runner：拖拽/菜单/全屏/锁屏/专注都映射为链打断原因');
  ok(/quietScene: true/.test(mainJs) && /quietScene: options\.quietScene === true/.test(mainJs) && /!quietScene/.test(mainJs),
    'main.js：链移动 quietScene 不抢链的动作场景（走完也不发 idle）');
  ok(/function resolveFrameExpressionTarget\(/.test(mainJs) && /flashBaseFor\(/.test(mainJs) && /EXAGGERATED_EXPRESSION_IDS/.test(mainJs),
    'main.js：帧包表情先查映射、夸张 8 用 flashBaseFor 兜底');
  ok(/DIRECT_ACTION_MOTIONS/.test(mainJs) && /startActionOverride\(/.test(mainJs) && /PET_CHAIN_FORM_MISMATCH/.test(mainJs),
    'main.js：直接动作 overide + 链形态不符明确回执');
  ok(/expressionRoutes/.test(mainJs) && /hybridCfg\.expressions/.test(mainJs),
    'main.js：表情按 hybrid 逐项 route（expressionRoutes → expressions）选层');
  ok(/pet:expression/.test(preload) && /onExpression/.test(preload), 'preload 仍有 pet:expression 窄通道（fx 复用）');

  const motionEnum = mcp.slice(mcp.indexOf("'home_pet'"), mcp.indexOf("'home_eye'"));
  ok(/chain:desk-corner-rice/.test(motionEnum) && /chain:pro-fly-hover/.test(motionEnum) && /'fly'/.test(motionEnum)
    && /'eat-rice'/.test(motionEnum) && /'basin-lift'/.test(motionEnum), '工具 schema motion 枚举含新动作与 chain:<id>');
  ok(motionEnum.includes("'laugh'") && motionEnum.includes("'speechless'") && motionEnum.includes("'soul'"),
    '工具 schema expression 枚举含 8 个夸张表情');
  ok(/'fly', 'fly-hover', 'eat-rice', 'basin-lift'/.test(cfg) && /'laugh', 'cry', 'rage', 'faint', 'aggrieved', 'speechless', 'soul'/.test(cfg),
    '宿主皮肤白名单接受新动作/新表情');
}

try {
  for (const dir of tempDirs) {
    if (dir.startsWith(os.tmpdir())) fs.rmSync(dir, { recursive: true, force: true });
  }
} catch { /* 清理失败不影响结论 */ }

if (failures > 0) {
  console.error(`\n❌ test-pet-s4 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-s4 通过');
