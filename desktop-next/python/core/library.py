"""论文库业务语义（对齐旧 ``desktop/controller.py``）。

要点：

- 记录 id：``sha256(os.path.normcase(str(path)))[:20]``；
- 稳定文档身份：``sha256(os.path.realpath(path).lower())[:24]``（与 Electron
  ``docId`` 同源规则，阅读位置键）；
- 导入校验收紧为“绝对路径 + .pdf + 存在 + 前 1024 字节含 ``%PDF-``”；
- 自动关联同名译文（旧 ``TRANSLATED_NAME`` 正则，唯一候选才关联）；
- 先导入译文再导入原文时合并为一条记录：旧记录 ``reading.left`` → 新记录
  ``reading.right``，并移除重复记录；
- ``date`` 排序 = 列表反转（最新在前），打开文档不改变位置；
- 文档字典的未知字段原样保留（不裁剪），以便旧 profile 无损往返。
"""

from __future__ import annotations

import hashlib
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

from core import BadRequest, CoreError, InvalidPath, NotFound
from core import anchors

#: 旧 controller 的译文文件命名规则（仅 mono 输出可作右栏，绝不使用 dual）。
TRANSLATED_NAME = re.compile(
    r"^(?P<base>.+?)(?:\.no_watermark)?\.(?:zh(?:[-_](?:cn|tw|hans|hant))?\.mono|zh(?:[-_](?:cn|tw|hans|hant))?|translated)\.pdf$",
    re.IGNORECASE,
)

#: 旧 controller 一次导入的 QML 列表通常只有个位数；这里按协议桥的防御上限。
MAX_IMPORT_PATHS = 100
#: 旧 ``opened`` 时间格式。
OPENED_FORMAT = "%Y-%m-%d %H:%M"
#: 合法阅读模式。
MODES = ("original", "translation", "compare")


def _int_value(value, field):
    if isinstance(value, bool) or not isinstance(value, int):
        raise BadRequest("%s 必须是整数。" % field)
    return value


class Library:
    """基于 :class:`core.store.LibraryStore` 的论文库操作。"""

    def __init__(self, store):
        self.store = store

    # ------------------------------------------------------------ 基础工具
    @staticmethod
    def id_for(path):
        """旧记录 id：``sha256(normcase(str(path)))[:20]``。"""

        return hashlib.sha256(os.path.normcase(str(path)).encode()).hexdigest()[:20]

    @staticmethod
    def document_id(path):
        """稳定阅读身份：``sha256(realpath(path).lower())[:24]``。"""

        real = os.path.realpath(str(path)).lower()
        return hashlib.sha256(real.encode("utf-8")).hexdigest()[:24]

    @staticmethod
    def translation_base(path):
        match = TRANSLATED_NAME.fullmatch(Path(path).name)
        return match.group("base").casefold() if match else None

    def _ensure_writable(self):
        self.store.ensure_writable()

    def _documents(self):
        return self.store.documents

    def _find(self, key):
        for document in self.store.documents:
            if document.get("id") == key:
                return document
        return None

    def _reading_entry(self, key):
        if not isinstance(key, str) or not key:
            raise BadRequest("id 必须是非空字符串。")
        document = self._find(key)
        if document is not None:
            return document
        # 协议 §4.2/§4.3：renderer 用 DocView.documentId 作为阅读位置键。
        for candidate in self.store.documents:
            if self.document_id(candidate.get("path", "")) == key:
                return candidate
        raise NotFound("文档不存在。")

    def _view(self, document):
        view = dict(document)
        path_text = str(document.get("path") or "")
        translation = str(document.get("translation") or "")
        try:
            size = int(document.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        try:
            page_count = int(document.get("pages") or 0)
        except (TypeError, ValueError):
            page_count = 0
        reading = document.get("reading")
        view.update(
            {
                "id": str(document.get("id") or ""),
                "path": path_text,
                "title": str(document.get("title") or Path(path_text).stem),
                "size": size,
                "translation": translation,
                "translationSource": str(document.get("translationSource") or ""),
                "pages": page_count,
                "pageCount": page_count,
                "mode": str(document.get("mode") or "compare"),
                "opened": str(document.get("opened") or ""),
                "reading": dict(reading) if isinstance(reading, dict) else {},
                "exists": Path(path_text).is_file(),
                "translationExists": bool(translation) and Path(translation).is_file(),
                "documentId": self.document_id(path_text),
            }
        )
        return view

    # ------------------------------------------------------------ 路径校验
    @staticmethod
    def _path(value):
        if not isinstance(value, str) or not value.strip():
            raise InvalidPath("路径必须是非空字符串。")
        if "\x00" in value:
            raise InvalidPath("路径包含非法字符（NUL）。")
        if not os.path.isabs(value):
            raise InvalidPath("请提供 PDF 文件的绝对路径。")
        try:
            return Path(value).expanduser().resolve()
        except (OSError, ValueError, RuntimeError):
            raise InvalidPath("路径无法解析。")

    @classmethod
    def validate_path(cls, value):
        path = cls._path(value)
        try:
            is_file = path.is_file()
        except OSError:
            is_file = False
        if not is_file or path.suffix.lower() != ".pdf":
            raise InvalidPath("请选择存在的 PDF 文件。")
        try:
            with path.open("rb") as stream:
                head = stream.read(1024)
        except OSError as error:
            raise InvalidPath("无法读取 PDF 文件：%s" % error)
        if b"%PDF-" not in head:
            raise InvalidPath("文件没有有效的 PDF 标识，请检查文件是否损坏。")
        return path

    # ------------------------------------------------------------ 译文关联
    def _known_paths(self, extra=()):
        paths = set()
        for document in self.store.documents:
            if document.get("path"):
                paths.add(Path(str(document["path"])))
            if document.get("translation"):
                paths.add(Path(str(document["translation"])))
        for item in extra:
            paths.add(Path(item))
        return paths

    @staticmethod
    def _sibling_pdfs(path):
        try:
            return [
                item.resolve()
                for item in path.parent.iterdir()
                if item.is_file() and item.suffix.lower() == ".pdf"
            ]
        except OSError:
            return []

    def _original_for(self, translated, known):
        base = self.translation_base(translated)
        if not base:
            return translated
        siblings = [
            item
            for item in self._sibling_pdfs(translated)
            if item.stem.casefold() == base
        ]
        if len(siblings) == 1:
            return siblings[0]
        originals = {
            item
            for item in known
            if item.is_file() and item.stem.casefold() == base
        }
        return next(iter(originals)) if len(originals) == 1 else translated

    def discover_translation(self, entry, extra=()):
        """旧 ``_discover_translation``：自动关联唯一同名 mono 译文。"""

        if entry.get("autoLinkDisabled"):
            return False
        # 显式选择（含旧 profile 的 manual 记录）优先，自动关联不覆盖。
        if entry.get("translation") and entry.get("translationSource") != "automatic":
            return False
        if entry.get("translation") and Path(str(entry["translation"])).is_file():
            return False
        source = Path(str(entry.get("path") or ""))
        known = self._known_paths(extra) | {source}
        candidates = []
        for candidate in set(self._sibling_pdfs(source)) | known:
            if candidate == source:
                continue
            if self.translation_base(candidate) != source.stem.casefold():
                continue
            if self._original_for(candidate, known) != source:
                continue
            try:
                candidates.append(self.validate_path(str(candidate)))
            except (InvalidPath, OSError):
                continue
        entry["translationCandidates"] = len(candidates)
        if len(candidates) != 1:
            return False
        translated = candidates[0]
        entry.update(
            translation=str(translated),
            translationSource="automatic",
            mode="compare",
        )
        reading = entry.get("reading")
        if not isinstance(reading, dict):
            reading = {}
            entry["reading"] = reading
        reading.pop("right", None)
        # 先导入译文再导入原文：合并为一条记录，旧左侧阅读状态转为右侧。
        for old in list(self.store.documents):
            if old is entry:
                continue
            try:
                same = Path(str(old.get("path") or "")) == translated
            except (OSError, ValueError):
                same = False
            if not same:
                continue
            old_reading = old.get("reading")
            state = old_reading.get("left") if isinstance(old_reading, dict) else None
            if state:
                entry["reading"]["right"] = state
            self.store.documents.remove(old)
        return True

    # ------------------------------------------------------------ 查询 / 打开
    def list(self, sort="date"):
        if sort not in ("date", "name"):
            raise BadRequest("sort 必须是 date 或 name。")
        documents = list(self.store.documents)
        if sort == "name":
            documents.sort(
                key=lambda item: (
                    str(item.get("title") or "").casefold(),
                    str(item.get("id") or ""),
                )
            )
        else:
            # 导入顺序稳定：打开文档不改变排名（旧 documents 属性语义）。
            documents = list(reversed(documents))
        return {
            "documents": [self._view(item) for item in documents],
            "activeId": str(self.store.active_id or ""),
            "ui": dict(self.store.ui),
        }

    def open(self, key):
        self._ensure_writable()
        if not isinstance(key, str) or not key:
            raise BadRequest("id 必须是非空字符串。")
        entry = self._find(key)
        if entry is None:
            raise NotFound("文档不存在。")
        path = Path(str(entry.get("path") or ""))
        if not path.is_file():
            raise NotFound("原文件已移动或不存在。请重新导入文件；移除记录不会删除文件。")
        self.store.active_id = key
        self.discover_translation(entry)
        entry["opened"] = datetime.now().strftime(OPENED_FORMAT)
        self.store.flush()
        return {"document": self._view(entry)}

    def close(self):
        self._ensure_writable()
        self.store.active_id = ""
        self.store.flush()
        return {"activeId": ""}

    # ------------------------------------------------------------ 导入
    def import_paths(self, values):
        self._ensure_writable()
        if not isinstance(values, list):
            raise BadRequest("paths 必须是数组。")
        if not values:
            raise BadRequest("paths 不能为空。")
        if len(values) > MAX_IMPORT_PATHS:
            raise BadRequest("一次最多导入 %d 个文件。" % MAX_IMPORT_PATHS)
        validated = []
        skipped = []
        for raw in values:
            label = raw if isinstance(raw, str) else ""
            try:
                validated.append(self.validate_path(raw))
            except (InvalidPath, OSError) as error:
                skipped.append({"path": label, "reason": str(error)})
        known = self._known_paths(validated)
        imported = []
        seen = set()
        first = None
        for path in validated:
            try:
                target = self.validate_path(str(self._original_for(path, known)))
                key = self.id_for(target)
                entry = self._find(key)
                if entry is None:
                    entry = {
                        "id": key,
                        "path": str(target),
                        "title": target.stem,
                        "size": target.stat().st_size,
                        "translation": "",
                        "pages": 0,
                        "mode": "compare",
                        "reading": {},
                    }
                    self.store.documents.append(entry)
                self.discover_translation(entry, validated)
                first = first or key
                if key not in seen:
                    seen.add(key)
                    imported.append(entry)
            except (InvalidPath, OSError) as error:
                skipped.append({"path": str(path), "reason": str(error)})
        if first:
            self.open(first)
        else:
            self.store.flush()
        return {
            "imported": [self._view(entry) for entry in imported],
            "skipped": skipped,
        }

    # ------------------------------------------------------------ 译文操作
    def associate_translation(self, key, value):
        self._ensure_writable()
        entry = self._find(key)
        if entry is None:
            raise NotFound("文档不存在。")
        path = self.validate_path(value)
        if path == Path(str(entry.get("path") or "")):
            raise BadRequest("请选择与原文不同的译文 PDF。")
        entry["translation"] = str(path)
        entry["translationSource"] = "manual"
        entry["autoLinkDisabled"] = False
        reading = entry.get("reading")
        if isinstance(reading, dict):
            reading.pop("right", None)
        entry["mode"] = "compare"
        self.store.flush()
        return {"document": self._view(entry)}

    def detach_translation(self, key):
        self._ensure_writable()
        entry = self._find(key)
        if entry is None:
            raise NotFound("文档不存在。")
        entry["translation"] = ""
        entry["translationSource"] = ""
        entry["autoLinkDisabled"] = True
        entry["mode"] = "original"
        reading = entry.get("reading")
        if isinstance(reading, dict):
            reading.pop("right", None)
        self.store.flush()
        return {"document": self._view(entry)}

    def set_mode(self, key, mode):
        self._ensure_writable()
        if mode not in MODES:
            raise BadRequest("mode 必须是 original / translation / compare。")
        entry = self._find(key)
        if entry is None:
            raise NotFound("文档不存在。")
        entry["mode"] = mode
        self.store.flush()
        return {"document": self._view(entry)}

    def record_pages(self, key, pages):
        self._ensure_writable()
        count = _int_value(pages, "pages")
        if count <= 0:
            raise BadRequest("pages 必须大于 0。")
        entry = self._find(key)
        if entry is None:
            raise NotFound("文档不存在。")
        if entry.get("pages") != count:
            entry["pages"] = count
            self.store.flush()
        return {"document": self._view(entry)}

    def reveal(self, key):
        entry = self._find(key) if isinstance(key, str) else None
        if entry is None:
            raise NotFound("文档不存在。")
        path = Path(str(entry.get("path") or ""))
        if not path.is_file():
            raise NotFound("文件不存在，无法定位。")
        try:
            if os.name == "nt":
                subprocess.Popen(
                    ["explorer.exe", "/select,", str(path)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            elif sys.platform == "darwin":
                subprocess.Popen(
                    ["open", "-R", str(path)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                subprocess.Popen(
                    ["xdg-open", str(path.parent)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
        except OSError as error:
            raise CoreError("无法打开文件管理器：%s" % error)
        return {"ok": True}

    # ------------------------------------------------------------ 移除
    def remove(self, key, delete_files=False):
        # Read-only stores must reject every write, including no-op removals;
        # silently returning {removed: false} would hide the protection.
        self._ensure_writable()
        entry = self._find(key)
        if entry is None:
            return {"removed": False}
        recycled = False
        if delete_files:
            self._ensure_writable()
            paths = {Path(str(entry.get("path") or ""))}
            if entry.get("translation"):
                paths.add(Path(str(entry["translation"])))
            shared = set()
            for other in self.store.documents:
                if other is entry:
                    continue
                for field in ("path", "translation"):
                    if other.get(field):
                        shared.add(Path(str(other[field])))
            paths -= shared
            from core import load

            files = load("files")
            try:
                files.recycle_files(paths)
            except OSError as error:
                raise CoreError("文件未全部移入回收站，已保留记录：%s" % error)
            recycled = True
        else:
            self._ensure_writable()
        self.store.documents = [
            item for item in self.store.documents if item is not entry
        ]
        if self.store.active_id == key:
            self.store.active_id = ""
        self.store.flush()
        return {"removed": True, "filesRecycled": recycled}

    # ------------------------------------------------------------ 阅读记录
    @staticmethod
    def _reading_value(value):
        if not isinstance(value, dict):
            return None
        return dict(value)

    def reading_get(self, key):
        entry = self._reading_entry(key)
        reading = entry.get("reading")
        if not isinstance(reading, dict):
            reading = {}
        return {
            "left": self._reading_value(reading.get("left")),
            "right": self._reading_value(reading.get("right")),
        }

    def reading_save(self, key, side, page, scale, zoom_mode, anchor=None):
        self._ensure_writable()
        entry = self._reading_entry(key)
        clean_side, state = anchors.clean_reading(side, page, scale, zoom_mode, anchor)
        reading = entry.get("reading")
        if not isinstance(reading, dict):
            reading = {}
            entry["reading"] = reading
        reading[clean_side] = state
        self.store.flush()
        return {"state": dict(state)}
