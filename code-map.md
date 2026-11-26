# 代码地图与术语

> 分析基线：pi 1.6.1 · commit ef17a41ad。本文引用的行号以该提交为准。

这篇不是教程，而是索引：想改一个行为时，先在这里找到入口，再去对应专题读细节。最后一节列出容易误读的概念，以及调试时可用的钩子。

## 包的导入面

每个公共包都有自己的 `src/index.ts` 作为导出面。`pi-ai` 额外暴露多个子路径，`coding-agent` 暴露 RPC 入口。

| 包 | 导入 | 源码入口 | 备注 |
| --- | --- | --- | --- |
| `pi-ai` | `@earendil-works/pi-ai` | `packages/ai/src/index.ts` | 另见 `./models`、`./providers/*`、`./api/*`、`./utils/*`、`./oauth`、`./compat` |
| `pi-agent-core` | `@earendil-works/pi-agent-core` | `packages/agent/src/index.ts` | 只导出 Agent、循环、类型 |
| `pi-coding-agent` | `@earendil-works/pi-coding-agent` | `packages/coding-agent/src/index.ts` | SDK 面；RPC 入口在 `./rpc-entry` |
| `pi-tui` | `@earendil-works/pi-tui` | `packages/tui/src/index.ts` | 无内部依赖 |
| `pi-durable` | `@earendil-works/pi-durable` | `packages/durable/src/index.ts` | experimental |
| `chord` | `@earendil-works/chord` | `packages/chord/src/index.ts` | 另有 `/http`、`/workers`、`/react`、`/tui` 等子路径 |
| `pi-schema` | `@earendil-works/pi-schema` | `packages/schema/src/index.ts` | 构建器 + `compile()` |
| `pi-telemetry` | `@earendil-works/pi-telemetry` | `packages/telemetry/src/index.ts` | 契约 + 内存实现 |
| `pi-mcp` | `@earendil-works/pi-mcp` | `packages/mcp/src/index.ts` | 独立 MCP 客户端 |
| `pi-codemode` | `@earendil-works/pi-codemode` | `packages/codemode/src/index.ts` | Node/Bun 与 Workers 两套沙箱 |
| `pi-env` | `@earendil-works/pi-env` | `packages/env/src/index.ts` | SSH daemon + `RemoteExecutionEnv` |

## 想改 X，去哪里

| 目标 | 入口 | 说明 |
| --- | --- | --- |
| 新增 CLI 参数 | `packages/coding-agent/src/cli/args.ts` | `Args` 接口、`parseArgs()`、`printHelp()` 三处都要改 |
| 改启动顺序 | `packages/coding-agent/src/main.ts:605` | 旁路命令、迁移、会话、服务、模式分发 |
| 改系统提示词 | `packages/coding-agent/src/core/system-prompt.ts` | `buildSystemPromptSections()`；运行期覆盖在 `AgentSession._preparePromptAndToolLoadout()` |
| 改内置工具 | `packages/coding-agent/src/core/tools/` | 每个工具有 `createXTool()` 与 `createXToolDefinition()` 两套 |
| 改工具渲染 | `packages/coding-agent/src/core/tools/renderers/` | TUI 侧的 `renderCall`/`renderResult` |
| 改会话文件 | `packages/coding-agent/src/core/session-manager.ts` | entry 类型、索引、投影、分支 |
| 改压缩策略 | `packages/coding-agent/src/core/compaction/compaction.ts` | 阈值、切分、摘要提示词 |
| 改扩展 API | `packages/coding-agent/src/core/extensions/types.ts` | 事件联合类型与 `ExtensionAPI` |
| 改扩展加载 | `packages/coding-agent/src/core/resource-loader.ts`、`core/extensions/loader.ts` | 发现、jiti 加载、错误隔离 |
| 改 Pi 包安装 | `packages/coding-agent/src/core/package-manager.ts`、`pi-manifest.ts` | npm/git 来源、manifest、设置记录 |
| 新增模型/提供商 | `packages/ai/src/providers/`、`packages/ai/catalog/` | 目录是生成源，不要直接改 `models.generated.ts` |
| 改协议适配 | `packages/ai/src/api/` | 每个 API 家族一个文件，另有 `.lazy.ts` 懒加载包装 |
| 改流式解析 | `packages/ai/src/utils/sse.ts`、`streaming-json.ts`、`event-stream.ts` | SSE、增量 JSON、事件流 |
| 改鉴权 | `packages/ai/src/auth/`、`packages/coding-agent/src/core/auth-storage.ts` | 模型侧凭据解析与 CLI 侧存储 |
| 改终端渲染 | `packages/tui/src/tui.ts`、`tui-main-screen.ts`、`tui-alt-screen.ts` | 差量算法在两套屏幕实现里 |
| 改组件 | `packages/tui/src/components/` | 每个组件实现 `render(width)` |
| 改 RPC | `packages/coding-agent/src/modes/rpc/` | `rpc-mode.ts` 服务端，`rpc-client.ts` 客户端 |
| 改 SDK | `packages/coding-agent/src/core/sdk.ts`、`src/index.ts` | `createAgentSession()` 与导出类型 |
| 改 Durable | `packages/durable/src/harness/harness.ts`、`entries.ts`、`tasks.ts` | 提交、恢复、任务图 |
| 改 Chord 对象模型 | `packages/chord/src/` 的 contract/facet/store 相关目录 | 先读 `docs/design.md` 再动 |

## 磁盘与配置布局

默认 agent 目录是 `~/.pi/agent`，可用 `PI_CODING_AGENT_DIR` 覆盖（`packages/coding-agent/src/config.ts:630`）。

| 路径 | 内容 |
| --- | --- |
| `~/.pi/agent/auth.json` | 提供商凭据（API key / OAuth） |
| `~/.pi/agent/models.json` | 自定义模型与提供商覆盖 |
| `~/.pi/agent/settings.json` | 全局与默认设置 |
| `~/.pi/agent/sessions/` | 会话 JSONL，按 cwd 编码分组 |
| `~/.pi/agent/prompts/` | 用户提示词模板 |
| `~/.pi/agent/themes/` | 用户主题 |
| `~/.pi/agent/tools/` | 用户工具资源 |
| `~/.pi/agent/bin/` | 托管的 `fd`/`rg` 等二进制 |
| `~/.pi/agent/pi-debug.log` | 调试日志 |

会话目录的编码规则在 `getDefaultSessionDirPath()`（`session-manager.ts:592`）：cwd 去掉开头的分隔符，把 `/`、`\`、`:` 换成 `-`，再包上 `--`。例如 `/Users/me/proj` → `~/.pi/agent/sessions/--Users-me-proj--/`。

会话文件名是 `<ISO 时间戳，冒号与点替换为 ->_<sessionId>.jsonl`（`session-manager.ts:1092`）。`--session-dir`、`PI_CODING_AGENT_SESSION_DIR` 可覆盖目录。

## 关键数据结构

| 名称 | 位置 | 一句话 |
| --- | --- | --- |
| `Model<Api>` | `packages/ai/src/types.ts` | 提供商 + 模型 + 能力/限制元数据 |
| `Message` | `packages/ai/src/types.ts` | 模型可理解的消息联合 |
| `AssistantMessageEvent` | `packages/ai/src/types.ts` | token 级流事件 |
| `AgentMessage` | `packages/agent/src/types.ts` | 应用消息，可含自定义类型 |
| `AgentTool` | `packages/agent/src/types.ts` | 循环可执行的工具 |
| `AgentEvent` | `packages/agent/src/types.ts:528` | 回合/工具级事件 |
| `AgentSessionEvent` | `packages/coding-agent/src/core/agent-session.ts:210` | 会话级事件 |
| `ToolDefinition` | `packages/coding-agent/src/core/extensions/types.ts:605` | 扩展/UI 侧工具定义 |
| `SessionEntry` | `packages/coding-agent/src/core/session-manager.ts:183` | 会话文件中的一行 |
| `SessionContext` | 同上 | 从叶子回溯出的消息/模型/thinking |
| Durable `Entry` | `packages/durable/src/entries.ts` | 提交日志中的不可变条目 |
| Chord `Contract` | `packages/chord/src/` | 对象类型：参数、成员、版本 |

## 事件与钩子索引

Agent 层事件（`packages/agent/src/types.ts:528`）：

```text
agent_start
turn_start
message_start / message_update / message_end
tool_execution_start / tool_execution_update / tool_execution_end
turn_end
agent_end
```

扩展层事件（`packages/coding-agent/src/core/extensions/types.ts:1434`）比 Agent 事件更宽，常用的有：

| 类别 | 事件 |
| --- | --- |
| 输入 | `input`、`user_bash` |
| 运行 | `before_agent_start`、`agent_start`、`turn_start`、`turn_end`、`agent_end`、`agent_before_settle`、`agent_settled` |
| 消息 | `message_start`、`message_update`、`message_end` |
| 工具 | `tool_call`、`tool_result`、`tool_execution_start/update/end` |
| 模型 | `before_provider_request`、`before_provider_headers`、`after_provider_response`、`provider_stream_event` |
| 会话 | `session_start`、`session_before_switch`、`session_before_fork`、`session_before_tree`、`session_tree`、`session_compact`、`session_compact_failed`、`session_shutdown` |
| 资源 | `resources_discover`、`project_trust`、`mcp_servers_change` |
| UI | `ui_prompt_start`、`ui_prompt_end` |

不是每个事件都能改写主流程。返回值语义要看 `ExtensionAPI` 的签名：`tool_call` 可 `block`，`message_end` 可返回替换消息，`input` 可 `handled`/`transform`，其余多数是通知或只影响扩展自己的状态。

## 调试与观测

| 手段 | 做法 | 用途 |
| --- | --- | --- |
| JSON 事件流 | `pi --mode json "..."` | 看每条 `AgentSessionEvent` 的顺序与负载 |
| 启动计时 | `PI_TIMING=1 pi` | 打印各阶段耗时（`core/timings.ts`） |
| 启动基准 | `PI_STARTUP_BENCHMARK=1 pi` | 只初始化 TUI 后退出，用于性能回归 |
| 会话尾部 | `tail -n 5 "$PI_SESSION_FILE"` | 看最近落盘的 entry |
| 调试日志 | `~/.pi/agent/pi-debug.log` | 崩溃/诊断信息（`getDebugLogPath()`） |
| 离线 | `PI_OFFLINE=1 pi` | 禁用版本检查与模型目录刷新 |
| 单测 | `node node_modules/vitest/dist/cli.js --run test/xxx.test.ts` | 在包根目录运行指定测试 |
| 全量非 e2e | `./test.sh` | 隔离 HOME/npm 配置后跑 `packages/*` |
| 入口图检查 | `npm run check:entry-graphs` | 防止包入口意外引入重依赖 |

会话的 `PI_*` 环境变量（`PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`）只注入 LLM 可调用的 bash/powershell 工具，不注入用户手敲的 `!` 命令。这在排查“模型看到的模型名”时很有用。

## 术语表

| 术语 | 含义 |
| --- | --- |
| harness | 把模型、工具、会话、权限/扩展组合起来的外壳；Pi 自称 agent harness |
| run | 一次 `Agent.prompt()` 到 `agent_end` 的完整执行，可能包含多个 turn |
| turn | 一条 assistant 消息及其触发的工具结果 |
| transcript | 传给模型的完整消息序列；在 Pi 里系统提示词与工具声明也在其中 |
| entry | 会话文件中的一行；有 `id`/`parentId`，构成树 |
| projection | 从 entry 树按叶子回溯出的当前上下文 |
| compaction | 用摘要替换旧历史，追加一条 `compaction` entry，而不是重写文件 |
| branch summary | 切换分支时为被放弃的分支生成摘要 |
| steering | 运行中插话，当前工具批次结束后注入 |
| follow-up | 等 Agent 本来要停下时才注入 |
| preflight | 工具执行前的查找、参数解析/校验、`beforeToolCall` |
| finalize | 工具执行后的 `afterToolCall`、结果归一化、生成 toolResult |
| loadout | 当前激活的工具集合；变化会以 system message 告知模型 |
| facet | Chord 中一个插件对某个宿主的能力声明 |
| contract | Chord 中的对象类型：参数、成员、版本 |
| principal | Chord 调用的主体；对象按 principal key 隔离 |
| document | Chord 中对象拥有的具名 JSON 状态，事务写入 |
| execution env | Durable 中工具执行的环境抽象；本地或远程（SSH） |
| codemode | 在沙箱里运行模型写的 JS，用脚本编排工具调用 |
| virtual model | 扩展注册的模型别名/组合，最终路由到物理模型 |

## 常见误解

**“AgentSession 就是 Agent。”** 不是。`Agent` 在 `pi-agent-core`，负责循环与状态；`AgentSession` 在 `coding-agent`，负责会话、扩展、压缩、重试、持久化、UI 事件。前者可以被任何宿主复用，后者带产品语义。

**“会话 JSONL 的每一行都是一条消息。”** 不是。一行是一个 entry，可能是消息、模型切换、thinking 级别、usage、压缩摘要、分支摘要、label、context edit。消息只是其中一类。

**“压缩会重写会话文件。”** 不会。压缩追加一条 `compaction` entry，读取时从该 entry 之后重建上下文；旧历史仍在文件里，可导出、可审计。

**“切换模型会把历史转成新提供商的格式并保存。”** 转换发生在每次请求的 `convertToLlm`/provider 适配层，磁盘上的 entry 仍是统一消息。某些提供商特有的信息（thinking signature 等）可能在跨提供商时丢失，这是模型层的取舍，不是会话层的。

**“abort 会立即杀掉一切。”** 它请求中止，让循环生成 aborted 消息并正常走完 `turn_end`/`agent_end`/`agent_settled`。已经开始的工具能否停下，取决于工具是否响应 `AbortSignal`。

**“chord 是 coding-agent 的底层。”** 不是。`coding-agent` 的依赖里没有 `chord`/`durable`。它们是同一基础包上的另一条产品线，服务自托管、多进程、可恢复的场景。

**“扩展只是配置。”** 扩展是拥有完整进程权限的 TypeScript 代码。安装第三方 Pi 包等同于运行第三方代码；项目信任只控制加载，不提供沙箱。

## 接下来

- 想按调用顺序读：[端到端生命周期](./lifecycle.md)
- 想按层读：[项目全景](./architecture.md) → [pi-ai](./pi-ai.md) → [agent-core](./agent-core.md) → [coding-agent](./coding-agent.md)
- 想改产品行为：[会话](./sessions.md)、[工具](./tools.md)、[扩展](./extensions.md)、[TUI](./tui.md)
- 想做服务端/多进程：[平台化运行时](./platform.md)
