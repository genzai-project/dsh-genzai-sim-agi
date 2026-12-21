"""`--adapter fake` 的演示数据：直接读取仓库脚本侧的共用 JSON 契约夹具。

只在显式 `--adapter fake --with-fixtures` 时使用；health.simulated=true、adapter=fake，
绝不冒充真机结果。单测用 FakeAdapter 时各自注入数据，不依赖本模块。
"""

from __future__ import annotations

import json
import os


def fixtures_dir() -> str:
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(repo_root, "scripts", "fixtures", "wechat")


def build_fake_adapter(*, with_fixtures: bool = False):
    from .fake_adapter import FakeAdapter

    if not with_fixtures:
        return FakeAdapter(chats=[], moments=[])
    base = fixtures_dir()
    with open(os.path.join(base, "health", "ok-logged-in.json"), "r", encoding="utf-8") as fh:
        health = json.load(fh)
    inbound_dir = os.path.join(base, "inbound")
    messages: dict[str, list[dict]] = {}
    for name in sorted(os.listdir(inbound_dir)):
        if not name.endswith(".json"):
            continue
        with open(os.path.join(inbound_dir, name), "r", encoding="utf-8") as fh:
            msg = json.load(fh)
        messages.setdefault(msg["chatId"], []).append(msg)
    for records in messages.values():
        records.sort(key=lambda m: m["timestamp"])
    send_dir = os.path.join(base, "send-result")

    def _result(name: str) -> dict:
        with open(os.path.join(send_dir, name), "r", encoding="utf-8") as fh:
            return json.load(fh)

    script = [
        {k: v for k, v in _result("ok-bg-window.json").items() if k not in ("ok", "clientMsgId")} | {"ok": True},
        {k: v for k, v in _result("ok-clipboard-multiple.json").items() if k not in ("ok", "clientMsgId", "deduplicated")} | {"ok": True},
        {k: v for k, v in _result("fail-foreground-denied.json").items() if k not in ("ok", "clientMsgId")} | {"ok": False},
        {k: v for k, v in _result("fail-send-unknown.json").items() if k not in ("ok", "clientMsgId")} | {"ok": False},
        {k: v for k, v in _result("fail-version-unsupported.json").items() if k not in ("ok", "clientMsgId")} | {"ok": False},
    ]
    chats = [
        {"chatId": "wxid_owner_fixture", "chatType": "private", "name": "主人", "unreadCount": 1},
        {"chatId": "10001@chatroom", "chatType": "group", "name": "测试群", "unreadCount": 3},
    ]
    # 夹具里 private-rich 的 media 会在取媒体时合成小文件（内容非真实图片/语音，只为演示）。
    return FakeAdapter(wechat_version=health["wechatVersion"], logged_in=health["loggedIn"], window_found=health["windowFound"],
                       account=health["account"], chats=chats, messages=messages, send_script=script,
                       members={"10001@chatroom": [
                           {"userId": "wxid_bot_fixture", "name": "小助手（夹具）", "alias": "", "isAdmin": False},
                           {"userId": "wxid_friend_fixture", "name": "朋友", "alias": "", "isAdmin": True},
                       ]},
                       moments=[], moments_enabled=True)
