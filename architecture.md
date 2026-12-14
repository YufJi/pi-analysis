# Pi 全景：极简内核与分层扩展

> 分析基线：pi 1.9.1 · commit 7cf495dd7。本文引用的行号以该提交为准。

Pi 常被当成一个终端里的 coding agent，但仓库里的 `pi` 只是最上层的应用。真正支撑它的是 12 个可单独发布的包：模型访问、Agent 循环、终端渲染、持久化运行时、对象运行时、JSON Schema、遥测契约等。理解 Pi 的实现，先要看清这些包的边界，以及一次用户输入如何穿过它们。

<div class="fact-strip">
  <div><strong>12</strong><span>公共包（packages/）</span></div>
  <div><strong>5</strong><span>实验应用（apps/）</span></div>
  <div><strong>~27.9 万</strong><span>src TypeScript 行数</span></div>
  <div><strong>4</strong><span>运行模式：interactive / print / json / rpc</span></div>
</div>

## 核心结论

1. **四层调用链**：`coding-agent` 负责产品与生命周期，`pi-agent-core` 负责单次 Agent 循环，`pi-ai` 负责模型协议，`pi-tui` 负责渲染。每层用明确的数据结构通信，不共享内部状态。
2. **两组持久化路线并存**：`coding-agent` 用追加式 JSONL 会话树；`pi-durable` 用“先提交、再展示”的 entry log。二者共享 `pi-ai`，但互不依赖。
3. **内核只给机制，不给策略**：内置工具只有 8 个（`read/bash/powershell/edit/write/grep/find/ls`），sub-agent、plan mode、权限弹窗都由扩展实现。这是产品选择，也决定了扩展 API 必须足够强。
4. **同一份对话有四种表示**：LLM `Message`、应用层 `AgentMessage`、会话文件 `SessionEntry`、Durable `Entry`。区分它们，是读懂代码的关键。
5. **`chord` 不属于 CLI 依赖链**：`coding-agent` 不依赖 `chord` 或 `durable`。它们是同一套基础包上的另一条产品线，面向自托管、多进程、可热重载的应用。

## Pi 是什么，不是什么

README 的定位是 “a minimal, extensible agent harness that you can make your own”，并明确说不内置 sub-agents 与 plan mode（`README.md:15-19`）。这不是宣传语，而是代码里的取舍：

- 工具注册表只有八个名字（`packages/coding-agent/src/core/tools/index.ts:96`），没有 `task`、`todo`、`plan` 之类的一等工具。
- 策略能力通过扩展的事件钩子接入，例如 `tool_call` 可以在工具执行前阻断，`before_agent_start` 可以改写系统提示词（`packages/coding-agent/src/core/agent-session.ts:730-786`）。
- 运行时本身不判断“这个操作是否危险”。项目信任（project trust）只决定是否加载项目里的扩展、skills、提示词等资源，不限制工具行为；真正隔离要靠容器或扩展（见 [工具体系](./tools.md)）。

因此 Pi 的产品形态是四合一：交互式终端、一次性打印/JSON 输出、RPC 服务端、TypeScript SDK。四者共用同一个 `AgentSession`，只是输入输出适配器不同（`packages/coding-agent/src/main.ts:1042-1096`）。

## 仓库地图

按源码行数排序（只统计 `src/` 下的 `.ts`，不含测试和生成的数据文件）：

| 包 | 行数 | 角色 | 关键入口 |
| --- | ---: | --- | --- |
| `chord` | 87,151 | 跨进程对象运行时、插件热重载 | `src/index.ts`、`src/node/http/` |
| `coding-agent` | 80,758 | CLI、会话、工具、扩展宿主 | `src/main.ts`、`src/core/agent-session.ts` |
| `durable` | 36,299 | 可恢复的 Agent harness | `src/harness/harness.ts`、`src/entries.ts` |
| `ai` | 30,904 | 统一模型 API 与协议适配 | `src/models.ts`、`src/api/` |
| `tui` | 20,613 | 终端差量渲染与组件 | `src/tui.ts`、`src/components/` |
| `mcp` | 5,863 | 独立 MCP 客户端 | `src/client.ts`、`src/transports/` |
| `schema` | 4,852 | 无 `eval` 的 JSON Schema | `src/index.ts`、`src/compile.ts` |
| `codemode` | 4,085 | QuickJS/WASM 工具脚本沙箱 | `src/index.ts`、`src/runtime/vm.ts` |
| `env` | 3,262 | SSH 远程执行环境 | `src/remote-env.ts`、`daemon/` |
| `agent` | 2,549 | 有状态 Agent 与工具循环 | `src/agent.ts`、`src/agent-loop.ts` |
| `telemetry` | 1,630 | 显式 span/metric 契约 | `src/index.ts` |
| `evals` | 1,449 | 评测运行器与数据集 | `src/index.ts` |

`apps/` 下是另一回事：`p2` / `p2-mac` 是早期 Pi Durable 自托管 Web UI 原型，而 `p4`（连同原生外壳 `p4-mac` 与 `p4-windows`）是替代早期 `p3` 的完整多端产品层（详见 [p4 产品层与桌面外壳](./p4-app.md)）。它们不属于 CLI 的发布物，阅读 CLI 实现时可以先跳过。

## 分层与构建顺序

依赖关系不是按目录排的，而是按构建顺序排的。根 `package.json:15` 的 `build` 脚本给出了作者认可的拓扑：

```text
telemetry → schema → chord → tui → codemode → mcp → ai → durable → env → agent → coding-agent
```

把它画成分层图：

```text
┌─ 应用层 ───────────────────────────────────────────────────────────────┐
│ coding-agent: CLI / print / json / rpc / SDK                          │
├─ 编排层 ───────────────────────────────────────────────────────────────┤
│ agent-core: 单次运行循环、工具调度        durable: 提交日志、恢复、任务图 │
├─ 能力层 ───────────────────────────────────────────────────────────────┤
│ ai: 提供商/流协议      tui: 渲染      mcp: 协议客户端   codemode: 沙箱   │
├─ 平台层 ───────────────────────────────────────────────────────────────┤
│ chord: 对象/插件/链接/存储        env: 远程执行环境                      │
├─ 基础层 ───────────────────────────────────────────────────────────────┤
│ schema: JSON Schema 编译      telemetry: 显式上下文与指标                │
└────────────────────────────────────────────────────────────────────────┘
```

依赖是单向的：

- `agent` 只依赖 `ai` 与 `schema`。它不知道 CLI、会话文件、TUI 的存在。
- `coding-agent` 依赖 `agent`、`ai`、`tui`、`mcp`、`codemode`，但**不依赖** `chord`、`durable`、`env`。
- `durable` 依赖 `chord`、`ai`、`codemode`、`pi-images`、`schema`、`telemetry`；`env` 再依赖 `durable` 与 `chord`。
- `tui` 不依赖任何内部包，是纯终端库。
- 所有包版本锁步在 `1.9.1`，内部依赖写精确版本。这减少了“哪个组合能工作”的组合爆炸，代价是发布必须整体进行。

这张图解释了一个容易误读的现象：仓库里有两套“Agent 运行时”。`agent` 是无持久化的单次循环，服务 CLI；`durable` 是可恢复的会话运行时，服务服务器/多进程场景。它们不是替代关系，而是同一模型层上的两种执行语义。

## 一次输入如何穿过各层

以交互模式输入 `修复这个测试` 为例，主路径如下（细节见 [端到端生命周期](./lifecycle.md)）：

```text
键盘输入
  → InteractiveMode 收集并调用 AgentSession.prompt()
  → _prepareRun(): 检查压缩、触发 before_agent_start、构造 UserMessage、更新提示词/工具装载
  → Agent.prompt(messages)
  → runLoop(): 追加消息 → convertToLlm → streamFn(model, transcript)
  → pi-ai: 选择 provider/api → HTTP/SSE → AssistantMessageEvent 流
  → runLoop 聚合 assistant 消息 → 执行工具 → 追加 toolResult → 下一轮
  → AgentEvent 流
  → AgentSession._handleAgentEvent(): 持久化 entry、转发扩展、更新 UI
  → TUI 差量渲染
```

四个关键调用点：

| 阶段 | 代码位置 |
| --- | --- |
| 会话层接收输入 | `packages/coding-agent/src/core/agent-session.ts:2214` |
| 运行前准备与扩展钩子 | `packages/coding-agent/src/core/agent-session.ts:1994`、`:2040` |
| 低层循环 | `packages/agent/src/agent-loop.ts:172` |
| 模型流入口 | `packages/ai/src/models.ts` 的 `streamSimple` 实现（见 [pi-ai](./pi-ai.md)） |

注意 `AgentSession.prompt()` 不是简单地把字符串交给 Agent。它先经过扩展的 `input` 钩子、skills/模板展开、流式队列判断、模型与鉴权校验，然后才进入 `_startRun`。这一层承担了大量产品语义，是 CLI 与 SDK 的共同入口。

## 四组关键契约

### 1. 消息的四种形态

| 形态 | 定义位置 | 用途 |
| --- | --- | --- |
| `Message` | `packages/ai/src/types.ts` | 模型能理解的消息：`user`/`assistant`/`toolResult`/`system` |
| `AgentMessage` | `packages/agent/src/types.ts` | 应用消息：在 `Message` 上叠加自定义类型（通知、artifact、UI 状态） |
| `SessionEntry` | `packages/coding-agent/src/core/session-manager.ts:57-197` | 会话文件中的一行，带 `id`/`parentId`，构成树 |
| Durable `Entry` | `packages/durable/src/entries.ts` | 提交日志中的不可变条目，带任务/提交语义 |

`AgentMessage` 到 `Message` 的桥是 `convertToLlm`。它必须过滤掉纯 UI 消息，并把自定义类型转成模型可读的形态；契约要求它不能抛异常，失败也要返回安全回退值（`packages/agent/src/types.ts:200-235`）。这解释了一个常见疑问：为什么扩展能往对话里塞任意消息，却不会把模型请求打崩。

### 2. 事件的三个层级

```text
AssistantMessageEvent   token 级：text_delta / thinking_delta / toolcall_delta / done
        │  由 pi-ai 的流产生
        ▼
AgentEvent              回合级：agent_start / turn_start / message_* / tool_execution_* / agent_end
        │  由 agent loop 产生
        ▼
AgentSessionEvent       会话级：entry_appended / queue_update / compaction_* / auto_retry_* / agent_settled
        │  由 AgentSession 补充持久化与扩展语义
        ▼
TUI / JSON / RPC         消费方
```

三个层级不是冗余：`AssistantMessageEvent` 描述一次模型响应，`AgentEvent` 描述一轮工具调用，`AgentSessionEvent` 描述会话状态（哪些内容已落盘、是否在重试、上下文是否被压缩）。消费方按需订阅，不需要理解全部。

### 3. 工具的两层定义

扩展作者写的是 `ToolDefinition`（`packages/coding-agent/src/core/extensions/types.ts:610`），包含渲染函数、UI 元数据、扩展上下文；运行时拿到的是 `AgentTool`（`packages/agent/src/types.ts`），只保留执行、参数 schema、并发策略。`tool-definition-wrapper.ts` 负责桥接。这样 `agent` 不需要知道 TUI 如何画工具结果，`coding-agent` 也不需要重写循环。

### 4. 存储的两种语义

- **会话文件**是“发生过什么”的日志。写入是追加，读取时从叶子回溯出上下文；压缩不是重写文件，而是追加一条摘要条目（见 [会话与压缩](./sessions.md)）。
- **Durable 日志**是“承诺过什么”的日志。输入先获得提交，再由任务执行；进程死亡后按日志恢复，未知结果的模型请求按失败尝试重试（见 [平台化运行时](./platform.md)）。

前者优化交互式编辑与分支，后者优化崩溃恢复与多客户端一致性。把两者混为一谈，会误判很多设计。

## 五条设计原则

### 机制内核，策略外置

`agent` 的循环支持 hooks、队列、并发策略，但不决定“要不要问用户”“要不要阻止这个工具”。这些由 `AgentSession` 把扩展钩子接到 `beforeToolCall`/`afterToolCall` 上完成（`packages/coding-agent/src/core/agent-session.ts:723-793`）。好处是内核小、可嵌入；代价是产品行为分散在扩展与宿主代码里。

### 状态与循环分离

`Agent` 持有可变状态与订阅者，`agentLoop` 是无状态的异步生成器式循环，二者通过 `AgentContext` 快照交互（`packages/agent/src/agent.ts:194`、`packages/agent/src/agent-loop.ts:111`）。这让“同一份上下文跑一次循环”可以被测试、被嵌套、被 Durable 复用，而不必构造完整 Agent。

### 追加式日志优先

会话文件只追加、不改写；Durable 的 entry 不可变。二者都用“记录事实，再投影状态”的方式处理历史。这样做的直接收益是崩溃后仍能读到一致前缀；代价是读取要重放、压缩要新增条目、导出要理解版本。

### 显式传参，不靠全局

`pi-telemetry` 不提供全局 current span，所有 API 显式接收 `TelemetryContext`；Chord/Durable 的每个异步调用都接收 `Context`；模型鉴权由 `ModelRuntime` 解析后注入请求，而不是在 HTTP 层读环境变量。这让同一进程可以同时服务多个租户/会话，也让测试不需要清理全局状态。代价是 API 更啰嗦。

### 默认不沙箱，边界显式

Pi 以启动它的用户权限运行。项目信任只控制资源加载，不控制工具执行；安全边界由容器、SSH 环境或扩展提供（`README.md:88-96`）。这是一个有意的产品决定：不假装拥有操作系统级隔离，而是把隔离交给真正能提供它的层。

## 工程化

仓库用 npm workspaces 管理，TypeScript 源码直接以 `.ts` 导入，构建时用 `tsc` 输出 `dist/`。关键约束集中在根脚本：

- `npm run build` 按拓扑顺序构建 11 个包；`build:offline` 跳过模型目录的网络刷新。
- `npm run check` 串起 Biome、依赖固定检查、运行时依赖检查、TS 相对导入检查、入口图检查、安装锁校验、两次 `tsc --noEmit`、浏览器冒烟测试（`package.json:20`）。
- 测试统一走 `./test.sh`，它用临时 `HOME`、临时 npm 配置和干净环境变量隔离副作用；不建议直接跑完整 `npm test`。
- 供应链策略是“依赖变更即代码变更”：直接依赖精确版本、`save-exact`、安装锁从根 lockfile 生成、安装默认 `--ignore-scripts`、定时 `npm audit`。
- 模型目录是生成物：`packages/ai/catalog/` 是源，`models.generated.ts` 与 `src/providers/data/` 由脚本生成；Nix 构建另有一份离线 pin。

这些规则写在 `AGENTS.md` 与 `CONTRIBUTING.md` 里，并被脚本强制执行。它们解释了为什么一个“极简”产品仍有相当重的工程基础设施：可扩展性和供应链安全都需要机械保障。

## 代价与边界

- **概念数量**：四层消息、三层事件、两种持久化，对首次阅读者是负担。但每一组都对应一个真实约束，删掉会让另一层泄漏。
- **扩展即权限**：扩展是 TypeScript 模块，拥有与 Pi 进程相同的文件、网络、进程权限。`pi install` 的信任提示不是沙箱。生产环境应把 Pi 放进容器或受控环境。
- **锁步版本**：12 个包同版本发布，内部依赖精确匹配。简化了兼容性，也意味着不能单独升级某个底层包。
- **两条产品线**：`chord`/`durable` 的复杂度远高于 CLI 所需。它们服务的是自托管、多进程、可恢复的场景；读 CLI 时不需要先读完它们。
- **实验性边界**：`durable` 标注 experimental，`p2`/`p3` 是原型或进行中的继任者。文档中涉及的 API 可能随版本变化。

## 阅读路线

| 你想回答的问题 | 先读 |
| --- | --- |
| 一次请求到底怎么走到模型？ | [端到端生命周期](./lifecycle.md) |
| 模型层如何屏蔽十几家提供商？ | [pi-ai](./pi-ai.md) |
| Agent 循环如何调度工具、处理中断？ | [pi-agent-core](./agent-core.md) |
| CLI 如何启动、四种模式如何共用会话？ | [coding-agent](./coding-agent.md) |
| 会话文件长什么样、压缩怎么做？ | [会话、持久化与压缩](./sessions.md) |
| 工具有哪些边界、系统提示词怎么拼？ | [工具体系与提示词](./tools.md) |
| 终端界面为什么能无闪烁更新？ | [pi-tui](./tui.md) |
| 扩展、skills、Pi 包如何工作？ | [扩展生态](./extensions.md) |
| Durable/Chord 解决什么问题？ | [平台化运行时](./platform.md) |

## 代码地图

| 主题 | 文件 | 作用 |
| --- | --- | --- |
| 包拓扑 | `package.json:15` | 构建顺序即依赖顺序 |
| CLI 主流程 | `packages/coding-agent/src/main.ts:606` | 参数、启动、模式分发 |
| 会话门面 | `packages/coding-agent/src/core/agent-session.ts:432` | 产品语义与 Agent 的粘合层 |
| 低层循环 | `packages/agent/src/agent-loop.ts:172` | 一次运行的 turn/工具调度 |
| 模型门面 | `packages/ai/src/models.ts` | provider 注册与流调用 |
| 终端渲染 | `packages/tui/src/tui.ts` | 组件树与差量输出 |
| 会话日志 | `packages/coding-agent/src/core/session-manager.ts:999` | JSONL 树、投影、分支 |
| 持久运行时 | `packages/durable/src/harness/harness.ts` | 提交、恢复、任务图 |
| 对象运行时 | `packages/chord/src/index.ts` | contract/facet/store/link |
| 工具契约 | `packages/coding-agent/src/core/extensions/types.ts:610` | 扩展侧工具定义 |
| 运行时工具 | `packages/agent/src/types.ts`（`AgentTool`） | 循环侧工具定义 |
| 基础 schema | `packages/schema/src/index.ts` | 工具参数与 contract 的校验 |
