// Copies the pdf.js files the app needs from node_modules into resources/vendor.
import { cpSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "node_modules", "pdfjs-dist");
const dest = join(root, "resources", "vendor", "pdfjs");

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

const files = [
  ["build/pdf.min.mjs", "pdf.mjs"],
  ["build/pdf.worker.min.mjs", "pdf.worker.mjs"],
  ["web/pdf_viewer.mjs", "pdf_viewer.mjs"],
  ["web/pdf_viewer.css", "pdf_viewer.css"],
];
for (const [from, to] of files) cpSync(join(src, from), join(dest, to));

for (const dir of ["web/images", "cmaps", "standard_fonts", "wasm", "iccs"]) {
  const from = join(src, dir);
  if (existsSync(from)) cpSync(from, join(dest, dir.replace("web/", "")), { recursive: true });
}
console.log("pdf.js copied to", dest);
