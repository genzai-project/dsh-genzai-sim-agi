"""Python 单测共用工具：只用标准库 + 临时目录；不连真微信、不读 data/。"""

from __future__ import annotations

import copy
import json
import os
import sys
import tempfile
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER_ROOT = os.path.dirname(HERE)
REPO_ROOT = os.path.dirname(HELPER_ROOT)
FIXTURES = os.path.join(REPO_ROOT, "scripts", "fixtures", "wechat")
if HELPER_ROOT not in sys.path:
    sys.path.insert(0, HELPER_ROOT)

from helper.app import WechatBridgeApp  # noqa: E402
from helper.fake_adapter import FakeAdapter  # noqa: E402
from helper.service import HelperService  # noqa: E402

TEST_TOKEN = "test-token-0123456789abcdef0123456789abcdef"
FIXED_NOW_MS = 1800000005000


def load_fixture(*parts):
    with open(os.path.join(FIXTURES, *parts), "r", encoding="utf-8") as fh:
        return json.load(fh)


def list_fixture_names(*parts):
    base = os.path.join(FIXTURES, *parts)
    names = [n for n in sorted(os.listdir(base)) if n.endswith(".json")]
    return [(n, load_fixture(*parts, n)) for n in names]


def inbound_fixtures():
    return [data for _, data in list_fixture_names("inbound")]


def default_chats():
    return [
        {"chatId": "wxid_owner_fixture", "chatType": "private", "name": "主人", "unreadCount": 0},
        {"chatId": "wxid_friend_fixture", "chatType": "private", "name": "朋友", "unreadCount": 0},
        {"chatId": "10001@chatroom", "chatType": "group", "name": "测试群", "unreadCount": 2},
    ]


def default_members():
    return {"10001@chatroom": [
        {"userId": "wxid_bot_fixture", "name": "小助手（夹具）", "alias": "", "isAdmin": False},
        {"userId": "wxid_friend_fixture", "name": "朋友", "alias": "friend", "isAdmin": True},
    ]}


def fixture_messages():
    by_chat: dict[str, list[dict]] = {}
    for msg in inbound_fixtures():
        by_chat.setdefault(msg["chatId"], []).append(copy.deepcopy(msg))
    for records in by_chat.values():
        records.sort(key=lambda m: m["timestamp"])
    return by_chat


def make_tmpdir(prefix: str = "genzai-s3-test-") -> str:
    # 只从系统 TEMP 派生（仓规 §1.1）；调用方负责清理自己建的目录（测试用 TemporaryDirectory 也可）。
    path = tempfile.mkdtemp(prefix=prefix)
    return path


def make_msg(msg_id: str, *, chat_id: str = "wxid_friend_fixture", chat_type: str = "private",
             sender_id: str = "wxid_friend_fixture", sender_name: str = "朋友", text: str = "在吗",
             timestamp: int = FIXED_NOW_MS, mentioned: bool = False, quote=None, media=None, **extra) -> dict:
    msg = {"msgId": msg_id, "chatId": chat_id, "chatType": chat_type, "senderId": sender_id,
           "senderName": sender_name, "text": text, "timestamp": timestamp, "mentionedMe": mentioned,
           "quote": quote, "quotedMe": bool(quote and quote.get("quotedMe")), "media": media or []}
    msg.update(extra)
    return msg


def make_adapter(*, messages=None, chats=None, send_script=None, default_send=None, wechat_version="4.2.0.53",
                 logged_in=True, window_found=True, account=None, members=None, moments=None, **kwargs):
    return FakeAdapter(
        wechat_version=wechat_version, logged_in=logged_in, window_found=window_found,
        account={"id": "wxid_bot_fixture", "name": "小助手（夹具）"} if account is None else account,
        chats=default_chats() if chats is None else chats,
        messages=fixture_messages() if messages is None else messages,
        members=default_members() if members is None else members,
        moments=[] if moments is None else moments,
        send_script=send_script, default_send=default_send, **kwargs)


def make_service(tmp_dir: str, *, adapter=None, expected_account="wxid_bot_fixture", send_dirs=None, **service_kwargs):
    adapter = adapter if adapter is not None else make_adapter()
    service = HelperService(adapter, expected_account=expected_account, data_dir=tmp_dir,
                            send_dirs=send_dirs or [], **service_kwargs)
    return service, adapter


def make_app(tmp_dir: str, *, adapter=None, expected_account="wxid_bot_fixture", token=TEST_TOKEN, **service_kwargs):
    service, adapter = make_service(tmp_dir, adapter=adapter, expected_account=expected_account, **service_kwargs)
    app = WechatBridgeApp(service, token)
    return app, service, adapter


def call(app, method: str, target: str, body=None, *, token: str | None = TEST_TOKEN, headers=None, raw_body: bytes | None = None):
    """直接调 app.dispatch（不起 socket）。body 为 dict/None → JSON 编码；raw_body 原样。"""
    hdrs = dict(headers or {})
    if token is not None:
        hdrs.setdefault("Authorization", f"Bearer {token}")
    if raw_body is not None:
        data = raw_body
    elif body is None:
        data = b"" if method == "GET" else json.dumps({}, ensure_ascii=False).encode("utf-8")
    else:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    return app.dispatch(method, target, hdrs, data)


def send_body(chat_id="wxid_owner_fixture", chat_type="private", client_msg_id="wcm-1800000000000-0001", text="在的，怎么啦？", **extra):
    body = {"chatId": chat_id, "chatType": chat_type, "clientMsgId": client_msg_id, "text": text}
    body.update(extra)
    return body


class TempDir:
    """带清理的临时目录上下文（只清自己 mkdtemp 出来的 genzai-s3-test-* 目录）。"""

    def __enter__(self):
        self.path = tempfile.mkdtemp(prefix="genzai-s3-test-")
        return self.path

    def __exit__(self, exc_type, exc, tb):
        import shutil
        base = os.path.realpath(tempfile.gettempdir())
        target = os.path.realpath(self.path)
        if os.path.dirname(target) == base and os.path.basename(target).startswith("genzai-s3-test-"):
            shutil.rmtree(target, ignore_errors=True)
        return False


def unique_id(prefix: str = "wcm") -> str:
    return f"{prefix}-{uuid.uuid4().hex[:16]}"


import unittest  # noqa: E402


class HelperTestBase(unittest.TestCase):
    """每个用例一个 genzai-s3-test-* 临时目录，tearDown 只清自己建的那个。"""

    def setUp(self):
        self._td = TempDir()
        self.tmp = self._td.__enter__()

    def tearDown(self):
        self._td.__exit__(None, None, None)
