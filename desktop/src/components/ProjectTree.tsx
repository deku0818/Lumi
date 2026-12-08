import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react'
import { useI18n } from '../i18n'
import type { Gateway } from '../gateway'
import type { Artifact } from '../types'
import { basename, errorMessage, WIN_PATH } from '../lib/utils'
import { fileIcon } from './Artifacts'

type BranchProps = {
  expansion: ReturnType<typeof useDirectoryExpansion>
  gateway: Gateway
  path: string
  activePath: string | null
  onOpen: (file: Artifact) => void
}
function directoryKey(path: string) {
  return WIN_PATH.test(path) ? path.replaceAll('\\', '/').toLowerCase() : path
}

export function useDirectoryExpansion(activePath: string | null) {
  const [paths, setPaths] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    if (!activePath) return
    const path = directoryKey(activePath)
    setPaths((previous) => {
      const next = new Set(previous)
      for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        if (i > 0) next.add(path.slice(0, i))
      }
      return next
    })
  }, [activePath])
  return {
    isOpen: (path: string) => paths.has(directoryKey(path)),
    toggle(path: string) {
      const key = directoryKey(path)
      setPaths((previous) => {
        const next = new Set(previous)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    },
    collapseAll: () => setPaths(new Set()),
  }
}

function FolderRow(props: BranchProps & { name: string }) {
  const { path, name, expansion } = props
  const expanded = expansion.isOpen(path)
  const Arrow = expanded ? ChevronDown : ChevronRight,
    Icon = expanded ? FolderOpen : Folder
  return (
    <div>
      <button aria-expanded={expanded} title={path} onClick={() => expansion.toggle(path)}>
        <Arrow size={12} />
        <Icon size={14} />
        <span>{name}</span>
      </button>
      {expanded && (
        <div className="project-branch">
          <Branch {...props} />
        </div>
      )}
    </div>
  )
}
function Branch({ gateway, path, activePath, onOpen, expansion }: BranchProps) {
  const { t } = useI18n()
  const [result, setResult] = useState<Awaited<ReturnType<Gateway['listProjectFiles']>> | string | null>(null)
  const [revision, retry] = useState(0)
  useEffect(() => {
    let alive = true
    gateway.listProjectFiles(path).then(
      (r) => {
        if (!alive) return
        if (r.path === path) {
          setResult(r)
          return
        }
        // The session may use a symlinked project path while the gateway lists its real directory.
        const prefix =
          path.endsWith('/') || (WIN_PATH.test(path) && path.endsWith('\\'))
            ? path
            : path + (WIN_PATH.test(path) ? '\\' : '/')
        setResult({
          ...r,
          dirs: r.dirs.map((dir) => ({ ...dir, path: prefix + dir.name })),
          files: r.files.map((file) => ({ ...file, path: prefix + basename(file.path) })),
        })
      },
      (e) => {
        if (alive) setResult(errorMessage(e))
      },
    )
    return () => {
      alive = false
    }
  }, [gateway, path, revision])
  if (result === null) return <small>{t('chat.loading')}</small>
  if (result === '未知方法: list_project_files')
    return <small role="status">{t('dock.backendUpgrade')}</small>
  if (typeof result === 'string')
    return (
      <div role="alert">
        <small>{result}</small>
        <button onClick={() => retry((r) => r + 1)}>{t('common.retry')}</button>
      </div>
    )
  if (!result.dirs.length && !result.files.length) return <small>{t('dock.emptyFolder')}</small>
  return (
    <>
      {result.dirs.map((dir) => (
        <FolderRow
          key={dir.path}
          {...dir}
          activePath={activePath}
          onOpen={onOpen}
          gateway={gateway}
          expansion={expansion}
        />
      ))}
      {result.files.map((file) => {
        const Icon = fileIcon(file)
        return (
          <button
            className="tree-file"
            aria-current={activePath === file.path || undefined}
            key={file.path}
            title={file.path}
            onClick={() => onOpen(file)}
          >
            <Icon size={14} />
            <span>{file.name}</span>
          </button>
        )
      })}
    </>
  )
}
export function ProjectTree({
  root,
  expansion,
  gateway,
  activePath,
  onOpen,
}: {
  root: string
  expansion: BranchProps['expansion']
  gateway?: Gateway
  activePath: string | null
  onOpen: (file: Artifact) => void
}) {
  const { t } = useI18n()
  return (
    <nav className="project-file-tree" aria-label={t('dock.tree')}>
      <strong title={root}>
        <FolderOpen size={14} />
        {basename(root) || t('dock.tree')}
      </strong>
      {!root ? (
        <small>{t('dock.noProject')}</small>
      ) : gateway?.state === 'open' ? (
        <Branch
          key={root}
          expansion={expansion}
          gateway={gateway}
          path={root}
          activePath={activePath}
          onOpen={onOpen}
        />
      ) : (
        <small>{t('subagent.disconnected')}</small>
      )}
    </nav>
  )
}
