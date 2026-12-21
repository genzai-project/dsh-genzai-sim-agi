# dist/ —— GENZAI 安装包（当前版本）

> 这里放**给最终用户**的安装入口，不是旧版的 v0.3.2 安装器。
> 旧安装包已归档到 `_work/legacy-2026-11-08/dist/`，不再随项目分发。

## 目录

```
dist/
├── README.md               # 本文件
└── installer/
    ├── install.bat         # 双击安装（调用 install.mjs）
    ├── install.mjs         # 检查环境 → 装依赖 → 注册 DSH → 生成配置
    ├── check.bat           # 双击自检（生成 诊断报告.txt）
    ├── doctor.mjs          # 只读自检，不输出任何令牌
    └── 反馈模板.txt         # 报障时照这个填
```

## 怎么装

前提：Windows 10/11、已安装并打开过一次 DSH；Node 可以是系统安装的 22.13+，也可以是 DSH 自带的运行时
（`install.bat` / `check.bat` 会用 `scripts/resolve-node.cmd` 自动找，不要求 node 在 PATH 里）。
QQ 还需要自己安装 SnowLuma 并扫码登录（本项目不下载、不打包 SnowLuma）。

1. 把完整项目目录解压到任意位置（不要把 `dist/` 单独拿出去）。
2. 双击 `dist/installer/install.bat`。
3. 看到「已注册到 profile」后，完全退出 DSH 再打开。
4. 打开 DSH 主界面，点左侧栏 **GENZAI** 图标。
5. 在「开关」页启动 QQ，在「QQ」页填管理员 QQ 和白名单群。

只检查环境、不写文件：

```bat
dist\installer\install.bat --check
```

指定 profile：

```bat
dist\installer\install.bat --profile desktop
```

## 装完自检

双击 `dist/installer/check.bat`，会生成 `dist/installer/诊断报告.txt`。
报告只写「已配置/未配置」和日志尾部，**不读取 token 明文**。

## 注意

- `node_modules` 必须是真实目录。如果它是指向旧仓库的 junction，安装器会停下，
  避免把依赖写进旧项目；删掉链接后重新运行即可。
- `config.json` 只在不存在时从模板生成，不会覆盖你已有的配置。
- 本安装器不联网下载代码；要更新版本，用新目录替换后重跑。
- `dist/` 不进入发布清单（`release/install-manifest.json` 排除）。
