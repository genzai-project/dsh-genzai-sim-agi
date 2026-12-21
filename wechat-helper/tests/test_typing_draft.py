"""P74-S9 R29：微信草稿占位（"正在输入"实验，默认关）——Python 侧单测（不启动微信/小助手，不真发）。

用假 vendor GUI/UIA/输入框/键盘/前台窗口模拟真实适配层的草稿占位状态机：
开关关→原普通发送；开→放入草稿→保持 hold→逐字回读→只按一次回车→本地库确认；
被改/焦点或窗口丢失/切会话/读回失败→零回车、不覆盖用户内容、确定未发错误、不重试；
回车后确认不到→WECHAT_SEND_UNKNOWN 不二次回车；输入前能力不足才安全回退普通发送；日志不含正文。
"""
from __future__ import annotations

import copy
import io
import json
import logging
import os
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

from support import HELPER_ROOT, REPO_ROOT, TempDir, call, make_app, make_service, send_body, unique_id

from helper import contract as c
from helper import fake_adapter as fa
from helper import real_adapter as ra

SELF_ID = "wxid_bot_fixture"
OWNER_ID = "wxid_owner_fixture"
TARGET_NAME = "主人"
BODY_MARKER = "真实待发正文BODY-R29-不落日志"


class _FakeDB:
    """只读假库（形状对齐 vendor WeChatDB.get_messages/get_new_messages/get_self_info）。"""

    def __init__(self, *, self_id=SELF_ID, messages=None, new_messages=None):
        self.self_id = self_id
        self.messages = list(messages or [])
        self.new_messages = list(new_messages or [])
        self.new_calls = 0

    def get_self_info(self):
        return {"username": self.self_id, "nick_name": "小助手", "remark": ""}

    def nickname_map(self):
        return {OWNER_ID: TARGET_NAME, "filehelper": "文件传输助手"}

    def get_nickname(self, user):
        return self.nickname_map().get(user, user)

    def get_messages(self, user, limit=20, offset=0):
        return self.messages[offset:offset + limit]

    def get_new_messages(self, user, since_seq=0, limit=200):
        self.new_calls += 1
        return list(self.new_messages[:limit])


def _row(local_id, *, sender, type_="文本", content="hi", seq=None, shard="message__message_0.db"):
    return {"local_id": local_id, "type": type_, "sender_username": sender, "content": content,
            "create_time": 1790000000 + local_id, "sort_seq": seq if seq is not None else 1790000000000 + local_id, "shard": shard}


_OLD = {"sort_seq": 100, "shard": "message__message_0.db", "local_id": 1, "type": "文本",
        "sender_username": OWNER_ID, "content": "旧消息", "create_time": 1}


class _FakeUser32:
    def __init__(self, gui):
        self.g = gui

    def GetForegroundWindow(self):
        return self.g.foreground_hwnd

    def GetAncestor(self, hwnd, flags):
        h = int(hwnd.value if hasattr(hwnd, "value") else hwnd)
        return self.g.roots.get(h, h)

    def GetWindowThreadProcessId(self, hwnd, out):
        h = int(hwnd.value if hasattr(hwnd, "value") else hwnd)
        pid = self.g.pid if h in self.g.wechat_windows else self.g.other_pid
        try:
            out._obj.value = pid
        except Exception:
            pass
        return 1


class _FakeCtrl:
    def __init__(self, gui):
        self.g = gui

    @property
    def HasKeyboardFocus(self):
        return self.g.ctrl_focus


class _FakeUIA:
    def __init__(self, gui):
        self.g = gui

    def ensure_window(self):
        return self.g.ensure_ok

    def current_chat(self):
        return self.g.current_chat_value

    def open_chat(self, name):
        self.g.opened.append(name)
        if self.g.open_ok:
            self.g.current_chat_value = name
            return True
        return False

    def _chat_input(self):
        return _FakeCtrl(self.g) if self.g.ctrl_ok else None

    def _read_edit_value(self, ctrl):
        if self.g.read_fail:
            return None
        v = self.g.input_value
        return v if isinstance(v, str) else None

    @staticmethod
    def _compare_norm(text):
        return "".join((text or "").split())

    def _set_text(self, ctrl, text):
        self.g.set_text_calls.append(text)
        if self.g.set_text_ok and isinstance(text, str):
            self.g.input_value = text
            return True
        return False


class _FakeGui:
    """假 vendor WeChatGUI：只实现 real_adapter 草稿流程/普通发送用到的公开与既有的方法。"""

    def __init__(self, *, chat=TARGET_NAME):
        self.main_hwnd = 100
        self.render_hwnd = 1001
        self.pid = 111
        self.other_pid = 222
        self.wechat_windows = {100, 1001, 800}   # 800 = 同进程的独立聊天窗（根窗不同）
        self.roots = {100: 100, 1001: 100, 800: 800, 900: 900}
        self.foreground_hwnd = 100
        self._input = SimpleNamespace(_user32=_FakeUser32(self))
        self.current_chat_value = chat
        self.input_value = ""
        self.ensure_ok = True
        self.ctrl_ok = True
        self.open_ok = True
        self.opened = []
        self.read_fail = False
        self.set_text_ok = True
        self.set_text_calls = []
        self.ctrl_focus = True
        self.uia = _FakeUIA(self)
        self.uia_enabled = True
        self.input_mode = "ok"
        self.send_mode = "ok"
        self.on_input = None
        self.input_calls = []
        self.click_calls = []
        self.enter_presses = 0
        self.send_msg_calls = []
        self.released = 0
        self._pending_text = None
        self._last_input_box = (10, 20, 30, 40)
        self._send_attempted = False

    def _get_uia(self):
        return self.uia if self.uia_enabled else None

    def open_chat(self, name):
        self.opened.append(name)
        if self.open_ok:
            self.current_chat_value = name
            return True
        return False

    def input_text(self, text, box=None, fast=False):
        self.input_calls.append({"text": text, "at": time.monotonic()})
        self._pending_text = text
        if self.input_mode == "noop":
            return False
        if self.input_mode == "mismatch":
            self.input_value = "别的内容"
            return True
        self.input_value = text
        if self.on_input:
            self.on_input(self)
        return True

    def click_send(self, fast=False):
        self._send_attempted = False
        self.click_calls.append({"at": time.monotonic()})
        mode = self.send_mode
        if mode == "precheck_fail":
            self._pending_text = None
            return False
        if mode == "raise":
            self._send_attempted = True
            self.enter_presses += 1
            self._pending_text = None
            raise RuntimeError("submit boom")
        self._send_attempted = True
        self.enter_presses += 1
        self._pending_text = None
        if mode == "uncertain":
            self.input_value = ""
            return False
        self.input_value = ""
        return True

    def send_msg(self, text, who=None, verify=False):
        self.send_msg_calls.append({"text": text, "who": who, "verify": verify})
        return {"status": "成功", "message": "消息已发送"}

    def release_foreground(self):
        self.released += 1


def _make(tmp, *, gui=None, db=None, logger=None):
    with mock.patch.object(ra, "missing_dependencies", return_value=[]):
        a = ra.RealAdapter(data_dir=tmp, logger=logger)
    a._db = db if db is not None else _FakeDB(messages=[_OLD])
    a._vendor = SimpleNamespace()
    a._gui = gui if gui is not None else _FakeGui()
    return a


def _send(a, text=BODY_MARKER, draft=None, cid=None):
    return a.send_text(chat_id=OWNER_ID, chat_type="private", text=text, quote_message_id=None,
                       client_msg_id=cid or unique_id("cid-r29"), typing_draft=draft)


def _logger(name):
    stream = io.StringIO()
    lg = logging.getLogger(name)
    lg.handlers[:] = [logging.StreamHandler(stream)]
    lg.setLevel(logging.INFO)
    lg.propagate = False
    return lg, stream


class TypingDraftContractTest(unittest.TestCase):
    def test_shared_contract_fixture_matches_both_sides(self):
        with open(os.path.join(REPO_ROOT, "scripts", "fixtures", "wechat", "typing-draft-cases.json"), "r", encoding="utf-8") as fh:
            cases = json.load(fh)
        base = {"kind": "text", "chatId": OWNER_ID, "chatType": "private", "clientMsgId": "cid-typing-0001", "text": "真实待发正文"}
        for case in cases["accept"]:
            raw = dict(base)
            if "typingDraft" in case:
                raw["typingDraft"] = case["typingDraft"]
            r = c.validate_send_request(raw)
            self.assertTrue(r.get("ok"), case["id"])
            self.assertEqual(r["request"].get("typingDraft"), case["expect"], case["id"])
            if case["expect"] is None:
                self.assertNotIn("typingDraft", r["request"], case["id"])
        for case in cases["reject"]:
            r = c.validate_send_request({**base, "typingDraft": case["typingDraft"]})
            self.assertFalse(r.get("ok"), case["id"])
            self.assertEqual(r["code"], "WECHAT_INVALID_SEND_REQUEST", case["id"])
        # 边界常量一致
        self.assertEqual(c.TYPING_DRAFT_MIN_HOLD_MS, ra.TYPING_DRAFT_MIN_HOLD_MS)
        self.assertEqual(c.TYPING_DRAFT_MAX_HOLD_MS, ra.TYPING_DRAFT_MAX_HOLD_MS)
        self.assertEqual((c.TYPING_DRAFT_MIN_HOLD_MS, c.TYPING_DRAFT_MAX_HOLD_MS), (200, 15000))

    def test_media_and_quote_drop_or_refuse_draft(self):
        base = {"chatId": OWNER_ID, "chatType": "private", "clientMsgId": "cid-typing-0002", "kind": "image",
                "filePath": "/managed/a.png", "typingDraft": {"enabled": True, "holdMs": 3200}}
        r = c.validate_send_request(base)
        self.assertTrue(r.get("ok"))
        self.assertNotIn("typingDraft", r["request"], "媒体请求不携带草稿占位")
        q = {"kind": "text", "chatId": OWNER_ID, "chatType": "private", "clientMsgId": "cid-typing-0003",
             "text": "引用正文", "quoteMessageId": "m-1", "typingDraft": {"enabled": True, "holdMs": 3200}}
        rq = c.validate_send_request(q)
        self.assertTrue(rq.get("ok"))
        self.assertNotIn("typingDraft", rq["request"], "引用文字不带草稿占位")

    def test_adapter_normalize_rejects_bad_values(self):
        for bad in (None, {}, {"enabled": False, "holdMs": 3200}, {"enabled": "true", "holdMs": 3200},
                    {"enabled": True, "holdMs": 199}, {"enabled": True, "holdMs": 15001},
                    {"enabled": True, "holdMs": 3200.5}, {"enabled": True, "holdMs": True}):
            self.assertIsNone(ra._normalize_typing_draft(bad), repr(bad))
        self.assertEqual(ra._normalize_typing_draft({"enabled": True, "holdMs": 200}), {"holdMs": 200})
        self.assertEqual(ra._normalize_typing_draft({"enabled": True, "holdMs": 15000}), {"holdMs": 15000})


class RealAdapterTypingDraftTest(unittest.TestCase):
    def setUp(self):
        self._td = TempDir()
        self.tmp = self._td.__enter__()

    def tearDown(self):
        self._td.__exit__(None, None, None)

    def _patched(self):
        return mock.patch.multiple(ra, SEND_VERIFY_TIMEOUT_SEC=0.0, SEND_VERIFY_POLL_SEC=0.01, TYPING_DRAFT_POLL_SEC=0.02)

    # ── 开关关闭 / 未传 / 脏值：与旧路径逐字段一致 ───────────────────────────────
    def test_off_or_missing_draft_takes_plain_path_unchanged(self):
        with self._patched():
            for draft in (None, {}, {"enabled": False, "holdMs": 3200}, {"enabled": True, "holdMs": 50}):
                gui = _FakeGui()
                db = _FakeDB(messages=[_OLD], new_messages=[_row(2, sender=SELF_ID, content=BODY_MARKER, seq=200)])
                a = _make(self.tmp, gui=gui, db=db)
                res = _send(a, draft=draft)
                self.assertTrue(res.get("ok"), (draft, res))
                self.assertEqual(gui.send_msg_calls, [{"text": BODY_MARKER, "who": TARGET_NAME, "verify": False}], repr(draft))
                self.assertEqual(gui.input_calls, [], "关闭/脏值不得尝试草稿占位")
                self.assertEqual(gui.click_calls, [])
                self.assertEqual(gui.enter_presses, 0)

    # ── 开启：草稿→hold→回读→一次回车→确认成功 ─────────────────────────────────
    def test_enabled_places_real_text_holds_then_single_enter_and_db_confirm(self):
        with self._patched():
            gui = _FakeGui()
            db = _FakeDB(messages=[_OLD], new_messages=[_row(2, sender=SELF_ID, content=BODY_MARKER, seq=200)])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res.get("ok"), True, res)
            self.assertEqual((res["channel"], res["foregroundTouched"]), ("uia", True))
            self.assertEqual(len(res["messageIds"]), 1)
            self.assertEqual(gui.send_msg_calls, [], "草稿路径不得再调用普通 send_msg（否则会二次输入/回车）")
            self.assertEqual([c["text"] for c in gui.input_calls], [BODY_MARKER], "草稿就是真实待发正文本身")
            self.assertEqual(len(gui.click_calls), 1)
            self.assertEqual(gui.enter_presses, 1, "只按一次回车")
            held = gui.click_calls[0]["at"] - gui.input_calls[0]["at"]
            self.assertGreaterEqual(held, 0.17, f"草稿保持约 holdMs 后才回车（实测 {held:.3f}s）")
            self.assertEqual(gui.released, 1)
            self.assertEqual(db.new_calls, 1)
            self.assertFalse(any(c["text"] == "草稿" for c in gui.input_calls))

    def test_same_conversation_private_and_group_both_allowed(self):
        """群/私聊都只走纯文字草稿（同一路径，不按会话类型分叉）。"""
        with self._patched():
            for chat_id, name in ((OWNER_ID, TARGET_NAME), ("10001@chatroom", "测试群")):
                gui = _FakeGui(chat=name)
                db = _FakeDB(messages=[_OLD], new_messages=[_row(2, sender=SELF_ID, content=BODY_MARKER, seq=200)])
                db.nickname_map = lambda: {OWNER_ID: TARGET_NAME, "10001@chatroom": "测试群"}
                a = _make(self.tmp, gui=gui, db=db)
                res = a.send_text(chat_id=chat_id, chat_type="group" if "@" in chat_id else "private", text=BODY_MARKER,
                                  quote_message_id=None, client_msg_id=unique_id("cid-r29-g"), typing_draft={"enabled": True, "holdMs": 200})
                self.assertIs(res.get("ok"), True, (chat_id, res))
                self.assertEqual(gui.enter_presses, 1)
                self.assertEqual(gui.send_msg_calls, [])

    # ── 用户接管/内容被改：零回车、不覆盖、清都不清 ───────────────────────────────
    def test_user_typed_into_box_aborts_zero_enter_preserves_user_content(self):
        with self._patched():
            gui = _FakeGui()
            user_text = "用户自己打的字，不是草稿"
            gui.on_input = lambda g: setattr(g, "input_value", user_text)
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui.enter_presses, 0)
            self.assertEqual(gui.click_calls, [], "未到发送点：连 click_send 都不调用")
            self.assertEqual(gui.input_value, user_text, "用户内容必须保留")
            self.assertEqual(gui.set_text_calls, [], "内容不是我们的草稿时不得清理/覆盖")
            self.assertEqual(gui.send_msg_calls, [], "中断后不得回退普通发送（会抢焦点/覆盖用户内容）")
            self.assertEqual(db.new_calls, 0, "未发送不得写库/记已发送")
            self.assertIn("已保留", res["error"])

    def test_user_modified_draft_during_hold_aborts(self):
        """草稿放入并回读通过后，hold 期间被用户追加了一个字：轮询守护在到点前中止，零回车、不覆盖。"""
        with self._patched():
            gui = _FakeGui()
            timers = []

            def later(g, fn, delay=0.06):
                tm = threading.Timer(delay, lambda: fn(g))
                tm.daemon = True
                tm.start()
                timers.append(tm)

            gui.on_input = lambda g: later(g, lambda x: setattr(x, "input_value", BODY_MARKER + "（用户追加）"))
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            try:
                res = _send(a, draft={"enabled": True, "holdMs": 600})
            finally:
                for tm in timers:
                    tm.join(timeout=1.0)
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED", res)
            self.assertEqual(gui.enter_presses, 0)
            self.assertEqual(gui.click_calls, [], "到点前就中止，不到发送点")
            self.assertEqual(gui.set_text_calls, [])
            self.assertEqual(gui.input_value, BODY_MARKER + "（用户追加）")
            self.assertEqual(gui.send_msg_calls, [])

    # ── 焦点/窗口/会话变化：零回车；只有仍是目标会话+我们的草稿时才非键盘清理 ─────────
    def test_foreground_left_wechat_aborts_and_cleans_only_our_draft_via_uia(self):
        with self._patched():
            for fg in (900, 800):   # 别的程序 / 同进程独立聊天窗（根窗不同）都不算仍在前台
                gui = _FakeGui()
                gui.on_input = lambda g, fg=fg: setattr(g, "foreground_hwnd", fg)
                db = _FakeDB(messages=[_OLD])
                a = _make(self.tmp, gui=gui, db=db)
                res = _send(a, draft={"enabled": True, "holdMs": 200})
                self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED", fg)
                self.assertEqual(gui.enter_presses, 0)
                self.assertEqual(gui.click_calls, [])
                self.assertEqual(gui.send_msg_calls, [], "焦点被占不得回退普通发送")
                self.assertEqual(gui.set_text_calls, [""], "仍是目标会话+我们的草稿 → 用 UIA SetValue 清空（不注入键盘）")
                self.assertEqual(gui.input_value, "")

    def test_chat_switched_aborts_and_never_clears_other_conversation(self):
        with self._patched():
            gui = _FakeGui()
            gui.on_input = lambda g: setattr(g, "current_chat_value", "别人")
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui.enter_presses, 0)
            self.assertEqual(gui.set_text_calls, [], "已切到别的会话：不确认输入框归属，绝不清理")
            self.assertEqual(gui.input_value, BODY_MARKER)
            self.assertEqual(gui.send_msg_calls, [])

    def test_control_reports_focus_lost_aborts(self):
        with self._patched():
            gui = _FakeGui()
            gui.on_input = lambda g: setattr(g, "ctrl_focus", False)
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui.enter_presses, 0)
            self.assertEqual(gui.set_text_calls, [""])

    def test_cleanup_failure_leaves_text_and_still_zero_enter(self):
        with self._patched():
            gui = _FakeGui()
            gui.on_input = lambda g: setattr(g, "foreground_hwnd", 900)
            gui.set_text_ok = False
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui.enter_presses, 0)
            self.assertEqual(gui.input_value, BODY_MARKER, "清理失败不得假装清空")
            self.assertEqual(gui.send_msg_calls, [])
            self.assertIn("手动删除", res["hint"])

    def test_readback_failure_aborts_without_enter(self):
        with self._patched():
            gui = _FakeGui()
            gui.on_input = lambda g: setattr(g, "read_fail", True)
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui.enter_presses, 0)
            self.assertEqual(gui.set_text_calls, [], "读不回来就不敢清（可能是用户内容）")
            self.assertEqual(gui.send_msg_calls, [])

    def test_input_already_has_content_aborts_without_overwrite_or_plain_fallback(self):
        with self._patched():
            gui = _FakeGui()
            gui.input_value = "用户原来的草稿"
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui.input_calls, [], "输入框不空就不开始放草稿")
            self.assertEqual(gui.input_value, "用户原来的草稿")
            self.assertEqual(gui.send_msg_calls, [], "不回退普通发送（它会全选清空用户草稿）")
            self.assertEqual(gui.enter_presses, 0)

    # ── 发送前自检失败/Submit 异常/发送后未知：不二次回车、不重投 ────────────────
    def test_vendor_precheck_failure_no_enter_cleans_own_draft_and_reports_definite_failure(self):
        with self._patched():
            gui = _FakeGui()
            gui.send_mode = "precheck_fail"
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui.enter_presses, 0)
            self.assertEqual(len(gui.click_calls), 1)
            self.assertEqual(gui.input_calls and len(gui.input_calls), 1, "不得重新输入或走普通发送")
            self.assertEqual(gui.set_text_calls, [""], "确定没按回车 → 清理我们自己的草稿")
            self.assertEqual(gui.input_value, "")
            self.assertEqual(db.new_calls, 0)
            self.assertEqual(gui.send_msg_calls, [])

    def test_after_enter_no_db_row_is_unknown_and_never_reenters_or_retries(self):
        with self._patched():
            db = _FakeDB(messages=[_OLD])
            gui = _FakeGui()
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual(gui.enter_presses, 1, "回车只按一次；读不到库也不得二次回车/重试")
            self.assertEqual(len(gui.click_calls), 1)
            self.assertEqual(len(gui.input_calls), 1)
            self.assertEqual(gui.send_msg_calls, [])
            self.assertEqual(db.new_calls, 1, "只读一次（timeout=0），没有 _send_with_confirm 的有界重试")
            # 「库里有一条别人的/正文不符的新行」也不算成功、不重试
            db2 = _FakeDB(messages=[_OLD], new_messages=[_row(9, sender=SELF_ID, content="别的正文", seq=300)])
            gui2 = _FakeGui()
            a2 = _make(self.tmp, gui=gui2, db=db2)
            res2 = _send(a2, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res2["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual(gui2.enter_presses, 1)

    def test_vendor_uncertain_after_enter_confirm_by_db_else_unknown(self):
        with self._patched():
            # 未确认但库里读到了同文新行 → 成功
            gui = _FakeGui()
            gui.send_mode = "uncertain"
            db = _FakeDB(messages=[_OLD], new_messages=[_row(5, sender=SELF_ID, content=BODY_MARKER, seq=200)])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res.get("ok"), True, res)
            self.assertEqual(gui.enter_presses, 1)
            self.assertEqual(len(res["messageIds"]), 1)
            # 未确认且库里没有 → UNKNOWN、不重按
            gui2 = _FakeGui()
            gui2.send_mode = "uncertain"
            db2 = _FakeDB(messages=[_OLD])
            a2 = _make(self.tmp, gui=gui2, db=db2)
            res2 = _send(a2, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res2["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual(gui2.enter_presses, 1)
            self.assertEqual(gui2.send_msg_calls, [])

    def test_submit_exception_is_unknown_or_confirmed_by_db_never_reentered(self):
        with self._patched():
            gui = _FakeGui()
            gui.send_mode = "raise"
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual(gui.enter_presses, 1)
            self.assertEqual(len(gui.input_calls), 1)
            self.assertEqual(gui.send_msg_calls, [])
            # 异常前已投递且库里有同文新行 → 如实成功
            gui2 = _FakeGui()
            gui2.send_mode = "raise"
            db2 = _FakeDB(messages=[_OLD], new_messages=[_row(6, sender=SELF_ID, content=BODY_MARKER, seq=200)])
            a2 = _make(self.tmp, gui=gui2, db=db2)
            res2 = _send(a2, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res2.get("ok"), True, res2)

    # ── 安全回退普通发送：仅限「输入前能力不足」或「确认没放进任何内容」 ─────────────
    def test_fallback_to_plain_only_when_uia_unavailable_or_not_placed_into_empty_box(self):
        with self._patched():
            # 1) 没有 UIA 读回能力 → 不碰草稿，直接普通发送
            gui = _FakeGui()
            gui.uia_enabled = False
            db = _FakeDB(messages=[_OLD], new_messages=[_row(2, sender=SELF_ID, content=BODY_MARKER, seq=200)])
            a = _make(self.tmp, gui=gui, db=db)
            res = _send(a, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res.get("ok"), True, res)
            self.assertEqual(len(gui.send_msg_calls), 1)
            self.assertEqual(gui.input_calls, [])
            self.assertEqual(gui.enter_presses, 0)
            # 2) 输入框确认仍是空的（草稿没放进去）→ 回退普通发送一次
            gui2 = _FakeGui()
            gui2.input_mode = "noop"
            db2 = _FakeDB(messages=[_OLD], new_messages=[_row(2, sender=SELF_ID, content=BODY_MARKER, seq=200)])
            a2 = _make(self.tmp, gui=gui2, db=db2)
            res2 = _send(a2, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res2.get("ok"), True, res2)
            self.assertEqual(len(gui2.send_msg_calls), 1)
            self.assertEqual(len(gui2.input_calls), 1)
            self.assertEqual(gui2.enter_presses, 0)
            self.assertEqual(gui2.set_text_calls, [])
            # 3) 放入后回读是别的内容（不是空也不是我们）→ 中断，不回落
            gui3 = _FakeGui()
            gui3.input_mode = "mismatch"
            db3 = _FakeDB(messages=[_OLD])
            a3 = _make(self.tmp, gui=gui3, db=db3)
            res3 = _send(a3, draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res3["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            self.assertEqual(gui3.input_value, "别的内容")
            self.assertEqual(gui3.set_text_calls, [])
            self.assertEqual(gui3.send_msg_calls, [])
            self.assertEqual(gui3.enter_presses, 0)
            # 4) 打开目标会话失败 → 只有输入前回退（仍由普通发送自己做安全确认）
            gui4 = _FakeGui(chat="别人")
            gui4.open_ok = False
            db4 = _FakeDB(messages=[_OLD], new_messages=[_row(2, sender=SELF_ID, content=BODY_MARKER, seq=200)])
            a4 = _make(self.tmp, gui=gui4, db=db4)
            res4 = _send(a4, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res4.get("ok"), True, res4)
            self.assertEqual(len(gui4.send_msg_calls), 1)
            self.assertEqual(gui4.input_calls, [])

    def test_quote_and_media_never_enter_draft_flow(self):
        with self._patched():
            gui = _FakeGui()
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db)
            res = a.send_text(chat_id=OWNER_ID, chat_type="private", text=BODY_MARKER, quote_message_id="q-1",
                              client_msg_id=unique_id("cid-r29-q"), typing_draft={"enabled": True, "holdMs": 200})
            self.assertEqual(res["code"], "WECHAT_FEATURE_DISABLED")
            self.assertEqual(gui.input_calls, [])
            self.assertEqual(gui.click_calls, [])
            self.assertEqual(gui.send_msg_calls, [])
            # 媒体走 send_media（把 gui 换成只提供 send_image 的最小假对象，确认不碰草稿方法）
            calls = []

            class _MediaGui:
                def send_image(self, path, who=None, verify=False):
                    calls.append(("image", path, who, verify))
                    return {"status": "成功", "message": "消息已发送"}

                def release_foreground(self):
                    pass

            db2 = _FakeDB(messages=[_OLD], new_messages=[_row(3, sender=SELF_ID, content=None, type_="图片", seq=300)])
            a2 = _make(self.tmp, gui=_MediaGui(), db=db2)
            res2 = a2.send_media(kind="image", chat_id=OWNER_ID, chat_type="private", file_path="/managed/a.png",
                                 duration_ms=None, client_msg_id=unique_id("cid-r29-m"))
            self.assertIs(res2.get("ok"), True, res2)
            self.assertEqual(calls, [("image", "/managed/a.png", TARGET_NAME, False)])

    # ── 日志脱敏：只记阶段/毫秒/长度/原因 ─────────────────────────────────────
    def test_diagnostics_log_never_contains_body_or_user_content(self):
        with self._patched():
            logger, stream = _logger("genzai-r29-log-test")
            gui = _FakeGui()
            timers = []

            def later(g, fn, delay=0.06):
                tm = threading.Timer(delay, lambda: fn(g))
                tm.daemon = True
                tm.start()
                timers.append(tm)

            gui.on_input = lambda g: later(g, lambda x: setattr(x, "input_value", "用户私密内容USER-SECRET-77"))
            db = _FakeDB(messages=[_OLD])
            a = _make(self.tmp, gui=gui, db=db, logger=logger)
            try:
                res = _send(a, text=BODY_MARKER, draft={"enabled": True, "holdMs": 600})
            finally:
                for tm in timers:
                    tm.join(timeout=1.0)
            self.assertEqual(res["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
            logs = stream.getvalue()
            self.assertIn("typing draft phase=placed", logs)
            self.assertIn("typing draft phase=abort", logs)
            self.assertIn("reason=draft_changed/user_content_preserved", logs)
            self.assertIn("holdMs=600", logs)
            self.assertIn("valueLen=", logs)
            self.assertNotIn(BODY_MARKER, logs, "日志不得含待发正文")
            self.assertNotIn("用户私密内容", logs, "日志不得含用户输入内容")
            self.assertNotIn("USER-SECRET-77", logs)
            self.assertNotIn(OWNER_ID, logs)
            self.assertIn("chat=wxi***re", logs)
            # 成功路径同样只有脱敏日志
            logger2, stream2 = _logger("genzai-r29-log-test-2")
            gui2 = _FakeGui()
            db2 = _FakeDB(messages=[_OLD], new_messages=[_row(2, sender=SELF_ID, content=BODY_MARKER, seq=200)])
            a2 = _make(self.tmp, gui=gui2, db=db2, logger=logger2)
            res2 = _send(a2, draft={"enabled": True, "holdMs": 200})
            self.assertIs(res2.get("ok"), True)
            logs2 = stream2.getvalue()
            self.assertIn("typing draft phase=submitted", logs2)
            self.assertNotIn(BODY_MARKER, logs2)
            self.assertNotIn(OWNER_ID, logs2)


class ServiceTypingDraftContractTest(unittest.TestCase):
    """HelperService + FakeAdapter：选项透传/幂等/失败分类（不碰真实微信）。"""

    def setUp(self):
        self._td = TempDir()
        self.tmp = self._td.__enter__()

    def tearDown(self):
        self._td.__exit__(None, None, None)

    def test_fake_adapter_records_draft_only_for_text_without_quote(self):
        service, adapter = make_service(self.tmp)
        cid = unique_id("wcm-r29-a")
        status, body = service.send("text", {**send_body(client_msg_id=cid, text="你好呀"), "typingDraft": {"enabled": True, "holdMs": 3200}})
        self.assertEqual(status, 200)
        self.assertIs(body.get("ok"), True, body)
        self.assertEqual(adapter.sent_log[-1].get("typingDraft"), {"enabled": True, "holdMs": 3200})
        # 同一 clientMsgId 重放：幂等去重、不再发第二次
        status2, body2 = service.send("text", {**send_body(client_msg_id=cid, text="你好呀"), "typingDraft": {"enabled": True, "holdMs": 3200}})
        self.assertEqual(status2, 200)
        self.assertIs(body2.get("deduplicated"), True)
        self.assertEqual(len(adapter.sent_log), 1)
        # 关闭/省略 typingDraft：sent_log 与旧形状一致（不含 typingDraft）
        status3, body3 = service.send("text", send_body(client_msg_id=unique_id("wcm-r29-b"), text="普通一条"))
        self.assertEqual(status3, 200)
        self.assertNotIn("typingDraft", adapter.sent_log[-1])
        # 带引用：即便请求带 typingDraft 也不透传给适配层
        status4, body4 = service.send("text", {**send_body(client_msg_id=unique_id("wcm-r29-c"), text="引用一条", quoteMessageId="m-9"),
                                               "typingDraft": {"enabled": True, "holdMs": 3200}})
        self.assertEqual(status4, 200)
        self.assertNotIn("typingDraft", adapter.sent_log[-1])
        # 媒体：typingDraft 被归一丢弃，不透传
        service.media_dir  # noqa: B018
        img = os.path.join(service.media_dir, "a.png")
        with open(img, "wb") as fh:
            fh.write(b"\x89PNG\r\n\x1a\n" + b"0" * 32)
        status5, body5 = service.send("image", {"chatId": "wxid_owner_fixture", "chatType": "private", "clientMsgId": unique_id("wcm-r29-d"),
                                                "filePath": img, "typingDraft": {"enabled": True, "holdMs": 3200}})
        self.assertEqual(status5, 200)
        self.assertNotIn("typingDraft", adapter.sent_log[-1])

    def test_draft_interrupted_is_definite_failure_not_unknown(self):
        service, adapter = make_service(self.tmp)
        adapter.default_send = {"ok": False, "code": "WECHAT_TYPING_DRAFT_INTERRUPTED", "channel": "uia", "foregroundTouched": True}
        status, body = service.send("text", {**send_body(client_msg_id=unique_id("wcm-r29-e"), text="不应发"),
                                             "typingDraft": {"enabled": True, "holdMs": 1200}})
        self.assertEqual(status, 200)
        self.assertIs(body.get("ok"), False)
        self.assertEqual(body["code"], "WECHAT_TYPING_DRAFT_INTERRUPTED")
        self.assertNotEqual(body["code"], "WECHAT_SEND_UNKNOWN")
        self.assertIs(body["foregroundTouched"], True)
        self.assertNotIn("messageId", body)

    def test_service_rejects_bad_typing_draft_before_adapter(self):
        app, service, adapter = make_app(self.tmp)
        status, body = call(app, "POST", "/v1/send/text", {**send_body(client_msg_id=unique_id("wcm-r29-f")),
                                                          "typingDraft": {"enabled": True, "holdMs": 99999}})
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_SEND_REQUEST")
        self.assertEqual(adapter.sent_log, [])


if __name__ == "__main__":
    unittest.main()
