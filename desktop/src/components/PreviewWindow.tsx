import {
  Copy,
  ExternalLink,
  Folder,
  FolderOpen,
  ListCollapse,
  ListTree,
  MoreHorizontal,
  X,
} from 'lucide-react'
import { memo, useEffect, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu.tsx'
import { basename, WIN_PATH } from '@/lib/utils.ts'
import type { Gateway } from '../gateway.ts'
import { useI18n } from '../i18n.ts'
import type { PreviewFile } from '../lib/previewState'
import type { Artifact } from '../types.ts'
import { useProjectFileIndexVersion } from './useProjectFileSearch'
import { ProjectTree, useDirectoryExpansion } from './ProjectTree'
import { fileIcon, PreviewContent } from './Artifacts.tsx'

type PreviewWindowProps = {
  projectRoot: string
  projectGateway?: Gateway
  visible: boolean
  onOpen: (file: Artifact) => void
  files: PreviewFile[]
  activePath: string | null
  gw?: Gateway
  remote: boolean
  onSelect: (path: string) => void
  onCloseTab: (path: string) => void
}

function previewName(file: Artifact): string {
  return file.name || basename(file.path)
}

function displayPath(path: string, root: string): string {
  const windows = WIN_PATH.test(path)
  const normalize = (value: string) => (windows ? value.replaceAll('\\', '/') : value)
  const full = normalize(path),
    prefix = normalize(root).replace(/\/$/, '') + '/'
  const inside = windows ? full.toLowerCase().startsWith(prefix.toLowerCase()) : full.startsWith(prefix)
  return root && inside ? full.slice(prefix.length) : path
}

export const PreviewWindow = memo(function PreviewWindow({
  files,
  activePath,
  gw,
  remote,
  projectRoot,
  projectGateway,
  visible,
  onOpen,
  onSelect,
  onCloseTab,
}: PreviewWindowProps): JSX.Element {
  const { t } = useI18n()
  const frame = useRef<HTMLElement>(null)
  const [narrow, setNarrow] = useState(true),
    [overlay, setOverlay] = useState(false),
    [wideTree, setWideTree] = useState(true)
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = frame.current
    if (!el) return
    const measure = () => {
      if (el.clientWidth) setNarrow(el.clientWidth < 420)
    }
    measure()
    const ob = new ResizeObserver(measure)
    ob.observe(el)
    return () => ob.disconnect()
  }, [])
  const treeOpen = narrow ? overlay : wideTree
  const [filter, setFilter] = useState('')
  const indexVersion = useProjectFileIndexVersion(visible ? projectGateway : undefined, projectRoot, treeOpen && !!filter.trim())
  const expansion = useDirectoryExpansion(activePath)
  useEffect(() => {
    if (!narrow) setOverlay(false)
  }, [narrow])
  useEffect(() => {
    if (!visible || !narrow || !overlay) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        if (filter) setFilter('')
        else setOverlay(false)
      }
    }
    window.addEventListener('keydown', closeOnEscape, true)
    return () => window.removeEventListener('keydown', closeOnEscape, true)
  }, [filter, narrow, overlay, visible])
  const tabsRef = useRef<HTMLDivElement>(null)
  const activeFile = files.find((file) => file.path === activePath)
  useEffect(() => {
    tabsRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activePath])

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void {
    let next: number
    switch (event.key) {
      case 'ArrowRight':
        next = (index + 1) % files.length
        break
      case 'ArrowLeft':
        next = (index + files.length - 1) % files.length
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = files.length - 1
        break
      case 'Delete':
        event.preventDefault()
        onCloseTab(files[index].path)
        return
      default:
        return
    }
    event.preventDefault()
    onSelect(files[next].path)
    tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }

  return (
    <section ref={frame} className="preview-window project-browser" aria-label={t('files.previewWindow')}>
      {activeFile && (
        <header className="preview-window-header">
          <div
            ref={tabsRef}
            className="preview-tabs titlebar-interactive"
            role="tablist"
            aria-label={t('files.previewTabs')}
          >
            {files.map((file, index) => {
              const selected = file.path === activePath
              const Icon = fileIcon(file)
              const closeLabel = t('files.closeTab', { name: previewName(file) })
              return (
                <div key={file.path} className={`preview-tab ${selected ? 'preview-tab-selected' : ''}`}>
                  <button
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    title={file.path}
                    onClick={() => onSelect(file.path)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                  >
                    <Icon size={13} />
                    <span>{previewName(file)}</span>
                  </button>
                  <button
                    className="preview-tab-close"
                    tabIndex={-1}
                    title={closeLabel}
                    aria-label={closeLabel}
                    onClick={() => onCloseTab(file.path)}
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            })}
          </div>
          <div className="flex-1" />
          <div className="preview-window-actions titlebar-interactive">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button title={t('files.actions')} aria-label={t('files.actions')}>
                  <MoreHorizontal size={15} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-auto min-w-[178px]"
                onEscapeKeyDown={(event) => event.stopPropagation()}
              >
                <DropdownMenuItem onSelect={() => void navigator.clipboard.writeText(activeFile.path)}>
                  <Copy size={14} />
                  {t('files.copyPath')}
                </DropdownMenuItem>
                {!remote && (
                  <>
                    <DropdownMenuItem onSelect={() => void window.lumi.revealInFolder?.(activeFile.path)}>
                      <Folder size={14} />
                      {t('files.showInFolder')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void window.lumi.openPath?.(activeFile.path)}>
                      <ExternalLink size={14} />
                      {t('files.openExternal')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
      )}
      <div className="file-path-bar">
        <span title={activeFile?.path} dir="rtl">
          {activeFile && <bdi>{displayPath(activeFile.path, projectRoot)}</bdi>}
        </span>
        <div ref={setToolbar} />
        {treeOpen && !filter.trim() && (
          <button
            title={t('dock.collapseFolders')}
            aria-label={t('dock.collapseFolders')}
            onClick={expansion.collapseAll}
          >
            <ListCollapse size={15} />
          </button>
        )}
        <button
          title={t('dock.tree')}
          aria-label={t('dock.tree')}
          aria-pressed={treeOpen}
          onClick={() => (narrow ? setOverlay(!overlay) : setWideTree(!wideTree))}
        >
          <ListTree size={15} />
        </button>
      </div>
      <div className="file-browser-body">
        {activeFile ? (
          <div className="preview-viewport">
            {files.map((file) => {
              const selected = file.path === activePath
              return (
                <div
                  key={file.path}
                  className="preview-document"
                  role="tabpanel"
                  aria-label={previewName(file)}
                  aria-hidden={!selected}
                  inert={!selected}
                  style={{
                    visibility: selected ? undefined : 'hidden',
                  }}
                >
                  <PreviewContent
                    sourceTools
                    controls={selected ? toolbar : null}
                    file={file}
                    gw={gw}
                    remote={remote}
                  />
                </div>
              )
            })}
          </div>
        ) : (
          <div className="file-preview-empty">
            <FolderOpen size={30} strokeWidth={1.4} />
            <strong>{t('dock.noOpenFile')}</strong>
            <p>{t('dock.chooseFile')}</p>
          </div>
        )}
        {visible && treeOpen && (
          <>
            {narrow && (
              <button
                className="tree-scrim"
                aria-label={t('common.close')}
                onClick={() => setOverlay(false)}
              />
            )}
            <div className={narrow ? 'tree-overlay' : 'tree-side'}>
              <ProjectTree
                key={projectRoot}
                indexVersion={indexVersion}
                filter={filter}
                onFilter={setFilter}
                expansion={expansion}
                root={projectRoot}
                gateway={projectGateway}
                activePath={activePath}
                onOpen={(file) => {
                  onOpen(file)
                  setOverlay(false)
                }}
              />
            </div>
          </>
        )}
      </div>
    </section>
  )
})
