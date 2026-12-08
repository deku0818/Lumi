import { useRef } from 'react'
import type { Gateway } from '../gateway'

// 设备码流程的轮次守卫（妙记授权与扫码接入共用）：每开新一轮就作废上一轮——取消它在
// 后端的等待，并让它晚到的响应认不出自己，不能复活旧二维码。
export function useDeviceFlow(cancel: (gw: Gateway, authId: string) => Promise<unknown>) {
  const seq = useRef(0)
  const held = useRef<{ gw: Gateway; id: string } | null>(null)

  const drop = (gw: Gateway, authId: string) => void cancel(gw, authId).catch(() => {})
  const release = () => {
    ++seq.current
    const pending = held.current
    held.current = null
    if (pending) drop(pending.gw, pending.id)
  }
  return {
    release,
    drop,
    // 开新一轮，返回「这一轮是否仍是当前轮」
    begin: () => {
      release()
      const my = seq.current
      return () => my === seq.current
    },
    hold: (gw: Gateway, authId: string) => {
      held.current = { gw, id: authId }
    },
    settle: () => {
      held.current = null
    },
  }
}
