"""P73-S6：媒体发送（image/sticker/voice）、朋友圈快照与脚本化朋友圈互动。只用 fake adapter 与临时目录。"""

from __future__ import annotations

import copy
import json
import os
import unittest

from support import HelperTestBase, call, make_adapter, make_app, make_msg, unique_id

from helper import contract as c

MOMENTS = [
    {"momentId": "moment-fixture-0002", "authorId": "wxid_owner_fixture", "authorName": "主人", "text": "第二条",
     "timestamp": 1800000020000, "media": [], "likeCount": 0, "likedByMe": False, "comments": [], "cursor": "c0"},
    {"momentId": "moment-fixture-0001", "authorId": "wxid_friend_fixture", "authorName": "朋友", "text": "最早一条",
     "timestamp": 1800000010000, "media": [], "likeCount": 0, "likedByMe": False, "comments": [], "cursor": "c1"},
]


class RichMediaSendTest(HelperTestBase):
    def _media_file(self, service, name="pic.png"):
        path = os.path.join(service.media_dir, name)
        with open(path, "wb") as fh:
            fh.write(b"\x89PNG\r\n\x1a\nfake")
        return path

    def _body(self, file_path, **extra):
        body = {"chatId": "wxid_owner_fixture", "chatType": "private", "clientMsgId": unique_id("wcm-media"),
                "filePath": file_path}
        body.update(extra)
        return body

    def test_fake_sends_image_sticker_voice_and_records_kind(self):
        adapter = make_adapter()
        app, service, _ = make_app(self.tmp, adapter=adapter)
        for kind in ("image", "sticker", "voice"):
            with self.subTest(kind=kind):
                path = self._media_file(service, f"{kind}.bin")
                st, res = call(app, "POST", f"/v1/send/{kind}", self._body(path))
                self.assertEqual(st, 200, res)
                self.assertTrue(res["ok"], res)
                self.assertEqual(res["deduplicated"], False)
                self.assertIn(res["messageId"], res["messageIds"])
                self.assertIn(res["channel"], c.SEND_CHANNELS)
                self.assertEqual(c.normalize_send_result(res)["ok"], True)
                self.assertEqual(adapter.sent_log[-1]["kind"], kind)
        self.assertEqual([x["kind"] for x in adapter.sent_log], ["image", "sticker", "voice"])

    def test_media_path_outside_managed_dir_or_missing_is_rejected_without_send(self):
        adapter = make_adapter()
        app, service, _ = make_app(self.tmp, adapter=adapter)
        outside = os.path.join(self.tmp, "outside.png")
        with open(outside, "wb") as fh:
            fh.write(b"x")
        # self.tmp 是 dataDir 的父目录，不是 media/：在受管目录之外
        for body in (self._body(outside), self._body(os.path.join(service.media_dir, "nope.png")),
                     self._body("relative.png")):
            st, err = call(app, "POST", "/v1/send/image", body)
            self.assertEqual(st, 400, err)
            self.assertEqual(err["code"], "WECHAT_INVALID_SEND_REQUEST")
            self.assertTrue(c.normalize_error_response(err)["ok"])
        self.assertEqual(adapter.sent_log, [])

    def test_media_scripted_failure_and_idempotent_replay(self):
        adapter = make_adapter(send_script=[
            {"ok": False, "code": "WECHAT_FEATURE_DISABLED", "error": "表情发送未开放", "hint": "如实告知"},
            {"ok": False, "code": "WECHAT_SEND_UNKNOWN", "error": "没有读到 id", "hint": "先对账", "channel": "uia"},
            {"ok": True, "channel": "uia", "foregroundTouched": True},
        ])
        app, service, _ = make_app(self.tmp, adapter=adapter)
        path = self._media_file(service)
        cid = unique_id("wcm-sticker")
        st, res = call(app, "POST", "/v1/send/sticker", self._body(path, clientMsgId=cid))
        self.assertEqual(st, 200)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "WECHAT_FEATURE_DISABLED")
        # 同一 id 重放原失败结果（deduplicated:true），不消耗脚本、不再次发送
        st, again = call(app, "POST", "/v1/send/sticker", self._body(path, clientMsgId=cid))
        self.assertEqual(st, 200)
        self.assertEqual(again["code"], "WECHAT_FEATURE_DISABLED")
        self.assertTrue(again["deduplicated"])
        self.assertEqual(len(adapter.sent_log), 1)
        # 换新 id 得到下一条脚本：unknown 原样上报
        st, res = call(app, "POST", "/v1/send/image", self._body(path))
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
        # 同一 id 不同内容 → 409
        st, err = call(app, "POST", "/v1/send/image", self._body(path, clientMsgId=res["clientMsgId"], chatId="wxid_friend_fixture"))
        self.assertEqual(st, 409)
        self.assertEqual(err["code"], "WECHAT_INVALID_REQUEST")
        st, res = call(app, "POST", "/v1/send/voice", self._body(path, durationMs=1200))
        self.assertTrue(res["ok"], res)
        self.assertEqual(adapter.sent_log[-1]["kind"], "voice")
        self.assertEqual(adapter.sent_log[-1]["durationMs"], 1200)

    def test_inbound_media_is_downloaded_to_managed_dir(self):
        media = [{"mediaId": "m-img-1", "type": "image", "mime": "image/png", "sizeBytes": 0, "durationMs": 0, "width": 1, "height": 1},
                 {"mediaId": "m-stk-1", "type": "sticker", "mime": "image/png", "sizeBytes": 0, "durationMs": 0, "width": 1, "height": 1},
                 {"mediaId": "m-voi-1", "type": "voice", "mime": "audio/silk", "sizeBytes": 0, "durationMs": 1500, "width": 0, "height": 0}]
        adapter = make_adapter(messages={"wxid_owner_fixture": [make_msg("wxmsg-media-1", chat_id="wxid_owner_fixture",
                                                                         sender_id="wxid_owner_fixture", text="", media=media)]})
        app, service, _ = make_app(self.tmp, adapter=adapter)
        st, page = call(app, "GET", "/v1/chats/wxid_owner_fixture/messages?limit=30")
        self.assertEqual(st, 200, page)
        msg = next(m for m in page["messages"] if m["msgId"] == "wxmsg-media-1")
        self.assertEqual([m["type"] for m in msg["media"]], ["image", "sticker", "voice"])
        for item in msg["media"]:
            st, res = call(app, "GET", f"/v1/messages/wxmsg-media-1/media/{item['mediaId']}")
            self.assertEqual(st, 200, res)
            media_out = res["media"]
            self.assertEqual(media_out["type"], item["type"])
            real = os.path.normcase(os.path.realpath(media_out["path"]))
            base = os.path.normcase(os.path.realpath(service.media_dir))
            self.assertTrue(real.startswith(base + os.sep), real)
            self.assertTrue(os.path.isfile(real))
            self.assertEqual(media_out["sizeBytes"], os.path.getsize(real))
        # 未拉取过的 msgId → 404
        st, err = call(app, "GET", "/v1/messages/wxmsg-never-seen/media/m-img-1")
        self.assertEqual(st, 404)
        self.assertEqual(err["code"], "WECHAT_NOT_FOUND")


class MomentsSnapshotAndActionsTest(HelperTestBase):
    def _app(self, **kw):
        adapter = make_adapter(moments=copy.deepcopy(MOMENTS), **kw)
        app, service, _ = make_app(self.tmp, adapter=adapter)
        return app, service, adapter

    def test_list_moments_writes_snapshot_latest_json_and_old_pages_do_not_overwrite(self):
        app, service, _ = self._app()
        snapshot_file = os.path.join(service.data_dir, "moments", "latest.json")
        self.assertFalse(os.path.exists(snapshot_file))
        st, body = call(app, "GET", "/v1/moments?limit=1")
        self.assertEqual(st, 200, body)
        self.assertEqual(len(body["moments"]), 1)
        self.assertTrue(os.path.isfile(snapshot_file))
        snap = json.load(open(snapshot_file, encoding="utf-8"))
        self.assertEqual(snap["version"], 1)
        self.assertEqual(snap["count"], 1)
        self.assertEqual(snap["moments"], body["moments"])
        self.assertTrue(snap["updatedAt"].endswith("Z"))
        # 翻旧页（before 非空）不覆盖最新快照
        st, body2 = call(app, "GET", "/v1/moments?before=1&limit=1")
        self.assertEqual(st, 200, body2)
        self.assertEqual(json.load(open(snapshot_file, encoding="utf-8"))["moments"], body["moments"])
        # 重新读第一页 → 快照更新
        st, full = call(app, "GET", "/v1/moments")
        snap2 = json.load(open(snapshot_file, encoding="utf-8"))
        self.assertEqual(snap2["count"], 2)
        self.assertEqual(snap2["moments"], full["moments"])
        # 读取不写聊天记忆目录/文件（只写自己的 moments/latest.json）
        self.assertEqual(sorted(os.listdir(os.path.join(service.data_dir, "moments"))), ["latest.json"])
        for m in full["moments"]:
            self.assertIn("momentId", m)

    def _enabled_app(self, **kw):
        kw.setdefault("moment_actions_supported", True)
        return self._app(**kw)

    def test_moment_actions_enabled_success_shapes_and_idempotency(self):
        adapter = {}
        app, service, _ = self._enabled_app()
        adapter = service.adapter
        like_body = {"momentId": "moment-fixture-0002", "clientMsgId": unique_id("wcm-like")}
        st, res = call(app, "POST", "/v1/moments/like", like_body)
        self.assertEqual(st, 200, res)
        self.assertTrue(res["ok"])
        self.assertEqual(res["momentId"], "moment-fixture-0002")
        self.assertTrue(res["liked"])
        self.assertIn(res["channel"], c.SEND_CHANNELS)
        self.assertIsInstance(res["foregroundTouched"], bool)
        self.assertFalse(res["deduplicated"])
        st, replay = call(app, "POST", "/v1/moments/like", like_body)
        self.assertEqual(st, 200)
        self.assertEqual(replay["liked"], True)
        self.assertTrue(replay["deduplicated"])
        self.assertEqual(len(adapter.moment_log), 1)
        st, err = call(app, "POST", "/v1/moments/like", {**like_body, "momentId": "moment-other"})
        self.assertEqual(st, 409)
        self.assertEqual(err["code"], "WECHAT_INVALID_REQUEST")
        comment_body = {"momentId": "moment-fixture-0002", "text": "好耶", "clientMsgId": unique_id("wcm-cmt"),
                        "replyToCommentId": "cm-1"}
        st, res = call(app, "POST", "/v1/moments/comment", comment_body)
        self.assertEqual(st, 200, res)
        self.assertTrue(res["ok"])
        self.assertTrue(res["commentId"])
        self.assertEqual(res["momentId"], "moment-fixture-0002")
        self.assertEqual(adapter.moment_log[-1]["action"], "comment")
        self.assertEqual(adapter.moment_log[-1]["replyToCommentId"], "cm-1")
        # 发布：只接受受管 media 目录里的 mediaPaths；不在受管目录 → 400 且不落适配层
        outside = os.path.join(self.tmp, "outside.png")
        with open(outside, "wb") as fh:
            fh.write(b"x")
        st, err = call(app, "POST", "/v1/moments/publish", {"text": "hi", "mediaPaths": [outside],
                                                            "clientMsgId": unique_id("wcm-pub")})
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "WECHAT_INVALID_SEND_REQUEST")
        inside = os.path.join(service.media_dir, "moment.png")
        with open(inside, "wb") as fh:
            fh.write(b"x")
        pub_body = {"text": "今天天气不错", "mediaPaths": [inside], "clientMsgId": unique_id("wcm-pub")}
        st, res = call(app, "POST", "/v1/moments/publish", pub_body)
        self.assertEqual(st, 200, res)
        self.assertTrue(res["ok"])
        self.assertTrue(res["momentId"].startswith("fake-moment-"))
        self.assertEqual(adapter.moment_log[-1]["action"], "publish")
        self.assertEqual(adapter.moment_log[-1]["mediaCount"], 1)

    def test_scripted_moment_failures_never_report_success_and_replay_by_id(self):
        app, service, adapter = self._enabled_app(moment_script=[
            {"ok": False, "code": "WECHAT_FEATURE_DISABLED", "error": "真机朋友圈互动未验", "hint": "如实告知"},
            {"ok": False, "code": "WECHAT_SEND_UNKNOWN", "error": "结果未知", "hint": "只读对账"},
            {"ok": True, "channel": "unknown", "foregroundTouched": False},   # 成功却没有合法 channel → 不谎报
            {"ok": True, "channel": "uia", "foregroundTouched": False, "liked": False},  # 缺 liked:true → 不谎报
            {"raise": "WECHAT_NOT_FOUND", "error": "动态不存在", "hint": "刷新快照"},
        ])
        body = {"momentId": "moment-fixture-0002", "clientMsgId": unique_id("wcm-like")}
        st, res = call(app, "POST", "/v1/moments/like", body)
        self.assertEqual(st, 200)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "WECHAT_FEATURE_DISABLED")
        st, replay = call(app, "POST", "/v1/moments/like", body)
        self.assertEqual(st, 200)
        self.assertEqual(replay["code"], "WECHAT_FEATURE_DISABLED")
        self.assertTrue(replay["deduplicated"])
        st, res = call(app, "POST", "/v1/moments/like", {"momentId": "moment-fixture-0002", "clientMsgId": unique_id("wcm-like")})
        self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
        st, res = call(app, "POST", "/v1/moments/like", {"momentId": "moment-fixture-0002", "clientMsgId": unique_id("wcm-like")})
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
        st, res = call(app, "POST", "/v1/moments/like", {"momentId": "moment-fixture-0002", "clientMsgId": unique_id("wcm-like")})
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "WECHAT_SEND_UNKNOWN")
        st, err = call(app, "POST", "/v1/moments/like", {"momentId": "moment-fixture-0002", "clientMsgId": unique_id("wcm-like")})
        self.assertEqual(st, 500)
        self.assertEqual(err["code"], "WECHAT_NOT_FOUND")
        self.assertEqual(len(adapter.moment_log), 5)

    def test_moments_snapshot_not_written_when_adapter_disabled(self):
        app, service, _ = make_app(self.tmp, adapter=make_adapter(moments=[], moments_enabled=False))
        st, err = call(app, "GET", "/v1/moments")
        self.assertEqual(st, 409)
        self.assertEqual(err["code"], "WECHAT_FEATURE_DISABLED")
        self.assertFalse(os.path.exists(os.path.join(service.data_dir, "moments", "latest.json")))


if __name__ == "__main__":
    unittest.main()
