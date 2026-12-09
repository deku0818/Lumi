import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nProvider } from '../../src/i18n'
import { ItemView } from '../../src/components/chat/ItemView'
import { Markdown } from '../../src/components/Markdown'
import { NotePreview } from '../../src/components/NotePreview'

export function renderMarkdown(text: string, preserveLineBreaks = false, noteLinks = false): string {
  return renderToStaticMarkup(createElement(I18nProvider, {
    children: createElement(Markdown, { children: text, preserveLineBreaks, onNoteLink: noteLinks ? () => {} : undefined }),
  }))
}

export function renderNote(text: string): string {
  return renderToStaticMarkup(createElement(I18nProvider, { children: createElement(NotePreview, { text }) }))
}

export function renderReply(text: string, workspaceDir: string): string {
  return renderToStaticMarkup(createElement(I18nProvider, {
    children: createElement(ItemView, { item: { kind: 'assistant', id: 'reply', text, streaming: false }, workspaceDir, onOpenFile: () => {} }),
  }))
}
