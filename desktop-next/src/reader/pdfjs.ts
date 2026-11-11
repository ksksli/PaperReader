/** Accessors for the pdf.js globals installed by index.html (see bootstrap script). */
export const pdfjsLib: any = (globalThis as any).pdfjsLib;
export const pdfjsViewer: any = (globalThis as any).pdfjsViewer;

export const RESOURCE_BASE = new URL("./pdfjs/", (globalThis as any).document.baseURI).href;

export function configureWorker(): void {
  if (!pdfjsLib) throw new Error("pdfjsLib 未加载");
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("build/pdf.worker.mjs", RESOURCE_BASE).href;
}

export function documentSource(token: string) {
  return {
    url: `pdfdoc://doc/${token}`,
    cMapUrl: new URL("cmaps/", RESOURCE_BASE).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("standard_fonts/", RESOURCE_BASE).href,
    wasmUrl: new URL("wasm/", RESOURCE_BASE).href,
    iccUrl: new URL("iccs/", RESOURCE_BASE).href,
    imageResourcesPath: new URL("web/images/", RESOURCE_BASE).href,
    // System fonts are allowed so CJK PDFs without embedded fonts still render;
    // documents with embedded fonts keep using them.
    useSystemFonts: true,
  };
}
