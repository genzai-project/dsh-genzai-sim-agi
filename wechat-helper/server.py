#!/usr/bin/env python3
"""GENZAI 微信小助手入口（P73-S3）。

只用标准库启动；真实微信能力由 --adapter vendor 懒加载 vendor/wechatauto（缺依赖时
/health 如实报 WECHAT_HELPER_ERROR + missingDependencies，不崩）。
`--adapter fake` 仅用于单测/演示（health 里 adapter=fake、simulated=true），且必须显式给
--data-dir，绝不默认写仓库 data/。

用法见 wechat-helper/README.md。默认只绑 127.0.0.1、端口 0（系统分配）、每次启动随机令牌。
"""

from __future__ import annotations

import argparse
import os
import secrets
import signal
import sys
import threading
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from helper import DEFAULT_HOST, HELPER_VERSION, PROTOCOL_VERSION, SUPPORTED_WECHAT_VERSION  # noqa: E402
from helper.app import WechatBridgeApp  # noqa: E402
from helper.errors import HelperError  # noqa: E402
from helper.http_server import HelperHTTPServer  # noqa: E402
from helper.logging_utils import get_logger, register_secret, setup_logging  # noqa: E402
from helper.service import HelperService  # noqa: E402
from helper.state import (AlreadyRunningError, acquire_instance_lock, release_instance_lock,  # noqa: E402
                          remove_state_if_owned, write_private_json)


def default_data_dir() -> str:
    return os.path.join(os.path.dirname(HERE), "data", "wechat")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wechat-helper", description="GENZAI 微信小助手（回环 HTTP，只做手和眼）")
    parser.add_argument("--host", default=DEFAULT_HOST, help="只允许 127.0.0.1（默认）")
    parser.add_argument("--port", type=int, default=0, help="监听端口；0=系统分配随机端口（默认）")
    parser.add_argument("--data-dir", default=None, help="运行态/媒体/wxcache/keys 的唯一可写目录（真实适配层默认 <repo>/data/wechat；fake 必须显式给）")
    parser.add_argument("--state-file", default=None, help="运行态文件路径（默认 <data-dir>/helper.json；0600，原子写）")
    parser.add_argument("--log-file", default=None, help="日志文件路径（默认 stderr）；日志脱敏，不打正文/令牌/wxid")
    parser.add_argument("--log-level", default="INFO", choices=["DEBUG", "INFO", "WARNING", "ERROR"], help="日志级别（默认 INFO）")
    parser.add_argument("--adapter", default="vendor", choices=["vendor", "fake"], help="vendor=真实微信（懒加载依赖）；fake=测试/演示假适配层")
    parser.add_argument("--expected-account", default=None, help="账号守卫期望登录的小号 wxid；不传则读环境变量 WECHAT_HELPER_EXPECTED_ACCOUNT；都没有时发送一律 WECHAT_ACCOUNT_GUARD_REJECTED")
    parser.add_argument("--send-dir", action="append", default=[], help="额外允许发送的受管媒体目录（可重复；默认只允许 <data-dir>/media）")
    parser.add_argument("--wechat-db-dir", default=None, help="真实适配层：微信数据根目录（默认让 vendor 自动探测；也可用环境变量 WECHAT_HELPER_DB_DIR）")
    parser.add_argument("--with-fixtures", action="store_true", help="仅 fake：用 scripts/fixtures/wechat 的夹具做演示数据")
    parser.add_argument("--version", action="store_true", help="打印小助手版本后退出")
    return parser


def _now_iso_utc() -> str:
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def run(args) -> int:
    data_dir_arg = args.data_dir
    if not data_dir_arg:
        if args.adapter == "fake":
            print("wechat-helper: --adapter fake 必须显式指定 --data-dir（测试/演示使用临时目录，不写仓库 data/）", file=sys.stderr)
            return 2
        data_dir_arg = default_data_dir()
    data_dir = os.path.abspath(data_dir_arg)
    state_file = os.path.abspath(args.state_file) if args.state_file else os.path.join(data_dir, "helper.json")
    lock_file = state_file + ".lock"
    try:
        os.makedirs(data_dir, exist_ok=True)
        os.makedirs(os.path.dirname(state_file), exist_ok=True)
        if args.log_file:
            os.makedirs(os.path.dirname(os.path.abspath(args.log_file)), exist_ok=True)
    except OSError as exc:
        print(f"wechat-helper: 无法创建运行目录（{type(exc).__name__}）", file=sys.stderr)
        return 2
    token = secrets.token_urlsafe(32)
    register_secret(token)
    logger = setup_logging(args.log_level, os.path.abspath(args.log_file) if args.log_file else None)
    try:
        acquire_instance_lock(lock_file, state_file)
    except AlreadyRunningError as exc:
        print(f"wechat-helper: 拒绝启动：{exc}；第二个实例不会覆盖正在运行实例的状态文件", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"wechat-helper: 无法创建实例锁（{type(exc).__name__}）", file=sys.stderr)
        return 2

    server = None
    adapter = None
    stop_started = threading.Event()
    try:
        if args.adapter == "fake":
            from helper.demo_fixtures import build_fake_adapter
            adapter = build_fake_adapter(with_fixtures=args.with_fixtures)
        else:
            from helper.real_adapter import RealAdapter
            adapter = RealAdapter(data_dir=data_dir, db_dir=args.wechat_db_dir, logger=logger)
        expected = args.expected_account if args.expected_account is not None else os.environ.get("WECHAT_HELPER_EXPECTED_ACCOUNT", "")
        service = HelperService(adapter, expected_account=expected, data_dir=data_dir, logger=logger, send_dirs=args.send_dir or [])
        app = WechatBridgeApp(service, token, logger=logger)
        try:
            server = HelperHTTPServer((args.host, args.port), app, logger=logger)
        except OSError as exc:
            print(f"wechat-helper: 绑定 {args.host}:{args.port} 失败（{type(exc).__name__}）", file=sys.stderr)
            return 1
        port = int(server.server_address[1])
        state = {"port": port, "token": token, "pid": os.getpid(), "version": HELPER_VERSION,
                 "startedAt": _now_iso_utc(), "host": args.host, "protocolVersion": PROTOCOL_VERSION,
                 "adapter": adapter.name}
        try:
            write_private_json(state_file, state)
        except OSError as exc:
            print(f"wechat-helper: 写运行态文件失败（{type(exc).__name__}）；不公布未落盘的令牌", file=sys.stderr)
            return 1

        def _request_shutdown(signum=None, _frame=None):
            if stop_started.is_set():
                return
            stop_started.set()
            logger.info("shutdown requested signum=%s", signum if signum is not None else 0)
            # serve_forever 在主线程；shutdown() 必须从另一个线程调用。
            threading.Thread(target=server.shutdown, name="helper-shutdown", daemon=True).start()

        for sig_name in ("SIGINT", "SIGTERM", "SIGBREAK"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, _request_shutdown)
                except (ValueError, OSError):
                    pass
        print(f"wechat-helper {HELPER_VERSION} listening on http://{args.host}:{port} pid={os.getpid()} adapter={adapter.name} stateFile={state_file}", flush=True)
        logger.info("helper started version=%s protocol=%d adapter=%s host=%s port=%d expectedAccountSet=%s",
                    HELPER_VERSION, PROTOCOL_VERSION, adapter.name, args.host, port, bool(expected))
        try:
            server.serve_forever(poll_interval=0.2)
        except KeyboardInterrupt:
            pass
        logger.info("helper shutting down")
        return 0
    except HelperError as exc:
        print(f"wechat-helper: 启动失败：{exc.code}", file=sys.stderr)
        return 1
    except Exception as exc:  # 启动失败不把可能含路径的 traceback 打到 stderr；只记类型
        logger.error("helper fatal error type=%s", type(exc).__name__)
        print(f"wechat-helper: 启动失败（{type(exc).__name__}）；查看日志", file=sys.stderr)
        return 1
    finally:
        if server is not None:
            try:
                server.server_close()
            except Exception:
                pass
        if adapter is not None:
            try:
                adapter.close()
            except Exception:
                pass
        removed = remove_state_if_owned(state_file, token)
        release_instance_lock(lock_file)
        try:
            logger.info("helper stopped stateRemoved=%s", removed)
        except Exception:
            pass


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.version:
        print(f"wechat-helper {HELPER_VERSION} (protocol {PROTOCOL_VERSION}, supported WeChat {SUPPORTED_WECHAT_VERSION})")
        return 0
    if args.host != DEFAULT_HOST:
        parser.error("--host 只允许 127.0.0.1（协议要求回环绑定，不暴露到局域网/公网）")
    if args.port < 0 or args.port > 65535:
        parser.error("--port 必须在 0–65535")
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
