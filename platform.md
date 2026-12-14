# 平台化运行时：Durable 与 Chord

> 分析基线：pi 1.9.1 · commit 7cf495dd7。文中源码行号均按该提交核对；技术结论以源码为准，README 与 spec 只用于定位代码。

pi 的运行时能力分布在几个不同的包里。`pi-agent-core` 是进程内的 agent loop，持有当前 transcript，负责流式事件、工具执行和 steering/follow-up 队列；`pi-coding-agent` 是建立在其上的 CLI/产品层，把会话树持久化为 JSONL，但执行循环仍发生在当前进程；`pi-durable` 把对话、模型请求、工具调用和自定义状态都变成可持久恢复的记录；`pi-chord` 则解决另一个维度的问题：对象如何跨进程存在、被引用、在插件热重载后继续存活。平台层不是把 CLI 做得更大，而是把“状态在哪里、失败后由谁接手、代码换掉后旧工作怎么办”从进程内提升为协议。

本文的核心结论有三点。

1. Durable 的本质不是“带存储的聊天”，而是单写入序列加可恢复任务状态机。除显式的延迟提交（只用于可丢的进度）外，`Session` 只发布已存储的提交，`Writer` 先落盘再按行序发布；因此模型上下文、UI 视图和崩溃恢复读的是同一份已提交日志。这个顺序保证比“持久化”本身更关键。
2. Durable 的恢复是检查点重放，不是副作用重放。进程死亡时正在执行的模型请求没有可查询的结果，只能按失败尝试计费并重试；工具调用则在记录执行意图之后，用 `replay: "safe" | "unsafe"` 划出重跑边界。外部副作用没有统一的 exactly-once：模型请求在重试时是 at-least-once，未声明 safe 的工具在意图提交后是 at-most-once；提供去重或重挂接的只有提交记录、准入去重和嵌套调用键，它们不等于外部操作的 exactly-once。
3. Chord 的 contract/facet/reference 层是为了让“对象身份、引用生命周期、代码版本”在跨进程和热重载下仍然可判定。Durable 复用了 Chord 的 `Context`、delta、JSON、watch、output、SQLite 和 store，但不使用它的 host/facet/reference/link 层；两者共享的是底层事务与数据表示，不是对象模型。

## 为什么需要平台层（与 CLI/agent-core 的边界）

`pi-agent-core` 的 `Agent` 明确拥有三样东西：当前 transcript、生命周期事件、以及 steering/follow-up 队列（`packages/agent/src/agent.ts:194`）。它的 `AgentState` 是可变的进程内状态，包含 `messages`、`tools`、`isStreaming`、`pendingToolCalls`（`packages/agent/src/types.ts:382-420`）。这足以支撑一个交互式 CLI，但进程退出后，正在执行的工具调用、排队中的输入和模型请求都没有独立于进程的记录。

`pi-coding-agent` 往前一步：它把会话树追加到 JSONL 文件（`packages/coding-agent/src/core/session-manager.ts:989`），因此会话历史可以跨进程保留。它的扩展是运行在 Pi 进程内的 TypeScript 模块，拥有与进程相同的操作系统权限，可以订阅事件、注册工具和命令、修改 UI（`packages/coding-agent/docs/extensions.md:5`，`packages/coding-agent/src/core/extensions/loader.ts:1`）。这是产品级扩展，不是可持久恢复的执行模型：扩展代码随进程启动，`/reload` 重载模块，但不会把一次工具调用表示为可恢复的任务，也不会在崩溃后由另一个进程接管半个 turn。

Durable 至少改变了四个默认假设：

| 轴 | agent-core / coding-agent | Durable |
| --- | --- | --- |
| 状态 | 进程内 transcript；会话文件是历史记录 | 提交日志加表记录是唯一事实源 |
| 执行 | 当前进程的 async 调用链 | 持久任务状态机，任意进程可恢复 |
| 并发 | 调用方直接驱动 loop | 单一 mutation line 加调度器，提交与执行分离 |
| 失败 | 由调用方处理 | 任务重试、重启上限、阻塞/孤儿状态、报告 |

这些层不是替代关系。CLI 需要的是低延迟和直接的工具权限；Durable 需要的是可恢复性和多租户隔离；Chord 需要的是跨进程对象和不断机热重载。把它们放在一个包里只会让每种场景都背上不必要的约束。

### 状态先提交再展示

Durable 的 `Session` 内核有一段很直接的约束：“只有已提交状态可被观察”。文档给出的机制是：mutation line 一次执行一个 job；有写操作的提交进入 `Writer` 的待发批次；`Writer` 把“没有调用在途时准入的所有提交”合成一次 `Storage.commit()`，然后按行序逐个发布，两个发布之间隔一个 macrotask（`packages/durable/src/session/session.ts:192-218`）。发布时先写读缓存、做内存 adopt、发内部观察者，再在一个 microtask 后通知 `observeCommits()`；这些通知排在等待者的 resolve 和 abort 之前（`packages/durable/src/session/session.ts:1330`，`packages/durable/src/session/session.ts:1397-1405`）。

这条顺序有三个直接后果。

第一，模型上下文、UI 视图和恢复逻辑不会分叉。`EntryRecord.model` 是模型看到的消息，`EntryRecord.data` 是应用看到的数据（`packages/durable/src/types.ts:481-496`）；两者在同一条 entry 里提交。如果 UI 可以先显示一个尚未存储的 entry，崩溃后这条 entry 可能永远不会进入模型上下文；如果模型可以先看到它，模型就可能基于一个已丢失的状态继续行动。先提交再展示把这两种分叉都消掉了。

第二，等待者不会看到未持久化的提交。`Writer` 在发布一个 part 之前先注销它写的 key，让该 part 的后续工作看到它“已发布”，而等待同一 key 的 job 在这个 part 发布后才被放行（`packages/durable/src/session/writer.ts:245-257`）。`Submission.wait()` 注册的 waiter 也是由提交发布来 resolve 的（`packages/durable/src/harness/submissions.ts:134-146`），不是由执行它的任务直接回调。因此“等待”语义天然是“等到这个结果已经落盘并且可见”。

第三，提交失败是最终的。`Storage.commit()` 或 `mintId()` 抛错会失败整个 Session，之后所有调用收到 `SessionFailed`，Session 自行关闭；读操作只有 `StorageRequestError` 和调用方取消两种错误不会失败 Session，瞬态错误必须在 Storage 方法内部重试（`packages/durable/src/types.ts:1374-1377`，`packages/durable/src/session/session.ts:213-217`）。这避免了“提交可能成功也可能失败”的模糊状态向上传播。

唯一的例外是延迟提交：`CommitPersistence` 的 `deferred` 允许只修改既有 `history: "latest"`、`fork: "initial"` 会话文档的提交先在内存中采用、先展示给 watch/view，稍后再存储（`packages/durable/src/types.ts:1217-1228`，`packages/durable/src/session/transaction.ts:845-862`）。这不是对顺序保证的破坏，而是明确承认“这类状态可以丢”：流式进度、临时展示值可以延迟；entry、新文档、任务状态会立刻存储。崩溃会丢掉尚未存储的延迟提交，因此不能从中派生任何持久结论。

## Durable：提交、恢复与任务图（流程图）

### 核心数据模型

Durable 把状态分成五类记录，再加按 Session、会话、任务三种 scope 归属的文档。五类表记录是 `ConversationRecord`、`EntryRecord`、`SubmissionRecord`、`TaskRecord` 和 `DocumentRecord`；文档则是这些 scope 下的 JSON 状态。

`ConversationRecord` 保存不可变身份、fork 祖先和创建者边：`parent` 指向父会话和包含式 entry，`owner` 记录创建它的任务（`packages/durable/src/types.ts:450-462`）。fork 的可读范围由 `parent.at` 决定，后续写入互不影响。

`EntryRecord` 是只追加的 transcript 事件。它同时携带 `model`（贡献给模型上下文的消息）、`data`（应用自定义 JSON）、`head`（从哪条 entry 开始新的活动上下文）、`edits`（对更早 entry 的省略/替换）和 `byTaskId`（哪个任务写的）（`packages/durable/src/types.ts:481-496`）。把 `model` 与 `data` 分开，意味着“显示一条消息”和“让模型看到一条消息”可以是不同的决定；`head` 与 `edits` 则让 reset、compaction 和上下文修补都表达为不可变 entry，而不是改写历史。内建 entry 种类只有六个：`pi.user`、`pi.assistant`、`pi.system`、`pi.tool-result`、`pi.reset`、`pi.compaction`（`packages/durable/src/entries.ts:15-34`）。

Entry 的 `head`、`edits` 和 `model` 组合成 Durable 的上下文投影机制。`head` 标记活动上下文的起点；`edits` 可以省略或替换更早 entry 对模型的贡献；compaction 写一条 `pi.compaction` entry 并带上新的 `head`，而不是删除旧 entry。这样同一个 conversation 可以同时拥有完整历史、当前模型上下文和 fork 的 as-of 视图。entry 永远不可变，fork 通过 `parent.at` 继承历史；只有 rewindable 文档支持 `snapshotAsOf()`（`packages/durable/src/types.ts:1340-1352`）。代价是读取上下文需要重放 entry 和 edits，而不是读一份物化的 transcript；Durable 用 `ContextView` 和缓存的范围读摊薄这个成本，但历史越长，扫描和 token 估算越贵。

| entry kind | `model` | `data` | 写入者 |
| --- | --- | --- | --- |
| `pi.user` | 用户消息 | 无 | submission 准入 |
| `pi.assistant` | assistant 消息 | 无 | generation |
| `pi.system` | `content` 为空的 system 消息，携带 sections 和工具变更 | 无 | generation 的 prepare |
| `pi.tool-result` | tool result（末尾含诊断） | 结构化诊断 | tool 任务 |
| `pi.reset` | 无，或 handoff 用户消息 | 无 | `Conversation.reset()` / handoff |
| `pi.compaction` | 包装后的摘要用户消息 | `{ reason }` | compaction 任务 |

`SubmissionRecord` 是一次输入的生命周期，不是一次执行。它区分 `type: "input" | "write" | "continue"`，状态有 `queued`、`placed`、`done`、`unanswered`；`input` 记录被放置的 entry 和最终答案 entry，`write` 只记录被动写入，`continue` 不放置 entry（`packages/durable/src/types.ts:534-627`）。`requestId` 是宿主提供的会话级去重键：同一个 requestId 再次提交会返回已有 submission，而不是创建第二个（`packages/durable/src/harness/submissions.ts:230-238`）。

`TaskRecord` 是一个持久状态机的完整替换记录。状态包括 `pending`、`running`、`waiting`（等待 `on` 中的任务，带 `policy`）、`sleeping`（时间或信号）、`completing`（结果已决定但下属工作未结束）和 `terminal`（`packages/durable/src/types.ts:686-736`）。任务定义包含 `name`、`version`、`initial()`、穷尽的 `phases` 映射、`abort` 和可选的 `migrate`（`packages/durable/src/types.ts:372-395`）。每条记录还带 `owner`、`background`、`abortRequested`、`abandonOnRestart`、`startedAt`/`endedAt` 和 `restarts`（`packages/durable/src/types.ts:738-798`）。

`DocumentRecord` 是“带版本的 JSON 文档”的持久登记：`kind`、可选的 family `key`、scope（session/conversation/task）、创建与退休的 `Seq`，以及会话文档的 `history`/`fork` 语义（`packages/durable/src/types.ts:800-837`）。文档内容本身是 base 或 delta 操作批（`packages/durable/src/types.ts:917-928`）。这使 Durable 可以在一张通用的文档表上承载差异很大的状态：agent 配置、inbox、live 运行展示、usage、任务私有文档，而不需要为每种状态建表。

ID 与顺序是两套东西。`Id<Kind>` 是全局递增的数字身份，`Seq` 是“一次原子存储提交”的序号；ID 顺序是创建顺序，Seq 允许空洞（`packages/durable/src/types.ts:24-40`）。`Storage.mintId()` 必须返回大于本存储打开以来以及所有已存 ID 的新 ID，扫描按 ID 排序就是创建顺序（`packages/durable/src/types.ts:1405-1410`）。这是任务图、等待和分页都依赖的基础不变量。

### 提交协议

一次输入从准入到 generation task，再到 assistant entry，主路径如下。图中把“调用方”“Session 行”“Writer/Storage”分成三条泳道；时间从上往下。

```text
调用方                     Session 行                         Writer / Storage
  |                           |                                   |
  | root.submit(input)        |                                   |
  |-- commitWith ------------>| #enqueue (mutation line)          |
  |                           | admitSubmission(tx)               |
  |                           |   +-- append pi.user             |
  |                           |   +-- create submission(placed)   |
  |                           |   +-- create pi.generation task   |
  |                           |   +-- pi.live.run = task          |
  |                           | settleSuccess() -> writes         |
  |                           | Writer.admit(part, keys) -------->|
  |                           |                                   | Storage.commit([batches])
  |                           |                                   |   seq per batch
  |                           |<---------- receive(index, seq) ----|
  |                           | publish(part)                     |
  |                           |   adopt in memory                 |
  |                           |   internal observers              |
  |                           |   observeCommits (1 microtask)    |
  |<-- commit resolves -------|                                   |
  |                           |                                   |
  | submission.wait() ------->| register waiter on the line       |
  |<-- resolved by publication|                                   |
```

图的上半段是“提交”，下半段是“发布”。真正让提交成为边界的不是 `Storage.commit()` 返回，而是发布完成：`Session.commit()` 的文档说即时提交“在已存储并发布后 resolve，且排在所有更早提交的结果之后”（`packages/durable/src/types.ts:1234-1242`）。`Writer` 的实现与此一致：它先调用 Storage，拿到每个 batch 的 seq，然后逐个 part 发布；发布之间用 `hop()` 让出一个 macrotask，使前一个 part 的等待延续先运行（`packages/durable/src/session/writer.ts:161-191`，`packages/durable/src/session/writer.ts:239-240`）。

`commit` 回调里只能通过 `tx` 读。回调完成后 `settleSuccess()` 会封存事务、准备文档操作、组装原子批次；任何失败都会中止所有变更，不会出现“部分写入”的中间态（`packages/durable/src/session/transaction.ts:813-833`）。事务内第一次表写之后再通过 `tx` 读表会抛 `ReadAfterWrite`（`packages/durable/src/session/transaction.ts:1195`）；同一回调里再通过 Session 或 Storage 读，则可能排在这一行的提交后面，永远等不到（`packages/durable/src/types.ts:1236`）。这条限制让一次事务的读集合在写之前确定，也让 Storage 可以在没有 savepoint 的情况下先检查后写入。

为什么“提交”和“执行”要分开？因为提交表达的是“用户意图已被持久记录”，执行表达的是“谁来推进这个意图”。`admitSubmission()` 在同一个事务里追加 `pi.user`、创建 `SubmissionRecord`、创建 `pi.generation` 任务并写入 `pi.live.run`（`packages/durable/src/harness/submissions.ts:221-319`，`packages/durable/src/harness/generation.ts:1347-1357`）。事务提交后，输入已经不会因为调用方断开而丢失；调度器可以在任意进程、任意时刻运行这个任务。`Conversation.submit()` 返回的是 `Submission`，不是答案；`wait()` 只是注册一个等待者（`packages/durable/src/harness/submissions.ts:66-74`，`packages/durable/src/harness/submissions.ts:134-146`）。

这个分离带来的能力是可组合的：busy 时可以排队或 steer，`requestId` 可以跨重启去重，`afterFailedRun` 可以决定失败后排队输入的去向，子 agent 可以把“等待子会话”表达为一个任务状态而不是一个悬挂的 Promise。反过来，如果把提交和执行合成一个调用，所有这些状态都只能存在于调用栈里，进程一死就消失。

一次回答的提交发生在 `GenerationTask` 的 `answer()`：它在一个事务里追加 `pi.assistant`、结束 `pi.live.run`、并把该 run 的所有输入 settle 为 `done`（`packages/durable/src/harness/generation.ts:960-966`，`packages/durable/src/harness/live.ts:317-330`）。因此“答案可见”和“输入完成”是同一个提交的两个效果，不会出现输入已 done 但答案还没落盘的空窗。

最小接入大致是这样：

```ts
const harness = await Harness.open(storage, { models, registry }, context);
const root = await harness.root(context, { agent: { model } });

const submission = await root.submit({ type: "input", content: "..." }, context);
const settled = await submission.wait(context);
if (settled.status === "done" && settled.type === "input") {
  const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
  console.log(answer?.model?.[0]);
}
await harness.close(context);
```

`Harness.open()` 只打开存储并恢复 live 任务，不自动开始执行；需要恢复被上次进程留下的工作时调用 `harness.resume()`，只读的查看端用 `readOnly: true` 打开，写入、`resume()` 和会启动任务的调用都会被拒绝（`packages/durable/src/harness/types.ts:805-869`）。`root.submit()` 的返回值是一个可等待、可中止的 `Submission` 句柄；进程重启后可以用 `harness.submission(id)` 或相同 `requestId` 重新拿到它（`packages/durable/src/harness/submissions.ts:123-146`）。这个例子里没有出现的 `defineTask()`、`defineDoc()`、`defineSignal()` 和 hook API 才是接入成本的主要部分；只用内建 generation/tool/compaction 的宿主主要面对 `Harness` 和 `Storage` 两个大接口。

### 崩溃恢复

Durable 的恢复入口是 `Harness.open()`：它打开 Session 后调用 `openTasks()`（`packages/durable/src/harness/harness.ts:610-628`）。调度器的 `open()` 扫描所有 live 状态（`pending`、`running`、`waiting`、`sleeping`、`completing`），把 `running` 改回 `pending` 并把 `restarts` 加一；它不在 open 时派发任务，而是要等 `resume()` 或后续的 submit/wait 触发（`packages/durable/src/harness/scheduler.ts:478-523`，`packages/durable/src/harness/scheduler.ts:529-534`）。

```text
存储中:
  task id=42, kind=pi.generation, state=running,
  checkpoint={ phase: "request", attempt: 1 }, restarts=2

进程崩溃

Harness.open()
  +-- openTasks()
        +-- scan live statuses
        +-- running -> pending, restarts=3

resume()
  +-- reserve()
        +-- restarts >= restartLimit ?
        |     +-- built-in task: phase 自己结束（endCutOff）
        |     +-- 其他 kind: scheduler 直接 faulted
        +-- 否则 start invocation
              +-- GenerationTask.request
                    +-- task.restarts != undefined
                          +-- interrupted(): 这次请求记为失败尝试
                                +-- 还有 retry: sleep(backoff) -> retry -> prepare
                                +-- 没有 retry: run 结束，inputs unanswered
```

这张图里最关键的一点是：`restarts` 不是“重启次数”的装饰字段，而是恢复语义的输入。`GenerationTask` 的 `request` 和 `poll` 阶段在开头检查 `task.restarts !== undefined`，一旦成立就进入 `interrupted()`：把这次请求当作一次失败尝试，而不是重新发送（`packages/durable/src/harness/generation.ts:289-293`，`packages/durable/src/harness/generation.ts:350-355`）。原因很实际：模型请求发出后进程死亡，客户端无法知道 provider 是否已经处理；协议层没有可查询的请求 ID。能确定的只有“结果未知”，所以只能按失败尝试处理，并在 `settings.retry` 允许时重试。`settings.retry` 默认 `maxRetries: 3`，带指数退避（`packages/durable/src/harness/agent.ts:23-28`）。

`interrupted()` 不是简单地把任务标失败。它会把已提交的 partial 内容转成一条 aborted entry（如果有），写入 `pi.live.generation.retry` 供 UI 展示，然后睡到退避时间；如果还有重试额度，下一次尝试从 `prepare` 重新来；如果没有，run 以 `unanswered` 结束，原因 `interrupted`，并记录 `live.runFailure`（`packages/durable/src/harness/generation.ts:570-614`）。延迟响应（deferred response）是另一条路：checkpoint 里存了 provider 返回的 handle 和 `pollAt`，崩溃后下一次尝试重新 poll，而不是重新发起请求（`packages/durable/src/harness/generation.ts:328-365`）。

`sleeping` 和 `waiting` 任务在恢复时不计数为 restart：它们在崩溃时没有 invocation，重开后会留在原状态，等时间或信号把它们变成候选。`sleeping` 以 `until` 或 `signals` 为准；`waiting` 以 `on` 中的任务终态为准。信号值是任务记录里的 JSON，按 kind 的 schema 校验，睡眠的 key 消费一次；`wake()` 只报告最早的时间睡眠，纯信号睡眠不保持进程存活（`packages/durable/src/types.ts:713-724`，`packages/durable/src/signals.ts:74`，`packages/durable/src/harness/scheduler.ts:1895-1899`，`packages/durable/src/harness/scheduler.ts:568-584`）。因此对“等一个人审批”这种场景，Durable 不需要挂一个进程或轮询数据库：把等待写成 `sleeping`，把回答写成 signal，进程可以完全退出。

崩溃循环有第二道上限。`restarts` 只在任务提交了一个“不同的状态”时清零；`progressed()` 会在任务前进时删掉这个计数（`packages/durable/src/harness/scheduler.ts:3302-3307`）。如果任务连续被切断而没有任何状态变化，达到 `settings.restartLimit`（默认 5，`Infinity` 表示不设上限）后，内建任务会自己结束，其他 kind 由调度器直接置为 `faulted`（`packages/durable/src/harness/scheduler.ts:2016-2031`，`packages/durable/src/harness/agent.ts:61`）。这条规则针对的是“每次恢复都在同一处杀死进程”的确定性崩溃，而不是普通的模型错误。

工具调用的恢复边界比模型请求更严格。`ToolTask` 在执行前先提交“执行意图”：最终参数和 `replay: "safe" | "unsafe"`（`packages/durable/src/harness/tool.ts:101`，`packages/durable/src/harness/tool.ts:207`）。恢复时，如果存储的意图和当前定义都声明 `safe`，才重新执行；否则不重跑，而是写一条错误结果，说明“工具被中断，可能已部分运行”（`packages/durable/src/harness/tool.ts:236-267`）。这相当于：有副作用的工具在意图提交之后至多执行一次；声明为 safe 的工具才允许至少一次。工具作者必须自己选择这个契约，不能由运行时猜测。

准入层还有一层去重：相同 `requestId` 的提交返回已有记录（`packages/durable/src/harness/submissions.ts:230-238`）；嵌套工具调用用 `NestedCallDoc` 的 key 重新挂接已有的子任务或结果（`packages/durable/src/harness/tool.ts:742-756`）；Durable 的 code mode 用 `pi.codemode.run` 和 `pi.codemode.journal` 记录脚本起点与每次投递的结果，恢复时按顺序重放（`packages/durable/src/codemode/codemode.ts:1-35`）。这些都只覆盖“记录”和“内部调用”，不覆盖外部 API 的重复副作用。

因此，Durable 的幂等边界可以写成三句话：提交记录是原子的；准入和内部调用键可以去重；外部副作用靠 `replay` 声明和工具作者自己的幂等设计。把第三点说成“框架保证 exactly-once”是不准确的。

| 边界 | 保证 | 源码依据 |
| --- | --- | --- |
| entry、task、submission 的写入 | 与同一提交一起原子生效 | `packages/durable/src/types.ts:1379-1395` |
| 输入准入 | 同一 `requestId` 返回已有 submission | `packages/durable/src/harness/submissions.ts:230-238` |
| 模型请求 | 结果未知按失败尝试重试，可能重复请求 | `packages/durable/src/harness/generation.ts:289-293` |
| 有副作用的工具 | 意图提交后不再重跑，写“可能已执行”错误 | `packages/durable/src/harness/tool.ts:236-267` |
| `replay: "safe"` 的工具 | 允许从意图重跑 | `packages/durable/src/harness/tool.ts:243` |
| 嵌套工具调用 | 按 key 重挂接已有任务/结果 | `packages/durable/src/harness/tool.ts:742-756` |
| code mode 脚本 | 按 journal 顺序重放已投递结果 | `packages/durable/src/codemode/codemode.ts:1-35` |

这张表解释了为什么 Durable 的“恢复”不能简单描述成“从上次中断处继续”：它恢复的是任务的检查点和已提交记录，外部世界是否已经发生变化，需要工具或扩展自己回答。

### 任务图与所有权

每个任务都有明确的所有者：要么是会话（顶层任务），要么是另一个任务（子任务）（`packages/durable/src/types.ts:402-409`）。这个所有权不是展示用的边，而是生命周期和取消的边界：

- `waiting` 状态让任务不持有调用栈地等待 `on` 中的任务结束，`policy` 决定 `allSettled`、`failFast` 还是 `any`（`packages/durable/src/types.ts:405-409`，`packages/durable/src/types.ts:705-712`）。
- 任务在结果已决定、但自己拥有的普通工作还没结束时进入 `completing`；只有下属工作全部结束才变成 `terminal`（`packages/durable/src/types.ts:725-730`）。这是结构化并发：父任务不能先于子任务拿到最终回执。
- 终止是自底向上的：中止一个任务会先中止它拥有的工作，等这些工作结束，才运行它自己的 abort handler（`packages/durable/src/harness/scheduler.ts:639-646`，`packages/durable/src/types.ts:383-384`）。
- `background: true` 的会话级任务被排除在普通 idle 等待、会话中止和级联之外，成为“可以比父级活得更久”的边界（`packages/durable/src/types.ts:431-443`）。

子 agent 在 Durable 里没有一个特殊类型：它就是一个 task-owned conversation，父工具创建它、提交输入、等待 submission，父任务结束时按 ownership 级联（`packages/durable/src/types.ts:446-447`）。这样 subagent 的隔离、取消和恢复都复用会话和任务的语义，而不是另造一套进程管理。

内建任务只有三个：`pi.generation`、`pi.tool`、`pi.compaction`（`packages/durable/src/harness/registry.ts:7`）。它们分别对应“一次 run 的模型推进”“一次工具调用”“一次上下文压缩”。`GenerationTask` 的阶段覆盖 `prepare`、`request`、`retry`、`poll`、`tools`、`finish`、`drain`、`yield`（`packages/durable/src/harness/generation.ts:72`）；`ToolTask` 有 `call`、`execute`、`parked`（`packages/durable/src/harness/tool.ts:94`）；`CompactionTask` 有 `select`、`summarize`、`retry`（`packages/durable/src/harness/compaction.ts:59-62`）。所有任务都通过 `defineTask()` 注册，内置任务不可被移除或替换（`packages/durable/src/harness/registry.ts:7-9`）。

| 状态 | 含义 | 恢复时的处理 |
| --- | --- | --- |
| `pending` | 可调度，checkpoint 就是恢复点 | 重新保留 |
| `running` | 被某个 in-memory invocation 保留 | 改回 `pending`，`restarts++` |
| `waiting` | 等 `on` 中的任务结束 | 保留，等依赖终态 |
| `sleeping` | 等时间或信号 | 保留，按 `until`/signal 唤醒 |
| `completing` | 结果已决定，等下属工作结束 | 保留，继续 drain |
| `terminal` | 最终回执 | 不再调度 |

任务定义不是普通的 async 函数，而是一张穷尽的 phase 映射。每个 handler 只能通过 `runtime.commit()` 提交下一个 checkpoint 或终态；返回而不提交持久进展会被视为 fault。这个约束把“任务在做什么”变成一个可序列化的值，而不是闭包里的局部变量。任务版本用于迁移：新定义可以接管旧 checkpoint；旧定义不能接管新 checkpoint；没有 `migrate` 的版本升级会让任务阻塞，而不是猜一个形状去运行（`packages/durable/src/types.ts:372-395`，`packages/durable/src/harness/scheduler.ts:3326-3329`）。

任务图是这些记录的一个实时投影，不是另一份持久状态。它由第一个观察者在 Session 行上构建，最后一个观察者离开时丢弃；只包含 live 任务，节点带 `owner`、`conversationId`、`background`、`abortRequested`、状态和它拥有的会话列表（`packages/durable/src/harness/task-graph.ts:46-68`，`packages/durable/src/harness/task-graph.ts:96-125`，`packages/durable/src/harness/task-graph.ts:223-241`）。任务终态时节点从图中删除，但 terminal 记录仍留在表里，供等待、审计和重新打开使用。这个拆分是刻意的：UI 需要的是“现在有什么在跑”，而不是把所有历史都物化成图；把图做成持久文档会让每次任务状态变化都多一次写，并让“终态之后”的语义变得含糊。

图也有代价。一个 terminal 任务的子会话会失去父节点，之后在这个会话里新建的任务会显示为顶层节点；父子关系只能从 `ConversationRecord.owner` 回查。`completing` 节点会显示结果状态但不会显示下属工作细节。这些不是 bug，而是“图是 live 投影”这一决定的直接结果。

## Durable：存储、工具与扩展

### 存储

`Storage` 是 Durable 唯一的持久化契约。它接收按顺序排列的多个 batch，每个 batch 是一个原子提交、有自己的 seq；实现必须保证全局 ID 唯一、conversation/entry 创建不可变、文档记录一致，并把值从调用方分离。`receive(index, seq)` 是持久化回执，不是发布；Session 之后才发布（`packages/durable/src/types.ts:1379-1403`）。`commit()` 或 `mintId()` 的任何错误都是致命的，读操作只允许 `StorageRequestError` 或上下文取消两种“只失败这次读”的错误（`packages/durable/src/types.ts:1374-1377`）。

目前有五个后端，覆盖不同的部署面：

| 后端 | 位置 | 事务/提交特征 |
| --- | --- | --- |
| `MemoryStorage` | `packages/durable/src/storage/memory.ts:239` | 进程内 Map，克隆并冻结写入，逐 batch 检查后立即生效 |
| `SqliteStorage` | `packages/durable/src/storage/sqlite/storage.ts:161` | 一次调用一个 SQL 事务；不用 savepoint，先检查后多行写入 |
| `JsonlStorage` | `packages/durable/src/storage/jsonl/storage.ts:262` | 追加日志加 sidecar，可选 fsync；可只读打开 |
| `IndexedDbStorage` | `packages/durable/src/storage/indexeddb.ts:409` | 浏览器；一次调用一个 `readwrite` 事务 |
| `StoreStorage` | `packages/durable/src/storage/store/storage.ts:94` | 建在 Chord store 上；以 owner 名义 claim，提交是 store 的一个 composite write |

SQLite 的实现值得单独看：它在一个事务里先读元数据和所有 batch 的状态，再在内存中逐个检查；被拒绝的 batch 停止后续 batch，但之前的 batch 已经写入并提交；检查通过后按表做多行写入，因此一次调用无论多少 batch 都只需要少量语句（`packages/durable/src/storage/sqlite/storage.ts:152-194`）。它明确不使用 savepoint，因为 Cloudflare Durable Objects 的 SQL 不允许；这也是“先检查后写”而不是“写失败再回滚”的原因。

`Writer` 在其上做组提交：mutation line 准入的多个 part 可以合成一次 `Storage.commit()` 调用，每个 part 仍然是独立的 batch、独立的 seq；发布则按 part 逐个进行（`packages/durable/src/session/writer.ts:71-80`，`packages/durable/src/session/writer.ts:161-191`）。这减少了并发提交的往返次数，但没有把多个逻辑提交合并成一个原子提交。

`CachedStorage` 是 Session 自己的写穿缓存：只缓存 conversation、task、已写 submission 等热点记录；每次提交在发布时应用，而不是在拿到持久化回执时应用；只读 Session 不使用它（`packages/durable/src/session/cached-storage.ts:1`）。这解释了为什么 `Storage` 的实现可以很简单，而读性能仍然可控：热读由 Session 层兜住，冷读才落到后端。

写放大是这套设计的直接成本。每次 submission 状态变化写一条完整记录；每次任务 phase 变化写一条完整 `TaskRecord`（包括 checkpoint、memos、ownership）；每条消息和每个工具结果写一条不可变 entry；每个文档修改写 delta，达到 checkpoint 时还要写一次 base。组提交减少的是存储往返，不是字节数；一次任务从 `pending` 到 `terminal` 可能产生多次记录替换，一次带工具的 run 还会叠加每个工具任务的记录、每个结果 entry 和 live 文档的进度提交。对长会话来说，entry 日志和任务历史是主要增长项，文档 base/delta 是第二项。压缩、文档 retention 和外部归档必须按这个增长模型设计，不能假设它只是一个聊天记录表。

文档存储不是关系表。`defineDoc()` 定义一个带 `kind`、`version`、`initial()`、`migrate()` 和 `checkpointWhen()` 的 JSON 文档（`packages/durable/src/documents.ts:39-80`）。每次修改产生 delta 操作；`checkpointWhen()` 决定何时把当前值写成完整 base，以限制重放长度。会话文档的 `history` 决定是否保留历史快照，`fork` 决定 fork 时从当前值、初始值还是某个 entry 的值开始（`packages/durable/src/types.ts:59-64`）。这让 agent 的配置、inbox、live 展示和 usage 可以各自演进版本，而不需要改表结构；代价是无法用 SQL 对这些文档做跨文档查询，只能按 address 读取或扫描。

与 Chord 的关系在这里最清楚：`StoreStorage` 是 Durable 的 `Storage` 在 Chord store 上的实现，它用 owner 名 claim 表和文档命名空间，把 Durable 的 batch 作为 store 的 series commit 写入，共享 store 的 ID 分配器（`packages/durable/src/storage/store/storage.ts:1-6`，`packages/durable/src/storage/store/storage.ts:94-122`）。Chord 完全不知道 Durable 的存在；Durable 也不需要 Chord 的 host/object 层。这是“共享存储底座”而不是“Durable 跑在 Chord 对象上”。

### 工具执行环境

`ExecutionEnv` 是一个很小的能力接口：`FileSystem` 加 `Shell`（`packages/durable/src/env/index.ts:268`，`packages/durable/src/env/index.ts:438`，`packages/durable/src/env/index.ts:453`）。它提供 `lstat`、`readFile`、`writeFile`、目录读取、二进制读取、行扫描、文件监听，以及 `exec`/`cleanup` 两项 shell 能力；错误的分类是 `FileError`/`ExecutionError`，不是把所有失败都变成异常字符串。

Durable 的工具不直接碰 `node:fs` 或 `process.cwd()`。`read`、`write`、`edit`、`bash` 都通过 `api.env` 拿到当前调用所属会话的 `ExecutionEnv`（`packages/durable/src/tools/bash.ts:104-111`，`packages/durable/src/tools/read.ts:116-118`，`packages/durable/src/tools/write.ts:27-34`）。`Harness` 在 `buildEnv()` 里根据会话 `pi.agent.cwd` 构造环境（`packages/durable/src/harness/harness.ts:296-302`），每次使用都重新解析。这个间接层是 `pi-env` 能透明替换远程环境的前提：工具看到的仍然是同一组 `ExecutionEnv` 方法，而文件、命令实际跑在另一台机器上。

工具本身是 `ToolRegistration`：参数 schema、`execute`、可选的 `replay`、`executionMode`、`prepareArguments`、`outputLimits`、`callers`、`cancel`（`packages/durable/src/harness/types.ts:425-479`）。`ToolTask` 负责把一次调用变成持久任务：读取调用、解析工具、校验参数、运行 `beforeTool` hooks、提交意图、执行、把结果写成 `pi.tool-result` entry。工具可以返回 park（等待信号或时间），也可以通过 `api.executeTool()` 发起嵌套调用；嵌套调用是另一个工具任务，但结果写回调用者的 `NestedCallDoc`，不进入模型上下文（`packages/durable/src/harness/tool.ts:136-141`）。

工具调用有三层记录：`pi.live` 文档里的 `ToolSlot`/`NestedToolSlot` 是展示状态（运行中输出、details、diagnostics）；`pi.tool` 任务记录是执行状态（phase、replay、checkpoint）；最终结果是 `pi.tool-result` entry（模型发起的调用）或 `NestedCallDoc`（嵌套调用）（`packages/durable/src/harness/live.ts:37-64`，`packages/durable/src/harness/tool.ts:136-141`，`packages/durable/src/entries.ts:24`）。把这三层分开，UI 可以高频更新而不写 entry，恢复只依赖任务和结果，不依赖展示状态。

`callers` 这个字段值得注意：一个 code mode 工具可以声明 `["model"]`，让脚本不能递归启动脚本；MCP 工具可以声明 `["tools"]`，让模型永远看不到它，只由脚本调用（`packages/durable/src/harness/types.ts:450-455`）。这把“谁可以调用工具”从提示词约定变成了运行时约束。

### 扩展、提示词与压缩

Durable 的扩展是一个声明式对象：`name`，可选的 `namespace`、`tools`、`sections`、`hooks`、`wraps`、`tasks`（`packages/durable/src/harness/types.ts:521-535`）。注册表是进程内的、可变的：`install()` 替换同名扩展，`uninstall()` 移除；每次发布都会唤醒调度器重新考虑被阻塞的任务（`packages/durable/src/harness/registry.ts:71-90`）。注册表本身不存储；会话在 `pi.agent` 里存扩展的名字和选择，在每个阶段按当前注册表解析（`packages/durable/src/harness/agent.ts:47-55`，`packages/durable/src/harness/harness.ts:284-293`）。

每个会话的 agent 是 `pi.agent` 文档：model、thinking level、扩展选择、工具过滤、instructions、cwd、maxTurns 和 compaction 设置都在里面；它是 rewindable 的，fork 可以从对应的 entry 读取当时的配置（`packages/durable/src/harness/agent.ts:47-55`，`packages/durable/src/harness/types.ts:566-609`）。同一个 Harness 因此可以同时跑不同模型、不同工具集、不同工作目录的会话，而不用复制运行时。

这与 coding-agent 的扩展模型不同。coding-agent 的扩展是进程内模块，可以直接访问文件系统、进程、UI、命令和事件总线；`/reload` 重新加载模块（`packages/coding-agent/docs/extensions.md:3-7`）。Durable 的扩展更像“注册到运行时的一组声明”：它不能直接画 UI，不能注册斜杠命令，工具执行必须经过持久任务；换扩展不会重启进程，但正在运行的任务仍然按它声明时绑定的定义执行。任务定义带 `version` 和 `migrate`；新定义可以接管旧检查点，否则任务会阻塞为 `task_outdated`/`migration_failed`，直到注册表变化（`packages/durable/src/types.ts:164-167`，`packages/durable/src/harness/scheduler.ts:3326-3329`）。这是比“热重载代码”弱得多的保证，但和持久任务的状态兼容性要求匹配。

hooks 不是简单的事件回调，而是组合式的扩展点。`HookRunner.each(name, invoke)` 按注册表快照的顺序调用匹配的 handler；一个 handler 普通抛错会被报告，然后继续下一个；一旦这次调用被 signal，错误才向外传播（`packages/durable/src/harness/types.ts:251-258`）。`tool` 的 `beforeTool` 可以 `block`、改参数或返回 `sleep` 让调用停在 gate；`afterTool` 可以改结果、加诊断或 terminate；generation 的 `beforeRequest` 可以替换消息，`afterTools`/`afterRun` 可以要求额外的 durable task，`onYield` 可以决定一个答案是否成立（`packages/durable/src/harness/types.ts:1107-1160`，`packages/durable/src/harness/types.ts:1195-1229`）。`hookTask()` 把这些要求变成 generation 拥有的子任务，run 会进入 `finish`/`drain`/`yield` 等它们结束。这让“在回答前做一次检查”不是一段不可恢复的中间件，而是一组可观察、可取消的任务。

系统提示词不是一个随时可变的字符串，而是 `pi.system` entry 的序列。`planSystemEntries()` 会比较当前 `ContextView` 里重放的 sections 和工具声明与期望值：如果 head 之后没有 system entry，就写一条完整基线并省略之前所有 system entry；否则写最小补丁，必要时先删后加以恢复顺序（`packages/durable/src/harness/prompt.ts:57-91`）。`replaySections()` 按顺序重放 section 的 set/delete（`packages/durable/src/harness/prompt.ts:13-24`）。这意味着模型上下文可以从 entry 日志精确重建，而不是依赖进程内的 prompt 字符串；也意味着每次请求只写差异，不会把整段 prompt 重复写入日志。

压缩是一个独立任务（`pi.compaction`），不是 generation 内部的隐藏步骤。它选择一段范围、请求摘要、把摘要写成一条 `pi.compaction` entry，并带上新的 `head`；generation 在下一次 `prepare` 时看到压缩结果，再继续请求（`packages/durable/src/harness/compaction.ts:116`，`packages/durable/src/entries.ts:30-34`）。压缩也遵循同一套重试和崩溃规则：它可以被重启切断，达到上限后失败为 `compactionFailure`，而不是让 generation 悄悄跳过。这是“所有长工作都是任务”的一致性的好处：压缩的失败、重试、展示和恢复都能被统一观察。

## Chord：跨进程对象与插件热重载（组件图）

### 对象模型

Chord 要解决的问题不是“跨进程调用”，而是“跨进程的对象还能不能像对象一样被使用”。一个普通 JavaScript 对象有身份、方法、状态和生命周期；一旦跨进程，身份要可序列化，方法要经过线协议，状态要能订阅，生命周期要由引用计数决定，代码还可能被热重载替换。Chord 用四层来回答这些问题：contract 定义对象类型，facet 声明某个 host 提供哪些类型，host 承载对象和链接，reference 是消费者手中的能力句柄。

contract 是一个运行时的值，不是 TypeScript 接口。它包含 `kind`（`remote` 或 `local`）、`name`、`version`、`fingerprint`，类型层面还带 params、members 和历史（`packages/chord/src/contracts/contract.ts:22-35`）。`remote()` 要求提供 `params` 和 `hostAddress`，可以选择声明 `state`、`methods`、`events`、`admission` 和 flags；`local()` 只接受一张扁平的 members 表（`packages/chord/src/contracts/declare.ts:173-186`，`packages/chord/src/contracts/declare.ts:331-342`）。

params 是“哪一个实例”的键：一个扁平的必填标量记录，按声明顺序拼成 key；对象的进程内身份是 `contract.name|params.key|principalKey`，local 对象没有 principal 部分（`packages/chord/src/data/params.ts:25-31`）。principal 是调用者身份，由 link 盖章，应用自己定义类型；默认的 principal key 是 principal 的规范 JSON，也可以传自定义函数，但必须在每个 host 上一致（`packages/chord/src/data/principal.ts:15-28`）。这解释了为什么 remote 对象“每个 principal 一份”：身份里就包含了 principal key，撤销授权后重新连接会得到新的对象，而不是复用旧的授权状态。

facet 是“某个 host 上的一组声明”。`defineFacet()` 接收一个 setup 函数，setup 里只能调用 `host.serve(Type, factory, options)`、`host.serve(Registry, provider)`、`self.contribute()` 和 `host.references()`；它不能打开 native、不能声明文档、不能启动 job（`packages/chord/src/host/facet.ts:18-39`，`packages/chord/src/host/facet.ts:107-116`）。源码注释给出的理由很直接：facet 只做声明，所以它在 `load` 之后不会失败。factory 同样只声明：它返回 members，Chord 在 attempt 里检查实现并激活，setup 阶段不运行 factory（staging 的 recording self 除外）（`packages/chord/src/host/attempt.ts:596-603`）。所有会失败、会持有资源、会写状态的东西都必须放进对象；对象有 attempt、有文档、有 line、有生命周期，失败可以被隔离和重试。这是热重载能够“先 staging 再提交”的前提。

host 是一个逻辑身份加一个 incarnation；`address` 在 client 上是 `undefined`，`accept`/`connect`/`route` 分别承接子链接、父链接和按 host kind 的路由（`packages/chord/src/host/host.ts:317-320`，`packages/chord/src/host/host.ts:376-400`）。设计文档第 3 节把角色分为 server、worker、client；源码的 address/route 结构支持这个分层。`load()` 在一个批次里发布 facet 的声明，并激活所有空 params 的 local 类型；`reload()` 接收“完整的新插件集合”，而不是增量补丁（`packages/chord/src/host/host.ts:336-354`）。host 还持有 registry、store、routes、parent link 和 root scope；`root()` 为对象之外的代码（例如一个 Durable 工具）开一个调用作用域，结束时释放它拿到的所有引用（`packages/chord/src/host/host.ts:428-433`）。

reference 是消费者拿到的对象代理。它不是一个 DTO，也不是一个远程对象的本地副本：它把 contract 的 members 组装成一个普通对象，state 是 watchable，方法是函数，事件是订阅；它带 `state`、`retry()`、`release()`（`packages/chord/src/host/reference.ts:76-94`）。`get()` 等到对象 live 且 hydrated 才返回；`hold()` 立刻返回一个会跟随对象状态的引用，永不拒绝（除了非法 params 和 `not_ready`）（`packages/chord/src/host/host.ts:355-375`）。引用计数是对象生命周期的主线：对象在最后一个引用释放后结束，`linger` 可以让它多活一小段时间；local 空 params 对象是 host 生命周期，不受引用计数影响（`packages/chord/src/host/object.ts:1-12`，`packages/chord/src/host/object.ts:311`）。

为什么需要 reference 这一层，而不是让调用方直接拿 RPC stub？因为 Chord 要同时提供四件事：watch（状态变化以 delta 推送）、事件订阅、调用取消、生命周期。一个 RPC stub 只能表达“请求-响应”；引用则把“我还在使用这个对象”变成可计数的状态，并在对象重启、链接断开、代码重载时保持同一个消费者句柄。引用在失败时保留最后一次值，在对象重启后把订阅迁移到新实例，在一个 frame 里发 diff（`packages/chord/src/host/reference.ts:1-6`）。这让 UI 不会因为一次重启而清空，也让“重连”不需要应用层重写所有状态。

### 引用、生命周期与 principal

引用的状态机是 `loading`、`live`、`failed`、`ended`（`packages/chord/src/host/ref-state.ts:18`）。`loading` 涵盖激活、重试、等待依赖、等待链接；`failed` 分 `transient`（有退避重试）、`broken`（不自动重试）和 `waiting`（等事件唤醒）；`ended` 带结束原因（release、对象结束、host 关闭、撤销）。`get()` 在 `loading`/`failed{transient|waiting}` 上等待，直到 `readyTimeout`；`broken` 和 `denied` 立即拒绝（`packages/chord/src/host/host.ts:355-361`）。`hold()` 不做这个等待，它把状态直接暴露给 UI，由 UI 决定什么时候显示加载态（`packages/chord/src/host/host.ts:367-375`）。

引用的 hydration 指“绑定实例的每个 state member 都有值”；`hydrated()` 在满足条件或失败/释放时 resolve/reject（`packages/chord/src/host/reference.ts:1174`）。hydration 之后，引用对每个 state member 都保留最后一次值，即使消费者没有读过；对象切换时，引用把订阅迁移到新实例，并从旧实例取出最后值，在新实例上按同一个版本映射（`packages/chord/src/host/reference.ts:1-6`）。这解释了一个容易误解的行为：引用在 `loading` 时仍然可以读到最后值，但 watch 不会收到新值；在 `failed` 时 watch 会收到一次 failure call，但值仍然保留。这不是缓存策略，而是“引用是能力的生命周期”这一模型的必然结果。

principal 只由 link 盖章，调用方自己的数据不能设置它。一个 hold 可以携带 principal 和 incarnation，但接收方只在父链接上使用它们；在路由链接上，link 的 principal 覆盖消息里的字段（`packages/chord/src/host/ctx.ts:17`，`packages/chord/src/link/message.ts:63`）。这防止一个 tab 冒充 owner，也防止中继篡改身份。对于 remote 对象，principal 进入身份；对于 local 对象，principal 不属于身份，handler 以 host 的身份行动（`packages/chord/src/contracts/contract.ts:22-35`，`packages/chord/src/host/ctx.ts:17`）。

对象生命周期是“每个身份一个对象”，从第一次 `get` 开始激活，到最后一个引用释放（加 linger）或 host 关闭结束。激活是一个 attempt：先运行 admission（如果有），再运行 factory，加载 singleton 文档，发出依赖请求，等待所有依赖 live 且 hydrated，然后才把对象置为 live；失败会按退避重试，`broken` 需要显式 `retry()`（`packages/chord/src/host/attempt.ts:596-603`）。结束不是“立即杀掉”：新调用被拒绝，运行中的调用收到 `released`，handler 在后台以 aborted context 继续到 drain 完成，natives 反序关闭，文档释放，引用最后释放（`packages/chord/src/host/attempt.ts:596-603`）。这套规则让“关对象”不会在任意一行代码中间切断资源清理。

### 版本、fingerprint 与跨版本调用

Chord 的 contract 每次结构变化都升 `version`。`fingerprint` 是正常形式的 64 位哈希：local 覆盖 `params` 和 `members`，remote 覆盖 `params`、`members`、`grantable` 成员和 flag 名字；flag 的展示标签不进入指纹（`packages/chord/src/contracts/fingerprint.ts:20-46`）。指纹不是安全边界，它的作用是让两个 host 在绑定前确认自己说的是同一个形状。

hold 只携带 consumer 的 `version` 和 `fingerprint`，不携带完整 contract 描述。provider 只在两者匹配它当前值，或匹配它在 `accepts` 中声明的旧版本时绑定；否则引用停在 `failed { waiting }`，等待一次发布带来可接受的版本（`packages/chord/src/host/host.ts:1630-1637`，`packages/chord/src/host/host.ts:2040-2053`）。provider 可以通过 `accepts` 声明它仍服务的旧版本，并为每个旧版本提供 state、method 参数和结果的映射；`bindProvider()` 在 load/reload 时检查这些映射，调用时用旧版本映射后的参数执行（`packages/chord/src/contracts/accepts.ts:1-17`，`packages/chord/src/data/args.ts:49`）。这让一次 rollout 期间新旧代码可以并存：旧消费者继续绑定旧 provider，新消费者等新代码发布后再绑定。没有这层版本协商，热重载只能选择“全部停掉再换代码”，而那正是 Chord 要避免的。

### 存储、文档、derive 与 job

Chord 的 store 是每个应用会话一个事务性存储；部署上通常就是每个 host 一个。它把表、文档引擎、ID 分配器、outbox 和提交队列放在一起；`Store` 对应用只暴露 `lastSeq`、`outbox`、`onCommitted`、`export`、`close`（`packages/chord/src/store/store.ts:28-57`）。`openStore()` 打开 schema、读元数据、恢复 outbox 设置（`packages/chord/src/store/store.ts:70`）。真正写入走 `store.commit(writes, fence, context)`：在队列轮到它时，执行 fence 准入检查、按 retire/create/write 顺序应用写、写 outbox、更新 lastSeq 和分配器、COMMIT，然后 adopt；多个排队提交可以组成一个 group，共用一次后端事务，但每个提交仍有自己的 seq（`packages/chord/src/store/store.ts:434-451`）。

文档是对象拥有的命名 JSON 值，用 `defineState()` 定义：schema、version、`initial()`、可选的 `migrate()`、`persist`、`checkpointWhen()`（`packages/chord/src/documents/definition.ts:61`）。写文档只能通过 `self.tx()` 里的 `tx.draft()`：draft 是当前值的 overlay，读就是起草，未变化的 draft 不产生写；事务里只能 `await tx.*`，不能读别的对象、不能发网络请求、不能开第二个事务（`packages/chord/src/documents/transaction.ts:30`，`packages/chord/src/documents/transaction.ts:126-131`）。提交时 prepare 所有 draft，按 `checkpointWhen` 决定 delta 还是 base，一次写入 store；adopt 用指针交换，不复制、不冻结。文档的值是不可变约定：读者共享容器，不能修改。

derive 是从 watchable 计算出来的值，按需拉取，提交把依赖标脏；`mapShared()` 让未变化的元素保持同一对象，降低 diff 成本（`packages/chord/src/state/derive.ts:1-3`）。job 是“调用结束后仍继续的工作”：它有意向、运行、完成三个阶段，可以有每次运行的 state 文档，abort 通过 `run` 的 signal 传播（`packages/chord/src/jobs/job.ts:1-8`）。registry 是扩展点：每个贡献者最多贡献一个值，owner 的 `compose` 决定顺序和冲突；贡献只在贡献者 live 期间存在，reload 会替换整条贡献（`packages/chord/src/registries/registry.ts:83`）。

这些概念和 Durable 的文档/任务有相似之处，但归属不同：Durable 的文档属于会话或任务，写入由 Session 的 line 串行化；Chord 的文档属于对象身份，写入由对象的 line 和 store 的提交队列串行化。两者都使用 Delta 的 draft/adopt，但一个在 Session 内，一个在 store 的提交步骤内。

### 链接、宿主拓扑与 reload

Link 是一个很小的接口：发送 `Uint8Array`、设置唯一的消息监听和关闭监听；适配器只搬字节（`packages/chord/src/link/link.ts:4-9`）。`memoryLinkPair()` 用于同进程测试，消息在一个 microtask 后按序到达（`packages/chord/src/link/link.ts:19`）；`ipcLink()` 用于 Node 子进程（`packages/chord/src/link/ipc.ts:26`）；`webSocketLink()` 用于浏览器/服务端（`packages/chord/src/link/websocket.ts:30`）。真正的协议在 `message.ts`/`binary.ts` 里：消息有类型、origin、hold、call、state、event 等，跨链接的值是 JSON 加 bytes，不依赖传输。

设计文档描述的典型拓扑是一个 server、若干按需启动的 worker、若干不可寻址的 client。client 只服务 local 类型，通过父链接连到 server；worker 由 server 按 host kind 的 address 启动，worker 之间通过 server 中继；server 是唯一可寻址的根（设计文档第 3 节，`packages/chord/src/host/host.ts:316-320`）。hold 到达一个 host 后，host 只按 address 决定去哪里：自己的 local 类型、自己地址的 remote 类型、路由到子 host、或沿父链接向上；它不需要解析 contract 或 params 来决定路由，但 provider 会用 params 再算一次 hostAddress 做一致性检查（`packages/chord/src/host/destination.ts:31-44`，`packages/chord/src/host/destination.ts:56-66`）。这个设计让中继可以只转发字节，不需要理解业务类型。

```text
             client (tab / TUI)                 client
             no address, local types only       no address
                    \                              /
                     \ parent link               / parent link
                      v                          v
                   +---------------- server host ----------------+
                   | address: Server()                          |
                   | objects, registries, routes, store          |
                   +----------------+---------------------------+
                                    | route (host kind, address)
                                    v
                   +---------------- worker host ----------------+
                   | address: Session({ id: "p1" })             |
                   | objects, documents, jobs, store (optional)  |
                   +--------------------------------------------+
```

reload 是 Chord 最复杂的机制，也是它存在的理由。`host.reload(facets, context)` 接收完整的新插件集合：已加载且不在集合里的删除，新的加入，facet 对象不同的视为变更，同一个 facet 对象视为未变（`packages/chord/src/host/host.ts:338-354`）。流程分四步：

```text
新 bundle
   |
   v
staging: 每个新 setup + 受影响对象的新 factory（recording self）
   |  单插件失败 -> 保留旧 facet
   |  closure rule -> 消费者也保留旧代码
   v
commit: 一次 batch 切换 served types / registries / contributions
   |
   v
fates:
   type removed        -> ended
   failed/parked/...   -> retried on new code
   live                -> restarted
                            old attempt 继续服务旧工作
                            successor 的请求先 ready
                            old seal -> natives close(reload)
                            successor factory -> live
```

1. 加载/构建新代码。构建或求值失败时，loader 把旧 facet 传回来，host 通过 `options.failed` 知道哪些插件要保留旧代码（`packages/chord/src/host/host.ts:800-812`）。
2. Staging。每个新 setup 在自己的表里跑，合并到 live 表旁边；对每个受影响的对象，用它的 params 和 principal 跑新 factory，但 `self` 是“记录用”的：记录文档、表、job、贡献和请求，不激活、不绑定、不打开任何东西（`packages/chord/src/host/staging.ts:1-8`）。如果新 setup 或 factory 抛错，这个插件保留旧代码；然后应用“闭包规则”：一个变更插件记录下来的请求如果因为依赖被保留旧代码而无法绑定，它也被保留旧代码（`packages/chord/src/host/host.ts:861-890`）。
3. 提交。一次 batch 切换服务的类型、registry provider 和 facet 贡献；removed 类型从表里移除；新的 publication 唤醒等待这些名字的请求（`packages/chord/src/host/host.ts:853-858`）。
4. Fates。每个受影响对象取一个 fate：类型被移除则 ended；failed/parked/activating 则 retried；live 则 restarted。restart 的对象先让旧 attempt 服务旧工作、新调用在 gate 等待；旧 attempt 的调用 drain 完、且 successor 的 staging 请求 ready 后，旧 attempt 被 seal，natives 以 `reload` 关闭，然后 successor 用新代码跑 factory 并激活（`packages/chord/src/host/object.ts:1345-1390`，`packages/chord/src/host/object.ts:1392-1415`）。

这套流程的代价很高，但它解决了一个没有更简单方案的问题：代码替换时，旧代码可能还在执行、还持有文档句柄、还有未提交的事务。如果直接替换模块，旧 handler 可能在新 schema 上写旧形状；如果先停掉所有对象，正在进行的调用会被硬切断，UI 会掉线，worker 会被重启。staging + commit + fates 把“哪些新代码可用”“哪些旧工作必须完成”“旧对象何时 seal”拆成可判定的阶段，并且允许每个插件独立失败，而不是整台 host 回滚。

`createPlugins().rollout(steps, built, context)` 把这种 reload 按应用定义的顺序推进：每个 step 对一个 host 执行 reload，结果标记为 reloaded/stopped/failed，失败会停止后续 step（`packages/chord/src/node/plugins/plugins.ts:377`）。所以“热重载”不是某一个进程里的魔法，而是一个从 server 到 worker、从构建到 staging 到 fate 的 rollout 协议。

### 与 Durable 的关系

Durable 从 Chord 导入的是 `context`、`json`、`delta`、`watch`、`output`、`sqlite` 和 store 的适配面；它不导入 `host`、`facet`、`reference`、`link`、`plugins`、`jobs`。这不是偶然：两者的所有权单位不同。Durable 的所有权单位是会话和任务，状态是线性日志加状态机；Chord 的所有权单位是对象身份，状态是文档加表，行为由引用驱动。把 Durable 塞进 Chord 的对象模型，会迫使我为每个会话引入跨进程身份、principal、hold 和 reload 语义，而 Durable 需要的是单写入序列和确定性恢复。反过来，把 Chord 的对象图塞进 Durable 的 Session，会让 Chord 的引用计数和多 host 事务失去意义。

可复用的部分恰好是最底层的：Delta 的 draft/adopt 和 JSON 表示、`Context` 的取消与 telemetry、watch 回调形状、SQLite 抽象，以及 store 的事务队列。`StoreStorage` 让 Durable 可以作为一个 owner 住进 Chord 的 store；`registryReader` 让 Durable 的 Harness 读取一个 Chord registry 的 composed value（`packages/durable/src/harness/registry-reader.ts:1-34`）。这是“共享底座、各自上层”的关系，而不是“一个框架包含另一个”。

## 支撑包：env/schema/telemetry/mcp/codemode

| 包 | 角色 | 运行时依赖 | 关键入口 |
| --- | --- | --- | --- |
| `pi-env` | 远程文件/命令执行 | Chord、Durable（类型） | `RemoteExecutionEnv` |
| `pi-schema` | JSON Schema 编译与校验 | 无 | `compile()`、builders |
| `pi-telemetry` | 显式 span/metrics 契约 | 无 | `TelemetryContext` |
| `pi-mcp` | MCP 客户端 | `cross-spawn` | `McpClient`、transports |
| `pi-codemode` | QuickJS 脚本沙箱 | `quickjs-wasi` | `CodemodeSandbox` |

### pi-env：远程执行环境

`pi-env` 把 Durable 的 `ExecutionEnv` 延伸到另一台机器。远程侧是一个 Rust daemon，通过 stdin/stdout 说一个带长度前缀的帧协议（`packages/env/docs/protocol.md:1-15`）；本地的 `Connection` 负责启动、握手、帧解析、取消和 keepalive（`packages/env/src/connection.ts:267`）。`RemoteExecutionEnv implements ExecutionEnv`（`packages/env/src/remote-env.ts:355`），因此 Durable 的 read/write/edit/bash 工具不需要知道文件在本地还是远程；`NodeExecutionEnv` 是同一接口的本地实现（`packages/durable/src/env/node.ts:655`）。daemon 的 `hello` 返回协议版本、OS/arch、home、tmpdir 和 features；`features` 用来判断 `listFiles`、`process` 这类后加操作是否可用（`packages/env/daemon/src/main.rs:38-40`，`packages/env/docs/protocol.md:66-70`）。

安全边界必须说清楚：`pi-env` 不是远程沙箱，而是“以 SSH 登录用户的权限执行命令和读写文件”的传输层。它的保护在连接和部署上：`ssh` 以 `BatchMode` 运行，禁用所有转发、共享连接和本地命令，host key 严格校验在应用自己的 known-hosts 文件上，并使用固定的 `HostKeyAlias`（`packages/env/src/ssh.ts:100-133`）；daemon 二进制按 SHA-256 命名（`packages/env/src/ssh.ts:504-509`），启动前校验哈希，不匹配就把上传文件删掉（`packages/env/src/ssh.ts:540-548`）；daemon 在 stdin 结束或 30 秒无输入时杀掉自己启动的进程组（`packages/env/docs/protocol.md:1-15`）。这些措施防的是错误的 host、被替换的二进制和悬挂的远程进程，不防“登录用户本来就能做的事”。要限制模型能碰什么，必须在 SSH 账户、文件权限或更外层的沙箱上做。

与 Durable 的关系是接口级的：Durable 的工具只依赖 `ExecutionEnv`，所以可以用 `NodeExecutionEnv` 本地跑，也可以用 `RemoteExecutionEnv` 远程跑；Durable 的存储、模型凭据和调度仍然在本地进程。`pi-env` 反过来依赖 Durable 的 `@earendil-works/pi-durable/env` 类型，但不依赖 Harness。这就是一个可替换能力接口应有的耦合方向。

### pi-schema：无 eval 的 JSON Schema 编译器

`pi-schema` 把 JSON Schema 编译成一组普通闭包，而不是生成 `Function`/`eval` 代码。编译一次，之后 `check(value)` 是布尔快路径，`errors(value)` 在第一次失败时才构建解释器（`packages/schema/src/compiler.ts:1-3`，`packages/schema/src/validator.ts:21-60`）。它支持 2020-12 和 draft 7，builders 返回普通 JSON Schema 并用 `Static` 推导 TypeScript 类型；错误用 JSON Pointer 路径，对象默认关闭（`additionalProperties: false`），`opt()` 才允许缺失（`packages/schema/README.md:3-30`）。

为什么工具参数和 contract 都用它？因为这两处都是信任边界：模型生成的工具参数、跨进程传来的方法参数、插件声明的 params，都不能用 TypeScript 类型来保证。Chord 的 contract 参数检查用编译后的 closed-object 检查，失败抛 `invalid/params`；方法参数在 provider 侧验证，未知字段被拒绝（`packages/chord/src/contracts/schema.ts:153`，`packages/chord/src/data/validator.ts:37-44`，`packages/chord/src/data/args.ts:134`）。Durable 的工具参数同样在 `ToolTask` 里用编译后的 schema 校验（`packages/durable/src/harness/tool.ts:178-204`）。不用 `eval` 还有部署上的原因：Cloudflare Workers 和严格 CSP 环境不允许动态代码生成，而 Chord 的目标包含 Workers。编译成闭包避免了运行时 `eval`，也避免了 codegen 带来的启动抖动。

`compile` 的缓存策略也值得注意：Chord 用 `WeakMap` 按 schema owner 缓存 validator，第一次使用时编译并计一次 `chord.data.compilations`（`packages/chord/src/data/validator.ts:11-19`）。这避免了在每个请求上重复编译，也避免了模块级强缓存持有插件对象的生命周期。对 Durable 来说，信号、工具参数、结构化输出都用同一套 schema，因此工具作者不需要学两套校验语义。

### pi-telemetry：显式 context/span 契约

`pi-telemetry` 的核心是一个回调式接口：`TelemetryContext.startSpan(options, callback)` 创建子 span，回调收到 `TelemetrySpan`；span 没有公开的 `end()`，`startSpan` 在回调返回或 promise settle 时结算（`packages/telemetry/src/index.ts:102-113`）。`TelemetrySpan` 继承 `TelemetryContext`，还提供 `addLink`、`addEvent`、`setAttributes`、`setStatus`。适配器可选实现 `metrics` 和 `propagation`；没有适配器时使用共享的 `NOOP_TELEMETRY_CONTEXT`（`packages/telemetry/src/noop.ts:37`）。

这个包不提供任何运行时特有的“当前 span”全局状态；父级只能通过显式传入的 `TelemetryContext` 决定（`packages/telemetry/src/index.ts:102-113`，`packages/telemetry/README.md:519`）。原因是 pi 的调用会跨 await、跨任务、跨 host：一个全局 current span 在并发交错时会指向错误的父级，在跨进程时也无法传递。显式 context 让每个调用点自己决定父级：Chord 的 `Context` 同时携带 `abortSignal` 和 `telemetry`（`packages/chord/src/context/index.ts:11-13`）；Durable 的每个任务记录可以存一个可选的 propagation carrier，phase span 从任务的 carrier 提取父级（`packages/durable/src/types.ts:740-743`）。代价是每个 API 都要多一个 `context` 参数，但这是唯一能在多进程、多并发下保持父级正确的办法。

Durable 的 telemetry schema 是“content-free”的：entry/submission/phase/report 的 span 只记录 ID、类型、状态、原因和任务 ID，不记录消息、参数或结果（`packages/durable/src/harness/telemetry.ts:49`）。失败 phase 的 error 只记录固定的分类和截断后的诊断消息；报告事件只记录 `type`、`reason`、`extension`、`task.id`。这不是为了省字节，而是因为 transcript 里可能有用户内容，把内容复制进 telemetry 会制造第二个难以删除的副本。需要细节时，用 ID 回查 transcript。

### pi-mcp：独立 MCP 客户端

`pi-mcp` 是一个不依赖官方 MCP SDK 的客户端。它只有 `cross-spawn` 一个运行时依赖（`packages/mcp/package.json:58-61`），把协议分成两层：transport 负责帧和 I/O，client 负责 JSON-RPC 关联、初始化、超时、取消、服务端请求和协议 helper（`packages/mcp/README.md:1-8`，`packages/mcp/src/transports/transport.ts:13-37`）。transport 有 stdio、Streamable HTTP、pipe（接一个由别处启动的程序）和内存测试实现；client 不关心字节从哪里来。

这层的价值是把“MCP 协议”与“Pi 如何使用 MCP 工具”分开。coding-agent 的 MCP 扩展负责配置、命名（`mcp__<server>__<tool>`）、OAuth 登录、把结果转成模型内容、输出截断和工具注册（`packages/coding-agent/src/extensions/mcp/tools.ts:93`，`packages/coding-agent/src/core/mcp-servers.ts:167`）；`pi-mcp` 只提供 `listTools`、`callTool`、`toLlmContent`、`normalizeMcpInputSchema` 这些协议/适配原语。Durable 如果要接 MCP，可以把 `pi-mcp` 的 client 包成一个工具或 code mode 的注入工具，而不需要把 coding-agent 的扩展一起搬过来。

OAuth 子路径也是独立的：它提供 MCP 授权所需的 PKCE、动态客户端注册、Client ID Metadata Document、回调服务器和 token store 接口，但不打开浏览器、不决定凭据存储位置（`packages/mcp/README.md:1-8`）。这让宿主可以自己控制登录流程和凭据生命周期。

### pi-codemode：QuickJS 沙箱

`pi-codemode` 在 QuickJS（编译为 WebAssembly）里运行模型写的 JavaScript，脚本唯一的外部能力是调用注入的工具。嵌套工具调用不会进入 LLM 上下文，只有脚本的 `output` 和返回值会（`packages/codemode/README.md:1-5`）。它有三种沙箱：Node/Bun 的 `CodemodeSandbox` 每次执行起一个 worker thread（`packages/codemode/src/runtime/host.ts:84`）；`RemoteCodemodeSandbox` 把 VM 放到另一个 isolate，工具仍在调用方（`packages/codemode/src/runtime/remote.ts:273`）；`InlineCodemodeSandbox` 在调用线程上跑，用中断预算代替无法触发的定时器（`packages/codemode/src/runtime/inline.ts:122`）。三者共享同一套 host 侧执行逻辑、协议和结果格式（`packages/codemode/src/runtime/execution.ts:1-25`）。

沙箱的设计取舍很明确：QuickJS 是同步的，一个死循环会阻塞宿主线程，所以 Node 上用独立 worker 并 `terminate()`；Cloudflare 上不能在线程里跑，就把 VM 放到独立 Worker 的 Durable Object 里，避免 CPU 密集脚本拖住会话对象（`packages/codemode/src/runtime/remote.ts:1-35`）。脚本没有 timers、fetch、process、require、WebAssembly；`eval`/`Function` 可以存在，但只能生成同一个 VM 里的代码。输出有字符数和条目数上限（`packages/codemode/src/runtime/prelude-source.ts:37-41`）；`max_output_tokens` 只是脚本第一行的宿主提示，沙箱不执行它（`packages/codemode/src/source.ts:34`）。store 还有单值和总量上限。

coding-agent 和 Durable 对它的用法不同。coding-agent 的 `codemode` 是一个工具扩展：模型写脚本，脚本可以批量调用其他工具，结果以文本/图片返回，执行是进程内的（`packages/coding-agent/src/extensions/codemode/execute.ts:617`）。Durable 的 code mode 是建立在 `ToolTask` 之上的持久工具：脚本的起点、每次投递的结果和最终 outcome 都写入 `pi.codemode.run`/`pi.codemode.journal`，嵌套调用以 `c<VM call id>` 为 key 挂到已有的工具任务上；重启后按 journal 顺序重放，遇到分歧或版本变化就拒绝重放（`packages/durable/src/codemode/codemode.ts:1-35`）。前者优化的是单次交互的延迟，后者优化的是“脚本跑到一半进程死了还能不能继续”。两者共享 `pi-codemode` 的沙箱和声明格式，但持久化责任在 Durable 这一层。

## 复杂度与适用场景

把这两套运行时放在一起看，会发现它们各自用复杂度换取了不同的东西。

| 维度 | Durable | Chord |
| --- | --- | --- |
| 核心单位 | 会话、提交、任务 | 对象身份、引用、host |
| 状态真相 | 提交日志加表记录 | store 中的文档和表 |
| 并发 | 单 mutation line，任务调度器 | 每对象 line，store 提交队列 |
| 失败恢复 | 检查点重放，重试/重启上限 | 对象重试，引用保留最后值 |
| 代码替换 | 注册表变更，任务按版本迁移 | staging + commit + fates，旧工作 drain |
| 外部副作用 | `replay` 声明，at-least-once | 方法调用，失败按断开处理 |
| 主要成本 | 写放大、提交往返、API 面积 | 协议/身份/生命周期/重载的复杂度 |

### Durable 的 API 代价

Durable 的接入面比“调用一个 agent”宽得多。`HarnessOptions` 至少要提供 `models` 和 `registry`，通常还要提供 `settings`、`env`、`telemetry`、`identity`、`setTimer`、`now`、`onReport`、`onWake`、`conversationCreated` 和 `readOnly`；其中 `models`、`settings`、`env` 都可以是函数，在每次使用时重新解析，以便宿主换配置而不用重开 Harness（`packages/durable/src/harness/types.ts:805-869`）。自定义存储则要实现 `Storage` 的提交、ID 分配、conversation/entry/task/submission 扫描、文档定位与物化、关闭等一整套方法（`packages/durable/src/types.ts:1379-1495`）。官方五个后端覆盖了常见部署，但一个“特殊环境”的适配仍然需要理解 batch、seq、拒绝和失败语义。

语义上的学习成本更高。事务回调只能通过 `tx` 读，文档只能在事务里 draft，延迟提交只能用于特定文档，任务必须在每个 phase 提交状态，工具必须选择 `replay` 策略，扩展必须理解 `hooks` 和 `wraps` 的组合顺序。这些不是可选的风格问题：写错一个就可能得到“任务永远 pending”“工具重复执行”或“崩溃后输入丢失”。`index.ts` 导出了约 250 行类型和值，`types.ts` 本身约 1,492 行；这是运行时能力的真实面积，不是文档没写好。

运维旋钮也不少：`retry.maxRetries`、`restartLimit`、`compaction` 阈值、`documentRetentionMs`、`progress.persistWithinMs`、`afterFailedRun` 都会改变故障时的行为。默认值适合开发，但生产环境需要按 provider 的限流、任务的副作用特性和宿主的驱逐频率重新评估。尤其是 `restartLimit`：调得太高会让确定性崩溃持续消耗资源，调得太低会让合法的长任务在几次平台重启后被误杀。

### Chord 的运维代价

Chord 的复杂度主要不在代码量，而在“必须同时维护的契约”。每个 contract 的结构变化都要升 `version`；provider 要维护 `accepts` 映射；对象要处理 staging、seal、readiness 和 reload drain；store 要做 schema/table 迁移；引用要在失败和重启之间保留最后值。任何一处不遵守约定，症状都不是一个本地异常，而是跨进程的 `contract_mismatch`、`failed { waiting }`、`released` 或一个永远不结束的 drain。

调试也是分布式的。一个调用可能经过 client、server、worker 和 store；一个失败可能是对象激活失败、依赖未绑定、路由拒绝、链接断开或 store 提交失败。Chord 提供了 telemetry、presence、activity、引用状态和 `onError` 报告来定位，但这些信息需要宿主自己采集和关联。热重载还引入了一个普通应用没有的状态：旧 attempt 在 drain、新 attempt 在 readiness、旧贡献还在表里、引用还在显示最后值。`reloadDrainTimeout` 和 `closeTimeout` 必须按业务的最长合法调用设置，否则会把正常的长任务误判为 drain 超时。

这些代价换来的能力也很明确：不停机替换插件、跨进程对象引用、按 principal 隔离、watch/derive 驱动的 UI，以及“旧工作在新代码接管前完成”的收尾语义。如果应用不需要这些，直接用普通 RPC 或进程内模块会更简单。

### 支撑包如何组合

这五个支撑包不是一套必须整体采用的框架，它们的依赖方向很克制。`pi-schema` 和 `pi-telemetry` 没有 pi 内部依赖；`pi-mcp` 只依赖 `cross-spawn`；`pi-codemode` 没有 pi 依赖；`pi-env` 只依赖 Durable 的 `env` 类型和 Chord 的 `Context`（`packages/env/package.json:47-50` 的 dependencies 只有 chord 和 durable）。因此可以只用 schema 做参数校验，只用 telemetry 做 span，或只用 codemode 跑脚本，而不引入 Durable 或 Chord。

组合时的接缝是类型和 `Context`：Durable 的工具参数用 schema，工具执行用 `ExecutionEnv`，任务传播用 telemetry carrier；Chord 的 contract 参数用 schema，方法调用带 `Context`，sandbox 工具可以被包成 code mode 的注入工具或 Durable 的 `ToolTask`。这也解释了为什么这些包要独立版本化：它们的变更节奏和宿主运行时不同，独立发布比捆在一个大包里更容易控制兼容性。

### 适用场景

Durable 适合这些场景：一次任务可能运行几分钟到几小时，进程可能被重启或驱逐；需要 human-in-the-loop 的 sleeping/signal；需要多个子 agent 或工具任务并行并由父任务汇合；需要多租户会话和审计；需要把模型请求、工具调用和自定义状态放在同一条恢复语义下。它不适合：一次性脚本、纯本地 CLI 聊天、对每次交互延迟极度敏感且不能接受一次存储往返的 UI。Durable 的 README 明确标注实验性（`packages/durable/README.md:3`），公共 API 会变；生产使用要锁定版本并为存储迁移、重试策略和重启上限写测试。

Chord 适合这些场景：应用由多个进程组成（server、worker、浏览器 tab、TUI）；对象需要跨进程被引用、订阅和调用；插件需要在不停机的情况下替换，并且旧工作必须在新代码上安全收尾；需要按 principal 隔离对象和撤销授权。它不适合：单进程小工具、只需要 request/response 的服务、不能接受对象生命周期和版本协商成本的应用。Chord 的根入口也把自己标为 v2 experimental（`packages/chord/src/index.ts:1-2`），API 同样不是稳定承诺。

两者一起用时，合理的分层是：Durable 负责“一个 agent 会话如何持久推进”，Chord 负责“这个会话所在的应用如何跨进程组织对象和插件”。`StoreStorage` 和 `registryReader` 是这两层之间已经存在的接缝；不需要让 Durable 的每个任务都变成一个 Chord 对象，也不需要让 Chord 的每个对象都进入 Durable 的提交日志。

最小采用的顺序通常是：先用 `pi-agent-core` 把 agent loop 跑通；需要 CLI 形态的会话、工具、扩展和 MCP 时，用 `pi-coding-agent`；只有当“进程死了以后工作要接着跑”“输入要排队/审批/等待信号”“多个子任务要汇合”成为产品需求时，才引入 Durable；只有当“对象要跨进程被引用”“插件要不停机替换”成为产品需求时，才引入 Chord。反过来，先引入最重的运行时，再试图用配置关掉它的语义，通常会得到一套既复杂又不确定的系统。

可以用三个问题做快速判断：

- 崩溃后必须自动继续的是一次“对话的展示”，还是一段“有副作用的执行”？前者只需要持久化 transcript，后者才需要 Durable 的任务和提交语义。
- 需要跨进程共享的是“数据”还是“活对象”？共享数据用普通 API 加数据库即可；需要方法、watch、生命周期和授权隔离时，才需要 Chord 的 contract/reference。
- 代码替换时能否接受停机和重启？能接受就不需要 Chord 的 staging/seal/fates；不能接受才需要为每个插件维护版本、映射和 drain 边界。

这三个问题没有标准答案，但它们能把“平台化”从流行词还原成具体的成本和能力。

## 代码地图

| 路径 | 作用 |
| --- | --- |
| `packages/durable/src/types.ts` | 记录、任务状态、提交/存储/文档接口的完整定义（约 1,492 行） |
| `packages/durable/src/entries.ts` | 内建 entry 种类与类型守卫 |
| `packages/durable/src/documents.ts` | 文档定义、地址解析、版本/scope 校验 |
| `packages/durable/src/session/session.ts` | mutation line、发布、watch/observe、关闭（约 2,105 行） |
| `packages/durable/src/session/writer.ts` | 组提交、行序发布、key gate、失败传播 |
| `packages/durable/src/session/transaction.ts` | 事务、文档 draft、settle/adopt |
| `packages/durable/src/harness/submissions.ts` | 准入、排队、等待、requestId 去重 |
| `packages/durable/src/harness/scheduler.ts` | 恢复、保留、cutoff、所有权与取消（约 3,401 行） |
| `packages/durable/src/harness/generation.ts` | `pi.generation` 的 prepare/request/retry/poll/tools/finish |
| `packages/durable/src/harness/tool.ts` | `pi.tool`、嵌套调用、park、replay |
| `packages/durable/src/harness/compaction.ts` | `pi.compaction` 的范围选择、摘要、重试 |
| `packages/durable/src/harness/task-graph.ts` | live 任务图投影与观察 |
| `packages/durable/src/storage/` | Memory/SQLite/JSONL/IndexedDB/Store 后端 |
| `packages/durable/src/codemode/` | 可持久重放的 code mode 工具 |
| `packages/chord/src/contracts/` | contract 声明、params、fingerprint、版本演进 |
| `packages/chord/src/host/` | host、facet、对象、引用、staging、reload |
| `packages/chord/src/store/` | SQLite store、提交队列、表、文档引擎、查询 |
| `packages/chord/src/link/` | memory/IPC/WebSocket 链接与线协议 |
| `packages/chord/src/state/` | watchable、derive、batch |
| `packages/chord/src/jobs/` | 对象拥有的后台工作与运行记录 |
| `packages/env/` | Rust daemon、SSH 连接、`RemoteExecutionEnv` |
| `packages/schema/` | 无 eval 的 JSON Schema 编译器与 builders |
| `packages/telemetry/` | 显式 telemetry context/span、传播、metrics |
| `packages/mcp/` | 独立 MCP 客户端、transports、OAuth 子集 |
| `packages/codemode/` | QuickJS 沙箱、执行协议、输出/声明 |

按规模看，Durable 约 3.6 万行、103 个 TS 文件；Chord 约 7.0 万行、323 个 TS 文件；支撑包从 1.6k（telemetry）到 8.3k（env daemon 加客户端）不等。读 Durable 建议从 `types.ts` 的五个记录开始，再看 `session.ts` 的提交/发布顺序，最后看 `scheduler.ts` 的恢复；读 Chord 建议先看 `host/facet.ts` 和 `host/reference.ts`，再看 `host/object.ts` 的 reload 路径，最后看 `store/store.ts` 的提交队列。

## 继续阅读

- [p4 产品层与桌面外壳](./p4-app.md)：Durable 与 Chord 在 `apps/p4`、`p4-mac`、`p4-windows` 中的完整产品落地（1.9.1 基线）。
- [Chord 底层引擎深挖](./chord-internals.md)：二进制线协议、Proxy/Piece Tree Delta 引擎、Store 组提交与 Outbox/Sync、Node HTTP/Workers 与多端接入层。
- [MCP、Codemode 与远程执行](./mcp-codemode.md)：`pi-env` 的 SSH 二进制帧与流水线 I/O、`pi-codemode` 确定性沙箱、`pi-mcp` 客户端实现。
- [架构总览](./architecture.md)：包与层的整体关系。
- [agent-core](./agent-core.md)：进程内 agent loop、事件流和工具执行。
- [coding-agent](./coding-agent.md)：CLI、会话树、扩展与 MCP 集成。
- [扩展模型](./extensions.md)：coding-agent 的扩展 API 与事件。
- [pi-ai](./pi-ai.md)：模型抽象、provider、流式响应和工具调用协议。
