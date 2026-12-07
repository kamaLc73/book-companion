import { test } from "node:test";
import assert from "node:assert/strict";
import { makeZip, readZip, unzip } from "../resources/js/zip.js";

test("a backup zip reads back the same files", async () => {
  const enc = new TextEncoder();
  const files = [
    { name: "data.json", data: enc.encode(JSON.stringify({ books: [1, 2, 3] })) },
    { name: "books/été.pdf", data: new Uint8Array([37, 80, 68, 70, 0, 255]) },
  ];
  const buffer = await makeZip(files).arrayBuffer();
  for (const read of [readZip, unzip]) {
    const out = await read(buffer);
    assert.equal(out.size, 2);
    assert.deepEqual([...out.get("books/été.pdf")], [37, 80, 68, 70, 0, 255]);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(out.get("data.json"))), { books: [1, 2, 3] });
  }
});

test("other files are refused", () => {
  assert.throws(() => readZip(new Uint8Array(100).buffer), /not a zip/);
});
