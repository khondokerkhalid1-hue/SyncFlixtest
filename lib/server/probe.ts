import 'server-only'
import { AppError } from './errors'
import { readUpTo, safeGet, type SafeOptions } from './safe-fetch'

export type Probe = {
  ok: true
  kind: 'file' | 'hls' | 'mkv'
  content_type: string
  size_bytes: number | null
  range_supported: boolean
  cors_header: boolean
  note: string | null
}

const MKV_NOTE = 'MKV file. It plays through the SyncFlix MKV engine in browsers that can decode the codecs inside (H.264, VP9, AV1 and others; not every MKV will play). If another website hosts it, that website must allow partial downloads and allow other sites to read it (CORS). To be sure, convert it to MP4: ffmpeg -i input.mkv -c copy output.mp4'
const PLAYABLE = ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-m4v']
const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to))

// Looks at the first bytes of the file itself, because a name ending in .mp4 proves nothing.
function sniff(b: Uint8Array): 'mp4' | 'webm' | 'mkv' | 'hls' | 'html' | 'unknown' {
  if (b.length >= 8 && ascii(b, 4, 8) === 'ftyp') return 'mp4'
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return ascii(b, 0, Math.min(b.length, 64)).includes('webm') ? 'webm' : 'mkv'
  const head = ascii(b, 0, Math.min(b.length, 64)).trimStart().toLowerCase()
  if (head.startsWith('#extm3u')) return 'hls'
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml') || head.startsWith('<head')) return 'html'
  return 'unknown'
}

// Checks a direct video link without trusting it: real public address, real video bytes, and whether
// seeking (partial downloads) is possible.
export async function probeVideoUrl(raw: string, opts: SafeOptions = {}): Promise<Probe> {
  const { res } = await safeGet(raw, { Range: 'bytes=0-2047', Accept: '*/*' }, opts)
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel()
    throw new AppError(422, 'access_refused', 'That server refused access. The video is private, protected, or needs a login.')
  }
  if (res.status === 404 || res.status === 410) {
    await res.body?.cancel()
    throw new AppError(422, 'not_found', 'Nothing was found at that address. The video may have been removed.')
  }
  if (res.status === 429) {
    await res.body?.cancel()
    throw new AppError(422, 'rate_limited', 'That server is limiting requests right now. Try again later.')
  }
  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel()
    throw new AppError(422, 'bad_status', `That server answered with an error (${res.status}).`)
  }

  const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  const { bytes } = await readUpTo(res, 2048)
  const kind = sniff(bytes)

  if (kind === 'html' || contentType === 'text/html') {
    throw new AppError(422, 'not_a_video', 'That address is a web page, not a video file. Use the direct link to the video file (.mp4, .webm or .m3u8).')
  }
  // The first bytes decide what the file really is. The label the server sends is only a hint.
  let type: Probe['kind']
  if (kind === 'hls') {
    type = 'hls'
  } else if (kind === 'mkv') {
    type = 'mkv'
  } else if (kind === 'mp4' || kind === 'webm') {
    type = 'file'
  } else if (HLS_TYPES.includes(contentType) || PLAYABLE.includes(contentType)) {
    throw new AppError(422, 'not_a_video', 'The server calls this a video, but the file itself is not a video that browsers can play.')
  } else {
    throw new AppError(422, 'unsupported_type', `That file type (${contentType || 'unknown'}) cannot be played in a browser. Use MP4, WebM or an HLS (.m3u8) link.`)
  }

  const range = /\/(\d+)$/.exec(res.headers.get('content-range') ?? '')
  const length = Number(res.headers.get('content-length'))
  const size = res.status === 206 && range ? Number(range[1]) : res.status === 200 && Number.isFinite(length) && length > 0 ? length : null
  const rangeSupported = res.status === 206 && Boolean(range)
  const cors = Boolean(res.headers.get('access-control-allow-origin'))
  const notes: string[] = []
  if (type === 'mkv') {
    notes.push(MKV_NOTE)
    if (!rangeSupported) notes.push('This server does not support partial downloads, which MKV playback needs.')
  }
  if (type === 'file' && !rangeSupported) notes.push('This server does not support seeking: jumping to a later point may not work.')
  if (type === 'hls' && !cors) notes.push('This host does not send CORS headers, so streaming playlists from it may be blocked in the browser.')
  if (contentType === 'video/quicktime') notes.push('MOV files only play if they use common codecs (H.264/AAC).')
  return { ok: true, kind: type, content_type: contentType || 'unknown', size_bytes: size, range_supported: rangeSupported, cors_header: cors, note: notes.length ? notes.join(' ') : null }
}

// Subtitle files (.srt / .vtt) are fetched by the server so the browser does not need permission from the other website.
export async function fetchSubtitleText(raw: string, opts: SafeOptions = {}): Promise<string> {
  const { res } = await safeGet(raw, { Accept: 'text/*,application/x-subrip,*/*' }, opts)
  if (res.status !== 200) {
    await res.body?.cancel()
    throw new AppError(422, 'subtitle_unavailable', 'The subtitle file could not be downloaded.')
  }
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (type.startsWith('video/') || type.startsWith('image/') || type.startsWith('audio/')) {
    await res.body?.cancel()
    throw new AppError(422, 'not_subtitles', 'That address is not a subtitle file.')
  }
  const { bytes, truncated } = await readUpTo(res, 2 * 1024 * 1024)
  if (truncated) throw new AppError(422, 'subtitle_too_large', 'That subtitle file is too large (the limit is 2 MB).')
  const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '')
  if (/^\s*<(!doctype|html|\?xml)/i.test(text)) throw new AppError(422, 'not_subtitles', 'That address is a web page, not a subtitle file.')
  if (!/-->/.test(text) && !/^WEBVTT/.test(text)) throw new AppError(422, 'not_subtitles', 'That file does not look like SRT or VTT subtitles.')
  return text
}
