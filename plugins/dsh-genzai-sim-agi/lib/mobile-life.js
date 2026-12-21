/**
 * @file plugins/dsh-genzai-sim-agi/lib/mobile-life.js
 * @role P74-R8 手机网关（仅已配对主人设备、经既有加密信封 actionHandler 到达）生命控制动作：
 *       life.status / life.wakeNow / life.alarmAdd / life.alarmUpdate / life.alarmCancel / life.alarmList。
 * @exports createMobileLife
 * @note 鉴权由手机网关既有配对设备/信封/replay 机制保证（本模块不直接暴露 HTTP）；只回元数据/闹铃，不含路径/令牌；
 *       立刻唤醒与主人闹铃管理走 lifeService 的 owner 受权方法（by:'owner'），角色/main 不能冒充。
 */
function text(v, max = 160) { return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max); }
function strip(result) {
  if (!result || typeof result !== 'object') return { ok: false, code: 'LIFE_MOBILE', error: '生命服务无响应' };
  const { status: _s, id: _id, at: _at, ...rest } = result;
  return rest;
}

export function createMobileLife({ lifeService = null, audit = null } = {}) {
  const note = (event) => { try { if (typeof audit === 'function') audit(event); } catch {} };
  function onAction(args = {}) {
    if (!lifeService) return { ok: false, code: 'LIFE_NOT_READY', error: '生命服务未就绪', hint: '重启 DSH 后再试' };
    const name = String(args?.action ?? '');
    const id = text(args?.characterId, 80) || lifeService.currentCharacterId();
    if (!id) return { ok: false, code: 'LIFE_NO_CHARACTER', error: '还没有当前角色' };
    if (name === 'life.status') {
      const st = lifeService.status(id);
      if (st.ok === false) return strip(st);
      return { ok: true, payload: { action: 'life', op: 'status', ...strip(st) } };
    }
    if (name === 'life.wakeNow') {
      return lifeService.wakeNow(id, { by: 'owner' }).then((r) => {
        note({ action: 'mobile-life-wake-now', ok: r.ok !== false, changed: r.changed === true, at: Date.now() });
        const out = strip(r);
        return out.ok === false ? out : { ok: true, payload: { action: 'life', op: 'wakeNow', ...out } };
      });
    }
    if (name === 'life.alarmList') {
      const r = lifeService.ownerAlarmList(id, { includeInactive: args.includeInactive === true });
      return r.ok === false ? strip(r) : { ok: true, payload: { action: 'life', op: 'alarmList', ...strip(r) } };
    }
    if (name === 'life.alarmAdd') {
      const alarm = args.alarm && typeof args.alarm === 'object' ? args.alarm : { kind: args.kind, at: args.at, hour: args.hour, minute: args.minute, label: args.label };
      const r = lifeService.ownerAlarmAdd(id, alarm);
      note({ action: 'mobile-life-alarm-add', ok: r.ok !== false, alarmId: r.alarm?.id || '', at: Date.now() });
      return r.ok === false ? strip(r) : { ok: true, payload: { action: 'life', op: 'alarmAdd', ...strip(r) } };
    }
    if (name === 'life.alarmUpdate') {
      const patch = args.patch && typeof args.patch === 'object' ? args.patch : (args.changes && typeof args.changes === 'object' ? args.changes : {});
      const r = lifeService.ownerAlarmUpdate(id, text(args.alarmId, 64), patch);
      note({ action: 'mobile-life-alarm-update', ok: r.ok !== false, alarmId: text(args.alarmId, 64), at: Date.now() });
      return r.ok === false ? strip(r) : { ok: true, payload: { action: 'life', op: 'alarmUpdate', ...strip(r) } };
    }
    if (name === 'life.alarmCancel') {
      const r = lifeService.ownerAlarmCancel(id, text(args.alarmId, 64));
      note({ action: 'mobile-life-alarm-cancel', ok: r.ok !== false, alarmId: text(args.alarmId, 64), at: Date.now() });
      return r.ok === false ? strip(r) : { ok: true, payload: { action: 'life', op: 'alarmCancel', ...strip(r) } };
    }
    return { ok: false, code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的生命动作', hint: '支持 life.status / life.wakeNow / life.alarmAdd / life.alarmUpdate / life.alarmCancel / life.alarmList' };
  }
  return { onAction };
}
