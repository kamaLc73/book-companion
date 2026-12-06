import { db, uid, settings, saveSettings } from "./db.js";
import { translate, define, explain, LANGUAGES, languageName } from "./services.js";
import { THEMES, resolveTheme } from "./themes.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const app = $("#app");
const isDesktop = () => !!(window.NL_PORT && window.Neutralino);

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

function openExternal(url) {
  if (!/^https?:\/\//i.test(url)) return;
  if (isDesktop()) Neutralino.os.open(url);
  else window.open(url, "_blank", "noopener");
}

async function saveTextFile(name, text) {
  if (isDesktop()) {
    try {
      const path = await Neutralino.os.showSaveDialog("Save", { defaultPath: name });
      if (path) {
        await Neutralino.filesystem.writeFile(path, text);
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
async function openFile(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return toast("Please choose a PDF file.");
  const id = `${file.name}|${file.size}|${file.lastModified}`;
  let book = await db.get("books", id);
  if (!book) {
    await db.put("files", { id, blob: file });
    book = {
      id,
      name: file.name.replace(/\.pdf$/i, ""),
      size: file.size,
      addedAt: Date.now(),
      location: null,
      progress: 0,
      totalSeconds: 0,
      pagesSeen: [],
      pages: 0,
    };
    await db.put("books", book);
  }
  await openBook(book, await file.arrayBuffer());
}

async function openBookById(id) {
  const [book, file] = await Promise.all([db.get("books", id), db.get("files", id)]);
  if (!book || !file) return toast("That book is no longer in your library.");
  await openBook(book, await file.blob.arrayBuffer());
}

async function closeCurrent() {
  if (!state.pdf) return;
  await saveNow();
  stopSpeech();
  stopAutoScroll();
  const old = state.pdf;
  state.pdf = null;
  state.book = null;
  viewer.setDocument(null);
  linkService.setDocument(null);
  await old.destroy();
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
  viewer.setDocument(pdf);
  linkService.setDocument(pdf, null);

  app.classList.remove("no-book", "show-library");
  $("#page-count").textContent = `/ ${pdf.numPages}`;
  $("#book-title").textContent = displayName(book);
  $("#book-title").title = displayName(book);
  document.title = `${displayName(book)} — Book Companion`;

  [state.highlights, state.bookmarks] = await Promise.all([db.byBook("highlights", book.id), db.byBook("bookmarks", book.id)]);
  saveSettings({ lastBookId: book.id });
  await db.put("books", { ...book });
  renderOutline();
  renderBookmarks();
  renderNotes();
  renderVocab();
  renderStats();
  updateNavButtons();
  if (!book.cover) makeCover(pdf, book);
  container.focus();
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
function scaleFromLocation(scale) {
  // pdf.js reports numeric zoom as a percentage (125) and presets as names ("page-width").
  if (typeof scale === "number") return String(scale / 100);
  return scale || "page-width";
}

function goLocation(loc) {
  viewer.scrollPageIntoView({
    pageNumber: loc.pageNumber,
    destArray: [null, { name: "XYZ" }, loc.left ?? 0, loc.top ?? null, null],
    allowNegativeOffset: true,
  });
}

eventBus.on("pagesinit", () => {
  const loc = state.pendingRestore;
  state.pendingRestore = null;
  viewer.currentScaleValue = scaleFromLocation(loc?.scale);
  if (loc) {
    goLocation(loc);
    if (state.showMarker) {
      showResumeMarker(loc);
      const pct = Math.round((loc.pageNumber / state.pdf.numPages) * 100);
      showResumeToast(`Welcome back — page ${loc.pageNumber} of ${state.pdf.numPages} (${pct}%)`);
    }
  }
  state.showMarker = false;
  // Let the scroll settle before saving positions again.
  setTimeout(() => (state.restoring = false), 300);
  updateZoomSelect();
  onPage(viewer.currentPageNumber);
});

function showResumeMarker(loc) {
  const pv = viewer.getPageView(loc.pageNumber - 1);
  if (!pv) return;
  const y = loc.top == null ? 0 : pv.viewport.convertToViewportPoint(loc.left ?? 0, loc.top)[1];
  // Lives in the scrolling viewer (not the page) so page re-renders don't wipe it.
  const top = pv.div.offsetTop + pv.div.clientTop + Math.max(0, y + 2);
  const marker = h("div", { class: "resume-marker", style: `top:${top}px;left:${pv.div.offsetLeft}px;width:${pv.div.offsetWidth}px` }, h("span", {}, "You stopped here"));
  $("#viewer").append(marker);
  setTimeout(() => marker.remove(), 5000);
}

function showResumeToast(text) {
  const t = $("#resume-toast");
  t.textContent = text;
  t.hidden = false;
  setTimeout(() => (t.hidden = true), 3500);
}

let saveTimer;
eventBus.on("updateviewarea", ({ location }) => {
  if (!state.book || state.restoring) return;
  state.lastLocation = { pageNumber: location.pageNumber, top: location.top, left: location.left, scale: location.scale };
  state.book.location = state.lastLocation;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
});

async function saveNow() {
  clearTimeout(saveTimer);
  if (state.book) await db.put("books", { ...state.book, updatedAt: Date.now() });
}

// Called by the desktop shell right before the window closes.
window.__beforeExit = saveNow;
addEventListener("pagehide", saveNow);
document.addEventListener("visibilitychange", () => document.hidden && saveNow());

// ---------------------------------------------------------------------------
// Page changes, progress, back/forward
// ---------------------------------------------------------------------------
eventBus.on("pagechanging", ({ pageNumber }) => onPage(pageNumber));

function onPage(n) {
  if (!state.pdf) return;
  $("#page-input").value = n;
  state.book.progress = n / state.pdf.numPages;
  $("#progress-bar div").style.width = `${state.book.progress * 100}%`;
  markSeen(n);
  updateBookmarkButton();
  markCurrentChapter(n);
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
function updateNavButtons() {
  $("#btn-back").disabled = !state.back.length;
  $("#btn-fwd").disabled = !state.fwd.length;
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
$("#btn-zoom-in").onclick = () => viewer.increaseScale();
$("#btn-zoom-out").onclick = () => viewer.decreaseScale();
container.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey || !state.pdf) return;
    e.preventDefault();
    e.deltaY < 0 ? viewer.increaseScale() : viewer.decreaseScale();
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
    const a = e.target.closest(".annotationLayer a[href]");
    if (a && /^https?:/i.test(a.href)) {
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
function clearSearch() {
  state.lastQuery = "";
  $("#search-count").textContent = "";
  eventBus.dispatch("findbarclose", { source: searchInput });
}
eventBus.on("updatefindmatchescount", ({ matchesCount }) => {
  $("#search-count").textContent = matchesCount.total ? `${matchesCount.current} / ${matchesCount.total}` : "";
});
eventBus.on("updatefindcontrolstate", ({ state: st, matchesCount }) => {
  if (st === pdfjsViewer.FindState.NOT_FOUND) $("#search-count").textContent = "No results";
  else if (matchesCount?.total) $("#search-count").textContent = `${matchesCount.current} / ${matchesCount.total}`;
});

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

async function renderOutline() {
  const el = $("#outline");
  el.textContent = "";
  const pdf = state.pdf;
  const outline = await pdf.getOutline();
  if (pdf !== state.pdf) return;
  if (!outline?.length) {
    el.append(h("div", { class: "empty" }, "This PDF has no table of contents."));
    return;
  }
  const pending = [];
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
          pending.push(pageOfDest(it.dest).then((p) => p && (a.dataset.page = p) && state.chapters.push({ title: it.title, page: p })));
        return h("li", {}, a, it.items?.length ? build(it.items, depth + 1) : null);
      }),
    );
  el.append(build(outline, 0));
  await Promise.all(pending);
  state.chapters.sort((a, b) => a.page - b.page);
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
  const body = h("div", { class: "loading" }, "Looking it up");
  const card = h(
    "div",
    { class: "card" },
    h("div", { class: "kicker" }, h("span", {}, kind), h("button", { class: "icon", title: "Dismiss", onclick: () => card.remove() }, icon("close"))),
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
      body.append(...nodes);
    },
    fail(err) {
      body.className = "error";
      body.textContent = err?.message || String(err);
    },
  };
}

async function lookupTranslate(sel) {
  const card = lookupCard(`Translation → ${languageName(settings.targetLanguage)}`, sel.text);
  try {
    const out = await translate(sel.text);
    const short = sel.text.split(" ").length <= 4;
    card.done(
      h("div", { class: "result" }, out),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "small", onclick: () => navigator.clipboard.writeText(out).then(() => toast("Copied")) }, icon("copy"), "Copy"),
        h("button", { class: "small", onclick: () => speakText(out, settings.targetLanguage) }, icon("speak"), "Listen"),
        short
          ? h("button", { class: "small", onclick: () => saveVocab({ word: sel.text, translation: out, sel }) }, icon("save"), "Save word")
          : null,
      ),
    );
  } catch (e) {
    card.fail(e);
  }
}

async function lookupDefine(sel) {
  const card = lookupCard("Dictionary", null);
  try {
    const d = await define(sel.text, bookLang());
    const firstDef = d.meanings[0]?.definitions[0]?.text || "";
    const audio = d.audio ? new Audio(d.audio) : null;
    card.done(
      h("h3", {}, d.word, d.phonetic ? h("span", { class: "muted", style: "font-weight:400;font-size:14px" }, d.phonetic) : null),
      ...d.meanings.map((m) => [
        h("div", { class: "pos" }, m.partOfSpeech || ""),
        h("ol", {}, m.definitions.map((df) => h("li", {}, df.text, df.example ? h("div", { class: "example" }, `“${df.example}”`) : null))),
        m.synonyms?.length ? h("div", { class: "muted small-text" }, `Synonyms: ${m.synonyms.join(", ")}`) : null,
      ]).flat(),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "small primary", onclick: () => saveVocab({ word: d.word, definition: firstDef, sel }) }, icon("save"), "Save to vocabulary"),
        h("button", { class: "small", onclick: () => (audio ? audio.play() : speakText(d.word, bookLang())) }, icon("speak"), "Pronounce"),
        h("button", { class: "small", onclick: () => lookupTranslate({ ...sel, text: d.word }) }, icon("translate"), "Translate"),
      ),
      h("div", { class: "muted small-text", style: "margin-top:8px" }, `Source: ${d.source}`),
    );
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
      h("div", { class: "actions" }, h("button", { class: "small", onclick: () => openExternal(w.url) }, icon("globe"), "Read on Wikipedia")),
    );
  } catch (e) {
    card.fail(e);
  }
}

// ---------------------------------------------------------------------------
// Vocabulary & flashcards
// ---------------------------------------------------------------------------
async function saveVocab({ word, definition = "", translation = "", sel }) {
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
  toast(`“${word}” saved to vocabulary`);
  renderVocab();
  if (!translation && settings.bookLanguage !== settings.targetLanguage) {
    translate(word)
      .then(async (t) => {
        entry.translation = t;
        await db.put("vocab", entry);
        renderVocab();
      })
      .catch(() => {});
  }
}

async function renderVocab() {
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
  if (!review.queue.length) return toast("Nothing to review right now. Come back tomorrow!");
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

function renderNotes() {
  const el = $("#notes-list");
  el.textContent = "";
  if (!state.highlights.length) {
    el.append(h("div", { class: "empty" }, "Select text and choose the pen to highlight it. Click a highlight here to add a note."));
    return;
  }
  for (const hl of [...state.highlights].sort((a, b) => a.page - b.page || a.rects[0].y - b.rects[0].y)) {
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
const speech = { token: 0, reading: false };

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
    u.onend = u.onerror = () => resolve();
    speechSynthesis.speak(u);
  });
}

async function speakText(text, lang) {
  stopSpeech();
  const token = speech.token;
  showSpeechBar("Speaking…");
  for (const s of sentences(text)) {
    if (token !== speech.token) return;
    await utter(s, lang);
  }
  if (token === speech.token) stopSpeech();
}

async function readAloud() {
  if (speech.reading) return stopSpeech();
  stopSpeech();
  const token = speech.token;
  speech.reading = true;
  $("#btn-read").classList.add("on");
  for (let p = viewer.currentPageNumber; p <= state.pdf.numPages; p++) {
    if (token !== speech.token) return;
    if (viewer.currentPageNumber !== p) viewer.currentPageNumber = p;
    showSpeechBar(`Reading page ${p}`);
    for (const s of sentences(await getPageText(p))) {
      if (token !== speech.token) return;
      state.lastActivity = Date.now();
      await utter(s, bookLang());
    }
  }
  if (token === speech.token) stopSpeech();
}

function showSpeechBar(label) {
  $("#speech-label").textContent = label;
  $("#speech-bar").hidden = false;
}
function stopSpeech() {
  speech.token++;
  speech.reading = false;
  speechSynthesis.cancel();
  $("#speech-bar").hidden = true;
  $("#btn-read").classList.remove("on");
}
$("#btn-speech-stop").onclick = stopSpeech;
$("#btn-read").onclick = () => state.pdf && readAloud();

// ---------------------------------------------------------------------------
// Reading ruler, auto-scroll, focus mode
// ---------------------------------------------------------------------------
const ruler = $("#ruler");
function setRuler(on) {
  saveSettings({ ruler: on });
  ruler.hidden = !on;
  $("#btn-ruler").classList.toggle("on", on);
}
$("#reader").addEventListener("mousemove", (e) => {
  if (ruler.hidden) return;
  const r = $("#reader").getBoundingClientRect();
  const y = e.clientY - r.top;
  const band = Math.max(30, 26 * viewer.currentScale);
  ruler.querySelector(".top").style.height = `${Math.max(0, y - band / 2)}px`;
  ruler.querySelector(".bottom").style.height = `${Math.max(0, r.height - y - band / 2)}px`;
});
$("#btn-ruler").onclick = () => setRuler(ruler.hidden);

const auto = { on: false, paused: false, last: 0, acc: 0 };
function startAutoScroll() {
  auto.on = true;
  auto.paused = false;
  auto.last = performance.now();
  $("#autoscroll-bar").hidden = false;
  $("#btn-autoscroll").classList.add("on");
  requestAnimationFrame(stepAutoScroll);
}
function stopAutoScroll() {
  auto.on = false;
  $("#autoscroll-bar").hidden = true;
  $("#btn-autoscroll").classList.remove("on");
}
function stepAutoScroll(t) {
  if (!auto.on) return;
  const dt = Math.min(0.1, (t - auto.last) / 1000);
  auto.last = t;
  if (!auto.paused) {
    auto.acc += dt * +$("#autoscroll-speed").value;
    const px = Math.floor(auto.acc);
    if (px) {
      container.scrollTop += px;
      auto.acc -= px;
      state.lastActivity = Date.now();
    }
  }
  requestAnimationFrame(stepAutoScroll);
}
$("#btn-autoscroll").onclick = () => (auto.on ? stopAutoScroll() : startAutoScroll());
$("#btn-autoscroll-stop").onclick = stopAutoScroll;
$("#autoscroll-speed").value = settings.autoScrollSpeed || 35;
$("#autoscroll-speed").oninput = (e) => saveSettings({ autoScrollSpeed: +e.target.value });

function toggleFocus(force) {
  const on = app.classList.toggle("focus", force);
  if (on) toast("Focus mode — press Esc or F to exit");
}
$("#btn-focus").onclick = () => toggleFocus();

// ---------------------------------------------------------------------------
// Themes & brightness
// ---------------------------------------------------------------------------
function applyTheme(name, rerender = true) {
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
      state.showMarker = false;
      viewer.setDocument(state.pdf);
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
function applyBrightness() {
  $("#dimmer").style.opacity = ((100 - settings.brightness) / 100) * 0.85;
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => settings.theme === "auto" && applyTheme("auto"));

function togglePopover(pop, anchor) {
  if (!pop.hidden) return (pop.hidden = true);
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  pop.style.top = `${r.bottom + 8}px`;
  pop.style.left = `${Math.min(innerWidth - pop.offsetWidth - 8, r.left - pop.offsetWidth / 2 + r.width / 2)}px`;
}
$("#btn-theme").onclick = (e) => {
  e.stopPropagation();
  togglePopover($("#theme-pop"), e.currentTarget);
};
document.addEventListener("mousedown", (e) => {
  const pop = $("#theme-pop");
  if (!pop.hidden && !pop.contains(e.target) && !e.target.closest("#btn-theme")) pop.hidden = true;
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

function ring(pct) {
  const r = 26;
  const c = 2 * Math.PI * r;
  const svg = `<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="${r}" stroke="var(--border)" stroke-width="7" fill="none"/>
    <circle cx="32" cy="32" r="${r}" stroke="var(--accent)" stroke-width="7" fill="none" stroke-linecap="round"
      stroke-dasharray="${c * pct} ${c}" transform="rotate(-90 32 32)"/></svg>`;
  const wrap = h("div");
  wrap.innerHTML = svg; // static markup with numbers only
  return wrap.firstElementChild;
}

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
  el.append(
    h("div", { class: "goal" }, ring(Math.min(1, today.seconds / goal)),
      h("div", {}, h("div", { style: "font-size:18px;font-weight:650" }, `${Math.floor(today.seconds / 60)} / ${settings.dailyGoalMinutes} min`),
        h("div", { class: "muted small-text" }, today.seconds >= goal ? "Daily goal reached 🎉" : "Today's reading goal"))),
    h("div", { class: "stat-grid" },
      stat(`${streak} day${streak === 1 ? "" : "s"}`, "Reading streak"),
      stat(String(today.pages), "New pages today"),
      stat(`${Math.round((cur / b.pages) * 100)}%`, `Page ${cur} of ${b.pages}`),
      stat(fmtDuration(b.totalSeconds || 0), "Time in this book"),
      stat(perPage ? fmtDuration(left * perPage) : "—", perPage ? "Left in book" : "Left in book (after a few pages)"),
      stat(perPage && nextChapter ? fmtDuration((nextChapter.page - cur) * perPage) : "—", chapter ? `Left in “${chapter.title.slice(0, 28)}”` : "Left in chapter"),
    ),
    h("div", { class: "muted small-text", style: "margin:4px 0 6px" }, "Last 7 days"),
    h("div", { class: "week" }, week.map((w) =>
      h("div", { class: "day", title: fmtDuration(w.sec) }, h("div", { class: "col", style: `height:${(w.sec / max) * 70}%` }), w.label))),
  );
}
function stat(value, label) {
  return h("div", { class: "stat" }, h("div", { class: "value" }, value), h("div", { class: "label" }, label));
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------
async function renderLibrary() {
  const books = (await db.all("books")).sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0));
  const grid = $("#book-grid");
  const cont = $("#continue");
  grid.textContent = "";
  cont.textContent = "";
  $("#library-heading").hidden = !books.length;
  const last = books.find((b) => b.location);
  if (last) {
    const pct = Math.round((last.progress || 0) * 100);
    cont.append(
      h("div", { class: "continue-card", onclick: () => openBookById(last.id) },
        last.cover ? h("img", { src: last.cover, alt: "" }) : h("div", { class: "cover-ph" }),
        h("div", { style: "flex:1;min-width:0" },
          h("div", { class: "eyebrow" }, "Continue reading"),
          h("h3", {}, displayName(last)),
          h("div", { class: "muted" }, `Page ${last.location.pageNumber} of ${last.pages} · ${pct}% · ${fmtDuration(last.totalSeconds || 0)} read`),
          h("div", { class: "bar" }, h("div", { style: `width:${pct}%` })))),
    );
  }
  for (const b of books) {
    const pct = Math.round((b.progress || 0) * 100);
    grid.append(
      h("div", { class: "book-card", onclick: () => openBookById(b.id) },
        h("div", { class: "cover" }, b.cover ? h("img", { src: b.cover, alt: "" }) : displayName(b)),
        h("button", {
          class: "icon remove",
          title: "Remove from library",
          onclick: async (e) => {
            e.stopPropagation();
            if (!confirm(`Remove “${displayName(b)}” from your library?\nIts highlights, bookmarks and reading position are deleted too. The PDF file on your disk is not touched.`)) return;
            await removeBook(b.id);
          },
        }, icon("trash")),
        h("div", { class: "name", title: displayName(b) }, displayName(b)),
        h("div", { class: "meta" }, b.pages ? `${pct}% · ${b.pages} pages` : ""),
        h("div", { class: "bar" }, h("div", { style: `width:${pct}%` }))),
    );
  }
}

async function removeBook(id) {
  if (state.book?.id === id) {
    await closeCurrent();
    app.classList.add("no-book");
  }
  for (const store of ["highlights", "bookmarks"]) for (const x of await db.byBook(store, id)) await db.delete(store, x.id);
  await db.delete("files", id);
  await db.delete("books", id);
  if (settings.lastBookId === id) saveSettings({ lastBookId: null });
  renderLibrary();
}

async function toggleLibrary() {
  if (app.classList.contains("no-book")) return;
  await saveNow();
  const show = app.classList.toggle("show-library");
  if (show) renderLibrary();
}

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
}
$("#btn-settings").onclick = () => {
  fillSettingsForm();
  $("#settings-dialog").showModal();
};
$("#settings-dialog").addEventListener("close", () => {
  if ($("#settings-dialog").returnValue !== "save") return;
  const f = $("#settings-form");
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
  });
  renderStats();
  toast("Settings saved");
});

// ---------------------------------------------------------------------------
// Tabs, panels, toolbar buttons, keyboard, drag & drop
// ---------------------------------------------------------------------------
function selectTab(group, tab) {
  const nav = $(`[data-tabs="${group}"]`);
  $$("button", nav).forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".pane", nav.parentElement).forEach((p) => p.classList.toggle("active", p.dataset.pane === tab));
  if (tab === "stats") renderStats();
  if (tab === "vocab") renderVocab();
}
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
$("#btn-back").onclick = goBack;
$("#btn-fwd").onclick = goForward;
$("#btn-bookmark").onclick = toggleBookmark;
$("#btn-library").onclick = toggleLibrary;

const fileInput = $("#file-input");
const pickFile = () => fileInput.click();
$("#btn-open").onclick = pickFile;
$("#btn-open-big").onclick = pickFile;
fileInput.onchange = () => {
  openFile(fileInput.files[0]);
  fileInput.value = "";
};

addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault();
  const f = [...(e.dataTransfer?.files || [])].find((x) => /\.pdf$/i.test(x.name));
  if (f) openFile(f);
});

document.addEventListener("keydown", (e) => {
  const typing = e.target.closest?.("input, textarea, select") || document.querySelector("dialog[open]");
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (ctrl && k === "o") return e.preventDefault(), pickFile();
  if (ctrl && k === "l") return e.preventDefault(), toggleLibrary();
  if (!state.pdf) return;
  if (ctrl && k === "f") return e.preventDefault(), searchInput.focus(), searchInput.select();
  if (ctrl && k === "d") return e.preventDefault(), toggleBookmark();
  if (ctrl && (k === "=" || k === "+")) return e.preventDefault(), viewer.increaseScale();
  if (ctrl && k === "-") return e.preventDefault(), viewer.decreaseScale();
  if (ctrl && k === "0") return e.preventDefault(), (viewer.currentScaleValue = "page-width");
  if (e.altKey && e.key === "ArrowLeft") return e.preventDefault(), goBack();
  if (e.altKey && e.key === "ArrowRight") return e.preventDefault(), goForward();
  if (typing || ctrl || e.altKey) return;
  if (e.key === "Escape") {
    if (app.classList.contains("focus")) toggleFocus(false);
    hideSelectionBar();
    $("#theme-pop").hidden = true;
    return;
  }
  if (e.key === " " && auto.on) return e.preventDefault(), (auto.paused = !auto.paused);
  if (e.key === "ArrowLeft") return e.preventDefault(), viewer.previousPage();
  if (e.key === "ArrowRight") return e.preventDefault(), viewer.nextPage();
  if (k === "r") return setRuler(ruler.hidden);
  if (k === "a") return auto.on ? stopAutoScroll() : startAutoScroll();
  if (k === "f") return toggleFocus();
  if (k === "b") return toggleBookmark();
  if (state.selection && !selBar.hidden) {
    if (k === "t") return runAction("translate");
    if (k === "d") return runAction("define");
    if (k === "w") return runAction("wiki");
    if (k === "h") return runAction("highlight");
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
buildThemePopover();
applyTheme(settings.theme, false);
applyBrightness();
setSidebar(settings.sidebar);
setPanel(settings.panel);
setRuler(!!settings.ruler);
speechSynthesis.getVoices();
await renderLibrary();
if (settings.lastBookId) {
  const last = await db.get("books", settings.lastBookId);
  if (last) await openBookById(last.id);
}
window.__app = { state, viewer, eventBus }; // handy for debugging in the inspector
