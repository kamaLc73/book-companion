// Ask AI: questions about the book where you are, a spoiler-free "Who's who", and quick prompts.
// It lives in the side panel's "Ask" tab, next to summaries; the selection bar's "Ask"
// button brings the selected passage here. Answers are kept with the book (summaries store).
import { textHash, displayName, guessLanguage } from "./util.js";
import { db, saveSettings, settings, uid } from "./db.js";
import { aiConfig, askAI, renderMarkdown } from "./ai.js";
import { $, $$, bookLang, container, bookOpen, currentPage, h, icon, pageCount, placeName, state, toast } from "./core.js";
import { speakText } from "./speech.js";
import { currentChapter, getPageText, selectTab, setPanel } from "./app.js";
import { LENGTH_NAMES, SUMMARY_KINDS, aiLanguageName, aiOpts, openSummaries, redoSummary, showSummaryPane, summaryToNote, toggleSummaries } from "./summary.js";
import { bookPages, indexBook } from "./library.js";
import { flowBox } from "./reflow.js";

const ask = { passage: null, run: null };
const thread = $("#ask-thread");
const input = $("#ask-input");

// ---------------------------------------------------------------------------
// The text around you, and the text up to where you are (never past it: no spoilers)
// ---------------------------------------------------------------------------
async function textHere() {
  if (state.reflow) {
    const { section, offset } = state.reflow.offsetAtTop();
    const t = state.reflow.text(section);
    let before = t.slice(Math.max(0, offset - 7000), offset);
    if (offset < 3000 && section > 1) before = state.reflow.text(section - 1).slice(-4000) + "\n\n" + before;
    return before + t.slice(offset, offset + 3500);
  }
  const n = currentPage();
  const pages = [];
  for (const p of [n - 1, n]) if (p >= 1) pages.push(await getPageText(p).catch(() => ""));
  return pages.join("\n\n");
}

// The book's text, one entry per page (sections for flowing text), from page `from` to `to`.
async function pagesText(from, to, progress = () => {}) {
  if (state.reflow) {
    // The part you're in only up to a little past the top of the screen.
    const at = state.reflow.offsetAtTop();
    return Array.from({ length: to - from + 1 }, (_, i) => {
      const t = state.reflow.text(from + i);
      return from + i === at.section ? t.slice(0, at.offset + 3500) : t;
    });
  }
  let pages = await bookPages(state.book.id);
  if (!pages) pages = await indexBook(state.book, progress);
  return (pages || []).slice(from - 1, to);
}

const where = () => {
  const n = currentPage();
  const ch = currentChapter(n);
  return state.reflow ? `“${placeName(n)}” (${Math.round((state.book.progress || 0) * 100)}% through the book)` : `page ${n} of ${pageCount()}${ch ? `, in “${ch.title}”` : ""}`;
};

const SYSTEM = () =>
  `You help someone reading the book “${displayName(state.book)}”${state.book.author ? ` by ${state.book.author}` : ""}. They are at ${where()}. ` +
  `Answer from the excerpts given. You may use general knowledge for words, history, places and references, but never reveal what happens later in this book ` +
  `(plot, deaths, twists, who someone turns out to be): if the answer depends on later parts, say it isn't known yet at this point. ` +
  `If the excerpts don't say, say so plainly instead of guessing. Write in ${aiLanguageName()}. Be clear and brief: short paragraphs, "- " bullets, **bold** for names.`;

// ---------------------------------------------------------------------------
// The conversation
// ---------------------------------------------------------------------------
function setBusy(on) {
  $("#ask-send").hidden = on;
  $("#ask-stop").hidden = !on;
  input.disabled = on;
}

export function card(row) {
  const isSummary = SUMMARY_KINDS.includes(row.kind);
  const el = h("div", { class: "ask-card", "data-id": row.id },
    h("div", { class: "ask-q" },
      h("span", {}, row.label || row.head || row.question),
      h("span", { class: "tools" },
        row.kind === "ask" && row.question && !row.quote && row.label === row.question ? h("button", { class: "icon", title: "Keep this question as a quick button", onclick: () => keepQuestion(row.question) }, icon("pin")) : null,
        isSummary && row.text ? h("button", { class: "icon", title: "Write a new one", onclick: () => redoSummary(row) }, icon("redo")) : null,
        isSummary && row.text && state.pdf ? h("button", { class: "icon", title: "Save as a note on the page", onclick: () => summaryToNote(row) }, icon("note")) : null,
        h("button", { class: "icon", title: "Copy", onclick: () => navigator.clipboard.writeText(row.text || "").then(() => toast("Copied")) }, icon("copy")),
        h("button", { class: "icon", title: "Remove", onclick: async () => {
          el.remove();
          await db.delete("summaries", row.id);
          showEmpty();
          setStatus("");
        } }, icon("trash")))),
    row.quote ? h("div", { class: "ask-quote" }, row.quote) : null,
    h("div", { class: "ask-meta" }, isSummary ? `${LENGTH_NAMES[row.length] || ""} summary` : row.where || ""),
    h("div", { class: "ask-a" }));
  if (row.text) showAnswer(el, row.text);
  return el;
}
// The answer, and under it a button that reads it aloud (in the answer's own language).
export function showAnswer(el, text) {
  const a = $(".ask-a", el);
  a.innerHTML = renderMarkdown(text);
  a.append(listenButton(a));
}
export function listenButton(box) {
  return h("div", { class: "ask-listen" }, h("button", {
    type: "button",
    class: "small",
    title: "Read this answer aloud",
    onclick: (e) => {
      const text = [...box.childNodes].filter((n) => !n.classList?.contains("ask-listen")).map((n) => n.innerText ?? n.textContent).join("\n").trim();
      if (text) speakText(text, guessLanguage(text) || bookLang());
      e.currentTarget.blur();
    },
  }, icon("speak"), "Listen"));
}
export function addCard(el) {
  thread.append(el);
  showEmpty();
  el.scrollIntoView({ block: "nearest" });
  return el;
}
export const findCard = (id) => thread.querySelector(`[data-id="${CSS.escape(id)}"]`);
export function showEmpty() {
  $("#ask-empty").hidden = !!thread.querySelector(".ask-card");
}

// Ask the AI and add the answer to the conversation (and keep it with the book).
async function run({ label, question, quote = "", build, kind = "ask", id }) {
  if (!bookOpen()) return;
  const cfg = aiConfig(settings);
  if (!cfg) {
    setStatus("Not set up yet: press ⚙ at the top to set it up.", "bad");
    return;
  }
  ask.run?.abort();
  const ctl = (ask.run = new AbortController());
  const row = { id: id || `${state.book.id}|ask|${uid()}`, bookId: state.book.id, kind, label, question, quote: quote.slice(0, 400), where: state.reflow ? placeName(currentPage()) : `Page ${currentPage()}`, page: currentPage(), model: cfg.model, provider: cfg.id, text: "", createdAt: Date.now() };
  const el = card(row);
  $(".ask-a", el).append(h("div", { class: "muted small-text" }, "Thinking…"));
  thread.append(el);
  showEmpty();
  el.scrollIntoView({ block: "nearest" });
  setBusy(true);
  setStatus("");
  try {
    const user = await build((msg) => ($(".ask-a", el).firstChild.textContent = msg));
    if (ctl.signal.aborted) return;
    row.text = await askAI(cfg, { system: SYSTEM(), user, maxTokens: 1400 }, aiOpts(ctl.signal, (secs) => setStatus(`The service's per-minute limit was reached: waiting ${secs} s…`)));
    if (ctl.signal.aborted) return;
    showAnswer(el, row.text);
    await db.put("summaries", row);
    el.scrollIntoView({ block: "nearest" });
    return row.text;
  } catch (e) {
    el.remove();
    showEmpty();
    if (!ctl.signal.aborted) setStatus(e.message || String(e), "bad");
  } finally {
    if (ask.run === ctl) {
      ask.run = null;
      setBusy(false);
      setStatus($("#ask-status").classList.contains("bad") ? $("#ask-status").textContent : "", $("#ask-status").classList.contains("bad") ? "bad" : "");
    }
  }
}
export function setStatus(msg, kind = "") {
  const el = $("#ask-status");
  el.textContent = msg;
  el.className = `small-text ${kind || "muted"}`;
}

// The last few questions and answers, so "and why?" makes sense.
function recent() {
  const cards = [...thread.querySelectorAll(".ask-card")].slice(-3);
  return cards
    .map((c) => {
      const q = $(".ask-q > span", c).textContent;
      const a = $(".ask-a", c).textContent.slice(0, 1200);
      return a ? `Q: ${q}\nA: ${a}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

// A question typed in the box (about the passage, if one is attached).
// `label` is the short name shown on the card (a quick option's name, not its whole prompt).
export function askQuestion(question, label) {
  question = question.trim();
  if (!question) return;
  const passage = ask.passage;
  const before = recent();
  input.value = "";
  autosize();
  return run({
    label: label || question,
    question,
    quote: passage?.text || "",
    build: async () =>
      `${before ? `Earlier in this conversation:\n${before}\n\n` : ""}` +
      `The text around where the reader is:\n<text>\n${await textHere()}\n</text>\n\n` +
      (passage ? `The passage the reader selected:\n<passage>\n${passage.text}\n</passage>\n\n` : "") +
      `The reader's question: ${question}`,
  });
}

// ---------------------------------------------------------------------------
// Who's who so far (kept per book, brought up to date with only the new pages)
// ---------------------------------------------------------------------------
const PEOPLE_FORMAT =
  'Group them under **People**, **Places** and **Groups** (leave out an empty group). One line each: "- **Name** — who or what it is and its part in the story so far". Most important first, at most 40 lines in all.';

async function whosWho() {
  const book = state.book;
  const id = `${book.id}|people`;
  const saved = await db.get("summaries", id);
  const upTo = currentPage();
  if (saved && saved.page >= upTo) return showSaved(saved, "Who's who so far");
  const from = saved ? saved.page + 1 : 1;
  thread.querySelector(`[data-id="${CSS.escape(id)}"]`)?.remove();
  return run({
    id,
    kind: "people",
    label: "Who's who so far",
    question: "Who's who",
    build: async (say) => {
      say("Reading the book so far…");
      const pages = await pagesText(from, upTo, (n, t) => say(`Reading the book's text: page ${n} of ${t}…`));
      let list = saved?.text || "";
      // The text in pieces the AI can take; the list is brought up to date piece by piece.
      const size = aiConfig(settings).local ? 10000 : 45000;
      const pieces = [];
      let cur = "";
      for (const p of pages) {
        if (cur.length + p.length > size && cur) pieces.push(cur), (cur = "");
        cur += p + "\n\n";
      }
      if (cur.trim()) pieces.push(cur);
      if (!pieces.length) throw new Error("There is no text up to here (scanned pages need Recognize text first).");
      const cfg = aiConfig(settings);
      for (const [i, piece] of pieces.slice(0, -1).entries()) {
        say(`Reading part ${i + 1} of ${pieces.length}…`);
        list = await askAI(cfg, { system: SYSTEM(), user: listPrompt(list, piece), maxTokens: 1600 }, aiOpts(ask.run?.signal));
      }
      say(pieces.length > 1 ? `Reading part ${pieces.length} of ${pieces.length}…` : "Thinking…");
      return listPrompt(list, pieces.at(-1));
    },
  });
}
const listPrompt = (list, text) =>
  (list ? `Here is the list of the people, places and groups so far:\n<list>\n${list}\n</list>\n\nBring it up to date with the next part of the book (add new ones, update roles; keep it spoiler-free: only what this text says).` : "List the people, places and groups that appear in this part of the book (only what the text says).") +
  ` ${PEOPLE_FORMAT}\n\n<text>\n${text}\n</text>`;

// Who (or what) a name is, from the places it appears up to here.
export async function whoIs(name) {
  name = name.trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (!name) return;
  openAsk();
  const upTo = currentPage();
  return run({
    label: `Who or what is “${name}”?`,
    question: `Who is ${name}`,
    build: async (say) => {
      say("Looking for it in the book so far…");
      const pages = await pagesText(1, upTo, (n, t) => say(`Reading the book's text: page ${n} of ${t}…`));
      const re = new RegExp(`(^|[^\\p{L}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "giu");
      const hits = [];
      pages.forEach((t, i) => {
        for (const m of t.matchAll(re)) hits.push({ page: i + 1, at: m.index, t });
      });
      if (!hits.length) throw new Error(`“${name}” doesn't appear in the book up to here.`);
      // The first mentions and the latest ones tell the most.
      const pick = hits.length > 12 ? [...hits.slice(0, 4), ...hits.slice(-8)] : hits;
      const snippets = pick.map((x) => `[${state.reflow ? "section" : "page"} ${x.page}] …${x.t.slice(Math.max(0, x.at - 350), x.at + 350).replace(/\s+/g, " ")}…`);
      const people = await db.get("summaries", `${state.book.id}|people`);
      return (
        `“${name}” appears ${hits.length} time${hits.length > 1 ? "s" : ""} up to where the reader is. Excerpts:\n<excerpts>\n${snippets.join("\n\n")}\n</excerpts>\n\n` +
        (people?.text ? `Notes on the people so far:\n${people.text.slice(0, 4000)}\n\n` : "") +
        `Who or what is “${name}” in this book, as far as the reader knows now? Then a line on their latest appearance. No spoilers.`
      );
    },
  });
}

function showSaved(row, label) {
  openAsk();
  thread.querySelector(`[data-id="${CSS.escape(row.id)}"]`)?.remove();
  const el = card({ ...row, label: label || row.label });
  thread.append(el);
  showEmpty();
  el.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------------------
// "Previously in this book": back after a few days, a short recap of where you stopped.
// It shows in a card over the page (close it and read on) and stays in the Ask tab.
// ---------------------------------------------------------------------------
const RECAP_AFTER_DAYS = 3;
const DAY = 86400000;

// The last part of the book before where you are (about `chars` characters).
async function textBefore(chars) {
  if (state.reflow) {
    const { section, offset } = state.reflow.offsetAtTop();
    let t = state.reflow.text(section).slice(0, offset + 600);
    for (let n = section - 1; n >= 1 && t.length < chars; n--) t = state.reflow.text(n) + "\n\n" + t;
    return t.slice(-chars);
  }
  const n = currentPage();
  let t = "";
  for (let p = n; p >= 1 && t.length < chars && p > n - 12; p--) t = (await getPageText(p).catch(() => "")) + "\n\n" + t;
  return t.slice(-chars);
}

export async function recapIfAway(lastOpened) {
  const book = state.book;
  if (!book || !lastOpened || settings.recapOnReturn === false || !aiConfig(settings)) return;
  const days = Math.floor((Date.now() - lastOpened) / DAY);
  if (days < RECAP_AFTER_DAYS || (book.progress || 0) < 0.01 || currentPage() < 2) return;
  showRecap(book, days);
}

function showRecap(book, days) {
  $("#recap-card")?.remove();
  const body = h("div", { class: "recap-body" }, h("div", { class: "muted small-text" }, "Catching you up…"));
  const close = () => {
    box.remove();
    if (!done) ask.run?.abort();
  };
  let done = false;
  const box = h("div", { id: "recap-card", role: "dialog", "aria-label": "Previously in this book" },
    h("div", { class: "recap-head" },
      h("strong", {}, "Previously in this book"),
      h("span", { class: "muted small-text" }, ` · you were last here ${days} days ago`),
      h("button", { class: "icon small", title: "Close (Esc)", "aria-label": "Close", onclick: close }, icon("close"))),
    body,
    h("div", { class: "recap-foot small-text" },
      h("button", { class: "link", onclick: () => (close(), openAsk()) }, "Open in Ask"),
      h("button", { class: "link muted", title: "You can switch it back on in Settings", onclick: () => (saveSettings({ recapOnReturn: false }), close(), toast("No more recaps. Switch them back on in Settings › Answers.")) }, "Don't show these")));
  document.body.append(box);
  // At the bottom of the page you're reading, not over the side panels.
  const view = (state.reflow ? flowBox : container).getBoundingClientRect();
  box.style.left = `${Math.max(8, view.left + view.width / 2 - box.offsetWidth / 2)}px`;
  const onKey = (e) => e.key === "Escape" && (close(), document.removeEventListener("keydown", onKey));
  document.addEventListener("keydown", onKey);
  run({
    label: "Previously in this book",
    question: "Recap",
    build: async () => {
      const people = await db.get("summaries", `${book.id}|people`);
      return (
        `The reader is coming back to this book after ${days} days away. The text just before where they stopped:\n<text>\n${await textBefore(14000)}\n</text>\n\n` +
        (people?.text ? `Notes on the people so far:\n${people.text.slice(0, 3000)}\n\n` : "") +
        `Write a short "previously…" recap to help them pick up the thread: 4 to 6 "- " bullets on what has happened most recently (the main people in **bold**), ` +
        `then one line starting "**You stopped at:**" saying the exact moment where the text ends. Only what this text says, nothing from later in the book.`
      );
    },
  }).then((text) => {
    done = true;
    if (!box.isConnected) return;
    if (text) body.innerHTML = renderMarkdown(text);
    else box.remove(); // no answer (no connection...): the Ask tab says why
  });
}

// ---------------------------------------------------------------------------
// Quick prompts: built in, plus your own (☆ keeps what you typed as a button)
// ---------------------------------------------------------------------------
const PASSAGE_PROMPTS = [
  { label: "Explain", prompt: "Explain this passage: what is happening and what it means." },
  { label: "Simplify", prompt: "Rewrite this passage in simple, plain words." },
  { label: "Who is this?", who: true },
  { label: "Summarize", summarize: true },
];
const PAGE_PROMPTS = [
  { label: "Explain this page", prompt: "Explain what is happening on this page, simply." },
  { label: "Who's who so far", people: true },
  { label: "Summarize…", summaries: true },
];

function renderChips() {
  const box = $("#ask-chips");
  box.textContent = "";
  const p = ask.passage;
  const built = p ? PASSAGE_PROMPTS.filter((x) => !x.who || p.text.split(/\s+/).length <= 5) : PAGE_PROMPTS;
  for (const c of built) box.append(h("button", { type: "button", class: "ask-chip", onclick: () => useChip(c) }, c.label));
  for (const c of settings.aiPrompts || [])
    box.append(h("button", {
      type: "button",
      class: "ask-chip mine",
      title: `${c.prompt}\n(Right-click to remove)`,
      onclick: () => askQuestion(c.prompt, c.label),
      oncontextmenu: (e) => {
        e.preventDefault();
        if (!confirm(`Remove the quick prompt “${c.label}”?`)) return;
        saveSettings({ aiPrompts: (settings.aiPrompts || []).filter((x) => x !== c) });
        renderChips();
      },
    }, c.label));
}
function useChip(c) {
  if (c.who) return whoIs(ask.passage.text);
  if (c.people) return whosWho();
  if (c.summaries) return toggleSummaries();
  if (c.summarize) return openSummaries(ask.passage);
  askQuestion(c.prompt, c.label);
}
// The pin on a question you asked: it becomes a button above the box (right-click removes it).
function keepQuestion(prompt) {
  prompt = prompt.trim();
  if ((settings.aiPrompts || []).some((x) => x.prompt === prompt)) return toast("It's already a quick button.");
  const label = prompt.split(/\s+/).slice(0, 4).join(" ").replace(/[?:.,]$/, "") + (prompt.split(/\s+/).length > 4 ? "…" : "");
  saveSettings({ aiPrompts: [...(settings.aiPrompts || []).filter((x) => x.prompt !== prompt), { label, prompt }] });
  renderChips();
  toast(`“${label}” is now a quick button.`);
}

// ---------------------------------------------------------------------------
// The passage you selected
// ---------------------------------------------------------------------------
function showPassage() {
  const box = $("#ask-passage");
  box.hidden = !ask.passage;
  if (ask.passage) $("#ask-passage-text").textContent = ask.passage.text;
  input.placeholder = ask.passage ? "Ask about this passage…" : "Ask anything about the book so far…";
  renderChips();
}
$("#ask-passage-clear").onclick = () => {
  ask.passage = null;
  showPassage();
};

// From the selection bar: the passage goes into the Ask tab.
export function askAboutSelection(sel) {
  ask.passage = { text: sel.text, page: sel.page, hash: textHash(sel.text) };
  openAsk();
  showPassage();
  input.focus();
}

export function openAsk() {
  setPanel(true);
  selectTab("panel", "summary");
}

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------
function autosize() {
  input.style.height = "auto";
  input.style.height = `${Math.min(140, input.scrollHeight)}px`;
}
input.addEventListener("input", autosize);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    askQuestion(input.value);
  }
});
$("#ask-form").addEventListener("submit", (e) => {
  e.preventDefault();
  askQuestion(input.value);
});
$("#ask-stop").onclick = () => {
  ask.run?.abort();
  setStatus("Stopped.");
};

// Called when the tab is shown, and when a book opens.
export async function showAskPane() {
  showSummaryPane();
  showPassage();
}
export async function resetAsk() {
  ask.run?.abort();
  ask.passage = null;
  thread.textContent = "";
  setStatus("");
  if (state.book) {
    // Questions and summaries, in the order they were made.
    const rows = (await db.byBook("summaries", state.book.id)).filter((r) => r.kind !== "people").sort((a, b) => a.createdAt - b.createdAt).slice(-30);
    for (const r of rows) thread.append(card(r));
  }
  showEmpty();
  showPassage();
}
