// Things that look after you rather than the book: the welcome screen on first launch,
// a reminder when the library hasn't been backed up for a while, a check for new versions,
// and a note when the internet goes away.
import { db, saveSettings, settings } from "./db.js";
import { $, h, isDesktop, openExternal, toast } from "./core.js";
import { define, languageName, OFFLINE, translate } from "./services.js";
import { autoBackup, backupLibrary } from "./backup.js";
import { isNewer } from "./util.js";
import { openSettings } from "./app.js";

const DAY = 24 * 3600e3;

// ---------------------------------------------------------------------------
// Welcome: shown once, the first time the app opens with an empty library
// ---------------------------------------------------------------------------
const dlg = $("#welcome-dialog");
const sample = $("#wl-sample");
const result = $("#wl-result");
let picked = "";

export async function showWelcomeIfNew() {
  if (settings.welcomed) return;
  // People who already have books know the app: no welcome for them.
  if ((await db.all("books")).length) return saveSettings({ welcomed: true });
  openWelcome();
}

export function openWelcome() {
  picked = "";
  result.textContent = "";
  result.className = "wl-result muted";
  result.append("Double-click a word above, for example “slate”.");
  dlg.showModal();
}

dlg.addEventListener("close", () => saveSettings({ welcomed: true }));
$("#wl-open").onclick = () => {
  dlg.close();
  $("#file-input").click();
};

// Double-click a word: the same two steps as in a book (select, then Look up).
sample.addEventListener("dblclick", () => {
  const word = getSelection().toString().trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (!word || /\s/.test(word)) return;
  picked = word;
  result.className = "wl-result";
  result.textContent = "";
  result.append(
    h("button", { class: "primary small", onclick: () => lookUp(word) }, `Look up “${word}”`),
    h("span", { class: "muted small-text" }, " or press T. In a book the button appears next to the word."),
  );
});
dlg.addEventListener("keydown", (e) => {
  if (picked && e.key.toLowerCase() === "t" && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    lookUp(picked);
  }
});

async function lookUp(word) {
  result.className = "wl-result muted";
  result.textContent = "Looking up…";
  const target = settings.targetLanguage === "en" ? "fr" : settings.targetLanguage;
  const [tr, d] = await Promise.allSettled([translate(word, { source: "en", target }), define(word, "en")]);
  const def = d.value?.meanings?.[0]?.definitions?.[0]?.text;
  // MyMemory can list many forms ("étroit/ étroite/ étroits…"): the first two are enough here.
  if (tr.value) tr.value = [...new Set(tr.value.split(/\s*\/\s*/).filter(Boolean))].slice(0, 2).join(", ");
  if (tr.value?.trim().toLowerCase() === word.toLowerCase()) tr.value = ""; // the same word again says nothing
  if (tr.status === "rejected" && !def) {
    result.className = "wl-result error small-text";
    result.textContent = tr.reason?.message || String(tr.reason);
    return;
  }
  result.className = "wl-result";
  result.textContent = "";
  result.append(
    h("div", { class: "wl-word" }, h("b", {}, d.value?.word || word), tr.value ? h("span", { lang: target, dir: target === "ar" ? "rtl" : "auto" }, ` · ${tr.value}`) : null,
      tr.value ? h("span", { class: "muted small-text" }, `  ${languageName(target)}`) : null),
    def ? h("div", { class: "small-text" }, def) : null,
    h("div", { class: "muted small-text" }, "Words you look up are saved in the Words tab, to review later."),
  );
}

// ---------------------------------------------------------------------------
// Backup reminder: after 2 weeks without any backup (yours or the automatic one)
// ---------------------------------------------------------------------------
const REMIND_AFTER = 14 * DAY;

export async function remindBackup() {
  if (!settings.firstSeen) saveSettings({ firstSeen: Date.now() }); // a new library isn't due yet
  if (!(await db.all("books")).length) return;
  const last = Math.max(settings.lastManualBackup || 0, settings.lastAutoBackupSaved || 0, settings.firstSeen || 0, settings.backupRemindedAt || 0);
  if (Date.now() - last < REMIND_AFTER) return;
  saveSettings({ backupRemindedAt: Date.now() });
  if (isDesktop() && settings.autoBackup && settings.lastAutoBackupError) {
    return toast(`Automatic backups are failing (${settings.lastAutoBackupError}). Your library hasn't been backed up for over 2 weeks.`, 15000, {
      label: "Fix",
      run: () => openSettings("backup"),
    });
  }
  toast("Your library hasn't been backed up for over 2 weeks.", 15000, {
    label: "Back up now",
    run: async () => {
      if (!isDesktop()) return backupLibrary();
      toast("Backing up…", 20000);
      const ok = await autoBackup({ force: true });
      toast(ok ? "Backup saved in the backups folder." : `Backup failed${settings.lastAutoBackupError ? ": " + settings.lastAutoBackupError : "."}`, 5000, ok ? null : { label: "Settings", run: () => openSettings("backup") });
    },
  });
}

// ---------------------------------------------------------------------------
// New versions: the newest release on GitHub, checked once a day
// ---------------------------------------------------------------------------
const REPO = "kamaLc73/book-companion";
export const VERSION = window.NL_APPVERSION || "0.1.0";


async function latestRelease() {
  if (navigator.onLine === false) throw new Error("You're offline.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: "application/vnd.github+json" }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
    const r = await res.json();
    return { version: String(r.tag_name || "").replace(/^v/i, ""), url: r.html_url || `https://github.com/${REPO}/releases/latest` };
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "GitHub took too long to answer." : e instanceof TypeError ? "Could not reach GitHub." : e.message);
  } finally {
    clearTimeout(timer);
  }
}

// Automatic: the desktop app only, once a day, each new version announced once.
export async function checkForUpdate() {
  if (!isDesktop() || settings.checkUpdates === false || Date.now() - (settings.updateCheckedAt || 0) < DAY) return;
  try {
    const r = await latestRelease();
    saveSettings({ updateCheckedAt: Date.now() });
    if (isNewer(r.version, VERSION) && settings.updateNotified !== r.version) {
      saveSettings({ updateNotified: r.version });
      toast(`Book Companion ${r.version} is out (you have ${VERSION}).`, 15000, { label: "Download", run: () => openExternal(r.url) });
    }
  } catch (e) {
    console.warn("Update check failed", e);
  }
}

// "Check now" in Settings › About.
export async function checkForUpdateNow() {
  const out = $("#update-status");
  out.className = "small-text";
  out.textContent = "Checking…";
  try {
    const r = await latestRelease();
    saveSettings({ updateCheckedAt: Date.now() });
    out.textContent = "";
    if (isNewer(r.version, VERSION)) {
      out.append(`Version ${r.version} is out. `, h("button", { type: "button", class: "link", onclick: () => openExternal(r.url) }, "Download it"));
    } else {
      out.textContent = "You have the newest version.";
    }
  } catch (e) {
    out.className = "small-text error";
    out.textContent = e.message;
  }
}

export function showAbout() {
  $("#app-version").textContent = VERSION;
  $("#update-status").textContent = "";
}

// ---------------------------------------------------------------------------
// Internet: say so once when it goes away, and when it's back
// ---------------------------------------------------------------------------
let wasOffline = false;
addEventListener("offline", () => {
  wasOffline = true;
  toast(`${OFFLINE} Reading, highlights and notes keep working.`, 6000);
});
addEventListener("online", () => {
  if (wasOffline) toast("Back online.");
  wasOffline = false;
});
