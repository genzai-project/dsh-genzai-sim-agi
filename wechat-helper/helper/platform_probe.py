"""只读的本机微信进程/窗口/版本探测（纯标准库 ctypes，不依赖 vendor）。

只做三件事，全部只读、不抢前台、不发消息、不启动/登录微信：
1. 列出 Weixin.exe 进程与可执行文件路径（版本取自文件版本资源，不碰界面）；
2. 枚举 mmui::MainWindow / mmui::LoginWindow 顶层窗口是否存在；
3. 判断某个 pid 是否仍存活（运行态文件重复启动检测 / 过期清理用）。

真正的深度操作（解密库、UIA）在 real_adapter 里才用 vendor；缺依赖时
health 仍能如实报告「微信版本、窗口是否存在」。
"""

from __future__ import annotations

import os
import sys
from typing import Any


def is_windows() -> bool:
    return os.name == "nt"


if is_windows():
    import ctypes
    from ctypes import wintypes

    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _u32 = ctypes.WinDLL("user32", use_last_error=True)
    _ver = ctypes.WinDLL("version", use_last_error=True)

    _MAX_PATH = 260
    _TH32CS_SNAPPROCESS = 0x00000002
    _PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    _STILL_ACTIVE = 259

    class _PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * _MAX_PATH),
        ]

    class _VS_FIXEDFILEINFO(ctypes.Structure):
        _fields_ = [(name, wintypes.DWORD) for name in (
            "dwSignature", "dwStrucVersion", "dwFileVersionMS", "dwFileVersionLS",
            "dwProductVersionMS", "dwProductVersionLS", "dwFileFlagsMask", "dwFileFlags",
            "dwFileOS", "dwFileType", "dwFileSubtype", "dwFileDateMS", "dwFileDateLS")]

    _k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    _k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    _k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
    _k32.Process32FirstW.restype = wintypes.BOOL
    _k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
    _k32.Process32NextW.restype = wintypes.BOOL
    _k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _k32.OpenProcess.restype = wintypes.HANDLE
    _k32.CloseHandle.argtypes = [wintypes.HANDLE]
    _k32.CloseHandle.restype = wintypes.BOOL
    _k32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    _k32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    _k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    _k32.GetExitCodeProcess.restype = wintypes.BOOL


def _process_image_path(pid: int) -> str:
    if not is_windows():
        return ""
    handle = _k32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(buf))
        if _k32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return buf.value
        return ""
    finally:
        _k32.CloseHandle(handle)


def list_weixin_processes() -> list[dict]:
    """[{pid, exe, path}]，按 pid 升序；非 Windows / 失败返回 []。"""
    if not is_windows():
        return []
    out: list[dict] = []
    snap = _k32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not snap or snap == ctypes.c_void_p(-1).value:
        return out
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
        ok = _k32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            if entry.szExeFile.lower() == "weixin.exe":
                out.append({"pid": int(entry.th32ProcessID), "exe": entry.szExeFile,
                            "path": _process_image_path(int(entry.th32ProcessID))})
            ok = _k32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        _k32.CloseHandle(snap)
    out.sort(key=lambda p: p["pid"])
    return out


def file_version(path: str) -> str | None:
    """读 PE 文件版本资源（例如 4.2.0.53）；读不到返回 None。只读文件，不启动进程。"""
    if not is_windows() or not path or not os.path.isfile(path):
        return None
    try:
        size = _ver.GetFileVersionInfoSizeW(ctypes.c_wchar_p(path), None)
        if not size:
            return None
        buf = ctypes.create_string_buffer(size)
        if not _ver.GetFileVersionInfoW(ctypes.c_wchar_p(path), 0, size, buf):
            return None
        ptr = ctypes.c_void_p()
        length = wintypes.UINT()
        if not _ver.VerQueryValueW(buf, ctypes.c_wchar_p("\\"), ctypes.byref(ptr), ctypes.byref(length)):
            return None
        if not ptr.value or length.value < ctypes.sizeof(_VS_FIXEDFILEINFO):
            return None
        info = ctypes.cast(ptr, ctypes.POINTER(_VS_FIXEDFILEINFO)).contents
        if info.dwSignature != 0xFEEF04BD:
            return None
        ms, ls = info.dwFileVersionMS, info.dwFileVersionLS
        return f"{ms >> 16}.{ms & 0xFFFF}.{ls >> 16}.{ls & 0xFFFF}"
    except Exception:
        return None


def _enum_top_windows() -> list[dict]:
    """[{hwnd, pid, cls, title}]：只枚举顶层窗口，不读控件、不激活。"""
    if not is_windows():
        return []
    result: list[dict] = []
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def _cb(hwnd, _lparam):
        try:
            if not _u32.IsWindowVisible(hwnd):
                return True
            cls_buf = ctypes.create_unicode_buffer(256)
            _u32.GetClassNameW(hwnd, cls_buf, 256)
            title_buf = ctypes.create_unicode_buffer(512)
            _u32.GetWindowTextW(hwnd, title_buf, 512)
            pid = wintypes.DWORD(0)
            _u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            result.append({"hwnd": int(hwnd), "pid": int(pid.value), "cls": cls_buf.value, "title": title_buf.value})
        except Exception:
            pass
        return True

    try:
        _u32.EnumWindows(WNDENUMPROC(_cb), 0)
    except Exception:
        pass
    return result


def _looks_like_main_window(win: dict) -> bool:
    if win.get("cls") == "mmui::MainWindow":
        return True
    title = (win.get("title") or "").strip()
    return title in ("微信", "Weixin") or title.startswith("微信 ") or title.startswith("Weixin ")


def probe_wechat() -> dict:
    """只读概要：进程数、可执行文件版本、主窗口/登录窗口是否存在。永不抛异常。"""
    info: dict[str, Any] = {
        "running": False, "processCount": 0, "exePath": "", "wechatVersion": "unknown",
        "mainWindowFound": False, "loginWindowFound": False, "versionSource": "none",
    }
    try:
        procs = list_weixin_processes()
        info["processCount"] = len(procs)
        info["running"] = bool(procs)
        pids = {p["pid"] for p in procs}
        if procs:
            path = next((p["path"] for p in procs if p.get("path")), "")
            info["exePath"] = path
            version = file_version(path) if path else None
            if version:
                info["wechatVersion"] = version
                info["versionSource"] = "file-version"
        wins = _enum_top_windows()
        main = [w for w in wins if w["pid"] in pids and _looks_like_main_window(w)]
        login = [w for w in wins if w["pid"] in pids and w.get("cls") == "mmui::LoginWindow"]
        info["mainWindowFound"] = bool(main)
        info["loginWindowFound"] = bool(login)
        if main:
            info["mainWindowTitle"] = main[0]["title"]
    except Exception:
        pass
    return info


def process_alive(pid: Any) -> bool:
    """pid 是否是仍存活的进程（不发送信号、不打开写句柄）。"""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if not is_windows():
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    handle = _k32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return False
    try:
        code = wintypes.DWORD(0)
        if not _k32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == _STILL_ACTIVE
    finally:
        _k32.CloseHandle(handle)
