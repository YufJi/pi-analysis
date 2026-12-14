# Chord 底层引擎：线协议、Delta、Store 与多端宿主

> 分析基线：pi 1.9.1 · commit 7cf495dd7。本文引用的行号以该提交为准。

[平台化运行时](./platform.md) 已经讲清了 Chord 的上层对象模型（`contract` / `facet` / `host` / `reference`）和四步热重载（`staging → commit → fates`）。但 `packages/chord` 体量超过 7 万行 TypeScript，真正让“跨进程对象 + 实时状态同步 + 零中断热重载”成立的，是其底层的五个工程引擎：**二进制线协议**、**Delta 追踪与 Diff 引擎**、**Store 事务组提交与 Outbox/Sync**、**Node HTTP / Workers 宿主**、以及 **Surfaces / React / TUI / Web 接入层**。

## 二进制线协议：`link/message.ts` 与 `link/binary.ts`

Chord 的所有跨进程/跨网络通信（`memoryLinkPair`、`ipcLink`、`webSocketLink`）只搬运 `Uint8Array`，上层全部走统一的 `binaryCodec`（`packages/chord/src/link/binary.ts:87`）。

### 消息分类与安全边界

`packages/chord/src/link/message.ts` 将消息按方向与边界划分为三类（`:182-203`）：

- **链路控制消息**（无 `origin`）：`hello`、`revoke`、`ping`、`pong`。
- **Consumer → Provider**：`hold`、`release`、`call`、`cancel`、`retry` 等。
- **Provider → Consumer**：`bound`、`state`、`event`、`result`、`failed` 等。

协议层内置了防放大与防环硬上限：`NAME_LENGTH = 256`、`CARRIER = { keys: 8, length: 256 }`（链路追踪载体上限）、`CHAIN = 32`（路由链最大跳数）、`RETRY_HOPS = 16`（`packages/chord/src/link/message.ts:55-88`）。入站消息可通过 `checkMessage()` 用 `pi-schema` 编译后的验证器做结构校验（`:234-241`）。

### 零拷贝倾向的二进制编码优化

`binary.ts` 没有直接 `JSON.stringify` 整个消息，而是采用“紧凑二进制头 + Varint + 分离二进制段（`segments`）+ 按需 deflate”的混合布局（`packages/chord/src/link/binary.ts:26-84`）：

- **位标志压缩**：消息类型编码为单字节 `KINDS` 索引（`:23-45`），`ORIGIN (0x80)`、`TRACE (0x40)`、`OLD (0x20)` 直接复用到首字节高位，省去字段键名开销（`:48-57`）。
- **UUID 与 Fingerprint 原生字节化**：UUID 按 16 字节原始二进制读写（`readUuid()` `:352`、`uuid()` `:955`），16 字符 hex fingerprint 按 8 字节读写，避免字符串反复编码。
- **复用单一 `Writer` 缓冲与小字符串快路径**：模块级复用 `WRITER`（基线 4 KiB、保留上限 16 KiB，`:401-407`、`:798`）；超过 `LONG = 4096` 才走长路径，短 ASCII 字符串走快速写入，减少短命 `Uint8Array` 分配与 GC 压力。
- **多段载荷分离**：`segments` 中的原始 `Uint8Array` 字节流不经 Base64 膨胀，直接按长度前缀拼接在帧内（`:62`、`:764`）。

## Delta 引擎：Proxy 草稿、Piece Tree 与不可变应用

Durable 与 Chord 的文档更新、以及 `watch()` 的增量推送，都依赖 `packages/chord/src/delta/`。它由三条独立管道组成：

```text
1. 事务写路径 (tracker.ts):
   track(base) -> Draft Proxy (对象覆盖表 + 数组 Treap Piece Tree)
     -> emitOperations() -> Op[] -> applyImmutableTrusted() -> 新不可变快照 (指针交换)

2. 离线/跨版本对比 (diff.ts):
   diffRevisions(before, after) -> LCS / identityAnchors -> Op[] (上限 4096 条)

3. 接收端应用 (apply-immutable-trusted.ts):
   applyImmutableTrusted(target, ops) -> 沿 path 浅拷贝 (WeakSet 避免重复拷贝) -> 结构共享新值
```

### `tracker.ts`：为什么数组要用到 Piece Tree？

`packages/chord/src/delta/tracker.ts`（2319 行）是 Chord 里最密集的算法模块之一：

- **对象覆盖表**：普通对象的读写和删除记录在节点自己的覆盖 Map 上，未修改的子树完全不拷贝，且支持 `appendText()` 这种专门针对流式文本追加的原语（`:359`、`:370`、`:759-835`）。
- **数组 Treap Piece Tree**：大数组在频繁 `push`/`splice`/`sort` 时，如果直接复制数组会产生 O(N) 开销且丢失移动语义。`tracker.ts` 用随机优先级的平衡树（Piece Tree：`mergePieceTrees()` / `splitPieceTree()` / `replacePieceRange()`）表示数组的原始切片与插入切片（`:842-1170`）。提交时再由 `buildArrayPlan()` / `orderedArrayPlan()` 生成最小 `splice` / `permute` 操作序列（`:1965-2058`）。
- **密集写入折叠与预算护栏**：当数组某区间变更过于密集（`buildDenseRegions()`）或操作数超过 `MAX_DELTA_OPERATIONS = 4_096`（`:130`、`:1858`），自动折叠成区间替换，防止产生比整块替换还大的巨型 delta。
- **竞争事务检测**：同一 `Tracker` 若有多个并发 draft，由 `staleCompetitor()` 标记落败方并释放其引用，保证不会用过期基准提交（`:348`、`:2255-2276`）。

### `diff.ts` 与 `apply-immutable-trusted.ts`

- **锚点式数组 Diff**：`diffRevisions()` 先尝试纯置换检测（`permutation()`），再通过 `identityAnchors()` + `lcsMatches()`（受限于 `MAX_IDENTITY_CANDIDATES = 200_000` 和 `MAX_SEMANTIC_CELLS = 65_536`）对数组做结构对齐，并按 `operationCost()` 权衡局部操作与整块 `set`（`packages/chord/src/delta/diff.ts:45`、`:88-93`、`:205`、`:489`、`:515`）。
- **单次路径浅拷贝**：`applyImmutableTrusted()` 维护本次应用的 `owned: WeakSet<object>`，沿修改路径只对尚未拷贝的容器做一次浅拷贝，未改动分支 100% 与旧快照共享引用（`packages/chord/src/delta/apply-immutable-trusted.ts:15`、`:63-87`）。

## Store、SQLite 适配与 Outbox / Sync

### `ChordStore`：组提交、Fence 与写序规范

`packages/chord/src/store/store.ts`（1059 行）为每个 host 提供强串行化的事务存储：

- **固定写序**：每次提交内的写入按 `ORDER = ["retire", "create", "write"]` 排序执行，避免同一事务内先写后删或新建冲突（`:189`）。
- **Group Commit（组提交）**：多个排队的 `QueuedCommit` 会被合并进同一个底层 SQLite 事务中一次性 `COMMIT`（`GroupWritten`），大幅降低 fsync 次数，同时每个逻辑提交依然分配各自严格递增的 `seq`（`:162-168`）。
- **Fence 准入检查**：`CommitFence` 在轮到该提交执行时再做乐观并发/前置条件检查，失败则整组隔离回滚，保证不出现脏写（`:103`）。

### 双端 SQLite 适配（Node & Cloudflare Durable Objects）

`packages/chord/src/sqlite/` 把底层数据库抽象为 `SqliteDatabase` / `SqliteExecutor`：

- **Node 端**（`sqlite/node.ts`）：内置 `SerialOperationQueue` 串行队列、上限 `STATEMENT_CACHE_LIMIT = 256` 的预处理语句 LRU 缓存、以及 WAL 自动 checkpoint（1000 页）与 5s `busy_timeout`（`packages/chord/src/sqlite/node.ts:23-80`、`:157`、`:208`）。
- **Cloudflare Workers 端**（`sqlite/cloudflare.ts`）：通过 `WeakMap<DurableObjectSqliteStorage, SerialQueue>` 为每个 DO 存储实例串行化操作，封装 `DurableObjectSqliteDatabase` 实现同构接口（`packages/chord/src/sqlite/cloudflare.ts:26`、`:56-58`、`:146`）。

### Outbox 与远端增量同步（`sync/`）

`Outbox` 在开启时与业务写在同一事务里记录 `{ seq, nextId, writes }`（`packages/chord/src/store/outbox.ts:13-21`）。`packages/chord/src/sync/client.ts` 基于 Outbox 实现客户端与远端的增量同步协议（`SYNC_PROTOCOL = 1`，`packages/chord/src/sync/remote.ts:22`）：

- **分批上传**：`uploadSession()` 通过 `OutboxPages` 以每页 100 条 / 1 MiB、单批上限 `BATCH_BYTES = 8 MiB` 打包上传（`packages/chord/src/sync/client.ts:32-48`、`:142`、`:236`）。
- **拉取、快照回退与折叠**：`pullSession()` 对比 `sharedHead` 与 `remoteHead()`（`:58`、`:340`；`remote.ts:155-185`）；本地有未同步提交时抛 `UnsyncedCommitsError` 拒绝覆盖（`:317`）；历史已被压缩时回退快照导入（`exportSnapshot()` / `applyBody()`，单次应用上限 `APPLY_BYTES = 4 MiB`，`:40`、`:273`、`:300`）；`foldSession()` 负责把零散增量合并折叠成新基线，并由 `FlushScheduler` 节流后台刷写（`:423`、`:502`）。

## Node 宿主：HTTP/WebSocket 与按需 Worker 进程池

`packages/chord/src/node/` 把抽象的 Host/Link 落地到真实的 Node 服务端进程拓扑：

- **HTTP 与 WebSocket 升级**（`node/http/`）：`createHttp()` 提供路由分发、W3C `traceparent`/`tracestate` 透传与 30s 优雅关闭（`packages/chord/src/node/http/http.ts:110`、`:131`、`:576`）。`Upgrades` 负责把 HTTP 升级为 Chord Link：单帧载荷上限 `DEFAULT_LINK_PAYLOAD = 1 MiB`，每 `SILENCE = 15s` 心跳保活，发送队列背压上限 `MAX_UNSENT_BYTES = 4 MiB`（`limitedSocket()`），防止慢客户端拖垮服务端内存（`packages/chord/src/node/http/upgrades.ts:43-46`、`:189-225`）。
- **按需 Worker 进程池**（`node/workers/workers.ts`）：`createWorkers()` 按 `hostKind + address` 懒启动子进程并通过 `ipcLink` 接入路由：
  - 启动超时 `START_TIMEOUT = 60s`，关闭宽限 `GRACE = 5s`（`:265-268`）；
  - 空闲回收：每 1s 检查一次，空闲超过 `IDLE_MS = 5 分钟` 自动退场（`:271-274`）；
  - 崩溃与恢复窗口：`RECOVERY_WINDOW = 60s` 内协调重启与 rollout 滚动升级（`:277`、`:303`）。

## 多端接入层：Surfaces、React、TUI 与 Web

为了让浏览器、终端和桌面外壳以一致的方式消费 Chord 对象，Chord 在最上层提供了四套薄适配层：

| 层 | 目录 | 核心机制 |
| --- | --- | --- |
| Surfaces | `packages/chord/src/surfaces/` | 抽象语言（`active-language.ts`）、主题（`active-theme.ts`）、连接态（`connection.ts`）、页面持久化状态（`page-state.ts`）与国际化消息 |
| React | `packages/chord/src/react/hooks.ts` | 提供 `HostProvider`、`useHold`、`useWatch`、`useEvents`、`useRegistry`、`useRefState`、`useLive`、`usePageState`（`:37-143`），把 Chord 引用生命周期直接绑定到 React 渲染与 unmount |
| TUI | `packages/chord/src/tui/` | 通过 `bridge.ts` / `runtime.ts` / `channel.ts` 将 Chord 状态桥接到终端组件渲染与帧调度 |
| Web | `packages/chord/src/web/` | 浏览器环境检测、页面脚本/样式注入与主题切换封装 |

## 设计权衡

1. **自研二进制协议与 Delta 引擎而非直接用 JSON Patch + JSON-RPC**：面对流式 token 推送与大文档增量同步，JSON 序列化与整包 diff 会迅速成为 CPU 和带宽瓶颈；自研 Piece Tree + 二进制帧换来极低延迟与结构共享，代价是 `delta/` 与 `link/binary.ts` 超过 3500 行高密度状态机代码，调试和维护门槛极高。
2. **Store 组提交 + SQLite 单写队列**：在 Node 和 Cloudflare Durable Objects 上都以单 SQLite 文件为主库，借组提交把吞吐量拉高到足够支撑多会话实时写入，避免引入外部数据库集群；代价是单库横向扩展受限于单宿主写入能力，跨实例必须靠 `workers` 分片（每个会话独立 worker/store）。
3. **Surfaces 与多端适配放在 `chord` 包内**：React/TUI/Web 共享同一套 `Reference` 生命周期与 `useWatch` 语义，保证多端行为一致；代价是 `chord` 包的导出面（`/http`、`/workers`、`/react`、`/tui`、`/web`）非常宽，概念负载远大于 `coding-agent`。

## 代码地图

| 文件 | 职责 |
| --- | --- |
| `packages/chord/src/link/message.ts` | Wire 消息联合类型、路由跳数上限与 schema 校验 |
| `packages/chord/src/link/binary.ts` | 位标志二进制编解码、UUID/fingerprint 字节化、复用 `Writer` |
| `packages/chord/src/delta/tracker.ts` | Proxy 草稿、数组 Treap Piece Tree、密集写入折叠 |
| `packages/chord/src/delta/diff.ts` | 置换检测、锚点 LCS 数组 Diff 与代价评估 |
| `packages/chord/src/delta/apply-immutable-trusted.ts` | 路径浅拷贝、结构共享的不可变 delta 应用 |
| `packages/chord/src/store/store.ts`、`outbox.ts` | `ChordStore` 组提交、Fence 准入、固定写序与 Outbox |
| `packages/chord/src/sqlite/node.ts`、`cloudflare.ts` | Node（WAL + 语句缓存）与 Cloudflare DO 双端 SQLite 适配 |
| `packages/chord/src/sync/client.ts`、`remote.ts` | Outbox 分页上传、拉取、快照回退与历史折叠 |
| `packages/chord/src/node/http/http.ts`、`upgrades.ts` | HTTP 路由、W3C trace、WebSocket 升级心跳与 4 MiB 背压 |
| `packages/chord/src/node/workers/workers.ts` | 按需子进程池、5 分钟空闲回收与滚动升级 |
| `packages/chord/src/react/hooks.ts` | React Hooks（`useHold`/`useWatch`/`useLive` 等） |

## 继续阅读

- 看 Chord 与 Durable 在产品层的完整装配：[p4 产品层与桌面外壳](./p4-app.md)
- 回到上层对象模型与热重载协议：[平台化运行时：Durable 与 Chord](./platform.md)
- 看底层远程执行环境与沙箱：[MCP、Codemode 与远程执行](./mcp-codemode.md)
