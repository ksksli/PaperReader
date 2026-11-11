"""翻译设置与 Windows 凭据 target（旧 ``translation.py`` 的 settings 部分）。

- 普通设置兼容旧实现，授权默认开启，自动翻译已移除；
- 加载时合并默认值，丢弃已停用的持久化 ``scope`` / ``pages``；
- 保存走 ``tmp + os.replace`` 原子写；
- 凭据 target：``PaperReader/<sha256(dataDir)[:24]>/<sha256(service|baseUrl)[:16]>``；
- ``hasKey`` 通过 :mod:`core.credentials` 读取判断，模块缺失或读取失败一律
  ``False``（不抛）。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlsplit

from core import BadRequest, load

#: 当前桌面设置默认值。
DEFAULTS = {
    "service": "DeepSeek",
    "baseUrl": "https://api.deepseek.com/v1",
    "model": "deepseek-chat",
    "langIn": "en",
    "langOut": "zh-CN",
    "qps": 4,
    "concurrency": 2,
    "timeout": 90,
    "authorized": True,
    "scrollSpeed": 3,
    "sortOrder": "date",
    "outputDirectory": "",
}

#: 已在设置中移除、加载时应丢弃的旧键。
LEGACY_KEYS = ("scope", "pages", "autoTranslate")
#: 单次保存允许的最大字段值长度（防御性上限）。
MAX_TEXT_FIELD = 4096
#: ``settings.setKey`` 的 key 长度上限（协议 §4.4）。
MAX_KEY_LENGTH = 4096


def validate_api_key(key):
    """Validate the ASCII HTTP header value without revealing any secret."""
    if not isinstance(key, str):
        raise BadRequest("API Key 必须是字符串。")
    secret = key.strip()
    if not secret:
        raise BadRequest("请填写 API Key。")
    if any(ord(char) < 33 or ord(char) > 126 for char in secret):
        raise BadRequest("API Key 含中文、全角符号、空格或不可见字符。请在设置中重新粘贴服务商提供的原始 API Key 并保存，不要填写说明文字。")
    if len(secret) > MAX_KEY_LENGTH:
        raise BadRequest("API Key 过长。")
    return secret


class Settings:
    """一个 profile 的 ``translation-settings.json``。"""

    def __init__(self, data_dir):
        self.data_dir = Path(data_dir)
        self.path = self.data_dir / "translation-settings.json"
        self.values = dict(DEFAULTS)
        self._load()

    # ------------------------------------------------------------ 加载
    def _load(self):
        try:
            raw = self.path.read_text(encoding="utf-8")
        except OSError:
            return
        try:
            data = json.loads(raw)
        except (ValueError, TypeError):
            # 与旧实现一致：损坏的设置文件回退默认值，不阻断 host 启动。
            return
        if not isinstance(data, dict):
            return
        values = dict(DEFAULTS)
        values.update(data)
        for key in LEGACY_KEYS:
            values.pop(key, None)
        self.values = values

    # ------------------------------------------------------------ 凭据
    def credential_target(self):
        profile = hashlib.sha256(
            str(self.data_dir.resolve()).encode("utf-8")
        ).hexdigest()[:24]
        service = str(self.values.get("service") or "")
        base_url = str(self.values.get("baseUrl") or "")
        identity = hashlib.sha256(
            (service + "|" + base_url).encode("utf-8")
        ).hexdigest()[:16]
        return "PaperReader/%s/%s" % (profile, identity)

    def has_key(self):
        """是否存在已保存的 API Key；任何异常都视为 ``False``。"""

        try:
            credentials = load("credentials")
            return bool(credentials.read(self.credential_target()))
        except Exception:
            return False

    def set_key(self, key):
        secret = validate_api_key(key)
        credentials = load("credentials")
        credentials.write(self.credential_target(), secret)
        return True

    def clear_key(self):
        credentials = load("credentials")
        credentials.delete(self.credential_target())
        return False

    def read_key(self):
        """读取已保存的 API Key；不存在或读取失败返回 ``""``。

        只应由用户明确发起的翻译请求调用方
        使用（见 app_host._method_selection_request）。
        """

        try:
            credentials = load("credentials")
            return credentials.read(self.credential_target()) or ""
        except Exception:
            return ""

    # ------------------------------------------------------------ 迁移导入
    def reload(self):
        """重新从磁盘加载设置（迁移写入 translation-settings.json 后使用）。"""

        self._load()

    @staticmethod
    def _types_compatible(key, value):
        """旧设置值必须与 DEFAULTS 中该字段的类型兼容才导入。"""

        default = DEFAULTS[key]
        if isinstance(default, bool):
            return isinstance(value, bool)
        if isinstance(default, int):
            return isinstance(value, int) and not isinstance(value, bool)
        return isinstance(value, str)

    def _merge_legacy_values(self, legacy_values):
        """旧 profile 设置合并规则。

        - 只补齐新配置中**仍为默认值**的字段，绝不覆盖已有非默认值；
        - 已停用字段不迁移；
        - ``outputDirectory`` 原样导入（不校验、不创建目录）；
        - 类型与默认值不兼容的旧值跳过。

        返回 ``(merged_or_None, changed)``。
        """

        if not isinstance(legacy_values, dict):
            return None, False
        for alias_source, alias_target in (("saveDir", "outputDirectory"),):
            if alias_target not in legacy_values and alias_source in legacy_values:
                if isinstance(legacy_values[alias_source], str):
                    legacy_values = dict(legacy_values)
                    legacy_values[alias_target] = legacy_values[alias_source]
        merged = dict(self.values)
        changed = False
        for key in DEFAULTS:
            current = merged.get(key, DEFAULTS[key])
            if current != DEFAULTS[key]:
                # 新配置已有非默认值：迁移不得静默覆盖。
                continue
            if key in legacy_values:
                candidate = legacy_values[key]
            else:
                continue
            if not self._types_compatible(key, candidate):
                continue
            if candidate == DEFAULTS[key]:
                continue
            merged[key] = candidate
            changed = True
        return (merged if changed else None), changed

    def preview_legacy(self, legacy_values):
        """dry-run 用：只判断是否会发生设置导入，不写盘。"""

        _merged, changed = self._merge_legacy_values(legacy_values)
        return changed

    def import_legacy(self, legacy_values):
        """迁移旧 profile 设置；仅在确有变化时原子写盘。返回是否写入。"""

        merged, changed = self._merge_legacy_values(legacy_values)
        if not changed or merged is None:
            return False
        self._save(merged)
        self.values = merged
        return True

    # ------------------------------------------------------------ 读快照
    def snapshot(self):
        """返回给 ``settings.get`` / ``settings.update`` 的设置字典。

        ``saveDir`` 是协议 §4.4 的字段名，旧实现叫 ``outputDirectory``；
        两者同时返回且始终一致，便于新旧调用方共存。
        """

        values = dict(self.values)
        values["saveDir"] = str(values.get("outputDirectory") or "")
        return values

    # ------------------------------------------------------------ 保存目录
    def output_folder(self, value):
        text = str(value or "").strip()
        if not text:
            return self.data_dir / "translations"
        if text.startswith("file:"):
            parsed = urlsplit(text)
            raw = unquote(parsed.path)
            if re.match(r"^/[A-Za-z]:[\\/]", raw):
                raw = raw[1:]
            if not raw:
                raise BadRequest("请选择本地或共享文件夹路径。")
            text = raw
        elif re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://", text):
            raise BadRequest("请选择本地或共享文件夹路径。")
        return Path(text).expanduser().resolve()

    def _check_output_folder(self, path):
        try:
            path.mkdir(parents=True, exist_ok=True)
            descriptor, name = tempfile.mkstemp(
                prefix=".paper-reader-check-", dir=str(path)
            )
            os.close(descriptor)
            Path(name).unlink()
        except OSError as error:
            raise BadRequest("无法写入保存目录：%s" % error)
        return path

    # ------------------------------------------------------------ 校验 / 保存
    def _validate(self, source):
        config = {key: source.get(key, DEFAULTS[key]) for key in DEFAULTS}
        service = str(config["service"]).strip()
        if not service:
            raise BadRequest("服务名不能为空。")
        if len(service) > MAX_TEXT_FIELD:
            raise BadRequest("服务名过长。")
        base_url = str(config["baseUrl"]).strip()
        parsed = urlsplit(base_url)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
        ):
            raise BadRequest("请填写有效且不包含凭据或查询参数的 API Base URL。")
        config["service"] = service
        config["baseUrl"] = base_url.rstrip("/")
        for field in ("model", "langIn", "langOut"):
            value = str(config[field]).strip()
            if not value:
                raise BadRequest("模型和语言不能为空。")
            if len(value) > MAX_TEXT_FIELD:
                raise BadRequest("%s 过长。" % field)
            config[field] = value
        for field in ("qps", "concurrency", "timeout"):
            try:
                value = int(config[field])
            except (TypeError, ValueError):
                raise BadRequest("并发、速率和超时须在 1–600 之间。")
            if not 1 <= value <= 600:
                raise BadRequest("并发、速率和超时须在 1–600 之间。")
            config[field] = value
        try:
            scroll = int(config["scrollSpeed"])
        except (TypeError, ValueError):
            raise BadRequest("滚动速度须在 1–10 之间。")
        if not 1 <= scroll <= 10:
            raise BadRequest("滚动速度须在 1–10 之间。")
        config["scrollSpeed"] = scroll
        if config["sortOrder"] not in ("date", "name"):
            raise BadRequest("无效的历史排序方式。")
        destination = str(config.get("outputDirectory") or "").strip()
        if destination:
            folder = self._check_output_folder(self.output_folder(destination))
            config["outputDirectory"] = str(folder)
        else:
            config["outputDirectory"] = ""
        return config

    def _save(self, config):
        self.data_dir.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_name(self.path.name + ".tmp")
        try:
            with open(temporary, "w", encoding="utf-8", newline="\n") as handle:
                json.dump(config, handle, ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(str(temporary), str(self.path))
        finally:
            try:
                temporary.unlink()
            except OSError:
                pass

    def update(self, patch):
        """``settings.update``：patch 与当前值合并、校验后原子保存。"""

        if not isinstance(patch, dict):
            raise BadRequest("patch 必须是对象。")
        merged = dict(self.values)
        if "saveDir" in patch and "outputDirectory" not in patch:
            merged["outputDirectory"] = patch.get("saveDir")
        for key in DEFAULTS:
            if key in patch:
                merged[key] = patch[key]
        config = self._validate(merged)
        self._save(config)
        self.values = config
        return self.snapshot()

    @property
    def sort_order(self):
        value = self.values.get("sortOrder")
        return value if value in ("date", "name") else "date"
