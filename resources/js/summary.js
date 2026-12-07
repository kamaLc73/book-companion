import { winPath, textHash, displayName } from "./util.js";
import { db, saveSettings, settings, uid } from "./db.js";
import { LANGUAGES, languageName } from "./services.js";
import { AI_PROVIDERS, aiConfig, askAI, listModels, renderMarkdown, summarize } from "./ai.js";
import { $, bookLang, bookOpen, currentPage, h, icon, isDesktop, openExternal, pageCount, placeName, state, toast, viewer } from "./core.js";
import { currentChapter, openSettings, queueSettingsSave, selectTab, setPanel } from "./app.js";
import { drawStickies, renderNotes } from "./annotations.js";
import { bookPages, indexBook } from "./library.js";
import { addCard, card, findCard, setStatus, showAnswer, showEmpty } from "./ask.js";
import { spawn } from "./ocr.js";

// ---------------------------------------------------------------------------
// AI summaries (any AI: on this computer or online, chosen in Settings)
// ---------------------------------------------------------------------------
const englishName = (code) => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
};
export const aiLanguageName = () => englishName(aiLanguageCode());
const aiLanguageCode = () => (settings.aiLanguage === "book" ? bookLang() : settings.aiLanguage === "target" || !settings.aiLanguage ? settings.targetLanguage : settings.aiLanguage);

// Services that don't let apps call them directly are called through curl (desktop app).
// The key goes in a file, not on the command line; both files are removed right after.
async function aiFallback(req, timeout) {
  if (!isDesktop()) throw new Error(`Couldn't reach ${new URL(req.url).host}. Is it running and is the address right?`);
  const temp = String(await native.call("os.getPath", { name: "temp" })).replace(/[\\/]+$/, "");
  const tag = `bc-ai-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const [hFile, bFile, oFile] = ["h.txt", "b.json", "o.json"].map((x) => `${temp}/${tag}-${x}`);
  const headerLines = Object.entries(req.headers).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, "")}`).join("\n");
  try {
    await native.call("filesystem.writeFile", { path: hFile, data: headerLines + "\n" });
    if (req.body) await native.call("filesystem.writeFile", { path: bFile, data: req.body });
    const secs = Math.ceil(timeout / 1000);
    const cmd = `curl.exe -s -S --max-time ${secs} -X ${req.method} -H @"${winPath(hFile)}"${req.body ? ` --data-binary @"${winPath(bFile)}"` : ""} -o "${winPath(oFile)}" -w "%{http_code}" "${req.url}"`;
    const res = await spawn(cmd, temp, timeout + 5000, "No answer in time: try again.");
    const status = +res.out.trim() || 0;
    if (!status) throw new Error(`Couldn't reach ${new URL(req.url).host}: ${res.err.trim().split(/\r?\n/)[0] || "no answer"}. Is it running and is the address right?`);
    const text = await native.call("filesystem.readFile", { path: oFile }).catch(() => "");
    return { status, text };
  } finally {
    for (const p of [hFile, bFile, oFile]) native.call("filesystem.remove", { path: p }).catch(() => {});
  }
}
export const aiOpts = (signal, onWait) => ({ fallback: aiFallback, signal, onWait });

// --- Settings ---
export function fillAiSettings(f) {
  f.aiLanguage.textContent = "";
  f.aiLanguage.append(
    h("option", { value: "target" }, `My language (${languageName(settings.targetLanguage)})`),
    h("option", { value: "book" }, "The book's language"),
  );
  for (const c of LANGUAGES) f.aiLanguage.append(h("option", { value: c }, languageName(c)));
  f.aiProvider.value = settings.aiProvider || "";
  f.aiUrl.value = settings.aiUrl || "";
  f.aiKey.value = settings.aiKey || "";
  f.aiModel.value = settings.aiModel || "";
  f.aiLanguage.value = settings.aiLanguage || "target";
  $("#ai-status").textContent = "";
  updateAiFields(f);
}
function updateAiFields(f) {
  const p = AI_PROVIDERS[f.aiProvider.value];
  $("#ai-settings").classList.toggle("off", !p);
  f.aiUrl.placeholder = p?.url || "https://…/v1";
  $(".ai-key", f).hidden = !!p?.local;
  f.aiKey.placeholder = p?.key ? "Paste your key" : "Only if the server asks for one";
  // The address is filled in for known services: shown only when you must type one.
  $("#ai-advanced").open = f.aiProvider.value === "custom";
  $("#ai-get-key").hidden = !p?.keyUrl;
  const list = $("#ai-models");
  if (list.dataset.for !== f.aiProvider.value) {
    list.dataset.for = f.aiProvider.value;
    list.textContent = "";
    for (const m of p?.models || []) list.append(h("option", { value: m }));
  }
  f.aiModel.placeholder = p?.model ? `${p.model} (or Find models)` : "Find models, or type a model name";
  $("#ai-note").textContent = !p
    ? "Off: choose a service to ask questions and make summaries."
    : p.local
      ? `Runs on this computer: nothing leaves it. ${p.name.replace(/ \(.*/, "")} must be running with a model downloaded${f.aiProvider.value === "ollama" ? " (for example: ollama pull llama3.2)" : ""}.`
      : `${p.free ? p.free + " " : ""}The text you summarize is sent to this service. Your API key stays on this computer and is never put in backups.`;
}
export function aiSettingsFromForm(f) {
  return {
    aiProvider: f.aiProvider.value,
    aiUrl: f.aiUrl.value.trim(),
    aiKey: f.aiKey.value.trim(),
    aiModel: f.aiModel.value.trim(),
    aiLanguage: f.aiLanguage.value || "target",
  };
}
function aiStatus(msg, kind = "") {
  const el = $("#ai-status");
  el.textContent = msg;
  el.className = `small-text ${kind}`;
}
$("#settings-form").aiProvider.addEventListener("change", (e) => {
  const f = e.target.form;
  // A different service: its own address and models (the key is kept only if you type it again).
  f.aiUrl.value = "";
  f.aiModel.value = "";
  f.aiKey.value = "";
  aiStatus("");
  updateAiFields(f);
});
$("#ai-get-key").onclick = () => {
  const p = AI_PROVIDERS[$("#settings-form").aiProvider.value];
  if (p?.keyUrl) openExternal(p.keyUrl);
};
$("#ai-find-models").onclick = async () => {
  const f = $("#settings-form");
  saveSettings(aiSettingsFromForm(f));
  aiStatus("Asking for the list of models…");
  try {
    const models = await listModels(aiConfig(settings), aiOpts());
    const list = $("#ai-models");
    list.textContent = "";
    for (const m of models) list.append(h("option", { value: m }));
    list.dataset.for = f.aiProvider.value;
    if (!models.length) return aiStatus(AI_PROVIDERS[f.aiProvider.value]?.local ? "No models yet: download one first (for example: ollama pull llama3.2)." : "The service listed no models.", "bad");
    if (!f.aiModel.value || !models.includes(f.aiModel.value)) {
      f.aiModel.value = models[0];
      queueSettingsSave(0);
    }
    aiStatus(`${models.length} model${models.length === 1 ? "" : "s"} found. Click the Model box to pick another.`, "ok");
  } catch (e) {
    aiStatus(e.message, "bad");
  }
};
$("#ai-test").onclick = async () => {
  saveSettings(aiSettingsFromForm($("#settings-form")));
  aiStatus("Testing…");
  const t0 = performance.now();
  try {
    const answer = await askAI(aiConfig(settings), { system: "Answer in one short sentence.", user: "Say hello to a reader in a friendly way.", maxTokens: 80 }, { ...aiOpts(undefined, (secs) => aiStatus(`Busy: waiting ${secs} s…`)), timeout: 120000 });
    aiStatus(`Works (${((performance.now() - t0) / 1000).toFixed(1)} s): “${answer.slice(0, 120)}”`, "ok");
  } catch (e) {
    aiStatus(e.message, "bad");
  }
};

// --- Summaries ---
// A small bar above the quick buttons (what, how long, Summarize); the summary itself is a card
// in the conversation, with Listen, Copy, Redo and Remove like any answer. Summaries are kept
// with the book: asking for the same one again shows the saved card instead of writing it again.
const summary = { run: null, selection: null };
export const SUMMARY_KINDS = ["chapter", "page", "pages", "selection"];
export const LENGTH_NAMES = { short: "Short", medium: "Medium", detailed: "Detailed" };

export function showSummaryPane() {
  $("#sum-length").value = settings.aiLength || "medium";
  const what = $("#sum-what");
  $('#sum-what option[value="chapter"]').disabled = !state.chapters.length;
  $('#sum-what option[value="selection"]').disabled = !summary.selection;
  if (what.selectedOptions[0]?.disabled) what.value = "page";
  if (!$("#sum-from").value && bookOpen()) {
    const n = currentPage();
    $("#sum-from").value = n;
    $("#sum-to").value = Math.min(pageCount(), n + (state.reflow ? 2 : 9));
  }
  $("#sum-range").hidden = what.value !== "pages";
}
export function toggleSummaries(open = $("#sum-bar").hidden) {
  $("#sum-bar").hidden = !open;
  if (open) showSummaryPane();
}
$("#sum-close").onclick = () => toggleSummaries(false);
$("#sum-what").onchange = () => {
  $("#sum-range").hidden = $("#sum-what").value !== "pages";
};
$("#sum-length").onchange = () => saveSettings({ aiLength: $("#sum-length").value });
$("#sum-settings").onclick = () => {
  openSettings("answers");
  if (!settings.aiProvider) $("#settings-form").aiProvider.focus();
};

// What to summarize: { text, what, first, last }.
async function summaryTarget(kind) {
  const book = state.book;
  const total = pageCount();
  if (kind === "selection") {
    if (!summary.selection) throw new Error("Select some text in the book first.");
    return { ...summary.selection, what: "a passage" };
  }
  let first, last, what;
  const cur = currentPage();
  if (kind === "chapter") {
    const ch = currentChapter(cur);
    if (!ch) throw new Error("This book has no chapters listed: choose Pages… instead.");
    const next = state.chapters.find((c) => c.page > ch.page);
    first = ch.page;
    last = next ? Math.max(first, next.page - 1) : total;
    what = `the chapter “${ch.title}”`;
  } else if (kind === "page") {
    first = last = cur;
    what = state.reflow ? `the section “${placeName(cur)}”` : `page ${cur}`;
  } else {
    first = Math.max(1, Math.min(total, +$("#sum-from").value || cur));
    last = Math.max(first, Math.min(total, +$("#sum-to").value || first));
    what = state.reflow ? (first === last ? `section ${first}` : `sections ${first} to ${last}`) : first === last ? `page ${first}` : `pages ${first} to ${last}`;
  }
  if (last - first > 150) throw new Error("That's more than 150 pages: summarize fewer at a time.");
  let pages = state.reflow ? Array.from({ length: total }, (_, i) => state.reflow.text(i + 1)) : await bookPages(book.id);
  if (!pages) {
    setSummaryStatus("Reading the book's text…");
    pages = await indexBook(book, (n, t) => setSummaryStatus(`Reading the book's text: page ${n} of ${t}`));
  }
  const text = (pages || []).slice(first - 1, last).filter(Boolean).join("\n\n");
  return { text, what, first, last };
}
function setSummaryStatus(msg, kind = "") {
  setStatus(msg, kind);
}

function flash(el) {
  el.scrollIntoView({ block: "nearest" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
}

async function runSummary(kind = $("#sum-what").value, redo = false) {
  if (!bookOpen()) return;
  if (summary.run) summary.run.abort();
  const ctl = (summary.run = new AbortController());
  const length = $("#sum-length").value;
  $("#sum-go").hidden = true;
  $("#sum-stop").hidden = false;
  let el = null;
  try {
    const target = await summaryTarget(kind);
    if (ctl.signal.aborted) return;
    const language = englishName(aiLanguageCode());
    const book = state.book;
    const where = target.first ? `${target.first}-${target.last}` : `sel:${textHash(target.text)}`;
    const id = `${book.id}|${where}|${length}|${language}`;
    const head = `${target.what[0].toUpperCase()}${target.what.slice(1)}${target.first && target.first !== target.last && !/^(pages|sections)/.test(target.what) ? ` (${state.reflow ? "sections" : "pages"} ${target.first}–${target.last})` : ""}`;
    const page = target.first || summary.selection?.page || currentPage();
    const old = await db.get("summaries", id);
    const saved = redo ? null : old;
    if (saved) {
      el = findCard(id) || addCard(card(saved));
      flash(el);
      setSummaryStatus("Already summarized: here it is. ↻ on the card writes a new one.");
      el = null;
      return;
    }
    const cfg = aiConfig(settings);
    if (!cfg) throw new Error("Not set up yet: press ⚙ at the top to set it up.");
    setSummaryStatus("");
    // Writing one again keeps its name and kind ("The chapter …", not "Pages 25 to 30").
    const row = { id, bookId: book.id, kind: old?.kind || kind, first: target.first || null, last: target.last || null, page, head: old?.head || head, quote: target.first ? "" : target.text.slice(0, 160), length, language, model: cfg.model, provider: cfg.id, text: "", createdAt: Date.now() };
    findCard(id)?.remove();
    el = addCard(card(row));
    const say = (msg) => ($(".ask-a", el).textContent = msg);
    say(`Reading ${target.text.split(/\s+/).length.toLocaleString()} words…`);
    const text = await summarize(
      cfg,
      { text: target.text, what: target.what, book: displayName(book), language, length },
      aiOpts(ctl.signal, (secs) => say(`Busy: waiting ${secs} s, then going on…`)),
      (done, total) => total > 1 && say(done < total - 1 ? `Summarizing part ${done + 1} of ${total - 1}…` : "Putting the parts together…"),
    );
    if (ctl.signal.aborted) return;
    row.text = text;
    await db.put("summaries", row);
    const fresh = card(row);
    el.replaceWith(fresh);
    el = null;
    flash(fresh);
  } catch (e) {
    if (!ctl.signal.aborted) setSummaryStatus(e.message || String(e), "bad");
  } finally {
    if (el) {
      el.remove(); // stopped or failed: no half-written card
      showEmpty();
    }
    if (summary.run === ctl) {
      summary.run = null;
      $("#sum-go").hidden = false;
      $("#sum-stop").hidden = true;
    }
  }
}
$("#sum-go").onclick = () => runSummary();
$("#sum-stop").onclick = () => {
  summary.run?.abort();
  setSummaryStatus("Stopped.");
};

// ↻ on a summary card: write it again (same pages and length).
export function redoSummary(r) {
  if (r.kind === "selection" && summary.selection?.text?.slice(0, 160) !== r.quote) return setSummaryStatus("Select the passage again, then Summarize, to redo this one.", "bad");
  toggleSummaries(true);
  if (r.first) {
    $("#sum-what").value = "pages";
    $("#sum-from").value = r.first;
    $("#sum-to").value = r.last;
    $("#sum-range").hidden = false;
  }
  $("#sum-length").value = r.length;
  runSummary(r.first ? "pages" : "selection", true);
}
// PDF: keep a summary as a sticky note on its first page.
export async function summaryToNote(r) {
  if (!state.pdf || !state.book) return;
  const page = Math.max(1, Math.min(state.pdf.numPages, r.page || 1));
  const n = { id: uid(), bookId: state.book.id, page, x: 12, y: 12, text: `Summary — ${r.head || ""}\n\n${r.text}`, createdAt: Date.now(), updatedAt: Date.now() };
  state.stickies.push(n);
  await db.put("stickies", n);
  drawStickies(page);
  renderNotes();
  toast(`Saved as a note on page ${page}`);
}
export function resetSummary() {
  summary.run?.abort();
  summary.selection = null;
  $("#sum-from").value = $("#sum-to").value = "";
  $("#sum-bar").hidden = true;
}
// From "Summarize" on a passage: summarize it at once.
export function openSummaries(passage) {
  setPanel(true);
  selectTab("panel", "summary");
  toggleSummaries(true);
  if (passage) {
    summary.selection = { text: passage.text, page: passage.page };
    showSummaryPane();
    $("#sum-what").value = "selection";
    runSummary("selection");
  }
}
