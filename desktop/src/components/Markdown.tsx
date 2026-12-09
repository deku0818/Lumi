import { Children, isValidElement, useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform, type ExtraProps, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkBreaks from 'remark-breaks'
import remarkWikiLink from 'remark-wiki-link'
import rehypeHighlight from 'rehype-highlight'
import { rehypeReveal } from '../lib/graphemeReveal'
import { CopyButton } from './chat/MessageActions'
import { WIN_PATH } from '../lib/utils'
import { resolveWorkspaceLink, type FileLinkTarget } from '../lib/directory'
import { NOTE_LINK_PREFIX, noteLinkHref } from '../lib/noteMarkdown'

const noteLinkPlugins: NonNullable<Options['remarkPlugins']> = [[remarkWikiLink, {
  aliasDivider: '|',
  pageResolver: (name: string) => [name],
  hrefTemplate: noteLinkHref,
  wikiLinkClassName: 'note-link',
  newClassName: 'note-link-unresolved',
}]]

// Bare file.ts:42 and Windows drive letters would otherwise be filtered as URI schemes.
function workspaceFileUrl(workspace: string, url: string): string {
  if (WIN_PATH.test(workspace) && /^[a-z]:\//i.test(url)) return '/' + url
  if (/^(?:[^/:?#]+\.[^/:?#]+|makefile|dockerfile):[1-9]\d*(?:[?#].*)?$/i.test(url)) return './' + url
  return defaultUrlTransform(url)
}

type LinkOptions = {
  workspaceDir?: string
  onFileLink?: (path: string, line?: number) => void
  onNoteLink?: (target: string) => void
}

function codeText(children: ReactNode): string {
  return Children.toArray(children).map(child =>
    typeof child === 'string' || typeof child === 'number' ? String(child)
      : isValidElement<{ children?: ReactNode }>(child) ? codeText(child.props.children) : '',
  ).join('')
}

function CodeBlock({ children }: ComponentProps<'pre'>) {
  const code = Children.toArray(children).find(isValidElement<{ className?: string }>)
  const language = isValidElement<{ className?: string }>(code)
    ? code.props.className?.match(/language-([\w+-]+)/)?.[1] : undefined
  return (
    <div className="md-code-block">
      <div className="md-code-header"><span>{language || 'code'}</span><CopyButton text={codeText(children)} /></div>
      <pre>{children}</pre>
    </div>
  )
}

// Markdown 重解析可能复用 tail 的 span；以源 offset 给内部元素换 key，确保只播新字素。
function RevealSpan({ node, children, ...props }: ComponentProps<'span'> & ExtraProps) {
  return <span key={node?.position?.start.offset} {...props}>{children}</span>
}

// 无协议相对链接点击会把整个窗口导航走导致应用重载，链接按去向分流：
// #fragment 页内滚动；带协议的（http/mailto/vscode…）经 target=_blank 走
// setWindowOpenHandler 到系统应用；裸 .md 文件名在调用方传入 onFileLink 时
// 是应用内跳转（记忆浮层 wiki 式互链，此时外链带 ↗ 角标区分去向）；
// 聊天中的文件链接在会话工作区内解析。
const SCHEME = /^[a-z][a-z0-9+.-]*:/i

// href 被 mdast normalizeUri percent-encode 过，还原后才是真实文件名（CJK 等）；
// 调用方已排除 #fragment 和带协议链接。normalizeUri 会放过 %zz 这类非法序列，decode 会抛
function memoryFileName(href: string): FileLinkTarget | null {
  if (href.includes('/')) return null
  try {
    const name = decodeURIComponent(href)
    return name.endsWith('.md') ? { path: name } : null
  } catch {
    return null
  }
}

export function MarkdownLink({
  href,
  title,
  children,
  onFileLink,
  workspaceDir,
  onNoteLink,
}: LinkOptions & {
  href?: string
  title?: string
  children?: ReactNode
}) {
  const plain = <span title={title}>{children}</span>
  if (!href) return plain
  if (onNoteLink && href.startsWith(NOTE_LINK_PREFIX)) {
    let target: string
    try { target = decodeURIComponent(href.slice(NOTE_LINK_PREFIX.length)) }
    catch { return plain }
    return <a href={href} title={target} onClick={event => { event.preventDefault(); onNoteLink(target) }}>{children}</a>
  }
  if (href.startsWith('#')) return <a href={href} title={title}>{children}</a>

  const memory = workspaceDir === undefined
  if (SCHEME.test(href)) {
    return (
      <a href={href} target="_blank" rel="noreferrer" title={title}>
        {children}
        {onFileLink && memory && <span className="text-[0.8em] opacity-70">↗</span>}
      </a>
    )
  }
  if (!onFileLink) return plain
  const target = memory ? memoryFileName(href) : resolveWorkspaceLink(workspaceDir, href)
  if (!target) return plain
  const { path, line } = target
  return (
    <a href={memory ? '#' : href} title={title ?? (line ? path + ':' + line : path)}
      onClick={event => { event.preventDefault(); onFileLink(path, line) }}>
      {children}
    </a>
  )
}

// 所有 markdown 渲染的单一入口：插件配置（GFM + 代码高亮）集中在此，
// 日后改插件 / 加 sanitize 只动这一处，避免在多个调用点漂移。
// components 用 useMemo 稳住组件身份——否则流式渲染时每个 token 都会
// 让 React 视 a 为新类型而全量卸载重建消息里的所有链接 DOM。
export function Markdown({
  children,
  onFileLink,
  workspaceDir,
  onNoteLink,
  streaming = false,
  animateInitial = false,
  preserveLineBreaks = false,
}: LinkOptions & {
  children: string
  streaming?: boolean
  animateInitial?: boolean
  preserveLineBreaks?: boolean
}) {
  // 首次实时出现可包括首段；已展示内容重挂载以现有文本为基线，不重播历史。
  const previous = useRef(animateInitial ? '' : children)
  const from = children.startsWith(previous.current) ? previous.current.length : children.length
  useLayoutEffect(() => { previous.current = children }, [children])
  const plugins = useMemo(() => streaming
    ? [rehypeHighlight, [rehypeReveal, { from }] as [typeof rehypeReveal, { from: number }]]
    : [rehypeHighlight], [streaming, from])
  const components = useMemo(
    () => ({
      a: (p: { href?: string; title?: string; children?: ReactNode }) => (
        <MarkdownLink {...p} onFileLink={onFileLink} workspaceDir={workspaceDir} onNoteLink={onNoteLink} />
      ),
      pre: CodeBlock,
      span: RevealSpan,
    }),
    [onFileLink, workspaceDir, onNoteLink],
  )
  const remarkPlugins = useMemo(() => [
    remarkGfm,
    remarkCjkFriendly,
    ...(preserveLineBreaks ? [remarkBreaks] : []),
    ...(onNoteLink ? noteLinkPlugins : []),
  ], [preserveLineBreaks, onNoteLink])
  const transformUrl: Options['urlTransform'] = (url, key, node) =>
    workspaceDir !== undefined && key === 'href' && node.tagName === 'a'
      ? workspaceFileUrl(workspaceDir, url)
      : defaultUrlTransform(url)
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={plugins} components={components} urlTransform={transformUrl}>
      {children}
    </ReactMarkdown>
  )
}
