import { useEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import { NotePreview } from './NotePreview'
import { readPreviewText } from '../lib/previewText'
import { TextDocument } from './FileSource'
import {
  File,
  FileText,
  FileType,
  FileSpreadsheet,
  ArrowUpRight,
  FileCode2,
  Presentation,
  FileX2,
  Image as ImageIcon,
  Film,
  Music,
  ExternalLink,
  RefreshCw,
  type LucideIcon,
} from 'lucide-react'
import type { Gateway } from '../gateway'
import type { PreviewFile } from '../lib/previewState'
import type { Artifact } from '../types'
import { useI18n } from '../i18n'
import { basename, filePathKey, fmtSize, IMAGE_EXT, WIN_PATH } from '@/lib/utils'
import { ProgressBar } from './SettingsKit'
import { useEnvInstall } from './useEnvInstall'

// lumi-file://local/<abs path>：固定 host=local（自定义 standard scheme 不允许空 host，
// 否则 Chromium 会把路径首段当 host 吃掉）；各路径段 encodeURIComponent，空格/中文/#/? 都安全。
// 主进程 protocol.handle('lumi-file') 解码 pathname 后读本地文件。
// Windows 路径先转成 URL 能表达的形状：`C:\a\b` → `/C:/a/b`，UNC `\\srv\s` → `//srv/s`
// （POSIX 不动——反斜杠在那边是合法文件名字符）。主进程负责把 `/C:/…` 的前导斜杠去掉。
export const fileUrl = (p: string) => {
  const abs = WIN_PATH.test(p) ? p.replace(/\\/g, '/') : p
  const rooted = abs.startsWith('/') ? abs : '/' + abs
  return 'lumi-file://local' + rooted.split('/').map(encodeURIComponent).join('/')
}

const ext = (f: Artifact) => (f.name || basename(f.path)).toLowerCase().split('.').pop() || ''

// 内容取用通道的唯一决策点：本地走 lumi-file 零拷贝，远程通过 SSH 数据通道取回
export const contentUrl = (path: string, remote?: boolean, gw?: Gateway) =>
  remote && gw ? gw.fileUrl(path) : fileUrl(path)

// Remote HTML stays in an opaque blob iframe. The private file protocol only accepts
// requests from the application frame, so artifact scripts cannot read other files.
function useFrameSrc(url: string, remote?: boolean): { src: string; loading: boolean; err: boolean } {
  const [blob, setBlob] = useState('')
  const [err, setErr] = useState(false)
  useEffect(() => {
    if (!remote) return
    let alive = true
    let obj = ''
    setBlob('')
    setErr(false)
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.blob()
      })
      .then((b) => {
        if (!alive) return
        obj = URL.createObjectURL(b)
        setBlob(obj)
      })
      .catch(() => alive && setErr(true))
    return () => {
      alive = false
      if (obj) URL.revokeObjectURL(obj)
    }
  }, [url, remote])
  if (!remote) return { src: url, loading: false, err: false }
  return { src: blob, loading: !blob && !err, err }
}

const SKELETON_DELAY_MS = 160
const CODE_SKELETON_ROWS = [
  { w: 46, indent: 0 },
  { w: 68, indent: 1 },
  { w: 54, indent: 2 },
  { w: 78, indent: 2 },
  { w: 62, indent: 1 },
  { w: 34, indent: 0 },
  { w: 72, indent: 1 },
  { w: 58, indent: 2 },
  { w: 44, indent: 1 },
  { w: 64, indent: 0 },
]

const DOC_SKELETON_BARS: CSSProperties[] = [
  { height: 22, width: '58%' },
  { height: 11, width: '34%', opacity: 0.7 },
  { height: 64, width: '100%', marginTop: 6, borderRadius: 7 },
  { height: 14, width: '28%', marginTop: 10 },
  { height: 11, width: '96%' },
  { height: 11, width: '88%' },
  { height: 11, width: '68%' },
  { height: 14, width: '32%', marginTop: 10 },
  { height: 11, width: '92%' },
  { height: 11, width: '80%' },
  { height: 11, width: '52%' },
]

type SkeletonVariant = 'doc' | 'code' | 'image'

function skeletonVariant(kind: PreviewKind): SkeletonVariant {
  if (kind === 'image') return 'image'
  if (kind === 'office' || kind === 'pdf' || kind === 'html' || kind === 'markdown') return 'doc'
  return 'code'
}

function remainingDelay(startedAt?: number) {
  return startedAt ? Math.max(0, SKELETON_DELAY_MS - (Date.now() - startedAt)) : SKELETON_DELAY_MS
}

function PreviewSkeleton({
  variant,
  delayMs = SKELETON_DELAY_MS,
  overlay = false,
  ready = false,
}: {
  variant: SkeletonVariant
  delayMs?: number
  overlay?: boolean
  ready?: boolean
}): JSX.Element {
  const cls =
    'preview-skeleton' +
    (delayMs > 0 ? ' lumi-skel-block' : '') +
    (overlay ? ' preview-skeleton-overlay' : '') +
    (ready ? ' is-ready' : '')
  const style = delayMs > 0 ? ({ '--skel-delay': `${delayMs}ms` } as CSSProperties) : undefined
  if (variant === 'image') {
    return (
      <div className={cls} style={style} aria-busy={!ready} aria-hidden={ready}>
        <div className="preview-skeleton-image lumi-skel">
          <ImageIcon size={28} strokeWidth={1.5} />
        </div>
      </div>
    )
  }
  if (variant === 'code') {
    return (
      <div className={cls} style={style} aria-busy={!ready} aria-hidden={ready}>
        <div className="preview-skeleton-code">
          {CODE_SKELETON_ROWS.map((row, i) => (
            <div className="preview-skeleton-code-row" key={i}>
              <span className="lumi-skel preview-skeleton-gutter" />
              <span
                className="lumi-skel"
                style={{ height: 10, width: `${row.w}%`, marginLeft: row.indent * 18 }}
              />
            </div>
          ))}
        </div>
      </div>
    )
  }
  return (
    <div className={cls} style={style} aria-busy={!ready} aria-hidden={ready}>
      <div className="preview-skeleton-paper">
        {DOC_SKELETON_BARS.map((bar, i) => (
          <div className="lumi-skel" style={bar} key={i} />
        ))}
      </div>
    </div>
  )
}

// 远程 iframe 均由主页面 fetch 后加载 blob；HTML 隔离脚本，PDF 使用内置查看器。
type FramePreviewProps = {
  url: string
  title: string
  remote?: boolean
  pdf?: boolean
  startedAt?: number
}

function FramePreview({ url, title, remote, pdf = false, startedAt }: FramePreviewProps): JSX.Element {
  const { t } = useI18n()
  const { src, loading, err } = useFrameSrc(url, remote)
  const [loadedSrc, setLoadedSrc] = useState('')
  const ready = !loading && !!src && loadedSrc === src
  if (err) return <div className="p-6 text-ui text-error/80">{t('files.loadFailed')}</div>
  return (
    <div className="relative h-full w-full">
      <PreviewSkeleton variant="doc" delayMs={remainingDelay(startedAt)} overlay ready={ready} />
      {!loading && (
        <iframe
          src={src}
          title={title}
          onLoad={() => setLoadedSrc(src)}
          className="w-full h-full border-0"
          // HTML 使用 opaque origin；PDF 交给内置查看器，不能加禁用插件的 sandbox。
          sandbox={pdf ? undefined : 'allow-scripts'}
        />
      )}
    </div>
  )
}

function ImagePreview({ url, alt, startedAt }: { url: string; alt?: string; startedAt: number }) {
  const [doneUrl, setDoneUrl] = useState('')
  const imgRef = useRef<HTMLImageElement>(null)
  useEffect(() => {
    if (imgRef.current?.complete) setDoneUrl(url)
  }, [url])
  const ready = doneUrl === url
  return (
    <div className="relative h-full w-full">
      <PreviewSkeleton variant="image" delayMs={remainingDelay(startedAt)} overlay ready={ready} />
      <div className="p-6 h-full grid grid-cols-1 grid-rows-1 place-items-center">
        <img
          ref={imgRef}
          src={url}
          alt={alt}
          onLoad={() => setDoneUrl(url)}
          onError={() => setDoneUrl(url)}
          className="max-h-full max-w-full object-contain rounded-lg border border-line"
        />
      </div>
    </div>
  )
}

// 图标按 kind 选字形（不上彩色，统一 muted）
const KIND_ICON: Record<string, LucideIcon> = {
  image: ImageIcon,
  video: Film,
  audio: Music,
  sheet: FileSpreadsheet,
  pdf: FileType,
  text: FileText,
  doc: FileText,
}
export function fileIcon(file: Artifact): LucideIcon {
  if (['ppt', 'pptx'].includes(ext(file))) return Presentation
  if (TEXT_EXT.has(ext(file)) && file.kind !== 'sheet') return FileCode2
  return KIND_ICON[file.kind || ''] || File
}

const typeText = (f: Artifact) => (ext(f) || f.kind || 'file').toUpperCase()

// 文本类扩展名：这些按文本读出、在面板里直接展示（见 TextPreview）
const TEXT_EXT = new Set(
  'txt csv tsv json jsonl log xml yaml yml ini toml env py ts tsx js jsx mjs cjs css scss sass sh bash zsh rs go java kt c h cpp hpp cc rb php swift sql r lua pl conf cfg gitignore dockerignore dockerfile makefile'.split(' '),
)

// 超过此大小不内嵌预览（用元数据 size 判定，不读文件）→ 显示提示 + 用系统应用打开
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024

// 经后端 officecli 转 HTML 内嵌预览的 Office 格式（旧版 .doc/.xls/.ppt 不支持，走兜底）
const OFFICE_EXT = new Set(['docx', 'xlsx', 'pptx'])

type PreviewKind = 'image' | 'pdf' | 'html' | 'markdown' | 'text' | 'office' | 'unknown' | 'none'
function previewKind(f: Artifact): PreviewKind {
  const e = ext(f)
  if (f.kind === 'image' || (!f.kind && IMAGE_EXT.test(f.path))) return 'image'
  if (e === 'pdf') return 'pdf'
  if (e === 'html' || e === 'htm') return 'html'
  if (e === 'md' || e === 'markdown') return 'markdown'
  if (f.kind === 'text' || TEXT_EXT.has(e)) return 'text'
  if (OFFICE_EXT.has(e)) return 'office'
  return !f.kind || f.kind === 'file' ? 'unknown' : 'none'
}

// ── 聊天流里的文件卡片：点卡片进预览，右侧按钮 Show in Folder ──
// remote：文件在远程后端的盘上，本地「在访达中显示」无意义，隐藏
export function FileCards({
  files,
  onOpen,
  activePath,
}: {
  files: Artifact[]
  onOpen: (f: Artifact) => void
  activePath?: string
}) {
  const available = files.filter(file => !file.error)
  if (!available.length) return null
  return (
    <div className="artifact-links">
      {available.map(file => {
        const Icon = fileIcon(file)
        return (
          <button key={file.path} aria-current={filePathKey(activePath ?? '') === filePathKey(file.path) || undefined}
            title={[file.path, typeText(file), fmtSize(file.size)].filter(Boolean).join(' · ')}
            onClick={() => onOpen(file)}>
            <Icon size={15} /><span>{file.name || file.path}</span><ArrowUpRight size={12} />
          </button>
        )
      })}
    </div>
  )
}

// ── 预览内容：由 PreviewWindow 管理标签、缩放与关闭 ──
// gw：当前会话所在机器的连接，Office 转换 RPC / 就地安装 / 远程 SSH 文件通道走它；
// remote：文件在远程后端，内容经 gw.fileUrl 流回，本地打开/访达按钮隐藏
type PreviewContentProps = {
  controls?: HTMLElement | null
  sourceTools?: boolean
  file: PreviewFile
  gw?: Gateway
  remote?: boolean
}

type FileInspection = { size?: number } | 'missing' | 'failed' | 'tooLarge'

async function statPreviewFile(file: Artifact, remote: boolean | undefined, gw: Gateway | undefined, signal: AbortSignal): Promise<FileInspection> {
  if (!remote) {
    const info = await window.lumi.pathExists(file.path, { includeSize: true })
    if (!info) return 'missing'
    return info === true ? {} : info
  }
  if (!gw) return 'failed'
  const response = await fetch(gw.fileUrl(file.path), { method: 'HEAD', signal })
  if (response.status === 404) return 'missing'
  if (response.status === 413) return 'tooLarge'
  if (!response.ok) return 'failed'
  const length = response.headers.get('Content-Length')
  return length !== null ? { size: Number(length) } : {}
}

export function PreviewContent({ file, gw, remote, sourceTools, controls }: PreviewContentProps): JSX.Element {
  const [inspected, setInspected] = useState<FileInspection>()
  const [nonce, setNonce] = useState(0)
  const startedAtRef = useRef(0)
  const loadKeyRef = useRef('')
  const loadKey = `${file.path}\0${nonce}\0${remote ? 1 : 0}`
  if (loadKeyRef.current !== loadKey) {
    loadKeyRef.current = loadKey
    startedAtRef.current = Date.now()
  }
  useEffect(() => {
    const request = new AbortController()
    if (!file.location) setInspected(undefined)
    statPreviewFile(file, remote, gw, request.signal)
      .then(
        result => { if (!request.signal.aborted) setInspected(result) },
        () => { if (!request.signal.aborted) setInspected('failed') },
      )
    return () => request.abort()
  }, [file, nonce, remote, gw])

  const checked = typeof inspected === 'object' ? { ...file, ...inspected } : undefined
  const size = checked?.size ?? file.size
  const knownOversize = size !== undefined && size > MAX_PREVIEW_BYTES
  const { t } = useI18n()
  const startedAt = startedAtRef.current
  const errorView = <FileProblem file={file} missing={inspected === 'missing'} onRecheck={() => setNonce(n => n + 1)} />
  let content
  if (inspected === 'tooLarge' || (checked && knownOversize)) {
    const message = knownOversize
      ? t('files.tooLarge', { size: fmtSize(size) })
      : t('files.tooLargeUnknownSize')
    content = <NoPreview file={file} remote={remote} message={message} />
  } else if (inspected === 'missing' || inspected === 'failed') {
    content = errorView
  } else if (checked) {
    content = <PreviewBody key={nonce} file={checked} gw={gw} remote={remote}
      sourceTools={sourceTools} controls={controls} errorView={errorView} startedAt={startedAt} />
  } else {
    content = <PreviewSkeleton variant={skeletonVariant(previewKind(file))} delayMs={remainingDelay(startedAt)} />
  }
  return <div className="h-full overflow-auto">{content}</div>
}

function FileProblem({ file, missing, onRecheck }: { file: Artifact; missing: boolean; onRecheck: () => void }) {
  const { t } = useI18n()
  return (
    <div className="h-full grid place-content-center justify-items-center text-center gap-1.5 px-7">
      <span className="grid place-items-center w-14 h-14 rounded-2xl bg-ink/[0.06] text-muted-foreground mb-2">
        <FileX2 size={27} />
      </span>
      <div className="text-body font-semibold text-ink">{t(missing ? 'files.missingTitle' : 'files.loadFailed')}</div>
      <div className="mt-2 max-w-full truncate font-mono text-meta text-muted-foreground bg-panel border border-line rounded-lg px-2.5 py-1.5">
        {file.path}
      </div>
      <button
        onClick={onRecheck}
        className="mt-3.5 inline-flex items-center gap-2 rounded-lg border border-line px-4 py-1.5 text-ui font-medium hover:border-separator hover:bg-ink/5 transition-colors"
      >
        <RefreshCw size={15} className="text-muted-foreground" />
        {t('files.recheck')}
      </button>
    </div>
  )
}

function PreviewBody({ file, gw, remote, sourceTools, controls, errorView, startedAt }: PreviewContentProps & { errorView: JSX.Element; startedAt: number }): JSX.Element {
  const { t } = useI18n()
  const kind = previewKind(file)
  // 远程但无该机连接：宁可报加载失败，也不落回 lumi-file 读本地盘——同路径文件
  // 存在于两台机器时会静默显示错误机器的内容（同 projectHomeApi 不回退的理由）
  if (remote && !gw) return errorView
  const url = contentUrl(file.path, remote, gw)
  if (kind === 'office') return <OfficePreview file={file} gw={gw} remote={remote} startedAt={startedAt} />
  if (kind === 'image')
    return <ImagePreview url={url} alt={file.name} startedAt={startedAt} />
  // 远程 PDF 也由主页面取回，避免子 frame 直接访问受限的文件协议。
  if (kind === 'pdf')
    return <FramePreview url={url} title={file.name || file.path} remote={remote} pdf startedAt={startedAt} />
  // html 可能带脚本 → 走 blob 通道（远程）隔离文件访问，见 FramePreview
  if (kind === 'html' && !sourceTools)
    return <FramePreview url={url} title={file.name || file.path} remote={remote} startedAt={startedAt} />
  if (kind !== 'none')
    return <TextPreview key={url} file={file} kind={kind} url={url} remote={remote} sourceTools={sourceTools} controls={controls} errorView={errorView} startedAt={startedAt} />
  return <NoPreview file={file} remote={remote} message={t('files.noPreview')} />
}

// Office 文档（docx/xlsx/pptx）：经后端 officecli 转自包含 HTML 后走 iframe。
// 未装转换组件时就地引导安装（env_install target=officecli，机器级一次性）。
function OfficePreview({ file, gw, remote, startedAt }: { file: Artifact; gw?: Gateway; remote?: boolean; startedAt: number }) {
  const { t } = useI18n()
  const [result, setResult] = useState<
    | { status: 'loading' }
    | { status: 'ready'; htmlPath: string }
    | { status: 'missing' }
    | { status: 'error'; detail?: string }
  >({ status: 'loading' })
  const [nonce, setNonce] = useState(0)
  // 安装请求被互斥拒（一键装齐进行中点单项安装）时的提示：否则点击只闪一下就归零
  const [installNote, setInstallNote] = useState('')
  const resultRef = useRef(result)
  resultRef.current = result
  const { progress, install } = useEnvInstall(gw, {
    targets: ['officecli'],
    // 一键装齐（target='all'）含 officecli，需据其终态 env.state 重渲——故 opt-in watchAll
    watchAll: true,
    // 安装结束（成败皆广播 env.state，含一键装齐的 target='all'）重试渲染；已 ready
    // 的预览不重发 RPC。失败时后端仍报 missing，回到安装引导
    onState: () => {
      if (resultRef.current.status !== 'ready') setNonce((n) => n + 1)
    },
    // 已有安装在跑（全局互斥）→ 给一句「安装进行中」而非静默；officecli 会随那次
    // 一键装齐装上，届时 onState 自动重渲
    onBusy: () => setInstallNote(t('files.installBusy')),
    // RPC 拒（旧版后端不认识 target 等）→ 原样透出错误串
    onError: (_t, msg) => setInstallNote(msg),
  })

  useEffect(() => {
    if (!gw) {
      setResult({ status: 'error' })
      return
    }
    let alive = true
    setResult({ status: 'loading' })
    gw.renderOffice(file.path)
      .then((r) => {
        if (!alive) return
        if (r.ok && r.html_path) setResult({ status: 'ready', htmlPath: r.html_path })
        else if (r.reason === 'missing') setResult({ status: 'missing' })
        // 转换失败原因（officecli stderr 开头的人话段 / RPC 错误文本）原样透出：
        // 「缺 libicu」这类环境问题用户能看懂并自行处置，笼统文案只会逼人猜
        else setResult({ status: 'error', detail: r.message })
      })
      .catch((e) => alive && setResult({ status: 'error', detail: e?.message }))
    return () => {
      alive = false
    }
  }, [gw, file.path, nonce])

  if (result.status === 'ready')
    // 渲染产物生成在会话所在机器，取用通道同源文件（contentUrl）；远程经 blob 隔离文件访问
    return (
      <FramePreview
        url={contentUrl(result.htmlPath, remote, gw)}
        title={file.name || file.path}
        remote={remote}
        startedAt={startedAt}
      />
    )
  if (result.status === 'error')
    return <NoPreview file={file} remote={remote} message={t('files.renderFailed')} detail={result.detail} />
  if (result.status === 'missing') {
    const installing = progress['officecli']
    return (
      <NoPreview
        file={file}
        remote={remote}
        icon={FileText}
        message={t('files.officeMissing')}
        action={
          installing ? (
            <ProgressBar progress={installing} className="mt-3" />
          ) : (
            <>
              <button
                onClick={() => {
                  setInstallNote('')
                  install('officecli')
                }}
                className="mt-3 inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground px-4 py-2 text-ui font-semibold"
              >
                {t('files.installPreview')}
              </button>
              {installNote && (
                <div className="mt-2 text-ui text-muted-foreground">{installNote}</div>
              )}
            </>
          )
        }
      />
    )
  }
  return <PreviewSkeleton variant="doc" delayMs={remainingDelay(startedAt)} />
}

// 无法内嵌预览的统一兜底骨架：图标 + 原因文案 + 用系统应用打开（过大/媒体/Office/
// 未知类型/未装组件复用）。remote：文件不在本机，本地打开入口隐藏。
// detail：具体失败原因（如 officecli 的「缺 libicu」stderr），mono 小字可选中复制。
// action：主操作插槽（如安装按钮/进度条）；给了它，「用系统应用打开」降为次级文字入口
function NoPreview({
  file,
  remote,
  message,
  detail,
  icon: Icon = File,
  action,
}: {
  file: Artifact
  remote?: boolean
  message: string
  detail?: string
  icon?: LucideIcon
  action?: React.ReactNode
}) {
  const { t } = useI18n()
  const openExternal = () => void window.lumi.openPath?.(file.path)
  return (
    <div className="h-full grid place-content-center justify-items-center text-center text-muted-foreground text-ui gap-1 px-6">
      <span className="grid place-items-center w-14 h-14 rounded-xl bg-ink/[0.06] mb-2">
        <Icon size={26} />
      </span>
      <div>{message}</div>
      {detail && (
        <div className="mt-2 max-w-md max-h-32 overflow-auto text-left font-mono text-meta leading-relaxed text-muted-foreground bg-panel border border-line rounded-lg px-3 py-2 whitespace-pre-wrap break-all selectable">
          {detail}
        </div>
      )}
      {action}
      {!remote &&
        (action ? (
          <button
            onClick={openExternal}
            className="mt-1.5 text-ui text-muted-foreground underline-offset-2 hover:underline"
          >
            {t('files.openExternal')}
          </button>
        ) : (
          <button
            onClick={openExternal}
            className="mt-3 inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground px-4 py-2 text-ui font-semibold"
          >
            <ExternalLink size={15} />
            {t('files.openExternal')}
          </button>
        ))}
    </div>
  )
}

function TextPreview({ file, kind, url, remote, sourceTools, controls, errorView, startedAt }: PreviewContentProps & {
  kind: 'text' | 'markdown' | 'html' | 'unknown'
  url: string
  errorView: JSX.Element
  startedAt: number
}) {
  const { t } = useI18n()
  const localPath = remote ? undefined : file.path
  const detect = kind === 'unknown'
  const [loaded, setLoaded] = useState<{ text: string } | 'binary' | 'failed'>()
  useEffect(() => {
    const request = new AbortController()
    setLoaded(undefined)
    readPreviewText(url, localPath, file.size, detect, request.signal).then(
      text => { if (!request.signal.aborted) setLoaded(text === null ? 'binary' : { text }) },
      () => { if (!request.signal.aborted) setLoaded('failed') },
    )
    return () => request.abort()
  }, [url, localPath, file.size, detect])

  if (loaded === 'binary') return <NoPreview file={file} remote={remote} message={t('files.noPreview')} />
  const text = typeof loaded === 'object' ? loaded.text : undefined
  const loadingView = <PreviewSkeleton variant={kind === 'markdown' ? 'doc' : 'code'} delayMs={remainingDelay(startedAt)} />
  if (sourceTools) {
    return <TextDocument
      text={text}
      location={file.location}
      errorView={loaded === 'failed' && errorView}
      loadingView={loadingView}
      controls={controls}
      extension={ext(file)}
      rich={kind === 'markdown' || kind === 'html' ? kind : undefined}
      size={file.size}
      html={kind === 'html' && <FramePreview url={url} title={file.name || file.path} remote={remote} />}
    />
  }
  if (loaded === 'failed') return errorView
  if (text === undefined) return loadingView
  if (kind === 'markdown') return <NotePreview text={text} />
  return <pre className="h-full min-h-0 m-0 p-5 text-ui leading-relaxed font-mono whitespace-pre overflow-auto selectable">{text}</pre>
}
