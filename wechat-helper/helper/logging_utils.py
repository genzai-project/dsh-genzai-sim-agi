"""日志：默认 stderr，可落 --log-file；所有输出经 RedactingFormatter 脱敏。

规矩（协议 §1）：
- 不打消息正文（我们的日志调用只打长度/计数/错误码，从不打 text/content）；
- 不打令牌（注册本次 token 后，任何出现都被替换为 ***）；
- 不打完整 wxid / 群 id（统一打码；多长的随机串也当潜在密钥打掉）。

上游 wechatauto 的 logger 在 import 时会给 root 装带内容的控制台 handler，
并可能把读回的消息片段写日志；real_adapter 导入上游后会静音它（见该文件）。
"""

from __future__ import annotations

import logging
import re
import sys
from typing import Iterable

_SECRETS: set[str] = set()

_BEARER_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+")
_WXID_RE = re.compile(r"\bwxid_[A-Za-z0-9_-]{2,}")
_CHATROOM_RE = re.compile(r"\b[A-Za-z0-9_-]{3,}@chatroom\b")
_LONG_RE = re.compile(r"\b[A-Za-z0-9_-]{40,}\b")
_TOKEN_KV_RE = re.compile(r'(?i)("?(?:token|password|secret)"?\s*[:=]\s*"?)[^\s",}]+')


def mask_id(value: object) -> str:
    """wxid / 群 id / 会话 id 的打码显示：保留头 3 尾 2，中间固定 ***。"""
    text = str(value or "")
    if len(text) <= 5:
        return "***" if text else ""
    return f"{text[:3]}***{text[-2:]}"


def register_secret(value: str | None) -> None:
    """登记一个必须从日志里抹掉的秘密串（本次启动令牌）。"""
    if value and len(value) >= 8:
        _SECRETS.add(value)


def redact(text: str) -> str:
    out = str(text)
    for secret in sorted(_SECRETS, key=len, reverse=True):
        if secret:
            out = out.replace(secret, "***")
    out = _BEARER_RE.sub("Bearer ***", out)
    out = _TOKEN_KV_RE.sub(r"\1***", out)
    out = _WXID_RE.sub(lambda m: mask_id(m.group(0)), out)
    out = _CHATROOM_RE.sub(lambda m: mask_id(m.group(0)), out)
    out = _LONG_RE.sub("***", out)
    return out


class RedactingFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return redact(super().format(record))


def setup_logging(level: str = "INFO", log_file: str | None = None) -> logging.Logger:
    """配置本进程日志；重复调用先清掉旧 handler（测试里切换输出用）。"""
    logger = logging.getLogger("wechat_helper")
    logger.setLevel(getattr(logging, str(level).upper(), logging.INFO))
    logger.propagate = False
    for handler in list(logger.handlers):
        logger.removeHandler(handler)
        try:
            handler.close()
        except Exception:
            pass
    formatter = RedactingFormatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    if log_file:
        handler: logging.Handler = logging.FileHandler(log_file, encoding="utf-8")
    else:
        handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(formatter)
    logger.addHandler(handler)
    return logger


def get_logger(name: str = "wechat_helper") -> logging.Logger:
    return logging.getLogger(name if name.startswith("wechat_helper") else f"wechat_helper.{name}")


def silence_logger(name: str) -> None:
    """让某个 logger（含子 logger）彻底不出声：NullHandler + 不传播 + 最高级别。"""
    lg = logging.getLogger(name)
    lg.handlers = [logging.NullHandler()]
    lg.propagate = False
    lg.setLevel(logging.CRITICAL + 10)


def attach_capture_handler(handler: logging.Handler, logger_names: Iterable[str] = ("wechat_helper",)) -> None:
    """测试用：把给定 handler 挂到 logger 上（仍经过 RedactingFormatter 时由调用方决定）。"""
    for name in logger_names:
        logging.getLogger(name).addHandler(handler)
