# pi-ai 协议适配层：五大厂商 API 的差异与陷阱

> 分析基线：pi 1.9.1 · commit 7cf495dd7。本文引用的行号以该提交为准。

[pi-ai](./pi-ai.md) 把所有模型请求收束到 `streamSimple()` 和统一的 `AssistantMessageEvent` 流，但真正承载协议复杂度的，是 `packages/ai/src/api/` 下 20 余个协议适配器。本文横向拆解五大主力协议家族——**Anthropic Messages**、**OpenAI Responses（含 Codex/Azure）**、**OpenAI Completions**、**Google GenAI / Vertex**、**AWS Bedrock Converse**——在系统消息、Prompt Caching、Thinking 与签名回放、Strict Tools 降级、流式 ToolCall JSON 拼装上的真实实现与踩坑点。

## 五大协议家族能力矩阵

| 维度 | Anthropic Messages | OpenAI Responses / Codex | OpenAI Completions | Google GenAI / Vertex | Bedrock Converse |
| --- | --- | --- | --- | --- | --- |
| 核心实现 | `anthropic-messages.ts` | `openai-responses.ts`、`openai-codex-responses.ts`、`openai-responses-shared.ts` | `openai-completions.ts` | `google-generative-ai.ts`、`google-vertex.ts`、`google-shared.ts` | `bedrock-converse-stream.ts` |
| 系统指令形态 | `system` 数组 + 会话中途 `system` 更新块 | `developer`/`system` item（Codex 禁止顶层 `instructions`） | `developer`（仅 OpenAI）或 `system` | `systemInstruction`（折叠到头部） | `system` 块数组（折叠到头部） |
| 缓存机制 | `cache_control` 断点（system/tools/尾消息） | `prompt_cache_key` + `prompt_cache_retention` + 会话亲和头 | 兼容层自动检测 `cacheControlFormat` / `prompt_cache_retention` | 无内建隐式断点（走上下文自身） | `cachePoint` 块（仅部分 Claude 模型支持） |
| Thinking 编码 | `thinking`（带 `signature`）+ `redacted_thinking` | `reasoning` item（`encrypted_content` 存 `thinkingSignature`） | `reasoning_content` / `reasoning` / `reasoning_details` | `thought: true` + `thoughtSignature`（可挂在任意 part） | `reasoningContent`（`reasoningText` + `signature` 或 `redactedContent`） |
| Strict Tools | 支持，超限时按 `sessionId` 降级 | 支持（`strict` 字段 + 语法约束工具） | 默认按 `compat.supportsStrictMode` 门控 | OpenAPI 子集清洗 + `supportsGoogleStrictToolSampling` | 支持，超限时与 Anthropic 共享会话级降级 |
| 传输协议 | Anthropic SDK SSE | OpenAI SDK SSE；Codex 支持 **WebSocket + zstd SSE 降级** | OpenAI SDK SSE | Google GenAI SDK SSE | AWS Smithy EventStream |

## 系统消息、工具声明与 Prompt Caching

`TranscriptContext` 允许在会话中途插入增量 `SystemMessage`（改 sections 或 `toolsAdded`/`toolsRemoved`），但各家后端对“中途变更”和“前缀缓存”的敏感度截然不同。

### Anthropic Messages：多断点缓存与 Message Threads

- **缓存断点放置**：`getCacheControl()` 根据 `cacheRetention`（`none`/`short`/`long`）生成 `{ type: "ephemeral", ttl?: "1h" }`（`packages/ai/src/api/anthropic-messages.ts:83`、`packages/ai/src/api/anthropic-messages.ts:93`）。断点分别打在 `system` 块尾部（`:1381`、`:1388`、`:1397`）、`tools` 最后一个定义（`:1825`）以及转换后消息流的最后一个 user/system 消息块上（`:1682-1703`）。
- **中途 system 与 `tool_use`/`tool_result` 相邻约束**：Anthropic 严格要求 `tool_result` 紧跟 `tool_use`，中间不能夹杂 system 消息；`convertMessages()` 会把夹在中间的 system 更新块延后重排，并在合适位置注入（`packages/ai/src/api/anthropic-messages.ts:1504`、`:1519`）。
- **Message Threads 状态机**：对支持服务端 thread 的 Anthropic 端点，`prepareThreadRequest()` 对 `{ system, tools, thinking, output_config, tool_choice, betas, fallbacks }` 计算前缀哈希（排除 `cache_control`）（`packages/ai/src/api/anthropic-messages.ts:322-344`），匹配则复用 thread 增量续传；一旦出错，由 `getThreadErrorCode()` 区分 thread 失效与业务错误（如 prompt 过长、strict tool 超限），前者降级重传并把该 `sessionId` 置为 `"off"`（`:295`、`:390`、`:402-421`）。

### OpenAI Responses 与 Codex：禁止破坏前缀与 WebSocket 增量会话

- **Leading developer item 而不是顶层 `instructions`**：在 `openai-codex-responses.ts` 中，系统提示词刻意放在输入数组首条 `developer` item 里，而不是顶层 `instructions`——源码明确注释：GPT-6.2+ 会把 `instructions` 追加在 `input` 之后，导致跨轮无法复用前缀缓存（`packages/ai/src/api/openai-codex-responses.ts:574-575`）。
- **`configuration_update` 与 `prompt_cache_key`**：`openai-responses.ts` 固定 `store: false`（`:367`），通过 `clampOpenAIPromptCacheKey(sessionId)` 将缓存键截断到 64 字符（`packages/ai/src/api/openai-prompt-cache.ts:1-3`），并按 `sessionAffinityFormat` 注入 `session-id` / `x-session-id` / `x-client-request-id` 头（`packages/ai/src/api/openai-responses.ts:311-318`）。切换 reasoning effort 时走 `configuration_update` item，而不是直接改动顶层参数导致前缀缓存失效（`packages/ai/src/api/openai-responses-shared.ts:137`、`:306`）。
- **Codex 双传输（WebSocket 优先 → zstd SSE 降级）**：
  - WebSocket 路径使用 `responses_websockets=2026-02-06` beta 头（`packages/ai/src/api/openai-codex-responses.ts:883`），按 `sessionId + accountId` 缓存连接（`:930`、`acquireWebSocket()` `:1173`）。当相邻请求除 `input` 尾部新增外完全一致时，`getCachedWebSocketInputDelta()` 只发送增量 input（`:1458-1480`）。
  - 如果 WebSocket 在首条事件前触发连接上限或建连失败，`recordWebSocketFailure()` 会把该会话加入 `websocketSseFallbackSessions` 并自动回退到 SSE（`:315-386`、`:998-1005`）。
  - SSE 路径在 Node 环境可用 `zlib.zstdCompressSync` 时自动压缩请求体并设置 `content-encoding: zstd`（`:217-227`、`:398-402`）。

### OpenAI Completions：30+ 项 `compat` 矩阵

`openai-completions.ts` 面向的不是单一 OpenAI 端点，而是 OpenRouter、DeepSeek、llama.cpp、vLLM、Groq、Together、z.ai、Vercel Gateway 等数十种 OpenAI 兼容实现。为此它维护了 `detectCompat()` + `getCompat()` 两级自动探测与覆盖表（`packages/ai/src/api/openai-completions.ts:1537`、`:1715-1755`）：

- **`developer` vs `system`**：只有 OpenAI 自身端点默认发 `developer`，其他托管商的 chat template 常拒绝 `developer`，统一回退为 `system`（`:1657-1658`）。
- **`max_tokens` vs `max_completion_tokens`**：按厂商探测，防止老兼容端点报未知字段（`:856-860`、`:1669`）。
- **空内容与顺序约束**：涵盖 `requiresNonNullAssistantContent`、`requiresAssistantAfterToolResult`、`requiresToolResultName`、`requiresToolsWithToolHistory`、`requiresReasoningContentOnAssistantMessages`（强制给无思考的 assistant 补空 `reasoning_content: ""`，`:1398-1402`）以及 `supportsFinishReason`（部分端点流结束不发 `finish_reason`，`:702-711`）。

### Bedrock Converse：模型条件化 `cachePoint`

Bedrock Converse 不是所有模型都接受 `cachePoint`。`supportsPromptCaching()` 按模型与环境判断后，才在 `system` 块（`packages/ai/src/api/bedrock-converse-stream.ts:971-984`）和用户消息尾部（`:1190`）追加 `cachePoint`（`long` 时附带 `ttl: ONE_HOUR`）。

## Thinking、加密签名与回放边界

思考链回放是最容易触发 400 的区域，五大协议的 wire 形态完全不同：

```text
统一内部表示：ThinkingContent { thinking, thinkingSignature?, redacted? }

  ├── Anthropic   -> thinking { thinking, signature } 或 redacted_thinking { data }
  │                  无 signature 时降级为普通 text，防止 400 (anthropic-messages.ts:1606-1626)
  ├── Responses   -> ResponseReasoningItem (JSON 序列化存在 thinkingSignature)
  │                  Azure 缺失 encrypted_content 时从终态 response 回填 (openai-responses-shared.ts:648-662)
  ├── Completions -> reasoning_content / reasoning / reasoning_text (三字段择一去重)
  │                  或结构化 reasoning_details 数组增量合并 (openai-completions.ts:598-638)
  ├── Google      -> thought: true + thoughtSignature (可附着在 text / thinking / functionCall 任意 part)
  │                  空文本若带 thoughtSignature 不可丢弃 (google-shared.ts:289-297)
  └── Bedrock     -> reasoningContent.reasoningText { text, signature? } 或 redactedContent (Uint8Array <-> base64)
                     非支持 signature 模型剥离 signature；无签名退化为 text (bedrock-converse-stream.ts:1091-1127)
```

几个容易踩坑的实现细节：

1. **Anthropic 的 adaptive vs budget-based thinking**：新模型走 `{ type: "adaptive", display }` + `mapThinkingLevelToEffort()`（`packages/ai/src/api/anthropic-messages.ts:1071`、`:1447-1448`），老模型走 `{ type: "enabled", budget_tokens }` 并加 `interleaved-thinking-2025-05-14` beta 头（`:209`、`:1454-1456`）；且启用 thinking 时强制不发送 `temperature`（`:1402-1405`）。
2. **OpenAI Responses 的 `fc_*` 与 `prefix_mismatch` 诊断**：回放 `function_call` 时，只有同源且合法的 `fc_*` ID 才会保留，并补齐 `status` 字段；从 GPT-6.2 起，若前缀被修改导致 OpenAI 移除历史 reasoning，适配器通过 `appendReasoningRemovals()` 将其写入 `output.diagnostics`（忽略正常的 `turn_boundary` 移除）（`packages/ai/src/api/openai-responses-shared.ts:402-415`、`:874-888`）。
3. **Google `thoughtSignature` 的“粘性保留”**：部分 Gemini/Vertex 后端只在某个 part 的第一个流式 delta 上发 `thoughtSignature`，后续 delta 为空；`retainThoughtSignature()` 专门防止空增量覆盖已有签名（`packages/ai/src/api/google-shared.ts:186-194`）。此外，`thoughtSignature` 合法性需经 `isValidThoughtSignature()` 校验且仅限同 provider 同 model 回放（`:202-211`）。
4. **Bedrock 的二进制 `redactedContent` 与 GovCloud 差异**：流式收到的加密推理块是 `Uint8Array` 分片，暂存在流状态 `open.redactedChunks` 中，在块结束时经 `flushRedactedContent()` 编码为 base64 存入 `thinkingSignature`（`packages/ai/src/api/bedrock-converse-stream.ts:724-754`）。GovCloud 端点会拒绝 Claude 的 `thinking.display` 字段，代码显式检测 `isGovCloudBedrockTarget()` 后省略它（`:1311`、`:1349-1352`）。

## Strict Tools 转换、语法约束与会话级降级

工具参数的严格约束采样由共享模块 `constrained-sampling.ts` 与 `strict-tool-limits.ts` 协同实现：

- **Schema 严格化**：`makeStrictJsonSchema()` 递归改写 JSON Schema：清理厂商不支持的关键字（`UNSUPPORTED_STRICT_SCHEMA_KEYS`）、强制 `additionalProperties: false`、补齐 `required` 并将可选属性转为 nullable（`packages/ai/src/api/constrained-sampling.ts:15`、`:56`、`:132`）。
- **三种采样策略**：`resolveJsonSchemaStrictSampling()` 区分 `strict: true`（必须严格）、`strict: "prefer"`（优先严格，可降级）与 `false`（`:251`）；OpenAI Responses 与部分 Completions 还支持 `resolveGrammarConstrainedSampling()` 自定义语法工具，通过 `GrammarToolInputJsonBuffer` 把原始文本流包装成 JSON delta 发给上层（`:169-222`、`:277`）。
- **Google OpenAPI 清洗**：Gemini/Vertex 不接受完整 JSON Schema，`sanitizeForOpenApi()` 与 `rewriteConstAsEnum()` 负责剥离不兼容关键字并将 `const` 改写为单值 `enum`（`packages/ai/src/api/google-shared.ts:414`、`:460`）。
- **Anthropic / Bedrock 的自动降级闭环**：当请求里包含 `strict: "prefer"` 工具并触发厂商的 strict schema 复杂度上限错误（`isStrictToolLimitErrorMessage()`，`packages/ai/src/api/strict-tool-limits.ts:7-14`）时，适配器不会直接失败，而是：
  1. 调用 `markStrictToolLimitsExceeded(sessionId)` 将当前会话记入有界集合（上限 10,000 个会话，`:24-34`）；
  2. 立刻用非 strict 参数重发本次请求，并在 `output.diagnostics` 中记录 `anthropic_strict_tools_fallback` / `bedrock_strict_tools_fallback`（`packages/ai/src/api/anthropic-messages.ts:821-824`、`packages/ai/src/api/bedrock-converse-stream.ts:338-341`）；
  3. 同一会话后续请求自动跳过 strict，避免每轮都先吃一次 400。

## 流式 JSON 解析与断流保护

所有协议适配器收到 toolCall 的参数片段后，并不在流结束时才 `JSON.parse`，也不在每个 delta 上重跑全量解析，而是统一交给 `ToolCallArgumentsStream` / `StreamingJsonParser`（`packages/ai/src/utils/streaming-json.ts:109`、`:452`）：

- **增量状态机 + 预算护栏**：每次 `append()` 有独立的步数预算（`CREDIT_PER_APPEND = 256`、`CREDIT_PER_CHARACTER = 8`）和最大深度限制（`MAX_REPORTED_DEPTH = 32`），避免畸形或超大片段在流式阶段拖死事件循环（`:89-96`）。
- **Best-effort salvage**：流式过程中就能产出可读的部分对象供 TUI 实时渲染；如果模型在 `stopReason === "length"` 处截断，解析器会标记 `argumentsError`，交由 [pi-agent-core](./agent-core.md) 统一拒绝执行并要求模型重发。

## 设计权衡

1. **按协议族而非按厂商拆文件**：OpenRouter、DeepSeek、vLLM、llama.cpp 全部走 `openai-completions.ts` + `compat` 探测，代码复用极高；代价是 `openai-completions.ts` 膨胀到 1757 行，任何一家兼容端点的小怪癖（如重复返回 `reasoning` 和 `reasoning_content`）都必须通过 `compat` 字段隔离。
2. **签名与加密推理全部复用 `thinkingSignature` / `textSignature` / `thoughtSignature`**：避免在通用 `AssistantMessage` 类型里塞入厂商私有字段；代价是字段实际载荷因协议而异（Anthropic 是签名字符串、Responses 是整个 JSON 序列化的 reasoning item、Bedrock 是 base64 加密字节），跨模型时只能由 `transformMessages()` 统一丢弃。
3. **Strict 工具降级按 `sessionId` 记忆而非全局关闭**：只影响工具集过大的会话，不影响其他会话的严格校验；代价是内存里需要维护一个 10,000 条上限的进程内 Set，多进程部署时每个进程各自降级一次。

## 代码地图

| 文件 | 职责 |
| --- | --- |
| `packages/ai/src/api/anthropic-messages.ts` | Anthropic Messages 适配器、缓存断点、Message Threads、adaptive/budget thinking |
| `packages/ai/src/api/openai-responses.ts` | OpenAI Responses 适配器、session 亲和头、prompt cache 选项 |
| `packages/ai/src/api/openai-codex-responses.ts` | Codex 专用适配器、WebSocket 连接池与增量 input、zstd SSE 降级 |
| `packages/ai/src/api/openai-responses-shared.ts` | Responses/Codex/Azure 共享的消息转换、流处理、Azure encrypted_content 回填 |
| `packages/ai/src/api/openai-completions.ts` | OpenAI Completions 适配器与 30+ 项 `compat` 自动探测矩阵 |
| `packages/ai/src/api/google-shared.ts` | Gemini / Vertex 共享的 `thoughtSignature` 粘性保留、OpenAPI schema 清洗 |
| `packages/ai/src/api/bedrock-converse-stream.ts` | AWS Bedrock Converse EventStream、base64 redactedContent、GovCloud 兼容 |
| `packages/ai/src/api/constrained-sampling.ts` | Strict JSON Schema 改写与 grammar 约束采样 |
| `packages/ai/src/api/strict-tool-limits.ts` | Strict 工具超限识别与按 `sessionId` 自动降级状态 |
| `packages/ai/src/utils/streaming-json.ts` | 有预算护栏的增量 JSON 状态机与 `ToolCallArgumentsStream` |

## 继续阅读

- 回到上层抽象与重试/溢出边界：[pi-ai：统一模型访问层](./pi-ai.md)
- 看工具参数如何进入执行循环：[pi-agent-core](./agent-core.md)
