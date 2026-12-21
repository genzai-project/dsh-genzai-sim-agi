"""JSON 契约的 Python 镜像（唯一上游口径：src/wechat/protocol.js）。

S3 的 Python 侧必须和 S1 的 Node 归一函数逐条一致：小助手产出的每条消息都
必须能通过 Node 的 normalizeInboundMessage，产出的发送结果/健康必须能通过
normalizeSendResult/normalizeHelperHealth。本模块只做纯计算（无 IO、无网络），
tests/test_contract_fixtures.py 直接读取 scripts/fixtures/wechat 的共用夹具
与内联坏输入，把两边钉在同一口径上。改协议时两边一起改。
"""

from __future__ import annotations

import math
import re
from typing import Any

from . import PROTOCOL_VERSION, SUPPORTED_WECHAT_VERSION

CHAT_TYPES = ("private", "group")
SEND_KINDS = ("text", "image", "sticker", "voice")
SEND_CHANNELS = ("bg-window", "uia", "clipboard", "ocr", "unknown")
MEDIA_TYPES = ("image", "sticker", "voice")
WECHAT_MAX_TEXT_CHARS = 4000
# P74-S9 R29：微信草稿占位（"正在输入"实验，默认关）。holdMs 是 helper 把真实待发正文
# 放进输入框后保持的毫秒数：下限防止一闪而过，上限 15s 防止草稿久留在输入框里被误发。
TYPING_DRAFT_MIN_HOLD_MS = 200
TYPING_DRAFT_MAX_HOLD_MS = 15000
CLIENT_MSG_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{7,79}$")
_CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]{2,63}$")
_MISSING = object()


def is_valid_client_msg_id(value: Any) -> bool:
    return isinstance(value, str) and CLIENT_MSG_ID_RE.match(value) is not None


def _is_number(value: Any) -> bool:
    # JS 的 typeof value === 'number'：Python 里 bool 是 int 的子类，必须排除。
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value))


def _is_plain_object(value: Any) -> bool:
    return isinstance(value, dict)


def _non_empty_string(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()


def _optional_string(value: Any, fallback: str = "") -> str:
    return value if isinstance(value, str) else fallback


def _loose_bool(value: Any) -> bool:
    if value is True or (isinstance(value, (int, float)) and not isinstance(value, bool) and value == 1):
        return True
    if isinstance(value, str):
        return value.strip().lower() in ("true", "1")
    return False


def _normalize_timestamp(value: Any) -> int | None:
    n: float | None = None
    if _is_number(value):
        n = value
    elif isinstance(value, str) and re.fullmatch(r"\d+", value.strip()):
        n = int(value.strip())
    if n is None or not math.isfinite(n) or not float(n).is_integer() or n < 0 or n > 8.64e15:
        return None
    return int(n)


def _normalize_nullable_count(value: Any) -> int | None:
    if value is None:
        return 0
    if not _is_number(value) or value < 0:
        return None
    return math.floor(value)


def make_wechat_error(code: str, error: str = "", hint: str = "") -> dict:
    return {"ok": False, "code": str(code or "WECHAT_HELPER_ERROR"),
            "error": str(error if error is not None else ""),
            "hint": str(hint if hint is not None else "")}


def normalize_inbound_message(raw: Any) -> dict:
    """镜像 Node normalizeInboundMessage：成功 {ok:true, message}；失败 {ok:false,code,error,hint}。"""
    if not _is_plain_object(raw):
        return make_wechat_error("WECHAT_INVALID_MESSAGE", "入站消息必须是 JSON 对象", "检查小助手响应外层；单条消息应为对象")
    msg_id = _non_empty_string(raw.get("msgId"))
    if not msg_id:
        return make_wechat_error("WECHAT_INVALID_MESSAGE", "msgId 缺失或为空", "msgId 必须是稳定、非空的字符串，同一条消息重取时不变")
    chat_id = _non_empty_string(raw.get("chatId"))
    if not chat_id:
        return make_wechat_error("WECHAT_INVALID_MESSAGE", "chatId 缺失或为空", "chatId 必须是非空字符串（私聊为对方 id，群聊为群 id）")
    if raw.get("chatType") not in CHAT_TYPES:
        return make_wechat_error("WECHAT_INVALID_MESSAGE", f"chatType 非法：{raw.get('chatType')!r}", 'chatType 只允许 "private" 或 "group"')
    sender_id = _non_empty_string(raw.get("senderId"))
    if not sender_id:
        return make_wechat_error("WECHAT_INVALID_MESSAGE", "senderId 缺失或为空", "senderId 必须是非空字符串（发送者的微信 id）")
    if not isinstance(raw.get("senderName"), str):
        return make_wechat_error("WECHAT_INVALID_MESSAGE", "senderName 必须是字符串（可为空串）", "没有昵称时传空字符串，不要传 null 或省略")
    if raw.get("text") is not None and not isinstance(raw.get("text"), str):
        return make_wechat_error("WECHAT_INVALID_MESSAGE", "text 必须是字符串", '语音/图片消息没有文字时传空字符串 ""')
    timestamp = _normalize_timestamp(raw.get("timestamp"))
    if timestamp is None:
        return make_wechat_error("WECHAT_INVALID_MESSAGE", "timestamp 必须是 Unix 毫秒整数（>= 0）", "不要传 ISO 字符串、浮点数或负数；秒级时间请由小助手换算成毫秒")

    quote = None
    raw_quote = raw.get("quote")
    if raw_quote is not None:
        if not _is_plain_object(raw_quote):
            return make_wechat_error("WECHAT_INVALID_MESSAGE", "quote 必须是对象或 null", "没有引用时传 null 或省略")
        q_msg_id = _non_empty_string(raw_quote.get("msgId"))
        if not q_msg_id:
            return make_wechat_error("WECHAT_INVALID_MESSAGE", "quote.msgId 缺失或为空", "引用信息必须带被引用消息的 msgId")
        for field in ("senderId", "senderName", "text"):
            value = raw_quote.get(field)
            if value is not None and not isinstance(value, str):
                return make_wechat_error("WECHAT_INVALID_MESSAGE", f"quote.{field} 必须是字符串", "引用里的可选文本字段缺省传空串或省略，不要传数字/对象")
        quote = {
            "msgId": q_msg_id,
            "senderId": _optional_string(raw_quote.get("senderId"), "").strip(),
            "senderName": _optional_string(raw_quote.get("senderName"), ""),
            "text": _optional_string(raw_quote.get("text"), ""),
            "quotedMe": _loose_bool(raw_quote.get("quotedMe")),
        }

    media: list[dict] = []
    raw_media = raw.get("media")
    if raw_media is not None:
        if not isinstance(raw_media, list):
            return make_wechat_error("WECHAT_INVALID_MESSAGE", "media 必须是数组", "没有媒体时传 [] 或省略")
        for item in raw_media:
            if not _is_plain_object(item):
                return make_wechat_error("WECHAT_INVALID_MESSAGE", "media 的每一项必须是对象", "见 docs/WECHAT-PROTOCOL.md 的媒体结构")
            media_id = _non_empty_string(item.get("mediaId"))
            if not media_id:
                return make_wechat_error("WECHAT_INVALID_MESSAGE", "media.mediaId 缺失或为空", "每种媒体都要有可供 /v1/messages/:id/media 取回的 mediaId")
            if item.get("type") not in MEDIA_TYPES:
                return make_wechat_error("WECHAT_INVALID_MESSAGE", f"media.type 非法：{item.get('type')!r}", "media.type 只允许 image / sticker / voice（本代不做文件/视频）")
            if item.get("mime") is not None and not isinstance(item.get("mime"), str):
                return make_wechat_error("WECHAT_INVALID_MESSAGE", "media.mime 必须是字符串", "未知 mime 时省略或传空串")
            size_bytes = _normalize_nullable_count(item.get("sizeBytes"))
            duration_ms = _normalize_nullable_count(item.get("durationMs"))
            width = _normalize_nullable_count(item.get("width"))
            height = _normalize_nullable_count(item.get("height"))
            if size_bytes is None or duration_ms is None or width is None or height is None:
                return make_wechat_error("WECHAT_INVALID_MESSAGE", "media 的 sizeBytes/durationMs/width/height 必须是非负数字", "未知时省略或传 0")
            media.append({"mediaId": media_id, "type": item["type"], "mime": _optional_string(item.get("mime"), ""),
                          "sizeBytes": size_bytes, "durationMs": duration_ms, "width": width, "height": height})

    quoted_me = _loose_bool(raw.get("quotedMe")) or (quote["quotedMe"] if quote else False)
    return {"ok": True, "message": {
        "msgId": msg_id, "chatId": chat_id, "chatType": raw["chatType"],
        "senderId": sender_id, "senderName": raw["senderName"],
        "text": raw["text"] if isinstance(raw.get("text"), str) else "",
        "timestamp": timestamp, "mentionedMe": _loose_bool(raw.get("mentionedMe")),
        "quote": quote, "quotedMe": quoted_me, "media": media,
    }}


def validate_send_request(raw: Any) -> dict:
    """镜像 Node validateSendRequest：请求体多一个 kind 字段。"""
    if not _is_plain_object(raw):
        return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "发送请求必须是 JSON 对象", "见 docs/WECHAT-PROTOCOL.md 的发送请求结构")
    kind = raw.get("kind")
    if kind not in SEND_KINDS:
        return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", f"kind 非法：{kind!r}", "kind 只允许 text / image / sticker / voice")
    chat_id = _non_empty_string(raw.get("chatId"))
    if not chat_id:
        return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "chatId 缺失或为空", "必须指明发送目标会话")
    if raw.get("chatType") not in CHAT_TYPES:
        return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", f"chatType 非法：{raw.get('chatType')!r}", 'chatType 只允许 "private" 或 "group"')
    if not is_valid_client_msg_id(raw.get("clientMsgId")):
        return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "clientMsgId 缺失或格式不符", "幂等键：8–80 位，以字母或数字开头，只含字母数字与 . _ : -；重试时保持不变")

    base = {"kind": kind, "chatId": chat_id, "chatType": raw["chatType"], "clientMsgId": raw["clientMsgId"]}
    if kind == "text":
        text = raw.get("text")
        if not isinstance(text, str) or text.strip() == "":
            return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "text 发送必须有非空 text 字符串", "空文本不要发送；回复分条请先调用 splitWechatReply")
        if len(text) > WECHAT_MAX_TEXT_CHARS:
            return make_wechat_error("WECHAT_TEXT_TOO_LONG", f"单条 text 超过 {WECHAT_MAX_TEXT_CHARS} 字符上限", "请先分条；每条气泡不能超过单条上限")
        request = {**base, "text": text}
        q_raw = raw.get("quoteMessageId")
        if q_raw is not None and q_raw != "":
            q = _non_empty_string(q_raw)
            if not q:
                return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "quoteMessageId 必须是非空字符串", "不引用时省略该字段或传 null")
            request["quoteMessageId"] = q
        # P74-S9 R29：可选草稿占位（实验性，默认不传）。仅纯文字且不带引用时可能生效；
        # 引用发送本来就被真实通道拒绝，这里直接不把草稿模式带上。停用（enabled=false）不进归一结果。
        td_raw = raw.get("typingDraft")
        if td_raw is not None:
            if not _is_plain_object(td_raw):
                return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "typingDraft 必须是对象或 null",
                                         '形如 {"enabled": true, "holdMs": 3200}；不启用时省略或传 null')
            if not isinstance(td_raw.get("enabled"), bool):
                return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "typingDraft.enabled 必须是布尔值",
                                         "只接受 true/false；不启用时省略 typingDraft")
            if td_raw.get("enabled") is True and "quoteMessageId" not in request:
                hold = td_raw.get("holdMs")
                if not _is_number(hold) or not float(hold).is_integer() or hold < TYPING_DRAFT_MIN_HOLD_MS or hold > TYPING_DRAFT_MAX_HOLD_MS:
                    return make_wechat_error(
                        "WECHAT_INVALID_SEND_REQUEST",
                        f"typingDraft.holdMs 必须是 {TYPING_DRAFT_MIN_HOLD_MS}–{TYPING_DRAFT_MAX_HOLD_MS} 的整数毫秒",
                        "由桥接按统一发送节奏算好再传；越界/缺失/非整数一律拒绝，不尝试草稿占位")
                request["typingDraft"] = {"enabled": True, "holdMs": int(hold)}
        return {"ok": True, "request": request}

    file_path = _non_empty_string(raw.get("filePath"))
    if not file_path:
        return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", f"{kind} 发送必须有非空 filePath", "由桥接从受控图片库/表情库/当前会话收到的媒体解析成本地绝对路径后再交给小助手")
    if len(file_path) > 1024 or re.search(r"[\u0000\r\n]", file_path):
        return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "filePath 过长或含非法控制字符", "传本地绝对路径（≤1024 字符），不要带换行或 NUL")
    request = {**base, "filePath": file_path}
    if kind == "voice" and raw.get("durationMs") is not None:
        d = raw.get("durationMs")
        if not _is_number(d) or d < 0 or d > 600000:
            return make_wechat_error("WECHAT_INVALID_SEND_REQUEST", "voice.durationMs 必须是 0–600000 的有限数字", "可选字段；不知道时长就省略")
        request["durationMs"] = math.floor(d + 0.5)
    return {"ok": True, "request": request}


def normalize_send_result(raw: Any) -> dict:
    """镜像 Node normalizeSendResult：外层 ok 表示形状合法；result.ok 才是发送成败。"""
    if not _is_plain_object(raw):
        return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "发送结果必须是 JSON 对象", "见 docs/WECHAT-PROTOCOL.md 的发送返回结构")
    ok = raw.get("ok")
    if not isinstance(ok, bool):
        return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "发送结果必须带布尔 ok", '不能用 "ok": "true" 或省略 ok')
    channel = "unknown" if raw.get("channel") is None else raw.get("channel")
    if channel not in SEND_CHANNELS:
        return make_wechat_error("WECHAT_INVALID_SEND_RESULT", f"channel 非法：{channel!r}", f"channel 只允许 {' / '.join(SEND_CHANNELS)}")
    ft_raw = raw.get("foregroundTouched", _MISSING)
    if ft_raw is not _MISSING and not isinstance(ft_raw, bool):
        return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "foregroundTouched 必须是布尔值", "如实报告是否碰过前台；不确定时不要报成功")
    foreground_touched = ft_raw is True

    if ok is False:
        code = _non_empty_string(raw.get("code"))
        if not _CODE_RE.match(code):
            return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "失败结果必须带大写下划线形式的 code", "例如 WECHAT_SEND_UNKNOWN / WECHAT_FOREGROUND_DENIED / WECHAT_WINDOW_NOT_FOUND")
        result = {"ok": False, "code": code, "error": _optional_string(raw.get("error"), ""),
                  "hint": _optional_string(raw.get("hint"), ""), "channel": channel,
                  "foregroundTouched": foreground_touched}
        if raw.get("retryAfterMs") is not None:
            r = raw.get("retryAfterMs")
            if not _is_number(r) or r < 0:
                return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "retryAfterMs 必须是非负有限数字", "未知时省略该字段")
            result["retryAfterMs"] = math.ceil(r)
        return {"ok": True, "result": result}

    if channel == "unknown":
        concrete = " / ".join(c for c in SEND_CHANNELS if c != "unknown")
        return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "成功的发送结果必须报告具体 channel", f"channel 应为 {concrete} 之一")
    if not isinstance(ft_raw, bool):
        return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "成功的发送结果必须带布尔 foregroundTouched", "如实报告这一条有没有碰前台")
    ids: list[str] = []
    if raw.get("messageIds") is not None:
        raw_ids = raw.get("messageIds")
        if not isinstance(raw_ids, list):
            return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "messageIds 必须是字符串数组", "没有多个 id 时只传 messageId")
        for item in raw_ids:
            text = _non_empty_string(item)
            if not text:
                return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "messageIds 的每一项必须是非空字符串", "去掉空项或改传单个 messageId")
            if text not in ids:
                ids.append(text)
    if raw.get("messageId") is not None:
        single = _non_empty_string(raw.get("messageId"))
        if not single:
            return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "messageId 必须是非空字符串", "没有拿到服务端消息 id 时不要报 ok:true")
        if single in ids:
            ids.remove(single)
        ids.insert(0, single)
    if not ids:
        return make_wechat_error("WECHAT_INVALID_SEND_RESULT", "成功的发送结果必须带 messageId 或 non-empty messageIds", "没拿到消息 id 说明结果未知，应返回 ok:false + WECHAT_SEND_UNKNOWN")
    return {"ok": True, "result": {"ok": True, "messageId": ids[0], "messageIds": ids, "channel": channel,
                                    "foregroundTouched": foreground_touched, "deduplicated": raw.get("deduplicated") is True}}


def normalize_helper_health(raw: Any) -> dict:
    """镜像 Node normalizeHelperHealth。"""
    if not _is_plain_object(raw):
        return make_wechat_error("WECHAT_INVALID_HEALTH", "健康响应必须是 JSON 对象", "GET /health 应返回 {ok:true, protocolVersion, wechatVersion, ...}")
    if raw.get("ok") is False:
        return make_wechat_error(_non_empty_string(raw.get("code")) or "WECHAT_HELPER_ERROR",
                                 _optional_string(raw.get("error"), "小助手报告健康检查失败"),
                                 _optional_string(raw.get("hint"), "查看小助手日志与 /health 原始响应"))
    if raw.get("ok") is not None and raw.get("ok") is not True:
        return make_wechat_error("WECHAT_INVALID_HEALTH", "健康响应的 ok 必须是布尔值", '正常响应应带 "ok": true')
    protocol_version = raw.get("protocolVersion")
    if isinstance(protocol_version, bool) or not isinstance(protocol_version, int):
        return make_wechat_error("WECHAT_INVALID_HEALTH", "健康响应缺少数值 protocolVersion", f"当前桥接协议版本为 {PROTOCOL_VERSION}")
    if protocol_version != PROTOCOL_VERSION:
        return make_wechat_error("WECHAT_PROTOCOL_UNSUPPORTED", f"协议版本不符：小助手 {protocol_version}，桥接要求 {PROTOCOL_VERSION}", "升级/回退小助手到与桥接同一版本的契约；不要绕过握手")
    wv = raw.get("wechatVersion")
    if not isinstance(wv, str) or not wv.strip():
        return make_wechat_error("WECHAT_INVALID_HEALTH", "健康响应缺少 wechatVersion", "必须如实报告本机微信版本，例如 4.2.0.53")
    wechat_version = wv.strip()
    if wechat_version != SUPPORTED_WECHAT_VERSION:
        return make_wechat_error("WECHAT_VERSION_UNSUPPORTED", f"微信版本 {wechat_version} 不在已验收范围（只支持 {SUPPORTED_WECHAT_VERSION}）", f"请在本机使用已验收的微信 {SUPPORTED_WECHAT_VERSION}；版本闸会拒绝发送，不要绕过")
    li = raw.get("loggedIn", _MISSING)
    if li is not _MISSING and not isinstance(li, bool):
        return make_wechat_error("WECHAT_INVALID_HEALTH", "loggedIn 必须是布尔值", "未知时按未登录处理，不要传字符串")
    wf = raw.get("windowFound", _MISSING)
    if wf is not _MISSING and not isinstance(wf, bool):
        return make_wechat_error("WECHAT_INVALID_HEALTH", "windowFound 必须是布尔值", "未知时按 false 处理")
    logged_in = li is True
    window_found = wf is True
    account = None
    if _is_plain_object(raw.get("account")):
        acc_id = _non_empty_string(raw["account"].get("id"))
        acc_name = _optional_string(raw["account"].get("name"), "").strip()
        if acc_id:
            account = {"id": acc_id, "name": acc_name}
    if logged_in and account is None:
        return make_wechat_error("WECHAT_INVALID_HEALTH", "loggedIn=true 但缺少非空 account.id", "已登录时必须报告当前登录账号的稳定 id（wxid），供账号守卫核对")
    return {"ok": True, "health": {
        "protocolVersion": protocol_version, "helperVersion": _optional_string(raw.get("helperVersion"), ""),
        "wechatVersion": wechat_version, "supportedVersion": SUPPORTED_WECHAT_VERSION,
        "loggedIn": logged_in, "windowFound": window_found, "account": account,
    }}


def normalize_error_response(raw: Any) -> dict:
    """镜像 Node normalizeErrorResponse：外层 ok:true 表示形状合法。"""
    if not _is_plain_object(raw) or raw.get("ok") is not False:
        return make_wechat_error("WECHAT_INVALID_ERROR_RESPONSE", "错误响应必须是带 \"ok\": false 的对象", "HTTP 非 2xx 时仍应返回 JSON 错误体，而不是纯文本/HTML")
    code = _non_empty_string(raw.get("code"))
    if not _CODE_RE.match(code):
        return make_wechat_error("WECHAT_INVALID_ERROR_RESPONSE", "错误响应缺少合法 code", "形如 WECHAT_HELPER_NOT_RUNNING 的大写下划线错误码")
    error = {"ok": False, "code": code, "error": _optional_string(raw.get("error"), ""), "hint": _optional_string(raw.get("hint"), "")}
    if raw.get("retryAfterMs") is not None:
        r = raw.get("retryAfterMs")
        if not _is_number(r) or r < 0:
            return make_wechat_error("WECHAT_INVALID_ERROR_RESPONSE", "retryAfterMs 必须是非负有限数字", "未知时省略该字段")
        error["retryAfterMs"] = math.ceil(r)
    return {"ok": True, "error": error}
