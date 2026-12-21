/**
 * @file scripts/lib/legacy-runtime-check.mjs
 * @role 同机“旧版 surfcore / 当前版本”共存检查：只读，不修改任何文件。
 * @exports checkLegacyRuntime, formatLegacyRuntime
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * @param {{dshHome?:string, bridgePortBusy?:boolean, snowLumaBusy?:boolean}} opts
 */
export function checkLegacyRuntime({ dshHome = path.join(os.homedir(), '.dsh'), bridgePortBusy = false, snowLumaBusy = false } = {}) {
  const dsh = String(dshHome || '').trim() || path.join(os.homedir(), '.dsh');
  const oldPlugin = path.join(dsh, 'plugins', 'surfcore');
  const oldData = path.join(dsh, 'surfcore');
  const hasOldPlugin = fs.existsSync(oldPlugin);
  let oldDataState = 'missing'; // missing | portal | real
  try {
    const st = fs.lstatSync(oldData);
    oldDataState = st.isSymbolicLink() ? 'portal' : 'real';
  } catch {}
  const hints = [];
  if (hasOldPlugin) hints.push('检测到旧版 surfcore 插件 ~/.dsh/plugins/surfcore：旧版和当前版本不要同时开；先停一个再启动另一个。');
  if (oldDataState === 'real') hints.push('~/.dsh/surfcore 是真实目录（旧版数据）：先备份，再决定是否迁进当前 data/。');
  if (bridgePortBusy) hints.push('3100 已被占用：可能另一个桥接在跑；不要同时启动两个桥接。');
  if (snowLumaBusy) hints.push('SnowLuma 3000/3001 在监听：同一个 QQ 号不能被两个运行端同时登录。');
  return {
    ok: !hasOldPlugin && oldDataState !== 'real' && !bridgePortBusy,
    dshHome: dsh,
    oldPlugin: hasOldPlugin,
    oldData: oldDataState,
    bridgePortBusy: Boolean(bridgePortBusy),
    snowLumaBusy: Boolean(snowLumaBusy),
    hints,
  };
}

export function formatLegacyRuntime(report) {
  const lines = [];
  lines.push(`旧版插件：${report.oldPlugin ? '存在（~/.dsh/plugins/surfcore）' : '没有'}`);
  lines.push(`旧版数据：${report.oldData === 'real' ? '真实目录' : report.oldData === 'portal' ? '传送门（指向当前 data/）' : '没有'}`);
  lines.push(`桥接端口 3100：${report.bridgePortBusy ? '被占用' : '空闲'}`);
  if (report.hints.length) lines.push(...report.hints.map((h) => `提示：${h}`));
  return lines.join('\n');
}
