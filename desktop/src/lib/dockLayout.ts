export const dockTools = ['files', 'term', 'ports', 'activity', 'agent'] as const
export type Tool = (typeof dockTools)[number]
export type Group = { kind: 'group'; id: string; tabs: Tool[]; active: Tool }
export type Split = { kind: 'split'; id: string; axis: 'x' | 'y'; ratio: number; a: Node; b: Node }
export type Node = Group | Split
export type Rect = { x: number; y: number; w: number; h: number }
export type Layout = { root: Node | null }
export type Zone = 'center' | 'left' | 'right' | 'top' | 'bottom'
const uid = () => crypto.randomUUID()
const group = (tabs: Tool[]): Group => ({ kind: 'group', id: uid(), tabs, active: tabs[0] })
const split = (a: Node, b: Node, axis: 'x' | 'y', ratio = 0.5): Split => ({
  kind: 'split',
  id: uid(),
  axis,
  ratio,
  a,
  b,
})
export const initial = (): Layout => ({
  root: split(group(['files']), group(['term', 'ports', 'activity']), 'y', 0.64),
})
export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(v, b))

function mapTree(node: Node | null, edit: (n: Node) => Node | null): Node | null {
  if (!node) return null
  if (node.kind === 'group') return edit(node)
  const a = mapTree(node.a, edit),
    b = mapTree(node.b, edit)
  return !a ? b : !b ? a : edit({ ...node, a, b })
}
function change(layout: Layout, id: string, edit: (n: Group) => Group | null): Layout {
  return {
    root: mapTree(layout.root, (node) => (node.kind === 'group' && node.id === id ? edit(node) : node)),
  }
}
function groups(n: Node | null): Group[] {
  return !n ? [] : n.kind === 'group' ? [n] : [...groups(n.a), ...groups(n.b)]
}
export const allGroups = (l: Layout) => groups(l.root)
export const findTool = (l: Layout, t: Tool) => allGroups(l).find((g) => g.tabs.includes(t))
const select = (l: Layout, g: Group, t: Tool) =>
  g.active === t ? l : change(l, g.id, n => ({ ...n, active: t }))
export function remove(l: Layout, t: Tool): Layout {
  const g = findTool(l, t)
  return !g
    ? l
    : change(l, g.id, (n) => {
        const tabs = n.tabs.filter((id) => id !== t)
        return tabs.length
          ? {
              ...n,
              tabs,
              active: n.active === t ? tabs[Math.min(n.tabs.indexOf(t), tabs.length - 1)] : n.active,
            }
          : null
      })
}
export function open(l: Layout, t: Tool): Layout {
  const current = findTool(l, t)
  if (current) return select(l, current, t)
  const target = allGroups(l).at(-1)
  return target
    ? change(l, target.id, (g) => ({ ...g, tabs: [...g.tabs, t], active: t }))
    : { ...l, root: group([t]) }
}
export function moveTab(l: Layout, t: Tool, target: string, zone: Zone, before?: Tool): Layout {
  const src = findTool(l, t),
    dest = allGroups(l).find((g) => g.id === target)
  if (!src || !dest) return l
  if (src.id === target && zone === 'center' && (!before || before === t)) return select(l, src, t)
  if (src.id === target && src.tabs.length === 1) return l
  const stripped = remove(l, t)
  if (zone === 'center')
    return change(stripped, target, (g) => {
      const tabs = [...g.tabs]
      tabs.splice(before && tabs.includes(before) ? tabs.indexOf(before) : tabs.length, 0, t)
      return { ...g, tabs, active: t }
    })
  const added = group([t]),
    axis = zone === 'left' || zone === 'right' ? 'x' : 'y'
  return {
    ...stripped,
    root: mapTree(stripped.root, (n) =>
      n.id !== target ? n : zone === 'left' || zone === 'top' ? split(added, n, axis) : split(n, added, axis),
    ),
  }
}
export function setRatio(l: Layout, id: string, ratio: number): Layout {
  return { ...l, root: mapTree(l.root, (n) => (n.kind === 'split' && n.id === id ? { ...n, ratio } : n)) }
}
export function geometry(root: Node | null, box: Rect) {
  const leaves: { group: Group; rect: Rect }[] = [],
    bars: { split: Split; rect: Rect; parent: Rect }[] = []
  function visit(n: Node, r: Rect) {
    if (n.kind === 'group') {
      leaves.push({ group: n, rect: r })
      return
    }
    const x = n.axis === 'x',
      len = x ? r.w : r.h,
      cut = Math.round((len - 6) * n.ratio)
    const a = x ? { ...r, w: cut } : { ...r, h: cut }
    const bar = x ? { ...r, x: r.x + cut, w: 6 } : { ...r, y: r.y + cut, h: 6 }
    const b = x ? { ...r, x: bar.x + 6, w: len - cut - 6 } : { ...r, y: bar.y + 6, h: len - cut - 6 }
    bars.push({ split: n, rect: bar, parent: r })
    visit(n.a, a)
    visit(n.b, b)
  }
  if (root) visit(root, box)
  return { leaves, bars }
}

export function restoreLayout(saved: string | null): Layout {
  if (!saved) return initial()
  try {
    const value = JSON.parse(saved)
    const ids = new Set<string>(),
      tools = new Set<Tool>()
    function valid(n: Node): boolean {
      if (!n || typeof n.id !== 'string' || ids.has(n.id)) return false
      ids.add(n.id)
      if (n.kind === 'split')
        return (
          ['x', 'y'].includes(n.axis) &&
          Number.isFinite(n.ratio) &&
          n.ratio > 0 &&
          n.ratio < 1 &&
          valid(n.a) &&
          valid(n.b)
        )
      return (
        n.kind === 'group' &&
        Array.isArray(n.tabs) &&
        n.tabs.includes(n.active) &&
        n.tabs.every((t) => {
          if (!dockTools.includes(t) || tools.has(t)) return false
          tools.add(t)
          return true
        })
      )
    }
    if (value.root !== null && !valid(value.root)) return initial()
    let root: Node | null = value.root
    // Fold groups detached by the previous layout into the dock, preserving their tabs.
    for (const { group } of value.floats ?? []) {
      if (group.kind !== 'group' || !valid(group)) return initial()
      root = root ? split(root, group, 'y', 0.58) : group
    }
    let restored: Layout = { root }
    if (!value.portsMigrated && root && !findTool(restored, 'ports')) {
      const termGroup = findTool(restored, 'term')
      if (termGroup) {
        const idx = termGroup.tabs.indexOf('term')
        const tabs = [...termGroup.tabs]
        tabs.splice(idx + 1, 0, 'ports')
        restored = change(restored, termGroup.id, (g) => ({ ...g, tabs }))
      }
    }
    return restored
  } catch {
    /* Ignore invalid persisted layouts. */
  }
  return initial()
}
