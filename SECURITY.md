# 安全政策

## 报告问题

如果你发现安全问题（密钥泄漏、权限过宽、外网可达、可绕过发送闸门等）：

- **不要**在公开 issue 里贴 token、cookie、QQ 号、聊天记录或完整日志。
- 用 GitHub 的 **Private vulnerability reporting**（仓库 Security 页）私下报告；没有该入口时，先发一条不含敏感细节的公开 issue，说明“需要私下联系”。
- 请提供：影响范围、复现步骤（脱敏）、版本号、是否已在本机复现。

## 支持范围

- 当前版本 2.0.0（首个公开版；版本号以 `docs/PROJECT-STATE.md` 为准）；旧版本只做迁移建议，不保证补丁。
- 手机端（P56）：默认关闭、只局域网；无 TLS，内容 E2EE 但元数据可见；PWA 钥匙在 IndexedDB（非硬件隔离）；
  撤销需下次联网生效。完整限制见 [docs/MOBILE.md](docs/MOBILE.md) §5。手机端安全问题按同一私下渠道报告。
- 第三方运行时（SnowLuma、Electron 桌宠、yt-dlp/ffmpeg）的安全问题请找对应项目；本项目只负责不把它们错误地暴露出去。

## 边界

- 安全页是“证据页”，不是杀毒软件；能证明/不能证明什么见 [docs/SECURITY.md](docs/SECURITY.md)。
- 不防当前 Windows 用户本人、管理员、已解密的内存。
- 不要在公开仓库提交 `data/`、`config.json`、`state/` 或任何密钥。
- 许可边界：本项目有权许可的部分采用 **Apache-2.0**（见 `LICENSE`、`NOTICE`）；第三方组件各按原许可，不在本项目授权范围内。第三方运行时/依赖（如 SnowLuma、Electron、Live2D 等）的安全问题先找对应上游；这里的来源/许可见 [docs/ACKNOWLEDGEMENTS.md](docs/ACKNOWLEDGEMENTS.md) 与 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)，不构成法律意见或对第三方安全性的担保。
