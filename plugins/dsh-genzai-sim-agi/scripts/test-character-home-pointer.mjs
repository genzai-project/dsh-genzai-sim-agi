// 指针式角色之家：只给地址，不注入正文。
// 这个测试防止以后又把角色卡/记忆全文拼回提示词。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homeAddresses, renderHomePointer } from '../../../src/character-home-pointer.js';

const addresses = homeAddresses('char-test');
for (const key of ['card', 'inner', 'short', 'longIndex', 'keyIndex', 'skills']) {
  assert.ok(addresses[key]?.uri?.startsWith('home://'), `缺少地址 ${key}`);
  assert.ok(addresses[key]?.tool, `地址 ${key} 缺少读取工具`);
}
const text = renderHomePointer({ name: '小测', owner: '主人', scene: 'qq-group', characterId: 'char-test' });
const withIdentity = renderHomePointer({
  name: '小测', owner: '主人', scene: 'qq-group', characterId: 'char-test',
  identityLine: '你是小测；你的主人是主人。\n说话方式：短句。',
});
assert.match(withIdentity, /说话方式：短句/);
assert.ok(withIdentity.length < 2400, `带身份锚点的指针块太长：${withIdentity.length}`);
assert.match(text, /home:\/\/character-card/);
assert.match(text, /home:\/\/inner-state/);
assert.match(text, /home:\/\/memory\/long-index/);
assert.match(text, /home:\/\/memory\/key-index/);
assert.match(text, /home_inner_state\(update\)/);
assert.match(text, /home_skill/);
assert.ok(!/qq_character_card|qq_inner_state|qq_skill|qq_memory_deep/.test(text), '指针块仍在使用 qq_ 前缀的旧工具名');

// 四个角色之家工具必须叫 home_*（MCP 注册与桥接 toolMap 都要一致）。
const mcp = fs.readFileSync(new URL('../../../src/mcp-snowluma-safe.js', import.meta.url), 'utf8');
for (const tool of ['home_character_card', 'home_inner_state', 'home_skill', 'home_memory_deep']) {
  assert.ok(mcp.includes(`'${tool}'`), `MCP 缺少工具注册：${tool}`);
}
assert.ok(text.length < 2200, `指针块太长：${text.length}`);
assert.ok(!text.includes('本名：'), '指针块不应包含角色卡正文');

const bridge = fs.readFileSync(new URL('../../../src/bridge.js', import.meta.url), 'utf8');
const homeTools = fs.readFileSync(new URL('../../../src/bridge/routes/social-v2-home-tools.js', import.meta.url), 'utf8');
assert.match(bridge, /pointerMode/);
assert.match(bridge, /characterHomePointerBlock/);
assert.match(homeTools, /readLongTermIndex/);
console.log('✓ test-character-home-pointer');
