/**
 * @file src/capabilities/adapters/local.example.echo/index.js
 * @role P76-S2 内置示例适配器（受信任目录里的唯一内置项）：只用于校验标准与发现链，不接入真实模型、不发任何网络/文件调用。
 * @exports health
 * @note 故意永远报告 unavailable：示例不是可用模型，不能出现在 list 的可用候选中，也不能被路由选中。
 */
export async function health() {
  return {
    state: 'unavailable',
    reasons: [{ code: 'EXAMPLE_ONLY', hint: '离线示例适配器只用于标准校验/测试夹具，未接入真实模型，不会发起调用' }],
  };
}
