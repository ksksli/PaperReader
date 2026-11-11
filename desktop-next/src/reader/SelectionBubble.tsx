import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@heroui/react";
import "./bubble.css";
import type { BusinessCallResult } from "../shell/types";

type Props = {
  selection: {
    text: string;
    rect: { x: number; y: number; width: number; height: number };
    side: "left" | "right";
  };
  onClose: () => void;
};

type ResultState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; text: string; fromCache?: boolean }
  | { kind: "error"; code?: string; message: string };

type Placement = "above" | "below" | "left" | "right";
type Rect = { left: number; top: number; right: number; bottom: number };

/** Gap between the selection and the pill, and the minimum viewport margin. */
const GAP = 8;
const MARGIN = 8;
const MAX_WIDTH = 220;
const MAX_TEXT_CHARS = 20_000;
const CACHE_LIMIT = 64;
/** Fallback measurement before the pill is mounted. */
const ESTIMATED_WIDTH = 96;
const ESTIMATED_HEIGHT = 32;

const translationCache = new Map<string, string>();

/** Lucide-style "languages" glyph (inline, no new dependency). */
function LanguagesIcon() {
  return (
    <svg
      className="rdr-bubble__icon"
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="m5 8 6 6" />
      <path d="m4 14 6-6 2-3" />
      <path d="M2 5h12" />
      <path d="M7 2h1" />
      <path d="m22 22-5-10-5 10" />
      <path d="M14 18h6" />
    </svg>
  );
}

function cacheKey(text: string, configKey: string): string {
  // Mode remains in the key so a future second mode does not share entries.
  return `translate\u0000${configKey}\u0000${text}`;
}

function cacheGet(text: string, configKey: string): string | undefined {
  const key = cacheKey(text, configKey);
  const value = translationCache.get(key);
  if (value === undefined) return undefined;
  translationCache.delete(key);
  translationCache.set(key, value);
  return value;
}

function cacheSet(text: string, configKey: string, value: string): void {
  const key = cacheKey(text, configKey);
  if (translationCache.has(key)) translationCache.delete(key);
  translationCache.set(key, value);
  while (translationCache.size > CACHE_LIMIT) {
    const oldest = translationCache.keys().next().value;
    if (typeof oldest !== "string") break;
    translationCache.delete(oldest);
  }
}

function errorMessage(code: string | undefined, fallback: string | undefined): string {
  switch (code) {
    case "UNAUTHORIZED":
      return "未授权：请先在设置中开启翻译授权。";
    case "MISSING_KEY":
      return "缺少 API Key：请先在设置中保存 Key。";
    case "NETWORK_DISABLED":
      return "未允许发送网络请求。";
    case "TIMEOUT":
      return "请求超时，请稍后重试。";
    case "INVALID_URL":
      return "服务地址无效，请检查设置中的 Base URL。";
    case "INVALID_RESPONSE":
      return "服务返回格式无法识别。";
    case "NETWORK_ERROR":
      return "网络错误，请检查网络连接。";
    case "INVALID_REQUEST":
      return "请求参数无效。";
    case "INTERNAL":
      return fallback || "服务内部错误。";
    default:
      if (code && /^HTTP_/.test(code)) return `服务返回错误 ${code.slice(5)}。`;
      return fallback || "请求失败，请稍后重试。";
  }
}

async function callBusiness(method: string, params: Record<string, unknown>): Promise<BusinessCallResult> {
  const bridge = typeof window !== "undefined" ? window.paperReader : undefined;
  if (!bridge || !bridge.business || typeof bridge.business.call !== "function") {
    return { ok: false, error: { code: "HOST_NOT_READY", message: "业务层不可用" } };
  }
  try {
    return await bridge.business.call(method, params);
  } catch (error: any) {
    return { ok: false, error: { code: "INTERNAL", message: error?.message ?? String(error) } };
  }
}

/** Settings snapshot reduced to the fields that change selection results. */
async function loadConfigKey(): Promise<string> {
  const reply = await callBusiness("settings.get", {});
  if (!reply.ok) return "unavailable";
  const snapshot = (reply.result ?? {}) as { settings?: Record<string, any>; hasKey?: boolean };
  const settings = snapshot.settings ?? {};
  return [
    settings.service ?? "",
    settings.baseUrl ?? "",
    settings.langIn ?? "",
    settings.langOut ?? "",
    snapshot.hasKey === true ? "1" : "0",
  ].join("|");
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function intersectionArea(a: Rect, b: Rect): number {
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return Math.max(0, overlapX) * Math.max(0, overlapY);
}

/** Selection rect from the live DOM range (matches the visible highlight); props are the fallback. */
function currentSelectionRect(fallback: Props["selection"]["rect"]): Rect {
  const live = typeof window !== "undefined" ? window.getSelection() : null;
  if (live && live.rangeCount > 0) {
    const rangeRect = live.getRangeAt(0).getBoundingClientRect();
    if (rangeRect.width > 0 || rangeRect.height > 0) {
      return { left: rangeRect.left, top: rangeRect.top, right: rangeRect.right, bottom: rangeRect.bottom };
    }
  }
  return { left: fallback.x, top: fallback.y, right: fallback.x + fallback.width, bottom: fallback.y + fallback.height };
}

export function SelectionBubble({ selection, onClose }: Props) {
  const [result, setResult] = useState<ResultState>({ kind: "idle" });
  const [position, setPosition] = useState<{ left: number; top: number; placement: Placement }>(() => ({
    left: clamp(selection.rect.x + selection.rect.width / 2 - ESTIMATED_WIDTH / 2, MARGIN, Math.max(MARGIN, window.innerWidth - ESTIMATED_WIDTH - MARGIN)),
    top: Math.max(MARGIN, selection.rect.y - GAP - ESTIMATED_HEIGHT),
    placement: "above",
  }));
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const requestSeq = useRef(0);
  /**
   * The live DOM selection can be cleared by focus changes when the action is
   * clicked; keep a snapshot so the request always uses the text the user saw.
   */
  const textSnapshot = useRef(selection.text);
  textSnapshot.current = selection.text;

  // A new selection (or closing) invalidates any in-flight request and result.
  useEffect(() => {
    requestSeq.current += 1;
    setResult({ kind: "idle" });
  }, [selection.text, selection.side, selection.rect.x, selection.rect.y]);

  useEffect(() => {
    return () => {
      requestSeq.current += 1;
    };
  }, []);

  /**
   * Keep the latest `onClose` in a ref and register the Escape listener once.
   * `onClose` is an inline arrow in ReaderView, so depending on it would detach
   * and reattach the window listener on every parent render; an Escape arriving
   * in that small gap was lost (hidden-window regression 3.4).
   */
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /**
   * Place the pill next to the selection without covering it:
   * preferred above (8px) → below (8px) → left → right, always clamped into the
   * viewport. Candidates are compared with `getBoundingClientRect()` geometry;
   * if the selection leaves no non-overlapping slot (e.g. it nearly fills the
   * viewport), the candidate with the smallest overlap area wins.
   */
  const reposition = useCallback(() => {
    const element = bubbleRef.current;
    const measured = element ? element.getBoundingClientRect() : null;
    const width = measured && measured.width > 0 ? measured.width : ESTIMATED_WIDTH;
    const height = measured && measured.height > 0 ? measured.height : ESTIMATED_HEIGHT;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const maxLeft = Math.max(MARGIN, viewportWidth - width - MARGIN);
    const maxTop = Math.max(MARGIN, viewportHeight - height - MARGIN);
    const selected = currentSelectionRect(selection.rect);
    const selectionWidth = selected.right - selected.left;
    const selectionHeight = selected.bottom - selected.top;
    const centeredLeft = clamp(selected.left + selectionWidth / 2 - width / 2, MARGIN, maxLeft);
    const centeredTop = clamp(selected.top + selectionHeight / 2 - height / 2, MARGIN, maxTop);

    const candidates: { placement: Placement; left: number; top: number }[] = [
      { placement: "above", left: centeredLeft, top: selected.top - GAP - height },
      { placement: "below", left: centeredLeft, top: selected.bottom + GAP },
      { placement: "left", left: selected.left - GAP - width, top: centeredTop },
      { placement: "right", left: selected.right + GAP, top: centeredTop },
    ];
    const resolved = candidates.map((candidate) => {
      const left = clamp(candidate.left, MARGIN, maxLeft);
      const top = clamp(candidate.top, MARGIN, maxTop);
      return { placement: candidate.placement, left, top, right: left + width, bottom: top + height };
    });
    let next = resolved[0];
    for (const candidate of resolved) {
      if (intersectionArea(candidate, selected) === 0) {
        next = candidate;
        break;
      }
      if (intersectionArea(candidate, selected) < intersectionArea(next, selected)) next = candidate;
    }
    setPosition((previous) =>
      previous.left === next.left && previous.top === next.top && previous.placement === next.placement
        ? previous
        : { left: next.left, top: next.top, placement: next.placement },
    );
  }, [selection.rect]);

  // Reposition before paint whenever content/selection changed, and keep the
  // placement in sync when the pill resizes, the window resizes or scrolls.
  useLayoutEffect(() => {
    reposition();
  }, [reposition, result]);

  useEffect(() => {
    const element = bubbleRef.current;
    if (!element) return;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => reposition()) : null;
    observer?.observe(element);
    const onResize = () => reposition();
    const onScroll = () => reposition();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [reposition]);

  /** Single action: translate the selected text (click-only, never on selection). */
  const requestTranslation = useCallback(async () => {
    const text = textSnapshot.current;
    if (!text.trim()) return;
    if (text.length > MAX_TEXT_CHARS) {
      setResult({ kind: "error", code: "TEXT_TOO_LONG", message: `选区过长（${text.length} 字），最多支持 ${MAX_TEXT_CHARS} 字。` });
      return;
    }
    const seq = ++requestSeq.current;
    const configKey = await loadConfigKey();
    const cached = cacheGet(text, configKey);
    if (cached !== undefined) {
      // A cached answer may arrive after the bubble was closed or the selection
      // changed; only apply it to the request that is still current.
      if (seq !== requestSeq.current) return;
      setResult({ kind: "ready", text: cached, fromCache: true });
      return;
    }
    setResult({ kind: "loading" });
    const reply = await callBusiness("selection.request", { mode: "translate", text, allowNetwork: true });
    if (seq !== requestSeq.current) return; // closed / scrolled / new selection → drop late result
    if (!reply.ok) {
      setResult({ kind: "error", code: reply.error.code, message: errorMessage(reply.error.code, reply.error.message) });
      return;
    }
    const payload = reply.result as { status?: string; result?: string; error?: string; code?: string };
    if (payload?.status === "ready" && typeof payload.result === "string") {
      cacheSet(text, configKey, payload.result);
      setResult({ kind: "ready", text: payload.result });
      return;
    }
    setResult({ kind: "error", code: payload?.code, message: errorMessage(payload?.code, payload?.error) });
  }, []);

  const resultCode = result.kind === "error" ? result.code ?? "REQUEST_FAILED" : undefined;
  const expanded = result.kind !== "idle";

  return (
    <div
      ref={bubbleRef}
      className={`rdr-bubble${expanded ? " is-expanded" : ""}`}
      style={{ left: position.left, top: position.top }}
      role="dialog"
      aria-label="选区翻译"
      data-testid="selection-bubble"
      data-placement={position.placement}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <Button
        type="button"
        className="rdr-bubble__trigger"
        variant="ghost"
        size="sm"
        data-testid="bubble-translate"
        aria-busy={result.kind === "loading"}
        // Keep the text selection alive: preventing mousedown default stops the
        // button from stealing focus / collapsing the DOM selection.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void requestTranslation()}
      >
        <LanguagesIcon />
        <span className="rdr-bubble__label">翻译</span>
      </Button>

      {expanded ? (
        <div
          className={`rdr-bubble__result${result.kind === "error" ? " is-error" : ""}${result.kind === "loading" ? " is-loading" : ""}`}
          data-testid="bubble-result"
          data-code={resultCode ?? undefined}
          aria-live="polite"
        >
          {result.kind === "loading" ? (
            <div className="rdr-bubble__loading" role="status">
              <span className="rdr-bubble__spinner" aria-hidden="true" />
              翻译中…
            </div>
          ) : null}
          {result.kind === "ready" ? (
            <div className="rdr-bubble__result-text">
              {result.text}
              {result.fromCache ? <span className="rdr-bubble__result-code">（缓存）</span> : null}
            </div>
          ) : null}
          {result.kind === "error" ? (
            <>
              <div className="rdr-bubble__result-text">{result.message}</div>
              {resultCode ? <div className="rdr-bubble__result-code">错误码：{resultCode}</div> : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
