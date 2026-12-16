import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  Activity,
  Cable,
  Check,
  FolderOpen,
  Layers,
  Maximize2,
  MessagesSquare,
  Minimize2,
  Terminal,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  clamp,
  dockTools,
  findTool,
  geometry,
  moveTab,
  open,
  remove,
  restoreLayout,
  setRatio,
} from '../lib/dockLayout'
import type { Layout, Rect, Tool, Zone } from '../lib/dockLayout'
import { useI18n } from '../i18n'
import { Button } from './ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'

const icons = { files: FolderOpen, term: Terminal, ports: Cable, activity: Activity, agent: MessagesSquare }
const storageKey = 'lumi-tool-dock-layout-v1'
export function useToolDock() {
  const [layout, save] = useState(() => restoreLayout(localStorage.getItem(storageKey)))
  const [focusedTool, setFocus] = useState<Tool | 'workspace' | null>(null)
  const focus = focusedTool && focusedTool !== 'workspace' ? findTool(layout, focusedTool)?.id : null
  const fullscreen = focusedTool === 'workspace' || !!focus
  useEffect(() => {
    localStorage.setItem(storageKey, JSON.stringify({ ...layout, portsMigrated: true }))
  }, [layout])
  const reveal = useCallback((id: Tool) => {
    save((old) => open(old, id))
    setFocus(current => current && current !== 'workspace' ? id : current)
  }, [])
  function visible(id: Tool) {
    const g = findTool(layout, id)
    return !!g && g.active === id && (!focus || g.id === focus)
  }
  return { layout, save, focus, fullscreen, setFocus, reveal, visible }
}
type Dock = ReturnType<typeof useToolDock>
export function ToolMenu({ layout, onReveal }: { layout: Layout; onReveal: (tool: Tool) => void }) {
  const { t } = useI18n()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" title={t('dock.modules')} aria-label={t('dock.modules')}>
          <Layers />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {dockTools.map((id) => {
          const Icon = icons[id]
          return (
            <DropdownMenuItem key={id} onSelect={() => onReveal(id)}>
              <Icon size={14} />
              {t('dock.' + id)}
              {findTool(layout, id) && <Check size={12} className="ml-auto" />}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
const style = (r: Rect): CSSProperties => ({ left: r.x, top: r.y, width: r.w, height: r.h })
function previewRect(r: Rect, zone: Zone) {
  if (zone === 'left' || zone === 'right')
    return { ...r, x: r.x + (zone === 'right' ? r.w / 2 : 0), w: r.w / 2 }
  if (zone === 'top' || zone === 'bottom')
    return { ...r, y: r.y + (zone === 'bottom' ? r.h / 2 : 0), h: r.h / 2 }
  return r
}
type Gesture =
  { kind: 'tab'; tool: Tool } | { kind: 'ratio'; id: string; axis: 'x' | 'y'; ratio: number; parent: Rect }
type Drag = Gesture & { x: number; y: number; initial: Layout; moved: boolean; pointer: number }
type Hint = { target: string; zone: Zone; before?: Tool; rect: Rect }
export function ToolDock({
  dock,
  open,
  activityCount,
  portsCount = 0,
  children,
}: {
  dock: Dock
  open: boolean
  activityCount: number
  portsCount?: number
  children: Record<Tool, ReactNode>
}) {
  const { t } = useI18n()
  const { save, focus, fullscreen, setFocus } = dock
  const [draft, setDraft] = useState<Layout | null>(null)
  const l = draft ?? dock.layout
  const board = useRef<HTMLDivElement>(null),
    action = useRef<Drag | null>(null)
  const [size, resize] = useState({ w: 0, h: 0 }),
    [hint, setHint] = useState<Hint | null>(null),
    [drag, setDrag] = useState(false)
  const box = { x: 0, y: 0, w: size.w, h: size.h }
  const { leaves, bars } = geometry(l.root, box)
  const full = leaves.find(({ group }) => group.id === focus)
  const visible = full ? [{ group: full.group, rect: box }] : leaves
  useLayoutEffect(() => {
    if (!open) return
    const el = board.current!
    const measure = () => resize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ob = new ResizeObserver(measure)
    ob.observe(el)
    return () => ob.disconnect()
  }, [open])
  useLayoutEffect(() => {
    for (const tab of board.current?.querySelectorAll<HTMLElement>('[data-dock-tab][aria-selected=true]') ??
      []) {
      const strip = tab.parentElement!
      const item = tab.getBoundingClientRect(),
        bounds = strip.getBoundingClientRect()
      if (item.left < bounds.left) strip.scrollLeft += item.left - bounds.left
      else if (item.right > bounds.right) strip.scrollLeft += item.right - bounds.right
    }
  }, [dock.layout, focus, size])
  const cancel = useCallback(() => {
    action.current = null
    setDraft(null)
    setDrag(false)
    setHint(null)
  }, [])
  useEffect(() => {
    if (!fullscreen && !drag) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      cancel()
      setFocus(null)
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [fullscreen, drag, cancel, setFocus])
  function start(e: ReactPointerEvent, params: Gesture) {
    if (e.button !== 0 || !e.isPrimary) return
    e.preventDefault()
    if (e.currentTarget instanceof HTMLButtonElement) e.currentTarget.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    action.current = { ...params, pointer: e.pointerId, x: e.clientX, y: e.clientY, initial: l, moved: false }
  }
  function dropAt(e: ReactPointerEvent, tool: Tool): Hint | null {
    const bounds = board.current!.getBoundingClientRect(),
      x = e.clientX - bounds.left,
      y = e.clientY - bounds.top
    const target = visible.find(({ rect: r }) => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h)
    if (!target) return null
    const { group: g, rect: r } = target,
      dx = (x - r.x) / r.w,
      dy = (y - r.y) / r.h
    let zone: Zone = 'center',
      before: Tool | undefined
    if (y - r.y < 34) {
      before = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-dock-tab]')
        ?.dataset.dockTab as Tool | undefined
    } else if (!full) {
      const sides: [Zone, number][] = [
        ['left', dx],
        ['right', 1 - dx],
        ['top', dy],
        ['bottom', 1 - dy],
      ]
      const [side, dist] = sides.sort((a, b) => a[1] - b[1])[0]
      if (dist < 0.25 && (side === 'top' || side === 'bottom' ? r.h >= 230 : r.w >= 300)) zone = side
    }
    if (g.tabs.includes(tool) && (g.tabs.length === 1 || (zone === 'center' && !before))) return null
    return { target: g.id, zone, before, rect: previewRect(r, zone) }
  }
  function move(e: ReactPointerEvent) {
    const a = action.current
    if (!a || a.pointer !== e.pointerId) return
    const dx = e.clientX - a.x,
      dy = e.clientY - a.y
    if (!a.moved && Math.abs(dx) + Math.abs(dy) < 5) return
    a.moved = true
    setDrag(true)
    if (a.kind === 'tab') {
      setHint(dropAt(e, a.tool))
      return
    }
    const total = (a.axis === 'x' ? a.parent.w : a.parent.h) - 6
    const delta = (a.axis === 'x' ? dx : dy) / total
    const min = Math.min(0.45, (a.axis === 'x' ? 135 : 104) / total)
    setDraft(setRatio(a.initial, a.id, clamp(a.ratio + delta, min, 1 - min)))
  }
  function finish(e: ReactPointerEvent) {
    const a = action.current
    if (!a || a.pointer !== e.pointerId) return
    cancel()
    if (a.kind !== 'tab') {
      if (draft) save(draft)
      return
    }
    if (!a.moved) {
      dock.reveal(a.tool)
      return
    }
    const dest = dropAt(e, a.tool)
    if (dest) {
      save(moveTab(a.initial, a.tool, dest.target, dest.zone, dest.before))
    }
  }
  function button(key: string, Icon: LucideIcon, fn: () => void) {
    return (
      <button title={t(key)} aria-label={t(key)} onClick={fn}>
        <Icon size={13} />
      </button>
    )
  }
  return (
    <div
      className={'tool-dock' + (drag ? ' is-dragging' : '')}
      ref={board}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
    >
      {visible.map(({ group: g, rect: r }) => (
        <div className="group-frame" data-group={g.id} key={g.id} style={style(r)}>
          <header className="group-head titlebar-interactive">
            <div className="tool-tabs" role="tablist">
              {g.tabs.map((tool) => {
                const Icon = icons[tool]
                return (
                  <button
                    role="tab"
                    key={tool}
                    aria-selected={g.active === tool}
                    title={t('dock.' + tool)}
                    data-dock-tab={tool}
                    onPointerDown={(e) => start(e, { kind: 'tab', tool })}
                    onClick={(e) => {
                      if (e.detail === 0) dock.reveal(tool)
                    }}
                  >
                    <Icon size={14} />
                    {t('dock.' + tool)}
                    {tool === 'activity' && activityCount > 0 && <small>{activityCount}</small>}
                    {tool === 'ports' && portsCount > 0 && <small>{portsCount}</small>}
                  </button>
                )
              })}
            </div>
            <div className="group-actions">
              {button(fullscreen ? 'dock.restore' : 'dock.maximize', fullscreen ? Minimize2 : Maximize2, () =>
                setFocus(fullscreen ? null : g.active),
              )}
              {button('dock.close', X, () => {
                save(remove(l, g.active))
                setFocus(null)
              })}
            </div>
          </header>
        </div>
      ))}
      {dockTools.map((tool) => {
        const owner = visible.find((v) => v.group.active === tool),
          r = owner?.rect
        return (
          <section
            key={tool}
            role="tabpanel"
            aria-label={t('dock.' + tool)}
            data-dock-content={tool}
            hidden={!owner}
            className="tool-content"
            style={
              r
                ? style({ x: r.x + 1, y: r.y + 35, w: Math.max(0, r.w - 2), h: Math.max(0, r.h - 36) })
                : undefined
            }
          >
            {children[tool]}
          </section>
        )
      })}
      {!full &&
        bars.map((b) => (
          <div
            role="separator"
            aria-label={t('dock.resize')}
            aria-orientation={b.split.axis === 'x' ? 'vertical' : 'horizontal'}
            data-axis={b.split.axis}
            key={b.split.id}
            className="divider"
            style={style(b.rect)}
            onPointerDown={(e) =>
              start(e, {
                kind: 'ratio',
                id: b.split.id,
                axis: b.split.axis,
                ratio: b.split.ratio,
                parent: b.parent,
              })
            }
          />
        ))}
      {hint && (
        <div className="drop-hint" style={style(hint.rect)} data-zone={hint.zone}>
          <span>{t('dock.' + hint.zone)}</span>
        </div>
      )}
    </div>
  )
}
