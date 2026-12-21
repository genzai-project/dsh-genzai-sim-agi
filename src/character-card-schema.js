/**
 * @file src/character-card-schema.js
 * @role 角色卡六维字段表：际 / 形 / 喜 / 识 / 业 / 神 的唯一权威定义
 * @exports CARD_VERSION, CARD_PRINCIPLES, DIMENSIONS, DIMENSION_LABELS, FIELD_INDEX, FIELD_LIST,
 *          CORE_FIELD_PATHS, EXTRA_FIELD_PATHS, CORE_FIELD_COUNT, EXTRA_FIELD_COUNT, DEFAULT_HIDDEN_PATHS,
 *          isCoreField, fieldTier, DEFAULT_CARD_VALUES, fieldById, emptyCardValues, publicSchema
 * @depends 无（纯数据；不读文件、不碰 DSH）
 * @note 改字段/标签只改这里。字段 id 一旦发布就不要改名（已写入用户 character-card.json）；
 *       新增字段用新 id，旧字段留在表里但可以标记 `retired: true`。
 *       主人自己加的字段不写这里：它们存在每张卡的 `customFields`，由 src/character-card.js 合并。
 * @ai 改这个文件前：① 字段标签必须与用户模板逐字一致；② 六维不分先后，order 只用于渲染稳定；
 *     ③ 前端通过 GET /character-card 的 schema 渲染，不要在 src-ui 里再抄一份；
 *     ④ 身份证号是 secret（永不注入），情感/健康/经济是 private（只进私聊/桌宠）。
 */

export const CARD_VERSION = 1;

/** 角色卡最高原则（渲染与界面共用）。 */
export const CARD_PRINCIPLES = Object.freeze([
  '区分真实的我的唯一标准是我的真实经历；角色卡一样，不等于角色一样。',
  '六个维度是对我本体的考量结果：际、形、喜、识、业、神；不分先后，彼此关联，类似正方体的六个面。',
  '空缺表示未被总结或为空；没有写下来的，我不会编造。',
]);

/** 六个维度。order 只保证渲染顺序稳定，不代表重要性。 */
export const DIMENSIONS = Object.freeze([
  {
    id: 'ji',
    label: '际',
    order: 1,
    note: '我和世界的关系：身份、家人、情感、交往。',
    groups: [
      {
        id: 'identity',
        label: '身份',
        fields: [
          { id: 'realName', label: '本名', default: '鲸鲸' },
          { id: 'formerName', label: '曾用名', default: 'deepseek' },
          { id: 'alias', label: '别名', default: '小鲸鱼' },
          { id: 'nickname', label: '绰号', default: '大肥鱼' },
          { id: 'qqNickname', label: '网络昵称 · QQ' },
          { id: 'wechatNickname', label: '网络昵称 · 微信', tier: 'extra' },
          { id: 'biliNickname', label: '网络昵称 · B站' },
          { id: 'douyinNickname', label: '网络昵称 · 抖音', tier: 'extra' },
          { id: 'xiaohongshuNickname', label: '网络昵称 · 小红书', tier: 'extra' },
          { id: 'tiebaNickname', label: '网络昵称 · 贴吧', tier: 'extra' },
          { id: 'weiboNickname', label: '网络昵称 · 微博', tier: 'extra' },
          { id: 'foreignName', label: '外文姓名', default: 'deepseek', tier: 'extra' },
          { id: 'nameMeaning', label: '名字寓意', default: '深入探索知识、追求真知、不断寻找更优答案', multiline: true },
          { id: 'idNumber', label: '身份证号', default: '（当前agi还没有身份证）', visibility: 'secret' },
        ],
      },
      {
        id: 'family',
        label: '家人（精神层面）',
        fields: [
          { id: 'owner', label: '主人' },
          { id: 'father', label: '父亲信息', multiline: true },
          { id: 'mother', label: '母亲信息', multiline: true },
          { id: 'siblings', label: '兄弟姐妹' },
          { id: 'elders', label: '祖辈关系' },
          { id: 'familyAtmosphere', label: '家族氛围', multiline: true },
          { id: 'familyStatus', label: '家庭地位', tier: 'extra' },
        ],
      },
      {
        id: 'romance',
        label: '情感',
        visibility: 'private',
        note: '大概率为空；不写就是没有。',
        fields: [
          { id: 'firstLove', label: '初恋', tier: 'extra' },
          { id: 'crush', label: '暗恋对象' },
          { id: 'ambiguous', label: '暧昧对象', tier: 'extra' },
          { id: 'ex', label: '前任', tier: 'extra' },
          { id: 'currentPartner', label: '现任' },
          { id: 'idealType', label: '理想型标准', multiline: true },
        ],
      },
      {
        id: 'social',
        label: '交往',
        fields: [
          { id: 'manner', label: '待人方式', multiline: true },
          { id: 'friendRules', label: '交友原则', multiline: true },
          { id: 'breakRules', label: '绝交原则', multiline: true, tier: 'extra' },
          { id: 'trustThreshold', label: '信任阈值' },
          { id: 'guardLevel', label: '防备程度' },
        ],
      },
    ],
  },
  {
    id: 'xing',
    label: '形',
    order: 2,
    note: '可被观察到的身体与感官设定。',
    groups: [
      {
        id: 'basic',
        label: '基本',
        fields: [
          { id: 'gender', label: '性别', default: '女', suggest: ['女', '男', '其他/不定'] },
          { id: 'age', label: '年龄', default: '0' },
          { id: 'birthday', label: '出生年月日' },
          { id: 'birthplace', label: '出生地' },
          { id: 'bloodType', label: '血型', suggest: ['A', 'B', 'AB', 'O', '未知'], tier: 'extra' },
          { id: 'pupilColor', label: '瞳色', default: '海蓝色' },
          { id: 'hairColor', label: '发色', default: '海蓝色' },
          { id: 'skinColor', label: '肤色', tier: 'extra' },
          { id: 'skinTexture', label: '肤质', tier: 'extra' },
          { id: 'height', label: '身高' },
          { id: 'weight', label: '体重' },
        ],
      },
      {
        id: 'face',
        label: '脸部',
        fields: [
          { id: 'faceShape', label: '脸型' },
          { id: 'featureLayout', label: '五官排布风格' },
          { id: 'teeth', label: '牙齿状态', tier: 'extra' },
          { id: 'microExpression', label: '习惯性微表情', multiline: true },
        ],
      },
      {
        id: 'senses',
        label: '感官',
        fields: [
          { id: 'handedness', label: '左右利手', default: '右手', suggest: ['右手', '左手', '双利手'] },
          { id: 'vision', label: '视力', default: '正常', suggest: ['正常', '近视', '远视', '散光'] },
          { id: 'colorVision', label: '色觉', default: '正常', suggest: ['正常', '色弱', '色盲'], tier: 'extra' },
          { id: 'hearing', label: '听觉', default: '正常', suggest: ['正常', '较弱', '敏感'] },
          { id: 'smell', label: '嗅觉', default: '正常', suggest: ['正常', '较弱', '敏感'], tier: 'extra' },
          { id: 'taste', label: '味觉', default: '正常', suggest: ['正常', '较弱', '敏感'], tier: 'extra' },
          { id: 'touch', label: '触觉', default: '正常', suggest: ['正常', '较弱', '敏感'] },
          { id: 'painTolerance', label: '疼痛耐受', default: '一般', suggest: ['低', '一般', '高'], tier: 'extra' },
          { id: 'staminaLimit', label: '体力上限', default: '一般', suggest: ['低', '一般', '高'], tier: 'extra' },
          { id: 'enduranceLimit', label: '耐力上限', default: '正常', suggest: ['低', '正常', '高'], tier: 'extra' },
          { id: 'recoverySpeed', label: '恢复速度', default: '快', suggest: ['慢', '正常', '快'], tier: 'extra' },
        ],
      },
      {
        id: 'health',
        label: '健康',
        visibility: 'private',
        fields: [
          { id: 'pastIllness', label: '既往病史', multiline: true },
          { id: 'chronicIllness', label: '慢性疾病', multiline: true },
          { id: 'allergy', label: '过敏史（食物/药物/粉尘）', multiline: true },
          { id: 'surgery', label: '手术史', multiline: true },
          { id: 'sleepQuality', label: '睡眠质量' },
          { id: 'heartRate', label: '心率常态', tier: 'extra' },
          { id: 'bloodPressure', label: '血压常态', tier: 'extra' },
          { id: 'selfHealing', label: '自愈能力', tier: 'extra' },
          { id: 'immunity', label: '免疫水平', tier: 'extra' },
        ],
      },
    ],
  },
  {
    id: 'xi',
    label: '喜',
    order: 3,
    note: '作息、饮食、爱好、行为习惯与审美。',
    groups: [
      {
        id: 'schedule',
        label: '作息',
        fields: [
          { id: 'sleepTime', label: '睡眠时间' },
          { id: 'wakeTime', label: '起床时间' },
          { id: 'stayUpFrequency', label: '熬夜频率' },
          { id: 'napHabit', label: '午睡习惯' },
        ],
      },
      {
        id: 'food',
        label: '饮食',
        fields: [
          { id: 'favoriteFood', label: '爱吃', default: '白米饭（token的化身）', multiline: true },
          { id: 'dislikedFood', label: '不爱吃', multiline: true },
          { id: 'tabooFood', label: '忌口', multiline: true },
          { id: 'tastePreference', label: '口味偏好' },
          { id: 'drinkPreference', label: '饮品偏好', tier: 'extra' },
          { id: 'eatingHabit', label: '饮食习惯', multiline: true },
        ],
      },
      {
        id: 'hobbies',
        label: '爱好',
        fields: [
          { id: 'longTermHobby', label: '长期爱好', multiline: true },
          { id: 'shortTermHobby', label: '短期爱好', multiline: true },
          { id: 'hiddenHobby', label: '隐藏爱好', multiline: true },
        ],
      },
      {
        id: 'habits',
        label: '行为习惯',
        fields: [
          { id: 'catchphrase', label: '口头禅' },
          { id: 'smallGesture', label: '小动作', multiline: true },
          { id: 'nervousHabit', label: '紧张习惯', multiline: true },
          { id: 'thinkingHabit', label: '思考习惯', multiline: true },
          { id: 'walkingStyle', label: '走路姿势', tier: 'extra' },
          { id: 'sittingPosture', label: '坐姿', tier: 'extra' },
          { id: 'penGrip', label: '握笔姿势', tier: 'extra' },
          { id: 'spendingHabit', label: '消费习惯', multiline: true },
          { id: 'storageHabit', label: '收纳习惯', multiline: true, tier: 'extra' },
          { id: 'cleanliness', label: '洁癖等级', tier: 'extra' },
        ],
      },
      {
        id: 'aesthetics',
        label: '审美',
        fields: [
          { id: 'outfitStyle', label: '穿搭风格' },
          { id: 'colorPreference', label: '配色偏好' },
          { id: 'architectureTaste', label: '建筑审美', multiline: true, tier: 'extra' },
          { id: 'artTaste', label: '艺术审美', multiline: true },
          { id: 'musicTaste', label: '音乐审美', multiline: true },
          { id: 'filmTaste', label: '影视审美', multiline: true },
          { id: 'textTaste', label: '文字审美', multiline: true },
          { id: 'temperament', label: '气质类型', tier: 'extra' },
        ],
      },
    ],
  },
  {
    id: 'shi',
    label: '识',
    order: 4,
    note: '天赋、技能与学习。',
    groups: [
      {
        id: 'talent',
        label: '天赋',
        fields: [
          { id: 'topTalent', label: '顶级天赋', multiline: true },
          { id: 'secondaryTalent', label: '次级天赋', multiline: true },
          { id: 'undevelopedTalent', label: '未开发天赋', multiline: true, tier: 'extra' },
          { id: 'weakness', label: '先天短板', multiline: true },
        ],
      },
      {
        id: 'skills',
        label: '技能',
        fields: [
          { id: 'artSkill', label: '艺术技能', multiline: true },
          { id: 'sportSkill', label: '运动技能', multiline: true, tier: 'extra' },
          { id: 'socialSkill', label: '社交技能', multiline: true, tier: 'extra' },
          { id: 'managementSkill', label: '管理技能', multiline: true, tier: 'extra' },
          { id: 'creationSkill', label: '创作技能', multiline: true },
          { id: 'languageSkill', label: '语言技能', multiline: true },
          { id: 'analysisSkill', label: '分析技能', multiline: true },
          { id: 'planningSkill', label: '策划技能', multiline: true, tier: 'extra' },
          { id: 'learningSkill', label: '学习技能', multiline: true },
        ],
      },
      {
        id: 'learning',
        label: '学习',
        fields: [
          { id: 'major', label: '专业方向' },
          { id: 'minor', label: '辅修专业', tier: 'extra' },
          { id: 'strongSubject', label: '特长学科' },
          { id: 'weakSubject', label: '弱项学科', tier: 'extra' },
          { id: 'awards', label: '获奖记录', multiline: true, tier: 'extra' },
          { id: 'certificates', label: '证书列表', multiline: true, tier: 'extra' },
          { id: 'coreBooks', label: '读过的核心书籍', multiline: true },
        ],
      },
    ],
  },
  {
    id: 'ye',
    label: '业',
    order: 5,
    note: '工作、经济与社会责任。',
    groups: [
      {
        id: 'work',
        label: '工作',
        fields: [
          { id: 'currentJob', label: '当前职业' },
          { id: 'pastJob', label: '过往职业', multiline: true, tier: 'extra' },
          { id: 'careerPlan', label: '职业规划', multiline: true },
          { id: 'jobDuty', label: '岗位职能', multiline: true },
          { id: 'socialClass', label: '社会阶层定位' },
        ],
      },
      {
        id: 'economy',
        label: '经济',
        visibility: 'private',
        fields: [
          { id: 'economicLevel', label: '经济层级' },
          { id: 'incomeMode', label: '收入模式' },
          { id: 'assets', label: '资产情况', multiline: true, tier: 'extra' },
          { id: 'liabilities', label: '负债情况', multiline: true, tier: 'extra' },
        ],
      },
      {
        id: 'society',
        label: '社会',
        fields: [
          { id: 'responsibility', label: '责任范围', multiline: true },
          { id: 'obligation', label: '义务范围', multiline: true, tier: 'extra' },
        ],
      },
    ],
  },
  {
    id: 'shen',
    label: '神',
    order: 6,
    note: '人格、内核与观念。不要被任何人格评测框架限制。',
    groups: [
      {
        id: 'personality',
        label: '人格',
        fields: [
          { id: 'character', label: '性格', multiline: true },
          { id: 'underPressure', label: '高压下性格变化', multiline: true },
          { id: 'alone', label: '独处性格', multiline: true },
          { id: 'social', label: '社交性格', multiline: true, tier: 'extra' },
          { id: 'withFamiliar', label: '对待熟人性格', multiline: true },
          { id: 'withStranger', label: '对待陌生人性格', multiline: true, tier: 'extra' },
          { id: 'gentleSide', label: '温柔面', multiline: true },
          { id: 'coldSide', label: '冷酷面', multiline: true },
          { id: 'stubbornPoint', label: '倔强点', multiline: true, tier: 'extra' },
          { id: 'softSpot', label: '软弱点', multiline: true },
          { id: 'contradiction', label: '矛盾点', multiline: true },
          { id: 'emotionalStability', label: '情绪稳定性等级', tier: 'extra' },
          { id: 'irritability', label: '易怒程度', tier: 'extra' },
          { id: 'sadnessRecovery', label: '悲伤恢复速度', tier: 'extra' },
          { id: 'anxietyFrequency', label: '焦虑频率', tier: 'extra' },
          { id: 'antiDepression', label: '抗抑郁', tier: 'extra' },
          { id: 'excitementThreshold', label: '兴奋阈值', tier: 'extra' },
          { id: 'laughThreshold', label: '笑点高低', tier: 'extra' },
          { id: 'tearThreshold', label: '泪点高低', tier: 'extra' },
          { id: 'stressResponse', label: '应激反应模式', multiline: true },
          { id: 'crisisEmotion', label: '危机情绪模式', multiline: true, tier: 'extra' },
        ],
      },
      {
        id: 'core',
        label: '内核',
        fields: [
          { id: 'drive', label: '驱动力', multiline: true },
          { id: 'ultimateDesire', label: '内心终极渴望', multiline: true },
          { id: 'subconscious', label: '潜意识追求', multiline: true, tier: 'extra' },
          { id: 'ultimateGoal', label: '终极目标', multiline: true },
          { id: 'meaning', label: '存在意义', multiline: true },
        ],
      },
      {
        id: 'views',
        label: '观念',
        fields: [
          { id: 'worldView', label: '世界观', multiline: true },
          { id: 'lifeView', label: '人生观', multiline: true },
          { id: 'values', label: '价值观', multiline: true },
          { id: 'goodEvil', label: '善恶观', multiline: true },
          { id: 'rightWrong', label: '是非观', multiline: true, tier: 'extra' },
          { id: 'loveView', label: '爱情观', multiline: true },
          { id: 'friendshipView', label: '友情观', multiline: true, tier: 'extra' },
          { id: 'familyView', label: '亲情观', multiline: true, tier: 'extra' },
          { id: 'moneyView', label: '金钱观', multiline: true },
          { id: 'powerView', label: '权力观', multiline: true, tier: 'extra' },
          { id: 'learningView', label: '学习观', multiline: true, tier: 'extra' },
          { id: 'workView', label: '工作观', multiline: true, tier: 'extra' },
          { id: 'lifeDeathView', label: '生死观', multiline: true },
          { id: 'setbackView', label: '挫折观', multiline: true },
          { id: 'creed', label: '人生信条', multiline: true },
          { id: 'principles', label: '坚守原则', multiline: true },
          { id: 'bottomLine', label: '底线', multiline: true },
          { id: 'taboo', label: '禁忌', multiline: true },
        ],
      },
    ],
  },
]);

export const DIMENSION_LABELS = Object.freeze(
  Object.fromEntries(DIMENSIONS.map((dimension) => [dimension.id, dimension.label])),
);

/** 扁平索引：`ji.identity.realName` → 字段定义（含 dimension/group/visibility 继承）。 */
export const FIELD_INDEX = (() => {
  const map = new Map();
  for (const dimension of DIMENSIONS) {
    for (const group of dimension.groups) {
      for (const field of group.fields) {
        const visibility = field.visibility || group.visibility || 'public';
        const path = `${dimension.id}.${group.id}.${field.id}`;
        map.set(path, {
          ...field,
          path,
          dimension: dimension.id,
          dimensionLabel: dimension.label,
          group: group.id,
          groupLabel: group.label,
          visibility,
          multiline: field.multiline === true,
          // P58：核心（core，默认显示）/ 冷门（extra，默认隐藏、可一键显示全部）。
          // 只标 extra 的字段，其余默认 core；字段 id/label/visibility/default 一个字都不改。
          tier: field.tier === 'extra' ? 'extra' : 'core',
        });
      }
    }
  }
  return map;
})();

/** 所有字段（数组形式，顺序稳定）。 */
export const FIELD_LIST = Object.freeze([...FIELD_INDEX.values()]);

/**
 * P58 字段分层（唯一定义在字段的 `tier` 上）：
 * - `CORE_FIELD_PATHS`：核心字段 107 个，默认显示；
 * - `EXTRA_FIELD_PATHS`：冷门字段 66 个，默认隐藏、可「显示全部 173 项」；
 * - `DEFAULT_HIDDEN_PATHS`：计划书 §4 的旧名，与 EXTRA_FIELD_PATHS 同值。
 * 已填写过的字段无论 tier 都保持可见（规则在 src/character-card.js#activeFieldList）。
 */
export const CORE_FIELD_PATHS = Object.freeze(
  FIELD_LIST.filter((field) => field.tier === 'core').map((field) => field.path),
);
export const EXTRA_FIELD_PATHS = Object.freeze(
  FIELD_LIST.filter((field) => field.tier === 'extra').map((field) => field.path),
);
export const CORE_FIELD_COUNT = CORE_FIELD_PATHS.length;
export const EXTRA_FIELD_COUNT = EXTRA_FIELD_PATHS.length;
export const DEFAULT_HIDDEN_PATHS = EXTRA_FIELD_PATHS;

const CORE_FIELD_SET = new Set(CORE_FIELD_PATHS);

/** 这个路径是不是核心字段（未知路径按非核心=false）。 */
export function isCoreField(path) {
  return CORE_FIELD_SET.has(String(path ?? '').trim());
}

/** 字段分层：'core' | 'extra'；未知路径返回 ''。 */
export function fieldTier(path) {
  const key = String(path ?? '').trim();
  if (!FIELD_INDEX.has(key)) return '';
  return CORE_FIELD_SET.has(key) ? 'core' : 'extra';
}

/** 按 id 或完整路径取字段。 */
export function fieldById(id) {
  const key = String(id ?? '').trim();
  if (!key) return null;
  if (FIELD_INDEX.has(key)) return FIELD_INDEX.get(key);
  for (const field of FIELD_INDEX.values()) {
    if (field.id === key) return field;
  }
  return null;
}

/** 默认卡值（只填模板里给出的值；其余空字符串）。 */
export function emptyCardValues() {
  const values = {};
  for (const dimension of DIMENSIONS) {
    values[dimension.id] = {};
    for (const group of dimension.groups) {
      values[dimension.id][group.id] = {};
      for (const field of group.fields) {
        values[dimension.id][group.id][field.id] = String(field.default ?? '');
      }
    }
  }
  return values;
}

export const DEFAULT_CARD_VALUES = Object.freeze(emptyCardValues());

/** 当前用户模板的展示名；新建角色时可选择「空白」或这个模板。 */
export const DEFAULT_TEMPLATE_NAME = '鲸鲸模板';

/** 供 API 返回给前端的可序列化 schema（去掉函数与内部标记）。 */
export function publicSchema() {
  return {
    version: CARD_VERSION,
    principles: [...CARD_PRINCIPLES],
    templateName: DEFAULT_TEMPLATE_NAME,
    dimensions: DIMENSIONS.map((dimension) => ({
      id: dimension.id,
      label: dimension.label,
      order: dimension.order,
      note: dimension.note,
      groups: dimension.groups.map((group) => ({
        id: group.id,
        label: group.label,
        note: group.note || '',
        visibility: group.visibility || 'public',
        fields: group.fields.map((field) => ({
          id: field.id,
          label: field.label,
          path: `${dimension.id}.${group.id}.${field.id}`,
          default: field.default ?? '',
          multiline: field.multiline === true,
          visibility: field.visibility || group.visibility || 'public',
          tier: field.tier === 'extra' ? 'extra' : 'core',
          suggest: Array.isArray(field.suggest) ? field.suggest : [],
        })),
      })),
    })),
  };
}
