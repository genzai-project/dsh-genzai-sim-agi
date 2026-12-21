"""鉴权 / 健康握手 / 版本闸报告 / 路由与错误对象形状。"""

from __future__ import annotations

import unittest

from support import TEST_TOKEN, HelperTestBase, call, make_adapter, make_app

from helper import contract as c


class AuthHealthTest(HelperTestBase):
    def _app(self, adapter=None, **kw):
        return make_app(self.tmp, adapter=adapter if adapter is not None else make_adapter(), **kw)

    def test_every_endpoint_requires_bearer_token(self):
        app, _, _ = self._app()
        endpoints = [("GET", "/health"), ("GET", "/v1/chats"), ("GET", "/v1/chats/wxid_owner_fixture/messages"),
                     ("GET", "/v1/moments"), ("POST", "/v1/send/text"), ("POST", "/v1/chats/10001@chatroom/read")]
        bad_headers = [None, {"Authorization": ""}, {"Authorization": "Bearer wrong-token"}, {"Authorization": f"Basic {TEST_TOKEN}"},
                       {"Authorization": "Bearer"}, {"Authorization": f"Bearer {TEST_TOKEN}x"}]
        for method, target in endpoints:
            for headers in bad_headers:
                with self.subTest(method=method, target=target, headers=headers):
                    if headers is None:
                        status, body = call(app, method, target, token=None, body={"x": 1} if method == "POST" else None)
                    else:
                        status, body = call(app, method, target, headers=headers, token=None,
                                            body={"x": 1} if method == "POST" else None)
                    self.assertEqual(status, 401)
                    self.assertIs(body["ok"], False)
                    self.assertEqual(body["code"], "WECHAT_UNAUTHORIZED")
                    self.assertTrue(body["error"] and body["hint"])
                    norm = c.normalize_error_response(body)
                    self.assertTrue(norm["ok"], norm)
                    self.assertEqual(norm["error"]["code"], "WECHAT_UNAUTHORIZED")

    def test_auth_is_checked_before_routing_and_scheme_is_case_insensitive(self):
        app, _, _ = self._app()
        status, body = call(app, "GET", "/does-not-exist", token=None)
        self.assertEqual(status, 401)
        self.assertEqual(body["code"], "WECHAT_UNAUTHORIZED")
        for scheme in ("Bearer", "bearer", "BEARER"):
            status, body = call(app, "GET", "/health", headers={"Authorization": f"{scheme} {TEST_TOKEN}"}, token=None)
            self.assertEqual(status, 200, body)
            self.assertTrue(body["ok"])

    def test_health_ok_shape_passes_node_normalizer(self):
        app, service, _ = self._app()
        status, body = call(app, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["protocolVersion"], 1)
        self.assertEqual(body["helperVersion"], service.helper_version)
        self.assertEqual(body["wechatVersion"], "4.2.0.53")
        self.assertEqual(body["supportedVersion"], "4.2.0.53")
        self.assertTrue(body["supported"])
        self.assertTrue(body["loggedIn"])
        self.assertTrue(body["windowFound"])
        self.assertEqual(body["account"], {"id": "wxid_bot_fixture", "name": "小助手（夹具）"})
        self.assertEqual(body["adapter"], "fake")
        self.assertTrue(body["simulated"])
        norm = c.normalize_helper_health(body)
        self.assertTrue(norm["ok"], norm)
        self.assertEqual(norm["health"]["account"]["id"], "wxid_bot_fixture")

    def test_health_reports_wrong_wechat_version_and_sends_are_gated(self):
        adapter = make_adapter(wechat_version="4.2.1.1")
        app, _, _ = self._app(adapter)
        status, body = call(app, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["wechatVersion"], "4.2.1.1")
        self.assertFalse(body["supported"])
        # Node 侧按 S1 归一：握手直接判 WECHAT_VERSION_UNSUPPORTED
        norm = c.normalize_helper_health(body)
        self.assertFalse(norm["ok"])
        self.assertEqual(norm["code"], "WECHAT_VERSION_UNSUPPORTED")
        # 发送端点：HTTP 200 + 发送失败结果（不是 ok:true，也不是 500）
        status, res = call(app, "POST", "/v1/send/text", {"chatId": "wxid_owner_fixture", "chatType": "private",
                                                           "clientMsgId": "wcm-1800000000000-0101", "text": "你好"})
        self.assertEqual(status, 200)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "WECHAT_VERSION_UNSUPPORTED")
        self.assertEqual(res["channel"], "unknown")
        self.assertIs(res["foregroundTouched"], False)
        self.assertEqual(res["clientMsgId"], "wcm-1800000000000-0101")
        self.assertEqual(adapter.sent_log, [])
        nr = c.normalize_send_result(res)
        self.assertTrue(nr["ok"], nr)
        self.assertFalse(nr["result"]["ok"])
        self.assertEqual(nr["result"]["code"], "WECHAT_VERSION_UNSUPPORTED")

    def test_health_unknown_version_string_is_not_supported(self):
        app, _, _ = self._app(make_adapter(wechat_version=""))
        status, body = call(app, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["wechatVersion"], "unknown")
        self.assertFalse(body["supported"])
        self.assertEqual(c.normalize_helper_health(body)["code"], "WECHAT_VERSION_UNSUPPORTED")

    def test_health_not_logged_in_is_a_legal_state(self):
        adapter = make_adapter(logged_in=False)
        app, _, _ = self._app(adapter)
        status, body = call(app, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertFalse(body["loggedIn"])
        self.assertIsNone(body["account"])
        norm = c.normalize_helper_health(body)
        self.assertTrue(norm["ok"], norm)
        self.assertFalse(norm["health"]["loggedIn"])
        # 发送：WECHAT_NOT_LOGGED_IN，不碰适配层发送
        status, res = call(app, "POST", "/v1/send/text", {"chatId": "wxid_owner_fixture", "chatType": "private",
                                                           "clientMsgId": "wcm-1800000000000-0102", "text": "你好"})
        self.assertEqual(status, 200)
        self.assertEqual(res["code"], "WECHAT_NOT_LOGGED_IN")
        self.assertEqual(adapter.sent_log, [])

    def test_health_degraded_missing_dependencies_is_reported_not_hidden(self):
        override = {"ok": False, "code": "WECHAT_HELPER_ERROR", "error": "小助手缺少运行依赖：uiautomation, pywin32",
                    "hint": "按 requirements.txt 安装", "wechatVersion": "4.2.0.53", "loggedIn": False,
                    "windowFound": False, "account": None, "missingDependencies": [{"module": "uiautomation"}]}
        adapter = make_adapter(health_override=override)
        app, _, _ = self._app(adapter)
        status, body = call(app, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertIs(body["ok"], False)
        self.assertEqual(body["code"], "WECHAT_HELPER_ERROR")
        self.assertIn("缺少运行依赖", body["error"])
        self.assertEqual(body["missingDependencies"], [{"module": "uiautomation"}])
        self.assertEqual(body["protocolVersion"], 1)
        self.assertEqual(body["adapter"], "fake")
        norm = c.normalize_helper_health(body)
        self.assertFalse(norm["ok"])
        self.assertEqual(norm["code"], "WECHAT_HELPER_ERROR")
        # 发送闸：降级状态不发送，失败结果带同一错误码
        _, res = call(app, "POST", "/v1/send/text", {"chatId": "wxid_owner_fixture", "chatType": "private",
                                                       "clientMsgId": "wcm-1800000000000-0103", "text": "你好"})
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "WECHAT_HELPER_ERROR")
        self.assertEqual(adapter.sent_log, [])

    def test_health_adapter_exception_becomes_error_json(self):
        class BrokenAdapter:
            name = "broken"
            simulated = False

            def health(self):
                raise RuntimeError("boom")

        app, _, _ = self._app(BrokenAdapter())
        status, body = call(app, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertIs(body["ok"], False)
        self.assertEqual(body["code"], "WECHAT_HELPER_ERROR")
        self.assertEqual(body["protocolVersion"], 1)
        self.assertTrue(c.normalize_error_response(body)["ok"])

    def test_routing_errors_use_standard_error_objects(self):
        app, _, _ = self._app()
        status, body = call(app, "GET", "/v1/nope")
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "WECHAT_NOT_FOUND")
        self.assertEqual(c.normalize_error_response(body)["error"]["code"], "WECHAT_NOT_FOUND")
        for method, target in (("GET", "/v1/send/text"), ("POST", "/health"), ("DELETE", "/v1/chats"), ("HEAD", "/v1/chats")):
            status, body = call(app, method, target)
            self.assertEqual(status, 405, (method, target, status, body))
            self.assertFalse(body["ok"])
            self.assertEqual(body["code"], "WECHAT_INVALID_REQUEST")
            self.assertTrue(c.normalize_error_response(body)["ok"])
        for target in ("/health/", "/v1/chats/", "//health", "/v1//chats"):
            status, body = call(app, "GET", target)
            self.assertEqual(status, 404, target)
            self.assertEqual(body["code"], "WECHAT_NOT_FOUND")

    def test_bad_json_and_oversize_bodies(self):
        app, _, _ = self._app()
        status, body = call(app, "POST", "/v1/send/text", raw_body=b"{not json")
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_SEND_REQUEST")
        self.assertTrue(c.normalize_error_response(body)["ok"])
        status, body = call(app, "POST", "/v1/send/text", raw_body=b"[1,2,3]")
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_SEND_REQUEST")
        status, body = call(app, "POST", "/v1/send/text", raw_body=b"")
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_SEND_REQUEST")
        status, body = call(app, "POST", "/v1/moments/like", raw_body=b"{bad")
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_REQUEST")
        # body_bytes=None 代表超限（handler 在 Content-Length > 1MiB 时不读、直接交给 app）
        status, body = app.dispatch("POST", "/v1/send/text", {"Authorization": f"Bearer {TEST_TOKEN}"}, None)
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_SEND_REQUEST")
        status, body = app.dispatch("POST", "/v1/chats/wxid_owner_fixture/read", {"Authorization": f"Bearer {TEST_TOKEN}"}, None)
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_REQUEST")
        # 空 body 的 read 视为 {}（不是 JSON 错误）
        status, body = call(app, "POST", "/v1/chats/wxid_owner_fixture/read", raw_body=b"")
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "WECHAT_FEATURE_DISABLED")


if __name__ == "__main__":
    unittest.main()
