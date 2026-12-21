// "叫我起床"式监听：只在出现**该回的弹幕**时退出，把消息交给 agent（我）去回。
// 与 danmaku-auto.mjs 的区别：它不发弹幕，只负责"发现 → 退出 → 让 agent 接手"。
//
//   node danmaku-await.mjs --room <房间号> --operator-uid <uid> --anchor-uid <uid> \
//        [--timeout 900] [--no-catchup]
//
// 退出时输出（供 agent 解析）：
//   AWAIT_HIT uid=.. uname=.. dmid=.. text=..
//   AWAIT_TIMEOUT  （在 timeout 秒内没有需要回复的弹幕）
//
// 状态文件 %USERPROFILE%\.dsh\surfcore\bili\wait-state.json 记录最后处理时间，
// 启动时会用 gethistory 补一遍"我上任监听退出到这次启动之间"漏掉的弹幕。
//
// ⚠️ 2026-10-26：本脚本**未实现**，先明确退出，不要假装能用。
// ⚠️ 2026-11-07：清理掉 process.exit(3) 之后 360 行**永远不可达**的实现（约 20 KB），
//    原件完整保存在 _quarantine/2026-11-07/danmaku-await.unreachable.mjs，可直接搬回来继续写。
//    那段代码还有一处已知缺陷：用了从未定义的 `statePath`（启动即 ReferenceError）。
//
// 退出码 3 = 未实现，调度器收到后停止重试（只记一条日志）。
// 要真正实现需要：① 补状态文件路径；② 真机开一次直播间验证；③ 补一条回归。
// 见 docs/RISK_REGISTER.md R30。
console.error('[danmaku-await] 未实现：直播间弹幕监听尚未实现（2026-10-26 标注，RISK R30）。')
process.exit(3)
