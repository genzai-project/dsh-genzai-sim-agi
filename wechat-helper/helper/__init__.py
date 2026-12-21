"""GENZAI 微信小助手（P73-S3）。

独立 Python 进程，只做「手和眼」：回环 HTTP + JSON，不带模型/人设/记忆，
不连 DSH。协议见仓库 docs/WECHAT-PROTOCOL.md，兼容层全部在本包；
vendor/wechatauto 是 Apache-2.0 上游 wechatauto-replica 1.3.0.3 的逐字节副本。
"""

HELPER_VERSION = "0.1.0-s3"
PROTOCOL_VERSION = 1
SUPPORTED_WECHAT_VERSION = "4.2.0.53"
DEFAULT_HOST = "127.0.0.1"
