// 程序技巧受限运行器：纯函数、禁用能力、超时、输出上限。
import assert from 'node:assert/strict';
import { runSkillCode, runSkillCodeSync } from '../src/skill-runner.js';

const simple = await runSkillCode({
  code: 'module.exports = async function run(input) { return { sum: Number(input.a) + Number(input.b) }; }',
  input: { a: 2, b: 3 },
});
assert.equal(simple.ok, true, JSON.stringify(simple));
assert.deepEqual(JSON.parse(simple.output), { sum: 5 });

const sync = runSkillCodeSync({
  code: 'module.exports = function (input) { return { echo: input.x }; }',
  input: { x: 'ok' },
});
assert.equal(sync.ok, true, JSON.stringify(sync));
assert.deepEqual(JSON.parse(sync.output), { echo: 'ok' });

const forbidden = await runSkillCode({
  code: 'module.exports = function () { return require("fs").readFileSync("x"); };',
  input: {},
});
assert.equal(forbidden.ok, false);
assert.ok(/FORBIDDEN/.test(forbidden.code), forbidden.code);

const forbiddenProcess = await runSkillCode({
  code: 'module.exports = function () { return typeof process; };',
  input: {},
});
assert.equal(forbiddenProcess.ok, false);
assert.ok(/FORBIDDEN/.test(forbiddenProcess.code), forbiddenProcess.code);

const tooBig = await runSkillCode({
  code: 'module.exports = function () { return "x".repeat(20000); };',
  input: {},
});
assert.equal(tooBig.ok, false);
assert.equal(tooBig.code, 'SKILL_OUTPUT_TOO_LARGE');

const slow = await runSkillCode({
  code: 'module.exports = function () { while (true) {} };',
  input: {},
  timeoutMs: 500,
});
assert.equal(slow.ok, false);
assert.ok(['SKILL_RUN_TIMEOUT', 'SKILL_RUN_ERROR'].includes(slow.code), slow.code);

console.log('✓ test-skill-runner');
