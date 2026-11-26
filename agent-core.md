# pi-agent-core：Agent 运行时

> 分析基线：pi 1.6.1，git commit `ef17a41ad`。  
> 范围：`packages/agent` 的源码与测试；行号以该 commit 为准。

`pi-agent-core` 是 pi 的 agent 运行时。它不实现 provider、不管理 CLI 会话文件，也不定义具体工具，只负责四件事：维护 transcript、驱动一次或多次模型请求、执行模型请求的工具、把运行过程变成可消费的事件。源码六个文件约 2.5k 行，中心是 `Agent` 类与 `agent-loop.ts` 里的 `runLoop`。

核心结论：

1. **transcript 才是模型看到的事实源。** 系统提示词和工具声明都放在 system message 里；`Agent.state.tools` 只是可执行集合，每次请求前由 `declareToolChanges()` 把差异写回 transcript。
2. **`Agent` 是有状态门面，`agentLoop` 是无跨调用状态的算法。** `Agent` 额外提供事件监听、队列、运行中止和状态投影；真正的请求/工具循环在 `agent-loop.ts`。
3. **一轮等于一条 assistant 消息及其工具批次。** 并行模式下，工具预检串行，执行并发；`tool_execution_end` 按完成顺序发出，toolResult 消息按 assistant 源顺序落盘。
4. **工具失败进入上下文，运行失败结束运行。** 工具抛错、校验失败、被 hook 阻止都会变成 error toolResult；assistant 的 `stopReason` 为 `error`/`aborted` 才走硬退出。
5. **`streamFn` 是唯一 provider 边界。** 它把流式协议、失败编码和 provider 选择都挡在循环之外；代价是这些契约只能靠文档和调用方遵守，不能由类型系统强制。

## 分层与状态模型

### Agent 与 agentLoop 的职责边界

`Agent` 的注释说它“拥有 transcript、发出事件、执行工具”，但源码里工具执行不在 `Agent` 类内，而在 `agent-loop.ts`。更准确的分工是：

- `Agent` 持有 `_state`、`activeRun`、`listeners`、`steeringQueue`、`followUpQueue`（`packages/agent/src/agent.ts:194`）。它把 state 的数组复制成一次运行的快照，构造 `AgentLoopConfig`，然后调用 `runAgentLoop` 或 `runAgentLoopContinue`（`packages/agent/src/agent.ts:441`、`packages/agent/src/agent.ts:457`）。
- `runAgentLoop` / `runAgentLoopContinue` 是真正的异步算法，持有本轮运行的局部变量 `currentContext`、`config`、`lastCompletedTurn`、`explicitContinuation`（`packages/agent/src/agent-loop.ts:172`）。它们调用 `streamAssistantResponse()` 和 `executeToolCalls()`，并通过 `emit` 把事件交出去。
- `agentLoop` / `agentLoopContinue` 只是把 `runAgentLoop` 包成 `EventStream` 的便捷层：`stream.push(event)`，完成时 `stream.end(messages)`（`packages/agent/src/agent-loop.ts:47`、`packages/agent/src/agent-loop.ts:80`）。

`Agent` 没有使用 `agentLoop` 包装，而是直接调用 `runAgentLoop` 并传入自己的异步 `emit`（`packages/agent/src/agent.ts:446`）。这决定了一个关键差异：

```text
agentLoop(...)                     runAgentLoop(..., emit, ...)
  EventStream.push(event)            await emit(event)
  不等待消费者                         emit 可以是异步屏障
  ↓                                  ↓
消费者慢，生产者继续                  消费者完成，循环才继续
```

`agentLoop` 的 `stream.push` 不等待消费端，因此 README 所说的“低层流是观察性的”成立：事件顺序保留，但消费端处理不是生产者屏障（`packages/agent/src/agent-loop.ts:60`）。`runAgentLoop` 的 `emit` 被 `await`，所以它本身支持背压；`Agent` 正是用这一点让 `message_end` 的异步监听器在工具预检前完成。

可以用下面的分层图概括三份状态：

```text
┌─────────────────────────────────────────────────────────────┐
│ Agent（agent.ts）                                            │
│  _state.messages / model / tools / isStreaming / errorMessage│
│  activeRun = { promise, resolve, abortController }           │
│  listeners: Set<listener>   steeringQueue / followUpQueue     │
└───────────────┬─────────────────────────────────────────────┘
                │ runWithLifecycle
                │ createContextSnapshot()：复制 messages/tools 数组
                │ processEvents(event)：先改 state，再按注册顺序 await
                ▼
┌─────────────────────────────────────────────────────────────┐
│ runLoop（agent-loop.ts）                                     │
│  currentContext.messages：本轮请求与 hook 看到的上下文        │
│  newMessages：本次 run 的返回值，进入 agent_end.messages      │
│  lastCompletedTurn：prepareNextTurn/finishTurn 的输入         │
└───────────────┬─────────────────────────────────────────────┘
                │ StreamFn(model, TranscriptContext, options)
                ▼
┌─────────────────────────────────────────────────────────────┐
│ pi-ai / streamProxy / faux provider                          │
│  AssistantMessageEventStream：start/delta/done/error          │
└─────────────────────────────────────────────────────────────┘
```

注意中间层不是 `Agent.state.messages` 本身。`createContextSnapshot()` 在运行开始时复制数组（`packages/agent/src/agent.ts:469`），`runLoop` 后续只改这份副本；`Agent.processEvents()` 在 `message_end` 时把消息追加到 `_state.messages`（`packages/agent/src/agent.ts:585`）。因此：

- 一次运行内，`currentContext` 是权威；`state.messages` 是事件投影。
- 运行中直接改 `state.messages`、`state.tools`、`state.model` 不会改变正在进行的循环。下一次 `prompt()`/`continue()` 才会重新取快照。
- 监听器在 `message_end` 时看到 `state.messages` 已包含该消息，但 `beforeToolCall` 的 `context` 来自 `currentContext`，两者可能不同。

### streamFn 契约

`StreamFn` 的签名是：

```ts
type StreamFn = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
```

它接收的不是 pi-ai 的原始 `Context`，而是已经归一化的 `TranscriptContext`：`systemPrompt` 和 `tools` 必须已经折叠进 system message，不能放在 `context.systemPrompt` 或 `context.tools` 上（`packages/agent/src/types.ts:27`、`packages/agent/src/types.ts:33`）。`Agent` 从不把顶层提示词字段交给 stream function；测试直接断言 provider context 只有 `messages` 一个键（`packages/agent/test/agent-loop.test.ts:235`）。

契约的第二部分更重要：

- stream function 不得因为请求、模型或运行时错误而抛异常或返回 rejected promise。
- 必须返回 `AssistantMessageEventStream`。
- 失败必须编码在流里：终止事件带最终 assistant 消息，`stopReason` 为 `"error"` 或 `"aborted"`，并设置 `errorMessage`（`packages/agent/src/types.ts:27`）。

循环因此不需要在 provider 调用外包一层 try/catch。它只检查最终 assistant 消息的 `stopReason`（`packages/agent/src/agent-loop.ts:254`）。provider 错误、鉴权错误、网络中断都可以变成可持久化的 assistant 消息，UI 也能按普通消息渲染。

为什么抽象成“流函数”而不是 `complete()`：

- 循环需要在 assistant 流式生成期间持续发 `message_update`，并在流结束后拿到完整 toolCall；一次性 promise 做不到。
- 循环需要 provider 中立。`streamFn` 可以是 `models.streamSimple.bind(models)`、HTTP 代理（`streamProxy`）、测试用 faux provider，或 pi-ai 之外的实现。
- 循环需要把“失败”当数据而不是异常。`error`/`aborted` 终止消息可以进入上下文，也可以被 UI 显示；异常路径无法同时做到这两点。

这个抽象不是纯依赖注入。类型注释明确说 `Models.streamSimple` 满足该形状（`packages/agent/src/types.ts:19`），`streamProxy` 则完整重建了流式部分消息和 toolCall 参数（`packages/agent/src/proxy.ts:108`）。它们共享的是 pi-ai 的 `AssistantMessageEventStream` 协议，而不是一个自定义的插件接口。

契约的代价是它无法被类型系统强制。低层 `agentLoop` 的包装只写了 `.then(...)`，没有 `.catch(...)`（`packages/agent/src/agent-loop.ts:56`）。如果 `streamFn` 抛错，`runAgentLoop` 的 promise 会 reject，`stream.end()` 永远不会执行，消费者会一直等在未结束的 `EventStream` 上。`Agent` 路径用 `runWithLifecycle` 的 `try/catch` 兜住了这个违约（`packages/agent/src/agent.ts:533`），把它转成合成的 assistant 失败消息；低层 API 没有这层保护。

还有一个默认实现入口：`stream-fn.ts` 维护模块级的 `defaultStreamFn`，`setDefaultStreamFn()` 由宿主安装，`getDefaultStreamFn()` 在未安装时直接抛错（`packages/agent/src/stream-fn.ts:11`、`packages/agent/src/stream-fn.ts:15`）。`Agent` 构造函数允许运行时省略 `streamFn` 并回退到这个默认值（`packages/agent/src/agent.ts:244`），尽管 `AgentOptions.streamFn` 在类型上是必填的。这让核心包不必依赖 provider catalog，但默认值是进程级全局状态，同一进程里的所有 Agent 共享它。

### transcript 如何携带系统提示词与工具声明

pi-ai 的 `SystemMessage` 是“某个时间点的系统指令与工具声明”：

- `content`：指令文本。首条 system message 是基础提示词，后续 system message 是追加指令。
- `sections`：按名字声明/替换的提示词段；`null` 删除一个段。
- `toolsAdded` / `toolsRemoved`：声明工具集合的增量。
- `timestamp`：消息时间。

这些字段定义在 `packages/ai/src/types.ts:579`。`getCurrentTools()` 顺序回放所有 system message 的增删，得到当前工具集合（`packages/ai/src/utils/transcript.ts:58`）；`getCurrentSystemMessage()` 再把 `content` 拼接、`sections` 按名覆盖、工具回放成一个逻辑上的系统提示（`packages/ai/src/utils/transcript.ts:73`）；`getCurrentSystemPrompt()` 把它渲染成文本（`packages/ai/src/utils/transcript.ts:99`）。

`Agent` 初始化时把 `initialState.systemPrompt` 和 `initialState.tools` 折叠成首条 system message；如果 `messages[0]` 已经是 system message，则不再插入（`packages/agent/src/agent.ts:86`、`packages/agent/src/agent.ts:87`）。工具在写入 transcript 前经过 `toToolDeclaration()`，只保留 `name`、`description`、`parameters`、`constrainedSampling`，去掉 `label`、`execute` 等运行时字段（`packages/ai/src/utils/transcript.ts:123`）。测试断言 transcript 里的工具没有 `execute`（`packages/agent/test/agent.test.ts:209`）。

`Agent.state.systemPrompt` 是只读 getter，每次读取都调用 `getCurrentSystemPrompt(messages)` 回放整份 transcript（`packages/agent/src/agent.ts:90`）。要修改提示词，不能赋值，而要追加 system message：

```ts
await agent.prompt([
  { role: "system", content: "", sections: { skills: "<skills>...</skills>" }, timestamp: Date.now() },
  { role: "user", content: "Continue", timestamp: Date.now() },
]);
```

工具集合则是另一条线。`state.tools` 是可执行工具，`getCurrentTools(transcript)` 是模型被告知的工具。两者可能不同：工具换了实现、描述或参数，模型需要知道；工具在运行时被移除，模型也需要知道。`declareToolChanges()` 负责在每次请求前把差异写成 system message（`packages/agent/src/agent-loop.ts:342`）。

它的算法可以概括为：

```text
declareToolChanges(context, pendingMessages):
  pendingSystem = pendingMessages 中最后一条 system message
  baseline = 去掉 pendingSystem 的 toolsAdded/toolsRemoved 后的消息列表
  changes = diff(
    getCurrentTools(context.messages + baseline),
    context.tools.map(toToolDeclaration)
  )

  if pendingSystem:
      如果 changes 为空且它本来没有工具字段：原样返回
      否则：重写 pendingSystem 的工具字段为 changes（保留 content/sections）
  else if changes 非空:
      在最前面的非 system 消息之前插入一条新的 system message
```

关键点是“可执行集合获胜”。如果调用方在待发送的 system message 里声明了 `toolsAdded`/`toolsRemoved`，这些字段只被当作意图；算法先把它们剥掉，再拿 `context.tools` 与已提交 transcript 做差。测试里 pending message 声称添加 `second`、移除 `first`，但可执行集合仍是 `first` 且没有 `second`，最终 pending message 的工具字段被清空（`packages/agent/test/agent.test.ts:247`）。如果可执行集合确实变了，新差异会被合并进同一条 pending system message，而不是额外再插一条（`packages/agent/test/agent.test.ts:212`、`packages/agent/src/agent-loop.ts:362`）。

工具定义变化按“先移除、再添加”处理；`getToolStateChanges()` 把同名但声明不同的工具同时放进 `toolsRemoved` 和 `toolsAdded`（`packages/ai/src/utils/transcript.ts:150`）。所以模型看到的是明确的失效与重新声明，而不是一个模糊的“定义更新”。

### AgentState 的只读/可写边界

`AgentState` 在 `types.ts` 里定义为：

| 属性 | 类型层面的可写性 | 实际行为 |
|---|---|---|
| `systemPrompt` | `readonly` | 只有 getter，从 transcript 回放；不能赋值 |
| `model` | 可写 | 下一次运行快照使用 |
| `thinkingLevel` | 可写 | 下一次运行快照使用 |
| `tools` | getter/setter | setter 复制顶层数组（`slice()`）；getter 返回内部数组 |
| `messages` | getter/setter | setter 复制顶层数组；getter 返回内部数组 |
| `isStreaming` | `readonly` | run 开始置 true，`finishRun()` 置 false |
| `streamingMessage` | `readonly` | 当前 assistant 流的部分消息 |
| `pendingToolCalls` | `readonly` | `ReadonlySet`；每次 start/end 换成新 Set |
| `errorMessage` | `readonly` | 最近一次失败/中止 turn 的错误文本 |

定义在 `packages/agent/src/types.ts:382`，实现见 `packages/agent/src/agent.ts:89`。两个 setter 只复制顶层数组（`packages/agent/src/agent.ts:98`、`packages/agent/src/agent.ts:104`），getter 返回的就是内部数组，所以 `agent.state.messages.push(...)` 会直接改状态。测试同时验证了“赋值会复制”和“push 会生效”（`packages/agent/test/agent.test.ts:614`）。这是有意的边界：赋值替换数组，原地修改则共享。

`pendingToolCalls` 的处理值得单独说：每次 `tool_execution_start` 或 `tool_execution_end`，`Agent` 都复制一份新 Set，而不是原地增删（`packages/agent/src/agent.ts:590`、`packages/agent/src/agent.ts:597`）。这样 UI 持有的旧 Set 不会被后续执行悄悄改掉，适合做快照渲染。

`isStreaming` 的语义比名字宽：它从 `runWithLifecycle` 开始置 true，直到 `finishRun()` 才置 false（`packages/agent/src/agent.ts:529`、`packages/agent/src/agent.ts:561`）。这期间包括工具执行、`agent_end` 事件以及所有等待中的监听器。因此不能用 `isStreaming` 判断“模型是否正在输出”；它表示“这次运行是否尚未结算”。

运行中写 state 的边界还有一个容易忽略的后果：`state.model`、`state.thinkingLevel`、`state.tools` 的变化不会作用到当前循环，因为 `createLoopConfig()` 在运行开始时已经取走了值（`packages/agent/src/agent.ts:476`）。只有 `prepareRequest`、`prepareNextTurn` 返回的替换值能改变当前运行的后续请求。

## 一次 prompt 的完整生命周期（时序图）

`Agent.prompt()` 先拒绝并发运行，再把字符串/图片规范化为 user message，或者直接接受单条/多条 `AgentMessage`（`packages/agent/src/agent.ts:382`）。随后 `runWithLifecycle()` 建立 `AbortController` 和 `activeRun.promise`，清空 `streamingMessage`/`errorMessage`，置 `isStreaming = true`，再执行真正的循环（`packages/agent/src/agent.ts:517`）。

`Agent.continue()` 不添加新消息。它检查最后一条消息：尾部是 assistant 时，先用一条 steering 批次或一条 follow-up 批次作为“新 prompt”运行；否则直接从现有上下文继续（`packages/agent/src/agent.ts:393`）。空 transcript 和全 system 的 transcript 在消费队列之前就拒绝（`packages/agent/src/agent.ts:398`）。

下面的时序图覆盖一次正常 prompt：第一轮 assistant 调用一个工具，第二轮 assistant 给出最终回答。行号标注了事件发出的位置。

```text
Agent.prompt(...)
└─ runWithLifecycle                                  agent.ts:517
   ├─ activeRun = { promise, abortController }       agent.ts:522
   ├─ state.isStreaming = true                       agent.ts:529
   └─ runAgentLoop(messages, snapshot, config, ...)  agent.ts:446
      ├─ declareToolChanges(context, prompts)        agent-loop.ts:119
      ├─ emit agent_start                            agent-loop.ts:126
      ├─ emit turn_start                             agent-loop.ts:127
      ├─ for each initial message                    agent-loop.ts:128
      │    emit message_start
      │    emit message_end
      └─ runLoop                                     agent-loop.ts:133
         ├─ getSteeringMessages() #1                 agent-loop.ts:185
         ├─ [turn 1：没有 lastCompletedTurn]
         ├─ declareToolChanges(pending, prepared)    agent-loop.ts:220
         ├─ prepareRequest                           agent-loop.ts:228
         ├─ streamAssistantResponse                  agent-loop.ts:390
         │    ├─ transformContext                    agent-loop.ts:400
         │    ├─ convertToLlm                        agent-loop.ts:404
         │    ├─ normalizeContext                    agent-loop.ts:406
         │    ├─ getApiKey                           agent-loop.ts:410
         │    ├─ streamFunction(...)                 agent-loop.ts:412
         │    ├─ message_start                      agent-loop.ts:430
         │    ├─ message_update *                   agent-loop.ts:445
         │    └─ message_end                        agent-loop.ts:464
         ├─ executeToolCalls                         agent-loop.ts:279
         │    ├─ tool_execution_start               agent-loop.ts:552/603
         │    ├─ execute / update / finalize
         │    ├─ tool_execution_end                 agent-loop.ts:579/641
         │    └─ message_start/end(toolResult)      agent-loop.ts:581/950
         ├─ append toolResults to context           agent-loop.ts:283
         ├─ finishTurn                              agent-loop.ts:295
         ├─ turn_end                                agent-loop.ts:296
         ├─ getSteeringMessages() #2                agent-loop.ts:304
         ├─ hasMoreToolCalls=true → 内层继续
         ├─ [turn 2]
         │    ├─ prepareNextTurn                    agent-loop.ts:195
         │    ├─ 若 pending 为空，再 poll steering    agent-loop.ts:213
         │    ├─ emit turn_start                    agent-loop.ts:216
         │    ├─ 声明并注入 prepared/pending 消息     agent-loop.ts:220
         │    ├─ prepareRequest                     agent-loop.ts:228
         │    └─ streamAssistantResponse            agent-loop.ts:251
         ├─ finishTurn                              agent-loop.ts:295
         ├─ turn_end                                agent-loop.ts:296
         ├─ getSteeringMessages() #3 → []           agent-loop.ts:304
         ├─ 内层循环退出
         ├─ getFollowUpMessages() → []              agent-loop.ts:311
         └─ emit agent_end                          agent-loop.ts:329
   ├─ agent_end 的监听器仍被 await                    agent.ts:619
   └─ finishRun：isStreaming=false，resolve activeRun agent.ts:560
```

把图里的顺序拆成规则，更便于核对实现：

1. **第一次 `turn_start` 由 `runAgentLoop` 发出**，位置在初始 prompt 的 `message_start` 之前（`packages/agent/src/agent-loop.ts:127`）。后续每轮的 `turn_start` 由 `runLoop` 发出，位于 `prepareNextTurn` 和注入消息之前（`packages/agent/src/agent-loop.ts:216`）。
2. **`prepareRequest` 在 pending 消息已经发出之后运行**，可以替换 context/model/thinkingLevel，但不会 poll 队列（`packages/agent/src/agent-loop.ts:228`）。所以它适合安装“权威的持久化上下文”。
3. **assistant 流的部分消息会进入 `currentContext.messages`**：`start` 事件先 push，后续 delta 用新 partial 替换最后一个元素，`done`/`error` 再用最终消息替换（`packages/agent/src/agent-loop.ts:426`、`packages/agent/src/agent-loop.ts:444`、`packages/agent/src/agent-loop.ts:457`）。对监听器发出的 `message_start`/`message_update` 是浅拷贝，避免监听器直接改循环对象。
4. **assistant 结束后才检查工具调用**。`stopReason` 为 `"length"` 且有 toolCall 时，整批工具直接失败，不执行；否则进入 `executeToolCalls()`（`packages/agent/src/agent-loop.ts:268`、`packages/agent/src/agent-loop.ts:276`）。
5. **toolResult 消息先落盘，再 `finishTurn`，再 `turn_end`。** 正常路径的顺序是：工具结果消息的 `message_end` → `finishTurn` → `turn_end`（`packages/agent/src/agent-loop.ts:283`、`packages/agent/src/agent-loop.ts:295`、`packages/agent/src/agent-loop.ts:296`）。测试把最后三个事件固定为 `message_end:toolResult`、`finishTurn`、`turn_end`（`packages/agent/test/agent-loop.test.ts:1282`）。
6. **`finishTurn` 决定是否还要一次请求。** `{ action: "end" }` 在 `turn_end` 之后直接 `agent_end`，不再 poll steering/follow-up，也不调 `prepareNextTurn`（`packages/agent/src/agent-loop.ts:298`）。`{ action: "continue" }` 在正常 turn 上保证至少一次后续请求；如果工具结果、steering 或 follow-up 已经自然产生请求，就不会额外加一次（`packages/agent/src/agent-loop.ts:303`）。
7. **自然停止后才 poll follow-up。** 内层循环在 `hasMoreToolCalls` 为 false 且没有待注入 steering 时退出；外层循环 poll follow-up，有消息就作为下一轮的 pending，没有则检查 `explicitContinuation`，最后 `agent_end`（`packages/agent/src/agent-loop.ts:311`、`packages/agent/src/agent-loop.ts:320`、`packages/agent/src/agent-loop.ts:329`）。

错误和中止不走完整图。assistant 最终消息的 `stopReason` 为 `error` 或 `aborted` 时，循环会在 `finishTurn`（decision 被忽略）之后直接 `turn_end` → `agent_end` 返回（`packages/agent/src/agent-loop.ts:254`、`packages/agent/src/agent-loop.ts:261`、`packages/agent/src/agent-loop.ts:263`）。测试确认这条路径只调用一次 provider，steering 只在启动时 poll 一次，follow-up 完全不 poll（`packages/agent/test/agent-loop.test.ts:1285`）。

### isStreaming、waitForIdle、abort 与 agent_end 监听器

`Agent.abort()` 只做一件事：对当前 `activeRun.abortController` 调 `abort()`（`packages/agent/src/agent.ts:350`）。没有当前运行就什么都不做。它不生成消息，也不立即把 `isStreaming` 置 false；运行是否结束取决于收到 signal 的 stream function 和工具。

`waitForIdle()` 返回 `activeRun.promise`，没有运行则返回已 resolve 的 promise（`packages/agent/src/agent.ts:359`）。这个 promise 在 `finishRun()` 里 resolve（`packages/agent/src/agent.ts:564`），而 `finishRun()` 在 `runWithLifecycle` 的 `finally` 中执行（`packages/agent/src/agent.ts:538`）。

`agent_end` 监听器之所以仍属于本次运行，是因为事件链是同步 await 的：

1. `runLoop` 在最后 `await emit({ type: "agent_end", ... })`（`packages/agent/src/agent-loop.ts:329`）。
2. `Agent.processEvents()` 先处理 state，再按注册顺序 `await listener(event, signal)`（`packages/agent/src/agent.ts:619`）。
3. `runAgentLoop` 只有在 `emit` 返回后才 resolve；`runWithLifecycle` 的 `finally` 也才执行 `finishRun()`。
4. 所以 `prompt()`/`waitForIdle()` resolve 时，`agent_end` 监听器已经完成；`isStreaming` 在整个监听器执行期间保持 true。

测试分别验证了“异步 agent_end 监听器未完成时 prompt 不 resolve”和“waitForIdle 也等它”（`packages/agent/test/agent.test.ts:362`、`packages/agent/test/agent.test.ts:400`）。这也带来两个使用约束：

- 在 `agent_end` 监听器里 `await agent.waitForIdle()` 会等自己，形成死锁。
- 在 `agent_end` 监听器里 `prompt()`/`continue()` 会看到 `activeRun` 仍在，直接抛“already processing”。

监听器按 Set 的插入顺序串行 await。一个慢监听器会推迟其后所有监听器，也会推迟运行结算；一个抛错的监听器会让本次运行进入失败处理，并可能让后续监听器收不到该事件。

### continue 的三种入口

`continue()` 的分支由最后一条消息的角色决定（`packages/agent/src/agent.ts:398`）：

- **空 transcript 或全 system**：抛“No messages to continue from”，且在消费队列之前抛出。测试确认队列原样保留（`packages/agent/test/agent.test.ts:948`）。
- **尾部是 user 或 toolResult**：`runContinuation()` 直接跑 `runAgentLoopContinue`。启动时会 poll steering；follow-up 留到自然停止后（`packages/agent/src/agent.ts:457`、`packages/agent/src/agent-loop.ts:185`、`packages/agent/src/agent-loop.ts:311`）。
- **尾部是 assistant**：先把 steering 队列 drain 成一批消息作为新 prompt 运行；没有 steering 再试 follow-up；两者都没有才抛错（`packages/agent/src/agent.ts:403`、`packages/agent/src/agent.ts:410`、`packages/agent/src/agent.ts:416`）。steering 分支会设置 `skipInitialSteeringPoll`，避免新运行启动时立刻再 drain 下一条，破坏 one-at-a-time 语义（`packages/agent/src/agent.ts:406`、`packages/agent/src/agent.ts:507`）。

尾部是自定义角色时，`Agent` 只检查 `role === "assistant"`，所以会走 `runAgentLoopContinue`。`convertToLlm` 还没运行，循环无法提前知道这条消息会被转换成什么；如果最终不是 user/toolResult，provider 可能拒绝请求。测试把这条责任明确留给调用方（`packages/agent/test/agent-loop.test.ts:2195`）。

## 工具调用：预检、并行、finalize 与顺序（算法图）

### AgentTool 与参数校验

`AgentTool` 在 pi-ai 的 `Tool` 上增加了运行字段（`packages/agent/src/types.ts:478`）：

- `label`：UI 展示用，不进 transcript。
- `parameters`：任意 JSON Schema；pi-schema 的 builder 还能推导 `execute` 的参数类型。
- `prepareArguments`：在 schema 校验之前对原始参数做兼容转换。
- `outputSchema`：`structuredContent` 的 schema，运行时不做强制校验。
- `execute`：拿到校验后的参数、signal 和 `onUpdate`。
- `replay`：`"never" | "safe"`，本包内只有类型声明，没有读取点。
- `executionMode`：`"sequential" | "parallel"`，覆盖全局模式。

参数校验由 pi-ai 的 `validateToolArguments()` 完成（`packages/ai/src/utils/validation.ts:54`）。它按 `tool.parameters` 编译/缓存 validator，先 `structuredClone` 再 parse，并开启 coercion。校验失败会带 JSON Pointer 格式化后的路径；`toolCall.argumentsError`（流式 salvge 后的无效 JSON 标记）会在 parse 前直接抛出。agent 循环只负责把异常转成 error toolResult。

一个容易忽略的顺序是：`prepareArguments` 在校验之前，`beforeToolCall` 在校验之后（`packages/agent/src/agent-loop.ts:735`、`packages/agent/src/agent-loop.ts:736`、`packages/agent/src/agent-loop.ts:737`）。所以：

- `prepareArguments` 看到的是模型原始参数（`unknown`），可以修兼容形状，但仍必须通过 schema。
- `beforeToolCall` 看到的是已校验/coerce 的参数，权限判断可以信任其形状。
- `execute` 看到的是同一个已校验对象。`beforeToolCall` 如果原地改了 `args`，`execute` 会看到修改后的值，而且不会重新校验。测试明确锁定了这个行为（`packages/agent/test/agent-loop.test.ts:581`）。
- 校验失败、未知工具、启动前已 abort 的调用不会进入 `beforeToolCall`；`afterToolCall` 也不会见到它们（`packages/agent/src/agent-loop.ts:718`、`packages/agent/src/agent-loop.ts:725`、`packages/agent/src/agent-loop.ts:772`）。

### 模式选择与预检

`executeToolCalls()` 先取 assistant 消息里所有 `toolCall`，然后决定整批模式：

```text
if config.toolExecution === "sequential": 整批串行
else if 任意调用的工具 executionMode === "sequential": 整批串行
else: 整批并行
```

判断在 `packages/agent/src/agent-loop.ts:526`、`packages/agent/src/agent-loop.ts:529`。注意 per-tool 的 `"sequential"` 会让**整个批次**串行，而不是只让那一个工具排队。这是实现选择：一个工具要求独占时，不能让同批其他工具在它旁边并发。反过来，per-tool 的 `"parallel"` 无法覆盖全局 `"sequential"`。

预检（preflight）对每个调用串行执行以下步骤：

1. 如果 signal 已 abort，直接返回 `"Operation aborted"` 的 error result。
2. 在 `currentContext.tools` 里按名字查找工具；找不到返回 `"Tool <name> not found"`。
3. 调用 `prepareArguments`，再 `validateToolArguments`。
4. 调用 `beforeToolCall`；如果返回 `block: true`，生成 error result，reason 作为错误文本；`terminate` 透传。
5. `beforeToolCall` 返回后再检查一次 abort；如果此时已 abort，返回 `"Operation aborted"`。
6. 以上都通过，才得到 `PreparedToolCall`，进入执行。

整个 try/catch 覆盖 `prepareArguments`、校验和 before hook；任何一步抛错都变成 error toolResult（`packages/agent/src/agent-loop.ts:734`、`packages/agent/src/agent-loop.ts:772`）。因此 hook 抛错不会终止运行，只会让当前工具调用失败。

### 并行算法与两个顺序

```text
assistant message with N toolCalls
        │
        ├─ stopReason === "length"
        │    └─ failToolCallsFromTruncatedMessage
        │         每个 call：tool_execution_start → error result
        │                   → tool_execution_end → toolResult 消息
        │         返回 terminate=false，下一轮让模型重发
        │
        └─ executeToolCalls
             ├─ sequential（全局或任一工具要求）
             │   for call in source order:
             │     tool_execution_start
             │     prepareToolCall
             │       ├─ immediate：error/blocked/aborted result
             │       └─ prepared：execute → afterToolCall → finalize
             │     tool_execution_end
             │     message_start/end(toolResult)
             │
             └─ parallel
                 for call in source order:          ← 预检仍串行
                   tool_execution_start
                   prepareToolCall
                     ├─ immediate：tool_execution_end（就在预检阶段）
                     └─ prepared：放入 thunk 列表
                 Promise.all(thunks)                 ← 允许的工具并发执行
                   每个 thunk：execute → afterToolCall
                              → tool_execution_end（完成顺序）
                 for finalized in source order:      ← 全部执行完后
                   message_start/end(toolResult)     ← 源顺序
```

实现对应 `packages/agent/src/agent-loop.ts:540`（串行）、`packages/agent/src/agent-loop.ts:592`（并行）、`packages/agent/src/agent-loop.ts:646`（`Promise.all`）、`packages/agent/src/agent-loop.ts:650`（源顺序发消息）。三个顺序必须分开看：

1. **`tool_execution_start` 的顺序**：并行模式下，所有调用的 start 都在预检循环里发出，早于任何 prepared 工具真正开始执行。一个慢的 `beforeToolCall` 会推迟整批工具的执行，但不会推迟后续 start。
2. **`tool_execution_end` 的顺序**：并行模式下按完成顺序。先完成的工具先发 end；immediate result（未知工具、校验失败、被阻止、预检 abort）会在预检阶段就发 end。
3. **toolResult 消息的顺序**：并行模式下等 `Promise.all` 结束后，按 assistant 源顺序创建并发出 `message_start`/`message_end`。`turn_end.toolResults` 也是源顺序。

测试用两个工具固定了这一点：第一个工具阻塞 20ms，第二个先完成；`tool_execution_end` 的顺序是 `["tool-2", "tool-1"]`，toolResult 消息和 `turn_end.toolResults` 都是 `["tool-1", "tool-2"]`（`packages/agent/test/agent-loop.test.ts:721`、`packages/agent/test/agent-loop.test.ts:810`）。UI 不能把 end 顺序当成 transcript 顺序；如果按事件增量渲染，应该用 `toolCallId` 关联，而不是按到达顺序追加。

串行模式没有这个差异：每个调用 `start → execute → end → toolResult 消息` 完成之后，才轮到下一个。

并行执行没有并发上限：所有 prepared thunk 一次性交给 `Promise.all`。工具数量多时，资源占用由工具自己控制；循环不提供 semaphore。

### terminate：整批一致才提前结束

`terminate` 可以来自三个地方：

- `execute()` 返回的 `AgentToolResult.terminate`
- `beforeToolCall` 阻止调用时返回的 `terminate`
- `afterToolCall` 覆盖后的 `terminate`

判定只有一条：

```ts
finalizedCalls.length > 0 && finalizedCalls.every((c) => c.result.terminate === true)
```

在 `packages/agent/src/agent-loop.ts:690`。三个直接后果：

1. **只影响“下一批自动请求”，不取消本批剩余工具。** 所有工具仍会执行完（除非 abort）；只是 `hasMoreToolCalls = !terminate` 变成 false（`packages/agent/src/agent-loop.ts:281`）。所谓“提前结束”是跳过工具结果之后的自动 assistant 请求，不是批内中断。
2. **必须整批都为真。** 一个工具要求 terminate、另一个没有，批次照常继续。测试覆盖了全真、混合 blocked、并行部分 terminate 和 after hook 设置 terminate（`packages/agent/test/agent-loop.test.ts:1855`、`packages/agent/test/agent-loop.test.ts:1964`、`packages/agent/test/agent-loop.test.ts:2022`、`packages/agent/test/agent-loop.test.ts:2087`）。
3. **不能压过 steering/follow-up。** terminate 只是让自动工具结果请求消失；如果 turn 结束后 steering 队列有消息，内层循环仍会继续（`packages/agent/src/agent-loop.ts:304`）。`finishTurn` 的 `{ action: "continue" }` 也能再补一次请求。

被截断的 assistant 消息是例外：`failToolCallsFromTruncatedMessage()` 返回 `{ terminate: false }`，即使所有调用都失败，也继续下一轮让模型重发（`packages/agent/src/agent-loop.ts:512`）。

### truncated assistant 消息

当 assistant 的 `stopReason` 是 `"length"` 且带 toolCall 时，循环不执行任何工具。原因写在注释里：流式 toolCall 参数会用 best-effort JSON salvage 解析，截断消息可能产出“能解析、能通过 schema，但内容不完整”的参数。执行这种调用比失败更危险（`packages/agent/src/agent-loop.ts:273`、`packages/agent/src/agent-loop.ts:488`）。

处理方式是给每个调用伪造一对执行事件：

- `tool_execution_start`，带原始参数；
- 立即生成 error result，文本说明“response hit the output token limit ... Re-issue the tool call”；
- `tool_execution_end`，`isError: true`，没有 `durationMs`；
- `toolResult` 消息，`isError: true`。

没有 `prepareArguments`、schema 校验、before/after hook，也没有 `execute`。测试确认工具完全没执行，且循环继续到第二次 provider 请求（`packages/agent/test/agent-loop.test.ts:509`、`packages/agent/test/agent-loop.test.ts:576`）。

### 执行、更新与 finalize

`executePreparedToolCall()` 用单调时钟 `performance.now()` 记录 `durationMs`，范围只包住 `execute()` 本身；`afterToolCall` 不计入（`packages/agent/src/agent-loop.ts:831`、`packages/agent/src/agent-loop.ts:844`）。执行期间 `onUpdate` 可以多次回调，回调返回的 promise 被收集起来，在 finalize 前统一 await；工具 promise settle 之后到达的更新会被丢弃（`packages/agent/src/agent-loop.ts:839`）。测试验证了单工具执行后的迟到更新，以及并行中另一个工具仍在运行时已结算工具的迟到更新都不会发事件（`packages/agent/test/agent.test.ts:473`、`packages/agent/test/agent.test.ts:538`）。

`execute()` 抛错不会向外传播：catch 里生成 error result，保留 `durationMs`（`packages/agent/src/agent-loop.ts:848`）。随后 `finalizeExecutedToolCall()` 调用 `afterToolCall`，即使执行结果是错误也调用（`packages/agent/src/agent-loop.ts:873`）。

`tool_execution_end` 的 payload 是 finalize 后的结果，带 `durationMs`（有执行时）；`toolResult` 消息由 `createToolResultMessage()` 创建，带 `toolCallId`、`toolName`、`content`、`details`、`usage`、`isError`、`durationMs`、`timestamp`（`packages/agent/src/agent-loop.ts:922`、`packages/agent/src/agent-loop.ts:933`）。

## 队列、hooks 与可替换运行时

### steering 与 follow-up

两个队列都是 `PendingMessageQueue`，默认 `one-at-a-time`（`packages/agent/src/agent.ts:255`、`packages/agent/src/agent.ts:256`）。`steer()` 和 `followUp()` 只入队，不改 state、不发事件（`packages/agent/src/agent.ts:308`、`packages/agent/src/agent.ts:313`）。

语义差异：

- **steering**：在运行中注入。drain 点有三处：`runLoop` 启动时（用户可能在等待期间输入）、每轮 `turn_end` 之后、`prepareNextTurn` 之后如果还没有 pending（`packages/agent/src/agent-loop.ts:185`、`packages/agent/src/agent-loop.ts:304`、`packages/agent/src/agent-loop.ts:213`）。注入的消息会先经过 `declareToolChanges()`，再以 `message_start`/`message_end` 追加到 context 和 `newMessages`。
- **follow-up**：只在 agent 本来要停止时注入。内层循环退出后 poll；有消息就作为下一轮的 pending，外层循环继续（`packages/agent/src/agent-loop.ts:311`、`packages/agent/src/agent-loop.ts:315`）。它不会打断正在进行的工具批次。

`QueueMode` 只影响 drain 时取一条还是全部（`packages/agent/src/types.ts:50`、`packages/agent/src/agent.ts:165`）。`peekQueuedMessages()` 按 steering 优先、再 follow-up 的顺序预览，不消费；`clearSteeringQueue()`/`clearFollowUpQueue()`/`clearAllQueues()` 直接清空（`packages/agent/src/agent.ts:318`、`packages/agent/src/agent.ts:339`）。

队列消息在注入时才会获得事件和状态位置。队列本身没有独立事件；UI 如果需要“已排队”指示，只能通过 `hasQueuedMessages()`、`peekQueuedMessages()` 或自己维护。

### finishTurn 的决策状态机

`finishTurn` 在终态 turn 和正常 turn 都会被调用，但位置不同：

- 正常：toolResult 全部落盘后、`turn_end` 之前（`packages/agent/src/agent-loop.ts:295`）。
- error/aborted：`turn_end` 之前，decision 被忽略，之后硬退出（`packages/agent/src/agent-loop.ts:261`）。

决策与后续调度的关系可以写成：

```text
turn_end 之前:
  if finishTurn.action === "end":
       turn_end → agent_end，不 poll 队列，不 prepareNextTurn
  else if stopReason in {"error","aborted"}:
       turn_end → agent_end（decision 无意义）
  else:
       explicitContinuation = (finishTurn.action === "continue")
       pending = getSteeringMessages()
       if hasMoreToolCalls || pending.length > 0:
            explicitContinuation = false       # 自然请求已满足
内层继续条件:
  hasMoreToolCalls || pending.length > 0
自然停止后:
  followUp = getFollowUpMessages()
  if followUp.length > 0:
       pending = followUp；explicitContinuation = false；外层继续
  else if explicitContinuation:
       不添加消息，直接再发一次请求
  else:
       agent_end
```

对应 `packages/agent/src/agent-loop.ts:298`、`packages/agent/src/agent-loop.ts:303`、`packages/agent/src/agent-loop.ts:305`、`packages/agent/src/agent-loop.ts:311`、`packages/agent/src/agent-loop.ts:320`。

几个不直观的点：

- **`{ action: "continue" }` 可能不增加请求。** 如果工具结果、steering 或 follow-up 已经导致下一次请求，这个 decision 只是确认，不会额外多一轮。测试分别覆盖了工具结果、steering、follow-up 三种自然满足（`packages/agent/test/agent-loop.test.ts:1430`、`packages/agent/test/agent-loop.test.ts:1470`）。
- **没有自然满足时，只补一次“context-only”请求。** 不追加任何消息，provider 看到的是以上一条 assistant 结尾的 transcript（`packages/agent/src/agent-loop.ts:319`）。provider 是否接受这种序列由 provider 决定；对不接受 assistant 预填的 API，这一轮会以错误结束。
- **无条件返回 `continue` 会无限循环。** 每次请求后都会再次调用 `finishTurn`，README 明确提醒了这一点。
- **`end` 会保留队列。** 它直接 `agent_end`，不 poll steering/follow-up；测试确认两条队列都还在（`packages/agent/test/agent.test.ts:1109`）。error/aborted 同样保留队列（`packages/agent/test/agent.test.ts:1071`）。

### prepareRequest 与 prepareNextTurn

`prepareRequest` 在每次 provider 请求前调用，包括第一次；调用时 pending 消息已经 append 并 emit（`packages/agent/src/agent-loop.ts:228`、`packages/agent/src/types.ts:182`）。它可以返回 `context`、`model`、`thinkingLevel`，替换本次及后续请求的运行时值。它**不 poll 队列**；在它运行期间入队的 steering 要等到下一次正常 poll。测试确认第一次请求没带晚到的 steering，第二次才带（`packages/agent/test/agent-loop.test.ts:1581`）。

`prepareNextTurn` 只在内层循环确定要进入下一轮时调用，位置在 `turn_end` 之后、`turn_start` 之前（`packages/agent/src/agent-loop.ts:194`、`packages/agent/src/agent-loop.ts:216`）。它可以返回替换的 context/model/thinking，也可以返回 `messages` 追加到下一轮。它适合做 compaction 之类可能耗时的准备；准备期间入队的 steering 会在 `pendingMessages` 为空时补 poll（`packages/agent/src/agent-loop.ts:213`）。测试验证了返回的 messages 会进入第二次请求（`packages/agent/test/agent-loop.test.ts:1626`），以及准备期间入队的 steering 会在下一次请求前被取走（`packages/agent/test/agent-loop.test.ts:1703`）。

`Agent` 对 `prepareNextTurn` 有两个签名：旧的 `prepareNextTurn(signal)` 和带上下文的 `prepareNextTurnWithContext(context, signal)`；后者优先，前者由 wrapper 适配（`packages/agent/src/agent.ts:494`）。这是兼容层，不是两套语义。

### 回调的调用时机与契约

| 回调 | 调用时机 | 能改变什么 | 契约/失败后果 |
|---|---|---|---|
| `transformContext` | 每次请求，`convertToLlm` 之前（`agent-loop.ts:399`） | 返回新的 `AgentMessage[]` | 不得抛错；抛错会让低层循环 reject，`Agent` 转成失败消息 |
| `convertToLlm` | 每次请求，transform 之后（`agent-loop.ts:404`） | 返回 provider 可理解的 `Message[]` | 不得抛错；必须过滤/转换自定义消息 |
| `getApiKey` | 每次请求，convert 之后、stream 之前（`agent-loop.ts:410`） | 提供动态 API key；为空则回退 `config.apiKey` | 不得抛错 |
| `prepareRequest` | 每次请求，pending 消息 emit 之后（`agent-loop.ts:228`） | context/model/thinking | 不 poll 队列 |
| `prepareNextTurn` | 下一轮 `turn_start` 之前（`agent-loop.ts:195`） | context/model/thinking/messages | 仅在继续时调用 |
| `getSteeringMessages` | 启动、每轮结束、prepareNextTurn 后（`agent-loop.ts:185`、`agent-loop.ts:304`、`agent-loop.ts:213`） | 注入运行中消息 | 不得抛错；返回 `[]` 表示没有 |
| `getFollowUpMessages` | 自然停止时（`agent-loop.ts:311`） | 注入停止后的消息 | 不得抛错；返回 `[]` 表示结束 |
| `finishTurn` | toolResult 之后、`turn_end` 之前（`agent-loop.ts:295`） | 结束或继续 | 终态 decision 被忽略；抛错会结束运行（`Agent` 兜底） |

`convertToLlm`、`transformContext`、`getApiKey`、`getSteeringMessages`、`getFollowUpMessages` 的“不得抛错”是类型注释里的契约，不是运行时校验（`packages/agent/src/types.ts:203`、`packages/agent/src/types.ts:231`、`packages/agent/src/types.ts:252`、`packages/agent/src/types.ts:291`、`packages/agent/src/types.ts:304`）。低层循环没有 catch；`Agent` 的 `runWithLifecycle` 会兜住违约并合成失败消息。

### beforeToolCall 与 afterToolCall 的合并语义

`beforeToolCall` 的机会只有一次，在校验之后、执行之前（`packages/agent/src/agent-loop.ts:737`）。返回值：

- `{ block: true, reason }`：不执行，生成 error result；`reason` 缺省时用默认阻止文本。
- `{ terminate: true }`：把这个阻止结果标记为 terminate，参与整批一致判定。
- 返回 `undefined`：继续。
- 抛错：被 `prepareToolCall` 的 catch 捕获，变成 error result。

blocked result 的 `isError` 由 finalized outcome 设为 true；`createErrorToolResult()` 本身不设 `isError`（`packages/agent/src/agent-loop.ts:754`、`packages/agent/src/agent-loop.ts:915`）。

`afterToolCall` 在 `execute()` settle 之后、`tool_execution_end` 和 toolResult 消息之前调用（`packages/agent/src/agent-loop.ts:873`）。它对 `AgentToolResult` 做字段级覆盖：

- `content`：整组替换，不做深合并。
- `details`：整值替换。
- `usage`：整值替换。
- `terminate`：整值替换。
- `isError`：整值替换。
- `structuredContent`：整值替换；如果提供了 `content` 但没有提供 `structuredContent`，旧值会被删除，因为可能不再匹配新 content。测试覆盖了四种组合（`packages/agent/test/agent-loop.test.ts:2337`）。

实现用的是 `??`，所以返回 `undefined` 的字段保留原值，返回 `null` 也会被当作“未提供”（`packages/agent/src/agent-loop.ts:892`、`packages/agent/src/agent-loop.ts:899`）。没有深合并；想改 `details` 里的一个键，必须自己展开旧值。

一个边界：`afterToolCall` 不会看到 immediate outcome。未知工具、参数校验失败、before hook 阻止、预检 abort 都不会进入 finalize，所以这些结果不能被 after hook 二次加工（`packages/agent/src/agent-loop.ts:561`、`packages/agent/src/agent-loop.ts:611`）。测试确认 blocked 调用只触发 before，不触发 after（`packages/agent/test/agent-loop.test.ts:2334`）。

`afterToolCall` 抛错时，整个结果被替换成 error result，`isError` 变为 true（`packages/agent/src/agent-loop.ts:901`）。它无法阻止已经发生的工具副作用；要阻止必须在 before hook。

### structuredContent、usage 与 replay

三个字段经常被误解：

- `structuredContent` 在 finalize 后的 `AgentToolResult` 上，也会出现在 `tool_execution_end.result` 里。但 `createToolResultMessage()` 不把它写进 `ToolResultMessage`（`packages/agent/src/agent-loop.ts:933`）。所以 transcript、provider 上下文和会话历史里都没有它；程序化调用方要从 `runToolCall()` 的 outcome 或 `tool_execution_end` 监听器拿。
- `outputSchema` 只是声明，运行时不会拿它校验 `structuredContent`。类型注释要求工具“声明了就总是设置”，但没有强制（`packages/agent/src/types.ts:487`）。
- `usage` 是工具执行自己的用量，会进入 toolResult 消息的 `usage` 字段，但不参与主 LLM 的上下文计量（`packages/agent/src/types.ts:434`、`packages/agent/src/types.ts:97`）。测试验证 after hook 可以替换它（`packages/agent/test/agent-loop.test.ts:358`）。
- `replay` 是给持久化/durable 调用方的恢复策略元数据，`packages/agent/src` 内没有读取点；循环不会因为 `replay: "never"` 改变行为。

### runToolCall：嵌套工具调用复用同一条流水线

`runToolCall()` 是导出的单调用入口（`packages/agent/src/agent-loop.ts:814`）。它走 `prepareToolCall → executePreparedToolCall → finalizeExecutedToolCall`，因此参数准备、schema 校验、before/after hook 与模型发起的调用一致。区别是它不发事件、不写消息，失败也不会 reject：abort、未知工具、校验失败、blocked、抛错都以 `isError: true` 的 outcome 返回。

这使工具内部的“工具调用工具”也能经过权限 hook，而不会在嵌套层绕过策略。测试覆盖了成功、校验失败、blocked、未知工具、返回值 `isError` 和 hook 调用顺序（`packages/agent/test/agent-loop.test.ts:2290`）。它的 `context` 是调用方传入的，不会自动包含当前批次的其他工具结果。

### proxy.ts 与可替换运行时

`streamProxy()` 是一个 `StreamFn` 实现，用于“浏览器只连自家后端、后端持有 provider 凭据”的部署（`packages/agent/src/proxy.ts:1`、`packages/agent/src/proxy.ts:108`）。它 `POST ${proxyUrl}/api/stream`，body 是 `{ model, context, options }`，`Authorization: Bearer <authToken>`，只序列化一组明确的选项（`packages/agent/src/proxy.ts:148`、`packages/agent/src/proxy.ts:91`）。

服务端把事件里的 `partial` 字段去掉以节省带宽；客户端必须重建部分 assistant 消息：

- `text_start/delta/end`、`thinking_start/delta/end` 按 `contentIndex` 填内容块。
- `toolcall_start` 建 toolCall 块；`toolcall_delta` 用 `ToolCallArgumentsStream` 增量累积参数；`toolcall_end` 用服务端的最终 `toolCall` 覆盖元数据（例如 `namespace`）（`packages/agent/src/proxy.ts:334`、`packages/agent/src/proxy.ts:344`、`packages/agent/src/proxy.ts:360`）。
- `done`/`error` 设置 `stopReason`、`usage`、`providerThinkingLevel`。
- 响应体按 `data: ` 行解析，处理跨 chunk 行和不以换行结尾的最后一个事件（`packages/agent/src/proxy.ts:182`、`packages/agent/src/proxy.ts:216`）。
- 如果连接干净结束但没有 `done`/`error`，它主动补一个 error 事件，避免消费者永久等待（`packages/agent/src/proxy.ts:223`）。
- abort 时取消 reader，`fetch` 也带同一个 signal；错误被编码成 `error` 事件而不是抛给调用方（`packages/agent/src/proxy.ts:137`、`packages/agent/src/proxy.ts:237`）。

这正好演示了 `streamFn` 抽象的价值：循环不知道请求是直连 provider 还是走后端，只需要同一个事件流协议。代价是 proxy 必须自己重建 partial 和 toolCall 参数，协议演进时两边要同步；测试因此覆盖了只出现在 `toolcall_end` 的元数据、无换行终止事件、缺少终止事件和参数增量线性时间（`packages/agent/test/proxy.test.ts:33`、`packages/agent/test/proxy.test.ts:78`、`packages/agent/test/proxy.test.ts:99`、`packages/agent/test/proxy.test.ts:120`）。

## 中止、错误与消息类型扩展

### abort 不会“生成”消息

`Agent.abort()` 只是 abort signal（`packages/agent/src/agent.ts:350`）。真正生成 aborted assistant 消息的是 stream function：provider 收到 signal 后应发出 `error` 终止事件，最终 assistant 消息 `stopReason: "aborted"`，可带 `errorMessage`。循环看到这个 stopReason 后走硬退出，不会合成第二条消息。

如果 abort 发生在工具批次中，工具层会生成 error toolResult，而不是 aborted assistant：

- 预检入口已 abort：`"Operation aborted"`。
- `beforeToolCall` 返回后已 abort：`"Operation aborted"`，不再执行。
- 并行 thunk 开始前已 abort：`"Operation aborted"`。
- 已经在执行的工具：由工具自己响应 signal；如果它抛错，错误文本进入 toolResult。

关键不变量是“每个 toolCall 都有 result”。串行批次中途 abort 后，剩余调用仍会得到 `"Operation aborted"` 结果；并行批次在预检期间 abort，也会为所有调用补齐结果。注释明确提到这是为了避免留下没有结果的 toolCall（`packages/agent/src/agent-loop.ts:716`）。测试覆盖了串行中途 abort 和并行预检 abort 两种路径（`packages/agent/test/agent-loop.test.ts:1003`、`packages/agent/test/agent-loop.test.ts:1034`）。

`abort()` 不清理 steering/follow-up 队列，也不重置 `state.errorMessage`；这些留到下一次运行开始或 `reset()`。

### 两类失败：工具失败与运行失败

| 场景 | 结果 | 是否进入上下文 | 运行是否继续 |
|---|---|---|---|
| `execute()` 抛错 | error toolResult | 是 | 是 |
| `execute()` 返回 `isError: true` | error toolResult，保留 details/structuredContent | 是 | 是 |
| 参数校验失败 / 未知工具 / before 阻止 | error toolResult | 是 | 是 |
| 工具批次中 abort | 每个调用一个 error toolResult | 是 | 是（通常下一次请求会立刻 abort） |
| assistant `stopReason: "length"` + toolCall | 每个调用一个 error toolResult | 是 | 是，让模型重发 |
| assistant `stopReason: "error"` / `"aborted"` | assistant 消息本身 | 是 | 否，硬退出 |
| stream function 抛错 / lifecycle 回调抛错 | `Agent` 合成的 assistant 失败消息 | 是（合成） | 否 |
| `finishTurn` 返回 `end` | 无额外消息 | — | 否，正常结束 |

工具错误进入上下文的路径是 `createErrorToolResult()` → `finalize` → `createToolResultMessage()`。错误文本在 `content` 里，`isError: true` 在消息上；模型看到的是一个失败的工具结果，而不是异常。`details` 在 `execute()` 返回错误结果时保留；由循环生成的错误（未知工具、校验失败、blocked、abort）使用 `details: {}`（`packages/agent/src/agent-loop.ts:915`）。

`handleRunFailure()` 是 `Agent` 对“运行级异常”的兜底。它根据 `signal.aborted` 选择 `"aborted"` 或 `"error"`，创建一条 assistant 消息：

```text
content: [{ type: "text", text: "" }]
api/provider/model: 当前 state 的模型
usage: EMPTY_USAGE
stopReason: aborted | error
errorMessage: 异常的 message
timestamp: Date.now()
```

然后依次发出 `message_start`、`message_end`、`turn_end`、`agent_end`（`packages/agent/src/agent.ts:542`）。这条路径有几个细节：

- 它**不补发 `agent_start` / `turn_start`**。如果异常发生在 `runAgentLoop` 发出这两个事件之后（例如 stream function 抛错），序列看起来正常；如果异常发生在更早（例如 `declareToolChanges()` 抛错），监听器会先看到失败消息，没有对应的开始事件。
- `agent_end.messages` 只包含这条合成消息，不包含本次运行此前已经产生的 prompt/toolResult。那些消息已经在 `state.messages` 里，但不在这个事件的数组里。
- `prompt()` 本身不会因为 provider 抛错而 reject；异常被转成消息，`state.errorMessage` 在 `turn_end` 处理时设置（`packages/agent/src/agent.ts:604`）。调用方要检查 `stopReason`/`errorMessage`，而不是只依赖 promise rejection。
- 如果 `handleRunFailure()` 在发事件时又遇到监听器抛错，异常会从 `runWithLifecycle` 的 catch 中逸出；`finishRun()` 仍会执行，`activeRun` 仍会 resolve，但 `prompt()` 会 reject。

`streamProxy` 的 abort/错误处理是这个模型的另一个实现：它把 fetch 错误、非 2xx、abort、提前 EOF 都编码成 `error` 事件，最终消息带 `stopReason: "error"` 或 `"aborted"`（`packages/agent/src/proxy.ts:237`、`packages/agent/src/proxy.ts:223`）。循环不需要知道失败来自网络、鉴权还是代理。

### 自定义消息类型

`AgentMessage` 是 `Message | CustomAgentMessages[keyof CustomAgentMessages]`（`packages/agent/src/types.ts:374`）。`CustomAgentMessages` 默认是空接口，应用通过 declaration merging 扩展：

```ts
declare module "@earendil-works/pi-agent-core" {
  interface CustomAgentMessages {
    notification: { role: "notification"; text: string; timestamp: number };
  }
}

const msg: AgentMessage = { role: "notification", text: "Info", timestamp: Date.now() };
```

类型定义在 `packages/agent/src/types.ts:365`。注意 JSDoc 里的模块名仍是旧包名 `@mariozechner/agent`；实际声明合并应使用 `package.json` 的包名 `@earendil-works/pi-agent-core`，README 也是这么写的（`packages/agent/README.md:434`）。

运行时对自定义消息几乎不做判断：

- `prompt()`、队列、`prepareNextTurn().messages` 都可以携带任意 `AgentMessage`。
- `declareToolChanges()` 只在 pending 列表里找 `role === "system"`；其他角色原样保留。
- `runLoop` 为注入的消息发 `message_start`/`message_end`，并 push 进 context。
- `Agent.processEvents()` 把它们存进 `state.messages`。
- 只有 assistant 消息会产生 `message_update`（`packages/agent/src/types.ts:537`）。

是否让模型看到，完全由 `convertToLlm` 决定。`Agent` 的默认实现只保留 system/user/assistant/toolResult，其他角色被静默丢弃（`packages/agent/src/agent.ts:39`）。这意味着：

- 如果应用声明了自定义消息但没有提供 `convertToLlm`，这些消息是“只用于 UI”的：它们出现在 state 和事件里，但不会出现在 provider 请求里。
- 如果自定义消息需要模型看到，`convertToLlm` 必须把它转成 user（或 provider 可接受的）消息；否则不能通过 `AgentMessage` 类型自动获得语义。
- `convertToLlm` 不得抛错；低层循环没有兜底，`Agent` 会把抛错转成运行失败。
- `agentLoopContinue` 无法在调用前验证“最后一条自定义消息会转换成什么”，因为 `convertToLlm` 只在 turn 内调用一次；注释明确把责任留给调用方（`packages/agent/src/agent-loop.ts:76`）。测试也验证了自定义尾部消息会直接进入 continuation，由调用方负责转换（`packages/agent/test/agent-loop.test.ts:2195`）。

除了自定义角色，还有几类数据只面向 UI/日志，不面向模型：

- `AgentToolResult.details`：日志/UI 渲染用，不是模型输入（`packages/agent/src/types.ts:428`）。
- `structuredContent`：程序化调用方用，不进入 toolResult 消息。
- `usage`：工具自身用量，不参与主 LLM 计量。
- `tool_execution_update.partialResult`：进度事件，不进入 transcript。
- `agent_end.messages`、`turn_end.toolResults`：事件字段，不是消息本身。

反过来，`content`、`sections`、`toolsAdded`、`toolsRemoved` 是模型可见的；`thinking` 内容块也是模型上下文的一部分，由 provider 决定是否回放。

## 设计权衡

**1. transcript 单一事实源换来了可持久化，但回放和 diff 不是免费的。** 每次 `state.systemPrompt` 读取都会遍历整份 transcript；每次请求前的 `declareToolChanges()` 都会重新计算工具声明，`toToolDeclaration()` 还会对每个 schema 做 JSON 往返。schema 很大或 transcript 很长时，这些成本是真实的。好处是会话可以 fork、压缩、重放，provider 只需要看消息。

**2. 工具体系把“声明”和“可执行”分开，灵活但有同步成本。** 模型看到的是 transcript 里的工具声明，实际执行用的是 `context.tools`。两者不一致时，`declareToolChanges()` 会写入 system message；但模型仍可能调用一个已经不可执行的工具，得到 `Tool not found`。应用必须保证可执行集合与声明的差异能被模型理解。

**3. 串行预检保证了确定性，代价是慢 hook 拖住整批。** 所有工具的 permission 检查都在任何执行之前完成；一个需要人工审批的 `beforeToolCall` 会让整批工具延迟。并行模式并没有“边检查边执行”的优化。

**4. 并行的两个顺序是刻意分开的。** `tool_execution_end` 按完成顺序便于 UI 即时反馈，toolResult 按源顺序保证 provider 看到合法的批次顺序。代价是监听器无法按事件到达顺序直接构建 transcript；必须用 id 关联或等 `turn_end`。

**5. terminate 的整批一致规则避免了“部分完成就停”的不确定状态，但也降低了表达力。** 一个工具想停、另一个不想停时，批次只能继续。并且 terminate 不取消已开始的工具，只跳过自动的下一轮请求。

**6. hooks 的合并是浅层的，且 immediate outcome 绕过 after hook。** `content/details/usage/terminate/isError` 都是整值替换；`??` 让 `undefined`/`null` 无法清空字段；`structuredContent` 在只替换 content 时被删除。权限阻止、校验失败、未知工具都不会进入 after hook，审计类逻辑不能只依赖 after hook。

**7. hook 看到的 context 不含同批工具结果。** `beforeToolCall`/`afterToolCall` 收到的是 `currentContext`，而同一批的 toolResult 要等 `executeToolCalls()` 返回后才 append（`packages/agent/src/agent-loop.ts:283`）。串行模式下，Agent 的 `state.messages` 可能已经通过 `message_end` 包含了前一个工具结果，但 hook 的 `context` 没有。依赖“前一个工具结果”的 hook 需要自己从外部状态取，不能只看传入的 context。

**8. context-only 继续请求依赖 provider 接受 assistant 尾部。** `finishTurn` 返回 `continue` 且没有自然请求时，循环不加消息直接再请求（`packages/agent/src/agent-loop.ts:319`）。对不支持 assistant prefill 的 API，这一轮会失败；该 decision 因此适合“需要模型接着上一条 assistant 继续说”的场景，不适合所有 provider。

**9. 低层 API 的契约靠调用方遵守，异常路径不对称。** `agentLoop` 不 catch `runAgentLoop` 的 rejection，违约会让 EventStream 永不结束；`Agent` 会合成失败消息，但只补尾部事件，且 `agent_end.messages` 只有合成消息。`streamFn`/`convertToLlm`/`transformContext`/`getApiKey` 的“不得抛错”是文档契约，不是运行时保证。

**10. 运行中改 state 不影响当前运行。** 快照语义让运行内部一致，但会让“运行中切换模型/工具”的直觉失效；只有 hook 返回的替换值能作用到当前 run。对 UI 来说，这意味着状态更新和运行推进是两条线。

**11. 默认 streamFn 是进程级全局状态。** `setDefaultStreamFn()` 影响同一进程里的所有 Agent；测试必须在结束时清空。它解决了核心包不依赖 provider catalog 的问题，但也让多宿主共存时需要更明确的初始化顺序。

**12. 工具结果的 `structuredContent` 不持久化。** 这对程序化调用方是刻意的（模型只看 content），但如果会话恢复后还需要结构化结果，必须由调用方自己保存，不能指望 `state.messages`。

## 代码地图

源码约 2,549 行：

| 文件 | 行数 | 职责 |
|---|---:|---|
| `packages/agent/src/types.ts` | 551 | `StreamFn`、`AgentLoopConfig`、`AgentState`、`AgentTool`、`AgentEvent`、队列/执行模式 |
| `packages/agent/src/agent.ts` | 623 | `Agent` 门面、队列、`runWithLifecycle`、状态投影、监听器 |
| `packages/agent/src/agent-loop.ts` | 952 | `runLoop`、流消费、工具预检/并行/串行、hooks、`declareToolChanges`、`runToolCall` |
| `packages/agent/src/stream-fn.ts` | 20 | 默认 stream function 注册表 |
| `packages/agent/src/proxy.ts` | 398 | HTTP 代理版 `StreamFn`，重建 partial/toolCall |
| `packages/agent/src/index.ts` | 5 | 公开导出 |

关键入口：

- `Agent`：`packages/agent/src/agent.ts:194`。
- `prompt` / `continue`：`packages/agent/src/agent.ts:382` / `packages/agent/src/agent.ts:393`。
- `agentLoop` / `agentLoopContinue`：`packages/agent/src/agent-loop.ts:47` / `packages/agent/src/agent-loop.ts:80`。
- `runAgentLoop` / `runAgentLoopContinue`：`packages/agent/src/agent-loop.ts:111` / `packages/agent/src/agent-loop.ts:137`。
- `runLoop`：`packages/agent/src/agent-loop.ts:172`。
- `streamAssistantResponse`：`packages/agent/src/agent-loop.ts:390`。
- `declareToolChanges`：`packages/agent/src/agent-loop.ts:342`。
- `executeToolCalls`：`packages/agent/src/agent-loop.ts:518`。
- `runToolCall`：`packages/agent/src/agent-loop.ts:814`。

测试覆盖的不变量：

- transcript 是 provider 唯一输入，顶层没有 prompt/tools：`packages/agent/test/agent-loop.test.ts:213`。
- 工具声明变更的写入、合并、重写：`packages/agent/test/agent.test.ts:164`、`packages/agent/test/agent.test.ts:212`、`packages/agent/test/agent.test.ts:247`。
- 并行 end 完成顺序 vs toolResult 源顺序：`packages/agent/test/agent-loop.test.ts:721`。
- 串行/并行 abort 后每个调用都有结果：`packages/agent/test/agent-loop.test.ts:1003`、`packages/agent/test/agent-loop.test.ts:1034`。
- `finishTurn` 在 toolResult 之后、`turn_end` 之前：`packages/agent/test/agent-loop.test.ts:1231`；error/aborted 仍硬退出：`packages/agent/test/agent-loop.test.ts:1285`；`end` 跳过队列：`packages/agent/test/agent-loop.test.ts:1340`；无自然请求时只补一次 context-only 请求：`packages/agent/test/agent-loop.test.ts:1396`。
- `prepareRequest` 在 pending 之后且不 poll steering：`packages/agent/test/agent-loop.test.ts:1527`、`packages/agent/test/agent-loop.test.ts:1581`。
- `prepareNextTurn` 的快照与准备期间 steering：`packages/agent/test/agent-loop.test.ts:1626`、`packages/agent/test/agent-loop.test.ts:1703`。
- terminate 全真、混合、after hook：`packages/agent/test/agent-loop.test.ts:1855`、`packages/agent/test/agent-loop.test.ts:1964`、`packages/agent/test/agent-loop.test.ts:2087`。
- truncated assistant 不执行任何工具：`packages/agent/test/agent-loop.test.ts:509`。
- `prepareArguments` 先于校验、before hook 改 args 不重校验：`packages/agent/test/agent-loop.test.ts:642`、`packages/agent/test/agent-loop.test.ts:581`。
- execute 时长只包住 execute：`packages/agent/test/agent-loop.test.ts:455`。
- `runToolCall` 的完整流水线与 structuredContent 规则：`packages/agent/test/agent-loop.test.ts:2290`、`packages/agent/test/agent-loop.test.ts:2337`。
- Agent 失败生命周期事件：`packages/agent/test/agent.test.ts:331`；异步监听器结算：`packages/agent/test/agent.test.ts:362`；`waitForIdle`：`packages/agent/test/agent.test.ts:400`；abort signal：`packages/agent/test/agent.test.ts:435`。
- 迟到 tool update 被丢弃：`packages/agent/test/agent.test.ts:473`、`packages/agent/test/agent.test.ts:538`。
- state 复制/原地修改语义：`packages/agent/test/agent.test.ts:614`；运行中拒绝 reset：`packages/agent/test/agent.test.ts:676`；并发 prompt/continue 拒绝：`packages/agent/test/agent.test.ts:710`、`packages/agent/test/agent.test.ts:750`。
- continue 的队列语义：`packages/agent/test/agent.test.ts:786`、`packages/agent/test/agent.test.ts:948`、`packages/agent/test/agent.test.ts:1071`、`packages/agent/test/agent.test.ts:1109`。
- faux provider 端到端：基本文本、工具执行与 pending calls、abort、跨轮上下文、thinking 块、continue 校验（`packages/agent/test/e2e.test.ts:193`、`packages/agent/test/e2e.test.ts:208`、`packages/agent/test/e2e.test.ts:227`、`packages/agent/test/e2e.test.ts:243`、`packages/agent/test/e2e.test.ts:270`）。
- proxy 的终止事件、EOF、toolCall 元数据和参数增量：`packages/agent/test/proxy.test.ts:33`、`packages/agent/test/proxy.test.ts:78`、`packages/agent/test/proxy.test.ts:99`、`packages/agent/test/proxy.test.ts:120`。
- TypeBox schema 的参数类型推导：`packages/agent/test/agent-tool-typebox.test.ts:50`。

测试没有直接锁定的边界：低层 `agentLoop` 在 `streamFn` 抛错时 EventStream 永不结束；监听器抛错后再走 `handleRunFailure` 的事件序列；hook 的 `context` 与同批 toolResult 的时序差。这些需要读源码确认，本文已在对应位置标注。

## 继续阅读

- [模型层](./pi-ai.md)：`TranscriptContext`、`SystemMessage`、`AssistantMessageEventStream` 和 provider 适配。
- [CLI 与模式](./coding-agent.md)：`Agent` 如何被 coding-agent 用来驱动交互模式。
- [会话与压缩](./sessions.md)：transcript 的持久化、压缩与恢复。
- [工具体系](./tools.md)：具体工具的实现、权限和输出约定。
- [端到端生命周期](./lifecycle.md)：从用户输入到会话落盘的完整链路。
