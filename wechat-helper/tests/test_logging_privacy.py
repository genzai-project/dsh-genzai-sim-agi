"""日志脱敏：不打正文、不打令牌、不打完整 wxid / 群 id；访问日志只打路由模板与状态。"""

from __future__ import annotations

import io
import logging
import unittest

from support import TEST_TOKEN, HelperTestBase, call, make_adapter, make_app, send_body

from helper import logging_utils as lu


class RedactionUnitTest(unittest.TestCase):
    def setUp(self):
        lu.register_secret(TEST_TOKEN)

    def test_mask_id(self):
        self.assertEqual(lu.mask_id("wxid_bot_fixture"), "wxi***re")
        self.assertEqual(lu.mask_id("10001@chatroom"), "100***om")
        self.assertEqual(lu.mask_id("abc"), "***")
        self.assertEqual(lu.mask_id(""), "")
        self.assertEqual(lu.mask_id(None), "")
        self.assertNotIn("wxid_bot_fixture", lu.mask_id("wxid_bot_fixture"))

    def test_redact_hides_secret_token_wxid_group_and_long_random(self):
        long_secret = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0"
        raw = (f"Authorization: Bearer {TEST_TOKEN} token={TEST_TOKEN} wxid=wxid_real_account_9f8e "
               f"group=987654321@chatroom long={long_secret} plain=你好")
        out = lu.redact(raw)
        self.assertNotIn(TEST_TOKEN, out)
        self.assertNotIn("wxid_real_account_9f8e", out)
        self.assertNotIn("987654321@chatroom", out)
        self.assertNotIn(long_secret, out)
        self.assertIn("Bearer ***", out)
        self.assertIn("wxi***8e", out)
        self.assertIn("987***om", out)
        self.assertIn("你好", out)

    def test_short_secret_not_registered_and_register_multiple(self):
        lu.register_secret("short")
        self.assertNotIn("short", lu._SECRETS)
        secret2 = "another-secret-value-0123456789abcdef"
        lu.register_secret(secret2)
        self.assertNotIn(secret2, lu.redact(f"x {secret2} y {TEST_TOKEN}"))
        lu._SECRETS.discard(secret2)

    def test_formatter_redacts_synthetic_record_with_exception(self):
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setFormatter(lu.RedactingFormatter("%(levelname)s %(message)s"))
        lg = logging.getLogger("wechat_helper.test.redaction")
        lg.handlers = [handler]
        lg.propagate = False
        lg.setLevel(logging.DEBUG)
        try:
            raise RuntimeError(f"boom wxid_leaky_account_1234 token={TEST_TOKEN}")
        except RuntimeError:
            lg.error("failed for %s at %s with token %s", "wxid_leaky_account_1234", "12345678@chatroom", TEST_TOKEN, exc_info=True)
        text = stream.getvalue()
        self.assertNotIn("wxid_leaky_account_1234", text)
        self.assertNotIn("12345678@chatroom", text)
        self.assertNotIn(TEST_TOKEN, text)
        self.assertIn("ERROR", text)


class RequestLoggingPrivacyTest(HelperTestBase):
    def test_full_flow_logs_contain_no_token_body_or_full_ids(self):
        token = "tok-" + "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4"
        lu.register_secret(token)
        adapter = make_adapter()
        app, _, _ = make_app(self.tmp, adapter=adapter, token=token)
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setFormatter(lu.RedactingFormatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
        logger = logging.getLogger("wechat_helper")
        old_handlers, old_level = list(logger.handlers), logger.level
        logger.handlers = [handler]
        logger.setLevel(logging.DEBUG)
        marker = "机密正文-QQQ-778899"
        try:
            call(app, "GET", "/health", token=token)
            call(app, "GET", "/v1/chats", token=token)
            call(app, "GET", "/v1/chats/wxid_owner_fixture/messages?since=fc1.bad", token=token)
            st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-logprivacy-0001", text=marker), token=token)
            self.assertEqual(st, 200)
            self.assertTrue(res["ok"])
            st, _ = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-logprivacy-0002", text=marker), token=token)
            self.assertEqual(st, 200)
            call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-logprivacy-0003", text="x" * 4001), token=token)
            call(app, "GET", "/v1/chats/wxid_owner_fixture/members", token=token)
            call(app, "POST", "/v1/chats/wxid_owner_fixture/read", {"upToMessageId": "wxmsg-fixture-0006"}, token=token)
            call(app, "GET", "/v1/moments", token=token)
            call(app, "GET", "/v1/messages/wxmsg-fixture-0006/media/media-fixture-0001", token=token)
        finally:
            logger.handlers = old_handlers
            logger.setLevel(old_level)
        logs = stream.getvalue()
        self.assertTrue(logs.strip(), "应至少产生访问日志")
        for forbidden in (token, marker, "wxid_owner_fixture", "wxid_bot_fixture", "wxid_friend_fixture",
                          "10001@chatroom", "wxmsg-fixture-0006", "media-fixture-0001", "wcm-logprivacy-0001", "fc1.bad"):
            self.assertNotIn(forbidden, logs, forbidden)
        self.assertIn("route=GET /health", logs)
        self.assertIn("route=GET /v1/chats/:id/messages", logs)
        self.assertIn("route=POST /v1/send/:kind", logs)
        self.assertIn("code=WECHAT_TEXT_TOO_LONG", logs)
        self.assertIn("code=WECHAT_FEATURE_DISABLED", logs)
        self.assertEqual(adapter.raw_count("wxid_owner_fixture"), 2 + 2)  # 夹具 2 条 + 两个不同 id 各发出 1 条
        self.assertEqual(len(adapter.sent_log), 2)


if __name__ == "__main__":
    unittest.main()
