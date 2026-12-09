import type { PreviewFile } from '../../lib/previewState'
import type { ReactNode } from 'react'
import type { Segment } from '../../lib/chatSegments'
import { FileCards } from '../Artifacts'
import { AgentGroup } from './AgentViews'
import { ItemView } from './ItemView'
import { ToolGroup, type ToolNavigation } from './ToolViews'

// 主会话与子代理共用排版和内容分派，操作权限由外层决定。
export function ChatContent({ children }: { children: ReactNode }) {
  return <div className="chat-body max-w-3xl mx-auto w-full px-6 py-8 space-y-5">{children}</div>
}

export function ChatSegment({ segment, workspaceDir, onOpenFile, activePath, fileSrc, onOpenAgent, onOpenActivity }: ToolNavigation & {
  workspaceDir: string
  segment: Segment
  onOpenFile: (file: PreviewFile) => void
  activePath?: string
  fileSrc?: (path: string) => string | undefined
}) {
  switch (segment.kind) {
    case 'tools': return <ToolGroup tools={segment.tools} onOpenAgent={onOpenAgent} onOpenActivity={onOpenActivity} />
    case 'agent': return <AgentGroup items={segment.items} />
    case 'files': return <FileCards files={segment.files} onOpen={onOpenFile} activePath={activePath} />
    case 'item': return <ItemView item={segment.item} workspaceDir={workspaceDir} fileSrc={fileSrc} onOpenFile={onOpenFile} />
  }
}
