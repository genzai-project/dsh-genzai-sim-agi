"""真实适配层（vendor = wechatauto-replica 1.3.0.3，Apache-2.0，逐字节副本，不改上游）。

状态（重要）：R6 只做了**静态核对 + 本机只读探测**（依赖缺失、微信文件版本可读）；
下面调用 vendor 的代码路径全部 **尚未在已登录的微信 4.2.0.53 上真机跑过（R9 PENDING）**。
因此：
- 依赖缺失时 health 返回 ok:false + WECHAT_HELPER_ERROR + missingDependencies，不静默 ImportError；
- 真实发送只实现「文本 / 图片（vendor 的 UIA+OCR 混合通道）」的尽力尝试，且必须读回
  本地库里新落的消息 id 才敢报成功；读不到 id 一律 WECHAT_SEND_UNKNOWN；
- 引用/表情包/语音/标记已读/朋友圈互动在 S3 明确返回 WECHAT_FEATURE_DISABLED；
- 上游目前没有已验证的纯后台窗口消息通道：vendor 的 UIA 路径会激活窗口（ensure_window/_activate），
  OCR 兜底更会 ensure_visible 置前并可能最小化遮挡窗口，所以本适配层任何尝试都如实报
  foregroundTouched=true、channel=uia（vendor 的 UIA 驱动为主；它在内部会用剪贴板粘贴/回车）。
- 上游 logger 会在 import 时给 root 装带内容的 handler、并默认写 ./wechatauto_logs；导入后立刻
  ENABLE_FILE_LOGGER=False 并静音 'wechatauto' logger；密钥缓存/解密缓存/媒体/日志全部落在 --data-dir。
"""

from __future__ import annotations

import base64
import copy
import ctypes
import importlib.util
import json
import logging
import mimetypes
import os
import sys
import threading
import time

from . import SUPPORTED_WECHAT_VERSION
from .adapter import WeChatAdapter
from .errors import HelperError, feature_disabled, helper_error, not_found
from .logging_utils import get_logger, mask_id, silence_logger
from .platform_probe import probe_wechat

VENDOR_ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "vendor")

# 发送后回读本地库确认的预算（S8 真机校准）：微信写库是异步的，通常 <1s 落行；
# 这里轮询到 8s，读不到就如实 WECHAT_SEND_UNKNOWN（不猜、不重发）。
SEND_VERIFY_TIMEOUT_SEC = 8.0
SEND_VERIFY_POLL_SEC = 0.4
# S8 阶段2B 真机：vendor UIA 偶发「报成功但库里没有新消息」。只有在完整回读等待后，
# 本地库相对发送前水位**没有任何新 self 行**（确定没发出去）且 vendor 分类为成功/已尝试未确认时，
# 才自动再尝试至多 1 次；有任何新 self 行（哪怕正文对不上）或回读失败一律不重试。
SEND_NO_LANDING_RETRY_MAX = 1
# S8 阶段2D：入站图片本机没有可用缓存（.dat/_h.dat/_t.dat）时，vendor download_image_original
# 会驱动界面点击气泡触发微信下载原件，其 timeout 是点击后等待 _h.dat 落盘的总上限（秒，vendor 默认 60）。
# 另有打开会话/滚动/解密开销，所以桥接→helper 的媒体读取 HTTP 超时取 120s（见 helper-client 的
# WECHAT_HELPER_MEDIA_TIMEOUT_MS），MCP 媒体工具总超时取 150s（WECHAT_MCP_MEDIA_TIMEOUT_MS）。
MEDIA_UI_FETCH_TIMEOUT_SEC = 60.0

# (import 名, pip 包名)；来自 vendor/dist-info/METADATA 的 Requires-Dist 与上游模块的顶层 import。
REQUIRED_MODULES = [
    ("uiautomation", "uiautomation>=2.0.18"), ("comtypes", "uiautomation>=2.0.18（依赖 comtypes）"),
    ("pyautogui", "pyautogui>=0.9.53"), ("PIL", "Pillow>=9.0.0"), ("psutil", "psutil>=5.9.0"),
    ("pyperclip", "pyperclip>=1.8.2"), ("cryptography", "cryptography>=41.0.0"),
    ("win32api", "pywin32>=305"), ("win32con", "pywin32>=305"), ("win32gui", "pywin32>=305"),
    ("win32process", "pywin32>=305"), ("win32com", "pywin32>=305"), ("pythoncom", "pywin32>=305"),
    ("pywintypes", "pywin32>=305"), ("win32crypt", "pywin32>=305"),
    ("numpy", "numpy（opencv-python 依赖）"), ("cv2", "opencv-python>=4.8.0"),
    ("imageio_ffmpeg", "imageio-ffmpeg>=0.4.9"), ("colorama", "colorama>=0.4.6"), ("zstandard", "zstandard>=0.19.0"),
]
OPTIONAL_MODULES = [("winrt", "winrt-runtime + winrt-Windows.Media.Ocr/Graphics.Imaging/Storage（Windows OCR 兜底，可选）"),
                    ("pypinyin", "pypinyin>=0.48.0（可选）")]


def missing_dependencies(finder=None) -> list[dict]:
    """逐模块 find_spec（不 import）；返回 [{"module","requirement"}]。"""
    finder = finder or importlib.util.find_spec
    missing = []
    for module, requirement in REQUIRED_MODULES:
        try:
            spec = finder(module)
        except Exception:
            spec = None
        if spec is None:
            missing.append({"module": module, "requirement": requirement})
    return missing


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_dec(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def encode_real_msg_id(chat_id: str, shard: str, local_id: int) -> str:
    payload = json.dumps([1, chat_id, shard, int(local_id)], separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "wm1." + _b64url(payload)


def decode_real_msg_id(msg_id: str):
    try:
        if not isinstance(msg_id, str) or not msg_id.startswith("wm1."):
            return None
        obj = json.loads(_b64url_dec(msg_id[4:]).decode("utf-8"))
        if not (isinstance(obj, list) and len(obj) == 4 and obj[0] == 1 and isinstance(obj[1], str)
                and isinstance(obj[2], str) and isinstance(obj[3], int) and not isinstance(obj[3], bool)):
            return None
        return obj[1], obj[2], obj[3]
    except Exception:
        return None


def encode_real_media_id(kind: str, shard: str, local_id: int, index: int = 0) -> str:
    payload = json.dumps([1, kind, shard, int(local_id), int(index)], separators=(",", ":")).encode("utf-8")
    return "md1." + _b64url(payload)


def decode_real_media_id(media_id: str):
    try:
        if not isinstance(media_id, str) or not media_id.startswith("md1."):
            return None
        obj = json.loads(_b64url_dec(media_id[4:]).decode("utf-8"))
        if not (isinstance(obj, list) and len(obj) == 5 and obj[0] == 1 and isinstance(obj[1], str)
                and isinstance(obj[2], str) and isinstance(obj[3], int) and isinstance(obj[4], int)):
            return None
        return obj[1], obj[2], obj[3], obj[4]
    except Exception:
        return None


REAL_CURSOR_PREFIX = "wc1."


def encode_real_cursor(seq: int, shard: str, local_id: int) -> str:
    payload = json.dumps([1, int(seq), shard or "", int(local_id)], separators=(",", ":")).encode("utf-8")
    return REAL_CURSOR_PREFIX + _b64url(payload)


def decode_real_cursor(cursor) -> tuple[int, str, int]:
    try:
        if isinstance(cursor, str) and cursor.startswith(REAL_CURSOR_PREFIX):
            obj = json.loads(_b64url_dec(cursor[len(REAL_CURSOR_PREFIX):]).decode("utf-8"))
            if (isinstance(obj, list) and len(obj) == 4 and obj[0] == 1 and isinstance(obj[1], int)
                    and not isinstance(obj[1], bool) and obj[1] >= 0 and isinstance(obj[2], str) and isinstance(obj[3], int)):
                return int(obj[1]), obj[2], int(obj[3])
    except Exception:
        pass
    raise not_found("游标无效或已失效", "重新不带 since 拉取最近一页，再使用返回的 nextCursor；桥接按 msgId 去重")


def _guess_mime(path: str) -> str:
    try:
        with open(path, "rb") as fh:
            head = fh.read(16)
    except OSError:
        head = b""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head.startswith(b"#!SILK_V3") or head.startswith(b"\x02#!SILK"):
        return "audio/silk"
    if head.startswith(b"RIFF") and head[8:12] == b"WAVE":
        return "audio/wav"
    guessed = mimetypes.guess_type(path)[0]
    return guessed or "application/octet-stream"


def _image_dims(path: str) -> tuple[int, int]:
    try:
        from PIL import Image
        with Image.open(path) as im:
            return int(im.width), int(im.height)
    except Exception:
        return 0, 0


def _normalize_outgoing_text(text) -> str:
    """发送后回读比对用的最小归一：只统一换行并去掉尾部空白。

    微信落库的正文是原始文本；这里不放宽到子串/忽略大小写/去标点——首尾空白之外
    任何差异都仍判「对不上」→ 调用方按 WECHAT_SEND_UNKNOWN 处理（不谎报成功）。
    """
    if not isinstance(text, str):
        return ""
    return text.replace("\r\n", "\n").replace("\r", "\n").rstrip()


# P74-S9 R29：草稿占位（"正在输入"实验，默认关）。只有请求明确带 typingDraft.enabled=true 才尝试；
# 与 contract.TYPING_DRAFT_MIN/MAX_HOLD_MS、Node src/wechat/protocol.js 三处同口径。
TYPING_DRAFT_MIN_HOLD_MS = 200
TYPING_DRAFT_MAX_HOLD_MS = 15000
TYPING_DRAFT_POLL_SEC = 0.2


def _normalize_typing_draft(raw) -> dict | None:
    """把请求里的 typingDraft 收敛成 {'holdMs': int}；未启用/脏值/越界 → None（退回普通发送，绝不尝试草稿）。"""
    if not isinstance(raw, dict) or raw.get("enabled") is not True:
        return None
    hold = raw.get("holdMs")
    if isinstance(hold, bool) or not isinstance(hold, (int, float)) or not float(hold).is_integer():
        return None
    hold = int(hold)
    if hold < TYPING_DRAFT_MIN_HOLD_MS or hold > TYPING_DRAFT_MAX_HOLD_MS:
        return None
    return {"holdMs": hold}


def _typing_read_value(uia, ctrl) -> str | None:
    """只读回读输入框当前文本（vendor 的 ValuePattern/LegacyIAccessible 读法）；读不到返回 None。"""
    if uia is None or ctrl is None:
        return None
    try:
        got = uia._read_edit_value(ctrl)
    except Exception:
        return None
    return got if isinstance(got, str) else None


def _typing_text_equal(uia, want: str, got: str | None) -> bool:
    """逐字比较（最少归一）：用 vendor 的 _compare_norm（去空白、表情码折成输入框占位符），
    要求整串相等而不是 vendor 发送自检那样的相似度阈值；读不到/为空一律不算相等。"""
    if not isinstance(want, str) or not want or not isinstance(got, str):
        return False
    try:
        norm = getattr(uia, "_compare_norm", None)
        if callable(norm):
            return norm(want) == norm(got)
    except Exception:
        return False
    return want.strip() == got.strip()


def _typing_chat_matches(cur, target) -> bool:
    """当前会话是否仍是目标（与 vendor _chat_is_open 的 UIA 判据同口径；空值永不算匹配）。"""
    if not isinstance(cur, str) or not cur.strip() or not isinstance(target, str) or not target.strip():
        return False
    if cur == target:
        return True
    return (len(target) >= 2 and target in cur) or (len(cur) >= 2 and cur in target)


def _typing_foreground_ok(gui) -> bool:
    """前台顶层窗口必须仍是绑定的微信主窗（同一进程 + GetAncestor 根窗一致）；读不到一律 False。
    用 vendor 的 WinInput._user32（ctypes.windll.user32），不引入新的键鼠库。"""
    try:
        u = getattr(getattr(gui, "_input", None), "_user32", None)
        main_hwnd = int(getattr(gui, "main_hwnd", 0) or 0)
        if u is None or main_hwnd <= 0:
            return False
        fg = int(u.GetForegroundWindow() or 0)
        if fg <= 0:
            return False
        pid_main = ctypes.c_ulong(0)
        pid_fg = ctypes.c_ulong(0)
        u.GetWindowThreadProcessId(ctypes.c_void_p(main_hwnd), ctypes.byref(pid_main))
        u.GetWindowThreadProcessId(ctypes.c_void_p(fg), ctypes.byref(pid_fg))
        if not pid_main.value or pid_fg.value != pid_main.value:
            return False
        root_fg = int(u.GetAncestor(ctypes.c_void_p(fg), 2) or 0)
        root_main = int(u.GetAncestor(ctypes.c_void_p(main_hwnd), 2) or 0) or main_hwnd
        return root_fg == root_main
    except Exception:
        return False


def _typing_control_focus_ok(ctrl) -> bool:
    """输入控件暴露 HasKeyboardFocus 时必须为 True；未暴露时不单凭它判失败（由前台窗/会话/正文回读兜底）。"""
    try:
        has = getattr(ctrl, "HasKeyboardFocus", None)
    except Exception:
        return False
    return has if isinstance(has, bool) else True


class RealAdapter(WeChatAdapter):
    name = "vendor"
    simulated = False

    def __init__(self, *, data_dir: str, db_dir: str | None = None, logger=None):
        self.data_dir = os.path.abspath(data_dir)
        self.wx_cache_dir = os.path.join(self.data_dir, "wxcache")
        self.keys_dir = os.path.join(self.data_dir, "keys")
        os.makedirs(self.wx_cache_dir, exist_ok=True)
        os.makedirs(self.keys_dir, exist_ok=True)
        self.db_dir = db_dir or os.environ.get("WECHAT_HELPER_DB_DIR") or None
        self._logger = logger or get_logger()
        self._lock = threading.RLock()
        self._vendor = None
        self._db = None
        self._self_info = {}
        self._db_error = None
        self._gui = None
        self._import_error = None
        self.missing = [] if os.name != "nt" else missing_dependencies()
        if os.name != "nt":
            self.missing = [{"module": "windows", "requirement": "本小助手的真实适配层只支持 Windows 微信 4.2.0.53"}]
        self._deps_ok = not self.missing
        self._health_cache = None  # (monotonic, dict)

    # ── 上游加载与资源落点 ───────────────────────────────────────────────────
    def _load_vendor(self):
        if self._vendor is not None:
            return self._vendor
        if not self._deps_ok:
            # 与 health 同口径：依赖缺失时绝不尝试 import 上游/触碰任何库或窗口（读端点同样拒绝）。
            raise helper_error("小助手缺少运行依赖：" + ", ".join(x["module"] for x in self.missing),
                               "按 wechat-helper/requirements.txt 安装到小助手使用的 Python 环境（不要装进系统 Python）；然后重启小助手")
        if VENDOR_ROOT not in sys.path:
            sys.path.insert(0, VENDOR_ROOT)
        # 上游 db._stable_key_dirs 先看 WECHATAUTO_KEYS_DIR；指到 --data-dir 内，避免写用户目录。
        os.environ["WECHATAUTO_KEYS_DIR"] = self.keys_dir
        try:
            import wechatauto as wa  # noqa: PLC0415  （懒导入：缺依赖时 health 仍可如实报告）
        except Exception as exc:
            self._import_error = type(exc).__name__
            self._logger.warning("vendor import failed type=%s", type(exc).__name__)
            raise helper_error("加载上游库 wechatauto 失败（缺少依赖或模块导入异常）",
                               "按 wechat-helper/requirements.txt 安装到小助手使用的 Python 环境后重启小助手")
        try:
            wa.WxParam.ENABLE_FILE_LOGGER = False
        except Exception:
            pass
        # 上游 logger 在 import 时清掉了 root handlers 并挂了带颜色的控制台 handler；
        # 它可能把输入框读回片段写进日志 —— 整个 'wechatauto' logger 静音，只留我们自己的脱敏日志。
        silence_logger("wechatauto")
        root = logging.getLogger()
        for handler in list(root.handlers):
            root.removeHandler(handler)
        root.addHandler(logging.NullHandler())
        self._vendor = wa
        return wa

    def _db_ready(self):
        # 快路径：DB 已初始化后不再拿适配层大锁。send_text/send_media 会长时间持有 self._lock
        # （vendor UIA 发送 + 8s 回读），若 health() 也来等这把锁，/health 会在发送期间超时，
        # Node 托管会误判失联并杀小助手（S8 真机缺陷 B）。_db 只在初始化全部完成后才赋值。
        if self._db is not None:
            return self._db
        with self._lock:
            if self._db is not None:
                return self._db
            wa = self._load_vendor()
            try:
                kwargs = {"workdir": self.wx_cache_dir, "keys_file": os.path.join(self.keys_dir, "keys.json")}
                if self.db_dir:
                    kwargs["db_dir"] = self.db_dir
                db = wa.WeChatDB(**kwargs)
                self._self_info = db.get_self_info() or {}
                self._db = db
                return db
            except Exception as exc:
                self._db_error = type(exc).__name__
                self._logger.warning("vendor db init failed type=%s", type(exc).__name__)
                raise helper_error("读取微信本地库失败（未登录、密钥提取失败，或依赖/权限不足）",
                                   "确认已登录 ta 的小号、使用 64 位 Python 且与微信权限匹配；查看小助手日志诊断")

    # ── 状态 ────────────────────────────────────────────────────────────────
    def health(self) -> dict:
        probe = probe_wechat()
        if not self._deps_ok:
            reqs = []
            for item in self.missing:
                if item["requirement"] not in reqs:
                    reqs.append(item["requirement"])
            return {"ok": False, "code": "WECHAT_HELPER_ERROR",
                    "error": "小助手缺少运行依赖：" + ", ".join(x["module"] for x in self.missing),
                    "hint": "按 wechat-helper/requirements.txt 安装到小助手使用的 Python 环境（不要装进系统 Python）；然后重启小助手",
                    "wechatVersion": probe["wechatVersion"], "loggedIn": False, "windowFound": probe["mainWindowFound"],
                    "account": None, "missingDependencies": self.missing,
                    "dependencies": {"ok": False, "missing": [x["module"] for x in self.missing]},
                    "detail": "dependencies_missing", "loginWindowFound": probe["loginWindowFound"],
                    "versionSource": probe["versionSource"]}
        now = time.monotonic()
        cached = self._health_cache
        if cached and now - cached[0] < 1.5:
            return copy.deepcopy(cached[1])
        if self._import_error:
            return {"ok": False, "code": "WECHAT_HELPER_ERROR",
                    "error": f"加载上游库 wechatauto 失败（{self._import_error}）",
                    "hint": "按 wechat-helper/requirements.txt 安装依赖到小助手使用的 Python 环境后重启小助手",
                    "wechatVersion": probe["wechatVersion"], "loggedIn": False, "windowFound": probe["mainWindowFound"],
                    "account": None, "dependencies": {"ok": True, "missing": []}, "detail": "vendor_import_failed"}
        out = {"wechatVersion": probe["wechatVersion"], "loggedIn": False, "windowFound": probe["mainWindowFound"],
               "account": None, "dependencies": {"ok": True, "missing": []},
               "loginWindowFound": probe["loginWindowFound"], "versionSource": probe["versionSource"]}
        try:
            db = self._db_ready()
            info = self._self_info or {}
            account_id = info.get("username") or getattr(db, "wxid", "") or ""
            name = info.get("remark") or info.get("nick_name") or ""
            if account_id and probe["running"]:
                out["loggedIn"] = True
                out["account"] = {"id": str(account_id), "name": str(name)}
            else:
                out["detail"] = "database_unavailable" if not account_id else "weixin_process_not_found"
        except HelperError:
            out["detail"] = "db_unavailable"
        except Exception as exc:
            self._logger.warning("health db probe failed type=%s", type(exc).__name__)
            out["detail"] = "db_unavailable"
        self._health_cache = (now, copy.deepcopy(out))
        return out

    def _self_id(self, db) -> str:
        if self._self_info.get("username"):
            return str(self._self_info["username"])
        info = db.get_self_info() or {}
        self._self_info = info
        return str(info.get("username") or getattr(db, "wxid", "") or "")

    # ── 读 ──────────────────────────────────────────────────────────────────
    def _display_name(self, db, chat_id: str, nicks: dict | None = None) -> str:
        nicks = nicks if nicks is not None else (db.nickname_map() or {})
        name = nicks.get(chat_id) or ""
        if not name and chat_id.endswith("@chatroom"):
            try:
                name = db.group_id_to_name(chat_id) or ""
            except Exception:
                name = ""
        if not name:
            try:
                got = db.get_nickname(chat_id)
                name = got if got and got != chat_id else ""
            except Exception:
                name = ""
        return name or chat_id

    def list_chats(self) -> list[dict]:
        with self._lock:
            db = self._db_ready()
            rows = db.get_sessions(limit=200) or []
            nicks = db.nickname_map() or {}
            out = []
            for r in rows:
                username = r.get("username")
                if not isinstance(username, str) or not username.strip():
                    continue
                username = username.strip()
                last_time = r.get("last_time") or 0
                try:
                    last_ms = int(last_time) * 1000 if 0 < float(last_time) < 1e11 else int(last_time or 0)
                except (TypeError, ValueError):
                    last_ms = 0
                out.append({"chatId": username, "chatType": "group" if username.endswith("@chatroom") else "private",
                            "name": self._display_name(db, username, nicks),
                            "lastMessageAt": max(0, last_ms), "unreadCount": max(0, int(r.get("unread") or 0)),
                            "lastMessageId": ""})
            return out

    def chat_info(self, chat_id: str) -> dict | None:
        with self._lock:
            db = self._db_ready()
            chat_type = "group" if chat_id.endswith("@chatroom") else "private"
            if chat_type == "group":
                try:
                    name = db.group_id_to_name(chat_id)
                except Exception:
                    name = None
                if not name:
                    # 群名查不到时再看会话表里是否有这个 username（可能刚建/改名）
                    try:
                        if not any(s.get("username") == chat_id for s in db.get_sessions(limit=300) or []):
                            return None
                    except Exception:
                        return None
                    name = chat_id
                return {"chatId": chat_id, "chatType": "group", "name": name}
            try:
                nicks = db.nickname_map() or {}
                in_sessions = any(s.get("username") == chat_id for s in db.get_sessions(limit=300) or [])
                name = nicks.get(chat_id) or ""
                if not name:
                    got = db.get_nickname(chat_id)
                    name = got if got and got != chat_id else ""
                if not name and not in_sessions:
                    return None
                return {"chatId": chat_id, "chatType": "private", "name": name or chat_id}
            except Exception as exc:
                self._logger.warning("chat_info lookup failed chat=%s type=%s", mask_id(chat_id), type(exc).__name__)
                return None

    def _row_to_inbound(self, row: dict, *, chat_id: str, chat_type: str, self_id: str, nicks: dict) -> dict | None:
        """vendor 的 _msg_row_to_dict → 协议 §4 入站结构；不支持的类型/自己发的/系统消息返回 None。

        S3 已知限制（真机前如实写明）：只映射文本/图片/动画表情/语音；quote/mentionedMe/media 元数据
        只做到最小可用（文字消息无 quote 解析；@ 由桥接按名字文本兜底）；文件/视频/链接/卡片/系统消息不入站。
        """
        try:
            shard = str(row.get("shard") or "")
            local_id = int(row.get("local_id"))
            type_name = row.get("type")
            content = row.get("content")
            content = content if isinstance(content, str) else ""
            sender = str(row.get("sender_username") or "")
            if not sender or sender == self_id:
                return None
            if type_name == "文本":
                text, media = content, []
            elif type_name == "图片":
                text, media = "", [{"mediaId": encode_real_media_id("image", shard, local_id), "type": "image"}]
            elif type_name == "动画表情":
                text, media = "", [{"mediaId": encode_real_media_id("sticker", shard, local_id), "type": "sticker"}]
            elif type_name == "语音":
                text, media = "", [{"mediaId": encode_real_media_id("voice", shard, local_id), "type": "voice"}]
            else:
                return None
            create_time = row.get("create_time") or 0
            ts = int(create_time) * 1000 if 0 <= float(create_time) < 1e11 else int(create_time)
            return {"msgId": encode_real_msg_id(chat_id, shard, local_id), "chatId": chat_id, "chatType": chat_type,
                    "senderId": sender, "senderName": str(nicks.get(sender) or ""), "text": text, "timestamp": max(0, ts),
                    "mentionedMe": False, "quote": None, "quotedMe": False, "media": media}
        except Exception as exc:
            self._logger.warning("row_to_inbound skipped row type=%s", type(exc).__name__)
            return None

    @staticmethod
    def _row_key(row: dict) -> tuple[int, str, int]:
        return int(row.get("sort_seq") or 0), str(row.get("shard") or ""), int(row.get("local_id") or 0)

    def get_messages_page(self, chat_id: str, *, since: str | None, before: str | None, limit: int) -> dict:
        with self._lock:
            info = self.chat_info(chat_id)
            if not info:
                raise not_found("会话不存在", "先调用 GET /v1/chats 获取有效 chatId")
            db = self._db_ready()
            self_id = self._self_id(db)
            nicks = db.nickname_map() or {}
            chat_type = info["chatType"]

            def convert(rows):
                out = []
                for r in rows:
                    msg = self._row_to_inbound(r, chat_id=chat_id, chat_type=chat_type, self_id=self_id, nicks=nicks)
                    if msg is not None:
                        out.append(msg)
                return out

            if since is not None:
                seq, c_shard, c_local = decode_real_cursor(since)
                fetch_n = max(200, limit * 6)
                try:
                    rows = db.get_new_messages(chat_id, since_seq=max(0, seq - 1), limit=fetch_n) or []
                except Exception as exc:
                    self._logger.warning("get_new_messages failed chat=%s type=%s", mask_id(chat_id), type(exc).__name__)
                    raise helper_error("读取新消息失败", "微信可能正在重启或本地库不可读；稍后重试")
                rows = sorted(rows, key=self._row_key)
                key0 = (seq, c_shard, c_local)
                out, cur_key, stopped = [], key0, False
                for r in rows:
                    key = self._row_key(r)
                    if key <= key0:
                        continue
                    msg = self._row_to_inbound(r, chat_id=chat_id, chat_type=chat_type, self_id=self_id, nicks=nicks)
                    if msg is None:
                        cur_key = key
                        continue
                    if len(out) >= limit:
                        stopped = True
                        break
                    out.append(msg)
                    cur_key = key
                has_more = stopped or (len(rows) >= fetch_n)
                return {"messages": out, "nextCursor": encode_real_cursor(cur_key[0], cur_key[1], cur_key[2]), "hasMore": has_more}

            if before is not None:
                parsed = decode_real_msg_id(before)
                if not parsed or parsed[0] != chat_id:
                    raise not_found("before 指定的消息不存在于该会话", "用上一页 messages[0].msgId 作为 before；消息不存在时改从最新一页重新取")
                t_shard, t_local = parsed[1], parsed[2]
                step, offset, found_index = 200, 0, None
                while offset < 20000:
                    chunk = db.get_messages(chat_id, limit=step, offset=offset) or []
                    for i, r in enumerate(chunk):
                        if str(r.get("shard") or "") == t_shard and int(r.get("local_id") or 0) == t_local:
                            found_index = offset + i
                            break
                    if found_index is not None or len(chunk) < step:
                        break
                    offset += step
                if found_index is None:
                    raise not_found("before 指定的消息不存在或已超出可翻页范围", "改从最新一页重新取")
                older_desc = db.get_messages(chat_id, limit=limit + 1, offset=found_index + 1) or []
                has_more = len(older_desc) > limit
                page_asc = list(reversed(older_desc[:limit]))
                return {"messages": convert(page_asc), "nextCursor": None, "hasMore": has_more}

            # 首拉：按时间倒序往下翻，直到凑够 limit+1 条「可入站」消息或扫到底/扫描上限。
            # 不能只看最近固定 N 行：最近一大段若全是自己发的（filehelper 测试消息）或不可入站
            # 类型，更早的入站消息会被整段漏掉。多取 1 条只用于准确判断 hasMore。
            want = limit + 1
            inbound_desc = []
            offset, step, scan_cap = 0, 100, 2000
            while len(inbound_desc) < want and offset < scan_cap:
                chunk = db.get_messages(chat_id, limit=min(step, scan_cap - offset), offset=offset) or []
                if not chunk:
                    break
                offset += len(chunk)
                for r in chunk:
                    msg = self._row_to_inbound(r, chat_id=chat_id, chat_type=chat_type, self_id=self_id, nicks=nicks)
                    if msg is not None:
                        inbound_desc.append(msg)
                        if len(inbound_desc) >= want:
                            break
                if len(chunk) < step:
                    break
            latest = db.get_messages(chat_id, limit=1, offset=0) or []
            has_more_older = len(inbound_desc) > limit
            inbound_desc = inbound_desc[:limit]
            if latest:
                seq_l, shard_l, local_l = self._row_key(latest[0])
            else:
                seq_l, shard_l, local_l = 0, "", 0
            return {"messages": list(reversed(inbound_desc)), "nextCursor": encode_real_cursor(seq_l, shard_l, local_l),
                    "hasMore": bool(has_more_older)}

    def recent_self_sent_diag(self, chat_id: str, *, expected_text: str | None = None, limit: int = 3) -> dict:
        """只读诊断（probe.py --with-read 用；不是入站接口，也不返回正文）。

        入站接口按契约只返回别人发的消息，因此「只用 filehelper 给自己发过测试消息」的会话
        入站恒 0 条。这里直接看本地库最近 limit 行里自己发的行，给探针一个能证明读库链路
        真的读到东西的脱敏概况（数量/是否文本/是否有稳定 msgId/可选正文是否匹配探测文案）。
        """
        with self._lock:
            db = self._db_ready()
            self_id = self._self_id(db)
            n = max(1, min(int(limit), 20))
            rows = db.get_messages(chat_id, limit=n, offset=0) or []
            mine = [r for r in rows if self_id and str(r.get("sender_username") or "") == self_id]
            out = {"sampled": len(rows), "count": len(mine), "textCount": 0, "mediaCount": 0,
                   "textMatchesExpected": False, "latest": None}
            norm = _normalize_outgoing_text(expected_text) if isinstance(expected_text, str) and expected_text else None
            latest = None
            for r in mine:
                type_name = r.get("type")
                if type_name == "文本":
                    out["textCount"] += 1
                    if norm is not None and _normalize_outgoing_text(r.get("content")) == norm:
                        out["textMatchesExpected"] = True
                        if latest is None:
                            latest = r
                elif type_name in ("图片", "动画表情", "语音"):
                    out["mediaCount"] += 1
            if latest is None and mine:
                latest = mine[0]
            if latest is not None:
                try:
                    ts = int(latest.get("create_time") or 0)
                    ts = ts * 1000 if 0 <= ts < 1e11 else max(0, ts)
                    msg_id = encode_real_msg_id(chat_id, str(latest.get("shard") or ""), int(latest.get("local_id")))
                    out["latest"] = {"type": "text" if latest.get("type") == "文本" else "media",
                                     "msgIdPresent": bool(msg_id), "timestamp": ts,
                                     "isExpectedText": norm is not None and latest.get("type") == "文本"
                                     and _normalize_outgoing_text(latest.get("content")) == norm}
                except Exception as exc:
                    self._logger.warning("self-sent diag skipped row type=%s", type(exc).__name__)
            return out

    def list_members(self, chat_id: str) -> list[dict]:
        with self._lock:
            info = self.chat_info(chat_id)
            if not info:
                raise not_found("会话不存在", "先调用 GET /v1/chats 获取有效 chatId")
            if info["chatType"] != "group":
                raise not_found("私聊会话没有群成员列表", "只有群聊（chatType=group）支持成员查询")
            db = self._db_ready()
            rows = db.get_group_members(chat_id) or []
            out = []
            for r in rows:
                uid = r.get("username")
                if not isinstance(uid, str) or not uid.strip():
                    continue
                out.append({"userId": uid.strip(), "name": str(r.get("remark") or r.get("nick_name") or ""),
                            "alias": "", "isAdmin": bool(r.get("is_owner"))})
            return out

    def fetch_media(self, msg_id: str, media_id: str, dest_dir: str) -> dict:
        parsed = decode_real_msg_id(msg_id)
        mparsed = decode_real_media_id(media_id)
        if not parsed or not mparsed:
            raise not_found("媒体不存在或不属于该消息", "用该消息 media[].mediaId 重试")
        chat_id, shard, local_id = parsed
        kind, m_shard, m_local, _idx = mparsed
        # S8 阶段2D 根因修正：decode_real_media_id 返回 (kind, shard, local_id, index)，
        # kind 在 mparsed[0]；旧代码误写成 mparsed[1]（那是 shard 名 message__message_0.db），
        # 于是真实媒体请求在进 vendor 之前就 100% 被当作「不存在」→ 每次都 404 WECHAT_NOT_FOUND（ms=0.0）。
        if kind not in ("image", "sticker", "voice"):
            raise not_found("媒体不存在或不属于该消息", "用该消息 media[].mediaId 重试")
        if m_shard != shard or m_local != local_id:
            raise not_found("媒体不存在或不属于该消息", "用该消息 media[].mediaId 重试")
        with self._lock:
            wa = self._load_vendor()
            db = self._db_ready()
            os.makedirs(dest_dir, exist_ok=True)
            t0 = time.monotonic()
            dl = None
            local_result = "miss"
            ui_result = "not-needed"
            ui_touched = False
            channel = "none"
            path = None
            # 1) 先读本机缓存：download_image 只读 .dat/.dat 压缩版/_t.dat 缩略图，绝不碰界面。
            try:
                dl = wa.MediaDownloader(db, save_dir=dest_dir)
                if kind == "voice":
                    path = dl.download_voice(chat_id, local_id, save_dir=dest_dir, shard=shard, to_wav=False)
                else:
                    # 动画表情也先走 download_image（上游没有单独的 emoji 下载 API）。
                    path = dl.download_image(chat_id, local_id, save_dir=dest_dir, shard=shard)
                local_result = "hit" if path else "miss"
            except Exception as exc:
                local_result = "error:" + type(exc).__name__
                path = None
                self._logger.warning("vendor media local cache read failed kind=%s type=%s", kind, type(exc).__name__)
            if path:
                channel = "local-cache"
            elif kind == "voice":
                # 语音：vendor 只有 download_voice（读 media_*.db 的 VoiceInfo），没有界面回退 API；如实记录限制。
                ui_result = "unavailable"
            else:
                # 2) 图片/动画表情：本机缓存没有时，尝试 vendor 界面拉取原件（download_image_original 会点开气泡，
                #    需要时点「图片原始大小」，等 _h.dat 落盘再解密；可能把微信窗口调前台/点击 → uiTouched=True 保守记录）。
                #    仍在适配层大锁内：与 send_text/send_media 串行，不会并发操作微信界面/不会与发送交错。
                fn = getattr(dl, "download_image_original", None) if dl is not None else None
                if callable(fn):
                    ui_touched = True
                    try:
                        path = fn(chat_id, local_id, save_dir=dest_dir, timeout=MEDIA_UI_FETCH_TIMEOUT_SEC,
                                  chat_name=self._display_name(db, chat_id), shard=shard)
                        ui_result = "hit" if path else "none"
                    except Exception as exc:
                        path = None
                        ui_result = "error:" + type(exc).__name__
                        self._logger.warning("vendor media ui original fetch failed kind=%s type=%s", kind, type(exc).__name__)
                else:
                    ui_result = "unavailable"
                if path:
                    channel = "vendor-ui-original"
            if not path:
                has_error = local_result.startswith("error:") or ui_result.startswith("error:")
                code = "WECHAT_HELPER_ERROR" if has_error else "WECHAT_NOT_FOUND"
                self._log_media_diag(kind, chat_id, channel="none", ui_touched=ui_touched, local_result=local_result,
                                     ui_result=ui_result, t0=t0, result="error", code=code)
                if has_error:
                    raise helper_error("媒体下载失败", "查看小助手日志（媒体诊断只记渠道/阶段结果/耗时，不记路径或正文）")
                if kind == "voice":
                    raise not_found("媒体不存在或尚未下载到本机", "语音只读本机缓存（需在微信里播放/接收过才会落盘），不支持驱动界面下载")
                raise not_found("媒体不存在或无法取回到本机", "本机缓存没有，已尝试让微信下载原件仍取不到；可能已过期/撤回，或是动画表情（暂无可用界面回退）")
            path = os.path.abspath(path)
            if not os.path.isfile(path):
                self._log_media_diag(kind, chat_id, channel="none", ui_touched=ui_touched, local_result=local_result,
                                     ui_result=ui_result, t0=t0, result="error", code="WECHAT_NOT_FOUND")
                raise not_found("媒体不存在或尚未下载到本机", "媒体可能已过期或只在服务端")
            mime = _guess_mime(path)
            width = height = 0
            if kind != "voice":
                width, height = _image_dims(path)
            size_bytes = os.path.getsize(path)
            self._log_media_diag(kind, chat_id, channel=channel, ui_touched=ui_touched, local_result=local_result,
                                 ui_result=ui_result, t0=t0, result="ok", size_bytes=size_bytes, mime=mime)
            return {"mediaId": media_id, "type": kind, "mime": mime, "sizeBytes": size_bytes,
                    "durationMs": 0, "width": width, "height": height, "path": path}

    def _log_media_diag(self, kind: str, chat_id: str, *, channel: str, ui_touched: bool, local_result: str,
                        ui_result: str, t0: float, result: str, code: str = "", size_bytes: int = 0, mime: str = "") -> None:
        """S8 阶段2D 脱敏媒体诊断：只记渠道/是否可能碰界面/各阶段结果类别/大小/mime/耗时，不记路径/wxid/正文/msgId。"""
        try:
            self._logger.info(
                "media diag kind=%s chat=%s channel=%s uiTouched=%s localCache=%s uiFallback=%s result=%s code=%s "
                "sizeBytes=%s mime=%s elapsedMs=%d",
                kind, mask_id(chat_id), channel, bool(ui_touched), local_result, ui_result, result, code or "",
                int(size_bytes or 0), mime or "", int((time.monotonic() - t0) * 1000),
            )
        except Exception:
            pass

    # ── 写 ──────────────────────────────────────────────────────────────────
    @staticmethod
    def _real_failure(code: str, error: str, hint: str, *, channel: str = "unknown", foreground: bool = False) -> dict:
        return {"ok": False, "code": code, "error": error, "hint": hint, "channel": channel, "foregroundTouched": foreground}

    def _latest_seq(self, db, chat_id: str) -> int:
        rows = db.get_messages(chat_id, limit=1, offset=0) or []
        return int(rows[0].get("sort_seq") or 0) if rows else 0

    def _get_gui(self, wa):
        if self._gui is None:
            if os.name != "nt":
                raise helper_error("真实适配层只支持 Windows", "在安装了微信 4.2.0.53 的 Windows 上运行")
            self._gui = wa.WeChatGUI()
        return self._gui

    def _release_foreground(self, gui) -> None:
        # vendor 的 OCR 兜底可能置顶窗口并最小化遮挡窗口；尽力恢复，失败只记类型。
        try:
            if gui is not None and hasattr(gui, "release_foreground"):
                gui.release_foreground()
        except Exception as exc:
            self._logger.warning("vendor release_foreground failed type=%s", type(exc).__name__)

    def _scan_new_self_rows(self, db, chat_id: str, before_seq: int, *, kind: str,
                            expected_text: str | None) -> tuple[list[str], dict]:
        """单次本地库回读：统计水位之后的新行，并返回命中的自己消息 id（S8 阶段2B 诊断 + 确认共用）。

        stats 全部脱敏（只有计数/布尔，无正文）：scanOk（库读成功）、newRows（所有新行）、
        newSelfRows（其中 sender=自己的行，任意类型）、newSelfTextRows（其中自己发的文本行）、
        matched（满足 kind/正文最小归一后逐字相等 的命中数）。子串/相似不算命中。
        """
        self_id = self._self_id(db)
        stats = {"scanOk": False, "newRows": 0, "newSelfRows": 0, "newSelfTextRows": 0, "matched": 0}
        if not self_id:
            return [], stats
        if kind == "text":
            if not isinstance(expected_text, str) or not expected_text:
                return [], stats
            expected_norm = _normalize_outgoing_text(expected_text)
        else:
            expected_norm = None
        try:
            rows = db.get_new_messages(chat_id, since_seq=before_seq, limit=30) or []
            stats["scanOk"] = True
        except Exception as exc:
            self._logger.warning("sent readback failed chat=%s type=%s", mask_id(chat_id), type(exc).__name__)
            return [], stats
        hits = []
        for r in rows:
            try:
                if int(r.get("sort_seq") or 0) <= before_seq:
                    continue
            except (TypeError, ValueError):
                continue
            stats["newRows"] += 1
            if str(r.get("sender_username") or "") != self_id:
                continue
            stats["newSelfRows"] += 1
            is_text = r.get("type") == "文本"
            if is_text:
                stats["newSelfTextRows"] += 1
            if kind == "text" and is_text and _normalize_outgoing_text(r.get("content")) == expected_norm:
                hits.append(encode_real_msg_id(chat_id, str(r.get("shard") or ""), int(r.get("local_id"))))
            elif kind == "image" and r.get("type") == "图片":
                hits.append(encode_real_msg_id(chat_id, str(r.get("shard") or ""), int(r.get("local_id"))))
        deduped = list(dict.fromkeys(hits))
        stats["matched"] = len(deduped)
        return deduped, stats

    def _readback_confirm(self, db, chat_id: str, before_seq: int, *, kind: str, expected_text: str | None,
                          timeout: float | None = None, interval: float | None = None) -> dict:
        """轮询本地库直到命中或超时；返回 {ids, stats, waitedMs}（stats 是最后一次扫描的脱敏计数）。"""
        budget = SEND_VERIFY_TIMEOUT_SEC if timeout is None else max(0.0, float(timeout))
        gap = SEND_VERIFY_POLL_SEC if interval is None else max(0.05, float(interval))
        started = time.monotonic()
        deadline = started + budget
        while True:
            ids, stats = self._scan_new_self_rows(db, chat_id, before_seq, kind=kind, expected_text=expected_text)
            if ids:
                return {"ids": ids, "stats": stats, "waitedMs": int((time.monotonic() - started) * 1000)}
            left = deadline - time.monotonic()
            if left <= 0:
                return {"ids": [], "stats": stats, "waitedMs": int((time.monotonic() - started) * 1000)}
            time.sleep(min(gap, left))

    def _find_sent_ids(self, db, wa, chat_id: str, before_seq: int, *, kind: str, expected_text: str | None,
                       timeout: float | None = None, interval: float | None = None) -> list[str]:
        """发送后回读本地库确认「自己刚发的这一条」，拿到它的稳定 msgId 才允许报成功（_readback_confirm 的 id 快捷方式）。

        R24 真机定位：vendor 自己的发送校验（guia._verify_sent / _verify_attachment_sent）写死了
        ``sender_id == 2``；但 sender_id 是各分片 Name2Id 的 rowid，本机小号的 message_0.db 里
        自己是 1、filehelper 是 2 —— vendor 的 verify 永远认不出刚发的行，等 8s 后报
        「已操作发送，但数据库未确认」。所以这里不走上游 verify：用上游已按分片解析好的
        ``sender_username == 自己``，再要求类型、正文（text 时最小归一后逐字相等）、
        ``sort_seq > 发送前水位`` 同时成立；任一不满足/读不到都返回 []，由调用方报 UNKNOWN。
        """
        return self._readback_confirm(db, chat_id, before_seq, kind=kind, expected_text=expected_text,
                                      timeout=timeout, interval=interval)["ids"]

    @staticmethod
    def _vendor_response_info(resp) -> dict:
        """把 vendor 的 WxResponse 归类成可安全写日志/决策的脱敏摘要（绝不带 message 原文/正文）。

        类别：success（status=成功）/ attempted_uncertain（已尝试发送/已操作发送/未确认…）/
        window（窗口类）/ history_window / other_failure。日志只记类别与 message 长度，不记原文。
        """
        status = resp.get("status") if hasattr(resp, "get") else None
        message = str((resp.get("message") if hasattr(resp, "get") else "") or "")
        if status == "成功":
            category = "success"
        elif any(k in message for k in ("已尝试发送", "已操作发送", "结果未确认", "未确认", "数据库未确认")):
            category = "attempted_uncertain"
        elif "窗口" in message:
            category = "window"
        elif "聊天记录窗口不支持发送" in message:
            category = "history_window"
        else:
            category = "other_failure"
        status_kind = "成功" if status == "成功" else ("失败" if status is not None else "missing")
        return {"category": category, "statusKind": status_kind, "messageLen": len(message)}

    def _classify_vendor_response(self, wa, db, resp, chat_id: str, before_seq: int, *, kind: str,
                                  expected_text: str | None, timeout: float | None = None,
                                  out_diag: dict | None = None) -> dict:
        """把 vendor 的 WxResponse 映射为发送结果。规则：拿不到本地库里的新消息 id 绝不报成功。

        out_diag（可选）回填脱敏诊断：vendorCategory/scanOk/newRows/newSelfRows/newSelfTextRows/matched/readbackWaitedMs。
        """
        info = self._vendor_response_info(resp)
        if out_diag is not None:
            out_diag.update({"vendorCategory": info["category"], "vendorMessageLen": info["messageLen"],
                             "vendorStatusKind": info["statusKind"]})
        category = info["category"]
        if category != "success":
            if category == "attempted_uncertain":
                # 上游说「已操作发送但未确认」不等于没发出去：以下游本地库里实际落的新行为准。
                # 回读到了自己刚发的同文消息 → 有 DB 证据，报成功；读不到 → 仍 UNKNOWN。
                rb = self._readback_confirm(db, chat_id, before_seq, kind=kind, expected_text=expected_text, timeout=timeout)
                if out_diag is not None:
                    out_diag.update(rb["stats"]); out_diag["readbackWaitedMs"] = rb["waitedMs"]
                if rb["ids"]:
                    self._logger.info("vendor reported uncertain but local db confirms kind=%s count=%d", kind, len(rb["ids"]))
                    return {"ok": True, "messageIds": rb["ids"], "channel": "uia", "foregroundTouched": True}
                return self._real_failure("WECHAT_SEND_UNKNOWN", "真实发送通道报告操作已提交但结果未确认，结果未知",
                                          "先只读查询最近消息确认是否已发出；不要立即重发", channel="uia", foreground=True)
            if category == "window":
                return self._real_failure("WECHAT_WINDOW_NOT_FOUND", "真实发送通道找不到可用的微信窗口（未发出）",
                                          "保持微信已登录且主窗口可见后重试", channel="uia", foreground=True)
            if category == "history_window":
                return self._real_failure("WECHAT_FEATURE_DISABLED", "当前微信窗口是聊天记录窗口，不支持发送",
                                          "让微信主窗口停留在聊天页后重试", channel="uia", foreground=False)
            self._logger.warning("vendor send reported failure kind=%s statusKind=%s messageLen=%d",
                                 kind, info["statusKind"], info["messageLen"])
            return self._real_failure("WECHAT_HELPER_ERROR", "真实发送通道报告失败（按未发出处理）",
                                      "查看小助手日志；确认微信窗口状态与账号登录后重试", channel="uia", foreground=True)
        rb = self._readback_confirm(db, chat_id, before_seq, kind=kind, expected_text=expected_text, timeout=timeout)
        if out_diag is not None:
            out_diag.update(rb["stats"]); out_diag["readbackWaitedMs"] = rb["waitedMs"]
        if not rb["ids"]:
            return self._real_failure("WECHAT_SEND_UNKNOWN", "发送通道报告已发送，但未能从本地库读到对应的新消息 id，结果未知",
                                      "先只读查询最近消息确认是否已发出；不要立即用同一或新的 clientMsgId 重发", channel="uia", foreground=True)
        return {"ok": True, "messageIds": rb["ids"], "channel": "uia", "foregroundTouched": True}

    def _log_send_diag(self, kind: str, chat_id: str, diag: dict, t_start: float, attempts: int, max_attempts: int) -> None:
        """S8 阶段2B 脱敏诊断（只记计数/类别/长度/耗时；绝不记正文、完整 wxid、令牌、完整 msgId）。"""
        try:
            self._logger.info(
                "send diag kind=%s chat=%s attempt=%d/%d vendorStatusKind=%s vendorCategory=%s vendorMessageLen=%d "
                "beforeSeq=%s scanOk=%s newRows=%s newSelfRows=%s newSelfTextRows=%s matched=%s readbackWaitedMs=%s "
                "attemptMs=%s retryPlanned=%s finalCode=%s elapsedMs=%d",
                kind, mask_id(chat_id), attempts, max_attempts,
                diag.get("vendorStatusKind", "exception"), diag.get("vendorCategory", "exception"),
                int(diag.get("vendorMessageLen") or 0), diag.get("beforeSeq"),
                diag.get("scanOk"), diag.get("newRows"), diag.get("newSelfRows"), diag.get("newSelfTextRows"),
                diag.get("matched"), diag.get("readbackWaitedMs"), diag.get("attemptMs"),
                diag.get("retryPlanned"), diag.get("finalCode") or "", int((time.monotonic() - t_start) * 1000),
            )
        except Exception:
            pass

    def _typing_log(self, phase: str, *, chat_id: str, hold_ms: int = 0, value_len: int = 0,
                    reason: str = "", started: float | None = None) -> None:
        """P74-S9 R29 草稿占位脱敏日志：只记阶段/毫秒/长度/原因；绝不记正文、昵称、令牌、完整会话 id。"""
        try:
            elapsed = int((time.monotonic() - started) * 1000) if started is not None else 0
            self._logger.info(
                "typing draft phase=%s chat=%s holdMs=%d valueLen=%d reason=%s elapsedMs=%d",
                phase, mask_id(chat_id), max(0, int(hold_ms)), max(0, int(value_len)), reason or "", max(0, elapsed),
            )
        except Exception:
            pass

    def _typing_abort(self, gui, uia, *, chat_id: str, target: str, text: str, hold_ms: int, reason: str,
                      started: float) -> dict:
        """草稿阶段中止（未按回车 → 确定未发出）：只有能确认「仍是目标会话且输入框逐字等于我们放的草稿」
        时才用 vendor 的 UIA ValuePattern（_set_text）清空；不用键盘事件（焦点可能已在别处）。
        用户内容/切换后的其它会话/读不回来的现场一律保留、不覆盖、不发送、不重试。"""
        clean_state = "skipped"
        try:
            cur_chat = uia.current_chat() if uia is not None else None
            if uia is not None and _typing_chat_matches(cur_chat, target):
                try:
                    ctrl2 = uia._chat_input()
                except Exception:
                    ctrl2 = None
                val = _typing_read_value(uia, ctrl2)
                if _typing_text_equal(uia, text, val):
                    setter = getattr(uia, "_set_text", None)
                    if callable(setter):
                        try:
                            setter(ctrl2, "")
                        except Exception:
                            pass
                    cleared = _typing_read_value(uia, ctrl2) == ""
                    clean_state = "cleared" if cleared else "clean_failed"
                elif isinstance(val, str) and val.strip():
                    clean_state = "user_content_preserved"
                elif val == "":
                    clean_state = "already_empty"
                else:
                    clean_state = "unreadable_preserved"
            else:
                clean_state = "chat_changed_preserved"
        except Exception:
            clean_state = "error_preserved"
        self._typing_log("abort", chat_id=chat_id, hold_ms=hold_ms, value_len=len(text),
                         reason=f"{reason}/{clean_state}", started=started)
        if clean_state == "user_content_preserved":
            error = "草稿占位被中断，未发送任何消息：输入框内容已被改动，已保留你的内容未覆盖"
            hint = "稍后再试；输入框里现在是你的内容，本次不会清空、不会回车、不会自动重试"
        else:
            error = "草稿占位被中断，未发送任何消息：微信会话/窗口/焦点变化或草稿被改动，或回读/清理未确认"
            hint = "稍后再试；如输入框里仍有本次草稿请手动删除；本次不会自动重试或改用普通发送"
        return self._real_failure("WECHAT_TYPING_DRAFT_INTERRUPTED", error, hint, channel="uia", foreground=True)

    def _send_text_with_typing_draft(self, wa, db, gui, *, chat_id: str, target: str, before_seq: int,
                                     text: str, hold_ms: int):
        """P74-S9 R29 草稿占位发送（实验性；只在主人显式开启的纯文字路径被调用）。

        流程：输入前能力检查（失败 → 返回 "fallback"，调用方走一次现有普通发送）
        → 确认目标会话/输入框为空且可回读 → vendor input_text 放入真实待发正文 → 逐字回读
        → 保持 hold_ms（期间只读守护：前台主窗/会话/正文/焦点；不按回车）
        → 到点最终逐字校验（正文相同不再替换）→ vendor click_send 只按一次回车
        → 现有本地库回读确认链（成功须有新 self 正文行；读不到 → WECHAT_SEND_UNKNOWN，不重投/不二次回车）。
        草稿阶段任何不确定/被干扰：不覆盖用户内容、不发送、不回落、不重试。
        """
        started = time.monotonic()
        # D0：任何输入前的能力检查。任一步不满足 → 安全回退普通发送（未触碰输入框内容）。
        try:
            uia = gui._get_uia() if hasattr(gui, "_get_uia") else None
        except Exception:
            uia = None
        if uia is None or not all(hasattr(uia, n) for n in ("ensure_window", "current_chat", "_chat_input", "_read_edit_value")):
            self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="no_uia_readback", started=started)
            return "fallback"
        try:
            if not uia.ensure_window():
                self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="window_unavailable", started=started)
                return "fallback"
        except Exception:
            self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="window_check_error", started=started)
            return "fallback"
        try:
            cur = uia.current_chat()
            if not _typing_chat_matches(cur, target):
                try:
                    if hasattr(gui, "open_chat"):
                        gui.open_chat(target)
                    elif hasattr(uia, "open_chat"):
                        uia.open_chat(target)
                except Exception:
                    pass
                cur = uia.current_chat()
                if not _typing_chat_matches(cur, target):
                    self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="chat_not_confirmed", started=started)
                    return "fallback"
            ctrl = uia._chat_input()
            if ctrl is None:
                self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="input_not_found", started=started)
                return "fallback"
            existing = _typing_read_value(uia, ctrl)
        except Exception:
            self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="precheck_error", started=started)
            return "fallback"
        if existing is None:
            self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="readback_unsupported", started=started)
            return "fallback"
        if existing.strip():
            # 输入框已有内容（可能是用户的草稿）：不覆盖、不回落普通发送（普通发送会全选清空）。
            self._typing_log("abort", chat_id=chat_id, hold_ms=hold_ms, value_len=len(existing),
                             reason="input_not_empty/preserved", started=started)
            return self._real_failure("WECHAT_TYPING_DRAFT_INTERRUPTED",
                                      "输入框里已有内容，草稿占位未开始，也未发送任何消息",
                                      "请先手动处理输入框里的内容，稍后再试；本次没有清空或覆盖它", channel="uia", foreground=True)

        # D1：把真实待发正文放进输入框（vendor 现有 input_text：点击聚焦 + 剪贴板粘贴），再逐字回读。
        got = None
        placed = False
        try:
            gui.input_text(text)
            got = _typing_read_value(uia, uia._chat_input())
            placed = _typing_text_equal(uia, text, got)
        except Exception as exc:
            self._logger.warning("typing draft input_text raised type=%s", type(exc).__name__)
        if not placed:
            if isinstance(got, str) and got.strip() == "":
                # 输入框确认仍是空的：我们什么都没放进去 → 安全回退普通发送一次（原有延迟节奏）。
                self._typing_log("fallback", chat_id=chat_id, hold_ms=hold_ms, reason="draft_not_placed", started=started)
                return "fallback"
            if isinstance(got, str) and got.strip():
                self._typing_log("abort", chat_id=chat_id, hold_ms=hold_ms, value_len=len(got),
                                 reason="draft_mismatch/preserved", started=started)
                return self._real_failure("WECHAT_TYPING_DRAFT_INTERRUPTED",
                                          "草稿放入后回读不一致，未发送任何消息；输入框里的内容不是本次待发正文，已保留现场",
                                          "稍后再试；本次不会覆盖、不会回车、不会自动重试", channel="uia", foreground=True)
            self._typing_log("abort", chat_id=chat_id, hold_ms=hold_ms, value_len=len(text),
                             reason="draft_readback_failed", started=started)
            return self._real_failure("WECHAT_TYPING_DRAFT_INTERRUPTED",
                                      "草稿放入后无法回读确认，未发送任何消息",
                                      "稍后再试；本次不会按回车，也不会自动重试", channel="uia", foreground=True)
        self._typing_log("placed", chat_id=chat_id, hold_ms=hold_ms, value_len=len(text), started=started)

        # D2：保持 hold_ms（就是原本要等的延迟，调用方已不再另外 sleep），期间与到点只读守护。
        def _guard() -> str:
            if not _typing_foreground_ok(gui):
                return "focus_or_window_changed"
            try:
                if not _typing_chat_matches(uia.current_chat(), target):
                    return "chat_changed"
                ctrl_now = uia._chat_input()
                if ctrl_now is None:
                    return "input_missing"
                val = _typing_read_value(uia, ctrl_now)
                if val is None:
                    return "readback_failed"
                if not _typing_text_equal(uia, text, val):
                    return "draft_changed"
                if not _typing_control_focus_ok(ctrl_now):
                    return "control_focus_lost"
                return ""
            except Exception:
                return "readback_error"

        deadline = time.monotonic() + (hold_ms / 1000.0)
        reason = _guard()
        while not reason:
            left = deadline - time.monotonic()
            if left <= 0:
                break
            time.sleep(min(TYPING_DRAFT_POLL_SEC, left))
            reason = _guard()
        if reason:
            return self._typing_abort(gui, uia, chat_id=chat_id, target=target, text=text, hold_ms=hold_ms,
                                      reason=reason, started=started)

        # D3：到点后最终正文校验。草稿 == 最终正文（真实待发正文），相等就不再做全选替换；
        # 不一致时也绝不再输入/覆盖（只按安全中止处理），避免把用户内容当成我们的草稿。
        try:
            current = _typing_read_value(uia, uia._chat_input())
        except Exception:
            current = None
        if not _typing_text_equal(uia, text, current):
            return self._typing_abort(gui, uia, chat_id=chat_id, target=target, text=text, hold_ms=hold_ms,
                                      reason="final_mismatch", started=started)
        if getattr(gui, "_pending_text", None) != text:
            # vendor click_send 回车前会用 _pending_text 再做一次自检；不是最终正文就不按回车。
            return self._typing_abort(gui, uia, chat_id=chat_id, target=target, text=text, hold_ms=hold_ms,
                                      reason="pending_text_mismatch", started=started)
        final_reason = _guard()
        if final_reason:
            return self._typing_abort(gui, uia, chat_id=chat_id, target=target, text=text, hold_ms=hold_ms,
                                      reason=final_reason, started=started)

        # D4：只按一次回车（vendor click_send：_pending_text_ok + _input_box_has_text 后再投递一次 Enter）。
        # 之后绝不重输/重按/自动重试；成功与否只看现有本地库回读确认链。
        t_submit = time.monotonic()
        attempted = False
        resp = None
        try:
            sent_ok = bool(gui.click_send())
            attempted = bool(getattr(gui, "_send_attempted", False))
            if sent_ok:
                resp = {"status": "成功", "message": "消息已发送"}
            elif attempted:
                resp = {"status": "失败", "message": "已尝试发送但结果未确认，为避免重复发送不再自动重试"}
        except Exception as exc:
            # 异常可能发生在回车已投递之后：按可能已发处理，只读库回读，不重按。
            attempted = True
            self._logger.warning("typing draft submit raised type=%s", type(exc).__name__)
        finally:
            self._release_foreground(gui)
        if resp is None and not attempted:
            # vendor 的发送前自检没通过 → 确定没按回车：只清我们自己的草稿（安全清理），不重试/不回落。
            return self._typing_abort(gui, uia, chat_id=chat_id, target=target, text=text, hold_ms=hold_ms,
                                      reason="vendor_precheck_failed", started=started)
        diag = {"attempt": 1, "beforeSeq": before_seq}
        if resp is None:
            rb = self._readback_confirm(db, chat_id, before_seq, kind="text", expected_text=text)
            diag.update(rb["stats"])
            diag["readbackWaitedMs"] = rb["waitedMs"]
            diag.setdefault("vendorCategory", "exception")
            diag.setdefault("vendorStatusKind", "exception")
            if rb["ids"]:
                outcome = {"ok": True, "messageIds": rb["ids"], "channel": "uia", "foregroundTouched": True}
            else:
                outcome = self._real_failure("WECHAT_SEND_UNKNOWN", "草稿占位提交时真实通道抛出异常，结果未知",
                                             "先只读查询最近消息确认是否已发出；不要立即重发", channel="uia", foreground=True)
        else:
            outcome = self._classify_vendor_response(wa, db, resp, chat_id, before_seq, kind="text",
                                                     expected_text=text, out_diag=diag)
        diag["finalCode"] = "" if outcome.get("ok") else str(outcome.get("code") or "")
        diag["attemptMs"] = int((time.monotonic() - t_submit) * 1000)
        diag["retryPlanned"] = False
        self._log_send_diag("text", chat_id, diag, t_submit, 1, 1)
        self._typing_log("submitted", chat_id=chat_id, hold_ms=hold_ms, value_len=len(text),
                         reason=("ok" if outcome.get("ok") else str(outcome.get("code") or "")), started=t_submit)
        return outcome

    def _send_with_confirm(self, wa, db, gui, *, kind: str, chat_id: str, target: str, before_seq: int,
                           text: str | None = None, file_path: str | None = None,
                           expected_text: str | None = None) -> dict:
        """vendor 提交 + 自有本地库回读确认 + 有界安全重试（仅成功/已尝试未确认且库里没有任何新 self 行时，至多 1 次）。"""
        t_start = time.monotonic()
        attempts = 0
        max_attempts = 1 + max(0, int(SEND_NO_LANDING_RETRY_MAX))
        unknown_error = "发送文本时真实通道抛出异常，结果未知" if kind == "text" else "发送图片时真实通道抛出异常，结果未知"
        while True:
            attempts += 1
            t_attempt = time.monotonic()
            diag = {"attempt": attempts, "beforeSeq": before_seq}
            category = "exception"
            resp = None
            call_failed = False
            try:
                # verify=False：上游 verify 写死 sender_id==2（见 _find_sent_ids 注释），
                # 发送结果一律由下面的本地库回读确认；不用上游 verify。
                if kind == "text":
                    resp = gui.send_msg(text, who=target, verify=False)
                else:
                    resp = gui.send_image(file_path, who=target, verify=False)
                info = self._vendor_response_info(resp)
                category = info["category"]
            except Exception as exc:
                call_failed = True
                self._logger.warning("vendor send_%s raised type=%s attempt=%d/%d",
                                     "msg" if kind == "text" else "image", type(exc).__name__, attempts, max_attempts)
            finally:
                self._release_foreground(gui)
            if resp is not None:
                outcome = self._classify_vendor_response(wa, db, resp, chat_id, before_seq, kind=kind,
                                                         expected_text=expected_text, out_diag=diag)
            else:
                # 通道抛异常（可能已发出/可能没发）：只回读确认，绝不自动重试。
                rb = self._readback_confirm(db, chat_id, before_seq, kind=kind, expected_text=expected_text)
                diag.update(rb["stats"]); diag["readbackWaitedMs"] = rb["waitedMs"]
                diag.setdefault("vendorCategory", "exception"); diag.setdefault("vendorStatusKind", "exception")
                if rb["ids"]:
                    self._logger.info("vendor send raised but local db confirms kind=%s count=%d", kind, len(rb["ids"]))
                    outcome = {"ok": True, "messageIds": rb["ids"], "channel": "uia", "foregroundTouched": True}
                else:
                    outcome = self._real_failure("WECHAT_SEND_UNKNOWN", unknown_error,
                                                 "先只读查询最近消息确认是否已发出；不要立即重发", channel="uia", foreground=True)
            diag["finalCode"] = "" if outcome.get("ok") else str(outcome.get("code") or "")
            diag["attemptMs"] = int((time.monotonic() - t_attempt) * 1000)
            # 只有「确定没发出去」才允许自动再试一次：vendor 成功/已尝试未确认 + 回读扫描成功 + 没有任何新 self 行 + 未抛异常。
            # 有任何新 self 行（哪怕正文不符）→ 可能已发或内容异常，绝不重试；仍如实 UNKNOWN。
            can_retry = (
                not call_failed
                and attempts < max_attempts
                and category in ("success", "attempted_uncertain")
                and diag.get("scanOk") is True
                and int(diag.get("newSelfRows") or 0) == 0
            )
            diag["retryPlanned"] = bool(can_retry)
            self._log_send_diag(kind, chat_id, diag, t_start, attempts, max_attempts)
            if outcome.get("ok") or not can_retry:
                return outcome
            try:
                before_seq = max(before_seq, self._latest_seq(db, chat_id))
            except Exception as exc:
                self._logger.warning("retry watermark refresh failed type=%s; not retrying", type(exc).__name__)
                return outcome
            self._logger.warning("vendor reported %s but local db has no new self row; bounded retry kind=%s chat=%s attempt=%d/%d",
                                 category, kind, mask_id(chat_id), attempts + 1, max_attempts)

    def send_text(self, *, chat_id: str, chat_type: str, text: str, quote_message_id: str | None, client_msg_id: str,
                  typing_draft: dict | None = None) -> dict:
        if quote_message_id:
            return self._real_failure("WECHAT_FEATURE_DISABLED",
                                      "当前真实微信通道暂不支持引用发送（未发出，整批气泡已中止）",
                                      "不要传 quoteMessageId（仅协议预留）；去掉该参数后重新发纯文字即可")
        with self._lock:
            try:
                wa = self._load_vendor()
                db = self._db_ready()
                gui = self._get_gui(wa)
                target = self._display_name(db, chat_id)
                before_seq = self._latest_seq(db, chat_id)
            except HelperError as exc:
                return self._real_failure(exc.code, exc.error, exc.hint)
            except Exception as exc:
                self._logger.warning("send_text pre-send init failed type=%s", type(exc).__name__)
                return self._real_failure("WECHAT_WINDOW_NOT_FOUND", "找不到可用的微信主窗口或无法初始化发送通道（未发出）",
                                          "保持微信已登录且主窗口可用后重试")
            draft = _normalize_typing_draft(typing_draft)
            if draft is not None:
                outcome = self._send_text_with_typing_draft(wa, db, gui, chat_id=chat_id, target=target,
                                                            before_seq=before_seq, text=text, hold_ms=draft["holdMs"])
                if outcome != "fallback":
                    return outcome
                # "fallback"：输入前就确认不具备草稿能力/无落脚点（未触碰输入框内容）→ 走一次现有普通发送。
            return self._send_with_confirm(wa, db, gui, kind="text", chat_id=chat_id, target=target,
                                           before_seq=before_seq, text=text, expected_text=text)

    def send_media(self, *, kind: str, chat_id: str, chat_type: str, file_path: str, duration_ms: int | None,
                   client_msg_id: str) -> dict:
        if kind != "image":
            return self._real_failure("WECHAT_FEATURE_DISABLED", "表情包/语音发送在真实通道尚未实现（S3 不假装成功）",
                                      "S6 真机验证后再开放；当前只尝试真实图片发送")
        with self._lock:
            try:
                wa = self._load_vendor()
                db = self._db_ready()
                gui = self._get_gui(wa)
                target = self._display_name(db, chat_id)
                before_seq = self._latest_seq(db, chat_id)
            except HelperError as exc:
                return self._real_failure(exc.code, exc.error, exc.hint)
            except Exception as exc:
                self._logger.warning("send_image pre-send init failed type=%s", type(exc).__name__)
                return self._real_failure("WECHAT_WINDOW_NOT_FOUND", "找不到可用的微信主窗口或无法初始化发送通道（未发出）",
                                          "保持微信已登录且主窗口可用后重试")
            return self._send_with_confirm(wa, db, gui, kind="image", chat_id=chat_id, target=target,
                                           before_seq=before_seq, file_path=file_path, expected_text=None)

    # ── 朋友圈读取（尽力而为；映射字段待真机；互动在 S3 继承基类 FEATURE_DISABLED）────
    def list_moments(self, limit: int, before: str | None) -> dict:
        with self._lock:
            try:
                wa = self._load_vendor()
                db = self._db_ready()
                offset = 0
                if before is not None:
                    if not str(before).isdigit():
                        raise not_found("before 游标无效", "使用上一页返回的 nextCursor")
                    offset = int(before)
                feeds = wa.MomentDB(db).get_moments(limit=limit + 1, offset=offset) or []
            except HelperError:
                raise
            except Exception as exc:
                self._logger.warning("vendor moments read failed type=%s", type(exc).__name__)
                raise helper_error("读取朋友圈失败（真实适配层为尽力而为、待真机验证）", "S6 真机验证后再依赖朋友圈读取")
            has_more = len(feeds) > limit
            self_id = self._self_id(db)
            moments = []
            for feed in feeds[:limit]:
                try:
                    moments.append(self._feed_to_moment(feed, self_id, offset + len(moments)))
                except Exception as exc:
                    self._logger.warning("moment feed mapping skipped type=%s", type(exc).__name__)
            return {"moments": moments, "nextCursor": str(offset + limit) if has_more else None}

    @staticmethod
    def _feed_to_moment(feed: dict, self_id: str, index: int) -> dict:
        if not isinstance(feed, dict):
            raise ValueError("bad feed")
        raw_id = feed.get("id") if feed.get("id") not in (None, "") else feed.get("tid")
        moment_id = str(raw_id if raw_id not in (None, "") else f"moment-{index}")
        ct = feed.get("create_time") or 0
        ts = int(ct) * 1000 if 0 <= float(ct) < 1e11 else int(ct)
        media = []
        for i, img in enumerate(feed.get("images") or []):
            if not isinstance(img, dict):
                continue
            media.append({"mediaId": str(img.get("md5") or f"{moment_id}-img-{i}"), "type": "image", "mime": "",
                          "sizeBytes": int(img.get("size") or 0), "durationMs": 0,
                          "width": int(img.get("width") or 0), "height": int(img.get("height") or 0)})
        likes = feed.get("likes") or []
        liked_by_me = any(isinstance(x, dict) and x.get("username") == self_id for x in likes)
        comments = []
        for i, c in enumerate(feed.get("comments") or []):
            if not isinstance(c, dict):
                continue
            cct = c.get("create_time") or 0
            comments.append({"commentId": str(c.get("id") or f"{moment_id}-comment-{i}"),
                             "authorId": str(c.get("username") or ""), "authorName": str(c.get("nickname") or ""),
                             "text": str(c.get("content") or c.get("text") or ""),
                             "timestamp": int(cct) * 1000 if 0 <= float(cct) < 1e11 else int(cct)})
        return {"momentId": moment_id, "authorId": str(feed.get("username") or ""), "authorName": str(feed.get("nickname") or ""),
                "text": str(feed.get("text") or ""), "timestamp": max(0, ts), "media": media,
                "likeCount": len(likes), "likedByMe": bool(liked_by_me), "comments": comments, "cursor": str(index)}
