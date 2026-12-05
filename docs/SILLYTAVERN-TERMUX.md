# 在 Termux 上给 SillyTavern 用（agy-bridge-st）

这个分支把 agy（Antigravity CLI）通过本桥变成 OpenAI 兼容接口，给手机 Termux 里的 SillyTavern（酒馆）用。

## 和上游的区别
- **RP 文件流**（`lib/rp.mjs`）：酒馆发来的整段上下文写进工作目录 `AGY_BRIDGE_RP_DIR/tmp/in_*.md`，让 agy 用自己的文件工具读，再把回复写到 `output.md`，桥读出来返回给酒馆。避免超长提示直接塞进一次调用。
- **记忆插件总结**：识别总结请求（内置几条常见写法，可用 `AGY_BRIDGE_RP_SUMMARY_REGEX` 追加），走单独的总结指令：只读输入、只写结果，不读参考文件、不套角色卡格式。
- **Linux 账号池**（`lib/linux.mjs`，见 `docs/LINUX.md`）：不依赖 macOS 钥匙串；遇到 429/额度/登录类错误自动换号重试。
- **活动状态**（`lib/activity.mjs`）：`/health` 里能看到各会话忙不忙、当前在做什么。

## 启动
```sh
# 1. 装好 agy 并登录；把可执行文件路径告诉桥
export AGY_BIN=$HOME/bin/agy
export AGY_BRIDGE_LINUX_ACCOUNTS=default        # 多个号用逗号分隔
# 2. 生成一把访问密钥
mkdir -p ~/.local/share/agy-bridge
head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > ~/.local/share/agy-bridge/api_key
# 3. 启动
termux/agy-bridge-st
```
默认监听 `127.0.0.1:8047`。酒馆里选“自定义（兼容 OpenAI）”，地址填 `http://127.0.0.1:8047/v1`，密钥填上面那个文件里的内容。

## 常用环境变量
| 变量 | 作用 |
|---|---|
| `AGY_BRIDGE_RP_DIR` | RP 工作目录，默认 `~/rp` |
| `AGY_BRIDGE_RP_READ_FILES` | 每轮先读的只读参考文件（逗号分隔，可留空） |
| `AGY_BRIDGE_RP_SUMMARY_REGEX` | 额外的总结请求识别正则 |
| `AGY_BRIDGE_MAX_SESSIONS` | 同时保留的会话数 |
| `AGY_BRIDGE_PORT` / `AGY_BRIDGE_MCP_PORT` | 端口 |

## 建议
- 记忆插件每次只总结少量楼层（比如 1 楼），输入越大越慢、越容易 429。
- 主聊天和总结最好分开渠道，避免总结排在主回复后面。
