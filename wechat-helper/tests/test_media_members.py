"""媒体取回与路径受管 / 群成员 / 受管发送目录。"""

from __future__ import annotations

import os
import unittest

from support import HelperTestBase, call, make_adapter, make_app, send_body

from helper import contract as c
from helper.fake_adapter import FakeAdapter


class MediaTest(HelperTestBase):
    def setUp(self):
        super().setUp()
        self.adapter = make_adapter()
        self.app, self.service, _ = make_app(self.tmp, adapter=self.adapter)

    def _pull(self):
        st, page = call(self.app, "GET", "/v1/chats/wxid_owner_fixture/messages")
        self.assertEqual(st, 200)
        rich = next(m for m in page["messages"] if m["msgId"] == "wxmsg-fixture-0006")
        return rich

    def test_media_is_written_inside_managed_dir_and_reported_honestly(self):
        rich = self._pull()
        self.assertEqual(len(rich["media"]), 2)
        for item in rich["media"]:
            with self.subTest(mediaId=item["mediaId"]):
                st, body = call(self.app, "GET", f"/v1/messages/{rich['msgId']}/media/{item['mediaId']}")
                self.assertEqual(st, 200, body)
                self.assertTrue(body["ok"])
                media = body["media"]
                self.assertEqual(set(media.keys()), {"mediaId", "type", "mime", "sizeBytes", "durationMs", "width", "height", "path"})
                self.assertEqual(media["mediaId"], item["mediaId"])
                self.assertEqual(media["type"], item["type"])
                self.assertTrue(os.path.isabs(media["path"]))
                real_media = os.path.realpath(self.service.media_dir)
                real_path = os.path.realpath(media["path"])
                self.assertEqual(os.path.dirname(real_path), real_media)
                self.assertTrue(real_path.startswith(real_media + os.sep))
                self.assertTrue(os.path.isfile(real_path))
                self.assertEqual(media["sizeBytes"], os.path.getsize(real_path))
                self.assertGreater(media["sizeBytes"], 0)
                if item["type"] == "voice":
                    self.assertEqual(media["mime"], "audio/silk")
                    self.assertEqual(media["width"], 0)
                else:
                    self.assertEqual(media["mime"], "image/png")
                    self.assertEqual((media["width"], media["height"]), (1, 1))
        # 重复取回是幂等的（同一受管文件），不留随机文件名
        again = call(self.app, "GET", f"/v1/messages/{rich['msgId']}/media/{rich['media'][0]['mediaId']}")[1]
        self.assertEqual(again["media"]["path"], call(self.app, "GET", f"/v1/messages/{rich['msgId']}/media/{rich['media'][0]['mediaId']}")[1]["media"]["path"])
        self.assertEqual(len(os.listdir(self.service.media_dir)), 2)

    def test_media_not_found_and_bad_ids(self):
        rich = self._pull()
        cases = [
            ("/v1/messages/wxmsg-nope/media/media-fixture-0001", 404, "WECHAT_NOT_FOUND"),
            (f"/v1/messages/{rich['msgId']}/media/media-fixture-9999", 404, "WECHAT_NOT_FOUND"),
            (f"/v1/messages/{rich['msgId']}/media/..%2F..%2Fevil.png", 404, "WECHAT_NOT_FOUND"),
            ("/v1/messages/..%2F..%2Fetc/media/x", 404, "WECHAT_NOT_FOUND"),
            (f"/v1/messages/{rich['msgId']}/media/media-fixture-0001%00.png", 404, "WECHAT_NOT_FOUND"),
            ("/v1/messages//media/x", 404, "WECHAT_NOT_FOUND"),
        ]
        for target, status, code in cases:
            with self.subTest(target=target):
                st, body = call(self.app, "GET", target)
                self.assertEqual(st, status, body)
                self.assertEqual(body["code"], code)
                self.assertTrue(c.normalize_error_response(body)["ok"])
        # 未拉取过消息（新进程）→ 404，不猜路径
        app2, _, _ = make_app(self.tmp + os.sep + "second", adapter=make_adapter())
        st, body = call(app2, "GET", "/v1/messages/wxmsg-fixture-0006/media/media-fixture-0001")
        self.assertEqual(st, 404)
        self.assertEqual(body["code"], "WECHAT_NOT_FOUND")

    def test_adapter_returning_path_outside_media_dir_is_rejected(self):
        class EscapingAdapter(FakeAdapter):
            def fetch_media(self, msg_id, media_id, dest_dir):
                outside = os.path.join(os.path.dirname(os.path.abspath(dest_dir)), "escaped.bin")
                with open(outside, "wb") as fh:
                    fh.write(b"not managed")
                return {"mediaId": media_id, "type": "image", "mime": "image/png", "sizeBytes": 11, "durationMs": 0,
                        "width": 0, "height": 0, "path": outside}

        app, service, _ = make_app(self.tmp, adapter=EscapingAdapter(chats=[{"chatId": "wxid_owner_fixture", "chatType": "private", "name": "主人"}],
                                                                     messages={"wxid_owner_fixture": [self._rich_message()]}))
        call(app, "GET", "/v1/chats/wxid_owner_fixture/messages")
        st, body = call(app, "GET", "/v1/messages/wxmsg-fixture-0006/media/media-fixture-0001")
        self.assertEqual(st, 500, body)
        self.assertEqual(body["code"], "WECHAT_HELPER_ERROR")
        self.assertNotIn("escaped.bin", str(body))
        self.assertNotIn("path", body)
        self.assertTrue(c.normalize_error_response(body)["ok"])

    @staticmethod
    def _rich_message():
        from support import load_fixture
        return load_fixture("inbound", "private-rich.json")

    def test_media_download_failure_is_an_error_not_an_empty_file(self):
        rich = self._pull()
        media_id = rich["media"][0]["mediaId"]
        self.adapter.media_fail.add((rich["msgId"], media_id))
        st, body = call(self.app, "GET", f"/v1/messages/{rich['msgId']}/media/{media_id}")
        self.assertEqual(st, 500)
        self.assertFalse(body["ok"])
        self.assertEqual(body["code"], "WECHAT_HELPER_ERROR")
        self.assertTrue(c.normalize_error_response(body)["ok"])


class MembersTest(HelperTestBase):
    def test_group_members_and_private_not_found(self):
        app, _, _ = make_app(self.tmp, adapter=make_adapter())
        st, body = call(app, "GET", "/v1/chats/10001@chatroom/members")
        self.assertEqual(st, 200, body)
        self.assertTrue(body["ok"])
        self.assertEqual(len(body["members"]), 2)
        for m in body["members"]:
            self.assertEqual(set(m.keys()), {"userId", "name", "alias", "isAdmin"})
            self.assertTrue(m["userId"])
            self.assertIsInstance(m["name"], str)
            self.assertIsInstance(m["alias"], str)
            self.assertIsInstance(m["isAdmin"], bool)
        self.assertEqual([m["userId"] for m in body["members"]], ["wxid_bot_fixture", "wxid_friend_fixture"])
        self.assertEqual([m["isAdmin"] for m in body["members"]], [False, True])
        for target, status, code in (("/v1/chats/wxid_owner_fixture/members", 404, "WECHAT_NOT_FOUND"),
                                     ("/v1/chats/wxid_nobody/members", 404, "WECHAT_NOT_FOUND"),
                                     ("/v1/chats/wxid_owner%2Ffixture/members", 404, "WECHAT_NOT_FOUND")):
            st, body = call(app, "GET", target)
            self.assertEqual(st, status, target)
            self.assertEqual(body["code"], code)
            self.assertTrue(c.normalize_error_response(body)["ok"])


class ManagedSendPathTest(HelperTestBase):
    def _write(self, path, data=b"file-bytes"):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(data)
        return path

    def test_only_files_inside_managed_dirs_can_be_sent(self):
        app, service, adapter = make_app(self.tmp, adapter=make_adapter())
        inside_png = self._write(os.path.join(service.media_dir, "ok.png"))
        inside_voice = self._write(os.path.join(service.media_dir, "ok.silk"), b"#!SILK_V3fake")
        outside = self._write(os.path.join(self.tmp, "evil.png"))
        traversal = os.path.join(service.media_dir, "..", "evil.png")
        self.assertTrue(os.path.isfile(outside))

        # 受管目录内：允许
        for kind, fpath, extra in (("image", inside_png, {}), ("sticker", inside_png, {}), ("voice", inside_voice, {"durationMs": 3200})):
            cid = f"wcm-managed-{kind}-0001"
            st, res = call(app, "POST", f"/v1/send/{kind}", send_body(client_msg_id=cid, filePath=fpath, **extra))
            self.assertEqual(st, 200, res)
            self.assertIs(res["ok"], True, res)
            self.assertTrue(c.normalize_send_result(res)["result"]["ok"])
        self.assertEqual([e["kind"] for e in adapter.sent_log], ["image", "sticker", "voice"])
        self.assertEqual(adapter.sent_log[2]["durationMs"], 3200)
        self.assertEqual(adapter.sent_log[0]["filePathBase"], "ok.png")
        self.assertEqual(adapter.sent_log[0]["hasText"], False)

        # 受管目录外 / 穿越 / 不存在 / 目录 / 相对路径：400，且不进入发送
        n_before = len(adapter.sent_log)
        bad_paths = [outside, traversal, os.path.join(service.media_dir, "missing.png"), service.media_dir, "ok.png",
                     inside_png + "\x00.png"]
        for i, bad in enumerate(bad_paths):
            with self.subTest(bad=bad):
                st, body = call(app, "POST", "/v1/send/image", {"chatId": "wxid_owner_fixture", "chatType": "private",
                                                                "clientMsgId": f"wcm-managed-bad-{i:04d}", "filePath": bad})
                self.assertEqual(st, 400, body)
                self.assertEqual(body["code"], "WECHAT_INVALID_SEND_REQUEST")
                self.assertTrue(c.normalize_error_response(body)["ok"])
        self.assertEqual(len(adapter.sent_log), n_before)

    def test_extra_send_dir_is_allowed_only_when_configured(self):
        extra = os.path.join(self.tmp, "approved")
        f = self._write(os.path.join(extra, "pic.png"))
        body = {"chatId": "wxid_owner_fixture", "chatType": "private", "clientMsgId": "wcm-extradir-00001", "filePath": f}
        app_no, _, _ = make_app(os.path.join(self.tmp, "no"), adapter=make_adapter())
        st, res = call(app_no, "POST", "/v1/send/image", dict(body))
        self.assertEqual(st, 400)
        self.assertEqual(res["code"], "WECHAT_INVALID_SEND_REQUEST")
        app_yes, _, adapter_yes = make_app(os.path.join(self.tmp, "yes"), adapter=make_adapter(), send_dirs=[extra])
        st, res = call(app_yes, "POST", "/v1/send/image", dict(body))
        self.assertEqual(st, 200, res)
        self.assertIs(res["ok"], True, res)
        self.assertEqual(len(adapter_yes.sent_log), 1)


if __name__ == "__main__":
    unittest.main()
