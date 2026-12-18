import events from '@protocol/events.json'

// 事件名/方法名从协议事实来源 protocol/events.json derive，无需手写同步。
// 不留 (string & {}) 逃生口——否则任何字符串都可赋值，tsc 对事件名拼写错误失明。
type WireEventType = keyof typeof events.events
export type RpcMethod = keyof typeof events.methods

// LangChain usage_metadata 快照（事件 payload 里附带）。字段在不同 provider /
// 流式 vs 非流式补发下可能缺失，故全部可选；索引签名兜底未列出的 provider 私货字段。
export interface Usage {
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  input_token_details?: { cache_read?: number; [k: string]: number | undefined }
  [k: string]: unknown
}

// ask 工具的单个澄清问题（clarify.request，对齐后端 ask.py 的 _question_payload）。
// options 末项 label 为空 = 自定义输入占位。
export interface Question {
  id?: number
  question: string
  header?: string
  options: { label: string; description?: string }[]
  multiSelect?: boolean
}

// 审批请求里的单个工具调用摘要（approval.request）。
export interface ToolCallBrief {
  id?: string
  name?: string
  args?: unknown
  warnings?: string[]
  [k: string]: unknown
}

// 每个事件名 → payload 形状的单一映射。穷尽检查在下方 WireEvent：它按 events.json 的
// 全部事件名索引本表，漏写任一个 tsc 即报错（别给本表加 Record 索引签名——那会让漏写
// 的键静默落到签名上，检查失效）。events.json 承载语言中立的同构契约。
export interface WireEventPayloads {
  'subagent.event': { agent_id: string; turn_id: string; seq: number; event_type: string; data: Record<string, unknown> }
  'gateway.ready': {
    version: string
    reply_quotes?: boolean
    protocol: number
    model: string
    workspace: string
    workspace_bound: boolean
    running: boolean
    run_started_at: number | null
  }
  'turn.start': { message_id: string; files?: string[] } // files：本轮附件的后端路径（含落盘的粘贴图片）
  'message.start': Record<string, never>
  'message.delta': { text: string; usage?: Usage }
  'thinking.delta': { text: string; usage?: Usage }
  'message.complete': { usage?: Usage; message_id?: string }
  'message.retry': Record<string, never>
  // 运行中插话已注入（工具边界 / 轮后另起一轮）：托盘里对应的待插入消息移入消息流
  'message.injected': { message_ids: string[] }
  'tool.generating': Record<string, never>
  'compaction.status': { active: boolean }
  'tool.start': { name: string; args: unknown; tool_call_id: string; run_id?: string }
  'tool.complete': { name: string; output: string; tool_call_id: string; is_error?: boolean }
  'clarify.request': { approval_id: string; questions: Question[] }
  'approval.request': {
    approval_id: string
    tool_calls: ToolCallBrief[]
  }
  'turn.complete': { usage?: Usage; fork_point?: ForkPoint }
  error: { message: string; discard_current?: boolean }
  'cron.result': {
    job_id: string
    job_name: string
    status: string
    output: string
    started_at: string
    duration_ms: number
    thread_id: string // 空串=本次执行无可跳转会话（无 checkpointer / 已被清理）
  }
  'cron.running': { runs: { job_id: string; thread_id: string; started_at: string }[] }
  'cron.jobs': Record<string, never>
  'bg_tasks.update': { tasks: BgTask[] }
  'channel.activity': { thread_id: string; channel: string }
  'session.title': { thread_id: string; title: string }
  'mcp.status': { project: string; servers: McpServerStatus[] }
  'env.progress': { target: string; phase: string; percent: number }
  'env.state': {
    tools: EnvToolStatus[]
    target: string
    bin_dir: string
    error?: { target: string; message: string }
  }
  'agents.changed': { project: string }
  'term.output': { term_id: string; seq: number; data: string }
  'term.exit': { term_id: string; exit_code: number }
  'ports.listening': { ports: ListeningPort[] }
}

export interface TerminalSummary {
  term_id: string
  title: string
  workspace: string
  alive: boolean
  pid?: number
}

export interface TerminalSnapshot {
  term_id: string
  title: string
  workspace: string
  alive: boolean
  seq: number
  buffer: string
}

export interface ListeningPort {
  port: number
  pid: number
  process: string
}

export interface PortForwardEntry {
  remotePort: number
  localPort: number
  active: boolean
  process: string
  source: 'manual' | 'auto'
}

export interface MachinePortsState {
  machine: string
  autoForward: boolean
  forwards: PortForwardEntry[]
  candidates: ListeningPort[]
  addedAuto?: PortForwardEntry | null
}

// env_install 的安装目标：核心工具为机器级；feishu-skills 装到 project 的 .lumi/skills/；
// officecli 机器级（Office 预览转换），由预览面板就地安装
export type EnvInstallTarget = 'all' | 'uv' | 'rg' | 'node' | 'lark-cli' | 'officecli' | 'feishu-skills'

// MCP 池加载结果（mcp.status 事件 / get_mcp_status RPC 共用形状）
export type McpServerStatus = { name: string; ok: boolean; tools?: number; error?: string }

// 环境工具箱（env_status RPC / env.state 事件共用形状，后端 gateway/toolbox.py）。
// source：system=用户自装（永不覆盖）、toolbox=Lumi 托管（<配置目录>/bin）
type EnvToolSource = 'system' | 'toolbox' | 'missing'
export interface EnvToolStatus {
  name: string
  source: EnvToolSource
  version: string
  path: string
}
export interface EnvStatus {
  tools: EnvToolStatus[]
  // 进行中的安装 target（空 = 空闲），面板打开时据此恢复进行中态
  installing: string
  // 该机器工具箱安装目录的绝对路径（后端给真值，前端不拼 ~/.lumi）
  bin_dir: string
}

export type ExternalAgentName = 'codex' | 'claude'
// env.progress payload 去掉 target 的形状，进度状态机与进度条组件共用
export type EnvProgress = { phase: string; percent: number }

// 判别联合：按 type 收窄到对应 payload。任意 payload 都可能附带 parent_run_id
// （非空=属于某子代理，见 events.json events_note）。
export type WireEvent = {
  [K in WireEventType]: {
    type: K
    session_id?: string
    payload: WireEventPayloads[K] & { parent_run_id?: string }
  }
}[WireEventType]

// 渲染项模型（前端聊天流的最小单元）
// 非图片附件：只引用绝对路径，气泡里渲染成文件胶囊
export interface AttachedFile {
  path: string
  name: string
}

export interface ForkPoint {
  message_id: string
  checkpoint_id: string
}

export interface ForkSessionResult {
  thread_id: string
  title: string
  workspace_dir: string
}

export type ReplyQuote = {
  text: string
  comment: string
  source: {
    messageId: string
    bodyOffsets: { startOffset: number; endOffset: number }
    domText?: string
    turn?: number
    question?: string
  }
}

export type Item =
  // sender：IM 渠道消息的发送者（desktop 消息无）；ts：所有用户消息的发送时刻（毫秒，
  // 底层统一落库）。气泡头渲染「李雷 · 14:02」或仅时间
  // messageId：后端 HumanMessage id（load_history 下发），时间旅行截断锚点；本轮乐观插入的没有
  // arrival：仅本地新消息持有的稳定入场标记，上锚不换 React key，历史水合不携带
  // landed：运行中插话刚注入消息流（挂载时放一次落地光晕；重载历史后不再有）
  | { id: string | number; kind: 'user'; text: string; quotes?: ReplyQuote[]; images?: string[]; files?: AttachedFile[]; sender?: string; ts?: number; messageId?: string; landed?: boolean; arrival?: { id: number } }
  | { id: string | number; kind: 'assistant'; text: string; streaming: boolean; forkPoint?: ForkPoint; arrival?: { id: number } }
  | {
      id: string | number
      kind: 'tool'
      toolCallId: string
      name: string
      args: unknown
      output: string
      done: boolean
      historyGroup?: string // 分页向前合并工具组时保留原组身份和展开状态
      error?: boolean
      // 子代理（name==='agent'）专用：自身 run_id（子工具事件经 parent_run_id 归属到此）、
      // 内部工具调用流、token 累计（来自子代理 message.complete 的 usage）
      runId?: string
      children?: SubTool[]
      inTok?: number
      outTok?: number
    }
  | { id: string | number; kind: 'notice'; text: string }

export type ToolItem = Extract<Item, { kind: 'tool' }>

// 子代理内部的一次工具调用（不展开 output/diff，只展示调了什么）
export interface SubTool {
  toolCallId: string
  name: string
  args: unknown
  done: boolean
  error?: boolean
}

// 项目：手动登记的工作目录（~/.lumi/projects.json，按 last_used 降序下发）
export interface Project {
  name: string
  path: string
  last_used: number
  default?: boolean
}

// ── 项目主页（对齐后端 gateway/project_config.py）──
// 资源类别：技能（目录）/ 子 Agent（单 md）/ 提示词（SOUL|AGENTS）/ 记忆（只读）
export type ProjectResourceKind = 'skill' | 'agent' | 'prompt' | 'memory'

// SOUL 按层解析；AGENTS 直接读取项目根文件。source='' 表示未配置；body 用于预览
interface ProjectPromptInfo {
  name: 'SOUL' | 'AGENTS'
  source: '' | 'project' | 'global' | 'builtin'
  path: string
  content: string
  body: string
}

// source：builtin=内置 / global=进程配置层 / project=项目资源（含根目录 AGENTS.md）
export interface ProjectOverview {
  external_agents: Partial<Record<ExternalAgentName, boolean>>
  prompts: ProjectPromptInfo[]
  skills: { name: string; description: string; source: string; builtin: boolean }[]
  agents: { name: string; description: string; tools: string[]; source: string; builtin: boolean; executor?: 'lumi' | 'codex' | 'claude_code' }[]
  memory: { name: string; size: number }[]
}

// project_resource_read 返回：content=原文（编辑用），body=剥好 frontmatter 的正文
// （阅读视图用，剥离单点在后端）；skill 额外带目录内 md 文件清单
export interface ProjectResource {
  content: string
  body: string
  files?: string[]
  builtin?: boolean
  source?: string
  path?: string
  missing?: boolean // memory：索引里还有链接但文件已被删
  native?: boolean
}

// 斜杠命令（对齐后端 list_commands：当前为技能命令）
export interface SlashCommand {
  name: string
  description: string
  type: string
}

// 模型供应商 profile（对齐后端 provider_store.ProviderProfile）：一套连接挂多个模型
export type ProviderProtocol = 'openai' | 'responses' | 'anthropic' | 'gemini'

export interface ProviderProfile {
  protocol?: ProviderProtocol
  compatibility?: string
  preset?: string
  // 按模型的协议覆盖（仅 OpenAI 同族 openai ↔ responses，只存与默认协议不同的项）。
  protocols?: Record<string, ProviderProtocol>
  id: string
  name: string
  base_url: string
  api_key: string
  models: string[]
  // 按模型的思考能力与当前档位（list_providers 附带，来自 models.dev）。
  // control 决定渲染形态：none 不渲染 / effort 档位列表 / toggle 开关。
  thinking?: Record<
    string,
    { control: 'none' | 'effort' | 'toggle'; levels: string[]; effort: string }
  >
  // 按模型的**生效**上下文窗口（tokens）：用户覆盖 > models.dev 探测。0 = 两者皆无。
  context_window?: Record<string, number>
  // 按模型的用户覆盖值（0 / 缺省 = 没填，跟随探测）。与 save_provider 的入参同名同义，
  // 故 list 结果可原样回传。
  context?: Record<string, number>
  max_tokens?: Record<string, number>
  // 按模型的 models.dev 探测值（0 = 未探测到），做编辑表单的占位符与说明。
  probe?: Record<string, ModelLimits>
  // 按模型的用户指定 models.dev 条目 id（'' / 缺省 = 跟随自动匹配）。与 save_provider
  // 的入参同名同义，故 list 结果可原样回传。
  catalog?: Record<string, string>
  // 按模型的**生效**目录条目与它的来源。fuzzy = 按字符相似度猜的，必须与 exact 分开
  // 显示——猜错时上下文窗口、输出上限、思考档位会一起取自另一个模型。
  match?: Record<string, CatalogMatch>
  // 按模型的原生内置搜索开关（仅支持内置搜索的连接下有效，默认开启）。
  web_search?: Record<string, boolean>
  // 测试实测确认不支持联网搜索的模型名（强制关闭，改连接或重测通过后清除）。
  web_search_unsupported?: string[]
}

// 一次目录匹配的结果与来源（对齐后端 catalog.Match）。id 为空 = 没匹上。
// stale = 用户指定的条目已不在目录里，id 是运行时实际回落到的自动匹配结果。
export interface CatalogMatch {
  id: string
  kind: 'manual' | 'exact' | 'fuzzy' | 'none' | 'stale'
}

// models.dev 目录条目（search_catalog 结果），供手动指定别名映射时挑选。
// 只带挑选时用得上的三项——候选列表要一眼分辨「哪个是我要的模型」，靠的是上下文
// 窗口与思考档位数。
export interface CatalogEntry {
  id: string
  context: number
  // 可选档位全集（与 ProviderProfile.thinking[].levels 同源），已含 auto/off/ultra，
  // 直接用 length 呈现；不是目录原生 values（toggle 型模型的原生值为空）
  levels: string[]
}

// 一对限制值。三处同形：models.dev 探测值、用户覆盖值、后端兜底值
// （fallback 由 list_providers 顶层下发，免得前端硬编码「没探测到时用多少」）。
export interface ModelLimits {
  context: number
  max_tokens: number
}

// 当前选中项：某 provider 下的某个 model
export interface ActiveModel {
  provider: string
  model: string
}

// 会话模型的 wire 形状（switch_session / new_session / set_session_model 结果）。
// pinned=false 表示该会话尚未开跑过，仍跟随「新会话默认」——前端据此决定存不存。
export interface SessionModelWire extends ActiveModel {
  pinned: boolean
}

// 用途模型指针（providers 分区顶级 classifier / titler：auto 审批分类器、会话标题生成）。
// provider/model 均空 = 未配置（跟随会话模型）。
export type ModelPointer = { provider: string; model: string } | Record<string, never>

export type UnattendedToolMode = 'auto' | 'privileged'
export interface RuntimeSettings {
  unattended_tool_mode: UnattendedToolMode
}

// 工具审批模式（对齐后端 LumiAgentState.tool_mode）
export type ToolMode = 'default' | 'accept_edits' | 'privileged' | 'auto'

export type ApprovalDecision = 'approve' | 'reject'
export type ResumeValue =
  | string
  | { decisions: ApprovalDecision[]; message?: string }
  | { decision: ApprovalDecision; message?: string; set_tool_mode?: ToolMode }

// 会话元数据（对齐后端 list_sessions 的 SessionSummary 序列化）
export interface SessionMeta {
  thread_id: string
  first_message: string
  title: string
  pinned: boolean
  created_at: string
  message_count: number
  display_time: string
  workspace_dir: string // 所属项目目录；方案甲按机器→项目分组的 key
  channel?: string // IM 渠道会话标识（'feishu'），空/缺省 = desktop 会话
  channel_kind?: string // 渠道会话类型：'group' 群聊 / 'p2p' 私聊（图标区分）
  // 前端 fan-out 合并时打的机器标记（后端不发）；显示名由 backend + machines 现算
  backend?: string // 所属机器 id（'local' 或远程 id）
}

// 定时任务（对齐后端 cron_rpc._job_to_wire：Job.to_dict + next_run）
export interface CronJob {
  id: string
  name: string
  schedule: { type: 'at' | 'interval' | 'cron'; value: string }
  prompt: string
  enabled: boolean
  created_at: string
  next_run: string | null
  // 近期可跳转的 run（最近 50 条里 thread_id 非空的），时间倒序。
  // 侧栏未读数 = 它减去本地已读集合 readRuns，故离线期间的执行也算未读。
  // 可选：只有 list_cron_jobs 带回它，且旧版本后端的机器不发——消费点一律兜底
  run_threads?: string[]
  // 前端 fan-out 合并时打的机器标记（后端不发）；显示名由 backend + machines 现算
  backend?: string
}

export interface CronActiveRun {
  job_id: string
  thread_id: string
  started_at: string
}

// 单次执行记录（对齐后端 RunRecord.to_dict）
export interface CronRun {
  job_id: string
  job_name: string
  started_at: string
  finished_at: string
  status: 'success' | 'failed' | 'timeout' | 'stopped' // stopped = 用户主动中断
  duration_ms: number
  output_summary: string
  error: string
  // 本次执行的会话线程（cron- 前缀），非空时可跳转续聊；空串=无会话（旧记录或已清理）
  thread_id: string
}

// load_history 返回的历史项（对齐后端 _history_items）
export interface HistoryItem {
  id: string
  kind: 'user' | 'assistant' | 'tool'
  text?: string
  quotes?: ReplyQuote[]
  sender?: string // IM 渠道消息发送者（additional_kwargs 结构化透传，非解析正文）
  ts?: number // 消息发送时刻（毫秒）
  images?: string[]
  files?: AttachedFile[]
  name?: string
  args?: unknown
  output?: string
  is_error?: boolean
  tool_call_id?: string
  message_id?: string // user 项：后端消息 id（时间旅行截断锚点）
  fork_point?: ForkPoint // assistant 项：可独立还原的历史分支点
}

// load_history 的返回（对齐后端 session.py load_history）
export interface HistorySnapshot {
  items: HistoryItem[]
  next_cursor?: string | null
  user_message_ids?: Record<string, string>
  history_unavailable?: boolean
  insert_before?: string
  order?: string[] // 包含已重挂消息的顺序锚点，正文仅在 items 中返回一次
  // 当前会话尚未注入的插话（user 项形状）：重连 / 重载后恢复托盘
  pending?: HistoryItem[]
  usage?: Usage
  // 会话真实模型名与其上下文窗口：渠道旁观会话画上下文环的分母来源
  model?: string
  context_window?: number
}

// 后台任务（bash / agent / workflow），后端 TaskRegistry 的序列化快照
export type BgTaskKind = 'bash' | 'agent' | 'workflow'
type BgTaskStatus = 'running' | 'completed' | 'timed_out' | 'failed'

// 运行中的实时活动快照（后端 notify_progress 透传，形状按 kind 分两族，前端宽松消费）：
// workflow → phase/计数/last_log；agent → 当前工具 + 已完成工具数。bash 无（输出即进度）。
interface BgTaskProgress {
  phase?: string
  done?: number
  total?: number
  running?: number
  agent_count?: number
  last_log?: string | null
  tool?: string | null
  tools_done?: number
  [k: string]: unknown
}

export interface BgTask {
  task_id: string
  kind: BgTaskKind
  status: BgTaskStatus
  label: string
  // 任务在做什么：agent 是交给它的 prompt，workflow 是工具的 description（后端截断 1000 字）；
  // bash 为空——命令本身就是 label，再存一份只会让每次全量快照都多带一遍
  prompt: string
  agent_name: string | null
  subagent_id?: string | null
  thread_id: string
  started_at: number
  completed_at: number | null
  exit_code: number | null
  error: string | null
  agent_count: number | null
  // 执行期是否持续写输出文件（仅 bash）：决定卡片要不要实时轮询 read_bg_task_output
  streams_output: boolean
  progress: BgTaskProgress | null
  // 前端收到 bg_tasks.update / list_bg_tasks 时打的机器标记（后端不发）：bg 任务是各机器
  // 进程级快照，同一飞书群 thread 在多台机器上会重名，靠 backend 区分归属。
  backend?: string
}

// read_bg_task_output 的返回：输出文件末 8KB + 文件总字节 + 是否被截断
export interface BgTaskOutput {
  text: string
  size: number
  truncated: boolean
}
export const EMPTY_BG_OUTPUT: BgTaskOutput = { text: '', size: 0, truncated: false }

export type SubagentTurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'blocked'
export interface SubagentSummary {
  agent_id: string
  name: string
  title: string
  executor: 'lumi' | 'codex' | 'claude_code'
  cwd: string
  status: 'queued' | 'running' | 'idle'
  active_turn_id: string | null
  active_ordinal: number | null
  queued_count: number
  turn_count: number
  last_turn_id: string
  last_turn_status: SubagentTurnStatus
  summary: string
}
export interface SubagentEvent {
  seq: number
  agent_id: string
  turn_id: string
  type: string
  payload: Record<string, unknown>
}
export interface SubagentHistory {
  agent_id: string
  executor: SubagentSummary['executor']
  native_session_id?: string | null
  events: SubagentEvent[]
  cursor: number
}
export interface SubagentViewState {
  top: number
  pinned: boolean
}

// artifacts 工具返回的单个文件元数据（后端 providers/artifacts.py）。
// kind ∈ image/pdf/video/audio/archive/doc/sheet/text/file；不存在的路径带 error。
export interface Artifact {
  path: string
  name?: string
  mime_type?: string
  size?: number
  kind?: string
  error?: string
}

// 远程后端（机器）注册项；本地 sidecar 是隐式后端（id='local'），不入此表。
// enabled=false：已配置但不连接（不开控制连接、侧栏隐藏）；缺省视为启用。
export type BackendRemote = {
  id: string
  name: string
  host: string
  user?: string
  port?: number | null
  authMethod?: 'config' | 'file' | 'paste' | 'password'
  identityFile?: string
  dataDir?: string
  enabled?: boolean
}
export type SshCredentials = {
  privateKey?: string
  passphrase?: string
  password?: string
  keepKey?: boolean
}
export type SshStatus = {
  id: string
  phase:
    | 'reconnecting'
    | 'connecting'
    | 'checking'
    | 'installing'
    | 'updating'
    | 'starting'
    | 'restarting'
    | 'attaching'
    | 'ready'
    | 'offline'
    | 'error'
  message: string
  dataDir?: string
  preparation?: 'reuse'
  stage?: SshStatus['phase']
  code?: string
}
export type SshQuestion = {
  id: string
  machine: string
  kind: 'trust' | 'secret' | 'prepare'
  prompt: string
  host?: string
  fingerprint?: string
  dataDir?: string
  installed?: boolean
}
export type ProjectTarget = { backend: string; path: string; name: string; unscoped?: boolean }
export type GatewayConnection = { kind: 'local'; wsUrl: string } | { kind: 'ssh'; backend: string }
export type GatewayOptions = { workspace?: string; thread?: string }
export type RemoteEvent = { type: 'frame'; channel: string; frame: unknown } | { type: 'close'; channel: string; message: string }
export type BackendsState = { remotes: BackendRemote[] }

// —— IM 渠道（飞书等）——
export interface DailyDreamSchedule {
  next_run_at: string // 服务器下次执行的 ISO 时间，含该日期的 UTC 偏移
  timezone: string // 服务器时区简称（如 UTC / CST / EST）
  refresh_after_seconds: number // 服务器计算的剩余实际秒数，避免客户端时钟偏差影响刷新
}

type ChannelStatusState = 'off' | 'stopped' | 'connecting' | 'connected' | 'error'
interface ChannelStatus {
  state: ChannelStatusState
  detail: string
}
export interface FeishuConfig {
  // 机器人稳定标识（后端保存时生成）：save 按它 upsert，空 = 新建
  id: string
  // 展示名（仅本机 UI 用）
  name: string
  // 已同步的 lark-cli profile 名（后端保存时解析写回；前端只透传不消费）
  cli_profile?: string
  enabled: boolean
  app_id: string
  app_secret: string
  allow_from: string[]
  group_policy: 'mention' | 'open'
  // 运行时配置（对齐后端 ChannelRuntimeConfig，各渠道 config 继承）：审批 / 项目。
  // 模型与思考档位不在此列——它们按会话存，在群里用 /model、/effort 定
  tool_mode: 'auto' | 'privileged'
  workspace: string
  minutes_enabled: boolean // 妙记纪要：录音/会议生成妙记后自动整理纪要推私聊
  daily_dream_enabled: boolean
  daily_dream_time: string
  compact_max_concurrency: number
}
// 逐项体检结果，机器人接入与妙记链路共用（后端 feishu/checks.py 的 Check）。
// 两条链路的前置条件都彼此独立，且任一断裂的表现都是「静默不工作、零报错」，
// 故必须逐项展示卡在哪一步，而不是给一个总的成功/失败。
// 一项检查的三态。warn = 通过但有功能降级（如缺可选权限）：仍算就绪，
// 但汇总条不得宣称「全部生效」，否则与详情里的「暂不可用」自相矛盾。
export type CheckTone = 'ok' | 'warn' | 'error'
// 设备码流程发起成功：二维码已出，等用户在飞书里确认（妙记授权与扫码接入共用）
type ScanWaiting = { status: 'waiting'; auth_id: string; verification_url: string; qr_code: string; expires_in: number }
export type MinutesAuthStart = { status: 'expired' } | { status: 'restricted' } | ScanWaiting

// 扫码接入拿到的飞书应用；name 是机器人在飞书里的名称，取不到为空串
export interface FeishuApp {
  app_id: string
  app_secret: string
  name: string
}
export type FeishuRegisterStart = { status: 'expired' } | ScanWaiting
export type FeishuRegisterResult =
  | ({ status: 'ok' } & FeishuApp)
  | { status: 'denied' | 'expired' | 'cancelled' }

export interface DiagnoseCheck {
  // 接入：credentials/scopes/events/version；妙记：cli/auth/scope/subscription
  key: string
  name: string
  tone: CheckTone
  detail: string
  fix_cmd: string
  fix_auth?: boolean
  // 缺的权限可就地扫码补齐（desktop 以此取代 fix_url / fix_note）
  fix_grant?: boolean
  fix_url: string
  fix_note: string
  // 接在 detail 之后加粗显示（如「哪些功能不可用」），由后端给定
  emphasis: string
  // 可就地执行的修复动作（env_install 的 target）；空 = 无
  fix_action: EnvInstallTarget | ''
  // 修复动作不在本页时，引导跳转到设置的另一个面板（目前只有 'env'）；空 = 无
  fix_nav: string
  // 详情列表里的分组标签（如「本地环境」）；空 = 不分组
  group: string
}
export interface ChannelInfo {
  name: string
  enabled: boolean
  config: FeishuConfig
  status: ChannelStatus
}

// —— MCP 服务器（设置 → MCP）——
export type McpScope = 'global' | 'project'
export type McpTransport = 'stdio' | 'streamable_http' | 'sse'
// 单个 server 的原始配置（含 Lumi 元字段 disabled）。加载侧剥离 disabled 后下传 adapter。
export interface McpServerConfig {
  transport?: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  timeout?: number
  sse_read_timeout?: number
  disabled?: boolean
}
// 一个 scope 下的全量 server 表：{ name: config }
export type McpServers = Record<string, McpServerConfig>

// —— MCP 连接测试（test_mcp_server）——
interface McpToolInfo {
  name: string
  description: string
  input_schema?: Record<string, unknown> // 工具的 JSON Schema（properties/required）
}
export interface McpPromptInfo {
  name: string
  description: string
  arguments: { name: string; description: string; required: boolean }[]
}
export interface McpResourceInfo {
  uri: string
  name: string
  description: string
  mime_type: string
}
export interface McpTestResult {
  ok: boolean
  error?: string
  server?: { name: string; version: string }
  latency_ms?: number
  tools?: McpToolInfo[]
  prompts?: McpPromptInfo[]
  resources?: McpResourceInfo[]
}

// 应用内更新状态（主进程 electron/updater.cjs 是唯一事实源，renderer 只订阅）。
// manual=true 时（macOS 未签名）不会有 downloading/ready，停在 available 由浏览器接手下载。
type UpdateStatus = 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'error'

export type UpdateState = {
  status: UpdateStatus
  manual: boolean
  current: string
  version?: string
  percent?: number
  error?: string
}

declare global {
  interface Window {
    lumi: {
      platform?: string
      windowControls?: {
        minimize: () => Promise<void>
        toggleMaximize: () => Promise<boolean>
        close: () => Promise<void>
        isMaximized: () => Promise<boolean>
        setTitleBarOverlay: (opts: { color: string; symbolColor: string }) => Promise<void>
        onMaximizedChange: (cb: (maximized: boolean) => void) => () => void
      }
      menuCommand?: (command: string) => Promise<void>
      onMenuAction?: (cb: (action: string) => void) => () => void
      setMenuLabels?: (labels: Record<string, string>) => Promise<void>
      getConnection: (backendId?: string) => Promise<GatewayConnection>
      backends?: {
        list: () => Promise<BackendsState>
        save: (b: Partial<BackendRemote>, credentials?: SshCredentials) => Promise<BackendsState>
        remove: (id: string) => Promise<BackendsState>
      }
      ssh: {
        hosts: () => Promise<{ alias: string }[]>
        resolve: (config: Partial<BackendRemote>) => Promise<{ hostname: string; user: string; port: string; identityFile: string; jump: string }>
        connect: (id: string, credentials?: SshCredentials) => Promise<GatewayConnection>
        disconnect: (id: string) => Promise<void>
        statuses: () => Promise<SshStatus[]>
        questions: () => Promise<SshQuestion[]>
        answer: (id: string, answer: string | null) => Promise<void>
        pickKey: () => Promise<string | null>
        cleanKeys: (id: string) => Promise<void>
        onStatus: (cb: (state: SshStatus) => void) => () => void
        onQuestion: (cb: (question: SshQuestion) => void) => () => void
        onQuestionClosed: (cb: (id: string) => void) => () => void
      }
      remote: {
        open: (backend: string, channel: string, options: GatewayOptions) => Promise<unknown>
        send: (channel: string, frame: unknown) => Promise<void>
        close: (channel: string) => Promise<void>
        upload: <T = unknown>(backend: string, operation: 'begin' | 'chunk' | 'finish' | 'cancel', value: Record<string, unknown>) => Promise<T>
        onEvent: (cb: (event: RemoteEvent) => void) => () => void
      }
      ports?: {
        getState: (machine: string) => Promise<MachinePortsState>
        syncListening: (machine: string, ports: ListeningPort[]) => Promise<MachinePortsState>
        add: (machine: string, rule: { remotePort: number; localPort?: number }) => Promise<MachinePortsState>
        remove: (machine: string, remotePort: number) => Promise<MachinePortsState>
        setAutoForward: (machine: string, enabled: boolean) => Promise<MachinePortsState>
        hintPort: (machine: string, remotePort: number) => Promise<MachinePortsState>
        openBrowser: (localPort: number) => Promise<void>
        onState: (cb: (state: MachinePortsState) => void) => () => void
      }
      getPathForFile?: (file: File) => string
      openPath?: (path: string) => Promise<string>
      openCodexThread?: (id: string) => Promise<void>
      revealInFolder?: (path: string) => Promise<void>
      pathExists: {
        (path: string): Promise<boolean>
        (path: string, options: { includeSize: true }): Promise<boolean | { size: number }>
      }
      readPreviewBytes: (path: string, limit: number) => Promise<ArrayBuffer>
      notify?: (payload: { title: string; body?: string; tag?: string }) => Promise<void>
      onNotifyClick?: (cb: (tag: string) => void) => () => void // 返回解绑
      update?: {
        state: () => Promise<UpdateState>
        check: () => Promise<UpdateState>
        install: () => Promise<void>
        onState: (cb: (s: UpdateState) => void) => () => void
      }
    }
  }
}

// 一台机器（本地 sidecar + 各远程 serve）。id 是后端标识，enabled=false = 已配置但不连接。
export type Machine = { id: 'local'; name: string; enabled?: boolean } | BackendRemote

// WS 连接态。failed = 退避重试耗尽，已放弃自动重连，等用户主动点击重连
export type ConnState = 'connecting' | 'open' | 'closed' | 'failed'

// 连不上时的原因，供「连接」列表把机器行的副标题换成人话（'' = 没出过错）。
// 只分两类：服务端明确拒绝（1008 令牌无效）与其余一切连不通，多分也给不出不同的下一步
export type ConnError = '' | 'auth' | 'unreachable'
