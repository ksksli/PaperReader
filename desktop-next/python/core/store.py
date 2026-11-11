"""``library.v2.json`` 存储：损坏保护、原子写、单写入者锁。

对应 docs/refactor-protocol.md §2/§5，以及阶段 2 验收修复要求：

- 文件缺失 → 空库、可写；
- 文件存在但 JSON 损坏 / 顶层非对象 / schema 缺失或非 1 / ``documents`` 非
  数组 / **任一条记录结构非法**（非 dict、``id`` / ``path`` 缺失或非非空
  字符串、已知字段类型错误）→ **只读保护**：``readOnly=True`` + 原因，
  绝不裁剪记录、绝不写盘（flush / 正常退出都不写），原文件字节保持不变；
- 合法记录里的未知字段原样保留；``flush`` 以原始顶层 dict 为基底，只更新
  ``schema/active_id/ui/documents``，未知顶层字段（如 ``unknownTopLevel``）
  不会被删除；
- 写盘：同目录 ``*.tmp`` + ``os.replace``；**无业务变更不写盘**；
- 单写入者：``library.lock`` 以 ``O_CREAT|O_EXCL`` 独占创建，内容
  ``{pid, startedAt}``；锁被存活进程持有 → ``Locked``；写前校验锁属于自己。
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

from core import Locked, SchemaUnsupported, StoreCorrupt

#: 当前资料库 schema。
SCHEMA = 1

#: 侧栏宽度合法范围（旧 controller 的 180–480）。
UI_WIDTH_MIN = 180
UI_WIDTH_MAX = 480

#: 锁文件内容上限（超过视为损坏 -> 按过期锁处理）。
LOCK_CONTENT_LIMIT = 4096

#: 记录里已知的字符串字段（存在时必须是字符串）。
_DOCUMENT_TEXT_FIELDS = (
    "title",
    "translation",
    "translationSource",
    "opened",
    "mode",
    "sourceHash",
    "cacheKey",
)
#: 记录里已知的整数字段（存在时必须是整数，bool 不算）。
_DOCUMENT_INT_FIELDS = ("size", "pages", "translationCandidates")
#: 记录里已知的布尔字段。
_DOCUMENT_BOOL_FIELDS = ("autoLinkDisabled",)


def _pid_alive(pid):
    """判断 pid 是否仍在运行（Windows: OpenProcess + GetExitCodeProcess）。"""

    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            process_query_limited_information = 0x1000
            still_active = 259
            handle = kernel32.OpenProcess(process_query_limited_information, 0, pid)
            if not handle:
                # ERROR_ACCESS_DENIED：进程存在但当前进程无权查询。
                return int(ctypes.get_last_error()) == 5
            try:
                code = wintypes.DWORD()
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return True
                return int(code.value) == still_active
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            # 无法判定时按“存活”处理更安全，避免抢锁。
            return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _clean_ui(value):
    """严格保留旧实现认识的 UI 键并做范围校验。"""

    cleaned = {}
    if not isinstance(value, dict):
        return cleaned
    if "sidebarWidth" in value:
        try:
            width = int(value["sidebarWidth"])
        except (TypeError, ValueError):
            width = None
        if width is not None and UI_WIDTH_MIN <= width <= UI_WIDTH_MAX:
            cleaned["sidebarWidth"] = width
    if "collapsed" in value:
        cleaned["collapsed"] = bool(value["collapsed"])
    return cleaned


def validate_document(document):
    """校验一条论文记录，返回问题列表（空列表表示合法）。

    store 加载 / flush 与 migration 合并候选共用同一套规则，避免出现
    “迁移写入后重启才因字段类型非法进入只读”的不一致。
    """

    problems = []
    if not isinstance(document, dict):
        return ["记录不是 JSON 对象"]
    identifier = document.get("id")
    if not isinstance(identifier, str) or not identifier:
        problems.append("id 缺失或不是非空字符串")
    path = document.get("path")
    if not isinstance(path, str) or not path:
        problems.append("path 缺失或不是非空字符串")
    for field in _DOCUMENT_TEXT_FIELDS:
        if field in document and not isinstance(document[field], str):
            problems.append("%s 不是字符串" % field)
    for field in _DOCUMENT_INT_FIELDS:
        if field in document:
            value = document[field]
            if isinstance(value, bool) or not isinstance(value, int):
                problems.append("%s 不是整数" % field)
    for field in _DOCUMENT_BOOL_FIELDS:
        if field in document and not isinstance(document[field], bool):
            problems.append("%s 不是布尔值" % field)
    if "reading" in document and not isinstance(document["reading"], dict):
        problems.append("reading 不是对象")
    return problems


def validate_documents(documents):
    """校验整份记录数组，返回 ``[{index, id?, problems}]``（空表示合法）。"""

    if not isinstance(documents, list):
        return [{"index": -1, "problems": ["documents 不是数组"]}]
    result = []
    for index, document in enumerate(documents):
        problems = validate_document(document)
        if problems:
            entry = {"index": index, "problems": problems}
            if isinstance(document, dict) and isinstance(document.get("id"), str):
                entry["id"] = document["id"]
            result.append(entry)
    return result


def describe_validation_problems(documents, prefix="资料库记录"):
    """把 :func:`validate_documents` 的结果压成一条可读错误信息。"""

    problems = validate_documents(documents)
    if not problems:
        return ""
    first = problems[0]
    identifier = first.get("id") or "unknown"
    position = "第 %d 条" % (first["index"] + 1) if first["index"] >= 0 else "documents"
    return "%s%s（id=%s）：%s" % (
        prefix,
        position,
        identifier,
        "；".join(first["problems"]),
    )


class LibraryStore:
    """一个 profile 的 ``library.v2.json`` 读写器（单写入者）。"""

    def __init__(self, data_dir, acquire=True):
        self.data_dir = Path(data_dir)
        self.path = self.data_dir / "library.v2.json"
        self.lock_path = self.data_dir / "library.lock"
        self.documents = []
        self.active_id = ""
        self.ui = {}
        self.read_only = False
        self.read_only_code = ""
        self.read_only_reason = ""
        #: 原文件顶层 dict（保留未知顶层字段）；文件缺失时为 None。
        self._raw_state = None
        #: 上次加载/写盘后的状态签名，用于判断是否真的需要写盘。
        self._baseline = None
        self._lock_owned = False
        self._lock_handle = None
        self._load()
        if acquire:
            self.acquire()

    # ---------------------------------------------------------------- 加载
    def _load(self):
        if not self.path.exists():
            self._baseline = self._state_signature()
            return
        try:
            raw = self.path.read_text(encoding="utf-8")
        except OSError as error:
            self._set_read_only(
                "STORE_CORRUPT",
                "资料库文件无法读取，已进入只读保护：%s" % error,
            )
            return
        try:
            state = json.loads(raw)
        except (ValueError, TypeError):
            self._set_read_only(
                "STORE_CORRUPT",
                "资料库 JSON 损坏，已进入只读保护（不会自动覆盖）。",
            )
            return
        if not isinstance(state, dict):
            self._set_read_only(
                "STORE_CORRUPT",
                "资料库顶层不是 JSON 对象，已进入只读保护（不会自动覆盖）。",
            )
            return
        if state.get("schema") != SCHEMA:
            self._set_read_only(
                "SCHEMA_UNSUPPORTED",
                "资料库 schema 为 %r（仅支持 1），已进入只读保护（不会自动覆盖）。"
                % (state.get("schema"),),
            )
            return
        documents = state.get("documents")
        if not isinstance(documents, list):
            self._set_read_only(
                "STORE_CORRUPT",
                "资料库 documents 不是数组，已进入只读保护（不会自动覆盖）。",
            )
            return
        active_id = state.get("active_id", "")
        if not isinstance(active_id, str):
            self._set_read_only(
                "STORE_CORRUPT",
                "资料库 active_id 不是字符串，已进入只读保护（不会自动覆盖）。",
            )
            return
        ui = state.get("ui", {})
        if not isinstance(ui, dict):
            self._set_read_only(
                "STORE_CORRUPT",
                "资料库 ui 不是对象，已进入只读保护（不会自动覆盖）。",
            )
            return
        # 严格校验：局部结构异常也进入只读保护，绝不静默过滤后覆盖原文件。
        problems = validate_documents(documents)
        if problems:
            self._set_read_only(
                "STORE_CORRUPT",
                describe_validation_problems(
                    documents, "资料库记录结构非法"
                )
                + "，已进入只读保护（不会自动覆盖）。",
            )
            return
        self.documents = documents
        self.active_id = active_id
        self.ui = _clean_ui(ui)
        self._raw_state = state
        self._baseline = self._state_signature()

    def _set_read_only(self, code, reason):
        self.read_only = True
        self.read_only_code = code
        self.read_only_reason = reason
        self.documents = []
        self.active_id = ""
        self.ui = {}
        self._raw_state = None
        self._baseline = None

    def read_only_error(self):
        """返回与只读原因对应的异常实例。"""

        if self.read_only_code == "SCHEMA_UNSUPPORTED":
            return SchemaUnsupported(self.read_only_reason)
        return StoreCorrupt(self.read_only_reason or "资料库损坏，已进入只读保护。")

    def ensure_writable(self):
        if self.read_only:
            raise self.read_only_error()

    def _state_signature(self):
        """当前业务状态的稳定签名（只覆盖 schema 负责的四个顶层字段）。"""

        try:
            return json.dumps(
                {
                    "active_id": self.active_id,
                    "ui": _clean_ui(self.ui),
                    "documents": self.documents,
                },
                ensure_ascii=False,
                sort_keys=True,
                default=str,
            )
        except (TypeError, ValueError):
            return None

    def is_dirty(self):
        """是否相对上次加载/写盘发生了需要落盘的变化。"""

        if self.read_only or self._baseline is None:
            return False
        return self._state_signature() != self._baseline

    # ---------------------------------------------------------------- 锁
    def _read_lock(self):
        try:
            raw = self.lock_path.read_text(encoding="utf-8")
        except OSError:
            return None
        if len(raw) > LOCK_CONTENT_LIMIT:
            return None
        try:
            info = json.loads(raw)
        except (ValueError, TypeError):
            return None
        return info if isinstance(info, dict) else None

    def acquire(self):
        """以独占方式创建 ``library.lock``；被存活进程持有时抛 ``Locked``。"""

        if self._lock_owned:
            return
        self.data_dir.mkdir(parents=True, exist_ok=True)
        for _ in range(2):
            try:
                descriptor = os.open(
                    str(self.lock_path),
                    os.O_CREAT | os.O_EXCL | os.O_WRONLY,
                )
            except FileExistsError:
                info = self._read_lock()
                if info is not None:
                    pid = info.get("pid")
                    if _pid_alive(pid):
                        raise Locked(
                            "同一 profile 已有 host 持有写锁（pid=%s）。" % (pid,)
                        )
                else:
                    # 锁文件可能刚被创建、内容尚未写入：近期文件按占用处理，
                    # 避免两个 host 同时抢到写锁。
                    try:
                        age = time.time() - self.lock_path.stat().st_mtime
                    except OSError:
                        age = 999.0
                    if age < 2.0:
                        raise Locked("同一 profile 的写锁正在初始化，请稍后重试。")
                try:
                    self.lock_path.unlink()
                except FileNotFoundError:
                    pass
                except OSError:
                    raise Locked("无法清理过期的 library.lock。")
                continue
            try:
                handle = os.fdopen(descriptor, "w", encoding="utf-8")
                json.dump(
                    {
                        "pid": os.getpid(),
                        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
                    },
                    handle,
                )
                handle.flush()
            except OSError:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
                try:
                    self.lock_path.unlink()
                except OSError:
                    pass
                raise
            self._lock_handle = handle
            self._lock_owned = True
            return
        raise Locked("同一 profile 已有 host 持有写锁。")

    def _ensure_lock_owner(self):
        info = self._read_lock()
        if info is None or info.get("pid") != os.getpid():
            raise Locked("写锁不属于当前 host，已拒绝写盘。")

    # ---------------------------------------------------------------- 写盘
    def flush(self):
        """原子写入 ``library.v2.json``。

        - 只读保护下抛 ``StoreCorrupt`` / ``SchemaUnsupported``，**绝不写盘**；
        - 无业务变更时直接返回，不触碰原文件（mtime/字节保持不变）；
        - 以原始顶层 dict 为基底，只更新 ``schema/active_id/ui/documents``，
          未知顶层字段原样保留。
        """

        if self.read_only:
            raise self.read_only_error()
        if not self._lock_owned:
            raise Locked("当前 store 未持有写锁，已拒绝写盘。")
        self._ensure_lock_owner()
        if not self.is_dirty():
            return
        # 同规则防线：内存状态出现非法记录时拒绝写盘，绝不覆盖原文件。
        problems = describe_validation_problems(self.documents)
        if problems:
            raise StoreCorrupt(problems + "，已拒绝写盘（不会自动覆盖）。")
        payload = dict(self._raw_state) if isinstance(self._raw_state, dict) else {}
        payload["schema"] = SCHEMA
        payload["active_id"] = self.active_id
        payload["ui"] = _clean_ui(self.ui)
        payload["documents"] = self.documents
        text = json.dumps(payload, ensure_ascii=False, indent=2)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_name(self.path.name + ".tmp")
        try:
            with open(temporary, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(str(temporary), str(self.path))
        finally:
            try:
                temporary.unlink()
            except OSError:
                pass
        self._raw_state = payload
        self._baseline = self._state_signature()

    # ---------------------------------------------------------------- 关闭
    def close(self):
        """释放写锁（正常退出）；可重复调用。"""

        if not self._lock_owned:
            return
        try:
            if self._lock_handle is not None:
                self._lock_handle.close()
        except (OSError, ValueError):
            pass
        self._lock_handle = None
        self._lock_owned = False
        try:
            info = self._read_lock()
            if info is not None and info.get("pid") == os.getpid():
                self.lock_path.unlink()
        except OSError:
            pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        self.close()
        return False
