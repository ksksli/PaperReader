#!/usr/bin/env python3
"""Paper Reader 无 Qt Python host（JSONL 协议入口）。

契约：``docs/refactor-protocol.md`` v1。

- stdin / stdout 均为 UTF-8，每行一个 JSON 对象；
- stdout **只**输出协议行：原始 ``sys.stdout.buffer`` + 全局锁 + 单次
  ``write``/``flush``，保证整行原子；``sys.stdout`` 被重定向到 stderr，
  第三方 ``print`` 不会污染协议通道；
- 主线程只做读帧 / 分发；``cache.identity``、``library.import``、
  ``selection.request`` 在工作线程执行；库写操作由一把状态锁串行；
- 退出码：正常 0、锁冲突（``LOCKED``）3、未捕获异常 1。

本文件不导入 PySide6 / Qt。
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import sys
import threading
import traceback
from pathlib import Path

# 便携解释器（例如 pdf2zh runtime 的 ``python313._pth`` 隔离模式）不会像完整
# 安装版 Python 那样把脚本所在目录加入 sys.path；必须在导入 core 之前显式
# 引导本 host 的私有模块目录（不改 _pth、不改系统 Python）。
_PROJECT_DIR = os.path.dirname(os.path.abspath(__file__))
if _PROJECT_DIR and _PROJECT_DIR not in sys.path:
    sys.path.insert(0, _PROJECT_DIR)

from core import (  # noqa: E402 - 必须在 sys.path 引导之后导入
    HOST_VERSION,
    PROTOCOL_VERSION,
    BadRequest,
    CoreError,
    Locked,
    ModuleNotReady,
    NotFound,
    InvalidPath,
    load,
)
from core import migration as migration_module  # noqa: E402
from core import paths  # noqa: E402
from core.engine import Engine  # noqa: E402
from core.library import MAX_IMPORT_PATHS, Library  # noqa: E402
from core.settings import Settings  # noqa: E402
from core.store import LibraryStore  # noqa: E402

#: 单行上限 1 MiB（协议 §1）。
MAX_LINE_BYTES = 1024 * 1024
#: 请求 id 最大长度（协议 §2）。
MAX_ID_LENGTH = 64
#: 保留的历史 id 数量，用于拒绝重复 id（含已完成请求）。
ID_HISTORY = 8192
#: 工作线程数量：缓存哈希 / 导入 / 选区网络并发。
WORKER_COUNT = 4
#: 响应里错误消息的最大长度（防御）。
MAX_ERROR_MESSAGE = 2000

#: 方法 → (处理函数名, 是否异步, 是否需要状态锁)。未列出的方法按协议拒绝。
_METHOD_TABLE = {
    "host.hello": ("_method_host_hello", False, True),
    "host.shutdown": ("_method_host_shutdown", False, True),
    "library.list": ("_method_library_list", False, True),
    "library.import": ("_method_library_import", True, False),
    "library.open": ("_method_library_open", False, True),
    "library.close": ("_method_library_close", False, True),
    "library.remove": ("_method_library_remove", False, True),
    "library.associateTranslation": ("_method_library_associate", False, True),
    "library.detachTranslation": ("_method_library_detach", False, True),
    "library.setMode": ("_method_library_set_mode", False, True),
    "library.recordPages": ("_method_library_record_pages", False, True),
    "library.reveal": ("_method_library_reveal", False, True),
    "library.handle": ("_method_library_handle", False, True),
    "reading.get": ("_method_reading_get", False, True),
    "reading.save": ("_method_reading_save", False, True),
    "settings.get": ("_method_settings_get", False, True),
    "settings.update": ("_method_settings_update", False, True),
    "settings.setKey": ("_method_settings_set_key", False, True),
    "settings.clearKey": ("_method_settings_clear_key", False, True),
    "settings.credentialTarget": ("_method_settings_credential_target", False, True),
    "cache.identity": ("_method_cache_identity", True, False),
    "cache.lookup": ("_method_cache_lookup", False, False),
    "cache.record": ("_method_cache_record", False, False),
    "selection.latex": ("_method_selection_latex", False, False),
    "selection.request": ("_method_selection_request", True, False),
    "translation.start": ("_method_translation_start", False, False),
    "translation.cancel": ("_method_translation_cancel", False, False),
    "translation.status": ("_method_translation_status", False, False),
    "translation.available": ("_method_translation_available", False, False),
    "migration.inspect": ("_method_migration_inspect", False, True),
    "migration.run": ("_method_migration_run", False, True),
}


# ---------------------------------------------------------------------------
# 参数校验
# ---------------------------------------------------------------------------


def _string(params, name, required=True, allow_empty=False, max_length=4096):
    value = params.get(name)
    if value is None:
        if required:
            raise BadRequest("缺少 %s。" % name)
        return None
    if not isinstance(value, str):
        raise BadRequest("%s 必须是字符串。" % name)
    if not allow_empty and not value.strip():
        raise BadRequest("%s 不能为空。" % name)
    if len(value) > max_length:
        raise BadRequest("%s 过长。" % name)
    return value


def _optional_bool(params, name, default=False):
    if name not in params or params.get(name) is None:
        return default
    value = params.get(name)
    if not isinstance(value, bool):
        raise BadRequest("%s 必须是布尔值。" % name)
    return value


def _int(params, name):
    value = params.get(name)
    if isinstance(value, bool) or not isinstance(value, int):
        raise BadRequest("%s 必须是整数。" % name)
    return value


class Host:
    """一个 profile 的 host 实例（持有 store 写锁）。"""

    def __init__(self, data_dir, legacy_dir, out):
        self.data_dir = paths.resolve_data_dir(str(data_dir))
        self.legacy_dir = paths.resolve_legacy_dir(str(legacy_dir))
        self._out = out
        self._write_lock = threading.Lock()
        self._state_lock = threading.RLock()
        self._ids_lock = threading.Lock()
        self._inflight = set()
        self._seen = collections.OrderedDict()
        self._stopping = threading.Event()
        self._log_lock = threading.Lock()
        self._cache_configured = False
        self._executor = None
        self.store = LibraryStore(self.data_dir)
        try:
            self.settings = Settings(self.data_dir)
            self.library = Library(self.store)
            self.migration = migration_module.Migration(
                self.data_dir, self.legacy_dir
            )
            self.engine = Engine(self)
        except Exception:
            self.store.close()
            raise
        self._executor = _Executor(WORKER_COUNT)

    # ------------------------------------------------------------ 日志
    def _log(self, message):
        try:
            with self._log_lock:
                sys.stderr.write("[paper-reader-host] %s\n" % message)
                sys.stderr.flush()
        except Exception:
            pass

    # ------------------------------------------------------------ 写协议行
    def _send(self, payload):
        encoded = (
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
        ).encode("utf-8")
        if len(encoded) > MAX_LINE_BYTES:
            encoded = (
                json.dumps(
                    {
                        "v": PROTOCOL_VERSION,
                        "id": payload.get("id", ""),
                        "ok": False,
                        "error": {
                            "code": "INTERNAL",
                            "message": "响应超过 1 MiB 上限。",
                        },
                    },
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                + "\n"
            ).encode("utf-8")
        with self._write_lock:
            self._out.write(encoded)
            self._out.flush()

    def _respond_ok(self, request_id, result):
        self._send({"v": PROTOCOL_VERSION, "id": request_id, "ok": True, "result": result})

    def _respond_error(self, request_id, code, message):
        message = str(message or "请求失败。")[:MAX_ERROR_MESSAGE]
        self._send(
            {
                "v": PROTOCOL_VERSION,
                "id": request_id,
                "ok": False,
                "error": {"code": code, "message": message},
            }
        )

    def _respond_exception(self, request_id, error):
        code = getattr(error, "code", None)
        if isinstance(error, ModuleNotReady):
            self._respond_error(request_id, "INTERNAL", str(error))
            return
        if isinstance(code, str) and code:
            self._respond_error(request_id, code, str(error) or "请求失败。")
            return
        if isinstance(error, OSError):
            self._log(
                "请求 %s 文件系统错误：\n%s" % (request_id, traceback.format_exc())
            )
            self._respond_error(
                request_id, "INTERNAL", "文件系统操作失败（详见 stderr 日志）。"
            )
            return
        self._log("请求 %s 未捕获异常：\n%s" % (request_id, traceback.format_exc()))
        self._respond_error(request_id, "INTERNAL", "内部错误（详见 stderr 日志）。")

    # ------------------------------------------------------------ 事件
    def emit_event(self, event, job_id=None, document_id=None, data=None):
        """写出 host → main 事件（与响应共用同一把写锁、整行原子）。"""

        payload = {"v": PROTOCOL_VERSION, "event": event}
        if job_id:
            payload["jobId"] = job_id
        if document_id:
            payload["documentId"] = document_id
        payload["data"] = {} if data is None else data
        self._send(payload)

    # ------------------------------------------------------------ id 生命周期
    def _reserve(self, request_id):
        with self._ids_lock:
            if request_id in self._inflight or request_id in self._seen:
                return False
            self._seen[request_id] = True
            self._inflight.add(request_id)
            while len(self._seen) > ID_HISTORY:
                self._seen.popitem(last=False)
            return True

    def _release(self, request_id):
        with self._ids_lock:
            self._inflight.discard(request_id)

    # ------------------------------------------------------------ 帧处理
    def _handle_frame(self, raw):
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            self._log("BAD_FRAME 不是合法 UTF-8，已丢弃。")
            return
        if not text.strip():
            return
        try:
            message = json.loads(text)
        except ValueError:
            self._log("BAD_FRAME 不是合法 JSON，已丢弃：%r" % text[:200])
            return
        if not isinstance(message, dict):
            self._log("BAD_FRAME 顶层不是 JSON 对象，已丢弃。")
            return
        request_id = message.get("id")
        if (
            not isinstance(request_id, str)
            or not request_id
            or len(request_id) > MAX_ID_LENGTH
        ):
            self._log("BAD_FRAME 缺少合法 id（非空字符串且 ≤%d 字符），已丢弃。" % MAX_ID_LENGTH)
            return
        if message.get("v") != PROTOCOL_VERSION:
            self._respond_error(
                request_id,
                "UNSUPPORTED_VERSION",
                "协议版本必须是 %d。" % PROTOCOL_VERSION,
            )
            return
        method = message.get("method")
        if not isinstance(method, str) or not method:
            self._respond_error(request_id, "BAD_REQUEST", "缺少 method。")
            return
        params = message.get("params")
        if params is None:
            params = {}
        if not isinstance(params, dict):
            self._respond_error(request_id, "BAD_REQUEST", "params 必须是对象。")
            return
        if not self._reserve(request_id):
            self._respond_error(
                request_id, "DUPLICATE_ID", "请求 id 已被占用（在途或已处理）。"
            )
            return
        entry = _METHOD_TABLE.get(method)
        if entry is None:
            self._release(request_id)
            if method.startswith("translation."):
                self._respond_error(
                    request_id,
                    "TRANSLATION_UNAVAILABLE",
                    "整篇翻译能力本阶段未接入。",
                )
            else:
                self._respond_error(request_id, "UNKNOWN_METHOD", "未知方法：%s" % method)
            return
        handler_name, is_async, needs_lock = entry
        handler = getattr(self, handler_name)
        if is_async:
            self._executor.submit(self._run_request, request_id, handler, params, needs_lock)
        else:
            self._run_request(request_id, handler, params, needs_lock)

    def _run_request(self, request_id, handler, params, needs_lock):
        try:
            if needs_lock:
                with self._state_lock:
                    result = handler(params)
            else:
                result = handler(params)
            self._respond_ok(request_id, result)
        except Exception as error:  # noqa: BLE001 - 协议边界必须兜底
            self._respond_exception(request_id, error)
        finally:
            self._release(request_id)

    # ------------------------------------------------------------ 主循环
    def serve(self):
        stdin = getattr(sys.stdin, "buffer", None)
        if stdin is None:
            raise RuntimeError("stdin 没有可用的二进制流。")
        # 必须用 read1：BufferedReader.read(n) 会阻塞到凑满 n 字节，管道
        # 保持打开时（Electron 常态）会永远等不到下一条请求。read1 只做一次
        # 底层读取，有多少返回多少。
        read_chunk = getattr(stdin, "read1", None)
        if read_chunk is None:  # pragma: no cover - 极老的 stdin 包装
            read_chunk = stdin.read
        pending = bytearray()
        discarding = False
        while not self._stopping.is_set():
            chunk = read_chunk(65536)
            if not chunk:
                break
            pending.extend(chunk)
            while not self._stopping.is_set():
                newline = pending.find(b"\n")
                if newline < 0:
                    break
                raw = bytes(pending[:newline])
                del pending[: newline + 1]
                if discarding:
                    discarding = False
                    continue
                if raw.endswith(b"\r"):
                    raw = raw[:-1]
                if len(raw) > MAX_LINE_BYTES:
                    self._log("BAD_FRAME 单行超过 1 MiB，已丢弃。")
                    continue
                self._handle_frame(raw)
            if len(pending) > MAX_LINE_BYTES:
                self._log("BAD_FRAME 未找到换行的超长帧，已丢弃该行。")
                pending.clear()
                discarding = True
        if pending and not self._stopping.is_set():
            self._log("EOF 时存在无换行残行，已丢弃（%d 字节）。" % len(pending))

    def teardown(self):
        """退出前取消本 host 持有的翻译 worker、等待在途请求、flush、释放写锁。"""

        try:
            self.engine.close()
        except Exception as error:  # noqa: BLE001 - 退出路径不再抛
            self._log("退出前取消翻译任务失败：%r" % (error,))
        if self._executor is not None:
            self._executor.shutdown(wait=True)
            self._executor = None
        try:
            # 无业务变更时不写盘（正常退出不得改写或重建资料库文件）。
            if not self.store.read_only and self.store.is_dirty():
                self.store.flush()
        except Exception as error:  # noqa: BLE001 - 退出路径不再抛
            self._log("退出前 flush 失败：%r" % (error,))
        finally:
            self.store.close()

    # ------------------------------------------------------------ 缓存辅助
    def _cache_module(self):
        cache = load("cache")
        if not self._cache_configured:
            configure = getattr(cache, "configure", None)
            if configure is not None:
                configure(str(self.data_dir))
            self._cache_configured = True
        return cache

    def _cache_location(self):
        return str(paths.cache_path(self.data_dir))

    @staticmethod
    def _require_callable(module, name, module_name):
        function = getattr(module, name, None)
        if function is None:
            raise CoreError(
                "core.%s 未提供 %s()，并行模块版本不匹配。" % (module_name, name)
            )
        return function

    # ------------------------------------------------------------ host.*
    def _method_host_hello(self, params):
        return {
            "protocolVersion": PROTOCOL_VERSION,
            "hostVersion": HOST_VERSION,
            "dataDir": str(self.data_dir),
            "storePath": str(self.store.path),
            "readOnly": bool(self.store.read_only),
            "readOnlyReason": str(self.store.read_only_reason or ""),
            "legacyDir": str(self.legacy_dir),
            "legacyDetected": self.migration.legacy_path.is_file(),
        }

    def _method_host_shutdown(self, params):
        self._stopping.set()
        return {"bye": True}

    # ------------------------------------------------------------ library.*
    def _method_library_list(self, params):
        sort = params.get("sort")
        if sort is None:
            sort = self.settings.sort_order
        if not isinstance(sort, str):
            raise BadRequest("sort 必须是 date 或 name。")
        return self.library.list(sort)

    def _method_library_import(self, params):
        values = params.get("paths")
        if not isinstance(values, list):
            raise BadRequest("paths 必须是数组。")
        if not values:
            raise BadRequest("paths 不能为空。")
        if len(values) > MAX_IMPORT_PATHS:
            raise BadRequest("一次最多导入 %d 个文件。" % MAX_IMPORT_PATHS)
        # 只读保护必须在做任何慢 IO 之前快速失败。
        self.store.ensure_writable()
        # 锁外：PDF 校验 / stat / 译文原名解析（慢盘、共享目录可能很慢）。
        snapshot = self._documents_snapshot()
        plans, validated, skipped = self._plan_import(values, snapshot)
        # 锁内：只做短时提交（改 documents + flush）。
        with self._state_lock:
            result = self._commit_import(plans, validated)
        result["skipped"] = skipped + result["skipped"]
        return result

    def _documents_snapshot(self):
        """短暂持锁复制当前记录列表（只复制引用，耗时与记录数线性）。"""

        with self._state_lock:
            return list(self.store.documents)

    def _plan_import(self, values, documents):
        """锁外校验导入路径，返回 (plans, validated_paths, skipped)。

        ``plans`` 里已经包含最终原文路径（旧 ``_original_for`` 语义）、记录 id
        与文件大小，提交阶段不再做任何磁盘 IO 校验。
        """

        library = self.library
        validated = []
        skipped = []
        for raw in values:
            label = raw if isinstance(raw, str) else ""
            try:
                validated.append(library.validate_path(raw))
            except (InvalidPath, OSError, CoreError) as error:
                skipped.append({"path": label, "reason": str(error)})
        known = set()
        for document in documents:
            if document.get("path"):
                known.add(Path(str(document["path"])))
            if document.get("translation"):
                known.add(Path(str(document["translation"])))
        known.update(validated)
        plans = []
        for path in validated:
            try:
                target = library.validate_path(str(library._original_for(path, known)))
                plans.append(
                    {
                        "path": str(target),
                        "id": library.id_for(target),
                        "title": target.stem,
                        "size": target.stat().st_size,
                    }
                )
            except (InvalidPath, OSError, CoreError) as error:
                skipped.append({"path": str(path), "reason": str(error)})
        return plans, validated, skipped

    def _commit_import(self, plans, validated):
        """持锁提交：行为与旧 ``Library.import_paths`` 一致（含自动关联/合并）。"""

        library = self.library
        extra = [str(path) for path in validated]
        imported = []
        seen = set()
        first = None
        for plan in plans:
            entry = library._find(plan["id"])
            if entry is None:
                entry = {
                    "id": plan["id"],
                    "path": plan["path"],
                    "title": plan["title"],
                    "size": plan["size"],
                    "translation": "",
                    "pages": 0,
                    "mode": "compare",
                    "reading": {},
                }
                self.store.documents.append(entry)
            library.discover_translation(entry, extra)
            first = first or plan["id"]
            if plan["id"] not in seen:
                seen.add(plan["id"])
                imported.append(entry)
        if first:
            library.open(first)
        else:
            self.store.flush()
        return {
            "imported": [library._view(entry) for entry in imported],
            "skipped": [],
        }

    def _method_library_open(self, params):
        return self.library.open(_string(params, "id"))

    def _method_library_close(self, params):
        return self.library.close()

    def _method_library_remove(self, params):
        return self.library.remove(
            _string(params, "id"), _optional_bool(params, "deleteFiles", False)
        )

    def _method_library_associate(self, params):
        return self.library.associate_translation(
            _string(params, "id"), _string(params, "path")
        )

    def _method_library_detach(self, params):
        return self.library.detach_translation(_string(params, "id"))

    def _method_library_set_mode(self, params):
        return self.library.set_mode(_string(params, "id"), _string(params, "mode"))

    def _method_library_record_pages(self, params):
        return self.library.record_pages(_string(params, "id"), _int(params, "pages"))

    def _method_library_reveal(self, params):
        return self.library.reveal(_string(params, "id"))

    def _method_library_handle(self, params):
        """仅供 Electron 主进程：按记录查询原文/译文真实路径（不转发 renderer）。"""

        record_id = _string(params, "id")
        side = _string(params, "side")
        if side not in ("original", "translation"):
            raise BadRequest("side 必须是 original 或 translation。")
        document = self.library._find(record_id)
        if document is None:
            raise NotFound("文档不存在。")
        field = "path" if side == "original" else "translation"
        value = str(document.get(field) or "")
        if not value:
            raise NotFound(
                "没有可用的%s文件。" % ("原文" if side == "original" else "译文")
            )
        path = Path(value)
        if not path.is_file():
            raise NotFound("文件不存在。")
        return {"path": str(path), "name": path.name, "size": path.stat().st_size}

    # ------------------------------------------------------------ reading.*
    def _method_reading_get(self, params):
        return self.library.reading_get(_string(params, "id"))

    def _method_reading_save(self, params):
        anchor = params.get("anchor")
        if anchor is not None and not isinstance(anchor, dict):
            raise BadRequest("anchor 必须是对象。")
        return self.library.reading_save(
            _string(params, "id"),
            _string(params, "side"),
            _int(params, "page"),
            params.get("scale"),
            _string(params, "zoomMode"),
            anchor,
        )

    # ------------------------------------------------------------ settings.*
    def _settings_snapshot(self):
        return {
            "settings": self.settings.snapshot(),
            "hasKey": bool(self.settings.has_key()),
        }

    def _method_settings_get(self, params):
        return self._settings_snapshot()

    def _method_settings_update(self, params):
        patch = params.get("patch")
        if not isinstance(patch, dict):
            raise BadRequest("patch 必须是对象。")
        self.settings.update(patch)
        return self._settings_snapshot()

    def _method_settings_set_key(self, params):
        self.settings.set_key(_string(params, "key", max_length=4096))
        return {"hasKey": True}

    def _method_settings_clear_key(self, params):
        self.settings.clear_key()
        return {"hasKey": False}

    def _method_settings_credential_target(self, params):
        return {"target": self.settings.credential_target()}

    # ------------------------------------------------------------ cache.*
    def _method_cache_identity(self, params):
        path = _string(params, "path", max_length=4096)
        scope = params.get("scope")
        if scope is None:
            scope = "body"
        if scope not in ("body", "all", "custom"):
            raise BadRequest("scope 必须是 body / all / custom。")
        pages = params.get("pages")
        if pages is None:
            pages = ""
        if not isinstance(pages, str):
            raise BadRequest("pages 必须是字符串。")
        config = params.get("config")
        if config is None:
            config = dict(self.settings.values)
        if not isinstance(config, dict):
            raise BadRequest("config 必须是对象。")
        cache = self._cache_module()
        identity = self._require_callable(cache, "identity", "cache")
        candidate = os.fspath(path)
        if not os.path.isabs(candidate):
            raise InvalidPath("文件路径必须是绝对路径。")
        if not candidate.lower().endswith(".pdf"):
            raise InvalidPath("只支持 .pdf 文件。")
        if not os.path.isfile(candidate):
            raise NotFound("文件不存在。")
        try:
            result = identity(path, scope=scope, pages=pages, config=config)
        except FileNotFoundError:
            raise NotFound("文件不存在。")
        except PermissionError:
            raise InvalidPath("文件没有读取权限。")
        except OSError as error:
            raise CoreError("读取文件失败：%s" % error)
        if not isinstance(result, dict):
            raise CoreError("core.cache.identity() 返回格式不正确。")
        for key in ("sourceHash", "cacheKey", "important"):
            if key not in result:
                raise CoreError("core.cache.identity() 缺少 %s。" % key)
        return result

    def _method_cache_lookup(self, params):
        cache_key = _string(params, "cacheKey", max_length=256)
        cache = self._cache_module()
        function = self._require_callable(cache, "lookup", "cache")
        try:
            return function(cache_key, location=self._cache_location())
        except TypeError:
            # 兼容不带 location 参数的实现（已 configure 过）。
            return function(cache_key)

    def _method_cache_record(self, params):
        cache_key = _string(params, "cacheKey", max_length=256)
        document_id = _string(params, "documentId", max_length=256)
        mono_path = _string(params, "monoPath", max_length=4096)
        scope = _string(params, "scope", max_length=32)
        cache = self._cache_module()
        function = self._require_callable(cache, "record", "cache")
        try:
            return function(
                cache_key,
                document_id,
                mono_path,
                scope,
                location=self._cache_location(),
            )
        except TypeError:
            return function(cache_key, document_id, mono_path, scope)

    # ------------------------------------------------------------ selection.*
    def _method_selection_latex(self, params):
        text = _string(params, "text", max_length=20000)
        latex = load("latex")
        to_latex = self._require_callable(latex, "to_latex", "latex")
        return {"latex": to_latex(text)}

    def _method_selection_request(self, params):
        mode = _string(params, "mode")
        if mode not in ("translate", "explain"):
            raise BadRequest("mode 必须是 translate 或 explain。")
        text = _string(params, "text", max_length=20000)
        allow_network = _optional_bool(params, "allowNetwork", False)
        # 锁内读取设置快照，避免与 settings.update 并发交错。
        with self._state_lock:
            config = dict(self.settings.values)
        # 1) 显式调用意图：未允许联网时绝不读 Key / 不发请求。
        if not allow_network:
            return {
                "status": "error",
                "code": "NETWORK_DISABLED",
                "error": "本次请求未允许联网。",
            }
        # Explicit selection action and a saved Key are required.
        key = self.settings.read_key()
        if not key:
            return {
                "status": "error",
                "code": "MISSING_KEY",
                "error": "请先在设置中保存 API Key。",
            }
        key = load("settings").validate_api_key(key)
        selection = load("selection")
        function = self._require_callable(selection, "request", "selection")
        override = (os.environ.get("PAPER_READER_SELECTION_BASE_URL") or "").strip() or None
        result = function(
            mode,
            text,
            config,
            key,
            allow_network=allow_network,
            base_url_override=override,
        )
        if not isinstance(result, dict) or result.get("status") not in ("ready", "error"):
            raise CoreError("core.selection.request() 返回格式不正确。")
        reply = {"status": result["status"]}
        for field in ("result", "error", "code"):
            if field in result:
                reply[field] = result[field]
        return reply

    # ------------------------------------------------------------ translation.*
    def _method_translation_start(self, params):
        record_id = _string(params, "id")
        scope = _string(params, "scope")
        pages = params.get("pages")
        if pages is not None and not isinstance(pages, str):
            raise BadRequest("pages 必须是字符串。")
        return self.engine.start(
            record_id,
            scope,
            pages,
            _optional_bool(params, "force", False),
        )

    def _method_translation_cancel(self, params):
        return self.engine.cancel(_string(params, "jobId"))

    def _method_translation_status(self, params):
        job_id = params.get("jobId")
        if job_id is not None and not isinstance(job_id, str):
            raise BadRequest("jobId 必须是字符串。")
        return self.engine.status(job_id or None)

    def _method_translation_available(self, params):
        return self.engine.available()

    # ------------------------------------------------------------ migration.*
    def _method_migration_inspect(self, params):
        return self.migration.inspect()

    def _method_migration_run(self, params):
        dry_run = _optional_bool(params, "dryRun", False)
        # 复用 host 已持有写锁的 store，迁移内部不再抢同一把 library.lock。
        result = self.migration.run(dry_run, store=self.store)
        if not dry_run:
            # 迁移可能写入了 translation-settings.json；刷新 host 内存快照，
            # 保证随后的 settings.get / selection 使用迁移后的配置。
            self.settings.reload()
        return result


# ---------------------------------------------------------------------------
# 线程池（stdlib concurrent.futures，Python 3.9 可用）
# ---------------------------------------------------------------------------

try:
    from concurrent.futures import ThreadPoolExecutor as _ThreadPoolExecutor
except ImportError:  # pragma: no cover - Python 3.9 一定可用
    _ThreadPoolExecutor = None


class _Executor:
    """极薄的 ThreadPoolExecutor 包装，便于退出时 wait。"""

    def __init__(self, workers):
        if _ThreadPoolExecutor is None:  # pragma: no cover
            raise RuntimeError("缺少 concurrent.futures。")
        self._pool = _ThreadPoolExecutor(
            max_workers=workers, thread_name_prefix="paper-reader-host"
        )

    def submit(self, function, *args):
        return self._pool.submit(function, *args)

    def shutdown(self, wait=True):
        self._pool.shutdown(wait=wait)


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def main(argv=None):
    # stderr 统一 UTF-8，避免 Windows cp936 让 Electron 诊断日志乱码。
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # pragma: no cover - 老环境可能不支持
        pass
    # 必须先保住真实 stdout，再把 sys.stdout 指向 stderr，防止第三方 print
    # 写坏协议通道。
    protocol_out = getattr(sys.stdout, "buffer", None)
    if protocol_out is None:
        sys.stderr.write("[paper-reader-host] 需要可用的 stdout 二进制流。\n")
        return 1
    sys.stdout = sys.stderr

    parser = argparse.ArgumentParser(
        prog="app_host", description="Paper Reader 无 Qt Python host（JSONL 协议）"
    )
    parser.add_argument("--data-dir", default=None, help="新 profile 数据目录")
    parser.add_argument("--legacy-dir", default=None, help="旧资料目录（只读）")
    try:
        args = parser.parse_args(argv)
    except SystemExit as error:
        return int(error.code or 0)

    try:
        host = Host(
            paths.resolve_data_dir(args.data_dir),
            paths.resolve_legacy_dir(args.legacy_dir),
            protocol_out,
        )
    except Locked as error:
        sys.stderr.write("[paper-reader-host] %s\n" % error)
        sys.stderr.flush()
        return 3
    except Exception:  # noqa: BLE001 - 启动失败以 exit 1 暴露
        traceback.print_exc()
        return 1

    try:
        host.serve()
        return 0
    except Exception:  # noqa: BLE001 - 运行期异常以 exit 1 暴露
        traceback.print_exc()
        return 1
    finally:
        host.teardown()


if __name__ == "__main__":
    sys.exit(main())
