/**
 * Linux 适配（非上游）。
 *
 * 上游的账号池依赖 macOS 钥匙串。这里在设置了 AGY_BRIDGE_LINUX_ACCOUNTS（如 "acct1,acct2,acct3,acct4"）时
 * 换成一个简单实现：账号 = 包装脚本认的账号名；“切号” = 把账号名写进
 * AGY_BRIDGE_ACCOUNT_FILE（默认 ~/.cache/agy-bridge/linux-account），由 AGY_BIN 包装脚本
 * AGY_BIN 包装脚本 在 agy acp 重启时读取。额度读取在 Linux 上不做（冷却按错误类型保守估算）。
 *
 * 另外提供 rewrites：对提示文本做字面替换（AGY_BRIDGE_REWRITES，默认 ~/.local/share/agy-bridge/rewrites.json），
 * 用来绕开 Google 端对某些客户端系统提示原句的假 429。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LINUX_ACCOUNTS = String(process.env.AGY_BRIDGE_LINUX_ACCOUNTS ?? "")
  .split(",").map((s) => s.trim()).filter(Boolean);
export const linuxMode = LINUX_ACCOUNTS.length > 0;

export function accountFile(env = process.env) {
  return env.AGY_BRIDGE_ACCOUNT_FILE ?? join(homedir(), ".cache", "agy-bridge", "linux-account");
}

export function linuxListAccounts() {
  return LINUX_ACCOUNTS.map((id) => ({ id, email: id, name: id, label: null, disabled: false, isCurrent: id === linuxCurrentAccount(), lastUsed: 0 }));
}

export function linuxCurrentAccount() {
  try {
    const id = readFileSync(accountFile(), "utf8").split(/\s+/)[0];
    if (LINUX_ACCOUNTS.includes(id)) return id;
  } catch { /* 首次运行 */ }
  return LINUX_ACCOUNTS[0] ?? null;
}

export async function linuxSwitchTo(id) {
  if (!LINUX_ACCOUNTS.includes(id)) throw new Error(`unknown linux account ${id}`);
  mkdirSync(dirname(accountFile()), { recursive: true });
  writeFileSync(accountFile(), `${id}\n`);
  return { id, email: id };
}

// ---------- rewrites ----------
const REWRITES = process.env.AGY_BRIDGE_REWRITES ?? join(homedir(), ".local", "share", "agy-bridge", "rewrites.json");
let cache = { mtime: -1, rules: [] };

export function rewriteRules() {
  try {
    if (!existsSync(REWRITES)) return [];
    const mtime = statSync(REWRITES).mtimeMs;
    if (mtime !== cache.mtime) {
      const data = JSON.parse(readFileSync(REWRITES, "utf8"));
      cache = { mtime, rules: (Array.isArray(data) ? data : []).filter((r) => r && typeof r.find === "string" && r.find).map((r) => [r.find, String(r.replace ?? "")]) };
    }
  } catch { /* 规则文件坏了就不替换 */ }
  return cache.rules;
}

export function applyRewrites(text) {
  if (typeof text !== "string" || !text) return text;
  for (const [a, b] of rewriteRules()) if (text.includes(a)) text = text.split(a).join(b);
  return text;
}
