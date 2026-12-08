import { displayName, dayKey, winPath } from "./util.js";
import { db, saveSettings, settings } from "./db.js";
import { makeZip, readZip } from "./zip.js";
import { $, h, isDesktop, state, toast } from "./core.js";
import { closeCurrent, readStoredPdf, saveNow } from "./app.js";

// ---------------------------------------------------------------------------
// Backup & restore: one .zip with the PDFs and everything else (data.json)
// ---------------------------------------------------------------------------
const STORES = ["books", "highlights", "bookmarks", "vocab", "stats", "ocr", "ink", "stickies", "summaries", "known"];

export function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function saveBinaryFile(name, blob) {
  if (isDesktop()) {
    try {
      let path = await native.call("os.showSaveDialog", {
        title: "Save backup",
        defaultPath: name,
        filters: [{ name: "Zip archive", extensions: ["zip"] }],
      });
      if (!path) return false;
      if (!/\.zip$/i.test(path)) path += ".zip";
      await native.call("filesystem.writeBinaryFile", { path, data: toBase64(new Uint8Array(await blob.arrayBuffer())) });
      return true;
    } catch (e) {
      console.warn("Native save failed, falling back to download", e);
    }
  }
  const a = h("a", { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}

// Settings that only describe this computer's automatic backups stay out of the file.
const LOCAL_ONLY = ["aiKey", "lastAutoBackup", "lastAutoBackupSaved", "lastAutoBackupSig", "lastAutoBackupPath", "lastAutoBackupError", "lastManualBackup", "backupRemindedAt", "firstSeen", "updateCheckedAt", "updateNotified"];

// Everything except the PDF bytes, plus a fingerprint to tell whether anything changed.
async function collectLibrary() {
  if (state.book) await saveNow();
  const rows = await Promise.all(STORES.map((s) => db.all(s)));
  const keep = { ...settings };
  for (const k of LOCAL_ONLY) delete keep[k];
  const data = { app: "book-companion", format: 1, createdAt: "", settings: keep, stores: Object.fromEntries(STORES.map((s, i) => [s, rows[i]])), files: {} };
  const json = JSON.stringify(data);
  let hash = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < json.length; i++) hash = Math.imul(hash ^ json.charCodeAt(i), 0x01000193);
  return { data, books: rows[0], sig: `${json.length}-${(hash >>> 0).toString(36)}` };
}

// The backup .zip: data.json + books/*.pdf
async function buildBackup(lib) {
  const { data, books } = lib;
  const entries = [];
  const missing = [];
  for (const [i, book] of books.entries()) {
    let bytes = await readStoredPdf(book.id);
    if (!bytes && book.path && isDesktop()) {
      try {
        const bin = atob(await native.call("filesystem.readBinaryFile", { path: book.path }));
        bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
      } catch {}
    }
    if (!bytes) {
      missing.push(displayName(book));
      continue;
    }
    const base = (book.id.split("|")[0] || "book.pdf").replace(/[\\/:*?"<>|]+/g, "_");
    data.files[book.id] = `books/${i + 1}-${base}`;
    entries.push({ name: data.files[book.id], data: new Uint8Array(bytes) });
  }
  data.createdAt = new Date().toISOString();
  entries.unshift({ name: "data.json", data: new TextEncoder().encode(JSON.stringify(data)) });
  return { blob: makeZip(entries), count: Object.keys(data.files).length, missing };
}

export async function backupLibrary() {
  toast("Preparing backup…", 20000);
  try {
    const { blob, count, missing } = await buildBackup(await collectLibrary());
    const saved = await saveBinaryFile(`Book Companion backup ${dayKey()}.zip`, blob);
    if (saved) saveSettings({ lastManualBackup: Date.now() });
    const note = missing.length ? ` (no PDF copy for: ${missing.join(", ")}; open it again to include it)` : "";
    toast(saved ? `Backup saved: ${count} book${count === 1 ? "" : "s"} and all your notes${note}.` : "Backup cancelled.", missing.length ? 8000 : 3000);
  } catch (e) {
    console.error(e);
    toast("Backup failed: " + (e.message || e));
  }
}

// ---------------------------------------------------------------------------
// Automatic backups (desktop app): once a day, only when something changed
// ---------------------------------------------------------------------------
const AUTO_NAME = /^Book Companion auto-backup \d{4}-\d{2}-\d{2}\.zip$/;
const DAY_MS = 24 * 3600e3;
let autoBackupRunning = false;

async function autoBackupFolder() {
  if (settings.autoBackupDir) return settings.autoBackupDir;
  const docs = String(await native.call("os.getPath", { name: "documents" })).replace(/[\\/]+$/, "");
  return winPath(`${docs}/Book Companion backups`);
}

export async function autoBackup({ force = false } = {}) {
  if (!isDesktop() || autoBackupRunning) return false;
  if (!force && (!settings.autoBackup || Date.now() - (settings.lastAutoBackup || 0) < DAY_MS)) return false;
  autoBackupRunning = true;
  try {
    const lib = await collectLibrary();
    if (!lib.books.length) return false; // nothing to keep yet
    if (!force && lib.sig === settings.lastAutoBackupSig) {
      saveSettings({ lastAutoBackup: Date.now() }); // unchanged since the last one
      return false;
    }
    const dir = await autoBackupFolder();
    await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
    const { blob } = await buildBackup(lib);
    const path = winPath(`${dir}/Book Companion auto-backup ${dayKey()}.zip`);
    await native.call("filesystem.writeBinaryFile", { path, data: toBase64(new Uint8Array(await blob.arrayBuffer())) });
    saveSettings({ lastAutoBackup: Date.now(), lastAutoBackupSaved: Date.now(), lastAutoBackupSig: lib.sig, lastAutoBackupPath: path, lastAutoBackupError: "" });
    await pruneAutoBackups(dir);
    return true;
  } catch (e) {
    console.warn("Automatic backup failed", e);
    saveSettings({ lastAutoBackupError: String(e?.message || e) });
    return false;
  } finally {
    autoBackupRunning = false;
    if ($("#settings-dialog").open) showAutoBackupStatus();
  }
}

// Keeps the newest few automatic backups (your own backups in that folder are never touched).
async function pruneAutoBackups(dir) {
  const keep = Math.max(1, +settings.autoBackupKeep || 5);
  const list = await native.call("filesystem.readDirectory", { path: dir });
  const old = list
    .filter((e) => e.type === "FILE" && AUTO_NAME.test(e.entry))
    .map((e) => e.entry)
    .sort()
    .reverse()
    .slice(keep);
  for (const name of old) await native.call("filesystem.remove", { path: winPath(`${dir}/${name}`) }).catch(() => {});
}

export async function showAutoBackupStatus() {
  if (!isDesktop()) return;
  $("#auto-backup-dir").textContent = await autoBackupFolder().catch(() => "");
  const saved = settings.lastAutoBackupSaved;
  let text = saved
    ? `Last backup: ${new Date(saved).toLocaleString()}. A new one is made each day you change something.`
    : "The first automatic backup is made shortly after the app starts.";
  if (settings.lastAutoBackupError) text = `The last automatic backup failed: ${settings.lastAutoBackupError}`;
  $("#auto-backup-status").textContent = text;
}

// If the library is empty although you never removed your books (for example Windows
// cleared the app's storage), offer to bring everything back from the newest automatic backup.
export async function offerRecovery() {
  if (!isDesktop() || settings.libraryEmptied || (await db.all("books")).length) return;
  try {
    const dir = await autoBackupFolder();
    const list = await native.call("filesystem.readDirectory", { path: dir });
    const newest = list
      .filter((e) => e.type === "FILE" && AUTO_NAME.test(e.entry))
      .map((e) => e.entry)
      .sort()
      .pop();
    if (!newest || settings.recoveryDeclined === newest) return;
    const bin = atob(await native.call("filesystem.readBinaryFile", { path: winPath(`${dir}/${newest}`) }));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const restored = await restoreLibrary(new File([bytes], newest), "Your library is empty, but an automatic backup of it was found.\n\n");
    if (!restored) saveSettings({ recoveryDeclined: newest }); // asked once per backup
  } catch (e) {
    console.warn("No backup to recover from", e);
  }
}

// The library lives in the app's storage. While another Book Companion window is still
// closing it can hold that storage for a moment: wait for it instead of showing an empty library.
export async function waitForLibrary() {
  const tries = +sessionStorage.getItem("bc.libraryReloads") || 0;
  for (let i = 0; i < 10; i++) {
    try {
      await db.all("books");
      sessionStorage.removeItem("bc.libraryReloads");
      if (i) toast("Library ready.");
      return true;
    } catch (e) {
      console.warn("Library not available yet", e);
      toast("Waiting for the library. Another Book Companion window may still be closing.", 60000);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (tries < 2) {
    sessionStorage.setItem("bc.libraryReloads", String(tries + 1));
    location.reload();
    await new Promise(() => {}); // the page is reloading
  }
  toast("The library could not be opened. Close every Book Companion window and start the app again. Your books are not affected.", 600000);
  return false;
}

export async function chooseBackupFolder() {
  try {
    const dir = await native.call("os.showFolderDialog", { title: "Folder for automatic backups", defaultPath: await autoBackupFolder() });
    if (!dir) return;
    saveSettings({ autoBackupDir: winPath(dir), lastAutoBackupSig: "" }); // next backup goes there
    showAutoBackupStatus();
  } catch (e) {
    toast("Could not change the folder: " + (e.message || e));
  }
}
export async function openBackupFolder() {
  const dir = await autoBackupFolder();
  await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
  native.call("os.execCommand", { command: `explorer.exe "${winPath(dir)}"`, background: true }).catch(() => {});
}
export async function backupNow() {
  $("#auto-backup-status").textContent = "Backing up…";
  const ok = await autoBackup({ force: true });
  toast(ok ? "Backup saved in the backups folder." : settings.lastAutoBackupError ? "Backup failed." : "Nothing to back up yet.");
}

async function restoreLibrary(file, intro = "") {
  let data, entries;
  try {
    entries = readZip(await file.arrayBuffer());
    data = JSON.parse(new TextDecoder().decode(entries.get("data.json") || new Uint8Array()));
    if (data.app !== "book-companion") throw new Error();
  } catch (e) {
    return toast(e.message || "This file isn't a Book Companion backup.", 5000);
  }
  const count = (name) => data.stores?.[name]?.length || 0;
  const n = (name, word) => `${count(name)} ${word}${count(name) === 1 ? "" : "s"}`;
  const when = new Date(data.createdAt).toLocaleString();
  const ok = confirm(
    `${intro}Restore the backup from ${when}?\n\n` +
      `${n("books", "book")}, ${n("highlights", "highlight")}, ${n("bookmarks", "bookmark")}, ${n("vocab", "saved word")}.\n\n` +
      `Books already in your library are updated with the backup's copy. Nothing else is removed.`,
  );
  if (!ok) return false;
  toast("Restoring…", 20000);
  try {
    await closeCurrent();
    for (const [id, name] of Object.entries(data.files || {})) {
      const bytes = entries.get(name);
      if (bytes) await db.put("files", { id, blob: new Blob([bytes], { type: "application/pdf" }) });
    }
    for (const store of STORES) {
      for (const row of data.stores?.[store] || []) {
        if (store === "stats") {
          // Keep whichever copy of a day has more reading time.
          const cur = await db.get("stats", row.day);
          if (cur && (cur.seconds || 0) > (row.seconds || 0)) continue;
        }
        await db.put(store, row);
      }
    }
    if (data.settings) saveSettings({ ...data.settings, version: settings.version });
    toast("Backup restored.");
    setTimeout(() => location.reload(), 600);
    return true;
  } catch (e) {
    console.error(e);
    toast("Restore failed: " + (e.message || e), 6000);
  }
}
$("#backup-input").onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (f) restoreLibrary(f);
};
