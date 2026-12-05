import { test } from "node:test";
import assert from "node:assert/strict";
import { Output } from "../lib/output.mjs";
test("stream never emits whitespace-only content chunks", () => {
  const r = { chunks: [], writeHead() {}, flushHeaders() {}, write(s) { r.chunks.push(s); }, end() {} };
  const out = new Output(r, { stream: true, model: "m" });
  out.emitText("\n\n"); out.emitText("a"); out.emitText("\n\n"); out.emitText(" "); out.emitText("b"); out.emitText("\n");
  out.finish("stop");
  const texts = r.chunks.filter((c) => c.startsWith("data: {")).map((c) => JSON.parse(c.slice(6)).choices?.[0]?.delta?.content).filter((t) => t !== undefined);
  for (const t of texts) assert.ok(t.trim(), JSON.stringify(t));
  assert.deepEqual(texts, ["a", "\n\n b"]);
});
