# pi-tui：终端渲染引擎

> 分析基线：pi 1.6.1 · commit ef17a41ad。本文引用的行号以该提交为准。

`@earendil-works/pi-tui` 是 pi 的终端 UI 库。`src/` 下共 20,410 行 TypeScript，只依赖 `marked`、`marked-cjk-friendly` 和 `get-east-asian-width`，不依赖仓库内其他包（`packages/tui/package.json:54-57`）。它要解决三个问题：怎样把组件树画到终端上而不闪烁，怎样在两种终端缓冲模式之间复用同一套组件，怎样让中文、emoji、ANSI 样式和行内图片在同一套坐标系里正确工作。

本文按源码回答这些问题。README 与 `packages/coding-agent/docs/tui.md` 只用于定位入口，所有结论以 `packages/tui/src` 的实现为准。

## 核心结论

1. 两个渲染器共享 `TuiBase`，差异集中在 `doRender()` 和视口所有权。`TuiMainScreen` 把内容写进主屏，滚动由终端和 scrollback 负责；`TuiAltScreen` 进入 1049 副屏，用一个固定高度视口和应用自管的 `ScrollView` 承担滚动。
2. 差量粒度不同。主屏比较出 `firstChanged` 与 `lastChanged`，重写这段连续区间；副屏逐行比较，只写发生变化的行。两者都用 CSI 2026 把一次更新包成原子输出。
3. 组件契约只有一个方法：`render(width) -> readonly string[]`。没有虚拟 DOM，也没有通用布局重排；组件自己负责换行、截断和缓存，容器只按行拼接并复用未变化的数组。
4. 宽度、ANSI 序列、换行和截断都集中在 `utils.ts`。这是强制要求：主屏发现某行可见宽度超过终端宽度时，会先 `stop()` 再抛错，避免把终端写坏（`packages/tui/src/tui-main-screen.ts:522-555`）。
5. 输入管线是“字节流 → 完整转义序列 → 输入监听器 → 焦点组件”。TUI 自己消费终端回复、调试键、全屏鼠标和视口键；Ctrl+C 不拦截，交给应用或焦点组件决定（`packages/tui/src/tui.ts:1277-1288`）。
6. 颜色模式只有 `truecolor` 和 `256color` 两种，没有 16 色降级。索引色始终以 `38;5;N` / `48;5;N` 输出，不做二次量化（`packages/tui/src/colors.ts:25`、`packages/tui/src/colors.ts:299-307`）。这一点与常见的“truecolor/256/16”预期不同。

## 渲染器与组件模型

### 分层

```text
应用：coding-agent 的 interactive mode
  │  addChild / setFocus / showOverlay / requestRender
  ▼
TUI 接口（tui.ts）
  ├── TuiMainScreen   mode="regular"     主屏 + 终端 scrollback
  └── TuiAltScreen    mode="fullscreen"  1049 副屏 + 应用自管视口
         │
         ├── Component.render(width)
         │     ├── 容器：Container / Box / VStack / HStack
         │     ├── 内容：Text / Markdown / Editor / Image / ...
         │     └── 全屏布局：layout.ts + layout-node.ts + ScrollView
         └── 终端写入：CSI 2026 同步输出 + 差量行
  ▼
Terminal（ProcessTerminal 或测试用 VirtualTerminal）
  ▼
stdout
```

`TUI` 接口本身扩展了 `Component`，因此 renderer 也是一个组件：它可以被加入另一个容器，也可以像普通组件一样 `render(width)`（`packages/tui/src/tui.ts:547`）。公共接口包括 `children`、`setFocus`、`showOverlay`、`addInputListener`、`start/stop`、`requestRender` 和终端颜色查询。两个实现都继承 `TuiBase`，核心差异在 `doRender()` 与终端生命周期钩子（`packages/tui/src/tui.ts:595-651`）。

### 主屏：把终端 scrollback 当作历史

`TuiMainScreen` 的注释很直接：渲染到终端主屏和 scrollback（`packages/tui/src/tui-main-screen.ts:126`）。它不维护独立视口，`previousLines` 是“上一次写出的完整文档”，`previousViewportTop` 是这段文档当前可见部分的起始行（`packages/tui/src/tui-main-screen.ts:129-136`）。每次渲染都重新调用组件树，再和上一帧比较。

主屏的滚动、回看、复制全部由终端负责。它不启用鼠标追踪，也不处理滚轮；`regular` 模式把鼠标留给终端模拟器。代价是差量只能改“当前可见”的行：如果第一个变化行已经滚到视口上方，就无法在不影响 scrollback 的前提下修改它，只能整屏重绘。

主屏仍然需要知道硬件光标位置，原因有两个：差量输出用相对移动定位，输入法候选窗需要跟随编辑器光标。`positionHardwareCursor()` 用相对行移动加绝对列定位（`packages/tui/src/tui-main-screen.ts:634-665`）。停止时它把光标移到内容末尾并换行，让 shell 提示符落在输出下方（`packages/tui/src/tui-main-screen.ts:171-179`）。

主屏还提供 `captureRenderState()` / `restoreRenderState()`（`packages/tui/src/tui-main-screen.ts:138-159`）。coding-agent 在 regular 与 fullscreen 之间切换时保存主屏状态，切回来时恢复，避免重放整段历史（`packages/coding-agent/src/modes/interactive/interactive-mode.ts:1031-1054`）。

### 副屏：固定视口与应用自管滚动

`TuiAltScreen` 进入交替屏幕（`\x1b[?1049h`），关闭自动换行，开启鼠标追踪，清屏并隐藏光标（`packages/tui/src/tui-alt-screen.ts:393-395`）。它实现 `ViewportTUI`，通过 `setLayoutRoot()` 接收应用提供的全屏布局树（`packages/tui/src/tui-alt-screen.ts:337-346`）。没有设置布局根时，它把自身 children 包成一个隐式文档，再套一个 `follow: "end"` 的 `ScrollView`（`packages/tui/src/tui-alt-screen.ts:272-279`）。

副屏的视口高度固定为终端行数，内容可以比视口长；滚动位置由 `ScrollView` 管理。退出时，如果没有 `preserveScreen`，它先退出副屏，再把最终文档完整打印到主屏，让用户回到 shell 后仍能看到对话（`packages/tui/src/tui-alt-screen.ts:413-433`）。这是“全屏交互、退出后留下可复制记录”的实现方式。

副屏的职责远多于主屏：鼠标选择与复制、双击/三击选词选行、滚轮与滚动条、转录搜索、OSC 8 链接点击、拖选自动滚动、flash 消息，都在 `TuiAltScreen` 内完成（`packages/tui/src/tui-alt-screen.ts:212-263`）。

### 何时选哪个

| 场景 | 选择 | 原因 |
| --- | --- | --- |
| 追加式输出，依赖终端回看/复制 | `TuiMainScreen` | 历史留在 scrollback，不需要应用维护视口 |
| 固定页眉、页脚、编辑器，长转录可滚动 | `TuiAltScreen` | 视口高度固定，滚动、搜索、选择由应用控制 |
| 需要全屏鼠标与文本选择 | `TuiAltScreen` | 主屏不启用鼠标追踪 |
| 输出可能超过一屏且不希望清 scrollback | `TuiMainScreen` | 主屏在宽度/高度变化时会整屏重绘并清除 scrollback |

coding-agent 的选择点很明确：`tuiMode === "fullscreen"` 时构造 `TuiAltScreen`，否则构造 `TuiMainScreen`（`packages/coding-agent/src/modes/interactive/tui-renderer.ts:22-49`）。两个 renderer 共享同一棵组件树和同一个 focus，切换模式时只替换 renderer。

### 组件契约

组件接口在 `packages/tui/src/tui.ts:124-155`：

```ts
interface Component {
  render(width: number): readonly string[];
  handleInput?(data: string): void;
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  wantsKeyRelease?: boolean;
  capturesViewportInput?: boolean;
  invalidate(): void;
}
```

四个细节决定了整个框架的行为：

- `render()` 返回行数组，可以返回缓存数组，调用方不得修改。每行必须自己保证不超过 `width`。
- `handleInput` 只在组件获得焦点时调用。组件拿到的是原始终端数据，需要自己用 `matchesKey` / `getKeybindings` 判断。
- `invalidate()` 是手工失效。主题变化、外部状态变化、缓存需要丢弃时，由上层调用；没有 Proxy 或依赖追踪。
- `wantsKeyRelease` 默认 false，TUI 会过滤 Kitty 协议下的 release 事件（`packages/tui/src/tui.ts:1280-1283`）。`capturesViewportInput` 让全屏视口键改发给组件，而不是滚动转录。

需要显示光标的组件实现 `Focusable`（`focused: boolean`）。TUI 在渲染结果里寻找零宽的 APC 标记 `CURSOR_MARKER = "\x1b_pi:c\x07"`，据此定位硬件光标；`renderFakeCursor()` 再用反色序列画出软件光标（`packages/tui/src/tui.ts:193-219`）。提取光标时只扫描最后 `height` 行（可见视口），因为滚到上面的位置已经无法定位（`packages/tui/src/tui.ts:1613-1632`）。

### 容器与布局节点

普通容器如 `Container` 只做两件事：按顺序渲染子组件，把行拼起来。`renderChildLines()` 在子组件列表、宽度、每段输出都没变时直接返回上一帧的 `ChildLines` 对象，数组身份不变，祖先容器因此也跳过拷贝（`packages/tui/src/tui.ts:376-413`）。注释写明了动机：没有这个身份复用，长转录每帧会按嵌套层数复制所有行。

`Box` 在容器基础上加内边距和背景。它缓存 `childLines`、宽度和背景函数采样值；背景函数变化通过 `bgFn("test")` 的返回值检测，而不是要求调用方显式失效（`packages/tui/src/components/box.ts:100-113`）。`Text` 用 `wrapTextWithAnsi()` 按宽度换行，再补齐到整宽；`TruncatedText` 只取第一行并截断（`packages/tui/src/components/truncated-text.ts:36-54`）。

`VStack` / `HStack` 有两种使用方式。独立渲染时，它们在 `render(width)` 里调用同一套 `allocateStackSizes()`；在全屏模式里，它们通过 `[LAYOUT_NODE]()` 暴露布局节点，由 `layout.ts` 统一测量和定位（`packages/tui/src/components/stack.ts:72-79`、`packages/tui/src/layout-node.ts:3-51`）。尺寸分配是两遍式：先按 basis 或固有尺寸得到初始值，再把剩余空间按 grow 权重分配，或按 shrink 权重收缩，每一步都受 min/max 约束（`packages/tui/src/components/stack.ts:95-154`）。

全屏布局的流程：

```text
renderLayoutFrame(root, width, height)
  → layoutComponent(root, 0, 0, width, height, clip)
       ├── 普通组件：renderCached() 得到行，rect 高度 = 行数或分配高度
       ├── scroll：先按内容宽度排子组件，updateLayout() 钳制 scrollTop，再整体上移
       └── vstack/hstack：测量、分配、递归布局子节点
  → paintBox(rootBox, lines, width)
       按 rect 与 clip 逐行 compositeTuiLine 到固定的 height 行缓冲区
       scroll 裁剪、图片裁剪、滚动条绘制
  → LayoutFrame { root, lines, renderCache, primaryScrollView }
```

关键数据结构是 `LayoutBox`：每个组件对应一个矩形、一个裁剪矩形、子节点、可选的 `lines`/`scrollContentLines` 和 `layer`（`packages/tui/src/layout.ts:23-34`）。`renderCached()` 以 `Component -> width -> lines` 缓存一次布局内的输出，同一组件在不同宽度下可以分别缓存；传入上一帧的 `renderCache` 时，未变化的组件不会重新 `render()`（`packages/tui/src/layout.ts:75-88`）。`paintBox()` 直接写屏幕缓冲区，所以全屏模式下的“渲染”不是把组件行拼成一个长文档，而是把组件画进固定大小的画布（`packages/tui/src/layout.ts:337-388`）。

滚动条不是组件，而是布局绘制阶段根据 `ScrollView` 的 `scrollTop`、内容高度和轨道高度算出的几何信息（`packages/tui/src/layout.ts:287-314`）。鼠标命中测试则反向使用这棵树：`getLayoutBoxesAt()` 从根向下收集包含该点的 box，按 `layer` 和深度排序，最深的组件先收到事件（`packages/tui/src/layout.ts:438-448`）。

## 一次渲染：从 requestRender 到终端

### 调度

```text
组件状态变化
  → tui.requestRender()                  contentChanged = true
  → requestViewRender()                  renderRequested = true
  → process.nextTick(scheduleRender)
  → setTimeout(max(0, 16 - elapsed))     合并 16ms 内的多次请求
  → doRender()
  → 差量输出 + CSI 2026 包裹
  → terminal.write()

键盘输入
  → handleTerminalInput()
  → focusedComponent.handleInput(data)
  → requestImmediateRender()             nextTick 直接画，绕过节流
```

`requestRender()` 只置脏并请求一帧；真正的节流在 `scheduleRender()`：距上一帧不足 16ms 就延迟补足，期间新的请求不会叠加定时器（`packages/tui/src/tui.ts:1152-1211`）。`renderNow(force)` 是同一条路径的同步版本，测试和强制重绘使用（`packages/tui/src/tui.ts:1143-1150`）。

`requestViewRender()` 是给“只改视口、不改组件输出”的场景用的，例如滚轮滚动。它不把 `contentChanged` 置 true，副屏因此可以复用上一帧的 `renderCache`，把一帧滚动的成本降到 O(视口) 而不是重新渲染整个转录（`packages/tui/src/tui.ts:609-613`、`packages/tui/src/tui-alt-screen.ts:1027-1029`）。`contentChanged` 在 `doRender()` 开始时读取并清零（`packages/tui/src/tui-alt-screen.ts:1711-1712`）。

键盘输入走 `requestImmediateRender()`：它取消已排队的节流定时器，在下一个 tick 直接渲染，避免 Windows 上 `setTimeout(0)` 也要等一个 16ms 刻度（`packages/tui/src/tui.ts:1269-1288`）。

### 主屏的一帧

`TuiMainScreen.doRender()` 的顺序（`packages/tui/src/tui-main-screen.ts:250-627`）：

1. 读取终端宽高，计算上一帧的视口起点 `prevViewportTop`；高度变化时用旧缓冲区高度重新推导。
2. `this.render(width)` 渲染整棵组件树。`Container.render()` 走 `renderChildLines()`，未变化的子树保持数组身份。
3. 解析 fake cursor，并去掉行首的 OSC 133 区域标记。终端会把 `133;A` 当成新的 shell 提示符，进而结束程序状态上报（`packages/tui/src/tui-main-screen.ts:266-269`）。
4. 如果有覆盖层，把覆盖层合成进行数组；这一步发生在差量比较之前，所以覆盖层的变化会表现为普通行变化。
5. 从行中提取 `CURSOR_MARKER` 得到光标坐标，再对每一行做规范化：Thai/Lao AM 兼容分解、tab 展开、去掉 marker，并追加 `\x1b[0m\x1b]8;;\x07` 重置（`packages/tui/src/tui.ts:1583-1592`）。
6. 判断是否需要全量重绘；否则比较出变化区间，只写这段区间。
7. 更新 `previousLines`、`previousViewportTop`、`hardwareCursorRow` 等状态，最后定位硬件光标。

`applyLineResets()` 给每行追加的 `SEGMENT_RESET` 同时做两件事：重置 SGR，关闭 OSC 8 链接（`packages/tui/src/tui.ts:479`）。这样每一行都是自包含的，终端在差量重写某一行时不会继承上一行残留的样式或链接。这是差量重写能安全工作的前提。

全量重绘分支统一走 `fullRender(clear)`：先写 `\x1b[?2026h`，需要清屏时删掉上一帧的 Kitty 图片并写 `\x1b[2J\x1b[H\x1b[3J`（清屏、回首页、清 scrollback），然后逐行输出，最后写 `\x1b[?2026l`（`packages/tui/src/tui-main-screen.ts:281-324`）。输出通过 `BoundedTerminalWriter` 按 1 MiB 分块写入，避免一次渲染拼出超过 V8 字符串上限的超大字符串，并在分块边界避免拆开代理对（`packages/tui/src/tui-main-screen.ts:21-77`）。

全量重绘的触发条件：

- 第一帧（不清屏，假定屏幕干净）。
- 终端宽度变化。换行结果全部改变，必须重排重画（`packages/tui/src/tui-main-screen.ts:342-347`）。
- 终端高度变化。通常也全量重绘，Termux 例外：软键盘弹出/收起会改高度，全量重绘会让历史反复回放（`packages/tui/src/tui-main-screen.ts:349-356`）。
- `clearOnShrink()` 打开且内容缩到历史高点以下、且没有覆盖层。
- 第一个变化行位于上一帧视口上方（见下一节）。
- Kitty 图片预清除会滚出屏幕等边界情况。

### 副屏的一帧

`TuiAltScreen.doRender()` 的路径不同（`packages/tui/src/tui-alt-screen.ts:1705-1814`）：

1. 根组件是 `layoutRoot`，没有则用隐式 `ScrollView`。
2. 如果本次只是视口变化（`contentChanged === false`），把上一帧的 `renderCache` 传给 `renderLayoutFrame()`。
3. 布局帧给出固定高度的 `lines`。先解析 fake cursor，再去掉 OSC 133 前缀。
4. 依次叠加：搜索高亮、跳到末尾指示器、覆盖层、裁剪到视口高度、文本选择、flash 消息。覆盖层在裁剪之前合成，因此可以超出内容但不会超出屏幕。
5. 提取光标、规范化行、把超宽行截断到终端宽度。
6. 逐行比较 `screen` 和 `previousScreen`。首帧或宽高变化时全量重绘；否则只写变化行。
7. 在 `\x1b[?2026h` 与 `\x1b[?2026l` 之间，用绝对定位 `\x1b[row;1H\x1b[2K` 重写每个变化行，再写入光标位置和可见性，最后一次性 `terminal.write(buffer)`。

副屏不需要 `BoundedTerminalWriter`：它只输出一屏的行，天然有界。主屏可能输出很长的历史，才需要分块。

### 覆盖层合成

两个 renderer 都通过 `compositeOverlays()` 把覆盖层画进行数组（`packages/tui/src/tui.ts:1508-1581`）。覆盖层按 `focusOrder` 从旧到新合成，位置由 `resolveOverlayLayout()` 计算：宽度支持数字或百分比，默认宽度是 `min(80, 可用宽度)`，默认居中；支持 anchor、row/col、margin、offset、maxHeight 和 `visible()` 回调（`packages/tui/src/tui.ts:1373-1505`）。

主屏会把行数组补齐到至少终端高度，这样覆盖层的 row/col 可以按屏幕坐标解释；副屏本身就是固定高度，不需要补齐。图片是例外：终端把图片画在文本上方，覆盖层无法盖住它，所以 `hideImagesUnderOverlay()` 会删掉与覆盖层矩形相交的图片放置序列（`packages/tui/src/tui.ts:520-538`）。

## 差量算法与同步输出

### 主屏：连续变化区间

主屏的逐行比较在 `packages/tui/src/tui-main-screen.ts:367-393`：

```text
firstChanged = -1
lastChanged  = -1
for i in 0 .. max(newLines.length, previousLines.length):
    old = previousLines[i]  ?? ""
    new = newLines[i]       ?? ""
    if old != new:
        firstChanged = i if firstChanged == -1
        lastChanged  = i

if 新内容更长:
    firstChanged = previousLines.length if 未找到变化
    lastChanged  = newLines.length - 1
```

注意比较对象是已经做过行规范化、包含重置序列的完整行。这样样式变化也会被识别为行变化，不需要单独比较样式状态。

接下来有几个分支：

- `firstChanged === -1`：没有变化，只更新硬件光标和 `previousViewportTop`，不写任何内容。
- `firstChanged >= newLines.length`：变化都落在被删除的尾部。把光标移到新内容末尾，用 `\r\n\x1b[2K` 清掉多余行，再移回来；只有内容缩短时才需要写。
- `firstChanged < prevViewportTop`：第一个变化行在视口上方，终端已经无法改写它，直接 `fullRender(true)`。
- 否则进入差量写入。写入范围是 `[firstChanged, renderEnd]`，其中 `renderEnd = min(lastChanged, newLines.length - 1)`（`packages/tui/src/tui-main-screen.ts:492-557`）。

这里有一个容易误读的点：**主屏重写的是连续区间，不是“只写发生变化的那些行”**。区间内没有变化的行也会被 `\x1b[2K` 清掉再重写。这样实现是为了用相对光标移动顺序前进，避免为每一行单独计算定位；代价是中间夹着的大量未变化行会被重复输出。真正避免整屏重绘的是区间的两端，而不是区间内的筛选。

如果新内容是在末尾追加，`appendStart` 为 true，`moveTargetRow` 取 `firstChanged - 1`，输出一个 `\r\n` 让终端自然滚动，而不是尝试绝对定位到屏幕外的行（`packages/tui/src/tui-main-screen.ts:394`、`packages/tui/src/tui-main-screen.ts:467-490`）。如果目标行仍超出当前视口底部，就连续写 `\r\n` 把视口推下去，并同步更新 `viewportTop`。

清行的序列是 `\x1b[2K`，移动是相对于当前硬件光标的 `\x1b[nB` / `\x1b[nA`，列位置用 `\r` 回到 0（`packages/tui/src/tui-main-screen.ts:482-521`）。主屏不能用绝对行号，因为 scrollback 会滚动，终端的“第 N 行”不是文档的“第 N 行”。

最后，如果上一帧比新内容长，主屏会向下清掉多余行并移回新内容末尾（`packages/tui/src/tui-main-screen.ts:563-576`）。这样内容缩短不会留下残影，也不会把旧行推进 scrollback。

### 副屏：逐行集合

副屏的差量更简单（`packages/tui/src/tui-alt-screen.ts:1732-1799`）：

```text
fullRedraw = previousScreen 为空 或 宽度变化 或 高度变化
changedRows[row] = screen[row] !== previousScreen[row]

for row in 0 .. height-1:
    if !fullRedraw && !imagesNeedRedraw && screen[row] === previousScreen[row]:
        continue
    buffer += ESC[row+1;1H ESC[2K screen[row]
```

因为副屏没有 scrollback，视口坐标永远等于屏幕坐标，可以直接用绝对定位。行与行之间相互独立，变化行 3 和行 10 只写这两行，中间的 4..9 不会重写。首帧和尺寸变化时全量写，并且用 `\x1b[2J` 清屏。

图片会破坏“只写变化行”的假设：某些终端把图片存储在它覆盖的单元格里，清行或写文本会擦掉图片。因此副屏在图片锚点或图片覆盖行发生变化时，会重绘所有图片；Kitty 下还可能先清掉所有 placement，再按“先清行、再写文本、最后画图”的顺序输出（`packages/tui/src/tui-alt-screen.ts:1735-1799`）。这不是差量算法的缺陷，而是终端图片协议没有独立图层时必然的妥协。

### 例子：哪些行会被重写

假设主屏 80×24，上一帧有 30 行，`previousViewportTop = 6`，即第 6..29 行可见。

```text
文档行号    0 .. 5      6 .. 23      24 .. 28      29
可见性      已滚出      可见          可见          可见（末行）
内容        旧对话      旧对话        旧对话        spinner
                                                      ↑ 这一行变化
```

变化只发生在第 29 行：

```text
firstChanged = 29, lastChanged = 29
光标当前在第 29 行（屏幕第 23 行）
lineDiff = 0
输出： \r ESC[2K <新第29行>
CSI 2026 包裹
```

只重写第 29 行，不重写 6..28，也不清屏。

如果第 29 行和第 10 行都变了：

```text
firstChanged = 10, lastChanged = 29
输出： 光标移到第 10 行
      第 10 行、第 11 行、……、第 29 行全部重写
      其中 11..28 即使没变也会先清后写
```

如果只有第 5 行变化：

```text
firstChanged = 5 < prevViewportTop = 6
→ fullRender(true)
→ ESC[2J ESC[H ESC[3J（清屏 + 清 scrollback）
→ 重写全部 30 行
```

副屏同样场景（80×24，只有第 3 行和第 10 行变化）：

```text
changedRows = [.., true at 3, .., true at 10, ..]
输出： ESC[4;1H  ESC[2K  行3
      ESC[11;1H ESC[2K  行10
其余 22 行不写；没有 scrollback，也没有相对移动
```

### CSI 2026 与闪烁

两个 renderer 都把一次更新的所有转义序列包在 `\x1b[?2026h` 与 `\x1b[?2026l` 之间（`packages/tui/src/tui-main-screen.ts:285-307`、`packages/tui/src/tui-alt-screen.ts:1758-1807`）。支持该模式的终端会暂存这段输出，在结束序列到达后一次性呈现；不支持的终端会忽略这两个序列，退化为普通写入。这解决的是“清行到写行之间出现空白”的闪烁，而不是渲染速度。

同步输出不能替代差量：如果每帧都重写整屏，即使不闪，终端 I/O 和解析成本也仍然是 O(全屏)。两者是互补关系：差量决定写多少，2026 决定这些写入何时对用户可见。

### 光标

光标位置由 `CURSOR_MARKER` 决定，而不是由 TUI 猜测焦点组件的行列。`extractCursorPosition()` 从下往上扫描可见视口，找到第一个 marker，用 marker 之前的字符串的 `visibleWidth()` 作为列号，然后删掉该行所有 marker（`packages/tui/src/tui.ts:1613-1632`）。扫描顺序从下往上，第一个命中的 marker 决定光标位置。

`resolveFakeCursors()` 把 `FAKE_CURSOR_START/END` 替换成 `\x1b[7m` / `\x1b[27m`。当硬件光标可见时，紧跟 `CURSOR_MARKER` 的 fake cursor 会被丢弃，避免终端光标和反色块重叠（`packages/tui/src/tui.ts:1634-1645`）。主屏用相对移动把光标送到目标行，再用 `\x1b[nG` 定位列；副屏用绝对 `\x1b[row;colH`。没有 marker 就隐藏光标。这个机制同时服务输入法候选窗和可访问性。

### 行宽守卫

主屏在写每一行之前检查 `visibleWidth(line) > width`。一旦越界，它先把所有渲染行和宽度写进崩溃日志，然后 `stop()` 恢复终端，再抛出带修复建议的错误（`packages/tui/src/tui-main-screen.ts:522-555`）。这是有意的 fail-fast：终端如果自动换行，一行会变成两行，后续所有差量定位都会错位，破坏范围远大于一次崩溃。组件必须自己用 `truncateToWidth()` 或 `visibleWidth()` 保证宽度。

副屏的处理更宽容：超宽行在渲染末尾被 `sliceByColumn()` 截断（`packages/tui/src/tui-alt-screen.ts:1727-1730`）。但组件仍然应该自己截断，因为截断发生在选择、搜索高亮和覆盖层合成之后，越宽的行在这些阶段可能已经产生了错误的列坐标。

## 输入管线：按键、鼠标、粘贴、焦点

### 从 stdin 到完整序列

```text
process.stdin（raw mode, utf8）
  → ProcessTerminal 的 data handler
  → StdinBuffer.process(chunk)
       按 CSI/OSC/DCS/APC/SS3 规则切出完整序列
       bracketed paste 单独累积，emit("paste")
  → 每个序列交给 handleTerminalInput()
       kitty 键盘协议回复 / DA1 / 颜色回复先被消费
       输入监听器（可 consume / 改写 data）
       单元格尺寸回复、调试键
       焦点组件 handleInput(data)
  → requestImmediateRender()
```

`ProcessTerminal.start()` 打开 raw mode、设置 utf8、恢复 stdin、开启 bracketed paste（`\x1b[?2004h`）、注册 resize 监听，并刷新一次终端尺寸（`packages/tui/src/terminal.ts:207-238`）。随后它发送 Kitty 键盘协议查询：先请求 flags 1|2|4（值为 7），再查询当前 flags，最后跟一个 DA1 请求作为“终端不支持 Kitty”的哨兵（`packages/tui/src/terminal.ts:19-21`、`packages/tui/src/terminal.ts:302-314`）。如果终端回了 flags 0 或只回 DA1，就启用 xterm 的 `modifyOtherKeys` 作为降级（`packages/tui/src/terminal.ts:316-344`）。

stdin 数据不保证按序列边界到达。鼠标 SGR 序列 `\x1b[<35;20;5m` 可能分三次到达，如果逐块解析，`\x1b` 会被当成 Escape，`[<35` 会被当成普通文本。`StdinBuffer` 因此维护一个缓冲区，按 CSI 终止字节、OSC 的 BEL/ST、DCS/APC 的 ST、SS3 的单字符规则切分（`packages/tui/src/stdin-buffer.ts:38-188`）。不完整的序列会等待后续数据；孤立的 ESC 默认等 10ms，SSH 会话默认等 100ms，可用 `PI_TUI_ESC_TIMEOUT` 覆盖（`packages/tui/src/terminal.ts:142-159`）。

bracket paste 在 `StdinBuffer` 内部被单独处理：遇到 `\x1b[200~` 进入 paste 模式，累积到 `\x1b[201~`，然后 emit 一个 `paste` 事件（`packages/tui/src/stdin-buffer.ts:350-411`）。`ProcessTerminal` 把这个事件重新包上 paste 标记再交给输入管线，因此组件仍然看到标准的 `\x1b[200~...\x1b[201~`（`packages/tui/src/terminal.ts:274-278`）。这样可以兼容两种实现：TUI 层只关心“这是一次粘贴”，组件层可以按标记切分。

`StdinBuffer` 还处理几个终端特有的坑：

- 只对识别得出的终端回复头（OSC 颜色、Kitty 图形等）等待终止符；否则延迟的回复尾巴会被当成普通按键（`packages/tui/src/stdin-buffer.ts:29`、`packages/tui/src/stdin-buffer.ts:420-441`）。
- WezTerm 会把 Escape 的按下和释放拼成 `\x1b\x1b[27;...u`；缓冲区在第二个 ESC 后紧跟 CSI/OSC/SS3 时只发出第一个 ESC，再重新解析剩余部分（`packages/tui/src/stdin-buffer.ts:231-254`）。
- Kitty 协议下普通字符也会变成 CSI-u；`emitDataSequence()` 会记住上一个 CSI-u 可打印码点，抑制终端随后补发的同一字符，避免重复输入（`packages/tui/src/stdin-buffer.ts:444-453`）。

### 按键解析

`keys.ts` 同时支持 Kitty CSI-u、xterm `modifyOtherKeys` 和传统终端序列。`matchesKey(data, "ctrl+shift+left")` 的流程是：把 KeyId 拆成基础键和修饰位，再按协议依次匹配（`packages/tui/src/keys.ts:909-1000`）。Kitty 解析会读取码点、shifted key、base layout key、modifier 和 event type；`isKeyRelease()` 则从序列里的 `:3u` / `:3~` / `:3A` 等片段判断 release（`packages/tui/src/keys.ts:559-586`、`packages/tui/src/keys.ts:625-717`）。

`parseKey()` 把输入反向格式化成可读的 KeyId，主要用于调试和展示。`decodeKittyPrintable()` 只接受无修饰或仅 Shift 的 CSI-u，把它还原成可插入的字符；Ctrl/Alt/Super 组合不会被当作文本（`packages/tui/src/keys.ts:1344-1433`、`packages/tui/src/keys.ts:1456-1493`）。

应用层不应该直接写 `matchesKey(data, "ctrl+x")`。所有可配置动作都注册在 `TUI_KEYBINDINGS` 中，例如 `tui.input.newLine` 默认是 `["shift+enter", "ctrl+j"]`，`tui.editor.deleteWordBackward` 默认是 `["ctrl+w", "alt+backspace"]`，`tui.altScreen.search` 默认是 `ctrl+shift+f`（`packages/tui/src/keybindings.ts:71-210`）。`KeybindingsManager` 合并用户配置、检测同一个键被多个动作占用，并提供 `matches()`（`packages/tui/src/keybindings.ts:231-307`）。coding-agent 通过声明合并扩展 `Keybindings` 接口，再调用 `setKeybindings()` 注入全局管理器。

### 输入监听器的优先级

`TuiBase.handleTerminalInput()` 的顺序固定（`packages/tui/src/tui.ts:1213-1289`）：

1. 终端颜色回复（OSC 10/11/4）。
2. 终端明暗主题上报（CSI ?997）。
3. 输入监听器链。每个监听器可以返回 `{ consume: true }` 终止，或返回 `{ data }` 改写后交给下一个监听器（`packages/tui/src/tui.ts:1221-1236`）。
4. 单元格尺寸回复（CSI 6;h;w t）、调试键 Shift+Ctrl+D。
5. 检查焦点覆盖层是否仍然可见，必要时把焦点转给最上层可见覆盖层或 `preFocus`。
6. 焦点组件 `handleInput()`；非 `wantsKeyRelease` 的组件收不到 release 事件；处理完请求立即渲染。

输入监听器在焦点组件之前运行，应用级快捷键应该在这里拦截。`TuiAltScreen` 在构造函数里注册了一个监听器（`packages/tui/src/tui-alt-screen.ts:291`），它先于应用后来注册的监听器执行，因此全屏鼠标、滚轮、搜索键、视口键会先被 renderer 消费；应用仍然可以在自己的监听器里处理 Ctrl+C、退出等 renderer 不关心的键。

### TUI 自己消费的键

- 终端协议回复：颜色、主题、单元格尺寸、Kitty flags、DA1、程序状态、Kitty 图形响应。这些不会进入组件。
- `Shift+Ctrl+D`：如果设置了 `onDebug`，调用并吞掉（`packages/tui/src/tui.ts:1243-1247`）。
- 全屏模式：鼠标序列、focus in/out（`\x1b[I` / `\x1b[O`）、滚轮、搜索快捷键、`tui.altScreen.*` 视口键（`packages/tui/src/tui-alt-screen.ts:703-817`）。
- 视口键在焦点覆盖层、或焦点组件声明 `capturesViewportInput` 时让路，避免滚动了转录却把按键从编辑器手里抢走（`packages/tui/src/tui-alt-screen.ts:690-694`、`packages/tui/src/tui-alt-screen.ts:771`）。
- key release 默认过滤；组件显式设置 `wantsKeyRelease` 才能收到。
- Ctrl+C 不消费。编辑器的 `tui.input.copy` 分支直接 `return`，把决定权留给上层监听器（`packages/tui/src/components/editor.ts:752-755`）。

### 鼠标与滚轮

主屏不启用鼠标追踪，鼠标事件由终端处理（选中、复制、滚轮回看）。副屏在 `beforeTerminalStart()` 里开启 `1000/1002/1004/1006`；在 tmux、zellij、screen 下只开按钮拖动（`1002`），因为多路复用器转发每个移动事件会明显变慢（`packages/tui/src/tui-alt-screen.ts:382-395`）。

SGR 鼠标解析在 `parseSgrMouseEvent()`，按钮低两位表示左/中/右，bit 2 是 Shift，bit 3 是 Alt，bit 4 是 Ctrl，bit 5 表示拖动，bit 6 表示滚轮（`packages/tui/src/tui-alt-screen.ts:1032-1041`、`packages/tui/src/tui-alt-screen.ts:987-1014`）。滚轮事件先尝试发给覆盖层，再按布局命中路径发给组件；没有组件处理时按 `ScrollView` 链滚动，`overscroll: "contain"` 会阻止继续传给祖先（`packages/tui/src/tui-alt-screen.ts:1016-1029`）。Alt+滚轮移动距离乘以 5（`packages/tui/src/tui-alt-screen.ts:731-734`）。

`WheelScrollAccelerator` 负责把事件速率转换成行数：默认 `"auto"`，孤立的一格滚 1 行，快速连续滚动最多每事件 6 行；macOS 本地终端已经由系统加速过，因此关闭二次加速（`packages/tui/src/wheel-scroll.ts:13-74`）。

组件可以返回 `handled`、`capture`、`focus`、`render` 四个标志：`capture` 把后续 drag/release 路由回同一组件，`focus` 请求键盘焦点，`render` 覆盖默认的重绘策略（press/click/drag/wheel 默认重绘，move/release 默认不重绘）（`packages/tui/src/tui.ts:53-65`、`packages/tui/src/tui-alt-screen.ts:876-889`）。

### 粘贴、选择与焦点

粘贴在编辑器里还有第二层处理：大于 10 行或超过 1000 字符的粘贴不直接插入，而是存进 `pastes` 映射并插入 `[paste #N +M lines]` 标记（`packages/tui/src/components/editor.ts:1276-1291`）。标记在分段时被当作原子片段，光标移动、删除、换行都按一个单位处理（`packages/tui/src/components/editor.ts:49-101`）。提交时才用 `expandPasteMarkers()` 还原全文（`packages/tui/src/components/editor.ts:1065-1080`、`packages/tui/src/components/editor.ts:1339-1353`）。撤销快照同时保存文本状态、paste 注册表和计数器，因此撤销粘贴不会丢掉正文（`packages/tui/src/components/editor.ts:225-230`、`packages/tui/src/components/editor.ts:2091-2107`）。

副屏的文本选择以屏幕单元格为坐标，锚点和焦点都记录 `scrollView`、行、列；三击选行、双击选词、拖动自动滚动，复制默认在鼠标释放时发生（`packages/tui/src/tui-alt-screen.ts:1347-1425`）。OSC 8 链接优先于普通点击：按下时记录链接，释放时如果指针没移动就调用 `openUrl`（`packages/tui/src/tui-alt-screen.ts:1358-1375`）。剪贴板优先用注入的 `copySelection`，没有时才退回 OSC 52；注释明确说明 OSC 52 可能在 macOS Terminal.app 或未转发剪贴板的 tmux 中“显示复制成功但实际没复制”（`packages/tui/src/tui-alt-screen.ts:1495-1512`）。

焦点模型是单焦点：`focusedComponent` 只有一个。覆盖层用栈管理，每个 entry 记录 `preFocus` 和 `focusOrder`；`showOverlay()` 默认把焦点给覆盖层，`hide()` 恢复 `preFocus` 或最上层可见覆盖层（`packages/tui/src/tui.ts:853-966`）。`nonCapturing` 覆盖层不抢焦点；`visible()` 返回 false 时，输入处理会临时把焦点转走。覆盖层的嵌套控件点击时，焦点仍归属覆盖层容器而不是内部组件，避免内部组件被移除后焦点悬空（`packages/tui/src/tui.ts:88-111`、`packages/tui/src/tui.ts:985-994`）。

## 文本宽度、颜色与 Markdown

### 宽度

终端列宽不是 `string.length`。`visibleWidth()` 是唯一的宽度函数（`packages/tui/src/utils.ts:326-386`）：

- 纯可打印 ASCII + ANSI 走快速路径，不跑 grapheme 分割。主题变化后的重渲染因此不必对每行重新分段。
- 其他字符串先用 `Intl.Segmenter` 按 grapheme cluster 切分，再逐个计算宽度。
- tab 按 3 列计算；这是 pi 内部统一约定，渲染输出时也会把 tab 展开成 3 个空格，避免终端自己的 tab stop 造成换行错位（`packages/tui/src/utils.ts:255`、`packages/tui/src/utils.ts:528-550`）。
- emoji 用 RGI Emoji 正则判定为 2 列；区域指示符（国旗的两半）也保守地按 2 列算，避免流式输出时终端自动换行漂移（`packages/tui/src/utils.ts:264-292`）。
- 其余字符用 `get-east-asian-width` 的 East Asian Width；组合字符、零宽字符、终端间距标记会修正到 0 或更多列（`packages/tui/src/utils.ts:294-321`）。
- 结果缓存在 512 项的 `widthCache` 中，超出后按插入顺序淘汰最旧项（`packages/tui/src/utils.ts:51`、`packages/tui/src/utils.ts:376-383`）。

为什么必须集中：一行的宽度会同时影响换行、截断、覆盖层合成、鼠标列命中、文本选择、滚动条位置和越界守卫。任何一处用了 `length`，上面所有坐标都会逐步漂移，而终端的自动换行会把漂移放大成整屏错位。

### 换行与截断

`wrapTextWithAnsi()` 先按换行符切段，再对每段做 token 化换行（`packages/tui/src/utils.ts:1037-1060`）。`wrapSingleLine()` 的关键点：

- 优先在空白处断行，去掉行尾空白；如果被丢弃的空白后面跟着 ANSI 关闭码，会把这些码保留在上一行，避免样式泄漏到下一行（`packages/tui/src/utils.ts:1108-1136`）。
- 单个 token 比整行还宽时，交给 `breakLongWord()` 按 grapheme 切开（`packages/tui/src/utils.ts:1171-1238`）。
- `AnsiCodeTracker` 跟踪当前激活的 SGR 和 OSC 8 链接；换行后在新行开头重新打开，在行尾按需关闭下划线/链接等会被终端跨行继承的状态（`packages/tui/src/utils.ts:679-902`）。

`truncateToWidth()` 是截断入口：保留 ANSI，按 grapheme 截断，默认加 `...`，可选补齐到精确宽度（`packages/tui/src/utils.ts:1270-1303`）。`sliceByColumn()` 用于按可见列切片，覆盖层合成、搜索高亮、文本选择都依赖它（`packages/tui/src/utils.ts:1412-1414`）。

组件在两个策略里选一个：`Text` / `Markdown` 选择换行，`TruncatedText` 选择单行截断。选择权必须留给组件，因为“在哪里断开”是语义问题：代码块不能在任意列断，表格要按列宽断，编辑器要保证光标所在的 grapheme 不被拆开。

### 颜色与终端能力

`terminal-image.ts` 的 `detectCapabilities()` 通过环境变量识别终端：`TERM_PROGRAM`、`TERM`、`COLORTERM`、`KITTY_WINDOW_ID`、`WEZTERM_PANE`、`ITERM_SESSION_ID`、`WT_SESSION` 等（`packages/tui/src/terminal-image.ts:71-155`）。tmux 下图片能力被关闭，因为图片协议在 tmux 中不可靠；OSC 8 链接是否可用则通过 `tmux display-message -p '#{client_termfeatures}'` 探测，250ms 超时，失败就按不支持处理（`packages/tui/src/terminal-image.ts:55-88`）。环境变量 `PI_IMAGE_PROTOCOL`、`PI_TRUE_COLOR`、`PI_HYPERLINKS` 可以覆盖探测结果（`packages/tui/src/terminal-image.ts:161-180`）。

颜色模式只有两种：`truecolor` 和 `256color`，由 `getTerminalColorMode()` 根据 `trueColor` 能力返回（`packages/tui/src/terminal-image.ts:193-195`）。`colors.ts` 的 `colorAnsi()` 对索引色直接输出 `38;5;N` / `48;5;N`，对 RGB/OKLCH 颜色在 truecolor 下输出 `38;2;r;g;b`，否则用 `rgbToAnsi256()` 映射到 256 色立方体或灰阶（`packages/tui/src/colors.ts:279-307`）。代码里没有 16 色分支，也没有“终端只支持 16 色时降级到 ANSI 基本色”的逻辑。任务描述中的 `truecolor/256/16` 与源码不符；1.6.1 的实际能力模型是 truecolor 或 256color，16 色索引只作为索引色原样透传。

终端主题色通过 OSC 查询：一次发送 OSC 10（前景）、OSC 11（背景）、OSC 4（0..15 调色板）和一个 DA1 哨兵，DA1 回复表示“后面的颜色回复都到齐了”，超时则用已收到的部分（`packages/tui/src/tui.ts:173-185`、`packages/tui/src/tui.ts:1655-1676`）。回复解析支持 `#rrggbb`、`#rrrrggggbbbb` 和 `rgb:...` 三种形式（`packages/tui/src/terminal-colors.ts:48-83`）。明暗主题还可以通过 `CSI ?2031h` 订阅终端上报（`packages/tui/src/tui.ts:1089-1097`、`packages/tui/src/terminal-colors.ts:85-91`）。

### OKLab / OKHSL 与混色

`oklab.ts` 是 Björn Ottosson 参考实现的移植（`packages/tui/src/oklab.ts:1-15`）。它提供：

- sRGB ↔ Oklab 的矩阵转换和传递函数（`packages/tui/src/oklab.ts:84-101`）。
- OKHSL ↔ Oklab 的 lightness 映射（`packages/tui/src/oklab.ts:72-75`）。
- `maxSaturation()` / `cusp()` / `maxChroma()`：用多项式拟合加 Halley 迭代求 sRGB 色域边界（`packages/tui/src/oklab.ts:110-151`）。
- `okhslToRgb()` / `rgbToOkhsl()`：OKHSL 的饱和度相对于该色相和亮度下 sRGB 色域的最大值，因此同样饱和度在不同色相下观感更一致（`packages/tui/src/oklab.ts:187-233`）。

`colors.ts` 在此之上实现 `mixColors()`。默认在 OKLCH 空间插值，色相走最短弧；无彩色（chroma 接近 0）时借用另一端的色相，避免灰色把彩色拉向错误方向（`packages/tui/src/colors.ts:241-257`）。OKLCH 超出 sRGB 时，`oklchToRgb()` 固定色相、二分降低 chroma，直到落回色域；20 次迭代后仍不满足就退回无彩色（`packages/tui/src/colors.ts:190-216`）。这比直接对 RGB 做线性插值更符合视觉预期，代价是每次混色要做若干次矩阵运算。

`styleTextWithAnsi()` 生成成对的开启/关闭序列：颜色、粗体/暗色、斜体、下划线、反色、删除线各自有对应的关闭码，且关闭顺序与开启顺序相反（`packages/tui/src/colors.ts:330-366`）。主题可以把每个 token 的转义序列预计算一次，渲染时只做查找和拼接（`packages/coding-agent/src/modes/interactive/theme/theme.ts:190-192`）。

### Markdown

`Markdown` 组件用 `marked` 解析，再自己把 token 渲染成带 ANSI 的行（`packages/tui/src/components/markdown.ts:235-242`）。它在默认解析器上加了几个扩展：

- `MarkdownTokenizer`：裸 URL 遇到 CJK 标点就停止，避免把后面的中文句子吞进链接（`packages/tui/src/components/markdown.ts:10-19`）。
- 严格删除线：`~~` 内不能以空格开头/结尾（`packages/tui/src/components/markdown.ts:8`、`packages/tui/src/components/markdown.ts:21-34`）。
- LaTeX 行内/块级扩展，支持 `$...$`、`$$...$$`、`\(...\)`、`\[...\]`，并把流式输出中尚未闭合的公式标记为 `pending`（`packages/tui/src/components/markdown.ts:157-178`、`packages/tui/src/components/markdown.ts:59-155`）。
- `marked-cjk-friendly` 的 `emStrong` tokenizer，处理中文加粗/斜体边界（`packages/tui/src/components/markdown.ts:239-242`）。

渲染分两步：`renderToken()` 处理块级 token，`renderInlineTokens()` 处理行内 token（`packages/tui/src/components/markdown.ts:572-777`、`packages/tui/src/components/markdown.ts:779-896`）。

- 标题：`#` 前缀 + 主题样式；一级标题叠加粗体和下划线。
- 段落：行内渲染后交给 `wrapTextWithAnsi()`，再补左右 padding 和背景。
- 列表：递归渲染，第一行用 marker，续行用等宽空格对齐；有序列表默认重新编号，可用 `preserveOrderedListMarkers` 保留原文（`packages/tui/src/components/markdown.ts:911-961`）。
- 引用：递归渲染子 token，每行加 `│ ` 边框；宽度小于 3 时省略边框，避免嵌套引用的重排成本指数增长（`packages/tui/src/components/markdown.ts:683-748`）。
- 代码块：围栏行 + 可选 `highlightCode()` 高亮 + 缩进；高亮结果按“语言 + 源码”缓存，宽度变化不必重新高亮（`packages/tui/src/components/markdown.ts:642-667`）。
- 表格：先算每列自然宽度和最长单词宽度，再在可用宽度内收缩；列宽到 1 仍放不下时退回原始 Markdown 文本（`packages/tui/src/components/markdown.ts:997-1169`）。单元格用 `wrapTextWithAnsi()` 换行，保证 ANSI 和长 token 与正文一致。
- 链接：有 OSC 8 能力时输出可点击链接，否则输出 `text (url)`；`mailto:` 比较时去掉前缀（`packages/tui/src/components/markdown.ts:842-861`）。

性能上，`Markdown` 做了三层缓存：

1. token 树按源码缓存，放在 `WeakRef` 里。token 树大小约为源码的十倍，长转录的每个消息都保留一个 Markdown 组件，强引用会显著增加内存（`packages/tui/src/components/markdown.ts:323-337`）。
2. 顶层块按 `token.raw` 缓存渲染结果；流式输出时通常只有最后一个块变化，前面的块直接复用（`packages/tui/src/components/markdown.ts:409-426`）。
3. 高亮结果再按“语言 + 代码”缓存，宽度变化只重新换行，不重新跑语法高亮（`packages/tui/src/components/markdown.ts:645-651`）。

失效条件各不相同：token 缓存按源码，块缓存按宽度和相邻 token 类型，高亮缓存按语言和源码；`invalidate()` 会清空后两层。它们解释了一个反直觉的现象：同一段 Markdown 在终端宽度不变时，重复渲染几乎只花合成时间；宽度一变，所有块的换行缓存都失效，必须重新排版。

## 编辑器与交互组件

### Editor 的状态与布局

`Editor` 是一个 2,501 行的组件，文本状态只有三样：`lines`、`cursorLine`、`cursorCol`（`packages/tui/src/components/editor.ts:219-223`、`packages/tui/src/components/editor.ts:297-302`）。它不维护“视觉行”数组，每次 `render()` 调用 `layoutText()` 把逻辑行按宽度拆成视觉行，并记录光标落在哪一段（`packages/tui/src/components/editor.ts:527-637`、`packages/tui/src/components/editor.ts:973-1060`）。

可见行数取终端高度的 30%，最少 5 行；`scrollOffset` 根据光标位置滚动，上下边框在内容被截断时显示 `↑ N more` / `↓ N more`（`packages/tui/src/components/editor.ts:542-570`、`packages/tui/src/components/editor.ts:279-295`）。编辑器只渲染光标附近的可见段，长输入不会每帧重排全部内容。

鼠标点击通过 `buildVisualLineMap()` 把视觉行反解成逻辑行和列，再把列坐标换算成 grapheme 索引（`packages/tui/src/components/editor.ts:639-700`、`packages/tui/src/components/editor.ts:1811-1868`）。它把 press/drag/release 留给渲染器的文本选择，只在合成 click 时定位光标。

### 输入分派

`handleInput()` 是一个显式的优先级链（`packages/tui/src/components/editor.ts:702-971`）：

1. 字符跳转模式（`jumpMode`）等待下一个字符。
2. bracketed paste 缓冲。
3. Ctrl+C 直接返回，交给上层。
4. 撤销。
5. 自动补全打开时，方向键/翻页交给 `SelectList`，Tab 应用，Enter 应用或提交。
6. Tab 触发补全。
7. 删除、kill ring、历史、光标移动、换行、提交、上下方向键/历史、翻页、跳转、Shift+Space。
8. `decodePrintableKey()` 或原始可打印字符插入。

这个顺序有实际后果。例如自动补全菜单打开时，上下键不再移动编辑器光标；`Ctrl+J` 和 `Shift+Enter` 都绑定到 `tui.input.newLine`，所以都不会提交。编辑器还保留了反斜杠续行的兜底：在不支持 Shift+Enter 的终端里，行尾输入 `\` 再按 Enter 会删除反斜杠并插入换行（`packages/tui/src/components/editor.ts:866-898`）。

### 撤销、kill ring 与 word navigation

`UndoStack` 是通用栈，`push()` 用 `structuredClone()` 深拷贝快照，`pop()` 直接返回已脱离的状态（`packages/tui/src/undo-stack.ts:7-28`）。编辑器在每个修改动作前调用 `pushUndoSnapshot()`，保存 `{ state, pastes, pasteCounter }`；撤销时恢复三者（`packages/tui/src/components/editor.ts:2091-2107`）。

连续输入会合并成一个撤销单元：只有空白字符或上一个动作不是 `"type-word"` 时才压栈，连续单词字符共享同一个快照（`packages/tui/src/components/editor.ts:1176-1189`）。这是 fish 风格的行为，避免每敲一个字母就产生一个撤销步骤。

`KillRing` 是字符串数组，`push()` 支持 `accumulate` 与 `prepend`：连续向后删除把新文本 prepend 到上一项，连续向前删除 append（`packages/tui/src/kill-ring.ts:8-41`）。编辑器用 `lastAction` 区分 kill/yank/type-word，只有上一次也是 kill 时才累积（`packages/tui/src/components/editor.ts:1600-1611`）。`yank()` 插入最近一项，`yankPop()` 只在紧接着 yank 时可用，替换上一次插入的内容并轮转 ring（`packages/tui/src/components/editor.ts:1973-2005`）。

按词移动是纯函数：`findWordBackward()` / `findWordForward()` 接收文本和光标位置，返回新位置，不修改任何状态（`packages/tui/src/word-navigation.ts:22-117`）。实现基于 `Intl.Segmenter` 的 word 分割，跳过空白，区分为 word-like、标点和原子片段（粘贴标记）。把导航逻辑抽成纯函数的好处是它可以被 `Input` 和自定义编辑器复用，也便于单独测试。

### 自动补全

`AutocompleteProvider` 是异步接口：给定 `lines`、光标行/列和 `AbortSignal`，返回候选和替换前缀（`packages/tui/src/autocomplete.ts:268-298`）。`CombinedAutocompleteProvider` 按顺序尝试 `@` 文件补全、斜杠命令、命令参数、普通路径补全（`packages/tui/src/autocomplete.ts:300-410`）。文件名匹配用 `fuzzyFilter()`，按连续匹配、词边界、间隔罚分排序（`packages/tui/src/fuzzy.ts:12-98`）。

编辑器的补全请求有几个并发保护（`packages/tui/src/components/editor.ts:2267-2320`）：

- `autocompleteStartToken` 每次请求递增，旧请求返回时直接丢弃。
- 请求串行化在一个 Promise 链上，避免两个 provider 同时改状态。
- 每次请求新建 `AbortController`，取消或新请求时 abort 上一个。
- 普通输入可能延迟 20ms（`ATTACHMENT_AUTOCOMPLETE_DEBOUNCE_MS`），Tab/强制补全不延迟（`packages/tui/src/components/editor.ts:253`、`packages/tui/src/components/editor.ts:2334-2342`）。
- 应用补全时先压撤销快照，再调用 `provider.applyCompletion()`，并触发 `onChange`（`packages/tui/src/components/editor.ts:2216-2238`）。

`Editor` 实现了 `EditorComponent` 接口，但 coding-agent 的扩展可以替换成自定义编辑器（vim/emacs 模式等）。接口要求 `getText`、`setText`、`handleInput`、`onSubmit`、`onChange`，其余能力（历史、补全、光标插入、边框颜色）都是可选的（`packages/tui/src/editor-component.ts:11-73`）。这是“机制与策略分离”的一个具体例子：TUI 提供可组合的默认编辑器，应用可以不使用它。

### 与输入管线的协作

编辑器不直接读 stdin。它只实现 `handleInput(data)`，由 TUI 在焦点状态下调用。它也不自己请求渲染；`insertCharacter()` 等修改状态后触发 `onChange`，应用据此调用 `tui.requestRender()`。粘贴的切分在 `StdinBuffer` 和编辑器之间分两层：前者保证一次粘贴作为完整事件到达，后者决定是直接插入还是转成 paste marker。

`Input` 是单行版本：同样的 paste 缓冲、撤销栈、kill ring、word navigation，但额外维护水平滚动起点，值超过宽度时只显示光标附近的一段（`packages/tui/src/components/input.ts:32-160`）。

## 图像、原生模块与降级

### 能力探测与协议编码

图片能力在 `TerminalCapabilities` 里是一个三态：`"kitty" | "iterm2" | null`（`packages/tui/src/terminal-image.ts:8-14`）。探测逻辑集中在 `detectCapabilities()`，并按环境变量覆盖（`PI_IMAGE_PROTOCOL` 等）。默认情况很保守：未知终端返回 `images: null, trueColor: COLORTERM 提示, hyperlinks: false`，因为 OSC 8 在不支持它的终端里会静默吞掉 URL，导致用户看不到链接地址（`packages/tui/src/terminal-image.ts:150-155`）。

Kitty 协议编码在 `encodeKitty()`：

- 参数 `a=T,f=100,q=2`：传输并显示、PNG 格式、安静模式。
- `C=1` 关闭 Kitty 的默认光标移动，由 TUI 自己管理光标。
- `c=` / `r=` 指定列数/行数，`i=` 指定图片 ID。
- base64 数据按 4096 字符分块，用 `m=1` / `m=0` 标记是否还有后续块（`packages/tui/src/terminal-image.ts:290-334`）。

iTerm2 协议用 OSC 1337：`inline=1`、`size=` 原始字节数、`width=` 列数、`height=auto`，可选 `name=`（base64）和 `preserveAspectRatio=0`（`packages/tui/src/terminal-image.ts:357-383`）。

### Image 组件

`Image` 组件在构造时解析图片尺寸，支持 PNG、JPEG、GIF、WebP 的头部解析（`packages/tui/src/terminal-image.ts:602-741`）。渲染时按终端单元格尺寸计算最大行列数，默认最大宽度 60 列，最大高度由宽高比和单元格宽高比推出（`packages/tui/src/components/image.ts:93-101`）。Kitty 只接受 PNG，所以非 PNG 图片会通过注入的 `ImageTranscoder` 转换；转换结果有 32 项的 LRU 缓存，失败不缓存，允许后续换个 transcoder 重试（`packages/tui/src/components/image.ts:20-41`、`packages/tui/src/components/image.ts:104-111`）。

Kitty 路径返回一行图片序列加若干空行，空行数量等于图片占用的行数，让 TUI 的布局和光标计算把图片当成多行内容（`packages/tui/src/components/image.ts:131-139`）。iTerm2 路径把图片放在最后一行，前面用光标上移序列抵消，避免 TUI 的相对光标账目被图片打乱（`packages/tui/src/components/image.ts:140-152`）。这两种顺序差异来自两个协议不同的光标语义，不能互换。

### 主屏与副屏的图片处理

主屏维护上一帧的 Kitty 图片 ID 集合，重绘或删除行时按 ID 删除图片；多行图片会扩展变化区间，确保图片锚点和它覆盖的行一起重画（`packages/tui/src/tui-main-screen.ts:181-248`）。Kitty 图片的 `r=` 行数用于预留屏幕行，预清除如果会导致滚动，就退回全量重绘（`packages/tui/src/tui-main-screen.ts:498-519`）。

副屏缓存已上传的 Kitty 图片，键是图片 ID，值是传输代次、传输字节数和估算解码字节数。当图片滚出视口时，缓存最多保留 16 张、32 MiB 传输数据、64 MiB 解码数据；超限按插入顺序逐出并发送删除序列（`packages/tui/src/tui-alt-screen.ts:78-80`、`packages/tui/src/tui-alt-screen.ts:455-503`）。这让滚动回看不需要重新传输图片，同时给内存设了上限。

副屏在 `beforeTerminalStart()` 里对 iTerm2 做了一个特殊降级：保存能力，把 `images` 临时设为 null，并失效所有组件（`packages/tui/src/tui-alt-screen.ts:366-370`）。也就是说 iTerm2 图片只在主屏渲染，副屏不尝试。退出时恢复能力（`packages/tui/src/tui-alt-screen.ts:434-437`）。

### 单元格尺寸

图片行列换算需要知道一个单元格有多少像素。TUI 在 `start()` 时如果检测到图片能力，就发送 `CSI 16 t` 查询单元格像素尺寸（`packages/tui/src/tui.ts:1116-1124`）。终端回复 `CSI 6 ; height ; width t`，TUI 用 `setCellDimensions()` 更新全局尺寸并失效所有组件，让图片按真实比例重排（`packages/tui/src/tui.ts:1349-1367`、`packages/tui/src/terminal-image.ts:39-48`）。默认值是 9×18 像素，只是合理猜测，不是所有终端都会回复。

### 原生模块与降级

原生模块只用于终端库做不到或做不好的平台能力：macOS/Windows 的修饰键状态、剪贴板、Windows 的虚拟终端输入。加载逻辑在 `native-platform.ts`：

- 只支持 x64/arm64；按 `native/<platform>/prebuilds/<platform>-<arch>/<platform>-platform.node` 查找（`packages/tui/src/native-platform.ts:28-38`）。
- 候选路径依次是：解析到的 `@earendil-works/pi-tui` 包目录、模块自身目录、`dist` 目录、可执行文件目录；去重后逐个 `require`（`packages/tui/src/native-module-path.ts:14-30`）。这样源码运行、npm 安装和独立二进制都能找到同一份 `.node`。
- 加载结果按路径缓存，失败也缓存为 `undefined`，不会每次按键都重试（`packages/tui/src/native-platform.ts:25-52`）。
- `getNativePlatformHelper()` 只对 darwin/win32 返回 helper；Linux 剪贴板走 `getNativeClipboard()`，要求 `DISPLAY` 存在，加载 `linux-platform-x11.node`（`packages/tui/src/native-platform.ts:55-65`）。

所有调用点都允许 helper 不存在：`isNativeModifierPressed()` 返回 `false`（`packages/tui/src/native-modifiers.ts:5-13`）；Windows 的 `enableVirtualTerminalInput()` 用 try/catch 包住，失败只影响 Shift+Tab 的区分能力（`packages/tui/src/terminal.ts:434-441`）；剪贴板 helper 不存在时，副屏退回 OSC 52 或注入的 `copySelection`。原生模块是增强，不是运行前提。

## 性能与设计权衡

### 节流、合并与缓存

渲染性能由四层构成：

1. 调度层：16ms 最小间隔合并高频请求；键盘输入走 immediate 路径（`packages/tui/src/tui.ts:617`、`packages/tui/src/tui.ts:1169-1185`）。
2. 组件层：每个组件按内容 + 宽度缓存自己的输出。`Text`、`Box`、`Markdown`、`Image`、`Editor` 都有各自的缓存键。
3. 容器层：`renderChildLines()` 用数组身份复用未变化的子树（`packages/tui/src/tui.ts:393-413`）。
4. 布局层：全屏模式的 `renderCache` 以组件和宽度为键；只滚动时复用上一帧的组件输出（`packages/tui/src/layout.ts:75-88`、`packages/tui/src/layout.ts:390-397`）。

第 3 层是长转录的关键。没有它，每一帧都会把每个子组件的行数组复制到父容器，嵌套越深成本越高；有了它，未变化的子树在每一层都是同一个数组引用，父容器只需要比较引用。

### 全量重绘的代价

主屏全量重绘会清屏、清 scrollback，并重写全部文档行；副屏全量重绘会清屏并重写整屏。两者都是 O(内容行数) 的终端写入，而不是 O(视口)。触发条件尽量收窄：只有在宽度/高度变化、第一帧、变化行滚出视口、`clearOnShrink` 等无法增量修正的情况下才发生。`fullRedraws` 计数器暴露了发生次数，便于测试和诊断（`packages/tui/src/tui.ts:686-688`）。

主屏的高度变化会清 scrollback，这一点值得单独说明。终端高度变化会改变可见视口与文档行的对应关系，主屏无法可靠地把旧行重新映射到新视口，所以选择整屏重绘。Termux 被排除，因为软键盘弹出会频繁改高度，每次重绘都会把整段历史重新写一遍（`packages/tui/src/tui-main-screen.ts:349-356`）。如果应用不能接受 scrollback 被清，应该使用副屏，或在 Termux 场景下避免频繁改高度。

### 终端尺寸变化

`ProcessTerminal` 监听 `process.stdout` 的 `resize` 事件并触发 `requestRender()`（`packages/tui/src/terminal.ts:222-223`）。`ProcessTerminal.start()` 还会发送 `SIGWINCH` 给自己，刷新暂停/恢复后可能已经过期的 `columns`/`rows`（`packages/tui/src/terminal.ts:54-61`、`packages/tui/src/terminal.ts:225-227`）。主屏按宽高变化走全量重绘；副屏重新执行布局，`ScrollView.updateLayout()` 会重新钳制 `scrollTop`，并在 `followEnd` 模式下把视口贴到新的末尾（`packages/tui/src/components/scroll-view.ts:189-201`）。

### 退出恢复

正常退出走 `TuiBase.stop()`：取消定时器、关闭主题订阅、调用 `beforeTerminalStop`、显示光标、`terminal.stop()`、调用 `afterTerminalStop`（`packages/tui/src/tui.ts:1126-1141`）。`ProcessTerminal.stop()` 负责关闭 bracketed paste、弹出 Kitty 键盘协议（`\x1b[<u`）、关闭 `modifyOtherKeys`、销毁 `StdinBuffer`、移除监听、暂停 stdin、恢复 raw mode（`packages/tui/src/terminal.ts:481-533`）。

副屏的恢复分两步：`beforeTerminalStop()` 先删除 Kitty 图片、关鼠标、开自动换行；`afterTerminalStop()` 退出 1049 副屏，并把最终文档重新打印到主屏。主屏的 `beforeTerminalStop()` 只把光标移到内容末尾并换行。

如果进程直接 `process.exit()`，`stop()` 不会执行。`TuiBase` 因此注册了 `process.on("exit")`，通过 `terminal.restoreOnExit()` 同步写入最少必要的恢复序列：关闭主题上报、显示光标、关闭 paste、弹出 Kitty 协议、关闭 `modifyOtherKeys`，副屏再补上退出 1049（`packages/tui/src/tui.ts:663-684`、`packages/tui/src/terminal.ts:535-548`）。硬杀（SIGKILL）和原生崩溃不执行 JavaScript，无法覆盖，这是所有终端 UI 的共同限制。

SIGTSTP（Ctrl+Z）单独处理：TUI 在 `start()` 到 `stop()` 期间注册处理器，暂停前由应用负责恢复终端；监听器在 `stop()` 时移除，避免外部编辑器等子进程继承后无法被正常挂起（`packages/tui/src/tui.ts:1099-1114`）。

### 测试策略

测试使用 Node 内置的 `node:test`，入口是 `node --test test/*.test.ts`（`packages/tui/package.json:13`）。核心测试工具是 `VirtualTerminal`：它实现 `Terminal` 接口，内部用 `@xterm/headless` 做真实终端模拟，因此断言可以读取屏幕单元格、滚动缓冲、光标位置，而不只是比较转义字符串（`packages/tui/test/virtual-terminal.ts:11-137`）。

典型测试方式：

- `RecordingTerminal` 记录 `write`、`start`、`stop` 事件，用来验证同步输出的包裹和恢复序列（`packages/tui/test/tui-alt-screen.test.ts:48-65`）。
- 计数组件的 `renderCount`，验证键盘输入不会等待节流帧（`packages/tui/test/tui-render.test.ts:119`）。
- 直接读 xterm 的 cell 属性（如斜体）验证 ANSI 样式最终落到哪个单元格（`packages/tui/test/tui-render.test.ts:109-117`）。
- 能力探测通过 `setCapabilities()` / `resetCapabilitiesCache()` 在测试中切换 Kitty/iTerm2/无图模式，不依赖运行环境。

还有两个基准脚本，不作为测试运行：`render-churn-bench.ts` 用 V8 采样堆分析器测重复帧的分配量，`alt-screen-large-transcript-bench.ts` 用 2,500 个 Markdown 组件测滚动、流式更新和宽度变化（`packages/tui/test/render-churn-bench.ts:1-17`、`packages/tui/test/alt-screen-large-transcript-bench.ts:1-18`）。它们说明性能问题是通过可重复的基准定位的，而不是凭感觉优化。

可观测性方面：`PI_TUI_WRITE_LOG` 把原始输出写到文件（`packages/tui/src/terminal.ts:184-197`）；`PI_TUI_DEBUG=1` 把每帧的 `firstChanged`、`viewportTop`、新旧行写到 `/tmp/tui`；`PI_TUI_DEBUG_REDRAW=1` 记录每次全量重绘的原因（`packages/tui/src/tui-main-screen.ts:326-333`）。

### 为什么不用 React / Ink 式虚拟 DOM

从源码可以确认，pi-tui 没有虚拟 DOM、没有 diff 组件树、也没有 React 运行时。`Component` 只返回字符串行，`Container` 只拼接行，`invalidate()` 是手工失效，`renderChildLines()` 用数组身份判断子树是否变化（`packages/tui/src/tui.ts:124-155`、`packages/tui/src/tui.ts:393-413`）。这种设计的取舍：

- 优点：没有框架依赖和调度器；渲染结果就是最终要写终端的字节，ANSI、OSC 8、图片序列可以精确控制；每层缓存的成本可预测；组件可以用任意数据结构，不必适配 hooks 或生命周期。
- 代价：缓存和失效要手工管理。组件如果改了状态却不 `invalidate()`，或者返回了会被外部修改的数组，就会画错。文档因此反复强调“返回的行数组视为只读”“状态变化后失效并请求渲染”。
- 与 Ink 的差异：Ink 把 React 元素树映射到终端行，用 reconciler 计算更新；pi-tui 把“组件树”留给应用自己组合，TUI 只负责把当前输出和上一帧比较。对于以文本为主、更新频繁、需要精确控制 ANSI 的 coding agent，后者更直接；对于复杂布局和声明式 UI，前者更省心。pi-tui 选择了前者，并用全屏布局引擎补上复杂布局能力。

### 为什么组件自己负责换行

`render(width)` 的契约把换行责任放在组件内部，而不是让容器统一重排。原因在代码里能直接看到：

- 不同组件的换行语义不同。`Text` 按词换行，`Markdown` 的代码块按行、表格按列、列表按 marker 对齐，`Editor` 必须保证光标所在的 grapheme 不被拆开，`TruncatedText` 干脆不换行。容器如果拿到已经渲染好的行再统一重排，就必须理解这些语义，等于把每个组件的能力复制到容器里。
- 宽度只有在渲染时才知道。终端可以随时 resize，组件必须按当前宽度重新排版；把宽度传进 `render(width)` 是最直接的接口。缓存也以宽度为键（`packages/tui/src/components/text.ts:52-56`、`packages/tui/src/components/markdown.ts:373-380`）。
- 差量需要稳定的行身份。组件自己缓存行数组，容器才能用数组身份跳过未变化的子树；如果容器每帧重新包装行，身份复用就失效了（`packages/tui/src/tui.ts:388-406`）。
- 越界守卫需要组件配合。主屏只能检查最终行宽，无法替组件决定“截断还是换行”；它用抛错把责任明确交回组件（`packages/tui/src/tui-main-screen.ts:546-554`）。

代价是每个自定义组件都必须正确使用 `visibleWidth()` / `truncateToWidth()` / `wrapTextWithAnsi()`。TUI 通过集中工具、文档和运行时守卫降低这个代价，但不能完全消除。

## 代码地图

| 文件 | 行数 | 职责 |
| --- | ---: | --- |
| `packages/tui/src/tui.ts` | 1,678 | `TUI` 接口、`TuiBase`、组件契约、焦点、覆盖层、调度、终端颜色查询 |
| `packages/tui/src/tui-main-screen.ts` | 666 | 主屏差量渲染、相对光标、scrollback 处理、有界写入 |
| `packages/tui/src/tui-alt-screen.ts` | 1,815 | 副屏视口、布局、鼠标、选择、搜索、滚动条、flash |
| `packages/tui/src/layout.ts` | 472 | 全屏布局测量、绘制、裁剪、滚动条几何、命中测试 |
| `packages/tui/src/layout-node.ts` | 51 | `LAYOUT_NODE` 符号与 `vstack`/`hstack`/`scroll` 节点 |
| `packages/tui/src/terminal.ts` | 639 | raw mode、Kitty 键盘协商、`StdinBuffer` 接线、恢复序列 |
| `packages/tui/src/stdin-buffer.ts` | 490 | 输入分片、序列切分、bracketed paste、超时恢复 |
| `packages/tui/src/keys.ts` | 1,511 | Kitty/`modifyOtherKeys`/传统序列解析与匹配 |
| `packages/tui/src/keybindings.ts` | 339 | 默认键位、用户覆盖、冲突检测 |
| `packages/tui/src/terminal-image.ts` | 845 | 能力探测、Kitty/iTerm2 编码、图片尺寸与行数 |
| `packages/tui/src/terminal-colors.ts` | 91 | OSC 颜色回复与明暗主题上报解析 |
| `packages/tui/src/oklab.ts` | 233 | Oklab/OKHSL ↔ sRGB 转换与色域边界 |
| `packages/tui/src/colors.ts` | 367 | 颜色模型、ANSI 输出、OKLCH 混色、文本样式 |
| `packages/tui/src/components/markdown.ts` | 1,170 | Markdown 解析、块级缓存、表格/列表/代码块渲染 |
| `packages/tui/src/components/editor.ts` | 2,501 | 多行编辑器、撤销、kill ring、补全、粘贴 |
| `packages/tui/src/components/input.ts` | 501 | 单行输入、水平滚动、粘贴 |
| `packages/tui/src/components/scroll-view.ts` | 224 | 视口状态、follow-end、滚动条显隐 |
| `packages/tui/src/components/stack.ts` | 154 | 栈布局节点与 grow/shrink 分配 |
| `packages/tui/src/autocomplete.ts` | 858 | 文件/命令/参数补全 provider |
| `packages/tui/src/native-platform.ts` | 65 | 原生 helper 加载与剪贴板入口 |

## 继续阅读

- [项目全景与分层](./architecture.md)：pi-tui 在 12 个包中的位置与依赖拓扑。
- [端到端生命周期](./lifecycle.md)：一次用户输入从 CLI 到 renderer 的完整路径。
- [coding-agent：CLI 与运行模式](./coding-agent.md)：interactive mode 如何选择 renderer、挂载组件树。
- [工具体系与提示词](./tools.md)：工具结果如何以 Markdown/组件形式进入终端。
