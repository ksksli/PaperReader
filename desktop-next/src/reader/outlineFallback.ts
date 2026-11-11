/**
 * Conservative, bookmark-less outline fallback.
 *
 * Requirements (stage 3+4):
 *  - real PDF bookmarks win; only used when `getOutline()` returns nothing;
 *  - no AI, no remote call;
 *  - never treat reference-list entries as chapters;
 *  - extract/cache on demand and stay cheap on large documents.
 *
 * The heuristic only accepts lines that look like section headings: numbered
 * headings such as `1. Introduction` / `2.3 Method`, or a short line using a
 * noticeably larger font than the document body, and it stops at a
 * references/bibliography heading.
 */

export type FallbackHeading = { title: string; page: number; depth: number };

type TextLine = { text: string; size: number; page: number; x: number; y: number };

const MAX_SCAN_PAGES = 60;
const MAX_HEADINGS = 160;
const MAX_TITLE_CHARS = 120;

const SECTION_WORDS = new Set(
  [
    "abstract",
    "introduction",
    "background",
    "related work",
    "method",
    "methods",
    "methodology",
    "approach",
    "experiments",
    "experimental results",
    "results",
    "evaluation",
    "discussion",
    "conclusion",
    "conclusions",
    "future work",
    "acknowledgements",
    "acknowledgments",
    "appendix",
    "摘要",
    "引言",
    "绪论",
    "相关工作",
    "方法",
    "实验",
    "结果",
    "讨论",
    "结论",
    "致谢",
    "附录",
  ].map((word) => word.toLowerCase()),
);

const REFERENCES_HEADINGS = new Set(
  ["references", "bibliography", "works cited", "参考文献", "引用文献"].map((word) => word.toLowerCase()),
);

const NUMBERED_HEADING = /^(\d{1,2}(?:\.\d{1,2}){0,3})[.)]?\s+\S/;
const ROMAN_HEADING = /^(?:I{1,3}|IV|V|VI{1,3}|IX|X)\.\s+\S/;
const AUTHOR_YEAR_NOISE = /(et al\.|arxiv|doi:|https?:\/\/|vol\.\s*\d|no\.\s*\d|pp\.\s*\d)/i;
const REFERENCE_ENTRY_NOISE = /^\[?\d{1,3}\]?\s+[A-Z][a-z]+,\s/;

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function lineFromTextItems(items: any[], pageIndex: number): TextLine[] {
  const buckets = new Map<number, { parts: { x: number; text: string; size: number }[]; size: number }>();
  for (const item of items) {
    const text = typeof item?.str === "string" ? item.str : "";
    if (!text || !text.trim()) continue;
    const transform = Array.isArray(item.transform) ? item.transform : null;
    if (!transform) continue;
    const x = Number(transform[4]);
    const y = Number(transform[5]);
    const size = Number(item.height) || Math.abs(Number(transform[3])) || 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const key = Math.round(y / 2) * 2;
    const bucket = buckets.get(key) ?? { parts: [], size: 0 };
    bucket.parts.push({ x, text, size });
    bucket.size = Math.max(bucket.size, size);
    buckets.set(key, bucket);
  }
  const lines: TextLine[] = [];
  for (const [y, bucket] of buckets) {
    bucket.parts.sort((a, b) => a.x - b.x);
    let text = "";
    let lastEnd: number | null = null;
    for (const part of bucket.parts) {
      if (lastEnd !== null && part.x - lastEnd > part.size * 0.6) text += " ";
      text += part.text;
      lastEnd = part.x + (typeof part.text === "string" ? part.text.length : 0) * part.size * 0.5;
    }
    const normalised = normalise(text);
    if (normalised) lines.push({ text: normalised, size: bucket.size, page: pageIndex, x: 0, y });
  }
  return lines;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Depth from a numbered heading such as 2.3.1 → 2. */
function depthOf(title: string): number {
  const match = NUMBERED_HEADING.exec(title);
  if (match) return Math.max(0, match[1].split(".").length - 1);
  if (ROMAN_HEADING.test(title)) return 0;
  return 0;
}

/**
 * Scan the first `MAX_SCAN_PAGES` pages and return a conservative heading list.
 * Returns `[]` when the document does not clearly expose headings.
 */
export async function buildHeuristicOutline(
  pdfDocument: any,
  isAlive: () => boolean,
): Promise<FallbackHeading[]> {
  if (!pdfDocument || typeof pdfDocument.getPage !== "function") return [];
  const pageCount = Math.min(Number(pdfDocument.numPages) || 0, MAX_SCAN_PAGES);
  if (pageCount <= 0) return [];

  const pageLines: TextLine[][] = [];
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    if (!isAlive()) return [];
    try {
      const page = await pdfDocument.getPage(pageIndex + 1);
      const content = await page.getTextContent();
      pageLines.push(lineFromTextItems(content?.items ?? [], pageIndex));
    } catch {
      pageLines.push([]);
    }
  }
  if (!isAlive()) return [];

  const allLines = pageLines.flat();
  if (!allLines.length) return [];
  const bodySize = median(allLines.map((line) => line.size).filter((size) => size > 0));
  if (!bodySize) return [];

  const headings: FallbackHeading[] = [];
  const seen = new Set<string>();
  let inReferences = false;

  for (let pageIndex = 0; pageIndex < pageLines.length; pageIndex += 1) {
    for (const line of pageLines[pageIndex]) {
      if (headings.length >= MAX_HEADINGS) break;
      const title = line.text.trim();
      if (title.length < 3 || title.length > MAX_TITLE_CHARS) continue;
      const lower = title.toLowerCase();
      const isReferences = REFERENCES_HEADINGS.has(lower);
      if (isReferences) {
        inReferences = true;
        break;
      }
      if (inReferences) continue;
      if (REFERENCES_HEADINGS.has(lower.replace(/^\d+(\.\d+)*[.)]?\s+/, ""))) {
        inReferences = true;
        break;
      }
      if (REFERENCE_ENTRY_NOISE.test(title) || AUTHOR_YEAR_NOISE.test(title)) continue;
      // Table / figure / equation rows and sentences are not headings.
      if (/[;=]$/.test(title) || /\s{2,}/.test(title)) continue;
      if ((title.match(/[a-z]{4,}/gi) ?? []).length > 14) continue;
      if (/^(figure|table|fig\.|tab\.)\s*\d+/i.test(title)) continue;

      const numbered = NUMBERED_HEADING.test(title) || ROMAN_HEADING.test(title);
      const sectionWord = SECTION_WORDS.has(lower.replace(/^\d+(\.\d+)*[.)]?\s+/, "").replace(/[:：]$/, ""));
      const larger = line.size >= bodySize * 1.15;
      if (!numbered && !sectionWord && !larger) continue;
      if (!numbered && !sectionWord && !larger) continue;
      if (numbered && line.size < bodySize * 0.92) continue;

      const key = lower.replace(/^\d+(\.\d+)*[.)]?\s+/, "");
      if (seen.has(key)) continue;
      seen.add(key);
      headings.push({ title, page: pageIndex, depth: depthOf(title) });
    }
    if (headings.length >= MAX_HEADINGS) break;
    if (inReferences) break;
  }

  // A single accidental big line is noise, not a table of contents.
  return headings.length >= 2 ? headings : [];
}
