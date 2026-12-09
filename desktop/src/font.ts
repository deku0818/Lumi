import { useEffect, useState } from 'react'

const KEY = 'lumi-font'

// 把字体族名转义成合法的 CSS 带引号字符串，防止名字里的引号/反斜杠破坏声明。
export function cssFamily(family: string): string {
  return `"${family.replace(/[\\"]/g, '\\$&')}"`
}

function initialFamily(): string {
  const raw = localStorage.getItem(KEY)
  if (raw) {
    try {
      const pref = JSON.parse(raw)
      if (typeof pref?.family === 'string') return pref.family
    } catch {
    }
  }
  return ''
}

export function useUiFont(): [string, (family: string) => void] {
  const [family, setFamily] = useState(initialFamily)
  useEffect(() => {
    const style = document.documentElement.style
    if (family) style.setProperty('--ui-font', `${cssFamily(family)}, var(--font-fallback)`)
    else style.removeProperty('--ui-font')
    localStorage.setItem(KEY, JSON.stringify({ family }))
  }, [family])
  return [family, setFamily]
}

// 枚举本机已装字体族名（去重 + 本地化排序）。
// 无 queryLocalFonts 能力（非 Electron / 未授权 / 用户拒绝）时返回 []。
export async function listLocalFonts(): Promise<string[]> {
  const query = (window as unknown as { queryLocalFonts?: () => Promise<{ family: string }[]> }).queryLocalFonts
  if (typeof query !== 'function') return []
  try {
    const fonts = await query()
    const families = new Set(fonts.map((f) => f.family))
    return [...families].sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}
