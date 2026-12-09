import type { Item, ReplyQuote } from '../types.ts'

export function sourceBody(root: HTMLElement, messageId: string) {
  return root.querySelector<HTMLElement>(`[data-reply="${CSS.escape(messageId)}"] .md`)
}

export function captureQuote(body: HTMLElement, range: Range, text: string): ReplyQuote {
  const prefix = range.cloneRange()
  prefix.selectNodeContents(body)
  prefix.setEnd(range.startContainer, range.startOffset)
  const domText = range.toString()
  const startOffset = prefix.toString().length
  return {
    text,
    comment: '',
    source: {
      messageId: body.closest<HTMLElement>('[data-reply]')!.dataset.reply!,
      bodyOffsets: { startOffset, endOffset: startOffset + domText.length },
      ...(domText !== text ? { domText } : {}),
    },
  }
}

export function resolveQuote(root: HTMLElement, quote: ReplyQuote): Range | null {
  const body = sourceBody(root, quote.source.messageId)
  if (!body) return null
  const { startOffset, endOffset } = quote.source.bodyOffsets
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    const next = offset + node.length
    if (startOffset >= offset && startOffset < next) range.setStart(node, startOffset - offset)
    if (endOffset > offset && endOffset <= next) {
      range.setEnd(node, endOffset - offset)
      return range.toString() === (quote.source.domText ?? quote.text) ? range : null
    }
    offset = next
  }
  return null
}

export function sourceTurn(items: Item[], messageId: string, complete: boolean) {
  let turn = 0
  let question: string | undefined
  for (const item of items) {
    if (item.kind === 'user') {
      turn++
      question = item.text
    } else if (item.kind === 'assistant' && item.id === messageId) {
      return { question, turn: complete && turn ? turn : undefined }
    }
  }
}
