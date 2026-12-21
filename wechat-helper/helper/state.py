"""运行态文件（helper.json / 实例锁）的原子写、0600 权限与归属清理。"""

from __future__ import annotations

import json
import os
import secrets
import tempfile
import time
from typing import Any

from .platform_probe import process_alive

STATE_MODE = 0o600


class AlreadyRunningError(RuntimeError):
    def __init__(self, message: str, pid: int | None = None):
        super().__init__(message)
        self.pid = pid


def read_json_file(path: str) -> dict | None:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def _ensure_parent(path: str) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)


def atomic_write_bytes(path: str, data: bytes, mode: int = STATE_MODE) -> None:
    """同目录临时文件 + fsync + os.replace：读者要么看到旧文件、要么看到新文件。

    临时文件以 0o600 创建；替换前再 chmod 一次。任何异常都清掉自己的临时文件。
    """
    path = os.path.abspath(path)
    _ensure_parent(path)
    fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + ".tmp.", dir=os.path.dirname(path))
    try:
        os.chmod(tmp, mode)
        with os.fdopen(fd, "wb") as fh:
            fd = -1
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        # Windows 上读者持句柄时 os.replace 可能短暂报 PermissionError（共享冲突）；
        # 同目录临时文件 + 重试仍保持原子性：读者要么看到旧文件，要么看到完整新文件。
        last_exc: OSError | None = None
        for _attempt in range(60):
            try:
                os.replace(tmp, path)
                last_exc = None
                break
            except PermissionError as exc:
                last_exc = exc
                time.sleep(0.005)
        if last_exc is not None:
            raise last_exc
        try:
            os.chmod(path, mode)
        except OSError:
            pass
    except BaseException:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_private_json(path: str, obj: Any) -> None:
    atomic_write_bytes(path, json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=False).encode("utf-8"), STATE_MODE)


def acquire_instance_lock(lock_path: str, state_path: str | None = None) -> None:
    """同状态文件只允许一个活实例：先看持久锁，再看状态文件里的活 pid。

    锁文件里写持有者 pid；发现持有者已死（或损坏）才回收它重试一次。
    """
    lock_path = os.path.abspath(lock_path)
    _ensure_parent(lock_path)
    if state_path:
        existing = read_json_file(state_path)
        if existing and existing.get("pid") != os.getpid() and process_alive(existing.get("pid")):
            raise AlreadyRunningError(f"状态文件已被存活的小助手实例占用（pid {existing.get('pid')}）", int(existing.get("pid") or 0))
    payload = json.dumps({"pid": os.getpid(), "at": int(__import__("time").time() * 1000)}).encode("utf-8")
    for _attempt in range(2):
        try:
            fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            holder = read_json_file(lock_path) or {}
            holder_pid = holder.get("pid")
            if holder_pid and holder_pid != os.getpid() and process_alive(holder_pid):
                raise AlreadyRunningError(f"另一个小助手实例正在使用这个运行态文件（pid {holder_pid}）", int(holder_pid))
            # 过期/损坏的锁：只回收锁文件本身（它是我们自己命名空间里的文件）。
            try:
                os.unlink(lock_path)
            except OSError:
                pass
            continue
        try:
            os.chmod(lock_path, 0o600)
            os.write(fd, payload)
            os.fsync(fd)
        finally:
            os.close(fd)
        return
    raise AlreadyRunningError("无法取得小助手实例锁（锁文件被占用）")


def release_instance_lock(lock_path: str) -> None:
    """只释放自己持有的锁。"""
    data = read_json_file(lock_path)
    if data and data.get("pid") == os.getpid():
        try:
            os.unlink(lock_path)
        except OSError:
            pass


def remove_state_if_owned(state_path: str, token: str) -> bool:
    """仅当状态文件里的 token 仍是本次启动的令牌时才删除（不误删其他实例的）。"""
    data = read_json_file(state_path)
    if data and isinstance(data.get("token"), str) and secrets.compare_digest(data["token"], token):
        try:
            os.unlink(state_path)
            return True
        except OSError:
            return False
    return False
