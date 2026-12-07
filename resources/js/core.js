import { checkUrl, winPath } from "./util.js";
import { settings } from "./db.js";
import { resolveTheme } from "./themes.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
export const app = $("#app");
export const isDesktop = () => !!window.native?.available;

export function h(tag, attrs = {}, ...children) {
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
export const icon = (name) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const u = document.createElementNS("http://www.w3.org/2000/svg", "use");
  u.setAttribute("href", `#i-${name}`);
  s.append(u);
  return s;
};

let toastTimer;
// action: { label, run } adds a button to the message (for example "Undo").
export function toast(msg, ms = 2600, action = null) {
  const t = $("#toast");
  t.textContent = msg;
  if (action) {
    const b = document.createElement("button");
    b.className = "link toast-act";
    b.textContent = action.label;
    b.onclick = () => {
      t.hidden = true;
      action.run();
    };
    t.append(" ", b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// The book's language: the one chosen in Settings, or the one found from the book's own words.
export const bookLang = () => (settings.bookLanguage && settings.bookLanguage !== "auto" ? settings.bookLanguage : state.book?.lang || "en");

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
export function openExternal(url) {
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

export async function saveTextFile(name, text) {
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
export const VENDOR = new URL("../vendor/pdfjs/", import.meta.url).href;
export const pdfjsLib = await import("../vendor/pdfjs/pdf.mjs");
globalThis.pdfjsLib = pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = VENDOR + "pdf.worker.mjs";
export const pdfjsViewer = await import("../vendor/pdfjs/pdf_viewer.mjs");

export const container = $("#viewerContainer");
export const eventBus = new pdfjsViewer.EventBus();
export const linkService = new pdfjsViewer.PDFLinkService({ eventBus });
export const findController = new pdfjsViewer.PDFFindController({ eventBus, linkService });
export const viewer = new pdfjsViewer.PDFViewer({
  container,
  viewer: $("#viewer"),
  eventBus,
  linkService,
  findController,
  removePageBorders: true,
  pageColors: resolveTheme(settings.theme).colors,
});
linkService.setViewer(viewer);

export const state = {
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
  reflow: null, // an EPUB shown as flowing text (see reflow.js); then state.pdf is null
};

// The same questions for both kinds of book: a PDF (pages) or flowing text (sections as pages).
export const bookOpen = () => !!(state.pdf || state.reflow);
export const pageCount = () => state.pdf?.numPages || state.reflow?.count || 0;
export const currentPage = () => (state.reflow ? state.reflow.current : viewer.currentPageNumber) || 1;
export function goToPage(n) {
  if (state.reflow) state.reflow.goTo(n);
  else viewer.currentPageNumber = n;
}
// "Page 12", or for flowing text the chapter's name.
export const placeName = (n) => (state.reflow ? state.chapters.filter((c) => c.page <= n).at(-1)?.title || `Section ${n}` : `Page ${n}`);
