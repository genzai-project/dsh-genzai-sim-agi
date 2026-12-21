"""朋友圈（S3：读取可用、互动明确 FEATURE_DISABLED）与标记已读。"""

from __future__ import annotations

import copy
import unittest

from support import HelperTestBase, call, make_adapter, make_app

from helper import contract as c

MOMENTS = [
    {"momentId": "moment-fixture-0003", "authorId": "wxid_friend_fixture", "authorName": "朋友", "text": "最新一条",
     "timestamp": 1800000030000, "media": [], "likeCount": 0, "likedByMe": False, "comments": [], "cursor": "c0"},
    {"momentId": "moment-fixture-0002", "authorId": "wxid_owner_fixture", "authorName": "主人", "text": "第二条",
     "timestamp": 1800000020000, "media": [{"mediaId": "mm-1", "type": "image", "mime": "image/jpeg", "sizeBytes": 10, "durationMs": 0, "width": 10, "height": 10}],
     "likeCount": 1, "likedByMe": True, "comments": [{"commentId": "cm-1", "authorId": "wxid_bot_fixture", "authorName": "小助手",
                                                         "text": "确实", "timestamp": 1800000025000}], "cursor": "c1"},
    {"momentId": "moment-fixture-0001", "authorId": "wxid_friend_fixture", "authorName": "朋友", "text": "最早一条",
     "timestamp": 1800000010000, "media": [], "likeCount": 0, "likedByMe": False, "comments": [], "cursor": "c2"},
]


class MomentsTest(HelperTestBase):
    def _app(self, **kw):
        adapter = make_adapter(moments=copy.deepcopy(MOMENTS), **{k: v for k, v in kw.items() if k in ("moments_enabled",)})
        app, service, _ = make_app(self.tmp, adapter=adapter)
        return app, service, adapter

    def test_moments_read_pagination(self):
        app, _, _ = self._app()
        st, body = call(app, "GET", "/v1/moments?limit=2")
        self.assertEqual(st, 200, body)
        self.assertTrue(body["ok"])
        self.assertEqual([m["momentId"] for m in body["moments"]], ["moment-fixture-0003", "moment-fixture-0002"])
        self.assertEqual(body["nextCursor"], "2")
        for m in body["moments"]:
            for key in ("momentId", "authorId", "authorName", "text", "timestamp", "media", "likeCount", "likedByMe", "comments", "cursor"):
                self.assertIn(key, m)
        st, body2 = call(app, "GET", "/v1/moments?before=2&limit=2")
        self.assertEqual(st, 200)
        self.assertEqual([m["momentId"] for m in body2["moments"]], ["moment-fixture-0001"])
        self.assertIsNone(body2["nextCursor"])
        st, full = call(app, "GET", "/v1/moments")
        self.assertEqual(len(full["moments"]), 3)
        self.assertIsNone(full["nextCursor"])
        # 时间倒序（最新在前）
        self.assertEqual(sorted(full["moments"], key=lambda m: -m["timestamp"]), full["moments"])
        self.assertEqual(len(call(app, "GET", "/v1/moments?limit=0")[1]["moments"]), 1)
        self.assertEqual(len(call(app, "GET", "/v1/moments?limit=1000")[1]["moments"]), 3)
        for bad in ("abc", "1.5"):
            st, err = call(app, "GET", f"/v1/moments?limit={bad}")
            self.assertEqual(st, 400)
            self.assertEqual(err["code"], "WECHAT_INVALID_REQUEST")
        for bad_before in ("abc", "99"):
            st, err = call(app, "GET", f"/v1/moments?before={bad_before}")
            self.assertEqual(st, 404, bad_before)
            self.assertEqual(err["code"], "WECHAT_NOT_FOUND")
            self.assertTrue(c.normalize_error_response(err)["ok"])

    def test_moments_read_disabled_and_empty(self):
        app, _, _ = self._app()
        st, body = call(app, "GET", "/v1/moments")
        self.assertEqual(st, 200)
        self.assertEqual(body["moments"], MOMENTS)
        app_dis, service_dis, _ = make_app(self.tmp + "-dis", adapter=make_adapter(moments=[], moments_enabled=False))
        try:
            st, body = call(app_dis, "GET", "/v1/moments")
            self.assertEqual(st, 409, body)
            self.assertFalse(body["ok"])
            self.assertEqual(body["code"], "WECHAT_FEATURE_DISABLED")
            self.assertTrue(c.normalize_error_response(body)["ok"])
        finally:
            import shutil
            base = os.path.realpath(__import__("tempfile").gettempdir())
            target = os.path.realpath(self.tmp + "-dis")
            if os.path.dirname(target) == base and os.path.basename(target).startswith("genzai-s3-test-"):
                shutil.rmtree(target, ignore_errors=True)

    def test_moment_actions_are_explicitly_disabled_and_validate_bodies(self):
        app, _, adapter = self._app()
        valid = {
            "like": {"momentId": "moment-fixture-0002", "clientMsgId": "wcm-moment-like-0001"},
            "comment": {"momentId": "moment-fixture-0002", "text": "好耶", "clientMsgId": "wcm-moment-comment-01"},
            "publish": {"text": "今天天气不错", "clientMsgId": "wcm-moment-publish-1"},
        }
        for action, body in valid.items():
            with self.subTest(action=action):
                st, res = call(app, "POST", f"/v1/moments/{action}", body)
                self.assertEqual(st, 409, res)
                self.assertFalse(res["ok"])
                self.assertEqual(res["code"], "WECHAT_FEATURE_DISABLED")
                self.assertTrue(res["hint"])
                self.assertTrue(c.normalize_error_response(res)["ok"])
        bad_bodies = [
            ("like", {"momentId": "m1"}),  # 缺 clientMsgId
            ("like", {"clientMsgId": "wcm-moment-like-0001"}),  # 缺 momentId
            ("like", {"momentId": " ", "clientMsgId": "wcm-moment-like-0001"}),
            ("like", {"momentId": "m1", "clientMsgId": "short"}),
            ("comment", {"momentId": "m1", "text": "  ", "clientMsgId": "wcm-moment-comment-01"}),
            ("comment", {"momentId": "m1", "text": "x", "clientMsgId": "wcm-moment-comment-01", "replyToCommentId": 5}),
            ("publish", {"clientMsgId": "wcm-moment-publish-1"}),
            ("publish", {"text": "x", "mediaPaths": "not-a-list", "clientMsgId": "wcm-moment-publish-1"}),
            ("publish", {"text": "x", "mediaPaths": [5], "clientMsgId": "wcm-moment-publish-1"}),
        ]
        for action, body in bad_bodies:
            with self.subTest(action=action, body=body):
                st, err = call(app, "POST", f"/v1/moments/{action}", body)
                self.assertEqual(st, 400, err)
                self.assertEqual(err["code"], "WECHAT_INVALID_REQUEST")
        st, err = call(app, "POST", "/v1/moments/share", {"clientMsgId": "wcm-moment-share-001"})
        self.assertEqual(st, 404)
        self.assertEqual(err["code"], "WECHAT_NOT_FOUND")
        self.assertEqual(adapter._moments, MOMENTS)  # 互动没有改动任何数据


class MarkReadTest(HelperTestBase):
    def test_read_is_feature_disabled_by_default_and_never_fakes_success(self):
        app, _, adapter = make_app(self.tmp, adapter=make_adapter())
        for body in ({}, {"upToMessageId": "wxmsg-fixture-0006"}):
            st, res = call(app, "POST", "/v1/chats/wxid_owner_fixture/read", body)
            self.assertEqual(st, 409, res)
            self.assertFalse(res["ok"])
            self.assertEqual(res["code"], "WECHAT_FEATURE_DISABLED")
            self.assertTrue(c.normalize_error_response(res)["ok"])
        self.assertEqual(adapter.read_markers, [])
        st, err = call(app, "POST", "/v1/chats/wxid_nobody/read", {})
        self.assertEqual(st, 404)
        self.assertEqual(err["code"], "WECHAT_NOT_FOUND")
        for bad in ({"upToMessageId": ""}, {"upToMessageId": 123}, {"upToMessageId": "   "}):
            st, err = call(app, "POST", "/v1/chats/wxid_owner_fixture/read", bad)
            self.assertEqual(st, 400, bad)
            self.assertEqual(err["code"], "WECHAT_INVALID_REQUEST")

    def test_read_succeeds_only_when_adapter_supports_it(self):
        adapter = make_adapter(mark_read_supported=True)
        app, _, _ = make_app(self.tmp, adapter=adapter)
        st, res = call(app, "POST", "/v1/chats/10001@chatroom/read", {"upToMessageId": "wxmsg-fixture-0005"})
        self.assertEqual(st, 200, res)
        self.assertEqual(res, {"ok": True})
        self.assertEqual(adapter.read_markers, [("10001@chatroom", "wxmsg-fixture-0005")])
        st, res = call(app, "POST", "/v1/chats/10001@chatroom/read", {})
        self.assertEqual(st, 200)
        self.assertEqual(adapter.read_markers[-1], ("10001@chatroom", None))


import os  # noqa: E402

if __name__ == "__main__":
    unittest.main()
