// Linux 补丁的离线测试：账号池、rewrites、内置工具提示、会话前言、快速失败。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "agyb-"));
process.env.AGY_BRIDGE_LINUX_ACCOUNTS = "acct1,acct2,acct3,acct4";
process.env.AGY_BRIDGE_ACCOUNT_FILE = join(dir, "acct");
process.env.AGY_BRIDGE_REWRITES = join(dir, "rw.json");
process.env.AGY_BRIDGE_BUILTIN_TOOLS = "1";
process.env.AGY_BRIDGE_STATE = join(dir, "state.json");
writeFileSync(process.env.AGY_BRIDGE_REWRITES, JSON.stringify([{ find: "BAD LINE", replace: "good line" }]));

const linux = await import("../lib/linux.mjs");
const { normalizeMessages } = await import("../lib/transcript.mjs");
const { builtinToolHint, sessionPreamble } = await import("../lib/runtime.mjs");
const { classifyAccountError } = await import("../lib/pool.mjs");

test("linux pool: list, current defaults to first, switch writes the account file", async () => {
  assert.equal(linux.linuxMode, true);
  assert.deepEqual(linux.linuxListAccounts().map((a) => a.id), ["acct1", "acct2", "acct3", "acct4"]);
  assert.equal(linux.linuxCurrentAccount(), "acct1");
  await linux.linuxSwitchTo("acct2");
  assert.equal(readFileSync(process.env.AGY_BRIDGE_ACCOUNT_FILE, "utf8").trim(), "acct2");
  assert.equal(linux.linuxCurrentAccount(), "acct2");
  await assert.rejects(() => linux.linuxSwitchTo("nobody"));
});

test("rewrites apply to system and user text before fingerprinting", () => {
  const { system, messages } = normalizeMessages([
    { role: "system", content: "x BAD LINE y" },
    { role: "user", content: [{ type: "text", text: "BAD LINE" }] },
  ]);
  assert.equal(system, "x good line y");
  assert.equal(messages[0].text, "good line");
});

test("builtin tool hint: one short line, harness MCP tools skipped", () => {
  assert.equal(builtinToolHint({ sessionUpdate: "tool_call", kind: "execute", title: "hostname" }), "🔧 run_command: hostname");
  const long = builtinToolHint({ sessionUpdate: "tool_call", kind: "execute", title: "some-cmd --dry-run " + "x".repeat(200) });
  assert.ok(long.length <= 64 && long.endsWith("…"), long);
  assert.equal(builtinToolHint({ sessionUpdate: "tool_call", kind: "other", title: "Run mcp_host_todo" }), "");
  assert.equal(builtinToolHint({ sessionUpdate: "tool_call", title: "mcp_host_bridge_await_result" }), "");
});

test("session preamble forbids text tool calls and names the client tool prefix", () => {
  const p = sessionPreamble("SYS", true);
  assert.match(p, /Never write tool calls as text/);
  assert.match(p, /mcp_host_/);
  assert.ok(p.endsWith("SYS"));
  assert.doesNotMatch(sessionPreamble("", false), /mcp_host_/);
});

test("fast-fail 429 message is classified as a short rate limit, not quota", () => {
  assert.equal(classifyAccountError("agy upstream rate limited (code 429), gave up after 2 retries"), "rate");
});
