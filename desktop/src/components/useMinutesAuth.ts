import { useEffect, useState } from 'react'
import type { Gateway } from '../gateway'
import type { FeishuConfig } from '../types'
import { errorMessage } from '@/lib/utils'
import { useDeviceFlow } from './useDeviceFlow'

type AuthState =
  | { phase: 'idle' | 'preparing' | 'checking' | 'expired' | 'restricted' | 'applying' }
  | { phase: 'waiting'; qrCode: string; url: string; expiresAt: number }
  | { phase: 'error'; message: string }

// 授权跟随表单生命周期；序号隔离取消 / 换机器人后晚到的响应，不能复活旧二维码。
export function useMinutesAuth(
  gw: Gateway | undefined,
  config: Partial<FeishuConfig>,
  onAuthorized: () => Promise<unknown> | undefined,
) {
  const [state, setState] = useState<AuthState>({ phase: 'idle' })
  const flow = useDeviceFlow((g, id) => g.cancelMinutesAuth(id))

  const cancel = () => {
    flow.release()
    setState({ phase: 'idle' })
  }

  useEffect(() => {
    setState({ phase: 'idle' })
    return flow.release
  }, [gw, config.app_id, config.cli_profile])

  const start = async (allowUserIdentity: boolean) => {
    if (!gw) return
    const live = flow.begin()
    setState({ phase: allowUserIdentity ? 'applying' : 'preparing' })
    try {
      const result = await gw.startMinutesAuth(config, allowUserIdentity)
      if (!live()) {
        if (result.status === 'waiting') flow.drop(gw, result.auth_id)
        return
      }
      if (result.status === 'expired') return setState({ phase: 'expired' })
      if (result.status === 'restricted') return setState({ phase: 'restricted' })
      flow.hold(gw, result.auth_id)
      setState({ phase: 'waiting', qrCode: result.qr_code, url: result.verification_url,
        expiresAt: Date.now() + result.expires_in * 1000 })
      const completed = await gw.finishMinutesAuth(result.auth_id)
      if (!live()) return
      flow.settle()
      if (completed.status === 'expired') return setState({ phase: 'expired' })
      if (completed.status === 'cancelled') return setState({ phase: 'idle' })
      setState({ phase: 'checking' })
      await onAuthorized()
      if (live()) setState({ phase: 'idle' })
    } catch (e) {
      if (!live()) return
      flow.release()
      setState({ phase: 'error', message: errorMessage(e) })
    }
  }

  return { state, start: () => start(false), allow: () => start(true), cancel }
}
