import { db, uid, settings, saveSettings } from "./db.js";
import { translate, define, explain, LANGUAGES, languageName } from "./services.js";
import { THEMES, resolveTheme, themeName } from "./themes.js";
import { makeZip, readZip } from "./zip.js";
import { AI_PROVIDERS, aiConfig, askAI, listModels, summarize, renderMarkdown } from "./ai.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const app = $("#app");
const isDesktop = () => !!window.native?.available;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
const icon = (name) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const u = document.createElementNS("http://www.w3.org/2000/svg", "use");
  u.setAttribute("href", `#i-${name}`);
  s.append(u);
  return s;
};

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

function fmtDuration(sec) {
  sec = Math.round(sec);
  if (sec < 60) return `${sec}s`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}
const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const displayName = (b) => b?.title || b?.name || "Untitled";
const bookLang = () => (settings.bookLanguage === "auto" ? "en" : settings.bookLanguage);

// Web links open in the browser chosen in Settings (or Windows' default browser).
const BROWSERS = {
  chrome: ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "%LOCALAPPDATA%/Google/Chrome/Application/chrome.exe"],
  edge: ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"],
  firefox: ["C:/Program Files/Mozilla Firefox/firefox.exe", "C:/Program Files (x86)/Mozilla Firefox/firefox.exe", "%LOCALAPPDATA%/Mozilla Firefox/firefox.exe"],
  brave: ["C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe", "%LOCALAPPDATA%/BraveSoftware/Brave-Browser/Application/brave.exe"],
};
async function browserPath(name) {
  const local = await native.call("os.getEnv", { key: "LOCALAPPDATA" }).catch(() => "");
  for (const p of BROWSERS[name] || []) {
    const path = p.replace("%LOCALAPPDATA%", String(local).replace(/\\/g, "/"));
    try {
      await native.call("filesystem.getStats", { path });
      return path;
    } catch {}
  }
  return null;
}
function openExternal(url) {
  if (!isDesktop()) return void window.open(url, "_blank", "noopener");
  const systemOpen = () => native.call("os.open", { url }).catch(() => window.open(url, "_blank", "noopener"));
  const name = settings.browser || "default";
  if (name === "default" || !/^https?:\/\//i.test(url)) return void systemOpen();
  browserPath(name)
    .then((exe) => {
      if (!exe) throw new Error("not installed");
      checkUrl(url);
      return native.call("os.execCommand", { command: `"${winPath(exe)}" "${url}"`, background: true });
    })
    .catch(() => systemOpen());
}

async function saveTextFile(name, text) {
  if (isDesktop()) {
    try {
      const path = await native.call("os.showSaveDialog", { title: "Save", defaultPath: name });
      if (path) {
        await native.call("filesystem.writeFile", { path, data: text });
        toast("Saved");
      }
      return;
    } catch (e) {
      console.warn("Native save failed, falling back to download", e);
    }
  }
  const a = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------------------------------------------------------------------------
// pdf.js viewer
// ---------------------------------------------------------------------------
const VENDOR = new URL("../vendor/pdfjs/", import.meta.url).href;
const pdfjsLib = await import("../vendor/pdfjs/pdf.mjs");
globalThis.pdfjsLib = pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = VENDOR + "pdf.worker.mjs";
const pdfjsViewer = await import("../vendor/pdfjs/pdf_viewer.mjs");

const container = $("#viewerContainer");
const eventBus = new pdfjsViewer.EventBus();
const linkService = new pdfjsViewer.PDFLinkService({ eventBus });
const findController = new pdfjsViewer.PDFFindController({ eventBus, linkService });
const viewer = new pdfjsViewer.PDFViewer({
  container,
  viewer: $("#viewer"),
  eventBus,
  linkService,
  findController,
  removePageBorders: true,
  pageColors: resolveTheme(settings.theme).colors,
});
linkService.setViewer(viewer);

const state = {
  pdf: null,
  book: null,
  restoring: false,
  pendingRestore: null,
  showMarker: false,
  lastLocation: null,
  back: [],
  fwd: [],
  highlights: [],
  bookmarks: [],
  ink: [],
  stickies: [],
  jump: null, // open the next book at this page instead of where you left it
  chapters: [],
  pageTexts: new Map(),
  selection: null,
  lastActivity: Date.now(),
  lastQuery: "",
};

// Every jump (table of contents, links, page box, search) is remembered for Back/Forward.
for (const m of ["goToDestination", "goToPage"]) {
  const orig = linkService[m].bind(linkService);
  linkService[m] = (...args) => {
    remember();
    return orig(...args);
  };
}

// ---------------------------------------------------------------------------
// Opening books
// ---------------------------------------------------------------------------
// The app keeps its own copy of each PDF. Reads it back, or returns null if that copy is
// missing or unreadable (for example after the app was force-closed while saving it).
async function readStoredPdf(id) {
  const rec = await db.get("files", id);
  if (!rec?.blob) return null;
  try {
    return await rec.blob.arrayBuffer();
  } catch {
    return null;
  }
}
async function storedPdfOk(id) {
  const rec = await db.get("files", id);
  if (!rec?.blob) return false;
  try {
    await rec.blob.slice(0, 8).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

// path: where the file is on disk, when known (desktop), so a lost copy can be reloaded.
async function openFile(file, path = null) {
  if (!file) return;
  const epub = isEpub(file);
  if (!epub && !/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return toast("Please choose a PDF or EPUB book.");
  const id = `${file.name}|${file.size}|${file.lastModified}`;
  let book = await db.get("books", id);
  if (!book) {
    // Same file reached another way (Explorer vs. the file picker): match name (any case) and size.
    const key = `${file.name}|${file.size}|`.toLowerCase();
    book = (await db.all("books")).find((b) => b.id.toLowerCase().startsWith(key));
  }
  if (epub) return openEpub(file, path, book, id);
  // Keep a copy of the PDF with the book (also repairs an entry whose copy went missing).
  if (book && !(await storedPdfOk(book.id))) await db.put("files", { id: book.id, blob: file });
  if (book && path && book.path !== path) {
    book.path = path;
    await db.put("books", book);
  }
  if (!book) {
    await db.put("files", { id, blob: file });
    book = newBookRecord(id, file, path);
    await db.put("books", book);
  }
  await openBook(book, await file.arrayBuffer());
}

function newBookRecord(id, file, path) {
  return {
    id,
    name: file.name.replace(/\.(pdf|epub)$/i, ""),
    size: file.size,
    addedAt: Date.now(),
    location: null,
    progress: 0,
    totalSeconds: 0,
    pagesSeen: [],
    pages: 0,
    ...(path ? { path } : {}),
  };
}

// ---------------------------------------------------------------------------
// EPUB books (desktop app): laid out once as a PDF, which is what the reader then shows
// ---------------------------------------------------------------------------
const isEpub = (file) => /\.epub$/i.test(file?.name || "") || file?.type === "application/epub+zip";

async function findEdge() {
  const places = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"];
  try {
    const roaming = String(await native.call("os.getPath", { name: "data" })).replace(/[\\/]+$/, "");
    places.push(roaming.replace(/[\\/]Roaming$/i, "") + "/Local/Microsoft/Edge/Application/msedge.exe");
  } catch {}
  for (const path of places) {
    try {
      await native.call("filesystem.getStats", { path });
      return path;
    } catch {}
  }
  return null;
}

// The book's pages are printed by Edge (part of Windows) without a window, in a profile of
// its own, so it never touches your Edge browser.
// One at a time: every layout uses the same private Edge profile.
let epubQueue = Promise.resolve();
function epubToPdf(file, status) {
  const run = epubQueue.then(() => epubToPdfNow(file, status));
  epubQueue = run.catch(() => {});
  return run;
}
async function epubToPdfNow(file, status) {
  const { epubToHtml } = await import("./epub.js");
  status("Reading the EPUB…");
  const book = await epubToHtml(await file.arrayBuffer());
  const edge = await findEdge();
  if (!edge) throw new Error("Microsoft Edge, which lays out the pages, was not found.");
  const temp = String(await native.call("os.getPath", { name: "temp" })).replace(/[\\/]+$/, "");
  const dir = `${temp}/BookCompanion-epub`;
  await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
  const stamp = Date.now().toString(36);
  const htmlPath = `${dir}/book-${stamp}.html`;
  const pdfPath = `${dir}/book-${stamp}.pdf`;
  await native.call("filesystem.writeFile", { path: htmlPath, data: book.html });
  status("Laying out the pages…");
  const win = (p) => p.replace(/\//g, "\\");
  const url = "file:///" + encodeURI(htmlPath.replace(/\\/g, "/")).replace(/#/g, "%23");
  const command =
    `"${win(edge)}" --headless=new --disable-gpu --no-first-run --no-default-browser-check --disable-sync --disable-extensions ` +
    `--user-data-dir="${win(dir)}\\edge-profile" --no-pdf-header-footer --generate-pdf-document-outline --print-to-pdf="${win(pdfPath)}" "${url}"`;
  try {
    await spawn(command, dir, 600000, "Laying out the EPUB took too long.");
    const bin = atob(await native.call("filesystem.readBinaryFile", { path: pdfPath }).catch(() => {
      throw new Error("The pages could not be laid out.");
    }));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, title: book.title, author: book.author, toc: book.toc };
  } finally {
    native.call("filesystem.remove", { path: htmlPath }).catch(() => {});
    native.call("filesystem.remove", { path: pdfPath }).catch(() => {});
  }
}

async function openEpub(file, path, book, id) {
  if (book && (await storedPdfOk(book.id))) {
    if (path && book.path !== path) await updateBook(book.id, { path });
    return openBook(book, await readStoredPdf(book.id));
  }
  if (!isDesktop()) return toast("EPUB books open in the desktop app.");
  let out;
  try {
    out = await epubToPdf(file, (s) => toast(s, 120000));
  } catch (e) {
    console.error(e);
    return toast(`This EPUB could not be opened. ${e.message || e}`, 8000);
  }
  const blob = new Blob([out.bytes], { type: "application/pdf" });
  book ||= newBookRecord(id, file, path);
  Object.assign(book, { format: "epub", toc: out.toc, ...(out.title ? { title: out.title } : {}), ...(out.author ? { author: out.author } : {}), ...(path ? { path } : {}) });
  await db.put("files", { id: book.id, blob });
  await db.put("books", book);
  toast(`“${displayName(book)}” is ready.`, 2500);
  await openBook(book, await blob.arrayBuffer());
}

async function openBookById(id) {
  const book = await db.get("books", id);
  if (!book) return toast("That book is no longer in your library.");
  const data = await readStoredPdf(id);
  if (data) return openBook(book, data);
  // The saved copy is gone: reload it from where the file was opened, if we know.
  if (book.path && isDesktop() && (await openPath(book.path, { quiet: true }))) return;
  toast(`The stored copy of “${displayName(book)}” is missing. Open the PDF again (Ctrl+O); your place and notes are kept.`, 7000);
}

async function closeCurrent() {
  if (!state.pdf) return;
  await saveNow();
  stopSpeech();
  stopAutoScroll();
  await finishSticky();
  setPen(false);
  setSticky(false);
  pen.undo = [];
  const old = state.pdf;
  state.pdf = null;
  state.book = null;
  resetThumbs();
  resetPdfNotes();
  viewer.setDocument(null);
  linkService.setDocument(null);
  await old.loadingTask.destroy(); // pdf.js 6 closes a document through its loading task
}

async function openBook(book, data) {
  await closeCurrent();
  const task = pdfjsLib.getDocument({
    data: new Uint8Array(data),
    cMapUrl: VENDOR + "cmaps/",
    cMapPacked: true,
    standardFontDataUrl: VENDOR + "standard_fonts/",
    wasmUrl: VENDOR + "wasm/",
    iccUrl: VENDOR + "iccs/",
    isEvalSupported: false,
  });
  task.onPassword = (update, reason) => {
    const pw = prompt(reason === 2 ? "Wrong password. Try again:" : "This PDF is protected. Password:");
    if (pw == null) task.destroy();
    else update(pw);
  };
  let pdf;
  try {
    pdf = await task.promise;
  } catch (e) {
    console.error(e);
    return toast(e?.name === "PasswordException" ? "Opening cancelled." : "This file could not be opened as a PDF.");
  }

  state.pdf = pdf;
  state.book = book;
  resetSummary();
  if (settings.libraryEmptied) saveSettings({ libraryEmptied: false });
  state.pageTexts.clear();
  state.back = [];
  state.fwd = [];
  state.chapters = [];
  state.lastLocation = book.location;
  book.pages = pdf.numPages;
  book.pagesSeen ||= [];
  book.openedAt = Date.now();

  state.restoring = true;
  state.pendingRestore = book.location;
  state.showMarker = !!book.location;
  await loadOcr(book, pdf); // text recognized earlier in scanned pages
  viewer.setDocument(pdf);
  linkService.setDocument(pdf, null);

  app.classList.remove("no-book", "show-library");
  $("#page-count").textContent = `/ ${pdf.numPages}`;
  $("#book-title").textContent = displayName(book);
  $("#book-title").title = displayName(book);

  [state.highlights, state.bookmarks, state.ink, state.stickies] = await Promise.all(
    ["highlights", "bookmarks", "ink", "stickies"].map((s) => db.byBook(s, book.id)),
  );
  for (let n = 1; n <= pdf.numPages; n++) drawPageMarks(n);
  saveSettings({ lastBookId: book.id });
  await db.put("books", { ...book });
  renderOutline();
  renderBookmarks();
  renderNotes();
  if (paneActive("notes")) renderPdfNotes();
  if (paneActive("pages")) buildThumbs();
  renderVocab();
  renderStats();
  updateNavButtons();
  if (!book.cover) makeCover(pdf, book);
  container.focus();
  hideOcrBar();
  setTimeout(checkScanned, 1500);
}

async function makeCover(pdf, book) {
  try {
    const page = await pdf.getPage(1);
    const vp = page.getViewport({ scale: 260 / page.getViewport({ scale: 1 }).width });
    const canvas = h("canvas", { width: Math.round(vp.width), height: Math.round(vp.height) });
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
    book.cover = canvas.toDataURL("image/jpeg", 0.8);
    await db.put("books", { ...book });
  } catch (e) {
    console.warn("cover", e);
  }
}

// ---------------------------------------------------------------------------
// Resume exactly where you stopped
// ---------------------------------------------------------------------------
// "Auto fit": the page fills the width up to a comfortable size; two pages fit the whole spread.
const isFlip = () => settings.view === "flip";
const fitScale = () => (settings.spread || isFlip() ? "page-fit" : "auto");

function goLocation(loc) {
  viewer.scrollPageIntoView({
    pageNumber: loc.pageNumber,
    destArray: [null, { name: "XYZ" }, loc.left ?? 0, loc.top ?? null, null],
    allowNegativeOffset: true,
  });
}

eventBus.on("pagesinit", () => {
  const jump = state.jump;
  state.jump = null;
  const loc = jump ? null : state.pendingRestore;
  state.pendingRestore = null;
  if (jump) state.showMarker = false;
  viewer.scrollMode = isFlip() ? 3 : 0; // 3 = one page (or spread) at a time
  viewer.spreadMode = settings.spread || 0;
  // Books always open fitted for reading; a re-render (theme change) keeps the current zoom.
  viewer.currentScaleValue = state.keepScale ?? fitScale();
  state.keepScale = null;
  if (loc) {
    goLocation(loc);
    if (state.showMarker) {
      showResumeMarker(loc);
    }
  }
  state.showMarker = false;
  if (jump) setTimeout(() => goToFound(jump.page, jump.query, jump.fy), 0);
  // Let the scroll settle before saving positions again.
  setTimeout(() => (state.restoring = false), 300);
  updateZoomSelect();
  onPage(viewer.currentPageNumber);
});

function showResumeMarker(loc) {
  // Wait for the jump to the saved place to finish, then measure where the line goes.
  setTimeout(() => {
    $$(".resume-marker", container).forEach((m) => m.remove());
    const pv = viewer.getPageView(loc.pageNumber - 1);
    if (!pv?.div.offsetWidth) return;
    const y = loc.top == null ? 0 : pv.viewport.convertToViewportPoint(loc.left ?? 0, loc.top)[1];
    // Lives in the scrolling viewer (not the page) so page re-renders don't wipe it.
    // Measured on screen so it also works when pages sit side by side.
    const box = container.getBoundingClientRect();
    const r = pv.div.getBoundingClientRect();
    const top = r.top - box.top + container.scrollTop + pv.div.clientTop + Math.max(0, Math.min(r.height - 4, y + 2));
    const left = r.left - box.left + container.scrollLeft;
    const marker = h("div", { class: "resume-marker", style: `top:${top}px;left:${left}px;width:${r.width}px` }, h("span", {}, "You stopped here"));
    container.append(marker);
    setTimeout(() => marker.remove(), 8000);
  }, 350);
}

let saveTimer;
eventBus.on("updateviewarea", ({ location }) => {
  if (!state.book || state.restoring) return;
  state.lastLocation = { pageNumber: location.pageNumber, top: location.top, left: location.left, scale: location.scale };
  state.book.location = state.lastLocation;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
});

async function saveNow() {
  clearTimeout(saveTimer);
  if (state.book) await db.put("books", { ...state.book, updatedAt: Date.now() });
}

// The position is saved continuously while reading, and also whenever the mouse
// leaves the window (on its way to the close button), it is minimized or hidden.
addEventListener("pagehide", saveNow);
addEventListener("blur", saveNow);
document.documentElement.addEventListener("mouseleave", saveNow);
document.addEventListener("visibilitychange", () => document.hidden && saveNow());

// A second copy of the app can't reach the desktop runtime; say so instead of failing.
addEventListener("native-unavailable", (e) => {
  if (!e.detail?.wasUp) toast("Book Companion is already open in another window. This window still works.", 6000);
});

// ---------------------------------------------------------------------------
// Page changes, progress, back/forward
// ---------------------------------------------------------------------------
eventBus.on("pagechanging", ({ pageNumber }) => onPage(pageNumber));

function onPage(n) {
  if (!state.pdf) return;
  $("#page-input").value = n;
  state.book.progress = n / state.pdf.numPages;
  // Reaching the last page (or the last spread) puts the book on the Finished shelf.
  if (!state.restoring && !state.book.finishedAt && state.pdf.numPages > 2 && n >= state.pdf.numPages - (settings.spread ? 1 : 0)) {
    state.book.finishedAt = Date.now();
    toast("You reached the end: the book is now on your Finished shelf.");
  }
  $("#progress-bar div").style.width = `${state.book.progress * 100}%`;
  markSeen(n);
  updateBookmarkButton();
  markCurrentChapter(n);
  markThumb(n);
}

async function markSeen(n) {
  const book = state.book;
  if (state.restoring || book.pagesSeen.includes(n)) return;
  book.pagesSeen.push(n);
  const day = (await db.get("stats", dayKey())) || { day: dayKey(), seconds: 0, pages: 0 };
  day.pages += 1;
  await db.put("stats", day);
}

function remember() {
  if (!state.lastLocation) return;
  state.back.push({ ...state.lastLocation });
  if (state.back.length > 60) state.back.shift();
  state.fwd = [];
  updateNavButtons();
}
function goBack() {
  const loc = state.back.pop();
  if (!loc) return;
  if (state.lastLocation) state.fwd.push({ ...state.lastLocation });
  goLocation(loc);
  updateNavButtons();
}
function goForward() {
  const loc = state.fwd.pop();
  if (!loc) return;
  if (state.lastLocation) state.back.push({ ...state.lastLocation });
  goLocation(loc);
  updateNavButtons();
}
// Back/Forward only appear when there is somewhere to go back to.
function updateNavButtons() {
  $("#btn-back").hidden = !state.back.length;
  $("#btn-fwd").hidden = !state.fwd.length;
}

function scrollToPagePoint(page, fy = 0) {
  remember();
  const pv = viewer.getPageView(page - 1);
  if (!pv) return;
  const top = pv.div.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
  container.scrollTop = top + fy * pv.div.clientHeight - 80;
}

// ---------------------------------------------------------------------------
// Zoom & page box
// ---------------------------------------------------------------------------
function updateZoomSelect() {
  const sel = $("#zoom-select");
  const v = String(viewer.currentScaleValue);
  const opt = [...sel.options].find((o) => o.value === v && !o.hidden);
  if (opt) sel.value = v;
  else {
    const custom = sel.querySelector("[value=custom]");
    custom.textContent = `${Math.round(viewer.currentScale * 100)}%`;
    sel.value = "custom";
  }
}
eventBus.on("scalechanging", updateZoomSelect);
$("#zoom-select").addEventListener("change", (e) => {
  if (e.target.value !== "custom") viewer.currentScaleValue = e.target.value;
});
// Keep "Fit width" / "Fit page" true when the window or side panels change size.
let refitFrame = 0;
let lastBox = "";
new ResizeObserver(() => {
  cancelAnimationFrame(refitFrame);
  refitFrame = requestAnimationFrame(() => {
    const box = `${container.clientWidth}x${container.clientHeight}`;
    if (!state.pdf || box === lastBox) return;
    lastBox = box;
    const preset = viewer.currentScaleValue;
    if (["page-width", "page-fit", "auto", "page-actual"].includes(preset)) viewer.currentScaleValue = preset;
    else viewer.update();
  });
}).observe(container);
$("#btn-zoom-in").onclick = () => viewer.increaseScale();
$("#btn-zoom-out").onclick = () => viewer.decreaseScale();
// Ctrl + mouse wheel and touchpad pinch: smooth, gentle zoom around the pointer.
// A mouse notch zooms about 16%; a touchpad's many small events add up gradually.
const ZOOM_SPEED = 0.0015;
let zoomAcc = 0;
let zoomFrame = 0;
let zoomOrigin = null;
container.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey || !state.pdf) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 100 : e.deltaY;
    zoomAcc += Math.max(-120, Math.min(120, dy));
    zoomOrigin = [e.clientX, e.clientY];
    if (zoomFrame) return;
    zoomFrame = requestAnimationFrame(() => {
      zoomFrame = 0;
      const factor = Math.exp(-zoomAcc * ZOOM_SPEED);
      if (Math.abs(factor - 1) < 0.015) return; // wait for a bit more movement
      zoomAcc = 0;
      const now = viewer.currentScale;
      const target = Math.min(5, Math.max(0.3, now * factor));
      if (Math.abs(target - now) < 0.01) return;
      viewer.updateScale({ scaleFactor: target / now, origin: zoomOrigin, drawingDelay: 250 });
    });
  },
  { passive: false },
);

$("#page-input").addEventListener("change", (e) => {
  const n = Math.min(Math.max(parseInt(e.target.value, 10) || 1, 1), state.pdf.numPages);
  linkService.goToPage(n);
  container.focus();
});
$("#page-input").addEventListener("focus", (e) => e.target.select());

// Links inside the PDF that point to websites open in the normal browser.
container.addEventListener(
  "click",
  (e) => {
    // Links to another place in the book are "#…" (pdf.js handles those); only real web
    // addresses go out, never the app's own address.
    const a = e.target.closest(".annotationLayer a[href]");
    const href = a?.getAttribute("href") || "";
    if (a && /^https?:/i.test(href) && new URL(href).origin !== location.origin) {
      e.preventDefault();
      e.stopPropagation();
      openExternal(a.href);
    }
  },
  true,
);

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
const searchInput = $("#search-input");
function find(again, previous = false) {
  const query = searchInput.value.trim();
  if (!query || !state.pdf) return;
  if (!again) remember();
  // Make sure the viewer knows which page is on screen right now; otherwise "next" can
  // start over from a stale page and keep landing on the same result.
  else viewer.update();
  state.lastQuery = query;
  eventBus.dispatch("find", {
    source: searchInput,
    type: again ? "again" : "",
    query,
    caseSensitive: false,
    entireWord: false,
    highlightAll: true,
    findPrevious: previous,
    matchDiacritics: false,
  });
}
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    find(searchInput.value.trim() === state.lastQuery, e.shiftKey);
  } else if (e.key === "Escape") {
    searchInput.value = "";
    clearSearch();
    container.focus();
  }
});
searchInput.addEventListener("search", () => !searchInput.value && clearSearch());

// The search box stays a single icon until you need it.
function openSearch() {
  $("#search-box").classList.add("open");
  searchInput.focus();
  searchInput.select();
}
$("#btn-search").onclick = () => ($("#search-box").classList.contains("open") && searchInput.value ? find(true) : openSearch());
searchInput.addEventListener("blur", () => {
  if (!searchInput.value.trim()) $("#search-box").classList.remove("open");
});
function clearSearch() {
  state.lastQuery = "";
  showFindCount("", false);
  eventBus.dispatch("findbarclose", { source: searchInput });
}
function showFindCount(text, results) {
  $("#search-count").textContent = text;
  $("#search-box").classList.toggle("has-results", !!results);
}
eventBus.on("updatefindmatchescount", ({ matchesCount }) => {
  showFindCount(matchesCount.total ? `${matchesCount.current} / ${matchesCount.total}` : "", matchesCount.total > 1);
});
eventBus.on("updatefindcontrolstate", ({ state: st, matchesCount }) => {
  if (st === pdfjsViewer.FindState.NOT_FOUND) showFindCount("No results", false);
  else if (matchesCount?.total) showFindCount(`${matchesCount.current} / ${matchesCount.total}`, matchesCount.total > 1);
});
// Up / down arrows next to the count go to the previous / next result.
for (const [id, previous] of [["#btn-find-prev", true], ["#btn-find-next", false]]) {
  $(id).addEventListener("mousedown", (e) => e.preventDefault()); // keep the search box open and focused
  $(id).onclick = () => find(searchInput.value.trim() === state.lastQuery, previous);
}

// ---------------------------------------------------------------------------
// Table of contents
// ---------------------------------------------------------------------------
async function pageOfDest(dest) {
  try {
    if (typeof dest === "string") dest = await state.pdf.getDestination(dest);
    if (!Array.isArray(dest)) return null;
    const ref = dest[0];
    if (ref && typeof ref === "object") return (await state.pdf.getPageIndex(ref)) + 1;
    if (Number.isInteger(ref)) return ref + 1;
  } catch {}
  return null;
}

// Some PDFs (often converted e-books) give every chapter the same name in their table of
// contents, such as the book's title. The real name is then the heading printed where the
// chapter starts: the largest text near the top of that spot.
async function destTop(dest) {
  try {
    if (typeof dest === "string") dest = await state.pdf.getDestination(dest);
    const kind = dest?.[1]?.name;
    if (kind === "XYZ") return dest[3] ?? null;
    if (kind === "FitH" || kind === "FitBH") return dest[2] ?? null;
  } catch {}
  return null;
}

function tidyHeading(text) {
  text = text.replace(/\s+/g, " ").trim();
  // "PROLOGUE" -> "Prologue", "CHAPTER IV" -> "Chapter IV"
  if (/[A-Z]/.test(text) && !/[a-z]/.test(text))
    text = text.replace(/[^\s]+/g, (w, i) => {
      if (/^[IVXLCDM]+$/.test(w) && w.length > 1) return w;
      const low = w.toLowerCase();
      if (i > 0 && /^(a|an|and|as|at|by|for|in|of|on|or|the|to)$/.test(low)) return low;
      return w[0] + low.slice(1);
    });
  return text;
}

async function headingAt(pdf, pageNum, top) {
  const page = await pdf.getPage(pageNum);
  const tc = await page.getTextContent();
  const lines = [];
  for (const it of tc.items) {
    const str = (it.str || "").trim();
    if (!str) continue;
    const y = it.transform[5];
    const size = Math.hypot(it.transform[2], it.transform[3]) || it.height || 0;
    if (top != null && y > top + 2) continue; // above where the chapter starts
    let line = lines.find((l) => Math.abs(l.y - y) < Math.max(size, l.size) * 0.5);
    if (!line) lines.push((line = { y, size, parts: [] }));
    line.parts.push(str);
    line.size = Math.max(line.size, size);
  }
  if (!lines.length) return null;
  for (const l of lines) l.text = l.parts.join(" ");
  lines.sort((a, b) => b.y - a.y);
  const sizes = lines.map((l) => l.size).sort((a, b) => a - b);
  const body = sizes[Math.floor(sizes.length / 2)];
  const nav = /\b(previous|next|table of contents|contents)\b|^\W*\d+\W*$/i;
  const near = lines.slice(0, 8).filter((l) => !nav.test(l.text) && l.text.length <= 90);
  if (!near.length) return null;
  const big = near.reduce((a, b) => (b.size > a.size ? b : a));
  if (big.size < body * 1.15) return null; // nothing printed bigger than the text: no heading
  // A heading on two lines ("CHAPTER ONE" / "The Boy Who Lived") stays together.
  const i = near.indexOf(big);
  const next = near[i + 1];
  const text = next && Math.abs(next.size - big.size) < 0.5 && big.y - next.y < big.size * 2.2 ? `${big.text} ${next.text}` : big.text;
  return tidyHeading(text).slice(0, 80) || null;
}

// Labels from the book's own contents page ("Chapter 1" linking to page 16), by page,
// plus every line written on that page.
async function contentsLabels(pdf) {
  const labels = new Map();
  const lines = new Set();
  for (let n = 1; n <= Math.min(pdf.numPages, 15); n++) {
    const page = await pdf.getPage(n);
    const links = (await page.getAnnotations()).filter((a) => a.subtype === "Link" && a.dest);
    if (links.length < 5) continue; // not a contents page
    const tc = await page.getTextContent();
    for (const i of tc.items) if (i.str.trim()) lines.add(i.str.replace(/\s+/g, " ").trim().toLowerCase());
    for (const a of links) {
      const [x1, y1, x2, y2] = a.rect;
      const text = tc.items
        .filter((i) => i.transform[4] >= x1 - 2 && i.transform[4] <= x2 + 2 && i.transform[5] >= y1 - 4 && i.transform[5] <= y2 + 2)
        .map((i) => i.str)
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      const p = await pageOfDest(a.dest);
      if (text && text.length <= 40 && p && !labels.has(p)) labels.set(p, text);
    }
  }
  return { labels, lines };
}

async function renderOutline() {
  const el = $("#outline");
  el.textContent = "";
  const pdf = state.pdf;
  // EPUB books bring their own table of contents (pointing at places in the laid-out pages).
  let outline = state.book?.toc?.length ? state.book.toc : await pdf.getOutline();
  if (pdf !== state.pdf) return;
  // A top entry that leads nowhere but holds nearly everything (like "Local Disk"): show what's inside it.
  const total = (items) => items.reduce((n, it) => n + 1 + total(it.items || []), 0);
  const all = total(outline || []);
  if (outline) outline = outline.flatMap((it) => (!it.dest && !it.url && it.items?.length && total(it.items) >= all * 0.8 ? it.items : [it]));
  if (!outline?.length) {
    el.append(h("div", { class: "empty" }, "This PDF has no table of contents."));
    return;
  }
  const pending = [];
  // Names used for three or more entries (or the book's own name) don't tell chapters apart.
  const counts = new Map();
  const count = (items) => items.forEach((it) => (counts.set(it.title, (counts.get(it.title) || 0) + 1), count(it.items || [])));
  count(outline);
  const bookName = displayName(state.book).trim().toLowerCase();
  const vague = (t) => counts.get(t) >= 3 || t.trim().toLowerCase() === bookName;
  const rename = [];
  const build = (items, depth) =>
    h(
      "ul",
      {},
      items.map((it) => {
        const a = h("a", {
          title: it.title,
          onclick: () => (it.url ? openExternal(it.url) : it.dest && linkService.goToDestination(it.dest)),
        }, it.title);
        if (depth < 2 && it.dest)
          pending.push(
            pageOfDest(it.dest).then((p) => {
              if (!p) return;
              a.dataset.page = p;
              const chapter = { title: it.title, page: p };
              state.chapters.push(chapter);
              if (vague(it.title)) rename.push({ a, chapter, dest: it.dest });
            }),
          );
        return h("li", {}, a, it.items?.length ? build(it.items, depth + 1) : null);
      }),
    );
  el.append(build(outline, 0));
  await Promise.all(pending);
  state.chapters.sort((a, b) => a.page - b.page);
  markCurrentChapter(viewer.currentPageNumber);
  // Then put the real chapter names in, one by one (reading the pages takes a moment).
  rename.sort((x, y) => x.chapter.page - y.chapter.page);
  const { labels, lines } = rename.length ? await contentsLabels(pdf).catch(() => ({ labels: new Map(), lines: new Set() })) : { labels: new Map(), lines: new Set() };
  let counter = null; // after "Chapter 50", the next unlinked chapter is "Chapter 51"
  for (const r of rename) {
    if (pdf !== state.pdf) return;
    const heading = await headingAt(pdf, r.chapter.page, await destTop(r.dest)).catch(() => null);
    let label = labels.get(r.chapter.page);
    const numbered = label?.match(/^(.*?)(\d+)$/);
    if (numbered) counter = { word: numbered[1], n: +numbered[2] };
    else if (!label && counter && heading && !lines.has(heading.toLowerCase())) label = `${counter.word}${++counter.n}`;
    else if (heading && lines.has(heading.toLowerCase())) counter = null; // e.g. the appendix: no more numbers
    // "Chapter 1" + "Bran" -> "Chapter 1: Bran"; "Prologue" + "Prologue" -> "Prologue"
    const name = label && heading && label.toLowerCase() !== heading.toLowerCase() ? `${label}: ${heading}` : heading || label;
    if (!name || pdf !== state.pdf) continue;
    r.a.textContent = r.chapter.title = name;
    r.a.title = name;
  }
  markCurrentChapter(viewer.currentPageNumber);
}

function currentChapter(n) {
  let cur = null;
  for (const c of state.chapters) if (c.page <= n) cur = c;
  return cur;
}
function markCurrentChapter(n) {
  const cur = currentChapter(n);
  $$("#outline a").forEach((a) => a.classList.toggle("current", !!cur && a.textContent === cur.title && +a.dataset.page === cur.page));
}

// ---------------------------------------------------------------------------
// Bookmarks
// ---------------------------------------------------------------------------
async function getPageText(n) {
  if (state.pageTexts.has(n)) return state.pageTexts.get(n);
  const page = await state.pdf.getPage(n);
  const tc = await page.getTextContent();
  const text = tc.items.map((i) => (i.str ?? "") + (i.hasEOL ? "\n" : "")).join("").replace(/[ \t]+/g, " ");
  state.pageTexts.set(n, text);
  return text;
}

function updateBookmarkButton() {
  const n = viewer.currentPageNumber;
  $("#btn-bookmark").classList.toggle("on", state.bookmarks.some((b) => b.page === n));
}

async function toggleBookmark() {
  if (!state.pdf) return;
  const n = viewer.currentPageNumber;
  const existing = state.bookmarks.find((b) => b.page === n);
  if (existing) {
    await db.delete("bookmarks", existing.id);
    state.bookmarks = state.bookmarks.filter((b) => b !== existing);
    toast(`Bookmark on page ${n} removed`);
  } else {
    const text = (await getPageText(n)).replace(/\s+/g, " ").trim();
    const b = { id: uid(), bookId: state.book.id, page: n, location: state.lastLocation, label: text.slice(0, 110), createdAt: Date.now() };
    await db.put("bookmarks", b);
    state.bookmarks.push(b);
    toast(`Page ${n} bookmarked`);
  }
  updateBookmarkButton();
  renderBookmarks();
}

function renderBookmarks() {
  const el = $("#bookmark-list");
  el.textContent = "";
  if (!state.bookmarks.length) {
    el.append(h("div", { class: "empty" }, "No bookmarks yet. Press Ctrl+D or the ribbon button to bookmark a page."));
    return;
  }
  for (const b of [...state.bookmarks].sort((a, c) => a.page - c.page)) {
    el.append(
      h(
        "div",
        { class: "list-item", onclick: () => (remember(), goLocation(b.location || { pageNumber: b.page })) },
        h(
          "div",
          { class: "row" },
          h("strong", {}, `Page ${b.page}`),
          h("span", { class: "tools" }, h("button", {
            class: "icon",
            title: "Remove",
            onclick: async (e) => {
              e.stopPropagation();
              await db.delete("bookmarks", b.id);
              state.bookmarks = state.bookmarks.filter((x) => x !== b);
              renderBookmarks();
              updateBookmarkButton();
            },
          }, icon("trash"))),
        ),
        h("div", { class: "snippet" }, b.label || ""),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Selection toolbar
// ---------------------------------------------------------------------------
const selBar = $("#selection-bar");
selBar.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection alive

function pageOfNode(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  return +el?.closest?.(".page")?.dataset.pageNumber || null;
}

function checkSelection() {
  const sel = getSelection();
  const text = sel.toString().replace(/\s+/g, " ").trim();
  if (!text || !sel.rangeCount || !container.contains(sel.anchorNode)) {
    hideSelectionBar();
    return;
  }
  const range = sel.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  state.selection = { text, range: range.cloneRange(), page: pageOfNode(sel.anchorNode) };
  const words = text.split(" ").length;
  selBar.querySelector('[data-act="define"]').hidden = words > 4;
  selBar.querySelector('[data-act="summarize"]').hidden = words < 40;
  selBar.hidden = false;
  const bw = selBar.offsetWidth;
  const top = rect.top > 70 ? rect.top - selBar.offsetHeight - 8 : rect.bottom + 8;
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - bw / 2), innerWidth - bw - 8);
  selBar.style.top = `${top}px`;
  selBar.style.left = `${left}px`;
}
function hideSelectionBar() {
  selBar.hidden = true;
}
document.addEventListener("mouseup", (e) => {
  if (selBar.contains(e.target)) return;
  setTimeout(checkSelection, 10);
});
container.addEventListener("scroll", hideSelectionBar, { passive: true });

selBar.addEventListener("click", (e) => {
  const act = e.target.closest("button")?.dataset.act;
  if (act) runAction(act);
});

function runAction(act) {
  const sel = state.selection;
  if (!sel) return;
  if (act === "translate") lookupTranslate(sel);
  else if (act === "define") lookupDefine(sel);
  else if (act === "wiki") lookupWiki(sel);
  else if (act === "speak") speakText(sel.text, bookLang());
  else if (act === "highlight") createHighlight("yellow");
  else if (act === "copy") navigator.clipboard.writeText(sel.text).then(() => toast("Copied"));
  else if (act === "summarize") summarizeSelection(sel);
  if (act !== "speak" && act !== "copy") hideSelectionBar();
}

function sentenceAround(page, text) {
  const tl = page && viewer.getPageView(page - 1)?.div.querySelector(".textLayer");
  const all = (tl?.textContent || "").replace(/\s+/g, " ");
  const i = all.indexOf(text);
  if (i < 0) return "";
  const before = all.slice(0, i);
  const start = Math.max(before.lastIndexOf(". "), before.lastIndexOf("? "), before.lastIndexOf("! "));
  const afterIdx = all.slice(i + text.length).search(/[.!?](\s|$)/);
  const s = start < 0 ? Math.max(0, i - 140) : start + 2;
  const e = afterIdx < 0 ? Math.min(all.length, i + text.length + 140) : i + text.length + afterIdx + 1;
  return all.slice(s, e).trim().slice(0, 320);
}

// ---------------------------------------------------------------------------
// Lookup panel
// ---------------------------------------------------------------------------
function openPanelTab(tab) {
  app.classList.remove("hide-panel");
  saveSettings({ panel: true });
  selectTab("panel", tab);
}

function lookupCard(kind, quote) {
  const list = $("#lookup");
  list.querySelector(".empty")?.remove();
  const body = h("div", { class: "loading" }, "Loading");
  const card = h(
    "div",
    { class: "card" },
    h("div", { class: "kicker" }, h("span", {}, kind), h("button", { class: "icon small", title: "Remove", onclick: () => card.remove() }, icon("close"))),
    quote ? h("p", { class: "quote" }, quote) : null,
    body,
  );
  list.prepend(card);
  while (list.children.length > 25) list.lastElementChild.remove();
  openPanelTab("lookup");
  return {
    done(...nodes) {
      body.className = "";
      body.textContent = "";
      body.append(...nodes.flat().filter((n) => n != null && n !== false));
    },
    fail(err) {
      body.className = "error";
      body.textContent = err?.message || String(err);
    },
  };
}

// The book's language: the one chosen in Settings, or (Detect automatically) guessed from
// the book's own words, once per book.
const STOPWORDS = {
  en: "the and of to is was that with he she it you his her for not are have this but they".split(" "),
  fr: "le la les des est et une un que qui dans pas il elle je vous du au ne se sur avec pour son sa ses".split(" "),
  es: "el la los las y que de en un una es por con no se su lo como para pero".split(" "),
  de: "der die das und ist nicht ein eine ich sie zu mit den dem sich auf auch es".split(" "),
  it: "il la che di e un una non per sono è gli le del della si mi ma".split(" "),
  pt: "o a os as que de não um uma é com para se do da em mas ele ela".split(" "),
};
function guessLanguage(text) {
  const letters = text.match(/\p{L}/gu) || [];
  if (letters.length < 20) return null;
  const arabic = (text.match(/[\u0600-\u06FF]/g) || []).length;
  if (arabic / letters.length > 0.3) return "ar";
  const words = (text.toLowerCase().match(/\p{L}+/gu) || []).slice(0, 2000);
  if (words.length < 25) return null;
  const sets = Object.fromEntries(Object.entries(STOPWORDS).map(([k, v]) => [k, new Set(v)]));
  const score = Object.fromEntries(Object.keys(sets).map((k) => [k, 0]));
  for (const w of words) for (const k in sets) if (sets[k].has(w)) score[k]++;
  const [best, second] = Object.entries(score).sort((x, y) => y[1] - x[1]);
  return best[1] >= words.length * 0.08 && best[1] >= second[1] * 1.5 ? best[0] : null;
}
async function bookLanguage(sel) {
  if (settings.bookLanguage && settings.bookLanguage !== "auto") return settings.bookLanguage;
  const book = state.book;
  if (book?.lang) return book.lang;
  const n = sel?.page || viewer.currentPageNumber || 1;
  let text = "";
  for (const p of [n, n + 1, n - 1, n + 2]) if (p >= 1 && p <= state.pdf.numPages) text += " " + (await getPageText(p).catch(() => ""));
  const lang = guessLanguage(text) || guessLanguage(sel?.text || "");
  if (lang && book) {
    book.lang = lang;
    saveNow();
  }
  return lang || "en";
}
// Translations always go into Arabic, French and English (leaving out the book's own language).
const LOOKUP_LANGS = ["ar", "fr", "en"];
const lookupTargets = (source) => LOOKUP_LANGS.filter((l) => l !== source);
async function translateAll(text, source) {
  return Promise.all(
    lookupTargets(source).map((target) =>
      translate(text, { source, target }).then(
        (out) => ({ target, out }),
        (e) => ({ target, error: e.message || String(e) }),
      ),
    ),
  );
}
function translationRows(list) {
  return list.map(({ target, out, error }) =>
    h("div", { class: "tr-row" },
      h("div", { class: "tr-lang" }, languageName(target),
        out ? h("span", { class: "tr-tools" },
          h("button", { class: "link", onclick: () => navigator.clipboard.writeText(out).then(() => toast("Copied")) }, "Copy"),
          h("button", { class: "link", onclick: () => speakText(out, target) }, "Listen")) : null),
      error
        ? h("div", { class: "error small-text" }, error)
        : h("div", { class: "result", lang: target, dir: target === "ar" ? "rtl" : "auto" }, out)));
}
const joinTranslations = (list) => list.filter((t) => t.out).map((t) => `${t.target}: ${t.out}`).join(" · ");

async function lookupTranslate(sel) {
  const card = lookupCard("Translation", sel.text);
  try {
    const source = await bookLanguage(sel);
    const list = await translateAll(sel.text, source);
    if (list.every((t) => t.error)) throw new Error(list[0].error);
    const short = sel.text.split(" ").length <= 4;
    const save = () => saveVocab({ word: sel.text, translation: joinTranslations(list), sel });
    const saveBtn = h("button", { class: "small", onclick: () => save().then(() => markSaved(saveBtn)) }, "Save word");
    card.done(
      h("div", { class: "muted small-text" }, `From ${languageName(source)}`),
      ...translationRows(list),
      short ? h("div", { class: "actions" }, saveBtn) : null,
    );
    if (short && settings.autoSaveWords) save().then(() => markSaved(saveBtn));
  } catch (e) {
    card.fail(e);
  }
}

async function lookupDefine(sel) {
  const card = lookupCard("Dictionary", null);
  try {
    const source = await bookLanguage(sel);
    const [d, list] = await Promise.all([define(sel.text, source), translateAll(sel.text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""), source)]);
    const firstDef = d.meanings[0]?.definitions[0]?.text || "";
    const audio = d.audio ? new Audio(d.audio) : null;
    const save = () => saveVocab({ word: d.word, definition: firstDef, translation: joinTranslations(list), sel });
    const saveBtn = h("button", { class: "small", onclick: () => save().then(() => markSaved(saveBtn)) }, "Save word");
    card.done(
      h("h3", {}, d.word, d.phonetic ? h("span", { class: "muted", style: "font-weight:400;font-size:14px" }, d.phonetic) : null),
      h("div", { class: "tr-inline" }, ...translationRows(list)),
      ...d.meanings.map((m) => [
        h("div", { class: "pos" }, m.partOfSpeech || ""),
        h("ol", {}, m.definitions.map((df) => h("li", {}, df.text, df.example ? h("div", { class: "example" }, `“${df.example}”`) : null))),
        m.synonyms?.length ? h("div", { class: "muted small-text" }, `Synonyms: ${m.synonyms.join(", ")}`) : null,
      ]).flat(),
      h(
        "div",
        { class: "actions" },
        saveBtn,
        h("button", { class: "small", onclick: () => (audio ? audio.play() : speakText(d.word, source)) }, "Pronounce"),
      ),
      h("div", { class: "muted small-text", style: "margin-top:8px" }, `Source: ${d.source}`),
    );
    if (settings.autoSaveWords) save().then(() => markSaved(saveBtn));
  } catch (e) {
    card.fail(e);
  }
}

async function lookupWiki(sel) {
  const card = lookupCard("Wikipedia", sel.text.length > 80 ? sel.text : null);
  try {
    const w = await explain(sel.text);
    card.done(
      w.thumbnail ? h("img", { class: "thumb", src: w.thumbnail, alt: "" }) : null,
      h("h3", {}, w.title),
      w.description ? h("div", { class: "muted small-text", style: "margin-bottom:6px" }, w.description) : null,
      h("div", {}, w.extract),
      h("div", { class: "actions" }, h("button", { class: "small", onclick: () => openExternal(w.url) }, "Open on Wikipedia")),
    );
  } catch (e) {
    card.fail(e);
  }
}

// ---------------------------------------------------------------------------
// Vocabulary & flashcards
// ---------------------------------------------------------------------------
function markSaved(btn) {
  btn.textContent = "Saved ✓";
  btn.disabled = true;
  btn.title = "In your Words list";
}
async function saveVocab({ word, definition = "", translation = "", sel }) {
  word = word.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!word) return;
  const key = word.toLowerCase();
  const same = (await db.all("vocab")).find((v) => v.bookId === state.book.id && v.word.toLowerCase() === key);
  if (same) {
    let changed = false;
    if (definition && !same.definition) (same.definition = definition), (changed = true);
    if (translation && !same.translation) (same.translation = translation), (changed = true);
    if (changed) {
      await db.put("vocab", same);
      renderVocab();
    }
    return;
  }
  const entry = {
    id: uid(),
    bookId: state.book.id,
    bookName: displayName(state.book),
    page: sel?.page || viewer.currentPageNumber,
    word,
    definition,
    translation,
    sentence: sentenceAround(sel?.page, sel?.text || word),
    createdAt: Date.now(),
    due: Date.now(),
    interval: 0,
  };
  await db.put("vocab", entry);
  toast(`“${word}” saved to Words`);
  renderVocab();
  if (!translation) {
    bookLanguage(sel)
      .then((source) => translateAll(word, source))
      .then(async (list) => {
        const t = joinTranslations(list);
        if (!t) return;
        entry.translation = t;
        await db.put("vocab", entry);
        renderVocab();
      })
      .catch(() => {});
  }
}

$("#auto-save-words").addEventListener("change", (e) => saveSettings({ autoSaveWords: e.target.checked }));
async function renderVocab() {
  $("#auto-save-words").checked = settings.autoSaveWords !== false;
  const el = $("#vocab-list");
  const items = (await db.all("vocab")).sort((a, b) => b.createdAt - a.createdAt);
  el.textContent = "";
  if (!items.length) {
    el.append(h("div", { class: "empty" }, "Words you save from Define or Translate appear here, ready to review or export to Anki."));
    return;
  }
  for (const v of items) {
    el.append(
      h(
        "div",
        {
          class: "list-item",
          title: v.bookId === state.book?.id ? "Go to page" : v.bookName,
          onclick: () => v.bookId === state.book?.id && linkService.goToPage(v.page),
        },
        h(
          "div",
          { class: "row" },
          h("strong", {}, v.word),
          h("span", { class: "tools" }, h("button", {
            class: "icon",
            title: "Delete",
            onclick: async (e) => {
              e.stopPropagation();
              await db.delete("vocab", v.id);
              renderVocab();
            },
          }, icon("trash"))),
        ),
        v.translation ? h("div", {}, v.translation) : null,
        v.definition ? h("div", { class: "snippet" }, v.definition) : null,
        v.sentence ? h("div", { class: "snippet", style: "font-style:italic" }, `“${v.sentence}”`) : null,
        h("div", { class: "page" }, `${v.bookName} · p. ${v.page}`),
      ),
    );
  }
}

function csvCell(s) {
  return `"${String(s ?? "").replace(/"/g, '""')}"`;
}
async function exportVocab() {
  const items = await db.all("vocab");
  if (!items.length) return toast("Your vocabulary list is empty.");
  const rows = items.map((v) =>
    [v.word, [v.translation, v.definition, v.sentence && `<i>${v.sentence}</i>`].filter(Boolean).join("<br>"), v.bookName].map(csvCell).join(","),
  );
  await saveTextFile("vocabulary.csv", "﻿" + rows.join("\n"));
}

// Simple spaced repetition: "Got it" pushes the card further out each time.
const review = { queue: [], cur: null };
async function startReview() {
  const all = await db.all("vocab");
  if (!all.length) return toast("Save some words first.");
  const now = Date.now();
  review.queue = all.filter((v) => (v.due || 0) <= now).sort(() => Math.random() - 0.5);
  if (!review.queue.length) return toast("No words are due for review.");
  $("#review-dialog").showModal();
  nextCard();
}
function nextCard() {
  review.cur = review.queue.shift();
  const card = $("#review-card");
  card.textContent = "";
  $("#review-reveal").hidden = false;
  $("#review-good").hidden = true;
  if (!review.cur) {
    card.append(h("div", { class: "word" }, "All done 🎉"), h("div", { class: "muted" }, "You reviewed every card that was due."));
    $("#review-reveal").hidden = true;
    return;
  }
  const v = review.cur;
  card.append(h("div", { class: "word" }, v.word), v.sentence ? h("div", { class: "muted" }, `“${v.sentence}”`) : null);
}
$("#review-reveal").onclick = () => {
  const v = review.cur;
  if (!v) return;
  $("#review-card").append(
    h("hr"),
    v.translation ? h("div", { style: "font-size:18px;font-weight:600" }, v.translation) : null,
    v.definition ? h("div", {}, v.definition) : null,
  );
  $("#review-reveal").hidden = true;
  $("#review-good").hidden = false;
};
$("#review-good").onclick = async () => {
  const v = review.cur;
  v.interval = v.interval ? Math.ceil(v.interval * 2.5) : 1;
  v.due = Date.now() + v.interval * 86400000;
  await db.put("vocab", v);
  nextCard();
};
$("#review-again").onclick = async () => {
  const v = review.cur;
  if (!v) return;
  v.interval = 0;
  v.due = Date.now() + 10 * 60000;
  await db.put("vocab", v);
  review.queue.push(v);
  nextCard();
};
$("#review-close").onclick = () => $("#review-dialog").close();
$("#btn-review").onclick = startReview;
$("#btn-export-vocab").onclick = exportVocab;

// ---------------------------------------------------------------------------
// Highlights & notes
// ---------------------------------------------------------------------------
const HL_COLORS = { yellow: "#ffd60a", green: "#34c759", blue: "#0a84ff", pink: "#ff378c" };

function createHighlight(color) {
  const sel = state.selection;
  if (!sel || !state.book) return;
  hideSelectionBar();
  const rects = [];
  const raw = [...sel.range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
  for (const r of raw) {
    // skip rectangles fully covered by another one (nested elements)
    if (raw.some((o) => o !== r && o.left <= r.left && o.right >= r.right && o.top <= r.top && o.bottom >= r.bottom && (o.width > r.width || o.height > r.height))) continue;
    const pageEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(".page");
    if (!pageEl) continue;
    const pb = pageEl.getBoundingClientRect();
    rects.push({
      p: +pageEl.dataset.pageNumber,
      x: (r.left - pb.left) / pb.width,
      y: (r.top - pb.top) / pb.height,
      w: r.width / pb.width,
      h: r.height / pb.height,
    });
  }
  if (!rects.length) return toast("Could not highlight this selection.");
  const hl = { id: uid(), bookId: state.book.id, page: Math.min(...rects.map((r) => r.p)), rects, text: sel.text, note: "", color, createdAt: Date.now() };
  state.highlights.push(hl);
  db.put("highlights", hl);
  getSelection().removeAllRanges();
  new Set(rects.map((r) => r.p)).forEach(drawHighlights);
  renderNotes();
}

function drawHighlights(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return;
  let layer = pv.div.querySelector(".hl-layer");
  if (!layer) {
    layer = h("div", { class: "hl-layer" });
    pv.div.append(layer);
  }
  layer.textContent = "";
  for (const hl of state.highlights) {
    for (const r of hl.rects) {
      if (r.p !== pageNumber) continue;
      layer.append(h("div", { class: `hl-${hl.color}`, style: `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%` }));
    }
  }
}
eventBus.on("textlayerrendered", ({ pageNumber }) => drawHighlights(pageNumber));
eventBus.on("pagerendered", ({ pageNumber }) => drawHighlights(pageNumber));

// ---------------------------------------------------------------------------
// Pen and notes on pages
// ---------------------------------------------------------------------------
// Positions are in page units: the page at 100% zoom, measured from its top left corner.
const SVG_NS = "http://www.w3.org/2000/svg";
const PEN_COLORS = { red: "#d93025", blue: "#1a73e8", green: "#188038", dark: "#202124" };
const NOTE_COLOR = "#e3a008";
const pen = { on: false, eraser: false, stroke: null, path: null, pv: null, erasing: null, undo: [] };
const sticky = { placing: false, editing: null };

function pageUnits(pv) {
  const vp = pv.viewport;
  return { W: vp.width / vp.scale, H: vp.height / vp.scale };
}
function pointOnPage(pv, e) {
  const r = pv.div.getBoundingClientRect();
  const { W, H } = pageUnits(pv);
  const x = ((e.clientX - r.left - pv.div.clientLeft) / pv.div.clientWidth) * W;
  const y = ((e.clientY - r.top - pv.div.clientTop) / pv.div.clientHeight) * H;
  return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
}
const pageViewAt = (el) => {
  const div = el?.closest?.(".page");
  return div ? viewer.getPageView(+div.dataset.pageNumber - 1) : null;
};

// A smooth line through the points [x0, y0, x1, y1, ...].
function strokePath(p) {
  if (p.length < 4) return `M${p[0]} ${p[1]}l0.01 0`;
  let d = `M${p[0]} ${p[1]}`;
  for (let i = 2; i < p.length - 2; i += 2) d += `Q${p[i]} ${p[i + 1]} ${(p[i] + p[i + 2]) / 2} ${(p[i + 1] + p[i + 3]) / 2}`;
  return `${d}L${p.at(-2)} ${p.at(-1)}`;
}
function inkPath(s) {
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", strokePath(s.points));
  path.setAttribute("class", `ink-${s.color}`);
  path.setAttribute("stroke-width", s.width);
  return path;
}
function inkLayer(pv, create) {
  let svg = pv.div.querySelector(".ink-layer");
  if (!svg && create) {
    svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "ink-layer");
    svg.setAttribute("preserveAspectRatio", "none");
    pv.div.append(svg);
  }
  if (svg) {
    const { W, H } = pageUnits(pv);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  }
  return svg;
}
function drawInk(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return;
  const strokes = state.ink.filter((s) => s.page === pageNumber);
  const svg = inkLayer(pv, strokes.length > 0);
  if (!svg) return;
  svg.textContent = "";
  for (const s of strokes) svg.append(inkPath(s));
}

function drawStickies(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return;
  const notes = state.stickies.filter((n) => n.page === pageNumber);
  let layer = pv.div.querySelector(".sticky-layer");
  if (!notes.length && !layer) return;
  if (!layer) pv.div.append((layer = h("div", { class: "sticky-layer" })));
  layer.textContent = "";
  const { W, H } = pageUnits(pv);
  for (const n of notes)
    layer.append(h("button", {
      class: "sticky",
      "data-id": n.id,
      title: n.text || "Empty note",
      "aria-label": `Note: ${n.text || "empty"}`,
      style: `left:${(n.x / W) * 100}%;top:${(n.y / H) * 100}%`,
      onclick: (e) => {
        e.stopPropagation();
        if (!pen.on) editSticky(n, e.currentTarget);
      },
    }, icon("note")));
}
function drawPageMarks(pageNumber) {
  drawInk(pageNumber);
  drawStickies(pageNumber);
}
eventBus.on("textlayerrendered", ({ pageNumber }) => drawPageMarks(pageNumber));
eventBus.on("pagerendered", ({ pageNumber }) => drawPageMarks(pageNumber));

// ---- Pen ----
function setPen(on) {
  pen.on = on;
  pen.eraser = false;
  app.classList.toggle("drawing", on);
  app.classList.remove("erasing");
  $("#draw-bar").hidden = !on;
  setMenuToggle("pen", on);
  if (on) {
    setSticky(false);
    hideSelectionBar();
    getSelection().removeAllRanges();
    updatePenBar();
  }
}
function updatePenBar() {
  if (!PEN_COLORS[settings.penColor]) saveSettings({ penColor: "red" });
  if (![1.2, 2.5, 5].includes(settings.penWidth)) saveSettings({ penWidth: 2.5 });
  $$("#pen-colors button").forEach((b) => b.classList.toggle("active", !pen.eraser && b.dataset.color === settings.penColor));
  $$("#pen-widths button").forEach((b) => b.classList.toggle("active", +b.dataset.w === settings.penWidth));
  $("#pen-eraser").classList.toggle("on", pen.eraser);
  app.classList.toggle("erasing", pen.eraser);
}
for (const [name, hex] of Object.entries(PEN_COLORS))
  $("#pen-colors").append(h("button", {
    "data-color": name,
    title: { red: "Red", blue: "Blue", green: "Green", dark: "Black" }[name],
    style: `background:${hex}`,
    onclick: () => {
      saveSettings({ penColor: name });
      pen.eraser = false;
      updatePenBar();
    },
  }));
$("#pen-widths").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-w]");
  if (!b) return;
  saveSettings({ penWidth: +b.dataset.w });
  pen.eraser = false;
  updatePenBar();
});
$("#pen-eraser").onclick = () => {
  pen.eraser = !pen.eraser;
  updatePenBar();
};
$("#pen-undo").onclick = () => undoInk();
$("#pen-done").onclick = () => setPen(false);
$$("#draw-bar button").forEach((b) => b.addEventListener("mousedown", (e) => e.preventDefault()));

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function nearStroke(s, x, y, r) {
  const p = s.points;
  if (p.length < 4) return Math.hypot(x - p[0], y - p[1]) <= r;
  for (let i = 0; i + 3 < p.length; i += 2) if (distToSegment(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= r) return true;
  return false;
}
function eraseAt(pv, e) {
  if (!pv) return;
  const [x, y] = pointOnPage(pv, e);
  const hit = state.ink.filter((s) => s.page === pv.id && nearStroke(s, x, y, Math.max(5, s.width * 1.5)));
  if (!hit.length) return;
  state.ink = state.ink.filter((s) => !hit.includes(s));
  for (const s of hit) {
    pen.undo.push({ removed: s });
    db.delete("ink", s.id);
  }
  drawInk(pv.id);
}
async function undoInk() {
  const last = pen.undo.pop();
  if (!last) return toast("Nothing to undo.");
  if (last.added) {
    state.ink = state.ink.filter((s) => s !== last.added);
    await db.delete("ink", last.added.id);
    drawInk(last.added.page);
  } else {
    state.ink.push(last.removed);
    await db.put("ink", last.removed);
    drawInk(last.removed.page);
  }
}

// Drawing, erasing and placing notes take the pointer before the page's text selection does.
container.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || (!pen.on && !sticky.placing)) return;
  const pv = pageViewAt(e.target);
  if (!pv || !state.book) return;
  e.preventDefault();
  e.stopPropagation();
  if (sticky.placing) {
    const [x, y] = pointOnPage(pv, e);
    const { W, H } = pageUnits(pv);
    const n = { id: uid(), bookId: state.book.id, page: pv.id, x: Math.min(x, W - 12), y: Math.min(y, H - 12), text: "", createdAt: Date.now() };
    state.stickies.push(n);
    setSticky(false);
    drawStickies(pv.id);
    editSticky(n);
    return;
  }
  container.setPointerCapture(e.pointerId);
  if (pen.eraser) {
    pen.erasing = pv;
    eraseAt(pv, e);
    return;
  }
  pen.pv = pv;
  pen.stroke = { id: uid(), bookId: state.book.id, page: pv.id, color: settings.penColor, width: settings.penWidth, points: pointOnPage(pv, e), createdAt: Date.now() };
  pen.path = inkPath(pen.stroke);
  inkLayer(pv, true).append(pen.path);
}, true);
container.addEventListener("pointermove", (e) => {
  if (pen.stroke) {
    const p = pen.stroke.points;
    const [x, y] = pointOnPage(pen.pv, e);
    if (Math.hypot(x - p.at(-2), y - p.at(-1)) < 0.8) return;
    p.push(x, y);
    pen.path.setAttribute("d", strokePath(p));
  } else if (pen.erasing && e.buttons) {
    eraseAt(pageViewAt(document.elementFromPoint(e.clientX, e.clientY)) || pen.erasing, e);
  }
}, true);
function endStroke() {
  pen.erasing = null;
  const s = pen.stroke;
  if (!s) return;
  pen.stroke = null;
  state.ink.push(s);
  pen.undo.push({ added: s });
  db.put("ink", s);
  state.lastActivity = Date.now();
}
container.addEventListener("pointerup", endStroke, true);
container.addEventListener("pointercancel", endStroke, true);

// ---- Notes on pages ----
function setSticky(on) {
  sticky.placing = on;
  app.classList.toggle("placing-note", on);
  setMenuToggle("sticky", on);
  if (on) {
    setPen(false);
    toast("Click on the page where the note should go. Esc cancels.", 4000);
  }
}
function editSticky(n, anchor) {
  if (sticky.editing && sticky.editing !== n) finishSticky();
  sticky.editing = n;
  const pop = $("#sticky-pop");
  $("#sticky-text").value = n.text || "";
  pop.hidden = false;
  const el = anchor || $(`.sticky[data-id="${n.id}"]`);
  const r = (el || container).getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, r.right + 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(innerHeight - pop.offsetHeight - 8, r.top))}px`;
  $("#sticky-text").focus();
}
async function finishSticky(remove = false) {
  const n = sticky.editing;
  if (!n) return;
  sticky.editing = null;
  $("#sticky-pop").hidden = true;
  n.text = $("#sticky-text").value.trim();
  if (remove || !n.text) {
    state.stickies = state.stickies.filter((s) => s !== n);
    await db.delete("stickies", n.id);
  } else {
    n.updatedAt = Date.now();
    await db.put("stickies", n);
  }
  drawStickies(n.page);
  renderNotes();
}
$("#sticky-done").onclick = () => finishSticky();
$("#sticky-delete").onclick = () => finishSticky(true);
$("#sticky-text").addEventListener("keydown", (e) => {
  if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
    e.preventDefault();
    e.stopPropagation();
    finishSticky();
  }
});
document.addEventListener("mousedown", (e) => {
  if (sticky.editing && !e.target.closest("#sticky-pop, .sticky")) finishSticky();
});
function jumpToSticky(n) {
  const pv = viewer.getPageView(n.page - 1);
  if (!pv) return;
  scrollToPagePoint(n.page, n.y / pageUnits(pv).H);
  setTimeout(() => {
    drawStickies(n.page);
    editSticky(n);
  }, 250);
}


function renderNotes() {
  const el = $("#notes-list");
  el.textContent = "";
  if (!state.highlights.length && !state.stickies.length) {
    el.append(h("div", { class: "empty" }, "Select text and choose Highlight to mark it. Press N to put a note on the page."));
    return;
  }
  const items = [
    ...state.highlights.map((hl) => ({ page: hl.page, y: hl.rects[0].y, hl })),
    ...state.stickies.map((n) => ({ page: n.page, y: n.y / 1000, note: n })),
  ].sort((a, b) => a.page - b.page || a.y - b.y);
  for (const { hl, note } of items) {
    if (note) {
      el.append(h("div", { class: "list-item", onclick: () => jumpToSticky(note) },
        h("div", { class: "row" }, h("span", { class: "page" }, h("span", { class: "chip", style: `background:${NOTE_COLOR}` }), `Page ${note.page}`), h("span", { class: "kind" }, "Note")),
        h("div", { class: "note" }, note.text)));
      continue;
    }
    el.append(
      h(
        "div",
        { class: "list-item", onclick: () => scrollToPagePoint(hl.page, hl.rects[0].y) },
        h(
          "div",
          { class: "row" },
          h("span", { class: "page" }, h("span", { class: "chip", style: `background:${HL_COLORS[hl.color]}` }), `Page ${hl.page}`),
          h("span", { class: "tools" }, h("button", {
            class: "icon",
            title: "Edit note",
            onclick: (e) => {
              e.stopPropagation();
              editNote(hl);
            },
          }, icon("pen"))),
        ),
        h("div", { class: "snippet" }, hl.text),
        hl.note ? h("div", { class: "note" }, hl.note) : null,
      ),
    );
  }
}

function editNote(hl) {
  const dlg = $("#note-dialog");
  $("#note-quote").textContent = hl.text;
  $("#note-text").value = hl.note || "";
  let color = hl.color;
  const colors = $("#note-colors");
  colors.textContent = "";
  for (const [name, hex] of Object.entries(HL_COLORS)) {
    const b = h("button", {
      type: "button",
      title: name,
      class: name === color ? "active" : "",
      style: `background:${hex}`,
      onclick: () => {
        color = name;
        $$("button", colors).forEach((x) => x.classList.toggle("active", x === b));
      },
    });
    colors.append(b);
  }
  dlg.returnValue = "";
  dlg.onclose = async () => {
    if (dlg.returnValue === "save") {
      hl.note = $("#note-text").value.trim();
      hl.color = color;
      await db.put("highlights", hl);
    } else if (dlg.returnValue === "delete") {
      await db.delete("highlights", hl.id);
      state.highlights = state.highlights.filter((x) => x !== hl);
    } else return;
    new Set(hl.rects.map((r) => r.p)).forEach(drawHighlights);
    renderNotes();
  };
  dlg.showModal();
}

// ---- Highlights into the PDF itself ----
// Writes a copy of the book with each highlight as a standard PDF highlight annotation (and its note
// as the annotation's comment), so Acrobat, Edge and other readers show them. pdf.js does the writing:
// it appends the new annotations to the original file without changing anything else in it.
$("#btn-save-pdf").onclick = () => saveHighlightsToPdf();

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function popupRect([px0, py0, px1, py1], [, , x1, y1]) {
  const w = Math.min(200, px1 - px0);
  const h = Math.min(90, py1 - py0);
  const left = Math.max(px0, Math.min(x1, px1 - w));
  const top = Math.max(py0 + h, Math.min(y1, py1));
  return [left, top - h, left + w, top];
}

async function highlightsPdf(bytes, highlights, ink = [], stickies = []) {
  const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
  try {
    let n = 0;
    for (const hl of highlights) {
      const byPage = new Map();
      for (const r of hl.rects) byPage.set(r.p, [...(byPage.get(r.p) || []), r]);
      for (const [p, rects] of byPage) {
        if (p < 1 || p > doc.numPages) continue;
        const pdfPage = await doc.getPage(p);
        const vp = pdfPage.getViewport({ scale: 1 });
        const quadPoints = [];
        const outlines = [];
        let box = [Infinity, Infinity, -Infinity, -Infinity];
        for (const r of rects) {
          // The rectangle as drawn on screen (fractions of the page), back to PDF coordinates.
          const [ax, ay] = vp.convertToPdfPoint(r.x * vp.width, r.y * vp.height);
          const [bx, by] = vp.convertToPdfPoint((r.x + r.w) * vp.width, (r.y + r.h) * vp.height);
          const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
          quadPoints.push(x0, y1, x1, y1, x0, y0, x1, y0);
          outlines.push([x0, y0, x1, y0, x1, y1, x0, y1]);
          box = [Math.min(box[0], x0), Math.min(box[1], y0), Math.max(box[2], x1), Math.max(box[3], y1)];
        }
        const note = hl.note && p === Math.min(...byPage.keys()) ? hl.note : "";
        doc.annotationStorage.setValue(`pdfjs_internal_editor_bc${hl.id}_${p}`, {
          annotationType: pdfjsLib.AnnotationEditorType.HIGHLIGHT,
          pageIndex: p - 1,
          color: hexRgb(HL_COLORS[hl.color] || HL_COLORS.yellow),
          opacity: 0.45,
          thickness: 12,
          rect: box,
          quadPoints,
          outlines,
          date: new Date(hl.createdAt || Date.now()),
          // Where readers open the note: beside the highlight, kept inside the page.
          ...(note ? { popup: { contents: note, rect: popupRect(pdfPage.view, box) } } : {}),
        });
        n++;
      }
    }
    // Pen marks: ink annotations, one per stroke. Positions are page units = the page at 100%, top left origin.
    const views = new Map();
    const viewOf = async (p) => {
      if (!views.has(p)) {
        const page = await doc.getPage(p);
        views.set(p, { vp: page.getViewport({ scale: 1 }), view: page.view });
      }
      return views.get(p);
    };
    const inkValue = (pageIndex, color, thickness, lines, extra = {}) => {
      const points = lines.map((pts) => pts);
      const flat = points.flat();
      const xs = flat.filter((_, i) => i % 2 === 0);
      const ys = flat.filter((_, i) => i % 2 === 1);
      return {
        annotationType: pdfjsLib.AnnotationEditorType.INK,
        pageIndex,
        color,
        thickness,
        opacity: 1,
        rect: [Math.min(...xs) - thickness, Math.min(...ys) - thickness, Math.max(...xs) + thickness, Math.max(...ys) + thickness],
        // pdf.js draws each line from groups of six numbers, the last two being the next point.
        paths: { lines: points.map((pts) => pts.flatMap((v, i) => (i % 2 ? [v] : [NaN, NaN, NaN, NaN, v]))), points },
        ...extra,
      };
    };
    let pens = 0;
    for (const s of ink) {
      if (s.page < 1 || s.page > doc.numPages) continue;
      const { vp } = await viewOf(s.page);
      const pts = [];
      for (let i = 0; i + 1 < s.points.length; i += 2) pts.push(...vp.convertToPdfPoint(s.points[i], s.points[i + 1]));
      if (pts.length === 2) pts.push(pts[0] + 0.1, pts[1]);
      doc.annotationStorage.setValue(`pdfjs_internal_editor_bci${s.id}`, inkValue(s.page - 1, hexRgb(PEN_COLORS[s.color] || PEN_COLORS.red), s.width, [pts], { date: new Date(s.createdAt || Date.now()) }));
      pens++;
    }
    // Notes on pages: a small note sign drawn in ink, carrying the note as its comment.
    let notes = 0;
    for (const nt of stickies) {
      if (!nt.text || nt.page < 1 || nt.page > doc.numPages) continue;
      const { vp, view } = await viewOf(nt.page);
      const [x, y] = vp.convertToPdfPoint(nt.x, nt.y);
      const z = 14;
      const box = [x, y - z, x + z, y];
      const lines = [
        [x, y - z, x + z, y - z, x + z, y, x, y, x, y - z],
        [x + 3, y - 5, x + z - 3, y - 5],
        [x + 3, y - 9, x + z - 3, y - 9],
      ];
      doc.annotationStorage.setValue(`pdfjs_internal_editor_bcn${nt.id}`, inkValue(nt.page - 1, hexRgb(NOTE_COLOR), 1.2, lines, {
        date: new Date(nt.updatedAt || nt.createdAt || Date.now()),
        popup: { contents: nt.text, rect: popupRect(view, box) },
      }));
      notes++;
    }
    return { data: await doc.saveDocument(), count: n, pens, notes };
  } finally {
    await doc.loadingTask.destroy();
  }
}

async function saveHighlightsToPdf() {
  if (!state.book) return;
  if (!state.highlights.length && !state.ink.length && !state.stickies.some((n) => n.text))
    return toast("Nothing to save yet: highlight some text, draw with the pen (P) or add a note (N) first.");
  const original = await readStoredPdf(state.book.id);
  if (!original) return toast("The book's file is missing. Open the PDF again (Ctrl+O), then try again.");
  let out;
  try {
    out = await highlightsPdf(new Uint8Array(original), state.highlights, state.ink, state.stickies);
  } catch (e) {
    console.error(e);
    return toast("Your highlights and notes could not be written into this PDF.");
  }
  const name = `${displayName(state.book).trim()} (highlights).pdf`;
  const blob = new Blob([out.data], { type: "application/pdf" });
  if (isDesktop()) {
    try {
      const dir = state.book.path ? state.book.path.replace(/[\\/][^\\/]*$/, "") : "";
      let path = await native.call("os.showSaveDialog", {
        title: "Save a copy with your highlights and notes",
        defaultPath: dir ? `${dir}\\${name}` : name,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!path) return;
      if (!/\.pdf$/i.test(path)) path += ".pdf";
      // Replacing the file you are reading would make every highlight show twice (once from the app, once from the file).
      if (state.book.path && path.replace(/\//g, "\\").toLowerCase() === state.book.path.replace(/\//g, "\\").toLowerCase()) {
        return toast("Save the copy under another name: this is the file you are reading.", 6000);
      }
      await native.call("filesystem.writeBinaryFile", { path, data: toBase64(out.data) });
      const parts = [[out.count, "highlight"], [out.pens, "pen mark"], [out.notes, "note"]].filter(([k]) => k).map(([k, w]) => `${k} ${w}${k === 1 ? "" : "s"}`);
      return toast(`Saved a copy with ${parts.join(", ").replace(/, ([^,]*)$/, " and $1")}.`);
    } catch (e) {
      console.warn("Native save failed, falling back to download", e);
    }
  }
  const a = h("a", { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

$("#btn-export-notes").onclick = () => {
  if (!state.highlights.length) return toast("No highlights to export yet.");
  const lines = [`# ${displayName(state.book)}`, "", `_Exported ${new Date().toLocaleString()}_`, ""];
  for (const hl of [...state.highlights].sort((a, b) => a.page - b.page)) {
    lines.push(`## Page ${hl.page}`, "", ...hl.text.split("\n").map((l) => `> ${l}`), "");
    if (hl.note) lines.push(hl.note, "");
  }
  saveTextFile(`${displayName(state.book)} - notes.md`, lines.join("\n"));
};

// ---------------------------------------------------------------------------
// Read aloud (offline, uses the voices installed in Windows)
// ---------------------------------------------------------------------------
// One reading session at a time: either the book (page by page from where you are) or a piece
// of text (a selection or a translation). `index` is the sentence being read in `list`.
const speech = { token: 0, reading: false, paused: false, mode: "book", page: 0, list: [], index: 0, lang: "en", stopPage: 0, stopTime: 0 };
const RATES = [0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

function sentences(text) {
  const parts = text.replace(/\s+/g, " ").match(/[^.!?…]+[.!?…]*["”’)]?\s*/g) || [];
  const out = [];
  for (let p of parts) {
    p = p.trim();
    while (p.length > 220) {
      const cut = p.lastIndexOf(" ", 220) > 0 ? p.lastIndexOf(" ", 220) : 220;
      out.push(p.slice(0, cut));
      p = p.slice(cut).trim();
    }
    if (p) out.push(p);
  }
  return out;
}

function pickVoice(lang) {
  const voices = speechSynthesis.getVoices();
  const chosen = voices.find((v) => v.voiceURI === settings.voice);
  if (chosen && chosen.lang.toLowerCase().startsWith(lang)) return chosen;
  return voices.find((v) => v.lang.toLowerCase().startsWith(lang) && v.localService) || voices.find((v) => v.lang.toLowerCase().startsWith(lang)) || null;
}

function utter(text, lang) {
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(lang);
    if (v) u.voice = v;
    u.lang = v?.lang || lang;
    u.rate = settings.rate;
    u.onend = () => resolve();
    u.onerror = (e) => resolve(e.error === "interrupted" || e.error === "canceled" ? "" : e.error || "failed");
    speechSynthesis.speak(u);
  });
}

// Read a piece of text (selection, translation, a word).
function speakText(text, lang) {
  stopSpeech();
  Object.assign(speech, { reading: true, mode: "text", page: 0, list: sentences(text), index: 0, lang });
  openSpeechBar();
  runSpeech();
}

// Read the book from the selection if there is one on screen, otherwise from the top of this page.
async function readAloud() {
  if (!state.pdf) return;
  stopSpeech();
  let page = viewer.currentPageNumber;
  let index = 0;
  const sel = state.selection;
  if (sel?.page && !$("#selection-bar").hidden) {
    page = sel.page;
    const list = sentences(await getPageText(page));
    const probe = sel.text.replace(/\s+/g, " ").trim().slice(0, 24).toLowerCase();
    const found = list.findIndex((x) => x.toLowerCase().includes(probe));
    if (found >= 0) index = found;
    hideSelectionBar();
  }
  Object.assign(speech, { reading: true, mode: "book", page, list: sentences(await getPageText(page)), index, lang: bookLang() });
  $("#btn-read").classList.add("on");
  openSpeechBar();
  applySleep();
  runSpeech();
}

// Speaks from speech.index on. Pausing, skipping or changing speed/voice cancels the running loop
// (the token changes) and starts a new one at the right sentence.
async function runSpeech() {
  const token = ++speech.token;
  speechSynthesis.cancel();
  speech.paused = false;
  while (token === speech.token) {
    if (speech.index >= speech.list.length) {
      if (speech.mode === "text" || speech.page >= state.pdf.numPages || (speech.stopPage && speech.page >= speech.stopPage)) return stopSpeech();
      speech.page++;
      speech.index = 0;
      speech.list = sentences(await getPageText(speech.page));
      if (token !== speech.token) return;
      continue;
    }
    if (speech.stopTime && Date.now() >= speech.stopTime) return stopSpeech();
    updateSpeechBar();
    markSpoken(true);
    state.lastActivity = Date.now();
    const failed = await utter(speech.list[speech.index], speech.lang);
    if (token !== speech.token) return;
    // Windows refused to speak (no voice, audio device gone...): stop here instead of racing through the book.
    if (failed) {
      stopSpeech();
      return toast(failed === "not-allowed" ? "Click Read aloud again to start." : "Windows could not read this aloud. Check that a voice is installed in Settings › Time & language › Speech.", 6000);
    }
    speech.index++;
  }
}

function pauseSpeech() {
  speech.token++;
  speech.paused = true;
  speechSynthesis.cancel();
  updateSpeechBar();
}
function togglePauseSpeech() {
  if (!speech.reading) return readAloud();
  speech.paused ? runSpeech() : pauseSpeech();
}

// Move by whole sentences, crossing into the next or previous page when needed.
async function skipSentence(dir) {
  if (!speech.reading) return;
  const token = ++speech.token; // stop the voice while we move
  speechSynthesis.cancel();
  let { page, index, list } = speech;
  index += dir;
  while (speech.mode === "book" && (index < 0 || index >= list.length)) {
    const next = page + (index < 0 ? -1 : 1);
    if (next < 1 || next > state.pdf.numPages) break;
    page = next;
    list = sentences(await getPageText(page));
    if (token !== speech.token) return;
    index = dir < 0 ? list.length - 1 : 0;
  }
  index = Math.max(0, Math.min(index, list.length - 1));
  Object.assign(speech, { page, list, index });
  if (speech.paused) {
    updateSpeechBar();
    markSpoken(true);
  } else runSpeech();
}

// "Stop after": the end of this page or chapter, or a number of minutes from now.
function applySleep() {
  const v = $("#sp-sleep").value;
  speech.stopPage = 0;
  speech.stopTime = 0;
  if (v === "page") speech.stopPage = speech.page;
  else if (v === "chapter") {
    const next = state.chapters.find((c) => c.page > speech.page);
    speech.stopPage = next ? next.page - 1 : state.pdf?.numPages || 0;
  } else if (+v) speech.stopTime = Date.now() + +v * 60000;
}

function fillSpeechControls() {
  const rate = $("#sp-rate");
  if (!rate.options.length) for (const r of RATES) rate.append(h("option", { value: r }, `${r}×`));
  rate.value = RATES.reduce((a, b) => (Math.abs(b - settings.rate) < Math.abs(a - settings.rate) ? b : a));
  const sel = $("#sp-voice");
  const lang = (speech.lang || "en").slice(0, 2);
  sel.textContent = "";
  sel.append(h("option", { value: "" }, "Automatic"));
  const voices = speechSynthesis.getVoices();
  const mine = voices.filter((v) => v.lang.toLowerCase().startsWith(lang));
  for (const v of mine.length ? mine : voices) sel.append(h("option", { value: v.voiceURI }, v.name.replace(/^Microsoft /, "").replace(/ - .*$/, "")));
  sel.value = [...sel.options].some((o) => o.value === settings.voice) ? settings.voice : "";
}

function openSpeechBar() {
  fillSpeechControls();
  $("#speech-bar").hidden = false;
  updateSpeechBar();
}

function updateSpeechBar() {
  const playing = !speech.paused;
  $("#sp-play").title = playing ? "Pause (Space)" : "Resume (Space)";
  $("#sp-play").setAttribute("aria-label", $("#sp-play").title);
  $("#sp-play use").setAttribute("href", playing ? "#i-pause" : "#i-play");
  $("#speech-where").textContent =
    speech.mode === "book" ? `Page ${speech.page} · ${Math.min(speech.index + 1, speech.list.length)} of ${speech.list.length}` : `Selection · ${speech.index + 1} of ${speech.list.length}`;
  $("#speech-label").textContent = speech.list[speech.index] || "";
  $("#speech-label").title = speech.list[speech.index] || "";
  $("#sp-sleep").closest("label").hidden = speech.mode !== "book";
}

function stopSpeech() {
  speech.token++;
  speech.reading = false;
  speech.paused = false;
  speechSynthesis.cancel();
  $("#speech-bar").hidden = true;
  $("#btn-read").classList.remove("on");
  markSpoken(false);
}

// ---- Follow along: the sentence being read is marked on the page and kept in view ----
// Where each character of the page text sits: the text is rebuilt from pdf.js's text items the same
// way the reader builds it (whitespace collapsed), so a sentence maps back to the items it came from.
const spokenGeom = { page: 0, text: "", at: [], items: [], view: null };
async function pageGeometry(n) {
  if (spokenGeom.page === n && spokenGeom.doc === state.pdf) return spokenGeom;
  const page = await state.pdf.getPage(n);
  const { items } = await page.getTextContent();
  let text = "";
  const at = []; // at[i] = [item, char in item] for text[i]
  items.forEach((it, i) => {
    const s = (it.str ?? "") + (it.hasEOL ? "\n" : "");
    for (let c = 0; c < s.length; c++) {
      if (/\s/.test(s[c])) {
        if (text.endsWith(" ")) continue;
        text += " ";
      } else text += s[c];
      at.push([i, c]);
    }
  });
  return Object.assign(spokenGeom, { page: n, doc: state.pdf, text, at, items, view: page.view });
}

// Boxes (as fractions of the page) around characters [from, to) of the page text.
function spokenBoxes(g, from, to) {
  const spans = new Map(); // item -> [first char, last char]
  for (let i = from; i < to; i++) {
    const [it, c] = g.at[i];
    if (!(g.items[it].str || "").trim()) continue;
    const s = spans.get(it);
    spans.set(it, s ? [s[0], c] : [c, c]);
  }
  const [x0, y0, x1, y1] = g.view;
  const W = x1 - x0;
  const H = y1 - y0;
  const boxes = [];
  for (const [it, [a, b]] of spans) {
    const { str, width, transform: t } = g.items[it];
    const fh = Math.hypot(t[2], t[3]) || g.items[it].height || 10;
    const len = str.length || 1;
    const sideways = Math.abs(t[1]) > 1e-3 || Math.abs(t[2]) > 1e-3;
    const left = t[4] + (sideways ? 0 : (width * a) / len);
    const right = t[4] + (sideways ? width : (width * Math.min(b + 1, len)) / len);
    const box = { x: (left - x0) / W, w: (right - left) / W, y: (y1 - (t[5] + fh * 0.9)) / H, h: (fh * 1.15) / H };
    // Join pieces of the same line so the mark has no gaps between words.
    const prev = boxes.at(-1);
    if (prev && Math.abs(prev.y - box.y) < box.h * 0.4 && box.x >= prev.x && box.x - (prev.x + prev.w) < box.h * 2) {
      prev.w = Math.max(prev.w, box.x + box.w - prev.x);
    } else boxes.push(box);
  }
  return boxes;
}

const spoken = { page: 0, boxes: [], userScroll: 0 };
function drawSpoken(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return null;
  let layer = pv.div.querySelector(".speak-layer");
  if (!layer) pv.div.append((layer = h("div", { class: "speak-layer" })));
  layer.textContent = "";
  if (spoken.page !== pageNumber) return null;
  for (const b of spoken.boxes) layer.append(h("div", { style: `left:${b.x * 100}%;top:${b.y * 100}%;width:${b.w * 100}%;height:${b.h * 100}%` }));
  return layer.firstChild;
}
eventBus.on("textlayerrendered", ({ pageNumber }) => pageNumber === spoken.page && drawSpoken(pageNumber));
eventBus.on("pagerendered", ({ pageNumber }) => pageNumber === spoken.page && drawSpoken(pageNumber));

// Mark the sentence being read; with `follow`, bring it into view unless you just scrolled away yourself.
async function markSpoken(follow) {
  const old = spoken.page;
  spoken.page = 0;
  spoken.boxes = [];
  if (old) drawSpoken(old);
  if (!speech.reading || speech.mode !== "book" || !state.pdf) return;
  const { page, index, list, token } = speech;
  const g = await pageGeometry(page);
  if (token !== speech.token || speech.page !== page || speech.index !== index) return; // moved on meanwhile
  // Find this sentence after the ones before it (the same words can appear twice on a page).
  let from = 0;
  for (let i = 0; i <= index; i++) {
    const at = g.text.indexOf(list[i], from);
    if (at < 0) {
      from = -1;
      break;
    }
    if (i === index) {
      spoken.boxes = spokenBoxes(g, at, at + list[i].length);
      spoken.page = page;
    }
    from = at + list[i].length;
  }
  const first = drawSpoken(page);
  if (!follow || Date.now() - spoken.userScroll < 5000) return;
  if (!first) {
    if (viewer.currentPageNumber !== page) viewer.currentPageNumber = page;
    return;
  }
  const r = first.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  const last = first.parentNode.lastChild.getBoundingClientRect();
  if (r.top >= box.top + 40 && last.bottom <= box.bottom - 60 && r.left >= box.left && r.right <= box.right) return;
  if (isFlip() && !viewer._getVisiblePages().ids.has(page)) {
    viewer.currentPageNumber = page;
    return requestAnimationFrame(() => markSpoken(true));
  }
  container.scrollTop += r.top - box.top - box.height / 3;
  if (r.left < box.left || r.right > box.right) container.scrollLeft += r.left - box.left - 40;
}
// Scrolling with the wheel or keys while listening pauses the following for a few seconds.
container.addEventListener("wheel", () => speech.reading && (spoken.userScroll = Date.now()), { passive: true });
container.addEventListener("pointerdown", (e) => speech.reading && e.target === container && (spoken.userScroll = Date.now()));

$("#btn-speech-stop").onclick = stopSpeech;
$("#btn-read").onclick = () => (speech.reading ? stopSpeech() : readAloud());
$("#sp-play").onclick = togglePauseSpeech;
$("#sp-prev").onclick = () => skipSentence(-1);
$("#sp-next").onclick = () => skipSentence(1);
$("#sp-rate").onchange = (e) => {
  saveSettings({ rate: +e.target.value });
  if (speech.reading && !speech.paused) runSpeech(); // say the current sentence again at the new speed
};
$("#sp-voice").onchange = (e) => {
  saveSettings({ voice: e.target.value });
  if (speech.reading && !speech.paused) runSpeech();
};
$("#sp-sleep").onchange = applySleep;
speechSynthesis.addEventListener?.("voiceschanged", () => speech.reading && fillSpeechControls());
// Buttons in the bar don't take the keyboard focus away from the book.
$$("#speech-bar button").forEach((b) => b.addEventListener("mousedown", (e) => e.preventDefault()));

// ---------------------------------------------------------------------------
// Reading ruler, auto-scroll, focus mode
// ---------------------------------------------------------------------------
const ruler = $("#ruler");
function setRuler(on) {
  saveSettings({ ruler: on });
  ruler.hidden = !on;
  setMenuToggle("ruler", on);
}
$("#reader").addEventListener("mousemove", (e) => {
  if (ruler.hidden) return;
  const r = $("#reader").getBoundingClientRect();
  const y = e.clientY - r.top;
  const band = Math.max(30, 26 * viewer.currentScale);
  ruler.querySelector(".top").style.height = `${Math.max(0, y - band / 2)}px`;
  ruler.querySelector(".bottom").style.height = `${Math.max(0, r.height - y - band / 2)}px`;
});
const auto = { on: false, paused: false, last: 0, acc: 0 };
function startAutoScroll() {
  auto.on = true;
  auto.paused = false;
  auto.last = performance.now();
  $("#autoscroll-bar").hidden = false;
  setMenuToggle("autoscroll", true);
  requestAnimationFrame(stepAutoScroll);
}
function stopAutoScroll() {
  auto.on = false;
  $("#autoscroll-bar").hidden = true;
  setMenuToggle("autoscroll", false);
}
function stepAutoScroll(t) {
  if (!auto.on) return;
  const dt = Math.min(0.1, (t - auto.last) / 1000);
  auto.last = t;
  if (!auto.paused) {
    auto.acc += dt * +$("#autoscroll-speed").value;
    const px = Math.floor(auto.acc);
    if (px) {
      const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 1;
      if (isFlip() && atBottom) {
        // Flip view: wait about one screen's worth of reading, then turn the page.
        auto.flipAcc = (auto.flipAcc || 0) + px;
        if (auto.flipAcc >= container.clientHeight) {
          auto.flipAcc = 0;
          flip(1);
        }
      } else container.scrollTop += px;
      auto.acc -= px;
      state.lastActivity = Date.now();
    }
  }
  requestAnimationFrame(stepAutoScroll);
}
$("#btn-autoscroll-stop").onclick = stopAutoScroll;
$("#autoscroll-speed").value = settings.autoScrollSpeed || 35;
$("#autoscroll-speed").oninput = (e) => saveSettings({ autoScrollSpeed: +e.target.value });

function toggleFocus(force) {
  const on = app.classList.toggle("focus", force);
  setMenuToggle("focus", on);
  if (on) toast("Focus mode. Press Esc or F to leave.");
}

// ---------------------------------------------------------------------------
// Themes & brightness
// ---------------------------------------------------------------------------
function applyTheme(name, rerender = true) {
  if (name !== "auto") name = themeName(name);
  saveSettings({ theme: name });
  const t = resolveTheme(name);
  document.documentElement.dataset.ui = t.ui;
  const colors = t.colors;
  if (JSON.stringify(viewer.pageColors) !== JSON.stringify(colors)) {
    viewer.pageColors = colors;
    if (state.pdf && rerender) {
      // Re-render pages with the new colors and come back to the same spot.
      state.restoring = true;
      state.pendingRestore = state.lastLocation;
      state.keepScale = String(viewer.currentScaleValue);
      state.showMarker = false;
      viewer.setDocument(state.pdf);
      resetThumbs();
      if (paneActive("pages")) buildThumbs();
    }
  }
  $$(".swatch").forEach((s) => s.classList.toggle("active", s.dataset.theme === name));
}

function buildThemePopover() {
  const wrap = $("#theme-swatches");
  for (const [key, t] of Object.entries(THEMES)) {
    const aa = h("span", { class: "aa", style: `background:${t.swatch[0]};color:${t.swatch[1]}` }, "Aa");
    if (key === "auto") aa.style.background = `linear-gradient(135deg, ${t.swatch[0]} 50%, ${t.swatch[1]} 50%)`;
    if (key === "auto") aa.style.color = "#888";
    wrap.append(h("button", { class: "swatch", "data-theme": key, onclick: () => applyTheme(key) }, aa, t.label));
  }
  const br = $("#brightness");
  br.value = settings.brightness;
  br.oninput = () => {
    saveSettings({ brightness: +br.value });
    applyBrightness();
  };
}
// Page layout: 0 = one page, 1 = two pages side by side. (The old "with cover" layout, 2, now
// shows as two pages.)
function applySpread(mode) {
  mode = +mode ? 1 : 0;
  const was = settings.spread || 0;
  saveSettings({ spread: mode, ...(mode ? { lastSpread: mode } : {}) });
  $$("#spread-modes button").forEach((b) => {
    const on = +b.dataset.spread === mode;
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on);
  });
  if (!state.pdf) return;
  const page = viewer.currentPageNumber;
  viewer.spreadMode = mode;
  // Fit the whole spread on screen in two-page mode; go back to fit width for one page.
  if (!!was !== !!mode) viewer.currentScaleValue = fitScale();
  viewer.currentPageNumber = page;
}
// Reading view: "scroll" (continuous) or "flip" (one page or spread at a time, like a book).
function applyView(view) {
  view = view === "flip" ? "flip" : "scroll";
  const changed = (settings.view || "scroll") !== view;
  saveSettings({ view });
  app.classList.toggle("flip", view === "flip");
  $$("#view-modes button").forEach((b) => {
    const on = b.dataset.view === view;
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on);
  });
  if (!state.pdf) return;
  const page = viewer.currentPageNumber;
  viewer.scrollMode = view === "flip" ? 3 : 0;
  if (changed) viewer.currentScaleValue = fitScale();
  viewer.currentPageNumber = page;
}
$("#view-modes").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-view]");
  if (b) applyView(b.dataset.view);
});

function flip(dir) {
  if (!state.pdf) return;
  dir > 0 ? viewer.nextPage() : viewer.previousPage();
}
$("#flip-prev").onclick = () => flip(-1);
$("#flip-next").onclick = () => flip(1);

// Mouse wheel / touchpad turns the page in flip view (after scrolling a zoomed-in page to its edge).
let flipWheel = 0;
let flipLockUntil = 0;
container.addEventListener(
  "wheel",
  (e) => {
    if (e.ctrlKey || !state.pdf || !isFlip()) return;
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    // A few pixels of leftover margin don't count as "more page to scroll".
    const atTop = container.scrollTop <= 40;
    const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 40;
    if ((dy > 0 && !atBottom) || (dy < 0 && !atTop)) {
      flipWheel = 0;
      return;
    }
    e.preventDefault();
    if (performance.now() < flipLockUntil) return;
    flipWheel += dy;
    if (Math.abs(flipWheel) >= 60) {
      flip(Math.sign(flipWheel));
      flipWheel = 0;
      flipLockUntil = performance.now() + 400;
    }
  },
  { passive: false },
);

$("#spread-modes").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-spread]");
  if (b) applySpread(b.dataset.spread);
});

function applyBrightness() {
  $("#dimmer").style.opacity = ((100 - settings.brightness) / 100) * 0.85;
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => settings.theme === "auto" && applyTheme("auto"));

// ---------------------------------------------------------------------------
// Popovers: Display (Aa) and More (⋯)
// ---------------------------------------------------------------------------
const POPOVERS = [
  ["#theme-pop", "#btn-theme"],
  ["#more-pop", "#btn-more"],
];
function closePopovers(except) {
  for (const [pop, btn] of POPOVERS) {
    if (pop === except) continue;
    $(pop).hidden = true;
    $(btn).classList.remove("on");
  }
}
function togglePopover(popSel, btnSel) {
  const pop = $(popSel);
  const btn = $(btnSel);
  closePopovers(popSel);
  if (!pop.hidden) {
    pop.hidden = true;
    btn.classList.remove("on");
    return;
  }
  pop.hidden = false;
  btn.classList.add("on");
  const r = btn.getBoundingClientRect();
  pop.style.top = `${r.bottom + 8}px`;
  // Opens toward the middle of the window: from the button's left edge on the left side, its right edge on the right.
  const left = r.left + r.width / 2 < innerWidth / 2 ? r.left : r.right - pop.offsetWidth;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, left))}px`;
}
for (const [pop, btn] of POPOVERS) $(btn).addEventListener("click", () => togglePopover(pop, btn));
document.addEventListener("mousedown", (e) => {
  for (const [pop, btn] of POPOVERS) {
    if (!$(pop).hidden && !$(pop).contains(e.target) && !e.target.closest(btn)) {
      $(pop).hidden = true;
      $(btn).classList.remove("on");
    }
  }
});

// Real full screen (no title bar or taskbar). Uses the desktop window when available.
async function toggleFullScreen() {
  let on;
  if (isDesktop()) {
    on = !(await native.call("window.isFullScreen").catch(() => false));
    await native.call(on ? "window.setFullScreen" : "window.exitFullScreen").catch(() => {});
  } else {
    on = !document.fullscreenElement;
    await (on ? document.documentElement.requestFullscreen() : document.exitFullscreen()).catch(() => {});
  }
  setMenuToggle("fullscreen", on);
}

function setMenuToggle(cmd, on) {
  $$(`#more-pop [data-cmd="${cmd}"], .tool-box [data-cmd="${cmd}"]`).forEach((b) => b.classList.toggle("on", on));
}
const COMMANDS = {
  open: () => pickFile(),
  ruler: () => setRuler(ruler.hidden),
  autoscroll: () => (auto.on ? stopAutoScroll() : startAutoScroll()),
  focus: () => toggleFocus(),
  shortcuts: () => $("#shortcuts-dialog").showModal(),
  settings: () => openSettings(),
  fullscreen: () => toggleFullScreen(),
  backup: () => backupLibrary(),
  ocr: () => openOcr(),
  restore: () => $("#backup-input").click(),
  backupFolder: () => chooseBackupFolder(),
  openBackupFolder: () => openBackupFolder(),
  backupNow: () => backupNow(),
  saveHighlights: () => saveHighlightsToPdf(),
  pen: () => setPen(!pen.on),
  sticky: () => setSticky(!sticky.placing),
};
$("#settings-form").addEventListener("click", (e) => {
  const cmd = e.target.closest("button[data-cmd]")?.dataset.cmd;
  if (cmd) COMMANDS[cmd]();
});
$$(".tool-box").forEach((box) =>
  box.addEventListener("click", (e) => {
    const cmd = e.target.closest("button[data-cmd]")?.dataset.cmd;
    if (cmd) COMMANDS[cmd]();
  }),
);
$("#more-pop").addEventListener("click", (e) => {
  const cmd = e.target.closest("button[data-cmd]")?.dataset.cmd;
  if (!cmd) return;
  closePopovers();
  COMMANDS[cmd]();
});

// ---------------------------------------------------------------------------
// Reading time & stats
// ---------------------------------------------------------------------------
const TICK = 15;
for (const ev of ["mousemove", "keydown", "wheel", "mousedown"]) addEventListener(ev, () => (state.lastActivity = Date.now()), { passive: true });
container.addEventListener("scroll", () => (state.lastActivity = Date.now()), { passive: true });

setInterval(async () => {
  if (!state.book || document.hidden) return;
  if (Date.now() - state.lastActivity > 120000) return; // idle for 2 minutes: don't count
  const day = (await db.get("stats", dayKey())) || { day: dayKey(), seconds: 0, pages: 0 };
  day.seconds += TICK;
  await db.put("stats", day);
  state.book.totalSeconds = (state.book.totalSeconds || 0) + TICK;
  saveNow();
  if (!app.classList.contains("hide-panel") && $('[data-pane="stats"]').classList.contains("active")) renderStats();
}, TICK * 1000);

async function renderStats() {
  const el = $("#stats");
  if (!state.book) return;
  const rows = new Map((await db.all("stats")).map((r) => [r.day, r]));
  const today = rows.get(dayKey()) || { seconds: 0, pages: 0 };
  const goal = settings.dailyGoalMinutes * 60;

  // streak: consecutive days with at least one minute of reading
  let streak = 0;
  const d = new Date();
  if (!((rows.get(dayKey(d))?.seconds || 0) >= 60)) d.setDate(d.getDate() - 1);
  while ((rows.get(dayKey(d))?.seconds || 0) >= 60) {
    streak++;
    d.setDate(d.getDate() - 1);
  }

  const b = state.book;
  const cur = viewer.currentPageNumber || 1;
  const left = Math.max(0, b.pages - cur);
  const seen = b.pagesSeen.length;
  const perPage = seen >= 3 && b.totalSeconds >= 120 ? b.totalSeconds / seen : null;
  const chapter = currentChapter(cur);
  const nextChapter = state.chapters.find((c) => c.page > cur);

  const week = [];
  for (let i = 6; i >= 0; i--) {
    const day = new Date();
    day.setDate(day.getDate() - i);
    week.push({ label: day.toLocaleDateString(undefined, { weekday: "narrow" }), sec: rows.get(dayKey(day))?.seconds || 0 });
  }
  const max = Math.max(goal, ...week.map((w) => w.sec));

  el.textContent = "";
  const row = (k, v) => [h("dt", {}, k), h("dd", {}, v)];
  const pctDone = Math.round((cur / b.pages) * 100);
  const goalPx = 20 + (goal / max) * 0.7 * 96;
  el.append(
    h("div", { class: "stats-head" }, "Today"),
    h("dl", { class: "facts" },
      row("Reading time", `${Math.floor(today.seconds / 60)} of ${settings.dailyGoalMinutes} min`),
      row("New pages", String(today.pages)),
      row("Days in a row", String(streak))),
    h("div", { class: "stats-head" }, "This book"),
    h("dl", { class: "facts" },
      row("Position", `Page ${cur} of ${b.pages} (${pctDone}%)`),
      row("Time spent", fmtDuration(b.totalSeconds || 0)),
      row("Left in book", perPage ? `about ${fmtDuration(left * perPage)}` : "after a few more pages"),
      chapter && nextChapter ? row("Left in chapter", perPage ? `about ${fmtDuration((nextChapter.page - cur) * perPage)}` : "–") : []),
    h("div", { class: "stats-head" }, "Last 7 days"),
    h("div", { class: "week" },
      h("div", { class: "goal-line", title: `Daily goal: ${settings.dailyGoalMinutes} min`, style: `bottom:${goalPx}px` }),
      week.map((w, i) =>
        h("div", { class: i === week.length - 1 ? "day today" : "day", title: fmtDuration(w.sec) }, h("div", { class: "col", style: `height:${(w.sec / max) * 70}%` }), w.label))),
  );
}
// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------
// The page you're on in a book (0 if it was never read).
const readTo = (b) => b.location?.pageNumber || (b.progress ? Math.max(1, Math.round(b.progress * b.pages)) : 0);

const LIBRARY_ORDER = {
  opened: (a, b) => (b.openedAt || 0) - (a.openedAt || 0),
  added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
  title: (a, b) => displayName(a).localeCompare(displayName(b), undefined, { numeric: true, sensitivity: "base" }),
  progress: (a, b) => (b.progress || 0) - (a.progress || 0) || LIBRARY_ORDER.opened(a, b),
};

// ---- Shelves: Reading and Finished, plus shelves of your own ----
const SHELF_VIEWS = {
  all: { label: "All", test: () => true },
  reading: { label: "Reading", test: (b) => !b.finishedAt && (b.progress || 0) > 0 },
  finished: { label: "Finished", test: (b) => !!b.finishedAt },
};
const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
function shelfNames(books) {
  return [...new Set([...(settings.shelves || []), ...books.flatMap((b) => b.shelves || [])])].sort(byName);
}
function inView(b, view) {
  if (view.startsWith("shelf:")) return (b.shelves || []).includes(view.slice(6));
  return (SHELF_VIEWS[view] || SHELF_VIEWS.all).test(b);
}
// Changes a book's details. The open book is changed in memory too, or its next save would undo this.
async function updateBook(id, patch) {
  const b = state.book?.id === id ? state.book : await db.get("books", id);
  if (!b) return;
  Object.assign(b, patch);
  await db.put("books", { ...b });
}
function askShelfName(question, value = "") {
  const name = (prompt(question, value) || "").replace(/\s+/g, " ").trim().slice(0, 40);
  return name || null;
}
async function newShelf(bookId) {
  const name = askShelfName("Name of the new shelf:");
  if (!name) return;
  saveSettings({ shelves: [...new Set([...(settings.shelves || []), name])] });
  if (bookId) {
    const b = await db.get("books", bookId);
    await updateBook(bookId, { shelves: [...new Set([...(b?.shelves || []), name])] });
  }
  renderLibrary();
}
async function renameShelf(old) {
  const name = askShelfName("New name for this shelf:", old);
  if (!name || name === old) return;
  for (const b of await db.all("books")) if ((b.shelves || []).includes(old)) await updateBook(b.id, { shelves: [...new Set(b.shelves.map((s) => (s === old ? name : s)))] });
  saveSettings({
    shelves: [...new Set((settings.shelves || []).map((s) => (s === old ? name : s)))],
    ...(settings.libraryShelf === `shelf:${old}` ? { libraryShelf: `shelf:${name}` } : {}),
  });
  renderLibrary();
}
async function deleteShelf(name) {
  if (!confirm(`Delete the shelf “${name}”?\nThe books on it stay in your library.`)) return;
  for (const b of await db.all("books")) if ((b.shelves || []).includes(name)) await updateBook(b.id, { shelves: b.shelves.filter((s) => s !== name) });
  saveSettings({ shelves: (settings.shelves || []).filter((s) => s !== name), ...(settings.libraryShelf === `shelf:${name}` ? { libraryShelf: "all" } : {}) });
  renderLibrary();
}
function renderShelfBar(all, names) {
  const bar = $("#shelf-bar");
  bar.textContent = "";
  bar.hidden = !all.length;
  const views = [...Object.keys(SHELF_VIEWS), ...names.map((s) => `shelf:${s}`)];
  if (!views.includes(settings.libraryShelf)) saveSettings({ libraryShelf: "all" });
  for (const v of views) {
    const mine = v.startsWith("shelf:");
    const name = mine ? v.slice(6) : SHELF_VIEWS[v].label;
    const btn = h("button", {
      class: v === settings.libraryShelf ? "active" : "",
      title: mine ? "Right-click to rename or delete this shelf" : null,
      onclick: () => {
        saveSettings({ libraryShelf: v });
        renderLibrary();
      },
    }, name, h("span", { class: "n" }, String(all.filter((b) => inView(b, v)).length)));
    if (mine)
      btn.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        showMenu(e.clientX, e.clientY, [
          { label: "Rename shelf…", action: () => renameShelf(name) },
          { label: "Delete shelf…", action: () => deleteShelf(name) },
        ]);
      });
    bar.append(btn);
  }
  bar.append(h("button", { class: "add", title: "Make a new shelf", onclick: () => newShelf() }, "+ New shelf"));
}
function openBookMenu(b, names, x, y) {
  const shelves = b.shelves || [];
  showMenu(x, y, [
    {
      label: b.finishedAt ? "Mark as not finished" : "Mark as finished",
      action: async () => {
        await updateBook(b.id, { finishedAt: b.finishedAt ? null : Date.now() });
        renderLibrary();
      },
    },
    "-",
    ...(names.length ? [{ header: true, label: "Shelves" }] : []),
    ...names.map((s) => ({
      label: s,
      on: shelves.includes(s),
      action: async () => {
        await updateBook(b.id, { shelves: shelves.includes(s) ? shelves.filter((x) => x !== s) : [...shelves, s] });
        renderLibrary();
      },
    })),
    { label: names.length ? "New shelf…" : "Put on a new shelf…", action: () => newShelf(b.id) },
    "-",
    {
      label: "Remove from library…",
      action: async () => {
        if (!confirm(`Remove “${displayName(b)}” from your library?\nIts highlights, notes, bookmarks and reading position are deleted too. The file on your disk is not touched.`)) return;
        await removeBook(b.id);
      },
    },
  ]);
}

// A small menu at the pointer (book cards, shelves).
function showMenu(x, y, items) {
  closeMenu();
  const menu = h("div", { class: "popover menu", id: "ctx-menu", role: "menu" });
  for (const it of items) {
    if (it === "-") menu.append(h("hr"));
    else if (it.header) menu.append(h("div", { class: "menu-label" }, it.label));
    else
      menu.append(h("button", {
        class: it.on ? "on" : "",
        role: "menuitem",
        onclick: () => {
          closeMenu();
          it.action();
        },
      }, it.label));
  }
  document.body.append(menu);
  menu.style.left = `${Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, x))}px`;
  menu.style.top = `${Math.max(8, Math.min(innerHeight - menu.offsetHeight - 8, y))}px`;
}
function closeMenu() {
  $("#ctx-menu")?.remove();
}
document.addEventListener("mousedown", (e) => !e.target.closest("#ctx-menu") && closeMenu());
document.addEventListener("keydown", (e) => e.key === "Escape" && closeMenu());
addEventListener("blur", closeMenu);

// ---- Search inside every book, and in your highlights and notes ----
// Each book's text is read once (in the background, the first time you search) and kept.
const fullText = { cache: new Map(), indexing: null, status: "" };
const PDF_OPTIONS = {
  cMapUrl: VENDOR + "cmaps/",
  cMapPacked: true,
  standardFontDataUrl: VENDOR + "standard_fonts/",
  wasmUrl: VENDOR + "wasm/",
  iccUrl: VENDOR + "iccs/",
  isEvalSupported: false,
};

async function bookPages(id) {
  if (fullText.cache.has(id)) return fullText.cache.get(id);
  const row = await db.get("texts", id);
  if (row) fullText.cache.set(id, row.pages);
  return row?.pages || null;
}

async function indexBook(book, progress) {
  const data = await readStoredPdf(book.id);
  if (!data) return null;
  const doc = await pdfjsLib.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(data) }).promise;
  try {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const tc = await (await doc.getPage(n)).getTextContent();
      pages.push(tc.items.map((i) => (i.str ?? "") + (i.hasEOL ? "\n" : "")).join("").replace(/\s+/g, " ").trim());
      if (n % 25 === 0) {
        progress(n, doc.numPages);
        await new Promise((r) => setTimeout(r, 0)); // keep the window responsive
      }
    }
    // Scanned pages: the words recognized earlier.
    for (const row of await db.byBook("ocr", book.id)) {
      if (!pages[row.page - 1] && row.lines?.length) pages[row.page - 1] = row.lines.map((l) => l.text ?? l).join(" ");
    }
    await db.put("texts", { id: book.id, pages, at: Date.now() });
    fullText.cache.set(book.id, pages);
    return pages;
  } finally {
    await doc.loadingTask.destroy();
  }
}

function indexLibrary(onChange) {
  return (fullText.indexing ||= (async () => {
    const have = new Set(await db.keys("texts"));
    const missing = (await db.all("books")).filter((b) => !have.has(b.id));
    for (const [i, b] of missing.entries()) {
      const which = missing.length > 1 ? ` (${i + 1} of ${missing.length})` : "";
      fullText.status = `Reading “${displayName(b)}” for search${which}…`;
      onChange();
      await indexBook(b, (n, total) => {
        fullText.status = `Reading “${displayName(b)}” for search${which}: page ${n} of ${total}`;
        onChange();
      }).catch((e) => console.warn("index", b.id, e));
    }
    fullText.status = "";
  })().finally(() => {
    fullText.indexing = null;
    onChange();
  }));
}

function snippet(text, at, len) {
  const from = Math.max(0, text.lastIndexOf(" ", Math.max(0, at - 70)) + 1);
  const to = Math.min(text.length, text.indexOf(" ", at + len + 90) > 0 ? text.indexOf(" ", at + len + 90) : text.length);
  return h("span", { class: "snippet" }, from > 0 ? "…" : "", text.slice(from, at), h("mark", {}, text.slice(at, at + len)), text.slice(at + len, to), to < text.length ? "…" : "");
}

let searchToken = 0;
async function searchEverything(query) {
  const box = $("#library-results");
  const token = ++searchToken;
  const q = query.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  if (q.length < 3) {
    box.hidden = true;
    box.textContent = "";
    return;
  }
  const books = new Map((await db.all("books")).map((b) => [b.id, b]));
  // Inside the books
  const found = [];
  let missing = 0;
  for (const b of books.values()) {
    const pages = await bookPages(b.id);
    if (token !== searchToken) return;
    if (!pages) {
      missing++;
      continue;
    }
    let count = 0;
    const first = [];
    pages.forEach((t, i) => {
      const low = t.toLocaleLowerCase();
      for (let at = low.indexOf(q); at >= 0; at = low.indexOf(q, at + q.length)) {
        count++;
        if (first.length < 4) first.push({ page: i + 1, text: t, at });
      }
    });
    if (count) found.push({ book: b, count, first });
  }
  // Highlights, notes on highlights and notes on pages
  const notes = [];
  for (const hl of await db.all("highlights")) {
    for (const [kind, t] of [["Highlight", hl.text || ""], ["Note", hl.note || ""]]) {
      const at = t.toLocaleLowerCase().indexOf(q);
      if (at >= 0 && books.has(hl.bookId)) notes.push({ book: books.get(hl.bookId), page: hl.page, kind, text: t, at, fy: hl.rects?.[0]?.y });
    }
  }
  for (const n of await db.all("stickies")) {
    const at = (n.text || "").toLocaleLowerCase().indexOf(q);
    if (at >= 0 && books.has(n.bookId)) notes.push({ book: books.get(n.bookId), page: n.page, kind: "Note on page", text: n.text, at });
  }
  if (token !== searchToken) return;

  box.textContent = "";
  box.hidden = false;
  const status = h("div", { class: "search-status" });
  const showStatus = () => {
    status.textContent = fullText.status || (missing ? `${missing} book${missing === 1 ? " is" : "s are"} not ready for search yet.` : "");
    status.hidden = !status.textContent;
  };
  box.append(h("h2", {}, "Inside your books"), status);
  if (!found.length) box.append(h("div", { class: "search-status" }, missing ? "Nothing found so far." : "Nothing found inside your books."));
  for (const { book, count, first } of found.sort((a, b) => b.count - a.count)) {
    box.append(
      h("div", { class: "result-book" },
        h("div", { class: "result-head" }, displayName(book), h("span", { class: "muted" }, `${count} ${count === 1 ? "match" : "matches"}`)),
        first.map((r) => h("button", { class: "result-row", onclick: () => openAt(book.id, r.page, { query: q }) }, h("span", { class: "where" }, `Page ${r.page}`), snippet(r.text, r.at, q.length))),
        count > first.length ? h("button", { class: "result-more", onclick: () => openAt(book.id, first[0].page, { query: q }) }, `Show all ${count} in the book`) : null,
      ),
    );
  }
  if (notes.length) {
    box.append(h("h2", {}, "In your highlights and notes"));
    for (const n of notes.slice(0, 60))
      box.append(h("button", { class: "result-row", onclick: () => openAt(n.book.id, n.page, { fy: n.fy }) },
        h("span", { class: "where", title: displayName(n.book) }, `${displayName(n.book)} · p. ${n.page}`), snippet(n.text, n.at, q.length)));
  }
  if (found.length || notes.length) $("#library-nomatch").hidden = true;
  showStatus();
  // Books not read yet: read them now, then search again.
  if (missing && !fullText.indexing)
    indexLibrary(() => token === searchToken && showStatus()).then(() => token === searchToken && searchEverything(query));
  else if (fullText.indexing) {
    const timer = setInterval(() => (token === searchToken ? showStatus() : clearInterval(timer)), 500);
    fullText.indexing.then(() => {
      clearInterval(timer);
      if (token === searchToken) searchEverything(query);
    });
  }
}

// Opens a book at a page (from a search result), optionally searching for the words there.
async function openAt(bookId, page, { query, fy } = {}) {
  if (state.book?.id === bookId && state.pdf) {
    app.classList.remove("show-library");
    goToFound(page, query, fy);
    return;
  }
  state.jump = { page, query, fy };
  await openBookById(bookId);
}
function goToFound(page, query, fy) {
  if (fy != null) scrollToPagePoint(page, fy);
  else viewer.currentPageNumber = page;
  if (query) {
    searchInput.value = query;
    openSearch();
    setTimeout(() => find(false), 50);
  }
}

// ---------------------------------------------------------------------------
// Adding books without opening them (used by "Find books" and the Desktop/Downloads helper)
// ---------------------------------------------------------------------------
const bookKey = (name, size) => `${name}|${size}|`.toLowerCase();
async function findBookByFile(name, size) {
  const key = bookKey(name, size);
  return (await db.all("books")).find((b) => b.id.toLowerCase().startsWith(key)) || null;
}

// Puts a PDF or EPUB file in the library (with its cover and page count) without opening it.
async function addToLibrary(path, extra = {}) {
  const file = await readPathAsFile(path);
  const existing = await findBookByFile(file.name, file.size);
  if (existing) return existing;
  const id = `${file.name}|${file.size}|${file.lastModified}`;
  const book = { ...newBookRecord(id, file, path), ...extra };
  let data;
  if (isEpub(file)) {
    const out = await epubToPdf(file, (s) => toast(s, 120000));
    data = out.bytes;
    Object.assign(book, { format: "epub", toc: out.toc, ...(out.title ? { title: out.title } : {}), ...(out.author ? { author: out.author } : {}) });
    await db.put("files", { id, blob: new Blob([data], { type: "application/pdf" }) });
  } else {
    data = new Uint8Array(await file.arrayBuffer());
    await db.put("files", { id, blob: file });
  }
  const pdf = await pdfjsLib.getDocument({ ...PDF_OPTIONS, data }).promise; // a fresh copy: pdf.js may keep it
  book.pages = pdf.numPages;
  await db.put("books", book);
  await makeCover(pdf, book);
  pdf.loadingTask?.destroy?.();
  return book;
}

// ---------------------------------------------------------------------------
// Find books: free, legal books (copyright ended) from Standard Ebooks and Project Gutenberg,
// downloaded into your Downloads folder and added to the library.
// ---------------------------------------------------------------------------
const SE = "https://standardebooks.org";
const finder = { busy: new Set(), seq: 0 };

async function searchStandardEbooks(q) {
  const res = await fetch(`${SE}/ebooks?query=${encodeURIComponent(q)}&per-page=24`);
  if (!res.ok) throw new Error(`Standard Ebooks: ${res.status}`);
  const doc = new DOMParser().parseFromString(await res.text(), "text/html");
  return [...doc.querySelectorAll('li[typeof="schema:Book"]')].map((li) => {
    const about = li.getAttribute("about") || "";
    return {
      key: `se:${about}`,
      source: "Standard Ebooks",
      title: li.querySelector('p:not(.author) [property="schema:name"]')?.textContent.trim() || about.split("/").pop(),
      author: [...li.querySelectorAll('.author [property="schema:name"]')].map((s) => s.textContent.trim()).join(", "),
      cover: null, // their pictures can't be shown outside their site; a title cover is drawn instead
      lang: "en",
      page: `${SE}${about}`,
      // Their files are named after the book's address: /ebooks/a/b/c -> a_b_c.epub
      epub: `${SE}${about}/downloads/${about.replace(/^\/ebooks\//, "").split("/").join("_")}.epub`,
    };
  });
}

async function searchGutenberg(q, lang) {
  // Gutenberg's own catalogue search ("l.fr" keeps one language), most downloaded first.
  const res = await fetch(`https://www.gutenberg.org/ebooks/search.opds/?query=${encodeURIComponent(lang ? `${q} l.${lang}` : q)}`);
  if (!res.ok) throw new Error(`Project Gutenberg: ${res.status}`);
  const doc = new DOMParser().parseFromString(await res.text(), "application/xml");
  return [...doc.getElementsByTagName("entry")]
    .map((e) => ({ id: (e.getElementsByTagName("id")[0]?.textContent || "").match(/\/ebooks\/(\d+)\.opds$/)?.[1], e }))
    .filter((x) => x.id)
    .map(({ id, e }) => ({
      key: `pg:${id}`,
      source: "Project Gutenberg",
      title: (e.getElementsByTagName("title")[0]?.textContent || "").replace(/\s*\((English|French|Spanish|German|Italian|Portuguese|Arabic)\)$/, "").trim(),
      author: (e.getElementsByTagName("content")[0]?.textContent.trim() || "").replace(/^\d[\d,]* downloads?$/i, ""),
      cover: `https://www.gutenberg.org/cache/epub/${id}/pg${id}.cover.medium.jpg`,
      lang: lang || "",
      page: `https://www.gutenberg.org/ebooks/${id}`,
      epub: `https://www.gutenberg.org/ebooks/${id}.epub3.images`,
    }));
}

// Internet Archive: scanned books that are free to download (old enough to be out of copyright,
// or shared under an open licence). Books it only lends are left out.
const IA = "https://archive.org";
const IA_LANGS = { en: "eng OR English", fr: "fre OR fra OR French", es: "spa OR Spanish", de: "ger OR deu OR German", it: "ita OR Italian", pt: "por OR Portuguese", ar: "ara OR Arabic" };
const IA_LANG_NAMES = { eng: "en", english: "en", fre: "fr", fra: "fr", french: "fr", spa: "es", spanish: "es", ger: "de", deu: "de", german: "de", ita: "it", italian: "it", por: "pt", portuguese: "pt", ara: "ar", arabic: "ar" };
// "Dickens, Charles, 1812-1870" -> "Charles Dickens"
const iaPerson = (name) => {
  const parts = String(name).split(",").map((x) => x.trim()).filter((x) => x && !/^\d|^ca\.|\d{3,}/.test(x));
  return parts.length >= 2 ? `${parts[1]} ${parts[0]}` : parts[0] || "";
};
async function searchInternetArchive(q, lang) {
  const words = q.replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim();
  if (!words) return [];
  const query = [
    "mediatype:texts",
    `(title:(${words}) OR creator:(${words}))`,
    "-access-restricted-item:true",
    "-collection:(inlibrary OR printdisabled)",
    "(year:[* TO 1930] OR licenseurl:*creativecommons* OR licenseurl:*publicdomain*)",
    lang && IA_LANGS[lang] ? `language:(${IA_LANGS[lang]})` : "",
  ].filter(Boolean).join(" AND ");
  const fields = ["identifier", "title", "creator", "language", "year"].map((f) => `fl[]=${f}`).join("&");
  const res = await fetch(`${IA}/advancedsearch.php?q=${encodeURIComponent(query)}&${fields}&sort[]=downloads+desc&rows=24&output=json`);
  if (!res.ok) throw new Error(`Internet Archive: ${res.status}`);
  const docs = (await res.json()).response?.docs || [];
  return docs.map((d) => {
    const creators = [].concat(d.creator || []);
    const language = String([].concat(d.language || [])[0] || "").toLowerCase();
    return {
      key: `ia:${d.identifier}`,
      source: "Internet Archive",
      ia: d.identifier,
      title: [].concat(d.title || d.identifier)[0],
      author: creators.slice(0, 2).map(iaPerson).filter(Boolean).join(", "),
      cover: `${IA}/services/img/${encodeURIComponent(d.identifier)}`,
      lang: IA_LANG_NAMES[language] || "",
      year: d.year || "",
      page: `${IA}/details/${encodeURIComponent(d.identifier)}`,
    };
  });
}
// The file to download from an Internet Archive item: its PDF with text (best in this reader),
// another PDF, or its EPUB.
async function internetArchiveFile(id) {
  const res = await fetch(`${IA}/metadata/${encodeURIComponent(id)}/files`);
  if (!res.ok) throw new Error(`Internet Archive: ${res.status}`);
  const files = ((await res.json()).result || []).filter((f) => !f.private && f.name && !f.name.includes("/"));
  const pick =
    files.find((f) => f.format === "Text PDF") ||
    files.find((f) => /\.pdf$/i.test(f.name) && !/_bw\.pdf$/i.test(f.name)) ||
    files.find((f) => /\.pdf$/i.test(f.name)) ||
    files.find((f) => /\.epub$/i.test(f.name));
  if (!pick) throw new Error("This item has no PDF or EPUB to download.");
  return { url: `${IA}/download/${encodeURIComponent(id)}/${encodeURIComponent(pick.name)}`, ext: /\.epub$/i.test(pick.name) ? "epub" : "pdf" };
}

// ---------------------------------------------------------------------------
// Book sources you control (Find books › Sources…)
//   builtin : Standard Ebooks, Project Gutenberg, Internet Archive (can be turned off, not removed)
//   opds    : any book catalogue in the OPDS format (the standard many free libraries publish);
//             its books appear in Find books with an Add button
//   web     : any website's search page; its button opens the site in your browser
// ---------------------------------------------------------------------------
const BUILTIN_SOURCES = [
  { id: "se", name: "Standard Ebooks", kind: "builtin", on: true, note: "Carefully edited classics (English)." },
  { id: "pg", name: "Project Gutenberg", kind: "builtin", on: true, note: "75,000+ public-domain books, many languages." },
  { id: "ia", name: "Internet Archive", kind: "builtin", on: true, note: "Scanned old books, free to download." },
];
const DEFAULT_WEB = { id: "web-google", name: "Google", kind: "web", on: true, url: "https://www.google.com/search?q={query} ebook" };

function findSources() {
  let list = Array.isArray(settings.findSources) ? settings.findSources.map((s) => ({ ...s })) : [...BUILTIN_SOURCES.map((s) => ({ ...s })), { ...DEFAULT_WEB }];
  for (const b of BUILTIN_SOURCES) if (!list.some((s) => s.id === b.id)) list.push({ ...b });
  // Built-ins keep their own name and description.
  list = list.map((s) => (s.kind === "builtin" ? { ...BUILTIN_SOURCES.find((b) => b.id === s.id), on: s.on !== false } : s));
  return list.filter((s) => s.kind !== "builtin" || BUILTIN_SOURCES.some((b) => b.id === s.id));
}
const saveSources = (list) => saveSettings({ findSources: list.map(({ note, ...s }) => s) });

// Text from the web. Many catalogues don't allow pages to read them directly (CORS), so the
// desktop app falls back to Windows' own curl for those.
async function fetchText(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw Object.assign(new Error(`The site answered ${res.status}.`), { http: true });
    return await res.text();
  } catch (e) {
    if (e.http) throw e;
    if (!isDesktop()) throw new Error("The site didn't answer, or doesn't let apps read it.");
    checkUrl(url);
    const temp = String(await native.call("os.getPath", { name: "temp" })).replace(/[\\/]+$/, "");
    const out = `${temp}/bc-fetch-${Date.now().toString(36)}.txt`;
    const res = await spawn(`curl.exe -L -f -s -S --max-time 25 -A "BookCompanion/1.0" -o "${winPath(out)}" "${url}"`, temp, 30000, "The site took too long to answer.");
    try {
      if (res.code !== 0) throw new Error(res.err.trim().split(/\r?\n/)[0] || "The site did not answer.");
      return await native.call("filesystem.readFile", { path: out });
    } finally {
      native.call("filesystem.remove", { path: out }).catch(() => {});
    }
  }
}
// Addresses are passed to curl inside quotes: only plain web addresses are allowed.
function checkUrl(url) {
  if (!/^https?:\/\/[^\s"'`^|<>\\]+$/i.test(url)) throw new Error("That address can't be used (only plain http/https addresses).");
  return url;
}
const fillQuery = (template, q) =>
  template.replace(/\{(searchTerms|query)\??\}/g, encodeURIComponent(q)).replace(/\{[a-zA-Z:]+\?\}/g, "").replace(/ /g, "%20");

// Where to search a catalogue: the address itself if it has {query}, else the search address
// the catalogue advertises (directly, or through an OpenSearch description).
async function opdsTemplate(src) {
  if (/\{(searchTerms|query)\??\}/.test(src.url)) return src.url;
  if (src.template) return src.template;
  const doc = new DOMParser().parseFromString(await fetchText(src.url), "application/xml");
  const links = [...doc.getElementsByTagName("link")].filter((l) => l.getAttribute("rel") === "search");
  let template = null;
  for (const l of links) {
    const href = new URL(l.getAttribute("href"), src.url).href;
    if (/\{searchTerms\??\}/.test(decodeURIComponent(href))) {
      template = decodeURIComponent(href);
      break;
    }
    if (/opensearchdescription/.test(l.getAttribute("type") || "")) {
      try {
        const osd = new DOMParser().parseFromString(await fetchText(href), "application/xml");
        const u = [...osd.getElementsByTagName("Url")].find((x) => /atom|opds/.test(x.getAttribute("type") || "")) || osd.getElementsByTagName("Url")[0];
        if (u) template = new URL(u.getAttribute("template"), href).href.replace(/%7B/gi, "{").replace(/%7D/gi, "}");
      } catch {}
      if (template) break;
    }
  }
  if (!template) throw new Error(`${src.name}: no search found. Paste its search address with {query} where the words go.`);
  src.template = template;
  saveSources(findSources().map((s) => (s.id === src.id ? { ...s, template } : s)));
  return template;
}

const OPDS_ACQ = /^http:\/\/opds-spec\.org\/acquisition(\/open-access)?$|^enclosure$/;
function opdsLinks(el, base) {
  const out = { epub: null, pdf: null, cover: null, page: null, detail: null };
  for (const l of [...el.children].filter((c) => c.localName === "link")) {
    const rel = l.getAttribute("rel") || "";
    const type = l.getAttribute("type") || "";
    const href = l.getAttribute("href");
    if (!href) continue;
    const url = new URL(href, base).href;
    if (OPDS_ACQ.test(rel) || (rel.startsWith("http://opds-spec.org/acquisition") && !/borrow|buy|subscribe|sample/.test(rel))) {
      if (/epub/.test(type)) {
        // The richest EPUB (with pictures) first.
        if (!out.epub || (/noimages/.test(out.epub) && !/noimages/.test(url))) out.epub = url;
      } else if (/pdf/.test(type) && !out.pdf) out.pdf = url;
    } else if (/opds-spec\.org\/image(\/thumbnail)?$|^http:\/\/opds-spec\.org\/cover/.test(rel) && /^image\//.test(type || "image/")) {
      if (!out.cover || /thumbnail/.test(rel) === false) out.cover = url;
    } else if (rel === "alternate" && /html/.test(type)) out.page ||= url;
    else if ((rel === "subsection" || rel === "alternate" || rel === "related" || !rel) && /atom|opds/.test(type) && !/search|\?query=/.test(url)) out.detail ||= url;
  }
  return out;
}
function parseOpds(xml, base) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("That address didn't return a book catalogue (OPDS).");
  return [...doc.getElementsByTagName("entry")].map((e) => {
    const text = (tag) => [...e.children].find((c) => c.localName === tag)?.textContent.replace(/\s+/g, " ").trim() || "";
    const authors = [...e.children].filter((c) => c.localName === "author").map((a) => [...a.children].find((c) => c.localName === "name")?.textContent.trim()).filter(Boolean);
    const lang = [...e.getElementsByTagNameNS("*", "language")][0]?.textContent.trim().slice(0, 2).toLowerCase() || "";
    return { id: text("id") || text("title"), title: text("title"), author: authors.join(", ") || (text("content").length < 80 ? text("content") : ""), lang, ...opdsLinks(e, base) };
  });
}

async function searchOpds(src, q) {
  const url = checkUrl(fillQuery(await opdsTemplate(src), q));
  const entries = parseOpds(await fetchText(url), url);
  return entries
    .filter((e) => e.title && (e.epub || e.pdf || e.detail))
    .slice(0, 30)
    .map((e) => ({
      key: `opds:${src.id}:${e.id}`,
      source: src.name,
      title: e.title,
      author: e.author.replace(/^\d[\d,]* downloads?$/i, ""),
      cover: e.cover,
      lang: e.lang,
      page: e.page || e.detail || url,
      ...(e.epub ? { epub: e.epub } : {}),
      ...(e.pdf && !e.epub ? { pdf: e.pdf } : {}),
      ...(!e.epub && !e.pdf ? { detail: e.detail } : {}),
    }));
}
// A catalogue result that only points to the book's own page: read that page for the file.
async function opdsResolve(b) {
  const xml = await fetchText(checkUrl(b.detail));
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const root = doc.documentElement;
  const found = opdsLinks(root, b.detail);
  for (const e of parseOpds(xml, b.detail)) {
    if (found.epub || found.pdf) break;
    Object.assign(found, { epub: e.epub, pdf: e.pdf });
  }
  if (found.epub) return { url: found.epub, ext: "epub" };
  if (found.pdf) return { url: found.pdf, ext: "pdf" };
  throw new Error("No free EPUB or PDF was found for this book.");
}

// Where downloaded books are saved.
async function findFolder() {
  if (settings.findFolder) return settings.findFolder.replace(/[\\/]+$/, "");
  return String(await native.call("os.getPath", { name: "downloads" })).replace(/[\\/]+$/, "");
}

// ----- The Sources window -----
const KIND_LABEL = { builtin: "Built in", opds: "Catalogue", web: "Website" };
let editingSource = null;
function openSourcesDialog() {
  editingSource = null;
  renderSourcesDialog();
  $("#sources-dialog").showModal();
}
function renderSourcesDialog() {
  const dlg = $("#sources-dialog");
  const list = findSources();
  const rows = $("#sources-list");
  rows.textContent = "";
  list.forEach((s, i) => {
    const move = (d) => {
      const next = findSources();
      const [it] = next.splice(i, 1);
      next.splice(i + d, 0, it);
      saveSources(next);
      renderSourcesDialog();
    };
    rows.append(
      h("div", { class: `source-row${s.on === false ? " off" : ""}` },
        h("input", {
          type: "checkbox",
          title: s.on === false ? "Turned off" : "Turned on",
          "aria-label": `Use ${s.name}`,
          ...(s.on !== false ? { checked: true } : {}),
          onchange: (e) => {
            saveSources(findSources().map((x) => (x.id === s.id ? { ...x, on: e.target.checked } : x)));
            renderSourcesDialog();
          },
        }),
        h("div", { class: "src-main" },
          h("div", {}, h("strong", {}, s.name), " ", h("span", { class: "kind" }, KIND_LABEL[s.kind])),
          h("div", { class: "muted src-url", title: s.url || "" }, s.note || s.url || ""),
          sourceHealth.has(s.id)
            ? h("div", { class: `src-health ${sourceHealth.get(s.id).ok ? "ok" : "bad"}` },
                sourceHealth.get(s.id).ok ? `Last search: worked (${sourceHealth.get(s.id).n} books)` : `Last search: failed — ${sourceHealth.get(s.id).msg}`)
            : ""),
        h("button", { type: "button", class: "icon small", title: "Move up", disabled: i === 0, onclick: () => move(-1) }, "↑"),
        h("button", { type: "button", class: "icon small", title: "Move down", disabled: i === list.length - 1, onclick: () => move(1) }, "↓"),
        s.kind !== "builtin" ? h("button", { type: "button", class: "small", onclick: () => editSource(s) }, "Edit") : h("span", { class: "src-pad" }),
        s.kind !== "builtin"
          ? h("button", {
              type: "button",
              class: "small",
              onclick: () => {
                if (!confirm(`Remove “${s.name}” from your sources?`)) return;
                saveSources(findSources().filter((x) => x.id !== s.id));
                renderSourcesDialog();
              },
            }, "Remove")
          : h("span", { class: "src-pad" }),
      ),
    );
  });
  const f = $("#source-form");
  f.querySelector("legend").textContent = editingSource ? `Edit “${editingSource.name}”` : "Add a source";
  $("#source-save").textContent = editingSource ? "Save" : "Add";
  $("#source-cancel").hidden = !editingSource;
  if (!editingSource && !f.dataset.dirty) {
    f.reset();
    $("#source-test-result").textContent = "";
  }
  updateSourceHint();
  $("#find-folder").textContent = settings.findFolder || "Downloads (default)";
  $("#find-folder-reset").hidden = !settings.findFolder;
  dlg.querySelectorAll(".desktop-only").forEach((el) => (el.hidden = !isDesktop()));
}
function updateSourceHint() {
  const kind = $("#source-kind").value;
  $("#source-hint").textContent =
    kind === "opds"
      ? "The catalogue's search address, with {query} where your words go — for example https://www.gutenberg.org/ebooks/search.opds/?query={query}. A catalogue's main address also works if it advertises its search."
      : "The site's search address, with {query} where your words go — for example https://www.example.org/search?q={query}. Its button opens the site in your browser.";
}
function editSource(s) {
  editingSource = s;
  const f = $("#source-form");
  f.dataset.dirty = "1";
  $("#source-name").value = s.name;
  $("#source-kind").value = s.kind;
  $("#source-url").value = s.url;
  $("#source-test-result").textContent = "";
  renderSourcesDialog();
  $("#source-name").focus();
}
function sourceFromForm() {
  const name = $("#source-name").value.trim().replace(/\s+/g, " ").slice(0, 40);
  const kind = $("#source-kind").value;
  const url = $("#source-url").value.trim();
  if (!name) throw new Error("Give the source a name.");
  checkUrl(url.replace(/\{(searchTerms|query)\??\}/g, "x"));
  if (kind === "web" && !/\{(searchTerms|query)\??\}/.test(url)) throw new Error("Put {query} in the address where your search words go.");
  return { id: editingSource?.id || `src-${Date.now().toString(36)}`, name, kind, url, on: editingSource ? editingSource.on !== false : true };
}
$("#source-kind").addEventListener("change", updateSourceHint);
$("#source-form").addEventListener("input", (e) => (e.currentTarget.dataset.dirty = "1"));
$("#source-test").onclick = async () => {
  const out = $("#source-test-result");
  try {
    const s = sourceFromForm();
    const q = $("#source-try").value.trim() || "dickens";
    if (s.kind === "web") {
      openExternal(fillQuery(s.url, q));
      return void (out.textContent = "Opened in your browser.");
    }
    out.textContent = "Searching…";
    const found = await searchOpds({ ...s, template: null }, q);
    const addable = found.filter((b) => b.epub || b.pdf || b.detail).length;
    out.textContent = found.length ? `Works: ${found.length} books found for “${q}”, ${addable} can be added.` : `The catalogue answered, but found nothing for “${q}”.`;
  } catch (e) {
    out.textContent = `Didn't work: ${e.message || e}`;
  }
};
$("#source-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const out = $("#source-test-result");
  try {
    const s = sourceFromForm();
    const list = findSources();
    const i = list.findIndex((x) => x.id === s.id);
    if (i >= 0) list[i] = s;
    else list.push(s);
    saveSources(list);
    editingSource = null;
    delete e.currentTarget.dataset.dirty;
    renderSourcesDialog();
    toast(`“${s.name}” ${i >= 0 ? "saved" : "added to your sources"}.`);
  } catch (err) {
    out.textContent = err.message || String(err);
  }
});
$("#source-cancel").onclick = () => {
  editingSource = null;
  delete $("#source-form").dataset.dirty;
  renderSourcesDialog();
};
$("#find-folder-change").onclick = async () => {
  try {
    const dir = await native.call("os.showFolderDialog", { title: "Where should downloaded books go?" });
    if (dir) saveSettings({ findFolder: String(dir).replace(/[\\/]+$/, "") });
  } catch {}
  renderSourcesDialog();
};
$("#find-folder-reset").onclick = () => {
  saveSettings({ findFolder: "" });
  renderSourcesDialog();
};
$("#sources-restore").onclick = () => {
  if (!confirm("Put the sources back the way they came (your added sources are removed)?")) return;
  saveSettings({ findSources: null });
  renderSourcesDialog();
};
$("#btn-find-sources").onclick = openSourcesDialog;
$("#sources-dialog").addEventListener("close", () => {
  if ($("#library").classList.contains("finding") && $("#find-query").value.trim().length >= 2) runFind();
});

function setFinding(on) {
  $("#library").classList.toggle("finding", on);
  $("#find-pane").hidden = !on;
  $("#btn-find-books").textContent = on ? "My books" : "Find books";
  if (on) setTimeout(() => $("#find-query").focus(), 0);
  else renderLibrary();
}
$("#btn-find-books").onclick = () => setFinding(!$("#library").classList.contains("finding"));

$("#find-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runFind();
});
$("#find-query").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.stopPropagation();
    if (e.target.value) e.target.value = "";
    else setFinding(false);
  }
});

// How each source did on its last search (shown in the Sources window).
const sourceHealth = new Map();
async function runFind() {
  const q = $("#find-query").value.trim().replace(/\s+/g, " ");
  const lang = $("#find-lang").value;
  const status = $("#find-status");
  const grid = $("#find-grid");
  if (q.length < 2) return void (status.textContent = "Type a title or an author.");
  const seq = ++finder.seq;
  status.textContent = "Searching…";
  grid.textContent = "";
  const owned = new Map((await db.all("books")).filter((b) => b.sourceKey).map((b) => [b.sourceKey, b]));
  const all = findSources().filter((s) => s.on !== false);
  const web = all.filter((s) => s.kind === "web");
  const BUILTIN_SEARCH = {
    se: () => (!lang || lang === "en" ? searchStandardEbooks(q) : Promise.resolve([])),
    pg: () => searchGutenberg(q, lang),
    ia: () => searchInternetArchive(q, lang),
  };
  const searchers = all
    .filter((s) => s.kind !== "web")
    .map((s) => ({ src: s, run: s.kind === "builtin" ? BUILTIN_SEARCH[s.id] : () => searchOpds(s, q) }))
    .filter((x) => x.run);
  const withTimeout = (p, name) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${name} took too long to answer.`)), 20000))]);
  let count = 0;
  const problems = [];
  let pending = searchers.length;
  const show = () => {
    status.textContent = "";
    status.append(
      !searchers.length ? "No book sources are turned on. " : count ? `${count} free book${count === 1 ? "" : "s"}. ` : pending ? "Searching… " : "No free books found. ",
      ...web.map((w) =>
        h("button", {
          type: "button",
          class: "link",
          title: "Opens your web browser. Books you download there are offered for your library.",
          onclick: () => openExternal(checkUrl(fillQuery(w.url, q))),
        }, `Search on ${w.name}`),
      ),
      h("button", { type: "button", class: "link", onclick: openSourcesDialog }, "Sources…"),
      problems.length ? h("div", { class: "find-problem" }, problems.join(" ")) : "",
    );
  };
  show();
  // Every source runs on its own: one that is down never stops the others.
  const lists = searchers.map(() => null);
  await Promise.all(
    searchers.map(({ src, run }, i) =>
      withTimeout(run(), src.name)
        .then((list) => {
          lists[i] = list;
          sourceHealth.set(src.id, { ok: true, n: list.length, at: Date.now() });
        })
        .catch((e) => {
          const msg = e.message || `${src.name} did not answer.`;
          problems.push(msg.startsWith(src.name) ? msg : `${src.name}: ${msg}`);
          sourceHealth.set(src.id, { ok: false, msg, at: Date.now() });
        })
        .finally(() => {
          if (seq !== finder.seq) return;
          pending--;
          grid.textContent = "";
          count = 0;
          for (const list of lists) for (const b of list || []) grid.append(findCard(b, owned.get(b.key))), count++;
          show();
        }),
    ),
  );
}

const textCover = (b) => h("span", { class: "text-cover" }, h("span", { class: "t" }, b.title), h("span", { class: "a" }, b.author || ""));
function findCard(b, owned) {
  const btn = h("button", { class: "primary small" });
  const setOwned = (book) => {
    btn.className = "small";
    btn.textContent = "Open";
    btn.onclick = (e) => (e.stopPropagation(), openBookById(book.id));
  };
  if (owned) setOwned(owned);
  else {
    btn.textContent = "Add";
    btn.onclick = async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      btn.textContent = "Downloading…";
      try {
        setOwned(await downloadBook(b, (s) => (btn.textContent = s)));
        toast(`“${b.title}” is in your library.`);
      } catch (err) {
        console.error(err);
        btn.textContent = "Add";
        toast(`Couldn't add “${b.title}”. ${err.message || err}`, 7000);
      } finally {
        btn.disabled = false;
      }
    };
  }
  return h("div", { class: "book-card find-card", title: `${b.title}${b.author ? ` — ${b.author}` : ""}` },
    h("div", { class: "cover", onclick: () => openExternal(b.page), title: "Open the book's page" },
      b.cover
        ? h("img", { src: b.cover, alt: "", loading: "lazy", referrerpolicy: "no-referrer", onerror: (e) => e.target.replaceWith(textCover(b)) })
        : textCover(b)),
    h("div", { class: "name" }, b.title),
    h("div", { class: "meta" }, b.author || "Unknown author"),
    h("div", { class: "meta source" }, [b.source, b.year, b.lang?.toUpperCase()].filter(Boolean).join(" · ")),
    btn,
  );
}

const safeName = (s) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 110) || "Book";

async function downloadBook(b, status) {
  if (!isDesktop()) throw new Error("Downloading books works in the desktop app.");
  if (finder.busy.has(b.key)) throw new Error("It is already downloading.");
  finder.busy.add(b.key);
  try {
    let url = b.epub || b.pdf;
    let ext = b.epub ? "epub" : "pdf";
    if (b.ia) ({ url, ext } = await internetArchiveFile(b.ia));
    else if (b.detail) ({ url, ext } = await opdsResolve(b));
    if (b.source === "Standard Ebooks") {
      // Their download link first shows a thank-you page that points to the real file.
      const page = await (await fetch(url)).text();
      const m = page.match(/url=([^"']*download-token=[^"']+)/);
      if (m) url = new URL(m[1].replace(/&amp;/g, "&"), SE).href;
    }
    checkUrl(url);
    const dir = await findFolder();
    await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
    const base = safeName(`${b.title}${b.author ? ` - ${b.author.split(",")[0]}` : ""}`);
    let path = `${dir}/${base}.${ext}`;
    for (let n = 2; n < 50; n++) {
      try {
        await native.call("filesystem.getStats", { path });
        path = `${dir}/${base} (${n}).${ext}`;
      } catch {
        break;
      }
    }
    finder.ignore.add(path.toLowerCase());
    const res = await spawn(`curl.exe -L -f -s -S --retry 2 -A "BookCompanion/1.0" -o "${winPath(path)}" "${url}"`, dir, 300000, "The download took too long.");
    if (res.code !== 0) throw new Error(res.err.trim().split(/\r?\n/)[0] || "The download failed.");
    status(ext === "epub" ? "Preparing…" : "Adding…");
    const book = await addToLibrary(path, { sourceKey: b.key, ...(b.author ? { author: b.author } : {}), title: b.title });
    if (!book.sourceKey) await updateBook(book.id, { sourceKey: b.key });
    return book;
  } finally {
    finder.busy.delete(b.key);
  }
}
finder.ignore = new Set();

// ---------------------------------------------------------------------------
// Books on your Desktop and in Downloads: PDFs that look like books (and every EPUB) are
// offered for the library. "Not a book" is remembered; nothing is added without asking.
// ---------------------------------------------------------------------------
const WATCH_PLACES = [
  ["desktop", "Desktop"],
  ["downloads", "Downloads"],
];
const placeWords = (place) => (place === "Desktop" ? "on your Desktop" : "in your Downloads");
const NOT_BOOK_NAME = /invoice|facture|receipt|re[cç]u|statement|relev[eé]|ticket|boarding|billet|\bcv\b|resume|résumé|contra[ct]t|formulaire|\bform\b|attestation|certificat|payslip|bulletin|\border\b|commande|devis|quote|bank|banque/i;
const suggest = { list: [], scanning: false, lastScan: 0, dirs: [], timer: null };
const VERDICTS_KEY = "bc.bookcheck";
const verdicts = (() => {
  try {
    return JSON.parse(localStorage.getItem(VERDICTS_KEY)) || {};
  } catch {
    return {};
  }
})();
function rememberVerdict(key, isBook) {
  verdicts[key] = isBook;
  const keys = Object.keys(verdicts);
  if (keys.length > 600) for (const k of keys.slice(0, keys.length - 600)) delete verdicts[k];
  localStorage.setItem(VERDICTS_KEY, JSON.stringify(verdicts));
}

// Does this PDF look like a book? Long, or medium-length with chapters, and not named like paperwork.
async function looksLikeBook(path, name) {
  if (NOT_BOOK_NAME.test(name)) return { book: false };
  const file = await readPathAsFile(path);
  const pdf = await pdfjsLib.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(await file.arrayBuffer()) }).promise;
  try {
    const pages = pdf.numPages;
    const outline = (await pdf.getOutline().catch(() => null)) || [];
    return { book: pages >= 60 || (pages >= 24 && outline.length >= 3), pages };
  } finally {
    pdf.loadingTask?.destroy?.();
  }
}

async function scanForBooks({ notify = false } = {}) {
  if (!isDesktop() || settings.suggestBooks === false || suggest.scanning) return;
  suggest.scanning = true;
  try {
    const library = await db.all("books");
    const owned = new Set(library.map((b) => b.id.toLowerCase().split("|").slice(0, 2).join("|")));
    const dismissed = new Set(settings.suggestDismissed || []);
    const found = [];
    for (const [name, label] of WATCH_PLACES) {
      let dir;
      try {
        dir = String(await native.call("os.getPath", { name })).replace(/[\\/]+$/, "");
        const entries = await native.call("filesystem.readDirectory", { path: dir });
        for (const e of entries) {
          if (e.type !== "FILE" || !/\.(pdf|epub)$/i.test(e.entry)) continue;
          const path = e.path || `${dir}/${e.entry}`;
          if (finder.ignore.has(path.toLowerCase())) continue;
          const st = await native.call("filesystem.getStats", { path }).catch(() => null);
          if (!st || st.size < 30000 || st.size > 300 * 1024 * 1024) continue;
          const key = `${e.entry}|${st.size}`.toLowerCase();
          if (owned.has(key) || dismissed.has(key)) continue;
          found.push({ path, name: e.entry, size: st.size, key, place: label, modified: st.modifiedAt || 0 });
        }
      } catch (err) {
        console.warn("Book scan", name, err);
      }
      if (dir && !suggest.dirs.includes(dir)) {
        suggest.dirs.push(dir);
        native.call("filesystem.createWatcher", { path: dir }).catch(() => {});
      }
    }
    found.sort((a, b) => b.modified - a.modified);
    const books = [];
    let checked = 0;
    for (const f of found) {
      if (/\.epub$/i.test(f.name)) {
        books.push({ ...f, pages: 0 });
        continue;
      }
      if (f.key in verdicts) {
        if (verdicts[f.key]) books.push({ ...f, pages: verdicts[`${f.key}|pages`] || 0 });
        continue;
      }
      if (checked++ >= 15) continue; // the rest are looked at next time
      try {
        const v = await looksLikeBook(f.path, f.name);
        rememberVerdict(f.key, v.book);
        if (v.pages) verdicts[`${f.key}|pages`] = v.pages;
        if (v.book) books.push({ ...f, pages: v.pages });
      } catch (err) {
        rememberVerdict(f.key, false); // damaged or locked: don't keep trying
      }
    }
    const before = new Set(suggest.list.map((b) => b.key));
    suggest.list = books;
    suggest.lastScan = Date.now();
    renderSuggestions();
    const fresh = books.filter((b) => !before.has(b.key));
    if (notify && fresh.length && !app.classList.contains("show-library") && !app.classList.contains("no-book"))
      toast(`New book ${placeWords(fresh[0].place)}: “${fresh[0].name.replace(/\.(pdf|epub)$/i, "")}”. Open the library (Ctrl+L) to add it.`, 7000);
  } finally {
    suggest.scanning = false;
  }
}

function renderSuggestions() {
  const box = $("#lib-suggest");
  box.textContent = "";
  const list = suggest.list;
  box.hidden = !list.length || settings.suggestBooks === false;
  if (box.hidden) return;
  const places = [...new Set(list.map((b) => b.place))].map(placeWords).join(" and ");
  box.append(
    h("div", { class: "suggest-head" },
      h("strong", {}, list.length === 1 ? `A book ${places}` : `${list.length} books ${places}`),
      h("span", { class: "muted" }, list.length === 1 ? " — add it to your library?" : " — add them to your library?"),
      h("span", { class: "spacer" }),
      list.length > 1 ? h("button", { class: "small", onclick: () => addSuggested(list.slice()) }, "Add all") : null,
      h("button", {
        class: "small link",
        title: "Stop looking for books on the Desktop and in Downloads",
        onclick: () => {
          saveSettings({ suggestBooks: false });
          renderSuggestions();
          toast("Book suggestions are off. Turn them back on in ⋯ › Settings.", 5000);
        },
      }, "Don't suggest"),
    ),
    h("div", { class: "suggest-list" },
      ...list.map((b) =>
        h("div", { class: "suggest-row", title: b.path },
          h("span", { class: "kind" }, /\.epub$/i.test(b.name) ? "EPUB" : "PDF"),
          h("span", { class: "nm" }, b.name.replace(/\.(pdf|epub)$/i, "")),
          h("span", { class: "muted" }, [b.pages ? `${b.pages} pages` : "", b.place].filter(Boolean).join(" · ")),
          h("button", { class: "small primary", "data-key": b.key, onclick: () => addSuggested([b]) }, "Add"),
          h("button", {
            class: "small",
            title: "Don't suggest this file again",
            onclick: () => {
              saveSettings({ suggestDismissed: [...(settings.suggestDismissed || []), b.key].slice(-500) });
              suggest.list = suggest.list.filter((x) => x !== b);
              renderSuggestions();
            },
          }, "Not a book"),
        ),
      ),
    ),
  );
}

async function addSuggested(list) {
  let added = 0;
  for (const b of list) {
    const btn = [...$$("#lib-suggest button[data-key]")].find((x) => x.dataset.key === b.key);
    if (btn) (btn.disabled = true), (btn.textContent = "Adding…");
    try {
      if (/\.epub$/i.test(b.name)) toast(`Preparing “${b.name}”…`, 60000);
      await addToLibrary(b.path);
      added++;
      suggest.list = suggest.list.filter((x) => x.key !== b.key);
      renderSuggestions();
      await renderLibrary();
    } catch (err) {
      console.error(err);
      if (btn) (btn.disabled = false), (btn.textContent = "Add");
      toast(`Couldn't add “${b.name}”. ${err.message || err}`, 7000);
      return;
    }
  }
  toast(added === 1 ? "Added to your library." : `Added ${added} books to your library.`);
}

// New files in those folders: look again a moment after they finish arriving.
addEventListener("watchFile", (e) => {
  const d = e.detail || {};
  if (!/\.(pdf|epub)$/i.test(d.filename || "") || d.action === "delete") return;
  if (d.dir && !suggest.dirs.some((x) => x.replace(/\\/g, "/").toLowerCase() === String(d.dir).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase())) return;
  clearTimeout(suggest.timer);
  suggest.timer = setTimeout(() => scanForBooks({ notify: true }), 2500);
});

async function renderLibrary() {
  const all = await db.all("books");
  const names = shelfNames(all);
  renderShelfBar(all, names);
  const view = settings.libraryShelf || "all";
  const query = $("#library-search").value.trim().toLocaleLowerCase();
  const words = query.split(/\s+/).filter(Boolean);
  const books = all
    .filter((b) => inView(b, view))
    .filter((b) => {
      const name = `${displayName(b)} ${b.name || ""}`.toLocaleLowerCase();
      return words.every((w) => name.includes(w));
    })
    .sort(LIBRARY_ORDER[settings.librarySort] || LIBRARY_ORDER.opened);
  const grid = $("#book-grid");
  grid.textContent = "";
  $("#library-count").textContent = all.length
    ? words.length || view !== "all" ? `${books.length} of ${all.length} books` : `${all.length} book${all.length === 1 ? "" : "s"}`
    : "";
  $("#library-tools").hidden = !all.length;
  $("#library-nomatch").textContent = words.length ? "No book titles match your search." : "No books here yet. Use a book's … menu to put it on a shelf.";
  $("#library-sort").value = settings.librarySort || "opened";
  $("#library-empty").hidden = all.length > 0;
  $("#library-nomatch").hidden = !(all.length && !books.length);
  for (const b of books) {
    const pct = Math.round((b.progress || 0) * 100);
    grid.append(
      h("div", { class: "book-card", onclick: () => openBookById(b.id) },
        h("div", { class: "cover" }, b.cover ? h("img", { src: b.cover, alt: "" }) : displayName(b)),
        h("button", {
          class: "icon card-menu",
          title: "Finished, shelves, remove",
          "aria-label": "Book menu",
          onclick: (e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            openBookMenu(b, names, r.left, r.bottom + 4);
          },
        }, icon("more")),
        h("div", { class: "name", title: displayName(b) }, displayName(b)),
        h("div", { class: "meta" }, b.finishedAt ? "Finished" : b.pages ? (readTo(b) ? `Page ${readTo(b)} of ${b.pages}` : `${b.pages} pages`) : ""),
        b.shelves?.length ? h("div", { class: "meta shelves", title: b.shelves.join(", ") }, b.shelves.join(" · ")) : null,
        h("div", { class: "bar" }, h("div", { style: `width:${b.finishedAt ? 100 : pct}%` }))),
    );
    grid.lastChild.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openBookMenu(b, names, e.clientX, e.clientY);
    });
  }
  searchEverything(query);
}

let librarySearchTimer;
$("#library-search").addEventListener("input", () => {
  clearTimeout(librarySearchTimer);
  librarySearchTimer = setTimeout(renderLibrary, 250);
});
$("#library-search").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && e.target.value) {
    e.stopPropagation();
    e.target.value = "";
    renderLibrary();
  }
});
$("#library-sort").addEventListener("change", (e) => {
  saveSettings({ librarySort: e.target.value });
  renderLibrary();
});

async function removeBook(id) {
  if (state.book?.id === id) {
    await closeCurrent();
    app.classList.add("no-book");
  }
  for (const store of ["highlights", "bookmarks", "ocr", "ink", "stickies", "summaries"]) for (const x of await db.byBook(store, id)) await db.delete(store, x.id);
  await db.delete("texts", id);
  fullText.cache.delete(id);
  await db.delete("files", id);
  await db.delete("books", id);
  if (settings.lastBookId === id) saveSettings({ lastBookId: null });
  // You emptied the library yourself: don't offer to bring it back from a backup.
  if (!(await db.all("books")).length) saveSettings({ libraryEmptied: true });
  renderLibrary();
}

async function toggleLibrary() {
  if (app.classList.contains("no-book")) return;
  await saveNow();
  const show = app.classList.toggle("show-library");
  if (show) {
    // Reading aloud and the other reading tools belong to the book, not the library.
    if (speech.reading && !speech.paused) pauseSpeech();
    if (auto.on) stopAutoScroll();
    setPen(false);
    setSticky(false);
    finishSticky();
    hideSelectionBar();
    closePopovers();
    renderLibrary();
    if (Date.now() - suggest.lastScan > 60000) scanForBooks();
  } else container.focus();
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// AI summaries (any AI: on this computer or online, chosen in Settings)
// ---------------------------------------------------------------------------
const englishName = (code) => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
};
const aiLanguageCode = () => (settings.aiLanguage === "book" ? bookLang() : settings.aiLanguage === "target" || !settings.aiLanguage ? settings.targetLanguage : settings.aiLanguage);

// Services that don't let apps call them directly are called through curl (desktop app).
// The key goes in a file, not on the command line; both files are removed right after.
async function aiFallback(req, timeout) {
  if (!isDesktop()) throw new Error(`Couldn't reach ${new URL(req.url).host}. Is it running and is the address right?`);
  const temp = String(await native.call("os.getPath", { name: "temp" })).replace(/[\\/]+$/, "");
  const tag = `bc-ai-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const [hFile, bFile, oFile] = ["h.txt", "b.json", "o.json"].map((x) => `${temp}/${tag}-${x}`);
  const headerLines = Object.entries(req.headers).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, "")}`).join("\n");
  try {
    await native.call("filesystem.writeFile", { path: hFile, data: headerLines + "\n" });
    if (req.body) await native.call("filesystem.writeFile", { path: bFile, data: req.body });
    const secs = Math.ceil(timeout / 1000);
    const cmd = `curl.exe -s -S --max-time ${secs} -X ${req.method} -H @"${winPath(hFile)}"${req.body ? ` --data-binary @"${winPath(bFile)}"` : ""} -o "${winPath(oFile)}" -w "%{http_code}" "${req.url}"`;
    const res = await spawn(cmd, temp, timeout + 5000, "The AI took too long to answer.");
    const status = +res.out.trim() || 0;
    if (!status) throw new Error(`Couldn't reach ${new URL(req.url).host}: ${res.err.trim().split(/\r?\n/)[0] || "no answer"}. Is it running and is the address right?`);
    const text = await native.call("filesystem.readFile", { path: oFile }).catch(() => "");
    return { status, text };
  } finally {
    for (const p of [hFile, bFile, oFile]) native.call("filesystem.remove", { path: p }).catch(() => {});
  }
}
const aiOpts = (signal, onWait) => ({ fallback: aiFallback, signal, onWait });

// --- Settings ---
function fillAiSettings(f) {
  f.aiLanguage.textContent = "";
  f.aiLanguage.append(
    h("option", { value: "target" }, `My language (${languageName(settings.targetLanguage)})`),
    h("option", { value: "book" }, "The book's language"),
  );
  for (const c of LANGUAGES) f.aiLanguage.append(h("option", { value: c }, languageName(c)));
  f.aiProvider.value = settings.aiProvider || "";
  f.aiUrl.value = settings.aiUrl || "";
  f.aiKey.value = settings.aiKey || "";
  f.aiModel.value = settings.aiModel || "";
  f.aiLanguage.value = settings.aiLanguage || "target";
  $("#ai-status").textContent = "";
  updateAiFields(f);
}
function updateAiFields(f) {
  const p = AI_PROVIDERS[f.aiProvider.value];
  $("#ai-settings").classList.toggle("off", !p);
  f.aiUrl.placeholder = p?.url || "https://…/v1";
  $(".ai-key", f).hidden = !!p?.local;
  f.aiKey.placeholder = p?.key ? "Required" : "Only if the server asks for one";
  $("#ai-get-key").hidden = !p?.keyUrl;
  const list = $("#ai-models");
  if (list.dataset.for !== f.aiProvider.value) {
    list.dataset.for = f.aiProvider.value;
    list.textContent = "";
    for (const m of p?.models || []) list.append(h("option", { value: m }));
  }
  f.aiModel.placeholder = p?.model ? `${p.model} (or Find models)` : "Find models, or type a model name";
  $("#ai-note").textContent = !p
    ? "Summaries of chapters, pages or selected text, written by an AI you choose."
    : p.local
      ? `Runs on this computer: nothing leaves it. ${p.name.replace(/ \(.*/, "")} must be running with a model downloaded${f.aiProvider.value === "ollama" ? " (for example: ollama pull llama3.2)" : ""}.`
      : `${p.free ? p.free + " " : ""}The text you summarize is sent to this service. Your API key stays on this computer and is never put in backups.`;
}
function aiSettingsFromForm(f) {
  return {
    aiProvider: f.aiProvider.value,
    aiUrl: f.aiUrl.value.trim(),
    aiKey: f.aiKey.value.trim(),
    aiModel: f.aiModel.value.trim(),
    aiLanguage: f.aiLanguage.value || "target",
  };
}
function aiStatus(msg, kind = "") {
  const el = $("#ai-status");
  el.textContent = msg;
  el.className = `small-text ${kind}`;
}
$("#settings-form").aiProvider.addEventListener("change", (e) => {
  const f = e.target.form;
  // A different service: its own address and models (the key is kept only if you type it again).
  f.aiUrl.value = "";
  f.aiModel.value = "";
  f.aiKey.value = "";
  aiStatus("");
  updateAiFields(f);
});
$("#ai-get-key").onclick = () => {
  const p = AI_PROVIDERS[$("#settings-form").aiProvider.value];
  if (p?.keyUrl) openExternal(p.keyUrl);
};
$("#ai-find-models").onclick = async () => {
  const f = $("#settings-form");
  saveSettings(aiSettingsFromForm(f));
  aiStatus("Asking for the list of models…");
  try {
    const models = await listModels(aiConfig(settings), aiOpts());
    const list = $("#ai-models");
    list.textContent = "";
    for (const m of models) list.append(h("option", { value: m }));
    list.dataset.for = f.aiProvider.value;
    if (!models.length) return aiStatus(AI_PROVIDERS[f.aiProvider.value]?.local ? "No models yet: download one first (for example: ollama pull llama3.2)." : "The service listed no models.", "bad");
    if (!f.aiModel.value || !models.includes(f.aiModel.value)) {
      f.aiModel.value = models[0];
      queueSettingsSave(0);
    }
    aiStatus(`${models.length} model${models.length === 1 ? "" : "s"} found. Click the Model box to pick another.`, "ok");
  } catch (e) {
    aiStatus(e.message, "bad");
  }
};
$("#ai-test").onclick = async () => {
  saveSettings(aiSettingsFromForm($("#settings-form")));
  aiStatus("Testing…");
  const t0 = performance.now();
  try {
    const answer = await askAI(aiConfig(settings), { system: "Answer in one short sentence.", user: "Say hello to a reader in a friendly way.", maxTokens: 80 }, { ...aiOpts(undefined, (secs) => aiStatus(`Busy: waiting ${secs} s…`)), timeout: 120000 });
    aiStatus(`Works (${((performance.now() - t0) / 1000).toFixed(1)} s): “${answer.slice(0, 120)}”`, "ok");
  } catch (e) {
    aiStatus(e.message, "bad");
  }
};

// --- Summary panel ---
const summary = { run: null, text: "", current: null, page: 1 };
function showSummaryPane() {
  const cfg = aiConfig(settings);
  $("#sum-ai").textContent = cfg ? `AI: ${cfg.name}${cfg.model ? ` · ${cfg.model}` : ""}` : "No AI chosen yet.";
  $("#sum-length").value = settings.aiLength || "medium";
  const what = $("#sum-what");
  $('#sum-what option[value="chapter"]').disabled = !state.chapters.length;
  $('#sum-what option[value="selection"]').disabled = !summary.selection;
  if (what.selectedOptions[0]?.disabled) what.value = "page";
  if (!$("#sum-from").value && state.pdf) {
    const n = viewer.currentPageNumber;
    $("#sum-from").value = n;
    $("#sum-to").value = Math.min(state.pdf.numPages, n + 9);
  }
  $("#sum-range").hidden = what.value !== "pages";
  renderSavedSummaries();
  if (!cfg && !summary.text) {
    $("#sum-status").textContent = "Choose an AI in Settings: one on this computer (Ollama, LM Studio) or an online one with an API key.";
    $("#sum-status").className = "muted small-text";
  }
}
$("#sum-what").onchange = () => {
  $("#sum-range").hidden = $("#sum-what").value !== "pages";
};
$("#sum-length").onchange = () => saveSettings({ aiLength: $("#sum-length").value });
$("#sum-settings").onclick = () => {
  openSettings();
  $("#ai-settings").scrollIntoView({ block: "start" });
  if (!settings.aiProvider) $("#settings-form").aiProvider.focus();
};

// What to summarize: { text, what, first, last }.
async function summaryTarget(kind) {
  const book = state.book;
  const total = state.pdf.numPages;
  if (kind === "selection") {
    if (!summary.selection) throw new Error("Select some text in the book first.");
    return { ...summary.selection, what: "a passage" };
  }
  let first, last, what;
  const cur = viewer.currentPageNumber;
  if (kind === "chapter") {
    const ch = currentChapter(cur);
    if (!ch) throw new Error("This book has no chapters listed: choose Pages… instead.");
    const next = state.chapters.find((c) => c.page > ch.page);
    first = ch.page;
    last = next ? Math.max(first, next.page - 1) : total;
    what = `the chapter “${ch.title}”`;
  } else if (kind === "page") {
    first = last = cur;
    what = `page ${cur}`;
  } else {
    first = Math.max(1, Math.min(total, +$("#sum-from").value || cur));
    last = Math.max(first, Math.min(total, +$("#sum-to").value || first));
    what = first === last ? `page ${first}` : `pages ${first} to ${last}`;
  }
  if (last - first > 150) throw new Error("That's more than 150 pages: summarize fewer at a time.");
  let pages = await bookPages(book.id);
  if (!pages) {
    setSummaryStatus("Reading the book's text…");
    pages = await indexBook(book, (n, t) => setSummaryStatus(`Reading the book's text: page ${n} of ${t}`));
  }
  const text = (pages || []).slice(first - 1, last).filter(Boolean).join("\n\n");
  return { text, what, first, last };
}
function setSummaryStatus(msg, kind = "") {
  const el = $("#sum-status");
  el.textContent = msg;
  el.className = `small-text ${kind || "muted"}`;
}
function showSummary(text, head) {
  summary.text = text;
  const out = $("#sum-out");
  out.innerHTML = `<div class="sum-head"></div>${renderMarkdown(text)}`;
  $(".sum-head", out).textContent = head;
  $("#sum-actions").hidden = !text;
}
// Summaries already made are kept with the book: asking again shows the saved one
// (no new call to the AI) unless you choose Redo.
const textHash = (t) => {
  let x = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) x = Math.imul(x ^ t.charCodeAt(i), 0x01000193);
  return (x >>> 0).toString(36);
};
const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const LENGTH_NAMES = { short: "Short", medium: "Medium", detailed: "Detailed" };

function showSavedSummary(row, note) {
  summary.current = row;
  summary.page = row.first || row.page || viewer.currentPageNumber;
  showSummary(row.text, row.head);
  setSummaryStatus(note || `Saved summary · ${LENGTH_NAMES[row.length] || row.length} · ${row.model || "AI"} · ${fmtDate(row.createdAt)}`);
  $("#sum-redo").hidden = false;
}

async function runSummary(kind = $("#sum-what").value, redo = false) {
  if (!state.pdf) return;
  if (summary.run) summary.run.abort();
  const ctl = (summary.run = new AbortController());
  const length = $("#sum-length").value;
  $("#sum-go").disabled = true;
  $("#sum-stop").hidden = false;
  $("#sum-redo").hidden = true;
  try {
    const target = await summaryTarget(kind);
    if (ctl.signal.aborted) return;
    const language = englishName(aiLanguageCode());
    const book = state.book;
    const where = target.first ? `${target.first}-${target.last}` : `sel:${textHash(target.text)}`;
    const id = `${book.id}|${where}|${length}|${language}`;
    const head = `${target.what[0].toUpperCase()}${target.what.slice(1)}${target.first && target.first !== target.last && !target.what.startsWith("pages") ? ` (pages ${target.first}–${target.last})` : ""}`;
    summary.page = target.first || summary.selection?.page || viewer.currentPageNumber;
    const saved = redo ? null : await db.get("summaries", id);
    if (saved) {
      showSavedSummary(saved);
      return;
    }
    const cfg = aiConfig(settings);
    if (!cfg) throw new Error("Choose an AI in Settings first.");
    const words = target.text.split(/\s+/).length;
    const t0 = performance.now();
    setSummaryStatus(`Asking ${cfg.name.replace(/ \(.*/, "")}… (${words.toLocaleString()} words)`);
    const text = await summarize(
      cfg,
      { text: target.text, what: target.what, book: displayName(book), language, length },
      aiOpts(ctl.signal, (secs) => setSummaryStatus(`The service's per-minute limit was reached: waiting ${secs} s, then going on…`)),
      (done, total) => total > 1 && setSummaryStatus(done < total - 1 ? `Summarizing part ${done + 1} of ${total - 1}…` : "Putting the parts together…"),
    );
    if (ctl.signal.aborted) return;
    const row = {
      id,
      bookId: book.id,
      kind,
      first: target.first || null,
      last: target.last || null,
      page: summary.page,
      head,
      quote: target.first ? "" : target.text.slice(0, 160),
      length,
      language,
      model: cfg.model,
      provider: cfg.id,
      text,
      createdAt: Date.now(),
    };
    await db.put("summaries", row);
    showSavedSummary(row, `Done in ${((performance.now() - t0) / 1000).toFixed(0)} s and saved with the book. The AI can make mistakes.`);
    renderSavedSummaries();
  } catch (e) {
    if (!ctl.signal.aborted) setSummaryStatus(e.message || String(e), "bad");
  } finally {
    if (summary.run === ctl) {
      summary.run = null;
      $("#sum-go").disabled = false;
      $("#sum-stop").hidden = true;
    }
  }
}

// The book's saved summaries, newest first: click one to read it again.
async function renderSavedSummaries() {
  const el = $("#sum-saved");
  if (!state.book) return void (el.textContent = "");
  const rows = (await db.byBook("summaries", state.book.id)).sort((a, b) => b.createdAt - a.createdAt);
  el.textContent = "";
  if (!rows.length) return;
  el.append(
    h("div", { class: "section-title" }, `Saved summaries (${rows.length})`),
    ...rows.map((r) =>
      h("div", { class: `list-item${summary.current?.id === r.id ? " current" : ""}`, title: r.quote || "", onclick: () => (showSavedSummary(r), renderSavedSummaries()) },
        h("div", { class: "row" },
          h("strong", {}, r.head),
          h("span", { class: "tools" }, h("button", {
            class: "icon",
            title: "Delete this summary",
            onclick: async (e) => {
              e.stopPropagation();
              await db.delete("summaries", r.id);
              if (summary.current?.id === r.id) resetSummaryOutput();
              renderSavedSummaries();
            },
          }, icon("trash")))),
        h("div", { class: "page" }, `${LENGTH_NAMES[r.length] || r.length} · ${r.language} · ${fmtDate(r.createdAt)}`)),
    ),
  );
}
function resetSummaryOutput() {
  summary.current = null;
  summary.text = "";
  $("#sum-out").textContent = "";
  $("#sum-actions").hidden = true;
  $("#sum-redo").hidden = true;
  setSummaryStatus("");
}
$("#sum-redo").onclick = () => {
  const r = summary.current;
  if (!r) return;
  if (r.kind === "selection" && !summary.selection) return setSummaryStatus("Select the passage again to redo its summary.", "bad");
  if (r.first) {
    $("#sum-what").value = "pages";
    $("#sum-from").value = r.first;
    $("#sum-to").value = r.last;
    $("#sum-range").hidden = false;
  }
  $("#sum-length").value = r.length;
  runSummary(r.first ? "pages" : "selection", true);
};
$("#sum-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runSummary();
});
$("#sum-stop").onclick = () => {
  summary.run?.abort();
  setSummaryStatus("Stopped.");
};
$("#sum-copy").onclick = () => navigator.clipboard.writeText(summary.text).then(() => toast("Copied"));
$("#sum-note").onclick = async () => {
  if (!summary.text || !state.book) return;
  const page = Math.max(1, Math.min(state.pdf.numPages, summary.page || 1));
  const n = { id: uid(), bookId: state.book.id, page, x: 12, y: 12, text: `Summary — ${$("#sum-out .sum-head")?.textContent || ""}\n\n${summary.text}`, createdAt: Date.now(), updatedAt: Date.now() };
  state.stickies.push(n);
  await db.put("stickies", n);
  drawStickies(page);
  renderNotes();
  toast(`Saved as a note on page ${page}`);
};
function resetSummary() {
  summary.run?.abort();
  summary.selection = null;
  resetSummaryOutput();
  $("#sum-from").value = $("#sum-to").value = "";
  $("#sum-saved").textContent = "";
}
function summarizeSelection(sel) {
  summary.selection = { text: sel.text, page: sel.page };
  setPanel(true);
  selectTab("panel", "summary");
  $("#sum-what").value = "selection";
  showSummaryPane();
  runSummary("selection");
}

// Settings
// ---------------------------------------------------------------------------
function fillSettingsForm() {
  const f = $("#settings-form");
  const langSelect = (sel, withAuto) => {
    sel.textContent = "";
    if (withAuto) sel.append(h("option", { value: "auto" }, languageName("auto")));
    for (const c of LANGUAGES) sel.append(h("option", { value: c }, languageName(c)));
  };
  langSelect(f.bookLanguage, true);
  langSelect(f.targetLanguage, false);
  const voiceSel = f.voice;
  voiceSel.textContent = "";
  voiceSel.append(h("option", { value: "" }, "Automatic (matches the book language)"));
  for (const v of speechSynthesis.getVoices()) voiceSel.append(h("option", { value: v.voiceURI }, `${v.name} (${v.lang})`));
  for (const k of ["bookLanguage", "targetLanguage", "myMemoryEmail", "libreUrl", "libreKey", "voice", "rate", "dailyGoalMinutes"]) f[k].value = settings[k] ?? "";
  for (const r of f.translator) r.checked = r.value === settings.translator;
  f.autoBackup.checked = !!settings.autoBackup;
  f.suggestBooks.checked = settings.suggestBooks !== false;
  f.browser.value = settings.browser || "default";
  f.autoSaveWords.checked = settings.autoSaveWords !== false;
  fillAiSettings(f);
  f.autoBackupKeep.value = String(settings.autoBackupKeep || 5);
  showAutoBackupStatus();
}
function openSettings() {
  fillSettingsForm();
  $("#settings-saved").textContent = "";
  $("#settings-dialog").showModal();
}
// Settings save themselves as you change them (no Save button to hunt for).
let settingsSaveTimer = 0;
let savedNoteTimer = 0;
function saveSettingsForm() {
  settingsSaveTimer = 0;
  const f = $("#settings-form");
  const wasAuto = settings.autoBackup;
  saveSettings({
    bookLanguage: f.bookLanguage.value,
    targetLanguage: f.targetLanguage.value,
    translator: f.translator.value || "mymemory",
    myMemoryEmail: f.myMemoryEmail.value.trim(),
    libreUrl: f.libreUrl.value.trim(),
    libreKey: f.libreKey.value,
    voice: f.voice.value,
    rate: +f.rate.value || 1,
    dailyGoalMinutes: Math.max(1, +f.dailyGoalMinutes.value || 20),
    autoBackup: f.autoBackup.checked,
    suggestBooks: f.suggestBooks.checked,
    browser: f.browser.value,
    autoSaveWords: f.autoSaveWords.checked,
    ...aiSettingsFromForm(f),
    autoBackupKeep: +f.autoBackupKeep.value || 5,
  });
  if (settings.autoBackup && !wasAuto) setTimeout(autoBackup, 3000);
  if (settings.suggestBooks) scanForBooks();
  else renderSuggestions();
  renderStats();
  const note = $("#settings-saved");
  note.textContent = "Saved";
  note.style.opacity = 1;
  clearTimeout(savedNoteTimer);
  savedNoteTimer = setTimeout(() => (note.style.opacity = 0), 1500);
}
function queueSettingsSave(delay) {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(saveSettingsForm, delay);
}
// Lists, boxes and sliders save at once; typing saves a moment after you stop.
$("#settings-form").addEventListener("change", () => queueSettingsSave(0));
$("#settings-form").addEventListener("input", (e) => queueSettingsSave(e.target.matches("input[type=text], input[type=email], input[type=url], input[type=password], input[type=number]") ? 600 : 0));
$("#settings-dialog").addEventListener("close", () => {
  // Anything typed just before closing is kept too.
  if (settingsSaveTimer) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = 0;
    saveSettingsForm();
  }
});
// Click outside the window to close it.
$("#settings-dialog").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

// ---------------------------------------------------------------------------
// Page thumbnails (sidebar "Pages" tab)
// ---------------------------------------------------------------------------
// Placeholders for every page are laid out at once; a page is drawn only when it scrolls into
// view, one at a time, so a long book stays light.
const thumbs = { pdf: null, observer: null, queue: [], busy: false };

function resetThumbs() {
  thumbs.observer?.disconnect();
  Object.assign(thumbs, { pdf: null, observer: null, queue: [], busy: false });
  $("#thumbs").textContent = "";
}

async function buildThumbs() {
  const pdf = state.pdf;
  if (!pdf || thumbs.pdf === pdf) return markThumb(viewer.currentPageNumber, true);
  resetThumbs();
  thumbs.pdf = pdf;
  const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
  if (thumbs.pdf !== pdf) return;
  const pane = $('.pane[data-pane="pages"]');
  thumbs.observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        thumbs.observer.unobserve(e.target);
        thumbs.queue.push(e.target);
      }
      drawThumbs();
    },
    { root: pane, rootMargin: "400px 0px" },
  );
  const frag = document.createDocumentFragment();
  for (let n = 1; n <= pdf.numPages; n++) {
    const ph = h("div", { class: "thumb-img", style: `aspect-ratio:${first.width} / ${first.height}` });
    const item = h("button", { class: "thumb", "data-page": n, title: `Page ${n}`, onclick: () => linkService.goToPage(n) }, ph, String(n));
    frag.append(item);
    thumbs.observer.observe(item);
  }
  $("#thumbs").append(frag);
  markThumb(viewer.currentPageNumber, true);
}

async function drawThumbs() {
  if (thumbs.busy) return;
  thumbs.busy = true;
  const pdf = thumbs.pdf;
  while (thumbs.queue.length && pdf === thumbs.pdf) {
    const item = thumbs.queue.shift();
    // Skip pages scrolled far away again before their turn came; they are queued again when seen.
    const pane = $('.pane[data-pane="pages"]').getBoundingClientRect();
    const r = item.getBoundingClientRect();
    if (r.bottom < pane.top - 800 || r.top > pane.bottom + 800) {
      thumbs.observer?.observe(item);
      continue;
    }
    try {
      const page = await pdf.getPage(+item.dataset.page);
      const vp = page.getViewport({ scale: (220 * Math.min(2, devicePixelRatio || 1)) / 2 / page.getViewport({ scale: 1 }).width });
      const canvas = h("canvas", { class: "thumb-img", width: Math.round(vp.width), height: Math.round(vp.height) });
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp, pageColors: viewer.pageColors || null }).promise;
      if (pdf === thumbs.pdf) item.firstChild.replaceWith(canvas);
    } catch (e) {
      console.warn("thumbnail", e);
    }
  }
  thumbs.busy = false;
}

function markThumb(n, scroll = false) {
  const list = $("#thumbs");
  list.querySelector(".thumb.current")?.classList.remove("current");
  const item = list.querySelector(`.thumb[data-page="${n}"]`);
  if (!item) return;
  item.classList.add("current");
  if (scroll || paneActive("pages")) item.scrollIntoView({ block: scroll ? "center" : "nearest" });
}

// ---------------------------------------------------------------------------
// Notes stored in the PDF file itself (Highlights tab)
// ---------------------------------------------------------------------------
// Highlights, comments and text boxes that another program saved inside the PDF.
// pdf.js already draws them on the page; this lists them so they can be found.
const MARKUP_TEXT = new Set(["Highlight", "Underline", "StrikeOut", "Squiggly"]);
const PDF_NOTE_KIND = { Highlight: "Highlight", Underline: "Underline", StrikeOut: "Strikeout", Squiggly: "Underline", Text: "Note", FreeText: "Text box" };
const NOT_NOTES = new Set(["Link", "Widget", "Popup", "FileAttachment"]);
const pdfNotes = { pdf: null, items: null };

function resetPdfNotes() {
  pdfNotes.pdf = null;
  pdfNotes.items = null;
  $("#pdf-notes").textContent = "";
}

// The words a highlight covers: text runs whose middle sits inside one of its quads,
// trimmed to the part of the run the quad spans.
function textInQuads(items, quads) {
  const lines = [];
  for (let i = 0; i + 7 < quads.length; i += 8) {
    const xs = [quads[i], quads[i + 2], quads[i + 4], quads[i + 6]];
    const ys = [quads[i + 1], quads[i + 3], quads[i + 5], quads[i + 7]];
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    let line = "";
    for (const it of items) {
      if (!it.str || !it.width) continue;
      const x = it.transform[4];
      const mid = it.transform[5] + (it.height || Math.abs(it.transform[3])) / 2;
      if (mid < y0 || mid > y1 || x + it.width < x0 || x > x1) continue;
      const from = Math.max(0, (x0 - x) / it.width);
      const to = Math.min(1, (x1 - x) / it.width);
      line += it.str.slice(Math.round(from * it.str.length), Math.round(to * it.str.length)) + (it.hasEOL ? " " : "");
    }
    lines.push(line.trim());
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

async function collectPdfNotes(pdf, progress) {
  const out = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    if (pdf !== state.pdf) return null;
    if (n % 25 === 0) progress(n);
    const page = await pdf.getPage(n);
    const anns = (await page.getAnnotations({ intent: "display" })).filter(
      (a) => !NOT_NOTES.has(a.annotationType === 2 ? "Link" : a.subtype) && (MARKUP_TEXT.has(a.subtype) || a.contentsObj?.str?.trim()),
    );
    if (!anns.length) continue;
    const [, vy0, , vy1] = page.view;
    let items = null;
    for (const a of anns) {
      let text = "";
      if (MARKUP_TEXT.has(a.subtype) && a.quadPoints?.length) {
        items ??= (await page.getTextContent()).items;
        text = textInQuads(items, a.quadPoints);
      }
      const note = (a.contentsObj?.str || "").trim();
      if (!text && !note) continue;
      out.push({
        page: n,
        kind: PDF_NOTE_KIND[a.subtype] || a.subtype,
        text,
        note,
        author: (a.titleObj?.str || "").trim(),
        top: Math.max(0, Math.min(1, (vy1 - a.rect[3]) / (vy1 - vy0))),
        color: a.color ? `rgb(${a.color[0]},${a.color[1]},${a.color[2]})` : null,
      });
    }
  }
  return out;
}

async function renderPdfNotes() {
  const pdf = state.pdf;
  const el = $("#pdf-notes");
  if (!pdf) return;
  if (pdfNotes.pdf !== pdf) {
    pdfNotes.pdf = pdf;
    pdfNotes.items = null;
    const status = h("div", { class: "muted small-text", style: "padding:10px 6px" }, "Checking the PDF for notes of its own…");
    el.textContent = "";
    el.append(status);
    const items = await collectPdfNotes(pdf, (n) => (status.textContent = `Checking the PDF for notes of its own… page ${n} of ${pdf.numPages}`));
    if (pdfNotes.pdf !== pdf || !items) return;
    pdfNotes.items = items;
  }
  if (!pdfNotes.items) return; // still reading
  el.textContent = "";
  if (!pdfNotes.items.length) return;
  el.append(h("div", { class: "section-title" }, `Saved in the PDF (${pdfNotes.items.length})`));
  for (const it of pdfNotes.items) {
    el.append(
      h("div", { class: "list-item", onclick: () => scrollToPagePoint(it.page, it.top) },
        h("div", { class: "row" },
          h("span", { class: "kind" }, it.color ? h("span", { class: "chip", style: `background:${it.color}` }) : null, it.kind),
          h("span", { class: "page" }, `Page ${it.page}`)),
        it.text ? h("div", { class: "snippet" }, it.text) : null,
        it.note ? h("div", { class: "note" }, it.note) : null,
        it.author ? h("div", { class: "author" }, it.author) : null),
    );
  }
}

// ---------------------------------------------------------------------------
// Tabs, panels, toolbar buttons, keyboard, drag & drop
// ---------------------------------------------------------------------------
function selectTab(group, tab) {
  const nav = $(`[data-tabs="${group}"]`);
  $$("button", nav).forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("button.active", nav)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  $$(".pane", nav.parentElement).forEach((p) => p.classList.toggle("active", p.dataset.pane === tab));
  if (tab === "stats") renderStats();
  if (tab === "vocab") renderVocab();
  if (tab === "pages") buildThumbs();
  if (tab === "notes") renderPdfNotes();
  if (tab === "summary") showSummaryPane();
}
const paneActive = (tab) => $(`.pane[data-pane="${tab}"]`)?.classList.contains("active");
$$("[data-tabs]").forEach((nav) =>
  nav.addEventListener("wheel", (e) => {
    if (nav.scrollWidth <= nav.clientWidth || !e.deltaY) return;
    e.preventDefault();
    nav.scrollLeft += e.deltaY;
  }, { passive: false }),
);
$$("[data-tabs]").forEach((nav) =>
  nav.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tab]");
    if (b) selectTab(nav.dataset.tabs, b.dataset.tab);
  }),
);

function setSidebar(on) {
  app.classList.toggle("hide-sidebar", !on);
  $("#btn-sidebar").classList.toggle("on", on);
  saveSettings({ sidebar: on });
}
function setPanel(on) {
  app.classList.toggle("hide-panel", !on);
  $("#btn-panel").classList.toggle("on", on);
  saveSettings({ panel: on });
}
$("#btn-sidebar").onclick = () => setSidebar(app.classList.contains("hide-sidebar"));
$("#btn-panel").onclick = () => setPanel(app.classList.contains("hide-panel"));
$("#btn-panel-close").onclick = () => setPanel(false);
$("#btn-back").onclick = goBack;
$("#btn-fwd").onclick = goForward;
$("#btn-bookmark").onclick = toggleBookmark;
$("#btn-library").onclick = toggleLibrary;

const fileInput = $("#file-input");
function pickFile() {
  fileInput.click();
}
$("#btn-open-big").onclick = pickFile;
fileInput.onchange = () => {
  openFile(fileInput.files[0]);
  fileInput.value = "";
};

addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault();
  const f = [...(e.dataTransfer?.files || [])].find((x) => /\.(pdf|epub)$/i.test(x.name));
  if (f) openFile(f);
});

document.addEventListener("keydown", (e) => {
  const typing = e.target.closest?.("input, textarea, select") || document.querySelector("dialog[open]");
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (e.key === "F11") return e.preventDefault(), toggleFullScreen();
  if (ctrl && k === "o") return e.preventDefault(), pickFile();
  if (ctrl && k === "l") return e.preventDefault(), toggleLibrary();
  if (!state.pdf || app.classList.contains("show-library")) return; // reading keys only work in the book
  if (ctrl && k === "f") return e.preventDefault(), openSearch();
  if (ctrl && k === "d") return e.preventDefault(), toggleBookmark();
  if (ctrl && (k === "=" || k === "+")) return e.preventDefault(), viewer.increaseScale();
  if (ctrl && k === "-") return e.preventDefault(), viewer.decreaseScale();
  if (ctrl && k === "0") return e.preventDefault(), (viewer.currentScaleValue = fitScale());
  if (ctrl && k === "z" && pen.on && !typing) return e.preventDefault(), undoInk();
  if (e.altKey && e.key === "ArrowLeft") return e.preventDefault(), goBack();
  if (e.altKey && e.key === "ArrowRight") return e.preventDefault(), goForward();
  // Media keys control reading aloud only while it is running (they may be meant for music).
  if (speech.reading && e.key === "MediaPlayPause") return e.preventDefault(), togglePauseSpeech();
  if (speech.reading && e.key === "MediaTrackNext") return e.preventDefault(), skipSentence(1);
  if (speech.reading && e.key === "MediaTrackPrevious") return e.preventDefault(), skipSentence(-1);
  if (speech.reading && e.key === "MediaStop") return e.preventDefault(), stopSpeech();
  if (typing || ctrl || e.altKey) return;
  if (speech.reading && e.key === " ") return e.preventDefault(), togglePauseSpeech();
  if (speech.reading && e.key === "]") return skipSentence(1);
  if (speech.reading && e.key === "[") return skipSentence(-1);
  if (e.key === "Escape") {
    if (pen.on) setPen(false);
    if (sticky.placing) setSticky(false);
    if (app.classList.contains("focus")) toggleFocus(false);
    hideSelectionBar();
    closePopovers();
    return;
  }
  if (e.key === "?") return $("#shortcuts-dialog").showModal();
  if (e.key === " " && auto.on) return e.preventDefault(), (auto.paused = !auto.paused);
  if (e.key === "ArrowLeft") return e.preventDefault(), viewer.previousPage();
  if (e.key === "ArrowRight") return e.preventDefault(), viewer.nextPage();
  if (k === "2") return applySpread(settings.spread ? 0 : settings.lastSpread || 1);
  if (e.key === "F2") return e.preventDefault(), applyView(isFlip() ? "scroll" : "flip");
  if (isFlip() && (e.key === "PageDown" || (e.key === " " && !auto.on))) return e.preventDefault(), flip(e.shiftKey ? -1 : 1);
  if (isFlip() && e.key === "PageUp") return e.preventDefault(), flip(-1);
  if (k === "r") return setRuler(ruler.hidden);
  if (k === "a") return auto.on ? stopAutoScroll() : startAutoScroll();
  if (k === "f") return toggleFocus();
  if (k === "b") return toggleBookmark();
  if (k === "p") return setPen(!pen.on);
  if (k === "n") return setSticky(!sticky.placing);
  if (state.selection && !selBar.hidden) {
    if (k === "t") return runAction("translate");
    if (k === "d") return runAction("define");
    if (k === "w") return runAction("wiki");
    if (k === "h") return runAction("highlight");
  }
});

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

async function loadOcr(book, pdf) {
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
function spawn(command, cwd, ms = 120000, slow = "Windows took too long to read the page.") {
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
function hideOcrBar(after = 0) {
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
async function checkScanned() {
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
function openOcr() {
  if (!state.pdf) return;
  if (!isDesktop()) return toast("Text recognition works in the desktop app.");
  if (ocr.running) return showOcrBar($("#ocr-label").textContent, { running: true });
  showOcrBar("Recognize the text of scanned pages:", { offer: true });
}

// ---------------------------------------------------------------------------
// Backup & restore: one .zip with the PDFs and everything else (data.json)
// ---------------------------------------------------------------------------
const STORES = ["books", "highlights", "bookmarks", "vocab", "stats", "ocr", "ink", "stickies", "summaries"];

function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function saveBinaryFile(name, blob) {
  if (isDesktop()) {
    try {
      let path = await native.call("os.showSaveDialog", {
        title: "Save backup",
        defaultPath: name,
        filters: [{ name: "Zip archive", extensions: ["zip"] }],
      });
      if (!path) return false;
      if (!/\.zip$/i.test(path)) path += ".zip";
      await native.call("filesystem.writeBinaryFile", { path, data: toBase64(new Uint8Array(await blob.arrayBuffer())) });
      return true;
    } catch (e) {
      console.warn("Native save failed, falling back to download", e);
    }
  }
  const a = h("a", { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}

// Settings that only describe this computer's automatic backups stay out of the file.
const LOCAL_ONLY = ["aiKey", "lastAutoBackup", "lastAutoBackupSaved", "lastAutoBackupSig", "lastAutoBackupPath", "lastAutoBackupError"];

// Everything except the PDF bytes, plus a fingerprint to tell whether anything changed.
async function collectLibrary() {
  if (state.pdf) await saveNow();
  const rows = await Promise.all(STORES.map((s) => db.all(s)));
  const keep = { ...settings };
  for (const k of LOCAL_ONLY) delete keep[k];
  const data = { app: "book-companion", format: 1, createdAt: "", settings: keep, stores: Object.fromEntries(STORES.map((s, i) => [s, rows[i]])), files: {} };
  const json = JSON.stringify(data);
  let hash = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < json.length; i++) hash = Math.imul(hash ^ json.charCodeAt(i), 0x01000193);
  return { data, books: rows[0], sig: `${json.length}-${(hash >>> 0).toString(36)}` };
}

// The backup .zip: data.json + books/*.pdf
async function buildBackup(lib) {
  const { data, books } = lib;
  const entries = [];
  const missing = [];
  for (const [i, book] of books.entries()) {
    let bytes = await readStoredPdf(book.id);
    if (!bytes && book.path && isDesktop()) {
      try {
        const bin = atob(await native.call("filesystem.readBinaryFile", { path: book.path }));
        bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
      } catch {}
    }
    if (!bytes) {
      missing.push(displayName(book));
      continue;
    }
    const base = (book.id.split("|")[0] || "book.pdf").replace(/[\\/:*?"<>|]+/g, "_");
    data.files[book.id] = `books/${i + 1}-${base}`;
    entries.push({ name: data.files[book.id], data: new Uint8Array(bytes) });
  }
  data.createdAt = new Date().toISOString();
  entries.unshift({ name: "data.json", data: new TextEncoder().encode(JSON.stringify(data)) });
  return { blob: makeZip(entries), count: Object.keys(data.files).length, missing };
}

async function backupLibrary() {
  toast("Preparing backup…", 20000);
  try {
    const { blob, count, missing } = await buildBackup(await collectLibrary());
    const saved = await saveBinaryFile(`Book Companion backup ${dayKey()}.zip`, blob);
    const note = missing.length ? ` (no PDF copy for: ${missing.join(", ")}; open it again to include it)` : "";
    toast(saved ? `Backup saved: ${count} book${count === 1 ? "" : "s"} and all your notes${note}.` : "Backup cancelled.", missing.length ? 8000 : 3000);
  } catch (e) {
    console.error(e);
    toast("Backup failed: " + (e.message || e));
  }
}

// ---------------------------------------------------------------------------
// Automatic backups (desktop app): once a day, only when something changed
// ---------------------------------------------------------------------------
const AUTO_NAME = /^Book Companion auto-backup \d{4}-\d{2}-\d{2}\.zip$/;
const DAY_MS = 24 * 3600e3;
const winPath = (p) => String(p).replace(/\//g, "\\");
let autoBackupRunning = false;

async function autoBackupFolder() {
  if (settings.autoBackupDir) return settings.autoBackupDir;
  const docs = String(await native.call("os.getPath", { name: "documents" })).replace(/[\\/]+$/, "");
  return winPath(`${docs}/Book Companion backups`);
}

async function autoBackup({ force = false } = {}) {
  if (!isDesktop() || autoBackupRunning) return false;
  if (!force && (!settings.autoBackup || Date.now() - (settings.lastAutoBackup || 0) < DAY_MS)) return false;
  autoBackupRunning = true;
  try {
    const lib = await collectLibrary();
    if (!lib.books.length) return false; // nothing to keep yet
    if (!force && lib.sig === settings.lastAutoBackupSig) {
      saveSettings({ lastAutoBackup: Date.now() }); // unchanged since the last one
      return false;
    }
    const dir = await autoBackupFolder();
    await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
    const { blob } = await buildBackup(lib);
    const path = winPath(`${dir}/Book Companion auto-backup ${dayKey()}.zip`);
    await native.call("filesystem.writeBinaryFile", { path, data: toBase64(new Uint8Array(await blob.arrayBuffer())) });
    saveSettings({ lastAutoBackup: Date.now(), lastAutoBackupSaved: Date.now(), lastAutoBackupSig: lib.sig, lastAutoBackupPath: path, lastAutoBackupError: "" });
    await pruneAutoBackups(dir);
    return true;
  } catch (e) {
    console.warn("Automatic backup failed", e);
    saveSettings({ lastAutoBackupError: String(e?.message || e) });
    return false;
  } finally {
    autoBackupRunning = false;
    if ($("#settings-dialog").open) showAutoBackupStatus();
  }
}

// Keeps the newest few automatic backups (your own backups in that folder are never touched).
async function pruneAutoBackups(dir) {
  const keep = Math.max(1, +settings.autoBackupKeep || 5);
  const list = await native.call("filesystem.readDirectory", { path: dir });
  const old = list
    .filter((e) => e.type === "FILE" && AUTO_NAME.test(e.entry))
    .map((e) => e.entry)
    .sort()
    .reverse()
    .slice(keep);
  for (const name of old) await native.call("filesystem.remove", { path: winPath(`${dir}/${name}`) }).catch(() => {});
}

async function showAutoBackupStatus() {
  if (!isDesktop()) return;
  $("#auto-backup-dir").textContent = await autoBackupFolder().catch(() => "");
  const saved = settings.lastAutoBackupSaved;
  let text = saved
    ? `Last backup: ${new Date(saved).toLocaleString()}. A new one is made each day you change something.`
    : "The first automatic backup is made shortly after the app starts.";
  if (settings.lastAutoBackupError) text = `The last automatic backup failed: ${settings.lastAutoBackupError}`;
  $("#auto-backup-status").textContent = text;
}

// If the library is empty although you never removed your books (for example Windows
// cleared the app's storage), offer to bring everything back from the newest automatic backup.
async function offerRecovery() {
  if (!isDesktop() || settings.libraryEmptied || (await db.all("books")).length) return;
  try {
    const dir = await autoBackupFolder();
    const list = await native.call("filesystem.readDirectory", { path: dir });
    const newest = list
      .filter((e) => e.type === "FILE" && AUTO_NAME.test(e.entry))
      .map((e) => e.entry)
      .sort()
      .pop();
    if (!newest || settings.recoveryDeclined === newest) return;
    const bin = atob(await native.call("filesystem.readBinaryFile", { path: winPath(`${dir}/${newest}`) }));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const restored = await restoreLibrary(new File([bytes], newest), "Your library is empty, but an automatic backup of it was found.\n\n");
    if (!restored) saveSettings({ recoveryDeclined: newest }); // asked once per backup
  } catch (e) {
    console.warn("No backup to recover from", e);
  }
}

// The library lives in the app's storage. While another Book Companion window is still
// closing it can hold that storage for a moment: wait for it instead of showing an empty library.
async function waitForLibrary() {
  const tries = +sessionStorage.getItem("bc.libraryReloads") || 0;
  for (let i = 0; i < 10; i++) {
    try {
      await db.all("books");
      sessionStorage.removeItem("bc.libraryReloads");
      if (i) toast("Library ready.");
      return true;
    } catch (e) {
      console.warn("Library not available yet", e);
      toast("Waiting for the library. Another Book Companion window may still be closing.", 60000);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (tries < 2) {
    sessionStorage.setItem("bc.libraryReloads", String(tries + 1));
    location.reload();
    await new Promise(() => {}); // the page is reloading
  }
  toast("The library could not be opened. Close every Book Companion window and start the app again. Your books are not affected.", 600000);
  return false;
}

async function chooseBackupFolder() {
  try {
    const dir = await native.call("os.showFolderDialog", { title: "Folder for automatic backups", defaultPath: await autoBackupFolder() });
    if (!dir) return;
    saveSettings({ autoBackupDir: winPath(dir), lastAutoBackupSig: "" }); // next backup goes there
    showAutoBackupStatus();
  } catch (e) {
    toast("Could not change the folder: " + (e.message || e));
  }
}
async function openBackupFolder() {
  const dir = await autoBackupFolder();
  await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
  native.call("os.execCommand", { command: `explorer.exe "${winPath(dir)}"`, background: true }).catch(() => {});
}
async function backupNow() {
  $("#auto-backup-status").textContent = "Backing up…";
  const ok = await autoBackup({ force: true });
  toast(ok ? "Backup saved in the backups folder." : settings.lastAutoBackupError ? "Backup failed." : "Nothing to back up yet.");
}

async function restoreLibrary(file, intro = "") {
  let data, entries;
  try {
    entries = readZip(await file.arrayBuffer());
    data = JSON.parse(new TextDecoder().decode(entries.get("data.json") || new Uint8Array()));
    if (data.app !== "book-companion") throw new Error();
  } catch (e) {
    return toast(e.message || "This file isn't a Book Companion backup.", 5000);
  }
  const count = (name) => data.stores?.[name]?.length || 0;
  const n = (name, word) => `${count(name)} ${word}${count(name) === 1 ? "" : "s"}`;
  const when = new Date(data.createdAt).toLocaleString();
  const ok = confirm(
    `${intro}Restore the backup from ${when}?\n\n` +
      `${n("books", "book")}, ${n("highlights", "highlight")}, ${n("bookmarks", "bookmark")}, ${n("vocab", "saved word")}.\n\n` +
      `Books already in your library are updated with the backup's copy. Nothing else is removed.`,
  );
  if (!ok) return false;
  toast("Restoring…", 20000);
  try {
    await closeCurrent();
    for (const [id, name] of Object.entries(data.files || {})) {
      const bytes = entries.get(name);
      if (bytes) await db.put("files", { id, blob: new Blob([bytes], { type: "application/pdf" }) });
    }
    for (const store of STORES) {
      for (const row of data.stores?.[store] || []) {
        if (store === "stats") {
          // Keep whichever copy of a day has more reading time.
          const cur = await db.get("stats", row.day);
          if (cur && (cur.seconds || 0) > (row.seconds || 0)) continue;
        }
        await db.put(store, row);
      }
    }
    if (data.settings) saveSettings({ ...data.settings, version: settings.version });
    toast("Backup restored.");
    setTimeout(() => location.reload(), 600);
    return true;
  } catch (e) {
    console.error(e);
    toast("Restore failed: " + (e.message || e), 6000);
  }
}
$("#backup-input").onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (f) restoreLibrary(f);
};

// ---------------------------------------------------------------------------
// Desktop: open PDFs from Explorer ("Open with", double-click)
// ---------------------------------------------------------------------------
// A double-clicked PDF starts a small hidden copy of the app (see js/launcher.js) that
// leaves the file name in open-request.json and quits. This window picks it up.
async function readPathAsFile(path) {
  const name = path.split(/[\\/]/).pop();
  const stats = await native.call("filesystem.getStats", { path });
  const b64 = await native.call("filesystem.readBinaryFile", { path });
  let bytes;
  if (Uint8Array.fromBase64) bytes = Uint8Array.fromBase64(b64); // built in, much faster on big books
  else {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  }
  const type = /\.epub$/i.test(name) ? "application/epub+zip" : "application/pdf";
  return new File([bytes], name, { type, lastModified: Math.round(stats.modifiedAt) || Date.now() });
}
async function openPath(path, { quiet = false } = {}) {
  const name = path.split(/[\\/]/).pop();
  try {
    await openFile(await readPathAsFile(path), path);
    return true;
  } catch (e) {
    console.warn("Could not open", path, e);
    if (!quiet) toast(`Couldn't open ${name}`);
    return false;
  }
}

async function bringToFront() {
  for (const m of ["window.show", "window.unminimize", "window.focus"]) await native.call(m).catch(() => {});
}

let consuming = false;
async function consumeOpenRequest() {
  if (consuming) return false;
  consuming = true;
  try {
    const file = await native.requestFile();
    let req;
    try {
      req = JSON.parse(await native.call("filesystem.readFile", { path: file }));
    } catch {
      return false; // no request waiting
    }
    await native.call("filesystem.remove", { path: file }).catch(() => {});
    if (!req || Date.now() - req.at > 120000) return false;
    await bringToFront();
    const pdf = (req.files || []).find((f) => /\.(pdf|epub)$/i.test(f));
    return pdf ? await openPath(pdf) : false;
  } finally {
    consuming = false;
  }
}

async function startDesktopOpen() {
  if (!(await window.native?.ready)) return false;
  let opened = await consumeOpenRequest();
  // A PDF given straight to the exe (for example dropped on BookCompanion.exe).
  const direct = (window.NL_ARGS || []).slice(1).find((a) => !a.startsWith("--") && /\.(pdf|epub)$/i.test(a));
  if (direct && !opened) opened = await openPath(direct);
  try {
    const file = await native.requestFile();
    await native.call("filesystem.createWatcher", { path: file.replace(/[\\/][^\\/]+$/, "") });
    addEventListener("watchFile", (e) => {
      if (e.detail?.filename === "open-request.json" && e.detail.action !== "delete") setTimeout(consumeOpenRequest, 80);
    });
  } catch (e) {
    console.warn("Folder watch unavailable", e);
  }
  return opened;
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
if (window.native?.failed) toast("Book Companion is already open in another window. This window still works.", 6000);
buildThemePopover();
applyTheme(settings.theme, false);
applyBrightness();
setSidebar(settings.sidebar);
setPanel(settings.panel);
setRuler(!!settings.ruler);
speechSynthesis.getVoices();
applySpread(settings.spread || 0);
applyView(settings.view);
// Ask the engine never to clear the library by itself (for example when the disk is nearly full).
navigator.storage?.persist?.().catch(() => {});
const libraryOk = await waitForLibrary();
if (libraryOk) await renderLibrary();
const openedFromExplorer = libraryOk && (await startDesktopOpen());
if (libraryOk && !openedFromExplorer) await offerRecovery();
if (libraryOk && !openedFromExplorer && settings.lastBookId) {
  const last = await db.get("books", settings.lastBookId);
  if (last) await openBookById(last.id);
}
// Open maximized. The window setting alone isn't always honoured when Windows starts the
// app from a shortcut or a PDF, so check once the window is up (only at startup, so you
// can still make the window smaller afterwards).
if (isDesktop()) {
  document.documentElement.classList.add("desktop");
  if (libraryOk) setTimeout(scanForBooks, 4000);
  // Daily automatic backup: a little after startup, then checked every hour.
  if (libraryOk) {
    setTimeout(autoBackup, 20000);
    setInterval(autoBackup, 3600e3);
  }
  const ensureMaximized = () =>
    native.call("window.isMaximized").then((m) => m || native.call("window.isFullScreen").then((f) => f || native.call("window.maximize"))).catch(() => {});
  setTimeout(ensureMaximized, 250);
  setTimeout(ensureMaximized, 1200);
}
window.__app = { state, viewer, eventBus }; // handy for debugging in the inspector
