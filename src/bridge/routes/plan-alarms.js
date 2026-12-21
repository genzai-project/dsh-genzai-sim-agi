/**
 * @file src/bridge/routes/plan-alarms.js
 * @role 内心活动规划闹钟：把一条“到点了”的提醒投递给模型
 * @exports createPlanAlarmRoutes
 * @note 这里只 deliverPrompt，绝不调用 sendToQQ；发不发由模型自己决定。
 */
export function createPlanAlarmRoutes(deps) {
  const {
    readBody, deliverPrompt, getSocialV2State, isConversationBusyV2,
    getCurrentMode, tokenGuardWakeBlock = null, log = () => {},
  } = deps;
  for (const [name, value] of Object.entries({ readBody, deliverPrompt, getSocialV2State, isConversationBusyV2, getCurrentMode })) {
    if (!value) throw new Error(`createPlanAlarmRoutes: 缺少依赖 ${name}`);
  }

  async function wake(req, res, url, sendJson) {
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {
      sendJson({ ok: false, code: 'PLAN_ALARM_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' }, 400);
      return;
    }
    const key = String(body.key ?? '').trim();
    const text = String(body.text ?? '').trim().slice(0, 2000);
    if (!/^private:\d+$/.test(key) || !text) {
      sendJson({ ok: false, code: 'PLAN_ALARM_INPUT', error: '缺少私聊 key 或规划文本', hint: '只支持 private:QQ号' }, 400);
      return;
    }
    if (getCurrentMode() !== 'reserved2') {
      sendJson({ ok: false, code: 'PLAN_ALARM_MODE', error: '规划闹钟只在 reserved2 模式运行', hint: '到「开关」页切到二代仿真模式' }, 409);
      return;
    }
    let st = null;
    try { st = getSocialV2State(key); } catch (error) {
      sendJson({ ok: false, code: 'PLAN_ALARM_STATE', error: String(error?.message ?? error), hint: '刷新页面后重试' }, 500);
      return;
    }
    try {
      if (isConversationBusyV2(key, st)) {
        sendJson({ ok: false, code: 'PLAN_ALARM_BUSY', error: '主人正在聊天，闹钟先不插话', hint: '稍后自动重试' }, 409);
        return;
      }
    } catch {}
    if (typeof tokenGuardWakeBlock === 'function') {
      try {
        const block = tokenGuardWakeBlock(key, st, { direct: false });
        if (block) {
          sendJson({ ok: false, code: 'PLAN_ALARM_BUDGET', error: block.error || 'token 额度已到上限', hint: '到「用量与额度」调整，或等重置' }, 429);
          return;
        }
      } catch {}
    }
    const prompt = [
      '【内心活动 · 闹钟】',
      `你之前给自己定了一个闹钟：${text}`,
      body.layer ? `时间档：${body.layer}；重要度：${Number(body.importance) || 0}/10。` : '',
      '现在到点了。这不是命令：你可以现在做、换个时间、只更新规划，或者不做。',
      '不要为了“执行闹钟”硬发一条消息；没话说就什么都不做。',
      '如果要改时间，用 home_inner_state(update) 设置新的 alarmAt。',
    ].filter(Boolean).join('\n');
    try {
      const result = await deliverPrompt(key, prompt);
      if (!result || result.ok !== true) {
        sendJson({ ok: false, code: 'PLAN_ALARM_DELIVER', error: result?.error || '投递被拒绝', hint: '检查 QQ 桥接/DSH 是否在线' }, 500);
        return;
      }
      sendJson({ ok: true, key, sessionId: String(result.sessionId || ''), planId: String(body.planId || '') });
    } catch (error) {
      log(`[规划闹钟] 投递失败：${String(error?.message ?? error)}`);
      sendJson({ ok: false, code: 'PLAN_ALARM_DELIVER', error: String(error?.message ?? error), hint: '检查 QQ 桥接/DSH 是否在线' }, 500);
    }
  }

  return { wake };
}
