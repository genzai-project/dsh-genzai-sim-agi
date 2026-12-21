'use strict';
/**
 * P67-S4-hotfix2：状态气泡去重（纯逻辑，不碰窗口/DOM）。
 *
 * 为什么：host 旧代码（32ff947c 的相位边沿未重启 DSH）会每几秒换一句
 * “好的/搞定了”并递增 revision；pet-app 若按 phase+text 去重，句子一变就重播。
 * 这里改成**按 phase 去重**：同一 phase 只允许展示一次，同 phase 的 text/revision
 * 全部忽略；只有 phase 变化（或关闭后重新打开）才允许再展示。
 *
 * 使用：`createStatusBubbleGate().decide(ctx)` → `{show, reason, phase, text}`。
 * 门禁不通过（reply/输入/菜单/安静/显式动作/最近主循环指令/隐藏/全屏）时
 * 不记“已展示”，等门禁解除后同一 phase 仍可展示一次。
 */
function createStatusBubbleGate() {
  let phase = '';
  let shown = false;

  function reset() {
    phase = '';
    shown = false;
  }

  function decide(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    const nextPhase = String(data.phase || '').slice(0, 24);
    const text = String(data.text || '').trim().slice(0, 60);
    // 相位变化 = 新的一次展示机会；即使这一次 text 为空也要记住相位。
    if (nextPhase && nextPhase !== phase) {
      phase = nextPhase;
      shown = false;
    }
    if (data.enabled === false) {
      shown = false;
      return { show: false, reason: 'disabled', phase: nextPhase, text };
    }
    if (!text) return { show: false, reason: 'empty', phase: nextPhase, text };
    if (shown) return { show: false, reason: 'same-phase', phase: nextPhase, text };
    if (data.quietUntil && Date.now() < Number(data.quietUntil)) return { show: false, reason: 'quiet', phase: nextPhase, text };
    if (data.menuOpen === true) return { show: false, reason: 'menu', phase: nextPhase, text };
    if (data.hidden === true) return { show: false, reason: 'hidden', phase: nextPhase, text };
    if (Number(data.sceneOverrideUntil) > Date.now()) return { show: false, reason: 'scene-override', phase: nextPhase, text };
    if (Number(data.lastDirectiveAt) > 0 && Date.now() - Number(data.lastDirectiveAt) < 2000) {
      return { show: false, reason: 'recent-directive', phase: nextPhase, text };
    }
    if (data.bubbleMode === 'input' || data.bubbleMode === 'reply') {
      return { show: false, reason: String(data.bubbleMode), phase: nextPhase, text };
    }
    shown = true;
    return { show: true, reason: 'ok', phase: nextPhase, text };
  }

  return {
    decide,
    reset,
    state: () => ({ phase, shown }),
  };
}

module.exports = { createStatusBubbleGate };
