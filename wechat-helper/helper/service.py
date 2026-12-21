"""小助手业务层：与 HTTP 无关，可单独单测。

负责：契约校验、版本闸、账号守卫、发送幂等（clientMsgId）、受管媒体路径、
入站消息归一/去重/自消息过滤、消息索引（供媒体取回）、日志脱敏口径。
适配层（adapter）只做「手和眼」，安全闸在服务层再做一遍，不信任调用方也不信任适配层。
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import threading
import time
from collections import OrderedDict

from . import HELPER_VERSION, PROTOCOL_VERSION, SUPPORTED_WECHAT_VERSION
from .contract import (CHAT_TYPES, MEDIA_TYPES, SEND_CHANNELS, SEND_KINDS, is_valid_client_msg_id,
                       normalize_inbound_message, normalize_send_result, validate_send_request)
from .errors import HelperError, feature_disabled, helper_error, invalid_request, not_found
from .logging_utils import get_logger, mask_id

DEFAULT_PAGE_LIMIT = 50
MAX_PAGE_LIMIT = 100
DEFAULT_MOMENTS_LIMIT = 20
MAX_MOMENTS_LIMIT = 50
MESSAGE_INDEX_CAP = 5000
IDEMPOTENCY_TTL_SEC = 24 * 3600
_DEFINITE_SEND_CODES = frozenset({
    "WECHAT_VERSION_UNSUPPORTED", "WECHAT_ACCOUNT_GUARD_REJECTED", "WECHAT_NOT_LOGGED_IN",
    "WECHAT_WINDOW_NOT_FOUND", "WECHAT_FOREGROUND_DENIED", "WECHAT_FEATURE_DISABLED",
    "WECHAT_RATE_LIMITED", "WECHAT_INVALID_SEND_REQUEST", "WECHAT_NOT_FOUND",
    # P74-S9 R29：草稿占位阶段的确定未发出（未按回车 / 已确认未落库）失败；不得记成已发送或 unknown。
    "WECHAT_TYPING_DRAFT_INTERRUPTED",
})


def _clamp_int(raw, default: int, low: int, high: int, name: str) -> int:
    if raw is None or raw == "":
        return default
    if isinstance(raw, bool):
        raise invalid_request(f"{name} 必须是整数", f"{name} 取值 {low}–{high}，越界会被夹紧")
    try:
        if isinstance(raw, str):
            if not raw.strip().lstrip("+-").isdigit():
                raise ValueError
            value = int(raw.strip())
        elif isinstance(raw, int):
            value = raw
        else:
            raise ValueError
    except (TypeError, ValueError):
        raise invalid_request(f"{name} 必须是整数", f"{name} 取值 {low}–{high}，越界会被夹紧")
    return max(low, min(high, value))


def _safe_segment(value) -> bool:
    return (isinstance(value, str) and 0 < len(value) <= 256 and not any(ch in value for ch in ("/", "\\", "\x00", "\r", "\n"))
            and value not in (".", ".."))


class HelperService:
    def __init__(self, adapter, *, expected_account: str | None, data_dir: str,
                 helper_version: str = HELPER_VERSION, logger=None, send_dirs: list[str] | None = None,
                 now_fn=None, idempotency_ttl_sec: float = IDEMPOTENCY_TTL_SEC):
        self.adapter = adapter
        self.expected_account = (expected_account or "").strip()
        self.data_dir = os.path.abspath(data_dir)
        self.media_dir = os.path.join(self.data_dir, "media")
        os.makedirs(self.media_dir, exist_ok=True)
        # P73-S6：朋友圈只读快照（不写聊天记忆）；由 list_moments 第一页（before 为空）时原子写入。
        self.moments_dir = os.path.join(self.data_dir, "moments")
        self.moments_snapshot_file = os.path.join(self.moments_dir, "latest.json")
        roots = [os.path.realpath(self.media_dir)]
        for extra in send_dirs or []:
            if extra:
                roots.append(os.path.realpath(os.path.abspath(extra)))
        self.send_roots = sorted(set(os.path.normcase(r) for r in roots))
        self.helper_version = helper_version
        self._logger = logger or get_logger()
        self._now = now_fn or time.time
        self.idempotency_ttl_sec = float(idempotency_ttl_sec)
        self._lock = threading.RLock()
        self._send_lock = threading.Lock()
        self._idem: dict[str, dict] = {}
        self._moment_idem: dict[str, dict] = {}
        self._moment_lock = threading.Lock()
        self._messages_index: "OrderedDict[str, dict]" = OrderedDict()

    # ── 小工具 ──────────────────────────────────────────────────────────────
    def _adapter_name(self) -> str:
        return str(getattr(self.adapter, "name", "unknown"))

    def _base_health_fields(self) -> dict:
        return {"protocolVersion": PROTOCOL_VERSION, "helperVersion": self.helper_version,
                "supportedVersion": SUPPORTED_WECHAT_VERSION, "adapter": self._adapter_name(),
                "simulated": bool(getattr(self.adapter, "simulated", False))}

    def _log(self, level: str, msg: str, *args) -> None:
        try:
            getattr(self._logger, level)(msg, *args)
        except Exception:
            pass

    def _health_raw(self) -> dict:
        raw = self.adapter.health()
        return raw if isinstance(raw, dict) else {}

    # ── 健康 / 版本握手 ──────────────────────────────────────────────────────
    def health(self) -> dict:
        try:
            raw = self._health_raw()
        except Exception as exc:
            self._log("error", "health probe raised type=%s", type(exc).__name__)
            raw = {"ok": False, "code": "WECHAT_HELPER_ERROR", "error": "读取小助手状态失败",
                   "hint": "查看小助手日志（--log-file）与依赖安装；不要当作已登录"}
        if raw.get("ok") is False:
            out = {"ok": False, "code": str(raw.get("code") or "WECHAT_HELPER_ERROR"),
                   "error": str(raw.get("error") or "小助手当前不可用"),
                   "hint": str(raw.get("hint") or "查看小助手日志")}
            out.update(self._base_health_fields())
            for key in ("wechatVersion", "loggedIn", "windowFound", "account", "missingDependencies", "dependencies", "detail"):
                if key in raw:
                    out[key] = copy.deepcopy(raw[key])
            if isinstance(raw.get("retryAfterMs"), (int, float)) and not isinstance(raw.get("retryAfterMs"), bool) and raw["retryAfterMs"] >= 0:
                out["retryAfterMs"] = int(raw["retryAfterMs"])
            return out
        wv = raw.get("wechatVersion")
        wv = wv.strip() if isinstance(wv, str) and wv.strip() else "unknown"
        logged_in = raw.get("loggedIn") is True
        account = None
        if logged_in and isinstance(raw.get("account"), dict):
            acc_id = raw["account"].get("id")
            acc_name = raw["account"].get("name")
            if isinstance(acc_id, str) and acc_id.strip():
                account = {"id": acc_id.strip(), "name": acc_name.strip() if isinstance(acc_name, str) else ""}
        if account is None:
            logged_in = False
        out = {"ok": True, "protocolVersion": PROTOCOL_VERSION, "helperVersion": self.helper_version,
               "wechatVersion": wv, "supportedVersion": SUPPORTED_WECHAT_VERSION,
               "supported": wv == SUPPORTED_WECHAT_VERSION, "loggedIn": logged_in,
               "windowFound": raw.get("windowFound") is True, "account": account,
               "adapter": self._adapter_name(), "simulated": bool(getattr(self.adapter, "simulated", False))}
        for key in ("dependencies", "detail", "loginWindowFound", "versionSource"):
            if key in raw:
                out[key] = copy.deepcopy(raw[key])
        return out

    # ── 会话列表 ────────────────────────────────────────────────────────────
    def list_chats(self) -> dict:
        try:
            rows = self.adapter.list_chats()
        except HelperError:
            raise
        except Exception as exc:
            self._log("error", "list_chats failed type=%s", type(exc).__name__)
            raise helper_error("读取会话列表失败", "查看小助手日志；微信可能正在重启或本地库不可读")
        out, dropped = [], 0
        for row in rows or []:
            if not isinstance(row, dict):
                dropped += 1
                continue
            chat_id = row.get("chatId")
            chat_type = row.get("chatType")
            if not isinstance(chat_id, str) or not chat_id.strip() or chat_type not in CHAT_TYPES:
                dropped += 1
                continue
            name = row.get("name") if isinstance(row.get("name"), str) else ""
            last_at = row.get("lastMessageAt")
            last_at = int(last_at) if isinstance(last_at, (int, float)) and not isinstance(last_at, bool) and last_at >= 0 else 0
            unread = row.get("unreadCount")
            unread = int(unread) if isinstance(unread, (int, float)) and not isinstance(unread, bool) and unread >= 0 else 0
            last_id = row.get("lastMessageId") if isinstance(row.get("lastMessageId"), str) else ""
            out.append({"chatId": chat_id.strip(), "chatType": chat_type, "name": name, "lastMessageAt": last_at,
                        "unreadCount": unread, "lastMessageId": last_id})
        if dropped:
            self._log("warning", "list_chats dropped invalid rows count=%d", dropped)
        return {"ok": True, "chats": out}

    def _require_chat(self, chat_id) -> dict:
        if not _safe_segment(chat_id):
            raise not_found("会话 id 非法或不存在", "先调用 GET /v1/chats 获取有效 chatId")
        chat = self.adapter.chat_info(chat_id)
        if not chat:
            raise not_found("会话不存在", "先调用 GET /v1/chats 获取有效 chatId")
        return chat

    # ── 消息（增量 / 历史）──────────────────────────────────────────────────
    def get_messages(self, chat_id: str, *, since: str | None = None, before: str | None = None, limit=None) -> dict:
        self._require_chat(chat_id)
        since = since or None
        before = before or None
        if since is not None and before is not None:
            raise invalid_request("since 与 before 不能同时使用", "增量轮询传 since（上次的 nextCursor）；翻历史传 before（某条 msgId）")
        page_limit = _clamp_int(limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT, "limit")
        try:
            page = self.adapter.get_messages_page(chat_id, since=since, before=before, limit=page_limit)
        except HelperError:
            raise
        except Exception as exc:
            self._log("error", "get_messages failed chat=%s type=%s", mask_id(chat_id), type(exc).__name__)
            raise helper_error("读取消息失败", "查看小助手日志；微信可能正在重启或本地库不可读")
        if not isinstance(page, dict):
            raise helper_error("读取消息失败：适配层返回格式不合法", "查看小助手日志")
        account = None
        try:
            raw_health = self._health_raw()
            if isinstance(raw_health.get("account"), dict) and isinstance(raw_health["account"].get("id"), str):
                account = raw_health["account"]["id"].strip() or None
        except Exception:
            account = None
        messages, seen, dropped = [], set(), 0
        for raw in page.get("messages") or []:
            result = normalize_inbound_message(raw)
            if not result.get("ok"):
                dropped += 1
                continue
            msg = result["message"]
            if msg["chatId"] != chat_id:
                dropped += 1
                continue
            if account and msg["senderId"] == account:
                # 自己发的消息不当入站（适配层应已排除；这里再兜一层）。
                continue
            if msg["msgId"] in seen:
                continue
            seen.add(msg["msgId"])
            messages.append(msg)
        messages.sort(key=lambda m: m["timestamp"])  # 稳定排序：同毫秒保持适配层顺序
        for msg in messages:
            self._index_message(msg)
        if dropped:
            self._log("warning", "get_messages dropped invalid messages chat=%s count=%d", mask_id(chat_id), dropped)
        next_cursor = page.get("nextCursor")
        if next_cursor is not None and not isinstance(next_cursor, str):
            next_cursor = None
        return {"ok": True, "messages": messages, "nextCursor": next_cursor, "hasMore": page.get("hasMore") is True}

    def _index_message(self, msg: dict) -> None:
        entry = {"chatId": msg["chatId"], "mediaIds": {m["mediaId"] for m in msg.get("media") or []}}
        with self._lock:
            if msg["msgId"] in self._messages_index:
                self._messages_index.move_to_end(msg["msgId"])
            self._messages_index[msg["msgId"]] = entry
            while len(self._messages_index) > MESSAGE_INDEX_CAP:
                self._messages_index.popitem(last=False)

    # ── 群成员 ──────────────────────────────────────────────────────────────
    def list_members(self, chat_id: str) -> dict:
        chat = self._require_chat(chat_id)
        if chat.get("chatType") != "group":
            raise not_found("私聊会话没有群成员列表", "只有群聊（chatType=group）支持成员查询")
        try:
            rows = self.adapter.list_members(chat_id)
        except HelperError:
            raise
        except Exception as exc:
            self._log("error", "list_members failed chat=%s type=%s", mask_id(chat_id), type(exc).__name__)
            raise helper_error("读取群成员失败", "查看小助手日志")
        out, dropped = [], 0
        for row in rows or []:
            if not isinstance(row, dict) or not isinstance(row.get("userId"), str) or not row["userId"].strip():
                dropped += 1
                continue
            out.append({"userId": row["userId"].strip(),
                        "name": row.get("name") if isinstance(row.get("name"), str) else "",
                        "alias": row.get("alias") if isinstance(row.get("alias"), str) else "",
                        "isAdmin": row.get("isAdmin") is True})
        if dropped:
            self._log("warning", "list_members dropped invalid rows chat=%s count=%d", mask_id(chat_id), dropped)
        return {"ok": True, "members": out}

    # ── 媒体 ────────────────────────────────────────────────────────────────
    def fetch_media(self, msg_id: str, media_id: str) -> dict:
        if not _safe_segment(msg_id) or not _safe_segment(media_id):
            raise not_found("消息或媒体 id 非法/不存在", "从 GET /v1/chats/:id/messages 的 media[] 里取 mediaId")
        with self._lock:
            entry = self._messages_index.get(msg_id)
        if entry is None:
            raise not_found("消息不存在或本进程尚未拉取过", "先 GET /v1/chats/:id/messages 取回该消息与 mediaId，再取媒体")
        if media_id not in entry["mediaIds"]:
            raise not_found("媒体不存在或不属于该消息", "用该消息 media[].mediaId 重试")
        try:
            meta = self.adapter.fetch_media(msg_id, media_id, self.media_dir)
        except HelperError:
            raise
        except Exception as exc:
            self._log("error", "fetch_media failed msg=%s media=%s type=%s", mask_id(msg_id), mask_id(media_id), type(exc).__name__)
            raise helper_error("媒体下载失败", "稍后重试；持续失败查看小助手日志")
        if not isinstance(meta, dict):
            raise helper_error("媒体下载失败：适配层返回格式不合法", "查看小助手日志")
        path = meta.get("path")
        if not isinstance(path, str) or not path:
            raise helper_error("媒体下载失败：缺少落盘路径", "查看小助手日志")
        real_media = os.path.normcase(os.path.realpath(self.media_dir))
        real_path = os.path.normcase(os.path.realpath(path))
        inside = real_path == real_media or real_path.startswith(real_media + os.sep)
        if not inside or not os.path.isfile(real_path):
            self._log("error", "fetch_media rejected path outside managed media dir msg=%s", mask_id(msg_id))
            raise helper_error("媒体落盘路径越界或文件缺失，已拒绝返回", "小助手只允许把媒体写到受管 media 目录；查看小助手日志")
        mtype = meta.get("type")
        if mtype not in MEDIA_TYPES:
            raise helper_error("媒体下载失败：媒体类型不合法", "查看小助手日志")
        def _nonneg(value, default=0):
            if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
                return int(value)
            return default
        return {"ok": True, "media": {
            "mediaId": meta.get("mediaId") if isinstance(meta.get("mediaId"), str) and meta.get("mediaId") else media_id,
            "type": mtype,
            "mime": meta.get("mime") if isinstance(meta.get("mime"), str) else "",
            "sizeBytes": os.path.getsize(real_path),
            "durationMs": _nonneg(meta.get("durationMs")), "width": _nonneg(meta.get("width")),
            "height": _nonneg(meta.get("height")), "path": os.path.abspath(real_path),
        }}

    # ── 发送 ────────────────────────────────────────────────────────────────
    def _assert_managed_path(self, file_path: str) -> str:
        if not isinstance(file_path, str) or not os.path.isabs(file_path):
            raise HelperError("WECHAT_INVALID_SEND_REQUEST", "filePath 必须是本地绝对路径", "由桥接从受控媒体目录解析成本地绝对路径", http_status=400)
        real = os.path.realpath(file_path)
        norm = os.path.normcase(real)
        allowed = any(norm == root or norm.startswith(root + os.sep) for root in self.send_roots)
        if not allowed:
            raise HelperError("WECHAT_INVALID_SEND_REQUEST", "filePath 不在受管媒体目录内，已拒绝", "小助手只发送受管 media 目录（或启动时 --send-dir 指定目录）内的文件；不接受任意本机路径", http_status=400)
        if not os.path.isfile(real):
            raise HelperError("WECHAT_INVALID_SEND_REQUEST", "filePath 不存在或不是普通文件", "确认文件已由桥接下到受管媒体目录或已被清理", http_status=400)
        return real

    def _prune_idem(self, now: float) -> None:
        expired = [key for key, entry in self._idem.items()
                   if entry["state"] == "done" and now - entry["at"] > self.idempotency_ttl_sec]
        for key in expired:
            self._idem.pop(key, None)
            self._log("info", "idempotency entry expired keyHash=%s", hashlib.sha256(key.encode()).hexdigest()[:8])
        done_keys = [key for key, entry in self._idem.items() if entry["state"] == "done"]
        while len(self._idem) > 5000 and done_keys:
            self._idem.pop(done_keys.pop(0), None)

    @staticmethod
    def _fingerprint(kind: str, req: dict, real_path: str | None) -> str:
        material = {"kind": kind, "chatId": req["chatId"], "chatType": req["chatType"], "text": req.get("text"),
                    "quoteMessageId": req.get("quoteMessageId"), "filePath": real_path, "durationMs": req.get("durationMs")}
        return hashlib.sha256(json.dumps(material, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()

    @staticmethod
    def _failure(client_msg_id: str, code: str, error: str, hint: str, *, channel: str = "unknown",
                 foreground_touched: bool = False, retry_after_ms: int | None = None) -> dict:
        out = {"ok": False, "clientMsgId": client_msg_id, "code": code, "error": error, "hint": hint,
               "channel": channel if channel in SEND_CHANNELS else "unknown",
               "foregroundTouched": foreground_touched is True}
        if isinstance(retry_after_ms, (int, float)) and not isinstance(retry_after_ms, bool) and retry_after_ms >= 0:
            out["retryAfterMs"] = int(retry_after_ms)
        return out

    def send(self, kind: str, body) -> tuple[int, dict]:
        if kind not in SEND_KINDS:
            raise HelperError("WECHAT_INVALID_SEND_REQUEST", f"未知的发送类型：{kind!r}", "只支持 text / image / sticker / voice 四个端点", http_status=400)
        if not isinstance(body, dict):
            raise HelperError("WECHAT_INVALID_SEND_REQUEST", "发送请求必须是 JSON 对象", "见 docs/WECHAT-PROTOCOL.md §5", http_status=400)
        checked = validate_send_request({**body, "kind": kind})
        if not checked.get("ok"):
            raise HelperError(checked.get("code") or "WECHAT_INVALID_SEND_REQUEST", checked.get("error", ""), checked.get("hint", ""), http_status=400)
        req = checked["request"]
        try:
            chat = self.adapter.chat_info(req["chatId"])
        except HelperError as exc:
            if exc.code == "WECHAT_NOT_FOUND":
                raise
            # 适配层整体不可用（例如真实适配层缺依赖）：不在这里当 500 抛掉，
            # 继续走到幂等条目与发送闸，由发送闸返回 HTTP 200 + ok:false 的标准发送失败结果。
            chat = {"chatId": req["chatId"], "chatType": req["chatType"], "name": ""}
        if not chat:
            raise not_found("会话不存在", "先调用 GET /v1/chats 获取有效 chatId")
        if chat.get("chatType") != req["chatType"]:
            raise HelperError("WECHAT_INVALID_SEND_REQUEST", "chatType 与目标会话的真实类型不符", "群聊传 group，私聊传 private", http_status=400)
        real_path = None
        if kind != "text":
            real_path = self._assert_managed_path(req["filePath"])
        cid = req["clientMsgId"]
        fingerprint = self._fingerprint(kind, req, real_path)
        now = self._now()
        with self._lock:
            self._prune_idem(now)
            entry = self._idem.get(cid)
            if entry is not None:
                if entry["fingerprint"] != fingerprint:
                    raise HelperError("WECHAT_INVALID_REQUEST", "clientMsgId 已被用于另一条不同的发送请求", "每个不同的气泡/发送动作使用新的 clientMsgId；同一请求重试才复用", http_status=409)
                if entry["state"] == "pending":
                    raise HelperError("WECHAT_SEND_IN_PROGRESS", "同一 clientMsgId 正在发送中", "稍后用同一个 clientMsgId 重试以取回结果；不要换新 id 重发", http_status=409)
                result = copy.deepcopy(entry["result"])
                result["deduplicated"] = True
                self._log("info", "send deduplicated kind=%s keyHash=%s ok=%s", kind, hashlib.sha256(cid.encode()).hexdigest()[:8], result.get("ok"))
                return 200, result
            self._idem[cid] = {"state": "pending", "fingerprint": fingerprint, "result": None, "at": now}
        try:
            with self._send_lock:
                result = self._attempt_send(kind, req, real_path)
        except Exception as exc:  # 绝不把异常当成功
            self._log("error", "send unexpected error kind=%s type=%s", kind, type(exc).__name__)
            result = self._failure(cid, "WECHAT_SEND_UNKNOWN", "发送过程中出现未预期错误，结果未知", "先只读查询最近消息确认是否已经发出，不要立即重发")
        with self._lock:
            self._idem[cid] = {"state": "done", "fingerprint": fingerprint, "result": copy.deepcopy(result), "at": self._now()}
        self._log("info", "send kind=%s ok=%s channel=%s foregroundTouched=%s code=%s keyHash=%s",
                  kind, result.get("ok"), result.get("channel"), result.get("foregroundTouched"), result.get("code", ""),
                  hashlib.sha256(cid.encode()).hexdigest()[:8])
        return 200, copy.deepcopy(result)

    def _attempt_send(self, kind: str, req: dict, real_path: str | None) -> dict:
        cid = req["clientMsgId"]
        try:
            health = self._health_raw()
        except Exception as exc:
            self._log("error", "send health probe failed type=%s", type(exc).__name__)
            return self._failure(cid, "WECHAT_HELPER_ERROR", "读取小助手状态失败，未发送", "检查小助手日志/依赖后重试")
        if health.get("ok") is False:
            return self._failure(cid, str(health.get("code") or "WECHAT_HELPER_ERROR"),
                                 str(health.get("error") or "小助手当前不可用，未发送"), str(health.get("hint") or "查看小助手日志"))
        version = health.get("wechatVersion")
        version = version.strip() if isinstance(version, str) and version.strip() else "unknown"
        if version != SUPPORTED_WECHAT_VERSION:
            return self._failure(cid, "WECHAT_VERSION_UNSUPPORTED",
                                 f"微信版本 {version} 不在已验收范围（只支持 {SUPPORTED_WECHAT_VERSION}），未发送",
                                 "使用已验收的微信 4.2.0.53；版本闸不绕过")
        if health.get("loggedIn") is not True:
            return self._failure(cid, "WECHAT_NOT_LOGGED_IN", "微信未登录 ta 的小号，未发送", "请主人先在微信客户端登录 ta 的小号；小助手不代登录/扫码")
        account = health.get("account") if isinstance(health.get("account"), dict) else {}
        account_id = account.get("id").strip() if isinstance(account.get("id"), str) else ""
        if not account_id or not self.expected_account:
            return self._failure(cid, "WECHAT_ACCOUNT_GUARD_REJECTED", "认不出当前登录的小号或未配置期望账号，未发送",
                                 "启动小助手时传 --expected-account <绑定的小号 wxid>，并确认登录的是 ta 的小号")
        if account_id != self.expected_account:
            return self._failure(cid, "WECHAT_ACCOUNT_GUARD_REJECTED", "当前登录账号不是绑定的微信小号，未发送", "确认登录的是 ta 的小号；不拿别的账号凑合")
        if health.get("windowFound") is not True:
            return self._failure(cid, "WECHAT_WINDOW_NOT_FOUND", "找不到微信主窗口，未发送", "保持微信已登录且主窗口可用后重试")
        try:
            if kind == "text":
                # P74-S9 R29：只有纯文字、不带引用、且请求明确启用时才把草稿占位选项交给适配层。
                # 关闭/旧请求/引用/媒体一律不传该关键字 → 旧适配层与旧行为完全不变。
                draft = req.get("typingDraft") if not req.get("quoteMessageId") else None
                if isinstance(draft, dict) and draft.get("enabled") is True:
                    outcome = self.adapter.send_text(chat_id=req["chatId"], chat_type=req["chatType"], text=req["text"],
                                                    quote_message_id=req.get("quoteMessageId"), client_msg_id=cid,
                                                    typing_draft=draft)
                else:
                    outcome = self.adapter.send_text(chat_id=req["chatId"], chat_type=req["chatType"], text=req["text"],
                                                    quote_message_id=req.get("quoteMessageId"), client_msg_id=cid)
            else:
                outcome = self.adapter.send_media(kind=kind, chat_id=req["chatId"], chat_type=req["chatType"],
                                                 file_path=real_path or req["filePath"], duration_ms=req.get("durationMs"),
                                                 client_msg_id=cid)
        except HelperError as exc:
            code = exc.code if exc.code in _DEFINITE_SEND_CODES else "WECHAT_SEND_UNKNOWN"
            error = exc.error or "发送失败"
            hint = exc.hint or ""
            if code == "WECHAT_SEND_UNKNOWN" and not exc.error:
                error = "发送过程中出现异常，结果未知"
            return self._failure(cid, code, error, hint, retry_after_ms=exc.retry_after_ms)
        except Exception as exc:
            self._log("error", "adapter send raised kind=%s type=%s", kind, type(exc).__name__)
            return self._failure(cid, "WECHAT_SEND_UNKNOWN", "发送过程中出现异常，结果未知",
                                 "先只读查询最近消息确认是否已经发出；不要立即用同一 clientMsgId 重发")
        return self._finalize_send_outcome(cid, outcome)

    def _finalize_send_outcome(self, cid: str, outcome) -> dict:
        if not isinstance(outcome, dict):
            return self._failure(cid, "WECHAT_SEND_UNKNOWN", "发送通道返回了无法识别的结果，结果未知", "先只读查询最近消息确认是否已经发出，不要当作已发送")
        payload = {k: outcome.get(k) for k in ("ok", "messageId", "messageIds", "channel", "foregroundTouched", "code", "error", "hint", "retryAfterMs") if k in outcome}
        normalized = normalize_send_result(payload)
        if not normalized.get("ok"):
            if outcome.get("ok") is True:
                self._log("error", "send adapter claimed success without valid result code=%s", normalized.get("code"))
                return self._failure(cid, "WECHAT_SEND_UNKNOWN", "发送通道报告成功但没有给出可验证的消息 id 或合法通道，结果未知",
                                     "先只读查询最近消息确认是否已经发出，不要当作已发送")
            self._log("error", "send adapter returned invalid failure result code=%s", normalized.get("code"))
            return self._failure(cid, "WECHAT_HELPER_ERROR", "发送通道返回了不合法的失败结果", "查看小助手日志")
        result = normalized["result"]
        if result["ok"]:
            return {"ok": True, "clientMsgId": cid, "messageId": result["messageId"], "messageIds": result["messageIds"],
                    "channel": result["channel"], "foregroundTouched": result["foregroundTouched"], "deduplicated": False}
        out = {"ok": False, "clientMsgId": cid, "code": result["code"], "error": result["error"], "hint": result["hint"],
               "channel": result["channel"], "foregroundTouched": result["foregroundTouched"]}
        if "retryAfterMs" in result:
            out["retryAfterMs"] = result["retryAfterMs"]
        return out

    # ── 标记已读（S3：真实适配层返回 FEATURE_DISABLED）────────────────────────
    def mark_read(self, chat_id: str, body) -> dict:
        self._require_chat(chat_id)
        if body is None:
            body = {}
        if not isinstance(body, dict):
            raise invalid_request("请求体必须是 JSON 对象", '请求体为 {"upToMessageId": "..."} 或 {}')
        up_to = body.get("upToMessageId")
        if up_to is not None and (not isinstance(up_to, str) or not up_to.strip()):
            raise invalid_request("upToMessageId 必须是非空字符串", "不指定时省略该字段或传 null")
        self.adapter.mark_read(chat_id, up_to.strip() if isinstance(up_to, str) else None)
        return {"ok": True}

    # ── 朋友圈 ──────────────────────────────────────────────────────────────
    def list_moments(self, *, limit=None, before: str | None = None) -> dict:
        page_limit = _clamp_int(limit, DEFAULT_MOMENTS_LIMIT, 1, MAX_MOMENTS_LIMIT, "limit")
        before = before or None
        try:
            page = self.adapter.list_moments(page_limit, before)
        except HelperError:
            raise
        except Exception as exc:
            self._log("error", "list_moments failed type=%s", type(exc).__name__)
            raise helper_error("读取朋友圈失败", "S3 的朋友圈读取为尽力而为、待真机验证；查看小助手日志")
        if not isinstance(page, dict) or not isinstance(page.get("moments"), list):
            raise helper_error("读取朋友圈失败：适配层返回格式不合法", "查看小助手日志")
        nxt = page.get("nextCursor")
        if before is None:
            # 快照只反映「当前账号可见的最近一页」；翻旧页（before 非空）不覆盖最新快照。
            self._write_moments_snapshot(page["moments"])
        return {"ok": True, "moments": page["moments"], "nextCursor": nxt if isinstance(nxt, str) and nxt else None}

    def _write_moments_snapshot(self, moments: list) -> None:
        """原子写 <dataDir>/moments/latest.json（0600 尽力）；失败只记日志，不让只读请求变成失败。"""
        try:
            os.makedirs(self.moments_dir, exist_ok=True)
            payload = {"version": 1,
                       "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(self._now())) + "Z",
                       "count": len(moments), "moments": copy.deepcopy(moments)}
            tmp = f"{self.moments_snapshot_file}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
                fh.flush()
                try:
                    os.fsync(fh.fileno())
                except OSError:
                    pass
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, self.moments_snapshot_file)
        except Exception as exc:
            self._log("warning", "moments snapshot write failed type=%s", type(exc).__name__)

    def _prune_moment_idem(self, now: float) -> None:
        expired = [key for key, entry in self._moment_idem.items()
                   if entry["state"] == "done" and now - entry["at"] > self.idempotency_ttl_sec]
        for key in expired:
            self._moment_idem.pop(key, None)
        done_keys = [key for key, entry in self._moment_idem.items() if entry["state"] == "done"]
        while len(self._moment_idem) > 5000 and done_keys:
            self._moment_idem.pop(done_keys.pop(0), None)

    def _normalize_moment_outcome(self, action: str, cid: str, result, moment_id: str | None) -> dict:
        """不谎报：成功必须带动作对应的可验证字段与合法 channel/foregroundTouched；否则降级为失败/未知。"""
        if not isinstance(result, dict):
            return {"ok": False, "clientMsgId": cid, "code": "WECHAT_HELPER_ERROR",
                    "error": "朋友圈操作返回了无法识别的结果", "hint": "查看小助手日志；不要当作已完成",
                    "channel": "unknown", "foregroundTouched": False}
        if result.get("ok") is True:
            channel = result.get("channel", "uia")
            ft = result.get("foregroundTouched", False)
            ok_extra = True
            extra: dict = {}
            if action == "like":
                ok_extra = result.get("liked") is True and isinstance(result.get("momentId"), str) and bool(result["momentId"].strip())
                extra = {"momentId": result.get("momentId") if ok_extra else (moment_id or ""), "liked": ok_extra is True}
            elif action == "comment":
                cid_out = result.get("commentId")
                ok_extra = isinstance(cid_out, str) and bool(cid_out.strip()) and isinstance(result.get("momentId"), str) and bool(result["momentId"].strip())
                extra = {"momentId": result.get("momentId") if ok_extra else (moment_id or ""), "commentId": cid_out if ok_extra else ""}
            else:
                mid = result.get("momentId")
                ok_extra = isinstance(mid, str) and bool(mid.strip())
                extra = {"momentId": mid if ok_extra else ""}
            if not ok_extra or channel not in SEND_CHANNELS or channel == "unknown" or not isinstance(ft, bool):
                return {"ok": False, "clientMsgId": cid, "code": "WECHAT_SEND_UNKNOWN",
                        "error": "朋友圈操作通道报告成功但没有给出可验证的结果，结果未知",
                        "hint": "先用 GET /v1/moments 只读确认；不要自动重试", "channel": "unknown",
                        "foregroundTouched": False}
            return {"ok": True, "clientMsgId": cid, **extra, "channel": channel,
                    "foregroundTouched": ft, "deduplicated": False}
        code = result.get("code")
        if not isinstance(code, str) or len(code) < 3 or len(code) > 64 or not all(ch.isupper() or ch.isdigit() or ch == "_" for ch in code):
            return {"ok": False, "clientMsgId": cid, "code": "WECHAT_HELPER_ERROR",
                    "error": "朋友圈操作返回了不合法的失败结果", "hint": "查看小助手日志",
                    "channel": "unknown", "foregroundTouched": False}
        channel = result.get("channel") if result.get("channel") in SEND_CHANNELS else "unknown"
        out = {"ok": False, "clientMsgId": cid, "code": code,
               "error": result.get("error") if isinstance(result.get("error"), str) else "",
               "hint": result.get("hint") if isinstance(result.get("hint"), str) else "",
               "channel": channel, "foregroundTouched": result.get("foregroundTouched") is True}
        if isinstance(result.get("retryAfterMs"), (int, float)) and not isinstance(result.get("retryAfterMs"), bool) and result["retryAfterMs"] >= 0:
            out["retryAfterMs"] = int(result["retryAfterMs"])
        return out

    def moment_action(self, action: str, body) -> dict:
        if action not in ("like", "comment", "publish"):
            raise not_found("朋友圈动作不存在", "支持 like / comment / publish")
        if not isinstance(body, dict):
            raise invalid_request("请求体必须是 JSON 对象", "见 docs/WECHAT-PROTOCOL.md §6")
        cid = body.get("clientMsgId")
        if not is_valid_client_msg_id(cid):
            raise invalid_request("clientMsgId 缺失或格式不符", "8–80 位，以字母或数字开头，只含字母数字与 . _ : -")
        if action in ("like", "comment"):
            moment_id = body.get("momentId")
            if not isinstance(moment_id, str) or not moment_id.strip():
                raise invalid_request("momentId 缺失", "给出要互动的朋友圈动态 id")
            moment_id = moment_id.strip()
        if action == "comment":
            text = body.get("text")
            if not isinstance(text, str) or not text.strip():
                raise invalid_request("评论 text 必须是非空字符串", "空评论不要发送")
            if len(text) > 4000:
                raise invalid_request("评论 text 过长", "缩短到 4000 字以内")
        if action == "publish":
            text = body.get("text")
            media_paths = body.get("mediaPaths")
            if not isinstance(text, str) and media_paths is None:
                raise invalid_request("发布需要 text 或 mediaPaths", "至少给出文字或媒体列表")
            if media_paths is not None and (not isinstance(media_paths, list) or not all(isinstance(p, str) for p in media_paths)):
                raise invalid_request("mediaPaths 必须是字符串数组", "S3 未开放发布；字段形状见协议 §6")
        reply_to = body.get("replyToCommentId")
        if action == "comment" and reply_to is not None and (not isinstance(reply_to, str) or not reply_to.strip()):
            raise invalid_request("replyToCommentId 必须是非空字符串", "不回复具体评论时省略")
        # 发布带图：只允许受管 media 目录里的文件（与发送同一口径）；不接受任意本机路径。
        resolved_media_paths = None
        if action == "publish" and media_paths:
            resolved_media_paths = [self._assert_managed_path(p) for p in media_paths]
        material = {"action": action, "momentId": moment_id if action in ("like", "comment") else None,
                    "text": body.get("text") if action in ("comment", "publish") else None,
                    "replyToCommentId": reply_to.strip() if isinstance(reply_to, str) else None,
                    "mediaPaths": resolved_media_paths}
        fingerprint = hashlib.sha256(json.dumps(material, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
        now = self._now()
        with self._lock:
            self._prune_moment_idem(now)
            entry = self._moment_idem.get(cid)
            if entry is not None:
                if entry["fingerprint"] != fingerprint:
                    raise HelperError("WECHAT_INVALID_REQUEST", "clientMsgId 已被用于另一条不同的朋友圈请求", "不同动作使用新的 clientMsgId；同一请求重试才复用", http_status=409)
                if entry["state"] == "pending":
                    raise HelperError("WECHAT_SEND_IN_PROGRESS", "同一 clientMsgId 的朋友圈操作正在执行中", "稍后用同一个 clientMsgId 重试以取回结果；不要换新 id 重发", http_status=409)
                replay = copy.deepcopy(entry["result"])
                replay["deduplicated"] = True
                return replay
            self._moment_idem[cid] = {"state": "pending", "fingerprint": fingerprint, "result": None, "at": now}
        try:
            with self._moment_lock:
                if action == "like":
                    result = self.adapter.moment_like(moment_id, cid)
                elif action == "comment":
                    result = self.adapter.moment_comment(moment_id, body["text"], cid,
                                                         reply_to.strip() if isinstance(reply_to, str) else None)
                else:
                    result = self.adapter.moment_publish(body.get("text") or "", media_paths, cid)
        except HelperError:
            with self._lock:
                self._moment_idem.pop(cid, None)
            raise
        except Exception as exc:
            with self._lock:
                self._moment_idem.pop(cid, None)
            self._log("error", "moment action failed action=%s type=%s", action, type(exc).__name__)
            raise helper_error("朋友圈操作失败", "查看小助手日志；不要自动重试")
        outcome = self._normalize_moment_outcome(action, cid, result, moment_id if action in ("like", "comment") else None)
        with self._lock:
            self._moment_idem[cid] = {"state": "done", "fingerprint": fingerprint, "result": copy.deepcopy(outcome), "at": self._now()}
        self._log("info", "moment action=%s ok=%s code=%s keyHash=%s", action, outcome.get("ok"), outcome.get("code", ""),
                  hashlib.sha256(cid.encode()).hexdigest()[:8])
        return copy.deepcopy(outcome)
