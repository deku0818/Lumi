import { useCallback, useState, type SetStateAction } from 'react'
import type { Attachment, MessageDraft } from '../messageDelivery'
import type { ReplyQuote } from '../types'

type Draft = Required<MessageDraft>
const emptyDraft: Draft = { text: '', attachments: [], quotes: [] }

export function useMessageDraft(owner: string) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const update = useCallback((key: string, change: (draft: Draft) => Draft) => {
    setDrafts(previous => ({ ...previous, [key]: change(previous[key] ?? emptyDraft) }))
  }, [])
  const clear = useCallback((key: string, submitted?: Draft) => {
    setDrafts(previous => {
      if (!previous[key] || (submitted && submitted !== previous[key])) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
  }, [])
  const setText = useCallback((text: string) => {
    update(owner, draft => ({ ...draft, text }))
  }, [owner, update])
  const setAttachments = useCallback((value: SetStateAction<Attachment[]>) => {
    update(owner, draft => ({ ...draft, attachments: typeof value === 'function' ? value(draft.attachments) : value }))
  }, [owner, update])
  const setQuotes = useCallback((change: (quotes: ReplyQuote[]) => ReplyQuote[]) => {
    update(owner, draft => ({ ...draft, quotes: change(draft.quotes) }))
  }, [owner, update])
  const restore = useCallback((key: string, returned: Draft) => {
    update(key, draft => ({
      text: [draft.text, returned.text].filter(Boolean).join('\n'),
      attachments: [...draft.attachments, ...returned.attachments],
      quotes: [...draft.quotes, ...returned.quotes],
    }))
  }, [update])
  return { draft: drafts[owner] ?? emptyDraft, setText, setAttachments, setQuotes, clear, restore }
}
