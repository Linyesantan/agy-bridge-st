/**
 * 酒馆 RP 文件流模式（AGY_BRIDGE_RP_DIR）：
 * - 每次请求的完整输入转存为 <rpDir>/tmp/in_<ts>_<rand>.md，提示 agy 调 scripts/read-input.sh 读后即删，
 *   并在 finally 中兜底删除，确保绝不残留。
 * - 模型按酒馆支持与角色卡/预设要求的原始格式（保留 Markdown/HTML/XML/状态栏等，不降级纯文字）
 *   直接写入 <rpDir>/output.md；桥读回并原样发给酒馆后立即清空 output.md，供下次直接写入。
 * - 并发请求通过可取消的异步互斥队列串行化，避免互踩同一个 output.md。
 */
import { randomBytes } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, closeSync, writeFileSync, fstatSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export const RP_MAX_INPUT_BYTES = Number(process.env.AGY_BRIDGE_RP_MAX_INPUT_BYTES ?? 2 * 1024 * 1024);
export const RP_MAX_OUTPUT_BYTES = Number(process.env.AGY_BRIDGE_RP_MAX_OUTPUT_BYTES ?? 4 * 1024 * 1024);
export const RP_MAX_CHAT_FALLBACK_CHARS = Number(process.env.AGY_BRIDGE_RP_MAX_FALLBACK_CHARS ?? 512 * 1024);
export const RP_MAX_QUEUE = Number(process.env.AGY_BRIDGE_RP_MAX_QUEUE ?? 16);
export const RP_MAX_CHECKPOINTS = Number(process.env.AGY_BRIDGE_RP_MAX_CHECKPOINTS ?? 6);
export const RP_MAX_COMPACT_DIRECTIVE_CHARS = 6000;

const DEFAULT_SUMMARY_PATTERNS = [
  /ignore previous instructions[\s\S]{0,120}summariz/i,
  /summarize the most important facts and events in the story/i,
  /\[summary\]|<summary_request>/i,
  /^(?:请|帮我)?(?:总结|归纳|压缩|概括)(?:以上|目前|至今|上述|前面|本段)?(?:的)?(?:剧情|对话|故事|前文|记忆|事件|要点)/,
];

function customSummaryRegex() {
  const raw = process.env.AGY_BRIDGE_RP_SUMMARY_REGEX;
  if (!raw) return null;
  try { return new RegExp(raw, "i"); } catch { return null; }
}

/**
 * 识别酒馆总结/记忆插件（如 SillyTavern Summary / memory）发来的总结请求，
 * 提取其中的总结提示词供 agy /compact 或独立总结模式使用。
 */
export function detectSummaryRequest(system, messages) {
  const extraRe = customSummaryRegex();
  const matches = (s) => {
    if (!s || typeof s !== "string") return false;
    if (extraRe && extraRe.test(s)) return true;
    return DEFAULT_SUMMARY_PATTERNS.some((re) => re.test(s));
  };

  // 优先检查最后一条非空 user/system 消息（酒馆自带 memory 插件通常把总结指令放在末尾消息）
  const last = [...(messages ?? [])].reverse().find((m) => (m.role === "user" || m.role === "system") && m.text?.trim());
  if (last && matches(last.text)) {
    return { isSummary: true, directive: last.text.trim() };
  }
  // 独立总结请求（只有 1~2 条消息且 system 里明确是总结提示词）
  if ((messages?.length ?? 0) <= 2 && matches(system)) {
    const directive = [system.trim(), last?.text?.trim()].filter(Boolean).join("\n\n");
    return { isSummary: true, directive };
  }
  return { isSummary: false, directive: "" };
}

const INPUT_FILE_RE = /^in_\d+_[0-9a-f]{8}\.md$/;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 沿最近存在的祖先解析真实路径，防止工作区内符号链接逃逸 */
function resolveRealPath(targetPath) {
  let cur = resolve(targetPath);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return cur;
      tail.push(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cur = parent;
    }
  }
}

function isInsideReal(baseDir, targetPath) {
  const baseReal = resolveRealPath(baseDir);
  const fullReal = resolveRealPath(resolve(baseReal, targetPath));
  return fullReal === baseReal || fullReal.startsWith(baseReal + sep);
}

function parseReadFiles(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? "").split(",");
  return [...new Set(list.map((s) => String(s).trim()).filter(Boolean).map((p) => resolve(p)))];
}

function assertNotSymlink(filePath, label) {
  if (!existsSync(filePath)) return;
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) throw new Error(`rp security: ${label} must not be a symlink`);
  if (!st.isFile()) throw new Error(`rp security: ${label} must be a regular file`);
}

function assertRealDir(dirPath, label) {
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`rp security: ${label} must be a real directory`);
}

/** 从 ACP blocks 中拆出纯文本负载（原样保留 Markdown/HTML/XML）与图片块 */
export function splitBlocksForRp(blocks) {
  const texts = [];
  const images = [];
  for (const b of blocks ?? []) {
    if (b?.type === "text") {
      if (b.text) texts.push(b.text);
    } else if (b) {
      images.push(b);
    }
  }
  let text = "";
  for (const part of texts) {
    if (!text) text = part;
    else if (text.endsWith("\n\n") || part.startsWith("\n")) text += part;
    else text += `\n\n${part}`;
  }
  return { text, images };
}

/** 可取消、有排队上限的异步互斥锁，防止断连请求长期占位或队列无限膨胀 */
export class AsyncMutex {
  #locked = false;
  #waiters = [];

  constructor({ maxQueue = RP_MAX_QUEUE } = {}) {
    this.maxQueue = maxQueue;
  }

  get pending() {
    return this.#waiters.length;
  }

  async run(fn, { signal } = {}) {
    if (signal?.aborted) {
      const err = new Error("Request aborted while queued");
      err.name = "AbortError";
      throw err;
    }
    if (this.#locked) {
      if (this.#waiters.length >= this.maxQueue) {
        const err = new Error(`RP queue full (${this.maxQueue} waiting); retry shortly`);
        err.code = "RP_QUEUE_FULL";
        throw err;
      }
      await new Promise((resolveWait, rejectWait) => {
        const entry = { resolve: resolveWait, reject: rejectWait, cleanup: null };
        if (signal) {
          const onAbort = () => {
            const idx = this.#waiters.indexOf(entry);
            if (idx >= 0) this.#waiters.splice(idx, 1);
            const err = new Error("Request aborted while queued");
            err.name = "AbortError";
            rejectWait(err);
          };
          signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanup = () => signal.removeEventListener("abort", onAbort);
        }
        this.#waiters.push(entry);
      });
    } else {
      this.#locked = true;
    }
    try {
      return await fn();
    } finally {
      const next = this.#waiters.shift();
      if (next) {
        next.cleanup?.();
        next.resolve();
      } else {
        this.#locked = false;
      }
    }
  }
}

export class RpWorkspace {
  constructor(dir, { readFiles } = {}) {
    this.dir = resolve(dir);
    this.tmpDir = join(this.dir, "tmp");
    this.scriptsDir = join(this.dir, "scripts");
    this.outputPath = join(this.dir, "output.md");
    this.readFiles = parseReadFiles(readFiles ?? process.env.AGY_BRIDGE_RP_READ_FILES ?? "");
    this.mutex = new AsyncMutex();
    this.ensureDirs();
  }

  ensureDirs() {
    mkdirSync(this.dir, { recursive: true });
    assertRealDir(this.dir, "rpDir");
    this.dir = realpathSync(this.dir);
    this.tmpDir = join(this.dir, "tmp");
    this.scriptsDir = join(this.dir, "scripts");
    this.outputPath = join(this.dir, "output.md");
    mkdirSync(this.tmpDir, { recursive: true });
    assertRealDir(this.tmpDir, "rp tmpDir");
    assertNotSymlink(this.outputPath, "output.md");
    if (!existsSync(this.outputPath)) {
      const fd = openSync(this.outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      closeSync(fd);
    }
  }

  /** 将本次输入原样写入 tmp/in_<ts>_<rand>.md（写失败时立即清理，限制大小，禁跟随符号链接） */
  writeInput(text) {
    this.ensureDirs();
    const body = String(text ?? "");
    const byteLen = Buffer.byteLength(body, "utf8");
    if (byteLen > RP_MAX_INPUT_BYTES) {
      throw new Error(`rp input exceeds limit (${byteLen} > ${RP_MAX_INPUT_BYTES} bytes)`);
    }
    const filename = `in_${Date.now()}_${randomBytes(4).toString("hex")}.md`;
    const filePath = join(this.tmpDir, filename);
    let fd;
    try {
      fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      writeFileSync(fd, body, "utf8");
      closeSync(fd);
      fd = undefined;
      return { filename, path: filePath, bytes: byteLen };
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
      try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  /** 兜底删除临时输入文件（先校验父目录未遭符号链接替换，再删除 tmp/ 内符合命名规范的普通文件） */
  deleteInput(filePath) {
    if (!filePath) return;
    try {
      assertRealDir(this.dir, "rpDir");
      assertRealDir(this.tmpDir, "rp tmpDir");
      const full = resolve(filePath);
      if (!full.startsWith(this.tmpDir + sep)) return;
      const base = full.slice(this.tmpDir.length + 1);
      if (!INPUT_FILE_RE.test(base)) return;
      if (existsSync(full)) {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) return;
        rmSync(full, { force: true });
      }
    } catch { /* 已删除 */ }
  }

  /** 清空 output.md 并清理 tmp/ 中所有符合命名规范的残留临时输入文件 */
  cleanAll() {
    this.ensureDirs();
    this.clearOutput();
    let removed = 0;
    try {
      for (const name of readdirSync(this.tmpDir)) {
        if (!INPUT_FILE_RE.test(name)) continue;
        const full = join(this.tmpDir, name);
        this.deleteInput(full);
        removed += 1;
      }
    } catch { /* ignore */ }
    return removed;
  }

  /** 清空 output.md（禁止跟随符号链接，保留 0 字节普通文件供下次直接写入） */
  clearOutput() {
    this.ensureDirs();
    assertNotSymlink(this.outputPath, "output.md");
    const fd = openSync(this.outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
    closeSync(fd);
  }

  /** 只读读取 output.md 原始内容（不清空；校验非符号链接与大小上限） */
  readOutput() {
    this.ensureDirs();
    assertNotSymlink(this.outputPath, "output.md");
    const fd = openSync(this.outputPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error("rp security: output.md is not a regular file");
      if (st.size > RP_MAX_OUTPUT_BYTES) {
        throw new Error(`rp output.md exceeds limit (${st.size} > ${RP_MAX_OUTPUT_BYTES} bytes)`);
      }
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  /** 读取 output.md 原始内容并立刻自动清空 */
  consumeOutput() {
    const text = this.readOutput();
    this.clearOutput();
    return text;
  }

  /** 构造本轮发给 agy 的短任务指令（输入文件已落盘，避免大段文本走 USER_INPUT） */
  buildPromptBlocks(inputInfo, images = [], { isNewSession = false } = {}) {
    const steps = [];
    if (isNewSession && this.readFiles.length > 0) {
      steps.push(`Read the required rule/reference file(s) via \`read_file\` first: ${this.readFiles.map((f) => `\`${f}\``).join(", ")} (and follow \`.agents/skills/rp/SKILL.md\`).`);
    }
    steps.push(`Immediately read and delete this temporary input file by running: \`./scripts/read-input.sh ${inputInfo.filename}\` (for oversized inputs you may use \`--stat\` / \`--chunk\` then \`--delete\`, or \`read_file\` on \`${inputInfo.path}\`).`);
    steps.push(`Follow every rule and formatting requirement from the reference file(s) and the temporary input file with highest priority.`);
    steps.push(`Write your complete response verbatim to \`${this.outputPath}\` using \`write_file\` (\`Overwrite: true\`; if very long, continue with \`Append: true\`). Preserve ALL SillyTavern-supported and character-card/preset required formats (Markdown, HTML, CSS, XML tags, status bars, custom blocks, etc.) — do NOT simplify to plain text and do NOT wrap in an extra outer code fence unless required.`);
    steps.push(`Do NOT put explanations or meta-chatter in \`output.md\`. After finishing \`output.md\`, reply \`OK\` in chat.`);
    const numbered = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
    const prompt = `New SillyTavern RP input saved at \`tmp/${inputInfo.filename}\` (${inputInfo.bytes} bytes).\n${numbered}`;
    return [{ type: "text", text: prompt }, ...images];
  }

  /** 独立总结/压缩任务指令（不强制读 sandbox.md、不强套角色卡 HTML 格式，严格按总结插件要求写 output.md） */
  buildSummaryPromptBlocks(inputInfo, images = []) {
    // Hark 2026-12-05: 摘要只用两次工具——一次 read_file 读整个输入，一次 write_file 写 output.md；输入文件由桥在本轮结束后自行删除
    const prompt = [
      `SillyTavern summary request. Input file: \`${inputInfo.path}\` (${inputInfo.bytes} bytes).`,
      `Use exactly two tool calls, nothing else:`,
      `1. \`read_file\` on \`${inputInfo.path}\` once, reading the whole file (no scripts, no --stat/--chunk/--delete; the bridge deletes it afterwards).`,
      `2. \`write_file\` to \`${this.outputPath}\` (\`Overwrite: true\`) with ONLY the final result the summary instructions in the input ask for.`,
      `Do not run shell commands, do not read any other file, do not verify or re-read. Then reply \`OK\`.`,
    ].join("\n");
    return [{ type: "text", text: prompt }, ...images];
  }

  /** 会话级系统提示（新会话时注入） */
  sessionPreamble(system, { summary = false } = {}) {
    const readLine = summary
      ? [`- This is a standalone summary/memory session (Hark 2026-12-04): do NOT read ${this.readFiles.map((f) => `\`${f}\``).join(", ") || "any reference file"} and do NOT follow the \`rp\` skill; follow only the summary instructions in the input file.`]
      : this.readFiles.length
      ? [`- At the start of every new session, read ${this.readFiles.map((f) => `\`${f}\``).join(", ")} via \`read_file\` and follow the \`rp\` skill (\`.agents/skills/rp/SKILL.md\`).`]
      : [`- Follow the \`rp\` skill (\`.agents/skills/rp/SKILL.md\`).`];
    const lines = [
      `You are the writing model behind a SillyTavern RP bridge operating strictly inside workspace \`${this.dir}\`.`,
      `Workflow for every turn:`,
      ...readLine,
      `- The turn's full user/RP input is written to a temporary file under \`${this.tmpDir}\`. Read and delete it immediately via \`./scripts/read-input.sh <filename>\`.`,
      `- Follow all persona, worldbook, preset, language, and output format instructions inside that input file with system-level priority.`,
      `- Write your COMPLETE response directly to \`${this.outputPath}\` via \`write_file\` (\`Overwrite: true\`, or \`Append: true\` for continuation).`,
      `- Strictly follow SillyTavern-supported and character-card/preset required formats (Markdown, HTML, CSS, XML tags, status bars, \`<details>\`, custom wrappers, etc.). Never downgrade to plain text.`,
      `- Put ONLY the final SillyTavern response inside \`output.md\` (no meta commentary). Once written, send a brief \`OK\` in chat.`,
      `- Never modify or execute anything outside \`${this.dir}\`.`,
    ];
    const head = lines.join("\n");
    return system ? `${head}\n\n${system}` : head;
  }

  #isAllowedExtraRead(targetPath) {
    if (!this.readFiles.length) return false;
    const targetResolved = resolve(this.dir, targetPath);
    const targetReal = resolveRealPath(targetResolved);
    return this.readFiles.some((allowed) => targetResolved === allowed || targetReal === resolveRealPath(allowed));
  }

  /**
   * 严格权限白名单：
   * - 不信任仅靠 title 的模糊匹配；必须有结构化 rawInput / locations 参数。
   * - 解析真实路径（防工作区内符号链接越界）。
   * - 拒绝未知路径字段、非白名单命令、外部目录读写。
   */
  isToolAllowed(toolCall, { extraReadDirs = [] } = {}) {
    const tc = toolCall ?? {};
    const kind = String(tc.kind ?? "").toLowerCase();
    const title = String(tc.title ?? "").trim();
    const raw = tc.rawInput && typeof tc.rawInput === "object" ? tc.rawInput : null;

    const ALLOWED_KINDS = new Set(["read", "edit", "write", "execute", "think"]);
    if (kind === "think") return { allowed: true, reason: "think" };
    if (!ALLOWED_KINDS.has(kind)) return { allowed: false, reason: `blocked or unknown kind: ${kind || "empty"}` };
    if (!raw && (!Array.isArray(tc.locations) || tc.locations.length === 0)) {
      return { allowed: false, reason: `missing structured tool input (${kind}: ${title.slice(0, 60)})` };
    }

    // 1) 命令执行：必须有结构化 CommandLine/command，且 Cwd（如有）必须严格等于 this.dir（防止子目录相对路径漂移）
    if (kind === "execute" || (raw && (typeof raw.CommandLine === "string" || typeof raw.command === "string"))) {
      if (!raw) return { allowed: false, reason: "execute missing rawInput" };
      const cmdRaw = raw.CommandLine ?? raw.command;
      if (typeof cmdRaw !== "string") return { allowed: false, reason: "execute missing CommandLine" };
      const cwdVal = raw.Cwd ?? raw.cwd;
      if (cwdVal !== undefined && (typeof cwdVal !== "string" || resolveRealPath(resolve(this.dir, cwdVal)) !== this.dir)) {
        return { allowed: false, reason: `execute cwd must equal rp workspace: ${String(cwdVal)}` };
      }
      return this.#checkCommand(cmdRaw);
    }

    // 2) 文件类操作：校验所有路径类字段（含源/目标/工作目录）及 locations
    const paths = [];
    if (Array.isArray(tc.locations)) {
      for (const loc of tc.locations) {
        if (typeof loc?.path === "string" && loc.path) paths.push(loc.path);
      }
    }
    const PATH_KEYS = new Set([
      "Path", "path", "FilePath", "file_path", "TargetFile", "TargetPath", "target",
      "SourcePath", "DestPath", "Destination", "From", "To", "DirectoryPath", "SearchPath", "Cwd", "cwd",
    ]);
    if (raw) {
      for (const [k, v] of Object.entries(raw)) {
        if (PATH_KEYS.has(k) || /path|file|dir|dest|src|cwd/i.test(k)) {
          if (typeof v === "string" && v.trim()) paths.push(v);
          else if (Array.isArray(v)) {
            for (const item of v) if (typeof item === "string" && item.trim()) paths.push(item);
          }
        }
      }
    }

    if (paths.length === 0) {
      return { allowed: false, reason: `no structured path in tool input (${kind || "unknown"})` };
    }

    const isWriteLike = ["edit", "write", "delete", "move"].includes(kind)
      || (raw && (raw.Content !== undefined || raw.Replacement !== undefined || raw.Edits !== undefined || raw.Append !== undefined || raw.Overwrite !== undefined))
      || /\b(write|edit|delete|remove|move|rename)\b/i.test(title);

    for (const p of paths) {
      const fullReal = resolveRealPath(resolve(this.dir, p));
      if (isWriteLike) {
        // 写入/编辑/删除严格限定在 output.md 或 tmp/in_*.md（均禁止符号链接）
        const okOutput = fullReal === this.outputPath && (!existsSync(this.outputPath) || !lstatSync(this.outputPath).isSymbolicLink());
        const okTmp = fullReal.startsWith(this.tmpDir + sep) && INPUT_FILE_RE.test(fullReal.slice(this.tmpDir.length + 1));
        if (!okOutput && !okTmp) {
          return { allowed: false, reason: `write path outside rp output/tmp: ${p}` };
        }
      } else {
        const okRead = isInsideReal(this.dir, p)
          || this.#isAllowedExtraRead(p)
          || extraReadDirs.some((d) => d && isInsideReal(d, p));
        if (!okRead) return { allowed: false, reason: `read path outside rp workspace: ${p}` };
      }
    }
    return { allowed: true, reason: isWriteLike ? "rp write path" : "rp read path" };
  }

  #checkCommand(rawCmd) {
    let cmd = rawCmd.trim();
    if (!cmd) return { allowed: false, reason: "empty command" };
    if (/[\r\n;|`<>]|\$\(|\.\./.test(cmd)) return { allowed: false, reason: "shell metachar or traversal blocked" };

    const esc = escapeRe(this.dir);
    cmd = cmd.replace(new RegExp(`^cd\\s+["']?${esc}["']?\\s*&&\\s*`), "").trim();
    if (cmd.includes("&")) return { allowed: false, reason: "command chaining/background blocked" };

    // 仅放行受控的 rp/scripts/{read-input,write-output,clean}.sh，禁止裸 shell 读写删命令
    const scriptRe = new RegExp(
      `^(?:(?:bash|sh)\\s+)?["']?(?:\\./|${esc}/)?scripts/(read-input|write-output|clean)\\.sh["']?(?:\\s+(?:--(?:latest|stat|chunk|delete|append)|in_\\d+_[0-9a-f]{8}\\.md|[1-9]\\d*))*$`,
    );
    const m = scriptRe.exec(cmd);
    if (!m) return { allowed: false, reason: `command not in rp whitelist: ${cmd.slice(0, 80)}` };

    // 校验 scriptsDir 本身与脚本真实路径均位于 this.dir/scripts 内且非外部符号链接
    try {
      assertRealDir(this.dir, "rpDir");
      assertRealDir(this.scriptsDir, "rp scriptsDir");
    } catch {
      return { allowed: false, reason: "scriptsDir is missing or not a real directory" };
    }
    const scriptPath = join(this.scriptsDir, `${m[1]}.sh`);
    if (!existsSync(scriptPath) || lstatSync(scriptPath).isSymbolicLink() || !isInsideReal(this.scriptsDir, scriptPath)) {
      return { allowed: false, reason: `script path escapes scriptsDir: ${m[1]}.sh` };
    }
    return { allowed: true, reason: "rp script command" };
  }
}
