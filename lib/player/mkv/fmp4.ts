// Writes fragmented MP4 (the format browsers accept through Media Source Extensions).
import { box, cat, fullBox, i32, u16, u32, u64 } from './boxes'

export type TrackSetup = {
  trackId: number
  kind: 'video' | 'audio'
  timescale: number
  entry: Uint8Array
  width?: number
  height?: number
  language: string
}

const MATRIX = cat(u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000))

function languageCode(lang: string): number {
  const l = /^[a-z]{3}$/.test(lang) ? lang : 'und'
  return ((l.charCodeAt(0) - 0x60) << 10) | ((l.charCodeAt(1) - 0x60) << 5) | (l.charCodeAt(2) - 0x60)
}

function trak(t: TrackSetup): Uint8Array {
  const video = t.kind === 'video'
  const tkhd = fullBox('tkhd', 0, 3, u32(0), u32(0), u32(t.trackId), u32(0), u32(0), new Uint8Array(8), u16(0), u16(0), u16(video ? 0 : 0x0100), u16(0), MATRIX, u32((t.width ?? 0) * 65536), u32((t.height ?? 0) * 65536))
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(0), u16(languageCode(t.language)), u16(0))
  const hdlr = fullBox('hdlr', 0, 0, u32(0), new TextEncoder().encode(video ? 'vide' : 'soun'), new Uint8Array(12), new TextEncoder().encode(video ? 'VideoHandler\0' : 'SoundHandler\0'))
  const mhd = video ? fullBox('vmhd', 0, 1, u16(0), new Uint8Array(6)) : fullBox('smhd', 0, 0, u16(0), u16(0))
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)))
  const stbl = box('stbl', fullBox('stsd', 0, 0, u32(1), t.entry), fullBox('stts', 0, 0, u32(0)), fullBox('stsc', 0, 0, u32(0)), fullBox('stsz', 0, 0, u32(0), u32(0)), fullBox('stco', 0, 0, u32(0)))
  return box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', mhd, dinf, stbl)))
}

export function buildInit(tracks: TrackSetup[]): Uint8Array {
  const ftyp = box('ftyp', new TextEncoder().encode('iso5'), u32(512), new TextEncoder().encode('iso5iso6mp41'))
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), u32(0x00010000), u16(0x0100), u16(0), new Uint8Array(8), MATRIX, new Uint8Array(24), u32(tracks.length + 1))
  const mvex = box('mvex', ...tracks.map((t) => fullBox('trex', 0, 0, u32(t.trackId), u32(1), u32(0), u32(0), u32(0))))
  return cat(ftyp, box('moov', mvhd, ...tracks.map(trak), mvex))
}

export type Sample = { duration: number; size: number; cto: number; sync: boolean; data: Uint8Array }
export type FragmentPart = { trackId: number; baseDts: number; samples: Sample[] }

const SYNC = 0x02000000
const NON_SYNC = 0x01010000

function traf(p: FragmentPart, dataOffset: number): Uint8Array {
  const run = cat(
    u32(p.samples.length), i32(dataOffset),
    ...p.samples.map((s) => cat(u32(s.duration), u32(s.size), u32(s.sync ? SYNC : NON_SYNC), i32(s.cto)))
  )
  return box('traf', fullBox('tfhd', 0, 0x020000, u32(p.trackId)), fullBox('tfdt', 1, 0, u64(p.baseDts)), fullBox('trun', 1, 0x000f01, run))
}

export function buildFragment(sequence: number, parts: FragmentPart[]): Uint8Array {
  const mfhd = fullBox('mfhd', 0, 0, u32(sequence))
  const sizeWith = (offsets: number[]) => box('moof', mfhd, ...parts.map((p, i) => traf(p, offsets[i]))).length
  const moofSize = sizeWith(parts.map(() => 0))
  let at = moofSize + 8 // data starts after the moof and the 8-byte mdat header
  const offsets = parts.map((p) => {
    const o = at
    at += p.samples.reduce((a, s) => a + s.size, 0)
    return o
  })
  const moof = box('moof', mfhd, ...parts.map((p, i) => traf(p, offsets[i])))
  const data = cat(...parts.flatMap((p) => p.samples.map((s) => s.data)))
  return cat(moof, box('mdat', data))
}
