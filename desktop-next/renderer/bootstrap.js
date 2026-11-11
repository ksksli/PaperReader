// Loader order matters for pdf.js v6: the core API must be on globalThis before
// the viewer components module is evaluated. Kept as a separate file (not an
// inline script) so the strict CSP `script-src 'self'` still applies.
import * as pdfjsLib from "./pdfjs/build/pdf.mjs";
globalThis.pdfjsLib = pdfjsLib;
const viewer = await import("./pdfjs/web/pdf_viewer.mjs");
globalThis.pdfjsViewer = viewer;
await import("./app.js");
