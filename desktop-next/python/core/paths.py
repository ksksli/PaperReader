"""Paper Reader 数据目录解析（对应 docs/refactor-protocol.md §6）。

默认值：

- 新库 / 设置 / 缓存：``%LOCALAPPDATA%\\PDFMathTranslate\\PaperReaderNext``
- 旧资料（只读）：``%LOCALAPPDATA%\\PDFMathTranslate\\PaperReader``

环境变量覆盖：

- ``PAPER_READER_DATA_DIR``：新 profile 目录
- ``PAPER_READER_LEGACY_DIR``：旧资料目录

命令行 ``--data-dir`` / ``--legacy-dir`` 优先级最高（由 app_host 传入）。
"""

from __future__ import annotations

import os
from pathlib import Path

#: 新资料库文件名（协议 §6）。
LIBRARY_FILENAME = "library.v2.json"
#: 旧资料库文件名（旧 controller 使用）。
LEGACY_LIBRARY_FILENAME = "library.json"
#: 翻译设置文件名（旧 translation.py 使用）。
SETTINGS_FILENAME = "translation-settings.json"
#: 翻译缓存文件名（旧 translation.py 使用）。
CACHE_FILENAME = "translation-cache.json"
#: 单写入者锁文件（协议 §5）。
LOCK_FILENAME = "library.lock"


def local_app_data():
    """返回 Windows ``%LOCALAPPDATA%``；非 Windows 退化为用户目录下的路径。"""

    value = os.environ.get("LOCALAPPDATA")
    if value:
        return Path(value)
    return Path.home() / "AppData" / "Local"


def default_data_dir():
    return local_app_data() / "PDFMathTranslate" / "PaperReaderNext"


def default_legacy_dir():
    value = os.environ.get("PAPER_READER_LEGACY_DIR")
    if value:
        return Path(value).expanduser()
    return local_app_data() / "PDFMathTranslate" / "PaperReader"


def resolve_data_dir(value=None):
    """解析新 profile 目录；``value`` 为 ``--data-dir`` 的原始字符串。"""

    if value:
        return Path(value).expanduser().resolve()
    from_env = os.environ.get("PAPER_READER_DATA_DIR")
    if from_env:
        return Path(from_env).expanduser().resolve()
    return default_data_dir().resolve()


def resolve_legacy_dir(value=None):
    """解析旧资料目录（只读）；``value`` 为 ``--legacy-dir`` 的原始字符串。"""

    if value:
        return Path(value).expanduser().resolve()
    return default_legacy_dir().resolve()


def library_path(data_dir):
    return Path(data_dir) / LIBRARY_FILENAME


def legacy_library_path(legacy_dir):
    return Path(legacy_dir) / LEGACY_LIBRARY_FILENAME


def settings_path(data_dir):
    return Path(data_dir) / SETTINGS_FILENAME


def cache_path(data_dir):
    return Path(data_dir) / CACHE_FILENAME


def lock_path(data_dir):
    return Path(data_dir) / LOCK_FILENAME
