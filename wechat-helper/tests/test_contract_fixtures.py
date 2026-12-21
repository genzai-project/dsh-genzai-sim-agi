"""Python 契约镜像 vs S1 共用夹具（scripts/fixtures/wechat）与内联负例。"""

from __future__ import annotations

import copy
import unittest

from support import list_fixture_names, load_fixture

from helper import contract as c


class ContractFixturesTest(unittest.TestCase):
    def test_health_fixture(self):
        raw = load_fixture("health", "ok-logged-in.json")
        r = c.normalize_helper_health(raw)
        self.assertTrue(r["ok"], r)
        h = r["health"]
        self.assertEqual(h["protocolVersion"], 1)
        self.assertEqual(h["wechatVersion"], "4.2.0.53")
        self.assertEqual(h["supportedVersion"], "4.2.0.53")
        self.assertTrue(h["loggedIn"])
        self.assertTrue(h["windowFound"])
        self.assertEqual(h["account"], {"id": "wxid_bot_fixture", "name": "小助手（夹具）"})
        self.assertEqual(h["helperVersion"], raw["helperVersion"])

    def test_health_version_gate(self):
        raw = load_fixture("health", "ok-logged-in.json")
        bad = dict(raw, wechatVersion="4.2.1.1")
        r = c.normalize_helper_health(bad)
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "WECHAT_VERSION_UNSUPPORTED")
        # 健康响应 ok:false 透传错误码（缺依赖等）
        r2 = c.normalize_helper_health({"ok": False, "code": "WECHAT_HELPER_ERROR", "error": "缺少运行依赖", "hint": "安装 requirements"})
        self.assertFalse(r2["ok"])
        self.assertEqual(r2["code"], "WECHAT_HELPER_ERROR")
        self.assertEqual(r2["error"], "缺少运行依赖")

    def test_health_negative_cases(self):
        raw = load_fixture("health", "ok-logged-in.json")
        cases = [
            (None, "WECHAT_INVALID_HEALTH"),
            ([], "WECHAT_INVALID_HEALTH"),
            ({k: v for k, v in raw.items() if k != "protocolVersion"}, "WECHAT_INVALID_HEALTH"),
            (dict(raw, protocolVersion="1"), "WECHAT_INVALID_HEALTH"),
            (dict(raw, protocolVersion=2), "WECHAT_PROTOCOL_UNSUPPORTED"),
            (dict(raw, wechatVersion=""), "WECHAT_INVALID_HEALTH"),
            (dict(raw, wechatVersion=42053), "WECHAT_INVALID_HEALTH"),
            (dict(raw, wechatVersion="4.2.0.54"), "WECHAT_VERSION_UNSUPPORTED"),
            (dict(raw, loggedIn="true"), "WECHAT_INVALID_HEALTH"),
            (dict(raw, loggedIn=None), "WECHAT_INVALID_HEALTH"),
            (dict(raw, windowFound="yes"), "WECHAT_INVALID_HEALTH"),
            (dict(raw, windowFound=None), "WECHAT_INVALID_HEALTH"),
            (dict(raw, loggedIn=True, account=None), "WECHAT_INVALID_HEALTH"),
            (dict(raw, loggedIn=True, account={"id": "  ", "name": "x"}), "WECHAT_INVALID_HEALTH"),
            (dict(raw, ok="true"), "WECHAT_INVALID_HEALTH"),
        ]
        for bad, code in cases:
            with self.subTest(bad=bad if not isinstance(bad, dict) else {k: bad.get(k) for k in ("protocolVersion", "wechatVersion", "loggedIn", "windowFound", "account", "ok")}):
                r = c.normalize_helper_health(bad)
                self.assertFalse(r["ok"])
                self.assertEqual(r["code"], code)
        # 未登录不是校验错误：loggedIn:false / account:null 合法
        r = c.normalize_helper_health(dict(raw, loggedIn=False, account=None))
        self.assertTrue(r["ok"])
        self.assertFalse(r["health"]["loggedIn"])
        self.assertIsNone(r["health"]["account"])

    def test_inbound_fixtures(self):
        names = list_fixture_names("inbound")
        self.assertGreaterEqual(len(names), 6)
        for name, raw in names:
            with self.subTest(name=name):
                r = c.normalize_inbound_message(raw)
                self.assertTrue(r["ok"], r)
                msg = r["message"]
                self.assertEqual(set(msg.keys()), {"msgId", "chatId", "chatType", "senderId", "senderName", "text",
                                                   "timestamp", "mentionedMe", "quote", "quotedMe", "media"})
                self.assertEqual(msg["msgId"], raw["msgId"])
                self.assertEqual(msg["timestamp"], raw["timestamp"])
                self.assertEqual(msg["mentionedMe"], bool(raw.get("mentionedMe")))
                # 输出必须再次通过归一（幂等/固定点）
                again = c.normalize_inbound_message(msg)
                self.assertTrue(again["ok"], again)
                self.assertEqual(again["message"], msg)

    def test_inbound_tolerant_normalization(self):
        r = c.normalize_inbound_message({"msgId": " m1 ", "chatId": "c1", "chatType": "private", "senderId": "s1",
                                         "senderName": "", "timestamp": "1800000000000", "text": None,
                                         "mentionedMe": "true", "media": [{"mediaId": "x", "type": "voice", "durationMs": 3200}]})
        self.assertTrue(r["ok"], r)
        m = r["message"]
        self.assertEqual(m["msgId"], "m1")
        self.assertEqual(m["timestamp"], 1800000000000)
        self.assertEqual(m["text"], "")
        self.assertTrue(m["mentionedMe"])
        self.assertEqual(m["media"][0]["durationMs"], 3200)
        self.assertEqual(m["media"][0]["sizeBytes"], 0)
        r2 = c.normalize_inbound_message({"msgId": "m", "chatId": "c", "chatType": "group", "senderId": "s", "senderName": "",
                                          "timestamp": 1800000000000, "quote": {"msgId": "q1", "quotedMe": 1}, "quotedMe": False})
        self.assertTrue(r2["ok"], r2)
        self.assertTrue(r2["message"]["quotedMe"])
        self.assertTrue(r2["message"]["quote"]["quotedMe"])

    def test_inbound_negative_cases(self):
        good = load_fixture("inbound", "private-text.json")
        def bad(**changes):
            x = copy.deepcopy(good)
            for k, v in changes.items():
                if v is _DEL:
                    x.pop(k, None)
                else:
                    x[k] = v
            return x
        cases = [
            (None, "WECHAT_INVALID_MESSAGE"), ("x", "WECHAT_INVALID_MESSAGE"), ([], "WECHAT_INVALID_MESSAGE"),
            (bad(msgId=""), "WECHAT_INVALID_MESSAGE"), (bad(msgId="   "), "WECHAT_INVALID_MESSAGE"), (bad(msgId=_DEL), "WECHAT_INVALID_MESSAGE"),
            (bad(msgId=123), "WECHAT_INVALID_MESSAGE"),
            (bad(chatId=""), "WECHAT_INVALID_MESSAGE"), (bad(chatId=_DEL), "WECHAT_INVALID_MESSAGE"),
            (bad(chatType="friend"), "WECHAT_INVALID_MESSAGE"), (bad(chatType=None), "WECHAT_INVALID_MESSAGE"),
            (bad(senderId=""), "WECHAT_INVALID_MESSAGE"), (bad(senderId=7), "WECHAT_INVALID_MESSAGE"),
            (bad(senderName=None), "WECHAT_INVALID_MESSAGE"), (bad(senderName=_DEL), "WECHAT_INVALID_MESSAGE"), (bad(senderName=5), "WECHAT_INVALID_MESSAGE"),
            (bad(text=5), "WECHAT_INVALID_MESSAGE"), (bad(text={}), "WECHAT_INVALID_MESSAGE"),
            (bad(timestamp="1800000000000"), None),
            (bad(timestamp="2026-12-18T00:00:00Z"), "WECHAT_INVALID_MESSAGE"), (bad(timestamp=-1), "WECHAT_INVALID_MESSAGE"),
            (bad(timestamp=1800000000000.5), "WECHAT_INVALID_MESSAGE"), (bad(timestamp=True), "WECHAT_INVALID_MESSAGE"),
            (bad(timestamp=_DEL), "WECHAT_INVALID_MESSAGE"),
            (bad(quote="q"), "WECHAT_INVALID_MESSAGE"), (bad(quote={}), "WECHAT_INVALID_MESSAGE"),
            (bad(quote={"msgId": "q", "senderName": 5}), "WECHAT_INVALID_MESSAGE"),
            (bad(media={}), "WECHAT_INVALID_MESSAGE"), (bad(media=["x"]), "WECHAT_INVALID_MESSAGE"),
            (bad(media=[{"mediaId": "", "type": "image"}]), "WECHAT_INVALID_MESSAGE"),
            (bad(media=[{"mediaId": "m", "type": "video"}]), "WECHAT_INVALID_MESSAGE"),
            (bad(media=[{"mediaId": "m", "type": "image", "mime": 5}]), "WECHAT_INVALID_MESSAGE"),
            (bad(media=[{"mediaId": "m", "type": "image", "sizeBytes": -1}]), "WECHAT_INVALID_MESSAGE"),
            (bad(media=[{"mediaId": "m", "type": "image", "width": "10"}]), "WECHAT_INVALID_MESSAGE"),
        ]
        for raw, code in cases:
            with self.subTest(raw=raw if not isinstance(raw, dict) else raw.get("timestamp", raw.get("chatType"))):
                r = c.normalize_inbound_message(raw)
                if code is None:
                    self.assertTrue(r["ok"], r)
                else:
                    self.assertFalse(r["ok"])
                    self.assertEqual(r["code"], code)
                    self.assertTrue(r["error"] and r["hint"])

    def test_send_request_fixtures(self):
        names = list_fixture_names("send-request")
        self.assertGreaterEqual(len(names), 5)
        for name, raw in names:
            with self.subTest(name=name):
                r = c.validate_send_request(raw)
                self.assertTrue(r["ok"], r)
                req = r["request"]
                self.assertEqual(req["kind"], raw["kind"])
                self.assertEqual(req["chatId"], raw["chatId"])
                self.assertEqual(req["chatType"], raw["chatType"])
                self.assertEqual(req["clientMsgId"], raw["clientMsgId"])
                if raw["kind"] == "text":
                    self.assertEqual(req["text"], raw["text"])
                    self.assertEqual(req.get("quoteMessageId"), raw.get("quoteMessageId"))
                else:
                    self.assertEqual(req["filePath"], raw["filePath"])
                    if raw["kind"] == "voice" and raw.get("durationMs") is not None:
                        self.assertEqual(req["durationMs"], raw["durationMs"])
                # 只透传契约字段
                allowed = {"kind", "chatId", "chatType", "clientMsgId", "text", "quoteMessageId", "filePath", "durationMs"}
                self.assertTrue(set(req.keys()) <= allowed)

    def test_send_request_negative_cases(self):
        text = load_fixture("send-request", "text.json")
        image = load_fixture("send-request", "image.json")
        cases = [
            (None, "WECHAT_INVALID_SEND_REQUEST"), ([], "WECHAT_INVALID_SEND_REQUEST"),
            (dict(text, kind="video"), "WECHAT_INVALID_SEND_REQUEST"), (dict(text, kind="file"), "WECHAT_INVALID_SEND_REQUEST"),
            ({k: v for k, v in text.items() if k != "kind"}, "WECHAT_INVALID_SEND_REQUEST"),
            (dict(text, chatId=" "), "WECHAT_INVALID_SEND_REQUEST"), (dict(text, chatType="friend"), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(text, clientMsgId="short"), "WECHAT_INVALID_SEND_REQUEST"), (dict(text, clientMsgId="wcm/1800000000000"), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(text, clientMsgId="-wcm-180000000"), "WECHAT_INVALID_SEND_REQUEST"), (dict(text, clientMsgId=12345678), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(text, text=""), "WECHAT_INVALID_SEND_REQUEST"), (dict(text, text="   "), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(text, text=None), "WECHAT_INVALID_SEND_REQUEST"), (dict(text, text=123), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(text, text="字" * 4001), "WECHAT_TEXT_TOO_LONG"), (dict(text, text="😀" * 4000), None),
            (dict(text, quoteMessageId=5), "WECHAT_INVALID_SEND_REQUEST"), (dict(text, quoteMessageId="  "), "WECHAT_INVALID_SEND_REQUEST"),
            ({k: v for k, v in image.items() if k != "filePath"}, "WECHAT_INVALID_SEND_REQUEST"),
            (dict(image, filePath=" "), "WECHAT_INVALID_SEND_REQUEST"), (dict(image, filePath="a\nb"), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(image, filePath="x" * 1025), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(image, kind="voice", durationMs=-1), "WECHAT_INVALID_SEND_REQUEST"), (dict(image, kind="voice", durationMs=600001), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(image, kind="voice", durationMs=True), "WECHAT_INVALID_SEND_REQUEST"), (dict(image, kind="voice", durationMs="100"), "WECHAT_INVALID_SEND_REQUEST"),
        ]
        for raw, code in cases:
            with self.subTest(code=code, raw=raw if not isinstance(raw, dict) else str(raw.get("kind")) + ":" + str(raw.get("clientMsgId"))[:10]):
                r = c.validate_send_request(raw)
                if code is None:
                    self.assertTrue(r["ok"], r)
                else:
                    self.assertFalse(r["ok"])
                    self.assertEqual(r["code"], code)
        r = c.validate_send_request(dict(text, extra="dropped"))
        self.assertTrue(r["ok"])
        self.assertNotIn("extra", r["request"])
        r = c.validate_send_request(dict(image, kind="voice", durationMs=1234.6))
        self.assertTrue(r["ok"])
        self.assertEqual(r["request"]["durationMs"], 1235)  # JS Math.round 语义（四舍五入，不是银行家）

    def test_send_result_fixtures(self):
        names = list_fixture_names("send-result")
        self.assertGreaterEqual(len(names), 5)
        for name, raw in names:
            with self.subTest(name=name):
                r = c.normalize_send_result(raw)
                self.assertTrue(r["ok"], r)
                result = r["result"]
                self.assertEqual(result["ok"], raw["ok"])
                self.assertEqual(result["channel"], raw["channel"])
                self.assertEqual(result["foregroundTouched"], raw["foregroundTouched"])
                if raw["ok"]:
                    self.assertTrue(result["messageId"])
                    self.assertEqual(result["deduplicated"], raw.get("deduplicated") is True)
                    for mid in (raw.get("messageIds") or []):
                        self.assertIn(mid, result["messageIds"])
                else:
                    self.assertEqual(result["code"], raw["code"])
                    self.assertEqual(result["error"], raw["error"])
                    self.assertEqual(result["hint"], raw["hint"])

    def test_send_result_negative_and_tolerated(self):
        ok_bg = load_fixture("send-result", "ok-bg-window.json")
        multi = load_fixture("send-result", "ok-clipboard-multiple.json")
        fail = load_fixture("send-result", "fail-send-unknown.json")
        cases = [
            (None, "WECHAT_INVALID_SEND_RESULT"), ([], "WECHAT_INVALID_SEND_RESULT"),
            ({k: v for k, v in ok_bg.items() if k != "ok"}, "WECHAT_INVALID_SEND_RESULT"), (dict(ok_bg, ok="true"), "WECHAT_INVALID_SEND_RESULT"),
            (dict(ok_bg, channel="smoke"), "WECHAT_INVALID_SEND_RESULT"), (dict(ok_bg, channel="unknown"), "WECHAT_INVALID_SEND_RESULT"),
            (dict(ok_bg, foregroundTouched="false"), "WECHAT_INVALID_SEND_RESULT"), (dict(ok_bg, foregroundTouched=None), "WECHAT_INVALID_SEND_RESULT"),
            ({k: v for k, v in ok_bg.items() if k != "foregroundTouched"}, "WECHAT_INVALID_SEND_RESULT"),
            (dict(ok_bg, messageIds="x"), "WECHAT_INVALID_SEND_RESULT"), (dict(ok_bg, messageIds=[" "]), "WECHAT_INVALID_SEND_RESULT"),
            ({k: v for k, v in ok_bg.items() if k not in ("messageId", "messageIds")}, "WECHAT_INVALID_SEND_RESULT"),
            (dict(ok_bg, messageIds=[], messageId=None), "WECHAT_INVALID_SEND_RESULT"),
            (dict(fail, code="bad"), "WECHAT_INVALID_SEND_RESULT"), (dict(fail, code=""), "WECHAT_INVALID_SEND_RESULT"),
            (dict(fail, retryAfterMs=-5), "WECHAT_INVALID_SEND_RESULT"), (dict(fail, channel="smoke"), "WECHAT_INVALID_SEND_RESULT"),
            (dict(fail, foregroundTouched="yes"), "WECHAT_INVALID_SEND_RESULT"),
        ]
        for raw, code in cases:
            with self.subTest(code=code, raw=raw if not isinstance(raw, dict) else str(raw.get("channel")) + "/" + str(raw.get("code"))[:12]):
                r = c.normalize_send_result(raw)
                self.assertFalse(r["ok"])
                self.assertEqual(r["code"], code)
        # 同时给 messageId 与 messageIds：以 messageId 为首并去重
        r = c.normalize_send_result(dict(multi, messageId=multi["messageIds"][1]))
        self.assertTrue(r["ok"])
        self.assertEqual(r["result"]["messageId"], multi["messageIds"][1])
        self.assertEqual(r["result"]["messageIds"][0], multi["messageIds"][1])
        self.assertEqual(len(r["result"]["messageIds"]), 2)
        # 失败结果 channel/foregroundTouched 可缺省；retryAfterMs 上取整
        r = c.normalize_send_result({"ok": False, "code": "WECHAT_RATE_LIMITED", "retryAfterMs": 12.2})
        self.assertTrue(r["ok"])
        self.assertEqual(r["result"]["channel"], "unknown")
        self.assertFalse(r["result"]["foregroundTouched"])
        self.assertEqual(r["result"]["retryAfterMs"], 13)

    def test_error_fixtures_and_negative(self):
        names = list_fixture_names("error")
        self.assertGreaterEqual(len(names), 8)
        seen = set()
        for name, raw in names:
            with self.subTest(name=name):
                r = c.normalize_error_response(raw)
                self.assertTrue(r["ok"], r)
                err = r["error"]
                self.assertFalse(err["ok"])
                self.assertEqual(err["code"], raw["code"])
                self.assertTrue(err["error"] and err["hint"])
                self.assertEqual(err.get("retryAfterMs"), raw.get("retryAfterMs"))
                seen.add(err["code"])
        for code in ("WECHAT_HELPER_NOT_RUNNING", "WECHAT_NOT_LOGGED_IN", "WECHAT_VERSION_UNSUPPORTED", "WECHAT_WINDOW_NOT_FOUND",
                     "WECHAT_ACCOUNT_GUARD_REJECTED", "WECHAT_FOREGROUND_DENIED", "WECHAT_SEND_UNKNOWN", "WECHAT_RATE_LIMITED"):
            self.assertIn(code, seen)
        for bad in (None, [], {"ok": True, "code": "WECHAT_X_ERROR"}, {"ok": False, "error": "x"},
                    {"ok": False, "code": "bad"}, {"ok": False, "code": "WECHAT_RATE_LIMITED", "retryAfterMs": "soon"}):
            r = c.normalize_error_response(bad)
            self.assertFalse(r["ok"])
            self.assertEqual(r["code"], "WECHAT_INVALID_ERROR_RESPONSE")
        r = c.normalize_error_response({"ok": False, "code": "WECHAT_HELPER_ERROR"})
        self.assertTrue(r["ok"])
        self.assertEqual(r["error"], {"ok": False, "code": "WECHAT_HELPER_ERROR", "error": "", "hint": ""})

    def test_client_msg_id_and_constants(self):
        self.assertEqual(c.SUPPORTED_WECHAT_VERSION if hasattr(c, "SUPPORTED_WECHAT_VERSION") else "4.2.0.53", "4.2.0.53")
        self.assertEqual(c.SEND_CHANNELS, ("bg-window", "uia", "clipboard", "ocr", "unknown"))
        self.assertEqual(c.SEND_KINDS, ("text", "image", "sticker", "voice"))
        self.assertEqual(c.CHAT_TYPES, ("private", "group"))
        self.assertEqual(c.MEDIA_TYPES, ("image", "sticker", "voice"))
        self.assertEqual(c.WECHAT_MAX_TEXT_CHARS, 4000)
        self.assertTrue(c.is_valid_client_msg_id("wcm-1800000000000-0001"))
        self.assertTrue(c.is_valid_client_msg_id("A" * 80))
        for bad in ("A" * 7, "A" * 81, "-abcdefgh", "_abcdefgh", "abc defgh", "abc/defgh", None, 12345678):
            self.assertFalse(c.is_valid_client_msg_id(bad), bad)


_DEL = object()

if __name__ == "__main__":
    unittest.main()
