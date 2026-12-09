import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { ExternalLink, FileText, ImageOff, TextAlignStart } from 'lucide-react'
import { useI18n } from '../../i18n'
import { msgTime } from '@/lib/utils'
import type { Artifact, AttachedFile, Item } from '../../types'
import { USER_BUBBLE } from './MessageActions'
import { ImageMessagePreview, TextMessagePreview, type MessageImage } from './MessagePreview'

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i
const INLINE_LINES = 4
const PHOTO_SLOTS = 3

type Preview = { kind: 'text' } | { kind: 'images'; startIndex: number }

function FileChip({ file }: { file: AttachedFile }) {
  return <span title={file.path} className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 text-xs text-ink">
    <FileText size={12} className="shrink-0 text-primary" />
    <span className="max-w-52 truncate">{file.name}</span>
  </span>
}

function PhotoThumb({ photo, compact, more, onOpen }: {
  photo: MessageImage
  compact: boolean
  more: number
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const { t } = useI18n()
  const [failedSrc, setFailedSrc] = useState<string>()
  const { name, src, file } = photo
  const available = src && src !== failedSrc
  if (!available && file && !compact) return <FileChip file={file} />
  const box = `relative block shrink-0 overflow-hidden border border-line/40 bg-surface ${compact ? 'size-18 rounded-xl' : 'size-30 rounded-2xl'}`
  const thumbnail = available ? <img src={src} alt="" loading="lazy" onError={() => setFailedSrc(src)} className="size-full object-cover" />
    : <span className="grid size-full place-items-center text-muted-foreground"><ImageOff size={16} /></span>
  const label = more ? t('chat.moreImages', { n: more }) : name
  const hover = compact ? 'transition-colors hover:border-primary/50'
    : 'transition-shadow hover:shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-accent)_45%,transparent),0_0_18px_color-mix(in_srgb,var(--color-accent)_25%,transparent)]'
  return <button
    type="button" title={label} aria-label={label} aria-haspopup="dialog"
    onClick={onOpen}
    className={`${box} ${hover} cursor-zoom-in`}
  >
    {thumbnail}
    {more > 0 && <span className="absolute inset-0 grid place-items-center bg-black/70 text-sm font-semibold text-white" aria-hidden>+{more}</span>}
  </button>
}

function MessageText({ text, landed, onOpen }: {
  text: string
  landed?: boolean
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const { t } = useI18n()
  const textRef = useRef<HTMLDivElement>(null)
  const [truncated, setTruncated] = useState(false)
  useLayoutEffect(() => {
    const element = textRef.current!
    const measure = () => {
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight)
      setTruncated(element.scrollHeight > Math.ceil(INLINE_LINES * lineHeight))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text])

  return <div className={`selectable ${USER_BUBBLE} max-w-[80%] wrap-anywhere ${landed ? 'interject-land' : ''}`}>
    <div ref={textRef} className={truncated ? 'line-clamp-2 whitespace-pre-wrap' : undefined}>{text}</div>
    {truncated && (
      <button
        type="button" aria-haspopup="dialog" onClick={onOpen}
        className="mt-1 flex w-full items-center gap-2 whitespace-normal py-1 text-left text-xs text-muted-foreground hover:text-ink"
      >
        <TextAlignStart size={13} className="shrink-0" />
        <span className="font-semibold text-ink">{t('chat.viewMessage')}</span>
        <span className="text-[11px]">{t('chat.characterCount', { n: [...text].length })}</span>
        <ExternalLink size={13} className="ml-auto shrink-0" />
      </button>
    )}
  </div>
}

export function UserMessage({ item, arriving, fileSrc, onOpenFile }: {
  item: Extract<Item, { kind: 'user' }>
  arriving: boolean
  fileSrc?: (path: string) => string | undefined
  onOpenFile?: (file: Artifact) => void
}) {
  const { t } = useI18n()
  const opener = useRef<HTMLButtonElement>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const photos: MessageImage[] = (item.images ?? []).map((src, i) => ({ src, name: t('chat.imageNumber', { n: i + 1 }) }))
  const otherFiles: AttachedFile[] = []
  for (const file of item.files ?? []) {
    if (IMAGE_EXT.test(file.path)) photos.push({ file, name: file.name, src: fileSrc?.(file.path) })
    else otherFiles.push(file)
  }
  const compact = photos.length > PHOTO_SLOTS
  const visiblePhotos = compact ? photos.slice(0, PHOTO_SLOTS) : photos
  const open = (event: MouseEvent<HTMLButtonElement>, content: Preview) => {
    opener.current = event.currentTarget
    setPreview(content)
  }
  const dismiss = () => setPreview(null)

  return <div className={`flex flex-col items-end gap-1.5 ${arriving ? 'user-arrive' : ''}`}>
    {(item.sender || item.ts) && (
      <div className="pr-1.5 text-[10.5px] text-muted-foreground/75">
        {item.sender}
        {item.ts ? `${item.sender ? ' · ' : ''}${msgTime(item.ts)}` : ''}
      </div>
    )}
    {visiblePhotos.length > 0 && (
      <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
        {visiblePhotos.map((photo, index) => (
          <PhotoThumb
            key={index}
            photo={photo}
            compact={compact}
            more={compact && index === PHOTO_SLOTS - 1 ? photos.length - index : 0}
            onOpen={(event) => open(event, { kind: 'images', startIndex: index })}
          />
        ))}
      </div>
    )}
    {otherFiles.length > 0 && (
      <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
        {otherFiles.map((file) => <FileChip key={file.path} file={file} />)}
      </div>
    )}
    {item.text && <MessageText text={item.text} landed={item.landed} onOpen={(event) => open(event, { kind: 'text' })} />}
    {preview?.kind === 'text' && (
      <TextMessagePreview text={item.text} opener={opener} onDismiss={dismiss} />
    )}
    {preview?.kind === 'images' && photos.length > 0 && (
      <ImageMessagePreview images={photos} startIndex={preview.startIndex} opener={opener} onDismiss={dismiss} onOpenFile={onOpenFile} />
    )}
  </div>
}
