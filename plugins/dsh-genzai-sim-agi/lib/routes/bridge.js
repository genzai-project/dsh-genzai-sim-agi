import { readJsonObject } from '../plugin-utils.js';

/**
 * @file lib/routes/bridge.js
 * @role /bridge 控制面：桥接/平台/SnowLuma 启停、内心活动代理、B站记忆刷新
 * @exports createBridgeHandler
 */
export function createBridgeHandler(deps) {
  const {
    json, readBody, bridgeStatus, startBridge, stopBridge, restartBridge,
    startComponent, runLaunchAction, launchSnowLuma, watchStartupCompletion,
    findSnowLumaInstall, normalizeSnowLumaInstall, snowLumaMissingReport,
    saveQqConfig, currentDshUrl, bridgeStaleReason, startSchedulerNow,
    platformStartState, callBridge, refreshBiliToQq,
    statusCache = null,
  } = deps;
  for (const [name, value] of Object.entries({
    json, readBody, bridgeStatus, startBridge, stopBridge, restartBridge,
    startComponent, runLaunchAction, launchSnowLuma, currentDshUrl,
    bridgeStaleReason, startSchedulerNow, platformStartState, callBridge,
  })) {
    if (!value) throw new Error(`createBridgeHandler: 缺少依赖 ${name}`);
  }

  return async function handleBridge(req, res) {
    if (req.method === 'GET') { json(res, 200, { ok: true, status: await bridgeStatus() }); return; }
    const body = await readJsonObject(readBody, req);
    const action = String(body.action ?? 'status');
    // 任何控制面动作都可能改变桥接/调度/语音状态；先失效状态缓存，下一次读请求重新取。
    if (action !== 'status') statusCache?.invalidate?.('');
    if (action === 'status') { json(res, 200, { ok: true, status: await bridgeStatus() }); return; }
    if (action === 'start') {
      json(res, 200, await startBridge({ dshWebUrl: currentDshUrl() }));
      return;
    }
    if (action === 'start-qq') {
      // 手动启动 QQ：与自动启动开关解耦；自动启动只管插件加载时是否拉起。
      json(res, 200, await startComponent('qq'));
      return;
    }
    if (action === 'start-bili') {
      json(res, 200, await startComponent('bili'));
      return;
    }
    if (action === 'start-selected' || action === 'start-components') {
      json(res, 200, await runLaunchAction('start', body));
      return;
    }
    if (action === 'stop-selected' || action === 'stop-components') {
      json(res, 200, await runLaunchAction('stop', body));
      return;
    }
    if (action === 'start-all') {
      // 手动「一键启动」：不再受自动启动开关影响；自动启动只在插件加载时读开关。
      const starts = platformStartState();
      const status = await bridgeStatus();
      const stale = bridgeStaleReason(status);
      const dshWebUrl = currentDshUrl();
      const bridge = stale ? await restartBridge({ dshWebUrl }) : await startBridge({ dshWebUrl });
      const schedulerState = startSchedulerNow({ manual: true });
      const snowluma = await launchSnowLuma();
      const coreOk = bridge?.ok !== false && schedulerState.running;
      const message = [
        bridge?.message,
        schedulerState.running ? 'B站生物钟在跑' : 'B站生物钟未启动',
        snowluma?.message || snowluma?.error,
        '启动完成后会弹窗告诉你结果',
      ].filter(Boolean).join('；');
      json(res, 200, {
        ok: coreOk,
        pending: true,
        message,
        bridge,
        scheduler: schedulerState,
        snowluma,
        platformStart: starts,
      });
      void watchStartupCompletion({ qq: true, bili: true });
      return;
    }
    if (action === 'start-snowluma') {
      json(res, 200, await launchSnowLuma());
      return;
    }
    if (action === 'detect-snowluma') {
      // 可选 path：用户点「浏览…」选了解压目录/app 目录/launcher.bat 时，**只验证这个路径**——
      // 用户明确选了一个，就不能悄悄回退去猜别的目录（否则会"检测成功"但保存的是另一份安装）。
      const picked = String(body.path ?? '').trim();
      const direct = picked ? normalizeSnowLumaInstall(picked) : null;
      const found = picked
        ? (direct ? { ok: true, ...direct, tried: [{ path: picked, ok: true }] } : { ok: false, tried: [{ path: picked, ok: false }] })
        : findSnowLumaInstall();
      if (!found.ok) {
        // 失败必须有结构化报告：code + 人读的 error + 下一步 hint + 试过的路径（AGENTS 1.7）。
        const report = snowLumaMissingReport({ picked, tried: found.tried.map((x) => x.path).slice(0, 12) });
        json(res, 200, { ok: false, code: report.code, title: report.title, error: report.error, hint: report.hint, tried: report.tried });
        return;
      }
      saveQqConfig({ snowluma: { launcherPath: found.root, allowLaunch: true } });
      json(res, 200, { ok: true, found: true, path: found.root, launcher: found.launcher, message: `已找到 SnowLuma：${found.root}` });
      return;
    }
    if (action === 'stop') { json(res, 200, await stopBridge()); return; }
    if (action === 'restart') {
      json(res, 200, await restartBridge({ dshWebUrl: currentDshUrl() }));
      return;
    }
    if (action === 'refresh-bili') { json(res, 200, await refreshBiliToQq({ callBridge })); return; }
    json(res, 400, { ok: false, error: '未知 action' });
  };
}
