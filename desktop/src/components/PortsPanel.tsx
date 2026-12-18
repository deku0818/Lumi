import { Cable, Copy, ExternalLink, Plus, X } from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { Gateway } from '../gateway'
import { useI18n } from '../i18n'
import type { ConnState, ListeningPort, MachinePortsState, PortForwardEntry } from '../types'
import { toast } from './Toast'

type Props = {
  machine: string
  machineName: string
  remote: boolean
  gateway?: Gateway
  connState: ConnState
  portsState?: MachinePortsState
  visible: boolean
}

function shortProcessName(process: string): string {
  const first = process.trim().split(/\s+/)[0] || ''
  const base = first.split('/').pop() || first
  return base.replace(/\(\d+\)$/, '')
}

function validPort(raw: string): number | null {
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
}

function parsePortInput(raw: string): { remotePort: number; localPort?: number } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':')
    if (parts.length !== 2) return null
    const localPort = validPort(parts[0])
    const remotePort = validPort(parts[1])
    return localPort && remotePort ? { remotePort, localPort } : null
  }
  const remotePort = validPort(trimmed)
  return remotePort ? { remotePort } : null
}

export const PortsPanel = memo(function PortsPanel({
  machine,
  machineName,
  remote,
  gateway,
  connState,
  portsState,
  visible,
}: Props) {
  const { t } = useI18n()
  const rootRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')

  useEffect(() => {
    if (!visible || !remote || connState !== 'open' || !gateway) return
    void gateway
      .listListeningPorts()
      .then((r) => window.lumi.ports?.syncListening(machine, r.ports))
      .catch(() => {})
  }, [visible, remote, connState, gateway, machine])

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = () => {
      if (el.clientWidth > 0) setNarrow(el.clientWidth < 470)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [visible, remote])

  useEffect(() => {
    if (adding) requestAnimationFrame(() => inputRef.current?.focus())
  }, [adding])

  const startAdd = useCallback(() => {
    setDraft('')
    setAdding(true)
  }, [])

  const cancelAdd = useCallback(() => {
    setDraft('')
    setAdding(false)
  }, [])

  const commitAdd = useCallback(
    async (rule: { remotePort: number; localPort?: number }) => {
      try {
        await window.lumi.ports?.add(machine, rule)
        setDraft('')
        setAdding(false)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [machine],
  )

  const submitAdd = useCallback(async () => {
    const parsed = parsePortInput(draft)
    if (!parsed) {
      toast.error(t('ports.invalid'))
      return
    }
    await commitAdd(parsed)
  }, [draft, t, commitAdd])

  const removePort = useCallback(
    async (remotePort: number) => {
      await window.lumi.ports?.remove(machine, remotePort).catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err))
      })
    },
    [machine],
  )

  const toggleAuto = useCallback(async () => {
    const next = !(portsState?.autoForward ?? true)
    await window.lumi.ports?.setAutoForward(machine, next).catch(() => {})
  }, [machine, portsState?.autoForward])

  const openInBrowser = useCallback((localPort: number) => {
    void window.lumi.ports?.openBrowser(localPort)
  }, [])

  const copyAddress = useCallback(
    (localPort: number) => {
      const url = `http://localhost:${localPort}`
      void navigator.clipboard.writeText(url)
      toast.info(t('ports.copied', { url }))
    },
    [t],
  )

  if (!remote) {
    return (
      <section ref={rootRef} className="ports-panel" aria-label={t('dock.ports')}>
        <div className="dock-empty">
          <Cable size={20} />
          <strong className="font-medium text-ink">{t('ports.localSession')}</strong>
          <span>{t('ports.localHint')}</span>
        </div>
      </section>
    )
  }

  const forwards: PortForwardEntry[] = portsState?.forwards ?? []
  const candidates: ListeningPort[] = portsState?.candidates ?? []
  const autoForward = portsState?.autoForward ?? true

  const renderActions = (entry: PortForwardEntry, floating: boolean) => (
    <span className={`port-row-actions${floating ? ' is-floating' : ''}`}>
      {entry.active && (
        <button
          type="button"
          className="term-icon-btn"
          title={t('ports.openBrowser')}
          aria-label={t('ports.openBrowser')}
          onClick={() => openInBrowser(entry.localPort)}
        >
          <ExternalLink size={12.5} />
        </button>
      )}
      <button
        type="button"
        className="term-icon-btn"
        title={t('ports.copyAddress')}
        aria-label={t('ports.copyAddress')}
        onClick={() => copyAddress(entry.localPort)}
      >
        <Copy size={12.5} />
      </button>
      <button
        type="button"
        className="term-icon-btn"
        title={t('ports.stop')}
        aria-label={t('ports.stop')}
        onClick={() => void removePort(entry.remotePort)}
      >
        <X size={12.5} />
      </button>
    </span>
  )

  return (
    <section ref={rootRef} className="ports-panel" aria-label={t('dock.ports')}>
      <header className="ports-toolbar titlebar-interactive">
        <div className="ports-meta">
          <strong>{machineName}</strong>
          <span>·</span>
          <span>{connState === 'open' ? t('ports.bindLoopback') : t('ports.offline')}</span>
        </div>
        <div className="ports-toolbar-actions">
          <button
            type="button"
            role="switch"
            aria-checked={autoForward}
            className="ports-auto-switch"
            onClick={() => void toggleAuto()}
          >
            <span>{t('ports.autoForward')}</span>
            <span className="ports-switch-track">
              <span className="ports-switch-thumb" />
            </span>
          </button>
          <button
            type="button"
            className="term-icon-btn"
            title={t('ports.add')}
            aria-label={t('ports.add')}
            onClick={startAdd}
          >
            <Plus size={13} />
          </button>
        </div>
      </header>

      <div className="ports-scroll">
        <table className="ports-table">
          <thead>
            <tr>
              <th className="col-port">{t('ports.col.port')}</th>
              <th className="col-addr">{t('ports.col.address')}</th>
              <th>{t('ports.col.process')}</th>
              {!narrow && <th className="col-src">{t('ports.col.source')}</th>}
            </tr>
          </thead>
          <tbody>
            {forwards.map((entry) => (
              <tr key={entry.remotePort}>
                <td>
                  <span className="port-num-cell">
                    <span className={`port-dot ${entry.active ? 'is-active' : 'is-idle'}`} />
                    <span>{entry.remotePort}</span>
                  </span>
                </td>
                <td>
                  {entry.active ? (
                    <button
                      type="button"
                      className="port-addr-link"
                      onClick={() => openInBrowser(entry.localPort)}
                    >
                      localhost:{entry.localPort}
                    </button>
                  ) : (
                    <span className="port-addr-idle">localhost:{entry.localPort}</span>
                  )}
                </td>
                <td className="proc-cell" title={entry.process}>
                  {entry.process}
                  {narrow && renderActions(entry, true)}
                </td>
                {!narrow && (
                  <td className="src-cell">
                    <span className="port-src-text">
                      {t(entry.source === 'auto' ? 'ports.source.auto' : 'ports.source.manual')}
                    </span>
                    {renderActions(entry, false)}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>

        {adding ? (
          <div className="ports-inline-box">
            <div className="ports-inline-row">
              <input
                ref={inputRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={t('ports.inputPlaceholder')}
                className="ports-inline-input"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void submitAdd()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    cancelAdd()
                  }
                }}
              />
              <button type="button" className="ports-add-btn" onClick={() => void submitAdd()}>
                {t('ports.confirm')}
              </button>
              <button type="button" className="ports-cancel-btn" onClick={cancelAdd}>
                {t('ports.cancel')}
              </button>
            </div>
            {candidates.length > 0 && (
              <div className="ports-candidates">
                <span>{t('ports.candidates')}</span>
                {candidates.slice(0, 10).map((cand) => (
                  <button
                    key={cand.port}
                    type="button"
                    className="ports-cand-chip"
                    title={cand.process || String(cand.port)}
                    onClick={() => void commitAdd({ remotePort: cand.port })}
                  >
                    <span>{cand.port}</span>
                    {cand.process && <small>{shortProcessName(cand.process)}</small>}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="ports-add-footer">
            <button type="button" className="ports-add-btn" onClick={startAdd}>
              {t('ports.add')}
            </button>
          </div>
        )}
      </div>
    </section>
  )
})
