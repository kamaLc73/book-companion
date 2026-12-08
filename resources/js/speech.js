import { saveSettings, settings } from "./db.js";
import { $, bookLang, bookOpen, container, currentPage, eventBus, goToPage, h, pageCount, placeName, state, toast, viewer, $$ } from "./core.js";
import { flowBox } from "./reflow.js";
import { getPageText, hideSelectionBar, isFlip } from "./app.js";

// ---------------------------------------------------------------------------
// Read aloud (offline, uses the voices installed in Windows)
// ---------------------------------------------------------------------------
// One reading session at a time: either the book (page by page from where you are) or a piece
// of text (a selection or a translation). `index` is the sentence being read in `list`.
export const speech = { token: 0, reading: false, paused: false, mode: "book", page: 0, list: [], index: 0, lang: "en", stopPage: 0, stopTime: 0 };
const RATES = [0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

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
    u.onend = () => resolve();
    u.onerror = (e) => resolve(e.error === "interrupted" || e.error === "canceled" ? "" : e.error || "failed");
    speechSynthesis.speak(u);
  });
}

// Voices come in a moment after the app starts: wait for them (a second at most).
async function voicesReady() {
  if (speechSynthesis.getVoices().length) return;
  await new Promise((r) => {
    speechSynthesis.addEventListener("voiceschanged", r, { once: true });
    setTimeout(r, 1000);
  });
}

// A language Windows has no voice for (Arabic, often): an online voice reads it instead.
let onlineAudio = null;
function speakOnline(text, lang) {
  const parts = [];
  for (let s of sentences(text)) {
    while (s.length > 180) {
      const cut = s.lastIndexOf(" ", 180) > 0 ? s.lastIndexOf(" ", 180) : 180;
      parts.push(s.slice(0, cut));
      s = s.slice(cut).trim();
    }
    if (s) parts.push(s);
  }
  const token = ++speech.token;
  let i = 0;
  const next = () => {
    if (token !== speech.token || i >= parts.length) return;
    const a = (onlineAudio = new Audio(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(parts[i++])}`));
    a.playbackRate = settings.rate || 1;
    a.onended = next;
    a.play().catch(() => {
      let name = lang;
      try {
        name = new Intl.DisplayNames(["en"], { type: "language" }).of(lang) || lang;
      } catch {}
      toast(
        navigator.onLine === false
          ? `You're offline. Windows has no ${name} voice, so ${name} is read by an online voice, which needs the internet.`
          : `Windows has no ${name} voice, and the online voice could not be reached. Check your internet connection, or add a ${name} voice in Windows Settings › Time & language › Speech.`,
        7000,
      );
    });
  };
  next();
}

// Read a piece of text (selection, translation, a word).
export async function speakText(text, lang) {
  stopSpeech();
  lang = String(lang || "en").slice(0, 2).toLowerCase();
  await voicesReady();
  if (!pickVoice(lang)) return speakOnline(text, lang);
  Object.assign(speech, { reading: true, mode: "text", page: 0, list: sentences(text), index: 0, lang });
  openSpeechBar();
  runSpeech();
}

// Read the book from the selection if there is one on screen, otherwise from the top of this page.
async function readAloud() {
  if (!bookOpen()) return;
  stopSpeech();
  let page = currentPage();
  let index = 0;
  if (state.reflow) {
    // Flowing text: from the sentence at the top of the screen.
    const at = state.reflow.offsetAtTop();
    page = at.section;
    let from = 0;
    const list = sentences(await getPageText(page));
    for (let i = 0; i < list.length; i++) {
      const pos = state.reflow.text(page).replace(/\n/g, " ").indexOf(list[i], from);
      if (pos < 0) break;
      if (pos + list[i].length > at.offset) {
        index = i;
        break;
      }
      from = pos + list[i].length;
    }
  }
  const sel = state.selection;
  if (sel?.page && !$("#selection-bar").hidden) {
    page = sel.page;
    const list = sentences(await getPageText(page));
    const probe = sel.text.replace(/\s+/g, " ").trim().slice(0, 24).toLowerCase();
    const found = list.findIndex((x) => x.toLowerCase().includes(probe));
    if (found >= 0) index = found;
    hideSelectionBar();
  }
  Object.assign(speech, { reading: true, mode: "book", page, list: sentences(await getPageText(page)), index, lang: bookLang() });
  $("#btn-read").classList.add("on");
  openSpeechBar();
  applySleep();
  runSpeech();
}

// Speaks from speech.index on. Pausing, skipping or changing speed/voice cancels the running loop
// (the token changes) and starts a new one at the right sentence.
async function runSpeech() {
  const token = ++speech.token;
  speechSynthesis.cancel();
  speech.paused = false;
  while (token === speech.token) {
    if (speech.index >= speech.list.length) {
      if (speech.stopPage && speech.page >= speech.stopPage) {
        stopSpeech();
        return toast(`☾ Sleep timer: stopped at the end of the ${$("#sp-sleep").value === "page" ? "page" : "chapter"}.`);
      }
      if (speech.mode === "text" || speech.page >= pageCount()) return stopSpeech();
      speech.page++;
      speech.index = 0;
      speech.list = sentences(await getPageText(speech.page));
      if (token !== speech.token) return;
      continue;
    }
    if (speech.stopTime && Date.now() >= speech.stopTime) {
      stopSpeech();
      return toast("☾ Sleep timer: reading stopped.");
    }
    updateSpeechBar();
    markSpoken(true);
    state.lastActivity = Date.now();
    const failed = await utter(speech.list[speech.index], speech.lang);
    if (token !== speech.token) return;
    // Windows refused to speak (no voice, audio device gone...): stop here instead of racing through the book.
    if (failed) {
      stopSpeech();
      return toast(failed === "not-allowed" ? "Click Read aloud again to start." : "Windows could not read this aloud. Check that a voice is installed in Settings › Time & language › Speech.", 6000);
    }
    speech.index++;
  }
}

export function pauseSpeech() {
  speech.token++;
  speech.paused = true;
  speechSynthesis.cancel();
  updateSpeechBar();
}
export function togglePauseSpeech() {
  if (!speech.reading) return readAloud();
  speech.paused ? runSpeech() : pauseSpeech();
}

// Move by whole sentences, crossing into the next or previous page when needed.
export async function skipSentence(dir) {
  if (!speech.reading) return;
  const token = ++speech.token; // stop the voice while we move
  speechSynthesis.cancel();
  let { page, index, list } = speech;
  index += dir;
  while (speech.mode === "book" && (index < 0 || index >= list.length)) {
    const next = page + (index < 0 ? -1 : 1);
    if (next < 1 || next > pageCount()) break;
    page = next;
    list = sentences(await getPageText(page));
    if (token !== speech.token) return;
    index = dir < 0 ? list.length - 1 : 0;
  }
  index = Math.max(0, Math.min(index, list.length - 1));
  Object.assign(speech, { page, list, index });
  if (speech.paused) {
    updateSpeechBar();
    markSpoken(true);
  } else runSpeech();
}

// "Stop after": the end of this page or chapter, or a number of minutes from now.
function applySleep() {
  const v = $("#sp-sleep").value;
  speech.stopPage = 0;
  speech.stopTime = 0;
  // In flowing text each part of the book is a chapter (or close to it).
  if (v === "page" || (v === "chapter" && state.reflow)) speech.stopPage = speech.page;
  else if (v === "chapter") {
    const next = state.chapters.find((c) => c.page > speech.page);
    speech.stopPage = next ? next.page - 1 : pageCount();
  } else if (+v) speech.stopTime = Date.now() + +v * 60000;
}

function fillSpeechControls() {
  const rate = $("#sp-rate");
  if (!rate.options.length) for (const r of RATES) rate.append(h("option", { value: r }, `${r}×`));
  rate.value = RATES.reduce((a, b) => (Math.abs(b - settings.rate) < Math.abs(a - settings.rate) ? b : a));
  const sel = $("#sp-voice");
  const lang = (speech.lang || "en").slice(0, 2);
  sel.textContent = "";
  sel.append(h("option", { value: "" }, "Automatic"));
  const voices = speechSynthesis.getVoices();
  const mine = voices.filter((v) => v.lang.toLowerCase().startsWith(lang));
  for (const v of mine.length ? mine : voices) sel.append(h("option", { value: v.voiceURI }, v.name.replace(/^Microsoft /, "").replace(/ - .*$/, "")));
  sel.value = [...sel.options].some((o) => o.value === settings.voice) ? settings.voice : "";
}

function openSpeechBar() {
  fillSpeechControls();
  $("#speech-bar").hidden = false;
  updateSpeechBar();
}

function updateSpeechBar() {
  const playing = !speech.paused;
  $("#sp-play").title = playing ? "Pause (Space)" : "Resume (Space)";
  $("#sp-play").setAttribute("aria-label", $("#sp-play").title);
  $("#sp-play use").setAttribute("href", playing ? "#i-pause" : "#i-play");
  $("#speech-where").textContent =
    speech.mode === "book" ? `${state.reflow ? placeName(speech.page) : `Page ${speech.page}`} · ${Math.min(speech.index + 1, speech.list.length)} of ${speech.list.length}` : `Selection · ${speech.index + 1} of ${speech.list.length}`;
  $("#speech-label").textContent = speech.list[speech.index] || "";
  $("#speech-label").title = speech.list[speech.index] || "";
  $("#sp-sleep").closest("label").hidden = speech.mode !== "book";
  $('#sp-sleep option[value="page"]').hidden = !!state.reflow;
  const left = speech.stopTime ? Math.max(1, Math.ceil((speech.stopTime - Date.now()) / 60000)) : 0;
  $("#sp-sleep-left").textContent = left ? `${left}′` : "";
  $("#sp-sleep-left").title = left ? `${left} min left` : "";
  $("#sp-sleep").closest("label").classList.toggle("on", !!$("#sp-sleep").value);
}

export function stopSpeech() {
  speech.token++;
  onlineAudio?.pause();
  onlineAudio = null;
  speech.reading = false;
  speech.paused = false;
  speechSynthesis.cancel();
  $("#speech-bar").hidden = true;
  $("#btn-read").classList.remove("on");
  markSpoken(false);
}

// ---- Follow along: the sentence being read is marked on the page and kept in view ----
// Where each character of the page text sits: the text is rebuilt from pdf.js's text items the same
// way the reader builds it (whitespace collapsed), so a sentence maps back to the items it came from.
const spokenGeom = { page: 0, text: "", at: [], items: [], view: null };
async function pageGeometry(n) {
  if (spokenGeom.page === n && spokenGeom.doc === state.pdf) return spokenGeom;
  const page = await state.pdf.getPage(n);
  const { items } = await page.getTextContent();
  let text = "";
  const at = []; // at[i] = [item, char in item] for text[i]
  items.forEach((it, i) => {
    const s = (it.str ?? "") + (it.hasEOL ? "\n" : "");
    for (let c = 0; c < s.length; c++) {
      if (/\s/.test(s[c])) {
        if (text.endsWith(" ")) continue;
        text += " ";
      } else text += s[c];
      at.push([i, c]);
    }
  });
  return Object.assign(spokenGeom, { page: n, doc: state.pdf, text, at, items, view: page.view });
}

// Boxes (as fractions of the page) around characters [from, to) of the page text.
function spokenBoxes(g, from, to) {
  const spans = new Map(); // item -> [first char, last char]
  for (let i = from; i < to; i++) {
    const [it, c] = g.at[i];
    if (!(g.items[it].str || "").trim()) continue;
    const s = spans.get(it);
    spans.set(it, s ? [s[0], c] : [c, c]);
  }
  const [x0, y0, x1, y1] = g.view;
  const W = x1 - x0;
  const H = y1 - y0;
  const boxes = [];
  for (const [it, [a, b]] of spans) {
    const { str, width, transform: t } = g.items[it];
    const fh = Math.hypot(t[2], t[3]) || g.items[it].height || 10;
    const len = str.length || 1;
    const sideways = Math.abs(t[1]) > 1e-3 || Math.abs(t[2]) > 1e-3;
    const left = t[4] + (sideways ? 0 : (width * a) / len);
    const right = t[4] + (sideways ? width : (width * Math.min(b + 1, len)) / len);
    const box = { x: (left - x0) / W, w: (right - left) / W, y: (y1 - (t[5] + fh * 0.9)) / H, h: (fh * 1.15) / H };
    // Join pieces of the same line so the mark has no gaps between words.
    const prev = boxes.at(-1);
    if (prev && Math.abs(prev.y - box.y) < box.h * 0.4 && box.x >= prev.x && box.x - (prev.x + prev.w) < box.h * 2) {
      prev.w = Math.max(prev.w, box.x + box.w - prev.x);
    } else boxes.push(box);
  }
  return boxes;
}

const spoken = { page: 0, boxes: [], userScroll: 0 };
function drawSpoken(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return null;
  let layer = pv.div.querySelector(".speak-layer");
  if (!layer) pv.div.append((layer = h("div", { class: "speak-layer" })));
  layer.textContent = "";
  if (spoken.page !== pageNumber) return null;
  for (const b of spoken.boxes) layer.append(h("div", { style: `left:${b.x * 100}%;top:${b.y * 100}%;width:${b.w * 100}%;height:${b.h * 100}%` }));
  return layer.firstChild;
}
eventBus.on("textlayerrendered", ({ pageNumber }) => pageNumber === spoken.page && drawSpoken(pageNumber));
eventBus.on("pagerendered", ({ pageNumber }) => pageNumber === spoken.page && drawSpoken(pageNumber));

// Mark the sentence being read; with `follow`, bring it into view unless you just scrolled away yourself.
async function markSpoken(follow) {
  const old = spoken.page;
  spoken.page = 0;
  spoken.boxes = [];
  if (old) drawSpoken(old);
  if (state.reflow) return markSpokenFlow(follow);
  if (!speech.reading || speech.mode !== "book" || !state.pdf) return;
  const { page, index, list, token } = speech;
  const g = await pageGeometry(page);
  if (token !== speech.token || speech.page !== page || speech.index !== index) return; // moved on meanwhile
  // Find this sentence after the ones before it (the same words can appear twice on a page).
  let from = 0;
  for (let i = 0; i <= index; i++) {
    const at = g.text.indexOf(list[i], from);
    if (at < 0) {
      from = -1;
      break;
    }
    if (i === index) {
      spoken.boxes = spokenBoxes(g, at, at + list[i].length);
      spoken.page = page;
    }
    from = at + list[i].length;
  }
  const first = drawSpoken(page);
  if (!follow || Date.now() - spoken.userScroll < 5000) return;
  if (!first) {
    if (viewer.currentPageNumber !== page) viewer.currentPageNumber = page;
    return;
  }
  const r = first.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  const last = first.parentNode.lastChild.getBoundingClientRect();
  if (r.top >= box.top + 40 && last.bottom <= box.bottom - 60 && r.left >= box.left && r.right <= box.right) return;
  if (isFlip() && !viewer._getVisiblePages().ids.has(page)) {
    viewer.currentPageNumber = page;
    return requestAnimationFrame(() => markSpoken(true));
  }
  container.scrollTop += r.top - box.top - box.height / 3;
  if (r.left < box.left || r.right > box.right) container.scrollLeft += r.left - box.left - 40;
}
// Flowing text: the sentence is found in the section's text and marked there.
function markSpokenFlow(follow) {
  const flow = state.reflow;
  if (!speech.reading || speech.mode !== "book") return flow.markSpoken(0);
  const { page, index, list } = speech;
  const text = flow.text(page).replace(/\n/g, " "); // same length: offsets still match
  let from = 0;
  for (let i = 0; i <= index; i++) {
    const at = text.indexOf(list[i], from);
    if (at < 0) return flow.markSpoken(0);
    if (i === index) return flow.markSpoken(page, at, at + list[i].length, follow && Date.now() - spoken.userScroll >= 5000);
    from = at + list[i].length;
  }
}
flowBox.addEventListener("wheel", () => speech.reading && (spoken.userScroll = Date.now()), { passive: true });

// Scrolling with the wheel or keys while listening pauses the following for a few seconds.
container.addEventListener("wheel", () => speech.reading && (spoken.userScroll = Date.now()), { passive: true });
container.addEventListener("pointerdown", (e) => speech.reading && e.target === container && (spoken.userScroll = Date.now()));

$("#btn-speech-stop").onclick = stopSpeech;
$("#btn-read").onclick = () => (speech.reading ? stopSpeech() : readAloud());
$("#sp-play").onclick = togglePauseSpeech;
$("#sp-prev").onclick = () => skipSentence(-1);
$("#sp-next").onclick = () => skipSentence(1);
$("#sp-rate").onchange = (e) => {
  saveSettings({ rate: +e.target.value });
  if (speech.reading && !speech.paused) runSpeech(); // say the current sentence again at the new speed
};
$("#sp-voice").onchange = (e) => {
  saveSettings({ voice: e.target.value });
  if (speech.reading && !speech.paused) runSpeech();
};
$("#sp-sleep").onchange = () => {
  applySleep();
  updateSpeechBar();
};
speechSynthesis.addEventListener?.("voiceschanged", () => speech.reading && fillSpeechControls());
// Buttons in the bar don't take the keyboard focus away from the book.
$$("#speech-bar button").forEach((b) => b.addEventListener("mousedown", (e) => e.preventDefault()));
