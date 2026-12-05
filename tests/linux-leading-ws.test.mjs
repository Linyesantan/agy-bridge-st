import { test } from "node:test";
import assert from "node:assert/strict";
import { Output } from "../lib/output.mjs";

function fakeRes() {
  const r = { chunks: [], writeHead() {}, flushHeaders() {}, write(s) { r.chunks.push(s); }, end(s) { if (s) r.body = s; } };
  return r;
}

test("streamed response drops leading whitespace-only chunks", () => {
  const res = fakeRes();
  const out = new Output(res, { stream: true, model: "m" });
  out.emitText("\n\n");
  out.emitText("  \n已完成");
  out.emitText("\n\n第二段");
  out.finish("stop");
  const texts = res.chunks.filter((c) => c.startsWith("data: {")).map((c) => JSON.parse(c.slice(6)).choices?.[0]?.delta?.content).filter((t) => t !== undefined);
  assert.deepEqual(texts, ["已完成", "\n\n第二段"]);
});

test("non-stream content is left-trimmed only at the start", () => {
  const res = fakeRes();
  const out = new Output(res, { stream: false, model: "m" });
  out.emitText("\n\nOK\n");
  out.finish("stop");
  assert.equal(JSON.parse(res.body).choices[0].message.content, "OK\n");
});
