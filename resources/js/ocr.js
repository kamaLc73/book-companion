import { db, settings } from "./db.js";
import { $, findController, h, isDesktop, state, toast, viewer } from "./core.js";
import { toBase64 } from "./backup.js";

// ---------------------------------------------------------------------------
// Scanned books: recognize the text with the OCR built into Windows (desktop app)
// ---------------------------------------------------------------------------
// A scanned page is only a picture: nothing to select, search, translate or read aloud.
// Windows can read the picture itself (offline, nothing to download). The words it finds
// are given to pdf.js as if they were the page's own text, so all the rest just works.
const ocr = { pages: new Map(), running: false, stop: false, setup: null, hideTimer: 0 };
const OCR_MIN_CHARS = 15; // fewer characters than this: the page is treated as a picture
const ocrBar = $("#ocr-bar");

let ocrAscent = 0;
function sansAscent() {
  // Same measure pdf.js uses to place a line of text, so the words line up with the picture.
  if (ocrAscent) return ocrAscent;
  const ctx = document.createElement("canvas").getContext("2d");
  ctx.font = "30px sans-serif";
  const m = ctx.measureText("");
  const a = m.fontBoundingBoxAscent;
  const d = Math.abs(m.fontBoundingBoxDescent);
  return (ocrAscent = a ? a / (a + d) : 0.8);
}

// Recognized words (boxes from 0 to 1 across the page picture) as pdf.js text content.
function ocrTextContent(page, rec) {
  const vp = page.getViewport({ scale: 1 });
  const asc = sansAscent();
  const rtl = /^(ar|fa|he|ur)/.test(rec.lang || "");
  const items = [];
  for (const line of rec.lines) {
    // One height for the whole line: word boxes hug their letters ("was" is shorter than "the").
    const top = Math.min(...line.words.map((w) => w.y));
    const lineH = Math.max(...line.words.map((w) => w.y + w.h)) - top;
    line.words.forEach((w, i) => {
      const last = i === line.words.length - 1;
      const next = line.words[i + 1];
      // Stretch each word up to the next one so the space between them is selectable too.
      const span = last || rtl ? w.w : Math.max(w.w, next.x - w.x);
      const x = w.x * vp.width;
      const h = lineH * vp.height;
      const base = top * vp.height + asc * h;
      const [x0, y0] = vp.convertToPdfPoint(x, base);
      const [x1, y1] = vp.convertToPdfPoint(x + span * vp.width, base);
      const [x2, y2] = vp.convertToPdfPoint(x, base - h);
      const ul = Math.hypot(x1 - x0, y1 - y0) || 1;
      const vl = Math.hypot(x2 - x0, y2 - y0) || 1;
      items.push({
        str: last ? w.t : w.t + " ",
        dir: rtl ? "rtl" : "ltr",
        width: ul,
        height: vl,
        transform: [((x1 - x0) / ul) * vl, ((y1 - y0) / ul) * vl, x2 - x0, y2 - y0, x0, y0],
        fontName: "bc-ocr",
        hasEOL: last,
      });
    });
  }
  return { items, styles: { "bc-ocr": { fontFamily: "sans-serif", ascent: asc, descent: asc - 1, vertical: false } }, lang: rec.lang || null };
}

function patchPage(page, rec) {
  let content = null;
  // getTextContent() goes through this too (search, read aloud, stats).
  page.streamTextContent = () =>
    new ReadableStream({
      start(c) {
        c.enqueue((content ||= ocrTextContent(page, rec)));
        c.close();
      },
    });
}

export async function loadOcr(book, pdf) {
  ocr.pages.clear();
  const rows = await db.byBook("ocr", book.id).catch(() => []);
  for (const r of rows) {
    ocr.pages.set(r.page, r);
    if (r.lines.length && r.page <= pdf.numPages) patchPage(await pdf.getPage(r.page), r);
  }
}

// Redraw a page that is already on screen so its new text layer appears.
function refreshTextLayer(n) {
  const pv = viewer.getPageView(n - 1);
  if (!pv || pv.renderingState === 0) return; // not drawn yet: it will use the new text
  pv.reset({ keepCanvasWrapper: true, keepAnnotationLayer: true, keepAnnotationEditorLayer: true, keepXfaLayer: true });
  viewer.update();
}

async function pageNeedsOcr(pdf, n) {
  if (ocr.pages.has(n)) return false;
  const page = await pdf.getPage(n);
  const tc = await page.getTextContent();
  let chars = 0;
  for (const it of tc.items) if ((chars += (it.str || "").trim().length) >= OCR_MIN_CHARS) return false;
  return true;
}

async function ocrPrepare() {
  return (ocr.setup ||= (async () => {
    const temp = String(await native.call("os.getPath", { name: "temp" })).replace(/[\\/]+$/, "");
    const dir = `${temp}/BookCompanion-ocr`;
    await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
    const script = `${dir}/ocr.ps1`;
    const src = await (await fetch("ocr/ocr.ps1", { cache: "no-store" })).text();
    await native.call("filesystem.writeFile", { path: script, data: src });
    return { dir, script };
  })().catch((e) => {
    ocr.setup = null;
    throw e;
  }));
}

// Runs a command without a window and resolves with its exit code and output.
// A command still running after `ms` is stopped.
export function spawn(command, cwd, ms = 120000, slow = "Windows took too long to read the page.") {
  return new Promise((resolve, reject) => {
    let id = null;
    const timer = setTimeout(() => {
      if (id !== null) native.call("os.updateSpawnedProcess", { id, event: "exit" }).catch(() => {});
      removeEventListener("spawnedProcess", onEvent);
      reject(new Error(slow));
    }, ms);
    const early = [];
    let out = "";
    let err = "";
    const handle = (d) => {
      if (d.action === "stdOut") out += d.data;
      else if (d.action === "stdErr") err += d.data;
      else if (d.action === "exit") {
        clearTimeout(timer);
        removeEventListener("spawnedProcess", onEvent);
        resolve({ code: +d.data, out, err });
      }
    };
    const onEvent = (e) => {
      const d = e.detail || {};
      if (id === null) early.push(d);
      else if (d.id === id) handle(d);
    };
    addEventListener("spawnedProcess", onEvent);
    native
      .call("os.spawnProcess", { command, cwd })
      .then((p) => {
        id = p.id;
        // Nothing to type into it: close its input, or PowerShell waits for it before quitting.
        native.call("os.updateSpawnedProcess", { id, event: "stdInEnd" }).catch(() => {});
        for (const d of early.splice(0)) if (d.id === id) handle(d);
      })
      .catch((e) => {
        clearTimeout(timer);
        removeEventListener("spawnedProcess", onEvent);
        reject(e);
      });
  });
}

async function renderPagePng(page) {
  const base = page.getViewport({ scale: 1 });
  // About 2400 pixels on the long side: big enough for small print, quick to read.
  const scale = Math.min(4, Math.max(1, 2400 / Math.max(base.width, base.height)));
  const vp = page.getViewport({ scale });
  const canvas = h("canvas", { width: Math.round(vp.width), height: Math.round(vp.height) });
  await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
  const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
  canvas.width = canvas.height = 0;
  return toBase64(new Uint8Array(await blob.arrayBuffer()));
}

async function ocrBatch(pdf, book, nums) {
  const { dir, script } = await ocrPrepare();
  const files = [];
  for (const n of nums) {
    const path = `${dir}/page-${n}.png`;
    await native.call("filesystem.writeBinaryFile", { path, data: await renderPagePng(await pdf.getPage(n)) });
    files.push({ n, path: path.replace(/\//g, "\\") });
  }
  const list = `${dir}/pages.txt`;
  const out = `${dir}/result.json`;
  await native.call("filesystem.remove", { path: out }).catch(() => {});
  await native.call("filesystem.writeFile", { path: list, data: files.map((f) => f.path).join("\r\n") });
  const lang = settings.bookLanguage || "auto";
  const q = (p) => `"${p.replace(/\//g, "\\")}"`;
  const res = await spawn(
    `powershell.exe -NoProfile -NonInteractive -InputFormat None -ExecutionPolicy Bypass -WindowStyle Hidden -File ${q(script)} -Lang ${lang} -List ${q(list)} -Out ${q(out)}`,
    dir.replace(/\//g, "\\"),
    60000 + nums.length * 20000,
  );
  let results;
  try {
    results = JSON.parse(await native.call("filesystem.readFile", { path: out }));
  } catch {
    throw new Error((res.err || res.out || `exit code ${res.code}`).trim().split(/\r?\n/)[0]);
  } finally {
    for (const f of files) native.call("filesystem.remove", { path: f.path }).catch(() => {});
  }
  const r5 = (v) => Math.round(v * 1e5) / 1e5;
  for (const r of results) {
    const f = files.find((x) => x.path.toLowerCase() === String(r.file).toLowerCase());
    if (!f) continue;
    const W = r.width || 1;
    const H = r.height || 1;
    const rec = {
      id: `${book.id}#${f.n}`,
      bookId: book.id,
      page: f.n,
      lang: r.lang,
      lines: (r.lines || []).map((l) => ({
        words: (l.words || []).map((w) => ({ t: w.t, x: r5(w.x / W), y: r5(w.y / H), w: r5(w.w / W), h: r5(w.h / H) })),
      })),
      at: Date.now(),
    };
    await db.put("ocr", rec);
    if (state.book?.id !== book.id) continue;
    ocr.pages.set(f.n, rec);
    state.pageTexts.delete(f.n);
    if (rec.lines.length) {
      patchPage(await pdf.getPage(f.n), rec);
      refreshTextLayer(f.n);
    }
  }
}

function showOcrBar(label, { offer = false, running = false } = {}) {
  clearTimeout(ocr.hideTimer);
  $("#ocr-label").textContent = label;
  $("#btn-ocr-page").hidden = !offer;
  $("#btn-ocr-book").hidden = !offer;
  $("#btn-ocr-stop").hidden = !running;
  $("#btn-ocr-close").hidden = running;
  ocrBar.hidden = false;
}
export function hideOcrBar(after = 0) {
  clearTimeout(ocr.hideTimer);
  ocr.hideTimer = setTimeout(() => (ocrBar.hidden = true), after);
}

// Recognizes the given pages (skipping pages that already have text), a few at a time.
async function runOcr(nums, { whole = false } = {}) {
  if (!isDesktop()) return toast("Text recognition works in the desktop app.");
  if (ocr.running) return toast("Already recognizing text…");
  const pdf = state.pdf;
  const book = state.book;
  if (!pdf || !book) return;
  ocr.running = true;
  ocr.stop = false;
  let done = 0;
  let found = 0;
  try {
    showOcrBar("Looking for scanned pages…", { running: true });
    const todo = [];
    for (const n of nums) if (await pageNeedsOcr(pdf, n)) todo.push(n);
    if (!todo.length) {
      showOcrBar(whole ? "All pages of this book already have text." : "This page already has text.");
      return hideOcrBar(3000);
    }
    const BATCH = 4;
    for (let i = 0; i < todo.length && !ocr.stop && state.pdf === pdf; i += BATCH) {
      showOcrBar(`Recognizing text… ${todo.length > 1 ? `${done + 1} of ${todo.length} pages` : `page ${todo[0]}`}`, { running: true });
      const batch = todo.slice(i, i + BATCH);
      await ocrBatch(pdf, book, batch);
      done += batch.length;
      found += batch.filter((n) => ocr.pages.get(n)?.lines.length).length;
    }
    if (state.pdf === pdf) {
      findController.setDocument(pdf); // search sees the new text
      if (whole && !ocr.stop) book.ocrDone = true;
      book.ocrAll = whole && !ocr.stop ? false : book.ocrAll;
      await db.put("books", { ...(await db.get("books", book.id)), ocrAll: book.ocrAll, ocrDone: book.ocrDone });
      showOcrBar(
        ocr.stop
          ? `Stopped. Text recognized on ${found} page${found === 1 ? "" : "s"}.`
          : found
            ? `Done: text recognized on ${found} page${found === 1 ? "" : "s"}. You can now select, search and listen.`
            : "No text found on this page.",
      );
      hideOcrBar(5000);
    }
  } catch (e) {
    console.error("OCR failed", e);
    showOcrBar(`Text recognition failed: ${e.message || e}`);
    hideOcrBar(9000);
  } finally {
    ocr.running = false;
  }
}

function visiblePageNumbers() {
  try {
    const v = viewer._getVisiblePages().views.filter((x) => x.percent >= 40).map((x) => x.id);
    if (v.length) return v.sort((a, b) => a - b);
  } catch {}
  return [viewer.currentPageNumber];
}
function ocrThisPage() {
  runOcr(visiblePageNumbers());
}
async function ocrWholeBook() {
  const book = state.book;
  if (!book || !state.pdf) return;
  book.ocrAll = true; // carries on next time if the app is closed before the end
  await db.put("books", { ...(await db.get("books", book.id)), ocrAll: true });
  // Start where you are reading, then the rest.
  const n = state.pdf.numPages;
  const cur = viewer.currentPageNumber || 1;
  const order = [];
  for (let i = 0; i < n; i++) order.push(((cur - 1 + i) % n) + 1);
  runOcr(order, { whole: true });
}

// When a book opens: if it looks scanned, offer to recognize its text.
export async function checkScanned() {
  const pdf = state.pdf;
  const book = state.book;
  if (!isDesktop() || !pdf || !book) return;
  if (book.ocrAll) return ocrWholeBook();
  if (book.ocrDone || book.ocrDismissed) return;
  const n = pdf.numPages;
  const sample = [...new Set([1, 2, 3, Math.round(n / 4), Math.round(n / 2), Math.round((3 * n) / 4), n])].filter((p) => p >= 1 && p <= n);
  let scanned = 0;
  for (const p of sample) {
    if (ocr.pages.has(p)) scanned++;
    else if (await pageNeedsOcr(pdf, p)) scanned++;
    if (state.pdf !== pdf) return;
  }
  if (scanned * 2 < sample.length) return;
  const done = ocr.pages.size;
  showOcrBar(done ? `Scanned book: text recognized on ${done} of ${n} pages.` : "This book is scanned: its text can't be selected or searched yet.", { offer: true });
}

$("#btn-ocr-page").onclick = ocrThisPage;
$("#btn-ocr-book").onclick = ocrWholeBook;
$("#btn-ocr-stop").onclick = () => {
  ocr.stop = true;
  showOcrBar("Stopping after these pages…", { running: true });
};
$("#btn-ocr-close").onclick = async () => {
  hideOcrBar();
  const book = state.book;
  if (book && !ocr.running && !book.ocrDismissed) {
    book.ocrDismissed = true; // don't ask again for this book (the ⋯ menu still has it)
    await db.put("books", { ...(await db.get("books", book.id)), ocrDismissed: true });
  }
};
export function openOcr() {
  if (!state.pdf) return;
  if (!isDesktop()) return toast("Text recognition works in the desktop app.");
  if (ocr.running) return showOcrBar($("#ocr-label").textContent, { running: true });
  showOcrBar("Recognize the text of scanned pages:", { offer: true });
}
