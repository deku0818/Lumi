export type DirectoryCrumb = { label: string; path: string }

const filesystemRoot = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?|\/)/

// Keep the server's spelling/separators, including drive and UNC roots.
export function directoryCrumbs(path: string): DirectoryCrumb[] {
  if (!path) return []
  const root = path.match(filesystemRoot)?.[0]
  if (!root) return [{ label: path, path }]
  const crumbs = [{ label: root, path: root }]
  for (const match of path.slice(root.length).matchAll(/[^\\/]+/g)) {
    crumbs.push({ label: match[0], path: path.slice(0, root.length + match.index + match[0].length) })
  }
  return crumbs
}

export type FileLinkTarget = { path: string; line?: number }

export function resolveWorkspaceLink(workspace: string, href: string): FileLinkTarget | null {
  let [pathname] = href.split(/[?#]/, 1)
  if (!pathname) return null
  const suffix = /:([1-9]\d*)$/.exec(pathname)
  let line: number | undefined
  if (suffix) {
    line = Number(suffix[1])
    if (!Number.isSafeInteger(line)) return null
    pathname = pathname.slice(0, suffix.index)
  }
  let target: string
  try {
    target = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (target.includes('\0') || /^[\\/]{2}/.test(target)) return null
  const base = workspace.match(filesystemRoot)?.[0]
  const windows = !!base && base !== '/'
  const separator = windows ? '\\' : '/'
  if (windows) target = target.replace(/^\/(?=[a-z]:[\\/])/i, '').replaceAll('\\', '/')
  const targetRoot = target.match(filesystemRoot)?.[0]
  const root = windows && targetRoot === '/' ? base : targetRoot ?? base
  if (!root) return null
  const relative = targetRoot
    ? target.slice(targetRoot.length)
    : workspace.slice(root.length) + separator + target
  const parts = relative.split(windows ? /[\\/]/ : '/')
  const resolved: string[] = []
  for (const part of parts) {
    if (part === '..') resolved.pop()
    else if (part && part !== '.') resolved.push(part)
  }
  const path = root.replace(/[\\/]+$/, '') + separator + resolved.join(separator)
  return line === undefined ? { path } : { path, line }
}
