import { guessLanguage, displayName } from "./util.js";
import { db, saveSettings, settings, uid } from "./db.js";
import { define, explain, languageName, translate } from "./services.js";
import { $, $$, app, container, currentPage, goToPage, h, icon, linkService, openExternal, pageCount, saveTextFile, state, toast, viewer } from "./core.js";
import { getPageText, openBookById, saveNow, selectTab, sentenceAround } from "./app.js";
import { speakText } from "./speech.js";
import { whoIs } from "./ask.js";
import { isKnown, markKnown, renderWordsBox, setLearning } from "./words.js";

// ---------------------------------------------------------------------------
// Lookup panel
// ---------------------------------------------------------------------------
function openPanelTab(tab) {
  app.classList.remove("hide-panel");
  saveSettings({ panel: true });
  selectTab("panel", tab);
}

const KIND_ICON = { "Look up": "translate", Translation: "translate", Wikipedia: "globe" };
// A small button with an icon (and a word only where an icon alone isn't clear).
function iconBtn(name, title, onclick, label = "") {
  return h("button", { class: label ? "small with-icon" : "icon small", title, "aria-label": title, onclick }, icon(name), label || null);
}

function lookupCard(kind, quote) {
  const list = $("#lookup");
  list.querySelector(".empty")?.remove();
  const body = h("div", { class: "loading" }, "Loading");
  const card = h(
    "div",
    { class: "card" },
    h("div", { class: "kicker", onclick: (e) => !e.target.closest("button") && card.classList.remove("folded") },
      h("span", {}, KIND_ICON[kind] ? icon(KIND_ICON[kind]) : null, h("span", { class: "kicker-kind" }, kind), h("span", { class: "kicker-text" })),
      h("button", { class: "icon small", title: "Remove", onclick: () => card.remove() }, icon("close"))),
    quote ? h("p", { class: "quote" }, quote) : null,
    body,
  );
  for (const old of list.children) old.classList.add("folded");
  list.prepend(card);
  while (list.children.length > 15) list.lastElementChild.remove();
  openPanelTab("lookup");
  return {
    // The one-line summary shown when the card is folded.
    title(text) {
      $(".kicker-text", card).textContent = text;
    },
    done(...nodes) {
      body.className = "";
      body.textContent = "";
      body.append(...nodes.flat().filter((n) => n != null && n !== false));
    },
    // The reason in plain words, and "Try again" (for example once the internet is back).
    fail(err, retry) {
      body.className = "error";
      body.textContent = err?.message || String(err);
      if (retry) body.append(h("div", { class: "actions" }, h("button", { class: "small", onclick: () => { card.remove(); retry(); } }, "Try again")));
    },
  };
}

// The book's language: the one chosen in Settings, or (Detect automatically) guessed from
// the book's own words, once per book.
export async function bookLanguage(sel) {
  if (settings.bookLanguage && settings.bookLanguage !== "auto") return settings.bookLanguage;
  const book = state.book;
  if (book?.lang) return book.lang;
  const n = sel?.page || currentPage();
  let text = "";
  for (const p of [n, n + 1, n - 1, n + 2]) if (p >= 1 && p <= pageCount()) text += " " + (await getPageText(p).catch(() => ""));
  let lang = guessLanguage(text);
  // Contents, title pages and lists have few ordinary words: try pages from the middle.
  if (!lang) {
    let more = "";
    for (const f of [0.3, 0.5, 0.7]) more += " " + (await getPageText(Math.max(1, Math.round(pageCount() * f))).catch(() => ""));
    lang = guessLanguage(more);
  }
  lang ||= guessLanguage(sel?.text || "");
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
      h("div", { class: "tr-lang", title: languageName(target) }, target.toUpperCase(),
        out ? h("span", { class: "tr-tools" },
          iconBtn("speak", "Listen", () => speakText(out, target)),
          iconBtn("copy", "Copy", () => navigator.clipboard.writeText(out).then(() => toast("Copied")))) : null),
      error
        ? h("div", { class: "error small-text" }, error)
        : h("div", { class: "result", lang: target, dir: target === "ar" ? "rtl" : "auto" }, out)));
}
const joinTranslations = (list) => list.filter((t) => t.out).map((t) => `${t.target}: ${t.out}`).join(" · ");

// Look up: a word (or a few) is translated and defined at once, in one calm card; a longer
// passage is translated.
export async function lookupWord(sel) {
  const clean = sel.text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!clean || clean.split(/\s+/).length > 4) return lookupTranslate(sel);
  const card = lookupCard("Look up", null);
  try {
    const source = await bookLanguage(sel);
    const [list, d] = await Promise.all([translateAll(clean, source), define(clean, source).catch(() => null)]);
    if (!d && list.every((t) => t.error)) throw new Error(list[0].error);
    const word = d?.word || clean;
    const firstDef = d?.meanings[0]?.definitions[0]?.text || "";
    const audio = d?.audio ? new Audio(d.audio) : null;
    const save = () => saveVocab({ word, definition: firstDef, translation: joinTranslations(list), sel });
    const saveBtn = iconBtn("listadd", "Save to your words", () => save().then(() => markSaved(saveBtn)), "Save");
    card.title(`${word}  ·  ${list.find((t) => t.out)?.out || firstDef}`.slice(0, 80));

    // The meanings: the first two of the first kind of word; the rest behind "More".
    const senses = (d?.meanings || []).flatMap((m) => m.definitions.map((df) => ({ pos: m.partOfSpeech, ...df })));
    const sense = (s) => h("li", {}, s.text, s.example ? h("div", { class: "example" }, `“${s.example}”`) : null);
    const shown = senses.slice(0, 2);
    const rest = senses.slice(2);
    const moreBox = h("ol", { class: "more-senses", start: 3, hidden: true }, rest.map((s) => sense(s)));
    const moreBtn = rest.length ? h("button", { class: "link small-text", onclick: () => {
      moreBox.hidden = !moreBox.hidden;
      moreBtn.textContent = moreBox.hidden ? `+ ${rest.length} more` : "Less";
    } }, `+ ${rest.length} more`) : null;

    card.done(
      h("div", { class: "lk-head" },
        h("span", { class: "lk-word", lang: source }, word),
        d?.phonetic ? h("span", { class: "muted lk-ph" }, d.phonetic) : null,
        iconBtn("speak", "Pronounce", () => (audio ? audio.play().catch(() => speakText(word, source)) : speakText(word, source))),
        h("span", { class: "spacer" }),
        saveBtn),
      // (A "translation" that is the same word again says nothing: left out.)
      h("div", { class: "lk-tr" }, list.filter((t) => !t.out || t.out.trim().toLowerCase() !== word.toLowerCase()).map(({ target, out, error }) =>
        h("div", { class: "lk-tr-row", title: languageName(target) },
          h("b", {}, target.toUpperCase()),
          error ? h("span", { class: "error small-text" }, error) : h("span", { class: "result", lang: target, dir: target === "ar" ? "rtl" : "auto" }, out),
          out ? h("span", { class: "tr-tools" }, iconBtn("speak", "Listen", () => speakText(out, target)), iconBtn("copy", "Copy", () => navigator.clipboard.writeText(out).then(() => toast("Copied")))) : null))),
      shown.length ? h("div", { class: "lk-def" },
        shown[0].pos ? h("div", { class: "pos" }, shown[0].pos) : null,
        h("ol", {}, shown.map((s) => sense(s))),
        moreBox,
        moreBtn) : null,
      h("div", { class: "lk-foot" }, knownButton(word), h("span", { class: "spacer" }), d ? h("span", { class: "muted" }, d.source) : h("span", { class: "muted" }, "No dictionary entry")),
    );
    if (settings.autoSaveWords) save().then(() => markSaved(saveBtn));
  } catch (e) {
    card.fail(e, () => lookupWord(sel));
  }
}

export async function lookupTranslate(sel) {
  const card = lookupCard("Translation", sel.text);
  try {
    const source = await bookLanguage(sel);
    const list = await translateAll(sel.text, source);
    if (list.every((t) => t.error)) throw new Error(list[0].error);
    card.title(sel.text.slice(0, 60));
    const short = sel.text.split(" ").length <= 4;
    const save = () => saveVocab({ word: sel.text, translation: joinTranslations(list), sel });
    const saveBtn = iconBtn("listadd", "Save to your words", () => save().then(() => markSaved(saveBtn)), "Save");
    card.done(
      h("div", { class: "muted small-text", title: `From ${languageName(source)}` }, `${source.toUpperCase()} →`),
      ...translationRows(list),
      short ? h("div", { class: "actions" }, saveBtn, knownButton(sel.text)) : null,
    );
    if (short && settings.autoSaveWords) save().then(() => markSaved(saveBtn));
  } catch (e) {
    card.fail(e, () => lookupTranslate(sel));
  }
}

export async function lookupWiki(sel) {
  const card = lookupCard("Wikipedia", sel.text.length > 80 ? sel.text : null);
  try {
    const w = await explain(sel.text);
    card.title(w.title);
    card.done(
      w.thumbnail ? h("img", { class: "thumb", src: w.thumbnail, alt: "" }) : null,
      h("h3", {}, w.title),
      w.description ? h("div", { class: "muted small-text", style: "margin-bottom:6px" }, w.description) : null,
      h("div", {}, w.extract),
      h("div", { class: "actions" },
        // Wikipedia can spoil a novel: what the book itself has said so far.
        sel.text.split(/\s+/).length <= 5 ? iconBtn("sparkle", "Who or what this is in the book, from the pages you've read (no spoilers)", () => whoIs(sel.text), "In this book") : null,
        iconBtn("external", "Open on Wikipedia", () => openExternal(w.url), "Wikipedia")),
    );
  } catch (e) {
    card.fail(e, () => lookupWiki(sel));
  }
}

// ---------------------------------------------------------------------------
// Vocabulary & flashcards
// ---------------------------------------------------------------------------
// "I know it": the word stops being tinted as new (only shown while tinting is on).
function knownButton(word) {
  if (!settings.markNewWords || word.trim().split(/\s+/).length > 1) return null;
  const btn = h("button", { class: "small with-icon", title: "Stop tinting this word" });
  const show = (on) => {
    btn.textContent = "";
    btn.append(icon("check"), on ? "Known" : "I know it");
    btn.classList.toggle("on", on);
    btn.onclick = async () => {
      await markKnown([word], !on);
      show(!on);
    };
  };
  isKnown(word).then(show);
  return btn;
}

function markSaved(btn) {
  btn.textContent = "";
  btn.append(icon("check"), "Saved");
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
    page: sel?.page || currentPage(),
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
export async function renderVocab() {
  $("#auto-save-words").checked = settings.autoSaveWords !== false;
  const el = $("#vocab-list");
  const items = (await db.all("vocab")).sort((a, b) => b.createdAt - a.createdAt);
  setLearning(items);
  renderWordsBox();
  updateReviewButtons();
  el.textContent = "";
  if (!items.length) {
    el.append(h("div", { class: "empty hint" }, h("div", { class: "hint-icons" }, icon("cards")), h("p", {}, "No words yet", h("br"), h("span", { class: "muted" }, "Look up a word and press Save"))));
    return;
  }
  for (const v of items) {
    el.append(
      h(
        "div",
        {
          class: "list-item",
          title: v.bookId === state.book?.id ? "Show it in the book" : `Open ${v.bookName?.trim() || "the book"} at this word`,
          onclick: () => showWordInBook(v),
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
        v.translation ? trChips(v.translation) : null,
        v.definition ? h("div", { class: "snippet" }, v.definition) : null,
        v.sentence ? h("div", { class: "snippet", style: "font-style:italic" }, `“${v.sentence}”`) : null,
        h("div", { class: "page" }, `${v.bookName} · p. ${v.page}`),
      ),
    );
  }
}

// "ar: خوف · en: fear" as small language chips.
function trChips(translation) {
  return h("div", { class: "tr-chips" }, translation.split(" · ").map((t) => {
    const m = t.match(/^([a-z]{2,3}): (.*)$/s);
    return m ? h("span", {}, h("b", {}, m[1].toUpperCase()), h("span", { dir: "auto" }, m[2])) : h("span", {}, t);
  }));
}

// A saved word, back where you found it: go to its page and mark it (orange) for a few seconds.
// Several copies of the word on the page: the one whose sentence matches the saved one.
async function showWordInBook(v) {
  if (!v.page) return;
  if (state.book?.id !== v.bookId) {
    if (!v.bookId) return;
    state.jump = { page: v.page };
    await openBookById(v.bookId);
  } else goToPage(v.page);
  let r = null;
  for (let tries = 0; tries < 40 && !r; tries++) {
    r = findWordOnPage(v);
    if (!r) await new Promise((ok) => setTimeout(ok, 150)); // the page is still being drawn
  }
  if (!r || !window.Highlight) return;
  if (state.reflow) state.reflow.goTo(r, { center: true });
  else r.startContainer.parentElement?.scrollIntoView({ block: "center" });
  CSS.highlights.set("bc-word", new Highlight(r));
  clearTimeout(showWordInBook.timer);
  showWordInBook.timer = setTimeout(() => CSS.highlights.delete("bc-word"), 4000);
}
function findWordOnPage(v) {
  const root = state.reflow
    ? $(`#flow .bc-chapter[data-n="${v.page}"]`)
    : container.querySelector(`.page[data-page-number="${v.page}"] .textLayer`);
  if (!root?.textContent.trim()) return null;
  const squash = (s) => (s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const esc = v.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "giu");
  // What comes before the word in the saved sentence, to tell copies apart.
  const sent = squash(v.sentence);
  const at = sent.indexOf(squash(v.word));
  const before = at > 0 ? sent.slice(Math.max(0, at - 25), at) : "";
  let best = null;
  let bestScore = -1;
  let seen = ""; // the page's text so far, squashed
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    for (const m of node.data.matchAll(re)) {
      const prev = seen + squash(node.data.slice(0, m.index));
      let score = 0;
      while (score < before.length && prev[prev.length - 1 - score] === before[before.length - 1 - score]) score++;
      if (score > bestScore) {
        bestScore = score;
        best = new Range();
        best.setStart(node, m.index);
        best.setEnd(node, m.index + m[0].length);
      }
    }
    seen = (seen + squash(node.data)).slice(-200);
  }
  return best;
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
// Two reviews: saved words that are due (Words tab), and a few of your highlights from all
// your books (Highlights tab; a new highlight first comes back the day after you made it).
const review = { queue: [], cur: null, kind: "word", books: new Map() };
const HIGHLIGHTS_PER_DAY = 5;
const DAY = 86400000;
const hlDue = (hl) => hl.due ?? (hl.createdAt || 0) + DAY;
async function dueCounts() {
  const now = Date.now();
  const words = (await db.all("vocab")).filter((v) => (v.due || 0) <= now);
  const highlights = (await db.all("highlights")).filter((x) => x.text && hlDue(x) <= now);
  return { words, highlights };
}
// "Review (7)" on the buttons, so you can see when something is waiting.
export async function updateReviewButtons() {
  const { words, highlights } = await dueCounts();
  for (const b of $$(".btn-review")) {
    const hl = b.dataset.review === "hl";
    const n = hl ? Math.min(HIGHLIGHTS_PER_DAY, highlights.length) : words.length;
    const badge = b.querySelector(".n");
    badge.textContent = n;
    badge.hidden = !n;
    b.title = !n ? "Nothing is due: come back tomorrow" : hl ? `${n} highlight${n === 1 ? "" : "s"} to read again` : `${n} word${n === 1 ? "" : "s"} to review`;
  }
}
async function startReview(kind) {
  const { words, highlights } = await dueCounts();
  const shuffle = (a) => a.sort(() => Math.random() - 0.5);
  review.queue = kind === "hl"
    ? shuffle(highlights).slice(0, HIGHLIGHTS_PER_DAY).map((item) => ({ kind: "hl", item }))
    : shuffle(words).map((item) => ({ kind: "word", item }));
  if (!review.queue.length) return toast(kind === "hl" ? "No highlights to review today: they come back a day after you make them." : "No words to review today: save words, and they come back here.");
  review.books = new Map((await db.all("books")).map((b) => [b.id, b]));
  $("#review-dialog").showModal();
  nextCard();
}
function nextCard() {
  const next = review.queue.shift();
  review.cur = next?.item || null;
  review.kind = next?.kind || "word";
  const card = $("#review-card");
  card.textContent = "";
  card.classList.toggle("hl-card", review.kind === "hl");
  $("#review-reveal").hidden = false;
  $("#review-good").hidden = true;
  $("#review-again").textContent = "Again";
  $("#review-good").textContent = "I knew it";
  if (!review.cur) {
    card.append(h("div", { class: "word" }, "All done 🎉"), h("div", { class: "muted" }, "You reviewed everything that was due."));
    $("#review-reveal").hidden = true;
    updateReviewButtons();
    return;
  }
  if (review.kind === "hl") {
    // A highlight: read it again; "Keep" brings it back later and later.
    const x = review.cur;
    const book = review.books.get(x.bookId);
    card.append(...[
      h("div", { class: "muted small-text" }, "From your highlights"),
      h("blockquote", { class: "hl-quote" }, x.text),
      x.note ? h("div", { class: "hl-note" }, x.note) : null,
      h("div", { class: "muted small-text" }, `${displayName(book)} · ${x.flow ? "section" : "p."} ${x.page}`, " · ",
        h("button", { class: "link", onclick: () => openHighlight(x) }, "Open in the book")),
    ].filter(Boolean));
    $("#review-reveal").hidden = true;
    $("#review-good").hidden = false;
    $("#review-good").textContent = "Keep";
    $("#review-again").textContent = "Show me sooner";
    return;
  }
  const v = review.cur;
  card.append(...[h("div", { class: "word" }, v.word), v.sentence ? h("div", { class: "muted" }, `“${v.sentence}”`) : ""].filter(Boolean));
}
async function openHighlight(x) {
  $("#review-dialog").close();
  if (state.book?.id !== x.bookId) {
    state.jump = { page: x.page };
    await openBookById(x.bookId);
  } else goToPage(x.page);
}
$("#review-reveal").onclick = () => {
  const v = review.cur;
  if (!v) return;
  $("#review-card").append(...[
    h("hr"),
    v.translation ? h("div", { class: "review-tr" }, trChips(v.translation)) : null,
    v.definition ? h("div", {}, v.definition) : null,
  ].filter(Boolean));
  $("#review-reveal").hidden = true;
  $("#review-good").hidden = false;
};
$("#review-good").onclick = async () => {
  const v = review.cur;
  if (!v) return;
  if (review.kind === "hl") {
    v.interval = v.interval ? Math.ceil(v.interval * 2.5) : 4;
    v.due = Date.now() + v.interval * DAY;
    await db.put("highlights", v);
    return nextCard();
  }
  v.interval = v.interval ? Math.ceil(v.interval * 2.5) : 1;
  v.due = Date.now() + v.interval * DAY;
  await db.put("vocab", v);
  nextCard();
};
$("#review-again").onclick = async () => {
  const v = review.cur;
  if (!v) return;
  if (review.kind === "hl") {
    v.interval = 1;
    v.due = Date.now() + DAY; // tomorrow
    await db.put("highlights", v);
    return nextCard();
  }
  v.interval = 0;
  v.due = Date.now() + 10 * 60000;
  await db.put("vocab", v);
  review.queue.push({ kind: "word", item: v });
  nextCard();
};
$("#review-close").onclick = () => $("#review-dialog").close();
$$(".btn-review").forEach((b) => (b.onclick = () => startReview(b.dataset.review)));
$("#btn-export-vocab").onclick = exportVocab;
