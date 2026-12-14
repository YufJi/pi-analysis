# p4 产品层：从 Durable + Chord 到多端应用（含 macOS / Windows 外壳）

> 分析基线：pi 1.9.1 · commit 7cf495dd7。本文引用的行号以该提交为准。

[平台化运行时](./platform.md) 与 [Chord 底层引擎](./chord-internals.md) 拆解了底层基础设施，而 `apps/p4`（“One Pi per person”）是它们在产品层的完整落地：一个面向个人的本地常驻服务端（`p4`），每个会话隔离在独立 Worker 进程中，通过 29 个内置插件提供对话、工作空间（Things）、编程界面、子 Agent、备份与登录，并由 `apps/p4-mac` 和 `apps/p4-windows` 提供原生桌面窗口外壳。

## 整体拓扑与四层分工

```text
┌─ 桌面与浏览器端 ──────────────────────────────────────────────────────────┐
│ Browser (Navigation API)  │  p4-mac (SwiftUI WebView)  │  p4-windows (WinUI3 WebView2) │
│                           └───────────┬────────────────┘                  │
│                                  host-bridge (hello/values/safe-areas/sign-in)
├─ 控制面 CLI (`p4`) ───────────────────┼───────────────────────────────────┤
│ bin.ts ── Unix Domain Socket (server.sock / supervisor.sock，OS 用户级信任)│
├─ 守护与服务端进程 ────────────────────┴───────────────────────────────────┤
│ supervisor.ts (崩溃退避重启 + 退出码 75 主动重启)                          │
│   └─ server.ts (Chord Server Host, HTTP + WS, 默认端口 8799, 29 个内置插件)│
│        ├─ SessionAccess 路由准入 + RouteRecovery                          │
│        └─ LocalRunner (plugins/runner) ──▶ 按会话 fork 独立进程            │
├─ 会话 Worker 进程（每会话一个）───────────────────────────────────────────┤
│ worker.ts (Chord Session Host + ipcLink)                                  │
│   └─ plugins/harness (托管 pi-durable Harness + Codemode Worker + 工具)   │
└───────────────────────────────────────────────────────────────────────────┘
```

p4 的架构刻意把代码分成**极小底座（`src/`）**与**全功能插件集（`plugins/`）**：

- **底座只负责进程、Socket、路由与插件热部署**：`src/server.ts`（863 行）、`src/worker.ts`（245 行）、`src/supervisor.ts`（131 行）、`src/bin.ts`（799 行）、`src/applying.ts`（200 行）、`src/local-socket.ts`（525 行）。
- **所有产品能力都是插件**：对话管理（`sessions`）、Durable 装配（`harness`）、工作空间对象与权限（`things`）、Worker 启动器（`runner`）、编程主界面（`coding`）、多 Agent（`subagents`）、MCP、SSH、终端、备份、登录等全部位于 `apps/p4/plugins/`，统一只通过 `@earendil-works/p4/v1`（及 `/v1/server`、`/v1/worker`、`/v1/web`、`/v1/testing`）导入底座能力（`apps/p4/package.json`、`apps/p4/src/api/v1/index.ts:699-735`）。

## 进程管理、Unix Socket 信任模型与热更新

### 目录布局与权限守卫

`p4` 支持多实例（`--pi <name>`，默认 `default`、端口 `8799`，`apps/p4/src/files.ts:49-52`），并按平台原生规范分离四类目录（`piDirsOn()` `:76-90`）：

- **config**（`pi.json`、`plugins/`）：macOS `~/.config/pi/pis/<name>`，Linux `$XDG_CONFIG_HOME/pi/pis/<name>`；不向 Agent 隐藏，允许 Agent 帮用户开发插件。
- **data**（stores、sign-ins、sockets）：macOS `~/Library/Application Support/Pi/Pis/<name>`，Linux `$XDG_DATA_HOME/pi/pis/<name>`；Agent 工具被告知不得触碰。
- **state**（`logs/server.log`）与 **cache**（Node 编译缓存）：各自落入平台 Logs / Caches 目录。
- **权限强制检查**：`openPiDirs()`、`openPrivateDir()`、`openCodeDir()` 每次启动都把目录设为私有，并拒绝父目录非本人/root 所有、或可被其他用户写入的目录（`apps/p4/src/files.ts:164-210`、`checkParent()` `:304`）。

### Unix Domain Socket 控制面与长路径兜底

CLI（`apps/p4/src/bin.ts`）与服务端、守护进程之间**不走 HTTP 也不发 token**，而是通过私有数据目录下的 `server.sock` 与 `supervisor.sock` 通信（`apps/p4/src/local-socket.ts:157-162`），直接以 OS 用户权限作为信任边界：

- **路径长度超限兜底**：Unix Socket 路径上限 macOS 为 103 字节、Linux/Android 为 108 字节（`MAX_SOCKET_PATH_BYTES`，`apps/p4/src/local-socket.ts:167`）。超长时通过 `shortLink()` 在用户临时目录或 `$XDG_RUNTIME_DIR` 创建短符号链接中转（`:173-203`）。
- **互斥占坑与单次问答**：`takeSocket()` 保证同一 Pi 仅有一个存活服务端，`exchange()` 以换行 JSON 协议完成 `status` / `stop` / `apply` / `restore` 等控制请求（`:104`、`:280`）。这也是 `p4` 暂未直接在 Windows 本地跑服务端的原因——Windows 命名管道默认对本地其他用户可达。

### Supervisor 守护与 `p4 apply` 热更新边界

- **守护进程退避策略**：`apps/p4/src/supervisor.ts` 在后台托管 `server.ts`：崩溃后从 `FIRST_DELAY_MS = 1000` 指数退避至 `LONGEST_DELAY_MS = 30_000`，连续稳定运行 `SETTLED_MS = 60_000` 后重置退避；若服务端以特定退出码 `RESTART_EXIT = 75` 主动退出（如插件页点击 Restart），则立即拉起（`apps/p4/src/supervisor.ts:23-36`；`apps/p4/src/files.ts:336`）。
- **插件热部署 vs 底座重启**：`Applying`（`apps/p4/src/applying.ts:54`）在 `p4 apply` 时只重建并 rollout 变更过的插件（通知超时 `TELL_MS = 60_000`）；同时 `BaseRecords`（`apps/p4/src/base-code.ts:88`）比对启动时记录的底座文件快照，一旦发现 `src/` 或 API 模块被改动，明确标出 `restart needed`，绝不尝试热替换底座。

## Server Host、Session Worker 与路由准入

p4 直接使用 Chord 的双宿主模型：`Server = hostKind("server")` 与 `Session = hostKind("session", { session: SessionId })`（`apps/p4/src/api/v1/index.ts:704-707`）。

- **服务端装配**（`apps/p4/src/server.ts`）：`startServer()` 启动 Chord Server Host、挂载 `serverCoreFacet()` 与 `pageFacet()`（静态页面资源与 CSP nonce 注入，`pageHtml()` `:736`、`pageAssets()` `:814`），并把插件导入重写指向内存中的 `SERVER_MODULES`（`:622`）。
- **按需启动与权限准入**：任何外部客户端试图 hold 某个会话对象时，必须先经过 `admitRoute()`（`apps/p4/src/server.ts:721`）检查 `sessions` 插件提供的 `SessionAccess`；服务端自身放行，其他主体仅在会话所属 Agent Thing 授权时才允许进入。会话之间完全隔离，Worker 不能直连另一个会话的 Worker。
- **Worker 进程生命周期**：
  - `LocalRunner`（`apps/p4/plugins/runner/local-runner.ts:48`）为每个合法 `SESSION_ID` fork 独立子进程运行 `apps/p4/src/worker.ts`（启动超时 `START_MS = 60_000`，默认空闲回收 `IDLE_MS = 5 分钟`，`apps/p4/src/server.ts:183`）。
  - `worker.ts` 建立与父进程的 `ipcLink`，挂载 `workerCoreFacet()` 与 `WORKER_MODULES`（`apps/p4/src/worker.ts:148`、`:237-240`），并在进程内同时准备 `CODEMODE_WORKER`（`:142`）；关闭时预留 `FORCED_EXIT_MS = 3000` 强制兜底退出（`:28`）。
  - `RouteRecovery`（`apps/p4/src/route-recovery.ts:38`）负责追踪 Worker 断链与失败态：Worker 崩溃或丢链后，该会话停在失败态，直到显式 retry 或 `p4 apply` 才重新拉起，避免崩溃循环打满宿主机。

## 核心内置插件如何拼接出完整产品

29 个内置插件按职责分为四层，其中最关键的四个插件体现了 p4 的核心抽象：

| 插件 | 源码规模 | 职责与关键机制 |
| --- | --- | --- |
| `harness` | 23 文件 | 在 Worker 中托管 `pi-durable` 的 `Harness`；通过 `HarnessPlugins`、`HarnessSettings`、`HeldThings`、`SessionSettings`、`SessionHarness` 五个 Chord Registry 把其他插件的工具、设置与扩展组合进 Durable 会话（`apps/p4/plugins/harness/contract.worker.ts:47-224`、`compose.ts:12-60`） |
| `things` | 210 文件 | p4 的通用工作空间对象模型（工作区、成员、分组、权限、应用排序）。通过 `admitThing()` 与 `serveGives()` 对任意 `Contract` 实施基于工作区授权表（`gives`）的统一准入控制（`apps/p4/plugins/things/admission.ts:47-120`） |
| `sessions` | 54 文件 | 把会话包装成可被 `things` 管理的 `agent-thing`，提供 `SessionAccess`、首条消息自动命名、默认模型/设置表单与会话位置解析 |
| `coding` / `subagents` / `backup` / `sign-in` | 50 / 20 / 28 / 16 文件 | 分别实现编程多区域拖拽工作台、子 Agent 编排与孤儿清理、基于 Chord Outbox 的分块远端备份与恢复（`p4 restore`）、以及基于 owner link 与邀请码的多主体登录流 |

## 原生桌面外壳：`p4-mac`、`p4-windows` 与 `host-bridge`

macOS 与 Windows 桌面端并不是重写的原生 UI，而是**承载 p4 网页的原生 WebView 壳**，通过共享协议 `plugins/host-bridge` 与页面协同：

- **跨端一致的 `host-bridge` 协议**：
  - `Handshake`（`apps/p4/plugins/host-bridge/handshake.ts:48`）通过带单调递增 `sequence` 的 `hello` / `values` 握手（`:11-17`），在原生窗口和页面之间同步窗口标题栏按钮安全区（`safe-areas.ts`）、拖拽区域、指针/导航能力以及登录态。
  - `whenShown()` / `afterFrames()`（`apps/p4/plugins/host-bridge/frames.ts:14-71`）确保页面真正完成首帧渲染后才揭开原生遮罩，避免白屏闪烁。
  - 协议自带跨端一致性规范与夹具（`apps/p4/plugins/host-bridge/spec/conformance.ts`），供 macOS 与 Windows 共同验证。
- **`apps/p4-mac`**（SwiftUI + `WebView`，macOS 26.2+ / Apple Silicon）：支持多窗口（每窗口独立视图、共用本机 Pi 数据目录与 owner 签名登录）；Debug 构建连接开发者手动启动的 `p4`，Release 打包版内置运行时自动拉起 Pi，并带 Sparkle 自动更新脚本。
- **`apps/p4-windows`**（C# + WinUI 3 + WebView2，Native AOT + MSIX）：与 macOS 共享同一套窗口恢复状态机（`Pi.Core/WindowState.cs`、`PageSignIn.cs`）——页面崩溃自动就地重载、8 秒未 `ready` 提供 Reload / Show anyway、遮罩期间给文档设置 `inert` 保证无障碍焦点正确。受限于 Windows 本地命名管道的跨用户安全边界，当前优先对接远端 Pi（本机调试阶段使用 `host-bridge` 的 stand-in 夹具页面）。

## 设计权衡

1. **每会话独立 OS 进程（而非单进程多租户）**：任一会话的插件崩溃、QuickJS 内存飙升或原生扩展异常不会波及其他会话，且空闲 5 分钟后可直接回收整进程内存；代价是首开会话多一次 Node 进程冷启动，跨会话共享状态必须经过 Server Host 中转。
2. **WebView + `host-bridge` 代替双端原生 UI**：29 个插件只需维护一套 React Web 界面，新插件热部署（`p4 apply`）立即可在浏览器、macOS、Windows 三端同时生效；代价是桌面端强依赖系统新版 WebView（要求支持 Navigation API，如 macOS 26.2 WebKit / WebView2），且必须维护一套严谨的握手、安全区和无障碍 `inert` 恢复状态机。
3. **Unix Socket + OS 用户边界代替本地 HTTP Token**：本地 CLI、桌面端和插件调用免去密钥轮转与泄漏风险，但直接导致本地服务端在 Windows 上无法直接复用同一控制面模型。

## 代码地图

| 文件 | 职责 |
| --- | --- |
| `apps/p4/src/bin.ts` | `p4` CLI 入口（`start`/`server`/`status`/`stop`/`restart`/`apply`/`list`/`paths`/`restore`） |
| `apps/p4/src/supervisor.ts` | 后台守护进程、指数退避重启与退出码 75 主动重启 |
| `apps/p4/src/server.ts` | Chord Server Host、静态页与 CSP nonce、`admitRoute()` |
| `apps/p4/src/worker.ts` | 每会话 Chord Session Host、IPC 链路与 Codemode Worker 入口 |
| `apps/p4/src/local-socket.ts` | Unix Domain Socket 控制协议与长路径短链接兜底 |
| `apps/p4/src/files.ts` | 跨平台目录布局（macOS / XDG）、私有权限检查与 staged 切换 |
| `apps/p4/src/applying.ts`、`base-code.ts` | 插件增量热部署与底座变更 `restart needed` 检测 |
| `apps/p4/plugins/harness/contract.worker.ts` | Durable Harness 在 p4 中的 5 个扩展 Registry |
| `apps/p4/plugins/runner/local-runner.ts` | 每会话独立子进程启动器与生命周期管理 |
| `apps/p4/plugins/things/admission.ts` | Things 工作空间统一准入授权模型 |
| `apps/p4/plugins/host-bridge/handshake.ts`、`frames.ts` | 桌面 WebView ↔ Web 页握手、安全区与首帧揭罩协议 |

## 继续阅读

- 看底层对象模型与热重载协议：[平台化运行时：Durable 与 Chord](./platform.md)
- 看底层二进制线协议、Delta 与 Store：[Chord 底层引擎深挖](./chord-internals.md)
- 看远程执行与沙箱支撑包：[MCP、Codemode 与远程执行](./mcp-codemode.md)
