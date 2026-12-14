import { defineConfig } from "vitepress";

const configuredBase = process.env.PI_ANALYSIS_BASE ?? "/";
const base = configuredBase.endsWith("/") ? configuredBase : `${configuredBase}/`;

export default defineConfig({
	base,
	lang: "zh-CN",
	title: "Pi 实现解析",
	titleTemplate: ":title · Pi 实现解析",
	description: "从终端到模型：拆解 pi agent harness 的实现",
	cleanUrls: true,
	lastUpdated: true,
	head: [
		["link", { rel: "icon", type: "image/svg+xml", href: `${base}pi-mark.svg` }],
		["meta", { name: "theme-color", content: "#111111" }],
	],
	vite: {
		esbuild: {
			target: "es2022",
			tsconfigRaw: {
				compilerOptions: { target: "ES2022", useDefineForClassFields: true },
			},
		},
		optimizeDeps: {
			esbuildOptions: { target: "es2022" },
		},
		build: { target: "es2022", chunkSizeWarningLimit: 1500 },
	},
	themeConfig: {
		logo: "/pi-mark.svg",
		siteTitle: "Pi 实现解析",
		nav: [
			{ text: "总览", link: "/architecture" },
			{ text: "核心运行时", link: "/agent-core" },
			{ text: "扩展与平台", link: "/extensions" },
			{ text: "代码地图", link: "/code-map" },
		],
		sidebar: [
			{
				text: "总览",
				items: [
					{ text: "项目全景与分层", link: "/architecture" },
					{ text: "端到端生命周期", link: "/lifecycle" },
					{ text: "代码地图与术语", link: "/code-map" },
				],
			},
			{
				text: "核心运行时",
				items: [
					{ text: "pi-ai：统一模型访问层", link: "/pi-ai" },
					{ text: "pi-ai 协议适配层深挖", link: "/ai-protocols" },
					{ text: "pi-agent-core：Agent 运行时", link: "/agent-core" },
					{ text: "coding-agent：CLI 架构与运行模式", link: "/coding-agent" },
					{ text: "会话、持久化与压缩", link: "/sessions" },
					{ text: "工具体系与提示词", link: "/tools" },
					{ text: "pi-tui：终端渲染引擎", link: "/tui" },
				],
			},
			{
				text: "扩展与平台",
				items: [
					{ text: "扩展生态与 Pi 包", link: "/extensions" },
					{ text: "MCP、Codemode 与远程执行", link: "/mcp-codemode" },
					{ text: "平台化运行时：Durable 与 Chord", link: "/platform" },
					{ text: "Chord 底层引擎深挖", link: "/chord-internals" },
					{ text: "p4 产品层与桌面外壳", link: "/p4-app" },
				],
			},
			{
				text: "附录",
				items: [{ text: "关于本站与本地构建", link: "/about" }],
			},
		],
		outline: { level: [2, 3], label: "本页目录" },
		docFooter: { prev: "上一篇", next: "下一篇" },
		lastUpdated: {
			text: "最后更新于",
			formatOptions: { dateStyle: "medium", timeStyle: "short" },
		},
		search: {
			provider: "local",
			options: {
				translations: {
					button: { buttonText: "搜索", buttonAriaLabel: "搜索文档" },
					modal: {
						displayDetails: "显示详情",
						resetButtonTitle: "清除查询",
						backButtonTitle: "返回",
						noResultsText: "没有找到结果",
						footer: {
							selectText: "选择",
							selectKeyAriaLabel: "回车",
							navigateText: "切换",
							navigateUpKeyAriaLabel: "上箭头",
							navigateDownKeyAriaLabel: "下箭头",
							closeText: "关闭",
							closeKeyAriaLabel: "Esc",
						},
					},
				},
			},
		},
		socialLinks: [{ icon: "github", link: "https://github.com/earendil-works/pi" }],
		footer: {
			message: "基于 pi 1.9.1 源码（commit 7cf495dd7）的实现分析",
			copyright: "MIT License",
		},
	},
});
