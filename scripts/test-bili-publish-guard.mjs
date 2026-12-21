#!/usr/bin/env node
/**
 * R-1 回归：B站 三条公开写通道（弹幕 / 图文动态 / 动态编辑）必须真的接上出站身份闸。
 *
 * 2026-11-27 诊断 R-1：闸只在 comment / dm / dynamic / share-dynamic 接了 4 处；
 * 三条同样公开的通道只过限额闸，正文原样进 POST —— 主人的 QQ 号 / B站 mid、
 * 对齐表里别人的账号会被公开贴出去，不可撤回（弹幕连删都删不掉）。
 *
 * 这里跑**真实命令进程**（不是读源码），用临时 GENZAI_DATA_HOME 造夹具：
 * 含主人 mid 的文案在 --dry 预演阶段就该被 exit 9 挡住，且连房间详情/动态详情
 * 的 GET 都不发。不读真实 data/、不发网络请求、不碰真凭据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMMANDS = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'commands');
// 夹具用的假 ID（不是主人的真实号码）：出站文本里出现它必须被拦。
const OWNER_MID = '56781234';
const OWNER_QQ = '3456789012';

let failures = 0;
function check(label, cond, extra = '') {
  if (cond) console.log(`PASS ${label}`);
  else { failures++; console.error(`FAIL ${label}${extra ? `\n${extra}` : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-outbound-guard-'));
try {
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    admin: { qq: OWNER_QQ, biliMid: OWNER_MID },
  }));
  fs.writeFileSync(path.join(tmp, 'bili.config.json'), JSON.stringify({
    owner: { mid: OWNER_MID },
    self: { mid: '1483638708' },
  }));
  fs.writeFileSync(path.join(tmp, 'alignments.json'), JSON.stringify({ links: [] }));
  fs.mkdirSync(path.join(tmp, 'bili'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'bili', 'credentials.json'), JSON.stringify({
    sessdata: 'fixture-sessdata', bili_jct: 'fixture-jct', buvid3: 'fixture-buvid3',
  }));

  function run(script, args) {
    return spawnSync(process.execPath, [path.join(COMMANDS, script), ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
      env: {
        ...process.env,
        GENZAI_DATA_HOME: tmp,
        DSH_HOME: path.join(tmp, 'dsh-home'),
        QQ_BRIDGE_TEST_LIVE: '0',
      },
    });
  }

  function expectBlocked(label, result, surface) {
    const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    check(`${label}：命中主人 mid → exit 9`, result.status === 9, `status=${result.status}\n${out}`);
    check(`${label}：拒绝语标明「${surface}」`, out.includes(surface), out);
    check(
      `${label}：错误信息里号码已打码、不回显全号`,
      /567\*\*\*\*234/.test(out) && !out.includes(OWNER_MID),
      out,
    );
    // 守卫在取房间/动态详情之前：命中时一个公开面的请求都不该发。
    check(`${label}：中止在联网之前`, !/POST https:\/\//.test(out) && !/get_info/.test(out), out);
  }

  expectBlocked(
    'danmaku send',
    run('danmaku.mjs', ['send', '--room', '999999004', '--msg', `主人的空间 ${OWNER_MID}`, '--dry']),
    'B站 弹幕',
  );

  expectBlocked(
    'danmaku @',
    run('danmaku.mjs', ['send', '--room', '999999004', '--msg', '这视频好看', '--reply-mid', OWNER_MID, '--reply-name', '某人', '--dry']),
    'B站 弹幕@',
  );

  const image = path.join(tmp, 'fixture.png');
  fs.writeFileSync(image, Buffer.alloc(64));
  expectBlocked(
    'dynamic-image',
    run('dynamic-image.mjs', ['--image', image, '--text', `看看 ${OWNER_MID} 的主页`, '--dry']),
    'B站 图文动态',
  );

  const dynText = path.join(tmp, 'dynamic.txt');
  fs.writeFileSync(dynText, `把原来的正文改成 ${OWNER_MID}`, 'utf8');
  expectBlocked(
    'edit-dynamic',
    run('edit-dynamic.mjs', ['123456789012345678', dynText]),
    'B站 动态编辑',
  );

  // 顺序断言：三条命令的守卫都必须出现在第一个 fetch( 之前 —— 否则"预演过了、
  // 真发时才拦"或"上传完图片才拦"都可能留下孤儿资源。
  for (const file of ['danmaku.mjs', 'dynamic-image.mjs', 'edit-dynamic.mjs']) {
    const source = fs.readFileSync(path.join(COMMANDS, file), 'utf8');
    const guardAt = source.indexOf('assertOutboundIdentitySafe');
    const fetchAt = source.indexOf('fetch(');
    check(`${file}：守卫在第一次网络请求之前`, guardAt >= 0 && fetchAt > guardAt, `guardAt=${guardAt} fetchAt=${fetchAt}`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\n✓ test-bili-publish-guard');
