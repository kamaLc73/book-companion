import { dayKey, fmtDuration, displayName } from "./util.js";
import { db, saveSettings, settings } from "./db.js";
import { $, VENDOR, app, container, currentPage, goToPage, h, pdfjsLib, placeName, state, toast, viewer } from "./core.js";
import { parseEpub } from "./epub.js";
import { currentChapter, find, isEpub, isZipData, makeCover, newBookRecord, openBookById, openSearch, readPathAsFile, readStoredPdf, saveNow, scrollToPagePoint, searchInput } from "./app.js";
import { removeBook, renderLibrary } from "./finder.js";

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

export async function renderStats() {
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
  const cur = currentPage();
  const left = Math.max(0, b.pages - cur);
  const seen = b.pagesSeen.length;
  let perPage = seen >= 3 && b.totalSeconds >= 120 ? b.totalSeconds / seen : null;
  // Flowing text: parts of a book differ in length, so time left goes by how far you are.
  const flowLeft = state.reflow && b.progress > 0.03 && b.totalSeconds >= 120 ? (b.totalSeconds * (1 - b.progress)) / b.progress : null;
  if (state.reflow) perPage = null;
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
  const pctDone = Math.round((state.reflow ? b.progress || 0 : cur / b.pages) * 100);
  const goalPx = 20 + (goal / max) * 0.7 * 96;
  el.append(
    h("div", { class: "stats-head" }, "Today"),
    h("dl", { class: "facts" },
      row("Reading time", `${Math.floor(today.seconds / 60)} of ${settings.dailyGoalMinutes} min`),
      row("New pages", String(today.pages)),
      row("Days in a row", String(streak))),
    h("div", { class: "stats-head" }, "This book"),
    h("dl", { class: "facts" },
      row("Position", state.reflow ? `${placeName(cur)} (${pctDone}%)` : `Page ${cur} of ${b.pages} (${pctDone}%)`),
      row("Time spent", fmtDuration(b.totalSeconds || 0)),
      row("Left in book", flowLeft ? `about ${fmtDuration(flowLeft)}` : perPage ? `about ${fmtDuration(left * perPage)}` : "after a few more pages"),
      chapter && nextChapter && !state.reflow ? row("Left in chapter", perPage ? `about ${fmtDuration((nextChapter.page - cur) * perPage)}` : "–") : []),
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
export const readTo = (b) => b.location?.pageNumber || (b.progress ? Math.max(1, Math.round(b.progress * b.pages)) : 0);

export const LIBRARY_ORDER = {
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
export function shelfNames(books) {
  return [...new Set([...(settings.shelves || []), ...books.flatMap((b) => b.shelves || [])])].sort(byName);
}
export function inView(b, view) {
  if (view.startsWith("shelf:")) return (b.shelves || []).includes(view.slice(6));
  return (SHELF_VIEWS[view] || SHELF_VIEWS.all).test(b);
}
// Changes a book's details. The open book is changed in memory too, or its next save would undo this.
export async function updateBook(id, patch) {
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
export function renderShelfBar(all, names) {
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
export function openBookMenu(b, names, x, y) {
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
export const fullText = { cache: new Map(), indexing: null, status: "" };
export const PDF_OPTIONS = {
  cMapUrl: VENDOR + "cmaps/",
  cMapPacked: true,
  standardFontDataUrl: VENDOR + "standard_fonts/",
  wasmUrl: VENDOR + "wasm/",
  iccUrl: VENDOR + "iccs/",
  isEvalSupported: false,
};

export async function bookPages(id) {
  if (fullText.cache.has(id)) return fullText.cache.get(id);
  const row = await db.get("texts", id);
  if (row) fullText.cache.set(id, row.pages);
  return row?.pages || null;
}

export async function indexBook(book, progress) {
  const data = await readStoredPdf(book.id);
  if (!data) return null;
  if (isZipData(data)) {
    // EPUB: the text of each section (a section is a "page" of flowing text).
    const { sections } = await parseEpub(data);
    const pages = sections.map((s) => (new DOMParser().parseFromString(s.html, "text/html").body.textContent || "").replace(/\s+/g, " ").trim());
    await db.put("texts", { id: book.id, pages, at: Date.now() });
    fullText.cache.set(book.id, pages);
    return pages;
  }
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
export async function searchEverything(query) {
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
  if (state.book?.id === bookId && (state.pdf || state.reflow)) {
    app.classList.remove("show-library");
    goToFound(page, query, fy);
    return;
  }
  state.jump = { page, query, fy };
  await openBookById(bookId);
}
export function goToFound(page, query, fy) {
  if (fy != null && !state.reflow) scrollToPagePoint(page, fy);
  else goToPage(page);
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

function coverFrom(url) {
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

// Puts a PDF or EPUB file in the library (with its cover and page count) without opening it.
export async function addToLibrary(path, extra = {}) {
  const file = await readPathAsFile(path);
  const existing = await findBookByFile(file.name, file.size);
  if (existing) return existing;
  const id = `${file.name}|${file.size}|${file.lastModified}`;
  const book = { ...newBookRecord(id, file, path), ...extra };
  await db.put("files", { id, blob: file });
  if (isEpub(file)) {
    // Kept as the EPUB itself; it opens as flowing text.
    const out = await parseEpub(await file.arrayBuffer());
    Object.assign(book, { format: "epub", toc: out.toc, pages: out.sections.length, ...(out.title ? { title: out.title } : {}), ...(out.author ? { author: out.author } : {}) });
    if (out.cover) book.cover = await coverFrom(out.cover);
    await db.put("books", book);
    return book;
  }
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ ...PDF_OPTIONS, data }).promise; // a fresh copy: pdf.js may keep it
  book.pages = pdf.numPages;
  await db.put("books", book);
  await makeCover(pdf, book);
  pdf.loadingTask?.destroy?.();
  return book;
}
