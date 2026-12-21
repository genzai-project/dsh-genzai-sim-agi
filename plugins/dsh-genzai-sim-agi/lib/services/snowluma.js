/**
 * @file lib/services/snowluma.js
 * @role SnowLuma 安装识别 / WebUI 地址 / 诊断 / 按用户开关启动
 * @exports createSnowLumaService
 * @note `allowLaunch !== true` 时 launchSnowLuma 仍拒绝；测试环境用 SURFCORE_SKIP_AUTOSTART=1 跳过。
 */
export function createSnowLumaService(deps) {
  const {
    readQqConfig, pluginLog, findSnowLumaInstallIn, portOpen,
    QQBOT_ROOT, fs, path, spawn,
  } = deps;
  for (const [name, value] of Object.entries({
    readQqConfig, pluginLog, findSnowLumaInstallIn, portOpen, QQBOT_ROOT, fs, path, spawn,
  })) {
    if (!value) throw new Error(`createSnowLumaService: 缺少依赖 ${name}`);
  }

  function resolveSnowLumaLauncher() {
    const cfg = readQqConfig().config?.snowluma ?? {};
    const explicit = String(cfg.launchScript ?? '').trim();
    if (explicit) return path.isAbsolute(explicit) ? explicit : path.resolve(QQBOT_ROOT, explicit);
    const base = String(cfg.launcherPath ?? '').trim();
    if (!base) return '';
    const root = path.isAbsolute(base) ? base : path.resolve(QQBOT_ROOT, base);
    const candidates = [
      path.join(root, 'app', 'launcher.bat'),
      path.join(root, 'launcher.bat'),
      path.join(root, 'SnowLuma.exe'),
    ];
    return candidates.find((file) => { try { return fs.existsSync(file); } catch { return false; } }) ?? '';
  }

  // SnowLuma 安装位置识别：规则在 snowluma-install.js（「检测」与「浏览…」共用同一套，
  // 避免两边各猜各的）。这里只负责把当前 QQ 配置喂进去。
  function findSnowLumaInstall(extraPaths = []) {
    const snow = readQqConfig().config?.snowluma ?? {};
    return findSnowLumaInstallIn({ snowluma: snow, extraPaths });
  }

  // SnowLuma 没有原生窗口，它的界面是 WebUI（默认 http://127.0.0.1:5100）。
  // 端口优先级：配置里的 webuiUrl/webuiPort → SnowLuma 自己的 runtime.json → 5100。
  // 2026-12-04 事故后：本机 SnowLuma 是「根目录布局」（runtime.json 在 config/ 下，
  // 不是 app/config/），旧代码只认 app/config/ 会回退 5100 打不开；两种布局都试。
  function snowLumaWebui() {
    const cfg = readQqConfig().config?.snowluma ?? {};
    const explicitUrl = String(cfg.webuiUrl ?? '').trim();
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d{2,5})?\/?$/.test(explicitUrl)) {
      const parsed = new URL(explicitUrl);
      const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
      return { port, url: `http://127.0.0.1:${port}` };
    }
    const explicitPort = Number(cfg.webuiPort) || 0;
    if (explicitPort > 0) return { port: explicitPort, url: `http://127.0.0.1:${explicitPort}` };
    let port = 5100;
    const root = String(cfg.launcherPath ?? '').trim();
    if (root) {
      const candidates = [
        path.join(root, 'config', 'runtime.json'),
        path.join(root, 'app', 'config', 'runtime.json'),
      ];
      for (const file of candidates) {
        try {
          const runtime = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (Number(runtime?.webuiPort) > 0) { port = Number(runtime.webuiPort); break; }
        } catch {}
      }
    }
    return { port, url: `http://127.0.0.1:${port}` };
  }

  // 只用系统默认浏览器打开本地回环地址；URL 由端口拼出，不接受外部输入。
  function openLocalUrl(url) {
    if (process.env.SURFCORE_SKIP_AUTOSTART === '1') return false;
    if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(String(url))) return false;
    try {
      spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', `"${url}"`], {
        detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
      }).unref();
      return true;
    } catch {
      return false;
    }
  }

  // SnowLuma 连不上时到底卡在哪一步：进程没起 / 停在登录页 / token 或端口不对。
  // 桥接的 goodError 只有一句 fetch failed，光看它没法给用户任何可执行的信息。
  async function diagnoseSnowLuma(bridgeSnow = {}, { bridge = null } = {}) {
    if (bridgeSnow.connected === true) return { state: 'ok', hint: '' };
    if (bridge && bridge.running === false) {
      return {
        state: 'bridge-down',
        hint: 'QQ 桥接没在跑：本插件 → 开关 → QQ 行「启动」（桥接起来之后才轮到 SnowLuma）',
      };
    }
    if (bridge && bridge.ok === false) {
      return {
        state: 'bridge-error',
        hint: `桥接在跑但状态接口拒绝了：${bridge.error || '检查 consoleToken'} —— 重启桥接或重新读取 state/console-token`,
      };
    }
    // 只有 bridge.snowluma（运行态）才带 connected 字段；config.snowluma 没有。
    // 体检以前误把配置对象传进来，导致“端口在听”被固定判成 onebot-rejected。
    const hasRuntimeState = bridgeSnow && typeof bridgeSnow === 'object'
      && Object.prototype.hasOwnProperty.call(bridgeSnow, 'connected');
    if (!hasRuntimeState) {
      return {
        state: 'bridge-not-running',
        hint: 'QQ 桥接还没运行：本插件 → 开关 → QQ 行「启动」（启动后再体检）',
      };
    }
    const webui = snowLumaWebui();
    const onebot = (await portOpen(3000)) || (await portOpen(3001));
    const webuiUp = await portOpen(webui.port);
    if (onebot) {
      return {
        state: 'onebot-rejected',
        hint: 'OneBot 端口在监听但桥接连不上：多半是 accessToken 不匹配（对齐 config.json 的 snowluma.accessToken），或 httpUrl 指到了 WebSocket 端口',
      };
    }
    if (webuiUp) {
      return { state: 'needs-login', hint: `SnowLuma 已启动但还没登录：打开 ${webui.url} 扫码/登录` };
    }
    return { state: 'not-running', hint: 'SnowLuma 没在运行：本插件 → 开关 → QQ 行「启动」会按需打开控制台' };
  }

  async function launchSnowLuma() {
    if (process.env.SURFCORE_SKIP_AUTOSTART === '1') {
      return { ok: true, skipped: true, message: '测试环境：跳过打开 SnowLuma' };
    }
    const cfg = readQqConfig().config?.snowluma ?? {};
    if (cfg.allowLaunch !== true) {
      return { ok: false, error: '未开启「允许插件打开 SnowLuma」：本插件 → SnowLuma 页' };
    }
    const webui = snowLumaWebui();

    // 已登录（OneBot 3000/3001 在听）：什么都不用做，也别弹窗口。
    if (await portOpen(3000) || await portOpen(3001)) {
      return { ok: true, already: true, opened: false, message: 'SnowLuma 已在运行且已登录' };
    }

    // 进程在、但 OneBot 没起 → 多半停在登录页：直接把 WebUI 打开让人扫码。
    if (await portOpen(webui.port)) {
      const opened = openLocalUrl(webui.url);
      return {
        ok: true,
        needsLogin: true,
        opened,
        webui: webui.url,
        message: opened ? `SnowLuma 在登录页，已打开控制台 ${webui.url}` : `SnowLuma 在登录页：请打开 ${webui.url} 扫码`,
      };
    }

    const launcher = resolveSnowLumaLauncher();
    if (!launcher) {
      return { ok: false, error: '找不到 SnowLuma 启动脚本：请在设置里填「SnowLuma 安装目录」或「启动脚本」' };
    }
    try {
      const cwd = path.dirname(launcher);
      const lower = launcher.toLowerCase();
      if (lower.endsWith('.bat') || lower.endsWith('.cmd')) {
        // 2026-10-22 审计：旧写法把 basename 拼进 cmd 命令串，路径里带 `&` 可注入命令。
        // 现在整条路径作为「verbatim 参数」交给 cmd，并且拒绝含引号/换行的路径。
        if (/["\r\n]/.test(launcher)) return { ok: false, error: '启动脚本路径含引号或换行，拒绝执行' };
        spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', `"${launcher}"`], {
          cwd, detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true,
        }).unref();
      } else {
        spawn(launcher, [], { cwd, detached: true, stdio: 'ignore', windowsHide: false }).unref();
      }
      // 等 WebUI 端口起来（最多 10 秒）：起来了就打开浏览器；没起来也给出地址让用户自己点。
      const until = Date.now() + 10_000;
      while (Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (await portOpen(webui.port)) {
          const opened = openLocalUrl(webui.url);
          return {
            ok: true,
            started: true,
            opened,
            webui: webui.url,
            launcher,
            message: opened ? `已启动 SnowLuma 并打开控制台 ${webui.url}` : `已启动 SnowLuma：${webui.url}`,
          };
        }
      }
      return { ok: true, started: true, pending: true, webui: webui.url, launcher, message: `已启动 SnowLuma，控制台稍后可访问：${webui.url}` };
    } catch (error) {
      return { ok: false, error: `打开 SnowLuma 失败：${error?.message ?? error}` };
    }
  }

  return { findSnowLumaInstall, resolveSnowLumaLauncher, snowLumaWebui, diagnoseSnowLuma, launchSnowLuma };
}
