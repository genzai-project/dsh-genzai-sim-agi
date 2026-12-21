"""发送：请求校验 / clientMsgId 幂等 / 并发进行中 / 闸门拒绝 / 失败与未知不谎报 / 通道透传。"""

from __future__ import annotations

import os
import threading
import time
import unittest

from support import HelperTestBase, call, make_adapter, make_app, make_service, send_body, unique_id

from helper import contract as c


class SendValidationTest(HelperTestBase):
    def setUp(self):
        super().setUp()
        self.adapter = make_adapter()
        self.app, self.service, _ = make_app(self.tmp, adapter=self.adapter)

    def _expect_error(self, kind, body, code, status=400, raw_path=None):
        status_got, payload = call(self.app, "POST", raw_path or f"/v1/send/{kind}", body)
        self.assertEqual(status_got, status, payload)
        self.assertIs(payload["ok"], False)
        self.assertEqual(payload["code"], code, payload)
        self.assertTrue(payload["error"], payload)
        self.assertTrue(payload["hint"], payload)
        self.assertTrue(c.normalize_error_response(payload)["ok"], payload)

    def test_invalid_text_requests_are_rejected_before_idempotency(self):
        base = send_body()
        cases = [
            (dict(base, text=""), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, text="   \n\t "), "WECHAT_INVALID_SEND_REQUEST"),
            ({k: v for k, v in base.items() if k != "text"}, "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, text=123), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, text="字" * 4001), "WECHAT_TEXT_TOO_LONG"),
            (dict(base, clientMsgId="short"), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, clientMsgId="bad id with spaces"), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, clientMsgId=12345678), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, chatType="friend"), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, chatId=""), "WECHAT_INVALID_SEND_REQUEST"),
            (dict(base, quoteMessageId=123), "WECHAT_INVALID_SEND_REQUEST"),
        ]
        for body, code in cases:
            with self.subTest(code=code, body={k: (v if k != "text" else str(v)[:12]) for k, v in body.items()}):
                self._expect_error("text", body, code)
        self.assertEqual(self.adapter.sent_log, [])
        self.assertEqual(self.service._idem, {})

    def test_unknown_kind_chat_and_type_mismatch(self):
        self._expect_error("video", send_body(), "WECHAT_INVALID_SEND_REQUEST")
        self._expect_error("text", send_body(chat_id="wxid_nobody"), "WECHAT_NOT_FOUND", 404)
        self._expect_error("text", send_body(chat_type="group"), "WECHAT_INVALID_SEND_REQUEST")
        self._expect_error("text", send_body(chat_id="10001@chatroom", chat_type="group", text=""), "WECHAT_INVALID_SEND_REQUEST")
        self.assertEqual(self.adapter.sent_log, [])
        self.assertEqual(self.service._idem, {})

    def test_media_request_validation(self):
        image = {"chatId": "wxid_owner_fixture", "chatType": "private", "clientMsgId": "wcm-media-00000001", "filePath": "relative/path.png"}
        self._expect_error("image", image, "WECHAT_INVALID_SEND_REQUEST")
        self._expect_error("image", {k: v for k, v in image.items() if k != "filePath"}, "WECHAT_INVALID_SEND_REQUEST")
        self._expect_error("image", dict(image, filePath="/abs/" + "x" * 1021), "WECHAT_INVALID_SEND_REQUEST")
        self._expect_error("image", dict(image, filePath="C:\\tmp\\a\nb.png"), "WECHAT_INVALID_SEND_REQUEST")
        self._expect_error("voice", {k: v for k, v in image.items() if k != "filePath"} | {"filePath": "C:\\tmp\\v.silk", "durationMs": -1},
                           "WECHAT_INVALID_SEND_REQUEST")
        self.assertEqual(self.adapter.sent_log, [])


class SendIdempotencyTest(HelperTestBase):
    def _app(self, script=None, expected_account="wxid_bot_fixture", **adapter_kwargs):
        adapter = make_adapter(send_script=script, **adapter_kwargs)
        app, service, _ = make_app(self.tmp, adapter=adapter, expected_account=expected_account)
        return app, service, adapter

    def test_success_result_shape_and_duplicate_returns_same_result_without_resend(self):
        app, service, adapter = self._app(script=[{"ok": True, "channel": "bg-window", "foregroundTouched": False}])
        body = send_body(client_msg_id="wcm-1800000000000-0001", text="在的，怎么啦？")
        before_rows = adapter.raw_count("wxid_owner_fixture")
        status, res = call(app, "POST", "/v1/send/text", body)
        self.assertEqual(status, 200)
        self.assertEqual(set(res.keys()), {"ok", "clientMsgId", "messageId", "messageIds", "channel", "foregroundTouched", "deduplicated"})
        self.assertIs(res["ok"], True)
        self.assertEqual(res["clientMsgId"], "wcm-1800000000000-0001")
        self.assertEqual(res["channel"], "bg-window")
        self.assertIs(res["foregroundTouched"], False)
        self.assertIs(res["deduplicated"], False)
        self.assertTrue(res["messageId"])
        self.assertEqual(res["messageIds"], [res["messageId"]])
        norm = c.normalize_send_result(res)
        self.assertTrue(norm["ok"], norm)
        self.assertEqual(norm["result"], {"ok": True, "messageId": res["messageId"], "messageIds": [res["messageId"]],
                                          "channel": "bg-window", "foregroundTouched": False, "deduplicated": False})
        self.assertEqual(len(adapter.sent_log), 1)
        self.assertEqual(adapter.sent_log[0]["clientMsgId"], "wcm-1800000000000-0001")
        self.assertEqual(adapter.sent_log[0]["hasText"], True)
        self.assertEqual(adapter.raw_count("wxid_owner_fixture"), before_rows + 1)
        # 完全相同的重复请求：同一结果 + deduplicated=true，不再调用发送
        status2, res2 = call(app, "POST", "/v1/send/text", dict(body))
        self.assertEqual(status2, 200)
        self.assertEqual(res2["messageId"], res["messageId"])
        self.assertEqual(res2["clientMsgId"], res["clientMsgId"])
        self.assertIs(res2["deduplicated"], True)
        self.assertTrue(c.normalize_send_result(res2)["result"]["deduplicated"])
        self.assertEqual(len(adapter.sent_log), 1)
        self.assertEqual(adapter.raw_count("wxid_owner_fixture"), before_rows + 1)
        # 同一 clientMsgId 换了内容/目标：拒绝，不发送
        for changed in (dict(body, text="换了一句话"), dict(body, chatId="wxid_friend_fixture")):
            st, err = call(app, "POST", "/v1/send/text", changed)
            self.assertEqual(st, 409, err)
            self.assertEqual(err["code"], "WECHAT_INVALID_REQUEST")
            self.assertTrue(c.normalize_error_response(err)["ok"])
        self.assertEqual(len(adapter.sent_log), 1)
        # 新 clientMsgId：真正再发一条
        st3, res3 = call(app, "POST", "/v1/send/text", dict(body, clientMsgId="wcm-1800000000000-0002"))
        self.assertEqual(st3, 200)
        self.assertIs(res3["ok"], True)
        self.assertIs(res3["deduplicated"], False)
        self.assertNotEqual(res3["messageId"], res["messageId"])
        self.assertEqual(len(adapter.sent_log), 2)

    def test_each_channel_and_foreground_flag_is_passed_through(self):
        script = [
            {"ok": True, "channel": "uia", "foregroundTouched": True, "messageId": "wxmsg-out-fixture-0001"},
            {"ok": True, "channel": "clipboard", "foregroundTouched": True, "messageIds": ["wxmsg-out-fixture-0002", "wxmsg-out-fixture-0003"]},
            {"ok": True, "channel": "ocr", "foregroundTouched": True},
        ]
        app, _, adapter = self._app(script=script)
        results = []
        for i, expected in enumerate([("uia", True, ["wxmsg-out-fixture-0001"]),
                                      ("clipboard", True, ["wxmsg-out-fixture-0002", "wxmsg-out-fixture-0003"]),
                                      ("ocr", True, None)]):
            st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id=f"wcm-channel-000{i:04d}"))
            self.assertEqual(st, 200)
            self.assertIs(res["ok"], True, res)
            self.assertEqual(res["channel"], expected[0])
            self.assertIs(res["foregroundTouched"], expected[1])
            if expected[2]:
                self.assertEqual(res["messageIds"], expected[2])
                self.assertEqual(res["messageId"], expected[2][0])
            results.append(res)
        self.assertEqual([r["channel"] for r in results], ["uia", "clipboard", "ocr"])
        self.assertEqual([r["foregroundTouched"] for r in results], [True, True, True])

    def test_scripted_failures_are_returned_as_results_and_replayed_idempotently(self):
        script = [
            {"ok": False, "code": "WECHAT_FOREGROUND_DENIED", "error": "需要短暂前台但被拒绝", "hint": "保持后台优先", "channel": "unknown", "foregroundTouched": False},
            {"ok": False, "code": "WECHAT_SEND_UNKNOWN", "error": "结果未知", "hint": "先查最近消息", "channel": "bg-window", "foregroundTouched": False},
            {"ok": False, "code": "WECHAT_RATE_LIMITED", "error": "太快了", "hint": "稍等", "channel": "uia", "foregroundTouched": True, "retryAfterMs": 1500},
        ]
        app, _, adapter = self._app(script=script)
        st, r1 = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-fail-00000001"))
        self.assertEqual(st, 200)
        self.assertIs(r1["ok"], False)
        self.assertEqual(r1["code"], "WECHAT_FOREGROUND_DENIED")
        self.assertEqual(r1["channel"], "unknown")
        self.assertIs(r1["foregroundTouched"], False)
        self.assertEqual(r1["clientMsgId"], "wcm-fail-00000001")
        n1 = c.normalize_send_result(r1)
        self.assertTrue(n1["ok"], n1)
        self.assertEqual(n1["result"]["code"], "WECHAT_FOREGROUND_DENIED")
        self.assertNotIn("deduplicated", n1["result"])
        # 同样的失败重放：原结果 + deduplicated=true；不重新尝试
        st, r1b = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-fail-00000001"))
        self.assertEqual(st, 200)
        self.assertEqual(r1b["code"], "WECHAT_FOREGROUND_DENIED")
        self.assertIs(r1b["deduplicated"], True)
        self.assertEqual(len(adapter.sent_log), 1)

        st, r2 = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-fail-00000002"))
        self.assertIs(r2["ok"], False)
        self.assertEqual(r2["code"], "WECHAT_SEND_UNKNOWN")
        self.assertEqual(r2["channel"], "bg-window")
        self.assertIs(r2["foregroundTouched"], False)
        self.assertTrue(c.normalize_send_result(r2)["ok"])
        st, r3 = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-fail-00000003"))
        self.assertEqual(r3["code"], "WECHAT_RATE_LIMITED")
        self.assertEqual(r3["channel"], "uia")
        self.assertIs(r3["foregroundTouched"], True)
        self.assertEqual(r3["retryAfterMs"], 1500)
        self.assertEqual(c.normalize_send_result(r3)["result"]["retryAfterMs"], 1500)
        st, r3b = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-fail-00000003"))
        self.assertEqual(r3b["retryAfterMs"], 1500)
        self.assertIs(r3b["deduplicated"], True)
        self.assertEqual(len(adapter.sent_log), 3)

    def test_adapter_claiming_success_without_verifiable_ids_is_never_reported_as_success(self):
        script = [
            {"ok": True, "channel": "uia", "foregroundTouched": True, "omitIds": True},
            {"ok": True, "channel": "smoke", "foregroundTouched": True},
            {"ok": True, "channel": "unknown", "foregroundTouched": True, "messageIds": ["wxmsg-x"]},
            {"ok": True, "channel": "uia", "foregroundTouched": "yes", "messageIds": ["wxmsg-x"]},
            {"ok": "true", "channel": "uia", "foregroundTouched": True, "messageIds": ["wxmsg-x"]},
        ]
        app, _, adapter = self._app(script=script)
        expected_codes = ["WECHAT_SEND_UNKNOWN", "WECHAT_SEND_UNKNOWN", "WECHAT_SEND_UNKNOWN",
                          "WECHAT_SEND_UNKNOWN", "WECHAT_HELPER_ERROR"]
        for i in range(len(script)):
            cid = f"wcm-claim-0000000{i}"
            st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id=cid))
            self.assertEqual(st, 200)
            self.assertIs(res["ok"], False, res)
            self.assertEqual(res["code"], expected_codes[i], res)
            self.assertEqual(res["clientMsgId"], cid)
            self.assertTrue(c.normalize_send_result(res)["ok"], res)
            self.assertFalse(c.normalize_send_result(res)["result"]["ok"])
            # 再来一次同一 id：拿到同一失败 + deduplicated，不重新尝试
            st, again = call(app, "POST", "/v1/send/text", send_body(client_msg_id=cid))
            self.assertEqual(again["code"], expected_codes[i])
            self.assertIs(again["deduplicated"], True)
        self.assertEqual(len(adapter.sent_log), len(script))

    def test_adapter_exceptions_are_mapped_conservatively(self):
        script = [
            {"raise": "RuntimeError"},
            {"raise": "WECHAT_WINDOW_NOT_FOUND", "error": "窗口没了", "hint": "恢复窗口"},
            {"raise": "WECHAT_HELPER_ERROR", "error": "内部错误", "hint": "看日志"},
            {"raise": "WECHAT_FEATURE_DISABLED", "error": "未开放", "hint": "S6"},
            {"raise": "WECHAT_SEND_UNKNOWN", "error": "未知", "hint": "对账"},
            {"raise": "WECHAT_TIMEOUT", "error": "超时", "hint": "对账"},
        ]
        expected = ["WECHAT_SEND_UNKNOWN", "WECHAT_WINDOW_NOT_FOUND", "WECHAT_SEND_UNKNOWN", "WECHAT_FEATURE_DISABLED",
                    "WECHAT_SEND_UNKNOWN", "WECHAT_SEND_UNKNOWN"]
        app, service, adapter = self._app(script=script)
        for i, code in enumerate(expected):
            cid = f"wcm-raise-000000{i}"
            st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id=cid, text=f"异常测试 {i}"))
            self.assertEqual(st, 200, res)
            self.assertIs(res["ok"], False, res)
            self.assertEqual(res["code"], code, res)
            self.assertEqual(res["channel"], "unknown")
            self.assertIs(res["foregroundTouched"], False)
            self.assertTrue(c.normalize_send_result(res)["ok"], res)
            # 异常之后幂等条目必须是 done（不是 pending 卡死）
            self.assertEqual(service._idem[cid]["state"], "done")
            st, again = call(app, "POST", "/v1/send/text", send_body(client_msg_id=cid, text=f"异常测试 {i}"))
            self.assertEqual(again["code"], code)
            self.assertIs(again["deduplicated"], True)
        self.assertEqual(len(adapter.sent_log), len(script))

    def test_guards_reject_without_touching_send_and_are_stored_idempotently(self):
        app, service, adapter = self._app()
        cid_n = [0]

        def attempt(label):
            cid_n[0] += 1
            cid = f"wcm-guard-{cid_n[0]:08d}"
            st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id=cid, text=f"闸门 {label}"))
            self.assertEqual(st, 200, (label, res))
            self.assertIs(res["ok"], False, (label, res))
            self.assertEqual(res["channel"], "unknown")
            self.assertIs(res["foregroundTouched"], False)
            self.assertTrue(c.normalize_send_result(res)["ok"], res)
            return cid, res

        # 版本闸优先于未登录
        adapter.patch_state(wechat_version="4.2.0.54", logged_in=False)
        _, res = attempt("version")
        self.assertEqual(res["code"], "WECHAT_VERSION_UNSUPPORTED")
        self.assertEqual(adapter.sent_log, [])
        # 恢复版本；未登录 + 窗口找不到 → 未登录
        adapter.patch_state(wechat_version="4.2.0.53", logged_in=False, window_found=False)
        _, res = attempt("login")
        self.assertEqual(res["code"], "WECHAT_NOT_LOGGED_IN")
        # 登录了但不是期望的小号（窗口也找不到）：账号守卫优先
        adapter.patch_state(logged_in=True, window_found=False, account={"id": "wxid_other_fixture", "name": "别人"})
        _, res = attempt("account")
        self.assertEqual(res["code"], "WECHAT_ACCOUNT_GUARD_REJECTED")
        # 账号对了但窗口找不到
        adapter.patch_state(account={"id": "wxid_bot_fixture", "name": "小助手（夹具）"}, logged_in=True, window_found=False)
        _, res = attempt("window")
        self.assertEqual(res["code"], "WECHAT_WINDOW_NOT_FOUND")
        self.assertEqual(adapter.sent_log, [])
        # 恢复状态后，用旧 clientMsgId 重放：仍返回已保存的失败（不偷偷发送）；新 id 才真正发
        adapter.patch_state(window_found=True)
        st, replay = call(app, "POST", "/v1/send/text",
                          send_body(client_msg_id=f"wcm-guard-{cid_n[0]:08d}", text=f"闸门 window"))
        self.assertEqual(st, 200)
        self.assertEqual(replay["code"], "WECHAT_WINDOW_NOT_FOUND")
        self.assertIs(replay["deduplicated"], True)
        self.assertEqual(adapter.sent_log, [])
        st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-guard-00000099", text="闸门 ok"))
        self.assertEqual(st, 200, res)
        self.assertIs(res["ok"], True, res)
        self.assertEqual(len(adapter.sent_log), 1)

    def test_guard_blocks_when_expected_account_not_configured(self):
        adapter = make_adapter()
        app, _, _ = make_app(self.tmp, adapter=adapter, expected_account="")
        st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-noexpect-000001"))
        self.assertEqual(st, 200)
        self.assertIs(res["ok"], False)
        self.assertEqual(res["code"], "WECHAT_ACCOUNT_GUARD_REJECTED")
        self.assertIn("--expected-account", res["hint"])
        self.assertEqual(adapter.sent_log, [])

    def test_account_guard_passes_and_sends_only_when_everything_matches(self):
        app, _, adapter = self._app()
        st, res = call(app, "POST", "/v1/send/text", send_body(client_msg_id="wcm-allgood-000001"))
        self.assertEqual(st, 200)
        self.assertIs(res["ok"], True, res)
        self.assertEqual(len(adapter.sent_log), 1)


class SendConcurrencyTest(HelperTestBase):
    def test_same_client_msg_id_in_progress_returns_409_then_duplicate_gets_result(self):
        adapter = make_adapter(send_script=[{"ok": True, "channel": "uia", "foregroundTouched": True, "sleep": 0.5}])
        app, service, _ = make_app(self.tmp, adapter=adapter)
        body = send_body(client_msg_id="wcm-concurrent-0001", text="并发幂等测试")
        box = {}

        def worker():
            box["result"] = call(app, "POST", "/v1/send/text", dict(body))

        t = threading.Thread(target=worker, daemon=True)
        t.start()
        deadline = time.monotonic() + 3.0
        while not adapter.sent_log and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(len(adapter.sent_log), 1, "发送线程应已进入适配层并在 sleep")
        # 发送中：同 id 同内容 → 409 WECHAT_SEND_IN_PROGRESS
        st, err = call(app, "POST", "/v1/send/text", dict(body))
        self.assertEqual(st, 409, err)
        self.assertEqual(err["code"], "WECHAT_SEND_IN_PROGRESS")
        self.assertTrue(c.normalize_error_response(err)["ok"])
        # 发送中：同 id 不同内容 → 409 WECHAT_INVALID_REQUEST（指纹不符）
        st2, err2 = call(app, "POST", "/v1/send/text", dict(body, text="换个内容"))
        self.assertEqual(st2, 409)
        self.assertEqual(err2["code"], "WECHAT_INVALID_REQUEST")
        # 不同 clientMsgId 的请求在发送锁上排队，最终也能成功
        done2 = {}

        def worker2():
            done2["first"] = call(app, "POST", "/v1/send/text", dict(body, clientMsgId="wcm-concurrent-0002", text="第二个气泡"))
        t2 = threading.Thread(target=worker2, daemon=True)
        t2.start()
        t.join(5.0)
        t2.join(5.0)
        self.assertFalse(t.is_alive())
        self.assertFalse(t2.is_alive())
        st1, res1 = box["result"]
        self.assertEqual(st1, 200)
        self.assertIs(res1["ok"], True, res1)
        self.assertIs(res1["deduplicated"], False)
        st_b, res_b = done2["first"]
        self.assertEqual(st_b, 200)
        self.assertIs(res_b["ok"], True, res_b)
        self.assertNotEqual(res1["messageId"], res_b["messageId"])
        self.assertEqual([e["clientMsgId"] for e in adapter.sent_log], ["wcm-concurrent-0001", "wcm-concurrent-0002"])
        # 完成后重复第一条：返回原结果 + deduplicated=true，不重发
        st3, res3 = call(app, "POST", "/v1/send/text", dict(body))
        self.assertEqual(st3, 200)
        self.assertEqual(res3["messageId"], res1["messageId"])
        self.assertIs(res3["deduplicated"], True)
        self.assertEqual(len(adapter.sent_log), 2)


class SendIdempotencyTtlTest(HelperTestBase):
    def test_expired_entry_can_send_again_and_ttl_is_configurable(self):
        clock = {"now": 1000.0}
        adapter = make_adapter(default_send={"ok": True, "channel": "bg-window", "foregroundTouched": False})
        service, _ = make_service(self.tmp, adapter=adapter, now_fn=lambda: clock["now"], idempotency_ttl_sec=10.0)
        body = {"chatId": "wxid_owner_fixture", "chatType": "private", "clientMsgId": "wcm-ttl-000000001", "text": "ttl 测试"}
        _, r1 = service.send("text", dict(body))
        self.assertTrue(r1["ok"])
        clock["now"] += 5.0
        _, r2 = service.send("text", dict(body))
        self.assertIs(r2["deduplicated"], True)
        self.assertEqual(r2["messageId"], r1["messageId"])
        self.assertEqual(len(adapter.sent_log), 1)
        clock["now"] += 6.0  # 超过 10s TTL
        _, r3 = service.send("text", dict(body))
        self.assertIs(r3["deduplicated"], False)
        self.assertNotEqual(r3["messageId"], r1["messageId"])
        self.assertEqual(len(adapter.sent_log), 2)


if __name__ == "__main__":
    unittest.main()
