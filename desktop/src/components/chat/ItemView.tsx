import type { PreviewFile } from '../../lib/previewState'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { Item } from '../../types'
import { argStr, toolStatusKey } from '../../toolMeta'
import { asRecord, fmtDuration } from '@/lib/utils'
import { Markdown } from '../Markdown'
import { useI18n } from '../../i18n'
import { UserMessage } from './UserMessage'
import type { ToolItem } from './ToolViews'
import { Fold } from '../ui/fold'

const seenArrivals = new WeakSet<object>()

// 会话底部常驻状态指示器（参考 Claude）：
// - 运行中：光点 + 当前阶段文案 + 本轮计时；思考阶段右侧箭头点开看流式思考
// - 中断（审批/澄清/计划）：保持显示「等待确认…」，计时继续
// - 无活动时隐藏；后台任务继续运行时保留入口，历史由右栏查看
// 阶段优先级：等待确认 > 工具执行中 > 思考中 > 正文输出中 > 兜底「正在处理…」。
export function StatusIndicator({
  items,
  running,
  runStart,
  waiting,
  streaming,
  thinkingText,
  compacting,
  retrying = false,
  backgroundCount = 0,
  onOpenTasks,
  failed = false,
  variant = 'default',
}: {
  items: Item[]
  running: boolean
  runStart?: number
  waiting: boolean
  streaming: boolean
  thinkingText: string
  compacting: boolean
  retrying?: boolean
  backgroundCount?: number
  onOpenTasks?: () => void
  failed?: boolean
  variant?: 'default' | 'orbit'
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(Date.now)
  const boxRef = useRef<HTMLPreElement>(null)
  // 计时由本轮开始时刻推算（存在会话状态里），组件重挂载不归零；waiting 期间照走
  useEffect(() => {
    if (!running || !runStart) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [running, runStart])
  const sec = runStart ? Math.max(0, Math.floor((now - runStart) / 1000)) : 0
  useEffect(() => {
    if (open && boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight
  }, [thinkingText, open])

  if (!running && !backgroundCount && !failed) return null

  let runningTool: ToolItem | undefined
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    // agent 工具的运行态由其专属卡片（AgentGroup）展示，底栏不再重复「正在执行子任务…」
    if (it.kind === 'tool' && !it.done && it.name !== 'agent') {
      runningTool = it
      break
    }
  }
  const thinking = running && !failed && !waiting && !runningTool && !streaming && !!thinkingText
  const description = runningTool?.name === 'bash' ? argStr(asRecord(runningTool.args).description).trim() : ''
  const label = failed
    ? t('status.connectionFailed')
    : !running && backgroundCount > 0
      ? t('status.background', { n: backgroundCount })
      : waiting
        ? t('status.waiting')
        : compacting
          ? t('status.compacting')
          : runningTool
            ? description || t(toolStatusKey(runningTool.name))
            : retrying
              ? t('status.regenerating')
              : thinking
                ? t('common.thinking')
                : streaming
                  ? t('status.writing')
                  : t('status.working')

  return (
    <div className="mt-2">
      <div className="chat-narration flex items-center gap-2.5 text-muted-foreground">
        <span aria-hidden="true" className={`lumi-orb${variant === 'orbit' ? ' lumi-orbit' : ''} ${failed ? 'lumi-orb-error' : waiting ? 'lumi-orb-wait' : ''}`}>
          {variant === 'orbit' && <><i className="lumi-orbit-particle" /><i className="lumi-orbit-particle lumi-orbit-particle-inner" /></>}
        </span>
        <span className="min-w-0 truncate" title={label}>{label}</span>
        {running && sec > 0 && <span className="shrink-0 whitespace-nowrap text-meta opacity-60 tabular-nums">· {fmtDuration(sec)}</span>}
        {backgroundCount > 0 && onOpenTasks && (
          <button onClick={onOpenTasks} className="text-meta text-primary hover:underline">{t('bg.title')} · {backgroundCount}</button>
        )}
        {thinking && (
          <button
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-label={t('common.thinking')}
            className="px-1.5 text-muted-foreground hover:text-ink transition-colors"
          >
            <ChevronRight
              size={13}
              className={`transition-transform ${open ? 'rotate-90' : ''}`}
            />
          </button>
        )}
      </div>
      <Fold open={thinking && open}>
        <pre
          ref={boxRef}
          className="text-meta mt-1.5 ml-6 px-3 py-2 rounded-lg bg-surface/60 border border-line/60 overflow-auto max-h-28 whitespace-pre-wrap text-muted-foreground/90 leading-relaxed"
        >
          {thinkingText}
        </pre>
      </Fold>
    </div>
  )
}

// memo：流式期间每个 delta 都重建 items 数组，但未变更项保持对象身份，
// memo 让历史消息（尤其 ReactMarkdown 解析）不随每个 token 重渲染。
// fileSrc：附件路径 → 可加载地址（本地 lumi-file / 远程 lumi-remote，无连接给 undefined）；
// 两个回调保持稳定，保留 ItemView 的 memo。
export const ItemView = memo(function ItemView({
  item,
  fileSrc,
  workspaceDir = '',
  onOpenFile,
}: {
  item: Exclude<Item, { kind: 'tool' }>
  workspaceDir?: string
  fileSrc?: (path: string) => string | undefined
  onOpenFile?: (file: PreviewFile) => void
}) {
  const openFileLink = useCallback((path: string, line?: number) => onOpenFile?.({ path, location: line ? { line } : undefined }), [onOpenFile])
  const arrival = item.kind === 'user' || item.kind === 'assistant' ? item.arrival : undefined
  const [arriving] = useState(() => !!arrival && !seenArrivals.has(arrival))
  useEffect(() => { if (arrival) seenArrivals.add(arrival) }, [arrival])
  if (item.kind === 'user') {
    return <UserMessage item={item} arriving={arriving} fileSrc={fileSrc} onOpenFile={onOpenFile} />
  }
  if (item.kind === 'assistant') {
    return (
      <div className="md md-reply">
        <Markdown
          workspaceDir={workspaceDir}
          onFileLink={onOpenFile ? openFileLink : undefined}
          streaming={item.streaming}
          animateInitial={arriving && item.streaming}
        >{item.text}</Markdown>
      </div>
    )
  }
  return (
    <div className="selectable flex items-start gap-2 text-body text-error/80 bg-error/5 rounded-xl px-3.5 py-2.5">
      <span className="lumi-orb lumi-orb-error mt-1" /><span>{item.text}</span>
    </div>
  )
})
