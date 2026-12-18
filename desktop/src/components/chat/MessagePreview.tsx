import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type RefObject } from 'react'
import { ChevronLeft, ChevronRight, FolderOpen, Image as ImageIcon, ImageOff, X } from 'lucide-react'
import { useI18n } from '../../i18n'
import type { Artifact, AttachedFile } from '../../types'
import { FileSource, FileViewModes } from '../FileSource'
import { Markdown } from '../Markdown'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'

export type MessageImage = { name: string; src?: string; file?: AttachedFile }

type PreviewControls = {
  opener: RefObject<HTMLButtonElement | null>
  onDismiss: () => void
}

function PreviewDialog({ opener, onDismiss, ...content }: PreviewControls & ComponentProps<typeof DialogContent>) {
  return <Dialog open onOpenChange={(open) => { if (!open) onDismiss() }}>
    <DialogContent
      {...content}
      showCloseButton={false}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        opener.current?.focus({ preventScroll: true })
      }}
    />
  </Dialog>
}

export function TextMessagePreview({ text, ...dialog }: PreviewControls & { text: string }) {
  const { t } = useI18n()
  const [rendered, setRendered] = useState(true)
  const body = useRef<HTMLDivElement>(null)
  const scroll = useRef({ rendered: 0, source: 0 })

  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = scroll.current[rendered ? 'rendered' : 'source']
  }, [rendered])

  const changeMode = (next: boolean) => {
    if (next === rendered) return
    scroll.current[rendered ? 'rendered' : 'source'] = body.current?.scrollTop ?? 0
    setRendered(next)
  }

  return <PreviewDialog {...dialog} className="message-preview flex flex-col gap-0 p-0 sm:max-w-[920px]">
    <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-3 pr-12">
      <div className="min-w-0 flex-1">
        <DialogTitle className="text-body font-semibold tracking-normal">{t('chat.fullMessage')}</DialogTitle>
        <DialogDescription className="text-meta">{t('chat.characterCount', { n: [...text].length })}</DialogDescription>
      </div>
      <div className="source-actions message-preview-modes" role="group" aria-label={t('chat.messageViewMode')}>
        <FileViewModes preview={rendered} onChange={changeMode} />
      </div>
      <DialogClose aria-label={t('common.close')} title={t('common.close')} className="absolute">
        <X />
      </DialogClose>
    </header>
    <div ref={body} className="min-h-0 overflow-auto overscroll-contain">
      {rendered ? (
        <div className="selectable md mx-auto max-w-[850px] px-5 py-6 text-body sm:px-10">
          <Markdown>{text}</Markdown>
        </div>
      ) : <div className="bg-canvas pr-3"><FileSource text={text} extension="markdown" wrap /></div>}
    </div>
  </PreviewDialog>
}

function GalleryImage({ image, large }: { image: MessageImage; large?: boolean }) {
  const { t } = useI18n()
  const [failedSrc, setFailedSrc] = useState<string>()
  const [loadedSrc, setLoadedSrc] = useState<string>()
  const imgRef = useRef<HTMLImageElement>(null)
  const { src, name } = image
  useEffect(() => {
    const el = imgRef.current
    if (!large || !src || !el?.complete) return
    if (el.naturalWidth > 0) setLoadedSrc(src)
    else setFailedSrc(src)
  }, [large, src])
  if (!src || failedSrc === src) {
    return <div className="flex size-full flex-col items-center justify-center gap-2 text-muted-foreground">
      <ImageOff size={large ? 22 : 14} />
      {large && <span>{t('files.loadFailed')}</span>}
    </div>
  }
  if (!large) {
    return <img src={src} alt="" className="size-full object-cover" onError={() => setFailedSrc(src)} />
  }
  const ready = loadedSrc === src
  return <>
    {!ready && (
      <div className="col-start-1 row-start-1 lumi-skel-block lumi-skel gallery-image-skeleton" aria-busy="true">
        <ImageIcon size={28} strokeWidth={1.5} />
      </div>
    )}
    <img
      ref={imgRef}
      src={src}
      alt={name}
      className={`col-start-1 row-start-1 pointer-events-auto object-contain transition-opacity duration-200 ${ready ? 'opacity-100' : 'opacity-0'}`}
      onLoad={() => setLoadedSrc(src)}
      onError={() => setFailedSrc(src)}
    />
  </>
}

function GalleryThumbnails({ images, index, onSelect }: {
  images: readonly MessageImage[]
  index: number
  onSelect: (index: number) => void
}) {
  const { t } = useI18n()
  const stripRef = useRef<HTMLDivElement>(null)
  const selectedRef = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    const strip = stripRef.current!
    const selected = selectedRef.current!
    const reveal = () => {
      const left = selected.offsetLeft
      const right = left + selected.offsetWidth
      strip.scrollLeft = Math.max(right - strip.clientWidth, Math.min(left, strip.scrollLeft))
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(strip)
    observer.observe(selected)
    return () => observer.disconnect()
  }, [index])

  return <div
    ref={stripRef} role="group" aria-label={t('chat.selectImage')}
    className="relative col-span-full flex max-w-[min(100%,720px)] gap-2 overflow-x-auto p-1"
  >
    {images.map((image, i) => (
      <button
        key={i} ref={i === index ? selectedRef : undefined} type="button"
        title={image.name} aria-label={image.name} aria-pressed={i === index}
        onClick={() => onSelect(i)}
        className="message-gallery-thumbnail relative shrink-0 rounded-sm pb-[5px] opacity-60 hover:opacity-100 aria-pressed:opacity-100 [&>img]:rounded-sm"
      ><GalleryImage image={image} /></button>
    ))}
  </div>
}

export function ImageMessagePreview({ images, startIndex, opener, onDismiss, onOpenFile }: PreviewControls & {
  images: readonly MessageImage[]
  startIndex: number
  onOpenFile?: (file: Artifact) => void
}) {
  const { t } = useI18n()
  const [selected, setSelected] = useState(startIndex)
  const index = Math.min(selected, images.length - 1)
  const image = images[index]
  const singleImage = images.length === 1
  const { file } = image
  const openImageFile = file && onOpenFile ? () => {
    onOpenFile({ ...file, kind: 'image' })
    onDismiss()
  } : undefined

  const navigate = (direction: -1 | 1) => {
    const next = index + direction
    if (next >= 0 && next < images.length) setSelected(next)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    navigate(event.key === 'ArrowLeft' ? -1 : 1)
  }

  return <PreviewDialog
    opener={opener}
    onDismiss={onDismiss}
    className={singleImage ? 'message-gallery no-drag message-gallery-single' : 'message-gallery no-drag'}
    overlayClassName="message-gallery-overlay no-drag"
    onKeyDown={singleImage ? undefined : onKeyDown}
    onClick={(event) => { if (event.target === event.currentTarget) onDismiss() }}
  >
    <DialogTitle className="sr-only">{t('chat.allImages')}</DialogTitle>
    <DialogDescription className="sr-only">{singleImage ? image.name : t('chat.imageCount', { n: images.length })}</DialogDescription>
    <DialogClose aria-label={t('common.close')} title={t('common.close')} className="titlebar-interactive absolute z-10">
      <X />
    </DialogClose>
    {openImageFile && (
      <button
        type="button" aria-label={t('chat.openImageInFiles')} title={t('chat.openImageInFiles')}
        onClick={openImageFile} className="message-gallery-files titlebar-interactive absolute z-10"
      ><FolderOpen size={16} /></button>
    )}
    {!singleImage && (
      <button
        type="button" aria-label={t('chat.previousImage')} onClick={() => navigate(-1)} disabled={index === 0}
        className="message-gallery-arrow"
      ><ChevronLeft size={20} /></button>
    )}
    <div className="message-gallery-stage pointer-events-none grid size-full min-h-0 place-items-center">
      <GalleryImage key={index} image={image} large />
    </div>
    {!singleImage && (
      <>
        <button
          type="button" aria-label={t('chat.nextImage')} onClick={() => navigate(1)} disabled={index === images.length - 1}
          className="message-gallery-arrow"
        ><ChevronRight size={20} /></button>
        <GalleryThumbnails images={images} index={index} onSelect={setSelected} />
        <span aria-live="polite" aria-atomic="true" className="pointer-events-none col-start-2 text-meta text-white/75 tabular-nums">
          {index + 1} / {images.length}
        </span>
      </>
    )}
  </PreviewDialog>
}
