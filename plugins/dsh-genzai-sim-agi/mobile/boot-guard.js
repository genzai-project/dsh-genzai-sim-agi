/**
 * P65-R18-fix20：不依赖 app.js 的启动兜底（外部脚本，避免内联脚本破坏 CSP 白名单）。
 *
 * app.js 或它 import 的模块加载失败时，模块脚本根本不会执行，页面会永远停在「正在准备」。
 * 这段脚本在 12 秒后检查启动页是否还在、提示是否还没被 app.js 改过，把原因直接写到屏幕上，
 * 并给一个「重试」按钮；同时捕获 window error / unhandledrejection 显示具体原因。
 */
(function () {
  if (window.__genzaiBootGuard) return;
  window.__genzaiBootGuard = true;

  var done = false;

  /** 全屏错误浮层：启动页被隐藏（已经进 shell）后，运行时错误也能看到原因。 */
  function fatal(message) {
    var text = '出错了：' + String(message).slice(0, 300) + '\n\n点这里重试';
    var box = document.getElementById('genzai-fatal');
    if (!box) {
      box = document.createElement('div');
      box.id = 'genzai-fatal';
      box.className = 'fatal-overlay';
      document.body.appendChild(box);
    }
    box.textContent = text;
    box.addEventListener('click', function () { location.reload(); });
  }

  function show(text) {
    if (done) return;
    done = true;
    var node = document.getElementById('boot-text');
    if (node) node.textContent = text;
    var card = document.querySelector('#screen-boot .boot-card');
    if (!card || document.getElementById('boot-inline-retry')) return;
    var btn = document.createElement('button');
    btn.id = 'boot-inline-retry';
    btn.className = 'btn btn-primary';
    btn.type = 'button';
    btn.textContent = '重试';
    btn.addEventListener('click', function () { location.reload(); });
    card.appendChild(btn);
  }

  window.addEventListener('error', function (event) {
    var target = event && event.target;
    // 只有脚本加载失败才拦启动；图片/图标/清单这类资源失败不影响 app.js，忽略。
    if (target && target.tagName && target.tagName !== 'SCRIPT') return;
    if (target && target.tagName === 'SCRIPT') {
      var src = String(target.src || '（内联）');
      try { src = src.replace(location.origin, ''); } catch {}
      var scriptMsg = '脚本加载失败：' + src.slice(0, 120) + '（点「重试」；还不行就清一次壳缓存）';
      show(scriptMsg);
      fatal(scriptMsg);
      return;
    }
    var msg = event && event.message ? String(event.message) : '脚本加载失败';
    show('启动失败：' + msg.slice(0, 120) + '（点「重试」；还不行就清一次壳缓存）');
    fatal(msg);
  }, true);

  window.addEventListener('unhandledrejection', function (event) {
    var reason = event && event.reason;
    var msg = reason && (reason.message || reason.code) ? String(reason.message || reason.code) : '启动异常';
    show('启动异常：' + msg.slice(0, 120) + '（点「重试」）');
    fatal(msg);
  });

  setTimeout(function () {
    if (done) return;
    var screen = document.getElementById('screen-boot');
    if (!screen || screen.hidden) return;
    var node = document.getElementById('boot-text');
    // 初始文案还没被 app.js 的 bootStage() 改过：说明模块没跑起来。
    if (node && node.textContent === '正在检查本机配对…') {
      var text = '模块没加载完（app.js 或依赖超时）。点「重试」；还不行就清一次壳缓存/换浏览器试。';
      show(text);
      fatal(text);
    }
  }, 12000);
})();
