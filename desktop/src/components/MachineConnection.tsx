import { useRef, useState } from 'react'
import type { BackendRemote, Machine } from '../types'
import { useI18n } from '../i18n'
import { errorMessage } from '@/lib/utils'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './ui/dialog'
import { MachineMark, useMachine, useMachineSsh, useMachineStatus } from './MachineTabs'
import { StatusDot } from './SettingsKit'
import { SshConnectionBody, SshQuestionAction } from './SshConnectionView'
import { useSshQuestion } from './SshPrompts'
import { toast } from './Toast'

export function MachineConnection({ machine, focusSidebar }: { machine: Machine; focusSidebar: () => void }) {
  const { t } = useI18n()
  const { state } = useMachineStatus(machine.id)
  const trigger = useRef<HTMLButtonElement>(null)
  const stopped = state === 'stopped'
  return (
    <Dialog>
      {state !== 'connected' && <DialogTrigger asChild>
        <button ref={trigger} className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-xs text-ink hover:bg-surface">
          <MachineMark id={machine.id} size={14} />
          <span className="truncate">{machine.name}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
            <StatusDot tone={stopped ? 'error' : 'warn'} />
            {t(stopped ? 'sidebar.disconnected' : 'sidebar.connecting')}
          </span>
        </button>
      </DialogTrigger>}
      <DialogContent className="sm:max-w-[480px] max-h-[85vh] overflow-y-auto p-5" aria-describedby={undefined}
        onCloseAutoFocus={event => {
          if (!trigger.current?.isConnected) {
            event.preventDefault()
            focusSidebar()
          }
        }}>
        <DialogTitle className="flex items-center gap-2.5 pr-6">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface"><MachineMark id={machine.id} size={18} /></span>
          {t('connection.progressTitle', { name: machine.name })}
        </DialogTitle>
        {'host' in machine ? <RemoteProgress machine={machine} /> : <GatewayProgress id={machine.id} />}
      </DialogContent>
    </Dialog>
  )
}

function GatewayProgress({ id }: { id: string }) {
  const { t } = useI18n()
  const { scope, error, connection, retry } = useMachine(id)
  const hint = scope === 'connected' ? 'connection.gatewayReady'
    : scope === 'stopped' ? (error === 'auth' ? 'connection.rejected' : 'connection.failed')
    : connection === 'closed' ? 'connection.backoff' : 'connection.handshake'
  return (
    <>
      <div className="rounded-xl border border-line bg-panel px-4 py-3" role="status">
        <div className="flex items-center gap-2 font-medium">
          <StatusDot tone={scope === 'connected' ? 'ok' : scope === 'stopped' ? 'error' : 'warn'} />
          {t(scope === 'connected' ? 'connection.connected' : scope === 'stopped' ? 'sidebar.disconnected' : 'sidebar.connecting')}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t(hint)}</p>
        {connection && <div className="mt-2 font-mono text-xs text-muted-foreground">Gateway · {connection}{error && ` / ${error}`}</div>}
      </div>
      {retry && <RetryButton run={retry} />}
    </>
  )
}

function RemoteProgress({ machine }: { machine: BackendRemote }) {
  const { t } = useI18n()
  const status = useMachineSsh()[machine.id]
  const { question, answer } = useSshQuestion(machine.id)
  if (!status && !question) return <GatewayProgress id={machine.id} />
  return (
    <>
      <SshConnectionBody machine={machine} status={status ?? null} question={question} answer={answer}
        error={status?.phase === 'error' && !question ? status.message : ''} showHost={false} />
      {question ? (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => answer(question.id, null)}>{t('common.cancel')}</Button>
          <SshQuestionAction question={question} answer={answer} />
        </div>
      ) : status?.phase === 'ready' ? <GatewayProgress id={machine.id} />
        : (status?.phase === 'error' || status?.phase === 'offline') && <RetryButton run={() => window.lumi.ssh.connect(machine.id)} />}
    </>
  )
}

function RetryButton({ run }: { run: () => unknown }) {
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  async function retry() {
    setPending(true)
    try {
      await run()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setPending(false)
    }
  }
  return <Button variant="outline" size="sm" disabled={pending} onClick={retry} className="justify-self-end">{t('machines.reconnect')}</Button>
}
