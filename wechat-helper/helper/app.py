"""HTTP 路由/鉴权层（与 http.server 解耦，dispatch 可直接单测）。

- 所有端点（包括 GET /health）都要 `Authorization: Bearer <token>`；失败 401 WECHAT_UNAUTHORIZED。
- 非 2xx 响应体仍是标准错误对象 {ok:false, code, error, hint}。
- 访问日志只打路由模板/状态码/耗时/错误码，不打路径参数（wxid/msgId）、查询串、请求体。
- 请求体上限 1 MiB（媒体不走 base64 内嵌）；超限 400 WECHAT_INVALID_REQUEST。
"""

from __future__ import annotations

import hmac
import json
import time
from urllib.parse import parse_qs, unquote, urlsplit

from .contract import SEND_KINDS
from .errors import HelperError, helper_error, invalid_request, not_found
from .logging_utils import get_logger

MAX_BODY_BYTES = 1024 * 1024
MOMENT_ACTIONS = ("like", "comment", "publish")


def _header(headers, name: str) -> str:
    if headers is None:
        return ""
    try:
        value = headers.get(name)
        if value is not None:
            return str(value)
    except Exception:
        pass
    lname = name.lower()
    try:
        for key, value in headers.items():
            if str(key).lower() == lname:
                return str(value)
    except Exception:
        pass
    return ""


class WechatBridgeApp:
    def __init__(self, service, token: str, logger=None):
        if not isinstance(token, str) or len(token) < 32:
            raise ValueError("token must be at least 32 characters")
        self.service = service
        self._token = token
        self._logger = logger or get_logger()

    # ── 鉴权 ────────────────────────────────────────────────────────────────
    def authorized(self, headers) -> bool:
        raw = _header(headers, "Authorization").strip()
        if not raw:
            return False
        parts = raw.split(None, 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return False
        try:
            return hmac.compare_digest(parts[1].strip().encode("utf-8"), self._token.encode("utf-8"))
        except Exception:
            return False

    # ── 路由 ────────────────────────────────────────────────────────────────
    @staticmethod
    def _match(method: str, path: str):
        """返回 (route_template, allowed_methods, params) 或 (None, [], {})。"""
        if not path.startswith("/"):
            return None, (), {}
        parts = path[1:].split("/")
        if any(p == "" for p in parts):
            return None, (), {}
        dec = [unquote(p) for p in parts]
        if dec == ["health"]:
            return "GET /health", ("GET",), {}
        if dec == ["v1", "chats"]:
            return "GET /v1/chats", ("GET",), {}
        if dec == ["v1", "moments"]:
            return "GET /v1/moments", ("GET",), {}
        if len(dec) == 4 and dec[0] == "v1" and dec[1] == "chats" and dec[3] == "messages":
            return "GET /v1/chats/:id/messages", ("GET",), {"id": dec[2]}
        if len(dec) == 4 and dec[0] == "v1" and dec[1] == "chats" and dec[3] == "members":
            return "GET /v1/chats/:id/members", ("GET",), {"id": dec[2]}
        if len(dec) == 4 and dec[0] == "v1" and dec[1] == "chats" and dec[3] == "read":
            return "POST /v1/chats/:id/read", ("POST",), {"id": dec[2]}
        if len(dec) == 5 and dec[0] == "v1" and dec[1] == "messages" and dec[3] == "media":
            return "GET /v1/messages/:msgId/media/:mediaId", ("GET",), {"msgId": dec[2], "mediaId": dec[4]}
        if len(dec) == 3 and dec[0] == "v1" and dec[1] == "send":
            return "POST /v1/send/:kind", ("POST",), {"kind": dec[2]}
        if len(dec) == 3 and dec[0] == "v1" and dec[1] == "moments" and dec[2] in MOMENT_ACTIONS:
            return "POST /v1/moments/:action", ("POST",), {"action": dec[2]}
        return None, (), {}

    @staticmethod
    def _json_body(body_bytes, *, code: str):
        if body_bytes is None:
            raise HelperError(code, "请求体过大（上限 1 MiB）", "媒体文件不内嵌 base64；发送只传受管目录里的 filePath", http_status=400)
        if not body_bytes or not body_bytes.strip():
            raise HelperError(code, "请求体为空，需要 JSON 对象", "发送/互动端点的请求体必须是 JSON 对象，见 docs/WECHAT-PROTOCOL.md", http_status=400)
        try:
            data = json.loads(body_bytes.decode("utf-8"))
        except Exception:
            raise HelperError(code, "请求体不是合法的 UTF-8 JSON", "请求体必须是单个 JSON 对象", http_status=400)
        if not isinstance(data, dict):
            raise HelperError(code, "请求体必须是 JSON 对象", "不要传数组/字符串/数字", http_status=400)
        return data

    def dispatch(self, method: str, target: str, headers, body_bytes: bytes | None) -> tuple[int, dict]:
        started = time.monotonic()
        route, status, code = "route:unknown", 500, ""
        try:
            parsed = urlsplit(target if isinstance(target, str) else "")
            if not self.authorized(headers):
                raise HelperError("WECHAT_UNAUTHORIZED", "缺少或错误的访问令牌",
                                  "从运行态文件读取本次启动的令牌，用 Authorization: Bearer <token> 重试", http_status=401)
            template, allowed, params = self._match(method, parsed.path)
            if template is None:
                route = "route:not-found"
                raise not_found("接口不存在", "见 docs/WECHAT-PROTOCOL.md 的端点清单")
            route = template
            if method not in allowed:
                raise HelperError("WECHAT_INVALID_REQUEST", f"方法 {method} 不被该端点支持", f"该端点只支持 {' / '.join(allowed)}", http_status=405)
            query = parse_qs(parsed.query, keep_blank_values=True)

            def q(name):
                if name not in query:
                    return None
                values = query[name]
                return values[0] if values else None

            if template == "GET /health":
                payload = self.service.health()
                if payload.get("ok") is True:
                    status, code = 200, ""
                else:
                    status, code = 200, str(payload.get("code") or "WECHAT_HELPER_ERROR")
            elif template == "GET /v1/chats":
                status, payload, code = 200, self.service.list_chats(), ""
            elif template == "GET /v1/chats/:id/messages":
                status, payload = 200, self.service.get_messages(params["id"], since=q("since"), before=q("before"), limit=q("limit"))
            elif template == "GET /v1/chats/:id/members":
                status, payload = 200, self.service.list_members(params["id"])
            elif template == "POST /v1/chats/:id/read":
                if body_bytes is None:
                    raise invalid_request("请求体过大（上限 1 MiB）", '标记已读只需 {"upToMessageId": "..."} 或空对象')
                if not body_bytes.strip():
                    body = {}
                else:
                    body = self._json_body(body_bytes, code="WECHAT_INVALID_REQUEST")
                status, payload = 200, self.service.mark_read(params["id"], body)
            elif template == "GET /v1/messages/:msgId/media/:mediaId":
                status, payload = 200, self.service.fetch_media(params["msgId"], params["mediaId"])
            elif template == "POST /v1/send/:kind":
                body = self._json_body(body_bytes, code="WECHAT_INVALID_SEND_REQUEST")
                status, payload = self.service.send(params["kind"], body)
                status = 200
            elif template == "GET /v1/moments":
                status, payload = 200, self.service.list_moments(limit=q("limit"), before=q("before"))
            elif template == "POST /v1/moments/:action":
                body = self._json_body(body_bytes, code="WECHAT_INVALID_REQUEST")
                status, payload = 200, self.service.moment_action(params["action"], body)
            else:  # pragma: no cover - 路由表与上面分支必须同步
                raise not_found("接口不存在", "见 docs/WECHAT-PROTOCOL.md 的端点清单")
            return status, payload
        except HelperError as exc:
            status, code = exc.http_status, exc.code
            return status, exc.to_body()
        except Exception as exc:
            status, code = 500, "WECHAT_HELPER_ERROR"
            try:
                self._logger.error("unhandled error route=%s type=%s", route, type(exc).__name__)
            except Exception:
                pass
            return status, helper_error("小助手内部错误", "查看小助手日志（--log-file）；不要当作成功").to_body()
        finally:
            try:
                self._logger.info("http route=%s status=%d ms=%.1f code=%s", route, status, (time.monotonic() - started) * 1000.0, code)
            except Exception:
                pass
