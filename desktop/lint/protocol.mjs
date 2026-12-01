import { readFileSync } from 'node:fs'

export const protocol = JSON.parse(readFileSync(new URL('../../protocol/events.json', import.meta.url), 'utf8'))

export function protocolFields(names) {
  return new Map(names.map(name => name.endsWith('?') ? [name.slice(0, -1), true] : [name, false]))
}
