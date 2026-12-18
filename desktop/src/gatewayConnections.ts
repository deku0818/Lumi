import type { Dispatch, SetStateAction } from 'react'
import { Gateway } from './gateway.ts'
import { keyBackend, sessionKey, sessionKeys, type SessionKey, type SessionTable } from './lib/utils.ts'
import { emptySession, hasStreaming, hydrateHistory, resumeAfterReconnect, type SessionState, type SessionStore } from './sessionReducer.ts'
import type { BgTask, ConnState, GatewayConnection, GatewayOptions, ListeningPort, SessionModelWire, WireEvent } from './types.ts'

type Ref<T> = { current: T }

// SSH ready 只表示传输恢复：首次连接失败时还没有控制 Gateway，需要补建。
export async function restoreMachineConnections(
  backend: string,
  connection: GatewayConnection,
  controls: Record<string, Gateway>,
  chats: SessionTable<Gateway>,
  openControl: (backend: string) => Promise<Gateway>,
): Promise<void> {
  const control = controls[backend]
  if (!control) await openControl(backend)
  else if (control.state !== 'open') control.rebase(connection)
  for (const key of sessionKeys(chats)) {
    const gateway = chats[key]
    if (keyBackend(key) === backend && gateway.state !== 'open') gateway.rebase(connection)
  }
}

export function getControlConnection(
  backend: string,
  connections: Record<string, Gateway>,
  openings: Record<string, Promise<Gateway> | undefined>,
  create: () => Promise<Gateway>,
  reconnect: (backend: string) => Promise<void>,
): Promise<Gateway> {
  const pending = openings[backend]
  if (pending) return pending
  const existing = connections[backend]
  if (existing && !existing.dead) return Promise.resolve(existing)
  const opening = existing ? reconnect(backend).then(() => existing) : create()
  openings[backend] = opening
  void opening.finally(() => { delete openings[backend] }).catch(() => { })
  return opening
}

export type ChatConnectionContext = {
  connsRef: Ref<SessionTable<Gateway>>
  activeRef: Ref<SessionKey | ''>
  setStore: Dispatch<SetStateAction<SessionStore>>
  getHistoryRevision: (key: SessionKey) => number
  setConn: (state: ConnState) => void
  setWorkspaceDir: (path: string) => void
  applySessionModel: (key: SessionKey, model: SessionModelWire) => void
  handleEvent: (event: WireEvent, backend: string) => void
  onTasks: (backend: string, tasks: BgTask[]) => void
  onPorts?: (backend: string, ports: ListeningPort[]) => void
  createGateway?: (connection: GatewayConnection, options: GatewayOptions) => Gateway
}

type ChatSession = Readonly<{ key: SessionKey; threadId: string; workspace: string }>
type RunState = Pick<SessionState, 'running' | 'runStart'>

export async function openChatConnection(targetThread: string | null, targetWorkspace: string, backendId: string, context: ChatConnectionContext): Promise<SessionKey> {
  const { connsRef, activeRef, getHistoryRevision, setStore, setConn, setWorkspaceDir, applySessionModel, handleEvent, onTasks, onPorts } = context
  const connection = await window.lumi.getConnection(backendId)
  const options = { workspace: targetWorkspace, thread: targetThread || '' }
  const gw = context.createGateway ? context.createGateway(connection, options) : new Gateway(connection, options)
  const target = targetThread
    ? { key: sessionKey(backendId, targetThread), threadId: targetThread, workspace: targetWorkspace }
    : undefined

  return new Promise((resolve, reject) => {
    // 已有会话在握手前登记，让连续切换复用仍在建连的 Gateway。
    if (target) connsRef.current[target.key] = gw
    let session: ChatSession | undefined
    let loaded = false
    let loadingHistory = false

    async function loadSnapshot({ key, threadId }: ChatSession, runState?: RunState): Promise<void> {
      const revision = getHistoryRevision(key)
      const snapshot = await gw.loadHistory(threadId)
      setStore((store) => {
        const current = store[key]
        if (!current || (current.historyRevision ?? 0) !== revision) return store
        const next = { ...hydrateHistory(current, snapshot), ...runState }
        // 轮次仍在跑时，历史可能缺在途工具输出，留待收尾时重新对账。
        if (!hasStreaming(next) && !next.running) loaded = true
        return { ...store, [key]: next }
      })
    }

    function backfillHistory(): void {
      if (loaded || loadingHistory || !session?.threadId) return
      loadingHistory = true
      void loadSnapshot(session).catch(() => { }).finally(() => { loadingHistory = false })
    }

    async function openExisting(target: ChatSession, runState: RunState): Promise<void> {
      const { key, threadId, workspace } = target
      // 先占位，续接时重发的审批和澄清才能在历史加载前入队。
      setStore((store) => ({ ...store, [key]: store[key] ?? emptySession() }))
      gw.bindThread(threadId)
      try {
        applySessionModel(key, await gw.switchSession(threadId, workspace))
      } catch {
        // 项目目录失效时仍可打开会话。
      }
      try {
        await loadSnapshot(target, runState)
      } catch {
        // 首次历史加载被断线打断时，由重连补拉。
      }
    }

    const offEvent = gw.onEvent((ev) => {
      if (ev.type !== 'gateway.ready') {
        handleEvent(ev, backendId)
        if (ev.type === 'turn.complete') loaded = false
        if (ev.type === 'turn.complete' || ev.type === 'error') backfillHistory()
        return
      }

      const { workspace, workspace_bound, running, run_started_at } = ev.payload
      const runState = { running: !!running, runStart: run_started_at ?? undefined }
      if (onPorts && backendId !== 'local') {
        void gw.listListeningPorts?.().then((result) => onPorts(backendId, result.ports)).catch(() => { })
      }
      if (session) {
        const { key, threadId, workspace: sessionWorkspace } = session
        // 未绑定时握手返回的是进程 cwd，只有活动会话的已绑定项目才更新当前项目。
        if (workspace_bound && workspace && key === activeRef.current) setWorkspaceDir(workspace)
        if (!threadId) return
        void gw.switchSession(threadId, sessionWorkspace).then((model) => applySessionModel(key, model)).catch(() => { })
        setStore((store) => {
          const current = store[key]
          return current ? {
            ...store,
            [key]: resumeAfterReconnect(current, runState.running, runState.runStart),
          } : store
        })
        loaded = false
        backfillHistory()
        return
      }

      void gw.listBgTasks().then((result) => onTasks(backendId, result.tasks)).catch(() => { })
      if (target) {
        session = target
        void openExisting(target, runState).then(() => resolve(target.key), reject)
        return
      }

      const threadId = ev.session_id ?? ''
      const key = sessionKey(backendId, threadId)
      session = { key, threadId, workspace: workspace || '' }
      loaded = true
      gw.bindThread(threadId)
      connsRef.current[key] = gw
      setStore((store) => ({ ...store, [key]: emptySession() }))
      resolve(key)
    })
    const offState = gw.onState((state) => {
      const key = (session ?? target)?.key
      if (key && key === activeRef.current) setConn(state)
    })
    gw.connect()
    void gw.whenReady().catch(error => {
      if (session) return
      offEvent()
      offState()
      gw.close()
      if (target && connsRef.current[target.key] === gw) delete connsRef.current[target.key]
      if (target?.key === activeRef.current) setConn('failed')
      reject(error)
    })
  })
}
