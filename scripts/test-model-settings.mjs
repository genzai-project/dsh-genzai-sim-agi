// 模型设置契约：设置页 → 宿主代理 → 桥接；保存只是请求，selectModel 回执才算应用。
import assert from 'node:assert/strict';
import fs from 'node:fs';

const client = fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/client.js', 'utf8');
const index = [
  fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/index.js', 'utf8'),
  fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/routes/dsh.js', 'utf8'),
].join('\n');
const routes = fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/routes/api.js', 'utf8');
const bridge = fs.readFileSync('src/bridge.js', 'utf8');
const dshModelRoutes = fs.readFileSync('src/bridge/routes/dsh-model.js', 'utf8');

assert.match(client, /api\("\/dsh\/model"\)/, '设置页必须请求宿主 /dsh/model');
// R34：模型卡改成 QQ 子系统自己的 model/effort，保存走 /config（桥接离线也能存）；
// /dsh/effort 宿主代理仍保留给旧入口/兼容，但新卡片不再使用。
assert.match(client, /api\("\/config", \{ method: "POST", body \}/, '模型卡必须通过 /config 保存子系统模型');
assert.match(client, /subsystems", subsystem, "model"/, '模型卡必须写子系统自己的 model（QQ/工作共用）');
assert.match(client, /subsystem = "qq"/, '模型卡默认仍是 QQ 子系统');
assert.match(client, /下一条消息生效/, '保存后不能直接宣称已生效');
assert.match(client, /offline/, '桥接离线时必须能用缓存目录降级');
assert.match(index, /async function dshModel\(req, res\)/, '宿主必须有 /dsh/model 代理');
assert.match(index, /async function dshEffort\(req, res\)/, '宿主必须有 /dsh/effort 代理');
assert.match(routes, /dsh\/model/, '宿主必须注册 /dsh/model 路由');
assert.match(routes, /dsh\/effort/, '宿主必须注册 /dsh/effort 路由');
assert.match(bridge, /recordModelApplied/, '桥接必须记录 selectModel 回执');
assert.match(bridge, /recordModelUsed/, '桥接必须记录 model/selection 证据');
assert.match(dshModelRoutes, /lastApplyStale/, '桥接必须标记跨进程的旧回执');
assert.match(index, /readCatalogCache/, '宿主必须把最近一次模型目录落缓存，供离线选择');
console.log('✅ 模型设置/证据链契约测试通过');
