#!/usr/bin/env node
/**
 * P72-S1：统一动作图校验 CLI（只读，不联网/不写盘）。
 *
 * 用法：
 *   node plugins/dsh-genzai-sim-agi/scripts/motion-graph-check.mjs <graph.json> [--catalog]
 *   node plugins/dsh-genzai-sim-agi/scripts/motion-graph-check.mjs <graph.json> --form flash   # 额外报告该形态能力
 *
 * 校验内容是内核 validateGraph 的全部规则（缺节点/缺边、路线断点、循环 id、能力声明、旧链别名、安全可达等），
 * 每条错误输出 `CODE @ json.path: 说明（hint）`，退出码 0=通过 / 1=不通过 / 2=用法或读文件失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { validateGraph, describeGraphErrors, graphCatalog } from '../mobile/motion-graph.js';

const argv = process.argv.slice(2);
const file = argv.find((item) => !item.startsWith('--'));
if (!file) {
  console.error('用法：node motion-graph-check.mjs <graph.json> [--catalog] [--form <形态id>]');
  process.exit(2);
}
let raw;
try {
  raw = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
} catch (error) {
  console.error(`❌ 读不了动作图 JSON：${error.message}`);
  process.exit(2);
}
const result = validateGraph(raw);
if (!result.ok) {
  console.error(`❌ ${path.basename(file)} 校验失败（${result.errors.length} 项）：`);
  console.error(describeGraphErrors(result));
  process.exit(1);
}
const cat = graphCatalog(raw);
console.log(`✅ ${path.basename(file)} 校验通过：${cat.graphId}@${cat.graphRev}，姿势 ${cat.poses.length} / 循环 ${cat.poses.reduce((n, p) => n + p.loops.length, 0)} / 有向边 ${cat.edges.length} / 路线 ${cat.routes.length}`);
if (cat.capabilities) {
  for (const form of Object.keys(cat.capabilities)) {
    const c = cat.capabilities[form];
    console.log(`   形态 ${form}: poses ${c.poses.length} / loops ${c.loops.length} / edges ${c.edges.length} / routes ${c.routes.length}${c.poses.length ? '' : '（空能力：宿主走旧行为）'}`);
  }
}
const formIdx = argv.indexOf('--form');
if (formIdx >= 0 && argv[formIdx + 1]) {
  const form = argv[formIdx + 1];
  const cap = cat.capabilities ? cat.capabilities[form] : { poses: cat.poses.map((p) => p.id), loops: null, edges: cat.edges.map((e) => e.id), routes: cat.routes.map((r) => r.id) };
  if (!cap) {
    console.log(`   形态 ${form}: 未声明能力`);
  } else {
    console.log(`   形态 ${form}: poses=[${cap.poses.join(', ')}]`);
    console.log(`   形态 ${form}: routes=[${cap.routes.join(', ')}]`);
  }
}
if (argv.includes('--catalog')) console.log(JSON.stringify(cat, null, 2));
