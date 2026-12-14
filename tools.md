# 内置工具体系与提示词组装

> 分析基线：pi 1.9.1 · commit 7cf495dd7。  
> 范围：`packages/coding-agent/src/core`，以及相邻的 `packages/agent`、`packages/ai`；行号以该提交为准。

coding-agent 的工具层不负责“决定模型能做什么”，它只负责把定义、参数、执行和展示拼成一条可替换的流水线。真正决定模型看到什么的，是 transcript 里的 system message：工具声明是其中的增量，系统提示词是分段文本。本文沿着 `ToolDefinition → AgentTool → 工具实现 → 截断/并发 → system prompt → renderer` 这条链拆解它的实现。

核心结论：

1. **工具有两层定义。** `ToolDefinition` 是扩展与 UI 层的完整契约，带提示词片段、装载钩子和 renderer；`AgentTool` 是运行时真正执行的四参数接口。`wrapToolDefinition()` 负责桥接，并注入 `ExtensionToolContext`。
2. **内置工具全部注册，默认只激活四个。** `read`、`bash`、`edit`、`write` 默认声明给模型；`powershell`、`grep`、`find`、`ls` 也在注册表中，要由 `defaultTools`、`--tools` 或 `setActiveTools()` 打开。所谓 coding/read-only 组合只是 SDK 的建工具辅助函数，不是权限模式。
3. **工具实现很薄。** `grep` 调 ripgrep，`find` 调 fd，`ls` 用 Node 的 `readdir`，`bash` 直接 spawn shell。工具层主要做参数整形、输出限幅、错误翻译和 UI 展示。
4. **输出控制是逐工具的，不是全局的。** read 保留头部 2000 行/50KB，bash 保留尾部 2000 行/50KB，grep 默认 100 条匹配，find 默认 1000 条结果，ls 默认 500 个条目；超限时尽量给出可继续操作的提示或完整输出文件。
5. **系统提示词是带标签的有序 section 集合。** 默认顺序是 `preamble → tools → rules → docs → addendum → project_context → skills → cwd → 自定义 section`；每次请求只 diff 变化的 section，工具集合变化则通过 `toolsAdded`/`toolsRemoved` 声明。
6. **没有内置权限系统。** 项目信任只控制受保护资源的加载，不限制工具访问；路径解析允许绝对路径和 `..`，bash 继承父进程环境。安全边界依赖操作系统、容器或扩展提供的 `tool_call` 拦截。

## 工具契约：从 ToolDefinition 到 AgentTool

### 两层定义的分工

`ToolDefinition` 定义在 `packages/coding-agent/src/core/extensions/types.ts:610`。它面向“注册工具的人”：既有模型需要的 `name`、`description`、`parameters`，也有 UI 需要的 `label`、`renderCall`、`renderResult`，还有系统提示词需要的 `promptSnippet`、`promptGuidelines`，以及装载策略需要的 `exposure`、`defaultActive`、`prepareLoadout`。

运行时使用的是 `AgentTool`（`packages/agent/src/types.ts:478`）。它只保留 agent loop 需要的字段：`name`、`label`、`description`、`parameters`、`outputSchema`、`prepareArguments`、`executionMode` 和 `execute`。它没有 `promptSnippet`，没有 renderer，也没有 `ExtensionToolContext` 参数。

关键差异可以用一张表概括：

| 关注点 | `ToolDefinition` | `AgentTool` |
| --- | --- | --- |
| 模型声明 | `name`/`description`/`parameters` | 同名同义 |
| 提示词 | `promptSnippet`/`promptGuidelines` | 无 |
| 执行 | `execute(id, params, signal, onUpdate, ctx)` | `execute(id, params, signal, onUpdate)` |
| 展示 | `renderShell`/`renderCall`/`renderResult` | 无 |
| 装载 | `exposure`/`defaultActive`/`prepareLoadout` | `executionMode`/`replay` |
| 结构化结果 | `outputSchema` + `AgentToolResult` | 同左 |

`ToolDefinition.execute` 的第五个参数是 `ExtensionToolContext`（`packages/coding-agent/src/core/extensions/types.ts:681`）。它比普通扩展上下文多出 `tools` 和 `executeTool()`，后者让工具可以在运行中调用别的工具；调用会走同一套参数校验、hook 和事件，并把结果记录到调用者的结果的 `nestedCalls` 上。

### 桥接：wrapper 如何补齐差异

`wrapToolDefinition()` 的实现很短（`packages/coding-agent/src/core/tools/tool-definition-wrapper.ts:27`）。它逐字段复制 `name`、`label`、`description`、`parameters`、`outputSchema`、`constrainedSampling`、`prepareArguments`、`executionMode`，然后构造一个新的 `execute`：

```ts
execute: (toolCallId, params, signal, onUpdate, ctx?: ExtensionToolContext) =>
	definition.execute(
		toolCallId,
		params,
		signal,
		onUpdate,
		ctx ?? (ctxFactory?.(toolCallId, signal) as ExtensionToolContext),
	),
```

这段代码在 `packages/coding-agent/src/core/tools/tool-definition-wrapper.ts:40`。两点要注意：

- `ctxFactory` 只在运行时没有显式传入 `ctx` 时调用。session 内部通过 `wrapRegisteredTools()` 注入 `ExtensionRunner.createToolContext()`（`packages/coding-agent/src/core/extensions/wrapper.ts:18`），所以内置工具拿得到 session 的 cwd、模型和 `executeTool()`；单独调用 `createBashTool()` 时没有 factory，内置工具就拿不到 context。
- `wrapToolDefinition()` 不复制 renderer。renderer 由 TUI 单独解析，这也是为什么 renderer 可以放进独立入口，避免渲染进程加载整个工具实现（`packages/coding-agent/src/core/tools/renderers/index.ts:6`）。

反向适配器是 `createToolDefinitionFromAgentTool()`（`packages/coding-agent/src/core/tools/tool-definition-wrapper.ts:65`）。当宿主用 `baseToolsOverride` 直接提供 `AgentTool` 时，session 会合成一个最小 `ToolDefinition`，让它仍然能进入 definition-first 的注册表；代价是这类工具没有 prompt snippet 和 renderer，只能使用通用渲染。

```text
扩展 / 内置工具作者
  ToolDefinition
    name · label · description · parameters
    promptSnippet · promptGuidelines
    exposure · defaultActive · prepareLoadout
    renderShell · renderCall · renderResult
    execute(id, params, signal, onUpdate, ctx)
          │
          │ wrapToolDefinition(def, ctxFactory)
          │  - 复制运行时字段
          │  - execute 闭包注入 ctx
          ▼
agent loop
  AgentTool
    name · label · description · parameters
    outputSchema · prepareArguments · executionMode
    execute(id, params, signal, onUpdate)
          │
          ▼
  工具实现（read/bash/edit/...）
```

### 结果契约

`AgentToolResult` 把结果分成三块（`packages/agent/src/types.ts:424`）：

- `content`：模型真正看到的文本或图片。
- `details`：给 UI、日志和 diff 展示用的结构化数据，不进入模型上下文。
- `structuredContent`：给程序化调用方（例如 codemode）用的 JSON，必须匹配 `outputSchema`。

`ToolResultMessage` 在落盘时不写入 `structuredContent`，保留的是 `content`、`details`、`usage`、`isError`、工具名/调用 id 和时间戳等字段（`packages/agent/src/agent-loop.ts:933`）。因此 `structuredContent` 的生命周期是“这一次工具调用”，不是会话记录；需要跨请求复用的信息应放进 `details` 或 `content`。

## 工具清单与装载策略

### 八个内置工具

工具名集合定义在 `packages/coding-agent/src/core/tools/index.ts:96`。运行时通过 `createAllToolDefinitions()` 一次性构造全部八个定义（`packages/coding-agent/src/core/tools/index.ts:182`），再由 session 决定哪些激活。默认激活集合是 `read`、`bash`、`edit`、`write`（`packages/coding-agent/src/core/settings-manager.ts:87`）。

| 工具 | 默认激活 | 参数要点 | 模型可见输出与上限 |
| --- | --- | --- | --- |
| `read` | 是 | `path`、`offset`、`limit` | 文件文本或图片；头部 2000 行/50KB |
| `bash` | 是 | `command`、`timeout`（秒） | 合并 stdout/stderr；尾部 2000 行/50KB |
| `powershell` | 否 | 同 `bash` | 同 `bash`，仅 Windows |
| `edit` | 是 | `path`、`edits[]`（`oldText`/`newText`） | 成功消息；diff 在 `details` |
| `write` | 是 | `path`、`content` | 成功消息 |
| `grep` | 否 | `pattern`、`path`、`glob`、`ignoreCase`、`literal`、`context`、`limit` | 匹配行；100 条/50KB，单行 500 字符 |
| `find` | 否 | `pattern`、`path`、`limit` | 相对路径；1000 条/50KB |
| `ls` | 否 | `path`、`limit` | 目录条目；500 条/50KB |

`createCodingToolDefinitions()`/`createCodingTools()`（read、bash、edit、write）和 `createReadOnlyToolDefinitions()`/`createReadOnlyTools()`（read、grep、find、ls）也各返回四个工具，但它们是给 SDK/嵌入方拼装 agent 用的工厂（`packages/coding-agent/src/core/tools/index.ts:164`、`packages/coding-agent/src/core/tools/index.ts:173`、`packages/coding-agent/src/core/tools/index.ts:195`、`packages/coding-agent/src/core/tools/index.ts:204`）；CLI session 的实际路径始终是“全量构造，按激活集声明”。因此不存在一个内置的“只读模式”开关：`pi --tools read,grep,find,ls` 只是让 bash、edit、write 不激活，并没有给文件系统加锁。

### 选择、声明与隐藏

工具选择有三层：

1. **注册层。** 所有内置定义都在 `_baseToolDefinitions` 中；扩展还可以注册同名工具覆盖内置工具。
2. **激活层。** `_applyToolLoadout()` 把请求的名字解析成注册表中的工具，排除 `hidden` exposure，并保持已有顺序、把新工具追加到末尾（`packages/coding-agent/src/core/agent-session.ts:1704`）。`--tools` 的普通名字替换默认集合，`+name`/`-name` 则在默认集合上增删（`packages/coding-agent/src/core/sdk.ts:286`）。
3. **声明层。** `agent.state.tools` 是模型可调用的集合，但 transcript 里的 `toolsAdded`/`toolsRemoved` 才是模型实际看到的声明；agent loop 在每次请求前把差异写成 system message（`packages/agent/src/agent-loop.ts:342`）。

`exposure` 决定工具“如何被模型触达”（`packages/coding-agent/src/core/extensions/types.ts:547`）：

- `direct`：激活时声明给模型，可直接调用。内置工具默认都是这一档。
- `model-only`：声明给模型，但不可被其他工具调用。
- `codemode`/`deferred`：不激活也可被 `ctx.executeTool()` 调用；后者还会被 `tool_search` 检索。
- `hidden`：注册但不可达，激活无效。

`prepareLoadout` 是声明层的“派生视图”（`packages/coding-agent/src/core/extensions/types.ts:669`）。它在 loadout 应用时收到 `ToolLoadout`，可以返回两样东西：

- `descriptions`：替换已声明工具的模型描述。
- `hiddenDeclarations`：仍然保持 active、仍然可调用，但从请求声明和系统提示词的工具列表中隐藏。

session 在 `_applyToolLoadout()` 中调用所有 hook，失败会被上报为 `prepare_loadout` 错误，不会中断工具加载（`packages/coding-agent/src/core/agent-session.ts:1729`）。隐藏声明不会从 `agent.state.tools` 里删掉（`packages/coding-agent/src/core/agent-session.ts:1749`），而是在投影 transcript 时从 `toolsAdded`/`toolsRemoved` 中过滤（`packages/coding-agent/src/core/agent-session.ts:1901`）；系统提示词侧则用 `hiddenTools` 从 `declaredTools` 中排除（`packages/coding-agent/src/core/system-prompt.ts:169`）。codemode 的 `mode: "only"` 就是靠这套机制只留下一个编排工具，而把直接工具藏到脚本 API 后面。`hiddenTools` 本身不是设置项，而是 `_preparePromptAndToolLoadout()` 每次从 `_hiddenDeclarations` 复制的临时参数（`packages/coding-agent/src/core/agent-session.ts:1876`）；它只影响提示词构造，不改变激活集合。

## 每个工具的实现与边界

### read：按行区间读文本与图片

`read` 的参数是 `path`、`offset`、`limit`（`packages/coding-agent/src/core/tools/read.ts:14`）。`offset` 是 1-based，内部转换成 0-based 起点（`packages/coding-agent/src/core/tools/read.ts:298`）；`limit` 在截断之前先被尊重，因此“用户只读 10 行”和“输出被 2000 行上限截断”是两种不同的结束原因。

文本读取有两条路径：

- 有 `createReadStream` 且区间可流式时，逐块解码并只保留 `truncateHead` 可能展示的行，内存不随文件大小增长（`packages/coding-agent/src/core/tools/read.ts:142`）。流式路径在 signal 中止时抛错并停止消费。
- 自定义 operations 没有流，或 `offset` 不是整数、`limit` 不是非负整数等非流式区间时，退回整文件读入再按数组切片（`packages/coding-agent/src/core/tools/read.ts:130`）。这条路径会一次性加载整个文件。

行数按 `text.split("\n")` 计算（`packages/coding-agent/src/core/tools/read.ts:131`），所以文件末尾的换行会产生一个额外的空行；越界 offset 会报 `Offset ... is beyond end of file`（`packages/coding-agent/src/core/tools/read.ts:312`）。模型看到的文本**没有行号前缀**（`packages/coding-agent/src/core/tools/read.ts:341`）；截断/续读提示里的行号由 read 生成，TUI 调用头的行号范围由 renderer 单独格式化（`packages/coding-agent/src/core/tools/renderers/read.ts:34`）。这个选择让 read 输出保持为原始文件内容，便于直接作为 edit 的 `oldText` 使用。

图片走另一条分支：按文件头 4100 字节嗅探 JPEG/PNG/GIF/WebP/BMP（动画 PNG 不支持，`packages/coding-agent/src/core/tools/read.ts:239`、`packages/coding-agent/src/utils/mime.ts:3`），命中后读取二进制、按模型图片限制缩放，返回一个文本说明加一个 image block（`packages/coding-agent/src/core/tools/read.ts:278`）。非图片文件没有独立的二进制拒绝逻辑，会按 UTF-8 解码进入文本路径，非法字节变成替换字符（`packages/coding-agent/src/core/tools/read.ts:296`）。图片缩放失败时只返回文本说明；模型不支持图片输入时，`details.imageUnsupportedByModel` 只用于 UI 警告（`packages/coding-agent/src/core/tools/read.ts:293`），模型侧由 pi-ai 在请求时替换占位符。

路径解析比其他工具多一层兼容：`resolveReadPathAsync()` 在直接路径不存在时依次尝试 macOS 截图的窄不换行空格、NFD 文件名、弯引号，以及 NFD+弯引号组合（`packages/coding-agent/src/core/tools/path-utils.ts:86`）。所有尝试都基于 `resolveToCwd()`，绝对路径和 `..` 不会被拒绝。

截断行为很具体（`packages/coding-agent/src/core/tools/read.ts:318`）：

- 第一行本身超过 50KB：不返回不完整行，直接提示用 `bash: sed -n 'Np' ... | head -c ...` 读取。
- 行数或字节超限：返回头部完整行，并追加 `[Showing lines A-B of N. Use offset=... to continue.]`。
- 只是用户 `limit` 提前结束：追加 `[N more lines in file. Use offset=... to continue.]`。
- 完全读完：纯文本，无提示。

`read` 声明了 `outputSchema`，`structuredContent` 是文本，或 `{ type: "image", data, mimeType, note }`（`packages/coding-agent/src/core/tools/read.ts:243`、`packages/coding-agent/src/core/tools/read.ts:355`）。这让 codemode 脚本可以直接把图片交给 `image()`。

### bash：把进程树和尾部输出交给 shell

`bash` 的模型参数只有 `command` 和可选的 `timeout`（`packages/coding-agent/src/core/tools/bash.ts:40`）。没有默认超时；`timeout` 必须有限且大于 0，上限是 `2_147_483_647` 毫秒（约 24.8 天，`packages/coding-agent/src/core/tools/bash.ts:22`）。超时或中止时不是只杀 shell，而是杀整个进程组：

- 非 Windows 用 `detached: true` 启动，`killProcessTree(pid)` 对进程组发信号（`packages/coding-agent/src/core/tools/bash.ts:133`）。
- macOS 在 `SIGKILL` 前先对进程组发 `SIGSTOP`，避免被杀的子进程唤醒 shell 后继续执行下一条命令；这是尽力而为，不是原子冻结（`packages/coding-agent/src/utils/shell.ts:318`）。
- Windows 走 `taskkill /F /T`（`packages/coding-agent/src/utils/shell.ts:299`）；启动时把 pid 登记到全局集合（`packages/coding-agent/src/core/tools/bash.ts:148`），退出时可清理遗留的 detached 子进程。

shell 的选择顺序是：设置里的 `shellPath` → Windows 上的 Git Bash（已知安装位置、`git var GIT_SHELL_PATH` 推导、PATH 上的 `bash.exe`）→ Unix 的 `/bin/bash` → PATH 上的 `bash` → `sh`（`packages/coding-agent/src/utils/shell.ts:135`）。旧式 WSL launcher 用 `-s` 从 stdin 读命令，避免 argv 传递被 WSL 改写；其余 shell 用 `-c`（`packages/coding-agent/src/utils/shell.ts:41`）。

工作目录取 `ctx?.cwd || cwd`，启动前用 `fsAccess` 检查存在（`packages/coding-agent/src/core/tools/bash.ts:125`）。环境变量来自 `getShellEnv()`：它在 `process.env` 上补一个受管 bin 目录到 PATH，然后原样返回（`packages/coding-agent/src/utils/shell.ts:228`）。`resolveSpawnContext()` 只删除并可选重建五个 `PI_*` 变量（session id、session file、provider、model、reasoning level），其余环境全部保留（`packages/coding-agent/src/core/tools/bash.ts:233`）。这意味着父进程环境里存在的 API key、代理变量等对 shell 可见；工具层没有凭据剥离逻辑。`spawnHook` 在最后执行，可以改 command、cwd 或 env（`packages/coding-agent/src/core/tools/bash.ts:250`）。

输出处理：

- stdout 和 stderr 都绑定到同一个 `onData`，按到达顺序写入 `OutputAccumulator`（`packages/coding-agent/src/core/tools/bash.ts:173`）。
- 流式更新通过 `onUpdate` 发送，节流 100ms（`packages/coding-agent/src/core/tools/renderers/bash.ts:19`）；尾部截断、临时文件路径放在 `details` 中（`packages/coding-agent/src/core/tools/bash.ts:329`、`packages/coding-agent/src/core/tools/bash.ts:346`）。
- 模型看到的是尾部 2000 行/50KB；被截断时追加 `[Showing lines A-B of N. Full output: /path]`，无法保存完整输出时改为错误说明（`packages/coding-agent/src/core/tools/bash.ts:378`）。
- 退出码非 0 时返回 `isError: true`，内容追加 `Command exited with code N`（`packages/coding-agent/src/core/tools/bash.ts:454`）；超时、主动中止也以 error result 返回，并保留已经产生的输出。
- 给 codemode 的 `structuredContent.output` 上限是 1MB（`packages/coding-agent/src/core/tools/bash.ts:24`），超出时保留头尾各一半并插入省略标记（`packages/coding-agent/src/core/tools/bash.ts:441`）。这不是模型上下文，模型只看到短快照。

`bash-executor.ts` 是另一条路径：它服务用户 `!` 命令和 RPC 的 `executeBash()`，会剥 ANSI、去 `\r`、清理控制字符，并用 2×上限的滚动缓冲保留尾部（`packages/coding-agent/src/core/bash-executor.ts:58`、`packages/coding-agent/src/core/bash-executor.ts:79`）。模型 bash 工具没有这层清洗，只有 UTF-8 解码；ANSI 和控制字符可能原样进入模型上下文。

### edit：精确匹配、行级回写和先算 diff

`edit` 的参数是 `path` 加一个非空的 `edits[]`，每个元素包含 `oldText` 和 `newText`（`packages/coding-agent/src/core/tools/edit.ts:29`）。`prepareArguments()` 在 schema 校验前兼容三种常见模型偏差：`edits` 是 JSON 字符串、`edits` 是单个对象、以及旧式的顶层 `oldText`/`newText`（`packages/coding-agent/src/core/tools/edit.ts:98`）。

执行流程（`packages/coding-agent/src/core/tools/edit.ts:158`）：

1. 进入按文件路径串行的 `withFileMutationQueue()`。
2. 检查读写权限，读取整个文件，剥离 BOM，把内容规范化为 LF（`packages/coding-agent/src/core/tools/edit.ts:186`）。
3. 所有 `oldText` 都对**同一份原始内容**匹配，而不是对前一个 edit 的结果匹配。
4. 每个 edit 先在 LF 规范化内容上精确匹配；失败则在模糊规范化空间中匹配。只要任一 edit 触发模糊匹配，整组替换都在规范化内容上计算。规范化包括 NFKC、逐行去尾部空白、智能引号/破折号/特殊空格转 ASCII（`packages/coding-agent/src/core/tools/edit-diff.ts:77`、`packages/coding-agent/src/core/tools/edit-diff.ts:359`）。
5. 在用于匹配的规范化空间中统计出现次数；多于一次就报“必须唯一”，并提示提供更多上下文（`packages/coding-agent/src/core/tools/edit-diff.ts:307`）。匹配区间排序后检查重叠；重叠则要求合并成一个 edit（`packages/coding-agent/src/core/tools/edit-diff.ts:388`）。
6. 如果替换后的内容与原文完全相同，报“没有产生变化”（`packages/coding-agent/src/core/tools/edit-diff.ts:325`）。
7. 在写文件之前生成 diff；diff 计算失败不会留下半写入的文件（`packages/coding-agent/src/core/tools/edit.ts:194`）。
8. 把替换区间映射回原始文本，未触碰的行保留原来的换行符；新文本的 `\n` 采用替换起点所在行的行尾风格（`packages/coding-agent/src/core/tools/edit.ts:200`）。最后写回 BOM 和内容。

每次 edit 的 `details` 是 `{ diff, patch, firstChangedLine }`。`diff` 是带行号的展示文本，`patch` 是标准 unified patch；两者都只围绕替换窗口生成，窗口前后各留 32 行（`packages/coding-agent/src/core/tools/edit-diff.ts:582`），避免大文件全量 diff 的时间和内存开销。多个替换按倒序应用，保证偏移稳定（`packages/coding-agent/src/core/tools/edit-diff.ts:155`）。

边界很明确：没有文件版本号或乐观锁。如果 edit 读取文件后、写入前有另一个进程改了同一个文件，edit 仍会写入它基于旧内容算出的结果。队列只能串行化本进程内走同一队列的工具；bash 直接写文件时不经过这个队列。edit 也是直接覆盖写回，不是临时文件加 rename 的原子替换（`packages/coding-agent/src/core/tools/edit.ts:201`）。`edit` 是唯一设置 `renderShell: "self"` 的内置工具（`packages/coding-agent/src/core/tools/edit.ts:152`），因为 TUI 需要在调用阶段就显示 diff 预览。

### write：覆盖写与目录创建

`write` 只有 `path` 和 `content`（`packages/coding-agent/src/core/tools/write.ts:10`）。它在文件变更队列内先 `mkdir(dir, { recursive: true })`，再以 UTF-8 覆盖写文件（`packages/coding-agent/src/core/tools/write.ts:77`、`packages/coding-agent/src/core/tools/write.ts:81`）。没有读取旧内容、没有备份、没有临时文件加 rename 的原子替换，也没有编码探测：传进来的字符串按 UTF-8 落盘。

中止检查放在每个 `await` 之后而不是事件监听器里，这样 abort 不会在文件系统操作还没结束时提前释放队列锁（`packages/coding-agent/src/core/tools/write.ts:71`）。成功只返回 `Successfully wrote to <path>`，不返回 diff；需要 diff 的改写应使用 edit。

### grep：ripgrep 的 JSON 流解析

`grep` 不自己遍历文件。它先 `ensureTool("rg")`：优先使用 PATH 上的 `rg`，否则用受管 bin 目录中的版本，缺失时按平台下载；`PI_OFFLINE` 打开时只报错不下载（`packages/coding-agent/src/utils/tools-manager.ts:338`）。下载失败会返回“ripgrep 不可用”的错误。

实际参数在 `packages/coding-agent/src/core/tools/grep.ts:163`：

```text
--no-config --json --line-number --color=never --hidden
[--ignore-case] [--fixed-strings] [--glob G] [--context N]
-- pattern (目录搜索时为 "."，文件搜索时为绝对路径)
```

`--no-config` 是刻意隔离：`RIPGREP_CONFIG_PATH` 等环境配置不能改变工具契约。目录搜索时 `cwd` 设为搜索目录，路径用 `.`，这样 `--glob` 的根与搜索根一致；单个文件搜索则传绝对路径。ripgrep 的 `.gitignore` 规则照常生效；`--hidden` 只是不跳过隐藏文件。

解析按行读 JSON 事件，只处理 `match` 和 `context`（`packages/coding-agent/src/core/tools/grep.ts:246`）。匹配行格式是 `相对路径:行号: 文本`，上下文行是 `相对路径-行号- 文本`（`packages/coding-agent/src/core/tools/grep.ts:228`）。目录搜索时路径相对搜索根；单文件搜索时只保留 basename（`packages/coding-agent/src/core/tools/grep.ts:151`）。超过 500 字符的行会被截成 `... [truncated]`，并置 `details.linesTruncated`（`packages/coding-agent/src/core/tools/grep.ts:226`）。

默认 `limit` 是 100 条匹配（`packages/coding-agent/src/core/tools/grep.ts:45`）。实现会在第 `limit` 条之后继续读到“下一条匹配”才停止，以区分“恰好 100 条”和“还有更多”（`packages/coding-agent/src/core/tools/grep.ts:256`）；最后一条匹配的尾随 context 也会保留。输出再按 50KB 做头部截断（`packages/coding-agent/src/core/tools/grep.ts:294`），最终追加一条或多条提示：

- `100 matches limit reached. Use limit=200 for more, or refine pattern`
- `50.0KB limit reached`
- `Some lines truncated to 500 chars. Use read tool to see full lines`

`grep` 没有 `outputSchema`，结果只有文本；`details` 保存截断、匹配上限和行截断三个标志。中止时 `child.kill()`，`close` 事件里把“已 abort”翻译成错误，不把部分结果当成功。

### find：fd 的 glob 与 Windows 回退

`find` 同样依赖外部工具：默认 `ensureTool("fd")`，找不到时按平台下载或报错（`packages/coding-agent/src/core/tools/find.ts:177`）。参数是 `pattern`、`path`、`limit`，默认 1000 条结果。

默认路径用 fd，参数的核心是 `--color=never --hidden --glob --max-results <limit+1>`（`packages/coding-agent/src/core/tools/find.ts:238`）。多取一条是为了判断“是否还有更多”，这与 grep 的思路一致。是否加 `--no-require-git` 取决于搜索根是否在 git 仓库内：在仓库外，fd 默认不读 `.gitignore`，加这个参数才保持“尊重 ignore”的语义；在仓库内让 fd 使用默认的 git-aware 行为，父级 `.gitignore` 会在嵌套仓库边界停止（`packages/coding-agent/src/core/tools/find.ts:203`）。

glob 语义有几个细节：

- 不含 `/` 的模式按 basename 匹配；含 `/` 的模式按完整路径匹配，并相对于搜索目录锚定。
- `./` 前缀会被去掉，因为 fd 的完整路径里不会出现 `/./`（`packages/coding-agent/src/core/tools/find.ts:211`）。
- 小写模式启用 fd 的 smart case；相对路径模式会先把搜索根转义后拼到模式前（`packages/coding-agent/src/core/tools/find.ts:245`）。
- Windows 上 fd 的 `--full-path` glob 在不同版本行为不一致，因此路径模式改为 fd 列出所有条目、再用 `minimatch` 在相对路径上过滤（`packages/coding-agent/src/core/tools/find.ts:226`）。

结果以相对搜索根的 POSIX 路径输出；输入若带尾部 `/` 则保留（`packages/coding-agent/src/core/tools/find.ts:14`）。行数上限由 `limit` 控制，字节上限仍是 50KB；截断与结果上限分别写入 `details.truncation` 和 `details.resultLimitReached`，并追加 `[1000 results limit reached. Use limit=2000 for more, or refine pattern]` 之类的提示（`packages/coding-agent/src/core/tools/find.ts:331`）。自定义 operations 的 `glob()` 分支会硬编码忽略 `**/node_modules/**` 和 `**/.git/**`（`packages/coding-agent/src/core/tools/find.ts:129`），默认 fd 分支则交给 fd 的 ignore 规则。

### ls：Node 目录遍历，不套 ignore

`ls` 是最“自研”的一个：没有 rg/fd，直接用 `fs.readdir` 拿名字（`packages/coding-agent/src/core/tools/ls.ts:102`），再对每个条目 `fs.stat` 判断目录（`packages/coding-agent/src/core/tools/ls.ts:123`）。结果是按大小写不敏感排序的条目列表（`packages/coding-agent/src/core/tools/ls.ts:109`），目录加 `/` 后缀，包含点文件（`packages/coding-agent/src/core/tools/ls.ts:61`），不读 `.gitignore`，也不递归。

参数是 `path` 和 `limit`，默认 500 个条目；`limit` 小于 1 会被夹到 1，避免把空列表误报成空目录（`packages/coding-agent/src/core/tools/ls.ts:84`）。不可 stat 的条目直接跳过（`packages/coding-agent/src/core/tools/ls.ts:125`）；路径不是目录时分别报 `Path not found` 或 `Not a directory`。输出仍用 `truncateHead(..., { maxLines: Number.MAX_SAFE_INTEGER })`，即只按 50KB 截断，因为条目数已经由 `limit` 控制（`packages/coding-agent/src/core/tools/ls.ts:141`）。空目录返回 `(empty directory)`。

### powershell：共享 shell 管线的 Windows 分支

`powershell` 复用 `bash` 的 `createShellToolDefinition()` 和 `BashOperations`，本身只做三件 Windows 适配（`packages/coding-agent/src/core/tools/powershell.ts:41`）：

- 启动时注入 `[Console]::OutputEncoding = UTF8`，让原生命令输出按 UTF-8 解码。
- 对 Windows PowerShell 5.1 追加退出码修正：5.1 会把重定向的原生 stderr 变成 `NativeCommandError` 错误记录，导致 `git push 2>&1 | Select-Object` 明明成功却 `$?` 为 false；修正只在最后一条语句失败且 `$LASTEXITCODE -eq 0` 时返回 0，并以单独的 `;` 防止未完成的管道被后缀接续执行（`packages/coding-agent/src/core/tools/powershell.ts:24`）。如果命令本身以反引号结尾，则不加后缀，避免继续行拼接。
- 使用 `PS>` 作为 TUI 提示符（`packages/coding-agent/src/core/tools/powershell.ts:63`），临时文件前缀为 `pi-powershell`（`packages/coding-agent/src/core/tools/powershell.ts:66`）。

平台选择没有隐式切换：`getPowerShellConfig()` 在非 Windows 直接抛错（`packages/coding-agent/src/utils/shell.ts:202`）。Windows 上它优先 `pwsh.exe`（PATH、`%ProgramFiles%\PowerShell\7`），再退回 `powershell.exe`（PATH、System32）（`packages/coding-agent/src/utils/shell.ts:201`），启动参数是 `-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command`（`packages/coding-agent/src/utils/shell.ts:198`）。要让模型用 PowerShell，需要在 `defaultTools` 或 `--tools` 中把 `bash` 换成 `powershell`；`!` 命令仍然走 bash。

## 输出控制与并发安全

### 截断：head、tail 与完整输出

所有工具共享 `truncate.ts` 的两个常量：2000 行和 50KB（`packages/coding-agent/src/core/tools/truncate.ts:11`）。两个上限独立生效，先到者决定 `truncatedBy`。

`truncateHead()`（`packages/coding-agent/src/core/tools/truncate.ts:82`）适合 read、grep、find、ls：

1. 内容同时低于行数和字节上限时原样返回。
2. 第一行单独超过字节上限时返回空内容，并置 `firstLineExceedsLimit`，由 read 转成 bash 提示。
3. 否则从第一行开始累加完整行，超过任一上限就停止；不会返回半行。
4. 字节计数在每个非首行前加一个换行符；返回的 `outputBytes` 是 join 后的实际字节数。

`truncateTail()`（`packages/coding-agent/src/core/tools/truncate.ts:172`）适合 bash：

1. 从最后一行向前累加，直到行数或字节上限。
2. 不会返回半行，只有一个例外：当超限行是唯一内容，或它非空且其后只剩空行时，从该行尾部取 UTF-8 边界对齐的后缀，并置 `lastLinePartial`（`packages/coding-agent/src/core/tools/truncate.ts:216`）。这样输出不会只剩下空白行。
3. `truncateStringToBytesFromEnd()` 会跳过 UTF-8 续字节，避免切断多字节字符（`packages/coding-agent/src/core/tools/truncate.ts:256`）。

grep/find/ls 还有第三层限制：它们用 `truncateHead` 时把 `maxLines` 设为 `Number.MAX_SAFE_INTEGER`，只按 50KB 截断，因为条目数已由各自的 `limit` 控制。grep 的 500 字符行截断由 `truncateLine()` 单独完成（`packages/coding-agent/src/core/tools/truncate.ts:277`）。

```text
read / grep / find / ls            bash
        │                            │
        ▼                            ▼
  truncateHead                 truncateTail
  保留开头                     保留结尾
  第一行超限 → 空 + 提示       单行超限 → 可保留行尾片段
  不返回半行                   只在这一个边界返回半行
        │                            │
        └──────────┬─────────────────┘
                   ▼
        details.truncation + 内容提示
```

### OutputAccumulator：流式输出与临时文件

bash 不把全部输出堆在内存里。`OutputAccumulator` 用流式 `TextDecoder` 解码，维护一个受约束的尾部文本和累计计数（`packages/coding-agent/src/core/tools/output-accumulator.ts:35`）：

- 滚动尾部上限是 `maxBytes * 2`，超过后裁剪到 `maxBytes`，并记录裁剪点是否落在行边界（`packages/coding-agent/src/core/tools/output-accumulator.ts:173`、`packages/coding-agent/src/core/tools/output-accumulator.ts:195`）。
- 原始 chunk 在未超过阈值前留在 `rawChunks`；一旦总字节或行数超过限制，就创建临时文件，把已有 chunk 写入，此后新数据直接写文件（`packages/coding-agent/src/core/tools/output-accumulator.ts:247`、`packages/coding-agent/src/core/tools/output-accumulator.ts:253`）。
- `snapshot()` 对保留的尾部做 `truncateTail`，但用累计的 `totalLines`/`totalBytes` 覆盖结果，保证提示里的“总行数/总字节数”是完整输出的值（`packages/coding-agent/src/core/tools/output-accumulator.ts:89`）。
- `readFullOutput(1MB)` 在文件不超过 1MB 时全读；超过时读头尾各一半，插入 `[... N bytes omitted ...]`（`packages/coding-agent/src/core/tools/output-accumulator.ts:127`）。临时文件写失败时退回内存中的尾部，并明确标记省略。

这让模型上下文和进程内存都保持有界，同时把完整输出留在临时文件里；模型可以再用 read 或 bash 去读文件。

### 大输出如何提示模型

每个工具都把“被截断了”翻译成可执行的下一步，而不是静默丢数据：

| 工具 | 提示形态 | 代码位置 |
| --- | --- | --- |
| `read` | `Use offset=N to continue`；首行超限时给 `sed` 命令 | `packages/coding-agent/src/core/tools/read.ts:318` |
| `bash` | `Showing lines A-B of N. Full output: <path>`；超时/中止/退出码 | `packages/coding-agent/src/core/tools/bash.ts:378` |
| `grep` | 匹配上限、字节上限、单行截断三类提示 | `packages/coding-agent/src/core/tools/grep.ts:301` |
| `find` | 结果上限、字节上限 | `packages/coding-agent/src/core/tools/find.ts:331` |
| `ls` | 条目上限、字节上限 | `packages/coding-agent/src/core/tools/ls.ts:146` |

这些提示都拼进 `content`，因此会消耗上下文；`details.truncation` 等结构化字段只给 UI，不额外占用模型 token。bash 的 `structuredContent` 1MB 缓冲也不进入模型上下文。

### 文件变更队列与执行模式

`withFileMutationQueue()` 用两级串行化保护同一文件的 edit/write（`packages/coding-agent/src/core/tools/file-mutation-queue.ts:32`）：

- 先用 `registrationQueue` 串行化“查 realpath + 登记队列”这段异步操作（`packages/coding-agent/src/core/tools/file-mutation-queue.ts:5`、`packages/coding-agent/src/core/tools/file-mutation-queue.ts:33`）。
- 队列 key 优先用 `realpath()`，文件不存在时退回 `resolve()`；这样同一路径的 symlink 和真实文件会落到同一个队列（`packages/coding-agent/src/core/tools/file-mutation-queue.ts:16`）。
- 每个 key 维护一条 promise 链；新操作排在当前链之后，`finally` 中释放并删除空队列（`packages/coding-agent/src/core/tools/file-mutation-queue.ts:52`、`packages/coding-agent/src/core/tools/file-mutation-queue.ts:56`）。不同文件仍然并行。

它的边界也很清楚：只覆盖本进程内显式使用该队列的工具（edit、write），不是文件系统锁；bash、外部编辑器和另一个 pi 进程都不参与。由于内置工具都没有设置 `executionMode`，agent 默认的 `"parallel"` 生效（`packages/agent/src/agent.ts:261`）；一批工具调用可以并发，队列负责把同一文件的 edit/write 排成串行。只要批次里有一个工具声明 `executionMode: "sequential"`，整批才会改成顺序执行（`packages/agent/src/agent-loop.ts:527`）。

### output-guard 与用户 bash

`output-guard.ts` 不控制工具输出大小，它保护的是进程的 stdout 所有权：非交互模式调用 `takeOverStdout()` 后，`process.stdout.write` 被改写到 stderr，只有 `writeRawStdout()` 能写原始 stdout（`packages/coding-agent/src/core/output-guard.ts:45`、`packages/coding-agent/src/core/output-guard.ts:54`）。RPC/JSON 输出走串行队列，并对 `ENOBUFS`/`EAGAIN`/`EWOULDBLOCK` 重试（`packages/coding-agent/src/core/output-guard.ts:37`、`packages/coding-agent/src/core/output-guard.ts:85`）。这条保护避免插件的 `console.log` 或库的 stdout 写入污染 JSON/RPC 协议。

用户 `!` 命令的 `bash-executor.ts` 则负责另一套输出：剥 ANSI、去回车、清理二进制字符，保留 2×上限的滚动尾部，并在需要时写临时文件（`packages/coding-agent/src/core/bash-executor.ts:79`）。它和模型 bash 工具共用 `BashOperations`，但不是同一条格式化路径。

### 嵌套调用的记录上限

`ctx.executeTool()` 的嵌套调用不会进入 transcript，只在父结果的 `nestedCalls` 上留下一个有界记录（`packages/coding-agent/src/core/nested-tool-calls.ts:26`）：最多 256 次调用、每次参数 8KB、总参数 32KB、错误文本 500 字符；超过任一限制时把 `complete` 置为 false。它不参与工具输出的截断，但同样属于“防止工具层无限膨胀上下文”的设计。

## 系统提示词如何组装

### section 顺序与内容

`buildSystemPromptSections()` 返回一个按插入顺序排列的 `Record<string, string>`，除 `preamble` 外每段都用同名标签包起来（`packages/coding-agent/src/core/system-prompt.ts:146`）。默认顺序是：

```text
preamble                 无标签，固定人设
<tools>                  " - read: ..." 列表 + "Additional tools may be available."
<rules>                  工具 guideline + 全局 guideline + 两条默认规则
<docs>                   pi 自身文档/示例的绝对路径与阅读规则
<addendum>               appendSystemPrompt（可选）
<project_context>        AGENTS.md 等（可选）
<skills>                 available_skills（可选）
<model>                  当前模型名称/ID/提供商，随切模型动态更新（1.9.1 新增）
<cwd>                    工作目录（反斜杠归一为 /）
<custom_name>            扩展提供的 section（可选，按注册顺序）
```

具体来源：

- `preamble`：没有 `customPrompt` 时是固定的一句话（`packages/coding-agent/src/core/system-prompt.ts:174`）；有 `customPrompt` 时整段替换（`packages/coding-agent/src/core/system-prompt.ts:171`）。
- `tools`：只列 `declaredTools` 中有 `promptSnippet` 的工具；隐藏工具不列。列表末尾固定追加 `Additional tools may be available.`（`packages/coding-agent/src/core/system-prompt.ts:179`）。没有可见工具时显示 `(none)`。
- `rules`：`buildRules()` 先按工具组合加一条 shell 兜底规则，再加每个激活工具的 `promptGuidelines`，再加全局 `promptGuidelines`，最后去重后追加 `Be concise in your responses` 和 `Show file paths clearly when working with files`（`packages/coding-agent/src/core/system-prompt.ts:101`）。
- `docs`：由 `getReadmePath()`、`getDocsPath()`、`getExamplesPath()` 生成绝对路径，只有用户问 harness/SDK/扩展/TUI 等 pi 自身问题时才建议读（`packages/coding-agent/src/core/system-prompt.ts:181`）。
- `addendum`：`appendSystemPrompt` 非空时生成（`packages/coding-agent/src/core/system-prompt.ts:190`）。
- `project_context`：`renderProjectContext()` 生成 `Project-specific instructions and guidelines:` 加每个文件的 `<project_instructions path="...">`（`packages/coding-agent/src/core/system-prompt.ts:92`、`packages/coding-agent/src/core/system-prompt.ts:191`）。
- `skills`：只有 read 或 bash 被声明（或 selected 但被隐藏）且存在技能时生成；`formatSkillsForPrompt()` 的读取提示会按 `read`、`bash`、`indirect` 三态降级（`packages/coding-agent/src/core/system-prompt.ts:192`、`packages/coding-agent/src/core/skills.ts:364`）。
- `model`：由 `renderModel()` 生成当前模型名称与提供商（`packages/coding-agent/src/core/system-prompt.ts:140-143`、`packages/coding-agent/src/core/system-prompt.ts:202`），避免部分模型（如 Qwen4）在未点名时跳过推理。
- `cwd`：`cwd.replace(/\\/g, "/")`，保证跨平台文本稳定（`packages/coding-agent/src/core/system-prompt.ts:203`）。
- 自定义 section：名字必须匹配 `/^[a-z][a-z0-9_-]*$/`，且不能叫 `preamble`（`packages/coding-agent/src/core/system-prompt.ts:164`）；内容非空才加入，插入位置在 `cwd` 之后（`packages/coding-agent/src/core/system-prompt.ts:204`）。

### customPrompt、appendSystemPrompt、forceSystemPrompt

三者的作用范围不同，不能简单按“优先级”线性排列：

- **`customPrompt`**：替换默认的 preamble/tools/rules/docs 四段，但 `addendum`、`project_context`、`skills`、`cwd` 和自定义 section 仍会追加（`packages/coding-agent/src/core/system-prompt.ts:171`）。它通常来自 `--system-prompt`、项目 `.pi/SYSTEM.md` 或全局 `~/.pi/agent/SYSTEM.md`（`packages/coding-agent/src/core/resource-loader.ts:697`）；项目级文件受项目信任门控（`packages/coding-agent/src/core/resource-loader.ts:1255`）。因为 tools/rules 被跳过，自定义提示词必须自己重新声明工具使用规则。
- **`appendSystemPrompt`**：增量，不替换任何默认段，生成 `<addendum>`。它来自多个 `--append-system-prompt` 或 `APPEND_SYSTEM.md`，多个来源用 `\n\n` 连接（`packages/coding-agent/src/core/agent-session.ts:1842`）。
- **`forceSystemPrompt`**：整个请求头替换。`buildSystemPromptState()` 看到它就直接返回 `{ content: forced }`，不生成 sections（`packages/coding-agent/src/core/system-prompt.ts:223`）。它由 `before_agent_start` handler 返回 `systemPrompt` 设置（`packages/coding-agent/src/core/extensions/runner.ts:1473`）；多个 handler 依次执行，后返回 `systemPrompt` 的值覆盖先前值。
- **扩展 `sections`**：最后写入 `promptSections`，同名 section 会覆盖之前的值（`preamble` 除外）（`packages/coding-agent/src/core/system-prompt.ts:204`）。这给扩展留了改写 `tools`、`rules` 等段的口子，但也意味着扩展要对覆盖后的语义负责。

实际请求文本的优先级因此是：`forceSystemPrompt` 存在时整段替换；否则先用默认的 `preamble`/`tools`/`rules`/`docs` 四段，或用 `customPrompt` 替换这四段，再依次追加 `addendum`、`project_context`、`skills`、`cwd` 和扩展 section，同名 section 以扩展最后写入的为准。

`forceSystemPrompt` 不写入 transcript：session 仍然 diff 并持久化结构化 sections，只在请求投影时把系统消息折叠成一个头（`packages/coding-agent/src/core/agent-session.ts:1921`）。因此它对模型是“整段替换”，对会话记录仍然是“分段可回放”。如果 forced 文本变化，请求头文本随之变化，前缀缓存无法跨变化复用。

### 项目上下文注入

`AGENTS.md` 等文件在资源加载阶段读取，不经过系统提示词模板。`loadProjectContextFiles()` 的顺序是：先读 agentDir 下的全局上下文文件，再从 cwd 向上遍历，把祖先目录的文件插入到前面，最终按“根 → 当前目录”排列（`packages/coding-agent/src/core/resource-loader.ts:272`、`packages/coding-agent/src/core/resource-loader.ts:301`）。每个目录只取第一个命中的文件名，候选顺序是 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`（`packages/coding-agent/src/core/resource-loader.ts:215`）。

这层加载只受 `noContextFiles` 控制（`packages/coding-agent/src/core/resource-loader.ts:687`），不受项目信任影响；项目 `.pi/SYSTEM.md` 和 `.pi/APPEND_SYSTEM.md` 才要求项目被信任（`packages/coding-agent/src/core/resource-loader.ts:1255`、`packages/coding-agent/src/core/resource-loader.ts:1269`）。因此“拒绝信任”仍会让 AGENTS.md 进入 `<project_context>`，这与 `security.md` 的说明一致：上下文文件应视为不可信输入。

### 工具 snippet / guideline 如何进入提示词

工具定义里的 `promptSnippet` 和 `promptGuidelines` 不会进入工具参数 schema，而是由 session 收集成两个 map：

- `_toolPromptSnippets`：注册表中所有有 snippet 的工具（`packages/coding-agent/src/core/agent-session.ts:1833`）。
- `_toolPromptGuidelines`：所有有 guideline 的工具（`packages/coding-agent/src/core/agent-session.ts:1856`）。

`buildSystemPromptSections()` 只对 `selectedTools - hiddenTools` 里、且存在 snippet 的工具生成 `- name: snippet`；guideline 也只随激活工具进入 `<rules>`。所以：

- 未激活的 grep/find/ls 不会出现在默认提示词里，也不会把它们的 guideline 带进来。
- 自定义工具没有 `promptSnippet` 时不会出现在 `<tools>`，但它的 `description` 仍然会随工具声明发给模型。
- `prepareLoadout` 的 `hiddenDeclarations` 会让工具从 `<tools>` 和 `<rules>` 里消失，但它仍然可以执行；codemode 因此可以在自己的 description 里重新描述这些工具。
- bash/powershell 的 `PI_*` guideline 只在 `exposeSessionEnvironment` 为 true 时注入（`packages/coding-agent/src/core/tools/bash.ts:297`）。

### sections 设计与缓存

`SystemMessage.sections` 的契约是“有序、按名字替换、`null` 删除”（`packages/ai/src/types.ts:598`）。这带来三个直接后果：

1. **稳定前缀。** 每次只对变化的 section 生成 patch（`packages/coding-agent/src/core/system-prompt.ts:237`）；没有变化的工具集合和提示词不会重写整个头。
2. **工具声明是增量。** `declareToolChanges()` 把 `context.tools` 与 transcript 中已声明的集合做 diff，写成 `toolsAdded`/`toolsRemoved`，不重新发送全部工具（`packages/agent/src/agent-loop.ts:342`）。只重排同名工具不会产生 patch（`packages/coding-agent/src/core/agent-session.ts:1701`）。
3. **provider 能力决定代价。** 支持对话中 system message 的 provider 保留历史消息，更新就地生效，缓存前缀可以继续复用；不支持的需要 `collapseSystemMessages()` 把历史 system message 折叠成一个新的头（`packages/ai/src/utils/transcript.ts:108`），section 变化会使缓存前缀失效。工具声明的兼容模式也做了折中：在 `"additions"` 传输下，只有删除/重定义才折叠到头部，后续新增仍可挂在后面（`packages/ai/src/utils/transcript.ts:249`）。

```text
第一次请求                          后续请求（仅 tools 变化）
┌────────────────────────┐         ┌────────────────────────┐
│ system                 │         │ system (unchanged)     │
│  content = ""          │         │  sections = 原值        │
│  sections:             │   diff  │                        │
│   preamble             │  ────►  │ system patch           │
│   tools                │         │  sections: { tools }   │
│   rules                │         │  toolsRemoved: [...]   │
│   docs                 │         │  toolsAdded: [...]     │
│   cwd                  │         └────────────────────────┘
│  toolsAdded: 4 个工具   │
└────────────────────────┘
```

## 工具结果如何渲染

renderer 是 `ToolDefinition` 的可选字段，不参与 agent loop。TUI 的 `ToolExecutionComponent` 从 session 的扩展 runner 解析 renderer：扩展 resolver 先执行，最后回退到内置 renderer（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:2468`）。

调用 renderer 的契约是：

```ts
renderCall(args, theme, context): Component
renderResult({ content, details }, { expanded, isPartial }, theme, context): Component
```

`renderResult` 只拿到 `content` 和 `details`，`isError` 不在 result 参数里，而在 `context.isError`（`packages/coding-agent/src/modes/interactive/components/tool-execution.ts:326`）。`context` 还提供 `args`、`toolCallId`、`state`、`cwd`、`executionStarted`、`argsComplete`、`isPartial`、`expanded`、`showImages`、`durationMs`、`outputPad` 和 `invalidate()`（`packages/coding-agent/src/modes/interactive/components/tool-execution.ts:122`）。同一个工具调用的 call/result 共享 `state`，所以 edit 可以把预览组件存在 `state.callComponent` 里。

默认渲染壳是一个 `Box`，背景由状态决定：执行中是 `toolPendingBg`，成功是 `toolSuccessBg`，失败是 `toolErrorBg`（`packages/coding-agent/src/modes/interactive/components/tool-execution.ts:283`）。`renderShell: "self"` 的工具自己画框，目前内置工具里只有 edit 使用（`packages/coding-agent/src/core/tools/edit.ts:152`）。renderer 抛异常时，组件回退到通用文本渲染，不会让整个 TUI 崩掉（`packages/coding-agent/src/modes/interactive/components/tool-execution.ts:309`、`packages/coding-agent/src/modes/interactive/components/tool-execution.ts:335`）。

几个与工具契约直接相关的渲染行为：

- `read`：成功且未展开时只显示调用头，不复制文件内容；错误态未展开时显示前 10 行，展开后按文件扩展名做语法高亮；`details.truncation` 转成警告行（`packages/coding-agent/src/core/tools/renderers/read.ts:122`）。
- `bash`：非展开状态用 `VisualLinePreview` 保留末尾 5 行（`packages/coding-agent/src/core/tools/renderers/bash.ts:18`），因为错误通常在尾部；截断信息和完整输出路径显示为 warning（`packages/coding-agent/src/core/tools/renderers/bash.ts:75`）。
- `edit`：参数完整后先异步 `computeEditsDiff()` 计算预览，执行完成后如果结果 diff 与预览不同再更新；失败时优先显示结果文本，避免重复预览里的同一错误（`packages/coding-agent/src/core/tools/renderers/edit.ts:186`）。
- `write`：在调用阶段直接展示待写入内容的前 10 行，并按扩展名高亮；结果只在错误时显示文本（`packages/coding-agent/src/core/tools/renderers/write.ts:108`）。
- `grep`/`find`/`ls`：调用头展示 pattern/path/limit；非展开时分别预览 15/20/20 行，展开后显示全部；截断和上限显示为 warning（`packages/coding-agent/src/core/tools/renderers/grep.ts:49`、`packages/coding-agent/src/core/tools/renderers/find.ts:46`、`packages/coding-agent/src/core/tools/renderers/ls.ts:39`）。

渲染失败或没有 renderer 时，`createResultFallback()` 取 `getTextOutput()` 的纯文本，剥 ANSI、清理二进制字符、按 `showImages` 决定图片是否用占位符，然后截到 10 行（`packages/coding-agent/src/core/tools/render-utils.ts:53`）。这条 fallback 保证第三方工具即使完全不提供 renderer，也能在 TUI 里看到结果。

工具结果进入会话的路径与渲染无关：agent loop 在 `message_end` 时把 `ToolResultMessage` 追加到 session（`packages/coding-agent/src/core/agent-session.ts:1239`），session manager 再把它作为 message entry 持久化（`packages/coding-agent/src/core/session-manager.ts:1243`）。`nestedCalls` 在 `message_start` 时挂到结果消息上，随后随消息一起落盘（`packages/coding-agent/src/core/agent-session.ts:1197`）。

## 安全边界与设计权衡

### 没有权限系统意味着什么

内置工具的实现里没有 permission/approval 分支。工具被调用时直接执行；执行前由 agent loop 做未知工具检查、参数 schema 校验和 `prepareArguments` 整形，失败都会变成 error toolResult。真正能代表外部策略的只有 `beforeToolCall` 扩展 hook：它可以返回 `{ block: true, reason }`，agent loop 把它变成一条 error toolResult（`packages/agent/src/agent-loop.ts:754`）。这是扩展能力，不是内置策略。

项目信任在资源加载层解决：`resolveProjectTrust()` 决定 `settingsManager.setProjectTrusted()` 的值（`packages/coding-agent/src/core/resource-loader.ts:559`），从而影响项目设置、扩展、`.pi/SYSTEM.md` 等资源的加载。它不影响工具执行时的文件访问权限。`read`/`write`/`edit`/`grep`/`find`/`ls` 只拿到 cwd 和 path，没有 trust 参数；`bash` 也只拿到 cwd、env 和命令。

### 路径、cwd 与环境

cwd 只是默认基准，不是边界。`resolveToCwd()` 调用 `resolvePath()`，相对路径拼接 base，绝对路径直接采用，`..` 由 Node 的 `path.resolve` 归一化，没有 `isPathWithin(cwd, resolved)` 检查（`packages/coding-agent/src/utils/paths.ts:147`）。因此：

- `read` 可以读 cwd 外的文件，还会尝试 macOS 文件名变体（`packages/coding-agent/src/core/tools/path-utils.ts:86`）。
- `write` 可以写绝对路径并自动创建父目录；`edit` 也接受绝对路径，但要求文件已经存在。两者都没有工作区围栏。
- `grep`/`find`/`ls` 可以搜索任意存在且可访问的路径。
- `bash` 的 cwd 存在性检查只验证目录存在，不限制命令访问其他路径（`packages/coding-agent/src/core/tools/bash.ts:125`）。

bash 的环境继承同样没有安全过滤：`getShellEnv()` 展开 `process.env`，只补 bin 目录；`resolveSpawnContext()` 只清理五个 `PI_*`（`packages/coding-agent/src/utils/shell.ts:228`、`packages/coding-agent/src/core/tools/bash.ts:233`）。父进程里的 API key、代理、SSH agent 等对命令可见。工具层没有内置沙箱；隔离需要容器、虚拟机或外部策略层。

### 设计权衡

**为什么工具薄。** `grep`/`find` 复用 ripgrep/fd 而不是自研遍历，直接获得 ignore 规则、glob 语义和平台适配；代价是依赖外部二进制，需要 `ensureTool()` 的下载/离线/架构回退逻辑。`bash` 作为通用逃生口，避免为每种操作造专用工具；代价是模型可以用它做任何事，工具层的安全边界更薄。

**为什么 edit 用精确匹配而不是 AST。** 精确文本匹配与语言无关，不需要为每种语言引入 parser，也不会因为格式化或注释改变语义。模糊规范化只处理模型常见的转写偏差（空白、智能引号、破折号、Unicode 空格），然后用唯一性和重叠检查把“精确”重新加回来。代价是不能做语义重构，大段 `oldText` 容易撞上重复文本；`edits[]` 的批处理和“合并相邻改动”的 guideline 是在这个约束下的折中。先算 diff 再写文件，避免了“写成功但 diff 失败”的不一致。

**截断的取舍。** 行数和字节数是廉价、可预测的上界，不需要 tokenizer，也不会因模型不同而漂移；缺点是与真实 token 数不完全对应。read 用 head 是为了顺序阅读和 `offset` 续读；bash 用 tail 是因为错误和最终结果通常在末尾。完整输出写临时文件，让“上下文有界”和“信息不丢失”同时成立，代价是多一次磁盘写入和一条需要模型主动读取的路径。首行超过 50KB 时 read 直接放弃并给出 bash 命令，是对“绝不返回半行”的坚持。

**并发与提示词结构。** 文件队列按 realpath 串行化，只保护 edit/write 的本进程竞争，保留了不同文件之间的并行；没有跨进程锁，也没有版本检查，换来的是实现简单和没有锁泄漏。系统提示词拆成带标签的 section，是为了让保持不变的前缀继续命中缓存，同时让工具/规则的变化以最小 patch 进入 transcript；代价是 transcript 和 provider 适配层要理解 section、toolsAdded/removed 和 forced prompt 三种投影。

## 代码地图

```text
packages/coding-agent/src/core/
├── tools/
│   ├── index.ts                     八个工具名、定义/AgentTool 工厂、coding/read-only 组合
│   ├── tool-definition-wrapper.ts   ToolDefinition ⇄ AgentTool 桥接
│   ├── read.ts                      文本/图片读取、流式行选择、续读提示
│   ├── bash.ts                      shell 执行、超时/中止、输出累积、错误翻译
│   ├── powershell.ts                Windows shell 适配与 5.1 退出码修正
│   ├── edit.ts                      精确/模糊替换、BOM/行尾、diff、队列
│   ├── edit-diff.ts                 匹配、重叠检查、窗口化 diff
│   ├── write.ts                     覆盖写、递归建目录、队列
│   ├── grep.ts                      ripgrep JSON 流、限制与提示
│   ├── find.ts                      fd glob、gitignore、Windows minimatch
│   ├── ls.ts                        readdir + stat 的目录列举
│   ├── truncate.ts                  head/tail/line 截断常量与算法
│   ├── output-accumulator.ts        流式尾部、临时文件、1MB 完整输出
│   ├── file-mutation-queue.ts       按 realpath 串行化同文件修改
│   ├── path-utils.ts                cwd 解析、macOS 文件名兼容
│   └── renderers/                   TUI renderer，按工具拆分
├── system-prompt.ts                 section 构造、规则、上下文、diff
├── agent-session.ts                 注册表、loadout、prompt 重建与投影
├── output-guard.ts                  stdout 所有权与原始协议输出
├── bash-executor.ts                 用户 ! 命令的输出清洗与执行
└── nested-tool-calls.ts             ctx.executeTool() 的有界记录

相邻：
packages/agent/src/agent-loop.ts     工具调度、参数校验、toolsAdded/Removed
packages/agent/src/types.ts          AgentTool / AgentToolResult
packages/ai/src/utils/transcript.ts  system message 折叠与工具声明投影
packages/ai/src/utils/text.ts        sections → 完整提示词文本
packages/coding-agent/src/utils/shell.ts        shell/PowerShell 解析、环境、进程树
packages/coding-agent/src/utils/tools-manager.ts rg/fd 查找与下载
```

## 继续阅读

- [pi-agent-core：Agent 运行时](./agent-core.md)：`AgentTool` 的调用流水线、`beforeToolCall`/`afterToolCall`、parallel/sequential 的完整时序。
- [coding-agent：CLI 与运行模式](./coding-agent.md)：`--tools`、`defaultTools`、TUI/print/RPC 如何进入同一套 session。
- [会话、持久化与压缩](./sessions.md)：toolResult 如何进入 session entry，压缩如何重写上下文。
- [pi-tui：终端渲染引擎](./tui.md)：`Component` 契约、行级差量与 renderer 的落点。
- [扩展生态与 Pi 包](./extensions.md)：`registerTool()`、`prepareLoadout`、`tool_call` 拦截和自定义 renderer。
