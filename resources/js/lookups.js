import { guessLanguage, displayName } from "./util.js";
import { db, saveSettings, settings, uid } from "./db.js";
import { define, explain, languageName, translate } from "./services.js";
import { $, app, currentPage, h, icon, linkService, openExternal, pageCount, saveTextFile, state, toast, viewer } from "./core.js";
import { getPageText, saveNow, selectTab, sentenceAround } from "./app.js";
import { speakText } from "./speech.js";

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
async function bookLanguage(sel) {
  if (settings.bookLanguage && settings.bookLanguage !== "auto") return settings.bookLanguage;
  const book = state.book;
  if (book?.lang) return book.lang;
  const n = sel?.page || currentPage();
  let text = "";
  for (const p of [n, n + 1, n - 1, n + 2]) if (p >= 1 && p <= pageCount()) text += " " + (await getPageText(p).catch(() => ""));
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

export async function lookupTranslate(sel) {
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

export async function lookupDefine(sel) {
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

export async function lookupWiki(sel) {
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
