#!/usr/bin/env node
// 进程名与二进制名一致，ps/活动监视器里不是裸 node
process.title = "agy-bridge";
/**
 * agy-bridge：把本机任何 ACP agent 包成 OpenAI 兼容接口（默认 127.0.0.1:8789/v1），
 * 工具由调用方 harness 经 MCP 挂起回填自己执行。桥不保存、不代理任何凭据。
 *
 * 环境变量：
 *   AGY_BRIDGE_PORT / AGY_BRIDGE_TOKEN / AGY_BRIDGE_HOME / AGY_BRIDGE_DEFAULT_EFFORT ...
 *   AGY_BRIDGE_QUOTA_REFRESH_MS：后台刷新当前号额度的间隔（默认 30 分钟，0 关闭）
 */
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { findAgy } from "../lib/agy.mjs";
import { AnthropicOutput, estimateTokens, toChatBody } from "../lib/anthropic.mjs";
import { prometheus } from "../lib/metrics.mjs";
import { Output } from "../lib/output.mjs";
import { ResponsesOutput, toChatBody as toResponsesBody } from "../lib/responses.mjs";
import { Runtime } from "../lib/runtime.mjs";
import { activityStore, beginJob, endJob, snapshot, subscribe } from "../lib/activity.mjs";
import { BridgeError, log, mapError } from "../lib/util.mjs";

const env = process.env;
const PORT = Number(env.AGY_BRIDGE_PORT ?? 8789);
const HOST = "127.0.0.1";
const TOKEN = env.AGY_BRIDGE_TOKEN || undefined;

const runtime = new Runtime({
  agyBin: findAgy(),
  home: env.AGY_BRIDGE_HOME ?? join(homedir(), ".cache", "agy-bridge", "agents", "antigravity"),
  defaultEffort: env.AGY_BRIDGE_DEFAULT_EFFORT ?? "high",
  maxLiveSessions: Number(env.AGY_BRIDGE_MAX_SESSIONS ?? 2),
  idleTtlMs: Number(env.AGY_BRIDGE_IDLE_TTL_MS ?? 15 * 60_000),
  parkedTtlMs: Number(env.AGY_BRIDGE_PARKED_TTL_MS ?? 10 * 60_000),
  parkSettleMs: 250,
  relayAfterMs: Number(env.AGY_BRIDGE_RELAY_AFTER_MS ?? 85_000),
  maxRelays: 6,
  maxContinuations: 3,
  keepAliveMs: 10_000,
  autoSwitch: env.AGY_BRIDGE_AUTO_SWITCH !== "0",
  // 客户端自带的模型名（Claude Code 的 claude-*、Codex 的 gpt-5*）不是 agy 的模型 id，
  // 认不出来就落到这个默认模型；AGY_BRIDGE_ANTHROPIC_MODEL 是旧名字，保留兼容。
  fallbackModel: env.AGY_BRIDGE_FALLBACK_MODEL || env.AGY_BRIDGE_ANTHROPIC_MODEL || env.AGY_BRIDGE_DEFAULT_MODEL || undefined,
  // 降智（上游静默路由到弱模型）时是否在下一轮重建会话；默认只告警
  degradeRollover: env.AGY_BRIDGE_DEGRADE_ROLLOVER === "1",
  // 固定 MCP 端口：重启后休眠会话才能带着工具接回同一个端点；0 = 随机端口
  mcpPort: Number(env.AGY_BRIDGE_MCP_PORT ?? PORT + 1),
  // 酒馆 RP 文件流模式目录与只读规则文件白名单（留空则关闭，保持原直通行为）
  rpDir: env.AGY_BRIDGE_RP_DIR || undefined,
  rpReadFiles: env.AGY_BRIDGE_RP_READ_FILES || undefined,
});

const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function reject(res, error) {
  const e = mapError(error);
  json(res, e.status, { error: { message: e.message, type: e.kind.toLowerCase(), code: e.code } });
}

async function readJson(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new BridgeError("BAD_REQUEST", "request body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BridgeError("BAD_REQUEST", "request body is not valid JSON");
  }
}

// ----- 活动状态（酒馆状态扩展用）：只读，允许指定的本机页面跨域读取 -----
const ACTIVITY_ORIGINS = new Set((env.AGY_BRIDGE_ACTIVITY_ORIGINS ?? "http://127.0.0.1:8000,http://localhost:8000").split(",").map((s) => s.trim()).filter(Boolean));

async function tracked(endpoint, chat, out, signal) {
  const job = beginJob({ endpoint, model: chat.model, stream: chat.stream === true });
  try {
    await activityStore.run(job, () => runtime.chat(chat, out, signal));
    endJob(job, null, signal.aborted);
  } catch (error) {
    endJob(job, error, signal.aborted);
    throw error;
  }
}

function activityRoute(req, res, url) {
  const origin = req.headers.origin;
  const cors = {};
  if (origin) {
    if (!ACTIVITY_ORIGINS.has(origin)) return json(res, 403, { error: { message: "origin not allowed for activity" } });
    Object.assign(cors, { "access-control-allow-origin": origin, vary: "Origin" });
  } else if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
    return json(res, 401, { error: { message: "invalid bridge token", code: "invalid_api_key" } });
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...cors, "access-control-allow-methods": "GET", "access-control-max-age": "600" });
    return res.end();
  }
  if (req.method !== "GET") return json(res, 405, { error: { message: "GET only" } });
  if (url.pathname === "/v1/activity") {
    const body = JSON.stringify(snapshot());
    res.writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(body) });
    return res.end(body);
  }
  if (url.pathname === "/v1/activity/stream") {
    res.writeHead(200, { ...cors, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
    const off = subscribe((job) => res.write(`event: job\ndata: ${JSON.stringify(job)}\n\n`));
    const ka = setInterval(() => res.write(": ka\n\n"), 15_000);
    const stop = () => { off(); clearInterval(ka); };
    req.on("close", stop);
    res.on("error", stop);
    return;
  }
  return json(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}` } });
}

const server = createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url ?? "/", `http://${HOST}`);
  } catch {
    return json(res, 400, { error: { message: "invalid request URL" } });
  }
  // DNS rebinding：Host 必须是回环地址；浏览器跨站请求一律带 Origin，直接拒绝
  if (!ALLOWED_HOSTS.has(String(req.headers.host ?? ""))) return json(res, 403, { error: { message: "forbidden host" } });
  if (url.pathname === "/v1/activity" || url.pathname === "/v1/activity/stream") return activityRoute(req, res, url);
  if (req.headers.origin) return json(res, 403, { error: { message: "browser requests are not accepted" } });
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: { message: "invalid bridge token", code: "invalid_api_key" } });

  try {
    if (req.method === "GET" && url.pathname === "/health") return json(res, 200, runtime.health());

    if (req.method === "GET" && url.pathname === "/metrics") {
      const body = prometheus(runtime.health());
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "content-length": Buffer.byteLength(body) });
      return res.end(body);
    }

    // 额度：GET 只读快照（不触发请求），POST 主动刷新（默认当前号，?all=1 刷全部）
    if (req.method === "GET" && url.pathname === "/v1/quota") {
      return json(res, 200, runtime.quotaSnapshot());
    }

    if (req.method === "POST" && url.pathname === "/v1/quota/refresh") {
      const results = await runtime.refreshQuota({ all: url.searchParams.get("all") === "1" });
      return json(res, 200, { results });
    }

    // 终端 agy-bridge-ui 打开前调用：休眠空闲会话并释放 .db 句柄，避免与本体 TUI 抢锁
    if (req.method === "POST" && url.pathname === "/v1/sessions/park") {
      const result = await runtime.parkIdleSessions();
      return json(res, 200, result);
    }

    // 终端 agy-bridge-ui 手动 /new 或请求全新接管后登记：下一次酒馆老对话直接交给新 agy 接管
    if (req.method === "POST" && url.pathname === "/v1/sessions/adopt") {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw new BridgeError("BAD_REQUEST", "content-type must be application/json");
      }
      const body = await readJson(req, 16 * 1024);
      return json(res, 200, runtime.adoptSession(body?.sessionId, { fresh: body?.fresh === true }));
    }

    // sy 菜单安全清理 ~/rp：在桥 RP 互斥锁内原子检查与清空，避免竞态
    if (req.method === "POST" && url.pathname === "/v1/rp/clean") {
      return json(res, 200, await runtime.cleanRpWorkspace());
    }

    if (req.method === "GET" && url.pathname === "/v1/models") {
      if (!runtime.listModels().length) await runtime.warmup().catch(() => {});
      return json(res, 200, {
        object: "list",
        data: runtime.listModels().map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "antigravity", name: m.name })),
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw new BridgeError("BAD_REQUEST", "content-type must be application/json");
      }
      const body = await readJson(req);
      const out = new Output(res, { stream: body.stream === true, model: String(body.model ?? ""), includeUsage: body.stream_options?.include_usage === true });
      const controller = new AbortController();
      res.on("close", () => { if (!out.ended) controller.abort(); });
      try {
        await tracked("chat", body, out, controller.signal);
      } catch (error) {
        const e = mapError(error);
        log(`chat failed: ${e.kind} ${e.message}`);
        out.fail(e);
      }
      if (!out.ended && !res.writableEnded) res.end();
      return;
    }

    if (req.method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/v1/messages/count_tokens")) {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw new BridgeError("BAD_REQUEST", "content-type must be application/json");
      }
      const body = await readJson(req);
      if (url.pathname.endsWith("/count_tokens")) return json(res, 200, { input_tokens: estimateTokens(body) });
      if (!runtime.listModels().length) await runtime.warmup().catch(() => {});
      const chat = toChatBody(body, { fallbackModel: runtime.coerceModel(String(body.model ?? "")) });
      chat.model = runtime.coerceModel(String(chat.model ?? ""));
      const out = new AnthropicOutput(res, { stream: body.stream === true, model: String(body.model ?? chat.model) });
      const controller = new AbortController();
      res.on("close", () => { if (!out.ended) controller.abort(); });
      try {
        await tracked("messages", chat, out, controller.signal);
      } catch (error) {
        const e = mapError(error);
        log(`messages failed: ${e.kind} ${e.message}`);
        out.fail(e);
      }
      if (!out.ended && !res.writableEnded) res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/responses") {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw new BridgeError("BAD_REQUEST", "content-type must be application/json");
      }
      const body = await readJson(req);
      if (!runtime.listModels().length) await runtime.warmup().catch(() => {});
      const chat = toResponsesBody(body, { fallbackModel: runtime.coerceModel(String(body.model ?? "")) });
      chat.model = runtime.coerceModel(String(chat.model ?? ""));
      const out = new ResponsesOutput(res, { stream: body.stream === true, model: String(body.model ?? chat.model), customTools: chat.customTools });
      const controller = new AbortController();
      res.on("close", () => { if (!out.ended) controller.abort(); });
      try {
        await tracked("responses", chat, out, controller.signal);
      } catch (error) {
        const e = mapError(error);
        log(`responses failed: ${e.kind} ${e.message}`);
        out.fail(e);
      }
      if (!out.ended && !res.writableEnded) res.end();
      return;
    }

    json(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}` } });
  } catch (error) {
    if (!res.headersSent) reject(res, error);
    else res.end();
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.listen(PORT, HOST, () => {
  log(`agy-bridge listening on http://${HOST}:${PORT}/v1`);
  // 闲置时也保持额度新鲜：桥只在服务过请求后才顺带查额度，看板读 state 会一直是旧值
  runtime.startQuotaRefresh(Number(env.AGY_BRIDGE_QUOTA_REFRESH_MS ?? 30 * 60_000));
  runtime.warmup().then(
    () => log(`models: ${runtime.listModels().map((m) => m.id).join(", ")}`),
    (error) => log(`warmup failed: ${mapError(error).message}`),
  );
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`${signal}: shutting down`);
  server.close();
  await runtime.dispose();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
