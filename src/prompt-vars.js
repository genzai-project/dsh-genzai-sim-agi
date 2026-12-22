/**
 * @file src/prompt-vars.js
 * @role 提示词变量：定义、owner 解析（角色卡优先）、模板变量扫描、未解析检查
 * @exports OWNER_FALLBACK, VARIABLE_DEFS, ownerFromConfig, readOwnerFromCard, resolveOwner,
 *          readCharacterName, resolvePromptVars, renderPromptReadVars, listTemplateVars, findUnresolvedVars
 * @depends ./character-card-store.js
 * @note 只读角色卡/配置；不写文件。owner 的唯一真相是角色卡 `ji.family.owner`，
 *       空时才回退设置里的管理员显示名。写回由宿主角色卡服务负责（带隐私扫描/备份）。
 * @ai 改这个文件前：① 不要把角色卡正文/记忆正文塞进变量；② 变量名一旦发布就稳定；
 *     ③ 新增变量要同时在 PROMPT-MODULES-SPEC 里写清来源/是否可编辑。
 */
import { readCharacterCard } from './character-card-store.js';

export const OWNER_FALLBACK = '主人';

/** 变量元数据：UI 变量面板与文档共用。editable=可在这里直接改。 */
export const VARIABLE_DEFS = Object.freeze({
  owner: Object.freeze({ label: '主人称呼', source: 'character-card', editable: true, note: '角色卡 · 际 → 家人 → 主人' }),
  ownerNote: Object.freeze({ label: '主人描述', source: 'character-card', editable: false, note: '预留；当前未单独拆字段' }),
  characterName: Object.freeze({ label: '角色名', source: 'character-card', editable: false, note: '角色卡 / 角色清单' }),
  ownerQQ: Object.freeze({ label: '主人 QQ', source: 'config', editable: false, note: '两个标签页顶部「管理员」卡' }),
  ownerBiliMid: Object.freeze({ label: '主人 B站 mid', source: 'config', editable: false, note: '两个标签页顶部「管理员」卡' }),
  ownerBiliName: Object.freeze({ label: '主人 B站昵称', source: 'config', editable: false, note: '两个标签页顶部「管理员」卡' }),
  timezone: Object.freeze({ label: '时区', source: 'config', editable: false, note: '默认 Asia/Shanghai' }),
  time: Object.freeze({ label: '当前时间', source: 'runtime', editable: false, note: '运行时生成' }),
  token: Object.freeze({ label: '会话令牌', source: 'runtime', editable: false, note: '运行时生成，预览打码' }),
  takeoverKey: Object.freeze({ label: '接管会话 key', source: 'runtime', editable: false, note: '主人私聊接管时由桥接提供' }),
  relayActive: Object.freeze({ label: '接管是否开启', source: 'runtime', editable: false, note: 'true/false；主人私聊由桥接提供' }),
  relayStateLine: Object.freeze({ label: '接管状态行', source: 'runtime', editable: false, note: '主循环正在接管 / 这段让你自己来' }),
  relayHoldingMs: Object.freeze({ label: '接管铺垫毫秒', source: 'runtime', editable: false, note: '默认 8000' }),
  relayHoldingSec: Object.freeze({ label: '接管铺垫秒数', source: 'runtime', editable: false, note: '默认 8 秒' }),
  relayTimeoutSec: Object.freeze({ label: '接管最多等秒数', source: 'runtime', editable: false, note: '默认 90 秒' }),
  preSleepMs: Object.freeze({ label: '沉睡前等待毫秒', source: 'runtime', editable: false, note: 'QQ · 详细设置 → 唤醒与收尾' }),
  taDone: Object.freeze({ label: '今日已搭话', source: 'runtime', editable: false, note: 'B站账本' }),
  taDaily: Object.freeze({ label: '搭话每日上限', source: 'runtime', editable: false, note: 'B站额度' }),
  taRemain: Object.freeze({ label: '搭话剩余', source: 'derived', editable: false, note: 'taDaily - taDone' }),
  dailyCap: Object.freeze({ label: '评论每日上限', source: 'runtime', editable: false, note: 'B站额度' }),
  workspaceTitle: Object.freeze({ label: '工作区标题', source: 'runtime', editable: false, note: '当前会话工作区' }),
  workspacePath: Object.freeze({ label: '工作区路径', source: 'runtime', editable: false, note: '当前会话工作区' }),
  // B站 事件/条件变量（P5R-R3/R4）：值由 scheduler 在对应事件里填。
  reason: Object.freeze({ label: '轻醒原因', source: 'runtime', editable: false, note: '生物钟这次为什么跳过' }),
  window: Object.freeze({ label: '生物钟窗口', source: 'runtime', editable: false, note: '本次窗口时间' }),
  wakeTime: Object.freeze({ label: '醒来时间', source: 'runtime', editable: false, note: '生物钟醒来的时刻' }),
  wakeKey: Object.freeze({ label: '会话 key', source: 'runtime', editable: false, note: 'group:群号 / private:QQ号 / wechat:<账号>:private|group:<对象>' }),
  // P14-R4：语言模式直接注入（min/sim/scene × owner/outsider）。
  mode: Object.freeze({ label: '语言模式', source: 'runtime', editable: false, note: 'min / sim / scene' }),
  modeLabel: Object.freeze({ label: '语言模式名', source: 'runtime', editable: false, note: '极简 / 仿真 / 场景' }),
  audience: Object.freeze({ label: '说话对象', source: 'runtime', editable: false, note: 'owner / outsider' }),
  audienceLabel: Object.freeze({ label: '说话对象名', source: 'runtime', editable: false, note: '主人 / 外人' }),
  maxOutbound: Object.freeze({ label: '单轮最多发送', source: 'runtime', editable: false, note: 'Token 防爆破上限' }),
  quietMs: Object.freeze({ label: 'reply 静默窗口', source: 'runtime', editable: false, note: '毫秒' }),
  remainingQuietSec: Object.freeze({ label: '还差静默秒数', source: 'runtime', editable: false, note: 'reply 检查剩余' }),
  preSleepMin: Object.freeze({ label: '沉睡前观察分钟', source: 'runtime', editable: false, note: 'preSleepMs 的分钟值' }),
  unreadCount: Object.freeze({ label: '未读数', source: 'runtime', editable: false, note: '本次唤醒未读条数' }),
  lastFromLine: Object.freeze({ label: '最近一条', source: 'runtime', editable: false, note: '来自谁/说了什么' }),
  unfinishedLine: Object.freeze({ label: '没说完标记', source: 'runtime', editable: false, note: '对方可能没说完' }),
  lastAiLine: Object.freeze({ label: '上次发言', source: 'runtime', editable: false, note: '距上次发言分钟' }),
  reasonLabel: Object.freeze({ label: '醒来原因', source: 'runtime', editable: false, note: '主循环 tick 原因' }),
  // P62-R11：主循环醒来的额度/峰谷/睡醒一行（来自 tokenBudget + 子系统 state）。
  energyLine: Object.freeze({ label: '额度与作息行', source: 'runtime', editable: false, note: '主循环 tick：今日主循环/总额/峰谷/睡醒' }),
  commandLine: Object.freeze({ label: '命令表摘要', source: 'runtime', editable: false, note: '活跃命令计数' }),
  timeLine: Object.freeze({ label: '时间行', source: 'runtime', editable: false, note: '本地时间 +08:00' }),
  tokenLine: Object.freeze({ label: '会话令牌行', source: 'runtime', editable: false, note: '预览打码' }),
  pointerText: Object.freeze({ label: '读取顺序', source: 'runtime', editable: false, note: 'home:// 地址与读取顺序' }),
  cardUri: Object.freeze({ label: '角色卡地址', source: 'runtime', editable: false, note: 'home://character-card' }),
  innerUri: Object.freeze({ label: '内心地址', source: 'runtime', editable: false, note: 'home://inner-state' }),
  shortUri: Object.freeze({ label: '短时记忆索引地址', source: 'runtime', editable: false, note: 'home://memory/short' }),
  longIndexUri: Object.freeze({ label: '长时记忆索引地址', source: 'runtime', editable: false, note: 'home://memory/long-index' }),
  keyIndexUri: Object.freeze({ label: '关键记忆索引地址', source: 'runtime', editable: false, note: 'home://memory/key-index' }),
  skillsUri: Object.freeze({ label: '技巧索引地址', source: 'runtime', editable: false, note: 'home://skills/index' }),
  innerBrief: Object.freeze({ label: '内心一句话', source: 'runtime', editable: false, note: '状态块里的内心摘要' }),
  detailBrief: Object.freeze({ label: '这次由头', source: 'runtime', editable: false, note: '状态块里的由头' }),
  memoryBrief: Object.freeze({ label: '记忆变化', source: 'runtime', editable: false, note: '有更新（+n）/ 无更新' }),
  memoryDigest: Object.freeze({ label: '记忆摘要', source: 'runtime', editable: false, note: 'P25 自动生成的短时/长时/关键摘要；不要把正文写死在这里' }),
  innerLine: Object.freeze({ label: '内心摘要行', source: 'runtime', editable: false, note: '带标签的内心摘要' }),
  detailLine: Object.freeze({ label: '由头行', source: 'runtime', editable: false, note: '这次醒来的由头' }),
  commandId: Object.freeze({ label: '命令 id', source: 'runtime', editable: false, note: '工作命令 id' }),
  taskCodeText: Object.freeze({ label: '任务代号后缀', source: 'runtime', editable: false, note: '｜代号 xxx' }),
  effort: Object.freeze({ label: 'effort', source: 'runtime', editable: false, note: 'low/high/max' }),
  levelText: Object.freeze({ label: '权限级别', source: 'runtime', editable: false, note: '1/2/3 级说明' }),
  statusText: Object.freeze({ label: '工作阶段状态', source: 'runtime', editable: false, note: '审阅/计划/待码/危险/等节点/已批准' }),
  notesLine: Object.freeze({ label: '本会话技巧/小抄一行', source: 'runtime', editable: false, note: 'P55：group:123 有 N 条：词=意思；空状态也给一行；P73 微信会话小抄同用' }),
  heartbeatText: Object.freeze({ label: '主循环紧凑心跳', source: 'runtime', editable: false, note: 'P45：时间/回合/命令/未读/上下文/子系统/心跳间隔' }),
  goal: Object.freeze({ label: '工作目标', source: 'runtime', editable: false, note: '命令目标' }),
  constraints: Object.freeze({ label: '工作约束', source: 'runtime', editable: false, note: '命令约束' }),
  plan: Object.freeze({ label: '工作计划', source: 'runtime', editable: false, note: '命令计划' }),
  risk: Object.freeze({ label: '工作风险', source: 'runtime', editable: false, note: 'R0/R1/R2/R3' }),
  filesText: Object.freeze({ label: '文件列表', source: 'runtime', editable: false, note: '要改的文件' }),
  commandsText: Object.freeze({ label: '命令列表', source: 'runtime', editable: false, note: '要跑的命令' }),
  verifyText: Object.freeze({ label: '验证列表', source: 'runtime', editable: false, note: '写后验证' }),
  rollbackText: Object.freeze({ label: '回滚方案', source: 'runtime', editable: false, note: '回滚' }),
  dirsText: Object.freeze({ label: '任务目录', source: 'runtime', editable: false, note: '本任务目录/共享工作区' }),
  allowedRootsText: Object.freeze({ label: '允许根', source: 'runtime', editable: false, note: '允许改的根目录' }),
  backupText: Object.freeze({ label: '写前备份说明', source: 'runtime', editable: false, note: '备份目录/文件数' }),
  maxFiles: Object.freeze({ label: '最多文件数', source: 'runtime', editable: false, note: '工作上限' }),
  maxCommands: Object.freeze({ label: '最多命令数', source: 'runtime', editable: false, note: '工作上限' }),
  commandTimeoutSec: Object.freeze({ label: '命令超时秒', source: 'runtime', editable: false, note: '单条命令超时' }),
  wakeMode: Object.freeze({ label: '唤醒模式', source: 'runtime', editable: false, note: '潜水/活跃' }),
  wakeTriggerText: Object.freeze({ label: '触发条件', source: 'runtime', editable: false, note: '当前唤醒触发' }),
  windowText: Object.freeze({ label: '窗口说明', source: 'runtime', editable: false, note: '包含窗口与保底/轮次' }),
  dmCount: Object.freeze({ label: '私信条数', source: 'runtime', editable: false, note: '本次命中的私信数' }),
  dmHead: Object.freeze({ label: '私信来源', source: 'runtime', editable: false, note: '主人/所有人/对方昵称' }),
  dmItems: Object.freeze({ label: '私信列表', source: 'runtime', editable: false, note: '本次私信摘要' }),
  freshCount: Object.freeze({ label: '新消息数', source: 'runtime', editable: false, note: '评论区/@ 命中数' }),
  who: Object.freeze({ label: '谁找你', source: 'runtime', editable: false, note: '评论/@ 的发送者' }),
  ownerMid: Object.freeze({ label: '主人 B站 mid', source: 'runtime', editable: false, note: 'B站主人 mid' }),
  replyDaily: Object.freeze({ label: '回复额度/天', source: 'runtime', editable: false, note: '回找我的额度' }),
  mineDaily: Object.freeze({ label: '动态回复额度/类', source: 'runtime', editable: false, note: '动态回复额度' }),
  minePerPerson: Object.freeze({ label: '动态回复/人', source: 'runtime', editable: false, note: '每人每天上限' }),
  line: Object.freeze({ label: '直播间命中行', source: 'runtime', editable: false, note: '弹幕/上麦命中的原话' }),
  slot: Object.freeze({ label: '动态档位时间', source: 'runtime', editable: false, note: '本类动态的起始时间' }),
  kindLabel: Object.freeze({ label: '动态类别', source: 'runtime', editable: false, note: 'best/游戏/动漫/游戏区' }),
  pinLine: Object.freeze({ label: '主人已拍板', source: 'runtime', editable: false, note: '主人指定内容，可为空' }),
  noteLine: Object.freeze({ label: '主人要点', source: 'runtime', editable: false, note: '主人给正文的要点，可为空' }),
  pickLine: Object.freeze({ label: '选题指引', source: 'runtime', editable: false, note: 'best/gamefeed 等' }),
  minLen: Object.freeze({ label: '正文最少字数', source: 'runtime', editable: false, note: '动态正文字数下限' }),
  maxLen: Object.freeze({ label: '正文最多字数', source: 'runtime', editable: false, note: '动态正文字数上限' }),
  kind: Object.freeze({ label: '动态代码', source: 'runtime', editable: false, note: 'best/game/anime/gaming' }),
  prefixLine: Object.freeze({ label: '固定前缀说明', source: 'runtime', editable: false, note: '本类动态的前缀规则' }),
  pending: Object.freeze({ label: '待审条数', source: 'runtime', editable: false, note: '攻击待审队列长度' }),
  used: Object.freeze({ label: '今日已搭话', source: 'runtime', editable: false, note: '搭话进度' }),
  daily: Object.freeze({ label: '搭话每日上限', source: 'runtime', editable: false, note: '搭话额度' }),
  left: Object.freeze({ label: '搭话剩余', source: 'runtime', editable: false, note: '搭话额度剩余' }),
  shareDaily: Object.freeze({ label: '分享额度/天', source: 'runtime', editable: false, note: '分享每日上限' }),
  shareVia: Object.freeze({ label: '分享方式', source: 'runtime', editable: false, note: 'dynamic/dm/comment' }),
  gapMin: Object.freeze({ label: '动态间隔', source: 'runtime', editable: false, note: '任意两条动态间隔分钟' }),
  diaryPushMode: Object.freeze({ label: '日记推送状态', source: 'runtime', editable: false, note: '推/不推' }),
  diaryPushAction: Object.freeze({ label: '日记推送动作', source: 'runtime', editable: false, note: 'notify 命令或不要推' }),
  contentLabel: Object.freeze({ label: '指定内容类型', source: 'runtime', editable: false, note: '视频/链接/内容' }),
  content: Object.freeze({ label: '指定内容', source: 'runtime', editable: false, note: 'BV/URL/文本' }),
  bvid: Object.freeze({ label: 'BV 号', source: 'runtime', editable: false, note: '从命令目标或 payload 提取' }),
  // bili-workflow / 命令的其他运行时变量
  id: Object.freeze({ label: '命令 id', source: 'runtime', editable: false, note: '主循环命令 id' }),
  forceGather: Object.freeze({ label: '强制聚拢', source: 'runtime', editable: false, note: '开/关' }),
  globalMin: Object.freeze({ label: '全局间隔', source: 'runtime', editable: false, note: '任意两条评论间隔' }),
  perUpMin: Object.freeze({ label: '同一 UP 间隔', source: 'runtime', editable: false, note: '分钟' }),
  perVideoMin: Object.freeze({ label: '同一视频间隔', source: 'runtime', editable: false, note: '分钟' }),
  perThreadHours: Object.freeze({ label: '同评论间隔', source: 'runtime', editable: false, note: '小时' }),
  bestSlot: Object.freeze({ label: 'best 起始时间', source: 'runtime', editable: false, note: '今日最佳动态的起始档' }),
  bestMin: Object.freeze({ label: 'best 正文字数下限', source: 'runtime', editable: false, note: '动态正文' }),
  bestMax: Object.freeze({ label: 'best 正文字数上限', source: 'runtime', editable: false, note: '动态正文' }),
  gameMin: Object.freeze({ label: '游戏动态字数下限', source: 'runtime', editable: false, note: '动态正文' }),
  gameMax: Object.freeze({ label: '游戏动态字数上限', source: 'runtime', editable: false, note: '动态正文' }),
  // 模板里实际出现、但以前漏登记的运行时变量（含 QQ/B站旧段与工作 P11 合并段）。
  roleText: Object.freeze({ label: 'QQ 角色指针', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  identityLine: Object.freeze({ label: 'QQ 身份行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  conversationLine: Object.freeze({ label: 'QQ 会话行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  provenanceLine: Object.freeze({ label: '来源判断行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  adminLine: Object.freeze({ label: '管理员行', source: 'runtime', editable: false, note: 'QQ/B站运行时生成' }),
  voiceLine: Object.freeze({ label: '语音状态行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  initialPrompt: Object.freeze({ label: '初始提示词', source: 'runtime', editable: false, note: '群/私聊第一条' }),
  pointerIndex: Object.freeze({ label: '规则索引', source: 'runtime', editable: false, note: 'QQ 旧规则指针' }),
  closureText: Object.freeze({ label: '收尾判断行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  matchLine: Object.freeze({ label: '表情匹配行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  participationLine: Object.freeze({ label: '参与度行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  fishGuardLine: Object.freeze({ label: '鱼群保护行', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  foldedText: Object.freeze({ label: '折叠提示', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  historyNote: Object.freeze({ label: '历史补看提示', source: 'runtime', editable: false, note: 'QQ 旧段；运行时生成' }),
  headText: Object.freeze({ label: '身份块（QQ/微信）', source: 'runtime', editable: false, note: 'QQ/微信 唤醒/提醒身份；微信面的 head 第一句固定「我是{角色名}的微信面」' }),
  selfLine: Object.freeze({ label: 'B站 自我行', source: 'runtime', editable: false, note: 'B站 自我锚点' }),
  silenceLine: Object.freeze({ label: '冷落提示行', source: 'runtime', editable: false, note: 'B站 冷落提示' }),
  tailText: Object.freeze({ label: '生物钟尾巴', source: 'runtime', editable: false, note: 'B站 旧段；运行时生成' }),
  state: Object.freeze({ label: '命令状态', source: 'runtime', editable: false, note: '主循环命令状态' }),
  goalBrief: Object.freeze({ label: '命令目标摘要', source: 'runtime', editable: false, note: '主循环命令目标摘要' }),
  constraintsLine: Object.freeze({ label: '工作约束行', source: 'runtime', editable: false, note: '工作命令约束' }),
  planBrief: Object.freeze({ label: '工作计划摘要', source: 'runtime', editable: false, note: '工作命令计划摘要' }),
  codeLine: Object.freeze({ label: '验证码行', source: 'runtime', editable: false, note: '工作 6 位计划码' }),
  outsideCodeLine: Object.freeze({ label: '工作区外码行', source: 'runtime', editable: false, note: '工作 12 位码：只提示等主人私聊发码，不再显示明文' }),
  nowText: Object.freeze({ label: '当前动作', source: 'runtime', editable: false, note: '工作阶段/画画当前动作' }),
  promptText: Object.freeze({ label: '画画提示词', source: 'runtime', editable: false, note: '命令 payload.prompt' }),
  lyricsText: Object.freeze({ label: '画画歌词', source: 'runtime', editable: false, note: '音乐命令 payload.lyrics；纯音乐显示无歌词' }),
  paramsText: Object.freeze({ label: '画画参数', source: 'runtime', editable: false, note: '模型/尺寸/张数/种子/秒数/时长/params' }),
  imagesText: Object.freeze({ label: '参考图列表', source: 'runtime', editable: false, note: '命令 payload.images 的路径' }),
  inboxText: Object.freeze({ label: '参考图收件箱', source: 'runtime', editable: false, note: '最近参考图路径' }),
  outputDir: Object.freeze({ label: '成片目录', source: 'runtime', editable: false, note: '画画成片根目录' }),
  recentOutputs: Object.freeze({ label: '最近成片', source: 'runtime', editable: false, note: '最近成片路径' }),
  // P80-S6：游戏面（第七个子系统）段里出现的模板变量。
  // 读点：gameLabel ← src/subsystems/catalog.js 的 game 清单（mc=Minecraft / mindustry=Mindustry）；
  //       gameId ← 同清单的 gameId（只认 mc / mindustry，对应 registry 的 subsystem:game:<gameId>）；
  //       modeText ← game_mode 三档（teammate/advisor/spectator，默认 teammate）；
  //       eventsText / speakHint ← 游戏事件轮询（game_events）的结果与「要不要开口」判断。
  // 值由游戏面运行时（宿主的 game 提示词构建）填；这里先登记，避免 UI 把「运行时提供」当成「确实没有值」。
  gameLabel: Object.freeze({ label: '游戏名', source: 'runtime', editable: false, note: '游戏面：Minecraft / Mindustry（catalog 的 game 清单）' }),
  gameId: Object.freeze({ label: '游戏 id', source: 'runtime', editable: false, note: '游戏面：mc / mindustry，决定 subsystem:game:<gameId> 会话 key' }),
  modeText: Object.freeze({ label: '游戏身份档位', source: 'runtime', editable: false, note: '游戏面：队友/参谋/观赏三档，默认队友' }),
  eventsText: Object.freeze({ label: '游戏最近事件', source: 'runtime', editable: false, note: '游戏面：game_events 轮询到的最近事件' }),
  speakHint: Object.freeze({ label: '游戏要不要开口', source: 'runtime', editable: false, note: '游戏面：这一轮该不该说话' }),
});

function clean(value, max = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function ownerFromConfig(config = {}) {
  const admin = config && config.admin && typeof config.admin === 'object' ? config.admin : {};
  return clean(admin.displayName || admin.qq || config?.ownerQQ || '', 80);
}

/** 角色卡「际 → 家人 → 主人」；读不到/为空返回空串。 */
export function readOwnerFromCard(characterDir) {
  if (!characterDir) return '';
  try {
    const card = readCharacterCard(characterDir);
    return clean(card?.values?.ji?.family?.owner, 200);
  } catch {
    return '';
  }
}

export function readCharacterName(characterDir, fallback = '') {
  if (!characterDir) return clean(fallback, 80);
  try {
    const card = readCharacterCard(characterDir);
    return clean(card?.name || fallback, 80);
  } catch {
    return clean(fallback, 80);
  }
}

/** owner 优先级：角色卡 → 设置 → 「主人」。 */
export function resolveOwner({ characterDir = '', config = {} } = {}) {
  return readOwnerFromCard(characterDir) || ownerFromConfig(config) || OWNER_FALLBACK;
}

function adminOf(config = {}) {
  return config && typeof config.admin === 'object' ? config.admin : {};
}

/**
 * 公共变量表（运行时细节变量由各 builder 的 vars 覆盖）。
 * @param {{characterDir?:string, platform?:string, config?:object, extra?:object}} input
 */
export function renderPromptReadVars(body, { characterDir = '', platform = '', config = {}, extra = {} } = {}) {
  const vars = resolvePromptVars({ characterDir, platform, config, extra });
  return String(body ?? '').replace(/\{\{\s*(characterName|owner)\s*\}\}/g, (_, key) => String(vars[key] ?? '（未提供）'));
}

export function resolvePromptVars({ characterDir = '', platform = '', config = {}, extra = {} } = {}) {
  const admin = adminOf(config);
  const gameId = clean(extra.gameId || '', 20);
  const gameMode = clean(extra.gameMode || 'teammate', 20);
  const base = {
    owner: resolveOwner({ characterDir, config }),
    characterName: readCharacterName(characterDir, extra.characterName || '（未命名角色）'),
    takeoverKey: clean(extra.takeoverKey || 'private:…', 80),
    ownerQQ: clean(admin.qq || config?.ownerQQ || '', 40),
    ownerBiliMid: clean(admin.biliMid || '', 40),
    ownerBiliName: clean(admin.biliName || '', 80),
    timezone: clean(config?.timezone || 'Asia/Shanghai', 80),
    platform: clean(platform, 20),
    // P80：游戏面变量。宿主有真实值就覆盖；没有时给中性默认，避免正文出现 {{gameLabel}} 字面量。
    gameId: gameId || '（未提供）',
    gameLabel: clean(extra.gameLabel || (gameId === 'mc' ? 'Minecraft' : gameId === 'mindustry' ? 'Mindustry' : ''), 40) || '游戏',
    modeText: clean(extra.modeText || ({ teammate: '队友（默认）', advisor: '参谋', spectator: '观赏' }[gameMode] || '队友（默认）'), 40),
    eventsText: clean(extra.eventsText || '（暂无事件；先 game_status / game_brief）', 600),
    speakHint: clean(extra.speakHint || '先看事件；没有值得说的就不说，别硬找话。', 200),
  };
  return { ...base, ...(extra && typeof extra === 'object' ? extra : {}) };
}

/** 扫描正文里的 {{变量}}；重复只留一次，保持出现顺序。 */
export function listTemplateVars(body) {
  const text = String(body ?? '');
  const out = [];
  const seen = new Set();
  const re = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
  let match;
  while ((match = re.exec(text))) {
    const name = match[1];
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 找出正文里没有值的变量（空串也算没有值；预览要提示）。 */
export function findUnresolvedVars(body, vars = {}) {
  return listTemplateVars(body).filter((name) => {
    const value = vars?.[name];
    return value === undefined || value === null || value === '';
  });
}
