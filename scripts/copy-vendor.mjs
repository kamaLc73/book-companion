// Copies the pdf.js files the app needs from node_modules into resources/vendor.
import { cpSync, mkdirSync, existsSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "node_modules", "pdfjs-dist");
const dest = join(root, "resources", "vendor", "pdfjs");

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

const files = [
  ["build/pdf.worker.min.mjs", "pdf.worker.mjs"],
  ["web/pdf_viewer.mjs", "pdf_viewer.mjs"],
  ["web/pdf_viewer.css", "pdf_viewer.css"],
];
for (const [from, to] of files) cpSync(join(src, from), join(dest, to));

for (const dir of ["web/images", "cmaps", "standard_fonts", "wasm", "iccs"]) {
  const from = join(src, dir);
  if (existsSync(from)) cpSync(from, join(dest, dir.replace("web/", "")), { recursive: true });
}

// Page themes: pdf.js recolors the whole page canvas, pictures included. This patch
// remembers where pictures were drawn and puts their original pixels back after
// the theme filter, so only text and line art change color.
const patches = [
  [
    "    this.baseTransform = getCurrentTransform(this.ctx);\n  }\n  executeOperatorList(",
    "    this.baseTransform = getCurrentTransform(this.ctx);\n" +
      "    this.bcDrawCtx = this.ctx;\n    this.bcPageCtx = this.compositeCtx || this.ctx;\n    this.bcImageRects = [];\n" +
      "  }\n  executeOperatorList(",
  ],
  [
    "    drawImageAtIntegerCoords(ctx, scaled.img, 0, 0, scaled.paintWidth, scaled.paintHeight, 0, -height, width, height);",
    "    this.bcRecordImage(ctx, 0, -height, width, height);\n" +
      "    drawImageAtIntegerCoords(ctx, scaled.img, 0, 0, scaled.paintWidth, scaled.paintHeight, 0, -height, width, height);",
  ],
  [
    "      drawImageAtIntegerCoords(ctx, imgToPaint, entry.x, entry.y, entry.w, entry.h, 0, -1, 1, 1);",
    "      this.bcRecordImage(ctx, 0, -1, 1, 1);\n" +
      "      drawImageAtIntegerCoords(ctx, imgToPaint, entry.x, entry.y, entry.w, entry.h, 0, -1, 1, 1);",
  ],
  [
    "  #drawFilter() {\n    if (this.pageColors) {\n      const hcmFilterId = this.filterFactory.addHCMFilter(this.pageColors.foreground, this.pageColors.background);\n      if (hcmFilterId !== \"none\") {\n        const savedFilter = this.ctx.filter;\n        this.ctx.filter = hcmFilterId;\n        this.ctx.drawImage(this.ctx.canvas, 0, 0);\n        this.ctx.filter = savedFilter;\n      }\n    }\n  }",
    `  bcRecordImage(ctx, x, y, w, h) {
    if (!this.pageColors || ctx !== this.bcDrawCtx || !this.bcImageRects) return;
    const m = ctx.getTransform();
    const xs = [], ys = [];
    for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
      xs.push(m.a * px + m.c * py + m.e);
      ys.push(m.b * px + m.d * py + m.f);
    }
    const x0 = Math.max(0, Math.floor(Math.min(...xs)));
    const y0 = Math.max(0, Math.floor(Math.min(...ys)));
    const x1 = Math.min(ctx.canvas.width, Math.ceil(Math.max(...xs)));
    const y1 = Math.min(ctx.canvas.height, Math.ceil(Math.max(...ys)));
    if (x1 - x0 < 2 || y1 - y0 < 2) return;
    this.bcImageRects.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  #drawFilter() {
    if (this.pageColors) {
      const hcmFilterId = this.filterFactory.addHCMFilter(this.pageColors.foreground, this.pageColors.background);
      if (hcmFilterId !== "none") {
        const ctx = this.ctx;
        const keep = ctx === this.bcPageCtx && this.bcImageRects?.length
          ? this.bcImageRects.map(r => [r, ctx.getImageData(r.x, r.y, r.w, r.h)])
          : null;
        const savedFilter = ctx.filter;
        ctx.filter = hcmFilterId;
        ctx.drawImage(ctx.canvas, 0, 0);
        ctx.filter = savedFilter;
        if (keep) for (const [r, data] of keep) ctx.putImageData(data, r.x, r.y);
        if (ctx === this.bcPageCtx) this.bcImageRects = [];
      }
    }
  }`,
  ],
];
let pdf = readFileSync(join(src, "build", "pdf.mjs"), "utf8");
for (const [from, to] of patches) {
  if (pdf.split(from).length !== 2) throw new Error("pdf.js patch no longer applies:\n" + from.slice(0, 120));
  pdf = pdf.replace(from, () => to);
}
pdf = pdf.replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n");
writeFileSync(join(dest, "pdf.mjs"), pdf);

console.log("pdf.js copied to", dest);
