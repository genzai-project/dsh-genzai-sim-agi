"""适配层接口：服务只认这个接口；FakeAdapter 用于单测/演示，RealAdapter 走 vendor。

返回约定（由 service.normalize 再校验）：
- health() -> {wechatVersion, loggedIn, windowFound, account, ...}，可带 ok:false 表示依赖缺失；
- send_text/send_media -> {"ok": True, "messageIds": [...], "channel": 具体通道, "foregroundTouched": bool}
   或 {"ok": False, "code": "WECHAT_*", "error", "hint", "channel"?, "foregroundTouched"?, "retryAfterMs"?}；
   可能抛 HelperError（确定未发出的守卫/前置失败，或 FEATURE_DISABLED）；
- 其余方法见 docstring。
"""

from __future__ import annotations

from .errors import feature_disabled


class WeChatAdapter:
    name = "base"
    simulated = False

    # ── 状态 ────────────────────────────────────────────────────────────────
    def health(self) -> dict:
        raise NotImplementedError

    def close(self) -> None:
        return None

    # ── 读 ──────────────────────────────────────────────────────────────────
    def list_chats(self) -> list[dict]:
        raise NotImplementedError

    def chat_info(self, chat_id: str) -> dict | None:
        """{chatId, chatType, name} 或 None（不存在）。"""
        raise NotImplementedError

    def get_messages_page(self, chat_id: str, *, since: str | None, before: str | None, limit: int) -> dict:
        """{messages: [raw inbound...], nextCursor: str|None, hasMore: bool}。since/before 互斥（service 已校验）。"""
        raise NotImplementedError

    def list_members(self, chat_id: str) -> list[dict]:
        """[{userId, name, alias?, isAdmin?}]；私聊/不存在由实现抛 HelperError。"""
        raise NotImplementedError

    def fetch_media(self, msg_id: str, media_id: str, dest_dir: str) -> dict:
        """把媒体写到受管 dest_dir 内，返回协议 §3.4 的 media 对象（含绝对 path）。"""
        raise NotImplementedError

    # ── 写 ──────────────────────────────────────────────────────────────────
    def send_text(self, *, chat_id: str, chat_type: str, text: str, quote_message_id: str | None,
                  client_msg_id: str, typing_draft: dict | None = None) -> dict:
        """typing_draft（P74-S9 R29，可选）：{enabled: True, holdMs: int}；旧适配层可不接受该关键字。"""
        raise NotImplementedError

    def send_media(self, *, kind: str, chat_id: str, chat_type: str, file_path: str,
                   duration_ms: int | None, client_msg_id: str) -> dict:
        raise NotImplementedError

    def mark_read(self, chat_id: str, up_to_message_id: str | None) -> None:
        raise feature_disabled("标记已读在真机上尚未验证（本地库只读）", "S3 不假报成功；等真机验证已读回写后再开放")

    # ── 朋友圈（S3 只提供读取；互动由 S6 完善）──────────────────────────────
    def list_moments(self, limit: int, before: str | None) -> dict:
        raise feature_disabled("朋友圈读取在当前适配层未启用", "S3 真实适配层为尽力而为、待真机验证；S6 完善")

    def moment_like(self, moment_id: str, client_msg_id: str) -> dict:
        raise feature_disabled("朋友圈点赞尚未开放", "S3 只返回明确错误；S6 真机验证后实现")

    def moment_comment(self, moment_id: str, text: str, client_msg_id: str, reply_to_comment_id: str | None) -> dict:
        raise feature_disabled("朋友圈评论尚未开放", "S3 只返回明确错误；S6 真机验证后实现")

    def moment_publish(self, text: str, media_paths: list[str] | None, client_msg_id: str) -> dict:
        raise feature_disabled("朋友圈发布尚未开放", "S3 只返回明确错误；S6 真机验证后实现")
