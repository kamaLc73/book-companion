// Free, no-AI lookup services: translation, dictionary and encyclopedia.
// Each one is a plain HTTP API; nothing is sent until the user clicks a tool.
import { settings } from "./db.js";

const TIMEOUT_MS = 12000;

export const OFFLINE = "You're offline. Translations, definitions and Wikipedia need the internet.";

async function getJSON(url, init = {}) {
  if (navigator.onLine === false) throw new Error(OFFLINE);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (e) {
    const host = new URL(url).hostname.replace(/^(api|www)\./, "");
    if (e.name === "AbortError") throw new Error(`${host} took too long to answer. Check your internet connection and try again.`);
    if (e instanceof TypeError) throw new Error(`Could not reach ${host}. Check your internet connection and try again.`);
    if (e.status === 429) throw new Error(`${host} has had too many requests. Wait a minute and try again.`);
    if (e.status >= 500) throw new Error(`${host} is not working right now (error ${e.status}). Try again later.`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Translation ----------

// Split long text into pieces the free APIs accept (MyMemory: 500 bytes per request).
function chunk(text, max = 450) {
  const sentences = text.replace(/\s+/g, " ").trim().match(/[^.!?…]+[.!?…]*\s*/g) || [text];
  const out = [];
  let cur = "";
  for (let s of sentences) {
    while (s.length > max) {
      const cut = s.lastIndexOf(" ", max) > 0 ? s.lastIndexOf(" ", max) : max;
      if (cur) { out.push(cur); cur = ""; }
      out.push(s.slice(0, cut));
      s = s.slice(cut);
    }
    if ((cur + s).length > max) { out.push(cur); cur = ""; }
    cur += s;
  }
  if (cur.trim()) out.push(cur);
  return out.map((c) => c.trim()).filter(Boolean);
}

async function myMemory(text, source, target) {
  const pair = `${source === "auto" ? "autodetect" : source}|${target}`;
  const params = new URLSearchParams({ q: text, langpair: pair });
  if (settings.myMemoryEmail) params.set("de", settings.myMemoryEmail);
  const data = await getJSON(`https://api.mymemory.translated.net/get?${params}`);
  const status = Number(data.responseStatus);
  const out = data.responseData?.translatedText || "";
  if (data.quotaFinished || /MYMEMORY WARNING/i.test(out)) {
    throw new Error("Today's free MyMemory quota is used up. Add an email in Settings for a 10× bigger quota, or switch to LibreTranslate.");
  }
  if (status !== 200) throw new Error(data.responseDetails || `Translation failed (${status}).`);
  // MyMemory sometimes answers in capitals ("PEUR" for "frightened"): back to normal case.
  if (out.length > 1 && out === out.toUpperCase() && out !== out.toLowerCase() && text !== text.toUpperCase()) return out.toLowerCase();
  return out;
}

async function libre(text, source, target) {
  if (!settings.libreUrl) throw new Error("Set your LibreTranslate server URL in Settings.");
  const url = settings.libreUrl.replace(/\/+$/, "") + "/translate";
  const data = await getJSON(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ q: text, source, target, format: "text", api_key: settings.libreKey || undefined }),
  });
  if (data.error) throw new Error(data.error);
  return data.translatedText;
}

export async function translate(text, { source = settings.bookLanguage, target = settings.targetLanguage } = {}) {
  if (source === target) throw new Error("The book language and your language are the same. Change them in Settings.");
  const provider = settings.translator === "libre" ? libre : myMemory;
  const parts = [];
  for (const piece of chunk(text)) parts.push(await provider(piece, source, target));
  return decodeEntities(parts.join(" "));
}

function decodeEntities(s) {
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${s}`, "text/html");
  return doc.body.textContent || "";
}

// ---------- Dictionary ----------

const stripHtml = (html) => new DOMParser().parseFromString(html || "", "text/html").body.textContent.trim();

async function freeDictionary(word) {
  const data = await getJSON(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`);
  const entry = data[0];
  const phonetic = entry.phonetic || entry.phonetics?.find((p) => p.text)?.text || "";
  const audio = entry.phonetics?.find((p) => p.audio)?.audio || "";
  const meanings = [];
  for (const e of data) {
    for (const m of e.meanings) {
      meanings.push({
        partOfSpeech: m.partOfSpeech,
        definitions: m.definitions.slice(0, 3).map((d) => ({ text: d.definition, example: d.example || "" })),
        synonyms: [...new Set([...(m.synonyms || []), ...m.definitions.flatMap((d) => d.synonyms || [])])].slice(0, 6),
      });
    }
  }
  return { word: entry.word, phonetic, audio, meanings: meanings.slice(0, 4), source: "Free Dictionary API" };
}

async function wiktionary(word, lang) {
  let data;
  for (const w of [...new Set([word, word.toLowerCase()])]) {
    try {
      data = await getJSON(`https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(w)}`);
      word = w;
      break;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  if (!data) return null;
  const entries = data[lang] || data.en || Object.values(data)[0] || [];
  const meanings = entries.slice(0, 4).map((e) => ({
    partOfSpeech: e.partOfSpeech,
    definitions: e.definitions
      .map((d) => ({ text: stripHtml(d.definition), example: stripHtml(d.parsedExamples?.[0]?.example || d.examples?.[0] || "") }))
      .filter((d) => d.text)
      .slice(0, 3),
    synonyms: [],
  }));
  return { word, phonetic: "", audio: "", meanings, source: "Wiktionary" };
}

export async function define(word, lang = settings.bookLanguage) {
  word = word.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!word) throw new Error("Select a word to define.");
  if (lang === "en" || lang === "auto") {
    try {
      return await freeDictionary(word);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  const result = await wiktionary(word, lang === "auto" ? "en" : lang);
  if (!result || !result.meanings.length) throw new Error(`No dictionary entry found for “${word}”.`);
  return result;
}

// ---------- Encyclopedia (Wikipedia) ----------

export async function explain(term, lang = settings.bookLanguage === "auto" ? "en" : settings.bookLanguage) {
  term = term.trim().replace(/\s+/g, " ");
  if (!term) throw new Error("Select a word or name to look up.");
  const base = `https://${lang}.wikipedia.org`;
  const summary = async (title) => {
    try {
      const s = await getJSON(`${base}/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}?redirect=true`);
      return s.type === "disambiguation" ? null : s;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  };
  let s = term.length <= 80 ? await summary(term) : null;
  if (!s) {
    const q = new URLSearchParams({ action: "query", list: "search", srsearch: term, srlimit: "3", format: "json", origin: "*" });
    const found = await getJSON(`${base}/w/api.php?${q}`);
    for (const hit of found.query?.search || []) {
      s = await summary(hit.title);
      if (s) break;
    }
  }
  if (!s) throw new Error(`Nothing found on Wikipedia for “${term.slice(0, 60)}”.`);
  return {
    title: s.title,
    description: s.description || "",
    extract: s.extract,
    url: s.content_urls?.desktop?.page || `${base}/wiki/${encodeURIComponent(s.title)}`,
    thumbnail: s.thumbnail?.source || "",
  };
}

// ---------- Languages ----------

export const LANGUAGES = ["en", "fr", "ar", "es", "de", "it", "pt", "nl", "ru", "tr", "zh", "ja", "ko", "hi", "fa", "ur", "pl", "sv", "uk", "el", "he", "id", "vi", "th", "ro", "cs"];

export function languageName(code) {
  if (code === "auto") return "Detect automatically";
  try {
    return new Intl.DisplayNames([navigator.language || "en"], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
}
