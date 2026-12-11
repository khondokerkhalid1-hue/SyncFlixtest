// Finds out what a video file REALLY is by looking at its first bytes, not only at its name or the label the
// server sends. A file called .mp4 that contains Matroska data is treated as MKV.

export type Container = 'mp4' | 'webm' | 'mkv' | 'hls' | 'html' | 'unknown'
export type Engine = 'native' | 'hls' | 'mkv' | 'none'
export type Detection = { container: Container; via: 'signature' | 'mime' | 'extension' | 'none' }

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, Math.min(to, b.length)))

export function sniffContainer(b: Uint8Array): Container {
  if (b.length >= 12 && ascii(b, 4, 8) === 'ftyp') return 'mp4' // also covers .mov / .m4v
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    // an EBML file: "webm" or "matroska" is named in its header
    return ascii(b, 0, 64).includes('webm') ? 'webm' : 'mkv'
  }
  const head = ascii(b, 0, 64).replace(/^\uFEFF/, '').trimStart().toLowerCase()
  if (head.startsWith('#extm3u')) return 'hls'
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head') || head.startsWith('<?xml')) return 'html'
  return 'unknown'
}

export function containerFromMime(mime: string | null | undefined): Container | null {
  const m = (mime ?? '').split(';')[0].trim().toLowerCase()
  if (m === 'video/mp4' || m === 'video/quicktime' || m === 'video/x-m4v' || m === 'audio/mp4') return 'mp4'
  if (m === 'video/webm' || m === 'audio/webm') return 'webm'
  if (m === 'video/x-matroska' || m === 'audio/x-matroska' || m === 'video/matroska') return 'mkv'
  if (m === 'application/vnd.apple.mpegurl' || m === 'application/x-mpegurl' || m === 'audio/mpegurl' || m === 'audio/x-mpegurl') return 'hls'
  if (m === 'text/html') return 'html'
  return null
}

export function containerFromName(name: string | null | undefined): Container | null {
  let path = name ?? ''
  try {
    path = new URL(path, 'https://x.invalid').pathname
  } catch {}
  const ext = /\.([a-z0-9]{2,5})$/i.exec(path)?.[1]?.toLowerCase()
  if (!ext) return null
  if (['mp4', 'm4v', 'mov'].includes(ext)) return 'mp4'
  if (ext === 'webm') return 'webm'
  if (['mkv', 'mka', 'mk3d'].includes(ext)) return 'mkv'
  if (ext === 'm3u8') return 'hls'
  return null
}

/** Which playback engine handles a container: the browser's own player, HLS (hls.js), or the MKV engine. */
export function pickEngine(c: Container): Engine {
  if (c === 'mp4' || c === 'webm') return 'native'
  if (c === 'hls') return 'hls'
  if (c === 'mkv') return 'mkv'
  return 'none'
}

export async function detectBytes(bytes: Uint8Array, mime?: string | null, name?: string | null): Promise<Detection> {
  const s = sniffContainer(bytes)
  if (s !== 'unknown') return { container: s, via: 'signature' }
  const m = containerFromMime(mime)
  if (m) return { container: m, via: 'mime' }
  const e = containerFromName(name)
  return e ? { container: e, via: 'extension' } : { container: 'unknown', via: 'none' }
}

export async function detectFile(file: Blob & { name?: string }): Promise<Detection> {
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer())
  return detectBytes(head, file.type, file.name)
}

/** Asks for the first 4 KB of a web address. When that is blocked (for example by CORS), falls back to the name. */
export async function detectUrl(url: string, signal?: AbortSignal): Promise<Detection> {
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-4095' }, signal })
    if (res.ok || res.status === 206) {
      const buf = new Uint8Array(await res.arrayBuffer()).subarray(0, 4096) // a server that ignores Range sends more; only the start matters
      return detectBytes(buf, res.headers.get('content-type'), url)
    }
  } catch {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
  }
  const e = containerFromName(url)
  return e ? { container: e, via: 'extension' } : { container: 'unknown', via: 'none' }
}
