// 语音包清单/启停默认值回归（纯离线，不下载、不启动任何语音服务）。
//
// 2026-11-12（R2）：网盘与在线下载链路整体删除，语音包必须已经在本机或走「导入离线包」。
// 这条测试钉三件事：
//   1) 默认清单不再带 url/repo/postInstall/verifyDirs 这类下载字段；
//   2) voice-packs.js / 桥接路由 / 插件路由里不能再出现下载或网盘入口；
//   3) 8765 端口与启停脚本名不漂移（语音路由/试音台都按它们）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCE = path.join(REPO_ROOT, 'src', 'voice-packs.js');
const ROUTES = path.join(REPO_ROOT, 'src', 'bridge', 'routes', 'voice.js');
const PLUGIN_ROUTES = path.join(REPO_ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'voice-pet.js');
const { DEFAULT_MANIFESTS } = await import(pathToFileURL(SOURCE).href);

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

console.log('## 1. 默认清单不再带下载字段');
{
  const byId = new Map(DEFAULT_MANIFESTS.map((m) => [m.id, m]));
  ok(byId.has('voice-local'), '仍有本地语音包 voice-local');
  ok(!byId.has('voice-cloud'), '云端包已删除（云端改为桥接直连火山 API）');
  ok(DEFAULT_MANIFESTS.length === 1, '默认清单只剩本地包');
  for (const manifest of DEFAULT_MANIFESTS) {
    for (const field of ['url', 'repo', 'postInstall', 'verifyDirs']) {
      ok(!(field in manifest), `${manifest.id}: 不再声明 ${field}`);
    }
  }
  ok(byId.get('voice-local')?.port === 8765, '本地语音包端口仍是 8765（语音路由/试音台都按它）');
  ok(byId.get('voice-local')?.startScript === 'run.bat', '启动脚本名未变');
  ok(byId.get('voice-local')?.stopScript === 'stop.bat', '停止脚本名未变');
  ok(byId.get('voice-local')?.engineScript === 'gsv.bat' && byId.get('voice-local')?.enginePort === 9880,
    '本地音色引擎仍是 GPT-SoVITS 9880');
  ok(DEFAULT_MANIFESTS.every((m) => m.voices?.length >= 1), '每个包至少声明一个音色（设置页要展示）');
}

console.log('## 2. 下载/网盘代码已经删除');
{
  const source = fs.readFileSync(SOURCE, 'utf8');
  for (const needle of ['safeFetchToFile', 'fetchToLocal', 'codeload.github.com', 'downloadToFile', 'activeInstalls', 'clearPackKeepingAssets']) {
    ok(!source.includes(needle), `voice-packs.js 不再包含 ${needle}`);
  }
  ok(!/async function install\s*\(/.test(source), 'voice-packs.js 不再有 install()');
  ok(!/async function cancelInstall\s*\(/.test(source), 'voice-packs.js 不再有 cancelInstall()');
  ok(!/async function cleanPartial\s*\(/.test(source), 'voice-packs.js 不再有 cleanPartial()');
  // 目录规则仍从仓库位置解析，不写死盘符（换目录/换机器不能指向不存在的位置）。
  const hardcoded = [...source.matchAll(/(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s'"`]*/g)].map((m) => m[0]);
  ok(hardcoded.length === 0, `没有硬编码盘符路径${hardcoded.length ? `（发现 ${hardcoded.slice(0, 3).join(', ')}）` : ''}`);

  const routes = fs.readFileSync(ROUTES, 'utf8');
  for (const needle of ['/api/voice/packs/install', '/api/voice/packs/cancel', '/api/voice/packs/clean']) {
    ok(!routes.includes(needle), `桥接路由不再包含 ${needle}`);
  }

  const pluginRoutes = fs.readFileSync(PLUGIN_ROUTES, 'utf8');
  ok(!pluginRoutes.includes('/voice/packs/netdisk'), '插件路由不再包含 netdisk');
  ok(!pluginRoutes.includes('pan.quark.cn'), '插件路由不再包含网盘链接');
}

console.log('## 3. 包目录解析仍能识别「误填到包目录本身」');
{
  const { resolvePacksDir, detectLocalPack } = await import(pathToFileURL(path.join(REPO_ROOT, 'src', 'voice-pack-status.js')).href);
  ok(resolvePacksDir('D:/x/yuyin/voice-local') === path.resolve('D:/x/yuyin'), '安装位置误填包目录时自动退父目录');
  const missing = detectLocalPack({ baseDir: path.join(REPO_ROOT, 'definitely-not-a-pack-dir'), id: 'voice-local' });
  ok(missing.installed === false, '不存在的目录判为未安装（不抛错）');
}

console.log(failures === 0 ? '\n✅ 语音包默认值/删除下载链回归通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
