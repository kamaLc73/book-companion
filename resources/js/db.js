// Tiny IndexedDB wrapper. Everything is stored locally on this computer.
const DB_NAME = "book-companion";
const DB_VERSION = 1;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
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
  async byBook(name, bookId) {
    return wrap((await store(name)).index("bookId").getAll(bookId));
  },
};

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// Small synchronous settings kept in localStorage.
const SETTINGS_KEY = "bc.settings";
const defaults = {
  theme: "original",
  brightness: 100,
  bookLanguage: "en",
  targetLanguage: (navigator.language || "en").slice(0, 2) === "en" ? "fr" : (navigator.language || "en").slice(0, 2),
  translator: "mymemory",
  myMemoryEmail: "",
  libreUrl: "",
  libreKey: "",
  voice: "",
  rate: 1,
  dailyGoalMinutes: 20,
  ruler: false,
  sidebar: true,
  panel: true,
};

export const settings = {
  ...defaults,
  ...(() => {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
    } catch {
      return {};
    }
  })(),
};

export function saveSettings(patch = {}) {
  Object.assign(settings, patch);
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}
