/**
 * @file src/prompt-segments/spine.js
 * @role 提示词段定义（spine；正文/元数据原样，P62-R4 从 src/prompt-modules.js 只搬不改）。
 * @exports spineSegments
 * @depends ./seg.js
 * @note 改正文请改这里；字段语义见 src/prompt-types.js 与 docs/PROMPT-SPEC.md。
 */
import { seg } from './seg.js';

// P45-R9-fix：spine-loop 的 QQ 变体要带上「还没收尾」提醒（qq-reminder 退役后规则不丢）。
const SPINE_LOOP_BODY = '【我的循环】\n'
  + '- 开始：先读状态（时间/事件/命令/未读/内心/最近记忆/台账），不编造。\n'
  + '- 主循环：没活就 home_subsystem(action="wait") 长等；只在真实事件时返回，不按超时空转。\n'
  + '- 聊天：等对方接话用对应 wait 工具，不花 token；连续 5 分钟没有新消息静默结束本轮（不调模型、不补告别），不催收尾。\n'
  + '- 有活：直接做/派单/回执/命令回写；等回写/审批/结果的等真实事件/节律，不反复查。\n'
  + '- 收尾：自然结束回合/长 wait；只手动/异常换会话；任务节点写 checkpoint；DSH 自动提前压缩旧历史。';

const SPINE_LOOP_QQ_REMINDER = '\n\n【聊天提醒】想等对方接话就用 qq_wait_for_messages(purpose="messages")：连续 5 分钟无新消息静默结束本轮，不补告别、不用旧收尾工具；'
  + '可传 followUpAfterMs（对方发言后最多补发 2 次，新消息清零）。群聊没叫我就安静 mark_read。';
export const spineSegments = [
  // ── P45-R9：九节脊梁 5 段正式入注册表（mapping §2；registry 29 → 30）────────
  // 只在 SPINE_LAYOUTS / DEFAULT_LAYOUTS 里默认启用；旧 store 由 v29 → v30 迁移补进布局。
  seg('spine-loop', '我的循环', 'global', {
    group: 'behavior', kind: 'module', inject: 'inline',
    body: SPINE_LOOP_BODY,
    // QQ 的收尾提醒随循环走；其它面没有“收尾/潜水”这套。
    byPlatform: { qq: { body: `${SPINE_LOOP_BODY}${SPINE_LOOP_QQ_REMINDER}` } },
    description: '主循环（及其它面）共用的循环状态机：等/心跳/接任务/做/回报/收尾/交接；QQ 变体额外带收尾提醒。',
    guide: '有活不 wait，没活长 wait；收口才收尾。',
  }),
  seg('spine-recovery', '恢复与交接', 'global', {
    group: 'behavior', kind: 'module', inject: 'inline',
    body: '【恢复与交接】\n'
      + '- 每天第一次启动给完整手册，之后精简开场；全文用 home://prompt 按需读。\n'
      + '- 常驻同一会话：DSH 提前压缩旧历史、轻量台账保留；只手动交接/重置、工具或模型代际、角色切换、会话损坏/压缩失败才换会话（工作仍一任务一会话）。只读交接事实，不重放旧对话；重启不假装没停过；异常只自动续接一次，仍失败报主人。\n'
      + '- 睡下只结束本回合、保留会话；醒来只靠闹铃或主人；睡眠时其他面冻结、消息只排队。',
    description: '恢复/交接/压缩/睡眠口径：按日手册、单会话提前压、轻量台账、异常兜底。',
    guide: '恢复只自动一次；正常收尾不拦。',
  }),
  seg('spine-task-ledger', '任务台账', 'main', {
    group: 'behavior', kind: 'module', inject: 'inline',
    body: '【任务台账】\n'
      + '- 主循环用 home_subsystem(action="checkpoint", changes={op:"add|done|remove|list", text, kind:"todo|agreement|promise|note"}) 记关键任务、约定、承诺、未决问题；只记要紧的（≤预算），不抄整段对话、不另造记忆/情绪。\n'
      + '- 每次主循环/聊天唤醒、以及 DSH 压缩后会再注入精简【工作台账】；跨日/重启/压缩保留，摘要只作背景。\n'
      + '- open：直接做或派单/回执/命令回写推进；waiting：等真实事件回写、审批、工作结果或自己的节律，不反复查同一件事。\n'
      + '- 全部 done/failed：才长 wait。打转/上下文压迫时先把关键事项写进台账，DSH 自动压缩旧历史；只有手动/异常才换会话。',
    description: '主循环轻量工作台账：home_subsystem(action="checkpoint") 记关键任务/约定/承诺；每轮与压缩后注入；不做第二套记忆。',
    guide: '关键事项写台账；有活推进，没活长 wait；压缩/换会话都不丢台账。',
  }),
  seg('spine-continue', '续接纪律', 'global', {
    group: 'runtime', kind: 'module', inject: 'inline', turn: 'continue',
    body: '【精简开场】今天这个面的完整手册已经投过：这是续接，或同日新建会话的精简开场。身份、硬边界、审批/权限与本轮场景/令牌仍逐轮给；框架、工具全表、长清单不重读，地址用 home://prompt/…，需要全文用 home_prompt(action="read", id=…)；按手册里的规则做，有活继续，没活 wait/收尾。',
    description: '仅续接的一条继续纪律；首次不注入。',
    guide: '同一个会话继续；不重读骨架，有活继续，没活收尾。',
  }),
  seg('spine-heartbeat', '心跳状态', 'main', {
    group: 'state', kind: 'dynamic', variants: ['tick'], body: '{{heartbeatText}}',
    description: '紧凑心跳：时间/回合/命令/未读/上下文/子系统/心跳间隔（≤500 字）。',
    guide: '心跳只给事实，不复述规则。',
  }),
  seg('spine-address-book', '地址簿', 'global', {
    group: 'materials', kind: 'module', inject: 'inline',
    body: '【地址簿】\n'
      + '- 角色卡 home://character-card｜内心 home://inner-state｜短时 home://memory/short｜长时索引 home://memory/long-index｜关键索引 home://memory/key-index｜技巧 home://skills/index。\n'
      + '- 地图 home://prompt/project-map｜七面手册用 home_prompt(action="list"|"read")：<面>-framework / <面>-tools（main/qq/wechat/bili/work/paint/game）；每天第一次启动给完整手册，之后精简。\n'
      + '- 记忆先读索引再 read；技巧 home_skill(list) 即可，细节再 search；地址不是内容，不复述路径。',
    description: '统一地址簿：角色之家/七面框架工具/记忆索引；正文按需读。',
    guide: '先索引再 read；技巧 list 即可，细节再 search。',
  }),
];
