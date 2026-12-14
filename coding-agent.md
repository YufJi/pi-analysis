# coding-agent：CLI 架构与运行模式

> 分析基线：pi 1.9.1 · commit 7cf495dd7。本文引用的行号以该提交为准。

`packages/coding-agent` 是 pi 的产品层：把 `pi-ai` 的模型访问、`pi-agent-core` 的 Agent 循环和 `pi-tui` 的终端渲染组合成可执行程序，同时以 SDK 和 RPC 暴露同一套能力。本文只回答三个问题：进程如何启动，服务如何装配，四种运行模式如何共用 `AgentSession`。

先区分两层：**CLI 层**负责 argv、cwd、配置、信任、会话选择、I/O 与退出码；**会话层**负责一次对话的模型、工具、扩展、事件与持久化。`main.ts` 不实现 Agent 循环，`AgentSession` 不读 argv。二者通过 `CreateAgentSessionOptions` 和 `AgentSessionRuntime` 相接。

## 核心结论

1. **CLI 是组合根，不是能力中心。** 启动、参数、信任和退出都在 CLI；模型流、工具执行、压缩、重试、事件扇出都在 `AgentSession`。同一份会话核心被 interactive、print、json、rpc 和 SDK 复用。
2. **启动顺序由会话 cwd 决定。** `createSessionManager()` 先于项目信任、settings 和资源加载，因为 `--session`/`--resume` 可能选中另一个项目的会话（`packages/coding-agent/src/main.ts:741`）。
3. **扩展在 services 阶段加载，运行器却在 `AgentSession` 内创建。** services 只构建 `ModelRuntime`、`SettingsManager`、`ResourceLoader`（`packages/coding-agent/src/core/agent-session-services.ts:135`）；`ExtensionRunner` 由 `AgentSession._buildRuntime()` 创建（`packages/coding-agent/src/core/agent-session.ts:3874`），且要等模式调用 `bindExtensions()` 才触发 `session_start`（`packages/coding-agent/src/core/agent-session.ts:3512`）。
4. **机器可读输出有独立写通道。** 非交互模式启动时会接管 `process.stdout.write`，把普通输出改道 stderr；协议和结果只能通过 `writeRawStdout()` 写入真正的 stdout（`packages/coding-agent/src/core/output-guard.ts:45`）。
5. **`AgentSessionRuntime` 是会话替换边界。** `/new`、`/resume`、`/fork`、`/import` 由它销毁当前会话、重建 cwd 绑定服务并重绑宿主，而不是让模式自己拼装新会话（`packages/coding-agent/src/core/agent-session-runtime.ts:215`）。

## 入口与进程边界

源码里有三个入口：`src/cli.ts`（Node 安装包逻辑入口）、`src/bun/cli.ts`（Bun 编译二进制入口）、`src/rpc-entry.ts`（固定 `--mode rpc` 的专用入口）。

`package.json` 的 bin 指向 `dist/bundle/cli.js`（`packages/coding-agent/package.json:10`）。这不是源码入口的直接转译，而是构建脚本生成的 launcher：启用 Node compile cache 后 `createRequire(import.meta.url)("./cli-runtime.js")` 加载真正的 bundle（`scripts/build-coding-agent-bundle.mjs:248`）。`cli-runtime.js` 由 esbuild 从 `dist/cli.js` 等入口打包。因此“bin 指向 bundle”与“源码入口是 `src/cli.ts`”之间隔着一层启动器。

`src/cli.ts` 只有六行：

```ts
#!/usr/bin/env node
import { setupCli } from "./cli/setup.ts";
import { main } from "./main.ts";

setupCli();
main(process.argv.slice(2));
```

它不 `await` `main()`，也没有顶层 catch。可预期失败由 `main()` 内部通过 `process.exitCode` 或 `process.exit()` 收敛；未预期的 Promise 拒绝依赖 Node 默认行为。`setupCli()` 设置进程标题、环境标记 `PI_CODING_AGENT` 与 `AI_AGENT`、禁用 `process.emitWarning`，并提前配置 undici dispatcher（`packages/coding-agent/src/cli/setup.ts:4`），保证 provider SDK 发请求前代理与超时基础设施已就位。

`src/index.ts` 不参与 CLI 启动：CLI 从 `main.ts` 直接导入 `main`；`index.ts` 是对外 SDK 聚合面，同时 re-export `main` 和四种模式（`packages/coding-agent/src/index.ts:423`、`packages/coding-agent/src/index.ts:425`）。`rpc-entry.ts` 把 `--mode rpc` 前置后调用 `main()`（`packages/coding-agent/src/rpc-entry.ts:13`），package 以 `./rpc-entry` 子路径导出（`packages/coding-agent/package.json:19`），适合被其他进程当作稳定 RPC 可执行文件拉起。

### Bun 入口的特殊处理

Bun 编译二进制从 `src/bun/cli.ts` 启动。该文件只做三件事，然后导入 `../cli.ts`：

```ts
import "./sandbox-env-setup.ts";
import "./runtime-setup.ts";
import "../cli.ts";
```

`sandbox-env-setup.ts` 在模块求值阶段调用 `restoreSandboxEnv()`（`packages/coding-agent/src/bun/sandbox-env-setup.ts:4`）。后者只对 Bun 生效，并在 `process.env` 为空时尝试从 `/proc/self/environ` 恢复环境变量（`packages/coding-agent/src/bun/restore-sandbox-env.ts:19`），用于绕开 Bun 编译二进制在 sandbox 中环境为空的已知问题。`runtime-setup.ts` 注册 Bun 专属 OAuth 流程、设置 Bedrock provider 模块，并把编译进可执行文件的 `quickjs.wasm` 路径交给 `config.ts`（`packages/coding-agent/src/bun/runtime-setup.ts:10`）。之后才执行 `../cli.ts`，所以 `setupCli()` 与 `main()` 只有一份实现。

运行期用 `isBunBinary` 检测 `import.meta.url` 是否包含 `$bunfs`、`~BUN` 或 `%7EBUN`（`packages/coding-agent/src/config.ts:21`）。这个标志会改变资源目录（主题、导出模板、交互资源都从可执行文件旁边找）、自更新方式，以及安装目录替换检测。Bun 二进制代码已嵌入进程，替换可执行文件不影响当前进程，因此 `detectInstallChange()` 对它直接返回 `undefined`（`packages/coding-agent/src/config.ts:565`）。

### stdout 保护

`main()` 在确定 `appMode` 后计算 `shouldTakeOverStdout = appMode !== "interactive" && !isPlainRuntimeMetadataCommand(parsed)`，满足时调用 `takeOverStdout()`（`packages/coding-agent/src/main.ts:710`）。它保存原始 `process.stdout.write`，把当前 `process.stdout.write` 替换为写 stderr 的函数（`packages/coding-agent/src/core/output-guard.ts:54`）。这样共享代码里的 `console.log`、chalk 输出、扩展调试打印都不会污染 JSON 或文本结果。

真正的协议输出走 `writeRawStdout()`：使用接管前保存的 raw write，并把写入串成 Promise 链，避免并发交错（`packages/coding-agent/src/core/output-guard.ts:85`）。遇到 `ENOBUFS`、`EAGAIN`、`EWOULDBLOCK` 等待 10ms 重试，其他错误 `process.exit(1)`（`packages/coding-agent/src/core/output-guard.ts:37`）。`waitForRawStdoutBackpressure()` 让模式等待排空，`flushRawStdout()` 在退出前等待尾部写入（`packages/coding-agent/src/core/output-guard.ts:95`）。

`restoreStdout()` 只在 print/json 跑完后调用（`packages/coding-agent/src/main.ts:1092`）；RPC 不恢复，因为进程最终退出；interactive 不接管，因为 TUI 需要直接控制终端。默认模式下的 `--help`、`--list-models` 也跳过接管，以便正常打印帮助（`packages/coding-agent/src/main.ts:127`）。

## 参数模型与模式判定

`parseArgs()` 是手写解析器，返回扁平 `Args`，包含消息、`@file` 参数、未知长选项和诊断（`packages/coding-agent/src/cli/args.ts:13`）。几个容易忽略的规则：

- `--` 之后不再解析；`@` 开头进入 `fileArgs`，其余进入 `messages`（`packages/coding-agent/src/cli/args.ts:127`）。
- `--print`/`-p` 会顺手把紧跟的非选项参数收进 `messages`（`packages/coding-agent/src/cli/args.ts:221`），所以 `pi -p "prompt"` 不需要额外分隔符；提示词以 `-` 开头时写 `pi -p -- "- ..."`。
- `--mode` 只接受 `text`、`json`、`rpc`；`--thinking` 非法值只记 warning（`packages/coding-agent/src/cli/args.ts:140`、`packages/coding-agent/src/cli/args.ts:211`）。
- 未知 `--long-flag` 不直接报错，而是放进 `unknownFlags` 留给扩展 flag 消费；未知单横线选项才是 error（`packages/coding-agent/src/cli/args.ts:293`）。因此扩展 flag 校验必须等扩展加载完，参数拼写错误可能很晚才暴露。

`Args` 字段大致分四组：

| 组 | 代表字段 | 去向 |
| --- | --- | --- |
| 模式与输出 | `mode`、`print`、`export`、`tuiMode` | `resolveAppMode()`、模式构造 |
| 模型 | `provider`、`model`、`models`、`thinking`、`apiKey` | `resolveCliModel()`、`resolveModelScopeWithDiagnostics()`、`buildSessionOptions()` |
| 会话 | `continue`、`resume`、`session`、`sessionId`、`fork`、`sessionDir`、`noSession`、`name` | `createSessionManager()` |
| 资源与工具 | `extensions`、`noExtensions`、`noMcp`、`skills`、`prompts`、`themes`、`tools`、`excludeTools`、`noTools` | `resourceLoaderOptions` 或 `CreateAgentSessionOptions` |

### 模式判定

`resolveAppMode()` 的优先级固定（`packages/coding-agent/src/main.ts:110`）：

| 优先级 | 条件 | 结果 |
| ---: | --- | --- |
| 1 | `--mode rpc` | `rpc` |
| 2 | `--mode json` | `json` |
| 3 | `--print`，或 stdin 不是 TTY，或 stdout 不是 TTY | `print` |
| 4 | 其余情况 | `interactive` |

`--mode text` 不会强制一次性执行：stdin/stdout 都是 TTY 时仍进交互模式。只要任一标准流被重定向，默认就退到 print，所以 `git diff | pi "review"` 不需要显式 `--print`。`--print` 与 `--mode json` 同用时 json 优先；`--mode rpc` 与 `--print` 同用时 rpc 优先。

`--mode rpc` 不接受 `@file` 参数，启动阶段直接报错退出（`packages/coding-agent/src/main.ts:715`），提示词应通过协议发送。非交互分支的输出模式由 `toPrintOutputMode()` 决定：json 保持不变，其余一律 text（`packages/coding-agent/src/main.ts:123`）。所以 appMode 层面没有单独的 text 模式，text 是 print 的输出格式。

TTY 判定发生在读取 stdin 之前；`readPipedStdin()` 在 stdin 是 TTY 时返回 `undefined`（`packages/coding-agent/src/main.ts:86`）。代码还有一次 `interactive -> print` 的兜底（`packages/coding-agent/src/main.ts:993`），正常路径下前者已经足够。

### 选项如何流入会话

`main()` 把字段分成三个通道：会话选择参数进 `createSessionManager()`；资源参数进 `resourceLoaderOptions`；模型/工具参数经 `buildSessionOptions()` 变成 `CreateAgentSessionOptions`。具体映射：

| CLI 选项 | 接收点 | 行为 |
| --- | --- | --- |
| `--no-extensions`/`-ne` | `resourceLoaderOptions.noExtensions`（`packages/coding-agent/src/main.ts:864`） | 关闭扩展发现与内置扩展，但显式 `-e` 仍加载 |
| `--no-mcp` | `disabledBuiltinExtensions: ["mcp"]`（`packages/coding-agent/src/main.ts:865`） | 只禁用内置 MCP 扩展 |
| `--extension`/`-e` | `additionalExtensionPaths`（`packages/coding-agent/src/main.ts:860`） | 支持文件、目录和 `builtin:<name>` |
| `--model`/`--provider` | `resolveCliModel()`（`packages/coding-agent/src/main.ts:518`） | 解析 provider、model 和 `:<thinking>` 后缀 |
| `--models` | `resolveModelScopeWithDiagnostics()`（`packages/coding-agent/src/main.ts:893`） | 构造 Ctrl+P 循环范围 |
| `--thinking` | `buildSessionOptions()`（`packages/coding-agent/src/main.ts:565`） | 显式值优先于 model 后缀和作用域默认值 |
| `--api-key` | `modelRuntime.setRuntimeApiKey()`（`packages/coding-agent/src/main.ts:920`） | 非持久化运行时覆盖 |
| `--no-tools`/`--no-builtin-tools` | `options.noTools`（`packages/coding-agent/src/main.ts:583`） | 分别映射为 `"all"` 与 `"builtin"` |
| `--tools`/`--exclude-tools` | `options.tools`/`excludeTools`（`packages/coding-agent/src/main.ts:588`） | 由 SDK 计算最终激活集合 |
| `--no-session` | `SessionManager.inMemory()`（`packages/coding-agent/src/main.ts:406`） | 不落盘 |
| `--session-dir` | `sessionDir`（`packages/coding-agent/src/main.ts:746`） | 优先级高于环境变量和 settings |
| `--approve`/`--no-approve` | `projectTrustOverride`（`packages/coding-agent/src/cli/args.ts:285`） | 单次运行覆盖信任决定 |
| `--tui-mode` | `InteractiveModeOptions.tuiMode`（`packages/coding-agent/src/main.ts:1057`） | fullscreen 或 regular |
| `--offline` | 环境变量 `PI_OFFLINE`（`packages/coding-agent/src/main.ts:623`） | 关闭启动期网络操作 |

## 启动流程

```text
process.argv
   │
   ▼
dist/bundle/cli.js (Node launcher) 或 dist/pi (Bun binary)
   │  Node: createRequire → cli-runtime.js
   │  Bun:  bun/cli.ts → restore env → runtime-setup → cli.ts
   ▼
cli.ts: setupCli() → main(argv)
   │
   ├─[A] 旁路命令: auth / install|update|list / config / mcp ──▶ 退出
   │
   ├─[B] parseArgs()
   │      ├─ 诊断 error ──▶ exit 1
   │      ├─ --version ──▶ exit 0
   │      └─ --export ──▶ exit 0 / 1
   │
   ├─[C] resolveAppMode() + stdout 接管 + 参数组合校验
   │      runMigrations(cwd)
   │      startup SettingsManager + settings diagnostics
   │      first-time setup / --use-theme
   │      sessionDir → createSessionManager()
   │      missing session cwd 处理 → --name 写入
   │
   ├─[D] ProjectTrustStore
   │      createAgentSessionRuntime(createRuntime)
   │        └─ createRuntime:
   │             project trust
   │             → SettingsManager(runtime)
   │             → createAgentSessionServices()
   │             → 模型作用域 + buildSessionOptions()
   │             → createAgentSessionFromServices()
   │             → AgentSession
   │
   ├─[E] 启动诊断
   │      ├─ --help ──▶ exit 0
   │      ├─ --list-models ──▶ exit 0
   │      ├─ runtime error / 非交互无模型 ──▶ exit 1
   │      └─ stdin + initialMessage + theme
   │
   └─[F] 模式分发
          ├─ rpc ────────▶ runRpcMode()
          ├─ interactive ─▶ InteractiveMode.init()/run()
          └─ print/json ──▶ runPrintMode()
```

### 阶段 A：旁路命令

`main()` 在 `parseArgs()` 之前处理“不是普通会话”的命令：`runAuthCommand(args)`（`packages/coding-agent/src/main.ts:629`）处理登录、登出、凭证检查、打印 API key/bearer token；`handlePackageCommand(args)`（`packages/coding-agent/src/main.ts:655`）处理安装、删除、更新、列出扩展包；`handleConfigCommand(args)`（`packages/coding-agent/src/main.ts:668`）打开配置 TUI；`args[0] === "mcp"`（`packages/coding-agent/src/main.ts:672`）懒加载 MCP 命令。这些命令都不进入普通会话启动流程；`package`/`config` 额外接收扩展 factories。

### 阶段 B：参数、版本与导出

`parseArgs()` 之后，error diagnostics 打印并退出 1（`packages/coding-agent/src/main.ts:679`）。`--version` 直接打印并退出 0（`packages/coding-agent/src/main.ts:690`）；`--export` 调用 `exportFromFile()`，失败退出 1，成功退出 0（`packages/coding-agent/src/main.ts:695`）。两者都在创建会话服务之前，因此不需要模型、auth 或扩展运行环境。

### 阶段 C：配置、迁移与会话选择

`runMigrations(cwd)` 在参数校验之后、启动 settings 之前执行（`packages/coding-agent/src/main.ts:724`）。它把旧 `oauth.json`/`settings.json` 的 API key 迁到 `auth.json`、把 agent 根目录的会话移入 `sessions/`、把旧 tools 目录下的 `fd`/`rg` 移到 bin、迁移 keybindings、处理扩展系统弃用警告（`packages/coding-agent/src/migrations.ts:305`）。

配置目录没有统一的“ensure”步骤。`getAgentDir()` 默认 `~/.pi/agent`，可由 `PI_CODING_AGENT_DIR` 覆盖（`packages/coding-agent/src/config.ts:637`）；settings、auth、trust、sessions 各自由存储层在首次写入或首次需要时创建目录，会话目录在 `SessionManager` 创建时按需创建（`packages/coding-agent/src/core/session-manager.ts:599`）。

接着创建 `startupSettingsManager` 并收集 settings 诊断（`packages/coding-agent/src/main.ts:727`）。它主要用于解析 `sessionDir`、判断首次设置、提供信任默认值；runtime 阶段会另建一个按真实信任状态加载的 settings。首次设置只在官方发行版、启用实验特性、使用默认 agentDir 且 settings 不存在时运行（`packages/coding-agent/src/cli/startup-ui.ts:151`），询问是否共享分析数据并写回全局 settings（`packages/coding-agent/src/cli/startup-ui.ts:202`）。`--use-theme` 也在这个阶段应用（`packages/coding-agent/src/main.ts:737`）。

`sessionDir` 优先级是 `--session-dir` > `PI_CODING_AGENT_SESSION_DIR` > `settings.sessionDir`（`packages/coding-agent/src/main.ts:746`）。随后 `createSessionManager()` 决定具体会话：

- `--no-session`、`--help`、`--list-models` 使用内存会话（`packages/coding-agent/src/main.ts:406`）。
- `--fork` 解析路径/ID，调用 `SessionManager.forkFrom()` 把历史复制到当前目录（`packages/coding-agent/src/main.ts:410`）。
- `--session` 按路径或精确/前缀 ID 查找；全局匹配到其他项目时询问是否 fork 到当前目录（`packages/coding-agent/src/main.ts:433`）。
- `--resume` 打开 TUI 选择器（`packages/coding-agent/src/main.ts:457`）；`--continue` 打开当前目录最近会话（`packages/coding-agent/src/main.ts:474`）。
- `--session-id` 在当前目录查找，找不到则新建（`packages/coding-agent/src/main.ts:478`）；其余情况新建（`packages/coding-agent/src/main.ts:490`）。

会话文件头记录它自己的工作目录。若该目录已不存在，交互模式弹出选择：继续（本次使用当前 cwd）、fork 到当前 cwd（保留原会话）、或取消；非交互模式直接报 `MissingSessionCwdError` 并退出 1（`packages/coding-agent/src/main.ts:752`）。判定函数是 `getMissingSessionCwdIssue()`；运行时入口再用 `assertSessionCwdExists()` 包装它（`packages/coding-agent/src/core/session-cwd.ts:68`）。

### 阶段 D：运行时工厂

`createRuntime` 是真正的组合根（`packages/coding-agent/src/main.ts:810`），首次启动和每次会话替换时执行：

1. 计算项目信任。存在需要信任的项目资源、没有 CLI 覆盖、也没有进程缓存时，把 `resolveProjectTrust` 传给资源加载器；否则使用覆盖值、trust store 或“无资源即信任”的默认（`packages/coding-agent/src/main.ts:821`）。
2. 用解析后的信任状态创建 `SettingsManager`（`packages/coding-agent/src/main.ts:826`）。
3. 调 `createAgentSessionServices()`，构建 `ModelRuntime`（读取 `auth.json`/`models.json`）、`DefaultResourceLoader`，并加载扩展（`packages/coding-agent/src/main.ts:827`）。
4. 汇总诊断：信任扩展错误、services 诊断、settings 诊断、扩展加载错误/警告（`packages/coding-agent/src/main.ts:876`）。
5. 解析 `--models` 或 settings 的 enabled models（`packages/coding-agent/src/main.ts:890`），调 `buildSessionOptions()`（`packages/coding-agent/src/main.ts:900`）。
6. `--api-key` 在模型确定后写入运行时覆盖（`packages/coding-agent/src/main.ts:913`），再调 `createAgentSessionFromServices()`（`packages/coding-agent/src/main.ts:924`）。
7. 应用 CLI thinking 覆盖、收集模型回退警告，返回 session、services 和 diagnostics（`packages/coding-agent/src/main.ts:936`）。

`createAgentSessionRuntime()` 先 `assertSessionCwdExists()`，再执行工厂，并把工厂保存在 runtime 上供后续替换（`packages/coding-agent/src/core/agent-session-runtime.ts:461`）。

### 阶段 E：启动诊断与提前退出

运行时创建完成后，CLI 才做需要完整环境的事情：`--help` 打印扩展注册的 CLI flag（`packages/coding-agent/src/main.ts:973`）；`--list-models` 枚举扩展 provider 与模型目录（`packages/coding-agent/src/main.ts:982`）；stdin 只在非 RPC 模式读取（`packages/coding-agent/src/main.ts:989`）；`buildInitialMessage()` 合并 stdin、`@file` 和第一条消息（`packages/coding-agent/src/main.ts:999`）；主题、弃用警告、运行时诊断都在这里处理（`packages/coding-agent/src/main.ts:1001`）。

runtime diagnostics 中只要有 error，CLI 就退出 1；若包含扩展加载失败，再追加 `-ne` 提示（`packages/coding-agent/src/main.ts:1013`）。非交互模式没有可用模型时退出 1；交互模式允许继续启动，在提交时给出登录指引（`packages/coding-agent/src/main.ts:1021`）。`--help`/`--list-models` 必须先建完整 runtime，这是有意的取舍：扩展 flag 和 provider 只有加载后才能枚举。

| 时点 | 条件 | 行为 |
| --- | --- | --- |
| 旁路阶段 | `auth`/`install`/`update`/`list`/`config`/`mcp` 完成 | 设置 exitCode 或直接退出 |
| 参数解析 | error diagnostic | exit 1 |
| 参数解析 | `--version` / `--export` | exit 0 / 0 或 1 |
| 模式校验 | RPC 携带 `@file` | exit 1 |
| 组合校验 | `--fork`/`--session-id` 冲突或 ID 非法 | exit 1 |
| 环境 | 当前工作目录已不存在 | exit 1 |
| 会话选择 | 找不到会话、选择器取消、缺失 cwd | exit 1 或 0 |
| 运行时 | 扩展加载/flag 校验/runtime error | exit 1 |
| 模型 | 非交互无可用模型 | exit 1 |
| 元信息 | `--help`/`--list-models` | exit 0 |

## 服务图与会话装配

```text
                              main.ts
                   (argv / cwd / env / exit codes)
                     │                    │
                     │                    └── ProjectTrustStore (trust.json)
                     ▼
            AgentSessionRuntime ─────────────────────────────┐
            │  _services                                       │ _session
            ▼                                                  ▼
    AgentSessionServices                                  AgentSession
    ├─ ModelRuntime                                       ├─ Agent (pi-agent-core)
    │   ├─ AuthStorage (auth.json)                        ├─ SessionManager
    │   └─ models.json / provider catalog                 ├─ SettingsManager (ref)
    ├─ SettingsManager                                    ├─ ExtensionRunner
    ├─ DefaultResourceLoader                              │   └─ extensions / commands / flags
    │   └─ extensions, skills, prompts, themes, AGENTS.md ├─ Tool registry / definitions
    └─ diagnostics                                        ├─ CacheWarmer
                                                          └─ event listeners
                                                                 │
                              ┌──────────────────────────────────┼──────────────────────────┐
                              ▼                                  ▼                          ▼
                       InteractiveMode                     runPrintMode                 runRpcMode
                       (TUI + input loop)                  (text / JSONL)               (JSONL RPC)
```

`SessionManager` 由 CLI 创建后传入，不属于 `AgentSessionServices`；`ExtensionRunner` 和工具注册表由 `AgentSession` 创建，也不属于 services。

`AgentSessionServices` 只有 `cwd`、`agentDir`、`modelRuntime`、`settingsManager`、`resourceLoader` 和 `diagnostics`（`packages/coding-agent/src/core/agent-session-services.ts:73`）。构建顺序：

1. `ModelRuntime.create()`：装配 `auth.json`、`models.json`、provider catalog 和凭证存储（`packages/coding-agent/src/core/agent-session-services.ts:140`）。`ModelRuntime` 内部默认使用 `AuthStorage`，普通会话路径不单独创建 auth 服务；只有 `auth check` 直接使用 `AuthStorage`/`ReadOnlyAuthStorage`（`packages/coding-agent/src/main.ts:222`），登录、登出和凭证打印仍走 `ModelRuntime`（`packages/coding-agent/src/core/model-runtime.ts:219`）。
2. `SettingsManager.create()`：合并全局与项目 settings，项目未信任时跳过项目文件（`packages/coding-agent/src/core/agent-session-services.ts:147`）。
3. `new DefaultResourceLoader(...)` 并 `reload()`（`packages/coding-agent/src/core/agent-session-services.ts:148`）。这是扩展、skills、prompts、themes、context files 的实际加载点。
4. 把扩展注册的 provider、native provider、virtual model 从 `extensionsResult.runtime.pending*` 取出并注册到 `ModelRuntime`，失败转 error diagnostic（`packages/coding-agent/src/core/agent-session-services.ts:158`）。
5. `modelRuntime.refresh({ allowNetwork: false })`，把 `models.json` 错误降级为 warning（`packages/coding-agent/src/core/agent-session-services.ts:194`）。
6. 校验扩展 CLI flag，未知 flag 变成 error diagnostic（`packages/coding-agent/src/core/agent-session-services.ts:201`）。

services 不创建 `SessionManager`、`Agent`、`AgentSession`、`ExtensionRunner` 或工具注册表。它只负责“与 cwd 绑定的基础设施”。`DefaultResourceLoader` 还持有一个 `EventBus`（默认 `createEventBus()`，`packages/coding-agent/src/core/resource-loader.ts:413`），扩展加载时传入；事件处理器异常会被捕获并打印，不会传播回发射方（`packages/coding-agent/src/core/event-bus.ts:12`）。

| 对象 | 创建者 | 生命周期 | 说明 |
| --- | --- | --- | --- |
| `ProjectTrustStore` | `main()` | 进程 | 读写 `agentDir/trust.json` |
| `SessionManager` | CLI / `AgentSessionRuntime` | 会话或替换周期 | 持久化或内存会话 |
| `AgentSessionRuntime` | `main()` | 进程 | 持有当前 session + services |
| `ModelRuntime` | services | 单个 runtime | auth、provider、模型目录 |
| `SettingsManager` | services | 单个 runtime | 全局 + 项目 settings |
| `DefaultResourceLoader` | services | 单个 runtime | 扩展、skills、prompts、themes、context |
| `Agent` / `AgentSession` | `createAgentSession()` | 单个 session | 低层循环 + 产品语义 |
| `ExtensionRunner` / 工具注册表 | `AgentSession` | 单个 session，reload 重建 | 扩展事件与工具包装 |

services 的生命周期是“每个 runtime 一套”。`/resume` 切到另一个项目时必然重建 `ModelRuntime`、`SettingsManager`、`ResourceLoader`；同一 cwd 的 `/new` 也会重建，而不是复用旧 services。这样项目级 provider、settings、扩展和模型目录不会互相污染。

### `AgentSession` 与 `AgentSessionRuntime` 的边界

`AgentSession` 负责**一次会话内**的状态机：输入（`prompt`/`steer`/`followUp`/`sendUserMessage`）、工具与激活集合、扩展 runner、模型/thinking 切换、压缩、自动重试、溢出恢复、队列、`agent_settled`、事件合成与落盘，以及 `dispose()` 清理（`packages/coding-agent/src/core/agent-session.ts:432`）。

`AgentSessionRuntime` 负责**跨会话**的替换：`switchSession()`、`newSession()`、`fork()`、`importFromJsonl()` 会触发 `session_before_switch`/`session_before_fork`，中止当前会话，发出 `session_shutdown`，调用 `beforeSessionInvalidate`，销毁旧 session，重新执行工厂，替换 session/services，重绑宿主，最后执行 `withSession` 回调（`packages/coding-agent/src/core/agent-session-runtime.ts:186`）。`dispose()` 还会等待凭证写入完成，例如 OAuth refresh 已消耗旧 refresh token 时，退出前必须保存新 token（`packages/coding-agent/src/core/agent-session-runtime.ts:443`）。它不创建 UI，也不决定错误展示，这些由模式通过 `setRebindSession()` 和调用方错误处理完成。

这种分层让 `/new`、`/resume` 不依赖 interactive：RPC 和 print 也能通过 runtime 的会话控制动作替换会话。

## 创建会话：从 CLI 选项到 AgentSession

`createAgentSession()` 是 SDK 主工厂（`packages/coding-agent/src/core/sdk.ts:191`）。默认行为：

| 选项 | 缺省值 |
| --- | --- |
| `cwd` | `options.cwd` → `sessionManager.getCwd()` → `process.cwd()` |
| `agentDir` | `getAgentDir()`，通常 `~/.pi/agent` |
| `modelRuntime` | 用 `agentDir/auth.json` 与 `models.json` 新建 |
| `settingsManager` | `SettingsManager.create(cwd, agentDir)` |
| `sessionManager` | 持久化到默认 sessionDir |
| `resourceLoader` | `DefaultResourceLoader`，创建后立即 `reload()` |
| `model` | 显式 `options.model`、会话历史中的模型，或 `findInitialModel()` |
| `thinkingLevel` | 显式 `options.thinkingLevel`、会话历史、settings 或模型默认值，最后按模型能力 clamp |
| `tools`/`noTools`/`excludeTools` | settings 的 `defaultTools`，否则内置 read/bash/edit/write |

`cwd` 只做路径归一化，不检查目录是否存在（`packages/coding-agent/src/core/sdk.ts:192`）。CLI 在 `process.cwd()` 调用和 `assertSessionCwdExists()` 中负责存在性检查；SDK 调用方需要自己保证 cwd 真实存在。传入 `resourceLoader`、`modelRuntime`、`settingsManager`、`sessionManager` 都会跳过对应的默认创建逻辑（`packages/coding-agent/src/core/sdk.ts:198`）。

有会话历史时，模型选择先看 `options.model`；没有则从会话树当前分支读取最后一次 `model_change`，只有该 provider 配置了 auth 才恢复（`packages/coding-agent/src/core/sdk.ts:224`）。恢复失败则调用 `findInitialModel()`：settings 默认、provider 默认、首个可用模型（`packages/coding-agent/src/core/model-resolver.ts:540`）。作用域模型的选择在 CLI 的 `buildSessionOptions()` 中先做。仍无模型时返回 `modelFallbackMessage`，但会话仍创建；CLI 在交互模式显示提示，非交互模式退出。thinking 的顺序类似：显式 CLI 值 → 会话历史 → 每模型 settings → 全局默认 → clamp（`packages/coding-agent/src/core/sdk.ts:253`）；完全没有模型时强制 `"off"`。

模型和 thinking 会写回会话：新会话写 `model_change` 和 `thinking_level_change`；旧会话缺少 thinking entry 时补写（`packages/coding-agent/src/core/sdk.ts:442`）。这就是恢复时能还原界面的原因。

工具计算分四步（`packages/coding-agent/src/core/sdk.ts:280`）：取 `defaultToolNames`（`noTools` 时为空，否则 settings 默认或内置默认）；若 `tools` 全是 `+name`/`-name`，当作“对默认集合的修改”；否则 `tools` 整体替换默认集合；最后用 `excludeTools` 的通配符 matcher 过滤。`noTools: "builtin"` 只关闭内置默认工具，扩展/custom 工具保留；`noTools: "all"` 连 MCP 工具也关闭。

`createAgentSession()` 创建 `Agent` 时把模型流、上下文转换和扩展钩子全部接进去（`packages/coding-agent/src/core/sdk.ts:403`）：`streamFn` 只在 session 请求上启动 cache warmer，然后调用 `modelRuntime.streamSimple()`；`transformContext` 调用扩展的 `emitContext()`；`onPayload`/`onResponse`/`onProviderStreamEvent` 和 `before_provider_headers` 通过 `extensionRunnerRef.current` 转发。这里用一个可变 ref 把 Agent 和 AgentSession 解耦：Agent 不需要知道 runner 的生命周期，AgentSession 在每次 `_buildRuntime()` 时更新 `ref.current`（`packages/coding-agent/src/core/agent-session.ts:3881`）。会话替换或 reload 后，旧 runner 失效，新 runner 自动接管。

最后创建 `AgentSession`，传入 session manager、settings、resource loader、model runtime、cache warmer、工具选择结果、`extensionRunnerRef` 和 `sessionStartEvent`（`packages/coding-agent/src/core/sdk.ts:455`）。此时**还没有**发出 `session_start`；`bindExtensions()` 才是扩展生命周期开始的时刻。

### 初始消息在 CLI 层构造

`createAgentSession()` 没有 initial message 参数。初始消息由 `buildInitialMessage()` 完成（`packages/coding-agent/src/cli/initial-message.ts:20`），顺序是 piped stdin → `@file` 文本 → 第一条 CLI message。存在 `fileArgs` 时先调用 `processFileArguments()`，并延迟图片缩放，等扩展选出请求模型后再由 AgentSession 处理（`packages/coding-agent/src/main.ts:253`）。文本文件被包成 `<file name="...">...</file>` 块，每个块自带换行（`packages/coding-agent/src/cli/file-processor.ts:78`）。

`buildInitialMessage()` 用空字符串连接三段内容，不额外插入分隔符（`packages/coding-agent/src/cli/initial-message.ts:40`）。stdin 内容会被 `trim()`，所以它与后面的 `<file>` 块之间没有自动换行，依赖调用方内容自带边界。构造完成后，第一条 message 从 `parsed.messages` 移除，剩余消息留给模式顺序发送。interactive 模式用 `initialMessage`/`initialImages` 发第一条 prompt，再用 `initialMessages` 发后续（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1389`）；print/json 先发 `initialMessage`，再依次发 `messages`（`packages/coding-agent/src/modes/print-mode.ts:137`）。

### 恢复、fork 与 picker 的入口

| 行为 | 入口 | 底层 |
| --- | --- | --- |
| 恢复指定会话 | `--session <路径或 ID>` | `resolveSessionPath()` + `SessionManager.open()` |
| 恢复最近会话 | `--continue` | `SessionManager.continueRecent()` |
| 选择会话 | `--resume` | `selectSession()` TUI + `SessionManager.list/listAll()` |
| 复制到新项目 | `--fork <路径或 ID>` | `SessionManager.forkFrom()` |
| 指定 ID 新建 | `--session-id` | 先查当前项目，再 `SessionManager.create()` |
| 会话内分叉 | `/fork`、`/clone` | `AgentSessionRuntime.fork()` + `createBranchedSession()` |
| 会话树导航 | `/tree` | `AgentSession.navigateTree()` |

`--fork` 与 `/fork` 不是同一件事：前者把整个会话历史复制到当前 cwd 的新会话；后者在当前会话的 entry 树上从某个用户消息处分叉。`--fork` 不能与 `--session`、`--continue`、`--resume`、`--no-session` 同用（`packages/coding-agent/src/main.ts:341`）；`--session-id` 不能与 `--session`、`--continue`、`--resume` 同用（`packages/coding-agent/src/main.ts:357`）。

`--resume` 的选择器是独立的启动 TUI，不属于 `InteractiveMode`。它用同一个 `createStartupTui()`，关闭时 flush stdout，避免调用方紧接着 `process.exit` 时丢失终端复位序列（`packages/coding-agent/src/cli/session-picker.ts:27`）。

## 四种运行模式

| 模式 | 输入 | 输出 | 结束条件 | 共享 |
| --- | --- | --- | --- | --- |
| interactive | TUI editor + 按键 | 终端渲染 | Ctrl+D、双击 Ctrl+C、`/quit`、扩展 shutdown | `AgentSession` |
| print (text) | 初始消息 + 依次消息 | 最后一条 assistant 文本 | 所有 prompt 完成 | `AgentSession` |
| print (json) | 同上 | session header + JSONL 事件 | 所有 prompt 完成 | `AgentSession` |
| rpc | stdin JSONL 命令 | stdout JSONL 响应/事件 | stdin EOF、信号、扩展 shutdown | `AgentSession` |

### InteractiveMode 的装配

`InteractiveMode` 同时是 TUI 控制器和输入循环（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:579`）。构造时读取 TUI 模式、终端能力、主题、编辑器 padding、滚动条等（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:749`），创建 `TuiMainScreen`/`TuiAltScreen` 和容器树（header、resources、chat、pending、status、widgets、editor、footer）（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:771`），并注册 `setBeforeSessionInvalidate()` 与 `setRebindSession()`：会话替换时清理扩展 UI、重绑新 session、应用主题、显示新 runtime 诊断（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:762`）。

`init()` 的顺序值得注意（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1108`）：注册信号与 `uncaughtException` 处理；建立组件树并挂载渲染器；**先启动 TUI，再绑定扩展**，这样 `session_start` 扩展处理器可以立即使用交互式对话框（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1158`）；确保 `fd`/`rg` 可用（下载期间只显示状态）；再调 `rebindCurrentSession()` 绑定扩展、恢复主题和状态、渲染历史消息（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1262`）。

`run()` 先 `await init()`，再并行启动模型目录刷新、版本检查、扩展包更新检查、tmux 键盘检查；这些失败不阻止交互（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1310`）。然后显示启动诊断、迁移提示、模型回退警告和上次崩溃提示，发送初始消息，进入 `while (true) { await getUserInput(); await session.prompt(input) }` 循环。`getUserInput()` 只是从 `pendingUserInputs` 取一条，或注册 `onInputCallback` 等待编辑器提交（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4545`）。

真正的输入分派在 editor 的 submit handler（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:3440`）：`/settings`、`/model`、`/thinking`、`/export`、`/fork`、`/tree`、`/resume`、`/login`、`/reload` 等内置命令由 InteractiveMode 处理；扩展命令、prompt template、skill 命令交给 `session.prompt()`，后者先尝试扩展命令，再展开 skill/prompt，最后进入 Agent（`packages/coding-agent/src/core/agent-session.ts:2214`）。`!command` 由当前 pi 进程直接执行 bash（不经过模型），`!!command` 执行但不进上下文；流式输出时普通输入以 `streamingBehavior: "steer"` 排队（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:3626`），压缩期间进入压缩队列，扩展命令仍立即执行。事件订阅在 `subscribeToAgent()` 中建立，每个 `AgentSessionEvent` 交给 `handleEvent()` 更新流式消息、工具组件、队列、footer 和状态行（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:3648`）。渲染细节属于 `pi-tui`，见 [终端渲染](./tui.md)。

关闭分两种（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4591`）：用户主动退出（Ctrl+D、双击 Ctrl+C、`/quit`、扩展 `ctx.shutdown()`）先停 TUI，再 `runtimeHost.dispose()`，打印 resume 命令并退出 0，避免扩展清理时重绘最后一帧；信号退出（SIGTERM/SIGHUP，Windows 还有 SIGBREAK）先 `runtimeHost.dispose()` 发 `session_shutdown`，再 drain 输入、停 TUI、flush、退出 0（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4598`）。`stop()` 移除监听、停 TUI、注销信号处理器（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:7471`），但不负责 `runtime.dispose()`，因为不同关闭路径顺序不同。

### Print 模式

`runPrintMode()` 是 text 与 json 的共同实现（`packages/coding-agent/src/modes/print-mode.ts:34`）：注册 SIGTERM/SIGHUP（第一次信号清理并退出 143/129，第二次强制退出）；设置 `setRebindSession()`，会话替换后重新订阅、重绑扩展、把新诊断写到 stderr（`packages/coding-agent/src/modes/print-mode.ts:75`）；建立订阅（json 模式每个事件经 `toJsonEvent()` 序列化后 `writeRawStdout()`，并等待 stdout 背压）（`packages/coding-agent/src/modes/print-mode.ts:85`）；json 先写 session header，再 `bindExtensions({ mode: "json" })`，text 用 `mode: "print"`（`packages/coding-agent/src/modes/print-mode.ts:128`）；依次 `session.prompt()`；text 只取最后一条 assistant 消息的文本块，`error`/`aborted` 写 stderr 返回 1，`length` 写截断警告返回 1（`packages/coding-agent/src/modes/print-mode.ts:145`）；finally 中 `disposeRuntime()`、注销信号、`flushRawStdout()`（`packages/coding-agent/src/modes/print-mode.ts:172`）。

`runPrintMode()` 返回数字而不是直接 `process.exit`。`main()` 在非零时设置 `process.exitCode`，然后正常返回，让 Node 事件循环自然结束，这样 raw stdout 尾部写入有机会完成（`packages/coding-agent/src/main.ts:1093`）。json 模式输出完整 session 事件流（包含工具执行事件）；text 模式只输出最终 assistant 文本。

### JSON 事件映射

`AgentSessionEvent` 由 pi-agent-core 的 `AgentEvent`（消息、工具、turn、agent 起止）和 coding-agent 增加的会话事件合成（`agent_settled`、`queue_update`、压缩、entry、session info、thinking、重试、`bash_execution_update`）（`packages/coding-agent/src/core/agent-session.ts:211`）。

`toJsonEvent()` 只改 `message_update`（`packages/coding-agent/src/modes/json-event.ts:46`）：删除累积的 `partial` 快照，只保留增量 assistant 事件和 `usage`；`toolcall_start` 从 `partial` 取出当前 tool call 的 `id` 与 `name` 放进事件，再删除 `partial`；其他事件原样通过。`message_start` 给初始消息，deltas 构造文本，`message_end` 给最终权威消息。因此 JSON 客户端不需要保存不断增长的 `partial`，仍能拿到 tool call 身份和 usage。RPC 复用同一个 `toJsonEvent()`（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:329`），两种模式的 session 事件形状一致。

### RPC 模式

`runRpcMode()` 是长期运行的 JSONL 服务端（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:55`）。它再次 `takeOverStdout()`（幂等），建立统一 `output()` 走 `writeRawStdout(serializeJsonLine(obj))`，订阅 session 事件并以 `toJsonEvent()` 写出，然后 `bindExtensions({ mode: "rpc", uiContext: createExtensionUIContext(), ... })`（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:338`）。

协议有四类记录：stdin command（带可选 `id`，`type` 区分动作）、stdout response（`{type:"response", command, success, data?/error?}`）、stdout event（session 事件，通常无 `id`）、双向 extension UI request/response。命令处理是一个大 `switch`（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:401`），覆盖提示（`prompt`/`steer`/`follow_up`/`abort`/`clear_queue`/`new_session`）、状态、模型、thinking 与队列模式、压缩/重试、bash、会话管理（`switch_session`/`fork`/`clone`/`get_entries`/`get_tree` 等）、`get_messages` 和 `get_commands`。

`prompt` 的响应时机特殊：命令立即开始处理，但只有 preflight 成功后才发 response，`data.disposition` 是 `"started"`、`"queued"` 或 `"handled"`（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:409`）。response 成功不代表模型回答完成，完成要看 `agent_settled`。`handleInputLine()` 对每行独立调用，不等待前一行，所以多个命令可以并发，客户端必须按 `id` 关联。

扩展 UI 桥由 `createExtensionUIContext()` 实现（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:141`）：`select`/`confirm`/`input`/`editor` 生成随机 `id`，写一条 `extension_ui_request`，把 Promise 存进 `pendingExtensionRequests`，等客户端回 `extension_ui_response`；`notify`、`setStatus`、`setTitle`、`set_editor_text` 是 fire-and-forget。TUI 专属能力（终端原始输入、自定义组件、footer/header、theme 切换）在 RPC 下降级或返回空值。

输入结束或退出：stdin `end` 触发 `shutdown(0)`（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:817`）；SIGTERM/SIGHUP 触发 `shutdown(143/129)`，清理期间再次信号才强制退出；扩展 `ctx.shutdown()` 只设标记，`checkShutdownRequested()` 在输入已挂接、没有活动命令、session 空闲时才真正关闭（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:754`）；`shutdown()` 先 `runtimeHost.dispose()`，再 detach 输入、flush（SIGTERM 除外）、kill 子进程、`process.exit`（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:732`）。`runRpcMode()` 最后返回一个永不 resolve 的 Promise，保持进程存活（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:836`）。

`RpcClient` 是 TypeScript 客户端（`packages/coding-agent/src/modes/rpc/rpc-client.ts:56`）。`start()` 用 `spawn("node", [cliPath, "--mode", "rpc", ...])` 启动子进程，默认 `cliPath = "dist/cli.js"`（`packages/coding-agent/src/modes/rpc/rpc-client.ts:81`），收集 stderr、严格按 JSONL 读取 stdout、为请求分配递增 ID 并存进 `pendingRequests`，退出或启动错误时拒绝所有 pending 请求。`stop()` 先 SIGTERM，1 秒后 SIGKILL（`packages/coding-agent/src/modes/rpc/rpc-client.ts:145`）。默认路径相对当前工作目录，仓库外使用时要显式传 `cliPath` 或指向已安装包的 `dist/cli.js`。

## 扩展在启动链中的位置

扩展系统在启动链上有四个挂接点：

1. **factories 进入 CLI。** `main()` 把内置扩展与调用方提供的 `MainOptions.extensionFactories` 合并（`packages/coding-agent/src/main.ts:622`）。内置扩展包括 `llama.cpp`、`codemode`、`tool-search`、`mcp`（`packages/coding-agent/src/extensions/index.ts:7`）。
2. **ResourceLoader 加载扩展。** `createAgentSessionServices()` 创建 `DefaultResourceLoader` 并 `reload()`，执行发现、包安装、信任预加载、最终加载、冲突诊断（`packages/coding-agent/src/core/resource-loader.ts:549`）。`--no-extensions` 只保留 CLI 显式路径（`packages/coding-agent/src/core/resource-loader.ts:617`）；`--no-mcp` 通过 `disabledBuiltinExtensions` 过滤 `builtin:mcp`。
3. **services 消费扩展注册。** 扩展的 provider/native provider/virtual model 注册被转移到 `ModelRuntime`；扩展 CLI flag 被校验并写入 runtime flagValues（`packages/coding-agent/src/core/agent-session-services.ts:158`）。
4. **AgentSession 创建并绑定 ExtensionRunner。** 构造函数调用 `_buildRuntime()`，从 `resourceLoader.getExtensions()` 取出扩展，创建 `ExtensionRunner`，注册工具包装，更新 `extensionRunnerRef`（`packages/coding-agent/src/core/agent-session.ts:3843`）。但 `session_start` 要等模式调用 `bindExtensions()` 才发出（`packages/coding-agent/src/core/agent-session.ts:3490`）。

项目信任只在存在需要信任的资源时触发：cwd 的 `.pi` 下有 `settings.json`、`mcp.json`、`extensions`、`skills`、`prompts`、`themes`、`SYSTEM.md` 或 `APPEND_SYSTEM.md`，或者 cwd/祖先目录有 `.agents/skills`（`packages/coding-agent/src/core/trust-manager.ts:193`）。它在资源加载器内部有单独一轮：`reload({ resolveProjectTrust })` 先 `loadProjectTrustExtensions()`，强制项目未信任，只加载全局和 CLI 扩展，让扩展可以处理 `project_trust` 事件（`packages/coding-agent/src/core/resource-loader.ts:541`）；然后 `resolveProjectTrusted()` 按 CLI 覆盖 > 扩展 hook > trust store > `defaultProjectTrust` > 交互提示的顺序决定（`packages/coding-agent/src/core/project-trust.ts:48`）；非交互模式的 `hasUI` 为 false，没有存储决定或覆盖时按不信任处理。设置 `setProjectTrusted()` 并 `settingsManager.reload()`，再按最终信任状态加载项目扩展和资源（`packages/coding-agent/src/core/resource-loader.ts:560`）。

扩展失败分层处理：

| 失败类型 | 处理 | 是否退出 |
| --- | --- | --- |
| 扩展加载错误、路径不存在、工具/命令/flag 冲突 | `resourceLoader.getExtensions().errors` → CLI error diagnostic | 退出 1 |
| 扩展包安装失败、包警告 | warning diagnostic | 不退出 |
| 扩展 `project_trust` handler 抛错 | warning diagnostic | 不退出 |
| 扩展 flag 未知或缺值 | error diagnostic | 退出 1 |
| 扩展运行期事件错误 | 模式自己的 `onError`：TUI 显示、RPC 发 `extension_error`、print 写 stderr | 不退出 |
| `models.json` 错误 | warning | 不退出 |

因此“扩展加载失败”是启动期硬失败，“扩展运行期报错”通常被隔离，不会杀死会话。扩展 API 本身见 [扩展生态](./extensions.md)。

## SDK 与可嵌入性

`src/index.ts` 是包的公共导出面（`packages/coding-agent/src/index.ts:257`），大致导出：SDK 工厂（`createAgentSession`、`createAgentSessionServices`、`createAgentSessionFromServices`、`createAgentSessionRuntime`）、会话与运行时（`AgentSession`、`AgentSessionRuntime`、事件类型、`SessionManager`、`SettingsManager`）、扩展与资源（`ExtensionRunner`、扩展事件/上下文、`DefaultResourceLoader`、skills、prompt templates、themes）、工具工厂与类型、模式（`InteractiveMode`、`runPrintMode`、`runRpcMode`、`RpcClient`、RPC 类型）、UI 组件与主题工具，以及 `main` 和 `MainOptions`。

最小嵌入示例：

```ts
import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession();

const unsubscribe = session.subscribe((event) => {
	if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
		process.stdout.write(event.assistantMessageEvent.delta);
	}
});

try {
	await session.prompt("Summarize this repository");
} finally {
	unsubscribe();
	session.dispose();
}
```

这个例子与 CLI 共用 `AgentSession`、工具、模型解析、资源发现和持久化，但不经过 `main.ts` 的参数、信任、模式分发和退出码。SDK 调用方需要自己决定 cwd、session manager、settings、资源加载器和错误展示。

SDK 与 CLI 有两个重要差异：

- **扩展绑定。** `createAgentSession()` 只创建 runner，不发出 `session_start`。依赖 `session_start` 的扩展（MCP 连接、资源发现等）需要调用方执行 `session.bindExtensions({ mode: "print" })` 或传入完整 UI/命令上下文（`packages/coding-agent/src/core/agent-session.ts:3490`）。不绑定就直接 `prompt()`，扩展启动钩子不会运行。
- **会话替换。** `createAgentSession()` 只返回一个会话；`/new`、`/resume`、`/fork` 属于 `AgentSessionRuntime`。SDK 若需要替换，应使用 `createAgentSessionRuntime()` 提供工厂，而不是自己重新创建 session 后替换引用。

`main()` 虽然也被导出，但它是**进程所有者**：内部大量使用 `process.exit()`、`process.exitCode`、全局 stdout 接管和信号处理器。把 `main()` 嵌入宿主进程并不安全；进程内集成用 SDK，进程隔离用 RPC。

## 生命周期、错误与关闭

| 场景 | 退出码 |
| --- | --- |
| `--version`、`--help`、`--list-models`、成功 `--export` | 0 |
| 参数错误、组合冲突、扩展加载失败、非交互无模型 | 1 |
| print/json 的模型错误、中止、长度截断 | 1 |
| `auth check` 未就绪 / 凭证无效 | 1 / 2 |
| RPC 正常 stdin EOF / 扩展 shutdown | 0 |
| RPC 或 print 收到 SIGTERM / SIGHUP | 143 / 129 |
| interactive 正常退出 | 0 |
| interactive 未捕获异常 / 致命运行错误 | 1 |
| interactive 终端已死（EIO/ENOTTY） | 129 |

print/json 的退出码由 `runPrintMode()` 返回，`main()` 转成 `process.exitCode`（`packages/coding-agent/src/main.ts:1093`）。interactive 的退出由 `shutdown()` 直接 `process.exit(0)`，崩溃路径直接 `process.exit(1)`（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4638`）。

信号处理按模式区分：

- **print/json** 只显式处理 SIGTERM/SIGHUP。第一次信号杀 tracked detached children，然后 `disposeRuntime()` 并退出；第二次信号立即退出（`packages/coding-agent/src/modes/print-mode.ts:55`）。
- **interactive** 的 SIGTERM/SIGHUP（Windows 加 SIGBREAK）走 `shutdown({ fromSignal: true })`，先 dispose 再恢复终端；信号处理器保留到停止 TUI 之后（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4717`）。终端流上的 EIO/ENOTTY 走 `emergencyTerminalExit()`，最小清理并退出 129（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4641`）。
- **rpc** 的 SIGTERM/SIGHUP 走 `shutdown(143/129)`，清理中再次信号强制退出（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:376`）。
- **auth login** 临时监听 SIGINT 并 abort 登录，结束后移除监听（`packages/coding-agent/src/main.ts:141`）。

SIGINT 没有被所有模式统一接管：interactive 的 Ctrl+C 由 TUI 按键处理，print/rpc 没有显式 SIGINT 处理器，依赖 Node 默认行为。机器可读模式通常由父进程管理生命周期，不应把交互式中断语义带进来。

崩溃日志只在 interactive 模式写入：`uncaughtException` 处理器先恢复终端，再 `recordCrash()`，最后退出 1（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4685`）；致命运行错误也走 `recordCrash()`，然后停 TUI、flush、退出 1（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:2354`）。记录写入 `agentDir/crashes.json`，最多保留 5 条，只显示最近 7 天内未通知的记录（`packages/coding-agent/src/core/crash-log.ts:19`）；下次交互启动时读取最新未通知记录，提示运行 `/bug` 并标记已通知（`packages/coding-agent/src/core/crash-log.ts:148`）。print/json/rpc 没有这套崩溃记录。

`AgentSession.dispose()` 做会话级清理（`packages/coding-agent/src/core/agent-session.ts:1504`）：中止重试、压缩、分支摘要、bash 与 Agent；`extensionRunner.invalidate()` 让旧扩展 ctx 报 stale；断开 Agent 订阅、清空事件监听、取消 cache warmer；`cleanupSessionResources()`。`AgentSessionRuntime.dispose()` 在此基础上先 `await session.abort()` 让进行中的回合和工具结果落盘，发出 `session_shutdown`、执行 `beforeSessionInvalidate`、再 `session.dispose()`，最后等待 `modelRuntime.settleCredentialWrites()`（`packages/coding-agent/src/core/agent-session-runtime.ts:443`）。

print/json 的 finally 会 `disposeRuntime()`、注销信号处理器、`flushRawStdout()`（`packages/coding-agent/src/modes/print-mode.ts:172`）；detached children 在信号路径中 kill（`packages/coding-agent/src/modes/print-mode.ts:55`）。RPC 在 `shutdown()` 中做同样的事，并在 SIGTERM 时不 flush，避免管道已关闭时阻塞（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:740`）。interactive 正常退出先停 TUI 再 dispose，信号退出先 dispose 再停 TUI，顺序差异是为了兼顾扩展清理和终端复位。

启动期网络检查按模式区分：

- **interactive**：异步刷新模型目录、检查 pi 新版本、检查扩展包更新、检查 tmux 键盘设置；全部失败都不影响会话（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1323`）。`PI_OFFLINE` 或 `--offline` 跳过版本检查并把 `PI_SKIP_VERSION_CHECK` 置 1（`packages/coding-agent/src/main.ts:623`；`packages/coding-agent/src/utils/version-check.ts:97`）。
- **rpc**：启动后后台 `modelRuntime.refresh()`，15 秒超时，失败静默（`packages/coding-agent/src/main.ts:1033`），没有版本检查。
- **print/json**：没有启动期网络检查。
- **所有模式**：`cleanupManagedInstall()` 与 Windows 自更新隔离区清理在旁路命令之后执行（`packages/coding-agent/src/main.ts:633`、`packages/coding-agent/src/main.ts:636`）；`pi update` 由 package command 处理，不走会话启动。

降级而非退出的失败：

| 失败 | 降级方式 |
| --- | --- |
| `models.json` 解析错误 | warning，继续使用内置模型（`packages/coding-agent/src/core/agent-session-services.ts:197`） |
| 会话模型无法恢复 | 回退 `findInitialModel()`，warning（`packages/coding-agent/src/core/sdk.ts:229`） |
| 项目信任扩展 hook 失败 | warning（`packages/coding-agent/src/main.ts:850`） |
| 扩展包安装失败 | warning（`packages/coding-agent/src/main.ts:884`） |
| 主题加载失败 | 启动选择器忽略该主题，稍后由资源加载器报告（`packages/coding-agent/src/cli/startup-ui.ts:68`） |
| 模型目录/版本/更新检查失败 | 静默或提示，不影响会话 |
| interactive 无可用模型 | 允许启动，提交时提示登录（`packages/coding-agent/src/main.ts:1021`） |

扩展加载错误、扩展 flag 错误和 runtime error 是硬失败，CLI 在创建模式之前统一检查 `runtime.diagnostics`（`packages/coding-agent/src/main.ts:971`）。核心层只收集 `AgentSessionRuntimeDiagnostic`，不决定是否打印或退出；CLI 把非交互诊断写到 stderr，交互诊断显示在 TUI（`packages/coding-agent/src/core/agent-session-services.ts:25`）。

## 设计权衡

**为什么把 CLI 做薄。** `main.ts` 有一千多行，但几乎不含 Agent 语义：不拼系统提示词，不解析模型流，不执行工具，不写会话文件。它只做“把环境翻译成会话”和“把会话接到 I/O”。这样四种模式和 SDK 共享同一个 `AgentSession`，模式只负责输入输出适配；扩展、工具、压缩、重试可以在没有 TUI 的情况下测试；SDK 不是简化实现，而是复用同一条创建路径。`createAgentSessionServices()` 与 `createAgentSessionFromServices()` 被拆开，也是为了让 CLI 和 SDK 都能先构建 cwd 绑定服务，再解析模型/工具选项，最后创建会话。

**代价一：组合根复杂。** 启动顺序里有三个 `SettingsManager`：bootstrap（强制不信任项目）、startup（用于 sessionDir/首次设置/信任默认值）、runtime（按最终信任状态重建）。项目信任、settings、资源加载、模型注册之间还有回调关系。把它们写对，是 `main.ts` 最主要的复杂度来源。`--help`/`--list-models` 需要完整 runtime 才能列出扩展 flag 和模型，参数拼写错误要等扩展加载完才报，也放大了这个代价。

**代价二：CLI 专属能力无法直接被 SDK 复用。** 初始消息构造、`@file` 处理、会话选择器、项目信任提示、stdout 接管、退出码映射、更新检查都在 CLI 层。SDK 调用方需要这些行为时，必须自己实现或调用导出的低层函数。`main()` 虽然导出，但会接管进程，不适合嵌入。

**代价三：模式适配有重复。** interactive、print/json、rpc 都要做“订阅事件、绑定扩展、提供 command context、处理会话替换、清理”这套动作。三份实现各自处理细节（TUI 对话框、stdout 背压、RPC UI 桥），共享的是 AgentSession 和 AgentSessionRuntime，而不是统一的模式基类。好处是每种模式可以针对自己的 I/O 优化；代价是新增模式时要重复理解这些生命周期约束。

**代价四：AgentSession 成为能力重心。** 它同时管理输入队列、工具、扩展、压缩、重试、模型切换、持久化和事件。CLI 因此保持薄，但这个类成了整个包最重的部分，跨模式行为变化容易集中到这里，测试组合也随之增加。

**一个具体取舍：扩展 runner 归会话所有。** 这样 runner 的生命周期与会话一致，`dispose()` 能可靠失效旧 ctx；reload 或会话替换时 `extensionRunnerRef.current` 自动指向新 runner，Agent 的 provider 钩子不需要重建。代价是 services 阶段不能触发 `session_start`，必须由模式显式 `bindExtensions()`；SDK 调用方忘记绑定，扩展启动钩子就不会执行。

## 代码地图

| 关注点 | 文件 | 关键符号 |
| --- | --- | --- |
| Node/Bun 入口 | `src/cli.ts`、`src/bun/cli.ts`、`src/rpc-entry.ts` | `setupCli()`、`main()` |
| CLI 组合根 | `src/main.ts` | `main()`、`createRuntime`、`createSessionManager()` |
| 参数解析 | `src/cli/args.ts` | `Args`、`parseArgs()`、`printHelp()` |
| 设置与凭证 | `src/core/settings-manager.ts`、`src/core/auth-storage.ts` | `SettingsManager`、`AuthStorage` |
| 模型解析 | `src/core/model-resolver.ts` | `resolveCliModel()`、`findInitialModel()` |
| 会话存储 | `src/core/session-manager.ts` | `SessionManager`、`buildSessionContext()` |
| 项目信任 | `src/cli/project-trust.ts`、`src/core/project-trust.ts`、`src/core/trust-manager.ts` | `resolveProjectTrusted()`、`ProjectTrustStore` |
| 启动 UI | `src/cli/startup-ui.ts`、`src/cli/session-picker.ts` | `showStartupSelector()`、`selectSession()` |
| 服务装配 | `src/core/agent-session-services.ts` | `createAgentSessionServices()`、`AgentSessionServices` |
| 会话工厂 | `src/core/sdk.ts` | `createAgentSession()`、`CreateAgentSessionOptions` |
| 会话门面 | `src/core/agent-session.ts` | `AgentSession`、`AgentSessionEvent`、`bindExtensions()` |
| 会话替换 | `src/core/agent-session-runtime.ts` | `AgentSessionRuntime`、`switchSession()`、`fork()` |
| 输出保护 | `src/core/output-guard.ts` | `takeOverStdout()`、`writeRawStdout()` |
| print/json | `src/modes/print-mode.ts`、`src/modes/json-event.ts` | `runPrintMode()`、`toJsonEvent()` |
| interactive | `src/modes/interactive/interactive-mode.ts` | `InteractiveMode`、`getUserInput()`、`shutdown()` |
| rpc | `src/modes/rpc/rpc-mode.ts`、`rpc-client.ts` | `runRpcMode()`、`createExtensionUIContext()`、`RpcClient` |
| SDK 导出面 | `src/index.ts` | `createAgentSession`、`main`、`runRpcMode` |
| 配置路径 | `src/config.ts` | `getAgentDir()`、`getPackageDir()`、`VERSION` |
| 迁移 | `src/migrations.ts` | `runMigrations()` |

## 继续阅读

- [项目全景与分层](./architecture.md)：coding-agent 在 12 个包中的位置。
- [端到端生命周期](./lifecycle.md)：从键盘输入到模型流、工具批次、事件扇出与落盘的完整时序。
- [Agent 运行时](./agent-core.md)：`Agent` 循环、工具调度和事件模型。
- [会话、持久化与压缩](./sessions.md)：JSONL 会话树、分支、恢复与压缩。
- [工具体系](./tools.md)：工具定义、包装、执行与渲染。
- [扩展生态](./extensions.md)：扩展事件、命令、工具、UI 与 Pi 包。
- [终端渲染](./tui.md)：`pi-tui` 的差量渲染、组件与键盘处理。

如果只记一件事：这个包的 CLI 很薄，能力在 `AgentSession` 与 SDK；启动顺序的核心约束是“先确定会话 cwd，再构建 cwd 绑定服务”，模式差异只在于把事件写到哪里、把命令从哪里读进来。
