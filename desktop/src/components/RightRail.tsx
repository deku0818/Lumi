import {ChevronDown} from 'lucide-react'
import {useState} from 'react'
import {cn} from '../lib/utils'

// 右栏模块卡：玻璃材质 + 节头（标题 / 计数 / chevron），点节头独立折叠。
// grid-rows 0fr↔1fr：能给"内容自适应高度"做过渡的唯一干净写法；
// inert：折叠后内容只是被裁到 0 高，不加这个仍能 Tab 进去触发交互。
export function RailSection({
  title,
  count,
  children,
  className,
}: {
  title: string
  className?: string
  count?: React.ReactNode // 数字或「3 运行中」这类摘要串
  children: React.ReactNode
}) {
  const [collapsed, setCollapsed] = useState(false)
  const toggle = () => setCollapsed((c) => !c)
  return (
    <section className={cn("rail-section sidebar-float rounded-card shrink-0 overflow-hidden", className)}>
      {/* div 化的节头要自己补齐 button 的键盘语义：tabIndex 可聚焦 + Enter/Space 触发 */}
      <div
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            toggle()
          }
        }}
        aria-expanded={!collapsed}
        className="flex items-center gap-1.5 px-3 py-2.5 cursor-pointer select-none transition hover:bg-ink/[0.04]"
      >
        {/* 不换行：标题与计数都是短串，栏窄时宁可让计数被 truncate，也别把「后台任务」折成两行 */}
        <span className="text-[13.5px] font-semibold shrink-0">{title}</span>
        {count !== undefined && (
          <span className="text-xs text-muted-foreground truncate">{count}</span>
        )}
        <span className="ml-auto flex items-center gap-1">
          <ChevronDown
            className={`size-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-[var(--ease-out)] ${
              collapsed ? '-rotate-90' : ''
            }`}
          />
        </span>
      </div>
      {/* 外层只负责裁剪（0fr 时把内层 padding 一起收掉，否则折叠后残留一条空底） */}
      <div
        inert={collapsed}
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--ease-out)] ${
          collapsed ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr]'
        }`}
      >
        <div className="overflow-hidden">
          <div className="px-2.5 pb-2.5">{children}</div>
        </div>
      </div>
    </section>
  )
}
