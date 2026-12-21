/**
 * @file scripts/lib/publish-guard.mjs
 * @role 发布 dev 前的父提交保护：远端 dev/main 必须是本地 HEAD 的祖先。
 * @exports assertPublishParent
 * @note 上传的 tree 来自本地 HEAD 全量快照；如果远端分支有本地没有的提交，
 *      用远端 SHA 当 parent 会把它“覆盖成旧树”。发布前必须先 fetch/merge。
 */

export function assertPublishParent({ parent, isAncestor, label = '远端分支' }) {
  if (!parent) throw new Error('远端既没有 dev 也没有 main 分支');
  if (!isAncestor) {
    throw new Error(`${label} 的 ${String(parent).slice(0, 7)} 不是本地 HEAD 的祖先：`
      + '先 git fetch 并合并/变基，避免把远端分支覆盖成旧树');
  }
  return true;
}
