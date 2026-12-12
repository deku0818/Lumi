export const TEXT_PREVIEW_BYTES = 500_000
const SAMPLE_BYTES = 4096

function decodeText(bytes: Uint8Array, detect: boolean, partial: boolean): string | null {
  let encoding = 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
  let text: string
  try {
    text = new TextDecoder(encoding, { fatal: detect }).decode(bytes, { stream: partial })
  } catch {
    return null
  }
  if (detect) {
    for (const char of text) {
      const code = char.charCodeAt(0)
      if ((code < 32 && (code < 9 || code > 13)) || (code >= 127 && code <= 159)) return null
    }
  }
  return text
}

export async function readPreviewText(url: string, localPath: string | undefined, size: number | undefined, detect: boolean, signal: AbortSignal) {
  async function read(limit: number) {
    if (localPath) return new Uint8Array(await window.lumi.readPreviewBytes(localPath, limit))
    const response = await fetch(url, { headers: { Range: 'bytes=0-' + (limit - 1) }, signal })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return new Uint8Array(await response.arrayBuffer()).subarray(0, limit)
  }

  if (detect) {
    const sample = await read(SAMPLE_BYTES)
    const partial = sample.length === SAMPLE_BYTES && (size === undefined || size > SAMPLE_BYTES)
    const text = decodeText(sample, true, partial)
    if (text === null || !partial) return text
  }
  const bytes = await read(TEXT_PREVIEW_BYTES)
  const partial = bytes.length === TEXT_PREVIEW_BYTES && (size === undefined || size > TEXT_PREVIEW_BYTES)
  return decodeText(bytes, detect, partial)
}
