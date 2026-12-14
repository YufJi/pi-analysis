# 扩展生态：从扩展 API 到 Pi 包

> 分析基线：pi 1.9.1 · commit 7cf495dd7。文中的行号以该提交为准。

Pi 的扩展不是 DSL，也不是 JSON 配置，而是由 jiti 在宿主进程里加载的 TypeScript 模块。模块默认导出工厂函数，工厂拿到一个 `ExtensionAPI`，可以注册工具、命令、快捷键、CLI 参数、事件处理器、消息渲染器，也可以注册模型 provider、MCP server 和虚拟模型。Pi 本身只保留最小的工具集与会话机制，大量产品能力——权限弹窗、subagent、计划模式、MCP、codemode——都以扩展或 Pi 包的形式出现。

这个设计带来一个必须正视的结果：扩展代码拥有与 pi 进程相同的权限。项目信任只能决定“是否加载项目里的扩展与资源”，不能限制扩展加载后做什么。理解扩展生态，既要看 `ExtensionAPI` 暴露了什么，也要看内核在加载、事件分发、工具调用和重载时实际做了什么。

本文的核心结论：

1. **扩展是进程内模块，不是沙箱插件。** jiti 负责 TypeScript 转译与模块映射，扩展默认导出工厂函数，工厂可以同步或异步（`packages/coding-agent/src/core/extensions/loader.ts:594-625`、`packages/coding-agent/src/core/extensions/types.ts:2064`）。
2. **加载分两遍。** 第一遍在项目信任决议前，只加载用户/全局、CLI 来源与 inline 工厂，用来处理 `project_trust`；第二遍在信任确定后加载项目扩展、Pi 包与内建扩展，inline 工厂按预加载结果复用或首次加载（`packages/coding-agent/src/core/resource-loader.ts:541-561`、`packages/coding-agent/src/core/resource-loader.ts:799-841`）。
3. **内核只提供机制。** 事件、工具、UI、provider 都是通用接口；权限判断、工具发现、MCP 连接策略由扩展实现。`tool_call` 处理器抛错会阻断工具执行，其他事件处理器的异常通常被记录后继续（`packages/coding-agent/src/core/extensions/runner.ts:1262-1280`、`packages/coding-agent/src/core/agent-session.ts:763-768`）。
4. **内建能力也是扩展。** MCP、codemode、tool-search、llama 都是 `builtin:true` 的内建扩展，通过同一套 `ExtensionAPI` 装载；它们可以被同名扩展替换，也可以被设置禁用（`packages/coding-agent/src/extensions/index.ts:7-14`）。
5. **热重载是运行时替换，不是模块热更新。** `/reload` 要求会话空闲，重建扩展运行时，旧上下文立即失效；扩展必须把清理逻辑放在 `session_shutdown`，不能持有旧 `ctx`（`packages/coding-agent/src/core/agent-session.ts:3897-3938`、`packages/coding-agent/src/core/extensions/runner.ts:735-742`）。

## 扩展的加载与生命周期

最小的扩展是一个模块，默认导出工厂函数：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "hello",
    label: "Hello",
    description: "Return a greeting",
    parameters: Type.Object({ name: Type.String() }),
    async execute(_toolCallId, { name }) {
      return {
        content: [{ type: "text", text: `Hello, ${name}!` }],
        details: {},
      };
    },
  });
}
```

工厂在 jiti 中执行，`registerTool()` 只是把定义写入当前扩展的 map；真正的工具调用要等 runner 绑定并进入 agent 循环后才发生。下面按“发现、信任、初始化、绑定、重载”拆开看。

### 先看全景

```text
进程启动 / 新会话
  │
  ├─ SettingsManager + CLI 参数
  │
  ├─ DefaultResourceLoader.reload()
  │    │
  │    ├─ loadProjectTrustExtensions()         强制 untrusted，只加载全局 + CLI + inline
  │    │    └─ resolveProjectTrusted()
  │    │         ├─ 已加载扩展的 project_trust 处理器
  │    │         ├─ trust.json 中最近的祖先记录
  │    │         ├─ defaultProjectTrust: ask / always / never
  │    │         └─ 有 UI 时询问用户
  │    │
  │    ├─ packageManager.resolve()             安装缺失的 npm / git 包
  │    │    └─ 收集 extensions / skills / prompts / themes
  │    │
  │    ├─ loadExtensionsCached(paths)          jiti 导入模块，调用工厂
  │    │    └─ factory(pi) 注册工具、命令、事件
  │    │
  │    ├─ builtin:<name> 工厂                   MCP / codemode / tool-search / llama
  │    ├─ inline 工厂                          SDK 或 CLI 直接传入
  │    ├─ loadSkills / loadPromptTemplates / loadThemes
  │    │
  │    └─ session.bindExtensions()
  │         ├─ 设置 UI 上下文与 mode
  │         ├─ emit session_start
  │         └─ emit resources_discover → extendResources
  │
  ├─ 运行：输入 → 命令 / 输入事件 → 模板展开 → before_agent_start
  │
  ├─ /reload：session_shutdown → invalidate → 重载设置与资源
  │            → 重建运行时 → session_start → resources_discover
  │
  └─ 退出 / 会话替换：session_shutdown → 进程退出或新运行时
```

这张图的每一步都能在代码里找到对应：预信任加载在 `packages/coding-agent/src/core/resource-loader.ts:541-547`，信任决议在 `packages/coding-agent/src/core/project-trust.ts:48-97`，包解析与安装在 `packages/coding-agent/src/core/package-manager.ts:1023-1091`，扩展装载在 `packages/coding-agent/src/core/extensions/loader.ts:711-751`，会话绑定在 `packages/coding-agent/src/core/agent-session.ts:3490-3515`。

### 发现：一层目录，四种入口

`discoverAndLoadExtensions` 只扫描一层，不做递归。每个直接子项可以是：

1. `.ts` 或 `.js` 文件——直接把文件当作扩展入口（`packages/coding-agent/src/core/extensions/loader.ts:839-842`）。
2. 含 `index.ts` 或 `index.js` 的目录（`packages/coding-agent/src/core/extensions/loader.ts:803-811`）。
3. 含 `package.json` 且声明了 `pi.extensions` 的目录；每个声明路径都会被解析，存在的路径才会被采用（`packages/coding-agent/src/core/extensions/loader.ts:784-801`）。
4. `builtin:<name>` 形式的合成路径；它不对应磁盘文件，由内建扩展表提供工厂（`packages/coding-agent/src/core/resource-loader.ts:766-797`）。

默认发现位置是项目 `.pi/extensions/` 和全局 `~/.pi/agent/extensions/`，然后才是设置与 `-e` 给出的显式路径（`packages/coding-agent/src/core/extensions/loader.ts:884-908`）。显式路径如果是目录，先尝试 manifest/index，再退回目录扫描；如果是文件则直接加入。`package.json` 的读取逻辑很窄：只接受 `pi` 对象下的 `extensions`、`skills`、`prompts`、`themes` 与 `changelogPath`，且资源字段必须是字符串数组（`packages/coding-agent/src/core/pi-manifest.ts:4-41`）。

内建扩展不参与上面的目录发现。它们是 `main.ts` 传给资源加载器的 `InlineExtension` 列表，声明 `builtin: true` 后由 `builtin:<name>` 资源路径启用；内建扩展对启动列表隐藏，并且要等信任解析完成后才加载（`packages/coding-agent/src/extensions/index.ts:7-14`、`packages/coding-agent/src/core/extensions/types.ts:2086-2094`）。

SDK 的默认路径不同：`createAgentSession()` 在没有传入 `resourceLoader` 时会创建 `DefaultResourceLoader`，但没有内建扩展工厂，因此默认不加载 MCP、codemode、tool-search 或 llama（`packages/coding-agent/src/core/sdk.ts:177-204`）。SDK 使用者要自己把工厂传进 `extensionFactories`。

### 导入：jiti 解决的三件事

`loadExtensionModule` 只在第一次加载某个路径时创建 jiti 实例，并把扩展路径规范化后 `import`，取默认导出（`packages/coding-agent/src/core/extensions/loader.ts:594-625`）。它解决三个问题：

- **TypeScript 直接运行。** 用户不需要预编译，`.ts` 也能被加载；Node 源码运行时开启 `tsconfigPaths`，未打包的 Node 构建使用 dist 别名，编译后的 Bun/SEA 二进制使用静态 jiti 入口（`packages/coding-agent/src/core/extensions/loader.ts:602-614`）。
- **模块解析与宿主一致。** 扩展 import 的 `@earendil-works/pi-ai`、`pi-agent-core`、`pi-tui`、`pi-coding-agent`、`typebox` 会被映射到宿主自己的副本，避免出现第二份类、注册表和初始化逻辑（`packages/coding-agent/src/core/extensions/virtual-modules.ts:14-42`、`packages/coding-agent/src/core/extensions/loader.ts:107-130`）。
- **代码只加载一次。** jiti 的 `moduleCache: false` 让每次 import 都重新执行模块；loader 自己维护一个按路径、cwd 和 generation 失效的工厂缓存，避免同一轮加载中重复转译（`packages/coding-agent/src/core/extensions/loader.ts:137-159`、`packages/coding-agent/src/core/extensions/loader.ts:611-623`）。

`@earendil-works/pi-ai` 这个映射不是原样转发。扩展拿到的是一个兼容视图：pi-ai 的 compat 入口，加上 TypeBox 的 `Type`、`Static`、`TSchema`，再加一个自定义 `StringEnum`（`packages/coding-agent/src/core/extensions/pi-ai-extension-view.ts:1-28`）。这是为了兼容仍使用旧全局 API 和旧 TypeBox 再导出的扩展；新代码应直接从 `typebox` 导入 schema。

### 初始化：工厂成功才提交

`initializeExtension` 先创建一个空的 `Extension` 记录，再创建该扩展专属的 `ExtensionAPI`，然后 `await factory(api)`，最后调用 `load.commit()`；工厂抛错则 `load.discard()`（`packages/coding-agent/src/core/extensions/loader.ts:648-667`）。提交之前：

- 事件处理器、工具、命令、快捷键、flag 可以写入各自的 map。
- `registerProvider`、`registerMcpServer`、`registerVirtualModel` 等动作会进入待提交队列；工厂失败时这些注册不会泄漏到共享运行时（`packages/coding-agent/src/core/extensions/loader.ts:263-281`、`packages/coding-agent/src/core/extensions/loader.ts:565-583`）。
- `pi.sendMessage`、`pi.getSettings` 等动作方法此时仍是抛错 stub。内核明确禁止扩展在加载阶段访问会话状态（`packages/coding-agent/src/core/extensions/loader.ts:165-248`）。

工厂可以是异步的，`await factory(api)` 会等它完成，然后才继续下一个扩展（`packages/coding-agent/src/core/extensions/loader.ts:658-660`）。因此“先拉取远程模型列表，再注册 provider”这种初始化是可行的，但这也意味着一个慢工厂会拖慢整个启动。

### 绑定：把共享运行时接上会话

所有扩展共享一个 `ExtensionRuntime`。runner 构造后通过 `bindCore()` 把动作实现、上下文 getter、provider 注册函数填进去，并冲刷加载阶段排队的 provider 与虚拟模型注册（`packages/coding-agent/src/core/extensions/runner.ts:422-557`）。之后在 `AgentSession.bindExtensions()` 中：

1. 绑定 UI 上下文与 `mode`（`tui` / `rpc` / `json` / `print`）。
2. 绑定命令上下文动作（新建会话、fork、导航、reload）。
3. 注册错误监听器。
4. 发出 `session_start`。
5. 调用 `resources_discover`，把扩展追加的 skill/prompt/theme 路径交给资源加载器，并重建系统提示词（`packages/coding-agent/src/core/agent-session.ts:3490-3539`）。

注意 `session_start` 是整个运行时启动后的事件，不是进程启动事件。`/reload`、新建、恢复、fork 都会产生一次 `session_start`，原因放在 `reason` 字段（`packages/coding-agent/src/core/extensions/types.ts:785-792`）。

### 重载与卸载：整体替换

`/reload` 的实现是重建，而不是局部热更新。`AgentSession.reload()` 先检查是否正在流式输出或压缩；然后发出 `session_shutdown(reason: "reload")`，调用旧 runner 的 `invalidate()`，重载设置与资源加载器，重建运行时，再发出 `session_start(reason: "reload")` 与 `resources_discover(reason: "reload")`（`packages/coding-agent/src/core/agent-session.ts:3897-3938`）。资源加载器在首次重载后会清空扩展工厂缓存（`packages/coding-agent/src/core/resource-loader.ts:552-554`）。

“卸载”没有单独 API。扩展无法注销自己的工具；MCP 扩展在服务器撤下工具时，只能重新注册一个 `exposure: "hidden"` 的定义来让旧名字不可达（`packages/coding-agent/src/extensions/mcp/index.ts:471-475`）。单扩展卸载的实际边界是进程退出或整个运行时替换。

旧上下文在替换后立即失效。`invalidate()` 会给共享运行时写入 stale 消息，之后任何 `ctx` getter 或 `pi` 动作都会抛错；事件总线订阅也会被取消（`packages/coding-agent/src/core/extensions/loader.ts:202-209`、`packages/coding-agent/src/core/extensions/runner.ts:735-748`）。扩展不能把 `pi` 或 `ctx` 存到模块级变量里跨 reload 使用；需要在替换后继续的工作应放进 `ctx.newSession`/`fork`/`switchSession` 的 `withSession` 回调，或等待新的 `session_start`。

### 失败隔离

加载失败按扩展隔离：`loadExtension` 捕获模块导入和工厂执行的异常，返回 `{ extension: null, error }`，`loadExtensionsInternal` 记录错误并继续下一个路径（`packages/coding-agent/src/core/extensions/loader.ts:669-692`、`packages/coding-agent/src/core/extensions/loader.ts:726-743`）。失败的工厂已经注册的内容会被丢弃，不会留下半个扩展。

运行期失败按事件隔离，但有两个例外：

- 绝大多数事件处理器在 `try/catch` 中执行，异常通过 `emitError()` 上报，事件继续分发给后面的处理器（例如 `packages/coding-agent/src/core/extensions/runner.ts:1124-1134`、`packages/coding-agent/src/core/extensions/runner.ts:1236-1246`）。
- `tool_call` 处理器没有 `try/catch`，异常会传回 AgentSession，后者把工具调用变成失败并阻止执行（`packages/coding-agent/src/core/extensions/runner.ts:1262-1280`、`packages/coding-agent/src/core/agent-session.ts:750-768`）。这是有意的 fail-closed：权限扩展在自身出错时不应放行。
- `user_bash` 同理，非法结果或抛错会向调用方传播（`packages/coding-agent/src/core/extensions/runner.ts:1282-1310`）。

### 三个辅助模块分别解决什么

| 模块 | 解决的问题 | 关键点 |
| --- | --- | --- |
| `wrapper.ts` | 把扩展的 `ToolDefinition` 适配成 agent-core 的 `AgentTool` | 只负责在 `execute()` 时注入 runner 创建的 `ExtensionToolContext`；`tool_call`/`tool_result` 拦截不在这里，而在 AgentSession 的 agent hooks 中（`packages/coding-agent/src/core/extensions/wrapper.ts:1-29`、`packages/coding-agent/src/core/agent-session.ts:732-743`） |
| `runner.ts` | 事件分发、上下文创建、命令/快捷键/渲染器聚合、provider 冲刷 | 持有扩展列表与共享运行时；所有 `emitXxx` 方法集中处理顺序、返回值和错误（`packages/coding-agent/src/core/extensions/runner.ts:365-420`） |
| `virtual-modules.ts` | 编译二进制和单文件分发中的模块解析 | 把宿主已打包的模块作为虚拟模块喂给 jiti，扩展不需要在磁盘上找到这些包（`packages/coding-agent/src/core/extensions/virtual-modules.ts:14-42`） |

`jiti-loader.ts` 与 `jiti-static-loader.ts` 只是两个极薄的入口：普通 Node 用 lazy transform，只有需要转译时才加载 Babel；编译后的 Bun/SEA 用 `jiti/static`，让打包器把 Babel 嵌进去（`packages/coding-agent/src/core/extensions/jiti-loader.ts:1-3`、`packages/coding-agent/src/core/extensions/jiti-static-loader.ts:1-3`）。真正决定用哪个入口的是 loader 里的 `usesEmbeddedModules`（`packages/coding-agent/src/core/extensions/loader.ts:45-57`）。

## ExtensionAPI 的能力面

`ExtensionAPI` 是一个很大的接口，但可以按用途分组。分组本身比逐个数方法更有意义，因为每一组对应内核里不同的生命周期与权限边界。

| 组 | 代表方法 | 作用与约束 |
| --- | --- | --- |
| 事件订阅 | `on(event, handler)` | 返回取消订阅函数；事件名是字面量联合，handler 的返回值类型随事件变化（`packages/coding-agent/src/core/extensions/types.ts:1651-1723`） |
| 工具 | `registerTool(definition)` | 注册模型可调用的工具；参数 schema 必须是对象 TypeBox schema（`packages/coding-agent/src/core/extensions/types.ts:1725-1732`、`packages/coding-agent/src/core/extensions/loader.ts:302-314`） |
| 命令 / 快捷键 / flag | `registerCommand`、`registerShortcut`、`registerFlag` | 命令是 `/name`；快捷键进入 TUI 键位表；flag 可被 CLI 读取（`packages/coding-agent/src/core/extensions/types.ts:1734-1767`） |
| 渲染 | `registerMessageRenderer`、`registerMarkdownTransformer`、`registerEntryRenderer`、`registerToolRenderer` | 只影响显示，不改变模型上下文；自定义消息渲染器只对 `CustomMessage` 生效（`packages/coding-agent/src/core/extensions/types.ts:1769-1786`） |
| 会话动作 | `sendMessage`、`sendUserMessage`、`appendEntry`、`setSessionName`、`setLabel`、`exec` | 直接操作会话；`sendUserMessage` 可以触发新一轮，`exec` 直接执行子进程（`packages/coding-agent/src/core/extensions/types.ts:1788-1831`） |
| 工具集 | `getActiveTools`、`getAllTools`、`setActiveTools` | 控制“声明给模型的工具集合”；`codemode`/`deferred` 工具即使不 active 也可被脚本或 tool search 调用（`packages/coding-agent/src/core/extensions/types.ts:1833-1849`） |
| 设置与命令列表 | `getSettings`、`getCommands` | 读取合并后的设置与当前会话可用的 slash command（`packages/coding-agent/src/core/extensions/types.ts:1837-1849`） |
| 模型与思考级别 | `setModel`、`getThinkingLevel`、`setThinkingLevel` | 只影响当前会话，不修改新会话默认值；`setModel` 在 provider 未认证时返回 false（`packages/coding-agent/src/core/extensions/types.ts:1851-1868`） |
| Provider | `registerProvider`、`unregisterProvider` | 注册或覆盖 provider、模型、OAuth、`streamSimple`、图片与分类器实现（`packages/coding-agent/src/core/extensions/types.ts:1870-1942`） |
| MCP | `registerMcpServer`、`unregisterMcpServer`、`getMcpServers` | 注册只在当前会话有效，不写入 `mcp.json`；同名文件配置优先（`packages/coding-agent/src/core/extensions/types.ts:1944-1968`） |
| 虚拟模型 | `registerVirtualModel`、`unregisterVirtualModel` | 注册可选择的目录条目，把请求路由到物理模型（`packages/coding-agent/src/core/extensions/types.ts:1970-1982`） |
| 事件总线 | `events` | 扩展之间通信；handler 抛错会走扩展错误上报，而不是直接打印到 TUI（`packages/coding-agent/src/core/extensions/types.ts:1984-1985`、`packages/coding-agent/src/core/extensions/loader.ts:537-562`） |

### Context 的四种形态

扩展作者最常接触的不是 `ExtensionAPI`，而是事件处理器第二个参数 `ctx`。内核按调用场景提供四种上下文：

| 类型 | 额外能力 | 典型场景 |
| --- | --- | --- |
| `ExtensionContext` | UI、mode、cwd、只读会话、模型、思考级别、`isIdle`、`abort`、`getContextUsage`、`compact`、`getSystemPrompt` | 事件处理器、工具执行的基础上下文（`packages/coding-agent/src/core/extensions/types.ts:356-396`） |
| `ExtensionToolContext` | `tools`、`executeTool` | 工具的 `execute()`；嵌套调用经过同一套校验、hooks 与权限检查（`packages/coding-agent/src/core/extensions/types.ts:406-426`） |
| `ExtensionCommandContext` | `getSystemPromptOptions`、`waitForIdle`、`newSession`、`fork`、`navigateTree`、`switchSession`、`reload` | 用户主动执行的 `/command`，这些操作不能在任意事件里安全调用（`packages/coding-agent/src/core/extensions/types.ts:428-466`） |
| `ReplacedSessionContext` | `sendMessage`、`sendUserMessage` | 会话替换完成后传给 `withSession` 的新上下文（`packages/coding-agent/src/core/extensions/types.ts:468-483`） |

`ExtensionContext` 的字段大多是 getter，读取时才解析当前 runner 的状态，所以同一个字段在不同时间可能返回不同值。`signal` 只在流式输出期间存在；`getContextUsage()` 在刚压缩后可能返回 `tokens: null`（`packages/coding-agent/src/core/extensions/types.ts:337-395`）。

### UI 能力面

`ExtensionUIContext` 是 API 中最大的一块，覆盖四类能力：

- **对话框**：`select`、`confirm`、`input` 返回 Promise，支持 `signal`、`timeout` 与 `blockedKind`；`editor` 只接受标题和预填文本，没有这些选项（`packages/coding-agent/src/core/extensions/types.ts:174-182`、`packages/coding-agent/src/core/extensions/types.ts:120-131`）。
- **终端外观**：`notify`、`setStatus`、`setWorkingMessage`、`setWorkingIndicator`、`setWidget`、`setFooter`、`setHeader`、`setTitle`、`setHiddenThinkingLabel`（`packages/coding-agent/src/core/extensions/types.ts:184-236`）。
- **编辑器与组件**：`custom`、`pasteToEditor`、`setEditorText`、`getEditorText`、`addAutocompleteProvider`、`setEditorComponent`；`custom` 接收 TUI、主题、键位管理器和 `done` 回调，可做全屏界面或 overlay（`packages/coding-agent/src/core/extensions/types.ts:238-312`）。
- **主题与显示状态**：`theme`、`getAllThemes`、`getTheme`、`setTheme`、`getToolsExpanded`、`setToolsExpanded`（`packages/coding-agent/src/core/extensions/types.ts:314-330`）。

这些方法不是每个模式都支持。`ctx.mode` 与 `ctx.hasUI` 是扩展作者必须检查的两个字段：`tui` 有完整终端 UI，`rpc` 有对话框和通知但没有终端组件，`json`/`print` 使用 no-op UI（`packages/coding-agent/src/core/extensions/types.ts:354-362`、`packages/coding-agent/src/core/extensions/runner.ts:332-363`）。

### compaction 与 system prompt 在哪里

`ExtensionAPI` 没有 `compact` 或 `setSystemPrompt` 方法，它们分别通过 `ctx` 和事件完成：

- `ctx.compact(options)` 触发压缩，不等待完成；结果通过 `session_compact` 或 `session_compact_failed` 事件通知（`packages/coding-agent/src/core/extensions/types.ts:345-349`、`packages/coding-agent/src/core/extensions/types.ts:828-852`）。
- `session_before_compact` 处理器可以取消压缩，或直接返回一个 `CompactionResult` 来接管压缩内容（`packages/coding-agent/src/core/extensions/types.ts:815-826`、`packages/coding-agent/src/core/extensions/types.ts:1545-1548`）。
- `before_agent_start` 拿到可变的 `systemPromptOptions`，可以修改工具列表、guidelines、sections、append 内容等；返回 `systemPrompt` 则会设置 `forceSystemPrompt`，整体替换本轮系统提示词（`packages/coding-agent/src/core/extensions/runner.ts:1440-1490`、`packages/coding-agent/src/core/extensions/types.ts:966-991`）。
- `ctx.getSystemPrompt()` 返回当前渲染结果；`ctx.getSystemPromptOptions()` 在类型上只出现在命令上下文（`packages/coding-agent/src/core/extensions/types.ts:394-395`、`packages/coding-agent/src/core/extensions/types.ts:432-434`）。

### 扩展作者看到的 API 与内核对象

| 扩展作者看到 | 内核里实际的对象 | 说明 |
| --- | --- | --- |
| `pi.on(...)` | `Extension.handlers: Map<string, HandlerFn[]>` | API 只是往 map 里 push；`on` 返回的取消函数会从数组里删除同一个包装函数（`packages/coding-agent/src/core/extensions/loader.ts:285-300`） |
| `pi.registerTool(...)` | `Extension.tools: Map<string, RegisteredTool>` | 工具定义与 `SourceInfo` 一起存；同名工具按扩展加载顺序先到先得（`packages/coding-agent/src/core/extensions/types.ts:2299-2315`、`packages/coding-agent/src/core/extensions/runner.ts:642-653`） |
| `pi.events` | 共享 `EventBus` | 每个扩展拿到的 `on` 都包了错误上报与运行时订阅跟踪（`packages/coding-agent/src/core/extensions/loader.ts:537-562`） |
| `ctx.ui.confirm(...)` | runner 的 `uiContext` | runner 在 `setUIContext()` 时用 `withUIPrompt()` 包一层，用来发出 `ui_prompt_start/end`（`packages/coding-agent/src/core/extensions/runner.ts:578-628`） |
| `ctx.executeTool(...)` | `AgentSession._executeNestedToolCall` | 走 agent 的 tool pipeline，而不是直接调用工具函数；嵌套结果不进入 transcript，只作为父结果的 `nestedCalls` 记录（`packages/coding-agent/src/core/extensions/types.ts:414-425`、`packages/coding-agent/src/core/agent-session.ts:818-842`） |

## 事件、钩子与 UI 请求

### 一次输入到一次工具调用

```text
prompt(text) / sendUserMessage(...)
  │
  ├─ 扩展命令？ /name → command.handler(args, ctx) → 结束
  │     （命令在 input 事件之前执行，命令本身不会触发 input）
  │
  ├─ input 事件
  │     continue → 原文
  │     transform → 新文本/图片
  │     handled → 本次输入结束
  │
  ├─ /skill:name 展开 → <skill ...>...</skill>
  ├─ /template 展开 → 参数替换后的正文
  │
  ├─ before_agent_start
  │     ├─ 可追加自定义消息
  │     └─ 可修改 systemPromptOptions 或整体覆盖 systemPrompt
  │
  ├─ agent_start
  └─ turn_start
        │
        ├─ context → context_with_system
        ├─ before_provider_headers → before_provider_request
        ├─（HTTP 响应）after_provider_response
        ├─ message_start → message_update* → message_end
        │
        ├─ 对每个 tool call：
        │    tool_execution_start
        │    tool_call ── block? ──→ 错误结果，跳过执行与 tool_result
        │    执行工具（可嵌套 ctx.executeTool）
        │    tool_result（可改内容/结构化结果/错误标记）
        │    tool_execution_end
        │
        └─ turn_end ── entries / continue ──→ 下一 turn 或 agent_end
  │
  ├─ agent_before_settle（可追加 entries、请求继续）
  └─ agent_settled
```

这张时序图把两类事件分开：模型请求前的上下文/协议钩子，以及围绕工具执行的生命周期事件。`message_start/update/end` 不只针对 assistant，也会对 user、toolResult、custom 消息触发；`provider_*` 钩子是否触发取决于 provider 和传输层（`packages/coding-agent/src/core/extensions/types.ts:1108-1159`、`packages/coding-agent/src/core/extensions/types.ts:931-964`）。

### 事件分组

| 组 | 事件 | 主要返回/作用 |
| --- | --- | --- |
| 启动与资源 | `project_trust`、`resources_discover`、`mcp_servers_change` | 决定项目是否可信；追加 skill/prompt/theme 路径；通知 MCP 注册变化（`packages/coding-agent/src/core/extensions/types.ts:731-779`） |
| 会话 | `session_start`、`session_info_changed`、`session_before_switch`、`session_before_fork`、`session_before_compact`、`session_compact`、`session_compact_failed`、`session_shutdown`、`session_before_tree`、`session_tree` | 会话生命周期；before 系列可取消或提供替代结果（`packages/coding-agent/src/core/extensions/types.ts:785-903`） |
| 上下文与 provider | `context`、`context_with_system`、`cache_warming_decision`、`before_provider_request`、`before_provider_headers`、`after_provider_response`、`provider_stream_event` | 改写消息、替换请求体、注入 header、观察响应与原始流（`packages/coding-agent/src/core/extensions/types.ts:909-964`） |
| Agent 运行 | `before_agent_start`、`agent_start`、`agent_end`、`agent_before_settle`、`agent_settled`、`turn_start`、`turn_end`、`message_start`、`message_update`、`message_end` | 运行边界、turn 边界、消息流；`turn_end` 与 `agent_before_settle` 可改变边界草稿（`packages/coding-agent/src/core/extensions/types.ts:966-1159`） |
| 工具 | `tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`tool_call`、`tool_result` | 观察执行；`tool_call` 可阻断/改参数，`tool_result` 可改结果（`packages/coding-agent/src/core/extensions/types.ts:1127-1374`） |
| 模型 | `model_select`、`thinking_level_select` | 模型或思考级别变化，只通知，不改变选择（`packages/coding-agent/src/core/extensions/types.ts:1165-1180`） |
| 用户与输入 | `user_bash`、`input` | `!`/`!!` 命令可接管执行；输入可继续、转换或消费（`packages/coding-agent/src/core/extensions/types.ts:1186-1221`） |
| UI | `ui_prompt_start`、`ui_prompt_end` | 扩展 UI 对话框开始/结束；用于状态栏或外部程序状态（`packages/coding-agent/src/core/extensions/types.ts:1073-1089`） |

### 返回值如何影响主流程

| 事件 | 返回值 | 内核行为 |
| --- | --- | --- |
| `input` | `{action:"continue"}` / `{action:"transform",text,images}` / `{action:"handled"}` | 转换会链式传给下一个 handler；`handled` 立即短路，本次输入不再进入 agent（`packages/coding-agent/src/core/extensions/runner.ts:1537-1577`） |
| `before_agent_start` | `message` / `systemPrompt` | 消息按 handler 顺序收集；最后一个 `systemPrompt` 覆盖生效，后续 handler 看到的是覆盖后的提示词（`packages/coding-agent/src/core/extensions/runner.ts:1454-1490`） |
| `context` | `messages` | 只看到不含 system 的消息；返回后内核用 `restoreSystemMessages()` 把 prompt 和工具声明放回，未修改则保留原始 system 消息以保证缓存前缀（`packages/coding-agent/src/core/extensions/runner.ts:1318-1347`、`packages/coding-agent/src/core/extensions/runner.ts:281-301`） |
| `context_with_system` | `messages` | 直接使用返回值；如果删掉了首个 system 消息，会报告错误但仍尊重输出（`packages/coding-agent/src/core/extensions/runner.ts:1349-1379`） |
| `tool_call` | `{block,reason,terminate}` | `block` 返回错误结果；`terminate` 只是提示，只有同一批所有 finalized 结果都设置时才提前结束。要改参数应直接原地修改 `event.input`（`packages/coding-agent/src/core/extensions/types.ts:1488-1497`、`packages/coding-agent/src/core/extensions/types.ts:1284-1289`） |
| `tool_result` | `content` / `details` / `structuredContent` / `isError` / `usage` | 逐字段覆盖；只替换 `content` 而不返回 `structuredContent` 会丢掉结构化结果（`packages/coding-agent/src/core/extensions/runner.ts:1203-1260`） |
| `message_end` | `{message}` | 替换最终消息；角色必须相同，否则报告错误并忽略（`packages/coding-agent/src/core/extensions/runner.ts:1164-1201`） |
| `turn_end` / `agent_before_settle` | `entries` / `continue` | 每个 handler 看到前一 handler 累加的 entries 与 continue；entries 会重建上下文预览，非法 entries 会使整次边界处理失效（`packages/coding-agent/src/core/extensions/runner.ts:1049-1098`） |
| `session_before_*` | `{cancel}`、压缩结果、树摘要等 | `cancel` 会立即停止后续 handler 并取消操作（`packages/coding-agent/src/core/extensions/runner.ts:1109-1138`） |
| `before_provider_request` | 任意替换 payload | 返回非 undefined 即替换，链式传递（`packages/coding-agent/src/core/extensions/runner.ts:1381-1410`） |
| `before_provider_headers` | 无返回值 | 原地修改 `headers`；`null` 值删除 header（`packages/coding-agent/src/core/extensions/types.ts:937-945`） |
| `user_bash` | `{operations}` 或 `{result}` | 前者替换执行后端，后者表示扩展已经完成执行；非法结果会抛错（`packages/coding-agent/src/core/extensions/runner.ts:1282-1311`） |
| `cache_warming_decision` | `{action}` | 最后一个返回 action 的 handler 生效（`packages/coding-agent/src/core/extensions/runner.ts:1140-1162`） |
| `resources_discover` | `skillPaths` / `promptPaths` / `themePaths` | 收集后交给资源加载器，并重建系统提示词（`packages/coding-agent/src/core/extensions/runner.ts:1492-1535`） |

### 工具事件的两个细节

第一，`tool_call` 的 `input` 是可变的。文档明确说“mutate it in place”，后续 handler 会看到前面的修改，而且修改后不会再做 schema 校验（`packages/coding-agent/src/core/extensions/types.ts:1284-1289`）。这意味着权限扩展可以改写危险参数，但也必须自己保证改写后的参数合法。

第二，嵌套调用有父调用 ID。`ctx.executeTool()` 产生的调用 ID 是 `<父 id>/<n>`，`tool_call`、`tool_result`、`tool_execution_*` 都带 `parentToolCallId`；嵌套调用不出现在 transcript 中，只作为父工具结果上的 `nestedCalls` 记录（`packages/coding-agent/src/core/extensions/types.ts:1227-1238`、`packages/coding-agent/src/core/extensions/types.ts:414-425`）。codemode 的脚本调用就是靠这个机制把每个嵌套工具记录到脚本详情里。

### UI 请求在 TUI 与 RPC 中如何落地

扩展的 UI 调用统一走 `ExtensionUIContext`，但不同模式实现不同：

```text
扩展 handler
  └─ ctx.ui.confirm(title, message)
       └─ runner.withUIPrompt("confirm", title, ...)
            ├─ emit ui_prompt_start
            ├─ TUI：把对话框压入 extensionDialogs 栈，键盘事件交给栈顶
            ├─ RPC：stdout 写 extension_ui_request{id, method:"confirm"}
            │        stdin 读 extension_ui_response{id, confirmed|cancelled}
            └─ print/json：noOpUIContext，直接返回 false
       └─ emit ui_prompt_end
```

TUI 模式在 `interactive-mode.ts` 中创建具体实现，对话框以栈的方式管理，新的对话框会遮住旧的，关闭后恢复上一个；这样从对话框内部再打开确认框也能工作（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:2884-2942`、`packages/coding-agent/src/modes/interactive/interactive-mode.ts:2944-2953`）。RPC 模式把每个对话框变成一个带唯一 `id` 的请求，`createDialogPromise()` 负责超时、abort 和清理待处理表；`custom()` 在 RPC 中直接返回 `undefined`，因为需要真实的 TUI 组件（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:94-135`、`packages/coding-agent/src/modes/rpc/rpc-mode.ts:233-236`）。

RPC 的“fire-and-forget”方法（`notify`、`setStatus`、`setWidget`、`setTitle`、`set_editor_text`）只写请求，不等响应；对话框方法才等待 `extension_ui_response`。协议类型定义在 `rpc-types.ts`，其中 `select/confirm/input` 可选带 `timeout`，客户端不响应时 agent 侧用默认值结束（`packages/coding-agent/src/modes/rpc/rpc-types.ts:253-297`、`packages/coding-agent/src/modes/rpc/rpc-mode.ts:100-136`）。

`ui_prompt_start/end` 不是给扩展用的，而是给宿主观察“pi 是否在等待用户输入”。runner 只在最外层 UI 调用时发一次 start，嵌套调用全部结束后发一次 end；事件通过 `queueMicrotask` 异步发出，避免在 UI 调用栈里重入（`packages/coding-agent/src/core/extensions/runner.ts:583-628`）。

## 工具与 provider 扩展

### 工具定义

`ToolDefinition` 的核心字段包括名称、label、描述、TypeBox 参数 schema、可选的 `promptSnippet`/`promptGuidelines`/`outputSchema`、`exposure`、`namespace`、`annotations`、`defaultActive`、`prepareLoadout`、`executionMode`、`execute()`，以及 `renderShell`/`renderCall`/`renderResult` 渲染字段（`packages/coding-agent/src/core/extensions/types.ts:610-699`）。两个设计点值得单独说：

- **`exposure` 决定模型怎么看到工具。** `direct` 注册即声明；`model-only` 声明但不可被其他工具调用；`codemode` 只在脚本里可达，不默认声明；`deferred` 类似 codemode，但 tool search 可以找到并加载；`hidden` 注册但不可达（`packages/coding-agent/src/core/extensions/types.ts:532-547`）。
- **`prepareLoadout` 让工具编排其他工具。** 它在 active tools 变化时被调用，可以改模型看到的描述，或隐藏某些声明；工具本身仍保持 active 与 callable，以便 `/tree` 恢复后状态不丢（`packages/coding-agent/src/core/extensions/types.ts:582-605`、`packages/coding-agent/src/core/extensions/types.ts:664-669`）。

工具名冲突的处理顺序是：内置工具先放入注册表，扩展工具随后覆盖同名项；扩展之间按加载顺序先到先得（`packages/coding-agent/src/core/agent-session.ts:3741-3801`、`packages/coding-agent/src/core/extensions/runner.ts:642-653`）。因此扩展可以用同名 `read` 工具替换内置读取工具，也可以用 `--no-builtin-tools` 只保留自定义工具。

注册工具时 loader 会检查 `parameters` 必须是对象，不能是数组或 null（`packages/coding-agent/src/core/extensions/loader.ts:302-308`）。实际执行时，工具会先经过参数校验，再经过 `tool_call` 钩子；嵌套调用也走同一条路径，但使用父调用的 ID。

### Provider 注册

`registerProvider` 有三种用法：

1. 只给 `baseUrl`，覆盖已有 provider 的地址（`packages/coding-agent/src/core/extensions/types.ts:1906-1910`）。
2. 给 `models`，整体替换该 provider 的模型列表；每个模型可以覆盖 `api`、`baseUrl`、`cost`、`contextWindow`、`maxTokens`、`thinkingLevelMap` 等（`packages/coding-agent/src/core/extensions/types.ts:2031-2062`）。
3. 给 `oauth` 与 `streamSimple`，注册登录流程和自定义流式实现；`streamSimple` 必须在发送请求前调用 `options.onPayload`，收到响应后调用 `options.onResponse`，否则 `before_provider_request`/`after_provider_response` 等钩子会失真（`packages/coding-agent/src/core/extensions/types.ts:1999-2055`）。

加载阶段的注册会排队，runner `bindCore()` 时统一执行；绑定完成后的注册立即生效，不需要 `/reload`（`packages/coding-agent/src/core/extensions/runner.ts:476-557`）。注册失败会变成一个扩展错误，不会阻止其他 provider 注册。`registerProvider` 还支持 `refreshModels` 与图片/分类器 provider，这让扩展不只能接入聊天模型，也能接入视觉生成或分类模型（`packages/coding-agent/src/core/extensions/types.ts:2023-2037`）。

一个完整的例子是 `custom-provider-anthropic`：它实现 PKCE OAuth、`streamSimple` 的流式事件转换，然后注册 `custom-anthropic` provider、两个模型和 oauth 配置（`packages/coding-agent/examples/extensions/custom-provider-anthropic/index.ts:578-613`）。`custom-provider-gitlab-duo` 则演示了复用 pi-ai 内置的 Anthropic/OpenAI 流实现，只替换鉴权和 base URL（`packages/coding-agent/examples/extensions/custom-provider-gitlab-duo/index.ts:329-405`）。

### 权限边界

扩展不是沙箱。加载器直接执行 TypeScript，`pi.exec` 可以启动任意子进程，`node:fs` 等内置模块可用。扩展还能修改工具参数和结果、阻断调用、读取会话内容、注册 provider 把请求发到任意地址。Pi 没有在运行时给扩展做能力裁剪；项目信任与容器化是外部边界，不是扩展 API 的边界。

扩展可以自己实现权限策略。`permission-gate` 例子用 `tool_call` 匹配 `bash` 的危险模式，在 `ctx.hasUI` 为真时弹确认框，没有 UI 时默认阻断（`packages/coding-agent/examples/extensions/permission-gate.ts:10-33`）。这个例子展示了正确的 fail-closed 方向：无法确认时拒绝，而不是放行。

工具作者可以声明 `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`），但注释明确说这些是作者提供的提示，未经校验；权限扩展只能把它们当作参考（`packages/coding-agent/src/core/extensions/types.ts:549-562`）。MCP 工具会把服务器的 annotations 映射进来，因此同一个权限扩展可以同时覆盖内置工具和 MCP 工具。

## Skills 与渐进式披露

### 文件格式

一个 skill 是一个目录，核心是 `SKILL.md`。frontmatter 至少要有 `description`；`name` 可省略，省略时使用父目录名。解析器支持 `disable-model-invocation`，其余字段不参与加载决策（`packages/coding-agent/src/core/skills.ts:67-81`）。

```text
pdf-tools/
├─ SKILL.md
├─ scripts/extract.sh
└─ references/formats.md
```

```text
---
name: pdf-tools
description: Extract text and tables from PDF files. Use when reading, converting, or inspecting PDFs.
disable-model-invocation: false
---

PDF tools

Read references/formats.md before converting. Run scripts relative to this directory.
```

名称校验遵循 Agent Skills 规范：最长 64 字符，只允许小写字母、数字、连字符，不能以连字符开头或结尾，不能有连续连字符；描述最长 1024 字符。非法名称或过长描述只产生 warning，skill 仍然加载；缺少描述则不加载（`packages/coding-agent/src/core/skills.ts:92-127`、`packages/coding-agent/src/core/skills.ts:304-332`）。声明的 `name` 与父目录名不一致不会报错，但可移植性会变差。

### 发现路径

默认发现三个来源：

- 用户级 `~/.pi/agent/skills/`；
- 项目级 `<cwd>/.pi/skills/`；
- Agent Skills 兼容目录 `~/.agents/skills/` 与项目及其祖先目录下的 `.agents/skills/`（项目目录只在项目被信任后扫描）（`packages/coding-agent/src/core/package-manager.ts:2703-2756`、`packages/coding-agent/src/core/package-manager.ts:2794-2806`）。

此外还有设置里的显式 `skills` 路径、Pi 包中的 `skills/` 目录或 manifest 的 `pi.skills`，以及扩展通过 `resources_discover` 追加的路径（`packages/coding-agent/src/core/resource-loader.ts:639-652`、`packages/coding-agent/src/core/resource-loader.ts:501-539`）。

目录扫描规则是“遇到 `SKILL.md` 就停止递归”：当前目录有 `SKILL.md`，它就是一个 skill 根，不再向下找；否则递归子目录寻找 `SKILL.md`。在用户/项目 skill 目录和显式路径中，根目录的直接 `.md` 子文件也可以作为独立 skill；`.agents/skills` 自动发现只接受子目录里的 Markdown（以及任意层级的 `SKILL.md`）；嵌套目录里的散装 Markdown 不会被当作 skill（`packages/coding-agent/src/core/skills.ts:160-171`、`packages/coding-agent/src/core/skills.ts:195-221`、`packages/coding-agent/src/core/skills.ts:255-270`）。扫描会遵循 `.gitignore`、`.ignore`、`.fdignore`，并跳过 `node_modules` 与点目录（`packages/coding-agent/src/core/skills.ts:16-65`、`packages/coding-agent/src/core/skills.ts:223-231`）。

同名 skill 先到先得，后到的会产生 collision diagnostic，不会覆盖已有项；符号链接指向同一文件时按真实路径去重（`packages/coding-agent/src/core/skills.ts:432-460`）。

### 渐进式披露

Pi 不会把 `SKILL.md` 全文塞进系统提示词。它只把每个可见 skill 的 `name`、`description`、`location` 放进 `<available_skills>` XML 段，并告诉模型：任务匹配时用 `read`（或 `bash`）加载该文件，相对路径按 skill 目录解析（`packages/coding-agent/src/core/skills.ts:353-403`、`packages/coding-agent/src/core/system-prompt.ts:192-200`）。

这形成两级披露：

1. 启动时：只加载 frontmatter 级别的元数据，每个 skill 只增加少量 XML 行。
2. 任务匹配时：模型读取完整 `SKILL.md`，再按其中指示读取 references/scripts/assets。

`disable-model-invocation: true` 的 skill 不会出现在 `<available_skills>` 中，但用户仍然可以用 `/skill:name` 强制加载。`/skill:name args` 会读取文件、去掉 frontmatter，把正文包进 `<skill name="..." location="...">`，再把 args 附在后面（`packages/coding-agent/src/core/agent-session.ts:2372-2400`）。这是“显式调用”绕过模型选择失败的手段。

### skills 与工具的区别

| 维度 | Skill | Tool |
| --- | --- | --- |
| 本质 | 指令与附带文件 | 可执行函数 + JSON Schema |
| 模型接口 | 通过 `read`/`bash` 读文件，或 `/skill:name` 注入正文 | 结构化参数调用，返回文本/图片/结构化内容 |
| 注册方式 | 文件系统发现，无代码注册 | `pi.registerTool()` |
| 权限 | 依赖工具权限；skill 本身不执行 | 执行时经过 `tool_call`/`tool_result` 钩子 |
| 适用 | 工作流、规范、参考材料 | 外部系统集成、计算、IO |

因此 skill 不能替代权限检查：一个 skill 可以指示模型运行 `rm -rf`，真正阻止它的是 `bash` 工具上的 `tool_call` 处理器或容器隔离。

## Prompt templates、命令与主题

### Prompt template 格式

一个 prompt template 是一个 `.md` 文件，文件名就是命令名（去掉 `.md`）。frontmatter 支持 `description` 与 `argument-hint`；正文是模板内容。没有 `description` 时，取正文第一条非空行，超过 60 字符时截断并加省略号（`packages/coding-agent/src/core/prompt-templates.ts:12-19`、`packages/coding-agent/src/core/prompt-templates.ts:126-175`）。

```text
---
description: Review staged git changes
argument-hint: "[focus]"
---
Review the staged changes. Focus on ${1:-correctness, security, and error handling}.
```

加载位置与 skill 类似：用户级 `~/.pi/agent/prompts/`、项目级 `.pi/prompts/`、设置里的显式路径、Pi 包的 `prompts/`。常规目录只加载直接 `.md` 子文件；设置可以给出嵌套文件或目录，包的 manifest 额外支持 glob（`packages/coding-agent/src/core/prompt-templates.ts:177-219`、`packages/coding-agent/src/core/prompt-templates.ts:237-319`）。

### 参数替换

`/review "API compatibility"` 会先按 shell 风格拆参数，再做替换。引号只在参数开头生效，所以 `doesn't` 里的撇号不会被当成引号；未闭合的引号会作为字面文本保留（`packages/coding-agent/src/core/prompt-templates.ts:21-77`）。替换语法包括：

| 写法 | 结果 |
| --- | --- |
| `$1`、`$2` | 第 N 个位置参数 |
| `$@`、`$ARGUMENTS` | 所有参数用空格连接 |
| `${1:-default}` | 第 1 个参数，空/缺失时用默认值 |
| `${@:-default}` | 所有参数，空时用默认值 |
| `${@:N}` | 从第 N 个开始的所有参数 |
| `${@:N:L}` | 从第 N 个开始的 L 个参数 |

替换只发生在模板正文上，参数和默认值里即使出现 `$1` 也不会递归替换（`packages/coding-agent/src/core/prompt-templates.ts:79-124`）。

### 命令展开顺序

用户输入 `/foo` 时，Pi 先看它是不是扩展命令：

1. 扩展命令优先，执行后直接结束，不触发 `input` 事件（`packages/coding-agent/src/core/agent-session.ts:2221-2230`）。
2. 否则触发 `input` 事件；扩展可以继续、转换或消费（`packages/coding-agent/src/core/agent-session.ts:2278-2296`）。
3. 然后展开 `/skill:name` 和 prompt template。
4. 最后进入 `before_agent_start`，再启动 agent。

扩展命令由 `registerCommand` 注册，命令名冲突时 runner 会按出现顺序把同名的每个命令改名为 `name:1`、`name:2`，避免互相覆盖（`packages/coding-agent/src/core/extensions/runner.ts:827-861`）。内置 slash command 是另一张表，包含 `/model`、`/tree`、`/compact`、`/reload` 等，不由扩展注册（`packages/coding-agent/src/core/slash-commands.ts:19-44`）。`getCommands()` 返回扩展命令、prompt template 与 skill 命令的合并列表，供补全和帮助使用（`packages/coding-agent/src/core/agent-session.ts:3593-3617`）。

### 主题

主题是 JSON 文件，位于用户/项目 `themes/` 目录、Pi 包的 `themes/`、设置显式路径或扩展 `resources_discover` 返回的 `themePaths`。资源加载器只扫描目录下的 `.json` 文件，并交给 `loadThemeFromPath()` 解析；解析失败会变成 diagnostic，而不是让启动失败（`packages/coding-agent/src/core/resource-loader.ts:939-964`、`packages/coding-agent/src/core/resource-loader.ts:1126-1173`）。主题与扩展 UI 的关系是：扩展可以读取当前主题来渲染自己的组件，也可以调用 `setTheme()` 切换，但 RPC 模式不支持主题切换（`packages/coding-agent/src/core/extensions/types.ts:314-324`、`packages/coding-agent/src/modes/rpc/rpc-mode.ts:295-306`）。

## Pi packages：安装、信任与解析

### manifest 与包结构

Pi 包就是普通的目录或 npm 包，通过 `package.json` 的 `pi` 字段声明资源。manifest 类型只有五个有效字段：`extensions`、`skills`、`prompts`、`themes` 和 `changelogPath`；前四个必须是字符串数组（`packages/coding-agent/src/core/pi-manifest.ts:4-41`）。

```json
{
  "name": "my-pi-package",
  "pi": {
    "extensions": ["./src/extension.ts"],
    "skills": ["./resources/skills"],
    "prompts": ["./resources/prompts/*.md"],
    "themes": ["./resources/themes/*.json"],
    "changelogPath": "./CHANGELOG.md"
  }
}
```

没有 manifest 时，包按约定目录发现：`extensions/` 下的 `.ts`/`.js`、`skills/` 下的 `.md`、`prompts/` 下的 `.md`、`themes/` 下的 `.json`（`packages/coding-agent/src/core/package-manager.ts:278-288`、`packages/coding-agent/src/core/package-manager.ts:2452-2508`）。有 manifest 时，manifest 决定资源范围；设置里的对象形式只能在这个范围内进一步筛选，不能加载包没有声明的资源（`packages/coding-agent/src/core/package-manager.ts:2532-2603`）。

包内资源的路径解析支持普通文件、目录和 glob；`!` 排除、`+` 精确包含、`-` 精确排除，`autoload: false` 则让项目条目变成对全局包的一个过滤增量（`packages/coding-agent/src/core/package-manager.ts:815-911`、`packages/coding-agent/src/core/package-manager.ts:2558-2574`）。

设置里的 `packages` 接受字符串或对象；对象形式用于按资源类型筛选同一个包：

```json
{
  "packages": [
    "npm:@example/pi-tools@1.0.0",
    {
      "source": "npm:@example/pi-tools",
      "extensions": ["extensions/*.ts", "!extensions/legacy.ts"],
      "skills": [],
      "prompts": ["prompts/review.md"]
    }
  ]
}
```
（`packages/coding-agent/src/core/settings-schema.ts:332-358`）

### 来源与版本解析

| 写法 | 解析 |
| --- | --- |
| `npm:@scope/pkg` | npm 包；未写版本表示跟踪 latest 范围 |
| `npm:@scope/pkg@1.2.3` | 精确版本，`pinned` 为 true，更新检查不会越过这个版本（`packages/coding-agent/src/core/package-manager.ts:89-96`、`packages/coding-agent/src/core/package-manager.ts:1691-1702`） |
| `npm:@scope/pkg@^1.2` | semver 范围；`getLatestNpmVersion()` 用 `maxSatisfying` 在范围内选最高版本（`packages/coding-agent/src/core/package-manager.ts:1756-1774`） |
| `git:github.com/user/repo@v1` | git 源；`@` 后是 ref，ref 存在即视为 pinned（`packages/coding-agent/src/utils/git.ts:104-124`、`packages/coding-agent/src/utils/git.ts:172-189`） |
| `https://github.com/user/repo` | 显式协议 URL，按 git 源解析 |
| `./local-package` | 本地路径，不复制、不安装；相对路径按声明它的 settings 文件所在目录解析（`packages/coding-agent/src/core/package-manager.ts:1691-1716`） |

包身份用于去重：npm 用包名，git 用 host/path（忽略 ref），local 用解析后的绝对路径。项目条目通常覆盖用户条目；`autoload:false` 的项目条目会保留用户条目作为基础，只应用项目过滤（`packages/coding-agent/src/core/package-manager.ts:1926-1974`）。

### 安装流程

```text
pi install npm:foo@1.2.3
  │
  ├─ parseSource() → NpmSource / GitSource / LocalSource
  ├─ assertProjectTrustedForScope()（--local 且未信任则拒绝）
  ├─ install()
  │    ├─ npm: 确保 ~/.pi/agent/npm 或 .pi/npm 下有 package.json
  │    │        npm install foo@1.2.3 --prefix <root> --legacy-peer-deps ...
  │    ├─ git: clone 到 <root>/<host>/<path>，checkout ref，安装依赖
  │    └─ local: 只检查路径存在
  └─ addSourceToSettings() → ~/.pi/agent/settings.json 或 .pi/settings.json
```

安装命令在 `package-manager.ts` 与 CLI 之间分工：`install()` 负责实际安装，`installAndPersist()` 安装后写设置（`packages/coding-agent/src/core/package-manager.ts:1139-1166`）；`package-manager-cli.ts` 的 install 分支调用后者（`packages/coding-agent/src/package-manager-cli.ts:1156-1159`）。`removeAndPersist()` 先卸载再删设置，如果设置里找不到匹配项会返回 false（`packages/coding-agent/src/core/package-manager.ts:1188-1191`、`packages/coding-agent/src/package-manager-cli.ts:1161-1169`）。

### 安装位置与“锁”

- npm 包安装在用户级 `~/.pi/agent/npm` 或项目级 `.pi/npm`。管理器会在根目录写一个私有 `package.json`（`{"name":"pi-extensions","private":true}`）和 `.gitignore`，npm 默认会在该根目录生成/更新 `package-lock.json`（`packages/coding-agent/src/core/package-manager.ts:2300-2311`、`packages/coding-agent/src/core/package-manager.ts:2056-2080`）。
- git 包安装在 `~/.pi/agent/git/<host>/<path>` 或 `.pi/git/<host>/<path>`，临时 `-e` 包在 `~/.pi/agent/tmp/extensions/` 下按 source/ref 的 hash 分目录（`packages/coding-agent/src/core/package-manager.ts:2392-2422`）。
- 安装参数显式关闭 peer 安装（npm 的 `--legacy-peer-deps`，pnpm/bun 的对应选项），避免把 `@earendil-works/pi-*` 再装一份；代码没有加 `--ignore-scripts`，因此 npm 包的 lifecycle script 默认会执行（`packages/coding-agent/src/core/package-manager.ts:2056-2080`）。
- `package-manager.ts` 没有自己的安装互斥锁。git 更新用一个 `.pi-update-incomplete` marker 记录“reset 已完成但 clean/依赖安装未完成”，下次更新时补做；包安装目录本身没有跨进程锁，只有 trust store、settings、auth 这些配置文件用 proper-lockfile 保护写入（`packages/coding-agent/src/core/package-manager.ts:2187-2245`、`packages/coding-agent/src/core/trust-manager.ts:145-184`、`packages/coding-agent/src/core/settings-manager.ts:206`、`packages/coding-agent/src/core/auth-storage.ts:87`）。

### 启动解析、更新与卸载

每次启动或 `/reload` 时，`resolve()` 收集项目与全局 `packages`，按身份去重，然后逐个解析。缺失的 npm/git 包会自动安装；安装失败不会中止启动，而是把失败记录到 `installFailures`，资源加载器把警告合并到启动诊断并跳过该包（`packages/coding-agent/src/core/package-manager.ts:1023-1091`、`packages/coding-agent/src/core/package-manager.ts:1464-1554`、`packages/coding-agent/src/core/resource-loader.ts:569-572`）。离线模式（`PI_OFFLINE`）下不会尝试安装，只使用已有副本（`packages/coding-agent/src/core/package-manager.ts:84-88`）。

`pi update --extensions` 会重新检查已配置的包：npm 用 `npm view` 查最新版本，按配置的范围决定目标；git 拉到远端 ref 后 `reset --hard`，清理未跟踪文件并安装依赖；临时 `-e` 包在每次启动或 reload 时刷新，精确版本或已 checkout 的 commit ref 会跳过网络检查（`packages/coding-agent/src/core/package-manager.ts:1268-1320`、`packages/coding-agent/src/core/package-manager.ts:2219-2268`）。

卸载时，npm 执行 `npm uninstall`，git 删除 checkout 目录，local 源只删除设置项；`removeAndPersist()` 负责同时更新设置（`packages/coding-agent/src/core/package-manager.ts:2088-2104`、`packages/coding-agent/src/core/package-manager.ts:2271-2276`、`packages/coding-agent/src/core/package-manager.ts:1188-1191`）。本地路径包不会被删除或修改。

### 项目信任与包加载

项目信任不是“扩展级”的，而是“项目设置级”的。未信任时 `SettingsManager` 直接让项目设置返回空对象（`packages/coding-agent/src/core/settings-manager.ts:368-371`），因此项目 `packages`、`extensions`、`skills`、`prompts` 都不会被读取。包管理器对项目级安装、项目 npm 根、项目 git 根都调用 `assertProjectTrustedForScope()`，未信任会抛错（`packages/coding-agent/src/core/package-manager.ts:1986-1990`、`packages/coding-agent/src/core/package-manager.ts:2323-2332`、`packages/coding-agent/src/core/package-manager.ts:2404-2412`）。

存在需要信任的项目资源时，信任决议顺序是：CLI override → 已缓存的 cwd 决议 → 扩展的 `project_trust` 处理器 → `trust.json` 最近祖先记录 → `defaultProjectTrust`（`ask` 时若无 UI 则拒绝）；没有这类资源时直接采用 trust store 的结果，缺省为可信（`packages/coding-agent/src/core/project-trust.ts:48-97`）。`trust.json` 存在 agent 目录，按最近祖先匹配，读写使用 `proper-lockfile` 防止并发覆盖（`packages/coding-agent/src/core/trust-manager.ts:217-254`）。

第一遍预信任加载只包括用户/全局扩展、CLI 传入的临时扩展和 inline 工厂；项目扩展和项目包要等第二遍。内建扩展也放在第二遍，因为项目设置可以禁用它们，而已经加载的扩展无法卸载（`packages/coding-agent/src/core/resource-loader.ts:720-731`、`packages/coding-agent/src/core/resource-loader.ts:799-841`）。

## 内建扩展：MCP 与 Codemode

### 四个内建扩展

`packages/coding-agent/src/extensions/index.ts` 把四个工厂声明为 `builtin: true`：

| 名称 | 角色 | 是否可替换 |
| --- | --- | --- |
| `llama.cpp` | 注册 llama.cpp provider 与 `/llama` 命令 | 否 |
| `codemode` | 注册 `codemode` 工具，默认 inactive | 是；同名工具注册者接管 |
| `tool-search` | 注册 `tool_search` 工具，默认 inactive | 是 |
| `mcp` | 连接 MCP server、注册 MCP 工具、提供 `/mcp` | 是；注册 `/mcp` 的扩展接管 |

（`packages/coding-agent/src/extensions/index.ts:7-14`、`packages/coding-agent/src/core/extensions/types.ts:2078-2094`）

“内建”不等于“内核写死”。它们以 `builtin:<name>` 资源路径参与资源启用/禁用，`pi config` 可以开关，项目设置可以写 `-builtin:mcp`，`--no-mcp` 会禁用 MCP。`replaceable` 机制在资源加载后检查同名 tool/command/flag：如果另一个扩展注册了 `codemode` 或 `/mcp`，内建扩展会被整个省略，并给出 warning（`packages/coding-agent/src/core/resource-loader.ts:150-181`）。这使第三方 MCP 适配器可以替换内建 MCP，而不需要改内核。

### MCP：协议客户端与产品集成分开

MCP 的实现分成两层：

- `@earendil-works/pi-mcp` 是独立客户端包，提供 `McpClient`、stdio/HTTP 传输、OAuth、JSON-RPC、配置校验、content 转换、工具命名与结果裁剪（`packages/mcp/package.json:2-4`、`packages/mcp/src/index.ts:1-88`）。
- `coding-agent` 的 `src/extensions/mcp/` 是产品集成：读 `mcp.json`、连接服务器、按 exposure 注册工具、提供 `/mcp` 管理 UI、OAuth 登录、resources 工具（`packages/coding-agent/src/extensions/mcp/index.ts:1-27`）。

配置从全局 `~/.pi/agent/mcp.json` 和已信任项目的 `.pi/mcp.json` 读取，项目条目可以覆盖全局同名 server 的 `enabled`、`exposure`、`toolExposure`；项目定义的新 server 不能写 `auth`（`packages/coding-agent/src/extensions/mcp/config.ts:84-149`）。工具名是 `mcp__<server>__<tool>`，namespace 为 `mcp__<server>`，别名是原始 server 名；同名 sanitize 冲突会加 hash 后缀，保证名字稳定（`packages/coding-agent/src/extensions/mcp/index.ts:405-478`、`packages/coding-agent/src/core/mcp-servers.ts:28-48`）。

exposure 的默认值是 `codemode`，即 MCP 工具不声明给模型，只允许 codemode 脚本调用；每个工具可以用 `toolExposure` 覆盖，键支持 `*` 通配，精确名优先于模式（`packages/coding-agent/src/core/mcp-servers.ts:53-74`、`packages/coding-agent/src/core/mcp-servers.ts:123-132`）。`direct` 会直接声明，`deferred` 等 `tool_search` 加载，`hidden` 注册但不可达。MCP 服务器连接后，内建扩展会自动激活 `codemode` 或 `tool_search`；`autoEnableCodemode` 只关闭 `codemode` 的自动激活，`tool_search` 没有同名开关（`packages/coding-agent/src/extensions/mcp/index.ts:525-562`）。

有 resources 的服务器会额外得到 `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` 三个工具；它们的 exposure 取所有有资源服务器中最宽的一个（`packages/coding-agent/src/extensions/mcp/index.ts:490-517`、`packages/coding-agent/src/core/mcp-servers.ts:34-43`）。MCP 工具调用和普通工具一样经过 `tool_call`/`tool_result`，所以权限扩展无需区分来源。

### Codemode：受限执行而不是新内核

`codemode` 工具让模型写 JavaScript 脚本，脚本通过 `tools` 调用其他工具，在 1.9.x 中统一通过 `api()`（以及 `searchTools()` 等共享发现 API）查询命名空间与工具签名，并将可调用工具清单移入独立的 `codemode` system prompt section；脚本通过 `text()`、`image()`、`exit()`、`store()`/`load()`、`console.*` 和 `return` 产生结果，还可以通过 `models.*` 调用模型目录、分类器和图片模型（`packages/coding-agent/src/extensions/codemode/tool.ts:1-22`）。

它的执行边界在 `@earendil-works/pi-codemode`：该包提供 QuickJS/WASM 沙箱、源码解析、声明渲染和远程 sandbox；`coding-agent` 只负责工具定义、嵌套调用桥接、store 持久化、模型 globals、worker 池和输出格式化（`packages/codemode/package.json:2-4`、`packages/codemode/src/index.ts:1-66`、`packages/coding-agent/src/extensions/codemode/execute.ts:1-45`）。

几个关键限制：

- 每个脚本的 QuickJS VM 有 256 MB 内存上限，超出会在脚本内抛 `InternalError: out of memory`（`packages/coding-agent/src/extensions/codemode/execute.ts:49-56`）。
- 整个 pi 进程最多同时有 2 个 codemode worker，可用 `PI_CODEMODE_MAX_WORKERS` 调整；被取消的 worker 在退出前仍占槽位，等不到 worker 的脚本最多等 60 秒（`packages/coding-agent/src/extensions/codemode/execute.ts:57-106`）。
- 脚本只能调用 `ctx.executeTool()` 能到达的工具：active 的 `direct` 工具，以及所有 `codemode`/`deferred` 工具（`packages/coding-agent/src/core/agent-session.ts:1684-1693`）。
- 嵌套调用经过完整 tool pipeline，所以 `tool_call`、`tool_result` 和权限检查都生效；嵌套结果不进入 transcript，只记录在父结果的 `nestedCalls` 中（`packages/coding-agent/src/extensions/codemode/execute.ts:552-585`）。
- 成功脚本的 `store()` 写入作为 `codemode-store` 自定义 entry 追加到当前会话分支，`load()` 只读取当前分支（`packages/coding-agent/src/extensions/codemode/tool.ts:48-54`、`packages/coding-agent/src/extensions/codemode/execute.ts:644-666`）。

### tool-search 与 llama

`tool_search` 是一个 `model-only` 工具，在 1.9.x 中复用 `@earendil-works/pi-codemode/discovery` 的 `searchCatalog()` BM25 排序器（`packages/coding-agent/src/extensions/tool-search/tool.ts:12`），在未声明给模型且参数名合法（`isMcpInputSchemaDeclarable()`）的工具（`codemode`/`deferred` exposure）里检索，匹配后把工具名加入 active set，下一次模型调用就会声明它们（`packages/coding-agent/src/extensions/tool-search/tool.ts:48-84`、`packages/coding-agent/src/extensions/tool-search/tool.ts:92-118`）。它的描述不列出可搜索工具，所以 MCP 服务器动态连接时不会改变工具描述、破坏缓存。

`llama.cpp` 内建扩展注册一个 provider 与 `/llama` 命令；命令只在 TUI 模式可用，负责列出/加载/卸载/下载模型，并通过 `modelRegistry.refresh()` 刷新目录（`packages/coding-agent/src/extensions/llama/index.ts:39-41`、`packages/coding-agent/src/extensions/llama/index.ts:180-226`）。它没有工具，只有 provider 与命令，是“内建扩展也可以只扩展模型层”的例子。

### 它们是扩展还是内建能力

从装载方式看，它们是扩展：使用 `ExtensionAPI`，走同一套事件、工具注册和错误模型。从分发方式看，它们是内建能力：代码随 CLI 发布，默认启用，SDK 默认不加载。把它们做成可替换的 `builtin:` 资源，是在“开箱即用”和“允许第三方接管”之间取中间值：默认能用，但第三方 MCP 适配器、codemode 实现或 tool search 实现可以整体替换，不必改内核。

## RPC/SDK 侧的扩展 UI

RPC 模式把扩展 UI 映射成 stdin/stdout 上的请求/响应子协议。每个对话框请求形如 `{type:"extension_ui_request", id, method, ...}`，客户端用同一个 `id` 回 `{type:"extension_ui_response", ...}`（`packages/coding-agent/src/modes/rpc/rpc-types.ts:253-297`）。agent 侧维护 `pendingExtensionRequests`，超时、abort 或响应到达时清理；客户端不需要自己计时（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:100-136`）。

支持程度按方法分三类：

- 对话框：`select`、`confirm`、`input`、`editor`，阻塞等待响应。
- 通知类：`notify`、`setStatus`、`setWidget`（仅字符串数组）、`setTitle`、`set_editor_text`，发完即忘。
- 不支持或降级：`custom()` 返回 undefined，`onTerminalInput()` 返回 no-op，`setFooter`/`setHeader`/`setEditorComponent` 等无操作，主题相关查询返回空（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:168-316`）。

RPC 的 `mode` 是 `"rpc"`，`hasUI` 为 true，因为对话框可用；但扩展不能假设有终端。用 `ctx.mode === "tui"` 保护自定义组件、footer/header、编辑器替换等能力，是扩展作者的责任。JSON/print 模式则连对话框都没有，runner 使用 no-op UI，`hasUI` 为 false（`packages/coding-agent/src/modes/print-mode.ts:92-100`、`packages/coding-agent/src/core/extensions/runner.ts:332-363`）。

SDK 侧的边界更直接：`createAgentSession()` 默认创建的资源加载器没有内建扩展，UI 上下文取决于宿主是否调用 `session.bindExtensions({uiContext, mode, ...})`。不绑定 UI 时，扩展拿到的是 no-op UI；工具注册与运行期事件仍可工作，但需要 `bindExtensions()` 才会触发 `session_start` 与 `resources_discover`（`packages/coding-agent/src/core/sdk.ts:177-204`、`packages/coding-agent/src/core/agent-session.ts:3490-3515`）。这也是为什么 SDK 文档要求使用 MCP/codemode 的宿主显式把对应扩展工厂传进 `extensionFactories`。

## 安全边界与设计权衡

### 扩展的信任模型

扩展是本地代码。它由 jiti 在宿主进程中执行，可以 import `node:child_process`、读取任意文件、发网络请求、调用 `pi.exec`，也可以修改模型看到的工具结果（`packages/coding-agent/src/core/extensions/loader.ts:611-614`、`packages/coding-agent/src/core/extensions/types.ts:1830-1831`）。项目信任只解决“是否允许项目目录里的代码和配置参与启动”，不解决“扩展加载后能做什么”。

这个模型与许多插件系统不同：没有 capability token，没有权限清单，没有每扩展的沙箱。Pi 把隔离交给外部手段：容器、VM、受限用户账号，或者只安装可信来源的扩展。对于项目级扩展，信任提示明确说明会“加载项目设置与资源、安装缺失的项目包、执行项目扩展”（`packages/coding-agent/src/core/project-trust.ts:25-27`）。

信任本身的实现是保守的：未信任时项目设置被当作空对象；项目 npm/git 根、项目本地包路径都拒绝访问；`trust.json` 用 proper-lockfile 串行化读写，按最近祖先匹配，支持“信任父目录”和“仅本次会话信任”（`packages/coding-agent/src/core/trust-manager.ts:74-104`、`packages/coding-agent/src/core/trust-manager.ts:193-254`）。但这些都只控制加载，不控制已加载代码的行为。

### 安装脚本也是代码

Pi 包的 npm 安装没有加 `--ignore-scripts`，npm lifecycle script 默认会在安装时执行；git 包克隆后如果含 `package.json`，也会执行 `npm install` 安装依赖（`packages/coding-agent/src/core/package-manager.ts:2056-2080`、`packages/coding-agent/src/core/package-manager.ts:2125-2133`）。因此 `pi install` 的信任边界与运行扩展代码相同：安装一个包就可能执行任意代码。项目信任阻止未信任项目自动安装包，但不阻止用户手动安装一个不可信包。

### 为什么是“minimal core + 扩展”

从代码结构看，这种设计的收益主要有三点：

1. **产品能力可以独立演进。** MCP、codemode、tool-search、llama 都有各自的包或目录，核心只保留扩展接口；第三方可以替换内建 MCP，而不需要改 `AgentSession`。
2. **策略与机制分离。** 权限判断、计划模式、subagent 编排都由扩展实现；内核只提供 `tool_call`、`before_agent_start`、`ctx.executeTool` 这类机制。代价是内核必须维护一个很大的事件与上下文 API，并保证这些钩子在所有模式下行为一致。
3. **分发单位统一。** 一个 Pi 包可以同时带扩展、skills、prompt templates、themes，安装一次即可整体分发；资源加载器负责把包内资源映射到统一的 `SourceInfo` 和 diagnostics。

代价也很明显：扩展 API 面积大，事件返回值语义复杂；扩展之间靠加载顺序决定冲突；工具无法注销，只能隐藏；热重载是整体替换，旧上下文失效是常见 footgun；扩展出错时的隔离程度取决于事件类型（`tool_call` fail-closed，其他事件记录后继续）。这些都是“把能力交给扩展”的直接成本。

### 热重载的边界

`/reload` 能重载：设置、Pi 包、扩展工厂、skills、prompt templates、themes、AGENTS.md 等项目上下文。它不能重载正在进行的流式输出或压缩（会直接抛错），也不能在不重建运行时的情况下移除单个已注册工具；扩展持有的进程、定时器、文件监听器不会随运行时替换而停止。扩展必须在 `session_shutdown` 中关闭自己启动的资源；否则 reload 后旧实例可能继续运行，而旧 `ctx` 已经不可用（`packages/coding-agent/src/core/agent-session.ts:3897-3938`、`packages/coding-agent/src/core/extensions/types.ts:854-860`）。

`/reload` 还会保留当前 active tools，把当前 active 工具加入 pending 集合，等新运行时注册后再恢复；设置里新增的默认工具会被附加，设置里移除的工具不会自动停用（`packages/coding-agent/src/core/agent-session.ts:3921-3931`）。这避免了 reload 把用户手动调整过的工具集重置，但也意味着“设置已改，工具还在”是可能发生的，需要用户显式调整。

## 代码地图

| 文件 | 职责 |
| --- | --- |
| `packages/coding-agent/src/core/extensions/types.ts` | 扩展 API、事件、工具定义、上下文、provider 配置的全部类型；API 分组从 1646 行开始 |
| `packages/coding-agent/src/core/extensions/loader.ts` | 发现、jiti 导入、工厂执行、注册提交/丢弃、模块缓存 |
| `packages/coding-agent/src/core/extensions/runner.ts` | 事件分发、上下文创建、命令/快捷键/渲染器、provider 冲刷、UI 包装 |
| `packages/coding-agent/src/core/extensions/wrapper.ts` | 把 `ToolDefinition` 适配为 agent-core `AgentTool`，注入工具上下文 |
| `packages/coding-agent/src/core/extensions/virtual-modules.ts` | 宿主模块的虚拟映射，供编译产物中的扩展 import |
| `packages/coding-agent/src/core/extensions/jiti-loader.ts` | 普通 Node 的 lazy jiti 入口 |
| `packages/coding-agent/src/core/extensions/jiti-static-loader.ts` | 编译二进制的 static jiti 入口 |
| `packages/coding-agent/src/core/resource-loader.ts` | 扩展/skill/prompt/theme/context 的统一发现、预信任加载、reload |
| `packages/coding-agent/src/core/skills.ts` | SKILL.md 解析、目录扫描、名称/描述校验、系统提示词 XML 生成 |
| `packages/coding-agent/src/core/prompt-templates.ts` | 模板加载、参数解析、占位符替换、`/name` 展开 |
| `packages/coding-agent/src/core/slash-commands.ts` | 内置 slash command 列表与 `SlashCommandInfo` |
| `packages/coding-agent/src/core/package-manager.ts` | npm/git/local 源解析、安装、更新、卸载、资源收集、项目信任检查 |
| `packages/coding-agent/src/core/pi-manifest.ts` | `package.json` 的 `pi` manifest 解析 |
| `packages/coding-agent/src/core/trust-manager.ts` | trust.json 存储、最近祖先匹配、文件锁 |
| `packages/coding-agent/src/core/project-trust.ts` | 信任决议：override、扩展事件、store、默认策略、UI |
| `packages/coding-agent/src/core/mcp-servers.ts` | MCP server 注册表、配置校验、exposure/toolExposure |
| `packages/coding-agent/src/extensions/index.ts` | 四个内建扩展的注册表 |
| `packages/coding-agent/src/extensions/mcp/index.ts` | MCP 连接、工具注册、exposure、`/mcp` 管理 |
| `packages/coding-agent/src/extensions/codemode/index.ts` | codemode 内建扩展入口 |
| `packages/coding-agent/src/extensions/codemode/tool.ts` | codemode 工具定义、store entry、loadout、脚本说明 |
| `packages/coding-agent/src/extensions/codemode/execute.ts` | sandbox 调用、worker 池、嵌套工具桥接、输出格式化 |
| `packages/coding-agent/src/extensions/tool-search/tool.ts` | BM25 检索、tool_search 工具、deferred 工具加载 |
| `packages/coding-agent/src/extensions/llama/index.ts` | llama.cpp provider 与 `/llama` 命令 |
| `packages/coding-agent/src/modes/rpc/rpc-mode.ts` | RPC 模式的扩展 UI 上下文与请求/响应桥接 |
| `packages/coding-agent/src/modes/interactive/interactive-mode.ts` | TUI 模式的扩展 UI、对话框栈、组件宿主 |
| `packages/coding-agent/examples/extensions/permission-gate.ts` | `tool_call` 权限门的最小示例 |
| `packages/coding-agent/examples/extensions/custom-provider-anthropic/index.ts` | OAuth + 自定义 `streamSimple` 的 provider 示例 |
| `packages/coding-agent/examples/extensions/subagent/index.ts` | 工具编排、外部进程、渲染器、`tool_result` 修正的完整示例 |

## 继续阅读

- [MCP、Codemode 与远程执行](./mcp-codemode.md)：`pi-mcp` 传输与 OAuth、`pi-codemode` QuickJS/WASM Worker 沙箱、`pi-env` SSH daemon 底层实现。
- [coding-agent：CLI 与运行模式](./coding-agent.md)：扩展运行时如何被四种模式绑定，以及 `AgentSession` 的整体结构。
- [工具体系与提示词](./tools.md)：`ToolDefinition` 如何变成模型声明，系统提示词与工具 guidelines 如何拼装。
- [平台化运行时：Durable 与 Chord](./platform.md)：当扩展需要跨进程、持久化或热插拔时，Pi 之外的另一条运行时路线。
- [pi-tui：终端渲染引擎](./tui.md)：扩展组件、footer/header、对话框和自定义编辑器的渲染基础。

源码中的用户文档也可作为补充，但结论应以本文引用的实现为准：`packages/coding-agent/docs/extensions.md`、`skills.md`、`prompt-templates.md`、`packages.md`、`mcp.md`、`codemode.md`。
