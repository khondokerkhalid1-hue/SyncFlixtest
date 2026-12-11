// Turns a Matroska track into an MP4 "sample entry" plus the codec name browsers expect, WITHOUT decoding anything.
// Whether the browser can actually decode the codec is checked later with MediaSource.isTypeSupported.
import { box, cat, fullBox, u16, u32, u8 } from './boxes'
import type { TrackInfo } from './matroska'

export type CodecOk = { ok: true; kind: 'video' | 'audio'; label: string; codecString: string; entry: Uint8Array; timescale: number }
export type CodecNo = { ok: false; kind: 'video' | 'audio' | 'subtitle' | 'other'; label: string; reason: string }
export type Described = CodecOk | CodecNo

const hex = (n: number, pad = 2) => n.toString(16).padStart(pad, '0')
const dec2 = (n: number) => String(n).padStart(2, '0')

const NAMES: Record<string, string> = {
  'V_MPEG4/ISO/AVC': 'H.264', 'V_MPEGH/ISO/HEVC': 'H.265 (HEVC)', 'V_AV1': 'AV1', 'V_VP9': 'VP9', 'V_VP8': 'VP8',
  'V_MPEG2': 'MPEG-2', 'V_MPEG4/ISO/ASP': 'MPEG-4 ASP (Xvid/DivX)', 'V_MS/VFW/FOURCC': 'VC-1 / DivX (VfW)', 'V_THEORA': 'Theora',
  'A_AAC': 'AAC', 'A_OPUS': 'Opus', 'A_FLAC': 'FLAC', 'A_MPEG/L3': 'MP3', 'A_MPEG/L2': 'MP2', 'A_AC3': 'Dolby Digital (AC-3)',
  'A_EAC3': 'Dolby Digital Plus (E-AC-3)', 'A_TRUEHD': 'Dolby TrueHD', 'A_VORBIS': 'Vorbis', 'A_DTS': 'DTS', 'A_DTS/EXPRESS': 'DTS Express',
  'A_DTS/LOSSLESS': 'DTS-HD Master Audio', 'A_PCM/INT/LIT': 'PCM', 'A_MS/ACM': 'Windows ACM audio',
  'S_TEXT/UTF8': 'SubRip text', 'S_TEXT/ASS': 'ASS/SSA', 'S_TEXT/SSA': 'ASS/SSA', 'S_TEXT/WEBVTT': 'WebVTT', 'S_HDMV/PGS': 'PGS (image subtitles)',
  'S_VOBSUB': 'VobSub (image subtitles)', 'S_DVBSUB': 'DVB (image subtitles)',
}
export const codecLabel = (id: string) => NAMES[id] ?? NAMES[id.split('/')[0]] ?? id

// ---------------------------------------------------------------- video
const visualEntry = (fourcc: string, w: number, h: number, ...extra: Uint8Array[]) =>
  box(fourcc, new Uint8Array(6), u16(1), u16(0), u16(0), new Uint8Array(12), u16(w), u16(h), u32(0x00480000), u32(0x00480000), u32(0), u16(1), new Uint8Array(32), u16(0x18), u16(0xffff), ...extra)

function hevcString(c: Uint8Array): string {
  const space = c[1] >> 6
  const tier = (c[1] >> 5) & 1
  const profile = c[1] & 31
  let compat = 0
  for (let i = 0; i < 32; i++) if ((((c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5]) >>> 0) & (1 << (31 - i))) compat |= 1 << i
  const constraint = Array.from(c.subarray(6, 12))
  while (constraint.length > 0 && constraint[constraint.length - 1] === 0) constraint.pop()
  return `hvc1.${space ? 'ABC'[space - 1] : ''}${profile}.${(compat >>> 0).toString(16)}.${tier ? 'H' : 'L'}${c[12]}${constraint.map((b) => '.' + hex(b).toUpperCase()).join('')}`
}

function av1String(c: Uint8Array): string {
  const profile = c[1] >> 5
  const level = c[1] & 31
  const tier = c[2] >> 7
  const high = (c[2] >> 6) & 1
  const twelve = (c[2] >> 5) & 1
  const depth = twelve ? 12 : high ? 10 : 8
  return `av01.${profile}.${dec2(level)}${tier ? 'H' : 'M'}.${dec2(depth)}`
}

/** Reads the picture format out of the first VP9 keyframe (Matroska does not always store it). */
function parseVp9(frame: Uint8Array | null) {
  const fallback = { profile: 0, bitDepth: 8, subX: 1, subY: 1, fullRange: 0, width: 0, height: 0 }
  if (!frame || frame.length < 10) return fallback
  let bit = 0
  const read = (n: number) => {
    let v = 0
    for (let i = 0; i < n; i++, bit++) v = (v << 1) | ((frame[bit >> 3] >> (7 - (bit & 7))) & 1)
    return v
  }
  if (read(2) !== 2) return fallback
  const low = read(1)
  const high = read(1)
  const profile = high * 2 + low
  if (profile === 3) read(1)
  if (read(1)) return fallback // show_existing_frame
  if (read(1) !== 0) return fallback // not a keyframe
  read(2)
  if (read(8) !== 0x49 || read(8) !== 0x83 || read(8) !== 0x42) return fallback
  const bitDepth = profile >= 2 ? (read(1) ? 12 : 10) : 8
  const space = read(3)
  let subX = 1, subY = 1, fullRange = 0
  if (space !== 7) {
    fullRange = read(1)
    if (profile === 1 || profile === 3) {
      subX = read(1)
      subY = read(1)
      read(1)
    }
  } else {
    fullRange = 1
    if (profile === 1 || profile === 3) {
      subX = 0
      subY = 0
      read(1)
    }
  }
  return { profile, bitDepth, subX, subY, fullRange, width: read(16) + 1, height: read(16) + 1 }
}

function vp9Level(w: number, h: number): number {
  const px = w * h
  const table: [number, number][] = [[36864, 10], [73728, 11], [122880, 20], [245760, 21], [552960, 30], [983040, 31], [2228224, 41], [8912896, 51]]
  for (const [max, level] of table) if (px <= max) return level
  return 62
}

// ---------------------------------------------------------------- audio
const audioEntry = (fourcc: string, channels: number, rate: number, ...extra: Uint8Array[]) =>
  box(fourcc, new Uint8Array(6), u16(1), new Uint8Array(8), u16(channels), u16(16), u16(0), u16(0), u32(Math.min(Math.round(rate), 65535) * 65536), ...extra)

function descriptor(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = cat(...parts)
  const n = body.length
  return cat(u8(tag, 0x80 | ((n >> 21) & 0x7f), 0x80 | ((n >> 14) & 0x7f), 0x80 | ((n >> 7) & 0x7f), n & 0x7f), body)
}

function esds(objectType: number, config: Uint8Array | null): Uint8Array {
  const dsi = config ? descriptor(0x05, config) : new Uint8Array(0)
  const decoder = descriptor(0x04, u8(objectType, 0x15, 0, 0, 0), u32(0), u32(0), dsi)
  return fullBox('esds', 0, 0, descriptor(0x03, u16(1), u8(0), decoder, descriptor(0x06, u8(2))))
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]

function aacConfig(t: TrackInfo): Uint8Array {
  if (t.codecPrivate && t.codecPrivate.length >= 2) return t.codecPrivate
  const idx = Math.max(0, AAC_RATES.indexOf(Math.round(t.audio?.sampleRate ?? 44100)))
  const channels = t.audio?.channels ?? 2
  return u8((2 << 3) | (idx >> 1), ((idx & 1) << 7) | (channels << 3)) // AAC-LC
}

function aacObjectType(asc: Uint8Array): number {
  const aot = asc[0] >> 3
  return aot === 31 ? 32 + (((asc[0] & 7) << 3) | (asc[1] >> 5)) : aot
}

export function describeTrack(t: TrackInfo, firstVideoKeyframe: Uint8Array | null = null): Described {
  const label = codecLabel(t.codecId)
  const kind = t.kind
  const no = (reason: string): CodecNo => ({ ok: false, kind, label, reason })
  if (t.encrypted) return no('This track is encrypted. SyncFlix does not decrypt protected media.')
  if (t.compression && t.compression.algo !== 3) return no('This track uses compression that is not supported.')
  const id = t.codecId
  const p = t.codecPrivate

  if (t.kind === 'video') {
    const w = t.video?.width ?? 0
    const h = t.video?.height ?? 0
    if (id === 'V_MPEG4/ISO/AVC') {
      if (!p || p.length < 7 || p[0] !== 1) return no('The H.264 configuration is missing or damaged.')
      return { ok: true, kind: 'video', label, codecString: `avc1.${hex(p[1])}${hex(p[2])}${hex(p[3])}`, entry: visualEntry('avc1', w, h, box('avcC', p)), timescale: 90000 }
    }
    if (id === 'V_MPEGH/ISO/HEVC') {
      if (!p || p.length < 23) return no('The HEVC configuration is missing or damaged.')
      return { ok: true, kind: 'video', label, codecString: hevcString(p), entry: visualEntry('hvc1', w, h, box('hvcC', p)), timescale: 90000 }
    }
    if (id === 'V_AV1') {
      if (!p || p.length < 4) return no('The AV1 configuration is missing or damaged.')
      return { ok: true, kind: 'video', label, codecString: av1String(p), entry: visualEntry('av01', w, h, box('av1C', p)), timescale: 90000 }
    }
    if (id === 'V_VP9') {
      const v = parseVp9(firstVideoKeyframe)
      const chroma = v.subX === 1 && v.subY === 1 ? 1 : v.subX === 1 ? 2 : 3
      const level = vp9Level(w || v.width, h || v.height)
      const vpcC = fullBox('vpcC', 1, 0, u8(v.profile, level, (v.bitDepth << 4) | (chroma << 1) | v.fullRange, 2, 2, 2), u16(0))
      return { ok: true, kind: 'video', label, codecString: `vp09.${dec2(v.profile)}.${dec2(level)}.${dec2(v.bitDepth)}`, entry: visualEntry('vp09', w || v.width, h || v.height, vpcC), timescale: 90000 }
    }
    return no(`${label} video cannot be played by browsers in this way.`)
  }

  if (t.kind === 'audio') {
    const rate = Math.round(t.audio?.sampleRate ?? 48000)
    const channels = t.audio?.channels ?? 2
    if (id.startsWith('A_AAC')) {
      const asc = aacConfig(t)
      return { ok: true, kind: 'audio', label, codecString: `mp4a.40.${aacObjectType(asc)}`, entry: audioEntry('mp4a', channels, rate, esds(0x40, asc)), timescale: rate }
    }
    if (id === 'A_MPEG/L3') {
      return { ok: true, kind: 'audio', label, codecString: 'mp4a.6B', entry: audioEntry('mp4a', channels, rate, esds(0x6b, null)), timescale: rate }
    }
    if (id === 'A_OPUS') {
      const head = p && p.length >= 19 && String.fromCharCode(...p.subarray(0, 8)) === 'OpusHead' ? p : null
      const dv = head ? new DataView(head.buffer, head.byteOffset, head.byteLength) : null
      const ch = head ? head[9] : channels
      const family = head ? head[18] : 0
      const dops = box('dOps', u8(0, ch), u16(dv ? dv.getUint16(10, true) : 312), u32(dv ? dv.getUint32(12, true) : 48000), u16(dv ? dv.getUint16(16, true) : 0), u8(family), head && family !== 0 ? head.subarray(19) : new Uint8Array(0))
      return { ok: true, kind: 'audio', label, codecString: 'opus', entry: audioEntry('Opus', ch, 48000, dops), timescale: 48000 }
    }
    if (id === 'A_FLAC') {
      if (!p || p.length < 8) return no('The FLAC configuration is missing or damaged.')
      const blocks = String.fromCharCode(...p.subarray(0, 4)) === 'fLaC' ? p.subarray(4) : p
      return { ok: true, kind: 'audio', label, codecString: 'flac', entry: audioEntry('fLaC', channels, rate, fullBox('dfLa', 0, 0, blocks)), timescale: rate }
    }
    return no(`${label} sound is not supported by web browsers.`)
  }
  return no('Not a video or sound track.')
}
