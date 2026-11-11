"""整篇翻译适配器：驱动现有 D 盘引擎运行时里的 ``desktop/engine_worker.py``。

契约：``docs/refactor-phase34-contract.md`` §2。

- 只 spawn 现有 worker（不改其 JSONL 协议、不升级引擎、不建环境）；
- 单任务状态机：同一时间只有一个整篇任务；``hashing/running/cancelling``
  为活动态，``finished/failed/cancelled`` 为终态，终态只提交一次；
- 事件经 host 的 ``emit_event`` 用同一把 stdout 锁整行写出；
- 取消：worker stdin 在请求写完后即关闭（Windows BabelDOC multiprocessing
  spawn 需要 EOF，见 ``_run``），因此取消无法再写 ``{"cancel":true}``，
  直接仅终止本适配器持有的 worker 进程树（``taskkill /T /F``）。
- 产物先写任务目录（``dataDir/translations/<cacheKey>/<uuid>``），校验为
  PDF 后以论文名发布到设置目录（重名加 ``-<8hex>`` 后缀），记录缓存并把
  译文自动关联到资料库。
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import threading
import uuid
from pathlib import Path

from core import BadRequest, CoreError, NotFound, load
from core import paths

#: 活动状态（同一时间只允许一个任务）。
ACTIVE_STATES = ("hashing", "running", "cancelling")
#: 终态。
TERMINAL_STATES = ("finished", "failed", "cancelled")
#: 引擎根目录名（与 desktop/paths.py 的 ENGINE_SUBDIR 一致）。
ENGINE_SUBDIR = Path("engine") / "pdf2zh"
#: 取消后等待 worker 自行退出的时间。
CANCEL_GRACE_SECONDS = 10.0
#: 引擎事件里允许缺省进度的上限。
MAX_ERROR_LENGTH = 700


class TranslationUnavailable(CoreError):
    """本机缺少翻译引擎运行时（明确不可用，不伪造进度）。"""

    code = "TRANSLATION_UNAVAILABLE"


def _env_flag(name):
    return os.environ.get(name, "").strip() in ("1", "true", "True", "yes")


def convert_overall_progress(value):
    """把 BabelDOC 0.7.1 的 ``overall_progress``（**0..100**）换算为 0..1。

    锁定版本 ``progress_monitor.calculate_current_progress`` 返回百分比，
    因此固定按 100 换算（0→0、0.5→0.005、25→0.25、100→1），不使用
    “>1 才除 100”的启发式。非法/非有限值返回 ``None``。
    """

    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number):
        return None
    return max(0.0, min(1.0, number / 100.0))


def _ancestor_dirs(path, limit=8):
    """``path`` 本身 + 最多 ``limit`` 层父目录（不依赖 Path.parents 切片）。"""

    result = [Path(path)]
    count = 0
    for parent in Path(path).parents:
        result.append(parent)
        count += 1
        if count >= limit:
            break
    return result


def _search_bases(module_file=None, cwd=None):
    """候选根目录：模块所在目录的祖先 + 当前工作目录的祖先（去重保序）。"""

    module_dir = Path(module_file or __file__).resolve().parent
    bases = []
    for base in _ancestor_dirs(module_dir) + _ancestor_dirs(
        Path(cwd if cwd is not None else Path.cwd()).resolve()
    ):
        if base not in bases:
            bases.append(base)
    return bases


def _resolve_engine_root(module_file=None, cwd=None):
    """解析引擎根目录（含 ``runtime/`` 与 ``site-packages/``）。

    覆盖源码布局（祖先目录里的
    ``pdf2zh-v2.10.2-BabelDOC-v0.7.1-with-assets-win64/pdf2zh``）、
    build 布局与发行布局（``<app>/engine/pdf2zh``）。
    """

    candidates = []
    override = os.environ.get("PAPER_READER_ENGINE")
    if override:
        candidates.append(Path(override))
    for base in _search_bases(module_file, cwd):
        candidates.append(base / ENGINE_SUBDIR)
        candidates.append(
            base
            / "pdf2zh-v2.10.2-BabelDOC-v0.7.1-with-assets-win64"
            / "pdf2zh"
        )
    for candidate in candidates:
        if (candidate / "runtime" / "python.exe").is_file():
            return candidate
    return candidates[0] if candidates else Path("engine") / "pdf2zh"


def _worker_root(worker_script):
    """返回 ``engine_worker.py`` 期望的模块根目录（含 ``desktop/reference_guard.py``）。

    与 worker 自身逻辑一致：``<worker_dir>/desktop/reference_guard.py`` 存在
    则根为 worker 目录（发行布局），否则为上一级（源码布局）。
    """

    worker_dir = Path(worker_script).resolve().parent
    if (worker_dir / "desktop" / "reference_guard.py").is_file():
        return worker_dir
    if (worker_dir.parent / "desktop" / "reference_guard.py").is_file():
        return worker_dir.parent
    return None


def _resolve_worker_script(module_file=None, cwd=None):
    """解析 ``engine_worker.py``，覆盖源码 / build / 发行布局。

    依次尝试：显式 env 覆盖 → 各候选根下 ``desktop/engine_worker.py``、
    ``engine/engine_worker.py`` → 引擎根旁边 ``engine_worker.py``；优先返回
    能找到 ``desktop/reference_guard.py`` 的候选，保证 worker 可导入。
    """

    candidates = []
    override = os.environ.get("PAPER_READER_ENGINE_WORKER")
    if override:
        candidates.append(Path(override))
    engine_root = _resolve_engine_root(module_file, cwd)
    bases = _search_bases(module_file, cwd)
    for base in bases:
        candidates.append(base / "desktop" / "engine_worker.py")
        candidates.append(base / "engine" / "engine_worker.py")
    candidates.append(engine_root.parent / "engine_worker.py")
    ordered = []
    for candidate in candidates:
        if candidate not in ordered:
            ordered.append(candidate)
    fallback = None
    for candidate in ordered:
        if not candidate.is_file():
            continue
        if fallback is None:
            fallback = candidate
        if _worker_root(candidate) is not None:
            return candidate
    return fallback if fallback is not None else ordered[0]


def _format_stage(value):
    text = str(value or "").strip()
    return text or "翻译中"


class Engine:
    """单任务翻译状态机（由 host 持有）。"""

    def __init__(self, host):
        self.host = host
        self.data_dir = Path(host.data_dir)
        self._lock = threading.RLock()
        self._job = None
        self._thread = None
        self._status = {
            "jobId": None,
            "documentId": None,
            "state": "idle",
            "stage": "",
        }
        self._closed = False

    # ------------------------------------------------------------ 可用性
    def _engine_python(self):
        return _resolve_engine_root() / "runtime" / "python.exe"

    def _worker(self):
        return _resolve_worker_script()

    def available(self):
        python = self._engine_python()
        if not python.is_file():
            return {
                "available": False,
                "reason": "未找到翻译引擎运行时：%s" % python,
            }
        worker = self._worker()
        if not worker.is_file():
            return {
                "available": False,
                "reason": "缺少 engine_worker.py：%s" % worker,
            }
        return {"available": True, "reason": ""}

    # ------------------------------------------------------------ 状态
    def status(self, job_id=None):
        with self._lock:
            snapshot = dict(self._status)
        if job_id and snapshot.get("jobId") != job_id:
            return {
                "jobId": None,
                "documentId": None,
                "state": "idle",
                "stage": "",
            }
        return snapshot

    def _set_status(self, **values):
        with self._lock:
            self._status.update(values)

    def _emit(self, event, job, data):
        try:
            self.host.emit_event(
                event, job["jobId"] if job else None, job["documentId"] if job else None, data
            )
        except Exception:  # noqa: BLE001 - 事件失败不能拖垮任务
            pass

    # ------------------------------------------------------------ 启动
    def start(self, record_id, scope, pages=None, force=False):
        with self._lock:
            if self._closed:
                raise TranslationUnavailable("host 正在退出。")
            if self._status.get("state") in ACTIVE_STATES:
                raise BadRequest("已有翻译任务正在进行。")
            document = self.host.library._find(record_id)
            if document is None:
                raise NotFound("文档不存在。")
            source = Path(str(document.get("path") or ""))
            if not source.is_file():
                raise NotFound("原文件已移动或不存在。")
            if scope not in ("body", "all", "custom"):
                raise BadRequest("scope 必须是 body / all / custom。")
            pages_text = str(pages or "").strip()
            if scope == "custom":
                if not pages_text:
                    raise BadRequest("自定义范围需要填写页码，例如 1-5,8。")
                if len(pages_text) > 80 or not all(
                    character.isdigit() or character in ",- " for character in pages_text
                ):
                    raise BadRequest("页码范围只能包含数字、逗号与连字符。")
            else:
                pages_text = ""
            available = self.available()
            if not available["available"]:
                raise TranslationUnavailable(available["reason"])
            settings = dict(self.host.settings.values)
            key = self.host.settings.read_key()
            if not key:
                raise BadRequest("请先在设置中保存 API Key。")
            key = load("settings").validate_api_key(key)
            job = {
                "jobId": uuid.uuid4().hex,
                "documentId": self.host.library.document_id(str(source)),
                "recordId": record_id,
                "source": str(source),
                "scope": scope,
                "pages": pages_text,
                "force": bool(force),
                "settings": settings,
                "key": key,
                "cancelRequested": False,
                "terminal": None,
                "worker": None,
                "killTimer": None,
                "output": "",
                "sourceHash": "",
                "cacheKey": "",
            }
            self._job = job
            self._status = {
                "jobId": job["jobId"],
                "documentId": job["documentId"],
                "state": "hashing",
                "stage": "检查缓存",
            }
            thread = threading.Thread(
                target=self._run,
                args=(job,),
                name="paper-reader-translate",
                daemon=True,
            )
            self._thread = thread
            thread.start()
        self._emit(
            "task.progress",
            job,
            {"state": "hashing", "stage": "检查缓存"},
        )
        return {
            "jobId": job["jobId"],
            "documentId": job["documentId"],
            "state": "running",
        }

    # ------------------------------------------------------------ 后台任务
    def _cancelled(self, job):
        with self._lock:
            return bool(job.get("cancelRequested")) or job.get("terminal") is not None

    def _run(self, job):
        process = None
        try:
            cache = load("cache")
            identity = cache.identity(
                job["source"],
                scope=job["scope"],
                pages=job["pages"],
                config=job["settings"],
            )
            job["sourceHash"] = str(identity.get("sourceHash") or "")
            job["cacheKey"] = str(identity.get("cacheKey") or "")
            if self._cancelled(job):
                self._finalize(job, "cancelled", {})
                return
            document = self.host.library._find(job["recordId"])
            if document is None:
                self._finalize(job, "failed", {"error": "文档记录已移除。", "stage": "检查缓存"})
                return
            existing = str(document.get("translation") or "")
            job["superseded_translation"] = existing if document.get("translationSource") == "engine" else ""
            if (not job["force"] and existing and Path(existing).is_file()
                    and document.get("cacheKey") == job["cacheKey"]):
                self._finalize(
                    job,
                    "finished",
                    {"monoPath": existing, "cacheKey": job["cacheKey"]},
                )
                return
            previous_translation = ""
            if job["scope"] == "custom" and existing and Path(existing).is_file():
                if document.get("translationSource") != "engine" or document.get("sourceHash") != job["sourceHash"]:
                    raise BadRequest("已有译文缺少与当前原文的页码映射记录，无法安全继续合并。请保留旧译文并选择全文翻译。")
                previous_translation = existing
            if not job["force"] and not previous_translation and job["cacheKey"]:
                cached = cache.lookup(
                    job["cacheKey"], location=str(paths.cache_path(self.data_dir))
                )
                mono = cached.get("monoPath") if isinstance(cached, dict) else None
                if cached.get("exists") and mono:
                    self._attach(job, mono)
                    self._finalize(
                        job,
                        "finished",
                        {"monoPath": mono, "cacheKey": job["cacheKey"]},
                    )
                    return
            self._set_status(state="running", stage="准备环境 · 启动工作进程")
            self._emit(
                "task.progress",
                job,
                {"state": "running", "stage": "准备环境 · 启动工作进程", "progress": 0},
            )
            output = self.data_dir / "translations" / (job["cacheKey"] or uuid.uuid4().hex) / uuid.uuid4().hex
            output.mkdir(parents=True, exist_ok=True)
            job["output"] = str(output)
            config = dict(job["settings"])
            config["scope"] = job["scope"]
            config["pages"] = job["pages"]
            if _env_flag("PAPER_READER_LOCAL_MOCK"):
                config["_local_mock"] = True
            request = {
                "source": job["source"],
                "config": config,
                "output": str(output),
                "key": job["key"],
                "force": bool(job["force"]),
                "previous_translation": previous_translation,
            }
            environment = dict(os.environ)
            environment["PYTHONIOENCODING"] = "utf-8"
            environment.setdefault("NO_PROXY", "127.0.0.1,localhost,::1")
            if config.get("_local_mock"):
                environment["PAPER_READER_LOCAL_TEST"] = "1"
            worker_python = self._engine_python()
            worker_script = self._worker()
            with self._lock:
                if job["cancelRequested"]:
                    self._finalize(job, "cancelled", {})
                    return
            # Windows 句柄继承：app_host 由 Electron / Node 拉起时，worker
            # 若在 BabelDOC 启动 multiprocessing 子进程时仍持有打开的标准输入
            # 管道，spawn 的 DuplicateHandle 会得到 WinError 5（实测：stdin
            # 读到请求后关闭 / 用文件当 stdin 均正常，保持管道打开必失败）。
            # 因此请求写完后立即关闭 worker stdin；取消改为直接终止自己持有
            # 的 worker 进程树（worker 已无法接收 {"cancel":true}）。
            popen_options = {
                "stdin": subprocess.PIPE,
                "stdout": subprocess.PIPE,
                "stderr": subprocess.PIPE,
                "cwd": str(_worker_root(worker_script) or worker_script.parent.parent),
                "env": environment,
            }
            if os.name == "nt":
                popen_options["creationflags"] = subprocess.CREATE_NO_WINDOW
            process = subprocess.Popen(
                [str(worker_python), str(worker_script)],
                **popen_options,
            )
            with self._lock:
                job["worker"] = process
            stderr_tail = []
            drain = threading.Thread(
                target=self._drain_stderr,
                args=(process, stderr_tail),
                name="paper-reader-engine-stderr",
                daemon=True,
            )
            drain.start()
            payload = json.dumps(request, ensure_ascii=True) + "\n"
            try:
                process.stdin.write(payload.encode("utf-8"))
                process.stdin.flush()
            except (BrokenPipeError, OSError):
                pass
            finally:
                # 关闭写端让 worker 读到 EOF：这是 BabelDOC mp spawn 能正常
                # 工作的前提（见上）。密钥只经过这根内存管道。
                try:
                    process.stdin.close()
                except (BrokenPipeError, OSError, ValueError):
                    pass
            # 密钥只留在 worker stdin 里，这里立即丢弃引用。
            request["key"] = ""
            job["key"] = ""
            terminal = None
            for raw in iter(process.stdout.readline, b""):
                if not raw.strip():
                    continue
                try:
                    event = json.loads(raw.decode("utf-8", "replace"))
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                kind = str(event.get("type") or "")
                if kind.startswith("progress"):
                    self._handle_progress(job, event)
                elif kind == "finish":
                    terminal = True
                    self._complete(job, event.get("path"))
                    break
                elif kind == "error":
                    terminal = True
                    message = str(
                        event.get("message") or event.get("error") or "翻译失败"
                    )
                    self._finalize(
                        job,
                        "failed",
                        {"error": message[:MAX_ERROR_LENGTH], "stage": "翻译中"},
                    )
                    break
                elif kind == "cancelled":
                    terminal = True
                    self._finalize(job, "cancelled", {})
                    break
            try:
                code = process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self._kill_process_tree(process)
                code = process.wait(timeout=10)
            if not terminal:
                if job["cancelRequested"]:
                    self._finalize(job, "cancelled", {})
                else:
                    detail = "".join(stderr_tail)[-400:]
                    self._finalize(
                        job,
                        "failed",
                        {
                            "error": "翻译进程意外退出（%s）。%s" % (code, detail.strip()),
                            "stage": "翻译中",
                        },
                    )
        except Exception as error:  # noqa: BLE001 - 适配器边界必须兜底
            self._finalize(
                job,
                "failed",
                {"error": str(error)[:MAX_ERROR_LENGTH] or "翻译失败。", "stage": "翻译中"},
            )
        finally:
            job["key"] = ""
            with self._lock:
                if job.get("killTimer") is not None:
                    job["killTimer"].cancel()
                    job["killTimer"] = None
                job["worker"] = None

    @staticmethod
    def _drain_stderr(process, target):
        try:
            for line in iter(process.stderr.readline, b""):
                target.append(line.decode("utf-8", "replace"))
                if len(target) > 40:
                    del target[:10]
        except (ValueError, OSError):
            return

    def _handle_progress(self, job, event):
        stage = _format_stage(event.get("stage"))
        data = {"state": "running", "stage": stage}
        progress = convert_overall_progress(event.get("overall_progress"))
        if progress is not None:
            # 引擎自身 100% 只代表“引擎阶段完成”，最终 100% 由
            # task.finished（发布完成后）表达；发布前最多 99%。
            data["progress"] = min(progress, 1.0 if event.get("phase") == "preparing" else 0.99)
            self._set_status(state="running", stage=stage, progress=data["progress"])
        else:
            # 无可计算百分比时只给 stage，不编造 progress。
            self._set_status(state="running", stage=stage)
        self._emit("task.progress", job, data)

    # ------------------------------------------------------------ 完成
    def _complete(self, job, path_value):
        try:
            resolved = Path(str(path_value or "")).resolve()
            output = Path(job["output"]).resolve()
            if resolved != output and output not in resolved.parents:
                raise ValueError("引擎返回了异常输出路径。")
            with resolved.open("rb") as stream:
                if b"%PDF-" not in stream.read(1024):
                    raise ValueError("译文 PDF 无效。")
            # 发布阶段用 stage 表达（引擎已完成，但任务尚未最终完成）。
            self._set_status(state="running", stage="发布译文")
            self._emit("task.progress", job, {"state": "running", "stage": "发布译文"})
            published_path, ok, warning = self._publish(job, resolved)
            final_path = str(published_path)
            self._remember_cache(job, final_path)
            self._attach(job, final_path)
            if ok:
                cleanup_warning = self._remove_superseded_translation(job, final_path)
                if cleanup_warning:
                    warning = cleanup_warning
            data = {
                "monoPath": final_path,
                "cacheKey": job["cacheKey"],
                "published": bool(ok),
            }
            if warning:
                data["warning"] = warning
            self._finalize(job, "finished", data)
        except Exception as error:  # noqa: BLE001 - 引擎产物问题算任务失败
            self._finalize(
                job,
                "failed",
                {"error": str(error)[:MAX_ERROR_LENGTH] or "译文发布失败。", "stage": "发布"},
            )

    def _remove_superseded_translation(self, job, final_path):
        """Only remove an app-generated old PDF after the new one is committed."""
        previous = job.get("superseded_translation")
        if not previous:
            return None
        old = Path(previous)
        try:
            resolved = old.resolve()
            if old.is_symlink() or old.suffix.lower() != ".pdf":
                return None
            if resolved in (Path(final_path).resolve(), Path(job["source"]).resolve()):
                return None
            with self.host._state_lock:
                current = next((doc for doc in self.host.store.documents if doc.get("id") == job["recordId"]), None)
                if not current or Path(current.get("translation") or "").resolve() != Path(final_path).resolve():
                    return None
                for document in self.host.store.documents:
                    for field in ("path", "translation"):
                        value = document.get(field)
                        if value and Path(value).resolve() == resolved:
                            return None
                old.unlink(missing_ok=True)
            # Remove dangling cache entries for the deleted version.
            try:
                cache = load("cache")
                location = str(paths.cache_path(self.data_dir))
                entries = cache.load_entries(location)
                kept = {key: entry for key, entry in entries.items()
                        if not isinstance(entry, dict) or not entry.get("monoPath")
                        or Path(entry["monoPath"]).resolve() != resolved}
                if len(kept) != len(entries):
                    cache.save_entries(location, kept)
            except Exception:
                pass
        except OSError:
            return "新译文已保存，但旧译文暂时无法删除，请关闭占用旧文件的外部程序后清理。"
        return None

    def _output_folder(self):
        value = str(job_output_directory(self.host.settings.values) or "").strip()
        if not value:
            return self.data_dir / "translations"
        try:
            return Path(value).expanduser()
        except (OSError, ValueError):
            return self.data_dir / "translations"

    def _publish(self, job, source_pdf):
        """把内部产物发布到设置目录。

        返回 ``(path, published, warning)``：发布失败时 ``path`` 仍指向有效的
        内部产物（不删除、可阅读），``published=False`` 并给出 warning。
        """

        folder = self._output_folder()
        try:
            folder.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            return (
                source_pdf,
                False,
                "译文已生成，但无法写入设置目录（%s）；已保留在应用数据目录。" % error,
            )
        stem = Path(job["source"]).stem[:140]
        language = (
            re.sub(r"[^A-Za-z0-9_-]", "-", str(job["settings"].get("langOut") or ""))
            or "translated"
        )
        base = "%s.%s.mono" % (stem, language)
        temporary = folder / (".paper-reader-" + uuid.uuid4().hex + ".tmp")
        try:
            shutil.copyfile(str(source_pdf), str(temporary))
            destination = folder / (base + ".pdf")
            for _ in range(100):
                if destination.exists():
                    destination = folder / (base + "-" + uuid.uuid4().hex[:8] + ".pdf")
                try:
                    # Windows rename 不会覆盖已存在目标；重名时加后缀。
                    os.rename(str(temporary), str(destination))
                    return destination, True, None
                except FileExistsError:
                    continue
            raise OSError("无法为译文生成唯一文件名。")
        except OSError as error:
            return (
                source_pdf,
                False,
                "译文已生成，但无法保存到设置目录（%s）；已保留在应用数据目录。" % error,
            )
        finally:
            try:
                temporary.unlink()
            except OSError:
                pass

    def _remember_cache(self, job, mono_path):
        try:
            cache = load("cache")
            record = getattr(cache, "record", None)
            if record is None:
                return
            record(
                job["cacheKey"],
                job["documentId"],
                str(mono_path),
                job["scope"],
                source_hash=job["sourceHash"],
                location=str(paths.cache_path(self.data_dir)),
            )
        except Exception:  # noqa: BLE001 - 缓存记录失败不影响已完成的译文
            try:
                self.host._log("翻译缓存写入失败（任务仍视为完成）。")
            except Exception:
                pass

    def _attach(self, job, mono_path):
        with self.host._state_lock:
            document = self.host.library._find(job["recordId"])
            if document is None:
                return
            document["translation"] = str(mono_path)
            document["translationSource"] = "engine"
            document["sourceHash"] = job["sourceHash"]
            document["cacheKey"] = job["cacheKey"]
            document["mode"] = "compare"
            reading = document.get("reading")
            if isinstance(reading, dict):
                reading.pop("right", None)
            self.host.store.flush()
        try:
            self.host.emit_event(
                "library.changed",
                None,
                job["documentId"],
                {"reason": "translation-linked"},
            )
        except Exception:  # noqa: BLE001
            pass

    # ------------------------------------------------------------ 终态
    def _finalize(self, job, state, data):
        with self._lock:
            if job.get("terminal") is not None:
                return job["terminal"]
            job["terminal"] = state
            stage = str(data.get("stage") or self._status.get("stage") or "")
            status = {
                "jobId": job["jobId"],
                "documentId": job["documentId"],
                "state": state,
                "stage": stage,
            }
            if "error" in data:
                status["error"] = data["error"]
            if "monoPath" in data:
                status["monoPath"] = data["monoPath"]
            if "cacheKey" in data:
                status["cacheKey"] = data["cacheKey"]
            self._status = status
        if state == "finished":
            payload = {
                "monoPath": data.get("monoPath", ""),
                "cacheKey": job.get("cacheKey") or "",
            }
            if "published" in data:
                payload["published"] = bool(data["published"])
            if data.get("warning"):
                payload["warning"] = str(data["warning"])
            self._emit("task.finished", job, payload)
        elif state == "failed":
            self._emit(
                "task.failed",
                job,
                {"error": data.get("error") or "翻译失败。", "stage": status["stage"]},
            )
        elif state == "cancelled":
            self._emit("task.cancelled", job, {})
        return state

    def cancel(self, job_id):
        with self._lock:
            job = self._job
            if job is None or job["jobId"] != job_id or job.get("terminal") is not None:
                return {"cancelled": False}
            if job["cancelRequested"]:
                return {"cancelled": True}
            job["cancelRequested"] = True
            process = job.get("worker")
            self._status.update(state="cancelling", stage="正在取消")
            if process is not None and process.poll() is None:
                # worker stdin 在请求写完后即关闭（Windows mp spawn 需要，
                # 见 _run），无法再写 {"cancel":true}；直接终止自己持有的
                # worker 进程树，读循环会以 cancelled 终态收尾。
                self._kill_process_tree(process)
        self._emit(
            "task.progress",
            job,
            {"state": "cancelling", "stage": "正在取消"},
        )
        return {"cancelled": True}

    def _kill_timer(self, job):
        with self._lock:
            if job.get("terminal") is not None:
                return
            process = job.get("worker")
        if process is not None and process.poll() is None:
            self._kill_process_tree(process)

    @staticmethod
    def _kill_process_tree(process):
        try:
            if os.name == "nt":
                system_root = Path(os.environ.get("SystemRoot", r"C:\Windows"))
                taskkill = system_root / "System32" / "taskkill.exe"
                subprocess.run(
                    [str(taskkill), "/PID", str(process.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=15,
                )
            else:
                process.terminate()
        except (OSError, subprocess.SubprocessError):
            try:
                process.kill()
            except OSError:
                pass

    # ------------------------------------------------------------ 关闭
    def close(self):
        """host 退出时取消并回收自己持有的 worker 进程树。"""

        with self._lock:
            self._closed = True
            job = self._job
            thread = self._thread
        if job is not None and job.get("terminal") is None:
            try:
                self.cancel(job["jobId"])
            except Exception:  # noqa: BLE001
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=CANCEL_GRACE_SECONDS + 5)
        if job is not None:
            process = job.get("worker")
            if process is not None and process.poll() is None:
                self._kill_process_tree(process)
            timer = job.get("killTimer")
            if timer is not None:
                timer.cancel()


def job_output_directory(settings_values):
    """设置里的保存目录（空表示使用 dataDir/translations）。"""

    try:
        return str(settings_values.get("outputDirectory") or "")
    except AttributeError:
        return ""
