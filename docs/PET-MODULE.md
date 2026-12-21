# 桌宠（旧第三方模块，已退役）

> **P66 起旧第三方桌宠（`Mieksido/surfpet` / feiyu-pet）已退役**：安装器、技巧页底部的「第三方模块 · 桌宠」卡、
> 只服务安装器的测试与文档全部删除；程序目录 `data/pet/app` 已删，`data/pet/chat/` 聊天历史保留。
>
> 新桌宠是**本项目自己的桌面伙伴**：入口在左侧栏「技能 → 桌宠」，源码在
> `plugins/dsh-genzai-sim-agi/pet-app/`，宿主侧是 `lib/pet-runtime.js`（进程看护）+ `lib/pet-api.js`（本地接口）
> + `lib/routes/pet.js`（页面 API）；数据在 `data/pet/`（`settings.json` / `state.json` / `logs/` / `chat/`）。
> 用户指南见 [`docs/PET.md`](PET.md)（P66-S7 重写：装/启停/换装/眼睛/说话/功能键/隐私/排障/数据/回滚）；
> 素材与许可见 [`docs/PET-ASSETS.md`](PET-ASSETS.md)。
>
> 旧整包备份（可还原）：`_work/P66/old-pet/data-pet/`（211 文件 / 33.1MB，含 app/chat/config/host/start.log）；
> 旧 `data/pet/config.json` 已原地改名为 `data/pet/config.json.bak-p66`。
