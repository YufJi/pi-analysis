# 端到端生命周期：一条消息如何变成回答

> 分析基线：pi 1.6.1 · commit ef17a41ad。本文引用的行号以该提交为准。

前面的[全景篇](./architecture.md)给出了分层。这一篇只做一件事：跟踪一次真实输入，从进程启动、会话装配、提示词构造、模型流式响应、工具执行，到事件渲染与落盘，逐段说明谁在什么时候做了什么。中间会指出几个容易误判的顺序问题，例如“UI 先看到消息还是磁盘先写入”。

## 核心结论

1. 进程侧只有一条主线：`main()` 解析参数、确定模式、装配服务、创建 `AgentSession`，最后交给四个模式之一。
2. 一次提交不是一次 LLM 调用。`AgentSession._startRun()` 外面还套着 retry、compaction、队列与 `agent_settled` 边界；内部才是 `Agent.prompt()` 与多轮工具循环。
3. 事件流过三层，顺序固定：扩展钩子 → 会话监听者（UI/JSON/RPC）→ 会话持久化。也就是说，屏幕更新发生在 `appendMessage` 之前。
4. 工具调用不是等模型结束后才解析的：流式 `toolcall_delta` 先进入部分消息，`done` 后统一 finalize；并行批次里 `tool_execution_end` 按完成顺序发出，而 toolResult 消息仍按模型给出的顺序排列。
5. 中止不是“杀掉请求”这么简单：它会生成 `stopReason: "aborted"` 的 assistant 消息，走完 `turn_end`/`agent_end`，并让 `agent_settled` 把运行状态清干净。

## 0. 进程启动与模式判定

入口是 `packages/coding-agent/src/main.ts` 的 `main()`（`:605`）。真正开始前有一串“旁路命令”：

```text
main(args)
  ├─ runAuthCommand(args)            // pi auth ...
  ├─ handlePackageCommand(args)      // pi install/update ...
  ├─ handleConfigCommand(args)       // pi config ...
  ├─ args[0] === "mcp"               // 懒加载 MCP 命令
  ├─ parseArgs(args)                 // 普通会话参数
  ├─ --version / --export            // 提前退出
  └─ resolveAppMode()                // interactive | print | json | rpc
```

`resolveAppMode()`（`main.ts:101`）的规则很直接：`--mode rpc` 优先；`--mode json` 次之；`--print`、stdin 非 TTY、stdout 非 TTY 任一成立就走 print；否则 interactive。随后 `main.ts:700` 决定是否接管 stdout。非交互且不是纯元信息命令时，`takeOverStdout()` 会把 `console.log` 之类重定向到 stderr，避免污染机器可读输出。

接着是会话真正依赖的环境：

```text
cwd = process.cwd()
agentDir = getAgentDir()                         // 通常是 ~/.pi/agent
runMigrations(cwd)                               // auth/session 等迁移
SettingsManager.create(cwd, agentDir)            // 启动期设置
sessionDir = --session-dir / PI_SESSION_DIR / settings
sessionManager = createSessionManager(...)       // 新建/恢复/fork/continue
```

注意 `createSessionManager()`（`main.ts:399`）发生在运行时服务之前。原因是 `--session`/`--resume` 可能选中另一个项目的会话，而项目级设置、扩展、模型都必须以该会话的 cwd 为准。`main.ts:732-776` 的注释明确说明了这个顺序约束。缺失 cwd 的会话会走交互式选择：继续（打开）、fork 到当前目录、或退出。

## 1. 服务图与会话创建

`createRuntime` 工厂（`main.ts:801`）在首次启动以及 `/new`、`/resume`、`/fork` 时都会重新执行。它做四件事：

1. 解析项目信任（project trust）。只有存在“需要信任才能加载的项目资源”时才询问；否则用缓存/设置/默认值。
2. 调 `createAgentSessionServices()`（`packages/coding-agent/src/core/agent-session-services.ts:135`），构建 `ModelRuntime`、`SettingsManager`、`DefaultResourceLoader`，并 `await resourceLoader.reload()`。扩展在这个阶段被加载，扩展注册的 provider/virtual model 也在这里进入 `ModelRuntime`。
3. 解析模型作用域（`--models` 或设置里的 enabled models），构造 `CreateAgentSessionOptions`。
4. 调 `createAgentSessionFromServices()` → `createAgentSession()`（`packages/coding-agent/src/core/sdk.ts:191`），得到 `AgentSession` 与 `AgentSessionRuntime`。

`AgentSession` 的构造函数（`packages/coding-agent/src/core/agent-session.ts:522`）完成最后一段接线：

```text
new Agent(...)                      // pi-agent-core 的实例
agent.subscribe(this._handleAgentEvent)
agent.beforeToolCall = ...
agent.afterToolCall = ...
_buildRuntime()                     // 工具注册表、系统提示词选项、扩展绑定
_restoreToolsFromTranscript()       // 恢复上次的工具装载
```

到这里，进程已经有了：一个持久化会话、一个模型运行时、一个资源/扩展运行时、一个带工具与系统提示词的 Agent。接下来只是选择把它们接到哪种 I/O。

## 2. 四种模式的分发

`main.ts:1033-1086` 是最终分叉：

| 模式 | 入口 | 输入 | 输出 |
| --- | --- | --- | --- |
| RPC | `runRpcMode(runtime)` | stdin 上的 JSON-RPC | stdout 上的 JSON 事件/响应 |
| Interactive | `new InteractiveMode(runtime, ...)` → `run()` | 终端 TUI | 终端 TUI |
| Print | `runPrintMode(runtime, { mode: "text" })` | 初始消息/参数 | 最终文本 |
| JSON | `runPrintMode(runtime, { mode: "json" })` | 初始消息/参数 | 每条会话事件的 JSONL |

四种模式共享 `AgentSession`，差异只在“消息从哪来、事件往哪去”。`runPrintMode()`（`packages/coding-agent/src/modes/print-mode.ts:34`）订阅会话事件；`mode === "json"` 时把每个事件经 `toJsonEvent()` 序列化后写 stdout，`text` 模式只保留最后的 assistant 文本。交互模式则在 `InteractiveMode.run()`（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1274`）里先 `init()`，处理初始消息，然后进入 `getUserInput()` 循环。

## 3. 从键盘到 `prompt()`

交互模式的提交逻辑在 `interactive-mode.ts:3540-3590` 附近。它会先处理几类特殊输入：

- `!command` / `!!command`：直接执行 bash，`!!` 的结果不进入模型上下文。
- 正在压缩（compaction）时：普通输入排队，扩展命令仍立即执行。
- 正在流式输出时：普通输入走 `session.prompt(text, { streamingBehavior: "steer" })`，即“插话”，在当前工具批次结束后注入。
- 空闲时：正常 `session.prompt(text)`。

`AgentSession.prompt()`（`agent-session.ts:2177`）先做输入侧预处理：

```text
prompt(text)
  ├─ 扩展命令？(/xxx) → 直接执行，不进入 LLM
  ├─ 压缩中？ → 抛错（避免压缩与提交交错）
  ├─ _preparePrompt()
  │    ├─ 扩展 input 钩子（可拦截/改写）
  │    ├─ /skill:name 与提示词模板展开
  │    ├─ 流式中？ → steer/followUp 入队
  │    ├─ 模型与鉴权校验
  │    └─ 返回 trigger
  └─ _startRun(trigger)
```

`steer` 与 `follow-up` 的差别是语义而不是实现细节：steering 在当前 assistant 回合的工具执行完后、下一次模型请求前注入；follow-up 要等 Agent 本来就要停下时才注入（`packages/agent/src/types.ts` 的 `getSteeringMessages`/`getFollowUpMessages` 契约）。这解释了为什么按 Enter 插话能改变 Agent 的下一步，而 Alt+Enter 只是排队。

## 4. `_prepareRun()`：模型看到什么，在这里决定

`_startRun()`（`agent-session.ts:1958`）先把 `_isAgentRunActive` 置真，然后调用 `_prepareRun()`（`:2011`）。这是整条链里最“产品化”的一段：

```text
_prepareRun(trigger)
  ├─ 如果上一条 assistant 存在 → _checkCompaction()（补做被中止的压缩）
  ├─ extensionRunner.emitBeforeAgentStart(trigger, systemPromptOptions)
  │    ├─ 可改 systemPromptOptions / selectedTools
  │    └─ 可追加消息
  ├─ 归一化图片（按当前模型限制缩放）
  ├─ 构造 UserMessage（文本 + 图片）
  ├─ 加入 pending nextTurn 消息与扩展追加消息
  ├─ _preparePromptAndToolLoadout() → 生成 system prompt sections / 工具变更消息
  └─ 返回 messages[]
```

关键点在 `_preparePromptAndToolLoadout()`（`:1836`）：它调用 `buildSystemPromptSections()`（`packages/coding-agent/src/core/system-prompt.ts`）生成结构化提示词，再与当前工具集合比对。如果工具声明变了，会生成一条 system message 告知模型“新增/移除了哪些工具”。这不是装饰：transcript 里的 system message 是模型看到工具清单的唯一来源，`context.tools` 只是运行时能执行什么（`packages/agent/src/agent-loop.ts:332-372`）。

## 5. `Agent.prompt()`：生命周期与队列

`_startRun()` 随后调用 `this.agent.prompt(messages)`（`packages/agent/src/agent.ts:382`）。`Agent` 负责：

- 把输入规范化为 `AgentMessage[]`；
- 若上一次运行还在进行，按 steer/follow-up 入队；
- 否则 `runWithLifecycle()`（`agent.ts:517`）设置 `isStreaming`、创建 `AbortController`、发 `agent_start`，再调用低层循环；
- `finally` 中发 `agent_end`、清理状态、resolve `waitForIdle`。

`agent_start` 是一个容易被忽略的同步点。`AgentSession` 在 `_handleAgentEvent` 里看到 `agent_start` 时，如果此前已经请求过 abort，就立即 `agent.abort()`（`agent-session.ts:1170`）。这样即使中止发生在 `before_agent_start` 钩子执行期间，也能力争在第一次模型请求前停下来。

## 6. 低层循环与模型流

`runLoop()`（`packages/agent/src/agent-loop.ts:172`）是双层循环：

```text
outer while (true)                       // follow-up / 显式 continuation
  inner while (hasMoreToolCalls || pending)
    turn_start
    declareToolChanges()                 // 工具声明变化 → system message
    prepareRequest()                     // 请求前最后一次替换 context/model
    streamAssistantResponse()            // 模型流
    if stopReason error/aborted → turn_end, agent_end, return
    if toolCalls → executeToolCalls()    // 串行或并行
    turn_end
    finishTurn() / getSteeringMessages()
  getFollowUpMessages()                  // 没有工具调用后是否继续
  if none → agent_end
```

`streamAssistantResponse()`（`:390`）是模型层与 Agent 层的接缝：

1. `transformContext(messages)`：可在 `AgentMessage` 级别裁剪/注入上下文；
2. `convertToLlm(messages)`：过滤 UI 消息、转换自定义类型；
3. `getApiKey(provider)`：每次请求重新取，支持会过期的 OAuth token；
4. `streamFunction(model, context, options)`：默认是 `Models.streamSimple` 绑定；
5. 消费 `AssistantMessageEvent`：`start` 推入部分消息并 `message_start`；`text_delta`/`thinking_delta`/`toolcall_delta` 走 `message_update`；`done`/`error` 落最终消息并 `message_end`。

模型层内部（`packages/ai/src/models.ts:958`）再按 provider 找到 `Api` 实现，注入鉴权、身份头、重试与 abort。协议适配、SSE 解析、增量 JSON 在 [pi-ai](./pi-ai.md) 里展开。

## 7. 工具阶段

一次 assistant 消息可能带多个 `toolCall`。`executeToolCalls()`（`agent-loop.ts:518`）先做决定：

- 全局 `toolExecution === "sequential"`，或批次里任一工具声明 `executionMode: "sequential"` → 全串行；
- 否则并行。

并行路径（`:592`）的顺序值得记住：

```text
for each toolCall:            // 串行预检
  tool_execution_start
  prepareToolCall()           // 查工具、解析/校验参数、beforeToolCall
  if 预检失败 → tool_execution_end(error) 立即发出
  else → 启动 execute()，不 await

然后并发等待：
  完成一个 → afterToolCall → tool_execution_end（完成顺序）
  全部完成 → 按 assistant 源顺序生成 toolResult 消息并 emit message_start/end
```

因此 UI 看到工具完成的顺序可能与消息历史顺序不同；历史必须与模型的 toolCall 顺序一致，否则下一轮请求对不上。`tool_execution_end` 的 `durationMs` 用单调时钟测量，也是在这里产生的。

工具执行前，`AgentSession` 装的 `beforeToolCall` 会把扩展的 `tool_call` 钩子接进来（`agent-session.ts:707`）。扩展返回 `{ block: true }` 时不会执行工具，而是生成一条错误 toolResult；返回 `{ terminate: true }` 则参与“整批都终止才提前结束”的判定。

## 8. 事件扇出：扩展、UI、持久化

低层循环 `emit` 的每个 `AgentEvent` 都进入 `AgentSession._handleAgentEvent()`（`agent-session.ts:1168`）。顺序是：

```text
AgentEvent
  ├─ nested tool call 记账（若有）
  ├─ 队列状态更新（user message 出队）
  ├─ _emitExtensionEvent(event)        // await 扩展钩子
  ├─ _emit(event)                      // 同步通知 UI/JSON/RPC 监听者
  └─ 若 message_end：
       ├─ custom → appendCustomMessageEntry
       ├─ system/user/assistant/toolResult → appendMessage
       └─ 记录 entryId，更新 retry/overflow 状态
```

这解释了一个常见困惑：为什么 `message_end` 的 UI 回调里可能还读不到刚落盘的那条 entry。持久化在监听者之后发生；需要 entry id 的代码走 `_entryIdsByMessage` 或 `_findPersistedMessageEntryId()` 反查。压缩、分支摘要、bash 结果则不在这里写入，它们由各自路径显式追加。

`appendMessage()`（`session-manager.ts:1226`）会生成 entry id、写 JSONL、更新内存索引。写入不是“整文件重写”，而是追加一行；索引与树结构在内存中维护。

## 9. 回合结束之后：重试、压缩、队列

`Agent.prompt()` 返回并不等于 `_startRun()` 结束。`_startRun()` 在 `agent.prompt()` 之后还有一个循环（`agent-session.ts:1985-1996`）：

```text
while !abort:
  if _handlePostAgentRun():        // 可重试错误？需要压缩？还有队列？
      agent.continue()
      continue
  if !_runBeforeSettleBoundary(): break   // agent_before_settle 扩展钩子
  agent.continue()
```

`_handlePostAgentRun()` 处理三类“还没完”：

- **可重试错误**：`_prepareRetry()` 设置退避与重试计数，下一次 `agent.continue()` 重发；连续失败到上限后发出 `auto_retry_end`。
- **上下文超限/接近阈值**：`_checkCompaction()` 生成摘要条目，重建上下文，再继续。
- **队列里还有消息**：Agent 在 `agent_end` 前已经尽量排空，但扩展的 `agent_end` 处理器可能又入队，需要新 run。

最后 `_emitAgentSettled()` 发 `agent_settled`，把 `isStreaming` 置假、resolve `waitForIdle`，并执行在 settle 期间延迟的 `prompt()` 请求。`AgentSession.waitForIdle()` 等的是这个边界，不是 `agent_end`。

## 10. 中止、退出与清理

中止有两个入口：用户按 Ctrl+C，或扩展/宿主调用 `session.abort()`。`AgentSession.abort()`（`:2616`）会：

1. 标记 `_agentRunAbortRequested`；
2. 中止当前模型流或工具；
3. 让低层循环生成 `stopReason: "aborted"` 的 assistant 消息并正常走完 `turn_end`/`agent_end`；
4. 在 `_startRun` 的 `finally` 里清 retry 状态、flush 待处理消息、发 `agent_settled`。

交互模式退出时还有额外的清理：停止 TUI、关闭扩展、`runtime.dispose()`、停止主题 watcher。print/json 模式走 `runPrintMode()` 的 `disposeRuntime()`，并对 SIGTERM/SIGHUP 做了“二次信号才强杀”的处理（`print-mode.ts:60-90`）。RPC 模式常驻，直到 stdin 关闭或显式 shutdown。

## 一张总的时序图

```text
用户                InteractiveMode        AgentSession             Agent/loop              pi-ai
 │  Enter               │                      │                       │                      │
 ├─────────────────────>│                      │                       │                      │
 │                      ├─ session.prompt ────>│                       │                      │
 │                      │                      ├─ input hooks/模板展开  │                      │
 │                      │                      ├─ _prepareRun           │                      │
 │                      │                      │   ├─ compaction check  │                      │
 │                      │                      │   ├─ before_agent_start│                      │
 │                      │                      │   └─ prompt sections   │                      │
 │                      │                      ├─ agent.prompt ───────>│                      │
 │                      │                      │                       ├─ agent_start         │
 │                      │                      │                       ├─ turn_start          │
 │                      │                      │                       ├─ stream ────────────>│
 │                      │<─ message_update ────┤<─ message_update ─────┤<─ deltas ────────────┤
 │                      │   (TUI 差量渲染)      │                       │                      │
 │                      │                      │                       ├─ tool_execution_*    │
 │                      │<─ tool events ───────┤<─ tool events ────────┤                      │
 │                      │                      ├─ appendMessage(JSONL)  │                      │
 │                      │                      │                       ├─ turn_end             │
 │                      │                      │                       └─ agent_end            │
 │                      │<─ agent_settled ─────┤                       │                      │
```

## 边界情况清单

| 场景 | 行为 | 关键位置 |
| --- | --- | --- |
| 流式中再次输入 | Enter 走 steer，Alt+Enter 走 follow-up；不打断当前工具批次 | `interactive-mode.ts:3580`、`:4757` |
| 输出被 token 上限截断 | 整批 toolCall 都不执行，逐个返回错误结果，提示模型重发 | `agent-loop.ts:488` |
| 工具参数非法 | 预检阶段失败，工具不执行，直接生成错误 toolResult | `agent-loop.ts:708` |
| 模型返回 error | 走 `turn_end` + `agent_end`；会话层可重试 | `agent-loop.ts:254`、`agent-session.ts:3936` |
| 上下文超限 | 会话层压缩后 `agent.continue()` | `agent-session.ts:3121` |
| 用户中止 | 生成 aborted 消息并正常收尾，不丢已落盘历史 | `agent-session.ts:2616` |
| 扩展在 `agent_end` 入队 | `_handlePostAgentRun()` 触发新的 continue | `agent-session.ts:2064` |
| 会话 cwd 不存在 | 交互模式提示继续/fork/退出；非交互直接报错 | `main.ts:743-767` |

## 代码地图

| 主题 | 文件 | 作用 |
| --- | --- | --- |
| 启动与模式 | `packages/coding-agent/src/main.ts:605` | 旁路命令、服务、模式分发 |
| 会话门面 | `packages/coding-agent/src/core/agent-session.ts:409` | 输入预处理、运行编排、事件扇出 |
| 提交入口 | `packages/coding-agent/src/core/agent-session.ts:2177` | `prompt()` |
| 运行前准备 | `packages/coding-agent/src/core/agent-session.ts:2011` | 压缩、钩子、系统提示词、工具装载 |
| Agent 生命周期 | `packages/agent/src/agent.ts:517` | `runWithLifecycle` |
| 低层循环 | `packages/agent/src/agent-loop.ts:172` | turn、工具、队列 |
| 模型流 | `packages/agent/src/agent-loop.ts:390` | `transformContext`/`convertToLlm`/stream |
| 模型门面 | `packages/ai/src/models.ts:958` | `Models.streamSimple` |
| 事件处理 | `packages/coding-agent/src/core/agent-session.ts:1168` | 扩展/UI/持久化顺序 |
| 持久化 | `packages/coding-agent/src/core/session-manager.ts:1226` | 追加 entry |
| 压缩触发 | `packages/coding-agent/src/core/agent-session.ts:3121` | `_checkCompaction` |
| 重试 | `packages/coding-agent/src/core/agent-session.ts:3936` | `_prepareRetry` |
| 交互输入 | `packages/coding-agent/src/modes/interactive/interactive-mode.ts:3540` | `!`、steer、普通提交 |
| print/json | `packages/coding-agent/src/modes/print-mode.ts:34` | 单次输出与事件序列化 |

## 继续阅读

- 想看模型层如何把不同协议压成同一种流：[pi-ai](./pi-ai.md)
- 想看循环内部的状态与 hooks：[pi-agent-core](./agent-core.md)
- 想看会话文件与压缩算法：[会话、持久化与压缩](./sessions.md)
- 想看 CLI 的启动细节与四种模式：[coding-agent](./coding-agent.md)
- 想看工具的参数、截断与渲染：[工具体系与提示词](./tools.md)
