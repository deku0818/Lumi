import { memo, useMemo, useRef, type ComponentProps, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { FileText, Plus, Square, X } from 'lucide-react'
import { useI18n } from '../i18n'
import { cn, machineColor, machineName } from '../lib/utils'
import type { Attachment } from '../messageDelivery'
import { nid, type PendingItem } from '../sessionReducer'
import type { ActiveModel, Machine, ProviderProfile, SlashCommand, ToolMode } from '../types'
import { ApprovalModePicker } from './ApprovalModePicker'
import { commandHighlightLength, isCommandMode, matchCommands } from '../slash'
import { CommandMenu } from './CommandMenu'
import { Composer } from './Composer'
import { ModelPicker } from './ModelPicker'
import { toast } from './Toast'
import { Button } from './ui/button'

type MessageComposerProps = Pick<ComponentProps<typeof Composer>, 'value' | 'onChange' | 'disabled' | 'placeholder' | 'inputRef'> & {
  commands: SlashCommand[]
  onLoadCommands: () => void
  commandIndex: number | null
  setCommandIndex: Dispatch<SetStateAction<number | null>>
  attachments: Attachment[]
  setAttachments: Dispatch<SetStateAction<Attachment[]>>
  providers: ProviderProfile[]
  activeModel: ActiveModel
  pickerBackend: string
  machines: Machine[]
  projectName: string
  onSwitchModel: (provider: string, model: string) => void
  onSwitchEffort: (level: string, model: ActiveModel) => void
  toolMode: ToolMode
  onToolModeChange: (mode: ToolMode) => void
  classifierLabel?: string
  onSubmit: () => void
  quoteTray?: ReactNode
  sendDisabled: boolean
  chat?: {
    pending: PendingItem[]
    onWithdraw: (item: PendingItem) => void
    contextMeter: ReactNode
    onStop?: () => void
  }
}

export const MessageComposer = memo(function MessageComposer({
  value: input, onChange, disabled, placeholder, inputRef,
  commands, onLoadCommands, commandIndex, setCommandIndex, attachments, setAttachments, providers, activeModel, pickerBackend, machines,
  projectName, onSwitchModel, onSwitchEffort, toolMode, onToolModeChange, classifierLabel,
  onSubmit, sendDisabled, chat, quoteTray,
}: MessageComposerProps) {
  const { t } = useI18n()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const commandMode = !quoteTray && isCommandMode(input)
  const matches = useMemo(() => commandMode ? matchCommands(commands, input.slice(1)) : [], [commandMode, commands, input])
  const menuOpen = commandIndex !== null && matches.length > 0

  function updateInput(value: string) {
    if (!commandMode && isCommandMode(value)) onLoadCommands()
    setCommandIndex(0)
    onChange(value)
  }

  function pickCommand(command: SlashCommand) {
    onChange(`/${command.name} `)
    inputRef.current?.focus()
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return
    if (menuOpen) {
      switch (event.key) {
        case 'ArrowDown':
        case 'ArrowUp': {
          event.preventDefault()
          const step = event.key === 'ArrowDown' ? 1 : -1
          setCommandIndex(index => ((index ?? 0) + matches.length + step) % matches.length)
          return
        }
        case 'Enter':
        case 'Tab':
          event.preventDefault()
          pickCommand(matches[Math.min(commandIndex, matches.length - 1)])
          return
        case 'Escape':
          event.preventDefault()
          setCommandIndex(null)
          return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      onSubmit()
    }
  }

  // 读取图片文件为 data URL 加入附件（粘贴 / 拖拽 / ＋ 选择 共用，仅图片类型）
  // 图片读成 data URL 嵌入；其它文件取绝对路径作引用（拿不到路径则跳过——非 Electron 环境）
  const addFiles = (files: FileList | File[]) => {
    const failed: string[] = []
    for (const f of Array.from(files)) {
      if (f.type.startsWith('image/')) {
        const reader = new FileReader()
        reader.onload = () => {
          if (typeof reader.result === 'string') {
            const url = reader.result
            setAttachments((a) => [...a, { id: nid(), kind: 'image', dataUrl: url, name: f.name, blob: f }])
          }
        }
        reader.readAsDataURL(f)
        continue
      }
      const path = window.lumi.getPathForFile?.(f) || ''
      if (path)
        setAttachments((a) => [...a, { id: nid(), kind: 'file', path, name: f.name, blob: f }])
      else failed.push(f.name) // 取不到绝对路径（如非文件系统来源的拖拽），别静默吞掉
    }
    if (failed.length) {
      toast.error(`${t('composer.attachFailed')}: ${failed.join('、')}`)
    }
  }

  const onPasteImages = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items
    if (!items) return
    const files: File[] = []
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const f = items[i].getAsFile()
        if (f) files.push(f)
      }
    }
    if (files.length) {
      e.preventDefault() // 阻止把图片当文件名/文本贴入
      addFiles(files)
    }
  }

  const onDropFiles = (e: React.DragEvent) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault()
      addFiles(e.dataTransfer.files)
    }
  }

  const removeAttachment = (id: number) => setAttachments((a) => a.filter((x) => x.id !== id))

  return (
    <div>
      {menuOpen && (
        <CommandMenu commands={matches} selected={commandIndex} onPick={pickCommand} onHover={setCommandIndex} />
      )}
      {/* 聚焦描边在 index.css 的 .composer-glass:focus-within（非分层规则），
          在此加 focus-within: 工具类会被它压过、不生效 */}
      <div
        className="composer-glass rounded-3xl transition-colors overflow-hidden"
        onDragOver={(e) => e.preventDefault()}
        onDrop={onDropFiles}
      >
        {/* 待插入托盘：运行中发出、等下一个工具边界送达的消息（注入后移入消息流） */}
        {chat && chat.pending.length > 0 && (
          <div className="flex flex-col gap-1.5 px-3.5 pt-3">
            {chat.pending.map((p) => (
              <div
                key={p.id}
                className="interject-chip subtool-enter flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs"
              >
                <span className="lumi-orb lumi-orb-sm" />
                <span className="min-w-0 flex-1 truncate text-ink">
                  {p.text || (p.quotes?.length && t('quotes.count', { n: p.quotes.length })) || p.files?.map((f) => f.name).join(', ') || t('composer.pendingImage')}
                </span>
                <span className="shrink-0 text-[10.5px] text-muted-foreground">
                  {t('composer.pending')}
                </span>
                <button
                  onClick={() => chat.onWithdraw(p)}
                  aria-label={t('composer.withdraw')}
                  title={t('composer.withdraw')}
                  className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-ink hover:bg-line/60 transition"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        {quoteTray}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 px-3.5 pt-3">
            {attachments.map(attachment => (
              <div
                key={attachment.id}
                title={attachment.kind === 'file' ? attachment.path : undefined}
                className={cn('attachment-arrive relative group/att', attachment.kind === 'file' &&
                  'flex items-center gap-2 max-w-56 h-9 pl-2 pr-2.5 rounded-xl border border-line/40 bg-canvas')}
              >
                {attachment.kind === 'image' ? (
                  <img src={attachment.dataUrl} alt={attachment.name} className="size-16 object-cover rounded-xl border border-line/40" />
                ) : (
                  <>
                    <FileText size={15} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate text-xs text-ink">{attachment.name}</span>
                  </>
                )}
                <button
                  onClick={() => removeAttachment(attachment.id)}
                  aria-label={t('composer.removeAttachment')}
                  className="absolute -top-1.5 -right-1.5 size-5 grid place-items-center rounded-full bg-canvas border border-line text-muted-foreground hover:text-ink opacity-0 group-hover/att:opacity-100 transition"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <Composer
          value={input}
          onChange={updateInput}
          onKeyDown={onKeyDown}
          onPaste={onPasteImages}
          disabled={disabled}
          placeholder={placeholder}
          highlightLen={commandHighlightLength(commands, input)}
          inputRef={inputRef}
        />
        <div className="composer-toolbar flex items-center justify-between gap-3 px-3 pb-2.5">
          <div className="composer-tools flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => fileInputRef.current?.click()}
              aria-label={t('composer.attach')}
              className="text-muted-foreground"
            >
              <Plus />
            </Button>
            <div className="composer-model">
              <ModelPicker
                providers={providers}
                active={activeModel}
                machine={{
                  id: pickerBackend,
                  name: machineName(pickerBackend, machines),
                  color: machineColor(pickerBackend, machines),
                }}
                multi={machines.filter(machine => machine.enabled !== false).length > 1}
                project={projectName}
                onSwitch={onSwitchModel}
                onSwitchEffort={level => onSwitchEffort(level, activeModel)}
              />
            </div>
            <div className="composer-approval">
              <ApprovalModePicker value={toolMode} onChange={onToolModeChange} classifierLabel={classifierLabel} />
            </div>
          </div>
          <div className="composer-submit flex items-center gap-1.5">
            {chat?.contextMeter}
            {chat?.onStop ? (
              <Button
                size="icon"
                variant="destructive"
                onClick={chat.onStop}
                aria-label={t('composer.stop')}
                className="rounded-full"
              >
                <Square fill="currentColor" strokeWidth={0} className="size-3" />
              </Button>
            ) : (
              <Button
                size="icon"
                onClick={onSubmit}
                disabled={sendDisabled}
                aria-label={t('composer.send')}
                className="rounded-full"
              >
                <span className="text-lg leading-none">↑</span>
              </Button>
            )}
          </div>
        </div>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) addFiles(e.target.files)
          e.target.value = ''
        }}
      />
    </div>
  )
})
