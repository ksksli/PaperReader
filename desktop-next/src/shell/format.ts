/** Small formatting helpers shared by shell components. */
import type { DocView } from "./types";

export type DocStatus = "lost" | "translated" | "original";

export function docStatus(doc: DocView): DocStatus {
  if (!doc.exists) return "lost";
  if (doc.translationExists) return "translated";
  return "original";
}

export function statusLabel(status: DocStatus): string {
  switch (status) {
    case "lost":
      return "丢失";
    case "translated":
      return "已译";
    default:
      return "原文";
  }
}

/** `YYYY-MM-DD HH:MM` → `YYYY-MM-DD`; empty/odd values are shown verbatim. */
export function formatOpened(opened: string | undefined): string {
  if (!opened) return "";
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T].*)?$/.exec(opened.trim());
  return match ? match[1] : opened;
}

export function formatBytes(size: number | undefined): string {
  if (!size || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** 0..1 → `42%`; returns null when the backend gave no computable value. */
export function formatProgress(progress: number | undefined): string | null {
  if (typeof progress !== "number" || !Number.isFinite(progress)) return null;
  const percent = Math.max(0, Math.min(100, progress * 100));
  return `${Math.round(percent)}%`;
}


export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join(" ");
}

/** Sidebar width clamp shared by the resize handle and persistence. */
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 300;
export const SIDEBAR_DEFAULT = 240;
export const SIDEBAR_COLLAPSED = 48;

export function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT;
  return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(value)));
}
