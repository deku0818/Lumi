import type { FitAddon as FitAddonType } from '@xterm/addon-fit'
import type { Terminal as XTermType } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { Plus, Terminal as TerminalIcon, X } from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { Gateway } from '../gateway'
import { useLatest } from '../hooks/useLatest'
import { useI18n } from '../i18n'
import type { ConnState } from '../types'
import { toast } from './Toast'

let xtermModulesPromise: Promise<{
  XTerm: typeof XTermType
  FitAddon: typeof FitAddonType
}> | null = null

function loadXtermModules() {
  if (!xtermModulesPromise) {
    xtermModulesPromise = Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
    ]).then(([xt, fit]) => ({ XTerm: xt.Terminal, FitAddon: fit.FitAddon }))
  }
  return xtermModulesPromise
}

type Props = {
  machine: string
  workspace: string
  gateway?: Gateway
  connState: ConnState
  visible: boolean
}

type TabMeta = {
  id: string
  title: string
}

type LiveTerm = {
  id: string
  term: XTermType
  fit: FitAddonType
  el: HTMLDivElement
  seq: number
  alive: boolean
  decoder: TextDecoder
  urlTail: string
  disposeData: () => void
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const LOCAL_URL_PORT_RE =
  /\bhttps?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b/gi

export function extractLocalUrlPorts(rawText: string): number[] {
  const clean = rawText.replace(ANSI_ESCAPE_RE, '')
  const found: number[] = []
  for (const match of clean.matchAll(LOCAL_URL_PORT_RE)) {
    const port = Number(match[1])
    if (Number.isInteger(port) && port >= 1 && port <= 65535 && port !== 22 && !found.includes(port)) {
      found.push(port)
    }
  }
  return found
}

function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)))
  }
  return btoa(parts.join(''))
}

function decodeBase64(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0)
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function readXtermTheme() {
  const style = getComputedStyle(document.documentElement)
  const light = document.documentElement.classList.contains('light')
  const v = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  const bg = v('--color-canvas', light ? '#fcfcfb' : '#20201e')
  const fg = v('--color-ink', light ? '#373634' : '#ececea')
  const muted = v('--color-muted', light ? '#6b6863' : '#a4a19b')
  const accent = v('--color-accent', light ? '#b8860b' : '#ffcc00')
  const green = v('--color-success', light ? '#3ba855' : '#4cd964')
  const red = v('--color-error', light ? '#b33a3a' : '#d94c4c')
  const blue = v('--color-info', light ? '#1565c0' : '#42a5f5')
  return {
    background: bg,
    foreground: fg,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: light ? 'rgba(184, 134, 11, 0.22)' : 'rgba(255, 204, 0, 0.24)',
    black: light ? '#373634' : '#1e1e1c',
    red,
    green,
    yellow: accent,
    blue,
    magenta: light ? '#8e44ad' : '#c792ea',
    cyan: light ? '#00838f' : '#7fdbca',
    white: fg,
    brightBlack: muted,
    brightRed: red,
    brightGreen: green,
    brightYellow: accent,
    brightBlue: blue,
    brightMagenta: light ? '#9b59b6' : '#d6acff',
    brightCyan: light ? '#0097a7' : '#95e6cb',
    brightWhite: light ? '#111111' : '#ffffff',
  }
}

export const TerminalPanel = memo(function TerminalPanel({
  machine,
  workspace,
  gateway,
  connState,
  visible,
}: Props) {
  const { t } = useI18n()
  const stageRef = useRef<HTMLDivElement>(null)
  const liveRef = useRef<Map<string, LiveTerm>>(new Map())
  const portSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gwRef = useLatest(gateway)
  const machineRef = useLatest(machine)
  const tRef = useLatest(t)

  const [tabs, setTabs] = useState<TabMeta[]>([])
  const [activeId, setActiveId] = useState('')
  const [syncedScope, setSyncedScope] = useState('')
  const [opening, setOpening] = useState(false)
  const activeIdRef = useRef('')
  const openingRef = useRef(false)

  const selectTab = useCallback((id: string) => {
    activeIdRef.current = id
    setActiveId(id)
  }, [])

  const scopeKey = `${machine}::${workspace}`
  const platformStr = (
    (typeof window !== 'undefined' && window.lumi?.platform) ||
    (typeof navigator !== 'undefined' && navigator.platform) ||
    ''
  ).toLowerCase()
  const isMac = platformStr.includes('darwin') || platformStr.includes('mac')

  const syncRemotePorts = useCallback((targetMachine: string) => {
    const gw = gwRef.current
    if (!gw || gw.state !== 'open' || targetMachine === 'local') return
    void gw
      .listListeningPorts()
      .then((r) => window.lumi.ports?.syncListening(targetMachine, r.ports))
      .catch(() => {})
  }, [gwRef])

  const applyChunk = useCallback(
    (inst: LiveTerm, seq: number, b64: string, live = false) => {
      const bytes = decodeBase64(b64)
      if (!bytes.length || seq <= inst.seq) return
      const startSeq = seq - bytes.length
      const slice = startSeq < inst.seq ? bytes.subarray(inst.seq - startSeq) : bytes
      inst.seq = seq
      inst.term.write(slice)

      const targetMachine = machineRef.current
      if (live && targetMachine !== 'local') {
        const clean = inst.decoder.decode(slice, { stream: true }).replace(ANSI_ESCAPE_RE, '')
        const ports = extractLocalUrlPorts(inst.urlTail + clean)
        inst.urlTail = clean.slice(-64)
        if (ports.length > 0) {
          for (const port of ports) {
            void window.lumi.ports?.hintPort(targetMachine, port)
          }
          syncRemotePorts(targetMachine)
          if (portSyncTimerRef.current) clearTimeout(portSyncTimerRef.current)
          portSyncTimerRef.current = setTimeout(() => {
            portSyncTimerRef.current = null
            syncRemotePorts(targetMachine)
          }, 450)
        }
      }
    },
    [machineRef, syncRemotePorts],
  )

  const destroyXterm = useCallback((termId: string) => {
    const inst = liveRef.current.get(termId)
    if (!inst) return
    liveRef.current.delete(termId)
    inst.disposeData()
    inst.term.dispose()
    inst.el.remove()
  }, [])

  const dropTab = useCallback(
    (termId: string) => {
      destroyXterm(termId)
      setTabs((prev) => {
        const idx = prev.findIndex((item) => item.id === termId)
        if (idx < 0) return prev
        const next = prev.filter((item) => item.id !== termId)
        if (activeIdRef.current === termId) {
          const fallback = next[Math.min(idx, next.length - 1)]?.id ?? ''
          activeIdRef.current = fallback
          setActiveId(fallback)
        }
        return next
      })
    },
    [destroyXterm],
  )

  const mountXterm = useCallback(
    async (termId: string): Promise<LiveTerm | null> => {
      const existing = liveRef.current.get(termId)
      if (existing) return existing
      const { XTerm, FitAddon } = await loadXtermModules()
      const again = liveRef.current.get(termId)
      if (again) return again
      const stage = stageRef.current
      if (!stage) return null

      const el = document.createElement('div')
      el.className = 'term-instance'
      el.hidden = activeIdRef.current !== termId
      stage.appendChild(el)

      const term = new XTerm({
        cursorBlink: true,
        fontSize: 12.5,
        lineHeight: 1.38,
        fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
        scrollback: 5000,
        allowProposedApi: false,
        theme: readXtermTheme(),
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.open(el)

      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== 'keydown') return true
        const key = ev.key.toLowerCase()
        if (isMac) {
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && key === 'c' && term.hasSelection()) {
            void navigator.clipboard.writeText(term.getSelection())
            return false
          }
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && key === 'k') {
            term.clear()
            return false
          }
        } else {
          if (ev.ctrlKey && !ev.metaKey && !ev.altKey && key === 'c' && (ev.shiftKey || term.hasSelection())) {
            const sel = term.getSelection()
            if (sel) {
              void navigator.clipboard.writeText(sel)
              if (!ev.shiftKey) term.clearSelection()
            }
            return false
          }
          if (ev.ctrlKey && !ev.metaKey && !ev.altKey && key === 'v') {
            ev.preventDefault()
            void navigator.clipboard.readText().then((txt) => {
              if (txt) term.paste(txt)
            })
            return false
          }
        }
        return true
      })

      const dataSub = term.onData((data) => {
        if (!inst.alive) {
          if (data === '\r' || data === '\n') dropTab(termId)
          return
        }
        const gw = gwRef.current
        if (!gw || gw.state !== 'open') return
        void gw.termInput(termId, encodeBase64(data)).catch(() => {})
      })

      const inst: LiveTerm = {
        id: termId,
        term,
        fit,
        el,
        seq: 0,
        alive: true,
        decoder: new TextDecoder(),
        urlTail: '',
        disposeData: () => dataSub.dispose(),
      }
      liveRef.current.set(termId, inst)
      if (!el.hidden && stage.clientWidth > 20 && stage.clientHeight > 20) {
        try {
          fit.fit()
        } catch {
          /* ignore hidden layout measurement */
        }
      }
      return inst
    },
    [isMac, dropTab, gwRef],
  )

  const clearAllLive = useCallback(() => {
    if (portSyncTimerRef.current) {
      clearTimeout(portSyncTimerRef.current)
      portSyncTimerRef.current = null
    }
    for (const id of [...liveRef.current.keys()]) destroyXterm(id)
  }, [destroyXterm])

  useEffect(() => {
    const observer = new MutationObserver(() => {
      const nextTheme = readXtermTheme()
      for (const inst of liveRef.current.values()) {
        inst.term.options.theme = nextTheme
      }
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    clearAllLive()
    setTabs([])
    selectTab('')
  }, [scopeKey, clearAllLive, selectTab])

  useEffect(() => clearAllLive, [clearAllLive])

  const fitActive = useCallback(() => {
    if (!visible) return
    const stage = stageRef.current
    const inst = liveRef.current.get(activeIdRef.current)
    if (!stage || !inst || stage.clientWidth < 20 || stage.clientHeight < 20) return
    try {
      inst.fit.fit()
      const gw = gwRef.current
      if (gw && gw.state === 'open' && inst.alive) {
        void gw.termResize(inst.id, inst.term.cols, inst.term.rows).catch(() => {})
      }
    } catch {
      /* ignore fit error during hidden transition */
    }
  }, [visible, gwRef])

  useEffect(() => {
    for (const [id, inst] of liveRef.current) {
      inst.el.hidden = id !== activeId
    }
    if (visible && activeId) {
      requestAnimationFrame(() => {
        fitActive()
        liveRef.current.get(activeId)?.term.focus()
      })
    }
  }, [activeId, visible, fitActive])

  useEffect(() => {
    if (!visible) return
    const stage = stageRef.current
    if (!stage) return
    const ro = new ResizeObserver(() => fitActive())
    ro.observe(stage)
    return () => ro.disconnect()
  }, [visible, fitActive])

  useEffect(() => {
    if (!gateway) return
    return gateway.onEvent((ev) => {
      if (ev.type === 'term.output') {
        const inst = liveRef.current.get(ev.payload.term_id)
        if (inst) applyChunk(inst, ev.payload.seq, ev.payload.data, true)
      } else if (ev.type === 'term.exit') {
        const { term_id, exit_code } = ev.payload
        if (exit_code === 0) {
          dropTab(term_id)
          return
        }
        const inst = liveRef.current.get(term_id)
        if (inst) {
          inst.alive = false
          inst.term.writeln(`\r\n\x1b[90m${tRef.current('term.exited', { code: String(exit_code) })}\x1b[0m`)
        }
      }
    })
  }, [gateway, applyChunk, dropTab, tRef])

  const estimateDims = useCallback(() => {
    const stage = stageRef.current
    if (!stage || stage.clientWidth < 40 || stage.clientHeight < 40) return { cols: 80, rows: 24 }
    return {
      cols: Math.max(20, Math.floor((stage.clientWidth - 16) / 7.6)),
      rows: Math.max(6, Math.floor((stage.clientHeight - 12) / 17.5)),
    }
  }, [])

  const openNewTab = useCallback(async () => {
    if (!gateway || connState !== 'open' || openingRef.current) return
    openingRef.current = true
    setOpening(true)
    const { cols, rows } = estimateDims()
    try {
      const snap = await gateway.termOpen(workspace, cols, rows)
      setTabs((prev) =>
        prev.some((item) => item.id === snap.term_id)
          ? prev
          : [...prev, { id: snap.term_id, title: snap.title }],
      )
      selectTab(snap.term_id)
      const inst = await mountXterm(snap.term_id)
      if (inst) applyChunk(inst, snap.seq, snap.buffer)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      openingRef.current = false
      setOpening(false)
    }
  }, [gateway, connState, workspace, estimateDims, selectTab, mountXterm, applyChunk])

  useEffect(() => {
    if (!gateway || connState !== 'open' || !visible) return
    let cancelled = false
    void (async () => {
      try {
        const { terminals } = await gateway.termList(workspace)
        if (cancelled) return
        if (terminals.length === 0) {
          if (liveRef.current.size === 0 && !openingRef.current) {
            await openNewTab()
          }
          return
        }
        setTabs(terminals.map((item) => ({ id: item.term_id, title: item.title })))
        const nextActive = terminals.some((item) => item.term_id === activeIdRef.current)
          ? activeIdRef.current
          : terminals[0].term_id
        selectTab(nextActive)
        for (const item of terminals) {
          const inst = await mountXterm(item.term_id)
          if (cancelled) return
          if (!inst) continue
          const snap = await gateway.termAttach(item.term_id, inst.seq)
          if (cancelled) return
          applyChunk(inst, snap.seq, snap.buffer)
        }
      } catch {
        /* reconnect effect retries when open */
      } finally {
        if (!cancelled) setSyncedScope(scopeKey)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [gateway, connState, visible, workspace, scopeKey, selectTab, mountXterm, applyChunk, openNewTab])

  const closeTab = useCallback(
    async (termId: string) => {
      dropTab(termId)
      if (gateway && connState === 'open') {
        await gateway.termClose(termId).catch(() => {})
      }
    },
    [dropTab, gateway, connState],
  )

  const disconnectedEmpty = (connState !== 'open' || !gateway) && tabs.length === 0
  const loadingEmpty = !disconnectedEmpty && tabs.length === 0 && (opening || (visible && syncedScope !== scopeKey))

  return (
    <section className="term-panel" aria-label={t('dock.term')}>
      {!disconnectedEmpty && (
        <header className="term-header titlebar-interactive">
          {loadingEmpty ? (
            <div className="lumi-skel-block lumi-skel h-5 w-16 rounded-md" aria-busy="true" />
          ) : (
            <>
              <div className="term-tabs" role="tablist">
                {tabs.map((tab) => {
                  const selected = tab.id === activeId
                  return (
                    <div key={tab.id} className="term-tab" data-selected={selected}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        className="term-tab-btn"
                        onClick={() => selectTab(tab.id)}
                      >
                        <TerminalIcon size={12} />
                        <span>{tab.title}</span>
                      </button>
                      <button
                        type="button"
                        className="term-tab-close"
                        title={t('term.close')}
                        aria-label={t('term.close')}
                        onClick={() => void closeTab(tab.id)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  )
                })}
              </div>
              <button
                type="button"
                className="term-icon-btn"
                title={t('term.new')}
                aria-label={t('term.new')}
                onClick={() => void openNewTab()}
              >
                <Plus size={13} />
              </button>
            </>
          )}
        </header>
      )}
      {disconnectedEmpty && (
        <div className="dock-empty">
          <TerminalIcon size={20} />
          {t('term.connecting')}
        </div>
      )}
      {loadingEmpty && (
        <div className="term-skeleton lumi-skel-block" aria-busy="true" aria-label={t('term.connecting')}>
          <div className="term-skeleton-row">
            <span className="lumi-skel h-2.5 w-24 opacity-60" />
            <span className="lumi-skel h-2.5 w-36" />
          </div>
          <span className="lumi-skel h-2.5 w-[62%] opacity-75" />
          <span className="lumi-skel h-2.5 w-[44%] opacity-55" />
          <span className="lumi-skel h-2.5 w-[28%] opacity-45" />
        </div>
      )}
      {!disconnectedEmpty && !loadingEmpty && tabs.length === 0 && (
        <div className="dock-empty">
          <button type="button" className="ports-add-btn" onClick={() => void openNewTab()}>
            <Plus size={13} />
            {t('term.new')}
          </button>
        </div>
      )}
      <div ref={stageRef} className="term-stage" hidden={disconnectedEmpty || tabs.length === 0} />
    </section>
  )
})
