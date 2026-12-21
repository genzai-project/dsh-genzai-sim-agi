// 语音包"已安装 ≠ 能运行"的回归。
//
// 2026-11-10 现场：用户把 voice-local 离线包整个拷到 <本机路径>\，
// 文件全在（config.toml/models/vendor/.venv），状态显示"已安装"；一点启动，
// 几秒就退出，日志只有 `did not find executable at D:\surfcore-poc\pack\...\python313\python.exe`
// —— 因为 .venv/pyvenv.cfg 里的 home 还是**打包机**的绝对路径。
//
// 这里钉住三件事：
//   1) 正常包：envOk=true；
//   2) 跨机器拷来的包（home 指向别处）：envOk=false 且 hint 告诉用户怎么修；
//   3) 用产品自带的 rewriteVenvConfig（导入离线包时走的就是它）修完，envOk 变 true。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createVoicePacks } from '../src/voice-packs.js';
import { rewriteVenvConfig } from '../src/voice-pack-import.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-voice-env-'));
const packDir = path.join(tmp, 'voice-local');
const cfg = { voicePacks: { dir: tmp } };

function write(file, text = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

async function localStatus() {
  const st = await createVoicePacks(cfg).list();
  return st.packs.find((p) => p.id === 'voice-local');
}

try {
  // 一个"文件齐全"的包：安装标记 + 两套 venv + 包内 runtime。
  write(path.join(packDir, 'config.toml'), '[voxd]\n');
  for (const [venv, ver] of [['.venv', '313'], ['.venv-gsv', '312']]) {
    write(path.join(packDir, 'runtime', `python${ver}`, 'python.exe'), '');
    write(path.join(packDir, venv, 'Scripts', 'python.exe'), '');
    write(path.join(packDir, venv, 'pyvenv.cfg'),
      `home = ${path.join(packDir, 'runtime', `python${ver}`)}\ninclude-system-site-packages = false\n`);
  }

  const healthy = await localStatus();
  assert.equal(healthy.installed, true, '文件齐全应显示已安装');
  assert.equal(healthy.envOk, true, 'home 指向包内 runtime 时应 envOk=true');

  // 模拟"打包机路径"：文件都在，但 home 指到本机不存在的地方。
  for (const [venv, ver] of [['.venv', '313'], ['.venv-gsv', '312']]) {
    write(path.join(packDir, venv, 'pyvenv.cfg'),
      `home = D:\\surfcore-poc\\pack\\voice-local\\runtime\\python${ver}\ninclude-system-site-packages = false\n`);
  }
  const moved = await localStatus();
  assert.equal(moved.installed, true, '坏环境仍然是"已安装"（文件在）');
  assert.equal(moved.envOk, false, 'home 指向别处时必须 envOk=false');
  assert.match(moved.envHint, /重新导入/, 'hint 必须告诉用户怎么修');

  // 产品自带的修复路径：导入离线包时调用的就是 rewriteVenvConfig。
  await rewriteVenvConfig(packDir, { versions: ['313', '312'] });
  const fixed = await localStatus();
  assert.equal(fixed.envOk, true, 'rewriteVenvConfig 之后必须 envOk=true');
  assert.equal(fixed.envHint, '', '修好后不再有 hint');
  const home = /^\s*home\s*=\s*(.+)$/m.exec(fs.readFileSync(path.join(packDir, '.venv', 'pyvenv.cfg'), 'utf8'))[1];
  assert.equal(path.resolve(home.trim()), path.resolve(path.join(packDir, 'runtime', 'python313')), 'home 必须指回包内 runtime');

  console.log('✅ 语音包环境检查（envOk/envHint + rewriteVenvConfig）通过');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
