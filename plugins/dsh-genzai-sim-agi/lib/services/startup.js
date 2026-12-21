/**
 * @file lib/services/startup.js
 * @role 启动完成弹窗/启动检查 + 插件加载时的桥接/组件自动启动
 * @exports createStartupService
 * @note 定时器仍由 index 创建；本模块只提供动作，避免服务自己持有生命周期定时器。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { shouldRepairStaleBridge } from './bridge-policy.js';

export function createStartupService(deps) {
  const {
    readUnified, bridgeStatus, restartBridge, startBridge, currentDshUrl,
    bridgeStaleReason, platformStartEnabled, platformStartState, startComponent,
    getSchedulerStatus, diagnoseSnowLuma, pluginLog,
    anySubsystemOn = () => false,
  } = deps;
  for (const [name, value] of Object.entries({
    readUnified, bridgeStatus, restartBridge, startBridge, currentDshUrl,
    bridgeStaleReason, platformStartEnabled, platformStartState, startComponent,
    getSchedulerStatus, diagnoseSnowLuma, pluginLog,
  })) {
    if (!value) throw new Error(`createStartupService: 缺少依赖 ${name}`);
  }

  let startupWatcher = null;
  let bridgeRepairBusy = false;
  let staleSkipSignature = '';

  // ── 启动完成弹窗 ────────────────────────────────────────────────────────
  // 用 wscript 的 WScript.Shell.Popup：独立 GUI 窗口，不弹控制台，不依赖 DSH。
  function showStartupPopup(title, text, seconds = 30) {
    if (process.platform !== 'win32' || process.env.SURFCORE_SKIP_AUTOSTART === '1') return false;
    try {
      const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
      if (!fs.existsSync(wscript)) return false;
      const esc = (value) => String(value ?? '').replace(/"/g, '""');
      const body = String(text ?? '').replace(/\r?\n/g, '" & vbCrLf & "');
      const vbs = [
        'Set sh = CreateObject("WScript.Shell")',
        // 64 = vbInformation，4096 = vbSystemModal：强制置顶，避免弹到 DSH 后面。
        `sh.Popup "${body}", ${Math.max(5, Math.round(seconds))}, "${esc(title)}", ${64 + 4096}`,
        '',
      ].join('\r\n');
      const file = path.join(os.tmpdir(), `genzai-startup-${process.pid}-${Date.now()}.vbs`);
      // VBScript 在 wscript 下按 UTF-16LE + BOM 读最稳，中文不会乱码。
      fs.writeFileSync(file, Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(vbs, 'utf16le')]));
      const child = spawn(wscript, ['//nologo', file], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      pluginLog(`启动弹窗已请求：${title}（pid ${child.pid ?? '?'}，${seconds}s）`);
      setTimeout(() => { try { fs.unlinkSync(file); } catch {} }, 120000).unref?.();
      return true;
    } catch (error) {
      pluginLog('启动弹窗失败：', error?.message ?? error);
      return false;
    }
  }

  async function watchStartupCompletion({ qq = true, bili = true } = {}) {
    if (startupWatcher) return startupWatcher;
    startupWatcher = (async () => {
      try {
        const notify = readUnified().config.bridge?.startupNotify !== false;
        if (!notify || (!qq && !bili)) return;
        // DSH 重启/桥接切端口时，鉴权握手可能比 90 秒慢；给 3 分钟，
        // 并在超时前再做一次 final check，避免把“还在连”误报成“DSH 未连接”。
        const until = Date.now() + 180_000;
        const qqReady = (bridge) => {
          const snow = bridge?.snowluma ?? {};
          return Boolean(bridge?.running && bridge?.ok !== false && bridge?.dshReady === true
            && snow.connected === true && snow.accountOnline === true);
        };
        const allReady = (bridge, schedulerRunning) => Boolean(
          (!qq || qqReady(bridge)) && (!bili || schedulerRunning),
        );
        const successLines = (bridge) => {
          const snow = bridge?.snowluma ?? {};
          return [
            '全部启动成功 ✓',
            '',
            ...(qq ? [
              `QQ 桥接：运行中（端口 ${bridge.port ?? 3100}，DSH 已连接）`,
              `SnowLuma：已连接，QQ ${snow.accountOnline ? '在线' : '离线'}`,
            ] : ['QQ：启动开关关闭（未启动）']),
            ...(bili ? ['B站生物钟：运行中'] : ['B站：启动开关关闭（未启动）']),
          ];
        };
        let last = null;
        while (Date.now() < until) {
          const [bridge, schedulerRunning] = await Promise.all([
            bridgeStatus().catch((error) => ({ ok: false, running: false, error: String(error?.message ?? error) })),
            Promise.resolve(getSchedulerStatus().running),
          ]);
          last = { bridge, schedulerRunning };
          if (allReady(bridge, schedulerRunning)) {
            const snow = bridge?.snowluma ?? {};
            pluginLog(`启动检查通过：qq=${qq} bili=${bili} DSH=${bridge.dshBaseUrl ?? '?'} SnowLuma=${snow.connected} 账号=${snow.accountOnline}`);
            showStartupPopup('GENZAI 启动完成', successLines(bridge).join('\n'), 30);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        // 最后一次补查：桥接可能刚好在超时边界上完成 DSH 握手。
        try {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const [bridge, schedulerRunning] = await Promise.all([
            bridgeStatus().catch(() => null),
            Promise.resolve(getSchedulerStatus().running),
          ]);
          if (bridge) last = { bridge, schedulerRunning };
          if (bridge && allReady(bridge, schedulerRunning)) {
            showStartupPopup('GENZAI 启动完成', successLines(bridge).join('\n'), 30);
            return;
          }
        } catch {}
        const bridge = last?.bridge ?? {};
        const snow = bridge.snowluma ?? {};
        const snowDiag = await diagnoseSnowLuma(snow, { bridge }).catch(() => ({ state: 'unknown', hint: '' }));
        pluginLog(`启动检查未通过：qq=${qq} bili=${bili} running=${Boolean(bridge.running)} dshReady=${Boolean(bridge.dshReady)} dshBaseUrl=${bridge.dshBaseUrl ?? '?'} snow=${Boolean(snow.connected)} snowState=${snowDiag.state} account=${Boolean(snow.accountOnline)} scheduler=${Boolean(last?.schedulerRunning)}`);
        showStartupPopup('GENZAI 启动状态', [
          '还没全部就绪：',
          '',
          ...(qq ? [
            `QQ 桥接：${bridge.running ? (bridge.ok ? '运行中' : '运行中但状态异常') : '未运行'}`,
            `DSH：${bridge.dshReady
              ? '已连接'
              : (bridge.dshBaseUrl && bridge.dshBaseUrl !== currentDshUrl()
                ? `桥接还连着旧端口 ${bridge.dshBaseUrl}（当前 ${currentDshUrl()}）`
                : 'DSH 已打开，但桥接还在鉴权/等待连接')}`,
            `SnowLuma：${snow.connected ? '已连接' : `未就绪（${snowDiag.state}）`}`,
            ...(snowDiag.hint ? [`   → ${snowDiag.hint}`] : []),
          ] : ['QQ：启动开关关闭（未启动）']),
          ...(bili ? [`B站生物钟：${last?.schedulerRunning ? '运行中' : '未启动'}`] : ['B站：启动开关关闭（未启动）']),
        ].join('\n'), 40);
      } catch (error) {
        pluginLog('启动完成检查失败：', error?.message ?? error);
      } finally {
        startupWatcher = null;
      }
    })();
    return startupWatcher;
  }

  // 自动拉起桥接（默认关；用户可在设置里开）。
  // 2026-10-22：除了启动时检查一次，再加一个 2 分钟自愈轮询 ——
  // DSH 重启后端口会变，桥接如果还连着旧端口，下一次轮询会自动重启它（而不是等用户发现）。
  async function maybeAutoStartBridge() {
    if (bridgeRepairBusy) return;
    bridgeRepairBusy = true;
    try {
      if (process.env.SURFCORE_SKIP_AUTOSTART === '1') return;
      // 自动启动只决定「没在跑时要不要拉起」；已经在跑的桥接即使自动启动关闭，
      // 也要继续做端口漂移自愈（否则手动启动后 DSH 重启端口就断了）。
      const autoStart = platformStartEnabled('qq');
      const status = await bridgeStatus();
      if (status.running) {
        const stale = bridgeStaleReason(status);
        if (!stale) { staleSkipSignature = ''; return; }
        // P36：残留桥接只有“随 DSH 启动”开着、或有子系统需要工具通道时才修；
        // 否则不复活，只记一行（同一原因不刷屏），由开关页显示「残留 + 修复」。
        let subsystemOn = false;
        try { subsystemOn = anySubsystemOn() === true; } catch { subsystemOn = false; }
        const decision = shouldRepairStaleBridge({ autoStart, anySubsystemOn: subsystemOn });
        if (!decision.repair) {
          if (staleSkipSignature !== stale) {
            staleSkipSignature = stale;
            pluginLog(`autoStartBridge：${stale}；没有子系统需要、自动启动也关着，保持原样（可在开关页手动修复）`);
          }
          return;
        }
        staleSkipSignature = '';
        pluginLog(`autoStartBridge：${stale}（${decision.reason === 'auto-start' ? '自动启动已开' : '有子系统在用'}），自动重启`);
        const restarted = await restartBridge({ dshWebUrl: currentDshUrl() });
        pluginLog('autoStartBridge 重启结果：', restarted.message || restarted.error || '');
        return;
      }
      staleSkipSignature = '';
      if (!autoStart) return;
      pluginLog('autoStartBridge：桥接未运行，尝试启动');
      const result = await startBridge({ dshWebUrl: currentDshUrl() });
      pluginLog('autoStartBridge 结果：', result.message || result.error || '');
    } catch (error) {
      pluginLog('autoStartBridge 失败：', error?.message ?? error);
    } finally {
      bridgeRepairBusy = false;
    }
  }

  // 插件加载时的另外两项自动启动：桌宠独立；语音依赖 QQ 桥接，必须等桥接起来再拉。
  async function autoStartConfiguredComponents() {
    if (process.env.SURFCORE_SKIP_AUTOSTART === '1') return;
    const starts = platformStartState();
    // 桌宠是第三方模块，不在自动启动里；由用户在「技巧库 → 第三方模块 · 桌宠」手动启动。
    if (starts.voice) {
      const status = await bridgeStatus().catch(() => ({ running: false }));
      if (!status.running) {
        pluginLog('autoStart 语音跳过：QQ 桥接未运行');
        return;
      }
      const result = await startComponent('voice', { voicePack: starts.voicePack }).catch((error) => ({ ok: false, error: error?.message ?? error }));
      pluginLog('autoStart 语音结果：', result.message || result.error || (result.ok ? 'ok' : '失败'));
    }
  }

  return { showStartupPopup, watchStartupCompletion, maybeAutoStartBridge, autoStartConfiguredComponents };
}
