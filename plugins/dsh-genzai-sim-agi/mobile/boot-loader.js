/**
 * P65-R18-fix24：模块加载重试入口（不依赖 app.js）。
 *
 * 弱网/中继下，app.js 的静态 import 树里只要有一个模块 fetch 失败，整棵图就失败，
 * 页面停在「正在准备」。这里用动态 import 重试（最多 4 次），每次把进度写到启动页；
 * 成功后再交给 app.js 自己的启动看门狗。
 */
(function () {
  var attempts = 0;
  var maxAttempts = 4;

  function text(message) {
    var node = document.getElementById('boot-text');
    if (node) node.textContent = message;
  }

  function failed(error) {
    var msg = error && (error.message || error.code)
      ? String(error.message || error.code)
      : '模块加载失败';
    text('模块没加载完：' + msg.slice(0, 100) + '（点「重试」；还不行就清一次壳缓存）');
  }

  function load() {
    attempts += 1;
    text(attempts === 1 ? '正在加载界面…' : '正在重试加载（第 ' + attempts + ' 次）…');
    import('/m/app.js').catch(function (error) {
      if (attempts < maxAttempts) {
        setTimeout(load, 600 * attempts);
        return;
      }
      failed(error);
    });
  }

  load();
})();
