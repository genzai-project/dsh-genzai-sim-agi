"""运行态文件：0600 权限、同目录临时文件 + os.replace 原子写、实例锁与归属清理。"""

from __future__ import annotations

import concurrent.futures
import json
import os
import stat
import threading
import time
import unittest
from unittest import mock

from support import HelperTestBase

from helper import state as st


class PrivateJsonWriteTest(HelperTestBase):
    def test_write_content_cleanup_and_mode(self):
        path = os.path.join(self.tmp, "helper.json")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        calls = []
        real_chmod = os.chmod

        def spy_chmod(p, mode, *a, **kw):
            calls.append((str(p), mode))
            return real_chmod(p, mode, *a, **kw)

        with mock.patch("helper.state.os.chmod", side_effect=spy_chmod):
            st.write_private_json(path, {"port": 1234, "token": "t" * 43, "pid": 42, "version": "0.1.0-s3", "startedAt": "2026-12-18T00:00:00.000Z"})
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        self.assertEqual(data["port"], 1234)
        self.assertEqual(data["token"], "t" * 43)
        self.assertEqual(os.listdir(self.tmp), ["helper.json"])
        self.assertTrue(calls, "必须显式 chmod")
        self.assertTrue(all(mode == 0o600 for _, mode in calls), calls)
        self.assertTrue(any(os.path.abspath(str(p)) == os.path.abspath(path) for p, _ in calls))
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        else:
            # Windows 的 os.chmod 只管理只读位；验证文件可读写（非只读）且 chmod(0600) 已被调用。
            self.assertTrue(os.access(path, os.R_OK | os.W_OK))

    def test_atomic_replace_uses_same_dir_temp_file(self):
        path = os.path.join(self.tmp, "state.json")
        st.write_private_json(path, {"n": 0})
        seen = []
        real_replace = os.replace

        def spy_replace(src, dst, *a, **kw):
            seen.append((str(src), str(dst)))
            return real_replace(src, dst, *a, **kw)

        with mock.patch("helper.state.os.replace", side_effect=spy_replace):
            st.write_private_json(path, {"n": 1, "pad": "x" * 100})
        self.assertEqual(len(seen), 1)
        src, dst = seen[0]
        self.assertEqual(os.path.dirname(os.path.abspath(src)), os.path.dirname(os.path.abspath(path)))
        self.assertEqual(os.path.abspath(dst), os.path.abspath(path))
        self.assertIn(".tmp.", os.path.basename(src))
        self.assertEqual(os.listdir(self.tmp), ["state.json"])
        with open(path, "r", encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["n"], 1)

    def test_concurrent_readers_never_observe_partial_json(self):
        path = os.path.join(self.tmp, "helper.json")
        st.write_private_json(path, {"n": -1, "pad": "p" * 4000})
        stop = threading.Event()
        errors = []
        reads = {"count": 0}
        retries = {"count": 0}

        def writer():
            for i in range(120):
                st.write_private_json(path, {"n": i, "pad": ("x" if i % 2 else "y") * (2000 + i * 10)})

        def reader():
            while not stop.is_set():
                try:
                    with open(path, "r", encoding="utf-8") as fh:
                        obj = json.load(fh)
                    if "n" not in obj or "pad" not in obj:
                        errors.append("missing field")
                    reads["count"] += 1
                except PermissionError:
                    # Windows：Python 默认 open 不带 FILE_SHARE_DELETE，恰好撞上 os.replace 时会短暂
                    # PermissionError（共享冲突），读取方重试即可；绝不允许出现半截 JSON / 字段缺失。
                    retries["count"] += 1
                    continue
                except FileNotFoundError:
                    errors.append("file disappeared during replace")
                except Exception as exc:  # JSONDecodeError 等
                    errors.append(type(exc).__name__)

        r = threading.Thread(target=reader, daemon=True)
        r.start()
        try:
            writer()
        finally:
            stop.set()
            r.join(5)
        self.assertEqual(errors, [])
        self.assertGreater(reads["count"], 10)
        self.assertEqual(os.listdir(self.tmp), ["helper.json"])
        with open(path, "r", encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["n"], 119)
        self.assertEqual(os.listdir(self.tmp), ["helper.json"])

    def test_write_failure_leaves_old_file_and_no_temp(self):
        path = os.path.join(self.tmp, "helper.json")
        st.write_private_json(path, {"n": "old"})
        with mock.patch("helper.state.os.replace", side_effect=OSError("simulated replace failure")):
            with self.assertRaises(OSError):
                st.write_private_json(path, {"n": "new"})
        with open(path, "r", encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["n"], "old")
        self.assertEqual(os.listdir(self.tmp), ["helper.json"])

    def test_read_json_file_tolerates_missing_and_corrupt(self):
        self.assertIsNone(st.read_json_file(os.path.join(self.tmp, "nope.json")))
        bad = os.path.join(self.tmp, "bad.json")
        with open(bad, "w", encoding="utf-8") as fh:
            fh.write("{broken")
        self.assertIsNone(st.read_json_file(bad))
        arr = os.path.join(self.tmp, "arr.json")
        with open(arr, "w", encoding="utf-8") as fh:
            fh.write("[1,2]")
        self.assertIsNone(st.read_json_file(arr))


class InstanceLockTest(HelperTestBase):
    def test_acquire_release_and_reacquire_same_process(self):
        lock = os.path.join(self.tmp, "helper.json.lock")
        state = os.path.join(self.tmp, "helper.json")
        st.acquire_instance_lock(lock, state)
        self.assertTrue(os.path.isfile(lock))
        self.assertEqual(st.read_json_file(lock)["pid"], os.getpid())
        st.acquire_instance_lock(lock, state)  # 同一进程（测试内）重入：回收自己的锁后重建
        self.assertEqual(st.read_json_file(lock)["pid"], os.getpid())
        st.release_instance_lock(lock)
        self.assertFalse(os.path.exists(lock))
        st.release_instance_lock(lock)  # 已不存在：安静返回

    def test_live_holder_lock_or_state_file_blocks_second_instance(self):
        live_pid = os.getppid()  # 父进程（测试运行器）必然存活
        self.assertTrue(st.process_alive(live_pid))
        lock = os.path.join(self.tmp, "a", "helper.json.lock")
        os.makedirs(os.path.dirname(lock))
        with open(lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": live_pid, "at": 1}, fh)
        with self.assertRaises(st.AlreadyRunningError) as ctx:
            st.acquire_instance_lock(lock, None)
        self.assertEqual(ctx.exception.pid, live_pid)
        self.assertEqual(st.read_json_file(lock)["pid"], live_pid)  # 没有抢别人的锁
        # 状态文件里的活 pid（没有锁文件也要拦）
        lock2 = os.path.join(self.tmp, "b", "helper.json.lock")
        os.makedirs(os.path.dirname(lock2))
        state2 = os.path.join(self.tmp, "b", "helper.json")
        st.write_private_json(state2, {"pid": live_pid, "token": "x" * 43})
        with self.assertRaises(st.AlreadyRunningError) as ctx2:
            st.acquire_instance_lock(lock2, state2)
        self.assertEqual(ctx2.exception.pid, live_pid)
        self.assertFalse(os.path.exists(lock2))
        self.assertEqual(st.read_json_file(state2)["pid"], live_pid)

    def test_stale_lock_and_dead_pid_state_file_are_recycled(self):
        dead_pid = 2 ** 31 - 1  # 不可能存在的 pid：OpenProcess 失败 → 视为已死
        self.assertFalse(st.process_alive(dead_pid))
        lock = os.path.join(self.tmp, "helper.json.lock")
        state = os.path.join(self.tmp, "helper.json")
        with open(lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": dead_pid}, fh)
        st.write_private_json(state, {"pid": dead_pid, "token": "old"})
        st.acquire_instance_lock(lock, state)
        self.assertEqual(st.read_json_file(lock)["pid"], os.getpid())
        self.assertEqual(st.read_json_file(state)["token"], "old")  # 锁不负责改状态文件
        # 损坏的锁文件也按过期处理
        with open(lock, "w", encoding="utf-8") as fh:
            fh.write("{corrupt")
        st.acquire_instance_lock(lock, state)
        self.assertEqual(st.read_json_file(lock)["pid"], os.getpid())
        st.release_instance_lock(lock)
        self.assertFalse(os.path.exists(lock))

    def test_remove_state_if_owned_only_matches_own_token(self):
        state = os.path.join(self.tmp, "helper.json")
        st.write_private_json(state, {"pid": 1, "token": "token-A-0123456789abcdef0123456789abcdef"})
        self.assertFalse(st.remove_state_if_owned(state, "token-B-0123456789abcdef0123456789abcdef"))
        self.assertTrue(os.path.exists(state))
        self.assertTrue(st.remove_state_if_owned(state, "token-A-0123456789abcdef0123456789abcdef"))
        self.assertFalse(os.path.exists(state))
        self.assertFalse(st.remove_state_if_owned(state, "token-A-0123456789abcdef0123456789abcdef"))

    def test_process_alive_of_self_and_invalid(self):
        self.assertTrue(st.process_alive(os.getpid()))
        for bad in (0, -1, None, "abc", 2 ** 31 - 1):
            self.assertFalse(st.process_alive(bad), bad)


if __name__ == "__main__":
    unittest.main()
