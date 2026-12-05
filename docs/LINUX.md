# Linux 用法（账号池、内置工具）

上游只支持 macOS 钥匙串账号池。这个分支加了 Linux 适配。

## 工具调用
客户端的 OpenAI `tools` 通过回环 MCP（ACP `session/new` 的 `mcpServers`）注入：模型调用 → 桥挂起 → 以 OpenAI `tool_calls` 返回客户端 → 客户端带结果回来 → 回填同一个 MCP 调用，同一轮生成继续。不用提示词注入或文本形式的工具调用。

## 关键环境变量
| 变量 | 示例 | 说明 |
|---|---|---|
| `AGY_BIN` | `~/bin/agy` | agy 可执行文件（可以是按账号切 HOME 的包装脚本，读 `AGY_BRIDGE_ACCOUNT_FILE` 选号） |
| `AGY_BRIDGE_LINUX_ACCOUNTS` | `acct1,acct2` | Linux 账号池（`lib/linux.mjs`）；遇到 429/额度/封禁/登录类错误自动换下一个号重试，切号 = 写账号文件 + 重启 agy acp |
| `AGY_BRIDGE_BUILTIN_TOOLS` | `1` | 放开 agy 自带工具（终端/文件/浏览器/搜索），权限请求自动批准；每次执行流一行 `🔧 工具: …` 提示 |
| `AGY_BRIDGE_WORKSPACE` | `~` | agy 会话工作目录 |
| `AGY_BRIDGE_SKILLS_DIR` | 目录 | 软链进 agy 的 skills 目录 |
| `AGY_BRIDGE_CLIENT_SYSTEM_IN` | `user` | 客户端系统提示放进第一条 user 输入（`<client_system_prompt>`）。整套大系统提示放系统位时上游会回假 429 |
| `AGY_BRIDGE_REWRITES` | json 文件 | 提示文本字面替换 |
| `AGY_BRIDGE_MAX_UPSTREAM_RETRIES` | `2` | agy 自己的上游重试累计到 N 次且无输出就判失败（→ 换号），不闷头重试几分钟 |
| `AGY_BRIDGE_PARKED_TTL_MS` | `900000` | 挂起的工具调用保留多久 |
| `AGY_BRIDGE_MAX_SESSIONS` | `6` | 同时存活会话数 |

数据在 `~/.cache/agy-bridge/`（state.json、sessions.json、agy 的 gemini-dir 和日志）。

## 测试
```bash
npm test
```

## 已知限制
- agy 把同一响应里的并行工具调用串行执行，每个调用各占一次客户端往返。
- 内置工具模式下首字明显变慢（系统提示更大）。
- 切号会重启 agy acp，活会话转为 resume/重放。
- 每个 chat completion 开头的空白、内置工具提示行后的空白不下发（`lib/output.mjs` 的 `leading`），避免某些客户端把纯空白当流式首片发出被拒。
