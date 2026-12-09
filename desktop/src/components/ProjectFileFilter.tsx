import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { Search, X } from 'lucide-react'
import type { Gateway } from '../gateway'
import { useI18n } from '../i18n'
import { WIN_PATH } from '../lib/utils'
import { fileIcon } from './Artifacts'
import { useProjectFileSearch, type ProjectSearchFile } from './useProjectFileSearch'

function highlight(text: string, start: number, end: number) {
  const from = Math.max(0, start), to = Math.min(text.length, end)
  if (from >= to) return text
  return <>{text.slice(0, from)}<mark>{text.slice(from, to)}</mark>{text.slice(to)}</>
}

export function ProjectFileFilter({ gateway, root, version, knownFiles, value, onChange, onOpen, children }: {
  gateway: Gateway
  root: string
  version: string | null
  knownFiles: ProjectSearchFile[]
  value: string
  onChange: (value: string) => void
  onOpen: (file: ProjectSearchFile) => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const input = useRef<HTMLInputElement>(null)
  const activeOption = useRef<HTMLButtonElement>(null)
  const resultsId = useId()
  const query = value.trim()
  const needle = (WIN_PATH.test(root) ? query.replaceAll('\\', '/') : query).toLowerCase()
  const search = useProjectFileSearch(gateway, needle, knownFiles, version)
  const { files, selected, select } = search
  const activePath = files[selected]?.relative_path
  useEffect(() => {
    activeOption.current?.scrollIntoView({ block: 'nearest' })
  }, [query, activePath, selected])

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !files?.length) return
    switch (event.key) {
      case 'ArrowDown':
        select(files[Math.min(files.length - 1, selected + 1)])
        break
      case 'ArrowUp':
        select(files[Math.max(0, selected - 1)])
        break
      case 'Enter':
        onOpen(files[selected])
        break
      default:
        return
    }
    event.preventDefault()
  }
  function clear() {
    onChange('')
    input.current?.focus()
  }
  function status() {
    if (search.error) {
      if (search.error === '未知方法: search_project_files') return <small role="status">{t('dock.searchUpgrade')}</small>
      return <div role="alert">
        <small>{search.error}</small>
        <button onClick={search.retry}>{t('common.retry')}</button>
      </div>
    }
    if (search.pending) return <small className="project-search-pending" role="status">{t('dock.findingFiles')}</small>
    if (search.hasMore) {
      const request = search.more
      return <>
        {request?.error && <small role="alert">{request.error}</small>}
        <button disabled={!!request && !request.error} onClick={() => void search.loadMore()}>
          {t(request && !request.error ? 'chat.loading' : 'dock.moreMatchingFiles')}
        </button>
      </>
    }
    if (!files.length) return <small role="status">{t('dock.noMatchingFiles')}</small>
  }
  return (
    <div className="project-file-browser" onKeyDown={event => {
      if (event.key === 'Escape' && value && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        clear()
      }
    }}>
      <div className="project-file-filter">
        <Search size={14} />
        <input ref={input} value={value} role="combobox" aria-autocomplete="list" aria-expanded={!!query}
          aria-controls={resultsId} aria-activedescendant={files?.[selected] ? resultsId + '-' + selected : undefined}
          placeholder={t('dock.filterFiles')} aria-label={t('dock.filterFiles')}
          spellCheck={false} onKeyDown={keyDown} onChange={event => { search.rememberInput(); onChange(event.target.value) }} />
        {value && <button aria-label={t('dock.clearFilter')} title={t('dock.clearFilter')} onClick={clear}><X size={14} /></button>}
      </div>
      <div className="project-file-tree" hidden={!!query}>{children}</div>
      <div className="project-file-tree project-file-results" hidden={!query}>
        <div role="listbox" aria-label={t('dock.tree')} id={resultsId} aria-busy={search.pending}>
          {(search.waitingRows ?? files).map((file, index) => {
            const path = file.relative_path, split = path.lastIndexOf('/') + 1
            const name = path.slice(split), dir = path.slice(0, Math.max(0, split - 1))
            const nameHit = name.toLowerCase().indexOf(needle)
            const start = nameHit < 0 ? path.toLowerCase().indexOf(needle) : split + nameHit
            const end = start < 0 ? start : start + query.length, Icon = fileIcon(file)
            return (
              <button key={file.path} id={resultsId + '-' + index} role="option" disabled={!!search.waitingRows} aria-selected={!search.waitingRows && selected === index}
                ref={!search.waitingRows && selected === index ? activeOption : undefined} tabIndex={-1} title={path}
                onClick={() => { select(file); input.current?.focus(); onOpen(file) }}>
                <Icon size={15} />
                <span>{highlight(name, start - split, end - split)}</span>
                <span className="project-result-dir" dir="rtl"><bdi>{highlight(dir, start, end) || '.'}</bdi></span>
              </button>
            )
          })}
        </div>
        {status()}
      </div>
    </div>
  )
}
