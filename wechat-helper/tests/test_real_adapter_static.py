"""真实适配层的静态/无真机检查：vendor 清单与许可、缺依赖如实报告、id/cursor 编解码、朋友圈映射。

不启动微信、不初始化 vendor 的 WeChatDB/WeChatGUI、不读写真实 data/。
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest import mock

from support import HELPER_ROOT, REPO_ROOT, TempDir, call, make_app

from helper import real_adapter as ra
from helper.errors import HelperError


class VendorPinTest(unittest.TestCase):
    def test_vendor_manifest_matches_every_file_and_nothing_extra(self):
        vendor = os.path.join(HELPER_ROOT, "vendor")
        manifest_path = os.path.join(vendor, "MANIFEST.sha256")
        self.assertTrue(os.path.isfile(manifest_path))
        listed = {}
        with open(manifest_path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.rstrip("\n")
                if not line:
                    continue
                digest, rel = line.split("  ", 1)
                self.assertEqual(len(digest), 64)
                listed[rel] = digest
        actual = {}
        for root, _dirs, files in os.walk(os.path.join(vendor, "wechatauto")):
            for name in files:
                full = os.path.join(root, name)
                rel = os.path.relpath(full, vendor).replace(os.sep, "/")
                with open(full, "rb") as fh:
                    actual[rel] = hashlib.sha256(fh.read()).hexdigest()
        self.assertEqual(len(listed), 88)
        self.assertEqual(set(listed), set(actual), "manifest 与实际文件集合必须一致（不多不少）")
        for rel, digest in listed.items():
            self.assertEqual(actual[rel], digest, rel)

    def test_license_notice_and_metadata_are_preserved(self):
        vendor = os.path.join(HELPER_ROOT, "vendor")
        license_path = os.path.join(vendor, "wechatauto", "dist-info", "licenses", "LICENSE")
        with open(license_path, "r", encoding="utf-8") as fh:
            license_text = fh.read()
        self.assertIn("Apache License", license_text)
        self.assertIn("Version 2.0", license_text)
        self.assertEqual(hashlib.sha256(license_text.encode("utf-8")).hexdigest(), "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4")
        meta_path = os.path.join(vendor, "wechatauto", "dist-info", "METADATA")
        with open(meta_path, "r", encoding="utf-8") as fh:
            meta = fh.read()
        self.assertIn("Name: wechatauto-replica", meta)
        self.assertIn("Version: 1.3.0.3", meta)
        self.assertIn("License: Apache-2.0", meta)
        self.assertIn("https://github.com/fanyuantaier/wechatauto-replica", meta)
        self.assertTrue(os.path.isfile(os.path.join(vendor, "NOTICE.md")))
        self.assertTrue(os.path.isfile(os.path.join(vendor, "UPSTREAM-README.md")))
        self.assertIn("1.3.0.3", open(os.path.join(vendor, "UPSTREAM-README.md"), encoding="utf-8").read(1200))


class DependencyReportingTest(unittest.TestCase):
    def test_missing_dependencies_lists_missing_modules_with_requirements(self):
        missing = ra.missing_dependencies(lambda name: None)
        mods = {m["module"] for m in missing}
        self.assertIn("uiautomation", mods)
        self.assertIn("win32api", mods)
        self.assertIn("cryptography", mods)
        self.assertIn("cv2", mods)
        self.assertTrue(all(m["requirement"] for m in missing))
        self.assertEqual(ra.missing_dependencies(lambda name: object()), [])

    def test_real_adapter_with_missing_deps_reports_degraded_health_without_importing_vendor(self):
        fake_missing = [{"module": "uiautomation", "requirement": "uiautomation>=2.0.18"},
                        {"module": "win32api", "requirement": "pywin32>=305"}]
        had_vendor = "wechatauto" in sys.modules
        with TempDir() as tmp, mock.patch.object(ra, "missing_dependencies", return_value=fake_missing):
            adapter = ra.RealAdapter(data_dir=tmp)
            self.assertEqual(adapter.name, "vendor")
            self.assertFalse(adapter.simulated)
            self.assertTrue(os.path.isdir(os.path.join(tmp, "wxcache")))
            self.assertTrue(os.path.isdir(os.path.join(tmp, "keys")))
            raw = adapter.health()
            self.assertIs(raw["ok"], False)
            self.assertEqual(raw["code"], "WECHAT_HELPER_ERROR")
            self.assertIn("uiautomation", raw["error"])
            self.assertIn("win32api", raw["error"])
            self.assertTrue(raw["hint"])
            self.assertEqual([m["module"] for m in raw["missingDependencies"]], ["uiautomation", "win32api"])
            self.assertEqual(raw["dependencies"], {"ok": False, "missing": ["uiautomation", "win32api"]})
            self.assertIsInstance(raw["wechatVersion"], str)
            self.assertIs(raw["loggedIn"], False)
            self.assertIsNone(raw["account"])
            self.assertEqual(raw["detail"], "dependencies_missing")
            if not had_vendor:
                self.assertNotIn("wechatauto", sys.modules, "缺依赖时不能 import 上游包")
            self.assertEqual(sorted(os.listdir(tmp)), ["keys", "wxcache"])
        # 通过服务/HTTP：health 200 + ok:false + 标准错误；发送被闸住且透传缺依赖错误码
        with TempDir() as tmp, mock.patch.object(ra, "missing_dependencies", return_value=fake_missing):
            import helper.fake_adapter  # noqa: F401
            from helper import contract as c
            from helper.app import WechatBridgeApp
            from helper.service import HelperService
            adapter = ra.RealAdapter(data_dir=os.path.join(tmp, "run"))
            service = HelperService(adapter, expected_account="wxid_bot_fixture", data_dir=os.path.join(tmp, "run"))
            app = WechatBridgeApp(service, "t" * 43)
            status, health = call(app, "GET", "/health", token="t" * 43)
            self.assertEqual(status, 200)
            self.assertIs(health["ok"], False)
            self.assertEqual(health["code"], "WECHAT_HELPER_ERROR")
            self.assertEqual(health["adapter"], "vendor")
            self.assertIs(health["simulated"], False)
            self.assertEqual(health["protocolVersion"], 1)
            norm = c.normalize_helper_health(health)
            self.assertFalse(norm["ok"])
            self.assertEqual(norm["code"], "WECHAT_HELPER_ERROR")
            status, res = call(app, "POST", "/v1/send/text", {"chatId": "filehelper", "chatType": "private",
                                                               "clientMsgId": "wcm-realmock-0001", "text": "不应发出"}, token="t" * 43)
            self.assertEqual(status, 200)
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_HELPER_ERROR")
            _, chats = call(app, "GET", "/v1/chats", token="t" * 43)
            self.assertEqual(chats["code"], "WECHAT_HELPER_ERROR")


class IdCodecTest(unittest.TestCase):
    def test_msg_id_roundtrip_and_tamper(self):
        mid = ra.encode_real_msg_id("wxid_friend_fixture", "message__message_0.db", 42)
        self.assertTrue(mid.startswith("wm1."))
        self.assertRegex(mid, r"^[A-Za-z0-9._-]+$")
        self.assertEqual(ra.decode_real_msg_id(mid), ("wxid_friend_fixture", "message__message_0.db", 42))
        self.assertEqual(ra.encode_real_msg_id("wxid_friend_fixture", "message__message_0.db", 42), mid)
        for bad in ("", "wm1.", "wm1.!!!!", "xx1.abc", None, 42, "wm1." + "eyJ4IjoxfQ"):
            self.assertIsNone(ra.decode_real_msg_id(bad), bad)

    def test_media_id_roundtrip(self):
        mid = ra.encode_real_media_id("voice", "message__message_2.db", 7, 0)
        self.assertEqual(ra.decode_real_media_id(mid), ("voice", "message__message_2.db", 7, 0))
        for bad in ("", "md1.", None, "wm1.abc", "md1." + "WzFd"):
            self.assertIsNone(ra.decode_real_media_id(bad), bad)

    def test_cursor_roundtrip_and_invalid(self):
        from helper.errors import HelperError
        cur = ra.encode_real_cursor(123, "message__message_0.db", 9)
        self.assertTrue(cur.startswith("wc1."))
        self.assertEqual(ra.decode_real_cursor(cur), (123, "message__message_0.db", 9))
        for bad in ("", "garbage", None, 123, "wc1.!!!!", cur[:-3]):
            with self.subTest(bad=bad):
                with self.assertRaises(HelperError) as ctx:
                    ra.decode_real_cursor(bad)
                self.assertEqual(ctx.exception.code, "WECHAT_NOT_FOUND")

    def test_feed_to_moment_mapping(self):
        feed = {"id": 987654321, "tid": "fallback", "username": "wxid_friend_fixture", "nickname": "朋友",
                "text": "今天天气不错", "create_time": 1800000010, "images": [{"md5": "a" * 32, "size": 123, "width": 10, "height": 20}],
                "likes": [{"username": "wxid_bot_fixture", "nickname": "小助手"}],
                "comments": [{"id": 55, "username": "wxid_other_fixture", "nickname": "路人", "content": "确实", "create_time": 1800000020}]}
        m = ra.RealAdapter._feed_to_moment(feed, "wxid_bot_fixture", 0)
        self.assertEqual(m["momentId"], "987654321")
        self.assertEqual(m["authorId"], "wxid_friend_fixture")
        self.assertEqual(m["authorName"], "朋友")
        self.assertEqual(m["text"], "今天天气不错")
        self.assertEqual(m["timestamp"], 1800000010000)
        self.assertEqual(m["likeCount"], 1)
        self.assertTrue(m["likedByMe"])
        self.assertEqual(m["media"][0]["mediaId"], "a" * 32)
        self.assertEqual((m["media"][0]["width"], m["media"][0]["height"]), (10, 20))
        self.assertEqual(m["comments"][0], {"commentId": "55", "authorId": "wxid_other_fixture", "authorName": "路人",
                                             "text": "确实", "timestamp": 1800000020000})
        m2 = ra.RealAdapter._feed_to_moment({"tid": "t1", "username": "u", "text": "x", "likes": [], "comments": [], "images": []}, "me", 3)
        self.assertEqual(m2["momentId"], "t1")
        self.assertFalse(m2["likedByMe"])
        self.assertEqual(m2["media"], [])


class ProbeStaticTest(unittest.TestCase):
    def test_probe_send_refuses_non_filehelper_target_before_touching_adapter(self):
        import probe
        r = probe._send(SimpleNamespace(target="wxid_owner_fixture", expected_account=None))
        self.assertEqual(r["code"], "PROBE_TARGET_FORBIDDEN")
        r = probe._send(SimpleNamespace(target="filehelper", expected_account=None))
        self.assertEqual(r["code"], "PROBE_NEEDS_EXPECTED_ACCOUNT")

    def test_probe_self_check_is_readonly_and_reports_dependencies(self):
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8")
        proc = subprocess.run([sys.executable, os.path.join(HELPER_ROOT, "probe.py"), "--self-check"],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["probe"], "self-check")
        self.assertFalse(data["writesWeChat"])
        self.assertTrue(data["vendorManifestPresent"])
        self.assertEqual(data["supportedWechatVersion"], "4.2.0.53")
        self.assertIsInstance(data["wechatVersion"], str)
        self.assertIsInstance(data["dependenciesOk"], bool)
        self.assertIsInstance(data["missingDependencies"], list)
        if data["dependenciesOk"]:
            self.assertEqual(data["missingDependencies"], [])
            self.assertIsInstance(data["weChatProcessCount"], int)


SELF_ID = "wxid_bot_fixture"
OWNER_ID = "wxid_owner_fixture"


class _FakeDB:
    """只读假库：形状对齐 vendor WeChatDB.get_messages / get_new_messages / get_self_info。"""

    def __init__(self, *, self_id=SELF_ID, messages=None, new_messages=None, new_script=None):
        self.self_id = self_id
        self.messages = list(messages or [])      # 倒序（新→旧）
        self.new_messages = list(new_messages or [])
        # 可选脚本：每次 get_new_messages 依次弹出下一个结果（用尽后回落到 new_messages）
        self.new_script = list(new_script or [])
        self.new_calls = 0

    def get_self_info(self):
        return {"username": self.self_id, "nick_name": "小助手", "remark": ""}

    def nickname_map(self):
        return {OWNER_ID: "主人", "filehelper": "文件传输助手"}

    def get_nickname(self, user):
        return self.nickname_map().get(user, user)

    def get_sessions(self, limit=200):
        return [{"username": OWNER_ID, "unread": 0, "last_time": 1790000000}]

    def get_messages(self, user, limit=20, offset=0):
        return self.messages[offset:offset + limit]

    def get_new_messages(self, user, since_seq=0, limit=200):
        self.new_calls += 1
        if self.new_script:
            return list(self.new_script.pop(0)[:limit])
        return list(self.new_messages[:limit])


def _row(local_id, *, sender, type_="文本", content="hi", seq=None, shard="message__message_0.db", created=None):
    return {"local_id": local_id, "type": type_, "sender_username": sender, "content": content,
            "create_time": created if created is not None else 1790000000 + local_id,
            "sort_seq": seq if seq is not None else 1790000000000 + local_id, "shard": shard}


def _adapter(tmp):
    with mock.patch.object(ra, "missing_dependencies", return_value=[]):
        return ra.RealAdapter(data_dir=tmp)


class RealAdapterSendConfirmTest(unittest.TestCase):
    """S8 真机根因回归：vendor verify 的 sender_id==2 假设不成立时，改由本地库回读确认。"""

    def test_outgoing_text_normalization_is_minimal(self):
        n = ra._normalize_outgoing_text
        self.assertEqual(n("a\r\nb\r\n"), "a\nb")
        self.assertEqual(n(" a \n"), " a")
        self.assertNotEqual(n("abc"), n("ABC"))
        self.assertNotEqual(n("abc"), n("abc!"))
        self.assertEqual(n(None), "")

    def test_quote_send_stays_feature_disabled_with_actionable_hint(self):
        """S8 真机缺陷 A：不放宽真实适配层语义；引用发送仍 FEATURE_DISABLED，hint 明确让模型不要传 quoteMessageId。"""
        with TempDir() as tmp:
            a = _adapter(tmp)
            res = a.send_text(chat_id="filehelper", chat_type="private", text="不应发送",
                              quote_message_id="q-1", client_msg_id="cid-quote")
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_FEATURE_DISABLED")
            self.assertIn("引用", res["error"])
            self.assertIn("不要传 quoteMessageId", res["hint"])
            self.assertIn("纯文字", res["hint"])
            self.assertIsNone(a._gui, "引用分支在碰 GUI 之前就拒绝（未发出任何气泡）")

    def test_find_sent_ids_matches_self_by_username_not_rowid_and_requires_exact_text(self):
        with TempDir() as tmp:
            a = _adapter(tmp)
            db = _FakeDB(new_messages=[
                # 旧消息（水位内）不算
                _row(1, sender=SELF_ID, content="探测文案", seq=100),
                # 别人发的不算（即使正文相同）
                _row(2, sender=OWNER_ID, content="探测文案", seq=200),
                # 自己发的但正文不同不算
                _row(3, sender=SELF_ID, content="探测文案（改）", seq=201),
                # 自己发的、正文只有尾部空白差异 → 归一后相等，算
                _row(4, sender=SELF_ID, content="探测文案\r\n", seq=202, shard="message__message_1.db"),
            ])
            ids = a._find_sent_ids(db, None, OWNER_ID, 100, kind="text", expected_text="探测文案", timeout=0)
            self.assertEqual(len(ids), 1)
            parsed = ra.decode_real_msg_id(ids[0])
            self.assertEqual(parsed, (OWNER_ID, "message__message_1.db", 4))
            # 空/缺失正文期望一律不命中
            self.assertEqual(a._find_sent_ids(db, None, OWNER_ID, 100, kind="text", expected_text="", timeout=0), [])
            self.assertEqual(a._find_sent_ids(db, None, OWNER_ID, 100, kind="text", expected_text=None, timeout=0), [])
            # 自己没有 username → 不猜、不命中
            db2 = _FakeDB(self_id="", new_messages=[_row(5, sender=SELF_ID, content="探测文案", seq=300)])
            a._self_info = {}
            self.assertEqual(a._find_sent_ids(db2, None, OWNER_ID, 100, kind="text", expected_text="探测文案", timeout=0), [])

    def test_find_sent_ids_polls_until_row_appears(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_POLL_SEC", 0.01):
            a = _adapter(tmp)
            db = _FakeDB()
            calls = {"n": 0}
            real_get = db.get_new_messages

            def flaky_get(user, since_seq=0, limit=200):
                calls["n"] += 1
                if calls["n"] < 3:
                    return []
                return [_row(9, sender=SELF_ID, content="后到的", seq=500)]

            db.get_new_messages = flaky_get
            ids = a._find_sent_ids(db, None, OWNER_ID, 100, kind="text", expected_text="后到的", timeout=2.0)
            self.assertEqual(len(ids), 1)
            self.assertEqual(calls["n"], 3)
            # 一直读不到 → 到时返回 []（调用方报 UNKNOWN），不会无限等
            db.new_messages = []
            db.get_new_messages = lambda *args, **kw: []
            t0 = ra.time.monotonic()
            self.assertEqual(a._find_sent_ids(db, None, OWNER_ID, 100, kind="text", expected_text="没有", timeout=0.1), [])
            self.assertLess(ra.time.monotonic() - t0, 3.0)

    def test_uncertain_vendor_failure_is_confirmed_only_by_local_db_row(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            resp = {"status": "失败", "message": "已尝试发送但结果未确认，为避免重复发送不再自动重试"}
            db_hit = _FakeDB(new_messages=[_row(7, sender=SELF_ID, content="真实发送的文案", seq=700)])
            res = a._classify_vendor_response(None, db_hit, resp, OWNER_ID, 600, kind="text", expected_text="真实发送的文案")
            self.assertIs(res["ok"], True)
            self.assertEqual(res["channel"], "uia")
            self.assertIs(res["foregroundTouched"], True)
            self.assertEqual(len(res["messageIds"]), 1)
            self.assertEqual(ra.decode_real_msg_id(res["messageIds"][0]), (OWNER_ID, "message__message_0.db", 7))
            # 库里只有别人发的/正文不同 → 仍 UNKNOWN，不谎报成功
            for rows in ([], [_row(8, sender=OWNER_ID, content="真实发送的文案", seq=700)],
                         [_row(8, sender=SELF_ID, content="真实发送的文案2", seq=700)],
                         [_row(8, sender=SELF_ID, content="真实发送的文案", seq=500)]):
                res2 = a._classify_vendor_response(None, _FakeDB(new_messages=rows), resp, OWNER_ID, 600,
                                                    kind="text", expected_text="真实发送的文案")
                self.assertIs(res2["ok"], False)
                self.assertEqual(res2["code"], "WECHAT_SEND_UNKNOWN")
                self.assertEqual((res2["channel"], res2["foregroundTouched"]), ("uia", True))

    def test_vendor_success_without_db_row_is_still_unknown(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            resp = {"status": "成功", "message": "消息已发送"}
            res = a._classify_vendor_response(None, _FakeDB(), resp, OWNER_ID, 600, kind="text", expected_text="刚发的")
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual((res["channel"], res["foregroundTouched"]), ("uia", True))
            db = _FakeDB(new_messages=[_row(11, sender=SELF_ID, content="刚发的", seq=800)])
            res2 = a._classify_vendor_response(None, db, resp, OWNER_ID, 600, kind="text", expected_text="刚发的")
            self.assertIs(res2["ok"], True)
            self.assertEqual(len(res2["messageIds"]), 1)

    def test_send_text_calls_vendor_without_its_broken_verify_and_confirms_via_our_db(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.5), mock.patch.object(ra, "SEND_VERIFY_POLL_SEC", 0.01):
            a = _adapter(tmp)
            db = _FakeDB(messages=[{"sort_seq": 100, "shard": "message__message_0.db", "local_id": 1,
                                    "type": "文本", "sender_username": OWNER_ID, "content": "旧消息", "create_time": 1}],
                          # 落库是异步的：vendor 返回时库里还没有，下一次回读扫描才出现新行
                          new_script=[[], [_row(2, sender=SELF_ID, content="GENZAI 探测", seq=200)]])
            a._db = db
            gui_calls = []

            class _Gui:
                def send_msg(self, text, who=None, verify=False):
                    gui_calls.append({"text": text, "who": who, "verify": verify})
                    return {"status": "成功", "message": "消息已发送"}

                def release_foreground(self):
                    gui_calls.append({"released": True})

            a._gui = _Gui()
            a._vendor = SimpleNamespace()
            res = a.send_text(chat_id="filehelper", chat_type="private", text="GENZAI 探测",
                              quote_message_id=None, client_msg_id="cid-1")
            self.assertIs(res["ok"], True, res)
            self.assertEqual(len(res["messageIds"]), 1)
            self.assertEqual((res["channel"], res["foregroundTouched"]), ("uia", True))
            self.assertEqual(gui_calls[0], {"text": "GENZAI 探测", "who": "文件传输助手", "verify": False})
            self.assertTrue(any(c.get("released") for c in gui_calls))
            self.assertEqual(db.new_calls, 2, "首轮回读空 → 轮询一次后命中（同一次发送内确认，不触发重试）")

    def test_send_text_vendor_exception_confirmed_by_db_otherwise_unknown(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            db = _FakeDB(messages=[{"sort_seq": 100, "shard": "m", "local_id": 1, "type": "文本",
                                    "sender_username": OWNER_ID, "content": "旧", "create_time": 1}])
            a._db = db
            a._vendor = SimpleNamespace()

            class _BadGui:
                def send_msg(self, text, who=None, verify=False):
                    raise RuntimeError("boom")

                def release_foreground(self):
                    pass

            a._gui = _BadGui()
            res = a.send_text(chat_id="filehelper", chat_type="private", text="发一半炸了",
                              quote_message_id=None, client_msg_id="cid-2")
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            db.new_messages = [_row(2, sender=SELF_ID, content="发一半炸了", seq=200)]
            res2 = a.send_text(chat_id="filehelper", chat_type="private", text="发一半炸了",
                              quote_message_id=None, client_msg_id="cid-3")
            self.assertIs(res2["ok"], True)
            self.assertEqual(len(res2["messageIds"]), 1)

    @staticmethod
    def _send_gui(sends, responses):
        """假 GUI：按 responses 依次返回（dict）或抛出（Exception）；记录每次 send_msg 参数。"""
        class _Gui:
            def send_msg(self, text, who=None, verify=False):
                sends.append({"text": text, "who": who, "verify": verify})
                item = responses[len(sends) - 1] if len(sends) - 1 < len(responses) else responses[-1]
                if isinstance(item, Exception):
                    raise item
                return item

            def release_foreground(self):
                pass

        return _Gui()

    def test_vendor_success_with_no_new_self_row_retries_once_and_confirms(self):
        """S8 阶段2B：vendor 报成功但 8s 回读后库里没有任何新 self 行 → 有界重试一次；第二次回读到才成功。"""
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            old = {"sort_seq": 100, "shard": "message__message_0.db", "local_id": 1, "type": "文本",
                   "sender_username": OWNER_ID, "content": "旧消息", "create_time": 1}
            # 第 1 次发送的回读：没有新 self 行；第 2 次发送的回读：出现同文新行
            db = _FakeDB(messages=[old], new_script=[[], [_row(2, sender=SELF_ID, content="重试后的文案", seq=300)]])
            a._db = db
            a._vendor = SimpleNamespace()
            sends = []
            a._gui = self._send_gui(sends, [{"status": "成功", "message": "消息已发送"}, {"status": "成功", "message": "消息已发送"}])
            res = a.send_text(chat_id="OWNER", chat_type="private", text="重试后的文案",
                              quote_message_id=None, client_msg_id="cid-retry-1")
            self.assertIs(res["ok"], True, res)
            self.assertEqual(len(sends), 2, "无任何新 self 行 → 仅自动重试一次")
            self.assertTrue(all(s["text"] == "重试后的文案" and s["verify"] is False for s in sends))
            self.assertEqual(len(res["messageIds"]), 1)
            self.assertEqual(ra.decode_real_msg_id(res["messageIds"][0]), ("OWNER", "message__message_0.db", 2))
            self.assertEqual(db.new_calls, 2, "每轮只读一次（timeout=0）")

    def test_vendor_success_with_new_self_row_but_wrong_text_never_retries(self):
        """库里已经多了一条自己发的新行（哪怕正文对不上）→ 可能已发/内容异常，绝不盲重试；仍 UNKNOWN。"""
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            old = {"sort_seq": 100, "shard": "message__message_0.db", "local_id": 1, "type": "文本",
                   "sender_username": OWNER_ID, "content": "旧消息", "create_time": 1}
            db = _FakeDB(messages=[old], new_messages=[_row(5, sender=SELF_ID, content="别的文案/被改过", seq=200)])
            a._db = db
            a._vendor = SimpleNamespace()
            sends = []
            a._gui = self._send_gui(sends, [{"status": "成功", "message": "消息已发送"}])
            res = a.send_text(chat_id="OWNER", chat_type="private", text="应该发的文案",
                              quote_message_id=None, client_msg_id="cid-noretry-1")
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual(len(sends), 1, "有新 self 行但正文不符：不得重试")

    def test_retry_also_fails_stays_unknown_and_bounded_to_one_retry(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            old = {"sort_seq": 100, "shard": "message__message_0.db", "local_id": 1, "type": "文本",
                   "sender_username": OWNER_ID, "content": "旧消息", "create_time": 1}
            db = _FakeDB(messages=[old])   # 一直没有任何新行
            a._db = db
            a._vendor = SimpleNamespace()
            sends = []
            a._gui = self._send_gui(sends, [{"status": "成功", "message": "消息已发送"}])
            res = a.send_text(chat_id="OWNER", chat_type="private", text="两次都没落地",
                              quote_message_id=None, client_msg_id="cid-retry-fail")
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual(len(sends), 2, "总共 1 次首发 + 至多 1 次重试，绝不无限重试")
            self.assertEqual(db.new_calls, 2)

    def test_attempted_uncertain_without_any_new_self_row_retries_once(self):
        """vendor 报「已尝试发送但结果未确认」且回读后没有任何新 self 行（确实没落地）→ 同样只重试一次。"""
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            old = {"sort_seq": 100, "shard": "message__message_0.db", "local_id": 1, "type": "文本",
                   "sender_username": OWNER_ID, "content": "旧消息", "create_time": 1}
            db = _FakeDB(messages=[old], new_script=[[], [_row(6, sender=SELF_ID, content="不确定后重试", seq=400)]])
            a._db = db
            a._vendor = SimpleNamespace()
            sends = []
            a._gui = self._send_gui(sends, [
                {"status": "失败", "message": "已尝试发送但结果未确认，为避免重复发送不再自动重试"},
                {"status": "成功", "message": "消息已发送"},
            ])
            res = a.send_text(chat_id="OWNER", chat_type="private", text="不确定后重试",
                              quote_message_id=None, client_msg_id="cid-uncertain-retry")
            self.assertIs(res["ok"], True, res)
            self.assertEqual(len(sends), 2)
            self.assertEqual(ra.decode_real_msg_id(res["messageIds"][0])[2], 6)

    def test_vendor_exception_never_auto_retries_even_with_no_new_rows(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            a = _adapter(tmp)
            old = {"sort_seq": 100, "shard": "m", "local_id": 1, "type": "文本",
                   "sender_username": OWNER_ID, "content": "旧", "create_time": 1}
            a._db = _FakeDB(messages=[old])
            a._vendor = SimpleNamespace()
            sends = []
            a._gui = self._send_gui(sends, [RuntimeError("uia boom")])
            res = a.send_text(chat_id="OWNER", chat_type="private", text="异常不重试",
                              quote_message_id=None, client_msg_id="cid-exc-noretry")
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            self.assertEqual(len(sends), 1, "通道抛异常（可能已发出）一律不自动重发")

    def test_send_diag_log_is_sanitized_and_distinguishes_new_self_rows_from_match(self):
        with TempDir() as tmp, mock.patch.object(ra, "SEND_VERIFY_TIMEOUT_SEC", 0.0):
            stream = io.StringIO()
            logger = logging.getLogger("genzai-s8-send-diag-test")
            logger.handlers[:] = [logging.StreamHandler(stream)]
            logger.setLevel(logging.INFO)
            logger.propagate = False
            with mock.patch.object(ra, "missing_dependencies", return_value=[]):
                a = ra.RealAdapter(data_dir=tmp, logger=logger)
            old = {"sort_seq": 100, "shard": "message__message_0.db", "local_id": 1, "type": "文本",
                   "sender_username": OWNER_ID, "content": "旧消息", "create_time": 1}
            body_marker = "绝密正文BODY-MARKER"
            db = _FakeDB(messages=[old], new_messages=[_row(5, sender=SELF_ID, content="别的文案", seq=200)])
            a._db = db
            a._vendor = SimpleNamespace()
            sends = []
            # vendor 的 message 里故意带正文，验证日志不会把它写出去
            a._gui = self._send_gui(sends, [{"status": "成功", "message": f"消息已发送：{body_marker}"}])
            res = a.send_text(chat_id="filehelper", chat_type="private", text=body_marker,
                              quote_message_id=None, client_msg_id="cid-diag-1")
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
            logs = stream.getvalue()
            self.assertIn("send diag kind=text", logs)
            self.assertIn("vendorStatusKind=成功", logs)
            self.assertIn("vendorCategory=success", logs)
            self.assertIn("vendorMessageLen=", logs)
            self.assertIn("beforeSeq=100", logs)
            self.assertIn("scanOk=True", logs)
            self.assertIn("newSelfRows=1", logs)
            self.assertIn("newSelfTextRows=1", logs)
            self.assertIn("matched=0", logs)
            self.assertIn("retryPlanned=False", logs)
            self.assertIn("finalCode=WECHAT_SEND_UNKNOWN", logs)
            self.assertIn("chat=fil***er", logs)
            self.assertNotIn(body_marker, logs, "诊断日志不得含正文（vendor message / 待发文本）")
            self.assertNotIn("消息已发送", logs, "vendor message 原文不入日志，只留类别与长度")
            self.assertNotIn(OWNER_ID, logs)


class RealAdapterFirstPageScanTest(unittest.TestCase):
    """S8：最近一大段全是自己发的/不可入站类型时，首拉仍要往下翻到真正的入站消息。"""

    def _adapter_with_rows(self, tmp, rows):
        a = _adapter(tmp)
        a._db = _FakeDB(messages=rows)   # 倒序（新→旧）
        return a

    def test_first_page_skips_long_run_of_self_sent_rows(self):
        with TempDir() as tmp:
            inbound = [_row(100 + i, sender=OWNER_ID, content=f"主人第{i}条", seq=1790000000000 + 100 + i) for i in range(1, 6)]
            self_rows = [_row(200 + i, sender=SELF_ID, content=f"自己第{i}条", seq=1790000000000 + 200 + i) for i in range(1, 251)]
            rows = list(reversed(self_rows)) + list(reversed(inbound))   # 最新→最旧：250 条自己 + 5 条主人
            a = self._adapter_with_rows(tmp, rows)
            page = a.get_messages_page(OWNER_ID, since=None, before=None, limit=3)
            msgs = page["messages"]
            self.assertEqual(len(msgs), 3)
            self.assertEqual([m["text"] for m in msgs], ["主人第3条", "主人第4条", "主人第5条"])
            self.assertTrue(all(m["senderId"] == OWNER_ID for m in msgs))
            self.assertTrue(all(m["senderName"] == "主人" for m in msgs))
            self.assertIs(page["hasMore"], True)
            # 游标仍指向会话最新一行（自己发的那条），后续 since 轮询不会重读旧消息
            self.assertEqual(ra.decode_real_cursor(page["nextCursor"])[:1], (1790000000000 + 450,))

    def test_first_page_has_more_boundary_and_all_self_chat_is_empty(self):
        with TempDir() as tmp:
            inbound = [_row(100 + i, sender=OWNER_ID, content=f"主人第{i}条", seq=1790000000000 + 100 + i) for i in range(1, 4)]
            a = self._adapter_with_rows(tmp, list(reversed(inbound)))
            page = a.get_messages_page(OWNER_ID, since=None, before=None, limit=3)
            self.assertEqual(len(page["messages"]), 3)
            self.assertIs(page["hasMore"], False, "恰好 limit 条入站且无更早消息时 hasMore 应为 False")
            page2 = a.get_messages_page(OWNER_ID, since=None, before=None, limit=2)
            self.assertEqual([m["text"] for m in page2["messages"]], ["主人第2条", "主人第3条"])
            self.assertIs(page2["hasMore"], True)
            # filehelper 这种只有自己发的消息：入站就是 0 条（契约：自己发的不算入站）
            self_rows = [_row(200 + i, sender=SELF_ID, type_="文本", content="自己", seq=1790000000000 + 200 + i) for i in range(1, 4)]
            a2 = self._adapter_with_rows(tmp, list(reversed(self_rows)))
            page3 = a2.get_messages_page(OWNER_ID, since=None, before=None, limit=10)
            self.assertEqual(page3["messages"], [])
            self.assertIs(page3["hasMore"], False)

    def test_first_page_skips_unsupported_types_and_media_rows_are_mapped(self):
        with TempDir() as tmp:
            rows = [
                _row(305, sender=OWNER_ID, type_="系统消息", content="[系统消息]", seq=1790000000305),
                _row(304, sender=OWNER_ID, type_="图片", content="[图片]", seq=1790000000304),
                _row(303, sender=SELF_ID, type_="文本", content="自己", seq=1790000000303),
                _row(302, sender=OWNER_ID, type_="文本", content="你好", seq=1790000000302),
            ]
            a = self._adapter_with_rows(tmp, rows)
            page = a.get_messages_page(OWNER_ID, since=None, before=None, limit=5)
            self.assertEqual([m["text"] for m in page["messages"]], ["你好", ""])
            self.assertEqual(page["messages"][1]["media"][0]["type"], "image")
            self.assertTrue(ra.decode_real_media_id(page["messages"][1]["media"][0]["mediaId"]))
            self.assertIs(page["hasMore"], False)

    def test_self_sent_diag_counts_only_own_rows_and_reports_expected_text_match(self):
        with TempDir() as tmp:
            rows = [
                _row(30, sender=OWNER_ID, type_="文本", content="探测文案", seq=1790000000030),
                _row(29, sender=SELF_ID, type_="文本", content="探测文案\r\n", seq=1790000000029),
                _row(28, sender=SELF_ID, type_="图片", content="[图片]", seq=1790000000028),
            ]
            a = self._adapter_with_rows(tmp, rows)
            diag = a.recent_self_sent_diag("filehelper", expected_text="探测文案", limit=3)
            self.assertEqual(diag["sampled"], 3)
            self.assertEqual(diag["count"], 2)
            self.assertEqual(diag["textCount"], 1)
            self.assertEqual(diag["mediaCount"], 1)
            self.assertIs(diag["textMatchesExpected"], True)
            self.assertEqual(diag["latest"]["type"], "text")
            self.assertIs(diag["latest"]["msgIdPresent"], True)
            self.assertIs(diag["latest"]["isExpectedText"], True)
            self.assertEqual(diag["latest"]["timestamp"], (1790000000 + 29) * 1000)
            self.assertNotIn("探测文案", json.dumps(diag, ensure_ascii=False), "诊断输出不得带正文")
            # 期望正文对不上 → 如实 False
            diag2 = a.recent_self_sent_diag("filehelper", expected_text="别的文本", limit=3)
            self.assertIs(diag2["textMatchesExpected"], False)
            # 没有自己发的行 → count=0、latest=None
            a2 = self._adapter_with_rows(tmp, [_row(31, sender=OWNER_ID, type_="文本", content="主人消息", seq=1790000000031)])
            diag3 = a2.recent_self_sent_diag("filehelper", expected_text="x", limit=3)
            self.assertEqual((diag3["count"], diag3["latest"]), (0, None))


class RealAdapterHealthConcurrencyTest(unittest.TestCase):
    """S8 真机缺陷 B 的 helper 侧配合：发送长时间持锁时，/health 不得被同一把适配层锁卡住。"""

    def test_health_does_not_block_on_adapter_lock_after_db_ready(self):
        with TempDir() as tmp:
            a = _adapter(tmp)
            a._db = SimpleNamespace(wxid="wxid_bot_fixture")
            a._self_info = {"username": "wxid_bot_fixture", "nick_name": "小助手", "remark": ""}
            probe_info = {"wechatVersion": "4.2.0.53", "running": True, "mainWindowFound": True,
                          "loginWindowFound": False, "versionSource": "file-version"}
            results, errors = [], []
            with mock.patch.object(ra, "probe_wechat", return_value=probe_info):
                a._lock.acquire()  # 模拟 send_text 正在长时间持有适配层锁（vendor UIA 发送中）
                try:
                    def run():
                        try:
                            results.append(a.health())
                        except Exception as exc:  # noqa: BLE001
                            errors.append(exc)

                    t = threading.Thread(target=run, daemon=True)
                    t.start()
                    t.join(1.5)
                    self.assertFalse(t.is_alive(), "health() 在发送持锁期间不得阻塞在适配器锁上（否则 Node 探活会超时并杀小助手）")
                finally:
                    a._lock.release()
            self.assertEqual(errors, [])
            self.assertEqual(len(results), 1)
            self.assertIs(results[0]["loggedIn"], True)
            self.assertEqual(results[0]["account"]["id"], "wxid_bot_fixture")
            self.assertEqual(results[0]["wechatVersion"], "4.2.0.53")

    def test_health_still_waits_for_lock_during_first_db_init(self):
        """负例：DB 还没就绪时 health 仍走加锁初始化（不能绕过正在初始化的 DB）。"""
        with TempDir() as tmp:
            a = _adapter(tmp)
            self.assertIsNone(a._db)
            probe_info = {"wechatVersion": "4.2.0.53", "running": True, "mainWindowFound": True,
                          "loginWindowFound": False, "versionSource": "file-version"}
            results = []
            with mock.patch.object(ra, "probe_wechat", return_value=probe_info):
                a._lock.acquire()
                try:
                    def run():
                        results.append(a.health())

                    t = threading.Thread(target=run, daemon=True)
                    t.start()
                    t.join(0.4)
                    self.assertTrue(t.is_alive(), "DB 未就绪时 health 应等待初始化锁（不被快路径绕过）")
                    a._db = SimpleNamespace(wxid="wxid_bot_fixture")
                    a._self_info = {"username": "wxid_bot_fixture", "nick_name": "小助手", "remark": ""}
                finally:
                    a._lock.release()
                t.join(1.5)
            self.assertEqual(len(results), 1)
            self.assertIs(results[0]["loggedIn"], True)


PNG_HEAD = b"\x89PNG\r\n\x1a\n" + b"\x00" * 40
SILK_HEAD = b"#!SILK_V3" + b"\x00" * 16


class RealAdapterMediaFetchTest(unittest.TestCase):
    """S8 阶段2D：入站图片/表情先读本机缓存，缓存没有才走 vendor 界面拉取原件；失败如实报错、不谎报。"""

    def _make(self, tmp, downloader_cls, name):
        stream = io.StringIO()
        logger = logging.getLogger(name)
        logger.handlers[:] = [logging.StreamHandler(stream)]
        logger.setLevel(logging.INFO)
        logger.propagate = False
        with mock.patch.object(ra, "missing_dependencies", return_value=[]):
            a = ra.RealAdapter(data_dir=tmp, logger=logger)
        a._vendor = SimpleNamespace(MediaDownloader=downloader_cls)
        a._db = _FakeDB()
        return a, stream

    @staticmethod
    def _write(path, data):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(data)
        return path

    def test_local_cache_hit_does_not_touch_ui(self):
        with TempDir() as tmp:
            calls = {"local": 0, "orig": 0}

            class DL:
                def __init__(self, db, save_dir=None):
                    self.save_dir = save_dir

                def download_image(self, user, local_id, save_dir=None, shard=None):
                    calls["local"] += 1
                    return RealAdapterMediaFetchTest._write(os.path.join(save_dir, "cached.png"), PNG_HEAD)

                def download_image_original(self, *args, **kwargs):
                    calls["orig"] += 1
                    raise AssertionError("local cache hit must not touch UI fallback")

            a, stream = self._make(tmp, DL, "genzai-s8-media-local")
            dest = os.path.join(tmp, "media")
            res = a.fetch_media(ra.encode_real_msg_id(OWNER_ID, "message__message_0.db", 79),
                                ra.encode_real_media_id("image", "message__message_0.db", 79), dest)
            self.assertEqual(calls, {"local": 1, "orig": 0})
            self.assertEqual(res["type"], "image")
            self.assertEqual(res["mime"], "image/png")
            self.assertEqual(res["sizeBytes"], len(PNG_HEAD))
            self.assertTrue(res["path"].startswith(dest))
            self.assertIn("width", res)
            self.assertIn("height", res)
            logs = stream.getvalue()
            self.assertIn("media diag kind=image", logs)
            self.assertIn("channel=local-cache", logs)
            self.assertIn("uiTouched=False", logs)
            self.assertIn("localCache=hit", logs)
            self.assertIn("uiFallback=not-needed", logs)
            self.assertIn("result=ok", logs)
            self.assertNotIn(res["path"], logs)
            self.assertNotIn(OWNER_ID, logs)

    def test_local_miss_falls_back_to_ui_original_and_returns_file(self):
        with TempDir() as tmp:
            calls = {"local": 0, "orig": []}

            class DL:
                def __init__(self, db, save_dir=None):
                    self.save_dir = save_dir

                def download_image(self, user, local_id, save_dir=None, shard=None):
                    calls["local"] += 1
                    return None

                def download_image_original(self, user, local_id, save_dir=None, **kw):
                    calls["orig"].append({"user": user, "local_id": local_id, "save_dir": save_dir, **kw})
                    return RealAdapterMediaFetchTest._write(os.path.join(save_dir, "orig.png"), PNG_HEAD)

            a, stream = self._make(tmp, DL, "genzai-s8-media-ui")
            dest = os.path.join(tmp, "media")
            res = a.fetch_media(ra.encode_real_msg_id(OWNER_ID, "message__message_0.db", 79),
                                ra.encode_real_media_id("image", "message__message_0.db", 79), dest)
            self.assertEqual(calls["local"], 1)
            self.assertEqual(len(calls["orig"]), 1)
            call = calls["orig"][0]
            self.assertEqual((call["user"], call["local_id"]), (OWNER_ID, 79))
            self.assertEqual(call["save_dir"], dest)
            self.assertEqual(call["timeout"], ra.MEDIA_UI_FETCH_TIMEOUT_SEC)
            self.assertEqual(call["chat_name"], "主人")
            self.assertEqual(call["shard"], "message__message_0.db")
            self.assertEqual(res["type"], "image")
            self.assertEqual(res["mime"], "image/png")
            self.assertEqual(res["sizeBytes"], len(PNG_HEAD))
            self.assertTrue(res["path"].startswith(dest))
            logs = stream.getvalue()
            self.assertIn("channel=vendor-ui-original", logs)
            self.assertIn("uiTouched=True", logs)
            self.assertIn("localCache=miss", logs)
            self.assertIn("uiFallback=hit", logs)
            self.assertIn("result=ok", logs)
            self.assertNotIn(res["path"], logs)
            self.assertNotIn(OWNER_ID, logs)

    def test_fallback_none_reports_not_found_not_success(self):
        with TempDir() as tmp:
            class DL:
                def __init__(self, db, save_dir=None):
                    pass

                def download_image(self, *args, **kwargs):
                    return None

                def download_image_original(self, *args, **kwargs):
                    return None

            a, stream = self._make(tmp, DL, "genzai-s8-media-none")
            with self.assertRaises(HelperError) as ctx:
                a.fetch_media(ra.encode_real_msg_id(OWNER_ID, "message__message_0.db", 79),
                              ra.encode_real_media_id("image", "message__message_0.db", 79), os.path.join(tmp, "media"))
            self.assertEqual(ctx.exception.code, "WECHAT_NOT_FOUND")
            logs = stream.getvalue()
            self.assertIn("channel=none", logs)
            self.assertIn("uiTouched=True", logs)
            self.assertIn("uiFallback=none", logs)
            self.assertIn("result=error", logs)
            self.assertIn("code=WECHAT_NOT_FOUND", logs)

    def test_fallback_exception_reports_helper_error(self):
        with TempDir() as tmp:
            class DL:
                def __init__(self, db, save_dir=None):
                    pass

                def download_image(self, *args, **kwargs):
                    return None

                def download_image_original(self, *args, **kwargs):
                    raise RuntimeError("uia failed")

            a, stream = self._make(tmp, DL, "genzai-s8-media-err")
            with self.assertRaises(HelperError) as ctx:
                a.fetch_media(ra.encode_real_msg_id(OWNER_ID, "message__message_0.db", 79),
                              ra.encode_real_media_id("image", "message__message_0.db", 79), os.path.join(tmp, "media"))
            self.assertEqual(ctx.exception.code, "WECHAT_HELPER_ERROR")
            logs = stream.getvalue()
            self.assertIn("channel=none", logs)
            self.assertIn("uiFallback=error:RuntimeError", logs)
            self.assertIn("result=error", logs)
            self.assertIn("code=WECHAT_HELPER_ERROR", logs)

    def test_local_exception_still_tries_ui_fallback(self):
        with TempDir() as tmp:
            class DL:
                def __init__(self, db, save_dir=None):
                    pass

                def download_image(self, *args, **kwargs):
                    raise ValueError("decrypt key not ready")

                def download_image_original(self, user, local_id, save_dir=None, **kw):
                    return RealAdapterMediaFetchTest._write(os.path.join(save_dir, "orig2.png"), PNG_HEAD)

            a, stream = self._make(tmp, DL, "genzai-s8-media-localerr")
            res = a.fetch_media(ra.encode_real_msg_id(OWNER_ID, "message__message_0.db", 79),
                                ra.encode_real_media_id("image", "message__message_0.db", 79), os.path.join(tmp, "media"))
            self.assertEqual(res["type"], "image")
            logs = stream.getvalue()
            self.assertIn("localCache=error:ValueError", logs)
            self.assertIn("channel=vendor-ui-original", logs)
            self.assertIn("result=ok", logs)

    def test_sticker_uses_same_local_then_ui_fallback_and_reports_honestly(self):
        with TempDir() as tmp:
            state = {"mode": "none", "orig_called": 0}

            class DL:
                def __init__(self, db, save_dir=None):
                    pass

                def download_image(self, *args, **kwargs):
                    return None

                def download_image_original(self, user, local_id, save_dir=None, **kw):
                    state["orig_called"] += 1
                    if state["mode"] == "hit":
                        return RealAdapterMediaFetchTest._write(os.path.join(save_dir, "sticker.gif"), b"GIF89a" + b"\x00" * 20)
                    return None

            a, stream = self._make(tmp, DL, "genzai-s8-media-sticker")
            mid = ra.encode_real_msg_id(OWNER_ID, "message__message_0.db", 84)
            fid = ra.encode_real_media_id("sticker", "message__message_0.db", 84)
            with self.assertRaises(HelperError) as ctx:
                a.fetch_media(mid, fid, os.path.join(tmp, "media"))
            self.assertEqual(ctx.exception.code, "WECHAT_NOT_FOUND")
            self.assertEqual(state["orig_called"], 1, "动画表情同样先本地再尝试界面回退")
            state["mode"] = "hit"
            res = a.fetch_media(mid, fid, os.path.join(tmp, "media"))
            self.assertEqual(res["type"], "sticker")
            self.assertEqual(res["mime"], "image/gif")
            self.assertIn("media diag kind=sticker", stream.getvalue())

    def test_voice_local_only_no_ui_fallback(self):
        with TempDir() as tmp:
            state = {"voice_calls": 0, "orig_calls": 0, "hit": False}

            class DL:
                def __init__(self, db, save_dir=None):
                    pass

                def download_voice(self, user, local_id, save_dir=None, shard=None, to_wav=False):
                    state["voice_calls"] += 1
                    if not state["hit"]:
                        return None
                    return RealAdapterMediaFetchTest._write(os.path.join(save_dir, "v.silk"), SILK_HEAD)

                def download_image_original(self, *args, **kwargs):
                    state["orig_calls"] += 1
                    return None

            a, stream = self._make(tmp, DL, "genzai-s8-media-voice")
            mid = ra.encode_real_msg_id(OWNER_ID, "message__message_0.db", 90)
            fid = ra.encode_real_media_id("voice", "message__message_0.db", 90)
            with self.assertRaises(HelperError) as ctx:
                a.fetch_media(mid, fid, os.path.join(tmp, "media"))
            self.assertEqual(ctx.exception.code, "WECHAT_NOT_FOUND")
            self.assertEqual(state, {"voice_calls": 1, "orig_calls": 0, "hit": False})
            logs = stream.getvalue()
            self.assertIn("kind=voice", logs)
            self.assertIn("uiFallback=unavailable", logs)
            self.assertIn("uiTouched=False", logs)
            state["hit"] = True
            res = a.fetch_media(mid, fid, os.path.join(tmp, "media"))
            self.assertEqual(res["type"], "voice")
            self.assertEqual(res["mime"], "audio/silk")
            self.assertEqual(res["durationMs"], 0)


if __name__ == "__main__":
    unittest.main()
