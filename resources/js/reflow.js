// Flowing text for EPUB books: the book's own pages, one after another in a column that reflows
// to the window, in the reader's choice of text size, line spacing, width and font.
// The book's parts ("sections", one per page of the EPUB) take the place of pages: section n is
// "page" n for bookmarks, summaries, read aloud and the rest.
import { $ } from "./core.js";
import { settings } from "./db.js";

export const flowBox = $("#flow"); // the scrolling box

export const FLOW_FONTS = {
  book: "",
  serif: 'Georgia, "Times New Roman", serif',
  sans: '"Segoe UI", system-ui, sans-serif',
  dyslexic: 'Verdana, "Segoe UI", sans-serif',
};
export const FLOW_USUAL = { flowSize: 19, flowLine: 1.6, flowWidth: 720, flowFont: "book", flowWords: 0, flowWeight: "book", flowAlign: "book" };

// Text size, spacing, width and font, from the settings.
export function applyFlowLook() {
  const s = { ...FLOW_USUAL, ...Object.fromEntries(Object.keys(FLOW_USUAL).filter((k) => settings[k] != null).map((k) => [k, settings[k]])) };
  flowBox.style.setProperty("--flow-size", `${s.flowSize}px`);
  flowBox.style.setProperty("--flow-line", s.flowLine);
  flowBox.style.setProperty("--flow-width", `${s.flowWidth}px`);
  flowBox.style.setProperty("--flow-font", FLOW_FONTS[s.flowFont] || "inherit");
  flowBox.classList.toggle("own-font", !!FLOW_FONTS[s.flowFont]);
  flowBox.style.setProperty("--flow-words", `${+s.flowWords || 0}em`);
  flowBox.classList.toggle("own-words", +s.flowWords > 0);
  flowBox.classList.toggle("bolder", s.flowWeight === "bold");
  flowBox.dataset.align = s.flowAlign;
}

// ---------------------------------------------------------------------------
// The book's styles only apply inside the book: every rule is made to start at .flow-book
// (rules for html/body go to the book itself or to its sections, which carry body's classes).
// ---------------------------------------------------------------------------
function splitSelectors(s) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "," && !depth) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}
export function scopeSelector(sel, scope = ".flow-book") {
  return splitSelectors(sel)
    .map((s) => {
      let r = s.replace(/^(html|:root)(?![\w-])\s*>?\s*/i, "").trim();
      // Rules for body go to each section (which carries body's classes).
      if (/^body(?![\w-])/i.test(r)) {
        r = r.replace(/^body/i, ".bc-chapter");
        return `${scope} ${r}`;
      }
      if (r.startsWith(">")) r = r.slice(1).trim();
      return r ? `${scope} ${r}` : scope;
    })
    .join(", ");
}
function scopeCss(text) {
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(text);
  } catch {
    return "";
  }
  const walk = (rules) => {
    let css = "";
    for (const r of rules) {
      if (r instanceof CSSStyleRule) {
        // Positions taken out of the flow and fixed heights don't suit a column of text.
        const style = r.style.cssText.replace(/(^|;)\s*position\s*:\s*(fixed|sticky)[^;]*/gi, "$1");
        css += `${scopeSelector(r.selectorText)} { ${style} }\n`;
      } else if (r instanceof CSSMediaRule) css += `@media ${r.conditionText} { ${walk(r.cssRules)} }\n`;
      else if (r instanceof CSSSupportsRule) css += `@supports ${r.conditionText} { ${walk(r.cssRules)} }\n`;
      else if (r instanceof CSSFontFaceRule) css += `${r.cssText}\n`;
      // @import (already put inline), @page, @keyframes and the rest are left out.
    }
    return css;
  };
  return walk(sheet.cssRules);
}

// Nothing in a book runs: scripts, frames, forms, event handlers and links to other kinds of
// addresses are taken out; pictures and fonts are already inside the book (data: addresses).
const DROP = "script,iframe,frame,frameset,object,embed,applet,link,meta,base,style,form,input,button,textarea,select,noscript,portal";
function clean(root) {
  root.querySelectorAll(DROP).forEach((e) => e.remove());
  for (const el of root.querySelectorAll("*")) {
    for (const a of [...el.attributes]) {
      const n = a.name.toLowerCase();
      const v = a.value.trim();
      if (n.startsWith("on") || n === "srcset" || n === "formaction" || n === "action") el.removeAttribute(a.name);
      else if ((n === "href" || n === "xlink:href") && !/^(#|https?:|mailto:|data:image\/)/i.test(v)) el.removeAttribute(a.name);
      else if ((n === "src" || n === "poster" || n === "data") && !/^data:(image|audio|video)\//i.test(v)) el.removeAttribute(a.name);
    }
  }
}

// ---------------------------------------------------------------------------
// Text of a section, with where each character sits in the page: whitespace is collapsed and
// blocks (paragraphs, headings...) are kept apart by a line break, so sentences come out right.
// ---------------------------------------------------------------------------
const BLOCK = /^(P|DIV|H[1-6]|LI|BLOCKQUOTE|PRE|TD|TH|DT|DD|SECTION|ARTICLE|ASIDE|FIGURE|FIGCAPTION|TR|TABLE|UL|OL|DL|HEADER|FOOTER|NAV|ADDRESS|CAPTION|CENTER)$/;
function blockOf(node, stop) {
  let el = node.parentElement;
  while (el && el !== stop && !BLOCK.test(el.tagName)) el = el.parentElement;
  return el;
}
function buildIndex(sec) {
  const nodes = [];
  const nodeIdx = [];
  const charIdx = [];
  let text = "";
  let lastBlock = null;
  const walker = document.createTreeWalker(sec, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => (n.nodeType === 3 || n.tagName === "BR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
  });
  const gap = (ch) => {
    if (!text || /\s$/.test(text)) return;
    text += ch;
    nodeIdx.push(-1);
    charIdx.push(0);
  };
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeType === 1) {
      gap("\n");
      continue;
    }
    const block = blockOf(node, sec);
    if (block !== lastBlock) {
      if (text.endsWith(" ")) text = text.slice(0, -1) + "\n";
      else gap("\n");
      lastBlock = block;
    }
    const s = node.data;
    const ni = nodes.push(node) - 1;
    for (let c = 0; c < s.length; c++) {
      const ch = s[c];
      if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "\f") {
        if (!text || /\s$/.test(text)) continue;
        text += " ";
      } else text += ch;
      nodeIdx.push(ni);
      charIdx.push(c);
    }
  }
  const mapped = [];
  for (let i = 0; i < nodeIdx.length; i++) if (nodeIdx[i] >= 0) mapped.push(i);
  return { text, nodes, nodeIdx: Int32Array.from(nodeIdx), charIdx: Int32Array.from(charIdx), mapped: Int32Array.from(mapped), lower: null };
}

// ---------------------------------------------------------------------------
// Footnote bubble
// ---------------------------------------------------------------------------
let noteBubble = null;
let noteShownAt = 0;
function hideNote() {
  noteBubble?.remove();
  noteBubble = null;
}
function showNote(a, content, goThere) {
  hideNote();
  const go = document.createElement("button");
  go.className = "note-go";
  go.title = "Go to the note in the book";
  go.textContent = "↗";
  go.onclick = () => (hideNote(), goThere());
  const body = document.createElement("div");
  body.className = "note-text";
  body.append(...content.childNodes.length && content.tagName !== "P" ? content.childNodes : [content]);
  body.querySelectorAll("a[href]").forEach((x) => x.removeAttribute("href"));
  // What was left of the note's number (". ", ") ") at the start.
  const first = document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode();
  if (first) first.data = first.data.replace(/^[\s.:)\]]+/, "");
  noteBubble = document.createElement("div");
  noteBubble.className = "note-bubble";
  noteBubble.setAttribute("role", "note");
  noteBubble.append(body, go);
  document.body.append(noteBubble);
  // Under the number, or above it near the bottom of the window.
  const r = a.getBoundingClientRect();
  const w = noteBubble.offsetWidth;
  const hgt = noteBubble.offsetHeight;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8));
  const below = r.bottom + 8 + hgt < innerHeight - 8;
  noteBubble.style.left = `${left}px`;
  noteBubble.style.top = `${below ? r.bottom + 8 : Math.max(8, r.top - 8 - hgt)}px`;
  noteShownAt = Date.now();
}
document.addEventListener("pointerdown", (e) => noteBubble && !noteBubble.contains(e.target) && !e.target.closest?.("a[href]") && hideNote(), true);
document.addEventListener("keydown", (e) => e.key === "Escape" && hideNote());
// Scrolling away closes it (not the small moves the page makes by itself as it settles).
flowBox.addEventListener("scroll", () => noteBubble && Date.now() - noteShownAt > 400 && hideNote(), { passive: true });

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------
// onMove({ section, frac }, progress) is called as you read; onLink(target) when a link is clicked
// ("#id" inside the book, or a web address).
export function createReflow(parsed, { onMove, onLink }) {
  const stop = new AbortController();
  const on = (el, type, fn, opts = {}) => el.addEventListener(type, fn, { ...opts, signal: stop.signal });
  flowBox.textContent = "";
  flowBox.scrollTop = 0;

  const style = document.createElement("style");
  style.textContent = scopeCss(parsed.css);
  const article = document.createElement("article");
  article.className = "flow-book";
  const tpl = document.createElement("template");
  tpl.innerHTML = parsed.sections.map((s) => s.html).join("\n");
  clean(tpl.content);
  article.append(tpl.content);
  flowBox.append(style, article);
  const secs = [...article.children].filter((el) => el.classList.contains("bc-chapter"));
  secs.forEach((s, i) => (s.dataset.n = i + 1));

  const indexes = new Map();
  const indexOf = (n) => {
    if (!indexes.has(n)) indexes.set(n, secs[n - 1] ? buildIndex(secs[n - 1]) : { text: "", nodes: [], nodeIdx: new Int32Array(), charIdx: new Int32Array(), mapped: new Int32Array() });
    return indexes.get(n);
  };
  const point = (ix, i) => [ix.nodes[ix.nodeIdx[i]], ix.charIdx[i]];
  // A DOM range for characters [start, end) of section n's text.
  function rangeOf(n, start, end) {
    const ix = indexOf(n);
    let a = start;
    while (a < end && ix.nodeIdx[a] < 0) a++;
    let b = end - 1;
    while (b > a && ix.nodeIdx[b] < 0) b--;
    if (a >= end || ix.nodeIdx[b] < 0) return null;
    const r = document.createRange();
    r.setStart(...point(ix, a));
    const [node, c] = point(ix, b);
    r.setEnd(node, c + 1);
    return r;
  }
  // Which characters of its section a DOM range covers: { n, start, end }.
  function offsetsOf(range) {
    const el = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    const n = +el?.closest?.(".bc-chapter")?.dataset.n;
    if (!n) return null;
    const ix = indexOf(n);
    const m = ix.mapped;
    const firstWhere = (test) => {
      let lo = 0;
      let hi = m.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (test(m[mid])) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    };
    const cmp = (i, extra) => {
      try {
        const [node, c] = point(ix, i);
        return range.comparePoint(node, c + extra);
      } catch {
        return 1;
      }
    };
    const s = firstWhere((i) => cmp(i, 0) >= 0);
    const e = firstWhere((i) => cmp(i, 1) > 0);
    if (s >= m.length || e <= s) return null;
    return { n, start: m[s], end: m[e - 1] + 1 };
  }

  // Where you are: the section at the top of the view and how far into it.
  // A line just below the top edge counts as "here" (a heading scrolled to sits a little lower).
  const SLACK = 24;
  function locate() {
    const y = flowBox.scrollTop + SLACK;
    let lo = 0;
    let hi = secs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (secs[mid].offsetTop <= y) lo = mid;
      else hi = mid - 1;
    }
    const s = secs[lo];
    return { section: lo + 1, frac: s ? Math.max(0, Math.min(1, (y - s.offsetTop) / Math.max(1, s.offsetHeight))) : 0 };
  }
  const progress = () => (flowBox.scrollHeight <= flowBox.clientHeight ? 1 : flowBox.scrollTop / (flowBox.scrollHeight - flowBox.clientHeight));

  let anchor = { section: 1, frac: 0 };
  let frame = 0;
  const moved = () => {
    anchor = locate();
    ctl.current = anchor.section;
    onMove(anchor, progress());
  };
  on(flowBox, "scroll", () => {
    anchor = locate(); // at once, so a change of size right after keeps this place
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(moved);
  }, { passive: true });

  const topOf = (el) => el.getBoundingClientRect().top - flowBox.getBoundingClientRect().top + flowBox.scrollTop;
  // target: section number, { section, frac }, an element id, or a DOM range.
  function goTo(target, { center = false } = {}) {
    let y = null;
    if (typeof target === "number") y = secs[Math.max(1, Math.min(target, secs.length)) - 1]?.offsetTop;
    else if (typeof target === "string") {
      const el = document.getElementById(target.replace(/^#/, ""));
      if (el && article.contains(el)) y = topOf(el) - 16;
    } else if (target instanceof Range) {
      const r = target.getClientRects()[0] || target.getBoundingClientRect();
      y = r.top - flowBox.getBoundingClientRect().top + flowBox.scrollTop - (center ? flowBox.clientHeight / 3 : 24);
    } else if (target?.section) {
      const s = secs[Math.max(1, Math.min(target.section, secs.length)) - 1];
      if (s) y = s.offsetTop + (target.frac || 0) * s.offsetHeight - (target.frac ? SLACK : 0);
    }
    if (y == null) return false;
    flowBox.scrollTop = Math.max(0, y);
    moved();
    return true;
  }
  // Bigger text or a narrower window: stay at the same place in the book.
  let lastHeight = 0;
  const ro = new ResizeObserver(() => {
    const height = article.offsetHeight;
    if (height === lastHeight) return;
    lastHeight = height;
    const keep = anchor;
    if (keep) goTo(keep);
  });
  ro.observe(article);

  // Links: places in the book, or web pages (opened in the browser). A footnote number shows
  // its note in a bubble right there, so you don't lose your place.
  on(article, "click", (e) => {
    const a = e.target.closest("a[href]");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href");
    const note = noteOf(a);
    if (note) showNote(a, note, () => onLink(href));
    else onLink(href);
  });
  function noteOf(a) {
    const href = a.getAttribute("href");
    if (!href.startsWith("#") || href.length < 2) return null;
    const type = `${a.getAttribute("epub:type") || ""} ${a.getAttribute("role") || ""}`;
    const label = a.textContent.trim();
    const looksLikeNote = /noteref/.test(type) || a.closest("sup") || /^[\[(]?([\d]{1,3}|[*†‡§¶]+|[a-z])[\])]?$/i.test(label);
    if (!looksLikeNote) return null;
    const target = document.getElementById(href.slice(1));
    if (!target || !article.contains(target) || target.classList.contains("bc-chapter")) return null;
    // The note itself: the target if it is a block, else the paragraph (or list item) holding it.
    const box = target.matches("aside, li, p, dd, div, section, blockquote, td") ? target : target.closest("aside, li, p, dd, div, blockquote, td");
    if (!box || box.classList.contains("bc-chapter") || box.contains(a)) return null;
    const copy = box.cloneNode(true);
    copy.removeAttribute("id");
    copy.querySelectorAll("[id]").forEach((x) => x.removeAttribute("id"));
    // The note's own "back" number is not needed in the bubble.
    copy.querySelectorAll("a[href]").forEach((x) => {
      if (/^[\[(]?([\d]{1,3}|[*†‡§¶]+|[a-z]|↩︎?|↑|back)[\])\.]?$/i.test(x.textContent.trim())) x.remove();
    });
    const text = copy.textContent.trim();
    if (!text || text.length > 3000) return null;
    return copy;
  }

  // Pictures can change the height of the page as they come in: wait for them (a moment at most).
  const ready = Promise.race([
    Promise.all([...article.querySelectorAll("img")].map((img) => img.decode?.().catch(() => {}))),
    new Promise((r) => setTimeout(r, 1500)),
  ]);

  // ---- Search ----
  const find = { q: "", matches: [], cur: -1 };
  function paintFind() {
    if (!window.Highlight) return;
    const all = find.matches.slice(0, 3000).map((m) => (m.range ||= rangeOf(m.n, m.start, m.end))).filter(Boolean);
    CSS.highlights.set("bc-find", new Highlight(...all));
    const cur = find.matches[find.cur];
    if (cur?.range) CSS.highlights.set("bc-find-now", new Highlight(cur.range));
  }
  function search(query, { again = false, previous = false } = {}) {
    const q = query.toLowerCase();
    if (q !== find.q) {
      find.q = q;
      find.matches = [];
      find.cur = -1;
      again = false;
      for (let n = 1; n <= secs.length && find.matches.length < 5000; n++) {
        const ix = indexOf(n);
        const t = (ix.lower ||= ix.text.toLowerCase());
        for (let i = t.indexOf(q); i >= 0 && find.matches.length < 5000; i = t.indexOf(q, i + q.length)) find.matches.push({ n, start: i, end: i + q.length });
      }
    }
    const total = find.matches.length;
    if (!total) {
      clearFind(false);
      return { current: 0, total: 0 };
    }
    if (again && find.cur >= 0) find.cur = (find.cur + (previous ? -1 : 1) + total) % total;
    else {
      // The first result from the top of the view on.
      const here = locate().section;
      const viewTop = flowBox.getBoundingClientRect().top;
      let i = find.matches.findIndex((m) => m.n >= here);
      while (i >= 0 && i < total && find.matches[i].n === here) {
        const r = (find.matches[i].range ||= rangeOf(here, find.matches[i].start, find.matches[i].end));
        if (r && r.getBoundingClientRect().top >= viewTop) break;
        i++;
      }
      find.cur = i < 0 || i >= total ? 0 : i;
    }
    const m = find.matches[find.cur];
    m.range ||= rangeOf(m.n, m.start, m.end);
    paintFind();
    if (m.range) goTo(m.range, { center: true });
    return { current: find.cur + 1, total };
  }
  function clearFind(forget = true) {
    if (forget) find.q = "";
    find.matches = [];
    find.cur = -1;
    if (window.CSS?.highlights) {
      CSS.highlights.delete("bc-find");
      CSS.highlights.delete("bc-find-now");
    }
  }

  // ---- Highlights: { n, start, end } in a section's text ----
  function paintHighlights(list) {
    if (!window.Highlight) return;
    const byColor = new Map();
    for (const hl of list) {
      if (!hl.flow) continue;
      const r = rangeOf(hl.page, hl.start, hl.end);
      if (!r) continue;
      if (!byColor.has(hl.color)) byColor.set(hl.color, []);
      byColor.get(hl.color).push(r);
    }
    for (const c of ["yellow", "green", "blue", "pink"]) {
      if (byColor.has(c)) CSS.highlights.set(`bc-hl-${c}`, new Highlight(...byColor.get(c)));
      else CSS.highlights.delete(`bc-hl-${c}`);
    }
  }

  // ---- Read aloud: the sentence being read ----
  function markSpoken(n, start, end, follow) {
    if (!window.Highlight) return;
    CSS.highlights.delete("bc-speak");
    if (!n) return;
    const r = rangeOf(n, start, end);
    if (!r) return;
    CSS.highlights.set("bc-speak", new Highlight(r));
    if (!follow) return;
    const rect = r.getBoundingClientRect();
    const box = flowBox.getBoundingClientRect();
    if (rect.top < box.top + 40 || rect.bottom > box.bottom - 60) goTo(r, { center: true });
  }

  // Character in section n's text at the top of the view (where reading aloud starts).
  function offsetAtTop() {
    const { section } = locate();
    const ix = indexOf(section);
    const top = flowBox.getBoundingClientRect().top;
    const m = ix.mapped;
    let lo = 0;
    let hi = m.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const [node, c] = point(ix, m[mid]);
      const r = document.createRange();
      r.setStart(node, c);
      r.setEnd(node, c + 1);
      if (r.getBoundingClientRect().bottom > top) hi = mid;
      else lo = mid + 1;
    }
    return { section, offset: lo < m.length ? m[lo] : 0 };
  }

  // A heading for each section, when the book has no table of contents.
  function headings() {
    return secs
      .map((s, i) => {
        const hd = s.querySelector("h1, h2, h3, .title, .chapter");
        const title = (hd?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 90);
        return title ? { title, dest: `c${i + 1}`, items: [] } : null;
      })
      .filter(Boolean);
  }

  function close() {
    stop.abort();
    ro.disconnect();
    cancelAnimationFrame(frame);
    if (window.CSS?.highlights) CSS.highlights.clear();
    flowBox.textContent = "";
  }

  const ctl = {
    count: secs.length,
    current: 1,
    ready,
    goTo,
    // Changes the look (text size, width...) and stays at the same words.
    refit: (apply) => {
      const at = offsetAtTop();
      const boxTop = () => flowBox.getBoundingClientRect().top;
      const before = rangeOf(at.section, at.offset, at.offset + 1);
      const was = before ? before.getBoundingClientRect().top - boxTop() : 0;
      apply();
      lastHeight = article.offsetHeight;
      const r = rangeOf(at.section, at.offset, at.offset + 1);
      if (!r) return goTo(anchor);
      // The same words at the same height on the screen.
      flowBox.scrollTop += r.getBoundingClientRect().top - boxTop() - was;
      anchor = locate();
    },
    location: () => ({ ...locate(), flow: true }),
    progress,
    text: (n) => indexOf(n).text,
    sectionOfDest: (dest) => +(String(dest).match(/^#?c(\d+)/)?.[1] || 0),
    rangeOf,
    offsetsOf,
    offsetAtTop,
    search,
    clearFind,
    paintHighlights,
    markSpoken,
    headings,
    close,
  };
  return ctl;
}
