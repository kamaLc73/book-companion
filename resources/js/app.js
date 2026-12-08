import { displayName, dayKey } from "./util.js";
import "./core.js";
import "./lookups.js";
import "./annotations.js";
import "./speech.js";
import "./library.js";
import "./finder.js";
import "./summary.js";
import "./ocr.js";
import "./backup.js";
import "./words.js";
import { db, saveSettings, settings, uid } from "./db.js";
import { THEMES, resolveTheme, themeName } from "./themes.js";
import { LANGUAGES, languageName } from "./services.js";
import { $, $$, VENDOR, app, bookLang, bookOpen, container, currentPage, eventBus, goToPage, h, icon, isDesktop, linkService, openExternal, pageCount, pdfjsLib, pdfjsViewer, placeName, state, toast, viewer } from "./core.js";
import { FLOW_USUAL, applyFlowLook, createReflow, flowBox } from "./reflow.js";
import { parseEpub } from "./epub.js";
import { bookLanguage, lookupWiki, lookupWord, renderVocab } from "./lookups.js";
import { createHighlight, drawPageMarks, finishSticky, pen, renderNotes, renderPdfNotes, resetPdfNotes, saveHighlightsToPdf, setPen, setSticky, sticky, undoInk } from "./annotations.js";
import { skipSentence, speakText, speech, stopSpeech, togglePauseSpeech } from "./speech.js";
import { goToFound, renderStats, updateBook } from "./library.js";
import { renderLibrary, renderSuggestions, scanForBooks, toggleLibrary } from "./finder.js";
import { aiSettingsFromForm, fillAiSettings, resetSummary } from "./summary.js";
import { askAboutSelection, openAsk, recapIfAway, resetAsk, showAskPane } from "./ask.js";
import { markPageKnown } from "./words.js";
import { checkScanned, hideOcrBar, loadOcr, openOcr, spawn } from "./ocr.js";
import { autoBackup, backupLibrary, backupNow, chooseBackupFolder, offerRecovery, openBackupFolder, showAutoBackupStatus, waitForLibrary } from "./backup.js";
import { checkForUpdate, checkForUpdateNow, openWelcome, remindBackup, showAbout, showWelcomeIfNew } from "./startup.js";

// ---------------------------------------------------------------------------
// Opening books
// ---------------------------------------------------------------------------
// Every jump (table of contents, links, page box, search) is remembered for Back/Forward.
for (const m of ["goToDestination", "goToPage"]) {
  const orig = linkService[m].bind(linkService);
  linkService[m] = (...args) => {
    remember();
    return orig(...args);
  };
}

// The app keeps its own copy of each PDF. Reads it back, or returns null if that copy is
// missing or unreadable (for example after the app was force-closed while saving it).
export async function readStoredPdf(id) {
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

export function newBookRecord(id, file, path) {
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
// EPUB books: shown as flowing text (reflow.js). "Fixed pages" lays the book out once as a PDF
// (desktop app), kept beside the EPUB as "<id>|pages", for the pen and notes on the page.
// ---------------------------------------------------------------------------
export const isEpub = (file) => /\.epub$/i.test(file?.name || "") || file?.type === "application/epub+zip";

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
export function epubToPdf(file, status) {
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

// A zip file (an EPUB) rather than a PDF.
export const isZipData = (buf) => {
  const b = buf && new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, Math.min(2, buf.byteLength));
  return !!b && b[0] === 0x50 && b[1] === 0x4b;
};

async function openEpub(file, path, book, id) {
  book ||= newBookRecord(id, file, path);
  book.format = "epub";
  if (path) book.path = path;
  const stored = await readStoredPdf(book.id);
  let data = stored && isZipData(stored) ? stored : null;
  if (!data) {
    // Books opened before flowing text kept only their laid-out pages: keep those as the
    // "fixed pages" copy, and the EPUB itself from now on.
    if (stored) await db.put("files", { id: `${book.id}|pages`, blob: new Blob([stored], { type: "application/pdf" }) });
    await db.put("files", { id: book.id, blob: file });
    data = await file.arrayBuffer();
  }
  await db.put("books", { ...book });
  return openEpubData(book, data);
}

async function openEpubData(book, data) {
  if (book.layout === "pages") {
    let pdf = await readStoredPdf(`${book.id}|pages`);
    if (!pdf && !isDesktop()) toast("Fixed pages are made by the desktop app. Showing flowing text.", 5000);
    else if (!pdf) {
      try {
        const out = await epubToPdf({ arrayBuffer: async () => data }, (s) => toast(s, 120000));
        const blob = new Blob([out.bytes], { type: "application/pdf" });
        await db.put("files", { id: `${book.id}|pages`, blob });
        pdf = await blob.arrayBuffer();
        toast(`“${displayName(book)}” is ready.`, 2500);
      } catch (e) {
        console.error(e);
        toast(`The pages could not be laid out (${e.message || e}). Showing flowing text.`, 8000);
      }
    }
    if (pdf) return openBook(book, pdf);
    book.layout = "flow"; // couldn't make the pages: don't try again on every open
  }
  return openFlowing(book, data);
}

// More menu: switch an EPUB between flowing text and fixed pages.
async function switchEpubLayout() {
  const book = state.book;
  if (book?.format !== "epub") return;
  await saveNow();
  book.layout = state.reflow ? "pages" : "flow";
  await db.put("books", { ...book });
  await openBookById(book.id);
}

// A small cover for the library, from the book's cover picture.
function shrinkCover(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 260 / img.naturalWidth);
      const canvas = h("canvas", { width: Math.round(img.naturalWidth * scale), height: Math.round(img.naturalHeight * scale) });
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.8));
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function openFlowing(book, data) {
  await closeCurrent();
  let parsed;
  try {
    parsed = await parseEpub(data);
  } catch (e) {
    console.error(e);
    return toast(`This EPUB could not be opened. ${e.message || e}`, 8000);
  }
  state.book = book;
  resetSummary();
  resetAsk();
  if (settings.libraryEmptied) saveSettings({ libraryEmptied: false });
  state.pageTexts.clear();
  state.back = [];
  state.fwd = [];
  state.chapters = [];
  const lastOpened = book.openedAt;
  Object.assign(book, { format: "epub", toc: parsed.toc, pages: parsed.sections.length, openedAt: Date.now() });
  if (parsed.title && !book.title) book.title = parsed.title;
  if (parsed.author && !book.author) book.author = parsed.author;
  book.pagesSeen ||= [];

  state.restoring = true;
  app.classList.add("flowing", "is-epub");
  app.classList.remove("no-book", "show-library");
  $("#epub-layout-label").textContent = "Show as fixed pages";
  applyFlowLook();
  markFlowLook();
  state.reflow = createReflow(parsed, {
    onMove: onFlowMove,
    onLink: (href) => {
      if (/^https?:/i.test(href)) return openExternal(href);
      if (href.startsWith("#")) {
        remember();
        state.reflow.goTo(href.slice(1));
      }
    },
  });
  $("#page-count").textContent = `/ ${book.pages}`;
  $("#book-title").textContent = displayName(book);
  $("#book-title").title = displayName(book);

  const [highlights, bookmarks] = await Promise.all(["highlights", "bookmarks"].map((s) => db.byBook(s, book.id)));
  state.highlights = highlights.filter((x) => x.flow); // marks made on fixed pages stay with those
  state.bookmarks = bookmarks;
  state.ink = [];
  state.stickies = [];
  state.reflow.paintHighlights(state.highlights);
  saveSettings({ lastBookId: book.id });
  if (!book.cover && parsed.cover) book.cover = await shrinkCover(parsed.cover);
  await db.put("books", { ...book });
  renderOutline();
  renderBookmarks();
  renderNotes();
  renderVocab();
  renderStats();
  updateNavButtons();
  hideOcrBar();

  await state.reflow.ready;
  if (!state.reflow) return;
  const jump = state.jump;
  state.jump = null;
  if (jump) {
    state.reflow.goTo(jump.page);
    if (jump.query) setTimeout(() => goToFound(jump.page, jump.query), 0);
  } else if (book.flowLocation) {
    state.reflow.goTo(book.flowLocation);
    showFlowMarker();
  }
  state.lastLocation = state.reflow.location();
  setTimeout(() => {
    state.restoring = false;
    if (state.reflow) onFlowMove(state.reflow.location(), state.reflow.progress());
    if (!book.lang) bookLanguage().catch(() => {}); // the book's language, found once from its words
    recapIfAway(lastOpened);
  }, 300);
  flowBox.focus();
}

// "You stopped here", at the top of the view.
function showFlowMarker() {
  $$(".resume-marker", flowBox).forEach((m) => m.remove());
  const book = flowBox.querySelector(".flow-book");
  if (!book) return;
  const marker = h("div", { class: "resume-marker", style: `top:${flowBox.scrollTop + 2}px;left:${book.offsetLeft}px;width:${book.offsetWidth}px` }, h("span", {}, "You stopped here"));
  flowBox.append(marker);
  setTimeout(() => marker.remove(), 8000);
}

let flowSaveTimer;
function onFlowMove(loc, progress) {
  if (!state.reflow || !state.book) return;
  onPage(loc.section, progress);
  if (state.restoring) return;
  state.lastLocation = { ...loc, flow: true };
  state.book.flowLocation = state.lastLocation;
  clearTimeout(flowSaveTimer);
  flowSaveTimer = setTimeout(saveNow, 400);
}

// Text size and the rest of the flowing-text look (Display menu, Ctrl +/-).
function markFlowLook() {
  const s = { ...FLOW_USUAL, ...settings };
  $$("#flow-look [data-flow-set]").forEach((g) =>
    $$("button", g).forEach((b) => b.classList.toggle("active", String(s[g.dataset.flowSet]) === b.dataset.value)),
  );
}
function setFlowLook(change) {
  saveSettings(change);
  if (state.reflow) state.reflow.refit(applyFlowLook);
  else applyFlowLook();
  markFlowLook();
}
function changeFlowSize(step) {
  const now = settings.flowSize || FLOW_USUAL.flowSize;
  const size = step ? Math.max(12, Math.min(40, now + step * (now >= 24 ? 2 : 1))) : FLOW_USUAL.flowSize;
  setFlowLook({ flowSize: size });
  toast(`Text size ${size}`, 1200);
}
$("#flow-look").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.flow === "size") return changeFlowSize(+b.dataset.step);
  const key = b.closest("[data-flow-set]")?.dataset.flowSet;
  // Numbers stay numbers (sizes, spacing); the rest are names ("serif", "justify"...).
  if (key) setFlowLook({ [key]: b.dataset.value !== "" && !isNaN(b.dataset.value) ? +b.dataset.value : b.dataset.value });
});

export async function openBookById(id) {
  const book = await db.get("books", id);
  if (!book) return toast("That book is no longer in your library.");
  const data = await readStoredPdf(id);
  if (data && isZipData(data)) return openEpubData(book, data);
  // An EPUB opened before flowing text: read the EPUB again from where it was, if it's still there.
  if (data && book.format === "epub" && book.layout !== "pages" && book.path && isDesktop() && /\.epub$/i.test(book.path) && (await openPath(book.path, { quiet: true }))) return;
  if (data) return openBook(book, data);
  // The saved copy is gone: reload it from where the file was opened, if we know.
  if (book.path && isDesktop() && (await openPath(book.path, { quiet: true }))) return;
  toast(`The stored copy of “${displayName(book)}” is missing. Open the PDF again (Ctrl+O); your place and notes are kept.`, 7000);
}

export async function closeCurrent() {
  if (!bookOpen()) return;
  await saveNow();
  stopSpeech();
  stopAutoScroll();
  if (state.reflow) {
    clearSearch();
    state.reflow.close();
    state.reflow = null;
    state.book = null;
    app.classList.remove("flowing", "is-epub");
    return;
  }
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
  app.classList.toggle("is-epub", book.format === "epub");
  $("#epub-layout-label").textContent = "Show as flowing text";
  resetSummary();
  resetAsk();
  if (settings.libraryEmptied) saveSettings({ libraryEmptied: false });
  state.pageTexts.clear();
  state.back = [];
  state.fwd = [];
  state.chapters = [];
  state.lastLocation = book.location;
  book.pages = pdf.numPages;
  book.pagesSeen ||= [];
  state.justOpened = { book, lastOpened: book.openedAt };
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
  state.highlights = state.highlights.filter((x) => !x.flow); // marks made in flowing text stay there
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

export async function makeCover(pdf, book) {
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
export const isFlip = () => settings.view === "flip";
const fitScale = () => (settings.spread || isFlip() ? "page-fit" : "auto");

function goLocation(loc) {
  if (state.reflow) return state.reflow.goTo(loc.flow ? loc : loc.pageNumber || loc.section || 1);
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
  setTimeout(() => {
    state.restoring = false;
    // Once per opening (this also runs when the pages are drawn again, after a theme change).
    const opened = state.justOpened;
    state.justOpened = null;
    if (!opened || state.book !== opened.book) return;
    if (!opened.book.lang) bookLanguage().catch(() => {});
    recapIfAway(opened.lastOpened);
  }, 300);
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

export async function saveNow() {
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

function onPage(n, progress) {
  if (!bookOpen()) return;
  $("#page-input").value = n;
  state.book.progress = progress ?? n / pageCount();
  // Reaching the last page (or the last spread) puts the book on the Finished shelf.
  const atEnd = state.reflow ? state.book.progress >= 0.995 && pageCount() > 2 : state.pdf.numPages > 2 && n >= state.pdf.numPages - (settings.spread ? 1 : 0);
  if (!state.restoring && !state.book.finishedAt && atEnd) {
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

export function scrollToPagePoint(page, fy = 0) {
  remember();
  if (state.reflow) return state.reflow.goTo({ section: page, frac: fy });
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
$("#btn-zoom-in").onclick = () => (state.reflow ? changeFlowSize(1) : viewer.increaseScale());
$("#btn-zoom-out").onclick = () => (state.reflow ? changeFlowSize(-1) : viewer.decreaseScale());
let flowWheel = 0;
flowBox.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey || !state.reflow) return;
    e.preventDefault();
    flowWheel += e.deltaY;
    if (Math.abs(flowWheel) < 80) return;
    changeFlowSize(flowWheel < 0 ? 1 : -1);
    flowWheel = 0;
  },
  { passive: false },
);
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
  const n = Math.min(Math.max(parseInt(e.target.value, 10) || 1, 1), pageCount());
  if (state.reflow) {
    remember();
    state.reflow.goTo(n);
    return flowBox.focus();
  }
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
export const searchInput = $("#search-input");
export function find(again, previous = false) {
  const query = searchInput.value.trim();
  if (!query || !bookOpen()) return;
  if (!again) remember();
  if (state.reflow) {
    state.lastQuery = query;
    const { current, total } = state.reflow.search(query, { again, previous });
    return showFindCount(total ? `${current} / ${total}` : "No results", total > 1);
  }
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
    (state.reflow ? flowBox : container).focus();
  }
});
searchInput.addEventListener("search", () => !searchInput.value && clearSearch());

// The search box stays a single icon until you need it.
export function openSearch() {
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
  state.reflow?.clearFind();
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
  if (state.reflow) return renderFlowOutline(el);
  const pdf = state.pdf;
  // EPUB books bring their own table of contents (pointing at places in the laid-out pages).
  let outline = state.book?.toc?.length ? state.book.toc : await pdf.getOutline();
  if (pdf !== state.pdf) return;
  // A top entry that leads nowhere but holds nearly everything (like "Local Disk"): show what's inside it.
  const total = (items) => items.reduce((n, it) => n + 1 + total(it.items || []), 0);
  const all = total(outline || []);
  if (outline) outline = outline.flatMap((it) => (!it.dest && !it.url && it.items?.length && total(it.items) >= all * 0.8 ? it.items : [it]));
  if (!outline?.length) {
    el.append(h("div", { class: "empty hint" }, h("div", { class: "hint-icons" }, icon("toc")), h("p", {}, "No contents", h("br"), h("span", { class: "muted" }, "This PDF has no table of contents"))));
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

// Flowing text: the book's own contents (or a heading per section when it has none).
function renderFlowOutline(el) {
  const flow = state.reflow;
  let toc = state.book.toc?.length ? state.book.toc : flow.headings();
  const total = (items) => items.reduce((n, it) => n + 1 + total(it.items || []), 0);
  const all = total(toc);
  toc = toc.flatMap((it) => (!it.dest && it.items?.length && total(it.items) >= all * 0.8 ? it.items : [it]));
  if (!toc.length) return el.append(h("div", { class: "empty hint" }, h("div", { class: "hint-icons" }, icon("toc")), h("p", {}, "No contents", h("br"), h("span", { class: "muted" }, "This book has no table of contents"))));
  const build = (items, depth) =>
    h("ul", {}, items.map((it) => {
      const page = it.dest ? flow.sectionOfDest(it.dest) : 0;
      const a = h("a", { title: it.title, onclick: () => it.dest && (remember(), flow.goTo(it.dest)) }, it.title);
      if (page) {
        a.dataset.page = page;
        if (depth < 2 && !state.chapters.some((c) => c.page === page)) state.chapters.push({ title: it.title, page });
      }
      return h("li", {}, a, it.items?.length ? build(it.items, depth + 1) : null);
    }));
  el.append(build(toc, 0));
  state.chapters.sort((a, b) => a.page - b.page);
  markCurrentChapter(currentPage());
}

export function currentChapter(n) {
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
export async function getPageText(n) {
  if (state.reflow) return state.reflow.text(n);
  if (state.pageTexts.has(n)) return state.pageTexts.get(n);
  const page = await state.pdf.getPage(n);
  const tc = await page.getTextContent();
  const text = tc.items.map((i) => (i.str ?? "") + (i.hasEOL ? "\n" : "")).join("").replace(/[ \t]+/g, " ");
  state.pageTexts.set(n, text);
  return text;
}

function updateBookmarkButton() {
  const n = currentPage();
  $("#btn-bookmark").classList.toggle("on", state.bookmarks.some((b) => b.page === n));
}

async function toggleBookmark() {
  if (!bookOpen()) return;
  const n = currentPage();
  const existing = state.bookmarks.find((b) => b.page === n);
  if (existing) {
    await db.delete("bookmarks", existing.id);
    state.bookmarks = state.bookmarks.filter((b) => b !== existing);
    toast(`Bookmark on ${placeName(n)} removed`);
  } else {
    // Flowing text: the words at the top of the screen; a PDF: the start of the page.
    const at = state.reflow?.offsetAtTop();
    const text = (await getPageText(n)).slice(at?.section === n ? at.offset : 0).replace(/\s+/g, " ").trim();
    const b = { id: uid(), bookId: state.book.id, page: n, location: state.lastLocation, label: text.slice(0, 110), createdAt: Date.now() };
    await db.put("bookmarks", b);
    state.bookmarks.push(b);
    toast(`${placeName(n)} bookmarked`);
  }
  updateBookmarkButton();
  renderBookmarks();
}

function renderBookmarks() {
  const el = $("#bookmark-list");
  el.textContent = "";
  if (!state.bookmarks.length) {
    el.append(h("div", { class: "empty hint" }, h("div", { class: "hint-icons" }, icon("bookmark")), h("p", {}, "No bookmarks yet", h("br"), h("span", { class: "muted" }, "Ctrl+D marks this page"))));
    return;
  }
  for (const b of [...state.bookmarks].sort((a, c) => a.page - c.page)) {
    const place = placeName(b.page);
    // Don't say the chapter twice when the page starts with its title.
    const fold = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    let snippet = b.label || "";
    const head = state.reflow ? fold(place) : "";
    if (head && fold(snippet).startsWith(head)) {
      const words = head.split(" ").length;
      snippet = snippet.split(/\s+/).slice(words).join(" ").replace(/^[\s.:,;—–-]+/, "");
    }
    el.append(
      h(
        "div",
        { class: "list-item", onclick: () => (remember(), goLocation(b.location || { pageNumber: b.page })) },
        h(
          "div",
          { class: "row" },
          h("strong", {}, place),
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
        snippet ? h("div", { class: "snippet" }, snippet) : null,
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
  return +el?.closest?.(".page")?.dataset.pageNumber || +el?.closest?.(".bc-chapter")?.dataset.n || null;
}

function checkSelection() {
  const sel = getSelection();
  const text = sel.toString().replace(/\s+/g, " ").trim();
  if (!text || !sel.rangeCount || !(container.contains(sel.anchorNode) || flowBox.contains(sel.anchorNode))) {
    hideSelectionBar();
    return;
  }
  const range = sel.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  state.selection = { text, range: range.cloneRange(), page: pageOfNode(sel.anchorNode) };
  // A word or a few: translate and define; a longer passage: translate.
  selBar.querySelector('[data-act="lookup"] .lbl').textContent = text.split(" ").length > 4 ? "Translate" : "Look up";
  selBar.hidden = false;
  const bw = selBar.offsetWidth;
  const top = rect.top > 70 ? rect.top - selBar.offsetHeight - 8 : rect.bottom + 8;
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - bw / 2), innerWidth - bw - 8);
  selBar.style.top = `${top}px`;
  selBar.style.left = `${left}px`;
}
export function hideSelectionBar() {
  selBar.hidden = true;
}
document.addEventListener("mouseup", (e) => {
  if (selBar.contains(e.target)) return;
  setTimeout(checkSelection, 10);
});
container.addEventListener("scroll", hideSelectionBar, { passive: true });
flowBox.addEventListener("scroll", hideSelectionBar, { passive: true });

selBar.addEventListener("click", (e) => {
  const act = e.target.closest("button")?.dataset.act;
  if (act) runAction(act);
});

function runAction(act) {
  const sel = state.selection;
  if (!sel) return;
  if (act === "lookup") lookupWord(sel);
  else if (act === "wiki") lookupWiki(sel);
  else if (act === "speak") speakText(sel.text, bookLang());
  else if (act === "highlight") createHighlight("yellow");
  else if (act === "copy") navigator.clipboard.writeText(sel.text).then(() => toast("Copied"));
  else if (act === "ask") askAboutSelection(sel);
  if (act !== "speak" && act !== "copy") hideSelectionBar();
}

// Shift+S: hear the newest answer (Ask tab) or the newest look-up (the word, or the translation).
function listenLatest() {
  const askOpen = !app.classList.contains("hide-panel") && $('[data-tab="summary"]').classList.contains("active");
  const btn = askOpen
    ? [...$$("#ask-thread .ask-listen button")].at(-1)
    : $("#lookup .card")?.querySelector('button[title="Pronounce"], button[title="Listen"]');
  if (btn) return btn.click();
  toast(askOpen ? "No answer to listen to yet." : "Look up a word first (double-click it), then Shift+S says it.");
}

export function sentenceAround(page, text) {
  const tl = page && !state.reflow && viewer.getPageView(page - 1)?.div.querySelector(".textLayer");
  const all = ((state.reflow && page ? state.reflow.text(page) : tl?.textContent) || "").replace(/\s+/g, " ");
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
  const band = state.reflow ? (settings.flowSize || FLOW_USUAL.flowSize) * (settings.flowLine || FLOW_USUAL.flowLine) + 10 : Math.max(30, 26 * viewer.currentScale);
  ruler.querySelector(".top").style.height = `${Math.max(0, y - band / 2)}px`;
  ruler.querySelector(".bottom").style.height = `${Math.max(0, r.height - y - band / 2)}px`;
});
export const auto = { on: false, paused: false, last: 0, acc: 0 };
function startAutoScroll() {
  auto.on = true;
  auto.paused = false;
  auto.last = performance.now();
  $("#autoscroll-bar").hidden = false;
  setMenuToggle("autoscroll", true);
  requestAnimationFrame(stepAutoScroll);
}
export function stopAutoScroll() {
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
    if (px && state.reflow) {
      flowBox.scrollTop += px;
      auto.acc -= px;
      state.lastActivity = Date.now();
    } else if (px) {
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
  app.style.setProperty("--flow-bg", colors?.background || "#ffffff");
  app.style.setProperty("--flow-fg", colors?.foreground || "#1a1a1a");
  app.classList.toggle("flow-recolor", !!colors);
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
export function closePopovers(except) {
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

export function setMenuToggle(cmd, on) {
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
  welcome: () => openWelcome(),
  checkUpdate: () => checkForUpdateNow(),
  saveHighlights: () => saveHighlightsToPdf(),
  epubLayout: () => switchEpubLayout(),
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
  f.recapOnReturn.checked = settings.recapOnReturn !== false;
  f.checkUpdates.checked = settings.checkUpdates !== false;
  showAbout();
  fillAiSettings(f);
  f.autoBackupKeep.value = String(settings.autoBackupKeep || 5);
  showRate();
  showAutoBackupStatus();
}
export function openSettings(section) {
  fillSettingsForm();
  if (section) showSettingsSection(section);
  $("#settings-saved").textContent = "";
  $("#settings-dialog").showModal();
}
function showSettingsSection(name) {
  for (const el of $$("#settings-dialog [data-section]")) el.classList.toggle("active", el.dataset.section === name);
  $("#settings-form .dialog-body").scrollTop = 0;
}
$(".settings-nav").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-section]");
  if (b) showSettingsSection(b.dataset.section);
});
const showRate = () => ($("#rate-val").textContent = `${(+$("#settings-form").rate.value || 1).toFixed(1)}×`);
$("#settings-form").rate.addEventListener("input", showRate);
// Settings save themselves as you change them (no Save button to hunt for).
let settingsSaveTimer = 0;
let savedNoteTimer = 0;
function saveSettingsForm() {
  settingsSaveTimer = 0;
  const f = $("#settings-form");
  const wasAuto = settings.autoBackup;
  if (f.bookLanguage.value !== settings.bookLanguage) settings.bookLanguageChosen = true;
  saveSettings({
    bookLanguage: f.bookLanguage.value,
    bookLanguageChosen: !!settings.bookLanguageChosen,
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
    recapOnReturn: f.recapOnReturn.checked,
    checkUpdates: f.checkUpdates.checked,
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
export function queueSettingsSave(delay) {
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
// Tabs, panels, toolbar buttons, keyboard, drag & drop
// ---------------------------------------------------------------------------
export function selectTab(group, tab) {
  const nav = $(`[data-tabs="${group}"]`);
  $$("button", nav).forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("button.active", nav)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  $$(".pane", nav.parentElement).forEach((p) => p.classList.toggle("active", p.dataset.pane === tab));
  if (tab === "stats") renderStats();
  if (tab === "vocab") renderVocab();
  if (tab === "pages") buildThumbs();
  if (tab === "notes") renderPdfNotes();
  if (tab === "summary") showAskPane();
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
// Side panels: drag the inner edge to resize; double-click it for the usual width.
const PANEL_SIZES = { sidebar: { key: "sidebarWidth", css: "--sidebar-w", usual: 296 }, panel: { key: "panelWidth", css: "--panel-w", usual: 320 } };
const clampWidth = (w) => Math.round(Math.max(200, Math.min(w, 640, innerWidth * 0.45)));
function applyPanelWidths() {
  for (const p of Object.values(PANEL_SIZES)) app.style.setProperty(p.css, `${clampWidth(settings[p.key] || p.usual)}px`);
}
for (const [id, p] of Object.entries(PANEL_SIZES)) {
  const aside = $(`#${id}`);
  const grip = h("div", { class: "resizer", title: "Drag to resize (double-click: usual width)" });
  aside.append(grip);
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("dragging");
    document.body.classList.add("resizing");
    const startX = e.clientX;
    const startW = aside.getBoundingClientRect().width;
    const dir = id === "sidebar" ? 1 : -1;
    const move = (ev) => app.style.setProperty(p.css, `${clampWidth(startW + dir * (ev.clientX - startX))}px`);
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.classList.remove("dragging");
      document.body.classList.remove("resizing");
      saveSettings({ [p.key]: Math.round(aside.getBoundingClientRect().width) });
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up, { once: true });
    grip.addEventListener("lostpointercapture", up, { once: true });
  });
  grip.addEventListener("dblclick", () => {
    saveSettings({ [p.key]: p.usual });
    applyPanelWidths();
  });
}
applyPanelWidths();
addEventListener("resize", applyPanelWidths);

export function setPanel(on) {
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
  // Settings (, or Ctrl+,) and this list of keys (?) work everywhere, library included.
  if (e.key === "," && (ctrl || (!typing && !e.altKey))) return e.preventDefault(), openSettings();
  if (e.key === "?" && !typing && !ctrl && !e.altKey) return $("#shortcuts-dialog").showModal();
  if (!bookOpen() || app.classList.contains("show-library")) return; // reading keys only work in the book
  if (ctrl && k === "f") return e.preventDefault(), openSearch();
  if (ctrl && k === "d") return e.preventDefault(), toggleBookmark();
  if (state.reflow && ctrl && (k === "=" || k === "+" || k === "-" || k === "0")) return e.preventDefault(), changeFlowSize(k === "0" ? 0 : k === "-" ? -1 : 1);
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
  // Text selected: one letter does what the bar's buttons do.
  if (state.selection && !selBar.hidden) {
    const act = { t: "lookup", d: "lookup", w: "wiki", h: "highlight", i: "ask", q: "ask", c: "copy", s: "speak" }[k];
    if (act) return e.preventDefault(), runAction(act);
  }
  // Moving around
  if (e.key === "/") return e.preventDefault(), openSearch();
  if (k === "g") {
    e.preventDefault();
    const box = $("#page-input");
    box.focus();
    return box.select();
  }
  if (e.key === "Home" || e.key === "End") {
    e.preventDefault();
    remember();
    return goToPage(e.key === "Home" ? 1 : pageCount());
  }
  if (e.key === "Backspace") return e.preventDefault(), goBack();
  // Panels and tools
  if (k === "c") return setSidebar(app.classList.contains("hide-sidebar"));
  if (k === "l") return setPanel(app.classList.contains("hide-panel"));
  if (k === "q") {
    e.preventDefault();
    openAsk();
    return $("#ask-input").focus();
  }
  if (k === "s" && e.shiftKey) return listenLatest();
  if (k === "s") return $("#btn-read").click();
  if (e.key === "=" || e.key === "+" || e.key === "-") {
    const step = e.key === "-" ? -1 : 1;
    if (state.reflow) return changeFlowSize(step);
    return step > 0 ? viewer.increaseScale() : viewer.decreaseScale();
  }
  if (e.key === " " && auto.on) return e.preventDefault(), (auto.paused = !auto.paused);
  if (state.reflow) {
    // Flowing text: ← → go to the previous / next part of the book; the other keys scroll.
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      remember();
      const loc = state.reflow.location();
      return state.reflow.goTo(e.key === "ArrowRight" ? loc.section + 1 : loc.frac > 0.02 ? loc.section : loc.section - 1);
    }
    if (k === "2" || e.key === "F2" || k === "p" || k === "n") return;
  }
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
  if (k === "k" && settings.markNewWords) return markPageKnown();
  if (k === "p") return setPen(!pen.on);
  if (k === "n") return setSticky(!sticky.placing);
});

// ---------------------------------------------------------------------------
// Desktop: open PDFs from Explorer ("Open with", double-click)
// ---------------------------------------------------------------------------
// A double-clicked PDF starts a small hidden copy of the app (see js/launcher.js) that
// leaves the file name in open-request.json and quits. This window picks it up.
export async function readPathAsFile(path) {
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
// First launch: a short welcome. Later: a reminder if the library goes 2 weeks without a backup.
if (libraryOk && !openedFromExplorer) await showWelcomeIfNew();
if (libraryOk) setTimeout(remindBackup, 60000);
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
  // New version on GitHub: checked a little after startup, at most once a day.
  setTimeout(checkForUpdate, 30000);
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
