#!/usr/bin/env node
/**
 * test-persona-layers.mjs —— 人格四层接口的契约测试（离线，临时 DSH_HOME）。
 *
 * 断言的是「不能让用户踩」的几条：
 *   1. 四层 + 四个场景都能读出来（共 7 个编辑位）；
 *   2. 每层能单独保存，互不覆盖；
 *   3. 保存后「实际注入预览」跟着变（所见即模型所见）；
 *   4. 命中隐私规则（密钥/证件）时**拒绝保存**，并且 code/hint 都非空；
 *   5. 内置模板能读到非空文本（大肥鱼）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-persona-'))
process.env.DSH_HOME = tmp
process.env.SURFCORE_ROOT = tmp
fs.mkdirSync(path.join(tmp, 'src'), { recursive: true })
fs.writeFileSync(path.join(tmp, 'src', 'bridge.js'), '// fixture\n', 'utf8')
fs.writeFileSync(path.join(tmp, 'config.json'), '{}', 'utf8')
// 模板从 <root>/roles/ 读；这里放一份最小 fixture，验证查找与回退逻辑本身。
fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true })
fs.writeFileSync(path.join(tmp, 'roles', '小鲸鱼.md'), '# 大肥鱼\n\n一条圆滚滚的大肥鱼，说话慢吞吞，喜欢薄荷糖和旧聊天记录。\n', 'utf8')

const cp = await import('../../../src/character-persona.js')
const pv = await import('../lib/persona-view.js')

const created = cp.createCharacter({ name: '测试鱼', personaText: '# 角色卡：测试鱼\n\n## 身份\n一条测试鱼。' })
const id = created.character.id
cp.switchCharacter(id, { now: Date.now() })

// 1) 七个编辑位
const snap = pv.personaLayerSnapshot()
assert.equal(snap.ok, true, '读取四层失败')
assert.equal(snap.layers.length, 7, `编辑位数量不对：${snap.layers.length}`)
for (const l of snap.layers) {
  assert.ok(l.id && l.label, `层缺少 id/label：${JSON.stringify(l)}`)
  assert.equal(typeof l.text, 'string')
}
assert.ok(snap.layers.find((l) => l.id === 'core').text.includes('测试鱼'), '核心层没有读到 persona.md')

// 2) 逐层保存，互不覆盖
const saveTone = pv.savePersonaLayer(id, 'tone', '【语气】说话短一点，句尾带「呢」。')
assert.equal(saveTone.ok, true, `保存语气层失败：${saveTone.error ?? ''}`)
assert.equal(saveTone.layers.find((l) => l.id === 'tone').text.includes('语气'), true)
assert.equal(saveTone.layers.find((l) => l.id === 'core').text.includes('测试鱼'), true, '保存语气层不应影响核心层')

const saveScene = pv.savePersonaLayer(id, 'scene:bili', '在B站会聊视频。')
assert.equal(saveScene.ok, true, '保存场景层失败')
assert.equal(saveScene.layers.find((l) => l.id === 'scene:bili').text.includes('视频'), true)

// 3) 预览跟着变
const after = pv.personaLayerSnapshot(id)
assert.ok(after.previews.bili.chars > 0, 'B站预览为空')
assert.ok(after.previews.bili.text.includes('在B站会聊视频'), 'B站预览没带上场景层')
// 群聊走 tone 模式：只带语气，不带核心（bridge 的既有约定）
assert.equal(after.previews['qq-group'].text.includes('测试鱼'), false, '群聊应为语气模式，不应注入核心')

// 4) 隐私拦截
const dirty = pv.savePersonaLayer(id, 'core', '# 角色卡\n\n令牌 sk-abcdefghijklmnopqrstuvwx')
assert.equal(dirty.ok, false, '命中密钥必须拒绝保存')
assert.ok(dirty.code && dirty.hint, '拒绝时必须给 code 与 hint')

// 5) 模板
const tpl = pv.personaTemplate()
assert.equal(tpl.ok, true)
assert.ok(tpl.text.length > 20, `内置模板太短（source=${tpl.source} len=${tpl.text.length}）`)

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`✓ test-persona-layers：${snap.layers.length} 个编辑位、逐层保存与预览联动、隐私拦截、模板 ${tpl.text.length} 字`)
