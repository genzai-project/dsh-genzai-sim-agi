/**
 * 能力适配器钩子模板（复制到与 manifest.json 同目录的 index.js；或改 manifest.hooks.entry 为同目录其它文件名）。
 * 只导出你需要的钩子：health / estimate / execute / poll / cancel / settle。
 * 约束（完整规范见 docs/CAPABILITY-ADAPTERS.md 与 _work/P76/CONTRACT.md）：
 *   - 只读健康检查，不发收费请求、不启动本地服务；缺依赖返回 unconfigured/unavailable + 人话原因。
 *   - 不把密钥值、原始异常、请求头写进返回值/日志/错误；需要密钥只用 ctx.resolveSecret('已声明的引用名')。
 *   - 错误返回 { code:'CAPABILITY_PROVIDER_ERROR', error:'人话', hint:'下一步' }；只有能证明未计费才标 charged:false。
 *   - 付费适配器必须有 estimate + settle，且价格必须来自 manifest.cost.pricing；估不出来就返回 { ok:false } 让内核拒绝。
 */

export async function health({ manifest }) {
  // 也可在这里做只读探测；返回 { state: 'ready' | 'unconfigured' | 'unavailable', reasons: [{ code, hint }] }
  return { state: 'unconfigured', reasons: [{ code: 'NOT_IMPLEMENTED', hint: '请把模板里的钩子改成你自己的只读健康检查' }] };
}

export async function estimate({ capability, mode, model, params, pricing, manifest }) {
  // 免费：返回 { ok:true, quantity, unit, estimateMicros:0 }；付费：estimateMicros 必须是整数微元且不小于按上限用量的最坏费用。
  return { ok: false, code: 'CAPABILITY_PRICE_UNKNOWN', hint: '模板未实现估价；付费适配器必须按官方价目实现 estimate，否则内核不会发请求' };
}

export async function execute(ctx) {
  // ctx: { taskId, capability, mode, model, params, manifest, now, signal, resolveSecret(ref), reportProgress(obj) }
  // 同步成功可直接返回结果对象（按能力的公共结果形状）；或返回 { status:'succeeded', result, providerUsage }。
  // 异步返回 { status:'running', providerTaskId, progress:{ stage, percent? }, pollAfterMs }，在 poll 里推进到终态。
  return {
    status: 'failed',
    charged: false,
    error: { code: 'CAPABILITY_PROVIDER_ERROR', error: '模板未实现执行钩子', hint: '请把 execute 换成你自己的调用' },
  };
}

// export async function poll({ task, now, providerTaskId }) { /* 返回与 execute 相同的状态形状 */ }
// export async function cancel({ task, now }) { /* 返回 { ok:true, charged?:false, settledMicros?, providerUsage? } 或 { ok:false, error } */ }
// export async function settle({ task, outcome, result, providerUsage, error, estimateMicros }) { /* 返回 { ok:true, quantity, unit, settledMicros, unverified? } */ }
