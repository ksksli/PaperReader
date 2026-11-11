"""Local-only BabelDOC assets with persistent, stat-based hash verification.

Installed in the worker AND its multiprocessing children, without editing the
bundled BabelDOC installation. Never restores, downloads or rewrites an asset.
"""
import hashlib
import inspect
import json
import os
from pathlib import Path
import tempfile
import threading


class AssetUnavailable(RuntimeError):
    pass


class AssetVerifier:
    def __init__(self, cache_path):
        self.cache_path = Path(cache_path)
        self.lock = threading.RLock()
        self.records = self._read()

    def _read(self):
        try:
            data = json.loads(self.cache_path.read_text(encoding="utf-8"))
            return data["files"] if data.get("version") == 1 and isinstance(data.get("files"), dict) else {}
        except (OSError, ValueError, TypeError, AttributeError):
            return {}

    @staticmethod
    def _signature(path, expected):
        stat = path.stat()
        if not path.is_file():
            raise OSError("not a regular file")
        return [expected, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino]

    def verify(self, path, expected):
        path = Path(path).resolve()
        with self.lock:
            try:
                signature = self._signature(path, expected)
                if self.records.get(str(path)) == signature:
                    return True
                digest = hashlib.sha3_256()
                with path.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                        digest.update(chunk)
                if signature != self._signature(path, expected):
                    raise AssetUnavailable(f"资源在读取期间发生变化：{path}。请重新部署资源后重试。")
                if digest.hexdigest() != expected:
                    raise AssetUnavailable(f"本地资源损坏：{path}。请重新部署对应资源；程序不会自动下载或恢复。")
            except OSError as error:
                raise AssetUnavailable(f"本地资源缺失或无法读取：{path}。请检查资源路径和权限，或重新部署资源。") from error
            self.records[str(path)] = signature
            self._save()
            return True

    def _save(self):
        # Cache failure only costs another hash next time; asset failures do not.
        temporary = None
        try:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            records = self._read()
            records.update(self.records)
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.cache_path.parent,
                                             prefix=".asset-check-", delete=False) as handle:
                temporary = handle.name
                json.dump({"version": 1, "files": records}, handle, ensure_ascii=True)
            os.replace(temporary, self.cache_path)
        except OSError:
            pass
        finally:
            if temporary and os.path.exists(temporary):
                try:
                    os.unlink(temporary)
                except OSError:
                    pass


def install():
    from babeldoc.assets import assets
    if getattr(assets, "_paper_reader_local_only", False):
        return
    verifier = AssetVerifier(assets.get_cache_file_path("paper-reader-asset-checks-v1.json", "assets"))
    assets.verify_file = verifier.verify

    def forbidden(*args, **kwargs):
        raise AssetUnavailable("所需本地资源不可用，自动下载和解压恢复已禁用。请重新部署模型、字体或 CMap 资源后重试。")

    async def forbidden_async(*args, **kwargs):
        return forbidden(*args, **kwargs)

    for name in ("download_file", "download_cmap_file_async", "get_font_metadata",
                 "get_fastest_upstream", "get_fastest_upstream_for_model", "get_fastest_upstream_for_font",
                 "restore_offline_assets_package_async", "restore_offline_assets_package"):
        original = getattr(assets, name, None)
        if original is not None:
            setattr(assets, name, forbidden_async if inspect.iscoroutinefunction(original) else forbidden)
    # Tiktoken has a separate cache/download path outside babeldoc.assets.
    # Allow local cache reads, but never fetch a missing tokenizer resource.
    try:
        import tiktoken.load as token_assets
        read_file = token_assets.read_file

        def read_local_file(blobpath):
            if str(blobpath).lower().startswith(("http://", "https://", "gs://")):
                raise AssetUnavailable("本地分词器资源缺失或损坏，自动下载已禁用。请重新部署分词器缓存。")
            return read_file(blobpath)

        token_assets.read_file = read_local_file
    except ImportError:
        pass
    assets._paper_reader_local_only = True
