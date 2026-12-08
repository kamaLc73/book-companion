import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtDuration, dayKey, displayName, winPath, checkUrl, fillQuery, safeName, textHash, guessLanguage, isNewer } from "../resources/js/util.js";

test("fmtDuration", () => {
  assert.equal(fmtDuration(42), "42s");
  assert.equal(fmtDuration(20 * 60), "20 min");
  assert.equal(fmtDuration(2 * 3600 + 7 * 60), "2 h 07 min");
});

test("dayKey pads month and day", () => {
  assert.equal(dayKey(new Date(2026, 0, 5)), "2026-01-05");
});

test("displayName prefers the title", () => {
  assert.equal(displayName({ title: "Dune", name: "dune.pdf" }), "Dune");
  assert.equal(displayName({ name: "dune.pdf" }), "dune.pdf");
  assert.equal(displayName(null), "Untitled");
});

test("winPath uses backslashes", () => {
  assert.equal(winPath("C:/Users/me/book.pdf"), "C:\\Users\\me\\book.pdf");
});

test("checkUrl allows plain web addresses only", () => {
  assert.equal(checkUrl("https://example.org/a?b=1&c=2"), "https://example.org/a?b=1&c=2");
  for (const bad of ["file:///C:/x", 'https://x.org/"&calc', "https://x.org/a b", "https://x.org/`x`", "javascript:alert(1)"])
    assert.throws(() => checkUrl(bad), /can't be used/);
});

test("fillQuery fills the search words", () => {
  assert.equal(fillQuery("https://s.org/search?q={query}", "war & peace"), "https://s.org/search?q=war%20%26%20peace");
  assert.equal(fillQuery("https://s.org/opds?q={searchTerms}&p={startPage?}", "dune"), "https://s.org/opds?q=dune&p=");
});

test("safeName makes a file name Windows accepts", () => {
  assert.equal(safeName('What: is "this"? <a/b>'), "What is this a b");
  assert.equal(safeName("***"), "Book");
});

test("textHash is stable and tells texts apart", () => {
  assert.equal(textHash("hello"), textHash("hello"));
  assert.notEqual(textHash("hello"), textHash("hellp"));
});

test("guessLanguage", () => {
  const en = "It was the best of times, it was the worst of times, it was the age of wisdom and the age of foolishness, and he said that she was not there for the people who have this book but they";
  const fr = "Il était une fois une petite fille qui vivait dans un village avec sa mère et son père, et elle ne voulait pas que le loup vienne dans la maison pour manger les enfants du village";
  const ar = "كان يا ما كان في قديم الزمان رجل يعيش في قرية صغيرة مع عائلته وكان يحب القراءة كثيرا";
  assert.equal(guessLanguage(en), "en");
  assert.equal(guessLanguage(fr), "fr");
  assert.equal(guessLanguage(ar), "ar");
  assert.equal(guessLanguage("too short"), null);
});

test("isNewer compares versions part by part", () => {
  assert.equal(isNewer("0.2.0", "0.1.0"), true);
  assert.equal(isNewer("v0.10.0", "0.9.2"), true);
  assert.equal(isNewer("0.1.0", "0.1.0"), false);
  assert.equal(isNewer("0.1", "0.1.0"), false);
  assert.equal(isNewer("0.1.0", "1.0.0"), false);
});
