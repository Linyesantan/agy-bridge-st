/**
 * 活动总线：把每个请求在 agy 里的实时状态（排队、开会话、思考、输出、工具调用）记下来，
 * 供 GET /v1/activity（快照）和 /v1/activity/stream（SSE）给酒馆状态扩展读取。
 * 只在内存里，最多保留最近 MAX_JOBS 个请求；思考与正文只记字数，不存原文。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";

const MAX_JOBS = 12;
const MAX_TOOLS = 60;
const MAX_FIELD = 1500;

export const activityStore = new AsyncLocalStorage();
const bus = new EventEmitter();
bus.setMaxListeners(64);
const jobs = [];
let seq = 0;

const PHASE_LABEL = {
  queued: "排队中",
  connecting: "连接 agy",
  resume: "接回会话",
  append: "追加消息",
  rewind: "回退分支",
  adopt: "接管终端会话",
  compact: "总结压缩",
  rebuild: "重建会话",
  reconnect: "重连会话",
  opening: "打开新会话",
  selecting: "切换模型",
  waiting: "等待首字",
  thinking: "思考中",
  writing: "输出中",
  tool: "调用工具",
  retrying: "上游重试",
  done: "完成",
  error: "出错",
  aborted: "已中断",
};

const REDACT_TOOL_PAYLOAD = Boolean(process.env.AGY_BRIDGE_RP_DIR);

function clip(v) {
  if (v === undefined || v === null) return "";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (REDACT_TOOL_PAYLOAD) return `[redacted ${s.length} chars]`;
  return s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}…(${s.length})` : s;
}

function contentText(content) {
  if (!Array.isArray(content)) return "";
  return content.map((c) => {
    if (c?.type === "content" && c.content?.type === "text") return c.content.text ?? "";
    if (c?.type === "text") return c.text ?? "";
    if (c?.type === "diff") return `diff ${c.path ?? ""}`;
    if (c?.type === "terminal") return `terminal ${c.terminalId ?? ""}`;
    return "";
  }).filter(Boolean).join("\n");
}

let emitTimer = null;
const dirty = new Set();
function touch(job) {
  job.updatedAt = Date.now();
  dirty.add(job);
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    for (const j of dirty) bus.emit("job", view(j));
    dirty.clear();
  }, 200);
}

export function view(job) {
  return {
    id: job.id,
    endpoint: job.endpoint,
    model: job.model,
    stream: job.stream,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    endedAt: job.endedAt,
    phase: job.phase,
    label: PHASE_LABEL[job.phase] ?? job.phase,
    detail: job.detail,
    mode: job.mode,
    conv: job.conv,
    thoughtChars: job.thoughtChars,
    textChars: job.textChars,
    firstTokenMs: job.firstTokenMs,
    retries: job.retries,
    plan: job.plan,
    tools: job.tools,
    error: job.error,
  };
}

export function beginJob({ endpoint, model, stream }) {
  const job = {
    id: ++seq, endpoint, model: String(model ?? ""), stream: !!stream,
    startedAt: Date.now(), updatedAt: Date.now(), endedAt: 0,
    phase: "queued", detail: "", mode: "", conv: "",
    thoughtChars: 0, textChars: 0, firstTokenMs: 0, retries: 0,
    plan: [], tools: [], error: "",
  };
  jobs.push(job);
  while (jobs.length > MAX_JOBS) jobs.shift();
  touch(job);
  return job;
}

export function currentJob() {
  return activityStore.getStore();
}

export function setPhase(job, phase, detail = "") {
  if (!job || job.endedAt) return;
  job.phase = phase;
  if (detail !== undefined) job.detail = String(detail);
  touch(job);
}

export function setMode(job, mode, conv) {
  if (!job) return;
  job.mode = mode;
  if (conv) job.conv = String(conv);
  setPhase(job, mode, "");
}

export function setOutputChars(job, chars) {
  if (!job || job.endedAt) return;
  markFirst(job);
  job.textChars = Math.max(0, Number(chars) || 0);
  job.phase = "writing";
  job.detail = "";
  touch(job);
}

function markFirst(job) {
  if (!job.firstTokenMs) job.firstTokenMs = Date.now() - job.startedAt;
}

/** 接 ACP session/update；只看状态，不改桥的任何行为 */
export function onUpdate(job, update) {
  if (!job || job.endedAt || !update) return;
  const kind = update.sessionUpdate;
  const text = update.content?.type === "text" ? update.content.text ?? "" : "";
  if (kind === "agent_thought_chunk") {
    markFirst(job);
    job.thoughtChars += text.length;
    if (job.phase !== "tool") job.phase = "thinking";
    touch(job);
  } else if (kind === "agent_message_chunk") {
    if (/retry|retrying|attempt \d+/i.test(text) && text.length < 400 && !job.textChars) {
      job.retries += 1;
      job.phase = "retrying";
      job.detail = text.trim().slice(0, 160);
    } else {
      markFirst(job);
      job.textChars += text.length;
      job.phase = "writing";
      job.detail = "";
    }
    touch(job);
  } else if (kind === "tool_call") {
    const t = {
      id: String(update.toolCallId ?? `t${job.tools.length}`),
      title: String(update.title ?? "").replace(/\s+/g, " ").trim() || "工具",
      kind: String(update.kind ?? ""),
      status: String(update.status ?? "pending"),
      input: clip(update.rawInput),
      output: clip(contentText(update.content)),
      startedAt: Date.now(),
      endedAt: 0,
    };
    job.tools.push(t);
    if (job.tools.length > MAX_TOOLS) job.tools.shift();
    job.phase = "tool";
    job.detail = t.title;
    touch(job);
  } else if (kind === "tool_call_update") {
    const t = job.tools.find((x) => x.id === String(update.toolCallId));
    if (!t) return;
    if (update.title) t.title = String(update.title).replace(/\s+/g, " ").trim();
    if (update.status) t.status = String(update.status);
    if (update.rawInput !== undefined) t.input = clip(update.rawInput);
    const out = update.rawOutput !== undefined ? clip(update.rawOutput) : clip(contentText(update.content));
    if (out) t.output = out;
    if (t.status === "completed" || t.status === "failed") {
      t.endedAt = Date.now();
      if (job.phase === "tool" && !job.tools.some((x) => !x.endedAt)) { job.phase = "thinking"; job.detail = ""; }
    }
    touch(job);
  } else if (kind === "plan" && Array.isArray(update.entries)) {
    job.plan = update.entries.map((e) => ({ content: String(e.content ?? "").slice(0, 200), status: String(e.status ?? "") }));
    touch(job);
  }
}

export function endJob(job, error, aborted = false) {
  if (!job || job.endedAt) return;
  job.endedAt = Date.now();
  if (aborted) job.phase = "aborted";
  else if (error) { job.phase = "error"; job.error = String(error?.message ?? error).slice(0, 400); }
  else job.phase = "done";
  job.detail = "";
  for (const t of job.tools) if (!t.endedAt) { t.endedAt = job.endedAt; if (t.status === "pending" || t.status === "in_progress") t.status = job.phase === "done" ? "completed" : job.phase; }
  touch(job);
}

export function snapshot() {
  return { now: Date.now(), active: jobs.some((j) => !j.endedAt), jobs: jobs.map(view).reverse() };
}

export function subscribe(fn) {
  bus.on("job", fn);
  return () => bus.off("job", fn);
}
