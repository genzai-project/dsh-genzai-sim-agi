/**
 * @file src/prompt-legacy-v33.js
 * @role P52-F2 registry 34 迁移：registry 33 出厂正文的 sha256 清单
 * @note 只用于「逐字等于 v33 出厂」的覆盖清理；用户改过的正文 hash 不同，不会被删。
 *       本文件只列 v34 动过的段：self-unity、qq-checklist、bili-checklist、qq-takeover
 *       （去掉“看不到/要申请”的旧口径，改成“最近动静自动带、要看全文用工具”）。
 */
export const LEGACY_V33_BODY_HASHES = Object.freeze({
  'self-unity': 'b8938c0027e1855e8d6afa1813d021686e6aae2761d5b653b98a4e57951ea800',
  'qq-checklist': '6da4a7cea5789cb81f9b5d318c424b5169f9450592ad6472edd9ac75b21c4d1b',
  'bili-checklist': '5d488dcdedc655aa7d46f39e241399a32f6661c0ca22186b402ef62c13a6d7ab',
  'qq-takeover': '0af6169ed8d2c27880a3c65f90e84a2699b431223c3c96a65137c63f9c611714',
});
