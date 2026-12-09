import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'
import { MessageSquareText, Pencil, Quote as QuoteIcon, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'

import { captureQuote, resolveQuote, sourceBody, sourceTurn } from '@/lib/replyQuotes'
import type { Item, ReplyQuote } from '@/types'
import { useI18n } from '@/i18n'
import type { Gateway } from '@/gateway'
import { toast } from '@/components/Toast'
import './replyQuotes.css'

type QuoteSource = ReplyQuote['source']

type SelectedPassage = { body: HTMLElement; range: Range; text: string }

type Anchor = Range | HTMLElement
type Popup =
  | { kind: 'offer'; selection: SelectedPassage }
  | { kind: 'comment'; quote: QuoteSource; anchor: Anchor }
  | { kind: 'list' }
  | { kind: 'sent'; anchor: HTMLButtonElement }
type Locate = (quote: ReplyQuote) => void

function samePassage(a: QuoteSource, b: QuoteSource) {
  return a.messageId === b.messageId
    && a.bodyOffsets.startOffset === b.bodyOffsets.startOffset
    && a.bodyOffsets.endOffset === b.bodyOffsets.endOffset
}

function QuoteDetails({
  quotes,
  gateway,
  locate,
  actions,
}: {
  quotes: ReplyQuote[]
  gateway?: Gateway
  locate: Locate
  actions?: (i: number) => ReactNode
}) {
  const { t } = useI18n()
  const [resolved, setResolved] = useState<{ input: ReplyQuote[]; quotes: ReplyQuote[] } | null>(null)
  useEffect(() => {
    if (!gateway || quotes.every((q) => q.source.turn)) return
    let current = true
    gateway
      .resolveReplyQuotes(quotes)
      .then(({ quotes: enriched }) => {
        if (current) setResolved({ input: quotes, quotes: enriched })
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [gateway, quotes])
  const entries = resolved?.input === quotes ? resolved.quotes : quotes
  return entries.map((q, i) => {
    const turn = q.source.turn
    return (
      <div className="rq-entry" key={i}>
        <span className="rq-number">{i + 1}.</span>
        <div className="rq-fields">
          <span className="rq-label">
            {turn && (
              <>
                <span className="rq-round">{t('quotes.turn', { n: turn })}</span>
                <span className="rq-label-dot" aria-hidden="true">
                  ·
                </span>
              </>
            )}
            {t('quotes.selected')}
          </span>
          <button type="button" className="rq-quoted" onClick={() => locate(q)}>
            {q.text}
          </button>
          {q.comment && (
            <>
              <span className="rq-label">{t('quotes.comment')}</span>
              <p>{q.comment}</p>
            </>
          )}
        </div>
        {actions && <div className="rq-tools">{actions(i)}</div>}
      </div>
    )
  })
}

function SentQuotes({ quotes, activeAnchor, toggle, gateway, locate }: {
  quotes: ReplyQuote[]
  activeAnchor: HTMLButtonElement | null
  toggle: (anchor: HTMLButtonElement) => void
  gateway?: Gateway
  locate: Locate
}) {
  const { t } = useI18n()
  const chip = useRef<HTMLButtonElement>(null)
  const expanded = activeAnchor !== null && activeAnchor === chip.current
  return (
    <div className="rq-sent-quotes">
      <button
        ref={chip}
        type="button"
        className="rq-chip"
        data-sent-chip
        aria-expanded={expanded}
        aria-haspopup="dialog"
        onClick={event => toggle(event.currentTarget)}
      >
        <MessageSquareText size={13} />
        {t('quotes.count', { n: quotes.length })}
      </button>
      {expanded && (
        <Floating anchor={activeAnchor} placement="top-end" label={t('quotes.sent')} className="rq-list rq-sent-list">
          <QuoteDetails quotes={quotes} gateway={gateway} locate={locate} />
        </Floating>
      )}
    </div>
  )
}

function Floating({
  anchor,
  placement,
  label,
  children,
  className = '',
}: {
  anchor: Anchor
  placement: 'top-start' | 'bottom-start' | 'top-end'
  label: string
  children: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const pop = ref.current!
    const element = anchor instanceof Range ? anchor.commonAncestorContainer : anchor
    const context = element.nodeType === Node.ELEMENT_NODE ? (element as Element) : element.parentElement!
    const reference = { getBoundingClientRect: () => anchor.getBoundingClientRect(), contextElement: context }
    let live = true
    const stop = autoUpdate(reference, pop, async () => {
      const { x, y } = await computePosition(reference, pop, {
        placement,
        strategy: 'fixed',
        middleware: [offset(7), flip({ padding: 8 }), shift({ padding: 8, crossAxis: true })],
      })
      if (live) Object.assign(pop.style, { left: x + 'px', top: y + 'px', opacity: '1' })
    })
    return () => {
      live = false
      stop()
    }
  }, [anchor, placement])
  return createPortal(
    <div ref={ref} className={'rq-pop ' + className} data-quote-popup role="dialog" aria-label={label}>
      {children}
    </div>,
    document.body,
  )
}

function sameSelection(selection: Selection, range: Range) {
  if (!selection.rangeCount) return false
  const selected = selection.getRangeAt(0)
  return (
    selected.compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
    selected.compareBoundaryPoints(Range.END_TO_END, range) === 0
  )
}

export function useReplyQuotes({
  stream,
  input,
  quotes,
  setQuotes,
  complete,
  owner,
  enabled,
  items,
  cursor,
  loading,
  error,
  loadOlder,
  gateway,
}: {
  stream: RefObject<HTMLDivElement | null>
  input: RefObject<HTMLTextAreaElement | null>
  quotes: ReplyQuote[]
  setQuotes: (update: (previous: ReplyQuote[]) => ReplyQuote[]) => void
  complete: boolean
  owner: string
  enabled: boolean
  items: Item[]
  cursor?: string | null
  loading?: boolean
  error?: string
  loadOlder: () => void
  gateway?: Gateway
}) {
  const { t } = useI18n()
  const [popup, setPopup] = useState<Popup | null>(null)
  const chip = useRef<HTMLButtonElement>(null)
  const commentBox = useRef<HTMLTextAreaElement>(null)
  const [pins, setPins] = useState<{ source: QuoteSource; range: Range; number: number; x: number; y: number }[]>([])
  const [jump, setJump] = useState<{ range: Range; source: QuoteSource } | null>(null)
  const [target, setTarget] = useState<ReplyQuote | null>(null)
  useLayoutEffect(() => {
    setPopup(null)
    setJump(null)
    setTarget(null)
  }, [owner, enabled])
  const programSelection = useRef<Range | null>(null)
  useLayoutEffect(() => {
    if (!jump) return
    const root = stream.current!
    const rect = jump.range.getBoundingClientRect(),
      viewport = root.getBoundingClientRect()
    root.scrollTop += rect.top + Math.min(rect.height, viewport.height) / 2 - viewport.top - viewport.height / 2
    const host = sourceBody(root, jump.source.messageId)!
    const selection = window.getSelection()!
    const range = jump.range
    function releaseSelection() {
      if (programSelection.current && sameSelection(selection, range)) selection.removeAllRanges()
      programSelection.current = null
      host.classList.remove('rq-locating')
    }
    host.classList.add('rq-locating')
    programSelection.current = range
    selection.removeAllRanges()
    selection.addRange(range)
    const hold = 520,
      duration = 1450,
      start = performance.now()
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    let frame = 0
    function clearPaint() {
      releaseSelection()
      host.style.removeProperty('--rq-locate-tint')
    }
    function tick(now: number) {
      const progress = Math.max(0, (now - start - hold) / duration)
      if (!sameSelection(selection, range) || progress >= 1 || (reduced && now - start >= hold)) {
        clearPaint()
        return
      }
      host.style.setProperty('--rq-locate-tint', (48 * (1 - progress) ** 1.6).toFixed(2) + '%')
      frame = requestAnimationFrame(tick)
    }
    tick(start)
    return () => {
      cancelAnimationFrame(frame)
      clearPaint()
    }
  }, [jump, stream])
  useLayoutEffect(() => {
    if (!target || !stream.current) return
    const root = stream.current
    if (!sourceBody(root, target.source.messageId) && cursor && !error) {
      if (!loading) loadOlder()
      return
    }
    setTarget(null)
    const range = resolveQuote(root, target)
    if (!range) {
      toast.info(t('quotes.unavailable'))
      return
    }
    setPopup(null)
    setJump({ range, source: target.source })
  }, [target, items, stream, cursor, error, loading, loadOlder, t])
  useEffect(() => {
    function offered() {
      if (!enabled) return
      if (
        document.activeElement?.closest('[data-quote-popup]') &&
        document.activeElement.tagName === 'TEXTAREA'
      )
        return
      const sel = window.getSelection()
      if (sel && programSelection.current && sameSelection(sel, programSelection.current)) return
      const r = sel?.rangeCount ? sel.getRangeAt(0) : null
      const text = sel?.toString() ?? ''
      if (r && !r.collapsed && text.trim()) {
        const start = r.startContainer
        const host = (start instanceof Element ? start : start.parentElement)?.closest<HTMLElement>(
          '[data-reply] .md',
        )
        if (host && stream.current?.contains(host) && host.contains(r.endContainer)) {
          setPopup({ kind: 'offer', selection: { body: host, range: r.cloneRange(), text } })
          return
        }
      }
      setPopup((p) => (p?.kind === 'offer' ? null : p))
    }
    function outside(e: PointerEvent) {
      if (!(e.target as Element).closest('[data-quote-popup],[data-quote-chip],[data-sent-chip],.rq-pin')) {
        setPopup(null)
        setTarget(null)
      }
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing && document.querySelector('[data-quote-popup]')) {
        const sent = document.querySelector<HTMLButtonElement>('[data-sent-chip][aria-expanded=true]')
        setPopup(null)
        setTarget(null)
        if (sent) sent.focus({ preventScroll: true })
        else if (document.activeElement?.closest('[data-quote-popup]'))
          input.current?.focus({ preventScroll: true })
        window.getSelection()?.removeAllRanges()
      }
    }
    document.addEventListener('selectionchange', offered)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('selectionchange', offered)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', key)
    }
  }, [stream, input, enabled])

  useLayoutEffect(() => {
    if (popup?.kind === 'comment') commentBox.current?.focus({ preventScroll: true })
  }, [popup])

  useLayoutEffect(() => {
    const root = stream.current!
    if (!enabled || !root || !quotes.length) {
      setPins((previous) => (previous.length ? [] : previous))
      return
    }
    const located = quotes.flatMap((quote, index) => {
      const { source } = quote
      if (jump && samePassage(source, jump.source)) return []
      const range = resolveQuote(root, quote)
      return range ? [{ source, range, number: index + 1 }] : []
    })
    const ranges = located.map(entry => entry.range)
    CSS.highlights.set('lumi-reply-quotes', new Highlight(...ranges))
    function layout() {
      const body = root.getBoundingClientRect()
      const positions = located
        .map(({ range, source, number }) => {
          const rect = Array.from(range.getClientRects())
            .filter((r) => r.width && r.height)
            .at(-1)
          if (
            !rect ||
            !root.contains(range.commonAncestorContainer) ||
            rect.top < body.top + 8 ||
            rect.top > body.bottom - 8
          )
            return null
          return { source, range, number, x: Math.min(body.right - 20, rect.right - 4), y: rect.top - 10 }
        })
        .filter((p) => p !== null)
      setPins(positions)
    }
    layout()
    const ro = new ResizeObserver(layout)
    ro.observe(root)
    if (root.firstElementChild) ro.observe(root.firstElementChild)
    root.addEventListener('scroll', layout, { passive: true })
    window.addEventListener('resize', layout)
    return () => {
      CSS.highlights.delete('lumi-reply-quotes')
      ro.disconnect()
      root.removeEventListener('scroll', layout)
      window.removeEventListener('resize', layout)
    }
  }, [quotes, stream, jump, items, owner, enabled])

  function add(selection: SelectedPassage) {
    const captured = captureQuote(selection.body, selection.range, selection.text)
    const old = quotes.find(quote => samePassage(quote.source, captured.source))
    const q = old ?? {
      ...captured,
      source: { ...captured.source, ...sourceTurn(items, captured.source.messageId, complete) },
    }
    if (!old) setQuotes((items) => [...items, q])
    window.getSelection()?.removeAllRanges()
    setJump(null)
    setPopup({ kind: 'comment', quote: q.source, anchor: selection.range })
  }
  function finish() {
    setPopup(null)
    input.current?.focus({ preventScroll: true })
  }
  function remove(q: ReplyQuote) {
    setQuotes((items) => items.filter((item) => item !== q))
    if (quotes.length === 1 || popup?.kind === 'comment') finish()
  }
  const current = popup?.kind === 'comment' ? quotes.find((q) => q.source === popup.quote) : null
  const tray = quotes.length > 0 && (
    <div className="rq-tray">
      <button
        ref={chip}
        data-quote-chip
        className="rq-chip"
        aria-expanded={popup?.kind === 'list'}
        onClick={() => setPopup((p) => (p?.kind === 'list' ? null : { kind: 'list' }))}
      >
        <MessageSquareText size={13} />
        {t('quotes.count', { n: quotes.length })}
      </button>
    </div>
  )
  const overlays = (
    <>
      {pins.map(pin => (
        <button
          key={pin.number}
          className="rq-pin"
          style={{ left: pin.x, top: pin.y }}
          aria-label={t('quotes.editNth', { n: pin.number })}
          onClick={() => setPopup({ kind: 'comment', quote: pin.source, anchor: pin.range })}
        >
          {pin.number}
        </button>
      ))}
      {popup?.kind === 'offer' && (
        <Floating anchor={popup.selection.range} placement="top-start" label={t('quotes.add')}>
          <Button
            size="sm"
            variant="ghost"
            className="rq-offer"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => add(popup.selection)}
          >
            <QuoteIcon size={14} />
            {t('quotes.add')}
          </Button>
        </Floating>
      )}
      {popup?.kind === 'comment' && current && (
        <Floating anchor={popup.anchor} placement="top-start" label={t('quotes.edit')} className="rq-editor">
          <div className="rq-excerpt">{current.text}</div>
          <textarea
            ref={commentBox}
            aria-label={t('quotes.optional')}
            placeholder={t('quotes.optional')}
            value={current.comment}
            onChange={(e) => {
              const comment = e.target.value
              setQuotes((items) => items.map((q) => (q.source === current.source ? { ...q, comment } : q)))
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                finish()
              }
            }}
          />
          <div className="rq-edit-actions">
            <Button
              variant="ghost"
              size="icon-sm"
              title={t('quotes.remove')}
              aria-label={t('quotes.remove')}
              onClick={() => remove(current)}
            >
              <Trash2 />
            </Button>
            <Button size="sm" className="rq-done" onClick={finish}>
              {t('quotes.done')}
            </Button>
          </div>
        </Floating>
      )}
      {popup?.kind === 'list' && chip.current && (
        <Floating anchor={chip.current} placement="top-start" label={t('quotes.draft')} className="rq-list">
          <QuoteDetails
            quotes={quotes}
            gateway={gateway}
            locate={setTarget}
            actions={(i) => (
              <>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('quotes.editNth', { n: i + 1 })}
                  onClick={() => setPopup({ kind: 'comment', quote: quotes[i].source, anchor: chip.current! })}
                >
                  <Pencil />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('quotes.removeNth', { n: i + 1 })}
                  onClick={() => remove(quotes[i])}
                >
                  <Trash2 />
                </Button>
              </>
            )}
          />
        </Floating>
      )}
    </>
  )
  const toggleSent = (anchor: HTMLButtonElement) =>
    setPopup(previous => previous?.kind === 'sent' && previous.anchor === anchor ? null : { kind: 'sent', anchor })

  return {
    tray,
    overlays,
    sentChip(quotes: ReplyQuote[]) {
      return <SentQuotes quotes={quotes} gateway={gateway} locate={setTarget} toggle={toggleSent}
        activeAnchor={popup?.kind === 'sent' ? popup.anchor : null} />
    },
    dismiss() {
      setTarget(null)
      setJump(null)
      setPopup(null)
    },
  }
}
