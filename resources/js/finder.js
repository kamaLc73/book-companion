import { checkUrl, winPath, fillQuery, safeName, displayName } from "./util.js";
import { db, saveSettings, settings } from "./db.js";
import { $, $$, app, container, h, icon, isDesktop, openExternal, pdfjsLib, state, toast } from "./core.js";
import { auto, closeCurrent, closePopovers, hideSelectionBar, openBookById, readPathAsFile, saveNow, stopAutoScroll } from "./app.js";
import { finishSticky, setPen, setSticky } from "./annotations.js";
import { pauseSpeech, speech } from "./speech.js";
import { LIBRARY_ORDER, PDF_OPTIONS, addToLibrary, fullText, inView, openBookMenu, readTo, renderShelfBar, searchEverything, shelfNames, updateBook } from "./library.js";
import { spawn } from "./ocr.js";

// ---------------------------------------------------------------------------
// Find books: free, legal books (copyright ended) from Standard Ebooks and Project Gutenberg,
// downloaded into your Downloads folder and added to the library.
// ---------------------------------------------------------------------------
const SE = "https://standardebooks.org";
const finder = { busy: new Set(), seq: 0 };

async function searchStandardEbooks(q) {
  const res = await fetch(`${SE}/ebooks?query=${encodeURIComponent(q)}&per-page=24`);
  if (!res.ok) throw new Error(`Standard Ebooks: ${res.status}`);
  const doc = new DOMParser().parseFromString(await res.text(), "text/html");
  return [...doc.querySelectorAll('li[typeof="schema:Book"]')].map((li) => {
    const about = li.getAttribute("about") || "";
    return {
      key: `se:${about}`,
      source: "Standard Ebooks",
      title: li.querySelector('p:not(.author) [property="schema:name"]')?.textContent.trim() || about.split("/").pop(),
      author: [...li.querySelectorAll('.author [property="schema:name"]')].map((s) => s.textContent.trim()).join(", "),
      cover: null, // their pictures can't be shown outside their site; a title cover is drawn instead
      lang: "en",
      page: `${SE}${about}`,
      // Their files are named after the book's address: /ebooks/a/b/c -> a_b_c.epub
      epub: `${SE}${about}/downloads/${about.replace(/^\/ebooks\//, "").split("/").join("_")}.epub`,
    };
  });
}

async function searchGutenberg(q, lang) {
  // Gutenberg's own catalogue search ("l.fr" keeps one language), most downloaded first.
  const res = await fetch(`https://www.gutenberg.org/ebooks/search.opds/?query=${encodeURIComponent(lang ? `${q} l.${lang}` : q)}`);
  if (!res.ok) throw new Error(`Project Gutenberg: ${res.status}`);
  const doc = new DOMParser().parseFromString(await res.text(), "application/xml");
  return [...doc.getElementsByTagName("entry")]
    .map((e) => ({ id: (e.getElementsByTagName("id")[0]?.textContent || "").match(/\/ebooks\/(\d+)\.opds$/)?.[1], e }))
    .filter((x) => x.id)
    .map(({ id, e }) => ({
      key: `pg:${id}`,
      source: "Project Gutenberg",
      title: (e.getElementsByTagName("title")[0]?.textContent || "").replace(/\s*\((English|French|Spanish|German|Italian|Portuguese|Arabic)\)$/, "").trim(),
      author: (e.getElementsByTagName("content")[0]?.textContent.trim() || "").replace(/^\d[\d,]* downloads?$/i, ""),
      cover: `https://www.gutenberg.org/cache/epub/${id}/pg${id}.cover.medium.jpg`,
      lang: lang || "",
      page: `https://www.gutenberg.org/ebooks/${id}`,
      epub: `https://www.gutenberg.org/ebooks/${id}.epub3.images`,
    }));
}

// Internet Archive: scanned books that are free to download (old enough to be out of copyright,
// or shared under an open licence). Books it only lends are left out.
const IA = "https://archive.org";
const IA_LANGS = { en: "eng OR English", fr: "fre OR fra OR French", es: "spa OR Spanish", de: "ger OR deu OR German", it: "ita OR Italian", pt: "por OR Portuguese", ar: "ara OR Arabic" };
const IA_LANG_NAMES = { eng: "en", english: "en", fre: "fr", fra: "fr", french: "fr", spa: "es", spanish: "es", ger: "de", deu: "de", german: "de", ita: "it", italian: "it", por: "pt", portuguese: "pt", ara: "ar", arabic: "ar" };
// "Dickens, Charles, 1812-1870" -> "Charles Dickens"
const iaPerson = (name) => {
  const parts = String(name).split(",").map((x) => x.trim()).filter((x) => x && !/^\d|^ca\.|\d{3,}/.test(x));
  return parts.length >= 2 ? `${parts[1]} ${parts[0]}` : parts[0] || "";
};
async function searchInternetArchive(q, lang) {
  const words = q.replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim();
  if (!words) return [];
  const query = [
    "mediatype:texts",
    `(title:(${words}) OR creator:(${words}))`,
    "-access-restricted-item:true",
    "-collection:(inlibrary OR printdisabled)",
    "(year:[* TO 1930] OR licenseurl:*creativecommons* OR licenseurl:*publicdomain*)",
    lang && IA_LANGS[lang] ? `language:(${IA_LANGS[lang]})` : "",
  ].filter(Boolean).join(" AND ");
  const fields = ["identifier", "title", "creator", "language", "year"].map((f) => `fl[]=${f}`).join("&");
  const res = await fetch(`${IA}/advancedsearch.php?q=${encodeURIComponent(query)}&${fields}&sort[]=downloads+desc&rows=24&output=json`);
  if (!res.ok) throw new Error(`Internet Archive: ${res.status}`);
  const docs = (await res.json()).response?.docs || [];
  return docs.map((d) => {
    const creators = [].concat(d.creator || []);
    const language = String([].concat(d.language || [])[0] || "").toLowerCase();
    return {
      key: `ia:${d.identifier}`,
      source: "Internet Archive",
      ia: d.identifier,
      title: [].concat(d.title || d.identifier)[0],
      author: creators.slice(0, 2).map(iaPerson).filter(Boolean).join(", "),
      cover: `${IA}/services/img/${encodeURIComponent(d.identifier)}`,
      lang: IA_LANG_NAMES[language] || "",
      year: d.year || "",
      page: `${IA}/details/${encodeURIComponent(d.identifier)}`,
    };
  });
}
// The file to download from an Internet Archive item: its PDF with text (best in this reader),
// another PDF, or its EPUB.
async function internetArchiveFile(id) {
  const res = await fetch(`${IA}/metadata/${encodeURIComponent(id)}/files`);
  if (!res.ok) throw new Error(`Internet Archive: ${res.status}`);
  const files = ((await res.json()).result || []).filter((f) => !f.private && f.name && !f.name.includes("/"));
  const pick =
    files.find((f) => f.format === "Text PDF") ||
    files.find((f) => /\.pdf$/i.test(f.name) && !/_bw\.pdf$/i.test(f.name)) ||
    files.find((f) => /\.pdf$/i.test(f.name)) ||
    files.find((f) => /\.epub$/i.test(f.name));
  if (!pick) throw new Error("This item has no PDF or EPUB to download.");
  return { url: `${IA}/download/${encodeURIComponent(id)}/${encodeURIComponent(pick.name)}`, ext: /\.epub$/i.test(pick.name) ? "epub" : "pdf" };
}

// ---------------------------------------------------------------------------
// Book sources you control (Find books › Sources…)
//   builtin : Standard Ebooks, Project Gutenberg, Internet Archive (can be turned off, not removed)
//   opds    : any book catalogue in the OPDS format (the standard many free libraries publish);
//             its books appear in Find books with an Add button
//   web     : any website's search page; its button opens the site in your browser
// ---------------------------------------------------------------------------
const BUILTIN_SOURCES = [
  { id: "se", name: "Standard Ebooks", kind: "builtin", on: true, note: "Carefully edited classics (English)." },
  { id: "pg", name: "Project Gutenberg", kind: "builtin", on: true, note: "75,000+ public-domain books, many languages." },
  { id: "ia", name: "Internet Archive", kind: "builtin", on: true, note: "Scanned old books, free to download." },
];
const DEFAULT_WEB = { id: "web-google", name: "Google", kind: "web", on: true, url: "https://www.google.com/search?q={query} ebook" };

function findSources() {
  let list = Array.isArray(settings.findSources) ? settings.findSources.map((s) => ({ ...s })) : [...BUILTIN_SOURCES.map((s) => ({ ...s })), { ...DEFAULT_WEB }];
  for (const b of BUILTIN_SOURCES) if (!list.some((s) => s.id === b.id)) list.push({ ...b });
  // Built-ins keep their own name and description.
  list = list.map((s) => (s.kind === "builtin" ? { ...BUILTIN_SOURCES.find((b) => b.id === s.id), on: s.on !== false } : s));
  return list.filter((s) => s.kind !== "builtin" || BUILTIN_SOURCES.some((b) => b.id === s.id));
}
const saveSources = (list) => saveSettings({ findSources: list.map(({ note, ...s }) => s) });

// Text from the web. Many catalogues don't allow pages to read them directly (CORS), so the
// desktop app falls back to Windows' own curl for those.
async function fetchText(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw Object.assign(new Error(`The site answered ${res.status}.`), { http: true });
    return await res.text();
  } catch (e) {
    if (e.http) throw e;
    if (!isDesktop()) throw new Error("The site didn't answer, or doesn't let apps read it.");
    checkUrl(url);
    const temp = String(await native.call("os.getPath", { name: "temp" })).replace(/[\\/]+$/, "");
    const out = `${temp}/bc-fetch-${Date.now().toString(36)}.txt`;
    const res = await spawn(`curl.exe -L -f -s -S --max-time 25 -A "BookCompanion/1.0" -o "${winPath(out)}" "${url}"`, temp, 30000, "The site took too long to answer.");
    try {
      if (res.code !== 0) throw new Error(res.err.trim().split(/\r?\n/)[0] || "The site did not answer.");
      return await native.call("filesystem.readFile", { path: out });
    } finally {
      native.call("filesystem.remove", { path: out }).catch(() => {});
    }
  }
}

// Where to search a catalogue: the address itself if it has {query}, else the search address
// the catalogue advertises (directly, or through an OpenSearch description).
async function opdsTemplate(src) {
  if (/\{(searchTerms|query)\??\}/.test(src.url)) return src.url;
  if (src.template) return src.template;
  const doc = new DOMParser().parseFromString(await fetchText(src.url), "application/xml");
  const links = [...doc.getElementsByTagName("link")].filter((l) => l.getAttribute("rel") === "search");
  let template = null;
  for (const l of links) {
    const href = new URL(l.getAttribute("href"), src.url).href;
    if (/\{searchTerms\??\}/.test(decodeURIComponent(href))) {
      template = decodeURIComponent(href);
      break;
    }
    if (/opensearchdescription/.test(l.getAttribute("type") || "")) {
      try {
        const osd = new DOMParser().parseFromString(await fetchText(href), "application/xml");
        const u = [...osd.getElementsByTagName("Url")].find((x) => /atom|opds/.test(x.getAttribute("type") || "")) || osd.getElementsByTagName("Url")[0];
        if (u) template = new URL(u.getAttribute("template"), href).href.replace(/%7B/gi, "{").replace(/%7D/gi, "}");
      } catch {}
      if (template) break;
    }
  }
  if (!template) throw new Error(`${src.name}: no search found. Paste its search address with {query} where the words go.`);
  src.template = template;
  saveSources(findSources().map((s) => (s.id === src.id ? { ...s, template } : s)));
  return template;
}

const OPDS_ACQ = /^http:\/\/opds-spec\.org\/acquisition(\/open-access)?$|^enclosure$/;
function opdsLinks(el, base) {
  const out = { epub: null, pdf: null, cover: null, page: null, detail: null };
  for (const l of [...el.children].filter((c) => c.localName === "link")) {
    const rel = l.getAttribute("rel") || "";
    const type = l.getAttribute("type") || "";
    const href = l.getAttribute("href");
    if (!href) continue;
    const url = new URL(href, base).href;
    if (OPDS_ACQ.test(rel) || (rel.startsWith("http://opds-spec.org/acquisition") && !/borrow|buy|subscribe|sample/.test(rel))) {
      if (/epub/.test(type)) {
        // The richest EPUB (with pictures) first.
        if (!out.epub || (/noimages/.test(out.epub) && !/noimages/.test(url))) out.epub = url;
      } else if (/pdf/.test(type) && !out.pdf) out.pdf = url;
    } else if (/opds-spec\.org\/image(\/thumbnail)?$|^http:\/\/opds-spec\.org\/cover/.test(rel) && /^image\//.test(type || "image/")) {
      if (!out.cover || /thumbnail/.test(rel) === false) out.cover = url;
    } else if (rel === "alternate" && /html/.test(type)) out.page ||= url;
    else if ((rel === "subsection" || rel === "alternate" || rel === "related" || !rel) && /atom|opds/.test(type) && !/search|\?query=/.test(url)) out.detail ||= url;
  }
  return out;
}
function parseOpds(xml, base) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("That address didn't return a book catalogue (OPDS).");
  return [...doc.getElementsByTagName("entry")].map((e) => {
    const text = (tag) => [...e.children].find((c) => c.localName === tag)?.textContent.replace(/\s+/g, " ").trim() || "";
    const authors = [...e.children].filter((c) => c.localName === "author").map((a) => [...a.children].find((c) => c.localName === "name")?.textContent.trim()).filter(Boolean);
    const lang = [...e.getElementsByTagNameNS("*", "language")][0]?.textContent.trim().slice(0, 2).toLowerCase() || "";
    return { id: text("id") || text("title"), title: text("title"), author: authors.join(", ") || (text("content").length < 80 ? text("content") : ""), lang, ...opdsLinks(e, base) };
  });
}

async function searchOpds(src, q) {
  const url = checkUrl(fillQuery(await opdsTemplate(src), q));
  const entries = parseOpds(await fetchText(url), url);
  return entries
    .filter((e) => e.title && (e.epub || e.pdf || e.detail))
    .slice(0, 30)
    .map((e) => ({
      key: `opds:${src.id}:${e.id}`,
      source: src.name,
      title: e.title,
      author: e.author.replace(/^\d[\d,]* downloads?$/i, ""),
      cover: e.cover,
      lang: e.lang,
      page: e.page || e.detail || url,
      ...(e.epub ? { epub: e.epub } : {}),
      ...(e.pdf && !e.epub ? { pdf: e.pdf } : {}),
      ...(!e.epub && !e.pdf ? { detail: e.detail } : {}),
    }));
}
// A catalogue result that only points to the book's own page: read that page for the file.
async function opdsResolve(b) {
  const xml = await fetchText(checkUrl(b.detail));
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const root = doc.documentElement;
  const found = opdsLinks(root, b.detail);
  for (const e of parseOpds(xml, b.detail)) {
    if (found.epub || found.pdf) break;
    Object.assign(found, { epub: e.epub, pdf: e.pdf });
  }
  if (found.epub) return { url: found.epub, ext: "epub" };
  if (found.pdf) return { url: found.pdf, ext: "pdf" };
  throw new Error("No free EPUB or PDF was found for this book.");
}

// Where downloaded books are saved.
async function findFolder() {
  if (settings.findFolder) return settings.findFolder.replace(/[\\/]+$/, "");
  return String(await native.call("os.getPath", { name: "downloads" })).replace(/[\\/]+$/, "");
}

// ----- The Sources window -----
const KIND_LABEL = { builtin: "Built in", opds: "Catalogue", web: "Website" };
let editingSource = null;
function openSourcesDialog() {
  editingSource = null;
  renderSourcesDialog();
  $("#sources-dialog").showModal();
}
function renderSourcesDialog() {
  const dlg = $("#sources-dialog");
  const list = findSources();
  const rows = $("#sources-list");
  rows.textContent = "";
  list.forEach((s, i) => {
    const move = (d) => {
      const next = findSources();
      const [it] = next.splice(i, 1);
      next.splice(i + d, 0, it);
      saveSources(next);
      renderSourcesDialog();
    };
    rows.append(
      h("div", { class: `source-row${s.on === false ? " off" : ""}` },
        h("input", {
          type: "checkbox",
          title: s.on === false ? "Turned off" : "Turned on",
          "aria-label": `Use ${s.name}`,
          ...(s.on !== false ? { checked: true } : {}),
          onchange: (e) => {
            saveSources(findSources().map((x) => (x.id === s.id ? { ...x, on: e.target.checked } : x)));
            renderSourcesDialog();
          },
        }),
        h("div", { class: "src-main" },
          h("div", {}, h("strong", {}, s.name), " ", h("span", { class: "kind" }, KIND_LABEL[s.kind])),
          h("div", { class: "muted src-url", title: s.url || "" }, s.note || s.url || ""),
          sourceHealth.has(s.id)
            ? h("div", { class: `src-health ${sourceHealth.get(s.id).ok ? "ok" : "bad"}` },
                sourceHealth.get(s.id).ok ? `Last search: worked (${sourceHealth.get(s.id).n} books)` : `Last search: failed — ${sourceHealth.get(s.id).msg}`)
            : ""),
        h("button", { type: "button", class: "icon small", title: "Move up", disabled: i === 0, onclick: () => move(-1) }, "↑"),
        h("button", { type: "button", class: "icon small", title: "Move down", disabled: i === list.length - 1, onclick: () => move(1) }, "↓"),
        s.kind !== "builtin" ? h("button", { type: "button", class: "small", onclick: () => editSource(s) }, "Edit") : h("span", { class: "src-pad" }),
        s.kind !== "builtin"
          ? h("button", {
              type: "button",
              class: "small",
              onclick: () => {
                if (!confirm(`Remove “${s.name}” from your sources?`)) return;
                saveSources(findSources().filter((x) => x.id !== s.id));
                renderSourcesDialog();
              },
            }, "Remove")
          : h("span", { class: "src-pad" }),
      ),
    );
  });
  const f = $("#source-form");
  f.querySelector("legend").textContent = editingSource ? `Edit “${editingSource.name}”` : "Add a source";
  $("#source-save").textContent = editingSource ? "Save" : "Add";
  $("#source-cancel").hidden = !editingSource;
  if (!editingSource && !f.dataset.dirty) {
    f.reset();
    $("#source-test-result").textContent = "";
  }
  updateSourceHint();
  $("#find-folder").textContent = settings.findFolder || "Downloads (default)";
  $("#find-folder-reset").hidden = !settings.findFolder;
  dlg.querySelectorAll(".desktop-only").forEach((el) => (el.hidden = !isDesktop()));
}
function updateSourceHint() {
  const kind = $("#source-kind").value;
  $("#source-hint").textContent =
    kind === "opds"
      ? "The catalogue's search address, with {query} where your words go — for example https://www.gutenberg.org/ebooks/search.opds/?query={query}. A catalogue's main address also works if it advertises its search."
      : "The site's search address, with {query} where your words go — for example https://www.example.org/search?q={query}. Its button opens the site in your browser.";
}
function editSource(s) {
  editingSource = s;
  const f = $("#source-form");
  f.dataset.dirty = "1";
  $("#source-name").value = s.name;
  $("#source-kind").value = s.kind;
  $("#source-url").value = s.url;
  $("#source-test-result").textContent = "";
  renderSourcesDialog();
  $("#source-name").focus();
}
function sourceFromForm() {
  const name = $("#source-name").value.trim().replace(/\s+/g, " ").slice(0, 40);
  const kind = $("#source-kind").value;
  const url = $("#source-url").value.trim();
  if (!name) throw new Error("Give the source a name.");
  checkUrl(url.replace(/\{(searchTerms|query)\??\}/g, "x"));
  if (kind === "web" && !/\{(searchTerms|query)\??\}/.test(url)) throw new Error("Put {query} in the address where your search words go.");
  return { id: editingSource?.id || `src-${Date.now().toString(36)}`, name, kind, url, on: editingSource ? editingSource.on !== false : true };
}
$("#source-kind").addEventListener("change", updateSourceHint);
$("#source-form").addEventListener("input", (e) => (e.currentTarget.dataset.dirty = "1"));
$("#source-test").onclick = async () => {
  const out = $("#source-test-result");
  try {
    const s = sourceFromForm();
    const q = $("#source-try").value.trim() || "dickens";
    if (s.kind === "web") {
      openExternal(fillQuery(s.url, q));
      return void (out.textContent = "Opened in your browser.");
    }
    out.textContent = "Searching…";
    const found = await searchOpds({ ...s, template: null }, q);
    const addable = found.filter((b) => b.epub || b.pdf || b.detail).length;
    out.textContent = found.length ? `Works: ${found.length} books found for “${q}”, ${addable} can be added.` : `The catalogue answered, but found nothing for “${q}”.`;
  } catch (e) {
    out.textContent = `Didn't work: ${e.message || e}`;
  }
};
$("#source-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const out = $("#source-test-result");
  try {
    const s = sourceFromForm();
    const list = findSources();
    const i = list.findIndex((x) => x.id === s.id);
    if (i >= 0) list[i] = s;
    else list.push(s);
    saveSources(list);
    editingSource = null;
    delete e.currentTarget.dataset.dirty;
    renderSourcesDialog();
    toast(`“${s.name}” ${i >= 0 ? "saved" : "added to your sources"}.`);
  } catch (err) {
    out.textContent = err.message || String(err);
  }
});
$("#source-cancel").onclick = () => {
  editingSource = null;
  delete $("#source-form").dataset.dirty;
  renderSourcesDialog();
};
$("#find-folder-change").onclick = async () => {
  try {
    const dir = await native.call("os.showFolderDialog", { title: "Where should downloaded books go?" });
    if (dir) saveSettings({ findFolder: String(dir).replace(/[\\/]+$/, "") });
  } catch {}
  renderSourcesDialog();
};
$("#find-folder-reset").onclick = () => {
  saveSettings({ findFolder: "" });
  renderSourcesDialog();
};
$("#sources-restore").onclick = () => {
  if (!confirm("Put the sources back the way they came (your added sources are removed)?")) return;
  saveSettings({ findSources: null });
  renderSourcesDialog();
};
$("#btn-find-sources").onclick = openSourcesDialog;
$("#sources-dialog").addEventListener("close", () => {
  if ($("#library").classList.contains("finding") && $("#find-query").value.trim().length >= 2) runFind();
});

function setFinding(on) {
  $("#library").classList.toggle("finding", on);
  $("#find-pane").hidden = !on;
  $("#btn-find-books").textContent = on ? "My books" : "Find books";
  if (on) setTimeout(() => $("#find-query").focus(), 0);
  else renderLibrary();
}
$("#btn-find-books").onclick = () => setFinding(!$("#library").classList.contains("finding"));

$("#find-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runFind();
});
$("#find-query").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.stopPropagation();
    if (e.target.value) e.target.value = "";
    else setFinding(false);
  }
});

// How each source did on its last search (shown in the Sources window).
const sourceHealth = new Map();
async function runFind() {
  const q = $("#find-query").value.trim().replace(/\s+/g, " ");
  const lang = $("#find-lang").value;
  const status = $("#find-status");
  const grid = $("#find-grid");
  if (q.length < 2) return void (status.textContent = "Type a title or an author.");
  const seq = ++finder.seq;
  status.textContent = "Searching…";
  grid.textContent = "";
  const owned = new Map((await db.all("books")).filter((b) => b.sourceKey).map((b) => [b.sourceKey, b]));
  const all = findSources().filter((s) => s.on !== false);
  const web = all.filter((s) => s.kind === "web");
  const BUILTIN_SEARCH = {
    se: () => (!lang || lang === "en" ? searchStandardEbooks(q) : Promise.resolve([])),
    pg: () => searchGutenberg(q, lang),
    ia: () => searchInternetArchive(q, lang),
  };
  const searchers = all
    .filter((s) => s.kind !== "web")
    .map((s) => ({ src: s, run: s.kind === "builtin" ? BUILTIN_SEARCH[s.id] : () => searchOpds(s, q) }))
    .filter((x) => x.run);
  const withTimeout = (p, name) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${name} took too long to answer.`)), 20000))]);
  let count = 0;
  const problems = [];
  let pending = searchers.length;
  const show = () => {
    status.textContent = "";
    status.append(
      !searchers.length ? "No book sources are turned on. " : count ? `${count} free book${count === 1 ? "" : "s"}. ` : pending ? "Searching… " : "No free books found. ",
      ...web.map((w) =>
        h("button", {
          type: "button",
          class: "link",
          title: "Opens your web browser. Books you download there are offered for your library.",
          onclick: () => openExternal(checkUrl(fillQuery(w.url, q))),
        }, `Search on ${w.name}`),
      ),
      h("button", { type: "button", class: "link", onclick: openSourcesDialog }, "Sources…"),
      problems.length ? h("div", { class: "find-problem" }, problems.join(" ")) : "",
    );
  };
  show();
  // Every source runs on its own: one that is down never stops the others.
  const lists = searchers.map(() => null);
  await Promise.all(
    searchers.map(({ src, run }, i) =>
      withTimeout(run(), src.name)
        .then((list) => {
          lists[i] = list;
          sourceHealth.set(src.id, { ok: true, n: list.length, at: Date.now() });
        })
        .catch((e) => {
          const msg = e.message || `${src.name} did not answer.`;
          problems.push(msg.startsWith(src.name) ? msg : `${src.name}: ${msg}`);
          sourceHealth.set(src.id, { ok: false, msg, at: Date.now() });
        })
        .finally(() => {
          if (seq !== finder.seq) return;
          pending--;
          grid.textContent = "";
          count = 0;
          // Books whose title or author has every word you typed come first (a source can also
          // answer with books that only mention them).
          const words = q.toLowerCase().split(" ");
          const fold = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
          const fits = (b) => words.every((w) => fold(`${b.title} ${b.author}`).includes(fold(w)));
          const merged = lists.flat().filter(Boolean);
          for (const b of [...merged.filter(fits), ...merged.filter((b) => !fits(b))]) grid.append(findCard(b, owned.get(b.key))), count++;
          show();
        }),
    ),
  );
}

const textCover = (b) => h("span", { class: "text-cover" }, h("span", { class: "t" }, b.title), h("span", { class: "a" }, b.author || ""));
function findCard(b, owned) {
  const btn = h("button", { class: "primary small" });
  const setOwned = (book) => {
    btn.className = "small";
    btn.textContent = "Open";
    btn.onclick = (e) => (e.stopPropagation(), openBookById(book.id));
  };
  if (owned) setOwned(owned);
  else {
    btn.textContent = "Add";
    btn.onclick = async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      btn.textContent = "Downloading…";
      try {
        setOwned(await downloadBook(b, (s) => (btn.textContent = s)));
        toast(`“${b.title}” is in your library.`);
      } catch (err) {
        console.error(err);
        btn.textContent = "Add";
        toast(`Couldn't add “${b.title}”. ${err.message || err}`, 7000);
      } finally {
        btn.disabled = false;
      }
    };
  }
  return h("div", { class: "book-card find-card", title: `${b.title}${b.author ? ` — ${b.author}` : ""}` },
    h("div", { class: "cover", onclick: () => openExternal(b.page), title: "Open the book's page" },
      b.cover
        ? h("img", { src: b.cover, alt: "", loading: "lazy", referrerpolicy: "no-referrer", onerror: (e) => e.target.replaceWith(textCover(b)) })
        : textCover(b)),
    h("div", { class: "name" }, b.title),
    h("div", { class: "meta" }, b.author || "Unknown author"),
    h("div", { class: "meta source" }, [b.source, b.year, b.lang?.toUpperCase()].filter(Boolean).join(" · ")),
    btn,
  );
}

async function downloadBook(b, status) {
  if (!isDesktop()) throw new Error("Downloading books works in the desktop app.");
  if (finder.busy.has(b.key)) throw new Error("It is already downloading.");
  finder.busy.add(b.key);
  try {
    let url = b.epub || b.pdf;
    let ext = b.epub ? "epub" : "pdf";
    if (b.ia) ({ url, ext } = await internetArchiveFile(b.ia));
    else if (b.detail) ({ url, ext } = await opdsResolve(b));
    if (b.source === "Standard Ebooks") {
      // Their download link first shows a thank-you page that points to the real file.
      const page = await (await fetch(url)).text();
      const m = page.match(/url=([^"']*download-token=[^"']+)/);
      if (m) url = new URL(m[1].replace(/&amp;/g, "&"), SE).href;
    }
    checkUrl(url);
    const dir = await findFolder();
    await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
    const base = safeName(`${b.title}${b.author ? ` - ${b.author.split(",")[0]}` : ""}`);
    let path = `${dir}/${base}.${ext}`;
    for (let n = 2; n < 50; n++) {
      try {
        await native.call("filesystem.getStats", { path });
        path = `${dir}/${base} (${n}).${ext}`;
      } catch {
        break;
      }
    }
    finder.ignore.add(path.toLowerCase());
    const res = await spawn(`curl.exe -L -f -s -S --retry 2 -A "BookCompanion/1.0" -o "${winPath(path)}" "${url}"`, dir, 300000, "The download took too long.");
    if (res.code !== 0) throw new Error(res.err.trim().split(/\r?\n/)[0] || "The download failed.");
    status(ext === "epub" ? "Preparing…" : "Adding…");
    const book = await addToLibrary(path, { sourceKey: b.key, ...(b.author ? { author: b.author } : {}), title: b.title });
    if (!book.sourceKey) await updateBook(book.id, { sourceKey: b.key });
    return book;
  } finally {
    finder.busy.delete(b.key);
  }
}
finder.ignore = new Set();

// ---------------------------------------------------------------------------
// Books on your Desktop and in Downloads: PDFs that look like books (and every EPUB) are
// offered for the library. "Not a book" is remembered; nothing is added without asking.
// ---------------------------------------------------------------------------
const WATCH_PLACES = [
  ["desktop", "Desktop"],
  ["downloads", "Downloads"],
];
const placeWords = (place) => (place === "Desktop" ? "on your Desktop" : "in your Downloads");
const NOT_BOOK_NAME = /invoice|facture|receipt|re[cç]u|statement|relev[eé]|ticket|boarding|billet|\bcv\b|resume|résumé|contra[ct]t|formulaire|\bform\b|attestation|certificat|payslip|bulletin|\border\b|commande|devis|quote|bank|banque/i;
const suggest = { list: [], scanning: false, lastScan: 0, dirs: [], timer: null };
const VERDICTS_KEY = "bc.bookcheck";
const verdicts = (() => {
  try {
    return JSON.parse(localStorage.getItem(VERDICTS_KEY)) || {};
  } catch {
    return {};
  }
})();
function rememberVerdict(key, isBook) {
  verdicts[key] = isBook;
  const keys = Object.keys(verdicts);
  if (keys.length > 600) for (const k of keys.slice(0, keys.length - 600)) delete verdicts[k];
  localStorage.setItem(VERDICTS_KEY, JSON.stringify(verdicts));
}

// Does this PDF look like a book? Long, or medium-length with chapters, and not named like paperwork.
async function looksLikeBook(path, name) {
  if (NOT_BOOK_NAME.test(name)) return { book: false };
  const file = await readPathAsFile(path);
  const pdf = await pdfjsLib.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(await file.arrayBuffer()) }).promise;
  try {
    const pages = pdf.numPages;
    const outline = (await pdf.getOutline().catch(() => null)) || [];
    return { book: pages >= 60 || (pages >= 24 && outline.length >= 3), pages };
  } finally {
    pdf.loadingTask?.destroy?.();
  }
}

export async function scanForBooks({ notify = false } = {}) {
  if (!isDesktop() || settings.suggestBooks === false || suggest.scanning) return;
  suggest.scanning = true;
  try {
    const library = await db.all("books");
    const owned = new Set(library.map((b) => b.id.toLowerCase().split("|").slice(0, 2).join("|")));
    const dismissed = new Set(settings.suggestDismissed || []);
    const found = [];
    for (const [name, label] of WATCH_PLACES) {
      let dir;
      try {
        dir = String(await native.call("os.getPath", { name })).replace(/[\\/]+$/, "");
        const entries = await native.call("filesystem.readDirectory", { path: dir });
        for (const e of entries) {
          if (e.type !== "FILE" || !/\.(pdf|epub)$/i.test(e.entry)) continue;
          const path = e.path || `${dir}/${e.entry}`;
          if (finder.ignore.has(path.toLowerCase())) continue;
          const st = await native.call("filesystem.getStats", { path }).catch(() => null);
          if (!st || st.size < 30000 || st.size > 300 * 1024 * 1024) continue;
          const key = `${e.entry}|${st.size}`.toLowerCase();
          if (owned.has(key) || dismissed.has(key)) continue;
          found.push({ path, name: e.entry, size: st.size, key, place: label, modified: st.modifiedAt || 0 });
        }
      } catch (err) {
        console.warn("Book scan", name, err);
      }
      if (dir && !suggest.dirs.includes(dir)) {
        suggest.dirs.push(dir);
        native.call("filesystem.createWatcher", { path: dir }).catch(() => {});
      }
    }
    found.sort((a, b) => b.modified - a.modified);
    const books = [];
    let checked = 0;
    for (const f of found) {
      if (/\.epub$/i.test(f.name)) {
        books.push({ ...f, pages: 0 });
        continue;
      }
      if (f.key in verdicts) {
        if (verdicts[f.key]) books.push({ ...f, pages: verdicts[`${f.key}|pages`] || 0 });
        continue;
      }
      if (checked++ >= 15) continue; // the rest are looked at next time
      try {
        const v = await looksLikeBook(f.path, f.name);
        rememberVerdict(f.key, v.book);
        if (v.pages) verdicts[`${f.key}|pages`] = v.pages;
        if (v.book) books.push({ ...f, pages: v.pages });
      } catch (err) {
        rememberVerdict(f.key, false); // damaged or locked: don't keep trying
      }
    }
    const before = new Set(suggest.list.map((b) => b.key));
    suggest.list = books;
    suggest.lastScan = Date.now();
    renderSuggestions();
    const fresh = books.filter((b) => !before.has(b.key));
    if (notify && fresh.length && !app.classList.contains("show-library") && !app.classList.contains("no-book"))
      toast(`New book ${placeWords(fresh[0].place)}: “${fresh[0].name.replace(/\.(pdf|epub)$/i, "")}”. Open the library (Ctrl+L) to add it.`, 7000);
  } finally {
    suggest.scanning = false;
  }
}

export function renderSuggestions() {
  const box = $("#lib-suggest");
  box.textContent = "";
  const list = suggest.list;
  box.hidden = !list.length || settings.suggestBooks === false;
  if (box.hidden) return;
  const places = [...new Set(list.map((b) => b.place))].map(placeWords).join(" and ");
  box.append(
    h("div", { class: "suggest-head" },
      h("strong", {}, list.length === 1 ? `A book ${places}` : `${list.length} books ${places}`),
      h("span", { class: "muted" }, list.length === 1 ? " — add it to your library?" : " — add them to your library?"),
      h("span", { class: "spacer" }),
      list.length > 1 ? h("button", { class: "small", onclick: () => addSuggested(list.slice()) }, "Add all") : null,
      h("button", {
        class: "small link",
        title: "Stop looking for books on the Desktop and in Downloads",
        onclick: () => {
          saveSettings({ suggestBooks: false });
          renderSuggestions();
          toast("Book suggestions are off. Turn them back on in ⋯ › Settings.", 5000);
        },
      }, "Don't suggest"),
    ),
    h("div", { class: "suggest-list" },
      ...list.map((b) =>
        h("div", { class: "suggest-row", title: b.path },
          h("span", { class: "kind" }, /\.epub$/i.test(b.name) ? "EPUB" : "PDF"),
          h("span", { class: "nm" }, b.name.replace(/\.(pdf|epub)$/i, "")),
          h("span", { class: "muted" }, [b.pages ? `${b.pages} pages` : "", b.place].filter(Boolean).join(" · ")),
          h("button", { class: "small primary", "data-key": b.key, onclick: () => addSuggested([b]) }, "Add"),
          h("button", {
            class: "small",
            title: "Don't suggest this file again",
            onclick: () => {
              saveSettings({ suggestDismissed: [...(settings.suggestDismissed || []), b.key].slice(-500) });
              suggest.list = suggest.list.filter((x) => x !== b);
              renderSuggestions();
            },
          }, "Not a book"),
        ),
      ),
    ),
  );
}

async function addSuggested(list) {
  let added = 0;
  for (const b of list) {
    const btn = [...$$("#lib-suggest button[data-key]")].find((x) => x.dataset.key === b.key);
    if (btn) (btn.disabled = true), (btn.textContent = "Adding…");
    try {
      if (/\.epub$/i.test(b.name)) toast(`Preparing “${b.name}”…`, 60000);
      await addToLibrary(b.path);
      added++;
      suggest.list = suggest.list.filter((x) => x.key !== b.key);
      renderSuggestions();
      await renderLibrary();
    } catch (err) {
      console.error(err);
      if (btn) (btn.disabled = false), (btn.textContent = "Add");
      toast(`Couldn't add “${b.name}”. ${err.message || err}`, 7000);
      return;
    }
  }
  toast(added === 1 ? "Added to your library." : `Added ${added} books to your library.`);
}

// New files in those folders: look again a moment after they finish arriving.
addEventListener("watchFile", (e) => {
  const d = e.detail || {};
  if (!/\.(pdf|epub)$/i.test(d.filename || "") || d.action === "delete") return;
  if (d.dir && !suggest.dirs.some((x) => x.replace(/\\/g, "/").toLowerCase() === String(d.dir).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase())) return;
  clearTimeout(suggest.timer);
  suggest.timer = setTimeout(() => scanForBooks({ notify: true }), 2500);
});

export async function renderLibrary() {
  const all = await db.all("books");
  const names = shelfNames(all);
  renderShelfBar(all, names);
  const view = settings.libraryShelf || "all";
  const query = $("#library-search").value.trim().toLocaleLowerCase();
  const words = query.split(/\s+/).filter(Boolean);
  const books = all
    .filter((b) => inView(b, view))
    .filter((b) => {
      const name = `${displayName(b)} ${b.name || ""}`.toLocaleLowerCase();
      return words.every((w) => name.includes(w));
    })
    .sort(LIBRARY_ORDER[settings.librarySort] || LIBRARY_ORDER.opened);
  const grid = $("#book-grid");
  grid.textContent = "";
  $("#library-count").textContent = all.length
    ? words.length || view !== "all" ? `${books.length} of ${all.length} books` : `${all.length} book${all.length === 1 ? "" : "s"}`
    : "";
  $("#library-tools").hidden = !all.length;
  $("#library-nomatch").textContent = words.length ? "No book titles match your search." : "No books here yet. Use a book's … menu to put it on a shelf.";
  $("#library-sort").value = settings.librarySort || "opened";
  $("#library-empty").hidden = all.length > 0;
  $("#library-nomatch").hidden = !(all.length && !books.length);
  for (const b of books) {
    const pct = Math.round((b.progress || 0) * 100);
    grid.append(
      h("div", { class: "book-card", onclick: () => openBookById(b.id) },
        h("div", { class: "cover" }, b.cover ? h("img", { src: b.cover, alt: "" }) : displayName(b)),
        h("button", {
          class: "icon card-menu",
          title: "Finished, shelves, remove",
          "aria-label": "Book menu",
          onclick: (e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            openBookMenu(b, names, r.left, r.bottom + 4);
          },
        }, icon("more")),
        h("div", { class: "name", title: displayName(b) }, displayName(b)),
        h("div", { class: "meta" }, b.finishedAt ? "Finished" : b.pages ? (readTo(b) ? `Page ${readTo(b)} of ${b.pages}` : `${b.pages} pages`) : ""),
        b.shelves?.length ? h("div", { class: "meta shelves", title: b.shelves.join(", ") }, b.shelves.join(" · ")) : null,
        h("div", { class: "bar" }, h("div", { style: `width:${b.finishedAt ? 100 : pct}%` }))),
    );
    grid.lastChild.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openBookMenu(b, names, e.clientX, e.clientY);
    });
  }
  searchEverything(query);
}

let librarySearchTimer;
$("#library-search").addEventListener("input", () => {
  clearTimeout(librarySearchTimer);
  librarySearchTimer = setTimeout(renderLibrary, 250);
});
$("#library-search").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && e.target.value) {
    e.stopPropagation();
    e.target.value = "";
    renderLibrary();
  }
});
$("#library-sort").addEventListener("change", (e) => {
  saveSettings({ librarySort: e.target.value });
  renderLibrary();
});

export async function removeBook(id) {
  if (state.book?.id === id) {
    await closeCurrent();
    app.classList.add("no-book");
  }
  for (const store of ["highlights", "bookmarks", "ocr", "ink", "stickies", "summaries"]) for (const x of await db.byBook(store, id)) await db.delete(store, x.id);
  await db.delete("texts", id);
  fullText.cache.delete(id);
  await db.delete("files", id);
  await db.delete("files", `${id}|pages`); // an EPUB's fixed pages
  await db.delete("books", id);
  if (settings.lastBookId === id) saveSettings({ lastBookId: null });
  // You emptied the library yourself: don't offer to bring it back from a backup.
  if (!(await db.all("books")).length) saveSettings({ libraryEmptied: true });
  renderLibrary();
}

export async function toggleLibrary() {
  if (app.classList.contains("no-book")) return;
  await saveNow();
  const show = app.classList.toggle("show-library");
  if (show) {
    // Reading aloud and the other reading tools belong to the book, not the library.
    if (speech.reading && !speech.paused) pauseSpeech();
    if (auto.on) stopAutoScroll();
    setPen(false);
    setSticky(false);
    finishSticky();
    hideSelectionBar();
    closePopovers();
    renderLibrary();
    if (Date.now() - suggest.lastScan > 60000) scanForBooks();
  } else container.focus();
}
