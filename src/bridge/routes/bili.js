/**
 * @file src/bridge/routes/bili.js
 * @role 桥接 B站只读状态/手动触发路由
 * @exports createBiliRoutes
 */
export function createBiliRoutes({ getCfg, biliMemory, getBiliDynamics, getBiliShare, currentRoleHint }) {
  if (!getCfg || !biliMemory) throw new Error('createBiliRoutes: 缺少 cfg/biliMemory');

  return {
    status(req, res, url, sendJson) {
      const cfg = getCfg();
      sendJson({
        enabled: cfg.biliBridge?.enabled !== false,
        memory: biliMemory.status(),
        dynamics: getBiliDynamics()?.status() ?? { enabled: false },
        share: getBiliShare()?.status() ?? { enabled: false },
        groups: {
          allow: cfg.allow?.groups ?? [],
          dynamics: cfg.biliBridge?.dynamics?.groups ?? [],
          share: cfg.biliBridge?.share?.groups ?? [],
        },
      });
    },

    promptPreview(req, res, url, sendJson) {
      const text = String(url.searchParams.get('text') ?? '').slice(0, 500);
      sendJson({
        ok: true,
        text,
        briefChars: (biliMemory.briefBlock() ?? '').length,
        recall: biliMemory.recallBlock(text),
        roleHint: currentRoleHint(),
      });
    },

    async memoryRefresh(req, res, url, sendJson) {
      const stats = await biliMemory.refresh({ force: true });
      sendJson({ ok: stats?.ok !== false, stats });
    },

    async shareNow(req, res, url, sendJson) {
      const share = getBiliShare();
      if (!share) { sendJson({ ok: false, error: '分享调度未启用（检查 biliBridge.share / 白名单群）' }, 400); return; }
      const result = await share.fireNow();
      sendJson({ ok: result?.ok !== false, result });
    },

    async dynamicsPoll(req, res, url, sendJson) {
      const dynamics = getBiliDynamics();
      if (!dynamics) { sendJson({ ok: false, error: '动态同步未启用（检查 biliBridge.dynamics / 白名单群）' }, 400); return; }
      const result = await dynamics.pollOnce();
      sendJson({ ok: result?.ok !== false, result });
    },
  };
}
