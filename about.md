# 关于本站

> 分析基线：pi 1.9.1 · commit 7cf495dd7。

这个站点把对 pi 仓库的源码分析组织成可导航的文档。它不是 `pi` 的官方文档，也不替代 `packages/coding-agent/docs/` 下的用户手册；两者回答的问题不同：

- 用户手册：怎么安装、怎么配置、某个命令有哪些参数。
- 本站：某个行为在源码里由谁实现、为什么这样设计、代价是什么、改它要动哪里。

## 内容结构

| 部分 | 页面 | 关心的问题 |
| --- | --- | --- |
| 总览 | [项目全景](./architecture.md)、[端到端生命周期](./lifecycle.md)、[代码地图](./code-map.md) | 包如何分层、一次请求怎么走、去哪里找代码 |
| 核心运行时 | [pi-ai](./pi-ai.md)、[pi-ai 协议适配层](./ai-protocols.md)、[pi-agent-core](./agent-core.md)、[coding-agent](./coding-agent.md) | 模型抽象、五大协议适配、Agent 循环、CLI 与四种模式 |
| 数据与界面 | [会话与压缩](./sessions.md)、[工具体系](./tools.md)、[pi-tui](./tui.md) | 会话树、上下文管理、工具边界、终端渲染 |
| 扩展与平台 | [扩展生态](./extensions.md)、[MCP/Codemode/env](./mcp-codemode.md)、[平台化运行时](./platform.md)、[Chord 底层引擎](./chord-internals.md)、[p4 产品层](./p4-app.md) | 扩展 API、skills、Pi 包、MCP、Codemode、env、Durable/Chord 与 p4 应用层 |

每篇文档的结构大致相同：定位与边界 → 核心抽象 → 关键流程（含图）→ 边界与失败路径 → 设计权衡 → 代码地图。代码引用格式为 `packages/<包>/src/<文件>.ts:行号`。

## 本地运行

站点是 [VitePress](https://vitepress.dev/) 1.6.4，位于本仓库根目录，独立于 pi 仓库的 workspace。

```bash
cd <path-to-pi-analysis>
npm install --ignore-scripts
npm run dev        # 开发服务器，默认 http://localhost:5173
npm run build      # 静态构建到 .vitepress/dist
npm run preview    # 预览构建产物
```

`npm install` 只需要一次。`docs/node_modules`、`.vitepress/cache`、`.vitepress/dist` 已在 `docs/.gitignore` 中忽略。

构建要求 Node.js 22.19 或更新版本；与 pi 的引擎要求一致。站点不依赖网络，构建时不抓取任何外部数据。

## 导航与搜索

- 左侧栏按“总览 / 核心运行时 / 扩展与平台”分组；每页右侧有本页目录。
- 顶部搜索使用 VitePress 本地索引，构建时生成，不依赖 Algolia 或外部服务。
- 主题跟随系统；也可用顶部按钮切换明暗。
- 文档之间的相对链接会在构建时校验；失效链接会让 `npm run build` 失败。

## 修订约定

1. 先改代码引用：函数改名、文件移动后，`file.ts:line` 必须同步。行号只对基线提交成立。
2. 结论要有源码依据；不要用 README 的宣传语替代实现说明。
3. 新增页面时同时更新 `.vitepress/config.mts` 的侧边栏，否则页面仍可访问但不会出现在导航里。
4. 图表用 ASCII（`text` 代码块）或内联 SVG；站点没有启用 Mermaid 插件，`mermaid` 代码块不会渲染成图。

## 许可

文档内容与 pi 仓库一致，采用 MIT License。引用的源码版权归其作者所有。
