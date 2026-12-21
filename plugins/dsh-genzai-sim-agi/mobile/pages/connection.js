/**
 * @file mobile/pages/connection.js
 * @role P65-R15 「我的 → 连接方式」：显示当前怎么连（在家 / 出门 Tailscale / 没连上）、
 *       电脑的 tailnet 地址、一键检测五项（网关 / 会话加密 / 连接方式 / 本机是否记住 / 最近错误），
 *       哪项红就给一句人话 + 3 步排查；未开出门连接时给「怎么开」的傻瓜步骤。
 * @exports CONNECTION_ROW_KEYS, connectionModeText, errorTextOf, connectionRowsOf,
 *          connectionFixesOf, createConnectionPage
 * @deps ../ui.js（el/clear/toast/copyText）, ../components.js（emptyState）
 * @note 只读展示 + 一个「重新检测」（重发既有 status，不新增动作）；用户内容只用 textContent；
 *       不读取/传输任何密钥；地址只显示电脑给的 tailnet 地址（不是公网 IP）。
 */
import { clear, copyText, el, toast } from '../ui.js';
import { emptyState } from '../components.js';

/** 一键检测五项（顺序就是页面顺序）。 */
export const CONNECTION_ROW_KEYS = Object.freeze(['gateway', 'crypto', 'transport', 'remember', 'error']);

/** 错误码 → 人话（只认常见几种；其余原样显示码，不丢信息）。 */
export function errorTextOf(code) {
  const key = String(code || '').trim();
  if (!key) return '';
  const known = {
    MOBILE_OFFLINE_READONLY: '电脑没开，现在只能看',
    MOBILE_MAIN_OFF: 'ta 的主循环关着',
    MOBILE_MAIN_STARTING: 'ta 还在启动',
    MOBILE_SESSION_EXPIRED: '会话过期，正在重连',
    MOBILE_DEVICE_REVOKED: '这台手机被撤掉了',
    MOBILE_CLOCK_SKEW: '手机时间和电脑差太多',
    MOBILE_FINGERPRINT: '电脑身份对不上（可能不是同一台）',
    MOBILE_BAD_SERVER_SIG: '电脑身份签名不对',
    MOBILE_NOT_PRIVATE_PEER: '这个地址不在允许范围（出门连接没开？）',
    MOBILE_SEND: '消息没发出去',
  };
  return known[key] || `错误码 ${key}`;
}

/** 连接方式人话：真出门看的是「这台手机是不是用 tailnet 地址打开的」。 */
export function connectionModeText(view = {}) {
  if (view.onTailnet === true) return '出门（Tailscale）';
  if (String(view.connection || '') === 'online') return '在家（局域网）';
  if (String(view.connectionMode || '') === 'off') return '未开';
  return '还没连上';
}

/**
 * 五项检测的纯逻辑：输入视图，输出 `{key,label,value,tone,note}`。
 * tone: 'ok' | 'warn' | ''（中性）。
 */
export function connectionRowsOf(view = {}) {
  const connection = String(view.connection || '');
  const online = connection === 'online';
  const connecting = connection === 'connecting' || connection === 'boot';
  const unverified = connection === 'unverified';
  const encrypted = view.sessionEncrypted === true;
  const hasDevice = view.hasDevice === true;
  const lastCode = String(view.lastCode || '').trim();
  const tailnetUrl = String(view.tailnetUrl || '').trim();
  const remoteEnabled = String(view.connectionMode || '') === 'remote';
  return [
    {
      key: 'gateway',
      label: '网关在线',
      value: online ? '已连上电脑' : connecting ? '正在连…' : unverified ? '电脑身份待确认' : '没连上',
      tone: online ? 'ok' : connecting ? '' : 'warn',
    },
    {
      key: 'crypto',
      label: '会话加密',
      value: online
        ? (encrypted ? '已加密（端到端）' : '还没握手完成')
        : '连上电脑后校验',
      note: online && encrypted ? 'XChaCha20-Poly1305；每次握手换新钥匙。' : '',
      tone: online ? (encrypted ? 'ok' : 'warn') : '',
    },
    {
      key: 'transport',
      label: '连接方式',
      value: connectionModeText(view),
      note: tailnetUrl
        ? ''
        : remoteEnabled ? '电脑允许出门，但还没拿到 tailnet 地址' : '',
      tone: online ? 'ok' : '',
    },
    {
      key: 'remember',
      label: '本机记住本次会话',
      value: hasDevice ? '记住了（不用重新配对）' : '没记住；要在这台手机上重新配对',
      tone: hasDevice ? 'ok' : 'warn',
    },
    {
      key: 'error',
      label: '最近错误',
      value: lastCode ? errorTextOf(lastCode) : '没有',
      tone: lastCode ? 'warn' : 'ok',
    },
  ];
}

/**
 * 哪项红 → 3 步排查。全绿返回空数组；一次只针对第一项红的给步骤（页面会列出所有红项）。
 */
export function connectionFixesOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const warn = list.find((row) => row?.tone === 'warn');
  if (!warn) return [];
  const steps = {
    gateway: [
      '先在电脑上把「手机端 → 房间总开关」打开，点「测试连接」看能不能通。',
      '在家：手机和电脑连同一个 Wi-Fi，壳会自动优先局域网；出门：在壳设置填「出门地址」（Tailscale/隧道/服务器）。',
      '回到这页点「重新检测」；还不行就在「我的 → 关于」复制诊断发给主人。',
    ],
    crypto: [
      '在电脑端确认房间已打开、手机设备还在「我的设备」里（没被撤销）。',
      '把 App 杀掉重开一次，让它重新握手（会话钥匙过期也会这样）。',
      '电脑端「安全检查 → 最近事件」里应有一条「手机连上」；没有就让主人重启 DSH。',
    ],
    transport: [
      '在家不需要 Tailscale：手机和电脑同一 Wi-Fi，壳自动走局域网（600ms 探测）。',
      '出门要自动切换：在壳设置填「出门地址」（Tailscale、frp/VPS 或隧道），再打开电脑端「出门连接」。',
      'Tailscale 才需要勾「只放行 Tailscale 地址段」；frp/隧道在电脑本机落地，不受这条限制。',
    ],
    remember: [
      '在电脑端「我的设备 → 生成配对码」，手机扫码后比对 6 位确认码。',
      '配对码 5 分钟内有效；过期就重新生成。',
      '配对后不要清这个站点的数据（清了设备钥匙就没了，要重新配对）。',
    ],
    error: [
      '把上面的错误和「我的 → 关于 → 复制诊断」一起发给主人。',
      '电脑端「系统 → 安全与隐私」看最近事件；出门问题再看「手机端」的审计尾部。',
      '电脑端刚更新过的话，重启一次 DSH（后端改动要重启才生效）。',
    ],
  };
  return steps[warn.key] || steps.error;
}

function rowNode(row) {
  const node = el('div', { className: 'conn-row' });
  node.append(el('span', { className: 'conn-label', text: row.label }));
  const main = el('span', { className: 'conn-value', text: row.value });
  node.append(main);
  node.append(el('span', {
    className: `conn-badge ${row.tone === 'ok' ? 'is-ok' : row.tone === 'warn' ? 'is-warn' : ''}`.trim(),
    text: row.tone === 'ok' ? '正常' : row.tone === 'warn' ? '要看看' : '—',
  }));
  if (row.note) node.append(el('span', { className: 'conn-note', text: row.note }));
  return node;
}

/**
 * @param {{root:HTMLElement, getView:Function, onCheck?:Function}} options
 *   onCheck() → Promise<view>：重发一次既有 status（只读），返回最新视图。
 */
export function createConnectionPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createConnectionPage 需要 root');
  const getView = typeof options.getView === 'function' ? options.getView : () => ({});
  const onCheck = typeof options.onCheck === 'function' ? options.onCheck : null;
  let checking = false;

  function howToSteps(view) {
    if (view.onTailnet === true) {
      return [
        '你现在走的是出门地址（Tailscale 线路，电脑和手机之间还有一层 WireGuard）；中继会慢，能用但不快。',
        '在家想快就切回局域网：手机连同一个 Wi-Fi，壳会自动优先局域网，不需要 Tailscale。',
        '关掉电脑端的「出门连接」会立刻回到只允许局域网，公网地址始终拒绝。',
      ];
    }
    return [
      '在家不需要 Tailscale：手机和电脑连同一个 Wi-Fi，壳会自动优先局域网（600ms 探测）。',
      '出门要用：在壳设置填「出门地址」（Tailscale、frp/VPS 或隧道），电脑端打开「出门连接」；换网时壳自动切换。',
      '新用户只填局域网地址、配对一次即可；出门地址可以以后再填。',
    ];
  }

  function render(view) {
    const data = view || getView() || {};
    clear(root);
    const card = el('section', { className: 'card detail-card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '一键检测' }));
    const actions = el('div', { className: 'card-actions' });
    const checkBtn = el('button', {
      className: 'btn btn-small btn-primary',
      text: checking ? '检测中…' : '重新检测',
      attrs: { type: 'button', id: 'conn-check', disabled: checking ? true : null },
    });
    checkBtn.addEventListener('click', async () => {
      if (checking) return;
      checking = true;
      try {
        const fresh = onCheck ? await onCheck() : getView();
        render(fresh || getView());
        if (typeof toast === 'function') toast('检测完成', 'ok');
      } catch {
        checking = false;
        render(getView());
        if (typeof toast === 'function') toast('检测没做成，看下面的结果', 'error');
      } finally {
        checking = false;
      }
    });
    actions.append(checkBtn);
    head.append(actions);
    card.append(head);

    const rows = connectionRowsOf(data);
    const fixes = connectionFixesOf(rows);
    card.append(el('p', {
      className: `conn-summary ${fixes.length ? 'is-warn' : 'is-ok'}`,
      text: fixes.length ? '有一项要看看，按下面 3 步排查；其它项正常。' : '五项都正常：可以照常聊天。',
    }));
    const list = el('div', { className: 'conn-rows' });
    for (const row of rows) list.append(rowNode(row));
    card.append(list);
    if (fixes.length) {
      const box = el('div', { className: 'conn-fixes' });
      box.append(el('div', { className: 'conn-fixes-title', text: '3 步排查' }));
      fixes.forEach((step, index) => box.append(el('div', { className: 'conn-fix', text: `${index + 1}. ${step}` })));
      card.append(box);
    }
    const address = String(data.tailnetUrl || '').trim();
    const addressRow = el('div', { className: 'conn-address' });
    addressRow.append(el('span', { className: 'conn-address-label', text: '电脑的 tailnet 地址' }));
    addressRow.append(el('span', { className: 'conn-address-value', text: address || '电脑还没给（出门地址没配 / 没登录 Tailscale / 出门连接没开）' }));
    if (address) {
      const copyBtn = el('button', {
        className: 'btn btn-small btn-ghost', text: '复制', attrs: { type: 'button', id: 'conn-copy' },
      });
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(address);
        if (typeof toast === 'function') toast(ok ? '地址已复制' : '复制不可用，可长按地址复制', ok ? 'ok' : 'error');
      });
      addressRow.append(copyBtn);
    }
    card.append(addressRow);
    card.append(el('p', {
      className: 'card-note',
      text: '只显示电脑自己的 Tailscale 地址（100.64.0.0/10 或 fd7a:…；Tailscale 模式才用）；公网地址不会被接受，也不会显示在这里。',
    }));
    root.append(card);

    const howCard = el('section', { className: 'card detail-card' });
    const howHead = el('div', { className: 'card-head' });
    howHead.append(el('h3', { text: view && view.onTailnet === true ? '你现在怎么连的' : '出门连接怎么开' }));
    howCard.append(howHead);
    const steps = el('div', { className: 'conn-steps' });
    for (const line of howToSteps(data)) steps.append(el('p', { className: 'conn-step', text: line }));
    howCard.append(steps);
    howCard.append(el('p', {
      className: 'card-note',
      text: '在家不需要 Tailscale；出门地址可选（Tailscale/frp/VPS/隧道）。GENZAI 不打包、不自动安装、不自动登录 Tailscale；检测只读，不会改电脑网络。',
    }));
    root.append(howCard);

    if (!data.hasDevice) {
      root.append(emptyState({
        title: '这台手机还没配对',
        note: '配对后才能加密连接；去「我的 → 关于」看设备信息，或让主人重新生成配对码。',
      }));
    }
  }

  return { render };
}
