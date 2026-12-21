"""可脚本化的假微信适配层：不连真微信、不碰界面、只用于单测与 `--adapter fake` 演示。

- 事件序列 / 历史 / 成员 / 朋友圈 / 媒体都由构造参数注入（测试用临时目录）；
- 发送行为用 send_script 逐次消费：ok:true/false、channel、foregroundTouched、messageIds、
  延迟 sleep、raise、omitIds（成功却不给 id，用来验证服务层不会谎报成功）；
- 预置夹具（--adapter fake --with-fixtures）由 helper/demo_fixtures.py 构建，这里不读磁盘。
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import struct
import threading
import time
import zlib

from . import SUPPORTED_WECHAT_VERSION
from .adapter import WeChatAdapter
from .errors import HelperError, feature_disabled, helper_error, not_found

_DEFAULT_ACCOUNT = {"id": "wxid_bot_fixture", "name": "小助手（夹具）"}
_CURSOR_PREFIX = "fc1."


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def encode_cursor(index: int) -> str:
    payload = json.dumps({"v": 1, "i": int(index)}, separators=(",", ":")).encode("utf-8")
    return _CURSOR_PREFIX + _b64url_encode(payload)


def decode_cursor(cursor: object, max_index: int) -> int:
    if not isinstance(cursor, str) or not cursor.startswith(_CURSOR_PREFIX):
        raise not_found("游标无效或已失效", "重新不带 since 拉取最近一页，再使用返回的 nextCursor；桥接按 msgId 去重")
    try:
        obj = json.loads(_b64url_decode(cursor[len(_CURSOR_PREFIX):]).decode("utf-8"))
    except Exception:
        raise not_found("游标无效或已失效", "重新不带 since 拉取最近一页，再使用返回的 nextCursor；桥接按 msgId 去重")
    idx = obj.get("i") if isinstance(obj, dict) else None
    if obj.get("v") != 1 or isinstance(idx, bool) or not isinstance(idx, int) or idx < 0 or idx > max_index:
        raise not_found("游标无效或已失效", "重新不带 since 拉取最近一页，再使用返回的 nextCursor；桥接按 msgId 去重")
    return idx


def _tiny_png() -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    raw = b"\x00\xff\x00\x00"
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


_DEFAULT_ERRORS = {
    "WECHAT_SEND_UNKNOWN": ("点击发送后没有读到服务端消息 id，结果未知", "先查最近消息确认是否已发出；不要用同一 clientMsgId 立即重发"),
    "WECHAT_FOREGROUND_DENIED": ("需要短暂前台通道，但被设置拒绝", "保持后台优先；由主人决定是否允许短暂前台兜底"),
    "WECHAT_VERSION_UNSUPPORTED": ("微信版本不在已验收范围（只支持 4.2.0.53）", "在已验收的微信 4.2.0.53 上运行；不要绕过版本闸"),
    "WECHAT_ACCOUNT_GUARD_REJECTED": ("当前登录账号不是绑定的微信小号", "确认登录的是 ta 的小号，并在启动参数里给出期望账号"),
    "WECHAT_WINDOW_NOT_FOUND": ("找不到微信主窗口", "保持微信已登录且窗口可用后重试"),
    "WECHAT_FEATURE_DISABLED": ("该发送类型在真实通道尚未开放", "本阶段只支持已验证的发送类型"),
    "WECHAT_RATE_LIMITED": ("发送过于频繁", "按 retryAfterMs 等待后重试"),
    "WECHAT_HELPER_ERROR": ("发送失败（确定未发出）", "稍后重试并查看小助手日志"),
}


def _strip_internal(record: dict) -> dict:
    return {k: copy.deepcopy(v) for k, v in record.items() if not str(k).startswith("_")}


class FakeAdapter(WeChatAdapter):
    name = "fake"
    simulated = True

    def __init__(self, *, wechat_version: str = SUPPORTED_WECHAT_VERSION, logged_in: bool = True,
                 window_found: bool = True, account: dict | None = _DEFAULT_ACCOUNT,
                 chats: list[dict] | None = None, messages: dict[str, list[dict]] | None = None,
                 members: dict[str, list[dict]] | None = None, moments: list[dict] | None = None,
                 send_script: list[dict] | None = None, default_send: dict | None = None,
                 disabled_kinds: tuple[str, ...] = (), mark_read_supported: bool = False,
                 moments_enabled: bool = True, health_override: dict | None = None,
                 moment_actions_supported: bool = False, moment_script: list[dict] | None = None,
                 default_moment_action: dict | None = None):
        self._wechat_version = wechat_version
        self._logged_in = bool(logged_in)
        self._window_found = bool(window_found)
        self._account = copy.deepcopy(account) if account else None
        self._health_override = copy.deepcopy(health_override) if health_override else None
        self._self_id = (self._account or {}).get("id") if self._logged_in else None
        self._chats: dict[str, dict] = {}
        for chat in chats or []:
            self._chats[chat["chatId"]] = {"chatId": chat["chatId"], "chatType": chat["chatType"],
                                           "name": chat.get("name", ""), "unreadCount": int(chat.get("unreadCount", 0))}
        self._raw: dict[str, list[tuple[bool, dict]]] = {cid: [] for cid in self._chats}
        self._lock = threading.RLock()
        self._members = copy.deepcopy(members) if members is not None else {}
        self._has_members_config = members is not None
        self._moments = copy.deepcopy(moments) if moments is not None else []
        self._moments_enabled = bool(moments_enabled)
        self.send_script: list[dict] = [copy.deepcopy(x) for x in (send_script or [])]
        self.default_send = copy.deepcopy(default_send) if default_send else {"ok": True, "channel": "bg-window", "foregroundTouched": False}
        self.disabled_kinds = tuple(disabled_kinds)
        self.mark_read_supported = bool(mark_read_supported)
        self.read_markers: list[tuple[str, str | None]] = []
        self.sent_log: list[dict] = []
        # P73-S6：朋友圈互动默认仍明确 FEATURE_DISABLED（S3 既有口径）；显式打开后按脚本逐次消费。
        self.moment_actions_supported = bool(moment_actions_supported)
        self.moment_script: list[dict] = [copy.deepcopy(x) for x in (moment_script or [])]
        self.default_moment_action = copy.deepcopy(default_moment_action) if default_moment_action else {
            "ok": True, "channel": "uia", "foregroundTouched": False}
        self.moment_log: list[dict] = []
        self._moment_counter = 0
        self.media_bytes: dict[tuple[str, str], bytes] = {}
        self.media_fail: set[tuple[str, str]] = set()
        self._out_counter = 0
        self._base_ts = 1800000005000
        for chat_id, records in (messages or {}).items():
            if chat_id not in self._chats:
                first = next((r for r in records if isinstance(r, dict)), {}) or {}
                self._chats[chat_id] = {"chatId": chat_id, "chatType": first.get("chatType", "group" if chat_id.endswith("@chatroom") else "private"),
                                        "name": first.get("senderName", "") if chat_id.endswith("@chatroom") else first.get("senderName", ""), "unreadCount": 0}
                self._raw[chat_id] = []
            for rec in records:
                if not isinstance(rec, dict):
                    self._append_raw(chat_id, False, rec)
                elif rec.get("_fromSelf"):
                    self._append_raw(chat_id, True, _strip_internal(rec))
                else:
                    self._append_raw(chat_id, False, _strip_internal(rec))

    # ── 测试辅助 ────────────────────────────────────────────────────────────
    def _append_raw(self, chat_id: str, is_self: bool, payload) -> None:
        self._raw.setdefault(chat_id, []).append((is_self, payload))

    def patch_state(self, **kw) -> None:
        with self._lock:
            if "wechat_version" in kw:
                self._wechat_version = kw["wechat_version"]
            if "logged_in" in kw:
                self._logged_in = bool(kw["logged_in"])
                self._self_id = (self._account or {}).get("id") if self._logged_in else None
            if "window_found" in kw:
                self._window_found = bool(kw["window_found"])
            if "account" in kw:
                self._account = copy.deepcopy(kw["account"])
                self._self_id = (self._account or {}).get("id") if self._logged_in else None
            if "health_override" in kw:
                self._health_override = copy.deepcopy(kw["health_override"])

    def inject_message(self, chat_id: str, record: dict, *, from_self: bool = False) -> None:
        """模拟微信重启后新增消息/自己发出的消息（入站轮询必须排除 from_self）。"""
        with self._lock:
            if chat_id not in self._chats:
                self._chats[chat_id] = {"chatId": chat_id, "chatType": "group" if chat_id.endswith("@chatroom") else "private", "name": "", "unreadCount": 0}
            self._append_raw(chat_id, from_self, _strip_internal(record))

    def raw_count(self, chat_id: str) -> int:
        return len(self._raw.get(chat_id, []))

    # ── 状态 ────────────────────────────────────────────────────────────────
    def health(self) -> dict:
        with self._lock:
            if self._health_override is not None:
                out = copy.deepcopy(self._health_override)
                out.setdefault("wechatVersion", self._wechat_version)
                return out
            return {"wechatVersion": self._wechat_version, "loggedIn": self._logged_in,
                    "windowFound": self._window_found,
                    "account": copy.deepcopy(self._account) if self._logged_in else None}

    # ── 读 ──────────────────────────────────────────────────────────────────
    def list_chats(self) -> list[dict]:
        with self._lock:
            out = []
            for chat in self._chats.values():
                raw = self._raw.get(chat["chatId"], [])
                last_ts, last_id = 0, ""
                for is_self, payload in reversed(raw):
                    if isinstance(payload, dict):
                        ts = payload.get("timestamp")
                        if isinstance(ts, (int, float)) and not isinstance(ts, bool):
                            last_ts, last_id = int(ts), str(payload.get("msgId") or "")
                            break
                out.append({"chatId": chat["chatId"], "chatType": chat["chatType"], "name": chat.get("name", ""),
                            "lastMessageAt": last_ts, "unreadCount": chat.get("unreadCount", 0), "lastMessageId": last_id})
            out.sort(key=lambda c: (-c["lastMessageAt"], c["chatId"]))
            return out

    def chat_info(self, chat_id: str) -> dict | None:
        chat = self._chats.get(chat_id)
        if not chat:
            return None
        return {"chatId": chat["chatId"], "chatType": chat["chatType"], "name": chat.get("name", "")}

    def get_messages_page(self, chat_id: str, *, since: str | None, before: str | None, limit: int) -> dict:
        with self._lock:
            raw = self._raw.get(chat_id)
            if raw is None:
                raise not_found("会话不存在", "先调用 GET /v1/chats 获取有效 chatId")
            inbound = [(i, p) for i, (is_self, p) in enumerate(raw) if not is_self]
            if since is not None:
                idx = decode_cursor(since, len(raw))
                cand = [(i, p) for i, p in inbound if i >= idx]
                taken = cand[:limit]
                next_idx = taken[-1][0] + 1 if taken else idx
                has_more = any(i >= next_idx for i, _ in inbound)
                return {"messages": [copy.deepcopy(p) for _, p in taken], "nextCursor": encode_cursor(next_idx), "hasMore": has_more}
            if before is not None:
                target = next((i for i, (is_self, p) in enumerate(raw) if isinstance(p, dict) and p.get("msgId") == before), None)
                if target is None:
                    raise not_found("before 指定的消息不存在", "用上一页 messages[0].msgId 作为 before；消息不存在时改从最新一页重新取")
                cand = [(i, p) for i, p in inbound if i < target]
                has_more = len(cand) > limit
                taken = cand[-limit:]
                return {"messages": [copy.deepcopy(p) for _, p in taken], "nextCursor": None, "hasMore": has_more}
            has_more = len(inbound) > limit
            taken = inbound[-limit:]
            return {"messages": [copy.deepcopy(p) for _, p in taken], "nextCursor": encode_cursor(len(raw)), "hasMore": has_more}

    def list_members(self, chat_id: str) -> list[dict]:
        chat = self._chats.get(chat_id)
        if not chat:
            raise not_found("会话不存在", "先调用 GET /v1/chats 获取有效 chatId")
        if chat["chatType"] != "group":
            raise not_found("私聊会话没有群成员列表", "只有群聊（chatType=group）支持成员查询")
        members = self._members.get(chat_id, [])
        out = []
        for m in members:
            out.append({"userId": m.get("userId", ""), "name": m.get("name", ""),
                        "alias": m.get("alias", ""), "isAdmin": bool(m.get("isAdmin", False))})
        return out

    def fetch_media(self, msg_id: str, media_id: str, dest_dir: str) -> dict:
        with self._lock:
            found = None
            for records in self._raw.values():
                for is_self, payload in records:
                    if isinstance(payload, dict) and payload.get("msgId") == msg_id:
                        for item in payload.get("media") or []:
                            if isinstance(item, dict) and item.get("mediaId") == media_id:
                                found = copy.deepcopy(item)
                                break
                    if found:
                        break
                if found:
                    break
            if not found:
                raise not_found("媒体不存在或不属于该消息", "重新拉取该会话消息确认 mediaId；媒体可能已过期")
            key = (msg_id, media_id)
            if key in self.media_fail:
                raise helper_error("媒体下载失败（适配层模拟）", "稍后重试；持续失败查看小助手日志")
            if key in self.media_bytes:
                data = self.media_bytes[key]
            elif found["type"] == "voice":
                data = b"#!SILK_V3" + b"fake-voice-" + hashlib.sha256(("%s|%s" % key).encode()).digest()[:16]
            else:
                data = _tiny_png()
            ext = "silk" if found["type"] == "voice" else "png"
            mime = "audio/silk" if found["type"] == "voice" else "image/png"
            name = hashlib.sha256(json.dumps([msg_id, media_id], ensure_ascii=False).encode("utf-8")).hexdigest()[:24] + "." + ext
            os.makedirs(dest_dir, exist_ok=True)
            path = os.path.join(os.path.abspath(dest_dir), name)
            with open(path, "wb") as fh:
                fh.write(data)
            is_image = found["type"] != "voice"
            return {"mediaId": found["mediaId"], "type": found["type"], "mime": mime, "sizeBytes": len(data),
                    "durationMs": int(found.get("durationMs") or 0) if not is_image else 0,
                    "width": 1 if is_image else 0, "height": 1 if is_image else 0, "path": os.path.abspath(path)}

    # ── 写 ──────────────────────────────────────────────────────────────────
    def _next_behavior(self, kind: str, chat_id: str, chat_type: str, client_msg_id: str, **extra) -> dict:
        with self._lock:
            behavior = self.send_script.pop(0) if self.send_script else copy.deepcopy(self.default_send)
            self.sent_log.append({"kind": kind, "chatId": chat_id, "chatType": chat_type, "clientMsgId": client_msg_id, **extra})
        return behavior

    def _perform_send(self, kind: str, *, chat_id: str, chat_type: str, client_msg_id: str, text: str | None = None,
                      file_path: str | None = None, duration_ms: int | None = None, quote_message_id: str | None = None,
                      typing_draft: dict | None = None) -> dict:
        if kind in self.disabled_kinds:
            with self._lock:
                self.sent_log.append({"kind": kind, "chatId": chat_id, "chatType": chat_type, "clientMsgId": client_msg_id, "disabled": True})
            code = "WECHAT_FEATURE_DISABLED"
            err, hint = _DEFAULT_ERRORS[code]
            return {"ok": False, "code": code, "error": err, "hint": hint, "channel": "unknown", "foregroundTouched": False}
        extra = {}
        # P74-S9 R29：假适配层只记录选项（不真的敲键鼠）；未启用时不写入，旧 sent_log 形状不变。
        if isinstance(typing_draft, dict):
            extra["typingDraft"] = copy.deepcopy(typing_draft)
        behavior = self._next_behavior(kind, chat_id, chat_type, client_msg_id, hasText=text is not None, hasQuote=bool(quote_message_id),
                                       filePathBase=os.path.basename(file_path) if file_path else None, durationMs=duration_ms, **extra)
        if behavior.get("raise"):
            if behavior["raise"] == "RuntimeError":
                raise RuntimeError("fake adapter raised during send")
            raise HelperError(behavior["raise"], behavior.get("error", "适配层抛出异常"), behavior.get("hint", "见小助手日志"), http_status=500)
        delay = behavior.get("sleep")
        if delay:
            time.sleep(float(delay))
        if behavior.get("ok") is not True:
            code = behavior.get("code") or "WECHAT_HELPER_ERROR"
            err, hint = _DEFAULT_ERRORS.get(code, ("发送失败", "稍后重试并查看小助手日志"))
            out = {"ok": False, "code": code, "error": behavior.get("error", err), "hint": behavior.get("hint", hint),
                   "channel": behavior.get("channel", "unknown"), "foregroundTouched": bool(behavior.get("foregroundTouched", False))}
            if behavior.get("retryAfterMs") is not None:
                out["retryAfterMs"] = behavior["retryAfterMs"]
            return out
        ids = behavior.get("messageIds")
        if ids is None and behavior.get("messageId"):
            ids = [behavior["messageId"]]
        if ids is None and not behavior.get("omitIds"):
            with self._lock:
                self._out_counter += 1
                ids = [f"wxmsg-out-fake-{self._out_counter:04d}"]
        if ids:
            with self._lock:
                ts = self._base_ts + self._out_counter * 1000
                self._base_ts = max(self._base_ts, ts)
                payload = {"msgId": ids[0], "chatId": chat_id, "chatType": chat_type, "senderId": self._self_id or "wxid_bot_fixture",
                           "senderName": (self._account or {}).get("name", ""), "text": text or "", "timestamp": ts,
                           "mentionedMe": False, "quote": None, "media": []}
                self._append_raw(chat_id, True, payload)
        # 原样透传 channel/foregroundTouched（不做 bool 强转）：脚本给了脏类型时由服务层
        # 的 normalize_send_result 拦下并转成 SEND_UNKNOWN，测试才能验证「不谎报成功」。
        out = {"ok": True, "messageIds": list(ids or []), "channel": behavior.get("channel", "uia"),
               "foregroundTouched": behavior["foregroundTouched"] if "foregroundTouched" in behavior else True}
        return out

    def send_text(self, *, chat_id: str, chat_type: str, text: str, quote_message_id: str | None,
                  client_msg_id: str, typing_draft: dict | None = None) -> dict:
        return self._perform_send("text", chat_id=chat_id, chat_type=chat_type, client_msg_id=client_msg_id,
                                  text=text, quote_message_id=quote_message_id, typing_draft=typing_draft)

    def send_media(self, *, kind: str, chat_id: str, chat_type: str, file_path: str,
                   duration_ms: int | None, client_msg_id: str) -> dict:
        return self._perform_send(kind, chat_id=chat_id, chat_type=chat_type, client_msg_id=client_msg_id,
                                  file_path=file_path, duration_ms=duration_ms)

    def mark_read(self, chat_id: str, up_to_message_id: str | None) -> None:
        if not self._chats.get(chat_id):
            raise not_found("会话不存在", "先调用 GET /v1/chats 获取有效 chatId")
        if not self.mark_read_supported:
            raise feature_disabled("标记已读在当前适配层未启用", "S3 不假报成功；真机已读回写待验证")
        self.read_markers.append((chat_id, up_to_message_id))

    # ── 朋友圈（读取可用；互动按 S3 范围明确返回 FEATURE_DISABLED）───────────
    def list_moments(self, limit: int, before: str | None) -> dict:
        if not self._moments_enabled:
            raise feature_disabled("朋友圈读取在当前适配层未启用", "S3 真实适配层为尽力而为、待真机验证；S6 完善")
        offset = 0
        if before is not None:
            if not isinstance(before, str) or not before.isdigit():
                raise not_found("before 游标无效", "使用上一页返回的 nextCursor")
            offset = int(before)
            if offset > len(self._moments):
                raise not_found("before 游标无效", "使用上一页返回的 nextCursor")
        page = copy.deepcopy(self._moments[offset:offset + limit])
        nxt = str(offset + limit) if offset + limit < len(self._moments) else None
        return {"moments": page, "nextCursor": nxt}

    # ── 朋友圈互动（P73-S6：默认 FEATURE_DISABLED，显式支持后脚本化）────────────
    def inject_moment(self, moment: dict) -> None:
        with self._lock:
            self._moments.insert(0, copy.deepcopy(moment))

    def _perform_moment(self, action: str, *, moment_id: str | None = None, text: str | None = None,
                        reply_to_comment_id: str | None = None, media_paths: list[str] | None = None,
                        client_msg_id: str) -> dict:
        if not self.moment_actions_supported:
            raise feature_disabled("朋友圈互动在当前适配层未启用", "S3/S6 fake 默认不开放；真机互动仍为待验证（见 s6/REPORT.md）")
        with self._lock:
            behavior = copy.deepcopy(self.moment_script.pop(0)) if self.moment_script else copy.deepcopy(self.default_moment_action)
            self.moment_log.append({"action": action, "momentId": moment_id, "clientMsgId": client_msg_id,
                                    "hasText": text is not None, "replyToCommentId": reply_to_comment_id,
                                    "mediaCount": len(media_paths or [])})
        if behavior.get("raise"):
            if behavior["raise"] == "RuntimeError":
                raise RuntimeError("fake adapter raised during moment action")
            raise HelperError(behavior["raise"], behavior.get("error", "适配层抛出异常"),
                              behavior.get("hint", "见小助手日志"), http_status=500)
        if behavior.get("ok") is not True:
            code = behavior.get("code") or "WECHAT_HELPER_ERROR"
            err, hint = _DEFAULT_ERRORS.get(code, ("朋友圈操作失败", "查看小助手日志；失败不自动重试"))
            out = {"ok": False, "clientMsgId": client_msg_id, "code": code,
                   "error": behavior.get("error", err), "hint": behavior.get("hint", hint),
                   "channel": behavior.get("channel", "unknown"),
                   "foregroundTouched": behavior.get("foregroundTouched") is True}
            if behavior.get("retryAfterMs") is not None:
                out["retryAfterMs"] = behavior["retryAfterMs"]
            return out
        with self._lock:
            self._moment_counter += 1
            n = self._moment_counter
        out = {"ok": True, "clientMsgId": client_msg_id, "channel": behavior.get("channel", "uia"),
               "foregroundTouched": behavior["foregroundTouched"] if "foregroundTouched" in behavior else False}
        if action == "like":
            # 脚本可以覆盖 liked / momentId（测试「通道声称成功但缺可验证字段」时服务层必须不谎报）。
            out.update({"momentId": behavior["momentId"] if "momentId" in behavior else moment_id,
                        "liked": behavior["liked"] if "liked" in behavior else True})
        elif action == "comment":
            out.update({"momentId": behavior["momentId"] if "momentId" in behavior else moment_id,
                        "commentId": behavior["commentId"] if "commentId" in behavior else f"fake-comment-{n:04d}"})
        else:
            out.update({"momentId": behavior["momentId"] if "momentId" in behavior else f"fake-moment-{n:04d}"})
        return out

    def moment_like(self, moment_id: str, client_msg_id: str) -> dict:
        return self._perform_moment("like", moment_id=moment_id, client_msg_id=client_msg_id)

    def moment_comment(self, moment_id: str, text: str, client_msg_id: str, reply_to_comment_id: str | None) -> dict:
        return self._perform_moment("comment", moment_id=moment_id, text=text,
                                    reply_to_comment_id=reply_to_comment_id, client_msg_id=client_msg_id)

    def moment_publish(self, text: str, media_paths: list[str] | None, client_msg_id: str) -> dict:
        return self._perform_moment("publish", text=text, media_paths=media_paths, client_msg_id=client_msg_id)
