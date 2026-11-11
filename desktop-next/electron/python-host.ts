/**
 * Python host supervisor for the Electron main process.
 *
 * Owns exactly one `desktop-next/python/app_host.py` child and speaks the
 * JSONL protocol from `docs/refactor-protocol.md`:
 *
 *   - one JSON object per line over stdin/stdout, UTF-8, `\n` framed;
 *   - stdout is protocol-only, every other byte stream is stderr;
 *   - chunked reads are reassembled, partial lines never parsed, 1 MiB cap;
 *   - every request is correlated by `id` with a timeout (30 s default);
 *   - host exit rejects all pending requests with `HOST_EXITED`, keeps the
 *     last 4 KiB of stderr for diagnostics and never restarts automatically
 *     (an infinite restart loop would hide the failure from the user).
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  DEFAULT_ERROR_MESSAGES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HOST_SHUTDOWN_TIMEOUT_MS,
  MAX_LINE_BYTES,
  METHODS,
  PROTOCOL_VERSION,
  STDERR_LOG_BYTES,
  STDERR_TAIL_BYTES,
  isProtocolErrorCode,
  type HostErrorCode,
  type HostEvent,
  type MethodName,
  type MethodParams,
  type MethodResults,
} from "../shared/protocol";

/** Error carrying a protocol/bridge code; the only error type `request()` throws. */
export class HostError extends Error {
  readonly code: HostErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: HostErrorCode, message?: string, details: Record<string, unknown> = {}) {
    super(message && message.trim() ? message : DEFAULT_ERROR_MESSAGES[code]);
    this.name = "HostError";
    this.code = code;
    this.details = details;
  }
}

export function isHostError(error: unknown): error is HostError {
  return error instanceof HostError;
}

export interface PythonHostOptions {
  /** Profile directory passed to the host as `--data-dir`. */
  dataDir: string;
  /** Absolute path to `app_host.py`; defaults to `<build>/python/app_host.py`. */
  appHostPath?: string;
  /** Interpreter. Defaults to `PAPER_READER_PYTHON`, then the packaged/dev
   *  engine runtime if present, then `python` on PATH. */
  pythonPath?: string;
  /** Optional read-only legacy library directory (`--legacy-dir`). */
  legacyDir?: string;
  /** Extra argv (diagnostics/development only). */
  extraArgs?: string[];
  /** Working directory for the child; defaults to the parent of `python/`. */
  cwd?: string;
  /** Extra environment variables merged over `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Default per-request timeout. */
  defaultTimeoutMs?: number;
  /** Prefix for console lines; tests pass a different one. */
  logPrefix?: string;
}

export interface PythonHostDiagnostics {
  pythonPath: string;
  pythonSource: PythonPathSource;
  pythonCandidates: readonly string[];
  args: string[];
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  startedAt: string | null;
  exitedAt: string | null;
  pendingRequests: string[];
  /** Last 4 KiB of (redacted) stderr, for post-mortem diagnostics. */
  stderrTail: string;
  lastError: string | null;
}

interface PendingRequest {
  method: string;
  startedAt: number;
  timer: NodeJS.Timeout;
  resolve: (result: unknown) => void;
  reject: (error: HostError) => void;
}

type EventHandler = (event: HostEvent) => void;

const DEFAULT_LOG_PREFIX = "[python-host]";

/**
 * Redact likely credentials before any host stderr/JSON fragment reaches the
 * Electron console. Deliberately heuristic: it must never echo an API key even
 * when Python logs a request body.
 */
export function redactSecrets(text: string): string {
  let redacted = text;
  // OpenAI-style keys.
  redacted = redacted.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***");
  // "authorization: Bearer <token>" — the token follows the scheme word, so the
  // whole tail must go, not just the word "Bearer".
  redacted = redacted.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 ***");
  // "key=..." / "authorization: ..." style fields.
  redacted = redacted.replace(
    /(api[_-]?key|apikey|authorization|token|secret|password|passwd)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    "$1=***",
  );
  // Any remaining long opaque token (base64/hex/JWT-ish) is treated as a secret.
  redacted = redacted.replace(/\b[A-Za-z0-9_+/=-]{40,}\b/g, "***");
  return redacted;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function truncateForLog(text: string, limit = 300): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** Where the interpreter path came from, surfaced in diagnostics/reports. */
export type PythonPathSource =
  | "explicit"
  | "PAPER_READER_PYTHON"
  | "PAPER_READER_ENGINE_PYTHON"
  | "engine-runtime"
  | "PATH";

export interface PythonResolution {
  /** Interpreter used for spawn. */
  path: string;
  /** Why this interpreter was chosen. */
  source: PythonPathSource;
  /** Ordered candidates that were considered (for diagnostics). */
  candidates: string[];
  /** Existing candidate that was picked, or null when falling back to PATH. */
  existing: string | null;
}

/** Installed engine runtime directory names (no absolute drive paths). */
const ENGINE_RUNTIME_RELATIVE = [
  ["engine", "pdf2zh", "runtime", "python.exe"],
  ["pdf2zh", "runtime", "python.exe"],
] as const;

/** e.g. `pdf2zh-v2.10.2-BabelDOC-v0.7.1-with-assets-win64` in dev layouts. */
const ENGINE_DIR_PATTERN = /^pdf2zh/i;

function isExistingFile(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Engine-runtime candidates under one search root. Nothing is hardcoded to a
 * drive letter: the roots are derived from the app layout (see resolvePythonResolution),
 * and `pdf2zh-<version>/pdf2zh/runtime/python.exe` directories are discovered by scan.
 */
function engineRuntimeCandidates(root: string): string[] {
  const candidates: string[] = [];
  for (const relative of ENGINE_RUNTIME_RELATIVE) {
    candidates.push(path.join(root, ...relative));
  }
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ENGINE_DIR_PATTERN.test(entry.name)) continue;
      candidates.push(path.join(root, entry.name, "pdf2zh", "runtime", "python.exe"));
    }
  } catch {
    // Unreadable root: just keep the fixed relative candidates.
  }
  return candidates;
}

/**
 * Resolve the Python interpreter without hardcoding any absolute user path:
 *
 *   1. explicit `options.override`
 *   2. `PAPER_READER_PYTHON`
 *   3. `PAPER_READER_ENGINE_PYTHON`
 *   4. engine runtime discovered from the app layout:
 *        <app>/engine/pdf2zh/runtime/python.exe (packaged layout)
 *        <app>/pdf2zh-<engine-version>/pdf2zh/runtime/python.exe (dev/dropped-in)
 *      searching the app directory and a few ancestors
 *   5. `python` from PATH
 *
 * When the chosen interpreter fails later, PythonHost reports every candidate
 * it tried so the failure is actionable instead of a bare ENOENT.
 */
export function resolvePythonResolution(
  options: { override?: string; appHostPath?: string; env?: NodeJS.ProcessEnv } = {},
): PythonResolution {
  const env = options.env ?? process.env;

  const explicit = options.override?.trim();
  if (explicit) {
    return { path: explicit, source: "explicit", candidates: [explicit], existing: isExistingFile(explicit) ? explicit : null };
  }
  const fromEnv = env.PAPER_READER_PYTHON?.trim();
  if (fromEnv) {
    return {
      path: fromEnv,
      source: "PAPER_READER_PYTHON",
      candidates: [fromEnv],
      existing: isExistingFile(fromEnv) ? fromEnv : null,
    };
  }
  const fromEngineEnv = env.PAPER_READER_ENGINE_PYTHON?.trim();
  if (fromEngineEnv) {
    return {
      path: fromEngineEnv,
      source: "PAPER_READER_ENGINE_PYTHON",
      candidates: [fromEngineEnv],
      existing: isExistingFile(fromEngineEnv) ? fromEngineEnv : null,
    };
  }

  // Search roots: the app directory plus a few ancestors (dev checkout,
  // dropped-in engine, packaged resources parent) — never a hardcoded drive.
  // appHostPath is `<appRoot>/build/python/app_host.py`.
  const appHostPath = path.resolve(options.appHostPath ?? defaultAppHostPath());
  const pythonDir = path.dirname(appHostPath);
  const buildDir = path.dirname(pythonDir);
  const appRoot = path.dirname(buildDir);
  const roots: string[] = [];
  const pushRoot = (candidate: string | undefined) => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    if (!roots.includes(resolved) && isExistingDirectory(resolved)) roots.push(resolved);
  };
  pushRoot(buildDir);
  let root = appRoot;
  for (let depth = 0; depth < 4 && root && root !== path.dirname(root); depth += 1) {
    pushRoot(root);
    root = path.dirname(root);
  }
  if (typeof process.resourcesPath === "string" && process.resourcesPath) {
    pushRoot(process.resourcesPath);
    pushRoot(path.dirname(process.resourcesPath));
  }

  const candidates: string[] = [];
  for (const searchRoot of roots) {
    for (const candidate of engineRuntimeCandidates(searchRoot)) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  const existing = candidates.find(isExistingFile) ?? null;
  if (existing) {
    return { path: existing, source: "engine-runtime", candidates, existing };
  }
  return { path: "python", source: "PATH", candidates: [...candidates, "python"], existing: null };
}

/** Convenience wrapper returning only the interpreter path. */
export function resolvePythonPath(override?: string): string {
  return resolvePythonResolution({ override }).path;
}

/** Default location of the host entry compiled/copied into `build/python/`. */
export function defaultAppHostPath(buildDir: string = __dirname): string {
  return path.join(buildDir, "python", "app_host.py");
}

export class PythonHost {
  private readonly dataDir: string;
  private readonly pythonPath: string;
  private readonly pythonSource: PythonPathSource;
  private readonly pythonCandidates: readonly string[];
  private readonly appHostPath: string;
  private readonly legacyDir?: string;
  private readonly extraArgs: string[];
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultTimeoutMs: number;
  private readonly logPrefix: string;
  private readonly args: string[];

  private child: ChildProcessWithoutNullStreams | null = null;
  private running = false;
  private spawned = false;
  private startPromise: Promise<void> | null = null;
  private sequence = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private readonly exitWaiters: Array<() => void> = [];

  private stdoutBuffer = "";
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private stderrTail = "";
  private stderrForwardedBytes = 0;
  private stderrSuppressed = false;
  private lastError: string | null = null;
  private startedAt: string | null = null;
  private exitedAt: string | null = null;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private stopRequested = false;

  constructor(options: PythonHostOptions) {
    const resolvedDataDir = path.resolve(options.dataDir);
    this.dataDir = resolvedDataDir;
    this.appHostPath = path.resolve(options.appHostPath ?? defaultAppHostPath());

    const env: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) };
    // A parent shell may export ELECTRON_RUN_AS_NODE; it must not leak into the
    // child environment even though the child is Python.
    delete env.ELECTRON_RUN_AS_NODE;
    // Line-buffered, UTF-8 stdout is required for correct JSONL framing.
    env.PYTHONUNBUFFERED = "1";
    env.PYTHONIOENCODING = "utf-8";
    env.PYTHONUTF8 = "1";
    this.env = env;

    const resolution = resolvePythonResolution({
      override: options.pythonPath,
      appHostPath: this.appHostPath,
      env,
    });
    this.pythonPath = resolution.path;
    this.pythonSource = resolution.source;
    this.pythonCandidates = resolution.candidates;

    this.legacyDir = options.legacyDir ? path.resolve(options.legacyDir) : undefined;
    this.extraArgs = options.extraArgs ?? [];
    this.cwd = options.cwd ?? path.dirname(path.dirname(this.appHostPath));
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.logPrefix = options.logPrefix ?? DEFAULT_LOG_PREFIX;

    this.args = [this.appHostPath, "--data-dir", this.dataDir];
    if (this.legacyDir) this.args.push("--legacy-dir", this.legacyDir);
    this.args.push(...this.extraArgs);
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get dataDirectory(): string {
    return this.dataDir;
  }

  get pythonExecutable(): string {
    return this.pythonPath;
  }

  /** Why this interpreter was chosen (`PAPER_READER_PYTHON`, engine layout, ...). */
  get pythonPathSource(): PythonPathSource {
    return this.pythonSource;
  }

  /** Ordered interpreter candidates considered during resolution. */
  get pythonPathCandidates(): readonly string[] {
    return this.pythonCandidates;
  }

  get spawnArgs(): readonly string[] {
    return this.args;
  }

  /**
   * Spawn the host. Resolves once the OS reported a successful spawn; the
   * protocol handshake (`host.hello`) is a normal request made by the caller.
   * Rejects with `HOST_START_FAILED` (missing interpreter) without retrying.
   */
  start(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.running) return Promise.resolve();

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: HostError) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.pythonPath, this.args, {
          cwd: this.cwd,
          env: this.env,
          // stdin/stdout are the protocol; stderr is diagnostics only.
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = `spawn 抛错: ${message}`;
        finish(this.startFailure(message));
        return;
      }

      this.child = child;
      this.stopRequested = false;
      this.startedAt = new Date().toISOString();

      child.once("spawn", () => {
        this.spawned = true;
        this.running = true;
        this.log(
          `已启动 pid=${child.pid} python=${this.pythonPath}（来源 ${this.pythonSource}）dataDir=${this.dataDir}`,
        );
        finish();
      });

      child.once("error", (error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = `子进程错误: ${message}`;
        this.logError(this.startFailure(message).message);
        // A spawn error means no process exists; report it as a start failure.
        if (!this.spawned) {
          this.running = false;
          finish(this.startFailure(message));
        }
        this.rejectAllPending("HOST_START_FAILED", this.startFailure(message).message);
      });

      child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
      child.stderr.on("data", (chunk: Buffer) => this.onStderr(chunk));
      // Swallow EPIPE when the child dies between a write and the exit event.
      child.stdin.on("error", (error) => {
        if ((error as NodeJS.ErrnoException).code !== "EPIPE") {
          this.lastError = `stdin 错误: ${error.message}`;
        }
      });

      child.on("close", (code, signal) => this.onExit(code, signal));
    });

    return this.startPromise;
  }

  /**
   * Send one request and await its result. Rejects with `HostError` carrying a
   * protocol code, `TIMEOUT`, `HOST_EXITED`, or `HOST_NOT_READY`.
   */
  request<M extends MethodName>(
    method: M,
    params: MethodParams[M],
    options: { timeoutMs?: number } = {},
  ): Promise<MethodResults[M]> {
    if (!this.child || !this.running) {
      return Promise.reject(
        new HostError("HOST_EXITED", `${DEFAULT_ERROR_MESSAGES.HOST_EXITED}（${method}）`),
      );
    }
    if (typeof method !== "string" || method.length === 0 || method.length > 128) {
      return Promise.reject(new HostError("BAD_REQUEST", "method 非法"));
    }
    const id = `req-${++this.sequence}`;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<MethodResults[M]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(
          new HostError("TIMEOUT", `${DEFAULT_ERROR_MESSAGES.TIMEOUT}（${method}，${timeoutMs}ms）`, {
            method,
            timeoutMs,
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        method,
        startedAt: Date.now(),
        timer,
        resolve: resolve as (result: unknown) => void,
        reject,
      });

      try {
        this.writeFrame({ v: PROTOCOL_VERSION, id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof HostError ? error : new HostError("INTERNAL", "写入 host 失败"));
      }
    });
  }

  /** Subscribe to host events (`*` receives every event). Returns unsubscribe. */
  on(event: string, handler: EventHandler): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => {
      const current = this.handlers.get(event);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.handlers.delete(event);
    };
  }

  /** Diagnostics snapshot, safe to include in reports (stderr already redacted). */
  diagnostics(): PythonHostDiagnostics {
    return {
      pythonPath: this.pythonPath,
      pythonSource: this.pythonSource,
      pythonCandidates: [...this.pythonCandidates],
      args: [...this.args],
      pid: this.child?.pid ?? null,
      running: this.running,
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
      startedAt: this.startedAt,
      exitedAt: this.exitedAt,
      pendingRequests: [...this.pending.keys()],
      stderrTail: this.stderrTail,
      lastError: this.lastError,
    };
  }

  /**
   * Graceful shutdown: `host.shutdown` first, then kill after a 2 s budget.
   * Idempotent; after this call the instance is unusable (no auto reconnect).
   */
  async stop(): Promise<void> {
    this.stopRequested = true;
    const child = this.child;
    if (!child) return;

    if (!this.running) {
      this.child = null;
      return;
    }

    const exited = new Promise<void>((resolve) => {
      this.exitWaiters.push(resolve);
    });

    try {
      await this.request(METHODS.hostShutdown, {} as MethodParams[typeof METHODS.hostShutdown], {
        timeoutMs: HOST_SHUTDOWN_TIMEOUT_MS,
      });
    } catch {
      // Timeout/exit: fall through to the kill path below.
    }

    const graceful = await Promise.race([exited.then(() => true), delay(HOST_SHUTDOWN_TIMEOUT_MS).then(() => false)]);
    if (!graceful) {
      this.log("优雅退出超时，发送 SIGTERM");
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      const killed = await Promise.race([exited.then(() => true), delay(2_000).then(() => false)]);
      if (!killed) {
        this.log("SIGTERM 后仍未退出，发送 SIGKILL");
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        await Promise.race([exited.then(() => true), delay(2_000).then(() => false)]);
      }
    }

    this.child = null;
    this.running = false;
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private writeFrame(frame: unknown): void {
    const stdin = this.child?.stdin;
    if (!stdin || !stdin.writable) {
      throw new HostError("HOST_EXITED", DEFAULT_ERROR_MESSAGES.HOST_EXITED);
    }
    const line = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      throw new HostError("BAD_REQUEST", "请求帧超过 1 MiB 上限");
    }
    stdin.write(line);
  }

  private onStdout(chunk: Buffer): void {
    // A StringDecoder keeps multi-byte UTF-8 characters intact when a chunk
    // splits them; the host emits Chinese titles/paths on stdout.
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);

    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      this.handleLine(rawLine.replace(/\r$/, ""));
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }

    // No newline within the 1 MiB budget means the peer is misbehaving; drop
    // the partial buffer so memory stays bounded.
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_LINE_BYTES) {
      const preview = truncateForLog(redactSecrets(this.stdoutBuffer), 120);
      this.logError(`BAD_FRAME 读取方超长行（>${MAX_LINE_BYTES} 字节），已丢弃：${preview}`);
      this.stdoutBuffer = "";
    }
  }

  private handleLine(line: string): void {
    if (line.trim() === "") return;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      this.logError(`BAD_FRAME 超长行（${Buffer.byteLength(line, "utf8")} 字节），已丢弃`);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.logError(`BAD_FRAME 非法 JSON，已丢弃：${truncateForLog(redactSecrets(line), 200)}`);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.logError(`BAD_FRAME 非对象帧，已丢弃：${truncateForLog(redactSecrets(line), 200)}`);
      return;
    }

    const frame = parsed as Record<string, unknown>;
    if (frame.v !== PROTOCOL_VERSION) {
      const id = typeof frame.id === "string" ? frame.id : null;
      const pending = id ? this.pending.get(id) : undefined;
      const message = `UNSUPPORTED_VERSION（v=${String(frame.v)}，期望 ${PROTOCOL_VERSION}）`;
      if (pending) {
        this.settlePending(id as string, new HostError("UNSUPPORTED_VERSION", message));
      } else {
        this.logError(message);
      }
      return;
    }

    if (typeof frame.event === "string") {
      this.dispatchEvent(frame);
      return;
    }

    if (typeof frame.id !== "string" || frame.id.length === 0) {
      this.logError(`BAD_FRAME 响应缺少 id：${truncateForLog(redactSecrets(line), 200)}`);
      return;
    }
    const pending = this.pending.get(frame.id);
    if (!pending) {
      this.logError(`收到未知 id 的响应（${frame.id}），已忽略`);
      return;
    }

    if (frame.ok === true) {
      this.settlePending(frame.id, null, frame.result);
      return;
    }
    if (frame.ok === false) {
      const rawError = frame.error;
      const errorRecord =
        typeof rawError === "object" && rawError !== null ? (rawError as Record<string, unknown>) : {};
      const code = isProtocolErrorCode(errorRecord.code) ? errorRecord.code : "INTERNAL";
      const rawMessage = typeof errorRecord.message === "string" ? errorRecord.message : DEFAULT_ERROR_MESSAGES[code];
      const message = truncateForLog(redactSecrets(rawMessage), 500);
      this.settlePending(frame.id, new HostError(code, message, { method: pending.method }));
      return;
    }

    this.settlePending(
      frame.id,
      new HostError("INTERNAL", "响应缺少 ok 字段", { method: pending.method }),
    );
  }

  private settlePending(id: string, error: HostError | null, result?: unknown): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  private dispatchEvent(frame: Record<string, unknown>): void {
    const hostEvent: HostEvent = {
      event: frame.event as string,
      jobId: typeof frame.jobId === "string" ? frame.jobId : undefined,
      documentId: typeof frame.documentId === "string" ? frame.documentId : undefined,
      data: frame.data,
    };
    for (const key of [hostEvent.event, "*"]) {
      const handlers = this.handlers.get(key);
      if (!handlers) continue;
      for (const handler of [...handlers]) {
        try {
          handler(hostEvent);
        } catch (error) {
          this.logError(`事件处理器抛错（${key}）：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  private onStderr(chunk: Buffer): void {
    const text = this.stderrDecoder.write(chunk);
    if (!text) return;
    this.appendStderrTail(text);
    if (this.stderrForwardedBytes < STDERR_LOG_BYTES) {
      const redacted = redactSecrets(text).trimEnd();
      if (redacted) {
        const remaining = STDERR_LOG_BYTES - this.stderrForwardedBytes;
        const clipped = redacted.length > remaining ? `${redacted.slice(0, remaining)}…` : redacted;
        console.error(`${this.logPrefix} ${clipped}`);
        this.stderrForwardedBytes += Buffer.byteLength(redacted, "utf8");
      }
    } else if (!this.stderrSuppressed) {
      this.stderrSuppressed = true;
      this.logError(`host stderr 已超过 ${STDERR_LOG_BYTES} 字节，后续输出仅保留末尾 ${STDERR_TAIL_BYTES} 字节供诊断`);
    }
  }

  private appendStderrTail(text: string): void {
    this.stderrTail = redactSecrets(`${this.stderrTail}${text}`);
    while (Buffer.byteLength(this.stderrTail, "utf8") > STDERR_TAIL_BYTES) {
      this.stderrTail = this.stderrTail.slice(1);
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.running = false;
    this.exitCode = code;
    this.exitSignal = signal;
    this.exitedAt = new Date().toISOString();
    this.stdoutBuffer = "";

    const tail = this.stderrTail ? `；stderr 末尾：${truncateForLog(this.stderrTail, 600)}` : "";
    const message = `${DEFAULT_ERROR_MESSAGES.HOST_EXITED}（code=${code ?? "null"}，signal=${signal ?? "null"}）${tail}`;
    // Keep the reason for the post-mortem: diagnostics() needs a human-readable
    // cause, not just the exit code.
    if (this.stopRequested && code === 0 && signal === null) {
      this.log("本机服务已随应用正常关闭。");
    } else {
      this.lastError = message;
      this.logError(message);
    }
    this.rejectAllPending("HOST_EXITED", message);

    const waiters = this.exitWaiters.splice(0, this.exitWaiters.length);
    for (const resolve of waiters) resolve();
  }

  private rejectAllPending(code: HostErrorCode, message: string): void {
    if (this.pending.size === 0) return;
    const details = { stderrTail: this.stderrTail, exitCode: this.exitCode, exitSignal: this.exitSignal };
    for (const [id, pending] of [...this.pending.entries()]) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new HostError(code, message, { method: pending.method, ...details }));
    }
  }

  private log(message: string): void {
    console.log(`${this.logPrefix} ${message}`);
  }

  /**
   * Actionable start failure: names the interpreter, where it came from, and
   * every candidate that was tried (no silent ENOENT, no retry loop).
   */
  private startFailure(reason: string): HostError {
    const attempted = this.pythonCandidates.length > 0 ? this.pythonCandidates.join("；") : this.pythonPath;
    return new HostError(
      "HOST_START_FAILED",
      `无法启动 Python host（${this.pythonPath}，来源 ${this.pythonSource}）：${reason}；已尝试的候选解释器：${attempted}`,
      {
        pythonPath: this.pythonPath,
        pythonSource: this.pythonSource,
        pythonCandidates: [...this.pythonCandidates],
        reason,
      },
    );
  }

  private logError(message: string): void {
    console.error(`${this.logPrefix} ${message}`);
  }
}
