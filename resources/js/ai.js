// AI summaries with any model: Claude, any OpenAI-compatible service, or a model running
// on this computer (Ollama, LM Studio). Plain HTTP, no SDK.

export const AI_PROVIDERS = {
  anthropic: { name: "Claude (Anthropic)", kind: "anthropic", url: "https://api.anthropic.com/v1", key: true, model: "claude-opus-5-5", models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"], keyUrl: "https://console.anthropic.com/settings/keys" },
  openai: { name: "OpenAI", kind: "openai", url: "https://api.openai.com/v1", key: true, model: "", keyUrl: "https://platform.openai.com/api-keys" },
  gemini: { name: "Google Gemini", kind: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai", key: true, model: "", keyUrl: "https://aistudio.google.com/apikey" },
  openrouter: { name: "OpenRouter (many models)", kind: "openai", url: "https://openrouter.ai/api/v1", key: true, model: "", keyUrl: "https://openrouter.ai/keys" },
  groq: { name: "Groq", kind: "openai", url: "https://api.groq.com/openai/v1", key: true, model: "openai/gpt-oss-120b", models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"], piece: 14000, free: "Free plan: about 30 requests a minute and 200,000 words-pieces (tokens) a day.", keyUrl: "https://console.groq.com/keys" },
  mistral: { name: "Mistral", kind: "openai", url: "https://api.mistral.ai/v1", key: true, model: "", keyUrl: "https://console.mistral.ai/api-keys" },
  deepseek: { name: "DeepSeek", kind: "openai", url: "https://api.deepseek.com/v1", key: true, model: "", keyUrl: "https://platform.deepseek.com/api_keys" },
  ollama: { name: "Ollama (on this computer)", kind: "openai", url: "http://localhost:11434/v1", key: false, local: true, model: "" },
  lmstudio: { name: "LM Studio (on this computer)", kind: "openai", url: "http://localhost:1234/v1", key: false, local: true, model: "" },
  custom: { name: "Other (OpenAI-compatible address)", kind: "openai", url: "", key: false, model: "" },
};

// The provider as configured in Settings (address and model can be changed for any of them).
export function aiConfig(settings) {
  const p = AI_PROVIDERS[settings.aiProvider];
  if (!p) return null;
  return {
    id: settings.aiProvider,
    ...p,
    url: (settings.aiUrl || p.url || "").trim().replace(/\/+$/, ""),
    key: (settings.aiKey || "").trim(),
    needsKey: p.key,
    model: (settings.aiModel || p.model || "").trim(),
  };
}

const plainUrl = (url) => {
  if (!/^https?:\/\/[^\s"'`^|<>\\]+$/i.test(url)) throw new Error("The AI address must be a plain http:// or https:// address.");
  return url;
};

function request(cfg, path, body) {
  const headers = {};
  if (cfg.kind === "anthropic") {
    if (cfg.key) headers["x-api-key"] = cfg.key;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true";
  } else if (cfg.key) headers.authorization = `Bearer ${cfg.key}`;
  if (cfg.id === "openrouter") headers["x-title"] = "Book Companion";
  if (body) headers["content-type"] = "application/json";
  return { url: plainUrl(cfg.url + path), method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined };
}

// Sends a request and returns the parsed JSON answer. `fallback` (desktop app) sends it
// another way when the webview may not (services that don't allow apps to call them directly).
async function send(req, { fallback, signal, timeout }) {
  let res;
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  signal?.addEventListener("abort", stop);
  const timer = setTimeout(stop, timeout);
  try {
    res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: ctl.signal });
    const text = await res.text();
    return parseAnswer(res.status, text, res.headers.get("retry-after"));
  } catch (e) {
    if (e.status || signal?.aborted) throw e;
    if (ctl.signal.aborted) throw new Error("No answer in time: try again.");
    if (!fallback) throw new Error(`Couldn't reach ${req.url.replace(/^(https?:\/\/[^/]+).*/, "$1")}. Is it running and is the address right?`);
    const { status, text } = await fallback(req, timeout);
    return parseAnswer(status, text);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

function parseAnswer(status, text, retryAfter) {
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  if (status >= 200 && status < 300 && data) return data;
  const msg = data?.error?.message || data?.error?.error?.message || (typeof data?.error === "string" ? data.error : "") || data?.message || text.slice(0, 200).trim();
  const hint =
    status === 401 || status === 403 ? " Check the API key."
    : status === 404 ? " Check the address and the model name."
    : status === 413 ? " That's too much text at once for this service: choose fewer pages."
    : status === 429 ? " The service's limit was reached: try again later (free plans also have a daily limit)."
    : "";
  // How long the service asks us to wait: a Retry-After header, or "try again in 7.5s" / "in 1m2s".
  let wait = +retryAfter > 0 ? +retryAfter * 1000 : 0;
  const m = String(msg).match(/try again in (?:(\d+)m)?([\d.]+)(ms|s)/i);
  if (!wait && m) wait = (+m[1] || 0) * 60000 + +m[2] * (m[3] === "ms" ? 1 : 1000);
  throw Object.assign(new Error(`The service answered ${status || "with an error"}: ${msg || "no details"}.${hint}`), { status: status || 1, wait, detail: String(msg) });
}

const sleep = (ms, signal) =>
  new Promise((ok, no) => {
    const t = setTimeout(ok, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), no(new Error("Stopped."))), { once: true });
  });

// Free plans limit requests per minute: when the service says "too many" (or is busy),
// wait as long as it asks (at most about a minute) and try again, a few times.
async function sendPatiently(req, opts) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(req, opts);
    } catch (e) {
      const busy = e.status === 429 || e.status === 503 || e.status === 529;
      const daily = /per day|daily|RPD|TPD|quota|credit|billing/i.test(e.detail || "");
      if (!busy || daily || attempt >= 5 || opts.signal?.aborted) throw e;
      const wait = Math.min(65000, Math.max(1000, e.wait || 5000 * attempt) + 500);
      opts.onWait?.(Math.ceil(wait / 1000));
      await sleep(wait, opts.signal);
    }
  }
}

// One question to the model. Returns its text answer.
export async function askAI(cfg, { system, user, maxTokens = 1500 }, opts = {}) {
  if (!cfg) throw new Error("Not set up yet: press ⚙ at the top to set it up.");
  if (!cfg.url) throw new Error("Enter the AI's address in Settings.");
  if (cfg.needsKey && !cfg.key) throw new Error(`Enter your ${cfg.name} API key in Settings.`);
  if (!cfg.model) throw new Error("Choose a model in Settings (Find models lists them).");
  const timeout = opts.timeout || (cfg.local ? 600000 : 180000); // models on this computer can be slow
  if (cfg.kind === "anthropic") {
    const data = await sendPatiently(request(cfg, "/messages", { model: cfg.model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }), { ...opts, timeout });
    const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    if (!text) throw new Error(data.stop_reason === "refusal" ? "No answer for this one." : "The answer came back empty: try again.");
    return text;
  }
  // gpt-oss thinks before answering: keep the thinking short and leave room for it.
  const thinks = /gpt-oss/i.test(cfg.model);
  const data = await sendPatiently(
    request(cfg, "/chat/completions", {
      model: cfg.model,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: maxTokens + (thinks ? 1000 : 0),
      temperature: 0.3,
      stream: false,
      ...(thinks ? { reasoning_effort: "low" } : {}),
    }),
    { ...opts, timeout },
  );
  let text = data.choices?.[0]?.message?.content;
  if (Array.isArray(text)) text = text.map((p) => p.text || "").join("");
  text = String(text || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim(); // reasoning models
  if (!text) throw new Error(data.choices?.[0]?.finish_reason === "length" ? "The answer was cut short: try Short, or fewer pages." : "The answer came back empty: try again.");
  return text;
}

// The models the service offers (sorted), for the Settings list.
export async function listModels(cfg, opts = {}) {
  if (!cfg?.url) throw new Error("Enter the AI's address first.");
  if (cfg.needsKey && !cfg.key) throw new Error("Enter the API key first.");
  const data = await send(request(cfg, "/models"), { ...opts, timeout: 20000 });
  const list = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean);
  return [...new Set(list)].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------
const LENGTHS = {
  short: "in 3 to 5 short bullet points",
  medium: "in one short paragraph followed by 5 to 8 bullet points with the key events or ideas",
  detailed: "in a detailed summary: a few paragraphs, then bullet points with the key events, ideas, people and terms",
};

const SYSTEM = (lang) =>
  `You summarize passages of books for a reader. Be faithful to the text: never add events, facts or opinions that are not in it, and don't reveal anything beyond the given passage. Name the people, places and ideas that matter. Write in ${lang}. Use simple Markdown: short paragraphs, "- " bullet points, **bold** for key names. No title, no introduction like "Here is a summary".`;

// About 4 characters per token: keep each piece well inside small local models' context.
const pieceSize = (cfg) => cfg.piece || (cfg.local ? 12000 : 60000);

function split(text, size) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + size);
    if (end < text.length) {
      const stop = text.lastIndexOf(". ", end);
      if (stop > i + size * 0.6) end = stop + 1;
    }
    out.push(text.slice(i, end).trim());
    i = end;
  }
  return out.filter(Boolean);
}

// Summarizes `text` (a page range, a chapter or a selection). Long text is summarized
// in pieces, then the pieces' summaries are combined. `progress(done, total)` reports.
export async function summarize(cfg, { text, what, book, language, length = "medium" }, opts = {}, progress = () => {}) {
  const system = SYSTEM(language);
  const how = LENGTHS[length] || LENGTHS.medium;
  const about = `${what} of the book “${book}”`;
  const pieces = split(text, pieceSize(cfg));
  if (!pieces.length) throw new Error("There is no text here to summarize (scanned pages need Recognize text first).");
  if (pieces.length === 1) {
    progress(0, 1);
    return askAI(cfg, { system, user: `Summarize this passage (${about}) ${how}.\n\n<passage>\n${pieces[0]}\n</passage>`, maxTokens: length === "detailed" ? 3000 : 1500 }, opts);
  }
  const notes = [];
  for (const [i, piece] of pieces.entries()) {
    progress(i, pieces.length + 1);
    notes.push(await askAI(cfg, { system, user: `This is part ${i + 1} of ${pieces.length} of ${about}. Summarize this part in 5 to 10 bullet points, keeping names and key events.\n\n<passage>\n${piece}\n</passage>`, maxTokens: 1200 }, opts));
  }
  progress(pieces.length, pieces.length + 1);
  return askAI(
    cfg,
    { system, user: `Here are summaries of the consecutive parts of ${about}. Combine them into one summary of the whole passage ${how}.\n\n${notes.map((n, i) => `<part n="${i + 1}">\n${n}\n</part>`).join("\n")}`, maxTokens: length === "detailed" ? 3000 : 1500 },
    opts,
  );
}

// Minimal, safe Markdown: paragraphs, bullet lists, **bold**, *italic*, headings as bold lines.
export function renderMarkdown(md) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, "$1<em>$2</em>");
  const html = [];
  let list = null;
  let para = [];
  const flushPara = () => para.length && (html.push(`<p>${para.map(inline).join(" ")}</p>`), (para = []));
  const flushList = () => list && (html.push(`<ul>${list.map((li) => `<li>${inline(li)}</li>`).join("")}</ul>`), (list = null));
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (bullet) {
      flushPara();
      (list ||= []).push(bullet[1]);
    } else if (heading) {
      flushPara();
      flushList();
      html.push(`<p><strong>${inline(heading[1].replace(/\*\*/g, ""))}</strong></p>`);
    } else if (!line) {
      flushPara();
      flushList();
    } else if (list && /^\s{2,}/.test(raw)) list[list.length - 1] += " " + line;
    else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return html.join("");
}
