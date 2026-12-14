---
layout: home
titleTemplate: false

hero:
  name: Pi 实现解析
  text: 从终端到模型，拆解一个极简 agent harness
  tagline: 以 pi 1.9.1 源码为基线，逐层分析模型访问、Agent 循环、CLI、会话、工具、终端渲染与平台化运行时。
  image:
    src: /pi-mark.svg
    alt: Pi
  actions:
    - theme: brand
      text: 开始阅读
      link: /architecture
    - theme: alt
      text: 端到端流程
      link: /lifecycle

features:
  - icon: "◆"
    title: 分层拆解
    details: 十余篇专题覆盖 pi-ai、agent-core、coding-agent、会话、工具、TUI、扩展与 Durable/Chord，每篇只回答一层的问题。
  - icon: "⌁"
    title: 源码为证
    details: 关键结论都落到具体文件、函数与行号，标注分析基线，便于随代码演进对照复查。
  - icon: "▤"
    title: 链路与权衡
    details: 不只列 API：给出调用链、事件时序、状态机与失败路径，并说明设计代价。
  - icon: "↻"
    title: 可复现
    details: 全部文档与站点源码在仓库内，VitePress 本地构建，导航、搜索、目录均可用。
---

## 这是什么

这不是 Pi 的用户手册，而是一份**实现分析**。用户手册回答“怎么用”，这里回答“为什么这样写、一次请求到底经过了哪些代码、换一种设计会失去什么”。

文档按依赖层次组织，而不是按目录。你可以从头读，也可以直接跳到关心的层：

<div class="route-grid">
  <a class="route-card" href="./architecture">
    <div class="route-kicker">Start here</div>
    <h3>项目全景与分层</h3>
    <p>12 个包的职责、依赖拓扑、四组关键契约，以及 pi 为什么同时存在两套 Agent 运行时。</p>
  </a>
  <a class="route-card" href="./lifecycle">
    <div class="route-kicker">Trace</div>
    <h3>端到端生命周期</h3>
    <p>从进程启动、会话装配、提示词构造，到模型流、工具批次、事件扇出与落盘的一条完整路径。</p>
  </a>
  <a class="route-card" href="./agent-core">
    <div class="route-kicker">Runtime</div>
    <h3>核心运行时</h3>
    <p>pi-ai 的模型抽象、agent-core 的循环与并行工具调度、coding-agent 的启动与四种模式。</p>
  </a>
  <a class="route-card" href="./extensions">
    <div class="route-kicker">Platform</div>
    <h3>扩展与平台</h3>
    <p>扩展 API、skills、Pi 包、MCP、Codemode，以及 Durable/Chord 的持久化与对象运行时。</p>
  </a>
</div>

## 分析基线

| 项目 | 值 |
| --- | --- |
| 仓库 | `earendil-works/pi` |
| 版本 | `1.9.1` |
| 提交 | `7cf495dd7` |
| 源码规模 | 12 个公共包，约 27.9 万行 `src/**/*.ts` |
| 站点 | VitePress 1.6.4，本地搜索 |

代码引用格式为 `packages/<包>/src/<文件>.ts:行号`。行号只对上述提交成立；如果你在更新的代码上阅读，函数名与结构通常仍可对应，但数字需要重新核对。

## 推荐路线

1. **第一次接触**：读[全景](./architecture.md)与[生命周期](./lifecycle.md)，建立“输入 → 会话 → 循环 → 模型 → 工具 → 渲染”的主干。
2. **改内核**：按[pi-ai](./pi-ai.md) → [agent-core](./agent-core.md) → [coding-agent](./coding-agent.md) 的顺序读，先理解契约，再看实现。
3. **做扩展**：直接看[扩展生态](./extensions.md)与[工具体系](./tools.md)，再回到[会话](./sessions.md)理解扩展写入的内容如何持久化。
4. **做平台**：读[平台化运行时](./platform.md)，重点区分 `coding-agent` 的 JSONL 会话与 `durable` 的提交日志。

::: tip 关于“极简”
Pi 的内核确实小：Agent 循环不到一千行，内置工具只有八个。但“极简”不等于“简单”——策略被移到了扩展、会话层与宿主里，理解总复杂度并没有消失，只是换了位置。这也是本站在每篇里都标注“设计代价”的原因。
:::
