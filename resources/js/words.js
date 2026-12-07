// New words: when you read in a language you are learning, the words you don't know yet are
// tinted in the book (blue), the ones you are learning (in your Words list) in yellow, and the
// ones you know are left alone. Switched on in the Words tab; "I know it" in the Look up panel
// or K (this page's new words) moves words to known. Kept per language in the "known" store.
import { db, saveSettings, settings } from "./db.js";
import { guessLanguage } from "./util.js";
import { $, bookLang, container, eventBus, state, toast } from "./core.js";
import { flowBox } from "./reflow.js";
import { bookLanguage } from "./lookups.js";

const known = new Map(); // language -> Set of words
let learning = new Set();
const WORD = /\p{L}[\p{L}\p{M}'’-]*/gu;
export const normWord = (w) => w.toLowerCase().replace(/[’]/g, "'").replace(/^['-]+|['-]+$/g, "");

// The book's language, found from its own words once per book (each book can be in a different
// language, so known words go by the book, not by the Book language setting).
const lang = () => (state.book?.lang || bookLang() || "").slice(0, 2);
async function ensureLang() {
  const book = state.book;
  if (!book || book.lang) return;
  const text = roots().map((r) => r.textContent).join(" ");
  const guess = guessLanguage(text);
  if (guess) {
    book.lang = guess;
    await db.put("books", { ...book });
  } else await bookLanguage().catch(() => {});
}

async function knownSet(l) {
  if (!known.has(l)) {
    const rows = await db.all("known").catch(() => []);
    for (const r of rows) {
      if (!known.has(r.lang)) known.set(r.lang, new Set());
      known.get(r.lang).add(r.word);
    }
    if (!known.has(l)) known.set(l, new Set());
  }
  return known.get(l);
}

// Words in your Words list count as "learning".
export function setLearning(vocab) {
  learning = new Set(vocab.map((v) => normWord(v.word)).filter(Boolean));
  schedule();
}

// ---------------------------------------------------------------------------
// Tinting the words on screen (CSS highlights, so the text itself is untouched)
// ---------------------------------------------------------------------------
// The text on screen: the PDF pages drawn so far, or the parts of flowing text around you.
function roots() {
  if (state.reflow) {
    const n = state.reflow.current;
    return [n - 1, n, n + 1].map((i) => flowBox.querySelector(`.bc-chapter[data-n="${i}"]`)).filter(Boolean);
  }
  return [...container.querySelectorAll(".page .textLayer")];
}

// Words that start with a capital letter in the middle of a sentence are names: left alone.
function isName(text, at, word) {
  if (word[0] === word[0].toLowerCase()) return false;
  const before = text.slice(Math.max(0, at - 3), at).trim();
  return !!before && !/[.!?…:"“«—]$/.test(before);
}

let timer = 0;
export function schedule(delay = 120) {
  clearTimeout(timer);
  timer = setTimeout(paint, delay);
}

async function paint() {
  if (!window.Highlight) return;
  if (!settings.markNewWords || !state.book) {
    CSS.highlights.delete("bc-new");
    CSS.highlights.delete("bc-learning");
    return;
  }
  await ensureLang();
  const mine = await knownSet(lang());
  const fresh = [];
  const learn = [];
  for (const root of roots()) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    let prevText = "";
    while ((node = walker.nextNode())) {
      const text = node.data;
      for (const m of text.matchAll(WORD)) {
        const w = normWord(m[0]);
        if (w.length < 2 || mine.has(w)) continue;
        if (isName(prevText + text, prevText.length + m.index, m[0])) continue;
        const r = new Range();
        r.setStart(node, m.index);
        r.setEnd(node, m.index + m[0].length);
        (learning.has(w) ? learn : fresh).push(r);
      }
      prevText = text.slice(-3);
    }
  }
  CSS.highlights.set("bc-new", new Highlight(...fresh));
  CSS.highlights.set("bc-learning", new Highlight(...learn));
}

eventBus.on("textlayerrendered", () => schedule());
flowBox.addEventListener("scroll", () => schedule(250), { passive: true });

// ---------------------------------------------------------------------------
// Marking words known
// ---------------------------------------------------------------------------
export async function markKnown(words, on = true) {
  const l = lang();
  const mine = await knownSet(l);
  const list = [...new Set(words.map(normWord).filter((w) => w.length > 1))];
  for (const w of list) {
    if (on) {
      mine.add(w);
      await db.put("known", { id: `${l}|${w}`, lang: l, word: w, at: Date.now() });
    } else {
      mine.delete(w);
      await db.delete("known", `${l}|${w}`);
    }
  }
  schedule(0);
  renderWordsBox();
  return list.length;
}
export async function isKnown(word) {
  return (await knownSet(lang())).has(normWord(word));
}

// K: every new word on the page you're reading (not the ones you're learning) becomes known.
export async function markPageKnown() {
  if (!settings.markNewWords) return toast("Switch on “Tint new words” in the Words tab first.");
  const box = (state.reflow ? flowBox : container).getBoundingClientRect();
  const words = [];
  for (const r of CSS.highlights.get("bc-new") || []) {
    const rect = r.getBoundingClientRect();
    if (rect.bottom > box.top && rect.top < box.bottom) words.push(r.toString());
  }
  if (!words.length) return toast("No new words on screen.");
  const n = await markKnown(words);
  // A mistake is one click away from being undone: in the message, and on the button for a while.
  lastBatch = words;
  batchBook = state.book;
  toast(`${n} word${n === 1 ? "" : "s"} marked as known.`, 10000, { label: "Undo", run: undoPageKnown });
  $("#btn-page-known").hidden = true;
  $("#btn-undo-known").hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(endUndo, 30000);
}
let lastBatch = null;
let batchBook = null; // known words are kept per language: undo only in the same book
let undoTimer = 0;
function endUndo() {
  lastBatch = null;
  $("#btn-page-known").hidden = false;
  $("#btn-undo-known").hidden = true;
}
async function undoPageKnown() {
  if (!lastBatch || state.book !== batchBook) return endUndo();
  const words = lastBatch;
  clearTimeout(undoTimer);
  endUndo();
  const n = await markKnown(words, false);
  toast(`${n} word${n === 1 ? "" : "s"} are new again.`);
}

// ---------------------------------------------------------------------------
// The box at the top of the Words tab
// ---------------------------------------------------------------------------
export async function renderWordsBox() {
  const on = !!settings.markNewWords;
  $("#mark-new-words").checked = on;
  $("#words-box").classList.toggle("on", on);
  if (!state.book) return void ($("#words-known").textContent = "");
  if (on) await ensureLang();
  const l = lang();
  const count = (await knownSet(l)).size;
  let name = l;
  try {
    name = new Intl.DisplayNames([navigator.language || "en"], { type: "language" }).of(l) || l;
  } catch {}
  $("#words-known").textContent = l ? `${count.toLocaleString()} known · ${name}` : "";
}
$("#mark-new-words").addEventListener("change", async (e) => {
  saveSettings({ markNewWords: e.target.checked });
  renderWordsBox();
  schedule(0);
  if (e.target.checked) toast("New words are tinted blue, words you're learning yellow. Press K when you know all the blue words on screen.", 6000);
});
$("#btn-page-known").onclick = markPageKnown;
$("#btn-undo-known").onclick = undoPageKnown;
