"""旧 profile → 新 profile 的只读迁移（library + 设置 + 缓存索引）。

协议 §4.7，以及阶段 2 验收修复要求：

- 旧库**只读**打开（不创建锁、不写任何旧文件）；
- 按记录 ``id`` 合并，保留未知字段；新库已有同 id 时只补缺失字段，
  **不覆盖新值**、不删未知字段 → 重复执行幂等；
- 旧库损坏 / 未知 schema → ``STORE_CORRUPT`` / ``SCHEMA_UNSUPPORTED``，
  且不创建、不覆盖新库；
- 旧 ``translation-settings.json``：只补齐新配置中仍为默认值的字段，不覆盖
  已有非默认值；已停用设置不随迁移恢复；
  ``outputDirectory`` 原样导入；旧文件只读；
- 旧 ``translation-cache.json``：调用 ``core.cache.merge_legacy`` 合并，
  保留旧译文路径 / 未知字段 / 已有新条目；
- 先校验全部旧输入再写盘；``dry_run=True`` 只统计，不写盘（也不获取写锁）。

返回结果在协议字段之外增加 ``settingsImported: bool``、``cacheMerged: int``。
"""

from __future__ import annotations

import json
from pathlib import Path

from core import CoreError, ModuleNotReady, SchemaUnsupported, StoreCorrupt, load
from core import paths as core_paths
from core.settings import Settings
from core.store import LibraryStore, describe_validation_problems

#: 旧库支持的 schema（旧 controller 只认 1）。
LEGACY_SCHEMA = 1
#: 旧 controller 保存的、可迁移的 UI 键。
UI_KEYS = ("sidebarWidth", "collapsed")
#: 旧 profile 里的设置文件名（与旧 translation.py 一致）。
LEGACY_SETTINGS_FILENAME = "translation-settings.json"
#: 旧 profile 里的缓存索引文件名。
LEGACY_CACHE_FILENAME = "translation-cache.json"


class Migration:
    def __init__(self, data_dir, legacy_dir):
        self.data_dir = Path(data_dir)
        self.legacy_dir = Path(legacy_dir)
        self.legacy_path = self.legacy_dir / "library.json"
        self.new_path = self.data_dir / "library.v2.json"
        self.legacy_settings_path = self.legacy_dir / LEGACY_SETTINGS_FILENAME
        self.legacy_cache_path = self.legacy_dir / LEGACY_CACHE_FILENAME
        self.cache_target = core_paths.cache_path(self.data_dir)

    # ------------------------------------------------------------ 只读打开
    def _read_legacy(self):
        """返回旧库 dict；不存在返回 ``None``；损坏 / schema 不支持抛错。"""

        if not self.legacy_path.is_file():
            return None
        try:
            raw = self.legacy_path.read_text(encoding="utf-8")
        except OSError as error:
            raise CoreError("无法读取旧资料库：%s" % error)
        try:
            state = json.loads(raw)
        except (ValueError, TypeError):
            raise StoreCorrupt("旧资料库 JSON 损坏，已拒绝迁移（未修改任何文件）。")
        if not isinstance(state, dict):
            raise StoreCorrupt("旧资料库顶层不是 JSON 对象，已拒绝迁移。")
        if state.get("schema") != LEGACY_SCHEMA:
            raise SchemaUnsupported(
                "旧资料库 schema 为 %r（仅支持 1），已拒绝迁移。"
                % (state.get("schema"),)
            )
        documents = state.get("documents")
        if not isinstance(documents, list):
            raise StoreCorrupt("旧资料库 documents 不是数组，已拒绝迁移。")
        return state

    def _read_legacy_settings(self):
        """返回 ``(values|None, skipped_entry|None)``；旧文件只读。"""

        if not self.legacy_settings_path.is_file():
            return None, None
        try:
            raw = self.legacy_settings_path.read_text(encoding="utf-8")
        except OSError as error:
            return None, {"reason": "旧翻译设置无法读取，已跳过：%s" % error}
        try:
            data = json.loads(raw)
        except (ValueError, TypeError):
            return None, {"reason": "旧翻译设置 JSON 损坏，已跳过。"}
        if not isinstance(data, dict):
            return None, {"reason": "旧翻译设置顶层不是对象，已跳过。"}
        return data, None

    def _read_legacy_cache(self):
        """返回 ``(entries|None, skipped_entry|None)``；旧文件只读。"""

        if not self.legacy_cache_path.is_file():
            return None, None
        try:
            raw = self.legacy_cache_path.read_text(encoding="utf-8")
        except OSError as error:
            return None, {"reason": "旧翻译缓存无法读取，已跳过：%s" % error}
        try:
            entries = json.loads(raw)
        except (ValueError, TypeError):
            return None, {"reason": "旧翻译缓存 JSON 损坏，已跳过。"}
        if not isinstance(entries, dict):
            return None, {"reason": "旧翻译缓存顶层不是对象，已跳过。"}
        return entries, None

    @staticmethod
    def _valid_record(item):
        return (
            isinstance(item, dict)
            and isinstance(item.get("id"), str)
            and bool(item.get("id"))
            and isinstance(item.get("path"), str)
            and bool(item.get("path"))
        )

    # ------------------------------------------------------------ inspect
    def inspect(self):
        exists = self.legacy_path.is_file()
        result = {
            "legacyPath": str(self.legacy_path),
            "exists": exists,
            "documents": 0,
            "schema": 0,
            "writable": False,  # 旧资料始终只读
            "newStorePath": str(self.new_path),
            "newStoreExists": self.new_path.is_file(),
            "legacySettings": self.legacy_settings_path.is_file(),
            "legacyCache": self.legacy_cache_path.is_file(),
        }
        if not exists:
            return result
        state = self._read_legacy()
        result["documents"] = len(
            [item for item in state["documents"] if self._valid_record(item)]
        )
        result["schema"] = state.get("schema")
        return result

    # ------------------------------------------------------------ 缓存辅助
    def _cache_merge_setup(self):
        """返回 ``((merge_fn, loader), skipped_reason)``。

        在任何写盘之前预检新缓存文件：损坏则直接拒绝迁移，绝不覆盖。
        """

        try:
            cache = load("cache")
        except ModuleNotReady:
            return None, "core.cache 模块未就绪，旧翻译缓存未合并。"
        merge = getattr(cache, "merge_legacy", None)
        if merge is None:
            return None, "core.cache 未提供 merge_legacy()，旧翻译缓存未合并。"
        loader = getattr(cache, "load_entries", None)
        target = str(self.cache_target)
        if loader is not None and Path(target).is_file():
            try:
                loader(target)
            except Exception as error:  # noqa: BLE001 - 统一转成可诊断业务错误
                raise CoreError(
                    "新翻译缓存文件损坏，已拒绝迁移（未修改任何文件）：%s" % error
                )
        return (merge, loader), None

    def _preview_cache_merged(self, entries, loader):
        if loader is None:
            return len(entries)
        target = str(self.cache_target)
        if not Path(target).is_file():
            return len(entries)
        try:
            current = loader(target)
        except Exception:  # noqa: BLE001 - 预检已处理，退化为 0
            return 0
        if not isinstance(current, dict):
            return 0
        return sum(1 for key in entries if key not in current)

    # ------------------------------------------------------------ library 合并
    def _merge_library(self, store, legacy_documents, state, dry_run):
        """在独立候选状态里合并并**整体验证**，通过后才替换内存状态/写盘。

        候选验证覆盖「旧记录自身字段类型」以及「与已有记录合并后的结果」；
        任一非法即抛 ``StoreCorrupt``，``store.documents`` 与磁盘文件都不变。
        """

        original_documents = store.documents
        original_active = store.active_id
        original_ui = dict(store.ui)
        # 独立候选状态：深拷贝，避免先改 store.documents 后补检查。
        candidate = [json.loads(json.dumps(document)) for document in original_documents]
        index = {}
        for document in candidate:
            identifier = document.get("id")
            if isinstance(identifier, str):
                index[identifier] = document
        imported = 0
        merged = 0
        for item in legacy_documents:
            copy = json.loads(json.dumps(item))
            identifier = copy.get("id")
            current = index.get(identifier) if isinstance(identifier, str) else None
            if current is None:
                candidate.append(copy)
                if isinstance(identifier, str):
                    index[identifier] = copy
                imported += 1
            else:
                for key, value in copy.items():
                    if key not in current:
                        current[key] = value
                merged += 1
        candidate_active = original_active
        if not candidate_active:
            legacy_active = state.get("active_id")
            if isinstance(legacy_active, str) and legacy_active in index:
                candidate_active = legacy_active
        candidate_ui = dict(original_ui)
        if not candidate_ui:
            legacy_ui = state.get("ui")
            if isinstance(legacy_ui, dict):
                candidate_ui.update(
                    {key: legacy_ui[key] for key in UI_KEYS if key in legacy_ui}
                )
        # 整体验证（含与已有记录合并后的结果）。
        problems = describe_validation_problems(
            candidate, "旧资料迁移后记录结构非法"
        )
        if problems:
            raise StoreCorrupt(
                problems
                + "；已拒绝迁移（未修改新库、未写盘）。"
            )
        if dry_run:
            return imported, merged
        store.ensure_writable()
        changed = (
            candidate != original_documents
            or candidate_active != original_active
            or candidate_ui != original_ui
        )
        # 全部验证通过后才提交到内存状态。
        store.documents = candidate
        store.active_id = candidate_active
        store.ui = candidate_ui
        if changed:
            store.flush()
        return imported, merged

    # ------------------------------------------------------------ run
    def run(self, dry_run=False, store=None):
        """迁移旧 profile。``store`` 由 host 传入以复用已持有的写锁。"""

        dry_run = bool(dry_run)
        # 1) 先只读校验全部旧输入（任何损坏都在写盘前失败/跳过）。
        state = self._read_legacy()
        legacy_settings, settings_skip = self._read_legacy_settings()
        legacy_cache, cache_skip = self._read_legacy_cache()
        skipped = []
        if settings_skip is not None:
            skipped.append(settings_skip)
        if cache_skip is not None:
            skipped.append(cache_skip)
        cache_helpers = None
        cache_skip_reason = None
        if legacy_cache is not None:
            cache_helpers, cache_skip_reason = self._cache_merge_setup()
            if cache_skip_reason:
                skipped.append({"reason": cache_skip_reason})

        if state is None and legacy_settings is None and legacy_cache is None:
            return {
                "imported": 0,
                "merged": 0,
                "skipped": [{"reason": "旧资料库不存在，没有可迁移的内容。"}],
                "newStorePath": str(self.new_path),
                "dryRun": dry_run,
                "settingsImported": False,
                "cacheMerged": 0,
            }

        # 2) library：只在旧 library.json 存在时处理（不存在也无需要锁）。
        imported = 0
        merged = 0
        if state is not None:
            legacy_documents = []
            for item in state["documents"]:
                if self._valid_record(item):
                    legacy_documents.append(item)
                else:
                    entry = {"reason": "旧记录缺少 id 或 path，已跳过。"}
                    if isinstance(item, dict) and isinstance(item.get("id"), str):
                        entry["id"] = item["id"]
                    skipped.append(entry)
            own_store = store is None
            if own_store:
                store = LibraryStore(self.data_dir, acquire=not dry_run)
            try:
                imported, merged = self._merge_library(
                    store, legacy_documents, state, dry_run
                )
            finally:
                if own_store:
                    store.close()
        else:
            skipped.append({"reason": "旧资料库不存在，仅迁移设置与缓存。"})

        # 3) settings：只补齐默认字段；已停用设置不恢复。
        settings_imported = False
        if legacy_settings is not None:
            settings = Settings(self.data_dir)
            if dry_run:
                settings_imported = settings.preview_legacy(legacy_settings)
            else:
                settings_imported = settings.import_legacy(legacy_settings)

        # 4) cache：旧条目并入新缓存文件（保留新条目与未知字段）。
        cache_merged = 0
        if legacy_cache is not None and cache_helpers is not None:
            merge, loader = cache_helpers
            if dry_run:
                cache_merged = self._preview_cache_merged(legacy_cache, loader)
            else:
                outcome = merge(legacy_cache, location=str(self.cache_target))
                if isinstance(outcome, dict):
                    cache_merged = int(outcome.get("merged", 0) or 0)

        return {
            "imported": imported,
            "merged": merged,
            "skipped": skipped,
            "newStorePath": str(self.new_path),
            "dryRun": dry_run,
            "settingsImported": bool(settings_imported),
            "cacheMerged": int(cache_merged),
        }
