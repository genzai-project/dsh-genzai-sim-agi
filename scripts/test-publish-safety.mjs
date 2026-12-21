// S10 回归：发布 dev 前必须确认远端分支是本地 HEAD 的祖先（否则旧树会覆盖远端）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assertPublishParent } from './lib/publish-guard.mjs';

assert.equal(assertPublishParent({ parent: 'abc1234', isAncestor: true }), true);
assert.throws(() => assertPublishParent({ parent: '', isAncestor: true }), /既没有 dev/);
assert.throws(() => assertPublishParent({ parent: 'abc1234', isAncestor: false }), /不是本地 HEAD 的祖先/);
assert.throws(() => assertPublishParent({ parent: 'abc1234', isAncestor: false, label: '远端 main' }), /远端 main/);

const source = fs.readFileSync('scripts/publish-dev.mjs', 'utf8');
assert.match(source, /assertPublishParent/);
assert.match(source, /merge-base', '--is-ancestor'/);
assert.match(source, /cat-file', '-e'/, '发布前必须确认本地有父提交对象');

console.log('publish safety tests OK');
