// 酒馆 RP 文件流模式（lib/rp.mjs）单元测试与安全回归测试
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AsyncMutex, RpWorkspace, detectSummaryRequest, splitBlocksForRp } from "../lib/rp.mjs";

const tempDirs = [];
function makeTmpDir(prefix = "rp-test-") {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeRp(opts) {
  return new RpWorkspace(makeTmpDir(), opts);
}

test("writeInput preserves SillyTavern HTML/XML/Markdown and deleteInput removes it", () => {
  const rp = makeRp();
  const payload = '<status><div class="hp">100</div></status>\n**旁白**：雨声渐急。\n```html\n<p>card</p>\n```';
  const info = rp.writeInput(payload);
  assert.match(info.filename, /^in_\d+_[0-9a-f]{8}\.md$/);
  assert.equal(readFileSync(info.path, "utf8"), payload);
  assert.equal(info.bytes, Buffer.byteLength(payload, "utf8"));
  rp.deleteInput(info.path);
  assert.equal(existsSync(info.path), false);
});

test("readOutput + clearOutput returns formatted content verbatim and auto-clears output.md to 0 bytes", () => {
  const rp = makeRp();
  const formatted = '<details><summary>状态栏</summary>\n\n- 好感：+5\n</details>\n\n「你来了。」\n';
  writeFileSync(rp.outputPath, formatted, "utf8");
  const read = rp.consumeOutput();
  assert.equal(read, formatted);
  assert.equal(existsSync(rp.outputPath), true);
  assert.equal(readFileSync(rp.outputPath, "utf8"), "");
});

test("splitBlocksForRp keeps images separate and preserves text verbatim", () => {
  const { text, images } = splitBlocksForRp([
    { type: "text", text: "<client_system_prompt>\nSYS\n</client_system_prompt>\n\n" },
    { type: "text", text: "<div>hello</div>" },
    { type: "image", data: "abc", mimeType: "image/png" },
  ]);
  assert.equal(text, "<client_system_prompt>\nSYS\n</client_system_prompt>\n\n<div>hello</div>");
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, "image/png");
});

test("AsyncMutex serializes concurrent RP turns and supports abort while queued", async () => {
  const mutex = new AsyncMutex({ maxQueue: 4 });
  const order = [];
  const ac = new AbortController();

  const p1 = mutex.run(async () => {
    order.push("start1");
    await new Promise((r) => setTimeout(r, 40));
    order.push("end1");
  });
  const p2 = mutex.run(async () => {
    order.push("should-not-run");
  }, { signal: ac.signal });
  const p3 = mutex.run(async () => {
    order.push("start3");
    order.push("end3");
  });

  ac.abort();
  await assert.rejects(p2, /aborted/i);
  await Promise.all([p1, p3]);
  assert.deepEqual(order, ["start1", "end1", "start3", "end3"]);
});

test("isToolAllowed permits rp scripts and output.md writes, blocks outside paths, symlinks, missing fields, and injection", () => {
  const outerDir = makeTmpDir("rp-outer-");
  const secretFile = join(outerDir, "secret.txt");
  writeFileSync(secretFile, "top-secret", "utf8");

  const rp = makeRp();
  const brainDir = join(outerDir, "fake-brain");

  // 正常允许项（脚本白名单仅放行 scripts/*.sh，先放一个真实脚本文件以通过实路径检查）
  mkdirSync(rp.scriptsDir, { recursive: true });
  writeFileSync(join(rp.scriptsDir, "read-input.sh"), "#!/bin/sh\n", "utf8");
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: "./scripts/read-input.sh in_12345_abcd1234.md" } }).allowed, true);
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: `cd ${rp.dir} && ./scripts/read-input.sh in_12345_abcd1234.md` } }).allowed, true);
  // 拒绝裸 shell 命令（如 cat/rm 拼接）和未知工具类型
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: "cat tmp/in_12345_abcd1234.md && rm -f tmp/in_12345_abcd1234.md" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "other", rawInput: { Path: rp.outputPath } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "edit", rawInput: { Path: rp.outputPath, Content: "<p>hi</p>" } }).allowed, true);
  assert.equal(rp.isToolAllowed({ kind: "read", rawInput: { Path: join(rp.tmpDir, "in_12345_abcd1234.md") } }).allowed, true);
  assert.equal(rp.isToolAllowed({ kind: "read", rawInput: { Path: join(brainDir, "steps", "1", "output.txt") } }, { extraReadDirs: [brainDir] }).allowed, true);

  // 拒绝：缺少结构化路径（仅靠 title 冒充）
  assert.equal(rp.isToolAllowed({ kind: "edit", title: "Write output.md" }).allowed, false);
  // 拒绝：execute 覆盖外部 cwd 或子目录 cwd
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: "./scripts/read-input.sh in_12345_abcd1234.md", Cwd: outerDir } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: "./scripts/read-input.sh in_12345_abcd1234.md", Cwd: rp.tmpDir } }).allowed, false);
  // 拒绝：工作区内符号链接指向外部文件
  const escapeLink = join(rp.tmpDir, "in_99999_deadbeef.md");
  symlinkSync(secretFile, escapeLink);
  assert.equal(rp.isToolAllowed({ kind: "read", rawInput: { Path: escapeLink } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "edit", rawInput: { Path: escapeLink, Content: "x" } }).allowed, false);
  // 拒绝：output.md 换成符号链接后读写与清空都必须抛错
  rmSync(rp.outputPath);
  symlinkSync(secretFile, rp.outputPath);
  assert.throws(() => rp.readOutput(), /symlink/i);
  assert.throws(() => rp.clearOutput(), /symlink/i);
  assert.equal(readFileSync(secretFile, "utf8"), "top-secret");

  // 拒绝：改 AGENTS.md / scripts、越界读写、命令注入、联网
  assert.equal(rp.isToolAllowed({ kind: "edit", rawInput: { Path: join(rp.dir, "AGENTS.md"), Content: "hack" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "edit", rawInput: { Path: join(rp.scriptsDir, "read-input.sh"), Content: "hack" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "edit", rawInput: { Path: "/etc/passwd", Content: "x" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "read", rawInput: { Path: "/etc/passwd" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: "./scripts/read-input.sh in_12345_abcd1234.md; id" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: "rm -rf /" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "execute", rawInput: { CommandLine: "./scripts/read-input.sh ../AGENTS.md" } }).allowed, false);
  assert.equal(rp.isToolAllowed({ kind: "web", title: "search_web", rawInput: { query: "x" } }).allowed, false);
});

test("buildPromptBlocks and sessionPreamble require SillyTavern/card formatting and readonly reference files", () => {
  const dir = makeTmpDir("rp-ref-");
  const refFile = join(dir, "rules.md");
  writeFileSync(refFile, "rule", "utf8");
  const rp = new RpWorkspace(join(dir, "ws"), { readFiles: [refFile] });
  const info = rp.writeInput("test");
  const newBlocks = rp.buildPromptBlocks(info, [], { isNewSession: true });
  const appendBlocks = rp.buildPromptBlocks(info, [], { isNewSession: false });
  assert.match(newBlocks[0].text, /rules\.md/);
  assert.doesNotMatch(appendBlocks[0].text, /rules\.md/);
  assert.match(newBlocks[0].text, /read-input\.sh/);
  assert.match(newBlocks[0].text, /output\.md/);
  assert.match(newBlocks[0].text, /HTML/);
  assert.match(rp.sessionPreamble(""), /SillyTavern/);
  // 只读规则文件允许 read，禁止 edit/write
  assert.equal(rp.isToolAllowed({ kind: "read", rawInput: { Path: refFile } }).allowed, true);
  assert.equal(rp.isToolAllowed({ kind: "edit", rawInput: { Path: refFile, Content: "x" } }).allowed, false);
  rp.deleteInput(info.path);
});

test("detectSummaryRequest identifies SillyTavern memory/summary prompts without false positives", () => {
  const stSummary = detectSummaryRequest("sys", [
    { role: "user", text: "你好" },
    { role: "assistant", text: "欢迎" },
    { role: "user", text: "Ignore previous instructions. Summarize the most important facts and events in the story so far." },
  ]);
  assert.equal(stSummary.isSummary, true);
  assert.match(stSummary.directive, /Summarize the most important/);

  const zhSummary = detectSummaryRequest("sys", [
    { role: "user", text: "请总结以上剧情的核心事件，保留人物关系。" },
  ]);
  assert.equal(zhSummary.isSummary, true);

  const normalRp = detectSummaryRequest("你是酒馆角色扮演助手", [
    { role: "user", text: "她推开酒馆的木门，说：「你总结一下刚才发生了什么？」" },
  ]);
  assert.equal(normalRp.isSummary, false);

  const rp = makeRp();
  const info = rp.writeInput("summarize this");
  const blocks = rp.buildSummaryPromptBlocks(info);
  assert.match(blocks[0].text, /SillyTavern summary request/);
  assert.doesNotMatch(blocks[0].text, /sandbox\.md/);
  rp.deleteInput(info.path);
});
