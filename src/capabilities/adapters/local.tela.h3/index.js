/**
 * @file src/capabilities/adapters/local.tela.h3/index.js
 * @role Tela H3 视频适配器声明入口。
 * @note 真实 hooks（health/estimate/execute/poll/cancel/settle）需要宿主 dataHome、进程 spawn 与 GPU 租约，
 *       由插件 lib/index.js 用 createTelaHooks() 创建后经 createCapabilityService({ adapterHooks }) 注入；
 *       本文件不直接访问网络/文件，未注入时只保留声明式健康检查，不会伪造 execute 成功。
 *       注入点见 _work/P80/s3/WIRING.md。
 */
export const hooks = Object.freeze({});
export default hooks;