"""LumiAgent 桥接层（中立层，供 desktop WS / IM 渠道 / cron 等前端复用）

直接调用 LumiAgent graph（不走 HTTP），将原始 LangGraph 事件封装为干净的
BridgeEvent 流，并处理子代理追踪、权限审批富化、中断残留修复等。

AgentBridge 保留流式 + 会话生命周期核心；folder（``bridge.folders``）与文件级
checkpoint 是它的子模块，供应商 CRUD 是无状态的模块级函数（``bridge/providers.py``）。
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncGenerator, Iterator
from contextlib import suppress
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

import httpx
import httpx2
from langchain_core.messages import (
    AIMessage,
    HumanMessage,
    RemoveMessage,
)
from langchain_core.runnables.config import RunnableConfig
from langgraph.errors import GraphBubbleUp, GraphDrained
from langgraph.runtime import RunControl
from langgraph.types import Command, Overwrite, StateSnapshot

from lumi.agents.core.broker import LUMI_APPROVAL_EVENT, ApprovalBroker
from lumi.agents.core.graph import LumiAgent, create_agent
from lumi.agents.core.hooks import build_config_hooks, set_run_config_hooks
from lumi.agents.core.inbox import LUMI_INJECT_EVENT, Inbox
from lumi.agents.core.meta_message import (
    CTX_DIGEST_KEY,
    declared_file_paths,
    declared_items,
    extract_text_content,
    extract_thinking_content,
    history_message_ids,
    strip_ctx_digest,
    strip_injected_prefix,
    synthetic_human_message,
)
from lumi.agents.core.node_helpers.messages import (
    dangling_tool_calls,
    inject_text_into_message,
)
from lumi.agents.core.nodes import (
    LUMI_MODEL_RETRY_EVENT,
    OutputLimitError,
    build_reject_messages,
)
from lumi.agents.core.run_control import (
    register,
    unregister,
    with_run_control,
)
from lumi.agents.core.state import LumiAgentContext
from lumi.agents.core.stream_events import tool_event_args, tool_event_call_id
from lumi.agents.runtime.bg_tasks import (
    SUBAGENT_SPAWNING_TOOLS,
    compose_notification_hint,
    current_thread_id,
    get_task_registry,
)
from lumi.agents.runtime.shell_session import get_shell_session_manager
from lumi.agents.runtime.workspace import set_project_source
from lumi.agents.tools.providers.mcp import (
    close_all_pools,
    get_pool_status,
    pool_generation,
    project_wire_key,
    refresh_pool_config,
)
from lumi.gateway.bridge.approval import enrich_tool_approval
from lumi.gateway.bridge.folders import REMINDED_KEY, FolderManager
from lumi.gateway.reply_quotes import parse_quotes, quote_prefix
from lumi.models import provider_store
from lumi.models.web_search import (
    extract_streaming_search_starts,
    extract_web_searches,
    format_search_output,
)
from lumi.sessions import session_model
from lumi.sessions.history import HistoryReader, can_fork_message, message_checkpoint
from lumi.sessions.session_meta import get_goal, load_all, update_meta
from lumi.sessions.session_model import SessionModel
from lumi.sessions.usage import extract_usage, last_ai_usage
from lumi.utils.config import get_config
from lumi.utils.constants import (
    ATTACHED_FILE_TAG,
    LUMI_META_KEY,
    MAX_STREAM_RETRIES,
    RETRY_BASE_WAIT,
)
from lumi.utils.logger import logger
from lumi.utils.paths import get_workspace_dir
from lumi.utils.thread_id import generate_thread_id, is_channel_thread

if TYPE_CHECKING:
    from langgraph.graph.state import CompiledStateGraph

# 中断残留的悬空 tool_call 补配对措辞。悬空 ≠ 未执行：cancel 可能落在工具已完成
# 但超步 checkpoint 未提交的窗口，副作用（写文件/发消息）或已发生，不做未执行断言
_INTERRUPTED_TOOL_NOTE = (
    "[用户中断了本轮，此工具调用结果未记录；操作可能已实际执行，重做前先核实]"
)


def build_skill_command_blocks(
    skill_name: str, content: str, extra_text: str = ""
) -> list[dict]:
    """构建技能斜杠命令发给 Agent 的结构化 content blocks（各前端共用）。

    与 Agent 侧的命令解析约定保持一致，是该格式的单一事实来源：
        Block 0: <command-name>/xxx</command-name>
        Block 1: <skill-content>{正文或短提示}</skill-content>
        Block 2: <skill-resources>{资源目录提示}</skill-resources>
        Block 3 (可选): <user-input>{extra_text}</user-input>

    Args:
        skill_name: 技能名称（不含前导 "/"）。
        content: 技能正文（``render_skill`` 的产物：正文 + 资源目录提示）。
        extra_text: 用户在斜杠命令后追加的原始文本。
    """
    from lumi.agents.tools.providers.skill import skill_content_blocks

    blocks: list[dict] = [
        {"type": "text", "text": f"<command-name>/{skill_name}</command-name>"},
        *skill_content_blocks(content),
    ]
    if extra_text:
        blocks.append(
            {"type": "text", "text": f"<user-input>{extra_text}</user-input>"}
        )
    return blocks


def available_commands(
    memory_enabled: bool, *, channel: bool = False, workspace: str = ""
) -> list[dict]:
    """当前可用的斜杠命令（技能 + 记忆会话的 dream 系）。

    模块级函数：IM 渠道的 /help 对从未对话的 chat 也要能列命令，不必为此
    隐式构建常驻 AgentBridge；bridge.list_commands 是其绑定实例状态的薄封装。

    dream 系按载体分流（``channel`` = IM 长会话）：/dream 综合其他近期会话，只对
    desktop 短会话有意义；/dream-session 只吃当前永久会话，是 IM 的形态——两端各见其一。
    """
    from lumi.agents.core.preprocessing.skill_detector import SkillChangeDetector

    skills = SkillChangeDetector.get_instance(workspace or None).peek()
    commands = [
        {"name": s.name, "description": s.description, "type": "skill"} for s in skills
    ]
    if memory_enabled:
        # dream 系按载体分流：IM 长会话只见 /dream-session，desktop 短会话只见 /dream
        name, desc = (
            ("dream-session", "整理本会话记忆（后台）")
            if channel
            else ("dream", "立即整理记忆（后台综合近期会话）")
        )
        commands.append({"name": name, "description": desc, "type": "system"})
    # /compact 与记忆无关，任何会话都可手动压缩历史
    commands.append(
        {
            "name": "compact",
            "description": "压缩当前会话历史（保留摘要）",
            "type": "system",
        }
    )
    # /goal：设定会话目标，由 Stop hook 驱动直到达成（跨轮持续，达成自动解除）
    commands.append(
        {
            "name": "goal",
            "description": "设定会话目标，持续驱动直到达成（/goal clear 解除）",
            "type": "system",
        }
    )
    return commands


class EventKind(StrEnum):
    """Bridge 事件类型。

    成员值直接采用对外 wire 协议的 namespace.verb 命名（见 protocol/events.json），
    BridgeEvent.kind 即为前端收到的事件 type，无需额外映射层。
    """

    TURN_START = "turn.start"  # 开轮；真实用户轮携带消息 id，合成轮留空
    MESSAGE_INJECTED = "message.injected"  # 运行中插话已注入当前轮（data.message_ids）
    MESSAGE_START = "message.start"
    MESSAGE_DELTA = "message.delta"
    THINKING_DELTA = "thinking.delta"  # 模型思考增量（Anthropic thinking 块 / 方言 reasoning_content）
    MESSAGE_COMPLETE = "message.complete"
    MESSAGE_RETRY = (
        "message.retry"  # CallModel 丢弃畸形响应重试：前端清掉本轮已流出的文本
    )
    TOOL_GENERATING = "tool.generating"  # LLM 正在生成工具调用参数
    COMPACTION_STATUS = (
        "compaction.status"  # 历史压缩进行中（Compact 内部摘要调用不外泄为助手消息）
    )
    TOOL_START = "tool.start"
    TOOL_COMPLETE = "tool.complete"
    CLARIFY = "clarify.request"
    APPROVAL = "approval.request"
    TURN_COMPLETE = "turn.complete"
    ERROR = "error"


@dataclass(frozen=True)
class BridgeEvent:
    """Bridge 事件数据（不可变：构造后只被序列化 / 留底重发）。"""

    kind: EventKind
    text: str = ""
    message_id: str = ""  # TURN_START 专用：本轮用户消息 id（时间旅行锚点）
    name: str = ""
    args: dict | None = None
    tool_call_id: str = ""
    output: str = ""
    data: dict | None = None
    error: str = ""
    is_error: bool = False  # TOOL_COMPLETE 专用：工具是否以异常收尾（前端红色高亮）
    usage_metadata: dict | None = None  # token 用量信息
    parent_run_id: str = ""  # 非空时表示该事件属于某个 agent 工具的子代理
    run_id: str = ""  # agent 工具自身的 run_id，用于并发 agent 场景下的精确映射


async def shutdown_shared_runtime() -> None:
    """关闭进程级共享运行时（MCP 子进程、shell / 后台任务会话）。

    进程退出时调用一次（`lumi serve` 的 lifespan shutdown）。先按组优雅终止 shell 与
    后台进程，最后才关 MCP 池——它会对全部后代 SIGKILL 兜底，放前面优雅收尾就没了。
    """
    await get_shell_session_manager().close_all()
    await close_all_pools()


class AgentBridge:
    """前端与 LumiAgent 的桥接层：一条连接 / 一个渠道会话一个实例。"""

    def __init__(self) -> None:
        self._agent: LumiAgent | None = None
        self._context: LumiAgentContext | None = None
        self._config: RunnableConfig | None = None
        self.history_reader = HistoryReader()
        self.model_name: str = ""
        # 在途审批 Broker：本连接唯一实例，注入 context 供节点 / ask 工具 await 审批，
        # resolve_approval 经非流式 resume RPC 唤醒挂起的 Future（见 docs/architecture/
        # approval-inflight.md）。
        self._broker = ApprovalBroker()
        # 运行中插话收件箱：注入 context 供图在工具边界取走（见 agents/core/inbox.py）
        self._inbox = Inbox()
        self._subagent_delivery_ids: dict[str, list[str]] = {}
        # 当前挂起的审批/澄清「已富化的对外事件」按 approval_id 留底，供 WS 重连后重发
        # （断开期会话原地挂着、Future 仍在，重连只需把卡片再推一遍）。resolve/reject 时清理。
        self._pending_approval_events: dict[str, BridgeEvent] = {}
        # 活跃 agent 工具 run_id 集合：流式 / 审批事件的子代理归属（_resolve_subagent_parent）
        # 据此判定祖先链中是否含活跃 agent run。在途审批后审批卡片也走同一归属机制。
        self._active_agent_runs: set[str] = set()
        # 本会话项目的 config hooks（.lumi/hooks.json）：随项目绑定，set_workspace 时重载，
        # 每轮 _stream 注入 per-run contextvar。空 dict = 暂无（initialize 后填充）。
        self._config_hooks: dict = {}
        # MCP 后台加载配套：工具构建时的项目与池版本（轮首比对，换代即重建 context.tools）
        self._mcp_project: Path | None = None
        self._disabled_tools: list[str] | None = None
        self._mcp_gen: int = 0
        # 当前在途主链 CallModel 已流出的正文分片 + 所属消息 id（每次主链模型调用
        # 起始重置）。stop 硬取消时 CallModel 未返回、这段文字从未进 state，由
        # persist_partial_reply 在图收尾后写回 checkpoint；分片列表延迟 join，
        # 避免逐 delta 全量拷贝；id 供按消息身份防写重。
        self._partial_chunks: list[str] = []
        self._partial_msg_id: str = ""
        # 按 LLM 调用 run_id 记录流式阶段已发出 tool.start 的服务端搜索 id → 是否已携带 query
        self._active_web_searches: dict[str, dict[str, bool]] = {}
        # 本会话是否已绑定真实项目目录（initialize 传有效 project_dir 或 set_workspace 成功后置真）。
        # 假时 workspace_dir 仍会退回进程 cwd 兜底可用，但 send_message/run_command 须拒绝——
        # 聊天必须绑定项目，不允许静默落在不可控的进程 cwd 上（见 session.py handle_frame）。
        self._workspace_bound: bool = False
        # 子模块（back-reference 组合）：本会话临时目录 / 项目切换；文件级 checkpoint（休眠）
        self.folders = FolderManager(self)

    async def initialize(
        self,
        project_dir: str = "",
        disabled_tools: list[str] | None = None,
        wait_mcp: bool = False,
        interactive: bool = True,
    ) -> None:
        """初始化 Agent。

        project_dir：本会话所属项目（open 握手经 ``?workspace=`` 携带）。给定且有效则
        引擎在创建时直接 pin 到它，无需后续 set_workspace rebase；为空 / 无效退回进程
        cwd。项目随会话绑定，不动进程级状态。
        disabled_tools：本会话禁用的工具黑名单（如飞书 channel 禁用 ``ask``）；None 时全量。
        wait_mcp：冷 MCP 池时是否等它就绪。交互会话默认 False（非阻塞 + 轮首刷新
        自愈）；headless CLI 单轮即退无自愈，传 True。
        interactive：有没有人应答审批 / 提问。无人应答的入口（cron、``lumi -p``）传 False：
        不接审批通道，需人工审批的调用直接自动拒绝、ask 直接取消（见 nodes.human_approval
        与 ask 工具的无通道分支），而不是挂起等一个永远不来的应答。

        模型不在此定：这里只把「新会话默认」装进 context 作初值，真正生效的是每轮
        开跑前的 :meth:`align_session_model`（thread 此刻尚未确定，会话覆盖无从解析）。
        """
        agents_config = get_config().config.agents
        target = Path(project_dir).expanduser().resolve() if project_dir else None
        if target is not None and not target.is_dir():
            logger.warning(
                "[AgentBridge] open 指定 workspace 无效，退回进程目录: %s", target
            )
            target = None
        self._workspace_bound = target is not None
        # 无条件预算工具，把会话项目根 target 带进 MCP 分层加载（全局 ∪ 项目）；
        # 若只在 disabled_tools 非空时才 get_tools，则常见路径落到 create_agent 内部
        # 无 project_dir 的加载，项目级 MCP 会加载不到。
        self._mcp_project = target
        self._disabled_tools = disabled_tools
        tools = await self._build_tools(wait_mcp=wait_mcp)
        # enable_memory=True：bridge 是面向用户的对话入口，持久记忆只在此处 opt-in。
        # 子 agent、workflow 走 create_agent 默认 False，不带记忆；cron 经 AgentBridge
        # 执行，与普通会话一样带记忆（但不触发 autoDream，见 memory.dream 的 cron 闸）。
        self._agent, self._context = await create_agent(
            checkpoint=agents_config.checkpoint,
            project_dir=target,
            tools=tools,
            enable_memory=True,
        )
        # 注入在途审批 Broker（与 permission_engine 同源，事后赋值，零改 create_agent 签名）
        if interactive:
            self._context.approval_broker = self._broker
        self._context.inbox = self._inbox
        # /goal 条件存 sessions 层 sidecar；goal_stop_hook 经这两个回调读 / 清
        self._context.get_goal = get_goal
        self._context.clear_goal = lambda tid: update_meta(tid, goal="")
        # 新会话默认模型 (profile, model) 作初值（覆盖 config 默认模型）；会话覆盖
        # 由轮首 align_session_model 接手。连接（base_url / api_key）不进 context，
        # 由 create_llm 按模型名解析
        default = provider_store.resolve()
        self._apply_model_to_context(default.model, default.provider, None)
        # 本会话项目（引擎已绑定 project_dir 或退回 cwd）的 config hooks
        self._config_hooks = build_config_hooks(Path(self.workspace_dir))
        thread_id = generate_thread_id()
        recursion_limit = agents_config.recursion_limit
        self._config = RunnableConfig(
            configurable={"thread_id": thread_id},
            metadata={"workspace_dir": self.workspace_dir},
            recursion_limit=recursion_limit,
        )
        logger.info(
            f"[AgentBridge] 初始化完成, model={self.model_name}, thread={thread_id}"
        )

    async def _build_tools(self, wait_mcp: bool = False) -> list:
        """构建工具列表并记录所建于的 MCP 池版本（initialize 与轮首刷新共用）。

        基线采样固定先于构建、次序封装在本方法内：快 server 可能在构建期间完成
        加载，事后采样会把基线误记成「已就位」，会话就永远不重建了。
        """
        from lumi.agents.tools import get_tools

        self._mcp_gen = pool_generation(self._mcp_project)
        tools = await get_tools(
            disabled_tools=self._disabled_tools,
            project_dir=self._mcp_project,
            wait_mcp=wait_mcp,
        )
        if wait_mcp:
            # 阻塞路径等池完成时版本号已递增：构建后重采样，否则首轮必误判
            # 「换代」把刚建好的列表原样重建一遍（采样先行只为非阻塞路径而设）
            self._mcp_gen = pool_generation(self._mcp_project)
        return tools

    def retarget_mcp(self, target: Path | None) -> None:
        """MCP 跟踪随项目切换：改指新项目的池并强制下一轮重建工具列表（重建经
        get_tools 触发新池后台加载；不改则轮首刷新一直盯着旧项目的池）。"""
        self._mcp_project = target
        self._mcp_gen = -1
        # 子代理/workflow 经 context.project_dir 取父项目——项目状态三份一起切
        # （bridge 池跟踪 / 权限引擎在 set_workspace 已 rebase / context 快照）
        if self._context is not None:
            self._context.project_dir = target

    def mcp_pool_key(self) -> str:
        """本会话 MCP 池的 wire 标识：mcp.status 按连接过滤的匹配键（与 payload 同源投影）。"""
        return project_wire_key(self._mcp_project)

    def mcp_status_payload(self) -> dict | None:
        """本池已完成加载的状态（mcp.status 事件形状）；加载中/无结果返回 None。

        连接注册进广播通道晚于 initialize 触发的后台加载：快速完成的加载（如
        server 命令拼错毫秒级失败）会在注册前广播、无人接收，注册后据此补发。
        """
        status = get_pool_status(self._mcp_project)
        if status["loading"] or not status["servers"]:
            return None
        return {"project": self.mcp_pool_key(), "servers": status["servers"]}

    @property
    def current_thread_id(self) -> str:
        """当前会话的 thread_id"""
        if self._config is None:
            return ""
        return self._config.get("configurable", {}).get("thread_id", "")

    @property
    def workspace_dir(self) -> str:
        """本会话绑定的项目根目录（取本 bridge 引擎的项目，无引擎时退回进程 cwd）。

        项目随会话绑定后，这是会话项目的单一来源——元数据 / gateway.ready /
        system_info 都据此，而非进程级 os.getcwd()。
        """
        engine = self._context.permission_engine if self._context else None
        if engine is not None:
            return str(engine.project_dir)
        return get_workspace_dir()

    @property
    def workspace_bound(self) -> bool:
        """本会话是否已绑定真实项目（而非静默退回进程 cwd）。

        **本属性不在 `stream_response`/`stream_command` 内部强制**——桌面 desktop WS 聊天
        要求"未绑定就拒绝"，但 cron（未绑定项目的存量任务传空 project_dir）与飞书 channel（`ChannelConfig.workspace`
        可显式配成空串、故意退回进程 cwd，见 `lumi/gateway/channels/config.py`）合法地依赖退回
        cwd 的兜底语义，不能在这里统一收紧。桌面聊天的强制关卡在
        `GatewaySession.handle_frame`（`lumi/gateway/session.py`）。**新增任何直接调用
        `stream_response`/`stream_command` 的入口（新 channel、REST 接口、测试工具等），若该
        入口和桌面聊天一样要求"必须绑定真实项目"，必须自己检查这个属性——本方法不会替你把关。**
        """
        return self._workspace_bound

    @property
    def graph(self) -> CompiledStateGraph | None:
        """底层 LangGraph 编译图实例，用于 get_state 等操作"""
        return self._agent.graph if self._agent else None

    async def recorded_workspace_dir(self, thread_id: str) -> str:
        """读取某 thread 最近 checkpoint 记录的项目目录（``metadata.workspace_dir``）。

        用于打开一个「非本连接创建、前端未随手带 workspace」的既有线程（如 cron 执行
        线程）时恢复其项目绑定；无 checkpoint / 未记录则返回空串。
        """
        if self.graph is None:
            return ""
        snap = await self.graph.aget_state({"configurable": {"thread_id": thread_id}})
        return (snap.metadata or {}).get("workspace_dir", "")

    @property
    def _memory_enabled(self) -> bool:
        """本会话是否启用持久记忆（决定 /dream 是否为内置命令）。"""
        return self._context is not None and self._context.memory_enabled

    async def delete_thread(self, thread_id: str) -> None:
        """删除指定会话的 LangGraph checkpoint，回收其上传附件与持久 shell。"""
        from lumi.agents.runtime.subagents import subagent_service_if_started
        from lumi.gateway.uploads import remove_uploads

        if not thread_id:
            return
        # 删除抛错也要回收 shell（按 thread_id 键、会话私有），否则留下孤儿进程
        try:
            subagents = []
            if service := subagent_service_if_started():
                subagents = await service.delete_owned(thread_id)
            if self._agent is not None:
                for agent_id in subagents:
                    await self._agent.adelete_thread(agent_id)
                # 先读出消息声明的附件：checkpoint 一删就无从得知哪些上传归它
                files = [
                    p
                    for m in await self.snapshot_messages(thread_id)
                    for p in declared_file_paths(m)
                ]
                meta = load_all().get(thread_id, {})
                files.extend(meta.get("shared_uploads", []))
                await self._agent.adelete_thread(thread_id)
                # 先同步释放本会话引用，再检查剩余引用，避免并发删除双方都保留文件。
                update_meta(thread_id, shared_uploads=None)
                retained = [
                    path
                    for owner, entry in load_all().items()
                    if owner != thread_id
                    for path in entry.get("shared_uploads", [])
                ]
                await asyncio.to_thread(remove_uploads, files, retained=retained)
        finally:
            await get_shell_session_manager().close_session(thread_id)

    def switch_thread(self, thread_id: str) -> None:
        """切换到指定的会话线程

        Args:
            thread_id: 目标会话的 thread_id
        """
        from lumi.utils.thread_id import is_subagent_thread

        if is_subagent_thread(thread_id):
            raise ValueError(
                "subagent 仅支持只读观察；继续对话请由主 Agent 调用 agent_message"
            )
        recursion_limit = get_config().config.agents.recursion_limit
        self._config = RunnableConfig(
            configurable={"thread_id": thread_id},
            metadata={"workspace_dir": self.workspace_dir},
            recursion_limit=recursion_limit,
        )
        logger.info("[AgentBridge] 切换到会话: %s", thread_id)

    def mark_workspace_bound(self) -> None:
        """把绑定态标记为已绑定（供 FolderManager 等外部子模块调用，不直接戳私有字段）。"""
        self._workspace_bound = True

    def mark_workspace_unbound(self) -> None:
        """把绑定态清回未绑定。

        `switch_thread` 本身不碰 `_workspace_bound`——它只挪 `_config`，引擎/项目状态原样
        留在 bridge 上。调用方切到不同 thread 又没能在同一调用里重新 `set_workspace` 时
        （没带 workspace 参数，或绑定失败降级为「仅切会话」），必须显式调用本方法：否则
        `_workspace_bound` 会原样带着上一个 thread 的绑定态过到新 thread，让新 thread 的
        `send_message` 误判为"已绑定"而放行。
        """
        self._workspace_bound = False

    async def stream_response(
        self,
        content: str | list,
        tool_mode: str | None = None,
        synthetic: bool = False,
        message_meta: dict | None = None,
        attachments: list[str] | None = None,
        message_id: str = "",
        quotes: list | None = None,
    ) -> AsyncGenerator[BridgeEvent, None]:
        """发送消息并 yield 事件流

        Args:
            content: 纯文本字符串或多模态 content blocks 列表。
            tool_mode: 工具审批模式；缺省时合成轮沿用当前会话，用户轮为 default。
            synthetic: 系统合成轮（后台任务通知等）：声明无可显示（items: []）、
                不建 Rewind checkpoint、不注入 folder/ultra 提醒。
            message_meta: UI 侧渲染元数据（IM 渠道的 per-消息 items 等），挂到
                HumanMessage.additional_kwargs["lumi"] 随 checkpoint 持久化，
                不进模型可见文本。
            attachments: 文件附件的后端本机路径（desktop 经 wire files 参数 /
                飞书下载后传入）。与上传图片存盘路径合并：模型侧拼
                <attached-file> 标签块注入，显示侧写进 items 的 files。
            message_id: 前端待插入消息的预生成 id；上传期间原轮已结束时，仍广播
                message.injected 让托盘消息落地，再以同一 id 开轮。
        """
        # 上传图片统一存盘（与普通文件附件合流，交 read/vision 按路径消费）。
        # 放在最前：checkpoint 标签 / items 文本都基于已归一的 content。
        from lumi.gateway.uploads import persist_image_blocks

        content, image_paths = await persist_image_blocks(content)

        if tool_mode is None:
            tool_mode = self._context.tool_mode if synthetic else "default"

        if synthetic:
            # 合成轮：无 checkpoint / 无边沿提醒（不是真实用户输入，不消费排队 note）
            msg = synthetic_human_message(content)
            if deliveries := self._subagent_delivery_ids.pop(
                self.current_thread_id, []
            ):
                msg.additional_kwargs.setdefault("lumi", {})["subagent_deliveries"] = (
                    deliveries
                )
            yield BridgeEvent(kind=EventKind.TURN_START)
            gen = self._stream_turn(msg, tool_mode)
        else:
            msg = self._build_user_message(
                content,
                message_meta,
                (attachments or []) + image_paths,
                message_id=message_id,
                quotes=await self.resolve_reply_quotes(quotes) if quotes else None,
            )
            if message_id:
                yield BridgeEvent(
                    kind=EventKind.MESSAGE_INJECTED,
                    data={"message_ids": [message_id]},
                )
            gen = self._stream_user_turn(msg, tool_mode)
        async for event in gen:
            yield event

    # ── 运行中插话 ──

    async def interject(
        self,
        content: str | list,
        attachments: list[str] | None = None,
        message_id: str = "",
        message_meta: dict | None = None,
        quotes: list | None = None,
    ) -> str:
        """运行中插话：按普通用户消息构造（回放 / 时间旅行同常规消息）后放进收件箱，
        由图在下一个工具边界注入当前轮。message_id 由调用方预生成——注入事件可能先于
        本 RPC 的应答到达，客户端须事先就能认出自己的消息（飞书直接用入站消息 id，
        回复锚点据此得来）。满额抛 InboxFullError。返回消息 id。"""
        from lumi.gateway.uploads import persist_image_blocks

        content, image_paths = await persist_image_blocks(content)
        msg = self._build_user_message(
            content,
            message_meta,
            (attachments or []) + image_paths,
            message_id=message_id,
            quotes=await self.resolve_reply_quotes(quotes) if quotes else None,
        )
        self._inbox.put(msg)
        return msg.id

    def withdraw_interjection(self, message_id: str) -> bool:
        """撤回一条尚未注入的插话；已注入（或不存在）返回 False。"""
        return self._inbox.withdraw(message_id)

    def take_interjections(self) -> list[HumanMessage]:
        """取走全部未注入的插话（stop / 切会话 / 断开时清场）。"""
        return self._inbox.take()

    def pending_interjections(self) -> list[HumanMessage]:
        return self._inbox.pending()

    async def stream_interjection_turn(
        self, tool_mode: str | None = None
    ) -> AsyncGenerator[BridgeEvent, None]:
        """以收件箱里的消息开一轮真实用户轮（空闲时到达 / 没赶上工具边界的插话）。

        tool_mode 缺省沿用 context 当前值（desktop 运行中可经 set_tool_mode 改）；
        渠道传自己的配置值。"""
        msgs = self._inbox.take()
        if not msgs:
            return
        yield BridgeEvent(
            kind=EventKind.MESSAGE_INJECTED,
            data={"message_ids": [m.id for m in msgs]},
        )
        async for event in self._stream_user_turn(
            msgs[0], tool_mode or self._context.tool_mode, extra=msgs[1:]
        ):
            yield event

    async def _stream_turn(
        self,
        msg: HumanMessage,
        tool_mode: str,
        *,
        snapshot: StateSnapshot | None = None,
        extra: list[HumanMessage] | None = None,
    ) -> AsyncGenerator[BridgeEvent, None]:
        """底层：以一条消息（及随后的 extra，多条插话合成轮）起一轮图执行
        （真实用户轮与合成轮共用的最小操作）。"""
        # 跑图之前把模型对齐到本会话应然值（会话覆盖 / 新会话默认都可能在两轮之间变）
        self.align_session_model()
        # 新一轮对话，清理上一轮残留的 agent 追踪状态
        self._active_agent_runs.clear()
        # tool_mode 是 context（运行时共享、可变）真相源：本轮 UI 选择写入，运行中经
        # set_tool_mode 改它即对后续工具实时生效。不进 input_data（state 快照改不动）。
        self._context.tool_mode = tool_mode
        async for event in self._stream(
            {"messages": [msg, *(extra or [])]}, snapshot=snapshot
        ):
            yield event

    async def _stream_user_turn(
        self,
        msg: HumanMessage,
        tool_mode: str,
        *,
        snapshot: StateSnapshot | None = None,
        extra: list[HumanMessage] | None = None,
    ) -> AsyncGenerator[BridgeEvent, None]:
        """真实用户轮：send / regenerate / edit_resend 三入口共用的开轮设置。

        每轮设置步骤（checkpoint、边沿提醒、turn.start）集中于此，不可能只改一边。
        """
        # 固化本会话模型：只有真人轮算「会话开跑了」——合成的后台通知轮 / 压缩轮走
        # _stream_turn 与 compact_thread，它们只对齐不固化，不替用户做决定
        session_model.pin(self.current_thread_id)
        # Ultra 档位切换的边沿提醒随下一条真实用户消息注入
        # （注入不碰 items 故不污染 Rewind 标签；reminder 一旦前置进历史即长驻且
        # 不碰系统提示词，缓存安全）。「模型已知什么」取自当前历史里最近的 marker，
        # 不存 bridge 内存：rewind / 压缩删掉携带提醒的消息、重连换 bridge 都自动重发。
        if snapshot is None:
            snapshot = await self.graph.aget_state(self._config)
        known = next(
            (
                m.additional_kwargs[REMINDED_KEY]
                for m in reversed((snapshot.values or {}).get("messages", []))
                if REMINDED_KEY in m.additional_kwargs
            ),
            {},
        )
        folders = self.folders
        if note := folders.ultra_note(known.get("ultra", False)):
            msg = inject_text_into_message(msg, note)
        msg = msg.model_copy(
            update={
                "additional_kwargs": {
                    **msg.additional_kwargs,
                    REMINDED_KEY: folders.reminded_state(),
                }
            }
        )
        # 开轮即广播本轮用户消息 id：前端据此给乐观气泡上锚（时间旅行按 id 截断）。
        # 走事件而非 RPC 返回值——id 是「轮的事实」而非「轮的结果」，中途 stop 的轮
        # 同样需要它，且不必让每个流式入口都记得回传。附带本轮附件的后端路径：乐观
        # 气泡里的 base64 图片据此换成落盘路径，与重载历史后的显示同源。
        yield BridgeEvent(
            kind=EventKind.TURN_START,
            message_id=msg.id or "",
            data={"files": declared_file_paths(msg)},
        )
        # 只有真实用户轮里图才取收件箱：系统轮（后台通知 / 妙记）期间到达的消息
        # 留到它结束后另起一轮，不混进系统轮的回复
        self._inbox.open = True
        try:
            async for event in self._stream_turn(
                msg, tool_mode, snapshot=snapshot, extra=extra
            ):
                yield event
        finally:
            self._inbox.open = False

    async def resolve_reply_quotes(self, raw: list) -> list[dict]:
        quotes = parse_quotes(raw)
        missing = {
            q["source"]["messageId"] for q in quotes if not q["source"].get("turn")
        }
        if missing and self.graph is not None:
            sources = await self.history_reader.reply_sources(
                self.graph, self.current_thread_id, missing
            )
            for q in quotes:
                q["source"].update(sources.get(q["source"]["messageId"], {}))
        return quotes

    @staticmethod
    def _build_user_message(
        content: str | list,
        message_meta: dict | None,
        paths: list[str],
        *,
        message_id: str = "",
        quotes: list | None = None,
    ) -> HumanMessage:
        """构造真实用户消息：显示声明（lumi.items）+ 附件标签块注入。

        显示规则全部在此写侧定死，读侧 _user_items 只做纯投影：
        - items：IM 渠道经 message_meta 自带（per-消息 sender/ts/text）；否则从
          content 提文本声明单条（**契约**：bridge 入口若显示 ≠ content 文本，
          必须经 message_meta["items"] 显式声明，如 stream_command——此 fallback
          只服务 content 即显示文本的常规消息）。
        - 附件挂载：单条挂该条；多条（合并轮媒体归属未知）追加无名条目。
        - ts：消息级到达时刻（毫秒）落 meta；单条且自身无 ts 时下沉到该条目
          （IM per-item ts 更精确，不覆盖）。
        - 附件路径拼 <attached-file> 标签块经 inject_text_into_message 前置——
          纯模型侧约定（agent 用 read 读取），显示侧只认 items。
        """
        meta = {"ts": int(time.time() * 1000), **(message_meta or {})}
        items = meta.get("items")
        if items is None:
            text = extract_text_content(content).strip()
            if quotes:
                items = [{"text": text, "quotes": quotes}]
            else:
                items = [{"text": text}] if text else []
        # 已声明 files 的 items 原样保留：重发路径传入的 paths 正是从该声明派生的，
        # 再挂一次会给合并轮多出一条重复的附件条目（构造对重发幂等）
        if paths and not any(it.get("files") for it in items):
            files = [{"path": p, "name": Path(p).name} for p in paths]
            if len(items) == 1:
                items = [{**items[0], "files": files}]
            else:
                items = [*items, {"files": files}]
        if len(items) == 1 and "ts" not in items[0]:
            items = [{**items[0], "ts": meta["ts"]}]
        meta["items"] = items
        # 构造时确定 id：沿用客户端待插入消息的 id，否则生成新 id，供开轮事件对账
        msg = HumanMessage(
            content=content,
            additional_kwargs={LUMI_META_KEY: meta},
            id=message_id or str(uuid4()),
        )
        if annotations := [q for item in items for q in item.get("quotes", [])]:
            msg = inject_text_into_message(msg, quote_prefix(annotations))
        if paths:
            tags = "\n".join(
                f"<{ATTACHED_FILE_TAG}>{p}</{ATTACHED_FILE_TAG}>" for p in paths
            )
            msg = inject_text_into_message(msg, tags + "\n")
        return msg

    def set_env_extra(self, lines: str) -> None:
        """写入本会话注入 <env> 块的补充条目行（IM 渠道的群名 / chat_id）。

        与 set_tool_mode 同理直改共享 context：下一轮 UserPromptSubmit 读到即生效，
        群改名后下条消息自然刷新（digest 变 → 重发一次整块）。
        """
        if self._context is not None:
            self._context.env_extra = lines

    def set_tool_mode(self, mode: str) -> dict:
        """运行中实时切换工具审批模式（用户仅切顶部选择器、不发消息时经此路径）。

        直接改共享 context 的 tool_mode，对当前运行轮的**后续**工具调用立即生效；
        已挂起的那一个审批仍由用户手动决定（不追溯）。
        """
        self._context.tool_mode = mode
        return {"tool_mode": mode}

    def _apply_model_to_context(
        self, model: str, provider: str, effort: str | None
    ) -> None:
        """把一个已解析好的模型写进运行时 context，下一次 call_model 生效。

        只改内存、不落盘（持久化归 ``session_model``）。effort=None 表示跟随 profile
        按模型解析的档位。建桥时装「新会话默认」、轮首经 ``align_session_model`` 对齐。
        """
        self._context.model_name = model
        self._context.provider = provider
        self._context.effort = effort
        self.model_name = model

    def align_session_model(self) -> SessionModel:
        """把 context 对齐到当前 thread 应然生效的模型。

        模型是会话属性、不是进程状态：常驻 bridge 只在建桥时读定一次，而「新会话默认」
        会在运行期变化（desktop 改设置）、会话覆盖也会（选择器 / IM ``/model``）。

        「跑图之前先对齐」是**跑图**的不变量，不是某个前端的：故挂在 ``_stream_turn``
        与 ``compact_thread`` 这两条唯一入口上，而不是让每个调用方各自记得调——按前端
        枚举必然漏（合成的后台通知轮就漏过）。两处都在调用方的运行锁内跑，改共享
        context 不会撞在途轮。
        """
        target = session_model.resolve(self.current_thread_id)
        changed = self.model_name != target.model
        self._apply_model_to_context(target.model, target.provider, target.effort)
        if changed:
            logger.info(
                f"[AgentBridge] thread={self.current_thread_id} 模型对齐 → {target.model}"
            )
        return target

    def list_commands(self) -> list[dict]:
        """列出当前可用的斜杠命令（技能命令），供前端补全菜单使用。

        数据源为项目技能目录，随项目动态变化——前端不硬编码，始终向后端拉取。
        dream 系仅本会话启用记忆（主对话入口）时提供，且按载体分流（IM 长会话
        只见 /dream-session，desktop 短会话只见 /dream）。
        """
        return available_commands(
            self._memory_enabled,
            channel=is_channel_thread(self.current_thread_id),
            workspace=self.workspace_dir,
        )

    async def stream_command(
        self,
        name: str,
        extra_text: str = "",
        tool_mode: str = "default",
        message_meta: dict | None = None,
    ) -> AsyncGenerator[BridgeEvent, None]:
        """执行技能斜杠命令并 yield 事件流。

        查表拿到技能（正文 + 资源目录，与 skill 工具同一渲染），按统一约定构建结构化
        消息后复用 stream_response。

        Args:
            name: 技能名称（不含前导 "/"）。
            extra_text: 用户在命令后追加的文本。
            tool_mode: 工具审批模式（default / accept_edits / privileged）。
            message_meta: UI 侧渲染元数据（IM 渠道的发送者/时间戳），随 checkpoint 持久化。
        """
        # 命令路径统一设 thread 归属：内置命令分支（dream）不经 stream_response（current_thread_id
        # 在那里才 set），缺了它后台 task 的完成通知会失归属（entry.thread_id=""）。skill 分支
        # 随后又走 stream_response 重复设、同值无害。
        current_thread_id.set(self.current_thread_id)
        # dream 系仅在启用记忆的会话里是内置命令，且与 list_commands 同一载体分流
        # （/dream 仅 desktop 短会话、/dream-session 仅 IM 长会话）；条件不满足落到
        # 下方 skill 分发。同名 skill 被内置命令屏蔽是期望行为（内置优先）。
        is_channel = is_channel_thread(self.current_thread_id)
        if name == "dream" and self._memory_enabled and not is_channel:
            async for event in self._stream_dream_command():
                yield event
            return
        if name == "dream-session" and self._memory_enabled and is_channel:
            async for event in self._stream_dream_command(session_only=True):
                yield event
            return
        if name == "compact":
            async for event in self._stream_compact_command():
                yield event
            return
        if name == "goal":
            async for event in self._stream_goal_command(
                extra_text, tool_mode, message_meta
            ):
                yield event
            return

        from lumi.agents.core.preprocessing.skill_detector import SkillChangeDetector

        skill = next(
            (
                s
                for s in SkillChangeDetector.get_instance(self.workspace_dir).peek()
                if s.name == name
            ),
            None,
        )
        if skill is None:
            yield BridgeEvent(kind=EventKind.ERROR, error=f"未知命令: /{name}")
            return

        from lumi.agents.tools.providers.skill import render_skill

        blocks = build_skill_command_blocks(
            name, render_skill(skill, await self.snapshot_messages()), extra_text
        )
        # 显示声明：desktop 无 message_meta 时声明「/名 输入」单条（content 是
        # 命令 wire 格式，纯给模型看）；IM 渠道自带 items（用户敲的原文）原样用
        message_meta = dict(message_meta or {})
        if "items" not in message_meta:
            message_meta["items"] = [{"text": f"/{name} {extra_text}".strip()}]
        async for event in self.stream_response(
            blocks, tool_mode=tool_mode, message_meta=message_meta
        ):
            yield event

    async def _stream_dream_command(
        self, *, session_only: bool = False
    ) -> AsyncGenerator[BridgeEvent, None]:
        """/dream 与 /dream-session：取当前会话完整历史，触发后台 dream，回一条提示消息。

        ``session_only=False``（/dream）综合「当前会话完整 message + 其他近期会话 grep」；
        ``session_only=True``（/dream-session）只综合当前会话。当前会话历史从 checkpoint
        取（命令本身尚未入 state，正好不污染）；后台跑、完成走 bg-task 通知。
        """
        from lumi.agents.memory.dream import start_dream, start_dream_session

        messages = await self.snapshot_messages()
        starter = start_dream_session if session_only else start_dream
        text = await starter(
            self._context, messages, self.workspace_dir, self.current_thread_id
        )
        async for event in self._emit_text_message(text):
            yield event

    async def snapshot_messages(self, thread_id: str = "") -> list:
        """读某 thread checkpoint 的消息快照（缺省当前 thread；无图 / 无 config 时空列表）。

        thread_id 显式给定时不依赖 bridge 当前指向——后台任务（标题生成）捕获
        发送时的 tid，用户随后切换会话也读得到正确的 thread。
        """
        if self.graph is None or self._config is None:
            return []
        config = (
            {"configurable": {"thread_id": thread_id}} if thread_id else self._config
        )
        snap = await self.graph.aget_state(config)
        return list((snap.values or {}).get("messages", [])) if snap else []

    async def compact_thread(self) -> bool:
        """对当前 thread 的空闲历史强制压缩一次（不流式、不触发模型对话）。

        供 IM 渠道每日 dream 后的 compact 阶段调用：读 checkpoint 快照 → 复用 compact
        的压缩核（``run_compact``）→ 经 ``aupdate_state`` 把摘要 carrier 写回 checkpoint
        （整条通道 Overwrite，压缩后历史 = ``[System?, Human(<compact>)]``，另有一条
        尚未被回答的用户消息时原样重挂在 carrier 之后；下条真实用户消息到来时由
        context_inject 全量重建上下文），全程不经 astream_events 故不外泄到渠道。

        返回是否真的压缩了（会话太短 / 末条是半截工具轮 / 无摘要提示词时跳过并返回 False）。
        """
        from lumi.agents.core.preprocessing.compact import (
            compact_messages,
            select_for_compaction,
        )

        if self._context is None:
            return False
        # 摘要以本 bridge 当前模型跑：上一轮之后会话模型可能已变，先对齐再压缩，
        # 别拿旧模型（及其窗口算法）压。不固化——压缩不是用户轮
        self.align_session_model()
        # 整段 body 进摘要（含末条 AI 回复，否则最后一句既不在历史也不在摘要里）；
        # 末条若是没等到回答的用户消息，其原话由 build_compacted_update 保住
        state = await self.graph.aget_state(self._config)
        snapshot = list(state.values.get("messages", []))
        body = select_for_compaction(snapshot)
        if body is None:
            return False

        update, _ = await compact_messages(
            snapshot,
            body,
            [],
            self._context,
            checkpoint_id=state.config["configurable"]["checkpoint_id"],
        )
        await self.flush_offline(update)
        logger.info(
            "[compact_thread] 已压缩 thread=%s（%d 条历史 → 摘要）",
            self.current_thread_id,
            len(body),
        )
        return True

    async def flush_offline(
        self, update: dict, graph=None, *, config: RunnableConfig | None = None
    ) -> None:
        """离线写回 state 的**唯一出口**（图不在跑时经 ``aupdate_state`` 改状态）。

        ``as_node="OfflineFlush"``：CallModel 的条件边要 Runtime 注入而
        aupdate_state 给不了（必抛 Missing required config key）；OfflineFlush
        是无入边的锚点，出边直达 END，写完 next 即空（见 graph.py 节点注释）。
        缺失消息 id 与 Overwrite 快照由 LangGraph 1.2.15 的写入路径处理。

        ``graph`` 缺省取 ``self.graph``；中断收尾路径持有自己那个引用，显式传入。
        """
        target = graph if graph is not None else self.graph
        # 离线写回一律意味着在途的 PTL 重试已放弃（stop 写回半截 / rewind / 压缩）：
        # 清掉标志，否则下一轮被迫无视阈值做一次有损压缩
        await target.aupdate_state(
            config if config is not None else self._config,
            {**update, "ptl_retry": False},
            as_node="OfflineFlush",
        )

    async def rewind_before_message(
        self, message_id: str, *, messages: list | None = None
    ) -> HumanMessage | None:
        """时间旅行截断：删除目标用户消息及其后全部历史，返回被删的目标消息。

        新末条若带 ctx_digest marker 须剥掉（其后的 diff 链已被删，不剥会让
        context_inject 误判「已注入过」而漏注上下文；同 id 重加是原地更新，位置
        不变）。写回走 OfflineFlush 锚点，与 compact_thread 同一条离线路径。
        目标消息不存在（历史已被压缩换 id 等）返回 None。
        """
        if messages is None:
            messages = await self.snapshot_messages()
        idx = next(
            (
                i
                for i, m in enumerate(messages)
                if m.id == message_id and isinstance(m, HumanMessage)
            ),
            None,
        )
        if idx is None:
            return None
        original = messages[idx]
        source, target_index = await message_checkpoint(
            self.graph, self.current_thread_id, messages, idx
        )
        source_messages = list(source.values["messages"]) if source else messages
        removed = source_messages[target_index:]
        prefix = source_messages[:target_index]
        if prefix and CTX_DIGEST_KEY in prefix[-1].additional_kwargs:
            prefix[-1] = strip_ctx_digest(prefix[-1])
        if source:
            # 从目标原始 checkpoint 分叉，旧压缩的后续记录不再属于新分支。
            rewind_config = {
                **self._config,
                "configurable": {
                    **self._config["configurable"],
                    **source.config["configurable"],
                },
            }
            await self.flush_offline(
                {"messages": Overwrite(value=prefix)}, config=rewind_config
            )
        else:
            update = [RemoveMessage(id=m.id) for m in removed if m.id]
            if prefix and prefix[-1] is not source_messages[target_index - 1]:
                update.append(prefix[-1])
            await self.flush_offline({"messages": update})
        self._config["configurable"].pop("checkpoint_id", None)
        messages[:] = prefix
        logger.info(
            "[rewind] thread=%s 截断 %d 条消息（自 %s 起）",
            self.current_thread_id,
            len(removed),
            message_id,
        )
        return original

    async def _rewind_or_raise(
        self, message_id: str
    ) -> tuple[HumanMessage, StateSnapshot]:
        """读取当前快照，必要时恢复压缩前分支，将截断后的历史交给重发轮。"""
        snapshot = await self.graph.aget_state(self._config)
        messages = list((snapshot.values or {}).get("messages", []))
        original = await self.rewind_before_message(message_id, messages=messages)
        if original is None:
            raise ValueError("目标消息不存在，历史可能已被整理，请刷新会话")
        return original, snapshot._replace(
            values={
                **snapshot.values,
                "messages": messages,
                "ptl_retry": False,
            },
            next=(),
            tasks=(),
        )

    async def stream_regenerate(
        self,
        message_id: str,
        tool_mode: str = "default",
    ) -> AsyncGenerator[BridgeEvent, None]:
        """重新生成：截断目标用户消息及其后历史，用原消息重建后重走一轮。

        重建而非原样重投：checkpoint 里的 content 已烤入原轮注入块，原样重投会与新
        一轮注入叠加（token 逐次翻倍且新旧 env 互相矛盾）。重建 = 剥掉全部注入前缀
        块回到用户原样输入，再交 ``_build_user_message`` 走与新消息完全相同的构造
        流水线——附件标签由显示声明（items[].files）重新派生，故与原轮等价。
        """
        original, snapshot = await self._rewind_or_raise(message_id)
        msg = self._rebuild_user_message(original)
        async for event in self._stream_user_turn(msg, tool_mode, snapshot=snapshot):
            yield event

    @classmethod
    def _rebuild_user_message(cls, original: HumanMessage) -> HumanMessage:
        """剥掉全部注入前缀回到用户原样输入，按显示声明重建（见 stream_regenerate）。"""
        return cls._build_user_message(
            strip_injected_prefix(original),
            original.additional_kwargs.get(LUMI_META_KEY),
            declared_file_paths(original),
        )

    async def stream_edit_resend(
        self,
        message_id: str,
        content: str,
        tool_mode: str = "default",
    ) -> AsyncGenerator[BridgeEvent, None]:
        """编辑重发：截断目标用户消息及其后历史，以编辑后文本 + 原附件重走一轮。

        单一原子入口（截断与重发共处一轮、持同一把 run.lock）——拆成「截断 RPC +
        send」两步会留出竞态窗口，中间任何失败都让编辑文本连同被删历史一起丢失。
        """
        original, snapshot = await self._rewind_or_raise(message_id)
        quotes = [
            q for item in declared_items(original) or [] for q in item.get("quotes", [])
        ]
        msg = self._build_user_message(
            content, None, declared_file_paths(original), quotes=quotes
        )
        async for event in self._stream_user_turn(msg, tool_mode, snapshot=snapshot):
            yield event

    async def _emit_text_message(self, text: str) -> AsyncGenerator[BridgeEvent, None]:
        """把一段文本作为一条完整助手消息 yield（命令回执共用的四事件收尾）。"""
        yield BridgeEvent(kind=EventKind.MESSAGE_START)
        yield BridgeEvent(kind=EventKind.MESSAGE_DELTA, text=text)
        yield BridgeEvent(
            kind=EventKind.MESSAGE_COMPLETE, message_id=f"command:{uuid4()}"
        )
        yield BridgeEvent(kind=EventKind.TURN_COMPLETE)

    async def _stream_compact_command(self) -> AsyncGenerator[BridgeEvent, None]:
        """/compact：强制压缩当前会话历史（保留摘要），回一条结果消息。"""
        try:
            compacted = await self.compact_thread()
            text = (
                "✨ 对话已压缩"
                if compacted
                else "本会话暂不需要压缩（历史较短，或末条不是完整回复）。"
            )
        except Exception:
            logger.error(
                "[/compact] 压缩失败 thread=%s", self.current_thread_id, exc_info=True
            )
            text = "压缩本会话历史时出错，请稍后再试。"
        async for event in self._emit_text_message(text):
            yield event

    async def _stream_goal_command(
        self, extra_text: str, tool_mode: str, message_meta: dict | None
    ) -> AsyncGenerator[BridgeEvent, None]:
        """/goal：设定 / 解除 / 回显会话目标。三形态由 extra_text 区分。

        - ``clear`` → 清 sidecar goal（用空值 update_meta 保留 pin/rename），回执。
        - 空 → 回显当前目标（无目标时提示用法），纯 UI 消息不进历史。
        - 条件 → 写 sidecar + 激活轮：注入激活 reminder 作驱动消息跑一整轮，前端显示
          ``/goal <条件>``。该轮结束触发 OnAgentStop → goal_stop_hook 立即评估。
        """
        from lumi.agents.core.hooks.goal import ACTIVATION_REMINDER

        thread_id = self.current_thread_id

        # 条件 → 激活轮（走 stream_response 跑一整轮，自成一路提前返回）
        if extra_text and extra_text != "clear":
            update_meta(thread_id, goal=extra_text)
            message_meta = dict(message_meta or {})
            message_meta.setdefault("items", [{"text": f"/goal {extra_text}".strip()}])
            async for event in self.stream_response(
                ACTIVATION_REMINDER.format(condition=extra_text),
                tool_mode=tool_mode,
                message_meta=message_meta,
            ):
                yield event
            return

        # clear / 裸回显 → 纯 UI 回执，共用同一 emit 尾部
        if extra_text == "clear":
            update_meta(thread_id, goal="")
            text = "🎯 已解除目标。"
        else:
            current = get_goal(thread_id)
            text = (
                f"🎯 当前目标：{current}\n运行 `/goal clear` 解除。"
                if current
                else "当前没有设定目标。用 `/goal <条件>` 设定一个会话目标。"
            )
        async for event in self._emit_text_message(text):
            yield event

    def drain_notifications(self, thread_id: str) -> list[str]:
        """取出精确归属该 thread 的后台任务完成通知。

        多 WS 连接与渠道 poller 共享同一进程级队列，按归属认领才不会把
        别的会话的任务通知抢走。
        """
        from lumi.agents.runtime.subagents import subagent_service_if_started
        from lumi.agents.runtime.subagents.service import result_notification

        notifications = get_task_registry().notification_queue.drain_for(thread_id)
        if service := subagent_service_if_started():
            deliveries = service.store.pending_deliveries(thread_id)
            if deliveries:
                ids = [delivery["delivery_id"] for delivery in deliveries]
                self._subagent_delivery_ids[thread_id] = ids
                service.store.presented(thread_id, ids)
                notifications.extend(
                    result_notification(delivery) for delivery in deliveries
                )
        return notifications

    def has_notifications(self, thread_id: str) -> bool:
        """是否有归属该 thread 的待发送通知——轮询方取锁前的廉价快查。

        按 thread 快查与按 thread 认领配套：全局非空但都归属别的会话时，
        轮询方不该为此空抢一次 run 锁。
        """
        from lumi.agents.runtime.subagents import subagent_service_if_started

        service = subagent_service_if_started()
        return get_task_registry().notification_queue.has_for(thread_id) or bool(
            service and service.store.has_deliveries(thread_id)
        )

    async def reconcile_subagent_deliveries(self) -> None:
        """Ack only receipts actually committed to the parent's checkpoint history.

        A crash between that commit and this ack is reconciled before re-delivery;
        compressed messages can still be found in the earlier checkpoints.
        """
        from lumi.agents.runtime.subagents import subagent_service_if_started

        service = subagent_service_if_started()
        if service is None or self.graph is None:
            return
        pending = {
            d["delivery_id"]
            for d in service.store.pending_deliveries(self.current_thread_id)
            if d["delivery_state"] == 2
        }
        if not pending:
            return

        def consume(snapshot) -> None:
            found = set()
            for message in (snapshot.values or {}).get("messages", []):
                found.update(
                    message.additional_kwargs.get("lumi", {}).get(
                        "subagent_deliveries", []
                    )
                )
            received = pending & found
            if received:
                service.store.acknowledge(self.current_thread_id, list(received))
                pending.difference_update(received)

        consume(await self.graph.aget_state(self._config))
        if pending:
            async for snapshot in self.graph.aget_state_history(self._config):
                consume(snapshot)
                if not pending:
                    break

    def drain_notification_hint(self, thread_id: str) -> str:
        """取出后台任务完成通知并拼成注入提示文本；无通知返回空串。"""
        notifications = self.drain_notifications(thread_id)
        if not notifications:
            return ""
        return compose_notification_hint(notifications)

    async def close(self) -> None:
        """清理本实例持有的资源。

        MCP / 后台任务等真正进程级共享资源由 shutdown_shared_runtime() 在进程退出时
        统一关闭——一个进程承载多条 WS 连接，单连接断开不能拆除其它连接还在用的它们。
        但本会话当前 thread 的持久 shell 是会话私有（按 thread_id 键），断连即回收，否则
        长跑 serve 会按 thread 累积孤儿 bash 进程（shell 改为按会话分后的回收点）。
        """
        if self._agent is not None:
            await self._agent.aclose()
        await get_shell_session_manager().close_session(self.current_thread_id)

    # 网络瞬态错误：流式传输中途断连可自动重试。anthropic SDK 底层是 httpx2，
    # 其异常与 httpx 无继承关系，两套都得列
    _TRANSIENT_NETWORK_ERRORS = (
        httpx.RemoteProtocolError,
        httpx.ConnectError,
        httpx.ReadError,
        httpx2.RemoteProtocolError,
        httpx2.ConnectError,
        httpx2.ReadError,
    )

    async def _stream(
        self, input_data, *, snapshot: StateSnapshot | None = None
    ) -> AsyncGenerator[BridgeEvent, None]:
        """核心流式处理 - yield BridgeEvent

        Args:
            input_data: 输入数据（消息或 Command）
        """
        # 本轮内注册的后台任务归属当前 thread，使完成通知能路由回本会话
        current_thread_id.set(self.current_thread_id)
        # 在 try 之前声明：finally 恒要注销它，而 try 里有早退分支
        run_control: RunControl | None = None
        try:
            graph = self._agent.graph

            set_project_source(lambda: Path(self.workspace_dir))
            set_run_config_hooks(self._config_hooks)

            # MCP 池后台就位/换代后，轮首重建工具列表（后台加载不阻塞就绪的配套拼图：
            # 会话秒开，工具在池加载完成后的下一轮自然可用；配置作废换代同理）。
            # 先自查进程外写入（agent 跑 `lumi mcp` / 手改文件没有 RPC 通知）——
            # 配置变了则换代，随即被下面的版本号比对接住
            if self._context is not None:
                await refresh_pool_config(self._mcp_project)
                if pool_generation(self._mcp_project) != self._mcp_gen:
                    self._context.tools = await self._build_tools()
                    logger.info(
                        "[AgentBridge] MCP 池换代，工具列表已重建（%d 个工具）",
                        len(self._context.tools),
                    )

            # 中断轮残留（待执行节点但无 interrupt）就地修复：补悬空配对 / 清 ptl_retry
            await self._recover_stale_state(graph, snapshot)

            # 协作式停机：进程要退出时 drain_all 让本轮在 super-step 边界干净停下，
            # 停在完整 checkpoint 上（见 agents/core/run_control.py）
            run_control = RunControl()
            register(run_control)

            for attempt in range(MAX_STREAM_RETRIES + 1):
                try:
                    # 首次使用原始 input；重试时传 None，
                    # LangGraph 从 checkpoint 恢复执行待定节点
                    stream_input = input_data if attempt == 0 else None
                    # 每次重试都从**当前** _config 重建：上一次的 finally 刚 pop 掉
                    # checkpoint_id，快照一次会让重试仍钉在旧 checkpoint 上重放
                    stream_config = with_run_control(self._config, run_control)
                    try:
                        async for event in graph.astream_events(
                            stream_input,
                            stream_config,
                            context=self._context,
                            version="v2",  # 锁死版本：on_custom_event 浮现 + parent_ids 依赖此契约
                        ):
                            for evt in self._translate_event(event):
                                yield evt
                    finally:
                        # 清除 rewind 或恢复时设置的 checkpoint_id，
                        # 确保后续 aget_state 获取最新 checkpoint
                        self._config["configurable"].pop("checkpoint_id", None)

                    # 流正常结束：buffer 使命完成即清（取消到不了这行，不与写回竞争；
                    # 不清则每个闲置会话钉住末条长回复的碎片列表）
                    self._reset_partial_buffer()
                    break

                except GraphDrained as e:
                    # 协作式停机：图停在 super-step 边界、checkpoint 完整、next 指向
                    # 待执行节点。不重试（进程正在退出），也不报错——下一轮开跑前由
                    # _recover_stale_state 按中断轮收尾。只发 MESSAGE_COMPLETE 收口半截
                    # 气泡，不发 turn.complete：进程正在退出，连接随之断开。
                    logger.info("[AgentBridge] 图已优雅停机：%s", e)
                    self._reset_partial_buffer()
                    yield BridgeEvent(kind=EventKind.MESSAGE_COMPLETE)
                    return

                except self._TRANSIENT_NETWORK_ERRORS as e:
                    if attempt >= MAX_STREAM_RETRIES:
                        raise
                    wait = RETRY_BASE_WAIT * (attempt + 1)
                    logger.warning(
                        "[AgentBridge] 网络瞬态错误 (%s)，%ds 后重试 (%d/%d)",
                        type(e).__name__,
                        wait,
                        attempt + 1,
                        MAX_STREAM_RETRIES,
                    )
                    # 结束前端未完成的 assistant message，避免残留碎片
                    yield BridgeEvent(kind=EventKind.MESSAGE_COMPLETE)
                    # 用 STREAM_TOKEN 显示重试提示（不使用 ERROR，因为它会终止 run）
                    retry_msg = (
                        f"\n\n*网络连接中断，{wait}s 后自动重试 "
                        f"({attempt + 1}/{MAX_STREAM_RETRIES})…*\n\n"
                    )
                    yield BridgeEvent(kind=EventKind.MESSAGE_DELTA, text=retry_msg)
                    yield BridgeEvent(kind=EventKind.MESSAGE_COMPLETE)
                    await asyncio.sleep(wait)

            # 流正常结束（在途审批不再跨流中断）→ 收尾 turn.complete
            yield await self._turn_complete_event()

        except asyncio.CancelledError:
            logger.info("[AgentBridge] 流式任务被取消")
            raise
        except OutputLimitError as e:
            self._reset_partial_buffer()
            yield BridgeEvent(
                kind=EventKind.ERROR, error=str(e), data={"discard_current": True}
            )
        except Exception as e:
            err_type = type(e).__qualname__
            err_module = type(e).__module__ or ""
            cause = e.__cause__
            cause_info = f", cause={type(cause).__qualname__}: {cause}" if cause else ""
            logger.error(
                "[AgentBridge] 流式事件错误: [%s.%s] %s%s",
                err_module,
                err_type,
                e,
                cause_info,
                exc_info=True,
            )
            # 半截回复随本轮作废：留着的话，下一轮首个 CallModel 前按停会把它当成
            # 本轮的中断回复写进 checkpoint
            self._reset_partial_buffer()
            yield BridgeEvent(kind=EventKind.ERROR, error=f"[{err_type}] {e}")
        finally:
            self._active_web_searches.clear()
            # 本轮结束（正常 / 取消 / 出错都算）→ 注销 drain 登记，别让停机信号
            # 发给早已跑完的运行
            if run_control is not None:
                unregister(run_control)
            try:
                await self.reconcile_subagent_deliveries()
            except Exception:
                logger.exception("子代理结果确认失败，保留待投递记录")

    def _translate_event(self, event: dict) -> Iterator[BridgeEvent]:
        """一条 astream_events(v2) 原始事件 → 零到多条 BridgeEvent。

        纯翻译，不做 I/O；随手维护三份轮内追踪态：子代理 run 登记、主链半截回复
        buffer、挂起审批留底。
        """
        kind = event.get("event", "")
        run_id = event.get("run_id", "")
        parent_ids = event.get("parent_ids", [])

        parent_id = self._resolve_subagent_parent(run_id, parent_ids)
        # 主链 CallModel 事件（半截回复 buffer 只认它）
        is_main = not parent_id and self._is_main_call_model(event)

        # agent 工具 run 登记（放在匹配之后，
        # 确保 agent 自身的 on_tool_start 不会自匹配）
        self._track_agent_run(kind, event.get("name", ""), run_id)

        # 压缩节点(Compact)内部的摘要 LLM 调用：不作为 message.* 流出
        # （astream_events 会把它逐字浮现成 on_chat_model_stream，否则摘要
        # 全文会泄漏成助手回答），改用 compaction.status 驱动「正在压缩」指示。
        # 对齐 claude-code：压缩调用内部消费 + 'compacting' 状态，不进用户流。
        if kind.startswith("on_chat_model") and (
            event.get("metadata", {}).get("langgraph_node") == "Compact"
        ):
            # start→压缩开始、end/error→结束；stream 直接丢弃（摘要不外泄）
            if kind != "on_chat_model_stream":
                yield BridgeEvent(
                    kind=EventKind.COMPACTION_STATUS,
                    data={"active": kind == "on_chat_model_start"},
                )
            return

        if kind == "on_chat_model_start":
            if is_main:
                # 一轮多次模型调用：已完成的调用由节点返回落库，
                # buffer 只代表当前在途的这一次
                self._reset_partial_buffer()
            yield BridgeEvent(
                kind=EventKind.MESSAGE_START,
                parent_run_id=parent_id,
            )

        elif kind == "on_chat_model_stream":
            chunk = event.get("data", {}).get("chunk")
            if chunk:
                usage = extract_usage(chunk)
                thinking = extract_thinking_content(chunk)
                if thinking:
                    yield BridgeEvent(
                        kind=EventKind.THINKING_DELTA,
                        text=thinking,
                        usage_metadata=usage,
                        parent_run_id=parent_id,
                    )
                for ws in extract_streaming_search_starts(chunk):
                    seen = self._active_web_searches.setdefault(run_id, {})
                    if ws["id"] not in seen:
                        seen[ws["id"]] = bool(ws["query"])
                        yield BridgeEvent(
                            kind=EventKind.TOOL_START,
                            name="web_search",
                            args={"query": ws["query"]} if ws["query"] else {},
                            tool_call_id=ws["id"],
                            parent_run_id=parent_id,
                        )
                text = extract_text_content(getattr(chunk, "content", ""))
                if text:
                    if is_main:
                        self._partial_chunks.append(text)
                        if not self._partial_msg_id and chunk.id:
                            self._partial_msg_id = chunk.id
                    yield BridgeEvent(
                        kind=EventKind.MESSAGE_DELTA,
                        text=text,
                        usage_metadata=usage,
                        parent_run_id=parent_id,
                    )
                elif not thinking and self._has_tool_call_chunk(chunk):
                    yield BridgeEvent(
                        kind=EventKind.TOOL_GENERATING,
                        usage_metadata=usage,
                        parent_run_id=parent_id,
                    )

        elif kind == "on_chat_model_end":
            output = event.get("data", {}).get("output")
            started_searches = self._active_web_searches.pop(run_id, {})
            ended_searches = extract_web_searches(output) if output else []
            completed_ids: set[str] = set()
            # 流式阶段已开始的服务端搜索先原地收尾（在正文之前）
            for ws in ended_searches:
                ws_id = ws["id"]
                if ws_id in started_searches:
                    completed_ids.add(ws_id)
                    body = format_search_output(ws["sources"])
                    if ws["query"] and not started_searches[ws_id]:
                        body = f"{ws['query']}\n\n{body}" if body else ws["query"]
                    yield BridgeEvent(
                        kind=EventKind.TOOL_COMPLETE,
                        name="web_search",
                        output=body,
                        tool_call_id=ws_id,
                        parent_run_id=parent_id,
                    )
            for ws_id in started_searches:
                if ws_id not in completed_ids:
                    yield BridgeEvent(
                        kind=EventKind.TOOL_COMPLETE,
                        name="web_search",
                        output="",
                        tool_call_id=ws_id,
                        parent_run_id=parent_id,
                    )
            # 用量只认主链 CallModel 与子代理：AutoClassify / 工具内 / goal 判官等内部
            # 调用的 usage 会覆盖前端上下文环，造成读数在两次调用间来回跳
            counted = output and (is_main or parent_id)
            usage = extract_usage(output) if counted else None
            yield BridgeEvent(
                kind=EventKind.MESSAGE_COMPLETE,
                usage_metadata=usage,
                parent_run_id=parent_id,
                message_id=(getattr(output, "id", "") or "") if is_main else "",
            )
            # 仅在末尾才返回搜索元数据的模型（如 Gemini grounding_metadata），在正文收口后补发完整工具项
            for ws in ended_searches:
                ws_id = ws["id"]
                if ws_id in started_searches:
                    continue
                yield BridgeEvent(
                    kind=EventKind.TOOL_START,
                    name="web_search",
                    args={"query": ws["query"]} if ws["query"] else {},
                    tool_call_id=ws_id,
                    parent_run_id=parent_id,
                )
                yield BridgeEvent(
                    kind=EventKind.TOOL_COMPLETE,
                    name="web_search",
                    output=format_search_output(ws["sources"]),
                    tool_call_id=ws_id,
                    parent_run_id=parent_id,
                )

        elif kind == "on_chat_model_error":
            for ws_id in self._active_web_searches.pop(run_id, {}):
                yield BridgeEvent(
                    kind=EventKind.TOOL_COMPLETE,
                    name="web_search",
                    output="",
                    tool_call_id=ws_id,
                    is_error=True,
                    parent_run_id=parent_id,
                )

        elif kind == "on_tool_start":
            name = event.get("name", "unknown")
            yield BridgeEvent(
                kind=EventKind.TOOL_START,
                name=name,
                args=tool_event_args(event),
                tool_call_id=tool_event_call_id(event),
                parent_run_id=parent_id,
                run_id=run_id if name == "agent" else "",
            )

        elif kind in ("on_tool_end", "on_tool_error"):
            name = event.get("name", "unknown")
            data = event.get("data", {})
            if kind == "on_tool_error":
                # 抛错也需结束工具行；GraphBubbleUp 是图控制流，不是真失败。
                err = data.get("error", "")
                if isinstance(err, GraphBubbleUp):
                    return
                output, is_error = f"工具执行失败: {err}", True
            else:
                output = data.get("output", "")
                is_error = getattr(output, "status", None) == "error"
                if isinstance(output, Command):
                    msgs = (output.update or {}).get("messages", [])
                    if msgs and hasattr(msgs[0], "content"):
                        is_error = getattr(msgs[0], "status", None) == "error"
                        output = msgs[0].content
                    else:
                        output = ""
                elif hasattr(output, "content"):
                    output = output.content
            yield BridgeEvent(
                kind=EventKind.TOOL_COMPLETE,
                name=name,
                output=str(output) if output else "",
                is_error=is_error,
                tool_call_id=tool_event_call_id(event),
                parent_run_id=parent_id,
                run_id=run_id if name == "agent" else "",
            )

        elif kind == "on_custom_event" and event.get("name") == LUMI_INJECT_EVENT:
            yield BridgeEvent(kind=EventKind.MESSAGE_INJECTED, data=event.get("data"))

        elif kind == "on_custom_event" and event.get("name") == LUMI_MODEL_RETRY_EVENT:
            if not parent_id:
                self._reset_partial_buffer()
            yield BridgeEvent(
                kind=EventKind.MESSAGE_RETRY,
                parent_run_id=parent_id,
            )

        elif kind == "on_custom_event" and event.get("name") == LUMI_APPROVAL_EVENT:
            # 在途审批：节点 / ask 工具经 broker 发出的审批请求在此浮现
            # 成卡片（内联流出，节点随后才挂起）。parent_run_id 复用流式
            # 归属——子 / 外部 agent 的审批白嫖 custom event 自带的 parent_ids。
            data = event.get("data", {}) or {}
            if data.get("type") == "ask":
                approval_evt = BridgeEvent(
                    kind=EventKind.CLARIFY,
                    data=data,
                    parent_run_id=parent_id,
                )
            else:  # tool_approval：bridge 层富化权限评估 / 选项
                approval_evt = BridgeEvent(
                    kind=EventKind.APPROVAL,
                    data=enrich_tool_approval(data),
                    parent_run_id=parent_id,
                )
            # 留底供 WS 重连重发（节点续跑/被拒时由 resolve/reject 清理）
            aid = data.get("approval_id", "")
            if aid:
                self._pending_approval_events[aid] = approval_evt
            yield approval_evt

    def _track_agent_run(self, kind: str, name: str, run_id: str) -> None:
        """派生子代理的工具开始时登记 run_id，供子代理事件归属
        （_resolve_subagent_parent）。工具清单单源在 SUBAGENT_SPAWNING_TOOLS。

        工具结束时刻意不移除：后台子代理在工具立即返回后仍继续产生事件
        （asyncio.create_task 继承父 run 上下文），移除会令其祖先匹配落空、事件以
        parent_id="" 泄漏进主流（截断主回复气泡、散落工具卡）。归属按祖先链匹配，
        保留已结束的 run_id 不会误挂无关事件；集合每轮开始时清空。
        """
        if kind == "on_tool_start" and name in SUBAGENT_SPAWNING_TOOLS:
            self._active_agent_runs.add(run_id)

    @staticmethod
    def _is_main_call_model(event: dict) -> bool:
        """事件是否来自主链 CallModel 节点（排除 Compact/AutoClassify 等内部链）。"""
        return event.get("metadata", {}).get("langgraph_node") == "CallModel"

    async def finalize_cancelled_stream(self, gen: AsyncGenerator) -> None:
        """stop 硬取消后的统一图收尾（desktop / IM 渠道各取消·异常分支裸 await 即可）。

        先确定性关闭事件生成器——取消可能落在消费侧 send 上，此时生成器停在
        yield、图还活着，靠 GC 关闭时机不可控，会与下一轮的 checkpoint 写入
        竞争；图停稳后再写回中断残留。shield 在方法内部：二次 stop / 切会话的
        重复取消打不断收尾，调用方无需任何包裹。
        """

        async def close_then_persist() -> None:
            with suppress(Exception):
                await gen.aclose()
            await self.persist_partial_reply()

        with suppress(asyncio.CancelledError):
            await asyncio.shield(close_then_persist())

    async def persist_partial_reply(self) -> None:
        """把中断残留一次写回 checkpoint（经 finalize_cancelled_stream 调用）。

        CallModel 未返回时那条 AIMessage 从未进 state——前端已显示的半截回复
        下一轮就凭空消失。只写正文（半截 thinking / tool_call 不进历史）。历史里
        若还挂着未应答的 tool_calls（cancel 落在工具执行期间），同一次写入里先补
        配对 ToolMessage 再接半截——单次有序写入，不依赖下一轮修复的顺序。

        防写重按消息 id：cancel 落在「模型流完、节点已落库」之后时，buffer 对应的
        消息已在历史里（同 id），跳过。此预检是承重墙：同 id 写入会让 messages 通道
        拿半截**替换**整条全文，不是兜底（DeltaChannel 的批量 reducer 同此语义，
        锁在 tests/test_delta_channel.py）。id 缺失（个别方言 provider）退回
        文本判重：经 extract_text_content 对比末条 AIMessage（str/block-list 通吃）。
        """
        text = "".join(self._partial_chunks)
        msg_id = self._partial_msg_id
        self._reset_partial_buffer()
        if not text:
            return
        try:
            graph = self._agent.graph
            state = await graph.aget_state(self._config)
            messages = state.values.get("messages", [])
            if msg_id and any(m.id == msg_id for m in messages):
                return
            last_ai = next(
                (m for m in reversed(messages) if isinstance(m, AIMessage)), None
            )
            if (
                not msg_id
                and last_ai is not None
                and text in extract_text_content(last_ai.content)
            ):
                return
            new_messages: list = build_reject_messages(
                dangling_tool_calls(messages), content=_INTERRUPTED_TOOL_NOTE
            )
            new_messages.append(
                AIMessage(
                    content=text,
                    id=msg_id or None,
                    additional_kwargs={"lumi": {"interrupted": True}},
                )
            )
            await self.flush_offline({"messages": new_messages}, graph)
            logger.info("[AgentBridge] 已写回被中断的半截回复（%d 字符）", len(text))
        except Exception:
            logger.error("[AgentBridge] 半截回复写回失败", exc_info=True)

    def _reset_partial_buffer(self) -> None:
        """半截 buffer 成对重置（分片 + 消息 id 必须同步清，单一入口防脱钩）。"""
        self._partial_chunks = []
        self._partial_msg_id = ""

    def _resolve_subagent_parent(self, run_id: str, parent_ids: list[str]) -> str:
        """事件的子代理归属：祖先链中「最浅」的活跃 agent run，无则空串。

        parent_ids 为 root→直接父顺序（见 langchain event_stream._get_parent_ids），
        故正序首个命中的活跃 run 即主 agent 直接派生的顶层子代理。多层委派时孙及
        更深活动据此统一归并到该顶层子代理，避免从无序集合任取导致的随机错挂/丢弃。
        排除自身 run_id，避免 agent 工具的 on_tool_start 把自己误判为子代理事件。
        """
        active = self._active_agent_runs
        # 无活跃子代理（普通对话的绝大多数事件）/ 无祖先链时直接早退，
        # 避免在 token 级流式热路径上对 parent_ids 空跑生成器。
        if not active or not parent_ids:
            return ""
        return next(
            (pid for pid in parent_ids if pid != run_id and pid in active),
            "",
        )

    async def _turn_complete_event(self) -> BridgeEvent:
        """流结束后的收尾事件：从 state 末条 AI message 取完整 usage（含 cache 详情）。

        在途审批不再跨流中断，故流跑完即一轮结束，无需检测挂起态。
        """
        fork_point = None
        try:
            state = await self._agent.graph.aget_state(self._config)
            usage = last_ai_usage(state)
            messages = state.values.get("messages", [])
            if messages and can_fork_message(messages[-1]):
                fork_point = {
                    "message_id": history_message_ids(messages)[-1],
                    "checkpoint_id": state.config["configurable"]["checkpoint_id"],
                }
        except Exception as e:
            logger.error(
                "[AgentBridge] 取 turn.complete usage 失败: %s", e, exc_info=True
            )
            usage = None
        return BridgeEvent(
            kind=EventKind.TURN_COMPLETE,
            usage_metadata=usage,
            data={"fork_point": fork_point} if fork_point else None,
        )

    # ── 在途审批应答（委派 ApprovalBroker）──

    def resolve_approval(self, approval_id: str, value) -> bool:
        """会话层收到 resume 应答时唤醒挂起的审批 / 提问（非流式控制路径）。

        value 形状：tool_approval 为 dict
        {decision, message?, set_tool_mode?}；ask 为答案字符串 / ASK_CANCELLED。
        返回是否命中一个未决请求（未命中=审批已被 stop/切会话收尾）。
        """
        self._pending_approval_events.pop(approval_id, None)
        return self._broker.resolve(approval_id, value)

    def reject_pending(self) -> int:
        """以拒绝收尾当前轮全部挂起审批（stop / 切会话）——本轮干净完成、保留历史。

        返回处理数；为 0 表示当前无挂起审批（轮在流生成中途），调用方据此回退到硬取消。
        """
        self._pending_approval_events.clear()
        return self._broker.reject_all()

    def pending_approval_events(self) -> list[BridgeEvent]:
        """当前挂起审批/澄清的对外事件快照，供 WS 重连后重发卡片（顺序即发出顺序）。"""
        return list(self._pending_approval_events.values())

    # ── 残留状态恢复 ──

    async def _recover_stale_state(
        self, graph: CompiledStateGraph, state: StateSnapshot | None = None
    ) -> None:
        """就地修复中断轮残留的图状态。

        stop 硬取消（或异常）后 checkpoint 会残留待执行节点且无 interrupt。
        带新输入调用会从 START 起新 run 并保留已落库消息，无需回退——回退
        会把已执行完的工具结果（如子 agent 跑完的产出）一并丢掉。需要修的
        残留只有两种：AIMessage 挂着未应答的 tool_calls（补配对 ToolMessage
        收干净；悬空 ≠ 未执行，见措辞）、ptl_retry flag 残留（清掉）。
        """
        try:
            if state is None:
                state = await graph.aget_state(self._config)
        except Exception:
            logger.warning(
                "[AgentBridge] 无法获取图状态进行残留检测，跳过恢复",
                exc_info=True,
            )
            return

        if not state.next:
            return

        has_interrupts = any(intr for task in state.tasks for intr in task.interrupts)
        if has_interrupts:
            return

        dangling = dangling_tool_calls(state.values.get("messages", []))

        update: dict = {}
        if state.values.get("ptl_retry"):
            # 中断落在 PTL 强制压缩期间会把 flag 留在 checkpoint——不清掉的话
            # 下一轮 Compact 见 flag 绕过阈值门无条件有损压缩
            update["ptl_retry"] = False
        if dangling:
            update["messages"] = build_reject_messages(
                dangling, content=_INTERRUPTED_TOOL_NOTE
            )
        if not update:
            return

        logger.info(
            "[AgentBridge] 中断轮残留就地修复：%d 个未应答 tool_call%s",
            len(dangling),
            "，清 ptl_retry" if "ptl_retry" in update else "",
        )
        await self.flush_offline(update, graph)

    @staticmethod
    def _has_tool_call_chunk(chunk) -> bool:
        """AIMessageChunk 是否含工具调用数据（原生 tool_call_chunks 或方言 additional_kwargs）。"""
        return bool(chunk.tool_call_chunks or chunk.additional_kwargs.get("tool_calls"))
