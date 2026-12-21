#!/usr/bin/env python3
"""真机探针（手动执行；P73-S3 R9 用）。

**运行前提**：主人已在本机登录 ta 的微信小号（4.2.0.53），且已按 requirements.txt 把依赖装进
小助手使用的 Python 环境。脚本不启动/登录/扫码微信，不重启微信；send 模式会真的发一条消息，
所以必须显式 `--confirm-send` 且目标只能是文件传输助手（filehelper）。

用法（PowerShell，仓库根）：
    python wechat-helper/probe.py --self-check                      # 只读：不碰微信，只看版本/依赖/vendor 清单
    python wechat-helper/probe.py --mode readonly --data-dir <临时目录>
    python wechat-helper/probe.py --mode send --confirm-send --expected-account <小号 wxid> --data-dir <临时目录>

输出是脱敏 JSON：微信版本/依赖/账号打码/通道/foregroundTouched/耗时/错误码；不打印令牌、正文、完整 wxid。
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from helper import HELPER_VERSION, SUPPORTED_WECHAT_VERSION  # noqa: E402
from helper.logging_utils import mask_id  # noqa: E402

PROBE_TARGET = "filehelper"  # 文件传输助手（只允许发给它）
PROBE_TEXT = "GENZAI 微信小助手连通性探测（自动测试消息，请忽略）"


def _self_check() -> dict:
    from helper.platform_probe import probe_wechat
    from helper.real_adapter import VENDOR_ROOT, missing_dependencies
    info = probe_wechat()
    missing = missing_dependencies()
    manifest = os.path.join(VENDOR_ROOT, "MANIFEST.sha256")
    return {"probe": "self-check", "helperVersion": HELPER_VERSION, "supportedWechatVersion": SUPPORTED_WECHAT_VERSION,
            "weChatProcessCount": info["processCount"], "wechatVersion": info["wechatVersion"],
            "versionSource": info["versionSource"], "mainWindowFound": info["mainWindowFound"],
            "loginWindowFound": info["loginWindowFound"], "dependenciesOk": not missing,
            "missingDependencies": [m["module"] for m in missing],
            "vendorManifestPresent": os.path.isfile(manifest), "writesWeChat": False}


def _readonly(args) -> dict:
    from helper.real_adapter import RealAdapter
    started = time.monotonic()
    adapter = RealAdapter(data_dir=args.data_dir, db_dir=args.wechat_db_dir)
    result = {"probe": "readonly", "helperVersion": HELPER_VERSION}
    total_t0 = started
    try:
        raw = adapter.health()
        health = {"ok": raw.get("ok", True), "code": raw.get("code", ""), "wechatVersion": raw.get("wechatVersion", "unknown"),
                  "loggedIn": raw.get("loggedIn") is True, "windowFound": raw.get("windowFound") is True,
                  "accountMasked": mask_id((raw.get("account") or {}).get("id", "")) if isinstance(raw.get("account"), dict) else "",
                  "detail": raw.get("detail", ""), "missingDependencies": raw.get("missingDependencies", [])}
        result["health"] = health
        result["supported"] = health["wechatVersion"] == SUPPORTED_WECHAT_VERSION
        result["elapsedMs"] = int((time.monotonic() - total_t0) * 1000)
        if health["ok"] and health["loggedIn"] and args.with_read:
            t0 = time.monotonic()
            try:
                page = adapter.get_messages_page(PROBE_TARGET, since=None, before=None, limit=3)
                msgs = page.get("messages") or []
                result["read"] = {"ok": True, "count": len(msgs), "hasMore": bool(page.get("hasMore")),
                                  "kinds": sorted({("media:" + m["type"]) if not m.get("text") else "text" for m in msgs}),
                                  "elapsedMs": int((time.monotonic() - t0) * 1000)}
                # S8/R24：入站接口按契约不返回自己发的消息 → filehelper 入站恒 0 条。这里另给一个
                # 只读、脱敏的「自己最近发的消息」概况，证明本地库确实读到了那条探测消息（不含正文/完整 id）。
                try:
                    result["read"]["selfSent"] = adapter.recent_self_sent_diag(PROBE_TARGET, expected_text=PROBE_TEXT, limit=3)
                except Exception as exc:
                    result["read"]["selfSent"] = {"ok": False, "code": getattr(exc, "code", "") or type(exc).__name__}
            except Exception as exc:
                code = getattr(exc, "code", "") or type(exc).__name__
                result["read"] = {"ok": False, "code": code, "elapsedMs": int((time.monotonic() - t0) * 1000)}
        return result
    finally:
        try:
            adapter.close()
        except Exception:
            pass


def _send(args) -> dict:
    from helper.real_adapter import RealAdapter
    from helper.service import HelperService
    if args.target != PROBE_TARGET:
        return {"probe": "send", "ok": False, "code": "PROBE_TARGET_FORBIDDEN",
                "hint": "探针只允许发给文件传输助手（chatId=filehelper）；其他目标请由主人/桥接在白名单内自行验证"}
    expected = (args.expected_account or os.environ.get("WECHAT_HELPER_EXPECTED_ACCOUNT") or "").strip()
    if not expected:
        return {"probe": "send", "ok": False, "code": "PROBE_NEEDS_EXPECTED_ACCOUNT",
                "hint": "传 --expected-account <ta 的小号 wxid> 或设 WECHAT_HELPER_EXPECTED_ACCOUNT；账号守卫不绕过"}
    started = time.monotonic()
    adapter = RealAdapter(data_dir=args.data_dir, db_dir=args.wechat_db_dir)
    try:
        service = HelperService(adapter, expected_account=expected, data_dir=args.data_dir)
        cid = "probe-" + str(int(time.time() * 1000)) + "-" + secrets.token_hex(4)
        try:
            _, res = service.send("text", {"chatId": PROBE_TARGET, "chatType": "private", "clientMsgId": cid, "text": args.text or PROBE_TEXT})
        except Exception as exc:
            return {"probe": "send", "ok": False, "code": getattr(exc, "code", "") or type(exc).__name__,
                    "error": getattr(exc, "error", "") or "发送请求被拒绝", "elapsedMs": int((time.monotonic() - started) * 1000)}
        health = service.health()
        out = {"probe": "send", "ok": res.get("ok") is True, "code": res.get("code", ""), "channel": res.get("channel", "unknown"),
               "foregroundTouched": res.get("foregroundTouched") is True,
               "wechatVersion": health.get("wechatVersion", "unknown"),
               "accountMasked": mask_id((health.get("account") or {}).get("id", "")) if isinstance(health.get("account"), dict) else "",
               "messageIdPresent": bool(res.get("messageId")), "messageIdMasked": mask_id(res.get("messageId", "")) if res.get("messageId") else "",
               "elapsedMs": int((time.monotonic() - started) * 1000)}
        if not out["ok"]:
            out["error"] = res.get("error", "")
            out["hint"] = res.get("hint", "")
            if res.get("retryAfterMs") is not None:
                out["retryAfterMs"] = res.get("retryAfterMs")
        return out
    finally:
        try:
            adapter.close()
        except Exception:
            pass


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="probe", description="微信小助手真机探针（脱敏输出；send 必须显式确认）")
    parser.add_argument("--self-check", action="store_true", help="只读自检：不初始化真实适配层，不看聊天内容/不碰界面")
    parser.add_argument("--mode", choices=["readonly", "send"], default="readonly")
    parser.add_argument("--data-dir", default=None, help="小助手可写目录（要求显式给出，避免写仓库 data/ 或用户目录）")
    parser.add_argument("--expected-account", default=None, help="ta 的小号 wxid（账号守卫；send 模式必填）")
    parser.add_argument("--wechat-db-dir", default=None, help="微信数据根目录（默认 vendor 自动探测）")
    parser.add_argument("--target", default=PROBE_TARGET, help="只允许 filehelper（文件传输助手）")
    parser.add_argument("--text", default=None, help="send 模式的文字（默认固定探测文案；不会打印到输出）")
    parser.add_argument("--with-read", action="store_true", help="readonly 模式额外只读文件传输助手最近 3 条（只输出数量/类型）")
    parser.add_argument("--confirm-send", action="store_true", help="send 模式必须显式加：会真的发一条给文件传输助手")
    args = parser.parse_args(argv)
    if args.self_check:
        print(json.dumps(_self_check(), ensure_ascii=False, indent=2))
        return 0
    if not args.data_dir:
        parser.error("必须显式传 --data-dir <目录>（探针不默认写仓库 data/ 或用户目录）")
    os.makedirs(args.data_dir, exist_ok=True)
    if args.mode == "send":
        if not args.confirm_send:
            parser.error("send 模式会真的发消息：必须同时给 --confirm-send，且目标只能是 filehelper（文件传输助手）")
        result = _send(args)
        ok = result.get("ok") is True
    else:
        result = _readonly(args)
        ok = bool(result.get("health", {}).get("ok")) and result.get("supported") is True
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
