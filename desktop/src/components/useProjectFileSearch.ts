import { useEffect, useMemo, useState } from 'react'
import { useLatest } from '../hooks/useLatest'
import type { Gateway } from '../gateway'
import { errorMessage } from '../lib/utils'

type Page = Awaited<ReturnType<Gateway['searchProjectFiles']>>
export type ProjectSearchFile = Page['files'][number]
type View = {
  page: Page
  version: string | null
  selected?: string
}
type History = Map<string, View>

function remember(previous: History, query: string, view: View): History {
  const next = new Map(previous)
  next.delete(query)
  next.set(query, view)
  if (next.size > 24) next.delete(next.keys().next().value!)
  return next
}

function knownMatches(query: string, sources: ProjectSearchFile[][]) {
  // Keep provisional rows in their existing order within each filename match rank.
  const groups: ProjectSearchFile[][] = [[], [], [], []]
  const seen = new Set<string>()
  for (const files of sources) {
    for (const file of files) {
      const relative = file.relative_path
      const path = relative.toLowerCase()
      if (!path.includes(query) || seen.has(relative)) continue
      const name = path.slice(path.lastIndexOf('/') + 1)
      let rank = 3
      if (name === query) rank = 0
      else if (name.startsWith(query)) rank = 1
      else if (name.includes(query)) rank = 2
      if (groups[rank].length < 100) {
        groups[rank].push(file)
        seen.add(relative)
      }
    }
  }
  return groups.flat().slice(0, 100)
}

export function useProjectFileIndexVersion(gateway: Gateway | undefined, root: string, watch: boolean) {
  const [state, setState] = useState<{ gateway: Gateway; root: string; version: string } | null>(null)
  const watchChanges = useLatest(watch)
  useEffect(() => {
    if (!gateway || !root) return
    const connection = gateway
    let legacy = false
    let active = true
    let checking = false
    async function check() {
      checking = true
      let version: string
      try {
        version = legacy ? String(Date.now()) : (await connection.projectFileIndexVersion()).version
      } catch (error) {
        legacy = errorMessage(error) === '未知方法: project_file_index_version'
        // Without a verified index version, revalidate results through the file search RPC.
        version = String(Date.now())
      }
      checking = false
      if (active) setState({ gateway: connection, root, version })
    }
    void check()
    const timer = setInterval(() => {
      if (watchChanges.current && !checking) void check()
    }, 5000)
    return () => { active = false; clearInterval(timer) }
  }, [gateway, root, watchChanges])

  return state?.gateway === gateway && state?.root === root ? state.version : null
}

export function useProjectFileSearch(gateway: Gateway, query: string, listed: ProjectSearchFile[], version: string | null) {
  const [prior, setPrior] = useState<{ files: ProjectSearchFile[]; selected?: string }>({ files: [] })
  const [history, setHistory] = useState<History>(() => new Map())
  const [failure, setFailure] = useState<{ query: string; error: string } | null>(null)
  const [more, setMore] = useState<{ page: Page; error?: string } | null>(null)
  const [attempt, setAttempt] = useState(0)

  const view = history.get(query)
  const page = view?.version != null ? view.page : undefined
  const current = version !== null && view?.version === version
  const files = useMemo(() => {
    if (!query) return []
    if (page && (current || page.files.length)) return page.files
    return knownMatches(query, [view?.page.files ?? [], prior.files, listed])
  }, [query, current, page, view?.page.files, prior.files, listed])
  const preferred = view?.selected ?? (page ? undefined : prior.selected)
  const selected = Math.max(0, files.findIndex(file => file.relative_path === preferred))

  const latestVersion = useLatest(version)
  const needsSearch = !!query && version !== null && !current
  useEffect(() => {
    const requestedVersion = latestVersion.current
    if (!needsSearch || requestedVersion === null) return
    let active = true
    const count = page?.files.length ?? 0
    async function search() {
      try {
        let result = await gateway.searchProjectFiles(query)
        while (active && result.files.length < count && result.next_cursor) {
          const next = await gateway.searchProjectFiles(query, result.next_cursor)
          result = { files: [...result.files, ...next.files], next_cursor: next.next_cursor }
        }
        if (active) {
          setHistory(items => {
            const entry = items.get(query)
            const selected = entry?.selected ?? (entry?.version != null ? undefined : prior.selected)
            return remember(items, query, { page: result, version: requestedVersion, selected })
          })
          setFailure(null)
        }
      } catch (error) {
        if (active) setFailure({ query, error: errorMessage(error) })
      }
    }
    const timer = setTimeout(search, 45)
    return () => { active = false; clearTimeout(timer) }
  }, [gateway, query, needsSearch, latestVersion, page, prior.selected, attempt])

  function saveSelection(selected: string) {
    const selection = page && view ? { ...view, selected } : {
      page: { files, next_cursor: null }, version: null, selected,
    }
    setHistory(items => remember(items, query, selection))
  }

  async function loadMore() {
    if (!page?.next_cursor) return
    setMore({ page })
    try {
      const next = await gateway.searchProjectFiles(query, page.next_cursor)
      setHistory(items => {
        const entry = items.get(query)
        if (entry?.page !== page) return items
        return remember(items, query, { ...entry, page: { files: [...page.files, ...next.files], next_cursor: next.next_cursor } })
      })
    } catch (error) {
      setMore(request => request?.page === page ? { page, error: errorMessage(error) } : request)
    }
  }

  const error = failure?.query === query ? failure.error : undefined
  const pending = !current && !error
  const waitingRows = pending && !files.length && prior.files.length ? prior.files : undefined
  return {
    files, selected, waitingRows, pending, error,
    select(file: ProjectSearchFile) { saveSelection(file.relative_path) },
    rememberInput() {
      const path = files[selected]?.relative_path
      if (path && !page) saveSelection(path)
      setPrior({ files: waitingRows ?? files, selected: path })
    },
    hasMore: current && !!page?.next_cursor, more: more?.page === page ? more : null, loadMore,
    retry() { setFailure(null); setAttempt(n => n + 1) },
  }
}
