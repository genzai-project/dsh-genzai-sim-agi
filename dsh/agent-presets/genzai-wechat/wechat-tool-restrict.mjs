// re-export 壳：wechat-tool-restrict 的权威实现只有一份，在
// plugins/dsh-genzai-sim-agi/wechat-tool-restrict.mjs（bundle 内，preset 行按包名引用）。
//
// 与 qq-chat-v2/qq-tool-restrict.mjs 同一做法：保留这个壳只是为了仓库里按老路径
// import/读文件的脚本（test-agent-preset-patches / test-audit-setup-guards 等）继续工作，
// 并明确指向唯一实现。
export * from '../../../plugins/dsh-genzai-sim-agi/wechat-tool-restrict.mjs'
