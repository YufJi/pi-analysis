# pi-ai：统一模型访问层

> 分析基线：pi 1.9.1 · commit 7cf495dd7。本文的结论来自阅读 `packages/ai/src` 与 `packages/ai/catalog` 下的源码；README 只用作查找入口的线索，不作为结论依据。

pi-ai 是 pi 的模型访问层。它把不同厂商的 HTTP、SSE、WebSocket 协议收敛成同一种消息结构、同一种事件流和同一套工具调用表示，同时负责模型目录、凭据解析、请求头注入、用量与成本计算。它不运行 agent，也不执行工具；它只把“一次模型请求”做好，并把失败编码进统一的返回结构。

读这个包时容易产生两个误解。第一，`Models`、`Provider`、`Api` 不是三层继承体系，而是“集合、运行时单元、协议实现”的组合关系。第二，所谓统一并不是抹平厂商差异：差异被收进 `model.api`、`model.compat` 和适配器内部，调用方看到的是稳定的 `AssistantMessageEventStream`。

核心结论：

- **一次请求的控制面在 `Models`，数据面在 `Api` 模块。** `Models.applyAuth()` 解析凭据、组装请求头和 `baseUrl`，然后把纯数据的 `Model` 与 `TranscriptContext` 交给 provider；provider 再按 `model.api` 分派到具体协议实现（`packages/ai/src/models.ts:884`、`packages/ai/src/models.ts:1151`）。
- **流是唯一的响应出口。** 所有适配器都返回 `AssistantMessageEventStream`，正常结束发 `done`，失败发 `error`；`Models` 把异步的鉴权与模块加载放在流后面，因此未知 provider、缺少凭据这类错误对 `Models` 调用方表现为错误事件，而不是同步异常（`packages/ai/src/api/lazy.ts:65`）。
- **模型目录是“生成出来的类型化门面 + 运行时覆盖层”。** 生成器把上游数据写成按 API 分组的 JSON，再生成按 provider 拆分的 `.models.ts` 和聚合的 `models.generated.ts`；运行时动态目录通过 `provider.refreshModels()` 与 `ModelsStore` 覆盖静态基线，而不是修改生成文件（`packages/ai/catalog/generate.ts:98`、`packages/ai/src/models.ts:1108`）。
- **鉴权在 `Models` 层完成，适配器只看到 `apiKey`、`headers`、`baseUrl`、`env`。** OAuth 刷新在 credential store 的 `modify()` 锁内执行，避免并发刷新同一个 refresh token；适配器不需要理解凭据存储，只需要构造 SDK 客户端（`packages/ai/src/auth/resolve.ts:119`、`packages/ai/src/models.ts:905`）。
- **工具参数解析、校验、执行是三件不同的事。** 适配器负责把增量 JSON 聚合成 `ToolCall`，`validateToolArguments()` 负责按 JSON Schema 校验，真正的工具执行在 pi-agent-core；`strict` 是提供商侧的约束采样，不是运行时校验（`packages/ai/src/utils/streaming-json.ts:452`、`packages/ai/src/utils/validation.ts:54`、`packages/agent/src/agent-loop.ts:736`）。

## 定位与边界

pi-ai 的导出面刻意保持“核心无副作用”。根入口只导出类型、`Models` 运行时、鉴权接口、事件流、工具函数和 faux provider，不导入内置模型目录、provider 工厂、API 注册表或 OAuth 实现（`packages/ai/src/index.ts:1`）。内置目录和具体厂商实现分别放在 `providers/*`、`providers/all` 和 `api/*` 子路径下。

它负责的事情可以归为六类：

1. **模型目录与能力元数据**：静态目录、动态刷新协议、模型类型（chat/image/classifier）、上下文窗口、最大输出、价格、输入模态、推理等级映射。
2. **鉴权解析**：API key、环境变量、OAuth 登录与刷新、按请求覆盖、凭据存储接口。
3. **请求归一化**：把调用方的 `Context` 折叠成 `TranscriptContext`，重放 system message，处理工具声明的增删，转换跨提供商的 assistant 内容。
4. **协议适配**：OpenAI Completions/Responses、Anthropic Messages、Google Generative AI、Bedrock、Mistral 等 API 模块，负责构造参数、发请求、解析流、映射 stop reason 和 usage。
5. **统一流协议**：`AssistantMessageEvent`、`AssistantMessageEventStream`、增量文本/思考/工具调用、中止与错误。
6. **可复用的判定工具**：重试分类、上下文溢出检测、工具参数校验、token 估算、telemetry、session 资源清理钩子。

它不负责的事情同样明确：

- **不运行 agent 循环，不执行工具。** 工具调用只是 assistant 消息里的 `toolCall` 内容块；执行、结果消息、并发/顺序策略都在 pi-agent-core（`packages/agent/src/agent-loop.ts:518`）。
- **不持久化会话，不做压缩。** pi-ai 只定义 `CredentialStore`、`ModelsStore` 接口和 `TranscriptContext` 数据结构；会话文件、压缩摘要、恢复策略由 coding-agent 决定。
- **不选择默认模型，不读用户设置。** `createModels()` 不会自动注册任何 provider；`builtinModels()` 是显式的便利函数（`packages/ai/src/providers/all.ts:190`）。
- **不负责计费。** `Usage.cost` 是按目录价格计算的估算值；只有提供商明确返回账单金额时才标记 `totalFromProvider`（`packages/ai/src/types.ts:485`、`packages/ai/src/models.ts:1289`）。
- **不负责远程目录的 HTTP 抓取。** pi-ai 定义 `refreshModels()` 协议和 `ModelsStore` 持久化接口；具体从哪个 URL 拉取、何时刷新，由 provider 或宿主决定（`packages/ai/src/models.ts:196`、`packages/ai/src/models-store.ts:21`）。
- **不在 provider 层做工具参数校验。** 适配器只保证 `ToolCall.arguments` 是解析后的对象（或带 `argumentsError`），校验由工具执行层调用 `validateToolArguments()` 完成。

与兄弟包的分工可以概括为：

| 层 | 关心的问题 | 与 pi-ai 的接口 |
| --- | --- | --- |
| `pi-ai` | 一次模型请求怎么发、怎么流、怎么鉴权、怎么计费 | `Models.streamSimple()`、`AssistantMessageEventStream`、`Model`、`Message` |
| `pi-agent-core` | 多轮循环、工具执行、turn 结束、上下文转换 | 消费事件流；调用 `validateToolArguments()`；把工具结果写回 `ToolResultMessage` |
| `coding-agent` | CLI、会话、设置、模型选择、压缩、TUI | 构造 `Models`；注入 `CredentialStore`/`ModelsStore`；实现远程目录和交互式登录 |

pi-agent-core 的 `StreamFn` 契约直接复用 pi-ai 的约定：接收已经归一化的 `TranscriptContext`，返回 `AssistantMessageEventStream`，失败必须编码成 `stopReason: "error"` 或 `"aborted"` 的最终消息（`packages/agent/src/types.ts:19`）。它不依赖任何内置目录，默认 stream 函数由宿主通过 `setDefaultStreamFn()` 注入（`packages/agent/src/stream-fn.ts:9`）。

## 三层抽象与一次请求的调用链

### `Models`：provider 集合与请求控制面

`Models` 是一个可以创建多个实例的运行时集合，不是全局单例。`createModels()` 接受四个可选依赖：凭据存储、模型目录存储、鉴权上下文和默认 client identity；不传时使用内存实现（`packages/ai/src/models.ts:384`、`packages/ai/src/models.ts:418`）。

它的读接口是同步的：

- `getProviders()`、`getProvider(id)` 读取注册表。
- `getModels(provider?)`、`getModel(provider, id)` 读取最后一次已知的 chat 模型列表。
- `getAllModels()`、`getModelsOfType()`、`getModelOfType()` 覆盖 chat/image/classifier 三种类型。

同步读取的契约是“best effort”：provider 的 `getModels()` 抛出异常时，`Models` 把它当作没有模型，而不是让读取失败（`packages/ai/src/models.ts:450`）。动态 provider 在第一次刷新前列表为空；`getModel()` 返回 `Model<Api>`，调用方用 `hasApi()` 收窄到具体协议类型（`packages/ai/src/models.ts:1285`）。

写接口只有三个：`setProvider()` 按 `provider.id` 覆盖、`deleteProvider()` 删除、`clearProviders()` 清空（`packages/ai/src/models.ts:377`）。`setProvider()` 会先让该 provider 正在进行的刷新失效并中止它，避免旧请求把过期目录写回来（`packages/ai/src/models.ts:425`、`packages/ai/src/models.ts:506`）。

请求接口包括 `stream()`、`complete()`、`streamSimple()`、`completeSimple()`、deferred 响应的 fetch/cancel，以及 `generateImages()` 和 `classify()`。后两者被设计为“永不 reject”：未知 provider、未配置鉴权、缺少实现都返回错误结果对象（`packages/ai/src/models.ts:1021`、`packages/ai/src/models.ts:1039`）。

**模型身份**由 `provider + id` 构成，`type` 决定它能用于哪类操作，`api` 决定由哪个协议实现处理。运行时查找使用 `getModel(provider, id)`；相等性判断使用 `modelsAreEqual()`，比较的是 `type`、`id`、`provider` 三个字段，不比较 `api`（`packages/ai/src/models.ts:1354`）。目录中同一 provider 的同一类型内 id 唯一；同一个上游模型可以同时有 chat 和 image/classifier 条目（`packages/ai/src/models.ts:182`）。因此“切换模型”至少有三个维度：换 provider、换 id、换 api；只比较 id 是不安全的。

### `Provider`：运行时单元

`Provider` 是“一个厂商或一个自定义端点”的具体运行时对象。它拥有：

- `id`、`name`、`baseUrl`、`headers`；
- `auth`：至少包含 `apiKey` 或 `oauth`，即使 provider 只使用环境变量或本地无鉴权服务，也要提供 `apiKey` 语义；
- `getModels()` / `getAllModels()`：同步返回最后一次已知的目录；
- `refreshModels()`：动态 provider 的刷新钩子；
- `stream()` / `streamSimple()`：请求入口；
- 可选的 `fetchDeferred()` / `cancelDeferred()`、`generateImages()`、`classify()`；
- 可选的 `filterModels()` / `filterAllModels()`：按凭据过滤可用模型。

接口定义见 `packages/ai/src/models.ts:158`。内置工厂和自定义 `models.json` provider 都走 `createProvider()`：它接受一份静态 `models` 基线，可选的 `fetchModels()`，以及一个 `api` 实现或“按 `model.api` 索引的实现表”（`packages/ai/src/models.ts:1108`）。

单个实现和按 API 分派的区别很重要：

- 传 `api: ProviderStreams` 时，所有 chat 模型都用同一个实现。
- 传 `api: { "api-a": implA, "api-b": implB }` 时，`apiFor(model)` 按 `model.api` 查找；找不到就返回一个错误流，而不是抛异常（`packages/ai/src/models.ts:1151`、`packages/ai/src/models.ts:1158`）。
- `images`、`classifiers` 也按 `model.api` 索引；至少要有一种实现，否则 `createProvider()` 直接拒绝构造（`packages/ai/src/models.ts:1119`）。

`createProvider()` 还会把动态目录合并进静态基线：按 `${type}\0${id}` 建索引，动态条目覆盖同键基线，其余基线保留；合并只在发布时做一次，避免每次 `getModels()` 都重新计算（`packages/ai/src/models.ts:1130`）。Radius 是一个例外：它把网关返回的目录视为完整替换，而不是覆盖基线（`packages/ai/src/providers/radius.ts:40`）。

### `Api`：协议实现

`Api` 是一个字符串标识，不是类。每个 `src/api/*.ts` 模块导出 `stream()` 与 `streamSimple()`，满足 `ProviderStreams` 形状；部分模块还导出 deferred 方法（`packages/ai/src/types.ts:337`）。`ApiOptionsMap` 把已知 API 映射到各自的完整选项类型，`ApiStreamOptions<TApi>` 因此能在 `Models.stream()` 上保留 provider 特有的参数（`packages/ai/src/types.ts:307`）。

以 Anthropic 为例：`anthropicProvider()` 只导入模型目录和 lazy API 包装器；真正的 `@anthropic-ai/sdk` 在 `anthropic-messages.ts` 里，只有第一次请求时才加载（`packages/ai/src/providers/anthropic.ts:1`、`packages/ai/src/api/anthropic-messages.lazy.ts:4`）。

适配器的职责可以拆成五步：

1. 用 `resolveTranscript()` 处理是否支持会话中途的 system message；
2. 用 `transformMessages()` 做跨提供商内容转换和 tool call id 归一化；
3. 构造请求参数（system、tools、messages、thinking、cache control 等）；
4. 创建 SDK client，注入 `apiKey`、`baseUrl`、默认 headers、`fetch`、`signal`；
5. 把厂商事件翻译成 `AssistantMessageEvent`，并维护 `AssistantMessage` 的 content、usage、stopReason。

`streamSimple()` 是“统一选项”入口：各适配器先调用 `buildBaseOptions()` 把 `reasoning` 夹到模型支持的范围，把 `maxTokens` 夹到上下文窗口内，再调用自己的 `stream()`（`packages/ai/src/api/simple-options.ts:49`、`packages/ai/src/api/openai-completions.ts:652`）。`stream()` 是“协议选项”入口，允许传 provider 特有的字段。

### 能力元数据

`Model` 是纯数据，但它携带的字段会被不同层读取：

| 字段 | 作用 | 使用点 |
| --- | --- | --- |
| `id`、`provider`、`api` | 身份与协议选择 | `getModel()`、`apiFor()` |
| `input: ("text" \| "image")[]` | 是否支持图片输入 | `transformMessages()` 会把图片降级为占位文本 |
| `reasoning`、`thinkingLevelMap` | 推理能力与档位映射 | `getSupportedThinkingLevels()`、`clampThinkingLevel()` |
| `contextWindow`、`maxTokens` | 上下文与输出上限 | `clampMaxTokensToContext()`、溢出检测 |
| `cost` | 每百万 token 价格与阶梯价 | `calculateCost()` |
| `compat` | 协议兼容开关 | 各适配器的 `getCompat()` / `detectCompat()` |
| `headers` | 模型级静态请求头 | `getAuth(model)`、`applyAuth()` |
| `samplingParams`、`samplingParamsByThinkingLevel` | 默认采样参数 | `resolveSamplingParams()` |

定义见 `packages/ai/src/types.ts:901`。这些字段不是装饰：它们直接决定请求参数、图片处理、价格和可用推理档位。`clampThinkingLevel()` 的规则是“优先向更高档位找，找不到再向更低档位找”，缺失的档位由 `thinkingLevelMap` 或 provider 默认值补齐（`packages/ai/src/models.ts:1329`）。

### 一次 `streamSimple` 的完整调用链

先看分层：

```text
调用方
  │  models.streamSimple(model, context, options)
  ▼
Models
  │  1. normalizeContext(context) -> TranscriptContext
  │  2. lazyStream(setup, telemetryObserver, signal)
  │  3. setup 内部：
  │       requireChatProvider(model.provider)
  │       applyAuth(model, options) -> { requestModel, requestOptions }
  │       provider.streamSimple(requestModel, transcript, requestOptions)
  ▼
Provider
  │  apiFor(model)：
  │    单实现 -> 直接使用
  │    api map -> byApi[model.api]
  ▼
Api 模块（首次调用时 dynamic import）
  │  streamSimple() -> buildBaseOptions() -> stream()
  │  stream() 构造 SDK 客户端、请求、解析厂商流
  ▼
AssistantMessageEventStream
  │  start -> text/thinking/toolcall 事件 -> done | error
  ▼
调用方 for await + result()
```

逐步对应源码：

1. `ModelsImpl.streamSimple()` 先调用 `normalizeContext()`，把 `systemPrompt` 和 `tools` 折叠进首个 system message，得到 `TranscriptContext`（`packages/ai/src/models.ts:958`、`packages/ai/src/utils/transcript.ts:30`）。
2. 它立即返回一个 `lazyStream()` 创建的外层流；真正的异步 setup 在后台执行，因此调用方拿到流不需要等待鉴权或模块加载（`packages/ai/src/api/lazy.ts:65`）。
3. setup 调用 `requireChatProvider()`，确认 model 的类型是 chat、provider 已注册；未知 provider 会抛出 `ModelsError("provider", ...)`，被 `lazyStream` 捕获并转成 `error` 事件（`packages/ai/src/models.ts:879`、`packages/ai/src/api/lazy.ts:80`）。
4. `applyAuth()` 调用 `getAuth(model)`，解析 api key/OAuth，合并 model 级 headers，返回新的 `requestModel`（可能带 auth 提供的 `baseUrl`）和 `requestOptions`（`apiKey`、`headers`、`env`、`identity` 等）（`packages/ai/src/models.ts:884`、`packages/ai/src/models.ts:905`）。
5. `provider.streamSimple()` 由 `createProvider()` 实现，`apiFor(model)` 按 `model.api` 找到 `ProviderStreams`，调用其 `streamSimple()`（`packages/ai/src/models.ts:1208`）。
6. 如果这个实现是 `lazyApi()` 包装的，第一次调用才执行 `load()`（`import("./xxx.ts")`）；加载失败同样变成错误事件（`packages/ai/src/api/lazy.ts:105`）。
7. 具体适配器的 `streamSimple()` 先夹 reasoning 和 maxTokens，再调用 `stream()`。`stream()` 创建内层 `AssistantMessageEventStream`，启动异步 IIFE，构造 client、发请求、解析流，并持续 `push()` 事件（`packages/ai/src/api/openai-completions.ts:213`、`packages/ai/src/api/anthropic-messages.ts:694`）。
8. `lazyStream` 的 `forwardStream()` 把内层事件逐个转发到外层，同时把事件和最终结果交给 telemetry observer；内层结束后调用 `outer.end(result)`（`packages/ai/src/api/lazy.ts:42`）。

时序上，`start` 一定在鉴权和 HTTP 响应头之后：

```text
调用方            Models           Provider          lazyApi          Adapter             SDK/HTTP
  │ streamSimple     │                │                 │                 │                   │
  ├─────────────────►│ normalize      │                 │                 │                   │
  │                  ├─ lazyStream ──►│                 │                 │                   │
  │                  │  applyAuth ────┼── credential ───┼─────────────────┼──────────────────►│
  │                  ├───────────────►│ streamSimple    │                 │                   │
  │                  │                ├── dispatch ────►│ load module     │                   │
  │                  │                │                 ├────────────────►│ stream()          │
  │                  │                │                 │                 ├── request ───────►│
  │                  │                │                 │                 │◄─ response ───────┤
  │◄── start ────────┼────────────────┼─────────────────┼─────────────────┤                   │
  │◄── *_delta ──────┼────────────────┼─────────────────┼─────────────────┤                   │
  │◄── done/error ───┼────────────────┼─────────────────┼─────────────────┤                   │
  │ result()         │                │                 │                 │                   │
```

有三个边界值得单独记住：

- **`Models` 的请求入口不会因为鉴权失败同步抛错。** 错误会以 `stopReason: "error"` 的 `AssistantMessage` 出现在 `error` 事件里，usage 全为 0（`packages/ai/src/api/lazy.ts:4`、`packages/ai/src/api/lazy.ts:82`）。测试也固定了这个行为：未知 provider 返回错误流而不是抛出（`packages/ai/test/models-runtime.test.ts:1300`）。
- **直接调用适配器的 `streamSimple()` 可能同步抛错。** 例如 OpenAI Completions 的 `streamSimple()` 在缺少 API key 时立即调用 `getClientApiKey()` 并抛出；`StreamFunction` 的类型注释明确允许这种“请求建立阶段”的同步异常（`packages/ai/src/api/openai-completions.ts:657`、`packages/ai/src/types.ts:419`）。走 `Models` 时，这一步被包在异步 setup 里，所以行为不同。
- **`start` 之后不再有“同步异常”这回事。** 适配器的 catch 会把错误写进最终消息，推 `error` 事件并 `end()`；调用方应该同时处理事件和 `result()`，不能只等 Promise reject（`packages/ai/src/api/openai-completions.ts:628`）。

## 流式协议与工具调用

### 消息模型

`Message` 是四种角色的 tagged union：`system`、`user`、`assistant`、`toolResult`（`packages/ai/src/types.ts:691`）。

| 类型 | 关键字段 | 说明 |
| --- | --- | --- |
| `SystemMessage` | `content`、`sections`、`toolsAdded`、`toolsRemoved` | 不只是提示词；它还携带工具声明的增删，支持会话中途更新 |
| `UserMessage` | `content: string \| (TextContent \| ImageContent)[]` | 支持文本和 base64 图片 |
| `AssistantMessage` | `content`、`api`、`provider`、`model`、`usage`、`stopReason` | 一次完整响应；可以包含 text/thinking/toolCall |
| `ToolResultMessage` | `toolCallId`、`toolName`、`content`、`isError` | 工具结果支持文本和图片；`details` 不进入模型上下文 |

`AssistantMessage` 还带 `responseModel`、`responseId`、`providerThinkingLevel`、`thinkingLevel`、`diagnostics`、`errorMessage`、`rawStopReason`、`durationMs` 等诊断字段（`packages/ai/src/types.ts:617`）。这些字段不参与下一轮请求的发送，但对日志、成本归因和 UI 展示有用。`durationMs` 由 `AssistantMessageEventStream` 在最终消息上补写，使用单调时钟；如果消息的 `timestamp` 早于流的创建时间（例如延迟 fetch 到的 deferred 结果），则不会补写（`packages/ai/src/utils/event-stream.ts:91`）。

`Context` 是调用方输入：`systemPrompt`、`messages`、`tools`。`normalizeContext()` 把前两者折叠成首个 system message，然后才产出带 brand 的 `TranscriptContext`。只有这个函数能产出该类型，避免原始 `Context` 意外进入 provider 代码（`packages/ai/src/types.ts:825`、`packages/ai/src/types.ts:839`、`packages/ai/src/utils/transcript.ts:30`）。

### 事件协议

一次成功响应的事件序列如下：

```text
start
  text_start      -> text_delta*      -> text_end
  thinking_start  -> thinking_delta*  -> thinking_end
  toolcall_start  -> toolcall_delta*  -> toolcall_end
done
```

失败时以 `error` 结束；如果在生成开始前就失败，可以直接从 `error` 开始（`packages/ai/src/types.ts:844`）。

| 事件 | 关键负载 | 语义 |
| --- | --- | --- |
| `start` | `partial` | 响应开始；`partial.stopReason` 为 `"pending"` |
| `text_start` | `contentIndex`、`partial` | 新的文本块；此时文本为空 |
| `text_delta` | `delta`、`partial` | 追加文本 |
| `text_end` | `content`、`partial` | 文本块定稿 |
| `thinking_start/delta/end` | 同文本 | 思考内容；`redacted` 的块可能在 start 时已完整 |
| `toolcall_start` | `contentIndex`、`partial` | 工具调用开始；参数可能有 provider-specific 初始值 |
| `toolcall_delta` | `delta`、`partial` | 追加原始 JSON 文本，不是解析后的对象 |
| `toolcall_end` | `toolCall`、`partial` | 工具调用定稿；`arguments` 是最终解析结果 |
| `done` | `reason`、`message` | 正常终止；`reason` 只能是 `stop`/`length`/`toolUse`/`deferred` |
| `error` | `reason`、`error` | 异常终止；`reason` 只能是 `aborted`/`error` |

`partial` 是“到目前为止的可见响应”，不是事件时刻的快照。文本和思考块在 `*_start` 时为空，随后通过 delta 增长，直到 `*_end` 给出权威内容；工具调用在 `toolcall_start` 时的参数由 provider 决定，`toolcall_delta` 只承载后续 JSON 文本（`packages/ai/src/types.ts:853`）。消费者如果要保留历史快照，必须自己复制；pi-agent-core 在消费时会把 `event.partial` 浅拷贝后发给 UI（`packages/agent/src/agent-loop.ts:431`）。

### `AssistantMessageEventStream`

`AssistantMessageEventStream` 继承自通用 `EventStream`，内部是一个 FIFO 队列加等待者队列：

- `push(event)`：如果事件是 `done` 或 `error`，标记完成并解析 `result()`；否则投递给正在等待的消费者或入队（`packages/ai/src/utils/event-stream.ts:43`）。
- `[Symbol.asyncIterator]()`：先消费队列，队列空且未完成时挂起等待（`packages/ai/src/utils/event-stream.ts:72`）。
- `result()`：返回最终 `AssistantMessage` 的 Promise；`done` 取 `event.message`，`error` 取 `event.error`（`packages/ai/src/utils/event-stream.ts:86`、`packages/ai/src/utils/event-stream.ts:101`）。
- `end(result?)`：标记完成；只有传入 `result` 时才解析最终 Promise（`packages/ai/src/utils/event-stream.ts:60`）。

这带来一个容易踩的边界：如果生产者只调用 `end()` 而没有先发 `done`/`error`，也没有传 `result`，异步迭代会结束，但 `result()` 永远不解析。实际适配器都保证发终止事件；编写自定义 provider 或扩展时，应把“必须发 `done`/`error`”当成硬契约（`packages/ai/src/types.ts:848`）。

`lazyStream()` 在这一层上又包了一层：外层流的 `push()` 会同步转发，`forwardStream()` 在内层迭代结束后调用 `end(result)`；如果内层提供了 `result()`，以它为准（`packages/ai/src/api/lazy.ts:48`）。telemetry observer 绑定在转发路径上，不需要适配器感知。

### stopReason 与 usage

`StopReason` 有七个值：`pending`、`stop`、`length`、`toolUse`、`error`、`aborted`、`deferred`（`packages/ai/src/types.ts:521`）。

| 值 | 含义 | 谁产生 |
| --- | --- | --- |
| `pending` | 尚未结束 | 初始 `AssistantMessage` |
| `stop` | 正常结束 | 厂商 `end_turn`/`stop` 等 |
| `length` | 输出达到上限 | `max_tokens`/`length` |
| `toolUse` | 模型请求了工具 | `tool_use`/`tool_calls` |
| `error` | 请求或流失败 | 适配器 catch、厂商错误 |
| `aborted` | 调用方中止 | signal 触发 |
| `deferred` | 返回了延迟句柄 | 支持 deferred 的 provider |

stop reason 的映射是适配器职责。Anthropic 把 `end_turn` 映射为 `stop`、`max_tokens` 映射为 `length`、`tool_use` 映射为 `toolUse`、`refusal` 映射为 `error`、`pause_turn` 视为 `stop`（`packages/ai/src/api/anthropic-messages.ts:1830`）。OpenAI Completions 把 `stop`/`end` 映射为 `stop`、`length` 映射为 `length`、`function_call`/`tool_calls` 映射为 `toolUse`、`content_filter`/`network_error` 映射为 `error`（`packages/ai/src/api/openai-completions.ts:1506`）。

`Usage` 包含 `input`、`output`、`cacheRead`、`cacheWrite`、可选的 `cacheWrite1h`、`reasoning`、`totalTokens` 和 `cost`（`packages/ai/src/types.ts:485`）。几个关键约定：

- `reasoning` 是 `output` 的子集，不是额外 token；提供商会把它作为 output 明细返回。
- `cacheWrite1h` 目前只有 Anthropic 报告；它用于区分 1 小时缓存写入的 2 倍价格（`packages/ai/src/models.ts:1300`）。
- `calculateCost()` 会按 `input + cacheRead + cacheWrite` 选择价格阶梯，然后写入 `usage.cost`；它直接修改传入的 usage 对象（`packages/ai/src/models.ts:1289`）。
- `cost.totalFromProvider` 为 true 时，`total` 是厂商账单金额；否则是目录估算价（`packages/ai/src/types.ts:514`）。

pi-ai 只计算单次响应。跨轮次累计、按会话汇总、预算限制由宿主完成；`estimateContextTokens()` 则提供了“最近一次 usage + 后续消息估算”的上下文用量近似（`packages/ai/src/utils/estimate.ts:97`）。

### 工具调用

#### 统一的 `ToolCall`

`ToolCall` 是 assistant 内容块的一种：

```ts
interface ToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: JsonObject;
  thoughtSignature?: string;
  namespace?: string;
  argumentsError?: string;
}
```

定义见 `packages/ai/src/types.ts:470`。`arguments` 在流结束前可能是部分对象；`argumentsError` 表示模型发来的完整参数文本不是合法 JSON 对象，此时 `arguments` 为 `{}`，错误文本会保留原始内容，供校验层报告给模型（`packages/ai/src/utils/json-parse.ts:106`）。

#### 四类适配器的差异

| API | 工具调用事件来源 | 增量方式 | 最终解析 |
| --- | --- | --- | --- |
| `openai-completions` | `choices[].delta.tool_calls` | `function.arguments` 分片 | `ToolCallArgumentsStream.finish()` |
| `openai-responses` | `response.function_call_arguments.*`、`response.output_item.done` | delta + 完整替换 | `replace()` 后 `finish()` |
| `anthropic-messages` | `content_block_start` 的 `tool_use` + `input_json_delta` | 初始 input 可能非空，后续 JSON 分片 | `finish()` |
| `google-generative-ai` | `part.functionCall` | 厂商不给增量，适配器合成一次 delta | 直接使用完整 `args` |

OpenAI Completions 为每个流式工具调用维护 `ToolCallArgumentsStream`，按流索引和 id 双向查块；`toolcall_delta` 的 `delta` 是原始 JSON 文本，`partial` 里的 `arguments` 是解析后的当前快照（`packages/ai/src/api/openai-completions.ts:405`、`packages/ai/src/api/openai-completions.ts:570`）。

OpenAI Responses 的 tool call id 是 `${call_id}|${id}`，因为 Responses 的 `call_id` 和 item `id` 都需要保留；在 `response.output_item.done` 时用 `finish()` 得到最终参数（`packages/ai/src/api/openai-responses-shared.ts:600`、`packages/ai/src/api/openai-responses-shared.ts:817`）。如果流以 `toolUse` 结束但仍有未收到 `output_item.done` 的调用，适配器会直接报错，避免把截断的参数交给工具执行层（`packages/ai/src/api/openai-responses-shared.ts:855`）。

Anthropic 在 `content_block_start` 时可能已经带上初始 `input`，因此 `toolcall_start` 时 `arguments` 不一定是空对象；后续 `input_json_delta` 继续追加，`content_block_stop` 时 `finish()` 定稿（`packages/ai/src/api/anthropic-messages.ts:881`、`packages/ai/src/api/anthropic-messages.ts:925`）。这与 OpenAI 的“空对象开始”不同，但事件协议一致。

Google 的 `functionCall.args` 通常是一次性完整的对象，没有增量 JSON。适配器仍然发出 `toolcall_start`、一个 `toolcall_delta`（内容是 `JSON.stringify(arguments)`）和 `toolcall_end`，让上层无需为 Google 写特殊分支（`packages/ai/src/api/google-generative-ai.ts:206`）。如果 Google 没给 id，或同一条消息里 id 重复，适配器会生成 `${name}_${Date.now()}_${counter}` 形式的 id（`packages/ai/src/api/google-generative-ai.ts:208`）。

#### 增量 JSON 解析

`utils/streaming-json.ts` 里有两个相关但不同的东西：

- `StreamingJsonParser`：手写的容错增量解析器，读入文本片段，`snapshot()` 返回当前值的不可变快照。它从不抛异常，规则是“未结束的字符串显示已读字符、未结束的容器显示已有成员、未开始的键值省略、非法 token 丢弃”（`packages/ai/src/utils/streaming-json.ts:1`、`packages/ai/src/utils/streaming-json.ts:109`）。
- `ToolCallArgumentsStream`：适配器实际持有的状态对象，保存原始参数文本和一个 `StreamingJsonParser`。`append()` 返回新的部分参数对象；`replace()` 处理“厂商先给增量、后给完整文本”的情况；`finish()` 用 `parseToolCallArguments()` 对完整文本做一次严格解析（`packages/ai/src/utils/streaming-json.ts:452`、`packages/ai/src/utils/streaming-json.ts:485`）。

这种设计有两个直接后果：

1. **原始 JSON 文本不会进入 `partial` 或 transcript。** `ToolCallArgumentsStream` 的注释明确说明，provider 应该把每个调用的实例放在自己的流状态里，而不是挂在内容块上（`packages/ai/src/utils/streaming-json.ts:447`）。因此 `partial` 里的 `arguments` 始终是解析后的对象。
2. **快照有成本上限。** `StreamingJsonParser` 为每次 `append()` 记“复制额度”，`snapshot()` 在额度不足时返回上一个快照；这样超大对象持续打开时，预览会稍微滞后，但总工作量不会超过文本长度的线性级别（`packages/ai/src/utils/streaming-json.ts:91`、`packages/ai/src/utils/streaming-json.ts:146`）。

`parseStreamingJson()` 是另一套 API：它基于 `partial-json` 包和 `repairJson()`，面向“调用方自己拿到一段可能不完整的 JSON”的场景（`packages/ai/src/utils/json-parse.ts:129`）。适配器流式工具调用不使用它；两者不要混为一谈。

#### 参数校验

校验入口是 `validateToolArguments(tool, toolCall)`：

- 先检查 `toolCall.argumentsError`，有就直接抛出“Invalid arguments for tool ...”，把模型原始文本暴露给上层（`packages/ai/src/utils/validation.ts:55`）。
- 按 `tool.parameters` 编译 pi-schema 校验器，开启 `coerce: true`；编译结果按 schema 对象缓存在 `WeakMap` 中，工具对象被回收时缓存也随之释放（`packages/ai/src/utils/validation.ts:5`、`packages/ai/src/utils/validation.ts:15`）。
- 校验前 `structuredClone(arguments)`，避免工具修改参数时污染 transcript 中的 `ToolCall`（`packages/ai/src/utils/validation.ts:59`）。
- 失败时把 JSON Pointer 转成点号路径，拼出字段级错误和收到的原文（`packages/ai/src/utils/validation.ts:64`）。

校验不在适配器里发生，也不在 `stream()` 里自动发生。pi-agent-core 在真正执行工具前调用它，把校验异常转换成 `isError` 的 `ToolResultMessage` 回给模型（`packages/agent/src/agent-loop.ts:736`）。因此一个只调用 pi-ai、不执行工具的脚本，拿到的是“模型声称的参数”，不是“已校验的参数”。

#### strict tool limits

`Tool.constrainedSampling` 可以声明两种提供商侧约束：

- `{ type: "json_schema", strict: "prefer" | "require" }`：要求提供商做 JSON Schema 约束采样；
- `{ type: "grammar", variants: { openai_lark?, openai_regex? } }`：要求提供商做语法约束采样。

定义见 `packages/ai/src/types.ts:787`。这不是运行时校验，而是把 schema 编译成厂商的约束解码配置。

`resolveJsonSchemaStrictSampling()` 的规则是：

- 提供商不支持 strict 时，`"prefer"` 静默退化为非 strict，`"require"` 直接抛错；
- 提供商支持但 schema 含 strict 不接受的 keyword 时，同样按 `prefer`/`require` 处理；
- strict 要求根 schema 是 object，且不能含 `$ref`、`oneOf`、`if/then/else` 等关键字；Anthropic 还额外拒绝 `minimum`、`maximum`、`minItems` 等（`packages/ai/src/api/constrained-sampling.ts:251`、`packages/ai/src/api/anthropic-messages.ts:1742`）。

Anthropic 的 strict 模式有硬限制：最多 20 个 strict 工具，最多 16 个可选参数或联合类型参数。超过限制时 API 返回 400，错误文本包含 “The compiled grammar is too large” / “Too many strict tools” / “Schemas contains too many parameters with union types”（`packages/ai/src/api/strict-tool-limits.ts:7`）。

适配器对此做了一次“请求级降级”：

1. 第一次请求按 `strict: "prefer"` 发送；
2. 捕获 400 且错误匹配上述文本时，把 `disablePreferredStrictTools` 打开，重新构造请求（只发非 strict 工具）；
3. 把当前 session 标记为“已超过 strict 限制”，后续请求直接跳过 strict，避免重复被拒和破坏 prompt cache；
4. 在 assistant 消息上追加 `anthropic_strict_tools_fallback` 诊断（`packages/ai/src/api/anthropic-messages.ts:799`、`packages/ai/src/api/strict-tool-limits.ts:34`）。

这个降级是安全的，因为被拒绝的请求在流开始前就失败了，不会产生工具调用副作用；它也不是“重试整个 assistant 回合”，不会重复已经执行的工具。

#### tool call id 与跨提供商

工具调用 id 来自厂商：

- OpenAI Completions 使用 `tool_calls[].id`；
- OpenAI Responses 使用 `${call_id}|${id}`；
- Anthropic 使用 `tool_use` 的 id；
- Google 可能没有 id，适配器补一个。

跨提供商重放时，`transformMessages()` 会调用适配器传入的 `normalizeToolCallId()` 做归一化。Anthropic 的实现是 `id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)`，因为 Anthropic 要求 id 只含字母数字、下划线、连字符且不超过 64 字符（`packages/ai/src/api/anthropic-messages.ts:1486`）。它同时维护“原始 id -> 归一化 id”的映射，后续 `toolResult` 的 `toolCallId` 会被改成同一个值（`packages/ai/src/api/transform-messages.ts:96`、`packages/ai/src/api/transform-messages.ts:111`）。

## 模型目录与动态提供商

### 静态目录的生成

内置目录不是运行时扫描出来的，而是构建期生成的。生成流程可以概括为：

```text
catalog/sources/            上游目录（models.dev、OpenRouter、Vercel、NVIDIA、Radius 等）
        │
        ▼
catalog/providers/<id>.ts   每个 provider 的 models()/compat/finalize 定义
        │
        ▼
catalog/build.ts            按固定顺序构建：models -> compat/families -> finalize -> finalizeAll
        │
        ├──► src/providers/data/<provider>.json   按 API 分组、按 "type:id" 键控（gitignored）
        ├──► src/providers/<provider>.models.ts   每个 provider 的类型化门面
        └──► src/models.generated.ts              聚合导出 MODELS / IMAGE_MODELS / CLASSIFIER_MODELS
```

入口是 `catalog/generate.ts`。它先加载所有上游源，调用 `buildCatalog(PROVIDERS, sources, strict)`，过滤掉没有任何模型的 provider，再按 provider 和类型排序、按 id 去重（`packages/ai/catalog/generate.ts:98`、`packages/ai/catalog/generate.ts:102`）。构建阶段在 `build.ts` 中完成：

1. 每个 provider 的 `models()` 返回 chat 模型，允许引用其他 provider 的模型（例如 Azure 派生自 OpenAI）；
2. 合并 `compat` 默认值，再跑 `families/` 里的共享规则（Claude effort、OpenAI reasoning 等）；
3. 运行 provider 的 `finalize()`，再运行跨模型的 `finalizeAll()`；
4. 给图片输入模型补默认的 resize 限制（`packages/ai/catalog/build.ts:84`、`packages/ai/catalog/build.ts:139`）。

`define.ts` 的 `modelsDevModels()` 会跳过不支持 tool call 的模型；这是内置 chat 目录“只收工具调用模型”这一约定的来源（`packages/ai/catalog/define.ts:118`）。

生成器写文件前会先做校验和原子替换：

- 先把数据写到临时目录，生成并校验 `.manifest.json`；
- 校验通过后，把旧 `data/` 改名为备份，再把新目录换上去；
- 任何一步失败都恢复旧数据或旧生成文件，避免留下半套目录（`packages/ai/catalog/generate.ts:146`、`packages/ai/catalog/generate.ts:249`）。

数据文件按 API 分组、按 `"type:id"` 键控。`groupProviderModelData()` 的注释写明了这个布局：`src/providers/data/<provider>.json` 的结构是 `{ [api]: { [type:id]: model } }`（`packages/ai/scripts/model-data.ts:311`、`packages/ai/scripts/model-data.ts:321`）。

### 生成代码而不是运行时读 JSON 的原因

严格说，生成的不是“把模型值写死的代码”，而是“对 JSON 的类型化门面”：`.models.ts` 仍然 `import values from "./data/<provider>.json"`，只是用泛型把 JSON 的形状转成 `Model<api>`（`packages/ai/catalog/generate.ts:200`、`packages/ai/src/model-catalog.ts:53`）。

这样做有四个具体收益：

1. **静态类型来自字面量。** TypeScript 能从 JSON 导入推断字面量类型；`ChatModelCatalog<typeof values, "anthropic">` 把每个 `type:id` 映射成带具体 `api` 的 `Model`，`getBuiltinModel()` 因此能返回 `Model<"anthropic-messages">` 而不是宽泛的 `Model<Api>`（`packages/ai/src/model-catalog.ts:30`、`packages/ai/src/providers/all.ts:64`）。
2. **按 provider 拆包，便于 tree-shaking。** 每个 provider 一个 shard，`providers/all.ts` 是唯一聚合点；不导入 `providers/all` 就不会把全部目录带进来。根入口甚至不导入 `models.generated.ts`，以保证核心无目录副作用（`packages/ai/src/index.ts:1`、`packages/ai/src/providers/all.ts:1`）。
3. **构建期校验，运行时零解析逻辑。** 生成器在写入前校验 schema 版本、文件结构与 `type:id` 一致性；运行时的 `.models.ts` 只做一次 `flatten*ModelCatalog()` 调用，不需要扫描目录、读 manifest 或做运行时校验（`packages/ai/scripts/model-data.ts:296`、`packages/ai/src/model-catalog.ts:53`）。
4. **原子更新与可审阅 diff。** 生成文件带 “auto-generated” 头，数据损坏时整套回滚；这比运行时读一份可能写坏的 JSON 更可控（`packages/ai/catalog/generate.ts:187`、`packages/ai/catalog/generate.ts:249`）。

生成数据本身是 gitignored 的构建中间物（`.gitignore:11`），但 `.models.ts` 和 `models.generated.ts` 是提交的。`build` 脚本先运行 `generate-models`，再把数据复制到 `dist`，保证发布包里的 JSON 导入仍然可用。

### 运行时目录覆盖与动态 provider

静态目录解决“内置模型是什么”，动态目录解决“这个账号现在能用什么”。pi-ai 用同一套 `Provider` 接口支持两者。

`createProvider({ fetchModels })` 会生成一个 `refreshModels()`：

1. 如果 `context.stored` 存在，先恢复持久化的动态列表，并通过 `publish({ update })` 同步内存状态；
2. 如果允许联网，调用 `fetchModels(context)` 取新列表；
3. 过滤掉当前版本不认识的模型类型；
4. 通过 `publish({ persist, update })` 同时写入 `ModelsStore` 和内存状态（`packages/ai/src/models.ts:1180`）。

静态基线和动态覆盖的合并规则是“按 `type + id` 覆盖，保留未覆盖的基线”（`packages/ai/src/models.ts:1130`）。Radius 不走这条规则：它的网关目录是账号级完整目录，一旦拿到就整体替换基线（`packages/ai/src/providers/radius.ts:40`）。

`Models.refresh()` 是刷新调度器：

- 只处理注册了 `refreshModels` 的 provider；可以用 `providers` 限定范围；
- 每个 provider 有独立的 generation 和 `AbortController`；新的刷新会让旧的失效；
- 先读持久化目录并恢复，再解析凭据，最后才联网；
- 网络阶段是否执行取决于 provider 是否已配置；`refreshModelsAuth: "configured"` 的 provider 只检查配置，不刷新 OAuth；
- provider 的错误被收集到 `errors` Map，刷新本身不 reject；调用方取消时返回 `{ aborted: true }`（`packages/ai/src/models.ts:573`、`packages/ai/src/models.ts:642`）。

持久化发布也做了并发保护：同一 provider 的发布排成 promise 链；写入前检查 signal 和 generation，写入后再检查一次，只有仍然是最新 generation 才执行 `update()`，避免被取代的刷新覆盖新目录（`packages/ai/src/models.ts:524`）。

`ModelsStore` 的默认实现是 `InMemoryModelsStore`，条目包括模型数组、`lastModified`、`checkedAt`、`etag`（`packages/ai/src/models-store.ts:3`）。这些字段足以实现条件请求：provider 可以把 `etag` 原样存回并在下次请求带 `If-None-Match`，但 HTTP 逻辑不在 pi-ai 内。

## 鉴权、重试与错误模型

### 凭据解析顺序

`resolveProviderAuth()` 的优先级是固定的：

1. **显式请求覆盖**：如果传了 `options.apiKey` 且 provider 有 `apiKey` 认证，直接使用它；
2. **已存储凭据**：从 `CredentialStore.read(providerId)` 读取；OAuth 凭据走 OAuth 分支，API key 凭据走 API key 分支；
3. **环境/环境文件**：只有在没有存储凭据时，才调用 provider 的 `ApiKeyAuth.resolve()`，由它去读 `process.env`、AWS profile、ADC 文件等。

存储凭据“拥有”该 provider：一旦存在凭据，就不会再回退到环境变量；如果凭据类型与 provider 支持的认证方式不匹配，结果是 `undefined`，而不是继续尝试环境变量（`packages/ai/src/auth/resolve.ts:56`、`packages/ai/src/auth/resolve.ts:70`、`packages/ai/src/auth/resolve.ts:89`）。这条规则避免了“OAuth 刷新失败后悄悄用 env key”的不确定行为。

`ApiKeyAuth.resolve()` 是 provider 自己的逻辑。通用实现 `envApiKeyAuth()` 的规则是“存储的 key 优先，否则按顺序取第一个非空环境变量”；Anthropic 则额外支持 `ANTHROPIC_AUTH_TOKEN`（Bearer）、`ANTHROPIC_OAUTH_TOKEN`、工作负载身份联邦等来源（`packages/ai/src/auth/helpers.ts:9`、`packages/ai/src/providers/anthropic.ts:19`）。Bedrock 的 `resolve()` 会检测 bearer token、`AWS_PROFILE`、访问密钥、ECS 任务角色、web identity 等环境信号，但不会把 AWS 凭据复制进 pi 的存储（`packages/ai/src/providers/amazon-bedrock.ts:11`）。

`CredentialStore` 的契约是“每个 provider 一个凭据，`modify()` 是唯一写路径”。`InMemoryCredentialStore` 用每个 provider 一条 promise 链串行化写入；`modify()` 在锁内读取当前值、执行回调、再写回（`packages/ai/src/auth/credential-store.ts:9`、`packages/ai/src/auth/credential-store.ts:40`）。持久化实现由宿主提供，pi-ai 只依赖接口。

### OAuth 刷新

OAuth 的分工是：provider 实现 `login()`、`refresh()`、`toAuth()`；`Models` 负责锁定、刷新、持久化（`packages/ai/src/auth/types.ts:225`）。

`resolveStoredOAuth()` 的规则：

- 距过期不足 5 分钟就刷新；
- 刷新在 `credentials.modify()` 内执行，进入锁后再次检查 `needsRefresh`，因此并发请求或并发进程只会刷新一次；
- 刷新请求有 15 秒超时；
- 刷新一旦开始，就不再响应调用方的 abort；只有“等待锁”可以被 abort。原因是 provider 可能已经轮换了 refresh token，如果取消刷新并丢弃结果，可能丢失唯一有效的 token；
- 刷新失败抛 `ModelsError("oauth", ...)`，保留旧凭据，下一次可以重试或要求重新登录（`packages/ai/src/auth/resolve.ts:119`、`packages/ai/src/auth/resolve.ts:161`）。

这个设计把“正确性”放在“及时取消”之前。调用方如果必须立刻返回，可以把自己的 signal 与刷新 Promise 竞速；但刷新和持久化会继续完成。

### client identity 与请求头

`ClientIdentity` 描述“调用方是谁”：`userAgent`、`attribution`、`version`。`createModels({ identity })` 设置默认值，每次请求的 `options.identity` 按字段覆盖默认值（`packages/ai/src/utils/identity.ts:30`、`packages/ai/src/models.ts:916`）。

`getIdentityHeaders()` 生成 `User-Agent` 和按 provider 定制的归因头：

- OpenRouter：`HTTP-Referer`、`X-OpenRouter-Title`、可选的 `X-OpenRouter-Categories`；
- NVIDIA NIM：`X-BILLING-INVOKE-ORIGIN`；
- OpenCode：`x-opencode-client`。

实现见 `packages/ai/src/utils/identity.ts:107`。这些头是“默认头”，各适配器会按“identity -> model.headers -> 请求 headers”的顺序合并，显式 headers 可以覆盖，值为 `null` 可以删除（`packages/ai/src/api/openai-completions.ts:673`）。

Anthropic 的 OAuth 路径是一个重要例外：当凭据形如 `sk-ant-oat...` 时，适配器把它当作 OAuth token，使用 Bearer 认证，并发送 Claude Code 的 `user-agent`/`x-app` 头；它不会应用调用方的 client identity。同时请求的 system 字段会被加上 Claude Code 的身份提示（`packages/ai/src/api/anthropic-messages.ts:1141`、`packages/ai/src/api/anthropic-messages.ts:1169`、`packages/ai/src/api/anthropic-messages.ts:1360`）。因此“同一个 transcript 换一种 Anthropic 认证方式”并不是完全等价的重放。

### 鉴权注入发生在哪一层

答案：**`Models.applyAuth()`**。它做四件事：

1. 解析 auth，得到 `ModelAuth`（`apiKey`、`headers`、`baseUrl`）；
2. 把 auth 的 `baseUrl` 覆盖到 `requestModel`；
3. 按“OpenCode session 头 -> auth/model 头 -> 请求头”合并 headers，最后执行 `transformHeaders`；
4. 把 auth 的 `env` 与请求的 `env` 合并，合并 client identity，剥掉 `transformHeaders` 后传给 provider。

源码见 `packages/ai/src/models.ts:884`。适配器拿到的 `options.apiKey` 已经解析完成，`options.headers` 已经合并完成，`model.baseUrl` 已经应用 auth 覆盖。适配器只需把这些值交给 SDK：

- OpenAI Completions：`new OpenAI({ apiKey, baseURL: model.baseUrl, defaultHeaders })`（`packages/ai/src/api/openai-completions.ts:673`）；
- Anthropic：`new Anthropic({ apiKey / authToken, baseURL, defaultHeaders })`，OAuth 和 Copilot 分支分别处理（`packages/ai/src/api/anthropic-messages.ts:1145`）；
- Google：`new GoogleGenAI({ apiKey, httpOptions: { baseUrl, headers } })`（`packages/ai/src/api/google-generative-ai.ts:350`）。

这种分层让 provider 不需要知道 `CredentialStore`、OAuth 刷新或文件锁；它只实现“从存储/环境解析出 `ModelAuth`”和“用 auth 构造请求”两件事。

### 错误模型

`ModelsError` 有六种 code：`model_source`、`model_validation`、`provider`、`stream`、`auth`、`oauth`（`packages/ai/src/utils/models-error.ts:3`）。

| code | 典型来源 | 调用方应该做什么 |
| --- | --- | --- |
| `provider` | 未知 provider、模型类型不匹配、缺少 API 实现 | 修正注册或模型 |
| `stream` | 无 API 实现时的流错误 | 检查 `model.api` |
| `auth` | 凭据存储读写失败、API key 解析失败 | 检查存储/环境配置 |
| `oauth` | OAuth 刷新失败、`toAuth` 失败 | 重新登录或稍后重试 |
| `model_source` | 模型刷新失败 | 保留旧目录，稍后重试 |
| `model_validation` | 模型数据校验失败 | 修复目录数据 |

`ModelsError` 会把底层原因拼进 message，因为调用方通常只展示 `error.message`（`packages/ai/src/utils/models-error.ts:15`）。

适配器内部不抛 `ModelsError`，而是把错误编码进流。典型的收尾逻辑是：

- 检查 `signal.aborted`，优先标记 `aborted`；
- 如果流没有 finish reason，抛错；
- 如果 stop reason 是 `error`/`aborted`，抛错；
- catch 中把 `output.stopReason` 设为 `aborted` 或 `error`，格式化 error message，推 `error` 事件，再 `end()`（`packages/ai/src/api/openai-completions.ts:606`、`packages/ai/src/api/anthropic-messages.ts:1039`）。

厂商错误对象先经过 `normalizeProviderError()` 提取 status/body/message，再由 `formatProviderError()` 生成展示文本；连接错误会沿 `cause` 链取最深的原因，避免只看到 “Connection error.”（`packages/ai/src/utils/error-body.ts:40`、`packages/ai/src/utils/error-body.ts:157`）。`AssistantMessage.diagnostics` 用于记录“已恢复”的事件，例如 strict tool 降级或 Anthropic 的输入转换，不进入模型上下文。

### 重试

pi-ai 里有两种不同层次的重试，不能混为一谈。

**传输层重试**由 `retryProviderRequest()` 提供：

- 只对 `isProviderError()` 能识别的错误重试；优先看 `x-should-retry` 头；
- 无 status 的错误默认可重试；
- 408、409、429、5xx 可重试；
- 支持 `retry-after` / `retry-after-ms`；超过 `maxRetryDelayMs`（默认 60 秒）时立即失败，把延迟交给上层处理；
- 退避是 `min(0.5 * 2^retryIndex, 8)` 秒，再乘 0.75 到 1 的抖动；
- sleep 可被 signal 中断；
- 适配器调用 SDK 时固定 `maxRetries: 0`，由这个 helper 接管重试，避免 SDK 自己的计时器忽略 abort（`packages/ai/src/utils/provider-retry.ts:32`、`packages/ai/src/utils/provider-retry.ts:115`、`packages/ai/src/api/openai-completions.ts:294`）。

**assistant 回合重试**由 `retryAssistantCall()` 提供，但它是给调用方用的工具，不是自动行为：

- `produce()` 每次返回一个完整的 `AssistantMessage`；
- `stopReason === "aborted"` 立即返回，不重试；
- `stopReason !== "error"` 视为成功；
- 只有 `isRetryableAssistantError()` 为真且还有预算时才重试；
- 退避为 `baseDelayMs * 2^(attempt-1)`，由 `maxAgentDelayMs` 封顶，默认 60 秒；
- 重试期间的 abort 会被归一化成 `stopReason: "aborted"` 的消息（`packages/ai/src/utils/retry.ts:268`、`packages/ai/src/utils/retry.ts:294`、`packages/ai/src/utils/retry.ts:205`）。

`isRetryableAssistantError()` 的判定顺序是：

1. 必须是 `stopReason === "error"` 且有 `errorMessage`；
2. 先匹配“不可重试”的额度/账单模式（`GoUsageLimitError`、`insufficient_quota`、`billing`、`quota exceeded` 等），命中就返回 false；
3. 再匹配“可重试”的网络/限流/上游错误模式（overloaded、rate limit、429/5xx、connection reset、stream ended 等）。

实现见 `packages/ai/src/utils/retry.ts:329`，模式表在 `:7` 和 `:37`。这些正则覆盖了大量厂商原文，因此它不是严格的错误分类器，而是基于文本的启发式；新增 provider 或厂商改文案时可能需要补模式。

**上下文溢出不归重试管。** `retry.ts` 的注释明确要求调用方先处理 overflow，再考虑重试（`packages/ai/src/utils/retry.ts:321`）。coding-agent 也是这样做的：重试前先用 `isContextOverflow()` 排除溢出，再交给 `isRetryableAssistantError()`（`packages/coding-agent/src/core/agent-session.ts:3949`）。

### 重试如何避免重复计费和重复工具调用

这里需要分别看两种重试：

- **传输层重试只覆盖“请求建立到响应头返回”这段。** OpenAI 的 `withResponse()`、Anthropic 的 `.asResponse()` 在拿到响应头后就把流交给适配器；一旦 `start` 已经发出，后续错误不会再被 `retryProviderRequest()` 重试。因此不会在流到一半时静默重发，导致文本重复或工具调用重复。代价是：如果请求已经被厂商接收、但响应在到达客户端前丢失，传输层重试仍可能让厂商执行两次；pi-ai 没有发送 idempotency key，不能承诺绝对不重复计费。
- **assistant 回合重试发生在工具执行之前。** `retryAssistantCall()` 的 `produce()` 只负责拿到一条 assistant 消息；工具执行在 pi-agent-core，且只在拿到最终消息之后开始。重试一个失败的 assistant 回合会丢弃之前的半成品，不会重新执行上一轮已经完成的工具。反过来，如果调用方自己在流式过程中执行工具，pi-ai 无法阻止重复；这不是它支持的用法。

### abort

`AbortSignal` 从 `Models` 一路传到 auth 回调、SDK 请求和流解析：

- `operationSignal()` 把可选的 signal 变成具体 signal，避免内部到处判空；
- `raceWithAbortSignal()` 让等待中的操作可取消，同时保留对原 Promise 的 rejection 处理，避免 unhandled rejection（`packages/ai/src/utils/abort.ts:8`）；
- 适配器在请求前检查 `signal.aborted`，在流循环中检查，在收尾时再检查一次；
- abort 是终态：不重试，最终消息的 `stopReason` 为 `aborted`（`packages/ai/src/utils/retry.ts:281`）。

`lazyStream` 的 setup 失败也会看 signal：如果 signal 已 abort，错误事件的 reason 是 `aborted`，否则是 `error`（`packages/ai/src/api/lazy.ts:82`）。这保证了“调用方取消”和“鉴权失败”在协议层可区分。

### 上下文溢出检测

`isContextOverflow(message, contextWindow?)` 处理三种情况：

1. **显式错误**：`stopReason === "error"` 且错误文本匹配厂商的上下文溢出模式；先排除限流/服务不可用等非溢出错误；
2. **静默溢出**：请求成功，但 `usage.input + usage.cacheRead > contextWindow`（z.ai 风格的接受后截断）；
3. **长度截断型溢出**：`stopReason === "length"` 且 `usage.output === 0`，输入几乎填满窗口（Xiaomi MiMo 风格）。

实现见 `packages/ai/src/utils/overflow.ts:147`。模式表在 `:39`，覆盖 Anthropic、OpenAI、Google、xAI、Groq、OpenRouter、Together、llama.cpp、LM Studio、MiniMax、Kimi、Mistral、Ollama、DashScope 等厂商的原文，并对 413 做了状态码级匹配。

它只返回布尔值，不做压缩、不自动重试。`isRecoverableLength()` 则判断“长度停止是否早于期望的输出上限”，供调用方做一次有界的压缩后重试（`packages/ai/src/utils/overflow.ts:189`）。

pi-ai 还有一层预防：`buildBaseOptions()` 会用 `estimateContextTokens()` 估算输入，把 `maxTokens` 夹到 `contextWindow - input - margin` 之内；margin 至少 4096 token，并随输入增长到 15%。这不是精确 tokenizer，估算比例是 3.5 字符/token（`packages/ai/src/api/simple-options.ts:26`、`packages/ai/src/utils/estimate.ts:15`）。它能减少溢出，但不能替代 `isContextOverflow()`。

## 跨提供商上下文与切换模型

### transcript 的结构

`TranscriptContext` 的核心约定是：**system prompt 和工具声明在 system message 里，不在 `context` 顶层字段上**。`normalizeContext()` 把 `systemPrompt` 和 `tools` 折叠成首个 system message；`Context` 只在公开入口出现（`packages/ai/src/utils/transcript.ts:30`、`packages/ai/src/types.ts:819`）。

后续的 system message 是“增量更新”，不是新一轮提示词：

- `content` 追加指令；
- `sections` 按名字替换或删除（`null` 删除）；
- `toolsAdded` / `toolsRemoved` 改变工具集合。

`getCurrentSystemMessage()` 会按顺序重放所有 system message，得到“当前”的提示词、sections 和工具集合（`packages/ai/src/utils/transcript.ts:73`）。这使会话可以在中途追加规则、换工具，而不必重写整段历史。

适配器按能力选择两种策略：

- 支持会话中途 system message 的 provider，保留原位发送；Anthropic 会把更新块放在下一个 assistant 消息之前，并处理 `tool_use`/`tool_result` 必须相邻的约束（`packages/ai/src/api/anthropic-messages.ts:1512`）；
- 不支持的 provider，用 `collapseSystemMessages()` 把全部 system message 重放成一条首个 system message，再发送（`packages/ai/src/utils/transcript.ts:108`、`packages/ai/src/utils/transcript.ts:115`）。

工具声明还有第三种维度：`resolveTranscriptTools()` 根据 transport 能力返回“顶层请求工具 + 已折叠的 system message 数量”。`"none"` 表示只能发当前完整工具集；`"additions"` 表示只能追加，删除/重定义要折叠到顶层；`"changes"` 表示每个 system message 都能原位声明工具（Anthropic 的 native tool addition/removal）。实现见 `packages/ai/src/utils/transcript.ts:252`。

### `transformMessages()` 的跨提供商规则

`transformMessages()` 是重放 assistant 历史时的核心转换器（`packages/ai/src/api/transform-messages.ts:91`）。它先做图片降级，再逐块转换 assistant 内容，最后补齐孤儿工具结果。

**同模型判断**使用三个字段：

```ts
assistantMsg.provider === model.provider &&
assistantMsg.api === model.api &&
assistantMsg.model === model.id
```

见 `packages/ai/src/api/transform-messages.ts:122`。只有三者都相同，才认为 assistant 消息来自当前模型；仅 provider 相同但模型不同，也会走“跨模型”分支。

| 信息 | 同模型重放 | 跨模型重放 | 源码 |
| --- | --- | --- | --- |
| 文本 | 原样保留，含 `textSignature` | 保留文本，丢弃 `textSignature` | `transform-messages.ts:140` |
| thinking | 保留，包括空文本但有签名的块 | 丢弃；redacted 或带签名也不保留 | `transform-messages.ts:128` |
| toolCall | 保留 `thoughtSignature` | 丢弃 `thoughtSignature` | `transform-messages.ts:148` |
| toolCall id | 原样 | 若适配器提供 `normalizeToolCallId`，归一化并从 toolResult 同步 | `transform-messages.ts:157` |
| 图片（user/toolResult） | 模型支持 image 时保留 | 模型不支持时替换为占位文本 | `transform-messages.ts:60` |
| 错误/中止的 assistant | 整条丢弃 | 整条丢弃 | `transform-messages.ts:216` |
| 孤立的 toolCall | 补一条 `isError` 的 “No result provided” | 同左 | `transform-messages.ts:191` |

几个细节：

- **thinking 的丢弃是刻意设计。** 注释说明签名和加密推理只对产生它的模型有效；把可读 thinking 当普通文本发给新模型，会让新模型把它当成可见回复的一部分（`packages/ai/src/api/transform-messages.ts:129`）。
- **错误/中止的 assistant 整条丢弃。** 这些消息可能包含半截思考、未完成的工具调用；重放会触发 API 错误（例如 OpenAI 的 “reasoning without following item”）。模型应该从最后一个有效状态重试（`packages/ai/src/api/transform-messages.ts:217`）。
- **孤儿工具调用补结果。** 如果 assistant 发了 `tool_use` 但后续没有对应结果，转换器会插入 `isError: true` 的 “No result provided”，同时把夹在中间的系统消息延后到结果之后，避免破坏 OpenAI/Anthropic 对 tool result 顺序的要求（`packages/ai/src/api/transform-messages.ts:179`、`packages/ai/src/api/transform-messages.ts:184`）。
- **图片按模态降级。** 如果目标模型 `input` 不含 `image`，user 图片替换为 “(image omitted: model does not support images)”，tool result 图片替换为对应占位文本；Anthropic 还会把错误工具结果中的图片拆到所有工具结果之后，因为 Anthropic 拒绝错误结果里带非文本内容（`packages/ai/src/api/transform-messages.ts:31`、`packages/ai/src/api/transform-messages.ts:56`）。

### 切换模型时哪些信息会丢失

“换模型”在 pi-ai 里不是把同一个 transcript 原样发给另一个端点，而是一次有损转换。会丢失或改变的信息包括：

- **推理内容与签名**：跨 provider/api/model 的 thinking 全部丢弃；同模型但换认证方式（例如 Anthropic OAuth -> API key）仍算同模型，签名会保留，但请求的 system/identity 前缀变了，缓存和一致性可能受影响。
- **工具调用的 opaque 签名**：`thoughtSignature`、OpenAI 的 `reasoning_details`、Anthropic 的 `thinkingSignature`、`redacted_thinking` 的加密体，只在原模型重放时有意义。
- **工具调用 id 的原始形式**：跨提供商会被重写，虽然结果映射会同步，但外部系统如果依赖原始 id 做关联，需要自己记录。
- **错误/中止的中间消息**：整条丢弃，不会进入新模型的上下文。
- **图片**：目标模型不支持图片时变成占位文本；这不是无损降级，模型无法再看到图像。
- **provider 侧 continuation 状态**：Anthropic 的 message threads、OpenAI 的 `previous_response_id`/缓存前缀、各家的 prompt cache 都是 provider 和模型相关的；切换模型后不能复用。pi-ai 的 `disableContinuation` 选项允许调用方显式关闭 continuation，用于 cache warming 等重放场景（`packages/ai/src/types.ts:268`）。
- **system prompt 的 provider 私有前缀**：Anthropic OAuth 会注入 Claude Code 身份提示；切换认证方式或 provider 后，这段前缀消失（`packages/ai/src/api/anthropic-messages.ts:1360`）。

不会丢失的是“可移植语义”：user/assistant 的文本、工具名与参数、工具结果文本（以及目标模型支持时的图片）、system prompt 的可重放内容、当前工具集合。跨模型 handoff 的价值也在这里：它保留任务状态，而不承诺保留推理轨迹。

### 实践建议

- 切换模型时，把 reasoning/thinking 视为“只对原模型有效的缓存”，不要依赖它做跨模型解释。
- 如果新模型需要旧模型的推理结论，显式写入 summary 或 tool result，而不是依赖 thinking 重放。
- 依赖工具调用 id 的外部系统，应该在自己的会话记录里保存原始 id，并把 pi-ai 的归一化 id 当作传输层细节。
- 切换 provider 后重新评估图片输入能力和 strict tool 支持；`model.input` 与 `model.compat` 是运行时事实，不是文档承诺。

## 懒加载、测试与设计权衡

### 懒加载与 tree-shaking

pi-ai 的导入图是分层设计的：

```text
@earendil-works/pi-ai
  index.ts
    ├─ types / models / auth / event-stream / validation / faux
    └─ 不导入 providers/all、models.generated、api 模块

@earendil-works/pi-ai/providers/<id>
  provider 工厂
    ├─ <id>.models.ts（静态目录）
    └─ api/<api>.lazy.ts（只创建 lazyApi 包装器，不导入 SDK）

@earendil-works/pi-ai/api/<api>
  直接导入协议实现和 SDK（立即加载）

@earendil-works/pi-ai/providers/all
  导入全部 provider 工厂和全部目录；SDK 仍然 lazy
```

根入口的注释明确说“core only, side-effect free: no generated catalogs, no provider factories, no api-registry, no OAuth implementations, no compat”（`packages/ai/src/index.ts:1`）。`providers/all.ts` 是唯一聚合所有内置 provider 的地方；它导入全部目录，但每个 provider 的 `api` 都是 lazy 包装器（`packages/ai/src/providers/all.ts:141`）。

`lazyApi()` 的实现很薄：`stream()` 和 `streamSimple()` 先返回外层流，第一次调用时才 `await load()`；`fetchDeferred`/`cancelDeferred` 也按 capability 决定是否暴露（`packages/ai/src/api/lazy.ts:105`）。`lazyOAuth()` 同理，provider 可以声明 OAuth 而不用把 Node-only 的登录流程打进初始 bundle（`packages/ai/src/auth/helpers.ts:40`）。

测试用 Node 的模块解析钩子验证了这条约束：

- 导入根入口，不加载任何提供商 SDK；
- 构造全部内置 provider 并调用 `getModels()`，仍不加载 SDK；
- 导入 `compat` 入口，仍不加载 SDK；
- 只有真正流式请求 Anthropic 时，才加载 `@anthropic-ai/sdk`。

见 `packages/ai/test/lazy-module-load.test.ts:59`、`packages/ai/test/lazy-module-load.test.ts:81`。Bedrock 是特殊案例：它的 AWS SDK 通过变量 specifier 动态导入，绕开 bundler 的静态分析；Node 打包场景可以用 `registerLazyBedrockProvider()` 注册字面量 loader，让 bundler 把实现放进 lazy chunk（`packages/ai/src/api/bedrock-converse-stream.lazy.ts:8`、`packages/ai/src/lazy-bedrock-provider.ts:7`）。

懒加载的代价是：

- 第一次请求多一次模块加载延迟；
- setup 错误必须走流协议，而不是同步异常；
- 动态导入的变量 specifier 需要额外的 bundle 配置和测试；
- 直接导入 `api/*` 会立即加载 SDK，适合明确知道自己要什么的场景。

### faux provider 与测试契约

`fauxProvider()` 是一个公开的测试替身，从根入口导出（`packages/ai/src/index.ts:36`）。它用脚本化的 `AssistantMessage` 模拟响应：

```ts
const faux = fauxProvider({ tokenSize: { min: 1, max: 1 } });
faux.setResponses([
  fauxAssistantMessage([
    fauxThinking("think"),
    fauxText("answer"),
    fauxToolCall("echo", { text: "hi" }, { id: "tool-1" }),
  ], { stopReason: "toolUse" }),
]);
```

它的流实现刻意复用真实协议的关键部分：

- 先发 `start`，然后按内容块依次发 `thinking_*`、`text_*`、`toolcall_*`，最后发 `done` 或 `error`；
- 文本/思考按 `tokenSize` 切块，按 `tokensPerSecond` 延时；
- 工具参数用 `ToolCallArgumentsStream` 切块，所以 `toolcall_delta` 拼接起来就是完整 JSON；
- 没有排队响应时返回 `stopReason: "error"` 的 “No more faux responses queued”；
- 响应缺少终止 stop reason 时直接以错误结束；
- 支持在第一个 chunk 前 abort、流中 abort、多工具调用、显式 error/aborted 消息（`packages/ai/src/providers/faux.ts:360`、`packages/ai/src/providers/faux.ts:448`、`packages/ai/src/providers/faux.ts:531`）。

对应的测试固定了这些契约：

- 固定事件顺序：`start, thinking_start, thinking_delta, thinking_end, text_start, text_delta, text_end, toolcall_start, toolcall_delta, toolcall_end, done`；
- 多个工具调用各自有 start/end；
- 显式 error/aborted 消息以 `error` 事件结束；
- 工具参数的 delta 拼接后等于完整 JSON。

见 `packages/ai/test/faux-provider.test.ts:404`、`packages/ai/test/faux-provider.test.ts:433`、`packages/ai/test/faux-provider.test.ts:454`。它说明的契约是“事件协议本身”，而不是“某个厂商的 wire format”。真正的协议解析仍需要各自的适配器测试，例如 Anthropic SSE 解析、OpenAI Responses 的部分 JSON 清理、Bedrock 消息转换等。

### 设计权衡

| 设计 | 收益 | 代价 |
| --- | --- | --- |
| 单个 `Provider` 接口承载 chat/image/classifier | 注册表只有一种对象，`Models` 不需要类型分支 | 可选方法多；运行时用 `assertChatModel()` 等守卫补类型 |
| 统一 `AssistantMessageEvent` | 上层只写一套消费逻辑；UI/agent 不关心厂商 | 厂商独有事件被压平；需要 `rawStopReason`、`diagnostics` 保留诊断信息 |
| 适配器内部处理厂商字段 | `Models` 和 agent 保持简单 | 每个适配器都要重复处理 usage/stop reason/错误；协议变更影响面集中 |
| 静态目录 + 动态刷新 | 同步读取快；启动无网络；可持久化 | 目录可能过期；动态 provider 首次刷新前为空；刷新语义由 provider 自定义 |
| 工具校验放在执行层 | 适配器不需要知道工具语义；校验失败可以作为工具结果回给模型 | 只调用 pi-ai 的脚本不会自动校验参数 |
| 懒加载 API 模块 | 根入口和 `providers/all` 不加载 SDK；按需分包 | 首次请求延迟；错误路径多一层流包装；动态导入需要 bundler 配合 |
| 文本启发式错误分类 | 能覆盖大量厂商原文；无需厂商结构化错误码 | 依赖文案；新 provider 可能需要补正则；可能误判 |

## 代码地图

| 主题 | 文件 | 作用 |
| --- | --- | --- |
| 公开入口 | `packages/ai/src/index.ts` | 核心导出；不含目录、provider 工厂、SDK |
| 模型运行时 | `packages/ai/src/models.ts` | `Models`/`Provider`/`createModels`/`createProvider`、鉴权注入、刷新调度 |
| 类型契约 | `packages/ai/src/types.ts` | `Message`、`AssistantMessage`、事件、`Model`、`Tool`、usage/stopReason |
| 事件流 | `packages/ai/src/utils/event-stream.ts` | `EventStream`、`AssistantMessageEventStream`、`result()`、耗时 |
| 懒加载 | `packages/ai/src/api/lazy.ts` | `lazyStream()`、`lazyApi()`、setup 错误转事件 |
| 目录类型 | `packages/ai/src/model-catalog.ts` | JSON 形状到 `Model<api>` 的类型映射 |
| 目录生成 | `packages/ai/catalog/generate.ts` | 拉取、构建、校验、原子写入、生成 shard/聚合/JSON |
| 目录构建 | `packages/ai/catalog/build.ts` | provider 顺序、compat/families、finalize |
| 持久化 | `packages/ai/src/models-store.ts` | `ModelsStore` 接口与内存实现 |
| 凭据存储 | `packages/ai/src/auth/credential-store.ts` | `CredentialStore` 接口与串行化内存实现 |
| 鉴权解析 | `packages/ai/src/auth/resolve.ts` | 存储/环境优先级、OAuth 刷新锁、错误包装 |
| 身份头 | `packages/ai/src/utils/identity.ts` | `ClientIdentity`、User-Agent、归因头 |
| 消息转换 | `packages/ai/src/api/transform-messages.ts` | thinking/图片/tool id/孤儿工具结果处理 |
| transcript | `packages/ai/src/utils/transcript.ts` | `normalizeContext()`、system 重放、工具状态 |
| 增量 JSON | `packages/ai/src/utils/streaming-json.ts` | `StreamingJsonParser`、`ToolCallArgumentsStream` |
| 参数校验 | `packages/ai/src/utils/validation.ts` | `validateToolArguments()`、pi-schema 编译缓存 |
| strict 采样 | `packages/ai/src/api/constrained-sampling.ts` | JSON Schema/grammar 约束、strict 降级 |
| strict 限制 | `packages/ai/src/api/strict-tool-limits.ts` | Anthropic strict 限制的 session 标记与清理 |
| 重试 | `packages/ai/src/utils/retry.ts` | assistant 重试策略与错误分类 |
| 传输重试 | `packages/ai/src/utils/provider-retry.ts` | SDK 请求级重试、Retry-After、abort |
| 溢出 | `packages/ai/src/utils/overflow.ts` | 上下文溢出检测、可恢复 length |
| 估算 | `packages/ai/src/utils/estimate.ts` | token 估算、上下文用量 |
| telemetry | `packages/ai/src/telemetry.ts` | 请求 span、首 chunk、token/cost 指标 |
| faux | `packages/ai/src/providers/faux.ts` | 测试用流式 provider |
| Anthropic | `packages/ai/src/api/anthropic-messages.ts` | Messages API、thinking、tool_use、OAuth 分支 |
| OpenAI Completions | `packages/ai/src/api/openai-completions.ts` | chat completions、增量工具参数、usage |
| OpenAI Responses | `packages/ai/src/api/openai-responses-shared.ts` | Responses 事件解析、reasoning、tool call |
| Google | `packages/ai/src/api/google-generative-ai.ts` | Gemini 内容转换、thinking、functionCall |
| 内置聚合 | `packages/ai/src/providers/all.ts` | `builtinProviders()`、`builtinModels()`、静态目录读取 |

## 继续阅读

- [pi-ai 协议适配层深挖](./ai-protocols.md)：Anthropic / OpenAI Responses & Codex / Completions / Google / Bedrock 五大协议族的缓存、Thinking 签名与 Strict Tools 降级差异。
- [项目全景与分层](./architecture.md)：pi 各包在整体架构中的位置。
- [Agent 运行时](./agent-core.md)：pi-agent-core 如何消费事件流、执行工具、结束 turn。
- [CLI 与运行模式](./coding-agent.md)：coding-agent 如何构造 `Models`、注入凭据存储和模型目录。
- [工具体系与提示词](./tools.md)：工具定义、校验、执行和结果回传的完整路径。
- [会话、持久化与压缩](./sessions.md)：上下文如何被保存、压缩和恢复，以及 overflow 之后发生什么。
