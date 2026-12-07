// Hidden launcher used by "Open with", PDF double-clicks and the Desktop shortcut.
// Windows starts a new copy of the app every time. Two full copies would fight over
// the same port (and the same library), so this copy runs hidden on a spare port:
// it leaves the file name for the main window, starts the main window if it isn't
// open yet, then quits.
(function () {
  const args = window.NL_ARGS || [];
  if (!args.includes("--bc-launch")) return;
  window.__bcLauncher = true;

  const MAIN_PORT = 51837;
  const files = args.slice(1).filter((a) => !a.startsWith("--"));

  const quit = () => window.native.call("app.exit", { code: 0 }).catch(() => {});

  async function mainIsOpen() {
    try {
      await fetch(`http://127.0.0.1:${MAIN_PORT}/js/launcher.js`, { mode: "no-cors", cache: "no-store" });
      return true;
    } catch {
      return false;
    }
  }

  // The main window deletes the request once it has read it. Waiting for that means this
  // helper never quits while the main window is still starting (they share one browser
  // engine, and quitting mid-startup could leave the main window blank).
  async function waitUntilPickedUp(path, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try {
        await window.native.call("filesystem.getStats", { path });
      } catch {
        return true; // gone: picked up
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  async function run() {
    try {
      const path = await window.native.requestFile();
      await window.native.call("filesystem.writeFile", { path, data: JSON.stringify({ files, at: Date.now() }) });
      if (await mainIsOpen()) {
        await waitUntilPickedUp(path, 8000);
      } else {
        const exe = args[0];
        // "start" launches it like a normal double-click, so it opens maximized and in front.
        await window.native.call("os.execCommand", {
          command: `cmd /c start "" "${exe}"`,
          background: true,
          cwd: exe.replace(/[\\/][^\\/]+$/, ""),
        });
        await waitUntilPickedUp(path, 20000);
      }
    } catch (e) {
      console.error("Launcher failed", e);
    }
    quit();
  }

  window.native.ready.then((ok) => (ok ? run() : null));
})();
