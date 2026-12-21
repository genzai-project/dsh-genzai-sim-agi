"""子进程端到端：真实 server.py + --adapter fake + 临时目录。

覆盖：启动写状态文件、Bearer 鉴权、健康/会话/消息/发送幂等/脚本化失败、日志脱敏、
重复启动拒绝且不抢状态文件、优雅退出清理状态/锁、被强杀后的过期状态回收、
fake 必须显式 --data-dir、只允许回环绑定；以及 --adapter vendor 在缺依赖环境下的降级健康报告。
"""

from __future__ import annotations

import http.client
import json
import os
import signal
import subprocess
import sys
import time
import unittest

from support import HELPER_ROOT, REPO_ROOT, HelperTestBase

from helper.real_adapter import missing_dependencies

SERVER = os.path.join(HELPER_ROOT, "server.py")
FAKE = "fake"
PY = sys.executable


def _env():
    return dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8", PYTHONUTF8="1")


def start_helper(data_dir: str, *, adapter: str = "fake", with_fixtures: bool = True, expected: str | None = "wxid_bot_fixture",
                 extra_args: list[str] | None = None, cwd: str | None = None, state_file: str | None = None):
    os.makedirs(data_dir, exist_ok=True)
    cmd = [PY, SERVER, "--adapter", adapter, "--data-dir", data_dir]
    if adapter == "fake" and with_fixtures:
        cmd.append("--with-fixtures")
    if expected:
        cmd += ["--expected-account", expected]
    if state_file:
        cmd += ["--state-file", state_file]
    cmd += list(extra_args or [])
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, cwd=cwd or data_dir,
                            env=_env(), text=True, encoding="utf-8", errors="replace", creationflags=flags)


def wait_state(state_file: str, proc: subprocess.Popen, timeout: float = 20.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            out, err = proc.communicate(timeout=5)
            raise AssertionError(f"helper 进程提前退出 rc={proc.returncode}\nstdout={out[:2000]}\nstderr={err[:2000]}")
        try:
            with open(state_file, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict) and data.get("pid") == proc.pid and isinstance(data.get("port"), int):
                return data
        except (OSError, ValueError):
            pass
        time.sleep(0.05)
    raise AssertionError("等待运行态文件超时")


def http_json(port: int, method: str, target: str, body=None, token: str | None = None, headers=None, raw_body: bytes | None = None):
    hdrs = dict(headers or {})
    if token is not None:
        hdrs.setdefault("Authorization", f"Bearer {token}")
    if raw_body is not None:
        data = raw_body
    elif body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    elif method in ("POST", "PUT", "PATCH"):
        data = b""
    else:
        data = None
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json; charset=utf-8")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        conn.request(method, target, body=data, headers=hdrs)
        resp = conn.getresponse()
        raw = resp.read()
        status = resp.status
    finally:
        conn.close()
    try:
        payload = json.loads(raw.decode("utf-8")) if raw else None
    except Exception:
        payload = {"__raw__": raw[:500].decode("utf-8", "replace")}
    return status, payload


def stop_graceful(proc: subprocess.Popen, timeout: float = 15.0):
    """Windows 用 CTRL_BREAK_EVENT（子进程在新进程组里并注册 SIGBREAK）；POSIX 用 SIGTERM。"""
    if proc.poll() is None:
        try:
            if os.name == "nt":
                os.kill(proc.pid, signal.CTRL_BREAK_EVENT)
            else:
                proc.send_signal(signal.SIGTERM)
        except OSError:
            pass
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        out, err = proc.communicate(timeout=10)
        raise AssertionError(f"helper 未在 {timeout}s 内优雅退出，已强杀\nstdout={out[:1000]}\nstderr={err[:1000]}")
    return proc.returncode, out, err


class FakeHelperServerE2ETest(HelperTestBase):
    def test_full_lifecycle(self):
        data_dir = os.path.join(self.tmp, "data", "wechat")
        state_file = os.path.join(data_dir, "helper.json")
        lock_file = state_file + ".lock"
        log_file = os.path.join(data_dir, "logs", "helper.log")
        proc = start_helper(data_dir, extra_args=["--log-file", log_file])
        second = None
        try:
            state = wait_state(state_file, proc)
            self.assertEqual(set(state.keys()), {"port", "token", "pid", "version", "startedAt", "host", "protocolVersion", "adapter"})
            self.assertIsInstance(state["port"], int)
            self.assertGreater(state["port"], 0)
            self.assertIsInstance(state["token"], str)
            self.assertGreaterEqual(len(state["token"]), 43)
            self.assertEqual(state["pid"], proc.pid)
            self.assertEqual(state["version"], "0.1.0-s3")
            self.assertEqual(state["host"], "127.0.0.1")
            self.assertEqual(state["protocolVersion"], 1)
            self.assertEqual(state["adapter"], "fake")
            self.assertRegex(state["startedAt"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
            self.assertTrue(os.path.isfile(lock_file))
            self.assertEqual(json.load(open(lock_file, encoding="utf-8"))["pid"], proc.pid)
            port, token = state["port"], state["token"]

            # 未授权 → 401 标准错误对象
            st, body = http_json(port, "GET", "/health")
            self.assertEqual(st, 401)
            self.assertEqual(body["code"], "WECHAT_UNAUTHORIZED")
            st, body = http_json(port, "GET", "/v1/chats", token="wrong-token")
            self.assertEqual(st, 401)

            # 健康
            st, health = http_json(port, "GET", "/health", token=token)
            self.assertEqual(st, 200)
            self.assertTrue(health["ok"], health)
            self.assertEqual(health["wechatVersion"], "4.2.0.53")
            self.assertTrue(health["loggedIn"])
            self.assertTrue(health["windowFound"])
            self.assertEqual(health["account"], {"id": "wxid_bot_fixture", "name": "小助手（夹具）"})
            self.assertEqual(health["adapter"], "fake")
            self.assertTrue(health["simulated"])
            self.assertEqual(health["helperVersion"], "0.1.0-s3")

            # 会话 + 消息
            st, chats = http_json(port, "GET", "/v1/chats", token=token)
            self.assertEqual(st, 200)
            self.assertIn("wxid_owner_fixture", [c["chatId"] for c in chats["chats"]])
            st, page = http_json(port, "GET", "/v1/chats/wxid_owner_fixture/messages", token=token)
            self.assertEqual(st, 200)
            self.assertEqual([m["msgId"] for m in page["messages"]], ["wxmsg-fixture-0001", "wxmsg-fixture-0006"])
            cursor = page["nextCursor"]
            st, again = http_json(port, "GET", f"/v1/chats/wxid_owner_fixture/messages?since={cursor}", token=token)
            self.assertEqual(st, 200)
            self.assertEqual(again["messages"], [])
            self.assertEqual(again["nextCursor"], cursor)

            # 发送：第 1 次 → 后台成功；重复 → deduplicated；换内容同 id → 409；第 2 次 → clipboard 多 id 碰前台；第 3 次 → 脚本化失败
            body1 = {"chatId": "wxid_owner_fixture", "chatType": "private", "clientMsgId": "wcm-e2e-00000001", "text": "E2E-MARKER-绝密正文"}
            st, r1 = http_json(port, "POST", "/v1/send/text", body1, token=token)
            self.assertEqual(st, 200, r1)
            self.assertTrue(r1["ok"])
            self.assertEqual(r1["channel"], "bg-window")
            self.assertIs(r1["foregroundTouched"], False)
            self.assertIs(r1["deduplicated"], False)
            self.assertTrue(r1["messageId"])
            st, r1b = http_json(port, "POST", "/v1/send/text", body1, token=token)
            self.assertEqual(st, 200)
            self.assertEqual(r1b["messageId"], r1["messageId"])
            self.assertIs(r1b["deduplicated"], True)
            st, conflict = http_json(port, "POST", "/v1/send/text", dict(body1, text="不同内容"), token=token)
            self.assertEqual(st, 409)
            self.assertEqual(conflict["code"], "WECHAT_INVALID_REQUEST")
            st, r2 = http_json(port, "POST", "/v1/send/text", dict(body1, clientMsgId="wcm-e2e-00000002", text="第二条"), token=token)
            self.assertEqual(st, 200)
            self.assertTrue(r2["ok"])
            self.assertEqual(r2["channel"], "clipboard")
            self.assertIs(r2["foregroundTouched"], True)
            self.assertEqual(r2["messageIds"], ["wxmsg-out-fixture-0002", "wxmsg-out-fixture-0003"])
            self.assertEqual(r2["messageId"], "wxmsg-out-fixture-0002")
            st, r3 = http_json(port, "POST", "/v1/send/text", dict(body1, clientMsgId="wcm-e2e-00000003", text="第三条"), token=token)
            self.assertEqual(st, 200)
            self.assertIs(r3["ok"], False)
            self.assertEqual(r3["code"], "WECHAT_FOREGROUND_DENIED")
            self.assertEqual(r3["channel"], "unknown")
            # 第 1 条真的进入了 fake 的会话记录 → 增量轮询只看到自己发的不返回
            st, after = http_json(port, "GET", f"/v1/chats/wxid_owner_fixture/messages?since={cursor}", token=token)
            self.assertEqual(after["messages"], [])

            # 非 JSON / 错误方法 / 不存在路径
            st, bad = http_json(port, "POST", "/v1/send/text", raw_body=b"{oops", token=token)
            self.assertEqual(st, 400)
            self.assertEqual(bad["code"], "WECHAT_INVALID_SEND_REQUEST")
            st, nf = http_json(port, "GET", "/v1/nope", token=token)
            self.assertEqual(st, 404)
            self.assertEqual(nf["code"], "WECHAT_NOT_FOUND")

            # 第二个实例：同一状态文件必须拒绝启动，不覆盖、不抢状态
            second = start_helper(data_dir, extra_args=["--log-file", os.path.join(data_dir, "logs", "second.log")])
            try:
                out2, err2 = second.communicate(timeout=15)
            except subprocess.TimeoutExpired:
                second.kill()
                out2, err2 = second.communicate()
                self.fail("第二实例没有拒绝启动")
            self.assertEqual(second.returncode, 2, (out2, err2))
            self.assertIn("拒绝启动", err2)
            with open(state_file, "r", encoding="utf-8") as fh:
                still = json.load(fh)
            self.assertEqual(still["token"], token)
            self.assertEqual(still["pid"], proc.pid)
            st, health2 = http_json(port, "GET", "/health", token=token)
            self.assertEqual(st, 200)
            self.assertTrue(health2["ok"])
            self.assertEqual(out2, "")

            rc, out, err = stop_graceful(proc)
            self.assertEqual(rc, 0, f"stdout={out[:1000]}\nstderr={err[:2000]}")
            self.assertFalse(os.path.exists(state_file), "优雅退出必须删除自己的状态文件")
            self.assertFalse(os.path.exists(lock_file), "优雅退出必须释放实例锁")

            # stdout/stderr 只打启动/停止信息；不含令牌/正文/完整 wxid
            self.assertIn("listening on http://127.0.0.1:", out)
            self.assertNotIn(token, out)
            self.assertNotIn(token, err)
            self.assertNotIn("E2E-MARKER-绝密正文", out + err)
            self.assertNotIn("Traceback", err)
            # 日志文件脱敏
            self.assertTrue(os.path.isfile(log_file))
            logs = open(log_file, "r", encoding="utf-8").read()
            self.assertIn("route=GET /health", logs)
            self.assertIn("route=POST /v1/send/:kind", logs)
            self.assertIn("send kind=text ok=True channel=bg-window", logs)
            self.assertIn("helper stopped", logs)
            self.assertIn("stateRemoved=True", logs)
            for forbidden in (token, "E2E-MARKER-绝密正文", "wxid_owner_fixture", "wxid_bot_fixture", "10001@chatroom", "wcm-e2e-00000001"):
                self.assertNotIn(forbidden, logs, forbidden)
            # 运行的 cwd（data_dir）里只应有运行态目录与日志，没有上游日志/仓库文件
            self.assertEqual(sorted(os.listdir(data_dir)), ["logs", "media"])
        finally:
            for p in (second, proc):
                if p is not None and p.poll() is None:
                    p.kill()
                    try:
                        p.communicate(timeout=5)
                    except Exception:
                        pass

    def test_hard_kill_leaves_stale_state_and_next_start_recovers(self):
        data_dir = os.path.join(self.tmp, "run")
        state_file = os.path.join(data_dir, "helper.json")
        lock_file = state_file + ".lock"
        proc = start_helper(data_dir)
        proc2 = None
        try:
            state = wait_state(state_file, proc)
            proc.kill()  # Windows 上是 TerminateProcess：没有机会跑清理
            proc.communicate(timeout=10)
            self.assertTrue(os.path.exists(state_file), "被强杀后状态文件仍在（需要下一个实例识别过期）")
            self.assertTrue(os.path.exists(lock_file))
            proc2 = start_helper(data_dir)
            state2 = wait_state(state_file, proc2)
            self.assertNotEqual(state2["token"], state["token"])
            self.assertEqual(state2["pid"], proc2.pid)
            self.assertEqual(state2["port"], int(state2["port"]))
            st, health = http_json(state2["port"], "GET", "/health", token=state2["token"])
            self.assertEqual(st, 200)
            self.assertTrue(health["ok"])
            # 旧令牌不再可用（新实例新随机令牌）
            st, _ = http_json(state2["port"], "GET", "/health", token=state["token"])
            self.assertEqual(st, 401)
            rc, out, err = stop_graceful(proc2)
            self.assertEqual(rc, 0, f"{out[:800]}\n{err[:1500]}")
            self.assertFalse(os.path.exists(state_file))
            self.assertFalse(os.path.exists(lock_file))
        finally:
            for p in (proc, proc2):
                if p is not None and p.poll() is None:
                    p.kill()
                    try:
                        p.communicate(timeout=5)
                    except Exception:
                        pass


class ServerCliTest(HelperTestBase):
    def _run(self, args, timeout=30):
        return subprocess.run([PY, SERVER] + args, capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=timeout, env=_env(), cwd=self.tmp)

    def test_fake_requires_explicit_data_dir(self):
        proc = self._run(["--adapter", "fake"])
        self.assertEqual(proc.returncode, 2, (proc.stdout, proc.stderr))
        self.assertIn("--data-dir", proc.stderr)

    def test_host_must_be_loopback_and_port_range_checked(self):
        proc = self._run(["--adapter", "fake", "--data-dir", os.path.join(self.tmp, "x"), "--host", "0.0.0.0"])
        self.assertEqual(proc.returncode, 2)
        self.assertIn("127.0.0.1", proc.stderr)
        proc = self._run(["--adapter", "fake", "--data-dir", os.path.join(self.tmp, "x"), "--port", "70000"])
        self.assertEqual(proc.returncode, 2)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "x", "helper.json")))

    def test_version_flag(self):
        proc = self._run(["--version"])
        self.assertEqual(proc.returncode, 0)
        self.assertIn("wechat-helper 0.1.0-s3", proc.stdout)
        self.assertIn("4.2.0.53", proc.stdout)

    def test_probe_self_check(self):
        proc = subprocess.run([PY, os.path.join(HELPER_ROOT, "probe.py"), "--self-check"], capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=60, env=_env(), cwd=self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertFalse(data["writesWeChat"])
        self.assertTrue(data["vendorManifestPresent"])

    def test_vendor_adapter_missing_dependencies_reported_over_http(self):
        if not missing_dependencies():
            self.skipTest("本机 vendor 依赖齐全；缺依赖降级路径由 test_real_adapter_static 的 mock 覆盖")
        data_dir = os.path.join(self.tmp, "vendor-data")
        state_file = os.path.join(data_dir, "helper.json")
        log_file = os.path.join(data_dir, "logs", "helper.log")
        proc = start_helper(data_dir, adapter="vendor", expected="wxid_bot_fixture", extra_args=["--log-file", log_file])
        try:
            state = wait_state(state_file, proc)
            self.assertEqual(state["adapter"], "vendor")
            st, health = http_json(state["port"], "GET", "/health", token=state["token"])
            self.assertEqual(st, 200, health)
            self.assertIs(health["ok"], False)
            self.assertEqual(health["code"], "WECHAT_HELPER_ERROR")
            self.assertIn("缺少运行依赖", health["error"])
            self.assertTrue(health["missingDependencies"])
            self.assertEqual(health["adapter"], "vendor")
            self.assertIs(health["simulated"], False)
            self.assertEqual(health["protocolVersion"], 1)
            self.assertRegex(health["wechatVersion"], r"^(\d+\.\d+\.\d+\.\d+|unknown)$")
            st, res = http_json(state["port"], "POST", "/v1/send/text",
                                {"chatId": "filehelper", "chatType": "private", "clientMsgId": "wcm-vendor-real-0001", "text": "不应发出"},
                                token=state["token"])
            self.assertEqual(st, 200, res)
            self.assertIs(res["ok"], False)
            self.assertEqual(res["code"], "WECHAT_HELPER_ERROR")
            st, chats = http_json(state["port"], "GET", "/v1/chats", token=state["token"])
            self.assertEqual(st, 500)
            self.assertEqual(chats["code"], "WECHAT_HELPER_ERROR")
            rc, out, err = stop_graceful(proc)
            self.assertEqual(rc, 0, f"{out[:800]}\n{err[:1500]}")
            self.assertFalse(os.path.exists(state_file))
            logs = open(log_file, "r", encoding="utf-8").read()
            self.assertNotIn(state["token"], logs)
            self.assertNotIn("不应发出", logs)
        finally:
            if proc.poll() is None:
                proc.kill()
                try:
                    proc.communicate(timeout=5)
                except Exception:
                    pass


if __name__ == "__main__":
    unittest.main()
