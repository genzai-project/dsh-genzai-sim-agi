"""会话列表 / 增量轮询 / 历史翻页 / 去重 / 自消息过滤 / 游标边界。"""

from __future__ import annotations

import unittest

from support import HelperTestBase, call, make_adapter, make_app, make_msg

from helper import contract as c


class MessagesTest(HelperTestBase):
    def setUp(self):
        super().setUp()
        self.adapter = make_adapter()
        self.app, self.service, _ = make_app(self.tmp, adapter=self.adapter)

    def _msgs(self, chat_id="wxid_owner_fixture", query=""):
        status, body = call(self.app, "GET", f"/v1/chats/{chat_id}/messages{query}")
        self.assertEqual(status, 200, body)
        self.assertTrue(body["ok"])
        return body

    def test_list_chats(self):
        status, body = call(self.app, "GET", "/v1/chats")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        ids = {chat["chatId"] for chat in body["chats"]}
        self.assertEqual(ids, {"wxid_owner_fixture", "wxid_friend_fixture", "10001@chatroom"})
        for chat in body["chats"]:
            self.assertEqual(set(chat.keys()), {"chatId", "chatType", "name", "lastMessageAt", "unreadCount", "lastMessageId"})
            self.assertIn(chat["chatType"], ("private", "group"))
            self.assertIsInstance(chat["name"], str)
            self.assertIsInstance(chat["lastMessageAt"], int)
            self.assertGreaterEqual(chat["unreadCount"], 0)
        owner = next(c for c in body["chats"] if c["chatId"] == "wxid_owner_fixture")
        self.assertEqual(owner["name"], "主人")
        self.assertEqual(owner["lastMessageAt"], 1800000005000)
        self.assertEqual(owner["lastMessageId"], "wxmsg-fixture-0006")

    def test_initial_page_then_incremental_cursor(self):
        page = self._msgs()
        msgs = page["messages"]
        self.assertEqual([m["msgId"] for m in msgs], ["wxmsg-fixture-0001", "wxmsg-fixture-0006"])
        self.assertEqual([m["timestamp"] for m in msgs], sorted(m["timestamp"] for m in msgs))
        self.assertIsInstance(page["nextCursor"], str)
        self.assertFalse(page["hasMore"])
        rich = msgs[1]
        self.assertEqual(rich["quote"]["msgId"], "wxmsg-fixture-0001")
        self.assertTrue(rich["quotedMe"])
        self.assertEqual([m["type"] for m in rich["media"]], ["image", "voice"])
        for m in msgs:
            norm = c.normalize_inbound_message(m)
            self.assertTrue(norm["ok"], norm)
            self.assertEqual(set(m.keys()), {"msgId", "chatId", "chatType", "senderId", "senderName", "text", "timestamp",
                                             "mentionedMe", "quote", "quotedMe", "media"})
        # 无新消息：空数组 + nextCursor 保持
        again = self._msgs(query=f"?since={page['nextCursor']}")
        self.assertEqual(again["messages"], [])
        self.assertEqual(again["nextCursor"], page["nextCursor"])
        self.assertFalse(again["hasMore"])

    def test_incremental_returns_only_new_messages_in_order(self):
        page = self._msgs()
        cursor = page["nextCursor"]
        self.adapter.inject_message("wxid_owner_fixture", make_msg("wxmsg-new-0001", chat_id="wxid_owner_fixture", sender_id="wxid_owner_fixture", sender_name="主人",
                                                                  text="新消息一", timestamp=1800000009000))
        # 自己发的不算入站（FakeAdapter 标记 _fromSelf）
        self.adapter.inject_message("wxid_owner_fixture", make_msg("wxmsg-self-0001", chat_id="wxid_owner_fixture", sender_id="wxid_bot_fixture", sender_name="小助手（夹具）",
                                                                  text="我自己发的", timestamp=1800000009500), from_self=True)
        self.adapter.inject_message("wxid_owner_fixture", make_msg("wxmsg-new-0002", chat_id="wxid_owner_fixture", sender_id="wxid_owner_fixture", sender_name="主人",
                                                                  text="新消息二", timestamp=1800000010000))
        got = self._msgs(query=f"?since={cursor}")
        self.assertEqual([m["msgId"] for m in got["messages"]], ["wxmsg-new-0001", "wxmsg-new-0002"])
        self.assertNotEqual(got["nextCursor"], cursor)
        self.assertFalse(got["hasMore"])
        none = self._msgs(query=f"?since={got['nextCursor']}")
        self.assertEqual(none["messages"], [])
        self.assertEqual(none["nextCursor"], got["nextCursor"])

    def test_self_messages_excluded_even_if_adapter_leaks_them(self):
        self.adapter.inject_message("wxid_owner_fixture", make_msg("wxmsg-self-leak", chat_id="wxid_owner_fixture", sender_id="wxid_bot_fixture", sender_name="小助手（夹具）",
                                                                  text="自己发的", timestamp=1800000020000))
        page = self._msgs()
        self.assertNotIn("wxmsg-self-leak", [m["msgId"] for m in page["messages"]])

    def test_invalid_and_duplicate_messages_are_dropped_not_fatal(self):
        self.adapter.inject_message("wxid_owner_fixture", {"msgId": "bad-1", "chatId": "wxid_owner_fixture", "chatType": "private",
                                                          "senderId": "wxid_owner_fixture", "senderName": "主人", "timestamp": "not-a-number"})
        self.adapter.inject_message("wxid_owner_fixture", make_msg("wrong-chat-msg", chat_id="other_chat", sender_id="wxid_owner_fixture"))
        self.adapter.inject_message("wxid_owner_fixture", make_msg("dup-0001", chat_id="wxid_owner_fixture", sender_id="wxid_owner_fixture", sender_name="主人", timestamp=1800000030000))
        self.adapter.inject_message("wxid_owner_fixture", make_msg("dup-0001", chat_id="wxid_owner_fixture", sender_id="wxid_owner_fixture", sender_name="主人", timestamp=1800000030000))
        page = self._msgs()
        ids = [m["msgId"] for m in page["messages"]]
        self.assertEqual(ids.count("dup-0001"), 1)
        self.assertNotIn("bad-1", ids)
        self.assertNotIn("wrong-chat-msg", ids)
        for m in page["messages"]:
            self.assertTrue(c.normalize_inbound_message(m)["ok"])

    def test_history_pagination_with_before(self):
        page = self._msgs("10001@chatroom", "?limit=2")
        self.assertEqual(len(page["messages"]), 2)
        self.assertTrue(page["hasMore"])
        self.assertEqual([m["msgId"] for m in page["messages"]], ["wxmsg-fixture-0004", "wxmsg-fixture-0005"])
        older = self._msgs("10001@chatroom", f"?before={page['messages'][0]['msgId']}&limit=2")
        self.assertEqual([m["msgId"] for m in older["messages"]], ["wxmsg-fixture-0002", "wxmsg-fixture-0003"])
        self.assertFalse(older["hasMore"])
        self.assertIsNone(older["nextCursor"])
        # 更早翻页返回空、hasMore=false
        empty = self._msgs("10001@chatroom", f"?before={older['messages'][0]['msgId']}&limit=2")
        self.assertEqual(empty["messages"], [])
        self.assertFalse(empty["hasMore"])
        # 不存在的 before → 404
        status, body = call(self.app, "GET", "/v1/chats/10001@chatroom/messages?before=wxmsg-nope")
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "WECHAT_NOT_FOUND")
        self.assertTrue(c.normalize_error_response(body)["ok"])

    def test_limit_clamping_and_invalid_query(self):
        for i in range(120):
            self.adapter.inject_message("10001@chatroom", make_msg(f"bulk-{i:03d}", chat_id="10001@chatroom", chat_type="group",
                                                                   sender_id="wxid_friend_fixture", sender_name="朋友",
                                                                   text=f"批量 {i}", timestamp=1800000100000 + i * 1000))
        default_page = self._msgs("10001@chatroom")
        self.assertEqual(len(default_page["messages"]), 50)
        self.assertTrue(default_page["hasMore"])
        self.assertEqual(len(self._msgs("10001@chatroom", "?limit=1000")["messages"]), 100)
        self.assertEqual(len(self._msgs("10001@chatroom", "?limit=0")["messages"]), 1)
        self.assertEqual(len(self._msgs("10001@chatroom", "?limit=-7")["messages"]), 1)
        for bad in ("abc", "1.5"):
            status, body = call(self.app, "GET", f"/v1/chats/10001@chatroom/messages?limit={bad}")
            self.assertEqual(status, 400, bad)
            self.assertEqual(body["code"], "WECHAT_INVALID_REQUEST")

    def test_bad_cursors_and_params(self):
        page = self._msgs()
        for since in ("garbage", "fc1.!!!!", "fc1." + "eyJ2IjoxLCJpIjo5OTl9"):
            status, body = call(self.app, "GET", f"/v1/chats/wxid_owner_fixture/messages?since={since}")
            self.assertEqual(status, 404, since)
            self.assertEqual(body["code"], "WECHAT_NOT_FOUND")
            self.assertTrue(c.normalize_error_response(body)["ok"])
        status, body = call(self.app, "GET", f"/v1/chats/wxid_owner_fixture/messages?since={page['nextCursor']}&before={page['messages'][0]['msgId']}")
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "WECHAT_INVALID_REQUEST")
        # 空 since 等同不传（首次拉取）
        blank = self._msgs(query="?since=")
        self.assertEqual([m["msgId"] for m in blank["messages"]], ["wxmsg-fixture-0001", "wxmsg-fixture-0006"])
        self.assertIsInstance(blank["nextCursor"], str)

    def test_unknown_or_malicious_chat_id(self):
        for target in ("/v1/chats/wxid_nobody/messages", "/v1/chats/wxid_owner%2Ffixture/messages", "/v1/chats/wxid_owner_fixture%00/messages",
                       "/v1/chats/..%2F..%2Fetc/messages"):
            status, body = call(self.app, "GET", target)
            self.assertEqual(status, 404, target)
            self.assertEqual(body["code"], "WECHAT_NOT_FOUND")
        status, body = call(self.app, "GET", "/v1/chats/10001@chatroom/messages")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["messages"]), 4)
        self.assertTrue(all(m["chatType"] == "group" for m in body["messages"]))
        self.assertTrue(any(m["mentionedMe"] for m in body["messages"]))
        self.assertTrue(any(m["quotedMe"] for m in body["messages"]))


if __name__ == "__main__":
    unittest.main()
