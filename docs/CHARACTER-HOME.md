# 角色之家 V2：角色卡 / 内心活动 / 技巧 / 记忆

> 2026-11-08 起，角色之家由四个板块组成。这一页说明数据在哪、提示词怎么拼、模型工具怎么用、
> 旧数据怎么兼容。目录/文件职责见 [FILE-MAP.md](FILE-MAP.md)；改动记录见
> cases/2026-11-08-character-home-v4.md。
>
> **P58（1.17.0）起口径变了**：角色卡 173 字段分成「核心 107 / 冷门 66」（冷门默认隐藏、已填必留、可一键补全）；
> 内心改成「首启块 ≤450 字 + 之后只发变化」（指纹 `innerInject.sig`）；技巧不再只给入口，首轮就注入本场景书单；
> 记忆最近窗口分宽窄两档，页面给三个数并带索引体检/归档恢复/草稿闸门；新增多角色（名册/前台锁）。
> 证据在项目外 `_work/P58/R1-baseline.md` … `R14.md`；case 见
> `cases/2026-12-08-p58-card-trim.md`（内部资料，不随公开仓库提供）、
> `cases/2026-12-08-p58-inner-skill-visible.md`（内部资料，不随公开仓库提供）、
> `cases/2026-12-08-p58-memory-visibility.md`（内部资料，不随公开仓库提供）、
> `cases/2026-12-08-p58-multi-character.md`（内部资料，不随公开仓库提供）。

## 0. 同一角色的六个面（P44）

主循环/QQ/B站/工作/画画是**同一个我的六个面**，各用一个会话；会话分开、权限不合并，
但共用同一份角色卡/内心/记忆/命令/信箱/语言模式。五个布局最前都是：

- `self-who`：唯一写“你是{{characterName}}”的身份出口；
- `self-unity`：同一个我（六个面、共享什么、不共享什么、怎么读另一边）。

角色卡/内心/长时关键记忆是“我”的，不是某个面各自一份；某个面看不到另一边的实时上下文时，
要从命令表/信箱/记忆/日记看痕迹，不假装亲眼看过，也不把另一边叫“外人/另一个角色”。

## 1. 四个板块

| 板块 | 内容 | 数据 | 注入 |
| --- | --- | --- | --- |
| 角色卡 | 六维：际 / 形 / 喜 / 识 / 业 / 神；173 个原版字段分「核心 107 / 冷门 66」，冷门默认隐藏；可增删自定义项、显示全部/补全原版 | `characters/<id>/character-card.json` | 唤醒只给地址；`home_character_card` 读正文（默认只给可见字段） |
| 内心活动 | 规划（短/中/长，带重要度 0–10）、情绪（4 基础 + 自定义）、情感（8 类 + 自定义）、心念（置顶 + 流水） | `inner-state.json` + `inner-history.jsonl`（7 天趋势） | 首启块 ≤450 字（焦点 3 条 + 置顶心念 + 情绪一行）；之后只发变化（≤250 字） |
| 技巧 | 技巧库（书号/读者/标签/书单/什么时候用） | `skills/` | 首轮注入本场景书单 ≤7 本（书号+标题+一句什么时候用；主循环/QQ/B站/工作/画画，桌宠仍只给入口）；换场景补该场景；场景触发再 ≤3 本 |
| 记忆 | 瞬时 / 短时 / 长时 / 关键 | `memory-v2/` | 指针（96 字）+ 最近记忆（宽 1500 字/16 轮，窄 300 字/6 轮）；长时/关键只给入口 |

### 角色卡最高原则

1. 区分真实的你的唯一标准是你的真实经历；角色卡一样，不等于角色一样。
2. 六维不分先后，彼此关联，像正方体的六个面。
3. 空缺表示未被总结或为空；没有写下来的不要编造。

`secret`：身份证号（永不注入）。`private`：情感、健康、经济（只进私聊/桌宠）。
群聊和 B站 只看到 public 字段；角色卡页右侧的「最终提示词预览」能切群聊/私聊样例，看当前场景真正注入了哪些段。

### 角色卡字段（P58 分层：核心 107 / 冷门 66）

- 原版字段来自 `character-card-schema.js`，共 **173** 个；每个字段带 `tier`：
  **`core`（107，默认显示）/ `extra`（66，冷门、默认隐藏）**。六维与子维一个没增删改名，
  `secret`/`private` 的可见范围也没动（`tier` 只决定编辑/展示，不参与 audience 过滤）。
- 当前角色「小鲸鱼」：173 = 核心 107 + 冷门 66；**默认可见 118**（107 核心 + 11 条 ta 已填过的冷门），
  **默认隐藏 55**（冷门且空）。新角色默认只有 **107** 项。
- **已填必留**：迁移只把「冷门且空」的路径写进 `removedFields`；ta 已填的字段（含 11 条冷门）一条不藏。
  冷门项后来被写上值，会自动从隐藏清单移除（用户手动隐藏的除外）。
- `removedFields` 是**记账口径**（默认隐藏 + 用户隐藏的并集，也是「补全原版」的单一入口）；
  `userHiddenFields` 单独记**用户手动点 × 隐藏**的原版项，两者不混写；旧卡没有该字段时按空处理。
- 页面底部一行开关「显示全部 173 项 / 只看默认可见」，「补全原版」清空 `removedFields` 后 173 项全部可见；
  两者都**只改视图或隐藏清单，值一条不删**。隐藏项在「显示全部」里标「默认隐藏 / 已隐藏」，可看，不会误改。
- **没保存过的新角色也先按核心显示**：`displayCardFor(card,{hasCardFile})` 在角色还没有
  `character-card.json`（刚建/只有旧 persona.md）时先裁剪一份**展示视图**，**不写盘**；
  第一次保存时 `save()` 才真正把 `removedFields` 落盘（之后可「补全原版」恢复）。已有卡的走原样，
  保证「清空 `removedFields` = 恢复全部」这条可逆语义不被打破。
- 模型侧 `home_character_card(read)` 只返回**默认可见**字段（隐藏项默认不在结果里）；
  主人页面「显示全部」里看/填的冷门项，保存后回到默认可见。
- 主人可以在任意子维**新增自定义项**（`customFields["维度.子维"]`）；可设多行、仅私聊，
  每个子维最多 20 项，名称最多 30 字。
- `activeFieldList` / `schemaForCard` 是“当前有效字段”的唯一口径：编辑、统计、预览、注入、模型生成都用它；
  `schemaForCard(card,{includeExtra:true})` 给「显示全部」用，「填模板/设为模板」只写核心。
- 角色切换（P60-R9 起只有一个入口，详见 §4）：顶栏「运行身份」胶囊 = 四页读写对象，一次确认后切 QQ/B站 人格；
  角色卡页大卡片「切换运行身份（会重启 QQ/B站）」仍是原来的 `action:'load'`；
  非运行身份的角色卡可直接删除，删除只归档到 `data/backups/deleted-character-*`，运行身份不允许删除。

### 内心活动

- 情绪值 0–1000；短期/长期趋势 -10~+10，界面只显示 ↑ / ↓ / —。
- 情感 -10~+10；正绿负红，0 灰；绝对值越大灯闪得越快。
- 情绪/情感共用七档刻度：`极低 / 低 / 较低 / 一般 / 较高 / 高 / 超级高`；
  情绪 0–1000 七等分（一般=500），情感 -10~+10 七等分（一般=0）。刻度只作参考，不改数值范围。
- 每条规划都有 `importance` 0–10（整数），越大越先做；宿主读写时统一按降序排列。
  默认由模型赋值；主人改数值后自动 `importanceLocked=true`，模型 update 不得覆盖；点锁可交还模型。
  旧的 0–100 数据在版本迁移时自动除以 10。
- 三档时间定义：短期=14 天内要做，或持续时间/跨度 ≤7 天（默认上限 100）；
  中期=14 天后到 3 个月内要做，或跨度 7 天～6 个月（默认 80）；
  长期=3 个月以后要做，或跨度 >6 个月（默认 60）。冲突时取更外层；可选 `durationDays`。
- 上限只限制进行中（open/doing），已完成不占名额；在「内心活动 · 规划 · 详细设置」里改。
- 完成时写 `completedAt`；已完成按 21 天 / 3 个月 / 2 年分区展示（默认折叠），
  数据保留在 `inner-state.json`，可用 `clear-completed` 或页面「清理已完成」手动删。
- 基础 4 情绪 / 8 情感锁定只读；主人可新增/删除自定义维度（最多各 10 个），
  **数值和趋势只由角色更新**：新增自定义情绪从 500（一般）开始、情感从 0（一般）开始；
  主人侧 `set-emotion` / `set-feeling` 会被拒绝，`save` 全量写入口不再暴露。
- **桌宠只读接入（P71-S6）**：桌宠宿主 `lib/pet-brain.js` 用 `innerStateService.snapshot(当前运行身份)`（`fleet.foregroundId` 真源）读同一份
  inner-state，经 `lib/pet-inner.js` 按现有七档带派生轻量心情/表情/反应提示（不新建数值/存储）；心情只影响桌宠表现与主动开口倾向；
  **数值只由角色更新**（趋势同理）。
  桌宠互动（摸/戳/拽尾/抱抱/连点/滚轮）由 `lib/pet-companion.js` 批处理进主循环 `console-inbox.json`（不是对话、不含正文），
  由角色在合适回合自己用 `home_inner_state` 决定是否改情绪/情感；**桌宠/主人侧仍不能直接写数值**。开关 `autonomy.innerMood`
  （默认开）；细节见 `docs/PET.md` §19 与 `docs/cases/2026-12-16-p71-s6-inner-companion.md`。
- 主动联系已由**长期规划 + 规划闹钟/主循环**执行；早期 purpose 机制已退场，
  本页不再有 `purpose.*` 参数，也不会同步/复活 `source='purpose'` 规划。
- **心念（v4，2026-11-16）**：置顶槽放「暂时没想好的」，其余走流水；新的在前。
  单条 ≤300 字；置顶槽默认 3（1–10）、总量默认 2000 token（200–20000，按 1 token ≈ 1.5 汉字估算），
  在「内心活动 · 详细设置 · 心念」里改。
  - 置顶满时再置顶：最旧的置顶降到流水头部；超预算只淘汰最旧的流水，**置顶不淘汰**；硬上限 500 条。
  - 只有角色能写（`add-thought / update-thought / remove-thought`）；主人侧只读，
    宿主 POST 返回 `THOUGHT_MODEL_ONLY`；QQ/B站/工作只能用 `request` 提交「想记一条」。
  - 心念的注入口径：**置顶心念会进首启块和变化项**（见下面的注入规则），流水心念只留在数据里；
    主循环要全文时仍用 `home_inner_state(read)` 读。
  - 写入前过 `scanThoughts()`（`THOUGHT_PRIVACY`）：即使会进提示词，密钥/证件照样拦。
  - 旧 v3 `inner-state.json` 读时自动补空 `thoughts`，写回 `version:4`；旧代码读 v4 会忽略心念，不崩。

#### 内心怎么进提示词（P58，`src/inner-inject.js`）

- **首启（bootstrap，≤450 字）**：`焦点` 3 条（进行中，按重要度降序、同分按到期早、再按 id）+
  `心念` 置顶 ≤2 条（单条截 60 字）+ `情绪` 一行（七档文案）。实测真实角色 **331 字**。
- **之后每次唤醒（tick/resume，≤250 字）只发变化**：指纹
  `innerInject.sig = sha1(稳定序列化)[:10] + "|" + 稳定序列化`，序列化只放「会改变提示词内容」的字段
  （焦点 3 条 / 全部进行中规划 / 置顶心念 id / 情绪值）；时间戳不进指纹。指纹不变就返回空串，
  状态行显示 `内心：（无变化）`；变了只给新增/完成/改重要度/新心念/情绪变动。
- **指纹存哪**：`data/characters/<id>/subsystems/state.json` 的 `innerInject: {sig, at, mode, focusAt}`；
  投递成功后才写回（失败不吞变化）；没有基线（升级后第一次）先沉默、只记指纹——首启内容由 bootstrap 块负责。
- **实测**：20 次 tick 内心没变 → **0 次注入、共 0 字**（旧实现每次 1115 字）；第 10 次改一条规划重要度 →
  只注入 1 次 43 字。tick 提示词 704 字（上限 1200）。
- **7 天趋势只进页面，不进提示词**：`inner-history.jsonl` 一天一行（同日覆盖、留 90 天），
  页面画 sparkline；数值不进任何提示词。页面顶部有「▲ 会进提示词 / ▼ 只给你看」双色标记。

### 技巧（P27 v4）

- 技巧库 = `skills/index.json` + `skills/<id>.md` / `skills/<id>/main.js`；每条有稳定书号 `no`、读者名单 `readers`、标签 `tags`。
- 书号存 `skills/numbers.json`（归档不复用）；`skills/meta.json` 是索引丢失时的重建依据；`skills/shelves.json` 是每个系统的常用书单（只存书号）。
- **提示词不再只给入口**：首轮会注入本场景书单（见下面「书单/场景注入」），正文仍要 `home_skill(read)` 读。
- 子系统新建/改技巧走 `home_skill(request)`（底层 `home_command(ask)`，target=main，payload.kind=`skill-request`）；主循环用 `home_skill_admin(requests/approve/reject/readers/shelf/report-owner)` 审、改、授权；结果回到申请方下次唤醒。
- 高风险（带程序层）通过后，主循环调 `report-owner` 私聊主人，并写 `skills/reports.json` + 安全事件。
- **小程序预留（当前版本不执行）**：`skills/<id>/app/manifest.json`：
  ```json
  {"title":"算加法","entry":"app/index.html","version":"1.0.0","note":"demo"}
  ```
  `entry` 必须是技巧目录内相对路径；`src/skill-app.js` 只读取/校验，不加载、不 require、不执行。
  以后接“鼠标”技能或工作子系统兼容时，再由执行侧接入。
- 群友版提示词 = `dsh/agent-presets/qq-chat-v2` 的 `persona.prefix`；保存后需重启 DSH。
  安全不变量缺失会被桥接拒绝（见 `src/preset-prompt.js`）。它不再作为技巧库系统示例出现（2026-11-25 移除）。

#### 书单/场景注入（P58，`src/skill-hint.js`）

- **目的**：让 ta **想得起来用**。以前提示词只给一句 `home_skill` 入口、不给任何标题，结果技巧库常年没人翻。
- **首轮注入 ≤7 本**（书号 + 标题 + 一句「什么时候用」）：按本场景书单（`shelves.json` 的
  `main/qq/bili/work/paint/pet`）∩ 该场景读得到的条目选；排序 `whenToUse` 有值优先 → `useCount` 多 →
  最近用过 → 书号小。整块 ≤400 字，实测主循环 **7 本 / 286 字**。
- **什么时候用（`whenToUse`，可选 ≤40 字）**：技巧页每条可编辑；有就注入这句，没有就退到 `summary` 前 24 字。
  旧 26 本没有该字段也不用迁移，主人逐条补后下一次首轮就生效。
- **去重**：**每会话每本一次**（`state.skillHints.hinted`，换会话清）
  + **6 小时冷却**（`skillHints.cooldowns`，按时间自然过期）；投递成功后才 commit，写失败不影响投递。
- **场景触发 ≤3 本**：主循环 tick 距上次本场景注入 ≥6 小时才补（主循环场景恒为 `main`，所以只有时间条件生效）；
  「换场景」由 QQ 各会话 key / B站 / 工作 / 画画各自会话覆盖。B站/工作首轮各 ≤3 本，画画书单为空时什么都不加。
- **QQ**：每个 QQ 会话只给一次首轮书单（`firstOnly`，整块「入口 + 书单」≤400 字）。
  实测首条 299 字、带 3 个标题；第二条 177 字、不带书单。
- **实测去重**：同场景连续 20 次 tick（每 3 分钟）**重复提示 0 次**；7 小时后再到一次 tick，
  同会话 7 本都已提示过 → 补 0 本。
- **角色私有**：技巧按角色目录隔离，`home_skill(list)` 返回 `shared:false`；跨角色共享/复制只留接口，本版不做。
- **使用统计**：`home_skill(read)` 成功才 `useCount+1`/`lastUsedAt=now`；`list`/`search` 不计数；
  技巧页可按「从没用过 / 用得少（≤2 次）」筛选与排序。

#### 认识层（P52）：技巧库里的固定一页《我现在怎么看》

- **位置**：不再新增记忆层；认识层就是技巧库里固定的一页 `self-view`（`skills/self-view.md`，标题「我现在怎么看」），
  由主循环审整理草稿时写、ta 随时可用 `home_skill(write)` 自己改。
- **正文格式**（草稿/主循环写回都按这个）：
  ```
  ## <人/事>
  判断：……
  依据：YYYY-MM-DD｜哪件事
  改动记录：原来怎么想 → 为什么改（旧判断不删）
  上次自测：……
  ```
  写前把旧正文备份到 `skills/backups/`；旧判断留在正文里，可回滚。
- **写的人**：主循环/工作。整理层每周（可配）用本地模型出草稿，主循环 `home_memory_deep(action="consolidate")` 读、
  选条目、`op="apply"` 把经历写长时、纠正写关键、手写的认识页写回 `self-view`；3 道自测题写进「上次自测」。
- **读者**：主循环/工作天然全读；名单固定给 **QQ 主人私聊、B站、画画、桌宠** 四类，**QQ 群聊默认读不到**。
  群聊/公开场合不注入、不读正文，避免把私下的判断带到人多的地方。
- **不写**：路径、令牌、私信原文/会话 key；落盘前过 `scanSkillText` 与整理层脱敏。

### 记忆四层

| 层 | 写入者 | 存储 | 是否注入 |
| --- | --- | --- | --- |
| 瞬时 | 主人 / 主循环 | `memory-v2/console-log.jsonl`（正文 + 思考；不是记忆层）+ 短时 `key=console` | 否；只给控制台页面读，不进提示词 |
| 短时 | 桥接脚本 / B站工具 | `memory-v2/short-term.jsonl` + `short-term-titles.json` + `clarity.json` | **指针 + 最近记忆进上下文**（宽 1500 字/16 轮、窄 300 字/6 轮）；清单用 `home_memory_deep(layer="checklist")` 读，正文按 roundId/id 读 |
| 长时 | 模型工具 / 主人 | `memory-v2/long-term/YYYY-MM.jsonl` + `clarity.json` | 只给入口指针（96 字）；清单用 checklist 读，正文按 id 读 |
| 关键 | 模型工具 / 主人 | `memory-v2/critical/<分类>/<id>.md` + `index.json`/`INDEX.md` + `comments.json` | 只给标签 + 入口指针；无清晰度；遗忘走主循环开关 |
| 数字生命卡 | 遗忘/归档 | `memory-v2/digital-life/{short-term,long-term,critical}/` + `index.json` | 不进提示词；控制台/主循环可搜可恢复；工作可 `recall-archive` |

#### 最近记忆的宽窄窗（P58，`src/memory-window.js`）

- 只按「距上次提示词的间隔」判两档：**≥120 分钟或跨本地日历天 / 刚重启 → 宽窗（1500 字 / 16 轮）**；
  其余（连着聊）→ **窄窗（300 字 / 6 轮）**。tick 总长上限宽窗 2400 / 窄窗 1200，resume 2500/3200。
- 先算基础块 + 技巧块字数，**剩余额度才给最近记忆**（剩余 <120 字就不放），保证「技巧 · 用得上」不被尾部砍掉。
- 实测真实角色：刚聊过（窄）= 198 字 / 2 轮、tick 总长 849；久别（宽）= **1396 字 / 14 轮**、tick 总长 2047
  （第 15 行放不进 1500 字预算，是预算生效不是少给）。配置在 `characterHome.memory.recent`
  （`gapMinutes=120`、`wideLimitChars=1500`、`wideMaxRounds=16`、`narrowLimitChars=300`、`narrowMaxRounds=6`；
  轮数硬顶 24）。QQ/B站 面固定窄窗；工作/画画没有最近记忆注入。

#### 记忆页的三个数（P58，`src/memory-inject-view.js`）

- 每层给：**占用**（文件字节）/ **正文 ≈ N tok**（全量正文）/ **进上下文 ≈ M tok**（指针 + 当前窗口的最近记忆）
  + 一行「ta 读一次约 N tok」（= 这一层清单整个读一遍的粗估）。口径全是「字符 ÷ 2 向上取整」的粗估，
  没有数据显示「—」，不显示 0；只读，缺索引时不渲染清单、不偷偷重建。
- 实测（真接口）：短时 547,686 B / 正文 ≈ 49,887 tok / 进上下文 ≈ 751 tok（宽窗）；长时 ≈ 22,389 tok / 48 tok（指针）；
  关键 ≈ 3,792 tok / 48 tok；数字生命卡 737,157 B（372 条，不进提示词）；
  合计 **1.63 MB / 152,133 字 ≈ 76,067 tok / 真正进上下文 ≈ 751 tok（宽）或 ≈ 152 tok（窄）**。
- 两个数差两个数量级（76k vs 751）正是要让人看见的；窄窗时 `injectedChars = 96 + 207`。

#### 索引体检与归档（P58）

- **索引体检**（`src/memory-index-check.js`，只读）：长时按「磁盘上未归档的 id」对 `long-term/index.json`，
  关键按 `critical/<分类>/*.md` 对 `critical/index.json`；返回缺条/多条/坏文件/可修项。
  写入后与打开记忆页时各体检一次；不一致时卡片上方红条 + 「一键修」（先备份索引到
  `<角色>/_work/memory-index-backup/<时间>/`，再走现有重建，最多留 10 份）。
  实测真接口：**长时 113 篇 / 索引 113 条、关键 10 篇 / 索引 10 条，一致**；人为破坏副本能检出并修回。
- **归档可搜可恢复**：`GET /api/memory-v2/archive`（关键词/层/起止/limit）、
  `POST /api/memory-v2/archive/restore` 恢复回原层（恢复前把归档件**复制**到
  `<角色>/_work/archive-restore-backup/`，重放幂等）。主循环工具 `home_memory_deep` 新增只读动作
  `search-archive`；`recall-archive` 主循环也复用（工作面原本就有）。实测归档 372 条、层过滤生效。
- **整理草稿闸门**（`src/memory-consolidation.js`）：apply 前必须给**真过目人** `reviewedBy`
  （主循环会话 key 或控制台主人；`model/local/auto/system/main` 与空白一律不算）+ **逐条 `accepted`**；
  缺任一给 `code:'CONSOLIDATION_REVIEW_REQUIRED'`（`reason:'no-reviewer'|'no-accepted'|'nothing-accepted'|'empty-draft'`），
  **一个字都不写**。只写收下的条目；`status` 记 `applied|rejected|partial` 与 `acceptedCount/rejectedCount`；
  幂等（同一批再点只回 `alreadyApplied`）；整份拒记 `rejected`。页面抽屉逐条「收/不收」，默认一条不收。

- 短时页面按“同一会话 key + 30 分钟间隔、单轮最长 2 小时”聚成一轮对话；标题缓存 `short-term-titles.json` 存角色取名，不改原始消息。
- P25 清晰度：短时 1 天 −1、长时 7 天 −1；主动读 +1（每组/条每天一次）；6–10 标 `[必读]`、1–5 标 `[可读]`；
  长时/关键清单和正文都用 `home_memory_deep` 读；最近记忆按上面的窗口自动进上下文；0 进数字生命卡。**P36 保底**：只按“角色醒过的日子”衰减——当天一次也没醒（没有主循环提示词、没有读/写记忆）就保持不变，不拿没醒的日历天数补扣。
- 关键记忆没有清晰度；主人点遗忘后卡片灰但可见，主循环用 `review-forget` 开关；同意归档，不同意恢复；主人可强制。
- 长时新增可选 `title/place/people`：标题实用（4–18 字），经过写 `review`，想法/感悟写 `thought`；
  旧记录缺字段时页面用兜底标题/场景，不报错。写入时 title 为空会自动取正文第一句前 18 字，不回填旧记录。
- 关键新增可选 `title/style/story`：时间/地点/人物诚实，正文可自由写成信件/说明文/科幻；
  没有 `story` 时继续显示旧的起因/经过/结果/总结。
- 关键评论单独存 `critical/comments.json`；主人和角色都能写，读详情时返回，不全量注入提示词。
- 长时/关键 append-only；纠正用 `revises` 追加，删除=归档，不真删。
- 关键分类默认：高光时刻、低谷时刻、感动时刻、命运分水岭、阴影创伤、后悔遗憾、秘密；
  支持自定义，写 `critical/categories.json`。
- 短时按会话 key 隔离；私聊/群聊/B站/桌宠不互相串。
- **控制台（P46）**：`瞬时` 页就是主人和主循环的对话终端。主人/主循环的消息都进短时 `key=console`、`kind=console`，场景标「主循环」；主循环和 QQ 主人私聊可见，群聊/普通私聊/B站/工作不可见（工作面 `excludeKeys` 排除）。长时/关键仍由主循环写 `private:<ownerQQ>`，不新增 scope。正文 + 思考存 `console-log.jsonl`；思考不进短时/提示词，写盘前打码。`asThought=true` 时把这段思考写进心念（≤300 字，锁内写），不自动写。默认最近 80 条（10–200），1 分钟空闲后按旧终端逐字回放并循环。
- 显示上限只在设置页 `characterHome.memoryUi`（`consoleMessages`/`consoleStream`、回放速度、短时间隔/轮数、长时/关键条数），不影响注入预算；旧 `transientLines` 键保留但不再显示。
- 记忆页每层给三行（P58 起替换掉原来只看指针的注入数）：**占用 / 正文 ≈ N tok / 进上下文 ≈ M tok**
  （sub 行「ta 读一次约 N tok」）；层里另有条数（短时同时显示轮数/事件数）与关键评论数；
  唯一 tab 切换在下面（瞬时/短时/长时/关键/数字生命卡），卡片不可点。token 是“字符 ÷ 2”粗估，界面标 `≈`。
- 短/长卡显示 `清晰 N` 和 10 格条；`删除` 已改为 `遗忘`（短/长直接 3）；展开可拖 0–10；数字生命卡页可恢复（回原层、清晰度 8）。
- 瞬时回放默认 2×（相对原来的输出速度）；`transientSpeed` 可选 0.5×/1×/2×/4×，reduced-motion 下静态；实时聊天时「流式」开关只对之后新到的 MAIN 消息逐字。
- **P77-FIX2**：短时卡标题的微信会话显示名统一为 `微信 · 主人 / 微信 · 群名 / 微信 · 私聊 / 微信 · 群聊`（`src/memory-labels.js` 纯映射；超长按码点截断加 `…`）。**底层存储键 `wechat:<账号>:<private|group>:<对象>` 不变**，检索/去重/隔离照旧；旧记录读时翻译，不迁移、不改历史文件。主循环清单/最近记忆（`memory-digest.sceneOf`）与记忆页共用同一口径。
- **P77-FIX2 · 日记提醒**：日记真源 = 长时记忆（`memory-v2/long-term/YYYY-MM.jsonl`，长时层就是日记）。主循环 2 秒节拍上每天最多一次检查：当天没写、且当天还没提醒过 → 往**主循环自己的 console-inbox**（`origin=spontaneous`，与自选任务/意图同一通道）投一条第一人称提醒，指向 `home_memory_deep(action="add-long")`；当天写了/已提醒过/睡着/回合中都不投，跨天按配置时区重置。不给主人弹窗；记忆页常驻一行中性「日记：今天还没写 / 今天已写（N 条）」（快照 `diary` 字段，只读）。
- **P77-FIX2 · 跨会话记忆审批卡**：只有真的有 `pending-owner` 申请才展开完整卡；桥接没跑（`CONSOLE_BRIDGE_DOWN` 等）只留一行中性细条「桥接没在跑，暂不可用 · 重试」；空数据整卡不渲染；仅历史时细条 + 按需展开；`corrupt` 为卡内中性一行；缺字段给占位，申请方只显示 `QQ/微信 · 私聊/群聊` 短名。审批语义与安全边界不变。

## 2. 提示词拼装（QQ 28 段 + 角色之家回读）

QQ 二代（P8-R6 起）不再用固定规则指针；每轮按 28 段布局拼装（P44 起最前是 `self-who`/`self-unity`）：

```
【现在】时间 + 【QQ】身份/场景 + 【会话令牌】 + 【资料】地址
【状态】未读/最近/唤醒/群聊条件行
首轮：QQ 框架 + 41 个工具速查 + 这次醒来怎么做 + QQ 表达 + QQ 边界
事件：初始提示词 / 7 个醒来原因 / 唤醒尾巴
提醒：时间 + 身份 + 令牌 + 回合提醒正文
```

- 地址对应的真实文件在角色包内；读取工具见第 3 节。模型没有本地文件工具，地址是逻辑地址。
- 角色卡/记忆/内心/技巧正文仍不内联，用 `home://` 地址和 `home_*` 工具按需读；
  `characterHome.pointerMode` 只影响 `qq_get_prompt`/home 工具回读，不再决定 QQ 唤醒跳过哪些段。
- 角色卡页的「最终提示词预览」显示 28 段真实注入文本，可切群聊/私聊样例；
  「实际注入预览」已删除。
- 旧角色没有 `character-card.json` 时，`persona.md` 作为 `legacy.personaText` 继续可用；
  保存后 `persona.md` 变成 public 快照。
- 旧记忆卡已迁移到四层并归档到 `../_work/legacy-memory-2026-11-08/`，不再作为主注入。

## 3. 模型工具（只对 qq-chat-v2）

| 工具 | 作用 |
| --- | --- |
| `home_character_card` | read / patch 六维（含自定义项）；read 只返回**默认可见**字段（冷门默认隐藏的不在结果里），patch 仍只补空/模型字段 |
| `home_inner_state` | read / update / add-plan / remove-plan / clear-completed；read 返回 completed 三档桶与 planCaps |
| `home_skill` | list（本会话书单）/ search / read / results / request / write（主循环）/ run |
| `home_skill_admin` | 仅主循环：requests / approve / reject / set-enabled / readers / shelf / report-owner |
| `home_memory_deep` | read / search / add-long / add-key / add-comment / name-short / review-forget / recall-archive / search-archive（P58 加，只读找归档）；主循环/工作另有 `action="consolidate"`（list/read/apply/reject 整理草稿，apply 必须 `reviewedBy` + 逐条 `accepted`）。**加动作不等于加工具**：工具名/工具数/代际都不变 |

工具描述与开关在 `src/mcp-snowluma-safe.js`、`src/bridge.js` 的 `socialV2.tools`。
所有调用需要会话 key + token；写接口过隐私扫描；scope 只能写当前会话可见范围。
工具名用 `home_` 前缀（对应 `home://` 地址），表示它服务整个角色之家 / sim-agi 思维循环，不只 QQ。

**模型可见性（2026-11-09 起）：**

- `home_character_card(read)` 的 `values` / `fieldMeta` 按 audience 过滤：群聊/B站只给 public，私聊/桌宠给 public+private，secret 永不给；
- `home_character_card(patch)` 只能写当前场景可见字段；模型面不再暴露 `force`，私密/不可见字段整次拒绝；
- `home_skill` 的 list/read 按 `readers` 判（QQ群/QQ私聊/QQ·主人私聊/B站/桌宠；主循环/工作全读）；`home_memory_deep` 的 `long-index`/`key-index`/按 id 读取按会话 key 过滤；
- 模型写角色卡/内心/技巧/记忆前与宿主 UI 共用 `src/character-home-guard.js`：隐私扫描、大小限制、写前备份。

### 3.1 主编排与专属对话框（2026-11-09）

开关页顶部「角色之家 · 主编排」是总入口：

- **总开关**：复用 `characterHome.enabled`；关闭后 QQ/B站/桌宠都不再注入角色之家上下文，平台启停不受影响。
- **四步循环**（`src/home-orchestrator.js#HOME_LOOP_STEPS`）：
  1. 读角色卡与记忆
  2. 读内心活动并更新
  3. 按规划选技巧与平台
  4. 值得记住才更新记忆
- **身份锚点**（`src/identity-anchor.js`）：指针第一屏给名字/主人/语气 1–3 行（≤400 字），
  防止模型第一轮完全不调 `home_character_card` 就不知道自己是谁。
- **专属对话框**（`HOME_PLATFORM_ADAPTERS`）：
  - QQ 二代仿真：指针 + `home_*` 工具；
  - B站生物钟：`lib/orchestrator.js#inlineBlock('bili')` 的紧凑块 + `bili.mjs`；
  - 桌宠：`inlineBlock('pet')` 的紧凑块，直连模型。
- B站/桌宠的紧凑块（`lib/orchestrator.js#inlineBlock`）仍是「卡/内心 + 技巧入口」；P58 的 ≤3 本书单不在紧凑块里，
  而是追加在 B站 **调度器**的提示词上（`lib/scheduler.js` 的 event/wake/未 primed 的 command，≤3 本）。
  桌宠本次没有接书单（仍只有入口）。B站 public，桌宠 public+private，secret 永不出现。
- `characterHome.legacyMemoryCard=true` 才启动旧记忆卡引擎；旧 `memoryEnabled=false`
  会自动迁移成它，旧 `/memory-card` API 只保留只读兼容。
- 主编排不是新的模型进程；平台仍是各自 DSH 会话/直连调用。

## 4. 多角色（P58；P60-R9 收敛为「运行身份」）

> P58 把运行时从「一个角色独占整套」改成「最多 3 个角色各跑各的主循环，QQ/B站 归前台那一个」。
> **P59 起**：QQ 改成「每角色自己的号各一条通道」、B站 改成「账号只归一个角色」（见 §4.1 与
> [ARCHITECTURE](ARCHITECTURE.md) §3.2.1/§3.2.2），前台不再决定 QQ/B站 的执行身份。
> **P60-R8/R9**：`fleet.foregroundId` 是唯一真源、`current.json` 是镜像；前端只剩**一个**「运行身份」概念
> （顶栏胶囊），四页不再有第二份「编辑对象」。

| 概念 | 存在哪 | 怎么改 | 改了会怎样 |
| --- | --- | --- | --- |
| **运行身份**（P60-R8/R9） | `data/state/fleet.json` 的 `foregroundId`（`current.json` 为镜像） | 顶栏「运行身份」胶囊（头像 + 名字 + ▾），或角色卡「运行态」块的「设为运行身份」 | 一次确认后走 `/api/fleet set-foreground`：先启用目标，再依次停/归档/重启 QQ/B站；四页读写对象跟着变 |
| 名册启用 | 同一份 `fleet.json` | 角色卡页「运行态」块 | 最多同时启用 `maxConcurrent` 个；运行身份不能被停用 |

- **四页读写契约**：角色卡/内心/技巧/记忆四页的 GET 与 POST 都带 `?id=<运行身份>`；POST 用**查询串**
  而不是 body（技巧页的 `body.id` 是**技巧书号**，塞角色 id 会改错对象）。写入提示（toast）都追加
  「· 角色名」，防改错人。四页顶部的「编辑对象」横条已删；「不是当前角色」的旧警告收进顶栏胶囊的 tone/title。
- **记忆「瞬时」层**：同一运行身份的控制台对话回放（`/console-chat`），与短时/长时/关键同一个人，不再有「看 A 改 B」提示。
- **名册与启用**：`data/state/fleet.json`（`version` / `foregroundId` / `maxConcurrent` 默认 **3**（1–9 可改）/
  `characters[id] = {enabled, heartbeatMs, lastTickAt, lastError, cost:{cny,tokens,day}}`）。
  API `GET/POST /dsh-genzai-sim-agi/api/fleet`（`action: enable|disable|set-foreground|set-max`）；
  超 `maxConcurrent` 给 `FLEET_LIMIT`、禁用/停用前台或切未启用的前台给 `FLEET_FOREGROUND`。
- **QQ/B站 归属（P59 改了）**：P58 时 `foregroundId` 决定 QQ/B站 的执行身份、非前台 `FOREGROUND_ONLY`；
  **P59 起 QQ 走「每角色自己的号一条通道」、B站 走「账号只归一个角色」**，前台只保留为兼容概念
  （切换运行身份仍会停/归档/重启会话，但不再决定 QQ/B站 归谁）。单角色/单号时行为与 P58 逐字相同。
- **主循环多实例**：`runtime.mains: Map<characterId, MainState>`，`runtime.main` 保留为兼容别名
  （按当前上下文/当前角色取）；单角色时 `status().main` 40 个字段与改动前逐字一致。调度是**串行**：
  一个 tick 里按启用角色逐个 `if (idle && due) wake`，不并发压模型。
- **令牌反解角色**（`src/subsystems/request-character.js`）：桥接不再一律用「当前角色」解析请求，
  而是按会话令牌逐角色验证 → 路由到令牌所属角色的目录。否则 B 的 `home_*` 会写进 A 的目录。
  伪造/空令牌回落当前角色（单角色/控制台行为不变）。
- **画画/工作共用队列**：任务带 `characterId` 归属；队首属于谁就用谁的目录/人格/提示词；
  `_work` 工作区共享，任务目录写 `owner.json`。命令 id 每个角色各自自增、会重号，匹配用 `id + characterId`。
- **手机端**：列出**全部角色**，只有 `enabled` 的能聊，其余返回 `MOBILE_MAIN_OFF` +「还没开机」；
  游标按 `characterId` 隔离；已配对设备不用重配。

### 4.1 对外资料 `profile.json`（P59）

> 与角色卡（`character-card.json`）分开：角色卡是**ta 是谁**的完整设定，`profile.json` 只是**对外露出**的一小层。
> 手机端只读；电脑端角色卡页顶部「对外资料」卡是唯一写入口。

```json
{
  "version": 1,
  "displayName": "",
  "signature": "",
  "avatar": { "file": "avatar.png", "mime": "image/png", "bytes": 0, "sha256": "", "at": "" },
  "qq": { "account": "" },
  "bili": { "accountControl": false },
  "updatedAt": ""
}
```

- **字段规则**：`displayName` ≤20 字（空 = 角色名）；`signature` ≤60 字、压换行；`qq.account` 5–12 位数字
  （空 = 不挂 QQ 通道）；`avatar` 只收 jpg/png/webp、**≤2MB**、魔数校验，固定文件名 `avatar.<ext>`，覆盖时删旧扩展名；
  `bili.accountControl` 是 B站 账号归属勾选。
- **存储**：`data/characters/<id>/profile.json`（读不创建 = 没有文件就是默认资料）；写前备份到
  `<角色目录>/backups/profile-*.json`、`avatar-*.<ext>`（各留 20 份）；原子写，不留 `.tmp`。
- **B站 归属唯一**：跨角色扫描 `bili.accountControl`；已被占用时返回 409 `BILI_CONTROL_TAKEN`（带占用者 `name`），
  页面二次确认「抢过来」后带 `takeover:true` 才换手；**宿主会自动取消旧主人的勾选**（写前备份，失败回滚）。
  两个都勾 → 409 `BILI_OWNER_CONFLICT`（B站 停 + 可读原因，不静默挑一个）。
- **手机只读**：手机列表用 `status.characters[]` 的 `displayName/signature/hasAvatar/avatarVersion`；
  资料页 `profile` 动作只读；头像走 `GET /m/avatar/<characterId>?v=`（未上传 404 → 首字色块；未配对可看，只是图）。
- **B站 主人钉定**：勾了归属的角色就是 B站 账号唯一主人——B站 面的调度器/唤醒/本地草稿/额度都按 ta；
  其它角色**只能用这个账号看视频**（`video_cli` / 只读查询），评论/点赞/收藏/私信/动态/关注等写操作
  一律 403 `BILI_ACCOUNT_READONLY`（带账号主人名字）。**没人勾归属**时回退「当前角色可写」（1.17.0 行为）+ 提示去设置。
- **画画作品归属**：新作品的 sidecar 与 `data/paint/library.json` **两处都写** `characterId`/`characterName`；
  旧作品只有角色名，由 `scripts/backfill-paint-owner.mjs`（默认 dry-run、写前备份、只加字段、幂等）
  按**角色名唯一匹配**回填；匹配不到或重名留「未归属」（`ownerUnassigned:true`），**不猜、不硬塞给当前角色**。
  画画会话按角色（`genzai-paint-<id>-g3`），队列仍共用一份串行。
- **回滚**：删 `profile.json`/`avatar.*` = 回默认资料（角色名/无头像/不挂号）；`bili.accountControl` 全设 `false`
  = 所有角色都能写（等同 1.17.0）；抢归属前的旧勾选在 `backups/` 里可恢复。

## 5. 关键文件

| 文件 | 作用 |
| --- | --- |
| `src/character-card-schema.js` | 六维原版字段表（唯一权威；自定义项不写这里） |
| `src/character-card.js` | 归一化 / 自定义项 / 隐藏补全 / 补丁 / 渲染 / `schemaForCard` / `audienceAllows` |
| `src/character-card-store.js` | JSON ↔ persona.md |
| `src/model-visibility.js` | 模型读卡的 audience 投影（values/fieldMeta） |
| `src/character-home-guard.js` | 写前隐私/大小/备份共享闸门（宿主 + 桥接） |
| `src/privacy.js` | 隐私规则唯一权威；`lib/privacy.js` 是 re-export 壳 |
| `src/home-orchestrator.js` | 主编排四步 / 平台目录 / B站/桌宠内联块 |
| `src/identity-anchor.js` | 指针身份锚点（名字/主人/语气，≤400 字） |
| `plugins/dsh-genzai-sim-agi/lib/orchestrator.js` | 主编排宿主服务：status + inlineBlock |
| `src/inner-state.js` | 规划/情绪/情感/心念纯逻辑；重要度排序与锁定 |
| `src/skills.js` + `src/skill-*.js` | 技巧 v4 索引/正文/书号/读者/标签/书单/搜索/申请；`src/vendor/tiny-pinyin` 只给搜索 |
| `plugins/dsh-genzai-sim-agi/lib/skills.js` | 技巧宿主服务 v4：书号/读者/标签/书单/申请审核 |
| `src/memory-v2.js` | 四层记忆读写/搜索/迁移/渲染 |
| `src/memory-window.js` | P58 最近记忆宽窄窗判定（间隔/跨天/无限额回退，只读纯逻辑） |
| `src/memory-inject-view.js` | P58 三数（占用/正文 token/进上下文 token）+ 读一次 token |
| `src/memory-index-check.js` | P58 索引体检（只读）与修复（先备份再重建） |
| `src/inner-inject.js` | P58 内心首启块/变化项 + 指纹（纯逻辑，不读写文件） |
| `src/inner-history.js` | P58 7 天情绪/情感快照（按天去重、90 天裁剪） |
| `src/skill-hint.js` | P58 书单/场景注入选择（预算/去重/冷却/whenToUse） |
| `src/memory-consolidation.js` | P52 整理层草稿管道 + 认识层写回（取材/本地模型 JSON/草稿 30 天/幂等 apply/旧正文备份；P58 加 `reviewedBy` + 逐条 `accepted` 闸门） |
| `src/subsystems/request-character.js` | P58 令牌 → 角色反解（多角色路由的正确性边界） |
| `src/subsystems/foreground.js` | P58 运行身份解析兼容入口（旧导出 `readFleetForeground`/`resolveForegroundCharacter` 保留、行为与 P58 逐字相同；实现只在 `src/subsystems/identity.js`） |
| `plugins/dsh-genzai-sim-agi/lib/services/fleet.js` | P58 角色名册（原子写/备份/只认已存在角色/心跳/分账） |
| `plugins/dsh-genzai-sim-agi/lib/services/foreground-switch.js` | P58 切前台编排（停 QQ/B站 → 归档 → 换指针 → 按原状态重启） |
| `plugins/dsh-genzai-sim-agi/lib/routes/fleet.js` | P58 `/api/fleet` 读写路由 |
| `plugins/dsh-genzai-sim-agi/src-ui/16m-identity-pill.js` | P60-R9 顶栏「运行身份」胶囊：18px 头像 + 名字 + ▾、下拉标当前/已停用、一次确认后走 `/api/fleet set-foreground`；**所有页面**共用 |
| `src/character-profile.js` / `plugins/dsh-genzai-sim-agi/lib/character-profile-store.js` / `lib/routes/character-profile.js` | P59 对外资料：归一/校验/头像魔数（纯逻辑）/ 磁盘读写与备份 / `GET/POST /character-profile` + `POST/GET /character-avatar`（ETag/304） |
| `plugins/dsh-genzai-sim-agi/src-ui/12c-character-profile.js` | P59 角色卡页「对外资料」卡（头像上传/移除、昵称、签名、QQ 号、B站 归属勾选、冲突二次确认） |
| `src/bili-account.js` / `src/bili-owner-lookup.js` / `src/bridge/routes/bili-authorize.js` | P59 B站 账号唯一主人：归属/写授权纯逻辑、MCP 主人查询（60s 缓存）、`bili-authorize` 路由 |
| `src/subsystems/paint-session.js` / `src/paint-owner-backfill.js` / `scripts/backfill-paint-owner.mjs` | P59 画画每角色会话规则 / 旧作品归属回填（唯一名字匹配、未归属） |
| `plugins/dsh-genzai-sim-agi/lib/*.js` | 宿主 API 包装 |
| `src-ui/13-characters.js`、`08-inner.js`、`13b-skills.js`、`11b-memory-v2.js` | 四板块 UI |

## 6. 决策与取舍

- **角色卡 JSON 是源，persona.md 是生成快照**：不打断桥接/B站/桌宠现有读法。
- **旧四层不删**：作为 legacy 补充继续注入，主人可逐步拆进六维。
- **旧记忆卡冻结为归档**：不丢历史，但不再和新四层抢注入预算。
- **瞬时是派生视图**：用户明确「仅用来补全划分，不单独加载」。
- **自主总结默认 30 天，只补空/模型字段**：满足「大模型自主生成」，又不覆盖主人手改。
- **群友版提示词不再进技巧库**（2026-11-25 移除系统示例）：只在 preset / 提示词注入里维护，运行时源仍是 preset。
- **规划重要度由模型赋值、主人可锁**：既有自动排序，又保留主人的最终决定权；锁只锁数值，不锁状态/文本。
- **原版字段删除=隐藏**：值保留在 JSON，补全即可恢复；自定义项删除才真正移除定义和值（写盘前自动备份）。
- **P58 分层只动展示，不动隐私**：`tier` 只决定编辑/展示，不参与 `audienceAllows()`；隐藏项本来就不渲染/不投影，
  迁移只动「冷门且空」的项，已填的 51 条一条不藏。
- **P58 默认隐藏用 `removedFields` 记账**（不是用 `tier` 现算），这样「清空 `removedFields` 即回原状」这条可逆语义成立；
  `userHiddenFields` 单独记用户手动隐藏，两者不混写。
- **P58 新角色先看核心、第一次保存才落盘**：`displayCardFor` 只改返回值，不写盘，避免「刚建就写 hidden」难回滚。
- **P58 内心按变化发、不新加注入点**：把盲发的 1115 字换成「首启块 + 指纹变化项」，省下的额度留给最近记忆；
  指纹为空时先沉默（首启内容由 bootstrap 负责），避免重复注入。
- **P58 技巧从「入口」改成「书单」**：只给入口是「想不起来用」的根因；注入书号+标题+什么时候用，
  正文仍按需 `read`（不把正文塞进提示词）。
- **P58 注入不经尾部截断**：tick 里先算基础块+技巧块字数，剩余额度才给最近记忆，保证技巧块不被砍掉。
- **P58 多角色先做正确性边界**：令牌反解角色是「B 不写进 A 目录」的前提；`runtime.main` 保留兼容别名，
  单角色路径逐字不变；QQ/B站 按前台执行（一个账号只能一套），其余角色拿不到。
- **模型写与宿主写共用 guard**：隐私规则只在 `src/privacy.js`；模型面不暴露 `force`；不可见字段整次拒绝，不做部分写入。
- **主编排是共享契约，不是新模型**：QQ 有工具用指针，B站/桌宠没工具用内联紧凑块；平台差异只登记在 `HOME_PLATFORM_ADAPTERS`。

## 7. 验证

```powershell
node plugins/dsh-genzai-sim-agi/scripts/test-character-card.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-character-card-tier.mjs
node scripts/legacy/migrate-p58-card-trim.mjs             # 只读试运行；--apply 才写（写前备份；P60-R15 已归档到 legacy）
node plugins/dsh-genzai-sim-agi/scripts/test-inner-state.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-inner-inject.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-inner-history.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-skills.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-skill-hint.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-skill-hint-usage.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-memory-v2.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-memory-window.mjs
node scripts/test-memory-inject-view.mjs
node scripts/test-memory-index-check.mjs
node scripts/test-memory-digital-life.mjs
node scripts/test-consolidation-gate.mjs
node scripts/test-memory-consolidation.mjs
node scripts/test-memory-consolidation-apply.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-fleet-registry.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-main-supervisor-multi.mjs
node scripts/test-bridge-character-routing.mjs
node scripts/test-foreground-lock.mjs
node scripts/test-paint-queue-owner.mjs
node scripts/test-work-queue-owner.mjs
node scripts/test-mobile-chat.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-model-tool-privacy.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-model-complete-budget.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-home-orchestrator.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-orchestrator-host.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-identity-anchor.mjs
node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs --check
node plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs
```

手工：改角色名→刷新；切六维→填字段→保存→预览；子维加/删自定义项；「显示全部 173 项 / 补全原版」能来回；
顶栏「运行身份」胶囊会重启 QQ/B站（一次确认）；角色卡页的「切换运行身份」大卡片和「设为运行身份」仍会二次确认并归档会话；
存档默认收起；拉情绪/看灯；规划改重要度→锁定→模型 update 不改；新增/删除自定义情绪与情感；
技巧库新建/编辑自己的技巧、填「什么时候用」、看「从没用过」；发消息→短时出现；
写长时/关键→搜索；归档能搜到并恢复；删一条索引 → 体检红条 → 一键修；整理草稿必须逐条「收」才落盘；
点一张只展开一张；切换角色数据独立。
