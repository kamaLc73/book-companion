// Tiny IndexedDB wrapper. Everything is stored locally on this computer.
const DB_NAME = "book-companion";
const DB_VERSION = 5;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    // Storage held by another window can make this wait forever: give up after a while (and try again later).
    const timer = setTimeout(() => reject(new Error("The library is busy.")), 6000);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      if (e.oldVersion < 1) createV1(db);
      // v2: text recognized in scanned pages, one row per page: { id: "<bookId>#<page>", bookId, page, lines }
      if (e.oldVersion < 2) db.createObjectStore("ocr", { keyPath: "id" }).createIndex("bookId", "bookId");
      if (e.oldVersion < 3) {
        // v3: the text of every page, for searching all books at once: { id: bookId, pages: [text, ...] }
        db.createObjectStore("texts", { keyPath: "id" });
        // Pen strokes and sticky notes drawn on pages.
        db.createObjectStore("ink", { keyPath: "id" }).createIndex("bookId", "bookId");
        db.createObjectStore("stickies", { keyPath: "id" }).createIndex("bookId", "bookId");
      }
      // v4: AI summaries already made, so the same one is never asked for twice.
      if (e.oldVersion < 4) db.createObjectStore("summaries", { keyPath: "id" }).createIndex("bookId", "bookId");
      // v5: words you know, per language: { id: "<lang>|<word>", lang, word, at } (see words.js)
      if (e.oldVersion < 5) db.createObjectStore("known", { keyPath: "id" }).createIndex("lang", "lang");
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      const db = req.result;
      // A newer version of the app wants to upgrade the library: step aside instead of blocking it.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error);
    };
    req.onblocked = () => console.warn("Library upgrade is waiting for another Book Companion window to close.");
  }).catch((e) => {
    dbPromise = null; // try again on the next call
    throw e;
  });
  return dbPromise;
}

function createV1(db) {
  // books: metadata + reading position. files: the PDF bytes (kept apart so listing books stays fast).
  db.createObjectStore("books", { keyPath: "id" });
  db.createObjectStore("files", { keyPath: "id" });
  const hl = db.createObjectStore("highlights", { keyPath: "id" });
  hl.createIndex("bookId", "bookId");
  const bm = db.createObjectStore("bookmarks", { keyPath: "id" });
  bm.createIndex("bookId", "bookId");
  const vocab = db.createObjectStore("vocab", { keyPath: "id" });
  vocab.createIndex("bookId", "bookId");
  // stats: one row per day, { day: "2026-12-06", seconds, pages: [..], books: {...} }
  db.createObjectStore("stats", { keyPath: "day" });
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = "readonly") {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export const db = {
  async get(name, key) {
    return wrap((await store(name)).get(key));
  },
  async put(name, value) {
    return wrap((await store(name, "readwrite")).put(value));
  },
  async delete(name, key) {
    return wrap((await store(name, "readwrite")).delete(key));
  },
  async all(name) {
    return wrap((await store(name)).getAll());
  },
  async keys(name) {
    return wrap((await store(name)).getAllKeys());
  },
  async byBook(name, bookId) {
    return wrap((await store(name)).index("bookId").getAll(bookId));
  },
};

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// Small synchronous settings kept in localStorage.
const SETTINGS_KEY = "bc.settings";
const SETTINGS_VERSION = 2;
const defaults = {
  librarySort: "opened",
  findSources: null, // Find books sources, in order (null = the standard ones)
  findFolder: "", // where downloaded books go ("" = Downloads)
  browser: "default", // web links open in: default, chrome, edge, firefox, brave
  aiProvider: "", // AI summaries: "" (off), anthropic, openai, gemini, openrouter, groq, mistral, deepseek, ollama, lmstudio, custom
  aiUrl: "", // "" = the provider's usual address
  aiKey: "", // kept on this computer only (not in backups)
  aiModel: "",
  aiLanguage: "target", // "target" (Translate into), "book", or a language code
  aiLength: "medium",
  autoSaveWords: true, // words you translate or define go to Words by themselves
  suggestBooks: true, // offer books found on the Desktop and in Downloads
  suggestDismissed: [], // "name|size" of files you said are not books
  libraryShelf: "all", // all, reading, finished, or "shelf:<name>"
  shelves: [], // shelf names, kept even while empty
  penColor: "red",
  penWidth: 2.5,
  version: SETTINGS_VERSION,
  theme: "night",
  brightness: 100,
  bookLanguage: "auto", // "auto": each book's language is found from its own words
  targetLanguage: (navigator.language || "en").slice(0, 2) === "en" ? "fr" : (navigator.language || "en").slice(0, 2),
  translator: "mymemory",
  myMemoryEmail: "",
  libreUrl: "",
  libreKey: "",
  voice: "",
  rate: 1,
  dailyGoalMinutes: 20,
  ruler: false,
  sidebar: false,
  panel: false,
  sidebarWidth: 296, // side panels can be dragged wider or narrower
  panelWidth: 320,
  markNewWords: false, // tint words you don't know yet (Words tab)
  aiPrompts: [], // your own quick buttons in Ask: [{ label, prompt }]
  recapOnReturn: true, // "Previously in this book" when you come back after a few days
  flowSize: 19, // EPUB as flowing text: size (px), line spacing, column width (px), font
  flowLine: 1.6,
  flowWidth: 720,
  flowFont: "book",
  flowWords: 0, // extra space between words (em)
  flowWeight: "book", // "bold": thicker letters
  flowAlign: "book", // "left" or "justify" instead of the book's own
  // Desktop app: a copy of the whole library saved once a day.
  autoBackup: true,
  autoBackupDir: "", // empty: Documents\Book Companion backups
  autoBackupKeep: 5,
  lastAutoBackup: 0,
  checkUpdates: true, // desktop app: say when a new version is on GitHub
};

const stored = (() => {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY));
  } catch {
    return null;
  }
})();

// v2: dark theme and a clean reading view (side panels closed) by default.
if (stored && (stored.version || 1) < 2) {
  if (!stored.theme || stored.theme === "original") stored.theme = "night";
  stored.sidebar = false;
  stored.panel = false;
  stored.version = SETTINGS_VERSION;
}

export const settings = { ...defaults, ...(stored || {}) };
// "English" used to be the starting value, so French or Arabic books were looked up and read as
// English. Unless English was picked on purpose, each book's own language is used now.
if (settings.bookLanguage === "en" && !settings.bookLanguageChosen) settings.bookLanguage = "auto";
localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

export function saveSettings(patch = {}) {
  Object.assign(settings, patch);
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}
