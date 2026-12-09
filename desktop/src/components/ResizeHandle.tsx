import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { FLOAT_GAP } from '@/lib/utils'

export function usePersistedFlag(key: string, defaultOpen: boolean): [boolean, () => void] {
  const [on, setOn] = useState(() => {
    const saved = localStorage.getItem(key)
    return saved === null ? defaultOpen : saved === '1'
  })
  const toggle = useCallback(() => setOn((o) => !o), [])
  useEffect(() => {
    localStorage.setItem(key, on ? '1' : '0')
  }, [key, on])
  return [on, toggle]
}

// 边栏宽度：持久化到 localStorage，越界（含历史脏值）回退默认值。
export function useResizableWidth(key: string, def: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  const [width, setRaw] = useState(() => {
    const v = Number(localStorage.getItem(key))
    return v >= min && v <= max ? v : def
  })
  useEffect(() => {
    localStorage.setItem(key, String(width))
  }, [key, width])
  // 设值器自带边界钳制，调用方无需再关心 min/max
  const setWidth = (w: number) => setRaw(Math.max(min, Math.min(max, w)))
  return { width, setWidth }
}

type ResizeMove = (deltaX: number) => void | 'stop'

export function ResizeHandle({ start, placement = 'inline', label }: {
  start: () => ResizeMove
  placement?: 'inline' | 'floating' | 'overlay'
  label?: string
}) {
  const cleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => cleanup.current?.(), [])

  function onPointerDown(event: ReactPointerEvent) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    const startX = event.clientX, pointer = event.pointerId
    const resize = start()
    function move(e: PointerEvent) {
      if (e.pointerId === pointer && resize(e.clientX - startX) === 'stop') finish()
    }
    function release(e: PointerEvent) {
      if (e.pointerId === pointer) finish()
    }
    function finish() {
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', release)
      document.removeEventListener('pointercancel', release)
      window.removeEventListener('blur', finish)
      document.body.classList.remove('resizing-col')
      cleanup.current = null
    }
    cleanup.current?.()
    cleanup.current = finish
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerup', release)
    document.addEventListener('pointercancel', release)
    window.addEventListener('blur', finish)
    document.body.classList.add('resizing-col')
  }
  return (
    <div
      role="separator" aria-orientation="vertical" aria-label={label} tabIndex={label ? 0 : undefined}
      onPointerDown={onPointerDown}
      onKeyDown={e => {
        if (!label || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
        e.preventDefault()
        start()(e.key === 'ArrowLeft' ? -24 : 24)
      }}
      style={placement === 'floating' ? { transform: `translateX(${FLOAT_GAP}px)` } : undefined}
      className={`shrink-0 w-1.5 z-10 touch-none cursor-col-resize ${placement === 'overlay' ? '-mx-0.75' : '-mx-0.5'}`}
    />
  )
}
