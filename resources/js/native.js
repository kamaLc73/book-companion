// Minimal bridge to the Neutralino desktop runtime.
// Neutralino's own client replaces the whole page with an error message when its
// connection fails (for example when a second copy of the app is open). This one
// never touches the page: desktop-only extras just become unavailable.
(function () {
  let setReady;
  const native = {
    available: false,
    // Resolves true once the desktop runtime answers, false if it never does.
    ready: new Promise((r) => (setReady = r)),
    call() {
      return Promise.reject(new Error("Desktop features are not available."));
    },
    // Where a double-clicked PDF is handed over to the open window.
    requestFile() {
      return (this._requestFile ||= (async () => {
        const base = String(await native.call("os.getPath", { name: "data" })).replace(/[\\/]+$/, "");
        const dir = `${base}/BookCompanion`;
        await native.call("filesystem.createDirectory", { path: dir }).catch(() => {});
        return `${dir}/open-request.json`;
      })());
    },
  };
  window.native = native;
  if (!window.NL_PORT) return setReady(false); // running in a normal browser

  if (window.NL_TOKEN) sessionStorage.setItem("NL_TOKEN", window.NL_TOKEN);
  const token = window.NL_TOKEN || sessionStorage.getItem("NL_TOKEN") || "";
  const pending = new Map();
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${window.NL_PORT}?connectToken=${token.split(".")[1] || ""}`);
  } catch {
    return setReady(false);
  }

  native.call = (method, data) =>
    new Promise((resolve, reject) => {
      if (!native.available) return reject(new Error("Desktop features are not available."));
      const id = crypto.randomUUID();
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, data, accessToken: token }));
    });

  ws.addEventListener("open", () => {
    native.available = true;
    setReady(true);
    window.dispatchEvent(new CustomEvent("native-ready"));
  });
  ws.addEventListener("message", (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.data?.error) p.reject(msg.data.error);
      else p.resolve(msg.data && "returnValue" in msg.data ? msg.data.returnValue : msg.data);
    } else if (msg.event) {
      // Runtime events, such as folder-watch notifications.
      window.dispatchEvent(new CustomEvent(msg.event, { detail: msg.data }));
    }
  });
  const down = () => {
    const wasUp = native.available;
    native.available = false;
    if (!wasUp) native.failed = true;
    setReady(false);
    for (const p of pending.values()) p.reject(new Error("Desktop runtime disconnected."));
    pending.clear();
    window.dispatchEvent(new CustomEvent("native-unavailable", { detail: { wasUp } }));
  };
  ws.addEventListener("error", down);
  ws.addEventListener("close", down);
})();
