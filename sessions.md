# 会话、持久化与上下文压缩

> 分析基线：pi 1.6.1，git commit `ef17a41ad`。源码引用均以仓库根目录为基准；`packages/coding-agent/docs/` 下的用户文档只用于定位主题，结论以源码为准。

会话不是一段不断被改写的聊天记录，而是一棵只追加的条目树。磁盘上保存的是原始事件：消息、模型切换、用量、压缩、分支摘要、标签和扩展数据。发给模型的上下文不落盘，而是在每次请求前从当前叶子回溯、选择最新的压缩边界、应用 `context_edit`，再映射成 `AgentMessage`。理解这条链路，才能解释为什么压缩掉历史不会丢计费、为什么压缩后仍能回到压缩前的分支，以及为什么恢复会话时模型和 thinking level 能一起回来。

核心结论：

- 一个 session 文件由一行 header 和若干行 entry 组成；entry 通过 `id`/`parentId` 组成树，叶子指针不单独持久化，加载时就是文件里最后一个 entry。
- LLM 上下文由 `buildSessionPath` → `buildContextEntries` → `buildSessionProjection` 现算；压缩和 `context_edit` 都只影响这条投影，不修改原始 entry。
- 压缩是一次新的 `compaction` entry，携带 `firstKeptEntryId` 和可选的 `systemMessage` 检查点；摘要本身在上下文里表现为一条 user 角色消息。
- 分支摘要与压缩解决的不是同一个问题：压缩裁剪当前路径的前缀，分支摘要把被放弃路径的内容带到新分支。
- 会话文件没有锁、没有 fsync、没有校验和；写入失败只回滚内存，迁移会用 `w` 重写整个文件。这些是崩溃和并发场景下最重要的边界。
- 计费和统计遍历全部 entry，包括已经被压缩掉的历史；上下文使用量则只反映当前投影。

## 追加式会话文件与树结构

### 文件位置、文件名与 ID

默认目录由 cwd 编码而来：去掉开头的路径分隔符，把 `/`、`\`、`:` 替换成 `-`，再包在 `--` 之间，放在 `<agentDir>/sessions/` 下（`packages/coding-agent/src/core/session-manager.ts:592-605`）。`agentDir` 默认是 `~/.pi/agent`，可由 `PI_CODING_AGENT_DIR` 覆盖（`packages/coding-agent/src/config.ts:630-636`）；session 根目录则是 `getSessionsDir()`（`packages/coding-agent/src/config.ts:674-676`）。`--session-dir`、`PI_CODING_AGENT_SESSION_DIR` 和 settings 中的 `sessionDir` 可以整体替换这个位置，CLI 参数优先级最高（`packages/coding-agent/src/main.ts:737-741`）。

默认文件名是 `<ISO 时间戳>_<session-id>.jsonl`，其中时间戳里的 `:` 和 `.` 被替换成 `-`（`packages/coding-agent/src/core/session-manager.ts:1091-1092`）。session id 默认是 UUIDv7；调用方可以通过 SDK 或 `--session-id` 指定，但必须满足“首尾字母数字、中间只允许字母数字、`.`、`_`、`-`”的规则（`packages/coding-agent/src/core/session-manager.ts:264-274`）。entry id 是 8 位十六进制，冲突时最多重试 100 次，仍冲突则退回完整 UUID（`packages/coding-agent/src/core/session-manager.ts:276-284`）。

文件不是创建 session 时立刻出现的。`newSession()` 只在内存里生成 header，并记录目标路径（`packages/coding-agent/src/core/session-manager.ts:1069-1095`）；真正写盘发生在 `_persist()`：只有出现 user 或 assistant 消息后，才用 `openSync(..., "wx")` 一次性写出 header 和此前的设置条目，之后改为 `appendFileSync` 追加（`packages/coding-agent/src/core/session-manager.ts:1178-1201`）。这样“打开 pi、设置模型、退出”不会留下空文件；从 user 消息开始写，也保证第一轮回复没完成时提示词已经落盘。

### Header 与版本

```ts
interface SessionHeader {
  type: "session";
  version?: number; // v1 没有这个字段
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}
```

定义在 `packages/coding-agent/src/core/session-manager.ts:43-50`。`CURRENT_SESSION_VERSION` 当前为 3（同文件 `:41`）。版本语义是：

| 版本 | 数据结构 | 迁移动作 |
| --- | --- | --- |
| v1 | 线性 entry 列表，没有 `id`/`parentId` | 按文件顺序补 id 和父链；把 `firstKeptEntryIndex` 换成 `firstKeptEntryId` |
| v2 | `id`/`parentId` 树 | 把 `hookMessage` 角色改名为 `custom` |
| v3 | 当前格式 | 无 |

迁移函数是 `migrateV1ToV2`、`migrateV2ToV3` 和总入口 `migrateToCurrentVersion`（`packages/coding-agent/src/core/session-manager.ts:286-352`）。header 没有 `version` 时按 1 处理；迁移会原地修改 entry，加载后由 `_rewriteFile()` 用 `w` 重写整个文件（`packages/coding-agent/src/core/session-manager.ts:1097-1113`）。

### Entry 类型

所有 entry 共享 `SessionEntryBase`：`type`、`id`、`parentId`、`timestamp`（`packages/coding-agent/src/core/session-manager.ts:57-62`）。`SessionEntry` 是 11 种类型的联合（同文件 `:182-194`）。关键区别是“是否参与 LLM 上下文”：

| `type` | 主要字段 | 参与上下文 | 作用 |
| --- | --- | --- | --- |
| `message` | `message: AgentMessage` | 是 | 普通消息；system 消息还承载提示词分区和工具声明 |
| `thinking_level_change` | `thinkingLevel` | 否 | 记录 thinking level，供恢复 |
| `model_change` | `provider`、`modelId` | 否 | 记录模型选择，供恢复 |
| `usage` | `kind`、`provider`、`model`、`usage`、`note?` | 否 | 模型归因用量，如 `cache_warm` |
| `compaction` | `summary`、`firstKeptEntryId`、`tokensBefore`、`details?`、`usage?`、`fromHook?`、`systemMessage?` | 是 | 压缩检查点 |
| `branch_summary` | `fromId`、`summary`、`details?`、`usage?`、`fromHook?` | 是 | 被放弃分支的摘要 |
| `custom` | `customType`、`data?` | 否 | 扩展状态 |
| `custom_message` | `customType`、`content`、`display`、`details?` | 是 | 扩展注入的消息 |
| `context_edit` | `targetId`、`replacement` | 间接 | 改写目标 entry 对上下文的贡献 |
| `label` | `targetId`、`label` | 否 | 用户书签 |
| `session_info` | `name?` | 否 | 会话显示名 |

类型定义与字段来源分别在 `packages/coding-agent/src/core/session-manager.ts:64-180`；`usage` 不参与上下文但计入统计，`custom` 只给扩展读回状态，`label` 和 `session_info` 只影响 UI 与选择器。`getUsageCostBreakdown()` 会把 assistant、`usage`、toolResult 的 usage、compaction/branch summary 的 usage 分到不同 key（模型名或 `Tools/summaries`）（`packages/coding-agent/src/core/usage-totals.ts:63-99`）；`getSessionStats()` 则遍历全部 entry，包括压缩掉的历史（`packages/coding-agent/src/core/agent-session.ts:4359-4395`）。

### 一段 JSONL

下面是一段结构完整的示例（ID 缩短，时间戳和 usage 数值简化）。每一行都是一个独立 JSON 对象，字段名与源码一致：

```json
{"type":"session","version":3,"id":"0199a5f0-7c3a-7d2e-9b1a-2f6d8c4e0a11","timestamp":"2026-11-27T00:00:00.000Z","cwd":"/Users/me/project"}
{"type":"message","id":"a1b2c3d4","parentId":null,"timestamp":"2026-11-27T00:00:00.100Z","message":{"role":"system","content":"","sections":{"preamble":"You are a coding assistant."},"toolsAdded":[{"name":"read","description":"Read a file","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}],"timestamp":1764201600100}}
{"type":"message","id":"b2c3d4e5","parentId":"a1b2c3d4","timestamp":"2026-11-27T00:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"Fix the login bug"}],"timestamp":1764201601000}}
{"type":"message","id":"c3d4e5f6","parentId":"b2c3d4e5","timestamp":"2026-11-27T00:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"I will inspect it."},{"type":"toolCall","id":"call_1","name":"read","arguments":{"path":"src/login.ts"}}],"api":"anthropic-messages","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input":1200,"output":80,"cacheRead":0,"cacheWrite":0,"totalTokens":1280,"cost":{"input":0.0036,"output":0.0012,"cacheRead":0,"cacheWrite":0,"total":0.0048}},"stopReason":"toolUse","timestamp":1764201602000}}
{"type":"message","id":"d4e5f6a7","parentId":"c3d4e5f6","timestamp":"2026-11-27T00:00:03.000Z","message":{"role":"toolResult","toolCallId":"call_1","toolName":"read","content":[{"type":"text","text":"export function login() {}"}],"isError":false,"timestamp":1764201603000}}
{"type":"model_change","id":"e5f6a7b8","parentId":"d4e5f6a7","timestamp":"2026-11-27T00:00:04.000Z","provider":"anthropic","modelId":"claude-opus-4-5"}
{"type":"thinking_level_change","id":"f6a7b8c9","parentId":"e5f6a7b8","timestamp":"2026-11-27T00:00:05.000Z","thinkingLevel":"high"}
{"type":"usage","id":"a7b8c9d0","parentId":"f6a7b8c9","timestamp":"2026-11-27T00:00:06.000Z","kind":"cache_warm","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input":0,"output":0,"cacheRead":50000,"cacheWrite":0,"totalTokens":50000,"cost":{"input":0,"output":0,"cacheRead":0.015,"cacheWrite":0,"total":0.015}}}
{"type":"compaction","id":"b8c9d0e1","parentId":"a7b8c9d0","timestamp":"2026-11-27T00:10:00.000Z","summary":"## Goal\nFix the login bug.\n\n## Progress\n### Done\n- [x] Located login.ts","firstKeptEntryId":"b2c3d4e5","tokensBefore":48000,"details":{"readFiles":["src/login.ts"],"modifiedFiles":[]},"systemMessage":{"role":"system","content":"","sections":{"preamble":"You are a coding assistant."},"timestamp":1764202200000}}
{"type":"context_edit","id":"c9d0e1f2","parentId":"b8c9d0e1","timestamp":"2026-11-27T00:11:00.000Z","targetId":"b2c3d4e5","replacement":{"content":"Fix the login bug; keep the public API unchanged."}}
{"type":"label","id":"d0e1f2a3","parentId":"c9d0e1f2","timestamp":"2026-11-27T00:12:00.000Z","targetId":"c3d4e5f6","label":"inspection"}
{"type":"session_info","id":"e1f2a3b4","parentId":"d0e1f2a3","timestamp":"2026-11-27T00:13:00.000Z","name":"Login fix"}
```

分支摘要和扩展条目可以是同一文件中的其他分支或后续节点：

```json
{"type":"branch_summary","id":"f2a3b4c5","parentId":"b2c3d4e5","timestamp":"2026-11-27T00:20:00.000Z","fromId":"e1f2a3b4","summary":"The user explored a different conversation branch before returning here.\n\n## Goal\nTry an alternative approach.","details":{"readFiles":[],"modifiedFiles":["src/login.ts"]}}
{"type":"custom","id":"a3b4c5d6","parentId":"f2a3b4c5","timestamp":"2026-11-27T00:21:00.000Z","customType":"my-extension","data":{"count":2}}
{"type":"custom_message","id":"b4c5d6e7","parentId":"a3b4c5d6","timestamp":"2026-11-27T00:22:00.000Z","customType":"my-extension","content":"Injected context","display":false}
```

注意 `compaction` 的 `firstKeptEntryId` 是 `b2c3d4e5`：压缩条目在追加时位于当时的链尾，但保留范围从更早的 user 消息开始；`context_edit` 又以同一个 user 消息为目标，所以它是“压缩后对保留条目的再次编辑”。`branch_summary` 的 `parentId` 是分叉点，`fromId` 是被放弃路径原来的叶子。两段示例的完整字段定义见 `packages/coding-agent/src/core/session-manager.ts:91-180`。

### parentId 树与叶子

树形关系只有一条规则：非空 `parentId` 指向父 entry；`parentId: null` 是根。第一个 entry 初始为根；`branch()` 只移动叶子指针，不复制或删除已有 entry（`packages/coding-agent/src/core/session-manager.ts:1601-1606`）；`resetLeaf()` 把叶子设为 `null`，下一次追加会创建新的根（同文件 `:1613-1615`）。`getTree()` 把孤儿（父 id 找不到）也当作根返回，并按时间戳排序子节点（`packages/coding-agent/src/core/session-manager.ts:1551-1589`）。

```text
system(a1) ── user(b2) ── assistant(c3) ── toolResult(d4) ── modelChange(e5)
                  │                                                    │
                  │                                                    ├─ thinking(f6) ── usage(a7) ── compaction(b8)
                  │                                                    │                                  └─ contextEdit(c9) ── label(d0) ── sessionInfo(e1)
                  │                                                    │                                                                    └─ 主链尾
                  └─ branchSummary(f2) ── custom(a3) ── customMessage(b4)
                                                                   └─ 文件末行（示例第二段的叶子）
```

`b8` 的 `firstKeptEntryId` 指回 `b2`；`f2` 的 `parentId` 是 `b2`，`fromId` 是旧叶 `e1`。图里只保留与压缩、编辑和分叉有关的条目；`f2` 是导航回 `b2` 后追加的摘要，所以它不在主链上。

叶子没有单独的持久化字段。`_buildIndex()` 按文件顺序遍历 entry，最后一条就是 `leafId`（`packages/coding-agent/src/core/session-manager.ts:1115-1134`）。因此“在 /tree 里选中一个节点但没有追加任何 entry 就退出”不会保存这次导航；恢复后仍回到文件最后一行。只有追加新的 entry（消息、摘要、标签、usage、模型/thinking 设置等）后，位置才会以新 entry 的形式固定下来。

## 从树到上下文：投影与回溯

### 索引、导航与标签

`SessionManager` 在内存里维护 `fileEntries`、`byId`、`labelsById`、`labelTimestampsById` 和 `leafId`（`packages/coding-agent/src/core/session-manager.ts:999-1010`）。`_buildIndex()` 重建这些索引，标签按出现顺序覆盖：最后一次 `label` entry 决定目标 entry 的标签，`label: undefined` 表示清除（`packages/coding-agent/src/core/session-manager.ts:1124-1132`）。`getChildren(parentId)` 直接扫描 `byId.values()`，复杂度是 O(n)，没有子节点索引（同文件 `:1441-1449`）。

`getBranch(fromId?)` 从指定 entry 或当前叶子沿 `parentId` 一路向根走，最后反转成根到叶的顺序（`packages/coding-agent/src/core/session-manager.ts:1491-1501`）。所有“当前上下文”的计算都从这条路径开始。`getTree()` 则返回完整的防御性副本，适合 UI 渲染；`getLeafId()`、`getLeafEntry()` 只是读取叶子指针（同文件 `:1426-1436`）。

标签和 `session_info` 都是 entry，因此也占树节点并可能成为后续 entry 的父节点。`appendLabelChange()` 会校验目标存在，然后追加一条 label entry（`packages/coding-agent/src/core/session-manager.ts:1463-1484`）；`getSessionName()` 反向扫描全部 `fileEntries`，取最后一条 `session_info` 的名字；空名字表示显式清除，不会再向前回退（同文件 `:1340-1351`）。会话名是文件级而不是分支级的：即使最后一条 `session_info` 在另一条分支上，名称仍然生效。

### buildContextEntries：压缩感知的路径

`buildSessionPath()` 负责纯树回溯（`packages/coding-agent/src/core/session-manager.ts:390-416`），`buildContextEntries()` 在此基础上处理压缩（同文件 `:476-514`）：

1. 从叶子向根收集完整路径，找到路径上最后一个 `compaction`（`getLatestCompactionEntry` 也做同样的反向查找，`:372-379`）。
2. 如果没有压缩，直接返回整条路径。
3. 如果有压缩，结果以该压缩 entry 开头；然后在压缩 entry 之前的历史中，从 `firstKeptEntryId` 对应的 entry 开始，逐个加入非 system entry，直到压缩 entry 前一条。
4. 压缩 entry 之后的所有 entry 原样加入。

关键点是“压缩条目自己也在路径上”。`firstKeptEntryId` 指向的 entry 可能比压缩条目早很多；只有该 id 在路径上被找到，`foundFirstKept` 才会变真。如果 id 找不到（旧数据、目标不在当前路径、或故意指向自己），保留范围为空，效果等同于 retain-none。`appendCompaction` 在 `firstKeptEntryId` 传 `null` 时把自己的 id 写进去（`packages/coding-agent/src/core/session-manager.ts:1283-1309`），因此“保留零条”不需要特殊分支。

被保留范围内的 system 消息会被跳过（`packages/coding-agent/src/core/session-manager.ts:506`）。原因是压缩条目已经携带 `systemMessage` 检查点，旧 system 消息里的提示词分区和工具声明会被折叠进检查点；保留范围内的普通消息仍然按原顺序进入上下文。压缩之后的 system 消息不会被跳过，因为它们是在检查点之后对提示词/工具的增量补丁。

一个路径上可能出现多个 compaction。`buildContextEntries()` 只取最后一个作为边界，但旧 compaction 的原始 id 可能落在新压缩的保留范围内，于是旧 compaction entry 也会出现在结果里。`buildSessionProjection()` 对“位置大于 0 的 compaction”显式返回空消息，只让最新的压缩贡献检查点和摘要（`packages/coding-agent/src/core/session-manager.ts:546-576`）。

### buildSessionProjection：编辑、模型与 thinking

`buildSessionProjection()` 是最终投影（`packages/coding-agent/src/core/session-manager.ts:546-576`）：

```ts
const path = buildSessionPath(entries, leafId, byId);
const { thinkingLevel, model } = getSessionContextSettings(path);
const contextEntries = buildContextEntries(entries, leafId, byId);
const edits = new Map<string, ContextEditEntry>();
for (const entry of contextEntries) {
  if (entry.type === "context_edit") edits.set(entry.targetId, entry);
}
```

它返回 `entries`（每个源 entry 和它产生的消息）、扁平的 `messages`、`thinkingLevel` 和 `model`。`getSessionContextSettings()` 遍历的是完整路径而不是压缩后的 `contextEntries`（`packages/coding-agent/src/core/session-manager.ts:418-433`），因此即使模型切换发生在压缩边界之前，恢复时仍能读到最新的 `model_change` 或 assistant 消息里的模型。`buildSessionContext()` 只是把投影拆成 `{ messages, thinkingLevel, model }`（同文件 `:579-586`）。

`context_edit` 由 `appendContextEdit()` 追加（`packages/coding-agent/src/core/session-manager.ts:1382-1420`），约束比普通消息严格：

- `replacement` 必须是 `null` 或含 `content` 的对象；`null` 表示从模型上下文里省略目标。
- 目标必须存在，并且位于当前活动分支上（`this.getBranch().some(...)`）。
- 目标只能是 user/assistant/toolResult 消息或 `custom_message`；system、compaction、branch_summary 等不能直接编辑。
- assistant 和 toolResult 的字符串替换会被规范化为一个 text block，因为这两个角色的 content 必须是数组。

投影时，`projectContextEntry()` 先调用 `sessionEntryToContextMessages()`，再根据 `replacement` 处理（`packages/coding-agent/src/core/session-manager.ts:522-543`）：`null` 返回空数组；非空时只替换消息的 `content`，保留原消息的 `role`、`provider`、`model`、`usage`、`timestamp` 等元数据。同一个目标被多次编辑时，`edits` Map 的插入顺序决定后写入的 edit 覆盖先写入的 edit（同文件 `:554-557`）。由于 `edits` 只从 `contextEntries` 收集，压缩边界之前且不在保留范围内的 edit 不会参与投影；它的效果要么已经被压缩摘要吸收，要么随被省略的历史一起消失。落在 `firstKeptEntryId` 之后的 edit 仍在保留范围内，会继续生效。反过来，即使 edit 本身位于压缩之后，只要目标 entry 已被压缩掉、不在 `contextEntries` 里，它也不会进入投影。

`context_edit` 也是溢出恢复的实现基础。`_omitRecoveryAttempt()` 会把失败的 assistant 消息及配对的 toolResult 逐个用 `appendContextEdit(targetId, null)` 省略（`packages/coding-agent/src/core/agent-session.ts:1313-1340`），这样原始失败记录还留在文件里，但下一次请求不会再看到不完整的 tool call/tool result 对。

### entry 到 AgentMessage 的映射

`sessionEntryToContextMessages()` 是唯一的 entry → 消息映射入口（`packages/coding-agent/src/core/session-manager.ts:439-466`）：

| entry | 产生的消息 | 说明 |
| --- | --- | --- |
| `message` | 原 `AgentMessage` | 旧数据中 `content` 为 null 时按角色补 `""` 或 `[]` |
| `custom_message` | `CustomMessage`（role `custom`） | `content`、`display`、`details` 原样带入 |
| `branch_summary` | `BranchSummaryMessage`（role `branchSummary`） | 仅当 `summary` 非空 |
| `compaction` | `systemMessage`（若有）+ `CompactionSummaryMessage` | 检查点在前，摘要在后 |
| 其他 | 无 | usage、model、thinking、label、session_info、custom、context_edit 自身不产生消息 |

`convertToLlm()` 再把 coding-agent 的自定义角色转成 provider 能接受的 `Message`（`packages/coding-agent/src/core/messages.ts:157-205`）：

- `bashExecution` → user 文本；`excludeFromContext` 为真时直接丢弃。`bashExecutionToText()` 会带上命令、输出、退出码、取消和截断信息（同文件 `:84-107`）。
- `custom` → user 文本；字符串内容转成一个 text block。`display` 只影响 TUI 渲染，`display: false` 的 `custom_message` 仍然会进入模型请求。
- `branchSummary` → user 文本，外层加 `<summary>` 标签和“来自另一个分支”的前缀。
- `compactionSummary` → user 文本，外层加“之前的历史已压缩”的前缀。
- `system`、`user`、`assistant`、`toolResult` 原样通过。

system 消息不是普通对话。`getCurrentSystemMessage()` 会把所有 system 消息重放成一条：后出现的 `content` 追加，`sections` 按名字覆盖（`null` 删除），`toolsAdded`/`toolsRemoved` 依次增删（`packages/ai/src/utils/transcript.ts:58-96`）。`appendCompaction()` 在写压缩条目时用这个函数生成完整的 `systemMessage`（`packages/coding-agent/src/core/session-manager.ts:1292-1305`），于是被保留范围跳过的旧 system 消息仍然能以检查点的形式活在后续上下文里。

整体链路可以压缩成：

```text
JSONL entries
   │  buildSessionPath（从 leaf 回溯，返回 root → leaf）
   ▼
active path
   │  buildContextEntries（取最新 compaction，切掉被摘要前缀）
   ▼
context entries
   │  buildSessionProjection（应用 context_edit，收集 model/thinking）
   ▼
AgentMessage[] ── convertToLlm ──► provider messages
```

## 压缩：触发、切分、摘要与重建

### 触发条件与阈值

压缩配置有三项：`enabled`、`reserveTokens`、`keepRecentTokens`，默认分别是 `true`、16384、20000（`packages/coding-agent/src/core/compaction/compaction.ts:120-130`；`packages/coding-agent/src/core/settings-defaults.ts:9-14`）。`settings-manager` 支持按 `provider/modelId` 覆盖两个 token 值，解析顺序是模型覆盖 → 普通设置 → 内置默认（`packages/coding-agent/src/core/settings-manager.ts:899-916`）。

阈值判断只有一个不等式：

```ts
contextTokens > contextWindow - reserveTokens
```

`shouldCompact()` 在 `settings.enabled` 为假时直接返回 false（`packages/coding-agent/src/core/compaction/compaction.ts:267-270`）。`enabled` 是全局开关：关闭后 `_checkCompaction()` 在入口就返回 false，阈值和溢出自动压缩都不触发，但手动 `AgentSession.compact()` 仍然可用（`packages/coding-agent/src/core/agent-session.ts:3121-3123`）。真正触发的路径有三类，其中两类是自动：

| 路径 | 入口 | 行为 |
| --- | --- | --- |
| 阈值 | `_checkCompaction()` 的 case 3 | 当前上下文超过阈值；压缩后不重试已完成的回复 |
| 溢出 | `_checkCompaction()` 的 case 1/2 | provider 报 context overflow，或可恢复的 `length`；最多一次 compact-and-retry |
| 手动 | `AgentSession.compact()` | `/compact`、RPC、扩展；先 abort 当前操作，忽略阈值，但要求 `prepareCompaction()` 有内容 |

手动入口不会重试被中断的回合；阈值压缩也不重试已完成的回复；只有溢出路径可能 compact-and-retry。

自动检查发生在三个位置：`_prepareRun()` 在用户提交前检查上一条 assistant（`packages/coding-agent/src/core/agent-session.ts:2011-2016`）；多轮工具执行期间的 `prepareNextTurnWithContext` 在下一个 assistant 响应前检查（同文件 `:970`，由 `_compactBeforeNextAssistantResponse()` 调用 `_runAutoCompaction("threshold", false)`，`:841-850`）；`_handlePostAgentRun()` 在 run 结束后检查（同文件 `:2064-2094`）。`_checkCompaction()` 会跳过 aborted 消息、跳过早于最新压缩的 assistant 消息，并区分“同模型”的溢出，避免换到大上下文模型后仍用小模型的溢出错误触发压缩（`packages/coding-agent/src/core/agent-session.ts:3121-3258`）。

溢出路径有一个额外的“一次尝试”约束：`_overflowRecoveryAttempted` 在每次新 user 消息开始时重置；如果已经尝试过仍溢出，会发出 `compaction_end` 错误并停止，而不是无限压缩（`packages/coding-agent/src/core/agent-session.ts:3186-3216`）。失败尝试会先通过 `_omitRecoveryAttempt()` 从投影里省略，再进入压缩。

### token 估算：先信 usage，再补尾部

压缩和上下文显示共用一套估算（`packages/coding-agent/src/core/compaction/compaction.ts:136-262`）：

- 单条消息按 `chars / 4` 向上取整；图片按固定 4800 字符估算；system 消息额外计算 `sections` 和 `toolsAdded` 的 JSON 长度；被 `!!` 排除的 bash 输出计 0（同文件 `:276-351`）。
- `calculateContextTokens(usage)` 优先用 provider 的 `totalTokens`，否则把 input/output/cacheRead/cacheWrite 相加（同文件 `:140-142`）。
- `estimateContextTokens(messages)` 找到最后一条“有效 assistant usage”（跳过 aborted、error 和全零 usage），用它的总量作为锚点，只估算锚点之后的消息（同文件 `:184-224`）。
- `estimateProjectedContextTokens(projection, branchEntries)` 如果最后一条 usage 所在的 entry 不晚于最新的 `context_edit` 或 `compaction`，就不信任旧 usage，改为从当前 system 消息和全部非 system 消息重新估算（同文件 `:226-262`）。原因是 usage 记录的是编辑/压缩之前的请求规模，不能代表现在的投影。

这解释了为什么压缩后上下文百分比会暂时变成未知：`getContextUsage()` 在存在最新压缩、但压缩之后还没有有效 assistant usage 时返回 `{ tokens: null, percent: null }`（`packages/coding-agent/src/core/agent-session.ts:4417-4460`）。下一条真实响应带回 usage 后，显示才恢复。

估算器与真实 usage 的偏差通过两种方式收敛：有 usage 时以 usage 为锚点，只估算新增消息；没有可用 usage 时才全量按字符估算。字符估算被注释明确为“保守、倾向于高估”（`packages/coding-agent/src/core/compaction/compaction.ts:294-297`），而阈值判断在 `contextWindow - reserveTokens` 处触发，默认留出了 16384 token 的余量；它不会事后校正历史 usage，也不会把估算值写回 session，估算只影响触发判断和展示。由于只按字符数计算、不区分语言和 tokenizer，CJK 文本或高 token 密度的内容仍可能让估算偏低。

### 切分点：从新到旧累计

`prepareCompaction()` 接收当前路径，先用 `buildSessionProjection(pathEntries)` 得到规范投影，再从投影条目里找“最新一个仍产生消息的 compaction”作为上一轮摘要和边界起点（`packages/coding-agent/src/core/compaction/compaction.ts:861-887`）。如果没有上一轮压缩，边界从 0 开始；如果有，边界从该 compaction 之后开始，于是上一轮保留下来的尾部会参与下一轮摘要，而更早的历史不会重复摘要。

切分算法在 `findProjectedCutPoint()` 中（`packages/coding-agent/src/core/compaction/compaction.ts:791-859`），逻辑与公开的 `findCutPoint()` 一致（同文件 `:448-503`）：

1. 在 `[startIndex, endIndex)` 内收集合法切分点。合法消息角色是 user、assistant、bashExecution、custom、branchSummary、compactionSummary（compaction entry 本身不作为切分点）；**toolResult 永远不是切分点**，因为它必须紧跟对应的 tool call（同文件 `:353-408`）。
2. 从最新一条向前累计每条 entry 投影出的消息 token；累计值达到 `keepRecentTokens` 时，选“位于当前索引或之后”的最近合法切分点。这样即使尾部 tool result 自己就超预算，也会保留它前面的 assistant tool call，而不是退回到整段开头（同文件 `:464-480`）。
3. 从切分点向前扫描，把紧邻的、不产生上下文消息的元数据 entry 一并纳入保留范围；遇到 compaction 或产生消息的 entry 就停（同文件 `:483-491`）。
4. 判断切分点是不是“轮次起点”。user、bashExecution、custom、branchSummary、compactionSummary 算轮次起点；assistant 不算。若切在 assistant 上，就继续向前找本轮 user 消息，标记 `isSplitTurn`（同文件 `:368-421`）。

`findProjectedCutPoint()` 还多处理了一种恢复场景：如果超预算的尾部只包含“被省略的 assistant 尝试”和上下文不可见的元数据，且没有对候选输入的外部替换，则切分点向前推进一位，让这段失败尝试进入摘要而不是留在保留区（`packages/coding-agent/src/core/compaction/compaction.ts:820-845`）。这是 `context_edit` 省略机制和压缩切分之间的配合，避免恢复留下的空壳占住预算。

切分结果写入 `CutPointResult`：`firstKeptEntryIndex` 是保留区第一条，`turnStartIndex` 是分裂轮次的起点，`isSplitTurn` 表示是否切在轮次中间（同文件 `:423-430`）。`prepareCompaction()` 随后把要摘要的消息分成两段（同文件 `:889-901`）：

- `messagesToSummarize`：边界起点到 `historyEnd`（分裂时是 `turnStartIndex`，否则是 `firstKeptEntryIndex`）。
- `turnPrefixMessages`：分裂时从 `turnStartIndex` 到 `firstKeptEntryIndex`，即被切开的这一轮的前半段。

如果两段都为空，返回 `undefined`，手动压缩会报 “Nothing to compact (session too small)”，自动压缩则静默跳过（`packages/coding-agent/src/core/compaction/compaction.ts:903`；`packages/coding-agent/src/core/agent-session.ts:2954-2961`）。如果路径最后一条已经是 compaction，`prepareCompaction()` 直接返回 `undefined`，手动入口报 “Already compacted”（同文件 `:865-867`）。

### 摘要提示词与内容

默认摘要要求固定结构：Goal、Constraints & Preferences、Progress（Done/In Progress/Blocked）、Key Decisions、Next Steps、Critical Context（`packages/coding-agent/src/core/compaction/compaction.ts:509-540`）。如果存在上一轮摘要，改用更新提示词，明确要求保留旧信息、补充新进展、移动 Progress 项、保留文件路径/函数名/错误信息（同文件 `:542-581`）。

摘要请求不是把对话继续发给模型，而是先 `convertToLlm()` 再 `serializeConversation()` 成文本，包在 `<conversation>` 里（同文件 `:721-731`）。序列化规则（`packages/coding-agent/src/core/compaction/utils.ts:94-156`）：

- user 只取文本内容；
- assistant 分别输出可见文本和 `[Assistant tool calls]: name(arg=...)`；
- tool result 只保留前 2000 字符，超出部分标记截断；
- thinking 被省略。注释给出的理由是 provider 返回的 thinking 往往是摘要，且回放时可能与实际请求不匹配；把它放进摘要请求可能让请求比被摘要的上下文还大（同文件 `:112-120`）。

分裂轮次时，前缀用单独的提示词生成一份“Original Request / Progress So Far / Context Needed to Continue”的检查点，再与历史摘要用 `---` 和 `**Turn Context (split turn):**` 拼接（`packages/coding-agent/src/core/compaction/compaction.ts:931-944`、`:982-1021`）。两部分 usage 用 `combineUsage()` 合并（`packages/coding-agent/src/core/usage-totals.ts:30-54`）。

摘要调用走 `completeSummarization()`：设置 `cacheRetention: "none"`，避免为一次性摘要写缓存；没有 session id 时生成新的路由 id；用 `retryAssistantCall()` 包住流式调用，让瞬时断流按配置的重试策略重试（`packages/coding-agent/src/core/compaction/compaction.ts:613-640`）。模型和 thinking level 来自当前会话的摘要请求解析；思考型模型只有在 level 非 `off` 时才传 `reasoning`（同文件 `:597-611`）。

摘要完成后还会做文件操作累计：从被摘要消息的 assistant tool call（read/write/edit，以及 codemode 记录在 toolResult 上的 nested calls）提取路径，再从上一轮 pi 生成的 compaction 的 `details` 继承文件列表；扩展生成（`fromHook === true`）的 details 不被信任（`packages/coding-agent/src/core/compaction/compaction.ts:51-88`；`packages/coding-agent/src/core/compaction/utils.ts:31-88`）。最终摘要末尾追加 `<read-files>` 和 `<modified-files>` 标签，`details` 里保存 `{ readFiles, modifiedFiles }`（同文件 `:78-88`、`:1044-1058`）。

### 写入与重建

压缩成功后，`AgentSession` 调用 `sessionManager.appendCompaction(...)`（`packages/coding-agent/src/core/agent-session.ts:3021`），后者构造 entry（`packages/coding-agent/src/core/session-manager.ts:1283-1309`）：

- `parentId` 是当前叶子，追加后叶子变成压缩条目；
- `firstKeptEntryId` 为传入值；传 `null` 时写自己的 id，形成 retain-none；
- `summary`、`tokensBefore`、`details`、`usage`、`fromHook` 原样保存；
- 追加前用当前投影的 `getCurrentSystemMessage()` 生成 `systemMessage`，并把时间戳改成压缩 entry 的毫秒时间；没有 system 消息时字段省略。

手动和自动入口在生成摘要前都会发出 `session_before_compact`；扩展可以 cancel，也可以直接提供 `summary`、`firstKeptEntryId`、`tokensBefore`、`usage`、`details`，此时以 `fromHook = true` 写入（`packages/coding-agent/src/core/agent-session.ts:2966-2986`、`:3294-3313`）。

写入后 `_refreshFinalizedContext()` 重新构建投影，并直接替换 `agent.state.messages`（`packages/coding-agent/src/core/agent-session.ts:1003-1009`）。“重建”不是重新读文件，而是同一套 `buildSessionProjection()` 在新 entry 上再跑一遍：压缩条目贡献 `systemMessage + compactionSummary`，保留区按 `firstKeptEntryId` 取回，压缩后的新消息继续追加。旧的原始 entry 仍在文件中，但不再进入投影。

`estimatedTokensAfter` 是压缩结束后对投影再做一次字符估算（`packages/coding-agent/src/core/agent-session.ts:3024`），只用于事件和结果展示；它不是 provider 的实际 usage。

```text
prepareCompaction(path, settings)
        │
        ├─ 无上一轮压缩：边界从 0 开始
        └─ 有上一轮：previousSummary = 上轮 summary
                        边界 = 上轮 compaction 之后
        │
        ▼
findProjectedCutPoint(projection, boundary, end, keepRecentTokens)
        │  从新到旧累计 token，跳过 toolResult 切点
        ├─ 切在轮次起点：messagesToSummarize = [boundary, cut)
        └─ 切在轮次中间：messagesToSummarize = [boundary, turnStart)
                          turnPrefixMessages = [turnStart, cut)
        │
        ▼
generateSummary / generateTurnPrefixSummary
        │  convertToLlm → serializeConversation → <conversation> + 提示词
        │  失败：error / length / toolCall → 抛错或返回 error
        ▼
compact() 拼接摘要 + 文件列表
        │
        ▼
appendCompaction(summary, firstKeptEntryId, tokensBefore, details, usage, systemMessage)
        │
        ▼
buildSessionProjection() → agent.state.messages
```

### 失败、重试与边界

摘要失败分几类，处理方式不同：

- 流式调用本身失败：`retryAssistantCall()` 按 `settings.retry` 重试；确定性错误和 abort 立即返回（`packages/coding-agent/src/core/compaction/compaction.ts:613-640`）。
- 响应 `stopReason === "error"`：抛出 `Summarization failed: ...`；`stopReason === "length"`：抛出“生成撞到 token 上限、摘要不完整”，不把半截摘要写进 session（同文件 `:583-595`）。
- 响应里出现 `toolCall`：抛出“摘要尝试调用工具”，同样不写入（同文件 `:744-750`）。
- 手动压缩失败：`compact()` 捕获后发出 `compaction_end`（`result: undefined`，带 `errorMessage`），再抛给调用方；在 `appendCompaction()` 之前失败不会追加 compaction entry（`packages/coding-agent/src/core/agent-session.ts:3059-3079`）。扩展取消也走同一路径，`aborted` 为真。
- 自动压缩失败：`_runAutoCompaction()` 捕获后发出 `compaction_end` 和 `session_compact_failed`，返回 false；在 append 之前失败时不追加摘要 entry，进程继续按原上下文处理后续请求（同文件 `:3382-3407`）。
- 溢出恢复失败：如果已经用过一次 `_overflowRecoveryAttempted`，会给出“Context overflow recovery failed after one compact-and-retry attempt”并停止自动恢复（同文件 `:3189-3203`）。

严格说，`appendCompaction()` 成功之后还有一个扩展事件窗口：`session_compact` 的 handler 如果抛错，会进入 catch 并发出失败事件，但 entry 已经写入，不会回滚。因此“不会留下半个压缩”只适用于摘要生成和 append 之前的失败；写入之后的异常会留下一个已完成的压缩条目，外加一个失败的 `compaction_end`。同时，溢出恢复已经写入的 `context_edit` 不会被撤销；后续请求最多看到被省略的失败尝试，不会看到不完整的 tool call/tool result 对。

## 分支摘要与恢复

### /tree 导航与 branch summary

分支摘要由 `/tree` 导航触发。用户选中一个目标节点后，交互层询问 “No summary / Summarize / Summarize with custom prompt”，选择结果传给 `AgentSession.navigateTree(targetId, { summarize, customInstructions })`（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:5856-5915`）。设置 `branchSummary.skipPrompt` 可以跳过这次询问；跳过时按“不摘要”处理（默认仍会询问）。

`navigateTree()` 先校验当前没有流式响应、没有压缩或另一次树导航在进行（`packages/coding-agent/src/core/agent-session.ts:4139-4150`）。然后调用 `collectEntriesForBranchSummary()`（同文件 `:4170-4175`；实现见 `packages/coding-agent/src/core/compaction/branch-summarization.ts:115-153`）：

1. 取旧叶子到根的路径集合，再取目标到根的路径；
2. 从目标路径尾部向前找最深公共祖先；
3. 从旧叶子沿 `parentId` 收集到公共祖先之前（不含祖先），反转成时间顺序。

因此摘要范围只包含“被放弃的那段分叉”，不会重复摘要两条路径共享的历史。`getMessageFromEntry()` 把要摘要的 entry 转成消息（`packages/coding-agent/src/core/compaction/branch-summarization.ts:163-188`）：

- `message` 保留原消息，但 **toolResult 被跳过**；tool call 已经在 assistant 消息里，摘要不需要重复输出结果。
- `custom_message` 按 custom 消息处理。
- `branch_summary` 和 `compaction` 分别转成对应的摘要消息；嵌套摘要因此可以作为“重要上下文”被再次纳入。
- model/thinking/usage/custom/label/session_info 返回 `undefined`。

`prepareBranchEntries()` 从最新 entry 向旧累计消息，直到 `contextWindow - reserveTokens` 的预算（默认 reserve 16384；`packages/coding-agent/src/core/compaction/branch-summarization.ts:320-330`）。预算之外还有两个特殊规则（同文件 `:203-261`）：

- 先对全部 entry 做一遍文件操作提取，包括嵌套的 pi 生成 branch summary 的 `details`；即使某条摘要不在预算内，文件列表也不会丢。
- 如果一条 compaction/branch summary 自己放不进预算，但当前累计量还不到预算的 90%，仍然把它放进去再停止；摘要被视为不能轻易丢弃的上下文。

触发摘要时，`generateBranchSummary()` 用同一套 `SUMMARIZATION_SYSTEM_PROMPT` 和 `serializeConversation()`，但提示词是分支专用的 Goal/Constraints/Progress/Key Decisions/Next Steps 结构（`packages/coding-agent/src/core/compaction/branch-summarization.ts:267-299`、`:336-369`）。生成的文本前面会加一段固定 preamble：“用户先探索了另一个分支，然后回到这里”，末尾再追加文件列表（同文件 `:383-390`）。`usage`、`readFiles`、`modifiedFiles` 一起返回。

摘要写回的位置是“导航目标”，不是旧分支。`navigateTree()` 根据目标类型决定新叶子（`packages/coding-agent/src/core/agent-session.ts:4264-4279`）：

- 目标是 user 消息：新叶子设为它的父节点，消息文本放回编辑器；用户修改后提交才会形成新分支。
- 目标是 `custom_message`：同样回到父节点并把内容放回编辑器。
- 其他类型：新叶子就是目标本身。

如果有摘要，调用 `branchWithSummary(newLeafId, summary, details, fromHook, usage)`，把 `branch_summary` 追加为目标的子节点（`packages/coding-agent/src/core/agent-session.ts:4282-4292`；`packages/coding-agent/src/core/session-manager.ts:1622-1647`）。`fromId` 记录旧叶子；`parentId` 是分叉点。摘要 entry 本身会成为新的叶子，后续消息从它继续。如果摘要生成被 abort，`navigateTree()` 返回 `{ cancelled: true, aborted: true }`；如果生成报错，会在移动叶子之前抛出，原路径保持不变（`packages/coding-agent/src/core/agent-session.ts:4246-4253`）。如果用户选择“不摘要”，`navigateTree()` 只移动叶子（`branch()` 或 `resetLeaf()`），不会追加 entry；这次导航的位置在退出后不会持久化，除非之后又提交了消息、标签或其他 entry。

```text
旧路径：root ── A ── B ── C ── D（旧叶）
                     │
目标：               └─ B（回到 B，公共祖先 = B）

collectEntriesForBranchSummary：收集 C、D（不含 B）
        │  generateBranchSummary
        ▼
branch_summary(parentId = B, fromId = D, summary = ...)
        │
        ▼
新路径：root ── A ── B ── branch_summary ── 新消息
```

### 分支摘要与压缩的区别

| 维度 | compaction | branch_summary |
| --- | --- | --- |
| 触发 | 阈值、溢出、手动 `/compact` | `/tree` 导航时用户选择摘要 |
| 输入 | 当前活动路径的前缀（可分裂轮次） | 旧叶子到公共祖先的被放弃路径 |
| 输出 entry | `compaction`，带 `firstKeptEntryId` 和 `systemMessage` | `branch_summary`，带 `fromId` |
| 写入位置 | 当前叶子之后（压缩条目成为新叶子） | 导航目标位置（`parentId = newLeafId`） |
| 对上下文的影响 | 用摘要 + 保留尾部替换被压缩前缀 | 在分叉点插入一条 user 风格的摘要消息 |
| 原始历史 | 保留在文件中，但不在投影里 | 旧分支保留在文件中；新分支只带摘要 |
| 主要目的 | 降低当前上下文 token | 切换分支时不丢失已探索的信息 |

两者都生成“摘要消息”，但语义不同：compaction 摘要替换它前面的历史，branch summary 只是新分支上的一条普通上下文消息，不会删除旧分支，也不会改变旧分支的投影。分支摘要不是“压缩旧分支”，旧分支仍然可以导航回去并重新成为活动路径。

### 恢复、继续与 fork

会话恢复的入口在 CLI 层（`packages/coding-agent/src/main.ts:399-480`）：

| 入口 | 选中的文件 | 行为 |
| --- | --- | --- |
| `--continue` | 当前目录最近修改的 session | `SessionManager.continueRecent()`；没有则新建 |
| `--resume` / `/resume` | 交互式选择器返回的路径 | `SessionManager.open()` |
| `--session <id或路径>` | 当前项目精确 id、id 前缀或路径 | 打开；id 属于其他项目时询问是否 fork |
| `--fork <id或路径>` | 源 session | `SessionManager.forkFrom()` 新建 session |
| `--session-id <id>` | 当前项目已有 id 或新建 | 校验 id；已有则打开，否则新建 |
| `--no-session` | 无 | `SessionManager.inMemory()` |

`continueRecent()` 的“最近”由 `findMostRecentSession()` 决定：列出 `.jsonl`，按文件 mtime 降序，逐个读取 header；如果传了 cwd，则只接受 header cwd 与目标 cwd 相同的文件（`packages/coding-agent/src/core/session-manager.ts:754-773`、`:1815-1823`）。默认 session 目录已经按 cwd 编码，所以只有使用自定义目录时才需要额外过滤 cwd（同文件 `:1817-1818`）。读取 header 失败的文件会被跳过；目录访问或 `stat` 异常整体返回 `null`，不会让选择器崩溃（同文件 `:734-773`）。

`SessionManager.open()` 先用有界 header 扫描（最多 1 MiB）读取 cwd；header 过大时退回完整加载；cwd 缺失或为空时，最终由 `resolvePath` 解析到当前进程 cwd（`packages/coding-agent/src/core/session-manager.ts:1788-1808`）。如果文件为空，会把它当作新 session 写入 header；如果文件非空但不以合法 header 开头，直接抛错，不修改文件（同文件 `:1041-1067`）。

选择器的数据来自 `SessionManager.list()` 和 `listAll()`（`packages/coding-agent/src/core/session-manager.ts:1927-2039`）。`buildSessionInfo()` 逐行扫描，提取 header、最后一条 `session_info` 的名字、消息数量、第一条 user 文本和所有 user/assistant 文本的拼接（同文件 `:804-894`）。`modified` 优先取最新 user/assistant 消息的内层时间戳，其次 header 时间，最后文件 mtime（同文件 `:870-876`）。选择器展示 `name ?? firstMessage`、消息数和修改时间（`packages/coding-agent/src/modes/interactive/components/session-selector.ts:473-480`）；搜索使用 `allMessagesText`。

恢复时模型和 thinking 的还原发生在 `createAgentSession()`（`packages/coding-agent/src/core/sdk.ts:210-266`）：

- 先 `sessionManager.buildSessionContext()`；只有消息非空才算“已有会话”。
- 模型选择用 `getBranchSelection()`：从分支末尾向前找最近的选择。`model_change` 记录虚拟模型或显式切换；assistant 消息记录实际回答的物理模型。最近的选择本身是 `model_change` 时直接采用；如果最近的是 assistant，则看它前面的 `model_change` 是否仍指向已注册的虚拟模型：是则保留虚拟选择，否则采用该物理回答（`packages/coding-agent/src/core/virtual-models.ts:128-146`）。
- 只有显式选项没有指定模型时才恢复；恢复出的模型还必须配置了认证，否则回退到默认模型并给出 `modelFallbackMessage`（`packages/coding-agent/src/core/sdk.ts:224-240`）。
- thinking level 优先用显式选项；已有会话且分支里有 `thinking_level_change` 时用记录值；已有会话没有记录时用全局默认；新会话按 per-model 覆盖 → 全局默认；最后按模型能力 `clampThinkingLevel()`（同文件 `:253-276`）。
- 旧会话没有 thinking entry 时，SDK 会补写一条；新会话则写入初始 `model_change` 和 `thinking_level_change`（同文件 `:443-452`）。

这些设置 entry 在首次落盘时和 header 一起写出，但不会单独触发文件创建；所以恢复逻辑必须同时处理“有设置 entry、还没有 user 消息”的半初始化状态。

### cwd 缺失

session header 里的 cwd 可能已经被删除或移动。`getMissingSessionCwdIssue()` 只在“session 文件存在、cwd 非空、且 `existsSync(cwd)` 为假”时报告问题（`packages/coding-agent/src/core/session-cwd.ts:14-33`）。交互模式下，CLI 提供三个选项（同文件 `:48-56`；`packages/coding-agent/src/main.ts:743-760`）：

- **Continue in \<fallbackCwd\>**：用当前 cwd 作为 `cwdOverride` 打开原文件，只影响本次运行；header 不改写，所以下次还会再问。
- **Fork into \<fallbackCwd\>**：用 `SessionManager.forkFrom()` 在当前目录创建新 session（新 id），原文件保留。
- **Cancel**：退出。

非交互模式打印 `MissingSessionCwdError` 并以非零码退出；`switchSession()` 和 `importFromJsonl()` 会在打开后用 `assertSessionCwdExists()` 阻断（`packages/coding-agent/src/core/agent-session-runtime.ts:230`、`:410`；`packages/coding-agent/src/core/session-cwd.ts:68-73`）。空 cwd 的旧 session 不会被这个检查拦截；`SessionManager.open()` 会把它解析到当前进程 cwd。

### fork 的两种含义

`SessionManager.forkFrom()` 是“把另一个项目的 session 复制到当前项目”：读取源文件全部 entry，写一个新 header（新 id、目标 cwd、`parentSession` 指向源文件），然后把源 entry 原样复制到新文件（`packages/coding-agent/src/core/session-manager.ts:1837-1893`）。它保留源文件里的所有分支和 id。

`createBranchedSession(leafId)` 是“从当前 session 中抽取一条路径”：取 `getBranch(leafId)`，去掉 label entry 并重新串接 `parentId`，把路径上的 compaction 的 `firstKeptEntryId` 重新映射到可能被 label 替换后的目标，最后新建 header 和文件（`packages/coding-agent/src/core/session-manager.ts:1654-1770`）。TUI 的 `/fork` 和 `/clone` 走的是这条路径；`/clone` 取当前叶子，`/fork` 取用户选择的 user 消息的父节点。它只保留目标路径，不保留其他分支。

## 导出、迁移与失败模式

### HTML 导出与 JSONL 导出

`/export` 根据扩展名分流：`.jsonl` 调 `exportToJsonl()`，否则调 `exportToHtml()`（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:6778-6795`）。

通过 `AgentSession` 的 HTML 导出（`packages/coding-agent/src/core/export-html/index.ts:238-284`）把整个 session 的数据嵌入 HTML：

- `header`、`entries`（全部 entry，不只是当前分支）、`leafId`、当前 `systemPrompt`、当前工具声明，以及可选的 `renderedTools`（同文件 `:130-138`、`:265-272`）。
- 数据先 `JSON.stringify`，再 Base64 编码，放进模板的 `<script id="session-data">`，避免转义问题（同文件 `:160-176`）。
- 模板 JS 解析后按 `parentId` 重建树；URL 参数 `leafId` 可以深链到某个叶子，默认使用导出时的叶子（`packages/coding-agent/src/core/export-html/template.js:15-29`、`:73-95`）。
- 图片以 `data:<mimeType>;base64,<data>` 内嵌（同文件 `:1019-1026`、`:1319-1345`）；文本、tool call、tool result、compaction、branch summary 由模板渲染。
- 自定义工具优先用扩展的 TUI renderer 渲染成 HTML：`createToolHtmlRenderer()` 调 `renderCall`/`renderResult`，把 ANSI 输出转成 HTML（`packages/coding-agent/src/core/export-html/index.ts:185-231`；`packages/coding-agent/src/core/export-html/tool-renderer.ts:57-175`）。`bash`、`read`、`write`、`edit`、`ls` 由模板直接渲染，其余工具尝试自定义 renderer（同文件 `:179-232`）。

独立文件导出 `exportFromFile()` 不传 `AgentState`，因此没有当前的 `systemPrompt`/`tools` 字段（`packages/coding-agent/src/core/export-html/index.ts:290-318`）。

JSONL 导出（`packages/coding-agent/src/core/session-export.ts:8-45`）只序列化当前分支：新 header 使用当前 session id、当前 cwd、当前时间和当前版本，然后按 `getBranch()` 顺序把每条 entry 的 `parentId` 重写成前一条的 id，形成单链；可选的 `createTrailingEntries(parentId, timestamp)` 会在末尾追加导出专用 entry。它不会带上其他分支，也不会复制源文件的 `parentSession`。

`/share` 走另一条链路（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:6877-6885`；`packages/coding-agent/src/modes/interactive/session-share.ts:28-104`）：先用 `exportSessionToJsonl()` 导出当前分支，并追加一条 `custom` entry（`customType: "pi.share"`），其 `data` 含当前 system prompt 和工具 schema；然后优先上传到 Radius（`visibility=organization`）。只有 Radius 没有可用 provider/token（`tryShareViaRadius()` 返回 false）且目标为 `auto` 时，才回退到 `gh gist create --public=false` 创建私有 gist；目标配置为 `gist` 时直接走 gist。上传失败不会回退，而是直接报错（同文件 `:56-104`、`:117-219`）。

敏感信息边界只从实现角度看：这些导出没有独立的脱敏步骤。HTML/JSONL 包含原始消息、工具输出、图片、文件路径、system prompt、工具声明；`/share` 的 JSONL 还包含 `pi.share` 里的当前提示词和 schema；`compaction`/`branch_summary` 的 `summary` 和 `details` 也在其中。API key 不写在 session entry 里（认证在单独的 auth 存储），但 transcript 本身可能包含用户或工具打印出的秘密。分享前需要按普通“发送完整对话”来处理。

### 迁移策略

迁移在加载时自动发生（`packages/coding-agent/src/core/session-manager.ts:1097-1113`）：

- v1 → v2：按文件顺序补 `id`/`parentId`，把 compaction 的 `firstKeptEntryIndex` 转成 `firstKeptEntryId`（同文件 `:286-313`）。
- v2 → v3：把 message 里的 `hookMessage` 角色改名为 `custom`（同文件 `:315-331`）。
- 迁移后 `migrateToCurrentVersion()` 返回 true，`_loadEntries()` 调 `_rewriteFile()` 把整个文件重写为当前版本（同文件 `:337-347`、`:1104-1106`）。

兼容取舍很明确：迁移是单向的，旧版本 pi 不保证能读新文件；`fromHook` 字段保留下来用于区分 pi 生成与扩展生成的摘要，默认压缩和分支摘要只在它为假时继承文件列表（`packages/coding-agent/src/core/compaction/compaction.ts:67-79`、`packages/coding-agent/src/core/compaction/branch-summarization.ts:208-224`）。`compaction.systemMessage` 在旧 entry 上可能缺失，`sessionEntryToContextMessages()` 用条件分支兼容（`packages/coding-agent/src/core/session-manager.ts:461-464`）。解析器对坏行采取“跳过”而不是“报错”：`parseSessionEntries()` 和 `loadEntriesFromFile()` 都忽略无法 `JSON.parse` 的行（同文件 `:355-370`、`:619-627`）。这提高了可恢复性，但也意味着损坏可能被静默接受。`migrateSessionEntries()` 是导出的测试入口，内部仍调用 `migrateToCurrentVersion()`（同文件 `:350-352`）。

### 崩溃时可能的状态

会话写入没有事务、没有 fsync、没有校验和，也没有文件锁。可以按写入阶段列出崩溃后的状态：

| 阶段 | 可能结果 | 读取时的行为 |
| --- | --- | --- |
| 首次 flush 前 | 只有内存中的 header/设置 entry，没有文件 | 正常，等于没有开始对话 |
| 首次 flush 的 `wx` 写入中 | header 或中间 entry 只写了一半 | header 完整时跳过坏行；header 不完整时 `open()` 视为非法 session 并抛错 |
| `appendFileSync` 追加中 | 最后一行 JSON 不完整 | 坏行被跳过，上一条 entry 成为叶子；`loadEntriesFromFile()` 会在末尾补换行（`:673`） |
| 多行中间损坏 | 坏行被跳过，后续 entry 的父链断裂 | `getTree()` 把孤儿当根；`getBranch()` 沿缺失父链提前停止，上下文可能静默截断 |
| 迁移 `_rewriteFile()` 中 | 文件被 `w` 截断后只写回一部分 | 可能丢失 header/大量 entry；没有临时文件 + rename 的原子替换 |
| 写入抛错 | `_appendEntry()` 回滚内存中的 entry 和叶子，但已写出的半行不会被截断 | 下一次追加可能与半行拼在同一行，重载时整行被跳过 |

并发方面，session 文件没有锁。两个 pi 进程在同一项目正常启动时会得到不同时间戳/UUID 的文件，互不干扰；但如果两个进程打开同一个 `.jsonl`，它们各自维护自己的 `leafId` 并各自追加，文件会变成一棵带有两个分支的树，两个进程的“当前叶子”都不再准确。更危险的是迁移的 `_rewriteFile()` 与另一个进程对同一文件的追加重叠：前者用 `w` 截断并重写，可能抹掉另一个进程刚追加的 entry；后者随后再追加时，双方的内存索引和文件内容已经不一致。`createBranchedSession()` 也会重写文件，但它写入的是新 id 的新文件，正常不与旧进程共享。源码里的 `openSync(..., "wx")` 只防止首次创建时覆盖已有文件（`packages/coding-agent/src/core/session-manager.ts:1189`、`:1880`），不是运行时锁。

## 设计权衡

**为什么是追加式 JSONL + 树，而不是单条线性记录或数据库。** 追加式文件的写入路径最短：一次 `appendFileSync` 就是一条 entry，崩溃最多影响最后一行；JSONL 可流式读取、可人工检查、可直接作为导出格式。树结构让“回到之前某个点继续”不需要复制整个前缀：`branch()` 只移动叶子，新 entry 自然成为旧节点的另一个子节点。代价是文件只增不减、加载要建完整索引、`getChildren()` 是 O(n)、导出可能重复携带历史；这些在会话规模下可以接受，但不是免费。

**为什么压缩是 entry 而不是重写文件。** 压缩条目把“摘要、保留边界、系统检查点、用量”放在同一行，原始历史完全不动。这样计费、导出、审计和分支导航都还能看到压缩前的消息；压缩失败也不会破坏已有历史；需要重新压缩时只需再追加一条，由 `buildContextEntries()` 取最新边界。代价是读取端必须理解 `firstKeptEntryId`、检查点、旧 compaction 落在保留区等细节，且文件会持续增长。重写文件虽然能让文件变小，但会丢掉原始记录，并引入“写到一半崩溃”的更大风险。

**为什么需要 `systemMessage` 检查点。** 压缩后的保留范围会跳过旧 system 消息，而系统提示词和工具声明是模型行为的核心。如果只保留摘要和对话，压缩后的请求会缺少提示词/工具定义。`appendCompaction()` 在写入时把当前重放出的完整 `SystemMessage` 一起保存，后续 `sessionEntryToContextMessages()` 先放检查点再放摘要，等价于“把压缩前的提示词状态冻结在边界上”。

**为什么需要 `context_edit`。** 有些修复不适合改写原始 entry：溢出恢复要省略失败尝试，但审计和导出仍应保留；某些分支需要临时替换一条历史消息的内容，而不想复制整个前缀。`context_edit` 用追加条目表达“从这个点起，目标在模型上下文里这样呈现”，并通过活动分支校验保证它不会影响别的分支。代价是切分点和 token 估算必须知道“编辑之后旧 usage 不可信”，这也是 `estimateProjectedContextTokens()` 存在的原因。

**为什么分支摘要不直接复用压缩。** 压缩的目标是缩小当前上下文，输出必须替换一段前缀；分支摘要的目标是“换一条路继续”，旧路径不应被删除，也不应改变旧路径的投影。`branch_summary` 作为新分支上的一条消息，既能携带被放弃路径的结论，又保留了随时导航回去的可能。把旧分支直接压缩会破坏这种可逆性。

**失败模式的设计取向。** 当前实现优先保证“已有历史可读、进程可继续”，而不是“检测并修复所有损坏”：坏行跳过、孤儿当根、自动压缩失败继续跑、写入失败回滚内存。这适合本地交互工具，但对需要强一致性的多进程/托管场景不够；如果要在这些场景使用，至少需要文件锁、临时文件 + rename、fsync 和 header/entry 校验，这些都不在当前 session-manager 中。

## 代码地图

| 文件 | 职责 | 关键入口 |
| --- | --- | --- |
| `packages/coding-agent/src/core/session-manager.ts` | entry 类型、迁移、文件 I/O、树索引、上下文投影 | `SessionManager`、`buildContextEntries`、`buildSessionProjection`、`appendCompaction`、`findMostRecentSession` |
| `packages/coding-agent/src/core/compaction/compaction.ts` | 压缩触发、估算、切分、摘要、写入前准备 | `shouldCompact`、`estimateProjectedContextTokens`、`findCutPoint`、`prepareCompaction`、`compact` |
| `packages/coding-agent/src/core/compaction/branch-summarization.ts` | 被放弃分支的收集、预算和摘要 | `collectEntriesForBranchSummary`、`prepareBranchEntries`、`generateBranchSummary` |
| `packages/coding-agent/src/core/compaction/utils.ts` | 文件操作累计、对话序列化、摘要系统提示词 | `extractFileOpsFromMessage`、`serializeConversation` |
| `packages/coding-agent/src/core/messages.ts` | coding-agent 自定义消息与 `convertToLlm` | `bashExecutionToText`、`createCompactionSummaryMessage`、`convertToLlm` |
| `packages/coding-agent/src/core/session-export.ts` | 当前分支 JSONL 导出 | `serializeSessionBranch`、`exportSessionToJsonl` |
| `packages/coding-agent/src/core/export-html/index.ts` | HTML 导出与模板数据 | `exportSessionToHtml`、`exportFromFile` |
| `packages/coding-agent/src/core/export-html/tool-renderer.ts` | 自定义工具 ANSI → HTML | `createToolHtmlRenderer` |
| `packages/coding-agent/src/core/session-cwd.ts` | 缺失 cwd 的检测与选项 | `getMissingSessionCwdIssue`、`MissingSessionCwdError` |
| `packages/coding-agent/src/core/usage-totals.ts` | usage 汇总与成本分组 | `addUsageToTotals`、`combineUsage`、`getUsageCostBreakdown` |
| `packages/coding-agent/src/core/agent-session.ts` | 触发压缩、树导航、恢复上下文、导出命令 | `compact`、`_checkCompaction`、`_runAutoCompaction`、`navigateTree`、`getContextUsage` |
| `packages/coding-agent/src/core/sdk.ts` | 从 session 恢复模型/thinking 并创建 agent | `createAgentSession` |
| `packages/coding-agent/src/cli/session-picker.ts` | `--resume` 选择器入口 | `selectSession` |
| `packages/coding-agent/src/main.ts` | `--continue`/`--resume`/`--fork`/`--session` 分流 | `createSessionManager` |

## 继续阅读

- [coding-agent：CLI 与运行模式](./coding-agent.md)：`AgentSession` 如何把本文的投影接入交互、print 和 RPC 模式。
- [pi-agent-core：Agent 运行时](./agent-core.md)：`AgentMessage`、`convertToLlm` 和 agent loop 的边界。
- [工具体系与提示词](./tools.md)：工具声明如何写入 system 消息，以及 `read`/`write`/`edit` 的文件操作如何被压缩统计。
- [端到端生命周期](./lifecycle.md)：一次用户输入从 CLI 到 provider 再到 session 落盘的完整路径。
- [代码地图与术语](./code-map.md)：仓库分层、核心类型和本文提到术语的索引。
