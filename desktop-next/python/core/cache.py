"""Translation cache identity and storage.

The identity rule is copied verbatim from the legacy Qt client
(``desktop/translation.py`` ``HashJob.run``)::

    important = {k: config.get(k) for k in
                 ('service', 'baseUrl', 'model', 'langIn', 'langOut', '_local_mock')}
    scope = payload.get('scope') or 'body'
    important['scope'] = scope
    if scope == 'custom':
        important['pages'] = payload.get('pages', '')
    important.update(engine='pdf2zh-next-2.10.2/babeldoc-0.7.1',
                     layout='mono-default-v1', references='stop-v1')
    cacheKey = sha256((sourceHash + json.dumps(important, sort_keys=True)).encode()).hexdigest()

``json.dumps`` deliberately keeps its defaults (``ensure_ascii=True`` and the
default ``', '``/``': '`` separators).  Changing either of those -- or the field
set -- silently invalidates every existing cache entry, so do not "improve" it.

Storage keeps the legacy ``{cacheKey: {...}}`` mapping in
``translation-cache.json``.  Entries written by the old client may be extended
with ``documentId``/``scope`` but are never dropped or rewritten away; writes
are atomic (``tmp`` + ``os.replace``).  A corrupt file raises
:class:`CacheCorrupt` and is left untouched instead of being replaced by an
empty cache.  :func:`merge_legacy` imports a whole legacy mapping without ever
overwriting keys the new cache already has (used by ``migration.run``).
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import tempfile
from collections.abc import Mapping
from pathlib import Path

ENGINE = "pdf2zh-next-2.10.2/babeldoc-0.7.1"
LAYOUT = "mono-default-v1"
REFERENCES = "stop-v1"
IDENTITY_FIELDS = ("service", "baseUrl", "model", "langIn", "langOut", "_local_mock")
SCOPES = ("body", "all", "custom")
CACHE_FILENAME = "translation-cache.json"
CACHE_PATH_ENV = "PAPER_READER_CACHE_PATH"
CHUNK_SIZE = 1024 * 1024

_DEFAULT_LOCATION = None


class CacheCorrupt(ValueError):
    """``translation-cache.json`` exists but is not a JSON object."""


def configure(location):
    """Point ``lookup``/``record`` at a data directory or cache file path.

    ``app_host`` should call this once at start-up with its ``--data-dir``.
    """
    global _DEFAULT_LOCATION
    _DEFAULT_LOCATION = Path(location)
    return cache_file(_DEFAULT_LOCATION)


def configure_for_testing(location):
    """Alias used by tests/other modules for symmetry; same as :func:`configure`."""
    return configure(location)


def reset_configuration():
    """Drop the configured location (tests only)."""
    global _DEFAULT_LOCATION
    _DEFAULT_LOCATION = None


def cache_file(location):
    """Resolve a data directory or a ``*.json`` path to the cache file path."""
    path = Path(location)
    if path.suffix.lower() == ".json":
        return path
    return path / CACHE_FILENAME


def default_location():
    """The configured cache file; raises until :func:`configure` was called."""
    if _DEFAULT_LOCATION is not None:
        return cache_file(_DEFAULT_LOCATION)
    override = os.environ.get(CACHE_PATH_ENV)
    if override:
        return cache_file(Path(override))
    raise RuntimeError(
        "cache location not configured; call core.cache.configure(data_dir) first"
    )


def source_hash(path):
    """SHA-256 of a file as lowercase hex, read in 1 MiB blocks (legacy rule)."""
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for block in iter(lambda: stream.read(CHUNK_SIZE), b""):
            digest.update(block)
    return digest.hexdigest()


def build_important(config, scope="body", pages=""):
    """Build the exact ``important`` dict the legacy ``HashJob`` hashes."""
    config = config if isinstance(config, Mapping) else {}
    important = {key: config.get(key) for key in IDENTITY_FIELDS}
    scope = scope or "body"
    important["scope"] = scope
    if scope == "custom":
        important["pages"] = pages if pages is not None else ""
    important["engine"] = ENGINE
    important["layout"] = LAYOUT
    important["references"] = REFERENCES
    return important


def important_json(important):
    """The exact serialization used by the legacy implementation."""
    return json.dumps(important, sort_keys=True)


def _key_from_source_hash(source_digest, important):
    material = source_digest + json.dumps(important, sort_keys=True)
    return hashlib.sha256(material.encode()).hexdigest()


def compute_key(source_digest, config, scope="body", pages=""):
    """``sha256(sourceHash + json.dumps(important, sort_keys=True))`` (hex)."""
    return _key_from_source_hash(source_digest, build_important(config, scope, pages))


# Friendly alias for callers that prefer the wording of the contract.
cache_key = compute_key


def identity(path, scope="body", pages="", config=None):
    """Return ``{sourceHash, cacheKey, important}`` for a source PDF."""
    digest = source_hash(path)
    important = build_important(config, scope, pages)
    return {
        "sourceHash": digest,
        "cacheKey": _key_from_source_hash(digest, important),
        "important": important,
    }


def load_entries(location):
    """Load the legacy ``{cacheKey: entry}`` mapping.

    A missing file is an empty cache; malformed JSON / a non-object top level
    raises :class:`CacheCorrupt` so callers never overwrite real entries by
    accident.
    """
    path = cache_file(location)
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    try:
        value = json.loads(raw)
    except ValueError as error:
        raise CacheCorrupt("translation-cache.json 不是合法 JSON：" + str(error)) from error
    if not isinstance(value, dict):
        raise CacheCorrupt("translation-cache.json 顶层不是对象。")
    return value


def save_entries(location, entries):
    """Atomically write the whole mapping (``tmp`` + ``os.replace``)."""
    if not isinstance(entries, dict):
        raise TypeError("cache entries must be a dict")
    path = cache_file(location)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(entries, ensure_ascii=False, indent=2)
    descriptor, temporary = tempfile.mkstemp(
        prefix=path.name + ".", suffix=".tmp", dir=str(path.parent)
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def lookup(cache_key, location=None):
    """Look a cache key up and report whether the mono PDF is still on disk."""
    key = str(cache_key or "")
    if not key:
        return {"entry": None, "monoPath": None, "exists": False}
    target = location if location is not None else default_location()
    entries = load_entries(target)
    entry = entries.get(key)
    if not isinstance(entry, dict):
        entry = None
    mono_path = ""
    if entry is not None:
        mono_path = str(entry.get("path") or "")
    exists = bool(mono_path) and Path(mono_path).is_file()
    return {"entry": entry, "monoPath": mono_path or None, "exists": exists}


def record(cache_key, document_id, mono_path, scope, source_hash=None, location=None):
    """Insert/merge one cache entry and persist it atomically.

    Old entries and unknown fields are preserved; only the keys this call
    actually supplies are updated.
    """
    key = str(cache_key or "").strip()
    if not key:
        raise ValueError("cacheKey 不能为空。")
    target = location if location is not None else default_location()
    entries = load_entries(target)
    current = entries.get(key)
    entry = dict(current) if isinstance(current, dict) else {}
    if mono_path:
        entry["path"] = str(mono_path)
    elif "path" not in entry:
        entry["path"] = ""
    if source_hash:
        entry["sourceHash"] = str(source_hash)
    if document_id:
        entry["documentId"] = str(document_id)
    entry["scope"] = scope if scope in SCOPES else "body"
    entries[key] = entry
    save_entries(target, entries)
    return {"entry": entry}


def merge_legacy(entries, location=None):
    """Merge a legacy ``{cacheKey: entry}`` mapping into the new cache file.

    Behaviour (used by ``migration.run``):

    * a key already present in the target cache is **never overwritten**
      (``skipped``); its new entry and unknown fields stay untouched;
    * a new key is written as-is (``merged``) and keeps unknown fields;
    * input is validated before the target is read/written; a corrupt target
      raises :class:`CacheCorrupt` before any write, so nothing is clobbered;
    * the write is atomic and the call is idempotent: running it twice yields
      ``merged == 0`` and does not rewrite the file.

    ``entries`` must be a mapping of non-empty string keys to JSON objects
    (the legacy ``HashJob``/``TranslationService`` format).  Returns
    ``{"merged": int, "skipped": int}``.
    """
    if not isinstance(entries, Mapping):
        raise TypeError("legacy cache entries must be a mapping")
    normalized = {}
    for key, entry in entries.items():
        if not isinstance(key, str) or not key:
            raise ValueError("legacy cacheKey 必须是非空字符串。")
        if not isinstance(entry, dict):
            raise ValueError("legacy cache 条目必须是对象：%s" % (key,))
        normalized[key] = copy.deepcopy(entry)
    target = location if location is not None else default_location()
    existing = load_entries(target)  # raises CacheCorrupt, never writes
    merged = 0
    skipped = 0
    for key, entry in normalized.items():
        if key in existing:
            skipped += 1
            continue
        existing[key] = entry
        merged += 1
    if merged:
        save_entries(target, existing)
    return {"merged": merged, "skipped": skipped}


class CacheStore:
    """Small in-memory view over one ``translation-cache.json`` file."""

    def __init__(self, location):
        self.location = location
        self.entries = load_entries(location)

    @property
    def path(self):
        return cache_file(self.location)

    def reload(self):
        self.entries = load_entries(self.location)
        return self.entries

    def lookup(self, cache_key):
        key = str(cache_key or "")
        entry = self.entries.get(key)
        if not isinstance(entry, dict):
            entry = None
        mono_path = ""
        if entry is not None:
            mono_path = str(entry.get("path") or "")
        exists = bool(mono_path) and Path(mono_path).is_file()
        return {"entry": entry, "monoPath": mono_path or None, "exists": exists}

    def record(self, cache_key, document_id="", mono_path="", scope="body", source_hash=None):
        result = record(
            cache_key,
            document_id,
            mono_path,
            scope,
            source_hash=source_hash,
            location=self.location,
        )
        self.entries = load_entries(self.location)
        return result
