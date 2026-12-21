/* ============================================================================
 * 16z-capabilities —— 通用能力页渲染器 + 动作注册表（P60-R12）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 输入 { entry, model, dispatch, busy, toast }：
 *   entry    = 能力目录里的一条（`src/capabilities/catalog.js` 的同构副本）
 *   model    = 该能力 GET 接口的返回（原样，不做二次命名）
 *   dispatch = (动作键, payload) => Promise<{ ok, data?, code?, error?, hint? }>
 *   busy     = 正在跑的动作键（字符串 / 数组 / {key:true}）；只影响按钮禁用与文案
 *   toast    = 人话提示（成功/失败都只显示 handler 给的 error/hint）
 *
 * 控件集（核心）：状态卡 / 开关 / 数字 / 文本 / 下拉 / 按钮 / 列表（select/toggle/button/readonly）/
 *   折叠卡（设置区与列表区都走现有 CollapsibleCard）。
 * 扩展槽（不是核心控件）：filePath、dirPath（带 Browse）；stamp（保存带 baseStamp，
 *   冲突按失败分支显示 error+hint）；lease（跨能力资源租约，释放回调由使用方注入）。
 *
 * 硬约束：这个文件里没有能力名、没有接口路径、没有 `if (entry.id === ...)`。
 *   `ACTION_REGISTRY` 的键是 `<能力 id>/<动作 id>`（目录 page.actions 的派生），不是业务分支。
 *   门禁 `test-capability-render` 的 C7 会静态扫描本文件。
 * ========================================================================== */
    // ── 动作注册表 ────────────────────────────────────────────────────────────
    // 键 = `<能力 id>/<动作 id>`，与 `page.actions[]` 一一对应（C4 双向对账）。
    // R12 只登记「未接线」占位；R13/R14 迁页时用 registerCapabilityActions() 注入真实 handler，
    // 统一签名 `async ({ action, payload, entry }) => ({ ok, data?, code?, error?, hint? })`。
    const CAPABILITY_ACTION_NOT_WIRED = "CAPABILITY_ACTION_NOT_WIRED";
    const CAPABILITY_SETTINGS_ACTION = "settings";

    const CAPABILITY_ACTION_KEYS = Object.freeze([
      "text/refresh", "text/test", "text/assign", "text/launcher", "text/launcher-run",
      "video/library-scan", "video/library-add-watch", "video/library-tag", "video/library-collection",
      "video/library-collect", "video/library-remove", "video/qa-recent", "video/ask",
      "video/clips-list", "video/clips", "video/clips-remove", "video/settings", "video/check-env",
      "video/test-asr", "video/lease-release", "video/start-sidecar", "video/stop-sidecar",
      "music/settings", "music/test-tags", "music/test-clap", "music/test-identify",
      "music/deep-start", "music/deep-stop", "music/speak",
    ]);

    /** 未接线占位：仍然回可读的 code/error/hint，前端只负责显示（不猜能力）。 */
    const capabilityNotWired = async ({ action }) => ({
      ok: false,
      code: CAPABILITY_ACTION_NOT_WIRED,
      error: `「${action}」还没接线`,
      hint: "接口尚未接入；当前点击不会改动任何数据，稍后重试或刷新页面。",
    });

    const ACTION_REGISTRY = Object.freeze(Object.fromEntries(
      CAPABILITY_ACTION_KEYS.map((key) => [key, capabilityNotWired]),
    ));
    const CAPABILITY_ACTION_OVERRIDES = Object.create(null);

    /**
     * 注册（或覆盖）能力动作 handler。R13/R14 用它在启动时接真实接口。
     * @param {Record<string, Function>} handlers 键 = `<能力 id>/<动作 id>`
     * @returns 注册表（只读视图）
     */
    function registerCapabilityActions(handlers = {}) {
      for (const [key, handler] of Object.entries(handlers)) {
        if (!/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(String(key))) {
          throw new Error(`能力动作键不合法：${key}`);
        }
        if (typeof handler !== "function") throw new Error(`能力动作 handler 必须是函数：${key}`);
        CAPABILITY_ACTION_OVERRIDES[key] = handler;
      }
      return ACTION_REGISTRY;
    }

    /** 取某个动作键最终生效的 handler（注册覆盖优先）。 */
    function capabilityActionHandler(key) {
      return CAPABILITY_ACTION_OVERRIDES[key] || ACTION_REGISTRY[key] || null;
    }

    /** 统一动作返回值：失败必须有 code/error/hint；形状不对也按失败处理。 */
    function normalizeCapabilityResult(result) {
      if (!result || typeof result !== "object" || typeof result.ok !== "boolean") {
        return {
          ok: false,
          code: "CAPABILITY_ACTION_BAD_RESULT",
          error: "动作没有返回 ok",
          hint: "检查动作注册表里的 handler 是否按协议返回 { ok, data?, code?, error?, hint? }。",
        };
      }
      if (result.ok) return result;
      return {
        ...result,
        code: result.code || "CAPABILITY_ACTION_FAILED",
        error: result.error || "操作失败",
        // 目录/旧页后端有时回 `{ok:false,error}` 且真的没有 hint：保留“空”而不是硬补，
        // 否则迁移前后同一条失败在 toast 上会多出一句旧版没有的话。
        hint: Object.prototype.hasOwnProperty.call(result, "hint")
          ? result.hint
          : "稍后重试；一直失败就看控制台日志里的 code。",
      };
    }

    /** 直接跑注册表里的动作（不经组件；R13 的 dispatch 和测试共用这一条）。 */
    async function runCapabilityAction(key, { payload = {}, entry = null } = {}) {
      const handler = capabilityActionHandler(key);
      if (!handler) {
        return {
          ok: false,
          code: "CAPABILITY_ACTION_UNKNOWN",
          error: `没有这个动作：${key}`,
          hint: "检查能力目录 page.actions 与动作注册表是否同步。",
        };
      }
      return normalizeCapabilityResult(await handler({ action: key, payload, entry }));
    }

    // ── 表达式（目录里的 `$...`）────────────────────────────────────────────
    // 只做取值/三元/比较/拼接；函数白名单固定，禁用任何全局对象与语句。
    const CAPABILITY_EXPR_CACHE = new Map();
    const CAPABILITY_EXPR_BANNED = /\b(?:function|await|async|new|this|window|document|globalThis|process|require|import|eval|Function|constructor|__proto__|prototype|localStorage|sessionStorage|fetch|XMLHttpRequest|setTimeout|setInterval|alert|location|navigator)\b|=>/;

    const capabilityCount = (value) => {
      if (Array.isArray(value)) return value.length;
      if (value && typeof value === "object") return Object.keys(value).length;
      return 0;
    };
    const capabilityFirst = (value) => (Array.isArray(value) && value.length ? value[0] : undefined);
    const capabilityJoin = (value, sep = " · ") => (Array.isArray(value) ? value : [])
      .filter((item) => item !== undefined && item !== null && item !== "")
      .join(sep === undefined ? " · " : sep);
    const capabilitySlice = (value, start = 0, end) => {
      if (typeof value === "string") return value.slice(start, end);
      return Array.isArray(value) ? value.slice(start, end) : [];
    };
    const capabilityEq = (a, b) => a === b;
    const capabilityFixed = (value, digits = 1) => {
      const number = Number(value);
      const places = Math.max(0, Math.min(6, Number(digits) || 0));
      return (Number.isFinite(number) ? number : 0).toFixed(places);
    };
    const capabilityNum = (value) => Number(value) || 0;
    // 目录里要显示时间（音乐页「最近 12:30」）：ISO / 本地时间字符串都能过；
    // 不是合法日期就原样返回，不把「12:30」变成 Invalid Date。
    const capabilityTime = (value) => {
      if (value === undefined || value === null || value === "") return "";
      const date = new Date(String(value));
      if (Number.isNaN(date.getTime())) return String(value);
      try { return date.toLocaleString("zh-CN", { hour12: false }); } catch { return String(value); }
    };
    const capabilityRound = (value, digits = 0) => {
      const number = Number(value);
      if (!Number.isFinite(number)) return 0;
      const factor = 10 ** Math.max(0, Math.min(6, Number(digits) || 0));
      return Math.round(number * factor) / factor;
    };

    function capabilityScope(model, extra) {
      const scope = Object.create(null);
      if (model && typeof model === "object") Object.assign(scope, model);
      if (extra && typeof extra === "object") Object.assign(scope, extra);
      return scope;
    }

    /** 求值一条目录表达式；白名单外 token / 语法错 / 求值失败直接抛（给门禁与测试看）。 */
    function capabilityEval(expr, scope) {
      if (typeof expr !== "string") return expr;
      const text = expr.trim();
      if (!text) return "";
      // 纯文案（不含任何表达式字符）原样返回——目录里可直接写中文标签。
      if (!/[$"'0-9()+\-*\/?:<>=!.&|[\]{}]/.test(text)) return expr;
      if (CAPABILITY_EXPR_BANNED.test(text)) throw new Error(`表达式含不允许的 token：${text}`);
      let ast = CAPABILITY_EXPR_CACHE.get(text);
      if (!ast) {
        ast = capabilityParseExpression(text);
        CAPABILITY_EXPR_CACHE.set(text, ast);
      }
      return capabilityEvalNode(ast, capabilityScope(scope));
    }

    function capabilityTokenizeExpression(text) {
      const tokens = [];
      let index = 0;
      while (index < text.length) {
        const ch = text[index];
        if (/\s/.test(ch)) { index += 1; continue; }
        if (ch === '"' || ch === "'") {
          const quote = ch;
          index += 1;
          let value = "";
          while (index < text.length && text[index] !== quote) {
            if (text[index] === "\\") {
              index += 1;
              const next = text[index];
              value += next === "n" ? "\n" : next === "t" ? "\t" : next;
            } else {
              value += text[index];
            }
            index += 1;
          }
          if (text[index] !== quote) throw new Error(`表达式字符串没有闭合：${text}`);
          index += 1;
          tokens.push({ type: "str", value });
          continue;
        }
        if (/[0-9]/.test(ch)) {
          let raw = "";
          while (index < text.length && /[0-9.]/.test(text[index])) { raw += text[index]; index += 1; }
          const value = Number(raw);
          if (!Number.isFinite(value)) throw new Error(`表达式数字不合法：${raw}`);
          tokens.push({ type: "num", value });
          continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
          let raw = "";
          while (index < text.length && /[A-Za-z0-9_$]/.test(text[index])) { raw += text[index]; index += 1; }
          tokens.push({ type: "id", value: raw });
          continue;
        }
        const three = text.slice(index, index + 3);
        if (three === "===" || three === "!==") {
          tokens.push({ type: "op", value: three });
          index += 3;
          continue;
        }
        const two = text.slice(index, index + 2);
        if (["==", "!=", ">=", "<=", "&&", "||"].includes(two)) {
          tokens.push({ type: "op", value: two });
          index += 2;
          continue;
        }
        if ("+-*/?:<>=!".includes(ch)) {
          tokens.push({ type: "op", value: ch });
          index += 1;
          continue;
        }
        if ("()[],.".includes(ch)) {
          tokens.push({ type: "punct", value: ch });
          index += 1;
          continue;
        }
        throw new Error(`表达式出现不认识的字符：${ch}（${text}）`);
      }
      tokens.push({ type: "eof", value: "" });
      return tokens;
    }

    function capabilityParseExpression(text) {
      const tokens = capabilityTokenizeExpression(text);
      let cursor = 0;
      const peek = () => tokens[cursor];
      const take = () => tokens[cursor++];
      const expect = (value) => {
        const token = take();
        if (!token || token.value !== value) throw new Error(`表达式缺少 ${value}：${text}`);
        return token;
      };

      function parsePrimary() {
        const token = take();
        if (token.type === "num" || token.type === "str") return { type: "lit", value: token.value };
        if (token.type === "id") {
          if (token.value === "true") return { type: "lit", value: true };
          if (token.value === "false") return { type: "lit", value: false };
          if (token.value === "null") return { type: "lit", value: null };
          if (token.value.startsWith("$")) {
            if (peek().value === "(") {
              take();
              const args = [];
              if (peek().value !== ")") {
                do {
                  args.push(parseTernary());
                } while (peek().value === "," && take());
              }
              expect(")");
              return { type: "call", name: token.value.slice(1), args };
            }
            return { type: "var", name: token.value.slice(1) };
          }
          if (peek().value === "(") throw new Error(`表达式只允许 $ 开头的白名单函数：${text}`);
          return { type: "var", name: token.value };
        }
        if (token.value === "(") {
          const inner = parseTernary();
          expect(")");
          return inner;
        }
        if (token.value === "[") {
          const items = [];
          if (peek().value !== "]") {
            do {
              items.push(parseTernary());
            } while (peek().value === "," && take());
          }
          expect("]");
          return { type: "array", items };
        }
        if (token.value === "!" || token.value === "-" || token.value === "+") {
          return { type: "unary", op: token.value, arg: parseUnary() };
        }
        throw new Error(`表达式意外的 token：${token.value}（${text}）`);
      }

      function parsePostfix() {
        let node = parsePrimary();
        for (;;) {
          if (peek().value === ".") {
            take();
            const property = take();
            if (property.type !== "id") throw new Error(`表达式成员名不合法：${text}`);
            node = { type: "member", object: node, property: property.value };
            continue;
          }
          if (peek().value === "[") {
            take();
            const index = parseTernary();
            expect("]");
            node = { type: "index", object: node, index };
            continue;
          }
          return node;
        }
      }

      function parseUnary() {
        const token = peek();
        if (token.value === "!" || token.value === "-" || token.value === "+") {
          take();
          return { type: "unary", op: token.value, arg: parseUnary() };
        }
        return parsePostfix();
      }

      function parseMul() {
        let node = parseUnary();
        while (peek().value === "*" || peek().value === "/") {
          const op = take().value;
          node = { type: "binary", op, left: node, right: parseUnary() };
        }
        return node;
      }

      function parseAdd() {
        let node = parseMul();
        while (peek().value === "+" || peek().value === "-") {
          const op = take().value;
          node = { type: "binary", op, left: node, right: parseMul() };
        }
        return node;
      }

      function parseCompare() {
        let node = parseAdd();
        while ([">", "<", ">=", "<="].includes(peek().value)) {
          const op = take().value;
          node = { type: "binary", op, left: node, right: parseAdd() };
        }
        return node;
      }

      function parseEquality() {
        let node = parseCompare();
        while (["===", "!==", "==", "!="].includes(peek().value)) {
          const op = take().value;
          node = { type: "binary", op, left: node, right: parseCompare() };
        }
        return node;
      }

      function parseAnd() {
        let node = parseEquality();
        while (peek().value === "&&") {
          take();
          node = { type: "logical", op: "&&", left: node, right: parseEquality() };
        }
        return node;
      }

      function parseOr() {
        let node = parseAnd();
        while (peek().value === "||") {
          take();
          node = { type: "logical", op: "||", left: node, right: parseAnd() };
        }
        return node;
      }

      function parseTernary() {
        const test = parseOr();
        if (peek().value !== "?") return test;
        take();
        const consequent = parseTernary();
        expect(":");
        const alternate = parseTernary();
        return { type: "cond", test, consequent, alternate };
      }

      const tree = parseTernary();
      if (peek().type !== "eof") throw new Error(`表达式有多余内容：${text}`);
      return tree;
    }

    const CAPABILITY_EXPR_FUNCTIONS = Object.freeze({
      count: capabilityCount,
      first: capabilityFirst,
      join: capabilityJoin,
      slice: capabilitySlice,
      eq: capabilityEq,
      round: capabilityRound,
      fixed: capabilityFixed,
      num: capabilityNum,
      time: capabilityTime,
    });

    function capabilityEvalNode(node, scope) {
      if (!node || typeof node !== "object") return node;
      if (node.type === "lit") return node.value;
      if (node.type === "var") return scope[node.name];
      if (node.type === "array") return node.items.map((item) => capabilityEvalNode(item, scope));
      if (node.type === "unary") {
        const value = capabilityEvalNode(node.arg, scope);
        if (node.op === "!") return !value;
        if (node.op === "-") return -Number(value);
        return Number(value);
      }
      if (node.type === "member") {
        const base = capabilityEvalNode(node.object, scope);
        return base === undefined || base === null ? undefined : base[node.property];
      }
      if (node.type === "index") {
        const base = capabilityEvalNode(node.object, scope);
        const index = capabilityEvalNode(node.index, scope);
        return base === undefined || base === null ? undefined : base[index];
      }
      if (node.type === "cond") {
        return capabilityEvalNode(node.test, scope)
          ? capabilityEvalNode(node.consequent, scope)
          : capabilityEvalNode(node.alternate, scope);
      }
      if (node.type === "logical") {
        const left = capabilityEvalNode(node.left, scope);
        if (node.op === "&&") return left ? capabilityEvalNode(node.right, scope) : left;
        return left ? left : capabilityEvalNode(node.right, scope);
      }
      if (node.type === "binary") {
        const left = capabilityEvalNode(node.left, scope);
        const right = capabilityEvalNode(node.right, scope);
        switch (node.op) {
          case "+":
            return (typeof left === "string" || typeof right === "string")
              ? String(left) + String(right)
              : Number(left) + Number(right);
          case "-": return Number(left) - Number(right);
          case "*": return Number(left) * Number(right);
          case "/": return Number(left) / Number(right);
          case ">": return left > right;
          case "<": return left < right;
          case ">=": return left >= right;
          case "<=": return left <= right;
          case "===": return left === right;
          case "!==": return left !== right;
          case "==": return left == right; // eslint-disable-line eqeqeq
          case "!=": return left != right; // eslint-disable-line eqeqeq
          default: throw new Error(`表达式运算符不支持：${node.op}`);
        }
      }
      if (node.type === "call") {
        const args = node.args.map((arg) => capabilityEvalNode(arg, scope));
        if (node.name === "map") {
          const items = Array.isArray(args[0]) ? args[0] : [];
          const inner = args[1];
          return items.map((row, index) => capabilityEval(inner, capabilityScope(scope, { row, index })));
        }
        const fn = CAPABILITY_EXPR_FUNCTIONS[node.name];
        if (!fn) throw new Error(`表达式函数不在白名单：${node.name}`);
        return fn(...args);
      }
      throw new Error(`表达式节点不支持：${node.type}`);
    }

    /** 渲染用求值：出错时回退，不让一条坏表达式掀掉整页。 */
    function capabilityValue(expr, scope, fallback = "") {
      try {
        const value = capabilityEval(expr, scope);
        return value === undefined || value === null ? fallback : value;
      } catch {
        return fallback;
      }
    }

    function capabilityWhen(expr, scope, fallback = false) {
      if (expr === undefined || expr === null || expr === "") return fallback;
      return Boolean(capabilityValue(expr, scope, fallback));
    }

    /**
     * 显示文案：目录里写成 `$...` 的当表达式；写成固定文案的（可能含 `:` `/` `·` 等符号）
     * 求值失败就原样显示，别让一条文案被表达式求值吞成空串。
     */
    function capabilityDisplay(expr, scope, fallback = "") {
      if (typeof expr !== "string") return expr === undefined || expr === null ? fallback : expr;
      const text = expr.trim();
      if (!text.startsWith("$") && !text.startsWith("\"") && !text.startsWith("'")) {
        const value = capabilityValue(expr, scope, undefined);
        const usable = (typeof value === "string" && value !== "")
          || (typeof value === "number" && Number.isFinite(value))
          || typeof value === "boolean";
        if (!usable) return expr;
        return value;
      }
      return capabilityValue(expr, scope, fallback);
    }

    // ── 路径 / 配置源 ─────────────────────────────────────────────────────────
    function capabilityPath(path) {
      if (Array.isArray(path)) return path.map(String);
      return String(path ?? "").split(".").map((part) => part.trim()).filter(Boolean);
    }

    function capabilityGet(root, path) {
      let cursor = root;
      for (const key of capabilityPath(path)) {
        if (cursor === undefined || cursor === null) return undefined;
        cursor = cursor[key];
      }
      return cursor;
    }

    function capabilitySet(root, path, value) {
      const keys = capabilityPath(path);
      if (!keys.length) return root;
      let cursor = root;
      for (let index = 0; index < keys.length - 1; index += 1) {
        const key = keys[index];
        if (!cursor[key] || typeof cursor[key] !== "object") cursor[key] = {};
        cursor = cursor[key];
      }
      cursor[keys[keys.length - 1]] = value;
      return root;
    }

    function capabilityClone(value) {
      if (value === undefined || value === null || typeof value !== "object") return value;
      if (typeof structuredClone === "function") {
        try { return structuredClone(value); } catch {}
      }
      return JSON.parse(JSON.stringify(value));
    }

    /** 设置项在草稿里的相对路径：schema 源剥掉命名空间前缀，action 源原样。 */
    function capabilityRelativePath(source, path) {
      const text = String(path ?? "");
      if (source && source.kind === "schema") {
        const prefix = String(source.prefix ?? "");
        return text.startsWith(prefix) ? text.slice(prefix.length) : text;
      }
      return text;
    }

    /** 页面级的设置区：有 page.settings 用它；否则取第一个带 settings 的页签。 */
    function capabilityPageSettings(entry) {
      const page = entry && entry.page ? entry.page : null;
      if (!page) return null;
      if (page.settings) return page.settings;
      for (const tab of page.tabs || []) {
        if (tab.settings) return tab.settings;
      }
      return null;
    }

    /** 按 source 从 model 取设置子树（草稿初值）。schema = unified 配置命名空间；action = 读结果里的键。 */
    function capabilitySettingsDraft(entry, model) {
      const settings = capabilityPageSettings(entry);
      const source = settings ? settings.source : null;
      if (!source) return null;
      if (source.kind === "schema") {
        const prefix = String(source.prefix ?? "").replace(/\.$/, "");
        const root = capabilityGet(model && model.config, prefix);
        return root && typeof root === "object" ? capabilityClone(root) : {};
      }
      if (source.kind === "action") {
        const root = capabilityGet(model, source.read || "config");
        return root && typeof root === "object" ? capabilityClone(root) : {};
      }
      return null;
    }

    function capabilityStampValue(entry, model) {
      const settings = capabilityPageSettings(entry);
      if (!settings || !settings.stamp) return null;
      return capabilityGet(model, settings.stamp);
    }

    function capabilitySettingValue(draft, source, path) {
      return capabilityGet(draft, capabilityRelativePath(source, path));
    }

    function capabilityIsBusy(busy, key) {
      if (!busy) return false;
      if (typeof busy === "string") return busy === key;
      if (Array.isArray(busy)) return busy.includes(key);
      if (typeof busy === "object") return Boolean(busy[key]);
      return false;
    }

    function capabilityDispatchFail(failure) {
      return {
        ok: false,
        code: failure.code || "CAPABILITY_ACTION_FAILED",
        error: failure.error || "操作失败",
        hint: failure.hint || "稍后重试；一直失败就看控制台日志里的 code。",
      };
    }

    // ── 扩展槽：filePath / dirPath（带 Browse）───────────────────────────────
    // 核心控件集不含文件选择器；它是一个扩展，注册在下面这张表里。
    const CAPABILITY_EXTENSION_CONTROLS = Object.freeze({
      filePath: Object.freeze({ mode: "file" }),
      dirPath: Object.freeze({ mode: "dir" }),
    });

    function capabilityPathControl(extension, item, value, onEdit) {
      return h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", flexWrap: "wrap", width: "100%" } },
        h("input", {
          className: "qbw-input", style: { flex: "1 1 240px" },
          value: String(value ?? ""), "data-cap-setting": item.path,
          onChange: (event) => onEdit(item, event.target.value),
        }),
        h(Browse, {
          mode: extension.mode,
          title: item.browseTitle || item.label,
          onPick: (picked) => onEdit(item, String(picked ?? "")),
        }));
    }

    function capabilitySelectOptions(item, value, model) {
      const options = [];
      const seen = new Set();
      for (const option of item.options || []) {
        const optionValue = String(option.value ?? "");
        const optionLabel = capabilityDisplay(option.label, model, optionValue);
        if (seen.has(optionValue)) continue;
        seen.add(optionValue);
        options.push(h("option", { key: optionValue, value: optionValue }, optionLabel));
      }
      const current = String(value ?? "");
      if (current && !seen.has(current)) {
        options.unshift(h("option", { key: current, value: current }, current));
      }
      return options;
    }

    // ── 设置区 ───────────────────────────────────────────────────────────────
    function capabilitySettingNode(item, context) {
      const { source, draft, model, onEdit, onAction, busy, entry } = context;
      const value = capabilitySettingValue(draft, source, item.path);
      const extension = CAPABILITY_EXTENSION_CONTROLS[item.kind];
      if (extension) return capabilityPathControl(extension, item, value, onEdit);
      if (item.kind === "readonly") {
        return h("span", { className: "qbw-hint", "data-cap-setting": item.path },
          capabilityValue(item.value, capabilityScope(model, { draft, value }), String(value ?? "—")));
      }
      if (item.kind === "switch") {
        return h("input", {
          className: "qbw-switch", type: "checkbox",
          checked: value !== false, "data-cap-setting": item.path,
          onChange: (event) => onEdit(item, event.target.checked),
        });
      }
      if (item.kind === "number") {
        const scale = Number(item.scale) || 0;
        const shown = scale ? Math.round((Number(value) || 0) / scale) : (Number(value) || 0);
        return h("input", {
          className: "qbw-input", type: "number", min: item.min, max: item.max, step: item.step,
          style: { maxWidth: "120px" }, value: shown, "data-cap-setting": item.path,
          onChange: (event) => {
            const next = Number(event.target.value);
            onEdit(item, Number.isFinite(next) ? (scale ? next * scale : next) : 0);
          },
        });
      }
      if (item.kind === "select") {
        return h("select", {
          className: "qbw-select", value: String(value ?? ""), "data-cap-setting": item.path,
          onChange: (event) => onEdit(item, event.target.value),
        }, ...capabilitySelectOptions(item, value, capabilityScope(model, { draft })));
      }
      if (item.kind === "button") {
        const key = `${entry.id}/${item.action}`;
        return h(Btn, {
          kind: item.kindStyle || "qbw-btn3", "data-cap-action": key,
          disabled: capabilityIsBusy(busy, key) || capabilityWhen(item.disabled, capabilityScope(model, { draft, value }), false),
          onClick: () => onAction(item.action, capabilityActionArgs(item.args, capabilityScope(model, { draft, value }))),
        }, capabilityIsBusy(busy, key) ? (item.busyLabel || item.label) : (item.label || "执行"));
      }
      // 默认按文本输入（未知 kind 不抛错；目录校验由测试 C6' 兜底）。
      return h("input", {
        className: "qbw-input", style: { width: "100%" },
        value: String(value ?? ""), "data-cap-setting": item.path,
        onChange: (event) => onEdit(item, event.target.value),
      });
    }

    /** 设置区底部的按钮行（试听/测试/深度听懂等）：动作键由 entry.id 派生。 */
    function capabilitySettingsActionsNode(actions, context) {
      const scope = capabilityScope(context.model, { draft: context.draft });
      return (actions || [])
        .filter((action) => capabilityWhen(action.when, scope, true))
        .map((action) => {
          const key = `${context.entry.id}/${action.action}`;
          return h(Btn, {
            key: action.action,
            kind: action.kind || "qbw-btn2",
            "data-cap-action": key,
            disabled: capabilityIsBusy(context.busy, key) || capabilityWhen(action.disabled, scope, false),
            onClick: () => context.onAction(action.action, capabilityActionArgs(action.args, scope)),
          }, capabilityIsBusy(context.busy, key) ? (action.busyLabel || action.label) : action.label);
        });
    }

    function capabilitySettingsNode(context, fragment) {
      const { entry, model, draft, dirty, saving, onEdit, onSave } = context;
      const owner = fragment || (entry && entry.page) || null;
      const settings = owner ? owner.settings : null;
      if (!settings || !Array.isArray(settings.items) || !settings.items.length) return null;
      if (!settings.source) {
        return h("div", { className: "qbw-card" },
          h("div", { className: "qbw-err" }, "这个能力的设置源没有登记"),
          h("div", { className: "qbw-hint" }, "目录 page.settings.source 只允许 schema / action 两种。"));
      }
      const section = settings.section || {};
      const scope = capabilityScope(model, { draft, dirty });
      const rowNodes = [];
      let currentGroup = "";
      for (const item of settings.items) {
        if (item.group && item.group !== currentGroup) {
          currentGroup = item.group;
          rowNodes.push(h("div", { className: "qbw-label", key: `group-${item.group}`, style: { marginTop: "var(--qbw-space-3)" } }, item.group));
        }
        rowNodes.push(h(Row, {
          key: item.path,
          label: item.label,
          hint: capabilityValue(item.hint, scope, item.hint || ""),
          badge: item.badge ? capabilityValue(item.badge, scope, "") : null,
        }, capabilitySettingNode(item, {
          source: settings.source, draft, model, onEdit,
          onAction: context.onAction, busy: context.busy, entry,
        })));
      }
      const footer = settings.footer || {};
      const footerActions = capabilitySettingsActionsNode(footer.actions, context);
      const footerTitle = footer.title
        ? h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-3)" } },
          String(capabilityValue(footer.title, scope, "")))
        : null;
      const footerNotices = (footer.notices || [])
        .filter((notice) => capabilityWhen(notice.when, scope, true))
        .map((notice, index) => h("div", { className: "qbw-hint", key: `notice-${index}`, style: { marginTop: "var(--qbw-space-2)" } },
          capabilityValue(notice.text, scope, "")));
      const audio = footer.audio && capabilityWhen(footer.audio.when, scope, false)
        ? h("audio", {
          className: "qbw-music-audio", controls: true, preload: "none",
          src: String(capabilityValue(footer.audio.src, scope, "")),
        })
        : null;
      const body = h("div", null,
        h("div", { className: "qbw-rows" }, ...rowNodes),
        footerTitle,
        footerActions.length ? h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } }, ...footerActions) : null,
        ...footerNotices,
        audio);
      const scrollBody = Number(settings.maxHeight) > 0
        ? h(ScrollBox, { maxHeight: Number(settings.maxHeight) }, body)
        : body;
      // P64-R8：保存/重新读取进卡头（「保存/已保存」不再单独占一行；规则见 docs/UI-GEN3-DESIGN.md §3.3）。
      const saveActions = h("span", { className: "qbw-cap-settings-actions" },
        h(Btn, {
          key: "save",
          kind: dirty || saving ? "" : "qbw-btn3",
          "data-cap-save": entry.id,
          onClick: onSave,
          disabled: saving || !dirty,
        }, saving ? "保存中…" : dirty ? "保存" : "已保存"),
        settings.reset
          ? h(Btn, {
            key: "reset",
            kind: "qbw-btn2", "data-cap-reset": entry.id,
            disabled: saving || !dirty,
            onClick: () => context.onReset(),
          }, "重新读取")
          : null);
      return h(CollapsibleCard, {
        id: `${entry.id}-settings${fragment && fragment.id ? `-${fragment.id}` : ""}`,
        title: section.title || "设置",
        summary: section.summary || "",
        help: section.help || undefined,
        defaultCollapsed: section.defaultCollapsed === true,
        className: "qbw-card",
        "data-cap-section": "settings",
        "data-cap-tab-section": fragment && fragment.id ? fragment.id : undefined,
        actions: saveActions,
      },
        scrollBody,
        dirty ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "有改动还没保存") : null);
    }

    // ── 列表区 ───────────────────────────────────────────────────────────────
    /** 行徽标：catalog 里的静态徽标（可带 when）与数据行自带的徽标（接线派生，如标签/合集）分开返回。 */
    function capabilityRowBadgeNodes(rowConfig, rowScope) {
      const statics = [];
      for (const badge of (rowConfig && Array.isArray(rowConfig.badges) ? rowConfig.badges : [])) {
        if (!capabilityWhen(badge.when, rowScope, true)) continue;
        statics.push(h("span", { className: `qbw-badge ${badge.tone || ""}`.trim(), key: `s-badge-${badge.text}` }, badge.text));
      }
      return statics;
    }

    /** 数据行徽标分两处：title=true 的放标题行，其余放副标题之后（同旧页的徽标位置）。 */
    function capabilityRowDynamicBadgeNodes(dataRow, rowScope, place) {
      const dynamics = dataRow && Array.isArray(dataRow.badges) ? dataRow.badges : [];
      const nodes = [];
      dynamics.forEach((badge, index) => {
        if (!badge) return;
        const inTitle = badge.title === true;
        if ((place === "title") !== inTitle) return;
        if (!capabilityWhen(badge.when, rowScope, true)) return;
        nodes.push(h("span", {
          className: `qbw-badge ${badge.tone || ""}`.trim(), key: `d-badge-${place}-${index}`,
        }, String(capabilityDisplay(badge.text === undefined || badge.text === null ? "" : badge.text, rowScope, ""))));
      });
      return nodes;
    }

    function capabilityActionArgs(args, scope) {
      const payload = {};
      if (!args || typeof args !== "object") return payload;
      for (const [key, value] of Object.entries(args)) {
        if (typeof value !== "string") { payload[key] = value; continue; }
        // 表达式求不出值时不要回退成「$form.xxx 字面量」——那会被后端当成真值；
        // 目录里的纯文案（不含 $）仍原样透传。
        payload[key] = capabilityValue(value, scope, value.trim().startsWith("$") ? "" : value);
      }
      return payload;
    }

    function capabilityListRows(list, model) {
      if (!list || typeof list !== "object") return null;
      if (list.from) return capabilityValue(list.from, model, []);
      return Array.isArray(list.items) ? list.items : null;
    }

    /** 列表的搜索/来源筛选（音乐曲库用）：只过滤展示，不写数据。 */
    function capabilityListFilter(list, context) {
      return (context && context.listFilters ? context.listFilters[list.id] : null) || {};
    }

    function capabilityApplyListFilter(list, rows, context) {
      if (!Array.isArray(rows) || !list || !list.filter) return rows;
      // remote：筛选条件交给接口（搜索框/下拉会带 query 重新 GET），这里不再二次过滤。
      if (list.filter.remote === true) return rows;
      const filter = capabilityListFilter(list, context);
      let out = rows;
      const kindField = list.filter.kindField;
      if (kindField && filter.kind) out = out.filter((row) => String((row && row[kindField]) ?? "") === String(filter.kind));
      const query = String(filter.q || "").trim().toLowerCase();
      if (query) {
        const fields = Array.isArray(list.filter.fields) ? list.filter.fields : [];
        out = out.filter((row) => fields.some((field) => String((row && row[field]) ?? "").toLowerCase().includes(query)));
      }
      return out;
    }

    /** 列表的加载/错误提示（可选）：文案与旧页逐字对齐，soft 走 hint 不报红。 */
    function capabilityListStatusNode(list, context) {
      const status = list.status;
      if (!status) return null;
      const scope = capabilityScope(context.model, { draft: context.draft });
      const nodes = [];
      const error = status.error;
      if (error && capabilityWhen(error.when, scope, false)) {
        const errorText = String(capabilityValue(error.error, scope, ""));
        const hintText = errorText ? String(capabilityValue(error.hint, scope, "")) : "";
        const soft = capabilityWhen(error.soft, scope, false);
        nodes.push(h("div", {
          className: soft ? "qbw-hint" : "qbw-err", key: "error",
        }, `${errorText}${hintText ? `：${hintText}` : ""}`));
      }
      const loading = status.loading;
      if (loading && capabilityWhen(loading.when, scope, false)) {
        nodes.push(h("div", { className: "qbw-hint", key: "loading" },
          String(capabilityValue(loading.text, scope, "正在读取…"))));
      }
      return nodes.length
        ? h("div", { className: "qbw-cap-list-status" }, ...nodes)
        : null;
    }

    function capabilityListRefreshNode(list, context) {
      if (!list || !list.refresh) return null;
      const refreshKey = `${context.entry.id}/refresh`;
      return h(Btn, {
        kind: "qbw-btn3",
        "data-cap-refresh": list.id,
        disabled: !context.onRefresh || capabilityIsBusy(context.busy, refreshKey),
        onClick: () => { if (typeof context.onRefresh === "function") context.onRefresh("list"); },
      }, capabilityIsBusy(context.busy, refreshKey) ? (list.refresh.busyLabel || list.refresh.label) : list.refresh.label);
    }

    function capabilityListToolbarNode(list, context, filter) {
      const toolbar = list && list.toolbar;
      if (!toolbar) return null;
      const query = filter && filter.q ? String(filter.q) : "";
      const selects = toolbar.selects
        ? toolbar.selects
        : (toolbar.select ? [{ key: "kind", options: toolbar.select.options }] : []);
      const selectNodes = selects.map((select) => {
        const filterKey = select.key || "kind";
        const value = filter && filter[filterKey] ? String(filter[filterKey]) : "";
        const staticOptions = (select.options || []).map((option) => ({
          value: option.value === undefined || option.value === null ? "" : option.value,
          label: option.label,
        }));
        const dynamicOptions = select.optionsFrom ? capabilityValue(select.optionsFrom, context.model, []) : [];
        const allOptions = [
          ...staticOptions,
          ...(Array.isArray(dynamicOptions) ? dynamicOptions : []),
        ];
        return h("select", {
          key: `select-${filterKey}`,
          className: "qbw-select", value,
          "data-cap-list-filter": `${list.id}:${filterKey}`,
          onChange: (event) => context.onListFilter(list.id, { [filterKey]: event.target.value }),
        }, allOptions.map((option) => h("option", {
          key: String(option.value === undefined || option.value === null ? "" : option.value),
          value: String(option.value === undefined || option.value === null ? "" : option.value),
        }, String(capabilityDisplay(option.label, context.model, String(option.value ?? ""))))));
      });
      return h("div", { className: `qbw-music-toolbar ${toolbar.className || ""}`.trim() },
        toolbar.search
          ? h("input", {
            className: "qbw-input", placeholder: toolbar.search.placeholder || "",
            value: query,
            "data-cap-list-filter": `${list.id}:q`,
            onChange: (event) => context.onListFilter(list.id, { q: event.target.value }),
          })
          : null,
        ...selectNodes,
        capabilityListRefreshNode(list, context));
    }

    function capabilityListRowKey(row, index) {
      const raw = row && (row.id ?? row.sourceId ?? row.title);
      return String(raw === undefined || raw === null || raw === "" ? index : raw);
    }

    /** 行封面（可选）：沿用 catalog 给的 class（视频片库/高光），渲染器不认识业务。 */
    function capabilityListRowCoverNode(list, rowScope) {
      const cover = list.row && list.row.cover;
      if (!cover) return null;
      const src = String(capabilityValue(cover.src, rowScope, ""));
      const fallback = String(capabilityValue(cover.fallback, rowScope, ""));
      return h("div", { className: cover.className || "qbw-cap-cover", key: "cover" },
        src
          ? h("img", {
            src, alt: String(capabilityValue(cover.alt, rowScope, "")),
            loading: cover.loading || "lazy",
          })
          : h("span", null, fallback));
    }

    /** 行内编辑（可选）：点行内按钮进入，输入 -> 保存/取消；保存动作走注册表。 */
    function capabilityListInlineNode(list, rowKey, context) {
      const config = list.inlineEdit;
      const state = context.inline;
      if (!config || !state || String(state.rowKey) !== String(rowKey)) return null;
      const mode = (config.modes || []).find((item) => item.id === state.modeId) || {};
      return h("div", { className: "qbw-cap-inline", "data-cap-inline": rowKey },
        h("input", {
          className: "qbw-input", value: String(context.inlineText === undefined ? "" : context.inlineText),
          autoComplete: "off", placeholder: mode.placeholder || "",
          "data-cap-inline-input": rowKey,
          onChange: (event) => { context.onInlineChange(event.target.value); },
        }),
        h(Btn, {
          kind: "qbw-btn3", "data-cap-inline-save": rowKey,
          disabled: capabilityIsBusy(context.busy, `${context.entry.id}/inline`),
          onClick: () => { context.onInlineSave(); },
        }, capabilityIsBusy(context.busy, `${context.entry.id}/inline`) ? (mode.savingLabel || "保存中…") : (mode.saveLabel || "保存")),
        h(Btn, {
          kind: "qbw-btn3", "data-cap-inline-cancel": rowKey,
          onClick: () => { context.onInlineCancel(); },
        }, mode.cancelLabel || "取消"));
    }

    /** 二次确认（可选）：先亮文案 + 取消/确认，确认才走动作（危险操作标 danger）。 */
    function capabilityListConfirmNode(list, rowKey, context) {
      const state = context.confirm;
      if (!state || String(state.rowKey) !== String(rowKey)) return null;
      return h("div", { className: "qbw-cap-confirm", "data-cap-confirm": rowKey },
        h("span", { className: "qbw-hint" }, state.text || ""),
        h(Btn, {
          kind: "qbw-btn3", "data-cap-confirm-cancel": rowKey,
          onClick: () => { context.onConfirmCancel(); },
        }, state.cancelLabel || "取消"),
        h(Btn, {
          kind: state.danger ? "qbw-btn2 danger" : "qbw-btn2", "data-cap-confirm-ok": rowKey,
          onClick: () => { context.onConfirmRun(); },
        }, state.confirmLabel || "确认"));
    }

    function capabilityListButtonNode(button, rowScope, rowKey, context) {
      const { entry, busy, onAction, onEdit } = context;
      const key = `${entry.id}/${button.action || button.inline || (button.edit && button.edit.path) || "edit"}`;
      const disabled = capabilityIsBusy(busy, key) || capabilityWhen(button.disabled, rowScope, false);
      if (button.href !== undefined) {
        const href = String(capabilityValue(button.href, rowScope, ""));
        if (!href) return null;
        return h("a", {
          key: `href:${key}`, className: `qbw-btn ${button.kind || "qbw-btn3"}`,
          href, target: button.target || "_blank", rel: "noreferrer",
        }, button.label);
      }
      const args = capabilityActionArgs(button.args, rowScope);
      const editPath = button.edit ? String(capabilityValue(button.edit.path, rowScope, button.edit.path)) : "";
      return h(Btn, {
        key: button.action || button.inline || `edit:${editPath}`,
        kind: button.kind || "qbw-btn3",
        title: button.title || undefined,
        "data-cap-action": button.action ? key : undefined,
        "data-cap-edit": button.edit ? editPath : undefined,
        "data-cap-inline": button.inline || undefined,
        disabled,
        onClick: () => {
          if (button.inline) {
            if (typeof context.onInlineStart === "function") context.onInlineStart(rowKey, button.inline, rowScope);
            return;
          }
          if (button.confirm) {
            if (typeof context.onConfirmStart === "function") {
              context.onConfirmStart(rowKey, {
                action: button.action,
                args,
                key,
                text: String(capabilityValue(button.confirm.text, rowScope, "")),
                confirmLabel: button.confirm.confirmLabel,
                cancelLabel: button.confirm.cancelLabel,
                danger: button.confirm.danger === true,
              });
            }
            return;
          }
          if (button.edit) {
            if (typeof onEdit !== "function") return;
            onEdit({ kind: "edit", path: editPath }, capabilityValue(button.edit.value, rowScope, undefined));
            return;
          }
          onAction(button.action, args);
        },
      }, capabilityIsBusy(busy, key) ? (button.busyLabel || button.label) : button.label);
    }

    function capabilityListRowNodes(list, context, withButtons) {
      const { model } = context;
      const rows = capabilityApplyListFilter(list, capabilityListRows(list, model), context);
      if (!Array.isArray(rows) || !rows.length) return null;
      return h("div", { className: "qbw-list" }, rows.map((row, index) => {
        const rowScope = capabilityScope(model, { row, index, draft: context.draft });
        const rowKey = capabilityListRowKey(row, index);
        const rowConfig = list.row || {};
        const title = capabilityValue(rowConfig.title, rowScope, "—");
        const sub = capabilityValue(rowConfig.sub, rowScope, "");
        const note = capabilityValue(rowConfig.note, rowScope, "");
        const extraNotes = (rowConfig.notes || [])
          .filter((item) => capabilityWhen(item.when, rowScope, true))
          .map((item) => ({
            text: String(capabilityValue(item.text, rowScope, "")),
            className: item.className || rowConfig.noteClassName || "qbw-hint",
          }))
          .filter((item) => item.text);
        const trailing = rowConfig.trailingFrom ? capabilityValue(rowConfig.trailingFrom, rowScope, []) : [];
        const staticBadges = capabilityRowBadgeNodes(rowConfig, rowScope);
        const dynamicTitleBadges = capabilityRowDynamicBadgeNodes(row, rowScope, "title");
        const dynamicBadges = capabilityRowDynamicBadgeNodes(row, rowScope, "body");
        const badgeFirst = rowConfig.badgePosition === "title";
        return h("div", {
          className: `qbw-item ${rowConfig.className || ""}`.trim(),
          key: rowKey, "data-cap-row": rowKey,
        },
          capabilityListRowCoverNode(list, rowScope),
          h("div", { className: rowConfig.mainClassName || "", style: { minWidth: 0, flex: "1 1 180px" } },
            h("div", { className: rowConfig.titleClassName || "", style: { fontWeight: 600 } },
              title, ...(badgeFirst ? staticBadges : []), ...dynamicTitleBadges),
            sub ? h("div", { className: rowConfig.subClassName || "qbw-hint" }, sub) : null,
            note ? h("div", { className: rowConfig.noteClassName || "qbw-hint" }, note) : null,
            ...extraNotes.map((item, noteIndex) => h("div", {
              className: item.className, key: `note-${noteIndex}`,
            }, item.text)),
            capabilityListInlineNode(list, rowKey, context)),
          ...(badgeFirst ? [] : staticBadges),
          ...dynamicBadges,
          ...(withButtons
            ? (list.buttons || [])
              .filter((button) => capabilityWhen(button.when, rowScope, true))
              .map((button) => capabilityListButtonNode(button, rowScope, rowKey, context))
            : []),
          ...(Array.isArray(trailing) ? trailing : []).filter((item) => capabilityWhen(item.when, rowScope, true))
            .map((item, trailIndex) => (item.kind === "badge"
              ? capabilityBadgeNode({ text: item.text, tone: item.tone }, rowScope, `trail-${trailIndex}`)
              : h("span", { className: "qbw-hint", key: `trail-${trailIndex}` },
                String(capabilityValue(item.text, rowScope, ""))))),
          capabilityListConfirmNode(list, rowKey, context));
      }));
    }

    /**
     * 列表空态（P64-R8）：标题 + 「什么时候会有」。
     * 目录写了 `emptyDescription` 就用；没写时给两句中性兜底——不再落到「还没有数据」这种
     * 没有下文的占位句（规则见 docs/UI-TEXT-RULES.md §1 与 UI-GEN3-DESIGN §3.3 第六条）。
     */
    function capabilityEmptyListNode(list) {
      const title = list.empty || "还没有内容";
      const when = list.emptyDescription
        || (list.from
          ? "列表来自本机状态；先点卡片右上角「刷新」，仍为空说明还没有内容。"
          : "这一类数据还没有接入；接入后会自动显示在这里。");
      return h(EmptyState, { title, when });
    }

    function capabilityButtonListNode(list, context) {
      const nodes = capabilityListRowNodes(list, context, true);
      return nodes || capabilityEmptyListNode(list);
    }

    function capabilityReadonlyListNode(list, context) {
      const nodes = capabilityListRowNodes(list, context, false);
      return nodes || capabilityEmptyListNode(list);
    }

    function capabilitySelectListNode(list, context) {
      const { source, draft, model, onEdit } = context;
      const items = Array.isArray(list.items) ? list.items : [];
      const valuePath = list.valuePath || list.id;
      const dynamicRows = list.optionsFrom ? capabilityValue(list.optionsFrom, model, []) : [];
      return h("div", { className: "qbw-list" }, items.map((item) => {
        const value = capabilityGet(draft, `${valuePath}.${item.id}`);
        const options = capabilitySelectOptions(list, value, capabilityScope(model, { draft }));
        for (const row of Array.isArray(dynamicRows) ? dynamicRows : []) {
          const rowScope = capabilityScope(model, { row, draft });
          const optionValue = String(capabilityValue(list.optionValue || "$row.id", rowScope, ""));
          const optionLabel = String(capabilityValue(list.optionLabel || "$row.id", rowScope, optionValue));
          if (!optionValue) continue;
          options.push(h("option", { key: optionValue, value: optionValue }, optionLabel));
        }
        return h(Row, { key: item.id, label: item.label, hint: item.hint || "" },
          h("select", {
            className: "qbw-select", value: String(value ?? ""), "data-cap-list": list.id,
            "data-cap-item": item.id,
            onChange: (event) => onEdit({ kind: "select", path: `${valuePath}.${item.id}` }, event.target.value),
          }, ...options));
      }));
    }

    function capabilityToggleListNode(list, context) {
      const { draft, onEdit } = context;
      const items = Array.isArray(list.items) ? list.items : [];
      const valuePath = list.valuePath || list.id;
      const ratePath = list.ratePath || "";
      return h("div", { className: "qbw-list" }, items.map((item) => {
        const checked = capabilityGet(draft, `${valuePath}.${item.id}`) !== false;
        const rateValue = ratePath ? capabilityGet(draft, `${ratePath}.${item.id}`) : undefined;
        const rateNode = ratePath && item.rate !== false
          ? h("label", { className: "qbw-hint", style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-1)" } },
            list.rateLabel || "",
            h("input", {
              className: "qbw-input", type: "number", min: list.rateMin, max: list.rateMax,
              style: { width: "70px" }, value: Number(rateValue) || 0, "data-cap-rate": item.id,
              onChange: (event) => onEdit(
                { kind: "number", path: `${ratePath}.${item.id}` },
                Number(event.target.value) || 0,
              ),
            }),
            list.rateUnit || "")
          : (item.rate === false ? h("span", { className: "qbw-badge ok" }, item.badge || "优先") : null);
        return h(Row, { key: item.id, label: item.label, hint: item.priority || "" },
          h("label", { className: "qbw-hint", style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-1)" } },
            h("input", {
              className: "qbw-switch", type: "checkbox", checked,
              "data-cap-item": item.id,
              onChange: (event) => onEdit({ kind: "switch", path: `${valuePath}.${item.id}` }, event.target.checked),
            }),
            "可调用"),
          rateNode);
      }));
    }

    function capabilityListBodyNode(list, context) {
      const rows = capabilityApplyListFilter(list, capabilityListRows(list, context.model), context);
      const scope = capabilityScope(context.model, { draft: context.draft });
      const loadingNow = list.status && list.status.loading
        ? capabilityWhen(list.status.loading.when, scope, false)
        : false;
      let content = null;
      if (list.kind === "select-list") content = capabilitySelectListNode(list, context);
      else if (list.kind === "toggle-list") content = capabilityToggleListNode(list, context);
      else if (list.kind === "button-list") content = capabilityButtonListNode(list, context);
      else if (list.kind === "readonly-table") content = capabilityReadonlyListNode(list, context);
      else content = h(EmptyState, {
        title: "不支持的列表类型",
        when: "刷新页面或检查能力目录后重试；原始类型：" + String(list.kind || "空"),
      });
      // 正在读且没有旧行：只显示「正在读…」，不先闪一次空态（同旧页）。
      if (loadingNow && (!Array.isArray(rows) || !rows.length)) content = null;
      const notice = list.notice ? String(capabilityValue(list.notice, context.model, "")) : "";
      const toolbarNode = capabilityListToolbarNode(list, context, capabilityListFilter(list, context));
      const scrollBody = content
        ? (Number(list.maxHeight) > 0 ? h(ScrollBox, { maxHeight: Number(list.maxHeight) }, content) : content)
        : null;
      return h("div", { className: `qbw-v3-capability-list-body ${list.bodyClassName || ""}`.trim() },
        toolbarNode,
        ...capabilityResultsNode(list.body || [], context),
        capabilityListStatusNode(list, context),
        scrollBody,
        notice ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, notice) : null);
    }

    function capabilityListCount(list, context) {
      const rows = capabilityApplyListFilter(list, capabilityListRows(list, context.model), context);
      return list.kind === "select-list" || list.kind === "toggle-list"
        ? (Array.isArray(list.items) ? list.items.length : 0)
        : (Array.isArray(rows) ? rows.length : 0);
    }

    function capabilityListNode(list, context) {
      const rows = capabilityListRows(list, context.model);
      // 目录只登记了结构、还没登记数据源的列表（视频页本轮不迁）不渲染空卡——
      // 比「看起来是空的」诚实；等迁移那页时再补 from。
      if (rows === null && !Array.isArray(list.items)) return null;
      // 有 toolbar 的列表（音乐曲库）把刷新放进工具栏，和旧页一致；否则放卡片头。
      const refresh = list.toolbar ? null : capabilityListRefreshNode(list, context);
      return h(CollapsibleCard, {
        id: `${context.entry.id}-list-${list.id}`,
        title: list.label || list.id,
        count: capabilityListCount(list, context),
        summary: String(capabilityValue(list.hint, context.model, list.hint || "")),
        help: list.help || undefined,
        defaultCollapsed: list.defaultCollapsed === true,
        className: `qbw-card ${list.className || ""}`.trim(),
        "data-cap-list": list.id,
        actions: refresh,
      }, capabilityListBodyNode(list, context));
    }

    /** 同组列表（音乐「曲库 + 最近听懂」）合成一张折叠卡，保留各自的小标题。 */
    function capabilityListsNodes(lists, context) {
      const groups = [];
      const byId = new Map();
      for (const list of lists) {
        const rows = capabilityListRows(list, context.model);
        if (rows === null && !Array.isArray(list.items)) continue;
        const group = list.group || null;
        if (!group) {
          groups.push({ standalone: list });
          continue;
        }
        let card = byId.get(group.id);
        if (!card) {
          card = { group, blocks: [] };
          byId.set(group.id, card);
          groups.push(card);
        }
        card.blocks.push(list);
      }
      return groups.map((item) => {
        if (item.standalone) return capabilityListNode(item.standalone, context);
        const card = item.group;
        const blocks = item.blocks.map((list) => h("div", { key: list.id, "data-cap-list": list.id },
          h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-3)" } }, list.label || list.id,
            list.badge ? h("span", { className: "qbw-badge" }, String(capabilityValue(list.badge, context.model, ""))) : null),
          capabilityListBodyNode(list, context)));
        return h(CollapsibleCard, {
          id: `${context.entry.id}-group-${card.id}`,
          title: card.title || card.id,
          count: item.blocks.reduce((total, list) => total + capabilityListCount(list, context), 0),
          summary: card.summary || "",
          defaultCollapsed: card.defaultCollapsed === true,
          className: "qbw-card",
          "data-cap-list-group": card.id,
        }, ...blocks);
      }).filter(Boolean);
    }

    /** 通用面板：折叠卡里放只读行 / 动作按钮 / 提示（音乐的服务、标签、深度控制）。 */
    function capabilityPanelActionNode(action, context) {
      const scope = capabilityScope(context.model, { draft: context.draft });
      if (action.kind === "refresh") {
        return h(Btn, {
          key: "refresh", kind: "qbw-btn2", "data-cap-refresh": "panel",
          disabled: !context.onRefresh || capabilityIsBusy(context.busy, `${context.entry.id}/refresh`),
          onClick: () => { if (typeof context.onRefresh === "function") context.onRefresh("panel"); },
        }, capabilityIsBusy(context.busy, `${context.entry.id}/refresh`)
          ? (action.busyLabel || action.label || "刷新中…")
          : (action.label || "刷新"));
      }
      if (action.kind === "save") {
        return h(Btn, {
          key: "save", kind: "qbw-btn2", "data-cap-save-panel": context.entry.id,
          disabled: context.saving || !context.dirty,
          onClick: context.onSave,
        }, context.saving ? "保存中…" : (action.label || "保存设置"));
      }
      if (action.kind === "nav") {
        return h(Btn, {
          key: `nav-${action.tab || action.label}`, kind: "qbw-btn3", "data-cap-nav": action.tab || "",
          onClick: () => { if (typeof context.onNavigate === "function") context.onNavigate(action.tab); },
        }, action.label || "打开");
      }
      const key = `${context.entry.id}/${action.action}`;
      return h(Btn, {
        key: action.action,
        kind: action.kindStyle || "qbw-btn3",
        "data-cap-action": key,
        disabled: capabilityIsBusy(context.busy, key) || capabilityWhen(action.disabled, scope, false),
        onClick: () => context.onAction(action.action, capabilityActionArgs(action.args, scope)),
      }, capabilityIsBusy(context.busy, key) ? (action.busyLabel || action.label) : action.label);
    }

    function capabilityPanelNode(panel, context) {
      const { model, entry } = context;
      const blocks = (panel.body || []).map((block, blockIndex) => {
        if (block.kind === "rows") {
          const rows = capabilityValue(block.from, model, []);
          if (!Array.isArray(rows) || !rows.length) {
            return block.empty
              ? h(EmptyState, {
                key: `empty-${blockIndex}`,
                title: block.empty,
                when: block.emptyDescription || "",
              })
              : null;
          }
          return h("div", { className: "qbw-list", key: `rows-${blockIndex}` }, rows.map((row, index) => {
            const rowScope = capabilityScope(model, { row, index, draft: context.draft });
            const sub = capabilityValue(block.sub || "$row.sub", rowScope, "");
            const rowBadges = (row && Array.isArray(row.badges) ? row.badges : ((row && row.badge) ? [row.badge] : []));
            const badgeItems = rowBadges.map((badge, badgeIndex) => {
              const isObject = Boolean(badge && typeof badge === "object");
              const node = isObject
                ? capabilityBadgeNode({ text: badge.text, tone: badge.tone }, rowScope, `badge-${badgeIndex}`)
                : h("span", { className: "qbw-badge", key: `badge-${badgeIndex}` }, String(capabilityDisplay(badge, rowScope, "")));
              const inTitle = isObject ? badge.title === true : block.badgePosition === "title";
              return { node, inTitle };
            }).filter((item) => item.node);
            return h("div", { className: "qbw-item", key: blockIndex + "-" + index, "data-cap-row": `${panel.id}-${index}` },
              h("div", { style: { minWidth: 0, flex: "1 1 180px" } },
                h("div", { style: { fontWeight: 600 } },
                  capabilityValue(block.title || "$row.title", rowScope, "—"),
                  ...badgeItems.filter((item) => item.inTitle).map((item) => item.node)),
                sub ? h("div", { className: "qbw-hint" }, sub) : null),
              ...badgeItems.filter((item) => !item.inTitle).map((item) => item.node));
          }));
        }
        if (block.kind === "notes") {
          const noteScope = capabilityScope(model, { draft: context.draft });
          return h("div", { key: `notes-${blockIndex}` },
            (block.items || [])
              .filter((note) => capabilityWhen(note.when, noteScope, true))
              .map((note, index) => h("div", {
                className: "qbw-hint", key: index, style: { marginTop: "var(--qbw-space-1)" },
              }, String(capabilityValue(note.text, noteScope, "")))));
        }
        if (block.kind === "actions") {
          return h("div", { className: "qbw-actions", key: `actions-${blockIndex}`, style: { marginTop: "var(--qbw-space-2)" } },
            ...(block.actions || []).map((action) => capabilityPanelActionNode(action, context)));
        }
        return null;
      }).filter(Boolean);
      if (!blocks.length) return null;
      const body = Number(panel.maxHeight) > 0
        ? h(ScrollBox, { maxHeight: Number(panel.maxHeight) }, ...blocks)
        : h("div", null, ...blocks);
      return h(CollapsibleCard, {
        id: `${entry.id}-panel-${panel.id}`,
        title: panel.title || panel.id,
        summary: panel.summary || "",
        defaultCollapsed: panel.defaultCollapsed === true,
        className: "qbw-card",
        "data-cap-panel": panel.id,
      }, body);
    }

    function capabilityLeaseLeft(untilMs) {
      const left = Number(untilMs) - Date.now();
      if (!Number.isFinite(left) || left <= 0) return "";
      if (left >= 60000) return `剩约 ${Math.ceil(left / 60000)} 分钟`;
      return `剩约 ${Math.max(1, Math.ceil(left / 1000))} 秒`;
    }

    /** 通用 GPU 条（与视频/音乐共用的 sharedStatus.gpu 同形）；信息项与 VideoGpuStrip 逐条对齐。 */
    function capabilityGpuExtraNode(extra, context) {
      const { entry, model, busy, onLeaseRelease } = context;
      const info = capabilityValue(extra.source || "$gpu", model, {}) || {};
      const lease = info.lease || {};
      const ollama = info.ollama || {};
      const loaded = Array.isArray(ollama.loaded) ? ollama.loaded : [];
      const kindLabels = extra.kindLabels || {};
      const holder = kindLabels[lease.kind] || lease.kind || "任务";
      const left = capabilityLeaseLeft(lease.untilMs);
      const total = info.ok ? `${info.usedLabel || "—"}/${info.totalLabel || "—"}` : "读不到";
      const leaseText = lease.enabled === false ? "租约关" : lease.available ? `${holder}持有${left ? ` · ${left}` : ""}` : "租约空闲";
      const ollamaText = ollama.running ? `Ollama 运行${loaded.length ? `（已加载 ${loaded.length}）` : "（没加载模型）"}` : "Ollama 没跑";
      const summary = [`显存 ${total}`, leaseText, ollamaText];
      if (info.lastOom) summary.push(`最近 OOM ${capabilityTime(info.lastOom.at)}`);
      const extraKey = extra.id || extra.kind;
      const open = context.extraExpanded && context.extraExpanded[extraKey] === true;
      const toggle = () => { if (typeof context.onToggleExtra === "function") context.onToggleExtra(extraKey); };
      const leaseNode = extra.lease && entry.page && entry.page.lease
        ? h(Btn, {
          kind: "qbw-btn3",
          "data-cap-lease-release": entry.id,
          disabled: capabilityIsBusy(busy, `${entry.id}/lease`) || lease.available === false || lease.enabled === false || typeof onLeaseRelease !== "function",
          onClick: () => { if (typeof onLeaseRelease === "function") onLeaseRelease(entry, model); },
        }, capabilityIsBusy(busy, `${entry.id}/lease`) ? (entry.page.lease.busyLabel || "释放中…") : (entry.page.lease.label || "释放租约"))
        : null;
      const detail = open ? h("div", { className: "qbw-gpu-detail" },
        h("span", { className: "qbw-hint" }, `租约 ${lease.enabled === false ? "关" : "开"} · 排队 ${lease.waiting || 0}`),
        h("span", { className: "qbw-hint" }, lease.available
          ? `${holder} · 到期 ${capabilityTime(lease.untilMs ? new Date(lease.untilMs).toISOString() : "")}${lease.waitTime ? ` · 等待 ${lease.waitTime}ms` : ""}`
          : "当前没有租约"),
        h("span", { className: "qbw-hint" }, loaded.length
          ? `Ollama：${loaded.map((modelInfo) => `${modelInfo.id}${modelInfo.sizeLabel ? ` · ${modelInfo.sizeLabel}` : ""}`).join(" / ")}`
          : `Ollama：${ollama.running ? "已启动，没加载模型" : "没跑"}`),
        h("span", { className: "qbw-hint" }, info.lastOom
          ? `最近 OOM：${info.lastOom.kind ? `${kindLabels[info.lastOom.kind] || info.lastOom.kind} · ` : ""}${capabilityTime(info.lastOom.at)}`
          : "最近没有显存不足记录"),
        h("span", { className: "qbw-hint" }, extra.note || "释放租约不杀正在跑的任务；显存租约跨能力共用"))
        : null;
      return h("div", { className: "qbw-gpu-strip", "data-cap-gpu": extraKey },
        h("button", {
          type: "button", className: "qbw-gpu-main", "aria-expanded": open ? "true" : "false",
          title: extra.titleText || "显存租约只排队不抢占；点开看租约/排队/Ollama/最近 OOM",
          onClick: toggle,
        },
          h("span", { className: "qbw-gpu-dot " + (info.ok && !info.lastOom ? "ok" : "warn") }),
          h("span", { className: "qbw-gpu-line" }, summary.join(" · ")),
          h("span", { className: "qbw-gpu-more" }, open ? "收起" : "详情")),
        leaseNode,
        detail);
    }

    function capabilityExtrasNode(context) {
      const extras = context.entry && context.entry.page && context.entry.page.extras ? context.entry.page.extras : [];
      return extras.map((extra, index) => {
        if (extra.kind === "gpu") return capabilityGpuExtraNode({ id: `gpu-${index}`, ...extra }, context);
        return null;
      }).filter(Boolean);
    }

    // ── 通用槽：页内页签（标题 + 内容槽 + 可选徽标）────────────────────────────
    // page.tabs = [{ id, label, badge?, lists?, results?, settings?, panels? }]
    // 内容槽跟页面同一种结构（列表/结果块/设置/面板），由 catalog 决定放哪个页签；
    // 渲染器只认「page.tabs 有就用页签，没有就按顺序铺」——这里没有能力名。
    function capabilityBadgeNode(badge, scope, key) {
      if (!badge) return null;
      const text = String(capabilityDisplay(badge.text !== undefined ? badge.text : badge, scope, ""));
      if (!text) return null;
      const tone = String(capabilityValue(badge.tone, scope, "")).trim();
      return h("span", { className: `qbw-badge ${tone}`.trim(), key }, text);
    }

    function capabilityTabsNode(tabs, activeTab, context) {
      const scope = capabilityScope(context.model, { draft: context.draft });
      return h("div", {
        className: "qbw-cap-tabs", role: "tablist",
        "aria-label": context.entry.page.tabsLabel || "页面分区",
        "data-cap-tabs": context.entry.id,
      }, tabs.map((tab) => {
        const on = tab.id === activeTab.id;
        return h("button", {
          key: tab.id, type: "button", role: "tab",
          "aria-selected": on ? "true" : "false",
          className: `qbw-cap-tab${on ? " on" : ""}`,
          "data-cap-tab": tab.id,
          onClick: () => { if (typeof context.onTab === "function") context.onTab(tab.id); },
        }, tab.label, capabilityBadgeNode(tab.badge, scope, `badge-${tab.id}`));
      }));
    }

    /** 当前页签（默认 page.defaultTab，再不行第一页）；没有 tabs 返回 null。 */
    function capabilityActiveTab(page, context) {
      const tabs = Array.isArray(page.tabs) ? page.tabs : [];
      if (!tabs.length) return null;
      const wanted = context.activeTab === undefined || context.activeTab === null
        ? page.defaultTab
        : context.activeTab;
      return tabs.find((tab) => tab.id === wanted) || tabs[0];
    }

    // ── 通用槽：结果块（列表 / 详情 / 只读键值 / 错误+提示 / 输入表单）──────────
    // 结果块是「动作结果回显」的通用控件：问答答案、诊断明细、错误码+下一步。
    // form 也是结果块的一种（提交后回显在这里）；字段值进 scope 的 $form，不写能力分支。
    function capabilityResultErrorNode(block, scope, key = "error") {
      const error = String(capabilityValue(block.error, scope, ""));
      if (!error) return null;
      const hint = String(capabilityValue(block.hint, scope, ""));
      const prefix = block.hintPrefix === undefined || block.hintPrefix === null ? "" : String(block.hintPrefix);
      return h("div", { key, className: block.soft ? undefined : undefined },
        h("div", { className: block.soft ? "qbw-hint" : "qbw-err" }, error),
        hint ? h("div", { className: "qbw-hint" }, `${prefix}${hint}`) : null);
    }

    function capabilityResultDetailNode(block, scope, key) {
      const title = String(capabilityDisplay(block.title, scope, ""));
      const text = String(capabilityDisplay(block.text !== undefined ? block.text : block.value, scope, ""));
      const note = String(capabilityDisplay(block.note, scope, ""));
      const staticBadges = (block.badges || []).filter((badge) => capabilityWhen(badge.when, scope, true));
      const dynamicBadges = block.badgesFrom ? capabilityValue(block.badgesFrom, scope, []) : [];
      const badges = [...staticBadges, ...(Array.isArray(dynamicBadges) ? dynamicBadges : [])];
      const meta = block.metaFrom ? capabilityValue(block.metaFrom, scope, []) : [];
      const textNode = block.textClassName
        ? h("div", { className: String(block.textClassName) }, text)
        : h("div", { className: "qbw-hint", style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, text);
      return h("div", { key, "data-cap-result": block.id || "detail" },
        title
          ? h("div", { className: "qbw-label" }, title,
            ...badges.map((badge, index) => capabilityBadgeNode(badge, scope, `badge-${index}`)))
          : null,
        textNode,
        Array.isArray(meta) && meta.length
          ? h("div", { className: block.metaClassName || "qbw-actions" },
            ...meta.filter((item) => capabilityWhen(item.when, scope, true)).map((item, index) => (
              item.kind === "badge"
                ? capabilityBadgeNode({ text: item.text, tone: item.tone }, scope, `meta-${index}`)
                : h("span", { className: "qbw-hint", key: `meta-${index}` }, String(capabilityDisplay(item.text, scope, "")))
            )))
          : null,
        note ? h("div", { className: "qbw-hint" }, note) : null,
        title ? null : (badges.length
          ? h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-1)" } },
            ...badges.map((badge, index) => capabilityBadgeNode(badge, scope, `badge-${index}`)))
          : null));
    }

    function capabilityResultKvNode(block, context) {
      const scope = capabilityScope(context.model, { draft: context.draft, form: context.formValues || {} });
      const source = block.rowsFrom ? capabilityValue(block.rowsFrom, scope, []) : block.rows;
      const rows = (Array.isArray(source) ? source : []).filter((row) => capabilityWhen(row.when, scope, true));
      if (!rows.length) return null;
      return h("div", { className: "qbw-list", key: block.id || "kv", "data-cap-result": block.id || "kv" },
        rows.map((row, index) => {
          const value = String(capabilityDisplay(row.value, scope, "—"));
          return h("div", { className: "qbw-item", key: `kv-${index}` },
            h("div", { style: { minWidth: 0, flex: "1 1 180px" } },
              h("div", { style: { fontWeight: 600 } }, String(capabilityDisplay(row.label, scope, ""))),
              row.hint ? h("div", { className: "qbw-hint" }, String(capabilityDisplay(row.hint, scope, ""))) : null),
            value ? h("span", { className: "qbw-hint" }, value) : null,
            ...(row.badges || []).map((badge, badgeIndex) => capabilityBadgeNode(badge, scope, `badge-${badgeIndex}`)));
        }));
    }

    /** 表单字段值按「表单块 id」分作用域：多个表单都有 source 时互不串（$form.* 只看本块）。 */
    function capabilityFormValues(formValues, blockId) {
      const out = {};
      const prefix = `${blockId}.`;
      for (const [key, value] of Object.entries(formValues || {})) {
        if (key.startsWith(prefix)) out[key.slice(prefix.length)] = value;
      }
      return out;
    }

    function capabilityFormFieldNode(field, context, scope, blockId, form) {
      const values = form || {};
      const current = Object.prototype.hasOwnProperty.call(values, field.path) ? values[field.path] : field.value;
      if (field.kind === "select") {
        const staticOptions = (field.options || []).filter((option) => capabilityWhen(option.when, scope, true));
        const dynamicOptions = field.optionsFrom ? capabilityValue(field.optionsFrom, scope, []) : [];
        const options = [...staticOptions, ...(Array.isArray(dynamicOptions) ? dynamicOptions : [])];
        return h("select", {
          key: field.path, className: `qbw-select ${field.className || ""}`.trim(),
          value: String(current === undefined || current === null ? "" : current), "data-cap-form": field.path,
          onChange: (event) => context.onFormField(blockId, field.path, event.target.value),
        }, options.map((option) => h("option", {
          key: String(option.value === undefined || option.value === null ? "" : option.value),
          value: String(option.value === undefined || option.value === null ? "" : option.value),
        }, String(capabilityDisplay(option.label, scope, String(option.value ?? ""))))));
      }
      if (field.kind === "number") {
        return h("input", {
          key: field.path, className: `qbw-input ${field.className || ""}`.trim(), type: "number",
          min: field.min, max: field.max, title: field.title || "",
          value: current === undefined || current === null ? "" : current,
          "data-cap-form": field.path,
          onChange: (event) => {
            const next = Number(event.target.value);
            context.onFormField(blockId, field.path, Number.isFinite(next) ? next : (field.emptyValue || 0));
          },
        });
      }
      return h("input", {
        key: field.path, className: `qbw-input ${field.className || ""}`.trim(),
        placeholder: field.placeholder || "", autoComplete: field.autoComplete || "off",
        value: String(current === undefined || current === null ? "" : current),
        "data-cap-form": field.path,
        onChange: (event) => context.onFormField(blockId, field.path, event.target.value),
        onKeyDown: field.submitAction
          ? (event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            context.onFormSubmit(field.blockId || blockId, field.submitAction);
          }
          : undefined,
      });
    }

    function capabilityFormActionNode(block, action, context, scope) {
      const key = `${context.entry.id}/${action.action}`;
      return h(Btn, {
        key: action.action, kind: action.kind || "qbw-btn2", "data-cap-action": key,
        title: action.title || undefined,
        disabled: capabilityIsBusy(context.busy, key) || capabilityWhen(action.disabled, scope, false),
        onClick: () => context.onFormSubmit(block.id || "form", action.action),
      }, capabilityIsBusy(context.busy, key) ? (action.busyLabel || action.label) : action.label);
    }

    function capabilityFormNode(block, context) {
      const blockId = block.id || "form";
      const form = capabilityFormValues(context.formValues, blockId);
      const scope = capabilityScope(context.model, {
        draft: context.draft, form,
        formError: context.formError || null,
      });
      const fields = (block.fields || [])
        .filter((field) => capabilityWhen(field.when, scope, true))
        .map((field) => capabilityFormFieldNode(field, context, scope, blockId, form));
      const actions = (block.actions || [])
        .filter((action) => capabilityWhen(action.when, scope, true))
        .map((action) => capabilityFormActionNode(block, action, context, scope));
      const note = block.note ? String(capabilityDisplay(block.note, scope, "")) : "";
      const title = block.title ? String(capabilityDisplay(block.title, scope, "")) : "";
      const error = context.formError && context.formError.blockId === blockId ? context.formError : null;
      return h("div", {
        key: `form-${blockId}`, className: `qbw-cap-form ${block.className || ""}`.trim(),
        "data-cap-form-block": blockId,
      },
        title ? h("div", { className: "qbw-label" }, title) : null,
        ...fields, ...actions,
        note ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, note) : null,
        error
          ? capabilityResultErrorNode(
            { error: error.error, hint: error.hint, hintPrefix: block.errorHintPrefix },
            scope,
            `form-error-${blockId}`,
          )
          : null);
    }

    function capabilityResultsNode(results, context) {
      return (results || []).map((block, index) => {
        const scope = capabilityScope(context.model, {
          draft: context.draft, form: context.formValues || {},
        });
        if (block.kind === "form") return capabilityFormNode(block, context);
        if (block.when !== undefined && !capabilityWhen(block.when, scope, false)) return null;
        const key = `result-${index}`;
        if (block.kind === "error") return capabilityResultErrorNode(block, scope, key);
        if (block.kind === "detail") return capabilityResultDetailNode(block, scope, key);
        if (block.kind === "kv") return capabilityResultKvNode(block, context);
        if (block.kind === "notes") {
          return h("div", { key }, (block.items || [])
            .filter((note) => capabilityWhen(note.when, scope, true))
            .map((note, noteIndex) => h("div", { className: "qbw-hint", key: noteIndex, style: { marginTop: "var(--qbw-space-1)" } },
              String(capabilityValue(note.text, scope, "")))));
        }
        return null;
      }).filter(Boolean);
    }

    // ── 扩展槽：stamp（保存带 baseStamp）/ lease（跨能力租约）────────────────
    const CAPABILITY_EXTENSION_SLOTS = Object.freeze({
      stamp: Object.freeze({
        /**
         * 保存 payload 里要不要带 baseStamp（冲突由 handler 回 code/error/hint）。
         * 16f 的旧实现是 `baseStamp: data?.stamps ?? null`——字段永远在，没有戳时传 null。
         * 这里保持“字段恒在”，避免迁移后把“没带戳”误当成“不校验”。
         */
        payload(stamp) {
          return { baseStamp: stamp === undefined ? null : capabilityClone(stamp) };
        },
      }),
      lease: Object.freeze({
        summary(lease, model) {
          const holder = capabilityGet(model, lease.holderPath);
          const until = capabilityGet(model, lease.untilPath);
          const labels = lease.kindLabels || {};
          const holderLabel = holder ? labels[holder] : "";
          const parts = [holder ? (holderLabel ? `${holderLabel}持有` : `持有者 ${holder}`) : "租约空闲"];
          if (until) {
            const time = new Date(Number(until));
            if (!Number.isNaN(time.getTime())) parts.push(`到期 ${time.toLocaleTimeString()}`);
          }
          return parts.join(" · ");
        },
      }),
    });

    function capabilityLeaseNode(context) {
      const { entry, model, busy, onLeaseRelease } = context;
      const lease = entry && entry.page ? entry.page.lease : null;
      if (!lease) return null;
      if (lease.hideWhen && capabilityWhen(lease.hideWhen, model, false)) return null;
      const enabled = capabilityGet(model, lease.enabledPath);
      const available = capabilityGet(model, lease.availablePath);
      const key = `${entry.id}/lease`;
      const canRelease = typeof onLeaseRelease === "function";
      return h("div", { className: "qbw-v3-capability-lease", "data-cap-lease": entry.id },
        h("span", { className: "qbw-hint" }, CAPABILITY_EXTENSION_SLOTS.lease.summary(lease, model)),
        h(Btn, {
          kind: "qbw-btn3",
          "data-cap-lease-release": entry.id,
          disabled: capabilityIsBusy(busy, key) || available === false || enabled === false || !canRelease,
          onClick: () => { if (canRelease) onLeaseRelease(entry, model); },
        }, capabilityIsBusy(busy, key) ? (lease.busyLabel || "释放中…") : (lease.label || "释放租约")));
    }

    // ── 页面结构 ─────────────────────────────────────────────────────────────
    function capabilityPageTree(context) {
      const { entry, model, busy } = context;
      if (!entry || !entry.page) {
        return h("div", { className: "qbw-page qbw-v3-capability-page" },
          h("div", { className: "qbw-card" },
            h("div", { className: "qbw-err" }, "能力目录里没有这条能力"),
            h("div", { className: "qbw-hint" }, "刷新重试；仍然失败就重启 DSH。")));
      }
      const page = entry.page;
      const scope = capabilityScope(model);
      const cards = (page.statusCards || []).map((card) => {
        const action = card.action;
        const actionNode = action && capabilityWhen(action.when, scope, true)
          ? h(Btn, {
            kind: "qbw-btn2",
            "data-cap-action": `${entry.id}/${action.action}`,
            disabled: capabilityIsBusy(busy, `${entry.id}/${action.action}`),
            onClick: () => context.onAction(action.action, capabilityActionArgs(action.args, scope)),
          }, capabilityIsBusy(busy, `${entry.id}/${action.action}`) ? (action.busyLabel || action.label) : action.label)
          : null;
        return h(StatusCard, {
          key: card.id,
          title: card.title,
          value: capabilityValue(card.value, scope, "—"),
          sub: capabilityValue(card.sub, scope, ""),
          tone: capabilityValue(card.tone, scope, ""),
          actions: actionNode,
        });
      });
      // 页签内容槽：有 page.tabs 时，列表/结果块/设置/面板都从当前页签取；没有就取页面级。
      const tabs = Array.isArray(page.tabs) ? page.tabs : [];
      const activeTab = capabilityActiveTab(page, context);
      const fragment = activeTab || page;
      const lists = capabilityListsNodes(fragment.lists || [], context).filter(Boolean);
      const results = capabilityResultsNode(fragment.results || [], context);
      const panels = (fragment.panels || []).map((panel) => capabilityPanelNode(panel, context)).filter(Boolean);
      const extras = capabilityExtrasNode(context);
      const hasGpuExtra = (page.extras || []).some((extra) => extra.kind === "gpu");
      const actions = (fragment.actionBar || []).filter((action) => capabilityWhen(action.when, scope, true))
        .map((action) => {
          const key = `${entry.id}/${action.action}`;
          return h(Btn, {
            key: action.action,
            kind: action.kind || "",
            "data-cap-action": key,
            disabled: capabilityIsBusy(busy, key) || capabilityWhen(action.disabled, scope, false),
            onClick: () => context.onAction(action.action, capabilityActionArgs(action.args, scope)),
          }, capabilityIsBusy(busy, key) ? (action.busyLabel || action.label) : action.label);
        });
      const actionSection = fragment.actionBarSection || null;
      const actionSectionRefresh = actionSection && actionSection.refresh
        ? h(Btn, {
          key: "refresh",
          kind: "qbw-btn3",
          "data-cap-refresh": "actions",
          disabled: !context.onRefresh || capabilityIsBusy(busy, `${entry.id}/refresh`),
          onClick: () => { if (typeof context.onRefresh === "function") context.onRefresh("actions"); },
        }, capabilityIsBusy(busy, `${entry.id}/refresh`)
          ? (actionSection.refresh.busyLabel || actionSection.refresh.label)
          : actionSection.refresh.label)
        : null;
      const actionNotes = (actionSection && actionSection.notes ? actionSection.notes : [])
        .filter((note) => capabilityWhen(note.when, scope, true))
        .map((note, index) => h("span", { className: "qbw-hint", key: `note-${index}` }, note.text));
      const actionBadge = actionSection && actionSection.badge
        ? (() => {
          const text = String(capabilityValue(actionSection.badge.text, scope, ""));
          return text
            ? h("span", { className: `qbw-badge ${String(capabilityValue(actionSection.badge.tone, scope, "")).trim()}`.trim() }, text)
            : null;
        })()
        : null;
      const actionSummary = actionSection
        ? String(capabilityValue(actionSection.summary, scope, ""))
        : "";
      const hasActions = actions.length || actionSectionRefresh || actionNotes.length || actionSection;
      const navButtons = (page.navButtons || []).map((nav) => h(Btn, {
        key: `nav-${nav.tab || nav.label}`,
        kind: "qbw-btn3",
        "data-cap-nav": nav.tab || "",
        onClick: () => { if (typeof context.onNavigate === "function") context.onNavigate(nav.tab); },
      }, nav.label || "打开"));
      const statusNote = page.statusNote && capabilityWhen(page.statusNote.when, scope, false)
        ? h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-2) 0 0" } },
          capabilityValue(page.statusNote.text, scope, ""))
        : null;
      const actionBody = h("div", null,
        h("div", { className: "qbw-actions" }, ...actions, actionSectionRefresh, ...actionNotes, ...navButtons));
      let actionCard = null;
      if (actionSection && actionSection.collapsible) {
        actionCard = h(CollapsibleCard, {
          id: `${entry.id}-actions`,
          title: actionSection.title || "操作",
          summary: actionSummary || actionSection.summary || "",
          defaultCollapsed: actionSection.defaultCollapsed === true,
          className: "qbw-card",
          "data-cap-section": "actions",
        }, Number(actionSection.maxHeight) > 0 ? h(ScrollBox, { maxHeight: Number(actionSection.maxHeight) }, actionBody) : actionBody);
      } else if (hasActions) {
        actionCard = h("div", { className: "qbw-card qbw-v3-capability-actions-card", "data-cap-section": "actions" },
          actionSection && actionSection.title
            ? h("div", { className: "qbw-label" }, actionSection.title, actionBadge)
            : null,
          actionSummary ? h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-1) 0 0" } }, actionSummary) : null,
          actionBody);
      }
      return h("div", {
        className: `qbw-page qbw-v3-capability-page${page.className ? ` ${page.className}` : ""}`,
        "data-capability": entry.id,
        "data-cap-tab": activeTab ? activeTab.id : undefined,
      },
        context.failure
          ? h("div", { className: "qbw-v3-capability-error", "data-cap-error": context.failure.code || "" },
            h("div", { className: "qbw-err" }, context.failure.error),
            context.failure.hint ? h("div", { className: "qbw-hint" }, context.failure.hint) : null)
          : null,
        cards.length
          ? (page.statusClassName
            ? h("div", { className: `qbw-status-grid ${page.statusClassName}` }, ...cards)
            : h("div", { className: "qbw-status-grid" }, ...cards))
          : null,
        statusNote,
        context.prefaceNode || null,
        ...extras,
        tabs.length ? capabilityTabsNode(tabs, activeTab, context) : null,
        capabilitySettingsNode(context, fragment),
        lists.length ? h("div", { className: "qbw-v3-capability-lists" }, ...lists) : null,
        results.length ? h("div", { className: "qbw-cap-results" }, ...results) : null,
        panels.length ? h("div", { className: "qbw-v3-capability-panels" }, ...panels) : null,
        hasGpuExtra ? null : capabilityLeaseNode(context),
        actionCard);
    }

    /** 当前页签的内容槽（没有页签时就是页面本身）。 */
    function capabilityFragmentFor(entry, activeTab) {
      const page = entry && entry.page ? entry.page : {};
      const tabs = Array.isArray(page.tabs) ? page.tabs : [];
      if (!tabs.length) return page;
      return tabs.find((tab) => tab.id === activeTab) || tabs[0];
    }

    /** 通用能力页：数据进（entry/model），结构出（与能力名无关的控件树）。 */
    function CapabilityPage({ entry, model, dispatch, busy, toast, onLeaseRelease, onRefresh, onReset, onNavigate, onTabChange, onListFilterChange, initialTab: initialTabProp, prefaceNode }) {
      const settingsSource = capabilityPageSettings(entry) ? capabilityPageSettings(entry).source : null;
      const pageTabs = entry && entry.page && Array.isArray(entry.page.tabs) ? entry.page.tabs : [];
      const wantedTab = initialTabProp !== undefined && initialTabProp !== null ? initialTabProp : (entry && entry.page ? entry.page.defaultTab : undefined);
      const initialTab = pageTabs.length
        ? ((wantedTab && pageTabs.some((tab) => tab.id === wantedTab))
          ? wantedTab
          : pageTabs[0].id)
        : null;
      const [activeTab, setActiveTab] = useState(initialTab);
      const [draft, setDraft] = useState(() => capabilitySettingsDraft(entry, model));
      const [stamp, setStamp] = useState(() => capabilityStampValue(entry, model));
      const [dirty, setDirty] = useState(false);
      const [saving, setSaving] = useState(false);
      const [failure, setFailure] = useState(null);
      const [listFilters, setListFilters] = useState({});
      const [extraExpanded, setExtraExpanded] = useState({});
      const [formValues, setFormValues] = useState({});
      const [formError, setFormError] = useState(null);
      const [inline, setInline] = useState(null);
      const [inlineText, setInlineText] = useState("");
      const [confirm, setConfirm] = useState(null);
      const modelRef = useRef(model);
      // 并发戳始终跟随最新读结果：旧页的 data 每 10s 更新，保存时用的是最新 data.stamps，
      // 不能用“用户正在编辑”挡掉它，否则冲突检测会拿旧戳。
      useEffect(() => {
        setStamp(capabilityStampValue(entry, model));
      }, [entry, model]);
      useEffect(() => {
        if (dirty) return;
        if (modelRef.current === model) return;
        modelRef.current = model;
        setDraft(capabilitySettingsDraft(entry, model));
      }, [entry, model, dirty]);

      const editSetting = (item, value) => {
        setDraft((previous) => {
          const base = previous && typeof previous === "object" ? previous : {};
          const next = capabilityClone(base);
          capabilitySet(next, capabilityRelativePath(settingsSource, item.path), value);
          return next;
        });
        setDirty(true);
        setFailure(null);
      };

      const runAction = async (actionId, payload) => {
        const key = `${entry && entry.id ? entry.id : ""}/${actionId}`;
        if (typeof dispatch !== "function") {
          const missing = capabilityDispatchFail({
            code: "CAPABILITY_DISPATCH_MISSING",
            error: "能力页没有注入 dispatch",
            hint: "由使用方传入 (动作键, payload) => Promise<...>。",
          });
          setFailure(missing);
          toast?.(`✗ ${missing.error}；${missing.hint}`);
          return missing;
        }
        try {
          const result = normalizeCapabilityResult(await dispatch(key, payload));
          // 结果块承载的失败/静默成功（旧页只在页面里写 error+hint、不弹 toast）：data.toast=false。
          const silent = Boolean(result.data && result.data.toast === false);
          if (result.ok === false) {
            if (!silent) {
              setFailure(result);
              toast?.(`✗ ${result.error}${result.hint ? `；${result.hint}` : ""}`);
            }
            return result;
          }
          if (silent) return result;
          const message = result.data && typeof result.data.message === "string" ? result.data.message : "";
          toast?.(`✓ ${message || "已完成"}`);
          return result;
        } catch (error) {
          const failureResult = capabilityDispatchFail({
            code: "CAPABILITY_ACTION_THREW",
            error: error && error.message ? error.message : "动作抛错",
            hint: "看控制台日志；重试前先刷新。",
          });
          setFailure(failureResult);
          toast?.(`✗ ${failureResult.error}；${failureResult.hint}`);
          return failureResult;
        }
      };

      const saveSettings = async () => {
        if (!settingsSource || saving) return;
        const writeAction = settingsSource.kind === "action"
          ? String(settingsSource.write || CAPABILITY_SETTINGS_ACTION)
          : CAPABILITY_SETTINGS_ACTION;
        const payload = { settings: capabilityClone(draft ?? {}) };
        Object.assign(payload, CAPABILITY_EXTENSION_SLOTS.stamp.payload(stamp));
        setSaving(true);
        setFailure(null);
        try {
          const result = await runAction(writeAction, payload);
          if (!result || result.ok === false) return;
          const data = result.data && typeof result.data === "object" ? result.data : {};
          if (data.stamps !== undefined) setStamp(data.stamps);
          setDirty(false);
        } finally {
          setSaving(false);
        }
      };

      const resetSettings = () => {
        if (saving) return;
        setDraft(capabilitySettingsDraft(entry, model));
        setStamp(capabilityStampValue(entry, model));
        setDirty(false);
        setFailure(null);
        if (typeof onReset === "function") onReset();
      };

      const onListFilter = (listId, patch) => {
        const next = {
          ...(listFilters[listId] || {}),
          ...(patch || {}),
        };
        setListFilters((previous) => ({
          ...previous,
          [listId]: next,
        }));
        // 远程筛选（视频片库的搜索/标签/合集）：把合并后的条件交回使用方去重新 GET。
        if (typeof onListFilterChange === "function") onListFilterChange(listId, next);
      };

      const onToggleExtra = (extraId) => {
        setExtraExpanded((previous) => ({ ...previous, [extraId]: !previous[extraId] }));
      };

      const switchTab = (tabId) => {
        setActiveTab(tabId);
        // 页签行固定；切页必须回到内容区顶部，否则会停在上一页签的滚动位置（同旧页）。
        if (typeof document !== "undefined") {
          const body = document.querySelector ? document.querySelector(".qbw-body") : null;
          if (body) body.scrollTop = 0;
        }
        if (typeof onTabChange === "function") onTabChange(tabId);
      };

      const onFormField = (blockId, path, value) => {
        setFormValues((previous) => ({ ...previous, [`${blockId}.${path}`]: value }));
        setFormError(null);
      };

      const findFormAction = (blockId, actionId) => {
        const fragment = capabilityFragmentFor(entry, activeTab);
        const candidates = [
          ...(fragment.results || []),
          ...(fragment.lists || []).flatMap((list) => list.body || []),
          ...(fragment.panels || []).flatMap((panel) => panel.body || []),
        ];
        const block = candidates.find((item) => item.kind === "form" && (item.id || "form") === blockId);
        if (!block) return null;
        const action = (block.actions || []).find((item) => item.action === actionId);
        return action ? { block, action } : null;
      };

      const onFormSubmit = (blockId, actionId) => {
        const found = findFormAction(blockId, actionId);
        if (!found) return;
        const form = capabilityFormValues(formValues, blockId);
        const scope = capabilityScope(model, { draft, form });
        const validate = found.action.validate;
        if (validate) {
          let failed = false;
          if (validate.field) {
            failed = !new RegExp(String(validate.pattern || "")).test(String(form[validate.field] ?? ""));
          } else if (validate.when) {
            failed = capabilityWhen(validate.when, scope, false);
          }
          if (failed) {
            const errorText = String(capabilityValue(validate.error, scope, ""));
            const hintText = String(capabilityValue(validate.hint, scope, ""));
            // 旧页两种本地校验：toast 型（BV 号）与结果块型（问答缺片源/问题）。
            if (validate.style === "toast") {
              toast?.(`✗ ${errorText}`);
              return;
            }
            setFormError({ blockId, error: errorText, hint: hintText });
            return;
          }
        }
        setFormError(null);
        void runAction(actionId, capabilityActionArgs(found.action.args, scope));
      };

      const onInlineStart = (rowKey, modeId, rowScope) => {
        const fragment = capabilityFragmentFor(entry, activeTab);
        let mode = null;
        for (const list of fragment.lists || []) {
          if (!list.inlineEdit) continue;
          const candidate = (list.inlineEdit.modes || []).find((item) => item.id === modeId);
          if (candidate) { mode = candidate; break; }
        }
        if (!mode) return;
        setInline({ rowKey, modeId, mode, row: rowScope.row, index: rowScope.index });
        setInlineText(String(capabilityValue(mode.initial, rowScope, "")));
      };

      const onInlineCancel = () => {
        setInline(null);
        setInlineText("");
      };

      const splitInlineValues = (mode, raw) => {
        const text = String(raw === undefined || raw === null ? "" : raw).trim();
        if (mode.split === null || mode.split === undefined) return text ? [text] : [];
        const separators = String(mode.split);
        const pattern = new RegExp(`[${separators.replace(/[\\\]^$.*+?()[{-]/g, "\\$&")}]`);
        const parts = text.split(pattern).map((part) => part.trim()).filter(Boolean);
        const unique = mode.unique === true ? [...new Set(parts)] : parts;
        return unique;
      };

      const onInlineSave = async () => {
        if (!inline) return;
        const values = splitInlineValues(inline.mode, inlineText);
        const trimmed = String(inlineText === undefined || inlineText === null ? "" : inlineText).trim();
        if (inline.mode.required !== false && (!trimmed || !values.length)) {
          // 旧页是本地校验：只 toast，不发请求、不退出编辑态。
          toast?.(`✗ ${inline.mode.emptyError || "先填内容"}`);
          return;
        }
        const payload = capabilityActionArgs(inline.mode.args, capabilityScope(model, {
          draft, row: inline.row, index: inline.index,
          inline: { text: trimmed, values },
        }));
        setInline(null);
        setInlineText("");
        await runAction(inline.mode.action, payload);
      };

      const onConfirmStart = (rowKey, info) => {
        setConfirm({ rowKey, ...(info || {}) });
      };

      const onConfirmCancel = () => setConfirm(null);

      const onConfirmRun = async () => {
        const pending = confirm;
        setConfirm(null);
        if (!pending) return;
        await runAction(pending.action, pending.args || {});
      };

      return capabilityPageTree({
        entry,
        model,
        draft,
        dirty,
        saving,
        stamp,
        failure,
        busy,
        toast,
        activeTab,
        onTab: switchTab,
        formValues,
        formError,
        onFormField,
        onFormSubmit,
        inline,
        inlineText,
        onInlineStart,
        onInlineChange: setInlineText,
        onInlineCancel,
        onInlineSave,
        confirm,
        onConfirmStart,
        onConfirmCancel,
        onConfirmRun,
        onEdit: editSetting,
        onAction: runAction,
        onSave: saveSettings,
        onLeaseRelease,
        onRefresh,
        onReset: resetSettings,
        onNavigate,
        prefaceNode: prefaceNode || null,
        listFilters,
        onListFilter,
        extraExpanded,
        onToggleExtra,
      });
    }
