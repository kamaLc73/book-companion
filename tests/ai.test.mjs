import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { aiConfig, askAI, summarize, renderMarkdown } from "../resources/js/ai.js";

// A fake AI service: records requests and answers with `reply(request)`.
let calls = [];
function fakeFetch(reply) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, headers: init.headers, body });
    const { status = 200, json, headers = {} } = reply({ url, body, n: calls.length });
    return { status, text: async () => JSON.stringify(json), headers: { get: (k) => headers[k.toLowerCase()] ?? null } };
  };
}
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));
const chat = (content) => ({ json: { choices: [{ message: { content } }] } });

test("aiConfig uses the provider's address and default model", () => {
  const cfg = aiConfig({ aiProvider: "groq", aiKey: " k ", aiUrl: "", aiModel: "" });
  assert.equal(cfg.url, "https://api.groq.com/openai/v1");
  assert.equal(cfg.model, "openai/gpt-oss-120b");
  assert.equal(cfg.key, "k");
  assert.equal(aiConfig({ aiProvider: "" }), null);
});

test("OpenAI-compatible request and answer", async () => {
  fakeFetch(() => chat("Hello reader"));
  const cfg = aiConfig({ aiProvider: "custom", aiUrl: "http://localhost:9/v1/", aiKey: "secret", aiModel: "m" });
  assert.equal(await askAI(cfg, { system: "s", user: "u" }), "Hello reader");
  assert.equal(calls[0].url, "http://localhost:9/v1/chat/completions");
  assert.equal(calls[0].headers.authorization, "Bearer secret");
  assert.deepEqual(calls[0].body.messages.map((m) => m.role), ["system", "user"]);
});

test("Claude request and answer", async () => {
  fakeFetch(() => ({ json: { content: [{ type: "text", text: "Bonjour" }], stop_reason: "end_turn" } }));
  const cfg = aiConfig({ aiProvider: "anthropic", aiKey: "k", aiModel: "" });
  assert.equal(await askAI(cfg, { system: "s", user: "u" }), "Bonjour");
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].headers["x-api-key"], "k");
  assert.equal(calls[0].body.model, "claude-opus-5-5");
  assert.equal(calls[0].body.system, "s");
});

test("gpt-oss thinks briefly and gets room to answer", async () => {
  fakeFetch(() => chat("ok"));
  await askAI(aiConfig({ aiProvider: "groq", aiKey: "k" }), { system: "s", user: "u", maxTokens: 100 });
  assert.equal(calls[0].body.reasoning_effort, "low");
  assert.equal(calls[0].body.max_tokens, 1100);
});

test("missing key or model is explained before any request", async () => {
  fakeFetch(() => chat("never"));
  await assert.rejects(askAI(aiConfig({ aiProvider: "openai", aiKey: "" }), { system: "", user: "" }), /API key/);
  await assert.rejects(askAI(aiConfig({ aiProvider: "ollama" }), { system: "", user: "" }), /model/);
  assert.equal(calls.length, 0);
});

test("a per-minute limit waits and tries again", async () => {
  const waits = [];
  fakeFetch(({ n }) => (n === 1 ? { status: 429, json: { error: { message: "Rate limit on tokens per minute (TPM). Please try again in 0.2s." } } } : chat("after wait")));
  const cfg = aiConfig({ aiProvider: "groq", aiKey: "k" });
  assert.equal(await askAI(cfg, { system: "s", user: "u" }, { onWait: (s) => waits.push(s) }), "after wait");
  assert.equal(calls.length, 2);
  assert.equal(waits.length, 1);
});

test("a daily limit stops at once", async () => {
  fakeFetch(() => ({ status: 429, json: { error: { message: "Rate limit reached on tokens per day (TPD)." } } }));
  await assert.rejects(askAI(aiConfig({ aiProvider: "groq", aiKey: "k" }), { system: "s", user: "u" }), /429/);
  assert.equal(calls.length, 1);
});

test("a wrong key gets a clear message", async () => {
  fakeFetch(() => ({ status: 401, json: { error: { message: "Invalid API key" } } }));
  await assert.rejects(askAI(aiConfig({ aiProvider: "openai", aiKey: "bad", aiModel: "m" }), { system: "s", user: "u" }), /Check the API key/);
});

test("long text is summarized in parts, then combined", async () => {
  fakeFetch(({ body }) => chat(/Combine them/.test(body.messages[1].content) ? "whole" : "- part"));
  const cfg = aiConfig({ aiProvider: "ollama", aiModel: "m" }); // local: 12,000-character parts
  const text = "A sentence about the book. ".repeat(1500); // about 40,000 characters
  const steps = [];
  const out = await summarize(cfg, { text, what: "pages 1 to 9", book: "B", language: "English" }, {}, (d, t) => steps.push(`${d}/${t}`));
  assert.equal(out, "whole");
  assert.equal(calls.length, 5); // 4 parts + combining
  assert.deepEqual(steps, ["0/5", "1/5", "2/5", "3/5", "4/5"]);
});

test("renderMarkdown keeps it simple and safe", () => {
  const html = renderMarkdown("Intro **Bran** <script>x</script>\n\n- one\n- *two*\n\n## Head");
  assert.match(html, /<p>Intro <strong>Bran<\/strong> &lt;script&gt;x&lt;\/script&gt;<\/p>/);
  assert.match(html, /<ul><li>one<\/li><li><em>two<\/em><\/li><\/ul>/);
  assert.match(html, /<p><strong>Head<\/strong><\/p>/);
  assert.doesNotMatch(html, /<script>/);
});
