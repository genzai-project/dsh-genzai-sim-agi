/**
 * @file src/bridge/lifecycle.js
 * @role 运行时清理：socialV2 timer、全局追踪表、prompt 队列
 * @exports createLifecycleService
 */
export function createLifecycleService(deps) {
  const { getSocialV2, pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys,
    wakeConfigMissCount, getMessageMediaStore, promptQueues, clearTimeout } = deps;

  function clearSocialV2Timers(key) {
    const socialV2 = getSocialV2();
    const st = socialV2.conversations.get(key);
    if (!st) return;
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    st.pendingWakeReason = null;
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (st.replyCheckTimer) {
      clearTimeout(st.replyCheckTimer);
      st.replyCheckTimer = null;
    }
    if (st.rateLimitRetryTimer) {
      clearTimeout(st.rateLimitRetryTimer);
      st.rateLimitRetryTimer = null;
    }
    if (st.tokenRetryTimer) {
      clearTimeout(st.tokenRetryTimer);
      st.tokenRetryTimer = null;
    }
    if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  }

  function clearAllSocialV2Timers() {
    const socialV2 = getSocialV2();
    const messageMediaStore = getMessageMediaStore();
    for (const key of socialV2.conversations.keys()) clearSocialV2Timers(key);
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    messageMediaStore.clear();
  }

  function drainPromptQueue(key, errorMsg) {
    const entry = promptQueues.get(key);
    if (!entry) return;
    for (const item of entry.queue) item.reject(new Error(errorMsg));
    entry.queue = [];
    promptQueues.delete(key);
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  return { clearSocialV2Timers, clearAllSocialV2Timers, drainPromptQueue, drainAllPromptQueues };
}
