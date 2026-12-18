import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react'
import { useI18n } from '../i18n'
import type { Gateway } from '../gateway'
import type { Artifact } from '../types'
import { basename, errorMessage, filePathKey, WIN_PATH } from '../lib/utils'
import { ProjectFileFilter } from './ProjectFileFilter'
import type { ProjectSearchFile } from './useProjectFileSearch'
import { fileIcon } from './Artifacts'

type Listing = Awaited<ReturnType<Gateway['listProjectFiles']>>
type Directory = { dirs: Listing['dirs']; files: ProjectSearchFile[] }
type DirectoryCache = { version: string | null; entries: Map<string, Directory | string> }

function entriesForVersion(cache: DirectoryCache | null, version: string | null) {
  if (cache && (cache.version === null || cache.version === version)) return cache.entries
}

type BranchProps = {
  directories: DirectoryCache['entries'] | undefined
  onListed: (directory: string, result: Listing | string) => void
  expansion: ReturnType<typeof useDirectoryExpansion>
  gateway: Gateway
  path: string
  activePath: string | null
  onOpen: (file: Artifact) => void
}
export function useDirectoryExpansion(activePath: string | null) {
  const [paths, setPaths] = useState<ReadonlySet<string>>(() => new Set())
  const filteredSelection = useRef<string | null>(null)
  useEffect(() => {
    const path = filePathKey(activePath ?? '')
    const preserve = path === filteredSelection.current
    filteredSelection.current = null
    if (!activePath || preserve) return
    setPaths((previous) => {
      const next = new Set(previous)
      for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        if (i > 0) next.add(path.slice(0, i))
      }
      return next
    })
  }, [activePath])
  return {
    preserveOnOpen(path: string) {
      const key = filePathKey(path)
      if (key !== filePathKey(activePath ?? '')) filteredSelection.current = key
    },
    isOpen: (path: string) => paths.has(filePathKey(path)),
    toggle(path: string) {
      const key = filePathKey(path)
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

function projectPath(directory: string, relative: string) {
  const windows = WIN_PATH.test(directory)
  const separator = windows ? '\\' : '/'
  const prefix = directory.endsWith('/') || directory.endsWith(separator) ? directory : directory + separator
  return prefix + (windows ? relative.replaceAll('/', separator) : relative)
}

function projectDirectory(root: string, path: string, listing: Listing): Directory {
  const relative = path.slice(root.length)
  const prefix = (WIN_PATH.test(root) ? relative.replaceAll('\\', '/') : relative).replace(/^\/+/, '')
  // Preserve the session's spelling when the gateway resolves a symlinked project root.
  return {
    dirs: listing.dirs.map(({ name }) => ({ name, path: projectPath(path, name) })),
    files: listing.files.map(file => {
      const name = file.name ?? basename(file.path)
      return { ...file, name, path: projectPath(path, name), relative_path: prefix ? prefix + '/' + name : name }
    }),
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
        <Icon size={15} />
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
function Branch(props: BranchProps) {
  const { gateway, path, activePath, onOpen, onListed, directories } = props
  const { t } = useI18n()
  const result = directories?.get(path)
  const [revision, retry] = useState(0)
  useEffect(() => {
    let alive = true
    gateway.listProjectFiles(path).then(
      result => { if (alive) onListed(path, result) },
      error => { if (alive) onListed(path, errorMessage(error)) },
    )
    return () => {
      alive = false
    }
  }, [gateway, path, revision, onListed])
  if (result === undefined) {
    return (
      <div className="lumi-skel-block project-tree-skeleton" aria-busy="true" aria-label={t('chat.loading')}>
        {[38, 68, 76, 54].map((w, i) => (
          <div className="project-tree-skeleton-row" key={i}>
            <span className="lumi-skel project-tree-skeleton-icon" />
            <span className="lumi-skel" style={{ height: 10, width: `${w}%` }} />
          </div>
        ))}
      </div>
    )
  }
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
        <FolderRow key={dir.path} {...props} {...dir} />
      ))}
      {result.files.map((file) => {
        const Icon = fileIcon(file)
        return (
          <button
            className="tree-file"
            aria-current={filePathKey(activePath ?? '') === filePathKey(file.path) || undefined}
            key={file.path}
            title={file.path}
            onClick={() => onOpen(file)}
          >
            <Icon size={15} />
            <span>{file.name}</span>
          </button>
        )
      })}
    </>
  )
}
export function ProjectTree({
  root,
  indexVersion,
  filter,
  onFilter,
  expansion,
  gateway,
  activePath,
  onOpen,
}: {
  root: string
  indexVersion: string | null
  filter: string
  onFilter: (value: string) => void
  expansion: BranchProps['expansion']
  gateway?: Gateway
  activePath: string | null
  onOpen: (file: Artifact) => void
}) {
  const { t } = useI18n()
  const [cache, setCache] = useState<DirectoryCache | null>(null)
  const directories = entriesForVersion(cache, indexVersion)
  const onListed = useCallback((path: string, listing: Listing | string) => {
    const result = typeof listing === 'string' ? listing : projectDirectory(root, path, listing)
    setCache(previous => ({
      version: indexVersion,
      entries: new Map(entriesForVersion(previous, indexVersion)).set(path, result),
    }))
  }, [indexVersion, root])
  const knownFiles = useMemo(() => Array.from(directories?.values() ?? [])
    .flatMap(directory => typeof directory === 'string' ? [] : directory.files), [directories])
  return (
    <nav className="project-tree-pane" aria-label={t('dock.tree')}>
      {root && gateway?.state === 'open' ? (
        <ProjectFileFilter version={indexVersion} root={root} knownFiles={knownFiles} gateway={gateway} value={filter} onChange={onFilter}
          onOpen={file => {
            const path = projectPath(root, file.relative_path)
            expansion.preserveOnOpen(path)
            onOpen({ ...file, path })
          }}>
          <strong title={root}><FolderOpen size={15} />{basename(root) || t('dock.tree')}</strong>
          <Branch directories={directories} onListed={onListed} expansion={expansion} gateway={gateway} path={root} activePath={activePath} onOpen={onOpen} />
        </ProjectFileFilter>
      ) : (
        <div className="project-file-tree">
          <strong title={root}><FolderOpen size={15} />{basename(root) || t('dock.tree')}</strong>
          <small>{t(root ? 'subagent.disconnected' : 'dock.noProject')}</small>
        </div>
      )}
    </nav>
  )
}
