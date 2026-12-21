/**
 * @file lib/services/bridge-target.js
 * @role 当前 DSH 地址 + 运行中桥接是否仍指向本仓库/本 DSH
 * @exports createBridgeTarget
 */
import path from 'node:path';

export function createBridgeTarget({ ctx, qqbotRoot }) {
  if (!ctx) throw new Error('createBridgeTarget: 缺少依赖 ctx');
  if (!qqbotRoot) throw new Error('createBridgeTarget: 缺少依赖 qqbotRoot');

  function currentDshUrl() {
    try {
      const ws = ctx.get('webServer');
      if (ws?.port) return `${ws.protocol || 'http:'}//127.0.0.1:${ws.port}`;
    } catch {}
    return String(process.env.DSH_WEB_URL ?? '').trim();
  }

  // 桥接是否还是“上一轮 DSH 的”：旧版本不报 root/dshBaseUrl，或者端口已经变了。
  function bridgeStaleReason(status) {
    if (!status?.running) return '';
    const runningRoot = status.root ? path.resolve(String(status.root)) : '';
    if (!runningRoot || runningRoot !== path.resolve(qqbotRoot)) {
      return `桥接还在旧目录（root=${status.root ?? '未知'}）`;
    }
    const expected = currentDshUrl().replace(/\/+$/, '');
    const actual = String(status.dshBaseUrl ?? '').trim().replace(/\/+$/, '');
    if (!actual) return '桥接是旧版本，无法报告 DSH 地址';
    if (expected && actual !== expected) return `桥接还连着旧 DSH（${actual} ≠ ${expected}）`;
    return '';
  }

  return { currentDshUrl, bridgeStaleReason };
}
