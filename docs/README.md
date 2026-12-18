# Loom 文档索引

`docs/` 下既有描述现状的参考文档，也有带日期的审计、验收和对齐记录。
带日期的文件（如 `*-2026-10-05.md`）是写作当时的快照，只记录当时的结论，不一定反映当前代码。
想了解现状，先从下面的参考文档读起；两者冲突时以源码和测试为准。

## 架构总览
- [agent-chain-current-architecture.md](agent-chain-current-architecture.md)：Agent 执行链路的当前架构（请求、上下文、预算、工具）
- [runtime-v2-durable-thread.md](runtime-v2-durable-thread.md)、[runtime-v2-execution.md](runtime-v2-execution.md)：持久线程与执行模型
- [app-server.md](app-server.md)：App Server 协议
- [react-desktop-architecture.md](react-desktop-architecture.md)：桌面端（Electron + React）

## Runtime 子系统
- 回合与完成：[turn-completion.md](turn-completion.md)、[turn-completion-lifecycle.md](turn-completion-lifecycle.md)、[task-convergence.md](task-convergence.md)、[durable-task-plans.md](durable-task-plans.md)
- 模型与传输：[model-providers.md](model-providers.md)、[model-protocol-contracts.md](model-protocol-contracts.md)、[provider-streaming.md](provider-streaming.md)、[model-transport-recovery.md](model-transport-recovery.md)
- 工具协议：[tool-response-protocol.md](tool-response-protocol.md)、[code-mode.md](code-mode.md)、[interactive-terminal.md](interactive-terminal.md)
- 记忆：[memory-v3.md](memory-v3.md)
- 沙箱：[windows-sandbox.md](windows-sandbox.md)
- MCP / 技能 / 插件 / 连接器：[mcp.md](mcp.md)、[mcp-management.md](mcp-management.md)、[skills.md](skills.md)、[plugins.md](plugins.md)、[connectors.md](connectors.md)
- 浏览器：[browser-runtime.md](browser-runtime.md)、[browser-extension-bridge.md](browser-extension-bridge.md)、[desktop-browser-cdp.md](desktop-browser-cdp.md)
- 电脑操作：[computer-use-v1.md](computer-use-v1.md)、[computer-ufo-sidecar.md](computer-ufo-sidecar.md)

## 服务与发布
- 服务：[account-service.md](account-service.md)、[loom-model-gateway.md](loom-model-gateway.md)、[loom-web-launch.md](loom-web-launch.md)、[opencode-server-agent.md](opencode-server-agent.md)
- 发布与更新：[host-runtime-release.md](host-runtime-release.md)、[incremental-release-channels.md](incremental-release-channels.md)、[ui-hot-updates.md](ui-hot-updates.md)、[windows-installation.md](windows-installation.md)、[windows-build-reliability.md](windows-build-reliability.md)

## 开发流程
- [development-feedback-loop.md](development-feedback-loop.md)、[project-git-workflow.md](project-git-workflow.md)

## 历史记录
`codex-*`（对齐 Codex 的过程记录）、`*-audit*`、`*-acceptance*`、`window0*-seal-marker.md`，以及所有带日期的文件，都是过程记录。保留它们是为了追溯，不作为现状参考。
