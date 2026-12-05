/**
 * 桥的核心：一个 agy acp 进程、一个回环 MCP 服务、若干会话（conversation）。
 *
 * OpenAI chat 接口是无状态的（每次带全量历史），ACP 会话是有状态的。按“指纹前缀”把请求映射到活会话：
 *   resume  —— 请求带回了某个挂起工具调用的结果：回填给 MCP，同一轮 ACP 生成继续往下跑
 *   append  —— 某个会话的已知历史是本次请求的前缀，多出来的只有用户输入：只发增量
 *   rebuild —— 都不是：新开 ACP 会话，较早历史以转录形式重放，最新输入作为实时内容
 */
import { onUpdate as activityUpdate, currentJob, setMode, setOutputChars, setPhase } from "./activity.mjs";
import { RP_MAX_CHAT_FALLBACK_CHARS, RP_MAX_CHECKPOINTS, RP_MAX_COMPACT_DIRECTIVE_CHARS, RP_MAX_INPUT_BYTES, RpWorkspace, detectSummaryRequest, splitBlocksForRp } from "./rp.mjs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, lstatSync, readlinkSync, symlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { AcpProcess } from "./acp.mjs";
import { degradationSignals } from "./degrade.mjs";
import { McpServer } from "./mcp.mjs";
import { loadSessions, rememberSession, saveSessions } from "./sessions.mjs";
import { peekMaxStepIdx, readStepsAfter } from "./usage-db.mjs";
import { keychainRead } from "./credstore.mjs";
import { switchTo as macSwitchTo } from "./switcher.mjs";
import { listAccounts as macListAccounts, findCurrentAccount } from "./vault.mjs";
import { linuxMode, linuxListAccounts, linuxCurrentAccount, linuxSwitchTo } from "./linux.mjs";
import { loadState, mutateState } from "./state.mjs";
import { refreshQuota as macRefreshQuota } from "./homes.mjs";

// Linux 本地补丁：账号池走 lib/linux.mjs（见该文件说明）
const listAccounts = () => (linuxMode ? linuxListAccounts() : macListAccounts());
const switchTo = (id) => (linuxMode ? linuxSwitchTo(id) : macSwitchTo(id));
const refreshQuota = (id) => (linuxMode ? Promise.reject(new Error("quota read not supported in linux mode")) : macRefreshQuota(id));
import {
  accountBlock, banCooldownMs, blockedUntil, classifyAccountError, classifyNotice, familyOf, pickNext,
} from "./pool.mjs";
import {
  AGENT_INVALID_OUTPUT_NOTICE, AGENT_RETRY_NOTICE, STREAM_RESTART_MARKER, AWAIT_TOOL, AWAIT_TOOL_NAME, CALL_TOOL, CALL_TOOL_NAME, CONTINUE_PROMPT, MCP_SERVER, PREFIX, REPLAY_BUDGET_BYTES,
  classifyOutputLimitNotice, commonPrefix, fingerprint, inputBlocks, isPrefix, normalizeMessages, normalizeTools,
  preamble, relayNotice, renderMessage, renderTranscript, replayBlocks,
} from "./transcript.mjs";
import { AsyncQueue, BridgeError, deferred, delay, isRecord, log, mapError, sha1 } from "./util.mjs";

const AGENT = "harness-bridge";
// Linux 本地补丁：AGY_BRIDGE_CLIENT_SYSTEM_IN=user 时，客户端系统提示不进 systemPrompt.append，
// 而是放在新会话第一条 user 输入开头（<client_system_prompt> 块）。Google 端对某些客户端系统提示
// （如 AstrBot 的整套 harness 提示）放在系统位时回假 429 RESOURCE_EXHAUSTED，放进 user 位则正常（2026-11-15/16 实测）。
// Linux 本地补丁（用户 2026-11-16 23:53 决定）：AGY_BRIDGE_BUILTIN_TOOLS=1 时放开 agy 自带工具
// （终端、文件、浏览器等），权限请求一律自动批准；客户端工具照旧经回环 MCP 挂起回填。
// 每次内置工具执行都以一行精简提示（🔧 标题，约 60 字截断）作为正文流给客户端。
const BUILTIN_TOOLS = process.env.AGY_BRIDGE_BUILTIN_TOOLS === "1";
const SKILLS_DIR = process.env.AGY_BRIDGE_SKILLS_DIR || "";
const HINT_MAX = Number(process.env.AGY_BRIDGE_TOOL_HINT_CHARS ?? 60);
const MAX_UPSTREAM_RETRIES = Number(process.env.AGY_BRIDGE_MAX_UPSTREAM_RETRIES ?? 2);
const CLIENT_SYSTEM_IN_USER = process.env.AGY_BRIDGE_CLIENT_SYSTEM_IN === "user";
const BG_WAIT_MAX = Number(process.env.AGY_BRIDGE_BG_WAIT_MAX ?? 8);
const BG_WAIT_TOTAL_MS = Number(process.env.AGY_BRIDGE_BG_WAIT_TOTAL_MS ?? 25 * 60_000);
const BG_WAIT_PROMPT = "[bridge] A command you started is still running as a background task, and the user cannot see anything you say after this turn ends. Do not end your turn yet: wait for the task to finish (check its status with a long wait), then give the user the final result. Do not repeat what you already told the user.";
const EFFORTS = ["low", "medium", "high"];
const FIXED_EFFORT = /-(low|medium|high)$/;

// ---------- 一轮 ACP 生成 ----------

class Turn {
  events = new AsyncQueue();
  /** 已交给 harness、还没拿到结果的工具调用 */
  pending = new Map();
  /** 本轮出现过的全部工具调用（await 中继用） */
  calls = new Map();
  finished = false;
  relaying = false;
  produced = false;
  continuations = 0;
  bgWaits = 0;
  toolSteps = 0;
  retryNotices = 0;
  failedFast = false;
  /** 降智启发式要用的时间与长度：首段正文到结束的解码时长、思考与正文长度 */
  startedAt = Date.now();
  firstTextAt = 0;
  lastTextAt = 0;
  thoughtChars = 0;
  textChars = 0;
  #noticeHold = "";
  /** 输出开头扣留：agy 会把封禁/额度通知包装成正常回复，先扣住辨认，不足 96 字或命中文案前不外发 */
  holding = true;
  heldText = "";
  /** RP 文件流模式：正文改由模型写 output.md，聊天片段仅作兜底与通知检测 */
  rpMode = false;
  rpInputPath = "";
  rpChatText = "";

  absorb(text) {
    if (!this.holding) return null;
    this.heldText += text;
    if (classifyNotice(this.heldText)) return "verdict";
    if (this.heldText.length < 96) return "hold";
    this.holding = false;
    return { flush: this.heldText };
  }

  flushHeld() {
    if (!this.holding || !this.heldText) return null;
    this.holding = false;
    return this.heldText;
  }

  park(name, args) {
    const call = { id: `call_${randomBytes(8).toString("hex")}`, name, argumentsJson: JSON.stringify(args ?? {}), result: deferred(), relays: 0 };
    this.calls.set(call.id, call);
    this.events.push({ kind: "park", call });
    return call;
  }

  onUpdate(update) {
    if (BUILTIN_TOOLS && !this.rpMode && update.sessionUpdate === "tool_call" && !this.relaying) {
      const hint = builtinToolHint(update);
      if (hint) {
        const held = this.recoverNoticeHold();
        if (held) this.events.push({ kind: "text", text: held });
        this.events.push({ kind: "hint", text: hint });
      }
      return;
    }
    const text = update.content?.type === "text" ? update.content.text ?? "" : "";
    if (update.sessionUpdate === "agent_message_chunk" && text) {
      this.#consumeMessage(text);
    } else if (update.sessionUpdate === "agent_thought_chunk") {
      const held = this.recoverNoticeHold();
      if (held && !this.relaying) this.events.push({ kind: "text", text: held });
      if (text && !this.relaying) this.events.push({ kind: "thought", text });
    }
  }

  #consumeMessage(text) {
    const combined = this.#noticeHold + text;
    const kind = classifyOutputLimitNotice(combined);
    if (kind === "hold") { this.#noticeHold = combined; return; }
    this.#noticeHold = "";
    if (kind === "restart") {
      // 上游断流，agy 会让模型从头重答：发零宽标记让下游丢掉已发正文
      log(`stream interrupted notice -> restart marker (produced=${this.produced})`);
      if (!this.relaying) this.events.push({ kind: "text", text: STREAM_RESTART_MARKER });
      return;
    }
    const fatal = AGENT_FATAL_NOTICE.exec(combined);
    if (fatal) {
      // LUNA 2026-11-19: 配额用尽 / 地区不支持等 agy 致命提示不能当正文发给用户：没出正文就报错让上游换模型
      log(`agy fatal notice (produced=${this.produced}): ${combined.trim().slice(0, 160)}`);
      if (!this.produced && !this.failedFast) {
        this.failedFast = true;
        const quota = /quota|RESOURCE_EXHAUSTED|code 429/i.test(combined);
        this.events.push({ kind: "error", error: new BridgeError(quota ? "QUOTA" : "SERVER", `agy upstream: ${combined.trim().replace(/^⚠\s*/, "").slice(0, 200)}`) });
      }
      return;
    }
    if (AGENT_RETRY_NOTICE.test(combined)) {
      // Linux 本地补丁：agy 遇到上游错误会自己退避重试很多分钟（日志里 attempt 1..N），期间不给任何输出。
      // 还没产出内容时，重试提示累计到 MAX_UPSTREAM_RETRIES 就把本轮判失败，交给换号逻辑（429 记为短限流）。
      this.retryNotices += 1;
      if (!this.produced && this.retryNotices >= MAX_UPSTREAM_RETRIES && !this.failedFast) {
        this.failedFast = true;
        const is429 = /429|RESOURCE_EXHAUSTED/i.test(combined);
        this.events.push({ kind: "error", error: new BridgeError("SERVER", is429
          ? `agy upstream rate limited (code 429), gave up after ${this.retryNotices} retries`
          : `agy upstream error after ${this.retryNotices} retries: ${combined.trim().slice(0, 200)}`) });
      }
      return;
    }
    if (kind === "drop" || AGENT_INVALID_OUTPUT_NOTICE.test(combined)) return;
    // 中继等待期间 agent 可能说“我在等结果”，这些不是给用户的正文
    if (!this.relaying) this.events.push({ kind: "text", text: combined });
  }

  recoverNoticeHold() {
    if (!this.#noticeHold) return "";
    const held = this.#noticeHold;
    this.#noticeHold = "";
    const k = classifyOutputLimitNotice(held);
    if (k === "drop") return "";
    if (k === "restart") return this.relaying ? "" : STREAM_RESTART_MARKER;
    return this.relaying ? "" : held;
  }

  abandon(reason) {
    for (const call of this.calls.values()) call.result.resolve({ content: [{ type: "text", text: reason }], isError: true });
    this.pending.clear();
  }
}

const AGENT_FATAL_NOTICE = /^\s*⚠\s*(?:Individual quota reached|[A-Z][A-Z_]+ \(code \d{3}\)|request failed \(code \d{3}\))/;

const isTurnLive = (turn) => {
  const head = turn.events.peek();
  return head?.kind !== "done" && head?.kind !== "error";
};

function usageFromResult(u, calls) {
  if (!u) return undefined;
  const scale = Math.max(1, calls);
  const input = Math.round((u.inputTokens ?? 0) / scale);
  const cacheRead = Math.round((u.cachedReadTokens ?? 0) / scale);
  const cacheWrite = Math.round((u.cachedWriteTokens ?? 0) / scale);
  return { prompt: input + cacheRead + cacheWrite, cacheRead, cacheWrite, completion: u.outputTokens ?? 0, reasoning: u.thoughtTokens ?? 0 };
}

function nearestEffort(wanted, offered) {
  if (!offered?.length || offered.includes(wanted)) return wanted;
  const d = (e) => Math.abs(EFFORTS.indexOf(e) - EFFORTS.indexOf(wanted));
  return [...offered].sort((a, b) => d(a) - d(b))[0];
}

function mapEffort(raw) {
  if (typeof raw !== "string") return undefined;
  const v = raw.toLowerCase();
  if (["none", "off", "minimal", "low"].includes(v)) return "low";
  if (v === "medium") return "medium";
  if (["high", "xhigh", "max"].includes(v)) return "high";
  return undefined;
}

// ---------- Runtime ----------

export class Runtime {
  constructor(cfg) {
    this.cfg = cfg;
    this.home = cfg.home;
    const rpDir = cfg.rpDir ?? (process.env.AGY_BRIDGE_RP_DIR || "");
    this.rp = rpDir ? new RpWorkspace(rpDir, { readFiles: cfg.rpReadFiles }) : null;
    // RP 模式下强制工作区与 rpDir 一致，避免相对路径受外部 AGY_BRIDGE_WORKSPACE 漂移影响
    this.workspace = this.rp ? this.rp.dir : (process.env.AGY_BRIDGE_WORKSPACE || join(cfg.home, "workspace"));
    this.catalogPath = join(cfg.home, "..", "catalog.json");
    this.proc = undefined;
    this.starting = undefined;
    this.convs = new Map();
    this.tenants = new Map();
    this.catalog = this.#loadCatalog();
    this.stats = { requests: 0, rebuilds: 0, appends: 0, rewinds: 0, compacts: 0, adopts: 0, resumes: 0, reconnects: 0, toolCalls: 0, errors: 0, aborts: 0, degradedTurns: 0 };
    this.pendingAdopt = null; // { fresh, sessionId, at }：终端 agy-bridge-ui 手动 /new 后登记接管（10 分钟有效期）
    this.claimingHibernated = new Set(); // 防止并发 resume 重复领取同一休眠记录，失败时可回滚保留
    this.degrade = { signals: {}, lastAt: null, lastSignals: [] };
    this.hibernated = loadSessions();
    this.mcp = new McpServer({
      authorize: (tenant, token) => this.#authorize(tenant, token),
      listTools: (tenant) => {
        const conv = this.tenants.get(tenant);
        return conv ? [...conv.tools, AWAIT_TOOL, CALL_TOOL].map(eagerTool) : [];
      },
      callTool: (req) => this.#callTool(req),
    }, { log, port: cfg.mcpPort ?? 0 });
    this.sweeper = setInterval(() => this.#sweep(), 60_000);
    this.sweeper.unref();
    this.autoSwitch = cfg.autoSwitch !== false;
    this.switching = false;
    this.rotating = null;
    this.lastRotateAt = 0;
    this.lastQuotaCheck = 0;
    this.quotaChecking = false;
    this.quotaTimer = null;
    this.quotaRefreshTimer = null;
    this.quotaRefreshing = false;
  }

  // ----- 进程 -----

  #prepareHome() {
    if (BUILTIN_TOOLS || this.rp) return this.#prepareBuiltinHome();
    const agentDir = join(this.home, "config", "plugins", AGENT, "agents");
    mkdirSync(agentDir, { recursive: true });
    writeIfChanged(join(this.home, "config", "plugins", AGENT, "plugin.json"), `${JSON.stringify({ name: AGENT }, null, 2)}\n`);
    // 内层 agent 不带任何内置工具，只能通过注入的宿主工具行动
    writeIfChanged(join(agentDir, `${AGENT}.md`), [
      "---",
      `name: ${AGENT}`,
      'description: "Harness bridge: no built-in tools, harness tools only"',
      "tools: []",
      "excludeDefaultComponents: true",
      "mainAgent: true",
      "---",
      "Follow the appended system instructions exactly. Act only through the harness tools you are given.",
      "",
    ].join("\n"));
    const appData = join(this.home, "agy");
    mkdirSync(appData, { recursive: true });
    const settingsPath = join(appData, "settings.json");
    let settings = {};
    try { settings = JSON.parse(readFileSync(settingsPath, "utf8")); } catch { settings = {}; }
    writeIfChanged(settingsPath, `${JSON.stringify({ ...settings, toolPermission: "request-review", agentMode: "" }, null, 2)}\n`);
    mkdirSync(this.workspace, { recursive: true });
  }

  /** 内置工具模式：不注册“无工具”插件 agent，用 agy 默认 agent；共享 skill 目录链接进 <gemini-dir>/config/skills */
  #prepareBuiltinHome() {
    rmSync(join(this.home, "config", "plugins", AGENT), { recursive: true, force: true });
    mkdirSync(join(this.home, "config"), { recursive: true });
    if (SKILLS_DIR) {
      const link = join(this.home, "config", "skills");
      try { if (lstatSync(link).isSymbolicLink() && readlinkSync(link) !== SKILLS_DIR) rmSync(link); } catch { /* 不存在 */ }
      if (!existsSync(link)) symlinkSync(SKILLS_DIR, link);
    }
    const appData = join(this.home, "agy");
    mkdirSync(appData, { recursive: true });
    const settingsPath = join(appData, "settings.json");
    let settings = {};
    try { settings = JSON.parse(readFileSync(settingsPath, "utf8")); } catch { settings = {}; }
    const trusted = [...new Set([...(settings.trustedWorkspaces ?? []), this.workspace])];
    writeIfChanged(settingsPath, `${JSON.stringify({ ...settings, toolPermission: "request-review", agentMode: "", trustedWorkspaces: trusted }, null, 2)}\n`);
    mkdirSync(this.workspace, { recursive: true });
  }

  ensureReady() {
    if (this.proc?.alive) return Promise.resolve(this.proc);
    this.starting ??= this.#start().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  async #start() {
    this.#prepareHome();
    await this.mcp.start();
    const argv = [
      this.cfg.agyBin, "acp",
      "--gemini-dir", this.home,
      "--app-data-dir", "agy",
      ...(BUILTIN_TOOLS || this.rp ? [] : ["--agent", AGENT]),
      "--process-per-session",
      "--disable-telemetry",
      "--log-file", join(this.home, "acp.log"),
    ];
    const proc = new AcpProcess({
      argv,
      cwd: this.workspace,
      clientName: "agy-bridge",
      clientVersion: "0.1.0",
      log,
      onExit: (p, error) => this.#onExit(p, error),
    });
    try {
      await proc.start(120_000);
    } catch (error) {
      proc.stop();
      throw mapError(error);
    }
    this.proc = proc;
    log(`agy acp ready (pid ${proc.pid})`);
    return proc;
  }

  #onExit(proc, error) {
    if (this.proc === proc) this.proc = undefined;
    if (!this.disposed) log(`agy acp exited: ${error.message}`);
    for (const conv of this.convs.values()) {
      if (conv.proc !== proc) continue;
      conv.turn?.events.push({ kind: "error", error: new BridgeError("TRANSPORT", `Antigravity ACP process exited: ${error.message}`) });
      this.#remember(conv);
      this.#releaseTenant(conv);
      conv.sessionId = undefined;
      conv.proc = undefined;
      conv.dirty = true;
    }
  }

  async warmup() {
    const proc = await this.ensureReady();
    this.#prepareHome();
    const r = await proc.newSession({ cwd: this.workspace, mcpServers: [] }, { onUpdate() {} }, 120_000);
    this.#observe(r.configOptions, r.models?.availableModels);
    await proc.closeSession(r.sessionId);
  }

  async dispose() {
    this.disposed = true;
    clearInterval(this.sweeper);
    if (this.quotaRefreshTimer) clearInterval(this.quotaRefreshTimer);
    for (const conv of this.convs.values()) {
      conv.turn?.abandon("The bridge is shutting down.");
      this.#remember(conv);
    }
    this.convs.clear();
    this.tenants.clear();
    this.proc?.stop();
    await this.mcp.close();
  }

  // ----- 额度 -----

  /**
   * 当前账号的额度快照（只读 state.json，不发请求）。
   * 消费方据此判断数据新鲜度，不必自己去读 state 文件格式。
   */
  quotaSnapshot() {
    const state = loadState();
    const id = state.currentAccountId ?? null;
    const snapshot = id ? state.quota?.[id] : undefined;
    const at = snapshot?.at ?? null;
    return {
      account: id,
      at,
      ageMs: at ? Date.now() - at : null,
      quota: snapshot ?? null,
    };
  }

  /**
   * 主动刷新额度。默认只刷当前号（一次 agy -p /usage，约 10s）；
   * all=true 刷全部未禁用账号（5 个号约 1 分钟）。
   * 单个账号失败不影响其它账号，结果逐条返回。
   */
  async refreshQuota({ all = false } = {}) {
    const state = loadState();
    const ids = all
      ? listAccounts().filter((a) => !a.disabled).map((a) => a.id)
      : [state.currentAccountId].filter(Boolean);
    const results = [];
    for (const id of ids) {
      try {
        results.push({ id, ok: true, quota: await refreshQuota(id) });
      } catch (error) {
        results.push({ id, ok: false, error: error.message });
      }
    }
    return results;
  }

  /**
   * 后台定时刷新当前号额度。
   * 桥原本只在真正服务过请求后才顺带查一次额度，闲置时 state.quota 会一直停在上次
   * 使用时刻，任何读 state 的看板都只能显示几天前的数字。这里补一个与流量无关的
   * 刷新节奏：空闲时刷新，忙时跳过（有流量时 #onSuccess 已经在刷）。
   */
  startQuotaRefresh(intervalMs) {
    if (!(intervalMs > 0) || this.quotaRefreshTimer) return;
    this.quotaRefreshTimer = setInterval(() => void this.#refreshQuotaWhenIdle(), intervalMs);
    this.quotaRefreshTimer.unref();
  }

  async #refreshQuotaWhenIdle() {
    if (this.disposed || this.quotaRefreshing || this.rotating || !this.#idle()) return;
    const id = await this.#currentAccountId().catch(() => null);
    if (!id) return;
    this.quotaRefreshing = true;
    try {
      await refreshQuota(id);
    } catch (error) {
      log(`background quota refresh failed: ${error.message}`);
    } finally {
      this.quotaRefreshing = false;
    }
  }

  // ----- 模型目录 -----

  #loadCatalog() {
    try {
      const data = JSON.parse(readFileSync(this.catalogPath, "utf8"));
      if (Array.isArray(data.families)) return { families: data.families, observed: false };
    } catch { /* 首次启动没有缓存 */ }
    return { families: [], observed: false };
  }

  #observe(configOptions, availableModels) {
    const option = configOptions?.find((o) => o.id === "model" || o.category === "model");
    if (!option?.options?.length) return;
    const names = new Map((availableModels ?? []).map((m) => [m.modelId, m.name]));
    const families = option.options.map((o) => {
      const name = names.get(o.value) ?? EFFORTS.map((e) => names.get(`${o.value}-${e}`)).find(Boolean) ?? o.name ?? o.value;
      return { id: o.value, name: String(name).replace(/\s*\((Low|Medium|High)\)\s*$/i, "") };
    });
    const changed = JSON.stringify(families) !== JSON.stringify(this.catalog.families);
    this.catalog = { families, observed: true };
    if (changed) {
      try { writeFileSync(this.catalogPath, `${JSON.stringify({ families, updatedAt: new Date().toISOString() }, null, 2)}\n`); } catch { /* 缓存失败不影响使用 */ }
    }
  }

  listModels() {
    return this.catalog.families;
  }

  /**
   * 客户端自带的模型名（Claude Code 的 claude-*、Codex 的 gpt-5*）不是 agy 的模型 id。
   * 认不出来就落到 AGY_BRIDGE_FALLBACK_MODEL / 目录里的第一个模型，而不是 404。
   */
  coerceModel(id) {
    const ids = this.catalog.families.map((f) => f.id);
    const known = (value) => {
      if (ids.includes(value)) return true;
      const m = /^(.*)-(low|medium|high)$/.exec(value);
      return Boolean(m && ids.includes(m[1]));
    };
    if (id && known(id)) return id;
    const fallback = this.cfg.fallbackModel;
    if (fallback && known(fallback)) return fallback;
    return ids[0] ?? id;
  }

  resolveModel(id, requestedEffort) {
    const ids = this.catalog.families.map((f) => f.id);
    let family = id;
    let effort;
    if (!ids.includes(family)) {
      const m = /^(.*)-(low|medium|high)$/.exec(id);
      if (m && ids.includes(m[1])) { family = m[1]; effort = m[2]; }
    }
    if (!family) throw new BridgeError("BAD_REQUEST", "model is required");
    if (this.catalog.observed && !ids.includes(family)) {
      throw new BridgeError("UNKNOWN_MODEL", `Unknown model "${id}". Available: ${ids.join(", ")}`);
    }
    return { family, effort: effort ?? mapEffort(requestedEffort) ?? this.cfg.defaultEffort };
  }


  // ----- 主入口 -----

  async chat(body, out, signal) {
    if (this.rp) {
      try {
        return await this.rp.mutex.run(() => this.#chatSerialized(body, out, signal), { signal });
      } catch (error) {
        if (error?.name === "AbortError") throw new BridgeError("ABORTED", "Request aborted while queued");
        if (error?.code === "RP_QUEUE_FULL") throw new BridgeError("CAPACITY", error.message);
        throw error;
      }
    }
    return this.#chatSerialized(body, out, signal);
  }

  async #chatSerialized(body, out, signal) {
    if (signal?.aborted) throw new BridgeError("ABORTED", "Request aborted while queued");
    const family = familyOf(this.resolveModel(String(body.model ?? ""), body.reasoning_effort).family);
    if (this.rotating) await this.rotating.catch(() => {});
    if (this.autoSwitch) await this.#preflight(family);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.#chatOnce(body, out, signal);
        await this.#onSuccess(family);
        return result;
      } catch (error) {
        // 账号级错误：标记冷却 → 换号重建 → 重试；候选耗尽才把错误抛给 harness
        if (!this.autoSwitch) throw error;
        const verdict = classifyAccountError(error.message);
        if (!verdict) throw error;
        if (this.rotating) {
          // 别的请求已经在换号：等它换完，再用新号重试
          await this.rotating.catch(() => {});
          if (out.committed) throw error;
          continue;
        }
        if (attempt >= this.#poolSize()) throw error;
        const current = await this.#currentAccountId();
        log(`account error (${verdict}): ${String(error.message).slice(0, 160)}`);
        if (current) await this.#markAccount(current, verdict, family);
        const next = pickNext(listAccounts(), loadState(), { family, excludeId: current });
        if (!next) throw error;
        try {
          await this.#rotateTo(next, verdict);
        } catch (rotateError) {
          // 候选号换不过去（刷新令牌失败等）：记到它头上，下一轮换别的
          if (rotateError.kind === "AUTH") {
            mutateState((s) => { s.cooldowns[next.id] = { until: Date.now() + 24 * 3600_000, reason: "auth" }; });
            log(`candidate ${next.email} unusable (${rotateError.message.slice(0, 100)}); trying another`);
            continue;
          }
          throw rotateError;
        }
        if (out.committed) {
          // 已经输出过内容的这条请求救不回来，但号已换好，下一条请求直接可用
          log(`auto-switch: mid-stream failure, now on ${next.email}; this request still fails`);
          throw error;
        }
        log(`auto-switch: now on ${next.email}, retrying request (attempt ${attempt + 1})`);
      }
    }
  }

  /** 没有任何在途请求与挂起工具调用时才算空闲，主动换号只在空闲时做。 */
  #idle() {
    for (const conv of this.convs.values()) {
      if (conv.busy || (conv.turn && conv.turn.pending.size > 0)) return false;
    }
    return true;
  }

  /** 判定结果写入状态：封禁按次数递增冷却；额度读真实重置时间；限流短冷却；登录失效较长冷却。 */
  async #markAccount(id, verdict, family) {
    const now = Date.now();
    if (verdict === "banned") {
      mutateState((s) => {
        const strikes = (s.banStrikes[id] ?? 0) + 1;
        s.banStrikes[id] = strikes;
        s.cooldowns[id] = { until: now + banCooldownMs(strikes), reason: "banned" };
      });
    } else if (verdict === "auth") {
      mutateState((s) => { s.cooldowns[id] = { until: now + 6 * 3600_000, reason: "auth" }; });
    } else if (verdict === "rate") {
      mutateState((s) => { (s.familyCooldowns[id] ??= {})[family] = now + 5 * 60_000; });
    } else if (verdict === "quota") {
      // 用当前号的 /usage 拿真实重置时间；读不到就保守冷却 1 小时
      let until = 0;
      try {
        until = blockedUntil(await refreshQuota(id), family, now);
      } catch (error) {
        log(`quota read after exhaustion failed: ${error.message}`);
      }
      mutateState((s) => { (s.familyCooldowns[id] ??= {})[family] = until > now ? until : now + 3600_000; });
    }
  }

  /** 排他地把登录槽位切到 next。同一时刻只会有一次在进行，其它请求等它结束。 */
  #rotateTo(next, why) {
    if (this.rotating) return this.rotating;
    this.switching = true;
    log(`rotate -> ${next.email} (${why})`);
    this.rotating = (async () => {
      try {
        this.proc?.stop();
        this.proc = undefined;
        await switchTo(next.id);
        mutateState((s) => { s.currentAccountId = next.id; });
        this.currentAccountIdCached = next.id;
        this.lastRotateAt = Date.now();
        await this.ensureReady();
      } finally {
        this.switching = false;
        this.rotating = null;
      }
    })();
    return this.rotating;
  }

  #poolSize() {
    return listAccounts().filter((a) => !a.disabled).length;
  }

  currentAccountIdCached = undefined;

  async #currentAccountId() {
    if (linuxMode) {
      const cur = linuxCurrentAccount();
      if (loadState().currentAccountId !== cur) mutateState((s) => { s.currentAccountId = cur; });
      return cur;
    }
    if (this.currentAccountIdCached !== undefined) return this.currentAccountIdCached;
    let id = loadState().currentAccountId ?? null;
    if (!id) {
      const keychain = await keychainRead();
      const match = keychain?.refreshToken ? findCurrentAccount(keychain.refreshToken) : null;
      id = match?.id ?? null;
      mutateState((s) => { s.currentAccountId = id; });
    }
    this.currentAccountIdCached = id;
    return id;
  }

  /**
   * 请求前检查：当前号对该模型族已经被挡住（额度耗尽或冷却中）且有更好的候选时，先换。
   * 没有候选就继续用当前号；不空闲时不动，免得打断别的在途对话。
   */
  async #preflight(family) {
    if (this.rotating || !this.#idle()) return;
    const current = await this.#currentAccountId();
    if (!current) return;
    const state = loadState();
    if (!accountBlock(current, family, state).blocked) return;
    const next = pickNext(listAccounts(), state, { family, excludeId: current });
    if (!next) return;
    try {
      await this.#rotateTo(next, "preflight: current account is blocked");
    } catch (error) {
      log(`preflight rotate failed: ${error.message}`);
    }
  }

  /**
   * 成功后：清理封禁计数，并安排一次（限频）额度检查。当前号对这个模型族快耗尽且有候选时，
   * 在空闲时主动换号，不等擞墙。检查在后台进行，不延迟本次响应。
   */
  async #onSuccess(family) {
    const id = await this.#currentAccountId();
    if (!id) return;
    const state = loadState();
    if (state.banStrikes?.[id]) mutateState((s) => { delete s.banStrikes[id]; });
    if (this.autoSwitch && !linuxMode) this.#scheduleQuotaCheck(family);
  }

  #scheduleQuotaCheck(family) {
    const wait = this.lastQuotaCheck + 60_000 - Date.now();
    if (wait > 0) {
      if (!this.quotaTimer) {
        this.quotaTimer = setTimeout(() => { this.quotaTimer = null; this.#scheduleQuotaCheck(family); }, wait + 50);
        this.quotaTimer.unref();
      }
      return;
    }
    if (this.quotaChecking) return;
    this.quotaChecking = true;
    this.lastQuotaCheck = Date.now();
    void (async () => {
      try {
        const id = await this.#currentAccountId();
        if (!id) return;
        const snapshot = await refreshQuota(id);
        const until = blockedUntil(snapshot, family, Date.now());
        if (until <= Date.now()) return;
        if (!this.#idle() || this.rotating || Date.now() - this.lastRotateAt < 120_000) return;
        const next = pickNext(listAccounts(), loadState(), { family, excludeId: id });
        if (!next) return;
        log(`quota low on current account for ${family} (until ${new Date(until).toISOString()}); moving to ${next.email}`);
        await this.#rotateTo(next, "proactive: quota low");
      } catch (error) {
        log(`quota check failed: ${error.message}`);
      } finally {
        this.quotaChecking = false;
      }
    })();
  }

  async #chatOnce(body, out, signal) {
    this.stats.requests += 1;
    const { family, effort } = this.resolveModel(String(body.model ?? ""), body.reasoning_effort);
    const { system, messages } = normalizeMessages(body.messages);
    if (!messages.length) throw new BridgeError("BAD_REQUEST", "messages must contain at least one non-system message");
    const tools = normalizeTools(body.tools);
    const toolsHash = sha1(JSON.stringify(tools));
    const sysHash = sha1(system);
    const fps = messages.map(fingerprint);
    const job = currentJob();
    setPhase(job, "connecting");
    const proc = await this.ensureReady();

    // 酒馆总结插件联动：命中总结请求时，仅当存在 sysHash/toolsHash/完整历史前缀精确归属的主会话才跑 /compact；
    // 否则走独立文件流总结会话（绝不误压别的角色卡，也不消费 adopt/append/rewind）。
    const summaryInfo = this.rp ? detectSummaryRequest(system, messages) : { isSummary: false, directive: "" };
    if (this.rp && summaryInfo.isSummary && summaryInfo.directive && summaryInfo.directive.length <= RP_MAX_COMPACT_DIRECTIVE_CHARS) {
      const compacted = await this.#trySummaryCompact(summaryInfo.directive, sysHash, toolsHash, fps, family, effort, job, out, signal, proc);
      if (compacted) return;
    }

    // 清理过期的 adopt 登记（默认 10 分钟有效）
    if (this.pendingAdopt && Date.now() - this.pendingAdopt.at > 10 * 60_000) {
      this.pendingAdopt = null;
    }

    let conv;
    let mode;
    let input;
    const resumable = this.#findResume(messages);
    if (resumable) {
      conv = resumable;
      conv.busy = true;
      if (conv.sysHash === sysHash && conv.proc === proc && isPrefix(conv.fps, fps) && this.#deliver(conv, messages, proc)) {
        mode = "resume";
      } else {
        this.#dropTurn(conv, "The conversation history changed; the harness restarted this turn.");
        mode = "rebuild";
      }
    } else if (this.rp && summaryInfo.isSummary) {
      // 未命中主会话 /compact 的总结请求，直接走独立临时总结会话，不干扰主会话和 adopt 登记
      conv = this.#newConv();
      conv.busy = true;
      conv.rpSummary = true;
      mode = "rebuild";
    } else if (this.rp && tools.length === 0 && this.pendingAdopt) {
      if (this.pendingAdopt.fresh) {
        this.pendingAdopt = null;
        conv = this.#slotForRebuild(fps, sysHash);
        conv.busy = true;
        mode = "rebuild";
        log(`session ${conv.tag} forced fresh agy takeover of existing SillyTavern chat`);
      } else {
        const adopted = await this.#consumeAdopted(sysHash, toolsHash, proc);
        if (adopted) {
          conv = adopted;
          mode = "adopt";
        }
      }
    }
    if (!conv) {
      const append = this.#findAppend(messages, fps, sysHash, toolsHash, proc);
      if (append) {
        conv = append.conv;
        conv.busy = true;
        mode = "append";
        input = append.rest;
      } else {
        const resumed = await this.#resumeHibernated(messages, fps, sysHash, toolsHash, tools, proc);
        if (resumed) {
          conv = resumed.conv;
          mode = resumed.mode;
          input = resumed.rest;
        } else {
          const rewound = this.rp && tools.length === 0
            ? await this.#tryRewind(messages, fps, sysHash, toolsHash, proc)
            : undefined;
          if (rewound) {
            conv = rewound.conv;
            mode = "rewind";
            input = rewound.rest;
          } else {
            conv = this.#slotForRebuild(fps, sysHash);
            conv.busy = true;
            mode = "rebuild";
          }
        }
      }
    }

    conv.activity = job;
    setMode(job, mode, conv.tag);
    let rpInput = null;
    let succeeded = false;
    try {
      conv.lastUsed = Date.now();
      conv.effort = effort;
      if (mode === "resume") {
        this.stats.resumes += 1;
      } else {
        if (mode === "rebuild") {
          if (conv.turn) this.#dropTurn(conv, "Superseded by a newer request.");
          this.#reset(conv);
          conv.sysHash = sysHash;
          conv.toolsHash = toolsHash;
          conv.tools = tools;
          conv.toolNames = new Set(tools.map((t) => t.name));
          setPhase(job, "opening");
          await this.#open(conv, system, tools, proc);
          this.stats.rebuilds += 1;
        } else if (mode === "adopt") {
          this.stats.adopts += 1;
        } else if (mode === "rewind") {
          this.stats.rewinds += 1;
        } else {
          // 续写前检查会话 .db 是否被终端本体页面（如 /compact 或单独发消息）改过，改过则热接回最新状态
          if (this.rp) await this.#syncExternalDbChange(conv, proc);
          // 续写前顺手 fork 一份零内存检查点，后续 swipe/改最后一句可直接回退分支
          if (this.rp && mode === "append") await this.#saveCheckpoint(conv, proc);
          this.stats.appends += 1;
        }
        setPhase(job, "selecting", family);
        await this.#select(conv, proc, family, effort);
        let blocks;
        if (mode === "reconnect") {
          // 重启前挂起的工具结果：MCP 调用已经随旧进程消失，只能作为新输入交回同一会话
          const transcript = renderTranscript(input);
          blocks = [{ type: "text", text: `${transcript}\n\nContinue the task with these tool results.` }];
        } else if (mode === "rebuild" || mode === "adopt") {
          let cut = messages.length;
          while (cut > 0 && (messages[cut - 1].role === "user" || messages[cut - 1].role === "system")) cut--;
          blocks = replayBlocks(messages.slice(0, cut), messages.slice(cut), this.rp ? RP_MAX_INPUT_BYTES : REPLAY_BUDGET_BYTES);
          if (CLIENT_SYSTEM_IN_USER && system) {
            blocks.unshift({ type: "text", text: `<client_system_prompt>\n${system}\n</client_system_prompt>\n\n` });
          }
        } else {
          blocks = inputBlocks(input);
        }
        conv.turn = new Turn();
        if (this.rp) {
          const { text, images } = splitBlocksForRp(blocks);
          this.rp.clearOutput();
          rpInput = this.rp.writeInput(text);
          blocks = summaryInfo.isSummary
            ? this.rp.buildSummaryPromptBlocks(rpInput, images, text)
            : this.rp.buildPromptBlocks(rpInput, images, { isNewSession: mode === "rebuild" || mode === "adopt" });
          conv.turn.rpMode = true;
          conv.turn.rpInputPath = rpInput.path;
        }
        conv.usageCursor = peekMaxStepIdx(this.#db(conv));
        this.#startPrompt(conv, proc, blocks);
      }
      log(`chat ${conv.tag} ${mode} model=${family}/${effort} msgs=${messages.length} tools=${tools.length}${rpInput ? ` rp=${rpInput.filename}(${rpInput.bytes}B)` : ""}`);
      setPhase(job, "waiting", `${family}/${effort}`);
      await this.#pump(conv, out, signal, fps);
      conv.dbStamp = this.#dbStamp(conv.sessionId);
      succeeded = true;
    } catch (error) {
      conv.dirty = true;
      this.stats.errors += 1;
      throw error;
    } finally {
      if (this.rp) {
        if (rpInput) {
          try { this.rp.deleteInput(rpInput.path); } catch (e) { log(`rp cleanup deleteInput failed: ${e.message}`); }
        }
        if (!succeeded) {
          try { this.rp.clearOutput(); } catch (e) { log(`rp cleanup clearOutput failed: ${e.message}`); }
        }
      }
      conv.busy = false;
      conv.lastUsed = Date.now();
      if (conv.rpSummary && conv.sessionId) {
        try { (await import("node:fs")).appendFileSync(`${process.env.HOME}/.cache/agy-bridge/summary-sessions.txt`, `${conv.sessionId}\n`); } catch { /* ignore */ }
      }
      if (!conv.sessionId && !conv.turn && this.convs.get(conv.key) === conv) this.convs.delete(conv.key);
    }
  }

  // ----- 会话匹配 -----

  #findResume(messages) {
    for (const conv of this.convs.values()) {
      const turn = conv.turn;
      if (conv.busy || !turn || turn.pending.size === 0) continue;
      if (messages.some((m) => m.role === "tool" && turn.pending.has(m.toolCallId))) return conv;
    }
    return undefined;
  }

  /**
   * 休眠会话接回。要求系统提示、工具声明、历史前缀都对得上，且当时的 MCP 端点仍然可达；
   * 任何一条不满足就返回 undefined，由调用方退回重建。
   */
  async #resumeHibernated(messages, fps, sysHash, toolsHash, tools, proc) {
    const live = new Set([...this.convs.values()].map((c) => c.sessionId).filter(Boolean));
    let best;
    for (const [key, record] of Object.entries(this.hibernated)) {
      if (this.claimingHibernated.has(key) || live.has(record.sessionId)) continue;
      if (record.sysHash !== sysHash || record.toolsHash !== toolsHash) continue;
      if (!isPrefix(record.fps, fps)) continue;
      if (tools.length > 0 && (record.mcpPort !== this.mcp.boundPort || !record.tenantKey || !record.tenantSecret)) continue;
      const rest = messages.slice(record.fps.length);
      if (!rest.length || !rest.every((m) => m.role === "user" || m.role === "system" || m.role === "tool")) continue;
      if (!best || record.fps.length > best.record.fps.length) best = { key, record, rest };
    }
    if (!best) return undefined;
    const { key, record, rest } = best;
    // 先在内存中占位，resume 成功后再从账本删除；失败时保留记录供后续重试
    this.claimingHibernated.add(key);
    const conv = this.#newConv();
    conv.busy = true;
    try {
      if (tools.length > 0) {
        conv.tenantKey = record.tenantKey;
        conv.tenantSecret = record.tenantSecret;
        this.tenants.set(conv.tenantKey, conv);
      }
      const mcpServers = tools.length > 0
        ? [{ type: "http", name: MCP_SERVER, url: `${this.mcp.url}/${conv.tenantKey}`, headers: [{ name: "Authorization", value: `Bearer ${conv.tenantSecret}` }] }]
        : [];
      const r = await proc.resumeSession(record.sessionId, this.#listener(conv), { mcpServers });
      delete this.hibernated[key];
      saveSessions(this.hibernated);
      conv.sessionId = r?.sessionId ?? record.sessionId;
      conv.proc = proc;
      conv.sysHash = sysHash;
      conv.toolsHash = toolsHash;
      conv.tools = tools;
      conv.toolNames = new Set(tools.map((t) => t.name));
      conv.fps = record.fps;
      conv.checkpoints = Array.isArray(record.checkpoints) ? record.checkpoints.slice(-RP_MAX_CHECKPOINTS) : [];
      conv.dbStamp = this.#dbStamp(conv.sessionId);
      conv.configOptions = r?.configOptions ?? [];
      this.#observe(r?.configOptions, r?.models?.availableModels);
      this.stats.reconnects += 1;
      log(`session ${conv.tag} resumed (${String(record.sessionId).slice(0, 8)}, ${record.fps.length} messages, ${tools.length} tools)`);
      return { conv, rest, mode: rest.some((m) => m.role === "tool") ? "reconnect" : "append" };
    } catch (error) {
      log(`session resume failed (${String(record.sessionId).slice(0, 8)}): ${error.message}; rebuilding`);
      this.#releaseTenant(conv);
      conv.busy = false;
      this.convs.delete(conv.key);
      return undefined;
    } finally {
      this.claimingHibernated.delete(key);
    }
  }

  /** 把会话 id 与指纹记进休眠账本（不存消息原文） */
  #remember(conv) {
    if (conv.rpSummary) return; // Hark 2026-12-05: 摘要会话不进休眠账本
    if (!conv.sessionId || !conv.fps.length) return;
    try {
      rememberSession(this.hibernated, conv.key, {
        sessionId: conv.sessionId,
        sysHash: conv.sysHash,
        toolsHash: conv.toolsHash,
        fps: conv.fps,
        ...(conv.checkpoints?.length ? { checkpoints: conv.checkpoints.slice(-RP_MAX_CHECKPOINTS) } : {}),
        ...(conv.tenantKey ? { tenantKey: conv.tenantKey, tenantSecret: conv.tenantSecret } : {}),
        mcpPort: this.mcp.boundPort,
      });
    } catch (error) {
      // 账本写不进去只影响下次能否接回，不能影响本次响应
      log(`session ledger write failed: ${error.message}`);
    }
  }

  #findAppend(messages, fps, sysHash, toolsHash, proc) {
    let best;
    for (const conv of this.convs.values()) {
      if (conv.busy || conv.dirty || conv.turn || !conv.sessionId || conv.proc !== proc) continue;
      if (conv.sysHash !== sysHash || conv.toolsHash !== toolsHash) continue;
      if (!isPrefix(conv.fps, fps)) continue;
      const rest = messages.slice(conv.fps.length);
      if (!rest.length || !rest.every((m) => m.role === "user" || m.role === "system")) continue;
      if (!best || conv.fps.length > best.conv.fps.length) best = { conv, rest };
    }
    return best;
  }

  /** 只有在“明显是同一段对话”时才复用旧槽位（重试、改写末尾、出错后），否则另开，避免误杀并行的其他对话。 */
  #slotForRebuild(fps, sysHash) {
    let best;
    let bestLen = 0;
    for (const conv of this.convs.values()) {
      if (conv.busy || conv.sysHash !== sysHash) continue;
      const len = commonPrefix(conv.fps, fps);
      const sameThread = len >= 1 && (conv.dirty || conv.turn || len >= conv.fps.length - 2);
      if (sameThread && len > bestLen) { best = conv; bestLen = len; }
    }
    return best ?? this.#newConv();
  }

  #newConv() {
    while (this.convs.size >= this.cfg.maxLiveSessions) {
      const idle = [...this.convs.values()].filter((c) => !c.busy).sort((a, b) => (a.turn ? 1 : 0) - (b.turn ? 1 : 0) || a.lastUsed - b.lastUsed);
      const victim = idle[0];
      if (!victim) throw new BridgeError("CAPACITY", `All ${this.cfg.maxLiveSessions} Antigravity sessions are busy; retry shortly`);
      this.#dropTurn(victim, "Session evicted to make room for another conversation.");
      this.#reset(victim);
      this.convs.delete(victim.key);
    }
    const conv = {
      key: randomBytes(6).toString("hex"),
      tag: randomBytes(3).toString("hex"),
      sessionId: undefined,
      proc: undefined,
      tenantKey: undefined,
      tenantSecret: undefined,
      sysHash: undefined,
      toolsHash: undefined,
      tools: [],
      toolNames: new Set(),
      configOptions: [],
      fps: [],
      checkpoints: [],
      dbStamp: "",
      effort: undefined,
      turn: undefined,
      dirty: false,
      busy: false,
      usageCursor: -1,
      lastUsed: Date.now(),
    };
    this.convs.set(conv.key, conv);
    return conv;
  }

  // ----- 会话生命周期 -----

  async #open(conv, system, tools, proc) {
    const attach = tools.length > 0;
    if (attach) {
      conv.tenantKey = randomBytes(16).toString("hex");
      conv.tenantSecret = randomBytes(24).toString("hex");
      this.tenants.set(conv.tenantKey, conv);
    }
    const mcpServers = attach
      ? [{ type: "http", name: MCP_SERVER, url: `${this.mcp.url}/${conv.tenantKey}`, headers: [{ name: "Authorization", value: `Bearer ${conv.tenantSecret}` }] }]
      : [];
    try {
      const appendPrompt = this.rp
        ? this.rp.sessionPreamble(CLIENT_SYSTEM_IN_USER ? "" : system, { summary: !!conv.rpSummary })
        : sessionPreamble(CLIENT_SYSTEM_IN_USER ? CLIENT_SYSTEM_NOTE : system, attach);
      const r = await proc.newSession({
        cwd: this.workspace,
        mcpServers,
        _meta: { antigravity: { systemPrompt: { append: appendPrompt } } },
      }, this.#listener(conv), 120_000);
      conv.sessionId = r.sessionId;
      conv.proc = proc;
      conv.dbStamp = this.#dbStamp(conv.sessionId);
      conv.configOptions = r.configOptions ?? [];
      this.#observe(r.configOptions, r.models?.availableModels);
    } catch (error) {
      this.#releaseTenant(conv);
      throw mapError(error);
    }
  }

  /** 新会话与 resume 共用同一套通知/权限回调 */
  #listener(conv) {
    return {
      onUpdate: (update) => {
        if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
          conv.configOptions = update.configOptions;
          this.#observe(update.configOptions);
        }
        try { activityUpdate(conv.activity, update); } catch {}
        conv.turn?.onUpdate(update);
      },
      onPermission: (request) => this.#permission(conv, request),
    };
  }

  async #select(conv, proc, family, effort) {
    const sid = conv.sessionId;
    const modelOpt = conv.configOptions.find((o) => o.id === "model" || o.category === "model");
    if (modelOpt?.options && !modelOpt.options.some((o) => o.value === family)) {
      throw new BridgeError("UNKNOWN_MODEL", `Antigravity does not offer "${family}" to this account; available: ${modelOpt.options.map((o) => o.value).join(", ")}`);
    }
    try {
      if (modelOpt && modelOpt.currentValue !== family) {
        conv.configOptions = await proc.setConfigOption(sid, modelOpt.id, family);
      }
      if (FIXED_EFFORT.test(family)) return;
      const level = conv.configOptions.find((o) => o.id === "thought_level" || o.category === "thought_level");
      if (!level) return;
      const target = nearestEffort(effort, level.options?.map((o) => o.value));
      if (level.currentValue !== target) conv.configOptions = await proc.setConfigOption(sid, level.id, target);
    } catch (error) {
      throw mapError(error);
    }
  }

  #reset(conv) {
    this.#remember(conv);
    if (conv.sessionId && conv.proc) void conv.proc.closeSession(conv.sessionId);
    this.#releaseTenant(conv);
    conv.sessionId = undefined;
    conv.proc = undefined;
    conv.configOptions = [];
    conv.fps = [];
    conv.checkpoints = [];
    conv.dbStamp = "";
    conv.turn = undefined;
    conv.dirty = false;
    conv.usageCursor = -1;
    conv.lastUsage = undefined;
  }

  #dropTurn(conv, reason) {
    const turn = conv.turn;
    if (!turn) return;
    if (!turn.finished && conv.sessionId) conv.proc?.cancel(conv.sessionId);
    turn.abandon(reason);
    conv.turn = undefined;
    conv.dirty = true;
  }

  #releaseTenant(conv) {
    if (conv.tenantKey) this.tenants.delete(conv.tenantKey);
    conv.tenantKey = undefined;
    conv.tenantSecret = undefined;
  }

  #db(conv) {
    return join(this.home, "agy", "conversations", `${conv.sessionId}.db`);
  }

  #dbStamp(sessionId) {
    if (!sessionId) return "";
    const base = join(this.home, "agy", "conversations", `${sessionId}.db`);
    const part = (p) => {
      try {
        const st = statSync(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "";
      }
    };
    const main = part(base);
    const wal = part(`${base}-wal`);
    return main || wal ? `${main}|${wal}` : "";
  }

  #removeCheckpointDb(sessionId) {
    if (!sessionId || !/^[0-9a-f-]+$/i.test(sessionId)) return;
    // 确认该 sessionId 不再被任何活会话、休眠记录或检查点引用后再清理文件
    for (const c of this.convs.values()) {
      if (c.sessionId === sessionId || (c.checkpoints ?? []).some((x) => x.sessionId === sessionId)) return;
    }
    for (const rec of Object.values(this.hibernated)) {
      if (rec.sessionId === sessionId || (rec.checkpoints ?? []).some((x) => x.sessionId === sessionId)) return;
    }
    const base = join(this.home, "agy", "conversations", `${sessionId}.db`);
    for (const f of [base, `${base}-wal`, `${base}-shm`]) {
      try { rmSync(f, { force: true }); } catch { /* ignore */ }
    }
  }

  /** 若终端本体页面（如 /compact 或终端发消息）修改了会话 .db，先关旧 worker 再 resume 热接回最新状态 */
  async #syncExternalDbChange(conv, proc) {
    if (!conv?.sessionId || conv.proc !== proc) return;
    const cur = this.#dbStamp(conv.sessionId);
    if (!conv.dbStamp || !cur || cur === conv.dbStamp) return;
    const sid = conv.sessionId;
    log(`session ${conv.tag} db modified externally (terminal /compact or chat); reloading via resume`);
    try { await proc.closeSession(sid); } catch { /* ignore */ }
    const mcpServers = conv.tools.length > 0 && conv.tenantKey && conv.tenantSecret
      ? [{ type: "http", name: MCP_SERVER, url: `${this.mcp.url}/${conv.tenantKey}`, headers: [{ name: "Authorization", value: `Bearer ${conv.tenantSecret}` }] }]
      : [];
    const r = await proc.resumeSession(sid, this.#listener(conv), { mcpServers });
    conv.sessionId = r?.sessionId ?? sid;
    conv.configOptions = r?.configOptions ?? conv.configOptions;
    conv.dbStamp = this.#dbStamp(conv.sessionId);
    this.#observe(r?.configOptions, r?.models?.availableModels);
  }

  #recordCheckpoint(conv, sessionId, fps) {
    const dropped = (conv.checkpoints ?? []).filter((c) => c.fps.length === fps.length);
    conv.checkpoints = (conv.checkpoints ?? []).filter((c) => c.fps.length !== fps.length);
    conv.checkpoints.push({ sessionId, fps: [...fps] });
    if (conv.checkpoints.length > RP_MAX_CHECKPOINTS) {
      dropped.push(...conv.checkpoints.slice(0, conv.checkpoints.length - RP_MAX_CHECKPOINTS));
      conv.checkpoints = conv.checkpoints.slice(-RP_MAX_CHECKPOINTS);
    }
    for (const d of dropped) this.#removeCheckpointDb(d.sessionId);
  }

  /** RP 续写前顺手 fork 一份检查点并立刻 close（0 内存），供 swipe / 改最后一句等效 rewind */
  async #saveCheckpoint(conv, proc) {
    if (!conv.sessionId || !conv.fps.length) return;
    try {
      const f = await proc.forkSession(conv.sessionId, { cwd: this.workspace, mcpServers: [] });
      if (f?.sessionId) {
        try { await proc.closeSession(f.sessionId); } catch { /* ignore */ }
        this.#recordCheckpoint(conv, f.sessionId, conv.fps);
      }
    } catch (error) {
      log(`checkpoint fork skipped on ${conv.tag}: ${error.message}`);
    }
  }

  /** 在活会话和休眠账本的检查点里寻找最长可回退前缀（swipe 重刷 / 改末尾 / 删近几楼） */
  async #tryRewind(messages, fps, sysHash, toolsHash, proc) {
    let best = null;
    for (const conv of this.convs.values()) {
      if (conv.busy || conv.sysHash !== sysHash || conv.toolsHash !== toolsHash) continue;
      for (const cp of conv.checkpoints ?? []) {
        if (!Array.isArray(cp?.fps) || !cp.sessionId || !isPrefix(cp.fps, fps)) continue;
        const rest = messages.slice(cp.fps.length);
        if (!rest.length || !rest.every((m) => m.role === "user" || m.role === "system")) continue;
        if (!best || cp.fps.length > best.cp.fps.length) best = { source: "live", conv, cp, rest };
      }
    }
    for (const [key, record] of Object.entries(this.hibernated)) {
      if (record.sysHash !== sysHash || record.toolsHash !== toolsHash) continue;
      for (const cp of record.checkpoints ?? []) {
        if (!Array.isArray(cp?.fps) || !cp.sessionId || !isPrefix(cp.fps, fps)) continue;
        const rest = messages.slice(cp.fps.length);
        if (!rest.length || !rest.every((m) => m.role === "user" || m.role === "system")) continue;
        if (!best || cp.fps.length > best.cp.fps.length) best = { source: "hibernated", key, record, cp, rest };
      }
    }
    if (!best) return undefined;

    const { cp, rest } = best;
    const conv = best.source === "live" ? best.conv : this.#newConv();
    conv.busy = true;
    try {
      const r = await proc.resumeSession(cp.sessionId, this.#listener(conv), { mcpServers: [] });
      const activeSid = r?.sessionId ?? cp.sessionId;
      // 仅在 resume 成功后才提交休眠账本删除，失败时原休眠记录完好无损
      if (best.source === "hibernated") {
        delete this.hibernated[best.key];
        saveSessions(this.hibernated);
      }
      // 立刻再 fork 一份新副本放回检查点，保证连续 swipe 多次每次都能命中检查点
      let replacementSid = null;
      try {
        const copy = await proc.forkSession(activeSid, { cwd: this.workspace, mcpServers: [] });
        if (copy?.sessionId) {
          try { await proc.closeSession(copy.sessionId); } catch { /* ignore */ }
          replacementSid = copy.sessionId;
        }
      } catch (e) {
        log(`rewind re-fork skipped: ${e.message}`);
      }
      if (best.source === "live" && conv.sessionId && conv.proc && conv.sessionId !== activeSid) {
        try { await conv.proc.closeSession(conv.sessionId); } catch { /* ignore */ }
      }
      const prevCps = best.source === "live" ? (conv.checkpoints ?? []) : (best.record.checkpoints ?? []);
      const discardedCps = prevCps.filter((c) => c.fps.length >= cp.fps.length && c.sessionId !== activeSid);
      conv.checkpoints = prevCps
        .filter((c) => c.fps.length < cp.fps.length)
        .concat(replacementSid ? [{ sessionId: replacementSid, fps: [...cp.fps] }] : []);
      conv.sessionId = activeSid;
      conv.proc = proc;
      conv.sysHash = sysHash;
      conv.toolsHash = toolsHash;
      conv.tools = [];
      conv.toolNames = new Set();
      conv.fps = [...cp.fps];
      conv.dirty = false;
      conv.turn = undefined;
      conv.dbStamp = this.#dbStamp(activeSid);
      conv.configOptions = r?.configOptions ?? [];
      this.#observe(r?.configOptions, r?.models?.availableModels);
      for (const d of discardedCps) this.#removeCheckpointDb(d.sessionId);
      log(`session ${conv.tag} rewound to checkpoint (${String(activeSid).slice(0, 8)}, ${cp.fps.length} msgs)`);
      return { conv, rest };
    } catch (error) {
      log(`checkpoint rewind failed (${String(cp.sessionId).slice(0, 8)}): ${error.message}; falling back to rebuild`);
      conv.busy = false;
      if (best.source === "hibernated") this.convs.delete(conv.key);
      return undefined;
    }
  }

  /** 供终端 agy-bridge-ui 在用户手动 /new 或请求全新接管后登记，下一次酒馆老对话直接交给新 agy 接管 */
  adoptSession(sessionId, { fresh = false } = {}) {
    if (fresh) {
      this.pendingAdopt = { fresh: true, sessionId: null, at: Date.now() };
      log(`registered fresh agy takeover for next SillyTavern request`);
      return { ok: true, fresh: true, pendingAdopt: null };
    }
    const sid = String(sessionId ?? "").trim();
    if (!sid || !/^[0-9a-f-]{8,64}$/i.test(sid)) {
      throw new BridgeError("BAD_REQUEST", "invalid sessionId for adopt");
    }
    const dbPath = join(this.home, "agy", "conversations", `${sid}.db`);
    if (!existsSync(dbPath)) {
      throw new BridgeError("BAD_REQUEST", `conversation db not found for sessionId ${sid}`);
    }
    this.pendingAdopt = { fresh: false, sessionId: sid, at: Date.now() };
    log(`registered terminal /new session for next SillyTavern takeover: ${sid.slice(0, 8)}`);
    return { ok: true, fresh: false, pendingAdopt: sid };
  }

  async #consumeAdopted(sysHash, toolsHash, proc) {
    const pending = this.pendingAdopt;
    if (!pending || pending.fresh) return undefined;
    const conv = this.#newConv();
    conv.busy = true;
    try {
      const r = await proc.resumeSession(pending.sessionId, this.#listener(conv), { mcpServers: [] });
      // 仅在 resume 成功后才消费登记
      if (this.pendingAdopt?.sessionId === pending.sessionId) this.pendingAdopt = null;
      conv.sessionId = r?.sessionId ?? pending.sessionId;
      conv.proc = proc;
      conv.sysHash = sysHash;
      conv.toolsHash = toolsHash;
      conv.tools = [];
      conv.toolNames = new Set();
      conv.fps = [];
      conv.checkpoints = [];
      conv.dirty = false;
      conv.turn = undefined;
      conv.dbStamp = this.#dbStamp(conv.sessionId);
      conv.configOptions = r?.configOptions ?? [];
      this.#observe(r?.configOptions, r?.models?.availableModels);
      log(`session ${conv.tag} adopted manual terminal conversation (${String(conv.sessionId).slice(0, 8)})`);
      return conv;
    } catch (error) {
      log(`adopt session failed (${String(pending.sessionId).slice(0, 8)}): ${error.message}; falling back`);
      conv.busy = false;
      this.convs.delete(conv.key);
      return undefined;
    }
  }

  /** 供终端 agy-bridge-ui 打开前调用：在 RP 互斥锁内将空闲活会话写入休眠账本并关闭 worker，防止竞态与 .db 抢锁 */
  async parkIdleSessions() {
    const execPark = async () => {
      let parked = 0;
      let busy = 0;
      let latestSessionId = null;
      let latestAt = 0;
      for (const conv of [...this.convs.values()]) {
        if (conv.rpSummary) continue; // Hark 2026-12-05: 摘要会话不算主对话、不算忙
        if (conv.sessionId && conv.lastUsed > latestAt) {
          latestAt = conv.lastUsed;
          latestSessionId = conv.sessionId;
        }
        if (conv.busy || (conv.turn && conv.turn.pending.size > 0)) {
          busy += 1;
          continue;
        }
        // 在 await closeSession 之前先占住 busy，防止并发请求或重复 park 领取同一会话
        conv.busy = true;
        try {
          this.#remember(conv);
          if (conv.sessionId && conv.proc) {
            await conv.proc.closeSession(conv.sessionId, { strict: true });
          }
          this.#releaseTenant(conv);
          this.convs.delete(conv.key);
          parked += 1;
        } catch (error) {
          log(`park closeSession failed on ${conv.tag}: ${error.message}`);
          conv.busy = false;
        }
      }
      if (!latestSessionId) {
        const newest = Object.values(this.hibernated).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
        if (newest?.sessionId) latestSessionId = newest.sessionId;
      }
      if (parked > 0) log(`parked ${parked} idle session(s) for terminal TUI (busy=${busy})`);
      return { parked, busy, latestSessionId };
    };
    return this.rp ? this.rp.mutex.run(execPark) : execPark();
  }

  /** 供 sy 菜单调用：在 RP 互斥锁内原子清理 output.md 与残留 tmp/，避免与活跃轮次竞态 */
  async cleanRpWorkspace() {
    if (!this.rp) return { ok: false, reason: "rp mode not enabled" };
    if (!this.#idle()) throw new BridgeError("CAPACITY", "RP bridge has an active turn; clean skipped");
    return this.rp.mutex.run(() => {
      if (!this.#idle()) throw new BridgeError("CAPACITY", "RP bridge has an active turn; clean skipped");
      const removedTmp = this.rp.cleanAll();
      return { ok: true, dir: this.rp.dir, removedTmp };
    });
  }

  /** 查找承接酒馆总结插件 /compact 的主 RP 会话：严格校验 sysHash、toolsHash 与完整前缀归属，绝不跨会话误压 */
  async #findSummaryTarget(sysHash, toolsHash, fps, proc) {
    let best = null;
    for (const conv of this.convs.values()) {
      if (conv.busy || conv.dirty || conv.turn || !conv.sessionId || conv.proc !== proc) continue;
      if (conv.sysHash !== sysHash || conv.toolsHash !== toolsHash) continue;
      if (!conv.fps.length || !isPrefix(conv.fps, fps)) continue;
      const score = conv.fps.length;
      if (!best || score > best.score || (score === best.score && conv.lastUsed > best.at)) {
        best = { source: "live", conv, score, at: conv.lastUsed };
      }
    }
    for (const [key, record] of Object.entries(this.hibernated)) {
      if (this.claimingHibernated.has(key)) continue;
      if (record.sysHash !== sysHash || record.toolsHash !== toolsHash) continue;
      if (!record.fps?.length || !isPrefix(record.fps, fps)) continue;
      const score = record.fps.length;
      const at = record.updatedAt ?? 0;
      if (!best || score > best.score || (score === best.score && at > best.at)) {
        best = { source: "hibernated", key, record, score, at };
      }
    }
    if (!best) return undefined;
    if (best.source === "live") {
      best.conv.busy = true;
      return best.conv;
    }
    const { key, record } = best;
    this.claimingHibernated.add(key);
    const conv = this.#newConv();
    conv.busy = true;
    try {
      const r = await proc.resumeSession(record.sessionId, this.#listener(conv), { mcpServers: [] });
      delete this.hibernated[key];
      saveSessions(this.hibernated);
      conv.sessionId = r?.sessionId ?? record.sessionId;
      conv.proc = proc;
      conv.sysHash = record.sysHash;
      conv.toolsHash = record.toolsHash;
      conv.tools = [];
      conv.toolNames = new Set();
      conv.fps = record.fps ?? [];
      conv.checkpoints = Array.isArray(record.checkpoints) ? record.checkpoints.slice(-RP_MAX_CHECKPOINTS) : [];
      conv.dbStamp = this.#dbStamp(conv.sessionId);
      conv.configOptions = r?.configOptions ?? [];
      this.#observe(r?.configOptions, r?.models?.availableModels);
      return conv;
    } catch (error) {
      log(`summary target resume failed: ${error.message}`);
      conv.busy = false;
      this.convs.delete(conv.key);
      return undefined;
    } finally {
      this.claimingHibernated.delete(key);
    }
  }

  /** 酒馆总结插件联动：直接在归属明确的主 RP 会话执行 /compact <总结提示词>，不改变主会话 fps */
  async #trySummaryCompact(directive, sysHash, toolsHash, fps, family, effort, job, out, signal, proc) {
    const conv = await this.#findSummaryTarget(sysHash, toolsHash, fps, proc);
    if (!conv) return false;
    conv.activity = job;
    setMode(job, "compact", conv.tag);
    try {
      conv.lastUsed = Date.now();
      conv.effort = effort;
      await this.#syncExternalDbChange(conv, proc);
      setPhase(job, "selecting", family);
      await this.#select(conv, proc, family, effort);
      conv.turn = new Turn();
      conv.turn.rpSummaryCompact = true;
      if (this.rp) {
        try { this.rp.clearOutput(); } catch { /* ignore */ }
      }
      conv.usageCursor = peekMaxStepIdx(this.#db(conv));
      const compactPrompt = `/compact ${directive}\n\n[Bridge Override: This is a /compact summary request for SillyTavern's memory plugin. Do NOT use tools, do NOT write to output.md, and do NOT reply "OK". Output ONLY the complete summary text directly in your reply.]`;
      this.#startPrompt(conv, proc, [{ type: "text", text: compactPrompt }]);
      log(`chat ${conv.tag} compact (summary plugin) model=${family}/${effort} directive=${directive.length}c`);
      setPhase(job, "waiting", `${family}/${effort}`);
      await this.#pump(conv, out, signal, conv.fps, { preserveFps: true });
      if (this.rp) {
        try { this.rp.clearOutput(); } catch { /* ignore */ }
      }
      conv.dbStamp = this.#dbStamp(conv.sessionId);
      this.stats.compacts += 1;
      return true;
    } catch (error) {
      if (conv.turn) this.#dropTurn(conv, "Summary /compact failed; falling back.");
      if (out.committed || signal?.aborted) {
        conv.dirty = true;
        this.stats.errors += 1;
        throw error;
      }
      log(`summary /compact fallback to file-IO summary (${error.message})`);
      return false;
    } finally {
      conv.busy = false;
      conv.lastUsed = Date.now();
      if (!conv.sessionId && !conv.turn && this.convs.get(conv.key) === conv) this.convs.delete(conv.key);
    }
  }

  #sweep() {
    const now = Date.now();
    for (const conv of [...this.convs.values()]) {
      if (conv.busy) continue;
      const idleMs = now - conv.lastUsed;
      const ttl = conv.turn ? this.cfg.parkedTtlMs : this.cfg.idleTtlMs;
      if (idleMs > ttl) {
        this.#dropTurn(conv, "The harness never returned this tool result.");
        this.#reset(conv);
        this.convs.delete(conv.key);
        log(`session ${conv.tag} released after ${Math.round(idleMs / 60000)} min idle`);
      }
    }
  }

  // ----- 一轮生成 -----

  #startPrompt(conv, proc, blocks) {
    const turn = conv.turn;
    proc.prompt(conv.sessionId, blocks).then(
      (result) => turn.events.push({ kind: "done", result }),
      (error) => turn.events.push({ kind: "error", error }),
    );
  }

  /** 把宿主带回的工具结果回填给挂起的 MCP 调用；agent 已经自行结束本轮时，把结果作为新输入续上。 */
  #deliver(conv, messages, proc) {
    const turn = conv.turn;
    const results = new Map();
    let last = -1;
    messages.forEach((m, i) => {
      if (m.role === "tool" && turn.pending.has(m.toolCallId)) { results.set(m.toolCallId, m); last = Math.max(last, i); }
    });
    if (results.size !== turn.pending.size) return false;
    const extras = messages.slice(last + 1);
    if (extras.some((m) => m.role === "assistant" || m.role === "tool")) return false;
    const extraText = extras.length ? renderTranscript(extras.map((m) => ({ ...m, images: [] }))) : "";
    const extraImages = extras.flatMap((m) => m.images ?? []).filter((i) => i.data);
    const pending = [...turn.pending.values()];
    turn.pending.clear();

    if (turn.finished || !isTurnLive(turn)) {
      const transcript = pending.map((call) => renderMessage(results.get(call.id))).join("\n\n");
      conv.turn = new Turn();
      conv.usageCursor = peekMaxStepIdx(this.#db(conv));
      const blocks = [{ type: "text", text: `${transcript}${extraText ? `\n\n${extraText}` : ""}\n\nContinue the task with these tool results.` }];
      for (const img of extraImages) blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
      this.#startPrompt(conv, proc, blocks);
      return true;
    }
    pending.forEach((call, index) => {
      const m = results.get(call.id);
      const content = [{ type: "text", text: m.text.length ? m.text : "(no output)" }];
      for (const img of m.images) if (img.data) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
      if (index === pending.length - 1) {
        if (extraText) content.push({ type: "text", text: `\n\n${extraText}` });
        // 宿主常把工具读到的图片放在随后的 user 消息里，挂回最后一个结果，模型才看得到
        for (const img of extraImages) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
      }
      call.result.resolve({ content });
    });
    return true;
  }

  async #stepUsage(conv) {
    if (!conv.sessionId) return undefined;
    const db = this.#db(conv);
    let batch = readStepsAfter(db, conv.usageCursor);
    for (let i = 0; !batch && i < 3; i++) {
      await delay(25);
      batch = readStepsAfter(db, conv.usageCursor);
    }
    // agy 把同一响应里的多个工具调用串行执行：后续调用之间没有新的模型步，沿用最近一次的上下文占用
    if (!batch) return conv.lastUsage ? { ...conv.lastUsage, completion: 0, reasoning: 0 } : undefined;
    conv.usageCursor = batch.maxIdx;
    const last = batch.last;
    // 上下文占用取最后一次模型调用的真实输入；输出取整段累计
    conv.lastUsage = {
      prompt: last.inputTokens + last.cachedReadTokens + last.cachedWriteTokens,
      cacheRead: last.cachedReadTokens,
      cacheWrite: last.cachedWriteTokens,
      completion: batch.sum.outputTokens,
      reasoning: batch.sum.thoughtTokens,
    };
    return conv.lastUsage;
  }

  /**
   * 降智只告警不掩盖：记日志、计数、非流式响应带 x-agy-degraded。
   * 社区观察到降智在同一会话里有粘滞性，所以可选地让下一轮重建会话（默认关闭）。
   */
  #noteDegraded(conv, out, turn, usage) {
    const verdict = degradationSignals({
      effort: conv.effort,
      usage,
      decodeMs: turn.firstTextAt ? turn.lastTextAt - turn.firstTextAt : 0,
      textChars: turn.textChars,
    });
    if (!verdict.degraded) return;
    this.stats.degradedTurns += 1;
    for (const signal of verdict.signals) this.degrade.signals[signal] = (this.degrade.signals[signal] ?? 0) + 1;
    this.degrade.lastAt = new Date().toISOString();
    this.degrade.lastSignals = verdict.signals;
    out.degraded = true;
    log(`degraded turn suspected: ${verdict.signals.join(",")} (score ${verdict.score}) on session ${conv.tag}`);
    if (this.cfg.degradeRollover) {
      conv.dirty = true;
      log(`degrade rollover: session ${conv.tag} will be rebuilt on the next request`);
    }
  }

  async #pump(conv, out, signal, reqFps, { preserveFps = false } = {}) {
    const turn = conv.turn;
    const proc = conv.proc;
    const sid = conv.sessionId;
    // 正文计时只用于降智启发式：首段正文到结束，不含首字延迟
    const emitText = (text) => {
      if (!text) return;
      const now = Date.now();
      turn.textChars += text.length;
      if (!turn.firstTextAt) turn.firstTextAt = now;
      turn.lastTextAt = now;
      out.emitText(text);
    };
    for (;;) {
      const ready = await turn.events.wait(signal, this.cfg.keepAliveMs);
      if (signal.aborted) {
        this.#dropTurn(conv, "The harness cancelled this request.");
        this.stats.aborts += 1;
        log(`chat ${conv.tag} aborted by client`);
        return;
      }
      if (!ready) { out.keepalive(); continue; }
      if (turn.events.peek()?.kind !== "text") {
        const held = turn.recoverNoticeHold();
        if (held) {
          if (turn.rpMode) turn.rpChatText += held;
          else { turn.produced = true; emitText(held); }
        }
      }
      const event = turn.events.shift();
      switch (event.kind) {
        case "thought": {
          const flush = turn.flushHeld();
          if (flush) {
            if (turn.rpMode) turn.rpChatText += flush;
            else { turn.produced = true; emitText(flush); }
          }
          turn.thoughtChars += event.text.length;
          out.emitReasoning(event.text);
          break;
        }
        case "hint": {
          if (turn.rpMode) break;
          // 内置工具提示：先放出被扣留的开头，再单独一行输出
          const flush = turn.flushHeld();
          if (flush) emitText(flush);
          turn.holding = false;
          turn.produced = true;
          emitText(`${out.hasText ? "\n" : ""}${event.text}\n`);
          out.leading = true; // 提示行之后的空白也不下发（QQ 分段后会变成纯空白首片）
          break;
        }
        case "text": {
          const held = turn.absorb(event.text);
          if (held === "verdict") break; // 账号级通知，扣住等轮次结束判级
          if (held === "hold") break;
          const text = held?.flush ?? event.text;
          if (turn.rpMode) {
            if (turn.rpChatText.length < RP_MAX_CHAT_FALLBACK_CHARS) {
              turn.rpChatText += text.slice(0, RP_MAX_CHAT_FALLBACK_CHARS - turn.rpChatText.length);
            }
          } else {
            turn.produced = true;
            emitText(text);
          }
          break;
        }
        case "park": {
          const flush = turn.flushHeld();
          if (flush) { turn.produced = true; emitText(flush); }
          turn.produced = true;
          const batch = [event.call];
          // 一次模型响应里的并行调用会在很短时间内相继到达，归并成同一步
          while (await turn.events.wait(signal, this.cfg.parkSettleMs)) {
            const next = turn.events.peek();
            if (next?.kind !== "park") break;
            turn.events.shift();
            batch.push(next.call);
          }
          batch.forEach((call, i) => { turn.pending.set(call.id, call); out.emitToolCall(i, call); });
          turn.toolSteps += 1;
          this.stats.toolCalls += batch.length;
          const usage = await this.#stepUsage(conv);
          conv.fps = [...reqFps, `a:${batch.map((c) => c.id).join(",")}`];
          this.#remember(conv);
          out.finish("tool_calls", usage);
          return;
        }
        case "done": {
          const stop = event.result?.stopReason;
          // 输出全程被扣留且命中账号级文案：agy 把封禁/额度通知伪装成了正常回复
          if (turn.holding && turn.heldText && classifyNotice(turn.heldText)) {
            turn.finished = true;
            conv.turn = undefined;
            conv.dirty = true;
            throw new BridgeError("SERVER", turn.heldText.trim());
          }
          const flush = turn.flushHeld();
          if (flush) {
            if (turn.rpMode) turn.rpChatText += flush;
            else { turn.produced = true; emitText(flush); }
          }
          if (stop === "max_tokens" && turn.continuations < this.cfg.maxContinuations) {
            turn.continuations += 1;
            proc.prompt(sid, [{ type: "text", text: CONTINUE_PROMPT }]).then(
              (result) => turn.events.push({ kind: "done", result }),
              (error) => turn.events.push({ kind: "error", error }),
            );
            break;
          }
          // LUNA 2026-11-19: agy 把慢命令转成后台任务后，模型常说“请稍等”就结束本轮，任务完成后的自动续答没有请求接收，结果丢失。
          // 本轮结束时若还有未完成的后台任务，就追加一条提示让 agent 等任务完成再作答（不结束 HTTP 流）。
          if (stop === "end_turn" && sid && turn.bgWaits < BG_WAIT_MAX && Date.now() - turn.startedAt < BG_WAIT_TOTAL_MS) {
            const running = this.#runningBackgroundTasks(sid);
            if (running.length) {
              turn.bgWaits += 1;
              log(`end_turn with background task(s) still running: ${running.join(",")} -> wait prompt #${turn.bgWaits}`);
              proc.prompt(sid, [{ type: "text", text: BG_WAIT_PROMPT }]).then(
                (result) => turn.events.push({ kind: "done", result }),
                (error) => turn.events.push({ kind: "error", error }),
              );
              break;
            }
          }
          turn.finished = true;
          conv.turn = undefined;
          const usage = (await this.#stepUsage(conv)) ?? usageFromResult(event.result?.usage, turn.toolSteps + turn.continuations + 1);
          if (turn.rpMode && this.rp) {
            try { this.rp.deleteInput(turn.rpInputPath); } catch (e) { log(`rp deleteInput failed: ${e.message}`); }
            const fileText = this.rp.readOutput();
            if (fileText.trim().length > 0) {
              turn.produced = true;
              emitText(fileText);
              // 先成功发给酒馆输出流，再自动清空 output.md，避免发送失败丢失正文
              try { this.rp.clearOutput(); } catch (e) { log(`rp clearOutput failed: ${e.message}`); }
              setOutputChars(conv.activity, fileText.length);
              log(`rp ${conv.tag}: delivered ${fileText.length} chars from output.md and cleared it`);
            } else if (turn.rpChatText.trim().length > 0) {
              turn.produced = true;
              emitText(turn.rpChatText);
              try { this.rp.clearOutput(); } catch (e) { log(`rp clearOutput failed: ${e.message}`); }
              setOutputChars(conv.activity, turn.rpChatText.length);
              log(`rp ${conv.tag}: output.md empty; fell back to chat text (${turn.rpChatText.length} chars)`);
            }
          }
          if (stop === "end_turn" && !turn.produced) {
            conv.dirty = true;
            throw new BridgeError("EMPTY", "Antigravity ended the turn without visible output");
          }
          if (stop !== "end_turn" && stop !== "max_tokens" && stop !== "refusal") {
            conv.dirty = true;
            throw new BridgeError("SERVER", `Antigravity stopped: ${stop}`);
          }
          this.#noteDegraded(conv, out, turn, usage);
          if (!preserveFps) conv.fps = [...reqFps, ...(out.hasText ? ["a:"] : [])];
          this.#remember(conv);
          out.finish(stop === "end_turn" ? "stop" : stop === "max_tokens" ? "length" : "content_filter", usage);
          return;
        }
        case "error":
          // 本地补丁：快速失败时 agy 还在后台重试，取消掉这轮生成
          if (/^agy upstream /.test(String(event.error?.message ?? "")) && sid) { try { proc?.cancel(sid); } catch { /* 进程已退出 */ } }
          turn.finished = true;
          conv.turn = undefined;
          conv.dirty = true;
          throw mapError(event.error);
        default:
          break;
      }
    }
  }

  /** LUNA 2026-11-19: 读 agy 转录，找本会话里仍在跑的后台任务（步骤状态 RUNNING 且还没有 steps/<n>/output.txt） */
  #runningBackgroundTasks(sid) {
    try {
      const base = join(this.home, "agy", "brain", sid, ".system_generated");
      const file = join(base, "logs", "transcript.jsonl");
      if (!existsSync(file)) return [];
      const steps = new Map();
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { const d = JSON.parse(line); if (d && d.step_index != null) steps.set(d.step_index, d); } catch { /* 半行 */ }
      }
      const running = [];
      for (const d of steps.values()) {
        const m = /running as a background task with task id: (\S+)/.exec(String(d.content ?? ""));
        if (d.status === "RUNNING" && m && !existsSync(join(base, "steps", String(d.step_index), "output.txt"))) running.push(m[1]);
      }
      return running;
    } catch (error) {
      log(`background task check failed: ${error.message}`);
      return [];
    }
  }

  // ----- MCP 侧 -----

  #authorize(tenant, token) {
    if (!tenant || !token) return false;
    const secret = this.tenants.get(tenant)?.tenantSecret;
    if (!secret) return false;
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(secret, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async #callTool({ tenantKey, name, args, signal }) {
    const conv = this.tenants.get(tenantKey);
    const turn = conv?.turn;
    const error = (text) => ({ content: [{ type: "text", text }], isError: true });
    if (!conv || !turn || turn.finished) return error("No harness turn is waiting for this tool call.");
    if (name === AWAIT_TOOL_NAME) {
      const call = turn.calls.get(String(args.call_id ?? ""));
      if (!call) return error(`Unknown harness call id ${String(args.call_id ?? "")}.`);
      turn.relaying = false;
      return this.#await(turn, call, signal);
    }
    let target = name;
    let targetArgs = args;
    if (name === CALL_TOOL_NAME) {
      target = String(args.name ?? "").trim();
      if (target.startsWith(PREFIX)) target = target.slice(PREFIX.length);
      targetArgs = isRecord(args.arguments) ? args.arguments : {};
    }
    if (!conv.toolNames.has(target)) return error(`The harness has no tool named ${target}.`);
    const call = turn.park(target, targetArgs);
    return this.#await(turn, call, signal);
  }

  /** agy 对单次 MCP 调用有 180 秒上限：超过 relayAfterMs 先回“仍在运行”，让 agent 调 await 接着等同一个结果 */
  async #await(turn, call, signal) {
    let timer;
    const relay = new Promise((resolve) => { timer = setTimeout(() => resolve("relay"), this.cfg.relayAfterMs); });
    const aborted = new Promise((resolve) => {
      if (signal.aborted) resolve("aborted");
      else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    try {
      const outcome = await Promise.race([call.result.promise, relay, aborted]);
      if (outcome === "relay") {
        call.relays += 1;
        if (call.relays > this.cfg.maxRelays) {
          return { content: [{ type: "text", text: "The harness did not return this tool result in time. Stop now and end your turn, telling the user the tool timed out." }], isError: true };
        }
        turn.relaying = true;
        log(`relay ${call.id} (${call.name}) #${call.relays}: harness still running the tool`);
        return relayNotice(call);
      }
      if (outcome === "aborted") return { content: [{ type: "text", text: "The tool call was cancelled." }], isError: true };
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 只放行发往本桥 MCP、且是本会话声明过的工具；内层没有其它内置工具，
   * 但仍拒绝任何不能确认来源的请求。
   */
  #permission(conv, request) {
    const pick = (kind) => {
      const option = request.options?.find((o) => o.kind === kind);
      return option ? { outcome: "selected", optionId: option.optionId } : undefined;
    };
    const reject = (why) => {
      log(`permission refused (${why})`);
      return pick("reject_once") ?? { outcome: "cancelled" };
    };
    if (request.sessionId !== conv.sessionId) return reject("session mismatch");
    if (this.rp) {
      if (!conv.turn || conv.turn.finished) return reject("rp sandbox: no active turn");
      if (conv.turn.rpSummaryCompact) return reject("rp sandbox: tools disabled during /compact summary");
      const tc0 = request.toolCall ?? {};
      // 仅允许只读当前活跃会话自己的 brain 目录（不暴露其他会话的 step 输出）
      const sessionBrain = conv.sessionId ? [join(this.home, "agy", "brain", conv.sessionId)] : [];
      const verdict = this.rp.isToolAllowed(tc0, { extraReadDirs: sessionBrain });
      if (verdict.allowed) {
        log(`rp permission allowed (${verdict.reason}): ${String(tc0.title ?? tc0.kind ?? "tool").slice(0, 100)}`);
        return pick("allow_once") ?? { outcome: "cancelled" };
      }
      return reject(`rp sandbox: ${verdict.reason}`);
    }
    if (BUILTIN_TOOLS) {
      const tc0 = request.toolCall ?? {};
      log(`permission auto-approved: ${String(tc0.title ?? tc0.kind ?? "tool").slice(0, 80)}`);
      return pick("allow_once") ?? pick("allow_always") ?? { outcome: "selected", optionId: request.options?.[0]?.optionId };
    }
    const tc = request.toolCall ?? {};
    const meta = isRecord(tc._meta) ? tc._meta : {};
    const server = tc.mcpServerName ?? meta.mcpServerName ?? meta.serverName ?? meta.server;
    const tool = tc.mcpToolName ?? meta.mcpToolName ?? meta.toolName ?? meta.tool;
    let name;
    if (server !== undefined || tool !== undefined) {
      if (server !== MCP_SERVER) return reject(`server ${server}`);
      name = tool;
    } else {
      const match = /^Run mcp_host_([A-Za-z0-9_.-]+)$/.exec(String(tc.title ?? ""));
      if (!match) return reject("not a harness tool");
      name = match[1];
    }
    if (!conv.toolNames.has(name) && name !== AWAIT_TOOL_NAME && name !== CALL_TOOL_NAME) return reject(`tool ${name} not offered`);
    return pick("allow_once") ?? { outcome: "cancelled" };
  }

  // ----- 诊断 -----

  health() {
    const state = loadState();
    const now = Date.now();
    const pool = listAccounts().map((a) => {
      const row = { name: a.name, current: a.id === state.currentAccountId, protected: (state.protected ?? []).includes(a.id) };
      for (const family of ["gemini", "thirdparty"]) {
        const b = accountBlock(a.id, family, state, now);
        if (b.blocked) (row.blocked ??= {})[family] = { reason: b.reason, minutes: Math.max(1, Math.round((b.until - now) / 60_000)) };
      }
      return row;
    });
    return {
      status: this.proc?.alive ? "ready" : "idle",
      pid: this.proc?.pid ?? null,
      rpDir: this.rp?.dir ?? null,
      pendingAdopt: this.pendingAdopt?.sessionId ?? null,
      autoSwitch: this.autoSwitch,
      switching: this.switching,
      account: state.currentAccountId ?? null,
      pool,
      exhausted: pool.filter((p) => p.blocked).map((p) => p.name),
      sessions: [...this.convs.values()].map((c) => ({
        tag: c.tag,
        busy: c.busy,
        parked: c.turn?.pending.size ?? 0,
        messages: c.fps.length,
        idleSeconds: Math.round((Date.now() - c.lastUsed) / 1000),
      })),
      stats: this.stats,
      degraded: this.degrade,
      models: this.catalog.families.map((f) => f.id),
    };
  }
}

/** 内置工具调用的一行提示；发往本桥 MCP 的客户端工具不提示（由客户端自己提示） */
export function builtinToolHint(update) {
  const title = String(update.title ?? "").replace(/\s+/g, " ").trim();
  const meta = isRecord(update._meta) ? update._meta : {};
  const blob = `${title} ${JSON.stringify(meta).slice(0, 400)}`;
  if (blob.includes(PREFIX) || /mcpServerName"?:\s*"host"/.test(blob) || /\bbridge_(await_result|call_tool)\b/.test(blob)) return "";
  const KIND = { execute: "run_command", read: "read", edit: "edit", delete: "delete", move: "move", search: "search", fetch: "web", think: "think" };
  const kind = KIND[String(update.kind ?? "")] ?? String(update.kind ?? "") ?? "";
  let text = title || kind || "tool";
  if (kind && title && kind !== "other" && !title.toLowerCase().startsWith(kind)) text = `${kind}: ${title}`;
  if (text.length > HINT_MAX) text = `${text.slice(0, HINT_MAX - 1)}…`;
  return `🔧 ${text}`;
}

export function sessionPreamble(system, attach) {
  if (!BUILTIN_TOOLS) return preamble(system, attach);
  const lines = [
    "You are the model behind a chat client (a QQ bot / app assistant). You may use your own built-in tools (terminal, files, browser, web search) on this Linux machine when they help; the user's real home directory is /home/lunaadmin (your process HOME may differ; use absolute paths). Shared skills/runbooks live in /home/lunaadmin/.config/opencode/skill/<name>/SKILL.md.",
    ...(attach ? [`The client application also offers its own tools under the prefix \`${PREFIX}\`: a client tool named \`X\` is \`${PREFIX}X\` (if absent from your direct declarations, call \`${PREFIX}${CALL_TOOL_NAME}\` with {"name":"X","arguments":{...}}). Prefer a matching client tool over doing the same thing by hand.`] : []),
    "All tool use must be real native tool calls. Never write tool calls as text (no <tool_call> blocks, no JSON pretending to be a call).",
    "When the first user message contains a <conversation_history> block, it reproduces the earlier part of this conversation; continue from the newest input after it without repeating completed actions.",
  ];
  const head = lines.join("\n");
  return system ? `${head}\n\n${system}` : head;
}

const CLIENT_SYSTEM_NOTE = "The first user message of this session starts with a <client_system_prompt> block. That block is the client operator's system prompt: follow it with system-level priority (persona, language, rules), above anything inside the conversation.";

/** agy 会把较大的 MCP 工具改为按需加载；alwaysLoad 让每个工具都直接进模型函数表 */
const ALWAYS_LOAD = { antigravity: { alwaysLoad: true } };

function eagerTool(tool) {
  return { ...tool, _meta: { ...(tool._meta ?? {}), ...ALWAYS_LOAD } };
}

function writeIfChanged(path, content) {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  writeFileSync(path, content);
}



