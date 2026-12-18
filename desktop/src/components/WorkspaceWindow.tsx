import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { useI18n } from '../i18n'
import { ResizeHandle } from './ResizeHandle'

export const WORKSPACE_SNAP_WIDTH = 120
export const WORKSPACE_CHAT_MIN_WIDTH = 360
export const WORKSPACE_SPLIT_MIN_WIDTH = 800

export function useCompactWorkspace(columnsRef: RefObject<HTMLElement | null>): boolean {
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const el = columnsRef.current
    if (!el) return
    const update = () => {
      const w = el.clientWidth
      if (w <= 0) return
      setCompact((prev) =>
        prev ? w < WORKSPACE_SPLIT_MIN_WIDTH + 16 : w < WORKSPACE_SPLIT_MIN_WIDTH,
      )
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [columnsRef])
  return compact
}

export function WorkspaceWindow({
  open, fullscreen, width, setWidth, onCollapse, onFullscreen, children,
}: {
  open: boolean
  fullscreen: boolean
  width: number
  setWidth: (width: number) => void
  onCollapse: () => void
  onFullscreen: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const pane = useRef<HTMLElement>(null)
  function startResize() {
    const aside = pane.current!
    const initial = aside.getBoundingClientRect().width
    const columns = aside.parentElement!
    return (deltaX: number) => {
      const next = initial - deltaX
      if (next < WORKSPACE_SNAP_WIDTH || columns.clientWidth - next < WORKSPACE_SNAP_WIDTH) {
        setWidth(initial)
        if (next < WORKSPACE_SNAP_WIDTH) onCollapse()
        else onFullscreen()
        return 'stop' as const
      }
      setWidth(next)
    }
  }
  return (
    <>
      {open && !fullscreen && <ResizeHandle start={startResize} placement="overlay" label={t('dock.resize')} />}
      <aside
        ref={pane}
        className="session-tools"
        hidden={!open}
        style={
          {
            width,
            '--workspace-snap-width': WORKSPACE_SNAP_WIDTH + 'px',
            '--workspace-chat-min-width': WORKSPACE_CHAT_MIN_WIDTH + 'px',
          } as CSSProperties
        }
      >
        {children}
      </aside>
    </>
  )
}
