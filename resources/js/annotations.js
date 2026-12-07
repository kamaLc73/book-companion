import { displayName } from "./util.js";
import { db, saveSettings, settings, uid } from "./db.js";
import { $, $$, app, container, eventBus, h, icon, isDesktop, pdfjsLib, placeName, saveTextFile, state, toast, viewer } from "./core.js";
import { currentChapter, hideSelectionBar, readStoredPdf, scrollToPagePoint, setMenuToggle } from "./app.js";
import { toBase64 } from "./backup.js";

// ---------------------------------------------------------------------------
// Highlights & notes
// ---------------------------------------------------------------------------
const HL_COLORS = { yellow: "#ffd60a", green: "#34c759", blue: "#0a84ff", pink: "#ff378c" };

export function createHighlight(color) {
  const sel = state.selection;
  if (!sel || !state.book) return;
  hideSelectionBar();
  if (state.reflow) {
    // Flowing text: the marked characters of the section, so the mark follows the text as it reflows.
    const at = state.reflow.offsetsOf(sel.range);
    if (!at) return toast("Could not highlight this selection.");
    const top = state.reflow.rangeOf(at.n, at.start, at.start + 1);
    const sec = top?.startContainer.parentElement?.closest(".bc-chapter");
    const y = sec ? Math.max(0, (top.getBoundingClientRect().top - sec.getBoundingClientRect().top) / Math.max(1, sec.offsetHeight)) : 0;
    const hl = { id: uid(), bookId: state.book.id, flow: true, page: at.n, start: at.start, end: at.end, rects: [{ p: at.n, y }], text: sel.text, note: "", color, createdAt: Date.now() };
    state.highlights.push(hl);
    db.put("highlights", hl);
    getSelection().removeAllRanges();
    state.reflow.paintHighlights(state.highlights);
    return renderNotes();
  }
  const rects = [];
  const raw = [...sel.range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
  for (const r of raw) {
    // skip rectangles fully covered by another one (nested elements)
    if (raw.some((o) => o !== r && o.left <= r.left && o.right >= r.right && o.top <= r.top && o.bottom >= r.bottom && (o.width > r.width || o.height > r.height))) continue;
    const pageEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(".page");
    if (!pageEl) continue;
    const pb = pageEl.getBoundingClientRect();
    rects.push({
      p: +pageEl.dataset.pageNumber,
      x: (r.left - pb.left) / pb.width,
      y: (r.top - pb.top) / pb.height,
      w: r.width / pb.width,
      h: r.height / pb.height,
    });
  }
  if (!rects.length) return toast("Could not highlight this selection.");
  const hl = { id: uid(), bookId: state.book.id, page: Math.min(...rects.map((r) => r.p)), rects, text: sel.text, note: "", color, createdAt: Date.now() };
  state.highlights.push(hl);
  db.put("highlights", hl);
  getSelection().removeAllRanges();
  new Set(rects.map((r) => r.p)).forEach(drawHighlights);
  renderNotes();
}

function drawHighlights(pageNumber) {
  if (state.reflow) return state.reflow.paintHighlights(state.highlights);
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return;
  let layer = pv.div.querySelector(".hl-layer");
  if (!layer) {
    layer = h("div", { class: "hl-layer" });
    pv.div.append(layer);
  }
  layer.textContent = "";
  for (const hl of state.highlights) {
    for (const r of hl.rects) {
      if (r.p !== pageNumber) continue;
      layer.append(h("div", { class: `hl-${hl.color}`, style: `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%` }));
    }
  }
}
eventBus.on("textlayerrendered", ({ pageNumber }) => drawHighlights(pageNumber));
eventBus.on("pagerendered", ({ pageNumber }) => drawHighlights(pageNumber));

// ---------------------------------------------------------------------------
// Pen and notes on pages
// ---------------------------------------------------------------------------
// Positions are in page units: the page at 100% zoom, measured from its top left corner.
const SVG_NS = "http://www.w3.org/2000/svg";
const PEN_COLORS = { red: "#d93025", blue: "#1a73e8", green: "#188038", dark: "#202124" };
const NOTE_COLOR = "#e3a008";
export const pen = { on: false, eraser: false, stroke: null, path: null, pv: null, erasing: null, undo: [] };
export const sticky = { placing: false, editing: null };

function pageUnits(pv) {
  const vp = pv.viewport;
  return { W: vp.width / vp.scale, H: vp.height / vp.scale };
}
function pointOnPage(pv, e) {
  const r = pv.div.getBoundingClientRect();
  const { W, H } = pageUnits(pv);
  const x = ((e.clientX - r.left - pv.div.clientLeft) / pv.div.clientWidth) * W;
  const y = ((e.clientY - r.top - pv.div.clientTop) / pv.div.clientHeight) * H;
  return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
}
const pageViewAt = (el) => {
  const div = el?.closest?.(".page");
  return div ? viewer.getPageView(+div.dataset.pageNumber - 1) : null;
};

// A smooth line through the points [x0, y0, x1, y1, ...].
function strokePath(p) {
  if (p.length < 4) return `M${p[0]} ${p[1]}l0.01 0`;
  let d = `M${p[0]} ${p[1]}`;
  for (let i = 2; i < p.length - 2; i += 2) d += `Q${p[i]} ${p[i + 1]} ${(p[i] + p[i + 2]) / 2} ${(p[i + 1] + p[i + 3]) / 2}`;
  return `${d}L${p.at(-2)} ${p.at(-1)}`;
}
function inkPath(s) {
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", strokePath(s.points));
  path.setAttribute("class", `ink-${s.color}`);
  path.setAttribute("stroke-width", s.width);
  return path;
}
function inkLayer(pv, create) {
  let svg = pv.div.querySelector(".ink-layer");
  if (!svg && create) {
    svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "ink-layer");
    svg.setAttribute("preserveAspectRatio", "none");
    pv.div.append(svg);
  }
  if (svg) {
    const { W, H } = pageUnits(pv);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  }
  return svg;
}
function drawInk(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return;
  const strokes = state.ink.filter((s) => s.page === pageNumber);
  const svg = inkLayer(pv, strokes.length > 0);
  if (!svg) return;
  svg.textContent = "";
  for (const s of strokes) svg.append(inkPath(s));
}

export function drawStickies(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (!pv?.div) return;
  const notes = state.stickies.filter((n) => n.page === pageNumber);
  let layer = pv.div.querySelector(".sticky-layer");
  if (!notes.length && !layer) return;
  if (!layer) pv.div.append((layer = h("div", { class: "sticky-layer" })));
  layer.textContent = "";
  const { W, H } = pageUnits(pv);
  for (const n of notes)
    layer.append(h("button", {
      class: "sticky",
      "data-id": n.id,
      title: n.text || "Empty note",
      "aria-label": `Note: ${n.text || "empty"}`,
      style: `left:${(n.x / W) * 100}%;top:${(n.y / H) * 100}%`,
      onclick: (e) => {
        e.stopPropagation();
        if (!pen.on) editSticky(n, e.currentTarget);
      },
    }, icon("note")));
}
export function drawPageMarks(pageNumber) {
  drawInk(pageNumber);
  drawStickies(pageNumber);
}
eventBus.on("textlayerrendered", ({ pageNumber }) => drawPageMarks(pageNumber));
eventBus.on("pagerendered", ({ pageNumber }) => drawPageMarks(pageNumber));

// ---- Pen ----
export function setPen(on) {
  pen.on = on;
  pen.eraser = false;
  app.classList.toggle("drawing", on);
  app.classList.remove("erasing");
  $("#draw-bar").hidden = !on;
  setMenuToggle("pen", on);
  if (on) {
    setSticky(false);
    hideSelectionBar();
    getSelection().removeAllRanges();
    updatePenBar();
  }
}
function updatePenBar() {
  if (!PEN_COLORS[settings.penColor]) saveSettings({ penColor: "red" });
  if (![1.2, 2.5, 5].includes(settings.penWidth)) saveSettings({ penWidth: 2.5 });
  $$("#pen-colors button").forEach((b) => b.classList.toggle("active", !pen.eraser && b.dataset.color === settings.penColor));
  $$("#pen-widths button").forEach((b) => b.classList.toggle("active", +b.dataset.w === settings.penWidth));
  $("#pen-eraser").classList.toggle("on", pen.eraser);
  app.classList.toggle("erasing", pen.eraser);
}
for (const [name, hex] of Object.entries(PEN_COLORS))
  $("#pen-colors").append(h("button", {
    "data-color": name,
    title: { red: "Red", blue: "Blue", green: "Green", dark: "Black" }[name],
    style: `background:${hex}`,
    onclick: () => {
      saveSettings({ penColor: name });
      pen.eraser = false;
      updatePenBar();
    },
  }));
$("#pen-widths").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-w]");
  if (!b) return;
  saveSettings({ penWidth: +b.dataset.w });
  pen.eraser = false;
  updatePenBar();
});
$("#pen-eraser").onclick = () => {
  pen.eraser = !pen.eraser;
  updatePenBar();
};
$("#pen-undo").onclick = () => undoInk();
$("#pen-done").onclick = () => setPen(false);
$$("#draw-bar button").forEach((b) => b.addEventListener("mousedown", (e) => e.preventDefault()));

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function nearStroke(s, x, y, r) {
  const p = s.points;
  if (p.length < 4) return Math.hypot(x - p[0], y - p[1]) <= r;
  for (let i = 0; i + 3 < p.length; i += 2) if (distToSegment(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= r) return true;
  return false;
}
function eraseAt(pv, e) {
  if (!pv) return;
  const [x, y] = pointOnPage(pv, e);
  const hit = state.ink.filter((s) => s.page === pv.id && nearStroke(s, x, y, Math.max(5, s.width * 1.5)));
  if (!hit.length) return;
  state.ink = state.ink.filter((s) => !hit.includes(s));
  for (const s of hit) {
    pen.undo.push({ removed: s });
    db.delete("ink", s.id);
  }
  drawInk(pv.id);
}
export async function undoInk() {
  const last = pen.undo.pop();
  if (!last) return toast("Nothing to undo.");
  if (last.added) {
    state.ink = state.ink.filter((s) => s !== last.added);
    await db.delete("ink", last.added.id);
    drawInk(last.added.page);
  } else {
    state.ink.push(last.removed);
    await db.put("ink", last.removed);
    drawInk(last.removed.page);
  }
}

// Drawing, erasing and placing notes take the pointer before the page's text selection does.
container.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || (!pen.on && !sticky.placing)) return;
  const pv = pageViewAt(e.target);
  if (!pv || !state.book) return;
  e.preventDefault();
  e.stopPropagation();
  if (sticky.placing) {
    const [x, y] = pointOnPage(pv, e);
    const { W, H } = pageUnits(pv);
    const n = { id: uid(), bookId: state.book.id, page: pv.id, x: Math.min(x, W - 12), y: Math.min(y, H - 12), text: "", createdAt: Date.now() };
    state.stickies.push(n);
    setSticky(false);
    drawStickies(pv.id);
    editSticky(n);
    return;
  }
  container.setPointerCapture(e.pointerId);
  if (pen.eraser) {
    pen.erasing = pv;
    eraseAt(pv, e);
    return;
  }
  pen.pv = pv;
  pen.stroke = { id: uid(), bookId: state.book.id, page: pv.id, color: settings.penColor, width: settings.penWidth, points: pointOnPage(pv, e), createdAt: Date.now() };
  pen.path = inkPath(pen.stroke);
  inkLayer(pv, true).append(pen.path);
}, true);
container.addEventListener("pointermove", (e) => {
  if (pen.stroke) {
    const p = pen.stroke.points;
    const [x, y] = pointOnPage(pen.pv, e);
    if (Math.hypot(x - p.at(-2), y - p.at(-1)) < 0.8) return;
    p.push(x, y);
    pen.path.setAttribute("d", strokePath(p));
  } else if (pen.erasing && e.buttons) {
    eraseAt(pageViewAt(document.elementFromPoint(e.clientX, e.clientY)) || pen.erasing, e);
  }
}, true);
function endStroke() {
  pen.erasing = null;
  const s = pen.stroke;
  if (!s) return;
  pen.stroke = null;
  state.ink.push(s);
  pen.undo.push({ added: s });
  db.put("ink", s);
  state.lastActivity = Date.now();
}
container.addEventListener("pointerup", endStroke, true);
container.addEventListener("pointercancel", endStroke, true);

// ---- Notes on pages ----
export function setSticky(on) {
  sticky.placing = on;
  app.classList.toggle("placing-note", on);
  setMenuToggle("sticky", on);
  if (on) {
    setPen(false);
    toast("Click on the page where the note should go. Esc cancels.", 4000);
  }
}
function editSticky(n, anchor) {
  if (sticky.editing && sticky.editing !== n) finishSticky();
  sticky.editing = n;
  const pop = $("#sticky-pop");
  $("#sticky-text").value = n.text || "";
  pop.hidden = false;
  const el = anchor || $(`.sticky[data-id="${n.id}"]`);
  const r = (el || container).getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, r.right + 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(innerHeight - pop.offsetHeight - 8, r.top))}px`;
  $("#sticky-text").focus();
}
export async function finishSticky(remove = false) {
  const n = sticky.editing;
  if (!n) return;
  sticky.editing = null;
  $("#sticky-pop").hidden = true;
  n.text = $("#sticky-text").value.trim();
  if (remove || !n.text) {
    state.stickies = state.stickies.filter((s) => s !== n);
    await db.delete("stickies", n.id);
  } else {
    n.updatedAt = Date.now();
    await db.put("stickies", n);
  }
  drawStickies(n.page);
  renderNotes();
}
$("#sticky-done").onclick = () => finishSticky();
$("#sticky-delete").onclick = () => finishSticky(true);
$("#sticky-text").addEventListener("keydown", (e) => {
  if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
    e.preventDefault();
    e.stopPropagation();
    finishSticky();
  }
});
document.addEventListener("mousedown", (e) => {
  if (sticky.editing && !e.target.closest("#sticky-pop, .sticky")) finishSticky();
});
function jumpToSticky(n) {
  const pv = viewer.getPageView(n.page - 1);
  if (!pv) return;
  scrollToPagePoint(n.page, n.y / pageUnits(pv).H);
  setTimeout(() => {
    drawStickies(n.page);
    editSticky(n);
  }, 250);
}

export function renderNotes() {
  const el = $("#notes-list");
  el.textContent = "";
  if (!state.highlights.length && !state.stickies.length) {
    el.append(h("div", { class: "empty hint" }, h("div", { class: "hint-icons" }, icon("highlighter")), h("p", {}, "No highlights yet", h("br"), h("span", { class: "muted" }, "Select text to highlight · N for a note"))));
    return;
  }
  const items = [
    ...state.highlights.map((hl) => ({ page: hl.page, y: hl.rects?.[0]?.y || 0, hl })),
    ...state.stickies.map((n) => ({ page: n.page, y: n.y / 1000, note: n })),
  ].sort((a, b) => a.page - b.page || a.y - b.y);
  for (const { hl, note } of items) {
    if (note) {
      el.append(h("div", { class: "list-item", onclick: () => jumpToSticky(note) },
        h("div", { class: "row" }, h("span", { class: "page" }, h("span", { class: "chip", style: `background:${NOTE_COLOR}` }), `Page ${note.page}`), h("span", { class: "kind" }, "Note")),
        h("div", { class: "note" }, note.text)));
      continue;
    }
    el.append(
      h(
        "div",
        { class: "list-item", onclick: () => (hl.flow && state.reflow ? revealFlowHighlight(hl) : scrollToPagePoint(hl.page, hl.rects[0].y)) },
        h(
          "div",
          { class: "row" },
          h("span", { class: "page" }, h("span", { class: "chip", style: `background:${HL_COLORS[hl.color]}` }), placeName(hl.page)),
          h("span", { class: "tools" }, h("button", {
            class: "icon",
            title: "Edit note",
            onclick: (e) => {
              e.stopPropagation();
              editNote(hl);
            },
          }, icon("pen"))),
        ),
        h("div", { class: "snippet" }, hl.text),
        hl.note ? h("div", { class: "note" }, hl.note) : null,
      ),
    );
  }
}

function revealFlowHighlight(hl) {
  const r = state.reflow.rangeOf(hl.page, hl.start, hl.end);
  if (r) state.reflow.goTo(r, { center: true });
}

function editNote(hl) {
  const dlg = $("#note-dialog");
  $("#note-quote").textContent = hl.text;
  $("#note-text").value = hl.note || "";
  let color = hl.color;
  const colors = $("#note-colors");
  colors.textContent = "";
  for (const [name, hex] of Object.entries(HL_COLORS)) {
    const b = h("button", {
      type: "button",
      title: name,
      class: name === color ? "active" : "",
      style: `background:${hex}`,
      onclick: () => {
        color = name;
        $$("button", colors).forEach((x) => x.classList.toggle("active", x === b));
      },
    });
    colors.append(b);
  }
  dlg.returnValue = "";
  dlg.onclose = async () => {
    if (dlg.returnValue === "save") {
      hl.note = $("#note-text").value.trim();
      hl.color = color;
      await db.put("highlights", hl);
    } else if (dlg.returnValue === "delete") {
      await db.delete("highlights", hl.id);
      state.highlights = state.highlights.filter((x) => x !== hl);
    } else return;
    new Set(hl.rects.map((r) => r.p)).forEach(drawHighlights);
    renderNotes();
  };
  dlg.showModal();
}

// ---- Highlights into the PDF itself ----
// Writes a copy of the book with each highlight as a standard PDF highlight annotation (and its note
// as the annotation's comment), so Acrobat, Edge and other readers show them. pdf.js does the writing:
// it appends the new annotations to the original file without changing anything else in it.
$("#btn-save-pdf").onclick = () => saveHighlightsToPdf();

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function popupRect([px0, py0, px1, py1], [, , x1, y1]) {
  const w = Math.min(200, px1 - px0);
  const h = Math.min(90, py1 - py0);
  const left = Math.max(px0, Math.min(x1, px1 - w));
  const top = Math.max(py0 + h, Math.min(y1, py1));
  return [left, top - h, left + w, top];
}

async function highlightsPdf(bytes, highlights, ink = [], stickies = []) {
  highlights = highlights.filter((hl) => !hl.flow);
  const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
  try {
    let n = 0;
    for (const hl of highlights) {
      const byPage = new Map();
      for (const r of hl.rects) byPage.set(r.p, [...(byPage.get(r.p) || []), r]);
      for (const [p, rects] of byPage) {
        if (p < 1 || p > doc.numPages) continue;
        const pdfPage = await doc.getPage(p);
        const vp = pdfPage.getViewport({ scale: 1 });
        const quadPoints = [];
        const outlines = [];
        let box = [Infinity, Infinity, -Infinity, -Infinity];
        for (const r of rects) {
          // The rectangle as drawn on screen (fractions of the page), back to PDF coordinates.
          const [ax, ay] = vp.convertToPdfPoint(r.x * vp.width, r.y * vp.height);
          const [bx, by] = vp.convertToPdfPoint((r.x + r.w) * vp.width, (r.y + r.h) * vp.height);
          const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
          quadPoints.push(x0, y1, x1, y1, x0, y0, x1, y0);
          outlines.push([x0, y0, x1, y0, x1, y1, x0, y1]);
          box = [Math.min(box[0], x0), Math.min(box[1], y0), Math.max(box[2], x1), Math.max(box[3], y1)];
        }
        const note = hl.note && p === Math.min(...byPage.keys()) ? hl.note : "";
        doc.annotationStorage.setValue(`pdfjs_internal_editor_bc${hl.id}_${p}`, {
          annotationType: pdfjsLib.AnnotationEditorType.HIGHLIGHT,
          pageIndex: p - 1,
          color: hexRgb(HL_COLORS[hl.color] || HL_COLORS.yellow),
          opacity: 0.45,
          thickness: 12,
          rect: box,
          quadPoints,
          outlines,
          date: new Date(hl.createdAt || Date.now()),
          // Where readers open the note: beside the highlight, kept inside the page.
          ...(note ? { popup: { contents: note, rect: popupRect(pdfPage.view, box) } } : {}),
        });
        n++;
      }
    }
    // Pen marks: ink annotations, one per stroke. Positions are page units = the page at 100%, top left origin.
    const views = new Map();
    const viewOf = async (p) => {
      if (!views.has(p)) {
        const page = await doc.getPage(p);
        views.set(p, { vp: page.getViewport({ scale: 1 }), view: page.view });
      }
      return views.get(p);
    };
    const inkValue = (pageIndex, color, thickness, lines, extra = {}) => {
      const points = lines.map((pts) => pts);
      const flat = points.flat();
      const xs = flat.filter((_, i) => i % 2 === 0);
      const ys = flat.filter((_, i) => i % 2 === 1);
      return {
        annotationType: pdfjsLib.AnnotationEditorType.INK,
        pageIndex,
        color,
        thickness,
        opacity: 1,
        rect: [Math.min(...xs) - thickness, Math.min(...ys) - thickness, Math.max(...xs) + thickness, Math.max(...ys) + thickness],
        // pdf.js draws each line from groups of six numbers, the last two being the next point.
        paths: { lines: points.map((pts) => pts.flatMap((v, i) => (i % 2 ? [v] : [NaN, NaN, NaN, NaN, v]))), points },
        ...extra,
      };
    };
    let pens = 0;
    for (const s of ink) {
      if (s.page < 1 || s.page > doc.numPages) continue;
      const { vp } = await viewOf(s.page);
      const pts = [];
      for (let i = 0; i + 1 < s.points.length; i += 2) pts.push(...vp.convertToPdfPoint(s.points[i], s.points[i + 1]));
      if (pts.length === 2) pts.push(pts[0] + 0.1, pts[1]);
      doc.annotationStorage.setValue(`pdfjs_internal_editor_bci${s.id}`, inkValue(s.page - 1, hexRgb(PEN_COLORS[s.color] || PEN_COLORS.red), s.width, [pts], { date: new Date(s.createdAt || Date.now()) }));
      pens++;
    }
    // Notes on pages: a small note sign drawn in ink, carrying the note as its comment.
    let notes = 0;
    for (const nt of stickies) {
      if (!nt.text || nt.page < 1 || nt.page > doc.numPages) continue;
      const { vp, view } = await viewOf(nt.page);
      const [x, y] = vp.convertToPdfPoint(nt.x, nt.y);
      const z = 14;
      const box = [x, y - z, x + z, y];
      const lines = [
        [x, y - z, x + z, y - z, x + z, y, x, y, x, y - z],
        [x + 3, y - 5, x + z - 3, y - 5],
        [x + 3, y - 9, x + z - 3, y - 9],
      ];
      doc.annotationStorage.setValue(`pdfjs_internal_editor_bcn${nt.id}`, inkValue(nt.page - 1, hexRgb(NOTE_COLOR), 1.2, lines, {
        date: new Date(nt.updatedAt || nt.createdAt || Date.now()),
        popup: { contents: nt.text, rect: popupRect(view, box) },
      }));
      notes++;
    }
    return { data: await doc.saveDocument(), count: n, pens, notes };
  } finally {
    await doc.loadingTask.destroy();
  }
}

export async function saveHighlightsToPdf() {
  if (!state.book) return;
  if (!state.highlights.length && !state.ink.length && !state.stickies.some((n) => n.text))
    return toast("Nothing to save yet: highlight some text, draw with the pen (P) or add a note (N) first.");
  const original = await readStoredPdf(state.book.id);
  if (!original) return toast("The book's file is missing. Open the PDF again (Ctrl+O), then try again.");
  let out;
  try {
    out = await highlightsPdf(new Uint8Array(original), state.highlights, state.ink, state.stickies);
  } catch (e) {
    console.error(e);
    return toast("Your highlights and notes could not be written into this PDF.");
  }
  const name = `${displayName(state.book).trim()} (highlights).pdf`;
  const blob = new Blob([out.data], { type: "application/pdf" });
  if (isDesktop()) {
    try {
      const dir = state.book.path ? state.book.path.replace(/[\\/][^\\/]*$/, "") : "";
      let path = await native.call("os.showSaveDialog", {
        title: "Save a copy with your highlights and notes",
        defaultPath: dir ? `${dir}\\${name}` : name,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!path) return;
      if (!/\.pdf$/i.test(path)) path += ".pdf";
      // Replacing the file you are reading would make every highlight show twice (once from the app, once from the file).
      if (state.book.path && path.replace(/\//g, "\\").toLowerCase() === state.book.path.replace(/\//g, "\\").toLowerCase()) {
        return toast("Save the copy under another name: this is the file you are reading.", 6000);
      }
      await native.call("filesystem.writeBinaryFile", { path, data: toBase64(out.data) });
      const parts = [[out.count, "highlight"], [out.pens, "pen mark"], [out.notes, "note"]].filter(([k]) => k).map(([k, w]) => `${k} ${w}${k === 1 ? "" : "s"}`);
      return toast(`Saved a copy with ${parts.join(", ").replace(/, ([^,]*)$/, " and $1")}.`);
    } catch (e) {
      console.warn("Native save failed, falling back to download", e);
    }
  }
  const a = h("a", { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// Everything you made in this book, as one Markdown file that note apps read well (Obsidian,
// Notion, Logseq): a property block, then highlights by chapter, notes, AI answers, saved words.
$("#btn-export-notes").onclick = async () => {
  const book = state.book;
  if (!book) return;
  const [vocab, ai] = await Promise.all([db.byBook("vocab", book.id), db.byBook("summaries", book.id)]);
  const highlights = [...state.highlights].sort((a, b) => a.page - b.page || (a.rects?.[0]?.y || 0) - (b.rects?.[0]?.y || 0));
  const notes = state.stickies.filter((x) => x.text);
  if (!highlights.length && !notes.length && !vocab.length && !ai.length) return toast("Nothing to export yet: highlight passages, save words or ask the AI first.");
  const one = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const quote = (s) => String(s).split("\n").map((l) => `> ${l}`);
  const yaml = (s) => JSON.stringify(String(s || ""));
  const where = (page) => placeName(page).replace(/^Page /, "p. ");
  const today = new Date().toISOString().slice(0, 10);
  const L = [
    "---",
    `title: ${yaml(displayName(book))}`,
    ...(book.author ? [`author: ${yaml(book.author)}`] : []),
    `progress: ${Math.round((book.progress || 0) * 100)}%`,
    ...(book.finishedAt ? [`finished: ${new Date(book.finishedAt).toISOString().slice(0, 10)}`] : []),
    `exported: ${today}`,
    "tags: [book, book-companion]",
    "---",
    "",
    `# ${displayName(book)}`,
    ...(book.author ? ["", `*by ${book.author}*`] : []),
    "",
  ];
  if (highlights.length) {
    L.push(`## Highlights (${highlights.length})`, "");
    let chapter = null;
    for (const hl of highlights) {
      const ch = currentChapter(hl.page)?.title || null;
      if (ch && ch !== chapter) L.push(`### ${ch}`, "");
      chapter = ch;
      L.push(...quote(hl.text), `> — ${where(hl.page)}`, "");
      if (hl.note) L.push(`**Note:** ${one(hl.note)}`, "");
    }
  }
  if (notes.length) {
    L.push(`## Notes on the page (${notes.length})`, "");
    for (const x of [...notes].sort((a, b) => a.page - b.page)) L.push(`- **${where(x.page)}:** ${one(x.text)}`);
    L.push("");
  }
  const people = ai.find((r) => r.kind === "people");
  const asked = ai.filter((r) => r.kind === "ask").sort((a, b) => a.createdAt - b.createdAt);
  const sums = ai.filter((r) => r.kind !== "ask" && r.kind !== "people").sort((a, b) => (a.first || a.page || 0) - (b.first || b.page || 0));
  if (people) L.push("## Who's who", "", people.text.trim(), "");
  if (asked.length) {
    L.push("## Questions to the AI", "");
    for (const r of asked) {
      L.push(`### ${one(r.label || r.question)}`, "");
      if (r.quote) L.push(...quote(one(r.quote)), "");
      L.push(r.text.trim(), "", `*${[r.where, r.model].filter(Boolean).join(" · ")}*`, "");
    }
  }
  if (sums.length) {
    L.push("## Summaries", "");
    for (const r of sums) L.push(`### ${one(r.head)}`, "", r.text.trim(), "");
  }
  if (vocab.length) {
    const cell = (s) => one(s).replace(/\|/g, "\\|");
    L.push(`## Saved words (${vocab.length})`, "", "| Word | Meaning | In the book |", "| --- | --- | --- |");
    for (const v of [...vocab].sort((a, b) => a.word.localeCompare(b.word))) L.push(`| **${cell(v.word)}** | ${cell(v.translation || v.definition)} | ${v.sentence ? `*${cell(v.sentence)}*` : ""} |`);
    L.push("");
  }
  saveTextFile(`${displayName(book).trim()}.md`, L.join("\n"));
};

// ---------------------------------------------------------------------------
// Notes stored in the PDF file itself (Highlights tab)
// ---------------------------------------------------------------------------
// Highlights, comments and text boxes that another program saved inside the PDF.
// pdf.js already draws them on the page; this lists them so they can be found.
const MARKUP_TEXT = new Set(["Highlight", "Underline", "StrikeOut", "Squiggly"]);
const PDF_NOTE_KIND = { Highlight: "Highlight", Underline: "Underline", StrikeOut: "Strikeout", Squiggly: "Underline", Text: "Note", FreeText: "Text box" };
const NOT_NOTES = new Set(["Link", "Widget", "Popup", "FileAttachment"]);
const pdfNotes = { pdf: null, items: null };

export function resetPdfNotes() {
  pdfNotes.pdf = null;
  pdfNotes.items = null;
  $("#pdf-notes").textContent = "";
}

// The words a highlight covers: text runs whose middle sits inside one of its quads,
// trimmed to the part of the run the quad spans.
function textInQuads(items, quads) {
  const lines = [];
  for (let i = 0; i + 7 < quads.length; i += 8) {
    const xs = [quads[i], quads[i + 2], quads[i + 4], quads[i + 6]];
    const ys = [quads[i + 1], quads[i + 3], quads[i + 5], quads[i + 7]];
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    let line = "";
    for (const it of items) {
      if (!it.str || !it.width) continue;
      const x = it.transform[4];
      const mid = it.transform[5] + (it.height || Math.abs(it.transform[3])) / 2;
      if (mid < y0 || mid > y1 || x + it.width < x0 || x > x1) continue;
      const from = Math.max(0, (x0 - x) / it.width);
      const to = Math.min(1, (x1 - x) / it.width);
      line += it.str.slice(Math.round(from * it.str.length), Math.round(to * it.str.length)) + (it.hasEOL ? " " : "");
    }
    lines.push(line.trim());
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

async function collectPdfNotes(pdf, progress) {
  const out = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    if (pdf !== state.pdf) return null;
    if (n % 25 === 0) progress(n);
    const page = await pdf.getPage(n);
    const anns = (await page.getAnnotations({ intent: "display" })).filter(
      (a) => !NOT_NOTES.has(a.annotationType === 2 ? "Link" : a.subtype) && (MARKUP_TEXT.has(a.subtype) || a.contentsObj?.str?.trim()),
    );
    if (!anns.length) continue;
    const [, vy0, , vy1] = page.view;
    let items = null;
    for (const a of anns) {
      let text = "";
      if (MARKUP_TEXT.has(a.subtype) && a.quadPoints?.length) {
        items ??= (await page.getTextContent()).items;
        text = textInQuads(items, a.quadPoints);
      }
      const note = (a.contentsObj?.str || "").trim();
      if (!text && !note) continue;
      out.push({
        page: n,
        kind: PDF_NOTE_KIND[a.subtype] || a.subtype,
        text,
        note,
        author: (a.titleObj?.str || "").trim(),
        top: Math.max(0, Math.min(1, (vy1 - a.rect[3]) / (vy1 - vy0))),
        color: a.color ? `rgb(${a.color[0]},${a.color[1]},${a.color[2]})` : null,
      });
    }
  }
  return out;
}

export async function renderPdfNotes() {
  const pdf = state.pdf;
  const el = $("#pdf-notes");
  if (!pdf) return;
  if (pdfNotes.pdf !== pdf) {
    pdfNotes.pdf = pdf;
    pdfNotes.items = null;
    const status = h("div", { class: "muted small-text", style: "padding:10px 6px" }, "Checking the PDF for notes of its own…");
    el.textContent = "";
    el.append(status);
    const items = await collectPdfNotes(pdf, (n) => (status.textContent = `Checking the PDF for notes of its own… page ${n} of ${pdf.numPages}`));
    if (pdfNotes.pdf !== pdf || !items) return;
    pdfNotes.items = items;
  }
  if (!pdfNotes.items) return; // still reading
  el.textContent = "";
  if (!pdfNotes.items.length) return;
  el.append(h("div", { class: "section-title" }, `Saved in the PDF (${pdfNotes.items.length})`));
  for (const it of pdfNotes.items) {
    el.append(
      h("div", { class: "list-item", onclick: () => scrollToPagePoint(it.page, it.top) },
        h("div", { class: "row" },
          h("span", { class: "kind" }, it.color ? h("span", { class: "chip", style: `background:${it.color}` }) : null, it.kind),
          h("span", { class: "page" }, `Page ${it.page}`)),
        it.text ? h("div", { class: "snippet" }, it.text) : null,
        it.note ? h("div", { class: "note" }, it.note) : null,
        it.author ? h("div", { class: "author" }, it.author) : null),
    );
  }
}
