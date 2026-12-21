"""标准库 ThreadingHTTPServer 的薄封装：只把请求交给 app.dispatch 并写回 JSON。

- HTTP/1.1，Content-Length 定界；响应 Content-Type: application/json; charset=utf-8；
- 客户端提前断开（BrokenPipe/ConnectionReset）只记类型，不刷栈、不影响其他请求；
- 哪怕 HTTP 报文本身不合法也回标准 JSON 错误对象（不返回 HTML）；
- 访问日志由 app 打（路由模板/状态码/耗时/错误码，无 id、无正文、无令牌）。
"""

from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .app import MAX_BODY_BYTES
from .logging_utils import get_logger

_DISCONNECT_ERRORS = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError)


class HelperHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False
    request_queue_size = 32

    def __init__(self, server_address, app, logger=None):
        self.app = app
        self.logger = logger or get_logger()
        super().__init__(server_address, HelperHTTPRequestHandler)

    def handle_error(self, request, client_address):
        # 默认实现会把整段 traceback 打到 stderr（可能含请求内容），这里只记异常类型。
        try:
            import sys
            exc = sys.exc_info()[1]
            self.logger.warning("http connection error type=%s", type(exc).__name__ if exc else "unknown")
        except Exception:
            pass


class HelperHTTPRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30
    server_version = "WechatHelper"
    sys_version = ""

    def log_message(self, fmt, *args):  # 默认访问日志会写 stderr 且含路径；由 app 统一打
        return

    # ── 写响应 ──────────────────────────────────────────────────────────────
    def _write_json(self, status: int, payload: dict, *, close: bool = False) -> None:
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if close:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
                try:
                    self.wfile.flush()
                except Exception:
                    pass
        except _DISCONNECT_ERRORS:
            self.close_connection = True

    def send_error(self, code, message=None, explain=None):
        """HTTP 报文层错误也返回 JSON 错误对象（不是 HTML）；不把原始请求写进日志。"""
        try:
            err_code = "WECHAT_INVALID_REQUEST" if int(code) < 500 else "WECHAT_HELPER_ERROR"
            payload = {"ok": False, "code": err_code, "error": "HTTP 请求格式不合法",
                       "hint": "使用 HTTP/1.1 与 JSON 请求体；端点和字段见 docs/WECHAT-PROTOCOL.md"}
            self._write_json(int(code), payload, close=True)
        except Exception:
            pass

    # ── 读请求并分发 ────────────────────────────────────────────────────────
    def _serve(self, method: str) -> None:
        body = b""
        close = False
        try:
            raw_len = self.headers.get("Content-Length")
            if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                status, payload = 400, {"ok": False, "code": "WECHAT_INVALID_REQUEST",
                                        "error": "不支持 Transfer-Encoding: chunked", "hint": "用 Content-Length 发送单个 JSON 对象"}
                self._write_json(status, payload, close=True)
                return
            length = 0
            if raw_len is not None:
                try:
                    length = int(raw_len)
                except ValueError:
                    length = -1
            if length < 0:
                self._write_json(400, {"ok": False, "code": "WECHAT_INVALID_REQUEST",
                                       "error": "Content-Length 非法", "hint": "省略或给非负整数"}, close=True)
                return
            if length > MAX_BODY_BYTES:
                body = None  # 让 app 返回标准错误；不读超大请求体，直接关连接
                close = True
            elif length > 0:
                body = self.rfile.read(length)
                if body is None or len(body) != length:
                    body = b""
                    close = True
            status, payload = self.server.app.dispatch(method, self.path, self.headers, body)
            self._write_json(status, payload, close=close)
        except _DISCONNECT_ERRORS as exc:
            self.close_connection = True
            try:
                self.server.logger.info("client disconnected type=%s", type(exc).__name__)
            except Exception:
                pass

    def do_GET(self):
        self._serve("GET")

    def do_POST(self):
        self._serve("POST")

    def do_PUT(self):
        self._serve("PUT")

    def do_DELETE(self):
        self._serve("DELETE")

    def do_PATCH(self):
        self._serve("PATCH")

    def do_HEAD(self):
        self._serve("HEAD")

    def do_OPTIONS(self):
        self._serve("OPTIONS")
