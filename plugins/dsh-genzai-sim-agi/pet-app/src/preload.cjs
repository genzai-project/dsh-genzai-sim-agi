/**
 * 桌宠 renderer 的最小 IPC 面（contextIsolation + sandbox，不暴露 Electron/Node）。
 * token 只在主进程；这里只能"报告命中/拖动/动作"和"拿配置"。
 */
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => { try { callback(payload); } catch {} };
  ipcRenderer.on(channel, listener);
  return () => { try { ipcRenderer.removeListener(channel, listener); } catch {} };
}

contextBridge.exposeInMainWorld('pet', {
  ready: () => ipcRenderer.send('pet:ready'),
  onState: (callback) => subscribe('pet:state', callback),
  onConfig: (callback) => subscribe('pet:config', callback),
  onPosition: (callback) => subscribe('pet:position', callback),
  onForceThrough: (callback) => subscribe('pet:force-through', callback),
  onInputMode: (callback) => subscribe('pet:input-mode', callback),
  onScene: (callback) => subscribe('pet:scene', callback),
  // P72-S2：统一动作图视频层（pose-enter / loop / edge-start / edge-end / release / yield / resume）。
  onMotion: (callback) => subscribe('pet:motion', callback),
  // P72-S2：动作图素材在渲染层解码失败（只报 kind/id，不含路径/用户内容）。
  motionError: (payload) => ipcRenderer.send('pet:motion-error', payload && typeof payload === 'object' ? payload : {}),
  // P72 动态时长：渲染层确认 video 自然 ended / cycle 播满整圈（只 type + 短 id + visit，不含用户内容）。
  motionEvent: (payload) => ipcRenderer.send('pet:motion-event', payload && typeof payload === 'object' ? payload : {}),
  // P67-S2：主进程 30ms 轮询把全屏光标归一化后发来（20–30Hz）；停发时 active:false。
  onCursor: (callback) => subscribe('pet:cursor', callback),
  // P67-S2：菜单开/关与电脑权限授权状态（S6 才会把 lease 变 true）。
  onMenuOpen: (callback) => subscribe('pet:menu-open', callback),
  // P68-S2：人形/小鲸鱼形态（主进程按菜单“隐藏”/左双击/重启 state.json 下发）。
  onForm: (callback) => subscribe('pet:form', callback),
  onLeaseState: (callback) => subscribe('pet:lease-state', callback),
  // S3：主进程把 /pet-api/state 的相位推给角色窗；气泡窗收 pet:bubble（show/hide/text）。
  onPhase: (callback) => subscribe('pet:phase', callback),
  onBubble: (callback) => subscribe('pet:bubble', callback),
  // P66-S5：功能键/设置/输入气泡（全部窄面；token 只在主进程）。
  onMenuShow: (callback) => subscribe('pet:menu-show', callback),
  onMenuState: (callback) => subscribe('pet:menu-state', callback),
  onMenuView: (callback) => subscribe('pet:menu-view', callback),
  onMenuToast: (callback) => subscribe('pet:menu-toast', callback),
  onMenuHidden: (callback) => subscribe('pet:menu-hidden', callback),
  onBubbleInput: (callback) => subscribe('pet:bubble-input', callback),
  onBubbleReply: (callback) => subscribe('pet:bubble-reply', callback),
  onBubbleStatus: (callback) => subscribe('pet:bubble-status', callback),
  // P68-B1：气泡卡尺寸窄通道——renderer 量真实卡片（DIP）上报；主进程 clamp 后回到 pet:bubble-fit。
  bubbleSize: (payload) => ipcRenderer.send('pet:bubble-size', payload && typeof payload === 'object' ? payload : {}),
  onBubbleFit: (callback) => subscribe('pet:bubble-fit', callback),
  // P68-B2：点她推进——主进程只下发新的一句（renderer 换正文，不切视图/不重放动画）。
  onBubbleAdvance: (callback) => subscribe('pet:bubble-advance', callback),
  // P68-B2：气泡跟随她移动——位置变了主进程重算尾巴朝向/偏移并从这条窄通道下发。
  onBubbleTail: (callback) => subscribe('pet:bubble-tail', callback),
  // P68-B2：悬停气泡暂停自动收（读字用）；只报布尔，不带内容。
  bubbleHover: (active) => ipcRenderer.send('pet:bubble-hover', active === true),
  onExpression: (callback) => subscribe('pet:expression', callback),
  // P71-S6：宿主现有 inner-state 的只读心情（只 mood + 白名单反应提示；数值不下发）。
  onMood: (callback) => subscribe('pet:mood', callback),
  onChatSending: (callback) => subscribe('pet:chat-sending', callback),
  onChatResult: (callback) => subscribe('pet:chat-result', callback),
  wrenchOpen: () => ipcRenderer.send('pet:wrench-open'),
  menuAction: (id) => ipcRenderer.invoke('pet:menu-action', String(id || '')),
  menuClose: () => ipcRenderer.send('pet:menu-close'),
  menuActivity: () => ipcRenderer.send('pet:menu-activity'),
  menuView: (view) => ipcRenderer.send('pet:menu-view', { view: String(view || 'ring') }),
  menuSaveSettings: (patch) => ipcRenderer.invoke('pet:menu-save-settings', patch && typeof patch === 'object' ? patch : {}),
  menuLocal: (action) => ipcRenderer.invoke('pet:menu-local', { action: String(action || '') }),
  menuConfirmQuit: () => ipcRenderer.send('pet:menu-confirm-quit'),
  menuCancel: () => ipcRenderer.send('pet:menu-cancel'),
  menuState: () => ipcRenderer.invoke('pet:menu-state-get'),
  chatOpen: () => ipcRenderer.send('pet:chat-open'),
  chatClose: () => ipcRenderer.send('pet:chat-close'),
  chatSend: (text) => ipcRenderer.invoke('pet:chat-send', String(text == null ? '' : text)),
  chatState: () => ipcRenderer.invoke('pet:get-chat-state'),
  rendererBackend: (name) => ipcRenderer.send('pet:renderer-backend', String(name || '')),
  // S3.5：逐帧后端每次切动作/one-shot 结束回报 {action, home, oneShot, reason}，smoke/诊断用。
  frameReport: (report) => ipcRenderer.send('pet:frame-report', report && typeof report === 'object' ? report : {}),
  // P70-S7：运行中失败/回退事件（只 code/layer/action/reason；主进程再归一/脱敏/限频）。
  runtimeFailure: (payload) => ipcRenderer.send('pet:runtime-failure', payload && typeof payload === 'object' ? payload : {}),
  // P70-S7：主进程按失败事件给回的“安全后端”目标（窄通道；确认码一致才执行）。
  onRuntimeFallback: (callback) => subscribe('pet:runtime-fallback', callback),
  sendHitMask: (data) => ipcRenderer.send('pet:hit-mask', data),
  reportStats: (stats) => ipcRenderer.send('pet:stats', stats),
  dragStart: () => ipcRenderer.send('pet:drag-start'),
  dragMove: () => ipcRenderer.send('pet:drag-move'),
  dragEnd: () => ipcRenderer.send('pet:drag-end'),
  action: (name, payload) => ipcRenderer.send('pet:action', String(name || ''), payload && typeof payload === 'object' ? payload : {}),
  getConfig: () => ipcRenderer.invoke('pet:get-config'),
  openSettings: () => ipcRenderer.invoke('pet:open-settings'),
  quit: () => ipcRenderer.send('pet:quit'),
});
