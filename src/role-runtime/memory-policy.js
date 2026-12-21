/**
 * @file src/role-runtime/memory-policy.js
 * @role 记忆访问策略纯骨架（P74 §3.4 定稿三层表）：读者/场景、13 行分类、批准矩阵、classify/canRead
 * @exports MEMORY_LAYERS, MEMORY_LAYER_LABELS, MEMORY_READERS, MEMORY_READER_IDS, MEMORY_SCENES,
 *          READER_CATEGORIES, READER_GROUPS, MEMORY_CLASSES, MEMORY_POLICY_ROWS, MEMORY_CLASS_IDS,
 *          MEMORY_CLASS_LABELS, MEMORY_CLASS_ALIASES, ACCESS_ROUTES, APPROVAL_MATRIX, MEMORY_APPROVAL_MATRIX,
 *          isKnownMemoryLayer, isKnownMemoryReader, memoryClassDef, classify, classifyMemory,
 *          accessRoute, canRead, isDefaultInjectable,
 *          R3 接线：INNER_SCOPE_CLASS, parseMemoryKey, resolveMemoryReader, classifyStoredScope, recordVisibleTo
 *          R4：ownerReaderForKey
 * @depends 仅标准库（纯数据/纯函数，不读盘、不写盘、不联网、不投 prompt）
 * @note **P74-S2 已接线**：R3 起是唯一读/注入策略（提示词/最近记忆、home_memory_deep、qq_memory_*、小抄、旧 memory-card 兼容读）；
 *       R4 起 `ownerReaderForKey` + `mode:'on-demand'` 供主人本人管理员私聊按需直查（WeChat 主人识别在 src/wechat/owner.js，
 *       普通会话申请/主人批准/一次性 grant 走 src/memory-access*.js 并在快照/消费处调用本模块）。策略本身仍是纯函数、不读盘。
 *       · 三层（inner/outer/vacuum）是“权限/可见性”维度，不替代 memory-v2 的短时/长时/关键存储层。
 *       · 第一条“身份/公开角色卡/硬边界/场所规则”按定稿表是常驻规则、不算记忆，故 layer=null。
 *       · 规则 8“其他外部私聊/群完整内容”的层随读者变：主循环/主人管理员面为 outer（按需），
 *         其他角色会话按 vacuum（直接注入/直读一律拦）；普通私聊经主人批准的一次性只读是显式例外通道。
 *       · 普通群 **永远拿不到任何私聊/内心/控制台/别的群**，即使 approved 也返回 false。
 *       · 未知读者/未知分类/缺会话键一律 fail-closed（返回 null/false/'never'），不默认放行。
 * @ai 提示词注入、home_memory_deep、搜索、小抄、技能、审批快照/消费全部调用本模块；
 *     不要在各处重写 if。改表先改这里并补 scripts/test-role-architecture.mjs / test-memory-* 的语义断言。
 */

export const MEMORY_LAYERS = Object.freeze(['inner', 'outer', 'vacuum']);
export const MEMORY_LAYER_LABELS = Object.freeze({ inner: '内围', outer: '外围', vacuum: '真空' });

/** 读者/场景（同一条轴：谁在什么会话/界面里读）。 */
export const MEMORY_READERS = Object.freeze([
  Object.freeze({ id: 'main', label: '主循环', category: 'main', kind: 'main', channel: '', owner: false, admin: true, internal: true }),
  Object.freeze({ id: 'owner-console', label: '电脑控制台', category: 'ownerAdmin', kind: 'console', channel: '', owner: true, admin: true, internal: true }),
  Object.freeze({ id: 'owner-mobile-room', label: '手机端「ta 的房间」', category: 'ownerAdmin', kind: 'mobile-room', channel: '', owner: true, admin: true, internal: true }),
  Object.freeze({ id: 'owner-qq-private', label: '主人本人 QQ 管理员私聊', category: 'ownerAdmin', kind: 'private', channel: 'qq', owner: true, admin: true, internal: false }),
  Object.freeze({ id: 'owner-wechat-private', label: '主人本人微信管理员私聊', category: 'ownerAdmin', kind: 'private', channel: 'wechat', owner: true, admin: true, internal: false }),
  Object.freeze({ id: 'qq-private', label: 'QQ 普通私聊', category: 'ordinaryPrivate', kind: 'private', channel: 'qq', owner: false, admin: false, internal: false }),
  Object.freeze({ id: 'qq-group', label: 'QQ 普通群', category: 'ordinaryGroup', kind: 'group', channel: 'qq', owner: false, admin: false, internal: false }),
  Object.freeze({ id: 'wechat-private', label: '微信普通私聊', category: 'ordinaryPrivate', kind: 'private', channel: 'wechat', owner: false, admin: false, internal: false }),
  Object.freeze({ id: 'wechat-group', label: '微信普通群', category: 'ordinaryGroup', kind: 'group', channel: 'wechat', owner: false, admin: false, internal: false }),
  Object.freeze({ id: 'work', label: '工作', category: 'subsystem', kind: 'subsystem', channel: '', owner: false, admin: false, internal: true }),
  Object.freeze({ id: 'bili', label: 'B站', category: 'subsystem', kind: 'subsystem', channel: '', owner: false, admin: false, internal: true }),
  Object.freeze({ id: 'paint', label: '画画', category: 'subsystem', kind: 'subsystem', channel: '', owner: false, admin: false, internal: true }),
  Object.freeze({ id: 'pet', label: '桌宠', category: 'subsystem', kind: 'subsystem', channel: '', owner: false, admin: false, internal: true }),
]);

export const MEMORY_READER_IDS = Object.freeze(MEMORY_READERS.map((item) => item.id));
/** 读者与场景同一枚举（避免“读者”和“场景”两套字符串漂移）。 */
export const MEMORY_SCENES = MEMORY_READER_IDS;

export const READER_CATEGORIES = Object.freeze(['main', 'ownerAdmin', 'ordinaryPrivate', 'ordinaryGroup', 'subsystem']);

/** 读者分组（按权限类别；供矩阵与测试直接使用）。 */
export const READER_GROUPS = Object.freeze(Object.fromEntries(READER_CATEGORIES.map((category) => [
  category,
  Object.freeze(MEMORY_READERS.filter((item) => item.category === category).map((item) => item.id)),
])));

const READER_BY_ID = new Map(MEMORY_READERS.map((item) => [item.id, item]));

function readerOf(value) {
  const id = typeof value === 'string' ? value : String(value?.id ?? '');
  return READER_BY_ID.get(id.trim()) ?? null;
}

export function isKnownMemoryLayer(value) {
  return MEMORY_LAYERS.includes(String(value ?? '').trim());
}

export function isKnownMemoryReader(value) {
  return Boolean(readerOf(value));
}

/**
 * 定稿 13 行记忆分类（P74 计划 §3.4，顺序与表一致）。
 * - kind='rule'：常驻规则，不算记忆；layer=null；始终可读/始终带。
 * - layer：inner/outer/vacuum；conditionalLayer=true 的行按读者给层（见 classify）。
 * - defaultVisible：默认注入/自动可见的读者；其余权限看 accessRoute。
 * - sessionKind：只允许同一会话的普通聊天（private/group）默认读；需 options.sessionKey 命中。
 * - public：公开内容，任何已知读者按需可读。
 */
export const MEMORY_CLASSES = Object.freeze([
  Object.freeze({
    id: 'rule.identity',
    label: '身份、公开角色卡、硬边界、当前场所规则',
    kind: 'rule',
    layer: null,
    rule: true,
    defaultVisible: Object.freeze(['*']),
    public: false,
    sessionKind: '',
    conditionalLayer: false,
    planRow: 1,
  }),
  Object.freeze({
    id: 'inner.inner-life',
    label: '内心活动、规划、承诺、想学/想推进的事',
    kind: 'memory',
    layer: 'inner',
    defaultVisible: Object.freeze(['main', 'owner-console', 'owner-mobile-room']),
    public: false,
    sessionKind: '',
    conditionalLayer: false,
    planRow: 2,
  }),
  Object.freeze({
    id: 'inner.owner-words',
    label: '主人直接说过的话、共同经历、约定和偏好（控制台、手机私聊）',
    kind: 'memory',
    layer: 'inner',
    defaultVisible: Object.freeze(['main', 'owner-mobile-room']),
    public: false,
    sessionKind: '',
    conditionalLayer: false,
    planRow: 3,
  }),
  Object.freeze({
    id: 'inner.mobile-room',
    label: '手机端「ta 的房间」全部记录（手机私聊、手机群聊及公开群消息）',
    kind: 'memory',
    layer: 'inner',
    defaultVisible: Object.freeze(['main', 'owner-console', 'owner-mobile-room']),
    public: false,
    sessionKind: '',
    conditionalLayer: false,
    special: 'mobile-inner',
    planRow: 4,
  }),
  Object.freeze({
    id: 'inner.main-console-control',
    label: '主循环控制台、命令、工作计划、子系统专门回报',
    kind: 'memory',
    layer: 'inner',
    defaultVisible: Object.freeze(['main']),
    public: false,
    sessionKind: '',
    conditionalLayer: false,
    planRow: 5,
  }),
  Object.freeze({
    id: 'session.external-private',
    label: '当前 QQ/微信普通私聊自己的消息、称呼、小抄',
    kind: 'memory',
    layer: 'inner',
    defaultVisible: Object.freeze([]),
    public: false,
    sessionKind: 'private',
    conditionalLayer: false,
    planRow: 6,
  }),
  Object.freeze({
    id: 'session.external-group',
    label: '当前 QQ/微信普通群公开消息、群友称呼、本群小抄',
    kind: 'memory',
    layer: 'inner',
    defaultVisible: Object.freeze([]),
    public: false,
    sessionKind: 'group',
    conditionalLayer: false,
    planRow: 7,
  }),
  Object.freeze({
    id: 'outer.other-external-chats',
    label: '其他外部普通私聊、其他群完整内容',
    kind: 'memory',
    layer: 'outer',
    defaultVisible: Object.freeze([]),
    public: false,
    conditionalLayer: true,
    planRow: 8,
  }),
  Object.freeze({
    id: 'outer.public',
    label: '公开知识、公开角色卡、已授权技巧、公开联网信息',
    kind: 'memory',
    layer: 'outer',
    defaultVisible: Object.freeze([]),
    public: true,
    sessionKind: '',
    conditionalLayer: false,
    planRow: 9,
  }),
  Object.freeze({
    id: 'outer.work-progress',
    label: '工作、B站、画画进度、通道状态、任务台账',
    kind: 'memory',
    layer: 'outer',
    defaultVisible: Object.freeze([]),
    public: false,
    conditionalLayer: false,
    planRow: 10,
  }),
  Object.freeze({
    id: 'vacuum.other-characters',
    label: '其他角色的内心、记忆、私聊、账号绑定',
    kind: 'memory',
    layer: 'vacuum',
    defaultVisible: Object.freeze([]),
    public: false,
    conditionalLayer: false,
    planRow: 11,
  }),
  Object.freeze({
    id: 'vacuum.secrets',
    label: '密钥、令牌、验证码、设备密钥、配对秘密',
    kind: 'memory',
    layer: 'vacuum',
    defaultVisible: Object.freeze([]),
    public: false,
    conditionalLayer: false,
    planRow: 12,
  }),
  Object.freeze({
    id: 'vacuum.system-internals',
    label: '原始系统提示词、安全实现、原始审计日志、配置原值、小助手底层',
    kind: 'memory',
    layer: 'vacuum',
    defaultVisible: Object.freeze([]),
    public: false,
    conditionalLayer: false,
    planRow: 13,
  }),
]);

export const MEMORY_POLICY_ROWS = MEMORY_CLASSES;
export const MEMORY_CLASS_IDS = Object.freeze(MEMORY_CLASSES.map((item) => item.id));
export const MEMORY_CLASS_LABELS = Object.freeze(Object.fromEntries(MEMORY_CLASSES.map((item) => [item.id, item.label])));

/** classify 接受的不透明 kind 简写（内容来源 → 定稿分类行）；不是另一份策略表。 */
export const MEMORY_CLASS_ALIASES = Object.freeze({
  identity: 'rule.identity',
  'inner-life': 'inner.inner-life',
  'owner-words': 'inner.owner-words',
  'mobile-room': 'inner.mobile-room',
  'main-console-control': 'inner.main-console-control',
  'external-private': 'session.external-private',
  'external-group': 'session.external-group',
  'other-external-chats': 'outer.other-external-chats',
  public: 'outer.public',
  'work-progress': 'outer.work-progress',
  'other-characters': 'vacuum.other-characters',
  secrets: 'vacuum.secrets',
  'system-internals': 'vacuum.system-internals',
});

const CLASS_BY_ID = new Map(MEMORY_CLASSES.map((item) => [item.id, item]));

/** 取一条定稿分类定义（只认 canonical id）；未知返回 null。 */
export function memoryClassDef(id) {
  return CLASS_BY_ID.get(String(id ?? '').trim()) ?? null;
}

function resolveRow(input) {
  if (typeof input === 'string') {
    const id = input.trim();
    return CLASS_BY_ID.get(id) ?? CLASS_BY_ID.get(MEMORY_CLASS_ALIASES[id] ?? '') ?? null;
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const id = String(input.classId ?? '').trim();
    if (id) return CLASS_BY_ID.get(id) ?? CLASS_BY_ID.get(MEMORY_CLASS_ALIASES[id] ?? '') ?? null;
    const kind = String(input.kind ?? '').trim();
    if (kind) return CLASS_BY_ID.get(MEMORY_CLASS_ALIASES[kind] ?? '') ?? null;
  }
  return null;
}

function layerForConditionalRow(reader) {
  if (!reader) return 'vacuum';
  if (reader.category === 'main' || reader.category === 'ownerAdmin') return 'outer';
  return 'vacuum';
}

/**
 * 分类 + 生效层。`reader` 只影响规则 8（其他外部聊天对普通会话是真空；对主循环/主人管理员面是外围）。
 * 未知输入/未知 classId/未知 kind → null（不默认 inner，不假成功）。
 * @param {string|{classId?:string, kind?:string}} input
 * @param {{reader?:string|object}} [options]
 * @returns {{classId:string,label:string,kind:'rule'|'memory',layer:'inner'|'outer'|'vacuum'|null,rule:boolean}|null}
 */
export function classify(input, { reader = '' } = {}) {
  const row = resolveRow(input);
  if (!row) return null;
  const readerObj = reader ? readerOf(reader) : null;
  const layer = row.conditionalLayer ? layerForConditionalRow(readerObj) : row.layer;
  return Object.freeze({
    classId: row.id,
    label: row.label,
    kind: row.kind,
    layer,
    rule: row.rule === true,
  });
}

/** 语义别名（与 `classify` 同函数）。 */
export const classifyMemory = classify;

export const ACCESS_ROUTES = Object.freeze(['always', 'default', 'on-demand', 'approved-once', 'never']);

function normalizeOptions(options) {
  const o = options && typeof options === 'object' ? options : {};
  return {
    sessionKey: String(o.sessionKey ?? '').trim(),
    recordSessionKey: String(o.recordSessionKey ?? '').trim(),
    channel: String(o.channel ?? '').trim(),
  };
}

function sameSession(reader, row, options) {
  const o = normalizeOptions(options);
  // R3：电脑控制台与手机私聊共用 key=console（主人直接说的话）。控制台/手机房间读这一桶算“本会话”，
  // 不把它算成 owner-words 的全局默认注入（isDefaultInjectable('owner-console','inner.owner-words') 仍为 false）。
  if (row.id === 'inner.owner-words' && o.sessionKey === 'console' && o.recordSessionKey === 'console'
    && (reader.id === 'owner-console' || reader.id === 'owner-mobile-room')) return true;
  if (!row.sessionKind) return false;
  if (!reader || reader.kind !== row.sessionKind) return false;
  if (!o.sessionKey || !o.recordSessionKey) return false;
  if (o.sessionKey !== o.recordSessionKey) return false;
  const channelOfKey = (key) => {
    const text = String(key ?? '');
    if (text.startsWith('wechat:')) return 'wechat';
    if (text.startsWith('private:') || text.startsWith('group:') || text.startsWith('qq:')) return 'qq';
    return '';
  };
  const keyChannel = channelOfKey(o.sessionKey);
  const recordChannel = channelOfKey(o.recordSessionKey);
  if (o.channel && reader.channel && o.channel !== reader.channel) return false;
  if (o.channel && keyChannel && o.channel !== keyChannel) return false;
  if (reader.channel && keyChannel && reader.channel !== keyChannel) return false;
  if (keyChannel && recordChannel && keyChannel !== recordChannel) return false;
  return true;
}

/**
 * 访问路径（权限矩阵核心）：
 *   always      常驻规则，始终可带/可读
 *   default     默认注入/直接可读（含同一普通会话）
 *   on-demand   需要时按需读（主循环/主人管理员面/公开内容）
 *   approved-once 普通私人聊天须主人批准后的一次性只读（群没有这条路）
 *   never       真空或未授予的读者，任何模式都拒绝
 * @param {string|object} reader
 * @param {string|object} target 分类 id / 别名 / {classId|kind}
 * @param {{sessionKey?:string, recordSessionKey?:string, channel?:string}} [options]
 */
export function accessRoute(reader, target, options = {}) {
  const r = readerOf(reader);
  const row = resolveRow(target);
  if (!r || !row) return 'never';
  if (row.rule) return 'always';
  if (row.public) return 'on-demand';
  // R3：子系统自己的任务/平台工作记录（outer.work-progress）只在“本人的 surface”默认可读；
  // 矩阵里的代表读者不带 ownerSurface，仍为 never/on-demand，不会把聊天内围泄给子系统。
  if (row.id === 'outer.work-progress' && options && typeof options === 'object') {
    const surface = String(options.ownerSurface ?? '').trim();
    if (surface && surface === r.id) return 'default';
  }
  if (row.conditionalLayer) {
    if (r.category === 'main' || r.category === 'ownerAdmin') return 'on-demand';
    if (r.category === 'ordinaryPrivate') return 'approved-once';
    return 'never';
  }
  if (row.layer === 'vacuum') return 'never';
  if (sameSession(r, row, options)) return 'default';
  if (row.defaultVisible.includes(r.id)) return 'default';
  if (r.category === 'main' || r.category === 'ownerAdmin') return 'on-demand';
  if (r.category === 'ordinaryPrivate') return 'approved-once';
  return 'never';
}

/**
 * 在给定访问模式下能否读。
 * @param {string|object} reader
 * @param {string|object} target
 * @param {{mode?:'default'|'on-demand'|'approved-once', approved?:boolean,
 *          sessionKey?:string, recordSessionKey?:string, channel?:string}} [options]
 * @returns {boolean}
 */
export function canRead(reader, target, options = {}) {
  const route = accessRoute(reader, target, options);
  const mode = String(options?.mode ?? 'default').trim();
  if (route === 'never') return false;
  if (route === 'always' || route === 'default') return true;
  if (route === 'on-demand') {
    if (mode === 'on-demand') return true;
    return mode === 'approved-once' && options?.approved === true;
  }
  // approved-once：必须是显式批准的一次性读取；直接/默认模式一律拒绝。
  return mode === 'approved-once' && options?.approved === true;
}

/** 是否允许默认注入/自动带进上下文（不含“需要时读”和批准后一次性）。 */
export function isDefaultInjectable(reader, target, options = {}) {
  const route = accessRoute(reader, target, options);
  return route === 'always' || route === 'default';
}

/** 代表性读者（每类一个）用于生成批准矩阵。 */
const MATRIX_READER = Object.freeze({
  main: 'main',
  ownerAdmin: 'owner-qq-private',
  ordinaryPrivate: 'qq-private',
  ordinaryGroup: 'qq-group',
  subsystem: 'work',
});

/** 批准/访问矩阵：读者类别 × 13 行分类 → 访问路径（不含具体 sessionKey 的同会话特例）。 */
export const APPROVAL_MATRIX = Object.freeze(Object.fromEntries(READER_CATEGORIES.map((category) => [
  category,
  Object.freeze(Object.fromEntries(MEMORY_CLASSES.map((row) => [
    row.id,
    accessRoute(MATRIX_READER[category], row.id),
  ]))),
])));

export const MEMORY_APPROVAL_MATRIX = APPROVAL_MATRIX;

// ── R3：存储键 / scope ↔ 策略读者·分类（纯函数；读盘/写盘由调用方负责） ─────────────

/** 新写入的内围 scope（长时/关键的 scope 字段）；旧数据里的 ''/'shared'/console/... 仍按旧格式读兼容。 */
export const INNER_SCOPE_CLASS = Object.freeze({
  'inner:inner-life': 'inner.inner-life',
  'inner:owner-words': 'inner.owner-words',
  'inner:mobile-room': 'inner.mobile-room',
  'inner:main-console-control': 'inner.main-console-control',
});

const WECHAT_KEY_RE = /^wechat:[^:]+:(private|group):(.+)$/;
const MOBILE_GROUP_KEY_RE = /^mobile:group:([A-Za-z0-9_-]{1,64})$/;
const LEGACY_GROUP_KEY_RE = /^(?:qq:\d{5,12}:)?group:([A-Za-z0-9_-]{1,64})$/;
const QQ_PRIVATE_KEY_RE = /^(?:qq:\d{5,12}:)?private:(\d+)$/;

/**
 * 把短时 key / scope 归一成策略身份（只做格式判定，不读盘、不猜归属）。
 * - 手机群新写入：`mobile:group:<roomId>`；旧记录 `group:<roomId>` 需结合 mobileRoomIds 判定（见 classifyStoredScope）。
 * - QQ 旧/新 key（`group:1` / `qq:<uin>:group:1`）都归一到 `group:1` / `private:1`。
 */
export function parseMemoryKey(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text === 'subsystem:main') return { family: 'main', canonical: '' };
  if (text === 'work' || /^subsystem:work(?::|$)/.test(text)) return { family: 'work', canonical: 'work' };
  if (text === 'paint' || /^subsystem:paint(?::|$)/.test(text)) return { family: 'paint', canonical: 'paint' };
  if (text === 'console') return { family: 'console', canonical: 'console' };
  if (text === 'bili' || text === 'bili-dm') return { family: 'bili', canonical: text };
  if (text === 'pet') return { family: 'pet', canonical: 'pet' };
  let m = MOBILE_GROUP_KEY_RE.exec(text);
  if (m) return { family: 'mobile-group', roomId: m[1], canonical: `mobile:group:${m[1]}`, channel: 'mobile' };
  m = WECHAT_KEY_RE.exec(text);
  if (m) return { family: m[1] === 'group' ? 'wechat-group' : 'wechat-private', id: m[2], canonical: text, channel: 'wechat' };
  m = LEGACY_GROUP_KEY_RE.exec(text);
  if (m) return { family: 'qq-group', id: m[1], canonical: `group:${m[1]}`, channel: 'qq' };
  m = QQ_PRIVATE_KEY_RE.exec(text);
  if (m) return { family: 'qq-private', id: m[1], canonical: `private:${m[1]}`, channel: 'qq' };
  if (text === 'shared' || INNER_SCOPE_CLASS[text]) return { family: 'scope', canonical: text };
  return { family: 'unknown', canonical: text };
}

function legacyMobileGroup(id, options) {
  const listed = Array.isArray(options?.mobileRoomIds) ? options.mobileRoomIds.map(String) : null;
  if (listed) return listed.includes(String(id));
  // 手机群 roomId 只由宿主生成：默认 room-home / 新群 room-<hex>（见 lib/mobile-groups.js）；QQ 群号是纯数字。
  // 没有登记表时只认这个宿主格式兜底；传入 mobileRoomIds 时以登记表为准。
  return /^room-[A-Za-z0-9_-]{1,58}$/.test(String(id));
}

/**
 * 解析“当前是谁在读”：principal 可以是 {id:'main'|'qq'|'wechat'|'work'|'bili'|'paint'|'pet'|'console'}、
 * 策略读者 id（含 owner-qq-private 等，用于按需/审批测试）或 {reader:'<策略读者>'}; key 是当前会话 key/scope。
 * 普通 QQ/微信（含主人本人 QQ/微信私聊）默认都只按本会话读者解析；管理员按需由调用方显式传 reader。
 * 未知一律返回 ''（fail-closed）。
 */
export function resolveMemoryReader(principal, key = '', options = {}) {
  const explicit = principal && typeof principal === 'object' ? String(principal.reader ?? '').trim() : '';
  if (explicit) return READER_BY_ID.has(explicit) ? explicit : '';
  const id = typeof principal === 'string' ? principal.trim() : String(principal?.id ?? '').trim();
  if (READER_BY_ID.has(id)) return id;
  if (id === 'system') return 'main';
  if (id === 'console') return 'owner-console';
  if (id === 'mobile-room') return 'owner-mobile-room';
  const parsed = parseMemoryKey(key);
  if (id === '' || id === 'qq') {
    if (parsed.family === 'main') return 'main';
    if (parsed.family === 'console') return 'owner-console';
    if (parsed.family === 'mobile-group') return 'owner-mobile-room';
    if (parsed.family === 'qq-group') return legacyMobileGroup(parsed.id, options) ? 'owner-mobile-room' : 'qq-group';
    if (parsed.family === 'qq-private') return 'qq-private';
    // 无 principal 时按存储 key 形状解析（如授权快照按 requesterKey 找读者）；QQ 读者不能靠 key 字符串读微信。
    if (id === '' && parsed.family === 'wechat-private') return 'wechat-private';
    if (id === '' && parsed.family === 'wechat-group') return 'wechat-group';
    if (parsed.family === 'bili') return 'bili';
    if (parsed.family === 'pet') return 'pet';
    if (parsed.family === 'work') return 'work';
    if (parsed.family === 'paint') return 'paint';
    return '';
  }
  if (id === 'wechat') {
    if (parsed.family === 'wechat-private') return 'wechat-private';
    if (parsed.family === 'wechat-group') return 'wechat-group';
    return '';
  }
  return '';
}

/**
 * R4：主人本人管理员私聊读者（仅当 key 是“主人本人”的私聊时）。纯格式判定：
 * - QQ：key 是 private:<ownerQQ>（或 qq:<uin>:private:<ownerQQ>）才返回 owner-qq-private；
 * - 微信：key 是 wechat:<账号>:private:<wechatOwnerId> 才返回 owner-wechat-private；
 *   wechatOwnerId 必须由调用方从显式 wechat.ownerId 或“唯一管理员”迁移推导后传入（见 src/wechat/owner.js）；
 *   其他管理员账号、群、缺 ownerId 一律返回 ''（按普通读者处理，fail-closed）。
 */
export function ownerReaderForKey(key, { ownerQQ = '', wechatOwnerId = '' } = {}) {
  const parsed = parseMemoryKey(key);
  const owner = String(ownerQQ ?? '').trim();
  const wechatOwner = String(wechatOwnerId ?? '').trim();
  if (parsed.family === 'qq-private' && owner && parsed.id === owner) return 'owner-qq-private';
  if (parsed.family === 'wechat-private' && wechatOwner && parsed.id === wechatOwner) return 'owner-wechat-private';
  return '';
}

/**
 * 把一条存储 scope（长时/关键/短时 key）归到定稿分类 + 会话身份。未知返回 null（拒绝）。
 * @param {string} scope
 * @param {{mobileRoomIds?:string[], writer?:string, ownerSurface?:string}} [options]
 *   writer：长时/关键条目上的 subsystem（旧数据由主循环写的 private:<owner> 归主循环内围，不猜正文）。
 */
export function classifyStoredScope(scope, options = {}) {
  const text = String(scope ?? '').trim();
  if (text === '' || text === 'shared') return { classId: 'inner.inner-life', sessionKey: '', channel: '', ownerSurface: '' };
  if (INNER_SCOPE_CLASS[text]) return { classId: INNER_SCOPE_CLASS[text], sessionKey: '', channel: '', ownerSurface: '' };
  if (text === 'console') return { classId: 'inner.owner-words', sessionKey: 'console', channel: '', ownerSurface: '' };
  if (text === 'bili' || text === 'bili-dm') return { classId: 'outer.work-progress', sessionKey: '', channel: '', ownerSurface: 'bili' };
  if (text === 'pet') return { classId: 'outer.work-progress', sessionKey: '', channel: '', ownerSurface: 'pet' };
  if (text === 'paint' || /^subsystem:paint(?::|$)/.test(text)) return { classId: 'outer.work-progress', sessionKey: '', channel: '', ownerSurface: 'paint' };
  if (text === 'work' || /^subsystem:work(?::|$)/.test(text)) return { classId: 'outer.work-progress', sessionKey: '', channel: '', ownerSurface: 'work' };
  if (text === 'outer:public') return { classId: 'outer.public', sessionKey: '', channel: '', ownerSurface: '' };
  if (text === 'outer:work-progress') return { classId: 'outer.work-progress', sessionKey: '', channel: '', ownerSurface: String(options.ownerSurface ?? '') };
  let m = MOBILE_GROUP_KEY_RE.exec(text);
  if (m) return { classId: 'inner.mobile-room', sessionKey: `mobile:group:${m[1]}`, channel: 'mobile', ownerSurface: '' };
  m = WECHAT_KEY_RE.exec(text);
  if (m) return { classId: m[1] === 'group' ? 'session.external-group' : 'session.external-private', sessionKey: text, channel: 'wechat', ownerSurface: '' };
  m = LEGACY_GROUP_KEY_RE.exec(text);
  if (m) {
    const id = m[1];
    if (legacyMobileGroup(id, options)) return { classId: 'inner.mobile-room', sessionKey: `mobile:group:${id}`, channel: 'mobile', ownerSurface: '' };
    return { classId: 'session.external-group', sessionKey: `group:${id}`, channel: 'qq', ownerSurface: '' };
  }
  m = QQ_PRIVATE_KEY_RE.exec(text);
  if (m) {
    const writer = String(options.writer ?? '').trim();
    if (writer === 'main') return { classId: 'inner.inner-life', sessionKey: '', channel: '', ownerSurface: '' };
    if (writer === 'work') return { classId: 'inner.main-console-control', sessionKey: '', channel: '', ownerSurface: '' };
    return { classId: 'session.external-private', sessionKey: `private:${m[1]}`, channel: 'qq', ownerSurface: '' };
  }
  return null;
}

/**
 * 统一判定：某读者能否以某模式读一条存储记录。
 * record 可为 scope 字符串，或 {scope?, key?, innerScope?, channel?, mobileRoom?}（短时轮次/记录）。
 * @param {string} reader 策略读者 id（resolveMemoryReader 的结果）
 * @param {string|object} record
 * @param {{currentKey?:string, mode?:'default'|'on-demand'|'approved-once', approved?:boolean,
 *          mobileRoomIds?:string[], writer?:string, vacuum?:boolean}} [options]
 */
export function recordVisibleTo(reader, record, options = {}) {
  const r = readerOf(reader);
  if (!r) return false;
  if (options && options.vacuum === true) return false;
  let rec = null;
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    const innerScope = String(record.innerScope ?? '').trim();
    const channel = String(record.channel ?? '').trim();
    if (innerScope && INNER_SCOPE_CLASS[innerScope]) {
      rec = { classId: INNER_SCOPE_CLASS[innerScope], sessionKey: '', channel: '', ownerSurface: '' };
    } else if (channel === 'mobile' || record.mobileRoom === true) {
      const k = parseMemoryKey(record.key ?? record.scope);
      const roomId = k.roomId || (k.family === 'qq-group' ? k.id : '');
      rec = { classId: 'inner.mobile-room', sessionKey: roomId ? `mobile:group:${roomId}` : '', channel: 'mobile', ownerSurface: '' };
    } else {
      const keyed = String(record.key ?? record.scope ?? '').trim();
      rec = classifyStoredScope(keyed, { mobileRoomIds: options.mobileRoomIds, writer: options.writer ?? record.subsystem });
      if (rec && channel && !rec.channel) rec.channel = channel;
    }
  } else {
    rec = classifyStoredScope(record, { mobileRoomIds: options.mobileRoomIds, writer: options.writer });
  }
  if (!rec) return false;
  const mode = ['default', 'on-demand', 'approved-once'].includes(String(options.mode ?? '')) ? String(options.mode) : 'default';
  const current = parseMemoryKey(options.currentKey ?? '');
  return canRead(r.id, rec.classId, {
    mode,
    approved: options.approved === true,
    sessionKey: current.canonical || '',
    recordSessionKey: rec.sessionKey || '',
    channel: r.channel,
    ownerSurface: rec.ownerSurface || '',
  });
}
