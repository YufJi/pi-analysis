# 协议与沙箱支撑层：MCP、Codemode 与远程执行（env）

> 分析基线：pi 1.9.1 · commit 7cf495dd7。本文引用的行号以该提交为准。

[扩展生态](./extensions.md) 和 [平台化运行时](./platform.md) 只从产品集成侧介绍了 MCP、Codemode 和远程环境；真正承担协议状态机、沙箱隔离与远程通信的，是三个独立公共包：`@earendil-works/pi-mcp`、`@earendil-works/pi-codemode` 和 `@earendil-works/pi-env`。本文拆解它们的内部协议、失败与清理边界以及关键约束。

## pi-mcp：独立 MCP 客户端与传输状态机

`pi-mcp` 不依赖 `coding-agent` 或 `pi-ai`，只依赖 `pi-schema`；它把 MCP 拆成**协议客户端**、**双传输层**、**OAuth 自动发现流**与**输出裁剪**四块。

### 客户端协议与分页边界

`McpClient` 封装 JSON-RPC 2.0 握手与请求分发（`packages/mcp/src/client.ts:267`）：

- **请求超时与分页上限**：默认单请求超时 `DEFAULT_REQUEST_TIMEOUT_MS = 30_000`，列表分页（tools / resources / resource templates）强制上限 `MAX_LIST_PAGES = 1_000`，防止坏服务端返回循环 `nextCursor` 导致死循环（`packages/mcp/src/client.ts:57-58`）。
- **无状态协议 `2026-07-28` 回退**：连接默认先发 `initialize`；当服务端拒绝 `initialize` 或配置显式指定 `protocol: "2026-07-28"` 时，自动切换为无握手模式，以 `server/discover` 发现能力并用 `subscriptions/listen` 订阅变更（`packages/mcp/src/client.ts:366-425`）。
- **严格结果校验**：`validateInitializeResult()`、`validateListPage()`、`validateReadResourceResult()`、`validateCallToolResult()` 在协议边界就校验返回结构，不合法直接抛出 `McpError`（`:75-149`）。
- **输出体积控制**：`limitMcpContent()` 以 `MCP_OUTPUT_MAX_BYTES = 20 * 1024` 为上限（`packages/mcp/src/output-limit.ts:9`、`:28`）；文本超限时调用 `truncateMiddle()` 保留头尾并丢弃中间段（`:62`），同时可通过可选的 `saveOutput` 回调落盘完整内容。

### 传输层：Stdio 进程树回收 vs Streamable HTTP SSE 重连

```text
McpClient
  ├── StdioTransport (transports/stdio.ts)
  │     spawn(detached on POSIX) -> 按行 JSON-RPC -> close():
  │       关 stdin (等 500ms 宽限) -> SIGTERM 整个进程组 -> 2s 超时后 SIGKILL
  │       + 进程退出钩子 liveProcessGroups 防止孤儿进程
  └── StreamableHttpTransport (transports/streamable-http.ts)
        POST JSON-RPC -> 返回 JSON 或 text/event-stream (consumeSseStream)
        401/403 -> McpAuthRequiredError (触发 OAuth)
        404/会话失效 -> McpSessionExpiredError
        瞬态断流 -> 退避重连 (1s -> 30s, 最多 5 次)
```

- **Stdio 进程组清理**：非 Windows 平台以独立进程组启动子进程，并登记进 `liveProcessGroups`；进程退出时通过 `installExitHook()` 兜底清理。关闭时先关 `stdin` 给 `STDIN_CLOSE_GRACE_MS = 500ms` 优雅退出，再向整个进程组发信号，超过 `DEFAULT_CLOSE_TIMEOUT_MS = 2_000ms` 强制 `SIGKILL`（`packages/mcp/src/transports/stdio.ts:8-46`、`:69`）。
- **Streamable HTTP 错误分级与 SSE 消费**：`StreamableHttpTransport` 将 HTTP 错误细分为 `McpHttpError`、`McpAuthRequiredError`（`needsAuthorization()`）和 `McpSessionExpiredError`（`packages/mcp/src/transports/streamable-http.ts:169-203`）。读取错误体有 `MAX_ERROR_BODY_BYTES = 8 * 1024` 上限，避免大 HTML 错误页撑爆内存（`:21-22`、`:217`）。SSE 流消费与退避重连上限为 `1s → 30s`、最多 5 次（`:23-25`、`:42`、`:253`）。

### OAuth 发现、PKCE 与 Scope Step-up

`packages/mcp/src/oauth/` 实现了完整的 MCP OAuth 2.1 客户端流：

1. **元数据发现**：`parseWwwAuthenticate()` 解析 `401` 响应头里的 `resource_metadata` 与 `scope` 挑战；`discoverProtectedResourceMetadata()` 与 `discoverAuthorizationServerMetadata()` 依次探测 RFC 9728 / RFC 8414 端点，并通过 `selectResource()` 锁定 `resource` 参数（`packages/mcp/src/oauth/discovery.ts:39`、`:70`、`:119`、`:148`、`:202`）。
2. **动态注册与 PKCE**：`authorizeMcp()` 驱动 `runFlow()`：按需执行 `registerClient()` 动态客户端注册，生成 S256 `pkce()`，按服务端支持的认证方式 `selectClientAuthMethod()` 发起授权码交换或刷新（`packages/mcp/src/oauth/flow.ts:139`、`:174`、`:259`、`:290`、`:306`、`:339`、`:468`）。
3. **回环回调与 Scope 升级**：本地回环回调由 `loopback.ts` / `callback.ts` 监听；遇到权限不足（insufficient scope）时，`stepUpScope()` 合并已授权与新挑战 scope 触发增量授权（`packages/mcp/src/oauth/flow.ts:327`）。`adaptOAuthProvider()` 将其适配为 `StreamableHttpTransport` 所需的 `AuthProvider`（`:500`）。

## pi-codemode：QuickJS/WASM 沙箱与 Worker 桥接

Codemode 的目标不是让模型直接跑 Node 代码，而是提供一个**无宿主机权限、可中断、内存受限、支持工具异步回调**的轻量 JS 执行环境，同时兼容 Node/Bun（Worker 线程）与 Cloudflare Workers（`packages/codemode/src/cloudflare.ts`）。

### 宿主 ↔ Worker ↔ QuickJS VM 协议

```text
CodemodeSandbox (runtime/host.ts)
  │  worker_threads (workerLauncher)
  ▼
worker.ts ──▶ startVm() (runtime/vm.ts)
                ├── QuickJS WASM 实例 (256MB 内存上限 / 可选确定性 WASI 时钟与 PRNG)
                ├── 注入 PRELUDE_SOURCE (校验 PRELUDE_HASH)
                ├── 轮询微任务 (JOBS_PER_POLL = 50)
                └── 脚本调用 tools.xxx() ──▶ WorkerToHostMessage (protocol.ts)
                                               ▼
                                          宿主执行工具并返回 HostToWorkerMessage
```

- **强隔离与进程安全**：`CodemodeSandbox` 通过 `workerLauncher()` 启动独立 Worker，宿主与 Worker 仅通过 `protocol.ts` 定义的 `WorkerToHostMessage` / `HostToWorkerMessage` 通信（`packages/codemode/src/runtime/host.ts:20`、`:84`；`packages/codemode/src/runtime/worker.ts:17-21`；`packages/codemode/src/runtime/protocol.ts:78-91`）。脚本一旦死循环或超内存，终止 Worker 即可回收，不会污染宿主事件循环。
- **确定性执行选项**：`startVm()` 支持确定性 WASI 适配——`deterministicWasi()` 注入虚拟时钟，`prng()` 替换随机源，`discardOutput()` 吞掉底层 stdout/stderr，`PRELUDE_HASH` 校验预加载脚本一致性（`packages/codemode/src/runtime/vm.ts:69-160`）。这正是 [平台化运行时](./platform.md) 中 Durable Codemode 能够按 journal 重放脚本的基础。

### JSON Schema → TypeScript 声明渲染

模型在写 Codemode 脚本前，必须知道 `tools.*` 的签名。`declarations.ts` 将工具的 JSON Schema 编译成紧凑的 TypeScript 声明（`packages/codemode/src/declarations.ts:45`、`:76`、`:139`）：

- **`$ref` 展开上限**：`resolveSchemaRef()` 配合 `MAX_REF_EXPANSIONS = 32` 防止递归 Schema 无限展开（`:12`、`:160`）。
- **长度与注释裁剪**：单个输入 Schema 默认上限 `DEFAULT_INPUT_SCHEMA_MAX_CHARS = 16_000`；数值/长度边界关键字被折叠成紧凑的 `constraintTags()` 注释（上限 80 字符），减少 prompt token 消耗（`:10`、`:14-31`、`:264`）。

## pi-env：SSH 远程执行与二进制帧协议

`pi-env` 为 Durable 提供了跨机器的 `ExecutionEnv` 实现，核心思路是：**不把每次文件读写/搜索拼成易出错的 shell 命令，而是通过 SSH 自动部署并拉起一个二进制 daemon，在单条 SSH stdio 通道上跑自定义二进制多路复用协议**。

### 启动与自部署流水线

`connectSsh()` / `sshConnection()` 的启动流程（`packages/env/src/ssh.ts:703`、`:535`）：

1. **Host Key 校验**：独立管理 `known_hosts`（`scanHostKey()`、`acceptHostKey()`、`forgetHostKey()`），未知或变更主机键明确抛 `HostKeyUnknownError` / `HostKeyChangedError`，不静默跳过（`packages/env/src/ssh.ts:60-66`、`:185`、`:261`、`:285`）。
2. **平台探测**：执行 `POSIX_PROBE`（或 `WINDOWS_PROBE` PowerShell）探测远端 OS、架构与环境（含 Termux 警告），映射为预编译 daemon 产物（`:292-365`）。
3. **按内容哈希幂等部署**：`deployDaemon()` 用 `daemonPath(remote, sha256)` 与 `checkDaemon()` 先校验远端文件 SHA-256，命中则直接复用，未命中才上传（超时 `UPLOAD_TIMEOUT_MS = 300_000`），最后用 `launchCommand()` 拉起 daemon（`:382-478`）。

### 单通道多路复用帧协议与保活

`Connection` 在 daemon 的 stdin/stdout 上实现 6 种帧类型：`REQUEST(1)`、`RESULT(2)`、`ERROR(3)`、`EVENT(4)`、`CANCEL(5)`、`PING(6)`（`packages/env/src/connection.ts:6-11`、`:124`、`:229`）：

- **帧大小与心跳超时**：单帧上限 `MAX_FRAME = 16 MiB`；每 `PING_INTERVAL_MS = 5_000ms` 心跳，静默超过 `SILENCE_LIMIT_MS = 30_000ms` 判定断链并触发 `isConnectionLost()`；启动超时 60s，取消宽限 1s（`:13-24`、`:140`）。
- **错误附带 stderr 尾部**：连接异常时自动附加 daemon 最后 20 行 / 2000 字符的 stderr（`:26-27`、`:167`）。

### `RemoteExecutionEnv` 的流水线读写

`RemoteExecutionEnv` 实现了与本地一致的文件、目录、进程、PTY 终端与文件监听接口（`packages/env/src/remote-env.ts:355`）：

- **深度流水线 I/O**：大文件读取使用 `READ_CHUNK = 256 KiB`、`READ_DEPTH = 8` 并发在途请求；写入使用 `WRITE_CHUNK = 512 KiB`、`WRITE_DEPTH = 8`，隐藏高延迟 SSH RTT（`packages/env/src/remote-env.ts:42-52`、`:99`）。
- **流式适配器**：提供 `RemoteBinaryReader`、`RemoteDirReader`、`RemoteTextLineReader` 以及独立的 `process.ts`、`terminal.ts`、`watch.ts`、`list-files.ts` 模块（`:160`、`:241`、`:295`）。

## 设计权衡

1. **MCP 客户端零依赖自研而非套官方 SDK**：完整掌控超时、进程组杀树、错误体裁剪、SSE 退避重连与 OAuth step-up，避免上游 SDK 的隐式重试或句柄泄漏；代价是要自己跟进 MCP 新规范。
2. **Codemode 选 QuickJS/WASM + Worker 而非 Node `vm`**：Node `vm` 不是安全边界且无法可靠中断 CPU 死循环；QuickJS/WASM 带来跨 Node/Cloudflare Workers 可移植性与确定性重放能力，代价是无法使用 Node 原生模块且每次工具调用都要跨线程序列化。
3. **pi-env 自部署二进制 daemon 而非 SFTP + SSH exec**：一次建连即可多路复用文件流水线 I/O、PTY 与文件监听，避免频繁开 SSH channel 和 shell 转义坑；代价是必须为目标 OS/Arch 预构建并分发 daemon 二进制。

## 代码地图

| 文件 | 职责 |
| --- | --- |
| `packages/mcp/src/client.ts` | `McpClient` 协议状态机、分页上限与结果校验 |
| `packages/mcp/src/transports/stdio.ts` | Stdio 进程组管理、优雅关闭与退出钩子 |
| `packages/mcp/src/transports/streamable-http.ts` | Streamable HTTP、SSE 消费、退避重连与错误分级 |
| `packages/mcp/src/oauth/discovery.ts`、`flow.ts` | OAuth 元数据发现、动态注册、PKCE 与 scope step-up |
| `packages/mcp/src/output-limit.ts` | 20 KiB 输出上限与中间截断 |
| `packages/codemode/src/runtime/vm.ts` | QuickJS/WASM 会话、确定性 WASI 时钟与微任务调度 |
| `packages/codemode/src/runtime/host.ts`、`worker.ts`、`protocol.ts` | Worker 线程隔离与双向 RPC 协议 |
| `packages/codemode/src/declarations.ts` | JSON Schema 到紧凑 TypeScript 声明编译器 |
| `packages/env/src/ssh.ts` | Host key 管理、平台探测、SHA-256 幂等 daemon 部署 |
| `packages/env/src/connection.ts` | 6 类二进制帧多路复用协议、心跳与断链检测 |
| `packages/env/src/remote-env.ts` | 流水线文件读写、`RemoteExecutionEnv` 实现 |

## 继续阅读

- 看 MCP 与 Codemode 如何在 CLI 中以内置扩展装配：[扩展生态与 Pi 包](./extensions.md)
- 看 `pi-env` 与 Codemode journal 如何接入持久化会话：[平台化运行时](./platform.md)
