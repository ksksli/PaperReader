"""Paper Reader 无 Qt Python 业务层（阶段 2）。

本包只依赖 Python 标准库，不导入 PySide6 / Qt。

模块划分（文件负责人见 docs/refactor-protocol.md）：

- ``paths``    数据目录与文件名解析
- ``store``    ``library.v2.json`` 的加载、损坏保护、原子写与单写入者锁
- ``library``  论文导入 / 译文关联 / 阅读记录等旧控制器语义
- ``settings`` 翻译设置与 Windows 凭据 target 计算
- ``anchors``  阅读锚点（anchor）校验规则
- ``migration``旧 ``library.json`` → 新 ``library.v2.json`` 的只读迁移

以下模块由并行负责人提供，本包按名字延迟导入，缺失时抛
:class:`ModuleNotReady`（host 映射为 ``INTERNAL``，消息说明模块未就绪）：

- ``credentials`` Windows 凭据管理器读写
- ``cache``       与旧 ``HashJob`` 逐字节一致的缓存身份
- ``selection``   选区翻译 / 解释请求（仅回环 mock）
- ``latex``       Unicode → LaTeX 保守转换
- ``files``       Windows 回收站删除
"""

from __future__ import annotations

import importlib

#: host 自报版本（``host.hello`` 的 ``hostVersion``）。
HOST_VERSION = "0.1.0"

#: 协议版本（``v`` 字段）。
PROTOCOL_VERSION = 1


class CoreError(Exception):
    """业务层可预期错误；``code`` 直接作为协议错误码。"""

    code = "INTERNAL"

    def __init__(self, message="内部错误。"):
        super().__init__(message)
        self.message = message


class BadRequest(CoreError):
    code = "BAD_REQUEST"


class NotFound(CoreError):
    code = "NOT_FOUND"


class InvalidPath(CoreError):
    code = "INVALID_PATH"


class StoreCorrupt(CoreError):
    code = "STORE_CORRUPT"


class SchemaUnsupported(CoreError):
    code = "SCHEMA_UNSUPPORTED"


class Locked(CoreError):
    code = "LOCKED"


class ModuleNotReady(CoreError):
    """并行开发的 core 子模块尚未落盘。"""

    code = "INTERNAL"

    def __init__(self, name):
        super().__init__("core.%s 模块未就绪（并行开发中）。" % name)
        self.module = name


def load(name):
    """延迟导入 ``core.<name>``。

    仅当子模块文件本身缺失时抛 :class:`ModuleNotReady`；子模块内部的导入
    错误按原样抛出，便于诊断真实缺陷。
    """

    try:
        return importlib.import_module("." + name, __name__)
    except ModuleNotFoundError as error:
        if getattr(error, "name", None) == __name__ + "." + name:
            raise ModuleNotReady(name) from error
        raise
