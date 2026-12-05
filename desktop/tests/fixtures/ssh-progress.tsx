import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nProvider } from '../../src/i18n'
import { MachinesProvider } from '../../src/components/MachineTabs'
import { Sidebar } from '../../src/components/Sidebar'
import { SshConnectionBody } from '../../src/components/SshConnectionView'
import { TooltipProvider } from '../../src/components/ui/tooltip'
import type { ConnState, SessionMeta, SshStatus } from '../../src/types'

const machine = { id: 'remote', name: '工作服务器', host: 'fixture-host' }
const noop = () => {}

export function renderSidebar(status: SshStatus | SshStatus[] | null, sessions: SessionMeta[] = [], connection: ConnState = 'connecting'): string {
  const statuses = status === null ? [] : Array.isArray(status) ? status : [status]
  const machines = status === null ? [{ id: 'local' as const, name: '本地' }]
    : statuses.map(s => s.id === machine.id ? machine : { id: s.id, name: s.id, host: 'fixture-host' })
  const conn = Object.fromEntries(machines.map(m => [m.id, connection]))
  const ssh = Object.fromEntries(statuses.map(s => [s.id, s]))
  const loadedBackends = Object.fromEntries(machines.map(m => [m.id, true as const]))
  return renderToStaticMarkup(createElement(I18nProvider, {
    children: createElement(MachinesProvider, {
      value: { machines, conn, err: {}, ssh, reconnect: noop, openConnection: noop },
      children: createElement(TooltipProvider, { children: createElement(Sidebar, {
        width: 256, open: true, onToggle: noop, showTitleDrag: false,
        sessions, loadedBackends, machines, channels: {}, currentKey: '',
        conn: connection, backend: 'remote', workspace: '', activity: {}, projectsActive: false, scheduledActive: false,
        onSelect: noop, onNew: noop, onNewChat: noop, onNewChatIn: noop,
        onOpenProjects: noop, onOpenScheduled: noop, onOpenSettings: noop,
        onPin: noop, onRename: noop, onDelete: noop,
      }) }),
    }),
  }))
}

export function renderProgress(status: SshStatus): string {
  return renderToStaticMarkup(createElement(I18nProvider, {
    children: createElement(SshConnectionBody, {
      machine, status, question: null, error: status.phase === 'error' ? status.message : '', showHost: false,
    }),
  }))
}
