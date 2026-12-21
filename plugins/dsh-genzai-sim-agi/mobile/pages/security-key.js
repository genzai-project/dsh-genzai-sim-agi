/**
 * @file mobile/pages/security-key.js
 * @role P65-R16 「密钥窗口（未接通）」：只有入口 + 说明，不读取、不传输、不显示任何真实密钥。
 *       讲清三件事：为什么不能让角色看见、以后接通怎么做（一次性/看完即焚/只对主人设备/审计/不进提示词与日志）、
 *       以及现在的状态只有「未接通」。
 * @exports createSecurityKeyPage
 * @deps ../ui.js（el/clear）
 * @note 本页不发请求、不读本机存储、不碰钥匙；任何「密钥状态」都不显示（页面里只有「未接通」）。
 */
import { clear, el } from '../ui.js';

const WHY_LINES = [
  'ta 可以读电脑上的文件、调用工具。任何落盘、写进日志、或进到提示词里的密钥，都可能被 ta 在下一次读文件/调工具时看到。',
  '所以工作子系统的密钥不能放在 ta 的工作区，也不能经过 ta 的对话上下文；手机这一页现在也不碰任何密钥。',
];

const LATER_LINES = [
  ['一次性显示', '只在主人点开时显示一次，看完就关；不自动弹、不后台刷新。'],
  ['看完即焚', '不在手机或电脑留副本，不进聊天记录、不进截图、不进缓存。'],
  ['只对主人的设备', '只有已配对的这台手机能请求；被撤销的设备立刻失效。'],
  ['留审计', '只记「谁在什么时候打开过」，不记密钥内容。'],
  ['不进提示词、不进日志', '密钥不写进任何提示词段，也不写日志文件。'],
];

const NOW_LINES = [
  '本轮不读取、不传输、不显示任何真实密钥。',
  '这一页没有按钮能取到密钥；以后接通了也要主人在电脑上显式确认。',
];

export function createSecurityKeyPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createSecurityKeyPage 需要 root');

  function render() {
    clear(root);
    const card = el('section', { className: 'card detail-card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '密钥窗口（未接通）' }));
    card.append(head);

    const status = el('div', { className: 'key-status' });
    status.append(el('span', { className: 'key-status-dot', text: '未接通' }));
    status.append(el('span', {
      className: 'key-status-text',
      text: '这一页现在只是入口：不读取、不传输、不显示任何密钥。',
    }));
    card.append(status);

    card.append(el('div', { className: 'key-block-title', text: '为什么不能让 ta 看见' }));
    for (const line of WHY_LINES) card.append(el('p', { className: 'key-line', text: line }));

    card.append(el('div', { className: 'key-block-title', text: '以后接通会怎么做' }));
    const list = el('div', { className: 'key-list' });
    for (const [title, note] of LATER_LINES) {
      const row = el('div', { className: 'key-row' });
      row.append(el('span', { className: 'key-row-title', text: title }));
      row.append(el('span', { className: 'key-row-note', text: note }));
      list.append(row);
    }
    card.append(list);

    card.append(el('div', { className: 'key-block-title', text: '现在做什么' }));
    for (const line of NOW_LINES) card.append(el('p', { className: 'key-line', text: line }));

    card.append(el('p', {
      className: 'card-note',
      text: '这一页不含密钥、不读密钥、也不判断「配没配」；只说明以后怎么做，等主人确认方案后再单独接通。',
    }));
    root.append(card);
  }

  return { render };
}
