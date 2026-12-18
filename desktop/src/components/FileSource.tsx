import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import hljs from 'highlight.js/lib/core'
import xml from 'highlight.js/lib/languages/xml'
import css from 'highlight.js/lib/languages/css'
import ts from 'highlight.js/lib/languages/typescript'
import md from 'highlight.js/lib/languages/markdown'
import python from 'highlight.js/lib/languages/python'
import bash from 'highlight.js/lib/languages/bash'
import json from 'highlight.js/lib/languages/json'
import { Code2, Copy, Eye, WrapText } from 'lucide-react'
import { useI18n } from '../i18n'
import { CopyButton } from './chat/MessageActions'
import type { SourceLocation } from '../lib/previewState'
import { NotePreview } from './NotePreview'
import { TEXT_PREVIEW_BYTES } from '../lib/previewText'

const highlighter = hljs.newInstance()
for (const [name, syntax] of Object.entries({ xml, css, typescript: ts, markdown: md, python, bash, json }))
  highlighter.registerLanguage(name, syntax)
highlighter.registerAliases('htm', { languageName: 'xml' })
highlighter.registerAliases(['js', 'jsx'], { languageName: 'typescript' })

const centerLine = { block: 'center', inline: 'nearest', container: 'nearest' } as const
// A multi-line syntax token must retain its highlighting on either side of a line number.
function highlightedLines(text: string, language: string) {
  const markup = highlighter.highlight(text, { language }).value,
    lines: string[] = [],
    spans: string[] = []
  let line = ''
  for (const token of markup.split(/(<span [^>]+>|<\/span>|\n)/)) {
    if (token === '\n') {
      lines.push(line + '</span>'.repeat(spans.length))
      line = spans.join('')
      continue
    }
    line += token
    if (token.startsWith('<span ')) spans.push(token)
    else if (token === '</span>') spans.pop()
  }
  return [...lines, line]
}
export function FileSource({ text, extension, wrap, location }: {
  text: string
  extension: string
  wrap: boolean
  location?: SourceLocation
}) {
  const lines = useMemo(
    () => (highlighter.getLanguage(extension) ? highlightedLines(text, extension) : null),
    [text, extension],
  )
  const target = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    target.current?.scrollIntoView(centerLine)
  }, [location, text])
  return (
    <div className={'file-source selectable' + (wrap ? ' wrap' : '')}>
      <div>
        {(lines ?? text.split('\n')).map((line, i) => {
          const selected = i + 1 === location?.line
          return (
            <div key={i} className="source-line" aria-current={selected ? 'location' : undefined} ref={selected ? target : undefined}>
              <small aria-hidden>{i + 1}</small>
              {lines ? <code dangerouslySetInnerHTML={{ __html: line || ' ' }} /> : <code>{line || ' '}</code>}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function FileViewModes({ preview, onChange }: { preview: boolean; onChange: (preview: boolean) => void }) {
  const { t } = useI18n()
  return <>
    <button type="button" title={t('dock.render')} aria-label={t('dock.render')} aria-pressed={preview} onClick={() => onChange(true)}>
      <Eye size={14} />
    </button>
    <button type="button" title={t('dock.source')} aria-label={t('dock.source')} aria-pressed={!preview} onClick={() => onChange(false)}>
      <Code2 size={14} />
    </button>
  </>
}

export function TextDocument({
  location,
  errorView,
  loadingView,
  text,
  extension,
  rich,
  size,
  html,
  controls,
}: {
  location?: SourceLocation
  errorView: React.ReactNode
  loadingView?: React.ReactNode
  controls?: HTMLElement | null
  text?: string
  extension: string
  rich?: 'markdown' | 'html'
  size?: number
  html?: React.ReactNode
}) {
  const { t } = useI18n()
  const [preview, setPreview] = useState(false),
    [wrap, setWrap] = useState(true)
  useLayoutEffect(() => {
    if (location) setPreview(false)
  }, [location])
  return (
    <div className="text-document">
      {controls &&
        createPortal(
          <div className="source-actions">
            {rich && <FileViewModes preview={preview} onChange={setPreview} />}
            {!preview && (
              <button title={t('dock.wrap')} aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
                <WrapText size={14} />
              </button>
            )}
            {text !== undefined ? (
              <CopyButton text={text} />
            ) : (
              <button disabled title={t('common.copy')}>
                <Copy size={14} />
              </button>
            )}
            {size != null && size > TEXT_PREVIEW_BYTES && (!preview || rich === 'markdown') && (
              <small>{t('dock.truncated')}</small>
            )}
          </div>,
          controls,
        )}
      <div className="text-document-body">
        {preview && rich === 'html' ? (
          html
        ) : errorView ? (
          errorView
        ) : text === undefined ? (
          loadingView ?? <p>…</p>
        ) : preview && rich === 'markdown' ? (
          <NotePreview text={text} />
        ) : (
          <FileSource location={location} text={text} extension={extension} wrap={wrap} />
        )}
      </div>
    </div>
  )
}
