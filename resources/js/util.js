// Small helpers with no page or window behind them, so they can be tested with Node (see tests/).

export function fmtDuration(sec) {
  sec = Math.round(sec);
  if (sec < 60) return `${sec}s`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

export const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const displayName = (b) => b?.title || b?.name || "Untitled";

export const winPath = (p) => String(p).replace(/\//g, "\\");

// Addresses are passed to curl inside quotes: only plain web addresses are allowed.
export function checkUrl(url) {
  if (!/^https?:\/\/[^\s"'`^|<>\\]+$/i.test(url)) throw new Error("That address can't be used (only plain http/https addresses).");
  return url;
}

// A search address with the words put in place of {query} / {searchTerms}.
export const fillQuery = (template, q) =>
  template.replace(/\{(searchTerms|query)\??\}/g, encodeURIComponent(q)).replace(/\{[a-zA-Z:]+\?\}/g, "").replace(/ /g, "%20");

// A file name Windows accepts.
export const safeName = (s) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 110) || "Book";

// A short fingerprint of a text (FNV-1a).
export const textHash = (t) => {
  let x = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) x = Math.imul(x ^ t.charCodeAt(i), 0x01000193);
  return (x >>> 0).toString(36);
};

// The language of a text, from its script (Arabic) or its most common little words.
export const STOPWORDS = {
  en: "the and of to is was that with he she it you his her for not are have this but they".split(" "),
  fr: "le la les des est et une un que qui dans pas il elle je vous du au ne se sur avec pour son sa ses".split(" "),
  es: "el la los las y que de en un una es por con no se su lo como para pero".split(" "),
  de: "der die das und ist nicht ein eine ich sie zu mit den dem sich auf auch es".split(" "),
  it: "il la che di e un una non per sono è gli le del della si mi ma".split(" "),
  pt: "o a os as que de não um uma é com para se do da em mas ele ela".split(" "),
};
export function guessLanguage(text) {
  const letters = text.match(/\p{L}/gu) || [];
  if (letters.length < 20) return null;
  const arabic = (text.match(/[؀-ۿ]/g) || []).length;
  if (arabic / letters.length > 0.3) return "ar";
  const words = (text.toLowerCase().match(/\p{L}+/gu) || []).slice(0, 2000);
  if (words.length < 25) return null;
  const sets = Object.fromEntries(Object.entries(STOPWORDS).map(([k, v]) => [k, new Set(v)]));
  const score = Object.fromEntries(Object.keys(sets).map((k) => [k, 0]));
  for (const w of words) for (const k in sets) if (sets[k].has(w)) score[k]++;
  const [best, second] = Object.entries(score).sort((x, y) => y[1] - x[1]);
  return best[1] >= words.length * 0.08 && best[1] >= second[1] * 1.5 ? best[0] : null;
}

// "0.10.0" is newer than "0.9.2".
export function isNewer(a, b) {
  const pa = String(a).replace(/^v/i, "").split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/i, "").split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}
