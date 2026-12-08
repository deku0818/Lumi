import type { ReactNode } from 'react'
import { ResizeHandle } from './ResizeHandle'

export function WorkspaceWindow({
  open,
  fullscreen = false,
  width,
  setWidth,
  children,
}: {
  open: boolean
  fullscreen?: boolean
  width: number
  setWidth: (width: number) => void
  children: ReactNode
}) {
  return (
    <>
      {open && !fullscreen && <ResizeHandle width={width} setWidth={setWidth} edge="left" />}
      <aside className="session-tools" hidden={!open} style={{ width }}>
        {children}
      </aside>
    </>
  )
}
