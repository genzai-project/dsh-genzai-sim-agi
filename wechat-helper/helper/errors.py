"""标准错误对象与异常。

失败对象固定形状：{ok:false, code, error, hint, retryAfterMs?}（见协议 §1.1）。
HTTP 非 2xx 时响应体仍是这个 JSON 对象；发送端点「进入发送尝试后」的失败走
HTTP 200 + 发送结果（ok:false + clientMsgId + channel + foregroundTouched）。
"""

from __future__ import annotations


class HelperError(Exception):
    """小助手对外返回的标准错误（带 HTTP 状态码）。"""

    def __init__(self, code: str, error: str = "", hint: str = "", http_status: int = 409,
                 retry_after_ms: int | None = None):
        super().__init__(f"{code}: {error}")
        self.code = code
        self.error = error
        self.hint = hint
        self.http_status = http_status
        self.retry_after_ms = retry_after_ms

    def to_body(self) -> dict:
        body = {"ok": False, "code": self.code, "error": self.error, "hint": self.hint}
        if self.retry_after_ms is not None:
            body["retryAfterMs"] = max(0, int(self.retry_after_ms))
        return body


def invalid_request(error: str, hint: str = "") -> HelperError:
    return HelperError("WECHAT_INVALID_REQUEST", error, hint, http_status=400)


def not_found(error: str, hint: str = "") -> HelperError:
    return HelperError("WECHAT_NOT_FOUND", error, hint, http_status=404)


def feature_disabled(error: str, hint: str = "") -> HelperError:
    return HelperError("WECHAT_FEATURE_DISABLED", error, hint, http_status=409)


def helper_error(error: str, hint: str = "") -> HelperError:
    return HelperError("WECHAT_HELPER_ERROR", error, hint, http_status=500)


def unauthorized(error: str = "缺少或错误的访问令牌", hint: str = "从运行态文件读取本次启动的令牌，用 Authorization: Bearer <token> 重试") -> HelperError:
    return HelperError("WECHAT_UNAUTHORIZED", error, hint, http_status=401)
