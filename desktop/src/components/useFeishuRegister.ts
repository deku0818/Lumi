import { useEffect, useRef, useState } from 'react'
import type { Gateway } from '../gateway'
import type { FeishuApp } from '../types'
import { errorMessage } from '@/lib/utils'
import { useDeviceFlow } from './useDeviceFlow'

export type RegisterMode = 'connect' | 'grant'
export type RegisterState =
  | { phase: 'idle' }
  | { phase: 'preparing' | 'expired' | 'denied'; mode: RegisterMode }
  | { phase: 'waiting'; mode: RegisterMode; qrCode: string; url: string; expiresAt: number }
  | { phase: 'error'; mode: RegisterMode; message: string }

// 扫码接入跟随表单生命周期。start 带 appId = 锁定该应用只补齐权限（grant），
// 不带 = 新建或选一个已有应用（connect）。
export function useFeishuRegister(
  gw: Gateway | undefined,
  onDone: (mode: RegisterMode, app: FeishuApp) => void,
) {
  const [state, setState] = useState<RegisterState>({ phase: 'idle' })
  const flow = useDeviceFlow((g, id) => g.cancelFeishuRegister(id))
  const target = useRef('')

  const cancel = () => {
    flow.release()
    setState({ phase: 'idle' })
  }

  useEffect(() => {
    setState({ phase: 'idle' })
    return flow.release
  }, [gw])

  const start = async (appId = '') => {
    if (!gw) return
    target.current = appId
    const live = flow.begin()
    const mode: RegisterMode = appId ? 'grant' : 'connect'
    setState({ phase: 'preparing', mode })
    try {
      const begun = await gw.startFeishuRegister(appId)
      if (!live()) {
        if (begun.status === 'waiting') flow.drop(gw, begun.auth_id)
        return
      }
      if (begun.status === 'expired') return setState({ phase: 'expired', mode })
      flow.hold(gw, begun.auth_id)
      setState({ phase: 'waiting', mode, qrCode: begun.qr_code, url: begun.verification_url,
        expiresAt: Date.now() + begun.expires_in * 1000 })
      const result = await gw.finishFeishuRegister(begun.auth_id)
      if (!live()) return
      flow.settle()
      if (result.status === 'cancelled') return setState({ phase: 'idle' })
      if (result.status !== 'ok') return setState({ phase: result.status, mode })
      setState({ phase: 'idle' })
      onDone(mode, { app_id: result.app_id, app_secret: result.app_secret, name: result.name })
    } catch (e) {
      if (!live()) return
      flow.release()
      setState({ phase: 'error', mode, message: errorMessage(e) })
    }
  }

  return {
    state,
    mode: state.phase === 'idle' ? null : state.mode,
    start,
    retry: () => start(target.current),
    cancel,
  }
}
