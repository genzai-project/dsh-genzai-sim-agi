#!/usr/bin/env node
/**
 * test-client-scope.mjs —— 前端产物的「未定义标识符」检查（不需要浏览器）。
 *
 * 为什么需要：拼接式前端最典型的事故是「引用了一个不存在的组件/常量」——
 * 例如把 `KpiStrip` 改名后只改了一处、新模块忘了拼到 `17-app.js` 之前、删了字段却留着引用。
 * 这类错误 `node --check` 查不出来（语法合法），只有真正渲染时才炸，而渲染需要活 DSH + 浏览器。
 * 这里用 acorn 做一遍「声明名 vs 引用名」比对，把这类错误挡在构建期。
 *
 * 依赖：acorn。插件本身不依赖它；找不到就跳过（exit 0），不阻断别人的 `npm test`。
 * 查找顺序：插件 node_modules → 仓库根 node_modules → DSH profile node_modules。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const CLIENT = path.join(PLUGIN, 'lib', 'client.js')

function loadAcorn() {
  const candidates = [
    path.join(PLUGIN, 'node_modules', 'noop.js'),
    path.join(PLUGIN, '..', '..', 'node_modules', 'noop.js'),
    path.join(process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules', 'noop.js'),
  ]
  for (const base of candidates) {
    try {
      const req = createRequire(base)
      return req('acorn')
    } catch {}
  }
  return null
}

const acorn = loadAcorn()
if (!acorn) {
  console.log('SKIP test-client-scope：找不到 acorn（插件不是必须依赖它）；安装了 acorn 后会启用这项检查');
  process.exit(0)
}

const src = fs.readFileSync(CLIENT, 'utf8')
let ast
try {
  ast = acorn.parse(src, { ecmaVersion: 2023, sourceType: 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, locations: true })
} catch (error) {
  console.error(`✗ lib/client.js 解析失败：${error.message}`);
  process.exit(1)
}

const declared = new Set()
const refs = []
function addPattern(node) {
  if (!node) return
  switch (node.type) {
    case 'Identifier': declared.add(node.name); break
    case 'ObjectPattern': for (const p of node.properties) addPattern(p.value ?? p.argument); break
    case 'ArrayPattern': for (const e of node.elements) addPattern(e); break
    case 'AssignmentPattern': addPattern(node.left); break
    case 'RestElement': addPattern(node.argument); break
    default: break
  }
}
function walk(node, parent, key) {
  if (!node || typeof node.type !== 'string') return
  if (node.type === 'FunctionDeclaration' && node.id) declared.add(node.id.name)
  if (node.type === 'FunctionExpression' && node.id) declared.add(node.id.name)
  if (node.type === 'ClassDeclaration' && node.id) declared.add(node.id.name)
  if (node.type === 'VariableDeclarator') addPattern(node.id)
  if (node.type === 'CatchClause') addPattern(node.param)
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    for (const p of node.params) addPattern(p)
  }
  if (node.type === 'Identifier') {
    const isProp = (parent?.type === 'MemberExpression' && key === 'property' && !parent.computed)
      || ((parent?.type === 'Property' || parent?.type === 'MethodDefinition' || parent?.type === 'PropertyDefinition') && key === 'key' && !parent.computed)
      || parent?.type === 'LabeledStatement'
      || parent?.type === 'BreakStatement' || parent?.type === 'ContinueStatement'
    if (!isProp) refs.push({ name: node.name, line: node.loc?.start?.line })
  }
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end') continue
    const v = node[k]
    if (Array.isArray(v)) for (const c of v) walk(c, node, k)
    else if (v && typeof v.type === 'string') walk(v, node, k)
  }
}
walk(ast, null, null)

const GLOBALS = new Set([
  'window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'fetch', 'console', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'AbortSignal', 'AbortController',
  'Promise', 'JSON', 'Math', 'Number', 'String', 'Boolean', 'Array', 'Object', 'Date', 'Error', 'Map', 'Set', 'WeakMap',
  'RegExp', 'Intl', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData', 'TextEncoder', 'TextDecoder',
  'XMLHttpRequest',
  'Uint8Array', 'ArrayBuffer', 'Infinity', 'NaN', 'undefined', 'globalThis', 'structuredClone', 'crypto', 'location',
  'history', 'alert', 'confirm', 'prompt', 'performance', 'Symbol', 'BigInt', 'Proxy', 'Reflect', 'isNaN', 'isFinite',
  'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'queueMicrotask',
  'Image', 'Audio', 'CustomEvent', 'Event', 'EventTarget', 'WebSocket', 'atob', 'btoa', 'require', 'module', 'exports',
  'arguments', 'this', 'super', 'null', 'true', 'false',
])

const unresolved = []
const seen = new Set()
for (const r of refs) {
  if (declared.has(r.name) || GLOBALS.has(r.name)) continue
  if (seen.has(r.name)) continue
  seen.add(r.name)
  unresolved.push(r)
}

if (unresolved.length) {
  console.error(`✗ test-client-scope：${unresolved.length} 个标识符没有声明（多半是改名/漏拼模块）`);
  for (const u of unresolved.slice(0, 20)) console.error(`  - ${u.name}（第 ${u.line} 行）`);
  process.exit(1)
}
// P53-R5：新页面必须「先声明、再导出」——漏拼模块时上面的引用检查会报，
// 但只声明不导出时页面列表会悄悄少一项，这里单独钉住（视频页）。
const pagesBlock = (src.match(/exports\.__pages\s*=\s*\{([\s\S]*?)\};/) || [])[1] || ''
if (!/function VideoTab\s*\(/.test(src) || !/\bVideoTab\b/.test(pagesBlock)) {
  console.error('✗ test-client-scope：「视频」页 VideoTab 未声明或未导出到 __pages');
  process.exit(1)
}
// P54-R8：音乐页同样钉住（16j 必须排在 17-app 之前）。
if (!/function MusicTab\s*\(/.test(src) || !/\bMusicTab\b/.test(pagesBlock)) {
  console.error('✗ test-client-scope：「音乐」页 MusicTab 未声明或未导出到 __pages');
  process.exit(1)
}

console.log(`✓ test-client-scope：${refs.length} 个引用全部可解析（声明 ${declared.size} 个符号），无未定义组件`);
