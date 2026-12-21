// P44：home_prompt(read) 的身份变量渲染（characterName/owner），不渲染 token。
import { renderPromptReadVars } from '../src/prompt-vars.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const extra = { characterName: '小鲸鱼', owner: '主人' };
{
  const out = renderPromptReadVars('你是{{characterName}}；我的主人是{{owner}}。', { extra });
  ok(out === '你是小鲸鱼；我的主人是主人。', '渲染角色名/主人', out);
  ok(!out.includes('{{'), '不残留花括号');
}
{
  const out = renderPromptReadVars('{{ characterName }} / {{owner}} / {{token}}', { extra });
  ok(out === '小鲸鱼 / 主人 / {{token}}', '只渲染身份变量，不碰 token', out);
}
{
  const out = renderPromptReadVars('没有变量', { extra });
  ok(out === '没有变量', '无变量原样返回');
}
{
  const out = renderPromptReadVars('{{characterName}}', {});
  ok(out === '（未命名角色）', '缺角色卡时用可读兜底', out);
}

if (failures) {
  console.error(`\n❌ test-prompt-read-vars 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-read-vars 通过');
