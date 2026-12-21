#!/usr/bin/env node
/**
 * P71-S3 flash：跨门禁复用的纯逻辑库（不启动 Electron、不读用户运行期 data/）。
 *
 * 导出：
 *   · readPng(file)                     —— 8bit PNG 解码（灰度/RGB/灰度+alpha/RGBA，非隔行；node:zlib）
 *   · checkRig(rig)                     —— 部件表结构/ID/父链/枢轴检查（不含 PNG 文件）
 *   · checkActions(actionsDoc, rig)     —— 动作/表情/通道引用的部件与字段
 *   · checkChains(chainsDoc, actionIds) —— 演示动作链字段与动作 id
 *   · checkSkinRefs(skin, actionsDoc)   —— 皮肤模板动作/表情值都在动作表里
 *   · checkCoverage(flashDir)           —— 部件 alpha 合成覆盖 `rig/coverage-mask.png`（See-through 24 层 alpha 并集；
 *                                          防盆内/白衣/袜鞋/尾鳍被拆穿回归）
 *   · buildManifestFixture(actionsDoc)  —— 从 actions.json 生成 schema1 manifest fixture（给 frame-engine validateManifest）
 *   · checkFlashSource(flashDir)        —— 以上聚合（供 flash-check.mjs / scripts/test-pet-flash.mjs 用）
 *
 * 覆盖阈值：全图未覆盖像素 ≤ MAX_MISSING（8）、盆区 ≤ MAX_MISSING_BASIN（4）。See-through 返工后实测 0 / 0
 *（阈值保留；旧手拆版“盆内白高光被挖穿”时曾是全图 7,755 / 盆区 378）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const MAX_MISSING = 8;
export const MAX_MISSING_BASIN = 4;
export const CORE9 = ['idle', 'walk', 'run', 'fly', 'eat-rice', 'sleep', 'pat', 'wave', 'basin-lift'];
export const EXPR6 = ['expr-smile', 'expr-sleepy', 'expr-shocked', 'expr-blush', 'expr-angry', 'expr-thinking'];
export const BASIN_BOX = { x0: 80, y0: 870, x1: 415, y1: 1240 };

/** 8bit PNG 解码 → {width,height,data: RGBA Uint8Array}。 */
export function readPng(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('不是 PNG：' + path.basename(file));
  }
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('PNG 缺 IHDR：' + path.basename(file));
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`PNG 只支持 8bit 非隔行（bit=${bitDepth}, interlace=${interlace}）`);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`PNG 颜色类型不支持：${colorType}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (raw.length < expected) throw new Error('PNG 像素数据不足：' + path.basename(file));
  const out = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = raw[rowStart + 1 + x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c))) & 255;
      } else if (filter !== 0) throw new Error('PNG 过滤器不支持：' + filter);
      cur[x] = v;
    }
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const s = x * channels;
      if (channels === 1) { out[o] = cur[s]; out[o + 1] = cur[s]; out[o + 2] = cur[s]; out[o + 3] = 255; }
      else if (channels === 2) { out[o] = cur[s]; out[o + 1] = cur[s]; out[o + 2] = cur[s]; out[o + 3] = cur[s + 1]; }
      else if (channels === 3) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = 255; }
      else { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3]; }
    }
    prev.set(cur);
  }
  return { width, height, data: out };
}

/** 部件表检查（纯结构；不碰文件）。返回 failures[]。 */
export function checkRig(rig) {
  const f = [];
  if (!rig || typeof rig !== 'object') return ['rig 不是对象'];
  if (rig.schema !== 1) f.push(`rig.schema=${rig.schema}（期望 1）`);
  const parts = Array.isArray(rig.parts) ? rig.parts : [];
  if (!parts.length) f.push('rig.parts 为空');
  const ids = new Set();
  const byId = new Map();
  for (const p of parts) {
    if (!p || typeof p !== 'object') { f.push('rig 有非对象部件'); continue; }
    if (!p.id || typeof p.id !== 'string') { f.push('rig 部件缺 id'); continue; }
    if (ids.has(p.id)) f.push(`rig 部件 id 重复：${p.id}`);
    ids.add(p.id); byId.set(p.id, p);
    if (!Array.isArray(p.bbox) || p.bbox.length !== 4 || p.bbox.some((n) => !Number.isFinite(Number(n)) || Number(n) < 0)) {
      f.push(`rig.${p.id} bbox 非法`);
    }
    if (!Number.isFinite(Number(p.z))) f.push(`rig.${p.id} z 不是数字`);
    if (!Array.isArray(p.pivot) || p.pivot.length !== 2) f.push(`rig.${p.id} pivot 非法`);
    if (!p.file || String(p.file).includes('..')) f.push(`rig.${p.id} file 非法`);
    if (p.parent !== 'root' && !ids.has(p.parent) && !parts.some((q) => q.id === p.parent)) {
      // 父可能在后面才出现：第二遍再检查（这里只记录，下面统一复查）
    }
  }
  for (const p of parts) {
    if (!p) continue;
    if (p.parent !== 'root' && !byId.has(p.parent)) f.push(`rig.${p.id} 的父 ${p.parent} 不存在`);
    if (p.parent === 'root') continue;
    // 父链闭环检查（part 自己/互相）
    let cur = p;
    const seen = new Set([p.id]);
    let guard = 0;
    while (cur && cur.parent && cur.parent !== 'root' && guard < 500) {
      if (seen.has(cur.parent)) { f.push(`rig.${p.id} 父链成环（${cur.parent}）`); break; }
      seen.add(cur.parent);
      cur = byId.get(cur.parent);
      guard += 1;
    }
  }
  if (!rig.fit || !Number.isFinite(Number(rig.fit.scale)) || !Array.isArray(rig.fit.origin) || !Array.isArray(rig.fit.target)) {
    f.push('rig.fit 非法');
  }
  if (!Array.isArray(rig.rootPivot) || rig.rootPivot.length !== 2) f.push('rig.rootPivot 非法');
  // 小件坐在前发上：表情脸会显示 front_hair_top（z=35），耳/蝴蝶/呆毛必须画在它上面。
  // 返工 #3 的回归守卫（只报警，不改画序）：曾因 hairpin z=22 被 front_hair_top 盖住。
  const frontHair = parts.find((p) => p && p.id === 'front_hair_top');
  if (frontHair && Number.isFinite(Number(frontHair.z))) {
    for (const id of ['ear_l', 'ear_r', 'hairpin', 'ahoge']) {
      const q = parts.find((p) => p && p.id === id);
      if (q && Number.isFinite(Number(q.z)) && Number(q.z) <= Number(frontHair.z)) {
        f.push(`rig.${id} z=${q.z} 不高于 front_hair_top z=${frontHair.z}（会被刘海盖住）`);
      }
    }
  }
  return f;
}

/** 动作/faces/通道检查（纯结构；不碰文件）。 */
export function checkActions(actionsDoc, rig) {
  const f = [];
  if (!actionsDoc || typeof actionsDoc !== 'object') return ['actions.json 不是对象'];
  const parts = new Set((rig?.parts || []).map((p) => p.id));
  const acts = actionsDoc.actions && typeof actionsDoc.actions === 'object' ? actionsDoc.actions : {};
  const ids = Object.keys(acts);
  if (!ids.length) f.push('actions 为空');
  for (const id of CORE9) if (!ids.includes(id)) f.push(`缺基础动作 ${id}`);
  for (const id of ['fly-hover', 'talk', ...EXPR6]) if (!ids.includes(id)) f.push(`缺动作 ${id}`);
  for (const [id, a] of Object.entries(acts)) {
    if (!a || typeof a !== 'object') { f.push(`${id} 不是对象`); continue; }
    if (!Number.isInteger(a.frames) || a.frames < 1) f.push(`${id}.frames 非法`);
    if (a.loop === true && a.oneShot === true) f.push(`${id} 同时 loop 与 oneShot`);
    if (a.loop !== true && a.oneShot !== true) f.push(`${id} 既非 loop 也非 oneShot`);
    if (a.face && a.face !== 'default' && !(actionsDoc.faces && actionsDoc.faces[a.face])) f.push(`${id}.face=${a.face} 不在 faces`);
    for (const pid of a.show || []) if (!parts.has(pid)) f.push(`${id}.show 引用未知部件 ${pid}`);
    for (const [name, spec] of Object.entries(a.channels || {})) {
      const dot = name.lastIndexOf('.');
      if (dot <= 0) { f.push(`${id} 通道名非法：${name}`); continue; }
      const part = name.slice(0, dot), ch = name.slice(dot + 1);
      if (part !== 'root' && !parts.has(part)) f.push(`${id} 通道引用未知部件：${name}`);
      if (!['rot', 'tx', 'ty', 'sx', 'sy', 'vis'].includes(ch)) f.push(`${id} 通道未知：${name}`);
      if (!(Array.isArray(spec) || (spec && typeof spec === 'object') || typeof spec === 'number')) f.push(`${id}.${name} 通道值非法`);
    }
  }
  const faces = actionsDoc.faces && typeof actionsDoc.faces === 'object' ? actionsDoc.faces : {};
  for (const [name, face] of Object.entries(faces)) {
    for (const pid of face?.show || []) if (!parts.has(pid)) f.push(`faces.${name}.show 引用未知部件 ${pid}`);
  }
  for (const id of ['idle']) {
    const a = acts[id];
    if (a && a.loop !== true) f.push('idle 必须 loop');
  }
  const sum = ids.reduce((n, id) => n + (Number.isInteger(acts[id]?.frames) ? acts[id].frames : 0), 0);
  if (actionsDoc.fps !== 24) f.push(`fps=${actionsDoc.fps}（期望 24）`);
  return f.concat(sum > 0 ? [] : ['总帧数无效']);
}

/** 动作链检查（纯结构；actionIds 为包里实际动作 id 数组/Set）。 */
export function checkChains(chainsDoc, actionIds) {
  const f = [];
  const ids = new Set(actionIds);
  const chains = Array.isArray(chainsDoc?.chains) ? chainsDoc.chains : [];
  if (chains.length < 2) f.push(`演示动作链不足 2 条（${chains.length}）`);
  if (chainsDoc?.schema !== 1 || chainsDoc?.version !== 1) f.push('chains schema/version 应为 1');
  const forms = new Set(chainsDoc?.forms || []);
  if (!forms.has('flash')) f.push('chains.forms 缺 flash');
  for (const c of chains) {
    if (!c || typeof c !== 'object') { f.push('链不是对象'); continue; }
    if (!c.id || !Array.isArray(c.steps) || !c.steps.length) { f.push('链缺 id/steps'); continue; }
    if (c.form !== 'flash') f.push(`链 ${c.id} form≠flash`);
    if (c.interruptible !== true) f.push(`链 ${c.id} 未声明可打断`);
    for (const step of c.steps) {
      if (!step || !step.id) f.push(`链 ${c.id} 有步骤缺 id`);
      if (!step || !ids.has(step.action)) f.push(`链 ${c.id} 动作不在包里：${step?.action}`);
      if (!step?.until || !step.until.type) f.push(`链 ${c.id} 步骤 ${step?.id} 缺 until.type`);
      const t = step?.until?.type;
      if (t && !['actionEnd', 'elapsedMs', 'positionReached', 'interrupt'].includes(t)) f.push(`链 ${c.id} until.type 未知：${t}`);
      if (t === 'elapsedMs' && !(Number(step.until.ms) > 0)) f.push(`链 ${c.id} 步骤 ${step.id} elapsedMs.ms 非法`);
    }
  }
  return f;
}

/** 皮肤模板的动作/表情引用检查（纯结构）。 */
export function checkSkinRefs(skin, actionsDoc) {
  const f = [];
  if (!skin || typeof skin !== 'object') return ['skin 不是对象'];
  const ids = new Set(Object.keys(actionsDoc?.actions || {}));
  if (Number(skin.schema) !== 2) f.push('skin.schema 应为 2');
  if (skin.id !== 'flash') f.push(`skin.id=${skin.id}`);
  if (skin.backends?.frame?.pack !== 'flash') f.push('skin.backends.frame.pack 应为 flash');
  if (skin.backends?.live2d) f.push('flash 皮肤不应声明 Live2D 后端');
  if (!skin.actions?.idle?.frame) f.push('skin.actions.idle.frame 缺失');
  for (const [key, value] of Object.entries(skin.actions || {})) {
    if (value && value.frame && !ids.has(value.frame)) f.push(`skin.actions.${key}.frame=${value.frame} 不在包里`);
    if (value && value.live2d) f.push(`skin.actions.${key} 不应有 live2d 映射`);
  }
  for (const [key, value] of Object.entries(skin.expressions || {})) {
    if (!ids.has(value)) f.push(`skin.expressions.${key}=${value} 不在包里`);
  }
  if (skin.fallback !== 'frame') f.push(`skin.fallback=${skin.fallback}（期望 frame）`);
  const hitParts = Array.isArray(skin.hit?.parts) ? skin.hit.parts : [];
  if (!hitParts.includes('tail') || !hitParts.includes('head') || !hitParts.includes('body') || !hitParts.includes('feet')) {
    f.push(`skin.hit.parts 不全：${hitParts.join(',')}`);
  }
  return f;
}

/** 部件 alpha 覆盖参考掩膜（See-through 24 层 alpha 并集）。返回 {opaque, covered, missing, missingBasin}。 */
export function checkCoverage(flashDir) {
  const rig = JSON.parse(fs.readFileSync(path.join(flashDir, 'rig', 'rig.json'), 'utf8'));
  const w = Number(rig.source.width), h = Number(rig.source.height);
  const cov = new Uint8Array(w * h);
  for (const part of rig.parts) {
    const png = readPng(path.join(flashDir, part.file));
    if (png.width !== part.bbox[2] || png.height !== part.bbox[3]) {
      throw new Error(`部件 ${part.id} 尺寸与 rig bbox 不一致：${png.width}x${png.height} vs ${part.bbox.join(',')}`);
    }
    const [bx, by, bw, bh] = part.bbox;
    for (let y = 0; y < bh; y += 1) {
      const gy = by + y;
      if (gy < 0 || gy >= h) continue;
      for (let x = 0; x < bw; x += 1) {
        const gx = bx + x;
        if (gx < 0 || gx >= w) continue;
        if (png.data[(y * bw + x) * 4 + 3] > 3) cov[gy * w + gx] = 1;
      }
    }
  }
  const mask = readPng(path.join(flashDir, 'rig', 'coverage-mask.png'));
  if (mask.width !== w || mask.height !== h) throw new Error('coverage-mask.png 尺寸与 rig.source 不一致');
  let opaque = 0, covered = 0, missing = 0, missingBasin = 0;
  const sample = { x0: w, y0: h, x1: -1, y1: -1 };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (mask.data[i * 4] <= 3) continue;
      opaque += 1;
      if (cov[i]) covered += 1;
      else {
        missing += 1;
        if (x >= BASIN_BOX.x0 && x < BASIN_BOX.x1 && y >= BASIN_BOX.y0 && y < BASIN_BOX.y1) missingBasin += 1;
        if (!sample.missing) sample.missing = [];
        if (Array.isArray(sample.missing) && sample.missing.length < 12) sample.missing.push([x, y]);
      }
    }
  }
  return { opaque, covered, missing, missingBasin };
}

/** 从 actions.json 生成 schema1 manifest fixture（不依赖运行期 data/；给 frame-engine.validateManifest 校验）。 */
export function buildManifestFixture(actionsDoc) {
  const acts = actionsDoc.actions || {};
  const ids = Object.keys(acts);
  const actions = ids.map((id) => ({
    id, file: `${id}.webm`, label: acts[id].label || id,
    loop: acts[id].loop === true, oneShot: acts[id].oneShot === true,
  }));
  const exprs = {};
  for (const [k, v] of Object.entries({ smile: 'expr-smile', sleepy: 'expr-sleepy', shocked: 'expr-shocked', blush: 'expr-blush', angry: 'expr-angry', thinking: 'expr-thinking' })) {
    if (ids.includes(v)) exprs[k] = v;
  }
  return {
    schema: 1, id: 'flash', name: 'GENZAI · flash（Q版）', license: { name: '原创素材·项目自有', commercialUse: false, sources: [] },
    source: { width: 512, height: 576, fps: actionsDoc.fps || 24, frames: acts.idle?.frames || 0, format: 'fixture', bakedBy: 'flash-lib buildManifestFixture' },
    crop: { x: 0, y: 0, w: 512, h: 576 },
    ground: { feetOffset: 332, modelHeight: 331, windowSize: { width: 300, height: 340 }, source: 'fixture', alphaThreshold: 12 },
    hit: { maskSize: 256, threshold: 12, parts: [{ id: 'tail', shape: 'rect', x: 0.65, y: 0.56, w: 0.21, h: 0.24 }], fallback: [] },
    actions, phaseActions: { idle: 'idle' }, expressions: exprs,
  };
}

/** 聚合检查（读仓库源；不启动 Electron、不读运行期 data/）。 */
export function checkFlashSource(flashDir) {
  const failures = [];
  const details = {};
  try {
    const rig = JSON.parse(fs.readFileSync(path.join(flashDir, 'rig', 'rig.json'), 'utf8'));
    const actionsDoc = JSON.parse(fs.readFileSync(path.join(flashDir, 'actions.json'), 'utf8'));
    const chainsDoc = JSON.parse(fs.readFileSync(path.join(flashDir, 'rig', 'chains.json'), 'utf8'));
    const tpl = JSON.parse(fs.readFileSync(path.join(flashDir, 'rig', 'skin.template.json'), 'utf8'));
    failures.push(...checkRig(rig));
    failures.push(...checkActions(actionsDoc, rig));
    failures.push(...checkChains(chainsDoc, Object.keys(actionsDoc.actions || {})));
    failures.push(...checkSkinRefs(tpl, actionsDoc));
    // 部件 PNG 尺寸 + bbox 边界
    for (const p of rig.parts || []) {
      const fp = path.join(flashDir, p.file);
      if (!fs.existsSync(fp)) { failures.push(`部件文件缺失：${p.id}`); continue; }
      const png = readPng(fp);
      if (png.width !== p.bbox[2] || png.height !== p.bbox[3]) failures.push(`部件 ${p.id} PNG 尺寸≠bbox`);
      if (p.bbox[0] + p.bbox[2] > rig.source.width || p.bbox[1] + p.bbox[3] > rig.source.height) failures.push(`部件 ${p.id} bbox 越界`);
    }
    const coverage = checkCoverage(flashDir);
    if (coverage.missing > MAX_MISSING) failures.push(`部件合成 alpha 未覆盖源图 opaque：missing=${coverage.missing}（阈值 ${MAX_MISSING}；旧盆内hole回归 7755）`);
    if (coverage.missingBasin > MAX_MISSING_BASIN) failures.push(`盆区 alpha 未覆盖：missingBasin=${coverage.missingBasin}（阈值 ${MAX_MISSING_BASIN}；旧盆内hole回归 378）`);
    const frameCount = (rig.parts || []).length;
    details.rigParts = frameCount;
    details.actions = Object.keys(actionsDoc.actions || {}).length;
    details.frames = Object.values(actionsDoc.actions || {}).reduce((n, a) => n + (Number(a.frames) || 0), 0);
    details.chains = (chainsDoc.chains || []).length;
    details.coverage = coverage;
    details.rig = rig; details.actionsDoc = actionsDoc; details.chainsDoc = chainsDoc; details.skinTemplate = tpl;
  } catch (error) {
    failures.push('源素材读取/解析失败：' + String(error?.message ?? error));
  }
  return { ok: failures.length === 0, failures, details };
}
