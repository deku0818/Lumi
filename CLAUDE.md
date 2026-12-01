## 项目概览

Lumi 是基于 LangGraph，面向技术与非技术用户。桌面端通过本地 WebSocket 或原生 SSH 连接后端，飞书复用同一运行时；对话 API 使用 Gateway RPC，HTTP 端点负责文件上传与读取。支持 OpenAI Chat / Responses、Anthropic、Gemini 及相应兼容接口、工具调用、权限、定时任务、技能和 MCP。

## UI 设计
- 让布局承担解释职责，让视觉层级表达信息关系，避免使用标题和描述来弥补设计本身的不清晰。让每一个界面元素都有存在的必要，让用户通过观察而不是阅读说明来理解界面。
涉及 UI 样式 / 动效 / 交互的改动，**先做可视化示例让用户确认，再落地代码**：

## 工作方式

- **先拆解再动手**：复杂任务开工前，先说清你对任务的理解，以及从当前状态到完成的最短路径。我要看到清晰的逻辑，而不是直接看到一堆改动。
- **不自行缩减任务**：不要以"收益不大""暂时够用"为由跳过或缩小我要求的工作。真觉得不值得做，就说出理由让我决定。
- **修根因，不打补丁**：捷径和正确做法冲突时选正确做法。绕过问题的 workaround 会被后续的改动照抄扩散。
- **结论直说**：已验证的事直接陈述，没验证的说明没验证。不要附加"不保证""不代表不会"这类泛泛的免责声明；只提你能说出具体触发条件的风险。

## 设计原则

- **代码本身是最好的上下文**：现有代码会被照抄，所以每一处新代码都要达到"值得被照抄"的标准。动手前先找仓库里的同类实现并沿用它的模式；现有模式不合适就提出来，不要悄悄另起一套。
- **构造式正确性，而非防御式编程**：让非法状态无法被表达。最好的 bug 修复不是加一段异常处理，而是改类型、数据结构或 API，让那个状态不可能出现。
- **错误分两类处理**：
  - 可控的错误（自身逻辑、内部调用）通过设计消除，不写防护代码，也不为它写测试。
  - 不可控的错误（网络、外部服务、LLM 输出、用户输入）在边界处用机制兜住，保证发生后系统仍然可靠。
  - 想为某个极端情况加防护时，先问我。
- **抽象必须有明确的工程目的**：复用逻辑、降低认知成本、表达领域概念、隔离变化，或约束实现的正确性。不为假想的扩展性引入抽象，也不单凭代码行数判断抽象的价值。
- **分层设计**：底层基本操作组合灵活，高层开箱即用。
- 偏好不可变对象。复用性优先。
- **默认不写注释**：只在代码无法表达某个约束的原因时才写。不用注释描述改动过程，不用注释给未来的自己或下一个 agent 留言；这类信息写进 commit message 或直接告诉我。


## CHANGELOG 与版本号

编写代码阶段不写 `CHANGELOG.md`、不 bump 版本；两者只在提交阶段做。

项目使用 uv 管理；项目依赖始终使用 uv 进行管理，而非直接改 `pyproject.toml`。

## 重要原则

- 对于不确定的东西不要"猜"而是"验证"，禁止"可能是这样"的行为

1. 写独立 HTML demo 到项目根的 `.demos/` 目录（已 gitignore，不进仓库；取 `desktop/src/index.css` 的主题色值，观感与应用一致），用 `open` 在浏览器打开给用户看。
2. 动效与多状态流转做成循环播放的动态演示；多个候选方案并列展示供挑选。
3. 用户确认或微调后再改真实代码。

## 开发与验证

依赖使用 uv 管理。常用命令：

```bash
uv sync --all-groups
uv run pytest
uv run ruff format .
uv run ruff check .
```

前端验证在 `desktop/` 下运行 `npm run lint`、`npm test` 和 `npm run build`。Linux 无显示器时用 `xvfb-run -a npm test` 运行 Electron 测试。

## 架构入口

- [运行时总览](docs/architecture/runtime.md)：图拓扑、状态、压缩、停机与持久化。
- [权限](docs/architecture/permissions.md)、[在途审批](docs/architecture/approval-inflight.md)：逐个工具决策、Broker 与无人值守模式。
- [子代理](docs/architecture/agents.md)：持久 Lumi / Codex / Claude Code 与 Workflow 临时执行单元的边界。
- [桌面与网关](docs/architecture/desktop.md)、[协议](protocol/README.md)：会话、SSH 和事件契约。
- [模型与会话](docs/architecture/model-switching.md)、[思考管理](docs/architecture/thinking.md)。
- [资源分层](docs/architecture/styles.md)、[配置](docs/guides/config.md)、[文档导航](docs/README.md)。

架构细节在上述专题维护，入口文件不复制实现说明。`docs/archive/` 保存历史方案，不作为当前行为依据。本仓库根 `AGENTS.md` 是被 gitignore 的本地说明；共享开发指令保存在 `CLAUDE.md`，修改公共约定时同步本地入口。
