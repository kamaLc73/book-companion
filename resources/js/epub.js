// EPUB books. An EPUB is a zip of web pages. parseEpub reads them (pictures and fonts put
// inline) for the flowing-text reader (see reflow.js); epubToHtml joins them into one printable
// page, which the desktop app can print to a PDF ("fixed pages") with the Edge engine of Windows.
import { unzip } from "./zip.js";

const MIME = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  bmp: "image/bmp", ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2", css: "text/css",
};
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const dirOf = (path) => path.slice(0, path.lastIndexOf("/") + 1);
const isExternal = (href) => /^[a-z][a-z0-9+.-]*:/i.test(href);
function resolve(base, href) {
  try {
    return decodeURIComponent(new URL(href, `http://book/${base}`).pathname.slice(1));
  } catch {
    return href;
  }
}

function base64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// The book's parts: { title, author, toc, css, sections: [{ key, html }], cover }. `toc` is the
// book's own table of contents: [{ title, dest, items }], where dest is the id of a place in the
// sections (a section's key "c3", or "c3__note1" inside it).
export async function parseEpub(buffer) {
  const files = await unzip(buffer);
  const lower = new Map([...files.keys()].map((k) => [k.toLowerCase(), k]));
  const bytesOf = (path) => files.get(path) || files.get(lower.get(path.toLowerCase()));
  const textOf = (path) => {
    const b = bytesOf(path);
    return b ? new TextDecoder().decode(b) : null;
  };
  const parseXml = (s) => new DOMParser().parseFromString(s || "", "application/xml");

  const container = parseXml(textOf("META-INF/container.xml"));
  const opfPath = container.getElementsByTagNameNS("*", "rootfile")[0]?.getAttribute("full-path");
  if (!opfPath || !textOf(opfPath)) throw new Error("This EPUB has no book description inside.");
  const opf = parseXml(textOf(opfPath));
  const opfDir = dirOf(opfPath);
  const meta = (tag) => opf.getElementsByTagNameNS("*", tag)[0]?.textContent.replace(/\s+/g, " ").trim() || "";
  const title = meta("title");
  const author = meta("creator");

  const manifest = new Map(); // id -> { path, type, props }
  const typeOf = new Map(); // path -> media type
  for (const it of opf.getElementsByTagNameNS("*", "item")) {
    const entry = { path: resolve(opfDir, it.getAttribute("href") || ""), type: it.getAttribute("media-type") || "", props: it.getAttribute("properties") || "" };
    manifest.set(it.getAttribute("id"), entry);
    typeOf.set(entry.path, entry.type);
  }
  const spineEl = opf.getElementsByTagNameNS("*", "spine")[0];
  const spine = [...opf.getElementsByTagNameNS("*", "itemref")]
    .map((r) => manifest.get(r.getAttribute("idref")))
    .filter((it) => it && /html/.test(it.type) && bytesOf(it.path));
  if (!spine.length) throw new Error("This EPUB has no readable pages.");
  const keyOf = new Map(spine.map((it, i) => [it.path, `c${i + 1}`]));

  const dataUrls = new Map();
  const dataUrl = (path) => {
    if (dataUrls.has(path)) return dataUrls.get(path);
    const b = bytesOf(path);
    const ext = path.split(".").pop().toLowerCase();
    const url = b ? `data:${typeOf.get(path) || MIME[ext] || "application/octet-stream"};base64,${base64(b)}` : "";
    dataUrls.set(path, url);
    return url;
  };

  // Stylesheets: fonts and pictures they mention are put inline; their page sizes are dropped (ours wins).
  const css = [];
  const seenCss = new Set();
  const rewriteCss = (text, dir, depth = 0) =>
    text
      .replace(/@page\b[^{]*\{[^}]*\}/g, "")
      .replace(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)["']?\s*\)?[^;]*;/g, (m, href) => {
        const path = resolve(dir, href);
        if (depth > 3 || seenCss.has(path) || !textOf(path)) return "";
        seenCss.add(path);
        return rewriteCss(textOf(path), dirOf(path), depth + 1);
      })
      .replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (m, href) => (isExternal(href) || href.startsWith("#") ? m : `url("${dataUrl(resolve(dir, href))}")`));
  const addCssFile = (path) => {
    if (seenCss.has(path)) return;
    seenCss.add(path);
    const t = textOf(path);
    if (t) css.push(rewriteCss(t, dirOf(path)));
  };

  const out = document.implementation.createHTMLDocument("");
  const sections = [];
  for (const item of spine) {
    const key = keyOf.get(item.path);
    const dir = dirOf(item.path);
    const src = textOf(item.path);
    let doc = new DOMParser().parseFromString(src, "application/xhtml+xml");
    if (doc.getElementsByTagName("parsererror").length || !doc.body) doc = new DOMParser().parseFromString(src, "text/html");
    for (const l of doc.querySelectorAll("link")) if (/stylesheet/i.test(l.getAttribute("rel") || "")) addCssFile(resolve(dir, l.getAttribute("href") || ""));
    for (const st of doc.querySelectorAll("style")) css.push(rewriteCss(st.textContent, dir));
    const body = doc.body || doc.documentElement;
    body.querySelectorAll("script").forEach((s) => s.remove());
    for (const el of body.querySelectorAll("[id]")) el.id = `${key}__${el.id}`;
    for (const a of body.querySelectorAll("a[name]")) if (!a.id) a.id = `${key}__${a.getAttribute("name")}`;
    for (const a of body.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href");
      if (isExternal(href)) continue;
      const [file, frag] = href.split("#");
      const target = file ? resolve(dir, file) : item.path;
      const tk = keyOf.get(target);
      if (tk) a.setAttribute("href", frag ? `#${tk}__${frag}` : `#${tk}`);
      else a.removeAttribute("href");
    }
    for (const img of body.querySelectorAll("img[src]")) img.setAttribute("src", dataUrl(resolve(dir, img.getAttribute("src"))));
    for (const im of body.getElementsByTagNameNS(SVG_NS, "image")) {
      const href = im.getAttributeNS(XLINK_NS, "href") || im.getAttribute("href");
      if (href && !isExternal(href)) {
        const url = dataUrl(resolve(dir, href));
        im.setAttributeNS(XLINK_NS, "xlink:href", url);
        im.setAttribute("href", url);
      }
    }
    const section = out.createElement("section");
    section.id = key;
    section.className = `bc-chapter ${body.getAttribute?.("class") || ""}`.trim();
    if (body.getAttribute?.("style")) section.setAttribute("style", body.getAttribute("style"));
    for (const child of [...body.childNodes]) section.append(out.importNode(child, true));
    sections.push({ key, html: section.outerHTML });
  }

  // Table of contents: the EPUB 3 navigation page, or the older NCX file.
  const toTarget = (path, href) => {
    const [file, frag] = (href || "").split("#");
    const key = keyOf.get(file ? resolve(dirOf(path), file) : path);
    return key ? (frag ? `${key}__${frag}` : key) : null;
  };
  let toc = [];
  const nav = [...manifest.values()].find((it) => /\bnav\b/.test(it.props));
  if (nav && textOf(nav.path)) {
    const doc = new DOMParser().parseFromString(textOf(nav.path), "text/html");
    const navEl = [...doc.querySelectorAll("nav")].find((n) => /toc/.test(n.getAttribute("epub:type") || n.getAttribute("role") || "")) || doc.querySelector("nav");
    const walk = (ol) =>
      [...(ol?.children || [])]
        .filter((li) => li.tagName === "LI")
        .map((li) => {
          const a = li.querySelector(":scope > a, :scope > span");
          return { title: (a?.textContent || "").replace(/\s+/g, " ").trim(), dest: a?.getAttribute("href") ? toTarget(nav.path, a.getAttribute("href")) : null, items: walk(li.querySelector(":scope > ol")) };
        })
        .filter((it) => it.title && (it.dest || it.items.length));
    toc = walk(navEl?.querySelector("ol"));
  }
  if (!toc.length) {
    const ncxItem = manifest.get(spineEl?.getAttribute("toc")) || [...manifest.values()].find((it) => /ncx/.test(it.type));
    if (ncxItem && textOf(ncxItem.path)) {
      const ncx = parseXml(textOf(ncxItem.path));
      const walk = (parent) =>
        [...parent.children]
          .filter((el) => el.localName === "navPoint")
          .map((np) => ({
            title: ([...np.children].find((c) => c.localName === "navLabel")?.textContent || "").replace(/\s+/g, " ").trim(),
            dest: toTarget(ncxItem.path, [...np.children].find((c) => c.localName === "content")?.getAttribute("src")),
            items: walk(np),
          }))
          .filter((it) => it.title && (it.dest || it.items.length));
      const map = ncx.getElementsByTagNameNS("*", "navMap")[0];
      if (map) toc = walk(map);
    }
  }

  // The cover picture, for the library.
  const coverItem =
    [...manifest.values()].find((it) => /\bcover-image\b/.test(it.props)) ||
    manifest.get([...opf.getElementsByTagNameNS("*", "meta")].find((m) => m.getAttribute("name") === "cover")?.getAttribute("content")) ||
    null;
  const cover = coverItem && /^image\//.test(coverItem.type) && bytesOf(coverItem.path) ? dataUrl(coverItem.path) : null;

  return { title, author, toc, css: css.join("\n"), sections, cover };
}

// The whole book as one web page, ready to print to a PDF.
export async function epubToHtml(buffer) {
  const { title, author, toc, css, sections } = await parseEpub(buffer);
  // A real "Contents" page at the end, with a link to every chapter: printing turns each link
  // target into a named place in the PDF, which the reader's Contents panel then uses.
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const list = (items) => (items.length ? `<ul>${items.map((it) => `<li>${it.dest ? `<a href="#${esc(it.dest)}">${esc(it.title)}</a>` : esc(it.title)}${list(it.items)}</li>`).join("")}</ul>` : "");
  const contents = toc.length ? `<section class="bc-chapter bc-contents"><h2>Contents</h2>${list(toc)}</section>` : "";

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title || "Book")}</title>
<style>${css}</style>
<style>
@page { size: 5.5in 8.5in; margin: 0.75in 0.65in 0.8in; }
html, body { margin: 0; padding: 0; background: #fff; }
body { font-family: Georgia, "Times New Roman", serif; font-size: 12pt; line-height: 1.5; color: #000; }
.bc-chapter { break-before: page; display: block; }
.bc-chapter:first-child { break-before: auto; }
h1, h2, h3, h4 { break-after: avoid; }
img, svg, video { max-width: 100%; height: auto; }
img { max-height: 6.8in; object-fit: contain; break-inside: avoid; }
pre { white-space: pre-wrap; }
.bc-contents ul { list-style: none; padding-left: 1.2em; }
.bc-contents > ul { padding-left: 0; }
.bc-contents a { color: inherit; text-decoration: none; }
</style></head><body>${sections.map((s) => s.html).join("\n")}${contents}</body></html>`;
  return { html, title, author, toc };
}
