// Desktop-shell glue. Loaded as a classic script before the app so the window can
// always close, even if the app failed to start.
(function () {
  if (!window.NL_PORT || !window.Neutralino) return; // running in a normal browser
  Neutralino.init();
  Neutralino.events.on("windowClose", async () => {
    try {
      // The app saves the reading position here; never wait more than 1.5 s.
      if (window.__beforeExit) {
        await Promise.race([window.__beforeExit(), new Promise((r) => setTimeout(r, 1500))]);
      }
    } finally {
      Neutralino.app.exit();
    }
  });
})();
