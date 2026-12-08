import { useEffect, useState } from 'react'

// 到 expiresAt（毫秒时间戳）还剩几秒。秒数在渲染时现算：换了 expiresAt 的那一帧就是
// 新值，不会先闪一下上一轮的余数。
export function useCountdown(expiresAt: number): number {
  const [, setTick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [expiresAt])
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
}
